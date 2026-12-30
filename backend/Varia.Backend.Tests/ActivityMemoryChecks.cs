using System.Collections;
using System.Data;
using System.Data.Common;
using System.Globalization;
using System.Text;
using System.Text.Json;
using Microsoft.Data.SqlClient;
using Varia.Backend.Activity;
using Varia.Backend.Explorer;
using Varia.Backend.Live;
using Varia.Backend.Protocol;
using Varia.Backend.Results;

namespace Varia.Backend.Tests;

/// <summary>Offline (and live) checks for QOL-16: the 5th Activity Monitor probe (<c>activity.memory</c>: TempDB file
/// space, active TempDB sessions, top 30 memory clerks), direct plan peek (<c>activity.sessionPlan</c>: live &amp; cached
/// with <c>dm_exec_text_query_plan</c> fallback, SPID-reuse protection, single-pass UTF-8 cap, SQL 2016 RTM error 208
/// mapping), and manual one-shot buffer pool snapshot (<c>activity.bufferPoolSnapshot</c>, <c>OPTION (MAXDOP 1)</c>,
/// pool-wide totals).</summary>
internal static class ActivityMemoryChecks
{
    private static readonly ActivityCatalog Catalog = ActivityCatalog.Current;
    private static readonly LiveCatalog LiveCat = LiveCatalog.Current;

    public static async Task RunAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        CatalogAndSqlInvariants(check);
        MemoryProbeRowsAndReader(check);
        await SessionPlanOfflineAsync(check).ConfigureAwait(false);
        await BufferPoolOfflineAsync(check).ConfigureAwait(false);
        ServiceWiring(check, json);
    }

    private static void CatalogAndSqlInvariants(Action<bool, string> check)
    {
        check(Catalog.Limit("probesPerMonitor") == 5 && Catalog.Limit("monitorsPerConnection") == 1
            && Catalog.Probes.ContainsKey("activity.memory") && Catalog.LiveProbes.Contains("activity.memory")
            && Catalog.Probes["activity.memory"] is { Kind: "snapshot", Hidden: "pause", FilterMode: "memory" } mem
            && mem.Tables.SequenceEqual(["tempdbSpace", "tempdbSessions", "memoryClerks"])
            && Catalog.Table("tempdbSpace").RowCap == 256 && Catalog.Table("tempdbSessions").RowCap == 200 && Catalog.Table("memoryClerks").RowCap == 30,
            "activity.memory is the 5th probe of the single activity live source, pauses while hidden, and caps its three tables at 256 / 200 / 30");

        var render = new ActivityRender(17, "box", TotalSpills: true, ServerState: true);
        var memoryStatements = ActivitySql.Statements("activity.memory", render);
        var tempdbFiles = memoryStatements.Single(s => s.Id == "tempdbFiles");
        var tempdbSessions = memoryStatements.Single(s => s.Id == "tempdbSessions");
        var memoryClerks = memoryStatements.Single(s => s.Id == "memoryClerks");

        check(memoryStatements.Count == 3 && memoryStatements.All(s => s.Id != "clock")
            && tempdbFiles.Text.Contains("FROM tempdb.sys.dm_db_file_space_usage", StringComparison.Ordinal)
            && tempdbSessions.Text.Contains("FROM tempdb.sys.dm_db_session_space_usage", StringComparison.Ordinal)
            && tempdbSessions.Text.Contains("FROM tempdb.sys.dm_db_task_space_usage", StringComparison.Ordinal)
            && !tempdbSessions.Text.Contains("OR ss.user_objects_alloc_page_count > 0", StringComparison.OrdinalIgnoreCase)
            && !tempdbSessions.Text.Contains("OR ss.internal_objects_alloc_page_count > 0", StringComparison.OrdinalIgnoreCase)
            && !tempdbFiles.Text.Contains("FROM sys.dm_db_file_space_usage", StringComparison.OrdinalIgnoreCase)
            && !tempdbSessions.Text.Contains("FROM sys.dm_db_session_space_usage", StringComparison.OrdinalIgnoreCase)
            && !tempdbSessions.Text.Contains("FROM sys.dm_db_task_space_usage", StringComparison.OrdinalIgnoreCase)
            && memoryClerks.Text.Contains("FROM sys.dm_os_memory_clerks", StringComparison.Ordinal)
            && memoryClerks.Text.Contains("COUNT(DISTINCT c.memory_node_id) AS node_count", StringComparison.Ordinal)
            && memoryClerks.Text.Contains("WHERE c.memory_node_id <> 64", StringComparison.Ordinal)
            && !memoryClerks.Text.Contains("COUNT(*) AS node_count", StringComparison.Ordinal),
            "activity.memory drops unused clock, queries tempdb.sys.dm_db_* with net-only session filtering, and counts distinct non-DAC memory nodes per clerk");

        check(!Catalog.Probes.ContainsKey("activity.bufferPoolSnapshot") && !LiveCat.Probes.ContainsKey("activity.bufferPoolSnapshot")
            && ActivitySql.BufferPoolSnapshot.Text.Contains("sys.dm_os_buffer_descriptors", StringComparison.Ordinal)
            && ActivitySql.BufferPoolSnapshot.Text.Contains("SUM(COUNT_BIG(*)) OVER () AS pool_total_pages", StringComparison.Ordinal)
            && ActivitySql.BufferPoolSnapshot.Text.Contains("pool_dirty_pages", StringComparison.Ordinal)
            && ActivitySql.BufferPoolSnapshot.Text.Contains("pool_free_bytes", StringComparison.Ordinal)
            && ActivitySql.BufferPoolSnapshot.Text.EndsWith("OPTION (MAXDOP 1);", StringComparison.Ordinal)
            && ActivitySql.Lint(ActivitySql.BufferPoolSnapshot, render).Count == 0,
            "sys.dm_os_buffer_descriptors lives strictly in the manual one-shot activity.bufferPoolSnapshot RPC with OPTION (MAXDOP 1) and pool-wide window totals");

        // Negative lint checks: dm_os_buffer_descriptors on any live probe, missing MAXDOP 1, tempdb outside tempdbStatements, or Azure SQL DB.
        var badLiveBufferPool = memoryClerks with { Text = memoryClerks.Text.Replace("sys.dm_os_memory_clerks", "sys.dm_os_buffer_descriptors", StringComparison.Ordinal) };
        var badNoMaxdop = ActivitySql.BufferPoolSnapshot with { Text = ActivitySql.BufferPoolSnapshot.Text.Replace("\nOPTION (MAXDOP 1);", ";", StringComparison.Ordinal) };
        var badTempdb = ActivitySql.Statements("activity.resources", render).Single(s => s.Id == "files") with { Text = tempdbFiles.Text };
        var azureRender = new ActivityRender(17, "azureSqlDatabase");
        check(ActivitySql.Lint(badLiveBufferPool, render).Any(p => p.Contains("dm_os_buffer_descriptors", StringComparison.Ordinal))
            && ActivitySql.Lint(badNoMaxdop, render).Any(p => p.Contains("OPTION (MAXDOP 1)", StringComparison.Ordinal))
            && ActivitySql.Lint(badTempdb, render).Any(p => p.Contains("tempdb", StringComparison.Ordinal))
            && ActivitySql.Lint(tempdbFiles, azureRender).Any(p => p.Contains("Azure", StringComparison.Ordinal))
            && ActivitySql.Lint(ActivitySql.BufferPoolSnapshot, azureRender).Any(p => p.Contains("Azure", StringComparison.Ordinal))
            && ActivitySql.BandOf(17, 5, 17) is null,
            "ActivitySql.Lint rejects dm_os_buffer_descriptors on live probes, missing OPTION (MAXDOP 1), stray tempdb references, and Azure SQL DB (EngineEdition 5)");

        // Plan peek SQL binds (session_id, request_id, connection_id) + login_time + start_time, supports MARS
        // parent_connection_id and NULL r.connection_id via LEFT JOIN, projects plan_xml once as the final column for
        // sequential C# streaming (no folded CROSS APPLY + DATALENGTH double-CONVERT), and passes lint.
        var planStatements = ActivitySql.Statements(ActivityPlanSql.Method, render);
        check(planStatements.Count == 4
            && planStatements.All(s => ActivitySql.Lint(s, render).Count == 0)
            && planStatements.All(s => s.Text.Contains("LEFT JOIN sys.dm_exec_connections AS c", StringComparison.Ordinal)
                && s.Text.Contains("c.parent_connection_id = @sql_connection_id", StringComparison.Ordinal))
            && ActivityPlanSql.Live.Text.Contains("sys.dm_exec_query_statistics_xml", StringComparison.Ordinal)
            && ActivityPlanSql.Cached.Text.Contains("sys.dm_exec_query_plan", StringComparison.Ordinal)
            && ActivityPlanSql.CachedText.Text.Contains("sys.dm_exec_text_query_plan", StringComparison.Ordinal)
            && new[] { ActivityPlanSql.Live, ActivityPlanSql.Cached }.All(s =>
                s.Text.Split("CONVERT(nvarchar(max),").Length == 2
                && !s.Text.Contains("CROSS APPLY", StringComparison.OrdinalIgnoreCase)
                && !s.Text.Contains("DATALENGTH", StringComparison.OrdinalIgnoreCase))
            && new[] { ActivityPlanSql.Live, ActivityPlanSql.Cached, ActivityPlanSql.CachedText }.All(s =>
                s.Columns[^1] == "plan_xml"
                && !s.Text.Contains("@max_utf16_bytes", StringComparison.Ordinal)
                && s.Text.Contains("@session_id", StringComparison.Ordinal)
                && s.Text.Contains("@sql_request_id", StringComparison.Ordinal)
                && s.Text.Contains("@sql_connection_id", StringComparison.Ordinal)
                && s.Text.Contains("@login_time", StringComparison.Ordinal)
                && s.Text.Contains("@start_time", StringComparison.Ordinal)),
            "activity.sessionPlan statements bind (session_id, request_id, connection_id, login_time, start_time), serialize XML once as the final plan_xml column for sequential streaming, and pass lint");
    }

    private static void MemoryProbeRowsAndReader(Action<bool, string> check)
    {
        var probe = new ActivityMemoryProbe(Catalog);
        var render = new ActivityRender(17, "box", TotalSpills: true, ServerState: true);
        ActivityStatement Stmt(string id) => ActivitySql.Statements("activity.memory", render).Single(s => s.Id == id);
        ActivityResult MakeResult(ActivityStatement stmt, params Dictionary<string, object?>[] rows) =>
            new(stmt.Columns, [.. rows.Select(row => stmt.Columns.Select(col => row.GetValueOrDefault(col)).ToArray())]);

        var results = new Dictionary<string, ActivityResult>(StringComparer.Ordinal)
        {
            ["tempdbFiles"] = MakeResult(Stmt("tempdbFiles"),
                new Dictionary<string, object?>
                {
                    ["file_id"] = 1, ["file_name"] = "tempdev", ["total_page_count"] = 1280L, ["allocated_extent_page_count"] = 640L,
                    ["unallocated_extent_page_count"] = 640L, ["user_object_reserved_page_count"] = 256L,
                    ["internal_object_reserved_page_count"] = 128L, ["version_store_reserved_page_count"] = 256L
                },
                new Dictionary<string, object?>
                {
                    ["file_id"] = 3, ["file_name"] = null, ["total_page_count"] = 256L, ["allocated_extent_page_count"] = 64L,
                    ["unallocated_extent_page_count"] = 192L, ["user_object_reserved_page_count"] = 0L,
                    ["internal_object_reserved_page_count"] = 64L, ["version_store_reserved_page_count"] = 0L
                }),
            ["tempdbSessions"] = MakeResult(Stmt("tempdbSessions"),
                new Dictionary<string, object?>
                {
                    ["session_id"] = 58, ["login_name"] = "etl_user", ["database_name"] = "Warehouse", ["status"] = "running",
                    ["host_name"] = "ETL-01", ["program_name"] = "BatchLoader",
                    ["user_objects_alloc_page_count"] = 300L, ["user_objects_dealloc_page_count"] = 44L,
                    ["internal_objects_alloc_page_count"] = 100L, ["internal_objects_dealloc_page_count"] = 100L,
                    ["task_user_alloc"] = 0L, ["task_user_dealloc"] = 0L,
                    ["task_internal_alloc"] = 128L, ["task_internal_dealloc"] = 0L
                },
                // Session that allocated and freed a #temp table (net 0) must not be emitted.
                new Dictionary<string, object?>
                {
                    ["session_id"] = 59, ["login_name"] = "pooled_user", ["database_name"] = "SalesDb", ["status"] = "sleeping",
                    ["host_name"] = "APP-02", ["program_name"] = "PoolWorker",
                    ["user_objects_alloc_page_count"] = 64L, ["user_objects_dealloc_page_count"] = 64L,
                    ["internal_objects_alloc_page_count"] = 32L, ["internal_objects_dealloc_page_count"] = 32L,
                    ["task_user_alloc"] = 0L, ["task_user_dealloc"] = 0L,
                    ["task_internal_alloc"] = 0L, ["task_internal_dealloc"] = 0L
                }),
            ["memoryClerks"] = MakeResult(Stmt("memoryClerks"),
                new Dictionary<string, object?>
                {
                    ["clerk_type"] = "MEMORYCLERK_SQLBUFFERPOOL", ["pages_kb"] = 307_200L, ["vm_reserved_kb"] = 1_048_576L,
                    ["vm_committed_kb"] = 409_600L, ["awe_kb"] = 0L, ["shared_committed_kb"] = 0L, ["node_count"] = 2
                },
                new Dictionary<string, object?>
                {
                    ["clerk_type"] = "CACHESTORE_SQLCP", ["pages_kb"] = 102_400L, ["vm_reserved_kb"] = 0L,
                    ["vm_committed_kb"] = 0L, ["awe_kb"] = 0L, ["shared_committed_kb"] = 0L, ["node_count"] = 1
                })
        };

        var built = probe.Build(results);
        string? SpaceCell(int row, string col) => probe.SpaceWriter.Reader(built.TempdbSpace![row])(col);
        string? SessCell(int row, string col) => probe.SessionsWriter.Reader(built.TempdbSessions![row])(col);
        string? ClerkCell(int row, string col) => probe.ClerksWriter.Reader(built.MemoryClerks![row])(col);

        check(built.TempdbSpace is { Count: 2 } && SpaceCell(0, "fileName") == "tempdev" && SpaceCell(0, "totalMb") == "10.00"
            && SpaceCell(0, "allocatedMb") == "5.00" && SpaceCell(0, "userObjectsMb") == "2.00" && SpaceCell(0, "internalObjectsMb") == "1.00"
            && SpaceCell(0, "versionStoreMb") == "2.00" && SpaceCell(0, "freeMb") == "5.00" && SpaceCell(0, "usedPercent") == "50.0"
            && SpaceCell(1, "fileName") == "file 3",
            "tempdbSpace converts 8 KiB pages to MB, computes allocated %, and falls back to 'file N' when VIEW ANY DEFINITION hides file_name");

        check(built.TempdbSessions is { Count: 1 } && SessCell(0, "sessionId") == "58" && SessCell(0, "userObjectsMb") == "2.00"
            && SessCell(0, "internalObjectsMb") == "1.00" && SessCell(0, "netMb") == "3.00",
            "tempdbSessions sums net session + task user and internal object pages into MB and excludes net-zero freed #temp sessions");

        check(built.MemoryClerks is { Count: 2 } && built.BufferPoolMb == 300L
            && ClerkCell(0, "type") == "MEMORYCLERK_SQLBUFFERPOOL" && ClerkCell(0, "pagesMb") == "300.00" && ClerkCell(0, "sharePercent") == "75.0" && ClerkCell(0, "nodes") == "2"
            && ClerkCell(1, "type") == "CACHESTORE_SQLCP" && ClerkCell(1, "pagesMb") == "100.00" && ClerkCell(1, "sharePercent") == "25.0" && ClerkCell(1, "nodes") == "1",
            "memoryClerks converts pages_kb to MB, computes share, reports distinct node count, and extracts BufferPoolMb from MEMORYCLERK_SQLBUFFERPOOL");

        // Two clerk rows of the same type on the same memory_node_id (plus a DAC node 64 row) aggregate to node_count == 1.
        var rawClerks = new (string Type, int MemoryNodeId, long PagesKb)[]
        {
            ("USERSTORE_TOKENPERM", 0, 512),
            ("USERSTORE_TOKENPERM", 0, 1536),
            ("USERSTORE_TOKENPERM", 64, 64)
        };
        var groupedClerks = rawClerks
            .Where(r => r.MemoryNodeId != 64)
            .GroupBy(r => r.Type)
            .Select(g => new Dictionary<string, object?>
            {
                ["clerk_type"] = g.Key,
                ["pages_kb"] = g.Sum(x => x.PagesKb),
                ["vm_reserved_kb"] = 0L, ["vm_committed_kb"] = 0L, ["awe_kb"] = 0L, ["shared_committed_kb"] = 0L,
                ["node_count"] = g.Select(x => x.MemoryNodeId).Distinct().Count()
            }).ToArray();
        var singleNodeSample = probe.Build(new Dictionary<string, ActivityResult>(StringComparer.Ordinal)
        {
            ["memoryClerks"] = MakeResult(Stmt("memoryClerks"), groupedClerks)
        });
        check(singleNodeSample.MemoryClerks is { Count: 1 }
            && probe.ClerksWriter.Reader(singleNodeSample.MemoryClerks[0])("type") == "USERSTORE_TOKENPERM"
            && probe.ClerksWriter.Reader(singleNodeSample.MemoryClerks[0])("pagesMb") == "2.00"
            && probe.ClerksWriter.Reader(singleNodeSample.MemoryClerks[0])("nodes") == "1",
            "two clerk rows of the same type on the same memory_node_id (excluding DAC node 64) report node_count == 1");

        // Verify ActivityReader runs activity.memory end-to-end with @rowCap = cap + 1, emits bufferPoolMb status, and supports in-memory recompute.
        var seenCaps = new Dictionary<string, int>(StringComparer.Ordinal);
        var host = new FakeLiveHost();
        var reader = new ActivityReader(host, Guid.NewGuid().ToString(), catalog: Catalog)
        {
            TestRun = (statement, parameters) =>
            {
                if (statement.Id == "capabilities")
                    return Task.FromResult(new ActivityResult(statement.Columns, [[99, 1, 1, 1, 1]]));
                if (parameters.TryGetValue("@rowCap", out var cap)) seenCaps[statement.Id] = Convert.ToInt32(cap);
                return Task.FromResult(results[statement.Id]);
            }
        };
        var liveSpec = LiveCat.Probes["activity.memory"];
        var azureProfile = new ServerProfile(12, null, 5, null, false, true, true, 17);
        var boxProfile = new ServerProfile(17, null, 3, null, false, true, true, 17);
        check(reader.Unavailable(liveSpec, azureProfile) is { Reason: "NOT_SUPPORTED" }
            && reader.Unavailable(liveSpec, boxProfile) is null,
            "ActivityReader accepts activity.memory on SQL Server 2016+ and gates it off as NOT_SUPPORTED on Azure SQL DB (EngineEdition 5)");

        reader.SessionAsync(null!, "", "VIEW SERVER PERFORMANCE STATE", CancellationToken.None).GetAwaiter().GetResult();
        var probeState = new LiveProbeState(liveSpec, 5_000);
        var due = new LiveDue(probeState, Gap: "baseline", Skipped: 0, ElapsedMs: null, Sort: null, Tracks: new Dictionary<int, LiveTrackArgs>(), TakenAt: 10_000);
        var sample = reader.ReadAsync(null!, "", due, null, CancellationToken.None).GetAwaiter().GetResult();
        check(sample.Tables.Count == 3 && sample.Errors.Count == 0
            && sample.Status is [{ Id: "bufferPoolMb", Value: 300L }]
            && seenCaps.Count == 3 && seenCaps["tempdbFiles"] == 257 && seenCaps["tempdbSessions"] == 201 && seenCaps["memoryClerks"] == 31
            && reader.CanRecomputeProbe("activity.memory"),
            "ActivityReader runs activity.memory (3 statements, no clock) with cap+1 parameters (257/201/31), emits bufferPoolMb status and 3 snapshot tables, and caches for in-memory recompute");

        var plan = reader.ApplyArgs(new ActivityLiveArgs(Filters: [new ActivityFilterDto("memoryClerks", Text: "BUFFER")]));
        var recomputed = reader.Recompute(due);
        var clerkTable = recomputed?.Tables.Single(t => t.Table == 2);
        var matchingClerks = clerkTable?.Rows.Count(row => clerkTable.View?.Invoke(row) ?? true);
        check(plan.Recomputes.Contains("activity.memory") && (plan.Rereads is null || !plan.Rereads.Contains("activity.memory")) && matchingClerks == 1,
            "activity.memory text filter recomputes in memory without re-running SQL");
    }

    private static async Task SessionPlanOfflineAsync(Action<bool, string> check)
    {
        var connId = Guid.NewGuid().ToString();
        var azureConnId = Guid.NewGuid().ToString();
        var sqlConnGuid = Guid.Parse("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
        var host = new FakeActivityHost(connId, new ServerProfile(16, null, 3, null, false, true, true, 16), azureConnId, new ServerProfile(12, null, 5, null, false, true, true, 16));
        var live = new LiveService(host, LiveCat);
        var actions = new SessionActions(host, live, Catalog);

        // Validation bounds.
        var badArgs = new[]
        {
            new ActivitySessionPlanArgs("not-a-guid", connId, "live", 52, "2026-11-09T08:00:00.000"),
            new ActivitySessionPlanArgs(Guid.NewGuid().ToString(), "not-a-guid", "live", 52, "2026-11-09T08:00:00.000"),
            new ActivitySessionPlanArgs(Guid.NewGuid().ToString(), connId, "estimated", 52, "2026-11-09T08:00:00.000"),
            new ActivitySessionPlanArgs(Guid.NewGuid().ToString(), connId, "live", 0, "2026-11-09T08:00:00.000"),
            new ActivitySessionPlanArgs(Guid.NewGuid().ToString(), connId, "live", 32_768, "2026-11-09T08:00:00.000"),
            new ActivitySessionPlanArgs(Guid.NewGuid().ToString(), connId, "live", 52, "bad-time"),
            new ActivitySessionPlanArgs(Guid.NewGuid().ToString(), connId, "live", 52, "2026-11-09T08:00:00.000", SqlRequestId: -1),
            new ActivitySessionPlanArgs(Guid.NewGuid().ToString(), connId, "live", 52, "2026-11-09T08:00:00.000", StartTime: "bad-start"),
            new ActivitySessionPlanArgs(Guid.NewGuid().ToString(), connId, "live", 52, "2026-11-09T08:00:00.000", SqlConnectionId: "not-a-guid")
        };
        var rejected = 0;
        foreach (var bad in badArgs)
        {
            try { await actions.SessionPlanAsync(bad, CancellationToken.None).ConfigureAwait(false); }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { rejected++; }
        }
        check(rejected == badArgs.Length, "SessionPlanAsync rejects every invalid argument shape as INVALID_PARAMS");

        // Azure SQL DB gate.
        var azureRes = await actions.SessionPlanAsync(new(Guid.NewGuid().ToString(), azureConnId, "live", 52, "2026-11-09T08:00:00.000"), CancellationToken.None).ConfigureAwait(false);
        check(azureRes.State == "unknown" && azureRes.Error?.Code == "NOT_SUPPORTED", "SessionPlanAsync gates off Azure SQL DB cleanly as NOT_SUPPORTED");

        // 1. SPID ended.
        actions.TestReadAsync = (stmt, _, _) => Task.FromResult(new List<object?[]>());
        var ended = await actions.SessionPlanAsync(new(Guid.NewGuid().ToString(), connId, "live", 52, "2026-11-09T08:00:00.000"), CancellationToken.None).ConfigureAwait(false);
        check(ended.State == "ended" && ended.PlanXml is null, "SessionPlanAsync returns state='ended' when session is gone");

        // 2. SPID reuse: connection_id changed -> plan query MUST NOT run!
        var ranPlan = false;
        actions.TestReadAsync = (stmt, _, _) =>
        {
            if (stmt.Id == "identity") return Task.FromResult(new List<object?[]> { new object?[] { 52, true, false, Guid.NewGuid() } });
            ranPlan = true;
            return Task.FromResult(new List<object?[]>());
        };
        var changedConn = await actions.SessionPlanAsync(
            new(Guid.NewGuid().ToString(), connId, "live", 52, "2026-11-09T08:00:00.000", SqlRequestId: 0, SqlConnectionId: sqlConnGuid.ToString("D")),
            CancellationToken.None).ConfigureAwait(false);
        check(changedConn.State == "changed" && !ranPlan, "SessionPlanAsync stops at state='changed' without reading a plan when connection_id changed (SPID reuse)");

        // 3. Live plan present: binds resolved connection_id from identity check if omitted, returns Showplan XML.
        Guid? capturedConnParam = null;
        var sampleXml = "<ShowPlanXML xmlns=\"http://schemas.microsoft.com/sqlserver/2004/07/showplan\"><BatchSequence /></ShowPlanXML>";
        actions.TestReadAsync = (stmt, parameters, _) =>
        {
            if (stmt.Id == "identity") return Task.FromResult(new List<object?[]> { new object?[] { 52, true, true, sqlConnGuid } });
            capturedConnParam = parameters["@sql_connection_id"] as Guid?;
            return Task.FromResult(new List<object?[]> { new object?[] { 0, DateTime.UtcNow, sqlConnGuid, "SalesDb", sampleXml } });
        };
        var liveOk = await actions.SessionPlanAsync(new(Guid.NewGuid().ToString(), connId, "live", 52, "2026-11-09T08:00:00.000"), CancellationToken.None).ConfigureAwait(false);
        check(liveOk.State == "present" && liveOk.Source == "liveStatisticsXml" && liveOk.PlanXml == sampleXml
            && liveOk.XmlBytes == Encoding.UTF8.GetByteCount(sampleXml)
            && liveOk.Database == "SalesDb" && capturedConnParam == sqlConnGuid,
            "SessionPlanAsync (live) returns Showplan XML with UTF-8 byte count, database context, and pinned connection_id");

        // 4. Live plan NULL (SQL 2016 SP1–2017 without TF 7412) -> state='unavailable' with TF 7412 guidance.
        actions.TestReadAsync = (stmt, _, _) =>
        {
            if (stmt.Id == "identity") return Task.FromResult(new List<object?[]> { new object?[] { 52, true, true, sqlConnGuid } });
            return Task.FromResult(new List<object?[]> { new object?[] { 0, DateTime.UtcNow, sqlConnGuid, "SalesDb", null } });
        };
        var liveUnavailable = await actions.SessionPlanAsync(new(Guid.NewGuid().ToString(), connId, "live", 52, "2026-11-09T08:00:00.000"), CancellationToken.None).ConfigureAwait(false);
        check(liveUnavailable.State == "unavailable" && liveUnavailable.Note is not null && liveUnavailable.Note.Contains("7412", StringComparison.Ordinal),
            "SessionPlanAsync (live) explains SQL 2016 SP1–2017 trace flag 7412 / lightweight profiling when query_statistics_xml returns NULL");

        // 4b. SQL Server 2016 RTM (error 208: Invalid object name 'sys.dm_exec_query_statistics_xml') -> state='unavailable' naming SP1 and View Cached Plan.
        actions.TestReadAsync = (stmt, _, _) =>
        {
            if (stmt.Id == "identity") return Task.FromResult(new List<object?[]> { new object?[] { 52, true, true, sqlConnGuid } });
            throw ConnectionFailureChecks.Sql(208, 1, 16, "SQL2016RTM", "Invalid object name 'sys.dm_exec_query_statistics_xml'.");
        };
        var rtmUnavailable = await actions.SessionPlanAsync(new(Guid.NewGuid().ToString(), connId, "live", 52, "2026-11-09T08:00:00.000"), CancellationToken.None).ConfigureAwait(false);
        check(rtmUnavailable.State == "unavailable" && rtmUnavailable.Error is null && rtmUnavailable.Note is not null
            && rtmUnavailable.Note.Contains("2016 SP1", StringComparison.Ordinal)
            && rtmUnavailable.Note.Contains("View Cached Plan", StringComparison.Ordinal),
            "SessionPlanAsync (live) maps SQL Server 2016 RTM error 208 to state='unavailable' naming SQL Server 2016 SP1 and View Cached Plan");

        // 5. Cached plan falls back to sys.dm_exec_text_query_plan when sys.dm_exec_query_plan returns NULL.
        var calledStatements = new List<string>();
        actions.TestReadAsync = (stmt, _, _) =>
        {
            calledStatements.Add(stmt.Id);
            if (stmt.Id == "identity") return Task.FromResult(new List<object?[]> { new object?[] { 52, true, true, sqlConnGuid } });
            if (stmt.Id == "cached") return Task.FromResult(new List<object?[]> { new object?[] { 0, DateTime.UtcNow, sqlConnGuid, "SalesDb", new byte[] { 1, 2 }, 0, -1, null } });
            return Task.FromResult(new List<object?[]> { new object?[] { 0, DateTime.UtcNow, sqlConnGuid, "SalesDb", sampleXml } });
        };
        var cachedFallback = await actions.SessionPlanAsync(new(Guid.NewGuid().ToString(), connId, "cached", 52, "2026-11-09T08:00:00.000"), CancellationToken.None).ConfigureAwait(false);
        check(cachedFallback.State == "present" && cachedFallback.Source == "textQueryPlan" && cachedFallback.PlanXml == sampleXml
            && calledStatements.SequenceEqual(["identity", "cached", "cachedText"]),
            "SessionPlanAsync (cached) automatically falls back from dm_exec_query_plan to dm_exec_text_query_plan when plan_handle is non-zero");

        // 5b. Cached plan skips redundant cachedText round-trip when plan_handle is NULL or all zero bytes.
        foreach (var emptyHandle in new object?[] { null, new byte[64] })
        {
            var skippedCalls = new List<string>();
            actions.TestReadAsync = (stmt, _, _) =>
            {
                skippedCalls.Add(stmt.Id);
                if (stmt.Id == "identity") return Task.FromResult(new List<object?[]> { new object?[] { 52, true, true, sqlConnGuid } });
                return Task.FromResult(new List<object?[]> { new object?[] { 0, DateTime.UtcNow, sqlConnGuid, "SalesDb", emptyHandle, 0, -1, null } });
            };
            var noHandle = await actions.SessionPlanAsync(new(Guid.NewGuid().ToString(), connId, "cached", 52, "2026-11-09T08:00:00.000"), CancellationToken.None).ConfigureAwait(false);
            check(noHandle.State == "unavailable" && skippedCalls.SequenceEqual(["identity", "cached"]),
                "SessionPlanAsync (cached) skips redundant dm_exec_text_query_plan round-trip when plan_handle is null or all zero bytes");
        }

        // 6. Single-pass UTF-8 streaming reader (ReadBoundedUtf8Async): exact boundary, early stop, split surrogate pair.
        var exactRes = await SessionActions.ReadBoundedUtf8Async(new StringReader(new string('a', 128)), 128, CancellationToken.None, chunkSize: 64).ConfigureAwait(false);
        using var oversizedStream = new CountingStringReader(new string('b', 100_000));
        var overRes = await SessionActions.ReadBoundedUtf8Async(oversizedStream, 128, CancellationToken.None, chunkSize: 64).ConfigureAwait(false);
        var surrogateInput = new string('z', 63) + "\U0001F600" + "end"; // 4-byte emoji split across 64-char chunk boundary
        var surrogateRes = await SessionActions.ReadBoundedUtf8Async(new StringReader(surrogateInput), 256, CancellationToken.None, chunkSize: 64).ConfigureAwait(false);
        check(!exactRes.TooLarge && exactRes.Utf8Bytes == 128 && exactRes.Text?.Length == 128
            && overRes.TooLarge && overRes.Text is null && overRes.Utf8Bytes == 192 && oversizedStream.CharsRead == 192
            && !surrogateRes.TooLarge && surrogateRes.Text == surrogateInput && surrogateRes.Utf8Bytes == Encoding.UTF8.GetByteCount(surrogateInput),
            "ReadBoundedUtf8Async enforces exact UTF-8 byte cap, stops streaming immediately past the cap, and counts split surrogate pairs accurately");

        // 6b. SessionPlanAsync reports consistent UTF-8 bytes and dynamic cap note (from SessionPlanMaxBytes) for both oversized paths.
        actions.SessionPlanMaxBytes = 128;
        actions.TestReadAsync = (stmt, _, _) =>
        {
            if (stmt.Id == "identity") return Task.FromResult(new List<object?[]> { new object?[] { 52, true, true, sqlConnGuid } });
            return Task.FromResult(new List<object?[]> { new object?[] { 0, DateTime.UtcNow, sqlConnGuid, "SalesDb", new string('é', 80) } }); // 80 chars = 160 UTF-8 bytes
        };
        var tooLargeString = await actions.SessionPlanAsync(new(Guid.NewGuid().ToString(), connId, "live", 52, "2026-11-09T08:00:00.000"), CancellationToken.None).ConfigureAwait(false);
        actions.TestReadAsync = (stmt, _, _) =>
        {
            if (stmt.Id == "identity") return Task.FromResult(new List<object?[]> { new object?[] { 52, true, true, sqlConnGuid } });
            return Task.FromResult(new List<object?[]> { new object?[] { 0, DateTime.UtcNow, sqlConnGuid, "SalesDb", new SessionActions.OversizedPlanText(192) } });
        };
        var tooLargeStream = await actions.SessionPlanAsync(new(Guid.NewGuid().ToString(), connId, "live", 52, "2026-11-09T08:00:00.000"), CancellationToken.None).ConfigureAwait(false);
        check(tooLargeString.State == "tooLarge" && tooLargeString.PlanXml is null && tooLargeString.XmlBytes == 160
            && tooLargeString.Note is not null && tooLargeString.Note.Contains("128-byte UTF-8", StringComparison.Ordinal)
            && tooLargeStream.State == "tooLarge" && tooLargeStream.PlanXml is null && tooLargeStream.XmlBytes == 192
            && tooLargeStream.Note == tooLargeString.Note,
            "SessionPlanAsync refuses oversized plans with consistent UTF-8 XmlBytes and dynamic cap note built from SessionPlanMaxBytes");

        // 6c. SqlException thrown by command.Cancel() or reader.DisposeAsync() while aborting an oversized LOB stream
        // MUST NOT convert an already-classified tooLarge result into SQL_ERROR / state='unknown'.
        var cancelSqlEx = ConnectionFailureChecks.Sql(0, 0, 11, "SQL1", "Operation cancelled by user.");
        var disposeSqlEx = ConnectionFailureChecks.Sql(0, 0, 11, "SQL1", "A severe error occurred on the current command.");
        var fakeReader = new FakeSequentialPlanReader(
            ActivityPlanSql.Live.Columns,
            [0, DateTime.UtcNow, sqlConnGuid, "SalesDb", new string('x', 100_000)],
            disposeError: disposeSqlEx);
        var (abortedRows, abortedFlag) = await SessionActions.ReadSequentialPlanRowAsync(
            fakeReader, ActivityPlanSql.Live.Columns, 128, () => throw cancelSqlEx, CancellationToken.None).ConfigureAwait(false);
        actions.TestReadAsync = (stmt, _, _) =>
        {
            if (stmt.Id == "identity") return Task.FromResult(new List<object?[]> { new object?[] { 52, true, true, sqlConnGuid } });
            return Task.FromResult(abortedRows);
        };
        var abortedTooLarge = await actions.SessionPlanAsync(new(Guid.NewGuid().ToString(), connId, "live", 52, "2026-11-09T08:00:00.000"), CancellationToken.None).ConfigureAwait(false);
        check(abortedFlag && fakeReader.Disposed && abortedRows.Count == 1
            && abortedRows[0][4] is SessionActions.OversizedPlanText { Utf8Bytes: > 128 }
            && abortedTooLarge.State == "tooLarge" && abortedTooLarge.Error is null && abortedTooLarge.PlanXml is null,
            "ReadSequentialPlanRowAsync swallows SqlException from Cancel() and reader.DisposeAsync() on oversized abort so SessionPlanAsync still returns state='tooLarge'");

        var disposedReader = new FakeSequentialPlanReader(
            ActivityPlanSql.Live.Columns,
            [0, DateTime.UtcNow, sqlConnGuid, "SalesDb", new string('x', 100_000)]);
        var (disposedRows, disposedAborted) = await SessionActions.ReadSequentialPlanRowAsync(
            disposedReader, ActivityPlanSql.Live.Columns, 128, () => throw new ObjectDisposedException("SqlCommand"), CancellationToken.None).ConfigureAwait(false);
        check(disposedAborted && disposedReader.Disposed && disposedRows.Count == 1 && disposedRows[0][4] is SessionActions.OversizedPlanText { Utf8Bytes: > 128 },
            "ReadSequentialPlanRowAsync swallows ObjectDisposedException from Cancel() on oversized abort");

        using var cancelledCts = new CancellationTokenSource();
        cancelledCts.Cancel();
        var cancelReader = new FakeSequentialPlanReader(
            ActivityPlanSql.Live.Columns,
            [0, DateTime.UtcNow, sqlConnGuid, "SalesDb", "<ShowPlanXML/>"],
            disposeError: disposeSqlEx);
        var cancelThrewOce = false;
        try
        {
            await SessionActions.ReadSequentialPlanRowAsync(
                cancelReader, ActivityPlanSql.Live.Columns, 1024, () => { }, cancelledCts.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) { cancelThrewOce = true; }
        check(cancelThrewOce && cancelReader.Disposed,
            "ReadSequentialPlanRowAsync throws OperationCanceledException and disposes reader cleanly (swallowing cancel SqlException) when token is already cancelled");
    }

    private static async Task BufferPoolOfflineAsync(Action<bool, string> check)
    {
        var connId = Guid.NewGuid().ToString();
        var azureConnId = Guid.NewGuid().ToString();
        var host = new FakeActivityHost(connId, new ServerProfile(16, null, 3, null, false, true, true, 16), azureConnId, new ServerProfile(12, null, 5, null, false, true, true, 16));
        var live = new LiveService(host, LiveCat);
        var actions = new SessionActions(host, live, Catalog);

        var badCount = 0;
        foreach (var bad in new[] { new ActivityBufferPoolSnapshotArgs("bad", connId), new ActivityBufferPoolSnapshotArgs(Guid.NewGuid().ToString(), "bad") })
        {
            try { await actions.BufferPoolSnapshotAsync(bad, CancellationToken.None).ConfigureAwait(false); }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { badCount++; }
        }
        check(badCount == 2, "BufferPoolSnapshotAsync validates requestId and connectionId");

        var azure = await actions.BufferPoolSnapshotAsync(new(Guid.NewGuid().ToString(), azureConnId), CancellationToken.None).ConfigureAwait(false);
        check(azure.Error?.Code == "NOT_SUPPORTED" && azure.Databases.Count == 0, "BufferPoolSnapshotAsync gates off Azure SQL DB as NOT_SUPPORTED");

        int? seenRowCap = null;
        var now = new DateTimeOffset(2026, 11, 9, 8, 5, 0, TimeSpan.Zero);
        actions.TestReadAsync = (_, parameters, _) =>
        {
            seenRowCap = Convert.ToInt32(parameters["@rowCap"]);
            return Task.FromResult(new List<object?[]>
            {
                new object?[] { 5, "SalesDb", 1280L, 256L, 2L * 1024 * 1024, 1792L, 320L, 3L * 1024 * 1024, now },
                new object?[] { 32767, null, 256L, 0L, 0L, 1792L, 320L, 3L * 1024 * 1024, now },
                new object?[] { 9, null, 256L, 64L, 1024 * 1024L, 1792L, 320L, 3L * 1024 * 1024, now }
            });
        };
        var snap = await actions.BufferPoolSnapshotAsync(new(Guid.NewGuid().ToString(), connId), CancellationToken.None).ConfigureAwait(false);
        check(seenRowCap == 201 && snap.Error is null && !snap.Truncated && snap.Databases.Count == 3
            && snap.TotalCachedMb == 14.0 && snap.TotalDirtyMb == 2.5 && snap.TotalFreeSpaceMb == 3.0
            && snap.Databases[0] is { Database: "SalesDb", CachedMb: 10.0, DirtyMb: 2.0, CleanMb: 8.0 }
            && snap.Databases[1].Database == "ResourceDB (mssqlsystemresource)"
            && snap.Databases[2].Database == "database 9",
            "BufferPoolSnapshotAsync aggregates MB/dirty/clean/free/share, names ResourceDB 32767 and unknown DBs, and enforces @rowCap = 201");

        // Pool-wide totals & Share (%) check with > 200 databases (205 cached databases; top 201 returned by SQL with pool totals).
        // DB 1 has 2560 pages (20 MB), dirty 512 (4 MB), free 1 MiB; DBs 2..205 (204 DBs) each have 128 pages (1 MB), dirty 16, free 64 KiB.
        const long poolTotalPages = 2560L + 204L * 128L; // 28,672 pages = 224.0 MB (top 200 would only be 219.0 MB!)
        const long poolDirtyPages = 512L + 204L * 16L;   // 3,776 pages = 29.5 MB
        const long poolFreeBytes = 1_048_576L + 204L * 65_536L; // 14,417,920 bytes = 13.75 MB
        var manyRows = new List<object?[]>(201)
        {
            new object?[] { 1, "BigDb", 2560L, 512L, 1_048_576L, poolTotalPages, poolDirtyPages, poolFreeBytes, now }
        };
        for (var id = 2; id <= 201; id++)
            manyRows.Add([id, "Db" + id, 128L, 16L, 65_536L, poolTotalPages, poolDirtyPages, poolFreeBytes, now]);
        var truncated = ActivityMemoryProbe.BuildBufferPoolSnapshot(manyRows, 200, 12, now.ToString("O"));
        var expectedTopShare = Math.Round(2560L * 100.0 / poolTotalPages, 1); // 8.9%, NOT 9.1% from top-200 sum
        check(truncated.Truncated && truncated.Databases.Count == 200
            && truncated.TotalPages == poolTotalPages
            && truncated.TotalCachedMb == 224.0
            && truncated.TotalDirtyMb == 29.5
            && truncated.TotalFreeSpaceMb == 13.75
            && truncated.Databases[0].SharePercent == expectedTopShare,
            "BuildBufferPoolSnapshot uses full pool-wide totals and Share (%) across all >200 databases even when truncated at rowCap");

        // Timeout message honestly names very large buffer pools instead of telling the user to retry when less busy.
        var timeoutMsg = ActivityErrors.BufferPoolTimeout(60_000);
        check(timeoutMsg.Contains("60 seconds", StringComparison.Ordinal)
            && timeoutMsg.Contains("Very large buffer pools", StringComparison.Ordinal)
            && !timeoutMsg.Contains("less busy", StringComparison.OrdinalIgnoreCase),
            "ActivityErrors.BufferPoolTimeout names the budget and explains very large buffer pools honestly");
    }

    private static void ServiceWiring(Action<bool, string> check, JsonSerializerOptions json)
    {
        using var service = new SqlService();
        check(SqlService.MethodNames.Contains("activity.sessionPlan")
            && SqlService.MethodNames.Contains("activity.bufferPoolSnapshot")
            && service.LaneOf("activity.sessionPlan") == RequestLane.Live
            && service.LaneOf("activity.bufferPoolSnapshot") == RequestLane.Live
            && !Providers.BothMethods.Contains("activity.sessionPlan") && !Providers.BothMethods.Contains("activity.bufferPoolSnapshot"),
            "SqlService announces activity.sessionPlan and activity.bufferPoolSnapshot on RequestLane.Live for SQL Server only");

        var threwNotConnected = 0;
        try { service.DispatchAsync("activity.sessionPlan", JsonSerializer.SerializeToElement(new ActivitySessionPlanArgs(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), "live", 52, "2026-11-09T08:00:00.000"), json), json).GetAwaiter().GetResult(); }
        catch (RequestException ex) when (ex.Code == "NOT_CONNECTED") { threwNotConnected++; }
        try { service.DispatchAsync("activity.bufferPoolSnapshot", JsonSerializer.SerializeToElement(new ActivityBufferPoolSnapshotArgs(Guid.NewGuid().ToString(), Guid.NewGuid().ToString()), json), json).GetAwaiter().GetResult(); }
        catch (RequestException ex) when (ex.Code == "NOT_CONNECTED") { threwNotConnected++; }
        check(threwNotConnected == 2, "SqlService.DispatchAsync routes activity.sessionPlan and activity.bufferPoolSnapshot to SessionActions");
    }

    /// <summary>Live SQL Server check (runs only when VARIA_TEST_SQL_SERVER is configured): verifies activity.memory
    /// (including distinct non-DAC node counts and active-net-only TempDB session filtering), real active-request plan
    /// peek (<c>present</c> for cached + <c>changed</c> on mismatched login_time / connection_id), and
    /// <c>activity.bufferPoolSnapshot</c> end-to-end.</summary>
    public static async Task LiveAsync(Action<bool, string> check, SqlService service, ConnectionInfo info, JsonSerializerOptions json)
    {
        var liveHost = (ILiveHost)service;
        var profile = liveHost.Profile(info.Id);
        if (profile is null || ActivitySql.BandOf(profile.Major, profile.EngineEdition, profile.CatalogBand) is null)
            return;

        // 1. Exercise activity.memory end-to-end through ActivityReader against the live SQL Server.
        var reader = new ActivityReader(liveHost, info.Id, catalog: Catalog);
        var memorySpec = LiveCat.Probes["activity.memory"];
        check(reader.Unavailable(memorySpec, profile) is null, "live ActivityReader enables activity.memory on supported SQL Server");
        await using (var monitor = liveHost.PoolConnection(info.Id, null, Catalog.PoolSuffix))
        {
            await liveHost.OpenAsync(monitor, CancellationToken.None).ConfigureAwait(false);
            var (spid, serverState) = await reader.SessionAsync(monitor, "", "VIEW SERVER STATE", CancellationToken.None).ConfigureAwait(false);
            var due = new LiveDue(new LiveProbeState(memorySpec, 5_000), Gap: "baseline", Skipped: 0, ElapsedMs: null, Sort: null, Tracks: new Dictionary<int, LiveTrackArgs>(), TakenAt: 10_000);
            var sample = await reader.ReadAsync(monitor, "", due, null, CancellationToken.None).ConfigureAwait(false);
            check(spid > 0 && serverState && sample.Tables.Count == 3 && sample.Errors.Count == 0
                && sample.Tables[0].Rows.Count > 0 && sample.Tables[2].Rows.Count > 0,
                "live activity.memory probe returns TempDB file space, TempDB sessions, and memory clerks without errors");

            // 1b. Verify memoryClerks counts distinct non-DAC memory nodes, NOT raw clerk rows.
            var expectedNodes = new Dictionary<string, int>(StringComparer.Ordinal);
            await using (var clerkCmd = new SqlCommand(
                "SELECT type, COUNT(DISTINCT memory_node_id) AS distinct_nodes FROM sys.dm_os_memory_clerks WHERE memory_node_id <> 64 GROUP BY type;",
                monitor))
            await using (var rdr = await clerkCmd.ExecuteReaderAsync().ConfigureAwait(false))
            {
                while (await rdr.ReadAsync().ConfigureAwait(false))
                    expectedNodes[rdr.GetString(0)] = rdr.GetInt32(1);
            }
            var clerkWriter = new ActivityRowWriter(Catalog.Table("memoryClerks"));
            var nodesMatch = sample.Tables[2].Rows.All(row =>
            {
                var read = clerkWriter.Reader(row);
                var type = read("type");
                var nodes = int.TryParse(read("nodes"), out var parsed) ? parsed : -1;
                return type is not null && expectedNodes.TryGetValue(type, out var expected) && nodes == expected;
            });
            check(nodesMatch, "live memoryClerks Nodes column equals COUNT(DISTINCT memory_node_id) excluding DAC node 64 for every returned clerk");

            // 1c. Verify tempdbSessions filters on active net > 0 (a dropped #temp table with net 0 is excluded).
            await using (var tempConn = liveHost.PoolConnection(info.Id, null, Catalog.PoolSuffix))
            {
                await liveHost.OpenAsync(tempConn, CancellationToken.None).ConfigureAwait(false);
                int tempSpid;
                await using (var prep = new SqlCommand(
                    "CREATE TABLE #varia_qol16_probe (id int NOT NULL, pad char(4000) NOT NULL); "
                    + "INSERT INTO #varia_qol16_probe (id, pad) SELECT TOP (64) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)), REPLICATE('a', 4000) FROM sys.all_objects; "
                    + "SELECT @@SPID;", tempConn))
                {
                    tempSpid = Convert.ToInt32(await prep.ExecuteScalarAsync().ConfigureAwait(false));
                }
                var sessWriter = new ActivityRowWriter(Catalog.Table("tempdbSessions"));
                var holdingSample = await reader.ReadAsync(monitor, "", due, null, CancellationToken.None).ConfigureAwait(false);
                var foundHolding = holdingSample.Tables[1].Rows.Any(row => sessWriter.Reader(row)("sessionId") == tempSpid.ToString(CultureInfo.InvariantCulture));
                await using (var drop = new SqlCommand("DROP TABLE #varia_qol16_probe;", tempConn))
                    await drop.ExecuteNonQueryAsync().ConfigureAwait(false);
                var freedSample = await reader.ReadAsync(monitor, "", due, null, CancellationToken.None).ConfigureAwait(false);
                var stillListedAfterDrop = freedSample.Tables[1].Rows.Any(row => sessWriter.Reader(row)("sessionId") == tempSpid.ToString(CultureInfo.InvariantCulture));
                check(foundHolding && !stillListedAfterDrop,
                    "live tempdbSessions includes a session holding #temp space and excludes it once the #temp table is dropped (net 0)");
            }

            // 2. Exercise activity.sessionPlan against a REAL running request (WAITFOR DELAY) on a second connection.
            await using var target = liveHost.PoolConnection(info.Id, null, Catalog.PoolSuffix);
            await liveHost.OpenAsync(target, CancellationToken.None).ConfigureAwait(false);
            int targetSpid;
            DateTime targetLoginDt;
            Guid targetConnGuid;
            await using (var idCmd = new SqlCommand(
                "SELECT s.session_id, s.login_time, c.connection_id FROM sys.dm_exec_sessions AS s JOIN sys.dm_exec_connections AS c ON c.session_id = s.session_id WHERE s.session_id = @@SPID;",
                target))
            await using (var idRdr = await idCmd.ExecuteReaderAsync().ConfigureAwait(false))
            {
                await idRdr.ReadAsync().ConfigureAwait(false);
                targetSpid = idRdr.GetInt16(0);
                targetLoginDt = idRdr.GetDateTime(1);
                targetConnGuid = idRdr.GetGuid(2);
            }
            var targetLoginTime = targetLoginDt.ToString("yyyy-MM-dd'T'HH:mm:ss.fff", CultureInfo.InvariantCulture);

            using var waitforCts = new CancellationTokenSource();
            await using var waitforCmd = new SqlCommand("WAITFOR DELAY '00:00:15';", target) { CommandTimeout = 30 };
            var runningTask = waitforCmd.ExecuteNonQueryAsync(waitforCts.Token);
            try
            {
                // Wait until SQL Server exposes the running request in sys.dm_exec_requests.
                int? activeReqId = null;
                string? activeStartTime = null;
                Guid? activeReqConnId = null;
                var deadline = DateTime.UtcNow.AddSeconds(5);
                while (DateTime.UtcNow < deadline && activeReqId is null)
                {
                    await using var pollCmd = new SqlCommand(
                        "SELECT request_id, start_time, connection_id FROM sys.dm_exec_requests WHERE session_id = @spid;", monitor);
                    pollCmd.Parameters.AddWithValue("@spid", targetSpid);
                    await using var pollRdr = await pollCmd.ExecuteReaderAsync().ConfigureAwait(false);
                    if (await pollRdr.ReadAsync().ConfigureAwait(false))
                    {
                        activeReqId = pollRdr.GetInt32(0);
                        activeStartTime = pollRdr.GetDateTime(1).ToString("yyyy-MM-dd'T'HH:mm:ss.fff", CultureInfo.InvariantCulture);
                        activeReqConnId = pollRdr.IsDBNull(2) ? targetConnGuid : pollRdr.GetGuid(2);
                        break;
                    }
                    await Task.Delay(50).ConfigureAwait(false);
                }
                check(activeReqId is not null, "live target WAITFOR request appeared in sys.dm_exec_requests");

                // Cached plan MUST return state='present' with real Showplan XML and consistent UTF-8 byte count.
                var cachedPeek = (ActivitySessionPlanResult)await service.DispatchAsync(
                    "activity.sessionPlan",
                    JsonSerializer.SerializeToElement(new ActivitySessionPlanArgs(
                        Guid.NewGuid().ToString(), info.Id, "cached", targetSpid, targetLoginTime,
                        SqlRequestId: activeReqId, SqlConnectionId: activeReqConnId?.ToString("D"), StartTime: activeStartTime), json),
                    json).ConfigureAwait(false);
                check(cachedPeek.Error is null && cachedPeek.State == "present"
                    && cachedPeek.PlanXml is not null && cachedPeek.PlanXml.Contains("<ShowPlanXML", StringComparison.Ordinal)
                    && cachedPeek.XmlBytes == Encoding.UTF8.GetByteCount(cachedPeek.PlanXml),
                    $"live activity.sessionPlan (cached) returns state='present' with real Showplan XML ({cachedPeek.XmlBytes} UTF-8 bytes)");

                // Live plan runs cleanly against the active request (present or unavailable depending on profiling/operator state).
                var livePeek = (ActivitySessionPlanResult)await service.DispatchAsync(
                    "activity.sessionPlan",
                    JsonSerializer.SerializeToElement(new ActivitySessionPlanArgs(
                        Guid.NewGuid().ToString(), info.Id, "live", targetSpid, targetLoginTime,
                        SqlRequestId: activeReqId, SqlConnectionId: activeReqConnId?.ToString("D"), StartTime: activeStartTime), json),
                    json).ConfigureAwait(false);
                check(livePeek.Error is null && livePeek.State is "present" or "unavailable",
                    $"live activity.sessionPlan (live) executes cleanly against active request (state={livePeek.State})");

                // Wrong login_time MUST return state='changed' without returning any plan.
                var wrongLogin = (ActivitySessionPlanResult)await service.DispatchAsync(
                    "activity.sessionPlan",
                    JsonSerializer.SerializeToElement(new ActivitySessionPlanArgs(
                        Guid.NewGuid().ToString(), info.Id, "cached", targetSpid,
                        targetLoginDt.AddHours(-1).ToString("yyyy-MM-dd'T'HH:mm:ss.fff", CultureInfo.InvariantCulture),
                        SqlRequestId: activeReqId, SqlConnectionId: activeReqConnId?.ToString("D"), StartTime: activeStartTime), json),
                    json).ConfigureAwait(false);
                check(wrongLogin.Error is null && wrongLogin.State == "changed" && wrongLogin.PlanXml is null,
                    "live activity.sessionPlan returns state='changed' when login_time does not match");

                // Wrong connection_id MUST return state='changed' without returning any plan.
                var wrongConn = (ActivitySessionPlanResult)await service.DispatchAsync(
                    "activity.sessionPlan",
                    JsonSerializer.SerializeToElement(new ActivitySessionPlanArgs(
                        Guid.NewGuid().ToString(), info.Id, "cached", targetSpid, targetLoginTime,
                        SqlRequestId: activeReqId, SqlConnectionId: Guid.NewGuid().ToString("D"), StartTime: activeStartTime), json),
                    json).ConfigureAwait(false);
                check(wrongConn.Error is null && wrongConn.State == "changed" && wrongConn.PlanXml is null,
                    "live activity.sessionPlan returns state='changed' when sqlConnectionId does not match");
            }
            finally
            {
                waitforCts.Cancel();
                try { await runningTask.ConfigureAwait(false); }
                catch (Exception) { }
            }
        }

        // 3. Exercise manual one-shot activity.bufferPoolSnapshot.
        var snap = (ActivityBufferPoolSnapshotResult)await service.DispatchAsync(
            "activity.bufferPoolSnapshot",
            JsonSerializer.SerializeToElement(new ActivityBufferPoolSnapshotArgs(Guid.NewGuid().ToString(), info.Id), json),
            json).ConfigureAwait(false);
        check(snap.Error is null && snap.TotalPages > 0 && snap.Databases.Count > 0
            && (snap.Truncated || snap.Databases.Sum(d => d.PageCount) == snap.TotalPages),
            $"live activity.bufferPoolSnapshot returns non-empty database breakdown ({snap.TotalPages} pages, {snap.TotalCachedMb} MB in {snap.ElapsedMs} ms)");
    }

    private sealed class CountingStringReader(string source) : TextReader
    {
        private int position;
        public int CharsRead => position;

        public override int Read(char[] buffer, int index, int count)
        {
            var available = Math.Min(count, source.Length - position);
            if (available <= 0) return 0;
            source.CopyTo(position, buffer, index, available);
            position += available;
            return available;
        }

        public override ValueTask<int> ReadAsync(Memory<char> buffer, CancellationToken cancellationToken = default) =>
            ValueTask.FromResult(Read(buffer.Span));

        public override int Read(Span<char> buffer)
        {
            var available = Math.Min(buffer.Length, source.Length - position);
            if (available <= 0) return 0;
            source.AsSpan(position, available).CopyTo(buffer);
            position += available;
            return available;
        }
    }

    private sealed class FakeSequentialPlanReader(IReadOnlyList<string> columns, object?[] values, Exception? disposeError = null) : DbDataReader
    {
        private bool readOnce;
        public bool Disposed { get; private set; }
        public override int FieldCount => columns.Count;
        public override bool HasRows => true;
        public override bool IsClosed => Disposed;
        public override int RecordsAffected => -1;
        public override int Depth => 0;
        public override object this[int ordinal] => values[ordinal] ?? DBNull.Value;
        public override object this[string name] => this[GetOrdinal(name)];
        public override bool Read() => !readOnce && (readOnce = true);
        public override Task<bool> ReadAsync(CancellationToken cancellationToken) => Task.FromResult(Read());
        public override string GetName(int ordinal) => columns[ordinal];
        public override int GetOrdinal(string name) => columns.ToList().FindIndex(c => string.Equals(c, name, StringComparison.OrdinalIgnoreCase));
        public override bool IsDBNull(int ordinal) => values[ordinal] is null;
        public override Task<bool> IsDBNullAsync(int ordinal, CancellationToken cancellationToken) => Task.FromResult(IsDBNull(ordinal));
        public override object GetValue(int ordinal) => values[ordinal] ?? DBNull.Value;
        public override TextReader GetTextReader(int ordinal) => new StringReader((string)values[ordinal]!);
        public override ValueTask DisposeAsync()
        {
            Disposed = true;
            if (disposeError is not null) throw disposeError;
            return ValueTask.CompletedTask;
        }
        protected override void Dispose(bool disposing)
        {
            Disposed = true;
            base.Dispose(disposing);
        }
        public override bool NextResult() => false;
        public override string GetDataTypeName(int ordinal) => GetFieldType(ordinal).Name;
        public override Type GetFieldType(int ordinal) => values[ordinal]?.GetType() ?? typeof(object);
        public override int GetValues(object[] dest) { Array.Copy(values, dest, values.Length); return values.Length; }
        public override bool GetBoolean(int ordinal) => (bool)values[ordinal]!;
        public override byte GetByte(int ordinal) => (byte)values[ordinal]!;
        public override long GetBytes(int ordinal, long dataOffset, byte[]? buffer, int bufferOffset, int length) => throw new NotSupportedException();
        public override char GetChar(int ordinal) => (char)values[ordinal]!;
        public override long GetChars(int ordinal, long dataOffset, char[]? buffer, int bufferOffset, int length) => throw new NotSupportedException();
        public override DateTime GetDateTime(int ordinal) => (DateTime)values[ordinal]!;
        public override decimal GetDecimal(int ordinal) => (decimal)values[ordinal]!;
        public override double GetDouble(int ordinal) => (double)values[ordinal]!;
        public override float GetFloat(int ordinal) => (float)values[ordinal]!;
        public override Guid GetGuid(int ordinal) => (Guid)values[ordinal]!;
        public override short GetInt16(int ordinal) => (short)values[ordinal]!;
        public override int GetInt32(int ordinal) => (int)values[ordinal]!;
        public override long GetInt64(int ordinal) => (long)values[ordinal]!;
        public override string GetString(int ordinal) => (string)values[ordinal]!;
        public override IEnumerator GetEnumerator() => throw new NotSupportedException();
    }

    private sealed class FakeLiveHost : ILiveHost
    {
        public bool TestHooks => false;
        public bool IsConnected(string connectionId) => true;
        public string? ServerOf(string connectionId) => "server:BOX";
        public ServerProfile? Profile(string connectionId) => new(17, null, 3, null, false, true, true, 17);
        public ResultStore Store { get; } = new(1L << 20, 1L << 20);
        public SqlConnection PoolConnection(string connectionId, string? database, string suffix) => throw new NotImplementedException();
        public Task OpenAsync(SqlConnection connection, CancellationToken token) => throw new NotImplementedException();
        public IEnumerable<VariaClient> Clients => [];
        public IReadOnlySet<int> OwnSessions(string connectionId) => new HashSet<int>();
    }

    private sealed class FakeActivityHost(string boxId, ServerProfile boxProfile, string azureId, ServerProfile azureProfile) : IActivityHost, ILiveHost
    {
        public bool TestHooks => false;
        public bool IsConnected(string connectionId) => connectionId == boxId || connectionId == azureId;
        public string? ServerOf(string connectionId) => connectionId == boxId ? "server:SQL1" : connectionId == azureId ? "server:AzureDb" : null;
        public ServerProfile? Profile(string connectionId) => connectionId == boxId ? boxProfile : connectionId == azureId ? azureProfile : null;
        public ResultStore Store { get; } = new(1L << 20, 1L << 20);
        public SqlConnection PoolConnection(string connectionId, string? database, string suffix) => throw new NotImplementedException();
        public SqlConnection MonitorConnection(string connectionId) => throw new NotImplementedException();
        public SqlConnection KillConnection(string connectionId) => throw new NotImplementedException();
        public Task OpenAsync(SqlConnection connection, CancellationToken token) => throw new NotImplementedException();
        public IReadOnlyCollection<string> ApplicationNames() => ["Varia SQL Manager"];
    }
}
