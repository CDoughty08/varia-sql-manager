using System.IO.Compression;
using System.Text;
using System.Xml;
using System.Xml.Linq;
using Varia.Backend.Protocol;
using Varia.Backend.Results;

namespace Varia.Backend.Tests;

internal static class XlsxWriterChecks
{
    public const string Argument = "--xlsx-writer-checks";
    private static readonly XNamespace MainNs = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
    private static readonly XNamespace RelNs = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    private static readonly XNamespace PkgRelNs = "http://schemas.openxmlformats.org/package/2006/relationships";
    private static readonly XNamespace CtNs = "http://schemas.openxmlformats.org/package/2006/content-types";

    public static async Task RunAsync(Action<bool, string> check)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-xlsx-checks-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            UnitHelperChecks(check);
            await PackageFormulaTypesAndDatesAsync(tempDir, check);
            await CrRoundTripAndDateTimePrecisionStylesAsync(tempDir, check);
            await StreamingOver1000RowsAndColOrderAsync(tempDir, check);
            await MultiSheetAndSanitizedNamesAsync(tempDir, check);
            await ViewOrderedSingleAndMultiSheetChecksAsync(tempDir, check);
            await DiffComparisonVsTsvChecksAsync(tempDir, check);
            await InjectableLimitsAndMidRowOverflowChecksAsync(tempDir, check);
            await Zip64NonSeekableStreamCheckAsync(check);
            await TransposedAndEdgeCaseChecksAsync(tempDir, check);
            await CancellationAndLeaseReleaseChecksAsync(tempDir, check);
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private static void UnitHelperChecks(Action<bool, string> check)
    {
        // Column letters: A, Z, AA, AZ, XFD (16384th column = index 16383).
        check(XlsxWriter.ColumnLetters(0) == "A"
            && XlsxWriter.ColumnLetters(25) == "Z"
            && XlsxWriter.ColumnLetters(26) == "AA"
            && XlsxWriter.ColumnLetters(51) == "AZ"
            && XlsxWriter.ColumnLetters(16383) == "XFD",
            "Excel column letters map 0..16383 accurately (A..XFD)");

        // XML 1.0 escaping + _xHHHH_ round-trip + unpaired surrogates + valid astral surrogate pair.
        var esc1 = XlsxWriter.EscapeOoxmlString("a\0b\u0008c\u000Bd\u000Ce\u001Ff", out var cut1);
        check(!cut1 && esc1 == "a_x0000_b_x0008_c_x000B_d_x000C_e_x001F_f",
            "illegal XML 1.0 control chars escape to _xHHHH_: " + esc1);

        var esc2 = XlsxWriter.EscapeOoxmlString("_x000D_ _x005F_ _x0001_x0002_ _xZZZZ_", out var cut2);
        check(!cut2 && esc2 == "_x005F_x000D_ _x005F_x005F_ _x005F_x0001_x005F_x0002_ _xZZZZ_",
            "existing literal _xHHHH_ sequences escape to _x005F_xHHHH_ without touching non-hex: " + esc2);

        var esc3 = XlsxWriter.EscapeOoxmlString("\uD800|\uDC00|😀", out var cut3);
        check(!cut3 && esc3 == "_xD800_|_xDC00_|😀",
            "unpaired surrogates escape while valid surrogate pairs stay intact: " + esc3);

        var plainClean = "Plain clean ASCII & Unicode 😀 text with _underscore_";
        var escPlain = XlsxWriter.EscapeOoxmlString(plainClean, out var cutPlain);
        check(!cutPlain && ReferenceEquals(escPlain, plainClean),
            "EscapeOoxmlString scan-first fast path returns clean strings unchanged without allocating");

        // H2: formula-injection quotePrefix covers leading whitespace, \n, and control chars before =, +, -, @.
        check(XlsxWriter.NeedsQuotePrefix("=1+1")
            && XlsxWriter.NeedsQuotePrefix(" =1+1")
            && XlsxWriter.NeedsQuotePrefix("\n=1+1")
            && XlsxWriter.NeedsQuotePrefix("\u0001=1+1")
            && XlsxWriter.NeedsQuotePrefix("  \u0002\t+2")
            && XlsxWriter.NeedsQuotePrefix("  -5")
            && XlsxWriter.NeedsQuotePrefix("\nplain")
            && !XlsxWriter.NeedsQuotePrefix("  plain")
            && !XlsxWriter.NeedsQuotePrefix("   ")
            && !XlsxWriter.NeedsQuotePrefix(""),
            "NeedsQuotePrefix blocks leading whitespace/control/newline formula-injection bypasses while allowing plain text");

        // L7: MaxCellChars (32,767) boundary truncation across surrogate pairs and literal _xHHHH_ sequences.
        var atSurrogateBoundary = new string('a', XlsxWriter.MaxCellChars - 1) + "😀";
        var escSurrogate = XlsxWriter.EscapeOoxmlString(atSurrogateBoundary, out var cutSurrogate);
        check(cutSurrogate
            && escSurrogate.Length == XlsxWriter.MaxCellChars - 1
            && !char.IsHighSurrogate(escSurrogate[^1]),
            $"MaxCellChars truncation never splits a surrogate pair (len={escSurrogate.Length})");

        var atOoxmlBoundary = new string('a', XlsxWriter.MaxCellChars - 2) + "_x000D_";
        var escOoxml = XlsxWriter.EscapeOoxmlString(atOoxmlBoundary, out var cutOoxml);
        check(cutOoxml
            && escOoxml.Length == XlsxWriter.MaxCellChars - 2
            && !escOoxml.EndsWith("_x", StringComparison.Ordinal),
            $"MaxCellChars truncation stops cleanly before _x005F_ escape (len={escOoxml.Length})");

        // Lotus 1-2-3 date serials & precision guardrails.
        check(XlsxWriter.TryToExcelDateSerial("1900-01-01"u8, dateOnly: true, out var sJan1, out var st1) && sJan1 == 1 && st1 == XlsxWriter.StyleDate
            && XlsxWriter.TryToExcelDateSerial("1900-02-28"u8, dateOnly: true, out var sFeb28, out _) && sFeb28 == 59
            && XlsxWriter.TryToExcelDateSerial("1900-03-01"u8, dateOnly: true, out var sMar1, out _) && sMar1 == 61
            && XlsxWriter.TryToExcelDateSerial("2024-01-01"u8, dateOnly: true, out var s2024, out _) && s2024 == 45292
            && XlsxWriter.TryToExcelDateSerial("2024-06-15 12:00:00"u8, dateOnly: false, out var sNoon, out var stDt) && Math.Abs(sNoon - 45458.5) < 1e-12 && stDt == XlsxWriter.StyleDateTime
            && XlsxWriter.TryToExcelDateSerial("2024-06-15 12:00:00"u8, dateOnly: false, out _, out var stDtMs, includeMilliseconds: true) && stDtMs == XlsxWriter.StyleDateTimeMs
            && XlsxWriter.TryToExcelDateSerial("2024-06-15 12:00:00.250"u8, dateOnly: false, out _, out var stFrac) && stFrac == XlsxWriter.StyleDateTimeMs
            && XlsxWriter.TryToExcelDateSerial("2024-06-15 12:00:00.2500000"u8, dateOnly: false, out _, out var stFrac7) && stFrac7 == XlsxWriter.StyleDateTimeMs,
            "dates >= 1900-01-01 compute exact Excel serials including Lotus 1-2-3 Feb 29, 1900 serial 60 offset and ms style");

        check(!XlsxWriter.TryToExcelDateSerial("1899-12-31"u8, dateOnly: true, out _, out _)
            && !XlsxWriter.TryToExcelDateSerial("1776-07-04"u8, dateOnly: true, out _, out _)
            && !XlsxWriter.TryToExcelDateSerial("2024-06-15 12:00:00 +02:00"u8, dateOnly: false, out _, out _)
            && !XlsxWriter.TryToExcelDateSerial("2024-06-15 12:00:00.1234567"u8, dateOnly: false, out _, out _)
            && !XlsxWriter.TryToExcelDateSerial("2024-06-15 12:00:00.0001000"u8, dateOnly: false, out _, out _),
            "pre-1900 dates, datetimeoffset, and sub-ms datetime2(7) fall back to ISO text");

        // Sheet name sanitizer.
        var longBase = new string('A', 35);
        var sanitized = XlsxWriter.SanitizeSheetNames([
            "[Sales:2026*?/\\]",
            "'Leading and Trailing'",
            "History",
            "history",
            "Sheet",
            "sheet",
            "SHEET",
            longBase,
            longBase,
            "   ",
            "***",
            "___"
        ]);
        check(sanitized.Length == 12
            && sanitized.All(n => n.Length is >= 1 and <= 31)
            && sanitized.All(n => n.IndexOfAny(['[', ']', ':', '*', '?', '/', '\\']) < 0)
            && sanitized.All(n => !n.StartsWith('\'') && !n.EndsWith('\''))
            && sanitized.All(n => !string.Equals(n, "History", StringComparison.OrdinalIgnoreCase))
            && sanitized.Distinct(StringComparer.OrdinalIgnoreCase).Count() == sanitized.Length
            && sanitized[0] == "_Sales_2026_____"
            && sanitized[1] == "Leading and Trailing"
            && sanitized[2] == "History (1)"
            && sanitized[3] == "history (2)"
            && sanitized[4] == "Sheet"
            && sanitized[5] == "sheet (2)"
            && sanitized[6] == "SHEET (3)"
            && sanitized[7].Length == 31
            && sanitized[8].Length == 31 && sanitized[8].EndsWith(" (2)", StringComparison.Ordinal)
            && sanitized[9] == "Result 10"
            && sanitized[10] == "Result 11"
            && sanitized[11] == "___",
            "sheet name sanitizer enforces 31-char limit, illegal chars, quotes, reserved History, fallback, literal underscores, and case-insensitive dedup: " + string.Join(" | ", sanitized));
    }

    private static ResultSetBuffer FillSet(
        ResultStore store,
        QueryBudget budget,
        int index,
        ResultColumn[] columns,
        Action<PageBuilder>[] rows,
        string? name = null)
    {
        var wires = columns.Select(c => c.Wire == "binary" ? WireKind.Binary : WireKind.Text).ToArray();
        var set = store.Open(budget, index, 1, 1, "rows", columns, wires, name: name)
            ?? throw new InvalidOperationException("Could not open result set.");
        foreach (var write in rows)
        {
            set.CountRow();
            var builder = set.BeginRow() ?? throw new InvalidOperationException("Could not begin row.");
            write(builder);
            if (!set.TryCommitRow()) throw new InvalidOperationException("Could not commit row.");
        }
        set.Complete();
        return set;
    }

    private static async Task PackageFormulaTypesAndDatesAsync(string tempDir, Action<bool, string> check)
    {
        var store = new ResultStore(1L << 28, 1L << 27);
        var budget = store.BeginQuery("xlsx-1");
        var cols = new ResultColumn[]
        {
            new("=HeaderFormula", "nvarchar", "text"),
            new("Amount", "decimal(38,0)", "text"),
            new("Score", "float", "text"),
            new("Flag", "bit", "text"),
            new("Day", "date", "text"),
            new("Stamp", "datetime2(7)", "text"),
            new("Zoned", "datetimeoffset", "text"),
            new("RawBytes", "varbinary", "binary")
        };
        var set = FillSet(store, budget, 0, cols, [
            b => {
                b.AppendText("=SUM(A1:A5)");
                b.AppendText("123456789012345"); // 15 digits -> numeric
                b.AppendText("3.14");
                b.AppendText("1");
                b.AppendText("1900-02-28");
                b.AppendText("2024-06-15 12:00:00");
                b.AppendText("2024-06-15 12:00:00 +02:00");
                b.AppendBinary([0xDE, 0xAD, 0xBE, 0xEF]);
            },
            b => {
                b.AppendText("+cmd|' /C calc'!A0");
                b.AppendText("1234567890123456"); // 16 digits -> inlineStr fallback
                b.AppendText("NaN"); // non-finite -> inlineStr fallback
                b.AppendText("0");
                b.AppendText("1900-03-01"); // serial 61 (Lotus leap bug offset)
                b.AppendText("2024-06-15 12:00:00.1234567"); // sub-ms -> ISO text fallback
                b.AppendNull();
                b.AppendNull();
            },
            b => {
                b.AppendText("@HYPERLINK\x01_x000D_");
                b.AppendText("-123456789012345678"); // negative >15 digits -> inlineStr with quotePrefix
                b.AppendText("Infinity");
                b.AppendNull();
                b.AppendText("1899-12-31"); // pre-1900 -> ISO text fallback
                b.AppendText("1900-01-01 00:00:00"); // serial 1
                b.AppendText("\t=leadingTab");
                b.AppendNull();
            },
            b => {
                b.AppendText("\rleadingCr");
                b.AppendText("-42.5");
                b.AppendText("-Infinity");
                b.AppendText("true");
                b.AppendText("2024-01-01"); // serial 45292
                b.AppendNull();
                b.AppendText("plain text");
                b.AppendNull();
            }
        ], name: "Orders");

        var jobs = new ResultJobs(store);
        var path = Path.Combine(tempDir, "types.xlsx");
        var res = await jobs.ExportAsync(new ResultsExportArgs(set.ResultId, path, "xlsx", true, "empty", Guid.NewGuid().ToString("N")), null);
        check(res.Rows == 4 && res.Bytes > 0 && res.Sheets is null && set.Leases == 0 && File.Exists(path),
            $"single-sheet xlsx export wrote 4 rows and released lease (rows={res.Rows}, bytes={res.Bytes}, leases={set.Leases})");

        using var zip = ZipFile.OpenRead(path);
        var requiredParts = new[] { "[Content_Types].xml", "_rels/.rels", "xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/styles.xml", "xl/worksheets/sheet1.xml" };
        check(requiredParts.All(p => zip.GetEntry(p) is not null), "all required OOXML ZIP parts exist");

        XDocument LoadXml(string entryName)
        {
            using var s = zip.GetEntry(entryName)!.Open();
            return XDocument.Load(s);
        }

        // Verify styles.xml structure.
        var styles = LoadXml("xl/styles.xml");
        var numFmts = styles.Root!.Element(MainNs + "numFmts")!.Elements(MainNs + "numFmt").ToList();
        var fills = styles.Root.Element(MainNs + "fills")!.Elements(MainNs + "fill").ToList();
        var cellXfs = styles.Root.Element(MainNs + "cellXfs")!.Elements(MainNs + "xf").ToList();
        check(numFmts.Count == 3
            && numFmts[0].Attribute("numFmtId")?.Value == "164" && numFmts[0].Attribute("formatCode")?.Value == "yyyy-mm-dd"
            && numFmts[1].Attribute("numFmtId")?.Value == "165" && numFmts[1].Attribute("formatCode")?.Value == "yyyy-mm-dd hh:mm:ss"
            && numFmts[2].Attribute("numFmtId")?.Value == "166" && numFmts[2].Attribute("formatCode")?.Value == "yyyy-mm-dd hh:mm:ss.000"
            && fills.Count == 2
            && fills[0].Element(MainNs + "patternFill")?.Attribute("patternType")?.Value == "none"
            && fills[1].Element(MainNs + "patternFill")?.Attribute("patternType")?.Value == "gray125"
            && cellXfs.Count == 7
            && cellXfs[1].Attribute("quotePrefix")?.Value == "1"
            && cellXfs[2].Attribute("numFmtId")?.Value == "164"
            && cellXfs[3].Attribute("numFmtId")?.Value == "165"
            && cellXfs[5].Attribute("quotePrefix")?.Value == "1"
            && cellXfs[6].Attribute("numFmtId")?.Value == "166",
            "xl/styles.xml includes mandatory none+gray125 fills, numFmts 164/165/166, and quotePrefix/date/datetime/datetime-ms/header cellXfs");

        // Verify workbook.xml sheet name uses #Name ("Orders").
        var workbook = LoadXml("xl/workbook.xml");
        var sheetEl = workbook.Root!.Element(MainNs + "sheets")!.Element(MainNs + "sheet")!;
        check(sheetEl.Attribute("name")?.Value == "Orders" && sheetEl.Attribute(RelNs + "id")?.Value == "rId1",
            "xl/workbook.xml carries the result's #Name as worksheet name");

        // Verify sheet1.xml content: no <f> elements, <cols> before <sheetData>, exact cell types and styles.
        var sheetDoc = LoadXml("xl/worksheets/sheet1.xml");
        var rootChildren = sheetDoc.Root!.Elements().Select(e => e.Name.LocalName).ToList();
        check(rootChildren.IndexOf("cols") >= 0 && rootChildren.IndexOf("cols") < rootChildren.IndexOf("sheetData"),
            "<cols> appears strictly before <sheetData> in xl/worksheets/sheet1.xml");
        check(!sheetDoc.Descendants(MainNs + "f").Any(), "no <f> formula elements are ever emitted");

        var cells = sheetDoc.Descendants(MainNs + "c").ToDictionary(c => c.Attribute("r")!.Value, c => c);
        // Header A1 starts with '=' -> style 5 (bold + quotePrefix), B1 -> style 4 (bold).
        check(cells["A1"].Attribute("t")?.Value == "inlineStr" && cells["A1"].Attribute("s")?.Value == "5"
            && cells["B1"].Attribute("s")?.Value == "4",
            "formula-like header gets bold+quotePrefix style 5, normal header gets bold style 4");

        // Formula injection cells get t="inlineStr" and s="1".
        check(cells["A2"].Attribute("t")?.Value == "inlineStr" && cells["A2"].Attribute("s")?.Value == "1" && cells["A2"].Value == "=SUM(A1:A5)"
            && cells["A3"].Attribute("t")?.Value == "inlineStr" && cells["A3"].Attribute("s")?.Value == "1"
            && cells["A4"].Attribute("t")?.Value == "inlineStr" && cells["A4"].Attribute("s")?.Value == "1" && cells["A4"].Value == "@HYPERLINK_x0001__x005F_x000D_"
            && cells["A5"].Attribute("t")?.Value == "inlineStr" && cells["A5"].Attribute("s")?.Value == "1"
            && cells["G4"].Attribute("t")?.Value == "inlineStr" && cells["G4"].Attribute("s")?.Value == "1"
            && cells["G5"].Attribute("t")?.Value == "inlineStr" && cells["G5"].Attribute("s") is null,
            "formula injection prefixes (=,+,-,@,\\t,\\r) receive style 1 (quotePrefix) and XML 1.0 + _xHHHH_ escaping");

        // Numeric precision and non-finite fallback.
        check(cells["B2"].Attribute("t") is null && cells["B2"].Element(MainNs + "v")?.Value == "123456789012345"
            && cells["B3"].Attribute("t")?.Value == "inlineStr" && cells["B3"].Value == "1234567890123456"
            && cells["B4"].Attribute("t")?.Value == "inlineStr" && cells["B4"].Attribute("s")?.Value == "1" && cells["B4"].Value == "-123456789012345678"
            && cells["B5"].Attribute("t") is null && cells["B5"].Element(MainNs + "v")?.Value == "-42.5"
            && cells["C2"].Attribute("t") is null && cells["C2"].Element(MainNs + "v")?.Value == "3.14"
            && cells["C3"].Attribute("t")?.Value == "inlineStr" && cells["C3"].Value == "NaN"
            && cells["C4"].Attribute("t")?.Value == "inlineStr" && cells["C4"].Value == "Infinity"
            && cells["C5"].Attribute("t")?.Value == "inlineStr" && cells["C5"].Attribute("s")?.Value == "1" && cells["C5"].Value == "-Infinity",
            "<=15-digit numbers stay numeric while >15-digit and non-finite numbers fall back cleanly to inlineStr");

        // Booleans, binary, NULL omission.
        check(cells["D2"].Attribute("t")?.Value == "b" && cells["D2"].Element(MainNs + "v")?.Value == "1"
            && cells["D3"].Attribute("t")?.Value == "b" && cells["D3"].Element(MainNs + "v")?.Value == "0"
            && !cells.ContainsKey("D4")
            && cells["D5"].Attribute("t")?.Value == "b" && cells["D5"].Element(MainNs + "v")?.Value == "1"
            && cells["H2"].Attribute("t")?.Value == "inlineStr" && cells["H2"].Value == "0xDEADBEEF"
            && !cells.ContainsKey("G3") && !cells.ContainsKey("H3"),
            "booleans emit t=\"b\" (0/1), binary emits 0x hex inlineStr, and NULL cells are omitted");

        // Dates & datetimes (Stamp is datetime2(7) -> millisecond style 6).
        check(cells["E2"].Attribute("s")?.Value == "2" && cells["E2"].Element(MainNs + "v")?.Value == "59"
            && cells["E3"].Attribute("s")?.Value == "2" && cells["E3"].Element(MainNs + "v")?.Value == "61"
            && cells["E4"].Attribute("t")?.Value == "inlineStr" && cells["E4"].Value == "1899-12-31"
            && cells["E5"].Attribute("s")?.Value == "2" && cells["E5"].Element(MainNs + "v")?.Value == "45292"
            && cells["F2"].Attribute("s")?.Value == "6" && cells["F2"].Element(MainNs + "v")?.Value == "45458.5"
            && cells["F3"].Attribute("t")?.Value == "inlineStr" && cells["F3"].Value == "2024-06-15 12:00:00.1234567"
            && cells["F4"].Attribute("s")?.Value == "6" && cells["F4"].Element(MainNs + "v")?.Value == "1"
            && cells["G2"].Attribute("t")?.Value == "inlineStr" && cells["G2"].Value == "2024-06-15 12:00:00 +02:00",
            "date serials (1, 59, 61, 45292, 45458.5) and ISO text fallbacks (pre-1900, datetimeoffset, sub-ms datetime2) match Excel rules");

        // Verify content types and rels parse cleanly.
        var ct = LoadXml("[Content_Types].xml");
        var rootRels = LoadXml("_rels/.rels");
        var wbRels = LoadXml("xl/_rels/workbook.xml.rels");
        check(ct.Root!.Elements(CtNs + "Override").Count() == 3
            && rootRels.Root!.Elements(PkgRelNs + "Relationship").Count() == 1
            && wbRels.Root!.Elements(PkgRelNs + "Relationship").Count() == 2,
            "package content types and relationships match single-sheet workbook");
    }

    private static async Task StreamingOver1000RowsAndColOrderAsync(string tempDir, Action<bool, string> check)
    {
        var store = new ResultStore(1L << 28, 1L << 27) { SealBytes = 8 * 1024 };
        var budget = store.BeginQuery("xlsx-stream");
        var cols = new ResultColumn[] { new("Id", "int", "text"), new("Note", "nvarchar", "text") };
        var rows = new Action<PageBuilder>[1250];
        for (var i = 0; i < rows.Length; i++)
        {
            var idx = i;
            rows[i] = b =>
            {
                b.AppendText(idx.ToString());
                b.AppendText(idx == 50 ? new string('X', 30) : "row-" + idx);
            };
        }
        var set = FillSet(store, budget, 0, cols, rows);
        var path = Path.Combine(tempDir, "stream.xlsx");
        var jobs = new ResultJobs(store);
        var res = await jobs.ExportAsync(new ResultsExportArgs(set.ResultId, path, "xlsx", true, "empty", Guid.NewGuid().ToString("N")), null);

        using var zip = ZipFile.OpenRead(path);
        using var s = zip.GetEntry("xl/worksheets/sheet1.xml")!.Open();
        var doc = XDocument.Load(s);
        var children = doc.Root!.Elements().Select(e => e.Name.LocalName).ToList();
        var colEls = doc.Root.Element(MainNs + "cols")!.Elements(MainNs + "col").ToList();
        var rowEls = doc.Root.Element(MainNs + "sheetData")!.Elements(MainNs + "row").ToList();
        var col2Width = int.Parse(colEls[1].Attribute("width")!.Value);

        check(res.Rows == 1250
            && children.IndexOf("cols") < children.IndexOf("sheetData")
            && col2Width == 32 // 30-char sampled value + 2 padding
            && rowEls.Count == 1251 // 1 header + 1250 data rows
            && rowEls[0].Attribute("r")?.Value == "1"
            && rowEls[^1].Attribute("r")?.Value == "1251"
            && rowEls[^1].Elements(MainNs + "c").First().Element(MainNs + "v")?.Value == "1249",
            $"1,250-row streaming export preserves <cols> before <sheetData>, sampled width ({col2Width}), and all 1,251 XML rows");
    }

    private static async Task MultiSheetAndSanitizedNamesAsync(string tempDir, Action<bool, string> check)
    {
        var store = new ResultStore(1L << 28, 1L << 27);
        var budget = store.BeginQuery("xlsx-multi");
        var cols = new ResultColumn[] { new("Val", "int", "text") };
        var s1 = FillSet(store, budget, 0, cols, [b => b.AppendText("10")], name: "First");
        var s2 = FillSet(store, budget, 1, cols, [b => b.AppendText("20"), b => b.AppendText("21")], name: "Second");
        var s3 = FillSet(store, budget, 2, cols, [b => b.AppendText("30")], name: "Third");

        // Request in non-ascending resultId order [s3, s1, s2] to verify canonical ascending leasing + caller sheet order!
        var path = Path.Combine(tempDir, "multi.xlsx");
        var jobs = new ResultJobs(store);
        var res = await jobs.ExportAsync(new ResultsExportArgs(
            s3.ResultId,
            path,
            "xlsx",
            true,
            "empty",
            Guid.NewGuid().ToString("N"),
            ResultIds: [s3.ResultId, s1.ResultId, s2.ResultId],
            SheetNames: ["History", "Sales:Q1", "sales:q1"]), null);

        using var zip = ZipFile.OpenRead(path);
        XDocument LoadXml(string name) { using var st = zip.GetEntry(name)!.Open(); return XDocument.Load(st); }
        var wb = LoadXml("xl/workbook.xml");
        var sheetNames = wb.Root!.Element(MainNs + "sheets")!.Elements(MainNs + "sheet").Select(e => e.Attribute("name")!.Value).ToArray();
        var sh1Val = LoadXml("xl/worksheets/sheet1.xml").Descendants(MainNs + "v").First().Value;
        var sh2Val = LoadXml("xl/worksheets/sheet2.xml").Descendants(MainNs + "v").First().Value;
        var sh3Vals = LoadXml("xl/worksheets/sheet3.xml").Descendants(MainNs + "v").Select(v => v.Value).ToArray();

        check(res.Rows == 4 && res.Sheets == 3 && s1.Leases == 0 && s2.Leases == 0 && s3.Leases == 0
            && sheetNames.SequenceEqual(["History (1)", "Sales_Q1", "sales_q1 (2)"])
            && sh1Val == "30" && sh2Val == "10" && sh3Vals.SequenceEqual(["20", "21"]),
            "multi-sheet export leases canonically, preserves caller sheet order, and sanitizes/deduplicates sheet names: " + string.Join(", ", sheetNames));
    }

    private static async Task TransposedAndEdgeCaseChecksAsync(string tempDir, Action<bool, string> check)
    {
        var store = new ResultStore(1L << 29, 1L << 28);
        var jobs = new ResultJobs(store);

        // 1. H2 XML verification for whitespace / newline / control-char formula-injection bypasses.
        {
            var budget = store.BeginQuery("xlsx-h2");
            var cols = new ResultColumn[] { new("Val", "nvarchar", "text") };
            var set = FillSet(store, budget, 0, cols, [
                b => b.AppendText(" =1+1"),
                b => b.AppendText("\n=1+1"),
                b => b.AppendText("\u0001=1+1"),
                b => b.AppendText("  plain")
            ]);
            var path = Path.Combine(tempDir, "h2.xlsx");
            await jobs.ExportAsync(new ResultsExportArgs(set.ResultId, path, "xlsx", true, "empty", Guid.NewGuid().ToString("N")), null);
            using var zip = ZipFile.OpenRead(path);
            using var s = zip.GetEntry("xl/worksheets/sheet1.xml")!.Open();
            var doc = XDocument.Load(s);
            var cells = doc.Descendants(MainNs + "c").ToDictionary(c => c.Attribute("r")!.Value, c => c);
            check(cells["A2"].Attribute("s")?.Value == "1"
                && cells["A3"].Attribute("s")?.Value == "1"
                && cells["A4"].Attribute("s")?.Value == "1" && cells["A4"].Value == "_x0001_=1+1"
                && cells["A5"].Attribute("s") is null,
                "H2: leading space, newline, and control-char formula prefixes emit s=\"1\" (quotePrefix) while leading-space plain text does not");
        }

        // 2. M3: Transposed .xlsx preserves types (numeric, bool, date, datetime, formula quotePrefix), supports HeaderColumn,
        // skips empty rows on 0-row headerless sets, and reports Capped past MaxTransposedRows.
        {
            var budget = store.BeginQuery("xlsx-transposed");
            var cols = new ResultColumn[]
            {
                new("Label", "nvarchar", "text"),
                new("Qty", "int", "text"),
                new("Active", "bit", "text"),
                new("Day", "date", "text"),
                new("Note", "nvarchar", "text")
            };
            var set = FillSet(store, budget, 0, cols, [
                b => { b.AppendText("Alpha"); b.AppendText("42"); b.AppendText("1"); b.AppendText("2024-01-01"); b.AppendText(" =SUM(A1)"); },
                b => { b.AppendText("Beta"); b.AppendText("99"); b.AppendText("0"); b.AppendText("1900-03-01"); b.AppendNull(); }
            ]);
            var path = Path.Combine(tempDir, "transposed.xlsx");
            var res = await jobs.ExportAsync(new ResultsExportArgs(set.ResultId, path, "xlsx", true, "empty", Guid.NewGuid().ToString("N"), Transposed: true, HeaderColumn: 0), null);
            using var zip = ZipFile.OpenRead(path);
            using var s = zip.GetEntry("xl/worksheets/sheet1.xml")!.Open();
            var doc = XDocument.Load(s);
            var cells = doc.Descendants(MainNs + "c").ToDictionary(c => c.Attribute("r")!.Value, c => c);
            // Row 1: Column | Alpha | Beta
            // Row 2: Label  | Alpha | Beta
            // Row 3: Qty    | 42    | 99   (numeric!)
            // Row 4: Active | 1     | 0    (t="b"!)
            // Row 5: Day    | 45292 | 61   (s="2"!)
            // Row 6: Note   | " =SUM(A1)" (s="1"!) | (NULL omitted)
            check(res.Rows == 2 && res.Capped == 0
                && cells["A1"].Value == "Column" && cells["B1"].Value == "Alpha" && cells["C1"].Value == "Beta"
                && cells["B3"].Attribute("t") is null && cells["B3"].Element(MainNs + "v")?.Value == "42"
                && cells["C3"].Attribute("t") is null && cells["C3"].Element(MainNs + "v")?.Value == "99"
                && cells["B4"].Attribute("t")?.Value == "b" && cells["B4"].Element(MainNs + "v")?.Value == "1"
                && cells["C4"].Attribute("t")?.Value == "b" && cells["C4"].Element(MainNs + "v")?.Value == "0"
                && cells["B5"].Attribute("s")?.Value == "2" && cells["B5"].Element(MainNs + "v")?.Value == "45292"
                && cells["C5"].Attribute("s")?.Value == "2" && cells["C5"].Element(MainNs + "v")?.Value == "61"
                && cells["B6"].Attribute("t")?.Value == "inlineStr" && cells["B6"].Attribute("s")?.Value == "1"
                && !cells.ContainsKey("C6"),
                "M3: transposed .xlsx preserves numeric, boolean, date serial, quotePrefix, NULL omission, and HeaderColumn headers");

            // 0-row headerless transposed set emits zero <row> elements.
            var emptySet = FillSet(store, budget, 1, cols, []);
            var emptyPath = Path.Combine(tempDir, "transposed-empty-nohdr.xlsx");
            var emptyRes = await jobs.ExportAsync(new ResultsExportArgs(emptySet.ResultId, emptyPath, "xlsx", false, "empty", Guid.NewGuid().ToString("N"), Transposed: true), null);
            using (var eZip = ZipFile.OpenRead(emptyPath))
            using (var es = eZip.GetEntry("xl/worksheets/sheet1.xml")!.Open())
            {
                var eDoc = XDocument.Load(es);
                var rowCount = eDoc.Root!.Element(MainNs + "sheetData")!.Elements(MainNs + "row").Count();
                check(emptyRes.Rows == 0 && rowCount == 0, $"M3: 0-row headerless transposed .xlsx emits 0 <row> elements (got {rowCount})");
            }

            // Capped past MaxTransposedRows (4,095).
            var manyCols = new ResultColumn[] { new("Id", "int", "text") };
            var manyRows = Enumerable.Range(0, ResultTextWriter.MaxTransposedRows + 5)
                .Select<int, Action<PageBuilder>>(i => b => b.AppendText(i.ToString())).ToArray();
            var manySet = FillSet(store, budget, 2, manyCols, manyRows);
            var cappedPath = Path.Combine(tempDir, "transposed-capped.xlsx");
            var cappedRes = await jobs.ExportAsync(new ResultsExportArgs(manySet.ResultId, cappedPath, "xlsx", true, "empty", Guid.NewGuid().ToString("N"), Transposed: true), null);
            check(cappedRes.Rows == ResultTextWriter.MaxTransposedRows && cappedRes.Capped == 5,
                $"M3: transposed .xlsx caps at {ResultTextWriter.MaxTransposedRows} rows and reports Capped=5 (rows={cappedRes.Rows}, capped={cappedRes.Capped})");
        }

        // 3. M4: truncatedCells is counted at most once per cell when backend-truncated AND over Excel's cell size limit.
        {
            var budget = store.BeginQuery("xlsx-m4");
            var cols = new ResultColumn[] { new("BigText", "nvarchar", "text"), new("BigBin", "varbinary", "binary") };
            var overText = new string('T', XlsxWriter.MaxCellChars + 100);
            var overBin = new byte[(XlsxWriter.MaxCellChars / 2) + 100];
            var set = FillSet(store, budget, 0, cols, [
                b => { b.AppendText(overText, truncated: true); b.AppendBinary(overBin, truncated: true); }
            ]);
            var path = Path.Combine(tempDir, "m4-trunc.xlsx");
            var res = await jobs.ExportAsync(new ResultsExportArgs(set.ResultId, path, "xlsx", true, "empty", Guid.NewGuid().ToString("N")), null);
            check(res.TruncatedCells == 2, $"M4: backend-truncated + Excel-cut cells are counted once per cell, not double-counted (got {res.TruncatedCells})");
        }

        // 4. L7: 0-row tabular sheets (with and without headers) and 8 MiB WidthSampleMaxBytes mid-sample flush path.
        {
            var budget = store.BeginQuery("xlsx-l7");
            var cols = new ResultColumn[] { new("Id", "int", "text"), new("Payload", "nvarchar", "text") };
            var empty = FillSet(store, budget, 0, cols, []);
            var emptyHdrPath = Path.Combine(tempDir, "empty-hdr.xlsx");
            var emptyNoHdrPath = Path.Combine(tempDir, "empty-nohdr.xlsx");
            await jobs.ExportAsync(new ResultsExportArgs(empty.ResultId, emptyHdrPath, "xlsx", true, "empty", Guid.NewGuid().ToString("N")), null);
            await jobs.ExportAsync(new ResultsExportArgs(empty.ResultId, emptyNoHdrPath, "xlsx", false, "empty", Guid.NewGuid().ToString("N")), null);
            using (var z1 = ZipFile.OpenRead(emptyHdrPath))
            using (var s1 = z1.GetEntry("xl/worksheets/sheet1.xml")!.Open())
            using (var z2 = ZipFile.OpenRead(emptyNoHdrPath))
            using (var s2 = z2.GetEntry("xl/worksheets/sheet1.xml")!.Open())
            {
                var d1 = XDocument.Load(s1);
                var d2 = XDocument.Load(s2);
                var r1 = d1.Root!.Element(MainNs + "sheetData")!.Elements(MainNs + "row").Count();
                var r2 = d2.Root!.Element(MainNs + "sheetData")!.Elements(MainNs + "row").Count();
                check(r1 == 1 && r2 == 0
                    && d1.Root.Elements().Select(e => e.Name.LocalName).SequenceEqual(["cols", "sheetData"])
                    && d2.Root.Elements().Select(e => e.Name.LocalName).SequenceEqual(["cols", "sheetData"]),
                    $"L7: 0-row sheets emit valid <cols>+<sheetData> with 1 header row (headers=true) and 0 rows (headers=false) (got {r1}, {r2})");
            }

            // 8 MiB mid-sample flush path: 300 rows (< 1,000 WidthSampleMaxRows) * ~30 KiB cell (~9 MiB XML > 8 MiB WidthSampleMaxBytes).
            var payload = new string('P', 30_000);
            var wideRows = Enumerable.Range(0, 300).Select<int, Action<PageBuilder>>(i => b =>
            {
                b.AppendText(i.ToString());
                b.AppendText(payload);
            }).ToArray();
            var wideSet = FillSet(store, budget, 1, cols, wideRows);
            var widePath = Path.Combine(tempDir, "sample-overflow-8mib.xlsx");
            var wideRes = await jobs.ExportAsync(new ResultsExportArgs(wideSet.ResultId, widePath, "xlsx", true, "empty", Guid.NewGuid().ToString("N")), null);
            using var wz = ZipFile.OpenRead(widePath);
            using var ws = wz.GetEntry("xl/worksheets/sheet1.xml")!.Open();
            var wDoc = XDocument.Load(ws);
            var wRows = wDoc.Root!.Element(MainNs + "sheetData")!.Elements(MainNs + "row").ToList();
            var wChildren = wDoc.Root.Elements().Select(e => e.Name.LocalName).ToList();
            check(wideRes.Rows == 300
                && wChildren.IndexOf("cols") < wChildren.IndexOf("sheetData")
                && wRows.Count == 301
                && wRows[^1].Attribute("r")?.Value == "301"
                && wRows[^1].Elements(MainNs + "c").First().Element(MainNs + "v")?.Value == "299"
                && wRows[^1].Elements(MainNs + "c").Last().Value.Length == 30_000,
                $"L7: 8 MiB WidthSampleMaxBytes mid-sample overflow flushes cleanly and streams all 301 XML rows (rows={wRows.Count})");
        }
    }

    private static async Task CancellationAndLeaseReleaseChecksAsync(string tempDir, Action<bool, string> check)
    {
        var store = new ResultStore(1L << 28, 1L << 27) { SealBytes = 2048 };
        var budget = store.BeginQuery("xlsx-cancel");
        var cols = new ResultColumn[] { new("Id", "int", "text"), new("Text", "nvarchar", "text") };
        var rows = Enumerable.Range(0, 600).Select<int, Action<PageBuilder>>(i => b =>
        {
            b.AppendText(i.ToString());
            b.AppendText("payload-" + i.ToString().PadLeft(20, '0'));
        }).ToArray();
        var set1 = FillSet(store, budget, 0, cols, rows);
        var set2 = FillSet(store, budget, 1, cols, [b => { b.AppendText("1"); b.AppendText("a"); }]);
        var released = FillSet(store, budget, 2, cols, [b => { b.AppendText("2"); b.AppendText("b"); }]);
        store.Release(released.ResultId);

        // 1. Mid-export cancellation leaves no orphaned .tmp file and releases leases.
        var cancelPath = Path.Combine(tempDir, "cancelled.xlsx");
        using var cancelContext = new RequestContext(1, "results.export", RequestLane.Results, 0);
        var cancelJobs = new ResultJobs(store) { AfterPage = () => cancelContext.Cancel(CancelReason.User) };
        var cancelled = false;
        try
        {
            await cancelJobs.ExportAsync(new ResultsExportArgs(set1.ResultId, cancelPath, "xlsx", true, "empty", Guid.NewGuid().ToString("N")), cancelContext);
        }
        catch (OperationCanceledException)
        {
            cancelled = true;
        }
        var leftovers = Directory.GetFiles(tempDir, "*.tmp");
        check(cancelled && !File.Exists(cancelPath) && leftovers.Length == 0 && set1.Leases == 0,
            $"cancellation cleans up temporary file and releases lease (cancelled={cancelled}, leftovers={leftovers.Length}, leases={set1.Leases})");

        // 2. Partial failure (missing later ID, released later ID, windowed RemoteResult) releases all earlier acquired leases cleanly.
        var remoteSet = FillSet(store, budget, 3, cols, [b => { b.AppendText("3"); b.AppendText("r"); }]);
        using var connLane = new SemaphoreSlim(2);
        var remote = RemoteResult.Create(store, remoteSet.ResultId, remoteSet.Wires, 10, false, 64, 1L << 20, connLane,
            (_, _, _, _) => Task.CompletedTask);
        var demoted = store.Demote(remoteSet, remote, 10);

        var jobs = new ResultJobs(store);
        async Task<string?> ExpectError(ResultsExportArgs args)
        {
            try { await jobs.ExportAsync(args, null); return null; }
            catch (RequestException ex) { return ex.Code; }
        }
        var errMissing = await ExpectError(new ResultsExportArgs(set1.ResultId, Path.Combine(tempDir, "e1.xlsx"), "xlsx", true, "empty", Guid.NewGuid().ToString("N"), ResultIds: [set1.ResultId, 999_999u]));
        var errReleased = await ExpectError(new ResultsExportArgs(set1.ResultId, Path.Combine(tempDir, "e2.xlsx"), "xlsx", true, "empty", Guid.NewGuid().ToString("N"), ResultIds: [set1.ResultId, released.ResultId]));
        var errRemote = await ExpectError(new ResultsExportArgs(set1.ResultId, Path.Combine(tempDir, "eRemote.xlsx"), "xlsx", true, "empty", Guid.NewGuid().ToString("N"), ResultIds: [set1.ResultId, remoteSet.ResultId]));
        var errSingleRemote = await ExpectError(new ResultsExportArgs(remoteSet.ResultId, Path.Combine(tempDir, "eRemote1.xlsx"), "xlsx", true, "empty", Guid.NewGuid().ToString("N")));
        var errDup = await ExpectError(new ResultsExportArgs(set1.ResultId, Path.Combine(tempDir, "e3.xlsx"), "xlsx", true, "empty", Guid.NewGuid().ToString("N"), ResultIds: [set1.ResultId, set1.ResultId]));
        var errCsvMulti = await ExpectError(new ResultsExportArgs(set1.ResultId, Path.Combine(tempDir, "e4.csv"), "csv", true, "empty", Guid.NewGuid().ToString("N"), ResultIds: [set1.ResultId, set2.ResultId]));
        var errNameCount = await ExpectError(new ResultsExportArgs(set1.ResultId, Path.Combine(tempDir, "e5.xlsx"), "xlsx", true, "empty", Guid.NewGuid().ToString("N"), ResultIds: [set1.ResultId, set2.ResultId], SheetNames: ["OnlyOne"]));
        var errNameNul = await ExpectError(new ResultsExportArgs(set1.ResultId, Path.Combine(tempDir, "e6.xlsx"), "xlsx", true, "empty", Guid.NewGuid().ToString("N"), SheetNames: ["bad\0name"]));
        var errTooMany = await ExpectError(new ResultsExportArgs(set1.ResultId, Path.Combine(tempDir, "e7.xlsx"), "xlsx", true, "empty", Guid.NewGuid().ToString("N"), ResultIds: [set1.ResultId, .. Enumerable.Range(100, 64).Select(x => (uint)x)]));
        var errFirstMismatch = await ExpectError(new ResultsExportArgs(set1.ResultId, Path.Combine(tempDir, "e8.xlsx"), "xlsx", true, "empty", Guid.NewGuid().ToString("N"), ResultIds: [set2.ResultId, set1.ResultId]));
        var errMultiScalarView = await ExpectError(new ResultsExportArgs(set1.ResultId, Path.Combine(tempDir, "e9.xlsx"), "xlsx", true, "empty", Guid.NewGuid().ToString("N"), ViewId: 1u, ResultIds: [set1.ResultId, set2.ResultId]));
        var errMultiScalarTransposed = await ExpectError(new ResultsExportArgs(set1.ResultId, Path.Combine(tempDir, "e10.xlsx"), "xlsx", true, "empty", Guid.NewGuid().ToString("N"), Transposed: true, ResultIds: [set1.ResultId, set2.ResultId]));
        var errMultiScalarHeaderCol = await ExpectError(new ResultsExportArgs(set1.ResultId, Path.Combine(tempDir, "e11.xlsx"), "xlsx", true, "empty", Guid.NewGuid().ToString("N"), Transposed: true, HeaderColumn: 0, ResultIds: [set1.ResultId, set2.ResultId]));
        var errViewIdsMismatch = await ExpectError(new ResultsExportArgs(set1.ResultId, Path.Combine(tempDir, "e12.xlsx"), "xlsx", true, "empty", Guid.NewGuid().ToString("N"), ResultIds: [set1.ResultId, set2.ResultId], ViewIds: [null]));
        var errViewIdsZero = await ExpectError(new ResultsExportArgs(set1.ResultId, Path.Combine(tempDir, "e13.xlsx"), "xlsx", true, "empty", Guid.NewGuid().ToString("N"), ResultIds: [set1.ResultId, set2.ResultId], ViewIds: [0u, null]));
        var errViewIdAndViewIds = await ExpectError(new ResultsExportArgs(set1.ResultId, Path.Combine(tempDir, "e14.xlsx"), "xlsx", true, "empty", Guid.NewGuid().ToString("N"), ViewId: 1u, ResultIds: [set1.ResultId], ViewIds: [1u]));
        var errCsvViewIds = await ExpectError(new ResultsExportArgs(set1.ResultId, Path.Combine(tempDir, "e15.csv"), "csv", true, "empty", Guid.NewGuid().ToString("N"), ViewIds: [null]));
        var errSheetTransposedMismatch = await ExpectError(new ResultsExportArgs(set1.ResultId, Path.Combine(tempDir, "e16.xlsx"), "xlsx", true, "empty", Guid.NewGuid().ToString("N"), ResultIds: [set1.ResultId, set2.ResultId], SheetTransposed: [true]));
        var errSheetHeaderWithoutTransposed = await ExpectError(new ResultsExportArgs(set1.ResultId, Path.Combine(tempDir, "e17.xlsx"), "xlsx", true, "empty", Guid.NewGuid().ToString("N"), ResultIds: [set1.ResultId, set2.ResultId], SheetHeaderColumns: [0, null]));
        var errSheetHeaderOnNonTransposed = await ExpectError(new ResultsExportArgs(set1.ResultId, Path.Combine(tempDir, "e18.xlsx"), "xlsx", true, "empty", Guid.NewGuid().ToString("N"), ResultIds: [set1.ResultId, set2.ResultId], SheetTransposed: [false, true], SheetHeaderColumns: [0, null]));
        var errSheet2MissingView = await ExpectError(new ResultsExportArgs(set1.ResultId, Path.Combine(tempDir, "e19.xlsx"), "xlsx", true, "empty", Guid.NewGuid().ToString("N"), ResultIds: [set1.ResultId, set2.ResultId], ViewIds: [null, 999_999u]));
        var errSheet2BadHeaderCol = await ExpectError(new ResultsExportArgs(set1.ResultId, Path.Combine(tempDir, "e20.xlsx"), "xlsx", true, "empty", Guid.NewGuid().ToString("N"), ResultIds: [set1.ResultId, set2.ResultId], SheetTransposed: [false, true], SheetHeaderColumns: [null, 99]));

        check(demoted
            && errMissing == "RESULT_NOT_FOUND"
            && errReleased == "RESULT_RELEASED"
            && errRemote == "REMOTE_RESULT"
            && errSingleRemote == "REMOTE_RESULT"
            && errDup == "INVALID_PARAMS"
            && errCsvMulti == "INVALID_PARAMS"
            && errNameCount == "INVALID_PARAMS"
            && errNameNul == "INVALID_PARAMS"
            && errTooMany == "INVALID_PARAMS"
            && errFirstMismatch == "INVALID_PARAMS"
            && errMultiScalarView == "INVALID_PARAMS"
            && errMultiScalarTransposed == "INVALID_PARAMS"
            && errMultiScalarHeaderCol == "INVALID_PARAMS"
            && errViewIdsMismatch == "INVALID_PARAMS"
            && errViewIdsZero == "INVALID_PARAMS"
            && errViewIdAndViewIds == "INVALID_PARAMS"
            && errCsvViewIds == "INVALID_PARAMS"
            && errSheetTransposedMismatch == "INVALID_PARAMS"
            && errSheetHeaderWithoutTransposed == "INVALID_PARAMS"
            && errSheetHeaderOnNonTransposed == "INVALID_PARAMS"
            && errSheet2MissingView == "VIEW_NOT_FOUND"
            && errSheet2BadHeaderCol == "INVALID_PARAMS"
            && set1.Leases == 0 && set2.Leases == 0 && remoteSet.Leases == 0,
            $"partial failure (missing/released/remote/post-lease sheet-2 view & headerCol) and invalid multi-id/viewId/transposed params release every lease cleanly (missing={errMissing}, released={errReleased}, remote={errRemote}/{errSingleRemote}, sheet2={errSheet2MissingView}/{errSheet2BadHeaderCol}, leases={set1.Leases}/{set2.Leases}/{remoteSet.Leases})");
    }

    private static async Task CrRoundTripAndDateTimePrecisionStylesAsync(string tempDir, Action<bool, string> check)
    {
        var store = new ResultStore(1L << 28, 1L << 27);
        var budget = store.BeginQuery("xlsx-cr-dt");
        var cols = new ResultColumn[]
        {
            new("h\r\nx", "nvarchar(50)", "text"),
            new("SmallDt", "smalldatetime", "text"),
            new("Dt2Zero", "datetime2(0)", "text", Scale: 0),
            new("Dt2ZeroByName", "datetime2(0)", "text"),
            new("Dt", "datetime", "text"),
            new("Dt2Three", "datetime2(3)", "text", Scale: 3),
            new("Dt2Bare", "datetime2", "text"),
            new("BqDt", "DATETIME", "text")
        };

        // Include >1,000 rows so CR round-trip is verified in BOTH the sampled phase and the post-sample streamed phase.
        var rows = new Action<PageBuilder>[1005];
        for (var i = 0; i < rows.Length; i++)
        {
            var idx = i;
            rows[i] = b =>
            {
                b.AppendText(idx is 0 or 1004 ? "a\r\nb\rc" : "plain-" + idx);
                b.AppendText("2024-12-31 23:59:00");
                b.AppendText("2024-12-31 23:59:59");
                b.AppendText("2024-12-31 23:59:59");
                b.AppendText("2024-12-31 23:59:59.997");
                b.AppendText("2024-12-31 23:59:59.500");
                b.AppendText("2024-12-31 23:59:59.000");
                b.AppendText("2024-12-31 23:59:59.125");
            };
        }

        var set = FillSet(store, budget, 0, cols, rows);
        var jobs = new ResultJobs(store);
        var path = Path.Combine(tempDir, "cr-and-dt.xlsx");
        await jobs.ExportAsync(new ResultsExportArgs(set.ResultId, path, "xlsx", true, "empty", Guid.NewGuid().ToString("N")), null);

        // Read cell text values via XmlReader directly (verifying CR is NOT normalized to LF).
        var cellValues = new Dictionary<string, string>();
        var cellStyles = new Dictionary<string, string?>();
        using (var zip = ZipFile.OpenRead(path))
        using (var entryStream = zip.GetEntry("xl/worksheets/sheet1.xml")!.Open())
        using (var reader = XmlReader.Create(entryStream))
        {
            string? currentRef = null;
            while (reader.Read())
            {
                if (reader.NodeType == XmlNodeType.Element && reader.LocalName == "c")
                {
                    currentRef = reader.GetAttribute("r");
                    if (currentRef is not null) cellStyles[currentRef] = reader.GetAttribute("s");
                }
                else if (reader.NodeType == XmlNodeType.Element && reader.LocalName is "t" or "v" && currentRef is not null)
                {
                    cellValues[currentRef] = reader.ReadElementContentAsString();
                }
            }
        }

        static int[] CodePoints(string s) => s.Select(ch => (int)ch).ToArray();
        var expectedCr = new[] { 97, 13, 10, 98, 13, 99 };
        check(CodePoints(cellValues["A2"]).SequenceEqual(expectedCr)
            && CodePoints(cellValues["A1006"]).SequenceEqual(expectedCr)
            && CodePoints(cellValues["A1"]).SequenceEqual(['h', 13, 10, 'x']),
            $"CR characters round-trip intact through XmlReader in header, sampled row, and streamed row (A2={string.Join(",", CodePoints(cellValues["A2"]))}, A1006={string.Join(",", CodePoints(cellValues["A1006"]))})");

        // Verify style indices: B2/C2/D2 -> whole-second style 3 (165), E2/F2/G2/H2 -> millisecond style 6 (166).
        check(cellStyles["B2"] == "3"
            && cellStyles["C2"] == "3"
            && cellStyles["D2"] == "3"
            && cellStyles["E2"] == "6"
            && cellStyles["F2"] == "6"
            && cellStyles["G2"] == "6"
            && cellStyles["H2"] == "6"
            && !XlsxWriter.UsesMillisecondDateTimeStyle(cols[1])
            && !XlsxWriter.UsesMillisecondDateTimeStyle(cols[2])
            && !XlsxWriter.UsesMillisecondDateTimeStyle(cols[3])
            && XlsxWriter.UsesMillisecondDateTimeStyle(cols[4])
            && XlsxWriter.UsesMillisecondDateTimeStyle(cols[5])
            && XlsxWriter.UsesMillisecondDateTimeStyle(cols[6])
            && XlsxWriter.UsesMillisecondDateTimeStyle(cols[7]),
            $"datetime style selects 3 (yyyy-mm-dd hh:mm:ss) for smalldatetime/datetime2(0) and 6 (yyyy-mm-dd hh:mm:ss.000) for datetime/datetime2(scale>0)/BigQuery DATETIME (B2={cellStyles["B2"]}, C2={cellStyles["C2"]}, D2={cellStyles["D2"]}, E2={cellStyles["E2"]}, F2={cellStyles["F2"]}, G2={cellStyles["G2"]}, H2={cellStyles["H2"]})");
    }

    private static async Task ViewOrderedSingleAndMultiSheetChecksAsync(string tempDir, Action<bool, string> check)
    {
        var store = new ResultStore(1L << 28, 1L << 27);
        var budget = store.BeginQuery("xlsx-views");
        var cols = new ResultColumn[] { new("Id", "int", "text"), new("Label", "nvarchar(20)", "text") };
        var s1 = FillSet(store, budget, 0, cols, [
            b => { b.AppendText("10"); b.AppendText("ten"); },
            b => { b.AppendText("20"); b.AppendText("twenty"); },
            b => { b.AppendText("30"); b.AppendText("thirty"); },
            b => { b.AppendText("40"); b.AppendText("forty"); },
            b => { b.AppendText("50"); b.AppendText("fifty"); }
        ], name: "One");
        var s2 = FillSet(store, budget, 1, cols, [
            b => { b.AppendText("1"); b.AppendText("a"); },
            b => { b.AppendText("2"); b.AppendText("b"); }
        ], name: "Two");
        var s3 = FillSet(store, budget, 2, cols, [
            b => { b.AppendText("100"); b.AppendText("x"); },
            b => { b.AppendText("200"); b.AppendText("y"); },
            b => { b.AppendText("300"); b.AppendText("z"); }
        ], name: "Three");

        // View v1 filters s1 down to rows [4, 1, 0] (Ids 50, 20, 10 in that order); v3 reverses s3 to [2, 0] (300, 100).
        var v1 = store.AddView(s1, [4, 1, 0], [], false, true, 0, null);
        var v3 = store.AddView(s3, [2, 0], [], false, true, 0, null);
        var jobs = new ResultJobs(store);

        static string[] ReadCol(ZipArchive zip, string sheetPath, string colLetter)
        {
            using var s = zip.GetEntry(sheetPath)!.Open();
            var doc = XDocument.Load(s);
            return doc.Root!.Element(MainNs + "sheetData")!.Elements(MainNs + "row")
                .Skip(1) // header
                .Select(row => row.Elements(MainNs + "c").First(c => c.Attribute("r")!.Value.StartsWith(colLetter, StringComparison.Ordinal)).Value)
                .ToArray();
        }

        // 1. Single-sheet ViewId export.
        var singlePath = Path.Combine(tempDir, "view-single.xlsx");
        var singleRes = await jobs.ExportAsync(new ResultsExportArgs(s1.ResultId, singlePath, "xlsx", true, "empty", Guid.NewGuid().ToString("N"), ViewId: v1.ViewId), null);
        using (var zip = ZipFile.OpenRead(singlePath))
        {
            var ids = ReadCol(zip, "xl/worksheets/sheet1.xml", "A");
            var labels = ReadCol(zip, "xl/worksheets/sheet1.xml", "B");
            check(singleRes.Rows == 3 && ids.SequenceEqual(["50", "20", "10"]) && labels.SequenceEqual(["fifty", "twenty", "ten"]),
                "single-sheet ViewId export writes only filtered rows in exact view order: " + string.Join(",", ids));
        }

        // 2. Multi-sheet ViewIds export: v1 on sheet 1, raw on sheet 2, v3 on sheet 3.
        var multiPath = Path.Combine(tempDir, "view-multi.xlsx");
        var multiRes = await jobs.ExportAsync(new ResultsExportArgs(
            s1.ResultId,
            multiPath,
            "xlsx",
            true,
            "empty",
            Guid.NewGuid().ToString("N"),
            ResultIds: [s1.ResultId, s2.ResultId, s3.ResultId],
            SheetNames: ["FilteredOne", "RawTwo", "FilteredThree"],
            ViewIds: [v1.ViewId, null, v3.ViewId]), null);
        using (var zip = ZipFile.OpenRead(multiPath))
        {
            var sh1 = ReadCol(zip, "xl/worksheets/sheet1.xml", "A");
            var sh2 = ReadCol(zip, "xl/worksheets/sheet2.xml", "A");
            var sh3 = ReadCol(zip, "xl/worksheets/sheet3.xml", "A");
            check(multiRes.Rows == 7 && multiRes.Sheets == 3
                && sh1.SequenceEqual(["50", "20", "10"])
                && sh2.SequenceEqual(["1", "2"])
                && sh3.SequenceEqual(["300", "100"]),
                $"multi-sheet ViewIds export honors each sheet's sorted/filtered view (s1={string.Join(",", sh1)}, s2={string.Join(",", sh2)}, s3={string.Join(",", sh3)})");
        }

        // 3. Multi-sheet mixed tabular + transposed with views and header column.
        var mixedPath = Path.Combine(tempDir, "view-multi-transposed.xlsx");
        var mixedRes = await jobs.ExportAsync(new ResultsExportArgs(
            s1.ResultId,
            mixedPath,
            "xlsx",
            true,
            "empty",
            Guid.NewGuid().ToString("N"),
            ResultIds: [s1.ResultId, s3.ResultId],
            SheetNames: ["TabularOne", "TransposedThree"],
            ViewIds: [v1.ViewId, v3.ViewId],
            SheetTransposed: [false, true],
            SheetHeaderColumns: [null, 1]), null);
        using (var zip = ZipFile.OpenRead(mixedPath))
        {
            var sh1 = ReadCol(zip, "xl/worksheets/sheet1.xml", "A");
            using var s = zip.GetEntry("xl/worksheets/sheet2.xml")!.Open();
            var doc = XDocument.Load(s);
            var cells = doc.Descendants(MainNs + "c").ToDictionary(c => c.Attribute("r")!.Value, c => c.Value);
            // Sheet 2 is s3 transposed through v3 ([2, 0] -> z/300, x/100) with column 1 (Label) as headers:
            // Row 1: Column | z | x
            // Row 2: Id     | 300 | 100
            // Row 3: Label  | z | x
            check(mixedRes.Sheets == 2 && sh1.SequenceEqual(["50", "20", "10"])
                && cells["A1"] == "Column" && cells["B1"] == "z" && cells["C1"] == "x"
                && cells["A2"] == "Id" && cells["B2"] == "300" && cells["C2"] == "100"
                && cells["A3"] == "Label" && cells["B3"] == "z" && cells["C3"] == "x",
                "multi-sheet export supports mixed tabular + transposed sheets honoring per-sheet viewIds and headerColumn");
        }
    }

    private static async Task DiffComparisonVsTsvChecksAsync(string tempDir, Action<bool, string> check)
    {
        var store = new ResultStore(1L << 28, 1L << 27);
        var budget = store.BeginQuery("xlsx-diff");
        var cols = new ResultColumn[]
        {
            new("Id", "int", "text"),
            new("Name", "nvarchar(40)", "text"),
            new("Note", "nvarchar(40)", "text")
        };
        var left = FillSet(store, budget, 0, cols, [
            b => { b.AppendText("1"); b.AppendText("Same"); b.AppendText("keep"); },
            b => { b.AppendText("2"); b.AppendText("OldName"); b.AppendNull(); }, // changed: Name & Note (NULL -> "filled")
            b => { b.AppendText("3"); b.AppendText("Removed"); b.AppendText("gone"); }
        ], name: "Left");
        var right = FillSet(store, budget, 1, cols, [
            b => { b.AppendText("1"); b.AppendText("Same"); b.AppendText("keep"); },
            b => { b.AppendText("2"); b.AppendText("NewName"); b.AppendText("filled"); },
            b => { b.AppendText("4"); b.AppendText("Added"); b.AppendNull(); }
        ], name: "Right");

        var model = ResultDiffer.Compare(left, left.SealedSnapshot(), right, right.SealedSnapshot(), false, CancellationToken.None);
        var jobs = new ResultJobs(store);

        foreach (var oneRow in new[] { false, true })
        {
            var storedRows = UnifiedDiff.StoredRows(model, context: -1, entry: oneRow);
            var indexBytes = DiffIndex.BytesFor(storedRows, model.Possible.Count);
            store.TryReserveWork(budget, indexBytes);
            var diffSet = store.Open(budget, oneRow ? 3 : 2, 1, 1, "diff",
                UnifiedDiff.Columns(left, right, model, oneRow),
                UnifiedDiff.Wires(left, right, model, oneRow),
                lengths: UnifiedDiff.Lengths(left, right, model, oneRow),
                derived: true) ?? throw new InvalidOperationException("Diff set not opened.");
            var builder = new DiffIndex.Builder((int)storedRows, model.Possible.Count, indexBytes, model.Pairs.Length, bytes => store.TryReserveWork(budget, bytes));
            UnifiedDiff.Write(diffSet, left, left.SealedSnapshot(), right, right.SealedSnapshot(), model, -1, CancellationToken.None, index: builder, oneRow: oneRow);
            diffSet.KeepDiffIndex(builder.Build()!);

            var tag = oneRow ? "entry" : "unified";
            var tsvPath = Path.Combine(tempDir, $"diff-{tag}.tsv");
            var xlsxPath = Path.Combine(tempDir, $"diff-{tag}.xlsx");
            await jobs.ExportAsync(new ResultsExportArgs(diffSet.ResultId, tsvPath, "tsv", true, "empty", Guid.NewGuid().ToString("N")), null);
            await jobs.ExportAsync(new ResultsExportArgs(diffSet.ResultId, xlsxPath, "xlsx", true, "empty", Guid.NewGuid().ToString("N")), null);

            var tsvLines = File.ReadAllLines(tsvPath, Encoding.UTF8);
            var tsvGrid = tsvLines.Select(line => line.Split('\t')).ToArray();
            var colCount = tsvGrid[0].Length;
            var xlsxGrid = ReadSheetAsGrid(xlsxPath, colCount);

            var matches = tsvGrid.Length == xlsxGrid.Length;
            for (var r = 0; matches && r < tsvGrid.Length; r++)
                matches = tsvGrid[r].SequenceEqual(xlsxGrid[r]);

            // In entry layout, verify row for Id=2 wrote literal "NULL" in "Note (old)" (because Note changed from NULL to "filled")
            // while unchanged old cells stayed empty/omitted.
            var entryNullOldOk = !oneRow || (
                Array.IndexOf(xlsxGrid[0], "Note (old)") is var noteOldCol && noteOldCol >= 0
                && Array.IndexOf(xlsxGrid[0], "Id (old)") is var idOldCol && idOldCol >= 0
                && xlsxGrid.Skip(1).Any(row => row[0] == "~" && row[noteOldCol] == "NULL" && row[idOldCol] == ""));

            // Also verify diff cannot be exported transposed (scalar or per-sheet).
            string? diffTurnErr = null;
            try { await jobs.ExportAsync(new ResultsExportArgs(diffSet.ResultId, Path.Combine(tempDir, $"diff-turn-{tag}.xlsx"), "xlsx", true, "empty", Guid.NewGuid().ToString("N"), Transposed: true), null); }
            catch (RequestException ex) { diffTurnErr = ex.Code; }
            string? diffSheetTurnErr = null;
            try { await jobs.ExportAsync(new ResultsExportArgs(diffSet.ResultId, Path.Combine(tempDir, $"diff-sturn-{tag}.xlsx"), "xlsx", true, "empty", Guid.NewGuid().ToString("N"), ResultIds: [diffSet.ResultId], SheetTransposed: [true]), null); }
            catch (RequestException ex) { diffSheetTurnErr = ex.Code; }

            check(matches && entryNullOldOk && diffTurnErr == "INVALID_PARAMS" && diffSheetTurnErr == "INVALID_PARAMS",
                $"diff ({tag}) .xlsx export matches .tsv 1-for-1 (rows={xlsxGrid.Length}, entryNullOld={entryNullOldOk}, transposedRejected={diffTurnErr}/{diffSheetTurnErr})");
        }
    }

    private static string[][] ReadSheetAsGrid(string xlsxPath, int colCount)
    {
        using var zip = ZipFile.OpenRead(xlsxPath);
        using var s = zip.GetEntry("xl/worksheets/sheet1.xml")!.Open();
        var doc = XDocument.Load(s);
        var colMap = Enumerable.Range(0, colCount).ToDictionary(XlsxWriter.ColumnLetters, i => i);
        var rows = new List<string[]>();
        foreach (var rowEl in doc.Root!.Element(MainNs + "sheetData")!.Elements(MainNs + "row"))
        {
            var arr = new string[colCount];
            Array.Fill(arr, "");
            foreach (var cell in rowEl.Elements(MainNs + "c"))
            {
                var rAttr = cell.Attribute("r")!.Value;
                var letters = new string(rAttr.TakeWhile(char.IsLetter).ToArray());
                if (colMap.TryGetValue(letters, out var idx)) arr[idx] = cell.Value;
            }
            rows.Add(arr);
        }
        return rows.ToArray();
    }

    private static async Task InjectableLimitsAndMidRowOverflowChecksAsync(string tempDir, Action<bool, string> check)
    {
        var store = new ResultStore(1L << 28, 1L << 27);
        var budget = store.BeginQuery("xlsx-limits");
        var cols = Enumerable.Range(0, 5).Select(i => new ResultColumn("C" + i, "int", "text")).ToArray();
        var rows = Enumerable.Range(0, 10).Select<int, Action<PageBuilder>>(r => b =>
        {
            for (var c = 0; c < 5; c++) b.AppendText(((r + 1) * 10 + c).ToString());
        }).ToArray();
        var set = FillSet(store, budget, 0, cols, rows, name: "Limits");

        // 1. Tabular injectable limits: maxRows = 5, maxColumns = 3.
        using (var pin = set.Pin())
        foreach (var headers in new[] { true, false })
        {
            var ms = new MemoryStream();
            var sheet = new XlsxWriter.SheetSource(set, null, "Limits", (first, last) =>
                set.SealedSnapshot().Where(p => p.FirstRow + p.Rows - 1 >= first && p.FirstRow <= last));
            var stats = XlsxWriter.WriteWorkbook(ms, [sheet], headers, maxRows: 5, maxColumns: 3, widthSampleMaxBytes: XlsxWriter.WidthSampleMaxBytes, CancellationToken.None);
            ms.Position = 0;
            using var zip = new ZipArchive(ms, ZipArchiveMode.Read);
            using var s = zip.GetEntry("xl/worksheets/sheet1.xml")!.Open();
            var doc = XDocument.Load(s);
            var rowEls = doc.Root!.Element(MainNs + "sheetData")!.Elements(MainNs + "row").ToList();
            var lastRowR = rowEls[^1].Attribute("r")?.Value;
            var maxCellCol = rowEls.SelectMany(r => r.Elements(MainNs + "c"))
                .Select(c => new string(c.Attribute("r")!.Value.TakeWhile(char.IsLetter).ToArray()))
                .Distinct().OrderBy(x => x).ToArray();
            var expectedDataRows = headers ? 4 : 5;
            var expectedRowsTruncated = 10 - expectedDataRows;
            check(stats.RowsWritten == expectedDataRows
                && stats.RowsTruncated == expectedRowsTruncated
                && stats.ColumnsTruncated == 2
                && rowEls.Count == 5
                && lastRowR == "5"
                && maxCellCol.SequenceEqual(["A", "B", "C"]),
                $"injectable tabular limits (headers={headers}): last <row r>={lastRowR}, dataRows={stats.RowsWritten}, rowsTrunc={stats.RowsTruncated}, colsTrunc={stats.ColumnsTruncated}");
        }

        // 2. Transposed injectable limits: 5 source columns x 6 source rows, maxRows = 4, maxColumns = 3.
        {
            var tCols = Enumerable.Range(0, 6).Select(i => new ResultColumn("Col" + i, "int", "text")).ToArray();
            var tRows = Enumerable.Range(0, 5).Select<int, Action<PageBuilder>>(r => b =>
            {
                for (var c = 0; c < 6; c++) b.AppendText((r * 100 + c).ToString());
            }).ToArray();
            var tSet = FillSet(store, budget, 1, tCols, tRows, name: "TurnLimits");
            var pages = tSet.SealedSnapshot();
            var pageScratch = new int[PageView.ScratchLength(tCols.Length)];
            using var pin = tSet.Pin();
            using var room = new ReadRoom(tSet);
            var fieldNames = Enumerable.Range(1, 5).Select(i => "Row " + i).ToArray();
            var tSource = new XlsxWriter.TransposedSheetSource(tSet, "TurnLimits", fieldNames, Enumerable.Range(0, 6).ToArray(), 5, 0,
                (int fieldIndex, out int rowIndex) =>
                {
                    rowIndex = fieldIndex;
                    return PageView.Parse(room.Body(pages[0]), tCols.Length, pageScratch).With(pages[0].Lengths);
                });

            foreach (var headers in new[] { true, false })
            {
                var ms = new MemoryStream();
                var stats = XlsxWriter.WriteTransposedWorkbook(ms, tSource, headers, maxRows: 4, maxColumns: 3, widthSampleMaxBytes: XlsxWriter.WidthSampleMaxBytes, CancellationToken.None);
                ms.Position = 0;
                using var zip = new ZipArchive(ms, ZipArchiveMode.Read);
                using var s = zip.GetEntry("xl/worksheets/sheet1.xml")!.Open();
                var doc = XDocument.Load(s);
                var rowEls = doc.Root!.Element(MainNs + "sheetData")!.Elements(MainNs + "row").ToList();
                var lastRowR = rowEls[^1].Attribute("r")?.Value;
                var expectedRowsTrunc = headers ? 3 : 2; // 6 source cols vs 3 (headers) or 4 (no headers)
                var expectedColsTrunc = headers ? 3 : 2; // (1 + 5) - 3 = 3 or 5 - 3 = 2
                check(lastRowR == "4" && rowEls.Count == 4
                    && stats.RowsTruncated == expectedRowsTrunc
                    && stats.ColumnsTruncated == expectedColsTrunc,
                    $"injectable transposed limits (headers={headers}): last <row r>={lastRowR}, rowsTrunc={stats.RowsTruncated}, colsTrunc={stats.ColumnsTruncated}");
            }
        }

        // 3. Mid-row single ultra-wide row exceeding widthSampleMaxBytes (strict per-row bound).
        {
            var wideCols = Enumerable.Range(0, 20).Select(i => new ResultColumn("W" + i, "nvarchar(max)", "text")).ToArray();
            var cellText = new string('W', 5_000);
            var wideSet = FillSet(store, budget, 2, wideCols, [
                b => { for (var c = 0; c < 20; c++) b.AppendText(cellText); }
            ], name: "UltraWide");
            var ms = new MemoryStream();
            using var pin = wideSet.Pin();
            var sheet = new XlsxWriter.SheetSource(wideSet, null, "UltraWide", (first, last) =>
                wideSet.SealedSnapshot().Where(p => p.FirstRow + p.Rows - 1 >= first && p.FirstRow <= last));
            // Single row is ~100 KiB XML > 16 KiB cap -> must flush mid-row cleanly!
            var stats = XlsxWriter.WriteWorkbook(ms, [sheet], headers: true, maxRows: XlsxWriter.MaxRows, maxColumns: XlsxWriter.MaxColumns, widthSampleMaxBytes: 16 * 1024, CancellationToken.None);
            ms.Position = 0;
            using var zip = new ZipArchive(ms, ZipArchiveMode.Read);
            using var s = zip.GetEntry("xl/worksheets/sheet1.xml")!.Open();
            var doc = XDocument.Load(s);
            var children = doc.Root!.Elements().Select(e => e.Name.LocalName).ToList();
            var dataCells = doc.Root.Element(MainNs + "sheetData")!.Elements(MainNs + "row").Last().Elements(MainNs + "c").ToList();
            check(stats.RowsWritten == 1
                && children.IndexOf("cols") < children.IndexOf("sheetData")
                && dataCells.Count == 20
                && dataCells.All(c => c.Value.Length == 5_000),
                "single ultra-wide row exceeding widthSampleMaxBytes flushes mid-row cleanly with valid <cols> before <sheetData> and all 20 cells intact");
        }
        await Task.CompletedTask;
    }

    private sealed class NonSeekableWriteStream(Stream inner) : Stream
    {
        public override bool CanRead => false;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() => inner.Flush();
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => inner.Write(buffer, offset, count);
        public override void Write(ReadOnlySpan<byte> buffer) => inner.Write(buffer);
    }

    private static Task Zip64NonSeekableStreamCheckAsync(Action<bool, string> check)
    {
        // Writing to a non-seekable stream proves XlsxWriter never requires seeking and exercises BCL ZipArchive's
        // Zip64 streaming data-descriptor path (versionNeeded=45 / Zip64 extra field), which also engages transparently
        // on seekable FileStreams when uncompressed size exceeds 4 GiB.
        var store = new ResultStore(1L << 26, 1L << 25);
        var budget = store.BeginQuery("xlsx-zip64");
        var cols = new ResultColumn[] { new("Id", "int", "text"), new("Text", "nvarchar(20)", "text") };
        var set = FillSet(store, budget, 0, cols, [b => { b.AppendText("42"); b.AppendText("streamed"); }], name: "Streamed");
        var backing = new MemoryStream();
        using (var pin = set.Pin())
        using (var nonSeekable = new NonSeekableWriteStream(backing))
        {
            var sheet = new XlsxWriter.SheetSource(set, null, "Streamed", (first, last) =>
                set.SealedSnapshot().Where(p => p.FirstRow + p.Rows - 1 >= first && p.FirstRow <= last));
            XlsxWriter.WriteWorkbook(nonSeekable, [sheet], headers: true, CancellationToken.None);
        }
        var bytes = backing.ToArray();
        // Local file header general-purpose bit flag (offset 6..7) has bit 3 (0x0008 = streaming data descriptor) set
        // on non-seekable streams; BCL ZipArchive upgrades entries/central directory to Zip64 (version 4.5) automatically
        // once uncompressed/compressed size or offset exceeds 4 GiB - 1.
        var flags = bytes.Length >= 8 ? BitConverter.ToUInt16(bytes, 6) : 0;
        backing.Position = 0;
        using var zip = new ZipArchive(backing, ZipArchiveMode.Read);
        using var sheetStream = zip.GetEntry("xl/worksheets/sheet1.xml")!.Open();
        var doc = XDocument.Load(sheetStream);
        var cells = doc.Descendants(MainNs + "c").ToDictionary(c => c.Attribute("r")!.Value, c => c.Value);
        check((flags & 0x0008) != 0 && cells["A2"] == "42" && cells["B2"] == "streamed",
            $"non-seekable streaming archive writes data descriptors (flags=0x{flags:X4}) and parses cleanly");
        return Task.CompletedTask;
    }
}
