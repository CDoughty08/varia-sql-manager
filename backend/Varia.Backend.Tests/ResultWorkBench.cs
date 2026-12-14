using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using Varia.Backend.Results;

namespace Varia.Backend.Tests;

/// <summary>The result-work benchmark, run by hand: <c>dotnet run --project backend/Varia.Backend.Tests --configuration Release
/// -- --result-work-bench [--rows N] [--only name,name] [--runs N]</c>, with <c>DOTNET_PROCESSOR_COUNT</c> to simulate fewer
/// cores. Synthetic results (every cell a function of its row number) for the three operations on stored rows that were
/// last made parallel: a pivot's Distinct Count, Compare Results' matching and alignment, and a column's distinct value
/// list past the coded-grouping limit. Each case reports the median of its warm runs, split into the operation's stages.
/// Prints one JSON line per case; measures only, no checks, and is not part of <c>npm run check</c>.</summary>
internal static class ResultWorkBench
{
    public const string Argument = "--result-work-bench";
    private static readonly ResultCollation CaseInsensitive = new(1033, 0, 1252, false, 1 | 8 | 16);

    private sealed record Column(ResultColumn Meta, Action<PageBuilder, long> Write);

    private static long Pick(long row, long groups) => (long)((ulong)row * 2654435761UL % 4294967291UL % (ulong)groups);
    private static void Integer(PageBuilder builder, long value) => builder.EndFormatted(CellFormat.WriteInteger(builder.BeginFormatted(), value));
    private static Column Int(string name, long groups, int nullEvery = 7) => new(new ResultColumn(name, "int", "text"), (builder, row) =>
    {
        if (nullEvery > 0 && row % nullEvery == 0) builder.AppendNull();
        else Integer(builder, Pick(row, groups));
    });
    private static Column Text(string name, long groups, int nullEvery = 7) => new(new ResultColumn(name, "nvarchar(40)", "text", Collation: CaseInsensitive), (builder, row) =>
    {
        if (nullEvery > 0 && row % nullEvery == 0) { builder.AppendNull(); return; }
        Span<char> text = stackalloc char[40];
        // Upper and lower case alternate for one value, so the collation, not the bytes, makes them one.
        var value = Pick(row, groups);
        text.TryWrite(CultureInfo.InvariantCulture, $"{(row % 2 == 0 ? "Region" : "REGION")} {value:D7}", out var length);
        builder.AppendText(text[..length]);
    });
    /// <summary>A unique id, with every <paramref name="changeEvery"/>-th row of the second result's other values changed.</summary>
    private static Column Id() => new(new ResultColumn("id", "int", "text", Nullable: false), Integer);

    private static int sessions;

    private static ResultSetBuffer Fill(ResultStore store, QueryBudget budget, int index, long rows, Func<long, long> rowOf, params Column[] columns)
    {
        var metas = columns.Select(column => column.Meta).ToArray();
        var set = store.Open(budget, index, 1, 1, "rows", metas, [.. metas.Select(_ => WireKind.Text)]) ?? throw new InvalidOperationException("The fixture was not kept.");
        for (long row = 0; row < rows; row++)
        {
            set.CountRow();
            var builder = set.BeginRow() ?? throw new InvalidOperationException("The budget is too small for this fixture.");
            var source = rowOf(row);
            foreach (var column in columns) column.Write(builder, source);
            if (!set.TryCommitRow()) throw new InvalidOperationException("The budget is too small for this fixture.");
        }
        set.Complete();
        return set;
    }

    private static double Ms(long ticks) => Math.Round(ticks * 1000.0 / Stopwatch.Frequency, 1);
    private static string[]? only;
    private static int runs = 5;

    private static void Case(string id, string detail, Func<Dictionary<string, long>> once)
    {
        if (only is not null && !only.Any(name => id.Contains(name, StringComparison.OrdinalIgnoreCase))) return;
        GC.Collect();
        once();
        var samples = new List<Dictionary<string, long>>();
        for (var i = 0; i < runs; i++) samples.Add(once());
        var median = samples.OrderBy(sample => sample["total"]).ElementAt(samples.Count / 2);
        Console.WriteLine(JsonSerializer.Serialize(new { id, detail, workers = ViewSorter.Workers, stagesMs = median.ToDictionary(item => item.Key, item => Ms(item.Value)) }));
    }

    public static void Run(string[] args)
    {
        long rows = 4_000_000;
        for (var i = 1; i < args.Length - 1; i++)
        {
            if (args[i] == "--rows") rows = long.Parse(args[i + 1], CultureInfo.InvariantCulture);
            if (args[i] == "--only") only = args[i + 1].Split(',');
            if (args[i] == "--runs") runs = int.Parse(args[i + 1], CultureInfo.InvariantCulture);
        }
        var store = new ResultStore(16L << 30, 16L << 30);
        Console.WriteLine(JsonSerializer.Serialize(new { processors = Environment.ProcessorCount, workers = ViewSorter.Workers, rows }));
        var budget = store.BeginQuery("bench" + sessions++);
        var count = rows.ToString("N0", CultureInfo.InvariantCulture);

        // Distinct value lists past the coded limit (and one under it, for scale).
        foreach (var (id, column, detail) in new[]
        {
            ("distinct-int-coded", Int("v", 50_000), "an int of 50,000 values (coded grouping)"),
            ("distinct-int", Int("v", rows / 2), "an int of " + (rows / 2).ToString("N0", CultureInfo.InvariantCulture) + " values"),
            ("distinct-text", Text("v", rows / 4), "case-insensitive text of " + (rows / 4).ToString("N0", CultureInfo.InvariantCulture) + " values"),
        })
        {
            if (only is not null && !only.Any(name => id.Contains(name, StringComparison.OrdinalIgnoreCase))) continue;
            var set = Fill(store, budget, 0, rows, row => row, column);
            var pages = set.SealedSnapshot();
            Case(id, count + " rows, " + detail, () =>
            {
                var stages = new DistinctStages();
                var memory = new ViewSorter.KeyMemory(bytes => store.TryReserveSpare(budget, bytes), bytes => store.Return(budget, bytes));
                var started = Stopwatch.GetTimestamp();
                var snapshot = ViewSorter.DistinctValues(set, pages, null, 0, true, default, null, memory, stages);
                var total = Stopwatch.GetTimestamp() - started;
                return new() { ["total"] = total, ["key"] = stages.Key, ["rows"] = stages.Rows, ["grouping"] = stages.Grouping, ["sorting"] = stages.Sorting, ["runs"] = stages.Runs, ["ranking"] = stages.Ranking, ["groups"] = snapshot.Distinct * Stopwatch.Frequency / 1000 };
            });
            store.Release([set.ResultId]);
        }

        // Pivot Distinct Count: 1,000 row groups by 16 column groups.
        foreach (var (id, column, detail) in new[]
        {
            ("pivot-distinct-int", Int("v", rows / 4), "Distinct Count of an int of " + (rows / 4).ToString("N0", CultureInfo.InvariantCulture) + " values"),
            ("pivot-distinct-text", Text("v", rows / 8), "Distinct Count of case-insensitive text of " + (rows / 8).ToString("N0", CultureInfo.InvariantCulture) + " values"),
        })
        {
            if (only is not null && !only.Any(name => id.Contains(name, StringComparison.OrdinalIgnoreCase))) continue;
            var set = Fill(store, budget, 0, rows, row => row, Int("g", 1_000, 0), Int("c", 16, 0), column);
            var pages = set.SealedSnapshot();
            var spec = new PivotSpec([0], 1, [new PivotValue(PivotAggregate.CountDistinct, 2)]);
            Case(id, count + " rows by 1,000 row groups and 16 column groups, " + detail, () =>
            {
                var stages = new PivotStages();
                var memory = new ViewSorter.KeyMemory(bytes => store.TryReserveSpare(budget, bytes), bytes => store.Return(budget, bytes));
                var started = Stopwatch.GetTimestamp();
                ResultPivoter.Build(set, pages, null, spec, default, _ => true, memory, stages);
                var total = Stopwatch.GetTimestamp() - started;
                return new() { ["total"] = total, ["keys"] = stages.Keys, ["grouping"] = stages.Grouping, ["aggregation"] = stages.Aggregation, ["distinct"] = stages.Distinct };
            });
            store.Release([set.ResultId]);
        }

        // Compare Results: by a unique id, and by whole rows (no column unique), every 50th row changed and every 97th
        // missing from the second.
        foreach (var (id, keyed, detail) in new[] { ("diff-key", true, "matched by a unique id"), ("diff-rows", false, "matched by whole rows (values repeat)") })
        {
            if (only is not null && !only.Any(name => id.Contains(name, StringComparison.OrdinalIgnoreCase))) continue;
            Column[] columns = keyed ? [Id(), Int("a", 1_000), Text("t", 100_000)] : [Int("a", rows / 3, 0), Text("t", rows / 5, 0)];
            var left = Fill(store, budget, 0, rows, row => row, columns);
            var right = Fill(store, budget, 1, rows - rows / 97, row => row + row / 96 + (row % 50 == 7 ? rows * 10 : 0), columns);
            var leftPages = left.SealedSnapshot();
            var rightPages = right.SealedSnapshot();
            Case(id, count + " rows against " + (rows - rows / 97).ToString("N0", CultureInfo.InvariantCulture) + ", " + detail, () =>
            {
                var stages = new DiffStages();
                var started = Stopwatch.GetTimestamp();
                var model = ResultDiffer.Compare(left, leftPages, right, rightPages, false, default, _ => true, stages);
                var total = Stopwatch.GetTimestamp() - started;
                return new() { ["total"] = total, ["identity"] = stages.Identity, ["matching"] = stages.Matching, ["aligning"] = stages.Aligning, ["keyed"] = (model.KeyPair >= 0 ? 1 : 0) * Stopwatch.Frequency / 1000 };
            });
            store.Release([left.ResultId, right.ResultId]);
        }

        // Cross-budget out-of-order compare: packed pinned baseline on the left, shuffled right in another query budget
        // with 2% of rows changed. Reports both packed and raw visible (PagePacking.Off) pin latency & store-charge delta
        // (making the conservative double-charge visible), plus direct and end-to-end results.diff RPC timings.
        if (only is null || only.Any(name => "diff-baseline-shuffled".Contains(name, StringComparison.OrdinalIgnoreCase) || "diff-baseline-shuffled-rpc".Contains(name, StringComparison.OrdinalIgnoreCase)))
        {
            Column[] columns = [Id(), Int("a", 1_000), Text("t", 100_000)];

            // 1. Raw visible source (PagePacking.Off): shows the full raw double-charge cost on pin.
            var rawStore = new ResultStore(16L << 30, 16L << 30) { Packing = PagePacking.Off };
            var rawBudget = rawStore.BeginQuery("bench-baseline-raw" + sessions++);
            var rawSource = Fill(rawStore, rawBudget, 0, rows, row => row, columns);
            var rawWarmup = rawStore.PinBaseline(rawSource, out _, "Warmup Raw Baseline");
            rawStore.UnpinBaseline(rawWarmup.ResultId);
            GC.Collect();
            GC.WaitForPendingFinalizers();
            GC.Collect();
            var rawPinSamples = new long[runs];
            long rawStoreDelta = 0, rawHeapDelta = 0, rawBaseUsed = 0;
            var rawPageCount = 0;
            for (var r = 0; r < runs; r++)
            {
                var rHeapBefore = GC.GetTotalMemory(forceFullCollection: false);
                var rStoreBefore = rawStore.UsedBytes;
                var rStarted = Stopwatch.GetTimestamp();
                var rawBase = rawStore.PinBaseline(rawSource, out _, "Bench Raw Baseline");
                rawPinSamples[r] = Stopwatch.GetTimestamp() - rStarted;
                rawStoreDelta = rawStore.UsedBytes - rStoreBefore;
                rawHeapDelta = Math.Max(0L, GC.GetTotalMemory(forceFullCollection: false) - rHeapBefore);
                rawBaseUsed = rawStore.BaselineUsedBytes;
                rawPageCount = rawBase.SealedSnapshot().Length;
                rawStore.UnpinBaseline(rawBase.ResultId);
            }
            Array.Sort(rawPinSamples);
            Console.WriteLine(JsonSerializer.Serialize(new
            {
                id = "pin-baseline-raw",
                detail = $"{count} raw visible rows ({rawPageCount} pages) pinned as baseline",
                rows,
                pages = rawPageCount,
                pinMs = Ms(rawPinSamples[rawPinSamples.Length / 2]),
                sourceBytesStored = rawSource.BytesStored,
                storeChargeDeltaBytes = rawStoreDelta,
                baselineUsedBytes = rawBaseUsed,
                managedHeapDeltaBytes = rawHeapDelta
            }));
            rawStore.Release([rawSource.ResultId]);
            rawStore.Collection.GetAwaiter().GetResult();

            // 2. Packed source (PagePacking.EveryComplete): median pin timing + baseline kept for shuffled diff.
            var packedStore = new ResultStore(16L << 30, 16L << 30) { Packing = PagePacking.EveryComplete };
            var srcBudget = packedStore.BeginQuery("bench-baseline-src" + sessions++);
            var source = Fill(packedStore, srcBudget, 0, rows, row => row, columns);

            var warmup = packedStore.PinBaseline(source, out _, "Warmup Baseline");
            packedStore.UnpinBaseline(warmup.ResultId);
            GC.Collect();
            GC.WaitForPendingFinalizers();
            GC.Collect();
            var packedPinSamples = new long[runs];
            long storeDelta = 0, heapDelta = 0;
            ResultSetBuffer? baseline = null;
            for (var r = 0; r < runs; r++)
            {
                if (baseline is not null) packedStore.UnpinBaseline(baseline.ResultId);
                var heapBefore = GC.GetTotalMemory(forceFullCollection: false);
                var storeBefore = packedStore.UsedBytes;
                var pinStarted = Stopwatch.GetTimestamp();
                baseline = packedStore.PinBaseline(source, out _, "Bench Baseline");
                packedPinSamples[r] = Stopwatch.GetTimestamp() - pinStarted;
                storeDelta = packedStore.UsedBytes - storeBefore;
                heapDelta = Math.Max(0L, GC.GetTotalMemory(forceFullCollection: false) - heapBefore);
            }
            Array.Sort(packedPinSamples);
            var leftPages = baseline!.SealedSnapshot();
            Console.WriteLine(JsonSerializer.Serialize(new
            {
                id = "pin-baseline",
                detail = $"{count} packed rows ({leftPages.Length} pages) pinned as baseline",
                rows,
                pages = leftPages.Length,
                pinMs = Ms(packedPinSamples[packedPinSamples.Length / 2]),
                sourceBytesStored = source.BytesStored,
                storeChargeDeltaBytes = storeDelta,
                baselineUsedBytes = packedStore.BaselineUsedBytes,
                managedHeapDeltaBytes = heapDelta
            }));

            var perm = new int[rows];
            for (var i = 0; i < perm.Length; i++) perm[i] = i;
            var rng = new Random(12345);
            for (var i = perm.Length - 1; i > 0; i--)
            {
                var j = rng.Next(i + 1);
                (perm[i], perm[j]) = (perm[j], perm[i]);
            }
            var rightBudget = packedStore.BeginQuery("bench-baseline-right" + sessions++);
            var right = Fill(packedStore, rightBudget, 0, rows, row =>
            {
                var id = perm[row];
                return id % 50 == 7 ? id + rows * 10 : id;
            }, [
                new Column(new ResultColumn("id", "int", "text", Nullable: false), (builder, sourceRow) => Integer(builder, sourceRow >= rows * 10 ? sourceRow - rows * 10 : sourceRow)),
                columns[1],
                columns[2]
            ]);
            var rightPages = right.SealedSnapshot();
            var baseUsedBefore = packedStore.BaselineUsedBytes;
            long lastUnpacks = 0;
            bool lastStillPacked = false;
            long lastBaseDelta = 0;
            var ranDirect = false;
            Case("diff-baseline-shuffled", $"{count} packed baseline rows (left) against {count} shuffled rows (right, 2% changed, cross-budget)", () =>
            {
                ranDirect = true;
                var stages = new DiffStages();
                var unpacksBefore = packedStore.PackingSnapshot().PagesUnpacked;
                var started = Stopwatch.GetTimestamp();
                using var leftTemp = new TempPages();
                var model = ResultDiffer.Compare(baseline, leftPages, right, rightPages, false, default, _ => true, stages, workBudget: rightBudget, leftTemp: leftTemp);
                var diffSet = packedStore.Open(rightBudget, right.Index, right.BatchNumber, right.Iteration, "diff", UnifiedDiff.Columns(baseline, right, model, true), UnifiedDiff.Wires(baseline, right, model, true),
                    lengths: UnifiedDiff.Lengths(baseline, right, model, true), derived: true)!;
                UnifiedDiff.Write(diffSet, baseline, leftPages, right, rightPages, model, 0, default, oneRow: true, leftBodies: leftTemp.Bodies);
                leftTemp.Dispose();
                var total = Stopwatch.GetTimestamp() - started;
                lastUnpacks = packedStore.PackingSnapshot().PagesUnpacked - unpacksBefore;
                lastStillPacked = baseline.HasPacked;
                lastBaseDelta = packedStore.BaselineUsedBytes - baseUsedBefore;
                packedStore.Release(diffSet.ResultId);
                return new()
                {
                    ["total"] = total,
                    ["identity"] = stages.Identity,
                    ["matching"] = stages.Matching,
                    ["aligning"] = stages.Aligning,
                    ["unpacks"] = lastUnpacks * Stopwatch.Frequency / 1000,
                    ["pages"] = (leftPages.Length + rightPages.Length) * Stopwatch.Frequency / 1000
                };
            });
            if (ranDirect)
            {
                Console.WriteLine(JsonSerializer.Serialize(new
                {
                    id = "diff-baseline-shuffled-meta",
                    leftPages = leftPages.Length,
                    rightPages = rightPages.Length,
                    lastUnpacks,
                    unpacksPerPage = Math.Round((double)lastUnpacks / Math.Max(1, leftPages.Length + rightPages.Length), 2),
                    baselineStillPacked = lastStillPacked,
                    baselineBudgetDeltaBytes = lastBaseDelta
                }));
            }

            // 3. End-to-end results.diff RPC path through SqlService (exercises DiffWritten's owner reservation,
            // WorkSteps, DiffIndex.Builder, and refusal mapping).
            using var diffService = new SqlService(packedStore);
            var rpcArgs = JsonSerializer.SerializeToElement(new { left = baseline.ResultId, right = right.ResultId, context = 0, layout = "entry" }, HostChecks.Json);
            long rpcUnpacks = 0;
            bool rpcStillPacked = false;
            long rpcBaseDelta = 0;
            long rpcChanged = 0;
            var ranRpc = false;
            Case("diff-baseline-shuffled-rpc", $"{count} packed baseline rows vs {count} shuffled rows via results.diff RPC (owner reservation + index)", () =>
            {
                ranRpc = true;
                var unpacksBefore = packedStore.PackingSnapshot().PagesUnpacked;
                var started = Stopwatch.GetTimestamp();
                var rpcResult = (ResultsDiffResult)diffService.DispatchAsync("results.diff", rpcArgs, HostChecks.Json).GetAwaiter().GetResult()!;
                var total = Stopwatch.GetTimestamp() - started;
                rpcUnpacks = packedStore.PackingSnapshot().PagesUnpacked - unpacksBefore;
                rpcStillPacked = baseline.HasPacked;
                rpcBaseDelta = packedStore.BaselineUsedBytes - baseUsedBefore;
                rpcChanged = rpcResult.Changed;
                packedStore.Release(rpcResult.Descriptor.ResultId);
                return new()
                {
                    ["total"] = total,
                    ["unpacks"] = rpcUnpacks * Stopwatch.Frequency / 1000,
                    ["pages"] = (leftPages.Length + rightPages.Length) * Stopwatch.Frequency / 1000
                };
            });
            if (ranRpc)
            {
                Console.WriteLine(JsonSerializer.Serialize(new
                {
                    id = "diff-baseline-shuffled-rpc-meta",
                    leftPages = leftPages.Length,
                    rightPages = rightPages.Length,
                    lastUnpacks = rpcUnpacks,
                    unpacksPerPage = Math.Round((double)rpcUnpacks / Math.Max(1, leftPages.Length + rightPages.Length), 2),
                    changed = rpcChanged,
                    baselineStillPacked = rpcStillPacked,
                    baselineBudgetDeltaBytes = rpcBaseDelta
                }));
            }

            packedStore.UnpinBaseline(baseline.ResultId);
            packedStore.Release([source.ResultId, right.ResultId]);
        }
    }
}
