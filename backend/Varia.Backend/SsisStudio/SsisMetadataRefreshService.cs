using System.Data;
using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using Microsoft.Data.SqlClient;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.DataFlow;
using Varia.Ssis.Core.Scripts;

namespace Varia.Backend.SsisStudio;

internal static class SsisDataFlowLimits
{
    public const int MaxComponents = 2048;
    public const int MaxPaths = 4096;
    public const int MaxColumnsPerComponent = 4096;
    public const int MaxNameChars = 512;
    public const int MaxComponentClassIdChars = 512;
    public const int MaxRefIdChars = 4096;
    public const int MaxDescriptionChars = 16_384;
    public const int MaxSqlCommandChars = 262_144;
    public const int MaxObjectNameChars = 512;
    public const int MaxPropertiesPerComponent = 512;
    public const int MaxConnectionsPerComponent = 64;
    public const int MaxInputsPerComponent = 128;
    public const int MaxOutputsPerComponent = 512;
    public const int MaxPropertyValueChars = 262_144;
    public const int MaxPropagationChanges = 2_048;
    public const int MaxPropagationChangeIdChars = 1_536;
    public const int MaxFlatFileSampleBytes = 256 * 1024;
    public const int MaxFlatFileSampleLines = 128;
    public const int MaxFlatFileColumns = 512;
    public const int MinTimeoutSeconds = 1;
    public const int MaxTimeoutSeconds = 60;
    public const int DefaultTimeoutSeconds = 15;
}

/// <summary>
/// Constant parameterized T-SQL statements for cross-platform SQL Server Data Flow metadata discovery
/// via <c>sys.sp_describe_first_result_set</c>. Never splices user SQL or object names into SQL text;
/// all database/schema/table names use server-side <c>QUOTENAME(...)</c> and values pass as parameters.
/// Verified by offline SQL lint in <c>SsisLineageChecks.cs</c>.
/// </summary>
internal static partial class SsisMetadataRefreshSql
{
    public const string DescribeFirstResultSet =
        "EXEC sys.sp_describe_first_result_set @tsql = @tsql, @params = NULL, @browse_information_mode = 0;";

    public const string DescribeDatabaseFirstResultSet =
        "DECLARE @proc nvarchar(512) = QUOTENAME(@db) + N'.sys.sp_describe_first_result_set'; "
        + "EXEC @proc @tsql = @tsql, @params = NULL, @browse_information_mode = 0;";

    public const string DescribeTableFirstResultSet =
        "DECLARE @sql nvarchar(max) = N'SELECT * FROM ' "
        + "+ CASE WHEN @schema IS NOT NULL AND LEN(@schema) > 0 THEN QUOTENAME(@schema) + N'.' ELSE N'' END "
        + "+ QUOTENAME(@table) + N';'; "
        + "EXEC sys.sp_describe_first_result_set @tsql = @sql, @params = NULL, @browse_information_mode = 0;";

    public const string DescribeDatabaseTableFirstResultSet =
        "DECLARE @proc nvarchar(512) = QUOTENAME(@db) + N'.sys.sp_describe_first_result_set'; "
        + "DECLARE @sql nvarchar(max) = N'SELECT * FROM ' "
        + "+ CASE WHEN @schema IS NOT NULL AND LEN(@schema) > 0 THEN QUOTENAME(@schema) + N'.' ELSE N'' END "
        + "+ QUOTENAME(@table) + N';'; "
        + "EXEC @proc @tsql = @sql, @params = NULL, @browse_information_mode = 0;";

    public static readonly IReadOnlyList<string> AllStatements =
    [
        DescribeFirstResultSet,
        DescribeDatabaseFirstResultSet,
        DescribeTableFirstResultSet,
        DescribeDatabaseTableFirstResultSet,
    ];

    private static readonly HashSet<string> AllowedVariables = new(StringComparer.OrdinalIgnoreCase)
    {
        "@tsql",
        "@params",
        "@browse_information_mode",
        "@db",
        "@schema",
        "@table",
        "@proc",
        "@sql",
    };

    [GeneratedRegex(@"(?i)\b(DROP|DELETE|UPDATE|INSERT|ALTER|CREATE|TRUNCATE|MERGE|GRANT|REVOKE|XP_|SP_EXECUTESQL|OPENROWSET)\b")]
    private static partial Regex ForbiddenKeywordRegex();

    [GeneratedRegex(@"@[A-Za-z_][A-Za-z0-9_]*")]
    private static partial Regex VariableRefRegex();

    [GeneratedRegex(@"(?i)\bEXEC(?:UTE)?\s*\(")]
    private static partial Regex DynamicExecParenRegex();

    /// <summary>
    /// Offline SQL safety lint for every metadata-refresh SQL template: enforces constant
    /// <c>sp_describe_first_result_set</c>, server-side <c>QUOTENAME</c> for every name parameter,
    /// allowlisted parameters only, and zero DDL/DML/dynamic <c>EXEC(...)</c>.
    /// </summary>
    public static List<string> Lint(string sql)
    {
        var issues = new List<string>();
        if (string.IsNullOrWhiteSpace(sql))
        {
            issues.Add("SQL statement is empty.");
            return issues;
        }
        if (!sql.Contains("sp_describe_first_result_set", StringComparison.OrdinalIgnoreCase))
        {
            issues.Add("Metadata refresh SQL must invoke sys.sp_describe_first_result_set.");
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
            issues.Add($"Forbidden SQL keyword '{forbidden.Value}' in metadata refresh statement.");
        }

        // Check every @var is declared in the strict allowlist.
        foreach (Match m in VariableRefRegex().Matches(sql))
        {
            if (!AllowedVariables.Contains(m.Value))
            {
                issues.Add($"Undeclared or unallowlisted parameter '{m.Value}'.");
            }
        }

        // Verify @db and @table are NEVER used outside QUOTENAME(...) and @schema only inside QUOTENAME(@schema) or null/len guard.
        var stripped = Regex.Replace(sql, @"(?i)QUOTENAME\(\s*@(db|schema|table)\s*\)", "QUOTED_NAME");
        stripped = Regex.Replace(stripped, @"(?i)@schema\s+IS\s+NOT\s+NULL", "SCHEMA_GUARD");
        stripped = Regex.Replace(stripped, @"(?i)LEN\(\s*@schema\s*\)", "SCHEMA_LEN");
        foreach (var nameVar in new[] { "@db", "@schema", "@table" })
        {
            if (stripped.Contains(nameVar, StringComparison.OrdinalIgnoreCase))
            {
                issues.Add($"Identifier parameter '{nameVar}' used outside QUOTENAME(...).");
            }
        }

        return issues;
    }
}

internal sealed record DescribedSqlColumn(
    string Name,
    string SystemTypeName,
    int? MaxLength,
    int? Precision,
    int? Scale,
    bool IsNullable);

/// <summary>
/// Cross-platform Flat File column inference fallback (validated strictly via <see cref="SsisPathGuard"/>).
/// </summary>
internal static class SsisFlatFileColumnInferrer
{
    public static List<DataFlowColumnEdit> InferFromFile(
        string canonicalRoot,
        string filePath,
        char? explicitDelimiter = null,
        bool? hasHeaderRow = null)
    {
        var safePath = SsisPathGuard.ResolveContainedPath(canonicalRoot, filePath);
        if (!File.Exists(safePath))
            throw new RequestException("NOT_FOUND", "Flat file target could not be found inside the workspace.");

        var info = new FileInfo(safePath);
        if ((info.Attributes & (FileAttributes.Directory | FileAttributes.Device)) != 0)
            throw new RequestException(SsisErrorCodes.PathViolation, "Flat file target is not a regular file.");

        var lines = ReadBoundedLines(safePath);
        if (lines.Count == 0)
            throw new RequestException(SsisErrorCodes.InvalidFormat, "Flat file is empty; no columns could be inferred.");

        var delimiter = explicitDelimiter ?? DetectDelimiter(lines[0]);
        var parsedRows = lines.Select(line => SplitDelimitedLine(line, delimiter)).ToList();
        var colCount = Math.Min(SsisDataFlowLimits.MaxFlatFileColumns, parsedRows.Max(r => r.Count));
        if (colCount == 0)
            throw new RequestException(SsisErrorCodes.InvalidFormat, "Flat file contains no columns.");

        var firstRow = parsedRows[0];
        var headerPresent = hasHeaderRow ?? LooksLikeHeaderRow(firstRow, parsedRows.Count > 1 ? parsedRows[1] : null);
        var dataRows = headerPresent ? parsedRows.Skip(1).ToList() : parsedRows;

        var usedNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var result = new List<DataFlowColumnEdit>(colCount);
        for (var i = 0; i < colCount; i++)
        {
            var rawName = headerPresent && i < firstRow.Count && !string.IsNullOrWhiteSpace(firstRow[i])
                ? SanitizeColumnName(firstRow[i])
                : $"Column {i}";
            var colName = rawName;
            var suffix = 2;
            while (!usedNames.Add(colName))
            {
                colName = $"{rawName}_{suffix++}";
            }

            var samples = dataRows
                .Where(r => i < r.Count)
                .Select(r => r[i].Trim())
                .Where(v => v.Length > 0)
                .ToList();

            var (dt, len, prec, scale) = InferColumnType(samples);
            result.Add(new DataFlowColumnEdit(
                LineageId: string.Empty,
                Name: colName,
                DataType: dt,
                Length: len,
                Precision: prec,
                Scale: scale,
                CodePage: dt == "str" ? 1252 : null));
        }

        return result;
    }

    private static List<string> ReadBoundedLines(string path)
    {
        var lines = new List<string>();
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
        var buffer = new byte[Math.Min(SsisDataFlowLimits.MaxFlatFileSampleBytes, (int)Math.Min(stream.Length, SsisDataFlowLimits.MaxFlatFileSampleBytes))];
        var totalRead = 0;
        while (totalRead < buffer.Length)
        {
            var n = stream.Read(buffer, totalRead, buffer.Length - totalRead);
            if (n <= 0) break;
            totalRead += n;
        }
        var text = Encoding.UTF8.GetString(buffer, 0, totalRead);
        if (text.Length > 0 && text[0] == '\uFEFF') text = text[1..];
        using var reader = new StringReader(text);
        while (lines.Count < SsisDataFlowLimits.MaxFlatFileSampleLines)
        {
            var line = reader.ReadLine();
            if (line is null) break;
            if (!string.IsNullOrWhiteSpace(line)) lines.Add(line);
        }
        return lines;
    }

    private static char DetectDelimiter(string headerLine)
    {
        var candidates = new[] { ',', '\t', '|', ';' };
        var best = ',';
        var bestCount = 0;
        foreach (var delim in candidates)
        {
            var count = SplitDelimitedLine(headerLine, delim).Count;
            if (count > bestCount)
            {
                bestCount = count;
                best = delim;
            }
        }
        return best;
    }

    private static List<string> SplitDelimitedLine(string line, char delimiter)
    {
        var fields = new List<string>();
        var current = new StringBuilder();
        var inQuotes = false;
        for (var i = 0; i < line.Length; i++)
        {
            var ch = line[i];
            if (inQuotes)
            {
                if (ch == '"')
                {
                    if (i + 1 < line.Length && line[i + 1] == '"') { current.Append('"'); i++; }
                    else inQuotes = false;
                }
                else current.Append(ch);
            }
            else if (ch == '"' && current.Length == 0)
            {
                inQuotes = true;
            }
            else if (ch == delimiter)
            {
                fields.Add(current.ToString());
                current.Clear();
            }
            else
            {
                current.Append(ch);
            }
        }
        fields.Add(current.ToString());
        return fields;
    }

    private static bool LooksLikeHeaderRow(List<string> first, List<string>? second)
    {
        if (first.Count == 0) return false;
        var firstHasNumeric = first.Any(v => double.TryParse(v.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out _));
        if (!firstHasNumeric) return true;
        if (second is null) return false;
        var secondNumericCount = second.Count(v => double.TryParse(v.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out _));
        var firstNumericCount = first.Count(v => double.TryParse(v.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out _));
        return firstNumericCount == 0 && secondNumericCount > 0;
    }

    private static string SanitizeColumnName(string raw)
    {
        var cleaned = raw.Trim();
        if (cleaned.Length > 128) cleaned = cleaned[..128];
        return cleaned;
    }

    private static (string DataType, int? Length, int? Precision, int? Scale) InferColumnType(List<string> samples)
    {
        if (samples.Count == 0) return ("wstr", 50, null, null);
        if (samples.All(s => bool.TryParse(s, out _))) return ("bool", null, null, null);
        if (samples.All(s => int.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out _))) return ("i4", null, null, null);
        if (samples.All(s => long.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out _))) return ("i8", null, null, null);
        if (samples.All(s => decimal.TryParse(s, NumberStyles.Number, CultureInfo.InvariantCulture, out _)))
        {
            var maxScale = 0;
            foreach (var s in samples)
            {
                var dot = s.IndexOf('.');
                if (dot >= 0) maxScale = Math.Max(maxScale, s.Length - dot - 1);
            }
            return ("numeric", null, 18, Math.Clamp(maxScale, 0, 8));
        }
        if (samples.All(s => Guid.TryParse(s, out _))) return ("guid", null, null, null);
        if (samples.All(s => DateTime.TryParse(s, CultureInfo.InvariantCulture, DateTimeStyles.None, out _)))
            return ("dbTimeStamp", null, null, null);

        var maxLen = samples.Max(s => s.Length);
        var roundedLen = maxLen <= 50 ? 50 : maxLen <= 255 ? 255 : Math.Min(4000, ((maxLen + 255) / 256) * 256);
        return ("wstr", roundedLen, null, null);
    }
}

internal static class DataFlowDtoMapper
{
    public static SsisStudioLoadDataFlowResult BuildLoadResult(
        DtsxPackage package,
        DtsxExecutable task,
        VariaLayoutSidecar sidecar,
        DataFlowLineageGraph lineage)
    {
        var taskId = !string.IsNullOrWhiteSpace(task.DtsId)
            ? task.DtsId
            : (!string.IsNullOrWhiteSpace(task.RefId) ? task.RefId : task.ObjectName);
        var taskRefId = !string.IsNullOrWhiteSpace(task.RefId) ? task.RefId : $"Package\\{task.ObjectName}";
        var pipeline = task.DataFlow ?? new DtsxDataFlowPipeline();

        var components = new List<SsisStudioDataFlowComponentDto>(pipeline.Components.Count);
        foreach (var comp in pipeline.Components)
        {
            var key = DataFlowComponentCatalog.ResolveComponentKey(comp);
            var (kind, role, label) = DataFlowComponentCatalog.Classify(comp);
            var cols = lineage.ComponentColumns.TryGetValue(key, out var colList) ? colList : [];
            var connRef = comp.Connections.FirstOrDefault()?.ConnectionManagerRefId
                ?? comp.Connections.FirstOrDefault()?.ConnectionManagerId;
            var sqlCmd = DataFlowComponentCatalog.GetPropertyValue(comp, "SqlCommand");
            var openRowset = DataFlowComponentCatalog.GetPropertyValue(comp, "OpenRowset");

            var inputs = comp.Inputs.Select(i => new SsisStudioDataFlowEndpointDto(
                Id: DataFlowComponentCatalog.ResolveInputKey(i),
                RefId: i.RefId,
                Name: i.Name,
                IsErrorOut: false,
                SynchronousInputId: null,
                ColumnCount: i.InputColumns.Count)).ToList();

            var outputs = comp.Outputs.Select(o => new SsisStudioDataFlowEndpointDto(
                Id: DataFlowComponentCatalog.ResolveOutputKey(o),
                RefId: o.RefId,
                Name: o.Name,
                IsErrorOut: o.IsErrorOut,
                SynchronousInputId: o.SynchronousInputId,
                ColumnCount: o.OutputColumns.Count)).ToList();

            var colDtos = cols.Select(c => new SsisStudioDataFlowColumnDto(
                LineageId: c.LineageId,
                Name: c.Name,
                CachedName: c.CachedName,
                DataType: c.DataType,
                Length: c.Length,
                Precision: c.Precision,
                Scale: c.Scale,
                CodePage: c.CodePage,
                FormattedType: c.FormattedType,
                ComponentId: c.ComponentId,
                ComponentName: c.ComponentName,
                OriginComponentId: c.OriginComponentId,
                OriginComponentName: c.OriginComponentName,
                Expression: c.Expression,
                UsageType: c.UsageType,
                IsErrorColumn: c.IsErrorColumn,
                IsRenamed: c.IsRenamed,
                OriginalName: c.OriginalName,
                HasBrokenLineage: c.HasBrokenLineage)).ToList();

            var propDtos = comp.Properties.Select(p =>
            {
                var isSens = string.Equals(p.State, "encrypted", StringComparison.OrdinalIgnoreCase)
                    || p.UnknownAttributes.Any(a => a.Key.LocalName.Equals("Sensitive", StringComparison.OrdinalIgnoreCase)
                        && (a.Value == "1" || a.Value.Equals("true", StringComparison.OrdinalIgnoreCase)));
                var isReadOnly = p.RawElement is not null || p.IsArray;
                return new SsisStudioDataFlowPropertyDto(
                    Name: p.Name,
                    Value: isSens || isReadOnly ? null : p.Value,
                    DataType: p.DataType,
                    Description: p.Description,
                    IsSensitive: isSens ? true : null,
                    IsReadOnly: isReadOnly ? true : null);
            }).ToList();

            var connDtos = comp.Connections.Select(c => new SsisStudioDataFlowConnectionRefDto(
                Name: c.Name,
                Id: string.IsNullOrWhiteSpace(c.Id) ? null : c.Id,
                RefId: string.IsNullOrWhiteSpace(c.RefId) ? null : c.RefId,
                ConnectionManagerId: c.ConnectionManagerId,
                ConnectionManagerRefId: c.ConnectionManagerRefId,
                Description: c.Description)).ToList();

            var inputDetailDtos = comp.Inputs.Select(i => new SsisStudioDataFlowInputDetailDto(
                Id: DataFlowComponentCatalog.ResolveInputKey(i),
                Name: i.Name,
                RefId: string.IsNullOrWhiteSpace(i.RefId) ? null : i.RefId,
                HasSideEffects: i.HasSideEffects ? true : null,
                ErrorRowDisposition: i.ErrorRowDisposition,
                ErrorOrTruncationOperation: i.ErrorOrTruncationOperation,
                InputColumns: i.InputColumns.Select(MapColumnDetailDto).ToList(),
                ExternalMetadataColumns: i.ExternalMetadataColumns.Select(MapColumnDetailDto).ToList())).ToList();

            var outputDetailDtos = comp.Outputs.Select(o => new SsisStudioDataFlowOutputDetailDto(
                Id: DataFlowComponentCatalog.ResolveOutputKey(o),
                Name: o.Name,
                IsErrorOut: o.IsErrorOut,
                RefId: string.IsNullOrWhiteSpace(o.RefId) ? null : o.RefId,
                SynchronousInputId: o.SynchronousInputId,
                ExclusionGroup: o.ExclusionGroup,
                ErrorRowDisposition: o.UnknownAttributes.GetValueOrDefault("errorRowDisposition"),
                Properties: ExtractNestedProperties(o.UnknownElements),
                OutputColumns: o.OutputColumns.Select(MapColumnDetailDto).ToList(),
                ExternalMetadataColumns: o.ExternalMetadataColumns.Select(MapColumnDetailDto).ToList())).ToList();

            components.Add(new SsisStudioDataFlowComponentDto(
                Id: key,
                RefId: comp.RefId,
                Name: comp.Name,
                ComponentClassId: comp.ComponentClassId,
                Kind: kind,
                Role: role.ToString(),
                DisplayLabel: label,
                Description: comp.Description,
                ConnectionManagerRef: connRef,
                SqlCommand: string.IsNullOrWhiteSpace(sqlCmd) ? null : sqlCmd,
                OpenRowset: string.IsNullOrWhiteSpace(openRowset) ? null : openRowset,
                Inputs: inputs,
                Outputs: outputs,
                Columns: colDtos,
                Properties: propDtos,
                Connections: connDtos,
                InputDetails: inputDetailDtos,
                OutputDetails: outputDetailDtos));
        }

        var pathDtos = lineage.Paths.Select(p => new SsisStudioDataFlowPathDto(
            Id: p.Id,
            RefId: p.RefId,
            Name: p.Name,
            StartId: p.StartId,
            EndId: p.EndId,
            SourceComponentId: p.SourceComponentId,
            SourceOutputId: p.SourceOutputId,
            SourceOutputName: p.SourceOutputName,
            TargetComponentId: p.TargetComponentId,
            TargetInputId: p.TargetInputId,
            TargetInputName: p.TargetInputName,
            IsErrorOutput: p.IsErrorOutput,
            ConditionExpression: p.ConditionExpression,
            CarriedLineageIds: p.CarriedLineageIds.ToList())).ToList();

        var traceDtos = new Dictionary<string, SsisStudioColumnTraceDto>(StringComparer.Ordinal);
        foreach (var (lid, tr) in lineage.TracesByLineageId)
        {
            traceDtos[lid] = new SsisStudioColumnTraceDto(
                LineageId: tr.LineageId,
                ColumnName: tr.ColumnName,
                FormattedType: tr.FormattedType,
                OriginComponentId: tr.OriginComponentId,
                OriginComponentName: tr.OriginComponentName,
                UpstreamComponentIds: tr.UpstreamComponentIds.ToList(),
                DownstreamComponentIds: tr.DownstreamComponentIds.ToList(),
                HighlightedComponentIds: tr.HighlightedComponentIds.ToList(),
                HighlightedPathIds: tr.HighlightedPathIds.ToList(),
                ErrorBranchPathIds: tr.ErrorBranchPathIds.ToList(),
                HighlightedLineageIds: tr.HighlightedLineageIds.ToList(),
                Hops: tr.Hops.Select(h => new SsisStudioLineageHopDto(
                    ComponentId: h.ComponentId,
                    ComponentName: h.ComponentName,
                    ComponentRole: h.ComponentRole.ToString(),
                    ComponentKind: h.ComponentKind,
                    HopKind: h.HopKind,
                    Direction: h.Direction,
                    LineageId: h.LineageId,
                    ColumnName: h.ColumnName,
                    PreviousColumnName: h.PreviousColumnName,
                    DataType: h.DataType,
                    PreviousDataType: h.PreviousDataType,
                    Expression: h.Expression,
                    IsErrorBranch: h.IsErrorBranch,
                    ExternalColumnName: h.ExternalColumnName,
                    Note: h.Note)).ToList(),
                Diagnostics: tr.Diagnostics.Select(ToDiagnosticDto).ToList());
        }

        var fullLayout = PackageGraphMapper.ToLayoutDto(sidecar);
        var taskLayout = FindCanvasLayoutCaseInsensitive(fullLayout.DataFlows, taskRefId, taskId)
            ?? new SsisStudioCanvasLayoutDto([], [], null);

        return new SsisStudioLoadDataFlowResult(
            PackageName: package.ObjectName,
            TaskId: taskId,
            TaskRefId: taskRefId,
            TaskName: task.ObjectName,
            ProtectionLevel: package.ProtectionLevel.ToString(),
            Components: components,
            Paths: pathDtos,
            TracesByLineageId: traceDtos,
            Diagnostics: lineage.Diagnostics.Select(ToDiagnosticDto).ToList(),
            HasCycles: lineage.HasCycles,
            CycleComponentIds: lineage.CycleComponentIds.ToList(),
            TaskLayout: taskLayout,
            Layout: fullLayout);
    }

    private static SsisStudioCanvasLayoutDto? FindCanvasLayoutCaseInsensitive(
        IReadOnlyDictionary<string, SsisStudioCanvasLayoutDto> map,
        string taskRefId,
        string taskId)
    {
        if (map.TryGetValue(taskRefId, out var byRef)) return byRef;
        if (map.TryGetValue(taskId, out var byId)) return byId;
        foreach (var (key, value) in map)
        {
            if (key.Equals(taskRefId, StringComparison.OrdinalIgnoreCase)
                || key.Equals(taskId, StringComparison.OrdinalIgnoreCase))
            {
                return value;
            }
        }
        return null;
    }

    private static SsisStudioDataFlowColumnDetailDto MapColumnDetailDto(DtsxPipelineColumn col)
    {
        col.UnknownAttributes.TryGetValue("errorRowDisposition", out var errDisp);
        col.UnknownAttributes.TryGetValue("truncationRowDisposition", out var truncDisp);
        var props = ExtractNestedProperties(col.UnknownElements);
        var (dataType, length, precision, scale, codePage) = DataFlowComponentCatalog.ResolveColumnTypeFacets(col);
        return new SsisStudioDataFlowColumnDetailDto(
            Name: col.Name,
            Id: string.IsNullOrWhiteSpace(col.Id) ? null : col.Id,
            RefId: string.IsNullOrWhiteSpace(col.RefId) ? null : col.RefId,
            LineageId: col.LineageId,
            CachedName: col.CachedName,
            DataType: dataType,
            Length: length,
            Precision: precision,
            Scale: scale,
            CodePage: codePage,
            ExternalMetadataColumnId: col.ExternalMetadataColumnId,
            UsageType: col.UsageType,
            ErrorRowDisposition: errDisp,
            TruncationRowDisposition: truncDisp,
            Properties: props is { Count: > 0 } ? props : null);
    }

    private static List<SsisStudioDataFlowPropertyDto>? ExtractNestedProperties(List<XElement> unknownElements)
    {
        var propsEl = unknownElements.FirstOrDefault(e => e.Name.LocalName.Equals("properties", StringComparison.OrdinalIgnoreCase));
        if (propsEl is null) return null;
        var list = new List<SsisStudioDataFlowPropertyDto>();
        foreach (var el in propsEl.Elements())
        {
            if (!el.Name.LocalName.Equals("property", StringComparison.OrdinalIgnoreCase)) continue;
            var name = el.Attribute("name")?.Value;
            if (string.IsNullOrWhiteSpace(name)) continue;
            var isSens = string.Equals(el.Attribute("state")?.Value, "encrypted", StringComparison.OrdinalIgnoreCase)
                || el.Attributes().Any(a => a.Name.LocalName.Equals("Sensitive", StringComparison.OrdinalIgnoreCase)
                    && (a.Value == "1" || a.Value.Equals("true", StringComparison.OrdinalIgnoreCase)));
            var isReadOnly = el.HasElements;
            list.Add(new SsisStudioDataFlowPropertyDto(
                Name: name,
                Value: isSens || isReadOnly ? null : el.Value,
                DataType: el.Attribute("dataType")?.Value,
                Description: el.Attribute("description")?.Value,
                IsSensitive: isSens ? true : null,
                IsReadOnly: isReadOnly ? true : null));
        }
        return list.Count > 0 ? list : null;
    }

    private static SsisStudioDataFlowDiagnosticDto ToDiagnosticDto(DataFlowDiagnostic d) => new(
        Code: d.Code,
        Severity: d.Severity.ToString().ToLowerInvariant(),
        Message: d.Message,
        ComponentId: d.ComponentId,
        PathId: d.PathId,
        LineageId: d.LineageId,
        ColumnName: d.ColumnName);
}

internal sealed class LoadDataFlowHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.loadDataFlow";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioLoadDataFlowArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.TaskId, "taskId", SsisDataFlowLimits.MaxRefIdChars);
        if (args.SolutionSessionId is not null)
            SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null)
            SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        if (!resolvedPkg.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Package path must end with .dtsx.");

        var sidecarPath = VariaLayoutSerializer.GetSidecarContainedPath(canonicalRoot, resolvedPkg);
        using var fileLock = await state.AcquireFileLocksAsync([resolvedPkg, sidecarPath], token).ConfigureAwait(false);

        var fileSha256 = SsisFileRevisions.HashFile(resolvedPkg);
        var (package, _) = PackageGraphMapper.LoadPackageForEditing(state, canonicalRoot, resolvedPkg, args.SolutionSessionId, args.ProjectKey);
        var task = DataFlowPipelineEditor.FindDataFlowTask(package, args.TaskId)
            ?? throw new RequestException("NOT_FOUND", $"Data Flow task '{args.TaskId}' was not found in package '{package.ObjectName}'.");

        task.DataFlow ??= new DtsxDataFlowPipeline { Version = "1" };
        var sidecar = VariaLayoutSerializer.LoadOrSeedFile(canonicalRoot, resolvedPkg, package, persistIfSeeded: false);
        var lineage = DataFlowLineageEngine.Analyze(task.DataFlow);

        return DataFlowDtoMapper.BuildLoadResult(package, task, sidecar, lineage) with { FileSha256 = fileSha256 };
    }
}

internal sealed class SaveDataFlowHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.saveDataFlow";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioSaveDataFlowArgs>(parameters, json);
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.TaskId, "taskId", SsisDataFlowLimits.MaxRefIdChars);
        if (args.SolutionSessionId is not null)
            SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null)
            SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);
        if (args.Components is null || args.Components.Count > SsisDataFlowLimits.MaxComponents)
            throw new RequestException("INVALID_PARAMS", $"Component count must be at most {SsisDataFlowLimits.MaxComponents}.");
        if (args.Paths is null || args.Paths.Count > SsisDataFlowLimits.MaxPaths)
            throw new RequestException("INVALID_PARAMS", $"Path count must be at most {SsisDataFlowLimits.MaxPaths}.");

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        if (!resolvedPkg.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Package path must end with .dtsx.");

        var sidecarPath = VariaLayoutSerializer.GetSidecarContainedPath(canonicalRoot, resolvedPkg);
        using var fileLock = await state.AcquireFileLocksAsync([resolvedPkg, sidecarPath], token).ConfigureAwait(false);
        PackageFileGuard.RequireUnchanged(resolvedPkg, args.BaseSha256);

        var (package, passwordUsed) = PackageGraphMapper.LoadPackageForEditing(state, canonicalRoot, resolvedPkg, args.SolutionSessionId, args.ProjectKey);
        if (package.ProtectionLevel is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
        {
            throw new RequestException(
                "SSIS_UNSUPPORTED_PROTECTION_LEVEL",
                $"Saving Data Flow into a {package.ProtectionLevel} package requires Windows DPAPI re-encryption.");
        }

        var task = DataFlowPipelineEditor.FindDataFlowTask(package, args.TaskId)
            ?? throw new RequestException("NOT_FOUND", $"Data Flow task '{args.TaskId}' was not found in package '{package.ObjectName}'.");

        var compEdits = MapComponentEdits(args.Components);
        var pathEdits = MapPathEdits(args.Paths);

        var scripts = new ScriptBindingTracker(package);
        DataFlowPipelineEditor.MergePipelineEdits(task, compEdits, pathEdits);

        var saveMode = args.CleanGitMode switch
        {
            true => DtsxSaveMode.CleanGit,
            false => DtsxSaveMode.MixedTeam,
            null => package.RawDesignTimeProperties is not null ? DtsxSaveMode.MixedTeam : DtsxSaveMode.CleanGit,
        };

        var requiresPassword = SsisProjectInspector.RequiresPassword(package.ProtectionLevel);
        var effectivePassword = passwordUsed;
        if (requiresPassword
            && string.IsNullOrEmpty(effectivePassword)
            && !string.IsNullOrWhiteSpace(args.SolutionSessionId)
            && !string.IsNullOrWhiteSpace(args.ProjectKey)
            && state.TryGetProjectPassword(args.SolutionSessionId, args.ProjectKey, out var cached))
        {
            effectivePassword = cached;
        }
        if (requiresPassword && string.IsNullOrEmpty(effectivePassword))
            throw new RequestException(SsisErrorCodes.InvalidPassword, "Password-protected package requires an unlocked project session before saving.");

        SsisConnectionSecretHelper.RequirePackagePasswordRemovalConfirmation(canonicalRoot, resolvedPkg, package, args.ConfirmedPasswordRemoval);
        var xml = DtsxSerializer.Write(package, saveMode, stripSensitive: !requiresPassword);
        if (requiresPassword)
        {
            xml = state.PasswordCrypto.EncryptPackageXml(xml, effectivePassword!.AsSpan(), package.ProtectionLevel);
        }

        PackageGraphMapper.WriteTextAtomic(canonicalRoot, resolvedPkg, xml);
        PackageGraphMapper.MoveScriptBindings(canonicalRoot, sidecarPath, scripts);

        var layoutSaved = false;
        if (args.TaskLayout is not null)
        {
            var sidecar = VariaLayoutSerializer.LoadOrSeedFile(canonicalRoot, resolvedPkg, package, persistIfSeeded: false);
            var taskRefId = !string.IsNullOrWhiteSpace(task.RefId) ? task.RefId : $"Package\\{task.ObjectName}";
            var tempDto = new SsisStudioLayoutSidecarDto(
                SchemaVersion: VariaLayoutSidecar.CurrentSchemaVersion,
                PackageName: package.ObjectName,
                SeededFromDesignTime: sidecar.SeededFromDesignTime,
                ControlFlow: new SsisStudioCanvasLayoutDto([], [], null),
                DataFlows: new Dictionary<string, SsisStudioCanvasLayoutDto>(StringComparer.Ordinal)
                {
                    [taskRefId] = args.TaskLayout,
                },
                EventHandlers: []);
            var parsed = PackageGraphMapper.FromLayoutDto(tempDto);
            sidecar.DataFlows[taskRefId] = parsed.DataFlows[taskRefId];
            PackageGraphMapper.WriteSidecarPreservingUnknownSections(canonicalRoot, sidecarPath, sidecar);
            layoutSaved = true;
        }

        var lineage = DataFlowLineageEngine.Analyze(task.DataFlow!);
        var reloaded = DataFlowDtoMapper.BuildLoadResult(
            package,
            task,
            VariaLayoutSerializer.LoadOrSeedFile(canonicalRoot, resolvedPkg, package, persistIfSeeded: false),
            lineage);

        return new SsisStudioSaveDataFlowResult(
            Saved: true,
            LayoutSaved: layoutSaved,
            ComponentCount: task.DataFlow!.Components.Count,
            DataFlow: reloaded with { FileSha256 = SsisFileRevisions.HashText(xml) });
    }

    internal static List<DataFlowComponentEdit> MapComponentEdits(List<SsisStudioDataFlowComponentEditDto> components)
    {
        if (components.Count > SsisDataFlowLimits.MaxComponents)
            throw new RequestException("INVALID_PARAMS", $"Component count must be at most {SsisDataFlowLimits.MaxComponents}.");

        var compEdits = new List<DataFlowComponentEdit>(components.Count);
        foreach (var comp in components)
        {
            SsisStudioLimits.RequireBounded(comp.Id, "component.id", SsisDataFlowLimits.MaxRefIdChars);
            SsisStudioLimits.RequireBounded(comp.Name, "component.name", SsisDataFlowLimits.MaxNameChars);
            SsisStudioLimits.RequireBounded(comp.ComponentClassId, "component.componentClassId", SsisDataFlowLimits.MaxComponentClassIdChars);
            if (comp.RefId is not null)
                SsisStudioLimits.RequireBounded(comp.RefId, "component.refId", SsisDataFlowLimits.MaxRefIdChars, allowEmpty: true);
            if (comp.Description is not null)
                SsisStudioLimits.RequireBounded(comp.Description, "component.description", SsisDataFlowLimits.MaxDescriptionChars, allowEmpty: true);

            List<DataFlowColumnEdit>? colEdits = null;
            if (comp.OutputColumns is not null)
            {
                if (comp.OutputColumns.Count > SsisDataFlowLimits.MaxColumnsPerComponent)
                    throw new RequestException("INVALID_PARAMS", "Component output columns exceed maximum allowed count.");
                colEdits = comp.OutputColumns.Select(c =>
                {
                    SsisStudioLimits.RequireBounded(c.Name, "column.name", SsisDataFlowLimits.MaxNameChars);
                    if (c.LineageId is not null) SsisStudioLimits.RequireBounded(c.LineageId, "column.lineageId", SsisDataFlowLimits.MaxRefIdChars, allowEmpty: true);
                    if (c.DataType is not null) SsisStudioLimits.RequireBounded(c.DataType, "column.dataType", SsisDataFlowLimits.MaxNameChars, allowEmpty: true);
                    return new DataFlowColumnEdit(c.LineageId ?? string.Empty, c.Name, c.DataType, c.Length, c.Precision, c.Scale, c.CodePage);
                }).ToList();
            }

            List<DataFlowPropertyEdit>? propEdits = null;
            if (comp.Properties is not null)
            {
                if (comp.Properties.Count > SsisDataFlowLimits.MaxPropertiesPerComponent)
                    throw new RequestException("INVALID_PARAMS", "Component properties exceed maximum allowed count.");
                propEdits = MapPropertyEdits(comp.Properties);
            }

            List<DataFlowConnectionRefEdit>? connEdits = null;
            if (comp.Connections is not null)
            {
                if (comp.Connections.Count > SsisDataFlowLimits.MaxConnectionsPerComponent)
                    throw new RequestException("INVALID_PARAMS", "Component connections exceed maximum allowed count.");
                connEdits = comp.Connections.Select(c =>
                {
                    SsisStudioLimits.RequireBounded(c.Name, "connection.name", SsisDataFlowLimits.MaxNameChars);
                    if (c.Id is not null) SsisStudioLimits.RequireBounded(c.Id, "connection.id", SsisDataFlowLimits.MaxRefIdChars, allowEmpty: true);
                    if (c.RefId is not null) SsisStudioLimits.RequireBounded(c.RefId, "connection.refId", SsisDataFlowLimits.MaxRefIdChars, allowEmpty: true);
                    if (c.ConnectionManagerId is not null) SsisStudioLimits.RequireBounded(c.ConnectionManagerId, "connection.connectionManagerId", SsisDataFlowLimits.MaxRefIdChars, allowEmpty: true);
                    if (c.ConnectionManagerRefId is not null) SsisStudioLimits.RequireBounded(c.ConnectionManagerRefId, "connection.connectionManagerRefId", SsisDataFlowLimits.MaxRefIdChars, allowEmpty: true);
                    if (c.Description is not null) SsisStudioLimits.RequireBounded(c.Description, "connection.description", SsisDataFlowLimits.MaxDescriptionChars, allowEmpty: true);
                    return new DataFlowConnectionRefEdit(c.Name, c.Id, c.RefId, c.ConnectionManagerId, c.ConnectionManagerRefId, c.Description);
                }).ToList();
            }

            List<DataFlowInputDetailEdit>? inEdits = null;
            if (comp.InputDetails is not null)
            {
                if (comp.InputDetails.Count > SsisDataFlowLimits.MaxInputsPerComponent)
                    throw new RequestException("INVALID_PARAMS", "Component inputs exceed maximum allowed count.");
                inEdits = comp.InputDetails.Select(i =>
                {
                    SsisStudioLimits.RequireBounded(i.Id, "input.id", SsisDataFlowLimits.MaxRefIdChars);
                    SsisStudioLimits.RequireBounded(i.Name, "input.name", SsisDataFlowLimits.MaxNameChars);
                    if (i.RefId is not null) SsisStudioLimits.RequireBounded(i.RefId, "input.refId", SsisDataFlowLimits.MaxRefIdChars, allowEmpty: true);
                    if (i.ErrorRowDisposition is not null) SsisStudioLimits.RequireBounded(i.ErrorRowDisposition, "input.errorRowDisposition", SsisDataFlowLimits.MaxNameChars, allowEmpty: true);
                    if (i.ErrorOrTruncationOperation is not null) SsisStudioLimits.RequireBounded(i.ErrorOrTruncationOperation, "input.errorOrTruncationOperation", SsisDataFlowLimits.MaxNameChars, allowEmpty: true);
                    return new DataFlowInputDetailEdit(
                        i.Id,
                        i.Name,
                        i.RefId,
                        i.HasSideEffects,
                        i.ErrorRowDisposition,
                        i.ErrorOrTruncationOperation,
                        MapColumnDetailEdits(i.InputColumns),
                        MapColumnDetailEdits(i.ExternalMetadataColumns));
                }).ToList();
            }

            List<DataFlowOutputDetailEdit>? outEdits = null;
            if (comp.OutputDetails is not null)
            {
                if (comp.OutputDetails.Count > SsisDataFlowLimits.MaxOutputsPerComponent)
                    throw new RequestException("INVALID_PARAMS", "Component outputs exceed maximum allowed count.");
                outEdits = comp.OutputDetails.Select(o =>
                {
                    SsisStudioLimits.RequireBounded(o.Id, "output.id", SsisDataFlowLimits.MaxRefIdChars);
                    SsisStudioLimits.RequireBounded(o.Name, "output.name", SsisDataFlowLimits.MaxNameChars);
                    if (o.RefId is not null) SsisStudioLimits.RequireBounded(o.RefId, "output.refId", SsisDataFlowLimits.MaxRefIdChars, allowEmpty: true);
                    if (o.SynchronousInputId is not null) SsisStudioLimits.RequireBounded(o.SynchronousInputId, "output.synchronousInputId", SsisDataFlowLimits.MaxRefIdChars, allowEmpty: true);
                    if (o.ErrorRowDisposition is not null) SsisStudioLimits.RequireBounded(o.ErrorRowDisposition, "output.errorRowDisposition", 64, allowEmpty: true);
                    return new DataFlowOutputDetailEdit(
                        o.Id,
                        o.Name,
                        o.IsErrorOut,
                        o.RefId,
                        o.SynchronousInputId,
                        o.ExclusionGroup,
                        o.Properties is not null ? MapPropertyEdits(o.Properties) : null,
                        MapColumnDetailEdits(o.OutputColumns),
                        MapColumnDetailEdits(o.ExternalMetadataColumns),
                        o.ErrorRowDisposition);
                }).ToList();
            }

            compEdits.Add(new DataFlowComponentEdit(
                comp.Id,
                comp.RefId ?? string.Empty,
                comp.Name,
                comp.ComponentClassId,
                comp.Description,
                colEdits,
                propEdits,
                connEdits,
                inEdits,
                outEdits));
        }

        return compEdits;
    }

    internal static List<DataFlowPathEdit> MapPathEdits(List<SsisStudioDataFlowPathEditDto> paths)
    {
        if (paths.Count > SsisDataFlowLimits.MaxPaths)
            throw new RequestException("INVALID_PARAMS", $"Path count must be at most {SsisDataFlowLimits.MaxPaths}.");

        var pathEdits = new List<DataFlowPathEdit>(paths.Count);
        foreach (var p in paths)
        {
            SsisStudioLimits.RequireBounded(p.Id, "path.id", SsisDataFlowLimits.MaxRefIdChars);
            SsisStudioLimits.RequireBounded(p.StartId, "path.startId", SsisDataFlowLimits.MaxRefIdChars);
            SsisStudioLimits.RequireBounded(p.EndId, "path.endId", SsisDataFlowLimits.MaxRefIdChars);
            if (p.RefId is not null) SsisStudioLimits.RequireBounded(p.RefId, "path.refId", SsisDataFlowLimits.MaxRefIdChars, allowEmpty: true);
            if (p.Name is not null) SsisStudioLimits.RequireBounded(p.Name, "path.name", SsisDataFlowLimits.MaxNameChars, allowEmpty: true);
            pathEdits.Add(new DataFlowPathEdit(p.Id, p.RefId ?? string.Empty, p.Name ?? string.Empty, p.StartId, p.EndId));
        }
        return pathEdits;
    }

    private static List<DataFlowPropertyEdit> MapPropertyEdits(List<SsisStudioDataFlowPropertyDto> list)
    {
        if (list.Count > SsisDataFlowLimits.MaxPropertiesPerComponent)
            throw new RequestException("INVALID_PARAMS", "Properties exceed maximum allowed count.");
        return list.Select(p =>
        {
            SsisStudioLimits.RequireBounded(p.Name, "property.name", SsisDataFlowLimits.MaxNameChars);
            if (p.Value is not null)
                SsisStudioLimits.RequireBounded(p.Value, "property.value", SsisDataFlowLimits.MaxPropertyValueChars, allowEmpty: true);
            if (p.DataType is not null)
                SsisStudioLimits.RequireBounded(p.DataType, "property.dataType", SsisDataFlowLimits.MaxNameChars, allowEmpty: true);
            if (p.Description is not null)
                SsisStudioLimits.RequireBounded(p.Description, "property.description", SsisDataFlowLimits.MaxDescriptionChars, allowEmpty: true);
            return new DataFlowPropertyEdit(p.Name, p.Value, p.DataType, p.Description, p.IsSensitive == true, p.IsReadOnly == true);
        }).ToList();
    }

    private static List<DataFlowColumnDetailEdit>? MapColumnDetailEdits(List<SsisStudioDataFlowColumnDetailDto>? cols)
    {
        if (cols is null) return null;
        if (cols.Count > SsisDataFlowLimits.MaxColumnsPerComponent)
            throw new RequestException("INVALID_PARAMS", "Columns exceed maximum allowed count.");
        return cols.Select(c =>
        {
            SsisStudioLimits.RequireBounded(c.Name, "column.name", SsisDataFlowLimits.MaxNameChars, allowEmpty: true);
            if (c.Id is not null) SsisStudioLimits.RequireBounded(c.Id, "column.id", SsisDataFlowLimits.MaxRefIdChars, allowEmpty: true);
            if (c.RefId is not null) SsisStudioLimits.RequireBounded(c.RefId, "column.refId", SsisDataFlowLimits.MaxRefIdChars, allowEmpty: true);
            if (c.LineageId is not null) SsisStudioLimits.RequireBounded(c.LineageId, "column.lineageId", SsisDataFlowLimits.MaxRefIdChars, allowEmpty: true);
            if (c.CachedName is not null) SsisStudioLimits.RequireBounded(c.CachedName, "column.cachedName", SsisDataFlowLimits.MaxNameChars, allowEmpty: true);
            if (c.DataType is not null) SsisStudioLimits.RequireBounded(c.DataType, "column.dataType", SsisDataFlowLimits.MaxNameChars, allowEmpty: true);
            if (c.ExternalMetadataColumnId is not null) SsisStudioLimits.RequireBounded(c.ExternalMetadataColumnId, "column.externalMetadataColumnId", SsisDataFlowLimits.MaxRefIdChars, allowEmpty: true);
            if (c.UsageType is not null) SsisStudioLimits.RequireBounded(c.UsageType, "column.usageType", SsisDataFlowLimits.MaxNameChars, allowEmpty: true);
            if (c.ErrorRowDisposition is not null) SsisStudioLimits.RequireBounded(c.ErrorRowDisposition, "column.errorRowDisposition", SsisDataFlowLimits.MaxNameChars, allowEmpty: true);
            if (c.TruncationRowDisposition is not null) SsisStudioLimits.RequireBounded(c.TruncationRowDisposition, "column.truncationRowDisposition", SsisDataFlowLimits.MaxNameChars, allowEmpty: true);
            return new DataFlowColumnDetailEdit(
                c.Name,
                c.Id,
                c.RefId,
                c.LineageId,
                c.CachedName,
                c.DataType,
                c.Length,
                c.Precision,
                c.Scale,
                c.CodePage,
                c.ExternalMetadataColumnId,
                c.UsageType,
                c.ErrorRowDisposition,
                c.TruncationRowDisposition,
                c.Properties is not null ? MapPropertyEdits(c.Properties) : null);
        }).ToList();
    }
}

/// <summary>
/// Explicitly user-triggered, Workspace-Trust-gated Data Flow Metadata Refresh service.
/// Cross-platform fallbacks:
/// 1. SQL Server: constant parameterized <c>sys.sp_describe_first_result_set</c> (SQL-Server-only <c>connectionId</c> parity per <see cref="Providers"/>).
/// 2. Flat File: <see cref="SsisPathGuard"/>-validated delimited file column inference.
/// 3. Host-refreshed apply: applies in-memory refreshed columns returned by Windows <c>Varia.SsisHost</c> (<c>ReinitializeMetaData</c>).
/// Fails closed on untrusted workspaces and encrypted (<c>UserKey</c> / locked password) packages.
/// </summary>
internal sealed class SsisMetadataRefreshService
{
    private readonly SsisStudioWorkspaceState state;
    private readonly Func<string, string?, string?, string?, string?, int, CancellationToken, Task<List<DescribedSqlColumn>>>? liveConnectionDescriber;
    private readonly Func<string, string?, string?, string?, string?, int, CancellationToken, Task<List<DescribedSqlColumn>>> sqlDescriber;

    public SsisMetadataRefreshService(
        SsisStudioWorkspaceState state,
        Func<string, string?, string?, string?, string?, int, CancellationToken, Task<List<DescribedSqlColumn>>>? liveConnectionDescriber = null,
        Func<string, string?, string?, string?, string?, int, CancellationToken, Task<List<DescribedSqlColumn>>>? sqlDescriber = null)
    {
        this.state = state;
        this.liveConnectionDescriber = liveConnectionDescriber;
        this.sqlDescriber = sqlDescriber ?? DefaultDescribeSqlAsync;
    }

    public async Task<SsisStudioRefreshMetadataResult> RefreshMetadataAsync(SsisStudioRefreshMetadataArgs args, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();

        // Defense-in-depth Workspace Trust enforcement in backend (mirrors Main-process Trust gate).
        if (!args.Trusted)
        {
            throw new RequestException(
                "SSIS_UNTRUSTED_WORKSPACE",
                "Metadata Refresh is blocked in Restricted (Untrusted) Mode. Trust this workspace folder first.");
        }

        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.TaskId, "taskId", SsisDataFlowLimits.MaxRefIdChars);
        if (args.ComponentId is not null)
            SsisStudioLimits.RequireBounded(args.ComponentId, "componentId", SsisDataFlowLimits.MaxRefIdChars);
        if (args.SolutionSessionId is not null)
            SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (args.ProjectKey is not null)
            SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars);
        if (args.ConnectionId is not null)
            SsisStudioLimits.RequireBounded(args.ConnectionId, "connectionId", SsisStudioLimits.MaxNameChars);
        if (args.SqlCommand is not null)
            SsisStudioLimits.RequireBounded(args.SqlCommand, "sqlCommand", SsisDataFlowLimits.MaxSqlCommandChars, allowEmpty: true);
        if (args.TableName is not null)
            SsisStudioLimits.RequireBounded(args.TableName, "tableName", SsisDataFlowLimits.MaxObjectNameChars, allowEmpty: true);
        if (args.Database is not null)
            SsisStudioLimits.RequireBounded(args.Database, "database", SsisDataFlowLimits.MaxObjectNameChars, allowEmpty: true);
        if (args.FlatFilePath is not null)
            SsisStudioLimits.RequireBounded(args.FlatFilePath, "flatFilePath", SsisStudioLimits.MaxPathChars, allowEmpty: true);

        var timeoutSeconds = args.TimeoutSeconds is int t
            ? (t >= SsisDataFlowLimits.MinTimeoutSeconds && t <= SsisDataFlowLimits.MaxTimeoutSeconds
                ? t
                : throw new RequestException("INVALID_PARAMS", $"timeoutSeconds must be between {SsisDataFlowLimits.MinTimeoutSeconds} and {SsisDataFlowLimits.MaxTimeoutSeconds}."))
            : SsisDataFlowLimits.DefaultTimeoutSeconds;

        var sw = Stopwatch.StartNew();
        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        if (!resolvedPkg.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Package path must end with .dtsx.");

        // Fail closed on UserKey or locked password-encrypted packages (never strip encryption).
        var (package, passwordUsed) = PackageGraphMapper.LoadPackageForEditing(
            state,
            canonicalRoot,
            resolvedPkg,
            args.SolutionSessionId,
            args.ProjectKey);

        if (package.ProtectionLevel is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
        {
            throw new RequestException(
                "SSIS_UNSUPPORTED_PROTECTION_LEVEL",
                $"Metadata Refresh fails closed on {package.ProtectionLevel} packages.");
        }

        var task = DataFlowPipelineEditor.FindDataFlowTask(package, args.TaskId)
            ?? throw new RequestException("NOT_FOUND", $"Data Flow task '{args.TaskId}' was not found.");
        task.DataFlow ??= new DtsxDataFlowPipeline { Version = "1" };

        var targetComp = LocateTargetComponent(task.DataFlow, args.ComponentId)
            ?? throw new RequestException("NOT_FOUND", "No Data Flow component was found to refresh metadata.");

        // Ask before probing a data source. Recheck the reloaded file under its lock before writing.
        if (args.PersistToDisk == true)
            SsisConnectionSecretHelper.RequirePackagePasswordRemovalConfirmation(canonicalRoot, resolvedPkg, package, args.ConfirmedPasswordRemoval);

        var (compKind, _, _) = DataFlowComponentCatalog.Classify(targetComp);
        var engineUsed = "none";
        var updatedCount = 0;
        var warnings = new List<string>();
        List<DataFlowColumnEdit> refreshedEdits;

        // Path 1: Apply pre-refreshed columns returned in memory from Windows Varia.SsisHost (ReinitializeMetaData).
        if (args.HostRefreshedColumns is { Count: > 0 })
        {
            if (args.HostRefreshedColumns.Count > SsisDataFlowLimits.MaxColumnsPerComponent)
                throw new RequestException("INVALID_PARAMS", "Refreshed column list exceeds maximum bound.");
            refreshedEdits = args.HostRefreshedColumns.Select(c =>
            {
                SsisStudioLimits.RequireBounded(c.Name, "column.name", SsisDataFlowLimits.MaxNameChars);
                return new DataFlowColumnEdit(c.LineageId ?? string.Empty, c.Name, c.DataType, c.Length, c.Precision, c.Scale, c.CodePage);
            }).ToList();
            engineUsed = "ssishost";
        }
        // Path 2: Flat File inference fallback (explicit flatFilePath OR FlatFileSource component).
        else if (!string.IsNullOrWhiteSpace(args.FlatFilePath) || compKind == "FlatFileSource")
        {
            var flatFilePath = args.FlatFilePath;
            if (string.IsNullOrWhiteSpace(flatFilePath))
            {
                flatFilePath = ResolveFlatFilePath(package, targetComp, canonicalRoot, resolvedPkg, args);
            }
            if (string.IsNullOrWhiteSpace(flatFilePath))
            {
                throw new RequestException("INVALID_PARAMS", "Flat File path is required to infer columns for this Flat File Source.");
            }
            var delim = !string.IsNullOrEmpty(args.FlatFileDelimiter) ? args.FlatFileDelimiter[0] : (char?)null;
            refreshedEdits = SsisFlatFileColumnInferrer.InferFromFile(canonicalRoot, flatFilePath, delim, args.FlatFileHasHeader);
            engineUsed = "flatfile";
        }
        // Path 3: Cross-platform SQL Server sp_describe_first_result_set fallback!
        else
        {
            var sqlCommand = !string.IsNullOrWhiteSpace(args.SqlCommand)
                ? args.SqlCommand.Trim()
                : DataFlowComponentCatalog.GetPropertyValue(targetComp, "SqlCommand")?.Trim();
            var tableRef = !string.IsNullOrWhiteSpace(args.TableName)
                ? args.TableName.Trim()
                : DataFlowComponentCatalog.GetPropertyValue(targetComp, "OpenRowset")?.Trim();

            if (string.IsNullOrWhiteSpace(sqlCommand) && string.IsNullOrWhiteSpace(tableRef))
            {
                throw new RequestException(
                    "INVALID_PARAMS",
                    $"Component '{targetComp.Name}' has no SqlCommand or OpenRowset table to describe via sp_describe_first_result_set.");
            }

            var dbName = string.IsNullOrWhiteSpace(args.Database) ? null : args.Database.Trim();
            if (dbName is not null && dbName.Length > 128)
                throw new RequestException("INVALID_PARAMS", "SQL database identifier exceeds 128 characters.");

            string? parsedSchema = null;
            string? parsedTable = null;
            if (string.IsNullOrWhiteSpace(sqlCommand))
            {
                (parsedSchema, parsedTable) = SplitTwoPartName(tableRef!);
                if (string.IsNullOrWhiteSpace(parsedTable))
                    throw new RequestException("INVALID_PARAMS", "SQL table name cannot be empty.");
                if (parsedTable.Length > 128)
                    throw new RequestException("INVALID_PARAMS", "SQL table identifier exceeds 128 characters.");
                if (parsedSchema is not null && parsedSchema.Length > 128)
                    throw new RequestException("INVALID_PARAMS", "SQL schema identifier exceeds 128 characters.");
            }

            List<DescribedSqlColumn> described;
            if (!string.IsNullOrWhiteSpace(args.ConnectionId))
            {
                // Live SQL Workbench connection handle (SqlService.CheckProvider already enforced Providers.SqlServer parity!).
                if (liveConnectionDescriber is null)
                    throw new RequestException("NOT_CONNECTED", "Live SQL Server connection metadata describer is unavailable.");

                if (string.IsNullOrWhiteSpace(sqlCommand))
                {
                    described = await liveConnectionDescriber(args.ConnectionId, dbName, null, parsedSchema, parsedTable, timeoutSeconds, token).ConfigureAwait(false);
                }
                else
                {
                    described = await liveConnectionDescriber(args.ConnectionId, dbName, sqlCommand, null, null, timeoutSeconds, token).ConfigureAwait(false);
                }
            }
            else
            {
                var (rawConnStr, connPassword) = ResolveSqlConnectionString(package, targetComp, canonicalRoot, resolvedPkg, args);
                var sqlClientConnStr = SsisConnectionSecretHelper.BuildSqlClientConnectionString(rawConnStr, connPassword, timeoutSeconds);
                try
                {
                    if (!string.IsNullOrWhiteSpace(sqlCommand))
                    {
                        described = await sqlDescriber(sqlClientConnStr, dbName, sqlCommand, null, null, timeoutSeconds, token).ConfigureAwait(false);
                    }
                    else
                    {
                        described = await sqlDescriber(sqlClientConnStr, dbName, null, parsedSchema, parsedTable, timeoutSeconds, token).ConfigureAwait(false);
                    }
                }
                catch (Exception ex) when (ex is not RequestException and not OperationCanceledException)
                {
                    throw new RequestException(
                        ex is SqlException ? "SQL_ERROR" : "CONNECTION_FAILED",
                        SsisConnectionSecretHelper.ScrubDiagnostics(ex.Message, rawConnStr, connPassword));
                }
            }

            refreshedEdits = described.Select(MapSqlColumnToSsis).ToList();
            engineUsed = "sp_describe_first_result_set";
        }

        // Persist updated package only if caller requested persistToDisk (default false so user keeps Undo/Clean-Git control!).
        // Acquire per-path file lock and re-load the latest package on disk before applying & saving so concurrent
        // saves are never clobbered and the lock is never held across a network SQL probe.
        var savedToDisk = false;
        if (args.PersistToDisk == true)
        {
            using var fileLock = await state.AcquireFileLockAsync(resolvedPkg, token).ConfigureAwait(false);
            (package, passwordUsed) = PackageGraphMapper.LoadPackageForEditing(
                state,
                canonicalRoot,
                resolvedPkg,
                args.SolutionSessionId,
                args.ProjectKey);
            if (package.ProtectionLevel is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
            {
                throw new RequestException(
                    "SSIS_UNSUPPORTED_PROTECTION_LEVEL",
                    $"Metadata Refresh fails closed on {package.ProtectionLevel} packages.");
            }
            task = DataFlowPipelineEditor.FindDataFlowTask(package, args.TaskId)
                ?? throw new RequestException("NOT_FOUND", $"Data Flow task '{args.TaskId}' was not found.");
            task.DataFlow ??= new DtsxDataFlowPipeline { Version = "1" };
            targetComp = LocateTargetComponent(task.DataFlow, args.ComponentId)
                ?? throw new RequestException("NOT_FOUND", "No Data Flow component was found to refresh metadata.");

            updatedCount = DataFlowPipelineEditor.ApplyRefreshedColumns(targetComp, refreshedEdits, preserveExistingLineageIds: true);

            var requiresPassword = SsisProjectInspector.RequiresPassword(package.ProtectionLevel);
            var effectivePassword = passwordUsed;
            if (requiresPassword
                && string.IsNullOrEmpty(effectivePassword)
                && !string.IsNullOrWhiteSpace(args.SolutionSessionId)
                && !string.IsNullOrWhiteSpace(args.ProjectKey)
                && state.TryGetProjectPassword(args.SolutionSessionId, args.ProjectKey, out var cached))
            {
                effectivePassword = cached;
            }
            if (requiresPassword && string.IsNullOrEmpty(effectivePassword))
                throw new RequestException(SsisErrorCodes.InvalidPassword, "Password-protected package requires an unlocked session.");

            var saveMode = package.RawDesignTimeProperties is not null ? DtsxSaveMode.MixedTeam : DtsxSaveMode.CleanGit;
            SsisConnectionSecretHelper.RequirePackagePasswordRemovalConfirmation(canonicalRoot, resolvedPkg, package, args.ConfirmedPasswordRemoval);
            var xml = DtsxSerializer.Write(package, saveMode, stripSensitive: !requiresPassword);
            if (requiresPassword)
            {
                xml = state.PasswordCrypto.EncryptPackageXml(xml, effectivePassword!.AsSpan(), package.ProtectionLevel);
            }
            PackageGraphMapper.WriteTextAtomic(canonicalRoot, resolvedPkg, xml);
            savedToDisk = true;
        }
        else
        {
            updatedCount = DataFlowPipelineEditor.ApplyRefreshedColumns(targetComp, refreshedEdits, preserveExistingLineageIds: true);
        }

        var lineage = DataFlowLineageEngine.Analyze(task.DataFlow);
        var sidecar = VariaLayoutSerializer.LoadOrSeedFile(canonicalRoot, resolvedPkg, package, persistIfSeeded: false);
        var dataFlowDto = DataFlowDtoMapper.BuildLoadResult(package, task, sidecar, lineage);

        return new SsisStudioRefreshMetadataResult(
            Ok: true,
            Status: "succeeded",
            Engine: engineUsed,
            ElapsedMs: sw.ElapsedMilliseconds,
            ComponentId: DataFlowComponentCatalog.ResolveComponentKey(targetComp),
            ComponentName: targetComp.Name,
            UpdatedColumnCount: updatedCount,
            SavedToDisk: savedToDisk,
            Message: $"Refreshed {updatedCount} column{(updatedCount == 1 ? string.Empty : "s")} on '{targetComp.Name}' via {engineUsed}.",
            Warnings: warnings,
            DataFlow: dataFlowDto);
    }

    internal static (string? Schema, string Table) SplitTwoPartName(string rawName)
    {
        var trimmed = rawName.Trim();
        var parts = new List<string>();
        var cur = new StringBuilder();
        var inBracket = false;
        for (var i = 0; i < trimmed.Length; i++)
        {
            var ch = trimmed[i];
            if (inBracket)
            {
                if (ch == ']')
                {
                    if (i + 1 < trimmed.Length && trimmed[i + 1] == ']') { cur.Append(']'); i++; }
                    else inBracket = false;
                }
                else cur.Append(ch);
            }
            else if (ch == '[') inBracket = true;
            else if (ch == '.') { parts.Add(cur.ToString().Trim()); cur.Clear(); }
            else cur.Append(ch);
        }
        parts.Add(cur.ToString().Trim());

        if (parts.Count >= 2)
        {
            var schema = parts[^2];
            var table = parts[^1];
            return (string.IsNullOrWhiteSpace(schema) ? null : schema, table);
        }
        return (null, parts[0]);
    }

    /// <summary>
    /// The component <paramref name="componentId"/> names, by strict priority: key, id, RefId, RefId below the task, name.
    /// The designer may hold the task under a name or container that is not saved yet, so only the task's part of a RefId may
    /// differ. The name goes last: two components may have swapped theirs in the designer.
    /// </summary>
    private static DtsxPipelineComponent? LocateTargetComponent(DtsxDataFlowPipeline pipeline, string? componentId)
    {
        if (!string.IsNullOrWhiteSpace(componentId))
        {
            var wanted = componentId.Trim();
            return pipeline.Components.FirstOrDefault(c =>
                    DataFlowComponentCatalog.ResolveComponentKey(c).Equals(wanted, StringComparison.OrdinalIgnoreCase))
                ?? pipeline.Components.FirstOrDefault(c =>
                    !string.IsNullOrWhiteSpace(c.Id) && c.Id.Equals(wanted, StringComparison.OrdinalIgnoreCase))
                ?? pipeline.Components.FirstOrDefault(c =>
                    !string.IsNullOrWhiteSpace(c.RefId) && c.RefId.Equals(wanted, StringComparison.OrdinalIgnoreCase))
                ?? pipeline.Components.FirstOrDefault(c =>
                    BelowTask(wanted) is { } own && own.Equals(BelowTask(c.RefId), StringComparison.OrdinalIgnoreCase))
                ?? pipeline.Components.FirstOrDefault(c =>
                    c.Name.Equals(wanted, StringComparison.OrdinalIgnoreCase));
        }

        return pipeline.Components.FirstOrDefault(c => DataFlowComponentCatalog.Classify(c).Role == DataFlowComponentRole.Source)
            ?? pipeline.Components.FirstOrDefault();
    }

    /// <summary>What follows the task in a component's RefId (Package\Load\Source gives Source); null for an id of another kind.</summary>
    private static string? BelowTask(string? refId)
    {
        var slash = refId?.LastIndexOf('\\') ?? -1;
        return slash < 0 ? null : refId![(slash + 1)..];
    }

    internal static string StripExternalSuffix(string value)
    {
        var trimmed = value.Trim();
        return trimmed.EndsWith(":external", StringComparison.OrdinalIgnoreCase)
            ? trimmed[..^9].Trim()
            : trimmed;
    }

    internal static string? ExtractConnectionManagerNameFromRefId(string? refId)
    {
        if (string.IsNullOrWhiteSpace(refId)) return null;
        var normalized = StripExternalSuffix(refId);
        const string marker = "ConnectionManagers[";
        var idx = normalized.LastIndexOf(marker, StringComparison.OrdinalIgnoreCase);
        if (idx < 0) return null;
        var start = idx + marker.Length;
        var end = normalized.IndexOf(']', start);
        if (end <= start) return null;
        return normalized[start..end].Trim();
    }

    internal static bool IsExplicitProjectConnectionRef(DtsxComponentConnection? connRef)
    {
        if (connRef is null) return false;
        if (!string.IsNullOrWhiteSpace(connRef.ConnectionManagerId)
            && connRef.ConnectionManagerId.Trim().EndsWith(":external", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }
        if (!string.IsNullOrWhiteSpace(connRef.ConnectionManagerRefId))
        {
            var trimmed = connRef.ConnectionManagerRefId.Trim();
            if (trimmed.StartsWith("Project.ConnectionManagers[", StringComparison.OrdinalIgnoreCase)
                || trimmed.EndsWith(":external", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    internal static bool MatchesConnectionRef(ConnectionManagerDocument cm, DtsxComponentConnection connRef)
    {
        // SSIS writes a scoped path in both pipeline attributes for a package manager.
        if (connRef.ConnectionManagerId?.Trim() is { } id && id.StartsWith("Package.ConnectionManagers[", StringComparison.OrdinalIgnoreCase))
            return id.Equals(string.IsNullOrWhiteSpace(cm.RefId) ? $"Package.ConnectionManagers[{cm.ObjectName}]" : cm.RefId,
                StringComparison.OrdinalIgnoreCase);
        if (!string.IsNullOrWhiteSpace(connRef.ConnectionManagerId) && !string.IsNullOrWhiteSpace(cm.DtsId))
        {
            // When both explicit DTSIDs are present, treat GUID equality as authoritative — never let
            // a same-named connection in another scope hijack a contradicting DTSID.
            return StripExternalSuffix(cm.DtsId).Equals(
                StripExternalSuffix(connRef.ConnectionManagerId),
                StringComparison.OrdinalIgnoreCase);
        }

        if (!string.IsNullOrWhiteSpace(connRef.ConnectionManagerRefId))
        {
            var normRef = StripExternalSuffix(connRef.ConnectionManagerRefId);
            if (!string.IsNullOrWhiteSpace(cm.RefId)
                && StripExternalSuffix(cm.RefId).Equals(normRef, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }

            var parsedName = ExtractConnectionManagerNameFromRefId(normRef);
            if (!string.IsNullOrWhiteSpace(parsedName))
            {
                return !string.IsNullOrWhiteSpace(cm.ObjectName)
                    && cm.ObjectName.Equals(parsedName, StringComparison.OrdinalIgnoreCase);
            }

            if (!string.IsNullOrWhiteSpace(cm.ObjectName)
                && cm.ObjectName.Equals(normRef, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        return false;
    }

    private (ConnectionManagerDocument Matched, bool IsProjectScoped, string? ProjectDir)? ResolveConnectionManager(
        DtsxPackage package,
        DtsxPipelineComponent component,
        string canonicalRoot,
        SsisStudioRefreshMetadataArgs args)
    {
        var connRef = component.Connections.FirstOrDefault();
        var explicitProjectRef = IsExplicitProjectConnectionRef(connRef);
        string? projectDir = null;
        string? resolvedDtproj = null;
        if (!string.IsNullOrWhiteSpace(args.ProjectPath))
        {
            resolvedDtproj = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.ProjectPath);
            var rawDir = Path.GetDirectoryName(resolvedDtproj);
            if (!string.IsNullOrEmpty(rawDir))
            {
                projectDir = SsisPathGuard.CanonicalizeRoot(rawDir);
            }
        }

        if (!explicitProjectRef && connRef is not null)
        {
            var pkgMatch = package.ConnectionManagers.FirstOrDefault(cm => MatchesConnectionRef(cm, connRef));
            if (pkgMatch is not null)
            {
                return (pkgMatch, false, projectDir);
            }
            // A missing package binding must never fall through to a same-named project connection.
            if (connRef.ConnectionManagerId?.Trim().StartsWith("Package.ConnectionManagers[", StringComparison.OrdinalIgnoreCase) == true)
                return null;
        }

        // Check project .conmgr files (decrypting .dtproj first when EncryptAllWithPassword / encrypted).
        if (resolvedDtproj is not null && projectDir is not null)
        {
            var dtprojDoc = SsisXml.LoadFile(canonicalRoot, resolvedDtproj);
            var dtprojXml = SsisXml.WriteCanonical(dtprojDoc);
            string? projPass = null;
            if (!string.IsNullOrWhiteSpace(args.SolutionSessionId) && !string.IsNullOrWhiteSpace(args.ProjectKey))
            {
                state.TryGetProjectPassword(args.SolutionSessionId, args.ProjectKey, out projPass);
            }
            if (SsisProjectInspector.HasEncryptedXml(dtprojDoc)
                && !string.IsNullOrEmpty(projPass)
                && state.PasswordCrypto is SsisPasswordCryptoProvider provider)
            {
                dtprojXml = provider.DecryptDtprojXml(dtprojXml, projPass.AsSpan());
            }
            var proj = SsisProjectSerializer.Parse(dtprojXml, Path.GetFileNameWithoutExtension(resolvedDtproj));
            foreach (var cmEntry in proj.ConnectionManagers)
            {
                try
                {
                    var cmDoc = SsisConnectionProjectIo.LoadConmgr(state, projectDir, cmEntry.RelativePath, projPass);
                    if (connRef is null || MatchesConnectionRef(cmDoc, connRef))
                    {
                        return (cmDoc, true, projectDir);
                    }
                }
                catch
                {
                    // Continue scanning other connection managers.
                }
            }
        }

        return null;
    }

    private string? ResolveFlatFilePath(
        DtsxPackage package,
        DtsxPipelineComponent component,
        string canonicalRoot,
        string resolvedPkg,
        SsisStudioRefreshMetadataArgs args)
    {
        _ = resolvedPkg;
        var resolved = ResolveConnectionManager(package, component, canonicalRoot, args);
        return resolved?.Matched.ConnectionString?.Trim();
    }

    private (string ConnectionString, string? Password) ResolveSqlConnectionString(
        DtsxPackage package,
        DtsxPipelineComponent component,
        string canonicalRoot,
        string resolvedPkg,
        SsisStudioRefreshMetadataArgs args)
    {
        var resolved = ResolveConnectionManager(package, component, canonicalRoot, args);
        if (resolved is null)
            throw new RequestException("NOT_FOUND", $"Could not resolve a SQL Server connection manager for component '{component.Name}'. Select a SQL Workbench connection or configure a connection manager.");

        var (matched, isProjectScoped, projectDir) = resolved.Value;
        if (!SsisConnectionSecretHelper.IsSqlServerConnection(matched.CreationName, matched.ConnectionString))
            throw new RequestException("UNSUPPORTED_PROVIDER", $"Connection manager '{matched.ObjectName}' ({matched.CreationName}) is not a SQL Server connection.");

        var password = SsisConnectionSecretHelper.ExtractPassword(matched.ConnectionString, matched.RawObjectData);
        if (string.IsNullOrEmpty(password) && !string.IsNullOrWhiteSpace(args.SolutionSessionId) && !string.IsNullOrWhiteSpace(args.ProjectKey))
        {
            var key = !string.IsNullOrWhiteSpace(matched.DtsId) ? matched.DtsId : matched.ObjectName;
            if (isProjectScoped)
            {
                var owner = SsisConnectionSecretHelper.SecretSlotOwnerId("project", key);
                if (state.TryGetSecret(args.SolutionSessionId, args.ProjectKey, "connectionPassword", owner, "Password", out var staged))
                {
                    password = staged;
                }
            }
            else
            {
                var baseDir = projectDir ?? canonicalRoot;
                var pkgRel = Path.GetRelativePath(baseDir, resolvedPkg).Replace('\\', '/');
                var pkgOwner = SsisConnectionSecretHelper.SecretSlotOwnerId("package", key, pkgRel);
                if (state.TryGetSecret(args.SolutionSessionId, args.ProjectKey, "connectionPassword", pkgOwner, "Password", out var staged))
                {
                    password = staged;
                }
                else if (projectDir is not null)
                {
                    var rootRel = Path.GetRelativePath(canonicalRoot, resolvedPkg).Replace('\\', '/');
                    if (!rootRel.Equals(pkgRel, StringComparison.OrdinalIgnoreCase))
                    {
                        var rootOwner = SsisConnectionSecretHelper.SecretSlotOwnerId("package", key, rootRel);
                        if (state.TryGetSecret(args.SolutionSessionId, args.ProjectKey, "connectionPassword", rootOwner, "Password", out var rootStaged))
                        {
                            password = rootStaged;
                        }
                    }
                }
            }
        }

        return (matched.ConnectionString ?? string.Empty, password);
    }

    internal static async Task<List<DescribedSqlColumn>> ExecuteDescribeCommandAsync(
        SqlConnection connection,
        string? database,
        string? tsql,
        string? schema,
        string? table,
        int timeoutSeconds,
        CancellationToken token)
    {
        await using var cmd = connection.CreateCommand();
        cmd.CommandType = CommandType.Text;
        cmd.CommandTimeout = Math.Clamp(timeoutSeconds, SsisDataFlowLimits.MinTimeoutSeconds, SsisDataFlowLimits.MaxTimeoutSeconds);

        var hasDb = !string.IsNullOrWhiteSpace(database);
        if (!string.IsNullOrWhiteSpace(tsql))
        {
            cmd.CommandText = hasDb
                ? SsisMetadataRefreshSql.DescribeDatabaseFirstResultSet
                : SsisMetadataRefreshSql.DescribeFirstResultSet;
            cmd.Parameters.Add(new SqlParameter("@tsql", SqlDbType.NVarChar, -1) { Value = tsql });
        }
        else
        {
            cmd.CommandText = hasDb
                ? SsisMetadataRefreshSql.DescribeDatabaseTableFirstResultSet
                : SsisMetadataRefreshSql.DescribeTableFirstResultSet;
            cmd.Parameters.Add(new SqlParameter("@schema", SqlDbType.NVarChar, 128) { Value = string.IsNullOrWhiteSpace(schema) ? DBNull.Value : schema });
            cmd.Parameters.Add(new SqlParameter("@table", SqlDbType.NVarChar, 128) { Value = table ?? string.Empty });
        }

        if (hasDb)
        {
            cmd.Parameters.Add(new SqlParameter("@db", SqlDbType.NVarChar, 128) { Value = database! });
        }

        var columns = new List<DescribedSqlColumn>();
        await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
        var nameOrd = reader.GetOrdinal("name");
        var typeOrd = reader.GetOrdinal("system_type_name");
        var maxLenOrd = reader.GetOrdinal("max_length");
        var precOrd = reader.GetOrdinal("precision");
        var scaleOrd = reader.GetOrdinal("scale");
        var nullOrd = reader.GetOrdinal("is_nullable");

        while (await reader.ReadAsync(token).ConfigureAwait(false) && columns.Count < SsisDataFlowLimits.MaxColumnsPerComponent)
        {
            var colName = reader.IsDBNull(nameOrd) ? $"Column_{columns.Count + 1}" : reader.GetString(nameOrd);
            var typeName = reader.IsDBNull(typeOrd) ? "nvarchar(255)" : reader.GetString(typeOrd);
            var maxLen = reader.IsDBNull(maxLenOrd) ? (int?)null : Convert.ToInt32(reader.GetValue(maxLenOrd), CultureInfo.InvariantCulture);
            var prec = reader.IsDBNull(precOrd) ? (int?)null : Convert.ToInt32(reader.GetValue(precOrd), CultureInfo.InvariantCulture);
            var scale = reader.IsDBNull(scaleOrd) ? (int?)null : Convert.ToInt32(reader.GetValue(scaleOrd), CultureInfo.InvariantCulture);
            var isNullable = !reader.IsDBNull(nullOrd) && Convert.ToBoolean(reader.GetValue(nullOrd), CultureInfo.InvariantCulture);
            columns.Add(new DescribedSqlColumn(colName, typeName, maxLen, prec, scale, isNullable));
        }

        return columns;
    }

    private static async Task<List<DescribedSqlColumn>> DefaultDescribeSqlAsync(
        string sqlClientConnectionString,
        string? database,
        string? tsql,
        string? schema,
        string? table,
        int timeoutSeconds,
        CancellationToken token)
    {
        await using var conn = new SqlConnection(sqlClientConnectionString);
        await conn.OpenAsync(token).ConfigureAwait(false);
        return await ExecuteDescribeCommandAsync(conn, database, tsql, schema, table, timeoutSeconds, token).ConfigureAwait(false);
    }

    internal static DataFlowColumnEdit MapSqlColumnToSsis(DescribedSqlColumn col)
    {
        var raw = (col.SystemTypeName ?? "nvarchar").Trim().ToLowerInvariant();
        var parenIdx = raw.IndexOf('(');
        var baseType = parenIdx >= 0 ? raw[..parenIdx].Trim() : raw;

        return baseType switch
        {
            "bit" => new DataFlowColumnEdit(string.Empty, col.Name, "bool", null, null, null, null),
            "tinyint" => new DataFlowColumnEdit(string.Empty, col.Name, "ui1", null, null, null, null),
            "smallint" => new DataFlowColumnEdit(string.Empty, col.Name, "i2", null, null, null, null),
            "int" => new DataFlowColumnEdit(string.Empty, col.Name, "i4", null, null, null, null),
            "bigint" => new DataFlowColumnEdit(string.Empty, col.Name, "i8", null, null, null, null),
            "real" => new DataFlowColumnEdit(string.Empty, col.Name, "r4", null, null, null, null),
            "float" => new DataFlowColumnEdit(string.Empty, col.Name, "r8", null, null, null, null),
            "money" or "smallmoney" => new DataFlowColumnEdit(string.Empty, col.Name, "cy", null, null, null, null),
            "decimal" or "numeric" => new DataFlowColumnEdit(string.Empty, col.Name, "numeric", null, col.Precision ?? 18, col.Scale ?? 0, null),
            "uniqueidentifier" => new DataFlowColumnEdit(string.Empty, col.Name, "guid", null, null, null, null),
            "date" => new DataFlowColumnEdit(string.Empty, col.Name, "dbDate", null, null, null, null),
            "time" => new DataFlowColumnEdit(string.Empty, col.Name, "dbTime2", null, null, col.Scale ?? 7, null),
            "datetime" or "smalldatetime" => new DataFlowColumnEdit(string.Empty, col.Name, "dbTimeStamp", null, null, null, null),
            "datetime2" => new DataFlowColumnEdit(string.Empty, col.Name, "dbTimeStamp2", null, null, col.Scale ?? 7, null),
            "datetimeoffset" => new DataFlowColumnEdit(string.Empty, col.Name, "dbTimeStampOffset", null, null, col.Scale ?? 7, null),
            "varchar" or "char" => col.MaxLength is -1 or null
                ? new DataFlowColumnEdit(string.Empty, col.Name, "text", null, null, null, 1252)
                : new DataFlowColumnEdit(string.Empty, col.Name, "str", col.MaxLength.Value, null, null, 1252),
            "nvarchar" or "nchar" => col.MaxLength is -1 or null
                ? new DataFlowColumnEdit(string.Empty, col.Name, "nText", null, null, null, null)
                : new DataFlowColumnEdit(string.Empty, col.Name, "wstr", Math.Max(1, col.MaxLength.Value / 2), null, null, null),
            "text" => new DataFlowColumnEdit(string.Empty, col.Name, "text", null, null, null, 1252),
            "ntext" or "xml" => new DataFlowColumnEdit(string.Empty, col.Name, "nText", null, null, null, null),
            "binary" or "varbinary" or "rowversion" or "timestamp" => col.MaxLength is -1 or null
                ? new DataFlowColumnEdit(string.Empty, col.Name, "image", null, null, null, null)
                : new DataFlowColumnEdit(string.Empty, col.Name, "bytes", col.MaxLength.Value, null, null, null),
            "image" => new DataFlowColumnEdit(string.Empty, col.Name, "image", null, null, null, null),
            _ => new DataFlowColumnEdit(string.Empty, col.Name, "wstr", 255, null, null, null),
        };
    }
}

internal sealed class RefreshMetadataHandler(SsisMetadataRefreshService service) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.refreshMetadata";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        var args = SsisStudioLimits.Deserialize<SsisStudioRefreshMetadataArgs>(parameters, json);
        return await service.RefreshMetadataAsync(args, token).ConfigureAwait(false);
    }
}

internal static class SchemaPropagationDtoMapper
{
    public static SsisStudioSchemaPropagationPlanDto ToPlanDto(SchemaPropagationPlan plan) => new(
        RefreshedComponentId: plan.RefreshedComponentId,
        RefreshedComponentName: plan.RefreshedComponentName,
        Changes: plan.Changes.Select(c => new SsisStudioSchemaPropagationChangeDto(
            ChangeId: c.ChangeId,
            HopOrder: c.HopOrder,
            ComponentId: c.ComponentId,
            ComponentName: c.ComponentName,
            ComponentKind: c.ComponentKind,
            ComponentRole: c.ComponentRole.ToString(),
            ChangeKind: c.ChangeKind,
            Severity: c.Severity.ToString().ToLowerInvariant(),
            DefaultSelected: c.DefaultSelected,
            CanApply: c.CanApply,
            LineageId: c.LineageId,
            ColumnName: c.ColumnName,
            TargetCollection: c.TargetCollection,
            TargetEndpointId: c.TargetEndpointId,
            TargetEndpointName: c.TargetEndpointName,
            TargetColumnId: c.TargetColumnId,
            BeforeName: c.BeforeName,
            AfterName: c.AfterName,
            BeforeType: c.BeforeType,
            AfterType: c.AfterType,
            Summary: c.Summary,
            Detail: c.Detail)).ToList(),
        SafeCount: plan.SafeCount,
        WarningCount: plan.WarningCount,
        BreakingCount: plan.BreakingCount,
        TotalCount: plan.TotalCount,
        HasCycles: plan.HasCycles,
        CycleComponentIds: plan.CycleComponentIds.ToList(),
        Warnings: plan.Warnings.ToList());

    public static List<SchemaColumnSnapshot>? MapPreviousColumns(List<SsisStudioSchemaColumnSnapshotDto>? previous)
    {
        if (previous is null) return null;
        if (previous.Count > SsisDataFlowLimits.MaxColumnsPerComponent)
            throw new RequestException("INVALID_PARAMS", "Previous output columns exceed maximum allowed count.");
        var list = new List<SchemaColumnSnapshot>(previous.Count);
        foreach (var col in previous)
        {
            SsisStudioLimits.RequireBounded(col.LineageId, "previousColumn.lineageId", SsisDataFlowLimits.MaxRefIdChars);
            SsisStudioLimits.RequireBounded(col.Name, "previousColumn.name", SsisDataFlowLimits.MaxNameChars);
            if (col.DataType is not null)
                SsisStudioLimits.RequireBounded(col.DataType, "previousColumn.dataType", SsisDataFlowLimits.MaxNameChars, allowEmpty: true);
            list.Add(new SchemaColumnSnapshot(col.LineageId, col.Name, col.DataType, col.Length, col.Precision, col.Scale, col.CodePage));
        }
        return list;
    }

    public static (DtsxPackage Package, DtsxExecutable Task, VariaLayoutSidecar Sidecar) LoadMergedInMemoryPipeline(
        SsisStudioWorkspaceState state,
        string rootPath,
        string packagePath,
        string taskId,
        string? solutionSessionId,
        string? projectKey,
        List<SsisStudioDataFlowComponentEditDto>? components,
        List<SsisStudioDataFlowPathEditDto>? paths)
    {
        SsisStudioLimits.RequireBounded(rootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(packagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(taskId, "taskId", SsisDataFlowLimits.MaxRefIdChars);
        if (solutionSessionId is not null)
            SsisStudioLimits.RequireBounded(solutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars);
        if (projectKey is not null)
            SsisStudioLimits.RequireBounded(projectKey, "projectKey", SsisStudioLimits.MaxNameChars);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(rootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, packagePath);
        if (!resolvedPkg.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
            throw new RequestException("INVALID_PARAMS", "Package path must end with .dtsx.");

        // Read-only in-memory load (NEVER writes to disk).
        var (package, _) = PackageGraphMapper.LoadPackageForEditing(state, canonicalRoot, resolvedPkg, solutionSessionId, projectKey);
        var task = DataFlowPipelineEditor.FindDataFlowTask(package, taskId)
            ?? throw new RequestException("NOT_FOUND", $"Data Flow task '{taskId}' was not found in package '{package.ObjectName}'.");
        task.DataFlow ??= new DtsxDataFlowPipeline { Version = "1" };

        // Reject partial in-memory edits (components without paths or paths without components).
        if ((components is null) != (paths is null))
            throw new RequestException("INVALID_PARAMS", "components and paths must either both be provided or both be omitted.");

        // Merge any unsaved renderer Data Flow edits strictly in memory so schema propagation preserves them.
        if (components is not null && paths is not null)
        {
            var compEdits = SaveDataFlowHandler.MapComponentEdits(components);
            var pathEdits = SaveDataFlowHandler.MapPathEdits(paths);
            DataFlowPipelineEditor.MergePipelineEdits(task, compEdits, pathEdits);
        }

        var sidecar = VariaLayoutSerializer.LoadOrSeedFile(canonicalRoot, resolvedPkg, package, persistIfSeeded: false);
        return (package, task, sidecar);
    }
}

/// <summary>
/// Pure in-memory downstream schema propagation planner (PR 7A). Merges unsaved Data Flow edits
/// over the package DOM without writing to disk.
/// </summary>
internal sealed class PlanSchemaPropagationHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.planSchemaPropagation";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioPlanSchemaPropagationArgs>(parameters, json);
        if (args.RefreshedComponentId is not null)
            SsisStudioLimits.RequireBounded(args.RefreshedComponentId, "refreshedComponentId", SsisDataFlowLimits.MaxRefIdChars, allowEmpty: true);

        var prevCols = SchemaPropagationDtoMapper.MapPreviousColumns(args.PreviousOutputColumns);
        var (package, task, sidecar) = SchemaPropagationDtoMapper.LoadMergedInMemoryPipeline(
            state,
            args.RootPath,
            args.PackagePath,
            args.TaskId,
            args.SolutionSessionId,
            args.ProjectKey,
            args.Components,
            args.Paths);

        var plan = DataFlowSchemaPropagator.Plan(task.DataFlow!, args.RefreshedComponentId, prevCols);
        var lineage = DataFlowLineageEngine.Analyze(task.DataFlow!);
        var dataFlowDto = DataFlowDtoMapper.BuildLoadResult(package, task, sidecar, lineage);

        return Task.FromResult<object>(new SsisStudioPlanSchemaPropagationResult(
            Plan: SchemaPropagationDtoMapper.ToPlanDto(plan),
            DataFlow: dataFlowDto));
    }
}

/// <summary>
/// Pure in-memory downstream schema propagation applier (PR 7A). Applies only user-selected,
/// applicable changes to the merged in-memory pipeline and returns the updated Data Flow DTO
/// WITHOUT writing to disk so the renderer pushes a single atomic <c>DataFlowHistory</c> snapshot.
/// </summary>
internal sealed class ApplySchemaPropagationHandler(SsisStudioWorkspaceState state) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.applySchemaPropagation";

    public Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var args = SsisStudioLimits.Deserialize<SsisStudioApplySchemaPropagationArgs>(parameters, json);
        if (args.RefreshedComponentId is not null)
            SsisStudioLimits.RequireBounded(args.RefreshedComponentId, "refreshedComponentId", SsisDataFlowLimits.MaxRefIdChars, allowEmpty: true);
        if (args.SelectedChangeIds is null || args.SelectedChangeIds.Count > SsisDataFlowLimits.MaxPropagationChanges)
            throw new RequestException("INVALID_PARAMS", $"selectedChangeIds must contain at most {SsisDataFlowLimits.MaxPropagationChanges} entries.");
        foreach (var id in args.SelectedChangeIds)
        {
            SsisStudioLimits.RequireBounded(id, "selectedChangeId", SsisDataFlowLimits.MaxPropagationChangeIdChars);
        }

        var prevCols = SchemaPropagationDtoMapper.MapPreviousColumns(args.PreviousOutputColumns);
        var (package, task, sidecar) = SchemaPropagationDtoMapper.LoadMergedInMemoryPipeline(
            state,
            args.RootPath,
            args.PackagePath,
            args.TaskId,
            args.SolutionSessionId,
            args.ProjectKey,
            args.Components,
            args.Paths);

        var plan = DataFlowSchemaPropagator.Plan(task.DataFlow!, args.RefreshedComponentId, prevCols);
        var applied = DataFlowSchemaPropagator.Apply(task.DataFlow!, plan, args.SelectedChangeIds);
        var remaining = DataFlowSchemaPropagator.Plan(task.DataFlow!, args.RefreshedComponentId, prevCols);
        var lineage = DataFlowLineageEngine.Analyze(task.DataFlow!);
        var dataFlowDto = DataFlowDtoMapper.BuildLoadResult(package, task, sidecar, lineage);

        return Task.FromResult<object>(new SsisStudioApplySchemaPropagationResult(
            AppliedCount: applied.AppliedCount,
            SkippedCount: applied.SkippedCount,
            AppliedChangeIds: applied.AppliedChangeIds.ToList(),
            Warnings: applied.Warnings.ToList(),
            SavedToDisk: false,
            RemainingPlan: SchemaPropagationDtoMapper.ToPlanDto(remaining),
            DataFlow: dataFlowDto));
    }
}
