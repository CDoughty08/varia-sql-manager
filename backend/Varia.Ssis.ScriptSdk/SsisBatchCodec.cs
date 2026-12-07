using System.Buffers.Binary;
using System.Text;

namespace Varia.Ssis.ScriptSdk;

/// <summary>
/// Frame message kinds exchanged between the <c>net472</c> <c>Varia.Ssis.ScriptProxyShim</c> host
/// and the modern <c>.NET</c> <c>Varia.Ssis.ScriptSdk</c> worker over the secured Named Pipe.
/// </summary>
public enum ProxyMessageKind : byte
{
    /// <summary>Initial handshake sent by the parent shim.</summary>
    Hello = 1,
    /// <summary>Handshake acknowledgement sent by the worker (includes worker PID).</summary>
    HelloAck = 2,
    /// <summary>Control Flow Script Task execution request.</summary>
    ExecuteTask = 3,
    /// <summary>Control Flow Script Task execution result (status, modified variables, events).</summary>
    TaskResult = 4,
    /// <summary>Data Flow component <c>PreExecute</c> request.</summary>
    ComponentPreExecute = 5,
    /// <summary>Data Flow input batch (up to 10,000 rows).</summary>
    BatchInput = 6,
    /// <summary>Data Flow output batch (mutated synchronous rows or asynchronous output rows).</summary>
    BatchOutput = 7,
    /// <summary>Data Flow source pull request.</summary>
    SourcePull = 8,
    /// <summary>Data Flow component <c>PostExecute</c> request.</summary>
    ComponentPostExecute = 9,
    /// <summary>Generic acknowledgement carrying events and modified variables.</summary>
    Ack = 10,
    /// <summary>Debugger wait notification carrying worker PID.</summary>
    DebuggerWait = 11,
    /// <summary>Error response carrying code and message.</summary>
    Error = 12,
    /// <summary>Clean shutdown request.</summary>
    Shutdown = 13,
}

/// <summary>
/// Deterministic binary wire codec for Tier B SSIS Script Proxy Named Pipe framing and 10,000-row batches.
/// Supports all 32 SSIS <c>DT_*</c> data types including BLOBs (<c>DT_TEXT</c>, <c>DT_NTEXT</c>, <c>DT_IMAGE</c>),
/// <c>DT_STR</c> code pages, <c>DT_DBTIMESTAMP2</c>/<c>DT_DBTIME2</c>/<c>DT_DBTIMESTAMPOFFSET</c> fractional scales,
/// <c>DT_NUMERIC</c>/<c>DT_DECIMAL</c>, <c>DT_CY</c>, <c>DT_GUID</c>, <c>DT_BYTES</c>, NULL bitmaps, and
/// <see cref="SsisRow.DirectRow(int)"/> error-output routing.
/// </summary>
public static class SsisBatchCodec
{
    /// <summary>4-byte little-endian frame magic (<c>VSPB</c>).</summary>
    public const uint FrameMagic = 0x42505356; // 'V', 'S', 'P', 'B'
    /// <summary>Current binary proxy protocol version.</summary>
    public const byte ProtocolVersion = 1;
    /// <summary>Fixed binary frame header size in bytes.</summary>
    public const int FrameHeaderBytes = 12;
    /// <summary>Default rows per IPC batch.</summary>
    public const int DefaultBatchSize = 10_000;
    /// <summary>Maximum permitted frame payload size (64 MiB).</summary>
    public const int MaxFramePayloadBytes = 64 * 1024 * 1024;
    /// <summary>Maximum columns permitted per batch schema.</summary>
    public const int MaxColumns = 4096;
    /// <summary>Maximum rows permitted in a single batch frame.</summary>
    public const int MaxRowsPerBatch = 100_000;
    /// <summary>Maximum single BLOB or variable-length field payload (32 MiB).</summary>
    public const int MaxCellBytes = 32 * 1024 * 1024;
    /// <summary>Frame header flag indicating additional <see cref="ProxyMessageKind.BatchOutput"/> frames follow for the current <see cref="ProxyMessageKind.BatchInput"/>.</summary>
    public const ushort FrameFlagMoreFrames = 0x0001;

    private static readonly long[] ScaleDivisors =
    [
        10_000_000L, // scale 0 -> 1 s
        1_000_000L,  // scale 1 -> 100 ms
        100_000L,    // scale 2 -> 10 ms
        10_000L,     // scale 3 -> 1 ms
        1_000L,      // scale 4 -> 100 us
        100L,        // scale 5 -> 10 us
        10L,         // scale 6 -> 1 us
        1L,          // scale 7 -> 100 ns
    ];

    /// <summary>Writes a length-prefixed binary proxy frame to <paramref name="stream"/>.</summary>
    public static void WriteFrame(Stream stream, ProxyMessageKind kind, ReadOnlySpan<byte> payload, ushort flags = 0)
    {
        ArgumentNullException.ThrowIfNull(stream);
        if (payload.Length > MaxFramePayloadBytes)
        {
            throw new InvalidDataException($"Proxy frame payload ({payload.Length} bytes) exceeds maximum of {MaxFramePayloadBytes} bytes.");
        }

        Span<byte> header = stackalloc byte[FrameHeaderBytes];
        BinaryPrimitives.WriteUInt32LittleEndian(header[0..4], FrameMagic);
        header[4] = ProtocolVersion;
        header[5] = (byte)kind;
        BinaryPrimitives.WriteUInt16LittleEndian(header[6..8], flags);
        BinaryPrimitives.WriteInt32LittleEndian(header[8..12], payload.Length);
        stream.Write(header);
        if (!payload.IsEmpty)
        {
            stream.Write(payload);
        }
        stream.Flush();
    }

    /// <summary>Asynchronously writes a length-prefixed binary proxy frame to <paramref name="stream"/>.</summary>
    public static async Task WriteFrameAsync(
        Stream stream,
        ProxyMessageKind kind,
        ReadOnlyMemory<byte> payload,
        ushort flags = 0,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(stream);
        if (payload.Length > MaxFramePayloadBytes)
        {
            throw new InvalidDataException($"Proxy frame payload ({payload.Length} bytes) exceeds maximum of {MaxFramePayloadBytes} bytes.");
        }

        var header = new byte[FrameHeaderBytes];
        BinaryPrimitives.WriteUInt32LittleEndian(header.AsSpan(0, 4), FrameMagic);
        header[4] = ProtocolVersion;
        header[5] = (byte)kind;
        BinaryPrimitives.WriteUInt16LittleEndian(header.AsSpan(6, 2), flags);
        BinaryPrimitives.WriteInt32LittleEndian(header.AsSpan(8, 4), payload.Length);
        await stream.WriteAsync(header, cancellationToken).ConfigureAwait(false);
        if (!payload.IsEmpty)
        {
            await stream.WriteAsync(payload, cancellationToken).ConfigureAwait(false);
        }
        await stream.FlushAsync(cancellationToken).ConfigureAwait(false);
    }

    /// <summary>Reads a single binary proxy frame from <paramref name="stream"/>, returning <see langword="null"/> on clean EOF.</summary>
    public static (ProxyMessageKind Kind, ushort Flags, byte[] Payload)? ReadFrame(Stream stream)
    {
        ArgumentNullException.ThrowIfNull(stream);
        var header = new byte[FrameHeaderBytes];
        var read = ReadExactOrEof(stream, header, FrameHeaderBytes);
        if (read == 0) return null;
        if (read < FrameHeaderBytes)
        {
            throw new EndOfStreamException("Truncated proxy frame header.");
        }

        var (kind, flags, length) = ParseHeader(header);
        var payload = length == 0 ? [] : new byte[length];
        if (length > 0)
        {
            var bodyRead = ReadExactOrEof(stream, payload, length);
            if (bodyRead < length)
            {
                throw new EndOfStreamException($"Truncated proxy frame payload (expected {length} bytes, got {bodyRead}).");
            }
        }
        return (kind, flags, payload);
    }

    /// <summary>Asynchronously reads a single binary proxy frame from <paramref name="stream"/>, returning <see langword="null"/> on clean EOF.</summary>
    public static async Task<(ProxyMessageKind Kind, ushort Flags, byte[] Payload)?> ReadFrameAsync(
        Stream stream,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(stream);
        var header = new byte[FrameHeaderBytes];
        var read = await ReadExactOrEofAsync(stream, header, FrameHeaderBytes, cancellationToken).ConfigureAwait(false);
        if (read == 0) return null;
        if (read < FrameHeaderBytes)
        {
            throw new EndOfStreamException("Truncated proxy frame header.");
        }

        var (kind, flags, length) = ParseHeader(header);
        var payload = length == 0 ? [] : new byte[length];
        if (length > 0)
        {
            var bodyRead = await ReadExactOrEofAsync(stream, payload, length, cancellationToken).ConfigureAwait(false);
            if (bodyRead < length)
            {
                throw new EndOfStreamException($"Truncated proxy frame payload (expected {length} bytes, got {bodyRead}).");
            }
        }
        return (kind, flags, payload);
    }

    /// <summary>Encodes a batch of SSIS rows and their column schema into deterministic little-endian binary bytes.</summary>
    public static byte[] EncodeBatch(
        IReadOnlyList<SsisColumnSchema> schema,
        IReadOnlyList<SsisRow> rows,
        bool endOfRowset = false)
    {
        ArgumentNullException.ThrowIfNull(schema);
        ArgumentNullException.ThrowIfNull(rows);
        if (schema.Count > MaxColumns)
        {
            throw new InvalidDataException($"Column count {schema.Count} exceeds maximum of {MaxColumns}.");
        }
        if (rows.Count > MaxRowsPerBatch)
        {
            throw new InvalidDataException($"Row count {rows.Count} exceeds maximum of {MaxRowsPerBatch}.");
        }

        using var ms = new MemoryStream(Math.Max(256, rows.Count * Math.Max(16, schema.Count * 8)));
        using var writer = new BinaryWriter(ms, Encoding.UTF8, leaveOpen: true);

        writer.Write(ProtocolVersion);
        writer.Write((byte)(endOfRowset ? 1 : 0));
        writer.Write(schema.Count);
        writer.Write(rows.Count);

        for (var c = 0; c < schema.Count; c++)
        {
            var col = schema[c];
            writer.Write(col.Index);
            writer.Write(col.LineageId);
            writer.Write((ushort)col.DataType);
            writer.Write(col.Length);
            writer.Write(col.Precision);
            writer.Write(col.Scale);
            writer.Write(col.CodePage);
            writer.Write((byte)(col.IsReadOnly ? 1 : 0));
            WriteUtf8String(writer, col.Name);
        }

        var bitmapLength = (schema.Count + 7) >> 3;
        var bitmap = bitmapLength == 0 ? [] : new byte[bitmapLength];

        for (var r = 0; r < rows.Count; r++)
        {
            var row = rows[r];
            writer.Write(row.DirectedOutputId);
            writer.Write(row.ErrorCode);
            writer.Write(row.ErrorColumn);

            Array.Clear(bitmap, 0, bitmap.Length);
            for (var c = 0; c < schema.Count; c++)
            {
                if (row.IsNull(c))
                {
                    bitmap[c >> 3] |= (byte)(1 << (c & 7));
                }
            }
            if (bitmap.Length > 0)
            {
                writer.Write(bitmap);
            }

            for (var c = 0; c < schema.Count; c++)
            {
                if (row.IsNull(c)) continue;
                WriteCell(writer, schema[c], row[c]!);
            }
        }

        writer.Flush();
        return ms.ToArray();
    }

    /// <summary>Decodes deterministic binary batch bytes produced by <see cref="EncodeBatch"/>.</summary>
    public static SsisRowBatch DecodeBatch(ReadOnlySpan<byte> payload)
    {
        return DecodeBatch<SsisRow>(payload);
    }

    /// <summary>Decodes deterministic binary batch bytes into strongly-typed <typeparamref name="TRow"/> instances.</summary>
    public static (IReadOnlyList<SsisColumnSchema> Schema, List<TRow> Rows, bool EndOfRowset) DecodeBatchTyped<TRow>(ReadOnlySpan<byte> payload)
        where TRow : SsisRow, new()
    {
        using var ms = new MemoryStream(payload.ToArray(), writable: false);
        using var reader = new BinaryReader(ms, Encoding.UTF8, leaveOpen: true);

        var version = reader.ReadByte();
        if (version != ProtocolVersion)
        {
            throw new InvalidDataException($"Unsupported SSIS batch version {version} (expected {ProtocolVersion}).");
        }
        var endOfRowset = reader.ReadByte() != 0;
        var columnCount = reader.ReadInt32();
        var rowCount = reader.ReadInt32();

        if (columnCount < 0 || columnCount > MaxColumns)
        {
            throw new InvalidDataException($"Invalid column count {columnCount}.");
        }
        if (rowCount < 0 || rowCount > MaxRowsPerBatch)
        {
            throw new InvalidDataException($"Invalid row count {rowCount}.");
        }

        var schema = new SsisColumnSchema[columnCount];
        for (var c = 0; c < columnCount; c++)
        {
            var index = reader.ReadInt32();
            var lineageId = reader.ReadInt32();
            var dataType = (SsisDataType)reader.ReadUInt16();
            var length = reader.ReadInt32();
            var precision = reader.ReadInt32();
            var scale = reader.ReadInt32();
            var codePage = reader.ReadInt32();
            var isReadOnly = reader.ReadByte() != 0;
            var name = ReadUtf8String(reader);
            schema[c] = new SsisColumnSchema(index, name, lineageId, dataType, length, precision, scale, codePage, isReadOnly);
        }

        var nameMap = SsisRow.BuildNameMap(schema);
        var bitmapLength = (columnCount + 7) >> 3;
        var rows = new List<TRow>(rowCount);

        for (var r = 0; r < rowCount; r++)
        {
            var row = new TRow();
            row.Bind(schema, nameMap);

            var directedOutputId = reader.ReadInt32();
            var errorCode = reader.ReadInt32();
            var errorColumn = reader.ReadInt32();
            row.SetRoutingRaw(directedOutputId, errorCode, errorColumn);

            var bitmap = bitmapLength == 0 ? [] : reader.ReadBytes(bitmapLength);
            if (bitmap.Length < bitmapLength)
            {
                throw new EndOfStreamException("Truncated NULL bitmap in SSIS batch.");
            }

            for (var c = 0; c < columnCount; c++)
            {
                var isNull = (bitmap[c >> 3] & (1 << (c & 7))) != 0;
                if (isNull)
                {
                    row.SetNull(c);
                }
                else
                {
                    row[c] = ReadCell(reader, schema[c]);
                }
            }

            rows.Add(row);
        }

        if (ms.Position != ms.Length)
        {
            throw new InvalidDataException($"Trailing bytes ({ms.Length - ms.Position}) at end of SSIS batch payload.");
        }

        return (schema, rows, endOfRowset);
    }

    private static SsisRowBatch DecodeBatch<TRow>(ReadOnlySpan<byte> payload) where TRow : SsisRow, new()
    {
        var (schema, rows, endOfRowset) = DecodeBatchTyped<TRow>(payload);
        return new SsisRowBatch(schema, rows.Cast<SsisRow>().ToArray(), endOfRowset);
    }

    /// <summary>Truncates 100-ns ticks to the requested SQL/SSIS fractional scale (0..7).</summary>
    public static long TruncateTicksToScale(long ticks, int scale)
    {
        var clamped = Math.Clamp(scale, 0, 7);
        var divisor = ScaleDivisors[clamped];
        return (ticks / divisor) * divisor;
    }

    private static void WriteCell(BinaryWriter writer, SsisColumnSchema col, object value)
    {
        switch (col.DataType)
        {
            case SsisDataType.DT_EMPTY:
            case SsisDataType.DT_NULL:
                break;
            case SsisDataType.DT_BOOL:
                writer.Write((byte)(Convert.ToBoolean(value) ? 1 : 0));
                break;
            case SsisDataType.DT_I1:
                writer.Write(Convert.ToSByte(value));
                break;
            case SsisDataType.DT_UI1:
                writer.Write(Convert.ToByte(value));
                break;
            case SsisDataType.DT_I2:
                writer.Write(Convert.ToInt16(value));
                break;
            case SsisDataType.DT_UI2:
                writer.Write(Convert.ToUInt16(value));
                break;
            case SsisDataType.DT_I4:
                writer.Write(Convert.ToInt32(value));
                break;
            case SsisDataType.DT_UI4:
                writer.Write(Convert.ToUInt32(value));
                break;
            case SsisDataType.DT_I8:
                writer.Write(Convert.ToInt64(value));
                break;
            case SsisDataType.DT_UI8:
                writer.Write(Convert.ToUInt64(value));
                break;
            case SsisDataType.DT_R4:
                writer.Write(Convert.ToSingle(value));
                break;
            case SsisDataType.DT_R8:
                writer.Write(Convert.ToDouble(value));
                break;
            case SsisDataType.DT_CY:
                writer.Write(decimal.ToOACurrency(Convert.ToDecimal(value)));
                break;
            case SsisDataType.DT_DECIMAL:
            case SsisDataType.DT_NUMERIC:
            {
                var dec = Convert.ToDecimal(value);
                var bits = decimal.GetBits(dec);
                writer.Write(bits[0]);
                writer.Write(bits[1]);
                writer.Write(bits[2]);
                writer.Write(bits[3]);
                break;
            }
            case SsisDataType.DT_GUID:
            {
                var guid = value is Guid g ? g : Guid.Parse(value.ToString()!);
                writer.Write(guid.ToByteArray());
                break;
            }
            case SsisDataType.DT_DATE:
            {
                var dt = Convert.ToDateTime(value);
                writer.Write(dt.ToOADate());
                break;
            }
            case SsisDataType.DT_FILETIME:
            {
                var fileTime = value is long ft ? ft : Convert.ToDateTime(value).ToUniversalTime().ToFileTimeUtc();
                writer.Write(fileTime);
                break;
            }
            case SsisDataType.DT_DBDATE:
            {
                if (value is DateOnly dateOnly)
                {
                    writer.Write(dateOnly.Year);
                    writer.Write((byte)dateOnly.Month);
                    writer.Write((byte)dateOnly.Day);
                }
                else
                {
                    var dt = Convert.ToDateTime(value);
                    writer.Write(dt.Year);
                    writer.Write((byte)dt.Month);
                    writer.Write((byte)dt.Day);
                }
                break;
            }
            case SsisDataType.DT_DBTIME:
            {
                var ts = value is TimeSpan span ? span : TimeSpan.Parse(value.ToString()!);
                writer.Write((byte)ts.Hours);
                writer.Write((byte)ts.Minutes);
                writer.Write((byte)ts.Seconds);
                break;
            }
            case SsisDataType.DT_DBTIME2:
            {
                var ts = value is TimeSpan span ? span : TimeSpan.Parse(value.ToString()!);
                var scale = (byte)Math.Clamp(col.Scale, 0, 7);
                writer.Write(TruncateTicksToScale(ts.Ticks, scale));
                writer.Write(scale);
                break;
            }
            case SsisDataType.DT_DBTIMESTAMP:
            {
                var dt = Convert.ToDateTime(value);
                writer.Write(dt.Ticks);
                break;
            }
            case SsisDataType.DT_DBTIMESTAMP2:
            {
                var dt = Convert.ToDateTime(value);
                var scale = (byte)Math.Clamp(col.Scale, 0, 7);
                writer.Write(TruncateTicksToScale(dt.Ticks, scale));
                writer.Write(scale);
                break;
            }
            case SsisDataType.DT_DBTIMESTAMPOFFSET:
            {
                var dto = value is DateTimeOffset o ? o : new DateTimeOffset(Convert.ToDateTime(value));
                var scale = (byte)Math.Clamp(col.Scale, 0, 7);
                writer.Write(TruncateTicksToScale(dto.Ticks, scale));
                writer.Write((short)dto.Offset.TotalMinutes);
                writer.Write(scale);
                break;
            }
            case SsisDataType.DT_STR:
            case SsisDataType.DT_TEXT:
            {
                var codePage = col.CodePage <= 0 ? SsisCodePages.Windows1252 : col.CodePage;
                var bytes = value is byte[] rawBytes ? rawBytes : SsisCodePages.Encode(value.ToString() ?? string.Empty, codePage);
                ValidateCellLength(bytes.Length);
                writer.Write(codePage);
                writer.Write(bytes.Length);
                writer.Write(bytes);
                break;
            }
            case SsisDataType.DT_WSTR:
            case SsisDataType.DT_BSTR:
            case SsisDataType.DT_NTEXT:
            {
                var str = value.ToString() ?? string.Empty;
                var bytes = Encoding.Unicode.GetBytes(str);
                ValidateCellLength(bytes.Length);
                writer.Write(bytes.Length);
                writer.Write(bytes);
                break;
            }
            case SsisDataType.DT_BYTES:
            case SsisDataType.DT_IMAGE:
            {
                var bytes = (byte[])value;
                ValidateCellLength(bytes.Length);
                writer.Write(bytes.Length);
                writer.Write(bytes);
                break;
            }
            default:
                throw new InvalidDataException($"Unsupported SSIS DataType '{col.DataType}'.");
        }
    }

    private static object? ReadCell(BinaryReader reader, SsisColumnSchema col)
    {
        switch (col.DataType)
        {
            case SsisDataType.DT_EMPTY:
            case SsisDataType.DT_NULL:
                return null;
            case SsisDataType.DT_BOOL:
                return reader.ReadByte() != 0;
            case SsisDataType.DT_I1:
                return reader.ReadSByte();
            case SsisDataType.DT_UI1:
                return reader.ReadByte();
            case SsisDataType.DT_I2:
                return reader.ReadInt16();
            case SsisDataType.DT_UI2:
                return reader.ReadUInt16();
            case SsisDataType.DT_I4:
                return reader.ReadInt32();
            case SsisDataType.DT_UI4:
                return reader.ReadUInt32();
            case SsisDataType.DT_I8:
                return reader.ReadInt64();
            case SsisDataType.DT_UI8:
                return reader.ReadUInt64();
            case SsisDataType.DT_R4:
                return reader.ReadSingle();
            case SsisDataType.DT_R8:
                return reader.ReadDouble();
            case SsisDataType.DT_CY:
                return decimal.FromOACurrency(reader.ReadInt64());
            case SsisDataType.DT_DECIMAL:
            case SsisDataType.DT_NUMERIC:
            {
                var b0 = reader.ReadInt32();
                var b1 = reader.ReadInt32();
                var b2 = reader.ReadInt32();
                var b3 = reader.ReadInt32();
                return new decimal([b0, b1, b2, b3]);
            }
            case SsisDataType.DT_GUID:
            {
                var bytes = reader.ReadBytes(16);
                if (bytes.Length < 16) throw new EndOfStreamException("Truncated DT_GUID value.");
                return new Guid(bytes);
            }
            case SsisDataType.DT_DATE:
                return DateTime.FromOADate(reader.ReadDouble());
            case SsisDataType.DT_FILETIME:
                return DateTime.FromFileTimeUtc(reader.ReadInt64());
            case SsisDataType.DT_DBDATE:
            {
                var year = reader.ReadInt32();
                var month = reader.ReadByte();
                var day = reader.ReadByte();
                return new DateTime(year, month, day, 0, 0, 0, DateTimeKind.Unspecified);
            }
            case SsisDataType.DT_DBTIME:
            {
                var hour = reader.ReadByte();
                var minute = reader.ReadByte();
                var second = reader.ReadByte();
                return new TimeSpan(hour, minute, second);
            }
            case SsisDataType.DT_DBTIME2:
            {
                var ticks = reader.ReadInt64();
                var scale = reader.ReadByte();
                return new TimeSpan(TruncateTicksToScale(ticks, scale));
            }
            case SsisDataType.DT_DBTIMESTAMP:
                return new DateTime(reader.ReadInt64(), DateTimeKind.Unspecified);
            case SsisDataType.DT_DBTIMESTAMP2:
            {
                var ticks = reader.ReadInt64();
                var scale = reader.ReadByte();
                return new DateTime(TruncateTicksToScale(ticks, scale), DateTimeKind.Unspecified);
            }
            case SsisDataType.DT_DBTIMESTAMPOFFSET:
            {
                var ticks = reader.ReadInt64();
                var offsetMinutes = reader.ReadInt16();
                var scale = reader.ReadByte();
                return new DateTimeOffset(TruncateTicksToScale(ticks, scale), TimeSpan.FromMinutes(offsetMinutes));
            }
            case SsisDataType.DT_STR:
            case SsisDataType.DT_TEXT:
            {
                var codePage = reader.ReadInt32();
                var len = reader.ReadInt32();
                ValidateCellLength(len);
                var bytes = len == 0 ? [] : reader.ReadBytes(len);
                if (bytes.Length < len) throw new EndOfStreamException("Truncated DT_STR/DT_TEXT payload.");
                return SsisCodePages.Decode(bytes, codePage);
            }
            case SsisDataType.DT_WSTR:
            case SsisDataType.DT_BSTR:
            case SsisDataType.DT_NTEXT:
            {
                var len = reader.ReadInt32();
                ValidateCellLength(len);
                var bytes = len == 0 ? [] : reader.ReadBytes(len);
                if (bytes.Length < len) throw new EndOfStreamException("Truncated DT_WSTR/DT_NTEXT payload.");
                return Encoding.Unicode.GetString(bytes);
            }
            case SsisDataType.DT_BYTES:
            case SsisDataType.DT_IMAGE:
            {
                var len = reader.ReadInt32();
                ValidateCellLength(len);
                var bytes = len == 0 ? [] : reader.ReadBytes(len);
                if (bytes.Length < len) throw new EndOfStreamException("Truncated DT_BYTES/DT_IMAGE payload.");
                return bytes;
            }
            default:
                throw new InvalidDataException($"Unsupported SSIS DataType '{col.DataType}'.");
        }
    }

    private static (ProxyMessageKind Kind, ushort Flags, int Length) ParseHeader(ReadOnlySpan<byte> header)
    {
        var magic = BinaryPrimitives.ReadUInt32LittleEndian(header[0..4]);
        if (magic != FrameMagic)
        {
            throw new InvalidDataException($"Invalid proxy frame magic 0x{magic:X8}.");
        }
        var version = header[4];
        if (version != ProtocolVersion)
        {
            throw new InvalidDataException($"Unsupported proxy protocol version {version}.");
        }
        var kind = (ProxyMessageKind)header[5];
        var flags = BinaryPrimitives.ReadUInt16LittleEndian(header[6..8]);
        var length = BinaryPrimitives.ReadInt32LittleEndian(header[8..12]);
        if (length < 0 || length > MaxFramePayloadBytes)
        {
            throw new InvalidDataException($"Invalid proxy frame payload length {length}.");
        }
        return (kind, flags, length);
    }

    private static void ValidateCellLength(int length)
    {
        if (length < 0 || length > MaxCellBytes)
        {
            throw new InvalidDataException($"Cell length {length} exceeds allowed range [0, {MaxCellBytes}].");
        }
    }

    private static void WriteUtf8String(BinaryWriter writer, string value)
    {
        var bytes = Encoding.UTF8.GetBytes(value ?? string.Empty);
        writer.Write(bytes.Length);
        writer.Write(bytes);
    }

    private static string ReadUtf8String(BinaryReader reader)
    {
        var len = reader.ReadInt32();
        if (len < 0 || len > 65_536)
        {
            throw new InvalidDataException($"Invalid UTF-8 string length {len} in batch schema.");
        }
        if (len == 0) return string.Empty;
        var bytes = reader.ReadBytes(len);
        if (bytes.Length < len) throw new EndOfStreamException("Truncated UTF-8 string in batch schema.");
        return Encoding.UTF8.GetString(bytes);
    }

    private static int ReadExactOrEof(Stream stream, byte[] buffer, int count)
    {
        var total = 0;
        while (total < count)
        {
            var n = stream.Read(buffer, total, count - total);
            if (n == 0) return total;
            total += n;
        }
        return total;
    }

    private static async Task<int> ReadExactOrEofAsync(Stream stream, byte[] buffer, int count, CancellationToken ct)
    {
        var total = 0;
        while (total < count)
        {
            var n = await stream.ReadAsync(buffer.AsMemory(total, count - total), ct).ConfigureAwait(false);
            if (n == 0) return total;
            total += n;
        }
        return total;
    }
}
