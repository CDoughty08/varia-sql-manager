using System.Text.Json;
using Varia.Backend;
using Varia.Backend.Protocol;
using Varia.Backend.Results;

namespace Varia.Backend.Tests;

/// <summary>results.selectionStats: exact BigInteger scaled decimal arithmetic, IEEE-754 float NaN/Inf handling,
/// bounded distinct &amp; LOB digests, overlapping multi-part deduplication, hidden column exclusion, view ordering,
/// transposed caps, budget/scan limits, packed pages, working-memory accounting and REMOTE_RESULT guards.</summary>
internal static class SelectionStatsChecks
{
    private static readonly ResultCollation CaseInsensitive = new(1033, 0, 1252, false, 1 | 8 | 16);

    private static ResultSetBuffer Fill(ResultStore store, ResultColumn[] columns, IEnumerable<object?[]> rows)
    {
        var wires = columns.Select(column => column.Wire == "binary" ? WireKind.Binary : WireKind.Text).ToArray();
        var set = store.Open(store.BeginQuery("selstats-" + Guid.NewGuid().ToString("N")), 0, 1, 1, "rows", columns, wires)
            ?? throw new InvalidOperationException("The result set was not kept.");
        foreach (var row in rows)
        {
            set.CountRow();
            var builder = set.BeginRow()!;
            for (var c = 0; c < row.Length; c++)
            {
                if (row[c] is null) builder.AppendNull();
                else if (row[c] is byte[] bytes) builder.AppendBinary(bytes);
                else builder.AppendText((string)row[c]!);
            }
            set.TryCommitRow();
        }
        set.Complete();
        return set;
    }

    public static void Run(Action<bool, string> check)
    {
        ExactDecimalAndBigInt(check);
        CanonicalDecimal(check);
        OverlappingMultiPartAndHiddenColumns(check);
        FloatNonFiniteAndMixed(check);
        ViewsAndTransposed(check);
        ViewPlans(check);
        DistinctEstimateAndLobDigest(check);
        CapsBudgetCancellationAndPacked(check);
        RequestsRemoteAndWorkingMemory(check);
    }

    private static void ExactDecimalAndBigInt(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        ResultColumn[] cols =
        [
            new("big", "bigint", "text"),
            new("dec", "decimal", "text", Precision: 38, Scale: 6),
            new("mny", "money", "text")
        ];
        object?[][] rows =
        [
            ["9007199254740993", "1.250000", "10.5000"],
            ["9007199254740995", "2.750000", "-0.00"],
            [null, "0.000000", "0.0001"]
        ];
        var set = Fill(store, cols, rows);

        // Bigint precision past 2^53 (IEEE-754 double would round 9007199254740993 + 9007199254740995)
        var intRes = SelectionStats.Compute(set, set.SealedSnapshot(), null,
            [new CopyPartArgs([[0, 2]], [[0, 0]])], false, SelectionStats.DefaultMaxScanCells, _ => true, CancellationToken.None);
        check(intRes.Cells == 3 && intRes.NonNull == 2 && intRes.Distinct == 2 && intRes.DistinctExact
            && intRes.Sum == "18014398509481988" && intRes.Avg == "9007199254740994"
            && intRes.Min == "9007199254740993" && intRes.Max == "9007199254740995",
            "exact BigInteger sum/avg/min/max beyond 2^53: " + intRes.Sum + " / " + intRes.Avg);

        // Decimal + money combined scale, canonical -0.00 -> 0 distinct equivalence
        var mixedNum = SelectionStats.Compute(set, set.SealedSnapshot(), null,
            [new CopyPartArgs([[0, 2]], [[1, 2]])], false, SelectionStats.DefaultMaxScanCells, _ => true, CancellationToken.None);
        check(mixedNum.Cells == 6 && mixedNum.NonNull == 6 && mixedNum.Distinct == 5
            && mixedNum.Sum == "14.5001" && mixedNum.Min == "0" && mixedNum.Max == "10.5",
            "exact scaled decimal+money and -0.00 == 0 distinct: " + mixedNum.Sum + ", distinct=" + mixedNum.Distinct);

        // Repeating Avg formatted to <= 6 fractional digits trimmed (1 + 1 + 2 => 4 / 3 => 1.333333)
        var avgSet = Fill(store, [new("x", "int", "text")], [["1"], ["1"], ["2"]]);
        var avgRes = SelectionStats.Compute(avgSet, avgSet.SealedSnapshot(), null,
            [new CopyPartArgs([[0, 2]], [[0, 0]])], false, SelectionStats.DefaultMaxScanCells, _ => true, CancellationToken.None);
        check(avgRes.Sum == "4" && avgRes.Avg == "1.333333" && avgRes.Distinct == 2,
            "Avg rounded to 6 fractional digits trimmed: " + avgRes.Avg);
    }

    private static void CanonicalDecimal(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        var set = Fill(store, [new("d", "decimal", "text"), new("f", "float", "text")],
            [["0001.2500", "1.25"], ["-0.0000", "0"], ["+.5000", "0.5"], ["-0000.1250", "-0.125"]]);
        var stats = SelectionStats.Compute(set, set.SealedSnapshot(), null,
            [new CopyPartArgs([[0, 3]], [[0, 1]])], false, 8, _ => true, CancellationToken.None);
        check(stats.NumericCount == 8 && stats.DistinctExact && stats.Distinct == 4 && stats.Sum == "3.25",
            "the canonical decimal hash ignores padding and signed zero and agrees with equivalent floats");

        SelectionStats.TryParseScaled("12345.6789"u8, out _, out _, out var expected);
        var before = GC.GetAllocatedBytesForCurrentThread();
        var same = true;
        for (var i = 0; i < 1000; i++)
            same &= SelectionStats.TryParseScaled("  +00012345.6789000  "u8, out _, out _, out var hash) && hash == expected;
        var allocated = GC.GetAllocatedBytesForCurrentThread() - before;
        check(same && allocated < 16_000, "small decimal hashes use the validated digits without formatting per cell: " + allocated + " bytes");
        check(SelectionStats.TryParseScaled("-09999999999999999.990"u8, out var shortValue, out var shortScale, out _)
            && SelectionStats.FormatScaled(shortValue, shortScale) == "-9999999999999999.99"
            && SelectionStats.TryParseScaled("10000000000000000.001"u8, out var bigValue, out var bigScale, out _)
            && SelectionStats.FormatScaled(bigValue, bigScale) == "10000000000000000.001",
            "scaled decimals remain exact on both sides of the 18-digit parsing boundary");
    }

    private static void OverlappingMultiPartAndHiddenColumns(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        ResultColumn[] cols =
        [
            new("a", "int", "text"),
            new("b", "varchar(20)", "text"),
            new("mark", "nvarchar(1)", "text", Role: "mark"),
            new("tone", "nvarchar(50)", "text", Role: "tone")
        ];
        object?[][] rows =
        [
            ["10", "alpha  ", "C", "changed"],
            ["20", "alpha", "C", "changed"],
            ["30", "beta", "S", "same"]
        ];
        var set = Fill(store, cols, rows);

        // Overlapping parts [0..1]x[0..3] and [1..2]x[0..1] must deduplicate row 1 and exclude hidden mark/tone columns
        var res = SelectionStats.Compute(set, set.SealedSnapshot(), null,
            [new CopyPartArgs([[0, 1]], [[0, 3]]), new CopyPartArgs([[1, 2]], [[0, 1]])],
            false, SelectionStats.DefaultMaxScanCells, _ => true, CancellationToken.None);
        check(res.Cells == 6 && res.ScannedCells == 6 && res.NonNull == 6 && res.NumericCount == 3
            && res.Sum == "60" && res.Avg == "20" && res.Min == "10" && res.Max == "30"
            && res.Distinct == 5, // 10, 20, 30, alpha (with trailing spaces trimmed), beta
            "overlapping multi-part deduplication + hidden column exclusion + trailing-space trim: cells=" + res.Cells + " distinct=" + res.Distinct + " sum=" + res.Sum);
    }

    private static void FloatNonFiniteAndMixed(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        ResultColumn[] cols = [new("f", "float", "text"), new("note", "nvarchar(20)", "text")];
        object?[][] rows =
        [
            ["1.5", "ok"],
            ["NaN", "nan"],
            ["Infinity", "inf"],
            ["-Infinity", "ninf"],
            ["2.5", "ok"],
            [null, null]
        ];
        var set = Fill(store, cols, rows);

        var res = SelectionStats.Compute(set, set.SealedSnapshot(), null,
            [new CopyPartArgs([[0, 5]], [[0, 0]])], false, SelectionStats.DefaultMaxScanCells, _ => true, CancellationToken.None);
        check(res.Cells == 6 && res.NonNull == 5 && res.NumericCount == 2 && res.NonFinite == 3
            && res.Sum == "4" && res.Avg == "2" && res.Min == "1.5" && res.Max == "2.5" && res.Distinct == 5,
            "float NaN/±Inf excluded from Sum/Avg/Min/Max while counted in NonNull/NonFinite/Distinct");

        var mixedPrecision = Fill(store, [new("r", "real", "text"), new("f", "float", "text")], [["0.1", "0.10000000149011612"]]);
        var equal = SelectionStats.Compute(mixedPrecision, mixedPrecision.SealedSnapshot(), null,
            [new CopyPartArgs([[0, 0]], [[0, 1]])], false, SelectionStats.DefaultMaxScanCells, _ => true, CancellationToken.None);
        check(equal.Distinct == 1 && equal.Min == equal.Max, "REAL widens before comparison with its FLOAT equivalent");

        var overflow = Fill(store, [new("f", "float", "text")], [["1E308"], ["1E308"]]);
        var overflowStats = SelectionStats.Compute(overflow, overflow.SealedSnapshot(), null,
            [new CopyPartArgs([[0, 1]], [[0, 0]])], false, SelectionStats.DefaultMaxScanCells, _ => true, CancellationToken.None);
        check(overflowStats.Partial && overflowStats.Sum is null && overflowStats.Avg is null && overflowStats.Max != "0",
            "a floating point overflow cannot report zero as the sum and average");

        // Case-insensitive INF / +inf / -inf / nan aliases normalize identically to TS fast path
        var aliasSet = Fill(store, [new("f", "float", "text")], [["INF"], ["infinity"], ["+inf"], ["-INF"], ["nan"], ["NaN"], ["2.5"]]);
        var aliasRes = SelectionStats.Compute(aliasSet, aliasSet.SealedSnapshot(), null,
            [new CopyPartArgs([[0, 6]], [[0, 0]])], false, SelectionStats.DefaultMaxScanCells, _ => true, CancellationToken.None);
        check(aliasRes.NumericCount == 1 && aliasRes.NonFinite == 6 && aliasRes.Sum == "2.5" && aliasRes.Distinct == 4,
            "case-insensitive NaN/±INF tokens normalize identically across float spellings: distinct=" + aliasRes.Distinct + " nf=" + aliasRes.NonFinite);

        // Non-numeric column only: Sum/Avg/Min/Max omitted
        var txtRes = SelectionStats.Compute(set, set.SealedSnapshot(), null,
            [new CopyPartArgs([[0, 5]], [[1, 1]])], false, SelectionStats.DefaultMaxScanCells, _ => true, CancellationToken.None);
        check(txtRes.NumericCount == 0 && txtRes.Sum is null && txtRes.Avg is null && txtRes.Min is null && txtRes.Max is null && txtRes.Distinct == 4,
            "non-numeric selection omits Sum/Avg/Min/Max");
    }

    private static void ViewsAndTransposed(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        using var service = new SqlService(store);
        var rows = Enumerable.Range(1, 5_000).Select(i => new object?[] { i.ToString(), (i * 10).ToString() }).ToArray();
        var set = Fill(store, [new("id", "int", "text"), new("val", "int", "text")], rows);

        // Sort descending via results.view and verify SelectionStats reads through view.Order
        var viewRes = (ResultsViewResult)service.DispatchAsync("results.view",
            JsonSerializer.SerializeToElement(new { resultId = set.ResultId, sort = new[] { new { column = 0, descending = true, mode = "value" } } }, HostChecks.Json),
            HostChecks.Json).GetAwaiter().GetResult();
        var statsView = (ResultsSelectionStatsResult)service.DispatchAsync("results.selectionStats",
            JsonSerializer.SerializeToElement(new { resultId = set.ResultId, viewId = viewRes.ViewId, parts = new[] { new { rows = new[] { new long[] { 0, 2 } }, columns = new[] { new[] { 0, 0 } } } } }, HostChecks.Json),
            HostChecks.Json).GetAwaiter().GetResult();
        check(statsView.Cells == 3 && statsView.Sum == (5000 + 4999 + 4998).ToString() && statsView.Min == "4998" && statsView.Max == "5000",
            "SelectionStats respects view.Order descending");

        // Transposed clamps open-ended selection to ResultTextWriter.MaxTransposedRows (4,095)
        var statsTransposed = (ResultsSelectionStatsResult)service.DispatchAsync("results.selectionStats",
            JsonSerializer.SerializeToElement(new { resultId = set.ResultId, rotated = true, parts = new[] { new { rows = new[] { new long[] { 0, 9_007_199_254_740_991L } }, columns = new[] { new[] { 0, 0 } } } } }, HostChecks.Json),
            HostChecks.Json).GetAwaiter().GetResult();
        check(statsTransposed.Cells == ResultTextWriter.MaxTransposedRows && statsTransposed.Max == ResultTextWriter.MaxTransposedRows.ToString(),
            "transposed clamps open-ended row selection to MaxTransposedRows");
    }

    private static void ViewPlans(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29) { Packing = PagePacking.EveryComplete };
        var set = Fill(store, [new("x", "int", "text"), new("y", "int", "text")],
            Enumerable.Range(1, 128).Select(i => new object?[] { i.ToString(), (1000 + i).ToString() }));
        var view = new ResultView(1, set, [.. Enumerable.Range(0, 128).Reverse()], [], false, true, 0);
        long reserved = 0;
        ResultsSelectionStatsResult Read(int cap, CopyPartArgs[] parts, CancellationToken token = default, TimeSpan? budget = null)
        {
            reserved = 0;
            return SelectionStats.Compute(set, set.SealedSnapshot(), view, parts, false, cap,
                bytes => { reserved += bytes; return true; }, token, budget);
        }

        CopyPartArgs[] all = [new([[0, 127]], [[0, 0]])];
        var full = Read(128, all);
        check(full.Sum == "8256" && !full.Partial && reserved == 24 * 128,
            "a full permutation reserves only the distinct values");
        var dense = Read(64, all);
        check(dense.Sum == "6176" && dense.Partial && dense.ScannedCells == 64 && reserved == 24 * 64 + 16,
            "a dense view scans only its capped prefix and reserves a bit per base row");
        var sparse = Read(3, all);
        check(sparse.Sum == "381" && sparse.ScannedCells == 3 && reserved == 24 * 3 + 8 * 3,
            "a sparse prefix reserves one mapping per scanned row");
        var mixed = Read(128, [new([[0, 1]], [[0, 0]]), new([[1, 2]], [[1, 1]])]);
        check(mixed.Sum == "2508" && mixed.Cells == 4 && reserved == 24 * 4 + 8 * 3,
            "overlapping view parts preserve the column union of each row after sorting by base row");
        var tail = Read(3, [new([[0, 3]], [[0, 1]])]);
        check(tail.Sum == "1383" && tail.Cells == 8 && tail.ScannedCells == 3 && tail.Partial && reserved == 24 * 3 + 8 * 2,
            "the last view row contributes only its first column when a cap bisects it, even when its base row comes first");
        var expired = Read(3, all, budget: TimeSpan.Zero);
        check(expired.TimedOut == true && expired.ScannedCells == 0 && reserved == 0,
            "an exhausted budget stops before mapping the view, including for small selections");
        var cancelled = false;
        try { Read(3, all, new CancellationToken(true)); }
        catch (OperationCanceledException) { cancelled = true; }
        check(cancelled && reserved == 0, "pre-cancelled view statistics stop before allocating a mapping");
    }

    private static void DistinctEstimateAndLobDigest(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        // 20,000 distinct values -> crosses ExactDistinct (16,384) into HyperLogLog estimate
        var rows = Enumerable.Range(0, 20_000).Select(i => new object?[] { "val-" + i }).ToArray();
        var set = Fill(store, [new("s", "nvarchar(50)", "text")], rows);
        var res = SelectionStats.Compute(set, set.SealedSnapshot(), null,
            [new CopyPartArgs([[0, 19_999]], [[0, 0]])], false, SelectionStats.DefaultMaxScanCells, _ => true, CancellationToken.None);
        check(!res.DistinctExact && res.Distinct > 18_000 && res.Distinct <= 20_000,
            "HyperLogLog estimate past 16,384 distinct: exact=" + res.DistinctExact + " distinct=" + res.Distinct);

        // Huge LOB digests (differs only after 4096 bytes vs different total length)
        var lobA = new string('x', 5_000);
        var lobB = new string('x', 5_001);
        var lobSet = Fill(store, [new("lob", "nvarchar(max)", "text")], [[lobA], [lobB], [lobA[..^1] + "y"]]);
        var lobRes = SelectionStats.Compute(lobSet, lobSet.SealedSnapshot(), null,
            [new CopyPartArgs([[0, 2]], [[0, 0]])], false, SelectionStats.DefaultMaxScanCells, _ => true, CancellationToken.None);
        check(lobRes.Cells == 3 && lobRes.Distinct == 2 && !lobRes.DistinctExact,
            "LOB digest distinguishes lengths and marks sampled values as estimates");
    }

    private static void CapsBudgetCancellationAndPacked(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29) { Packing = PagePacking.EveryComplete };
        var rows = Enumerable.Range(1, 500).Select(i => new object?[] { i.ToString() }).ToArray();
        var packed = Fill(store, [new("id", "int", "text")], rows);

        // Packed page read works transparently
        var fullPacked = SelectionStats.Compute(packed, packed.SealedSnapshot(), null,
            [new CopyPartArgs([[0, 499]], [[0, 0]])], false, SelectionStats.DefaultMaxScanCells, _ => true, CancellationToken.None);
        check(fullPacked.Cells == 500 && fullPacked.Sum == (500 * 501 / 2).ToString() && !fullPacked.Partial,
            "packed page read produces exact summary");

        // maxScanCells cap sets Partial = true
        var capped = SelectionStats.Compute(packed, packed.SealedSnapshot(), null,
            [new CopyPartArgs([[0, 499]], [[0, 0]])], false, 100, _ => true, CancellationToken.None);
        check(capped.Cells == 500 && capped.ScannedCells == 100 && capped.Partial,
            "maxScanCells cap stops cleanly with Partial = true");

        // Budget exhausted stops cleanly with Partial & TimedOut
        var bigRows = Enumerable.Range(1, 5_000).Select(i => new object?[] { i.ToString() }).ToArray();
        var bigSet = Fill(store, [new("id", "int", "text")], bigRows);
        var timedOut = SelectionStats.Compute(bigSet, bigSet.SealedSnapshot(), null,
            [new CopyPartArgs([[0, 4_999]], [[0, 0]])], false, SelectionStats.DefaultMaxScanCells, _ => true, CancellationToken.None, TimeSpan.Zero);
        check(timedOut.Partial && timedOut.TimedOut == true && timedOut.ScannedCells < 5_000,
            "0ms budget stops at first check with Partial + TimedOut");

        // CancellationToken throws OperationCanceledException
        using var cts = new CancellationTokenSource();
        cts.Cancel();
        var cancelled = false;
        try
        {
            SelectionStats.Compute(bigSet, bigSet.SealedSnapshot(), null,
                [new CopyPartArgs([[0, 4_999]], [[0, 0]])], false, SelectionStats.DefaultMaxScanCells, _ => true, cts.Token);
        }
        catch (OperationCanceledException) { cancelled = true; }
        check(cancelled, "pre-cancelled token throws OperationCanceledException");
    }

    private static void RequestsRemoteAndWorkingMemory(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        using var service = new SqlService(store);
        var set = Fill(store, [new("id", "int", "text")], [["10"], ["20"], ["30"]]);
        var baseline = Held.Bytes(store);

        T Call<T>(string method, object args) => (T)service.DispatchAsync(method, JsonSerializer.SerializeToElement(args, HostChecks.Json), HostChecks.Json).GetAwaiter().GetResult();
        string? Code(object args)
        {
            try { Call<object>("results.selectionStats", args); return null; }
            catch (RequestException error) { return error.Code; }
            catch (JsonException) { return "INVALID_PARAMS"; }
        }

        var ok = Call<ResultsSelectionStatsResult>("results.selectionStats", new { resultId = set.ResultId, parts = new[] { new { rows = new[] { new[] { 0, 2 } }, columns = new[] { new[] { 0, 0 } } } } });
        check(SqlService.MethodNames.Contains("results.selectionStats") && service.LaneOf("results.selectionStats") == RequestLane.Results
            && ok.Sum == "60" && Held.Bytes(store) == baseline,
            "results.selectionStats registered in MethodNames, Results lane, and returns working memory");

        var codes = new[]
        {
            Code(new { resultId = 0, parts = new[] { new { rows = new[] { new[] { 0, 0 } }, columns = new[] { new[] { 0, 0 } } } } }),
            Code(new { resultId = set.ResultId, parts = Array.Empty<object>() }),
            Code(new { resultId = set.ResultId, viewId = 0, parts = new[] { new { rows = new[] { new[] { 0, 0 } }, columns = new[] { new[] { 0, 0 } } } } }),
            Code(new { resultId = set.ResultId, viewId = 9999, parts = new[] { new { rows = new[] { new[] { 0, 0 } }, columns = new[] { new[] { 0, 0 } } } } }),
            Code(new { resultId = 999999, parts = new[] { new { rows = new[] { new[] { 0, 0 } }, columns = new[] { new[] { 0, 0 } } } } })
        };
        check(string.Join(",", codes) == "INVALID_PARAMS,INVALID_PARAMS,INVALID_PARAMS,VIEW_NOT_FOUND,RESULT_NOT_FOUND",
            "results.selectionStats validation and error codes: " + string.Join(",", codes));

        // Windowed BigQuery RemoteResult returns REMOTE_RESULT cleanly without touching blocks
        var remoteSet = Fill(store, [new("id", "int", "text")], [["10"], ["20"]]);
        using var remoteLane = new SemaphoreSlim(1, 1);
        var remote = RemoteResult.Create(store, remoteSet.ResultId, remoteSet.Wires, 2, false, 64, 1L << 20, remoteLane, (_, _, _, _) => Task.CompletedTask);
        store.Demote(remoteSet, remote, 2);
        var remoteCode = Code(new { resultId = remoteSet.ResultId, parts = new[] { new { rows = new[] { new[] { 0, 1 } }, columns = new[] { new[] { 0, 0 } } } } });
        check(remoteCode == "REMOTE_RESULT", "results.selectionStats refuses windowed RemoteResult with REMOTE_RESULT: " + remoteCode);

        // Tight budget refuses TOO_LARGE and returns nothing leaked
        var tight = new ResultStore(4096, 4096);
        using var small = new SqlService(tight);
        var cramped = Fill(tight, [new("id", "int", "text")], [["1"], ["2"]]);
        var tightBefore = Held.Bytes(tight);
        string? tightCode = null;
        try { small.DispatchAsync("results.selectionStats", JsonSerializer.SerializeToElement(new { resultId = cramped.ResultId, parts = new[] { new { rows = new[] { new[] { 0, 1 } }, columns = new[] { new[] { 0, 0 } } } } }, HostChecks.Json), HostChecks.Json).GetAwaiter().GetResult(); }
        catch (RequestException error) { tightCode = error.Code; }
        check(tightCode == "TOO_LARGE" && Held.Bytes(tight) == tightBefore, "tight budget refuses TOO_LARGE with zero leaked bytes");
    }
}
