using System.Text.Json;
using Varia.Backend.BigQuery;
using Varia.Backend.Plans;

namespace Varia.Backend.Tests;

internal static class QueryRunEvidenceChecks
{
    public static async Task RunAsync(Action<bool, string> check)
    {
        const string sql = "/*😀*/\r\n  SELECT 1 AS a, CAST(NULL AS varchar(20)) AS a;";
        static Task<RunStatement?> Parse(string source) => QueryRunEvidence.SqlAsync(source, SqlScript.Parse(source), CancellationToken.None);
        var parsed = await Parse(sql);
        check(parsed is { Kind: "select", Width: 2 } && parsed.Start == sql.IndexOf("SELECT", StringComparison.Ordinal) && parsed.End == sql.Length,
            "execution proof maps the only SELECT from UTF-16 source offsets, including its terminator");
        foreach (var invalid in new[] { "EXEC p", "SELECT 1; SELECT 2", "SET STATISTICS XML ON; SELECT 2",
            "USE b\nGO\nDELETE FROM t", "USE b; DELETE FROM t", "SELECT 1\nGO 2", "SELECT 1 INTO #t",
            "BEGIN SELECT 1 END", "SELECT @n = 1", "SELECT 1 AS x FOR XML AUTO", "SELECT FROM" })
            check(await Parse(invalid) is null, "no observation for an ambiguous execution: " + invalid);
        check(await Parse("DELETE FROM t OUTPUT deleted.id") is { Kind: "dml" }, "a write that produces rows is still a write");
        check(QueryRunEvidence.GoogleSql("SELECT 1; SELECT 2", "SELECT") is null
            && QueryRunEvidence.GoogleSql("SELECT 1", "DELETE") is null
            && QueryRunEvidence.GoogleSql("DELETE FROM t WHERE true", "DELETE") is { Kind: "dml" },
            "GoogleSQL requires a single matching completed job kind");

        var estimate = new EstimatedPlanArgs("con", "tab", Guid.NewGuid().ToString(), "db", sql, ObserveScope: true);
        var response = new EstimatedPlanResult([new("<plan/>", 1, 1)], "db");
        static Task<EstimatedPlanResult> Scope(EstimatedPlanArgs request, EstimatedPlanResult result, CancellationToken token = default) =>
            SqlService.EstimateScopeAsync(request, EstimatedPlanScript.Parse(request.Sql, 1), result, token);
        check((await Scope(estimate, response)).Scope is { WholeRun: false } scope && scope.RequestId == estimate.RequestId &&
            scope.Start == parsed?.Start && scope.End == sql.Length, "the estimate request owns the exact UTF-16 statement");
        check((await Scope(estimate with { ObserveScope = false }, response)).Scope is null
            && (await Scope(estimate, response with { Plans = [] })).Scope is null
            && (await Scope(estimate, response, new CancellationToken(true))).Scope is null,
            "disabled, empty or cancelled estimates have no scope");
        foreach (var source in new[] { "SELECT 1; SELECT 2", "SELECT 1\nGO 2", "EXEC p", "DECLARE @v int; SELECT @v" })
            check((await Scope(estimate with { Sql = source }, response)).Scope is { Start: 0, WholeRun: true } whole
                && whole.End == source.Length, "ambiguous estimates remain labelled as a whole compilation");
        check((await Scope(estimate, response with { Plans = [response.Plans[0], response.Plans[0]] })).Scope?.WholeRun == true,
            "multiple retained documents never imply a position within the source");

        var args = new QueryArgs("con", "tab", "db", sql, Guid.NewGuid().ToString(), 0, 0, RunHints: new("initial", true));
        var epoch = QueryRunEvidence.Begin(args, false, null);
        var reuse = args with { RunHints = new("reuse", true, epoch) };
        check(epoch is not null && QueryRunEvidence.Begin(reuse, true, epoch) == epoch && QueryRunEvidence.Begin(reuse, false, epoch) is null
            && QueryRunEvidence.Begin(reuse, true, Guid.NewGuid().ToString()) is null && QueryRunEvidence.Begin(args, true, null) is null
            && QueryRunEvidence.Begin(args with { Parameters = [] }, false, null) is null
            && QueryRunEvidence.Begin(args with { RunHints = new("reuse", true, new('x', 500)) }, true, new('x', 500)) is null,
            "session continuity requires an unbroken epoch, no fallback to fresh and no parameters");
        var first = QueryRunEvidence.SqlColumn(1, "a", "decimal", null, false, 38, 12, null);
        var second = QueryRunEvidence.SqlColumn(2, "a", "varchar", 20, false, null, null, true);
        check(first is { Type: "decimal(38,12)", Nullable: null } && second is { Type: "varchar(20)", Nullable: true }
            && QueryRunEvidence.SqlColumn(1, new('x', 129), "db.dbo.int", null, false, null, null, false) is { Name: null, Type: null, Nullable: false }
            && QueryRunEvidence.SqlColumn(1, "a", "numeric", null, false, 10, null, false).Type is null,
            "raw SQL type facets neither use clipped names nor synthesize nullable, size or scale");
        var set = new ResultDescriptor(19, 0, 1, 1, "rows", [new("a", "decimal", "text"), new("a", "varchar", "text")],
            200, 100, 100, 1, 0, "complete", "rowLimit", false);
        var proof = QueryRunEvidence.Finish(args, epoch, parsed, [set], 0, [first, second]);
        check(proof is { Kind: "select", ResultId: 19, Schema: [{ Ordinal: 1 }, { Ordinal: 2 }] },
            "row limits do not clip schema or break duplicate-name output ordinals");
        foreach (var unsafeName in new[] { "x\u200By", "x\u200Dy", "x\U000E0001y", "x\uD800", "\uDC00y", "x\ty", "x\u2028", "x\u2029" })
        {
            var column = QueryRunEvidence.SqlColumn(1, unsafeName, "int", null, false, null, null, false);
            check(QueryRunEvidence.Finish(args, epoch, parsed, [set], 0, [column, second]) is
                { ResultId: 19, Schema: [{ Ordinal: 1, Name: null, Type: "int", Nullable: false }, { Ordinal: 2, Name: "a" }] },
                "unsafe Unicode drops only the offending SQL Server column name from the receipt");
        }
        foreach (var safeName in new[] { "x\U0001F600y", "  " })
            check(QueryRunEvidence.SqlColumn(1, safeName, "int", null, false, null, null, false).Name == safeName,
                "valid supplementary characters and spaces survive unmodified in observed names");
        check(QueryRunEvidence.Finish(args, epoch, parsed, [set], 0, [second, first]) is { ResultId: 19, Schema: null }
            && QueryRunEvidence.Finish(args, epoch, parsed, [set], 0, [first]) is { ResultId: 19, Schema: null }
            && QueryRunEvidence.Finish(args, epoch, parsed, [set with { Incomplete = true }], 0, [first, second]) is { ResultId: null, Schema: null }
            && QueryRunEvidence.Finish(args, epoch, parsed, [set, set], 0, [first, second]) is { ResultId: null, Schema: null }
            && QueryRunEvidence.Finish(args, epoch, new("dml", 0, 4), [set], 0, [first, second]) is { ResultId: null, Schema: null },
            "a clipped or reordered schema, incomplete set, extra set or trigger cannot prove additional facts");
        using var raw = JsonDocument.Parse("""{"fields":[{"name":"a","type":"STRING","mode":"REQUIRED"},{"name":"b","type":"INT64","mode":"REPEATED"},{"name":"c","type":"BYTES"},{"name":"d","type":"NUMERIC","precision":"9","mode":"NULLABLE"}]}""");
        check(QueryRunEvidence.GoogleColumns(raw.RootElement) is [{ Ordinal: 1, Name: "a", Type: "STRING", Nullable: false },
            { Type: null, Nullable: null }, { Type: null, Nullable: null }, { Type: null, Nullable: true }],
            "the original BigQuery schema is read in order without inventing missing modes or losing type parameters");
        using var oversized = JsonDocument.Parse($$"""{"fields":[{"name":"{{new string('x', 65_536)}}","type":"INTEGER","mode":"REQUIRED"}]}""");
        check(QueryRunEvidence.GoogleColumns(oversized.RootElement) is [{ Name: null, Type: "INT64", Nullable: false }],
            "oversized field names are omitted before materializing a managed string");
        using var unicode = JsonDocument.Parse("""{"fields":[{"name":"a\uD800","type":"INT64","mode":"REQUIRED"},{"name":"b\u200B","type":"BOOL","mode":"NULLABLE"},{"name":"c\uD83D\uDE00","type":"STRING","mode":"REQUIRED"}]}""");
        check(QueryRunEvidence.GoogleColumns(unicode.RootElement) is [
            { Ordinal: 1, Name: null, Type: "INT64", Nullable: false }, { Ordinal: 2, Name: null, Type: "BOOL", Nullable: true },
            { Ordinal: 3, Name: "c\U0001F600", Type: "STRING", Nullable: false }],
            "malformed and hidden BigQuery names leave the remaining schema and ordinal evidence intact");
        var worst = Enumerable.Range(1, QueryRunEvidence.MaxColumns).Select(n => first with { Ordinal = n, Name = new('列', 128) }).ToArray();
        var wide = set with { Columns = [.. worst.Select(_ => set.Columns[0])] };
        var bounded = QueryRunEvidence.Finish(args, epoch, new("select", 0, 5), [wide], 0, worst);
        check(bounded?.Schema?.Length == QueryRunEvidence.MaxColumns && JsonSerializer.SerializeToUtf8Bytes(bounded).Length < 256 * 1024,
            "the widest escaped execution evidence fits the metadata cap");
        using var job = JsonDocument.Parse("""{"jobReference":{"jobId":"job_1","projectId":"varia-a","location":"US"}}""");
        check(QueryRunEvidence.MatchesPage(job.RootElement, "varia-a", "job_1", "US")
            && !QueryRunEvidence.MatchesPage(job.RootElement, "varia-a", "job_2", "US")
            && !QueryRunEvidence.MatchesPage(job.RootElement, "varia-a", "job_1", "EU")
            && !QueryRunEvidence.MatchesPage(job.RootElement, "other", "job_1", "US"),
            "a first result page must match the exact job that completed");
        check(BigQueryJobHistory.Detail(job.RootElement, "varia-a")?.ReferenceVerified == true
            && BigQueryJobHistory.Detail(job.RootElement, "other")?.ReferenceVerified is null,
            "the requested project is never its own verification");
    }
}
