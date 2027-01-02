using System.Globalization;

namespace Varia.Ssis.Core.Deployment;

/// <summary>
/// Canonical mapping between local SSIS parameter type codes (<c>Project.params</c> <c>System.TypeCode</c>,
/// <c>.dtsx</c> OLE Automation <c>VARENUM</c>) and the 13 legal <c>SSISDB</c> catalog data types pinned by
/// <c>tests/fixtures/ssisdb/manifest.json</c>.
/// </summary>
public static class SsisEnvDataTypes
{
    public static readonly IReadOnlyList<string> LegalSsisdbTypes =
    [
        "Boolean",
        "Byte",
        "DateTime",
        "Decimal",
        "Double",
        "Int16",
        "Int32",
        "Int64",
        "SByte",
        "Single",
        "String",
        "UInt32",
        "UInt64",
    ];

    private static readonly Dictionary<string, string> CanonicalByName = LegalSsisdbTypes
        .ToDictionary(t => t, t => t, StringComparer.OrdinalIgnoreCase);

    public static bool IsSupportedSsisdbType(string? dataType) =>
        !string.IsNullOrWhiteSpace(dataType) && CanonicalByName.ContainsKey(dataType.Trim());

    public static bool TryNormalizeSsisdbType(string? dataType, out string canonical)
    {
        if (!string.IsNullOrWhiteSpace(dataType) && CanonicalByName.TryGetValue(dataType.Trim(), out var found))
        {
            canonical = found;
            return true;
        }

        canonical = dataType?.Trim() ?? string.Empty;
        return false;
    }

    /// <summary>
    /// Maps a <c>Project.params</c> <c>SSIS:Property SSIS:Name="DataType"</c> (<see cref="TypeCode"/>) integer
    /// to its canonical type name and whether it is one of the 13 legal <c>SSISDB</c> types.
    /// Unsupported types such as <c>UInt16</c> (8) and <c>Char</c> (4) return <c>Supported = false</c>.
    /// </summary>
    public static (string TypeName, bool Supported) FromProjectParamTypeCode(int typeCode) => typeCode switch
    {
        3 => ("Boolean", true),
        4 => ("Char", false),
        5 => ("SByte", true),
        6 => ("Byte", true),
        7 => ("Int16", true),
        8 => ("UInt16", false),
        9 => ("Int32", true),
        10 => ("UInt32", true),
        11 => ("Int64", true),
        12 => ("UInt64", true),
        13 => ("Single", true),
        14 => ("Double", true),
        15 => ("Decimal", true),
        16 => ("DateTime", true),
        18 => ("String", true),
        _ => ($"Unknown({typeCode.ToString(CultureInfo.InvariantCulture)})", false),
    };

    /// <summary>
    /// Maps a <c>.dtsx</c> <c>&lt;DTS:PackageParameter DTS:DataType="..."&gt;</c> (OLE Automation <c>VARENUM</c>)
    /// integer to its canonical type name and whether it is one of the 13 legal <c>SSISDB</c> types.
    /// </summary>
    public static (string TypeName, bool Supported) FromPackageParamVarEnum(int varEnum) => varEnum switch
    {
        2 => ("Int16", true),
        3 => ("Int32", true),
        4 => ("Single", true),
        5 => ("Double", true),
        7 => ("DateTime", true),
        8 => ("String", true),
        11 => ("Boolean", true),
        13 => ("Object", false),
        14 => ("Decimal", true),
        16 => ("SByte", true),
        17 => ("Byte", true),
        18 => ("UInt16", false),
        19 => ("UInt32", true),
        20 => ("Int64", true),
        21 => ("UInt64", true),
        _ => ($"Unknown({varEnum.ToString(CultureInfo.InvariantCulture)})", false),
    };
}

/// <summary>Strict environment column key preventing cross-folder environment name collisions.</summary>
public readonly struct SsisEnvColumnKey(string folderName, string environmentName) : IEquatable<SsisEnvColumnKey>
{
    public string FolderName { get; } = folderName ?? string.Empty;
    public string EnvironmentName { get; } = environmentName ?? string.Empty;

    public string ColumnId => $"{FolderName}/{EnvironmentName}";

    public bool Equals(SsisEnvColumnKey other) =>
        StringComparer.OrdinalIgnoreCase.Equals(FolderName, other.FolderName)
        && StringComparer.OrdinalIgnoreCase.Equals(EnvironmentName, other.EnvironmentName);

    public override bool Equals(object? obj) => obj is SsisEnvColumnKey other && Equals(other);

    public override int GetHashCode() => HashCode.Combine(
        StringComparer.OrdinalIgnoreCase.GetHashCode(FolderName),
        StringComparer.OrdinalIgnoreCase.GetHashCode(EnvironmentName));

    public override string ToString() => ColumnId;
}

/// <summary>
/// Strict parameter row key separating Project (20) and Package (30) parameters with identical names.
/// Project parameters (<c>object_type = 20</c>) normalize their key object name so local <c>.dtproj</c>
/// parameters match deployed <c>SSISDB</c> project parameters even when the catalog project name differs.
/// </summary>
public readonly struct SsisEnvParamKey(int objectType, string objectName, string parameterName) : IEquatable<SsisEnvParamKey>
{
    public int ObjectType { get; } = objectType;
    public string ObjectName { get; } = objectName ?? string.Empty;
    public string ParameterName { get; } = parameterName ?? string.Empty;

    private string NormalizedObjectName => ObjectType == 20 ? string.Empty : ObjectName;

    public string RowId => $"{ObjectType.ToString(CultureInfo.InvariantCulture)}:{ObjectName}:{ParameterName}";

    public bool Equals(SsisEnvParamKey other) =>
        ObjectType == other.ObjectType
        && StringComparer.OrdinalIgnoreCase.Equals(NormalizedObjectName, other.NormalizedObjectName)
        && StringComparer.OrdinalIgnoreCase.Equals(ParameterName, other.ParameterName);

    public override bool Equals(object? obj) => obj is SsisEnvParamKey other && Equals(other);

    public override int GetHashCode() => HashCode.Combine(
        ObjectType,
        StringComparer.OrdinalIgnoreCase.GetHashCode(NormalizedObjectName),
        StringComparer.OrdinalIgnoreCase.GetHashCode(ParameterName));

    public override string ToString() => RowId;
}

public enum SsisEnvCellStatus
{
    Matched,
    OverrideActive,
    MissingRequired,
    TypeMismatch,
    SensitivityMismatch,
    UnreferencedLocalParam,
    OrphanEnvVariable,
}

public sealed record SsisEnvLocalParam(
    int ObjectType,
    string ObjectName,
    string ParameterName,
    string DataType,
    bool IsSupportedType,
    bool Sensitive,
    bool Required,
    bool HasValue,
    string? NonSensitiveValue,
    string Description = "");

public sealed record SsisEnvRemoteParam(
    int ObjectType,
    string ObjectName,
    string ParameterName,
    string DataType,
    bool Sensitive,
    bool Required,
    string? DesignDefaultValue,
    string? DefaultValue,
    string ValueType,
    bool ValueSet,
    string? ReferencedVariableName);

public sealed record SsisEnvReference(
    long ReferenceId,
    string ReferenceType,
    string EnvironmentFolderName,
    string EnvironmentName,
    string? ValidationStatus = null);

public sealed record SsisEnvVariable(
    string FolderName,
    string EnvironmentName,
    string Name,
    string DataType,
    bool Sensitive,
    string? Value,
    string? Description = null,
    bool UsedBySensitive = false);

public sealed record SsisEnvSelection(
    string FolderName,
    string EnvironmentName,
    bool ExistsInCatalog = true);

public sealed record SsisEnvMatrixColumn(
    string ColumnId,
    string FolderName,
    string EnvironmentName,
    string DisplayLabel,
    bool IsReferenced,
    string? ReferenceType,
    long? ReferenceId,
    bool ExistsInCatalog,
    int VariableCount);

public sealed record SsisEnvMatrixCell(
    string ColumnId,
    string FolderName,
    string EnvironmentName,
    SsisEnvCellStatus Status,
    string? VariableName,
    string? VariableDataType,
    bool? VariableSensitive,
    string? DisplayValue,
    bool ValueMasked,
    bool IsBoundReference,
    bool HasVariable,
    bool NeedsBinding,
    string Detail);

public sealed record SsisEnvMatrixRow(
    string RowId,
    string RowKind,
    int ObjectType,
    string ObjectName,
    string ParameterName,
    string DataType,
    bool IsSupportedType,
    bool Sensitive,
    bool Required,
    bool HasLocalDefinition,
    bool HasRemoteDefinition,
    string? LocalDisplayValue,
    string? ReferencedVariableName,
    string? RemoteValueType,
    IReadOnlyList<SsisEnvMatrixCell> Cells,
    string? DeployedDesignDefaultValue = null);

public sealed record SsisEnvMatrixSummary(
    int TotalParameterRows,
    int TotalOrphanRows,
    int MatchedCells,
    int OverrideActiveCells,
    int MissingRequiredCells,
    int TypeMismatchCells,
    int SensitivityMismatchCells,
    int UnreferencedLocalParamCells,
    int OrphanEnvVariableCells);

public sealed record SsisEnvMatrixComparison(
    IReadOnlyList<SsisEnvMatrixColumn> Columns,
    IReadOnlyList<SsisEnvMatrixRow> Rows,
    SsisEnvMatrixSummary Summary);

/// <summary>
/// Pure comparison engine that joins local <c>Project.params</c> &amp; package parameters against
/// deployed <c>SSISDB</c> <c>catalog.object_parameters</c>, <c>catalog.environment_references</c>,
/// and <c>catalog.environment_variables</c> across 1..8 selected environments.
/// Strictly never emits plaintext sensitive values: a variable's value is masked when the variable, the local
/// parameter or the deployed parameter is sensitive, in every row that uses the variable. Sensitive parameters
/// that are not compared still mask their variables: local ones through <c>sensitiveLocalParameters</c>, deployed
/// ones past the row limit through <see cref="SsisEnvVariable.UsedBySensitive"/>.
/// </summary>
public static class SsisEnvMatrixComparer
{
    public const int MaxSelectedEnvironments = 8;
    private const string MaskedValue = "[Sensitive]";

    /// <summary>
    /// Resolves an <see cref="SsisEnvReference"/> to its concrete <see cref="SsisEnvColumnKey"/>:
    /// Relative (<c>'R'</c>) references resolve to <paramref name="projectFolderName"/>;
    /// Absolute (<c>'A'</c>) references resolve to <c>reference.EnvironmentFolderName</c>.
    /// </summary>
    public static SsisEnvColumnKey ResolveReferenceKey(SsisEnvReference reference, string projectFolderName)
    {
        ArgumentNullException.ThrowIfNull(reference);
        var folder = string.Equals(reference.ReferenceType, "A", StringComparison.OrdinalIgnoreCase)
            && !string.IsNullOrWhiteSpace(reference.EnvironmentFolderName)
            ? reference.EnvironmentFolderName
            : projectFolderName;
        return new SsisEnvColumnKey(folder, reference.EnvironmentName);
    }

    public static SsisEnvMatrixComparison Compare(
        string projectFolderName,
        IReadOnlyList<SsisEnvLocalParam> localParameters,
        IReadOnlyList<SsisEnvRemoteParam> remoteParameters,
        IReadOnlyList<SsisEnvReference> references,
        IReadOnlyList<SsisEnvSelection> selectedEnvironments,
        IReadOnlyList<SsisEnvVariable> environmentVariables,
        IReadOnlySet<SsisEnvParamKey>? sensitiveLocalParameters = null,
        bool maskAllValues = false)
    {
        ArgumentNullException.ThrowIfNull(localParameters);
        ArgumentNullException.ThrowIfNull(remoteParameters);
        ArgumentNullException.ThrowIfNull(references);
        ArgumentNullException.ThrowIfNull(selectedEnvironments);
        ArgumentNullException.ThrowIfNull(environmentVariables);

        // Index environment references strictly by (folderName, environmentName).
        var refByKey = new Dictionary<SsisEnvColumnKey, SsisEnvReference>();
        foreach (var reference in references)
        {
            var key = ResolveReferenceKey(reference, projectFolderName);
            refByKey.TryAdd(key, reference);
        }

        // Deduplicate selected environments by (folderName, environmentName), preserving order, capped at 8.
        var columns = new List<SsisEnvMatrixColumn>();
        var columnKeys = new List<SsisEnvColumnKey>();
        var seenColumns = new HashSet<SsisEnvColumnKey>();
        var envNameCounts = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);

        var distinctSelections = new List<(SsisEnvColumnKey Key, SsisEnvSelection Selection)>();
        foreach (var sel in selectedEnvironments)
        {
            if (distinctSelections.Count >= MaxSelectedEnvironments) break;
            if (string.IsNullOrWhiteSpace(sel.FolderName) || string.IsNullOrWhiteSpace(sel.EnvironmentName)) continue;
            var key = new SsisEnvColumnKey(sel.FolderName.Trim(), sel.EnvironmentName.Trim());
            if (!seenColumns.Add(key)) continue;
            distinctSelections.Add((key, sel));
            envNameCounts[key.EnvironmentName] = envNameCounts.GetValueOrDefault(key.EnvironmentName) + 1;
        }

        // Index variables by (folderName, environmentName) -> (variableName -> variable).
        var varsByEnv = new Dictionary<SsisEnvColumnKey, Dictionary<string, SsisEnvVariable>>();
        foreach (var variable in environmentVariables)
        {
            var envKey = new SsisEnvColumnKey(variable.FolderName, variable.EnvironmentName);
            if (!varsByEnv.TryGetValue(envKey, out var envMap))
            {
                envMap = new Dictionary<string, SsisEnvVariable>(StringComparer.OrdinalIgnoreCase);
                varsByEnv[envKey] = envMap;
            }
            // Defense-in-depth: never propagate any value for sensitive variables.
            var sanitized = variable.Sensitive ? variable with { Value = null } : variable;
            envMap[sanitized.Name] = sanitized;
        }

        foreach (var (key, sel) in distinctSelections)
        {
            var hasRef = refByKey.TryGetValue(key, out var envRef);
            var varCount = varsByEnv.TryGetValue(key, out var envMap) ? envMap.Count : 0;
            var disambiguate = envNameCounts.GetValueOrDefault(key.EnvironmentName) > 1
                || !string.Equals(key.FolderName, projectFolderName, StringComparison.OrdinalIgnoreCase);
            var displayLabel = disambiguate ? $"{key.EnvironmentName} ({key.FolderName})" : key.EnvironmentName;
            columns.Add(new SsisEnvMatrixColumn(
                ColumnId: key.ColumnId,
                FolderName: key.FolderName,
                EnvironmentName: key.EnvironmentName,
                DisplayLabel: displayLabel,
                IsReferenced: hasRef,
                ReferenceType: hasRef ? envRef!.ReferenceType : null,
                ReferenceId: hasRef ? envRef!.ReferenceId : null,
                ExistsInCatalog: sel.ExistsInCatalog,
                VariableCount: varCount));
            columnKeys.Add(key);
        }

        // Index local & remote parameters strictly by (objectType, objectName, parameterName).
        var localByKey = new Dictionary<SsisEnvParamKey, SsisEnvLocalParam>();
        foreach (var local in localParameters)
        {
            if (local.ObjectType is not (20 or 30)) continue;
            var key = new SsisEnvParamKey(local.ObjectType, local.ObjectName, local.ParameterName);
            var sanitized = local.Sensitive ? local with { NonSensitiveValue = null } : local;
            localByKey[key] = sanitized;
        }

        var remoteByKey = new Dictionary<SsisEnvParamKey, SsisEnvRemoteParam>();
        foreach (var remote in remoteParameters)
        {
            if (remote.ObjectType is not (20 or 30)) continue;
            var key = new SsisEnvParamKey(remote.ObjectType, remote.ObjectName, remote.ParameterName);
            var sanitized = remote.Sensitive
                ? remote with { DesignDefaultValue = null, DefaultValue = null }
                : remote;
            remoteByKey[key] = sanitized;
        }

        var allParamKeys = localByKey.Keys
            .Union(remoteByKey.Keys)
            .OrderBy(k => k.ObjectType)
            .ThenBy(k => k.ObjectType == 20 ? string.Empty : k.ObjectName, StringComparer.OrdinalIgnoreCase)
            .ThenBy(k => k.ParameterName, StringComparer.OrdinalIgnoreCase)
            .ToList();

        // Track which environment variable names are referenced or matched by at least one parameter.
        var claimedVarNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        // A sensitive parameter's variable stays masked in the rows of the other parameters that use it.
        var sensitiveVarNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var key in allParamKeys)
        {
            claimedVarNames.Add(key.ParameterName);
            localByKey.TryGetValue(key, out var l);
            remoteByKey.TryGetValue(key, out var r);
            if (IsBoundReference(r)) claimedVarNames.Add(r!.ReferencedVariableName!);
            if (IsSensitive(l, r)) sensitiveVarNames.Add(TargetVariableName(key, r));
        }
        foreach (var key in sensitiveLocalParameters ?? new HashSet<SsisEnvParamKey>())
            sensitiveVarNames.Add(TargetVariableName(key, remoteByKey.GetValueOrDefault(key)));
        foreach (var variable in environmentVariables)
            if (maskAllValues || variable.UsedBySensitive) sensitiveVarNames.Add(variable.Name);

        var rows = new List<SsisEnvMatrixRow>();
        int matched = 0, overrideActive = 0, missingRequired = 0, typeMismatch = 0,
            sensitivityMismatch = 0, unreferencedLocal = 0, orphanEnvVar = 0;

        foreach (var paramKey in allParamKeys)
        {
            localByKey.TryGetValue(paramKey, out var local);
            remoteByKey.TryGetValue(paramKey, out var remote);

            var rawType = local?.DataType ?? remote?.DataType ?? "String";
            var isSupported = local is not null
                ? local.IsSupportedType && SsisEnvDataTypes.IsSupportedSsisdbType(local.DataType)
                : SsisEnvDataTypes.IsSupportedSsisdbType(rawType);
            var canonicalType = SsisEnvDataTypes.TryNormalizeSsisdbType(rawType, out var normType) ? normType : rawType;
            var sensitive = IsSensitive(local, remote) || sensitiveLocalParameters?.Contains(paramKey) == true;
            var required = local?.Required ?? remote?.Required ?? false;
            var isBoundRef = IsBoundReference(remote);
            var targetVarName = TargetVariableName(paramKey, remote);
            var usedBySensitive = sensitiveVarNames.Contains(targetVarName);

            var localDisplay = local is null
                ? null
                : sensitive
                    ? (local.HasValue ? MaskedValue : "(Sensitive, unset)")
                    : (local.NonSensitiveValue ?? string.Empty);

            var cells = new List<SsisEnvMatrixCell>(columnKeys.Count);
            foreach (var envKey in columnKeys)
            {
                SsisEnvVariable? envVar = null;
                if (varsByEnv.TryGetValue(envKey, out var envMap))
                {
                    envMap.TryGetValue(targetVarName, out envVar);
                }

                var cell = EvaluateCell(
                    envKey,
                    local,
                    remote,
                    canonicalType,
                    isSupported,
                    sensitive,
                    usedBySensitive,
                    maskAllValues,
                    required,
                    isBoundRef,
                    targetVarName,
                    envVar);
                cells.Add(cell);

                switch (cell.Status)
                {
                    case SsisEnvCellStatus.Matched: matched++; break;
                    case SsisEnvCellStatus.OverrideActive: overrideActive++; break;
                    case SsisEnvCellStatus.MissingRequired: missingRequired++; break;
                    case SsisEnvCellStatus.TypeMismatch: typeMismatch++; break;
                    case SsisEnvCellStatus.SensitivityMismatch: sensitivityMismatch++; break;
                    case SsisEnvCellStatus.UnreferencedLocalParam: unreferencedLocal++; break;
                    case SsisEnvCellStatus.OrphanEnvVariable: orphanEnvVar++; break;
                }
            }

            var displayObjectName = local?.ObjectName ?? remote?.ObjectName ?? paramKey.ObjectName;
            var rowId = $"{paramKey.ObjectType.ToString(CultureInfo.InvariantCulture)}:{displayObjectName}:{paramKey.ParameterName}";
            // A deployed connection manager can have a design default without a local package parameter.
            // Do not turn an embedded credential or a masked default into editable text or a script literal.
            var deployedDefault = sensitive || usedBySensitive || maskAllValues ? null : remote?.DesignDefaultValue;
            if (ConnectionStringSanitizer.LooksLikeConnectionStringWithSecret(deployedDefault)) deployedDefault = null;
            rows.Add(new SsisEnvMatrixRow(
                RowId: rowId,
                RowKind: "parameter",
                ObjectType: paramKey.ObjectType,
                ObjectName: displayObjectName,
                ParameterName: paramKey.ParameterName,
                DataType: canonicalType,
                IsSupportedType: isSupported,
                Sensitive: sensitive,
                Required: required,
                HasLocalDefinition: local is not null,
                HasRemoteDefinition: remote is not null,
                LocalDisplayValue: localDisplay,
                ReferencedVariableName: isBoundRef ? remote!.ReferencedVariableName : null,
                RemoteValueType: remote?.ValueType,
                Cells: cells,
                DeployedDesignDefaultValue: deployedDefault));
        }

        // Collect orphan environment variables present in any selected environment that match no parameter.
        var orphanNames = new SortedSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var envKey in columnKeys)
        {
            if (!varsByEnv.TryGetValue(envKey, out var envMap)) continue;
            foreach (var varName in envMap.Keys)
            {
                if (!claimedVarNames.Contains(varName))
                {
                    orphanNames.Add(varName);
                }
            }
        }

        foreach (var orphanName in orphanNames)
        {
            SsisEnvVariable? sample = null;
            // The row is one line of the matrix, so a variable that is sensitive in one environment masks all of it.
            var orphanSensitive = sensitiveVarNames.Contains(orphanName) || columnKeys.Any(envKey =>
                varsByEnv.TryGetValue(envKey, out var envMap)
                && envMap.TryGetValue(orphanName, out var found)
                && found.Sensitive);
            var cells = new List<SsisEnvMatrixCell>(columnKeys.Count);
            foreach (var envKey in columnKeys)
            {
                SsisEnvVariable? found = null;
                if (varsByEnv.TryGetValue(envKey, out var envMap))
                {
                    envMap.TryGetValue(orphanName, out found);
                }

                if (found is not null)
                {
                    sample ??= found;
                    orphanEnvVar++;
                    cells.Add(new SsisEnvMatrixCell(
                        ColumnId: envKey.ColumnId,
                        FolderName: envKey.FolderName,
                        EnvironmentName: envKey.EnvironmentName,
                        Status: SsisEnvCellStatus.OrphanEnvVariable,
                        VariableName: found.Name,
                        VariableDataType: found.DataType,
                        VariableSensitive: found.Sensitive,
                        DisplayValue: orphanSensitive ? MaskedValue : (found.Value ?? string.Empty),
                        ValueMasked: orphanSensitive,
                        IsBoundReference: false,
                        HasVariable: true,
                        NeedsBinding: false,
                        Detail: $"Orphan environment variable '{found.Name}' is not referenced by any project or package parameter."));
                }
                else
                {
                    cells.Add(new SsisEnvMatrixCell(
                        ColumnId: envKey.ColumnId,
                        FolderName: envKey.FolderName,
                        EnvironmentName: envKey.EnvironmentName,
                        Status: SsisEnvCellStatus.OrphanEnvVariable,
                        VariableName: null,
                        VariableDataType: null,
                        VariableSensitive: null,
                        DisplayValue: null,
                        ValueMasked: false,
                        IsBoundReference: false,
                        HasVariable: false,
                        NeedsBinding: false,
                        Detail: $"Not present in '{envKey.EnvironmentName}'."));
                }
            }

            var orphanType = sample?.DataType ?? "String";
            rows.Add(new SsisEnvMatrixRow(
                RowId: $"orphan:{orphanName}",
                RowKind: "orphanEnvVariable",
                ObjectType: 0,
                ObjectName: string.Empty,
                ParameterName: orphanName,
                DataType: orphanType,
                IsSupportedType: SsisEnvDataTypes.IsSupportedSsisdbType(orphanType),
                Sensitive: orphanSensitive,
                Required: false,
                HasLocalDefinition: false,
                HasRemoteDefinition: false,
                LocalDisplayValue: null,
                ReferencedVariableName: null,
                RemoteValueType: null,
                Cells: cells));
        }

        var summary = new SsisEnvMatrixSummary(
            TotalParameterRows: allParamKeys.Count,
            TotalOrphanRows: orphanNames.Count,
            MatchedCells: matched,
            OverrideActiveCells: overrideActive,
            MissingRequiredCells: missingRequired,
            TypeMismatchCells: typeMismatch,
            SensitivityMismatchCells: sensitivityMismatch,
            UnreferencedLocalParamCells: unreferencedLocal,
            OrphanEnvVariableCells: orphanEnvVar);

        return new SsisEnvMatrixComparison(columns, rows, summary);
    }

    /// <summary>Either side is enough: a local parameter that is not sensitive must not uncover a deployed one that is.</summary>
    private static bool IsSensitive(SsisEnvLocalParam? local, SsisEnvRemoteParam? remote) =>
        local?.Sensitive == true || remote?.Sensitive == true;

    private static bool IsBoundReference(SsisEnvRemoteParam? remote) =>
        remote is not null
        && string.Equals(remote.ValueType, "R", StringComparison.OrdinalIgnoreCase)
        && !string.IsNullOrWhiteSpace(remote.ReferencedVariableName);

    private static string TargetVariableName(SsisEnvParamKey key, SsisEnvRemoteParam? remote) =>
        IsBoundReference(remote) ? remote!.ReferencedVariableName! : key.ParameterName;

    private static SsisEnvMatrixCell EvaluateCell(
        SsisEnvColumnKey envKey,
        SsisEnvLocalParam? local,
        SsisEnvRemoteParam? remote,
        string canonicalType,
        bool isSupported,
        bool sensitive,
        bool usedBySensitive,
        bool maskAll,
        bool required,
        bool isBoundRef,
        string targetVarName,
        SsisEnvVariable? envVar)
    {
        // The only place that reads the variable's value for display, so no branch below can show a masked one.
        var varMasked = envVar is not null && (sensitive || usedBySensitive || envVar.Sensitive);
        var varDisplay = envVar is null ? null : varMasked ? MaskedValue : (envVar.Value ?? string.Empty);

        // 1. Local parameter uses an unsupported SSISDB type (e.g., UInt16, Char).
        if (!isSupported)
        {
            return new SsisEnvMatrixCell(
                ColumnId: envKey.ColumnId,
                FolderName: envKey.FolderName,
                EnvironmentName: envKey.EnvironmentName,
                Status: SsisEnvCellStatus.TypeMismatch,
                VariableName: envVar?.Name,
                VariableDataType: envVar?.DataType,
                VariableSensitive: envVar?.Sensitive,
                DisplayValue: varDisplay,
                ValueMasked: varMasked,
                IsBoundReference: isBoundRef,
                HasVariable: envVar is not null,
                NeedsBinding: false,
                Detail: $"Unsupported SSISDB data type '{canonicalType}'. Only the 13 catalog types are supported.");
        }

        // 2. Local vs. deployed remote parameter metadata drift (type or sensitivity).
        if (local is not null && remote is not null)
        {
            var remoteNorm = SsisEnvDataTypes.TryNormalizeSsisdbType(remote.DataType, out var rNorm) ? rNorm : remote.DataType;
            if (!StringComparer.OrdinalIgnoreCase.Equals(canonicalType, remoteNorm))
            {
                return new SsisEnvMatrixCell(
                    ColumnId: envKey.ColumnId,
                    FolderName: envKey.FolderName,
                    EnvironmentName: envKey.EnvironmentName,
                    Status: SsisEnvCellStatus.TypeMismatch,
                    VariableName: envVar?.Name,
                    VariableDataType: envVar?.DataType ?? remoteNorm,
                    VariableSensitive: envVar?.Sensitive ?? remote.Sensitive,
                    DisplayValue: varDisplay,
                    ValueMasked: varMasked,
                    IsBoundReference: isBoundRef,
                    HasVariable: envVar is not null,
                    NeedsBinding: false,
                    Detail: $"Local parameter type '{canonicalType}' differs from deployed SSISDB parameter type '{remoteNorm}'.");
            }

            if (local.Sensitive != remote.Sensitive)
            {
                return new SsisEnvMatrixCell(
                    ColumnId: envKey.ColumnId,
                    FolderName: envKey.FolderName,
                    EnvironmentName: envKey.EnvironmentName,
                    Status: SsisEnvCellStatus.SensitivityMismatch,
                    VariableName: envVar?.Name,
                    VariableDataType: envVar?.DataType ?? remoteNorm,
                    VariableSensitive: envVar?.Sensitive ?? remote.Sensitive,
                    DisplayValue: varDisplay,
                    ValueMasked: varMasked,
                    IsBoundReference: isBoundRef,
                    HasVariable: envVar is not null,
                    NeedsBinding: false,
                    Detail: $"Local sensitivity ({(local.Sensitive ? "Sensitive" : "Non-sensitive")}) differs from deployed SSISDB parameter ({(remote.Sensitive ? "Sensitive" : "Non-sensitive")}).");
            }
        }

        // 3. Matching environment variable exists in this environment.
        if (envVar is not null)
        {
            var varNorm = SsisEnvDataTypes.TryNormalizeSsisdbType(envVar.DataType, out var vNorm) ? vNorm : envVar.DataType;

            if (!SsisEnvDataTypes.IsSupportedSsisdbType(varNorm)
                || !StringComparer.OrdinalIgnoreCase.Equals(canonicalType, varNorm))
            {
                return new SsisEnvMatrixCell(
                    ColumnId: envKey.ColumnId,
                    FolderName: envKey.FolderName,
                    EnvironmentName: envKey.EnvironmentName,
                    Status: SsisEnvCellStatus.TypeMismatch,
                    VariableName: envVar.Name,
                    VariableDataType: varNorm,
                    VariableSensitive: envVar.Sensitive,
                    DisplayValue: varDisplay,
                    ValueMasked: varMasked,
                    IsBoundReference: isBoundRef,
                    HasVariable: true,
                    NeedsBinding: !isBoundRef,
                    Detail: $"Parameter type '{canonicalType}' does not match environment variable '{envVar.Name}' type '{varNorm}'.");
            }

            if (sensitive != envVar.Sensitive)
            {
                return new SsisEnvMatrixCell(
                    ColumnId: envKey.ColumnId,
                    FolderName: envKey.FolderName,
                    EnvironmentName: envKey.EnvironmentName,
                    Status: SsisEnvCellStatus.SensitivityMismatch,
                    VariableName: envVar.Name,
                    VariableDataType: varNorm,
                    VariableSensitive: envVar.Sensitive,
                    DisplayValue: varDisplay,
                    ValueMasked: varMasked,
                    IsBoundReference: isBoundRef,
                    HasVariable: true,
                    NeedsBinding: !isBoundRef,
                    Detail: sensitive
                        ? $"Sensitive parameter cannot safely bind to non-sensitive environment variable '{envVar.Name}'."
                        : $"Non-sensitive parameter differs from sensitive environment variable '{envVar.Name}'.");
            }

            // Type & sensitivity match. Determine Matched vs OverrideActive.
            if (isBoundRef)
            {
                // "Matched" next to the local value would tell a masked value, so it is never said of one.
                var matchesLocal = !varMasked
                    && local is not null
                    && local.HasValue
                    && string.Equals(local.NonSensitiveValue ?? string.Empty, envVar.Value ?? string.Empty, StringComparison.Ordinal);

                var status = matchesLocal ? SsisEnvCellStatus.Matched : SsisEnvCellStatus.OverrideActive;
                var detail = status == SsisEnvCellStatus.Matched
                    ? $"Bound to '{envVar.Name}'; value matches local design default."
                    : sensitive
                        ? $"Bound to sensitive environment variable '{envVar.Name}'."
                        : varMasked
                            ? $"Bound to '{envVar.Name}'; its value is masked and not compared."
                            : $"Bound to '{envVar.Name}'; overrides local design default.";

                return new SsisEnvMatrixCell(
                    ColumnId: envKey.ColumnId,
                    FolderName: envKey.FolderName,
                    EnvironmentName: envKey.EnvironmentName,
                    Status: status,
                    VariableName: envVar.Name,
                    VariableDataType: varNorm,
                    VariableSensitive: envVar.Sensitive,
                    DisplayValue: varDisplay,
                    ValueMasked: varMasked,
                    IsBoundReference: true,
                    HasVariable: true,
                    NeedsBinding: false,
                    Detail: detail);
            }

            // Variable exists by matching name, not yet bound via value_type = 'R'.
            var matchesDesign = !varMasked
                && local is not null
                && local.HasValue
                && string.Equals(local.NonSensitiveValue ?? string.Empty, envVar.Value ?? string.Empty, StringComparison.Ordinal);

            return new SsisEnvMatrixCell(
                ColumnId: envKey.ColumnId,
                FolderName: envKey.FolderName,
                EnvironmentName: envKey.EnvironmentName,
                Status: matchesDesign ? SsisEnvCellStatus.Matched : SsisEnvCellStatus.OverrideActive,
                VariableName: envVar.Name,
                VariableDataType: varNorm,
                VariableSensitive: envVar.Sensitive,
                DisplayValue: varDisplay,
                ValueMasked: varMasked,
                IsBoundReference: false,
                HasVariable: true,
                NeedsBinding: true,
                Detail: $"Environment variable '{envVar.Name}' exists; bind parameter (value_type = 'R') to activate.");
        }

        // 4. No environment variable found in this environment.
        // Check if remote parameter has a server-side literal override (value_type = 'V', value_set = true).
        if (!isBoundRef && remote is not null && remote.ValueSet
            && string.Equals(remote.ValueType, "V", StringComparison.OrdinalIgnoreCase))
        {
            var literalMasked = sensitive || maskAll;
            var remoteDisplay = literalMasked ? "[Sensitive server literal]" : (remote.DefaultValue ?? string.Empty);
            var differs = literalMasked
                || local is null
                || !string.Equals(local.NonSensitiveValue ?? string.Empty, remote.DefaultValue ?? string.Empty, StringComparison.Ordinal);

            if (differs)
            {
                return new SsisEnvMatrixCell(
                    ColumnId: envKey.ColumnId,
                    FolderName: envKey.FolderName,
                    EnvironmentName: envKey.EnvironmentName,
                    Status: SsisEnvCellStatus.OverrideActive,
                    VariableName: null,
                    VariableDataType: null,
                    VariableSensitive: null,
                    DisplayValue: remoteDisplay,
                    ValueMasked: literalMasked,
                    IsBoundReference: false,
                    HasVariable: false,
                    NeedsBinding: false,
                    Detail: "Server-level literal override (value_type = 'V') is active in SSISDB.");
            }
        }

        if (required)
        {
            return new SsisEnvMatrixCell(
                ColumnId: envKey.ColumnId,
                FolderName: envKey.FolderName,
                EnvironmentName: envKey.EnvironmentName,
                Status: SsisEnvCellStatus.MissingRequired,
                VariableName: isBoundRef ? targetVarName : null,
                VariableDataType: null,
                VariableSensitive: null,
                DisplayValue: null,
                ValueMasked: false,
                IsBoundReference: isBoundRef,
                HasVariable: false,
                NeedsBinding: !isBoundRef,
                Detail: isBoundRef
                    ? $"Required parameter is bound to '{targetVarName}', which is missing in '{envKey.EnvironmentName}'."
                    : $"Required parameter has no variable or override in '{envKey.EnvironmentName}'.");
        }

        return new SsisEnvMatrixCell(
            ColumnId: envKey.ColumnId,
            FolderName: envKey.FolderName,
            EnvironmentName: envKey.EnvironmentName,
            Status: SsisEnvCellStatus.UnreferencedLocalParam,
            VariableName: isBoundRef ? targetVarName : null,
            VariableDataType: null,
            VariableSensitive: null,
            DisplayValue: null,
            ValueMasked: false,
            IsBoundReference: isBoundRef,
            HasVariable: false,
            NeedsBinding: !isBoundRef,
            Detail: isBoundRef
                ? $"Parameter is bound to '{targetVarName}', which is not defined in '{envKey.EnvironmentName}'."
                : $"Local parameter is not mapped to an environment variable in '{envKey.EnvironmentName}'.");
    }
}
