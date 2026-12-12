using System.Data;
using System.Text;
using System.Text.Json;
using Varia.Backend.Live;
using Varia.Backend.Results;

namespace Varia.Backend.Tests;

/// <summary>Offline checks of the lengths recorded at ingest (docs/ipc.md, Cell lengths): each type's byte rule, the
/// per-row DATALENGTH sums and sparse full lengths beside each page, their budget and release, the one helper that sizes
/// any cell, and results.rowBytes. The live suite CellLength compares them with SQL Server's own DATALENGTH.</summary>
internal static class CellLengthChecks
{
    private const int JsonType = 35, VectorType = 36;

    public static void Run(Action<bool, string> check)
    {
        Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
        Rules(check);
        Counting(check);
        Sidecar(check);
        Widths(check);
        Buffer(check);
        Service(check);
        Collectors(check);
    }

    private static string Name(ColumnLength length) => length.Rule == LengthRule.Fixed ? "Fixed(" + length.FixedBytes + ")" : length.Rule.ToString();

    private static void Rules(Action<bool, string> check)
    {
        static ColumnLength Of(SqlDbType type, int scale = 7) => ColumnPlan.LengthOf((int)type, scale, false, null, false, null);
        var fixeds = new (SqlDbType Type, int Bytes)[]
        {
            (SqlDbType.Bit, 1), (SqlDbType.TinyInt, 1), (SqlDbType.SmallInt, 2), (SqlDbType.Int, 4), (SqlDbType.BigInt, 8), (SqlDbType.SmallMoney, 4), (SqlDbType.Money, 8),
            (SqlDbType.Real, 4), (SqlDbType.Float, 8), (SqlDbType.Date, 3), (SqlDbType.SmallDateTime, 4), (SqlDbType.DateTime, 8), (SqlDbType.UniqueIdentifier, 16)
        };
        var wrong = fixeds.Where(item => Of(item.Type) is not { Rule: LengthRule.Fixed } rule || rule.FixedBytes != item.Bytes).Select(item => item.Type + "=" + Name(Of(item.Type))).ToList();
        check(wrong.Count == 0, "fixed-size types count their storage size, as DATALENGTH does: " + string.Join(", ", wrong));
        var scaled = string.Join(" ", Enumerable.Range(0, 8).Select(scale => Of(SqlDbType.Time, scale).FixedBytes + "/" + Of(SqlDbType.DateTime2, scale).FixedBytes + "/" + Of(SqlDbType.DateTimeOffset, scale).FixedBytes));
        check(scaled == "3/6/8 3/6/8 3/6/8 4/7/9 4/7/9 5/8/10 5/8/10 5/8/10", "time, datetime2 and datetimeoffset grow by a byte at scales 3 and 5: " + scaled);

        var shiftJis = Encoding.GetEncoding(932);
        var japanese = new SqlClientCollation.Column(new ResultCollation(1041, 0, 932, false, 25), shiftJis);
        var latin = new SqlClientCollation.Column(new ResultCollation(1033, 52, 1252, false, 25), Encoding.GetEncoding(1252));
        var utf8 = new SqlClientCollation.Column(new ResultCollation(1033, 0, 0, true, 25), null);
        ColumnLength Chars(SqlDbType type, SqlClientCollation.Column? collation) => ColumnPlan.LengthOf((int)type, 0, false, null, false, collation);
        var rules = string.Join(" ", new[]
        {
            Chars(SqlDbType.VarChar, latin), Chars(SqlDbType.Char, latin), Chars(SqlDbType.Text, latin), Chars(SqlDbType.VarChar, utf8), Chars(SqlDbType.VarChar, japanese),
            Chars(SqlDbType.VarChar, null), Chars(SqlDbType.NVarChar, japanese), Chars(SqlDbType.NChar, null), Chars(SqlDbType.NText, null), Of(SqlDbType.Decimal),
            Of(SqlDbType.Xml), ColumnPlan.LengthOf(JsonType, 0, true, typeof(string), false, null), ColumnPlan.LengthOf(VectorType, 0, false, null, false, null), Of(SqlDbType.Variant),
            Of(SqlDbType.VarBinary), Of(SqlDbType.Binary), Of(SqlDbType.Image), Of(SqlDbType.Timestamp), Of(SqlDbType.Udt), ColumnPlan.LengthOf(-1, 0, true, typeof(byte[]), false, null),
            ColumnPlan.LengthOf(-1, 0, false, null, false, null)
        }.Select(Name));
        check(rules == "SingleByte SingleByte SingleByte Utf8 CodePage SingleByte Utf16 Utf16 Utf16 Decimal Recorded Utf8 Recorded Recorded Binary Binary Binary Binary Binary Binary Utf16",
            "char types follow their collation's encoding (UTF-8, single- or double-byte code page; one byte a character without one), n-types count UTF-16, and xml, vector and sql_variant are recorded: " + rules);

        var decimals = new (string Text, int Bytes)[]
        {
            ("0", 5), ("1", 5), ("1.0000", 5), ("-1234567.89", 5), ("4294967295", 5), ("4294967296", 9), ("4294967295.0000", 9), ("12345678901", 9),
            ("18446744073709551616", 13), ("1234567890123456789012345678", 13), ("-79228162514264337593543950335", 13), ("79228162514264337593543950336", 17), (new string('9', 38), 17)
        };
        var decimalWrong = decimals.Where(item => ColumnLength.DecimalBytes(Encoding.ASCII.GetBytes(item.Text)) != item.Bytes).Select(item => item.Text + "=" + ColumnLength.DecimalBytes(Encoding.ASCII.GetBytes(item.Text))).ToList();
        check(decimalWrong.Count == 0, "decimal bytes are 1 plus 4 per 32-bit word of the unscaled value, whatever the precision, as DATALENGTH reports: " + string.Join(", ", decimalWrong));
        // Readers take the words from the value itself (no parse per cell); both must agree with the text rule.
        var fromValues = decimals.Where(item => ColumnLength.DecimalBytes(System.Data.SqlTypes.SqlDecimal.Parse(item.Text)) != item.Bytes
            || (item.Text.TrimStart('-').Replace(".", "").Length <= 28 && ColumnLength.DecimalBytes(decimal.Parse(item.Text, System.Globalization.CultureInfo.InvariantCulture)) != item.Bytes))
            .Select(item => item.Text).ToList();
        check(fromValues.Count == 0, "decimal bytes read from a System.Decimal's or SqlDecimal's words equal those from its digits: " + string.Join(", ", fromValues));

        // Without a collation the one-byte-a-character rule is a guess, and a _UTF8 value showing U+FFFD may have held bytes
        // that are not UTF-8: both are reported as estimates.
        var assumed = Chars(SqlDbType.VarChar, null);
        var utf8Rule = Chars(SqlDbType.VarChar, utf8);
        var counter = utf8Rule.Counter();
        counter.Add("a�b");
        var replaced = counter.Replaced;
        counter.Total();
        counter.Add("ab");
        check(assumed.Estimated && !Chars(SqlDbType.VarChar, latin).Estimated && assumed.Derive("abc"u8, WireKind.Text) == new CellSize(3, 3, false)
            && utf8Rule.Derive(Encoding.UTF8.GetBytes("a�b"), WireKind.Text) is { Exact: false, Bytes: 5 }
            && utf8Rule.Derive("aé"u8, WireKind.Text) == new CellSize(2, 3, true) && replaced && !counter.Replaced,
            "a char column without its collation, and a _UTF8 value showing U+FFFD, give estimates");
        check(ColumnPlan.FallbackOf(CellCodec.Json, WireKind.Text, true) == CellCodec.Json && ColumnPlan.FallbackOf(CellCodec.Json, WireKind.Text, false) == CellCodec.Json && ColumnPlan.FallbackOf(CellCodec.Xml, WireKind.Text, true) == CellCodec.Xml
            && ColumnPlan.FallbackOf(CellCodec.Chars, WireKind.Text, true) == CellCodec.LongText && ColumnPlan.FallbackOf(CellCodec.ShortChars, WireKind.Text, false) == CellCodec.Value,
            "json keeps its own UTF-8 reader as its fallback, since GetTextReader throws inside a multi-byte sequence");
        foreach (var type in new[] { SqlDbType.Char, SqlDbType.VarChar, SqlDbType.NChar, SqlDbType.NVarChar })
        {
            var shortChoice = ColumnPlan.Choose((int)type, null, isLong: false, typeof(string), isPlan: false);
            var longChoice = ColumnPlan.Choose((int)type, null, isLong: true, typeof(string), isPlan: false);
            var planChoice = ColumnPlan.Choose((int)type, null, isLong: true, typeof(string), isPlan: true);
            check(shortChoice == (CellCodec.ShortChars, WireKind.Text, null, ColumnPlan.TextCap)
                && longChoice == (CellCodec.Chars, WireKind.Text, null, ColumnPlan.TextCap)
                && planChoice == (CellCodec.Chars, WireKind.Text, "plan", ColumnPlan.DocumentCap),
                type + " uses ShortChars when bounded and chunked Chars for max or plan columns");
        }
        // A fixed-width column (Cap == 0) falling back to CellCodec.Value must still use TextCap, never truncate to "".
        var fixedCap = ColumnPlan.Choose((int)SqlDbType.Int, null, isLong: false, typeof(int), isPlan: false).Cap;
        var wholeBuilder = new PageBuilder(1, [WireKind.Text, WireKind.Text]);
        wholeBuilder.BeginRow();
        var fixedTruncated = ColumnPlan.AppendWhole("12345", fixedCap, wholeBuilder);
        var cappedTruncated = ColumnPlan.AppendWhole(new string('a', ColumnPlan.TextCap + 5), fixedCap, wholeBuilder);
        wholeBuilder.CommitRow();
        var wholeRow = PageReader.Read(wholeBuilder.Seal(), [WireKind.Text, WireKind.Text]).Rows[0];
        check(fixedCap == 0 && !fixedTruncated && wholeRow[0].Text == "12345" && cappedTruncated && wholeRow[1].Text!.Length == ColumnPlan.TextCap,
            "Whole falls back to TextCap when a fixed-width column has Cap == 0");

        // Configurable CellCaps: strictly bounded below PageBuilder.MaxRowBytes (8 MiB), applied across SQL Server and BigQuery plans and ForXmlCollector.
        check(CellCaps.MaxText < PageBuilder.MaxRowBytes && CellCaps.MaxDocument < PageBuilder.MaxRowBytes && CellCaps.MaxBinary < PageBuilder.MaxRowBytes
            && CellCaps.Resolve(null, null, null) == CellCaps.Default
            && CellCaps.Resolve(CellCaps.MinCap, CellCaps.MinCap, CellCaps.MinCap) == new CellCaps(1, 1, 1)
            && CellCaps.Resolve(CellCaps.MaxText, CellCaps.MaxDocument, CellCaps.MaxBinary) == new CellCaps(CellCaps.MaxText, CellCaps.MaxDocument, CellCaps.MaxBinary),
            "CellCaps resolves defaults and bounds strictly below PageBuilder.MaxRowBytes");
        var badCaps = 0;
        foreach (var (t, d, b) in new (int?, int?, int?)[] { (0, null, null), (-1, null, null), (CellCaps.MaxText + 1, null, null), (null, 0, null), (null, CellCaps.MaxDocument + 1, null), (null, null, 0), (null, null, CellCaps.MaxBinary + 1) })
        {
            try { _ = CellCaps.Resolve(t, d, b); }
            catch (RequestException error) when (error.Code == "INVALID_PARAMS") { badCaps++; }
        }
        check(badCaps == 7, "CellCaps.Resolve rejects out-of-range caps with INVALID_PARAMS (" + badCaps + "/7)");
        var customCaps = new CellCaps(250_000, 3_000_000, 512_000);
        var lowDocCaps = new CellCaps(100, 500, 64);
        check(ColumnPlan.Choose((int)SqlDbType.NVarChar, null, isLong: true, typeof(string), isPlan: false, customCaps).Cap == 250_000
            && ColumnPlan.Choose((int)SqlDbType.Xml, null, isLong: true, typeof(string), isPlan: false, customCaps).Cap == 3_000_000
            && ColumnPlan.Choose((int)SqlDbType.VarBinary, null, isLong: true, typeof(byte[]), isPlan: false, customCaps).Cap == 512_000
            && ColumnPlan.Choose((int)SqlDbType.NVarChar, null, isLong: true, typeof(string), isPlan: true, lowDocCaps).Cap == ColumnPlan.DocumentCap
            && ColumnPlan.Choose((int)SqlDbType.NVarChar, null, isLong: true, typeof(string), isPlan: true, customCaps).Cap == 3_000_000,
            "ColumnPlan.Choose applies custom CellCaps while keeping execution plans at least DocumentCap");

        // ForXmlCollector honors custom document cap and respects the result budget.
        var capStore = new ResultStore(16L << 20, 8L << 20);
        var capBudget = capStore.BeginQuery("cell-caps");
        using (var small = new ForXmlCollector(capStore, capBudget, cap: 500))
        {
            small.Append(new string('x', 800));
            check(small.Length == 500 && small.Truncated && small.TotalChars == 800,
                "ForXmlCollector truncates at a custom lower document cap");
        }
        var tightStore = new ResultStore(256L << 10, 256L << 10);
        var tightBudget = tightStore.BeginQuery("cell-caps-tight");
        using (var tight = new ForXmlCollector(tightStore, tightBudget, cap: CellCaps.MaxDocument))
        {
            tight.Append(new string('y', 400_000));
            check(tight.Stopped != TruncationReason.None,
                "ForXmlCollector stops cleanly when a raised document cap exceeds the result budget");
        }

        // BigQueryColumnPlan honors custom CellCaps across STRING, JSON and BYTES.
        var bqSchema = System.Text.Json.JsonSerializer.SerializeToElement(new
        {
            fields = new[]
            {
                new { name = "s", type = "STRING", mode = "NULLABLE" },
                new { name = "j", type = "JSON", mode = "NULLABLE" },
                new { name = "b", type = "BYTES", mode = "NULLABLE" }
            }
        });
        var bqPlan = Varia.Backend.BigQuery.BigQueryColumnPlan.From(bqSchema, lowDocCaps)!;
        var bqBuilder = new PageBuilder(1, bqPlan.Wires);
        bqBuilder.BeginRow();
        var bqRowJson = System.Text.Json.JsonSerializer.SerializeToElement(new
        {
            f = new[]
            {
                new { v = new string('a', 150) },
                new { v = "{\"k\":\"" + new string('z', 600) + "\"}" },
                new { v = Convert.ToBase64String(new byte[100]) }
            }
        });
        var bqCut = bqPlan.ReadRow(bqRowJson, bqBuilder, _ => { });
        bqBuilder.CommitRow();
        var bqRow = PageReader.Read(bqBuilder.Seal(), bqPlan.Wires).Rows[0];
        check(bqCut == 3 && bqRow[0].Text!.Length == 100 && bqRow[1].Text!.Length == 500 && bqRow[2].Text!.Length == 2 + 2 * 64,
            "BigQueryColumnPlan applies custom CellCaps to STRING, JSON and BYTES");
    }

    private static void Counting(Action<bool, string> check)
    {
        var shiftJis = ColumnLength.Chars(Encoding.GetEncoding(932), false);
        var cases = new (ColumnLength Length, string Text, long Bytes)[]
        {
            (ColumnLength.Utf16, "a b\t ", 10), (ColumnLength.Utf16, "😀", 4), (ColumnLength.Utf16, "\uD800", 2), (ColumnLength.SingleByte, "abc  ", 5), (ColumnLength.SingleByte, "é\t", 2),
            (ColumnLength.Utf8, "é😀 ", 7), (ColumnLength.Utf8, "abc", 3), (shiftJis, "日本", 4), (shiftJis, "a日 ", 4)
        };
        var wrong = cases.Where(item => item.Length.BytesOf(item.Text) != item.Bytes).Select(item => item.Length.Rule + ":" + item.Text + "=" + item.Length.BytesOf(item.Text)).ToList();
        check(wrong.Count == 0, "a text value's bytes follow its column's encoding, whitespace and surrogate pairs included: " + string.Join(", ", wrong));

        long Chunked(ColumnLength length, params string[] chunks)
        {
            var counter = length.Counter();
            counter.Add("stale");
            counter.Reset();
            foreach (var chunk in chunks) counter.Add(chunk);
            return counter.Total();
        }
        var split = Chunked(ColumnLength.Utf8, "é\uD83D", "\uDE00", "", "x\uD83D");
        var again = Chunked(ColumnLength.Utf8, "ab");
        check(split == 2 + 4 + 1 + 3 && again == 2 && Chunked(shiftJis, "日", "本 ") == 5 && Chunked(ColumnLength.Utf16, "ab", "😀") == 8 && Chunked(ColumnLength.SingleByte, "a ", "\t") == 3,
            "a value counted in chunks keeps a surrogate pair split across them whole (4 UTF-8 bytes), a lone high surrogate at its end counts alone, and the counter starts afresh: " + split);

        CellSize Derive(ColumnLength length, string text, WireKind wire = WireKind.Text) => length.Derive(Encoding.UTF8.GetBytes(text), wire);
        var derived = new[]
        {
            Derive(ColumnLength.Fixed(4), "-123"), Derive(ColumnLength.Decimal, "-1.0000"), Derive(ColumnLength.Utf16, "a😀 "), Derive(ColumnLength.Utf8, "é😀 "),
            Derive(ColumnLength.SingleByte, "é  "), Derive(shiftJis, "日本 "), Derive(ColumnLength.Recorded, "<a/>")
        };
        var binary = ColumnLength.Binary.Derive([1, 2, 3], WireKind.Binary);
        var text = string.Join(" ", derived.Select(size => size.Chars + "/" + size.Bytes + (size.Exact ? "" : "?")));
        check(text == "4/4 7/5 4/8 4/7 3/3 3/5 4/8?" && binary == new CellSize(3, 3, true),
            "a stored cell's characters are its UTF-16 units, every space counted, and its bytes follow from its text by the column's rule (a recorded column's only estimated): " + text);
    }

    private static void Sidecar(Action<bool, string> check)
    {
        // The row lengths array grows when the row that needs it begins, so that row's commit charges the growth.
        var growing = new PageBuilder(1, [WireKind.Text]);
        for (var row = 0; row < PageBuilder.FirstPageRows; row++)
        {
            growing.BeginRow();
            growing.AppendNull();
            growing.CommitRow();
        }
        var full = growing.WorkingBytes;
        growing.BeginRow();
        var grown = growing.WorkingBytes;
        growing.AbortRow();
        check(grown >= full + 4L * PageBuilder.FirstPageRows, "the row lengths array grows as the row that needs it begins, inside its working space: " + full + " → " + grown);

        var builder = new PageBuilder(1, [WireKind.Text, WireKind.Text, WireKind.Binary]);
        check(Throws(() => builder.Measure(1, 1)), "Measure needs a cell to describe");
        builder.BeginRow();
        builder.AppendNull();
        Exception? negative = null;
        try { builder.Measure(-1, 1); } catch (Exception error) { negative = error; }
        builder.AbortRow();
        check(negative is InvalidOperationException, "a negative length ends the read (InvalidOperationException), never a cell failure that would append the cell twice: " + negative?.GetType().Name);
        // Row 0: an int, an nvarchar with trailing whitespace, and binary.
        builder.BeginRow();
        builder.EndFormatted(CellFormat.WriteInteger(builder.BeginFormatted(), 42));
        builder.Measure(2, 4);
        builder.AppendText("ab \t");
        builder.Measure(4, 8);
        builder.AppendBinary([1, 2, 3]);
        builder.Measure(3, 3);
        var twice = Throws(() => builder.Measure(1, 1));
        builder.CommitRow();
        // Row 1: NULLs count 0; a truncated cell keeps its full lengths.
        builder.BeginRow();
        builder.AppendNull();
        builder.AppendText("abc", truncated: true);
        builder.Measure(100_000, 200_000);
        builder.AppendNull();
        builder.CommitRow();
        // An aborted row leaves no sum or entry behind.
        builder.BeginRow();
        builder.AppendNull();
        builder.AppendText("x", truncated: true);
        builder.Measure(9, 9);
        builder.AbortRow();
        // Row 2: a recorded column's cell keeps its entry untruncated, and a row of 4 GiB or more keeps its exact size.
        builder.BeginRow();
        builder.AppendNull();
        builder.AppendText("<a/>");
        builder.Measure(4, 8, keep: true);
        builder.AppendBinary([0]);
        builder.Measure(3_000_000_000, 5_000_000_000);
        var openLength = builder.OpenRowLengthBytes;
        builder.CommitRow();
        builder.Seal(out var lengths);
        var sums = string.Join(",", Enumerable.Range(0, lengths.Rows).Select(lengths.RowBytes));
        var entries = string.Join(",", lengths.Cells.Select(cell => cell.Row + ":" + cell.Column + "=" + cell.Chars + "/" + cell.Bytes));
        check(twice && sums == "15,200000,5000000008" && entries == "1:1=100000/200000,2:1=4/8" && lengths.Large.Count == 1 && openLength == 4 + PageLengths.CellBytes + PageLengths.LargeBytes
            && lengths.TryCell(1, 1, out var cut) && cut.Chars == 100_000 && !lengths.TryCell(0, 1, out _) && !lengths.TryCell(2, 2, out _)
            && lengths.MemoryBytes == PageLengths.Overhead + 3 * 24 + 16 + 2 * PageLengths.CellBytes + PageLengths.LargeBytes,
            "a page's sidecar holds each row's DATALENGTH sum (NULL as 0, 4 GiB and more exactly) and the full lengths of truncated and recorded cells only, none of an aborted row: " + sums + " " + entries);

        // The builder's own 8 MiB row limit cuts a cell its reader stored whole: the full lengths are kept all the same.
        builder.BeginRow();
        var big = new string('x', PageBuilder.MaxRowBytes + 10);
        builder.AppendText(big);
        builder.Measure(big.Length, big.Length);
        builder.AppendNull();
        builder.AppendNull();
        builder.CommitRow();
        builder.Seal(out lengths);
        check(lengths.Cells is [{ Row: 0, Column: 0 } entry] && entry.Chars == big.Length && lengths.RowBytes(0) == big.Length,
            "a cell the 8 MiB row limit cuts keeps the full lengths its reader measured");

        // An estimate (a sql_variant SqlClient does not tell apart, a fallback reader) keeps an entry that says so, in the
        // same 24 bytes, so the row's sum and the cell's size agree and neither claims to be exact.
        builder.BeginRow();
        builder.AppendText("ab");
        builder.Measure(2, 4, exact: false);
        builder.AppendText("cd");
        builder.Measure(2, 4, keep: true);
        builder.AppendNull();
        builder.CommitRow();
        builder.Seal(out lengths);
        var packed = new CellLength(1, int.MaxValue, 1, 2, exact: false);
        check(lengths.Cells is [{ Row: 0, Column: 0, Exact: false, Bytes: 4 }, { Row: 0, Column: 1, Exact: true }] && lengths.RowBytes(0) == 8
            && lengths.TryCell(0, 0, out var estimated) && !estimated.Exact && packed.Column == int.MaxValue && !packed.Exact
            && System.Runtime.CompilerServices.Unsafe.SizeOf<CellLength>() == PageLengths.CellBytes,
            "an estimated cell keeps a 24-byte entry marked inexact, and a kept exact one stays exact");
    }

    private static void Widths(Action<bool, string> check)
    {
        foreach (var (range, width) in new[] { (0, 0), (1, 1), (255, 1), (256, 2), (65535, 2), (65536, 4) })
        {
            var values = Enumerable.Range(0, 8).Select(i => uint.MaxValue - (uint)(range * i / 7)).ToArray();
            var expected = values.Select((v, i) => v == uint.MaxValue ? (long)v + i : v).ToArray();
            var lengths = new PageLengths(values, [], [.. expected.Select((n, i) => (i, n)).Where(pair => pair.n >= uint.MaxValue)]);
            Array.Clear(values);
            check(Enumerable.Range(0, lengths.Rows).Select(lengths.RowBytes).SequenceEqual(expected)
                && lengths.MemoryBytes == PageLengths.Overhead + (width == 0 ? 0 : 24 + width * values.Length)
                    + 24 + lengths.Large.Count * PageLengths.LargeBytes,
                $"range {range} uses {width} bytes per row and round-trips overflow values after input reuse");
        }
        var refused = false;
        try { PageLengths.Empty.RowBytes(0); } catch (IndexOutOfRangeException) { refused = true; }
        check(PageLengths.Empty.Rows == 0 && refused,
            "a page with no measured sizes cannot supply a row size");
    }

    private static ResultSetBuffer Measured(ResultStore store, QueryBudget query, long rows, int textCap = int.MaxValue)
    {
        IReadOnlyList<ResultColumn> columns = [new("id", "int", "text"), new("name", "nvarchar", "text"), new("data", "varbinary", "binary")];
        var set = store.Open(query, 0, 1, 1, "rows", columns, [WireKind.Text, WireKind.Text, WireKind.Binary], lengths: [ColumnLength.Fixed(4), ColumnLength.Utf16, ColumnLength.Binary])
            ?? throw new InvalidOperationException("The result set was not kept.");
        for (long row = 0; row < rows; row++)
        {
            set.CountRow();
            if (set.BeginRow() is not { } builder) continue;
            builder.EndFormatted(CellFormat.WriteInteger(builder.BeginFormatted(), row));
            builder.Measure(0, 4);
            if (row % 7 == 3) builder.AppendNull();
            else
            {
                var name = "row " + row + new string(' ', (int)(row % 5));
                builder.AppendText(name.Length > textCap ? name[..textCap] : name, name.Length > textCap);
                builder.Measure(name.Length, 2L * name.Length);
            }
            var bytes = new byte[row % 11];
            builder.AppendBinary(bytes);
            builder.Measure(bytes.Length, bytes.Length);
            set.TryCommitRow();
        }
        return set;
    }

    private static long Expected(long row) => 4 + (row % 7 == 3 ? 0 : 2L * ("row " + row).Length + 2 * (row % 5)) + row % 11;

    private static void Buffer(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        var query = store.BeginQuery("s");
        var set = Measured(store, query, 10_000);
        var midway = set.RowBytes(9000, 100).Length;
        set.Complete();
        var pages = set.PagesFor(0, int.MaxValue);
        var all = set.RowBytes(0, 16_384);
        var across = set.RowBytes(60, 10);
        var tail = set.RowBytes(9_998, 100);
        var past = set.RowBytes(10_000, 5);
        check(midway == 0 && all.Length == 10_000 && all.Select((bytes, row) => bytes == Expected(row)).All(same => same) && across.SequenceEqual(Enumerable.Range(60, 10).Select(row => Expected(row)))
            && tail.Length == 2 && past.Length == 0 && pages.Count > 2,
            "row bytes read back for any range, across page boundaries, only as far as sealed pages go (" + pages.Count + " pages)");

        var metadata = 512 + (2 * "idnamedata".Length + 3 * 64);
        var charged = metadata + pages.Sum(page => page.StoredLength + ResultStore.PageOverhead + page.Lengths.MemoryBytes);
        var sidecar = pages.Sum(page => page.Lengths.MemoryBytes);
        check(store.UsedBytes == charged && query.UsedBytes == charged && sidecar == 10_000 + pages.Count * (PageLengths.Overhead + 24),
            "a complete set is charged its metadata and each page's bytes, overhead and lengths sidecar (1 byte a row here): " + store.UsedBytes + " of " + charged + ", sidecar " + sidecar);

        var cutSet = Measured(store, store.BeginQuery("t"), 20, textCap: 6);
        cutSet.Complete();
        var cell = cutSet.CellSize(12, 1);
        var whole = cutSet.CellSize(1, 1);
        var nullCell = cutSet.CellSize(3, 1);
        var data = cutSet.CellSize(5, 2);
        var id = cutSet.CellSize(19, 0);
        var cutCells = Enumerable.Range(0, 20).Count(row => row % 7 != 3 && ("row " + row).Length + row % 5 > 6);
        check(cell == new CellSize(8, 16, true) && whole == new CellSize(6, 12, true) && nullCell is null && data == new CellSize(5, 5, true) && id == new CellSize(2, 4, true)
            && cutSet.CellSize(20, 0) is null && Throws(() => cutSet.CellSize(0, 3)) && cutSet.PagesFor(0, 20)[0].Lengths.Cells.Count == cutCells,
            "one helper sizes any stored cell: a truncated one from its recorded entry, others from their text and type, NULL and missing rows as null: " + cell + " " + whole + " " + data + " " + id);

        // Live tables count their cells as nvarchar text; a cut cell, whose full text the probe never had, counts its kept
        // text in the row's sum and keeps an entry marked inexact.
        var live = store.Open(store.BeginQuery("live"), 0, 1, 1, "rows", [new("a", "nvarchar", "text"), new("b", "nvarchar", "text")], [WireKind.Text, WireKind.Text])!;
        LiveTableSet.Write(live, new LiveRow([LiveCell.Of("ab "), new LiveCell(null, "cut", Truncated: true)]));
        LiveTableSet.Write(live, new LiveRow([LiveCell.Of((string?)null), LiveCell.Of("x")]));
        live.Complete();
        check(live.RowBytes(0, 2).SequenceEqual([12L, 2L]) && live.CellSize(0, 1) == new CellSize(3, 6, false) && live.CellSize(0, 0) == new CellSize(3, 6, true)
            && live.PagesFor(0, 2)[0].Lengths.Cells is [{ Row: 0, Column: 1, Exact: false }],
            "a live table's rows count their cells as nvarchar text, and a cut cell's kept text as an estimate marked inexact");

        // results.rowBytes names the rows whose sum includes an estimate: rows with an inexact entry, or every row once a
        // column's rule is a guess (no collation).
        var flagged = new List<long>();
        live.RowBytes(0, 2, flagged);
        var guessedSet = store.Open(store.BeginQuery("guess"), 0, 1, 1, "rows", [new("v", "varchar", "text")], [WireKind.Text], lengths: [ColumnLength.Assumed])!;
        for (var row = 0; row < 3; row++)
        {
            guessedSet.CountRow();
            var rowBuilder = guessedSet.BeginRow()!;
            rowBuilder.AppendText("abc");
            rowBuilder.Measure(3, 3);
            guessedSet.TryCommitRow();
        }
        guessedSet.Complete();
        var allGuessed = new List<long>();
        guessedSet.RowBytes(1, 5, allGuessed);
        check(flagged.SequenceEqual([0L]) && allGuessed.SequenceEqual([1L, 2L]) && guessedSet.CellSize(0, 0) is { Exact: false },
            "row sizes name the rows whose sum includes an estimate: " + string.Join(",", flagged) + " / " + string.Join(",", allGuessed));

        // Across pages (sealed at 4,096 rows), from a range that starts mid-page: estimates before and after the range are
        // left out, a row with two estimated cells is named once, and an exact entry beside an estimated one still names it.
        var paged = store.Open(store.BeginQuery("paged"), 0, 1, 1, "rows", [new("a", "nvarchar", "text"), new("b", "nvarchar", "text")], [WireKind.Text, WireKind.Text])!;
        bool Estimate(long row) => row % 1000 == 7 || row is 4095 or 4096 or 8191;
        for (long row = 0; row < 9000; row++)
        {
            paged.CountRow();
            var rowBuilder = paged.BeginRow()!;
            rowBuilder.AppendText("ab");
            rowBuilder.Measure(2, 4, keep: row % 1000 == 7, exact: !Estimate(row));
            rowBuilder.AppendText("cd");
            rowBuilder.Measure(2, 4, keep: row == 4096, exact: row != 4095 && row != 7007);
            paged.TryCommitRow();
        }
        paged.Complete();
        var namedAcross = new List<long>();
        var acrossBytes = paged.RowBytes(4000, 4200, namedAcross);
        var none = new List<long>();
        paged.RowBytes(4097, 900, none);
        var pageCount = paged.PagesFor(0, 9000).Count;
        check(acrossBytes.Length == 4200 && namedAcross.SequenceEqual([4007L, 4095L, 4096L, 5007L, 6007L, 7007L, 8007L, 8191L]) && none.Count == 0 && pageCount >= 3,
            "estimated rows are named once each, in order, across pages, for a range starting mid-page and only within it: " + string.Join(",", namedAcross) + " (" + pageCount + " pages)");
        store.Release(paged.ResultId);

        var leased = set.TryLease();
        var released = store.Release(set.ResultId);
        var whileLeased = set.RowBytes(0, 10).Length;
        set.ReleaseLease();
        store.Release(cutSet.ResultId);
        store.Release(live.ResultId);
        store.Release(guessedSet.ResultId);
        check(leased && released && whileLeased == 10 && set.RowBytes(0, 10).Length == 0 && store.UsedBytes == 0,
            "the sidecar is freed with its pages: a lease keeps both, and the last release returns every byte");
    }

    private static void Service(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        using var service = new SqlService(store);
        var set = Measured(store, store.BeginQuery("s"), 5000);
        set.Complete();
        ResultsRowBytesResult Bytes(object args) => (ResultsRowBytesResult)service.DispatchAsync("results.rowBytes", JsonSerializer.SerializeToElement(args, HostChecks.Json), HostChecks.Json).GetAwaiter().GetResult();
        string? Code(object args)
        {
            try { Bytes(args); return null; }
            catch (RequestException error) { return error.Code; }
            // ProtocolHost answers a member the record lacks as INVALID_PARAMS.
            catch (JsonException) { return "INVALID_PARAMS"; }
        }
        var range = Bytes(new { resultId = set.ResultId, firstRow = 4990, count = 16_384 });
        var first = Bytes(new { resultId = set.ResultId, firstRow = 0, count = 3 });
        check(SqlService.MethodNames.Contains("results.rowBytes") && range.FirstRow == 4990 && range.RowsAvailable == 5000 && range.Bytes.SequenceEqual(Enumerable.Range(4990, 10).Select(row => Expected(row)))
            && first.Bytes.SequenceEqual([Expected(0), Expected(1), Expected(2)]) && range.Estimated.Length == 0 && first.Estimated.Length == 0,
            "results.rowBytes answers each row's bytes for a range, stopping at the rows available, and HELLO offers it");
        var codes = new[]
        {
            Code(new { resultId = set.ResultId, firstRow = 0, count = 0 }), Code(new { resultId = set.ResultId, firstRow = 0, count = SqlService.MaxRowBytesRows + 1 }),
            Code(new { resultId = set.ResultId, firstRow = -1, count = 1 }), Code(new { resultId = 0, firstRow = 0, count = 1 }), Code(new { resultId = 999, firstRow = 0, count = 1 }),
            Code(new { resultId = set.ResultId, firstRow = 0, count = 1, extra = 1 })
        };
        store.Release(set.ResultId);
        var afterRelease = Code(new { resultId = set.ResultId, firstRow = 0, count = 1 });
        check(string.Join(",", codes) == "INVALID_PARAMS,INVALID_PARAMS,INVALID_PARAMS,INVALID_PARAMS,RESULT_NOT_FOUND,INVALID_PARAMS" && afterRelease == "RESULT_RELEASED" && SqlService.MaxRowBytesRows == 16_384,
            "results.rowBytes bounds its range to 16,384 rows, rejects unknown members, and tells a released result from one that never existed: " + string.Join(",", codes) + "," + afterRelease);
    }

    private static void Collectors(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        using (var collector = new ForXmlCollector(store, store.BeginQuery("x"), cap: 10))
        {
            collector.Append("<row a=\"1\"/>");
            collector.Append("<row a=\"2\"/>");
            var builder = new PageBuilder(1, [WireKind.Text]);
            builder.BeginRow();
            var cut = collector.Write(builder);
            builder.CommitRow();
            builder.Seal(out var lengths);
            check(cut && collector.TotalChars == 24 && lengths.Cells is [{ Chars: 24, Bytes: 48 }] && lengths.RowBytes(0) == 48,
                "FOR XML output keeps its whole length, as nvarchar, past the cap it is cut at");
        }
        var text = CellFormat.Vector([1f, 2.5f, -3f, 0.1f], 6, out var truncated, out var length);
        var full = CellFormat.Vector([1f, 2.5f, -3f, 0.1f], 100, out var whole, out var wholeLength);
        check(truncated && !whole && full == "[1,2.5,-3,0.1]" && length == full.Length && wholeLength == full.Length && text.Length <= 6,
            "a cut vector reports the length of its whole text");
        check(SqlClientCollation.Available, "SqlClient still has the column metadata internals collations are read through (SqlClientCollation)");
        // 7.1.1 kept the encoding and code page as fields (encoding, codePage), 7.1.2 as properties (Encoding, CodePage).
        var asField = SqlClientCollation.Member(typeof(OldMeta), "encoding", "Encoding");
        var asProperty = SqlClientCollation.Member(typeof(NewMeta), "encoding", "Encoding");
        check(asField.Type == typeof(Encoding) && asField.Get!(new OldMeta()) == Encoding.UTF8
            && asProperty.Type == typeof(Encoding) && asProperty.Get!(new NewMeta()) == Encoding.UTF8
            && SqlClientCollation.Member(typeof(NewMeta), "missing").Type is null,
            "column collations read the metadata's encoding as a field or as a property, whichever this SqlClient has");
    }

#pragma warning disable CS0414, IDE0051 // read only through reflection
    private sealed class OldMeta { internal Encoding encoding = Encoding.UTF8; }
    private sealed class NewMeta { internal Encoding Encoding { get; } = Encoding.UTF8; }
#pragma warning restore CS0414, IDE0051

    private static bool Throws(Action action)
    {
        try { action(); return false; }
        catch (Exception error) when (error is InvalidOperationException or ArgumentOutOfRangeException) { return true; }
    }
}
