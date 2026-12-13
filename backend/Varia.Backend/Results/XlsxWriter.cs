using System.Buffers.Text;
using System.Globalization;
using System.IO.Compression;
using System.Text;
using System.Xml;

namespace Varia.Backend.Results;

/// <summary>Zero-dependency streaming OOXML (.xlsx) workbook writer using BCL <see cref="ZipArchive"/> and
/// <see cref="XmlWriter"/>. Buffers up to <see cref="WidthSampleMaxRows"/> rows (strictly capped at
/// <see cref="WidthSampleMaxBytes"/>, even mid-row) per sheet to emit valid <c>&lt;cols&gt;</c> before
/// <c>&lt;sheetData&gt;</c>, then streams remaining rows with constant memory.</summary>
internal static class XlsxWriter
{
    public const int MaxRows = 1_048_576;
    public const int MaxColumns = 16_384;
    public const int MaxCellChars = 32_767;
    public const int MaxSheetNameChars = 31;
    public const int WidthSampleMaxRows = 1_000;
    public const int WidthSampleMaxBytes = 8 * 1024 * 1024;
    public const int MinColumnWidth = 8;
    public const int MaxColumnWidth = 60;

    internal const int StyleNormal = 0;
    internal const int StyleQuotePrefix = 1;
    internal const int StyleDate = 2;
    internal const int StyleDateTime = 3;
    internal const int StyleHeader = 4;
    internal const int StyleHeaderQuotePrefix = 5;
    internal const int StyleDateTimeMs = 6;

    private const string StyleHeaderStr = "4";
    private const string StyleHeaderQuotePrefixStr = "5";

    private const string MainNs = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
    private const string RelNs = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    private const string PkgRelNs = "http://schemas.openxmlformats.org/package/2006/relationships";
    private const string ContentTypesNs = "http://schemas.openxmlformats.org/package/2006/content-types";
    private const string XmlNs = "http://www.w3.org/XML/1998/namespace";

    private static readonly DateTime ExcelEpoch = new(1899, 12, 31, 0, 0, 0, DateTimeKind.Unspecified);
    private static readonly DateTime LotusLeapBugDate = new(1900, 3, 1, 0, 0, 0, DateTimeKind.Unspecified);
    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);
    private static readonly XmlWriterSettings DocumentSettings = new()
    {
        Encoding = Utf8NoBom,
        Indent = false,
        CheckCharacters = true,
        NewLineHandling = NewLineHandling.Entitize,
        CloseOutput = false
    };

    internal sealed record SheetSource(
        ResultSetBuffer Set,
        ResultView? View,
        string RequestedName,
        Func<long, long, IEnumerable<StoredPage>> ReadPages);

    internal delegate PageView TransposedRowSelector(int fieldIndex, out int rowIndex);

    internal sealed record TransposedSheetSource(
        ResultSetBuffer Set,
        string RequestedName,
        IReadOnlyList<string> FieldNames,
        int[] Columns,
        int RowCount,
        long Capped,
        TransposedRowSelector RowAt);

    internal readonly record struct WorkbookSheet(SheetSource? Tabular, TransposedSheetSource? Transposed)
    {
        public string RequestedName => Tabular?.RequestedName ?? Transposed!.RequestedName;
        public static WorkbookSheet ForTabular(SheetSource sheet) => new(sheet, null);
        public static WorkbookSheet ForTransposed(TransposedSheetSource sheet) => new(null, sheet);
    }

    internal sealed record WriteStats(
        long RowsWritten,
        long TruncatedCells,
        int Sheets,
        long RowsTruncated,
        int ColumnsTruncated,
        long Capped = 0);

    /// <summary>Writes one or more tabular result sets to <paramref name="destination"/> as a valid OOXML workbook.</summary>
    public static WriteStats WriteWorkbook(
        Stream destination,
        IReadOnlyList<SheetSource> sheets,
        bool headers,
        CancellationToken token,
        Action<long, long>? onProgress = null,
        Action? afterPage = null) =>
        WriteWorkbook(destination, sheets, headers, MaxRows, MaxColumns, WidthSampleMaxBytes, token, onProgress, afterPage);

    /// <summary>Internal overload with injectable Excel row/column/sample limits for boundary tests.</summary>
    internal static WriteStats WriteWorkbook(
        Stream destination,
        IReadOnlyList<SheetSource> sheets,
        bool headers,
        int maxRows,
        int maxColumns,
        int widthSampleMaxBytes,
        CancellationToken token,
        Action<long, long>? onProgress = null,
        Action? afterPage = null)
    {
        var wrapped = new WorkbookSheet[sheets.Count];
        for (var i = 0; i < sheets.Count; i++) wrapped[i] = WorkbookSheet.ForTabular(sheets[i]);
        return WriteWorkbook(destination, wrapped, headers, maxRows, maxColumns, widthSampleMaxBytes, token, onProgress, afterPage);
    }

    /// <summary>Writes a single transposed result grid to <paramref name="destination"/> as a valid OOXML workbook.</summary>
    public static WriteStats WriteTransposedWorkbook(
        Stream destination,
        TransposedSheetSource sheet,
        bool headers,
        CancellationToken token,
        Action<long, long>? onProgress = null,
        Action? afterPage = null) =>
        WriteWorkbook(destination, [WorkbookSheet.ForTransposed(sheet)], headers, MaxRows, MaxColumns, WidthSampleMaxBytes, token, onProgress, afterPage);

    /// <summary>Internal overload with injectable Excel row/column/sample limits for transposed boundary tests.</summary>
    internal static WriteStats WriteTransposedWorkbook(
        Stream destination,
        TransposedSheetSource sheet,
        bool headers,
        int maxRows,
        int maxColumns,
        int widthSampleMaxBytes,
        CancellationToken token,
        Action<long, long>? onProgress = null,
        Action? afterPage = null) =>
        WriteWorkbook(destination, [WorkbookSheet.ForTransposed(sheet)], headers, maxRows, maxColumns, widthSampleMaxBytes, token, onProgress, afterPage);

    /// <summary>Writes one or more tabular or transposed sheets to <paramref name="destination"/> as a valid OOXML workbook.</summary>
    public static WriteStats WriteWorkbook(
        Stream destination,
        IReadOnlyList<WorkbookSheet> sheets,
        bool headers,
        CancellationToken token,
        Action<long, long>? onProgress = null,
        Action? afterPage = null) =>
        WriteWorkbook(destination, sheets, headers, MaxRows, MaxColumns, WidthSampleMaxBytes, token, onProgress, afterPage);

    /// <summary>Internal overload with injectable row/column/sample limits for tabular and transposed workbooks.</summary>
    internal static WriteStats WriteWorkbook(
        Stream destination,
        IReadOnlyList<WorkbookSheet> sheets,
        bool headers,
        int maxRows,
        int maxColumns,
        int widthSampleMaxBytes,
        CancellationToken token,
        Action<long, long>? onProgress = null,
        Action? afterPage = null)
    {
        var requested = new string[sheets.Count];
        for (var i = 0; i < sheets.Count; i++) requested[i] = sheets[i].RequestedName;
        var names = SanitizeSheetNames(requested);
        long totalRows = 0;
        long totalProgress = 0;
        long totalTruncatedCells = 0;
        long totalRowsTruncated = 0;
        int totalColumnsTruncated = 0;
        long totalCapped = 0;

        using (var archive = new ZipArchive(destination, ZipArchiveMode.Create, leaveOpen: true))
        {
            WriteContentTypes(archive, names.Length);
            WriteRootRels(archive);
            WriteWorkbookXml(archive, names);
            WriteWorkbookRels(archive, names.Length);
            WriteStylesXml(archive);

            for (var i = 0; i < sheets.Count; i++)
            {
                token.ThrowIfCancellationRequested();
                var entryPath = $"xl/worksheets/sheet{i + 1}.xml";
                var stats = sheets[i].Transposed is { } transposed
                    ? WriteTransposedWorksheet(archive, entryPath, transposed, headers, destination, totalProgress, maxRows, maxColumns, widthSampleMaxBytes, token, onProgress, afterPage, out var units)
                    : WriteWorksheet(archive, entryPath, sheets[i].Tabular!, headers, destination, totalProgress, maxRows, maxColumns, widthSampleMaxBytes, token, onProgress, afterPage, out units);
                totalRows += stats.RowsWritten;
                totalProgress += units;
                totalTruncatedCells += stats.TruncatedCells;
                totalRowsTruncated += stats.RowsTruncated;
                totalColumnsTruncated += stats.ColumnsTruncated;
                totalCapped += stats.Capped;
            }
        }

        return new WriteStats(totalRows, totalTruncatedCells, sheets.Count, totalRowsTruncated, totalColumnsTruncated, totalCapped);
    }

    /// <summary>High-throughput buffered UTF-8 writer for worksheet <c>&lt;row&gt;</c> elements. Writes directly to
    /// UTF-8 bytes without per-cell allocations, escaping XML 1.0 text entities (<c>&amp;</c>, <c>&lt;</c>,
    /// <c>&gt;</c>, and <c>\r</c> as <c>&amp;#xD;</c>) after <see cref="EscapeOoxmlInto"/> guarantees valid XML 1.0
    /// code points.</summary>
    private sealed class Utf8RowWriter
    {
        private readonly Stream _output;
        private readonly byte[] _buf = new byte[64 * 1024];
        private int _pos;

        public readonly byte[] RowNumUtf8 = new byte[12];
        public int RowNumLen;
        public readonly byte[] NumUtf8 = new byte[64];
        public char[] TextBuf = new char[256];
        public char[] EscapeBuf = new char[256];
        public byte[] EncodedUtf8 = new byte[512];

        public Utf8RowWriter(Stream output) => _output = output;

        public void SetRow(int excelRow)
        {
            Utf8Formatter.TryFormat(excelRow, RowNumUtf8, out RowNumLen);
        }

        public void WriteRaw(ReadOnlySpan<byte> bytes)
        {
            if (bytes.Length <= _buf.Length - _pos)
            {
                bytes.CopyTo(_buf.AsSpan(_pos));
                _pos += bytes.Length;
                return;
            }
            Flush();
            if (bytes.Length <= _buf.Length)
            {
                bytes.CopyTo(_buf);
                _pos = bytes.Length;
            }
            else
            {
                _output.Write(bytes);
            }
        }

        public void WriteByte(byte b)
        {
            if (_pos == _buf.Length) Flush();
            _buf[_pos++] = b;
        }

        public void StartRow()
        {
            WriteRaw("<row r=\""u8);
            WriteRaw(RowNumUtf8.AsSpan(0, RowNumLen));
            WriteRaw("\">"u8);
        }

        public void EndRow() => WriteRaw("</row>"u8);

        public void WriteCellOpen(byte[] colRefUtf8)
        {
            WriteRaw("<c r=\""u8);
            WriteRaw(colRefUtf8);
            WriteRaw(RowNumUtf8.AsSpan(0, RowNumLen));
        }

        public void WriteNumberCell(byte[] colRefUtf8, ReadOnlySpan<byte> asciiNumber)
        {
            WriteCellOpen(colRefUtf8);
            WriteRaw("\"><v>"u8);
            WriteRaw(asciiNumber);
            WriteRaw("</v></c>"u8);
        }

        public void WriteBoolCell(byte[] colRefUtf8, bool isTrue)
        {
            WriteCellOpen(colRefUtf8);
            WriteRaw(isTrue ? "\" t=\"b\"><v>1</v></c>"u8 : "\" t=\"b\"><v>0</v></c>"u8);
        }

        public void WriteDateCell(byte[] colRefUtf8, int styleIndex, ReadOnlySpan<byte> serialAscii)
        {
            WriteCellOpen(colRefUtf8);
            WriteRaw(styleIndex switch
            {
                StyleDate => "\" s=\"2\"><v>"u8,
                StyleDateTimeMs => "\" s=\"6\"><v>"u8,
                _ => "\" s=\"3\"><v>"u8
            });
            WriteRaw(serialAscii);
            WriteRaw("</v></c>"u8);
        }

        public void WriteAsciiInlineStrFast(byte[] colRefUtf8, ReadOnlySpan<byte> cleanAscii, bool quotePrefix, bool spacePreserve)
        {
            WriteCellOpen(colRefUtf8);
            WriteRaw(quotePrefix ? "\" t=\"inlineStr\" s=\"1\"><is><t"u8 : "\" t=\"inlineStr\"><is><t"u8);
            if (spacePreserve) WriteRaw(" xml:space=\"preserve\">"u8);
            else WriteByte((byte)'>');
            WriteRaw(cleanAscii);
            WriteRaw("</t></is></c>"u8);
        }

        public void WriteCharsInlineStr(byte[] colRefUtf8, ReadOnlySpan<char> rawChars, out bool truncated)
        {
            var quotePrefix = NeedsQuotePrefix(rawChars);
            ReadOnlySpan<char> toWrite;
            if (rawChars.Length <= MaxCellChars && !NeedsOoxmlEscape(rawChars))
            {
                truncated = false;
                toWrite = rawChars;
            }
            else
            {
                EnsureEscapeCapacity(Math.Min(rawChars.Length + 32, MaxCellChars));
                var len = EscapeOoxmlInto(rawChars, ref EscapeBuf, out truncated);
                toWrite = EscapeBuf.AsSpan(0, len);
            }

            WriteCellOpen(colRefUtf8);
            WriteRaw(quotePrefix ? "\" t=\"inlineStr\" s=\"1\"><is><t"u8 : "\" t=\"inlineStr\"><is><t"u8);
            if (NeedsSpacePreserve(toWrite)) WriteRaw(" xml:space=\"preserve\">"u8);
            else WriteByte((byte)'>');
            WriteXmlEscapedChars(toWrite);
            WriteRaw("</t></is></c>"u8);
        }

        private void WriteXmlEscapedChars(ReadOnlySpan<char> chars)
        {
            if (chars.IsEmpty) return;
            var maxBytes = Utf8NoBom.GetMaxByteCount(chars.Length);
            if (EncodedUtf8.Length < maxBytes)
                EncodedUtf8 = new byte[Math.Max(maxBytes, EncodedUtf8.Length * 2)];
            var byteCount = Utf8NoBom.GetBytes(chars, EncodedUtf8);
            WriteXmlEscapedUtf8(EncodedUtf8.AsSpan(0, byteCount));
        }

        private void WriteXmlEscapedUtf8(ReadOnlySpan<byte> utf8)
        {
            var start = 0;
            for (var i = 0; i < utf8.Length; i++)
            {
                ReadOnlySpan<byte> entity;
                switch (utf8[i])
                {
                    case (byte)'&': entity = "&amp;"u8; break;
                    case (byte)'<': entity = "&lt;"u8; break;
                    case (byte)'>': entity = "&gt;"u8; break;
                    case (byte)'\r': entity = "&#xD;"u8; break;
                    default: continue;
                }
                if (i > start) WriteRaw(utf8.Slice(start, i - start));
                WriteRaw(entity);
                start = i + 1;
            }
            if (start < utf8.Length) WriteRaw(utf8[start..]);
        }

        public void EnsureTextCapacity(int needed)
        {
            if (TextBuf.Length < needed)
                TextBuf = new char[Math.Max(needed, TextBuf.Length * 2)];
        }

        public void EnsureEscapeCapacity(int needed)
        {
            if (EscapeBuf.Length < needed)
                EscapeBuf = new char[Math.Max(needed, EscapeBuf.Length * 2)];
        }

        public void Flush()
        {
            if (_pos > 0)
            {
                _output.Write(_buf, 0, _pos);
                _pos = 0;
            }
        }
    }

    /// <summary>Buffers worksheet row XML up to <c>_maxSampleBytes</c> (enforcing the cap even mid-row on ultra-wide
    /// rows), then flushes the worksheet header (&lt;cols&gt; + &lt;sheetData&gt; + optional header row) and buffered
    /// rows to the ZIP entry stream and switches to direct zero-buffer pass-through.</summary>
    private sealed class SampleOrPassThroughStream : Stream
    {
        private readonly Stream _target;
        private readonly Action _onFlushHeader;
        private readonly int _maxSampleBytes;
        private MemoryStream? _sample;

        public bool Flushed { get; private set; }

        public SampleOrPassThroughStream(Stream target, Action onFlushHeader, int maxSampleBytes)
        {
            _target = target;
            _onFlushHeader = onFlushHeader;
            _maxSampleBytes = Math.Max(0, maxSampleBytes);
            _sample = _maxSampleBytes > 0 ? new MemoryStream(Math.Min(64 * 1024, _maxSampleBytes)) : null;
        }

        public void FlushToTarget()
        {
            if (Flushed) return;
            Flushed = true;
            _onFlushHeader();
            if (_sample is { Length: > 0 })
                _target.Write(_sample.GetBuffer(), 0, (int)_sample.Length);
            _sample?.Dispose();
            _sample = null;
        }

        public override void Write(byte[] buffer, int offset, int count) =>
            Write(buffer.AsSpan(offset, count));

        public override void Write(ReadOnlySpan<byte> buffer)
        {
            if (Flushed)
            {
                _target.Write(buffer);
                return;
            }
            if (_sample is not null && _sample.Length + buffer.Length <= _maxSampleBytes)
            {
                _sample.Write(buffer);
                return;
            }
            FlushToTarget();
            _target.Write(buffer);
        }

        public override void Flush()
        {
            if (Flushed) _target.Flush();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                _sample?.Dispose();
                _sample = null;
            }
            base.Dispose(disposing);
        }

        public override bool CanRead => false;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
    }

    private static WriteStats WriteTransposedWorksheet(
        ZipArchive archive,
        string entryPath,
        TransposedSheetSource sheet,
        bool headers,
        Stream outerStream,
        long progressBeforeSheet,
        int maxRows,
        int maxColumns,
        int widthSampleMaxBytes,
        CancellationToken token,
        Action<long, long>? onProgress,
        Action? afterPage,
        out long progressUnits)
    {
        long truncatedCells = 0;
        var columnsTruncated = 0;
        long rowsTruncated = 0;

        var rawFieldCount = sheet.RowCount;
        var totalCols = (headers ? 1 : 0) + rawFieldCount;
        if (totalCols > maxColumns)
        {
            columnsTruncated = totalCols - maxColumns;
            totalCols = maxColumns;
        }
        var dataFieldCount = headers ? Math.Max(0, totalCols - 1) : totalCols;
        var writeHeader = headers && totalCols > 0;
        var maxDataRows = writeHeader ? maxRows - 1 : maxRows;
        var sourceCols = sheet.Columns;
        var writeRows = writeHeader || dataFieldCount > 0;
        var writeRowCount = writeRows ? Math.Min(sourceCols.Length, maxDataRows) : 0;
        if (writeRows && sourceCols.Length > maxDataRows) rowsTruncated = sourceCols.Length - maxDataRows;
        progressUnits = writeRowCount;

        var colRefs = BuildColumnRefs(totalCols);
        var colRefsUtf8 = BuildColumnRefsUtf8(colRefs);
        var colWidths = new int[totalCols];
        if (writeHeader)
        {
            colWidths[0] = Math.Min(MaxColumnWidth, ResultTextWriter.NameField.Length);
            for (var f = 0; f < dataFieldCount; f++)
                colWidths[f + 1] = Math.Min(MaxColumnWidth, MeasureDisplayWidth(sheet.FieldNames[f].AsSpan()));
        }

        var entry = archive.CreateEntry(entryPath, CompressionLevel.Fastest);
        using var entryStream = entry.Open();
        XmlWriter? sheetXml = null;

        void WriteHeaderToEntry()
        {
            sheetXml = XmlWriter.Create(entryStream, DocumentSettings);
            WriteWorksheetHead(sheetXml, colWidths);
            if (writeHeader)
            {
                sheetXml.WriteStartElement("row", MainNs);
                sheetXml.WriteAttributeString("r", "1");
                WriteHeaderCell(sheetXml, colRefs[0], ResultTextWriter.NameField, out var nameCut);
                if (nameCut) truncatedCells++;
                for (var f = 0; f < dataFieldCount; f++)
                {
                    WriteHeaderCell(sheetXml, colRefs[f + 1], sheet.FieldNames[f], out var hdrCut);
                    if (hdrCut) truncatedCells++;
                }
                sheetXml.WriteEndElement();
            }
            sheetXml.WriteRaw("");
            sheetXml.Flush();
        }

        using var sampleStream = new SampleOrPassThroughStream(entryStream, WriteHeaderToEntry, widthSampleMaxBytes);
        var rowWriter = new Utf8RowWriter(sampleStream);
        try
        {
            var sampledRows = 0;
            for (var r = 0; r < writeRowCount; r++)
            {
                token.ThrowIfCancellationRequested();
                var sourceCol = sourceCols[r];
                var excelRow = (writeHeader ? 2 : 1) + r;
                var colMeta = sheet.Set.Columns[sourceCol];
                var colKind = ClassifyColumn(colMeta);
                var colLabel = string.IsNullOrEmpty(colMeta.Name) ? ResultTextWriter.NoColumnName : colMeta.Name;

                WriteTransposedRow(rowWriter, sheet, sourceCol, colMeta, colKind, colLabel, excelRow, writeHeader, dataFieldCount, colRefsUtf8, sampleStream.Flushed ? null : colWidths, ref truncatedCells);
                if (!sampleStream.Flushed && ++sampledRows >= WidthSampleMaxRows)
                {
                    rowWriter.Flush();
                    sampleStream.FlushToTarget();
                }
                afterPage?.Invoke();
                onProgress?.Invoke(progressBeforeSheet + r + 1, outerStream.CanSeek ? outerStream.Position : 0);
            }

            rowWriter.Flush();
            sampleStream.FlushToTarget();
            sheetXml!.WriteEndElement(); // sheetData
            sheetXml.WriteEndElement();  // worksheet
            sheetXml.Flush();
        }
        finally
        {
            sheetXml?.Dispose();
        }

        return new WriteStats(sheet.RowCount, truncatedCells, 1, rowsTruncated, columnsTruncated, sheet.Capped);
    }

    private static void WriteTransposedRow(
        Utf8RowWriter writer,
        TransposedSheetSource sheet,
        int sourceCol,
        ResultColumn colMeta,
        ColumnKind colKind,
        string colLabel,
        int excelRow,
        bool headers,
        int dataFieldCount,
        byte[][] colRefsUtf8,
        int[]? colWidths,
        ref long truncatedCells)
    {
        writer.SetRow(excelRow);
        writer.StartRow();
        var colOffset = 0;
        if (headers && colRefsUtf8.Length > 0)
        {
            var labelSpan = colLabel.AsSpan();
            writer.WriteCharsInlineStr(colRefsUtf8[0], labelSpan, out var labelCut);
            if (labelCut) truncatedCells++;
            if (colWidths is not null) colWidths[0] = Math.Max(colWidths[0], Math.Min(MaxColumnWidth, MeasureDisplayWidth(labelSpan)));
            colOffset = 1;
        }
        for (var f = 0; f < dataFieldCount; f++)
        {
            var page = sheet.RowAt(f, out var rowIndex);
            if (page.IsNull(sourceCol, rowIndex)) continue;
            var targetCol = colOffset + f;
            WriteTypedCell(writer, page, rowIndex, sourceCol, colMeta, colKind, colRefsUtf8[targetCol], colWidths, targetCol, ref truncatedCells);
        }
        writer.EndRow();
    }

    private static WriteStats WriteWorksheet(
        ZipArchive archive,
        string entryPath,
        SheetSource sheet,
        bool headers,
        Stream outerStream,
        long progressBeforeSheet,
        int maxRows,
        int maxColumns,
        int widthSampleMaxBytes,
        CancellationToken token,
        Action<long, long>? onProgress,
        Action? afterPage,
        out long progressUnits)
    {
        var set = sheet.Set;
        var allColumns = ResultJobs.SavedColumns(set);
        var columnsTruncated = 0;
        int[] selected;
        if (allColumns.Length > maxColumns)
        {
            columnsTruncated = allColumns.Length - maxColumns;
            selected = allColumns[..maxColumns];
        }
        else
        {
            selected = allColumns;
        }

        var colCount = selected.Length;
        var writeHeader = headers && colCount > 0;
        var available = sheet.View?.Rows ?? set.RowsAvailable;
        var maxDataRows = writeHeader ? maxRows - 1 : maxRows;
        var rowsToWrite = colCount == 0 ? 0 : Math.Min(available, maxDataRows);
        var rowsTruncated = colCount == 0 ? 0 : Math.Max(0, available - maxDataRows);

        var colRefs = BuildColumnRefs(colCount);
        var colRefsUtf8 = BuildColumnRefsUtf8(colRefs);
        var colWidths = new int[colCount];
        var colMeta = new ResultColumn[colCount];
        var kinds = new ColumnKind[colCount];
        var oldOf = new int[colCount];
        for (var c = 0; c < colCount; c++)
        {
            var meta = set.Columns[selected[c]];
            colMeta[c] = meta;
            kinds[c] = ClassifyColumn(meta);
            oldOf[c] = meta is { Role: "old", Of: { } of } ? of : -1;
            if (writeHeader)
            {
                var headerText = string.IsNullOrEmpty(meta.Name) ? ResultTextWriter.NoColumnName : meta.Name;
                colWidths[c] = Math.Min(MaxColumnWidth, MeasureDisplayWidth(headerText.AsSpan()));
            }
        }

        var diffIndex = set.Kind == "diff" && selected.Any(c => set.Columns[c].Role == "old") ? set.DiffIndex : null;
        var changed = diffIndex is null ? null : new bool[set.Columns.Count(c => c.Role == "old")];

        var entry = archive.CreateEntry(entryPath, CompressionLevel.Fastest);
        using var entryStream = entry.Open();
        XmlWriter? sheetXml = null;
        long rowsWritten = 0;
        long truncatedCells = 0;

        void WriteHeaderToEntry()
        {
            sheetXml = XmlWriter.Create(entryStream, DocumentSettings);
            WriteWorksheetHead(sheetXml, colWidths);
            if (writeHeader)
            {
                sheetXml.WriteStartElement("row", MainNs);
                sheetXml.WriteAttributeString("r", "1");
                for (var c = 0; c < colCount; c++)
                {
                    var name = colMeta[c].Name;
                    var text = string.IsNullOrEmpty(name) ? ResultTextWriter.NoColumnName : name;
                    WriteHeaderCell(sheetXml, colRefs[c], text, out var hdrCut);
                    if (hdrCut) truncatedCells++;
                }
                sheetXml.WriteEndElement();
            }
            sheetXml.WriteRaw("");
            sheetXml.Flush();
        }

        using var sampleStream = new SampleOrPassThroughStream(entryStream, WriteHeaderToEntry, widthSampleMaxBytes);
        var rowWriter = new Utf8RowWriter(sampleStream);
        try
        {
            if (rowsToWrite > 0)
            {
                var pageScratch = new int[PageView.ScratchLength(set.Columns.Count)];
                using var room = new ReadRoom(set);
                var sampledRows = 0;
                var firstExcelRow = writeHeader ? 2L : 1L;
                foreach (var page in sheet.ReadPages(0, rowsToWrite - 1))
                {
                    token.ThrowIfCancellationRequested();
                    var from = (int)Math.Max(0, -page.FirstRow);
                    var to = (int)Math.Min(page.Rows - 1, rowsToWrite - 1 - page.FirstRow);
                    if (from > to) continue;
                    var view = PageView.Parse(room.Body(page), set.Columns.Count, pageScratch).With(page.Lengths);
                    for (var r = from; r <= to; r++)
                    {
                        if ((r & 255) == 0) token.ThrowIfCancellationRequested();
                        if (diffIndex is not null)
                        {
                            var position = page.FirstRow + r;
                            var storedRow = (int)(sheet.View is { } sorted ? sorted.Order[position] : position);
                            ResultJobs.ChangedPairs(diffIndex, view, r, storedRow, set.Columns.Count - 1, changed!);
                        }
                        var excelRow = (int)(firstExcelRow + rowsWritten);
                        WriteDataRow(rowWriter, view, r, excelRow, selected, colMeta, kinds, oldOf, changed, colRefsUtf8, sampleStream.Flushed ? null : colWidths, ref truncatedCells);
                        if (!sampleStream.Flushed && ++sampledRows >= WidthSampleMaxRows)
                        {
                            rowWriter.Flush();
                            sampleStream.FlushToTarget();
                        }
                        rowsWritten++;
                    }
                    afterPage?.Invoke();
                    onProgress?.Invoke(progressBeforeSheet + rowsWritten, outerStream.CanSeek ? outerStream.Position : 0);
                }
                rowWriter.Flush();
            }

            sampleStream.FlushToTarget();
            sheetXml!.WriteEndElement(); // sheetData
            sheetXml.WriteEndElement();  // worksheet
            sheetXml.Flush();
        }
        finally
        {
            sheetXml?.Dispose();
        }

        progressUnits = rowsWritten;
        return new WriteStats(rowsWritten, truncatedCells, 1, rowsTruncated, columnsTruncated);
    }

    private static void WriteWorksheetHead(XmlWriter xml, int[] colWidths)
    {
        xml.WriteStartDocument(standalone: true);
        xml.WriteStartElement("worksheet", MainNs);
        if (colWidths.Length > 0)
        {
            xml.WriteStartElement("cols", MainNs);
            for (var c = 0; c < colWidths.Length; c++)
            {
                var width = Math.Clamp(colWidths[c] + 2, MinColumnWidth, MaxColumnWidth);
                var idx = (c + 1).ToString(CultureInfo.InvariantCulture);
                xml.WriteStartElement("col", MainNs);
                xml.WriteAttributeString("min", idx);
                xml.WriteAttributeString("max", idx);
                xml.WriteAttributeString("width", width.ToString(CultureInfo.InvariantCulture));
                xml.WriteAttributeString("customWidth", "1");
                xml.WriteEndElement();
            }
            xml.WriteEndElement();
        }
        xml.WriteStartElement("sheetData", MainNs);
    }

    private static void WriteHeaderCell(XmlWriter xml, string colRef, string rawText, out bool truncated)
    {
        var quotePrefix = NeedsQuotePrefix(rawText);
        var escaped = EscapeOoxmlString(rawText, out truncated);
        xml.WriteStartElement("c", MainNs);
        xml.WriteAttributeString("r", colRef + "1");
        xml.WriteAttributeString("t", "inlineStr");
        xml.WriteAttributeString("s", quotePrefix ? StyleHeaderQuotePrefixStr : StyleHeaderStr);
        xml.WriteStartElement("is", MainNs);
        xml.WriteStartElement("t", MainNs);
        if (NeedsSpacePreserve(escaped.AsSpan())) xml.WriteAttributeString("xml", "space", XmlNs, "preserve");
        xml.WriteString(escaped);
        xml.WriteEndElement();
        xml.WriteEndElement();
        xml.WriteEndElement();
    }

    private enum ColumnKind : byte { Text, Number, Boolean, Date, DateTime, DateTimeMs, Binary }

    private static ColumnKind ClassifyColumn(ResultColumn column)
    {
        if (column.Wire == "binary") return ColumnKind.Binary;
        return column.SortKind switch
        {
            ColumnTypes.Boolean => ColumnKind.Boolean,
            ColumnTypes.Integer or ColumnTypes.Decimal or ColumnTypes.Float => ColumnKind.Number,
            ColumnTypes.Date => ColumnKind.Date,
            ColumnTypes.DateTime => UsesMillisecondDateTimeStyle(column) ? ColumnKind.DateTimeMs : ColumnKind.DateTime,
            _ => ColumnKind.Text
        };
    }

    /// <summary>Whether a <see cref="ColumnTypes.DateTime"/> column should display millisecond precision
    /// (<c>yyyy-mm-dd hh:mm:ss.000</c>, style 6) rather than whole seconds (<c>yyyy-mm-dd hh:mm:ss</c>, style 3).
    /// <c>smalldatetime</c> and <c>datetime2(0)</c> stay whole seconds; <c>datetime</c>, <c>datetime2(1..7)</c> (and
    /// bare <c>datetime2</c>), and BigQuery <c>DATETIME</c> use milliseconds.</summary>
    internal static bool UsesMillisecondDateTimeStyle(ResultColumn column)
    {
        var baseName = ColumnTypes.BaseName(column.DataType);
        if (baseName == "smalldatetime") return false;
        if (baseName == "datetime2")
        {
            if (column.Scale is { } scale) return scale > 0;
            return ParseParenthesizedScale(column.DataType) != 0;
        }
        if (baseName == "datetime") return true;
        return column.Scale is null or > 0;
    }

    private static int? ParseParenthesizedScale(string dataType)
    {
        var open = dataType.IndexOf('(');
        if (open < 0) return null;
        var close = dataType.IndexOf(')', open + 1);
        if (close <= open + 1) return null;
        return int.TryParse(dataType.AsSpan(open + 1, close - open - 1).Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var scale)
            ? scale
            : null;
    }

    private static void WriteDataRow(
        Utf8RowWriter writer,
        in PageView page,
        int row,
        int excelRow,
        int[] selected,
        ResultColumn[] colMeta,
        ColumnKind[] kinds,
        int[] oldOf,
        bool[]? changed,
        byte[][] colRefsUtf8,
        int[]? colWidths,
        ref long truncatedCells)
    {
        writer.SetRow(excelRow);
        writer.StartRow();
        for (var c = 0; c < selected.Length; c++)
        {
            var colIndex = selected[c];
            var pairOf = oldOf[c];
            if (pairOf >= 0 && changed is not null)
            {
                if (pairOf >= changed.Length || !changed[pairOf]) continue;
                if (page.IsNull(colIndex, row))
                {
                    writer.WriteAsciiInlineStrFast(colRefsUtf8[c], "NULL"u8, quotePrefix: false, spacePreserve: false);
                    if (colWidths is not null) colWidths[c] = Math.Max(colWidths[c], 4);
                    continue;
                }
            }
            if (page.IsNull(colIndex, row)) continue;
            WriteTypedCell(writer, page, row, colIndex, colMeta[c], kinds[c], colRefsUtf8[c], colWidths, c, ref truncatedCells);
        }
        writer.EndRow();
    }

    private static void WriteTypedCell(
        Utf8RowWriter writer,
        in PageView page,
        int row,
        int colIndex,
        ResultColumn colMeta,
        ColumnKind kind,
        byte[] colRefUtf8,
        int[]? colWidths,
        int widthSlot,
        ref long truncatedCells)
    {
        var cellTruncated = page.IsTruncated(colIndex, row);
        var span = page.Span(colIndex, row);
        switch (kind)
        {
            case ColumnKind.Binary:
            {
                var hexLen = FormatBinaryHexUtf8(span, writer, out var hexCut);
                writer.WriteAsciiInlineStrFast(colRefUtf8, writer.EncodedUtf8.AsSpan(0, hexLen), quotePrefix: false, spacePreserve: false);
                if (hexCut) cellTruncated = true;
                if (colWidths is not null) colWidths[widthSlot] = Math.Max(colWidths[widthSlot], Math.Min(MaxColumnWidth, hexLen));
                break;
            }
            case ColumnKind.Boolean:
            {
                var bit = ColumnTypes.BooleanNumber(span);
                if (bit.Length == 1 && bit[0] is (byte)'0' or (byte)'1')
                {
                    writer.WriteBoolCell(colRefUtf8, bit[0] == (byte)'1');
                    if (colWidths is not null) colWidths[widthSlot] = Math.Max(colWidths[widthSlot], 5);
                }
                else
                {
                    WriteUtf8TextCell(writer, colRefUtf8, span, colWidths, widthSlot, ref cellTruncated);
                }
                break;
            }
            case ColumnKind.Number:
            {
                if (TryWriteNumericCell(writer, page, row, colIndex, colMeta, span, colRefUtf8, out var width))
                {
                    if (colWidths is not null) colWidths[widthSlot] = Math.Max(colWidths[widthSlot], Math.Min(MaxColumnWidth, width));
                }
                else
                {
                    WriteUtf8TextCell(writer, colRefUtf8, span, colWidths, widthSlot, ref cellTruncated);
                }
                break;
            }
            case ColumnKind.Date:
            case ColumnKind.DateTime:
            case ColumnKind.DateTimeMs:
            {
                var dateOnly = kind == ColumnKind.Date;
                var includeMs = kind == ColumnKind.DateTimeMs;
                if (TryToExcelDateSerial(span, dateOnly, out var serial, out var styleIndex, includeMs))
                {
                    int len;
                    if (dateOnly || serial == Math.Truncate(serial))
                        Utf8Formatter.TryFormat((long)serial, writer.NumUtf8, out len);
                    else
                        serial.TryFormat(writer.NumUtf8, out len, "G17", CultureInfo.InvariantCulture);
                    writer.WriteDateCell(colRefUtf8, styleIndex, writer.NumUtf8.AsSpan(0, len));
                    if (colWidths is not null)
                    {
                        var width = styleIndex switch
                        {
                            StyleDate => 10,
                            StyleDateTimeMs => 23,
                            _ => 19
                        };
                        colWidths[widthSlot] = Math.Max(colWidths[widthSlot], width);
                    }
                }
                else
                {
                    WriteUtf8TextCell(writer, colRefUtf8, span, colWidths, widthSlot, ref cellTruncated);
                }
                break;
            }
            default:
            {
                WriteUtf8TextCell(writer, colRefUtf8, span, colWidths, widthSlot, ref cellTruncated);
                break;
            }
        }
        if (cellTruncated) truncatedCells++;
    }

    private static void WriteUtf8TextCell(
        Utf8RowWriter writer,
        byte[] colRefUtf8,
        ReadOnlySpan<byte> utf8,
        int[]? colWidths,
        int widthSlot,
        ref bool cellTruncated)
    {
        // Fast path for printable ASCII cells (0x20..0x7E) without XML entities (& < >) or literal _xHHHH_ escapes:
        // avoids UTF-8 -> UTF-16 -> UTF-8 transcoding completely.
        if (utf8.Length <= MaxCellChars
            && !utf8.ContainsAnyExceptInRange((byte)0x20, (byte)0x7E)
            && !utf8.ContainsAny((byte)'&', (byte)'<', (byte)'>')
            && !ContainsAsciiOoxmlHexEscape(utf8))
        {
            var quotePrefix = NeedsAsciiQuotePrefix(utf8);
            var spacePreserve = utf8.Length > 0 && (utf8[0] == (byte)' ' || utf8[^1] == (byte)' ');
            writer.WriteAsciiInlineStrFast(colRefUtf8, utf8, quotePrefix, spacePreserve);
            if (colWidths is not null) colWidths[widthSlot] = Math.Max(colWidths[widthSlot], Math.Min(MaxColumnWidth, utf8.Length));
            return;
        }

        // Cap UTF-8 decoding at (MaxCellChars + 4) * 3 bytes: every UTF-16 code unit takes <= 3 UTF-8 bytes,
        // so this prefix always yields >= MaxCellChars UTF-16 chars without allocating multi-MB scratch buffers.
        const int maxDecodeBytes = (MaxCellChars + 4) * 3;
        var slice = utf8;
        if (slice.Length > maxDecodeBytes)
        {
            var cut = maxDecodeBytes;
            var minCut = Math.Max(0, cut - 3);
            while (cut > minCut && (slice[cut] & 0xC0) == 0x80) cut--;
            slice = slice[..cut];
            cellTruncated = true;
        }
        var maxChars = Utf8NoBom.GetMaxCharCount(slice.Length);
        writer.EnsureTextCapacity(maxChars);
        var charCount = Utf8NoBom.GetChars(slice, writer.TextBuf);
        var charSpan = writer.TextBuf.AsSpan(0, charCount);
        writer.WriteCharsInlineStr(colRefUtf8, charSpan, out var strCut);
        if (strCut) cellTruncated = true;
        if (colWidths is not null) colWidths[widthSlot] = Math.Max(colWidths[widthSlot], Math.Min(MaxColumnWidth, MeasureDisplayWidth(charSpan)));
    }

    private static bool ContainsAsciiOoxmlHexEscape(ReadOnlySpan<byte> ascii)
    {
        var idx = ascii.IndexOf((byte)'_');
        while (idx >= 0 && idx + 6 < ascii.Length)
        {
            if (ascii[idx + 1] == (byte)'x'
                && ascii[idx + 6] == (byte)'_'
                && IsHexDigit((char)ascii[idx + 2])
                && IsHexDigit((char)ascii[idx + 3])
                && IsHexDigit((char)ascii[idx + 4])
                && IsHexDigit((char)ascii[idx + 5]))
                return true;
            var next = ascii[(idx + 1)..].IndexOf((byte)'_');
            if (next < 0) return false;
            idx += 1 + next;
        }
        return false;
    }

    private static bool NeedsAsciiQuotePrefix(ReadOnlySpan<byte> ascii)
    {
        if (ascii.IsEmpty) return false;
        var i = 0;
        while (i < ascii.Length && ascii[i] == (byte)' ') i++;
        return i < ascii.Length && ascii[i] is (byte)'=' or (byte)'+' or (byte)'-' or (byte)'@';
    }

    private static bool TryWriteNumericCell(
        Utf8RowWriter writer,
        in PageView page,
        int row,
        int colIndex,
        ResultColumn colMeta,
        ReadOnlySpan<byte> span,
        byte[] colRefUtf8,
        out int displayWidth)
    {
        if (ColumnTypes.HoldsExact(colMeta) && page.TryExact(colIndex, row, out var exact))
        {
            if (!double.IsFinite(exact)) { displayWidth = 0; return false; }
            int len;
            if (colMeta.DataType.Equals("real", StringComparison.OrdinalIgnoreCase) && (float)exact == exact)
                ((float)exact).TryFormat(writer.NumUtf8, out len, provider: CultureInfo.InvariantCulture);
            else
                exact.TryFormat(writer.NumUtf8, out len, provider: CultureInfo.InvariantCulture);
            writer.WriteNumberCell(colRefUtf8, writer.NumUtf8.AsSpan(0, len));
            displayWidth = len;
            return true;
        }
        if (ResultTextWriter.IsJsonNumber(span) && ResultTextWriter.KeepsValue(span))
        {
            writer.WriteNumberCell(colRefUtf8, span);
            displayWidth = span.Length;
            return true;
        }
        displayWidth = 0;
        return false;
    }

    /// <summary>Converts an ISO date (<c>yyyy-MM-dd</c>) or unzoned datetime (<c>yyyy-MM-dd[ T]HH:mm:ss(.f{1..7})?</c>)
    /// to an Excel 1900-system serial number including the Lotus 1-2-3 Feb 29, 1900 serial 60 offset. Returns false
    /// for dates before 1900-01-01, zoned timestamps, or sub-millisecond fractional seconds.</summary>
    internal static bool TryToExcelDateSerial(ReadOnlySpan<byte> utf8, bool dateOnly, out double serial, out int styleIndex, bool includeMilliseconds = false)
    {
        serial = 0;
        styleIndex = dateOnly ? StyleDate : (includeMilliseconds ? StyleDateTimeMs : StyleDateTime);
        if (utf8.Length < 10 || utf8.Length > 32) return false;
        if (utf8[4] != (byte)'-' || utf8[7] != (byte)'-') return false;
        if (!TryParseAsciiInt(utf8[0..4], out var year)
            || !TryParseAsciiInt(utf8[5..7], out var month)
            || !TryParseAsciiInt(utf8[8..10], out var day))
            return false;
        if (year < 1900 || year > 9999 || month < 1 || month > 12 || day < 1 || day > DateTime.DaysInMonth(year, month))
            return false;

        if (dateOnly)
        {
            if (utf8.Length != 10) return false;
            var date = new DateTime(year, month, day, 0, 0, 0, DateTimeKind.Unspecified);
            var days = (date - ExcelEpoch).Days;
            if (date >= LotusLeapBugDate) days++;
            serial = days;
            return true;
        }

        if (utf8.Length == 10)
        {
            var date = new DateTime(year, month, day, 0, 0, 0, DateTimeKind.Unspecified);
            var days = (date - ExcelEpoch).Days;
            if (date >= LotusLeapBugDate) days++;
            serial = days;
            return true;
        }

        if (utf8.Length < 19 || utf8[10] is not ((byte)' ' or (byte)'T') || utf8[13] != (byte)':' || utf8[16] != (byte)':')
            return false;
        if (!TryParseAsciiInt(utf8[11..13], out var hour)
            || !TryParseAsciiInt(utf8[14..16], out var minute)
            || !TryParseAsciiInt(utf8[17..19], out var second))
            return false;
        if (hour > 23 || minute > 59 || second > 59) return false;

        long fracTicks = 0;
        if (utf8.Length > 19)
        {
            if (utf8[19] != (byte)'.') return false;
            var frac = utf8[20..];
            if (frac.IsEmpty || frac.Length > 7) return false;
            long scale = 1_000_000;
            for (var i = 0; i < frac.Length; i++)
            {
                var d = frac[i] - (byte)'0';
                if ((uint)d > 9u) return false;
                // Any non-zero digit past millisecond precision (4th..7th fractional digit) falls back to ISO text.
                if (i >= 3 && d != 0) return false;
                fracTicks += d * scale;
                scale /= 10;
            }
        }

        if (fracTicks > 0) styleIndex = StyleDateTimeMs;
        var dt = new DateTime(year, month, day, hour, minute, second, DateTimeKind.Unspecified).AddTicks(fracTicks);
        var wholeDays = (dt.Date - ExcelEpoch).Days;
        if (dt.Date >= LotusLeapBugDate) wholeDays++;
        serial = wholeDays + (double)dt.TimeOfDay.Ticks / TimeSpan.TicksPerDay;
        return true;
    }

    private static bool TryParseAsciiInt(ReadOnlySpan<byte> digits, out int value)
    {
        value = 0;
        if (digits.IsEmpty) return false;
        for (var i = 0; i < digits.Length; i++)
        {
            var d = digits[i] - (byte)'0';
            if ((uint)d > 9u) return false;
            value = value * 10 + d;
        }
        return true;
    }

    internal static bool NeedsQuotePrefix(string text) => NeedsQuotePrefix(text.AsSpan());

    private static bool NeedsQuotePrefix(ReadOnlySpan<char> text)
    {
        if (text.IsEmpty) return false;
        if (text[0] is '=' or '+' or '-' or '@' or '\t' or '\r' or '\n') return true;
        var i = 0;
        while (i < text.Length && (char.IsWhiteSpace(text[i]) || char.IsControl(text[i]))) i++;
        return i < text.Length && text[i] is '=' or '+' or '-' or '@';
    }

    /// <summary>Escapes illegal XML 1.0 control characters and unpaired surrogates as OOXML <c>_xHHHH_</c>, and
    /// escapes existing literal <c>_xHHHH_</c> sequences as <c>_x005F_xHHHH_</c>. Truncates safely to
    /// <see cref="MaxCellChars"/>. Returns <paramref name="text"/> unchanged without allocating when no escaping or
    /// truncation is needed.</summary>
    internal static string EscapeOoxmlString(string text, out bool truncated)
    {
        var span = text.AsSpan();
        if (span.Length <= MaxCellChars && !NeedsOoxmlEscape(span))
        {
            truncated = false;
            return text;
        }
        var dest = new char[Math.Min(span.Length + 32, MaxCellChars)];
        var len = EscapeOoxmlInto(span, ref dest, out truncated);
        return new string(dest, 0, len);
    }

    private static bool NeedsOoxmlEscape(ReadOnlySpan<char> span)
    {
        for (var i = 0; i < span.Length; i++)
        {
            var ch = span[i];
            if (ch < 0x20)
            {
                if (ch is not ('\t' or '\n' or '\r')) return true;
            }
            else if (ch == '_')
            {
                if (IsOoxmlHexEscapeAt(span, i)) return true;
            }
            else if (ch >= 0xD800)
            {
                if (char.IsHighSurrogate(ch))
                {
                    if (i + 1 < span.Length && char.IsLowSurrogate(span[i + 1])) { i++; continue; }
                    return true;
                }
                if (char.IsLowSurrogate(ch) || ch is '\uFFFE' or '\uFFFF') return true;
            }
        }
        return false;
    }

    private static int EscapeOoxmlInto(ReadOnlySpan<char> text, ref char[] dest, out bool truncated)
    {
        truncated = false;
        var written = 0;
        static void Ensure(ref char[] buffer, int needed)
        {
            if (buffer.Length < needed)
                Array.Resize(ref buffer, Math.Min(MaxCellChars, Math.Max(needed, buffer.Length * 2)));
        }

        for (var i = 0; i < text.Length; i++)
        {
            var ch = text[i];
            if (ch == '_' && IsOoxmlHexEscapeAt(text, i))
            {
                if (written + 7 > MaxCellChars) { truncated = true; break; }
                Ensure(ref dest, written + 7);
                "_x005F_".AsSpan().CopyTo(dest.AsSpan(written));
                written += 7;
                continue;
            }
            if (char.IsHighSurrogate(ch))
            {
                if (i + 1 < text.Length && char.IsLowSurrogate(text[i + 1]))
                {
                    if (written + 2 > MaxCellChars) { truncated = true; break; }
                    Ensure(ref dest, written + 2);
                    dest[written++] = ch;
                    dest[written++] = text[++i];
                    continue;
                }
                if (written + 7 > MaxCellChars) { truncated = true; break; }
                Ensure(ref dest, written + 7);
                WriteOoxmlEscape(dest, written, ch);
                written += 7;
                continue;
            }
            if (char.IsLowSurrogate(ch) || IsIllegalXml10Char(ch))
            {
                if (written + 7 > MaxCellChars) { truncated = true; break; }
                Ensure(ref dest, written + 7);
                WriteOoxmlEscape(dest, written, ch);
                written += 7;
                continue;
            }
            if (written + 1 > MaxCellChars) { truncated = true; break; }
            Ensure(ref dest, written + 1);
            dest[written++] = ch;
        }
        return written;
    }

    private static bool IsIllegalXml10Char(char ch) =>
        ch is <= '\u0008' or '\u000B' or '\u000C' or (>= '\u000E' and <= '\u001F') or '\uFFFE' or '\uFFFF';

    private static bool IsOoxmlHexEscapeAt(ReadOnlySpan<char> text, int index) =>
        index + 6 < text.Length
        && text[index] == '_'
        && text[index + 1] == 'x'
        && text[index + 6] == '_'
        && IsHexDigit(text[index + 2])
        && IsHexDigit(text[index + 3])
        && IsHexDigit(text[index + 4])
        && IsHexDigit(text[index + 5]);

    private static bool IsHexDigit(char c) =>
        c is (>= '0' and <= '9') or (>= 'a' and <= 'f') or (>= 'A' and <= 'F');

    private static void WriteOoxmlEscape(char[] dest, int index, char ch)
    {
        const string hex = "0123456789ABCDEF";
        var v = (int)ch;
        dest[index] = '_';
        dest[index + 1] = 'x';
        dest[index + 2] = hex[(v >> 12) & 0xF];
        dest[index + 3] = hex[(v >> 8) & 0xF];
        dest[index + 4] = hex[(v >> 4) & 0xF];
        dest[index + 5] = hex[v & 0xF];
        dest[index + 6] = '_';
    }

    private static bool NeedsSpacePreserve(ReadOnlySpan<char> text)
    {
        if (text.IsEmpty) return false;
        if (char.IsWhiteSpace(text[0]) || char.IsWhiteSpace(text[^1])) return true;
        return text.ContainsAny('\n', '\r', '\t');
    }

    private static int FormatBinaryHexUtf8(ReadOnlySpan<byte> bytes, Utf8RowWriter writer, out bool truncated)
    {
        const int maxBytes = (MaxCellChars - 2) / 2;
        ReadOnlySpan<byte> hex = "0123456789ABCDEF"u8;
        int byteCount;
        if (bytes.Length > maxBytes)
        {
            truncated = true;
            byteCount = maxBytes;
        }
        else
        {
            truncated = false;
            byteCount = bytes.Length;
        }
        var totalBytes = 2 + byteCount * 2;
        if (writer.EncodedUtf8.Length < totalBytes)
            writer.EncodedUtf8 = new byte[Math.Max(totalBytes, writer.EncodedUtf8.Length * 2)];
        var dst = writer.EncodedUtf8;
        dst[0] = (byte)'0';
        dst[1] = (byte)'x';
        var p = 2;
        for (var i = 0; i < byteCount; i++)
        {
            var b = bytes[i];
            dst[p++] = hex[b >> 4];
            dst[p++] = hex[b & 0xF];
        }
        return totalBytes;
    }

    private static int MeasureDisplayWidth(ReadOnlySpan<char> text)
    {
        if (text.IsEmpty) return 0;
        var best = 0;
        var line = 0;
        for (var i = 0; i < text.Length; i++)
        {
            var ch = text[i];
            if (ch is '\r' or '\n')
            {
                if (line > best) best = line;
                line = 0;
                continue;
            }
            line++;
            if (line >= MaxColumnWidth) return MaxColumnWidth;
        }
        return Math.Max(best, line);
    }

    /// <summary>Sanitizes and case-insensitively deduplicates worksheet names to Excel's strict rules: max 31 chars,
    /// no <c>[]:*?/\ </c>, no leading or trailing <c>'</c>, not reserved <c>History</c>, fallback <c>Result N</c>.</summary>
    internal static string[] SanitizeSheetNames(IReadOnlyList<string?> requested)
    {
        var result = new string[requested.Count];
        var used = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < requested.Count; i++)
        {
            var fallback = "Result " + (i + 1).ToString(CultureInfo.InvariantCulture);
            var clean = SanitizeSingleSheetName(requested[i], fallback);
            var reserved = string.Equals(clean, "History", StringComparison.OrdinalIgnoreCase);
            if (!reserved && used.Add(clean))
            {
                result[i] = clean;
                continue;
            }
            for (var n = reserved ? 1 : 2; ; n++)
            {
                var suffix = " (" + n.ToString(CultureInfo.InvariantCulture) + ")";
                var maxBase = MaxSheetNameChars - suffix.Length;
                var prefix = TrimSheetFragment(TruncateSafely(clean, maxBase));
                if (prefix.Length == 0) prefix = TrimSheetFragment(TruncateSafely(fallback, maxBase));
                var candidate = prefix + suffix;
                if (used.Add(candidate))
                {
                    result[i] = candidate;
                    break;
                }
            }
        }
        return result;
    }

    private static string SanitizeSingleSheetName(string? raw, string fallback)
    {
        if (string.IsNullOrWhiteSpace(raw)) return fallback;
        var sb = new StringBuilder(Math.Min(raw.Length, MaxSheetNameChars * 2));
        var hasValidChar = false;
        for (var i = 0; i < raw.Length; i++)
        {
            var ch = raw[i];
            if (ch is '[' or ']' or ':' or '*' or '?' or '/' or '\\' || IsIllegalXml10Char(ch) || ch is '\t' or '\r' or '\n')
                sb.Append('_');
            else if (char.IsHighSurrogate(ch))
            {
                if (i + 1 < raw.Length && char.IsLowSurrogate(raw[i + 1]))
                {
                    sb.Append(ch);
                    sb.Append(raw[++i]);
                    hasValidChar = true;
                }
                else sb.Append('_');
            }
            else if (char.IsLowSurrogate(ch))
                sb.Append('_');
            else
            {
                sb.Append(ch);
                if (!char.IsWhiteSpace(ch) && ch != '\'') hasValidChar = true;
            }
        }
        var trimmed = TrimSheetFragment(TruncateSafely(TrimSheetFragment(sb.ToString()), MaxSheetNameChars));
        if (trimmed.Length == 0) return fallback;
        return hasValidChar ? trimmed : fallback;
    }

    private static string TrimSheetFragment(string text)
    {
        var start = 0;
        var end = text.Length;
        while (start < end && (char.IsWhiteSpace(text[start]) || text[start] == '\'')) start++;
        while (end > start && (char.IsWhiteSpace(text[end - 1]) || text[end - 1] == '\'')) end--;
        return start == 0 && end == text.Length ? text : text[start..end];
    }

    private static string TruncateSafely(string text, int maxChars)
    {
        if (text.Length <= maxChars) return text;
        if (maxChars <= 0) return string.Empty;
        var len = maxChars;
        if (char.IsHighSurrogate(text[len - 1])) len--;
        return text[..len];
    }

    internal static string ColumnLetters(int zeroBasedIndex)
    {
        Span<char> chars = stackalloc char[4];
        var pos = chars.Length;
        var n = zeroBasedIndex + 1;
        while (n > 0)
        {
            n--;
            chars[--pos] = (char)('A' + (n % 26));
            n /= 26;
        }
        return new string(chars[pos..]);
    }

    private static string[] BuildColumnRefs(int count)
    {
        var refs = new string[count];
        for (var i = 0; i < count; i++) refs[i] = ColumnLetters(i);
        return refs;
    }

    private static byte[][] BuildColumnRefsUtf8(string[] colRefs)
    {
        var utf8 = new byte[colRefs.Length][];
        for (var i = 0; i < colRefs.Length; i++) utf8[i] = Encoding.ASCII.GetBytes(colRefs[i]);
        return utf8;
    }

    private static void WriteContentTypes(ZipArchive archive, int sheetCount)
    {
        var entry = archive.CreateEntry("[Content_Types].xml", CompressionLevel.Fastest);
        using var stream = entry.Open();
        using var xml = XmlWriter.Create(stream, DocumentSettings);
        xml.WriteStartDocument(standalone: true);
        xml.WriteStartElement("Types", ContentTypesNs);
        WriteDefaultType(xml, "rels", "application/vnd.openxmlformats-package.relationships+xml");
        WriteDefaultType(xml, "xml", "application/xml");
        WriteOverrideType(xml, "/xl/workbook.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml");
        WriteOverrideType(xml, "/xl/styles.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml");
        for (var i = 1; i <= sheetCount; i++)
            WriteOverrideType(xml, $"/xl/worksheets/sheet{i}.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml");
        xml.WriteEndElement();
        xml.Flush();
    }

    private static void WriteDefaultType(XmlWriter xml, string ext, string contentType)
    {
        xml.WriteStartElement("Default", ContentTypesNs);
        xml.WriteAttributeString("Extension", ext);
        xml.WriteAttributeString("ContentType", contentType);
        xml.WriteEndElement();
    }

    private static void WriteOverrideType(XmlWriter xml, string partName, string contentType)
    {
        xml.WriteStartElement("Override", ContentTypesNs);
        xml.WriteAttributeString("PartName", partName);
        xml.WriteAttributeString("ContentType", contentType);
        xml.WriteEndElement();
    }

    private static void WriteRootRels(ZipArchive archive)
    {
        var entry = archive.CreateEntry("_rels/.rels", CompressionLevel.Fastest);
        using var stream = entry.Open();
        using var xml = XmlWriter.Create(stream, DocumentSettings);
        xml.WriteStartDocument(standalone: true);
        xml.WriteStartElement("Relationships", PkgRelNs);
        xml.WriteStartElement("Relationship", PkgRelNs);
        xml.WriteAttributeString("Id", "rId1");
        xml.WriteAttributeString("Type", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument");
        xml.WriteAttributeString("Target", "xl/workbook.xml");
        xml.WriteEndElement();
        xml.WriteEndElement();
        xml.Flush();
    }

    private static void WriteWorkbookXml(ZipArchive archive, string[] sheetNames)
    {
        var entry = archive.CreateEntry("xl/workbook.xml", CompressionLevel.Fastest);
        using var stream = entry.Open();
        using var xml = XmlWriter.Create(stream, DocumentSettings);
        xml.WriteStartDocument(standalone: true);
        xml.WriteStartElement("workbook", MainNs);
        xml.WriteAttributeString("xmlns", "r", null, RelNs);
        xml.WriteStartElement("sheets", MainNs);
        for (var i = 0; i < sheetNames.Length; i++)
        {
            var id = (i + 1).ToString(CultureInfo.InvariantCulture);
            xml.WriteStartElement("sheet", MainNs);
            xml.WriteAttributeString("name", sheetNames[i]);
            xml.WriteAttributeString("sheetId", id);
            xml.WriteAttributeString("id", RelNs, "rId" + id);
            xml.WriteEndElement();
        }
        xml.WriteEndElement();
        xml.WriteEndElement();
        xml.Flush();
    }

    private static void WriteWorkbookRels(ZipArchive archive, int sheetCount)
    {
        var entry = archive.CreateEntry("xl/_rels/workbook.xml.rels", CompressionLevel.Fastest);
        using var stream = entry.Open();
        using var xml = XmlWriter.Create(stream, DocumentSettings);
        xml.WriteStartDocument(standalone: true);
        xml.WriteStartElement("Relationships", PkgRelNs);
        for (var i = 1; i <= sheetCount; i++)
        {
            xml.WriteStartElement("Relationship", PkgRelNs);
            xml.WriteAttributeString("Id", "rId" + i.ToString(CultureInfo.InvariantCulture));
            xml.WriteAttributeString("Type", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet");
            xml.WriteAttributeString("Target", $"worksheets/sheet{i}.xml");
            xml.WriteEndElement();
        }
        xml.WriteStartElement("Relationship", PkgRelNs);
        xml.WriteAttributeString("Id", "rId" + (sheetCount + 1).ToString(CultureInfo.InvariantCulture));
        xml.WriteAttributeString("Type", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles");
        xml.WriteAttributeString("Target", "styles.xml");
        xml.WriteEndElement();
        xml.WriteEndElement();
        xml.Flush();
    }

    private static void WriteStylesXml(ZipArchive archive)
    {
        var entry = archive.CreateEntry("xl/styles.xml", CompressionLevel.Fastest);
        using var stream = entry.Open();
        using var xml = XmlWriter.Create(stream, DocumentSettings);
        xml.WriteStartDocument(standalone: true);
        xml.WriteStartElement("styleSheet", MainNs);

        // Custom number formats for ISO Date (164), whole-second DateTime (165), and millisecond DateTime (166).
        xml.WriteStartElement("numFmts", MainNs);
        xml.WriteAttributeString("count", "3");
        xml.WriteStartElement("numFmt", MainNs);
        xml.WriteAttributeString("numFmtId", "164");
        xml.WriteAttributeString("formatCode", "yyyy-mm-dd");
        xml.WriteEndElement();
        xml.WriteStartElement("numFmt", MainNs);
        xml.WriteAttributeString("numFmtId", "165");
        xml.WriteAttributeString("formatCode", "yyyy-mm-dd hh:mm:ss");
        xml.WriteEndElement();
        xml.WriteStartElement("numFmt", MainNs);
        xml.WriteAttributeString("numFmtId", "166");
        xml.WriteAttributeString("formatCode", "yyyy-mm-dd hh:mm:ss.000");
        xml.WriteEndElement();
        xml.WriteEndElement();

        // Fonts: 0 = Normal, 1 = Bold header.
        xml.WriteStartElement("fonts", MainNs);
        xml.WriteAttributeString("count", "2");
        xml.WriteStartElement("font", MainNs);
        WriteEmptyVal(xml, "sz", "11");
        WriteEmptyVal(xml, "name", "Calibri");
        xml.WriteEndElement();
        xml.WriteStartElement("font", MainNs);
        xml.WriteStartElement("b", MainNs);
        xml.WriteEndElement();
        WriteEmptyVal(xml, "sz", "11");
        WriteEmptyVal(xml, "name", "Calibri");
        xml.WriteEndElement();
        xml.WriteEndElement();

        // Fills: both mandatory Excel built-in fills (none + gray125).
        xml.WriteStartElement("fills", MainNs);
        xml.WriteAttributeString("count", "2");
        xml.WriteStartElement("fill", MainNs);
        xml.WriteStartElement("patternFill", MainNs);
        xml.WriteAttributeString("patternType", "none");
        xml.WriteEndElement();
        xml.WriteEndElement();
        xml.WriteStartElement("fill", MainNs);
        xml.WriteStartElement("patternFill", MainNs);
        xml.WriteAttributeString("patternType", "gray125");
        xml.WriteEndElement();
        xml.WriteEndElement();
        xml.WriteEndElement();

        // Borders: 1 empty border.
        xml.WriteStartElement("borders", MainNs);
        xml.WriteAttributeString("count", "1");
        xml.WriteStartElement("border", MainNs);
        xml.WriteStartElement("left", MainNs); xml.WriteEndElement();
        xml.WriteStartElement("right", MainNs); xml.WriteEndElement();
        xml.WriteStartElement("top", MainNs); xml.WriteEndElement();
        xml.WriteStartElement("bottom", MainNs); xml.WriteEndElement();
        xml.WriteStartElement("diagonal", MainNs); xml.WriteEndElement();
        xml.WriteEndElement();
        xml.WriteEndElement();

        // Cell style Xfs.
        xml.WriteStartElement("cellStyleXfs", MainNs);
        xml.WriteAttributeString("count", "1");
        xml.WriteStartElement("xf", MainNs);
        xml.WriteAttributeString("numFmtId", "0");
        xml.WriteAttributeString("fontId", "0");
        xml.WriteAttributeString("fillId", "0");
        xml.WriteAttributeString("borderId", "0");
        xml.WriteEndElement();
        xml.WriteEndElement();

        // Cell Xfs: 0 Normal, 1 quotePrefix text, 2 Date, 3 DateTime (seconds), 4 Header bold, 5 Header bold + quotePrefix, 6 DateTime (ms).
        xml.WriteStartElement("cellXfs", MainNs);
        xml.WriteAttributeString("count", "7");
        WriteCellXf(xml, numFmtId: "0", fontId: "0", quotePrefix: false, applyFont: false, applyNumberFormat: false);
        WriteCellXf(xml, numFmtId: "49", fontId: "0", quotePrefix: true, applyFont: false, applyNumberFormat: true);
        WriteCellXf(xml, numFmtId: "164", fontId: "0", quotePrefix: false, applyFont: false, applyNumberFormat: true);
        WriteCellXf(xml, numFmtId: "165", fontId: "0", quotePrefix: false, applyFont: false, applyNumberFormat: true);
        WriteCellXf(xml, numFmtId: "0", fontId: "1", quotePrefix: false, applyFont: true, applyNumberFormat: false);
        WriteCellXf(xml, numFmtId: "49", fontId: "1", quotePrefix: true, applyFont: true, applyNumberFormat: true);
        WriteCellXf(xml, numFmtId: "166", fontId: "0", quotePrefix: false, applyFont: false, applyNumberFormat: true);
        xml.WriteEndElement();

        xml.WriteStartElement("cellStyles", MainNs);
        xml.WriteAttributeString("count", "1");
        xml.WriteStartElement("cellStyle", MainNs);
        xml.WriteAttributeString("name", "Normal");
        xml.WriteAttributeString("xfId", "0");
        xml.WriteAttributeString("builtinId", "0");
        xml.WriteEndElement();
        xml.WriteEndElement();

        xml.WriteEndElement();
        xml.Flush();
    }

    private static void WriteEmptyVal(XmlWriter xml, string element, string val)
    {
        xml.WriteStartElement(element, MainNs);
        xml.WriteAttributeString("val", val);
        xml.WriteEndElement();
    }

    private static void WriteCellXf(XmlWriter xml, string numFmtId, string fontId, bool quotePrefix, bool applyFont, bool applyNumberFormat)
    {
        xml.WriteStartElement("xf", MainNs);
        xml.WriteAttributeString("numFmtId", numFmtId);
        xml.WriteAttributeString("fontId", fontId);
        xml.WriteAttributeString("fillId", "0");
        xml.WriteAttributeString("borderId", "0");
        xml.WriteAttributeString("xfId", "0");
        if (quotePrefix) xml.WriteAttributeString("quotePrefix", "1");
        if (applyFont) xml.WriteAttributeString("applyFont", "1");
        if (applyNumberFormat) xml.WriteAttributeString("applyNumberFormat", "1");
        xml.WriteEndElement();
    }
}
