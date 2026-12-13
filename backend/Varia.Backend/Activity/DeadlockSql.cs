using System.Data;
using System.Text.RegularExpressions;

namespace Varia.Backend.Activity;

internal sealed record DeadlockParameter(string Name, SqlDbType Type, int Size = 0);

internal sealed record DeadlockStatement(
    string Id,
    string Text,
    IReadOnlyList<string> Columns,
    IReadOnlyList<DeadlockParameter> Parameters);

/// <summary>Constant, parameterized read-only SQL for <c>deadlocks.list</c> and <c>deadlocks.get</c>.
/// Reads SQL Server's built-in <c>system_health</c> Extended Events session from <c>ring_buffer</c> (using
/// <c>TRY_CAST</c> so 4 MB XML truncation never raises unhandled error 9400) and from the single latest rollover
/// <c>.xel</c> file via <c>sys.fn_xe_file_target_read_file</c> with bounded offset, row cap, character cap,
/// <c>LOCK_TIMEOUT</c>, <c>DEADLOCK_PRIORITY LOW</c>, and <c>OPTION (MAXDOP 1)</c>.</summary>
internal static partial class DeadlockSql
{
    public const string ListMethod = "deadlocks.list";
    public const string GetMethod = "deadlocks.get";

    public const string Prologue =
        "SET LOCK_TIMEOUT 2000; SET DEADLOCK_PRIORITY LOW; SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;\n";

    private static DeadlockParameter Int(string name) => new(name, SqlDbType.Int);
    private static DeadlockParameter BigInt(string name) => new(name, SqlDbType.BigInt);
    private static DeadlockParameter NVarChar(string name, int size) => new(name, SqlDbType.NVarChar, size);

    /// <summary>Reads system_health's ring_buffer target safely via TRY_CAST so 4 MB truncation returns NULL + was_truncated=1
    /// alongside bounded raw_target_data for salvage instead of aborting with SQL error 9400.</summary>
    public static readonly DeadlockStatement RingBuffer = new(
        "ringBuffer",
        Prologue
        + "SELECT TOP (1)\n"
        + "       CONVERT(nvarchar(max), TRY_CAST(t.target_data AS xml)) AS ring_xml,\n"
        + "       CONVERT(bit, CASE WHEN TRY_CAST(t.target_data AS xml) IS NULL AND t.target_data IS NOT NULL THEN 1 ELSE 0 END) AS was_truncated,\n"
        + "       LEFT(t.target_data, @max_chars) AS raw_target_data\n"
        + "FROM sys.dm_xe_sessions AS s\n"
        + "JOIN sys.dm_xe_session_targets AS t ON t.event_session_address = s.address\n"
        + "WHERE s.name = N'system_health'\n"
        + "  AND t.target_name = N'ring_buffer'\n"
        + "OPTION (MAXDOP 1);",
        ["ring_xml", "was_truncated", "raw_target_data"],
        [Int("@max_chars")]);

    /// <summary>Fallback query if SQL Server raises XML error 9400 while reading ring_buffer; fetches bounded raw text only.</summary>
    public static readonly DeadlockStatement RingBufferRawFallback = new(
        "ringBufferRawFallback",
        Prologue
        + "SELECT TOP (1)\n"
        + "       LEFT(t.target_data, @max_chars) AS raw_target_data\n"
        + "FROM sys.dm_xe_sessions AS s\n"
        + "JOIN sys.dm_xe_session_targets AS t ON t.event_session_address = s.address\n"
        + "WHERE s.name = N'system_health'\n"
        + "  AND t.target_name = N'ring_buffer'\n"
        + "OPTION (MAXDOP 1);",
        ["raw_target_data"],
        [Int("@max_chars")]);

    /// <summary>Discovers the single active rollover .xel file path of the system_health event_file target.</summary>
    public static readonly DeadlockStatement EventFileTarget = new(
        "eventFileTarget",
        Prologue
        + "SELECT TOP (1)\n"
        + "       LEFT(t.target_data, @max_chars) AS target_data\n"
        + "FROM sys.dm_xe_sessions AS s\n"
        + "JOIN sys.dm_xe_session_targets AS t ON t.event_session_address = s.address\n"
        + "WHERE s.name = N'system_health'\n"
        + "  AND t.target_name = N'event_file'\n"
        + "OPTION (MAXDOP 1);",
        ["target_data"],
        [Int("@max_chars")]);

    /// <summary>Reads bounded xml_deadlock_report events from the single latest rollover .xel file with optional initial
    /// file/offset bounds and OPTION (MAXDOP 1). Compatible with SQL Server 2016–2025 and Azure SQL Managed Instance
    /// (does not depend on SQL 2017+ timestamp_utc column).</summary>
    public static readonly DeadlockStatement XelFileList = new(
        "xelFileList",
        Prologue
        + "SELECT TOP (@row_cap)\n"
        + "       f.file_name,\n"
        + "       f.file_offset,\n"
        + "       LEFT(f.event_data, @max_chars) AS event_data\n"
        + "FROM sys.fn_xe_file_target_read_file(@xel_file, NULL, @initial_file, @initial_offset) AS f\n"
        + "WHERE f.object_name = N'xml_deadlock_report'\n"
        + "OPTION (MAXDOP 1);",
        ["file_name", "file_offset", "event_data"],
        [Int("@row_cap"), Int("@max_chars"), NVarChar("@xel_file", 1024), NVarChar("@initial_file", 1024), BigInt("@initial_offset")]);

    /// <summary>Direct offset lookup of a single xml_deadlock_report event inside the bounded rollover .xel file.</summary>
    public static readonly DeadlockStatement XelFileSingle = new(
        "xelFileSingle",
        Prologue
        + "SELECT TOP (1)\n"
        + "       f.file_name,\n"
        + "       f.file_offset,\n"
        + "       LEFT(f.event_data, @max_chars) AS event_data\n"
        + "FROM sys.fn_xe_file_target_read_file(@xel_file, NULL, @initial_file, @initial_offset) AS f\n"
        + "WHERE f.object_name = N'xml_deadlock_report'\n"
        + "  AND f.file_offset = @target_offset\n"
        + "OPTION (MAXDOP 1);",
        ["file_name", "file_offset", "event_data"],
        [Int("@max_chars"), NVarChar("@xel_file", 1024), NVarChar("@initial_file", 1024), BigInt("@initial_offset"), BigInt("@target_offset")]);

    public static IReadOnlyList<DeadlockStatement> All { get; } =
        [RingBuffer, RingBufferRawFallback, EventFileTarget, XelFileList, XelFileSingle];

    [GeneratedRegex(@"\b(INSERT|UPDATE|DELETE|MERGE|DROP|CREATE|ALTER|TRUNCATE|EXEC|EXECUTE|KILL|DBCC|GRANT|REVOKE|DENY)\b", RegexOptions.IgnoreCase)]
    private static partial Regex ForbiddenDmlDdl();

    [GeneratedRegex(@"(?<!TRY_)CAST\s*\([^)]*\bAS\s+xml\b", RegexOptions.IgnoreCase)]
    private static partial Regex UnsafeXmlCast();

    [GeneratedRegex(@"@[A-Za-z_][A-Za-z0-9_]*")]
    private static partial Regex ParameterUsage();

    /// <summary>Offline lint enforcing constant read-only safety, MAXDOP 1, LOCK_TIMEOUT, TRY_CAST safety, and no wildcard .xel literals.</summary>
    public static List<string> Lint(DeadlockStatement statement)
    {
        var problems = new List<string>();
        if (!statement.Text.Contains("SET LOCK_TIMEOUT", StringComparison.Ordinal))
            problems.Add($"{statement.Id}: missing SET LOCK_TIMEOUT.");
        if (!statement.Text.Contains("SET DEADLOCK_PRIORITY LOW", StringComparison.Ordinal))
            problems.Add($"{statement.Id}: missing SET DEADLOCK_PRIORITY LOW.");
        if (!statement.Text.TrimEnd().EndsWith("OPTION (MAXDOP 1);", StringComparison.Ordinal))
            problems.Add($"{statement.Id}: must end with OPTION (MAXDOP 1);");
        if (ForbiddenDmlDdl().IsMatch(statement.Text))
            problems.Add($"{statement.Id}: contains forbidden DML/DDL keyword.");
        if (UnsafeXmlCast().IsMatch(statement.Text))
            problems.Add($"{statement.Id}: must use TRY_CAST(... AS xml) instead of raw CAST(... AS xml).");
        if (statement.Text.Contains("*.xel", StringComparison.OrdinalIgnoreCase))
            problems.Add($"{statement.Id}: must never scan wildcard *.xel paths.");
        if (statement.Text.Contains("timestamp_utc", StringComparison.OrdinalIgnoreCase))
            problems.Add($"{statement.Id}: must not reference SQL 2017+ timestamp_utc column so SQL 2016 stays supported.");

        var declared = statement.Parameters.Select(p => p.Name).ToHashSet(StringComparer.Ordinal);
        var used = ParameterUsage().Matches(statement.Text).Select(m => m.Value).ToHashSet(StringComparer.Ordinal);
        foreach (var name in used)
        {
            if (!declared.Contains(name)) problems.Add($"{statement.Id}: undeclared parameter {name}.");
        }
        foreach (var name in declared)
        {
            if (!used.Contains(name)) problems.Add($"{statement.Id}: unused parameter {name}.");
        }
        return problems;
    }
}
