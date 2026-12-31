using Varia.Ssis.Core;
using Varia.Ssis.Core.Expressions;
using Varia.Ssis.ScriptSdk;

namespace Varia.Ssis.Engine.DataFlow;

/// <summary>
/// Immutable column schema for a Data Flow buffer, providing O(1) lookup by column name,
/// XML <c>lineageId</c>, and numeric lineage ID.
/// </summary>
public sealed class PipelineSchema
{
    private readonly Dictionary<string, int> _byName = new(StringComparer.OrdinalIgnoreCase);
    private readonly HashSet<string>? _ambiguousNames;
    private readonly Dictionary<string, int> _byLineageId = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<int, int> _byNumericLineageId = [];

    public PipelineSchema(IReadOnlyList<PipelineColumnDef> columns)
    {
        ArgumentNullException.ThrowIfNull(columns);
        var normalized = new PipelineColumnDef[columns.Count];
        for (var i = 0; i < columns.Count; i++)
        {
            var c = columns[i].Index == i ? columns[i] : columns[i] with { Index = i };
            normalized[i] = c;
            if (!string.IsNullOrEmpty(c.Name) && !_byName.TryAdd(c.Name, i))
            {
                (_ambiguousNames ??= new(StringComparer.OrdinalIgnoreCase)).Add(c.Name);
            }
            if (!string.IsNullOrEmpty(c.LineageId))
            {
                _byLineageId.TryAdd(c.LineageId, i);
            }
            if (c.NumericLineageId > 0)
            {
                _byNumericLineageId.TryAdd(c.NumericLineageId, i);
                _byLineageId.TryAdd(c.NumericLineageId.ToString(System.Globalization.CultureInfo.InvariantCulture), i);
            }
        }
        Columns = normalized;
    }

    public static PipelineSchema Empty { get; } = new([]);

    public IReadOnlyList<PipelineColumnDef> Columns { get; }
    public int Count => Columns.Count;

    public PipelineColumnDef this[int index] => Columns[index];

    public int EstimatedRowWidthBytes
    {
        get
        {
            var total = 16;
            for (var i = 0; i < Columns.Count; i++) total += Columns[i].EstimatedWidthBytes;
            return Math.Max(16, total);
        }
    }

    public bool TryGetOrdinalByName(string name, out int ordinal) =>
        _byName.TryGetValue(name, out ordinal);

    internal bool HasUniqueColumnName(string name) =>
        _byName.ContainsKey(name) && _ambiguousNames?.Contains(name) != true;

    public bool TryGetOrdinalByLineageId(string lineageId, out int ordinal)
    {
        if (string.IsNullOrWhiteSpace(lineageId))
        {
            ordinal = -1;
            return false;
        }
        var key = lineageId.Trim();
        if (_byLineageId.TryGetValue(key, out ordinal)) return true;
        if (int.TryParse(key, out var num) && _byNumericLineageId.TryGetValue(num, out ordinal)) return true;
        return false;
    }

    public bool TryResolveOrdinal(string? lineageId, string? name, out int ordinal)
    {
        if (!string.IsNullOrWhiteSpace(lineageId) && TryGetOrdinalByLineageId(lineageId, out ordinal))
        {
            return true;
        }
        if (!string.IsNullOrWhiteSpace(name) && TryGetOrdinalByName(name, out ordinal))
        {
            return true;
        }
        ordinal = -1;
        return false;
    }

    public PipelineSchema WithAppendedColumns(IEnumerable<PipelineColumnDef> extra)
    {
        var list = new List<PipelineColumnDef>(Columns);
        foreach (var col in extra)
        {
            list.Add(col with { Index = list.Count });
        }
        return new PipelineSchema(list);
    }

    public PipelineSchema WithErrorOutputColumns()
    {
        var list = new List<PipelineColumnDef>(Columns);
        if (!TryGetOrdinalByName("ErrorCode", out _))
        {
            list.Add(new PipelineColumnDef(
                Index: list.Count,
                Name: "ErrorCode",
                LineageId: $"ErrorCode_{list.Count + 1}",
                NumericLineageId: 900_001,
                DataType: Core.Expressions.SsisDataType.I4));
        }
        if (!TryGetOrdinalByName("ErrorColumn", out _))
        {
            list.Add(new PipelineColumnDef(
                Index: list.Count,
                Name: "ErrorColumn",
                LineageId: $"ErrorColumn_{list.Count + 1}",
                NumericLineageId: 900_002,
                DataType: Core.Expressions.SsisDataType.I4));
        }
        return new PipelineSchema(list);
    }

    public IReadOnlyList<SsisColumnSchema> ToScriptColumnSchemas()
    {
        var result = new SsisColumnSchema[Columns.Count];
        for (var i = 0; i < Columns.Count; i++)
        {
            var c = Columns[i];
            result[i] = new SsisColumnSchema(
                Index: i,
                Name: c.Name,
                LineageId: c.NumericLineageId,
                DataType: PipelineTypeConverter.ToScriptDataType(c.DataType),
                Length: c.DataType.Length ?? 0,
                Precision: c.DataType.Precision ?? 0,
                Scale: c.DataType.Scale ?? 0,
                CodePage: c.DataType.CodePage ?? 1252,
                IsReadOnly: false);
        }
        return result;
    }

    public static PipelineSchema FromOutputColumns(IReadOnlyList<DtsxPipelineColumn> outputColumns, int lineageSeedStart = 100)
    {
        var defs = new List<PipelineColumnDef>(outputColumns.Count);
        for (var i = 0; i < outputColumns.Count; i++)
        {
            var col = outputColumns[i];
            var lineageId = !string.IsNullOrWhiteSpace(col.LineageId)
                ? col.LineageId!
                : !string.IsNullOrWhiteSpace(col.RefId)
                    ? col.RefId
                    : !string.IsNullOrWhiteSpace(col.Id)
                        ? col.Id
                        : (lineageSeedStart + i).ToString(System.Globalization.CultureInfo.InvariantCulture);

            var dataType = PipelineTypeConverter.ParseXmlDataType(
                col.DataType,
                col.Length,
                col.Precision,
                col.Scale,
                col.CodePage);

            var errDisp = PipelineTypeConverter.ParseDisposition(
                GetUnknownAttr(col, "errorRowDisposition"));
            var truncDisp = PipelineTypeConverter.ParseDisposition(
                GetUnknownAttr(col, "truncationRowDisposition"));

            var sortKeyPos = 0;
            if (int.TryParse(GetUnknownAttr(col, "sortKeyPosition"), out var skp))
            {
                sortKeyPos = skp;
            }
            var compFlags = 0;
            if (int.TryParse(GetUnknownAttr(col, "comparisonFlags"), out var cf))
            {
                compFlags = cf;
            }

            defs.Add(new PipelineColumnDef(
                Index: i,
                Name: !string.IsNullOrWhiteSpace(col.Name) ? col.Name : $"Column{i}",
                LineageId: lineageId,
                NumericLineageId: PipelineTypeConverter.ComputeNumericLineageId(lineageId, lineageSeedStart + i),
                DataType: dataType,
                ErrorRowDisposition: errDisp,
                TruncationRowDisposition: truncDisp,
                ExternalMetadataColumnId: col.ExternalMetadataColumnId,
                SortKeyPosition: sortKeyPos,
                ComparisonFlags: compFlags));
        }
        return new PipelineSchema(defs);
    }

    internal static string? GetUnknownAttr(DtsxPipelineColumn col, string localName)
    {
        foreach (var (key, value) in col.UnknownAttributes)
        {
            if (key.LocalName.Equals(localName, StringComparison.OrdinalIgnoreCase))
            {
                return value;
            }
        }
        return null;
    }
}
