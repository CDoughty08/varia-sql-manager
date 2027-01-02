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
        foreach (var invalid in new[] { "EXEC p", "SELECT 1; EXEC p; SELECT 2", "SELECT 1; UPDATE t SET x = 3; SELECT 2",
            "SELECT 1; IF 1=1 SELECT 2;", "SELECT * FROM t; SELECT 2;", "SELECT 1; SET NOEXEC ON; SELECT 2", "SET STATISTICS XML ON; SELECT 2",
            "SET STATISTICS IO, PROFILE ON; SELECT 2", "SET STATISTICS TIME, XML ON; SELECT 2",
            "SET STATISTICS TIME ON; SET NOEXEC ON; SELECT 2", "SELECT 1; SET STATISTICS IO ON; SELECT 2",
            "SELECT 1; SET STATISTICS TIME OFF; SELECT 2", "SELECT 1; SET STATISTICS IO, XML OFF;",
            "SELECT 1; SET STATISTICS IO OFF; EXEC p", "SELECT 1;\nGO\nSET STATISTICS TIME OFF;",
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
        static Task<RunStatement?> Failed(string source) =>
            QueryRunEvidence.SqlAsync(source, SqlScript.Parse(source), CancellationToken.None, failedSelectOnly: true);
        foreach (var source in new[] { "SELECT id, typo FROM dbo.T;", "SELECT 1/0", "SELECT * FROM t; SELECT 1/0;",
            "SELECT 1;\nGO\nSELECT 1/0;", "DECLARE @x int; SELECT missing FROM dbo.T;", "DECLARE @a int = 1; SELECT @a, missing FROM dbo.T;" })
        {
            var receipt = QueryRunEvidence.Finish(args with { Sql = source }, epoch, await Failed(source), [], 0, null);
            check(receipt is { Kind: "session", Start: 0, Schema: null, ResultId: null, Parts: null }
                && receipt.End == source.Length && receipt.ContextEpoch == epoch,
                "UI-662 failed read-only selections preserve only SQL session continuity: " + source);
        }
        foreach (var source in new[] { "USE db; SELECT 1/0", "SET NOCOUNT ON; SELECT 1/0", "SELECT 1/0; SET STATISTICS IO OFF",
            "SELECT 1/0;\nGO\nDELETE FROM dbo.T", "SELECT 1 INTO #t", "SELECT @x = 1", "SELECT NEXT VALUE FOR dbo.s",
            "UPDATE t SET id = 1", "EXEC p", "SELECT 1/0\nGO 2", "SELECT FROM" })
            check(await Failed(source) is null, "UI-662 refuses unverified session continuity: " + source);
        static Task<RunStatement?> Rejected(string source) => QueryRunEvidence.SqlAsync(source, SqlScript.Parse(source),
            CancellationToken.None, failedSelectOnly: true, syntaxRejected: true);
        const string typo = "SELECT Name,, Country FROM sales.Customer;";
        var retry = QueryRunEvidence.Finish(args with { Sql = typo }, epoch, await Rejected(typo), [], 0, null);
        check(await Failed(typo) is null && retry is { Kind: "session", ResultId: null, Schema: null, Parts: null }
            && retry.End == typo.Length && QueryRunEvidence.Begin(reuse, true, retry.ContextEpoch) == epoch
            && QueryRunEvidence.Finish(reuse, retry.ContextEpoch, await Parse(sql), [], 0, null)?.Kind == "select",
            "UI-748: a confirmed SELECT list syntax error preserves only the session, enabling hints on the next good run");
        foreach (var source in new[] { "SET NOCOUNT ON; " + typo, typo + " USE other;", "EXEC('SELECT a,,b')",
            "SELECT a,,b INTO #temp FROM dbo.T", typo + "\nGO\nSELECT 1;", "DELETE FROM dbo.T; " + typo, "SELECT @x = a,, b FROM t" })
            check(await Rejected(source) is null, "even a syntax error cannot vouch for a mixed or changing batch: " + source);
        check(await Failed("DECLARE @n int = NEXT VALUE FOR dbo.s; SELECT missing FROM dbo.T;") is null
            && await Failed("DECLARE @n int;") is null, "a nonliteral declaration or declaration alone is not a failed selection");
        check(epoch is not null && QueryRunEvidence.Begin(reuse, true, epoch) == epoch && QueryRunEvidence.Begin(reuse, false, epoch) is null
            && QueryRunEvidence.Begin(reuse, true, Guid.NewGuid().ToString()) is null && QueryRunEvidence.Begin(args, true, null) is null
            && QueryRunEvidence.Begin(args with { Parameters = [] }, false, null) is null
            && QueryRunEvidence.Begin(args with { RunHints = new("reuse", true, new('x', 500)) }, true, new('x', 500)) is null,
            "session continuity requires an unbroken epoch, no fallback to fresh and validated parameters");
        var parameterized = args with { Sql = "SELECT ? AS a;\nSELECT 1 AS b;", Database = null, NoDefaultDataset = true,
            Parameters = [new(Type: "INT64", Value: "1")], LineMap = [new(1, 1, 1), new(2, 2, 1)] };
        var validated = BigQueryParameters.Build(parameterized.Parameters).QueryParameters is { Count: > 0 };
        check(QueryRunEvidence.Begin(parameterized, false, null) is null
            && QueryRunEvidence.Begin(parameterized, false, null, parametersValidated: validated) is not null
            && QueryRunEvidence.Begin(parameterized, true, null, parametersValidated: validated) is null,
            "a parameterized script needs a validated BigQuery payload and the same session proof as any other script");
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
        const string many = "/*😀*/ DECLARE @x int = 2; SET NOCOUNT ON; SELECT @x AS a; SELECT @x AS a;\r\nGO\r\nSELECT 3 AS a;";
        check(QueryRunEvidence.Begin(args with { Sql = many, LineMap = [new(1, 1, 1), new(2, 2, 1)] }, false, null) is not null,
            "an exact segmented preamble remains eligible for source validation by the renderer");
        var plan = await Parse(many);
        var one = set with { Columns = [set.Columns[0]] };
        var two = one with { Index = 1, ResultId = 20 };
        var three = one with { Index = 2, ResultId = 21, BatchNumber = 2 };
        var seen = new RunObservations();
        seen.Add(0, [first]);
        seen.Add(2, [first]);
        foreach (var (prefix, suffix) in new[]
        {
            ("set statistics time,io on;", ""),
            ("SET STATISTICS TIME OFF; SET NOCOUNT ON; SET STATISTICS IO ON;", ""),
            ("SET STATISTICS TIME, IO ON;", "\r\nSET STATISTICS IO,TIME OFF;"),
            ("SET STATISTICS IO ON; SET STATISTICS TIME ON;", "\nSET STATISTICS IO OFF; SET STATISTICS TIME OFF;")
        })
        {
            var source = prefix + "\r\nSELECT 1 AS a;" + suffix;
            var statement = await Parse(source);
            check(QueryRunEvidence.Finish(args with { Sql = source }, epoch, statement, [one], 0, null, observations: seen)
                is { Kind: "batch", Parts: [{ ResultId: 19, Schema.Length: 1 } part] } proofWithOptions && proofWithOptions.End == part.End &&
                source[part.Start..part.End] == "SELECT 1 AS a;" &&
                QueryRunEvidence.Finish(args with { Sql = source }, epoch, statement, [one, two], 0, null)?.Parts is null,
                "message-only statistics preserve the exact SELECT and schema only for a matching grid: " + prefix);
        }
        QueryRunProof? Batch(List<ResultDescriptor> results, int discarded = 0) =>
            QueryRunEvidence.Finish(args with { Sql = many }, epoch, plan, results, discarded, null, observations: seen);
        check(Batch([one, two, three]) is { Kind: "batch", Batches: 2, Parts: [
                { ResultId: 19, BatchNumber: 1, Schema.Length: 1 } a, { ResultId: 20, Schema: null } b, { ResultId: 21, BatchNumber: 2 } c] }
            && many[a.Start..a.End] == "SELECT @x AS a;" && many[b.Start..b.End] == "SELECT @x AS a;"
            && b.Start > a.End && many[c.Start..c.End] == "SELECT 3 AS a;",
            "safe preambles, GO and identical same-line projections keep distinct UTF-16 source offsets and schemas");
        check(Batch([one, three])?.Parts is null && Batch([one, two, three], 1)?.Parts is null
            && Batch([one, two, three, three])?.Parts is null
            && Batch([one, two with { ResultId = 19 }, three])?.Parts is null
            && Batch([one, two with { BatchNumber = 2 }, three])?.Parts is null
            && Batch([one, two with { Kind = "executionPlan" }, three])?.Parts is null
            && Batch([one, two with { Columns = set.Columns }, three])?.Parts is null
            && Batch([one, two with { Columns = [new("wrong", "int", "text")] }, three])?.Parts is null
            && Batch([one, two with { Incomplete = true }, three])?.Parts is null,
            "a skipped, injected, repeated, partial, plan, misplaced or misshapen set vetoes all positional links");
        const string implicitSql = "SELECT t.a FROM t; SELECT t.b FROM t;";
        var implicitPlan = await Parse(implicitSql);
        check(QueryRunEvidence.Finish(args with { Sql = implicitSql }, epoch, implicitPlan, [one, two], 0, null) is { Parts: null },
            "an implicit source column with the wrong name vetoes a shape match");
        const string collated = "SELECT t.n COLLATE Latin1_General_CI_AS FROM (SELECT 'x' AS n) t; SELECT 2 AS a;";
        var unnamedGrid = one with { Columns = [new("", "varchar", "text")] };
        var namedGrid = one with { Columns = [new("a", "varchar", "text")] };
        var collatedPlan = await Parse(collated);
        var namedCollationSql = collated.Replace("CI_AS FROM", "CI_AS AS a FROM");
        var namedCollationPlan = await Parse(namedCollationSql);
        check(QueryRunEvidence.Finish(args with { Sql = collated }, epoch, collatedPlan, [unnamedGrid, two], 0, null)
                is { Parts: [{ ResultId: 19 }, { ResultId: 20 }] } &&
            QueryRunEvidence.Finish(args with { Sql = collated }, epoch, collatedPlan, [namedGrid, two], 0, null) is { Parts: null } &&
            QueryRunEvidence.Finish(args with { Sql = namedCollationSql }, epoch, namedCollationPlan, [namedGrid, two], 0, null)
                is { Parts: [{ ResultId: 19 }, { ResultId: 20 }] } &&
            QueryRunEvidence.Finish(args with { Sql = namedCollationSql }, epoch, namedCollationPlan, [unnamedGrid, two], 0, null)
                is { Parts: null },
            "a collated column has an empty result name unless explicitly aliased and both names must match exactly");
        check(await Parse(string.Concat(Enumerable.Repeat("SELECT 1;", QueryRunEvidence.MaxParts + 1))) is null,
            "parts are bounded before collecting any links");
        const string script = "-- 😀\r\nSELECT 1 AS a; SELECT 2 AS a;";
        var child = new BigQueryChild("child_1", "US", 1, true, "SELECT", null, null, null, ScriptStartLine: 2,
            ScriptStartColumn: 1, ScriptFrameCount: 1, ScriptEvaluationKind: "STATEMENT", Project: "varia-a");
        var other = child with { Id = "child_2", ScriptStartColumn = 16 };
        QueryRunProof? Children(BigQueryChild firstChild, bool complete = true, long? count = 2, bool paired = true,
            bool schema = true, long? firstTotal = 300, ResultDescriptor? firstGrid = null)
        {
            var observed = new RunObservations();
            observed.Add(0, schema ? [first] : null, other, 200);
            if (paired) observed.Add(1, schema ? [first] : null, firstChild, firstTotal);
            var statement = QueryRunEvidence.GoogleScript(script, "varia-a", "US", "parent", count, [other, firstChild], complete, observed);
            return QueryRunEvidence.Finish(args with { Sql = script, RunHints = new("initial", schema) }, epoch, statement,
                [one with { RowsTotal = 200 }, firstGrid ?? (two with { RowsRead = 300, RowsTotal = 300 })], 0, null, true, observed);
        }
        check(Children(child) is { JobVerified: true, TotalVerified: null, Parts: [
                { ResultId: 20, JobId: "child_1", TotalVerified: true } left, { ResultId: 19, JobId: "child_2", TotalVerified: true } right] }
            && script[left.Start..left.End] == "SELECT 1 AS a;" && script[right.Start..right.End] == "SELECT 2 AS a;",
            "BigQuery matches exact frames to independently verified child pages even when listing order differs");
        check(Children(child, schema: false, firstTotal: null) is { Parts: [
                { Index: 1, Schema: null, TotalVerified: null }, { Index: 0, Schema: null, TotalVerified: true }] }
            && Children(child, firstTotal: 299) is { Parts: [{ Schema.Length: 1, TotalVerified: null }, { TotalVerified: true }] },
            "absent or conflicting child totals leave sibling counts and independent schemas intact");
        var matched = two with { RowsRead = 300, RowsTotal = 300 };
        foreach (var inconsistent in new[] { matched with { RowsRead = 299 }, matched with { RowsTotal = 301 },
            matched with { RowsStored = 301 }, matched with { RowsAvailable = 301 } })
            check(Children(child, firstGrid: inconsistent) is { Parts: [{ TotalVerified: null }, { TotalVerified: true }] },
                "the original grid descriptor must agree with its own reported total");
        const long unsafeTotal = BigQueryLimits.MaxSafeInteger + 1;
        check(Children(child, firstTotal: unsafeTotal, firstGrid: two with { RowsRead = unsafeTotal, RowsTotal = unsafeTotal })
                is { Parts: [{ TotalVerified: null }, { TotalVerified: true }] }
            && Children(child, firstTotal: 0, firstGrid: two with { RowsRead = 0, RowsTotal = 0, RowsAvailable = 0, RowsStored = 0 })
                is { Parts: [{ TotalVerified: true }, { TotalVerified: true }] },
            "a reported zero is distinct from an unknown or unsafe total");
        foreach (var bad in new[] { child with { ScriptStartColumn = 16 }, child with { ScriptStartLine = 1 },
            child with { ScriptEvaluationKind = "EXPRESSION" }, child with { ScriptFrameCount = 2 }, child with { InProcedure = true },
            child with { Project = "other" }, child with { Location = "EU" }, child with { Id = "parent" }, child with { Id = other.Id },
            child with { Done = false }, child with { StatementType = "INSERT" } })
            check(Children(bad) is { Parts: null }, "no links or totals from an ambiguous script frame or job");
        check(Children(child, false) is { Parts: null } && Children(child, count: 3) is { Parts: null }
            && Children(child, count: null) is { Parts: null } && Children(child, paired: false) is { Parts: null },
            "a missing page, incomplete or unknown listing permits only a whole-run summary");
        foreach (var unsupported in new[] { "SELECT 1; CALL p();", "EXECUTE IMMEDIATE 'SELECT 1'; SELECT 1;",
            "SELECT 1; INSERT t SELECT 2;", "SELECT * FROM t; SELECT 1;", "IF true THEN SELECT 1; END IF; SELECT 2;" })
            check(QueryRunEvidence.GoogleScript(unsupported, "varia-a", "US", "p", null, null, false, null) is null,
                "no positional mapping for unproved scripts: " + unsupported);
        var wideScript = new RunObservations();
        var escaped = Enumerable.Range(1, 16).Select(i => first with { Ordinal = i, Name = new('列', 128) }).ToArray();
        var repeated = Enumerable.Range(0, 16).Select(i => one with { ResultId = (uint)i + 1, Index = i, RowsTotal = 200,
            Columns = [.. Enumerable.Repeat(one.Columns[0], 16)] }).ToList();
        foreach (var s in repeated) wideScript.Add(s.Index, escaped, child with { Id = new((char)('a' + s.Index), 1024) }, 200);
        var maximumScript = new RunStatement("batch", 0, 32, Projections: [.. repeated.Select(s =>
            new RunProjection(2 * s.Index, 2 * s.Index + 2, 1, new string?[16], s.Index, new string((char)('a' + s.Index), 1024)))]);
        var maximumProof = QueryRunEvidence.Finish(args, epoch, maximumScript, repeated, 0, null, true, wideScript);
        check(wideScript.Remaining == 0 && maximumProof?.Parts is { } all && all.Sum(p => p.Schema?.Length) == QueryRunEvidence.MaxColumns
            && all.All(p => p.TotalVerified == true)
            && JsonSerializer.SerializeToUtf8Bytes(maximumProof).Length < 256 * 1024,
            "even 16 maximum child IDs and escaped names share the envelope and column allowance");
        var full = new RunObservations();
        full.Add(0, [.. Enumerable.Repeat(first, QueryRunEvidence.MaxColumns)], other, 200);
        full.Add(1, [first], child, 300);
        check(full.Remaining == 0 && !full.Columns.ContainsKey(1) && full.Children[child.Id].ReportedTotal == 300,
            "the column allowance never suppresses the independent child total");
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
