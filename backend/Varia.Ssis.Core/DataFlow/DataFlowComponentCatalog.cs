using System.Globalization;
using System.Text;
using System.Xml.Linq;

namespace Varia.Ssis.Core.DataFlow;

public enum DataFlowComponentRole
{
    Source,
    Transform,
    Destination,
}

public static class DataFlowComponentCatalog
{
    /// <summary>
    /// Canonical set of SSIS Data Flow property names that carry direct column lineage/column ID references
    /// across Data Conversion, Aggregate, Merge Join, Sort, Copy Column, Unpivot, and Lookup transforms.
    /// </summary>
    public static readonly IReadOnlySet<string> LineageBearingPropertyNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "SourceInputColumnLineageID",
        "InputColumnLineageID",
        "OutputColumnLineageID",
        "AggregationColumnId",
        "SortColumnId",
        "CopyColumnId",
        "DestinationColumn",
        "InputColumnID",
        "SourceColumn",
        "CopyFromReferenceColumn",
        "JoinToReferenceColumn",
    };

    /// <summary>
    /// Priority-ordered output-column property names that link a derived/transformed output column
    /// back to its upstream input column lineage ID.
    /// </summary>
    public static readonly string[] SourceLineagePropertyPriority =
    [
        "SourceInputColumnLineageID",
        "InputColumnLineageID",
        "AggregationColumnId",
        "SortColumnId",
        "CopyColumnId",
        "InputColumnID",
        "SourceColumn",
    ];

    // COUNT(*) has no source column. Native SSIS writes #{0:invalid} where earlier files used 0.
    internal static bool IsCountAllPlaceholder(string kind, DtsxPipelineColumn column, string? source) =>
        kind == "Aggregate" && source?.Trim() is "0" or "#{0:invalid}"
        && GetElementPropertyValue(column.UnknownElements, "AggregationType")?.Trim() == "2";

    public static string? GetFirstSourceLineagePropertyValue(IReadOnlyList<XElement> unknownElements)
    {
        foreach (var propName in SourceLineagePropertyPriority)
        {
            var value = GetElementPropertyValue(unknownElements, propName);
            if (!string.IsNullOrWhiteSpace(value))
            {
                return value;
            }
        }
        return null;
    }

    /// <summary>
    /// Extracts <c>#{...}</c> and <c>#123</c> lineage references from an SSIS expression while skipping
    /// double-quoted SSIS string literals (<c>"..."</c> with <c>\"</c> / <c>\\</c> escapes).
    /// </summary>
    public static List<string> ExtractExpressionLineageIds(string? expression)
    {
        var results = new List<string>();
        if (string.IsNullOrEmpty(expression) || !expression.Contains('#', StringComparison.Ordinal))
        {
            return results;
        }

        var i = 0;
        while (i < expression.Length)
        {
            var ch = expression[i];
            if (ch == '"')
            {
                i = SkipSsisStringLiteral(expression, i);
                continue;
            }

            if (ch == '#')
            {
                if (i + 1 < expression.Length && expression[i + 1] == '{')
                {
                    var close = expression.IndexOf('}', i + 2);
                    if (close > i + 2)
                    {
                        var token = expression[(i + 2)..close].Trim();
                        if (!string.IsNullOrEmpty(token))
                        {
                            results.Add(token);
                        }
                        i = close + 1;
                        continue;
                    }
                }
                else if (i + 1 < expression.Length && char.IsAsciiDigit(expression[i + 1]))
                {
                    var digitStart = i + 1;
                    var j = digitStart;
                    while (j < expression.Length && char.IsAsciiDigit(expression[j]))
                    {
                        j++;
                    }
                    if (j == expression.Length || !IsWordChar(expression[j]))
                    {
                        results.Add(expression[digitStart..j]);
                        i = j;
                        continue;
                    }
                }
            }

            i++;
        }

        return results;
    }

    /// <summary>
    /// Remaps <c>#{...}</c> and <c>#123</c> lineage references in an SSIS expression in a single pass
    /// while skipping double-quoted SSIS string literals (<c>"..."</c> with <c>\"</c> / <c>\\</c> escapes).
    /// </summary>
    public static string RemapExpressionLineageIds(string expression, IReadOnlyDictionary<string, string> lineageIdMap)
    {
        if (string.IsNullOrEmpty(expression) || lineageIdMap.Count == 0 || !expression.Contains('#', StringComparison.Ordinal))
        {
            return expression;
        }

        StringBuilder? sb = null;
        var lastCopied = 0;
        var i = 0;

        while (i < expression.Length)
        {
            var ch = expression[i];
            if (ch == '"')
            {
                i = SkipSsisStringLiteral(expression, i);
                continue;
            }

            if (ch == '#')
            {
                if (i + 1 < expression.Length && expression[i + 1] == '{')
                {
                    var close = expression.IndexOf('}', i + 2);
                    if (close > i + 2)
                    {
                        var token = expression[(i + 2)..close];
                        if (lineageIdMap.TryGetValue(token, out var replacement))
                        {
                            sb ??= new StringBuilder(expression.Length + 32);
                            sb.Append(expression, lastCopied, i - lastCopied);
                            sb.Append("#{").Append(replacement).Append('}');
                            lastCopied = close + 1;
                        }
                        i = close + 1;
                        continue;
                    }
                }
                else if (i + 1 < expression.Length && char.IsAsciiDigit(expression[i + 1]))
                {
                    var digitStart = i + 1;
                    var j = digitStart;
                    while (j < expression.Length && char.IsAsciiDigit(expression[j]))
                    {
                        j++;
                    }
                    if (j == expression.Length || !IsWordChar(expression[j]))
                    {
                        var numeric = expression[digitStart..j];
                        if (lineageIdMap.TryGetValue(numeric, out var replacement))
                        {
                            sb ??= new StringBuilder(expression.Length + 32);
                            sb.Append(expression, lastCopied, i - lastCopied);
                            if (int.TryParse(replacement, NumberStyles.Integer, CultureInfo.InvariantCulture, out _))
                            {
                                sb.Append('#').Append(replacement);
                            }
                            else
                            {
                                sb.Append("#{").Append(replacement).Append('}');
                            }
                            lastCopied = j;
                        }
                        i = j;
                        continue;
                    }
                }
            }

            i++;
        }

        if (sb is null)
        {
            return expression;
        }

        sb.Append(expression, lastCopied, expression.Length - lastCopied);
        return sb.ToString();
    }

    /// <summary>
    /// Extracts bracketed <c>[ColumnName]</c> column references from an SSIS friendly expression while skipping
    /// double-quoted SSIS string literals (<c>"..."</c> with <c>\"</c> / <c>\\</c> escapes) and <c>@[...]</c> variables.
    /// </summary>
    public static List<string> ExtractFriendlyExpressionColumnNames(string? expression)
    {
        var results = new List<string>();
        if (string.IsNullOrEmpty(expression) || !expression.Contains('[', StringComparison.Ordinal))
        {
            return results;
        }

        var i = 0;
        while (i < expression.Length)
        {
            var ch = expression[i];
            if (ch == '"')
            {
                i = SkipSsisStringLiteral(expression, i);
                continue;
            }

            if (ch == '[')
            {
                var isVariable = i > 0 && expression[i - 1] == '@';
                var close = expression.IndexOf(']', i + 1);
                if (close > i + 1)
                {
                    if (!isVariable)
                    {
                        var colRef = expression[(i + 1)..close].Trim();
                        if (!string.IsNullOrEmpty(colRef) && !colRef.Contains("::", StringComparison.Ordinal))
                        {
                            results.Add(colRef);
                        }
                    }
                    i = close + 1;
                    continue;
                }
            }

            i++;
        }

        return results;
    }

    /// <summary>
    /// Resolves effective column data type and facets, falling back to DTSX2 <c>cachedDataType</c>/<c>cached*</c>
    /// attributes in <see cref="DtsxPipelineColumn.UnknownAttributes"/> when <see cref="DtsxPipelineColumn.DataType"/>
    /// is unset (without resurrecting stale cached facets after an explicit type change).
    /// </summary>
    public static (string? DataType, int? Length, int? Precision, int? Scale, int? CodePage) ResolveColumnTypeFacets(DtsxPipelineColumn col)
    {
        if (!string.IsNullOrWhiteSpace(col.DataType))
        {
            return (col.DataType, col.Length, col.Precision, col.Scale, col.CodePage);
        }

        string? cachedDt = null;
        int? cachedLen = null;
        int? cachedPrec = null;
        int? cachedScale = null;
        int? cachedCp = null;
        foreach (var (k, v) in col.UnknownAttributes)
        {
            var local = k.LocalName;
            if (local.Equals("cachedDataType", StringComparison.OrdinalIgnoreCase)) cachedDt = v;
            else if (local.Equals("cachedLength", StringComparison.OrdinalIgnoreCase) && int.TryParse(v, NumberStyles.Integer, CultureInfo.InvariantCulture, out var l)) cachedLen = l;
            else if (local.Equals("cachedPrecision", StringComparison.OrdinalIgnoreCase) && int.TryParse(v, NumberStyles.Integer, CultureInfo.InvariantCulture, out var p)) cachedPrec = p;
            else if (local.Equals("cachedScale", StringComparison.OrdinalIgnoreCase) && int.TryParse(v, NumberStyles.Integer, CultureInfo.InvariantCulture, out var s)) cachedScale = s;
            else if (local.Equals("cachedCodePage", StringComparison.OrdinalIgnoreCase) && int.TryParse(v, NumberStyles.Integer, CultureInfo.InvariantCulture, out var cp)) cachedCp = cp;
        }

        return (
            string.IsNullOrWhiteSpace(cachedDt) ? null : cachedDt,
            col.Length ?? cachedLen,
            col.Precision ?? cachedPrec,
            col.Scale ?? cachedScale,
            col.CodePage ?? cachedCp);
    }

    private static int SkipSsisStringLiteral(string text, int openQuoteIndex)
    {
        var i = openQuoteIndex + 1;
        while (i < text.Length)
        {
            var ch = text[i];
            if (ch == '\\' && i + 1 < text.Length)
            {
                i += 2;
                continue;
            }
            if (ch == '"')
            {
                return i + 1;
            }
            i++;
        }
        return text.Length;
    }

    private static bool IsWordChar(char ch) => char.IsLetterOrDigit(ch) || ch == '_';

    private static readonly Dictionary<string, (string Kind, DataFlowComponentRole Role, string DisplayLabel)> KnownClassIds =
        new(StringComparer.OrdinalIgnoreCase)
        {
            // Sources (ProgIDs & legacy CLSIDs)
            ["Microsoft.OLEDBSource"] = ("OleDbSource", DataFlowComponentRole.Source, "OLE DB Source"),
            ["{165A526D-D5DE-47FF-96A6-F8274C19826B}"] = ("OleDbSource", DataFlowComponentRole.Source, "OLE DB Source"),
            ["DTSAdapter.OLEDBSource.2"] = ("OleDbSource", DataFlowComponentRole.Source, "OLE DB Source"),
            ["Microsoft.FlatFileSource"] = ("FlatFileSource", DataFlowComponentRole.Source, "Flat File Source"),
            ["{D23FD76B-F51D-420F-BBCB-19CBF6AC1AB4}"] = ("FlatFileSource", DataFlowComponentRole.Source, "Flat File Source"),
            ["Microsoft.ExcelSource"] = ("ExcelSource", DataFlowComponentRole.Source, "Excel Source"),
            ["{8C084929-27D1-479F-9641-ABB7CDADF1AC}"] = ("ExcelSource", DataFlowComponentRole.Source, "Excel Source"),
            ["Microsoft.ADONETSource"] = ("AdoNetSource", DataFlowComponentRole.Source, "ADO.NET Source"),
            ["Microsoft.XmlSource"] = ("XmlSource", DataFlowComponentRole.Source, "XML Source"),
            ["Microsoft.ODataSource"] = ("ODataSource", DataFlowComponentRole.Source, "OData Source"),

            // Transforms (ProgIDs & legacy CLSIDs)
            ["Microsoft.DerivedColumn"] = ("DerivedColumn", DataFlowComponentRole.Transform, "Derived Column"),
            ["{49928E82-9C4E-49F0-AABE-3812B82707EC}"] = ("DerivedColumn", DataFlowComponentRole.Transform, "Derived Column"),
            ["Microsoft.Lookup"] = ("Lookup", DataFlowComponentRole.Transform, "Lookup"),
            ["{671046B0-AA63-4C9F-90E4-C06E0B710CE3}"] = ("Lookup", DataFlowComponentRole.Transform, "Lookup"),
            ["Microsoft.ConditionalSplit"] = ("ConditionalSplit", DataFlowComponentRole.Transform, "Conditional Split"),
            ["{7F88F654-4E20-4D14-84F4-AF9C925D3087}"] = ("ConditionalSplit", DataFlowComponentRole.Transform, "Conditional Split"),
            ["Microsoft.Aggregate"] = ("Aggregate", DataFlowComponentRole.Transform, "Aggregate"),
            ["{5B201335-B360-485C-BB93-75C34E09B3D3}"] = ("Aggregate", DataFlowComponentRole.Transform, "Aggregate"),
            ["Microsoft.MergeJoin"] = ("MergeJoin", DataFlowComponentRole.Transform, "Merge Join"),
            ["{14D43A4F-D7BD-489D-829E-6DE35750CFE4}"] = ("MergeJoin", DataFlowComponentRole.Transform, "Merge Join"),
            ["Microsoft.Merge"] = ("MergeJoin", DataFlowComponentRole.Transform, "Merge"),
            ["Microsoft.Sort"] = ("Sort", DataFlowComponentRole.Transform, "Sort"),
            ["{5B1A3FF5-D366-4D75-AD1F-F19A36FCBEDB}"] = ("Sort", DataFlowComponentRole.Transform, "Sort"),
            ["Microsoft.UnionAll"] = ("UnionAll", DataFlowComponentRole.Transform, "Union All"),
            ["{B594E9A8-4351-4939-893B-0E5B976C5E22}"] = ("UnionAll", DataFlowComponentRole.Transform, "Union All"),
            ["Microsoft.DataConvert"] = ("DataConversion", DataFlowComponentRole.Transform, "Data Conversion"),
            ["{62B1106C-7DB8-4EC8-ADD6-4C664DFFC54A}"] = ("DataConversion", DataFlowComponentRole.Transform, "Data Conversion"),
            ["Microsoft.Multicast"] = ("Multicast", DataFlowComponentRole.Transform, "Multicast"),
            ["{EC139FBC-694E-490B-8EA7-35690FB0F445}"] = ("Multicast", DataFlowComponentRole.Transform, "Multicast"),
            ["Microsoft.RowCount"] = ("RowCount", DataFlowComponentRole.Transform, "Row Count"),
            ["{E2697D8C-70DA-42B2-8208-A19CE3A9FE41}"] = ("RowCount", DataFlowComponentRole.Transform, "Row Count"),
            ["DTSTransform.RowCount"] = ("RowCount", DataFlowComponentRole.Transform, "Row Count"),
            ["Microsoft.CopyMap"] = ("CopyColumn", DataFlowComponentRole.Transform, "Copy Column"),
            ["DTSTransform.CopyMap"] = ("CopyColumn", DataFlowComponentRole.Transform, "Copy Column"),
            ["Microsoft.ScriptComponent"] = ("ScriptComponent", DataFlowComponentRole.Transform, "Script Component"),
            ["Microsoft.SCD"] = ("SlowlyChangingDimension", DataFlowComponentRole.Transform, "Slowly Changing Dimension"),

            // Destinations (ProgIDs & legacy CLSIDs)
            ["Microsoft.OLEDBDestination"] = ("OleDbDestination", DataFlowComponentRole.Destination, "OLE DB Destination"),
            ["{4ADA7EAA-136C-4215-8098-D7A7C27FC0D1}"] = ("OleDbDestination", DataFlowComponentRole.Destination, "OLE DB Destination"),
            ["DTSAdapter.OLEDBDestination.2"] = ("OleDbDestination", DataFlowComponentRole.Destination, "OLE DB Destination"),
            ["Microsoft.FlatFileDestination"] = ("FlatFileDestination", DataFlowComponentRole.Destination, "Flat File Destination"),
            ["{8DA75FED-1B7C-407D-B2AD-2B24209CCCA4}"] = ("FlatFileDestination", DataFlowComponentRole.Destination, "Flat File Destination"),
            ["Microsoft.ExcelDestination"] = ("ExcelDestination", DataFlowComponentRole.Destination, "Excel Destination"),
            ["{1F5D5712-2FBA-4CB9-A95A-86C1F336E1DA}"] = ("ExcelDestination", DataFlowComponentRole.Destination, "Excel Destination"),
            ["Microsoft.ADONETDestination"] = ("AdoNetDestination", DataFlowComponentRole.Destination, "ADO.NET Destination"),
            ["Microsoft.SQLServerDestination"] = ("SqlServerDestination", DataFlowComponentRole.Destination, "SQL Server Destination"),
            ["Microsoft.RecordsetDestination"] = ("RecordsetDestination", DataFlowComponentRole.Destination, "Recordset Destination"),
        };

    public static (string Kind, DataFlowComponentRole Role, string DisplayLabel) Classify(DtsxPipelineComponent component)
    {
        ArgumentNullException.ThrowIfNull(component);

        var classId = (component.ComponentClassId ?? string.Empty).Trim();

        // ManagedComponentHost wraps Script Component, ADO.NET Source/Destination, XML Source, Azure Feature Pack, and 3rd-party managed components.
        var userType = GetPropertyValue(component, "UserComponentTypeName") ?? string.Empty;
        if (classId.Equals("Microsoft.ManagedComponentHost", StringComparison.OrdinalIgnoreCase)
            || classId.Equals("{874F7595-FB5F-40FF-96AF-FBFF8250E3EF}", StringComparison.OrdinalIgnoreCase)
            || classId.Equals("{27BDEB67-60BE-4360-AC7F-AAED6FFE4CB1}", StringComparison.OrdinalIgnoreCase)
            || !string.IsNullOrWhiteSpace(userType))
        {
            if (userType.Contains("ScriptComponentHost", StringComparison.OrdinalIgnoreCase))
            {
                var role = InferScriptRole(component);
                return ("ScriptComponent", role, "Script Component");
            }
            if (userType.Contains("DataReaderSourceAdapter", StringComparison.OrdinalIgnoreCase)
                || userType.Contains("AdoNetSource", StringComparison.OrdinalIgnoreCase))
            {
                return ("AdoNetSource", DataFlowComponentRole.Source, "ADO.NET Source");
            }
            if (userType.Contains("ADONETDestination", StringComparison.OrdinalIgnoreCase)
                || userType.Contains("AdoNetDestination", StringComparison.OrdinalIgnoreCase))
            {
                return ("AdoNetDestination", DataFlowComponentRole.Destination, "ADO.NET Destination");
            }
            if (userType.Contains("XmlSourceAdapter", StringComparison.OrdinalIgnoreCase))
            {
                return ("XmlSource", DataFlowComponentRole.Source, "XML Source");
            }
            if (userType.Contains("ODataSource", StringComparison.OrdinalIgnoreCase))
            {
                return ("ODataSource", DataFlowComponentRole.Source, "OData Source");
            }
            if (userType.Contains("ExtensibleFileSource", StringComparison.OrdinalIgnoreCase))
            {
                return ("CustomSource", DataFlowComponentRole.Source, "Flexible File Source");
            }
            if (userType.Contains("ExtensibleFileDest", StringComparison.OrdinalIgnoreCase))
            {
                return ("CustomDestination", DataFlowComponentRole.Destination, "Flexible File Destination");
            }
            if (userType.Contains("AzBlobSrc", StringComparison.OrdinalIgnoreCase))
            {
                return ("CustomSource", DataFlowComponentRole.Source, "Azure Blob Source");
            }
            if (userType.Contains("AzBlobDest", StringComparison.OrdinalIgnoreCase))
            {
                return ("CustomDestination", DataFlowComponentRole.Destination, "Azure Blob Destination");
            }
            if (!string.IsNullOrWhiteSpace(userType))
            {
                var utLower = userType.ToLowerInvariant();
                if (utLower.Contains("source", StringComparison.Ordinal) || utLower.Contains("src,", StringComparison.Ordinal))
                    return ("CustomSource", DataFlowComponentRole.Source, DeriveFriendlyTypeLabel(userType, "Source"));
                if (utLower.Contains("destination", StringComparison.Ordinal) || utLower.Contains("dest", StringComparison.Ordinal))
                    return ("CustomDestination", DataFlowComponentRole.Destination, DeriveFriendlyTypeLabel(userType, "Destination"));
            }
        }

        // A component added from the installed ones has its COM class with a version, such as DTSTransform.RowCount.9.
        if (KnownClassIds.TryGetValue(classId, out var known) || KnownClassIds.TryGetValue(WithoutVersion(classId), out known))
        {
            if (known.Kind == "ScriptComponent")
            {
                return ("ScriptComponent", InferScriptRole(component), known.DisplayLabel);
            }
            return known;
        }

        var lower = classId.ToLowerInvariant();
        if (lower.Contains("source", StringComparison.Ordinal)) return ("CustomSource", DataFlowComponentRole.Source, "Source");
        if (lower.Contains("destination", StringComparison.Ordinal) || lower.Contains("dest", StringComparison.Ordinal))
            return ("CustomDestination", DataFlowComponentRole.Destination, "Destination");
        if (lower.Contains("script", StringComparison.Ordinal)) return ("ScriptComponent", InferScriptRole(component), "Script Component");

        // Fallback to structural topology (no inputs -> Source; no non-error outputs -> Destination; else Transform).
        var hasInputs = component.Inputs.Count > 0;
        var hasNonErrorOutputs = component.Outputs.Any(o => !o.IsErrorOut);
        if (!hasInputs && hasNonErrorOutputs) return ("CustomSource", DataFlowComponentRole.Source, "Source");
        if (hasInputs && !hasNonErrorOutputs) return ("CustomDestination", DataFlowComponentRole.Destination, "Destination");
        return ("Other", DataFlowComponentRole.Transform, "Transform");
    }

    private static string WithoutVersion(string classId)
    {
        var dot = classId.LastIndexOf('.');
        return dot > 0 && int.TryParse(classId.AsSpan(dot + 1), NumberStyles.None, CultureInfo.InvariantCulture, out _) ? classId[..dot] : classId;
    }

    private static string DeriveFriendlyTypeLabel(string assemblyQualifiedTypeName, string fallback)
    {
        var typePart = assemblyQualifiedTypeName.Split(',')[0].Trim();
        var dot = typePart.LastIndexOf('.');
        var shortName = dot >= 0 && dot < typePart.Length - 1 ? typePart[(dot + 1)..] : typePart;
        return string.IsNullOrWhiteSpace(shortName) ? fallback : shortName;
    }

    private static DataFlowComponentRole InferScriptRole(DtsxPipelineComponent component)
    {
        if (component.Inputs.Count == 0 && component.Outputs.Any(o => !o.IsErrorOut))
            return DataFlowComponentRole.Source;
        if (component.Inputs.Count > 0 && !component.Outputs.Any(o => !o.IsErrorOut))
            return DataFlowComponentRole.Destination;
        return DataFlowComponentRole.Transform;
    }

    public static string? GetPropertyValue(DtsxPipelineComponent component, string propertyName)
    {
        foreach (var prop in component.Properties)
        {
            if (prop.Name.Equals(propertyName, StringComparison.OrdinalIgnoreCase))
            {
                return prop.Value ?? prop.RawElement?.Value;
            }
        }
        return null;
    }

    public static string? GetElementPropertyValue(IReadOnlyList<XElement> unknownElements, string propertyName)
    {
        foreach (var el in unknownElements)
        {
            if (el.Name.LocalName.Equals("properties", StringComparison.OrdinalIgnoreCase))
            {
                foreach (var prop in el.Elements())
                {
                    if (prop.Name.LocalName.Equals("property", StringComparison.OrdinalIgnoreCase)
                        && string.Equals(prop.Attribute("name")?.Value, propertyName, StringComparison.OrdinalIgnoreCase))
                    {
                        return prop.Value;
                    }
                }
            }
            else if (el.Name.LocalName.Equals("property", StringComparison.OrdinalIgnoreCase)
                && string.Equals(el.Attribute("name")?.Value, propertyName, StringComparison.OrdinalIgnoreCase))
            {
                return el.Value;
            }
        }
        return null;
    }

    public static string FormatDataType(string? dataType, int? length, int? precision, int? scale)
    {
        if (string.IsNullOrWhiteSpace(dataType)) return "unknown";
        var dt = dataType.Trim();
        if (length is > 0 && (dt.Equals("wstr", StringComparison.OrdinalIgnoreCase)
            || dt.Equals("str", StringComparison.OrdinalIgnoreCase)
            || dt.Equals("bytes", StringComparison.OrdinalIgnoreCase)))
        {
            return $"{dt}({length.Value})";
        }
        if (precision is > 0 && (dt.Equals("numeric", StringComparison.OrdinalIgnoreCase)
            || dt.Equals("decimal", StringComparison.OrdinalIgnoreCase)))
        {
            return scale is >= 0 ? $"{dt}({precision.Value},{scale.Value})" : $"{dt}({precision.Value})";
        }
        if (scale is > 0 && dt.Equals("dbTimeStamp2", StringComparison.OrdinalIgnoreCase))
        {
            return $"{dt}({scale.Value})";
        }
        return dt;
    }

    public static string ResolveComponentKey(DtsxPipelineComponent component) =>
        !string.IsNullOrWhiteSpace(component.RefId)
            ? component.RefId
            : (!string.IsNullOrWhiteSpace(component.Id) ? component.Id : component.Name);

    public static string ResolveOutputKey(DtsxComponentOutput output) =>
        !string.IsNullOrWhiteSpace(output.RefId)
            ? output.RefId
            : (!string.IsNullOrWhiteSpace(output.Id) ? output.Id : output.Name);

    public static string ResolveInputKey(DtsxComponentInput input) =>
        !string.IsNullOrWhiteSpace(input.RefId)
            ? input.RefId
            : (!string.IsNullOrWhiteSpace(input.Id) ? input.Id : input.Name);

    public static string ResolvePathKey(DtsxPipelinePath path, int index) =>
        !string.IsNullOrWhiteSpace(path.RefId)
            ? path.RefId
            : (!string.IsNullOrWhiteSpace(path.Id) ? path.Id : $"path-{index}");
}
