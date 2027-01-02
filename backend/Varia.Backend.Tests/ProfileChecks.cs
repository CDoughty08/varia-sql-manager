using System.Globalization;
using System.Text.Json;
using Varia.Backend;
using Varia.Backend.Protocol;
using Varia.Backend.Results;

namespace Varia.Backend.Tests;

/// <summary>Column profiles (results.profile): counts, NULLs, collation-aware distinct counts and their estimate past the
/// exact cap, lowest and highest values as a sort orders them, length figures from the stored lengths, histograms, the
/// rows' byte sizes, profiles through a view, and the method's limits and budget.</summary>
internal static class ProfileChecks
{
    // Latin1_General_CI_AS and Latin1_General_BIN2.
    private static readonly ResultCollation CaseInsensitive = new(1033, 0, 1252, false, 1 | 8 | 16);
    private static readonly ResultCollation Bin2 = new(1033, 0, 1252, false, 16384);

    private static readonly ResultColumn[] Columns =
    [
        new("id", "int", "text"), new("amount", "decimal", "text", Precision: 10, Scale: 2), new("name", "nvarchar", "text", Collation: CaseInsensitive),
        new("code", "varchar", "text", Collation: Bin2), new("blob", "varbinary", "binary"), new("at", "datetime2", "text"), new("key", "uniqueidentifier", "text")
    ];

    private static readonly object?[][] Rows =
    [
        ["10", "1.50", "b", "b", new byte[] { 2 }, "2024-01-01 00:00:00.0000000", "00000000-0000-0000-0000-000000000001"],
        [null, "1.5", "A", "A", new byte[] { 1, 0 }, "2024-01-02 00:00:00.0000000", "00000000-0000-0000-0000-000000000001"],
        ["2", "-0.00", "a  ", "a  ", null, null, null],
        ["-5", "0", "B", "B", new byte[] { 1 }, "2024-01-11 00:00:00.0000000", "00000000-0000-0000-0000-000000000002"],
        ["2", null, null, null, new byte[] { 1, 0, 0 }, "2024-01-06 00:00:00.0000000", "00000000-0000-0000-0000-000000000003"]
    ];

    public static void Run(Action<bool, string> check)
    {
        Figures(check);
        Estimates(check);
        Pages(check);
        SparsePages(check);
        ReadPages(check);
        Threads(check);
        Retried(check);
        Charged(check);
        LowMemorySteps(check);
        Requests(check);
        Hashes(check);
    }

    private static ResultSetBuffer Fill(ResultStore store, ResultColumn[] columns, IEnumerable<object?[]> rows)
    {
        var wires = columns.Select(column => column.Wire == "binary" ? WireKind.Binary : WireKind.Text).ToArray();
        var set = store.Open(store.BeginQuery("profiles-" + columns[0].Name), 0, 1, 1, "rows", columns, wires) ?? throw new InvalidOperationException("The result set was not kept.");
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

    private static ResultsProfileResult Profile(ResultSetBuffer set, ResultView? view, params int[] columns) =>
        ColumnProfiler.Profile(set, set.SealedSnapshot(), view, columns, set.IsComplete, CancellationToken.None);

    private static void Figures(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        var set = Fill(store, Columns, Rows);
        var all = Profile(set, null, 0, 1, 2, 3, 4, 5, 6);
        var (id, amount, name, code, blob, at, key) = (all.Columns[0], all.Columns[1], all.Columns[2], all.Columns[3], all.Columns[4], all.Columns[5], all.Columns[6]);
        check(all.Rows == 5 && all.Complete && id.Values == 4 && id.Nulls == 1 && id.Distinct == 3 && id.DistinctExact && id.Min == "-5" && id.Max == "10" && id.Chars is null && id.Bytes is null,
            "an int column's profile counts values, NULLs and distinct values, and its lowest and highest by number: " + Describe(id));
        check(id.Histogram is { Basis: "value", Low: -5, High: 10 } histogram && histogram.Counts.Length == ColumnProfiler.Bins && histogram.Counts.Sum() == 4
            && histogram.Counts[0] == 1 && histogram.Counts[^1] == 1, "a number column's histogram buckets its values from its lowest to its highest");
        check(amount.Distinct == 2 && amount.Min == "-0.00" && amount.Max == "1.50", "exact numerics are equal by value: 1.50 and 1.5, -0.00 and 0 are one value each: " + Describe(amount));
        check(name.Distinct == 2 && name.Min == "A" && name.Max == "b" && name.Chars is { Min: 1, Max: 3, Average: 1.5, Exact: true } && name.Bytes is { Min: 2, Max: 6, Average: 3 }
            && name.Histogram is { Basis: "chars", Low: 1, High: 3 }, "a case-insensitive column counts a and A as one value, ignores trailing spaces, and measures every character: " + Describe(name));
        check(code.Distinct == 4 && code.Min == "A" && code.Max == "b", "a _BIN2 column tells case apart and orders by code point, still ignoring trailing spaces: " + Describe(code));
        check(blob.Distinct == 4 && blob.Min == "0x01" && blob.Max == "0x02" && blob.Chars is null && blob.Bytes is { Min: 1, Max: 3, Exact: true } && blob.Histogram is { Basis: "bytes" },
            "a binary column compares bytes, shows its values as hex, and measures DATALENGTH: " + Describe(blob));
        check(at.Histogram is { Basis: "time" } times && times.Low < times.High && times.Counts.Sum() == 4 && at.Min == "2024-01-01 00:00:00.0000000" && at.Max == "2024-01-11 00:00:00.0000000",
            "a datetime2 column's histogram buckets its instants");
        check(key.Distinct == 3 && key.Histogram is null && key.Min == "00000000-0000-0000-0000-000000000001", "a uniqueidentifier column has no histogram");
        var sizes = set.RowBytes(0, 5);
        check(all.RowBytes is { } rowBytes && rowBytes.Min == sizes.Min() && rowBytes.Max == sizes.Max() && Math.Abs(rowBytes.Average - sizes.Average()) < 1e-9 && rowBytes.Exact,
            "a profile gives the rows' byte sizes from their stored sums");
        var none = Profile(set, null);
        check(none.Columns.Length == 0 && none.RowBytes?.Max == sizes.Max(), "a profile of no columns gives only the rows' byte sizes");
        var order = ViewSorter.Sort(set, set.SealedSnapshot(), [new ViewKey(0, true, SortMode.Value)], CancellationToken.None).Order;
        var view = store.AddView(set, order, [new ViewKey(0, true, SortMode.Value)], false, true, 0, null);
        var viewed = Profile(set, view, 0, 2);
        check(viewed.Rows == 5 && viewed.Columns[0].Distinct == 3 && viewed.Columns[0].Min == "-5" && viewed.Columns[1].Min == "A" && viewed.Columns[1].Chars?.Average == 1.5,
            "a profile through a view describes the view's rows");
        var partial = store.AddView(set, [3, 0], [new ViewKey(0, true, SortMode.Value)], false, true, 0, null);
        var some = Profile(set, partial, 0);
        check(some.Rows == 2 && some.Columns[0].Values == 2 && some.Columns[0].Min == "-5" && some.Columns[0].Max == "10" && some.RowBytes?.Max == Math.Max(sizes[0], sizes[3]),
            "a view holding only some rows profiles only those rows (filters build on this)");
        var longText = new string('x', 300) + "\U0001F600";
        var wide = Fill(store, [new("text", "nvarchar(max)", "text", Collation: Bin2), new("bin", "varbinary(max)", "binary")], [[longText, Enumerable.Repeat((byte)0xAB, 200).ToArray()]]);
        var cut = Profile(wide, null, 0, 1);
        check(cut.Columns[0].Max is { Length: ColumnProfiler.ValueChars + 1 } max && max.EndsWith('…') && cut.Columns[0].Chars?.Max == 302
            && cut.Columns[1].Max is { } hex && hex.StartsWith("0xABAB", StringComparison.Ordinal) && hex.EndsWith('…') && hex.Length <= ColumnProfiler.ValueChars + 1,
            "a long lowest or highest value is cut to 256 characters and marked, while its length is counted in full");
        var cancelled = false;
        try { ColumnProfiler.Profile(set, set.SealedSnapshot(), null, [0], true, new CancellationToken(true)); }
        catch (OperationCanceledException) { cancelled = true; }
        check(cancelled, "a cancelled profile stops");
    }

    /// <summary>Past 16,384 distinct values the count is an estimate within a few percent; few distinct values stay exact.</summary>
    private static void Estimates(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        const int count = 60_000;
        var set = Fill(store, [new("n", "bigint", "text"), new("same", "varchar(4)", "text", Collation: CaseInsensitive)],
            Enumerable.Range(0, count).Select(i => new object?[] { (i * 7L).ToString(CultureInfo.InvariantCulture), i % 2 == 0 ? "x" : "X" }));
        var result = Profile(set, null, 0, 1);
        var many = result.Columns[0];
        var error = Math.Abs(many.Distinct - count) / (double)count;
        check(!many.DistinctExact && error < 0.03 && many.Distinct <= count && result.Columns[1] is { Distinct: 1, DistinctExact: true, Values: count },
            "past the exact cap a distinct count is an estimate (" + many.Distinct + " for " + count + "), and a column of one value stays exact");
    }

    /// <summary>Rows over many pages: every page counts, the histogram's second pass sees every value, and a column of
    /// only NULLs has no lowest, highest or histogram.</summary>
    private static void Pages(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        const int count = 5000;
        var set = Fill(store, [new("n", "int", "text"), new("none", "int", "text")],
            Enumerable.Range(0, count).Select(i => new object?[] { i % 10 == 0 ? null : i.ToString(CultureInfo.InvariantCulture), null }));
        var pages = set.SealedSnapshot();
        var result = Profile(set, null, 0, 1);
        var n = result.Columns[0];
        check(pages.Length > 1 && result.Rows == count && n is { Values: 4500, Nulls: 500, Distinct: 4500, DistinctExact: true, Min: "1", Max: "4999" }
            && n.Histogram is { Basis: "value", Low: 1, High: 4999 } histogram && histogram.Counts.Sum() == 4500,
            "a profile over " + pages.Length + " pages counts every row and bins every value: " + Describe(n));
        check(result.Columns[1] is { Values: 0, Nulls: count, Distinct: 0, Min: null, Max: null, Histogram: null, Chars: null },
            "a column of only NULLs has no lowest, highest or histogram: " + Describe(result.Columns[1]));
        var sizes = ColumnProfiler.Profile(set, pages, null, [], true, CancellationToken.None);
        var each = set.RowBytes(0, count);
        check(sizes.Columns.Length == 0 && sizes.Rows == count && sizes.RowBytes is { } bytes && bytes.Min == each.Min() && bytes.Max == each.Max() && bytes == result.RowBytes,
            "a profile of no columns sizes every row of every page, as one with columns does");
        // Wide float distribution [-double.MaxValue, 0, double.MaxValue] must not overflow (to - from) into one bar or drop endpoints.
        var wide = store.Open(store.BeginQuery("wide-hist"), 0, 1, 1, "rows", [new ResultColumn("v", "float", "text")], [WireKind.Text])
            ?? throw new InvalidOperationException("The result set was not kept.");
        foreach (var value in new[] { -double.MaxValue, 0.0, double.MaxValue })
        {
            wide.CountRow();
            wide.BeginRow()!.AppendFloat(value);
            wide.TryCommitRow();
        }
        wide.Complete();
        var wideHist = Profile(wide, null, 0).Columns[0].Histogram;
        check(wideHist is not null && wideHist.Counts.Length == 20 && wideHist.Counts.Sum() == 3
            && wideHist.Counts[0] == 1 && wideHist.Counts[10] == 1 && wideHist.Counts[19] == 1,
            "wide float distribution [-double.MaxValue, 0, double.MaxValue] bins across endpoints and midpoint without overflow: " + (wideHist is null ? "null" : string.Join(",", wideHist.Counts)));
        // An exact NaN must not land in bin 0; it is excluded from histogram bins.
        var nanSet = store.Open(store.BeginQuery("nan-hist"), 0, 1, 1, "rows", [new ResultColumn("v", "float", "text")], [WireKind.Text])
            ?? throw new InvalidOperationException("The result set was not kept.");
        foreach (var value in new[] { 0.0, double.NaN, 10.0 })
        {
            nanSet.CountRow();
            nanSet.BeginRow()!.AppendFloat(value);
            nanSet.TryCommitRow();
        }
        nanSet.Complete();
        var nanHist = Profile(nanSet, null, 0).Columns[0].Histogram;
        check(nanHist is not null && nanHist.Counts.Sum() == 2 && nanHist.Counts[0] == 1 && nanHist.Counts[19] == 1,
            "NaN float exact values are excluded from histogram bins rather than landing in bin 0: " + (nanHist is null ? "null" : string.Join(",", nanHist.Counts)));
        // Column Profile Min/Max agrees with Grid Sort on word-sort (nvarchar ab < a-c) and legacy Unicode _BIN (a\u0100 < a\u0001).
        var sqlCiAs = new ResultCollation(1033, 52, 1252, false, 1 | 8 | 16);
        var legacyBin = new ResultCollation(1033, 0, 1252, false, 32768);
        var textParity = Fill(store,
            [new("vc", "varchar(20)", "text", Collation: sqlCiAs), new("nvc", "nvarchar(20)", "text", Collation: sqlCiAs), new("bin", "nvarchar(20)", "text", Collation: legacyBin)],
            [["ab", "ab", "a\u0001"], ["a-c", "a-c", "a\u0100"]]);
        var parity = Profile(textParity, null, 0, 1, 2);
        check(parity.Columns[0] is { Min: "a-c", Max: "ab" }
            && parity.Columns[1] is { Min: "ab", Max: "a-c" }
            && parity.Columns[2] is { Min: "a\u0100", Max: "a\u0001" },
            "Column Profile Min/Max agrees with ViewSorter on SQL_* varchar string sort, nvarchar word sort, and legacy Unicode _BIN: "
            + string.Join(" | ", parity.Columns.Select(Describe)));
        var binaryParity = Fill(store, [new("v", "varchar", "text", Collation: Bin2), new("n", "nvarchar", "text", Collation: Bin2)],
            [["€", "Ａ"], ["£", "😀"], ["£ ", "😀 "]]);
        var binary = Profile(binaryParity, null, 0, 1);
        check(binary.Columns[0] is { Min: "€", Max: "£", Distinct: 2 } && binary.Columns[1] is { Min: "😀", Max: "Ａ", Distinct: 2 },
            "UI-728: profile extrema use code-page bytes or UTF-16 units and ignore trailing spaces");
        if (OperatingSystem.IsWindows())
        {
            void CheckPair(string name, string left, string right, int expected, ResultCollation? collation = null)
            {
                var pair = Fill(store, [new(name, "nvarchar", "text", Collation: collation ?? sqlCiAs)], [[left], [right]]);
                var distinct = Profile(pair, null, 0).Columns[0].Distinct;
                check(distinct == expected, $"UI-729: Windows nvarchar profile for {name} expected {expected} distinct, got {distinct}");
            }
            CheckPair("fraction", "½", "1⁄2", 2);
            CheckPair("unit", "㎏", "kg", 2);
            CheckPair("power", "m²", "m2", 1);
            CheckPair("sharp s", "ss", "ß", 1);
            CheckPair("ligature", "ae", "æ", 1);
            CheckPair("soft hyphen position", "a\u00adbc", "ab\u00adc", 2);
            CheckPair("long equivalent segment", new string('s', 512) + "\u00ad", new string('ß', 256) + "\u00ad", 1);
            var newer = sqlCiAs with { SortId = 0, Version = 2 };
            CheckPair("version 100 units", "㎏", "kg", 1, newer);
            CheckPair("version 100 soft hyphen", "ab", "a\u00adb", 1, newer);
        }
    }

    private static void SparsePages(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29) { Packing = PagePacking.EveryComplete };
        var set = store.Open(store.BeginQuery("sparse-profiles"), 0, 1, 1, "rows", [new("n", "int", "text")], [WireKind.Text])!;
        var row = 0;
        foreach (var length in new[] { 3, 3, 3, 17, 3, 3, 3 })
        {
            for (var i = 0; i < length; i++, row++)
            {
                set.CountRow();
                set.BeginRow()!.AppendText(row.ToString(CultureInfo.InvariantCulture));
                set.TryCommitRow();
            }
            set.Seal();
        }
        set.Complete();
        check(set.HasPacked && set.SealedSnapshot().Length == 7, "the sparse profile spans seven uneven packed pages");
        ResultsProfileResult Read(int[] order, int expectedUnpacks)
        {
            var view = new ResultView(1, set, order, [], false, true, 0);
            var before = store.PackingSnapshot().PagesUnpacked;
            var result = Profile(set, view, 0);
            var unpacked = store.PackingSnapshot().PagesUnpacked - before;
            check(unpacked == expectedUnpacks, $"a sparse profile unpacks only pages containing selected rows in each pass: {unpacked} of {expectedUnpacks}");
            return result;
        }
        check(Read([], 0).Rows == 0, "an empty view reads no packed bodies");
        var one = Read([5, 3], 2);
        check(one.Columns[0] is { Values: 2, Min: "3", Max: "5" } && one.Columns[0].Histogram?.Counts.Sum() == 2,
            "selected rows inside one byte do not select their neighbors' pages");
        var many = Read([34, 17, 8, 0], 8);
        check(many.Columns[0] is { Values: 4, Min: "0", Max: "34" } && many.Columns[0].Histogram?.Counts.Sum() == 4,
            "page intersections include partial bytes at both ends and selected rows in interior bytes");
        store.Release(set.ResultId);
    }

    /// <summary>Pages with no set (a view read's, holding their own bytes) profile as the result's own, alone and beside
    /// the result's packed pages, which are unpacked into rooms: the profiler reads a set-less page as it is, as the other
    /// fused readers do (PageCompressionBench profiles its rehydrated pages this way).</summary>
    private static void ReadPages(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29) { Packing = PagePacking.OnRequest };
        const int count = 5000;
        var set = Fill(store, [new("n", "int", "text"), new("name", "nvarchar", "text", Collation: Bin2)],
            Enumerable.Range(0, count).Select(i => new object?[] { i % 10 == 0 ? null : i.ToString(CultureInfo.InvariantCulture), "v" + (i % 97).ToString(CultureInfo.InvariantCulture) }));
        var expected = Profile(set, null, 0, 1);
        set.Pack();
        var view = store.AddView(set, [.. Enumerable.Range(0, count)], [], false, true, 0, null);
        var copies = ViewPages.Stored(view, 0, count).ToArray();
        var packed = set.SealedSnapshot();
        ResultsProfileResult alone, mixed;
        using (set.Pin())
        {
            alone = ColumnProfiler.Profile(set, copies, null, [0, 1], true, CancellationToken.None);
            mixed = ColumnProfiler.Profile(set, [.. packed, .. copies], null, [0, 1], true, CancellationToken.None, workers: 1);
        }
        check(set.HasPacked && copies.All(page => page.Set is null) && copies.Length > 1
            && alone.Columns[0] is { Values: 4500, Nulls: 500, Min: "1", Max: "4999" } && alone.Columns[1].Distinct == 97
            && alone.Columns[0].Histogram?.Counts.SequenceEqual(expected.Columns[0].Histogram!.Counts) == true,
            "a profile of a view read's pages, which have no set, reads them as the result's own: " + Describe(alone.Columns[0]));
        check(mixed.Columns[0] is { Values: 9000, Nulls: 1000, Min: "1", Max: "4999" } && mixed.Columns[1].Distinct == 97
            && mixed.Columns[0].Histogram?.Counts.Sum() == 9000,
            "a profile of a view read's pages beside the result's packed pages reads both, unpacking only the packed ones: " + Describe(mixed.Columns[0]));
        store.Release(set.ResultId);
    }

    /// <summary>A profile read on several threads is the profile one thread gives: every figure merges, and a lowest or
    /// highest value shows the first row that holds it. The threads are a gate of the check's own, so each profile here
    /// runs on exactly the number it asks for, whatever the machine and whatever else is running.</summary>
    private static void Threads(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        ResultColumn[] columns =
        [
            new("id", "int", "text"), new("amount", "decimal", "text", Precision: 10, Scale: 2), new("name", "nvarchar", "text", Collation: CaseInsensitive),
            new("code", "varchar", "text", Collation: Bin2), new("blob", "varbinary", "binary"), new("at", "datetime2", "text"), new("key", "uniqueidentifier", "text"), new("rate", "float", "text"),
            new("zoned", "datetimeoffset", "text"), new("clock", "time", "text"), new("day", "date", "text"), new("late", "int", "text"), new("wide", "int", "text"), new("grows", "int", "text"),
            new("zero", "float", "text")
        ];
        ResultSetBuffer Open(string name) => store.Open(store.BeginQuery(name), 0, 1, 1, "rows", columns, [.. columns.Select(column => column.Wire == "binary" ? WireKind.Binary : WireKind.Text)])
            ?? throw new InvalidOperationException("The result set was not kept.");
        // name: few values, so the lowest and highest are held by many rows, in either case and with trailing spaces.
        // id: past the exact distinct cap in every run. late: NULL in the first half, so the first runs hold no value of it.
        // wide: 20,000 values, fewer than the cap in any run of five and more than it together. grows: a hundred values
        // in the first rows and each row its own after, so a run still counting exactly meets one that estimates.
        // zero: zeros of either sign, the first of each in different runs.
        const int rows = 60_000;
        var invariant = CultureInfo.InvariantCulture;
        ResultSetBuffer Filled(ResultSetBuffer target)
        {
        for (var i = 0; i < rows; i++)
        {
            var scrambled = (uint)i * 2654435761u;
            target.CountRow();
            var builder = target.BeginRow()!;
            builder.AppendText(i.ToString(invariant));
            if (i % 11 == 3) builder.AppendNull();
            else builder.AppendText((scrambled % 500 / 4m).ToString(i % 2 == 0 ? "0.00" : "0.0#", invariant));
            if (i % 13 == 5) builder.AppendNull();
            else builder.AppendText((i % 2 == 0 ? "Name " : "NAME ") + (scrambled % 40).ToString("D2", invariant) + (i % 3 == 0 ? "  " : ""));
            builder.AppendText("c" + (scrambled % 3000).ToString(invariant));
            if (i % 7 == 0) builder.AppendNull();
            else builder.AppendBinary(new byte[1 + (int)(scrambled % 9)]);
            var instant = new DateTime(2024, 1, 1).AddSeconds(scrambled % 5_000_000);
            builder.AppendText(instant.ToString("yyyy-MM-dd HH:mm:ss.fffffff", invariant));
            builder.AppendText(new Guid((int)(scrambled % 20_000), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0).ToString());
            builder.AppendText((scrambled % 1000 / 8.0).ToString("R", invariant));
            builder.AppendText(instant.ToString("yyyy-MM-dd HH:mm:ss.fffffff", invariant) + (i % 3 == 0 ? " +02:00" : " -05:30"));
            builder.AppendText(instant.ToString("HH:mm:ss.fffffff", invariant));
            builder.AppendText(instant.ToString("yyyy-MM-dd", invariant));
            if (i < rows / 2) builder.AppendNull();
            else builder.AppendText((scrambled % 77).ToString(invariant));
            builder.AppendText((scrambled % 20_000).ToString(invariant));
            builder.AppendText((i < 15_000 ? i % 100 : i).ToString(invariant));
            builder.AppendText(i < rows / 3 ? (i % 2 == 0 ? "0" : "0.5") : i % 2 == 0 ? "-0" : "0.25");
            target.TryCommitRow();
        }
        target.Complete();
        return target;
        }
        var set = Filled(Open("threads"));
        var pages = set.SealedSnapshot();
        int[] all = [.. Enumerable.Range(0, columns.Length)];
        var gate = new ViewSorter.WorkerGate(() => 1024);
        string Shown(ResultSetBuffer source, StoredPage[] sealedPages, ResultView? view, int workers) =>
            JsonSerializer.Serialize(ColumnProfiler.Profile(source, sealedPages, view, all, true, CancellationToken.None, null, workers, gate), HostChecks.Json);
        var one = Shown(set, pages, null, 1);
        // A view of half the rows, by name descending: rows from every page, in another order; and one of the first rows
        // alone, so the later runs hold none of it.
        var order = ViewSorter.Build(set, pages, [new ViewKey(2, true, SortMode.Value)], [], CancellationToken.None).Order[..(rows / 2)];
        var view = store.AddView(set, order, [], false, true, 4L * order.Length, null, rows);
        var firstRows = store.AddView(set, [.. Enumerable.Range(0, 9000)], [], false, true, 4L * 9000, null, rows);
        var viewed = Shown(set, pages, view, 1);
        var early = Shown(set, pages, firstRows, 1);
        var different = new List<string>();
        foreach (var workers in new[] { 2, 5, pages.Length + 5 })
        {
            if (Shown(set, pages, null, workers) != one) different.Add("every row on " + workers);
            if (Shown(set, pages, view, workers) != viewed) different.Add("a view on " + workers);
            if (Shown(set, pages, firstRows, workers) != early) different.Add("the first rows on " + workers);
        }
        var empty = Open("empty");
        empty.Complete();
        var none = Shown(empty, empty.SealedSnapshot(), null, 1);
        if (Shown(empty, empty.SealedSnapshot(), null, 4) != none) different.Add("no rows on 4");
        var profile = ColumnProfiler.Profile(set, pages, null, all, true, CancellationToken.None, null, 8, gate);
        check(pages.Length > 16 && different.Count == 0 && viewed != one && early != one && gate.Busy == 0
            && profile.Columns[12] is { Distinct: > ColumnProfiler.ExactDistinct, DistinctExact: false } && profile.Columns[13] is { DistinctExact: false }
            && profile.Columns[11] is { Values: rows / 2, Distinct: 77, DistinctExact: true } && profile.Columns[14].Histogram is { } zeros && !double.IsNegative(zeros.Low),
            "a profile read on 2 to more threads than pages is the one a single thread gives, of every type, through views, with runs that hold no value of a column, counts that pass the exact cap "
            + "only together, and the first zero's sign: " + string.Join(", ", different));
        // A run of pages a thread, whatever the rows; each thread's figures reserved for the rows its run reads at most.
        var granted = ColumnProfiler.WorkersFor(14);
        var perColumn = ColumnProfiler.WorkingBytes(rows, 1) - ColumnProfiler.WorkingBytes(rows, 0);
        check(ColumnProfiler.WorkersFor(1) == 1 && ColumnProfiler.WorkersFor(0) == 1 && granted is >= 1 and <= 14
            && ColumnProfiler.WorkingBytes(rows, 2, 3) - ColumnProfiler.WorkingBytes(rows, 2) == 4 * perColumn
            && ColumnProfiler.RunRows(pages, 1) == rows && ColumnProfiler.RunRows(pages, 4) is >= rows / 4 and < rows / 4 + 4096 * 2 && ColumnProfiler.RunRows(pages, pages.Length + 9) <= 4096
            && ColumnProfiler.RunRows([], 3) == 0
            && perColumn - (ColumnProfiler.WorkingBytes(rows, 1, 1, 1000) - ColumnProfiler.WorkingBytes(rows, 0)) == 24L * (ColumnProfiler.ExactDistinct - 1000)
            && ColumnProfiler.WorkingBytes(rows, 1, 1, 1_000_000) == ColumnProfiler.WorkingBytes(rows, 1),
            "a profile reads a run of pages a thread and reserves each thread's figures: an exact set no larger than its cap or the rows its run reads");
        string? stopped = null;
        try { ColumnProfiler.Profile(set, pages, null, all, true, new CancellationToken(true), null, 4, gate); }
        catch (OperationCanceledException) { stopped = "cancelled"; }
        try { ColumnProfiler.Profile(set, pages, null, all, true, CancellationToken.None, new ColumnProfiler.Charges(_ => false), 4, gate); stopped += ", ran"; }
        catch (ColumnProfiler.ProfileTooLargeException) { stopped += ", too large"; }
        check(stopped == "cancelled, too large" && gate.Busy == 0, "a profile on several threads stops as a cancellation, and a refused charge as too large, and gives its threads back: " + stopped);

        // The service takes the threads' figures only with room to spare in the budget, and reads on one thread without.
        var used = Held.Bytes(store);
        using var service = new SqlService(store);
        ResultsProfileResult Asked(SqlService host, uint resultId) =>
            (ResultsProfileResult)host.DispatchAsync("results.profile", JsonSerializer.SerializeToElement(new { resultId, columns = all }, HostChecks.Json), HostChecks.Json).GetAwaiter().GetResult();
        var roomy = JsonSerializer.Serialize(Asked(service, set.ResultId), HostChecks.Json);
        // The same rows in a budget they nearly fill: no eighth to spare, but room for one thread's figures.
        // Its copy stays as sealed in the packed pass too: a packed one is read through rooms, whose number depends on the
        // threads, and the margin here is for figures (FusedReadChecks covers profiles of packed results).
        var rowsBytes = Held.AsSealed(store, set);
        var single = ColumnProfiler.WorkingBytes(rows, all.Length);
        var snug = new ResultStore(4L << 30, rowsBytes + single + (2L << 20)) { Packing = PagePacking.Off };
        using var snugService = new SqlService(snug);
        var copy = Filled(snug.Open(snug.BeginQuery("snug"), 0, 1, 1, "rows", columns, [.. columns.Select(column => column.Wire == "binary" ? WireKind.Binary : WireKind.Text)])!);
        var before = Held.Bytes(snug);
        var cramped = JsonSerializer.Serialize(Asked(snugService, copy.ResultId), HostChecks.Json);
        check(roomy == one && Held.Bytes(store) == used && cramped == one && Held.Bytes(snug) == before
            && !snug.TryReserveSpare(copy.Budget, ColumnProfiler.WorkingBytes(rows, all.Length, 2) + Held.Unpacking(copy)),
            "results.profile answers the same profile with room for every thread's figures and with room for one thread's only, and returns what it took");
    }

    /// <summary>Each thread keeps the long values it meets, so several threads are charged more than one would be: a
    /// profile refused that on several threads is read again on one, and answers what one thread answers.</summary>
    private static void Retried(Action<bool, string> check)
    {
        ResultColumn[] columns = [new("doc", "nvarchar(max)", "text", Collation: CaseInsensitive)];
        ResultSetBuffer Filled(ResultStore store)
        {
            var set = store.Open(store.BeginQuery("long"), 0, 1, 1, "rows", columns, [WireKind.Text]) ?? throw new InvalidOperationException("The result set was not kept.");
            for (var i = 0; i < 48; i++)
            {
                set.CountRow();
                set.BeginRow()!.AppendText(new string((char)('a' + i % 26), 60_000) + i.ToString(CultureInfo.InvariantCulture));
                set.TryCommitRow();
            }
            set.Complete();
            return set;
        }
        var roomy = new ResultStore(1L << 30, 1L << 29);
        var set = Filled(roomy);
        var pages = set.SealedSnapshot();
        var gate = new ViewSorter.WorkerGate(() => 64);
        (string Shown, long Charged) Profiled(int workers, long room)
        {
            long charged = 0;
            var charges = new ColumnProfiler.Charges(bytes => Interlocked.Add(ref charged, bytes) <= room);
            return (JsonSerializer.Serialize(ColumnProfiler.Profile(set, pages, null, [0], true, CancellationToken.None, charges, workers, gate), HostChecks.Json), charged);
        }
        var one = Profiled(1, long.MaxValue);
        var four = Profiled(4, long.MaxValue);
        var between = (one.Charged + four.Charged) / 2;
        string? refused = null;
        try { Profiled(4, between); }
        catch (ColumnProfiler.ProfileTooLargeException) { refused = "too large"; }
        // A budget with room for four threads' figures and for what one thread keeps of the values, not for what four keep.
        var figures = ColumnProfiler.WorkingBytes(48, 1, 4, ColumnProfiler.RunRows(pages, 4));
        // As sealed in the packed pass too, so the margin is the threads' kept values alone and the retry always runs.
        var snug = new ResultStore(1L << 30, Held.AsSealed(roomy, set) + figures + between) { Packing = PagePacking.Off };
        var copy = Filled(snug);
        using var service = new SqlService(snug);
        var before = Held.Bytes(snug);
        var spare = snug.TryReserveSpare(copy.Budget, figures);
        if (spare) snug.Return(copy.Budget, figures);
        string answered;
        // For this flow alone: other suites set the threads for all beside it.
        using (ViewSorter.WorkersHere(4))
            answered = JsonSerializer.Serialize(service.DispatchAsync("results.profile", JsonSerializer.SerializeToElement(new { resultId = copy.ResultId, columns = new[] { 0 } }, HostChecks.Json), HostChecks.Json).GetAwaiter().GetResult(), HostChecks.Json);
        check(pages.Length >= 8 && four.Shown == one.Shown && four.Charged > one.Charged + 100_000 && refused == "too large" && Profiled(1, between).Shown == one.Shown
            && spare && answered == one.Shown && Held.Bytes(snug) == before && gate.Busy == 0,
            "four threads keep more of long values than one (" + four.Charged + " bytes against " + one.Charged + "); a profile refused them on several threads is read again on one, "
            + "answers the same and returns what it took");
    }

    /// <summary>Long values are charged as the profile keeps them, and a refusal ends it; the service returns every charge.</summary>
    private static void Charged(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        using var service = new SqlService(store);
        var set = Fill(store, [new("doc", "xml", "text"), new("name", "nvarchar(max)", "text", Collation: CaseInsensitive)],
            new[] { 100_000, 200_000, 300_000 }.Select(size => new object?[] { new string('a', size), new string('b', size) }));
        long charged = 0;
        ColumnProfiler.Profile(set, set.SealedSnapshot(), null, [0, 1], true, CancellationToken.None, new ColumnProfiler.Charges(bytes => { charged += bytes; return true; }));
        // Each column keeps a lowest and a highest key; the longest is 300,000 bytes (xml compares its stored text).
        check(charged >= 2 * 300_000, "a profile charges the long keys it keeps (" + charged + " bytes)");
        string refused;
        try { ColumnProfiler.Profile(set, set.SealedSnapshot(), null, [0], true, CancellationToken.None, new ColumnProfiler.Charges(bytes => bytes < 50_000)); refused = "ran"; }
        catch (ColumnProfiler.ProfileTooLargeException) { refused = "TOO_LARGE"; }
        check(refused == "TOO_LARGE", "a profile whose long keys the budget refuses stops");
        var baseline = Held.Bytes(store);
        var answered = (ResultsProfileResult)service.DispatchAsync("results.profile", JsonSerializer.SerializeToElement(new { resultId = set.ResultId, columns = new[] { 0, 1 } }, HostChecks.Json), HostChecks.Json).GetAwaiter().GetResult();
        check(answered.Columns[0].Max?.Length == ColumnProfiler.ValueChars + 1 && Held.Bytes(store) == baseline, "results.profile returns what it charged for long keys");
    }

    private static void Requests(Action<bool, string> check)
    {
        var store = new ResultStore(1L << 30, 1L << 29);
        using var service = new SqlService(store);
        var set = Fill(store, Columns, Rows);
        var baseline = Held.Bytes(store);
        T Call<T>(string method, object args) => (T)service.DispatchAsync(method, JsonSerializer.SerializeToElement(args, HostChecks.Json), HostChecks.Json).GetAwaiter().GetResult();
        string? Code(object args)
        {
            try { Call<object>("results.profile", args); return null; }
            catch (RequestException error) { return error.Code; }
            catch (JsonException) { return "INVALID_PARAMS"; }
        }
        var result = Call<ResultsProfileResult>("results.profile", new { resultId = set.ResultId, columns = new[] { 2, 0 } });
        check(SqlService.MethodNames.Contains("results.profile") && service.LaneOf("results.profile") == RequestLane.Results && result.Columns.Select(column => column.Column).SequenceEqual([2, 0])
            && Held.Bytes(store) == baseline, "results.profile answers the columns asked, in order, and returns its working memory");
        var view = Call<ResultsViewResult>("results.view", new { resultId = set.ResultId, sort = new[] { new { column = 2, descending = false, mode = "value" } } });
        var viewed = Call<ResultsProfileResult>("results.profile", new { resultId = set.ResultId, columns = new[] { 0 }, viewId = view.ViewId });
        check(viewed.Rows == 5 && viewed.Columns[0].Distinct == 3, "results.profile reads through a view");
        var codes = new[]
        {
            Code(new { resultId = set.ResultId, columns = Enumerable.Range(0, ColumnProfiler.MaxColumns + 1).ToArray() }),
            Code(new { resultId = set.ResultId, columns = new[] { 0, 0 } }),
            Code(new { resultId = set.ResultId, columns = new[] { 7 } }),
            Code(new { resultId = set.ResultId, columns = new[] { -1 } }),
            Code(new { resultId = set.ResultId, columns = new[] { 0 }, extra = 1 }),
            Code(new { resultId = set.ResultId, columns = new[] { 0 }, viewId = 0 }),
            Code(new { resultId = set.ResultId, columns = new[] { 0 }, viewId = 12345 }),
            Code(new { resultId = 999, columns = new[] { 0 } })
        };
        check(string.Join(",", codes) == "INVALID_PARAMS,INVALID_PARAMS,INVALID_PARAMS,INVALID_PARAMS,INVALID_PARAMS,INVALID_PARAMS,VIEW_NOT_FOUND,RESULT_NOT_FOUND",
            "results.profile takes up to 32 distinct columns of the result, and a closed view answers VIEW_NOT_FOUND: " + string.Join(",", codes));
        var tight = new ResultStore(4096, 4096);
        using var small = new SqlService(tight);
        var cramped = Fill(tight, [new("id", "int", "text")], [["1"]]);
        var before = Held.Bytes(tight);
        string? refused;
        try { small.DispatchAsync("results.profile", JsonSerializer.SerializeToElement(new { resultId = cramped.ResultId, columns = new[] { 0 } }, HostChecks.Json), HostChecks.Json).GetAwaiter().GetResult(); refused = null; }
        catch (RequestException error) { refused = error.Code; }
        check(refused == "TOO_LARGE" && Held.Bytes(tight) == before, "a profile the budget has no room for answers TOO_LARGE and takes nothing");
    }

    private static void Hashes(Action<bool, string> check)
    {
        var seen = new HashSet<ulong>();
        for (var i = 0; i < 100_000; i++) seen.Add(ColumnProfiler.Hash(BitConverter.GetBytes(i)));
        check(seen.Count == 100_000 && ColumnProfiler.Hash("a"u8) != ColumnProfiler.Hash("b"u8), "the distinct hash tells 100,000 nearby keys apart");
    }

    private static string Describe(ColumnProfile profile) =>
        $"values {profile.Values}, nulls {profile.Nulls}, distinct {profile.Distinct}, min {profile.Min}, max {profile.Max}";

    /// <summary>A profile's long values are charged in steps that ask the system's memory load once for every mark held by all
    /// its threads together (WorkSteps). A refusal on several threads reads the rows again on one, which holds less and may
    /// pass no mark; on one thread it says the computer is low on memory.</summary>
    private static void LowMemorySteps(Action<bool, string> check)
    {
        ResultColumn[] columns = [new("doc", "nvarchar(max)", "text", Collation: CaseInsensitive)];
        var highReadings = 0;
        var readings = 0;
        var store = new ResultStore(1L << 30, 1L << 29, () =>
        {
            readings++;
            return (Interlocked.Decrement(ref highReadings) >= 0 ? 100 : 0, 50);
        }) { Packing = PagePacking.Off, WorkStepBytes = 4096 };
        var set = store.Open(store.BeginQuery("long"), 0, 1, 1, "rows", columns, [WireKind.Text]) ?? throw new InvalidOperationException("The result set was not kept.");
        for (var i = 0; i < 48; i++)
        {
            set.CountRow();
            set.BeginRow()!.AppendText(new string((char)('a' + i % 26), 60_000) + i.ToString(CultureInfo.InvariantCulture));
            set.TryCommitRow();
        }
        set.Complete();
        using var service = new SqlService(store);
        string Profiled()
        {
            try { return JsonSerializer.Serialize(service.DispatchAsync("results.profile", JsonSerializer.SerializeToElement(new { resultId = set.ResultId, columns = new[] { 0 } }, HostChecks.Json), HostChecks.Json).GetAwaiter().GetResult(), HostChecks.Json); }
            catch (RequestException error) { return error.Code + ": " + error.Message; }
        }
        var expected = JsonSerializer.Serialize(ColumnProfiler.Profile(set, set.SealedSnapshot(), null, [0], true, CancellationToken.None), HostChecks.Json);
        var before = Held.Bytes(store);
        string retried, refused;
        int retriedReadings;
        // The threads for this flow alone: other suites set them for all beside it.
        using (ViewSorter.WorkersHere(4))
        {
            // High for the first reading only: the four threads' values are refused at the first mark, one thread's pass.
            (highReadings, readings) = (1, 0);
            retried = Profiled();
            retriedReadings = readings;
        }
        using (ViewSorter.WorkersHere(1))
        {
            // High for the refused step's reading only: the answer says why it was refused, though the load has gone since.
            (highReadings, readings) = (1, 0);
            refused = Profiled();
        }
        highReadings = 0;
        check(set.SealedSnapshot().Length >= 8 && retried == expected && retriedReadings >= 2 && refused == "TOO_LARGE: " + SqlService.LowMemory && Held.Bytes(store) == before,
            $"a profile refused under high memory load on several threads is read again on one; on one it says the computer is low on memory; both return what they took: {retriedReadings} readings, {(retried == expected ? "same answer" : retried)} / {refused} {Held.Bytes(store) - before}");
    }
}
