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
///   <item>Dense normalize edits (~120,000 <c>!=</c> → <c>&lt;&gt;</c>) plus an inserted trailing <c>;</c> and its already-formatted 2nd-pass fast path</item>
///   <item>Repeated 120-deep nested function call statements (~600K chars, keeping output under the 1M cap; guards O(n) allocation vs O(n·depth))</item>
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

        // 2. Repeated 120-deep nested function-call statements (~600K chars input, formatted output well under 1M cap;
        // stays within DefaultMaxNestingDepth=128 and exposes O(n·depth) ~3.9 GB allocation regressions vs ~1.2 GB O(n)).
        const int nestDepth = 120;
        const int targetNestChars = 600_000;
        var oneStmtSb = new StringBuilder(700);
        oneStmtSb.Append("select ");
        for (var d = 0; d < nestDepth; d++)
        {
            oneStmtSb.Append('f');
            oneStmtSb.Append(d);
            oneStmtSb.Append('(');
        }
        oneStmtSb.Append('a');
        oneStmtSb.Append(')', nestDepth);
        oneStmtSb.Append(" from t;\n");
        var oneStmt = oneStmtSb.ToString();
        var nestStmtCount = Math.Max(1, targetNestChars / oneStmt.Length);
        var nestSb = new StringBuilder(nestStmtCount * oneStmt.Length + 16);
        for (var s = 0; s < nestStmtCount; s++) nestSb.Append(oneStmt);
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
            $"{denseSql.Length:N0} chars, {densePairs:N0} != → <> + 1 inserted ';', verified+idempotent, median of {runs}: {denseTimes[mid]:F1} ms ({denseAllocsMb[mid]:F1} MB alloc)");
        var alreadyDetail = string.Create(CultureInfo.InvariantCulture,
            $"{warmDense.FormattedSql.Length:N0} chars already-formatted dense output (byte-identical 2nd-pass fast path), verified+idempotent, median of {runs}: {alreadyTimes[mid]:F1} ms");
        var nestDetail = string.Create(CultureInfo.InvariantCulture,
            $"{nestSql.Length:N0} chars ({nestStmtCount:N0} × {nestDepth}-deep nested function statements, {warmNest.FormattedSql.Length:N0} formatted chars), verified+idempotent, median of {runs}: {nestTimes[mid]:F1} ms, {nestAllocsMb[mid]:F1} MB allocated");

        Print("node.bqFormat.denseNormalize1MMs", denseTimes[mid], "ms", denseDetail);
        Print("node.bqFormat.alreadyFormatted1MMs", alreadyTimes[mid], "ms", alreadyDetail);
        Print("node.bqFormat.deepNesting1MMs", nestTimes[mid], "ms", nestDetail);
        Print("node.bqFormat.deepNesting1MAllocatedMb", nestAllocsMb[mid], "MB", nestDetail);
    }

    private static void Print(string id, double value, string unit, string detail) =>
        Console.WriteLine(JsonSerializer.Serialize(new { id, value = Math.Round(value, 2), unit, detail }));
}
