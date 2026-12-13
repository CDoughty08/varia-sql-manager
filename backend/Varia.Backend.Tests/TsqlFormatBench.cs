using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Json;
using Varia.Backend.Language.Formatting;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// T-SQL formatter throughput, allocation, range-formatting, and catalog-build benchmark
/// (run by <c>tests/bench/format-sql.bench.ts</c> with <see cref="Argument"/>):
/// formats realistic mixed T-SQL scripts at 1k lines, 10k lines, near the 1,000,000-character
/// ceiling (both multi-batch and single-batch with no GO), a 5,000-row UNION ALL seed script
/// (allocation check), ~500 KB single-batch and many-GO range formatting, and cold catalog builds
/// both below and above the 131,072-column cap. Prints one JSON line per metric; measures only.
/// </summary>
internal static class TsqlFormatBench
{
    public const string Argument = "--tsql-format-bench";

    private static readonly JsonElement BenchBehavior = JsonSerializer.SerializeToElement(
        new { insertFinalNewline = false, verifyFormattingOutput = true });

    public static void Run()
    {
        var service = new SqlFormatService();
        var script1k = BuildMixedScript(targetLines: 1_000, maxChars: 200_000, withGo: true);
        var script10k = BuildMixedScript(targetLines: 10_000, maxChars: 600_000, withGo: true);
        var scriptNearLimit = BuildMixedScript(targetLines: 50_000, maxChars: 900_000, withGo: true);
        var scriptSingleBatchNearLimit = BuildMixedScript(targetLines: 50_000, maxChars: 880_000, withGo: false);
        var scriptUnionAll5k = BuildUnionAllSeedScript(rows: 5_000);

        // Warm JIT and format-worker thread
        var warm = RunFormat(service, script1k);
        if (warm.Aborted || !warm.Report.Verified || !warm.Report.Idempotent)
            throw new InvalidOperationException("Warmup format failed: " + (warm.AbortReason ?? "unverified"));

        var (median1kMs, _) = MeasureFormat(service, script1k, warmup: 2, runs: 5);
        Print("node.formatSql.1kLinesMs", median1kMs, "ms",
            $"{CountLines(script1k):N0} lines, {script1k.Length:N0} chars; median of 5 warm runs");

        var (median10kMs, _) = MeasureFormat(service, script10k, warmup: 1, runs: 3);
        Print("node.formatSql.10kLinesMs", median10kMs, "ms",
            $"{CountLines(script10k):N0} lines, {script10k.Length:N0} chars; median of 3 warm runs");

        var (medianNearMs, medianNearAllocMb) = MeasureFormat(service, scriptNearLimit, warmup: 1, runs: 3);
        Print("node.formatSql.nearLimitMs", medianNearMs, "ms",
            $"{CountLines(scriptNearLimit):N0} lines, {scriptNearLimit.Length:N0} chars; median of 3 warm runs");
        Print("node.formatSql.nearLimitAllocatedMb", medianNearAllocMb, "MB",
            $"{scriptNearLimit.Length:N0} chars total managed allocations (Pass 1 + Verifier + Pass 2); median of 3");

        var (medianSingleBatchMs, _) = MeasureFormat(service, scriptSingleBatchNearLimit, warmup: 1, runs: 3);
        Print("node.formatSql.singleBatchNearLimitMs", medianSingleBatchMs, "ms",
            $"{CountLines(scriptSingleBatchNearLimit):N0} lines, {scriptSingleBatchNearLimit.Length:N0} chars, single batch (no GO); median of 3 warm runs");

        var (_, medianUnionAllocMb) = MeasureFormat(service, scriptUnionAll5k, warmup: 1, runs: 3);
        Print("node.formatSql.unionAll5kAllocatedMb", medianUnionAllocMb, "MB",
            $"5,000-row UNION ALL seed ({scriptUnionAll5k.Length:N0} chars) managed allocations; median of 3");

        MeasureRangeFormatting(service);
        MeasureCatalogBuild();
    }

    private static FormatSqlResult RunFormat(SqlFormatService service, string sql, FormatSqlRange? range = null) =>
        service.Format(new FormatSqlArgs(
            Sql: sql,
            Dialect: Providers.SqlServer,
            Range: range,
            Behavior: BenchBehavior));

    private static (double MedianMs, double MedianAllocatedMb) MeasureFormat(
        SqlFormatService service,
        string sql,
        int warmup,
        int runs,
        FormatSqlRange? range = null)
    {
        for (var i = 0; i < warmup; i++)
        {
            var r = RunFormat(service, sql, range);
            if (r.Aborted || !r.Report.Verified || !r.Report.Idempotent)
                throw new InvalidOperationException("Bench format aborted: " + (r.AbortReason ?? "unverified"));
        }

        var times = new List<double>(runs);
        var allocs = new List<long>(runs);
        for (var i = 0; i < runs; i++)
        {
            var allocBefore = GC.GetTotalAllocatedBytes(precise: true);
            var sw = Stopwatch.StartNew();
            var r = RunFormat(service, sql, range);
            sw.Stop();
            var allocAfter = GC.GetTotalAllocatedBytes(precise: true);
            if (r.Aborted || !r.Report.Verified || !r.Report.Idempotent)
                throw new InvalidOperationException("Bench format aborted: " + (r.AbortReason ?? "unverified"));
            times.Add(sw.Elapsed.TotalMilliseconds);
            allocs.Add(Math.Max(0L, allocAfter - allocBefore));
        }

        times.Sort();
        allocs.Sort();
        return (times[times.Count / 2], allocs[allocs.Count / 2] / 1e6);
    }

    private static void MeasureRangeFormatting(SqlFormatService service)
    {
        // 1. One-line range inside a ~500 KB single batch (exercises local statement window)
        var sbSingle = new StringBuilder(520_000);
        for (var i = 1; i <= 10_500; i++)
            sbSingle.Append("select a, b from dbo.Orders where Id = ").Append(i).Append(";\n");
        var single500k = sbSingle.ToString();
        var oneLineRange = new FormatSqlRange(5_250, 1, 5_250, 46);
        var (singleRangeMs, _) = MeasureFormat(service, single500k, warmup: 1, runs: 5, range: oneLineRange);
        Print("node.formatSql.range500kSingleBatchMs", singleRangeMs, "ms",
            $"1-line range inside {single500k.Length:N0}-char single batch; median of 5 warm runs");

        // 2. Whole-document range over ~500 KB with ~20k GO batches (exercises O(N) forward token cursor)
        var sbManyGo = new StringBuilder(520_000);
        var goLines = 0;
        for (var i = 1; i <= 18_000; i++)
        {
            sbManyGo.Append("select ").Append(i).Append(" as n;\nGO\n");
            goLines += 2;
        }
        var manyGo500k = sbManyGo.ToString();
        var fullRange = new FormatSqlRange(1, 1, goLines, 3);
        var (manyGoRangeMs, _) = MeasureFormat(service, manyGo500k, warmup: 1, runs: 3, range: fullRange);
        Print("node.formatSql.range500kManyGoMs", manyGoRangeMs, "ms",
            $"full range over 18,000 GO batches ({manyGo500k.Length:N0} chars); median of 3 warm runs");
    }

    private static void MeasureCatalogBuild()
    {
        // 1. Below cap: 8,192 tables × 8 cols = 65,536 cols
        const int TableCount = 8_192;
        string[] cols8 = ["Id", "CustomerId", "OrderDate", "Status", "Total", "TaxAmount", "Notes", "UpdatedAt"];
        var items8 = new List<IndexedObject>(TableCount * (1 + cols8.Length));
        for (var i = 0; i < TableCount; i++)
        {
            var schema = i % 4 == 0 ? "sales" : "dbo";
            var parent = new IndexedObject("table", "tables", schema, "Orders_" + i.ToString("D5", CultureInfo.InvariantCulture), Modified: DateTime.UnixEpoch);
            items8.Add(parent);
            foreach (var col in cols8) items8.Add(DatabaseReader.Child(parent, "column", "columns", col)!);
        }

        var dbIndex8 = new DatabaseIndex("BenchDb", [.. items8], 0, 0, 0);
        _ = SqlService.BuildTsqlFormatCatalog(dbIndex8.Table, hasChildren: true, defaultSchema: "sales", isCaseSensitiveOrBinary: false, CancellationToken.None, databaseName: "BenchDb");

        var times8 = new List<double>(5);
        for (var run = 0; run < 5; run++)
        {
            var sw = Stopwatch.StartNew();
            var built = SqlService.BuildTsqlFormatCatalog(dbIndex8.Table, hasChildren: true, defaultSchema: "sales", isCaseSensitiveOrBinary: false, CancellationToken.None, databaseName: "BenchDb");
            sw.Stop();
            if (built.Tables.Count != TableCount)
                throw new InvalidOperationException($"Expected {TableCount} catalog tables, got {built.Tables.Count}.");
            times8.Add(sw.Elapsed.TotalMilliseconds);
        }
        times8.Sort();
        Print("node.formatSql.catalogBuild8kMs", times8[times8.Count / 2], "ms",
            $"{TableCount:N0} tables × {cols8.Length} cols cold BuildTsqlFormatCatalog (warm requests hit O(1) cache); median of 5");

        // 2. Above cap: 8,192 tables × 30 cols = 245,760 cols (> 131,072 cap, per-table completeness)
        var items30 = new List<IndexedObject>(TableCount * 31);
        for (var i = 0; i < TableCount; i++)
        {
            var parent = new IndexedObject("table", "tables", "dbo", "Wide_" + i.ToString("D5", CultureInfo.InvariantCulture), Modified: DateTime.UnixEpoch);
            items30.Add(parent);
            for (var c = 0; c < 30; c++)
                items30.Add(DatabaseReader.Child(parent, "column", "columns", "Col_" + c.ToString("D2", CultureInfo.InvariantCulture))!);
        }

        var dbIndex30 = new DatabaseIndex("WideDb", [.. items30], 0, 0, 0);
        _ = SqlService.BuildTsqlFormatCatalog(dbIndex30.Table, hasChildren: true, defaultSchema: "dbo", isCaseSensitiveOrBinary: false, CancellationToken.None, databaseName: "WideDb");

        var times30 = new List<double>(5);
        for (var run = 0; run < 5; run++)
        {
            var sw = Stopwatch.StartNew();
            var built = SqlService.BuildTsqlFormatCatalog(dbIndex30.Table, hasChildren: true, defaultSchema: "dbo", isCaseSensitiveOrBinary: false, CancellationToken.None, databaseName: "WideDb");
            sw.Stop();
            if (!built.IsPartialColumns || built.Tables.Count(t => t.ColumnsComplete) == 0)
                throw new InvalidOperationException("Over-cap catalog did not preserve per-table ColumnsComplete.");
            times30.Add(sw.Elapsed.TotalMilliseconds);
        }
        times30.Sort();
        Print("node.formatSql.catalogBuildOverCapMs", times30[times30.Count / 2], "ms",
            $"{TableCount:N0} tables × 30 cols (245,760 cols > 131,072 cap) per-table completeness build; median of 5");
    }

    private static string BuildMixedScript(int targetLines, int maxChars, bool withGo)
    {
        var sb = new StringBuilder(Math.Min(maxChars + 512, targetLines * 64));
        var lines = 0;
        var batch = 0;
        while (lines < targetLines && sb.Length < maxChars - 500)
        {
            batch++;
            sb.Append("-- Batch ").Append(batch).Append('\n');
            sb.Append("select top 25 o.Id, c.Name, case when o.Total > 100 then 'High' else 'Low' end as Tier\n");
            sb.Append("from dbo.Orders o (nolock)\n");
            sb.Append("left outer join dbo.Customers c on c.Id = o.CustomerId\n");
            sb.Append("where o.Total != 0 and c.Region in ('East', 'West', 'North') and o.BatchId = ").Append(batch).Append('\n');
            sb.Append("order by o.Total desc;\n");
            sb.Append("update dbo.Orders set Status = 'Processed', Total = Total + 1 where Id = ").Append(batch).Append(";\n");
            sb.Append("if exists (select 1 from dbo.Audit where Id = ").Append(batch).Append(") delete from dbo.Audit where Id = ").Append(batch).Append(";\n");
            lines += 8;
            if (withGo && batch % 15 == 0)
            {
                sb.Append("GO\n");
                lines++;
            }
        }
        return sb.ToString();
    }

    private static string BuildUnionAllSeedScript(int rows)
    {
        var sb = new StringBuilder(rows * 64);
        sb.Append("INSERT INTO dbo.Seed (Id, Code, Amount)\n");
        for (var i = 1; i <= rows; i++)
        {
            if (i > 1) sb.Append("UNION ALL\n");
            sb.Append("SELECT ").Append(i).Append(", 'CODE_").Append(i).Append("', ").Append(i * 10).Append(".00\n");
        }
        sb.Append(';');
        return sb.ToString();
    }

    private static int CountLines(string s)
    {
        var count = 1;
        for (var i = 0; i < s.Length; i++)
            if (s[i] == '\n') count++;
        return count;
    }

    private static void Print(string id, double value, string unit, string detail) =>
        Console.WriteLine(JsonSerializer.Serialize(new { id, value, unit, detail }));
}
