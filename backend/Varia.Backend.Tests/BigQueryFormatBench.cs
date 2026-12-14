using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Json;
using Varia.Backend.Language.Formatting;

namespace Varia.Backend.Tests;

/// <summary>
/// BigQuery / GoogleSQL formatter benchmark (<c>tests/bench/bigquery-format.bench.ts</c> runs it with
/// <see cref="Argument"/>): drives <see cref="SqlFormatService.Format"/> with full output verification
/// and 2nd-pass idempotence checking near the 1,000,000-character cap on:
/// <list type="bullet">
///   <item>Dense normalize edits (~120,000 <c>!=</c> → <c>&lt;&gt;</c>) plus an inserted trailing <c>;</c></item>
///   <item>100-deep nested function calls wrapping ~921K characters of arguments (guarding O(n) allocation vs O(n·depth))</item>
/// </list>
/// Prints one JSON line per metric; measures only.
/// </summary>
internal static class BigQueryFormatBench
{
    public const string Argument = "--bigquery-format-bench";

    private static readonly JsonSerializerOptions WireJson = new(JsonSerializerDefaults.Web);

    public static void Run(string[] args)
    {
        var runs = 3;
        for (var i = 1; i < args.Length - 1; i++)
        {
            if (args[i] == "--runs") runs = Math.Max(1, int.Parse(args[i + 1], CultureInfo.InvariantCulture));
        }

        var service = new SqlFormatService();

        // 1. Dense normalize edits (~120,000 `!=` -> `<>`) + inserted trailing `;` near 1M cap (~960K chars)
        const int densePairs = 120_000;
        var denseSb = new StringBuilder(densePairs * 8 + 32);
        denseSb.Append("SELECT ");
        for (var i = 0; i < densePairs; i++)
        {
            if (i > 0) denseSb.Append(", ");
            denseSb.Append("a != 1");
        }
        denseSb.Append(" FROM t"); // no trailing ';' so semicolons='always' inserts 1 ';'
        var denseSql = denseSb.ToString();
        var denseArgs = new FormatSqlArgs(
            Sql: denseSql,
            Dialect: Providers.BigQuery,
            Options: JsonSerializer.SerializeToElement(new
            {
                colLayout = "inline",
                nlAfterSelect = false,
                inequalityOp = "<>",
                semicolons = "always",
                shortStatementInline = "never"
            }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new
            {
                verifyFormattingOutput = true,
                insertFinalNewline = false
            }, WireJson));

        // 2. 100-deep nested function calls wrapping a ~921K-char binary expression (~965K formatted chars, stays within DefaultMaxNestingDepth=128 & 1M script cap)
        const int nestDepth = 100;
        const int innerTerms = 230_000; // " + 1" x 230,000 = 920,000 chars inside 100 nested COALESCE(...) calls
        var nestSb = new StringBuilder(1_000_000);
        nestSb.Append("SELECT ");
        for (var d = 0; d < nestDepth; d++) nestSb.Append("COALESCE(");
        nestSb.Append('a');
        for (var i = 0; i < innerTerms; i++) nestSb.Append(" + 1");
        for (var d = 0; d < nestDepth; d++) nestSb.Append(", 0)");
        nestSb.Append(" FROM t;");
        var nestSql = nestSb.ToString();
        var nestArgs = new FormatSqlArgs(
            Sql: nestSql,
            Dialect: Providers.BigQuery,
            Behavior: JsonSerializer.SerializeToElement(new
            {
                verifyFormattingOutput = true,
                insertFinalNewline = false
            }, WireJson));

        // Warmup both shapes
        var warmDense = service.Format(denseArgs);
        if (warmDense.Aborted || !warmDense.Report.Verified || !warmDense.Report.Idempotent)
            throw new InvalidOperationException($"Dense normalize benchmark failed: {warmDense.AbortReason}");

        var warmNest = service.Format(nestArgs);
        if (warmNest.Aborted || !warmNest.Report.Verified || !warmNest.Report.Idempotent)
            throw new InvalidOperationException($"Deep nesting benchmark failed: {warmNest.AbortReason}");

        // Also measure already-formatted 2nd-pass fast path on dense output for diagnostic context
        var alreadyArgs = denseArgs with { Sql = warmDense.FormattedSql };
        var warmAlready = service.Format(alreadyArgs);
        if (warmAlready.Aborted || !warmAlready.Report.Verified || warmAlready.Changed)
            throw new InvalidOperationException($"Already-formatted benchmark failed: {warmAlready.AbortReason}");

        var denseTimes = new double[runs];
        var denseAllocsMb = new double[runs];
        var alreadyTimes = new double[runs];
        var nestTimes = new double[runs];
        var nestAllocsMb = new double[runs];

        for (var r = 0; r < runs; r++)
        {
            GC.Collect();
            GC.WaitForPendingFinalizers();
            GC.Collect();
            var allocBefore = GC.GetTotalAllocatedBytes(true);
            var sw = Stopwatch.StartNew();
            var res = service.Format(denseArgs);
            sw.Stop();
            var allocAfter = GC.GetTotalAllocatedBytes(true);
            if (res.Aborted || !res.Report.Verified || !res.Report.Idempotent)
                throw new InvalidOperationException($"Dense normalize run {r} failed: {res.AbortReason}");
            denseTimes[r] = sw.Elapsed.TotalMilliseconds;
            denseAllocsMb[r] = (allocAfter - allocBefore) / 1e6;

            sw.Restart();
            var resAlready = service.Format(alreadyArgs);
            sw.Stop();
            if (resAlready.Aborted || !resAlready.Report.Verified || resAlready.Changed)
                throw new InvalidOperationException($"Already-formatted run {r} failed: {resAlready.AbortReason}");
            alreadyTimes[r] = sw.Elapsed.TotalMilliseconds;

            GC.Collect();
            GC.WaitForPendingFinalizers();
            GC.Collect();
            var nestAllocBefore = GC.GetTotalAllocatedBytes(true);
            sw.Restart();
            var resNest = service.Format(nestArgs);
            sw.Stop();
            var nestAllocAfter = GC.GetTotalAllocatedBytes(true);
            if (resNest.Aborted || !resNest.Report.Verified || !resNest.Report.Idempotent)
                throw new InvalidOperationException($"Deep nesting run {r} failed: {resNest.AbortReason}");
            nestTimes[r] = sw.Elapsed.TotalMilliseconds;
            nestAllocsMb[r] = (nestAllocAfter - nestAllocBefore) / 1e6;
        }

        Array.Sort(denseTimes);
        Array.Sort(denseAllocsMb);
        Array.Sort(alreadyTimes);
        Array.Sort(nestTimes);
        Array.Sort(nestAllocsMb);

        var mid = runs / 2;
        var denseDetail = string.Create(CultureInfo.InvariantCulture,
            $"{denseSql.Length:N0} chars, {densePairs:N0} != → <> + 1 inserted ';', verified+idempotent, median of {runs}: {denseTimes[mid]:F1} ms ({denseAllocsMb[mid]:F1} MB alloc); already-formatted re-run: {alreadyTimes[mid]:F1} ms");
        var nestDetail = string.Create(CultureInfo.InvariantCulture,
            $"{nestSql.Length:N0} chars, {nestDepth}-deep nested COALESCE calls ({innerTerms:N0} inner terms), verified+idempotent, median of {runs}: {nestTimes[mid]:F1} ms, {nestAllocsMb[mid]:F1} MB allocated");

        Print("node.bqFormat.denseNormalize1MMs", denseTimes[mid], "ms", denseDetail);
        Print("node.bqFormat.deepNesting1MMs", nestTimes[mid], "ms", nestDetail);
        Print("node.bqFormat.deepNesting1MAllocatedMb", nestAllocsMb[mid], "MB", nestDetail);
    }

    private static void Print(string id, double value, string unit, string detail) =>
        Console.WriteLine(JsonSerializer.Serialize(new { id, value = Math.Round(value, 2), unit, detail }));
}
