using Microsoft.Data.SqlClient;
using Varia.Backend.Actions;
using Varia.Backend.Explorer;
using Varia.Backend.QueryStore;

namespace Varia.Backend.Tests;

/// <summary>Offline checks for Query Store Dashboard (QOL-18):
/// SQL Server 2016 wait-stats gating, DB-scoped parameterized SQL linting (zero USE), real DMV statistics, hard caps,
/// Object Explorer Query Store listings, and ActionService script/execute routing for force/unforce/remove plan.</summary>
static class QueryStoreChecks
{
    private sealed class FakeQueryStoreHost(ServerProfile profile) : IQueryStoreHost
    {
        public string? LastDatabase { get; private set; }
        public ServerProfile Profile(string connectionId) => profile;
        public SqlConnection Connection(string connectionId, string database)
        {
            LastDatabase = database;
            return new SqlConnection("Server=localhost;Database=" + database + ";Integrated Security=true;");
        }
        public Task OpenAsync(SqlConnection connection, CancellationToken token) => throw new InvalidOperationException("Offline test should not open real connections.");
    }

    private sealed class FakeActionHost(ServerProfile profile) : IActionHost
    {
        public string? LastDatabase { get; private set; }
        public ServerProfile Profile(string connectionId) => profile;
        public SqlConnection Connection(string connectionId) => new("Server=localhost;Database=master;Integrated Security=true;");
        public SqlConnection DatabaseConnection(string connectionId, string database)
        {
            LastDatabase = database;
            return new SqlConnection("Server=localhost;Database=" + database + ";Integrated Security=true;");
        }
        public Task OpenAsync(SqlConnection connection, CancellationToken token) => throw new InvalidOperationException("Offline test should not open real connections.");
        public bool ClearPoolsFor(string connectionId, string database) => false;
        public void DatabaseChanged(string connectionId, string database, string? newName) { }
        public bool FreeDatabase(string connectionId, string database) => false;
        public IReadOnlySet<int> PoolSessions(string connectionId) => new HashSet<int>();
    }

    public static async Task RunAsync(Action<bool, string> check)
    {
        // 1. Version & edition gating for Query Store and Wait Stats (SQL 2016 vs SQL 2017+ / Azure SQL DB / MI).
        check(!QueryStoreSql.SupportsQueryStore(12, 3, 12), "SQL Server 2014 does not support Query Store");
        check(QueryStoreSql.SupportsQueryStore(13, 3, 13), "SQL Server 2016 supports Query Store");
        check(QueryStoreSql.SupportsQueryStore(12, 5, 16), "Azure SQL Database supports Query Store");
        check(QueryStoreSql.SupportsQueryStore(12, 8, 16), "Azure SQL Managed Instance supports Query Store");

        check(!QueryStoreSql.SupportsWaitStats(13, 3), "SQL Server 2016 (Major 13) gates off wait stats");
        check(!QueryStoreSql.SupportsWaitStats(13, 1), "SQL Server 2016 Express/Standard gates off wait stats");
        check(QueryStoreSql.SupportsWaitStats(14, 3), "SQL Server 2017 (Major 14) supports wait stats");
        check(QueryStoreSql.SupportsWaitStats(16, 3), "SQL Server 2022 (Major 16) supports wait stats");
        check(QueryStoreSql.SupportsWaitStats(12, 5), "Azure SQL Database (EngineEdition 5) supports wait stats");
        check(QueryStoreSql.SupportsWaitStats(12, 8), "Azure SQL Managed Instance (EngineEdition 8) supports wait stats");

        // 2. Real DMV statistics allowlist only (no fabricated percentiles).
        check(QueryStoreSql.Statistics.SequenceEqual(["total", "avg", "min", "max", "stdev", "last"]),
            "Query Store exposes only real DMV statistics (Total, Avg, Min, Max, StdDev, Last)");

        // 3. Hard caps & window durations (H2: 16 MiB - 64 KiB UTF-8 envelope headroom; 2x UTF-16 SQL guard).
        check(QueryStoreSql.MaxQueries == 200 && QueryStoreSql.MaxIntervals == 100
            && QueryStoreSql.MaxPlanXmlBytes == 16_711_680 && QueryStoreSql.MaxPlanXmlUtf16Bytes == 33_423_360,
            "Query Store hard caps are 200 queries, 100 intervals, and 16 MiB - 64 KiB Showplan XML UTF-8 envelope cap");
        check(QueryStoreSql.PlanXmlSql.Contains("33423360", StringComparison.Ordinal) && QueryStoreSql.PlanXmlSql.Contains("DATALENGTH", StringComparison.Ordinal),
            "PlanXmlSql guards UTF-16 byte length before loading Showplan XML");
        check(QueryStoreSql.WindowMinutes("5m") == 5 && QueryStoreSql.WindowMinutes("15m") == 15
            && QueryStoreSql.WindowMinutes("1h") == 60 && QueryStoreSql.WindowMinutes("24h") == 1440
            && QueryStoreSql.WindowMinutes("7d") == 10080 && QueryStoreSql.WindowMinutes("30d") == 43200,
            "Query Store time windows map to exact minute ranges");

        // 4. Exhaustive SQL linting: every overview, ranked, detail, planXml, and stateProbe statement across 2016 & 2017+.
        var lintFailures = new List<string>();
        foreach (var band in new[] { 13, 14, 15, 16, 17 })
        {
            foreach (var waits in new[] { false, true })
            {
                var ov = QueryStoreSql.OverviewSql(band, waits);
                var ovProblems = QueryStoreSql.Lint(ov, waits);
                if (ovProblems.Count > 0) lintFailures.Add($"overview(band={band},waits={waits}): {string.Join(", ", ovProblems)}");
                if (!waits && ov.Contains("wait_stats_capture_mode", StringComparison.OrdinalIgnoreCase))
                    lintFailures.Add($"overview(band={band},waits=false) leaked wait_stats_capture_mode");
            }
        }

        foreach (var view in new[] { "regressed", "topResource", "tracked", "forcedPlans" })
        {
            foreach (var metric in QueryStoreSql.Metrics)
            {
                foreach (var stat in QueryStoreSql.Statistics)
                {
                    foreach (var waits in new[] { false, true })
                    {
                        if (metric == "waitTime" && !waits)
                        {
                            var threw = false;
                            try { _ = QueryStoreSql.RankedSql(view, metric, stat, waits); }
                            catch (InvalidOperationException) { threw = true; }
                            if (!threw) lintFailures.Add($"ranked({view},{metric},{stat},waits=false) failed to throw");
                            continue;
                        }
                        var ranked = QueryStoreSql.RankedSql(view, metric, stat, waits);
                        var problems = QueryStoreSql.Lint(ranked, waits, requireTopCap: true);
                        if (problems.Count > 0) lintFailures.Add($"ranked({view},{metric},{stat},waits={waits}): {string.Join(", ", problems)}");
                    }
                }
            }
        }

        foreach (var metric in QueryStoreSql.Metrics)
        {
            foreach (var stat in QueryStoreSql.Statistics)
            {
                foreach (var waits in new[] { false, true })
                {
                    if (metric == "waitTime" && !waits) continue;
                    var detail = QueryStoreSql.DetailSql(metric, stat, waits);
                    var problems = QueryStoreSql.Lint(detail, waits, requireTopCap: true);
                    if (problems.Count > 0) lintFailures.Add($"detail({metric},{stat},waits={waits}): {string.Join(", ", problems)}");
                }
            }
        }

        var planProblems = QueryStoreSql.Lint(QueryStoreSql.PlanXmlSql, supportsWaitStats: false);
        if (planProblems.Count > 0) lintFailures.Add("planXml: " + string.Join(", ", planProblems));
        var probeProblems = QueryStoreSql.Lint(QueryStoreSql.StateProbeSql, supportsWaitStats: false);
        if (probeProblems.Count > 0) lintFailures.Add("stateProbe: " + string.Join(", ", probeProblems));

        check(lintFailures.Count == 0, "all Query Store SQL statements pass DB-scoped, read-only, SQL 2016 wait-stats, and TOP cap lints"
            + (lintFailures.Count > 0 ? " [" + string.Join("; ", lintFailures.Take(5)) + "]" : ""));

        // 4b. Round 1 regressions: C1 (GROUP BY o.object_id), H1 (no chained LEFT JOIN leak & wait_int time window),
        // M1 (true last-interval ROW_NUMBER), M6 (LEFT JOIN wait_stats on forcedPlans/tracked).
        var topResourceSql = QueryStoreSql.RankedSql("topResource", "duration", "avg", supportsWaitStats: true);
        var waitForcedSql = QueryStoreSql.RankedSql("forcedPlans", "waitTime", "last", supportsWaitStats: true);
        var waitTrackedSql = QueryStoreSql.RankedSql("tracked", "waitTime", "avg", supportsWaitStats: true);
        var regressedLastSql = QueryStoreSql.RankedSql("regressed", "duration", "last", supportsWaitStats: true);
        var detailWaitLastSql = QueryStoreSql.DetailSql("waitTime", "last", supportsWaitStats: true);
        check(topResourceSql.Contains("o.object_id", StringComparison.Ordinal) && waitForcedSql.Contains("o.object_id", StringComparison.Ordinal)
            && QueryStoreSql.Lint("SELECT o.object_id FROM sys.objects o GROUP BY o.name;", true).Any(p => p.Contains("8120", StringComparison.Ordinal)),
            "C1: ranked queries include o.object_id in GROUP BY and Lint rejects SQL Error 8120 pattern");
        check(QueryStoreSql.Lint("SELECT * FROM a LEFT JOIN sys.query_store_runtime_stats rs ON a.id = rs.plan_id LEFT JOIN sys.query_store_runtime_stats_interval rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id;", true)
            .Any(p => p.Contains("chains LEFT JOIN", StringComparison.Ordinal)),
            "H1: QueryStoreSql.Lint rejects chained LEFT JOIN runtime_stats -> runtime_stats_interval window leak");
        check(detailWaitLastSql.Contains("JOIN sys.query_store_runtime_stats_interval AS wrsi", StringComparison.Ordinal)
            && detailWaitLastSql.Contains("wrsi.end_time >= @start_utc", StringComparison.Ordinal),
            "H1: DetailSql filters wait_int_rows by @start_utc interval window");
        var regressedWaitLastSql = QueryStoreSql.RankedSql("regressed", "waitTime", "last", supportsWaitStats: true);
        check(regressedLastSql.Contains("ROW_NUMBER() OVER (", StringComparison.Ordinal)
            && waitForcedSql.Contains("DENSE_RANK() OVER (", StringComparison.Ordinal)
            && regressedWaitLastSql.Contains("DENSE_RANK() OVER (", StringComparison.Ordinal)
            && detailWaitLastSql.Contains("DENSE_RANK() OVER (", StringComparison.Ordinal)
            && detailWaitLastSql.Contains("1 AS rn ", StringComparison.Ordinal)
            && waitForcedSql.Contains("SUM(CASE WHEN ws.rn = 1 THEN CONVERT(float, ws.last_query_wait_time_ms) END)", StringComparison.Ordinal),
            "M1/M4: runtime last uses ROW_NUMBER() and waitTime last uses DENSE_RANK() + SUM across all wait categories in the latest interval");
        check(waitForcedSql.Contains("LEFT JOIN scoped_ws AS ws", StringComparison.Ordinal)
            && waitTrackedSql.Contains("LEFT JOIN scoped_ws AS ws", StringComparison.Ordinal),
            "M6: forcedPlans and tracked views use LEFT JOIN scoped_ws for waitTime so zero-wait queries stay visible");

        // 5. Runtime SQL 2014 and SQL 2016 waitTime refusal BEFORE touching any connection.
        var connId = Guid.NewGuid().ToString();
        var reqId = Guid.NewGuid().ToString();
        var sql2014 = new ServerProfile(12, "12.0.2000.8", 3, "sa", false, false, true, 12);
        using (var svc14 = new QueryStoreService(new FakeQueryStoreHost(sql2014)))
        {
            var r14 = await svc14.QueryAsync(new QueryStoreQueryArgs(connId, reqId, "SalesDb", "overview"), CancellationToken.None);
            check(r14.Error?.Code == "NOT_SUPPORTED", "QueryStoreService refuses SQL Server 2014 as NOT_SUPPORTED without opening a connection");
        }

        var sql2016 = new ServerProfile(13, "13.0.6404.1", 3, "sa", false, false, true, 13);
        using (var svc16 = new QueryStoreService(new FakeQueryStoreHost(sql2016)))
        {
            var r16 = await svc16.QueryAsync(new QueryStoreQueryArgs(connId, Guid.NewGuid().ToString(), "SalesDb", "ranked", View: "topResource", Metric: "waitTime", Statistic: "avg"), CancellationToken.None);
            check(r16.Error?.Code == "NOT_SUPPORTED" && r16.Error.Message.Contains("2017", StringComparison.Ordinal),
                "QueryStoreService refuses metric=waitTime on SQL Server 2016 as NOT_SUPPORTED before opening a connection");
        }

        // 6. Request validation caps (top > 200, missing queryId on detail, missing planId on planXml).
        static bool ThrowsInvalid(Action act)
        {
            try { act(); return false; }
            catch (RequestException ex) { return ex.Code == "INVALID_PARAMS"; }
        }
        check(ThrowsInvalid(() => QueryStoreService.Validate(new QueryStoreQueryArgs(connId, reqId, "SalesDb", "ranked", Top: 201))),
            "QueryStoreService.Validate rejects top > 200");
        check(ThrowsInvalid(() => QueryStoreService.Validate(new QueryStoreQueryArgs(connId, reqId, "SalesDb", "detail"))),
            "QueryStoreService.Validate requires queryId for detail");
        check(ThrowsInvalid(() => QueryStoreService.Validate(new QueryStoreQueryArgs(connId, reqId, "SalesDb", "planXml", QueryId: 42))),
            "QueryStoreService.Validate requires planId for planXml");
        check(ThrowsInvalid(() => QueryStoreService.Validate(new QueryStoreQueryArgs(connId, reqId, "SalesDb", "ranked", Statistic: "p95"))),
            "QueryStoreService.Validate rejects fabricated percentile statistics");
        check(ThrowsInvalid(() => QueryStoreService.Validate(new QueryStoreQueryArgs(connId, reqId, "SalesDb", "ranked", QueryId: 0))),
            "M4: QueryStoreService.Validate rejects non-positive queryId on ranked");
        check(ThrowsInvalid(() => QueryStoreService.Validate(new QueryStoreQueryArgs(connId, reqId, "SalesDb", "overview", PlanId: -5))),
            "M4: QueryStoreService.Validate rejects non-positive planId on overview");

        // 7. ActionService single write path for force/unforce/remove plan (script & validation, zero USE).
        var sql2022 = new ServerProfile(16, "16.0.4150.1", 3, "sa", false, false, true, 16);
        var azureDb = new ServerProfile(12, "12.0.2000.8", 5, "admin", false, false, false, 16);
        using (var actions22 = new ActionService(new FakeActionHost(sql2022)))
        {
            var dbTarget = new ObjectRefDto("database", Name: "SalesDb");
            var forceScript = await actions22.ScriptAsync(new ActionArgs("queryStoreForcePlan", connId, Guid.NewGuid().ToString(), dbTarget, QueryId: 42, PlanId: 107), CancellationToken.None);
            var unforceScript = await actions22.ScriptAsync(new ActionArgs("queryStoreUnforcePlan", connId, Guid.NewGuid().ToString(), dbTarget, QueryId: 42, PlanId: 107), CancellationToken.None);
            var removeScript = await actions22.ScriptAsync(new ActionArgs("queryStoreRemovePlan", connId, Guid.NewGuid().ToString(), dbTarget, QueryId: 42, PlanId: 107), CancellationToken.None);

            check(forceScript.Error is null && forceScript.Database == "SalesDb"
                && forceScript.Text!.Contains("EXEC sys.sp_query_store_force_plan @query_id = 42, @plan_id = 107;", StringComparison.Ordinal)
                && !forceScript.Text.Contains("USE [", StringComparison.OrdinalIgnoreCase),
                "ActionService scripts sp_query_store_force_plan without cross-DB USE");
            check(unforceScript.Error is null && unforceScript.Text!.Contains("EXEC sys.sp_query_store_unforce_plan @query_id = 42, @plan_id = 107;", StringComparison.Ordinal),
                "ActionService scripts sp_query_store_unforce_plan cleanly");
            check(removeScript.Error is null && removeScript.Text!.Contains("EXEC sys.sp_query_store_remove_plan @plan_id = 107;", StringComparison.Ordinal),
                "ActionService scripts sp_query_store_remove_plan cleanly");

            check(ThrowsInvalid(() => actions22.Validate(new ActionArgs("queryStoreForcePlan", connId, reqId, new ObjectRefDto("server"), QueryId: 42, PlanId: 107))),
                "ActionService rejects non-database target for Query Store plan actions");
            check(ThrowsInvalid(() => actions22.Validate(new ActionArgs("queryStoreForcePlan", connId, reqId, dbTarget, QueryId: 0, PlanId: 107))),
                "ActionService rejects non-positive queryId for Query Store plan actions");

            // M3: preflight checks ALTER/read-only without touching sys.database_query_store_options directly; state check is separate.
            check(!ActionService.QueryStorePreflightSql.Contains("sys.database_query_store_options", StringComparison.OrdinalIgnoreCase)
                && ActionService.QueryStoreStateCheckSql.Contains("sys.database_query_store_options", StringComparison.OrdinalIgnoreCase),
                "M3: QueryStorePreflightSql avoids sys.database_query_store_options so ALTER-only logins are not blocked by SQL error 297");

            // L3: Unicode line breaks (U+0085, U+2028, U+2029) stripped from header comment alongside CR/LF.
            var weirdDb = new ObjectRefDto("database", Name: "Sales\u2028Db\u2029Next\u0085Line");
            var weirdScript = await actions22.ScriptAsync(new ActionArgs("queryStoreForcePlan", connId, Guid.NewGuid().ToString(), weirdDb, QueryId: 1, PlanId: 2), CancellationToken.None);
            check(weirdScript.Error is null && weirdScript.Text is { } wt
                && !wt.Contains('\u2028') && !wt.Contains('\u2029') && !wt.Contains('\u0085'),
                "L3: BuildQueryStorePlanScript strips Unicode line separators (U+0085, U+2028, U+2029)");
        }

        // Azure SQL Database script works cleanly too (DB-scoped, no USE).
        using (var actionsAzure = new ActionService(new FakeActionHost(azureDb)))
        {
            var azureScript = await actionsAzure.ScriptAsync(new ActionArgs("queryStoreForcePlan", connId, Guid.NewGuid().ToString(), new ObjectRefDto("database", Name: "AppDb"), QueryId: 9, PlanId: 21), CancellationToken.None);
            check(azureScript.Error is null && azureScript.Text!.Contains("sp_query_store_force_plan @query_id = 9, @plan_id = 21", StringComparison.Ordinal),
                "ActionService scripts Query Store plan actions on Azure SQL Database");
        }

        // SQL 2014 refusal on ActionService.
        using (var actions14 = new ActionService(new FakeActionHost(sql2014)))
        {
            var exec14 = await actions14.ExecuteAsync(new ActionArgs("queryStoreForcePlan", connId, Guid.NewGuid().ToString(), new ObjectRefDto("database", Name: "LegacyDb"), QueryId: 1, PlanId: 2), CancellationToken.None);
            check(exec14.Error?.Code == "NOT_SUPPORTED", "ActionService refuses Query Store plan writes on SQL Server 2014");
        }

        // 8. Object Explorer Query Store views & state sublabels.
        check(QueryStoreListings.Views.Length == 5
            && QueryStoreListings.Views.Select(v => v.Id).SequenceEqual(["regressed", "topResource", "tracked", "forcedPlans", "overview"]),
            "Object Explorer Query Store exposes the 5 standard sub-items");
        check(QueryStoreListings.StateSublabel(0) == "Off" && QueryStoreListings.StateSublabel(1) == "Read Only"
            && QueryStoreListings.StateSublabel(2) == "Read Write" && QueryStoreListings.StateSublabel(3) == "Error"
            && QueryStoreListings.StateSublabel(null) is null,
            "QueryStoreListings maps actual_state codes to Read Write / Read Only / Off / Error badges");
    }
}
