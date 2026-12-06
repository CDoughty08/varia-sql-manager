using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using Varia.Backend.Results;

namespace Varia.Backend.Tests;

/// <summary>Large-result analysis scaling benchmark, run by hand:
/// <c>dotnet run --project backend/Varia.Backend.Tests --configuration Release -- --analysis-scaling-bench
/// [--rows 1000000,5000000,10000000] [--budget-gib 4] [--pack] [--only sort,diff]</c>.
/// Measures sort (<see cref="ViewSorter.Build"/>) and diff (<see cref="ResultDiffer.Compare"/>) wall-clock time
/// versus working-memory <c>TOO_LARGE</c> refusals across rising row counts so any future adjustment to the 120 s
/// per-method deadline in <c>src/shared/ipc/methods.ts</c> is grounded in measured data.
/// Prints one JSON line per case; measures only, no checks, and is not part of <c>npm run check</c>.</summary>
internal static class AnalysisScalingBench
{
    public const string Argument = "--analysis-scaling-bench";
    internal const double Deadline120sMs = 120_000.0;
    private static readonly ResultCollation CaseInsensitive = new(1033, 0, 1252, false, 1 | 8 | 16);

    internal sealed record Options(long[] RowCounts, double BudgetGiB, bool Pack, string[]? Only);

    internal sealed record Column(ResultColumn Meta, Action<PageBuilder, long> Write);

    private static long Pick(long row, long groups) => (long)((ulong)row * 2654435761UL % 4294967291UL % (ulong)groups);
    private static void Integer(PageBuilder builder, long value) => builder.EndFormatted(CellFormat.WriteInteger(builder.BeginFormatted(), value));
    private static Column Id() => new(new ResultColumn("id", "int", "text", Nullable: false), Integer);
    private static Column IntCol(string name, long groups) => new(new ResultColumn(name, "int", "text", Nullable: false), (builder, row) => Integer(builder, Pick(row, groups)));
    private static Column DecimalCol() => new(new ResultColumn("amount", "decimal(18,2)", "text", Nullable: false), (builder, row) =>
        builder.EndFormatted(CellFormat.WriteDecimal(builder.BeginFormatted(), new decimal((int)(row * 7919 % 100_000_000), 0, 0, row % 11 == 5, 2))));
    private static Column TextCol(string name, long groups) => new(new ResultColumn(name, "nvarchar(40)", "text", Collation: CaseInsensitive), (builder, row) =>
    {
        Span<char> text = stackalloc char[40];
        var value = Pick(row, groups);
        text.TryWrite(CultureInfo.InvariantCulture, $"{(row % 2 == 0 ? "Region" : "REGION")} {value:D7}", out var length);
        builder.AppendText(text[..length]);
    });

    internal static Options ParseOptions(string[] args)
    {
        long[] rows = [1_000_000, 5_000_000, 10_000_000];
        var budgetGiB = 4.0;
        var pack = false;
        string[]? only = null;
        for (var i = 1; i < args.Length; i++)
        {
            if (args[i] == "--rows" && i + 1 < args.Length)
                rows = [.. args[++i].Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).Select(item => long.Parse(item, CultureInfo.InvariantCulture))];
            else if (args[i] == "--budget-gib" && i + 1 < args.Length)
                budgetGiB = double.Parse(args[++i], CultureInfo.InvariantCulture);
            else if (args[i] == "--pack")
                pack = true;
            else if (args[i] == "--only" && i + 1 < args.Length)
                only = args[++i].Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        }
        if (rows.Length == 0 || rows.Any(count => count <= 0))
            throw new ArgumentException("Row counts must be positive integers.");
        if (!double.IsFinite(budgetGiB) || budgetGiB <= 0)
            throw new ArgumentException("Budget GiB must be a positive finite number.");
        return new Options(rows, budgetGiB, pack, only);
    }

    private static ResultSetBuffer? TryFill(ResultStore store, QueryBudget budget, int index, long rows, Func<long, long> rowOf, params Column[] columns)
    {
        var metas = columns.Select(column => column.Meta).ToArray();
        var set = store.Open(budget, index, 1, 1, "rows", metas, [.. metas.Select(_ => WireKind.Text)]);
        if (set is null) return null;
        for (long row = 0; row < rows; row++)
        {
            set.CountRow();
            var builder = set.BeginRow();
            if (builder is null) { store.Release([set.ResultId]); return null; }
            var source = rowOf(row);
            foreach (var column in columns) column.Write(builder, source);
            if (!set.TryCommitRow()) { store.Release([set.ResultId]); return null; }
        }
        set.Complete();
        return set;
    }

    private static bool Selected(Options options, string id) =>
        options.Only is null || options.Only.Any(filter => id.Contains(filter, StringComparison.OrdinalIgnoreCase));

    private static double Ms(long ticks) => Math.Round(ticks * 1000.0 / Stopwatch.Frequency, 1);
    private static double Mb(long bytes) => Math.Round(bytes / 1e6, 1);

    internal static object MeasureSort(ResultStore store, QueryBudget budget, long rows, string id, int column, long budgetBytes, Column[] columns)
    {
        var set = TryFill(store, budget, 0, rows, row => row, columns);
        if (set is null)
            return new { id, rows, outcome = "TOO_LARGE", phase = "ingest", elapsedMs = 0.0, vsDeadline120s = 0.0, budgetUsedMb = Mb(store.UsedBytes), budgetLimitMb = Mb(budgetBytes) };
        try
        {
            var pages = set.SealedSnapshot();
            var keys = new[] { new ViewKey(column, true, SortMode.Value) };
            var working = ViewSorter.WorkingBytes(rows, ViewSorter.KeyCount(keys, []));
            var kept = 4 * rows + ResultStore.ViewOverhead;
            if (!store.TryReserveWork(budget, working + kept))
                return new { id, rows, outcome = "TOO_LARGE", phase = "reserve-work", elapsedMs = 0.0, vsDeadline120s = 0.0, budgetUsedMb = Mb(store.UsedBytes), budgetLimitMb = Mb(budgetBytes), workingNeededMb = Mb(working + kept) };
            var keyMemory = new ViewSorter.KeyMemory((bytes, large) => store.TryReserveSpare(budget, bytes, large), bytes => store.Return(budget, bytes));
            var started = Stopwatch.GetTimestamp();
            try
            {
                ViewSorter.Build(set, pages, keys, [], default, keyMemory);
                var elapsedMs = Ms(Stopwatch.GetTimestamp() - started);
                return new { id, rows, outcome = "ok", phase = "completed", elapsedMs, vsDeadline120s = Math.Round(elapsedMs / Deadline120sMs, 4), budgetUsedMb = Mb(store.UsedBytes), budgetLimitMb = Mb(budgetBytes) };
            }
            catch (RequestException error) when (error.Code == "TOO_LARGE")
            {
                var elapsedMs = Ms(Stopwatch.GetTimestamp() - started);
                return new { id, rows, outcome = "TOO_LARGE", phase = "sort-memory", reason = error.Message, elapsedMs, vsDeadline120s = Math.Round(elapsedMs / Deadline120sMs, 4), budgetUsedMb = Mb(store.UsedBytes), budgetLimitMb = Mb(budgetBytes) };
            }
            finally
            {
                store.Return(budget, working + kept);
            }
        }
        finally
        {
            store.Release([set.ResultId]);
        }
    }

    internal static object MeasureDiff(ResultStore store, QueryBudget budget, long rows, string id, bool keyed, long budgetBytes)
    {
        Column[] columns = keyed
            ? [Id(), DecimalCol(), TextCol("note", Math.Max(1, rows / 10))]
            : [IntCol("a", Math.Max(1, rows / 3)), TextCol("note", Math.Max(1, rows / 5))];
        var match = keyed ? DiffMatch.Auto : new DiffMatch(DiffMatchMode.Rows, []);
        var rightRows = Math.Max(1, rows - rows / 97);
        var left = TryFill(store, budget, 0, rows, row => row, columns);
        if (left is null)
            return new { id, rows, outcome = "TOO_LARGE", phase = "ingest-left", elapsedMs = 0.0, vsDeadline120s = 0.0, budgetUsedMb = Mb(store.UsedBytes), budgetLimitMb = Mb(budgetBytes) };
        var right = TryFill(store, budget, 1, rightRows, row => row + row / 96 + (row % 50 == 7 ? rows * 10 : 0), columns);
        if (right is null)
        {
            store.Release([left.ResultId]);
            return new { id, rows, outcome = "TOO_LARGE", phase = "ingest-right", elapsedMs = 0.0, vsDeadline120s = 0.0, budgetUsedMb = Mb(store.UsedBytes), budgetLimitMb = Mb(budgetBytes) };
        }
        try
        {
            var leftPages = left.SealedSnapshot();
            var rightPages = right.SealedSnapshot();
            var working = ResultDiffer.WorkingBytes(rows, rightRows);
            if (!store.TryReserveWork(budget, working))
                return new { id, rows, outcome = "TOO_LARGE", phase = "reserve-work", elapsedMs = 0.0, vsDeadline120s = 0.0, budgetUsedMb = Mb(store.UsedBytes), budgetLimitMb = Mb(budgetBytes), workingNeededMb = Mb(working) };
            long extraReserved = 0;
            var started = Stopwatch.GetTimestamp();
            try
            {
                var stages = new DiffStages();
                var model = ResultDiffer.Compare(left, leftPages, right, rightPages, false, default, bytes =>
                {
                    if (!store.TryReserveWork(budget, bytes)) return false;
                    Interlocked.Add(ref extraReserved, bytes);
                    return true;
                }, stages, match);
                var elapsedMs = Ms(Stopwatch.GetTimestamp() - started);
                return new { id, rows, outcome = "ok", phase = "completed", matchMode = model.Mode.ToString(), keyPair = model.KeyPair, elapsedMs, vsDeadline120s = Math.Round(elapsedMs / Deadline120sMs, 4), identityMs = Ms(stages.Identity), matchingMs = Ms(stages.Matching), aligningMs = Ms(stages.Aligning), budgetUsedMb = Mb(store.UsedBytes), budgetLimitMb = Mb(budgetBytes) };
            }
            catch (RequestException error) when (error.Code == "TOO_LARGE")
            {
                var elapsedMs = Ms(Stopwatch.GetTimestamp() - started);
                return new { id, rows, outcome = "TOO_LARGE", phase = "diff-memory", reason = error.Message, elapsedMs, vsDeadline120s = Math.Round(elapsedMs / Deadline120sMs, 4), budgetUsedMb = Mb(store.UsedBytes), budgetLimitMb = Mb(budgetBytes) };
            }
            finally
            {
                store.Return(budget, working + Volatile.Read(ref extraReserved));
            }
        }
        finally
        {
            store.Release([left.ResultId, right.ResultId]);
        }
    }

    internal static Column[] SortColumns(long rows) => [Id(), DecimalCol(), TextCol("note", Math.Max(1, rows / 4))];

    public static void Run(string[] args)
    {
        var options = ParseOptions(args);
        var budgetBytes = (long)(options.BudgetGiB * (1L << 30));
        var store = new ResultStore(budgetBytes, budgetBytes) { Packing = options.Pack ? PagePacking.EveryComplete : PagePacking.Off };
        Console.WriteLine(JsonSerializer.Serialize(new { processors = Environment.ProcessorCount, workers = ViewSorter.Workers, budgetGiB = options.BudgetGiB, pack = options.Pack, deadlineMs = Deadline120sMs, rowCounts = options.RowCounts }));

        var queryIndex = 0;
        foreach (var rows in options.RowCounts)
        {
            var sortColumns = SortColumns(rows);
            foreach (var (id, column) in new[] { ("sort-decimal", 1), ("sort-text", 2) })
            {
                if (!Selected(options, id)) continue;
                GC.Collect();
                var budget = store.BeginQuery("scale" + queryIndex++);
                Console.WriteLine(JsonSerializer.Serialize(MeasureSort(store, budget, rows, id, column, budgetBytes, sortColumns)));
            }
            foreach (var (id, keyed) in new[] { ("diff-key", true), ("diff-rows", false) })
            {
                if (!Selected(options, id)) continue;
                GC.Collect();
                var budget = store.BeginQuery("scale" + queryIndex++);
                Console.WriteLine(JsonSerializer.Serialize(MeasureDiff(store, budget, rows, id, keyed, budgetBytes)));
            }
        }
    }
}
