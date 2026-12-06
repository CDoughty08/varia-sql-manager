using System.Text.RegularExpressions;

namespace Varia.Backend.SsisStudio;

/// <summary>
/// Constant parameterized T-SQL statements for SSIS Studio <c>SSISDB</c> catalog listing,
/// Pre-Deploy Diff inspection, streaming <c>catalog.deploy_project</c>, and streaming
/// <c>catalog.get_project</c>. Checked by the offline SQL lint in <c>SsisDeployChecks.cs</c>.
/// </summary>
internal static partial class SsisDeploySql
{
    public const string ListCatalogFoldersAndProjects =
        "SELECT f.[folder_id], f.[name], f.[description], p.[project_id], p.[name], p.[description], "
        + "p.[object_version_lsn], p.[last_deployed_time], "
        + "(SELECT COUNT(*) FROM [catalog].[packages] AS k WHERE k.[project_id] = p.[project_id]) AS [package_count] "
        + "FROM [catalog].[folders] AS f "
        + "LEFT JOIN [catalog].[projects] AS p ON p.[folder_id] = f.[folder_id] "
        + "ORDER BY f.[name], p.[name];";

    public const string FolderExists =
        "SELECT f.[folder_id] FROM [catalog].[folders] AS f WHERE f.[name] = @folder_name;";

    public const string ProjectRevision =
        "SELECT p.[project_id], p.[object_version_lsn], p.[last_deployed_time] "
        + "FROM [catalog].[projects] AS p "
        + "JOIN [catalog].[folders] AS f ON f.[folder_id] = p.[folder_id] "
        + "WHERE f.[name] = @folder_name AND p.[name] = @project_name;";

    public const string ProjectPackages =
        "SELECT k.[name] "
        + "FROM [catalog].[packages] AS k "
        + "JOIN [catalog].[projects] AS p ON p.[project_id] = k.[project_id] "
        + "JOIN [catalog].[folders] AS f ON f.[folder_id] = p.[folder_id] "
        + "WHERE f.[name] = @folder_name AND p.[name] = @project_name "
        + "ORDER BY k.[name];";

    public const string ProjectParameters =
        "SELECT op.[parameter_name] "
        + "FROM [catalog].[object_parameters] AS op "
        + "JOIN [catalog].[projects] AS p ON p.[project_id] = op.[project_id] "
        + "JOIN [catalog].[folders] AS f ON f.[folder_id] = p.[folder_id] "
        + "WHERE f.[name] = @folder_name AND p.[name] = @project_name AND op.[object_type] = 20 "
        + "ORDER BY op.[parameter_name];";

    public const string CreateFolder =
        "EXEC [catalog].[create_folder] @folder_name = @folder_name, @folder_id = @folder_id OUTPUT;";

    public const string DeployProject =
        "EXEC [catalog].[deploy_project] @folder_name = @folder_name, @project_name = @project_name, "
        + "@project_stream = @project_stream, @operation_id = @operation_id OUTPUT;";

    public const string GetProject =
        "EXEC [catalog].[get_project] @folder_name = @folder_name, @project_name = @project_name;";

    public static readonly IReadOnlyList<(string Name, string Sql)> AllStatements =
    [
        (nameof(ListCatalogFoldersAndProjects), ListCatalogFoldersAndProjects),
        (nameof(FolderExists), FolderExists),
        (nameof(ProjectRevision), ProjectRevision),
        (nameof(ProjectPackages), ProjectPackages),
        (nameof(ProjectParameters), ProjectParameters),
        (nameof(CreateFolder), CreateFolder),
        (nameof(DeployProject), DeployProject),
        (nameof(GetProject), GetProject),
    ];

    private static readonly HashSet<string> AllowedParameters = new(StringComparer.OrdinalIgnoreCase)
    {
        "@folder_name",
        "@folder_id",
        "@project_name",
        "@project_stream",
        "@operation_id",
    };

    [GeneratedRegex(@"(?i)\b(DROP|DELETE|UPDATE|INSERT|ALTER|CREATE|TRUNCATE|MERGE|GRANT|REVOKE|XP_|SP_EXECUTESQL|SP_CONFIGURE|RECONFIGURE|OPENROWSET|BULK)\b")]
    private static partial Regex ForbiddenKeywordRegex();

    [GeneratedRegex(@"@[A-Za-z_][A-Za-z0-9_]*")]
    private static partial Regex ParameterRefRegex();

    [GeneratedRegex(@"(?i)\bEXEC(?:UTE)?\s*\(")]
    private static partial Regex DynamicExecParenRegex();

    [GeneratedRegex(@"(?i)\bEXEC\s+\[catalog\]\.\[(create_folder|deploy_project|get_project)\]")]
    private static partial Regex AllowedCatalogProcRegex();

    /// <summary>
    /// Offline SQL safety lint for every SSIS Studio deploy/import SQL template:
    /// enforces constant parameterized queries/procs, zero dynamic SQL, zero DDL/DML,
    /// zero string-interpolation braces, and strictly allowlisted parameters.
    /// </summary>
    public static List<string> Lint(string sql)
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
        var forbidden = ForbiddenKeywordRegex().Match(sql);
        if (forbidden.Success)
        {
            issues.Add($"Forbidden SQL keyword '{forbidden.Value}' in SSIS deploy statement.");
        }
        if (sql.TrimStart().StartsWith("EXEC", StringComparison.OrdinalIgnoreCase)
            && !AllowedCatalogProcRegex().IsMatch(sql))
        {
            issues.Add("Only [catalog].[create_folder], [catalog].[deploy_project], and [catalog].[get_project] procedures are allowlisted.");
        }
        if (sql.Contains("SSISDB", StringComparison.OrdinalIgnoreCase))
        {
            issues.Add("SQL must run in the catalog database connection rather than hardcoding SSISDB.");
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
}
