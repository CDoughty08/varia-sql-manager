using Microsoft.Data.SqlClient;
using Varia.Backend.Actions;
using Varia.Backend.Explorer;
using Varia.Backend.QueryStore;

namespace Varia.Backend.Tests;

/// <summary>Offline checks for Query Store Dashboard (QOL-18):
/// SQL Server 2016 wait-stats gating, DB-scoped parameterized SQL linting (zero USE, zero CatalogSql.Builtins / HAS_PERMS_BY_NAME),
/// real DMV statistics (weighted avg, pooled stdev, wait-category rollups, single-plan wait last), 60-minute interval regression
/// overlap simulation across every minute of the hour, aggregate-first ranking before TOP, distinct-interval and plan truncation caps,
/// Object Explorer server-pool Query Store state, and ActionService script/execute routing for force/unforce/remove plan.</summary>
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

        // 3. Hard caps & window durations (16 MiB - 64 KiB UTF-8 envelope headroom; 2x UTF-16 SQL guard).
        check(QueryStoreSql.MaxQueries == 200 && QueryStoreSql.MaxIntervals == 100 && QueryStoreSql.MaxPlansPerQuery == 100
            && QueryStoreSql.MaxPlanXmlBytes == 16_711_680 && QueryStoreSql.MaxPlanXmlUtf16Bytes == 33_423_360,
            "Query Store hard caps are 200 queries, 100 plans, 100 intervals, and 16 MiB - 64 KiB Showplan XML UTF-8 envelope cap");
        check(QueryStoreSql.PlanXmlSql.Contains("33423360", StringComparison.Ordinal) && QueryStoreSql.PlanXmlSql.Contains("DATALENGTH", StringComparison.Ordinal),
            "PlanXmlSql guards UTF-16 byte length before loading Showplan XML");
        check(QueryStoreSql.WindowMinutes("5m") == 5 && QueryStoreSql.WindowMinutes("15m") == 15
            && QueryStoreSql.WindowMinutes("1h") == 60 && QueryStoreSql.WindowMinutes("24h") == 1440
            && QueryStoreSql.WindowMinutes("7d") == 10080 && QueryStoreSql.WindowMinutes("30d") == 43200,
            "Query Store time windows map to exact minute ranges");
        check(QueryStoreSql.HistoryWindowMinutes("5m") == 60 && QueryStoreSql.HistoryWindowMinutes("15m") == 360
            && QueryStoreSql.HistoryWindowMinutes("1h") == 1440 && QueryStoreSql.HistoryWindowMinutes("24h") == 10080
            && QueryStoreSql.HistoryWindowMinutes("7d") == 43200 && QueryStoreSql.HistoryWindowMinutes("30d") == 43200,
            "Query Store Regressed history baseline windows are longer than recent windows");

        // 4. Exhaustive SQL linting: every overview, ranked (all tracked filter shapes), detail, and planXml statement across 2016 & 2017+.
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
            var filters = view == "tracked"
                ? new[] { TrackedFilterKind.None, TrackedFilterKind.QueryId, TrackedFilterKind.SearchText }
                : new[] { TrackedFilterKind.None };
            foreach (var filter in filters)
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
                                try { _ = QueryStoreSql.RankedSql(view, metric, stat, waits, filter); }
                                catch (InvalidOperationException) { threw = true; }
                                if (!threw) lintFailures.Add($"ranked({view},{filter},{metric},{stat},waits=false) failed to throw");
                                continue;
                            }
                            var ranked = QueryStoreSql.RankedSql(view, metric, stat, waits, filter);
                            var problems = QueryStoreSql.Lint(ranked, waits, requireTopCap: true);
                            if (problems.Count > 0) lintFailures.Add($"ranked({view},{filter},{metric},{stat},waits={waits}): {string.Join(", ", problems)}");
                        }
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

        // ActionService preflight and state checks must also stay free of CatalogSql.Builtins and HAS_PERMS_BY_NAME.
        foreach (var (name, stmt) in new[] { ("QueryStorePreflightSql", ActionService.QueryStorePreflightSql), ("QueryStoreStateCheckSql", ActionService.QueryStoreStateCheckSql) })
        {
            var builtins = CatalogSql.Uses(stmt, CatalogSql.Builtins).Concat(CatalogSql.Uses(stmt, ["HAS_PERMS_BY_NAME("])).ToList();
            if (builtins.Count > 0) lintFailures.Add($"{name}: {string.Join(", ", builtins)}");
        }

        check(lintFailures.Count == 0, "all Query Store SQL statements pass DB-scoped, read-only, no-builtin, SQL 2016 wait-stats, and TOP cap lints"
            + (lintFailures.Count > 0 ? " [" + string.Join("; ", lintFailures.Take(5)) + "]" : ""));

        // 4b. Lint rejects banned metadata/permission built-ins (Item #6).
        check(QueryStoreSql.Lint(QueryStoreSql.Prologue + "SELECT DATABASEPROPERTYEX(d.name, N'Updateability') FROM sys.databases AS d;", true)
            .Any(p => p.Contains("DATABASEPROPERTYEX", StringComparison.OrdinalIgnoreCase)),
            "QueryStoreSql.Lint rejects DATABASEPROPERTYEX from CatalogSql.Builtins");
        check(QueryStoreSql.Lint(QueryStoreSql.Prologue + "SELECT HAS_PERMS_BY_NAME(NULL, N'DATABASE', N'ALTER');", true)
            .Any(p => p.Contains("HAS_PERMS_BY_NAME", StringComparison.OrdinalIgnoreCase)),
            "QueryStoreSql.Lint rejects HAS_PERMS_BY_NAME in read statements");
        check(QueryStoreSql.Lint("SELECT o.object_id FROM sys.objects o GROUP BY o.name;", true).Any(p => p.Contains("8120", StringComparison.Ordinal)),
            "QueryStoreSql.Lint rejects SQL Error 8120 GROUP BY omission");
        check(QueryStoreSql.Lint("SELECT * FROM a LEFT JOIN sys.query_store_runtime_stats rs ON a.id = rs.plan_id LEFT JOIN sys.query_store_runtime_stats_interval rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id;", true)
            .Any(p => p.Contains("chains LEFT JOIN", StringComparison.Ordinal)),
            "QueryStoreSql.Lint rejects chained LEFT JOIN runtime_stats -> runtime_stats_interval window leak");

        // 4c. PR #984 SQL correctness & performance invariants:
        // - Aggregate-first before TOP (no GROUP BY LEFT(qt.query_sql_text, 512)) and ROW_NUMBER ONLY for `last` (Item #13, Nit #1).
        var topResourceAvgSql = QueryStoreSql.RankedSql("topResource", "duration", "avg", supportsWaitStats: true);
        var topResourceLastSql = QueryStoreSql.RankedSql("topResource", "duration", "last", supportsWaitStats: true);
        var topResourceStdevSql = QueryStoreSql.RankedSql("topResource", "duration", "stdev", supportsWaitStats: true);
        var waitAvgSql = QueryStoreSql.RankedSql("topResource", "waitTime", "avg", supportsWaitStats: true);
        var waitStdevSql = QueryStoreSql.RankedSql("topResource", "waitTime", "stdev", supportsWaitStats: true);
        var waitLastSql = QueryStoreSql.RankedSql("topResource", "waitTime", "last", supportsWaitStats: true);
        var waitForcedSql = QueryStoreSql.RankedSql("forcedPlans", "waitTime", "avg", supportsWaitStats: true);
        var regressedDurationSql = QueryStoreSql.RankedSql("regressed", "duration", "avg", supportsWaitStats: true);
        var regressedWaitSql = QueryStoreSql.RankedSql("regressed", "waitTime", "avg", supportsWaitStats: true);
        var detailWaitSql = QueryStoreSql.DetailSql("waitTime", "avg", supportsWaitStats: true);
        var detailDurationSql = QueryStoreSql.DetailSql("duration", "avg", supportsWaitStats: true);

        check(!topResourceAvgSql.Contains("GROUP BY q.query_id", StringComparison.Ordinal)
            && !waitAvgSql.Contains("GROUP BY q.query_id", StringComparison.Ordinal)
            && !topResourceAvgSql.Contains("ROW_NUMBER()", StringComparison.Ordinal)
            && topResourceLastSql.Contains("ROW_NUMBER() OVER (PARTITION BY p.query_id ORDER BY rs.last_execution_time DESC, rsi.end_time DESC, rs.runtime_stats_interval_id DESC, rs.plan_id DESC)", StringComparison.Ordinal),
            "ranked queries aggregate by query_id before TOP/text join and compute ROW_NUMBER() with plan_id tiebreaker only for statistic=last");

        // - Wait Time sums categories per (plan, interval) first, aggregates waits and executions in independent
        //   query_id-grouped CTEs (wait_agg/exec_agg and recent_w/hist_w/recent_execs/hist_execs) before TOP (@top)
        //   with ZERO query or join hints (any join hint implicitly enables global FORCE ORDER, triggering Msg 8622 on
        //   internal system-view APPLY TVFs), never averages raw avg_query_wait_time_ms, and ranks `last` to a single plan.
        var allWaitSqls = new[] { waitAvgSql, waitStdevSql, waitLastSql, waitForcedSql, regressedWaitSql, detailWaitSql };
        check(waitAvgSql.Contains("GROUP BY p.query_id, ws.plan_id, ws.runtime_stats_interval_id", StringComparison.Ordinal)
            && !waitAvgSql.Contains("AVG(CONVERT(float, ws.avg_query_wait_time_ms))", StringComparison.Ordinal)
            && waitAvgSql.Contains(", wait_agg AS (", StringComparison.Ordinal)
            && waitAvgSql.Contains(", exec_agg AS (", StringComparison.Ordinal)
            && waitAvgSql.Contains("LEFT JOIN exec_agg AS e ON e.query_id = w.query_id", StringComparison.Ordinal)
            && waitStdevSql.Contains("LEFT JOIN exec_buckets AS eb", StringComparison.Ordinal)
            && regressedWaitSql.Contains(", recent_w AS (", StringComparison.Ordinal)
            && regressedWaitSql.Contains(", hist_w AS (", StringComparison.Ordinal)
            && regressedWaitSql.Contains(", recent_execs AS (", StringComparison.Ordinal)
            && regressedWaitSql.Contains(", hist_execs AS (", StringComparison.Ordinal)
            && regressedWaitSql.Contains("JOIN hist_w AS hw ON hw.query_id = rw.query_id", StringComparison.Ordinal)
            && regressedWaitSql.Contains("LEFT JOIN recent_execs AS re ON re.query_id = rw.query_id", StringComparison.Ordinal)
            && regressedWaitSql.Contains("LEFT JOIN hist_execs AS he ON he.query_id = rw.query_id", StringComparison.Ordinal)
            && allWaitSqls.All(sql =>
                !sql.Contains("OPTION (", StringComparison.OrdinalIgnoreCase)
                && !sql.Contains("LEFT HASH JOIN", StringComparison.OrdinalIgnoreCase)
                && !sql.Contains("INNER HASH JOIN", StringComparison.OrdinalIgnoreCase)
                && !sql.Contains("HASH JOIN", StringComparison.OrdinalIgnoreCase))
            && !detailWaitSql.Contains("AVG(CONVERT(float, ws.avg_query_wait_time_ms))", StringComparison.Ordinal)
            && QueryStoreSql.Lint(QueryStoreSql.Prologue + "MERGE dbo.T AS t USING dbo.S AS s ON t.Id = s.Id WHEN MATCHED THEN UPDATE SET t.X = s.X;", true)
                .Any(p => p.Contains("MERGE", StringComparison.OrdinalIgnoreCase)),
            "waitTime rolls up categories per (plan, interval), aggregates waits/execs in independent CTEs with zero query/join hints (avoiding Msg 8622), and Lint blocks MERGE");
        check(!waitLastSql.Contains("DENSE_RANK()", StringComparison.Ordinal)
            && waitLastSql.Contains("ROW_NUMBER() OVER (PARTITION BY wb.query_id ORDER BY wb.interval_end_time DESC, wb.runtime_stats_interval_id DESC, wb.plan_id DESC)", StringComparison.Ordinal),
            "waitTime statistic=last ranks down to a single plan via ROW_NUMBER (never DENSE_RANK summing multiple plans)");
        check(waitForcedSql.Contains("target_queries AS (SELECT p.query_id FROM sys.query_store_plan AS p WHERE p.is_forced_plan = 1 GROUP BY p.query_id)", StringComparison.Ordinal)
            && waitForcedSql.Contains("LEFT JOIN wait_agg AS w ON w.query_id = tq.query_id", StringComparison.Ordinal),
            "forcedPlans scopes stats to forced queries and preserves zero-wait forced plans via LEFT JOIN");

        // - Pooled StdDev weighted by count_executions (Item #5).
        check(topResourceStdevSql.Contains("SQRT(SUM(SQUARE(CONVERT(float, rs.stdev_duration)) * CONVERT(float, rs.count_executions)) / SUM(CONVERT(float, rs.count_executions)))", StringComparison.Ordinal)
            && !topResourceStdevSql.Contains("AVG(CONVERT(float, rs.stdev_duration))", StringComparison.Ordinal)
            && waitStdevSql.Contains("SQRT(", StringComparison.Ordinal) && waitStdevSql.Contains("wb.var_wait_ms", StringComparison.Ordinal),
            "StdDev uses execution-weighted pooled SQRT(SUM(SQUARE(stdev)*n)/SUM(n)) for both runtime and wait stats");
        var pooledExample = Math.Sqrt((1.0 * 1.0 * 1000 + 100.0 * 100.0 * 1) / 1001.0);
        check(pooledExample is > 3.30 and < 3.33, "pooled stdev for (1000@1ms, 1@100ms) is ~3.315 ms (not unweighted 50.5 ms)");

        // - Detail caps plans at TOP (101) and DISTINCT intervals via top_intervals CTE TOP (101) (Item #8).
        check(detailDurationSql.Contains("SELECT TOP (101) p.plan_id,", StringComparison.Ordinal)
            && detailDurationSql.Contains("WITH top_intervals AS (SELECT TOP (101) rsi.runtime_stats_interval_id, rsi.start_time, rsi.end_time", StringComparison.Ordinal),
            "DetailSql caps plans at TOP (101) and distinct intervals via top_intervals TOP (101)");

        // - Regressed 60-minute interval disjoint overlap simulation across ALL 60 minutes of the hour + max/last spike check (Item #2, H2).
        check(regressedDurationSql.Contains("rsi.start_time <= @end_utc AND rsi.end_time > @recent_start_utc", StringComparison.Ordinal)
            && regressedDurationSql.Contains("rsi.start_time < @recent_start_utc AND rsi.end_time > @hist_start_utc AND rsi.end_time <= @recent_start_utc", StringComparison.Ordinal),
            "RegressedSql uses strictly disjoint overlap predicates for recent vs completed baseline history");
        var anchorHour = new DateTimeOffset(2026, 12, 13, 13, 0, 0, TimeSpan.Zero);
        // Simulate a continuous 60-minute interval store spanning 61 days so 5m, 15m, 1h, 24h, 7d, and 30d all have full history.
        var intervals60m = Enumerable.Range(-61 * 24, 61 * 24 + 1)
            .Select(offset => (
                Id: offset + 61 * 24 + 1,
                Start: anchorHour.AddHours(offset),
                End: anchorHour.AddHours(offset + 1),
                MaxMs: offset >= -1 ? 50.0 : 5.0,
                LastMs: offset >= -1 ? 50.0 : 5.0))
            .ToArray();
        var emptyMinutes = new List<string>();
        var overlapMinutes = new List<string>();
        foreach (var w in QueryStoreSql.Windows)
        {
            for (var minute = 0; minute < 60; minute++)
            {
                var now = new DateTimeOffset(2026, 12, 13, 13, minute, 0, TimeSpan.Zero);
                var (endUtc, recentStartUtc, histStartUtc) = QueryStoreSql.RegressedBounds(w, now);
                var recentIds = intervals60m.Where(i => i.Start <= endUtc && i.End > recentStartUtc).Select(i => i.Id).ToHashSet();
                var histIds = intervals60m.Where(i => i.Start < recentStartUtc && i.End > histStartUtc && i.End <= recentStartUtc).Select(i => i.Id).ToHashSet();
                if (recentIds.Count == 0 || histIds.Count == 0) emptyMinutes.Add($"{w}@13:{minute:D2}(r={recentIds.Count},h={histIds.Count})");
                if (recentIds.Overlaps(histIds)) overlapMinutes.Add($"{w}@13:{minute:D2}");
            }
        }
        check(emptyMinutes.Count == 0 && overlapMinutes.Count == 0,
            "Regressed 60-minute interval overlap produces non-empty, strictly disjoint recent and history buckets for all 60/60 minutes across every window"
            + (emptyMinutes.Count > 0 ? " [empty: " + string.Join(", ", emptyMinutes.Take(5)) + "]" : "")
            + (overlapMinutes.Count > 0 ? " [overlap: " + string.Join(", ", overlapMinutes.Take(5)) + "]" : ""));

        // Disjoint history ensures max and last regressions detect a spike in a completed recent interval (13:10Z, 1h: hist={11..12}, recent={12..13, 13..14}).
        var (e10, r10, h10) = QueryStoreSql.RegressedBounds("1h", new DateTimeOffset(2026, 12, 13, 13, 10, 0, TimeSpan.Zero));
        var recent10 = intervals60m.Where(i => i.Start <= e10 && i.End > r10).ToList();
        var hist10 = intervals60m.Where(i => i.Start < r10 && i.End > h10 && i.End <= r10).ToList();
        check(recent10.Max(i => i.MaxMs) > hist10.Max(i => i.MaxMs)
            && recent10.OrderByDescending(i => i.End).First().LastMs > hist10.OrderByDescending(i => i.End).First().LastMs,
            "disjoint hist vs recent detects max and last regressions in the first half of the hour (13:10Z)");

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
            "QueryStoreService.Validate rejects non-positive queryId on ranked");
        check(ThrowsInvalid(() => QueryStoreService.Validate(new QueryStoreQueryArgs(connId, reqId, "SalesDb", "overview", PlanId: -5))),
            "QueryStoreService.Validate rejects non-positive planId on overview");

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

            check(!ActionService.QueryStorePreflightSql.Contains("sys.database_query_store_options", StringComparison.OrdinalIgnoreCase)
                && ActionService.QueryStoreStateCheckSql.Contains("sys.database_query_store_options", StringComparison.OrdinalIgnoreCase)
                && ActionService.QueryStoreStateCheckSql.Contains("readonly_reason", StringComparison.OrdinalIgnoreCase),
                "QueryStorePreflightSql avoids sys.database_query_store_options and QueryStoreStateCheckSql reads actual_state + readonly_reason");

            var weirdDb = new ObjectRefDto("database", Name: "Sales\u2028Db\u2029Next\u0085Line");
            var weirdScript = await actions22.ScriptAsync(new ActionArgs("queryStoreForcePlan", connId, Guid.NewGuid().ToString(), weirdDb, QueryId: 1, PlanId: 2), CancellationToken.None);
            check(weirdScript.Error is null && weirdScript.Text is { } wt
                && !wt.Contains('\u2028') && !wt.Contains('\u2029') && !wt.Contains('\u0085'),
                "BuildQueryStorePlanScript strips Unicode line separators (U+0085, U+2028, U+2029)");
        }

        using (var actionsAzure = new ActionService(new FakeActionHost(azureDb)))
        {
            var azureScript = await actionsAzure.ScriptAsync(new ActionArgs("queryStoreForcePlan", connId, Guid.NewGuid().ToString(), new ObjectRefDto("database", Name: "AppDb"), QueryId: 9, PlanId: 21), CancellationToken.None);
            check(azureScript.Error is null && azureScript.Text!.Contains("sp_query_store_force_plan @query_id = 9, @plan_id = 21", StringComparison.Ordinal),
                "ActionService scripts Query Store plan actions on Azure SQL Database");
        }

        using (var actions14 = new ActionService(new FakeActionHost(sql2014)))
        {
            var exec14 = await actions14.ExecuteAsync(new ActionArgs("queryStoreForcePlan", connId, Guid.NewGuid().ToString(), new ObjectRefDto("database", Name: "LegacyDb"), QueryId: 1, PlanId: 2), CancellationToken.None);
            check(exec14.Error?.Code == "NOT_SUPPORTED", "ActionService refuses Query Store plan writes on SQL Server 2014");
        }

        // Verify all QueryStoreWriteRefusal paths construct valid catalog error codes (NOT_SUPPORTED) without throwing.
        var catalog = ActionsCatalog.Current;
        var roErr = ActionService.QueryStoreWriteRefusal(catalog, "Sales\r\nDb", isReadOnly: true, actualState: null, readonlyReason: 0);
        var secErr = ActionService.QueryStoreWriteRefusal(catalog, "SalesDb", isReadOnly: false, actualState: 1, readonlyReason: 8 | 65536);
        var offErr = ActionService.QueryStoreWriteRefusal(catalog, "SalesDb", isReadOnly: false, actualState: 0, readonlyReason: 0);
        var modeRoErr = ActionService.QueryStoreWriteRefusal(catalog, "SalesDb", isReadOnly: false, actualState: 1, readonlyReason: 65536);
        var modeErrErr = ActionService.QueryStoreWriteRefusal(catalog, "SalesDb", isReadOnly: false, actualState: 3, readonlyReason: 0);
        var modeUnknownErr = ActionService.QueryStoreWriteRefusal(catalog, "SalesDb", isReadOnly: false, actualState: 4, readonlyReason: 0);
        var rwOk = ActionService.QueryStoreWriteRefusal(catalog, "SalesDb", isReadOnly: false, actualState: 2, readonlyReason: 0);
        var unknownOk = ActionService.QueryStoreWriteRefusal(catalog, "SalesDb", isReadOnly: false, actualState: null, readonlyReason: 0);
        check(roErr is { Code: "NOT_SUPPORTED", Retryable: false } && roErr.Message.Contains("read-only", StringComparison.OrdinalIgnoreCase)
            && !roErr.Message.Contains('\r') && !roErr.Message.Contains('\n')
            && secErr is { Code: "NOT_SUPPORTED", Retryable: false } && secErr.Message.Contains("secondary replica", StringComparison.OrdinalIgnoreCase)
            && offErr is { Code: "NOT_SUPPORTED", Retryable: false } && offErr.Message.Contains("Off", StringComparison.Ordinal)
            && modeRoErr is { Code: "NOT_SUPPORTED", Retryable: false } && modeRoErr.Message.Contains("Read Only", StringComparison.Ordinal)
            && modeErrErr is { Code: "NOT_SUPPORTED", Retryable: false } && modeErrErr.Message.Contains("Error", StringComparison.Ordinal)
            && modeUnknownErr is { Code: "NOT_SUPPORTED", Retryable: false } && modeUnknownErr.Message.Contains("not in Read Write mode", StringComparison.Ordinal)
            && rwOk is null && unknownOk is null,
            "QueryStoreWriteRefusal maps read-only/secondary/Off/ReadOnly/Error/unknown states to catalog-registered NOT_SUPPORTED with sanitized DB display");

        // 8. Object Explorer Query Store views, server-pool DatabaseState probe (Item #7), and state sublabels.
        check(QueryStoreListings.Views.Length == 5
            && QueryStoreListings.Views.Select(v => v.Id).SequenceEqual(["regressed", "topResource", "tracked", "forcedPlans", "overview"]),
            "Object Explorer Query Store exposes the 5 standard sub-items");
        check(QueryStoreListings.DatabaseStateSublabel(false, false) == "Off"
            && QueryStoreListings.DatabaseStateSublabel(true, false) == "On"
            && QueryStoreListings.DatabaseStateSublabel(true, true) == "Read Only",
            "QueryStoreListings derives On / Read Only / Off from sys.databases without opening a DB-scoped connection");
        check(!ExplorerQueries.DatabaseState(new SqlRender(12)).Contains("is_query_store_on", StringComparison.OrdinalIgnoreCase)
            && ExplorerQueries.DatabaseState(new SqlRender(13)).Contains("d.is_query_store_on", StringComparison.OrdinalIgnoreCase),
            "ExplorerQueries.DatabaseState reads d.is_query_store_on on the server pool gated to Band 13+");
        check(QueryStoreListings.StateSublabel(0) == "Off" && QueryStoreListings.StateSublabel(1) == "Read Only"
            && QueryStoreListings.StateSublabel(2) == "Read Write" && QueryStoreListings.StateSublabel(3) == "Error"
            && QueryStoreListings.StateSublabel(null) is null,
            "QueryStoreListings maps actual_state codes to Read Write / Read Only / Off / Error badges");
    }
}
