using System.Data;

namespace Varia.Backend.Activity;

/// <summary>Constant SQL for Activity Monitor's direct plan peek (<c>activity.sessionPlan</c>): View Live Plan
/// (<c>sys.dm_exec_query_statistics_xml</c>) and View Cached Plan (<c>sys.dm_exec_query_plan</c> with
/// <c>sys.dm_exec_text_query_plan</c> fallback). Every statement binds <c>(session_id, request_id, connection_id)</c>
/// alongside <c>login_time</c> and <c>start_time</c> (matching both physical and MARS logical connections via
/// <c>parent_connection_id</c>, and preserving NULL-connection system sessions via <c>LEFT JOIN</c>) so SPID reuse can
/// never return another session's or request's execution plan, and enforces the 16 MiB XML cap before materialising
/// oversized Showplan text.</summary>
internal static class ActivityPlanSql
{
    public const string Method = "activity.sessionPlan";

    private static ActivityParameter Int(string name) => new(name, SqlDbType.Int);
    private static ActivityParameter BigInt(string name) => new(name, SqlDbType.BigInt);
    private static ActivityParameter LoginTime(string name) => new(name, SqlDbType.DateTime);
    private static ActivityParameter GuidParam(string name) => new(name, SqlDbType.UniqueIdentifier);
    private static readonly HashSet<string> NoLiterals = [];

    private static readonly ActivityParameter[] PlanParameters =
    [
        Int("@session_id"),
        LoginTime("@login_time"),
        Int("@sql_request_id"),
        GuidParam("@sql_connection_id"),
        LoginTime("@start_time"),
        BigInt("@max_utf16_bytes")
    ];

    /// <summary>Checks session existence, login_time and physical/MARS connection_id before joining request/plan DMVs
    /// so an ended or reused SPID is reported cleanly.</summary>
    public static readonly ActivityStatement Identity = new(Method, "identity",
        "SELECT TOP (1) s.session_id,\n"
        + "       CONVERT(bit, CASE WHEN s.login_time = @login_time THEN 1 ELSE 0 END) AS same_login,\n"
        + "       CONVERT(bit, CASE WHEN @sql_connection_id IS NULL OR c.connection_id = @sql_connection_id OR c.parent_connection_id = @sql_connection_id THEN 1 ELSE 0 END) AS same_connection,\n"
        + "       COALESCE(c.parent_connection_id, c.connection_id) AS connection_id\n"
        + "FROM sys.dm_exec_sessions AS s\n"
        + "LEFT JOIN sys.dm_exec_connections AS c ON c.session_id = s.session_id\n"
        + "WHERE s.session_id = @session_id\n"
        + "ORDER BY CASE WHEN @sql_connection_id IS NOT NULL AND (c.connection_id = @sql_connection_id OR c.parent_connection_id = @sql_connection_id) THEN 0 ELSE 1 END,\n"
        + "         CASE WHEN c.parent_connection_id IS NULL THEN 0 ELSE 1 END,\n"
        + "         c.connect_time;",
        ["session_id", "same_login", "same_connection", "connection_id"],
        [Int("@session_id"), LoginTime("@login_time"), GuidParam("@sql_connection_id")],
        ["sessionPlan"], NoLiterals);

    /// <summary>View Live Plan: reads <c>sys.dm_exec_query_statistics_xml</c> for the bound request. On SQL Server
    /// 2016–2017 this requires trace flag 7412 / lightweight query profiling (enabled by default from SQL Server 2019);
    /// OUTER APPLY keeps the request row when live stats XML is NULL so the caller can distinguish unavailable from ended,
    /// and CROSS APPLY serializes XML to <c>nvarchar(max)</c> once.</summary>
    public static readonly ActivityStatement Live = new(Method, "live",
        "SELECT TOP (1) r.request_id, r.start_time, r.connection_id, d.name AS database_name,\n"
        + "       DATALENGTH(p.plan_text) AS xml_bytes,\n"
        + "       CASE WHEN DATALENGTH(p.plan_text) <= @max_utf16_bytes\n"
        + "            THEN p.plan_text ELSE NULL END AS plan_xml\n"
        + "FROM sys.dm_exec_requests AS r\n"
        + "JOIN sys.dm_exec_sessions AS s ON s.session_id = r.session_id\n"
        + "LEFT JOIN sys.dm_exec_connections AS c ON c.connection_id = r.connection_id\n"
        + "LEFT JOIN sys.databases AS d ON d.database_id = r.database_id\n"
        + "OUTER APPLY (SELECT q.query_plan FROM sys.dm_exec_query_statistics_xml(r.session_id) AS q WHERE q.request_id = r.request_id) AS lp\n"
        + "CROSS APPLY (SELECT CONVERT(nvarchar(max), lp.query_plan) AS plan_text) AS p\n"
        + "WHERE r.session_id = @session_id\n"
        + "  AND s.login_time = @login_time\n"
        + "  AND (@sql_request_id IS NULL OR r.request_id = @sql_request_id)\n"
        + "  AND (@sql_connection_id IS NULL OR c.connection_id = @sql_connection_id OR c.parent_connection_id = @sql_connection_id)\n"
        + "  AND (@start_time IS NULL OR r.start_time = @start_time)\n"
        + "ORDER BY CASE WHEN r.blocking_session_id > 0 THEN 0 ELSE 1 END, r.request_id;",
        ["request_id", "start_time", "connection_id", "database_name", "xml_bytes", "plan_xml"],
        PlanParameters, ["sessionPlan"], NoLiterals);

    /// <summary>View Cached Plan (primary): reads <c>sys.dm_exec_query_plan(r.plan_handle)</c> for the bound request,
    /// serializing XML to <c>nvarchar(max)</c> once via CROSS APPLY.</summary>
    public static readonly ActivityStatement Cached = new(Method, "cached",
        "SELECT TOP (1) r.request_id, r.start_time, r.connection_id, d.name AS database_name,\n"
        + "       r.plan_handle, r.statement_start_offset, r.statement_end_offset,\n"
        + "       DATALENGTH(p.plan_text) AS xml_bytes,\n"
        + "       CASE WHEN DATALENGTH(p.plan_text) <= @max_utf16_bytes\n"
        + "            THEN p.plan_text ELSE NULL END AS plan_xml\n"
        + "FROM sys.dm_exec_requests AS r\n"
        + "JOIN sys.dm_exec_sessions AS s ON s.session_id = r.session_id\n"
        + "LEFT JOIN sys.dm_exec_connections AS c ON c.connection_id = r.connection_id\n"
        + "LEFT JOIN sys.databases AS d ON d.database_id = r.database_id\n"
        + "OUTER APPLY sys.dm_exec_query_plan(r.plan_handle) AS qp\n"
        + "CROSS APPLY (SELECT CONVERT(nvarchar(max), qp.query_plan) AS plan_text) AS p\n"
        + "WHERE r.session_id = @session_id\n"
        + "  AND s.login_time = @login_time\n"
        + "  AND (@sql_request_id IS NULL OR r.request_id = @sql_request_id)\n"
        + "  AND (@sql_connection_id IS NULL OR c.connection_id = @sql_connection_id OR c.parent_connection_id = @sql_connection_id)\n"
        + "  AND (@start_time IS NULL OR r.start_time = @start_time)\n"
        + "ORDER BY CASE WHEN r.blocking_session_id > 0 THEN 0 ELSE 1 END, r.request_id;",
        ["request_id", "start_time", "connection_id", "database_name", "plan_handle", "statement_start_offset", "statement_end_offset", "xml_bytes", "plan_xml"],
        PlanParameters, ["sessionPlan"], NoLiterals);

    /// <summary>View Cached Plan (fallback): reads <c>sys.dm_exec_text_query_plan(r.plan_handle, r.statement_start_offset,
    /// r.statement_end_offset)</c> when <c>sys.dm_exec_query_plan</c> returns NULL or fails XML nesting depth (error 6335),
    /// re-binding <c>(session_id, request_id, connection_id)</c> and <c>login_time</c>/<c>start_time</c> against reuse.</summary>
    public static readonly ActivityStatement CachedText = new(Method, "cachedText",
        "SELECT TOP (1) r.request_id, r.start_time, r.connection_id, d.name AS database_name,\n"
        + "       DATALENGTH(tp.query_plan) AS xml_bytes,\n"
        + "       CASE WHEN DATALENGTH(tp.query_plan) <= @max_utf16_bytes\n"
        + "            THEN tp.query_plan ELSE NULL END AS plan_xml\n"
        + "FROM sys.dm_exec_requests AS r\n"
        + "JOIN sys.dm_exec_sessions AS s ON s.session_id = r.session_id\n"
        + "LEFT JOIN sys.dm_exec_connections AS c ON c.connection_id = r.connection_id\n"
        + "LEFT JOIN sys.databases AS d ON d.database_id = r.database_id\n"
        + "OUTER APPLY sys.dm_exec_text_query_plan(r.plan_handle, r.statement_start_offset, r.statement_end_offset) AS tp\n"
        + "WHERE r.session_id = @session_id\n"
        + "  AND s.login_time = @login_time\n"
        + "  AND (@sql_request_id IS NULL OR r.request_id = @sql_request_id)\n"
        + "  AND (@sql_connection_id IS NULL OR c.connection_id = @sql_connection_id OR c.parent_connection_id = @sql_connection_id)\n"
        + "  AND (@start_time IS NULL OR r.start_time = @start_time)\n"
        + "ORDER BY CASE WHEN r.blocking_session_id > 0 THEN 0 ELSE 1 END, r.request_id;",
        ["request_id", "start_time", "connection_id", "database_name", "xml_bytes", "plan_xml"],
        PlanParameters, ["sessionPlan"], NoLiterals);

    public static IReadOnlyList<ActivityStatement> All { get; } = [Identity, Live, Cached, CachedText];
}
