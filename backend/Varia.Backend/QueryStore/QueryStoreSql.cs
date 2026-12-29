using System.Text.RegularExpressions;
using Varia.Backend.Explorer;

namespace Varia.Backend.QueryStore;

/// <summary>Filter shape for the Tracked Queries view so each branch gets a constant SQL plan without catch-all OR scans.</summary>
internal enum TrackedFilterKind { None, QueryId, SearchText }

/// <summary>Constant, parameterized read-only T-SQL for Query Store Dashboard (QOL-18).
/// All statements run on a database-scoped pooled connection (never cross-DB USE) with LOCK_TIMEOUT 1000 and DEADLOCK_PRIORITY LOW,
/// avoiding lock-taking metadata built-ins (CatalogSql.Builtins, HAS_PERMS_BY_NAME).
/// Wait statistics (sys.query_store_wait_stats and wait_stats_capture_mode_desc) are strictly gated to SQL Server 2017+
/// (Major >= 14), Azure SQL Database (EngineEdition 5), and Azure SQL Managed Instance (EngineEdition 8).</summary>
internal static partial class QueryStoreSql
{
    public const string Prologue = OwnSql.Marker + "SET NOCOUNT ON; SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED; SET LOCK_TIMEOUT 1000; SET DEADLOCK_PRIORITY LOW;\n";

    /// <summary>The server's time, which every window is measured from: this machine's clock may be minutes off it.</summary>
    public const string ServerTimeSql = Prologue + "SELECT SYSDATETIMEOFFSET() AS server_time;";

    /// <summary>How far past the server's time a window ends. Query Store stamps executions from a clock that can run ahead of
    /// SYSDATETIMEOFFSET, so a window ending at exactly now would leave out the queries that ran last.</summary>
    public static readonly TimeSpan EndSlack = TimeSpan.FromMinutes(1);

    public const int MaxQueries = 200;
    public const int MaxIntervals = 100;
    public const int MaxPlansPerQuery = 100;
    /// <summary>16 MiB minus 64 KiB envelope headroom (matching activity.sessionPlan) so Protocol v2 frames never overflow.</summary>
    public const int MaxPlanXmlBytes = 16_711_680;
    /// <summary>UTF-16 DATALENGTH ceiling (2x MaxPlanXmlBytes) for server-side SQL guard before exact UTF-8 byte check in C#.</summary>
    public const int MaxPlanXmlUtf16Bytes = MaxPlanXmlBytes * 2;
    public const int MaxSqlPreviewChars = 512;
    public const int MaxSqlTextChars = 262_144;

    public static readonly string[] Views = ["regressed", "topResource", "tracked", "forcedPlans", "overview"];
    public static readonly string[] Windows = ["5m", "15m", "1h", "24h", "7d", "30d"];
    /// <summary>Windows supported by Regressed Queries: 7d compares against a 21d baseline (28d total lookback, fitting inside
    /// SQL Server's default 30-day STALE_QUERY_THRESHOLD_DAYS retention; 30d recent would compare against purged history).</summary>
    public static readonly string[] RegressedWindows = ["5m", "15m", "1h", "24h", "7d"];
    public static readonly string[] Metrics = ["duration", "cpuTime", "logicalReads", "logicalWrites", "physicalReads", "clrTime", "dop", "memory", "rowCount", "waitTime"];
    public static readonly string[] Statistics = ["total", "avg", "min", "max", "stdev", "last"];
    /// <summary>Wait Time exposes only Total and Avg (matching SSMS): summing per-category Min/Max/StdDev/Last across wait categories is not a real execution statistic.</summary>
    public static readonly string[] WaitStatistics = ["total", "avg"];

    public static IReadOnlyList<string> StatisticsFor(string metric) => metric == "waitTime" ? WaitStatistics : Statistics;

    /// <summary>SQL Server 2017+ (Major >= 14), Azure SQL Database (EngineEdition 5), and Azure SQL MI (EngineEdition 8).</summary>
    public static bool SupportsWaitStats(int major, int engineEdition) => engineEdition is 5 or 8 || major >= 14;

    /// <summary>Query Store exists from SQL Server 2016 (Major >= 13), Azure SQL DB (5), and Azure SQL MI (8).</summary>
    public static bool SupportsQueryStore(int major, int engineEdition, int band) => engineEdition is 5 or 8 || major >= 13 || band >= 13;

    public static int WindowMinutes(string? window) => window switch
    {
        "5m" => 5,
        "15m" => 15,
        "1h" => 60,
        "24h" => 1440,
        "7d" => 10080,
        "30d" => 43200,
        null or "" => 60,
        _ => throw new RequestException("INVALID_PARAMS", "Unknown Query Store time window.")
    };

    /// <summary>Baseline history duration (in minutes) compared against the selected recent window in Regressed Queries.
    /// Longer than the recent period so default 60-minute intervals always contain completed history at every minute of the hour,
    /// while keeping total lookback (recent + history &lt;= 28d for 7d) within SQL Server's default 30-day retention.</summary>
    public static int HistoryWindowMinutes(string? window) => window switch
    {
        "5m" => 60,
        "15m" => 360,
        "1h" => 1440,
        "24h" => 10080,
        "7d" => 30240,
        null or "" => 1440,
        _ => throw new RequestException("INVALID_PARAMS", "Regressed Queries supports windows up to 7d (30d baseline exceeds default 30-day Query Store retention).")
    };

    /// <summary>Computes (endUtc, recentStartUtc, histStartUtc) for Regressed Queries using an overlap recent window
    /// and a longer history baseline, widening the baseline to at least 2 * <paramref name="intervalLengthMinutes"/>
    /// when a store uses coarse intervals (e.g., INTERVAL_LENGTH_MINUTES = 1440).</summary>
    public static (DateTimeOffset EndUtc, DateTimeOffset RecentStartUtc, DateTimeOffset HistStartUtc) RegressedBounds(
        string? window, DateTimeOffset nowUtc, int? intervalLengthMinutes = null)
    {
        var recentStart = nowUtc.AddMinutes(-WindowMinutes(window));
        var historyMinutes = HistoryWindowMinutes(window);
        if (intervalLengthMinutes is > 0 and <= 10080)
            historyMinutes = Math.Max(historyMinutes, 2 * intervalLengthMinutes.Value);
        var histStart = recentStart.AddMinutes(-historyMinutes);
        return (nowUtc, recentStart, histStart);
    }

    private sealed record MetricColumns(string BaseName, double Scale, bool IsWaitStats = false);

    private static MetricColumns MetricOf(string metric, bool supportsWaitStats)
    {
        if (metric == "waitTime")
        {
            if (!supportsWaitStats) throw new InvalidOperationException("waitTime is not supported on SQL Server 2016.");
            return new("query_wait_time_ms", 1.0, IsWaitStats: true);
        }
        return metric switch
        {
            "duration" => new("duration", 0.001),
            "cpuTime" => new("cpu_time", 0.001),
            "logicalReads" => new("logical_io_reads", 1.0),
            "logicalWrites" => new("logical_io_writes", 1.0),
            "physicalReads" => new("physical_io_reads", 1.0),
            "clrTime" => new("clr_time", 0.001),
            "dop" => new("dop", 1.0),
            "memory" => new("query_max_used_memory", 8.0),
            "rowCount" => new("rowcount", 1.0),
            _ => throw new RequestException("INVALID_PARAMS", "Unknown Query Store metric.")
        };
    }

    private static string ScaleLiteral(double scale) => scale switch
    {
        0.001 => " * 0.001",
        8.0 => " * 8.0",
        _ => ""
    };

    private static string RuntimeMetricCol(MetricColumns m, string statistic, string alias) => statistic switch
    {
        "total" or "avg" => $"{alias}.avg_{m.BaseName}",
        "min" => $"{alias}.min_{m.BaseName}",
        "max" => $"{alias}.max_{m.BaseName}",
        "stdev" => $"{alias}.stdev_{m.BaseName}",
        "last" => $"{alias}.last_{m.BaseName}",
        _ => throw new RequestException("INVALID_PARAMS", "Unknown Query Store statistic.")
    };

    /// <summary>Aggregates real DMV statistics from a window-scoped runtime stats rowset.
    /// Uses execution-weighted averages and pooled standard deviation (SQRT(SUM(SQUARE(stdev)*n)/SUM(n)));
    /// `rn = 1` is computed only when `statistic == "last"`.</summary>
    private static string RuntimeStatExpr(MetricColumns m, string statistic, string alias)
    {
        var scale = ScaleLiteral(m.Scale);
        return statistic switch
        {
            "total" => $"SUM(CONVERT(float, {alias}.count_executions) * CONVERT(float, {alias}.avg_{m.BaseName})){scale}",
            "avg" => $"(CASE WHEN SUM(CONVERT(float, {alias}.count_executions)) > 0 THEN SUM(CONVERT(float, {alias}.count_executions) * CONVERT(float, {alias}.avg_{m.BaseName})) / SUM(CONVERT(float, {alias}.count_executions)) ELSE 0.0 END){scale}",
            "min" => $"MIN(CONVERT(float, {alias}.min_{m.BaseName})){scale}",
            "max" => $"MAX(CONVERT(float, {alias}.max_{m.BaseName})){scale}",
            "stdev" => $"(CASE WHEN SUM(CONVERT(float, {alias}.count_executions)) > 0 THEN SQRT(SUM(SQUARE(CONVERT(float, {alias}.stdev_{m.BaseName})) * CONVERT(float, {alias}.count_executions)) / SUM(CONVERT(float, {alias}.count_executions))) ELSE 0.0 END){scale}",
            "last" => $"MAX(CASE WHEN {alias}.rn = 1 THEN CONVERT(float, {alias}.last_{m.BaseName}) END){scale}",
            _ => throw new RequestException("INVALID_PARAMS", "Unknown Query Store statistic.")
        };
    }

    private static string MetricSelectCols(MetricColumns m, string alias) =>
        $"{alias}.avg_{m.BaseName}, {alias}.min_{m.BaseName}, {alias}.max_{m.BaseName}, {alias}.stdev_{m.BaseName}, {alias}.last_{m.BaseName}";

    /// <summary>Batch 1: Database read-only/snapshot state (no DATABASEPROPERTYEX or HAS_PERMS_BY_NAME) + Query Store options + summary counts. DB-scoped only.</summary>
    public static string OverviewSql(int band, bool supportsWaitStats)
    {
        _ = band;
        var waitCol = supportsWaitStats ? "o.wait_stats_capture_mode_desc" : "CONVERT(nvarchar(60), NULL)";
        return Prologue
            + "SELECT CONVERT(bit, CASE WHEN d.is_read_only = 1 OR d.is_in_standby = 1 OR d.source_database_id IS NOT NULL THEN 1 ELSE 0 END) AS is_read_only "
            + "FROM sys.databases AS d WHERE d.database_id = DB_ID();\n"
            + "SELECT TOP (1) o.actual_state, o.actual_state_desc, o.desired_state, o.desired_state_desc, "
            + "o.readonly_reason, o.current_storage_size_mb, o.max_storage_size_mb, o.flush_interval_seconds, "
            + "o.interval_length_minutes, o.stale_query_threshold_days, o.max_plans_per_query, "
            + "o.query_capture_mode_desc, o.size_based_cleanup_mode_desc, " + waitCol + " "
            + "FROM sys.database_query_store_options AS o;\n"
            + "SELECT "
            + "(SELECT COUNT_BIG(*) FROM sys.query_store_query) AS total_queries, "
            + "(SELECT COUNT_BIG(*) FROM sys.query_store_plan) AS total_plans, "
            + "(SELECT COUNT_BIG(*) FROM sys.query_store_plan WHERE is_forced_plan = 1) AS forced_plans, "
            + "(SELECT COUNT_BIG(*) FROM sys.query_store_plan WHERE is_forced_plan = 1 AND force_failure_count > 0) AS failed_forced_plans;";
    }

    /// <summary>Correlated OUTER APPLY fetching plan counts and force flags for the <= 201 ranked queries in `agg`.
    /// Avoids referencing `agg` twice (which caused SQL Server to execute the ranked aggregate and TOP sort twice).</summary>
    private const string PlansOuterApply =
        "OUTER APPLY ("
        + "SELECT COUNT(DISTINCT p.plan_id) AS plan_count, "
        + "CONVERT(bit, MAX(CONVERT(int, p.is_forced_plan))) AS has_forced_plan, "
        + "CONVERT(bit, MAX(CASE WHEN p.is_forced_plan = 1 AND p.force_failure_count > 0 THEN 1 ELSE 0 END)) AS has_force_failure "
        + "FROM sys.query_store_plan AS p "
        + "WHERE p.query_id = agg.query_id"
        + ") AS plans ";

    private const string RuntimeWindowPredicate =
        "rsi.start_time <= @end_utc AND rsi.end_time > @start_utc AND rs.last_execution_time >= @start_utc AND rs.first_execution_time <= @end_utc";

    private const string WaitWindowPredicate =
        "rsi.start_time <= @end_utc AND rsi.end_time > @start_utc";

    /// <summary>Ranked queries for Regressed, Top Resource, Tracked, or Forced Plans views (TOP (@top) capped <= 201).
    /// Aggregates strictly by query_id and takes TOP (@top) BEFORE joining query text, objects, schemas, and plan flags.</summary>
    public static string RankedSql(string view, string metric, string statistic, bool supportsWaitStats, TrackedFilterKind trackedFilter = TrackedFilterKind.None)
    {
        var m = MetricOf(metric, supportsWaitStats);
        if (view == "regressed") return RegressedSql(m, statistic);
        if (m.IsWaitStats) return RankedWaitStatsSql(view, statistic, trackedFilter);
        if (view is not ("topResource" or "forcedPlans" or "tracked"))
            throw new RequestException("INVALID_PARAMS", "Unknown Query Store view.");

        var metricExpr = RuntimeStatExpr(m, statistic, "rs");
        var metricCol = RuntimeMetricCol(m, statistic, "rs");
        var rnCol = statistic == "last"
            ? ", ROW_NUMBER() OVER (PARTITION BY p.query_id ORDER BY rs.last_execution_time DESC, rsi.end_time DESC, rs.runtime_stats_interval_id DESC, rs.plan_id DESC) AS rn "
            : " ";

        var useTargets = view == "forcedPlans" || (view == "tracked" && trackedFilter != TrackedFilterKind.None);
        var targetsCte = view == "forcedPlans"
            ? "target_queries AS (SELECT p.query_id FROM sys.query_store_plan AS p WHERE p.is_forced_plan = 1 GROUP BY p.query_id), "
            : view == "tracked" && trackedFilter == TrackedFilterKind.QueryId
                ? "target_queries AS (SELECT q.query_id FROM sys.query_store_query AS q WHERE q.query_id = @query_id), "
                : view == "tracked" && trackedFilter == TrackedFilterKind.SearchText
                    ? "target_queries AS (SELECT q.query_id FROM sys.query_store_query AS q JOIN sys.query_store_query_text AS qt ON qt.query_text_id = q.query_text_id WHERE qt.query_sql_text LIKE N'%' + @search + N'%' ESCAPE N'\\'), "
                    : "";

        var scopedTargetJoin = useTargets ? "JOIN target_queries AS tq ON tq.query_id = p.query_id " : "";
        var aggCte = useTargets
            ? "agg AS ("
              + "SELECT TOP (@top) tq.query_id, "
              + "ISNULL(SUM(rs.count_executions), 0) AS executions, "
              + "ISNULL(" + metricExpr + ", 0.0) AS metric_value, "
              + "MAX(rs.last_execution_time) AS last_execution_time "
              + "FROM target_queries AS tq "
              + "LEFT JOIN scoped_rs AS rs ON rs.query_id = tq.query_id "
              + "GROUP BY tq.query_id "
              + "ORDER BY metric_value DESC, tq.query_id ASC)"
            : "agg AS ("
              + "SELECT TOP (@top) rs.query_id, "
              + "SUM(rs.count_executions) AS executions, "
              + "ISNULL(" + metricExpr + ", 0.0) AS metric_value, "
              + "MAX(rs.last_execution_time) AS last_execution_time "
              + "FROM scoped_rs AS rs "
              + "GROUP BY rs.query_id "
              + "ORDER BY metric_value DESC, rs.query_id ASC)";

        return Prologue
            + "WITH " + targetsCte
            + "scoped_rs AS ("
            + "SELECT p.query_id, rs.count_executions, rs.last_execution_time, " + metricCol + rnCol
            + "FROM sys.query_store_plan AS p "
            + scopedTargetJoin
            + "JOIN sys.query_store_runtime_stats AS rs ON rs.plan_id = p.plan_id "
            + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id "
            + "WHERE " + RuntimeWindowPredicate
            + "), "
            + aggCte + " "
            + "SELECT "
            + "q.query_id, q.object_id, "
            + "CASE WHEN o.object_id IS NOT NULL AND s.name IS NOT NULL THEN s.name + N'.' + o.name ELSE NULL END AS object_name, "
            + "CONVERT(nvarchar(512), LEFT(qt.query_sql_text, 512)) AS sql_preview, "
            + "agg.executions, "
            + "agg.metric_value, "
            + "CONVERT(float, NULL) AS recent_value, "
            + "CONVERT(float, NULL) AS history_value, "
            + "CONVERT(float, NULL) AS regression_delta, "
            + "ISNULL(plans.plan_count, 0) AS plan_count, "
            + "ISNULL(plans.has_forced_plan, CONVERT(bit, 0)) AS has_forced_plan, "
            + "ISNULL(plans.has_force_failure, CONVERT(bit, 0)) AS has_force_failure, "
            + "agg.last_execution_time "
            + "FROM agg "
            + "JOIN sys.query_store_query AS q ON q.query_id = agg.query_id "
            + "JOIN sys.query_store_query_text AS qt ON qt.query_text_id = q.query_text_id "
            + PlansOuterApply
            + "LEFT JOIN sys.objects AS o ON o.object_id = q.object_id AND q.object_id <> 0 "
            + "LEFT JOIN sys.schemas AS s ON s.schema_id = o.schema_id "
            + "ORDER BY agg.metric_value DESC, q.query_id ASC;";
    }

    private static string RankedWaitStatsSql(string view, string statistic, TrackedFilterKind trackedFilter)
    {
        if (view is not ("topResource" or "forcedPlans" or "tracked"))
            throw new RequestException("INVALID_PARAMS", "Unknown Query Store view.");
        if (statistic is not ("total" or "avg"))
            throw new RequestException("INVALID_PARAMS", "Wait Time supports only Total and Avg statistics.");

        var useTargets = view == "forcedPlans" || (view == "tracked" && trackedFilter != TrackedFilterKind.None);
        var targetsCte = view == "forcedPlans"
            ? "target_queries AS (SELECT p.query_id FROM sys.query_store_plan AS p WHERE p.is_forced_plan = 1 GROUP BY p.query_id), "
            : view == "tracked" && trackedFilter == TrackedFilterKind.QueryId
                ? "target_queries AS (SELECT q.query_id FROM sys.query_store_query AS q WHERE q.query_id = @query_id), "
                : view == "tracked" && trackedFilter == TrackedFilterKind.SearchText
                    ? "target_queries AS (SELECT q.query_id FROM sys.query_store_query AS q JOIN sys.query_store_query_text AS qt ON qt.query_text_id = q.query_text_id WHERE qt.query_sql_text LIKE N'%' + @search + N'%' ESCAPE N'\\'), "
                    : "";
        var targetJoin = useTargets ? "JOIN target_queries AS tq ON tq.query_id = p.query_id " : "";

        // Single-pass hint-free UNION ALL + GROUP BY query_id: aggregates wait time (across all wait categories and
        // execution types) and execution counts (across all execution types) together without ever joining two
        // separate aggregates (eliminating correlated nested-loop scans and requiring zero query/join hints).
        var targetSeedBranch = useTargets
            ? " UNION ALL SELECT tq.query_id, CONVERT(float, 0.0) AS wait_ms, CONVERT(bigint, 0) AS executions, CONVERT(datetimeoffset(7), NULL) AS last_execution_time FROM target_queries AS tq"
            : "";

        var combinedCte = "combined AS ("
            + "SELECT p.query_id, CONVERT(float, ws.total_query_wait_time_ms) AS wait_ms, CONVERT(bigint, 0) AS executions, CONVERT(datetimeoffset(7), NULL) AS last_execution_time "
            + "FROM sys.query_store_plan AS p "
            + targetJoin
            + "JOIN sys.query_store_wait_stats AS ws ON ws.plan_id = p.plan_id "
            + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = ws.runtime_stats_interval_id "
            + "WHERE " + WaitWindowPredicate + " "
            + "UNION ALL "
            + "SELECT p.query_id, CONVERT(float, 0.0) AS wait_ms, rs.count_executions AS executions, rs.last_execution_time "
            + "FROM sys.query_store_plan AS p "
            + targetJoin
            + "JOIN sys.query_store_runtime_stats AS rs ON rs.plan_id = p.plan_id "
            + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id "
            + "WHERE " + WaitWindowPredicate
            + targetSeedBranch + ")";

        var metricExpr = statistic == "avg"
            ? "CASE WHEN SUM(u.executions) > 0 THEN SUM(u.wait_ms) / CONVERT(float, SUM(u.executions)) ELSE 0.0 END"
            : "SUM(u.wait_ms)";
        var havingClause = useTargets ? "" : "HAVING SUM(u.wait_ms) > 0.0 ";

        var aggCte = ", agg AS ("
            + "SELECT TOP (@top) u.query_id, "
            + "SUM(u.executions) AS executions, "
            + metricExpr + " AS metric_value, "
            + "MAX(u.last_execution_time) AS last_execution_time "
            + "FROM combined AS u "
            + "GROUP BY u.query_id "
            + havingClause
            + "ORDER BY metric_value DESC, u.query_id ASC)";

        return Prologue
            + "WITH " + targetsCte
            + combinedCte
            + aggCte + " "
            + "SELECT "
            + "q.query_id, q.object_id, "
            + "CASE WHEN o.object_id IS NOT NULL AND s.name IS NOT NULL THEN s.name + N'.' + o.name ELSE NULL END AS object_name, "
            + "CONVERT(nvarchar(512), LEFT(qt.query_sql_text, 512)) AS sql_preview, "
            + "agg.executions, "
            + "agg.metric_value, "
            + "CONVERT(float, NULL) AS recent_value, "
            + "CONVERT(float, NULL) AS history_value, "
            + "CONVERT(float, NULL) AS regression_delta, "
            + "ISNULL(plans.plan_count, 0) AS plan_count, "
            + "ISNULL(plans.has_forced_plan, CONVERT(bit, 0)) AS has_forced_plan, "
            + "ISNULL(plans.has_force_failure, CONVERT(bit, 0)) AS has_force_failure, "
            + "agg.last_execution_time "
            + "FROM agg "
            + "JOIN sys.query_store_query AS q ON q.query_id = agg.query_id "
            + "JOIN sys.query_store_query_text AS qt ON qt.query_text_id = q.query_text_id "
            + PlansOuterApply
            + "LEFT JOIN sys.objects AS o ON o.object_id = q.object_id AND q.object_id <> 0 "
            + "LEFT JOIN sys.schemas AS s ON s.schema_id = o.schema_id "
            + "ORDER BY agg.metric_value DESC, q.query_id ASC;";
    }

    private static string RegressedSql(MetricColumns m, string statistic)
    {
        // Strictly disjoint overlap predicates: recent = intervals overlapping [@recent_start_utc, @end_utc] (end_time > @recent_start_utc);
        // history = completed intervals ending in (@eff_hist_start_utc, @recent_start_utc] (end_time <= @recent_start_utc).
        // Inside the same batch, @eff_hist_start_utc widens @hist_start_utc to at least 2 * interval_length_minutes from
        // sys.database_query_store_options so even coarse stores (such as INTERVAL_LENGTH_MINUTES = 1440) always contain
        // >= 1 completed history interval across all 1,440 minutes of the day while keeping recent and history strictly disjoint.
        const string effHistPrologue =
            "DECLARE @eff_hist_start_utc datetimeoffset(7) = @hist_start_utc;\n"
            + "SELECT TOP (1) @eff_hist_start_utc = CASE "
            + "WHEN o.interval_length_minutes IS NOT NULL AND o.interval_length_minutes > 0 AND o.interval_length_minutes <= 10080 "
            + "AND 2 * CONVERT(int, o.interval_length_minutes) > DATEDIFF(minute, @hist_start_utc, @recent_start_utc) "
            + "THEN DATEADD(minute, -2 * CONVERT(int, o.interval_length_minutes), @recent_start_utc) "
            + "ELSE @hist_start_utc END "
            + "FROM sys.database_query_store_options AS o;\n";
        const string recentWaitWhere = "rsi.start_time <= @end_utc AND rsi.end_time > @recent_start_utc";
        const string histWaitWhere = "rsi.start_time < @recent_start_utc AND rsi.end_time > @eff_hist_start_utc AND rsi.end_time <= @recent_start_utc";
        const string recentRuntimeWhere = recentWaitWhere + " AND rs.last_execution_time >= @recent_start_utc AND rs.first_execution_time <= @end_utc";
        const string histRuntimeWhere = histWaitWhere;

        if (m.IsWaitStats)
        {
            if (statistic is not ("total" or "avg"))
                throw new RequestException("INVALID_PARAMS", "Wait Time supports only Total and Avg statistics.");

            // Single-pass hint-free UNION ALL + GROUP BY query_id across both recent and baseline history windows:
            // scans wait_stats once and runtime_stats once over [@eff_hist_start_utc, @end_utc], partitioning rows into
            // strictly disjoint recent (end_time > @recent_start_utc) vs completed history (end_time <= @recent_start_utc)
            // buckets without ever joining separate aggregate CTEs.
            string recentValExpr, histValExpr;
            if (statistic == "avg")
            {
                recentValExpr = "CASE WHEN pq.r_execs > 0 THEN pq.r_wait_ms / CONVERT(float, pq.r_execs) ELSE 0.0 END";
                histValExpr = "CASE WHEN pq.h_execs > 0 THEN pq.h_wait_ms / CONVERT(float, pq.h_execs) ELSE 0.0 END";
            }
            else
            {
                // SSMS additional-workload baseline: compare recent total wait against hist avg wait * recent executions.
                recentValExpr = "pq.r_wait_ms";
                histValExpr = "CASE WHEN pq.h_execs > 0 AND pq.r_execs > 0 THEN (pq.h_wait_ms / CONVERT(float, pq.h_execs)) * CONVERT(float, pq.r_execs) ELSE pq.h_wait_ms END";
            }

            return Prologue
                + effHistPrologue
                + "WITH combined AS ("
                + "SELECT p.query_id, "
                + "CASE WHEN rsi.end_time > @recent_start_utc THEN CONVERT(float, ws.total_query_wait_time_ms) ELSE CONVERT(float, 0.0) END AS r_wait_ms, "
                + "CASE WHEN rsi.start_time < @recent_start_utc AND rsi.end_time <= @recent_start_utc THEN CONVERT(float, ws.total_query_wait_time_ms) ELSE CONVERT(float, 0.0) END AS h_wait_ms, "
                + "CONVERT(bigint, 0) AS r_execs, "
                + "CONVERT(bigint, 0) AS h_execs, "
                + "CONVERT(datetimeoffset(7), NULL) AS last_execution_time "
                + "FROM sys.query_store_plan AS p "
                + "JOIN sys.query_store_wait_stats AS ws ON ws.plan_id = p.plan_id "
                + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = ws.runtime_stats_interval_id "
                + "WHERE rsi.start_time <= @end_utc AND rsi.end_time > @eff_hist_start_utc "
                + "UNION ALL "
                + "SELECT p.query_id, "
                + "CONVERT(float, 0.0) AS r_wait_ms, "
                + "CONVERT(float, 0.0) AS h_wait_ms, "
                + "CASE WHEN rsi.end_time > @recent_start_utc THEN rs.count_executions ELSE CONVERT(bigint, 0) END AS r_execs, "
                + "CASE WHEN rsi.start_time < @recent_start_utc AND rsi.end_time <= @recent_start_utc THEN rs.count_executions ELSE CONVERT(bigint, 0) END AS h_execs, "
                + "CASE WHEN rsi.end_time > @recent_start_utc THEN rs.last_execution_time ELSE CONVERT(datetimeoffset(7), NULL) END AS last_execution_time "
                + "FROM sys.query_store_plan AS p "
                + "JOIN sys.query_store_runtime_stats AS rs ON rs.plan_id = p.plan_id "
                + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id "
                + "WHERE rsi.start_time <= @end_utc AND rsi.end_time > @eff_hist_start_utc"
                + "), per_query AS ("
                + "SELECT c.query_id, "
                + "SUM(c.r_wait_ms) AS r_wait_ms, SUM(c.h_wait_ms) AS h_wait_ms, "
                + "SUM(c.r_execs) AS r_execs, SUM(c.h_execs) AS h_execs, "
                + "MAX(c.last_execution_time) AS last_execution_time "
                + "FROM combined AS c "
                + "GROUP BY c.query_id "
                + "HAVING SUM(c.r_wait_ms) > 0.0 AND SUM(c.h_wait_ms) > 0.0"
                + "), compared AS ("
                + "SELECT pq.query_id, pq.r_execs AS executions, pq.last_execution_time, "
                + recentValExpr + " AS recent_val, " + histValExpr + " AS hist_val "
                + "FROM per_query AS pq"
                + "), agg AS ("
                + "SELECT TOP (@top) c.query_id, c.executions, c.last_execution_time, c.recent_val, c.hist_val, (c.recent_val - c.hist_val) AS regression_delta "
                + "FROM compared AS c "
                + "WHERE c.recent_val > c.hist_val "
                + "ORDER BY regression_delta DESC, c.query_id ASC"
                + ") "
                + "SELECT "
                + "q.query_id, q.object_id, "
                + "CASE WHEN o.object_id IS NOT NULL AND s.name IS NOT NULL THEN s.name + N'.' + o.name ELSE NULL END AS object_name, "
                + "CONVERT(nvarchar(512), LEFT(qt.query_sql_text, 512)) AS sql_preview, "
                + "agg.executions, agg.recent_val AS metric_value, agg.recent_val AS recent_value, agg.hist_val AS history_value, "
                + "agg.regression_delta, "
                + "ISNULL(plans.plan_count, 0) AS plan_count, ISNULL(plans.has_forced_plan, CONVERT(bit, 0)) AS has_forced_plan, ISNULL(plans.has_force_failure, CONVERT(bit, 0)) AS has_force_failure, "
                + "agg.last_execution_time "
                + "FROM agg "
                + "JOIN sys.query_store_query AS q ON q.query_id = agg.query_id "
                + "JOIN sys.query_store_query_text AS qt ON qt.query_text_id = q.query_text_id "
                + PlansOuterApply
                + "LEFT JOIN sys.objects AS o ON o.object_id = q.object_id AND q.object_id <> 0 "
                + "LEFT JOIN sys.schemas AS s ON s.schema_id = o.schema_id "
                + "ORDER BY agg.regression_delta DESC, q.query_id ASC;";
        }

        var metricCol = RuntimeMetricCol(m, statistic, "rs");
        var rnCol = statistic == "last"
            ? ", ROW_NUMBER() OVER (PARTITION BY p.query_id ORDER BY rs.last_execution_time DESC, rsi.end_time DESC, rs.runtime_stats_interval_id DESC, rs.plan_id DESC) AS rn "
            : " ";
        var recentExpr = RuntimeStatExpr(m, statistic, "rs");
        // For `total`, compare recent total against history average * recent executions (SSMS additional-workload formula)
        // so comparing a shorter recent window (e.g., 1h) against a longer history window (e.g., 24h) is scale-invariant.
        var histExpr = statistic == "total" ? RuntimeStatExpr(m, "avg", "rs") : recentExpr;
        var histCompareVal = statistic == "total" ? "(hist.val * CONVERT(float, recent.executions))" : "hist.val";

        return Prologue
            + effHistPrologue
            + "WITH recent_rs AS ("
            + "SELECT p.query_id, rs.count_executions, rs.last_execution_time, " + metricCol + rnCol
            + "FROM sys.query_store_plan AS p "
            + "JOIN sys.query_store_runtime_stats AS rs ON rs.plan_id = p.plan_id "
            + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id "
            + "WHERE " + recentRuntimeWhere
            + "), recent AS ("
            + "SELECT rs.query_id, SUM(rs.count_executions) AS executions, " + recentExpr + " AS val, MAX(rs.last_execution_time) AS last_execution_time "
            + "FROM recent_rs AS rs GROUP BY rs.query_id"
            + "), hist_rs AS ("
            + "SELECT p.query_id, rs.count_executions, " + metricCol + rnCol
            + "FROM sys.query_store_plan AS p "
            + "JOIN sys.query_store_runtime_stats AS rs ON rs.plan_id = p.plan_id "
            + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id "
            + "WHERE " + histRuntimeWhere
            + "), hist AS ("
            + "SELECT rs.query_id, " + histExpr + " AS val "
            + "FROM hist_rs AS rs GROUP BY rs.query_id"
            + "), agg AS ("
            + "SELECT TOP (@top) recent.query_id, recent.executions, recent.val AS recent_val, " + histCompareVal + " AS hist_val, "
            + "(recent.val - " + histCompareVal + ") AS regression_delta, recent.last_execution_time "
            + "FROM recent "
            + "JOIN hist ON hist.query_id = recent.query_id "
            + "WHERE recent.val > " + histCompareVal + " "
            + "ORDER BY regression_delta DESC, recent.query_id ASC"
            + ") "
            + "SELECT "
            + "q.query_id, q.object_id, "
            + "CASE WHEN o.object_id IS NOT NULL AND s.name IS NOT NULL THEN s.name + N'.' + o.name ELSE NULL END AS object_name, "
            + "CONVERT(nvarchar(512), LEFT(qt.query_sql_text, 512)) AS sql_preview, "
            + "agg.executions, agg.recent_val AS metric_value, agg.recent_val AS recent_value, agg.hist_val AS history_value, "
            + "agg.regression_delta, "
            + "ISNULL(plans.plan_count, 0) AS plan_count, ISNULL(plans.has_forced_plan, CONVERT(bit, 0)) AS has_forced_plan, ISNULL(plans.has_force_failure, CONVERT(bit, 0)) AS has_force_failure, "
            + "agg.last_execution_time "
            + "FROM agg "
            + "JOIN sys.query_store_query AS q ON q.query_id = agg.query_id "
            + "JOIN sys.query_store_query_text AS qt ON qt.query_text_id = q.query_text_id "
            + PlansOuterApply
            + "LEFT JOIN sys.objects AS o ON o.object_id = q.object_id AND q.object_id <> 0 "
            + "LEFT JOIN sys.schemas AS s ON s.schema_id = o.schema_id "
            + "ORDER BY agg.regression_delta DESC, q.query_id ASC;";
    }

    /// <summary>Selected query detail: 1) query text (bounded), 2) its plans (TOP 101 to detect truncation at 100),
    /// 3) all (interval, plan) points for the latest <= 101 DISTINCT intervals (detects truncation at 100 intervals).</summary>
    public static string DetailSql(string metric, string statistic, bool supportsWaitStats)
    {
        var m = MetricOf(metric, supportsWaitStats);
        if (m.IsWaitStats && statistic is not ("total" or "avg"))
            throw new RequestException("INVALID_PARAMS", "Wait Time supports only Total and Avg statistics.");
        var extraMetricCols = m.IsWaitStats || m.BaseName is "duration" or "cpu_time" or "logical_io_reads"
            ? ""
            : ", " + MetricSelectCols(m, "rs");
        var baseMetricCols = "rs.avg_duration, rs.min_duration, rs.max_duration, rs.stdev_duration, rs.last_duration, "
            + "rs.avg_cpu_time, rs.min_cpu_time, rs.max_cpu_time, rs.stdev_cpu_time, rs.last_cpu_time, "
            + "rs.avg_logical_io_reads, rs.min_logical_io_reads, rs.max_logical_io_reads, rs.stdev_logical_io_reads, rs.last_logical_io_reads";

        var planRnCol = !m.IsWaitStats && statistic == "last"
            ? ", ROW_NUMBER() OVER (PARTITION BY rs.plan_id ORDER BY rs.last_execution_time DESC, rsi.end_time DESC, rs.runtime_stats_interval_id DESC) AS rn "
            : " ";
        var intRnCol = !m.IsWaitStats && statistic == "last"
            ? ", ROW_NUMBER() OVER (PARTITION BY ti.runtime_stats_interval_id, p.plan_id ORDER BY rs.last_execution_time DESC, rs.runtime_stats_id DESC) AS rn "
            : " ";

        // Wait stats per plan: aggregate waits and executions over the identical interval-overlap predicate (WaitWindowPredicate)
        // in one single-pass UNION ALL so short windows (5m/15m) match RankedWaitStatsSql without runtime-predicate mismatch.
        string planWaitCte, planWaitJoin, planWaitCol, planMetric;
        if (supportsWaitStats)
        {
            planWaitCte = ", wait_plan AS ("
                + "SELECT u.plan_id, MAX(u.has_wait) AS has_wait, SUM(u.wait_ms) AS total_wait_ms, SUM(u.executions) AS wait_execs "
                + "FROM ("
                + "SELECT wp.plan_id, CONVERT(tinyint, 1) AS has_wait, CONVERT(float, ws.total_query_wait_time_ms) AS wait_ms, CONVERT(bigint, 0) AS executions "
                + "FROM sys.query_store_plan AS wp "
                + "JOIN sys.query_store_wait_stats AS ws ON ws.plan_id = wp.plan_id "
                + "JOIN sys.query_store_runtime_stats_interval AS wrsi ON wrsi.runtime_stats_interval_id = ws.runtime_stats_interval_id "
                + "WHERE wp.query_id = @query_id AND wrsi.start_time <= @end_utc AND wrsi.end_time > @start_utc "
                + "UNION ALL "
                + "SELECT wp.plan_id, CONVERT(tinyint, 0) AS has_wait, CONVERT(float, 0.0) AS wait_ms, wrs.count_executions AS executions "
                + "FROM sys.query_store_plan AS wp "
                + "JOIN sys.query_store_runtime_stats AS wrs ON wrs.plan_id = wp.plan_id "
                + "JOIN sys.query_store_runtime_stats_interval AS wrsi ON wrsi.runtime_stats_interval_id = wrs.runtime_stats_interval_id "
                + "WHERE wp.query_id = @query_id AND wrsi.start_time <= @end_utc AND wrsi.end_time > @start_utc"
                + ") AS u "
                + "GROUP BY u.plan_id)";
            planWaitJoin = "LEFT JOIN wait_plan AS w ON w.plan_id = p.plan_id ";
            planWaitCol = "CASE WHEN ISNULL(MAX(w.has_wait), 0) = 0 THEN CONVERT(float, NULL) "
                + "WHEN MAX(w.wait_execs) > 0 THEN MAX(w.total_wait_ms) / CONVERT(float, MAX(w.wait_execs)) "
                + "ELSE 0.0 END";
            planMetric = m.IsWaitStats
                ? (statistic == "avg"
                    ? "ISNULL(" + planWaitCol + ", 0.0)"
                    : "ISNULL(CASE WHEN MAX(w.has_wait) = 1 THEN MAX(w.total_wait_ms) ELSE 0.0 END, 0.0)")
                : "ISNULL(" + RuntimeStatExpr(m, statistic, "rs") + ", 0.0)";
        }
        else
        {
            planWaitCte = "";
            planWaitJoin = "";
            planWaitCol = "CONVERT(float, NULL)";
            planMetric = "ISNULL(" + RuntimeStatExpr(m, statistic, "rs") + ", 0.0)";
        }

        // Wait stats per (interval, plan): aggregate waits and interval executions together over top_intervals
        // so avg_wait_ms uses the exact full-interval execution denominator matching sys.query_store_wait_stats.
        string intervalWaitCte, intervalWaitJoin, intervalWaitCol, intervalMetric;
        if (supportsWaitStats)
        {
            intervalWaitCte = ", wait_int AS ("
                + "SELECT u.runtime_stats_interval_id, u.plan_id, MAX(u.has_wait) AS has_wait, SUM(u.wait_ms) AS total_wait_ms, SUM(u.executions) AS wait_execs "
                + "FROM ("
                + "SELECT ws.runtime_stats_interval_id, ws.plan_id, CONVERT(tinyint, 1) AS has_wait, CONVERT(float, ws.total_query_wait_time_ms) AS wait_ms, CONVERT(bigint, 0) AS executions "
                + "FROM sys.query_store_plan AS wp "
                + "JOIN sys.query_store_wait_stats AS ws ON ws.plan_id = wp.plan_id "
                + "JOIN top_intervals AS ti ON ti.runtime_stats_interval_id = ws.runtime_stats_interval_id "
                + "WHERE wp.query_id = @query_id "
                + "UNION ALL "
                + "SELECT wrs.runtime_stats_interval_id, wrs.plan_id, CONVERT(tinyint, 0) AS has_wait, CONVERT(float, 0.0) AS wait_ms, wrs.count_executions AS executions "
                + "FROM sys.query_store_plan AS wp "
                + "JOIN sys.query_store_runtime_stats AS wrs ON wrs.plan_id = wp.plan_id "
                + "JOIN top_intervals AS ti ON ti.runtime_stats_interval_id = wrs.runtime_stats_interval_id "
                + "WHERE wp.query_id = @query_id"
                + ") AS u "
                + "GROUP BY u.runtime_stats_interval_id, u.plan_id)";
            intervalWaitJoin = "LEFT JOIN wait_int AS wi ON wi.runtime_stats_interval_id = rs.runtime_stats_interval_id AND wi.plan_id = rs.plan_id ";
            intervalWaitCol = "CASE WHEN ISNULL(MAX(wi.has_wait), 0) = 0 THEN CONVERT(float, NULL) "
                + "WHEN MAX(wi.wait_execs) > 0 THEN MAX(wi.total_wait_ms) / CONVERT(float, MAX(wi.wait_execs)) "
                + "ELSE 0.0 END";
            intervalMetric = m.IsWaitStats
                ? (statistic == "avg"
                    ? "ISNULL(" + intervalWaitCol + ", 0.0)"
                    : "ISNULL(CASE WHEN MAX(wi.has_wait) = 1 THEN MAX(wi.total_wait_ms) ELSE 0.0 END, 0.0)")
                : "ISNULL(" + RuntimeStatExpr(m, statistic, "rs") + ", 0.0)";
        }
        else
        {
            intervalWaitCte = "";
            intervalWaitJoin = "";
            intervalWaitCol = "CONVERT(float, NULL)";
            intervalMetric = "ISNULL(" + RuntimeStatExpr(m, statistic, "rs") + ", 0.0)";
        }

        return Prologue
            + "SELECT TOP (1) q.query_id, q.object_id, "
            + "CASE WHEN o.object_id IS NOT NULL AND s.name IS NOT NULL THEN s.name + N'.' + o.name ELSE NULL END AS object_name, "
            + "LEFT(qt.query_sql_text, 262144) AS sql_text, "
            + "CONVERT(bit, CASE WHEN LEN(qt.query_sql_text) > 262144 THEN 1 ELSE 0 END) AS sql_truncated "
            + "FROM sys.query_store_query AS q "
            + "JOIN sys.query_store_query_text AS qt ON qt.query_text_id = q.query_text_id "
            + "LEFT JOIN sys.objects AS o ON o.object_id = q.object_id AND q.object_id <> 0 "
            + "LEFT JOIN sys.schemas AS s ON s.schema_id = o.schema_id "
            + "WHERE q.query_id = @query_id;\n"
            + "WITH scoped_rs AS ("
            + "SELECT rs.plan_id, rs.runtime_stats_interval_id, rs.count_executions, rs.last_execution_time, " + baseMetricCols + extraMetricCols + planRnCol
            + "FROM sys.query_store_plan AS p "
            + "JOIN sys.query_store_runtime_stats AS rs ON rs.plan_id = p.plan_id "
            + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id "
            + "WHERE p.query_id = @query_id AND " + RuntimeWindowPredicate
            + ")" + planWaitCte + " "
            + "SELECT TOP (101) p.plan_id, p.query_id, p.is_forced_plan, p.force_failure_count, p.last_force_failure_reason_desc, "
            + "p.is_trivial_plan, p.is_parallel_plan, p.compatibility_level, p.engine_version, p.count_compiles, "
            + "MAX(rs.last_execution_time) AS last_execution_time, "
            + "ISNULL(SUM(rs.count_executions), 0) AS executions, "
            + planMetric + " AS metric_value, "
            + "ISNULL(CASE WHEN SUM(CONVERT(float, rs.count_executions)) > 0 THEN SUM(CONVERT(float, rs.count_executions) * CONVERT(float, rs.avg_duration)) / SUM(CONVERT(float, rs.count_executions)) * 0.001 ELSE 0.0 END, 0.0) AS avg_duration_ms, "
            + "ISNULL(CASE WHEN SUM(CONVERT(float, rs.count_executions)) > 0 THEN SUM(CONVERT(float, rs.count_executions) * CONVERT(float, rs.avg_cpu_time)) / SUM(CONVERT(float, rs.count_executions)) * 0.001 ELSE 0.0 END, 0.0) AS avg_cpu_ms, "
            + "ISNULL(CASE WHEN SUM(CONVERT(float, rs.count_executions)) > 0 THEN SUM(CONVERT(float, rs.count_executions) * CONVERT(float, rs.avg_logical_io_reads)) / SUM(CONVERT(float, rs.count_executions)) ELSE 0.0 END, 0.0) AS avg_logical_reads, "
            + planWaitCol + " AS avg_wait_ms "
            + "FROM sys.query_store_plan AS p "
            + "LEFT JOIN scoped_rs AS rs ON rs.plan_id = p.plan_id "
            + planWaitJoin
            + "WHERE p.query_id = @query_id "
            + "GROUP BY p.plan_id, p.query_id, p.is_forced_plan, p.force_failure_count, p.last_force_failure_reason_desc, "
            + "p.is_trivial_plan, p.is_parallel_plan, p.compatibility_level, p.engine_version, p.count_compiles "
            + "ORDER BY p.is_forced_plan DESC, metric_value DESC, p.plan_id ASC;\n"
            + "WITH top_intervals AS ("
            + "SELECT TOP (101) rsi.runtime_stats_interval_id, rsi.start_time, rsi.end_time "
            + "FROM sys.query_store_plan AS p "
            + "JOIN sys.query_store_runtime_stats AS rs ON rs.plan_id = p.plan_id "
            + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id "
            + "WHERE p.query_id = @query_id AND " + RuntimeWindowPredicate + " "
            + "GROUP BY rsi.runtime_stats_interval_id, rsi.start_time, rsi.end_time "
            + "ORDER BY rsi.start_time DESC, rsi.runtime_stats_interval_id DESC"
            + "), scoped_int AS ("
            + "SELECT ti.runtime_stats_interval_id, ti.start_time, ti.end_time, p.plan_id, rs.count_executions, " + baseMetricCols + extraMetricCols + intRnCol
            + "FROM sys.query_store_plan AS p "
            + "JOIN sys.query_store_runtime_stats AS rs ON rs.plan_id = p.plan_id "
            + "JOIN top_intervals AS ti ON ti.runtime_stats_interval_id = rs.runtime_stats_interval_id "
            + "WHERE p.query_id = @query_id AND rs.last_execution_time >= @start_utc AND rs.first_execution_time <= @end_utc"
            + ")" + intervalWaitCte + " "
            + "SELECT rs.runtime_stats_interval_id, rs.start_time, rs.end_time, rs.plan_id, "
            + "SUM(rs.count_executions) AS executions, "
            + intervalMetric + " AS metric_value, "
            + "CASE WHEN SUM(CONVERT(float, rs.count_executions)) > 0 THEN SUM(CONVERT(float, rs.count_executions) * CONVERT(float, rs.avg_duration)) / SUM(CONVERT(float, rs.count_executions)) * 0.001 ELSE 0.0 END AS avg_duration_ms, "
            + "CASE WHEN SUM(CONVERT(float, rs.count_executions)) > 0 THEN SUM(CONVERT(float, rs.count_executions) * CONVERT(float, rs.avg_cpu_time)) / SUM(CONVERT(float, rs.count_executions)) * 0.001 ELSE 0.0 END AS avg_cpu_ms, "
            + "CASE WHEN SUM(CONVERT(float, rs.count_executions)) > 0 THEN SUM(CONVERT(float, rs.count_executions) * CONVERT(float, rs.avg_logical_io_reads)) / SUM(CONVERT(float, rs.count_executions)) ELSE 0.0 END AS avg_logical_reads, "
            + intervalWaitCol + " AS avg_wait_ms "
            + "FROM scoped_int AS rs "
            + intervalWaitJoin
            + "GROUP BY rs.runtime_stats_interval_id, rs.start_time, rs.end_time, rs.plan_id "
            + "ORDER BY rs.start_time DESC, rs.runtime_stats_interval_id DESC, rs.plan_id ASC;";
    }

    /// <summary>Fetches a single plan's Showplan XML with a 2x UTF-16 server-side guard (exact 16 MiB - 64 KiB UTF-8 checked in C#).</summary>
    public const string PlanXmlSql = Prologue
        + "SELECT TOP (1) p.query_id, p.plan_id, "
        + "DATALENGTH(p.query_plan) AS xml_bytes, "
        + "CASE WHEN DATALENGTH(p.query_plan) <= 33423360 THEN p.query_plan ELSE NULL END AS query_plan "
        + "FROM sys.query_store_plan AS p "
        + "WHERE p.query_id = @query_id AND p.plan_id = @plan_id;";

    // --- Offline Lint -------------------------------------------------------------------------------------------------------

    [GeneratedRegex(@"\b(?:USE|INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|MERGE|EXEC|EXECUTE|SP_EXECUTESQL)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex ForbiddenKeywords();

    [GeneratedRegex(@"LEFT\s+JOIN\s+sys\.query_store_runtime_stats\b[\s\S]{0,160}?LEFT\s+JOIN\s+sys\.query_store_runtime_stats_interval\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex ChainedLeftJoinLeak();

    /// <summary>Offline lint for every Query Store read statement: DB-scoped (no USE), read-only (no DML/DDL/EXEC),
    /// fixed prologue, zero secrets, zero banned metadata/permission built-ins (CatalogSql.Builtins + HAS_PERMS_BY_NAME),
    /// no chained LEFT JOIN time-window leaks, GROUP BY hygiene, and strict SQL Server 2016 wait-stats gating.</summary>
    public static List<string> Lint(string sql, bool supportsWaitStats, bool requireTopCap = false)
    {
        var problems = new List<string>();
        if (!sql.StartsWith(Prologue, StringComparison.Ordinal)) problems.Add("missing fixed Query Store prologue");
        problems.AddRange(CatalogSql.SecretUses(sql));
        problems.AddRange(CatalogSql.GluedNumbers(sql));
        foreach (var builtin in CatalogSql.Uses(sql, CatalogSql.Builtins))
            problems.Add("uses banned metadata built-in " + builtin);
        foreach (var perm in CatalogSql.Uses(sql, ["HAS_PERMS_BY_NAME("]))
            problems.Add("uses lock-taking permission built-in " + perm);
        var unwrapped = CatalogSql.Names(sql);
        var code = Regex.Replace(unwrapped, @"N?'(?:[^']|'')*'", "''");
        foreach (Match m in ForbiddenKeywords().Matches(code))
            problems.Add("uses forbidden keyword " + m.Value);
        if (ChainedLeftJoinLeak().IsMatch(code))
            problems.Add("chains LEFT JOIN runtime_stats with LEFT JOIN runtime_stats_interval (leaks all-time stats outside @start_utc)");
        if (code.Contains("JOIN agg ON agg.query_id", StringComparison.OrdinalIgnoreCase))
            problems.Add("references agg CTE in a second JOIN (causes SQL Server to execute TOP sort twice)");
        foreach (var statement in code.Split(';'))
        {
            var groupByIdx = statement.IndexOf("GROUP BY ", StringComparison.OrdinalIgnoreCase);
            if (groupByIdx >= 0
                && statement.AsSpan(0, groupByIdx).Contains("o.object_id", StringComparison.OrdinalIgnoreCase)
                && !statement.AsSpan(groupByIdx).Contains("o.object_id", StringComparison.OrdinalIgnoreCase))
            {
                problems.Add("references o.object_id in SELECT without grouping by o.object_id (SQL error 8120)");
                break;
            }
        }
        if (!supportsWaitStats)
        {
            if (unwrapped.Contains("query_store_wait_stats", StringComparison.OrdinalIgnoreCase))
                problems.Add("references sys.query_store_wait_stats when wait stats are unsupported (SQL Server 2016)");
            if (unwrapped.Contains("wait_stats_capture_mode", StringComparison.OrdinalIgnoreCase))
                problems.Add("references wait_stats_capture_mode when wait stats are unsupported (SQL Server 2016)");
        }
        if (requireTopCap && !sql.Contains("TOP (@top)", StringComparison.Ordinal) && !sql.Contains("TOP (101)", StringComparison.Ordinal))
            problems.Add("missing TOP cap");
        return problems;
    }
}
