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
    public const string Prologue = "SET NOCOUNT ON; SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED; SET LOCK_TIMEOUT 1000; SET DEADLOCK_PRIORITY LOW;\n";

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
    public static readonly string[] Metrics = ["duration", "cpuTime", "logicalReads", "logicalWrites", "physicalReads", "clrTime", "dop", "memory", "rowCount", "waitTime"];
    public static readonly string[] Statistics = ["total", "avg", "min", "max", "stdev", "last"];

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
    /// Longer than the recent period so default 60-minute intervals always contain completed history at every minute of the hour.</summary>
    public static int HistoryWindowMinutes(string? window) => window switch
    {
        "5m" => 60,
        "15m" => 360,
        "1h" => 1440,
        "24h" => 10080,
        "7d" => 43200,
        "30d" => 43200,
        null or "" => 1440,
        _ => throw new RequestException("INVALID_PARAMS", "Unknown Query Store time window.")
    };

    /// <summary>Computes (endUtc, recentStartUtc, histStartUtc) for Regressed Queries using an overlap recent window and a longer history baseline.</summary>
    public static (DateTimeOffset EndUtc, DateTimeOffset RecentStartUtc, DateTimeOffset HistStartUtc) RegressedBounds(string? window, DateTimeOffset nowUtc)
    {
        var recentStart = nowUtc.AddMinutes(-WindowMinutes(window));
        var histStart = recentStart.AddMinutes(-HistoryWindowMinutes(window));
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

    /// <summary>Aggregates rolled-up per-(plan, interval) wait buckets (wait categories already summed per bucket).
    /// `avg` is computed from `total_wait_ms / count_executions` against the independent execution aggregate.</summary>
    private static string WaitBucketAggExpr(string statistic, string alias, string? execAlias = null) => statistic switch
    {
        "total" => $"SUM({alias}.total_wait_ms)",
        "avg" => $"AVG({alias}.avg_wait_ms)",
        "min" => $"MIN({alias}.min_wait_ms)",
        "max" => $"MAX({alias}.max_wait_ms)",
        "stdev" => execAlias is null
            ? $"SQRT(AVG({alias}.var_wait_ms))"
            : $"SQRT(CASE WHEN SUM(ISNULL(CONVERT(float, {execAlias}.count_executions), 1.0)) > 0 THEN SUM({alias}.var_wait_ms * ISNULL(CONVERT(float, {execAlias}.count_executions), 1.0)) / SUM(ISNULL(CONVERT(float, {execAlias}.count_executions), 1.0)) ELSE 0.0 END)",
        "last" => $"MAX(CASE WHEN {alias}.rn = 1 THEN {alias}.last_wait_ms END)",
        _ => throw new RequestException("INVALID_PARAMS", "Unknown Query Store statistic.")
    };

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
            + aggCte + ", "
            + "plans AS ("
            + "SELECT p.query_id, COUNT(DISTINCT p.plan_id) AS plan_count, "
            + "CONVERT(bit, MAX(CONVERT(int, p.is_forced_plan))) AS has_forced_plan, "
            + "CONVERT(bit, MAX(CASE WHEN p.is_forced_plan = 1 AND p.force_failure_count > 0 THEN 1 ELSE 0 END)) AS has_force_failure "
            + "FROM sys.query_store_plan AS p "
            + "JOIN agg ON agg.query_id = p.query_id "
            + "GROUP BY p.query_id"
            + ") "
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
            + "LEFT JOIN plans ON plans.query_id = q.query_id "
            + "LEFT JOIN sys.objects AS o ON o.object_id = q.object_id AND q.object_id <> 0 "
            + "LEFT JOIN sys.schemas AS s ON s.schema_id = o.schema_id "
            + "ORDER BY agg.metric_value DESC, q.query_id ASC;";
    }

    private static string RankedWaitStatsSql(string view, string statistic, TrackedFilterKind trackedFilter)
    {
        if (view is not ("topResource" or "forcedPlans" or "tracked"))
            throw new RequestException("INVALID_PARAMS", "Unknown Query Store view.");

        var useTargets = view == "forcedPlans" || (view == "tracked" && trackedFilter != TrackedFilterKind.None);
        var targetsCte = view == "forcedPlans"
            ? "target_queries AS (SELECT p.query_id FROM sys.query_store_plan AS p WHERE p.is_forced_plan = 1 GROUP BY p.query_id), "
            : view == "tracked" && trackedFilter == TrackedFilterKind.QueryId
                ? "target_queries AS (SELECT q.query_id FROM sys.query_store_query AS q WHERE q.query_id = @query_id), "
                : view == "tracked" && trackedFilter == TrackedFilterKind.SearchText
                    ? "target_queries AS (SELECT q.query_id FROM sys.query_store_query AS q JOIN sys.query_store_query_text AS qt ON qt.query_text_id = q.query_text_id WHERE qt.query_sql_text LIKE N'%' + @search + N'%' ESCAPE N'\\'), "
                    : "";
        var targetJoin = useTargets ? "JOIN target_queries AS tq ON tq.query_id = p.query_id " : "";

        // Step 1: Roll up wait categories per (query_id, plan_id, runtime_stats_interval_id) first so avg/min/max/stdev/last
        // never divide by or pick single wait categories.
        var waitBucketsCte = "wait_buckets AS ("
            + "SELECT p.query_id, ws.plan_id, ws.runtime_stats_interval_id, MAX(rsi.end_time) AS interval_end_time, "
            + "SUM(CONVERT(float, ws.total_query_wait_time_ms)) AS total_wait_ms, "
            + "SUM(CONVERT(float, ws.avg_query_wait_time_ms)) AS avg_wait_ms, "
            + "SUM(CONVERT(float, ws.min_query_wait_time_ms)) AS min_wait_ms, "
            + "SUM(CONVERT(float, ws.max_query_wait_time_ms)) AS max_wait_ms, "
            + "SUM(SQUARE(CONVERT(float, ws.stdev_query_wait_time_ms))) AS var_wait_ms, "
            + "SUM(CONVERT(float, ws.last_query_wait_time_ms)) AS last_wait_ms "
            + "FROM sys.query_store_plan AS p "
            + targetJoin
            + "JOIN sys.query_store_wait_stats AS ws ON ws.plan_id = p.plan_id "
            + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = ws.runtime_stats_interval_id "
            + "WHERE " + WaitWindowPredicate + " "
            + "GROUP BY p.query_id, ws.plan_id, ws.runtime_stats_interval_id)";

        // For `last`, rank down to a single (plan_id, interval_id) per query_id so multiple plans are never summed together.
        var waitRankedCte = statistic == "last"
            ? ", wait_ranked AS ("
              + "SELECT wb.query_id, wb.last_wait_ms, ROW_NUMBER() OVER (PARTITION BY wb.query_id ORDER BY wb.interval_end_time DESC, wb.runtime_stats_interval_id DESC, wb.plan_id DESC) AS rn "
              + "FROM wait_buckets AS wb)"
            : "";

        // Independent execution aggregate (joined via join-level HASH JOIN so in-memory TVFs are never re-run in a nested loop,
        // without using query-level OPTION (HASH JOIN) which fails with Msg 8622 on internal system-view APPLY TVFs).
        var execBucketsCte = statistic == "stdev"
            ? ", exec_buckets AS ("
              + "SELECT rs.plan_id, rs.runtime_stats_interval_id, SUM(rs.count_executions) AS count_executions "
              + "FROM sys.query_store_plan AS p "
              + targetJoin
              + "JOIN sys.query_store_runtime_stats AS rs ON rs.plan_id = p.plan_id "
              + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id "
              + "WHERE " + WaitWindowPredicate + " "
              + "GROUP BY rs.plan_id, rs.runtime_stats_interval_id)"
            : "";

        var waitAggSource = statistic == "last" ? "wait_ranked AS wb" : "wait_buckets AS wb";
        var waitAggExecJoin = statistic == "stdev"
            ? " LEFT HASH JOIN exec_buckets AS eb ON eb.plan_id = wb.plan_id AND eb.runtime_stats_interval_id = wb.runtime_stats_interval_id"
            : "";
        var waitAggExpr = statistic == "avg"
            ? "SUM(wb.total_wait_ms) AS total_wait_ms, AVG(wb.avg_wait_ms) AS fallback_avg_wait_ms"
            : WaitBucketAggExpr(statistic, "wb", statistic == "stdev" ? "eb" : null) + " AS wait_val";

        var waitAggCte = ", wait_agg AS ("
            + "SELECT wb.query_id, " + waitAggExpr + " "
            + "FROM " + waitAggSource + waitAggExecJoin + " "
            + "GROUP BY wb.query_id)";

        var execAggCte = ", exec_agg AS ("
            + "SELECT p.query_id, SUM(rs.count_executions) AS executions, MAX(rs.last_execution_time) AS last_execution_time "
            + "FROM sys.query_store_plan AS p "
            + targetJoin
            + "JOIN sys.query_store_runtime_stats AS rs ON rs.plan_id = p.plan_id "
            + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id "
            + "WHERE " + WaitWindowPredicate + " "
            + "GROUP BY p.query_id)";

        var finalMetricExpr = statistic == "avg"
            ? "CASE WHEN w.query_id IS NULL THEN 0.0 WHEN ISNULL(e.executions, 0) > 0 THEN w.total_wait_ms / CONVERT(float, e.executions) ELSE ISNULL(w.fallback_avg_wait_ms, 0.0) END"
            : "ISNULL(w.wait_val, 0.0)";

        var aggCte = useTargets
            ? ", agg AS ("
              + "SELECT TOP (@top) tq.query_id, "
              + "ISNULL(e.executions, 0) AS executions, "
              + finalMetricExpr + " AS metric_value, "
              + "e.last_execution_time "
              + "FROM target_queries AS tq "
              + "LEFT HASH JOIN wait_agg AS w ON w.query_id = tq.query_id "
              + "LEFT HASH JOIN exec_agg AS e ON e.query_id = tq.query_id "
              + "ORDER BY metric_value DESC, tq.query_id ASC)"
            : ", agg AS ("
              + "SELECT TOP (@top) w.query_id, "
              + "ISNULL(e.executions, 0) AS executions, "
              + finalMetricExpr + " AS metric_value, "
              + "e.last_execution_time "
              + "FROM wait_agg AS w "
              + "LEFT HASH JOIN exec_agg AS e ON e.query_id = w.query_id "
              + "ORDER BY metric_value DESC, w.query_id ASC)";

        return Prologue
            + "WITH " + targetsCte
            + waitBucketsCte
            + waitRankedCte
            + execBucketsCte
            + waitAggCte
            + execAggCte
            + aggCte + ", "
            + "plans AS ("
            + "SELECT p.query_id, COUNT(DISTINCT p.plan_id) AS plan_count, "
            + "CONVERT(bit, MAX(CONVERT(int, p.is_forced_plan))) AS has_forced_plan, "
            + "CONVERT(bit, MAX(CASE WHEN p.is_forced_plan = 1 AND p.force_failure_count > 0 THEN 1 ELSE 0 END)) AS has_force_failure "
            + "FROM sys.query_store_plan AS p "
            + "JOIN agg ON agg.query_id = p.query_id "
            + "GROUP BY p.query_id"
            + ") "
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
            + "LEFT JOIN plans ON plans.query_id = q.query_id "
            + "LEFT JOIN sys.objects AS o ON o.object_id = q.object_id AND q.object_id <> 0 "
            + "LEFT JOIN sys.schemas AS s ON s.schema_id = o.schema_id "
            + "ORDER BY agg.metric_value DESC, q.query_id ASC;";
    }

    private static string RegressedSql(MetricColumns m, string statistic)
    {
        // Strictly disjoint overlap predicates: recent = intervals overlapping [@recent_start_utc, @end_utc] (end_time > @recent_start_utc);
        // history = completed intervals ending in (@hist_start_utc, @recent_start_utc] (end_time <= @recent_start_utc).
        // Because HistoryWindowMinutes >= 60 for every window, disjoint history contains >= 1 completed 60-minute interval
        // at all 60/60 minutes of every hour while keeping avg/max/last regression comparisons strictly non-overlapping.
        const string recentWaitWhere = "rsi.start_time <= @end_utc AND rsi.end_time > @recent_start_utc";
        const string histWaitWhere = "rsi.start_time < @recent_start_utc AND rsi.end_time > @hist_start_utc AND rsi.end_time <= @recent_start_utc";
        const string recentRuntimeWhere = recentWaitWhere + " AND rs.last_execution_time >= @recent_start_utc AND rs.first_execution_time <= @end_utc";
        const string histRuntimeWhere = histWaitWhere;

        if (m.IsWaitStats)
        {
            var recentBuckets = "recent_wb AS ("
                + "SELECT p.query_id, ws.plan_id, ws.runtime_stats_interval_id, MAX(rsi.end_time) AS interval_end_time, "
                + "SUM(CONVERT(float, ws.total_query_wait_time_ms)) AS total_wait_ms, "
                + "SUM(CONVERT(float, ws.avg_query_wait_time_ms)) AS avg_wait_ms, "
                + "SUM(CONVERT(float, ws.min_query_wait_time_ms)) AS min_wait_ms, "
                + "SUM(CONVERT(float, ws.max_query_wait_time_ms)) AS max_wait_ms, "
                + "SUM(SQUARE(CONVERT(float, ws.stdev_query_wait_time_ms))) AS var_wait_ms, "
                + "SUM(CONVERT(float, ws.last_query_wait_time_ms)) AS last_wait_ms "
                + "FROM sys.query_store_plan AS p "
                + "JOIN sys.query_store_wait_stats AS ws ON ws.plan_id = p.plan_id "
                + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = ws.runtime_stats_interval_id "
                + "WHERE " + recentWaitWhere + " "
                + "GROUP BY p.query_id, ws.plan_id, ws.runtime_stats_interval_id)";

            var histBuckets = ", hist_wb AS ("
                + "SELECT p.query_id, ws.plan_id, ws.runtime_stats_interval_id, MAX(rsi.end_time) AS interval_end_time, "
                + "SUM(CONVERT(float, ws.total_query_wait_time_ms)) AS total_wait_ms, "
                + "SUM(CONVERT(float, ws.avg_query_wait_time_ms)) AS avg_wait_ms, "
                + "SUM(CONVERT(float, ws.min_query_wait_time_ms)) AS min_wait_ms, "
                + "SUM(CONVERT(float, ws.max_query_wait_time_ms)) AS max_wait_ms, "
                + "SUM(SQUARE(CONVERT(float, ws.stdev_query_wait_time_ms))) AS var_wait_ms, "
                + "SUM(CONVERT(float, ws.last_query_wait_time_ms)) AS last_wait_ms "
                + "FROM sys.query_store_plan AS p "
                + "JOIN sys.query_store_wait_stats AS ws ON ws.plan_id = p.plan_id "
                + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = ws.runtime_stats_interval_id "
                + "WHERE " + histWaitWhere + " "
                + "GROUP BY p.query_id, ws.plan_id, ws.runtime_stats_interval_id)";

            var rankedExtras = statistic == "last"
                ? ", recent_wr AS (SELECT wb.query_id, wb.last_wait_ms, ROW_NUMBER() OVER (PARTITION BY wb.query_id ORDER BY wb.interval_end_time DESC, wb.runtime_stats_interval_id DESC, wb.plan_id DESC) AS rn FROM recent_wb AS wb)"
                  + ", hist_wr AS (SELECT wb.query_id, wb.last_wait_ms, ROW_NUMBER() OVER (PARTITION BY wb.query_id ORDER BY wb.interval_end_time DESC, wb.runtime_stats_interval_id DESC, wb.plan_id DESC) AS rn FROM hist_wb AS wb)"
                : "";

            var stdevExtras = statistic == "stdev"
                ? ", recent_eb AS (SELECT rs.plan_id, rs.runtime_stats_interval_id, SUM(rs.count_executions) AS count_executions FROM sys.query_store_runtime_stats AS rs JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id WHERE " + recentWaitWhere + " GROUP BY rs.plan_id, rs.runtime_stats_interval_id)"
                  + ", hist_eb AS (SELECT rs.plan_id, rs.runtime_stats_interval_id, SUM(rs.count_executions) AS count_executions FROM sys.query_store_runtime_stats AS rs JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id WHERE " + histWaitWhere + " GROUP BY rs.plan_id, rs.runtime_stats_interval_id)"
                : "";

            var recentExecs = ", recent_execs AS ("
                + "SELECT p.query_id, SUM(rs.count_executions) AS executions, MAX(rs.last_execution_time) AS last_execution_time "
                + "FROM sys.query_store_plan AS p "
                + "JOIN sys.query_store_runtime_stats AS rs ON rs.plan_id = p.plan_id "
                + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id "
                + "WHERE " + recentWaitWhere + " GROUP BY p.query_id)";

            var histExecs = ", hist_execs AS ("
                + "SELECT p.query_id, SUM(rs.count_executions) AS executions "
                + "FROM sys.query_store_plan AS p "
                + "JOIN sys.query_store_runtime_stats AS rs ON rs.plan_id = p.plan_id "
                + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id "
                + "WHERE " + histWaitWhere + " GROUP BY p.query_id)";

            var rSrc = statistic == "last" ? "recent_wr AS wb" : "recent_wb AS wb";
            var hSrc = statistic == "last" ? "hist_wr AS wb" : "hist_wb AS wb";
            var rEbJoin = statistic == "stdev" ? " LEFT HASH JOIN recent_eb AS eb ON eb.plan_id = wb.plan_id AND eb.runtime_stats_interval_id = wb.runtime_stats_interval_id" : "";
            var hEbJoin = statistic == "stdev" ? " LEFT HASH JOIN hist_eb AS eb ON eb.plan_id = wb.plan_id AND eb.runtime_stats_interval_id = wb.runtime_stats_interval_id" : "";

            string recentAggCte, histAggCte, recentValExpr, histValExpr;
            if (statistic == "avg")
            {
                recentAggCte = ", recent_w AS (SELECT wb.query_id, SUM(wb.total_wait_ms) AS total_wait_ms, AVG(wb.avg_wait_ms) AS fallback_avg FROM recent_wb AS wb GROUP BY wb.query_id)";
                histAggCte = ", hist_w AS (SELECT wb.query_id, SUM(wb.total_wait_ms) AS total_wait_ms, AVG(wb.avg_wait_ms) AS fallback_avg FROM hist_wb AS wb GROUP BY wb.query_id)";
                recentValExpr = "CASE WHEN ISNULL(re.executions, 0) > 0 THEN rw.total_wait_ms / CONVERT(float, re.executions) ELSE rw.fallback_avg END";
                histValExpr = "CASE WHEN ISNULL(he.executions, 0) > 0 THEN hw.total_wait_ms / CONVERT(float, he.executions) ELSE hw.fallback_avg END";
            }
            else if (statistic == "total")
            {
                // SSMS additional-workload baseline: compare recent total wait against hist avg wait * recent executions.
                recentAggCte = ", recent_w AS (SELECT wb.query_id, SUM(wb.total_wait_ms) AS total_wait_ms FROM recent_wb AS wb GROUP BY wb.query_id)";
                histAggCte = ", hist_w AS (SELECT wb.query_id, SUM(wb.total_wait_ms) AS total_wait_ms, AVG(wb.avg_wait_ms) AS fallback_avg FROM hist_wb AS wb GROUP BY wb.query_id)";
                recentValExpr = "rw.total_wait_ms";
                histValExpr = "CASE WHEN ISNULL(he.executions, 0) > 0 AND ISNULL(re.executions, 0) > 0 THEN (hw.total_wait_ms / CONVERT(float, he.executions)) * CONVERT(float, re.executions) ELSE hw.total_wait_ms END";
            }
            else
            {
                var expr = WaitBucketAggExpr(statistic, "wb", statistic == "stdev" ? "eb" : null);
                recentAggCte = ", recent_w AS (SELECT wb.query_id, " + expr + " AS val FROM " + rSrc + rEbJoin + " GROUP BY wb.query_id)";
                histAggCte = ", hist_w AS (SELECT wb.query_id, " + expr + " AS val FROM " + hSrc + hEbJoin + " GROUP BY wb.query_id)";
                recentValExpr = "rw.val";
                histValExpr = "hw.val";
            }

            return Prologue
                + "WITH " + recentBuckets + histBuckets + rankedExtras + stdevExtras + recentExecs + histExecs + recentAggCte + histAggCte
                + ", compared AS ("
                + "SELECT rw.query_id, ISNULL(re.executions, 0) AS executions, re.last_execution_time, "
                + recentValExpr + " AS recent_val, " + histValExpr + " AS hist_val "
                + "FROM recent_w AS rw "
                + "INNER HASH JOIN hist_w AS hw ON hw.query_id = rw.query_id "
                + "LEFT HASH JOIN recent_execs AS re ON re.query_id = rw.query_id "
                + "LEFT HASH JOIN hist_execs AS he ON he.query_id = rw.query_id"
                + "), agg AS ("
                + "SELECT TOP (@top) c.query_id, c.executions, c.last_execution_time, c.recent_val, c.hist_val, (c.recent_val - c.hist_val) AS regression_delta "
                + "FROM compared AS c "
                + "WHERE c.recent_val > c.hist_val "
                + "ORDER BY regression_delta DESC, c.query_id ASC"
                + "), plans AS ("
                + "SELECT p.query_id, COUNT(DISTINCT p.plan_id) AS plan_count, "
                + "CONVERT(bit, MAX(CONVERT(int, p.is_forced_plan))) AS has_forced_plan, "
                + "CONVERT(bit, MAX(CASE WHEN p.is_forced_plan = 1 AND p.force_failure_count > 0 THEN 1 ELSE 0 END)) AS has_force_failure "
                + "FROM sys.query_store_plan AS p JOIN agg ON agg.query_id = p.query_id GROUP BY p.query_id"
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
                + "LEFT JOIN plans ON plans.query_id = q.query_id "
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
            + "), plans AS ("
            + "SELECT p.query_id, COUNT(DISTINCT p.plan_id) AS plan_count, "
            + "CONVERT(bit, MAX(CONVERT(int, p.is_forced_plan))) AS has_forced_plan, "
            + "CONVERT(bit, MAX(CASE WHEN p.is_forced_plan = 1 AND p.force_failure_count > 0 THEN 1 ELSE 0 END)) AS has_force_failure "
            + "FROM sys.query_store_plan AS p JOIN agg ON agg.query_id = p.query_id GROUP BY p.query_id"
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
            + "LEFT JOIN plans ON plans.query_id = q.query_id "
            + "LEFT JOIN sys.objects AS o ON o.object_id = q.object_id AND q.object_id <> 0 "
            + "LEFT JOIN sys.schemas AS s ON s.schema_id = o.schema_id "
            + "ORDER BY agg.regression_delta DESC, q.query_id ASC;";
    }

    /// <summary>Selected query detail: 1) query text (bounded), 2) its plans (TOP 101 to detect truncation at 100),
    /// 3) all (interval, plan) points for the latest <= 101 DISTINCT intervals (detects truncation at 100 intervals).</summary>
    public static string DetailSql(string metric, string statistic, bool supportsWaitStats)
    {
        var m = MetricOf(metric, supportsWaitStats);
        var extraMetricCols = m.IsWaitStats || m.BaseName is "duration" or "cpu_time" or "logical_io_reads"
            ? ""
            : ", " + MetricSelectCols(m, "rs");
        var baseMetricCols = "rs.avg_duration, rs.min_duration, rs.max_duration, rs.stdev_duration, rs.last_duration, "
            + "rs.avg_cpu_time, rs.min_cpu_time, rs.max_cpu_time, rs.stdev_cpu_time, rs.last_cpu_time, "
            + "rs.avg_logical_io_reads, rs.min_logical_io_reads, rs.max_logical_io_reads, rs.stdev_logical_io_reads, rs.last_logical_io_reads";

        var planRnCol = statistic == "last"
            ? ", ROW_NUMBER() OVER (PARTITION BY rs.plan_id ORDER BY rs.last_execution_time DESC, rsi.end_time DESC, rs.runtime_stats_interval_id DESC) AS rn "
            : " ";
        var intRnCol = statistic == "last"
            ? ", ROW_NUMBER() OVER (PARTITION BY ti.runtime_stats_interval_id, p.plan_id ORDER BY rs.last_execution_time DESC, rs.runtime_stats_id DESC) AS rn "
            : " ";

        // Wait stats per plan: sum wait categories per (plan_id, interval_id) first, then weight across intervals by count_executions.
        string planWaitCte, planWaitJoin, planWaitCol, planMetric;
        if (supportsWaitStats)
        {
            var planWaitBucketRn = statistic == "last"
                ? ", ROW_NUMBER() OVER (PARTITION BY wp.plan_id ORDER BY MAX(wrsi.end_time) DESC, ws.runtime_stats_interval_id DESC) AS rn "
                : " ";
            var planExecBuckets = statistic == "stdev"
                ? ", plan_exec_buckets AS (SELECT rs.plan_id, rs.runtime_stats_interval_id, SUM(rs.count_executions) AS count_executions FROM scoped_rs AS rs GROUP BY rs.plan_id, rs.runtime_stats_interval_id)"
                : "";
            var planEbJoin = statistic == "stdev"
                ? " LEFT JOIN plan_exec_buckets AS eb ON eb.plan_id = wb.plan_id AND eb.runtime_stats_interval_id = wb.runtime_stats_interval_id"
                : "";
            var planWaitMetricExpr = statistic == "avg"
                ? "SUM(wb.total_wait_ms)"
                : WaitBucketAggExpr(statistic, "wb", statistic == "stdev" ? "eb" : null);

            planWaitCte = ", wait_plan_buckets AS ("
                + "SELECT wp.plan_id, ws.runtime_stats_interval_id, "
                + "SUM(CONVERT(float, ws.total_query_wait_time_ms)) AS total_wait_ms, "
                + "SUM(CONVERT(float, ws.avg_query_wait_time_ms)) AS avg_wait_ms, "
                + "SUM(CONVERT(float, ws.min_query_wait_time_ms)) AS min_wait_ms, "
                + "SUM(CONVERT(float, ws.max_query_wait_time_ms)) AS max_wait_ms, "
                + "SUM(SQUARE(CONVERT(float, ws.stdev_query_wait_time_ms))) AS var_wait_ms, "
                + "SUM(CONVERT(float, ws.last_query_wait_time_ms)) AS last_wait_ms" + planWaitBucketRn
                + "FROM sys.query_store_plan AS wp "
                + "JOIN sys.query_store_wait_stats AS ws ON ws.plan_id = wp.plan_id "
                + "JOIN sys.query_store_runtime_stats_interval AS wrsi ON wrsi.runtime_stats_interval_id = ws.runtime_stats_interval_id "
                + "WHERE wp.query_id = @query_id AND wrsi.start_time <= @end_utc AND wrsi.end_time > @start_utc "
                + "GROUP BY wp.plan_id, ws.runtime_stats_interval_id)"
                + planExecBuckets
                + ", wait_plan AS ("
                + "SELECT wb.plan_id, SUM(wb.total_wait_ms) AS total_wait_ms, AVG(wb.avg_wait_ms) AS fallback_avg_wait_ms, "
                + planWaitMetricExpr + " AS wait_metric "
                + "FROM wait_plan_buckets AS wb" + planEbJoin + " GROUP BY wb.plan_id)";
            planWaitJoin = "LEFT JOIN wait_plan AS w ON w.plan_id = p.plan_id ";
            planWaitCol = "CASE WHEN MAX(w.total_wait_ms) IS NULL THEN CONVERT(float, NULL) "
                + "WHEN SUM(CONVERT(float, rs.count_executions)) > 0 THEN MAX(w.total_wait_ms) / SUM(CONVERT(float, rs.count_executions)) "
                + "ELSE MAX(w.fallback_avg_wait_ms) END";
            planMetric = m.IsWaitStats
                ? (statistic == "avg"
                    ? "ISNULL(" + planWaitCol + ", 0.0)"
                    : "ISNULL(MAX(w.wait_metric), 0.0)")
                : "ISNULL(" + RuntimeStatExpr(m, statistic, "rs") + ", 0.0)";
        }
        else
        {
            planWaitCte = "";
            planWaitJoin = "";
            planWaitCol = "CONVERT(float, NULL)";
            planMetric = "ISNULL(" + RuntimeStatExpr(m, statistic, "rs") + ", 0.0)";
        }

        // Wait stats per (interval, plan): sum all wait categories for each (interval, plan) bucket first.
        string intervalWaitCte, intervalWaitJoin, intervalWaitCol, intervalMetric;
        if (supportsWaitStats)
        {
            var intWaitMetricExpr = statistic switch
            {
                "total" => "SUM(CONVERT(float, ws.total_query_wait_time_ms))",
                "avg" => "SUM(CONVERT(float, ws.avg_query_wait_time_ms))",
                "min" => "SUM(CONVERT(float, ws.min_query_wait_time_ms))",
                "max" => "SUM(CONVERT(float, ws.max_query_wait_time_ms))",
                "stdev" => "SQRT(SUM(SQUARE(CONVERT(float, ws.stdev_query_wait_time_ms))))",
                "last" => "SUM(CONVERT(float, ws.last_query_wait_time_ms))",
                _ => throw new RequestException("INVALID_PARAMS", "Unknown Query Store statistic.")
            };
            intervalWaitCte = ", wait_int AS ("
                + "SELECT ws.runtime_stats_interval_id, ws.plan_id, "
                + "SUM(CONVERT(float, ws.total_query_wait_time_ms)) AS total_wait_ms, "
                + "SUM(CONVERT(float, ws.avg_query_wait_time_ms)) AS fallback_avg_wait_ms, "
                + intWaitMetricExpr + " AS wait_metric "
                + "FROM sys.query_store_plan AS wp "
                + "JOIN sys.query_store_wait_stats AS ws ON ws.plan_id = wp.plan_id "
                + "JOIN top_intervals AS ti ON ti.runtime_stats_interval_id = ws.runtime_stats_interval_id "
                + "WHERE wp.query_id = @query_id "
                + "GROUP BY ws.runtime_stats_interval_id, ws.plan_id)";
            intervalWaitJoin = "LEFT JOIN wait_int AS wi ON wi.runtime_stats_interval_id = rs.runtime_stats_interval_id AND wi.plan_id = rs.plan_id ";
            intervalWaitCol = "CASE WHEN MAX(wi.total_wait_ms) IS NULL THEN CONVERT(float, NULL) "
                + "WHEN SUM(CONVERT(float, rs.count_executions)) > 0 THEN MAX(wi.total_wait_ms) / SUM(CONVERT(float, rs.count_executions)) "
                + "ELSE MAX(wi.fallback_avg_wait_ms) END";
            intervalMetric = m.IsWaitStats
                ? (statistic == "avg"
                    ? "ISNULL(" + intervalWaitCol + ", 0.0)"
                    : "ISNULL(MAX(wi.wait_metric), 0.0)")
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
