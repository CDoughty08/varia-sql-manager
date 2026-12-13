using System.Text.RegularExpressions;
using Varia.Backend.Explorer;

namespace Varia.Backend.QueryStore;

/// <summary>Constant, parameterized read-only T-SQL for Query Store Dashboard (QOL-18).
/// All statements run on a database-scoped connection (never cross-DB USE) with LOCK_TIMEOUT 1000 and DEADLOCK_PRIORITY LOW.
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

    /// <summary>Aggregates real DMV statistics from a window-scoped runtime stats rowset where `rn = 1` identifies the true latest interval row.</summary>
    private static string RuntimeStatExpr(MetricColumns m, string statistic, string alias)
    {
        var scale = ScaleLiteral(m.Scale);
        return statistic switch
        {
            "total" => $"SUM(CONVERT(float, {alias}.count_executions) * CONVERT(float, {alias}.avg_{m.BaseName})){scale}",
            "avg" => $"(CASE WHEN SUM(CONVERT(float, {alias}.count_executions)) > 0 THEN SUM(CONVERT(float, {alias}.count_executions) * CONVERT(float, {alias}.avg_{m.BaseName})) / SUM(CONVERT(float, {alias}.count_executions)) ELSE 0.0 END){scale}",
            "min" => $"MIN(CONVERT(float, {alias}.min_{m.BaseName})){scale}",
            "max" => $"MAX(CONVERT(float, {alias}.max_{m.BaseName})){scale}",
            "stdev" => $"AVG(CONVERT(float, {alias}.stdev_{m.BaseName})){scale}",
            "last" => $"MAX(CASE WHEN {alias}.rn = 1 THEN CONVERT(float, {alias}.last_{m.BaseName}) END){scale}",
            _ => throw new RequestException("INVALID_PARAMS", "Unknown Query Store statistic.")
        };
    }

    /// <summary>Aggregates real DMV wait statistics from a window-scoped wait stats rowset where `rn = 1` identifies the true latest interval row.</summary>
    private static string WaitStatExpr(string statistic, string alias) => statistic switch
    {
        "total" => $"SUM(CONVERT(float, {alias}.total_query_wait_time_ms))",
        "avg" => $"AVG(CONVERT(float, {alias}.avg_query_wait_time_ms))",
        "min" => $"MIN(CONVERT(float, {alias}.min_query_wait_time_ms))",
        "max" => $"MAX(CONVERT(float, {alias}.max_query_wait_time_ms))",
        "stdev" => $"AVG(CONVERT(float, {alias}.stdev_query_wait_time_ms))",
        "last" => $"MAX(CASE WHEN {alias}.rn = 1 THEN CONVERT(float, {alias}.last_query_wait_time_ms) END)",
        _ => throw new RequestException("INVALID_PARAMS", "Unknown Query Store statistic.")
    };

    private static string MetricSelectCols(MetricColumns m, string alias) =>
        $"{alias}.avg_{m.BaseName}, {alias}.min_{m.BaseName}, {alias}.max_{m.BaseName}, {alias}.stdev_{m.BaseName}, {alias}.last_{m.BaseName}";

    /// <summary>Batch 1: Capabilities & permissions (read/write) + Query Store options + summary counts. DB-scoped only.</summary>
    public static string OverviewSql(int band, bool supportsWaitStats)
    {
        var readPerm = band >= 16
            ? "CONVERT(bit, CASE WHEN ISNULL(HAS_PERMS_BY_NAME(NULL, N'DATABASE', N'VIEW DATABASE STATE'), 0) = 1 OR ISNULL(HAS_PERMS_BY_NAME(NULL, N'DATABASE', N'VIEW DATABASE PERFORMANCE STATE'), 0) = 1 THEN 1 ELSE 0 END)"
            : "CONVERT(bit, ISNULL(HAS_PERMS_BY_NAME(NULL, N'DATABASE', N'VIEW DATABASE STATE'), 0))";
        var waitCol = supportsWaitStats ? "o.wait_stats_capture_mode_desc" : "CONVERT(nvarchar(60), NULL)";
        return Prologue
            + "SELECT " + readPerm + " AS can_read, "
            + "CONVERT(bit, ISNULL(HAS_PERMS_BY_NAME(NULL, N'DATABASE', N'ALTER'), 0)) AS has_alter, "
            + "CONVERT(bit, ISNULL(d.is_read_only, 0)) AS is_read_only, "
            + "CONVERT(nvarchar(60), DATABASEPROPERTYEX(d.name, N'Updateability')) AS updateability "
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

    /// <summary>Lightweight state probe for Object Explorer database expansion (DB-scoped).</summary>
    public const string StateProbeSql = Prologue
        + "SELECT TOP (1) o.actual_state FROM sys.database_query_store_options AS o;";

    /// <summary>Ranked queries for Regressed, Top Resource, Tracked, or Forced Plans views (TOP (@top) capped <= 201).</summary>
    public static string RankedSql(string view, string metric, string statistic, bool supportsWaitStats)
    {
        var m = MetricOf(metric, supportsWaitStats);
        if (view == "regressed") return RegressedSql(m, statistic);
        if (m.IsWaitStats) return RankedWaitStatsSql(view, statistic);

        var metricExpr = RuntimeStatExpr(m, statistic, "rs");
        var filter = view switch
        {
            "forcedPlans" => " AND EXISTS (SELECT 1 FROM sys.query_store_plan AS fp WHERE fp.query_id = q.query_id AND fp.is_forced_plan = 1)",
            "tracked" => " AND (@query_id IS NULL OR q.query_id = @query_id) AND (@search IS NULL OR qt.query_sql_text LIKE N'%' + @search + N'%' ESCAPE N'\\')",
            "topResource" => "",
            _ => throw new RequestException("INVALID_PARAMS", "Unknown Query Store view.")
        };
        var rsJoin = view is "forcedPlans" or "tracked"
            ? "LEFT JOIN scoped_rs AS rs ON rs.plan_id = p.plan_id "
            : "JOIN scoped_rs AS rs ON rs.plan_id = p.plan_id ";

        return Prologue
            + "WITH scoped_rs AS ("
            + "SELECT p.query_id, rs.plan_id, rs.count_executions, rs.last_execution_time, "
            + MetricSelectCols(m, "rs") + ", "
            + "ROW_NUMBER() OVER (PARTITION BY p.query_id ORDER BY rs.last_execution_time DESC, rsi.end_time DESC, rs.runtime_stats_interval_id DESC) AS rn "
            + "FROM sys.query_store_plan AS p "
            + "JOIN sys.query_store_runtime_stats AS rs ON rs.plan_id = p.plan_id "
            + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id "
            + "WHERE rsi.end_time >= @start_utc"
            + ") "
            + "SELECT TOP (@top) "
            + "q.query_id, q.object_id, "
            + "CASE WHEN o.object_id IS NOT NULL AND s.name IS NOT NULL THEN s.name + N'.' + o.name ELSE NULL END AS object_name, "
            + "CONVERT(nvarchar(512), LEFT(qt.query_sql_text, 512)) AS sql_preview, "
            + "ISNULL(SUM(rs.count_executions), 0) AS executions, "
            + "ISNULL(" + metricExpr + ", 0.0) AS metric_value, "
            + "CONVERT(float, NULL) AS recent_value, "
            + "CONVERT(float, NULL) AS history_value, "
            + "CONVERT(float, NULL) AS regression_delta, "
            + "COUNT(DISTINCT p.plan_id) AS plan_count, "
            + "CONVERT(bit, MAX(CONVERT(int, p.is_forced_plan))) AS has_forced_plan, "
            + "CONVERT(bit, MAX(CASE WHEN p.is_forced_plan = 1 AND p.force_failure_count > 0 THEN 1 ELSE 0 END)) AS has_force_failure, "
            + "MAX(rs.last_execution_time) AS last_execution_time "
            + "FROM sys.query_store_query AS q "
            + "JOIN sys.query_store_query_text AS qt ON qt.query_text_id = q.query_text_id "
            + "JOIN sys.query_store_plan AS p ON p.query_id = q.query_id "
            + rsJoin
            + "LEFT JOIN sys.objects AS o ON o.object_id = q.object_id AND q.object_id <> 0 "
            + "LEFT JOIN sys.schemas AS s ON s.schema_id = o.schema_id "
            + "WHERE 1 = 1" + filter + " "
            + "GROUP BY q.query_id, q.object_id, o.object_id, s.name, o.name, CONVERT(nvarchar(512), LEFT(qt.query_sql_text, 512)) "
            + "ORDER BY metric_value DESC, q.query_id ASC;";
    }

    private static string RankedWaitStatsSql(string view, string statistic)
    {
        var metricExpr = WaitStatExpr(statistic, "ws");
        var filter = view switch
        {
            "forcedPlans" => " AND EXISTS (SELECT 1 FROM sys.query_store_plan AS fp WHERE fp.query_id = q.query_id AND fp.is_forced_plan = 1)",
            "tracked" => " AND (@query_id IS NULL OR q.query_id = @query_id) AND (@search IS NULL OR qt.query_sql_text LIKE N'%' + @search + N'%' ESCAPE N'\\')",
            "topResource" => "",
            _ => throw new RequestException("INVALID_PARAMS", "Unknown Query Store view.")
        };
        var wsJoin = view is "forcedPlans" or "tracked"
            ? "LEFT JOIN scoped_ws AS ws ON ws.plan_id = p.plan_id "
            : "JOIN scoped_ws AS ws ON ws.plan_id = p.plan_id ";

        return Prologue
            + "WITH scoped_ws AS ("
            + "SELECT p.query_id, ws.plan_id, ws.total_query_wait_time_ms, ws.avg_query_wait_time_ms, "
            + "ws.min_query_wait_time_ms, ws.max_query_wait_time_ms, ws.stdev_query_wait_time_ms, ws.last_query_wait_time_ms, "
            + "ROW_NUMBER() OVER (PARTITION BY p.query_id ORDER BY rsi.end_time DESC, ws.runtime_stats_interval_id DESC) AS rn "
            + "FROM sys.query_store_plan AS p "
            + "JOIN sys.query_store_wait_stats AS ws ON ws.plan_id = p.plan_id "
            + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = ws.runtime_stats_interval_id "
            + "WHERE rsi.end_time >= @start_utc"
            + "), execs AS ("
            + "SELECT p.query_id, SUM(rs.count_executions) AS executions, MAX(rs.last_execution_time) AS last_execution_time "
            + "FROM sys.query_store_plan AS p "
            + "JOIN sys.query_store_runtime_stats AS rs ON rs.plan_id = p.plan_id "
            + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id "
            + "WHERE rsi.end_time >= @start_utc "
            + "GROUP BY p.query_id"
            + ") "
            + "SELECT TOP (@top) "
            + "q.query_id, q.object_id, "
            + "CASE WHEN o.object_id IS NOT NULL AND s.name IS NOT NULL THEN s.name + N'.' + o.name ELSE NULL END AS object_name, "
            + "CONVERT(nvarchar(512), LEFT(qt.query_sql_text, 512)) AS sql_preview, "
            + "ISNULL(MAX(e.executions), 0) AS executions, "
            + "ISNULL(" + metricExpr + ", 0.0) AS metric_value, "
            + "CONVERT(float, NULL) AS recent_value, "
            + "CONVERT(float, NULL) AS history_value, "
            + "CONVERT(float, NULL) AS regression_delta, "
            + "COUNT(DISTINCT p.plan_id) AS plan_count, "
            + "CONVERT(bit, MAX(CONVERT(int, p.is_forced_plan))) AS has_forced_plan, "
            + "CONVERT(bit, MAX(CASE WHEN p.is_forced_plan = 1 AND p.force_failure_count > 0 THEN 1 ELSE 0 END)) AS has_force_failure, "
            + "MAX(e.last_execution_time) AS last_execution_time "
            + "FROM sys.query_store_query AS q "
            + "JOIN sys.query_store_query_text AS qt ON qt.query_text_id = q.query_text_id "
            + "JOIN sys.query_store_plan AS p ON p.query_id = q.query_id "
            + wsJoin
            + "LEFT JOIN execs AS e ON e.query_id = q.query_id "
            + "LEFT JOIN sys.objects AS o ON o.object_id = q.object_id AND q.object_id <> 0 "
            + "LEFT JOIN sys.schemas AS s ON s.schema_id = o.schema_id "
            + "WHERE 1 = 1" + filter + " "
            + "GROUP BY q.query_id, q.object_id, o.object_id, s.name, o.name, CONVERT(nvarchar(512), LEFT(qt.query_sql_text, 512)) "
            + "ORDER BY metric_value DESC, q.query_id ASC;";
    }

    private static string RegressedSql(MetricColumns m, string statistic)
    {
        if (m.IsWaitStats)
        {
            var waitExpr = WaitStatExpr(statistic, "ws");
            return Prologue
                + "WITH recent_ws AS ("
                + "SELECT p.query_id, ws.total_query_wait_time_ms, ws.avg_query_wait_time_ms, "
                + "ws.min_query_wait_time_ms, ws.max_query_wait_time_ms, ws.stdev_query_wait_time_ms, ws.last_query_wait_time_ms, "
                + "ROW_NUMBER() OVER (PARTITION BY p.query_id ORDER BY rsi.end_time DESC, ws.runtime_stats_interval_id DESC) AS rn "
                + "FROM sys.query_store_plan AS p "
                + "JOIN sys.query_store_wait_stats AS ws ON ws.plan_id = p.plan_id "
                + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = ws.runtime_stats_interval_id "
                + "WHERE rsi.end_time >= @mid_utc"
                + "), recent AS ("
                + "SELECT ws.query_id, " + waitExpr + " AS val FROM recent_ws AS ws GROUP BY ws.query_id"
                + "), hist_ws AS ("
                + "SELECT p.query_id, ws.total_query_wait_time_ms, ws.avg_query_wait_time_ms, "
                + "ws.min_query_wait_time_ms, ws.max_query_wait_time_ms, ws.stdev_query_wait_time_ms, ws.last_query_wait_time_ms, "
                + "ROW_NUMBER() OVER (PARTITION BY p.query_id ORDER BY rsi.end_time DESC, ws.runtime_stats_interval_id DESC) AS rn "
                + "FROM sys.query_store_plan AS p "
                + "JOIN sys.query_store_wait_stats AS ws ON ws.plan_id = p.plan_id "
                + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = ws.runtime_stats_interval_id "
                + "WHERE rsi.end_time >= @start_utc AND rsi.end_time < @mid_utc"
                + "), hist AS ("
                + "SELECT ws.query_id, " + waitExpr + " AS val FROM hist_ws AS ws GROUP BY ws.query_id"
                + "), scoped_execs AS ("
                + "SELECT p.query_id, SUM(rs.count_executions) AS executions, MAX(rs.last_execution_time) AS last_execution_time "
                + "FROM sys.query_store_plan AS p "
                + "JOIN sys.query_store_runtime_stats AS rs ON rs.plan_id = p.plan_id "
                + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id "
                + "WHERE rsi.end_time >= @start_utc GROUP BY p.query_id"
                + "), plans AS ("
                + "SELECT p.query_id, COUNT(DISTINCT p.plan_id) AS plan_count, "
                + "CONVERT(bit, MAX(CONVERT(int, p.is_forced_plan))) AS has_forced_plan, "
                + "CONVERT(bit, MAX(CASE WHEN p.is_forced_plan = 1 AND p.force_failure_count > 0 THEN 1 ELSE 0 END)) AS has_force_failure "
                + "FROM sys.query_store_plan AS p GROUP BY p.query_id"
                + ") "
                + "SELECT TOP (@top) "
                + "q.query_id, q.object_id, "
                + "CASE WHEN o.object_id IS NOT NULL AND s.name IS NOT NULL THEN s.name + N'.' + o.name ELSE NULL END AS object_name, "
                + "CONVERT(nvarchar(512), LEFT(qt.query_sql_text, 512)) AS sql_preview, "
                + "ISNULL(se.executions, 0) AS executions, recent.val AS metric_value, recent.val AS recent_value, hist.val AS history_value, "
                + "(recent.val - hist.val) AS regression_delta, "
                + "plans.plan_count, plans.has_forced_plan, plans.has_force_failure, se.last_execution_time "
                + "FROM recent "
                + "JOIN hist ON hist.query_id = recent.query_id "
                + "JOIN sys.query_store_query AS q ON q.query_id = recent.query_id "
                + "JOIN sys.query_store_query_text AS qt ON qt.query_text_id = q.query_text_id "
                + "JOIN plans ON plans.query_id = q.query_id "
                + "LEFT JOIN scoped_execs AS se ON se.query_id = q.query_id "
                + "LEFT JOIN sys.objects AS o ON o.object_id = q.object_id AND q.object_id <> 0 "
                + "LEFT JOIN sys.schemas AS s ON s.schema_id = o.schema_id "
                + "WHERE recent.val > hist.val "
                + "ORDER BY regression_delta DESC, q.query_id ASC;";
        }

        var expr = RuntimeStatExpr(m, statistic, "rs");
        return Prologue
            + "WITH recent_rs AS ("
            + "SELECT p.query_id, rs.count_executions, rs.last_execution_time, " + MetricSelectCols(m, "rs") + ", "
            + "ROW_NUMBER() OVER (PARTITION BY p.query_id ORDER BY rs.last_execution_time DESC, rsi.end_time DESC, rs.runtime_stats_interval_id DESC) AS rn "
            + "FROM sys.query_store_plan AS p "
            + "JOIN sys.query_store_runtime_stats AS rs ON rs.plan_id = p.plan_id "
            + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id "
            + "WHERE rsi.end_time >= @mid_utc"
            + "), recent AS ("
            + "SELECT rs.query_id, SUM(rs.count_executions) AS executions, " + expr + " AS val, MAX(rs.last_execution_time) AS last_execution_time "
            + "FROM recent_rs AS rs GROUP BY rs.query_id"
            + "), hist_rs AS ("
            + "SELECT p.query_id, rs.count_executions, " + MetricSelectCols(m, "rs") + ", "
            + "ROW_NUMBER() OVER (PARTITION BY p.query_id ORDER BY rs.last_execution_time DESC, rsi.end_time DESC, rs.runtime_stats_interval_id DESC) AS rn "
            + "FROM sys.query_store_plan AS p "
            + "JOIN sys.query_store_runtime_stats AS rs ON rs.plan_id = p.plan_id "
            + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id "
            + "WHERE rsi.end_time >= @start_utc AND rsi.end_time < @mid_utc"
            + "), hist AS ("
            + "SELECT rs.query_id, SUM(rs.count_executions) AS executions, " + expr + " AS val "
            + "FROM hist_rs AS rs GROUP BY rs.query_id"
            + "), plans AS ("
            + "SELECT p.query_id, COUNT(DISTINCT p.plan_id) AS plan_count, "
            + "CONVERT(bit, MAX(CONVERT(int, p.is_forced_plan))) AS has_forced_plan, "
            + "CONVERT(bit, MAX(CASE WHEN p.is_forced_plan = 1 AND p.force_failure_count > 0 THEN 1 ELSE 0 END)) AS has_force_failure "
            + "FROM sys.query_store_plan AS p GROUP BY p.query_id"
            + ") "
            + "SELECT TOP (@top) "
            + "q.query_id, q.object_id, "
            + "CASE WHEN o.object_id IS NOT NULL AND s.name IS NOT NULL THEN s.name + N'.' + o.name ELSE NULL END AS object_name, "
            + "CONVERT(nvarchar(512), LEFT(qt.query_sql_text, 512)) AS sql_preview, "
            + "(recent.executions + hist.executions) AS executions, recent.val AS metric_value, recent.val AS recent_value, hist.val AS history_value, "
            + "(recent.val - hist.val) AS regression_delta, "
            + "plans.plan_count, plans.has_forced_plan, plans.has_force_failure, recent.last_execution_time "
            + "FROM recent "
            + "JOIN hist ON hist.query_id = recent.query_id "
            + "JOIN sys.query_store_query AS q ON q.query_id = recent.query_id "
            + "JOIN sys.query_store_query_text AS qt ON qt.query_text_id = q.query_text_id "
            + "JOIN plans ON plans.query_id = q.query_id "
            + "LEFT JOIN sys.objects AS o ON o.object_id = q.object_id AND q.object_id <> 0 "
            + "LEFT JOIN sys.schemas AS s ON s.schema_id = o.schema_id "
            + "WHERE recent.val > hist.val "
            + "ORDER BY regression_delta DESC, q.query_id ASC;";
    }

    /// <summary>Selected query detail: 1) query text (bounded), 2) its plans (TOP 100), 3) last <= 100 interval buckets.</summary>
    public static string DetailSql(string metric, string statistic, bool supportsWaitStats)
    {
        var m = MetricOf(metric, supportsWaitStats);
        var extraMetricCols = m.IsWaitStats || m.BaseName is "duration" or "cpu_time" or "logical_io_reads"
            ? ""
            : ", " + MetricSelectCols(m, "rs");
        var baseMetricCols = "rs.avg_duration, rs.min_duration, rs.max_duration, rs.stdev_duration, rs.last_duration, "
            + "rs.avg_cpu_time, rs.min_cpu_time, rs.max_cpu_time, rs.stdev_cpu_time, rs.last_cpu_time, "
            + "rs.avg_logical_io_reads, rs.min_logical_io_reads, rs.max_logical_io_reads, rs.stdev_logical_io_reads, rs.last_logical_io_reads";

        var planMetric = m.IsWaitStats ? "ISNULL(MAX(w.wait_metric), 0.0)" : "ISNULL(" + RuntimeStatExpr(m, statistic, "rs") + ", 0.0)";
        var planWaitCte = supportsWaitStats
            ? ", wait_plan_rows AS ("
              + "SELECT ws.plan_id, ws.total_query_wait_time_ms, ws.avg_query_wait_time_ms, "
              + "ws.min_query_wait_time_ms, ws.max_query_wait_time_ms, ws.stdev_query_wait_time_ms, ws.last_query_wait_time_ms, "
              + "ROW_NUMBER() OVER (PARTITION BY ws.plan_id ORDER BY wrsi.end_time DESC, ws.runtime_stats_interval_id DESC) AS rn "
              + "FROM sys.query_store_wait_stats AS ws "
              + "JOIN sys.query_store_plan AS wp ON wp.plan_id = ws.plan_id "
              + "JOIN sys.query_store_runtime_stats_interval AS wrsi ON wrsi.runtime_stats_interval_id = ws.runtime_stats_interval_id "
              + "WHERE wp.query_id = @query_id AND wrsi.end_time >= @start_utc"
              + "), wait_plan AS ("
              + "SELECT ws.plan_id, " + WaitStatExpr(statistic, "ws") + " AS wait_metric, AVG(CONVERT(float, ws.avg_query_wait_time_ms)) AS avg_wait_ms "
              + "FROM wait_plan_rows AS ws GROUP BY ws.plan_id"
              + ")"
            : "";
        var planWaitJoin = supportsWaitStats ? "LEFT JOIN wait_plan AS w ON w.plan_id = p.plan_id " : "";
        var planWaitCol = supportsWaitStats ? "MAX(w.avg_wait_ms)" : "CONVERT(float, NULL)";

        var intervalMetric = m.IsWaitStats ? "ISNULL(MAX(wi.wait_metric), 0.0)" : "ISNULL(" + RuntimeStatExpr(m, statistic, "rs") + ", 0.0)";
        var intervalWaitCte = supportsWaitStats
            ? ", wait_int_rows AS ("
              + "SELECT ws.runtime_stats_interval_id, ws.plan_id, ws.total_query_wait_time_ms, ws.avg_query_wait_time_ms, "
              + "ws.min_query_wait_time_ms, ws.max_query_wait_time_ms, ws.stdev_query_wait_time_ms, ws.last_query_wait_time_ms, "
              + "ROW_NUMBER() OVER (PARTITION BY ws.runtime_stats_interval_id, ws.plan_id ORDER BY ws.wait_stats_id DESC) AS rn "
              + "FROM sys.query_store_wait_stats AS ws "
              + "JOIN sys.query_store_plan AS wp ON wp.plan_id = ws.plan_id "
              + "JOIN sys.query_store_runtime_stats_interval AS wrsi ON wrsi.runtime_stats_interval_id = ws.runtime_stats_interval_id "
              + "WHERE wp.query_id = @query_id AND wrsi.end_time >= @start_utc"
              + "), wait_int AS ("
              + "SELECT ws.runtime_stats_interval_id, ws.plan_id, " + WaitStatExpr(statistic, "ws") + " AS wait_metric, AVG(CONVERT(float, ws.avg_query_wait_time_ms)) AS avg_wait_ms "
              + "FROM wait_int_rows AS ws GROUP BY ws.runtime_stats_interval_id, ws.plan_id"
              + ")"
            : "";
        var intervalWaitJoin = supportsWaitStats ? "LEFT JOIN wait_int AS wi ON wi.runtime_stats_interval_id = rs.runtime_stats_interval_id AND wi.plan_id = rs.plan_id " : "";
        var intervalWaitCol = supportsWaitStats ? "MAX(wi.avg_wait_ms)" : "CONVERT(float, NULL)";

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
            + "SELECT rs.plan_id, rs.count_executions, rs.last_execution_time, " + baseMetricCols + extraMetricCols + ", "
            + "ROW_NUMBER() OVER (PARTITION BY rs.plan_id ORDER BY rs.last_execution_time DESC, rsi.end_time DESC, rs.runtime_stats_interval_id DESC) AS rn "
            + "FROM sys.query_store_plan AS p "
            + "JOIN sys.query_store_runtime_stats AS rs ON rs.plan_id = p.plan_id "
            + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id "
            + "WHERE p.query_id = @query_id AND rsi.end_time >= @start_utc"
            + ")" + planWaitCte + " "
            + "SELECT TOP (100) p.plan_id, p.query_id, p.is_forced_plan, p.force_failure_count, p.last_force_failure_reason_desc, "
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
            + "WITH scoped_int AS ("
            + "SELECT rsi.runtime_stats_interval_id, rsi.start_time, rsi.end_time, p.plan_id, rs.count_executions, " + baseMetricCols + extraMetricCols + ", "
            + "ROW_NUMBER() OVER (PARTITION BY rsi.runtime_stats_interval_id, p.plan_id ORDER BY rs.last_execution_time DESC, rs.runtime_stats_id DESC) AS rn "
            + "FROM sys.query_store_plan AS p "
            + "JOIN sys.query_store_runtime_stats AS rs ON rs.plan_id = p.plan_id "
            + "JOIN sys.query_store_runtime_stats_interval AS rsi ON rsi.runtime_stats_interval_id = rs.runtime_stats_interval_id "
            + "WHERE p.query_id = @query_id AND rsi.end_time >= @start_utc"
            + ")" + intervalWaitCte + " "
            + "SELECT TOP (101) rs.runtime_stats_interval_id, rs.start_time, rs.end_time, rs.plan_id, "
            + "SUM(rs.count_executions) AS executions, "
            + intervalMetric + " AS metric_value, "
            + "CASE WHEN SUM(CONVERT(float, rs.count_executions)) > 0 THEN SUM(CONVERT(float, rs.count_executions) * CONVERT(float, rs.avg_duration)) / SUM(CONVERT(float, rs.count_executions)) * 0.001 ELSE 0.0 END AS avg_duration_ms, "
            + "CASE WHEN SUM(CONVERT(float, rs.count_executions)) > 0 THEN SUM(CONVERT(float, rs.count_executions) * CONVERT(float, rs.avg_cpu_time)) / SUM(CONVERT(float, rs.count_executions)) * 0.001 ELSE 0.0 END AS avg_cpu_ms, "
            + "CASE WHEN SUM(CONVERT(float, rs.count_executions)) > 0 THEN SUM(CONVERT(float, rs.count_executions) * CONVERT(float, rs.avg_logical_io_reads)) / SUM(CONVERT(float, rs.count_executions)) ELSE 0.0 END AS avg_logical_reads, "
            + intervalWaitCol + " AS avg_wait_ms "
            + "FROM scoped_int AS rs "
            + intervalWaitJoin
            + "GROUP BY rs.runtime_stats_interval_id, rs.start_time, rs.end_time, rs.plan_id "
            + "ORDER BY rs.start_time DESC, rs.plan_id ASC;";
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
    /// fixed prologue, zero secrets, no chained LEFT JOIN time-window leaks, GROUP BY hygiene, and strict SQL Server 2016 wait-stats gating.</summary>
    public static List<string> Lint(string sql, bool supportsWaitStats, bool requireTopCap = false)
    {
        var problems = new List<string>();
        if (!sql.StartsWith(Prologue, StringComparison.Ordinal)) problems.Add("missing fixed Query Store prologue");
        problems.AddRange(CatalogSql.SecretUses(sql));
        problems.AddRange(CatalogSql.GluedNumbers(sql));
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
