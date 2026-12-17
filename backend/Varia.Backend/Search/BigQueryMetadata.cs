using System.Buffers.Binary;
using System.Text.Json;
using System.Text.Json.Serialization;
using Google.Apis.Bigquery.v2.Data;
using Varia.Backend.BigQuery;

namespace Varia.Backend.Search;

// A path is a chain of parent indexes, never a display string split back into parts. Parent -1 is the root.
// Null facets are unknown. In particular, neither ARRAY syntax nor the search Nullable bit proves a REST mode.
internal sealed record BigQueryField(int Parent, string Name, string? Type, string? Mode, long? MaxLength, long? Precision,
    long? Scale, long? TimestampPrecision, string? RangeElement, string? Collation, bool? Generated);
internal sealed record BigQueryRoutineType(string Kind, BigQueryRoutineType? Element = null, BigQueryRoutineField[]? Fields = null);
internal sealed record BigQueryRoutineField(string? Name, BigQueryRoutineType? Type);
internal sealed record BigQueryParameter(string? Name, string? Mode, string? Kind, BigQueryRoutineType? Type, bool? Aggregate);
internal sealed record BigQueryColumnPair(string Column, string ReferencedColumn);
/// <summary>Declared relationships only. BigQuery does not enforce primary or foreign keys.</summary>
internal sealed record BigQueryReference(string? Name, string Project, string Dataset, string Table, BigQueryColumnPair[] Pairs);

[Flags]
internal enum BigQueryPathGaps { None = 0, Missing = 1, Unrepresentable = 2, Ambiguous = 4, Truncated = 8, Bulk = 16 }

/// <summary>An absent array is unknown, an explicitly empty array is known empty. A complete path list says
/// nothing about modes, types, write eligibility or key coverage. Arguments and key tuples retain source order.</summary>
internal sealed record BigQuerySchema(BigQueryPathGaps Gaps, BigQueryField[]? Fields = null,
    string[]? PrimaryKey = null, BigQueryReference[]? ForeignKeys = null, BigQueryParameter[]? Arguments = null,
    BigQueryRoutineType? ReturnType = null, BigQueryRoutineField[]? ReturnColumns = null)
{
    [JsonIgnore] internal bool PathsComplete => Gaps == BigQueryPathGaps.None && Fields is not null;
}

/// <summary>Bounded, immutable Children-tier value. Hold and charge just the encoded bytes, not a second
/// object graph beside the search columns. The version is in the unit's metadata section. A legacy read has
/// no value. The bulk path records provenance only: neither path can prove a REST facet.</summary>
internal sealed class BigQueryMetadata : IEquatable<BigQueryMetadata>
{
    internal const byte Version = 1;
    internal const int MaxBytes = 2 * 1024 * 1024;
    private const int MaxArguments = 1024, MaxKeys = 256, MaxPairs = 16;
    private static readonly JsonSerializerOptions Options = new()
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        MaxDepth = 64
    };
    private readonly byte[] bytes;
    private BigQueryMetadata(byte[] bytes) => this.bytes = bytes;

    internal static long Charge(int length) => 128L + ((length + 7L) & ~7L); // byte[], object and sparse map entry
    internal long Bytes => Charge(bytes.Length);
    internal ReadOnlySpan<byte> Encoded => bytes;
    internal int DecodedBytes
    {
        get
        {
            var length = bytes.Length < 5 ? 0 : BinaryPrimitives.ReadInt32LittleEndian(bytes.AsSpan(1));
            return length is > 0 and <= MaxBytes ? length : throw IndexFileContainer.Refused(IndexFileProblem.Corrupt);
        }
    }

    private ReadOnlySpan<byte> Unpack()
    {
        var length = DecodedBytes;
        var buffer = bytes[0] == 1 ? new byte[length] : Array.Empty<byte>();
        if (!IndexUnitCodec.TryUnframeInto(bytes, buffer, out _, out var inPlace)) throw IndexFileContainer.Refused(IndexFileProblem.Corrupt);
        return inPlace ? bytes.AsSpan(5) : buffer;
    }

    internal BigQuerySchema Read() => JsonSerializer.Deserialize<BigQuerySchema>(Unpack(), Options)!;
    public bool Equals(BigQueryMetadata? other) => other is not null && bytes.AsSpan().SequenceEqual(other.bytes);
    public override bool Equals(object? obj) => Equals(obj as BigQueryMetadata);
    public override int GetHashCode() => bytes.Length;

    internal static readonly BigQueryMetadata Bulk = Encode(new(BigQueryPathGaps.Bulk));
    private static readonly BigQueryMetadata Truncated = Encode(new(BigQueryPathGaps.Truncated));
    // Stream into a bounded buffer. Unicode names can expand sixfold when escaped in JSON. Stop before
    // growing past the frame limit, including during canonical validation of a saved value.
    private sealed class TooLarge : Exception { }
    private sealed class MetadataStream : MemoryStream
    {
        private void Reserve(int count)
        {
            const int limit = MaxBytes - 5; // Even an uncompressed frame needs a header.
            if (count > limit - Length) throw new TooLarge();
            var needed = (int)Length + count;
            if (needed > Capacity) Capacity = Math.Min(limit, Math.Max(needed, Capacity * 2));
        }

        public override void Write(byte[] buffer, int offset, int count)
        {
            Reserve(count);
            base.Write(buffer, offset, count);
        }

        public override void Write(ReadOnlySpan<byte> buffer)
        {
            Reserve(buffer.Length);
            base.Write(buffer);
        }
    }

    private static ReadOnlySpan<byte> Serialize(BigQuerySchema schema)
    {
        using var stream = new MetadataStream();
        try
        {
            JsonSerializer.Serialize(stream, schema, Options);
            return stream.GetBuffer().AsSpan(0, (int)stream.Length);
        }
        catch (TooLarge) { return []; }
    }

    private static BigQueryMetadata Encode(BigQuerySchema schema)
    {
        var payload = Serialize(schema);
        if (payload.IsEmpty) return Truncated;
        byte[] scratch = [];
        return new(IndexUnitCodec.Frame(payload, payload.Length >= 256, ref scratch).ToArray());
    }

    private static string? Facet(string? value) => value is { Length: > 0 and <= 128 } && !value.Any(char.IsControl) ? value : null;
    private static string? Name(string? value) => BqNames.IsColumn(value) ? value : null;
    private static bool Unique(IEnumerable<string> values)
    {
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        return values.All(value => BqNames.IsColumn(value) && names.Add(value));
    }

    // Collected in the same traversal as BigQueryColumn. A skipped name is never a shortcut to its children.
    internal sealed class TableBuilder
    {
        private readonly List<BigQueryField> fields = [];
        private readonly HashSet<string> seen = new(StringComparer.OrdinalIgnoreCase);
        internal BigQueryPathGaps Gaps { get; set; }

        internal int Add(int parent, string path, TableFieldSchema field)
        {
            if (!seen.Add(path)) Gaps |= BigQueryPathGaps.Ambiguous;
            var type = Facet(field.Type);
            if (type is null) Gaps |= BigQueryPathGaps.Missing;
            fields.Add(new(parent, field.Name, type, Mode(field.Mode), field.MaxLength, field.Precision,
                field.Scale, field.TimestampPrecision, Facet(field.RangeElementType?.Type), Facet(field.Collation), field.GeneratedColumn is null ? null : true));
            return fields.Count - 1;
        }

        internal BigQueryMetadata Finish(TableConstraints? keys)
        {
            var primary = keys?.PrimaryKey?.Columns;
            var columns = primary is { Count: > 0 and <= MaxPairs } && Unique(primary) ? primary.ToArray() : null;
            return Encode(new(Gaps, [.. fields], columns, References(keys)));
        }

        private static BigQueryReference[]? References(TableConstraints? constraints)
        {
            if (constraints?.ForeignKeys is not { Count: <= MaxKeys } keys) return null;
            var result = new List<BigQueryReference>();
            foreach (var key in keys)
            {
                if (key?.ReferencedTable is not { } target || !BqNames.IsProject(target.ProjectId) || !BqNames.IsDataset(target.DatasetId)
                    || !BqNames.IsTable(target.TableId) || key.ColumnReferences is not { Count: > 0 and <= MaxPairs } pairs
                    || pairs.Any(pair => pair is null) || !Unique(pairs.Select(pair => pair.ReferencingColumn))
                    || !Unique(pairs.Select(pair => pair.ReferencedColumn))) return null;
                result.Add(new(Name(key.Name), target.ProjectId, target.DatasetId, target.TableId,
                    [.. pairs.Select(pair => new BigQueryColumnPair(pair.ReferencingColumn, pair.ReferencedColumn))]));
            }
            return [.. result];
        }
    }

    private static string? Mode(string? mode) => mode is "REQUIRED" or "NULLABLE" or "REPEATED" ? mode : null;

    internal static BigQueryMetadata Routine(Routine routine)
    {
        var remaining = BigQueryIndexLimits.Columns;
        BigQueryRoutineField[]? Fields(IList<StandardSqlField>? list, int depth)
        {
            if (list is null || list.Count > remaining || depth > BqNames.FieldDepth) return null;
            remaining -= list.Count;
            return [.. list.Select(field => new BigQueryRoutineField(Name(field?.Name), Type(field?.Type, depth)))];
        }
        BigQueryRoutineType? Type(StandardSqlDataType? value, int depth)
        {
            if (depth > BqNames.FieldDepth || --remaining < 0 || value is null || Facet(value.TypeKind) is not { } kind) return null;
            return kind switch
            {
                "ARRAY" => new(kind, Type(value.ArrayElementType, depth + 1)),
                "RANGE" => new(kind, Type(value.RangeElementType, depth + 1)),
                "STRUCT" => new(kind, Fields: Fields(value.StructType?.Fields, depth + 1)),
                _ => new(kind)
            };
        }

        BigQueryParameter[]? arguments = null;
        if (routine.Arguments is { Count: <= MaxArguments } args && args.All(arg => arg is not null))
            arguments = [.. args.Select(arg => new BigQueryParameter(Name(arg.Name), Facet(arg.Mode), Facet(arg.ArgumentKind), Type(arg.DataType, 1), arg.IsAggregate))];
        return Encode(new(BigQueryPathGaps.Missing, Arguments: arguments, ReturnType: Type(routine.ReturnType, 1), ReturnColumns: Fields(routine.ReturnTableType?.Columns, 1)));
    }

    internal static bool Fits(int at, BigQueryFactSlot[] slots, string kind) =>
        (uint)at < slots.Length && slots[at].Has(BigQueryFactFlags.Detailed)
        && kind is "bqRoutine" or "bqTable" or "bqView" or "bqMaterializedView" or "bqExternalTable";

    internal static Dictionary<int, BigQueryMetadata> ReadSection(BigQueryFactSlot[] slots, Func<int, string> kind,
        byte version, int count, Func<int> readInt, Action<byte[]> readBytes, Action<int> reserve, CancellationToken token, Action<long>? skip = null)
    {
        if (version != Version || count <= 0 || count > slots.Length) throw IndexFileContainer.Refused(IndexFileProblem.Corrupt);
        var result = new Dictionary<int, BigQueryMetadata>();
        for (int item = 0, last = -1; item < count; item++)
        {
            token.ThrowIfCancellationRequested();
            var at = readInt();
            var length = readInt();
            if (at <= last || at >= slots.Length || !Fits(at, slots, kind(at)) || length is <= 0 or > MaxBytes)
                throw IndexFileContainer.Refused(IndexFileProblem.Corrupt);
            last = at;
            reserve(length);
            if (skip is not null)
            {
                // A legacy names-only load checks the owner and envelope and accounts for the whole unit,
                // but never allocates, inflates or interprets the omitted Children payload.
                skip(length);
                continue;
            }
            var payload = new byte[length];
            readBytes(payload);
            result.Add(at, Restore(payload, kind(at)));
        }
        return result;
    }

    /// <summary>Validate once at the saved-index boundary. Only canonical, structurally possible records may be
    /// retained. A false completeness bit on corrupt bytes must not turn a missing/duplicate path into evidence.</summary>
    internal static BigQueryMetadata Restore(byte[] payload, string owner)
    {
        var value = new BigQueryMetadata(payload);
        try
        {
            var raw = value.Unpack();
            if (FitsGraph(raw) && JsonSerializer.Deserialize<BigQuerySchema>(raw, Options) is { } schema && Valid(schema, owner)
                && raw.SequenceEqual(Serialize(schema))) return value;
        }
        catch (JsonException) { }
        throw IndexFileContainer.Refused(IndexFileProblem.Corrupt);
    }

    // Validate allocation bounds before deserialization. Both the table and routine writers
    // have a shared column budget. Keys and arguments have separate, bounded arrays.
    private static bool FitsGraph(ReadOnlySpan<byte> raw)
    {
        var reader = new Utf8JsonReader(raw, new JsonReaderOptions { MaxDepth = Options.MaxDepth });
        Span<int> arrays = stackalloc int[Options.MaxDepth + 1];
        arrays.Fill(-1);
        var records = BigQueryIndexLimits.Columns + MaxKeys * (MaxPairs + 1) + MaxArguments + MaxPairs + 1;
        while (reader.Read())
        {
            var depth = reader.CurrentDepth;
            if (reader.TokenType == JsonTokenType.EndArray) { arrays[depth + 1] = -1; continue; }
            if (reader.TokenType is JsonTokenType.EndObject or JsonTokenType.PropertyName) continue;
            if (arrays[depth] >= 0 && ++arrays[depth] > BigQueryIndexLimits.Columns) return false;
            if (reader.TokenType == JsonTokenType.StartArray) arrays[depth + 1] = 0;
            if ((reader.TokenType == JsonTokenType.StartObject || arrays[depth] >= 0) && --records < 0) return false;
        }
        return true;
    }

    private static bool Valid(BigQuerySchema schema, string owner)
    {
        bool ValidType(BigQueryRoutineType? type, int depth) => type is null ||
            depth <= BqNames.FieldDepth && Facet(type.Kind) is not null && (type.Kind is "ARRAY" or "RANGE" || type.Element is null)
            && (type.Kind == "STRUCT" || type.Fields is null) && ValidType(type.Element, depth + 1) && ValidFields(type.Fields, depth + 1);
        bool ValidFields(BigQueryRoutineField[]? list, int depth) => list is null || depth <= BqNames.FieldDepth && list.Length <= BigQueryIndexLimits.Columns
            && list.All(field => field is not null && Name(field.Name) == field.Name && ValidType(field.Type, depth));
        if (schema.Fields is null)
        {
            if (schema.PrimaryKey is not null || schema.ForeignKeys is not null) return false;
            if (schema.Gaps is BigQueryPathGaps.Bulk or BigQueryPathGaps.Truncated)
                return schema.Arguments is null && schema.ReturnType is null && schema.ReturnColumns is null;
            return owner == "bqRoutine" && schema.Gaps == BigQueryPathGaps.Missing
                && (schema.Arguments is null || schema.Arguments.Length <= MaxArguments && schema.Arguments.All(arg => arg is not null
                    && Name(arg.Name) == arg.Name && Facet(arg.Kind) == arg.Kind && Facet(arg.Mode) == arg.Mode && ValidType(arg.Type, 1)))
                && ValidType(schema.ReturnType, 1) && ValidFields(schema.ReturnColumns, 1);
        }
        if (owner == "bqRoutine" || schema.Arguments is not null || schema.ReturnType is not null || schema.ReturnColumns is not null
            || schema.Fields.Length > BigQueryIndexLimits.Columns || (uint)schema.Gaps >= (uint)BigQueryPathGaps.Bulk
            || schema.PrimaryKey is { } primary && (primary.Length is 0 or > MaxPairs || !Unique(primary))
            || schema.ForeignKeys is { } keys && (keys.Length > MaxKeys || keys.Any(key => key is null || Name(key.Name) != key.Name
                || !BqNames.IsProject(key.Project) || !BqNames.IsDataset(key.Dataset) || !BqNames.IsTable(key.Table)
                || key.Pairs is not { Length: > 0 and <= MaxPairs } || key.Pairs.Any(pair => pair is null)
                || !Unique(key.Pairs.Select(pair => pair.Column)) || !Unique(key.Pairs.Select(pair => pair.ReferencedColumn))))) return false;

        var siblings = new Dictionary<int, HashSet<string>>();
        var ancestors = new List<int> { -1 };
        for (var i = 0; i < schema.Fields.Length; i++)
        {
            var field = schema.Fields[i];
            if (field is null || field.Generated == false || !BqNames.IsColumn(field.Name) || Mode(field.Mode) != field.Mode || Facet(field.Type) != field.Type
                || Facet(field.RangeElement) != field.RangeElement || Facet(field.Collation) != field.Collation) return false;
            if (field.Type is null && !schema.Gaps.HasFlag(BigQueryPathGaps.Missing)) return false;
            while (ancestors.Count > 0 && ancestors[^1] != field.Parent) ancestors.RemoveAt(ancestors.Count - 1);
            if (ancestors.Count is 0 or > BqNames.FieldDepth) return false;
            if (!siblings.TryGetValue(field.Parent, out var names))
                siblings.Add(field.Parent, names = new(StringComparer.OrdinalIgnoreCase));
            if (!names.Add(field.Name) && !schema.Gaps.HasFlag(BigQueryPathGaps.Ambiguous)) return false;
            if (field.Type is "RECORD" or "STRUCT") ancestors.Add(i);
        }
        return true;
    }
}
