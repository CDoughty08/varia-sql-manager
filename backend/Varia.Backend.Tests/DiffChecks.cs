using System.Globalization;
using System.Text;
using System.Text.Json;
using Varia.Backend;
using Varia.Backend.Protocol;
using Varia.Backend.Results;

namespace Varia.Backend.Tests;

/// <summary>Result diffs (results.diff): rows aligned by a key both results share or by whole rows, the unified order,
/// collation-aware equality with soft differences, the unified result's rows and tones, context, and the host method's
/// checks, budget and lifetime.</summary>
internal static partial class DiffChecks
{
    private static readonly ResultCollation CaseInsensitive = new(1033, 0, 1252, false, 1 | 8 | 16);
    private static readonly ResultColumn[] Columns =
    [
        new("ItemId", "int", "text"), new("Name", "nvarchar", "text", Collation: CaseInsensitive), new("Price", "decimal", "text", Precision: 10, Scale: 2)
    ];
    private static readonly WireKind[] Wires = [WireKind.Text, WireKind.Text, WireKind.Text];

    public static void Run(Action<bool, string> check)
    {
        Keyed(check);
        SqlTextDifferences(check, "varchar", "~0:0 ~1:1 ~2:2 ~3:3", 0);
        if (OperatingSystem.IsWindows())
            SqlTextDifferences(check, "nvarchar", "=0:0 ~1:1 =2:2 =3:3", 3);
        WholeRows(check);
        Context(check);
        CellMemory(check);
        WireMismatch(check);
        SharedPairing(check);
        LinearPairing(check);
        OrdinalCasing(check);
        Rules(check);
        Tones(check);
        Halves(check);
        Sizes(check);
        Host(check);
        Suffix(check);
        Refusals(check);
        LowMemorySteps(check);
        Matches(check);
        RepeatedKeys(check);
        IndexChecks(check);
        LayoutChecks(check);
        AllowanceChecks(check);
        BaselineChecks(check);
    }

    private static void RepeatedKeys(Action<bool, string> check)
    {
        void Verify(long[] left, long[] right)
        {
            static IEnumerable<long> Duplicates(long[] ids) => ids.GroupBy(id => id).Where(group => group.Count() > 1).Select(group => group.Key);
            var duplicates = Duplicates(left).Concat(Duplicates(right)).ToHashSet();
            var flags = ResultDiffer.Repeats(left, right, CancellationToken.None);
            check(flags.Left.SequenceEqual(left.Select(duplicates.Contains)) && flags.Right.SequenceEqual(right.Select(duplicates.Contains)),
                $"both sides flag keys repeated within either side ({left.Length} + {right.Length} rows, {duplicates.Count} repeated keys)");
        }
        Verify([], []);
        Verify([4, 2, 3], [3, 2, 1]);
        Verify([], [7, 7, 7]);
        Verify([0, 12, 9, 12, 0, 9_007_199_254_740_991], [9, 12, 9, 9_007_199_254_740_991]);
        var random = new Random(894);
        Verify([.. Enumerable.Range(0, 2000).Select(_ => (long)random.Next(3000))],
            [.. Enumerable.Range(0, 1000).Select(_ => (long)random.Next(250))]);
    }

    private static ResultSetBuffer Fill(ResultStore store, QueryBudget budget, int index, string?[][] rows, ResultColumn[]? columns = null, string kind = "rows", int batchNumber = 1, int iteration = 1)
    {
        columns ??= Columns;
        var wires = columns.Select(column => column.Wire == "binary" ? WireKind.Binary : WireKind.Text).ToArray();
        var set = store.Open(budget, index, batchNumber, iteration, kind, columns, wires) ?? throw new InvalidOperationException("The result set was not kept.");
        foreach (var row in rows)
        {
            set.CountRow();
            var builder = set.BeginRow()!;
            for (var c = 0; c < row.Length; c++)
            {
                var cell = row[c];
                if (cell is null) builder.AppendNull();
                else if (wires[c] == WireKind.Binary) builder.AppendBinary(Encoding.UTF8.GetBytes(cell));
                else builder.AppendText(cell);
            }
            set.TryCommitRow();
        }
        set.Complete();
        return set;
    }

    /// <summary>Each stored row as its cells joined by "|", NULL as "NULL".</summary>
    private static List<string> Text(ResultSetBuffer set)
    {
        var rows = new List<string>();
        foreach (var page in set.SealedSnapshot())
        {
            var view = PageView.Parse(PinnedPage.Body(page), set.Wires.Count);
            for (var r = 0; r < page.Rows; r++)
            {
                var cells = new string[set.Wires.Count];
                for (var c = 0; c < cells.Length; c++) cells[c] = view.IsNull(c, r) ? "NULL" : Encoding.UTF8.GetString(view.Span(c, r));
                rows.Add(string.Join("|", cells));
            }
        }
        return rows;
    }

    private static string Entries(DiffModel model) => string.Join(" ", model.Entries.Select(entry => entry.Kind switch
    {
        DiffKind.Same => "=",
        DiffKind.Changed => "~",
        DiffKind.Added => "+",
        _ => "-"
    } + (entry.Left < 0 ? "" : entry.Left.ToString(System.Globalization.CultureInfo.InvariantCulture)) + ":" + (entry.Right < 0 ? "" : entry.Right.ToString(System.Globalization.CultureInfo.InvariantCulture))));

    private static (ResultSetBuffer Left, ResultSetBuffer Right) Pair(ResultStore store, string?[][] left, string?[][] right, ResultColumn[]? rightColumns = null,
        ResultColumn[]? leftColumns = null)
    {
        var budget = store.BeginQuery("diff" + Guid.NewGuid());
        return (Fill(store, budget, 0, left, leftColumns), Fill(store, budget, 1, right, rightColumns));
    }

    private static ResultSetBuffer Unified(ResultStore store, ResultSetBuffer left, ResultSetBuffer right, DiffModel model, int context = -1)
    {
        var unified = store.Open(left.Budget, 2, 1, 1, "diff", UnifiedDiff.Columns(right, model), UnifiedDiff.Wires(right, model), lengths: UnifiedDiff.Lengths(right, model))
            ?? throw new InvalidOperationException("The diff was not kept.");
        UnifiedDiff.Write(unified, left, left.SealedSnapshot(), right, right.SealedSnapshot(), model, context, CancellationToken.None);
        return unified;
    }

    /// <summary>A column of one name that holds binary in one result and text in the other is not compared (its cells could
    /// not share the unified result's column) but listed as one-sided; too many shared columns are refused up front.</summary>
    private static void WireMismatch(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        ResultColumn[] binary = [new("ItemId", "int", "text"), new("v", "varbinary(10)", "binary")];
        ResultColumn[] text = [new("ItemId", "int", "text"), new("v", "varchar(10)", "text", Collation: CaseInsensitive)];
        var (left, right) = Pair(store, [["1", "a"], ["2", "b"]], [["1", "a"], ["3", "c"]], text, binary);
        var model = ResultDiffer.Compare(left, left.SealedSnapshot(), right, right.SealedSnapshot(), false, CancellationToken.None);
        string? failure = null;
        try { Unified(store, left, right, model); }
        catch (Exception error) { failure = error.GetType().Name; }
        check(model.Pairs is [(0, 0)] && failure is null, "a column that is binary in one result and text in the other is left out of the comparison, so the diff is written: " + failure);
        using var service = new SqlService(store);
        var diff = (ResultsDiffResult)service.DispatchAsync("results.diff", JsonSerializer.SerializeToElement(new { left = left.ResultId, right = right.ResultId }, HostChecks.Json), HostChecks.Json).GetAwaiter().GetResult()!;
        check(diff.LeftOnly is ["v"] && diff.RightOnly is ["v"] && diff is { Removed: 1, Added: 1, Same: 1 }, "results.diff lists such a column as not compared on both sides");
        var (onlyBinary, onlyText) = Pair(store, [["a"]], [["a"]], [text[1]], [binary[1]]);
        string? message = null;
        try { ResultDiffer.Compare(onlyBinary, onlyBinary.SealedSnapshot(), onlyText, onlyText.SealedSnapshot(), false, CancellationToken.None); }
        catch (RequestException error) { message = error.Message; }
        check(message == "The columns these results share hold binary data in one and text in the other, so they cannot be compared.",
            "results whose only shared column differs in kind say so, rather than that they share no names: " + message);

        var wide = Enumerable.Range(0, ResultDiffer.MaxPairs + 1).Select(i => new ResultColumn("c" + i.ToString(System.Globalization.CultureInfo.InvariantCulture), "int", "text")).ToArray();
        var row = wide.Select(_ => (string?)"1").ToArray();
        var (wideLeft, wideRight) = Pair(store, [row], [row], wide, wide);
        string? code = null;
        try { ResultDiffer.Compare(wideLeft, wideLeft.SealedSnapshot(), wideRight, wideRight.SealedSnapshot(), false, CancellationToken.None); }
        catch (RequestException error) { code = error.Code; }
        check(code == "INVALID_PARAMS", "results sharing more columns than a diff can show are refused with INVALID_PARAMS, not a failure in the store: " + code);
    }

    /// <summary>A shared column's values compare by the first result's type and collation, so rows still match when the second
    /// result's column changed collation or type; values compare themselves, not only their hashes.</summary>
    private static void Rules(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        ResultColumn[] collated = [new("Name", "nvarchar", "text", Collation: CaseInsensitive), new("Qty", "int", "text")];
        ResultColumn[] other = [new("Name", "varchar", "text"), new("Qty", "bigint", "text")];
        // Repeated rows: no key is unique, so whole rows match.
        string?[][] rows = [["apple", "1"], ["apple", "1"], ["pear", "2"]];
        var (left, right) = Pair(store, rows, [["apple", "01"], ["apple", "1"], ["PEAR", "2"]], other, collated);
        var model = ResultDiffer.Compare(left, left.SealedSnapshot(), right, right.SealedSnapshot(), false, CancellationToken.None);
        check(model.KeyPair == -1 && Entries(model) == "=0:0 =1:1 =2:2" && model.Counts().Soft == 1,
            "whole rows match when the second result's column has another collation or type, compared by the first's: " + Entries(model));

        // A type of another kind: the second result's text compares as the first's decimals (its sort kind too), so 1.0 is 1.00.
        ResultColumn[] decimals = [new("Price", "decimal", "text", Precision: 9, Scale: 2)], texts = [new("Price", "nvarchar", "text")];
        var (decimalLeft, textRight) = Pair(store, [["1.0"], ["2.50"]], [["1.00"], ["2.5"]], texts, decimals);
        var byKind = ResultDiffer.Compare(decimalLeft, decimalLeft.SealedSnapshot(), textRight, textRight.SealedSnapshot(), false, CancellationToken.None);
        check(Entries(byKind) == "=0:0 =1:1", "a second result's column of another kind compares by the first's kind, so 1.0 matches 1.00: " + Entries(byKind));

        var budget = store.BeginQuery("same");
        var a = Fill(store, budget, 0, [["Apple ", "2.0"]], [collated[0], new("Price", "decimal", "text")]);
        var b = Fill(store, budget, 1, [["APPLE", "2.00"], ["Apples", "2.01"]], [collated[0], new("Price", "decimal", "text")]);
        var left2 = new CellHasher(a.Columns, a.Wires);
        var right2 = new CellHasher(b.Columns, b.Wires);
        var va = PageView.Parse(PinnedPage.Body(a.SealedSnapshot()[0]), 2);
        var vb = PageView.Parse(PinnedPage.Body(b.SealedSnapshot()[0]), 2);
        check(left2.Same(va, 0, 0, right2, vb, 0, 0) && left2.Same(va, 1, 0, right2, vb, 1, 0) && !left2.Same(va, 0, 0, right2, vb, 0, 1) && !left2.Same(va, 1, 0, right2, vb, 1, 1)
            , "values compare by value (collation, trailing spaces, numeric form), so a hash collision cannot make different values equal");

        // Text that is not a number never equals one, whichever result holds the number: the second result's text compares by
        // the first's exact kind, which once read "" (and "-", ".") as 0.
        ResultColumn[] keyedInts = [new("Id", "int", "text"), new("Qty", "int", "text")], keyedTexts = [new("Id", "int", "text"), new("Qty", "nvarchar", "text", Collation: CaseInsensitive)];
        string Both(string text, bool exact)
        {
            var (intLeft, textRight) = Pair(store, [["1", "0"]], [["1", text]], keyedTexts, keyedInts);
            var forward = ResultDiffer.Compare(intLeft, intLeft.SealedSnapshot(), textRight, textRight.SealedSnapshot(), exact, CancellationToken.None);
            var (textLeft, intRight) = Pair(store, [["1", text]], [["1", "0"]], keyedInts, keyedTexts);
            var backward = ResultDiffer.Compare(textLeft, textLeft.SealedSnapshot(), intRight, intRight.SealedSnapshot(), exact, CancellationToken.None);
            return Entries(forward) + string.Join(",", forward.CellsOf(forward.Entries[0]).ToArray()) + " / " + Entries(backward) + string.Join(",", backward.CellsOf(backward.Entries[0]).ToArray());
        }
        foreach (var exact in new[] { false, true })
        {
            foreach (var text in new[] { "", " ", "  ", "-", ".", "-.", " 0 ", " 0", "+0", "0x0", "O", "abc", "1.2.3", "--1", "0-" })
                check(Both(text, exact) is var both && both == "~0:01 / ~0:01", "integer 0 and the text '" + text + "' differ in both directions" + (exact ? " (Exact)" : "") + ": " + both);
            // Trailing spaces are text's soft difference whichever result holds the text, and a change under Exact.
            check(Both("0 ", exact) is var padded && padded == (exact ? "~0:01 / ~0:01" : "=0:0-2 / =0:0-2"), "integer 0 and the text '0 ' compare alike in both directions" + (exact ? " (Exact)" : "") + ": " + padded);
        }
        var (zeroLeft, zerosRight) = Pair(store, [["1", "0"], ["2", "-1.50"]], [["1", "-0.00"], ["2", "-01.5"]], keyedTexts, keyedInts);
        var numbers = ResultDiffer.Compare(zeroLeft, zeroLeft.SealedSnapshot(), zerosRight, zerosRight.SealedSnapshot(), true, CancellationToken.None);
        check(Entries(numbers) == "=0:0 =1:1", "text that is a number still compares by value against the first's numbers (-0.00 is 0, -01.5 is -1.50): " + Entries(numbers));
        // Whole rows: the empty text's row hashes apart from the 0 row, so neither matches the other.
        var (wholeLeft, wholeRight) = Pair(store, [["0"]], [[""]], [new("Qty", "nvarchar", "text")], [new("Qty", "int", "text")]);
        var whole = ResultDiffer.Compare(wholeLeft, wholeLeft.SealedSnapshot(), wholeRight, wholeRight.SealedSnapshot(), false, CancellationToken.None);
        check(!whole.Entries.Any(entry => entry.Kind == DiffKind.Same), "an empty text row does not match an integer 0 row by whole rows: " + Entries(whole));
        // A padded char key matches the first's decimals by value (its padding a soft difference): the key's hash and the
        // cell comparison agree, so matching by it does not depend on which values were padded.
        var (decimalKeys, charKeys) = Pair(store, [["1.50"], ["2.00"], ["3.10"]], [["2.00   "], ["1.5    "], ["3.1"]], [new("Qty", "nchar", "text", Collation: CaseInsensitive)], [new("Qty", "decimal", "text", Precision: 9, Scale: 2)]);
        var padKeys = ResultDiffer.Compare(decimalKeys, decimalKeys.SealedSnapshot(), charKeys, charKeys.SealedSnapshot(), false, CancellationToken.None);
        check(padKeys.KeyPair == 0 && Entries(padKeys) == "=1:0 =0:1 =2:2" && padKeys.Counts().Soft == 2, "padded char keys match decimals by value, the padding soft: " + Entries(padKeys));
        // Cells hash alike exactly when they compare equal, so a key or whole row matches as its cells compare.
        string[] values = ["0", "0 ", "0.0", "0.0 ", "-0", "00", "", " ", "-", ".", "abc", "abc ", "1.50", "1.5  ", "01.5", "-1.5", "1.5x"];
        var hashed = Fill(store, store.BeginQuery("hashes"), 0, values.Select(value => new string?[] { value }).ToArray(), [new("Qty", "decimal", "text")]);
        var hashes = new CellHasher(hashed.Columns, hashed.Wires);
        var forked = hashes.Fork();
        var page = PageView.Parse(PinnedPage.Body(hashed.SealedSnapshot()[0]), 1);
        var disagree = new List<string>();
        for (var i = 0; i < values.Length; i++)
            for (var j = 0; j < values.Length; j++)
            {
                var same = hashes.Same(page, 0, i, forked, page, 0, j, out var asText);
                if (same != (hashes.CellValue(page, 0, i) == forked.CellValue(page, 0, j))) disagree.Add("'" + values[i] + "'~'" + values[j] + "'");
                var literal = hashes.Literal(0, System.Text.Encoding.UTF8.GetBytes(values[i])) || hashes.Literal(0, System.Text.Encoding.UTF8.GetBytes(values[j]));
                if (asText != literal) disagree.Add("text '" + values[i] + "'~'" + values[j] + "'");
            }
        check(disagree.Count == 0, "exact cells hash alike exactly when they compare equal, and compare as text exactly when one is literal: " + string.Join(" ", disagree.Take(5)));
        // Exact's look-alikes take a padded number's characters in, as its comparison does: the padded row is no look-alike.
        ResultColumn[] wide = [new("Id", "int", "text"), new("A", "int", "text"), new("B", "int", "text"), new("D", "int", "text")];
        ResultColumn[] wideText = [wide[0], wide[1], wide[2], new("D", "nvarchar", "text", Collation: CaseInsensitive)];
        string Possible(DiffModel model) => string.Join(",", model.Possible.OrderBy(item => item.Key).Select(item => item.Key + ">" + item.Value));
        var (lookLeft, lookRight) = Pair(store, [["1", "5", "6", "0"]], [["2", "5", "6", "0 "]], wideText, wide);
        var looks = ResultDiffer.Compare(lookLeft, lookLeft.SealedSnapshot(), lookRight, lookRight.SealedSnapshot(), true, CancellationToken.None);
        var (lookTextLeft, lookIntRight) = Pair(store, [["1", "5", "6", "0 "]], [["2", "5", "6", "0"]], wide, wideText);
        var looksBack = ResultDiffer.Compare(lookTextLeft, lookTextLeft.SealedSnapshot(), lookIntRight, lookIntRight.SealedSnapshot(), true, CancellationToken.None);
        check(Possible(looks) == "" && Possible(looksBack) == "", "Exact pairs look-alikes alike whichever result holds the padded text: " + Possible(looks) + " / " + Possible(looksBack));
        foreach (var (text, valid) in new[] { ("0", true), ("-0", true), ("5.", true), (".5", true), ("-.5", true), ("007", true), ("", false), ("-", false), (".", false), (" 1", false), ("1e3", false) })
            check(CellHasher.NumericParts(System.Text.Encoding.UTF8.GetBytes(text), out _, out _, out _) == valid, "'" + text + "' is " + (valid ? "" : "not ") + "an exact numeric");
    }

    /// <summary>A row that differs in every one of many columns lists each of them in its tone.</summary>
    private static void Tones(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        const int width = 150;
        var columns = new[] { new ResultColumn("ItemId", "int", "text") }.Concat(Enumerable.Range(1, width).Select(i => new ResultColumn("c" + i.ToString(System.Globalization.CultureInfo.InvariantCulture), "int", "text"))).ToArray();
        string?[] Row(string value) => [.. new[] { "1" }.Concat(Enumerable.Repeat(value, width))];
        var (left, right) = Pair(store, [Row("1")], [Row("2")], columns, columns);
        var model = ResultDiffer.Compare(left, left.SealedSnapshot(), right, right.SealedSnapshot(), false, CancellationToken.None);
        var tones = Text(Unified(store, left, right, model)).Select(row => row.Split('|')[^1]).ToArray();
        check(tones is ["changedOld 1-150", "changedNew 1-150"], "a row's tone lists a run of adjacent differing columns as a range: " + string.Join(" / ", tones));
        // Runs of either kind, and a tone too long for what the grid reads of a cell, cut at a whole entry.
        var builder = new StringBuilder();
        check(UnifiedDiff.Tone(builder, "same", [0, 1, ~2, ~3, 5]) == "same 0-1 ~2-3 5", "a soft run is listed apart from a changed one, by pair index (the data column's index)");
        var scattered = Enumerable.Range(0, 2000).Where(c => c % 2 == 0).ToArray();
        var cut = UnifiedDiff.Tone(builder, "removed", scattered);
        var tokens = cut.Split(' ');
        check(cut.Length <= UnifiedDiff.MaxToneChars && UnifiedDiff.MaxToneChars < 512 && tokens[^1] == "…" && tokens[1..^1].All(token => int.TryParse(token, out _))
            && int.Parse(tokens[^2], System.Globalization.CultureInfo.InvariantCulture) == scattered[tokens.Length - 3],
            "a tone longer than the grid reads of a cell stops at a whole entry and ends with an ellipsis: " + cut.Length + " characters");
    }

    /// <summary>When the budget fills, it never does so between a changed row's "−" and "+" rows.</summary>
    private static void Halves(Action<bool, string> check)
    {
        var split = new List<int>();
        string?[][] Rows(string price) => [.. Enumerable.Range(1, 400).Select(i => new[] { i.ToString(System.Globalization.CultureInfo.InvariantCulture), "name " + i.ToString(System.Globalization.CultureInfo.InvariantCulture), price })];
        var big = new ResultStore(1L << 30, 1L << 29);
        var source = big.BeginQuery("source");
        var left = Fill(big, source, 0, Rows("1.00"));
        var right = Fill(big, source, 1, Rows("2.00"));
        var model = ResultDiffer.Compare(left, left.SealedSnapshot(), right, right.SealedSnapshot(), false, CancellationToken.None);
        for (var budget = 24 * 1024; budget <= 96 * 1024; budget += 1024 + 136)
        {
            var store = new ResultStore(budget, budget);
            var query = store.BeginQuery("halves" + budget.ToString(System.Globalization.CultureInfo.InvariantCulture));
            var unified = store.Open(query, 2, 1, 1, "diff", UnifiedDiff.Columns(right, model), UnifiedDiff.Wires(right, model), lengths: UnifiedDiff.Lengths(right, model));
            if (unified is null) continue;
            UnifiedDiff.Write(unified, left, left.SealedSnapshot(), right, right.SealedSnapshot(), model, -1, CancellationToken.None);
            var rows = Text(unified);
            if (rows.Count % 2 != 0 || rows.Where((row, at) => row.Split('|')[^4] == (at % 2 == 0 ? UnifiedDiff.Removed : UnifiedDiff.Added)).Count() != rows.Count) split.Add(budget);
            if (rows.Count < 800 && unified.Truncated == TruncationReason.None) split.Add(-budget);
        }
        check(split.Count == 0, "a full budget stops a diff before a changed row's two halves, never between them, and says it was truncated: " + string.Join(",", split));
    }

    /// <summary>A diff row's bytes (the row-size bar) are its source row's shared values, not its marker, row numbers or tone.</summary>
    private static void Sizes(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        var (left, right) = Pair(store, [["1", "apple", "1.50"], ["2", "pear", "2.00"]], [["1", "apple", "1.75"], ["2", "pear", "2.00"]]);
        var model = ResultDiffer.Compare(left, left.SealedSnapshot(), right, right.SealedSnapshot(), false, CancellationToken.None);
        var unified = Unified(store, left, right, model);
        var bytes = unified.RowBytes(0, 3);
        // Utf16 text, 2 bytes a character: "1" "apple" "1.50" is 10 characters; "2" "pear" "2.00" 9.
        check(bytes is [20, 20, 18], "a diff row's bytes are its shared values' (the source row's), without the marker, row numbers and tone: " + string.Join(",", bytes));
    }

    // SQL_Latin1_General_CP1_CI_AS uses different weights for varchar and nvarchar even with identical collation metadata.
    private static void SqlTextDifferences(Action<bool, string> check, string type, string expected, int soft)
    {
        var sqlCiAs = new ResultCollation(1033, 52, 1252, false, 1 | 8 | 16);
        ResultColumn[] columns = [Columns[0], new("Name", type, "text", Collation: sqlCiAs)];
        var store = new ResultStore(1L << 30, 1L << 29);
        var (left, right) = Pair(store,
            [["1", "m2"], ["2", "ab"], ["3", "ss"], ["4", "ae"]],
            [["1", "m²"], ["2", "a\u00adb"], ["3", "ß"], ["4", "æ"]], columns, columns);
        var compared = ResultDiffer.Compare(left, left.SealedSnapshot(), right, right.SealedSnapshot(), false, CancellationToken.None);
        check(Entries(compared) == expected && compared.Counts() == (soft, 4 - soft, 0, 0, soft),
            $"UI-729: {type} Compare distinguishes changes from collation differences for superscript, soft hyphen, sharp s and ligature: {Entries(compared)}");
        var exact = ResultDiffer.Compare(left, left.SealedSnapshot(), right, right.SealedSnapshot(), true, CancellationToken.None);
        check(Entries(exact) == "~0:0 ~1:1 ~2:2 ~3:3" && exact.Counts() == (0, 4, 0, 0, 0),
            $"UI-729: {type} Exact Compare counts all four spelling differences as changes: {Entries(exact)}");
        if (type == "varchar")
        {
            ResultColumn[] unicode = [columns[0], columns[1] with { DataType = "nvarchar" }];
            var (a, b) = Pair(store, [["1", "?"], ["2", "A"]], [["1", "漢"], ["2", "Ａ"]], unicode, columns);
            var mixed = ResultDiffer.Compare(a, a.SealedSnapshot(), b, b.SealedSnapshot(), false, CancellationToken.None);
            check(mixed.Counts() == (0, 2, 0, 0, 0),
                "UI-729: comparing SQL varchar to Unicode never equates a substitution with its original text");
        }
    }

    /// <summary>A key both results share aligns moved and changed rows; removed rows follow the row they followed; a value
    /// equal only by collation is a soft difference, which leaves its row unchanged, unless Exact.</summary>
    private static void Keyed(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        var (left, right) = Pair(store,
            [["1", "apple", "1.50"], ["2", "pear", "2.00"], ["3", "plum", "3.00"], ["4", "fig", "4.00"], ["6", "lime", "6.00"]],
            [["2", "PEAR", "2.0"], ["1", "apple", "1.75"], ["5", "kiwi", "5.00"], ["4", "fig", NULL], ["6", "lime", "6.00"]]);
        var model = ResultDiffer.Compare(left, left.SealedSnapshot(), right, right.SealedSnapshot(), false, CancellationToken.None);
        check(model.KeyPair == 0 && Entries(model) == "=1:0 -2: ~0:1 +:2 ~3:3 =4:4",
            "rows match by the shared key in the second result's order, a removed row after the row it followed: " + Entries(model));
        check(model.CellsOf(model.Entries[0]).ToArray() is [~1] && model.CellsOf(model.Entries[2]).ToArray() is [2] && model.CellsOf(model.Entries[4]).ToArray() is [2],
            "PEAR and pear differ only by collation (soft), 2.00 and 2.0 are the same number, a price and a NULL differ");
        var (same, changed, added, removed, soft) = model.Counts();
        check(same == 2 && changed == 2 && added == 1 && removed == 1 && soft == 1, "the counts add up");
        var exact = ResultDiffer.Compare(left, left.SealedSnapshot(), right, right.SealedSnapshot(), true, CancellationToken.None);
        check(exact.Entries[0].Kind == DiffKind.Changed && exact.CellsOf(exact.Entries[0]).ToArray() is [1], "Exact compares text character for character");
        var budget = left.Budget;
        var unified = store.Open(budget, 1, 1, 1, "diff", UnifiedDiff.Columns(right, model), UnifiedDiff.Wires(right, model))!;
        UnifiedDiff.Write(unified, left, left.SealedSnapshot(), right, right.SealedSnapshot(), model, -1, CancellationToken.None);
        var rows = Text(unified);
        var expected = new[]
        {
            "2|PEAR|2.0| |2|1|same ~1",
            "3|plum|3.00|−|3|NULL|removed",
            "1|apple|1.50|−|1|2|changedOld 2",
            "1|apple|1.75|+|1|2|changedNew 2",
            "5|kiwi|5.00|+|NULL|3|added",
            "4|fig|4.00|−|4|4|changedOld 2",
            "4|fig|NULL|+|4|4|changedNew 2",
            "6|lime|6.00| |5|5|NULL"
        };
        check(unified.IsComplete && rows.SequenceEqual(expected) && string.Join(",", unified.Columns.Select(column => column.Name)) == "ItemId,Name,Price,Change,Old row,New row,"
            && string.Join(",", unified.Columns.Select(column => column.Role ?? "-")) == "-,-,-,mark,leftRow,rightRow,tone",
            "the unified result shows a change as its old row (−) then its new one (+), each half with both row numbers, the data columns first and the marker, row numbers and tone (cells by pair index) a hidden suffix: " + string.Join(" / ", rows));
    }

    private const string? NULL = null;

    /// <summary>Without a key both results share, whole rows match, the k-th copy with the k-th copy; columns pair by name.</summary>
    private static void WholeRows(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        ResultColumn[] renamed = [new("itemid", "int", "text"), new("Price", "decimal", "text", Precision: 10, Scale: 2), new("Extra", "int", "text")];
        var (left, right) = Pair(store,
            [["1", "a", "1"], ["1", "a", "1"], ["1", "b", "2"]],
            [["1", "1", "9"], ["1", "2", "9"], ["1", "3", "9"]], renamed);
        var model = ResultDiffer.Compare(left, left.SealedSnapshot(), right, right.SealedSnapshot(), false, CancellationToken.None);
        check(model.KeyPair == -1 && model.Pairs is [(0, 0), (2, 1)] && Entries(model) == "=0:0 -1: =2:1 +:2",
            "whole rows (their shared columns, by name) match when no key is unique, copy by copy: " + Entries(model));
    }

    /// <summary>Context keeps that many unchanged rows on each side of a change.</summary>
    private static void Context(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        string?[][] Rows(int changed) => [.. Enumerable.Range(1, 10).Select(i => new[] { i.ToString(System.Globalization.CultureInfo.InvariantCulture), "n", i == changed ? "0" : "1" })];
        var (left, right) = Pair(store, Rows(-1), Rows(5));
        var model = ResultDiffer.Compare(left, left.SealedSnapshot(), right, right.SealedSnapshot(), false, CancellationToken.None);
        var shown = UnifiedDiff.Shown(model, 1);
        check(string.Concat(shown.Select(item => item ? '1' : '0')) == "0001110000" && UnifiedDiff.Shown(model, 0).Count(item => item) == 1 && UnifiedDiff.Shown(model, -1).All(item => item),
            "one row of context shows the rows next to a change; none shows only the change; -1 shows every row");
    }

    /// <summary>Differing cells are charged as they are found, so two results whose every value differs fail with TOO_LARGE
    /// once the budget refuses, instead of holding memory nothing counts.</summary>
    private static void CellMemory(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        var rows = ResultDiffer.CellChunk + 1;
        string?[][] Rows(string price) => [.. Enumerable.Range(1, rows).Select(i => new[] { i.ToString(System.Globalization.CultureInfo.InvariantCulture), "n", price })];
        var (left, right) = Pair(store, Rows("1"), Rows("2"));
        var asked = new List<long>();
        var model = ResultDiffer.Compare(left, left.SealedSnapshot(), right, right.SealedSnapshot(), false, CancellationToken.None, bytes => { asked.Add(bytes); return true; });
        check(model.Cells.Length == rows && asked.Count == 2 && asked.All(bytes => bytes == ResultDiffer.CellChunk * ResultDiffer.CellBytes),
            "a diff charges its differing cells a chunk at a time (" + asked.Count + " chunks for " + model.Cells.Length + " cells)");
        var calls = 0;
        string? code = null;
        try { ResultDiffer.Compare(left, left.SealedSnapshot(), right, right.SealedSnapshot(), false, CancellationToken.None, _ => ++calls < 2); }
        catch (RequestException error) { code = error.Code; }
        check(code == "TOO_LARGE" && calls == 2, "a diff whose differing cells the budget refuses fails with TOO_LARGE");
        check(ResultDiffer.WorkingBytes(10, 10) == 54 * 10 + 16 * 10 + 20 * 20, "a diff reserves its identities, match tables, parts, lookups and entries, written straight into the model");
    }

    /// <summary>tests/fixtures/compare-pairing: ResultDiffer.Pairs gives each case's pairs. The Compare picker's copy of the
    /// rule (src/renderer/src/results/compare-pairing.ts) reads the same cases in tests/compare-pairing.test.ts.</summary>
    private static void SharedPairing(Action<bool, string> check)
    {
        var path = Path.Combine(GoldenText.Repository(), "tests", "fixtures", "compare-pairing", "cases.json");
        var cases = System.Text.Json.Nodes.JsonNode.Parse(File.ReadAllText(path))!["cases"]!.AsArray();
        static ResultColumn[] ColumnsOf(System.Text.Json.Nodes.JsonNode side) =>
            [.. side.AsArray().Select(item => new ResultColumn((string)item!["name"]!, "nvarchar", (string)item["wire"]!, Role: (string?)item["role"]))];
        static WireKind[] WiresOf(ResultColumn[] columns) => [.. columns.Select(column => column.Wire == "binary" ? WireKind.Binary : WireKind.Text)];
        var differences = new List<string>();
        foreach (var item in cases)
        {
            var left = ColumnsOf(item!["left"]!);
            var right = ColumnsOf(item["right"]!);
            var pairs = string.Join(" ", ResultDiffer.Pairs(left, right, WiresOf(left), WiresOf(right)).Select(pair => pair.Left + ":" + pair.Right));
            var expected = string.Join(" ", item["pairs"]!.AsArray().Select(pair => (int)pair![0]! + ":" + (int)pair[1]!));
            if (pairs != expected) differences.Add((string)item["name"]! + " gave [" + pairs + "], not [" + expected + "]");
        }
        check(cases.Count >= 9 && differences.Count == 0, "ResultDiffer.Pairs gives each pairing case in tests/fixtures/compare-pairing: " + string.Join("; ", differences));
    }

    /// <summary>ResultDiffer.Pairs queues the second result's columns by name key and wire: wide results that share few names
    /// pair without a scan per column, and every pairing is the one the first-unused-match scan it replaced gives.</summary>
    private static void LinearPairing(Action<bool, string> check)
    {
        static (int, int)[] Scan(IReadOnlyList<ResultColumn> left, IReadOnlyList<ResultColumn> right, IReadOnlyList<WireKind>? leftWires, IReadOnlyList<WireKind>? rightWires)
        {
            var used = new bool[right.Count];
            var pairs = new List<(int, int)>();
            for (var l = 0; l < left.Count; l++)
            {
                if (ResultTextWriter.Hidden(left[l])) continue;
                for (var r = 0; r < right.Count; r++)
                {
                    if (used[r] || ResultTextWriter.Hidden(right[r]) || !OrdinalNames.Same(left[l].Name, right[r].Name)) continue;
                    if (leftWires is not null && rightWires is not null && leftWires[l] != rightWires[r]) continue;
                    used[r] = true;
                    pairs.Add((l, r));
                    break;
                }
            }
            return [.. pairs];
        }

        static ResultColumn[] Wide(string prefix) =>
            [.. Enumerable.Range(0, 4096).Select(i => new ResultColumn(i == 0 ? "shared" : prefix + i.ToString(CultureInfo.InvariantCulture), "nvarchar", "text"))];
        WireKind[] text = [.. Enumerable.Repeat(WireKind.Text, 4096)];
        check(ResultDiffer.Pairs(Wide("left"), Wide("right"), text, text) is [(0, 0)], "wide results that share one name of 4,096 pair only that column (correctness only, not speed)");

        // KeyOf joins each code point's key, which keys the whole name only if no key leaves its plane or is a surrogate.
        var planes = Enumerable.Range(0, 0x110000).Count(code => OrdinalNames.Key(code) is var key && key != code
            && ((code > 0xFFFF) != (key > 0xFFFF) || code is >= 0xD800 and <= 0xDFFF || key is >= 0xD800 and <= 0xDFFF));
        check(planes == 0, "the casing table keeps each code point in its plane and away from surrogates (" + planes + " do not)");

        string[] parts = ["a", "A", "i", "I", "ı", "İ", "s", "S", "ſ", "k", "K", "K", "é", "É", "\U00010400", "\U00010428", "\uD800", "\uDC00", "σ", "Σ", "ς"];
        string?[] roles = [null, null, null, null, "tone", "old", "mark"];
        var random = new Random(642);
        var differences = new List<string>();
        for (var trial = 0; trial < 20_000 && differences.Count < 5; trial++)
        {
            (ResultColumn[] Columns, WireKind[] Wires) Side()
            {
                var count = random.Next(0, 12);
                var columns = new ResultColumn[count];
                var wires = new WireKind[count];
                for (var i = 0; i < count; i++)
                {
                    var name = string.Concat(Enumerable.Range(0, random.Next(0, 3)).Select(_ => parts[random.Next(parts.Length)]));
                    wires[i] = random.Next(4) == 0 ? WireKind.Binary : WireKind.Text;
                    columns[i] = new ResultColumn(name, "nvarchar", wires[i] == WireKind.Binary ? "binary" : "text", Role: roles[random.Next(roles.Length)]);
                }
                return (columns, wires);
            }
            var (left, leftWires) = Side();
            var (right, rightWires) = Side();
            // Both wire lists, neither, or only one: the scan compared wires only when both were given.
            var wires = random.Next(4);
            WireKind[]? givenLeft = wires is 0 or 1 ? leftWires : null, givenRight = wires is 0 or 2 ? rightWires : null;
            var expected = Scan(left, right, givenLeft, givenRight);
            var actual = ResultDiffer.Pairs(left, right, givenLeft, givenRight);
            if (!expected.SequenceEqual(actual))
                differences.Add("trial " + trial + ": [" + string.Join(" ", actual) + "], not [" + string.Join(" ", expected) + "]");
        }
        check(differences.Count == 0, "ResultDiffer.Pairs pairs 20,000 random column lists as the scan it replaced does: " + string.Join("; ", differences));
    }

    /// <summary>
    /// ResultDiffer.Pairs, the Compare picker and the fake backend compare column names through one fixed table
    /// (src/shared/ordinal-casing.ts, embedded in the backend as OrdinalNames), since OrdinalIgnoreCase follows the operating
    /// system's ICU and so its Unicode version. The table must agree with this runtime wherever the runtime cases the
    /// letter (an older ICU may case fewer), and its keys are final; VARIA_UPDATE_ORDINAL_CASING=1 rewrites it from this runtime's casing: each
    /// code point equal by OrdinalIgnoreCase to its invariant upper case maps to it (ı and ſ keep their own).
    /// </summary>
    private static void OrdinalCasing(Action<bool, string> check)
    {
        var entries = new List<(int Code, int Key)>();
        var disagree = new List<string>();
        for (var code = 0; code <= 0x10FFFF; code++)
        {
            if (code is >= 0xD800 and <= 0xDFFF) continue;
            var text = char.ConvertFromUtf32(code);
            var upper = text.ToUpperInvariant();
            var known = upper != text && upper.Length == text.Length;
            if (known && string.Equals(text, upper, StringComparison.OrdinalIgnoreCase)) entries.Add((code, char.ConvertToUtf32(upper, 0)));
            var key = OrdinalNames.Key(code);
            // A mapping this runtime contradicts. Every key is final (itself unmapped), so a mapping turned round shows on
            // any runtime. Where the runtime upper-cases the letter, the key is that upper case. Where it does not, the
            // mapping stands if the runtime compares the two equal anyway, or the code point is unassigned or a lower- or
            // title-case letter, which a newer ICU than this one may case: only an older ICU is tolerated.
            var category = Rune.GetUnicodeCategory(new Rune(code));
            var contradicted = key != code && (OrdinalNames.Key(key) != key || (known
                ? key != char.ConvertToUtf32(upper, 0) || !string.Equals(text, upper, StringComparison.OrdinalIgnoreCase)
                : !string.Equals(text, char.ConvertFromUtf32(key), StringComparison.OrdinalIgnoreCase) && category is not (UnicodeCategory.OtherNotAssigned or UnicodeCategory.LowercaseLetter or UnicodeCategory.TitlecaseLetter)));
            if (contradicted) disagree.Add(code.ToString("X4", CultureInfo.InvariantCulture));
        }
        var path = Path.Combine(GoldenText.Repository(), "src", "shared", "ordinal-casing.ts");
        var source = File.ReadAllText(path).Replace("\r\n", "\n");
        // Rewriting checks only that it wrote: the embedded copy is the old table until the next build.
        if (Environment.GetEnvironmentVariable("VARIA_UPDATE_ORDINAL_CASING") == "1") { WriteOrdinalCasing(check, path, source, entries); return; }
        // The table read (the embedded copy) is the whole one its generator described in the file: a range lost by an edit,
        // or a line the parser skips, shows here on any runtime. (A runtime that knows more letters is not an error.)
        var described = OrdinalLine(OrdinalNames.Count, OrdinalNames.Checksum);
        check(source.Contains(described, StringComparison.Ordinal), "the column-name casing table read is the whole generated table (" + described.TrimEnd() + ")");
        check(OrdinalNames.Count > 1000 && disagree.Count == 0, "the column-name casing table agrees with this runtime's OrdinalIgnoreCase wherever it knows the letter: " + string.Join(", ", disagree.Take(10)));
        check(OrdinalNames.Same("ItemId", "ITEMID") && !OrdinalNames.Same("ſid", "SID") && !OrdinalNames.Same("ıd", "ID") && OrdinalNames.Same("\U00010428d", "\U00010400D") && !OrdinalNames.Same("\U00010428", "\uD801x"),
            "OrdinalNames compares as the table says: ſ and ı keep their own, a surrogate pair is one code point, a lone surrogate its own");
    }

    private static void WriteOrdinalCasing(Action<bool, string> check, string path, string source, List<(int Code, int Key)> entries)
    {
        // Runs of [first, last, delta, stride]: every stride-th code point from first to last maps to itself plus delta.
        var ranges = new List<(int First, int Last, int Delta, int Stride)>();
        for (var at = 0; at < entries.Count;)
        {
            var (first, key) = entries[at];
            var delta = key - first;
            var stride = at + 1 < entries.Count && entries[at + 1].Key - entries[at + 1].Code == delta && entries[at + 1].Code - first is 1 or 2 ? entries[at + 1].Code - first : 1;
            var last = first;
            at++;
            while (at < entries.Count && entries[at].Code == last + stride && entries[at].Key - entries[at].Code == delta) last = entries[at++].Code;
            ranges.Add((first, last, delta, stride));
        }
        const string Open = "// <generated: DiffChecks.OrdinalCasing>\n", Close = "// </generated>\n";
        var start = source.IndexOf(Open, StringComparison.Ordinal);
        var end = source.IndexOf(Close, StringComparison.Ordinal);
        var hash = 2166136261u;
        foreach (var (code, key) in entries) foreach (var value in new[] { code, key }) { hash ^= (uint)value; hash *= 16777619u; }
        // Numbers in the invariant culture: some cultures write a minus sign JavaScript cannot read.
        var block = new StringBuilder(OrdinalLine(entries.Count, hash)).Append("const ranges: readonly (readonly [number, number, number, number])[] = [\n");
        for (var i = 0; i < ranges.Count; i++)
            block.Append(CultureInfo.InvariantCulture, $"  [{ranges[i].First}, {ranges[i].Last}, {ranges[i].Delta}, {ranges[i].Stride}]").Append(i + 1 < ranges.Count ? ",\n" : "\n");
        block.Append("]\n");
        check(start >= 0 && end > start, "src/shared/ordinal-casing.ts has the generated block VARIA_UPDATE_ORDINAL_CASING=1 rewrites");
        if (start >= 0 && end > start) File.WriteAllText(path, source[..(start + Open.Length)] + block + source[end..]);
    }

    private static string OrdinalLine(int count, uint checksum) => string.Create(CultureInfo.InvariantCulture, $"// {count} code points, FNV-1a {checksum:x8}\n");

    private static void Host(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        using var service = new SqlService(store);
        var (left, right) = Pair(store, [["1", "a", "1"], ["2", "b", "2"]], [["1", "a", "1"], ["2", "B", "3"], ["3", "c", "3"]]);
        T Call<T>(string method, object args) => (T)service.DispatchAsync(method, JsonSerializer.SerializeToElement(args, HostChecks.Json), HostChecks.Json).GetAwaiter().GetResult()!;
        string? Code(string method, object args)
        {
            try { Call<object>(method, args); return null; }
            catch (RequestException error) { return error.Code; }
            catch (JsonException) { return "INVALID_PARAMS"; }
        }
        var before = Held.Bytes(store);
        var diff = Call<ResultsDiffResult>("results.diff", new { left = left.ResultId, right = right.ResultId });
        var stored = store.Find(diff.Descriptor.ResultId);
        check(SqlService.MethodNames.Contains("results.diff") && diff.Match is { Mode: "auto", Columns: ["ItemId"] } && diff is { Same: 1, Changed: 1, Added: 1, Removed: 0, Soft: 1 } && diff.Descriptor.Kind == "diff"
            && diff.Descriptor.State == "complete" && diff.Descriptor.RowsStored == 4 && stored is not null && ReferenceEquals(stored.Budget, left.Budget) && Held.Bytes(store) > before,
            "results.diff stores the unified diff as a complete result of the same query and counts each kind");
        var otherBudget = store.BeginQuery("other");
        var other = Fill(store, otherBudget, 0, [["1", "a", "1"]]);
        var open = store.Open(otherBudget, 1, 1, 1, "rows", Columns, Wires)!;
        ResultColumn[] unrelated = [new("x", "int", "text")];
        var otherPair = Pair(store, [["1", "a", "1"]], [["1"]], unrelated);
        var codes = new[]
        {
            Code("results.diff", new { left = left.ResultId, right = left.ResultId }),
            Code("results.diff", new { left = left.ResultId, right = right.ResultId, context = 101 }),
            Code("results.diff", new { left = left.ResultId, right = 999 }),
            Code("results.diff", new { left = other.ResultId, right = open.ResultId }),
            Code("results.diff", new { left = otherPair.Left.ResultId, right = otherPair.Right.ResultId }),
            Code("results.diff", new { left = left.ResultId, right = diff.Descriptor.ResultId })
        };
        check(string.Join(",", codes) == "INVALID_PARAMS,INVALID_PARAMS,RESULT_NOT_FOUND,RESULT_OPEN,INVALID_PARAMS,INVALID_PARAMS",
            "results.diff checks its results: two different, complete, comparable results of one query: " + string.Join(",", codes));
        var cross = Call<ResultsDiffResult>("results.diff", new { left = left.ResultId, right = other.ResultId, owner = other.ResultId });
        check(cross.Descriptor.Kind == "diff" && ReferenceEquals(store.Find(cross.Descriptor.ResultId)?.Budget, other.Budget),
            "results of different queries can be compared and charge the explicit owner's query budget");
        store.Release(cross.Descriptor.ResultId);
        // Tables only (grouped results PR 16): a pivot, a plan set or a comparison of the same query is refused either way
        // round, before anything is compared, with the sentence that says so.
        var pivot = Fill(store, left.Budget, 7, [["1", "a", "1"]], kind: "pivot");
        var plan = Fill(store, left.Budget, 8, [["1", "a", "1"]], kind: "executionPlan");
        string? Sentence(long l, long r)
        {
            try { Call<object>("results.diff", new { left = l, right = r }); return null; }
            catch (RequestException error) { return error.Code + ": " + error.Message; }
        }
        var notTables = new[] { Sentence(left.ResultId, pivot.ResultId), Sentence(pivot.ResultId, right.ResultId), Sentence(plan.ResultId, right.ResultId), Sentence(left.ResultId, plan.ResultId),
            Sentence(diff.Descriptor.ResultId, right.ResultId) };
        check(notTables.All(text => text == "INVALID_PARAMS: " + SqlService.NotTablesSentence),
            "results.diff compares a query's own result sets only, never a pivot, a plan set or a comparison: " + string.Join(" | ", notTables));
        store.BeginQuery(left.Budget.SessionId);
        check(store.Find(diff.Descriptor.ResultId) is null, "a diff is released with its query's other results");
        var tight = new ResultStore(8192, 8192);
        using var small = new SqlService(tight);
        var budget = tight.BeginQuery("tight");
        var a = tight.Open(budget, 0, 1, 1, "rows", [new("id", "int", "text")], [WireKind.Text])!;
        var b = tight.Open(budget, 1, 1, 1, "rows", [new("id", "int", "text")], [WireKind.Text])!;
        foreach (var set in new[] { a, b })
        {
            // Nearly full, not stopped: a stopped query answers BUDGET_STOPPED instead (Refusals).
            for (var row = 0; row < 10_000 && Held.Bytes(tight) < (set == a ? 3500 : 7000); row++)
            {
                if (set.BeginRow() is not { } builder) break;
                builder.AppendText(row.ToString(System.Globalization.CultureInfo.InvariantCulture));
                if (!set.TryCommitRow()) break;
            }
            set.Complete();
        }
        var used = Held.Bytes(tight);
        string? refused;
        try { small.DispatchAsync("results.diff", JsonSerializer.SerializeToElement(new { left = a.ResultId, right = b.ResultId }, HostChecks.Json), HostChecks.Json).GetAwaiter().GetResult(); refused = null; }
        catch (RequestException error) { refused = error.Code; }
        check(refused == "TOO_LARGE" && budget.Stopped == TruncationReason.None && Held.Bytes(tight) == used, "a diff the budget has no room for answers TOO_LARGE and takes nothing: " + refused + " " + budget.Stopped);
    }

    /// <summary>A diff's hidden suffix (marker, row numbers, tone) is not data: every column input that names it is refused;
    /// Save writes the marker and row numbers first, Copy never; the diff records its inputs, and results.identify tells its
    /// rows apart by entry, (input, row) pairs ordered by input result id, so both halves share one identity, a swap of the
    /// same inputs keeps it, and the halves are not counted as repeated rows.</summary>
    private static void Suffix(Action<bool, string> check)
    {
        check(new[] { "old", "mark", "leftRow", "rightRow", "tone", "hidden" }.All(role => ResultTextWriter.Hidden(new ResultColumn("c", "int", "text", Role: role)))
            && new[] { "xml", "json", "plan", "udt", "vector", null }.All(role => !ResultTextWriter.Hidden(new ResultColumn("c", "nvarchar", "text", Role: role))),
            "the hidden roles are exactly old, mark, leftRow, rightRow, tone and hidden; xml, json, plan, udt and vector columns are data");
        var store = new ResultStore(1L << 30, 1L << 29);
        using var service = new SqlService(store);
        var (left, right) = Pair(store, [["1", "a", "1"], ["2", "b", "2"], ["4", "d", "4"]], [["1", "a", "1"], ["2", "b", "3"], ["3", "c", "3"]]);
        T Call<T>(string method, object args) => (T)service.DispatchAsync(method, JsonSerializer.SerializeToElement(args, HostChecks.Json), HostChecks.Json).GetAwaiter().GetResult()!;
        string? Code(string method, object args)
        {
            try { Call<object>(method, args); return null; }
            catch (RequestException error) { return error.Code; }
        }
        var diff = Call<ResultsDiffResult>("results.diff", new { left = left.ResultId, right = right.ResultId, context = -1 });
        var id = diff.Descriptor.ResultId;
        var set = store.Find(id)!;
        check(set.DiffInputs == (left.ResultId, right.ResultId), "a diff records its two input result ids when written");
        // A compared value at the row limit leaves the hidden marker and tone stored whole after it.
        var (bigLeft, bigRight) = Pair(store, [["1", new string('x', PageBuilder.MaxRowBytes + 10), "1"]], [["1", new string('y', PageBuilder.MaxRowBytes + 10), "1"]]);
        var big = store.Find(Call<ResultsDiffResult>("results.diff", new { left = bigLeft.ResultId, right = bigRight.ResultId, context = -1 }).Descriptor.ResultId)!;
        var suffix = new List<string>();
        foreach (var page in big.SealedSnapshot())
        {
            var view = PageView.Parse(PinnedPage.Body(page), big.Wires.Count);
            for (var r = 0; r < page.Rows; r++)
            {
                var cells = new string[2];
                for (var i = 0; i < 2; i++)
                {
                    var c = i == 0 ? 3 : 6;
                    cells[i] = (view.IsTruncated(c, r) ? "cut " : "") + Encoding.UTF8.GetString(view.Span(c, r));
                }
                suffix.Add(string.Join("|", cells));
            }
        }
        check(suffix.Count == 2 && suffix[0].StartsWith("−|changedOld ", StringComparison.Ordinal) && suffix[1].StartsWith("+|changedNew ", StringComparison.Ordinal) && !suffix.Any(text => text.Contains("cut ", StringComparison.Ordinal)),
            $"a diff row whose data reaches the 8 MiB row limit still stores its marker and tone whole: {string.Join(" / ", suffix)}");
        // The reservation covers the row numbers too: data at the limit, nine-digit numbers and a short tone still fit whole.
        var limit = new PageBuilder(1, [WireKind.Text, WireKind.Text, WireKind.Text, WireKind.Text, WireKind.Text]);
        limit.BeginRow();
        limit.ReserveRowBytes(UnifiedDiff.SuffixBytes("+", "added 2"));
        limit.AppendText(new string('z', PageBuilder.MaxRowBytes));
        limit.ReserveRowBytes(0);
        limit.AppendText("+");
        limit.EndFormatted(CellFormat.WriteInteger(limit.BeginFormatted(), 999_999_999));
        limit.EndFormatted(CellFormat.WriteInteger(limit.BeginFormatted(), 999_999_999));
        limit.AppendText("added 2");
        limit.CommitRow();
        var limited = PageView.Parse(limit.Seal(), 5);
        check(limited.IsTruncated(0, 0) && !limited.IsTruncated(4, 0) && Encoding.UTF8.GetString(limited.Span(4, 0)) == "added 2" && Encoding.UTF8.GetString(limited.Span(1, 0)) == "+",
            "a diff row's reservation leaves room for its marker, both row numbers at their widest and its tone after data at the row limit");
        // Data columns 0-2, then mark 3, leftRow 4, rightRow 5, tone 6.
        var refused = new List<string>();
        foreach (var hidden in new[] { 3, 4, 5, 6 })
        {
            var codes = new[]
            {
                Code("results.view", new { resultId = id, sort = new[] { new { column = hidden, descending = false, mode = "value" } } }),
                Code("results.view", new { resultId = id, sort = Array.Empty<object>(), filters = new[] { new { op = "in", column = hidden, rows = new[] { 0 } } } }),
                Code("results.view", new { resultId = id, sort = Array.Empty<object>(), filters = new[] { new { op = "notIn", column = hidden, rows = new[] { 0 } } } }),
                Code("results.view", new { resultId = id, sort = Array.Empty<object>(), filters = new[] { new { op = "between", column = hidden, rows = new[] { 0, 1 } } } }),
                Code("results.view", new { resultId = id, sort = Array.Empty<object>(), filters = new[] { new { op = "duplicates", columns = new[] { 0, hidden } } } }),
                // No value list 999 exists, so only the column check answers INVALID_PARAMS (the list's would be VIEW_NOT_FOUND).
                Code("results.view", new { resultId = id, sort = Array.Empty<object>(), filters = new[] { new { op = "groups", column = hidden, snapshotId = 999u } } }),
                Code("results.distinct", new { resultId = id, column = hidden }),
                Code("results.profile", new { resultId = id, columns = new[] { hidden } }),
                Code("results.identify", new { resultId = id, by = "column", column = hidden })
            };
            if (codes.Any(code => code != "INVALID_PARAMS")) refused.Add(hidden + ": " + string.Join(",", codes));
        }
        check(refused.Count == 0, "sort keys, filters, duplicates columns, distinct values, profiles and identify refuse a hidden column: " + string.Join(" | ", refused));
        check(Code("results.view", new { resultId = id, sort = new[] { new { column = 2, descending = false, mode = "value" } } }) is null, "a diff's data columns still sort");
        check(new[] { "in", "notIn" }.All(op => Code("results.view", new { resultId = id, sort = Array.Empty<object>(), filters = new[] { new { op, column = 2, rows = new[] { 0 } } } }) is null)
            && Code("results.view", new { resultId = id, sort = Array.Empty<object>(), filters = new[] { new { op = "between", column = 2, rows = new[] { 0, 1 } } } }) is null,
            "a diff's data columns still filter by in, notIn and between, so the hidden refusals above are the columns'");
        check(Code("results.identify", new { resultId = id, by = "column", column = 0 }) == "INVALID_PARAMS", "results.identify refuses by column on a diff: entry identity is its only identity");
        // Outside a diff, where by column is allowed, identify still refuses a hidden (tone) column and takes a data one.
        var toned = Fill(store, left.Budget, 7, [["1", "a", "same"], ["2", "b", "same"]], [Columns[0], Columns[1], new ResultColumn("", "nvarchar(500)", "text", Role: "tone")]);
        check(Code("results.identify", new { resultId = toned.ResultId, by = "column", column = 2 }) == "INVALID_PARAMS" && Code("results.identify", new { resultId = toned.ResultId, by = "column", column = 0 }) is null,
            "results.identify by column refuses a toned result's hidden tone column and takes its data column");
        var auto = Call<ResultsIdentifyResult>("results.identify", new { resultId = id, by = "auto" });
        var ids = Call<ResultsRowIdsResult>("results.rowIds", new { resultId = id, firstRow = 0, count = 16 }).Ids;
        // Rows: =1, ~2 (− and +), −4 (after the row it followed), +3.
        check(auto is { Column: -1, Unique: true, Rows: 5 } && ids.Length == 5 && ids[1] == ids[2] && ids.Distinct().Count() == 4,
            "a diff's auto identity is per entry (column -1): both halves of a changed entry share it, and they are not counted as repeated rows: " + string.Join(",", ids));
        check(ids[1] == RowIdentity.EntryId(left.ResultId, 2, right.ResultId, 2) && ids[3] == RowIdentity.EntryId(left.ResultId, 3, right.ResultId, 0),
            "an entry's identity hashes its (input, row) pairs, the lower input id first");
        var swapped = Call<ResultsDiffResult>("results.diff", new { left = right.ResultId, right = left.ResultId, context = -1 });
        Call<ResultsIdentifyResult>("results.identify", new { resultId = swapped.Descriptor.ResultId, by = "row" });
        var swappedIds = Call<ResultsRowIdsResult>("results.rowIds", new { resultId = swapped.Descriptor.ResultId, firstRow = 0, count = 16 }).Ids;
        check(swappedIds.Order().Distinct().SequenceEqual(ids.Order().Distinct()), "an entry keeps its identity when the inputs are swapped (row identity too), so a highlight stays on one entry");
        var changes = Call<ResultsDiffResult>("results.diff", new { left = left.ResultId, right = right.ResultId, context = 0 });
        Call<ResultsIdentifyResult>("results.identify", new { resultId = changes.Descriptor.ResultId, by = "auto" });
        var changeIds = Call<ResultsRowIdsResult>("results.rowIds", new { resultId = changes.Descriptor.ResultId, firstRow = 0, count = 16 }).Ids;
        check(changeIds.All(ids.Contains) && changeIds.Length == 4, "an entry keeps its identity with less context");

        var folder = Directory.CreateTempSubdirectory("varia-diff-save");
        try
        {
            var jobs = new ResultJobs(store);
            var path = Path.Combine(folder.FullName, "diff.csv");
            jobs.ExportAsync(new ResultsExportArgs(id, path, "csv", true, "empty", Guid.NewGuid().ToString("N")), null).GetAwaiter().GetResult();
            var lines = File.ReadAllLines(path);
            check(lines.Length == 6 && lines[0] == "Change,Old row,New row,ItemId,Name,Price" && lines[2] == "−,2,2,2,b,2" && lines[3] == "+,2,2,2,b,3" && lines[4] == "−,3,,4,d,4" && lines[5] == "+,,3,3,c,3",
                "Save of a diff writes Change, Old row and New row first, decided by the backend: " + string.Join(" / ", lines));
            string? transposed;
            try { jobs.ExportAsync(new ResultsExportArgs(id, path, "csv", true, "empty", Guid.NewGuid().ToString("N"), Transposed: true), null).GetAwaiter().GetResult(); transposed = null; }
            catch (RequestException error) { transposed = error.Code; }
            check(transposed == "INVALID_PARAMS", "a transposed export of a diff is refused");
            var copied = Encoding.UTF8.GetString(TextChecks.Copy(jobs, new ResultsCopyArgs(id, [new([[0, 4]], [[0, 6]])], true, "lf", 1 << 20)).GetAwaiter().GetResult().Text);
            check(copied.StartsWith("ItemId\tName\tPrice\n1\ta\t1\n", StringComparison.Ordinal) && !copied.Contains('−') && !copied.Contains("added", StringComparison.Ordinal),
                "Copy of a diff writes shown values only, never the marker, row numbers or tone: " + copied.Replace("\n", " / ", StringComparison.Ordinal));
        }
        finally { folder.Delete(true); }
    }

    /// <summary>A diff is a derived set, stored whole or not at all: one the budget or low system memory cuts short is refused
    /// and leaves its query able to store another; a query that stopped storing answers BUDGET_STOPPED; a source released
    /// while it was compared ends the diff.</summary>
    private static void Refusals(Action<bool, string> check)
    {
        static string?[][] Rows(int count, string price, int pad = 0) => [.. Enumerable.Range(1, count).Select(i => new[] { i.ToString(System.Globalization.CultureInfo.InvariantCulture), new string('n', pad) + i.ToString(System.Globalization.CultureInfo.InvariantCulture), price })];
        static string? Message(SqlService service, ResultSetBuffer left, ResultSetBuffer right, int context = -1)
        {
            try { service.DispatchAsync("results.diff", JsonSerializer.SerializeToElement(new { left = left.ResultId, right = right.ResultId, context }, HostChecks.Json), HostChecks.Json).GetAwaiter().GetResult(); return null; }
            catch (RequestException error) { return error.Code + ": " + error.Message; }
        }
        const string tooLarge = "TOO_LARGE: There is not enough result memory to show the differences. Close other results and try again.";

        // The budget runs out part-way: the sources, the alignment and about half the diff's rows fit.
        // Measured and run raw (the budget cutting a diff short, not pages): packed, the writer's rooms would take part of
        // the room this sizes for rows (FusedReadChecks covers a writer refused its rooms).
        var roomy = new ResultStore(1L << 30, 1L << 29) { Packing = PagePacking.Off };
        Pair(roomy, Rows(400, "1.00", 200), Rows(400, "2.00", 200));
        var sources = Held.Bytes(roomy);
        var working = ResultDiffer.WorkingBytes(400, 400) + ResultDiffer.CellChunk * ResultDiffer.CellBytes;
        var store = new ResultStore(1L << 30, sources + working + sources / 2) { Packing = PagePacking.Off };
        using (var service = new SqlService(store))
        {
            var (left, right) = Pair(store, Rows(400, "1.00", 200), Rows(400, "2.00", 200));
            var used = Held.Bytes(store);
            // What the writer leaves under this budget: some of the rows, which results.diff must not answer with.
            var model = ResultDiffer.Compare(left, left.SealedSnapshot(), right, right.SealedSnapshot(), false, CancellationToken.None);
            var reserved = store.TryReserve(left.Budget, working, false, out _);
            var part = store.Open(left.Budget, 2, 1, 1, "diff", UnifiedDiff.Columns(right, model), UnifiedDiff.Wires(right, model), lengths: UnifiedDiff.Lengths(right, model), derived: true)!;
            UnifiedDiff.Write(part, left, left.SealedSnapshot(), right, right.SealedSnapshot(), model, -1, CancellationToken.None);
            var written = part.Describe();
            store.Release(part.ResultId);
            if (reserved) store.Return(left.Budget, working);
            var refused = Message(service, left, right);
            check(written is { RowsStored: > 0 and < 800 } && written.RowsStored < written.RowsRead && refused == "DIFF_ROWS_TOO_LARGE: " + SqlService.DiffRowsTooLarge && Held.Bytes(store) == used && left.Budget.Stopped == TruncationReason.None,
                $"a diff of all rows the budget cuts short is refused whole as too many rows (DIFF_ROWS_TOO_LARGE), releases what it stored and leaves its query's budget open: {written.RowsStored}/{written.RowsRead} {refused} {Held.Bytes(store) - used} {left.Budget.Stopped}");
            // Every row changed: Changes only stores the same rows, and its refusal offers nothing smaller.
            var changesOnly = Message(service, left, right, context: 0);
            check(changesOnly == tooLarge && Held.Bytes(store) == used, "the same refusal of a Changes only diff (context 0) stays TOO_LARGE: " + changesOnly);
        }

        // Low system memory: the diff's first page seals after 64 rows.
        var low = false;
        // The probe runs at every page seal: what happens to the query while a diff's first page is sealed.
        Action? sealing = null;
        var probed = new ResultStore(1L << 30, 1L << 29, () =>
        {
            var action = sealing;
            sealing = null;
            action?.Invoke();
            return (low ? 100 : 0, 50);
        });
        using (var service = new SqlService(probed))
        {
            var written = Pair(probed, Rows(100, "1.00"), Rows(100, "2.00"));
            var before = Held.Bytes(probed);
            sealing = () => written.Left.Budget.Stop(TruncationReason.QueryBudget);
            var cut = Message(service, written.Left, written.Right);
            check(sealing is null && cut == "BUDGET_STOPPED: " + SqlService.BudgetStoppedFull && Held.Bytes(probed) == before,
                $"a diff whose query stops storing while it is written answers BUDGET_STOPPED and keeps nothing: {cut} {Held.Bytes(probed) - before}");

            var (left, right) = Pair(probed, Rows(100, "1.00"), Rows(100, "2.00"));
            var few = Pair(probed, Rows(2, "1.00"), Rows(2, "2.00"));
            var used = Held.Bytes(probed);
            low = true;
            var pressed = Message(service, left, right);
            check(pressed == "TOO_LARGE: " + SqlService.LowMemory && pressed != tooLarge && left.Budget.Stopped == TruncationReason.None && Held.Bytes(probed) == used,
                $"a diff cut short by low system memory is refused whole, saying the computer is low on memory, and leaves its query's budget open: {pressed} {left.Budget.Stopped} {Held.Bytes(probed) - used}");
            var whole = (ResultsDiffResult)service.DispatchAsync("results.diff", JsonSerializer.SerializeToElement(new { left = few.Left.ResultId, right = few.Right.ResultId }, HostChecks.Json), HostChecks.Json).GetAwaiter().GetResult()!;
            check(whole.Descriptor is { RowsStored: 4, Truncated: null, State: "complete" } && few.Left.Budget.Stopped == TruncationReason.None,
                $"a diff whose last page is sealed under low system memory is kept whole and not marked truncated: {whole.Descriptor.RowsStored} {whole.Descriptor.Truncated}");
            low = false;
            var again = Message(service, left, right);
            check(again is null, "the same diff is stored once memory is free again: " + again);
            left.Budget.Stop(TruncationReason.SystemMemory);
            few.Left.Budget.Stop(TruncationReason.GlobalBudget);
            var lowMemory = Message(service, left, right);
            var filled = Message(service, few.Left, few.Right);
            check(lowMemory == "BUDGET_STOPPED: The computer was low on memory while this query ran, so it can store nothing more. Run the query again." && filled == "BUDGET_STOPPED: The result memory filled while this query ran, so it can store nothing more. Close other results, then run the query again.",
                $"a diff of a query that stopped storing answers BUDGET_STOPPED with why: {lowMemory} / {filled}");
        }

        // A source released while it was compared: the diff ends rather than describe results that are gone.
        var open = new ResultStore(1L << 30, 1L << 29);
        using (var service = new SqlService(open))
        {
            (Tripwire Columns, ResultSetBuffer Left, ResultSetBuffer Right) Wired(string session)
            {
                var budget = open.BeginQuery(session);
                var columns = new Tripwire(Columns) { Within = nameof(ResultDiffer) };
                var left = open.Open(budget, 0, 1, 1, "rows", columns, Wires)!;
                left.CountRow();
                var builder = left.BeginRow()!;
                foreach (var cell in new[] { "1", "a", "1.00" }) builder.AppendText(cell);
                left.TryCommitRow();
                left.Complete();
                return (columns, left, Fill(open, budget, 1, [["1", "a", "2.00"]]));
            }
            var gone = Wired("released");
            var count = open.Count;
            gone.Columns.OnRead = () => open.Release(gone.Left.ResultId);
            var released = Message(service, gone.Left, gone.Right);
            check(gone.Columns.OnRead is null && released == "RESULT_RELEASED: These results were closed. Execute the query again to see them." && open.Count == count - 1,
                $"a diff whose source is released while it is compared answers RESULT_RELEASED and stores nothing: {released} {open.Count - count}");
            // The sources are complete, but their query may still be reading later sets: one that stops storing while they
            // are compared is why the diff was not kept, not the memory left.
            var stopping = Wired("stopping");
            var used = Held.Bytes(open);
            stopping.Columns.OnRead = () => stopping.Left.Budget.Stop(TruncationReason.SystemMemory);
            var during = Message(service, stopping.Left, stopping.Right);
            check(stopping.Columns.OnRead is null && during == "BUDGET_STOPPED: " + SqlService.BudgetStoppedLowMemory && Held.Bytes(open) == used,
                $"a diff whose query stops storing while it is compared answers BUDGET_STOPPED and keeps nothing: {during} {Held.Bytes(open) - used}");
            // The same while it compares, with the budget full: the differing cells are refused their memory.
            var filling = Wired("filling");
            used = Held.Bytes(open);
            long taken = 0;
            filling.Columns.OnRead = () =>
            {
                taken = open.QueryBytes - filling.Left.Budget.UsedBytes;
                open.TryReserve(filling.Left.Budget, taken, false, out _);
                filling.Left.Budget.Stop(TruncationReason.QueryBudget);
            };
            var cells = Message(service, filling.Left, filling.Right);
            open.Return(filling.Left.Budget, taken);
            check(filling.Columns.OnRead is null && taken > 0 && cells == "BUDGET_STOPPED: " + SqlService.BudgetStoppedFull && Held.Bytes(open) == used,
                $"a diff refused memory for its differing cells because its query filled the budget answers BUDGET_STOPPED: {cells} {Held.Bytes(open) - used}");
        }
    }

    /// <summary>The differing cells are charged in steps that ask the system's memory load (WorkSteps): under high load a
    /// refused step says the computer is low on memory, not that the result memory is full, and returns what it took.</summary>
    private static void LowMemorySteps(Action<bool, string> check)
    {
        var high = false;
        ResultStore Store(long mark) => new(1L << 30, 1L << 29, () => (high ? 100 : 0, 50)) { Packing = PagePacking.Off, WorkStepBytes = mark };
        string?[][] Rows(string price) => [.. Enumerable.Range(1, 2).Select(i => new[] { i.ToString(CultureInfo.InvariantCulture), "n", price })];
        string? Diffed(long mark)
        {
            var store = Store(mark);
            using var service = new SqlService(store);
            high = false;
            var (left, right) = Pair(store, Rows("1.00"), Rows("2.00"));
            var before = Held.Bytes(store);
            high = true;
            try { service.DispatchAsync("results.diff", JsonSerializer.SerializeToElement(new { left = left.ResultId, right = right.ResultId, context = -1 }, HostChecks.Json), HostChecks.Json).GetAwaiter().GetResult(); return "kept"; }
            catch (RequestException error) { return error.Code + ": " + error.Message + (Held.Bytes(store) == before && left.Budget.Stopped == TruncationReason.None ? "" : " (memory kept or budget stopped)"); }
            finally { high = false; }
        }
        // Under the default mark two rows' cells never ask, and their one page is the last, kept whole: the diff is kept.
        var kept = Diffed(ResultStore.WorkCheckBytes);
        var refused = Diffed(1);
        check(kept == "kept" && refused == "TOO_LARGE: " + SqlService.LowMemory,
            $"a diff whose cells pass a load reading under high memory load is refused, saying the computer is low on memory, and returns what it took: {kept} / {refused}");
    }
}
