using System.Data;
using System.Data.Common;
using System.Data.SqlTypes;
using System.Globalization;
using System.Text;
using System.Xml;
using Microsoft.Data.SqlClient;
using Microsoft.Data.SqlTypes;
using Varia.Backend.Plans;

namespace Varia.Backend.Results;

/// <summary>How one column's cells are read (docs/ipc.md, Display formats: the SQL type table).</summary>
internal enum CellCodec : byte
{
    Bit, Byte, Int16, Int32, Int64, Decimal, SqlDecimal, Money, Real, Float, Date, Time, SmallDateTime, DateTime, DateTime2, DateTimeOffset, Guid,
    ShortChars, Chars, Xml, Bytes, Timestamp, Stream, Variant, Vector, Value, LongText, Json, Unreadable
}

/// <summary>Bounded per-cell storage caps for a query execution: defaults match <see cref="ColumnPlan.TextCap"/>,
/// <see cref="ColumnPlan.DocumentCap"/> and <see cref="ColumnPlan.BinaryCap"/>, and upper bounds stay strictly below
/// <see cref="PageBuilder.MaxRowBytes"/> (8 MiB).</summary>
internal readonly record struct CellCaps(int Text, int Document, int Binary)
{
    public const int MinCap = 1;
    public const int MaxText = 2_097_152;
    public const int MaxDocument = 4_194_304;
    public const int MaxBinary = 4_194_304;
    public static readonly CellCaps Default = new(ColumnPlan.TextCap, ColumnPlan.DocumentCap, ColumnPlan.BinaryCap);

    public static CellCaps Resolve(int? maxTextChars, int? maxDocumentChars, int? maxBinaryBytes)
    {
        var text = maxTextChars ?? ColumnPlan.TextCap;
        var document = maxDocumentChars ?? ColumnPlan.DocumentCap;
        var binary = maxBinaryBytes ?? ColumnPlan.BinaryCap;
        if (text is < MinCap or > MaxText || document is < MinCap or > MaxDocument || binary is < MinCap or > MaxBinary)
            throw new RequestException("INVALID_PARAMS", "Cell cap limits are outside their supported range.");
        return new(text, document, binary);
    }
}

/// <summary>The codecs for one result set, chosen once from its schema (never by catching exceptions per cell). Reads
/// follow CommandBehavior.SequentialAccess: IsDBNull first, then each column once, in ordinal order. Long values are kept
/// up to their cap plus one unit, read in 8,192-unit chunks, and the rest of a longer value is read past in chunks too, so
/// a huge value never materialises. Left unread, it would be skipped by the next ReadAsync, which buffers all of it in
/// time quadratic in its size. xml is parsed as it streams and serialised up to its cap (see <see cref="Xml"/>). The
/// query's token is checked between chunks, so a cancel or timeout takes effect inside a long cell.</summary>
internal sealed class ColumnPlan
{
    public const int TextCap = 65_535;
    public const int DocumentCap = 2_097_152;
    public const int VectorCap = 65_535;
    public const int BinaryCap = 32_766;
    public const string ShowplanColumn = "Microsoft SQL Server 2005 XML Showplan";
    private const int Chunk = 8192;
    private const int JsonType = 35, VectorType = 36;
    private static readonly CultureInfo Invariant = CultureInfo.InvariantCulture;
    private readonly Column[] columns;
    private readonly CellCaps caps;
    private readonly int maxCharCap;
    private char[] chars = new char[Chunk];
    private byte[] bytes = new byte[Chunk];
    private readonly Decoder utf8 = new UTF8Encoding(false).GetDecoder();
    // Reused by every xml cell: a fresh sink, feed, writer and NameTable per cell made a small cell cost about 28 KB.
    private XmlCellWriter? xmlCells;
    private string? firstText;
    // The cell just read: its full characters and bytes, which ReadRow reports to the builder (PageBuilder.Measure); a
    // negative byte count measures nothing (a rowversion read as NULL).
    private long cellChars, cellBytes;
    // False when the reader could only estimate the cell's bytes; the cell then keeps an entry that says so.
    private bool cellExact;
    // True when an xml cell was stored but the rest of its value, past the cap, failed to parse (the GetXmlReader fallback).
    private bool cellTailFailed;

    /// <summary>Test seam: when set, xml cells read through this reader instead of the column's own stream, as when
    /// <see cref="SequentialXml.Open"/> finds none.</summary>
    internal Func<SqlDataReader, int, XmlReader>? XmlFallback { get; set; }

    private sealed class Column(string name, string type, CellCodec codec, WireKind wire, int scale, int cap, bool isLong, ColumnLength length)
    {
        public readonly string Name = name;
        public readonly ColumnLength Length = length;
        public readonly ByteCounter Counter = length.Counter();
        public readonly string Type = type;
        public readonly WireKind Wire = wire;
        public readonly int Scale = scale;
        public readonly int Cap = cap;
        public CellCodec Codec = codec;
        public readonly CellCodec Fallback = FallbackOf(codec, wire, isLong);
        public bool Warned;
        public bool TailWarned;
    }

    private ColumnPlan(Column[] columns, IReadOnlyList<ResultColumn> descriptors, bool isPlan, bool hasLong, CellCaps caps)
    {
        this.columns = columns;
        this.caps = caps;
        maxCharCap = Math.Max(Math.Max(caps.Text, caps.Document), DocumentCap);
        Columns = descriptors;
        Wires = [.. columns.Select(column => column.Wire)];
        Lengths = [.. columns.Select(column => column.Length)];
        IsPlan = isPlan;
        HasLong = hasLong;
        DescriptorBytes = DescriptorBytesOf(descriptors);
    }

    public IReadOnlyList<ResultColumn> Columns { get; }
    public IReadOnlyList<WireKind> Wires { get; }
    /// <summary>Each column's byte rule (CellLengths.cs), from its type and, for char, varchar and text, its collation.</summary>
    public IReadOnlyList<ColumnLength> Lengths { get; }
    /// <summary>An upper bound on this set's descriptor in the query.execute summary and its resultSet events (MessagePack):
    /// its names and types, plus 120 bytes of keys and values per column (184 with a collation) and 512 per set.</summary>
    public long DescriptorBytes { get; }

    public static long DescriptorBytesOf(IEnumerable<ResultColumn> columns) =>
        512 + columns.Sum(column => Encoding.UTF8.GetByteCount(column.Name) + Encoding.UTF8.GetByteCount(column.DataType) + (column.Collation is null ? 120L : 184L));

    /// <summary>"xml" or "json" when the set is FOR XML or FOR JSON output, which <see cref="ForXmlCollector"/> joins into
    /// one value; otherwise null.</summary>
    public string? ForXml { get; private init; }
    /// <summary>A SQL Server Showplan result returned by the user's own SQL.</summary>
    public bool IsPlan { get; }
    public QueryRunColumn[]? Observed { get; private init; }
    /// <summary>Whether the set has a long column (max types, text, ntext, image, xml, CLR types), whose values can reach
    /// 2 GB. Rows that are not stored are then read past synchronously, on a thread of their own
    /// (SqlService.SkipRowsAsync).</summary>
    public bool HasLong { get; }

    /// <summary><see cref="HasLong"/> for a set that has no plan because none of its rows are stored.</summary>
    public static bool HasLongColumns(DbDataReader reader) => reader.GetColumnSchema().Any(column => column.IsLong == true);

    public static bool MayBeExecutionPlan(DbDataReader reader) =>
        reader.FieldCount == 1 && reader.GetName(0).Equals(ShowplanColumn, StringComparison.OrdinalIgnoreCase)
        && reader.GetDataTypeName(0) == "nvarchar" && reader.GetColumnSchema()[0].IsLong == true;

    /// <summary>Read just enough of a candidate's first row to check its XML root. The normal reader resumes at this offset.</summary>
    public static string? ReadShowplanPrefix(DbDataReader reader)
    {
        if (reader.IsDBNull(0)) return null;
        var prefix = new char[2048];
        var length = (int)reader.GetChars(0, 0, prefix, 0, prefix.Length);
        return new string(prefix, 0, length);
    }

    internal static bool IsShowplan(string? prefix)
    {
        if (string.IsNullOrEmpty(prefix)) return false;
        try
        {
            using var xml = XmlReader.Create(new StringReader(prefix), new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null });
            return xml.MoveToContent() == XmlNodeType.Element && xml.LocalName == PlanParser.ShowplanName.LocalName
                && xml.NamespaceURI == PlanParser.ShowplanName.NamespaceName;
        }
        catch (XmlException) { return false; }
    }

    public static ColumnPlan From(SqlDataReader reader, string? prefetchedText = null, CellCaps? caps = null, bool observe = false)
    {
        var resolvedCaps = caps ?? CellCaps.Default;
        var count = reader.FieldCount;
        var schema = reader.GetSchemaTable() ?? throw new InvalidOperationException("The result set has no schema.");
        var isPlan = IsShowplan(prefetchedText);
        string? forXml = null;
        var columns = new Column[count];
        var descriptors = new ResultColumn[count];
        var observed = observe && count <= QueryRunEvidence.MaxColumns && schema.Rows.Count == count
            ? new QueryRunColumn[count] : null;
        var hasLong = false;
        for (var i = 0; i < count; i++)
        {
            var row = schema.Rows[i];
            var name = reader.GetName(i);
            var typeName = reader.GetDataTypeName(i);
            // CLR UDTs report database.schema.type; SSMS shows the type name.
            var type = typeName.Contains('.') ? typeName[(typeName.LastIndexOf('.') + 1)..] : typeName;
            var provider = Int(row, "ProviderType") ?? -1;
            var precision = Int(row, "NumericPrecision");
            var scale = Int(row, "NumericScale");
            var size = Int(row, "ColumnSize");
            var isLong = row["IsLong"] is true;
            hasLong |= isLong;
            var nullable = row["AllowDBNull"] is not false;
            if (observed is not null)
            {
                if (Int(row, "ColumnOrdinal") != i || row.Table.Columns.Contains("IsHidden") && row["IsHidden"] is true)
                    observed = null;
                else observed[i] = QueryRunEvidence.SqlColumn(i + 1, name, typeName, size, isLong, precision, scale, row["AllowDBNull"] as bool?);
            }
            var clrType = row["DataType"] as Type;
            var (codec, wire, role, cap) = Choose(provider, precision, isLong, clrType, isPlan, resolvedCaps);
            if (count == 1 && ForXmlCollector.RoleOf(name, provider) is { } documentRole) role = forXml = documentRole;
            var timeScale = scale is >= 0 and <= 7 ? scale.Value : 7;
            var collation = IsCharType(provider) ? SqlClientCollation.Of(reader, i) : null;
            columns[i] = new Column(name, type, codec, wire, timeScale, cap, isLong, LengthOf(provider, timeScale, isLong, clrType, isPlan, collation));
            var exact = codec is CellCodec.Decimal or CellCodec.SqlDecimal;
            var scaled = codec is CellCodec.Time or CellCodec.DateTime2 or CellCodec.DateTimeOffset;
            descriptors[i] = new ResultColumn(name, type, wire == WireKind.Text ? "text" : "binary", role,
                MaxLength: !isLong && size is > 0 and < int.MaxValue && codec is CellCodec.ShortChars or CellCodec.Chars or CellCodec.Bytes ? size : null,
                Precision: exact ? precision : null, Scale: exact || scaled ? scale : null, Nullable: nullable, Collation: collation?.Info);
        }
        return new ColumnPlan(columns, descriptors, isPlan, hasLong, resolvedCaps) { Observed = observed, ForXml = forXml, firstText = prefetchedText };
    }

    private static bool IsCharType(int provider) => provider is (int)SqlDbType.Char or (int)SqlDbType.VarChar or (int)SqlDbType.Text
        or (int)SqlDbType.NChar or (int)SqlDbType.NVarChar or (int)SqlDbType.NText;

    /// <summary>A column's byte rule (CellLengths.cs): what DATALENGTH reports for its values, or for xml and json, which SQL
    /// Server stores in binary forms whose size no client sees, the size of the text it sends (UTF-16 and UTF-8).</summary>
    internal static ColumnLength LengthOf(int provider, int scale, bool isLong, Type? clrType, bool isPlan, SqlClientCollation.Column? collation)
    {
        var fraction = scale <= 2 ? 0 : scale <= 4 ? 1 : 2;
        return provider switch
        {
            (int)SqlDbType.Bit or (int)SqlDbType.TinyInt => ColumnLength.Fixed(1),
            (int)SqlDbType.SmallInt => ColumnLength.Fixed(2),
            (int)SqlDbType.Int or (int)SqlDbType.SmallMoney or (int)SqlDbType.Real or (int)SqlDbType.SmallDateTime => ColumnLength.Fixed(4),
            (int)SqlDbType.BigInt or (int)SqlDbType.Money or (int)SqlDbType.Float or (int)SqlDbType.DateTime => ColumnLength.Fixed(8),
            (int)SqlDbType.Decimal => ColumnLength.Decimal,
            (int)SqlDbType.Date => ColumnLength.Fixed(3),
            (int)SqlDbType.Time => ColumnLength.Fixed(3 + fraction),
            (int)SqlDbType.DateTime2 => ColumnLength.Fixed(6 + fraction),
            (int)SqlDbType.DateTimeOffset => ColumnLength.Fixed(8 + fraction),
            (int)SqlDbType.UniqueIdentifier => ColumnLength.Fixed(16),
            (int)SqlDbType.Char or (int)SqlDbType.VarChar or (int)SqlDbType.Text => ColumnLength.Chars(collation?.Encoding, collation?.Info.Utf8 == true),
            (int)SqlDbType.NChar or (int)SqlDbType.NVarChar or (int)SqlDbType.NText => ColumnLength.Utf16,
            (int)SqlDbType.Xml or VectorType or (int)SqlDbType.Variant => ColumnLength.Recorded,
            JsonType => ColumnLength.Utf8,
            (int)SqlDbType.Binary or (int)SqlDbType.VarBinary or (int)SqlDbType.Image or (int)SqlDbType.Timestamp or (int)SqlDbType.Udt => ColumnLength.Binary,
            _ when isLong && clrType == typeof(byte[]) => ColumnLength.Binary,
            // Execution plans and types this build does not know show as their text, counted as UTF-16.
            _ => ColumnLength.Utf16
        };
    }

    private static int? Int(DataRow row, string column) => row.Table.Columns.Contains(column) && row[column] is not DBNull and var value ? Convert.ToInt32(value, Invariant) : null;

    internal static (CellCodec Codec, WireKind Wire, string? Role, int Cap) Choose(int provider, int? precision, bool isLong, Type? clrType, bool isPlan, CellCaps? caps = null)
    {
        var resolved = caps ?? CellCaps.Default;
        const WireKind text = WireKind.Text, binary = WireKind.Binary;
        if (isPlan) return (provider == (int)SqlDbType.Xml ? CellCodec.Xml : CellCodec.Chars, text, "plan", Math.Max(DocumentCap, resolved.Document));
        return provider switch
        {
            (int)SqlDbType.Bit => (CellCodec.Bit, text, null, 0),
            (int)SqlDbType.TinyInt => (CellCodec.Byte, text, null, 0),
            (int)SqlDbType.SmallInt => (CellCodec.Int16, text, null, 0),
            (int)SqlDbType.Int => (CellCodec.Int32, text, null, 0),
            (int)SqlDbType.BigInt => (CellCodec.Int64, text, null, 0),
            (int)SqlDbType.Decimal => (precision is > 28 ? CellCodec.SqlDecimal : CellCodec.Decimal, text, null, 0),
            (int)SqlDbType.Money or (int)SqlDbType.SmallMoney => (CellCodec.Money, text, null, 0),
            (int)SqlDbType.Real => (CellCodec.Real, text, null, 0),
            (int)SqlDbType.Float => (CellCodec.Float, text, null, 0),
            (int)SqlDbType.Date => (CellCodec.Date, text, null, 0),
            (int)SqlDbType.Time => (CellCodec.Time, text, null, 0),
            (int)SqlDbType.SmallDateTime => (CellCodec.SmallDateTime, text, null, 0),
            (int)SqlDbType.DateTime => (CellCodec.DateTime, text, null, 0),
            (int)SqlDbType.DateTime2 => (CellCodec.DateTime2, text, null, 0),
            (int)SqlDbType.DateTimeOffset => (CellCodec.DateTimeOffset, text, null, 0),
            (int)SqlDbType.UniqueIdentifier => (CellCodec.Guid, text, null, 0),
            (int)SqlDbType.Char or (int)SqlDbType.VarChar or (int)SqlDbType.NChar or (int)SqlDbType.NVarChar => (isLong ? CellCodec.Chars : CellCodec.ShortChars, text, null, resolved.Text),
            // GetChars on text and ntext reads the whole value at its first call; GetTextReader streams it.
            (int)SqlDbType.Text or (int)SqlDbType.NText => (CellCodec.LongText, text, null, resolved.Text),
            (int)SqlDbType.Xml => (CellCodec.Xml, text, "xml", resolved.Document),
            JsonType => (CellCodec.Json, text, "json", resolved.Document),
            VectorType => (CellCodec.Vector, text, "vector", resolved.Text),
            (int)SqlDbType.Binary or (int)SqlDbType.VarBinary or (int)SqlDbType.Image => (CellCodec.Bytes, binary, null, resolved.Binary),
            (int)SqlDbType.Timestamp => (CellCodec.Timestamp, binary, null, resolved.Binary),
            // SSMS shows CLR UDT values (hierarchyid, geometry, geography) as their serialized bytes; no assembly is loaded.
            (int)SqlDbType.Udt => (CellCodec.Stream, binary, "udt", resolved.Binary),
            (int)SqlDbType.Variant => (CellCodec.Variant, text, null, resolved.Text),
            _ when !isLong => (CellCodec.Value, text, null, resolved.Text),
            _ when clrType == typeof(string) => (CellCodec.LongText, text, null, resolved.Text),
            _ when clrType == typeof(byte[]) => (CellCodec.Stream, binary, null, resolved.Binary),
            _ => (CellCodec.Unreadable, text, null, resolved.Text)
        };
    }

    /// <summary>Zero-allocation lock guard used when a concurrent timer may seal committed rows while the next row
    /// is read from SqlDataReader.</summary>
    private readonly ref struct OptionalLock
    {
        private readonly object? gate;
        public OptionalLock(object? gate)
        {
            this.gate = gate;
            if (gate is not null) Monitor.Enter(gate);
        }
        public void Dispose()
        {
            if (gate is not null) Monitor.Exit(gate);
        }
    }

    /// <summary>Appends one row's cells. A value that cannot be read becomes NULL with the read-error flag, the column switches
    /// to its fallback reader for later rows, and one message names the column. SQL Server errors propagate.
    /// Returns the number of cells stored as truncated prefixes. When <paramref name="builderGate"/> is set, every
    /// mutation of <paramref name="builder"/> holds it while provider reads run outside the lock, so committed rows
    /// can be sealed on time while a slow read blocks mid-row.</summary>
    public int ReadRow(SqlDataReader reader, PageBuilder builder, Action<string> warn, CancellationToken token = default, object? builderGate = null)
    {
        var truncated = 0;
        var prefix = firstText;
        firstText = null;
        for (var i = 0; i < columns.Length; i++)
        {
            var column = columns[i];
            if (prefix is null && reader.IsDBNull(i))
            {
                using (new OptionalLock(builderGate)) builder.AppendNull();
                continue;
            }
            try
            {
                cellChars = 0;
                cellBytes = column.Length.FixedBytes;
                cellExact = true;
                cellTailFailed = false;
                if (Read(column, reader, i, builder, token, prefix, builderGate)) truncated++;
                // The cell is stored, so it stays; only the column says that some values ended in an error.
                if (cellTailFailed && !column.TailWarned)
                {
                    column.TailWarned = true;
                    warn("Column ‘" + column.Name + "’ (" + column.Type + "): some values could not be read to the end and show only the part read before the error.");
                }
            }
            catch (Exception error) when (IsCellFailure(error))
            {
                // A Stop can cut a value short, which may parse as malformed: that is the Stop, not a value to warn about.
                token.ThrowIfCancellationRequested();
                using (new OptionalLock(builderGate))
                {
                    builder.AppendNull(error: true);
                    // The value was not NULL, and its bytes are unknown: the row's sum leaves them out, so it is an estimate.
                    builder.Measure(0, 0, exact: false);
                }
                if (!column.Warned)
                {
                    column.Warned = true;
                    warn("Column ‘" + column.Name + "’ (" + column.Type + "): some values could not be read and are shown as NULL.");
                }
                column.Codec = column.Fallback;
            }
            prefix = null;
        }
        return truncated;
    }

    /// <summary>The reader a column switches to after a value its own could not read. GetValue reads a whole value, so long
    /// columns keep a streaming reader: GetTextReader for text, and xml and json their own (GetTextReader rejects xml, and
    /// throws on json when a read ends inside a multi-byte sequence).</summary>
    internal static CellCodec FallbackOf(CellCodec codec, WireKind wire, bool isLong) =>
        wire == WireKind.Binary ? CellCodec.Stream : codec == CellCodec.Json ? codec : !isLong ? CellCodec.Value : codec == CellCodec.Xml ? codec : CellCodec.LongText;

    /// <summary>A value the provider cannot convert; anything else (SQL errors, a closed connection, cancellation) ends the read.</summary>
    private static bool IsCellFailure(Exception error) => error is InvalidCastException or OverflowException or FormatException or ArgumentException
        or NotSupportedException or SqlTypeException or FileNotFoundException or FileLoadException or TypeLoadException or InvalidDataException or XmlException;

    private void Measure(Column column, PageBuilder builder)
    {
        if (cellBytes >= 0) builder.Measure(cellChars, cellBytes, column.Length.Rule == LengthRule.Recorded, cellExact);
    }

    private bool Read(Column column, SqlDataReader reader, int i, PageBuilder builder, CancellationToken token, string? prefix, object? gate)
    {
        switch (column.Codec)
        {
            case CellCodec.Bit:
            {
                var value = reader.GetBoolean(i);
                using (new OptionalLock(gate)) { builder.EndFormatted(CellFormat.WriteBit(builder.BeginFormatted(), value)); Measure(column, builder); }
                return false;
            }
            case CellCodec.Byte:
            {
                var value = reader.GetByte(i);
                using (new OptionalLock(gate)) { builder.EndFormatted(CellFormat.WriteInteger(builder.BeginFormatted(), value)); Measure(column, builder); }
                return false;
            }
            case CellCodec.Int16:
            {
                var value = reader.GetInt16(i);
                using (new OptionalLock(gate)) { builder.EndFormatted(CellFormat.WriteInteger(builder.BeginFormatted(), value)); Measure(column, builder); }
                return false;
            }
            case CellCodec.Int32:
            {
                var value = reader.GetInt32(i);
                using (new OptionalLock(gate)) { builder.EndFormatted(CellFormat.WriteInteger(builder.BeginFormatted(), value)); Measure(column, builder); }
                return false;
            }
            case CellCodec.Int64:
            {
                var value = reader.GetInt64(i);
                using (new OptionalLock(gate)) { builder.EndFormatted(CellFormat.WriteInteger(builder.BeginFormatted(), value)); Measure(column, builder); }
                return false;
            }
            case CellCodec.Decimal:
            {
                var value = reader.GetDecimal(i);
                using (new OptionalLock(gate))
                {
                    var span = builder.BeginFormatted();
                    Decimal(builder, CellFormat.WriteDecimal(span, value), ColumnLength.DecimalBytes(value));
                    Measure(column, builder);
                }
                return false;
            }
            case CellCodec.SqlDecimal:
            {
                var value = reader.GetSqlDecimal(i);
                using (new OptionalLock(gate))
                {
                    var span = builder.BeginFormatted();
                    Decimal(builder, CellFormat.WriteSqlDecimal(span, value), ColumnLength.DecimalBytes(value));
                    Measure(column, builder);
                }
                return false;
            }
            case CellCodec.Money:
            {
                var value = reader.GetDecimal(i);
                using (new OptionalLock(gate)) { builder.EndFormatted(CellFormat.WriteMoney(builder.BeginFormatted(), value)); Measure(column, builder); }
                return false;
            }
            case CellCodec.Real:
            {
                var value = reader.GetFloat(i);
                using (new OptionalLock(gate)) { builder.AppendReal(value); Measure(column, builder); }
                return false;
            }
            case CellCodec.Float:
            {
                var value = reader.GetDouble(i);
                using (new OptionalLock(gate)) { builder.AppendFloat(value); Measure(column, builder); }
                return false;
            }
            case CellCodec.Date:
            {
                var value = reader.GetDateTime(i);
                using (new OptionalLock(gate)) { builder.EndFormatted(CellFormat.WriteDate(builder.BeginFormatted(), value)); Measure(column, builder); }
                return false;
            }
            case CellCodec.Time:
            {
                var value = reader.GetTimeSpan(i);
                using (new OptionalLock(gate)) { builder.EndFormatted(CellFormat.WriteTime(builder.BeginFormatted(), value, column.Scale)); Measure(column, builder); }
                return false;
            }
            case CellCodec.SmallDateTime:
            {
                var value = reader.GetDateTime(i);
                using (new OptionalLock(gate)) { builder.EndFormatted(CellFormat.WriteSmallDateTime(builder.BeginFormatted(), value)); Measure(column, builder); }
                return false;
            }
            case CellCodec.DateTime:
            {
                var value = reader.GetDateTime(i);
                using (new OptionalLock(gate)) { builder.EndFormatted(CellFormat.WriteDateTime(builder.BeginFormatted(), value)); Measure(column, builder); }
                return false;
            }
            case CellCodec.DateTime2:
            {
                var value = reader.GetDateTime(i);
                using (new OptionalLock(gate)) { builder.EndFormatted(CellFormat.WriteDateTime2(builder.BeginFormatted(), value, column.Scale)); Measure(column, builder); }
                return false;
            }
            case CellCodec.DateTimeOffset:
            {
                var value = reader.GetDateTimeOffset(i);
                using (new OptionalLock(gate)) { builder.EndFormatted(CellFormat.WriteDateTimeOffset(builder.BeginFormatted(), value, column.Scale)); Measure(column, builder); }
                return false;
            }
            case CellCodec.Guid:
            {
                var value = reader.GetGuid(i);
                using (new OptionalLock(gate)) { builder.EndFormatted(CellFormat.WriteGuid(builder.BeginFormatted(), value)); Measure(column, builder); }
                return false;
            }
            case CellCodec.ShortChars: return Whole(column, reader.GetString(i), builder, gate);
            case CellCodec.Chars: return Chars(reader, i, column, builder, token, prefix, gate);
            case CellCodec.Xml: return Xml(reader, i, column, builder, token, gate);
            case CellCodec.Bytes: return Bytes(reader, i, column, builder, token, gate);
            // SqlClient reports a NULL rowversion as not null with no bytes; a real one always has 8.
            case CellCodec.Timestamp:
                if (reader.GetBytes(i, 0, null, 0, 0) == 0)
                {
                    using (new OptionalLock(gate)) builder.AppendNull();
                    cellBytes = -1;
                    return false;
                }
                return Bytes(reader, i, column, builder, token, gate);
            case CellCodec.Stream:
            {
                using var stream = reader.GetStream(i);
                return Binary(stream, column, builder, token, gate);
            }
            case CellCodec.Variant:
            {
                var value = reader.GetSqlValue(i);
                using (new OptionalLock(gate))
                {
                    var cut = Variant(value, builder);
                    Measure(column, builder);
                    return cut;
                }
            }
            case CellCodec.Vector:
            {
                var values = reader.GetFieldValue<SqlVector<float>>(i).Memory.Span;
                var text = CellFormat.Vector(values, column.Cap, out var cut, out var length);
                // A vector is stored as an 8-byte header and 4 bytes per float32 dimension.
                cellChars = length;
                cellBytes = 8 + 4L * values.Length;
                using (new OptionalLock(gate))
                {
                    builder.AppendText(text, cut);
                    Measure(column, builder);
                }
                return cut;
            }
            case CellCodec.Value: return Whole(column, Convert.ToString(reader.GetValue(i), Invariant) ?? "", builder, gate);
            case CellCodec.Json: return Json(reader, i, column, builder, token, gate);
            case CellCodec.LongText:
            {
                using var text = reader.GetTextReader(i);
                return Chars(text, column, builder, token, gate);
            }
            default: throw new NotSupportedException("The column type cannot be read.");
        }
    }

    private static bool Text(ReadOnlySpan<char> value, int cap, PageBuilder builder)
    {
        var prefix = CellFormat.Prefix(value, cap, out var truncated);
        builder.AppendText(prefix, truncated);
        return truncated;
    }

    /// <summary>A formatted decimal: its bytes follow from its unscaled value's words (ColumnLength.DecimalBytes), read
    /// from the value rather than parsed back from its digits.</summary>
    private bool Decimal(PageBuilder builder, int written, int bytes)
    {
        cellChars = written;
        cellBytes = bytes;
        builder.EndFormatted(written);
        return false;
    }

    /// <summary>Appends a whole text cell, applying <paramref name="fallbackCap"/> when a fixed-width column
    /// (<c>Cap == 0</c>) falls back to <see cref="CellCodec.Value"/>.</summary>
    internal static bool AppendWhole(ReadOnlySpan<char> value, int columnCap, PageBuilder builder, int fallbackCap = TextCap) =>
        Text(value, columnCap > 0 ? columnCap : fallbackCap, builder);

    /// <summary>A value read whole as text: its lengths are the text's, its bytes by the column's rule.</summary>
    private bool Whole(Column column, ReadOnlySpan<char> value, PageBuilder builder, object? gate)
    {
        column.Counter.Reset();
        column.Counter.Add(value);
        Counted(column, value.Length);
        using (new OptionalLock(gate))
        {
            var truncated = AppendWhole(value, column.Cap, builder, caps.Text);
            Measure(column, builder);
            return truncated;
        }
    }

    /// <summary>Sets the cell's lengths once its whole text has passed through the column's counter. A column whose rule is
    /// not text (one read through a fallback reader) keeps its fixed size; a decimal or recorded one counts 2 bytes a
    /// character as an estimate, kept in an entry so the row's sum and the cell's size agree.</summary>
    private void Counted(Column column, long chars)
    {
        cellChars = chars;
        if (column.Counter.Replaced) cellExact = false;
        var counted = column.Counter.Total();
        cellBytes = column.Length.Rule switch
        {
            LengthRule.Fixed => column.Length.FixedBytes,
            LengthRule.Utf16 or LengthRule.Utf8 or LengthRule.SingleByte or LengthRule.CodePage => counted,
            _ => 2 * chars
        };
        if (column.Length.Rule is not (LengthRule.Fixed or LengthRule.Utf16 or LengthRule.Utf8 or LengthRule.SingleByte or LengthRule.CodePage)) cellExact = false;
    }

    private Span<char> Chars(int length)
    {
        if (chars.Length < length) Array.Resize(ref chars, Math.Max(length, Math.Min(chars.Length * 2, maxCharCap + 1)));
        return chars;
    }

    private Span<byte> Bytes(int length)
    {
        if (bytes.Length < length) Array.Resize(ref bytes, Math.Max(length, bytes.Length * 2));
        return bytes;
    }

    /// <summary>Keeps at most cap + 1 characters, so a longer value is known to be truncated. The rest of a longer value is
    /// read in chunks into the buffer after the kept prefix, which stays intact (see the class summary); the other chunked
    /// readers below do the same.</summary>
    private bool Chars(SqlDataReader reader, int i, Column column, PageBuilder builder, CancellationToken token, string? prefix, object? gate)
    {
        var cap = column.Cap;
        var counter = column.Counter;
        counter.Reset();
        var limit = cap + 1;
        var total = prefix?.Length ?? 0;
        prefix.AsSpan().CopyTo(chars);
        while (total < limit)
        {
            token.ThrowIfCancellationRequested();
            var length = Math.Min(Chunk, limit - total);
            Chars(total + length);
            var read = (int)reader.GetChars(i, total, chars, total, length);
            if (read <= 0) break;
            total += read;
        }
        counter.Add(chars.AsSpan(0, total));
        long full = total;
        if (total == limit)
        {
            Chars(total + Chunk);
            for (long read; (read = reader.GetChars(i, full, chars, total, Chunk)) > 0; full += read)
            {
                token.ThrowIfCancellationRequested();
                counter.Add(chars.AsSpan(total, (int)read));
            }
        }
        Counted(column, full);
        using (new OptionalLock(gate))
        {
            var truncated = Text(chars.AsSpan(0, total), cap, builder);
            Measure(column, builder);
            return truncated;
        }
    }

    /// <summary>json arrives as UTF-8, which it is decoded from here: SqlClient 7.1.1's GetChars under SequentialAccess
    /// (7.1.2 lists no fix) decodes it one byte a character (é reads as Ã©), and its GetTextReader throws when a read ends inside a multi-byte
    /// sequence. The decoder carries a sequence split between chunks. Up to cap + 1 characters (and at most one chunk's
    /// more) are kept; the rest is decoded into the buffer after them only to be counted. The bytes are the UTF-8 read.</summary>
    private bool Json(SqlDataReader reader, int i, Column column, PageBuilder builder, CancellationToken token, object? gate)
    {
        var cap = column.Cap;
        utf8.Reset();
        var limit = cap + 1;
        var kept = 0;
        long full = 0, offset = 0;
        Bytes(Chunk);
        while (true)
        {
            token.ThrowIfCancellationRequested();
            var read = (int)reader.GetBytes(i, offset, bytes, 0, Chunk);
            var input = bytes.AsSpan(0, Math.Max(read, 0));
            // A chunk decodes to at most one character a byte, plus one for a sequence carried from the last chunk.
            var decoded = utf8.GetChars(input, Chars(kept + input.Length + 1).Slice(kept, input.Length + 1), flush: read <= 0);
            full += decoded;
            if (kept < limit) kept += decoded;
            if (read <= 0) break;
            offset += read;
        }
        cellChars = full;
        cellBytes = offset;
        using (new OptionalLock(gate))
        {
            var truncated = Text(chars.AsSpan(0, kept), cap, builder);
            Measure(column, builder);
            return truncated;
        }
    }

    private bool Chars(TextReader reader, Column column, PageBuilder builder, CancellationToken token, object? gate)
    {
        var cap = column.Cap;
        var counter = column.Counter;
        counter.Reset();
        var limit = cap + 1;
        var total = 0;
        while (total < limit)
        {
            token.ThrowIfCancellationRequested();
            var length = Math.Min(Chunk, limit - total);
            var read = reader.Read(Chars(total + length).Slice(total, length));
            if (read <= 0) break;
            total += read;
        }
        counter.Add(chars.AsSpan(0, total));
        long full = total;
        if (total == limit)
            for (int read; (read = reader.Read(Chars(total + Chunk).Slice(total, Chunk))) > 0; full += read)
            {
                token.ThrowIfCancellationRequested();
                counter.Add(chars.AsSpan(total, read));
            }
        Counted(column, full);
        using (new OptionalLock(gate))
        {
            var truncated = Text(chars.AsSpan(0, total), cap, builder);
            Measure(column, builder);
            return truncated;
        }
    }

    private bool Bytes(SqlDataReader reader, int i, Column column, PageBuilder builder, CancellationToken token, object? gate)
    {
        var cap = column.Cap;
        var limit = cap + 1;
        var total = 0;
        while (total < limit)
        {
            token.ThrowIfCancellationRequested();
            var length = Math.Min(Chunk, limit - total);
            Bytes(total + length);
            var read = (int)reader.GetBytes(i, total, bytes, total, length);
            if (read <= 0) break;
            total += read;
        }
        long full = total;
        if (total == limit)
        {
            Bytes(total + Chunk);
            for (long read; (read = reader.GetBytes(i, full, bytes, total, Chunk)) > 0; full += read) token.ThrowIfCancellationRequested();
        }
        cellChars = cellBytes = full;
        using (new OptionalLock(gate))
        {
            builder.AppendBinary(bytes.AsSpan(0, Math.Min(total, cap)), total > cap);
            Measure(column, builder);
        }
        return total > cap;
    }

    private bool Binary(Stream stream, Column column, PageBuilder builder, CancellationToken token, object? gate)
    {
        var cap = column.Cap;
        var limit = cap + 1;
        var total = 0;
        while (total < limit)
        {
            token.ThrowIfCancellationRequested();
            var length = Math.Min(Chunk, limit - total);
            var read = stream.Read(Bytes(total + length).Slice(total, length));
            if (read <= 0) break;
            total += read;
        }
        long full = total;
        if (total == limit)
            for (int read; (read = stream.Read(Bytes(total + Chunk).Slice(total, Chunk))) > 0; full += read) token.ThrowIfCancellationRequested();
        cellChars = cellBytes = full;
        using (new OptionalLock(gate))
        {
            builder.AppendBinary(bytes.AsSpan(0, Math.Min(total, cap)), total > cap);
            Measure(column, builder);
        }
        return total > cap;
    }

    /// <summary>xml, up to cap + 1 characters, serialised node by node as SqlClient's GetChars would. GetChars itself holds
    /// each whole node in a StringBuilder and copies chunks out of it, in time quadratic in a large text node, and GetSqlXml
    /// reads the whole value (about 4 GB for a 2 GB one). Here XmlReader parses the column's stream as it arrives
    /// (<see cref="SequentialXml"/>), a text node's value is copied out in chunks, an <see cref="XmlFeed"/> cuts a node too
    /// large to hold, and once the cap is reached the rest of the value is read past as bytes, without parsing it.</summary>
    private bool Xml(SqlDataReader reader, int i, Column column, PageBuilder builder, CancellationToken token, object? gate)
    {
        var cap = column.Cap;
        var cells = xmlCells ??= new XmlCellWriter();
        cells.Reset(cap + 1);
        if ((XmlFallback is null ? SequentialXml.Open(reader, i) : null) is not { } stream)
        {
            using var fallback = XmlFallback?.Invoke(reader, i) ?? reader.GetXmlReader(i);
            var starved = cells.Write(fallback, null, token);
            // Without the column's own stream the bytes SQL Server sent are unknown: the serialised text (whole, or kept
            // up to the cap) stands in, as an estimate.
            cellChars = cells.Count;
            cellBytes = 2L * cells.Count;
            cellExact = false;
            // GetXmlReader owns its stream, so the rest is read past by parsing it.
            cellTailFailed = !ReadPastXml(fallback, chars, token);
            using (new OptionalLock(gate))
            {
                var truncated = StoreXml(cells, starved, cap, builder);
                Measure(column, builder);
                return truncated;
            }
        }
        using (stream)
        {
            var feed = cells.Feed;
            feed.Reset(stream);
            bool starved;
            long consumed;
            try
            {
                using var xml = cells.OpenReader();
                starved = cells.Write(xml, feed, token);
            }
            catch (XmlException)
            {
                ReadPast(stream, token);
                throw;
            }
            finally
            {
                consumed = feed.Consumed;
                feed.Reset(Stream.Null);
            }
            // The stream is the value's UTF-16 text as SQL Server sends it (no byte order mark): its bytes are the cell's,
            // and so are its characters, cut or not, so that lengths compare across a column (the display text may differ:
            // SqlClient's serialisation writes <e /> for SQL Server's <e/>).
            cellBytes = consumed + ReadPast(stream, token);
            cellChars = cellBytes / 2;
            using (new OptionalLock(gate))
            {
                var truncated = StoreXml(cells, starved, cap, builder);
                Measure(column, builder);
                return truncated;
            }
        }
    }

    /// <summary>Reads past the rest of an xml value that GetXmlReader parses, once its cell is stored. A parse failure (any
    /// exception ReadRow counts as a cell failure) ends the read-past and returns false, so ReadRow warns for the column:
    /// thrown, it would make ReadRow append the cell a second time.</summary>
    internal static bool ReadPastXml(XmlReader xml, char[] buffer, CancellationToken token)
    {
        try
        {
            while (xml.Read())
            {
                token.ThrowIfCancellationRequested();
                if (xml.NodeType == XmlNodeType.Text) while (xml.ReadValueChunk(buffer, 0, Math.Min(buffer.Length, Chunk)) > 0) token.ThrowIfCancellationRequested();
            }
            return true;
        }
        catch (Exception error) when (IsCellFailure(error))
        {
            // A Stop can cut the value short, which parses as a malformed end: that is the Stop, not a value to warn about.
            token.ThrowIfCancellationRequested();
            return false;
        }
    }

    /// <summary>Appends the cell <paramref name="cells"/> serialised. When the feed <paramref name="starved"/> before the cap,
    /// what was kept (short of the cap only when the cut node's start was not, see <see cref="XmlCellWriter.Write"/>) is
    /// stored, marked truncated.</summary>
    private bool StoreXml(XmlCellWriter cells, bool starved, int cap, PageBuilder builder)
    {
        if (!starved || cells.Full) return Text(cells.Text, cap, builder);
        var text = cells.Text;
        if (text.Length > 0 && char.IsHighSurrogate(text[^1])) text = text[..^1];
        builder.AppendText(text, true);
        return true;
    }

    /// <summary>Reads past the rest of a column's stream in chunks; returns the bytes read.</summary>
    private long ReadPast(Stream stream, CancellationToken token)
    {
        Bytes(Chunk);
        long total = 0;
        for (int read; (read = stream.Read(bytes, 0, Chunk)) > 0; total += read) token.ThrowIfCancellationRequested();
        return total;
    }

    /// <summary>sql_variant: formatted by its base type as the rows above would; binary values become 0x text. Its bytes are
    /// the base value's, as DATALENGTH reports them, where SqlClient tells the base type apart. Where it does not, the bytes
    /// are an estimate and the cell's entry says so: a varchar value arrives as the same SqlString as an nvarchar one and
    /// counts 2 bytes a character, smallmoney and smalldatetime count as money and datetime (8), and date, time, datetime2
    /// and datetimeoffset as at scale 7 (8, 5, 8 and 10).</summary>
    private bool Variant(object value, PageBuilder builder)
    {
        switch (value)
        {
            case SqlBoolean bit: return Formatted(builder, CellFormat.WriteBit(builder.BeginFormatted(), bit.Value), 1);
            case SqlByte number: return Formatted(builder, CellFormat.WriteInteger(builder.BeginFormatted(), number.Value), 1);
            case SqlInt16 number: return Formatted(builder, CellFormat.WriteInteger(builder.BeginFormatted(), number.Value), 2);
            case SqlInt32 number: return Formatted(builder, CellFormat.WriteInteger(builder.BeginFormatted(), number.Value), 4);
            case SqlInt64 number: return Formatted(builder, CellFormat.WriteInteger(builder.BeginFormatted(), number.Value), 8);
            case SqlDecimal number:
            {
                var span = builder.BeginFormatted();
                return Decimal(builder, number.Precision <= 28 ? CellFormat.WriteDecimal(span, number.Value) : CellFormat.WriteSqlDecimal(span, number), ColumnLength.DecimalBytes(number));
            }
            case SqlMoney money: return Estimated(Formatted(builder, CellFormat.WriteMoney(builder.BeginFormatted(), money.Value), 8));
            case SqlSingle number: return Formatted(builder, CellFormat.WriteReal(builder.BeginFormatted(), number.Value), 4);
            case SqlDouble number: return Formatted(builder, CellFormat.WriteFloat(builder.BeginFormatted(), number.Value), 8);
            case SqlDateTime date: return Estimated(Formatted(builder, CellFormat.WriteDateTime(builder.BeginFormatted(), date.Value), 8));
            // date, time, datetime2 and datetimeoffset have no Sql* type; their scale is not reported, so all 7 digits show.
            case DateTime date: return Estimated(Formatted(builder, CellFormat.WriteDateTime2(builder.BeginFormatted(), date, 7), 8));
            case TimeSpan time: return Estimated(Formatted(builder, CellFormat.WriteTime(builder.BeginFormatted(), time, 7), 5));
            case DateTimeOffset date: return Estimated(Formatted(builder, CellFormat.WriteDateTimeOffset(builder.BeginFormatted(), date, 7), 10));
            case SqlGuid guid: return Formatted(builder, CellFormat.WriteGuid(builder.BeginFormatted(), guid.Value), 16);
            case SqlString text: return Estimated(Unicode(text.Value, builder));
            case SqlBinary binary:
            {
                var bytes = binary.Value;
                var fits = Math.Min(bytes.Length, Math.Max(0, (caps.Text - 2) / 2));
                var hex = "0x" + Convert.ToHexString(bytes, 0, fits);
                var truncated = fits < bytes.Length || hex.Length > caps.Text;
                builder.AppendText(hex.Length > caps.Text ? hex.AsSpan(0, caps.Text) : hex, truncated);
                cellChars = 2 + 2L * bytes.Length;
                cellBytes = bytes.Length;
                return truncated;
            }
            default: return Estimated(Unicode(Convert.ToString(value, Invariant) ?? "", builder));
        }
    }

    private bool Estimated(bool truncated)
    {
        cellExact = false;
        return truncated;
    }

    private bool Formatted(PageBuilder builder, int written, long bytes)
    {
        builder.EndFormatted(written);
        cellChars = written;
        cellBytes = bytes;
        return false;
    }

    private bool Unicode(string value, PageBuilder builder)
    {
        cellChars = value.Length;
        cellBytes = 2L * value.Length;
        return Text(value, caps.Text, builder);
    }
}
