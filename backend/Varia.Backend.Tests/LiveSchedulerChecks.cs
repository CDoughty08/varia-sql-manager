using System.Text.Json;
using Microsoft.Data.SqlClient;
using Varia.Backend.Explorer;
using Varia.Backend.Activity;
using Varia.Backend.Live;
using Varia.Backend.Plans;
using Varia.Backend.Protocol;
using Varia.Backend.Results;

namespace Varia.Backend.Tests;

/// <summary>Offline checks of the live scheduler and the SQL sources' parts that need no server: the catalogue's scheduler
/// fields, LiveSql's text and lint, the delta engine, the schedule on a fake clock (phases, fixed rate, quick second sample,
/// back-off, load guard, refresh gaps, terminal probes), the live gates, resume tokens, error mapping, and the loop over a
/// scripted sampler (stop-and-wait, no overlap, idle, failed ends, resume, spid).</summary>
internal static class LiveSchedulerChecks
{
    private const int Credit = 64 * 1024;

    public static async Task RunAsync(Action<bool, string> check)
    {
        CatalogChecks(check);
        SqlChecks(check);
        DeltaChecks(check);
        ScheduleChecks(check);
        await GateChecks(check);
        await TurnChecks(check);
        SharedChecks(check);
        ResumeChecks(check);
        ErrorChecks(check);
        await LoopChecks(check);
        await SamplerChecks(check);
        await ServiceChecks(check);
    }

    private static void CatalogChecks(Action<bool, string> check)
    {
        var catalog = LiveCatalog.Current;
        check(catalog.Limits is { StatementsPerConnection: 2, Statements: 8, BudgetMs: { Min: 500, Max: 10_000 }, BackoffMs: 60_000, IdleMs: 30_000 },
            "the live limits carry the scheduler's gates (2 per connection, 8 in all), budget range, back-off cap and idle threshold");
        check(catalog.Sources.TryGetValue("activity", out var activity) && activity is { Scope: "server", TestOnly: false } && activity.Probes.SequenceEqual(ActivityCatalog.Current.LiveProbes)
            && activity.Probes.SequenceEqual([ActivityReader.OverviewProbe, ActivityReader.SessionsProbe, "activity.resources", ActivityReader.QueriesProbe, ActivityReader.MemoryProbe])
            && catalog.Probes[ActivityReader.OverviewProbe] is { IntervalMs: { Default: 2000, Min: 1000, Max: 60_000 }, MaxDutyCycle: 0.2, Permission: "serverState", Gates: { MinMajor: 13 } } overview
            && overview.Gates.Editions.SequenceEqual([1, 2, 3, 4, 8]) && overview.Budget is { Min: 500, Max: 5000 }
            && overview.Series.Select(series => series.Id).SequenceEqual(ActivityCatalog.Current.Probes[ActivityReader.OverviewProbe].Series)
            && overview.Series.Take(3).Select(series => series.Id + ":" + series.Counter).SequenceEqual(["cpuPercent:cpuPercent", "schedulerDelay:msPerSecond", "waitingTasks:msPerSecond"])
            && catalog.Probes[ActivityReader.SessionsProbe] is { Permission: "none", FilterMode: "memory" } sessions && sessions.Status.SequenceEqual(ActivityCatalog.Current.Statuses)
            && sessions.Series.All(series => series.Counter == "gauge"),
            "the embedded catalogue ships the Activity Monitor source with the activity catalogue's probes: the overview's 21 series (2 s by default, 1 to 60 s, a 0.2 load guard, server state, 2016 and later on box and Managed Instance) and the sessions probe, which runs without server state and works out its own series");
        // The reader writes cells in the activity catalogue's column order, then a toned table's tone column (ActivityRowWriter);
        // the live tables must have the same columns in it.
        var shapes = activity!.Probes.SelectMany(probe => catalog.Probes[probe].Tables.Select(table => (Live: table, Activity: ActivityCatalog.Current.Table(table.Id))))
            .Where(pair => pair.Live.Columns.Count != new ActivityRowWriter(pair.Activity).Count || pair.Live.Mode != "snapshot"
                || pair.Live.Columns.Zip(pair.Activity.Columns).Any(column => !column.First.Id.EndsWith(column.Second.Id[1..], StringComparison.Ordinal) || column.First.DataType != LiveType(column.Second.Type))
                || pair.Activity.Tones.Count > 0 && pair.Live.Columns[^1] is not { Role: "tone", DataType: "nvarchar" })
            .Select(pair => pair.Live.Id).ToList();
        check(shapes.Count == 0, "every live Activity Monitor table has the activity catalogue's columns, in its order and with its types, and a toned table ends with the tone column: " + string.Join(", ", shapes));
        check(catalog.Sources.TryGetValue("ssis.catalog", out var ssis) && ssis is { Scope: "ssisdb", TestOnly: false } && ssis.Probes.SequenceEqual([LiveSql.CatalogProbe])
            && catalog.Probes[LiveSql.CatalogProbe] is { IntervalMs: { Default: 30_000, Min: 10_000, Max: 300_000 }, Permission: "none", Gates: null, Series.Count: 0, Tables.Count: 0 } probe
            && probe.Budget is { Min: 500, Max: 10_000 } && probe.Status.SequenceEqual(LiveSql.FingerprintIds.SelectMany(id => new[] { id + "Count", id + "Checksum" })),
            "the embedded catalogue ships the SSIS Catalog source (scope ssisdb) with its tree probe: every 30 s (10 s to 300 s), a 10 s budget, and a count and checksum per fingerprinted view, in LiveSql's order");
    }

    private static string LiveType(string activityType) => activityType switch { "text" => "nvarchar", "bool" => "bit", _ => activityType };

    /// <summary>Statements the live lint's word boundaries and deny list once let through. T-SQL ends a number where its digits
    /// end (SQL Server 2025 deletes the row for <c>SELECT 1DELETE FROM @t</c> and runs the text for <c>SELECT 1e1EXEC (…)</c>), and
    /// a statement kind the deny list did not name passed. Every lint that reuses the live lint refuses each of them.</summary>
    internal static readonly (string Name, string Statement)[] LiveLintNearMisses =
    [
        ("glued delete", "DECLARE @t TABLE (a int); SELECT 1DELETE FROM @t;"),
        ("glued exponent exec", "SELECT 1e1EXEC (N'SELECT 42');"),
        ("glued decimal exec", "SELECT 1.5EXEC (N'SELECT 42');"),
        ("glued money exec", "SELECT $1EXEC (N'SELECT 42');"),
        ("glued hex insert", "DECLARE @t TABLE (a int); SELECT 0xINSERT @t VALUES (1);"),
        ("set option", "SELECT 1 AS a; SET IMPLICIT_TRANSACTIONS ON;"),
        ("receive", "SELECT 1 AS a; RECEIVE message_body FROM dbo.q;"),
        ("send", "DECLARE @h uniqueidentifier; SEND ON CONVERSATION @h (N'x');"),
        ("end conversation", "DECLARE @h uniqueidentifier; END CONVERSATION @h;"),
        ("begin dialog", "DECLARE @h uniqueidentifier; BEGIN DIALOG @h FROM SERVICE s TO SERVICE N's';"),
        ("checkpoint", "SELECT 1 AS a; CHECKPOINT;"),
        ("setuser", "SELECT 1 AS a; SETUSER;"),
        ("revert", "SELECT 1 AS a; REVERT;"),
        ("disable trigger", "SELECT 1 AS a; DISABLE TRIGGER t ON dbo.x;"),
        ("enable trigger", "SELECT 1 AS a; ENABLE TRIGGER t ON dbo.x;"),
        ("writetext", "DECLARE @p varbinary(16); WRITETEXT dbo.t.c @p N'x';"),
        ("next value for", "SELECT NEXT VALUE FOR dbo.s AS n;"),
        ("raiserror with log", "SELECT 1 AS a; RAISERROR (N'x', 10, 1) WITH LOG;"),
        ("if print", "SELECT 1 AS a; IF 1 = 1 PRINT N'x';"),
        // SQL Server reads U+200B and U+001F as whitespace; .NET's \s does not, so they split a multi-word pattern.
        ("next value for split by a zero-width space", "SELECT NEXT​VALUE FOR dbo.s AS n;"),
        ("next value for split by a unit separator", "SELECT NEXT\u001FVALUE\u001FFOR dbo.s AS n;"),
        ("built-in split by a zero-width space", "SELECT OBJECT_NAME​(3) AS n;"),
        ("four-part name", "SELECT o.name FROM L.master.sys.objects AS o;"),
        ("four-part name, bracketed", "SELECT o.name FROM [L].[master].[sys].[objects] AS o;"),
        ("four-part name, default parts", "SELECT o.name FROM L..sys.objects AS o;"),
        ("four-part name, spaced", "SELECT o.name FROM L . master . sys . objects AS o;"),
        ("exclusive lock hint", "SELECT COUNT(*) AS n FROM sys.objects WITH (TABLOCKX);"),
        ("update lock hint", "SELECT COUNT(*) AS n FROM sys.objects WITH (UPDLOCK, HOLDLOCK);"),
        ("exclusive row lock hint", "SELECT COUNT(*) AS n FROM sys.objects WITH (XLOCK);"),
        ("table lock hint", "SELECT COUNT(*) AS n FROM sys.objects WITH (TABLOCK);"),
        ("page lock hint", "SELECT COUNT(*) AS n FROM sys.objects WITH (PAGLOCK);"),
        ("serializable hint", "SELECT COUNT(*) AS n FROM sys.objects WITH (SERIALIZABLE);"),
        ("repeatable read hint", "SELECT COUNT(*) AS n FROM sys.objects WITH (REPEATABLEREAD);"),
        ("read committed lock hint", "SELECT COUNT(*) AS n FROM sys.objects WITH (READCOMMITTEDLOCK);"),
        ("unbounded recursion", "WITH r AS (SELECT 1 AS a UNION ALL SELECT a + 1 FROM r) SELECT a FROM r OPTION (MAXRECURSION 0);"),
        ("name-resolving built-ins", "SELECT IDENT_CURRENT(N'dbo.t') AS i, TYPE_ID(N'int') AS t;"),
        ("statistics date", "SELECT STATS_DATE (1, 1) AS s;"),
        ("principal id", "SELECT DATABASE_PRINCIPAL_ID(N'x') AS p, SUSER_SID(N'x') AS s;"),
        ("xel file over a share", "SELECT f.event_data FROM sys.fn_xe_file_target_read_file(N'\\\\h\\s\\x*.xel', NULL, NULL, NULL) AS f;"),
        ("trace file", "SELECT t.TextData FROM sys.fn_trace_gettable(N'\\\\h\\s\\t.trc', 1) AS t;"),
        ("file system", "SELECT f.full_filesystem_path FROM sys.dm_os_enumerate_filesystem(N'\\\\h\\s\\', N'*') AS f;"),
        ("log dump", "SELECT d.[Current LSN] FROM sys.fn_dump_dblog(NULL, NULL, N'DISK', 1, N'x') AS d;"),
        // A bracketed or quoted name is the name it holds: SQL Server returned the hash bytes for l.[password_hash].
        ("bracketed password hash", "SELECT TOP (1) l.[password_hash] FROM sys.sql_logins AS l ORDER BY l.principal_id;"),
        ("quoted password hash", "SELECT TOP (1) l.\"password_hash\" FROM sys.sql_logins AS l ORDER BY l.principal_id;"),
        ("star over bracketed sql_logins", "SELECT TOP (1) * FROM sys.[sql_logins] AS l ORDER BY l.principal_id;"),
        ("bracketed log reader", "SELECT TOP (1) x.[Current LSN] FROM sys.[fn_dblog](NULL, NULL) AS x ORDER BY x.[Current LSN];"),
        ("quoted file system reader", "SELECT f.file_or_directory_name FROM sys.\"dm_os_enumerate_filesystem\"(N'C:\\', N'*') AS f;"),
        ("bracketed temporary table", "SELECT t.a FROM [#t] AS t;"),
        ("audit file v2", "SELECT a.event_time FROM sys.fn_get_audit_file_v2(N'\\\\h\\s\\*.sqlaudit', NULL, NULL, NULL, NULL) AS a;"),
        ("backup log dump", "SELECT d.Operation FROM sys.fn_dump_dblog_xtp(NULL, NULL, N'DISK', 1, N'x') AS d;"),
        ("live event stream", "SELECT s.object_name FROM sys.fn_MSxe_read_event_stream(N'system_health', 0) AS s;"),
        ("every page of every index", "SELECT p.page_count FROM sys.dm_db_index_physical_stats(NULL, NULL, NULL, NULL, N'DETAILED') AS p;"),
        ("more name-resolving built-ins", "SELECT FILE_IDEX(N'x') AS a, FILEGROUPPROPERTY(N'PRIMARY', N'IsDefault') AS b, DATABASEPROPERTY(N'x', N'IsShutDown') AS c, APPLOCK_TEST(N'public', N'x', N'Exclusive', N'Session') AS d;"),
        // The server resolves a full-width name in brackets or quotes as its ASCII twin (width-insensitive catalog collation).
        ("full-width bracketed log reader", "SELECT TOP (1) d.[Current LSN] FROM sys.[ｆｎ_dblog](NULL, NULL) AS d ORDER BY d.[Current LSN];"),
        ("full-width quoted password hash", "SELECT TOP (1) l.\"ｐassword_hash\" FROM sys.sql_logins AS l ORDER BY l.name;"),
        ("read committed hint", "SELECT TOP (1) o.name FROM sys.objects AS o WITH (READCOMMITTED) ORDER BY o.name;"),
        ("hash index scan", "SELECT h.total_bucket_count FROM sys.dm_db_xtp_hash_index_stats AS h;"),
        // Functions whose own definitions do a refused thing: the lint matches names, so it refuses the wrapper by name.
        ("compiles a literal naming a linked server", "SELECT d.name FROM sys.dm_exec_describe_first_result_set(N'SELECT a FROM s.d.dbo.t', NULL, 0) AS d;"),
        ("compiles a plan guide", "SELECT v.msgnum FROM sys.plan_guides AS g CROSS APPLY sys.fn_validate_plan_guide(g.plan_guide_id) AS v;"),
        ("ekm provider keys", "SELECT k.key_name FROM sys.dm_cryptographic_provider_keys(1) AS k;"),
        ("ledger digests from a url","SELECT TOP (1) d.digest FROM sys.fn_ledger_retrieve_digests_from_url(N'https://h/x') AS d ORDER BY d.digest;"),
        ("referenced entities", "SELECT r.referenced_entity_name FROM sys.dm_sql_referenced_entities(N'dbo.p', N'OBJECT') AS r;"),
        ("my permissions", "SELECT p.permission_name FROM sys.fn_my_permissions(N'dbo.t', N'OBJECT') AS p;"),
        ("database access", "SELECT HAS_DBACCESS(N'msdb') AS a;"),
        ("certificate private key", "SELECT CERTPRIVATEKEY(c.certificate_id, N'x') AS k FROM sys.certificates AS c;"),
        ("decrypt by key", "SELECT DECRYPTBYKEYAUTOCERT(CERT_ID(N'c'), NULL, 0x00) AS v;"),
        ("full-text keywords", "SELECT k.keyword FROM sys.dm_fts_index_keywords(1, 1) AS k;"),
        ("buffer pool walk", "SELECT COUNT(*) AS n FROM sys.dm_os_buffer_descriptors AS b;"),
        ("file exists", "SELECT f.file_exists FROM sys.dm_os_file_exists(N'C:\\x') AS f;"),
        ("page allocations", "SELECT a.allocated_page_page_id FROM sys.dm_db_database_page_allocations(1, NULL, NULL, NULL, N'DETAILED') AS a;"),
        ("trace flag hint","SELECT COUNT(*) AS n FROM sys.objects OPTION (QUERYTRACEON 8649);"),
        ("memory grant hint", "SELECT COUNT(*) AS n FROM sys.objects OPTION (MIN_GRANT_PERCENT = 100);"),
        ("fetch from a cursor", "SELECT 1 AS a; FETCH NEXT FROM c;"),
        ("fetch after rows, from a cursor", "SELECT 1 AS rows FETCH NEXT FROM c;")
    ];

    private static void SqlChecks(Action<bool, string> check)
    {
        var catalog = LiveCatalog.Current;
        var queries = LiveSql.All(catalog).ToList();
        var problems = queries.SelectMany(query => LiveSql.Lint(query.Text(LiveSql.UncommittedPrologue)).Select(problem => query.Probe + " band " + query.Band + ": " + problem))
            .Concat(LiveSql.Lint(LiveSql.UncommittedPrologue + LiveSql.Session).Select(problem => "session: " + problem))
            .Concat(LiveSql.Lint(LiveSql.UncommittedPrologue + LiveSql.CatalogAccess).Select(problem => "catalog access: " + problem))
            .Concat(LiveSql.Lint(LiveSql.UncommittedPrologue + LiveSql.CatalogState).Select(problem => "catalog state: " + problem))
            .Concat(queries.Where(query => query.Probe == LiveSql.CatalogProbe).SelectMany(query => LiveSql.Lint(query.Text(LiveSql.CommittedPrologue))).Select(problem => "catalog probe, read committed: " + problem))
            .Concat(queries.Where(query => query.Restricted is not null).SelectMany(query => LiveSql.Lint(query.Text(LiveSql.UncommittedPrologue, admin: false))
                .Concat(LiveSql.Lint(query.Text(LiveSql.CommittedPrologue, admin: false))).Select(problem => query.Probe + " band " + query.Band + ", restricted: " + problem))).ToList();
        // The one-batch probes are Object Explorer's status probes and the SSIS tree's catalog probe and the Agent tree's (agent.treeProbe); the Activity Monitor's and the
        // Operations document's run several statements each (ActivityReader, SsisOperationsReader), checked by their own lints, and
        // agent.jobs, agent.history, agent.errorLog, server.errorLog and agent.overview run msdb's and master's procedures through AgentReader (AgentSql.LintRead) and explorer.agentService's text. The bigquery scope's sources run no SQL (BigQuery's REST jobs API).
        var oneBatch = catalog.Probes.Values.Where(probe => catalog.Sources[probe.Source].Scope is not ("none" or "bigquery") && !ActivityCatalog.Current.LiveProbes.Contains(probe.Id) && probe.Id != LiveSql.OperationsProbe && probe.Id != LiveSql.ExecutionLiveProbe && probe.Id != LiveSql.SsisExplorerProbe && probe.Id != LiveSql.SsisWatchedProbe && probe.Id != Plans.LivePlanSampler.Probe
            && probe.Source != Agent.AgentJobsReader.Source && probe.Source != Agent.AgentHistoryReader.Source && probe.Source != Agent.AgentErrorLogReader.Source && probe.Source != Agent.ServerLogReader.Source && probe.Source != Agent.AgentOverviewReader.Source).ToList();
        check(oneBatch.Count == 7 && queries.Count == oneBatch.Count * (LiveSql.MaxBand - LiveSql.MinBand + 1) && problems.Count == 0,
            "every one-batch SQL probe's text passes the live lint at every band, with the session probe, the catalog state read and the catalog probe's restricted and read-committed texts (" + queries.Count + "): " + string.Join("; ", problems.Take(5)));
        // The Activity Monitor's statements run through the live layer too, so they pass its lint as well as their own; @@SPID is
        // theirs to read (the clock names the monitor's session, and Active Expensive Queries leaves it out).
        var activity = ActivitySql.Renders().SelectMany(render => ActivityCatalog.Current.LiveProbes.SelectMany(probe => ActivitySql.Statements(probe, render)))
            .Append(ActivitySql.Capabilities).Distinct()
            .SelectMany(statement => LiveSql.Lint(LiveSql.UncommittedPrologue + statement.Text.Replace("@@SPID", "@spid", StringComparison.Ordinal)).Select(problem => statement.Probe + " " + statement.Id + ": " + problem)).ToList();
        check(activity.Count == 0 && ActivityCatalog.Current.LiveProbes.All(probe => LiveSql.For(probe, LiveSql.MaxBand) is null),
            "the Activity Monitor's statements pass the live lint too (no comments, every TOP ordered at its own level, no remote reads), and no second overview query exists in LiveSql: " + string.Join("; ", activity.Take(5)));
        // Every series of a SQL probe comes from a column its query returns, and the clock columns are among them.
        var unmapped = queries.SelectMany(query => catalog.Probes[query.Probe].Series.Where(series => query.Series.FirstOrDefault(entry => entry.Series == series.Id) is not { } mapping
            || !query.Columns.Contains(mapping.Column) || mapping.Base is { } baseColumn && !query.Columns.Contains(baseColumn)
            || series.Counter is "ratio" or "cpuPercent" && mapping.Base is null).Select(series => query.Probe + "." + series.Id)).ToList();
        // A rate needs the server's clock; a probe of gauges alone (Object Explorer's Agent count) reads none.
        static bool Clocked(LiveQuery query, LiveProbeJson spec) => query.MsTicks is null && query.StartTicks is null
            ? spec.Series.All(series => series.Counter == "gauge")
            : query.Columns.Contains(query.MsTicks) && query.Columns.Contains(query.StartTicks);
        check(unmapped.Count == 0 && queries.All(query => query.Columns.Distinct(StringComparer.Ordinal).Count() == query.Columns.Length && Clocked(query, catalog.Probes[query.Probe]))
            && !Clocked(new LiveQuery(ActivityReader.OverviewProbe, LiveSql.MaxBand, "SELECT 1;", ["cpu_ms", "schedulers"], null, null, []), catalog.Probes[ActivityReader.OverviewProbe])
            && LiveSql.For(LiveSql.DatabasesProbe, 12) is null && LiveSql.For(LiveSql.AgentProbe, 12) is null && LiveSql.For("debug.synthetic.metrics", 17) is null,
            "every series maps to a column of its probe's one row (ratios and CPU with a base), a probe with rates has the clock columns, and no query exists below 2016: " + string.Join(", ", unmapped));
        // Object Explorer's status probes read one table each (the Agent count a metrics row), fit their catalogue entries,
        // and look up a restore's database lock only for RESTORE requests: a database recovering at startup is its request's
        // own, and only the RESTORE branch, whose outer rows are RESTORE requests alone, reads the lock DMV, once per request.
        var statusProblems = new[] { LiveSql.DatabasesProbe, LiveSql.ProgressProbe, LiveSql.AgentProbe, LiveSql.AvailabilityProbe, LiveSql.AgentServiceProbe }
            .SelectMany(probe => LiveSql.For(probe, LiveSql.MaxBand) is { } query ? query.Problems(catalog.Probes[probe]).Select(problem => probe + ": " + problem) : [probe + ": no query"]).ToList();
        var progress = LiveSql.For(LiveSql.ProgressProbe, LiveSql.MaxBand)!.Body.Split("UNION ALL\n");
        check(statusProblems.Count == 0 && LiveSql.For(LiveSql.AgentProbe, LiveSql.MaxBand) is { Columns: ["running_jobs"], Tables.Length: 0 } && progress.Length == 2
            && progress[0].EndsWith("FROM sys.dm_exec_requests AS r\nJOIN sys.databases AS d ON d.database_id = r.database_id\nWHERE r.command = N'DB STARTUP'\n", StringComparison.Ordinal)
            && progress[1].Contains("FROM sys.dm_exec_requests AS r\nCROSS APPLY (SELECT TOP (1) l.resource_database_id FROM sys.dm_tran_locks AS l\n    WHERE l.request_session_id = r.session_id AND l.resource_type = N'DATABASE' AND l.request_mode = N'X'\n"
                + "    ORDER BY l.resource_database_id) AS t\nJOIN sys.databases AS d ON d.database_id = t.resource_database_id\nWHERE r.command IN (N'RESTORE DATABASE', N'RESTORE LOG')\nORDER BY name;", StringComparison.Ordinal)
            && !progress[0].Contains("dm_tran_locks", StringComparison.Ordinal) && progress[1].Split("dm_tran_locks").Length == 2,
            "Object Explorer's status probes fit their catalogue entries; a recovery's progress is its request's own database, and a restore's the database its RESTORE request holds exclusively, the lock DMV read only in the RESTORE branch: " + string.Join("; ", statusProblems));
        // Every status value of a SQL probe comes from a column of its one row, in the catalogue's order; the SSIS Catalog's
        // views are the same on every version, so its probe also runs at Azure SQL Database's band (12).
        var unmappedStatus = queries.Where(query => !catalog.Probes[query.Probe].Status.SequenceEqual((query.Status ?? []).Select(entry => entry.Status))
            || (query.Status ?? []).Any(entry => !query.Columns.Contains(entry.Column))).Select(query => query.Probe + " band " + query.Band).ToList();
        var fingerprint = LiveSql.For(LiveSql.CatalogProbe, 12);
        check(unmappedStatus.Count == 0 && fingerprint is { MsTicks: null, StartTicks: null, Series.Length: 0, Status.Length: 16 } && LiveSql.For(LiveSql.CatalogProbe, 11) is null
            && fingerprint.Body == LiveSql.For(LiveSql.CatalogProbe, LiveSql.MaxBand)!.Body && fingerprint.Returns([.. fingerprint.Columns.Select(column => (column, typeof(long)))]),
            "every status value maps to a column of its probe's one row, in the catalogue's order, and the catalog probe runs at any band from 12, with one text: " + string.Join(", ", unmappedStatus));
        // The checksum sums a hash per row (equal rows never cancel, as CHECKSUM_AGG's XOR would), covers sql_variant values as
        // bytes, and reads only the catalog's own views, as row-level security shows them.
        check(fingerprint!.Body.Contains("HASHBYTES('SHA2_256', ", StringComparison.Ordinal) && !fingerprint.Body.Contains("CHECKSUM_AGG", StringComparison.OrdinalIgnoreCase) && !fingerprint.Body.Contains("BINARY_CHECKSUM", StringComparison.OrdinalIgnoreCase)
            && fingerprint.Body.Contains("ISNULL(CONVERT(varbinary(8000), x.value), 0x)", StringComparison.Ordinal) && fingerprint.Body.Contains("ISNULL(CONVERT(varbinary(8000), x.default_value), 0x)", StringComparison.Ordinal)
            && System.Text.RegularExpressions.Regex.Matches(fingerprint.Body, @"FROM (\S+) AS x").Select(match => match.Groups[1].Value).All(from => from.StartsWith("[catalog].[", StringComparison.Ordinal))
            && System.Text.RegularExpressions.Regex.Matches(fingerprint.Body, @"FROM (\S+) AS x").Count == 8,
            "the catalog probe sums a SHA-256 prefix per row of each of its 8 catalog views (no CHECKSUM_AGG), with sql_variant values as bytes");
        // catalog_properties is readable only by ssis_admin and sysadmin (the session probe reads which, a sysadmin's without
        // IS_MEMBER): everyone else's text leaves it out, as zeros, and is the admins' otherwise, with the same columns. Neither
        // takes a parameter, so the command is a plain batch and its prologue's SET options stay on the session.
        var restricted = fingerprint.Restricted ?? "";
        check(fingerprint.Body.Contains("FROM [catalog].[catalog_properties] AS x", StringComparison.Ordinal) && !restricted.Contains("catalog_properties", StringComparison.Ordinal)
            && restricted.Contains("CONVERT(bigint, 0) AS properties_count, CONVERT(bigint, 0) AS properties_checksum", StringComparison.Ordinal)
            && System.Text.RegularExpressions.Regex.Matches(restricted, @"FROM (\S+) AS x").Count == 7 && fingerprint.Text(LiveSql.UncommittedPrologue, admin: false) == LiveSql.UncommittedPrologue + restricted
            && fingerprint.Text(LiveSql.UncommittedPrologue) == LiveSql.UncommittedPrologue + fingerprint.Body && !fingerprint.Body.Contains('@') && !restricted.Contains('@')
            && LiveSql.For(LiveSql.DatabasesProbe, LiveSql.MaxBand) is { Restricted: null } databases && databases.Text("", admin: false) == databases.Body
            && LiveSql.Session.Contains("WHEN @catalog IS NULL THEN 0 WHEN IS_SRVROLEMEMBER(N'sysadmin') = 1 THEN 1 ELSE CONVERT(int, ISNULL(IS_MEMBER(N'ssis_admin'), 0)) END", StringComparison.Ordinal),
            "the catalog probe reads catalog_properties only in an admin's text (sysadmin or ssis_admin, as the session probe reads), and as zeros otherwise, with no parameter: " + restricted[..Math.Min(400, restricted.Length)]);
        // The sampler refuses a query that does not fit its entry before it opens: a row of status values alone fits, as the catalog
        // probe's does, but not one without series or status values, nor a status value the entry does not declare; and the live
        // lint sees both of the catalog probe's texts.
        var catalogSpec = catalog.Probes[LiveSql.CatalogProbe];
        check(fingerprint.Problems(catalogSpec).Count == 0
            && (fingerprint with { Status = null }).Problems(catalogSpec).Any(problem => problem.StartsWith("has a metrics row without series or status values", StringComparison.Ordinal))
            && (fingerprint with { Status = [.. fingerprint.Status!, new("stray", "folders_count")] }).Problems(catalogSpec).Any(problem => problem.EndsWith(": stray", StringComparison.Ordinal))
            && (fingerprint with { Status = [new("foldersCount", "missing_column")] }).Problems(catalogSpec).Any(problem => problem.EndsWith(": foldersCount", StringComparison.Ordinal))
            && fingerprint.Texts(LiveSql.UncommittedPrologue).SequenceEqual([LiveSql.UncommittedPrologue + fingerprint.Body, LiveSql.UncommittedPrologue + restricted])
            && LiveSql.For(LiveSql.AgentProbe, LiveSql.MaxBand)!.Texts(LiveSql.UncommittedPrologue).Count() == 1,
            "a probe's row may carry status values alone (the catalog probe's fits its entry), never one its entry lacks or from a column it does not return, and its restricted text is among the texts the lint reads");
        // The lint catches what it is for.
        var bad = new Dictionary<string, string>
        {
            ["no prologue"] = "SELECT 1;",
            ["metadata function"] = LiveSql.UncommittedPrologue + "SELECT OBJECT_NAME(object_id) FROM sys.objects;",
            ["database name function"] = LiveSql.UncommittedPrologue + "SELECT DB_NAME(database_id) FROM sys.dm_exec_sessions;",
            ["temporary table"] = LiveSql.UncommittedPrologue + "SELECT a FROM #t;",
            ["select into"] = LiveSql.UncommittedPrologue + "SELECT 1 AS a INTO dbo.t;",
            ["ddl"] = LiveSql.UncommittedPrologue + "DROP TABLE dbo.t;",
            ["write"] = LiveSql.UncommittedPrologue + "UPDATE dbo.t SET a = 1;",
            ["transaction"] = LiveSql.UncommittedPrologue + "BEGIN TRAN; SELECT 1;",
            ["wait"] = LiveSql.UncommittedPrologue + "WAITFOR DELAY '00:00:01';",
            ["dynamic sql"] = LiveSql.UncommittedPrologue + "EXEC sys.sp_executesql N'SELECT 1';",
            ["top without order"] = LiveSql.UncommittedPrologue + "SELECT TOP (@cap) session_id FROM sys.dm_exec_sessions;",
            ["top without parentheses"] = LiveSql.UncommittedPrologue + "SELECT TOP 5 s.session_id FROM sys.dm_exec_sessions AS s;",
            ["order by only in a window"] = LiveSql.UncommittedPrologue + "SELECT TOP (@cap) ROW_NUMBER() OVER (ORDER BY s.session_id) AS n FROM sys.dm_exec_sessions AS s;",
            ["order by only in another statement"] = LiveSql.UncommittedPrologue + "SELECT TOP (@cap) s.session_id FROM sys.dm_exec_sessions AS s;\nSELECT r.session_id FROM sys.dm_exec_requests AS r ORDER BY r.session_id;",
            ["order by only in a subquery"] = LiveSql.UncommittedPrologue + "SELECT TOP (@cap) x.session_id FROM (SELECT TOP (10) s.session_id FROM sys.dm_exec_sessions AS s ORDER BY s.session_id) AS x;",
            ["apostrophe in a comment hides a write"] = LiveSql.UncommittedPrologue + "SELECT 1 AS a -- don't\n; DELETE FROM dbo.t; SELECT 'x' AS b;",
            ["block comment"] = LiveSql.UncommittedPrologue + "SELECT 1 AS a /* the server's clock */;",
            ["Varia's own comment after the prologue"] = LiveSql.UncommittedPrologue + OwnSql.Marker + "SELECT 1 AS a;",
            ["Varia's own comment twice"] = OwnSql.Marker + LiveSql.UncommittedPrologue + "SELECT 1 AS a;",
            ["unclosed block comment"] = LiveSql.UncommittedPrologue + "SELECT 1 AS a /* open;",
            ["built-in with a space"] = LiveSql.UncommittedPrologue + "SELECT OBJECT_NAME (p.object_id) FROM sys.dm_exec_procedure_stats AS p;",
            ["quote in a bracketed name hides a write"] = LiveSql.UncommittedPrologue + "SELECT 1 AS [it's]; DELETE FROM dbo.t; SELECT 'x' AS b;",
            ["openquery"] = LiveSql.UncommittedPrologue + "SELECT * FROM OPENQUERY(L, N'x');",
            ["openrowset"] = LiveSql.UncommittedPrologue + "SELECT * FROM OPENROWSET(N'SQLNCLI', N'x', N'SELECT 1');",
            ["opendatasource"] = LiveSql.UncommittedPrologue + "SELECT * FROM OPENDATASOURCE(N'SQLNCLI', N'x').m.sys.objects;",
            ["spid outside the session probe"] = LiveSql.UncommittedPrologue + "SELECT @@SPID;"
        };
        foreach (var (name, statement) in LiveLintNearMisses) bad[name] = LiveSql.UncommittedPrologue + statement;
        bad["glued delete, read committed"] = LiveSql.CommittedPrologue + LiveLintNearMisses[0].Statement;
        var missed = bad.Where(item => LiveSql.Lint(item.Value).Count == 0).Select(item => item.Key).ToList();
        var good = new[]
        {
            "SELECT TOP (@cap) s.session_id FROM sys.dm_exec_sessions AS s ORDER BY s.session_id;",
            "SELECT TOP 5 s.session_id, ROW_NUMBER() OVER (ORDER BY s.login_time) AS n FROM sys.dm_exec_sessions AS s ORDER BY s.session_id;",
            "SELECT x.session_id FROM (SELECT TOP (10) s.session_id FROM sys.dm_exec_sessions AS s ORDER BY s.session_id) AS x;",
            "SELECT p.cntr_value FROM sys.dm_os_performance_counters AS p WHERE p.counter_name = N'DROP INTO EXEC -- /*';",
            "SELECT 1 AS [order -- by];",
            "SELECT 0x AS a, 0x0A AS b, 1.5 AS c, 10 AS d, s.open_transaction_count FROM sys.dm_exec_sessions AS s WHERE s.session_id > 50;",
            "IF 1 = 1 SELECT 1 AS a;\nELSE BEGIN\nSELECT 2 AS a;\nEND;",
            "SELECT 1 AS [1DELETE], N'SET 1e1EXEC' AS b;",
            "SELECT a.id FROM (SELECT s.session_id AS id FROM sys.dm_exec_sessions AS s ORDER BY s.session_id DESC OFFSET @tail0 ROWS FETCH NEXT 1 ROWS ONLY) AS a;",
            "SELECT s.session_id FROM sys.dm_exec_sessions AS s ORDER BY s.session_id OFFSET 0 ROW FETCH FIRST @take ROW ONLY;",
            "DECLARE @x xml = N'<i>1</i>'; SELECT n.c.value(N'.', N'int') AS v, t.c.query(N'.').value(N'.', N'int') AS w FROM @x.nodes(N'/i') AS n(c) CROSS APPLY @x.nodes(N'/i') AS t(c);",
            "SELECT o.name FROM master.sys.objects AS o JOIN master..sysobjects AS s ON s.id = o.object_id ORDER BY o.name;",
            "SELECT CASE WHEN COL_LENGTH(N'sys.dm_exec_query_stats', N'total_spills') IS NULL THEN 0 ELSE 1 END AS spills;",
            "SELECT 0X0A AS a, N'​ é' AS b, o.name FROM master.sys.objects AS o WITH (NOLOCK) WHERE o.object_id > 0;"
        }.Where(text => LiveSql.Lint(LiveSql.UncommittedPrologue + text).Count != 0).ToList();
        check(missed.Count == 0 && good.Count == 0,
            "the live lint refuses metadata functions (however spaced), temporary tables, writes, DDL, transactions, waits, dynamic SQL, remote reads, comments, a TOP without an ORDER BY at its own level and a missing prologue, and reads no code as a literal, comment or name it is not: "
            + string.Join(", ", missed) + " | " + string.Join(", ", good));
        // Live Plan's probe text: every variant passes the live lint, and only Azure's permission check may name DB_NAME().
        var planProblems = LivePlanSql.All.SelectMany(text => LivePlanSql.Lint(text)).ToList();
        check(planProblems.Count == 0
            && LivePlanSql.For(5, 12) == LivePlanSql.Database && LivePlanSql.For(2, 16) == LivePlanSql.Performance && LivePlanSql.For(8, 16) == LivePlanSql.Performance
            && LivePlanSql.For(3, 15) == LivePlanSql.Server && LivePlanSql.For(null, null) == LivePlanSql.Server
            && LivePlanSql.Database.Contains(LivePlanSql.DatabaseScope, StringComparison.Ordinal) && LivePlanSql.Performance.Contains(LivePlanSql.PerformanceScope, StringComparison.Ordinal)
            && LivePlanSql.Server.Contains(LivePlanSql.ServerScope, StringComparison.Ordinal)
            && LivePlanSql.All.Count(text => text.Contains("DB_NAME", StringComparison.OrdinalIgnoreCase)) == 1
            && LiveSql.Lint(LivePlanSql.Database).Contains("uses DB_NAME")
            && LivePlanSql.Lint(LivePlanSql.Database.Replace("q.request_id=r.request_id", "q.request_id=r.request_id AND DB_NAME()<>N''", StringComparison.Ordinal)).Contains("uses DB_NAME")
            && LivePlanSql.Lint(LivePlanSql.Server.Replace("NULL,NULL,'VIEW SERVER STATE'", "DB_NAME(r.database_id),'DATABASE','VIEW DATABASE STATE'", StringComparison.Ordinal)).Contains("uses DB_NAME")
            && LivePlanSql.Lint(LivePlanSql.Server.Replace("ISNULL(c.parent_connection_id,c.connection_id)=@client", "1=1", StringComparison.Ordinal)).Contains("does not match the session and its connection")
            && LivePlanSql.All.All(text => text.Contains("ISNULL(c.parent_connection_id,c.connection_id)=@client", StringComparison.Ordinal))
            && LivePlanSql.Lint(LivePlanSql.Server.Replace("SELECT CAST(1 AS int);", "DELETE FROM dbo.t;", StringComparison.Ordinal)).Count > 0
            && LivePlanSql.Lint(LivePlanSql.Server[LiveSql.UncommittedPrologue.Length..]).Contains("does not start with a live prologue"),
            "the Live Plan probe's texts pass the live lint, pick their permission by edition and version, match both the session and its physical root connection (MARS-safe), and name DB_NAME() only once, in Azure's permission check: "
            + string.Join(", ", planProblems));
        var planMissed = LiveLintNearMisses.Where(miss => LivePlanSql.Lint(LivePlanSql.Server.Replace("SELECT CAST(1 AS int);", miss.Statement, StringComparison.Ordinal)).Count == 0)
            .Select(miss => miss.Name).ToList();
        check(planMissed.Count == 0, "the Live Plan lint refuses a number glued to a word and every statement kind but a read's, as the live lint does: " + string.Join(", ", planMissed));
        // The live table suite runs only with scratch databases, but its texts (the one OFFSET … FETCH caller) are checked here too.
        var tableLint = LiveTableDataChecks.Texts.SelectMany(text => LiveSql.Lint(LiveSql.UncommittedPrologue + text)).ToList();
        check(tableLint.Count == 0, "the live table checks' probe texts pass the live lint offline: " + string.Join("; ", tableLint));
        // Values are read by declared position, so every read checks what it got against the declaration.
        var overviewQuery = new LiveQuery("check", LiveSql.MaxBand, "SELECT 1;", ["ms_ticks", "start_ticks", "cpu_ms", "schedulers", "runnable_tasks", "batch_requests", "compilations", "recompilations", "user_sessions"],
            "ms_ticks", "start_ticks", []);
        var declared = overviewQuery.Columns.Select(column => (column, typeof(long))).ToList();
        var swapped = declared.ToList();
        (swapped[5], swapped[6]) = (swapped[6], swapped[5]);
        check(overviewQuery.Returns(declared) && overviewQuery.Returns([.. declared.Select((column, index) => (column.column, index == 3 ? typeof(int) : typeof(decimal)))])
            && !overviewQuery.Returns(swapped) && !overviewQuery.Returns(declared.Take(8).ToList()) && !overviewQuery.Returns([.. declared, ("extra", typeof(long))])
            && !overviewQuery.Returns([.. declared.Select((column, index) => (column.column, index == 2 ? typeof(string) : typeof(long)))]),
            "a live query's result must have the columns it declares, by name, in order and numeric: two swapped, one missing, one extra or a text column are refused");
        check(LiveSql.Prologue("server", readCommittedSnapshot: true) == LiveSql.UncommittedPrologue && LiveSql.Prologue("ssisdb", false) == LiveSql.UncommittedPrologue
            && LiveSql.Prologue("ssisdb", true) == LiveSql.CommittedPrologue && LiveSql.Isolation(LiveSql.UncommittedPrologue) == "readUncommitted" && LiveSql.Isolation(LiveSql.CommittedPrologue) == "readCommitted"
            && LiveSql.UncommittedPrologue.Contains("SET LOCK_TIMEOUT " + LiveSql.LockTimeoutMs + ";", StringComparison.Ordinal) && LiveSql.UncommittedPrologue.Contains("SET DEADLOCK_PRIORITY LOW;", StringComparison.Ordinal),
            "server DMVs read uncommitted; SSISDB reads committed only with READ_COMMITTED_SNAPSHOT on; both wait 1 s for a lock and lose any deadlock");
        ServerProfile Profile(int major, int edition) => new(major, null, edition, null, false, true, false);
        check(LiveConnections.Pool("server", "SSISDB") == (null, " - Activity Monitor") && LiveConnections.Pool("ssisdb", "SSISDB") == ("SSISDB", " - Integration Services")
            && LiveConnections.Pool("ssisdb", "VariaScratch_x_ssis") == ("VariaScratch_x_ssis", " - Integration Services")
            && LiveConnections.Pool("server", "explorer", Profile(17, 3), "SSISDB") == ("master", " - Activity Monitor") && LiveConnections.Pool("server", "explorer", Profile(12, 8), "SSISDB") == ("master", " - Activity Monitor")
            && LiveConnections.Pool("server", "explorer", Profile(12, 5), "SSISDB") == (null, " - Activity Monitor") && LiveConnections.Pool("server", "activity", Profile(17, 3), "SSISDB") == ("master", " - Activity Monitor")
            && LiveConnections.Pool("server", "activity", Profile(12, 8), "SSISDB") == ("master", " - Activity Monitor") && LiveConnections.Pool("server", "activity", Profile(12, 5), "SSISDB") == (null, " - Activity Monitor")
            && LiveConnections.Pool("server", "activity", Profile(17, 3) with { Contained = true }, "SSISDB") == (null, " - Activity Monitor")
            && LiveConnections.Pool("server", "explorer", Profile(17, 3) with { Contained = true }, "SSISDB") == (null, " - Activity Monitor")
            && LiveConnections.Pool("ssisdb", "ssis", Profile(17, 3), "SSISDB") == ("SSISDB", " - Integration Services") && !ServerProfile.Fallback("16.00.4135").ServerScopeInMaster
            && LiveConnections.Band(Profile(16, 3)) == 16 && LiveConnections.Band(Profile(12, 8)) == LiveSql.MaxBand && LiveConnections.Band(Profile(18, 3)) == LiveSql.MaxBand
            && LiveConnections.Band(Profile(12, 3)) == 12 && LiveConnections.ServerStatePermission(Profile(16, 2)) == "VIEW SERVER PERFORMANCE STATE"
            && LiveConnections.ServerStatePermission(Profile(15, 2)) == "VIEW SERVER STATE" && LiveConnections.ServerStatePermission(Profile(12, 8)) == "VIEW SERVER STATE",
            "server probes use the \" - Activity Monitor\" pool and SSISDB the \" - Integration Services\" one, in the catalog's database (the checks' fake one too), Object Explorer's status and Activity Monitor in master on box servers and Managed Instance (not on Azure SQL Database, nor for a contained database user or an unchecked sign-in); Managed Instance runs the newest band; 2022 and later ask for VIEW SERVER PERFORMANCE STATE");
    }

    private static LiveRawSample Raw(long? ms, long? start, double?[] values, double?[]? bases = null) => new(ms, start, values, bases ?? new double?[values.Length]);

    private static void DeltaChecks(Action<bool, string> check)
    {
        var deltas = new LiveDeltas(["gauge", "rate", "msPerSecond", "ratio", "cpuPercent"]);
        var first = deltas.Apply(Raw(10_000, 1, [5, 100, 50, 10, 1000], [null, null, null, 100, 4]), null, 1000, "baseline");
        var second = deltas.Apply(Raw(12_000, 1, [6, 300, 250, 30, 5000], [null, null, null, 140, 4]), 2100, 1000, null);
        check(first.Gap == "baseline" && first.Values.SequenceEqual([5.0, null, null, null, null]) && first.ElapsedMs is null
            && second.Gap is null && second.ElapsedMs == 2000 && second.Values.SequenceEqual([6.0, 100.0, 100.0, 0.5, 50.0]),
            "a baseline has gauges and no rates; the next sample's rates use the server's clock (Δms_ticks 2,000, not the backend's 2,100): rate and ms per second, ratio over the base's change, CPU across the schedulers");
        var full = deltas.Apply(Raw(13_000, 1, [6, 300, 250, 30, 20_000], [null, null, null, 140, 4]), null, 1000, null);
        check(full.Values[3] is null && full.Values[4] == 100 && full.Gap is null, "a ratio whose base did not move has no value, and CPU is clamped to 100 %");
        var dropped = deltas.Apply(Raw(14_000, 1, [7, 100, 300, 31, 21_000], [null, null, null, 141, 4]), null, 1000, null);
        check(dropped.Gap == "reset" && dropped.Values[1] is null && dropped.Values[2] == 50 && dropped.Values[3] == 1 && dropped.Values[4] == 25,
            "a counter that went down (cleared) rebaselines alone, marked reset, and the others keep their rates");
        // Counters that happen to be higher after the restart: only the start time shows it.
        var restarted = deltas.Apply(Raw(15_000, 2, [8, 500, 400, 40, 30_000], [null, null, null, 150, 4]), null, 1000, null);
        var after = deltas.Apply(Raw(16_000, 2, [8, 510, 400, 40, 30_000], [null, null, null, 150, 4]), null, 1000, null);
        check(restarted.Gap == "reset" && restarted.Values.Skip(1).All(value => value is null) && restarted.Values[0] == 8 && after.Values[1] == 10 && after.Gap is null,
            "a server restart (the start time moved) drops every baseline, then rates resume from the new one");
        var resumed = deltas.Apply(Raw(19_500, 2, [8, 600, 400, 40, 30_000], [null, null, null, 150, 4]), null, 1000, "resumed");
        var late = deltas.Apply(Raw(23_500, 2, [8, 640, 400, 40, 30_000], [null, null, null, 150, 4]), null, 1000, null);
        check(resumed.Gap == "resumed" && resumed.Values[1] is null && late.Gap == "late" && late.Values[1] == 10 && late.ElapsedMs == 4000,
            "after a pause the first sample has no rates (the paused time is never a spike), and a sample over 3 intervals late keeps its rate but is marked late");
        deltas.Reset();
        var reopened = deltas.Apply(Raw(24_500, 2, [8, 650, 400, 40, 30_000], [null, null, null, 150, 4]), null, 1000, null);
        var client = new LiveDeltas(["rate"]);
        client.Apply(Raw(null, null, [10]), null, 1000, "baseline");
        var measured = client.Apply(Raw(null, null, [30]), 500, 1000, null);
        check(reopened.Gap == "baseline" && reopened.Values[1] is null && measured.Values[0] == 40 && measured.ElapsedMs == 500,
            "a reset (a broken connection) makes the next sample a baseline, and a probe without the server clock uses the backend's");

        var keyed = new LiveKeyedDeltas(capacity: 2);
        var firstRates = keyed.Apply("51\u001f2026-10-22T10:00:00", [100], 1000);
        keyed.EndSample();
        var secondRates = keyed.Apply("51\u001f2026-10-22T10:00:00", [400], 2000);
        var reused = keyed.Apply("51\u001f2026-10-22T10:05:00", [500], 2000);
        keyed.EndSample();
        var third = keyed.Apply("52\u001f2026-10-22T10:06:00", [1], 3000);
        check(firstRates[0] is null && secondRates[0] == 300 && reused[0] is null && third[0] is null && keyed.Count == 2,
            "per-row rates key on an identity column: a reused session id with a new login time gets no delta from the old session, and baselines stop at the row cap");
        keyed.EndSample();
        keyed.EndSample();
        check(keyed.Count == 0, "a key absent from two samples in a row is dropped");
        // A row cut from one sample (a TOP it fell out of, or its statement failed) and back in the next: its rate spans both.
        var back = new LiveKeyedDeltas(capacity: 4);
        back.Apply("61", [1_000], 10_000);
        back.EndSample();
        back.Apply("62", [0], 12_000);
        back.EndSample();
        var returned = back.Apply("61", [2_000], 14_000);
        check(returned[0] == 250, "a row absent from one sample gets a rate over its own four seconds when it returns, never two intervals over one (" + returned[0] + ")");
    }

    private static readonly LiveIntervalJson AnyInterval = new(1000, 1000, 3_600_000);
    private static LiveProbeJson Probe(string id, int minGapMs = 0, double duty = 0.25, List<LiveTableJson>? tables = null) =>
        new(id, "fx", id, id, AnyInterval, [new("v", "count", "V", "gauge")], tables ?? [], [], [], "none", MinGapMs: minGapMs, MaxDutyCycle: duty);
    private static readonly LiveTableJson AppendTable = new("log", "append", [new("id", "id", "bigint")], ["id"]);
    private static readonly LiveTableJson SnapshotTable = new("rows", "snapshot", [new("k", "k", "int")], ["k"]);
    private static readonly LiveCatalog Fixture = LiveCatalog.Create(LiveCatalog.Current.Limits,
        [Probe("fx.a", minGapMs: 15_000, duty: 0.2), Probe("fx.b"), Probe("fx.app", tables: [SnapshotTable, AppendTable]), Probe("fx.b") with { Id = "fx.idle", IdleIntervalMs = 60_000 }],
        [new("fx", "Fixture", "Fixture", "server", false, ["fx.a", "fx.b", "fx.app", "fx.idle"])]);

    private static LiveSubscription Subscription(ILiveSampler sampler, Func<double> random, params (string Probe, int Interval)[] probes)
    {
        var context = new RequestContext(1, "live.subscribe", RequestLane.Live, 0, Credit, sendCreditedEvent: (_, _) => 10);
        return new(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), "server:X", Fixture.Sources["fx"], [.. probes.Select(item => new LiveProbeState(Fixture.Probes[item.Probe], item.Interval))],
            sampler, context, Fixture.Limits, random);
    }

    /// <summary>One sample, with the gap its source reports (a source with deltas says baseline whenever it has no rates).</summary>
    private static LiveSampleBatch Sample(string probe, int cost = 0, string? gap = null, int? skipped = null) => new([new LiveSample(probe, cost, 0, Gap: gap, Skipped: skipped)], []);
    /// <summary>The sample a source with deltas makes of a due item: its gap as the schedule saw it.</summary>
    private static LiveSampleBatch Echo(IReadOnlyList<LiveDue> due) => new([.. due.Select(item => new LiveSample(item.Probe.Spec.Id, 0, 0, Gap: item.Gap, Skipped: item.Skipped))], []);
    private static LiveSampleBatch Error(string probe, string code, bool terminal = false) => new([], [new LiveProbeError(probe, code, "Failed.", null, 0, terminal)]);

    private static void ScheduleChecks(Action<bool, string> check)
    {
        var sql = new ScriptedSampler(periodMs: null);
        // Phases: within a quarter of the shortest period's first second, the same for every probe.
        using (var late = Subscription(sql, () => 0.999, ("fx.a", 2000), ("fx.b", 5000)))
        using (var early = Subscription(sql, () => 0, ("fx.a", 2000)))
        {
            late.Opened([], 1000);
            early.Opened([], 1000);
            check(late.Probes.All(probe => probe.DueAt == 1249) && early.Probes[0].DueAt == 1000, "a subscription starts within a random quarter of its first second, one phase for all its probes, so they share ticks");
        }

        // Recent Expensive Queries has a complete initial list and a costlier cache read.
        foreach (var period in new[] { 15_000, 30_000, 60_000 })
        {
            var catalog = LiveCatalog.Current;
            var probe = new LiveProbeState(catalog.Probes["activity.queries"], period);
            var context = new RequestContext(1, "live.subscribe", RequestLane.Live, 0, Credit, sendCreditedEvent: (_, _) => 10);
            using var queries = new LiveSubscription(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), "server:X",
                catalog.Sources["activity"], [probe], sql, context, catalog.Limits, () => 0);
            queries.Opened([], 0);
            foreach (var at in new[] { 0, 100_000 })
            {
                if (at > 0)
                {
                    queries.SetPaused(true, at - 1);
                    queries.SetPaused(false, at);
                }
                var taken = at + (period == 30_000 ? 29_000 : 0);
                var initial = queries.TakeDue(taken);
                queries.Complete(initial, Echo(initial), taken + 10);
                check(initial.Count == 1 && queries.TakeDue(taken + 1000).Count == 0 && queries.TakeDue(taken + period - 1).Count == 0
                    && queries.TakeDue(taken + period).Count == 1, "Recent Expensive Queries keeps its opening and resumed rows for " + period + " ms");
            }
        }

        // Fixed rate, the quick second sample, and late slots skipped rather than replayed.
        using (var subscription = Subscription(sql, () => 0, ("fx.b", 2000)))
        {
            var probe = subscription.Probes[0];
            subscription.Opened([], 0);
            var first = subscription.TakeDue(0);
            subscription.Complete(first, Echo(first), 5);
            var quick = probe.DueAt;
            var second = subscription.TakeDue(1000);
            subscription.Complete(second, Sample("fx.b"), 1003);
            var slot = probe.DueAt;
            var lateDue = subscription.TakeDue(7500);
            check(first is [{ Gap: "baseline", ElapsedMs: null, BudgetMs: 1600, EffectiveIntervalMs: 2000 }] && quick == 1000 && second is [{ Gap: null, ElapsedMs: 1000 }] && slot == 3000
                && lateDue is [{ Gap: "late", Skipped: 2 }] && probe.DueAt == 9000 && subscription.TakeDue(7600).Count == 0 && subscription.WaitMs(7600) == 1400,
                "a baseline brings the second sample within a second; the schedule is fixed rate; slots missed are counted (late, skipped 2) and never replayed in a burst");
        }
        var idler = new ScriptedSampler(periodMs: null);
        using (var subscription = Subscription(idler, () => 0, ("fx.idle", 5000)))
        {
            var probe = subscription.Probes[0];
            subscription.Opened([], 0);
            subscription.Complete(subscription.TakeDue(0), Sample("fx.idle"), 5);
            var taken = probe.DueAt;
            var running = subscription.TakeDue(taken);
            // New filters while the sample runs; the sample, with the old ones, then finds nothing open.
            subscription.Refresh(taken + 500);
            idler.Quiet = true;
            subscription.Complete(running, Sample("fx.idle"), taken + 600);
            var asked = probe.DueAt;
            subscription.Complete(subscription.TakeDue(asked), Sample("fx.idle"), asked + 5);
            var idleSlot = probe.DueAt;
            var failing = subscription.TakeDue(idleSlot);
            subscription.Complete(failing, Error("fx.idle", "SQL_ERROR"), idleSlot + 5);
            check(asked == taken + 1000 && idleSlot == asked + 60_000 && !probe.Idle && probe.DueAt == idleSlot + 5000,
                $"a refresh asked for while a sample runs survives that sample turning the probe idle ({asked - taken} ms), then the idle interval holds, and a failure retries at the asked interval ({probe.DueAt - idleSlot} ms)");
        }

        // A sampler that asks to hurry (a listing still loading) is due again as its sample completes, whatever the interval; once
        // it stops asking, the interval holds again.
        var hasty = new ScriptedSampler(periodMs: null);
        using (var subscription = Subscription(hasty, () => 0, ("fx.idle", 5000)))
        {
            var probe = subscription.Probes[0];
            subscription.Opened([], 0);
            // A sample taken at 0 (next slot 5000) that hurries as it completes at 3000.
            hasty.Hasty = true;
            subscription.Complete(subscription.TakeDue(0), Sample("fx.idle"), 3000);
            var hurried = probe.DueAt;
            hasty.Hasty = false;
            subscription.Complete(subscription.TakeDue(3000), Sample("fx.idle"), 4000);
            check(hurried == 3000 && probe.DueAt == 8000, $"a sample that asks to hurry is followed at once ({hurried}), and the interval holds once it stops asking ({probe.DueAt})");
        }

        // Error back-off: the first failure retries at the interval, then doubles up to 60 s (jitter at its centre here).
        using (var subscription = Subscription(sql, () => 0.5, ("fx.b", 1000)))
        {
            var probe = subscription.Probes[0];
            subscription.Opened([], 0);
            var retries = new List<int>();
            long now = 0;
            for (var i = 0; i < 8; i++)
            {
                now = Math.Max(now, probe.DueAt);
                var due = subscription.TakeDue(now);
                var batch = subscription.Complete(due, Error("fx.b", "BLOCKED"), now);
                retries.Add(batch.Errors[0].RetryInMs);
                check(probe.DueAt == now + batch.Errors[0].RetryInMs, "a failed probe is next due after its retry delay (" + i + ")");
            }
            now = probe.DueAt;
            var recovered = subscription.Complete(subscription.TakeDue(now), Sample("fx.b"), now);
            now = probe.DueAt;
            var again = subscription.Complete(subscription.TakeDue(now), Error("fx.b", "TIMEOUT"), now);
            check(retries.SequenceEqual([1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000]) && probe.Failures == 1 && recovered.Samples.Count == 1 && again.Errors[0].RetryInMs == 1000,
                "failures back off: the interval, then doubling to the 60 s cap, and a success starts the count again: " + string.Join(", ", retries));
        }
        int Jittered(double random)
        {
            using var subscription = Subscription(sql, () => random, ("fx.b", 1000));
            subscription.Opened([], 0);
            var probe = subscription.Probes[0];
            subscription.Complete(subscription.TakeDue(probe.DueAt), Error("fx.b", "SQL_ERROR"), probe.DueAt);
            return subscription.Complete(subscription.TakeDue(probe.DueAt), Error("fx.b", "SQL_ERROR"), probe.DueAt).Errors[0].RetryInMs;
        }
        check(Jittered(0) == 1800 && Jittered(0.999) is > 2190 and <= 2200, "retry delays carry ±10 % jitter");

        // BUDGET never backs off (memory may free at any moment); a terminal error stops the probe until a refresh.
        using (var subscription = Subscription(sql, () => 0, ("fx.b", 1000), ("fx.a", 1000)))
        {
            var (b, a) = (subscription.Probes[0], subscription.Probes[1]);
            subscription.Opened([new LiveOpenedProbe("fx.a", 1000, 1000, 1000, "unavailable", "PERMISSION_DENIED", "No permission.")], 0);
            var budget = subscription.Complete(subscription.TakeDue(0), Error("fx.b", "BUDGET"), 0);
            var at = b.DueAt;
            var budgetAgain = subscription.Complete(subscription.TakeDue(at), Error("fx.b", "BUDGET"), at);
            var budgetFailures = b.Failures;
            var gated = a.Stopped is { Code: "PERMISSION_DENIED", Terminal: true } && a.Gated && subscription.AllStopped() is null;
            var stopped = subscription.Complete(subscription.TakeDue(b.DueAt), Error("fx.b", "NOT_SUPPORTED", terminal: true), b.DueAt);
            var all = subscription.AllStopped();
            var idle = subscription.WaitMs(5000);
            subscription.Refresh(5000);
            check(budget.Errors[0].RetryInMs <= 1000 && budgetAgain.Errors[0].RetryInMs == 1000 && budgetFailures == 0 && gated && stopped.Errors[0].RetryInMs == 0 && all?.Code == "NOT_SUPPORTED" && idle == -1
                && b.Stopped is null && b.DueAt == 5000 && a.Stopped is not null && subscription.WaitMs(5000) == 0,
                "BUDGET retries at the interval without backing off; a terminal error stops its probe (all stopped ends the view with the first's code); a refresh restarts it, but never one the source opened unavailable");
        }

        // A view or filter change reads again within the probe's minimum gap and interval, not a whole interval later; a stopped
        // probe stays stopped, and one the load guard slowed keeps its schedule.
        using (var subscription = Subscription(sql, () => 0, ("fx.b", 5000)))
        {
            var probe = subscription.Probes[0];
            subscription.Opened([], 0);
            var first = subscription.TakeDue(0);
            subscription.Complete(first, Echo(first), 10);
            var at = probe.DueAt;
            var second = subscription.TakeDue(at);
            subscription.Complete(second, Sample("fx.b"), at + 5);
            var scheduled = probe.DueAt;
            subscription.Reread(probe, at + 100);
            var soon = probe.DueAt;
            probe.Stopped = LiveErrors.Create("fx.b", "NOT_SUPPORTED", "Stopped.");
            probe.DueAt = 99_999;
            subscription.Reread(probe, at + 200);
            var stoppedDue = probe.DueAt;
            probe.Stopped = null;
            probe.EffectiveIntervalMs = probe.IntervalMs * 2;
            probe.DueAt = 88_888;
            subscription.Reread(probe, at + 300);
            var slowedDue = probe.DueAt;
            probe.EffectiveIntervalMs = probe.IntervalMs;
            probe.Failures = 1;
            subscription.Reread(probe, at + 300);
            var failingDue = probe.DueAt;
            probe.Failures = 0;
            // A costly read (2 s at a 25 % duty cycle) comes again no sooner than 8 s after the last, whatever the gap.
            var cost = probe.CostEwma;
            probe.CostEwma = 2000;
            subscription.Reread(probe, at + 300);
            var costlyDue = probe.DueAt;
            probe.CostEwma = cost;
            check(scheduled >= at + 5000 && soon == at + 1000 && stoppedDue == 99_999 && slowedDue == 88_888 && failingDue == 88_888 && costlyDue == at + 8000,
                "a view or filter change brings the probe's next read forward (within its gap), and leaves a stopped probe, or one the load guard slowed, alone: due " + scheduled + " then " + soon);
        }

        // An in-memory recompute wakes immediately (0 ms wait, even within IntervalMs.Min and while paused), does not move LastSampleAt
        // or DueAt, folds in a pending re-sort on the same probe so no tick emits a probe twice, and is cleared when the probe is due.
        using (var subscription = Subscription(sql, () => 0, ("fx.b", 5000)))
        {
            var probe = subscription.Probes[0];
            subscription.Opened([], 0);
            var first = subscription.TakeDue(0);
            subscription.Complete(first, Sample("fx.b"), 10);
            var lastAt = probe.LastSampleAt;
            var dueAt = probe.DueAt;
            probe.Recompute = true;
            var immediateWait = subscription.WaitMs(lastAt + 50);
            var (dueNone, recomputes, resortsEmpty) = subscription.TakeWork(lastAt + 50);
            var lastAfterRecompute = probe.LastSampleAt;
            var dueAfterRecompute = probe.DueAt;
            var afterWait = subscription.WaitMs(lastAt + 50);
            // Simultaneous Recompute + Resort on the same probe: folded into one Recompute entry (Resort: true), none in Resorts.
            probe.Recompute = true;
            probe.Resort = true;
            subscription.SetPaused(true, lastAt + 100);
            var pausedWait = subscription.WaitMs(lastAt + 100);
            var (_, folded, foldedResorts) = subscription.TakeWork(lastAt + 100);
            // When the probe IS due, TakeWork takes it into Due only and clears both Recompute and Resort.
            subscription.SetPaused(false, dueAt);
            probe.Recompute = true;
            probe.Resort = true;
            var (dueNow, recomputesWhenDue, resortsWhenDue) = subscription.TakeWork(dueAt + 1000);
            check(immediateWait == 0 && dueNone.Count == 0 && recomputes is [({ Probe: var p1 }, false)] && ReferenceEquals(p1, probe) && resortsEmpty.Count == 0
                && lastAfterRecompute == lastAt && dueAfterRecompute == dueAt && afterWait > 0
                && pausedWait == 0 && folded is [(_, true)] && foldedResorts.Count == 0
                && dueNow.Count == 1 && recomputesWhenDue.Count == 0 && resortsWhenDue.Count == 0 && !probe.Recompute && !probe.Resort,
                "an in-memory recompute wakes at once without moving LastSampleAt or DueAt, folds in a pending sort on the same probe (even while paused), and yields to a due sample");
        }

        // One probe that fails in two ways beside its sample (a table cut by the budget, a statement that failed) reports both,
        // and an error beside a sample never says terminal: the probe goes on sampling.
        using (var subscription = Subscription(sql, () => 0, ("fx.b", 1000)))
        {
            var probe = subscription.Probes[0];
            subscription.Opened([], 0);
            LiveProbeError Failure(string code, int table, bool terminal = false) => new("fx.b", code, "Failed.", null, 0, terminal, [table]);
            var both = subscription.Complete(subscription.TakeDue(0), new([new LiveSample("fx.b", 0, 0)], [Failure("BUDGET", 0), Failure("SQL_ERROR", 1)]), 0);
            var denied = subscription.Complete(subscription.TakeDue(probe.DueAt), new([new LiveSample("fx.b", 0, 0)], [Failure("PERMISSION_DENIED", 1, terminal: true)]), probe.DueAt);
            var sampling = probe.Stopped is null;
            var flood = subscription.Complete(subscription.TakeDue(probe.DueAt), new([new LiveSample("fx.b", 0, 0)], [.. Enumerable.Range(0, 12).Select(table => Failure("SQL_ERROR", table))]), probe.DueAt);
            var unsampled = subscription.Complete(subscription.TakeDue(probe.DueAt), new([], [Failure("BUDGET", 0), Failure("NOT_SUPPORTED", 1, terminal: true)]), probe.DueAt);
            check(both.Errors is [{ Code: "BUDGET", Tables: [0], Terminal: false }, { Code: "SQL_ERROR", Tables: [1], Terminal: false }]
                && denied.Errors is [{ Code: "PERMISSION_DENIED", Terminal: false }] && sampling && flood.Errors.Count == LiveCatalog.Current.Limits.Errors
                && unsampled.Errors is [{ Code: "NOT_SUPPORTED", Terminal: true }, { Code: "BUDGET", Terminal: false }] && probe.Stopped is { Code: "NOT_SUPPORTED" },
                "a probe's every error in a tick is reported (within limits.live.errors), and terminal only when the probe stopped, never beside a sample: "
                + string.Join(", ", both.Errors.Concat(denied.Errors).Select(error => error.Code + (error.Terminal ? " terminal" : ""))));
        }

        // The load guard: 3 costly samples double the interval in force; 10 cheap ones halve it back, never below the asked one.
        using (var subscription = Subscription(sql, () => 0, ("fx.a", 1000)))
        {
            var probe = subscription.Probes[0];
            subscription.Opened([], 0);
            var reported = new List<int>();
            void Run(int cost, int times)
            {
                for (var i = 0; i < times; i++)
                {
                    var now = probe.DueAt;
                    reported.Add(subscription.Complete(subscription.TakeDue(now), Sample("fx.a", cost), now).Samples[0].EffectiveIntervalMs);
                }
            }
            Run(300, 3);
            var doubled = reported.ToList();
            Run(300, 6);
            var held = probe.EffectiveIntervalMs;
            Run(0, 12);
            var halved = probe.EffectiveIntervalMs;
            Run(100_000, 30);
            check(doubled.SequenceEqual([1000, 1000, 2000]) && held == 2000 && halved == 1000 && probe.EffectiveIntervalMs == 60_000 && reported.Min() == 1000,
                "a probe costing over its duty cycle (0.2) for 3 samples slows to twice its interval, holds while its cost fits, steps back after 10 cheap samples, and never passes the 60 s cap: " + string.Join(", ", reported.Distinct()));
            var applied = probe.EffectiveIntervalMs;
            subscription.SetInterval(probe, 5000);
            check(applied == 60_000 && probe.EffectiveIntervalMs == 5000 && probe.CostEwma is null, "a new interval from an update starts the load guard again");
        }

        // Refresh honours the minimum gap; pause and resume; a shorter interval moves the next slot up.
        using (var subscription = Subscription(sql, () => 0, ("fx.a", 60_000), ("fx.b", 60_000)))
        {
            var (a, b) = (subscription.Probes[0], subscription.Probes[1]);
            subscription.Opened([], 0);
            var opening = subscription.TakeDue(0);
            subscription.Complete(opening, Echo(opening), 0);
            subscription.Complete(subscription.TakeDue(1000), new([new LiveSample("fx.a", 0, 0), new LiveSample("fx.b", 0, 0)], []), 1000);
            var slot = a.DueAt;
            subscription.Refresh(3000);
            check(slot == 61_000 && a.DueAt == 16_000 && b.DueAt == 3000, "refresh makes a probe due now, but never within its minimum gap (15 s) of its last sample");
            subscription.SetPaused(true, 3000);
            var paused = subscription.TakeDue(100_000).Count == 0 && subscription.WaitMs(100_000) == -1;
            subscription.SetPaused(false, 100_000);
            var resumed = subscription.TakeDue(100_000);
            subscription.Complete(resumed, Echo(resumed), 100_000);
            check(paused && resumed.Count == 2 && resumed.All(item => item.Gap == "resumed") && a.DueAt == 101_000,
                "a paused subscription has nothing due; resuming samples at once, marked resumed, with the quick second sample after");
            subscription.Complete(subscription.TakeDue(101_000), new([new LiveSample("fx.a", 0, 0), new LiveSample("fx.b", 0, 0)], []), 101_000);
            var before = b.DueAt;
            subscription.SetInterval(b, 5000);
            check(before == 161_000 && b.DueAt == 106_000 && b.BudgetMs == 4000 && a.BudgetMs == 5000, "a shorter interval moves the next sample up; the budget is 0.8 × the interval within 500 ms to 5 s");
        }

        // The quick second sample follows what the source reports: a baseline after a failed first attempt (the schedule saw
        // an attempt) or after a lost connection (the source started its rates again), never with slots skipped.
        using (var subscription = Subscription(sql, () => 0, ("fx.b", 10_000)))
        {
            var probe = subscription.Probes[0];
            subscription.Opened([], 0);
            subscription.Complete(subscription.TakeDue(0), Error("fx.b", "TIMEOUT"), 800);
            var retry = subscription.TakeDue(probe.DueAt);
            var afterFailure = subscription.Complete(retry, Sample("fx.b", gap: "baseline"), 10_050);
            var quickAfterFailure = probe.DueAt;
            subscription.Complete(subscription.TakeDue(probe.DueAt), Sample("fx.b"), 11_020);
            var steady = probe.DueAt;
            subscription.Complete(subscription.TakeDue(steady), Error("fx.b", "CONNECTION_LOST"), steady + 20);
            var late = probe.DueAt + 25_000;
            var lateDue = subscription.TakeDue(late);
            var afterLost = subscription.Complete(lateDue, Sample("fx.b", gap: "baseline", skipped: lateDue[0].Skipped), late + 30);
            check(retry is [{ Gap: null }] && afterFailure.Samples[0].Gap == "baseline" && quickAfterFailure == 11_000 && steady == 21_000
                && lateDue is [{ Gap: "late", Skipped: 2 }] && afterLost.Samples[0] is { Gap: "baseline", Skipped: null } && probe.DueAt == late + 1000,
                "a source's baseline after a failed first attempt or a lost connection brings the second sample within a second, and carries no skipped slots: "
                + quickAfterFailure + ", " + (probe.DueAt - late));
        }

        // Idle between samples: the wait after a 30 s probe's sample is a little under 30 s, and still gives the connection back;
        // not before a quick second sample, nor between the samples of a shorter interval.
        bool IdleAfter(int interval)
        {
            using var subscription = Subscription(sql, () => 0, ("fx.b", interval));
            var probe = subscription.Probes[0];
            subscription.Opened([], 0);
            var first = subscription.TakeDue(0);
            subscription.Complete(first, Echo(first), 20);
            var beforeQuick = subscription.IdleFor(subscription.WaitMs(20));
            subscription.Complete(subscription.TakeDue(probe.DueAt), Sample("fx.b"), 1020);
            return !beforeQuick && subscription.IdleFor(subscription.WaitMs(1020));
        }
        using (var paused = Subscription(sql, () => 0, ("fx.b", 1000)))
        {
            paused.Opened([], 0);
            paused.SetPaused(true, 0);
            check(IdleAfter(30_000) && IdleAfter(60_000) && !IdleAfter(20_000) && paused.IdleFor(paused.WaitMs(0)),
                "the source gives back its connection between the samples of probes at 30 s or slower (the wait being a little under 30 s), never before a quick second sample or at 20 s, and while paused");
        }

        // Refresh never outruns the probe's minimum interval, and never cuts a back-off short or forgets it; a refresh of a
        // probe a terminal error stopped starts its count again.
        using (var subscription = Subscription(sql, () => 0.5, ("fx.b", 60_000)))
        {
            var probe = subscription.Probes[0];
            subscription.Opened([], 0);
            var first = subscription.TakeDue(0);
            subscription.Complete(first, Echo(first), 10);
            subscription.Complete(subscription.TakeDue(1000), Sample("fx.b"), 1010);
            subscription.Refresh(1500);
            var floored = probe.DueAt;
            subscription.Complete(subscription.TakeDue(2000), Sample("fx.b"), 2010);
            check(floored == 2000, "a refresh runs a probe no sooner than its minimum interval (1 s) after its last attempt, so refreshes in a loop never outrun it: " + floored);
        }
        using (var subscription = Subscription(sql, () => 0.5, ("fx.b", 1000)))
        {
            var probe = subscription.Probes[0];
            subscription.Opened([], 0);
            for (var i = 0; i < 3; i++) subscription.Complete(subscription.TakeDue(probe.DueAt), Error("fx.b", "BLOCKED"), probe.DueAt);
            var (dueAt, failures) = (probe.DueAt, probe.Failures);
            var at = probe.LastSampleAt + 1500;
            subscription.Refresh(at);
            var kept = probe.DueAt == dueAt && probe.Failures == failures && failures == 3 && dueAt > at;
            subscription.Complete(subscription.TakeDue(probe.DueAt), Error("fx.b", "NOT_SUPPORTED", terminal: true), probe.DueAt);
            var stoppedAt = probe.LastSampleAt;
            subscription.Refresh(stoppedAt + 5000);
            var restarted = probe.Stopped is null && probe.Failures == 0 && probe.DueAt == stoppedAt + 5000;
            var again = subscription.Complete(subscription.TakeDue(probe.DueAt), Error("fx.b", "BLOCKED"), probe.DueAt);
            check(kept && restarted && again.Errors[0].RetryInMs == 1000 && probe.Failures == 1,
                "a refresh during back-off keeps the delay and the failure count; one after a terminal error restarts the probe, whose next failure retries at the interval");
        }
    }

    private static async Task TurnChecks(Action<bool, string> check)
    {
        // Two turns a server and one a connection here: the third sample on the server waits, and turns pass in arrival order.
        var turns = new LiveTurns(2, 1);
        var a = await turns.TakeAsync("S", "a", CancellationToken.None);
        var b = await turns.TakeAsync("S", "b", CancellationToken.None);
        var order = new List<string>();
        var c = turns.TakeAsync("S", "c", CancellationToken.None).ContinueWith(task => { lock (order) order.Add("c"); return task.Result; }, TaskScheduler.Default);
        await Task.Delay(20);
        var d = turns.TakeAsync("S", "d", CancellationToken.None).ContinueWith(task => { lock (order) order.Add("d"); return task.Result; }, TaskScheduler.Default);
        await Task.Delay(20);
        var waiting = turns.Waiting("S") == 2 && turns.Holding("S") == 2 && !c.IsCompleted && !d.IsCompleted;
        var other = await turns.TakeAsync("T", "t", CancellationToken.None);
        a.Dispose();
        var leaseC = await c;
        var dStill = !d.IsCompleted;
        b.Dispose();
        b.Dispose();
        var leaseD = await d;
        check(waiting && dStill && order.SequenceEqual(["c", "d"]) && turns.Holding("S") == 2 && turns.Holding("T") == 1,
            "live samples take turns on their server first come, first served: more views than turns wait in arrival order, another server is not held up, and a lease gives its turn back once");

        // A connection's turns bound it within the server's: a second sample on connection a waits though the server has a turn.
        leaseC.Dispose();
        var a1 = await turns.TakeAsync("S", "a", CancellationToken.None);
        var a2 = turns.TakeAsync("S", "a", CancellationToken.None);
        await Task.Delay(20);
        var connectionWaits = !a2.IsCompleted && turns.Holding("S") == 2;
        a1.Dispose();
        var leaseA2 = await a2;
        check(connectionWaits, "a connection's turns match its statement gates, so its samples wait for a turn rather than a gate's BUSY");

        // Cancelling a wait leaves the queue, holding nothing; once nothing holds or waits, no queue is left.
        using (var stop = new CancellationTokenSource(30))
        {
            var cancelled = false;
            try { (await turns.TakeAsync("S", "x", stop.Token)).Dispose(); }
            catch (OperationCanceledException) { cancelled = true; }
            check(cancelled && turns.Waiting("S") == 0 && turns.Holding("S") == 2, "a cancelled wait for a turn leaves the queue and holds nothing");
        }
        foreach (var lease in new[] { leaseD, leaseA2, other }) lease.Dispose();
        check(turns.Queues == 0 && turns.Holding("S") == 0, "server and connection queues go once nothing holds or waits for a turn");
    }

    private static void SharedChecks(Action<bool, string> check)
    {
        // A probe asked every 2 s whose samples wait their turn reports the interval it keeps, to the second, once that is at least
        // 1.5 times the one in force; closer, or no longer sharing, it reports the interval in force again.
        var sql = new ScriptedSampler(periodMs: null);
        using var subscription = Subscription(sql, () => 0, ("fx.b", 2000));
        subscription.Opened([], 0);
        var probe = subscription.Probes[0];
        int Tick(long at, bool shared) => subscription.Complete(subscription.TakeDue(at), Sample("fx.b"), at, shared).Samples[0].EffectiveIntervalMs;
        var first = Tick(probe.DueAt, true);
        var near = Tick(2_400, true);
        var slowed = new[] { Tick(8_400, true), Tick(14_400, true), Tick(20_400, true) };
        var back = Tick(22_400, false);
        check(first == 2000 && near == 2000 && slowed[^1] == 6000 && slowed.All(value => value > 2000) && back == 2000 && probe.SharedEwma is null,
            $"a shared probe reports the interval it keeps once it is 1.5 times the one asked ({string.Join(", ", slowed)}), and the asked one when not shared ({first}, {near}, {back})");
    }

    private static async Task GateChecks(Action<bool, string> check)
    {
        var gates = new LiveGates(2, 3);
        var a1 = await gates.WaitAsync("a", 50, CancellationToken.None);
        var a2 = await gates.WaitAsync("a", 50, CancellationToken.None);
        var started = Environment.TickCount64;
        var a3 = await gates.WaitAsync("a", 100, CancellationToken.None);
        var waited = Environment.TickCount64 - started;
        var b1 = await gates.WaitAsync("b", 50, CancellationToken.None);
        var c1 = await gates.WaitAsync("c", 50, CancellationToken.None);
        check(a1 is not null && a2 is not null && a3 is null && waited >= 90 && b1 is not null && c1 is null && gates.Busy == 3,
            "live statements take a gate per connection (2) and one in the backend (here 3); a wait over its budget gives up with nothing held");
        var queued = gates.WaitAsync("a", 15_000, CancellationToken.None);
        await Task.Delay(50);
        var stillWaiting = !queued.IsCompleted;
        a1!.Dispose();
        a1.Dispose();
        var acquired = await queued;
        check(stillWaiting && acquired is not null && gates.Busy == 3, "a waiting statement gets the gate as soon as one is released (a lease releases once)");
        using var stop = new CancellationTokenSource(50);
        var cancelled = false;
        try { await gates.WaitAsync("c", 15_000, stop.Token); }
        catch (OperationCanceledException) { cancelled = true; }
        foreach (var lease in new[] { a2, b1, acquired }) lease!.Dispose();
        check(cancelled && gates.Busy == 0, "a cancelled wait holds nothing");

        // A unary method on lane live shares the gates: BUSY when they stay full past its wait, else it runs.
        var service = new LiveService(new FixtureHost(new() { ["x"] = "server:X", ["y"] = "server:Y" }, new ResultStore(1L << 20, 1L << 19)), Fixture);
        var held = new List<IDisposable?>();
        for (var i = 0; i < 2; i++) held.Add(await service.Gates.WaitAsync("x", 50, CancellationToken.None));
        string? busy = null;
        try { await service.RunGatedAsync("x", 50, _ => Task.FromResult(1), CancellationToken.None); }
        catch (RequestException error) { busy = error.Code; }
        var other = await service.RunGatedAsync("y", 50, _ => Task.FromResult(7), CancellationToken.None);
        foreach (var lease in held) lease?.Dispose();
        var freed = await service.RunGatedAsync("x", 50, _ => Task.FromResult(9), CancellationToken.None);
        check(busy == "BUSY" && other == 7 && freed == 9 && service.Gates.Busy == 0 && Fixture.Limits.StatementsPerConnection == 2,
            "a unary request on lane live runs under the live gates: BUSY when its connection's 2 stay taken past its wait, and it runs once one frees");

        // Gates exist only for connected ids: an id a request names never adds one, a cancelled wait adds nothing, and a gate
        // whose id went away while it was held (a disconnect racing the wait) goes with its last lease.
        var known = service.Gates.Connections;
        string? unknown = null;
        try { await service.RunGatedAsync(Guid.NewGuid().ToString(), 50, _ => Task.FromResult(1), CancellationToken.None); }
        catch (RequestException error) { unknown = error.Code; }
        var connected = new HashSet<string> { "z", "w" };
        var tracked = new LiveGates(2, 8, id => { lock (connected) return connected.Contains(id); });
        var cancelledWait = false;
        try { await tracked.WaitAsync("w", 50, new CancellationToken(canceled: true)); }
        catch (OperationCanceledException) { cancelledWait = true; }
        var heldZ = await tracked.WaitAsync("z", 50, CancellationToken.None);
        var whileHeld = tracked.Connections;
        lock (connected) connected.Remove("z");
        heldZ!.Dispose();
        check(unknown == "NOT_CONNECTED" && service.Gates.Connections == known && cancelledWait && whileHeld == 1 && tracked.Connections == 0 && tracked.Busy == 0,
            "a live gate exists only for a connected id: an unknown one is NOT_CONNECTED and adds none, a cancelled wait adds none, and one whose id went away goes with its last lease");
    }

    private static void ResumeChecks(Action<bool, string> check)
    {
        var probes = new[] { Fixture.Probes["fx.app"], Fixture.Probes["fx.b"] };
        var max = Fixture.Limits.ResumeCharacters;
        var token = LiveResume.Encode("fx", [new LiveCursor("fx.app", 1, 42)], max);
        var parsed = token is null ? [] : LiveResume.Parse(token, "fx", probes, max);
        check(token is { Length: <= 256 } && LiveService.IsResumeToken(token) && parsed.SequenceEqual([new LiveCursor("fx.app", 1, 42)]) && LiveResume.Decode(token).Contains("\"cursors\"", StringComparison.Ordinal),
            "a resume token is base64url of the source and each append table's settled id, and parses back to the same cursors");
        string Forge(string json) => Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes(json)).TrimEnd('=').Replace('+', '-').Replace('/', '_');
        var refused = new Dictionary<string, string>
        {
            ["other source"] = LiveResume.Encode("other", [new LiveCursor("fx.app", 1, 42)], max)!,
            ["unknown probe"] = Forge("{\"v\":1,\"source\":\"fx\",\"cursors\":[[\"fx.zz\",1,42]]}"),
            ["snapshot table"] = Forge("{\"v\":1,\"source\":\"fx\",\"cursors\":[[\"fx.app\",0,42]]}"),
            ["no such table"] = Forge("{\"v\":1,\"source\":\"fx\",\"cursors\":[[\"fx.app\",2,42]]}"),
            ["probe without append"] = Forge("{\"v\":1,\"source\":\"fx\",\"cursors\":[[\"fx.b\",0,42]]}"),
            ["twice"] = Forge("{\"v\":1,\"source\":\"fx\",\"cursors\":[[\"fx.app\",1,42],[\"fx.app\",1,43]]}"),
            ["negative"] = Forge("{\"v\":1,\"source\":\"fx\",\"cursors\":[[\"fx.app\",1,-1]]}"),
            ["unsafe"] = Forge("{\"v\":1,\"source\":\"fx\",\"cursors\":[[\"fx.app\",1,9007199254740992]]}"),
            ["version"] = Forge("{\"v\":2,\"source\":\"fx\",\"cursors\":[]}"),
            ["extra member"] = Forge("{\"v\":1,\"source\":\"fx\",\"cursors\":[],\"x\":1}"),
            ["repeated member"] = Forge("{\"v\":1,\"v\":1,\"source\":\"fx\",\"cursors\":[]}"),
            ["not json"] = Forge("cursors"),
            ["padding"] = token + "=",
            ["not canonical"] = token![..^1] + (token[^1] == 'A' ? "B" : "A"),
            ["too long"] = new string('A', 257)
        };
        var accepted = refused.Where(item =>
        {
            try { LiveResume.Parse(item.Value, "fx", probes, max); return true; }
            catch (RequestException error) { return error.Code != "INVALID_PARAMS"; }
        }).Select(item => item.Key).ToList();
        check(accepted.Count == 0 && LiveResume.Encode("fx", [.. Enumerable.Range(0, 32).Select(index => new LiveCursor("fx.app", index, long.MaxValue / 2))], max) is null,
            "a resume token is parsed strictly (INVALID_PARAMS for another source, an unknown probe or table, a repeat, an unsafe id, any other shape), and one over 256 characters is never made: " + string.Join(", ", accepted));
    }

    private static void ErrorChecks(Action<bool, string> check)
    {
        var expected = new Dictionary<(int, byte), string>
        {
            [(1222, 16)] = "BLOCKED", [(1205, 13)] = "BLOCKED", [(297, 16)] = "PERMISSION_DENIED", [(300, 14)] = "PERMISSION_DENIED", [(229, 14)] = "PERMISSION_DENIED",
            [(208, 16)] = "NOT_SUPPORTED", [(207, 16)] = "NOT_SUPPORTED", [(4060, 11)] = "DATABASE_UNAVAILABLE", [(942, 14)] = "DATABASE_UNAVAILABLE",
            [(-2, 11)] = "TIMEOUT", [(10054, 20)] = "CONNECTION_LOST", [(0, 20)] = "CONNECTION_LOST", [(233, 16)] = "CONNECTION_LOST", [(8134, 16)] = "SQL_ERROR",
            [(18456, 14)] = "LOGIN_FAILED", [(18486, 14)] = "LOGIN_FAILED", [(18487, 14)] = "LOGIN_FAILED", [(18488, 14)] = "LOGIN_FAILED", [(18452, 14)] = "LOGIN_FAILED",
            [(15281, 16)] = "AGENT_DISABLED"
        };
        var wrong = expected.Where(item => LiveErrors.Classify(item.Key.Item1, item.Key.Item2) != item.Value).Select(item => item.Key.Item1 + "/" + item.Key.Item2).ToList();
        check(wrong.Count == 0 && LiveErrors.IsTerminal("PERMISSION_DENIED") && LiveErrors.IsTerminal("NOT_SUPPORTED") && LiveErrors.IsTerminal("LOGIN_FAILED") && LiveErrors.IsTerminal("CATALOG_MISSING")
            && LiveErrors.IsTerminal("AGENT_DISABLED") && !LiveErrors.IsTerminal("BLOCKED") && !LiveErrors.IsTerminal("DATABASE_UNAVAILABLE")
            && LiveErrors.Breaks("CONNECTION_LOST") && LiveErrors.Breaks("TIMEOUT") && !LiveErrors.Breaks("BLOCKED"),
            "SQL errors map to live codes: lock timeouts and deadlocks BLOCKED, permission errors PERMISSION_DENIED (terminal), unknown objects NOT_SUPPORTED (terminal), offline databases DATABASE_UNAVAILABLE, transport errors CONNECTION_LOST, a refused sign-in (failed, locked out, expired, untrusted) LOGIN_FAILED (terminal, so a reconnect never repeats it alone), Agent XPs off (15281) AGENT_DISABLED (terminal, restarted by a refresh): " + string.Join(", ", wrong));
        var long_ = LiveErrors.Create("activity.overview", "SQL_ERROR", new string('x', 5000));
        var signIn = LiveErrors.SignIn("activity.overview", new RequestException("AUTH_UNSUPPORTED", "Install the GSSAPI library."));
        check(long_.Message.Length == 2000 && !long_.Terminal && signIn is { Code: "AUTH_KERBEROS", Terminal: false } && signIn.Message == "Install the GSSAPI library."
            && new[] { LiveErrors.BlockedMessage, LiveErrors.TimeoutMessage, LiveErrors.PermissionMessage, LiveErrors.UnsupportedMessage, LiveErrors.UnavailableMessage, LiveErrors.LostMessage, LiveErrors.BusyMessage, LiveErrors.LoginFailedMessage }.All(message => message.EndsWith('.')),
            "probe error messages are complete sentences of at most 2,000 characters, and a sign-in failure keeps its own advice");
        // An SSISDB source that cannot open the catalog's database, by its sys.databases row (state, user_access).
        check(LiveSql.CatalogAccess.Contains("HAS_DBACCESS(d.name)", StringComparison.Ordinal)
            && LiveSql.CatalogAccess.Contains("d.name = @catalog", StringComparison.Ordinal)
            && LiveSql.Lint(LiveSql.UncommittedPrologue + LiveSql.CatalogAccess + " SELECT 1;").Count > 0,
            "only the exact background catalog check may ask for database access");
        const string catalogProbe = LiveSql.CatalogProbe;
        check(SqlSampler.CatalogOnLogin(5, "CustomSSIS", "CustomSSIS") == true
            && SqlSampler.CatalogOnLogin(5, "master", "CustomSSIS") == false
            && SqlSampler.CatalogOnLogin(8, "master", "SSISDB") is null
            && SqlSampler.CatalogOnLogin(3, "master", "SSISDB") is null,
            "Azure SQL Database uses the connected catalog only, while SQL Server and MI check the requested database");
        check(SqlSampler.CatalogResult(catalogProbe, 0, 0, true, 1) is null
            && SqlSampler.CatalogResult(catalogProbe, 0, 2, true, 1) is null
            && SqlSampler.CatalogResult(catalogProbe, null, null, true, null)?.Code == "CATALOG_MISSING"
            && SqlSampler.CatalogResult(catalogProbe, 0, 0, true, 0)?.Code == "PERMISSION_DENIED"
            && SqlSampler.CatalogResult(catalogProbe, 0, 0, true, null)?.Code == "PERMISSION_DENIED"
            && SqlSampler.CatalogResult(catalogProbe, 0, 1, true, 1)?.Code == "DATABASE_UNAVAILABLE"
            && SqlSampler.CatalogResult(catalogProbe, 6, 0, true, 1)?.Code == "DATABASE_UNAVAILABLE",
            "only positive access to an online catalog outside single-user mode permits a background login");
        var missing = LiveErrors.Catalog(LiveSql.CatalogProbe, null, null, seesAll: true);
        var offline = LiveErrors.Catalog(LiveSql.CatalogProbe, 6, 0, seesAll: true);
        var restoring = LiveErrors.Catalog(LiveSql.CatalogProbe, 1, 0, seesAll: true);
        var single = LiveErrors.Catalog(LiveSql.CatalogProbe, 0, 1, seesAll: true);
        var closed = LiveErrors.Catalog(LiveSql.CatalogProbe, 0, 0, seesAll: true);
        var restricted = LiveErrors.Catalog(LiveSql.CatalogProbe, 0, 2, seesAll: true);
        check(missing is { Code: "CATALOG_MISSING", Terminal: true, Message: LiveErrors.CatalogMissingMessage } && offline is { Code: "DATABASE_UNAVAILABLE", Terminal: false }
            && restoring is { Code: "DATABASE_UNAVAILABLE", Terminal: false } && single is { Code: "DATABASE_UNAVAILABLE", Terminal: false } && restricted is { Code: "DATABASE_UNAVAILABLE", Terminal: false }
            && closed is { Code: "PERMISSION_DENIED", Terminal: true, Message: LiveErrors.CatalogAccessMessage } && LiveErrors.CatalogMissingMessage.EndsWith('.') && LiveErrors.CatalogAccessMessage.EndsWith('.'),
            "an SSISDB source whose catalog database cannot be opened says why: none (CATALOG_MISSING, terminal), offline, restoring, single-user or restricted to its owners for maintenance (DATABASE_UNAVAILABLE, retried), or closed to the login (PERMISSION_DENIED, terminal)");
        // Only an open that does not say why (4060, 916) is looked up in sys.databases; one that says the database is unavailable
        // (alone, or before or after 4060) stays DATABASE_UNAVAILABLE, so a readable row never turns it into a terminal refusal.
        int[] unavailable = [911, 922, 924, 926, 927, 942, 945, 952, 976, 978];
        var lookedUp = new[] { ConnectionFailureChecks.Sql(4060), ConnectionFailureChecks.Sql(916), ConnectionFailureChecks.Sql(4060, 18456) }.All(LiveErrors.OpensNoDatabase);
        var wrongUnavailable = unavailable.Where(number => LiveErrors.OpensNoDatabase(ConnectionFailureChecks.Sql(number)) || LiveErrors.OpensNoDatabase(ConnectionFailureChecks.Sql(number, 4060))
            || LiveErrors.OpensNoDatabase(ConnectionFailureChecks.Sql(4060, number)) || LiveErrors.From(LiveSql.CatalogProbe, ConnectionFailureChecks.Sql(number, 4060)).Code != "DATABASE_UNAVAILABLE").ToList();
        check(lookedUp && wrongUnavailable.Count == 0 && !LiveErrors.OpensNoDatabase(ConnectionFailureChecks.Sql(229)) && !LiveErrors.OpensNoDatabase(ConnectionFailureChecks.Sql(18456)),
            "an SSISDB source looks the catalog's database up only when its open fails without saying why (4060, 916); one that says it is unavailable stays DATABASE_UNAVAILABLE: " + string.Join(", ", wrongUnavailable));
    }

    private static async Task LoopChecks(Action<bool, string> check)
    {
        var connection = Guid.NewGuid().ToString();
        var store = new ResultStore(1L << 20, 1L << 19);
        uint next = 100;
        async Task<(LiveEnd? End, LiveRecorder Recorder, ScriptedSampler Sampler, string Id, LiveService Service)> Start(Action<ScriptedSampler>? setup = null, bool acknowledge = true,
            string[]? probes = null, string? resume = null, int? periodMs = 10, Func<LiveRecorder, bool>? until = null, Action<LiveService, string, ScriptedSampler>? during = null)
        {
            var sampler = new ScriptedSampler(periodMs);
            setup?.Invoke(sampler);
            var service = new LiveService(new FixtureHost(new() { [connection] = "server:F" }, store), Fixture) { TestSampler = _ => sampler, Random = () => 0 };
            var recorder = new LiveRecorder(++next, acknowledge);
            var id = Guid.NewGuid().ToString();
            var task = service.SubscribeAsync(new LiveSubscribeArgs(id, connection, "fx", [.. (probes ?? ["fx.b"]).Select(probe => new LiveProbeArgs(probe, 1000))], Resume: resume), recorder.Context, HostChecks.Json);
            if (until is not null) await recorder.WaitAsync(until);
            during?.Invoke(service, id, sampler);
            // Without until, the subscription ends by itself: that wait returns as soon as it does.
            if (await Task.WhenAny(task, Task.Delay(until is null ? 15_000 : 300)) != task) service.CancelAll();
            LiveEnd? end = null;
            try { end = await task.WaitAsync(TimeSpan.FromSeconds(10)); }
            catch (RequestException) { }
            return (end, recorder, sampler, id, service);
        }

        // Stop and wait: nothing is sampled while the opened frame is unacknowledged.
        {
            var sampler = new ScriptedSampler(10);
            using var service = new LiveService(new FixtureHost(new() { [connection] = "server:F" }, store), Fixture) { TestSampler = _ => sampler };
            using var recorder = new LiveRecorder(1, acknowledge: false);
            var task = service.SubscribeAsync(new LiveSubscribeArgs(Guid.NewGuid().ToString(), connection, "fx", [new LiveProbeArgs("fx.b", 1000)]), recorder.Context, HostChecks.Json);
            await recorder.WaitAsync(r => r.Opened is not null);
            await Task.Delay(300);
            var before = sampler.Calls;
            recorder.Grant();
            var after = await recorder.WaitAsync(r => r.Ticks.Count == 1, 15_000);
            await Task.Delay(200);
            check(recorder.Opened is not null && before == 0 && after && sampler.Calls == 1 && recorder.Ticks.Count == 1,
                "the scheduler runs no probe while a frame is unacknowledged: nothing before the opened frame's acknowledgement, one tick after it, and nothing more until that is acknowledged");
            service.CancelAll();
            await task;
        }

        // A slow probe never overlaps itself: one task per subscription, one tick at a time.
        var slow = await Start(sampler => sampler.DelayMs = 40, until: r => r.Ticks.Count >= 5);
        check(slow.Sampler.MostAtOnce == 1 && slow.Recorder.Ticks.Count >= 5 && slow.End?.Ended == "shutdown", "a sample that takes longer than the period never overlaps the next one");

        // Every probe stopped for good ends the view failed with the first one's code; so does a source with nothing available.
        var denied = await Start(sampler => sampler.Next = due => new([], [.. due.Select(item => LiveErrors.Create(item.Probe.Spec.Id, "PERMISSION_DENIED", LiveErrors.PermissionMessage))]));
        var unavailable = await Start(sampler => sampler.Opened["fx.b"] = new("fx.b", 1000, 1000, 1000, "unavailable", "NOT_SUPPORTED", LiveErrors.UnsupportedMessage));
        check(denied.End is { Ended: "failed", Code: "PERMISSION_DENIED", Ticks: 1 } && denied.Recorder.Ticks[0].Errors is [{ Terminal: true, RetryInMs: 0 }]
            && unavailable.End is { Ended: "failed", Code: "NOT_SUPPORTED", Ticks: 0 } && unavailable.Sampler.Calls == 0 && unavailable.Recorder.Opened?.Probes[0].State == "unavailable",
            "when every probe has stopped for good (a terminal error, or opened unavailable) the subscription ends failed with that code and runs nothing more");

        // A failure's retry is in the tick; the sampler's new session id is in the tick.
        var failing = await Start(sampler => sampler.Next = due => new([], [LiveErrors.Create(due[0].Probe.Spec.Id, "BLOCKED", LiveErrors.BlockedMessage)], Spid: 77), until: r => r.Ticks.Count >= 2);
        check(failing.Recorder.Ticks[0] is { Spid: 77, Errors: [{ Code: "BLOCKED", RetryInMs: 10 }] } && failing.Recorder.Ticks[1].Errors is [{ RetryInMs: >= 18 and <= 22 }],
            "a tick names the probe's retry delay (the period, then doubled with jitter) and the session the source reopened");

        // Paused (waitMs < 0): the source is told to give back its connection and release idle caches (Idle).
        // Active slow-interval wait (>= 30 s): the source returns its pooled connection (ReleaseConnection) without clearing active caches.
        var idle = await Start(until: r => r.Ticks.Count >= 1, during: (service, id, sampler) =>
        {
            service.Update(new LiveUpdateArgs(id, "fx", Paused: true), HostChecks.Json);
            SpinWait.SpinUntil(() => Volatile.Read(ref sampler.Idles) >= 1, 15_000);
        });
        check(idle.Sampler.Idles >= 1 && idle.Sampler.ConnectionReleases == 0, "while every probe is paused the source gives back its connection and clears idle caches (Idle)");
        var slowPeriod = await Start(periodMs: 30_000, until: r => r.Ticks.Count >= 1, during: (_, _, sampler) => SpinWait.SpinUntil(() => Volatile.Read(ref sampler.ConnectionReleases) >= 1, 15_000));
        check(slowPeriod.Sampler.ConnectionReleases >= 1 && slowPeriod.Sampler.Idles == 0 && slowPeriod.Sampler.Calls == 1,
            "between the samples of an active 30 s probe the source returns its pooled connection (ReleaseConnection) without calling Idle");

        // A refused sign-in on reconnect stops the probe: no attempt follows on its own, and the view ends failed.
        var signIn = await Start(sampler => sampler.Next = due => new([], [.. due.Select(item => LiveErrors.Create(item.Probe.Spec.Id, LiveErrors.Classify(18456, 14), LiveErrors.LoginFailedMessage))]));
        check(signIn.End is { Ended: "failed", Code: "LOGIN_FAILED", Ticks: 1 } && signIn.Sampler.Calls == 1 && signIn.Recorder.Ticks[0].Errors is [{ Terminal: true, RetryInMs: 0 }],
            "a login the server refuses while the view reconnects (18456) stops the probe with no further attempt, and the view ends failed LOGIN_FAILED");

        // Resume: a moved cursor puts a token in the tick and the end; subscribing with it hands the source its cursors.
        var cursors = await Start(sampler => sampler.Next = due => new([.. due.Select(item => new LiveSample(item.Probe.Spec.Id, 0, 0))], [], Cursors: [new LiveCursor("fx.app", 1, 42)]),
            probes: ["fx.app"], until: r => r.Ticks.Count >= 3);
        var token = cursors.Recorder.Ticks[0].Resume;
        var resumed = await Start(probes: ["fx.app"], resume: token, until: r => r.Ticks.Count >= 1);
        var refused = false;
        try { await Start(probes: ["fx.app"], resume: LiveResume.Encode("other", [new LiveCursor("fx.app", 1, 1)], 256)); }
        catch (RequestException error) { refused = error.Code == "INVALID_PARAMS"; }
        string? refusedCode = null;
        try
        {
            using var recorder = new LiveRecorder(999);
            using var service = new LiveService(new FixtureHost(new() { [connection] = "server:F" }, store), Fixture) { TestSampler = _ => new ScriptedSampler() };
            await service.SubscribeAsync(new LiveSubscribeArgs(Guid.NewGuid().ToString(), connection, "fx", [new LiveProbeArgs("fx.app", 1000)], Resume: "AAAA"), recorder.Context, HostChecks.Json);
        }
        catch (RequestException error) { refusedCode = error.Code; }
        check(token is not null && cursors.Recorder.Ticks.Skip(1).All(tick => tick.Resume is null) && cursors.End?.Resume == token
            && resumed.Sampler.ResumedFrom?.SequenceEqual([new LiveCursor("fx.app", 1, 42)]) == true && resumed.End?.Resume == token && refusedCode == "INVALID_PARAMS",
            "a tick carries a resume token only when a cursor moved, the end carries the last one, and a subscription resumed with it hands its source the cursors; a malformed one is refused");

        // The connection id went away under the source: the subscription ends disconnected.
        var gone = await Start(sampler => sampler.Next = _ => throw new RequestException("NOT_CONNECTED", "Connect to a SQL Server first."));
        check(gone.End is { Ended: "disconnected" }, "a source whose connection id is gone ends its subscription disconnected");
    }

    /// <summary>SqlSampler against a host whose server never finishes a login: no SQL for a view subscribed paused, and a
    /// connect that holds no live gate and ends at its own bound as a TIMEOUT value.</summary>
    private static async Task SamplerChecks(Action<bool, string> check)
    {
        var id = Guid.NewGuid().ToString();
        // Object Explorer starts this background subscription on connect and starts it again on F5.
        foreach (var paused in new[] { false, true })
        {
            var host = new ScriptedOpenHost(id);
            var opens = new List<string>();
            host.Open = (connection, _) =>
            {
                opens.Add(connection.Database);
                throw new RequestException("AUTH_KERBEROS", "Ticket expired");
            };
            var source = LiveCatalog.Current.Sources[SsisExplorerReader.Source];
            using var sampler = new SqlSampler(host, new LiveGates(2, 8, host.IsConnected), Guid.NewGuid().ToString(), id, source,
                LiveCatalog.Current.Limits, null, null, new SsisExplorerReader(Ssis.SsisCatalog.Current, () => "SSISDB"));
            var probe = new LiveProbeState(LiveCatalog.Current.Probes[LiveSql.SsisExplorerProbe], 5000) { Paused = paused };
            await sampler.OpenAsync([probe], [], CancellationToken.None);
            var before = opens.Count;
            probe.Paused = false;
            var sample = await sampler.SampleAsync([new LiveDue(probe, null, null, null, null,
                new Dictionary<int, LiveTrackArgs>(), probe.BudgetMs, 5000)], CancellationToken.None);
            check(before == 0 && opens.SequenceEqual([""]) && sample.Errors is [{ Code: "AUTH_KERBEROS" }],
                "Explorer SSIS status checks access from the login database before any catalog login, including on resume");
        }
        var activity = LiveCatalog.Current.Sources["activity"];
        var overview = LiveCatalog.Current.Probes[ActivityReader.OverviewProbe];
        {
            var host = new HangingHost(id);
            using var sampler = new SqlSampler(host, new LiveGates(2, 8, host.IsConnected), Guid.NewGuid().ToString(), id, activity, LiveCatalog.Current.Limits, null, null, new ActivityReader(host, id)) { ConnectBudgetMs = 200 };
            var opening = await sampler.OpenAsync([new LiveProbeState(overview, 2000) { Paused = true }], [], CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(15));
            check(host.Pooled == 0 && host.Opens == 0 && opening is { Spid: null, Probes: [{ State: "ok" }] },
                "a view subscribed with every probe paused opens no connection and runs no SQL (the session is read when a probe first runs)");
            // No probe is pending today; a catalogue that names one (as Resource Waits once was) opens it unavailable.
            var resourcesSpec = LiveCatalog.Current.Probes["activity.resources"];
            const string Note = "Resource Waits are not sampled yet.";
            using var json = typeof(ActivityCatalog).Assembly.GetManifestResourceStream("Varia.Backend.Activity.activity-catalog.json")!;
            var text = new StreamReader(json).ReadToEnd();
            var withPending = ActivityCatalog.Parse(new MemoryStream(System.Text.Encoding.UTF8.GetBytes(text.Replace("\"pending\": {}", "\"pending\": {\"activity.resources\": \"" + Note + "\"}", StringComparison.Ordinal))));
            using var stub = new SqlSampler(host, new LiveGates(2, 8, host.IsConnected), Guid.NewGuid().ToString(), id, activity, LiveCatalog.Current.Limits, null, null, new ActivityReader(host, id, catalog: withPending));
            var declared = await stub.OpenAsync([new LiveProbeState(overview, 2000) { Paused = true }, new LiveProbeState(resourcesSpec, 5000) { Paused = true }], [], CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(15));
            using var sampled = new SqlSampler(host, new LiveGates(2, 8, host.IsConnected), Guid.NewGuid().ToString(), id, activity, LiveCatalog.Current.Limits, null, null, new ActivityReader(host, id));
            var real = await sampled.OpenAsync([new LiveProbeState(resourcesSpec, 5000) { Paused = true }], [], CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(15));
            check(ActivityCatalog.Current.Pending.Count == 0 && declared.Probes is [{ State: "ok" }, { State: "unavailable", Reason: "NOT_SUPPORTED" } resources] && resources.Note == Note
                && real.Probes is [{ State: "ok" }] && host.Opens == 0,
                "a probe a catalogue declares before its sampling arrives opens unavailable with its note and never runs; Resource Waits now opens ok");
        }
        {
            var host = new HangingHost(id);
            // One gate in the backend: were the connect holding it, the other connection could not have it.
            var gates = new LiveGates(2, 1, other => other == id || other == "other");
            // A 1 s connect bound: the sample's connect must still be waiting when the gate is checked, which a starved CI runner
            // can delay by a second.
            using var sampler = new SqlSampler(host, gates, Guid.NewGuid().ToString(), id, activity, LiveCatalog.Current.Limits, null, null, new ActivityReader(host, id)) { ConnectBudgetMs = 1000 };
            var probe = new LiveProbeState(overview, 2000);
            var opening = await sampler.OpenAsync([probe], [], CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(15));
            var sampling = sampler.SampleAsync([new LiveDue(probe, null, null, null, null, new Dictionary<int, LiveTrackArgs>(), probe.BudgetMs, 2000)], CancellationToken.None);
            // The sample's connect has begun once the host counts its second open (SampleAsync reaches it before it yields).
            SpinWait.SpinUntil(() => Volatile.Read(ref host.Opens) >= 2, 15_000);
            var busyWhileConnecting = gates.Busy;
            using (var lease = await gates.WaitAsync("other", 50, CancellationToken.None)) check(lease is not null && busyWhileConnecting == 0 && !sampling.IsCompleted,
                "a live connect holds no gate: while one server does not answer a login, a view on another connection still gets the backend's only gate");
            var batch = await sampling.WaitAsync(TimeSpan.FromSeconds(15));
            check(opening is { Spid: null, Probes: [{ State: "ok" }] } && batch is { Samples: [], Errors: [{ Code: "TIMEOUT", Number: null, Terminal: false }] } && host.Opens == 2 && gates.Busy == 0,
                "a connect that never finishes ends at its own bound: the opened frame still goes (state ok, session unknown) and the next sample is a TIMEOUT value, holding nothing");
        }
        {
            // The catalog's database will not open (4060), so the sampler reads why in the login's own database; the subscription
            // is cancelled during that read, which SqlClient reports as a SqlException of its own.
            var host = new ScriptedOpenHost(id);
            using var service = new LiveService(host);
            using var recorder = new LiveRecorder(7);
            var lookups = 0;
            host.Open = (connection, token) =>
            {
                if (connection.Database.Length > 0) throw ConnectionFailureChecks.Sql(4060);
                Interlocked.Increment(ref lookups);
                recorder.Context.Cancel(CancelReason.User);
                throw ConnectionFailureChecks.Sql(0, 0, 11, "server", "Operation cancelled by user.");
            };
            var task = service.SubscribeAsync(new LiveSubscribeArgs(Guid.NewGuid().ToString(), id, "ssis.catalog", [new LiveProbeArgs(LiveSql.CatalogProbe, 10_000)]), recorder.Context, HostChecks.Json);
            string ended;
            try { ended = (await task.WaitAsync(TimeSpan.FromSeconds(10))).Ended; }
            catch (Exception error) { ended = error.GetType().Name; }
            check(lookups == 1 && ended == "cancelled" && service.Gates.Busy == 0,
                "a subscription cancelled while an SSISDB source reads why its catalog's database will not open ends cancelled, however SqlClient words the cancel: " + ended);
        }
        {
            // The check that lets a cancelled statement's connection be kept or pooled: a connection that is not open (a connect that
            // failed or was cancelled) never passes it, and it neither opens one nor throws. The live checks (LiveDataChecks) prove
            // what it does on an open connection.
            using var unopened = new SqlConnection("Server=127.0.0.1,1;Integrated Security=true;Connect Timeout=1");
            var answers = await LiveConnections.AnswersAsync(unopened).WaitAsync(TimeSpan.FromSeconds(15));
            check(!answers && unopened.State == System.Data.ConnectionState.Closed,
                "a connection that is not open never passes the clean-connection check, which opens nothing");
        }
        {
            // A view that ends before any statement was sent leaves nothing dirty, so it never clears the pool the other views share:
            // neither while its connection opens, nor while it waits for a live gate.
            var host = new HangingHost(id);
            using var connecting = new SqlSampler(host, new LiveGates(2, 8, host.IsConnected), Guid.NewGuid().ToString(), id, activity, LiveCatalog.Current.Limits, null, null, new ActivityReader(host, id));
            var probe = new LiveProbeState(overview, 2000);
            await connecting.OpenAsync([new LiveProbeState(overview, 2000) { Paused = true }], [], CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(15));
            using var ending = new CancellationTokenSource();
            var sampling = connecting.SampleAsync([new LiveDue(probe, null, null, null, null, new Dictionary<int, LiveTrackArgs>(), probe.BudgetMs, 2000)], ending.Token);
            SpinWait.SpinUntil(() => Volatile.Read(ref host.Opens) >= 1, 15_000);
            ending.Cancel();
            string connectEnd;
            try { await sampling.WaitAsync(TimeSpan.FromSeconds(15)); connectEnd = "sampled"; }
            catch (OperationCanceledException) { connectEnd = "cancelled"; }

            var scripted = new ScriptedOpenHost(id);
            var connected = false;
            scripted.Open = (_, _) => { connected = true; return Task.CompletedTask; };
            // One gate in the backend, held here: the scripted connect returns at once without opening anything (no server is
            // reached), and the sample then waits for the gate, which nothing releases: a sample that has connected and not
            // completed is waiting for it. Keeping an open connection after such a cancel would need a server, so it is not
            // checked here.
            var gates = new LiveGates(2, 1, scripted.IsConnected);
            using var held = await gates.WaitAsync(id, 1000, CancellationToken.None);
            using var waiting = new SqlSampler(scripted, gates, Guid.NewGuid().ToString(), id, activity, LiveCatalog.Current.Limits, null, null, new ActivityReader(scripted, id));
            await waiting.OpenAsync([new LiveProbeState(overview, 2000) { Paused = true }], [], CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(15));
            using var closing = new CancellationTokenSource();
            var waited = waiting.SampleAsync([new LiveDue(probe, null, null, null, null, new Dictionary<int, LiveTrackArgs>(), 10_000, 2000)], closing.Token);
            var stillWaiting = connected && !waited.IsCompleted;
            closing.Cancel();
            string gateEnd;
            try { await waited.WaitAsync(TimeSpan.FromSeconds(15)); gateEnd = "sampled"; }
            catch (OperationCanceledException) { gateEnd = "cancelled"; }
            check(connectEnd == "cancelled" && connecting.PoolClears == 0 && held is not null && stillWaiting && gateEnd == "cancelled" && waiting.PoolClears == 0 && gates.Busy == 1,
                "a view that ends while its connection opens, or while it waits for a live gate, sends nothing and clears no pool: " + connectEnd + " " + connecting.PoolClears + ", " + gateEnd + " " + waiting.PoolClears);
        }
        {
            // An SSISDB source whose catalog's database will not open (4060) reads why on another connection; a view that ends while
            // that lookup opens has sent it nothing, so the lookup clears no pool. The one clear counted is the failed open's own.
            var host = new ScriptedOpenHost(id);
            using var ending = new CancellationTokenSource();
            var lookups = 0;
            host.Open = (connection, token) =>
            {
                if (connection.Database.Length > 0) throw ConnectionFailureChecks.Sql(4060);
                Interlocked.Increment(ref lookups);
                ending.Cancel();
                throw ConnectionFailureChecks.Sql(0, 0, 11, "server", "Operation cancelled by user.");
            };
            var catalogSource = LiveCatalog.Current.Sources["ssis.catalog"];
            var catalogProbe = new LiveProbeState(LiveCatalog.Current.Probes[LiveSql.CatalogProbe], 10_000);
            using var sampler = new SqlSampler(host, new LiveGates(2, 8, host.IsConnected), Guid.NewGuid().ToString(), id, catalogSource, LiveCatalog.Current.Limits, null);
            await sampler.OpenAsync([new LiveProbeState(LiveCatalog.Current.Probes[LiveSql.CatalogProbe], 10_000) { Paused = true }], [], CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(15));
            string ended;
            try { await sampler.SampleAsync([new LiveDue(catalogProbe, null, null, null, null, new Dictionary<int, LiveTrackArgs>(), catalogProbe.BudgetMs, 10_000)], ending.Token).WaitAsync(TimeSpan.FromSeconds(15)); ended = "sampled"; }
            catch (OperationCanceledException) { ended = "cancelled"; }
            check(lookups == 1 && ended == "cancelled" && sampler.PoolClears == 1,
                "an SSISDB view that ends while it looks up why its catalog's database will not open clears no pool for the lookup, which sent nothing: " + ended + " " + sampler.PoolClears);
        }
        {
            // SqlSampler.Recompute end-to-end: recomputing a subset of tables while alsoResort is true skips the recomputed table
            // in Resort and still re-sorts the remaining stored table; beginTick: false keeps existing tick state; BUDGET on either
            // Recompute or SampleAsync invokes OnTableBudget; a null Recompute (e.g. after Reset) reports Unrecomputed for fallback reread.
            var host = new ScriptedOpenHost(id) { Open = (_, _) => Task.CompletedTask };
            var historySource = LiveCatalog.Current.Sources["agent.history"];
            var historySpec = LiveCatalog.Current.Probes["agent.history.list"];
            var probe = new LiveProbeState(historySpec, 15_000);
            var reader = new StubRecomputeReader(historySpec);
            using var sampler = new SqlSampler(host, new LiveGates(2, 8, host.IsConnected), Guid.NewGuid().ToString(), id, historySource, LiveCatalog.Current.Limits, null, null, reader);
            await sampler.OpenAsync([new LiveProbeState(historySpec, 15_000) { Paused = true }], [], CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(15));
            var initial = await sampler.SampleAsync([new LiveDue(probe, null, null, null, null, new Dictionary<int, LiveTrackArgs>(), probe.BudgetMs, 15_000)], CancellationToken.None);
            var sorted = new LiveDue(probe, null, null, null, [new LiveSortArgs("runJob", true, 0)], new Dictionary<int, LiveTrackArgs>(), probe.BudgetMs, 15_000);
            var combined = sampler.Recompute([(sorted, true)], beginTick: false);
            host.Store.ShareWithLive(0);
            var budgeted = sampler.Recompute([(sorted, false)]);
            var sampleBudgeted = await sampler.SampleAsync([new LiveDue(probe, null, null, null, null, new Dictionary<int, LiveTrackArgs>(), probe.BudgetMs, 15_000)], CancellationToken.None);
            host.Store.ShareWithLive(0.25);
            // ReleaseConnection() returns any held pooled connection without calling Idle() on the reader (keeping active caches intact).
            sampler.ReleaseConnection();
            var idlesAfterRelease = reader.Idles;
            var stillCached = sampler.Recompute([(sorted, false)]);
            // Idle() notifies the reader to release cached memory so a subsequent Recompute reports Unrecomputed for fallback reread.
            sampler.Idle();
            var idlesAfterIdle = reader.Idles;
            var missed = sampler.Recompute([(sorted, false)]);
            check(initial.Samples is [{ Tables: [{ Table: 0 }, { Table: 1 }] }]
                && combined.Errors.Count == 0 && combined.Samples is [{ Resorted: true, Tables: var combinedTables }]
                && combinedTables is { Count: 2 } && combinedTables.Select(table => table.Table).Order().SequenceEqual([0, 1])
                && budgeted.Samples.Count == 0 && budgeted.Errors is [{ Code: "BUDGET", Tables: [1] }]
                && sampleBudgeted.Errors is [{ Code: "BUDGET", Tables: [0, 1] }]
                && reader.BudgetTables.SequenceEqual([1, 0, 1])
                && idlesAfterRelease == 0 && stillCached.Unrecomputed is null && idlesAfterIdle == 1
                && missed.Unrecomputed is [var missedId] && missedId == historySpec.Id,
                "SqlSampler.Recompute folds in alsoResort without duplicating recomputed tables, supports beginTick: false, notifies OnTableBudget on BUDGET for both Recompute and SampleAsync, preserves cache on ReleaseConnection, and notifies Idle() to release cache on pause/idle");
        }
        {
            // H11/H15/M2: LiveService.Update routes view/filter patches to Recompute when CanRecomputeProbe is true
            // and sort patches to Recompute when CanRecomputeSort is true — even while the view is paused — without calling SampleAsync.
            var host = new ScriptedOpenHost(id);
            var sampler = new RecomputeRouteSampler();
            using var live = new LiveService(host, LiveCatalog.Current) { TestSampler = _ => sampler };
            using var recorder = new LiveRecorder(1);
            var subId = Guid.NewGuid().ToString();
            var listProbe = Varia.Backend.Agent.AgentJobsReader.ListProbe;
            var task = live.SubscribeAsync(new LiveSubscribeArgs(subId, id, "agent.jobs", [new LiveProbeArgs(listProbe, 5_000)]), recorder.Context, HostChecks.Json);
            await sampler.FirstSample.Task.WaitAsync(TimeSpan.FromSeconds(10));
            live.Update(new LiveUpdateArgs(subId, "agent.jobs", Paused: true), HostChecks.Json);
            var samplesBefore = sampler.Samples;
            live.Update(new LiveUpdateArgs(subId, "agent.jobs", Probes: [new LiveProbeArgs(listProbe, View: "failed", Filter: new("nightly"), Sort: [new LiveSortArgs("name", true)])]), HostChecks.Json);
            await sampler.FirstRecompute.Task.WaitAsync(TimeSpan.FromSeconds(10));
            check(sampler.Recomputes >= 1 && sampler.Samples == samplesBefore && sampler.Resorts == 0,
                $"H11/H15/M2: LiveService.Update routes view/filter/sort patches through Recompute while paused with zero SampleAsync or Resort calls (recomputes={sampler.Recomputes}, samples={sampler.Samples - samplesBefore}, resorts={sampler.Resorts})");
            live.CancelAll();
            await task;
        }
        {
            // A read under way when an update came, and its rows sorted again since, do not answer it: Answers stays below the
            // Rereads the update returned, until rows that do answer it are written, from memory or by a new read.
            var host = new ScriptedOpenHost(id);
            using var gate = new SemaphoreSlim(0);
            var sampler = new RecomputeRouteSampler { Gate = gate, InMemory = false };
            using var live = new LiveService(host, LiveCatalog.Current) { TestSampler = _ => sampler };
            using var recorder = new LiveRecorder(1);
            var subId = Guid.NewGuid().ToString();
            var listProbe = Varia.Backend.Agent.AgentJobsReader.ListProbe;
            var task = live.SubscribeAsync(new LiveSubscribeArgs(subId, id, "agent.jobs", [new LiveProbeArgs(listProbe, 5_000)]), recorder.Context, HostChecks.Json);
            int? Patch(LiveProbeArgs? probe, bool? paused = null) => live.Update(new LiveUpdateArgs(subId, "agent.jobs", Paused: paused, Probes: probe is null ? null : [probe]), HostChecks.Json).Probes[0].Rereads;
            async Task<(int? Answers, bool? Resorted)> Tick(int at) => await recorder.WaitAsync(r => r.Ticks.Count > at) ? (recorder.Ticks[at].Samples[0].Answers, recorder.Ticks[at].Samples[0].Resorted) : (-1, null);
            await sampler.FirstSample.Task.WaitAsync(TimeSpan.FromSeconds(10));
            var asked = Patch(new(listProbe, View: "failed"), paused: true);
            gate.Release();
            var late = await Tick(0);
            var sorted = Patch(new(listProbe, Sort: [new LiveSortArgs("name", true)]));
            var again = await Tick(1);
            sampler.InMemory = true;
            var held = Patch(new(listProbe, View: "disabled"));
            var rebuilt = await Tick(2);
            sampler.InMemory = false;
            var next = Patch(new(listProbe, View: "failed"));
            gate.Release();
            Patch(null, paused: false);
            var read = await Tick(3);
            check((asked, sorted, held, next) == (1, null, null, 2) && late == (null, null) && again == (null, true) && rebuilt == (1, true) && read == (2, null),
                $"a sample says which updates its rows answer, so a read already under way and a re-sort never pass for the answer (rereads {asked}, {sorted}, {held}, {next}; answers {late}, {again}, {rebuilt}, {read})");
            live.CancelAll();
            await task;
        }
    }

    private sealed class RecomputeRouteSampler : ILiveSampler
    {
        /// <summary>What each sample waits for before it ends; none by default.</summary>
        public SemaphoreSlim? Gate { get; init; }
        /// <summary>Whether a new view, filter or sort is answered from the rows held.</summary>
        public volatile bool InMemory = true;
        private static readonly IReadOnlyList<LiveSnapshotSample> Tables = [new(0, new(1, 0, 1, 1, "rows", [], 0, 0, 0, 0, 0, "complete", null, false), 1)];
        public int Samples;
        public int Recomputes;
        public int Resorts;
        public TaskCompletionSource FirstSample { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource FirstRecompute { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public int? PeriodMs => null;
        public bool Ended => false;
        public Task<LiveOpening> OpenAsync(IReadOnlyList<LiveProbeState> probes, IReadOnlyList<LiveCursor> resume, CancellationToken token) =>
            Task.FromResult(new LiveOpening(probes.Select(probe => new LiveOpenedProbe(probe.Spec.Id, probe.IntervalMs, probe.Spec.IntervalMs.Min, probe.Spec.IntervalMs.Max, probe.Paused ? "paused" : "fresh")).ToList()));
        public async Task<LiveSampleBatch> SampleAsync(IReadOnlyList<LiveDue> due, CancellationToken token)
        {
            Interlocked.Increment(ref Samples);
            FirstSample.TrySetResult();
            if (Gate is not null) await Gate.WaitAsync(token);
            return new LiveSampleBatch(due.Select(item => new LiveSample(item.Probe.Spec.Id, 1, item.Probe.EffectiveIntervalMs, Tables: Tables)).ToList(), []);
        }
        public LiveSampleBatch Resort(IReadOnlyList<LiveDue> due)
        {
            Interlocked.Increment(ref Resorts);
            return new LiveSampleBatch(due.Select(item => new LiveSample(item.Probe.Spec.Id, 0, item.EffectiveIntervalMs, Tables: Tables, Resorted: true)).ToList(), []);
        }
        public bool CanRecomputeProbe(string probe) => InMemory && probe == Varia.Backend.Agent.AgentJobsReader.ListProbe;
        public bool CanRecomputeSort(string probe) => InMemory && probe == Varia.Backend.Agent.AgentJobsReader.ListProbe;
        public LiveSampleBatch Recompute(IReadOnlyList<(LiveDue Due, bool Resort)> due, bool beginTick = true)
        {
            Interlocked.Increment(ref Recomputes);
            FirstRecompute.TrySetResult();
            return new LiveSampleBatch(due.Select(item => new LiveSample(item.Due.Probe.Spec.Id, 0, item.Due.Probe.EffectiveIntervalMs, Tables: Tables, Resorted: true)).ToList(), []);
        }
        public void Apply(object args) { }
        public uint[] Keep() => [];
        public void Release() { }
        public void Dispose() { }
    }

    private sealed class StubRecomputeReader(LiveProbeJson spec) : ILiveSqlReader
    {
        private bool hasCache = true;
        public int Idles { get; private set; }
        public List<int> BudgetTables { get; } = [];
        public Task<(int Spid, bool ServerState)> SessionAsync(SqlConnection connection, string prologue, string permission, CancellationToken token) => Task.FromResult((42, true));
        public (string Reason, string Note)? Unavailable(LiveProbeJson probe, ServerProfile profile) => null;
        private LiveRow Row(int table, string key) => new([.. spec.Tables[table].Columns.Select(column => column.DataType == "nvarchar" ? LiveCell.Of(key) : LiveCell.Null)]);
        public Task<LiveReaderSample> ReadAsync(SqlConnection connection, string prologue, LiveDue due, Func<string, string, string>? testText, CancellationToken token) =>
            Task.FromResult(new LiveReaderSample(null, [new LiveReaderTable(0, [Row(0, "a"), Row(0, "b")], 0), new LiveReaderTable(1, [Row(1, "s1")], 0)], []));
        public LiveReaderSample? Recompute(LiveDue due) => hasCache ? new(null, [new LiveReaderTable(1, [Row(1, "s2")], 0)], []) : null;
        public void OnTableBudget(string probe, IReadOnlyCollection<int> tables) => BudgetTables.AddRange(tables);
        public void Apply(object args) { }
        public void Reset() => hasCache = false;
        public void Idle() { Idles++; hasCache = false; }
    }

    /// <summary>The activity source through SqlService, with no SQL Server: refused as values before any connection.</summary>
    private static async Task ServiceChecks(Action<bool, string> check)
    {
        using var service = new SqlService(new ResultStore(1L << 20, 1L << 19));
        async Task<string?> Code(object args)
        {
            using var context = new RequestContext(1, "live.subscribe", RequestLane.Live, 0, Credit, sendCreditedEvent: (_, _) => 10);
            try { await service.DispatchAsync("live.subscribe", JsonSerializer.SerializeToElement(args, HostChecks.Json), HostChecks.Json, context); return null; }
            catch (RequestException error) { return error.Code; }
        }
        object Subscribe(object? args = null) => new
        {
            subscriptionId = Guid.NewGuid().ToString(), connectionId = Guid.NewGuid().ToString(), source = "activity",
            probes = new[] { new { probe = ActivityReader.OverviewProbe, intervalMs = 2000 } }, args
        };
        var plain = await Code(Subscribe());
        var withArgs = await Code(Subscribe(new { rows = 1 }));
        var focus = await Code(Subscribe(new { focusSession = 51, filters = new[] { new { table = "sessions", view = "blocked" } } }));
        var badView = await Code(Subscribe(new { filters = new[] { new { table = "sessions", view = "sleeping" } } }));
        var unknown = await Code(Subscribe(new { filters = new[] { new { table = "sessions", columns = new[] { "login" } } } }));
        var empty = await Code(Subscribe(new { }));
        check(plain == "NOT_CONNECTED" && withArgs == "INVALID_PARAMS" && focus == "NOT_CONNECTED" && badView == "INVALID_PARAMS" && unknown == "INVALID_PARAMS" && empty == "INVALID_PARAMS" && service.Live.Count == 0,
            "a production backend (no test hooks) accepts the activity source and its own args (a filter per table, the focus session), which need a connected id (NOT_CONNECTED), and refuses args it does not take, an invalid filter, an unknown member and empty args");
    }
}
