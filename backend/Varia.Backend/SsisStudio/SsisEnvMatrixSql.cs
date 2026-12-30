using System.Text.RegularExpressions;

namespace Varia.Backend.SsisStudio;

/// <summary>
/// Constant parameterized T-SQL statements for the Live <c>SSISDB</c> Environment Matrix (PR 7D):
/// RCSI-safe, <c>TOP (@take)</c>-bounded, no hardcoded <c>SSISDB</c>, and unconditional
/// <c>CASE WHEN ...sensitive = 1 THEN NULL ELSE ... END</c> guards on both <c>catalog.object_parameters</c>
/// and <c>catalog.environment_variables</c>. Checked offline by <see cref="Lint"/>.
/// </summary>
internal static partial class SsisEnvMatrixSql
{
    public const string ReadRcsi =
        "SELECT d.[is_read_committed_snapshot_on] FROM sys.databases AS d WHERE d.[name] = @catalog;";

    public const string ListFoldersAndProjects =
        "SELECT TOP (@take) f.[folder_id], f.[name], p.[project_id], p.[name] "
        + "FROM [catalog].[folders] AS f "
        + "LEFT JOIN [catalog].[projects] AS p ON p.[folder_id] = f.[folder_id] "
        + "ORDER BY f.[name], p.[name];";

    public const string ListEnvironments =
        "SELECT TOP (@take) f.[name], e.[environment_id], e.[name], e.[description], "
        + "(SELECT COUNT_BIG(*) FROM [catalog].[environment_variables] AS v WHERE v.[environment_id] = e.[environment_id]) "
        + "FROM [catalog].[environments] AS e "
        + "JOIN [catalog].[folders] AS f ON f.[folder_id] = e.[folder_id] "
        + "ORDER BY f.[name], e.[name];";

    public const string ProjectLookup =
        "SELECT p.[project_id] "
        + "FROM [catalog].[projects] AS p "
        + "JOIN [catalog].[folders] AS f ON f.[folder_id] = p.[folder_id] "
        + "WHERE f.[name] = @folder_name AND p.[name] = @project_name;";

    public const string ProjectObjectParameters =
        "SELECT TOP (@take) p.[object_type], p.[object_name], p.[parameter_name], p.[data_type], "
        + "p.[sensitive], p.[required], "
        + "CASE WHEN p.[sensitive] = 1 THEN NULL ELSE CONVERT(nvarchar(4000), p.[design_default_value]) END, "
        + "CASE WHEN p.[sensitive] = 1 THEN NULL ELSE CONVERT(nvarchar(4000), p.[default_value]) END, "
        + "p.[value_type], p.[value_set], p.[referenced_variable_name] "
        + "FROM [catalog].[object_parameters] AS p "
        + "WHERE p.[project_id] = @project_id AND p.[object_type] IN (20, 30) "
        + "ORDER BY p.[object_type], p.[object_name], p.[parameter_name];";

    public const string ProjectEnvironmentReferences =
        "SELECT TOP (@take) r.[reference_id], r.[reference_type], r.[environment_folder_name], r.[environment_name], r.[validation_status] "
        + "FROM [catalog].[environment_references] AS r "
        + "WHERE r.[project_id] = @project_id "
        + "ORDER BY r.[reference_id];";

    // The server says which variables a sensitive parameter of the project uses, over every parameter, so the parameter
    // listing's row limit cannot uncover a value; UPPER because the comparison matches names without case.
    public const string EnvironmentVariables =
        "SELECT TOP (@take) v.[name], v.[type], v.[sensitive], "
        + "CASE WHEN v.[sensitive] = 1 OR used.masked = 1 THEN NULL ELSE CONVERT(nvarchar(4000), v.[value]) END, "
        + "v.[description], used.masked "
        + "FROM [catalog].[environment_variables] AS v "
        + "CROSS APPLY (SELECT CONVERT(bit, CASE WHEN EXISTS (SELECT 1 FROM [catalog].[object_parameters] AS op "
        + "WHERE op.[project_id] = @project_id AND op.[sensitive] = 1 "
        + "AND UPPER(COALESCE(op.[referenced_variable_name], op.[parameter_name])) = UPPER(v.[name])) THEN 1 ELSE 0 END) AS masked) AS used "
        + "JOIN [catalog].[environments] AS e ON e.[environment_id] = v.[environment_id] "
        + "JOIN [catalog].[folders] AS f ON f.[folder_id] = e.[folder_id] "
        + "WHERE f.[name] = @folder_name AND e.[name] = @environment_name "
        + "ORDER BY v.[name];";

    public const string CreateEnvironment =
        "EXEC [catalog].[create_environment] @folder_name = @folder_name, @environment_name = @environment_name, @environment_description = @environment_description;";

    public const string CreateEnvironmentReference =
        "EXEC [catalog].[create_environment_reference] @folder_name = @folder_name, @project_name = @project_name, "
        + "@environment_name = @environment_name, @reference_type = @reference_type, @environment_folder_name = @environment_folder_name, @reference_id = @reference_id OUTPUT;";

    public const string CreateEnvironmentVariable =
        "EXEC [catalog].[create_environment_variable] @folder_name = @folder_name, @environment_name = @environment_name, "
        + "@variable_name = @variable_name, @data_type = @data_type, @sensitive = @sensitive, @value = @value, @description = @description;";

    public const string SetEnvironmentVariableValue =
        "EXEC [catalog].[set_environment_variable_value] @folder_name = @folder_name, @environment_name = @environment_name, "
        + "@variable_name = @variable_name, @value = @value;";

    public const string SetObjectParameterValue =
        "EXEC [catalog].[set_object_parameter_value] @object_type = @object_type, @folder_name = @folder_name, @project_name = @project_name, "
        + "@parameter_name = @parameter_name, @parameter_value = @parameter_value, @object_name = @object_name, @value_type = @value_type;";

    public static readonly IReadOnlyList<(string Name, string Sql, bool IsList, bool IsWrite)> AllStatements =
    [
        (nameof(ReadRcsi), ReadRcsi, false, false),
        (nameof(ListFoldersAndProjects), ListFoldersAndProjects, true, false),
        (nameof(ListEnvironments), ListEnvironments, true, false),
        (nameof(ProjectLookup), ProjectLookup, false, false),
        (nameof(ProjectObjectParameters), ProjectObjectParameters, true, false),
        (nameof(ProjectEnvironmentReferences), ProjectEnvironmentReferences, true, false),
        (nameof(EnvironmentVariables), EnvironmentVariables, true, false),
        (nameof(CreateEnvironment), CreateEnvironment, false, true),
        (nameof(CreateEnvironmentReference), CreateEnvironmentReference, false, true),
        (nameof(CreateEnvironmentVariable), CreateEnvironmentVariable, false, true),
        (nameof(SetEnvironmentVariableValue), SetEnvironmentVariableValue, false, true),
        (nameof(SetObjectParameterValue), SetObjectParameterValue, false, true),
    ];

    private static readonly HashSet<string> AllowedParameters = new(StringComparer.OrdinalIgnoreCase)
    {
        "@catalog",
        "@take",
        "@folder_name",
        "@project_name",
        "@project_id",
        "@environment_name",
        "@environment_description",
        "@variable_name",
        "@data_type",
        "@sensitive",
        "@value",
        "@description",
        "@object_type",
        "@parameter_name",
        "@parameter_value",
        "@object_name",
        "@value_type",
        "@reference_type",
        "@environment_folder_name",
        "@reference_id",
    };

    [GeneratedRegex(@"(?i)\b(DROP|DELETE|UPDATE|INSERT|ALTER|CREATE|TRUNCATE|MERGE|GRANT|REVOKE|DENY|XP_|SP_EXECUTESQL|SP_CONFIGURE|RECONFIGURE|OPENROWSET|BULK|WAITFOR)\b")]
    private static partial Regex ForbiddenKeywordRegex();

    [GeneratedRegex(@"@[A-Za-z_][A-Za-z0-9_]*")]
    private static partial Regex ParameterRefRegex();

    [GeneratedRegex(@"(?i)\bEXEC(?:UTE)?\s*\(")]
    private static partial Regex DynamicExecParenRegex();

    [GeneratedRegex(@"(?i)\bEXEC\s+\[catalog\]\.\[(create_environment|create_environment_reference|create_environment_variable|set_environment_variable_value|set_object_parameter_value)\]")]
    private static partial Regex AllowedCatalogProcRegex();

    [GeneratedRegex(@"N?'(?:[^']|'')*'")]
    private static partial Regex StringLiteralRegex();

    /// <summary>
    /// Offline SQL safety lint for every Environment Matrix SQL template:
    /// enforces constant parameterized queries/procs, no hardcoded <c>SSISDB</c>, <c>TOP (@take)</c> + <c>ORDER BY</c>
    /// on all listings, strict <c>CASE WHEN ...sensitive = 1 THEN NULL</c> guards on both <c>object_parameters</c>
    /// and <c>environment_variables</c> value reads, and allowlisted <c>[catalog].*</c> write procedures only.
    /// </summary>
    public static List<string> Lint(string sql, bool isList = false, bool isWrite = false)
    {
        var issues = new List<string>();
        if (string.IsNullOrWhiteSpace(sql))
        {
            issues.Add("SQL statement is empty.");
            return issues;
        }
        if (DynamicExecParenRegex().IsMatch(sql))
        {
            issues.Add("Dynamic EXEC(...) is forbidden.");
        }
        if (sql.Contains('{') || sql.Contains('}'))
        {
            issues.Add("Unrendered template hole or interpolation brace found.");
        }
        if (sql.Contains("SSISDB", StringComparison.OrdinalIgnoreCase))
        {
            issues.Add("SQL must run in the catalog database connection rather than hardcoding SSISDB.");
        }
        if (sql.Contains("SYNCHRONIZED", StringComparison.OrdinalIgnoreCase))
        {
            issues.Add("SQL must not reference SYNCHRONIZED.");
        }
        if (StringLiteralRegex().IsMatch(sql))
        {
            issues.Add("Environment Matrix SQL must not contain hardcoded string literals.");
        }
        var forbidden = ForbiddenKeywordRegex().Match(sql);
        if (forbidden.Success)
        {
            issues.Add($"Forbidden SQL keyword '{forbidden.Value}' in Environment Matrix statement.");
        }
        if (isWrite)
        {
            if (!sql.TrimStart().StartsWith("EXEC ", StringComparison.OrdinalIgnoreCase)
                || !AllowedCatalogProcRegex().IsMatch(sql))
            {
                issues.Add("Write templates may only call [catalog].[create_environment], [catalog].[create_environment_reference], [catalog].[create_environment_variable], [catalog].[set_environment_variable_value], or [catalog].[set_object_parameter_value].");
            }
        }
        else
        {
            if (sql.Contains("EXEC", StringComparison.OrdinalIgnoreCase))
            {
                issues.Add("Read statement must not contain EXEC.");
            }
            if (isList && (!sql.Contains("SELECT TOP (@take) ", StringComparison.Ordinal) || !sql.Contains(" ORDER BY ", StringComparison.Ordinal)))
            {
                issues.Add("Read listing must be bounded by SELECT TOP (@take) and ORDER BY.");
            }
            if (sql.Contains("[catalog].[object_parameters]", StringComparison.OrdinalIgnoreCase)
                && sql.Contains("default_value]", StringComparison.OrdinalIgnoreCase))
            {
                if (!sql.Contains("CASE WHEN p.[sensitive] = 1 THEN NULL ELSE CONVERT(nvarchar(4000), p.[design_default_value]) END", StringComparison.Ordinal)
                    || !sql.Contains("CASE WHEN p.[sensitive] = 1 THEN NULL ELSE CONVERT(nvarchar(4000), p.[default_value]) END", StringComparison.Ordinal))
                {
                    issues.Add("object_parameters read must guard both design_default_value and default_value with CASE WHEN p.[sensitive] = 1 THEN NULL.");
                }
            }
            if (sql.Contains("[catalog].[environment_variables]", StringComparison.OrdinalIgnoreCase)
                && sql.Contains("v.[value]", StringComparison.OrdinalIgnoreCase)
                && !sql.Contains("CASE WHEN v.[sensitive] = 1 OR used.masked = 1 THEN NULL ELSE CONVERT(nvarchar(4000), v.[value]) END", StringComparison.Ordinal))
            {
                issues.Add("environment_variables value read must guard v.[value] with CASE WHEN v.[sensitive] = 1 OR used.masked = 1 THEN NULL.");
            }
        }

        foreach (Match m in ParameterRefRegex().Matches(sql))
        {
            if (!AllowedParameters.Contains(m.Value))
            {
                issues.Add($"Unallowlisted SQL parameter '{m.Value}'.");
            }
        }

        return issues;
    }

    public static List<string> LintAll()
    {
        var allIssues = new List<string>();
        foreach (var (name, sql, isList, isWrite) in AllStatements)
        {
            foreach (var issue in Lint(sql, isList, isWrite))
            {
                allIssues.Add($"{name}: {issue}");
            }
        }
        return allIssues;
    }
}
