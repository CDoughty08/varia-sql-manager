using System;
using System.Collections.Generic;
using System.IO;
using System.Text;

namespace Varia.Ssis.ScriptProxyShim
{
    /// <summary>Wire-compatible <c>net472</c> mirror of <c>Varia.Ssis.ScriptSdk.SsisDataType</c>.</summary>
    public enum ShimDataType : ushort
    {
        DT_EMPTY = 0,
        DT_NULL = 1,
        DT_I2 = 2,
        DT_I4 = 3,
        DT_R4 = 4,
        DT_R8 = 5,
        DT_CY = 6,
        DT_DATE = 7,
        DT_BSTR = 8,
        DT_BOOL = 11,
        DT_DECIMAL = 14,
        DT_I1 = 16,
        DT_UI1 = 17,
        DT_UI2 = 18,
        DT_UI4 = 19,
        DT_I8 = 20,
        DT_UI8 = 21,
        DT_FILETIME = 64,
        DT_GUID = 72,
        DT_BYTES = 128,
        DT_STR = 129,
        DT_WSTR = 130,
        DT_NUMERIC = 131,
        DT_DBDATE = 133,
        DT_DBTIME = 134,
        DT_DBTIMESTAMP = 135,
        DT_DBTIME2 = 145,
        DT_DBTIMESTAMPOFFSET = 146,
        DT_IMAGE = 301,
        DT_TEXT = 302,
        DT_NTEXT = 303,
        DT_DBTIMESTAMP2 = 304,
    }

    public enum ShimMessageKind : byte
    {
        Hello = 1,
        HelloAck = 2,
        ExecuteTask = 3,
        TaskResult = 4,
        ComponentPreExecute = 5,
        BatchInput = 6,
        BatchOutput = 7,
        SourcePull = 8,
        ComponentPostExecute = 9,
        Ack = 10,
        DebuggerWait = 11,
        Error = 12,
        Shutdown = 13,
    }

    public sealed class ShimColumnSchema
    {
        public ShimColumnSchema(
            int index,
            string name,
            int lineageId,
            ShimDataType dataType,
            int length = 0,
            int precision = 0,
            int scale = 0,
            int codePage = 1252,
            bool isReadOnly = false)
        {
            Index = index;
            Name = name ?? string.Empty;
            LineageId = lineageId;
            DataType = dataType;
            Length = length;
            Precision = precision;
            Scale = scale;
            CodePage = codePage;
            IsReadOnly = isReadOnly;
        }

        public int Index { get; }
        public string Name { get; }
        public int LineageId { get; }
        public ShimDataType DataType { get; }
        public int Length { get; }
        public int Precision { get; }
        public int Scale { get; }
        public int CodePage { get; }
        public bool IsReadOnly { get; }
    }

    public sealed class ShimRow
    {
        public object?[] Values { get; }
        public bool[] Nulls { get; }
        public int DirectedOutputId { get; set; }
        public int ErrorCode { get; set; }
        public int ErrorColumn { get; set; }

        public ShimRow(int columnCount)
        {
            Values = new object?[columnCount];
            Nulls = new bool[columnCount];
            for (var i = 0; i < columnCount; i++) Nulls[i] = true;
        }

        public void SetValue(int index, object? value)
        {
            if (value == null || value is DBNull)
            {
                Nulls[index] = true;
                Values[index] = null;
            }
            else
            {
                Nulls[index] = false;
                Values[index] = value;
            }
        }
    }

    /// <summary>
    /// Abstraction over SSIS <c>PipelineBuffer</c> so <c>Varia.Ssis.ScriptProxyShim</c> compiles with
    /// ZERO <c>Microsoft.SqlServer.*</c> references while generated <c>ComponentProxy.g.cs</c> bridges
    /// real SSIS buffers cleanly at 10,000 rows per IPC batch.
    /// </summary>
    public interface ISsisPipelineBufferAdapter
    {
        IReadOnlyList<ShimColumnSchema> Schema { get; }
        bool NextRow();
        bool EndOfRowset { get; }
        bool IsNull(int columnIndex);
        object? GetValue(int columnIndex);
        void SetValue(int columnIndex, object? value);
        void SetNull(int columnIndex);
        void DirectRow(int outputId);
        void DirectRowToError(int errorCode, int errorColumn, int errorOutputId);
        void AddRow();
        void SetEndOfRowset();
    }

    /// <summary>
    /// Extension of <see cref="ISsisPipelineBufferAdapter"/> for synchronous SSIS Data Flow transforms where
    /// input and output share a single in-place <c>PipelineBuffer</c> seekable via <see cref="CurrentRow"/>.
    /// </summary>
    public interface ISsisSynchronousBufferAdapter : ISsisPipelineBufferAdapter
    {
        int CurrentRow { get; set; }
    }

    /// <summary>
    /// Wire-compatible <c>net472</c> binary codec and 10,000-row <c>PipelineBuffer</c> batch bridge.
    /// </summary>
    public static class ProxyBatchCodec
    {
        public const uint FrameMagic = 0x42505356; // 'V','S','P','B'
        public const byte ProtocolVersion = 1;
        public const int FrameHeaderBytes = 12;
        public const int DefaultBatchSize = 10_000;
        public const int MaxFramePayloadBytes = 64 * 1024 * 1024;
        public const int MaxColumns = 4096;
        public const int MaxRowsPerBatch = 100_000;
        public const int MaxCellBytes = 32 * 1024 * 1024;
        public const ushort FrameFlagMoreFrames = 0x0001;

        private static readonly long[] ScaleDivisors =
        {
            10_000_000L, 1_000_000L, 100_000L, 10_000L, 1_000L, 100L, 10L, 1L,
        };

        private static readonly char[] Cp1252High =
        {
            '\u20AC', '\u0081', '\u201A', '\u0192', '\u201E', '\u2026', '\u2020', '\u2021',
            '\u02C6', '\u2030', '\u0160', '\u2039', '\u0152', '\u008D', '\u017D', '\u008F',
            '\u0090', '\u2018', '\u2019', '\u201C', '\u201D', '\u2022', '\u2013', '\u2014',
            '\u02DC', '\u2122', '\u0161', '\u203A', '\u0153', '\u009D', '\u017E', '\u0178',
        };

        private static readonly Dictionary<char, byte> Cp1252Reverse = BuildCp1252Reverse();

        private static Dictionary<char, byte> BuildCp1252Reverse()
        {
            var map = new Dictionary<char, byte>(32);
            for (var i = 0; i < Cp1252High.Length; i++) map[Cp1252High[i]] = (byte)(0x80 + i);
            return map;
        }

        public static void WriteFrame(Stream stream, ShimMessageKind kind, byte[] payload, ushort flags = 0)
        {
            if (stream == null) throw new ArgumentNullException(nameof(stream));
            if (payload == null) payload = Array.Empty<byte>();
            if (payload.Length > MaxFramePayloadBytes)
            {
                throw new InvalidDataException($"Frame payload {payload.Length} exceeds limit {MaxFramePayloadBytes}.");
            }

            var header = new byte[FrameHeaderBytes];
            WriteUInt32LE(header, 0, FrameMagic);
            header[4] = ProtocolVersion;
            header[5] = (byte)kind;
            WriteUInt16LE(header, 6, flags);
            WriteInt32LE(header, 8, payload.Length);
            stream.Write(header, 0, header.Length);
            if (payload.Length > 0) stream.Write(payload, 0, payload.Length);
            stream.Flush();
        }

        public static bool TryReadFrame(Stream stream, out ShimMessageKind kind, out ushort flags, out byte[] payload)
        {
            kind = 0;
            flags = 0;
            payload = Array.Empty<byte>();
            var header = new byte[FrameHeaderBytes];
            var read = ReadExactOrEof(stream, header, FrameHeaderBytes);
            if (read == 0) return false;
            if (read < FrameHeaderBytes) throw new EndOfStreamException("Truncated proxy frame header.");

            var magic = ReadUInt32LE(header, 0);
            if (magic != FrameMagic) throw new InvalidDataException($"Invalid proxy frame magic 0x{magic:X8}.");
            if (header[4] != ProtocolVersion) throw new InvalidDataException($"Unsupported proxy protocol version {header[4]}.");
            kind = (ShimMessageKind)header[5];
            flags = ReadUInt16LE(header, 6);
            var len = ReadInt32LE(header, 8);
            if (len < 0 || len > MaxFramePayloadBytes) throw new InvalidDataException($"Invalid proxy frame length {len}.");
            if (len > 0)
            {
                payload = new byte[len];
                if (ReadExactOrEof(stream, payload, len) < len)
                {
                    throw new EndOfStreamException("Truncated proxy frame payload.");
                }
            }
            return true;
        }

        public static byte[] EncodeBatch(IReadOnlyList<ShimColumnSchema> schema, IReadOnlyList<ShimRow> rows, bool endOfRowset = false)
        {
            if (schema == null) throw new ArgumentNullException(nameof(schema));
            if (rows == null) throw new ArgumentNullException(nameof(rows));
            if (schema.Count > MaxColumns)
            {
                throw new ArgumentOutOfRangeException(nameof(schema), $"Column count {schema.Count} exceeds limit {MaxColumns}.");
            }
            if (rows.Count > MaxRowsPerBatch)
            {
                throw new ArgumentOutOfRangeException(nameof(rows), $"Row count {rows.Count} exceeds limit {MaxRowsPerBatch}.");
            }
            using (var ms = new MemoryStream(Math.Max(256, rows.Count * Math.Max(16, schema.Count * 8))))
            using (var writer = new BinaryWriter(ms, Encoding.UTF8, leaveOpen: true))
            {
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
                    var nameBytes = Encoding.UTF8.GetBytes(col.Name);
                    writer.Write(nameBytes.Length);
                    writer.Write(nameBytes);
                }

                var bitmapLen = (schema.Count + 7) >> 3;
                var bitmap = bitmapLen == 0 ? Array.Empty<byte>() : new byte[bitmapLen];

                for (var r = 0; r < rows.Count; r++)
                {
                    var row = rows[r];
                    writer.Write(row.DirectedOutputId);
                    writer.Write(row.ErrorCode);
                    writer.Write(row.ErrorColumn);

                    Array.Clear(bitmap, 0, bitmap.Length);
                    for (var c = 0; c < schema.Count; c++)
                    {
                        if (row.Nulls[c]) bitmap[c >> 3] |= (byte)(1 << (c & 7));
                    }
                    if (bitmap.Length > 0) writer.Write(bitmap);

                    for (var c = 0; c < schema.Count; c++)
                    {
                        if (row.Nulls[c]) continue;
                        WriteCell(writer, schema[c], row.Values[c]!);
                    }
                }

                writer.Flush();
                return ms.ToArray();
            }
        }

        public static void DecodeBatch(
            byte[] payload,
            out ShimColumnSchema[] schema,
            out List<ShimRow> rows,
            out bool endOfRowset)
        {
            using (var ms = new MemoryStream(payload, writable: false))
            using (var reader = new BinaryReader(ms, Encoding.UTF8, leaveOpen: true))
            {
                var ver = reader.ReadByte();
                if (ver != ProtocolVersion) throw new InvalidDataException($"Unsupported batch version {ver}.");
                endOfRowset = reader.ReadByte() != 0;
                var colCount = reader.ReadInt32();
                var rowCount = reader.ReadInt32();
                if (colCount < 0 || colCount > MaxColumns) throw new InvalidDataException($"Invalid column count {colCount}.");
                if (rowCount < 0 || rowCount > MaxRowsPerBatch) throw new InvalidDataException($"Invalid row count {rowCount}.");

                schema = new ShimColumnSchema[colCount];
                for (var c = 0; c < colCount; c++)
                {
                    var idx = reader.ReadInt32();
                    var lin = reader.ReadInt32();
                    var dt = (ShimDataType)reader.ReadUInt16();
                    var len = reader.ReadInt32();
                    var prec = reader.ReadInt32();
                    var scale = reader.ReadInt32();
                    var cp = reader.ReadInt32();
                    var ro = reader.ReadByte() != 0;
                    var nameLen = reader.ReadInt32();
                    if (nameLen < 0 || nameLen > 65_536) throw new InvalidDataException($"Invalid column name length {nameLen}.");
                    string name;
                    if (nameLen == 0)
                    {
                        name = string.Empty;
                    }
                    else
                    {
                        var nameBytes = reader.ReadBytes(nameLen);
                        if (nameBytes.Length < nameLen)
                        {
                            throw new EndOfStreamException("Truncated column name in batch header.");
                        }
                        name = Encoding.UTF8.GetString(nameBytes);
                    }
                    schema[c] = new ShimColumnSchema(idx, name, lin, dt, len, prec, scale, cp, ro);
                }

                var bitmapLen = (colCount + 7) >> 3;
                rows = new List<ShimRow>(rowCount);
                for (var r = 0; r < rowCount; r++)
                {
                    var row = new ShimRow(colCount)
                    {
                        DirectedOutputId = reader.ReadInt32(),
                        ErrorCode = reader.ReadInt32(),
                        ErrorColumn = reader.ReadInt32(),
                    };
                    var bitmap = bitmapLen == 0 ? Array.Empty<byte>() : reader.ReadBytes(bitmapLen);
                    if (bitmap.Length < bitmapLen) throw new EndOfStreamException("Truncated NULL bitmap.");
                    for (var c = 0; c < colCount; c++)
                    {
                        if ((bitmap[c >> 3] & (1 << (c & 7))) != 0)
                        {
                            row.Nulls[c] = true;
                            row.Values[c] = null;
                        }
                        else
                        {
                            row.SetValue(c, ReadCell(reader, schema[c]));
                        }
                    }
                    rows.Add(row);
                }

                if (ms.Position != ms.Length)
                {
                    throw new InvalidDataException("Trailing bytes at end of batch payload.");
                }
            }
        }

        /// <summary>
        /// Streams rows from <paramref name="input"/> in chunks of <paramref name="batchSize"/> (default 10,000 rows),
        /// sends each chunk over <paramref name="pipeStream"/>, and writes returned rows to <paramref name="output"/>.
        /// </summary>
        public static long PumpBatches(
            Stream pipeStream,
            ISsisPipelineBufferAdapter input,
            ISsisPipelineBufferAdapter? output,
            int batchSize = DefaultBatchSize)
        {
            var effectiveBatchSize = Math.Max(1, Math.Min(batchSize, MaxRowsPerBatch));
            var schema = input.Schema;
            var batch = new List<ShimRow>(Math.Min(effectiveBatchSize, 1024));
            long totalRows = 0;

            while (input.NextRow())
            {
                var row = new ShimRow(schema.Count);
                for (var c = 0; c < schema.Count; c++)
                {
                    if (!input.IsNull(c))
                    {
                        row.SetValue(c, input.GetValue(c));
                    }
                }
                batch.Add(row);
                totalRows++;

                if (batch.Count >= effectiveBatchSize)
                {
                    FlushBatchToPipe(pipeStream, schema, batch, endOfRowset: false, output);
                    batch.Clear();
                }
            }

            if (batch.Count > 0 || input.EndOfRowset)
            {
                FlushBatchToPipe(pipeStream, schema, batch, endOfRowset: input.EndOfRowset, output);
                batch.Clear();
            }

            if (input.EndOfRowset && output != null)
            {
                output.SetEndOfRowset();
            }

            return totalRows;
        }

        /// <summary>
        /// Streams rows from a synchronous SSIS <c>PipelineBuffer</c> in chunks of <paramref name="batchSize"/>,
        /// sends each chunk to the Tier B worker, and applies writable column mutations and DirectRow routing
        /// back in-place using <see cref="ISsisSynchronousBufferAdapter.CurrentRow"/>.
        /// </summary>
        public static long PumpSynchronousBatches(
            Stream pipeStream,
            ISsisSynchronousBufferAdapter buffer,
            int batchSize = DefaultBatchSize)
        {
            var effectiveBatchSize = Math.Max(1, Math.Min(batchSize, MaxRowsPerBatch));
            var schema = buffer.Schema;
            var batch = new List<ShimRow>(Math.Min(effectiveBatchSize, 1024));
            var rowIndexes = new List<int>(Math.Min(effectiveBatchSize, 1024));
            long totalRows = 0;

            while (buffer.NextRow())
            {
                rowIndexes.Add(buffer.CurrentRow);
                var row = new ShimRow(schema.Count);
                for (var c = 0; c < schema.Count; c++)
                {
                    if (!buffer.IsNull(c))
                    {
                        row.SetValue(c, buffer.GetValue(c));
                    }
                }
                batch.Add(row);
                totalRows++;

                if (batch.Count >= effectiveBatchSize)
                {
                    FlushSynchronousBatch(pipeStream, schema, batch, rowIndexes, endOfRowset: false, buffer);
                    batch.Clear();
                    rowIndexes.Clear();
                }
            }

            if (batch.Count > 0 || buffer.EndOfRowset)
            {
                FlushSynchronousBatch(pipeStream, schema, batch, rowIndexes, endOfRowset: buffer.EndOfRowset, buffer);
                batch.Clear();
                rowIndexes.Clear();
            }

            return totalRows;
        }

        /// <summary>
        /// Requests source batches via <see cref="ShimMessageKind.SourcePull"/> and writes every received
        /// <see cref="ShimMessageKind.BatchOutput"/> frame into <paramref name="output"/> until <c>endOfRowset</c>.
        /// </summary>
        public static long PullSourceBatches(
            Stream pipeStream,
            ISsisPipelineBufferAdapter output)
        {
            if (output == null) throw new ArgumentNullException(nameof(output));
            WriteFrame(pipeStream, ShimMessageKind.SourcePull, Array.Empty<byte>());
            long totalRows = 0;
            while (true)
            {
                if (!TryReadFrame(pipeStream, out var replyKind, out _, out var replyPayload))
                {
                    throw new EndOfStreamException("Tier B script source proxy closed pipe before endOfRowset.");
                }
                if (replyKind == ShimMessageKind.Error)
                {
                    throw new InvalidOperationException("Tier B script source proxy error: " + Encoding.UTF8.GetString(replyPayload));
                }
                if (replyKind != ShimMessageKind.BatchOutput)
                {
                    throw new InvalidDataException($"Expected BatchOutput reply from Tier B script source proxy, received {replyKind}.");
                }
                DecodeBatch(replyPayload, out var outSchema, out var outRows, out var endOfRowset);
                if (outSchema.Length > output.Schema.Count)
                {
                    throw new InvalidDataException($"Tier B script source batch column count ({outSchema.Length}) exceeds output buffer schema count ({output.Schema.Count}).");
                }
                if (outRows.Count == 0 && !endOfRowset)
                {
                    throw new InvalidDataException("Tier B script source proxy sent an empty BatchOutput frame without endOfRowset.");
                }
                for (var r = 0; r < outRows.Count; r++)
                {
                    var outRow = outRows[r];
                    output.AddRow();
                    for (var c = 0; c < outSchema.Length; c++)
                    {
                        if (outRow.Nulls[c]) output.SetNull(c);
                        else output.SetValue(c, outRow.Values[c]);
                    }
                    totalRows++;
                }
                if (endOfRowset)
                {
                    output.SetEndOfRowset();
                    break;
                }
            }
            return totalRows;
        }

        private static void FlushSynchronousBatch(
            Stream pipeStream,
            IReadOnlyList<ShimColumnSchema> schema,
            List<ShimRow> batch,
            List<int> rowIndexes,
            bool endOfRowset,
            ISsisSynchronousBufferAdapter buffer)
        {
            var encoded = EncodeBatch(schema, batch, endOfRowset);
            WriteFrame(pipeStream, ShimMessageKind.BatchInput, encoded);

            if (!TryReadFrame(pipeStream, out var replyKind, out _, out var replyPayload))
            {
                throw new EndOfStreamException("Tier B script proxy closed pipe before answering synchronous batch.");
            }
            if (replyKind == ShimMessageKind.Error)
            {
                throw new InvalidOperationException("Tier B script proxy error: " + Encoding.UTF8.GetString(replyPayload));
            }
            if (replyKind != ShimMessageKind.BatchOutput)
            {
                throw new InvalidDataException($"Expected BatchOutput reply from Tier B script proxy, received {replyKind}.");
            }

            DecodeBatch(replyPayload, out var outSchema, out var outRows, out _);
            if (outRows.Count != rowIndexes.Count)
            {
                throw new InvalidDataException($"Synchronous transform batch row count mismatch: sent {rowIndexes.Count} row(s), received {outRows.Count}.");
            }
            if (outSchema.Length > schema.Count)
            {
                throw new InvalidDataException($"Synchronous transform batch column count ({outSchema.Length}) exceeds buffer schema count ({schema.Count}).");
            }
            var savedRow = rowIndexes.Count > 0 ? rowIndexes[rowIndexes.Count - 1] : -1;
            for (var r = 0; r < rowIndexes.Count; r++)
            {
                buffer.CurrentRow = rowIndexes[r];
                var outRow = outRows[r];
                for (var c = 0; c < outSchema.Length; c++)
                {
                    if (schema[c].IsReadOnly) continue;
                    if (outRow.Nulls[c]) buffer.SetNull(c);
                    else buffer.SetValue(c, outRow.Values[c]);
                }
                if (outRow.DirectedOutputId < 0)
                {
                    buffer.DirectRowToError(outRow.ErrorCode, outRow.ErrorColumn, outRow.DirectedOutputId);
                }
                else if (outRow.DirectedOutputId > 0)
                {
                    buffer.DirectRow(outRow.DirectedOutputId);
                }
            }
            if (savedRow >= 0)
            {
                buffer.CurrentRow = savedRow;
            }
        }

        private static void FlushBatchToPipe(
            Stream pipeStream,
            IReadOnlyList<ShimColumnSchema> schema,
            List<ShimRow> batch,
            bool endOfRowset,
            ISsisPipelineBufferAdapter? output)
        {
            var encoded = EncodeBatch(schema, batch, endOfRowset);
            WriteFrame(pipeStream, ShimMessageKind.BatchInput, encoded);

            while (true)
            {
                if (!TryReadFrame(pipeStream, out var replyKind, out var replyFlags, out var replyPayload))
                {
                    throw new EndOfStreamException("Tier B script proxy closed pipe before answering batch.");
                }
                if (replyKind == ShimMessageKind.Error)
                {
                    throw new InvalidOperationException("Tier B script proxy error: " + Encoding.UTF8.GetString(replyPayload));
                }
                if (output != null)
                {
                    if (replyKind != ShimMessageKind.BatchOutput)
                    {
                        throw new InvalidDataException($"Expected BatchOutput reply from Tier B script proxy, received {replyKind}.");
                    }
                    DecodeBatch(replyPayload, out var outSchema, out var outRows, out _);
                    for (var r = 0; r < outRows.Count; r++)
                    {
                        var outRow = outRows[r];
                        output.AddRow();
                        for (var c = 0; c < outSchema.Length; c++)
                        {
                            if (outRow.Nulls[c]) output.SetNull(c);
                            else output.SetValue(c, outRow.Values[c]);
                        }
                        if (outRow.DirectedOutputId < 0)
                        {
                            output.DirectRowToError(outRow.ErrorCode, outRow.ErrorColumn, outRow.DirectedOutputId);
                        }
                        else if (outRow.DirectedOutputId > 0)
                        {
                            output.DirectRow(outRow.DirectedOutputId);
                        }
                    }
                }
                else if (replyKind != ShimMessageKind.Ack && replyKind != ShimMessageKind.BatchOutput)
                {
                    throw new InvalidDataException($"Expected Ack or BatchOutput reply from Tier B script proxy, received {replyKind}.");
                }

                if ((replyFlags & FrameFlagMoreFrames) == 0)
                {
                    break;
                }
            }
        }

        private static long TruncateTicksToScale(long ticks, int scale)
        {
            var clamped = scale < 0 ? 0 : (scale > 7 ? 7 : scale);
            var divisor = ScaleDivisors[clamped];
            return (ticks / divisor) * divisor;
        }

        private static byte[] EncodeCodePage(string text, int codePage)
        {
            if (text.Length == 0) return Array.Empty<byte>();
            if (codePage == 0 || codePage == 1252)
            {
                var bytes = new byte[text.Length];
                for (var i = 0; i < text.Length; i++)
                {
                    var ch = text[i];
                    if (ch < 0x80 || (ch >= 0xA0 && ch <= 0xFF)) bytes[i] = (byte)ch;
                    else if (Cp1252Reverse.TryGetValue(ch, out var mapped)) bytes[i] = mapped;
                    else bytes[i] = (byte)'?';
                }
                return bytes;
            }
            if (codePage == 65001) return Encoding.UTF8.GetBytes(text);
            if (codePage == 20127) return Encoding.ASCII.GetBytes(text);
            try { return Encoding.GetEncoding(codePage).GetBytes(text); }
            catch { return Encoding.UTF8.GetBytes(text); }
        }

        private static string DecodeCodePage(byte[] bytes, int codePage)
        {
            if (bytes.Length == 0) return string.Empty;
            if (codePage == 0 || codePage == 1252)
            {
                var chars = new char[bytes.Length];
                for (var i = 0; i < bytes.Length; i++)
                {
                    var b = bytes[i];
                    chars[i] = b >= 0x80 && b <= 0x9F ? Cp1252High[b - 0x80] : (char)b;
                }
                return new string(chars);
            }
            if (codePage == 65001) return Encoding.UTF8.GetString(bytes);
            if (codePage == 20127) return Encoding.ASCII.GetString(bytes);
            try { return Encoding.GetEncoding(codePage).GetString(bytes); }
            catch { return Encoding.UTF8.GetString(bytes); }
        }

        private static void WriteCell(BinaryWriter writer, ShimColumnSchema col, object value)
        {
            switch (col.DataType)
            {
                case ShimDataType.DT_EMPTY:
                case ShimDataType.DT_NULL:
                    break;
                case ShimDataType.DT_BOOL:
                    writer.Write((byte)(Convert.ToBoolean(value) ? 1 : 0));
                    break;
                case ShimDataType.DT_I1:
                    writer.Write(Convert.ToSByte(value));
                    break;
                case ShimDataType.DT_UI1:
                    writer.Write(Convert.ToByte(value));
                    break;
                case ShimDataType.DT_I2:
                    writer.Write(Convert.ToInt16(value));
                    break;
                case ShimDataType.DT_UI2:
                    writer.Write(Convert.ToUInt16(value));
                    break;
                case ShimDataType.DT_I4:
                    writer.Write(Convert.ToInt32(value));
                    break;
                case ShimDataType.DT_UI4:
                    writer.Write(Convert.ToUInt32(value));
                    break;
                case ShimDataType.DT_I8:
                    writer.Write(Convert.ToInt64(value));
                    break;
                case ShimDataType.DT_UI8:
                    writer.Write(Convert.ToUInt64(value));
                    break;
                case ShimDataType.DT_R4:
                    writer.Write(Convert.ToSingle(value));
                    break;
                case ShimDataType.DT_R8:
                    writer.Write(Convert.ToDouble(value));
                    break;
                case ShimDataType.DT_CY:
                    writer.Write(decimal.ToOACurrency(Convert.ToDecimal(value)));
                    break;
                case ShimDataType.DT_DECIMAL:
                case ShimDataType.DT_NUMERIC:
                    var bits = decimal.GetBits(Convert.ToDecimal(value));
                    writer.Write(bits[0]);
                    writer.Write(bits[1]);
                    writer.Write(bits[2]);
                    writer.Write(bits[3]);
                    break;
                case ShimDataType.DT_GUID:
                    var guid = value is Guid g ? g : Guid.Parse(value.ToString());
                    writer.Write(guid.ToByteArray());
                    break;
                case ShimDataType.DT_DATE:
                    writer.Write(Convert.ToDateTime(value).ToOADate());
                    break;
                case ShimDataType.DT_FILETIME:
                    writer.Write(value is long ft ? ft : Convert.ToDateTime(value).ToUniversalTime().ToFileTimeUtc());
                    break;
                case ShimDataType.DT_DBDATE:
                    var d = Convert.ToDateTime(value);
                    writer.Write(d.Year);
                    writer.Write((byte)d.Month);
                    writer.Write((byte)d.Day);
                    break;
                case ShimDataType.DT_DBTIME:
                    var ts = value is TimeSpan span ? span : TimeSpan.Parse(value.ToString());
                    writer.Write((byte)ts.Hours);
                    writer.Write((byte)ts.Minutes);
                    writer.Write((byte)ts.Seconds);
                    break;
                case ShimDataType.DT_DBTIME2:
                    var ts2 = value is TimeSpan span2 ? span2 : TimeSpan.Parse(value.ToString());
                    var tScale = (byte)(col.Scale < 0 ? 0 : (col.Scale > 7 ? 7 : col.Scale));
                    writer.Write(TruncateTicksToScale(ts2.Ticks, tScale));
                    writer.Write(tScale);
                    break;
                case ShimDataType.DT_DBTIMESTAMP:
                    writer.Write(Convert.ToDateTime(value).Ticks);
                    break;
                case ShimDataType.DT_DBTIMESTAMP2:
                    var dt2 = Convert.ToDateTime(value);
                    var tsScale = (byte)(col.Scale < 0 ? 0 : (col.Scale > 7 ? 7 : col.Scale));
                    writer.Write(TruncateTicksToScale(dt2.Ticks, tsScale));
                    writer.Write(tsScale);
                    break;
                case ShimDataType.DT_DBTIMESTAMPOFFSET:
                    var dto = value is DateTimeOffset o ? o : new DateTimeOffset(Convert.ToDateTime(value));
                    var offScale = (byte)(col.Scale < 0 ? 0 : (col.Scale > 7 ? 7 : col.Scale));
                    writer.Write(TruncateTicksToScale(dto.Ticks, offScale));
                    writer.Write((short)dto.Offset.TotalMinutes);
                    writer.Write(offScale);
                    break;
                case ShimDataType.DT_STR:
                case ShimDataType.DT_TEXT:
                    var cp = col.CodePage <= 0 ? 1252 : col.CodePage;
                    var strBytes = value is byte[] raw ? raw : EncodeCodePage(value.ToString() ?? string.Empty, cp);
                    if (strBytes.Length > MaxCellBytes) throw new InvalidDataException("Cell exceeds MaxCellBytes.");
                    writer.Write(cp);
                    writer.Write(strBytes.Length);
                    writer.Write(strBytes);
                    break;
                case ShimDataType.DT_WSTR:
                case ShimDataType.DT_BSTR:
                case ShimDataType.DT_NTEXT:
                    var uBytes = Encoding.Unicode.GetBytes(value.ToString() ?? string.Empty);
                    if (uBytes.Length > MaxCellBytes) throw new InvalidDataException("Cell exceeds MaxCellBytes.");
                    writer.Write(uBytes.Length);
                    writer.Write(uBytes);
                    break;
                case ShimDataType.DT_BYTES:
                case ShimDataType.DT_IMAGE:
                    var bin = (byte[])value;
                    if (bin.Length > MaxCellBytes) throw new InvalidDataException("Cell exceeds MaxCellBytes.");
                    writer.Write(bin.Length);
                    writer.Write(bin);
                    break;
                default:
                    throw new InvalidDataException($"Unsupported ShimDataType '{col.DataType}'.");
            }
        }

        private static object? ReadCell(BinaryReader reader, ShimColumnSchema col)
        {
            switch (col.DataType)
            {
                case ShimDataType.DT_EMPTY:
                case ShimDataType.DT_NULL:
                    return null;
                case ShimDataType.DT_BOOL: return reader.ReadByte() != 0;
                case ShimDataType.DT_I1: return reader.ReadSByte();
                case ShimDataType.DT_UI1: return reader.ReadByte();
                case ShimDataType.DT_I2: return reader.ReadInt16();
                case ShimDataType.DT_UI2: return reader.ReadUInt16();
                case ShimDataType.DT_I4: return reader.ReadInt32();
                case ShimDataType.DT_UI4: return reader.ReadUInt32();
                case ShimDataType.DT_I8: return reader.ReadInt64();
                case ShimDataType.DT_UI8: return reader.ReadUInt64();
                case ShimDataType.DT_R4: return reader.ReadSingle();
                case ShimDataType.DT_R8: return reader.ReadDouble();
                case ShimDataType.DT_CY: return decimal.FromOACurrency(reader.ReadInt64());
                case ShimDataType.DT_DECIMAL:
                case ShimDataType.DT_NUMERIC:
                    return new decimal(new[] { reader.ReadInt32(), reader.ReadInt32(), reader.ReadInt32(), reader.ReadInt32() });
                case ShimDataType.DT_GUID:
                    var gb = reader.ReadBytes(16);
                    if (gb.Length < 16) throw new EndOfStreamException("Truncated GUID.");
                    return new Guid(gb);
                case ShimDataType.DT_DATE: return DateTime.FromOADate(reader.ReadDouble());
                case ShimDataType.DT_FILETIME: return DateTime.FromFileTimeUtc(reader.ReadInt64());
                case ShimDataType.DT_DBDATE:
                    return new DateTime(reader.ReadInt32(), reader.ReadByte(), reader.ReadByte(), 0, 0, 0, DateTimeKind.Unspecified);
                case ShimDataType.DT_DBTIME:
                    return new TimeSpan(reader.ReadByte(), reader.ReadByte(), reader.ReadByte());
                case ShimDataType.DT_DBTIME2:
                    var tTicks = reader.ReadInt64();
                    var tScale = reader.ReadByte();
                    return new TimeSpan(TruncateTicksToScale(tTicks, tScale));
                case ShimDataType.DT_DBTIMESTAMP:
                    return new DateTime(reader.ReadInt64(), DateTimeKind.Unspecified);
                case ShimDataType.DT_DBTIMESTAMP2:
                    var tsTicks = reader.ReadInt64();
                    var tsScale = reader.ReadByte();
                    return new DateTime(TruncateTicksToScale(tsTicks, tsScale), DateTimeKind.Unspecified);
                case ShimDataType.DT_DBTIMESTAMPOFFSET:
                    var oTicks = reader.ReadInt64();
                    var offMin = reader.ReadInt16();
                    var oScale = reader.ReadByte();
                    return new DateTimeOffset(TruncateTicksToScale(oTicks, oScale), TimeSpan.FromMinutes(offMin));
                case ShimDataType.DT_STR:
                case ShimDataType.DT_TEXT:
                    var cp = reader.ReadInt32();
                    var slen = reader.ReadInt32();
                    if (slen < 0 || slen > MaxCellBytes) throw new InvalidDataException("Invalid DT_STR length.");
                    var sb = slen == 0 ? Array.Empty<byte>() : reader.ReadBytes(slen);
                    if (sb.Length < slen) throw new EndOfStreamException("Truncated DT_STR.");
                    return DecodeCodePage(sb, cp);
                case ShimDataType.DT_WSTR:
                case ShimDataType.DT_BSTR:
                case ShimDataType.DT_NTEXT:
                    var ulen = reader.ReadInt32();
                    if (ulen < 0 || ulen > MaxCellBytes) throw new InvalidDataException("Invalid DT_WSTR length.");
                    var ub = ulen == 0 ? Array.Empty<byte>() : reader.ReadBytes(ulen);
                    if (ub.Length < ulen) throw new EndOfStreamException("Truncated DT_WSTR.");
                    return Encoding.Unicode.GetString(ub);
                case ShimDataType.DT_BYTES:
                case ShimDataType.DT_IMAGE:
                    var blen = reader.ReadInt32();
                    if (blen < 0 || blen > MaxCellBytes) throw new InvalidDataException("Invalid DT_BYTES length.");
                    var bb = blen == 0 ? Array.Empty<byte>() : reader.ReadBytes(blen);
                    if (bb.Length < blen) throw new EndOfStreamException("Truncated DT_BYTES.");
                    return bb;
                default:
                    throw new InvalidDataException($"Unsupported ShimDataType '{col.DataType}'.");
            }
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

        private static void WriteUInt16LE(byte[] b, int o, ushort v) { b[o] = (byte)v; b[o + 1] = (byte)(v >> 8); }
        private static void WriteInt32LE(byte[] b, int o, int v) => WriteUInt32LE(b, o, (uint)v);
        private static void WriteUInt32LE(byte[] b, int o, uint v) { b[o] = (byte)v; b[o + 1] = (byte)(v >> 8); b[o + 2] = (byte)(v >> 16); b[o + 3] = (byte)(v >> 24); }
        private static ushort ReadUInt16LE(byte[] b, int o) => (ushort)(b[o] | (b[o + 1] << 8));
        private static int ReadInt32LE(byte[] b, int o) => (int)ReadUInt32LE(b, o);
        private static uint ReadUInt32LE(byte[] b, int o) => (uint)(b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24));
    }
}
