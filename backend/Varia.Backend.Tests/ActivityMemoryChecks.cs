using System.Data;
using System.Text.Json;
using Microsoft.Data.SqlClient;
using Varia.Backend.Activity;
using Varia.Backend.Explorer;
using Varia.Backend.Live;
using Varia.Backend.Protocol;
using Varia.Backend.Results;

namespace Varia.Backend.Tests;

/// <summary>Offline (and live) checks for QOL-16: the 5th Activity Monitor probe (<c>activity.memory</c>: TempDB file
/// space, TempDB sessions, top 30 memory clerks), direct plan peek (<c>activity.sessionPlan</c>: live &amp; cached with
/// <c>dm_exec_text_query_plan</c> fallback, SPID-reuse protection and 16 MiB cap), and manual one-shot buffer pool
/// snapshot (<c>activity.bufferPoolSnapshot</c>, <c>OPTION (MAXDOP 1)</c>).</summary>
internal static class ActivityMemoryChecks
{
    public const string Argument = "--activity-memory-checks";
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

        check(tempdbFiles.Text.Contains("FROM tempdb.sys.dm_db_file_space_usage", StringComparison.Ordinal)
            && tempdbSessions.Text.Contains("FROM tempdb.sys.dm_db_session_space_usage", StringComparison.Ordinal)
            && tempdbSessions.Text.Contains("FROM tempdb.sys.dm_db_task_space_usage", StringComparison.Ordinal)
            && !tempdbFiles.Text.Contains("FROM sys.dm_db_file_space_usage", StringComparison.OrdinalIgnoreCase)
            && !tempdbSessions.Text.Contains("FROM sys.dm_db_session_space_usage", StringComparison.OrdinalIgnoreCase)
            && !tempdbSessions.Text.Contains("FROM sys.dm_db_task_space_usage", StringComparison.OrdinalIgnoreCase)
            && memoryClerks.Text.Contains("FROM sys.dm_os_memory_clerks", StringComparison.Ordinal),
            "activity.memory explicitly queries tempdb.sys.dm_db_* (never unqualified sys.dm_db_*, which queries master) and sys.dm_os_memory_clerks");

        check(!Catalog.Probes.ContainsKey("activity.bufferPoolSnapshot") && !LiveCat.Probes.ContainsKey("activity.bufferPoolSnapshot")
            && ActivitySql.BufferPoolSnapshot.Text.Contains("sys.dm_os_buffer_descriptors", StringComparison.Ordinal)
            && ActivitySql.BufferPoolSnapshot.Text.EndsWith("OPTION (MAXDOP 1);", StringComparison.Ordinal)
            && ActivitySql.Lint(ActivitySql.BufferPoolSnapshot, render).Count == 0,
            "sys.dm_os_buffer_descriptors lives strictly in the manual one-shot activity.bufferPoolSnapshot RPC with OPTION (MAXDOP 1), never in a live probe");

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
        // parent_connection_id and NULL r.connection_id via LEFT JOIN, converts XML once via CROSS APPLY, and passes lint.
        var planStatements = ActivitySql.Statements(ActivityPlanSql.Method, render);
        check(planStatements.Count == 4
            && planStatements.All(s => ActivitySql.Lint(s, render).Count == 0)
            && planStatements.All(s => s.Text.Contains("LEFT JOIN sys.dm_exec_connections AS c", StringComparison.Ordinal)
                && s.Text.Contains("c.parent_connection_id = @sql_connection_id", StringComparison.Ordinal))
            && ActivityPlanSql.Live.Text.Contains("sys.dm_exec_query_statistics_xml", StringComparison.Ordinal)
            && ActivityPlanSql.Cached.Text.Contains("sys.dm_exec_query_plan", StringComparison.Ordinal)
            && ActivityPlanSql.CachedText.Text.Contains("sys.dm_exec_text_query_plan", StringComparison.Ordinal)
            && new[] { ActivityPlanSql.Live, ActivityPlanSql.Cached }.All(s =>
                s.Text.Contains("CROSS APPLY (SELECT CONVERT(nvarchar(max),", StringComparison.Ordinal)
                && s.Text.Split("CONVERT(nvarchar(max),").Length == 2)
            && new[] { ActivityPlanSql.Live, ActivityPlanSql.Cached, ActivityPlanSql.CachedText }.All(s =>
                s.Text.Contains("@session_id", StringComparison.Ordinal)
                && s.Text.Contains("@sql_request_id", StringComparison.Ordinal)
                && s.Text.Contains("@sql_connection_id", StringComparison.Ordinal)
                && s.Text.Contains("@login_time", StringComparison.Ordinal)
                && s.Text.Contains("@start_time", StringComparison.Ordinal)),
            "activity.sessionPlan statements bind (session_id, request_id, connection_id, login_time, start_time), match MARS parent_connection_id with LEFT JOIN, serialize XML once via CROSS APPLY, and pass lint");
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
            ["clock"] = MakeResult(Stmt("clock"), new Dictionary<string, object?> { ["ms_ticks"] = 50_000L, ["sqlserver_start_time_ms_ticks"] = 100L }),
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
            "tempdbSessions sums net session + task user and internal object pages into MB");

        check(built.MemoryClerks is { Count: 2 } && ClerkCell(0, "type") == "MEMORYCLERK_SQLBUFFERPOOL"
            && ClerkCell(0, "pagesMb") == "300.00" && ClerkCell(0, "sharePercent") == "75.0"
            && ClerkCell(1, "type") == "CACHESTORE_SQLCP" && ClerkCell(1, "pagesMb") == "100.00" && ClerkCell(1, "sharePercent") == "25.0",
            "memoryClerks converts pages_kb to MB and computes each clerk's share of top clerk memory");

        // Verify ActivityReader runs activity.memory end-to-end with @rowCap = cap + 1 and supports in-memory recompute.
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
            && seenCaps["tempdbFiles"] == 257 && seenCaps["tempdbSessions"] == 201 && seenCaps["memoryClerks"] == 31
            && reader.CanRecomputeProbe("activity.memory"),
            "ActivityReader runs activity.memory with cap+1 parameters (257/201/31), emits 3 snapshot tables, and caches for in-memory recompute");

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
            return Task.FromResult(new List<object?[]> { new object?[] { 0, DateTime.UtcNow, sqlConnGuid, "SalesDb", (long)(sampleXml.Length * 2), sampleXml } });
        };
        var liveOk = await actions.SessionPlanAsync(new(Guid.NewGuid().ToString(), connId, "live", 52, "2026-11-09T08:00:00.000"), CancellationToken.None).ConfigureAwait(false);
        check(liveOk.State == "present" && liveOk.Source == "liveStatisticsXml" && liveOk.PlanXml == sampleXml
            && liveOk.Database == "SalesDb" && capturedConnParam == sqlConnGuid,
            "SessionPlanAsync (live) returns Showplan XML with database context and pins connection_id across identity and plan reads");

        // 4. Live plan NULL (SQL 2016-2017 without TF 7412) -> state='unavailable' with TF 7412 guidance.
        actions.TestReadAsync = (stmt, _, _) =>
        {
            if (stmt.Id == "identity") return Task.FromResult(new List<object?[]> { new object?[] { 52, true, true, sqlConnGuid } });
            return Task.FromResult(new List<object?[]> { new object?[] { 0, DateTime.UtcNow, sqlConnGuid, "SalesDb", null, null } });
        };
        var liveUnavailable = await actions.SessionPlanAsync(new(Guid.NewGuid().ToString(), connId, "live", 52, "2026-11-09T08:00:00.000"), CancellationToken.None).ConfigureAwait(false);
        check(liveUnavailable.State == "unavailable" && liveUnavailable.Note is not null && liveUnavailable.Note.Contains("7412", StringComparison.Ordinal),
            "SessionPlanAsync (live) explains SQL 2016-2017 trace flag 7412 / lightweight profiling when query_statistics_xml returns NULL");

        // 5. Cached plan falls back to sys.dm_exec_text_query_plan when sys.dm_exec_query_plan returns NULL.
        var calledStatements = new List<string>();
        actions.TestReadAsync = (stmt, _, _) =>
        {
            calledStatements.Add(stmt.Id);
            if (stmt.Id == "identity") return Task.FromResult(new List<object?[]> { new object?[] { 52, true, true, sqlConnGuid } });
            if (stmt.Id == "cached") return Task.FromResult(new List<object?[]> { new object?[] { 0, DateTime.UtcNow, sqlConnGuid, "SalesDb", new byte[] { 1, 2 }, 0, -1, null, null } });
            return Task.FromResult(new List<object?[]> { new object?[] { 0, DateTime.UtcNow, sqlConnGuid, "SalesDb", (long)(sampleXml.Length * 2), sampleXml } });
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
                return Task.FromResult(new List<object?[]> { new object?[] { 0, DateTime.UtcNow, sqlConnGuid, "SalesDb", emptyHandle, 0, -1, null, null } });
            };
            var noHandle = await actions.SessionPlanAsync(new(Guid.NewGuid().ToString(), connId, "cached", 52, "2026-11-09T08:00:00.000"), CancellationToken.None).ConfigureAwait(false);
            check(noHandle.State == "unavailable" && skippedCalls.SequenceEqual(["identity", "cached"]),
                "SessionPlanAsync (cached) skips redundant dm_exec_text_query_plan round-trip when plan_handle is null or all zero bytes");
        }

        // 6. 16 MiB XML cap enforcement (both SQL-side oversized bytes and C#-side UTF-8 cap).
        actions.SessionPlanMaxBytes = 128;
        actions.TestReadAsync = (stmt, _, _) =>
        {
            if (stmt.Id == "identity") return Task.FromResult(new List<object?[]> { new object?[] { 52, true, true, sqlConnGuid } });
            return Task.FromResult(new List<object?[]> { new object?[] { 0, DateTime.UtcNow, sqlConnGuid, "SalesDb", 400L, new string('x', 200) } });
        };
        var tooLarge = await actions.SessionPlanAsync(new(Guid.NewGuid().ToString(), connId, "live", 52, "2026-11-09T08:00:00.000"), CancellationToken.None).ConfigureAwait(false);
        check(tooLarge.State == "tooLarge" && tooLarge.PlanXml is null && tooLarge.XmlBytes == 200,
            "SessionPlanAsync refuses plans exceeding the 16 MiB XML cap with state='tooLarge' and no XML payload");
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
                new object?[] { 5, "SalesDb", 1280L, 256L, 2L * 1024 * 1024, now },
                new object?[] { 32767, null, 256L, 0L, 0L, now },
                new object?[] { 9, null, 256L, 64L, 1024 * 1024L, now }
            });
        };
        var snap = await actions.BufferPoolSnapshotAsync(new(Guid.NewGuid().ToString(), connId), CancellationToken.None).ConfigureAwait(false);
        check(seenRowCap == 201 && snap.Error is null && !snap.Truncated && snap.Databases.Count == 3
            && snap.TotalCachedMb == 14.0 && snap.TotalDirtyMb == 2.5 && snap.TotalFreeSpaceMb == 3.0
            && snap.Databases[0] is { Database: "SalesDb", CachedMb: 10.0, DirtyMb: 2.0, CleanMb: 8.0 }
            && snap.Databases[1].Database == "ResourceDB (mssqlsystemresource)"
            && snap.Databases[2].Database == "database 9",
            "BufferPoolSnapshotAsync aggregates MB/dirty/clean/free/share, names ResourceDB 32767 and unknown DBs, and enforces @rowCap = 201");

        // Truncation check (> 200 rows).
        var manyRows = Enumerable.Range(1, 201).Select(id => new object?[] { id, "Db" + id, 128L, 0L, 0L, now }).ToList();
        var truncated = ActivityMemoryProbe.BuildBufferPoolSnapshot(manyRows, 200, 12, now.ToString("O"));
        check(truncated.Truncated && truncated.Databases.Count == 200, "BuildBufferPoolSnapshot caps at 200 databases and sets Truncated=true");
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
    /// via ActivityReader, activity.sessionPlan (cached and live), and activity.bufferPoolSnapshot end-to-end.</summary>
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

            // 2. Exercise activity.sessionPlan (cached + live) against our own session's login_time.
            await using var cmd = new SqlCommand("SELECT login_time FROM sys.dm_exec_sessions WHERE session_id = @@SPID;", monitor);
            var loginTime = ((DateTime)(await cmd.ExecuteScalarAsync().ConfigureAwait(false))!).ToString("yyyy-MM-dd'T'HH:mm:ss.fff");
            foreach (var mode in new[] { "cached", "live" })
            {
                var peek = (ActivitySessionPlanResult)await service.DispatchAsync(
                    "activity.sessionPlan",
                    JsonSerializer.SerializeToElement(new ActivitySessionPlanArgs(Guid.NewGuid().ToString(), info.Id, mode, spid, loginTime), json),
                    json).ConfigureAwait(false);
                check(peek.Error is null && peek.State is "present" or "noRequest" or "unavailable",
                    $"live activity.sessionPlan ({mode}) executes cleanly against the server (state={peek.State})");
            }
        }

        // 3. Exercise manual one-shot activity.bufferPoolSnapshot.
        var snap = (ActivityBufferPoolSnapshotResult)await service.DispatchAsync(
            "activity.bufferPoolSnapshot",
            JsonSerializer.SerializeToElement(new ActivityBufferPoolSnapshotArgs(Guid.NewGuid().ToString(), info.Id), json),
            json).ConfigureAwait(false);
        check(snap.Error is null && snap.TotalPages > 0 && snap.Databases.Count > 0,
            "live activity.bufferPoolSnapshot returns non-empty database breakdown");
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
