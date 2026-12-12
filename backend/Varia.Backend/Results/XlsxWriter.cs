using System.Globalization;
using System.IO.Compression;
using System.Text;
using System.Xml;

namespace Varia.Backend.Results;

/// <summary>Zero-dependency streaming OOXML (.xlsx) workbook writer using BCL <see cref="ZipArchive"/> and
/// <see cref="XmlWriter"/>. Buffers up to <see cref="WidthSampleMaxRows"/> rows (capped at
/// <see cref="WidthSampleMaxBytes"/>) per sheet to emit valid <c>&lt;cols&gt;</c> before <c>&lt;sheetData&gt;</c>,
/// then streams remaining rows with constant memory.</summary>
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
        CloseOutput = false
    };
    private static readonly XmlWriterSettings FragmentSettings = new()
    {
        Encoding = Utf8NoBom,
        Indent = false,
        CheckCharacters = true,
        ConformanceLevel = ConformanceLevel.Fragment,
        OmitXmlDeclaration = true,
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
        Action? afterPage = null)
    {
        var names = SanitizeSheetNames(sheets.Select(s => s.RequestedName).ToArray());
        long totalRows = 0;
        long totalTruncatedCells = 0;
        long totalRowsTruncated = 0;
        int totalColumnsTruncated = 0;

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
                var stats = WriteWorksheet(
                    archive,
                    $"xl/worksheets/sheet{i + 1}.xml",
                    sheets[i],
                    headers,
                    destination,
                    totalRows,
                    token,
                    onProgress,
                    afterPage);
                totalRows += stats.RowsWritten;
                totalTruncatedCells += stats.TruncatedCells;
                totalRowsTruncated += stats.RowsTruncated;
                totalColumnsTruncated += stats.ColumnsTruncated;
            }
        }

        return new WriteStats(totalRows, totalTruncatedCells, sheets.Count, totalRowsTruncated, totalColumnsTruncated);
    }

    /// <summary>Writes a single transposed result grid to <paramref name="destination"/> as a valid OOXML workbook.</summary>
    public static WriteStats WriteTransposedWorkbook(
        Stream destination,
        TransposedSheetSource sheet,
        bool headers,
        CancellationToken token,
        Action<long, long>? onProgress = null,
        Action? afterPage = null)
    {
        var names = SanitizeSheetNames([sheet.RequestedName]);
        long truncatedCells = 0;
        int columnsTruncated = 0;
        long rowsTruncated = 0;

        using (var archive = new ZipArchive(destination, ZipArchiveMode.Create, leaveOpen: true))
        {
            WriteContentTypes(archive, 1);
            WriteRootRels(archive);
            WriteWorkbookXml(archive, names);
            WriteWorkbookRels(archive, 1);
            WriteStylesXml(archive);

            token.ThrowIfCancellationRequested();
            var rawFieldCount = sheet.RowCount;
            var totalCols = (headers ? 1 : 0) + rawFieldCount;
            if (totalCols > MaxColumns)
            {
                columnsTruncated = totalCols - MaxColumns;
                totalCols = MaxColumns;
            }
            var dataFieldCount = headers ? Math.Max(0, totalCols - 1) : totalCols;
            var writeHeader = headers && totalCols > 0;
            var maxDataRows = writeHeader ? MaxRows - 1 : MaxRows;
            var sourceCols = sheet.Columns;
            var writeRows = writeHeader || dataFieldCount > 0;
            var writeRowCount = writeRows ? Math.Min(sourceCols.Length, maxDataRows) : 0;
            if (writeRows && sourceCols.Length > maxDataRows) rowsTruncated = sourceCols.Length - maxDataRows;

            var colRefs = BuildColumnRefs(totalCols);
            var colWidths = new int[totalCols];
            if (writeHeader)
            {
                colWidths[0] = Math.Min(MaxColumnWidth, ResultTextWriter.NameField.Length);
                for (var f = 0; f < dataFieldCount; f++)
                    colWidths[f + 1] = Math.Min(MaxColumnWidth, MeasureDisplayWidth(sheet.FieldNames[f]));
            }

            var entry = archive.CreateEntry("xl/worksheets/sheet1.xml", CompressionLevel.Fastest);
            using var entryStream = entry.Open();
            using var sampleStream = new MemoryStream(64 * 1024);
            var rowBuffer = new MemoryStream(4096);
            var flushedSample = false;
            XmlWriter? sheetXml = null;

            void EnsureSheetOpen()
            {
                if (flushedSample) return;
                flushedSample = true;
                sheetXml = XmlWriter.Create(entryStream, DocumentSettings);
                WriteWorksheetHead(sheetXml, colWidths);
                if (writeHeader)
                {
                    sheetXml.WriteStartElement("row", MainNs);
                    sheetXml.WriteAttributeString("r", "1");
                    WriteInlineStringCell(sheetXml, MainNs, colRefs[0], 1, ResultTextWriter.NameField, isHeader: true, out var nameCut);
                    if (nameCut) truncatedCells++;
                    for (var f = 0; f < dataFieldCount; f++)
                    {
                        WriteInlineStringCell(sheetXml, MainNs, colRefs[f + 1], 1, sheet.FieldNames[f], isHeader: true, out var hdrCut);
                        if (hdrCut) truncatedCells++;
                    }
                    sheetXml.WriteEndElement();
                }
                sheetXml.WriteRaw("");
                sheetXml.Flush();
                if (sampleStream.Length > 0)
                {
                    sampleStream.Position = 0;
                    sampleStream.CopyTo(entryStream);
                }
                sampleStream.SetLength(0);
                sampleStream.Capacity = 0;
            }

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

                    if (!flushedSample && sampledRows < WidthSampleMaxRows)
                    {
                        rowBuffer.SetLength(0);
                        using (var rw = XmlWriter.Create(rowBuffer, FragmentSettings))
                            WriteTransposedRow(rw, null, sheet, sourceCol, colMeta, colKind, colLabel, excelRow, writeHeader, dataFieldCount, colRefs, colWidths, ref truncatedCells);
                        if (sampleStream.Length + rowBuffer.Length <= WidthSampleMaxBytes)
                        {
                            rowBuffer.Position = 0;
                            rowBuffer.CopyTo(sampleStream);
                            sampledRows++;
                        }
                        else
                        {
                            EnsureSheetOpen();
                            rowBuffer.Position = 0;
                            rowBuffer.CopyTo(entryStream);
                            rowBuffer.SetLength(0);
                            rowBuffer.Capacity = 0;
                        }
                    }
                    else
                    {
                        if (!flushedSample)
                        {
                            EnsureSheetOpen();
                            rowBuffer.SetLength(0);
                            rowBuffer.Capacity = 0;
                        }
                        WriteTransposedRow(sheetXml!, MainNs, sheet, sourceCol, colMeta, colKind, colLabel, excelRow, writeHeader, dataFieldCount, colRefs, null, ref truncatedCells);
                    }
                    afterPage?.Invoke();
                    onProgress?.Invoke(r + 1, destination.Position);
                }

                EnsureSheetOpen();
                rowBuffer.SetLength(0);
                rowBuffer.Capacity = 0;
                sheetXml!.WriteEndElement(); // sheetData
                sheetXml.WriteEndElement();  // worksheet
                sheetXml.Flush();
            }
            finally
            {
                sheetXml?.Dispose();
                rowBuffer.Dispose();
            }
        }

        return new WriteStats(sheet.RowCount, truncatedCells, 1, rowsTruncated, columnsTruncated, sheet.Capped);
    }

    private static void WriteTransposedRow(
        XmlWriter xml,
        string? ns,
        TransposedSheetSource sheet,
        int sourceCol,
        ResultColumn colMeta,
        ColumnKind colKind,
        string colLabel,
        int excelRow,
        bool headers,
        int dataFieldCount,
        string[] colRefs,
        int[]? colWidths,
        ref long truncatedCells)
    {
        WriteStartEl(xml, "row", ns);
        xml.WriteAttributeString("r", excelRow.ToString(CultureInfo.InvariantCulture));
        var colOffset = 0;
        if (headers && colRefs.Length > 0)
        {
            WriteInlineStringCell(xml, ns, colRefs[0], excelRow, colLabel, isHeader: false, out var labelCut);
            if (labelCut) truncatedCells++;
            if (colWidths is not null) colWidths[0] = Math.Max(colWidths[0], Math.Min(MaxColumnWidth, MeasureDisplayWidth(colLabel)));
            colOffset = 1;
        }
        for (var f = 0; f < dataFieldCount; f++)
        {
            var page = sheet.RowAt(f, out var rowIndex);
            if (page.IsNull(sourceCol, rowIndex)) continue;
            var targetCol = colOffset + f;
            WriteTypedCell(xml, ns, page, rowIndex, sourceCol, colMeta, colKind, colRefs[targetCol], excelRow, colWidths, targetCol, ref truncatedCells);
        }
        xml.WriteEndElement();
    }

    private static WriteStats WriteWorksheet(
        ZipArchive archive,
        string entryPath,
        SheetSource sheet,
        bool headers,
        Stream outerStream,
        long rowsBeforeSheet,
        CancellationToken token,
        Action<long, long>? onProgress,
        Action? afterPage)
    {
        var set = sheet.Set;
        var allColumns = ResultJobs.SavedColumns(set);
        var columnsTruncated = 0;
        int[] selected;
        if (allColumns.Length > MaxColumns)
        {
            columnsTruncated = allColumns.Length - MaxColumns;
            selected = allColumns[..MaxColumns];
        }
        else
        {
            selected = allColumns;
        }

        var colCount = selected.Length;
        var writeHeader = headers && colCount > 0;
        var available = sheet.View?.Rows ?? set.RowsAvailable;
        var maxDataRows = writeHeader ? MaxRows - 1 : MaxRows;
        var rowsToWrite = colCount == 0 ? 0 : Math.Min(available, maxDataRows);
        var rowsTruncated = colCount == 0 ? 0 : Math.Max(0, available - maxDataRows);

        var colRefs = BuildColumnRefs(colCount);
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
                colWidths[c] = Math.Min(MaxColumnWidth, MeasureDisplayWidth(headerText));
            }
        }

        var diffIndex = set.Kind == "diff" && selected.Any(c => set.Columns[c].Role == "old") ? set.DiffIndex : null;
        var changed = diffIndex is null ? null : new bool[set.Columns.Count(c => c.Role == "old")];

        var entry = archive.CreateEntry(entryPath, CompressionLevel.Fastest);
        using var entryStream = entry.Open();
        using var sampleStream = new MemoryStream(64 * 1024);
        using var rowBuffer = new MemoryStream(4096);
        var flushedSample = false;
        XmlWriter? sheetXml = null;
        long rowsWritten = 0;
        long truncatedCells = 0;

        void EnsureSheetOpen()
        {
            if (flushedSample) return;
            flushedSample = true;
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
                    WriteInlineStringCell(sheetXml, MainNs, colRefs[c], 1, text, isHeader: true, out var hdrCut);
                    if (hdrCut) truncatedCells++;
                }
                sheetXml.WriteEndElement();
            }
            sheetXml.WriteRaw("");
            sheetXml.Flush();
            if (sampleStream.Length > 0)
            {
                sampleStream.Position = 0;
                sampleStream.CopyTo(entryStream);
            }
            sampleStream.SetLength(0);
            sampleStream.Capacity = 0;
        }

        try
        {
            if (rowsToWrite > 0)
            {
                var scratch = new int[PageView.ScratchLength(set.Columns.Count)];
                using var room = new ReadRoom(set);
                var sampledRows = 0;
                var firstExcelRow = writeHeader ? 2L : 1L;
                foreach (var page in sheet.ReadPages(0, rowsToWrite - 1))
                {
                    token.ThrowIfCancellationRequested();
                    var from = (int)Math.Max(0, -page.FirstRow);
                    var to = (int)Math.Min(page.Rows - 1, rowsToWrite - 1 - page.FirstRow);
                    if (from > to) continue;
                    var view = PageView.Parse(room.Body(page), set.Columns.Count, scratch).With(page.Lengths);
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
                        if (!flushedSample && sampledRows < WidthSampleMaxRows)
                        {
                            rowBuffer.SetLength(0);
                            using (var rw = XmlWriter.Create(rowBuffer, FragmentSettings))
                                WriteDataRow(rw, null, view, r, excelRow, selected, colMeta, kinds, oldOf, changed, colRefs, colWidths, ref truncatedCells);
                            if (sampleStream.Length + rowBuffer.Length <= WidthSampleMaxBytes)
                            {
                                rowBuffer.Position = 0;
                                rowBuffer.CopyTo(sampleStream);
                                sampledRows++;
                            }
                            else
                            {
                                EnsureSheetOpen();
                                rowBuffer.Position = 0;
                                rowBuffer.CopyTo(entryStream);
                                rowBuffer.SetLength(0);
                                rowBuffer.Capacity = 0;
                            }
                        }
                        else
                        {
                            if (!flushedSample)
                            {
                                EnsureSheetOpen();
                                rowBuffer.SetLength(0);
                                rowBuffer.Capacity = 0;
                            }
                            WriteDataRow(sheetXml!, MainNs, view, r, excelRow, selected, colMeta, kinds, oldOf, changed, colRefs, null, ref truncatedCells);
                        }
                        rowsWritten++;
                    }
                    afterPage?.Invoke();
                    onProgress?.Invoke(rowsBeforeSheet + rowsWritten, outerStream.Position);
                }
            }

            EnsureSheetOpen();
            rowBuffer.SetLength(0);
            rowBuffer.Capacity = 0;
            sheetXml!.WriteEndElement(); // sheetData
            sheetXml.WriteEndElement();  // worksheet
            sheetXml.Flush();
        }
        finally
        {
            sheetXml?.Dispose();
        }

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

    private enum ColumnKind : byte { Text, Number, Boolean, Date, DateTime, Binary }

    private static ColumnKind ClassifyColumn(ResultColumn column)
    {
        if (column.Wire == "binary") return ColumnKind.Binary;
        return column.SortKind switch
        {
            ColumnTypes.Boolean => ColumnKind.Boolean,
            ColumnTypes.Integer or ColumnTypes.Decimal or ColumnTypes.Float => ColumnKind.Number,
            ColumnTypes.Date => ColumnKind.Date,
            ColumnTypes.DateTime => ColumnKind.DateTime,
            _ => ColumnKind.Text
        };
    }

    private static void WriteStartEl(XmlWriter xml, string localName, string? ns)
    {
        if (ns is null) xml.WriteStartElement(localName);
        else xml.WriteStartElement(localName, ns);
    }

    private static void WriteElString(XmlWriter xml, string localName, string? ns, string value)
    {
        if (ns is null) xml.WriteElementString(localName, value);
        else xml.WriteElementString(localName, ns, value);
    }

    private static void WriteDataRow(
        XmlWriter xml,
        string? ns,
        in PageView page,
        int row,
        int excelRow,
        int[] selected,
        ResultColumn[] colMeta,
        ColumnKind[] kinds,
        int[] oldOf,
        bool[]? changed,
        string[] colRefs,
        int[]? colWidths,
        ref long truncatedCells)
    {
        WriteStartEl(xml, "row", ns);
        xml.WriteAttributeString("r", excelRow.ToString(CultureInfo.InvariantCulture));
        for (var c = 0; c < selected.Length; c++)
        {
            var colIndex = selected[c];
            var pairOf = oldOf[c];
            if (pairOf >= 0 && changed is not null)
            {
                if (pairOf >= changed.Length || !changed[pairOf]) continue;
                if (page.IsNull(colIndex, row))
                {
                    WriteInlineStringCell(xml, ns, colRefs[c], excelRow, "NULL", isHeader: false, out _);
                    if (colWidths is not null) colWidths[c] = Math.Max(colWidths[c], 4);
                    continue;
                }
            }
            if (page.IsNull(colIndex, row)) continue;
            WriteTypedCell(xml, ns, page, row, colIndex, colMeta[c], kinds[c], colRefs[c], excelRow, colWidths, c, ref truncatedCells);
        }
        xml.WriteEndElement();
    }

    private static void WriteTypedCell(
        XmlWriter xml,
        string? ns,
        in PageView page,
        int row,
        int colIndex,
        ResultColumn colMeta,
        ColumnKind kind,
        string colRef,
        int excelRow,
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
                var hex = FormatBinaryHex(span, out var hexCut);
                WriteInlineStringCell(xml, ns, colRef, excelRow, hex, isHeader: false, out var strCut);
                if (hexCut || strCut) cellTruncated = true;
                if (colWidths is not null) colWidths[widthSlot] = Math.Max(colWidths[widthSlot], Math.Min(MaxColumnWidth, hex.Length));
                break;
            }
            case ColumnKind.Boolean:
            {
                var bit = ColumnTypes.BooleanNumber(span);
                if (bit.Length == 1 && bit[0] is (byte)'0' or (byte)'1')
                {
                    WriteStartEl(xml, "c", ns);
                    xml.WriteAttributeString("r", CellRef(colRef, excelRow));
                    xml.WriteAttributeString("t", "b");
                    WriteElString(xml, "v", ns, bit[0] == '1' ? "1" : "0");
                    xml.WriteEndElement();
                    if (colWidths is not null) colWidths[widthSlot] = Math.Max(colWidths[widthSlot], 5);
                }
                else
                {
                    var text = Encoding.UTF8.GetString(span);
                    WriteInlineStringCell(xml, ns, colRef, excelRow, text, isHeader: false, out var strCut);
                    if (strCut) cellTruncated = true;
                    if (colWidths is not null) colWidths[widthSlot] = Math.Max(colWidths[widthSlot], Math.Min(MaxColumnWidth, MeasureDisplayWidth(text)));
                }
                break;
            }
            case ColumnKind.Number:
            {
                if (TryWriteNumericCell(xml, ns, page, row, colIndex, colMeta, span, colRef, excelRow, out var width))
                {
                    if (colWidths is not null) colWidths[widthSlot] = Math.Max(colWidths[widthSlot], Math.Min(MaxColumnWidth, width));
                }
                else
                {
                    var text = Encoding.UTF8.GetString(span);
                    WriteInlineStringCell(xml, ns, colRef, excelRow, text, isHeader: false, out var strCut);
                    if (strCut) cellTruncated = true;
                    if (colWidths is not null) colWidths[widthSlot] = Math.Max(colWidths[widthSlot], Math.Min(MaxColumnWidth, MeasureDisplayWidth(text)));
                }
                break;
            }
            case ColumnKind.Date:
            case ColumnKind.DateTime:
            {
                var dateOnly = kind == ColumnKind.Date;
                if (TryToExcelDateSerial(span, dateOnly, out var serial, out var styleIndex))
                {
                    WriteStartEl(xml, "c", ns);
                    xml.WriteAttributeString("r", CellRef(colRef, excelRow));
                    xml.WriteAttributeString("s", styleIndex.ToString(CultureInfo.InvariantCulture));
                    var formatted = dateOnly || serial == Math.Truncate(serial)
                        ? ((long)serial).ToString(CultureInfo.InvariantCulture)
                        : serial.ToString("G17", CultureInfo.InvariantCulture);
                    WriteElString(xml, "v", ns, formatted);
                    xml.WriteEndElement();
                    if (colWidths is not null) colWidths[widthSlot] = Math.Max(colWidths[widthSlot], dateOnly ? 10 : 19);
                }
                else
                {
                    var text = Encoding.UTF8.GetString(span);
                    WriteInlineStringCell(xml, ns, colRef, excelRow, text, isHeader: false, out var strCut);
                    if (strCut) cellTruncated = true;
                    if (colWidths is not null) colWidths[widthSlot] = Math.Max(colWidths[widthSlot], Math.Min(MaxColumnWidth, MeasureDisplayWidth(text)));
                }
                break;
            }
            default:
            {
                var text = Encoding.UTF8.GetString(span);
                WriteInlineStringCell(xml, ns, colRef, excelRow, text, isHeader: false, out var strCut);
                if (strCut) cellTruncated = true;
                if (colWidths is not null) colWidths[widthSlot] = Math.Max(colWidths[widthSlot], Math.Min(MaxColumnWidth, MeasureDisplayWidth(text)));
                break;
            }
        }
        if (cellTruncated) truncatedCells++;
    }

    private static bool TryWriteNumericCell(
        XmlWriter xml,
        string? ns,
        in PageView page,
        int row,
        int colIndex,
        ResultColumn colMeta,
        ReadOnlySpan<byte> span,
        string colRef,
        int excelRow,
        out int displayWidth)
    {
        if (ColumnTypes.HoldsExact(colMeta) && page.TryExact(colIndex, row, out var exact))
        {
            if (!double.IsFinite(exact)) { displayWidth = 0; return false; }
            var formatted = colMeta.DataType.Equals("real", StringComparison.OrdinalIgnoreCase) && (float)exact == exact
                ? ((float)exact).ToString(CultureInfo.InvariantCulture)
                : exact.ToString(CultureInfo.InvariantCulture);
            WriteStartEl(xml, "c", ns);
            xml.WriteAttributeString("r", CellRef(colRef, excelRow));
            WriteElString(xml, "v", ns, formatted);
            xml.WriteEndElement();
            displayWidth = formatted.Length;
            return true;
        }
        if (ResultTextWriter.IsJsonNumber(span) && ResultTextWriter.KeepsValue(span))
        {
            var text = Encoding.UTF8.GetString(span);
            WriteStartEl(xml, "c", ns);
            xml.WriteAttributeString("r", CellRef(colRef, excelRow));
            WriteElString(xml, "v", ns, text);
            xml.WriteEndElement();
            displayWidth = text.Length;
            return true;
        }
        displayWidth = 0;
        return false;
    }

    /// <summary>Converts an ISO date (<c>yyyy-MM-dd</c>) or unzoned datetime (<c>yyyy-MM-dd[ T]HH:mm:ss(.f{1..7})?</c>)
    /// to an Excel 1900-system serial number including the Lotus 1-2-3 Feb 29, 1900 serial 60 offset. Returns false
    /// for dates before 1900-01-01, zoned timestamps, or sub-millisecond fractional seconds.</summary>
    internal static bool TryToExcelDateSerial(ReadOnlySpan<byte> utf8, bool dateOnly, out double serial, out int styleIndex)
    {
        serial = 0;
        styleIndex = dateOnly ? StyleDate : StyleDateTime;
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

    internal static bool NeedsQuotePrefix(string text)
    {
        if (text.Length == 0) return false;
        if (text[0] is '=' or '+' or '-' or '@' or '\t' or '\r' or '\n') return true;
        var i = 0;
        while (i < text.Length && (char.IsWhiteSpace(text[i]) || char.IsControl(text[i]))) i++;
        return i < text.Length && text[i] is '=' or '+' or '-' or '@';
    }

    /// <summary>Escapes illegal XML 1.0 control characters and unpaired surrogates as OOXML <c>_xHHHH_</c>, and
    /// escapes existing literal <c>_xHHHH_</c> sequences as <c>_x005F_xHHHH_</c>. Truncates safely to
    /// <see cref="MaxCellChars"/>.</summary>
    internal static string EscapeOoxmlString(string text, out bool truncated)
    {
        truncated = false;
        if (text.Length == 0) return text;
        var sb = new StringBuilder(Math.Min(text.Length + 16, MaxCellChars));
        for (var i = 0; i < text.Length; i++)
        {
            var ch = text[i];
            if (ch == '_' && IsOoxmlHexEscapeAt(text, i))
            {
                if (sb.Length + 7 > MaxCellChars) { truncated = true; break; }
                sb.Append("_x005F_");
                continue;
            }
            if (char.IsHighSurrogate(ch))
            {
                if (i + 1 < text.Length && char.IsLowSurrogate(text[i + 1]))
                {
                    if (sb.Length + 2 > MaxCellChars) { truncated = true; break; }
                    sb.Append(ch);
                    sb.Append(text[++i]);
                    continue;
                }
                if (sb.Length + 7 > MaxCellChars) { truncated = true; break; }
                AppendOoxmlEscape(sb, ch);
                continue;
            }
            if (char.IsLowSurrogate(ch) || IsIllegalXml10Char(ch))
            {
                if (sb.Length + 7 > MaxCellChars) { truncated = true; break; }
                AppendOoxmlEscape(sb, ch);
                continue;
            }
            if (sb.Length + 1 > MaxCellChars) { truncated = true; break; }
            sb.Append(ch);
        }
        return sb.ToString();
    }

    private static bool IsIllegalXml10Char(char ch) =>
        ch is <= '\u0008' or '\u000B' or '\u000C' or (>= '\u000E' and <= '\u001F') or '\uFFFE' or '\uFFFF';

    private static bool IsOoxmlHexEscapeAt(string text, int index) =>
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

    private static void AppendOoxmlEscape(StringBuilder sb, char ch)
    {
        sb.Append("_x");
        sb.Append(((int)ch).ToString("X4", CultureInfo.InvariantCulture));
        sb.Append('_');
    }

    private static void WriteInlineStringCell(XmlWriter xml, string? ns, string colRef, int excelRow, string rawText, bool isHeader, out bool truncated)
    {
        var quotePrefix = NeedsQuotePrefix(rawText);
        var escaped = EscapeOoxmlString(rawText, out truncated);
        WriteStartEl(xml, "c", ns);
        xml.WriteAttributeString("r", CellRef(colRef, excelRow));
        xml.WriteAttributeString("t", "inlineStr");
        if (isHeader)
            xml.WriteAttributeString("s", (quotePrefix ? StyleHeaderQuotePrefix : StyleHeader).ToString(CultureInfo.InvariantCulture));
        else if (quotePrefix)
            xml.WriteAttributeString("s", StyleQuotePrefix.ToString(CultureInfo.InvariantCulture));
        WriteStartEl(xml, "is", ns);
        WriteStartEl(xml, "t", ns);
        if (NeedsSpacePreserve(escaped)) xml.WriteAttributeString("xml", "space", XmlNs, "preserve");
        xml.WriteString(escaped);
        xml.WriteEndElement();
        xml.WriteEndElement();
        xml.WriteEndElement();
    }

    private static bool NeedsSpacePreserve(string text)
    {
        if (text.Length == 0) return false;
        if (char.IsWhiteSpace(text[0]) || char.IsWhiteSpace(text[^1])) return true;
        return text.AsSpan().ContainsAny('\n', '\r', '\t');
    }

    private static string FormatBinaryHex(ReadOnlySpan<byte> bytes, out bool truncated)
    {
        const int maxBytes = (MaxCellChars - 2) / 2;
        if (bytes.Length > maxBytes)
        {
            truncated = true;
            return "0x" + Convert.ToHexString(bytes[..maxBytes]);
        }
        truncated = false;
        return "0x" + Convert.ToHexString(bytes);
    }

    private static int MeasureDisplayWidth(string text)
    {
        if (text.Length == 0) return 0;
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

    private static string CellRef(string colLetters, int rowNumber) =>
        colLetters + rowNumber.ToString(CultureInfo.InvariantCulture);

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

        // Custom number formats for ISO Date (164) and DateTime (165).
        xml.WriteStartElement("numFmts", MainNs);
        xml.WriteAttributeString("count", "2");
        xml.WriteStartElement("numFmt", MainNs);
        xml.WriteAttributeString("numFmtId", "164");
        xml.WriteAttributeString("formatCode", "yyyy-mm-dd");
        xml.WriteEndElement();
        xml.WriteStartElement("numFmt", MainNs);
        xml.WriteAttributeString("numFmtId", "165");
        xml.WriteAttributeString("formatCode", "yyyy-mm-dd hh:mm:ss");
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

        // Cell Xfs: 0 Normal, 1 quotePrefix text, 2 Date, 3 DateTime, 4 Header bold, 5 Header bold + quotePrefix.
        xml.WriteStartElement("cellXfs", MainNs);
        xml.WriteAttributeString("count", "6");
        WriteCellXf(xml, numFmtId: "0", fontId: "0", quotePrefix: false, applyFont: false, applyNumberFormat: false);
        WriteCellXf(xml, numFmtId: "49", fontId: "0", quotePrefix: true, applyFont: false, applyNumberFormat: true);
        WriteCellXf(xml, numFmtId: "164", fontId: "0", quotePrefix: false, applyFont: false, applyNumberFormat: true);
        WriteCellXf(xml, numFmtId: "165", fontId: "0", quotePrefix: false, applyFont: false, applyNumberFormat: true);
        WriteCellXf(xml, numFmtId: "0", fontId: "1", quotePrefix: false, applyFont: true, applyNumberFormat: false);
        WriteCellXf(xml, numFmtId: "49", fontId: "1", quotePrefix: true, applyFont: true, applyNumberFormat: true);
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
