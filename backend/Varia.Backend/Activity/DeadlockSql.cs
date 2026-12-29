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
/// Reads SQL Server's built-in <c>system_health</c> Extended Events session from <c>ring_buffer</c> (materializing
/// <c>t.target_data</c> once into a local <c>@doc xml</c> variable via <c>TRY_CAST</c> before server-side
/// <c>OUTER APPLY @doc.nodes('/RingBufferTarget/event[@name="xml_deadlock_report"]')</c> shredding so SQL Server
/// never re-casts or re-shreds the 4 MB XML per row, while invalid-XML truncation falls back to bounded raw-text
/// salvage) and from the single latest rollover <c>.xel</c> file via <c>sys.fn_xe_file_target_read_file</c> ordered
/// newest-first with bounded row/character caps, <c>LOCK_TIMEOUT</c>, <c>DEADLOCK_PRIORITY LOW</c>, and
/// <c>OPTION (MAXDOP 1)</c>.</summary>
internal static partial class DeadlockSql
{
    public const string ListMethod = "deadlocks.list";
    public const string GetMethod = "deadlocks.get";

    public const string Prologue =
        OwnSql.Marker + "SET LOCK_TIMEOUT 2000; SET DEADLOCK_PRIORITY LOW; SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;\n";

    private static DeadlockParameter Int(string name) => new(name, SqlDbType.Int);
    private static DeadlockParameter BigInt(string name) => new(name, SqlDbType.BigInt);
    private static DeadlockParameter NVarChar(string name, int size) => new(name, SqlDbType.NVarChar, size);

    /// <summary>Materializes <c>system_health</c>'s <c>ring_buffer</c> XML once into a local <c>@doc xml</c> variable
    /// via <c>TRY_CAST</c> and shreds <c>xml_deadlock_report</c> events via <c>OUTER APPLY @doc.nodes(...)</c>, ordered
    /// newest-first up to <c>@row_cap</c>. Returns 0 rows when <c>system_health</c> has no <c>ring_buffer</c> target,
    /// preserves a single row when 0 deadlocks exist or when invalid-XML truncation makes <c>TRY_CAST</c> return NULL
    /// (<c>was_truncated = 1</c> with bounded <c>raw_target_data</c> for linear salvage), and reports
    /// <c>output_truncated = 1</c> when SQL Server returns valid XML marked <c>truncated="1"</c> (which omits the
    /// newest ring-buffer events).</summary>
    public static readonly DeadlockStatement RingBuffer = new(
        "ringBuffer",
        Prologue
        + "DECLARE @raw nvarchar(max), @doc xml, @found bit = 0, @was_truncated bit = 0, @output_truncated bit = 0;\n"
        + "SELECT TOP (1)\n"
        + "       @raw = t.target_data,\n"
        + "       @found = 1\n"
        + "FROM sys.dm_xe_sessions AS s\n"
        + "JOIN sys.dm_xe_session_targets AS t ON t.event_session_address = s.address\n"
        + "WHERE s.name = N'system_health'\n"
        + "  AND t.target_name = N'ring_buffer'\n"
        + "OPTION (MAXDOP 1);\n"
        + "SET @doc = TRY_CAST(@raw AS xml);\n"
        + "SET @was_truncated = CONVERT(bit, CASE WHEN @doc IS NULL AND @raw IS NOT NULL THEN 1 ELSE 0 END);\n"
        + "SET @raw = CASE WHEN @doc IS NULL THEN LEFT(@raw, @max_chars) END;\n"
        + "SET @output_truncated = CONVERT(bit, ISNULL(@doc.value('(/RingBufferTarget/@truncated)[1]', 'int'), 0));\n"
        + "SELECT TOP (@row_cap)\n"
        + "       LEFT(CONVERT(nvarchar(max), e.node.query('.')), @max_chars) AS event_xml,\n"
        + "       @was_truncated AS was_truncated,\n"
        + "       @raw AS raw_target_data,\n"
        + "       @output_truncated AS output_truncated\n"
        + "FROM (VALUES (1)) AS v(one)\n"
        + "OUTER APPLY @doc.nodes('/RingBufferTarget/event[@name=\"xml_deadlock_report\"]') AS e(node)\n"
        + "WHERE @found = 1\n"
        + "ORDER BY e.node.value('(@timestamp)[1]', 'nvarchar(64)') DESC\n"
        + "OPTION (MAXDOP 1);",
        ["event_xml", "was_truncated", "raw_target_data", "output_truncated"],
        [Int("@row_cap"), Int("@max_chars")]);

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

    /// <summary>Reads the most recent bounded xml_deadlock_report events from the single latest rollover .xel file
    /// ordered by file_offset DESC (TopN Sort keeps at most @row_cap rows in memory). Compatible with SQL Server 2016–2025
    /// and Azure SQL Managed Instance (does not depend on SQL 2017+ timestamp_utc column).</summary>
    public static readonly DeadlockStatement XelFileList = new(
        "xelFileList",
        Prologue
        + "SELECT TOP (@row_cap)\n"
        + "       f.file_name,\n"
        + "       f.file_offset,\n"
        + "       LEFT(f.event_data, @max_chars) AS event_data\n"
        + "FROM sys.fn_xe_file_target_read_file(@xel_file, NULL, @initial_file, @initial_offset) AS f\n"
        + "WHERE f.object_name = N'xml_deadlock_report'\n"
        + "ORDER BY f.file_offset DESC\n"
        + "OPTION (MAXDOP 1);",
        ["file_name", "file_offset", "event_data"],
        [Int("@row_cap"), Int("@max_chars"), NVarChar("@xel_file", 1024), NVarChar("@initial_file", 1024), BigInt("@initial_offset")]);

    /// <summary>Scans the single latest rollover .xel file via <c>sys.fn_xe_file_target_read_file</c> with NULL
    /// <c>@initial_file</c>/<c>@initial_offset</c> (because SQL Server treats <c>@initial_offset</c> as exclusive-skip
    /// <c>f.file_offset &gt; @initial_offset</c>) and filters <c>WHERE f.object_name = N'xml_deadlock_report' AND f.file_offset = @target_offset</c>,
    /// returning up to 16 events sharing that buffer offset so the caller can disambiguate by XML hash.</summary>
    public static readonly DeadlockStatement XelFileSingle = new(
        "xelFileSingle",
        Prologue
        + "SELECT TOP (16)\n"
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

    [GeneratedRegex(@"\bTRY_CAST\s*\([^)]*\bAS\s+xml\b[^;]*\.nodes\s*\(", RegexOptions.IgnoreCase)]
    private static partial Regex InlineXmlCastNodes();

    [GeneratedRegex(@"\bAPPLY\s*\(\s*VALUES\s*\([^)]*\bTRY_CAST\s*\([^)]*\bAS\s+xml\b", RegexOptions.IgnoreCase)]
    private static partial Regex InlineApplyXmlCast();

    [GeneratedRegex(@"(?<receiver>(?:@[A-Za-z_][A-Za-z0-9_]*|[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*|\)))\s*\.nodes\s*\(", RegexOptions.IgnoreCase)]
    private static partial Regex NodesReceiver();

    [GeneratedRegex(@"\bDECLARE\s+([^;]+);", RegexOptions.IgnoreCase)]
    private static partial Regex DeclareBlock();

    [GeneratedRegex(@"(@[A-Za-z_][A-Za-z0-9_]*)\s+(?:xml|bit|int|bigint|smallint|tinyint|nvarchar|varchar|nchar|char|varbinary)\b", RegexOptions.IgnoreCase)]
    private static partial Regex DeclaredLocalVariable();

    [GeneratedRegex(@"@[A-Za-z_][A-Za-z0-9_]*")]
    private static partial Regex ParameterUsage();

    [GeneratedRegex(@"N?'(?:''|[^'])*'")]
    private static partial Regex SqlStringLiteral();

    /// <summary>Offline lint enforcing constant read-only safety, MAXDOP 1, LOCK_TIMEOUT, TRY_CAST safety, materialized
    /// local XML variables before <c>.nodes()</c>, and no wildcard <c>.xel</c> literals.</summary>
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
        var textWithoutStrings = SqlStringLiteral().Replace(statement.Text, "''");

        var localVars = new HashSet<string>(StringComparer.Ordinal);
        foreach (Match block in DeclareBlock().Matches(textWithoutStrings))
        {
            foreach (Match local in DeclaredLocalVariable().Matches(block.Groups[1].Value))
                localVars.Add(local.Groups[1].Value);
        }

        if (InlineXmlCastNodes().IsMatch(textWithoutStrings) || InlineApplyXmlCast().IsMatch(textWithoutStrings))
            problems.Add($"{statement.Id}: must materialize TRY_CAST(... AS xml) into a local @var before calling .nodes().");
        foreach (Match nodesMatch in NodesReceiver().Matches(textWithoutStrings))
        {
            var receiver = nodesMatch.Groups["receiver"].Value;
            if (!localVars.Contains(receiver))
                problems.Add($"{statement.Id}: .nodes() must shred a locally declared @xml variable, not inline expression '{receiver}'.");
        }

        foreach (var local in localVars)
        {
            if (declared.Contains(local))
                problems.Add($"{statement.Id}: local variable {local} shadows declared parameter.");
        }

        var used = ParameterUsage().Matches(textWithoutStrings).Select(m => m.Value).ToHashSet(StringComparer.Ordinal);
        foreach (var name in used)
        {
            if (!declared.Contains(name) && !localVars.Contains(name))
                problems.Add($"{statement.Id}: undeclared parameter {name}.");
        }
        foreach (var name in declared)
        {
            if (!used.Contains(name)) problems.Add($"{statement.Id}: unused parameter {name}.");
        }
        return problems;
    }
}
