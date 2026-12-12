using System.IO.Compression;
using System.Text;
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
            await StreamingOver1000RowsAndColOrderAsync(tempDir, check);
            await MultiSheetAndSanitizedNamesAsync(tempDir, check);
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
            && XlsxWriter.TryToExcelDateSerial("2024-06-15 12:00:00.250"u8, dateOnly: false, out _, out _)
            && XlsxWriter.TryToExcelDateSerial("2024-06-15 12:00:00.2500000"u8, dateOnly: false, out _, out _),
            "dates >= 1900-01-01 compute exact Excel serials including Lotus 1-2-3 Feb 29, 1900 serial 60 offset");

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
        var fills = styles.Root!.Element(MainNs + "fills")!.Elements(MainNs + "fill").ToList();
        var cellXfs = styles.Root.Element(MainNs + "cellXfs")!.Elements(MainNs + "xf").ToList();
        check(fills.Count == 2
            && fills[0].Element(MainNs + "patternFill")?.Attribute("patternType")?.Value == "none"
            && fills[1].Element(MainNs + "patternFill")?.Attribute("patternType")?.Value == "gray125"
            && cellXfs.Count == 6
            && cellXfs[1].Attribute("quotePrefix")?.Value == "1"
            && cellXfs[2].Attribute("numFmtId")?.Value == "164"
            && cellXfs[3].Attribute("numFmtId")?.Value == "165"
            && cellXfs[5].Attribute("quotePrefix")?.Value == "1",
            "xl/styles.xml includes mandatory none+gray125 fills and quotePrefix/date/datetime/header cellXfs");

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

        // Dates & datetimes.
        check(cells["E2"].Attribute("s")?.Value == "2" && cells["E2"].Element(MainNs + "v")?.Value == "59"
            && cells["E3"].Attribute("s")?.Value == "2" && cells["E3"].Element(MainNs + "v")?.Value == "61"
            && cells["E4"].Attribute("t")?.Value == "inlineStr" && cells["E4"].Value == "1899-12-31"
            && cells["E5"].Attribute("s")?.Value == "2" && cells["E5"].Element(MainNs + "v")?.Value == "45292"
            && cells["F2"].Attribute("s")?.Value == "3" && cells["F2"].Element(MainNs + "v")?.Value == "45458.5"
            && cells["F3"].Attribute("t")?.Value == "inlineStr" && cells["F3"].Value == "2024-06-15 12:00:00.1234567"
            && cells["F4"].Attribute("s")?.Value == "3" && cells["F4"].Element(MainNs + "v")?.Value == "1"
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
            && set1.Leases == 0 && set2.Leases == 0 && remoteSet.Leases == 0,
            $"partial failure (missing/released/remote) and invalid params release every lease cleanly (missing={errMissing}, released={errReleased}, remote={errRemote}/{errSingleRemote}, leases={set1.Leases}/{set2.Leases}/{remoteSet.Leases})");
    }
}
