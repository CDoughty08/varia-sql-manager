using Varia.Backend.Results;

namespace Varia.Backend.Tests;

/// <summary>Float and real values whose display text is the same (1E0 and 1.0000000000000002E0 both show as 1; a real
/// shows 7 digits) stay apart in every operation on a stored result: the page keeps the display text, and the exact value
/// beside it (PageLengths.TryExact) orders, filters, groups, compares and profiles them, while text cells that read back as
/// their value keep no entry.</summary>
internal static class FloatExactChecks
{
    private const double Low = 1d, High = 1.0000000000000002d;
    private static readonly float RealLow = 0.1f, RealHigh = MathF.BitIncrement(0.1f);

    private static readonly ResultColumn[] Columns = [new("Id", "int", "text"), new("F", "float", "text"), new("R", "real", "text")];
    private static int fills;

    public static void Run(Action<bool, string> check)
    {
        Builder(check);
        Dense(check);
        Operations(check);
        Comparison(check);
        Derived(check);
    }

    /// <summary>A result of the given columns, each row written by its own action.</summary>
    private static ResultSetBuffer FillRows(ResultStore store, QueryBudget budget, ResultColumn[] columns, params Action<PageBuilder>[] rows)
    {
        var set = store.Open(budget, Interlocked.Increment(ref fills), 1, 1, "rows", columns, [.. columns.Select(_ => WireKind.Text)]) ?? throw new InvalidOperationException("The result set was not kept.");
        foreach (var row in rows)
        {
            set.CountRow();
            row(set.BeginRow()!);
            set.TryCommitRow();
        }
        set.Complete();
        return set;
    }

    internal static IEnumerable<ExactValue> Entries(StoredPage page, int columns)
    {
        for (var row = 0; row < page.Rows; row++)
            for (var column = 0; column < columns; column++)
                if (page.Lengths.TryExact(row, column, out var value)) yield return new(row, column, value);
    }

    private static List<(long Row, int Column, double Value)> Exacts(ResultSetBuffer set) =>
        [.. set.SealedSnapshot().SelectMany(page => Entries(page, set.Columns.Count).Select(exact => (page.FirstRow + exact.Row, exact.Column, exact.Value)))];

    private static string Distinct(ResultSetBuffer set, int column, string? search = null) =>
        string.Join(",", ViewSorter.DistinctValues(set, set.SealedSnapshot(), null, column, set.IsComplete, CancellationToken.None)
            .Read(DistinctOrder.Value, 0, 20, search, CancellationToken.None).Values.Select(value => value.Text + "×" + value.Count));

    /// <summary>Rows of (Id, F, R); a NaN float or real stands for NULL.</summary>
    private static ResultSetBuffer Fill(ResultStore store, QueryBudget budget, (int Id, double F, float R)[] rows)
    {
        var set = store.Open(budget, Interlocked.Increment(ref fills), 1, 1, "rows", Columns, [.. Columns.Select(_ => WireKind.Text)]) ?? throw new InvalidOperationException("The result set was not kept.");
        foreach (var (id, f, r) in rows)
        {
            set.CountRow();
            var builder = set.BeginRow()!;
            builder.AppendText(id.ToString(System.Globalization.CultureInfo.InvariantCulture));
            if (double.IsNaN(f)) builder.AppendNull(); else builder.AppendFloat(f);
            if (float.IsNaN(r)) builder.AppendNull(); else builder.AppendReal(r);
            set.TryCommitRow();
        }
        set.Complete();
        return set;
    }

    private static string Text(PageView view, int column, int row) => System.Text.Encoding.UTF8.GetString(view.Span(column, row));

    private static void Builder(Action<bool, string> check)
    {
        check(CellText(High) == "1" && CellText(Low) == "1" && RealText(RealHigh) == "0.1" && RealText(RealLow) == "0.1",
            "the near-equal floats and reals the checks use show the same display text");
        var builder = new PageBuilder(1, [WireKind.Text, WireKind.Text]);
        builder.BeginRow();
        builder.AppendFloat(Low);
        builder.AppendFloat(0.1 + 0.2);
        builder.CommitRow();
        builder.BeginRow();
        builder.AppendFloat(High);
        builder.AppendReal(RealHigh);
        var open = builder.OpenRowLengthBytes;
        builder.AbortRow();
        builder.BeginRow();
        builder.AppendReal(RealLow);
        builder.AppendReal(RealHigh);
        builder.CommitRow();
        var page = builder.Seal(out var lengths);
        var view = PageView.Parse(page, 2).With(lengths);
        check(Text(view, 0, 0) == "1" && Text(view, 1, 0) == "0.3" && Text(view, 1, 1) == "0.1",
            "a float or real cell still holds its display text (15 or 7 significant digits)");
        check(lengths.ExactCount == 2 && !view.TryExact(0, 0, out _) && view.TryExact(1, 0, out var sum) && sum == 0.1 + 0.2
            && !view.TryExact(0, 1, out _) && view.TryExact(1, 1, out var real) && (float)real == RealHigh,
            "only cells whose text reads back as another value keep their exact value, and an aborted row keeps none");
        check(open == 4 + 2 * PageLengths.ExactBytes && lengths.MemoryBytes == PageLengths.Overhead + 24 + 2 * PageLengths.ExactBytes,
            "the exact values are charged with the page's lengths sidecar, and an open row's are counted before it commits");
        check(!PageView.Parse(page, 2).TryExact(1, 0, out _), "a view without its page's sidecar reads only text");
        // JSON export writes a finite round-trippable number for double.MaxValue / -double.MaxValue from page exacts, and KeepsValue rejects overflowing G15 text.
        var boundsBuilder = new PageBuilder(1, [WireKind.Text]);
        boundsBuilder.BeginRow(); boundsBuilder.AppendFloat(double.MaxValue); boundsBuilder.CommitRow();
        boundsBuilder.BeginRow(); boundsBuilder.AppendFloat(-double.MaxValue); boundsBuilder.CommitRow();
        var boundsPage = boundsBuilder.Seal(out var boundsLengths);
        var boundsView = PageView.Parse(boundsPage, 1).With(boundsLengths);
        var jsonOut = new System.Buffers.ArrayBufferWriter<byte>();
        var writer = new ResultTextWriter(jsonOut, new TextOptions(TextFormat.Json, true, true, false, false, false), [new ResultColumn("v", "float", "text")]);
        writer.Begin(); writer.Row(boundsView, 0, [0]); writer.Row(boundsView, 1, [0]); writer.End();
        using var jsonDoc = System.Text.Json.JsonDocument.Parse(jsonOut.WrittenMemory);
        var parsedMax = jsonDoc.RootElement[0].GetProperty("v").GetDouble();
        var parsedMin = jsonDoc.RootElement[1].GetProperty("v").GetDouble();
        check(double.IsFinite(parsedMax) && parsedMax == double.MaxValue && double.IsFinite(parsedMin) && parsedMin == -double.MaxValue
            && !ResultTextWriter.KeepsValue("1.79769313486232E+308"u8) && !ResultTextWriter.KeepsValue("-1.79769313486232E+308"u8),
            "JSON export writes round-trippable finite doubles for double.MaxValue and -double.MaxValue and KeepsValue refuses overflowing G15 bounds");
        // real (float32) exact values export as float32 without float64 widening artifacts (0.10000001f -> 0.10000001, not 0.10000000894069672).
        var realOut = new System.Buffers.ArrayBufferWriter<byte>();
        var realWriter = new ResultTextWriter(realOut, new TextOptions(TextFormat.Json, true, true, false, false, false), [new ResultColumn("a", "float", "text"), new ResultColumn("b", "real", "text")]);
        realWriter.Begin(); realWriter.Row(view, 1, [1]); realWriter.End();
        var realJson = System.Text.Encoding.UTF8.GetString(realOut.WrittenSpan);
        check(realJson.Contains("0.10000001", StringComparison.Ordinal) && !realJson.Contains("0.1000000089", StringComparison.Ordinal),
            "JSON export writes exact real values as float32 without float64 widening artifacts: " + realJson);
        // Sorted/filtered view pages preserve exact float values so JSON export through a view also round-trips double.MaxValue.
        var closeValues = new PageBuilder(1, [WireKind.Text]);
        foreach (var d in new[] { Low, High, Low })
        {
            closeValues.BeginRow();
            closeValues.AppendFloat(d);
            closeValues.CommitRow();
        }
        var body = closeValues.Seal(out var valueLengths);
        var values = PageView.Parse(body, 1).With(valueLengths);
        foreach (var format in new[] { "sqlIn", "sqlInsert" })
        {
            var buffer = new System.Buffers.ArrayBufferWriter<byte>();
            var sql = new ResultTextWriter(buffer, TextOptions.Copy(false, false, format, tableName: "T", distinct: format == "sqlIn"),
                [new ResultColumn("v", "float", "text")]);
            sql.Begin();
            sql.Header([0]);
            for (var r = 0; r < 3; r++) sql.Row(values, r, [0]);
            sql.End();
            var text = System.Text.Encoding.UTF8.GetString(buffer.WrittenSpan);
            check(format == "sqlIn" ? text == "IN (1, 1.0000000000000002)" : text.Contains("(1.0000000000000002)", StringComparison.Ordinal),
                format + " preserves distinct floating point values that share display text");
        }

        var viewStore = new ResultStore(1L << 30, 1L << 29);
        var floatSet = Fill(viewStore, viewStore.BeginQuery("view-float"), [(1, double.MaxValue, RealHigh), (2, -double.MaxValue, RealLow)]);
        var sortedView = viewStore.AddView(floatSet, [0, 1], [], false, true, 0, null);
        var viewOut = new System.Buffers.ArrayBufferWriter<byte>();
        var viewWriter = new ResultTextWriter(viewOut, new TextOptions(TextFormat.Json, true, true, false, false, false), floatSet.Columns);
        viewWriter.Begin();
        var viewLengthsRows = 0;
        foreach (var stored in ViewPages.Stored(sortedView, 0, 2))
        {
            viewLengthsRows += stored.Lengths.Rows;
            var pv = PageView.Parse(stored.Body(), floatSet.Columns.Count).With(stored.Lengths);
            for (var r = 0; r < stored.Rows; r++) viewWriter.Row(pv, r, [1]);
        }
        viewWriter.End();
        using var viewJson = System.Text.Json.JsonDocument.Parse(viewOut.WrittenMemory);
        check(viewLengthsRows == 0 && viewJson.RootElement[0].GetProperty("F").GetDouble() == double.MaxValue && viewJson.RootElement[1].GetProperty("F").GetDouble() == -double.MaxValue,
            "JSON export through a sorted/filtered view preserves exact finite doubles without attaching zeroed rowBytes: " + System.Text.Encoding.UTF8.GetString(viewOut.WrittenSpan));
    }

    private static void Dense(Action<bool, string> check)
    {
        const int rows = 513;
        var store = new ResultStore(1L << 30, 1L << 29);
        var budget = store.BeginQuery("dense");
        var set = Fill(store, budget, [.. Enumerable.Range(0, rows).Select(i =>
            (i, i % 7 == 0 ? Low : High, i % 31 == 0 ? RealHigh : RealLow))]);
        var pages = set.SealedSnapshot();
        var entries = Exacts(set);
        static IEnumerable<(long, int, double)> Expected(IEnumerable<int> order) => order.SelectMany((i, position) =>
            new[] { ((long)position, 1, High), ((long)position, 2, (double)RealHigh) }
            .Where(e => e.Item2 == 1 ? i % 7 != 0 : i % 31 == 0));
        var charged = pages.Sum(p => p.Lengths.MemoryBytes);
        check(entries.SequenceEqual(Expected(Enumerable.Range(0, rows))) && charged < entries.Count * PageLengths.ExactBytes * 0.8,
            $"dense and sparse exact columns share a page and preserve every exception at lower cost ({charged} bytes)");
        var sorted = ViewSorter.Sort(set, pages, [new(1, false, SortMode.Value)], CancellationToken.None);
        check(sorted.Order.SequenceEqual(Enumerable.Range(0, rows).OrderBy(i => i % 7 != 0)),
            "a dense float column sorts by the original values despite identical display text");
        var view = store.AddView(set, sorted.Order, [], false, true, 0, null);
        var exact = ViewPages.Stored(view, 0, rows).ToArray();
        var reordered = exact.SelectMany(p => Entries(p, 3).Select(e => (p.FirstRow + e.Row, e.Column, e.Value)));
        check(exact.All(p => p.Lengths.Rows == 0) && reordered.SequenceEqual(Expected(sorted.Order)),
            "a view carries dense and sparse exact values through reordering without attaching row sizes");
        store.ReleaseAll();
        check(store.UsedBytes == 0 && budget.UsedBytes == 0, "dense float storage returns its full charge on release");

        // At 40 exceptions the sparse payload alone is cheaper, but its array header tips the balance.
        var boundary = Enumerable.Range(0, 40).Select(i => new ExactValue(i, 0, High)).ToArray();
        check(new PageExacts(boundary.AsSpan(0, 39), 64, 1).Bytes == 24 + 39 * 16
            && new PageExacts(boundary, 64, 1).Bytes == 128 + 520,
            "the dense threshold includes both the sparse array header and the column map");
        var marginal = Enumerable.Range(0, 128).Where(i => i % 2 == 0 || i < 64)
            .Select(i => new ExactValue(i / 2, i % 2, i)).ToArray();
        var both = new PageExacts(marginal, 64, 2);
        check(both.Bytes == 128 + 2 * 520 && both.TryGet(31, 1, out var end) && end == 63 && !both.TryGet(32, 1, out _),
            "moving the last column to dense storage can save the sparse header even at half occupancy");

        const int width = PageBuilder.MaxColumns;
        var wide = Enumerable.Range(0, 12 * width).Select(i => new ExactValue(i / width, i % width, i)).ToArray();
        var (single, singleBytes, _) = IdentityChecks.LeastAllocated(() => new PageExacts(wide.AsSpan(0, width), 1, width), tries: 3);
        // Leave room for allocation counter noise while still detecting a 16 KiB counts array.
        check(single.Count == width && singleBytes < width * PageLengths.ExactBytes + 12 * 1024,
            $"one wide row skips the per-column scratch array ({singleBytes} bytes)");
        var (widePage, allocated, _) = IdentityChecks.LeastAllocated(() => new PageExacts(wide, 12, width), tries: 3);
        check(widePage.Bytes < wide.Length * 12 && allocated < wide.Length * 12
            && wide.All(e => widePage.TryGet(e.Row, e.Column, out var v) && v == e.Value)
            && !widePage.TryGet(12, 0, out _) && !widePage.TryGet(0, width, out _),
            $"a wide page shares dense storage across columns without crossing slot boundaries ({allocated} bytes)");

        var builder = new PageBuilder(1, [WireKind.Text]);
        for (var i = 0; i <= rows; i++)
        {
            builder.BeginRow();
            builder.AppendText("x");
            builder.KeepExact(i switch { 63 => -0d, 64 => double.NaN, 65 => double.PositiveInfinity, _ => i });
            if (i < rows) builder.CommitRow();
        }
        builder.SealCommitted(out var first);
        builder.CommitRow();
        builder.Seal(out var last);
        check(first.ExactCount == rows && !first.TryExact(rows, 0, out _) && first.TryExact(63, 0, out var zero)
            && double.IsNegative(zero) && first.TryExact(64, 0, out var nan) && double.IsNaN(nan)
            && first.TryExact(65, 0, out var inf) && double.IsPositiveInfinity(inf)
            && last.TryExact(0, 0, out var moved) && moved == rows,
            "dense exacts preserve special values across bitmap boundaries and exclude an open row carried to the next page");
    }

    private static string CellText(double value)
    {
        Span<byte> bytes = stackalloc byte[CellFormat.MaxFixedBytes];
        return System.Text.Encoding.ASCII.GetString(bytes[..CellFormat.WriteFloat(bytes, value)]);
    }

    private static string RealText(float value)
    {
        Span<byte> bytes = stackalloc byte[CellFormat.MaxFixedBytes];
        return System.Text.Encoding.ASCII.GetString(bytes[..CellFormat.WriteReal(bytes, value)]);
    }

    private static void Operations(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        // Rows 0 and 2 hold the larger values, row 1 the smaller ones, row 3 NULLs.
        var set = Fill(store, store.BeginQuery("floats"), [(0, High, RealHigh), (1, Low, RealLow), (2, High, RealHigh), (3, double.NaN, float.NaN)]);
        check(ResultStore.DefaultPacking == PagePacking.Off || set.HasPacked, "in the packed pass the result is packed, so its readers attach the sidecar of packed pages");
        foreach (var (column, name) in new[] { (1, "float"), (2, "real") })
        {
            var sorted = ViewSorter.Build(set, set.SealedSnapshot(), [new ViewKey(column, false, SortMode.Value)], [], CancellationToken.None);
            check(string.Join(",", sorted.Order) == "3,1,0,2" && !sorted.Approximate,
                $"a {name} column sorts by exact value, the smaller of two values with one display text first, and the sort is exact: " + string.Join(",", sorted.Order));
            var descending = ViewSorter.Build(set, set.SealedSnapshot(), [new ViewKey(column, true, SortMode.Value)], [], CancellationToken.None).Order;
            check(string.Join(",", descending) == "0,2,1,3", $"a {name} column sorts descending by exact value: " + string.Join(",", descending));
            var filtered = ViewSorter.Build(set, set.SealedSnapshot(), [], [new ViewFilter(FilterOp.In, column, [1], false, null, [])], CancellationToken.None).Order;
            check(string.Join(",", filtered) == "1", $"a single-value filter on a {name} column keeps only that exact value: " + string.Join(",", filtered));
            var excluded = ViewSorter.Build(set, set.SealedSnapshot(), [], [new ViewFilter(FilterOp.NotIn, column, [0], false, null, [])], CancellationToken.None).Order;
            check(string.Join(",", excluded) == "1,3", $"excluding a {name} value drops only the rows of that exact value: " + string.Join(",", excluded));
            var duplicates = ViewSorter.Build(set, set.SealedSnapshot(), [], [new ViewFilter(FilterOp.Duplicates, -1, null, false, null, [column])], CancellationToken.None).Order;
            check(string.Join(",", duplicates) == "0,2", $"duplicates on a {name} column are the rows of one exact value: " + string.Join(",", duplicates));
            var distinct = ViewSorter.DistinctValues(set, set.SealedSnapshot(), null, column, set.IsComplete, CancellationToken.None);
            var values = distinct.Read(DistinctOrder.Value, 0, 10, null, CancellationToken.None).Values;
            var expected = column == 1 ? "1@1×1,1.0000000000000002@0×2" : "0.1@1×1,0.10000001@0×2";
            var listed = string.Join(",", values.Select(value => $"{value.Text}@{value.Row}×{value.Count}"));
            check(distinct.Distinct == 2 && listed == expected, $"a {name} column's distinct values count each exact value once, the one shown apart by its exact text: " + listed);
            var profile = ColumnProfiler.Profile(set, set.SealedSnapshot(), null, [column], set.IsComplete, CancellationToken.None).Columns[0];
            check(profile.Distinct == 2 && profile.DistinctExact, $"a {name} column's profile counts two distinct values: {profile.Distinct}");
            var exactSearch = column == 1 ? "0002" : "00001";
            var searched = Distinct(set, column, exactSearch);
            check(searched == (column == 1 ? "1.0000000000000002×2" : "0.10000001×2"), $"the funnel's search on a {name} column matches the exact text it lists: " + searched);
            var identity = RowIdentity.Build(set, set.SealedSnapshot(), IdentityBy.Column, column, CancellationToken.None);
            check(!identity.Unique && identity.Ids[0] == identity.Ids[2] && identity.Ids[0] != identity.Ids[1],
                $"row identities on a {name} column are equal for one exact value and differ for values of one display text");
        }
        // Between from the lowest to the highest selected value keeps nothing past the highest, though it shows the same.
        var three = Fill(store, store.BeginQuery("between"), [(0, Low, RealLow), (1, High, RealHigh), (2, 1.0000000000000004d, MathF.BitIncrement(RealHigh))]);
        foreach (var column in new[] { 1, 2 })
        {
            var between = ViewSorter.Build(three, three.SealedSnapshot(), [], [new ViewFilter(FilterOp.Between, column, [1, 0], false, null, [])], CancellationToken.None).Order;
            check(string.Join(",", between) == "0,1", "Between ends at the highest selected exact value: " + string.Join(",", between));
        }
        // The funnel lists a value whose display text reads back as another by its exact text, even with no other value
        // of that text beside it.
        var computed = Fill(store, store.BeginQuery("computed"), [(0, 0.1 + 0.2, RealLow), (1, 0.5, RealLow)]);
        check(Distinct(computed, 1) == "0.30000000000000004×1,0.5×1", "the funnel lists a computed float by its exact text: " + Distinct(computed, 1));
    }

    /// <summary>Results made from others (a Pivot, a comparison) keep the exact values of their float and real columns, and
    /// only theirs.</summary>
    private static void Derived(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        var set = Fill(store, store.BeginQuery("pivot"), [(0, High, RealHigh), (1, Low, RealLow), (2, High, RealHigh)]);
        var pages = set.SealedSnapshot();
        var spec = new PivotSpec([1], -1, [new PivotValue(PivotAggregate.Sum, 1), new PivotValue(PivotAggregate.Max, 1)]);
        var model = ResultPivoter.Build(set, pages, null, spec, CancellationToken.None, _ => true);
        var (columns, wires, lengths) = PivotOutput.Shape(set, pages, spec, model);
        var pivot = store.Open(set.Budget, set.Index, 1, 1, "pivot", columns, wires, lengths: lengths) ?? throw new InvalidOperationException("The pivot was not kept.");
        PivotOutput.Write(pivot, set, pages, spec, model, CancellationToken.None);
        var groups = Distinct(pivot, 0);
        var sums = Distinct(pivot, 1);
        var maxes = Distinct(pivot, 2);
        check(groups.Contains("1×1", StringComparison.Ordinal) && groups.Contains("1.0000000000000002×1", StringComparison.Ordinal),
            "a Pivot's row groups by a float keep their exact values, so its rows are two values: " + groups);
        check(sums.Contains("2.0000000000000004×1", StringComparison.Ordinal) && maxes.Contains("1.0000000000000002×1", StringComparison.Ordinal),
            $"a Pivot's float Sum is stored with its exact value, and its Max keeps its source's: {sums} / {maxes}");

        var budget = store.BeginQuery("unified");
        var left = Fill(store, budget, [(1, High, RealHigh), (2, Low, RealLow)]);
        var right = Fill(store, budget, [(1, Low, RealLow), (2, High, RealHigh)]);
        var diff = ResultDiffer.Compare(left, left.SealedSnapshot(), right, right.SealedSnapshot(), false, CancellationToken.None, match: new DiffMatch(DiffMatchMode.Columns, [0]));
        var unified = store.Open(budget, 90, 1, 1, "diff", UnifiedDiff.Columns(left, right, diff, true), UnifiedDiff.Wires(left, right, diff, true), lengths: UnifiedDiff.Lengths(left, right, diff, true))
            ?? throw new InvalidOperationException("The comparison was not kept.");
        UnifiedDiff.Write(unified, left, left.SealedSnapshot(), right, right.SealedSnapshot(), diff, -1, CancellationToken.None, oneRow: true);
        var kept = string.Join(",", Exacts(unified).Select(exact => $"{exact.Row}:{exact.Column}"));
        // One row a change: Id, F, R, then Id (old), F (old), R (old). Row 0 (Id 1) holds the new low values and the old high
        // ones; row 1 (Id 2) the new high values and the old low ones.
        check(kept == "0:4,0:5,1:1,1:2", "a comparison keeps the exact values of its float and real columns, new and old: " + kept);
        check(Distinct(unified, 1) == "1×1,1.0000000000000002×1" && Distinct(unified, 4) == "1×1,1.0000000000000002×1",
            "a comparison's float and old float columns list two values: " + Distinct(unified, 1) + " / " + Distinct(unified, 4));

        // A column whose type changed (float on the left, int on the right) takes no exact value from the left's rows.
        ResultColumn[] ints = [new("Id", "int", "text"), new("F", "int", "text")];
        ResultColumn[] floats = [new("Id", "int", "text"), new("F", "float", "text")];
        var was = FillRows(store, budget, floats, row => { row.AppendText("1"); row.AppendFloat(High); });
        var now = FillRows(store, budget, ints, row => { row.AppendText("2"); row.AppendText("1"); });
        var changed = ResultDiffer.Compare(was, was.SealedSnapshot(), now, now.SealedSnapshot(), false, CancellationToken.None, match: new DiffMatch(DiffMatchMode.Columns, [0]));
        var typed = store.Open(budget, 91, 1, 1, "diff", UnifiedDiff.Columns(now, changed), UnifiedDiff.Wires(now, changed), lengths: UnifiedDiff.Lengths(now, changed))
            ?? throw new InvalidOperationException("The comparison was not kept.");
        UnifiedDiff.Write(typed, was, was.SealedSnapshot(), now, now.SealedSnapshot(), changed, -1, CancellationToken.None);
        check(Exacts(typed).Count == 0, "a removed row's float in a column that is int in the newer result keeps no exact value there");

        // A column that is float on the left and real on the right: a removed row's float lands in the real column with its
        // exact value, which the funnel writes as the float it is (never rounded to a real, nor overflowing to Infinity).
        ResultColumn[] reals = [new("Id", "int", "text"), new("F", "real", "text")];
        var older = FillRows(store, budget, floats, row => { row.AppendText("1"); row.AppendFloat(High); }, row => { row.AppendText("2"); row.AppendFloat(1.0000000000000002E300); });
        var newer = FillRows(store, budget, reals, row => { row.AppendText("3"); row.AppendReal(1f); });
        var retyped = ResultDiffer.Compare(older, older.SealedSnapshot(), newer, newer.SealedSnapshot(), false, CancellationToken.None, match: new DiffMatch(DiffMatchMode.Columns, [0]));
        var mixed = store.Open(budget, 92, 1, 1, "diff", UnifiedDiff.Columns(newer, retyped), UnifiedDiff.Wires(newer, retyped), lengths: UnifiedDiff.Lengths(newer, retyped))
            ?? throw new InvalidOperationException("The comparison was not kept.");
        UnifiedDiff.Write(mixed, older, older.SealedSnapshot(), newer, newer.SealedSnapshot(), retyped, -1, CancellationToken.None);
        var listed = Distinct(mixed, 1);
        check(listed == "1×1,1.0000000000000002×1,1.0000000000000002E+300×1" && Distinct(mixed, 1, "0002") == "1.0000000000000002×1,1.0000000000000002E+300×1",
            "a real column holding a float's exact value lists and searches it as that float: " + listed);

        // A real and a float of the same exact value but different display text hash and compare by canonical IEEE-754 bits:
        // unchanged by Id and paired by value.
        ResultColumn[] realKey = [new("Id", "int", "text"), new("V", "real", "text")];
        ResultColumn[] floatKey = [new("Id", "int", "text"), new("V", "float", "text")];
        var realSide = FillRows(store, budget, realKey, row => { row.AppendText("1"); row.AppendReal(MathF.BitIncrement(1f)); });
        var floatSide = FillRows(store, budget, floatKey, row => { row.AppendText("1"); row.AppendFloat(MathF.BitIncrement(1f)); });
        var crossed = ResultDiffer.Compare(realSide, realSide.SealedSnapshot(), floatSide, floatSide.SealedSnapshot(), false, CancellationToken.None, match: new DiffMatch(DiffMatchMode.Columns, [0]));
        var byValue = ResultDiffer.Compare(realSide, realSide.SealedSnapshot(), floatSide, floatSide.SealedSnapshot(), false, CancellationToken.None, match: new DiffMatch(DiffMatchMode.Columns, [1]));
        check(string.Join(",", crossed.Entries.Select(entry => entry.Kind)) == "Same" && string.Join(",", byValue.Entries.Select(entry => entry.Kind)) == "Same",
            "a real and a float holding the same exact IEEE-754 value compare unchanged by Id and pair by value despite differing display text: "
            + string.Join(",", crossed.Entries.Select(entry => entry.Kind)) + " / " + string.Join(",", byValue.Entries.Select(entry => entry.Kind)));

        // Canonical float bits: -0.0 equals +0.0, NaN equals NaN, and unparseable text in a float-vs-text diff never matches NaN.
        var specialLeft = FillRows(store, budget, floatKey,
            row => { row.AppendText("1"); row.AppendText("-0"); },
            row => { row.AppendText("2"); row.AppendText("NaN"); },
            row => { row.AppendText("3"); row.AppendText("NaN"); });
        ResultColumn[] textKey = [new("Id", "int", "text"), new("V", "nvarchar(20)", "text")];
        var specialRight = FillRows(store, budget, textKey,
            row => { row.AppendText("1"); row.AppendText("0"); },
            row => { row.AppendText("2"); row.AppendText("NaN"); },
            row => { row.AppendText("3"); row.AppendText("not-a-float"); });
        var specialById = ResultDiffer.Compare(specialLeft, specialLeft.SealedSnapshot(), specialRight, specialRight.SealedSnapshot(), false, CancellationToken.None, match: new DiffMatch(DiffMatchMode.Columns, [0]));
        var specialByRows = ResultDiffer.Compare(specialLeft, specialLeft.SealedSnapshot(), specialRight, specialRight.SealedSnapshot(), false, CancellationToken.None, match: new DiffMatch(DiffMatchMode.Rows, []));
        check(string.Join(",", specialById.Entries.Select(entry => entry.Kind)) == "Same,Same,Changed"
            && string.Join(",", specialByRows.Entries.Select(entry => entry.Kind)) == "Same,Same,Removed,Added",
            "float Kind canonicalizes -0.0/+0.0 and NaN while keeping unparseable text distinct from NaN: "
            + string.Join(",", specialById.Entries.Select(entry => entry.Kind)) + " / " + string.Join(",", specialByRows.Entries.Select(entry => entry.Kind)));

        // A column that is varchar in the first result compares by its text, so a float in the second that shows the same
        // text is the same value, in its hash and cell by cell, exact text or not.
        ResultColumn[] text = [new("Id", "int", "text"), new("F", "varchar(10)", "text", Collation: new ResultCollation(1033, 0, 1252, false, 16384))];
        var texts = FillRows(store, budget, text, row => { row.AppendText("1"); row.AppendText("1"); });
        var numbers = FillRows(store, budget, floats, row => { row.AppendText("1"); row.AppendFloat(High); });
        foreach (var exact in new[] { false, true })
            foreach (var match in new[] { new DiffMatch(DiffMatchMode.Rows, []), new DiffMatch(DiffMatchMode.Columns, [0]) })
            {
                var asText = ResultDiffer.Compare(texts, texts.SealedSnapshot(), numbers, numbers.SealedSnapshot(), exact, CancellationToken.None, match: match);
                check(asText.Entries is [{ Kind: DiffKind.Same, CellCount: 0 }],
                    $"a varchar compared with a float of the same text is unchanged ({match.Mode}{(exact ? ", exact text" : "")}): " + string.Join(",", asText.Entries.Select(entry => entry.Kind + "/" + entry.CellCount)));
            }
    }

    private static void Comparison(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        var budget = store.BeginQuery("float-diff");
        var left = Fill(store, budget, [(1, High, RealHigh), (2, Low, RealLow)]);
        var right = Fill(store, budget, [(1, Low, RealLow), (2, High, RealHigh)]);
        foreach (var exact in new[] { false, true })
        {
            var model = ResultDiffer.Compare(left, left.SealedSnapshot(), right, right.SealedSnapshot(), exact, CancellationToken.None, match: new DiffMatch(DiffMatchMode.Columns, [0]));
            var kinds = string.Join(",", model.Entries.Select(entry => entry.Kind));
            check(kinds == "Changed,Changed" && !model.Approximate,
                $"floats and reals swapped across the same Ids are changed rows{(exact ? " in an exact-text comparison" : "")}, though their display text is equal: " + kinds);
        }
        var same = Fill(store, budget, [(1, High, RealHigh), (2, Low, RealLow)]);
        var unchanged = ResultDiffer.Compare(left, left.SealedSnapshot(), same, same.SealedSnapshot(), true, CancellationToken.None, match: new DiffMatch(DiffMatchMode.Columns, [0]));
        check(string.Join(",", unchanged.Entries.Select(entry => entry.Kind)) == "Same,Same", "the same exact values compare unchanged");
        var rows = ResultDiffer.Compare(left, left.SealedSnapshot(), right, right.SealedSnapshot(), false, CancellationToken.None, match: new DiffMatch(DiffMatchMode.Rows, []));
        check(rows.Entries.Count(entry => entry.Kind == DiffKind.Removed) == 2 && rows.Entries.Count(entry => entry.Kind == DiffKind.Added) == 2,
            "whole-row matching pairs no row whose exact values differ: " + string.Join(",", rows.Entries.Select(entry => entry.Kind)));
    }
}
