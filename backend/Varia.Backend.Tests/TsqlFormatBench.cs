using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Json;
using Varia.Backend.Language.Formatting;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// T-SQL formatter throughput, allocation, and catalog-build benchmark
/// (run by <c>tests/bench/format-sql.bench.ts</c> with <see cref="Argument"/>):
/// formats realistic mixed T-SQL scripts at 1k lines, 10k lines, and near the 1,000,000-character
/// ceiling (with full Pass 1 + verifier + 2nd-pass idempotence), plus an 8,192-table × 8-column
/// cold catalog build. Prints one JSON line per metric; measures only.
/// </summary>
internal static class TsqlFormatBench
{
    public const string Argument = "--tsql-format-bench";

    public static void Run()
    {
        var service = new SqlFormatService();
        var script1k = BuildMixedScript(targetLines: 1_000, maxChars: 200_000);
        var script10k = BuildMixedScript(targetLines: 10_000, maxChars: 600_000);
        var scriptNearLimit = BuildMixedScript(targetLines: 50_000, maxChars: 900_000);

        // Warm JIT and parse-worker thread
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

        MeasureCatalogBuild();
    }

    private static readonly JsonElement BenchBehavior = JsonSerializer.SerializeToElement(
        new { insertFinalNewline = false, verifyFormattingOutput = true });

    private static FormatSqlResult RunFormat(SqlFormatService service, string sql) =>
        service.Format(new FormatSqlArgs(
            Sql: sql,
            Dialect: Providers.SqlServer,
            Behavior: BenchBehavior));

    private static (double MedianMs, double MedianAllocatedMb) MeasureFormat(SqlFormatService service, string sql, int warmup, int runs)
    {
        for (var i = 0; i < warmup; i++)
        {
            var r = RunFormat(service, sql);
            if (r.Aborted || !r.Report.Verified || !r.Report.Idempotent)
                throw new InvalidOperationException("Bench format aborted: " + (r.AbortReason ?? "unverified"));
        }

        var times = new List<double>(runs);
        var allocs = new List<long>(runs);
        for (var i = 0; i < runs; i++)
        {
            var allocBefore = GC.GetTotalAllocatedBytes(precise: true);
            var sw = Stopwatch.StartNew();
            var r = RunFormat(service, sql);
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

    private static void MeasureCatalogBuild()
    {
        const int TableCount = 8_192;
        string[] cols = ["Id", "CustomerId", "OrderDate", "Status", "Total", "TaxAmount", "Notes", "UpdatedAt"];
        var items = new List<IndexedObject>(TableCount * (1 + cols.Length));
        for (var i = 0; i < TableCount; i++)
        {
            var schema = i % 4 == 0 ? "sales" : "dbo";
            var parent = new IndexedObject("table", "tables", schema, "Orders_" + i.ToString("D5", CultureInfo.InvariantCulture), Modified: DateTime.UnixEpoch);
            items.Add(parent);
            foreach (var col in cols) items.Add(DatabaseReader.Child(parent, "column", "columns", col)!);
        }

        var dbIndex = new DatabaseIndex("BenchDb", [.. items], 0, 0, 0);
        // Warmup
        _ = SqlService.BuildTsqlFormatCatalog(dbIndex.Table, hasChildren: true, defaultSchema: "sales", isCaseSensitiveOrBinary: false, CancellationToken.None);

        var times = new List<double>(5);
        for (var run = 0; run < 5; run++)
        {
            var sw = Stopwatch.StartNew();
            var built = SqlService.BuildTsqlFormatCatalog(dbIndex.Table, hasChildren: true, defaultSchema: "sales", isCaseSensitiveOrBinary: false, CancellationToken.None);
            sw.Stop();
            if (built.Tables.Count != TableCount)
                throw new InvalidOperationException($"Expected {TableCount} catalog tables, got {built.Tables.Count}.");
            times.Add(sw.Elapsed.TotalMilliseconds);
        }

        times.Sort();
        Print("node.formatSql.catalogBuild8kMs", times[times.Count / 2], "ms",
            $"{TableCount:N0} tables × {cols.Length} cols cold BuildTsqlFormatCatalog (warm requests hit O(1) cache); median of 5");
    }

    private static string BuildMixedScript(int targetLines, int maxChars)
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
            if (batch % 15 == 0)
            {
                sb.Append("GO\n");
                lines++;
            }
        }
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
