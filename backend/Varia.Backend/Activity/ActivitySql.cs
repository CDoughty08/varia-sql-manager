using System.Data;
using System.Text.RegularExpressions;
using Varia.Backend.Explorer;

namespace Varia.Backend.Activity;

/// <summary>Everything a statement's text depends on: the version band (13 = SQL Server 2016 to 17 = 2025), the kind of
/// server, whether sys.dm_exec_query_stats has total_spills (2016 SP2 and 2017 CU3 onward), and whether the login reads
/// server state (without it the sessions probe reads only what SQL Server shows of the caller's own session).</summary>
internal readonly record struct ActivityRender(int Band, string Edition, bool TotalSpills = false, bool ServerState = true);

/// <summary>A typed parameter of a statement; values never reach the text.</summary>
internal sealed record ActivityParameter(string Name, SqlDbType Type, int Size = 0);

/// <summary>One statement of a probe's sample. Statements run in order on the probe's connection, each on its own, so a
/// permission error on one marks only what it <see cref="Feeds"/> (tables, series, or "clock" for the time base) and the
/// sample goes on. <see cref="Columns"/> are the names it returns, in order; the live checks compare them with the server.</summary>
internal sealed record ActivityStatement(string Probe, string Id, string Text, IReadOnlyList<string> Columns, IReadOnlyList<ActivityParameter> Parameters, IReadOnlyList<string> Feeds,
    IReadOnlySet<string> Literals)
{
    /// <summary>What runs: the prologue, then the statement (a pooled connection can carry another command's SET state).</summary>
    public string Batch => ActivitySql.Prologue + Text;
}

/// <summary>The Activity Monitor's constant SQL: one text per probe, statement and render, written from Microsoft Learn's
/// documented DMV columns (never SSMS's). Values are parameters; no metadata built-ins, temp tables, tempdb writes,
/// sys.sysprocesses or locks DMV; every TOP is ordered. The offline lint renders and checks every variant. Scoped
/// exemptions, each held strictly to its statement: the capability probe (<see cref="Capabilities"/>) asks what the login
/// may do; Details' on-demand locks statement reads sys.dm_tran_locks; Kill's batch runs one dynamic KILL built from its
/// int parameter; <c>activity.memory</c>'s TempDB statements read <c>tempdb.sys.dm_db_*</c> (off Azure SQL DB); and only
/// the manual one-shot <c>activity.bufferPoolSnapshot</c> may read <c>sys.dm_os_buffer_descriptors</c> (with
/// <c>OPTION (MAXDOP 1)</c>, off Azure SQL DB, never a live probe).</summary>
internal static partial class ActivitySql
{
    /// <summary>A probe never waits more than a second behind a lock and loses deadlocks (D-live's live prologue).</summary>
    public const string Prologue = OwnSql.Marker + "SET NOCOUNT ON; SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED; SET LOCK_TIMEOUT 1000; SET DEADLOCK_PRIORITY LOW;\n";
    /// <summary>Statement texts Recent Expensive Queries fetches per statement (TypeScript's activityLimits.textBatch).</summary>
    public const int TextSlots = 50;

    private static ActivityParameter Int(string name) => new(name, SqlDbType.Int);
    private static ActivityParameter Handle(string name) => new(name, SqlDbType.VarBinary, 64);
    private static readonly HashSet<string> NoLiterals = [];
    // Text sizes and the lead blockers' TOP come from the catalogue's limits, so docs/activity-monitor.md states what runs.
    private static long Limit(string key) => ActivityCatalog.Current.Limit(key);

    // --- Statements -----------------------------------------------------------------------------------------------------

    private static ActivityStatement Clock(string probe) => new(probe, "clock",
        "SELECT i.ms_ticks, i.sqlserver_start_time_ms_ticks, i.sqlserver_start_time, i.cpu_count, i.scheduler_count, @@SPID AS monitor_spid,\n"
        + "       SYSDATETIMEOFFSET() AS server_time, GETDATE() AS server_local_time\nFROM sys.dm_os_sys_info AS i;",
        ["ms_ticks", "sqlserver_start_time_ms_ticks", "sqlserver_start_time", "cpu_count", "scheduler_count", "monitor_spid", "server_time", "server_local_time"], [], ["clock"], NoLiterals);

    // A task has one row per blocker. Keep independent parallel tasks, but count each
    // waiting task only once and leave out background work that has no session.
    private const string WaitingTasks =
        "(SELECT wait_type, waiting_task_address, MAX(CONVERT(bigint, wait_duration_ms)) AS wait_duration_ms\n"
        + " FROM sys.dm_os_waiting_tasks WHERE session_id IS NOT NULL GROUP BY wait_type, waiting_task_address)";

    // SQL Server credits a wait to wait_time_ms only when it ends. Aggregate before joining so a
    // wait type with many parallel tasks still contributes its completed time just once.
    private const string WaitSource =
        "FROM sys.dm_os_wait_stats AS w\n"
        + "LEFT JOIN (SELECT wait_type, SUM(wait_duration_ms) AS active_wait_ms\n"
        + "           FROM " + WaitingTasks + " AS tasks GROUP BY wait_type) AS a ON a.wait_type = w.wait_type\n";

    // Object names carry an instance prefix (SQLServer:, MSSQL$NAME:) and are padded nchar(128), so they are matched with
    // a % on both sides: LIKE N'%:SQL Statistics' matches nothing.
    private static readonly HashSet<string> CounterLiterals =
    [
        "N'%:SQL Statistics%'", "N'Batch Requests/sec'", "N'SQL Compilations/sec'", "N'SQL Re-Compilations/sec'", "N'%:Memory Manager%'", "N'Memory Grants Pending'",
        "N'Memory Grants Outstanding'", "N'%:Locks%'", "N'_Total'", "N'Lock Waits/sec'", "N'Number of Deadlocks/sec'", "N'%:Buffer Manager%'", "N'Page life expectancy'",
        "N'%:General Statistics%'", "N'Logins/sec'"
    ];

    private static IReadOnlyList<ActivityStatement> Overview() =>
    [
        Clock("activity.overview"),
        new("activity.overview", "cpu",
            "SELECT SUM(s.total_cpu_usage_ms) AS cpu_ms, COUNT(*) AS schedulers, SUM(s.runnable_tasks_count) AS runnable_tasks, SUM(s.work_queue_count) AS work_queue,\n"
            + "       SUM(s.current_workers_count) AS workers, SUM(s.active_workers_count) AS active_workers, SUM(s.total_scheduler_delay_ms) AS scheduler_delay_ms\n"
            + "FROM sys.dm_os_schedulers AS s WHERE s.status = N'VISIBLE ONLINE';",
            ["cpu_ms", "schedulers", "runnable_tasks", "work_queue", "workers", "active_workers", "scheduler_delay_ms"], [], ["cpuPercent", "schedulerDelay", "runnablePerScheduler", "workQueue"],
            new HashSet<string> { "N'VISIBLE ONLINE'" }),
        new("activity.overview", "counters",
            "SELECT RTRIM(p.object_name) AS object_name, RTRIM(p.counter_name) AS counter_name, RTRIM(p.instance_name) AS instance_name, p.cntr_value, p.cntr_type\n"
            + "FROM sys.dm_os_performance_counters AS p\n"
            + "WHERE (p.object_name LIKE N'%:SQL Statistics%' AND p.counter_name IN (N'Batch Requests/sec', N'SQL Compilations/sec', N'SQL Re-Compilations/sec'))\n"
            + "   OR (p.object_name LIKE N'%:Memory Manager%' AND p.counter_name IN (N'Memory Grants Pending', N'Memory Grants Outstanding'))\n"
            + "   OR (p.object_name LIKE N'%:Locks%' AND p.instance_name = N'_Total' AND p.counter_name IN (N'Lock Waits/sec', N'Number of Deadlocks/sec'))\n"
            + "   OR (p.object_name LIKE N'%:Buffer Manager%' AND p.counter_name = N'Page life expectancy')\n"
            + "   OR (p.object_name LIKE N'%:General Statistics%' AND p.counter_name = N'Logins/sec');",
            ["object_name", "counter_name", "instance_name", "cntr_value", "cntr_type"], [],
            ["batchRequests", "compilations", "recompilations", "grantsPending", "grantsOutstanding", "lockWaits", "deadlocks", "pageLifeExpectancy", "logins"], CounterLiterals),
        // Per database, so a database that leaves the view (dropped, offline, closed) takes only its own counts with it
        // (ActivityIoTotals), never a step down in the server's.
        new("activity.overview", "io",
            "SELECT f.database_id, SUM(f.num_of_bytes_read) AS bytes_read, SUM(f.num_of_bytes_written) AS bytes_written, SUM(f.num_of_reads) AS reads,\n"
            + "       SUM(f.num_of_writes) AS writes, SUM(f.io_stall_read_ms) AS read_stall_ms, SUM(f.io_stall_write_ms) AS write_stall_ms\n"
            + "FROM sys.dm_io_virtual_file_stats(NULL, NULL) AS f GROUP BY f.database_id;",
            ["database_id", "bytes_read", "bytes_written", "reads", "writes", "read_stall_ms", "write_stall_ms"], [], ["ioMegabytes", "readLatency", "writeLatency"], NoLiterals),
        // Classified in C# by the catalogue's map, including the first ongoing wait of a type.
        new("activity.overview", "waits",
            "SELECT w.wait_type, w.wait_time_ms, w.signal_wait_time_ms, a.active_wait_ms\n"
            + WaitSource + "WHERE w.wait_time_ms > 0 OR a.active_wait_ms > 0;",
            ["wait_type", "wait_time_ms", "signal_wait_time_ms", "active_wait_ms"], [], ["waitingTasks"], NoLiterals),
        new("activity.overview", "blocked",
            "SELECT COUNT(DISTINCT w.session_id) AS blocked_sessions, MAX(w.wait_duration_ms) AS longest_wait_ms\n"
            + "FROM sys.dm_os_waiting_tasks AS w WHERE w.session_id IS NOT NULL AND w.blocking_session_id > 0 AND w.blocking_session_id <> w.session_id;",
            ["blocked_sessions", "longest_wait_ms"], [], ["blockedSessions", "longestBlock"], NoLiterals),
        // A MARS session has several requests, so requests are folded per session before the count; the monitor's own is left out.
        new("activity.overview", "requests",
            "SELECT SUM(CASE WHEN s.is_user_process = 1 THEN 1 ELSE 0 END) AS user_sessions,\n"
            + "       SUM(CASE WHEN s.is_user_process = 1 AND r.session_id IS NOT NULL THEN 1 ELSE 0 END) AS active_requests\n"
            + "FROM sys.dm_exec_sessions AS s\nLEFT JOIN (SELECT DISTINCT q.session_id FROM sys.dm_exec_requests AS q) AS r ON r.session_id = s.session_id\n"
            + "WHERE s.session_id <> @@SPID;",
            ["user_sessions", "active_requests"], [], ["activeRequests", "userSessions"], NoLiterals)
    ];

    private static readonly string[] SessionColumns =
    [
        "session_id", "login_time", "host_process_id", "is_user_process", "login_name", "original_login_name", "host_name", "program_name", "client_interface_name", "status",
        "database_id", "database_name", "cpu_time", "reads", "writes", "logical_reads", "memory_usage", "open_transaction_count", "last_request_start_time", "last_request_end_time",
        "transaction_isolation_level", "workload_group", "connection_id", "client_net_address", "net_transport", "encrypt_option", "auth_scheme", "request_id", "request_rank", "request_count",
        "lowest_request_id", "request_status", "command", "start_time", "total_elapsed_time", "request_cpu_time", "request_logical_reads", "blocking_session_id", "wait_type",
        "wait_time", "wait_resource", "last_wait_type", "request_open_transactions", "percent_complete", "granted_query_memory", "dop", "query_hash", "request_database_id"
    ];

    // A session's requests, each its own row, ranked within the session (a blocked one first, else the lowest id): the first
    // row gives Processes its request columns, and each row's own CPU and reads let per-session rates follow every request by
    // its id and start time, so one MARS request never stands in for another. The session's request count, lowest id and
    // whether any of its requests waits on another session ride on every row.
    private const string Requests =
        "LEFT JOIN (SELECT q.session_id, q.request_id, q.status, q.command, q.start_time, q.total_elapsed_time, q.cpu_time, q.logical_reads, q.blocking_session_id,\n"
        + "                  q.wait_type, q.wait_time, q.wait_resource, q.last_wait_type, q.open_transaction_count, q.percent_complete, q.granted_query_memory, q.dop, q.query_hash,\n"
        + "                  q.database_id, ROW_NUMBER() OVER (PARTITION BY q.session_id ORDER BY CASE WHEN q.blocking_session_id > 0 THEN 0 ELSE 1 END, q.request_id) AS request_rank,\n"
        + "                  COUNT(*) OVER (PARTITION BY q.session_id) AS request_count, MIN(q.request_id) OVER (PARTITION BY q.session_id) AS lowest_request_id,\n"
        + "                  MAX(CASE WHEN q.blocking_session_id <> 0 THEN 1 ELSE 0 END) OVER (PARTITION BY q.session_id) AS session_blocked\n"
        + "           FROM sys.dm_exec_requests AS q) AS r ON r.session_id = s.session_id\n";

    private const string RequestColumns =
        "       r.request_id, r.request_rank, r.request_count, r.lowest_request_id, r.status AS request_status, r.command, r.start_time, r.total_elapsed_time,\n"
        + "       r.cpu_time AS request_cpu_time, r.logical_reads AS request_logical_reads, r.blocking_session_id, r.wait_type, r.wait_time, r.wait_resource, r.last_wait_type,\n"
        + "       r.open_transaction_count AS request_open_transactions, r.percent_complete, r.granted_query_memory, r.dop, r.query_hash, r.database_id AS request_database_id,\n";

    /// <summary>One row per request (one for a session without any) of the first @rowCap sessions in <paramref name="order"/>,
    /// then session id: @rowCap (the cap plus one, to see truncation) counts sessions, so a session's requests are never cut apart.</summary>
    private static string SessionRows(string sessionColumns, string from, string order) =>
        "SELECT " + string.Join(",\n       ", SessionColumns.Chunk(10).Select(chunk => string.Join(", ", chunk.Select(column => "x." + column)))) + "\n"
        + "FROM (" + sessionColumns + RequestColumns + "       DENSE_RANK() OVER (ORDER BY " + order + ", s.session_id) AS session_order\n" + from + ") AS x\n"
        + "WHERE x.session_order <= @rowCap\nORDER BY x.session_order, x.request_rank;";

    private static IReadOnlyList<ActivityStatement> Sessions(bool serverState) => !serverState ? [LimitedSessions] :
    [
        Clock("activity.sessions"),
        // Sessions in a blocking wait, as waiter or blocker, come first and then sessions with a request, so truncation drops
        // idle sessions and never a session the edges name.
        new("activity.sessions", "sessions",
            SessionRows("SELECT s.session_id, s.login_time, s.host_process_id, s.is_user_process, s.login_name, s.original_login_name, s.host_name,\n"
                + "       s.program_name, s.client_interface_name, s.status, s.database_id, d.name AS database_name, s.cpu_time, s.reads, s.writes, s.logical_reads,\n"
                + "       s.memory_usage, s.open_transaction_count, s.last_request_start_time, s.last_request_end_time, s.transaction_isolation_level,\n"
                + "       g.name AS workload_group, c.connection_id, c.client_net_address, c.net_transport, c.encrypt_option, c.auth_scheme,\n",
                "FROM sys.dm_exec_sessions AS s\n"
                + "LEFT JOIN sys.dm_exec_connections AS c ON c.session_id = s.session_id AND c.parent_connection_id IS NULL\n"
                + Requests
                + "LEFT JOIN (SELECT DISTINCT v.session_id FROM sys.dm_os_waiting_tasks AS w CROSS APPLY (VALUES (w.session_id), (w.blocking_session_id)) AS v(session_id)\n"
                + "           WHERE w.session_id IS NOT NULL AND w.blocking_session_id IS NOT NULL AND w.blocking_session_id <> w.session_id) AS e ON e.session_id = s.session_id\n"
                + "LEFT JOIN sys.databases AS d ON d.database_id = COALESCE(r.database_id, s.database_id)\n"
                + "LEFT JOIN sys.dm_resource_governor_workload_groups AS g ON g.group_id = s.group_id\n",
                "CASE WHEN e.session_id IS NOT NULL OR r.session_blocked = 1 THEN 0 WHEN r.session_id IS NOT NULL THEN 1 ELSE 2 END"),
            SessionColumns, [Int("@rowCap")], ["sessions", "blocking", "activeQueries", "focus.cpuRate", "focus.logicalReadsRate"], NoLiterals),
        // Task-level blocking waits; a parallel query's waits on itself are left out.
        new("activity.sessions", "edges",
            "SELECT TOP (@edgeCap) w.session_id, w.exec_context_id, w.blocking_session_id, w.blocking_exec_context_id, w.wait_type, w.wait_duration_ms,\n"
            + $"       LEFT(w.resource_description, {Limit("resourceChars")}) AS resource_description\n"
            + "FROM sys.dm_os_waiting_tasks AS w\n"
            + "WHERE w.session_id IS NOT NULL AND w.blocking_session_id IS NOT NULL AND w.blocking_session_id <> w.session_id\n"
            + "ORDER BY w.wait_duration_ms DESC, w.session_id, w.exec_context_id;",
            ["session_id", "exec_context_id", "blocking_session_id", "blocking_exec_context_id", "wait_type", "wait_duration_ms", "resource_description"],
            [Int("@edgeCap")], ["sessions", "blocking"], NoLiterals),
        // The last batch of lead blockers (blockers no session blocks), at most leadBlockerBatches.
        new("activity.sessions", "leadBatches",
            $"SELECT TOP ({Limit("leadBlockerBatches")}) b.blocking_session_id AS session_id, ib.event_type, LEFT(ib.event_info, {Limit("inputBufferChars")}) AS event_info\n"
            + "FROM (SELECT DISTINCT w.blocking_session_id FROM sys.dm_os_waiting_tasks AS w WHERE w.blocking_session_id > 0 AND w.blocking_session_id <> w.session_id) AS b\n"
            + "CROSS APPLY sys.dm_exec_input_buffer(b.blocking_session_id, NULL) AS ib\n"
            + "WHERE NOT EXISTS (SELECT 1 FROM sys.dm_os_waiting_tasks AS x\n"
            + "                  WHERE x.session_id = b.blocking_session_id AND x.blocking_session_id > 0 AND x.blocking_session_id <> x.session_id)\n"
            + "ORDER BY b.blocking_session_id;",
            ["session_id", "event_type", "event_info"], [], ["blocking"], NoLiterals),
        // Ordered by CPU explicitly (SSMS takes an unordered TOP 10).
        new("activity.sessions", "activeQueries",
            "SELECT TOP (@take) r.session_id, r.request_id, r.start_time, r.status, r.command, r.total_elapsed_time, r.cpu_time, r.logical_reads, r.reads, r.writes,\n"
            + "       r.row_count, r.dop, r.wait_type, r.blocking_session_id, r.percent_complete, r.database_id, d.name AS database_name,\n"
            + "       mg.requested_memory_kb, mg.granted_memory_kb, mg.required_memory_kb, mg.used_memory_kb, mg.max_used_memory_kb, mg.wait_time_ms AS grant_wait_ms,\n"
            + "       r.query_hash, r.plan_handle, r.statement_start_offset, r.statement_end_offset, r.connection_id,\n"
            // The session's identity from this statement, not the sessions one: a session id reused between the two must not
            // give a request another session's login time, which Kill Process would then act on.
            + "       s.login_time, s.host_process_id, s.login_name, s.host_name, s.open_transaction_count,\n"
            + "       LEFT(SUBSTRING(t.text, r.statement_start_offset / 2 + 1,\n"
            + $"            CASE WHEN r.statement_end_offset = -1 THEN 2147483647 ELSE (r.statement_end_offset - r.statement_start_offset) / 2 + 1 END), {Limit("statementChars")}) AS statement_text\n"
            + "FROM sys.dm_exec_requests AS r\n"
            + "JOIN sys.dm_exec_sessions AS s ON s.session_id = r.session_id AND s.is_user_process = 1\n"
            + "LEFT JOIN sys.databases AS d ON d.database_id = r.database_id\n"
            + "LEFT JOIN sys.dm_exec_query_memory_grants AS mg ON mg.session_id = r.session_id AND mg.request_id = r.request_id\n"
            + "OUTER APPLY sys.dm_exec_sql_text(r.sql_handle) AS t\n"
            + "WHERE r.session_id <> @@SPID\n"
            + "ORDER BY r.cpu_time DESC, r.session_id, r.request_id;",
            ["session_id", "request_id", "start_time", "status", "command", "total_elapsed_time", "cpu_time", "logical_reads", "reads", "writes", "row_count", "dop", "wait_type",
                "blocking_session_id", "percent_complete", "database_id", "database_name", "requested_memory_kb", "granted_memory_kb", "required_memory_kb", "used_memory_kb",
                "max_used_memory_kb", "grant_wait_ms", "query_hash", "plan_handle", "statement_start_offset", "statement_end_offset", "connection_id", "login_time", "host_process_id",
                "login_name", "host_name", "open_transaction_count", "statement_text"],
            [Int("@take")], ["activeQueries"], NoLiterals)
    ];

    // Without server state SQL Server shows only the caller's own session in sys.dm_exec_sessions and sys.dm_exec_requests,
    // and refuses the clock, connections, waiting tasks and workload groups (300, 297): the same columns, those as NULL.
    private static readonly ActivityStatement LimitedSessions = new("activity.sessions", "sessions",
        SessionRows("SELECT s.session_id, s.login_time, s.host_process_id, s.is_user_process, s.login_name, s.original_login_name, s.host_name,\n"
            + "       s.program_name, s.client_interface_name, s.status, s.database_id, d.name AS database_name, s.cpu_time, s.reads, s.writes, s.logical_reads,\n"
            + "       s.memory_usage, s.open_transaction_count, s.last_request_start_time, s.last_request_end_time, s.transaction_isolation_level,\n"
            + "       CONVERT(sysname, NULL) AS workload_group, CONVERT(uniqueidentifier, NULL) AS connection_id, CONVERT(varchar(48), NULL) AS client_net_address, CONVERT(nvarchar(40), NULL) AS net_transport,\n"
            + "       CONVERT(nvarchar(40), NULL) AS encrypt_option, CONVERT(nvarchar(40), NULL) AS auth_scheme,\n",
            "FROM sys.dm_exec_sessions AS s\n" + Requests + "LEFT JOIN sys.databases AS d ON d.database_id = COALESCE(r.database_id, s.database_id)\n",
            "CASE WHEN r.session_blocked = 1 THEN 0 WHEN r.session_id IS NOT NULL THEN 1 ELSE 2 END"),
        SessionColumns, [Int("@rowCap")], ["sessions", "focus.cpuRate", "focus.logicalReadsRate"], NoLiterals);

    /// <summary>The capability probe: once per opened connection, before any sample, the session's id and what the login may
    /// do: read server state (the permission is a parameter: VIEW SERVER PERFORMANCE STATE from SQL Server 2022, VIEW SERVER
    /// STATE before and on Managed Instance), end sessions (ALTER ANY CONNECTION), see every file's name (VIEW ANY DEFINITION),
    /// and whether the query statistics have spills. The only Activity Monitor SQL that may call HAS_PERMS_BY_NAME and
    /// COL_LENGTH, as ServerProfile's probe may.</summary>
    public static readonly ActivityStatement Capabilities = new(ActivityCatalog.CapabilityProbe, "capabilities",
        "SELECT @@SPID AS spid, CONVERT(int, ISNULL(HAS_PERMS_BY_NAME(NULL, NULL, @permission), 0)) AS server_state,\n"
        + "       CONVERT(int, ISNULL(HAS_PERMS_BY_NAME(NULL, NULL, N'ALTER ANY CONNECTION'), 0)) AS alter_any_connection,\n"
        + "       CONVERT(int, ISNULL(HAS_PERMS_BY_NAME(NULL, NULL, N'VIEW ANY DEFINITION'), 0)) AS view_any_definition,\n"
        + "       CASE WHEN COL_LENGTH(N'sys.dm_exec_query_stats', N'total_spills') IS NULL THEN 0 ELSE 1 END AS spills;",
        ["spid", "server_state", "alter_any_connection", "view_any_definition", "spills"], [new("@permission", SqlDbType.NVarChar, 128)], [],
        new HashSet<string> { "N'ALTER ANY CONNECTION'", "N'VIEW ANY DEFINITION'", "N'sys.dm_exec_query_stats'", "N'total_spills'" });

    private static IReadOnlyList<ActivityStatement> Resources() =>
    [
        Clock("activity.resources"),
        new("activity.resources", "waitStats",
            "SELECT w.wait_type, w.waiting_tasks_count, w.wait_time_ms, w.max_wait_time_ms, w.signal_wait_time_ms, a.active_wait_ms\n"
            + WaitSource + "WHERE w.wait_time_ms > 0 OR w.waiting_tasks_count > 0 OR a.active_wait_ms > 0;",
            ["wait_type", "waiting_tasks_count", "wait_time_ms", "max_wait_time_ms", "signal_wait_time_ms", "active_wait_ms"], [], ["waitCategories", "waitTypes", "wait.*", "wait.signal"], NoLiterals),
        new("activity.resources", "waiters",
            "SELECT w.wait_type, COUNT(*) AS waiters, SUM(w.wait_duration_ms) AS wait_ms, MAX(w.wait_duration_ms) AS max_wait_ms\n"
            + "FROM " + WaitingTasks + " AS w GROUP BY w.wait_type;",
            ["wait_type", "waiters", "wait_ms", "max_wait_ms"], [], ["waitCategories", "waitTypes"], NoLiterals),
        // Names need VIEW ANY DEFINITION (or CREATE or ALTER ANY DATABASE); the LEFT JOINs then degrade to ids.
        new("activity.resources", "files",
            "SELECT TOP (@rowCap) f.database_id, f.file_id, f.num_of_reads, f.num_of_bytes_read, f.io_stall_read_ms, f.num_of_writes, f.num_of_bytes_written,\n"
            + "       f.io_stall_write_ms, f.io_stall_queued_read_ms, f.io_stall_queued_write_ms, f.size_on_disk_bytes,\n"
            + "       mf.type_desc, mf.name AS file_name, mf.physical_name, d.name AS database_name\n"
            + "FROM sys.dm_io_virtual_file_stats(NULL, NULL) AS f\n"
            + "LEFT JOIN sys.master_files AS mf ON mf.database_id = f.database_id AND mf.file_id = f.file_id\n"
            + "LEFT JOIN sys.databases AS d ON d.database_id = f.database_id\n"
            + "ORDER BY f.database_id, f.file_id;",
            ["database_id", "file_id", "num_of_reads", "num_of_bytes_read", "io_stall_read_ms", "num_of_writes", "num_of_bytes_written", "io_stall_write_ms", "io_stall_queued_read_ms",
                "io_stall_queued_write_ms", "size_on_disk_bytes", "type_desc", "file_name", "physical_name", "database_name"],
            [Int("@rowCap")], ["files"], NoLiterals)
    ];

    private static IReadOnlyList<ActivityStatement> Queries(bool spills)
    {
        // Per-statement rows whose last execution ended since the last sample; deltas are per statement in C# and summed per
        // query_hash, since grouping in SQL would make a sum depend on which rows a window happens to include. last_execution_time
        // is when the execution started, so the end adds last_elapsed_time (rounded up to the second): a statement that ran
        // longer than a window is read when it ends, and the newest ends come first when the rows are cut.
        var columns = new List<string>
        {
            "query_hash", "query_plan_hash", "sql_handle", "plan_handle", "statement_start_offset", "statement_end_offset", "creation_time", "last_execution_time", "execution_count",
            "total_worker_time", "total_elapsed_time", "total_logical_reads", "total_physical_reads", "total_logical_writes", "total_rows", "total_grant_kb", "max_elapsed_time",
            "last_worker_time", "last_elapsed_time", "last_logical_reads", "last_physical_reads", "last_logical_writes", "last_rows", "last_grant_kb"
        };
        if (spills) columns.AddRange(["total_spills", "last_spills"]);
        var stats = new ActivityStatement("activity.queries", "stats",
            "SELECT TOP (@rowCap) " + string.Join(", ", columns.Select(column => "q." + column)) + "\n"
            + "FROM sys.dm_exec_query_stats AS q\n"
            + "CROSS APPLY (SELECT DATEADD(second, CONVERT(int, q.last_elapsed_time / 1000000) + 1, q.last_execution_time) AS last_end) AS e\n"
            + "WHERE e.last_end >= @since\nORDER BY e.last_end DESC\nOPTION (MAXDOP 1);",
            columns, [Int("@rowCap"), new("@since", SqlDbType.DateTime)], ["recentQueries"], NoLiterals);
        // Statement text and database only for shown hashes missing from the text cache; unused slots pass NULL handles. own says
        // whether the whole text starts as Varia's own reads do (OwnSql), after its parameters' declarations (at most 4000 characters).
        var slots = string.Join(",\n       ", Enumerable.Range(0, TextSlots).Select(slot => $"({slot}, @h{slot}, @p{slot}, @s{slot}, @e{slot})"));
        var parameters = Enumerable.Range(0, TextSlots).SelectMany(slot => new[] { Handle($"@h{slot}"), Handle($"@p{slot}"), Int($"@s{slot}"), Int($"@e{slot}") })
            .Concat([new("@own", SqlDbType.NVarChar, 100), new("@ownCall", SqlDbType.NVarChar, 100)]).ToList();
        var text = new ActivityStatement("activity.queries", "text",
            $"SELECT h.slot, LEFT(SUBSTRING(t.text, h.s / 2 + 1, CASE WHEN h.e = -1 THEN 2147483647 ELSE (h.e - h.s) / 2 + 1 END), {Limit("statementChars")}) AS statement_text,\n"
            + "       pa.dbid, d.name AS database_name,\n"
            + "       CASE WHEN t.text IS NULL THEN NULL WHEN LEFT(t.text, 4000) LIKE @own OR LEFT(t.text, 4000) LIKE @ownCall THEN 1 ELSE 0 END AS own\n"
            + "FROM (VALUES " + slots + ") AS h(slot, handle, plan_handle, s, e)\n"
            + "OUTER APPLY sys.dm_exec_sql_text(h.handle) AS t\n"
            + "OUTER APPLY (SELECT CONVERT(int, a.value) AS dbid FROM sys.dm_exec_plan_attributes(h.plan_handle) AS a WHERE a.attribute = N'dbid') AS pa\n"
            + "LEFT JOIN sys.databases AS d ON d.database_id = pa.dbid\n"
            + "WHERE h.handle IS NOT NULL\nOPTION (MAXDOP 1);",
            ["slot", "statement_text", "dbid", "database_name", "own"], parameters, ["recentQueries"], new HashSet<string> { "N'dbid'" });
        return [Clock("activity.queries"), stats, text];
    }

    // --- Session actions (activity.details and activity.kill) -------------------------------------------------------------

    /// <summary>What Kill runs before each session's batch: it never waits long on a lock (D-am §5.5).</summary>
    public const string KillPrologue = "SET NOCOUNT ON; SET LOCK_TIMEOUT 10000;\n";
    private static ActivityParameter Session() => Int("@session_id");
    private static ActivityParameter LoginTime() => new("@login_time", SqlDbType.DateTime);
    /// <summary>Every Details section after the session read reads only while the id is still that session: SQL Server can
    /// give a session id that ended to a new connection between statements, and a section must then read nothing rather
    /// than the new session's text, transactions or locks under the old one's header.</summary>
    internal const string SameSession = "EXISTS (SELECT 1 FROM sys.dm_exec_sessions AS g WHERE g.session_id = @session_id AND g.login_time = @login_time)";

    /// <summary>Details' statements by section, each run on its own (so a permission or a lock that stops one leaves the
    /// rest) on the monitor's pool with <see cref="Prologue"/>. "identity" checks visibility before the richer "session"
    /// statement's permissioned DMVs; "locks" only when asked. MARS requests rank as the sessions statement ranks them:
    /// a blocked one first, else the lowest.</summary>
    private static IReadOnlyList<ActivityStatement> Details() =>
    [
        new("activity.details", "identity",
            "SELECT s.session_id, CONVERT(bit, CASE WHEN s.login_time = @login_time THEN 1 ELSE 0 END) AS same_session\n"
            + "FROM sys.dm_exec_sessions AS s WHERE s.session_id = @session_id;",
            ["session_id", "same_session"], [Session(), LoginTime()], ["session"], NoLiterals),
        new("activity.details", "session",
            "SELECT s.session_id, s.login_time, CONVERT(bit, CASE WHEN s.login_time = @login_time THEN 1 ELSE 0 END) AS same_session, s.host_process_id, s.is_user_process,\n"
            + "       s.login_name, s.original_login_name, s.host_name, s.program_name, s.client_interface_name, s.status, s.transaction_isolation_level, s.cpu_time, s.reads,\n"
            + "       s.writes, s.logical_reads, s.memory_usage, s.open_transaction_count, s.last_request_start_time, s.last_request_end_time,\n"
            + "       c.client_net_address, c.net_transport, c.encrypt_option, c.auth_scheme,\n"
            + "       r.request_count, r.request_id, r.status AS request_status, r.command, r.total_elapsed_time, r.request_cpu_ms, r.request_logical_reads, r.request_reads,\n"
            + "       r.request_writes, r.blocking_session_id, r.wait_type, r.wait_time, r.wait_resource, r.percent_complete, r.granted_query_memory, r.dop,\n"
            + "       d.name AS database_name, SYSDATETIMEOFFSET() AS server_time\n"
            + "FROM sys.dm_exec_sessions AS s\n"
            + "LEFT JOIN sys.dm_exec_connections AS c ON c.session_id = s.session_id AND c.parent_connection_id IS NULL\n"
            + "LEFT JOIN (SELECT q.session_id, q.request_id, q.status, q.command, q.total_elapsed_time, q.blocking_session_id, q.wait_type, q.wait_time, q.wait_resource,\n"
            + "                  q.percent_complete, q.granted_query_memory, q.dop, q.database_id,\n"
            + "                  ROW_NUMBER() OVER (ORDER BY CASE WHEN q.blocking_session_id > 0 THEN 0 ELSE 1 END, q.request_id) AS request_rank, COUNT(*) OVER () AS request_count,\n"
            + "                  SUM(CONVERT(bigint, q.cpu_time)) OVER () AS request_cpu_ms, SUM(q.logical_reads) OVER () AS request_logical_reads, SUM(q.reads) OVER () AS request_reads,\n"
            + "                  SUM(q.writes) OVER () AS request_writes\n"
            + "           FROM sys.dm_exec_requests AS q WHERE q.session_id = @session_id) AS r ON r.session_id = s.session_id AND r.request_rank = 1\n"
            + "LEFT JOIN sys.databases AS d ON d.database_id = COALESCE(r.database_id, s.database_id)\n"
            + "WHERE s.session_id = @session_id;",
            ["session_id", "login_time", "same_session", "host_process_id", "is_user_process", "login_name", "original_login_name", "host_name", "program_name", "client_interface_name",
                "status", "transaction_isolation_level", "cpu_time", "reads", "writes", "logical_reads", "memory_usage", "open_transaction_count", "last_request_start_time",
                "last_request_end_time", "client_net_address", "net_transport", "encrypt_option", "auth_scheme", "request_count", "request_id", "request_status", "command",
                "total_elapsed_time", "request_cpu_ms", "request_logical_reads", "request_reads", "request_writes", "blocking_session_id", "wait_type", "wait_time", "wait_resource",
                "percent_complete", "granted_query_memory", "dop", "database_name", "server_time"],
            [Session(), LoginTime()], ["session"], NoLiterals),
        // Lengths in characters (DATALENGTH of nvarchar is bytes); a text asked for alone gets the other a length of 0.
        new("activity.details", "texts",
            "SELECT TOP (1) r.request_id,\n"
            + "       LEFT(SUBSTRING(t.text, r.statement_start_offset / 2 + 1, CASE WHEN r.statement_end_offset = -1 THEN 2147483647 ELSE (r.statement_end_offset - r.statement_start_offset) / 2 + 1 END),\n"
            + "            @statement_chars) AS statement_text,\n"
            + "       CASE WHEN r.statement_end_offset = -1 THEN DATALENGTH(t.text) / 2 - r.statement_start_offset / 2 ELSE (r.statement_end_offset - r.statement_start_offset) / 2 + 1 END AS statement_length,\n"
            + "       LEFT(t.text, @batch_chars) AS batch_text, DATALENGTH(t.text) / 2 AS batch_length\n"
            + "FROM sys.dm_exec_requests AS r\n"
            + "CROSS APPLY sys.dm_exec_sql_text(r.sql_handle) AS t\n"
            + "WHERE r.session_id = @session_id AND " + SameSession + "\n"
            + "ORDER BY CASE WHEN r.blocking_session_id > 0 THEN 0 ELSE 1 END, r.request_id;",
            ["request_id", "statement_text", "statement_length", "batch_text", "batch_length"], [Session(), LoginTime(), Int("@statement_chars"), Int("@batch_chars")], ["statement", "batch"], NoLiterals),
        new("activity.details", "inputBuffer",
            "SELECT ib.event_type, ib.parameters, LEFT(ib.event_info, @chars) AS event_info, DATALENGTH(ib.event_info) / 2 AS event_length\n"
            + "FROM sys.dm_exec_input_buffer(@session_id, NULL) AS ib WHERE " + SameSession + ";",
            ["event_type", "parameters", "event_info", "event_length"], [Session(), LoginTime(), Int("@chars")], ["inputBuffer"], NoLiterals),
        new("activity.details", "waits",
            $"SELECT TOP ({Limit("detailsWaits")}) w.wait_type, w.waiting_tasks_count, w.wait_time_ms, w.max_wait_time_ms, w.signal_wait_time_ms\n"
            + "FROM sys.dm_exec_session_wait_stats AS w WHERE w.session_id = @session_id AND " + SameSession + "\n"
            + "ORDER BY w.wait_time_ms DESC, w.wait_type;",
            ["wait_type", "waiting_tasks_count", "wait_time_ms", "max_wait_time_ms", "signal_wait_time_ms"], [Session(), LoginTime()], ["waits"], NoLiterals),
        // One row per transaction and database it touched; @rowCap is the cap plus one, to see truncation.
        new("activity.details", "transactions",
            "SELECT TOP (@rowCap) st.transaction_id, a.name, a.transaction_begin_time, a.transaction_type, a.transaction_state, st.is_user_transaction,\n"
            + "       dt.database_id, d.name AS database_name, dt.database_transaction_log_bytes_used, dt.database_transaction_log_bytes_reserved\n"
            + "FROM sys.dm_tran_session_transactions AS st\n"
            + "JOIN sys.dm_tran_active_transactions AS a ON a.transaction_id = st.transaction_id\n"
            + "LEFT JOIN sys.dm_tran_database_transactions AS dt ON dt.transaction_id = st.transaction_id\n"
            + "LEFT JOIN sys.databases AS d ON d.database_id = dt.database_id\n"
            + "WHERE st.session_id = @session_id AND " + SameSession + "\n"
            + "ORDER BY a.transaction_begin_time, st.transaction_id, dt.database_id;",
            ["transaction_id", "name", "transaction_begin_time", "transaction_type", "transaction_state", "is_user_transaction", "database_id", "database_name",
                "database_transaction_log_bytes_used", "database_transaction_log_bytes_reserved"], [Session(), LoginTime(), Int("@rowCap")], ["transactions"], NoLiterals),
        // The session's finished tasks and its running ones: pages allocated less pages freed, in each.
        new("activity.details", "tempdb",
            "SELECT ss.user_objects_alloc_page_count, ss.user_objects_dealloc_page_count, ss.internal_objects_alloc_page_count, ss.internal_objects_dealloc_page_count,\n"
            + "       ts.task_user_alloc, ts.task_user_dealloc, ts.task_internal_alloc, ts.task_internal_dealloc\n"
            + "FROM sys.dm_db_session_space_usage AS ss\n"
            + "OUTER APPLY (SELECT SUM(t.user_objects_alloc_page_count) AS task_user_alloc, SUM(t.user_objects_dealloc_page_count) AS task_user_dealloc,\n"
            + "                    SUM(t.internal_objects_alloc_page_count) AS task_internal_alloc, SUM(t.internal_objects_dealloc_page_count) AS task_internal_dealloc\n"
            + "             FROM sys.dm_db_task_space_usage AS t WHERE t.session_id = @session_id) AS ts\n"
            + "WHERE ss.session_id = @session_id AND " + SameSession + ";",
            ["user_objects_alloc_page_count", "user_objects_dealloc_page_count", "internal_objects_alloc_page_count", "internal_objects_dealloc_page_count", "task_user_alloc",
                "task_user_dealloc", "task_internal_alloc", "task_internal_dealloc"], [Session(), LoginTime()], ["tempdb"], NoLiterals),
        // On demand only (Load locks): sys.dm_tran_locks costs tens of ms even for a few locks.
        new("activity.details", "locks",
            "SELECT TOP (@rowCap) l.resource_type, l.resource_database_id, d.name AS database_name, l.request_mode, l.request_status, COUNT(*) AS lock_count\n"
            + "FROM sys.dm_tran_locks AS l\n"
            + "LEFT JOIN sys.databases AS d ON d.database_id = l.resource_database_id\n"
            + "WHERE l.request_session_id = @session_id AND " + SameSession + "\n"
            + "GROUP BY l.resource_type, l.resource_database_id, d.name, l.request_mode, l.request_status\n"
            + "ORDER BY COUNT(*) DESC, l.resource_type, l.resource_database_id, l.request_mode, l.request_status;",
            ["resource_type", "resource_database_id", "database_name", "request_mode", "request_status", "lock_count"], [Session(), LoginTime(), Int("@rowCap")], ["locks"], NoLiterals)
    ];

    /// <summary>Kill's batch for one session (D-am §5.5, run after <see cref="KillPrologue"/>): the state of the session
    /// (0 kill, 1 ended, 2 own, 3 changed, 4 system, 5 one of this backend's pool sessions), and KILL only for state 0. KILL
    /// takes no variable, so its text is built on the server from the int parameter; nothing typed reaches it. The checks and
    /// KILL are one batch on one connection, so only a reuse inside the batch itself could slip between them. @pools holds the
    /// pool program names of every connection of this backend, whatever its Application Name (SessionActions.PoolList), each
    /// framed by line feeds, so one parameter serves any number of connections and names cut to 128 characters.</summary>
    private static ActivityStatement Kill() =>
        new("activity.kill", "kill",
            "DECLARE @state int = CASE\n"
            + "    WHEN @session_id = @@SPID THEN 2\n"
            + "    WHEN NOT EXISTS (SELECT 1 FROM sys.dm_exec_sessions AS s WHERE s.session_id = @session_id) THEN 1\n"
            + "    WHEN EXISTS (SELECT 1 FROM sys.dm_exec_sessions AS s WHERE s.session_id = @session_id AND s.is_user_process = 0) THEN 4\n"
            + "    WHEN NOT EXISTS (SELECT 1 FROM sys.dm_exec_sessions AS s WHERE s.session_id = @session_id AND s.login_time = @login_time\n"
            + "                     AND ISNULL(s.host_process_id, -1) = ISNULL(@host_process_id, -1)) THEN 3\n"
            + "    WHEN EXISTS (SELECT 1 FROM sys.dm_exec_sessions AS s WHERE s.session_id = @session_id AND s.host_process_id = @backend_pid\n"
            + "                 AND CHARINDEX(NCHAR(10) + s.program_name + NCHAR(10), @pools) > 0) THEN 5\n"
            + "    ELSE 0 END;\n"
            + "DECLARE @kill_text nvarchar(32) = N'KILL ' + CONVERT(nvarchar(11), @session_id) + N';';\n"
            + "SELECT @state AS state;\n"
            + "IF @state = 0 EXEC (@kill_text);",
            ["state"], [Session(), LoginTime(), Int("@host_process_id"), Int("@backend_pid"), new("@pools", SqlDbType.NVarChar, -1)],
            ["kill"], new HashSet<string> { "N'KILL '", "N';'" });

    // --- SQL Server Agent job names (AG-16) ------------------------------------------------------------------------------

    /// <summary>Job ids (and job and step pairs) one name read asks for (TypeScript's activityLimits.agentJobSlots).</summary>
    public const int AgentJobSlots = 16;
    private static ActivityParameter JobId(string name) => new(name, SqlDbType.UniqueIdentifier);
    private static readonly string[] AgentJobFeeds = ["sessions", "blocking", "activeQueries"];

    /// <summary>The names of the jobs the sampled sessions run, by the ids their program names carry (AgentJobNames): msdb's
    /// sysjobs_view, which shows each login the jobs its Agent role may see. Run after the sessions statement, only for ids not
    /// kept, so it is not one of the probe's <see cref="Statements"/>; a refusal names nothing and the rows keep the decoded id.
    /// Unused slots are NULL, which IN never matches.</summary>
    public static readonly ActivityStatement AgentJobs = new("activity.sessions", "agentJobs",
        "SELECT TOP (@take) j.job_id, j.name\nFROM msdb.dbo.sysjobs_view AS j\nWHERE j.job_id IN (" + string.Join(", ", Enumerable.Range(0, AgentJobSlots).Select(slot => "@job" + slot)) + ")\n"
        + "ORDER BY j.job_id;",
        ["job_id", "name"], [Int("@take"), .. Enumerable.Range(0, AgentJobSlots).Select(slot => JobId("@job" + slot))], AgentJobFeeds, NoLiterals);

    /// <summary>The names of the steps the sampled sessions run, by job and step id: msdb's sysjobsteps, which only sysadmin may
    /// read (an Agent role gets the job's name without its steps'). Unused pairs are NULL, which no row equals.</summary>
    public static readonly ActivityStatement AgentSteps = new("activity.sessions", "agentSteps",
        "SELECT TOP (@take) s.job_id, s.step_id, s.step_name\nFROM msdb.dbo.sysjobsteps AS s\nWHERE "
        + string.Join("\n   OR ", Enumerable.Range(0, AgentJobSlots).Select(slot => $"(s.job_id = @job{slot} AND s.step_id = @step{slot})")) + "\n"
        + "ORDER BY s.job_id, s.step_id;",
        ["job_id", "step_id", "step_name"], [Int("@take"), .. Enumerable.Range(0, AgentJobSlots).SelectMany(slot => new[] { JobId("@job" + slot), Int("@step" + slot) })], AgentJobFeeds, NoLiterals);

    // --- TempDB & Memory probe (activity.memory) and manual one-shot buffer pool snapshot -----------------------------

    /// <summary>The fifth Activity Monitor probe (<c>activity.memory</c>): TempDB file space allocation and active TempDB
    /// sessions explicitly queried from <c>tempdb.sys.*</c> (never unqualified <c>sys.*</c>, which queries <c>master</c>!)
    /// plus top 30 memory clerks from <c>sys.dm_os_memory_clerks</c> (excluding DAC node 64). Computes no rates, so no
    /// clock query is needed. Gated off on Azure SQL Database and paused whenever the TempDB &amp; Memory pane is hidden or
    /// showing the manual Buffer Pool sub-view.</summary>
    private static IReadOnlyList<ActivityStatement> Memory() =>
    [
        new("activity.memory", "tempdbFiles",
            "SELECT TOP (@rowCap) f.file_id, mf.name AS file_name,\n"
            + "       f.total_page_count, f.allocated_extent_page_count, f.unallocated_extent_page_count,\n"
            + "       f.user_object_reserved_page_count, f.internal_object_reserved_page_count, f.version_store_reserved_page_count\n"
            + "FROM tempdb.sys.dm_db_file_space_usage AS f\n"
            + "LEFT JOIN sys.master_files AS mf ON mf.database_id = 2 AND mf.file_id = f.file_id\n"
            + "ORDER BY f.total_page_count DESC, f.file_id;",
            ["file_id", "file_name", "total_page_count", "allocated_extent_page_count", "unallocated_extent_page_count",
                "user_object_reserved_page_count", "internal_object_reserved_page_count", "version_store_reserved_page_count"],
            [Int("@rowCap")], ["tempdbSpace"], NoLiterals),
        new("activity.memory", "tempdbSessions",
            "SELECT TOP (@rowCap) s.session_id, s.login_name, d.name AS database_name, s.status, s.host_name, s.program_name,\n"
            + "       ss.user_objects_alloc_page_count, ss.user_objects_dealloc_page_count,\n"
            + "       ss.internal_objects_alloc_page_count, ss.internal_objects_dealloc_page_count,\n"
            + "       ISNULL(ts.task_user_alloc, 0) AS task_user_alloc, ISNULL(ts.task_user_dealloc, 0) AS task_user_dealloc,\n"
            + "       ISNULL(ts.task_internal_alloc, 0) AS task_internal_alloc, ISNULL(ts.task_internal_dealloc, 0) AS task_internal_dealloc\n"
            + "FROM tempdb.sys.dm_db_session_space_usage AS ss\n"
            + "JOIN sys.dm_exec_sessions AS s ON s.session_id = ss.session_id\n"
            + "LEFT JOIN sys.databases AS d ON d.database_id = s.database_id\n"
            + "LEFT JOIN (SELECT t.session_id,\n"
            + "                  SUM(t.user_objects_alloc_page_count) AS task_user_alloc,\n"
            + "                  SUM(t.user_objects_dealloc_page_count) AS task_user_dealloc,\n"
            + "                  SUM(t.internal_objects_alloc_page_count) AS task_internal_alloc,\n"
            + "                  SUM(t.internal_objects_dealloc_page_count) AS task_internal_dealloc\n"
            + "           FROM tempdb.sys.dm_db_task_space_usage AS t\n"
            + "           GROUP BY t.session_id) AS ts ON ts.session_id = ss.session_id\n"
            + "WHERE (CASE WHEN (ss.user_objects_alloc_page_count - ss.user_objects_dealloc_page_count + ISNULL(ts.task_user_alloc, 0) - ISNULL(ts.task_user_dealloc, 0)) > 0\n"
            + "            THEN (ss.user_objects_alloc_page_count - ss.user_objects_dealloc_page_count + ISNULL(ts.task_user_alloc, 0) - ISNULL(ts.task_user_dealloc, 0)) ELSE 0 END\n"
            + "     + CASE WHEN (ss.internal_objects_alloc_page_count - ss.internal_objects_dealloc_page_count + ISNULL(ts.task_internal_alloc, 0) - ISNULL(ts.task_internal_dealloc, 0)) > 0\n"
            + "            THEN (ss.internal_objects_alloc_page_count - ss.internal_objects_dealloc_page_count + ISNULL(ts.task_internal_alloc, 0) - ISNULL(ts.task_internal_dealloc, 0)) ELSE 0 END) > 0\n"
            + "ORDER BY (CASE WHEN (ss.user_objects_alloc_page_count - ss.user_objects_dealloc_page_count + ISNULL(ts.task_user_alloc, 0) - ISNULL(ts.task_user_dealloc, 0)) > 0\n"
            + "               THEN (ss.user_objects_alloc_page_count - ss.user_objects_dealloc_page_count + ISNULL(ts.task_user_alloc, 0) - ISNULL(ts.task_user_dealloc, 0)) ELSE 0 END\n"
            + "        + CASE WHEN (ss.internal_objects_alloc_page_count - ss.internal_objects_dealloc_page_count + ISNULL(ts.task_internal_alloc, 0) - ISNULL(ts.task_internal_dealloc, 0)) > 0\n"
            + "               THEN (ss.internal_objects_alloc_page_count - ss.internal_objects_dealloc_page_count + ISNULL(ts.task_internal_alloc, 0) - ISNULL(ts.task_internal_dealloc, 0)) ELSE 0 END) DESC,\n"
            + "         (ss.user_objects_alloc_page_count + ss.internal_objects_alloc_page_count + ISNULL(ts.task_user_alloc, 0) + ISNULL(ts.task_internal_alloc, 0)) DESC,\n"
            + "         s.session_id;",
            ["session_id", "login_name", "database_name", "status", "host_name", "program_name",
                "user_objects_alloc_page_count", "user_objects_dealloc_page_count", "internal_objects_alloc_page_count", "internal_objects_dealloc_page_count",
                "task_user_alloc", "task_user_dealloc", "task_internal_alloc", "task_internal_dealloc"],
            [Int("@rowCap")], ["tempdbSessions"], NoLiterals),
        new("activity.memory", "memoryClerks",
            "SELECT TOP (@rowCap) c.type AS clerk_type,\n"
            + "       SUM(c.pages_kb) AS pages_kb,\n"
            + "       SUM(c.virtual_memory_reserved_kb) AS vm_reserved_kb,\n"
            + "       SUM(c.virtual_memory_committed_kb) AS vm_committed_kb,\n"
            + "       SUM(c.awe_allocated_kb) AS awe_kb,\n"
            + "       SUM(c.shared_memory_committed_kb) AS shared_committed_kb,\n"
            + "       COUNT(DISTINCT c.memory_node_id) AS node_count\n"
            + "FROM sys.dm_os_memory_clerks AS c\n"
            + "WHERE c.memory_node_id <> 64\n"
            + "GROUP BY c.type\n"
            + "HAVING SUM(c.pages_kb) > 0 OR SUM(c.virtual_memory_committed_kb) > 0 OR SUM(c.awe_allocated_kb) > 0\n"
            + "ORDER BY SUM(c.pages_kb) DESC, c.type;",
            ["clerk_type", "pages_kb", "vm_reserved_kb", "vm_committed_kb", "awe_kb", "shared_committed_kb", "node_count"],
            [Int("@rowCap")], ["memoryClerks"], NoLiterals)
    ];

    /// <summary>Manual one-shot buffer pool breakdown (<c>activity.bufferPoolSnapshot</c>, <c>OPTION (MAXDOP 1)</c>):
    /// never sampled by a repeating <c>LiveService</c> probe to avoid buffer-pool latch stalls on large-RAM servers.
    /// Window aggregates compute pool-wide totals across every database in the same scan before <c>TOP (@rowCap)</c>
    /// trims the returned list, so totals and <c>Share (%)</c> reflect the entire buffer pool even when &gt; 200
    /// databases are cached.</summary>
    public static readonly ActivityStatement BufferPoolSnapshot = new("activity.bufferPoolSnapshot", "bufferPool",
        "SELECT TOP (@rowCap) b.database_id, d.name AS database_name,\n"
        + "       COUNT_BIG(*) AS page_count,\n"
        + "       SUM(CASE WHEN b.is_modified = 1 THEN CONVERT(bigint, 1) ELSE CONVERT(bigint, 0) END) AS dirty_page_count,\n"
        + "       SUM(CONVERT(bigint, b.free_space_in_bytes)) AS free_space_bytes,\n"
        + "       SUM(COUNT_BIG(*)) OVER () AS pool_total_pages,\n"
        + "       SUM(SUM(CASE WHEN b.is_modified = 1 THEN CONVERT(bigint, 1) ELSE CONVERT(bigint, 0) END)) OVER () AS pool_dirty_pages,\n"
        + "       SUM(SUM(CONVERT(bigint, b.free_space_in_bytes))) OVER () AS pool_free_bytes,\n"
        + "       SYSDATETIMEOFFSET() AS captured_at\n"
        + "FROM sys.dm_os_buffer_descriptors AS b\n"
        + "LEFT JOIN sys.databases AS d ON d.database_id = b.database_id\n"
        + "GROUP BY b.database_id, d.name\n"
        + "ORDER BY COUNT_BIG(*) DESC, b.database_id\n"
        + "OPTION (MAXDOP 1);",
        ["database_id", "database_name", "page_count", "dirty_page_count", "free_space_bytes",
            "pool_total_pages", "pool_dirty_pages", "pool_free_bytes", "captured_at"],
        [Int("@rowCap")], ["bufferPool"], NoLiterals);

    /// <summary>Statements of the session actions, which are methods rather than probes: their lint knows them by name.</summary>
    private static readonly HashSet<string> Methods = new(["activity.details", "activity.kill", ActivityPlanSql.Method, "activity.bufferPoolSnapshot"], StringComparer.Ordinal);

    /// <summary>The probe's (or session action's) statements for a render, in the order they run. Azure SQL Database's variants arrive with AM6.</summary>
    public static IReadOnlyList<ActivityStatement> Statements(string probe, ActivityRender render)
    {
        if (render.Band < ActivityCatalog.Current.MinBand || render.Band > ActivityCatalog.Current.MaxBand) throw new RequestException("BACKEND_ERROR", "No Activity Monitor SQL for this version band.");
        if (!ActivityCatalog.Current.Available(render.Edition)) throw new RequestException("BACKEND_ERROR", "No Activity Monitor SQL for this kind of server yet.");
        return probe switch
        {
            "activity.overview" => Overview(),
            "activity.sessions" => Sessions(render.ServerState),
            "activity.resources" => Resources(),
            "activity.queries" => Queries(render.TotalSpills),
            "activity.memory" => Memory(),
            "activity.details" => Details(),
            "activity.kill" => [Kill()],
            ActivityPlanSql.Method => ActivityPlanSql.All,
            "activity.bufferPoolSnapshot" => [BufferPoolSnapshot],
            _ => throw new RequestException("BACKEND_ERROR", "Unknown Activity Monitor probe or method.")
        };
    }

    /// <summary>The version band the SQL is written for, or null when the monitor cannot serve the server: box editions by
    /// their major version (2016 onward), Managed Instance by the catalog it has (it reports 12).</summary>
    public static int? BandOf(int major, int engineEdition, int catalogBand)
    {
        var catalog = ActivityCatalog.Current;
        var edition = catalog.EditionOf(engineEdition);
        if (edition is null || !catalog.Available(edition)) return null;
        if (edition == "managedInstance") return Math.Clamp(Math.Max(major, catalogBand), catalog.MinBand, catalog.MaxBand);
        return major < catalog.MinBand ? null : Math.Min(major, catalog.MaxBand);
    }

    /// <summary>Every render the lint checks: each band, each available kind of server, both spill variants, with and without
    /// server state.</summary>
    public static IEnumerable<ActivityRender> Renders()
    {
        var catalog = ActivityCatalog.Current;
        foreach (var state in new[] { true, false })
            foreach (var edition in new[] { "box", "managedInstance", "azureSqlDatabase" }.Where(catalog.Available))
                for (var band = catalog.MinBand; band <= catalog.MaxBand; band++)
                    foreach (var spills in new[] { false, true }) yield return new(band, edition, spills, state);
    }

    // --- Lint -----------------------------------------------------------------------------------------------------------

    /// <summary>Metadata built-ins ignore the isolation level (behind uncommitted DDL they wait out LOCK_TIMEOUT and fail with 1222;
    /// <see cref="CatalogSql.Builtins"/>); the others read or change state no sample may.</summary>
    internal static IReadOnlyList<string> ForbiddenTokens => Forbidden;
    private static readonly string[] Forbidden =
    [
        .. CatalogSql.Builtins, "DB_NAME(", "FILE_NAME(", "OBJECT_ID(", "INDEXPROPERTY(", "SERVERPROPERTY(", "HAS_PERMS_BY_NAME(", "COL_LENGTH(", "sys.sysprocesses", "sys.sysperfinfo",
        "fn_varbintohexstr", "dm_tran_locks", "dm_os_buffer_descriptors", "sp_executesql", "tempdb"
    ];
    /// <summary>What the capability probe alone may call.</summary>
    private static readonly string[] CapabilityTokens = ["HAS_PERMS_BY_NAME(", "COL_LENGTH("];
    /// <summary>Columns and views that appear only from a version band, or with a capability, or on one kind of server.</summary>
    private static readonly (string Token, int Since)[] Gates = [("total_cpu_usage_ms", 13), ("total_scheduler_delay_ms", 13), ("r.dop", 13), ("total_grant_kb", 13), ("dm_exec_input_buffer", 13), ("dm_exec_session_wait_stats", 13)];
    private static readonly string[] SpillTokens = ["total_spills", "last_spills"];
    private static readonly string[] AzureOnly = ["dm_db_resource_stats", "sys.database_files", "dm_db_wait_stats"];
    private static readonly string[] NeverOnAzure = ["sys.master_files", "tempdb.sys.", "dm_os_buffer_descriptors"];

    [GeneratedRegex(@"N?'(?:[^']|'')*'")]
    private static partial Regex LiteralPattern();
    [GeneratedRegex(@"\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE|CREATE|ALTER|DROP|GRANT|DENY|REVOKE|KILL|BACKUP|RESTORE|DBCC|WAITFOR|EXEC|EXECUTE|INTO|USE|SET|BEGIN|COMMIT|ROLLBACK|SAVE|RECONFIGURE|SHUTDOWN|OPENROWSET|OPENQUERY|OPENDATASOURCE)\b", RegexOptions.IgnoreCase)]
    private static partial Regex Keyword();
    [GeneratedRegex(@"\bSELECT\s+(?:DISTINCT\s+)?(?:TOP\s*\([^)]*\)\s*)?(?:\w+\.)?\*", RegexOptions.IgnoreCase)]
    private static partial Regex SelectStar();
    [GeneratedRegex(@"\bTOP\b(?:\s*\(\s*(?<arg>@\w+|\d+)\s*\))?", RegexOptions.IgnoreCase)]
    private static partial Regex Top();
    [GeneratedRegex(@"\bORDER\s+BY\b", RegexOptions.IgnoreCase)]
    private static partial Regex OrderBy();
    // A window's ORDER BY orders no TOP; parentheses nest two deep inside one at most.
    [GeneratedRegex(@"\bOVER\s*\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)", RegexOptions.IgnoreCase)]
    private static partial Regex OverClause();
    [GeneratedRegex(@"(?<!@)@(?!@)\w+")]
    private static partial Regex Variable();
    [GeneratedRegex(@"\bDECLARE\s+(@\w+)", RegexOptions.IgnoreCase)]
    private static partial Regex Local();
    [GeneratedRegex(@"@kill_text\b", RegexOptions.IgnoreCase)]
    private static partial Regex KillTextUse();

    /// <summary>The one dynamic statement any Activity Monitor SQL may run, and the text it is built from: KILL and the
    /// session id, converted on the server from an int parameter.</summary>
    private const string KillExec = "EXEC (@kill_text)";
    private const string KillText = "DECLARE @kill_text nvarchar(32) = N'KILL ' + CONVERT(nvarchar(11), @session_id) + N';';";
    private static bool IsKill(ActivityStatement statement) => statement is { Probe: "activity.kill", Id: "kill" };
    private static bool IsLocks(ActivityStatement statement) => statement is { Probe: "activity.details", Id: "locks" };
    private static bool IsTempdbRead(ActivityStatement statement) => statement is { Probe: "activity.memory", Id: "tempdbFiles" or "tempdbSessions" };
    private static bool IsBufferPool(ActivityStatement statement) => statement is { Probe: "activity.bufferPoolSnapshot", Id: "bufferPool" };

    /// <summary>Problems with one rendered statement; empty when it passes.</summary>
    public static List<string> Lint(ActivityStatement statement, ActivityRender render)
    {
        var text = statement.Text;
        var problems = new List<string>();
        var code = Regex.Replace(LiteralPattern().Replace(text, "''"), @"--[^\n]*|/\*.*?\*/", " ", RegexOptions.Singleline);
        var capabilities = statement == Capabilities;
        // Scoped exemptions: capability probe asks permissions; Details locks reads dm_tran_locks; activity.memory reads
        // tempdb.sys.dm_db_* DMVs; only the manual one-shot buffer pool snapshot may read dm_os_buffer_descriptors.
        foreach (var token in CatalogSql.Uses(code, Forbidden))
            if (!(capabilities && CapabilityTokens.Contains(token))
                && !(token == "dm_tran_locks" && IsLocks(statement))
                && !(token == "tempdb" && IsTempdbRead(statement) && code.Contains("tempdb.sys.dm_db_", StringComparison.OrdinalIgnoreCase))
                && !(token == "dm_os_buffer_descriptors" && IsBufferPool(statement)))
                problems.Add("uses " + token);
        if (IsBufferPool(statement) && !text.EndsWith("OPTION (MAXDOP 1);", StringComparison.Ordinal))
            problems.Add("does not end with OPTION (MAXDOP 1)");
        problems.AddRange(CatalogSql.SecretUses(code));
        problems.AddRange(CatalogSql.GluedNumbers(code));
        if (code.Contains('#')) problems.Add("names a temporary object");
        // Only Kill runs dynamic SQL: once, and only KILL with the session id an int parameter gives it. @kill_text appears only
        // where it is declared and run, so no assignment (SELECT @kill_text = ...) can feed EXEC other text.
        if (IsKill(statement))
        {
            if (code.Split(KillExec).Length != 2 || !text.Contains(KillText, StringComparison.Ordinal) || KillTextUse().Matches(code).Count != 2
                || statement.Parameters.SingleOrDefault(parameter => parameter.Name == "@session_id")?.Type != SqlDbType.Int)
                problems.Add("builds KILL from something other than the int @session_id");
            code = code.Replace(KillExec, " ", StringComparison.Ordinal);
        }
        foreach (Match keyword in Keyword().Matches(code)) problems.Add("uses " + keyword.Value.ToUpperInvariant());
        if (SelectStar().IsMatch(code)) problems.Add("selects *");
        var tops = Top().Matches(code);
        foreach (Match top in tops)
        {
            var arg = top.Groups["arg"];
            if (!arg.Success) problems.Add("has a TOP without a parenthesised parameter or literal");
            else if (!arg.Value.StartsWith('@') && int.Parse(arg.Value, System.Globalization.CultureInfo.InvariantCulture) > 20) problems.Add("has a TOP literal above 20");
        }
        if (OrderBy().Matches(OverClause().Replace(code, " ")).Count < tops.Count) problems.Add("has a TOP without an ORDER BY");
        if (ActivityCatalog.Current.Probes.TryGetValue(statement.Probe, out var probe))
        {
            if (probe.Maxdop1 && statement.Id != "clock" && !text.EndsWith("OPTION (MAXDOP 1);", StringComparison.Ordinal)) problems.Add("does not end with OPTION (MAXDOP 1)");
        }
        else if (!capabilities && !Methods.Contains(statement.Probe)) problems.Add("belongs to no probe");
        if (!text.TrimEnd().EndsWith(';')) problems.Add("does not end with a semicolon");
        foreach (Match literal in LiteralPattern().Matches(text))
            if (!statement.Literals.Contains(literal.Value)) problems.Add("has the literal " + literal.Value);
        var declared = statement.Parameters.Select(parameter => parameter.Name).ToHashSet(StringComparer.Ordinal);
        var locals = Local().Matches(code).Select(match => match.Groups[1].Value).ToHashSet(StringComparer.Ordinal);
        var used = Variable().Matches(code).Select(match => match.Value).Where(name => !locals.Contains(name)).ToHashSet(StringComparer.Ordinal);
        foreach (var name in used.Except(declared)) problems.Add("uses the undeclared " + name);
        foreach (var name in declared.Except(used)) problems.Add("declares the unused " + name);
        foreach (var (token, since) in Gates) if (render.Band < since && code.Contains(token, StringComparison.Ordinal)) problems.Add("uses " + token + " below band " + since);
        if (!render.TotalSpills) foreach (var token in SpillTokens) if (code.Contains(token, StringComparison.Ordinal)) problems.Add("uses " + token + " without the capability");
        var azure = render.Edition == "azureSqlDatabase";
        foreach (var token in AzureOnly) if (!azure && code.Contains(token, StringComparison.OrdinalIgnoreCase)) problems.Add("uses " + token + " outside Azure SQL Database");
        foreach (var token in NeverOnAzure) if (azure && code.Contains(token, StringComparison.OrdinalIgnoreCase)) problems.Add("uses " + token + " on Azure SQL Database");
        if (statement.Columns.Count == 0 || statement.Columns.Distinct(StringComparer.OrdinalIgnoreCase).Count() != statement.Columns.Count) problems.Add("has no or duplicate column names");
        return problems;
    }

    /// <summary>Every statement of every probe, session action and render, and the capability probe, with its problems.</summary>
    public static IEnumerable<(string Name, List<string> Problems)> Lint()
    {
        foreach (var render in Renders())
            foreach (var probe in ActivityCatalog.Current.Probes.Keys.Concat(Methods))
                foreach (var statement in Statements(probe, render))
                    yield return ($"{probe} {statement.Id} ({render.Edition} band {render.Band}{(render.TotalSpills ? ", spills" : "")}{(render.ServerState ? "" : ", limited")})", Lint(statement, render));
        // The Agent name reads run only with server state (no other session is seen without it), on every band and kind of server.
        foreach (var render in Renders().Where(render => render.ServerState))
            foreach (var statement in new[] { AgentJobs, AgentSteps })
                yield return ($"activity.sessions {statement.Id} ({render.Edition} band {render.Band}{(render.TotalSpills ? ", spills" : "")})", Lint(statement, render));
        yield return ("capabilities", Lint(Capabilities, new(ActivityCatalog.Current.MinBand, "box")));
    }
}
