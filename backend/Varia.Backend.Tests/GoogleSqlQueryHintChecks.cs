using System.Text.Json;
using TableField = Google.Apis.Bigquery.v2.Data.TableFieldSchema;
using Varia.Backend.BigQuery;
using Varia.Backend.Language;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

internal static class GoogleSqlQueryHintChecks
{
    private const string Project = "varia-emulator";
    private const string Dataset = "Sales";
    private static readonly string Document = Guid.NewGuid().ToString();
    private static readonly string[] Both = ["outputType", "nullability"];

    private static QueryHintResult Bind(string sql, string[]? families = null, BigQueryLookup? lookup = null,
        string? connection = null, Func<string, BigQueryTabSession?>? find = null, string? dataset = Dataset,
        Func<DatabaseIndex, bool>? current = null, QueryHintSpan? focus = null, CancellationToken token = default)
    {
        var context = new LanguageContext(Providers.BigQuery, connection, Project: Project, Dataset: dataset);
        var request = new QueryHintRequest(Guid.NewGuid().ToString(), Document, 1, sql, context, families ?? Both, focus);
        request.Validate();
        var facts = new QueryHintBuilder(request, connection is null ? null : 0);
        using var leases = lookup?.LeaseScope();
        GoogleSqlQueryHints.Bind(request, lookup, facts, token, () =>
            GoogleSqlHintContext.Capture(context, connection is null ? null : Project, find?.Invoke(Document)), current ?? (_ => false));
        return facts.Build();
    }

    internal static void Run(Action<bool, string> check, BigQueryConnection connection)
    {
        Fixtures(check);
        Expressions(check);
        ProjectionSites(check);
        Stars(check);
        PersistentStars(check, connection);
        Mappings(check);
        Limits(check);
        Metadata(check, connection);
    }

    private sealed record Fixture(string Id, string Provider, string Text, Output[] Outputs);
    private sealed record Output(string Expression, string? Name, string? Type, bool? Nullable, int? Ordinal);

    private static void Fixtures(Action<bool, string> check)
    {
        var path = Path.Combine(AppContext.BaseDirectory, "Fixtures", "query-hints", "projections.json");
        var fixtures = JsonSerializer.Deserialize<Fixture[]>(File.ReadAllText(path), JsonSerializerOptions.Web)!
            .Where(f => f.Provider == Providers.BigQuery).ToArray();
        check(fixtures.Length >= 4, "shared GoogleSQL projection fixtures are present");
        foreach (var fixture in fixtures)
        {
            var result = Bind(fixture.Text);
            var actual = result.Items.Skip(1).Select(item => new Output(fixture.Text[item.Span.Start..item.Span.End],
                item.Name?.Value, item.Type?.Value?.Base, item.Nullable?.Value, item.Ordinal));
            check(result.Items.FirstOrDefault() is { Id: 0, Kind: "scope", Span.Start: 0, ReturnsRows: true } scope &&
                scope.Span.End == fixture.Text.Length && result.Items.Skip(1).All(i => i.Scope == 0) &&
                result.Edges.Count == 0 && actual.SequenceEqual(fixture.Outputs) &&
                result.IsIncomplete == fixture.Outputs.Any(output => output.Type is null),
                fixture.Id + " has exact UTF-16 expression spans, syntax names, ordinals and known facets");
        }
    }

    private static void Expressions(Action<bool, string> check)
    {
        foreach (var fn in new[] { "CURRENT_DATE", "CURRENT_DATETIME", "CURRENT_TIME", "CURRENT_TIMESTAMP" })
        {
            var query = $"DECLARE `{fn}` STRING; SELECT {fn}, {fn} AS stamp, `{fn}`";
            check(Bind(query).Items is [_, { Name: null, Type: null, Nullable: null },
                    { Name.Value: "stamp", Type: null, Nullable: null }, { Type.Value.Base: "STRING" } last] &&
                last.Name?.Value == fn, "niladic calls cannot bind to an identically named local " + fn);
        }
        check(Bind("SELECT t.CURRENT_TIMESTAMP FROM t").Items is [_, { Name.Value: "CURRENT_TIMESTAMP" }],
            "qualified CURRENT_TIMESTAMP is still a column");
        var result = Bind("SELECT 1");
        check(result is { IsIncomplete: false, Items: [{ Id: 0, ReturnsRows: true },
            { Id: 1, Scope: 0, Span.Start: 7, Span.End: 8, Ordinal: 1, Type.Value.Base: "INT64", Type.Evidence: "inferred",
                Nullable.Value: false, Nullable.Evidence: "inferred" }] }, "GoogleSQL literal does not need a connection");
        check(Bind("SELECT TRUE", ["outputType"]).Items is [_, { Type.Value.Base: "BOOL", Nullable: null }] &&
            Bind("SELECT NULL", ["nullability"]) is { IsIncomplete: false, Items: [_, { Type: null, Nullable.Value: true }] } &&
            Bind("SELECT mystery FROM Orders", ["ordinal"]) is { IsIncomplete: false, Items: [_, { Ordinal: 1, Type: null, Nullable: null }] } &&
            Bind("SELECT 1", ["lineage"]) is { Items.Count: 0, Reasons: ["unsupported"] } &&
            Bind("SELECT 1", ["outputType", "lineage"]) is { Reasons: ["unsupported"], Items: [_, { Type.Value.Base: "INT64" }] },
            "GoogleSQL supports independent families and marks partial family coverage");
        const string focused = "DECLARE x INT64; SELECT 1; SELECT x; SELECT 2;";
        var at = focused.IndexOf("SELECT x", StringComparison.Ordinal);
        check(Bind(focused, ["outputType"], focus: new(at, at + 6)) is { IsIncomplete: false,
            Items: [{ Kind: "scope", Id: 0 }, { Name.Value: "x", Type.Value.Base: "INT64", Ordinal: 1 }] },
            "GoogleSQL limits projections to the requested scope while retaining earlier declarations");
        var literals = Bind("SELECT -7, 2.5, 3e2, FALSE, 'text', b'bytes', DATE '2025-01-01', NUMERIC '1.25'");
        check(!literals.IsIncomplete && literals.Items.Skip(1).Select(i => i.Type?.Value?.Base)
            .SequenceEqual(["INT64", "FLOAT64", "FLOAT64", "BOOL", "STRING", "BYTES", "DATE", "NUMERIC"]) &&
            literals.Items.Skip(1).All(i => i.Nullable?.Value == false), "GoogleSQL literals use canonical native type names");
        check(Bind("SELECT SAFE_CAST('x' AS INT64), CAST((TRUE) AS STRING), CAST(NULL AS BOOLEAN)").Items is
            [_, { Type.Value.Base: "INT64", Nullable.Value: true }, { Type.Value.Base: "STRING", Nullable.Value: false },
                { Type.Value.Base: "BOOL", Nullable.Value: true }], "SAFE_CAST allows failure and CAST propagates proven nullability");
        check(Bind("DECLARE a, b STRING(20); DECLARE c DEFAULT 4; SELECT A AS x, b, c; SELECT c;").Items is
            [{ Kind: "scope" }, { Name.Value: "x", Type.Value.Base: "STRING", Type.Value.Capacity: null, Nullable: null },
                { Type.Value.Base: "STRING" }, { Type.Value.Base: "INT64", Nullable: null }, { Kind: "scope", Id: 4 },
                { Scope: 4, Ordinal: 1, Type.Value.Base: "INT64" }], "local declaration order, case and target-only parameters");
        check(Bind("DECLARE a INT64; DECLARE A STRING; SELECT a;") is { Items.Count: 0, Reasons: ["ambiguous"] } &&
            Bind("SELECT a; DECLARE a INT64; SELECT a;").Items is [_, { Type: null }],
            "duplicate and later declarations cannot rewrite earlier references");
        check(Bind("SELECT s.*, 7 FROM Sales.Orders AS s;") is { Items: [_, { Kind: "star", Span.Start: 7, Span.End: 10 },
            { Type.Value.Base: "INT64", Ordinal: null }], Reasons: ["unknownWidth"] }, "qualified star leaves an ordinal gap");
        foreach (var query in new[] { "SELECT @p", "SELECT 18446744073709551616", "SELECT foo(7)", "SELECT [1,2]",
            "SELECT STRUCT(7 AS x)", "SELECT 1 + 2", "SELECT CAST([1] AS ARRAY<INT64>)" })
            check(Bind(query) is { IsIncomplete: true } partial && partial.Items.All(i => i.Type is null && i.Nullable is null),
                "GoogleSQL avoids guessing unsupported expression types for " + query);
        foreach (var query in new[] { "SELECT 1 UNION ALL BY NAME SELECT 2", "SELECT 1 FROM (SELECT 2) AS t",
            "SELECT 1 FROM UNNEST([1]) AS x", "SELECT 1 FROM a LEFT JOIN b ON a.id=b.id", "SELECT 1 GROUP BY 1",
            "WITH c AS (SELECT 1) SELECT 1 FROM c", "SET @@dataset_id='other'; SELECT 1", "SELECT AS STRUCT 1 AS x",
            "SELECT CAST(7 AS", "SELECT 'open" })
            check(Bind(query) is { IsIncomplete: true, Items.Count: 0 }, "GoogleSQL suppresses unproven scope " + query);
    }

    private static void Stars(Action<bool, string> check)
    {
        const string sql = "WITH src AS (SELECT 1 AS id, '🌊' AS note, 3 AS value_col)\r\n" +
            "SELECT s.* EXCEPT (note) REPLACE (CAST(2 AS STRING) AS value_col), * FROM src s";
        foreach (var family in new[] { "starCount", "starPreview", "starAction" })
        {
            var result = Bind(sql, [family]);
            check(result is { Projections: null, Reasons: ["unknownWidth"], Items: [_, { Kind: "source", Local: true, Name.Value: "s" },
                    { Kind: "star", Source: 1, Type: null }, { Kind: "star", Source: 1 }] } &&
                sql[result.Items[2].Span.Start..result.Items[2].Span.End] == "s.* EXCEPT (note) REPLACE (CAST(2 AS STRING) AS value_col)",
                family + " keeps the exact GoogleSQL modifier span and one local source, without inferring replacement types");
        }
        var joined = Bind("SELECT *, r.* FROM (SELECT 1 AS id, 2 AS x) l JOIN (SELECT 3 AS id, 4 AS y) r USING (id)", ["starAction"]);
        check(joined is { Projections: null, Items: [_, { Local: true, Name.Value: "l" }, { Local: true, Name.Value: "r" },
                { Sources: [1, 2] }, { Source: 2 }] },
            "local GoogleSQL USING preserves source order and resolves the exact qualifier separately");
        const string rewrite = "SELECT * REPLACE (7 AS id) FROM (SELECT 1 AS id, 2 AS lhs) l JOIN (SELECT 1 AS id, 3 AS rhs) r ";
        foreach (var family in new[] { "starCount", "starAction", "starPreview" })
        {
            check(Bind(rewrite + "USING (id)", [family]).Items is [_, { Local: true }, { Local: true }, { Sources: [1, 2] }],
                family + " permits REPLACE on the one coalesced USING key");
            check(Bind(rewrite + "ON l.id = r.id", [family]).Items is [_, { Kind: "star", Source: null, Sources: null }],
                family + " does not bind REPLACE to two independent output columns");
        }
        foreach (var expression in new[] { "COUNT(*)", "2 * 3" })
            check(Bind($"SELECT * REPLACE ({expression} AS a) FROM (SELECT {expression} AS a) d", ["starAction"])
                is { Items: [_, { Local: true }, { Source: 1 }] }, "valid GoogleSQL star operand in a local shape and REPLACE: " + expression);
        foreach (var text in new[]
        {
            "SELECT COUNT(*), 7 * 3", "SELECT * FROM Sales.Orders", "SELECT * FROM (SELECT * FROM Sales.Orders) s",
            "SELECT * FROM (SELECT 1, 2) s", "SELECT * FROM (SELECT 1 AS x, 2 AS X) s",
            "SELECT * FROM (SELECT AS VALUE 1) s", "SELECT * FROM (SELECT AS STRUCT 1 AS x) s",
            "SELECT * FROM (SELECT 1 AS x) a JOIN (SELECT 2 AS y) b USING (missing)",
            "SELECT x.* FROM (SELECT STRUCT(1 AS y) AS x) src",
            "SELECT * EXCEPT (missing) FROM (SELECT 1 AS id) s", "SELECT * REPLACE (2 AS missing) FROM (SELECT 1 AS id) s",
            "SELECT * FROM (SELECT 1 + * AS bogus) d", "SELECT * REPLACE (1 + * AS a) FROM (SELECT 1 AS a) d",
            "SELECT *, 1 + * AS bogus FROM (SELECT 1 AS a) d",
            "WITH src AS (SELECT 1 AS x) SELECT * FROM SRC",
            "WITH src AS (SELECT 1 AS x) SELECT * FROM src a CROSS JOIN src A",
            "SET @@dataset_id = 'other'; SELECT * FROM (SELECT 1 AS x) s",
            "SELECT * FROM " + string.Join(',', Enumerable.Range(0, QueryHintBuilder.MaxStarSources + 1)
                .Select(n => "(SELECT 1 AS id) x" + n))
        })
            check(Bind(text, ["starCount", "starPreview", "starAction"]) is { Projections: null } result &&
                result.Items.All(i => i.Source is null && i.Sources is null),
                "no local GoogleSQL projection proof for an unsupported wildcard: " + text);
    }

    private static void ProjectionSites(Action<bool, string> check)
    {
        const string forms = "DECLARE n INT64;\r\nSELECT /* 🧭 */ -3 AS `first label`, SAFE_CAST('7' AS INT64) score, n, n + 1;";
        var output = Bind(forms).Items;
        check(output is [_, { Form: "literal", Name.Value: "first label" }, { Form: "cast", Name.Value: "score" },
            { Form: "local", AliasEnd: null }, { Form: "expression", AliasEnd: null }] &&
            forms[output[1].Span.Start..output[1].Span.End] == "-3" &&
            output[1].AliasEnd == forms.IndexOf(',') &&
            output[2].AliasEnd == forms.IndexOf(", n", StringComparison.Ordinal) &&
            forms[output[2].Span.Start..output[2].Span.End] == "SAFE_CAST('7' AS INT64)",
            "GoogleSQL reports syntax forms and keeps alias placement separate from UTF-16 expression spans");

        const string grouped = "SELECT s.Id AS a, s.Label AS b FROM Sales.Orders AS s\r\nGROUP BY 2, 1 ORDER BY 1 DESC NULLS LAST, 2;";
        const string malformed = "SELECT CAST((*) AS INT64) AS x ORDER BY 1";
        check(Bind(malformed, ["outputType", "ordinal"]) is { IsIncomplete: true, Items.Count: 0 } &&
            Bind(malformed + "; SELECT 1", ["outputType"]) is { IsIncomplete: true, Items: [_, { Type.Value.Base: "INT64" }] } &&
            Bind("SELECT COUNT(*), 2 * 3 ORDER BY 2", ["ordinal"]) is { IsIncomplete: false, Items: [_, _, _, { Kind: "ordinal" }] },
            "GoogleSQL rejects invalid scalar stars in an ordinary SELECT and still binds later statements");
        var result = Bind(grouped, ["ordinal"]);
        var sites = result.Items.Where(i => i.Kind == "ordinal").ToArray();
        check(!result.IsIncomplete && result.Items is [{ Id: 0 }, { Id: 1, Form: "column" }, { Id: 2, Form: "column" },
                { Output: 2, Clause: "groupBy" }, { Output: 1, Clause: "groupBy" },
                { Output: 1, Clause: "orderBy" }, { Output: 2, Clause: "orderBy" }] &&
            sites.All(site => site.Scope == 0 && site.Span.End == site.Span.Start + 1 && grouped[site.Span.Start] - '0' == site.Output) &&
            sites.Select(site => site.Span.Start).SequenceEqual(new[] {
                grouped.IndexOf("2,", StringComparison.Ordinal), grouped.IndexOf("1 ORDER", StringComparison.Ordinal),
                grouped.IndexOf("1 DESC", StringComparison.Ordinal), grouped.LastIndexOf('2') }),
            "GoogleSQL links bare GROUP BY and ORDER BY positions in source order with digits-only spans");
        check(Bind("SELECT 1 AS n GROUP BY 1", ["ordinal", "outputType", "nullability"]) is
            { IsIncomplete: true, Items: [_, { Form: "literal", Type: null, Nullable: null }, { Clause: "groupBy", Output: 1 }] },
            "grouped slots support ordinal references without assuming grouped result facets");
        const string afterGroup = "SELECT 1 AS n GROUP BY 1; SELECT 2 AS m;";
        check(Bind(afterGroup) is { IsIncomplete: true, Items: [_, { Name.Value: "m", Type.Value.Base: "INT64", Nullable.Value: false }] } &&
            Bind(afterGroup, ["ordinal", "outputType", "nullability"]).Items is
                [_, { Type: null, Nullable: null }, { Clause: "groupBy" }, _, { Name.Value: "m", Type.Value.Base: "INT64", Nullable.Value: false }],
            "toggling ordinal references cannot change type or nullability evidence for the next statement");
        check(Bind("SELECT 10 AS n ORDER BY 1").Items is [_, { Form: "literal", Type.Value.Base: "INT64" }] &&
            Bind("SELECT s.Id FROM Sales.Orders s ORDER BY 1", ["ordinal"]).Items is
                [_, { Form: "column", AliasEnd: null, Type: null }, { Clause: "orderBy", Output: 1 }],
            "ordering sites require the ordinal family and never require type inference");
        check(Bind("SELECT 1 AS n, 2 AS n ORDER BY 2; SELECT 3 ORDER BY 1", ["ordinal"]).Items is
            [{ Id: 0 }, { Id: 1 }, { Id: 2 }, { Scope: 0, Output: 2 }, { Id: 4 }, { Id: 5 }, { Scope: 4, Output: 5 }],
            "ordinal targets are output IDs within each scope, independent of duplicate aliases");
        check(Bind("SELECT 1 AS head, *, 2 AS tail FROM Sales.Orders ORDER BY 1, 2, 3", ["ordinal"]) is
            { Reasons: ["unknownWidth"], Items: [_, { Ordinal: 1 }, { Kind: "star" }, { Ordinal: null }, { Output: 1 }] },
            "only positions before the first star have proven output IDs");
        check(Bind("SELECT 1 ORDER BY 01, 0, +1, -1, 1.0, (1), 1+1, 2, 1 DESC", ["ordinal"]).Items is
            [_, { Id: 1 }, { Clause: "orderBy", Output: 1 }], "skip noncanonical, nested, computed and out-of-range sort positions");
        check(Bind("SELECT ROW_NUMBER() OVER (ORDER BY 1) AS n ORDER BY 1", ["ordinal"]).Items is
            [_, { Form: "expression" }, { Clause: "orderBy", Output: 1 }], "window-local ordering is not a projection reference");
        foreach (var grouping in new[] { "ROLLUP(1)", "CUBE(1)", "GROUPING SETS ((1))", "ALL" })
            check(Bind("SELECT Id FROM Sales.Orders GROUP BY " + grouping, ["ordinal"]) is { IsIncomplete: true, Items.Count: 0 },
                "do not map positions inside unsupported grouping forms");
        var repeated = "SELECT 1 ORDER BY " + string.Join(',', Enumerable.Repeat("1", QueryHintBuilder.MaxItems));
        check(Bind(repeated, ["ordinal"]) is { Reasons: ["budget"], Items.Count: 0 },
            "ordinal references share the graph limit and cannot leave a truncated projection");
    }

    private static void Mappings(Action<bool, string> check)
    {
        var targets = Enumerable.Range(1, 80).Select(n => $"c{n}").ToArray();
        var inputs = targets.ToArray();
        (inputs[58], inputs[59]) = (inputs[59], inputs[58]);
        var sql = $"INSERT INTO `varia-emulator.Sales.Orders` ({string.Join(", ", targets)})\r\n" +
            $"SELECT /* 🧭 */ {string.Join(", ", inputs.Select(c => "s." + c))} FROM staging AS s;";
        var wide = Bind(sql, ["insertTarget"]);
        check(!wide.IsIncomplete && wide.Items[0] is { ReturnsRows: null, Destination: ["varia-emulator", "Sales", "Orders"] } &&
            wide.Items[81] is { Kind: "scope", Parent: 0, ReturnsRows: null } && wide.Edges.Count == 80 &&
            wide.Edges.Select((edge, i) => edge is { Kind: "assigns", Evidence: "syntax" } &&
                wide.Items[edge.From] is { Kind: "output", Scope: 81, Type: null } input && input.Ordinal == i + 1 &&
                input.Name?.Value == inputs[i] && sql[input.Span.Start..input.Span.End] == "s." + inputs[i] &&
                wide.Items[edge.To] is { Kind: "target", Scope: 0 } target && target.Ordinal == i + 1 &&
                target.Name?.Value == targets[i] && sql[target.Span.Start..target.Span.End] == targets[i]).All(x => x),
            "GoogleSQL maps each written destination by position across an 80-column import with swapped names");

        foreach (var op in new[] { "UNION ALL", "UNION DISTINCT", "INTERSECT DISTINCT", "EXCEPT DISTINCT" })
        {
            var set = $"SELECT 1 AS x, 2 AS y {op} SELECT 3 AS y, 4 AS x {op} SELECT 5 AS z, 6 AS z";
            var result = Bind(set, ["setMapping"]);
            var kind = op.Split(' ')[0].ToLowerInvariant();
            check(!result.IsIncomplete && result.Items[0] is { ReturnsRows: true } &&
                result.Items.Where(i => i.Parent == 0).Select(i => i.SetOperator).SequenceEqual([null, kind, kind]) &&
                result.Edges.Count == 4 && result.Edges.All(edge => edge is { Kind: "branch", Evidence: "syntax" } &&
                    result.Items[edge.From].Scope > 1 && result.Items[edge.To].Scope == 1 &&
                    result.Items[edge.From].Ordinal == result.Items[edge.To].Ordinal),
                "GoogleSQL " + op + " maps by position despite reversed or repeated aliases");
        }
        var grouped = Bind("SELECT 1 UNION ALL (SELECT 2 EXCEPT DISTINCT SELECT 3)", ["setMapping"]);
        check(!grouped.IsIncomplete && grouped.Items.Where(i => i.Parent == 0).Select(i => i.SetOperator).ToArray()
            is [null, "union", "except"] && grouped.Edges is [{ From: 4, To: 2 }, { From: 6, To: 2 }],
            "GoogleSQL respects explicit grouping for mixed operations and traces in source order");
        check(Bind("SELECT 1 UNION ALL (SELECT 2 ORDER BY 1 LIMIT 1) UNION ALL SELECT 3 LIMIT 1", ["setMapping"]) is
            { IsIncomplete: false, Edges.Count: 2 }, "GoogleSQL permits a grouped arm or final result with its own trailing clauses");
        check(Bind("SELECT 1 UNION ALL (SELECT 2 LIMIT 1) ORDER BY 1 LIMIT 2", ["setMapping"]) is
            { IsIncomplete: false, Edges.Count: 1 }, "a grouped final arm and the outer set may both have trailing clauses");
        foreach (var suffix in new[] { "", " UNION ALL SELECT 3 AS c" })
        {
            var arm = Bind("SELECT 1 AS a UNION ALL (SELECT 2 AS b ORDER BY 1 LIMIT 1)" + suffix, ["ordinal"]);
            check(!arm.IsIncomplete && arm.Items.Where(i => i.Kind == "ordinal").ToArray() is
                [{ Output: 4, Scope: 3, Clause: "orderBy" }] && arm.Items[3].SetOperator == "union",
                "a parenthesized right arm owns its local sort ordinal and retains its set operator");
        }
        const string insert = "INSERT Sales.Target (a, b) SELECT 1, 2 UNION ALL SELECT 3, 4";
        foreach (var family in new[] { "trace", "setMapping", "insertTarget" })
        {
            var result = Bind(insert, [family]);
            var assignments = result.Edges.Where(e => e.Kind == "assigns").ToArray();
            check(!result.IsIncomplete && result.Edges.Where(e => e.Kind == "branch").ToArray() is
                [{ From: 7, To: 4 }, { From: 8, To: 5 }] && (family == "setMapping" ? assignments.Length == 0 :
                    assignments is [{ From: 4, To: 1 }, { From: 5, To: 2 }]),
                "GoogleSQL " + family + " works alone and never assigns later branches directly to the destination");
        }
        var ordered = Bind("SELECT 1 AS n UNION ALL SELECT 1.5 AS f ORDER BY 1", ["ordinal", "outputType", "setMapping"]);
        check(ordered.Items is [_, _, { Type.Value.Base: "INT64" }, _, { Type.Value.Base: "FLOAT64" }] &&
            ordered.Edges is [{ Kind: "branch" }], "GoogleSQL keeps types local and never binds a set-wide ORDER BY to a branch");
        const string local = "SELECT 1 UNION ALL SELECT 2; INSERT T(a) SELECT 3; INSERT T(a) VALUES (4),(5);";
        var typesOnly = Bind(local, ["outputType"]);
        var nullsOnly = Bind(local, ["nullability"]);
        check(!typesOnly.IsIncomplete && typesOnly.Edges.Count == 0 && typesOnly.Items.Count(i => i.Kind == "output") == 5 &&
            typesOnly.Items.Where(i => i.Kind == "output").All(i => i is { Type.Value.Base: "INT64", Nullable: null }) &&
            !nullsOnly.IsIncomplete && nullsOnly.Edges.Count == 0 && nullsOnly.Items.Count(i => i.Kind == "output") == 5 &&
            nullsOnly.Items.Where(i => i.Kind == "output").All(i => i is { Nullable.Value: false, Type: null }),
            "GoogleSQL set and INSERT projections remain available with mappings and traces disabled");
        var ordinal = Bind("INSERT T(a) SELECT 7 AS n ORDER BY 1", ["ordinal"]);
        check(ordinal.Edges.Count == 0 && ordinal.Items.Last() is { Kind: "ordinal", Clause: "orderBy" },
            "GoogleSQL ordinal labels need no INSERT mapping");
        var mismatch = Bind("INSERT T(a) SELECT 1, 2 UNION ALL SELECT 3", ["outputType"]);
        check(mismatch.IsIncomplete && mismatch.Edges.Count == 0 && mismatch.Items.Count(i => i.Kind == "output") == 3 &&
            mismatch.Items.Where(i => i.Kind == "output").All(i => i.Type?.Value?.Base == "INT64"),
            "a GoogleSQL width mismatch cannot erase local projection facts");
        check(Bind("INSERT T (a,A) VALUES (1,2); SELECT 3", ["outputType"]) is
            { IsIncomplete: true, Items: [_, { Type.Value.Base: "INT64" }], Edges.Count: 0 },
            "an ambiguous target list does not discard the following independent statement");

        const string values = "INSERT INTO Sales.Orders (`first name`, total) VALUES ('🧭', CAST(NULL AS INT64)),\r\n('x', 8 + 9);";
        var rows = Bind(values, ["insertTarget", "trace", "outputType", "nullability"]);
        var scopes = rows.Items.Where(i => i.Parent == 0).ToArray();
        check(rows.Items[0].Destination is ["Sales", "Orders"] && rows.Items[1].Name?.Value == "first name" &&
            scopes is [{ ValuesRow: 1 }, { ValuesRow: 2 }] &&
            values[scopes[0].Span.Start..scopes[0].Span.End] == "('🧭', CAST(NULL AS INT64))" &&
            values[scopes[1].Span.Start..scopes[1].Span.End] == "('x', 8 + 9)" &&
            rows.Items.Where(i => i.Kind == "output").ToArray() is [{ Ordinal: 1, Type.Value.Base: "STRING" },
                { Ordinal: 2, Nullable.Value: true }, { Ordinal: 1 }, { Ordinal: 2, Type: null }] &&
            rows.Edges.Where(e => e.Kind == "assigns").Select(e => e.To).ToArray() is [1, 2, 1, 2] &&
            rows.Items.Where(i => i.Kind == "expression").Select(i => values[i.Span.Start..i.Span.End]).ToArray() is ["NULL", "8", "9"],
            "GoogleSQL VALUES preserves independent row ordinals, UTF-16 spans and the operands of each calculation");

        const string trace = "INSERT T (amount, code) SELECT CAST(s.price * (s.qty + 1) AS INT64) AS cost, s.code FROM Sales.S AS s";
        var traced = Bind(trace, ["trace"]);
        var parts = traced.Items.Where(item => item.Kind == "expression").ToArray();
        var source = traced.Items.Single(i => i.Kind == "source");
        check(!traced.IsIncomplete && trace[source.Span.Start..source.Span.End] == "Sales.S" &&
            parts.Select(i => trace[i.Span.Start..i.Span.End]).ToArray() is ["s.price", "s.qty", "1"] &&
            parts.Select(i => i.Name?.Value).ToArray() is ["price", "qty", null] &&
            parts.All(i => traced.Edges.Contains(new QueryHintEdge("contributes", i.Id, 4, "syntax"))) &&
            traced.Edges.Where(e => e.From == source.Id).Select(e => e.To).SequenceEqual([parts[0].Id, parts[1].Id, 5]) &&
            traced.Edges.Count(e => e.Kind == "assigns") == 2,
            "GoogleSQL trace follows only the input leaves and direct column to their own output and target");
        foreach (var rhs in new[] { "ABS(s.b)", "unknown_alias.b" })
        {
            var partial = Bind($"INSERT Sales.T (x, y) SELECT s.a + {rhs}, s.id FROM Sales.S AS s", ["trace"]);
            check(partial.IsIncomplete && partial.Items.All(i => i.Kind != "expression") &&
                partial.Edges.Count(e => e.Kind == "assigns") == 2 &&
                partial.Edges.Where(e => e.Kind == "contributes").ToArray() is [{ From: 6, To: 5 }],
                "GoogleSQL withholds an incomplete operand list but keeps unrelated trace and target links for " + rhs);
        }
        var alias = Bind("DECLARE id INT64; SELECT src.id, id, s, S.code FROM src AS s ORDER BY 4", ["trace", "ordinal"]);
        check(alias.Reasons.Contains("ambiguous") && alias.Reasons.Contains("unresolved") &&
            alias.Items.Any(i => i is { Kind: "ordinal", Output: 4 }) && alias.Edges is [{ Kind: "contributes", To: 4 }],
            "GoogleSQL excludes shadowed, ambiguous and hidden names from source links");

        var star = Bind("INSERT T (a,b) SELECT 1,2 UNION ALL SELECT s.*, 3 FROM S AS s", ["insertTarget", "trace", "outputType"]);
        check(star.Reasons.Contains("unknownWidth") && star.Edges.Count == 0 &&
            star.Items.Any(i => i.Kind == "star") && star.Items.Any(i => i is { Kind: "output", Ordinal: null, Type.Value.Base: "INT64" }),
            "GoogleSQL suppresses the entire route across an unknown wildcard without losing independent local types");
        check(Bind("INSERT T(a) SELECT COUNT(*) * 2 FROM S UNION ALL SELECT 3 * 4", ["insertTarget"]) is
            { IsIncomplete: false, Edges: [{ Kind: "assigns" }, { Kind: "branch" }] } &&
            Bind("INSERT T(a) VALUES (3 * 4)", ["insertTarget"]) is { IsIncomplete: false, Edges: [{ Kind: "assigns" }] },
            "GoogleSQL counts and multiplication each occupy a single slot");
        check(Bind("INSERT T(a) VALUES (1 + *); INSERT T(a) VALUES (2)", ["insertTarget"]) is
            { IsIncomplete: true, Edges: [{ Kind: "assigns" }], Items: [_, _, _, { Kind: "output", Form: "literal" }] } &&
            Bind("SELECT 1 UNION ALL SELECT 2 LIMIT 1 LIMIT 2", ["setMapping"]) is { IsIncomplete: true, Edges.Count: 0 },
            "GoogleSQL validates mappings without trace and skips only the malformed statement");

        foreach (var malformed in new[]
        {
            "INSERT T (a,b) VALUES (1,2),(3)", "INSERT T (a,b) SELECT 1", "INSERT T (a,b) SELECT 1,2 UNION ALL SELECT 3",
            "INSERT T (a,) VALUES (1)", "INSERT T (a) VALUES (1,)", "INSERT T (a) VALUES (1),", "INSERT T (a,A) SELECT 1,2",
            "INSERT T (a) VALUES (*)", "INSERT T (a) VALUES (s.*)", "INSERT T (a) SELECT (*)", "INSERT T (`d.a`) VALUES (1)",
            "INSERT T(a) VALUES (1 + *)", "INSERT T(a) SELECT -s.* FROM S AS s",
            "INSERT T(a) VALUES (1), (CAST((*) AS INT64))", "INSERT T(a) SELECT 1 UNION ALL SELECT ABS(*)",
            "SELECT 1 UNION ALL SELECT 2 + s.* FROM S AS s",
            "SELECT 1 ORDER BY 1 UNION ALL SELECT 2", "SELECT 1 LIMIT 1 UNION ALL SELECT 2",
            "SELECT 1 UNION ALL SELECT 2 LIMIT 1 LIMIT 2", "SELECT 1 UNION ALL SELECT 2 LIMIT 1 ORDER BY 1",
            "SELECT 1 UNION ALL SELECT 2 ORDER BY 1 ORDER BY 1", "SELECT 1 UNION ALL (SELECT 2) LIMIT 1 LIMIT 2",
            "SELECT 1 UNION ALL SELECT 2 LIMIT 1 UNION ALL SELECT 3",
            "INSERT T(a) SELECT 1 UNION ALL SELECT 2 ORDER BY 1 UNION ALL SELECT 3",
            "SELECT 1 UNION ALL (SELECT 2) LIMIT 1 UNION ALL SELECT 3",
            "INSERT T VALUES (1)", "INSERT `bad\u202ename` (a) VALUES (1)", "INSERT T (`bad\u202ename`) VALUES (1)",
            "SELECT 1 AS x UNION ALL BY NAME SELECT 2 AS x", "SELECT 1 AS x UNION DISTINCT CORRESPONDING SELECT 2 AS x",
            "SELECT 1 EXCEPT ALL SELECT 2", "SELECT 1 UNION SELECT 2", "SELECT 1 UNION ALL SELECT 2 INTERSECT DISTINCT SELECT 3"
        })
            check(Bind(malformed, ["insertTarget", "setMapping", "trace"]) is { IsIncomplete: true, Edges.Count: 0 },
                "GoogleSQL withholds all positional links for " + malformed);

        var defaults = Bind("DECLARE `DEFAULT` STRING; INSERT T (n) VALUES (DEFAULT)", ["insertTarget", "outputType"]);
        check(defaults.Items is [_, _, _, { Kind: "output", Form: "expression", Name: null, Type: null }] &&
            defaults.Edges is [{ Kind: "assigns" }], "a DEFAULT placeholder cannot inherit an unrelated local's name or type");
        const string focus = "SELECT 1 UNION ALL SELECT 2; INSERT T (a) VALUES (3), (4);";
        check(Bind(focus, ["insertTarget"]) is { IsIncomplete: false, Edges: [{ Kind: "assigns" }, { Kind: "assigns" }] } &&
            Bind("INSERT T VALUES (1); INSERT T(a) SELECT 2", ["setMapping"]) is { IsIncomplete: false, Items.Count: 0 },
            "GoogleSQL skips unrelated statements when only one family is requested");
        check(Bind("SELECT s.id FROM Sales.S AS s GROUP BY 1", ["trace"]) is
            { IsIncomplete: false, Edges: [{ Kind: "contributes", From: 2, To: 1 }] },
            "GoogleSQL grouped syntax traces work independently of ordinal labels and type inference");
        var offset = focus.IndexOf("INSERT", StringComparison.Ordinal);
        var focused = Bind(focus, ["setMapping", "insertTarget"], focus: new(offset, offset + 6));
        check(!focused.IsIncomplete && focused.Items[0] is { Destination: ["T"] } &&
            focused.Edges is [{ Kind: "assigns", To: 1 }, { Kind: "assigns", To: 1 }],
            "GoogleSQL mapping stays within the requested statement and follows all of its rows");

        var huge = string.Join(" UNION ALL ", Enumerable.Repeat("SELECT 1", QueryHintBuilder.MaxItems / 2 + 1));
        check(Bind(huge, ["setMapping"]) is { Items.Count: 0, Edges.Count: 0, Reasons: ["budget"] },
            "a long left-deep GoogleSQL set cannot leak an earlier prefix when the graph overflows");
    }

    private static void Limits(Action<bool, string> check)
    {
        var deep = "SELECT " + new string('(', 256) + "1" + new string(')', 256);
        var wide = "SELECT " + string.Join(',', Enumerable.Repeat("1", QueryHintBuilder.MaxItems));
        check(Bind(deep) is { IsIncomplete: true, Items.Count: 0 } && Bind(wide) is { Reasons: ["budget"], Items.Count: 0 },
            "GoogleSQL parser depth and graph limits fail closed");
        check(Bind("SELECT 1 AS `x\u202ey`") is { IsIncomplete: true, Items: [_, { Name: null, Type.Value.Base: "INT64" }] },
            "unsafe alias is never emitted as metadata");
        try { Bind("SELECT 1", token: new CancellationToken(true)); check(false, "cancelled GoogleSQL analysis returned"); }
        catch (OperationCanceledException) { check(true, "GoogleSQL analysis observes cancellation before parsing"); }
    }

    private static void PersistentStars(Action<bool, string> check, BigQueryConnection connection)
    {
        using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost()) { EvictionEnabled = true };
        search.TrackBigQuery(connection.Id);
        var index = search.IndexForChecks(connection.Id);
        static BigQueryDetail Schema(params TableField[] fields) =>
            BigQueryEntries.FromTable(new Google.Apis.Bigquery.v2.Data.Table { Type = "TABLE", Schema = new() { Fields = fields } });
        static TableField Field(string name) => new() { Name = name, Type = "INTEGER", Mode = "REQUIRED" };
        static BigQueryEntry Entry(string name, BigQueryDetail detail) => new("bqTable", "bqTables", null, name, 1, null, Detail: detail);
        var complete = Schema(Field("Id"), new() { Name = "items", Type = "RECORD", Mode = "REPEATED", Fields = [Field("amount")] },
            new() { Name = "tags", Type = "STRING", Mode = "REPEATED" }, new() { Name = "note", Type = "STRING" });
        var other = Schema(Field("Id"), Field("number"));
        var read = new BigQueryReader(search.Limits, search.Pool, null).Read(Project, Dataset, [
            Entry("Orders", complete), Entry("orders", other), Entry("Legacy", complete with { Metadata = null }),
            Entry("Unconfirmed", complete with { Unconfirmed = true }), Entry("PutBack", complete with { PutBack = true }),
            Entry("Prior", complete with { Carried = true, Stale = true }), Entry("Cut", complete with { ColumnsCut = true }),
            Entry("Bulk", complete with { Metadata = BigQueryMetadata.Bulk, Bulk = true }),
            Entry("ListedView", complete) with { Kind = "bqView", Folder = "bqViews" },
            Entry("Events20251002", complete) with { Shards = new("Events", 2, "20251001", "20251002") },
            Entry("MissingPaths", Schema(Field("x"), Field("with.dot"))), Entry("Duplicates", Schema(Field("x"), Field("X"))),
            Entry("MissingFields", Schema(Field("x"), new() { Name = "s", Type = "RECORD" })),
            Entry("Pseudo", Schema(Field("x"), Field("_PartitionTime"))),
            Entry("Wide", Schema([.. Enumerable.Range(0, QueryHintBuilder.MaxItems + 1).Select(i => Field("c" + i))]))
        ], children: true, definitions: true)!;
        index.Put(read);
        read.MarkStored(1);
        var lookup = new BigQueryLookup(Project, [], [read], null, [], false, true, search.Budget,
            arraysBuilt: () => throw new Exception("star requests must not build lookup arrays"),
            onUsed: _ => throw new Exception("star requests must not touch recency"), ledger: search.Ledger);
        bool Current(DatabaseIndex held) => search.BigQueryHintsCurrent(connection.Id, held);
        BigQueryTabSession? session = null;
        QueryHintResult Stars(string sql, params string[] families) =>
            Bind(sql, families.Length == 0 ? ["starCount"] : families, lookup, connection.Id, _ => session, current: Current);

        foreach (var family in new[] { "starCount", "starPreview", "starAction" })
        {
            const string sql = "SELECT t.* FROM Sales.Orders AS t";
            var result = Stars(sql, family);
            check(result is { Reasons: ["unknownWidth"], Items: [_, { Name.Value: "t", Local: null, Path: [Project, Dataset, "Orders"] },
                    { Kind: "star", Source: 1 }], Projections: [{ Path: [Project, Dataset, "Orders"], Columns: ["Id", "items", "tags", "note"] } shape] }
                && sql[result.Items[1].Span.Start..result.Items[1].Span.End] == "Sales.Orders"
                && sql[result.Items[2].Span.Start..result.Items[2].Span.End] == "t.*"
                && (family == "starPreview" ? shape.Types is ["INT64", "ARRAY<STRUCT>", "ARRAY<STRING>", null] : shape.Types is null),
                family + " projects only exact root fields in REST order and leaves the missing mode unknown");
        }
        var joined = Stars("SELECT *, r.* FROM Sales.Orders l JOIN Sales.orders r USING (Id)");
        check(joined is { Items: [_, { Name.Value: "l" }, { Name.Value: "r" }, { Sources: [1, 2] }, { Source: 2 }],
                Projections: [{ Path: [Project, Dataset, "Orders"] }, { Path: [Project, Dataset, "orders"], Columns: ["Id", "number"] }] },
            "case-sensitive BigQuery table names retain separate projections in join order");
        check(Stars("SELECT l.*, r.* FROM Orders l JOIN `varia-emulator.Sales.Orders` r USING (Id); SELECT * FROM Sales.Orders")
                is { Projections.Count: 1, Items: [_, { Id: 1 }, { Source: 1 }, { Id: 3 }, { Source: 3 }, _, { Id: 6 }, { Source: 6 }] },
            "resolved paths deduplicate across aliases, spellings and statements without reusing syntax IDs");
        check(Stars("WITH Orders AS (SELECT 1 AS Id) SELECT * FROM Orders l JOIN Sales.orders r USING (Id)")
                is { Items: [_, { Local: true, Path: null }, { Path: [Project, Dataset, "orders"] }, { Sources: [1, 2] }], Projections.Count: 1 },
            "a local CTE shadows the configured dataset while an independent explicit object stays available");
        check(Stars("SELECT t.* EXCEPT (note) REPLACE (4 AS Id) FROM Sales.Orders t") is
                { Items: [_, { Name.Value: "t" }, { Source: 1 }], Projections: [{ Columns: ["Id", "items", "tags", "note"] }] },
            "the helper receives the original shape before exclusions and replacements");
        var adjacent = Stars("SELECT t.Id, t.*, t.Id AS tail FROM Sales.Orders t ORDER BY 1", "starAction", "trace", "outputType", "ordinal");
        check(adjacent is { Items: [_, { Type.Value.Base: "INT64", Ordinal: 1 }, { Id: 2, Kind: "source" }, { Source: 2 },
                { Type.Value.Base: "INT64", Ordinal: null }, { Kind: "ordinal", Output: 1 }],
                Edges: [{ From: 2, To: 1 }, { From: 2, To: 4 }] },
            "a source inserted before the star cannot displace unrelated output types, ordinal targets or trace IDs");
        check(Stars("SELECT * FROM Sales.Orders", "outputType") is { Projections: null, Items: [_, { Source: null }] },
            "complete metadata is never sent with wildcard families disabled");
        foreach (var table in new[] { "Legacy", "Unconfirmed", "PutBack", "Prior", "Cut", "Bulk", "ListedView", "Events20251002",
            "MissingPaths", "Duplicates", "MissingFields", "Pseudo", "ORDERS" })
            check(Stars("SELECT * FROM Sales." + table) is { Projections: null, Items: [_, { Source: null }] },
                "a partial, indirect or incorrectly cased schema never proves a wildcard on " + table);
        foreach (var sql in new[]
        {
            "WITH Orders AS (SELECT 1 AS x) SELECT * FROM orders", "SELECT * FROM Sales.orders Sales, Sales.Orders t",
            "WITH `Sales.Orders` AS (SELECT 1 AS x) SELECT * FROM `Sales.orders`",
            "SELECT * FROM _SESSION.Orders", "SELECT * FROM sales.Orders", "SELECT * FROM `varia-emulator.Sales.Orders*`",
            "SELECT items.* FROM Sales.Orders items", "SELECT * EXCEPT (missing) FROM Sales.Orders",
            "SELECT * FROM Sales.Orders; SET @@dataset_id = 'other'", "CREATE TEMP TABLE Orders AS SELECT 1 AS x; SELECT * FROM Orders"
        })
            check(Stars(sql) is { Projections: null } rejected && rejected.Items.All(i => i.Source is null && i.Sources is null),
                "no catalog fallback for an ambiguous source or unsupported syntax in " + sql);
        var wide = Stars("SELECT * FROM Sales.Wide");
        check(wide.Reasons.Contains("budget") && wide.Projections is null, "a wide table cannot publish a partial shape");

        session = new BigQueryTabSession(Document, connection) { Id = "adopted" };
        check(Stars("SELECT * FROM Orders").Projections is null && Stars("SELECT * FROM Sales.Orders").Projections is null &&
            Stars("SELECT * FROM `varia-emulator.Sales.Orders`").Projections is { Count: 1 },
            "unknown session defaults require a fully qualified table");
        session.SetDefaults(Project, Dataset, true);
        check(Stars("SELECT * FROM Orders").Projections is null && Stars("SELECT * FROM Sales.Orders").Projections is { Count: 1 },
            "known defaults do not prove a complete temporary table history");
        session = null;
        var captured = false;
        try
        {
            Bind("SELECT * FROM Sales.Orders", ["starAction"], lookup, connection.Id, _ =>
            {
                if (captured) session = new BigQueryTabSession(Document, connection) { Id = "new-session" };
                captured = true;
                return session;
            }, current: Current);
            check(false, "a session change while reading a wildcard published a stale result");
        }
        catch (RequestException error) { check(error.Code == "STALE", "session identity is rechecked before publishing star projections"); }
        session = null;
        var retired = false;
        try
        {
            Bind("SELECT * FROM Sales.Orders", ["starAction"], lookup, connection.Id, current: held =>
            {
                if (retired) return false;
                var valid = Current(held);
                retired = true;
                return valid;
            });
            check(false, "a retired dataset published a stale result");
        }
        catch (RequestException error) { check(error.Code == "STALE", "a dataset invalidated during a star lookup retires its proof"); }
        index.Evict(read, IndexLedgerTier.Children);
        check(Stars("SELECT * FROM Sales.Orders") is { Projections: null, ColdDatabases: ["varia-emulator.Sales"] } && read.Table.ChildrenCold,
            "a cold wildcard cannot cause a load or borrow an earlier request's cached proof");
    }

    private static void Metadata(Action<bool, string> check, BigQueryConnection connection)
    {
        using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost()) { EvictionEnabled = true };
        search.TrackBigQuery(connection.Id);
        var index = search.IndexForChecks(connection.Id);
        var detail = new BigQueryDetail(null, null, null, [
            new("Id", false, "INT64", false, null), new("Label", false, "STRING(12)", true, null),
            new("address", true, "STRUCT", true, null), new("address.zip", false, "STRING", true, null),
            new("tags", false, "ARRAY<STRING>", true, null), new("price", false, "NUMERIC(10,2)", false, null),
            new("Dup", false, "STRING", true, null), new("dup", false, "INT64", false, null)
        ]);
        BigQueryEntry Entry(string name, BigQueryDetail? value) => new("bqTable", "bqTables", null, name, 1, null, Detail: value);
        var read = new BigQueryReader(search.Limits, search.Pool, null).Read(Project, Dataset, [
            Entry("Orders", detail), Entry("Listed", null), Entry("Bulk", detail with { Bulk = true }),
            Entry("Prior", detail with { Carried = true, Stale = true }), Entry("Cut", detail with { ColumnsCut = true })
        ], children: true, definitions: true)!;
        index.Put(read);
        read.MarkStored(1);
        var lookup = new BigQueryLookup(Project, [], [read], null, [], false, true, search.Budget,
            arraysBuilt: () => throw new Exception("hint requests must not build lookup arrays"),
            onUsed: _ => throw new Exception("hint requests must not touch recency"), ledger: search.Ledger);
        BigQueryTabSession? session = null;
        bool Current(DatabaseIndex held) => search.BigQueryHintsCurrent(connection.Id, held);
        QueryHintResult Local(string sql, string? dataset = Dataset, string[]? families = null) =>
            Bind(sql, families ?? ["outputType"], lookup, connection.Id, _ => session, dataset, Current);
        bool Known(string sql) => Local(sql) is { IsIncomplete: false, Items: [_, { Type.Value.Base: "INT64", Type.Evidence: "index" }] };
        bool Unknown(string sql) => Local(sql) is { IsIncomplete: true } result && result.Items.All(i => i.Type is null && i.Nullable is null);
        foreach (var path in new[] { "Orders", "Sales.Orders", "`varia-emulator.Sales.Orders`", "`varia-emulator`.Sales.Orders",
            "varia-emulator.Sales.Orders" })
            check(Known($"SELECT S.iD FROM {path} AS s"), "exact GoogleSQL table and case-insensitive alias/column for " + path);
        check(Local("SELECT * FROM Orders", families: ["starCount", "starPreview", "starAction"]) is
            { Projections: null, Items: [_, { Kind: "star", Source: null, Sources: null }] },
            "a hot legacy GoogleSQL object without structured metadata cannot certify a complete field list");
        check(Local("SELECT Id, Label, price FROM Orders", families: Both) is
            { IsIncomplete: true, Items: [_, { Type.Value.Base: "INT64", Nullable: null },
                { Type.Value.Base: "STRING", Type.Value.Capacity: null, Nullable: null },
                { Type.Value.Base: "NUMERIC", Type.Value.Precision: null, Nullable: null }] },
            "indexed expressions drop target parameters, and flattened nullability does not prove mode");
        check(Local("SELECT Id FROM Orders", null).Items.All(i => i.Type is null) &&
            Local("SELECT Id FROM Sales.Orders", null) is { IsIncomplete: false },
            "one-part paths need a dataset while two-part paths only need the billing project");
        check(Known("DECLARE id STRING; SELECT id FROM Sales.Orders") &&
            Unknown("DECLARE id STRING; SELECT id FROM Sales.Listed"), "a missing column does not prove a variable binding");
        check(Unknown("SELECT Id FROM Orders; SET @@dataset_project_id = 'other-project';") &&
            Unknown("CREATE TEMP TABLE Orders AS SELECT 's' AS Id; SELECT Id FROM Orders"),
            "job-wide project changes and temporary DDL suppress persistent bindings across the script");
        foreach (var source in new[] { "sales.Orders", "Sales.orders", "_SESSION.Orders", "Sales.Listed",
            "Sales.Bulk", "Sales.Prior", "Sales.Cut", "`varia-emulator.Sales.Orders*`" })
            check(Unknown("SELECT Id FROM " + source), "GoogleSQL refuses uncertain metadata at " + source);
        foreach (var expression in new[] { "s.address", "s.address.zip", "s.tags", "s.zip", "s.missing", "other.Id", "Orders.Id", "dup" })
            check(Unknown("SELECT " + expression + " FROM Sales.Orders AS s"), "GoogleSQL does not guess " + expression);
        check(Local("SELECT dup FROM Sales.Orders").Reasons.Contains("ambiguous"), "duplicate folded column names are ambiguous");

        session = new BigQueryTabSession(Document, connection);
        check(Known("SELECT Id FROM Orders"), "a tab with no server session uses the configured dataset");
        session.Id = "adopted";
        check(Unknown("SELECT Id FROM Orders") && Unknown("SELECT Id FROM Sales.Orders") &&
            Known("SELECT Id FROM `varia-emulator.Sales.Orders`"), "an adopted session has no proven defaults or temp history");
        session.SetDefaults(Project, Dataset, true);
        check(Unknown("SELECT Id FROM Orders") && Known("SELECT Id FROM Sales.Orders"),
            "a defaults read proves the project but cannot recover missing temp history");
        session.TrackTempTable("orders", "CREATE");
        check(Unknown("SELECT Id FROM Orders") && Known("SELECT Id FROM Sales.Orders"), "session temp shadows one-part names");
        session.TrackTempTable("orders", "DROP");
        for (int at = 0; at <= BigQuerySessionInfo.MaxNames; at++) session.TrackTempTable("tmp" + at, "CREATE");
        check(Unknown("SELECT Id FROM Orders"), "a capped temp list cannot rule out shadowing");
        session.Id = "changed";
        session.SetDefaults(Project, "Other", true);
        check(Unknown("SELECT Id FROM Orders"), "mismatched session dataset suppresses a one-part reference");
        session.SetDefaults("other-project", Dataset, true);
        check(Unknown("SELECT Id FROM Sales.Orders") && Known("SELECT Id FROM `varia-emulator.Sales.Orders`"),
            "a changed default project only admits fully qualified paths");
        session.SetDefaults(Project, Dataset, true);
        session.MarkDefaultsStale(true);
        check(Unknown("SELECT Id FROM Orders"), "stale session defaults suppress persistent binding");
        session.DefaultsRead();
        var calls = 0;
        try
        {
            Bind("SELECT Id FROM Sales.Orders", ["outputType"], lookup, connection.Id, _ =>
            {
                if (++calls == 2) session.SetDefaults("foreign-project", null, true);
                return session;
            }, current: Current);
            check(false, "a concurrent session change returned a stale hint");
        }
        catch (RequestException error) { check(error.Code == "STALE", "session changes retire dependent GoogleSQL facts"); }

        session = null;
        index.Evict(read, IndexLedgerTier.Children);
        check(Local("SELECT Id FROM Orders") is { IsIncomplete: true, ColdDatabases: ["varia-emulator.Sales"], ColdCount: 1,
            Reasons: ["incompleteMetadata"], Items: [_, { Type: null }] } && read.Table.ChildrenCold,
            "a cold BigQuery tier records its exact attach key without loading columns");
        search.Store.RaiseCopyDroppedAt(read, search.Store.NextFetchNumber());
        check(!Current(read) && Local("SELECT Id FROM Orders") is { ColdDatabases: null, IsIncomplete: true },
            "a held copy that missed newer details cannot publish cold notifications");
        var fresh = new BigQueryReader(search.Limits, search.Pool, null).Read(Project, Dataset,
            [Entry("Orders", detail)], children: true, definitions: true)!;
        index.Put(fresh);
        check(!Current(read) && Local("SELECT Id FROM Orders") is { ColdDatabases: null, Items: [_, { Type: null }] },
            "a replaced dataset cannot publish facts or cold notifications through an old lookup");
        lookup = search.LookupBigQuery(connection.Id, Project);
        check(Known("SELECT Id FROM Orders"), "a new lookup observes the replacement dataset");

        // A pending update dropped for space no longer appears in the overlay. Its slot still carries the drop.
        var scope = index.Sink?.Scope;
        calls = 0;
        try
        {
            Bind("SELECT Id FROM Sales.Orders", ["outputType"], lookup, connection.Id, current: held =>
            {
                if (++calls == 2) search.Store.RaiseDroppedAt(scope, IndexUnitKind.Dataset, Project, Dataset, search.Store.NextFetchNumber());
                return Current(held);
            });
            check(false, "a dropped pending schema update returned a stale hint");
        }
        catch (RequestException error) { check(error.Code == "STALE", "a dropped update during binding retires GoogleSQL hints"); }
        check(Unknown("SELECT Id FROM Sales.Orders"), "a dropped update blocks old types even with a hot dataset and no pending overlay");
        fresh.BuiltByNumber = search.Store.NextFetchNumber();
        fresh.ClearsDroppedAt = true;
        search.Store.ClearDroppedAtOnPass(scope, IndexUnitKind.Dataset, Project, Dataset, fresh);
        check(Known("SELECT Id FROM Orders"), "a newer full pass can supply GoogleSQL hints again");

        calls = 0;
        try
        {
            Bind("SELECT Id FROM Sales.Orders", ["outputType"], lookup, connection.Id, current: held =>
            {
                if (++calls == 2) search.MarkStale(connection.Id, Project, Dataset);
                return Current(held);
            });
            check(false, "a concurrent DDL change returned a stale hint");
        }
        catch (RequestException error) { check(error.Code == "STALE", "DDL between lookup and publication retires GoogleSQL hints"); }
        check(Unknown("SELECT Id FROM Sales.Orders"), "a still-hot dataset invalidated by DDL cannot supply types");
    }
}
