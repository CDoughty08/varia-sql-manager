using System.Buffers;
using System.Buffers.Binary;
using System.Runtime.InteropServices;
using System.Text.Unicode;
using Varia.Backend.Protocol;

namespace Varia.Backend.Results;

internal enum WireKind : byte { Text = 1, Binary = 2 }

/// <summary>Builds columnar result pages (docs/ipc.md; src/shared/ipc/wire/pages.ts decodes them and its encodePage writes
/// identical bytes). Cells are appended in column order, each column once per row, between BeginRow and CommitRow;
/// AbortRow discards a partial row, so pages never hold one. Seal returns the exact-size page, which is both stored and
/// written to stdout, and the page's lengths sidecar (<see cref="PageLengths"/>), which stays in the backend: each cell's
/// reader reports its value's full characters and bytes with <see cref="Measure"/> right after appending it.</summary>
internal sealed class PageBuilder
{
    public const int MaxRows = 4096;
    public const int MaxColumns = 4096;
    public const int SealBytes = 256 * 1024;
    public const int FirstPageRows = 64;
    public const int MaxRowBytes = 8 * 1024 * 1024;
    public const int FormatVersion = 1;

    private sealed class Column(WireKind wire)
    {
        public readonly WireKind Wire = wire;
        public byte[] Data = new byte[64];
        public int Length;
        public uint[] Offsets = new uint[FirstPageRows + 1];
        // Allocated on first use; bit 1 marks a NULL (inverted into the validity bitmap at seal), truncated or failed cell.
        public byte[]? Nulls, Truncated, Errors;

        public long Ensure(int bytes)
        {
            if (Length + bytes <= Data.Length) return 0;
            var before = Data.Length;
            Array.Resize(ref Data, (int)Math.Min(Array.MaxLength, Math.Max((long)Length + bytes, Data.Length * 2L)));
            return (long)Data.Length - before;
        }
    }

    private const byte StageNull = 1;
    private const byte StageTruncated = 2;
    private const byte StageError = 4;

    private static readonly byte[] Zeros = new byte[8];
    private readonly Column[] columns;
    private readonly (int Offset, int Length)[] regions;
    private readonly ArrayBufferWriter<byte> header = new(256);
    private readonly WireKind[]? stageWires;
    private readonly int[]? stageCellLengths;
    private readonly byte[]? stageCellFlags;
    private byte[]? stageData;
    private int stageLength;
    private long columnWorkingBytes;
    private int rows;
    private int next = -1;
    private long rowBytes;
    private int reserved;
    private long dataBytes;
    // The lengths sidecar: each committed row's DATALENGTH sum, the open row's, and the sparse entries (CellLengths.cs).
    private uint[] rowLengths = new uint[FirstPageRows];
    private long rowData;
    private readonly List<CellLength> cells = [];
    private readonly List<(int Row, long Bytes)> large = [];
    private readonly List<ExactValue> exacts = [];
    private int openCells, openExacts;
    // The cell Measure applies to: the last one appended, until it is measured.
    private int lastCell = -1;
    private bool lastTruncated;

    private readonly int sealBytes;

    /// <param name="sealBytes">The page size at which a page is full (live sets seal smaller pages; see LiveBudget).</param>
    public PageBuilder(uint resultId, IReadOnlyList<WireKind> wires, long firstRow = 0, int sealBytes = SealBytes)
    {
        if (resultId == 0) throw new ArgumentOutOfRangeException(nameof(resultId));
        if (wires.Count is < 1 or > MaxColumns) throw new ArgumentOutOfRangeException(nameof(wires));
        if (sealBytes is < 1 or > SealBytes) throw new ArgumentOutOfRangeException(nameof(sealBytes));
        this.sealBytes = sealBytes;
        ResultId = resultId;
        FirstRow = firstRow;
        columns = [.. wires.Select(wire => new Column(wire))];
        regions = new (int Offset, int Length)[columns.Length * 5];
        columnWorkingBytes = columns.Length * (64L + 4L * (FirstPageRows + 1));
    }

    /// <summary>Creates a lightweight single-row flat-buffer staging builder for off-lock row reading before
    /// <see cref="ResultSetBuffer.TryStoreRow"/> commits the row under one lock acquisition.</summary>
    internal static PageBuilder CreateStaging(uint resultId, IReadOnlyList<WireKind> wires) => new(resultId, wires, staging: true);

    private PageBuilder(uint resultId, IReadOnlyList<WireKind> wires, bool staging)
    {
        if (resultId == 0) throw new ArgumentOutOfRangeException(nameof(resultId));
        if (wires.Count is < 1 or > MaxColumns) throw new ArgumentOutOfRangeException(nameof(wires));
        sealBytes = SealBytes;
        ResultId = resultId;
        columns = [];
        regions = [];
        rowLengths = [];
        stageWires = [.. wires];
        stageCellLengths = new int[wires.Count];
        stageCellFlags = new byte[wires.Count];
        stageData = new byte[Math.Max(256, wires.Count * 16)];
    }

    public uint ResultId { get; }
    /// <summary>The row number of the page being built; it advances by the sealed row count.</summary>
    public long FirstRow { get; private set; }
    public int RowCount => rows;
    public bool HasRows => rows > 0;
    /// <summary>Whether a row has been begun and not yet committed or aborted.</summary>
    public bool HasOpenRow => next >= 0;
    /// <summary>Approximate encoded size of the committed rows: cell bytes plus offsets.</summary>
    public long ByteCount => dataBytes + 4L * columns.Length * (rows + 1);
    public bool IsFull => rows >= MaxRows || ByteCount >= sealBytes;
    /// <summary>Cell bytes the open row has added so far.</summary>
    public long OpenRowBytes => next < 0 ? 0 : rowBytes;
    /// <summary>What the open row adds to the lengths sidecar: its uint32 and its sparse entries (and a large row's entry).</summary>
    public long OpenRowLengthBytes => next < 0 ? 0 : 4L + (long)PageLengths.CellBytes * openCells + (long)PageLengths.ExactBytes * openExacts + (rowData >= uint.MaxValue ? PageLengths.LargeBytes : 0);
    /// <summary>Bytes held by the builder's buffers, for memory accounting.</summary>
    public long WorkingBytes =>
        4L * rowLengths.Length
        + (long)PageLengths.CellBytes * cells.Capacity
        + (long)PageLengths.LargeBytes * large.Capacity
        + (long)PageLengths.ExactBytes * exacts.Capacity
        + columnWorkingBytes;

    public void BeginRow()
    {
        if (next >= 0) throw new InvalidOperationException("A row is already open.");
        if (stageData is not null)
        {
            stageLength = 0;
            next = 0;
            rowBytes = 0;
            reserved = 0;
            rowData = 0;
            openCells = 0;
            openExacts = 0;
            lastCell = -1;
            return;
        }
        if (rows >= MaxRows) throw new InvalidOperationException("The page is full; seal it first.");
        // Grown here, not at commit, so the row's commit charges the growth with the row's other working space.
        if (rows == rowLengths.Length) Array.Resize(ref rowLengths, Math.Min(MaxRows, rowLengths.Length * 2));
        next = 0;
        rowBytes = 0;
        reserved = 0;
        rowData = 0;
        openCells = 0;
        openExacts = 0;
        lastCell = -1;
    }

    private void EnsureStage(int bytes)
    {
        if (stageLength + bytes <= stageData!.Length) return;
        Array.Resize(ref stageData, (int)Math.Min(Array.MaxLength, Math.Max((long)stageLength + bytes, stageData.Length * 2L)));
    }

    private void CommitStage(int written, bool truncated)
    {
        stageLength += written;
        rowBytes += written;
        stageCellLengths![next] = written;
        stageCellFlags![next] = truncated ? StageTruncated : (byte)0;
        lastCell = next;
        lastTruncated = truncated;
        next++;
    }

    private void CheckStageCell(WireKind? expectedWire = null)
    {
        if (next < 0 || next >= stageWires!.Length) throw new InvalidOperationException("Cells must be appended in column order within a row.");
        if (expectedWire is { } wire && stageWires[next] != wire)
            throw new InvalidOperationException(wire == WireKind.Text ? "This column holds binary values." : "This column holds text.");
    }

    private Column Cell()
    {
        if (next < 0 || next >= columns.Length) throw new InvalidOperationException("Cells must be appended in column order within a row.");
        return columns[next];
    }

    private void EndCell(Column column, bool truncated)
    {
        if (truncated) Set(ref column.Truncated, rows);
        if (rows + 2 > column.Offsets.Length)
        {
            var before = column.Offsets.Length;
            Array.Resize(ref column.Offsets, Math.Min(MaxRows + 1, column.Offsets.Length * 2));
            columnWorkingBytes += 4L * (column.Offsets.Length - before);
        }
        column.Offsets[rows + 1] = (uint)column.Length;
        lastCell = next;
        lastTruncated = truncated;
        next++;
    }

    /// <summary>Records the value just appended: its bytes (DATALENGTH) add to the row's, and its full characters and bytes
    /// are kept beside the page when the cell was stored truncated (by its reader's cap or the 8 MiB row limit) or when
    /// <paramref name="keep"/> says its lengths do not follow from its text (LengthRule.Recorded), or when
    /// <paramref name="exact"/> is false (the reader could only estimate its bytes; its entry says so). A cell that is not
    /// measured adds nothing (NULL, or a caller that records no lengths).</summary>
    public void Measure(long chars, long bytes, bool keep = false, bool exact = true)
    {
        // InvalidOperationException, not an ArgumentException: a reader treats those as a failed cell and would append the
        // cell a second time, where a bug here should end the read.
        if (lastCell < 0) throw new InvalidOperationException("Measure follows the cell it describes.");
        if (chars < 0 || bytes < 0) throw new InvalidOperationException("A cell's lengths are never negative.");
        rowData += bytes;
        if (keep || lastTruncated || !exact)
        {
            cells.Add(new CellLength(rows, lastCell, chars, bytes, exact));
            openCells++;
        }
        lastCell = -1;
    }

    private void Set(ref byte[]? bitmap, int row)
    {
        if (bitmap is null)
        {
            bitmap = new byte[MaxRows / 8];
            columnWorkingBytes += bitmap.Length;
        }
        bitmap[row >> 3] |= (byte)(1 << (row & 7));
    }

    private static void Clear(byte[]? bitmap, int row)
    {
        if (bitmap is not null) bitmap[row >> 3] &= (byte)~(1 << (row & 7));
    }

    /// <summary>Whether the cell just appended was stored truncated (by its reader's cap or the row limit).</summary>
    public bool LastTruncated => lastTruncated;

    /// <summary>Bytes the current row may still add before its cells become truncated prefixes.</summary>
    private int RowBudget => (int)Math.Max(0, MaxRowBytes - rowBytes - reserved);

    /// <summary>Holds bytes of the open row back from the cells appended next, so cells that must be stored whole (a
    /// diff's marker and tone, after its data) still fit when the data reaches the row limit; 0 releases them.</summary>
    public void ReserveRowBytes(int bytes) => reserved = Math.Clamp(bytes, 0, MaxRowBytes);

    public void AppendNull(bool error = false)
    {
        if (stageData is not null)
        {
            CheckStageCell();
            stageCellLengths![next] = 0;
            stageCellFlags![next] = (byte)(StageNull | (error ? StageError : 0));
            lastCell = next;
            lastTruncated = false;
            next++;
            return;
        }
        var column = Cell();
        Set(ref column.Nulls, rows);
        if (error) Set(ref column.Errors, rows);
        EndCell(column, false);
    }

    /// <summary>Text as UTF-8; lone surrogates become U+FFFD. A cell that would push the row past 8 MiB is cut at a
    /// character boundary and marked truncated.</summary>
    public void AppendText(ReadOnlySpan<char> text, bool truncated = false)
    {
        if (stageData is not null)
        {
            CheckStageCell(WireKind.Text);
            var room = (int)Math.Min(RowBudget, 3L * text.Length);
            EnsureStage(room);
            var status = Utf8.FromUtf16(text, stageData.AsSpan(stageLength, room), out _, out var written, replaceInvalidSequences: true);
            CommitStage(written, truncated || status == OperationStatus.DestinationTooSmall);
            return;
        }
        var column = Text();
        var columnRoom = (int)Math.Min(RowBudget, 3L * text.Length);
        columnWorkingBytes += column.Ensure(columnRoom);
        var columnStatus = Utf8.FromUtf16(text, column.Data.AsSpan(column.Length, columnRoom), out _, out var columnWritten, replaceInvalidSequences: true);
        Commit(column, columnWritten, truncated || columnStatus == OperationStatus.DestinationTooSmall);
    }

    /// <summary>UTF-8 the caller has validated; cut at a character boundary when the row budget runs out.</summary>
    public void AppendUtf8(ReadOnlySpan<byte> utf8, bool truncated = false)
    {
        if (stageData is not null)
        {
            CheckStageCell(WireKind.Text);
            var stageLen = Math.Min(utf8.Length, RowBudget);
            if (stageLen < utf8.Length)
            {
                while (stageLen > 0 && (utf8[stageLen] & 0xc0) == 0x80) stageLen--;
                truncated = true;
            }
            EnsureStage(stageLen);
            utf8[..stageLen].CopyTo(stageData.AsSpan(stageLength));
            CommitStage(stageLen, truncated);
            return;
        }
        var column = Text();
        var length = Math.Min(utf8.Length, RowBudget);
        if (length < utf8.Length)
        {
            while (length > 0 && (utf8[length] & 0xc0) == 0x80) length--;
            truncated = true;
        }
        columnWorkingBytes += column.Ensure(length);
        utf8[..length].CopyTo(column.Data.AsSpan(column.Length));
        Commit(column, length, truncated);
    }

    /// <summary>Space for a fixed-size formatted value (see <see cref="CellFormat"/>); finish with <see cref="EndFormatted"/>.</summary>
    public Span<byte> BeginFormatted()
    {
        if (stageData is not null)
        {
            CheckStageCell(WireKind.Text);
            EnsureStage(CellFormat.MaxFixedBytes);
            return stageData.AsSpan(stageLength, CellFormat.MaxFixedBytes);
        }
        var column = Text();
        columnWorkingBytes += column.Ensure(CellFormat.MaxFixedBytes);
        return column.Data.AsSpan(column.Length, CellFormat.MaxFixedBytes);
    }

    public void EndFormatted(int written)
    {
        if (stageData is not null)
        {
            CheckStageCell(WireKind.Text);
            CommitStage(written, truncated: false);
            return;
        }
        Commit(Text(), written, false);
    }

    /// <summary>A float as its display text (<see cref="CellFormat.WriteFloat"/>), its exact value kept beside the page
    /// when that text reads back as another value (<see cref="ExactValue"/>).</summary>
    public void AppendFloat(double value)
    {
        var span = BeginFormatted();
        var written = CellFormat.WriteFloat(span, value);
        var exact = !ReadsBack(span[..written], value);
        EndFormatted(written);
        if (exact) KeepExact(value);
    }

    /// <summary>Whether a float's display text reads back as the value itself, so it needs no exact value beside it.</summary>
    private static bool ReadsBack(ReadOnlySpan<byte> text, double value) =>
        double.TryParse(text, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var shown) && shown == value;

    /// <summary>Whether a real's display text reads back as the value itself.</summary>
    private static bool ReadsBack(ReadOnlySpan<byte> text, float value) =>
        float.TryParse(text, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var shown) && shown == value;

    /// <summary>A real as its display text (<see cref="CellFormat.WriteReal"/>), its exact value kept beside the page when
    /// that text reads back as another real.</summary>
    public void AppendReal(float value)
    {
        var span = BeginFormatted();
        var written = CellFormat.WriteReal(span, value);
        var exact = !ReadsBack(span[..written], value);
        EndFormatted(written);
        if (exact) KeepExact(value);
    }

    /// <summary>Keeps the exact value of the text cell just appended (a float or real whose text does not read back as it).</summary>
    public void KeepExact(double value)
    {
        if (next <= 0) throw new InvalidOperationException("KeepExact follows the cell it describes.");
        exacts.Add(new ExactValue(rows, next - 1, value));
        openExacts++;
    }

    public void AppendBinary(ReadOnlySpan<byte> bytes, bool truncated = false)
    {
        if (stageData is not null)
        {
            CheckStageCell(WireKind.Binary);
            var stageLen = Math.Min(bytes.Length, RowBudget);
            EnsureStage(stageLen);
            bytes[..stageLen].CopyTo(stageData.AsSpan(stageLength));
            CommitStage(stageLen, truncated || stageLen < bytes.Length);
            return;
        }
        var column = Cell();
        if (column.Wire != WireKind.Binary) throw new InvalidOperationException("This column holds text.");
        var length = Math.Min(bytes.Length, RowBudget);
        columnWorkingBytes += column.Ensure(length);
        bytes[..length].CopyTo(column.Data.AsSpan(column.Length));
        Commit(column, length, truncated || length < bytes.Length);
    }

    private Column Text()
    {
        var column = Cell();
        return column.Wire == WireKind.Text ? column : throw new InvalidOperationException("This column holds binary values.");
    }

    private void Commit(Column column, int written, bool truncated)
    {
        column.Length += written;
        rowBytes += written;
        EndCell(column, truncated);
    }

    /// <summary>Copies a complete single row from a flat-buffer staging builder into a new open row on this builder.</summary>
    internal void CopyOpenRowFrom(PageBuilder staged)
    {
        var srcData = staged.stageData;
        if (srcData is null || staged.stageWires!.Length != columns.Length || staged.next != columns.Length)
            throw new InvalidOperationException("The staged row must be complete before copying.");
        BeginRow();
        var lens = staged.stageCellLengths!;
        var flags = staged.stageCellFlags!;
        var pos = 0;
        for (var c = 0; c < columns.Length; c++)
        {
            var flag = flags[c];
            if ((flag & StageNull) != 0)
            {
                AppendNull(error: (flag & StageError) != 0);
                continue;
            }
            var len = lens[c];
            var dst = columns[c];
            if (len > 0)
            {
                columnWorkingBytes += dst.Ensure(len);
                srcData.AsSpan(pos, len).CopyTo(dst.Data.AsSpan(dst.Length));
                pos += len;
            }
            Commit(dst, len, (flag & StageTruncated) != 0);
        }
        for (var i = 0; i < staged.cells.Count; i++)
        {
            var entry = staged.cells[i];
            cells.Add(new CellLength(rows, entry.Column, entry.Chars, entry.Bytes, entry.Exact));
        }
        openCells = staged.cells.Count;
        for (var i = 0; i < staged.exacts.Count; i++)
        {
            var entry = staged.exacts[i];
            exacts.Add(new ExactValue(rows, entry.Column, entry.Value));
        }
        openExacts = staged.exacts.Count;
        rowData = staged.rowData;
    }

    public void CommitRow()
    {
        if (next != columns.Length) throw new InvalidOperationException("Every column needs a cell before the row is committed.");
        dataBytes += rowBytes;
        if (rowData >= uint.MaxValue)
        {
            rowLengths[rows] = uint.MaxValue;
            large.Add((rows, rowData));
        }
        else rowLengths[rows] = (uint)rowData;
        rows++;
        next = -1;
        lastCell = -1;
    }

    /// <summary>Discards the open row's cells and flags.</summary>
    public void AbortRow()
    {
        if (next < 0) return;
        if (stageData is not null)
        {
            stageLength = 0;
            if (openCells > 0) cells.Clear();
            if (openExacts > 0) exacts.Clear();
            openCells = 0;
            openExacts = 0;
            rowData = 0;
            next = -1;
            lastCell = -1;
            return;
        }
        for (var i = 0; i < next; i++)
        {
            var column = columns[i];
            column.Length = (int)column.Offsets[rows];
            Clear(column.Nulls, rows);
            Clear(column.Truncated, rows);
            Clear(column.Errors, rows);
        }
        cells.RemoveRange(cells.Count - openCells, openCells);
        exacts.RemoveRange(exacts.Count - openExacts, openExacts);
        openCells = 0;
        openExacts = 0;
        rowData = 0;
        next = -1;
        lastCell = -1;
    }

    private static bool Any(byte[]? bitmap, int rows)
    {
        if (bitmap is null || rows <= 0) return false;
        var full = rows >> 3;
        if (full > 0 && bitmap.AsSpan(0, full).ContainsAnyExcept((byte)0)) return true;
        var tail = rows & 7;
        return tail != 0 && (bitmap[full] & ((1 << tail) - 1)) != 0;
    }

    /// <summary>The page for the committed rows, in one exact-size array; the builder then starts the next page.</summary>
    public byte[] Seal() => Seal(out _);

    /// <summary><see cref="Seal()"/>, with the page's lengths sidecar in exact-size arrays.</summary>
    public byte[] Seal(out PageLengths lengths) => SealCore(out lengths, allowOpenRow: false);

    /// <summary>Seals the committed rows even while a newer row is open, shifting that open row down to row 0 of the
    /// next page so mid-row waits still surface earlier committed rows.</summary>
    public byte[] SealCommitted(out PageLengths lengths) => SealCore(out lengths, allowOpenRow: true);

    private byte[] SealCore(out PageLengths lengths, bool allowOpenRow)
    {
        if (!allowOpenRow && next >= 0) throw new InvalidOperationException("Commit or abort the open row first.");
        if (rows == 0) throw new InvalidOperationException("A page needs at least one row.");
        var bitmapBytes = (rows + 7) / 8;
        var tailMask = rows % 8 != 0 ? (byte)((1 << (rows % 8)) - 1) : (byte)0xFF;
        // Per column: validity, offsets, data, truncated, errors; each present region starts 8-aligned in the blob.
        var position = 0;
        for (var c = 0; c < columns.Length; c++)
        {
            var column = columns[c];
            var committedLength = (int)column.Offsets[rows];
            var baseIndex = c * 5;
            regions[baseIndex] = Place(ref position, Any(column.Nulls, rows) ? bitmapBytes : -1);
            regions[baseIndex + 1] = Place(ref position, 4 * (rows + 1));
            regions[baseIndex + 2] = Place(ref position, committedLength);
            regions[baseIndex + 3] = Place(ref position, Any(column.Truncated, rows) ? bitmapBytes : -1);
            regions[baseIndex + 4] = Place(ref position, Any(column.Errors, rows) ? bitmapBytes : -1);
        }
        header.ResetWrittenCount();
        var writer = new MsgPackWriter(header);
        writer.WriteArrayHeader(7);
        writer.WriteInt64(FormatVersion);
        writer.WriteInt64(ResultId);
        writer.WriteInt64(FirstRow);
        writer.WriteInt64(rows);
        writer.WriteArrayHeader(columns.Length);
        for (var c = 0; c < columns.Length; c++)
        {
            writer.WriteArrayHeader(11);
            writer.WriteInt64((long)columns[c].Wire);
            var baseIndex = c * 5;
            for (var r = 0; r < 5; r++)
            {
                writer.WriteInt64(regions[baseIndex + r].Offset);
                writer.WriteInt64(regions[baseIndex + r].Length);
            }
        }
        // bin8 pad header (2 bytes) + pad + bin32 header (5 bytes) end 8-aligned, so the blob's u32 offsets can be
        // viewed in place by the decoder.
        var pad = (8 - (header.WrittenCount + 7) % 8) % 8;
        writer.WriteBinaryHeader(pad);
        writer.WriteRaw(Zeros.AsSpan(0, pad));
        writer.WriteBinaryHeader(position, bin32: true);
        var page = GC.AllocateUninitializedArray<byte>(header.WrittenCount + position);
        header.WrittenSpan.CopyTo(page);
        var blob = page.AsSpan(header.WrittenCount);
        var end = 0;
        for (var c = 0; c < columns.Length; c++)
        {
            var column = columns[c];
            var baseIndex = c * 5;
            for (var r = 0; r < 5; r++)
            {
                var (offset, length) = regions[baseIndex + r];
                if (r != 1 && r != 2 && length == 0) continue;
                blob[end..offset].Clear();
                var region = blob.Slice(offset, length);
                end = offset + length;
                switch (r)
                {
                    case 0:
                        // Validity is the inverted NULL bitmap; bits past the last row stay zero.
                        for (var i = 0; i < bitmapBytes; i++) region[i] = (byte)~column.Nulls![i];
                        region[^1] &= tailMask;
                        break;
                    case 1:
                        if (BitConverter.IsLittleEndian)
                        {
                            column.Offsets[0] = 0;
                            MemoryMarshal.AsBytes(column.Offsets.AsSpan(0, rows + 1)).CopyTo(region);
                        }
                        else
                        {
                            BinaryPrimitives.WriteUInt32LittleEndian(region, 0);
                            for (var row = 1; row <= rows; row++) BinaryPrimitives.WriteUInt32LittleEndian(region[(4 * row)..], column.Offsets[row]);
                        }
                        break;
                    case 2: column.Data.AsSpan(0, length).CopyTo(region); break;
                    case 3:
                        column.Truncated.AsSpan(0, length).CopyTo(region);
                        region[^1] &= tailMask;
                        break;
                    default:
                        column.Errors.AsSpan(0, length).CopyTo(region);
                        region[^1] &= tailMask;
                        break;
                }
            }
        }
        var committedCells = cells.Count - (next >= 0 ? openCells : 0);
        var committedExacts = exacts.Count - (next >= 0 ? openExacts : 0);
        var sealedCells = committedCells == 0 ? [] : new CellLength[committedCells];
        if (committedCells > 0) cells.CopyTo(0, sealedCells, 0, committedCells);
        ExactValue[]? sealedExacts = null;
        if (committedExacts > 0)
        {
            sealedExacts = new ExactValue[committedExacts];
            exacts.CopyTo(0, sealedExacts, 0, committedExacts);
        }
        lengths = new PageLengths(rowLengths.AsSpan(0, rows).ToArray(), sealedCells, [.. large], sealedExacts);
        Reset();
        return page;
    }

    private static (int Offset, int Length) Place(ref int position, int length)
    {
        if (length < 0) return (0, 0);
        position = (position + 7) & ~7;
        var offset = position;
        position += length;
        return (offset, length);
    }

    private static void ShiftBitmap(byte[]? bitmap, int rows, int clearBytes, bool hasOpenCell)
    {
        if (bitmap is null) return;
        var openBit = hasOpenCell && (bitmap[rows >> 3] & (1 << (rows & 7))) != 0;
        bitmap.AsSpan(0, clearBytes).Clear();
        if (openBit) bitmap[0] = 1;
    }

    private void Reset()
    {
        var sealedRows = rows;
        FirstRow += sealedRows;
        if (next < 0)
        {
            var bitmapBytes = (sealedRows + 7) / 8;
            foreach (var column in columns)
            {
                column.Length = 0;
                column.Nulls?.AsSpan(0, bitmapBytes).Clear();
                column.Truncated?.AsSpan(0, bitmapBytes).Clear();
                column.Errors?.AsSpan(0, bitmapBytes).Clear();
            }
            rows = 0;
            dataBytes = 0;
            cells.Clear();
            large.Clear();
            exacts.Clear();
            return;
        }
        var clearBytes = (sealedRows + 8) / 8;
        for (var c = 0; c < columns.Length; c++)
        {
            var column = columns[c];
            var hasOpenCell = c < next;
            if (hasOpenCell)
            {
                var committedLength = (int)column.Offsets[sealedRows];
                var openLength = column.Length - committedLength;
                if (openLength > 0) column.Data.AsSpan(committedLength, openLength).CopyTo(column.Data);
                column.Length = openLength;
                column.Offsets[0] = 0;
                column.Offsets[1] = (uint)openLength;
            }
            else column.Length = 0;
            ShiftBitmap(column.Nulls, sealedRows, clearBytes, hasOpenCell);
            ShiftBitmap(column.Truncated, sealedRows, clearBytes, hasOpenCell);
            ShiftBitmap(column.Errors, sealedRows, clearBytes, hasOpenCell);
        }
        var committedCells = cells.Count - openCells;
        for (var i = 0; i < openCells; i++)
        {
            var entry = cells[committedCells + i];
            cells[i] = new CellLength(0, entry.Column, entry.Chars, entry.Bytes, entry.Exact);
        }
        if (cells.Count > openCells) cells.RemoveRange(openCells, cells.Count - openCells);
        var committedExacts = exacts.Count - openExacts;
        for (var i = 0; i < openExacts; i++)
        {
            var entry = exacts[committedExacts + i];
            exacts[i] = new ExactValue(0, entry.Column, entry.Value);
        }
        if (exacts.Count > openExacts) exacts.RemoveRange(openExacts, exacts.Count - openExacts);
        large.Clear();
        rows = 0;
        dataBytes = 0;
    }
}
