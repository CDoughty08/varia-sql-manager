using System.Text.Json;
using Varia.Backend.BigQuery;
using Varia.Backend.Language;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

internal static partial class GoogleSqlQueryHintChecks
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
        Inference(check);
        ProjectionSites(check);
        Mappings(check);
        NameBasedSets(check);
        Scopes(check);
        Stars(check);
        WildcardMappings(check);
        WildcardLineage(check);
        Limits(check);
        Inspection(check);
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
            Bind("SELECT 1", ["lineage"]) is { Items.Count: 2, IsIncomplete: false } &&
            Bind("SELECT 1", ["outputType", "lineage", "ctePreview"]) is { Reasons: ["unsupported"], Items: [_, { Type.Value.Base: "INT64" }] },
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
        foreach (var query in new[] { "SELECT @p", "SELECT ?", "SELECT 18446744073709551616", "SELECT foo(7)", "SELECT [1,'a']",
            "SELECT STRUCT(7 AS x, 'a' AS X)", "SELECT 1 + TRUE", "SELECT CAST([1] AS ARRAY<STRING>)" })
            check(Bind(query) is { IsIncomplete: true } partial && partial.Items.All(i => i.Type is null && i.Nullable is null),
                "GoogleSQL avoids guessing unsupported expression types for " + query);
        foreach (var query in new[] { "WITH RECURSIVE c AS (SELECT 1) SELECT 1 FROM c",
            "SET @@dataset_id='other'; SELECT 1", "SELECT AS STRUCT 1 AS x",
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
            var slots = result.Items.Where(i => i.Kind == "star").ToArray();
            check(result is { Projections: null, Reasons: ["unknownWidth"] } &&
                result.Items.Single(i => i.Kind == "source") is { Local: true, Name.Value: "s", Id: var id } &&
                slots is [{ Source: var first, Type: null }, { Source: var second }] && first == id && second == id &&
                sql[slots[0].Span.Start..slots[0].Span.End] == "s.* EXCEPT (note) REPLACE (CAST(2 AS STRING) AS value_col)",
                family + " keeps the exact GoogleSQL modifier span and one local source, without inferring replacement types");
        }
        const string mixedSql = "WITH c AS (SELECT 1 AS x) SELECT p.x AS before_star, p.*, p.x AS after_star FROM c p ORDER BY 1, 3";
        var mixed = Bind(mixedSql, ["starPreview", "lineage", "trace", "ordinal", "outputType"]);
        var star = mixed.Items.Single(i => i.Kind == "star");
        var fields = mixed.Items.Where(i => i.Scope == star.Scope && i.Kind == "output").ToArray();
        check(star.Source is { } source && mixed.Items[source] is { Local: true, Name.Value: "p" } &&
            mixedSql[star.Span.Start..star.Span.End] == "p.*" &&
            fields is [{ Ordinal: 1, Origin: ["c", "x"] }, { Ordinal: null, Origin: ["c", "x"] }] &&
            fields.All(field => field.Relation is { } id && mixed.Items[id].DefinitionId is not null &&
                mixed.Edges.Any(edge => edge.To == field.Id && mixed.Items[edge.From].Kind == "output")) &&
            mixed.Edges.All(edge => edge.To != star.Id && edge.From != star.Id) &&
            mixed.Items.Single(i => i.Kind == "ordinal").Output == fields[0].Id,
            "local star IDs remain independent of explicit lineage and the proven ordinal prefix");
        var inherited = Bind(mixedSql, ["starCount", "outputType"]);
        check(inherited.Items.Where(i => i.Kind is "output" or "star").ToArray() is
            [{ Type.Value.Base: "INT64" }, { Type.Value.Base: "INT64" }, { Kind: "star", Source: not null },
                { Type.Value.Base: "INT64", Ordinal: null }] && inherited.Edges.Count == 0,
            "a wildcard preserves explicit CTE types on both sides of the gap without enabling trace");
        var joined = Bind("SELECT *, r.* FROM (SELECT 1 AS id, 2 AS x) l JOIN (SELECT 3 AS id, 4 AS y) r USING (id)", ["starAction"]);
        check(joined.Projections is null && joined.Items.Where(i => i.Kind == "source").ToArray() is
                [{ Local: true, Name.Value: "l", Id: var left }, { Local: true, Name.Value: "r", Id: var right }] &&
            joined.Items.Where(i => i.Kind == "star").ToArray() is [{ Sources: [var a, var b] }, { Source: var c }] &&
            a == left && b == right && c == right,
            "local GoogleSQL USING preserves source order and resolves the exact qualifier separately");
        check(Bind("SELECT * FROM (SELECT l.x AS x, r.y AS y FROM a l JOIN b r USING (id)) s", ["starCount"])
            .Items.Any(i => i is { Kind: "star", Source: not null }),
            "an explicitly named derived shape remains addressable over an inner join");
        foreach (var text in new[]
        {
            "SELECT COUNT(*), 7 * 3", "SELECT * FROM Sales.Orders", "SELECT * FROM (SELECT * FROM Sales.Orders) s",
            "SELECT * FROM (SELECT 1, 2) s", "SELECT * FROM (SELECT 1 AS x, 2 AS X) s",
            "SELECT * FROM (SELECT AS VALUE 1) s", "SELECT * FROM (SELECT AS STRUCT 1 AS x) s",
            "SELECT * FROM (SELECT 1 AS x) a JOIN (SELECT 2 AS y) b USING (missing)",
            "SELECT x.* FROM (SELECT STRUCT(1 AS y) AS x) src",
            "SELECT src.* FROM (SELECT STRUCT(1 AS y) AS src) src",
            "SELECT src.* FROM (SELECT 1 AS id) SRC",
            "SELECT * FROM (SELECT 1 AS id) a JOIN (SELECT 2 AS id) b USING (id, ID)",
            "SELECT * REPLACE (7 AS x) FROM (SELECT 1 AS x) a CROSS JOIN (SELECT 2 AS x) b",
            "SELECT * EXCEPT (missing) FROM (SELECT 1 AS id) s", "SELECT * REPLACE (2 AS missing) FROM (SELECT 1 AS id) s",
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

    private static void WildcardMappings(Action<bool, string> check)
    {
        const string insert = "INSERT Sales.Target (a, b, c) WITH src AS (SELECT 1 AS x, 2 AS y)\r\n" +
            "SELECT /* 🧭 */ 7, s.* EXCEPT (y), 9 FROM src s";
        foreach (var family in new[] { "insertTarget", "trace" })
        {
            var result = Bind(insert, [family]);
            var arm = result.Items.Single(i => i.WildcardMatch == "position");
            var slots = result.Items.Where(i => i.Scope == arm.Id).ToArray();
            check(result.Reasons.SequenceEqual(["unknownWidth"]) && arm.Parent == 0 &&
                slots is [{ Ordinal: 1 }, { Kind: "star", Source: var source }, { Kind: "output", Ordinal: null },
                    { Kind: "source", Local: true, Name.Value: "s", DefinitionId: not null, Id: var id }] &&
                source == id && slots[0].Id + 2 == slots[2].Id && result.Edges.Count == 0,
                $"GoogleSQL {family} leaves consecutive projection IDs around an opaque local gap without pairing its prefix");
        }

        const string first = "SELECT s.* FROM (SELECT 1 AS a, 2 AS b) s ";
        const string last = " SELECT 3 AS b, 4 AS a";
        foreach (var op in new[] { "UNION ALL", "UNION ALL BY NAME", "INTERSECT DISTINCT STRICT CORRESPONDING" })
        {
            var result = Bind(first + op + last, ["setMapping"]);
            var mode = op == "UNION ALL" ? "position" : "name";
            check(result.Items.Where(i => i.Parent == 0).ToArray() is [{ WildcardMatch: var a }, { WildcardMatch: var b }] &&
                a == mode && b == mode && result.Items.Any(i => i is { Kind: "star", Source: not null }) &&
                result.Edges.Count == 0 && result.Reasons.SequenceEqual(["unknownWidth"]),
                $"GoogleSQL {op} defers the entire route until the local projection is available");
        }
        foreach (var op in new[] { "UNION ALL BY NAME ON (b, a)", "UNION ALL CORRESPONDING",
            "INNER UNION ALL BY NAME", "LEFT OUTER UNION ALL BY NAME", "FULL UNION ALL CORRESPONDING" })
        {
            var result = Bind(first + op + last, ["setMapping"]);
            check(result.Items.Any(i => i is { Kind: "star", Source: not null }) &&
                result.Items.All(i => i.WildcardMatch is null) && result.Edges.Count == 0,
                $"GoogleSQL {op} cannot be stitched as a positional or strict-name wildcard route");
        }
        var mixed = Bind(first + "UNION ALL BY NAME" + last + " UNION ALL" + last, ["setMapping"]);
        check(mixed.Items.All(i => i.WildcardMatch is null) && mixed.Edges.Count == 0,
            "a mixed set never leaves a stitchable named prefix");
        var unknown = Bind("INSERT T (x, y) SELECT *, 1 FROM Sales.Orders", ["insertTarget", "trace"]);
        check(unknown.Reasons.Contains("unknownWidth") && unknown.Edges.Count == 0 &&
            unknown.Items.Single(i => i.Kind == "star") is { Source: null, Sources: null, Replacements: null },
            "an unverified persistent wildcard never supplies positions or source proofs");
    }

    private static void WildcardLineage(Action<bool, string> check)
    {
        const string sql = "SELECT /* 🧭 */ * EXCEPT (note) REPLACE (l.x + r.y AS x, '🌊' AS y),\r\n" +
            "r.* REPLACE (CAST(l.x AS STRING) AS y), r.y AS tail " +
            "FROM (SELECT 1 AS id, 2 AS x, 'a' AS note) l JOIN (SELECT 3 AS id, 4 AS y) r USING (id)";
        foreach (var family in new[] { "trace", "lineage" })
        {
            var result = Bind(sql, [family]);
            var slots = result.Items.Where(i => i.Kind == "star").ToArray();
            check(result.Reasons.SequenceEqual(["unknownWidth"]) && slots is
                [{ Sources: [var a, var b], Replacements: [var x, var y] }, { Source: var right, Replacements: [var cast] }] &&
                b == right && result.Items[a] is { Name.Value: "l", Local: true, DefinitionId: not null } &&
                result.Items[b] is { Name.Value: "r", Local: true, DefinitionId: not null } &&
                result.Items[x] is { Kind: "expression", Name.Value: "x", Origin: null, Type: null } &&
                sql[result.Items[x].Span.Start..result.Items[x].Span.End] == "l.x + r.y" &&
                result.Items[y] is { Name.Value: "y", SourceFree: true, Origin: null, Type: null } &&
                result.Items[cast] is { Name.Value: "y", SourceFree: null, Origin: null, Type: null } &&
                sql[result.Items[cast].Span.Start..result.Items[cast].Span.End] == "CAST(l.x AS STRING)" &&
                result.Edges.Where(e => e.To == x).Select(e => result.Items[e.From].Relation).SequenceEqual([a, b]) &&
                result.Edges.Where(e => e.To == cast).Select(e => result.Items[e.From].Relation).SequenceEqual([a]) &&
                result.Items.Single(i => i.Name?.Value == "tail") is { Ordinal: null, Relation: var tail } && tail == b,
                $"GoogleSQL {family} keeps USING contributors and traces each replacement independently of the old column");
        }
        var direct = Bind("SELECT * REPLACE (s.y AS x) FROM (SELECT 1 AS x, 2 AS y) s", ["trace"]);
        check(direct.Items.Single(i => i.Kind == "star").Replacements is [var id] &&
            direct.Items[id] is { Origin: ["s", "y"], Name.Value: "x", Relation: not null } &&
            direct.Edges.Any(e => e.To == id && direct.Items[e.From] is { Kind: "output", Name.Value: "y" }),
            "a direct replacement links the new input to the destination name");
        var missing = Bind("SELECT * REPLACE (s.x + s.missing AS y) FROM (SELECT 1 AS x, 2 AS y) s", ["lineage"]);
        check(missing.Reasons.Contains("unresolved") && missing.Items.Single(i => i.Kind == "star").Replacements is [var orphan] &&
            missing.Items[orphan] is { Origin: null, SourceFree: null } && missing.Edges.Count == 0,
            "an unresolved replacement cannot report a partial origin or inherit the replaced column");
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
            { IsIncomplete: false, Items: [_, { Form: "literal", Type.Value.Base: "INT64", Nullable.Value: false }, { Clause: "groupBy", Output: 1 }] },
            "grouped literals retain their type independently of ordinal references");
        const string afterGroup = "SELECT 1 AS n GROUP BY 1; SELECT 2 AS m;";
        check(Bind(afterGroup) is { IsIncomplete: false, Items: [_, { Name.Value: "n", Type.Value.Base: "INT64", Nullable.Value: false },
                _, { Name.Value: "m", Type.Value.Base: "INT64", Nullable.Value: false }] } &&
            Bind(afterGroup, ["ordinal", "outputType", "nullability"]).Items is
                [_, { Type.Value.Base: "INT64", Nullable.Value: false }, { Clause: "groupBy" },
                    _, { Name.Value: "m", Type.Value.Base: "INT64", Nullable.Value: false }],
            "toggling ordinal references cannot change type or nullability evidence for either statement");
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

        const string values = "INSERT INTO Sales.Orders (`first name`, total) VALUES ('🧭', CAST(NULL AS INT64)),\r\n('x', 8 + 9);";
        var rows = Bind(values, ["insertTarget", "trace", "outputType", "nullability"]);
        var scopes = rows.Items.Where(i => i.Parent == 0).ToArray();
        check(rows.Items[0].Destination is ["Sales", "Orders"] && rows.Items[1].Name?.Value == "first name" &&
            scopes is [{ ValuesRow: 1 }, { ValuesRow: 2 }] &&
            values[scopes[0].Span.Start..scopes[0].Span.End] == "('🧭', CAST(NULL AS INT64))" &&
            values[scopes[1].Span.Start..scopes[1].Span.End] == "('x', 8 + 9)" &&
            rows.Items.Where(i => i.Kind == "output").ToArray() is [{ Ordinal: 1, Type.Value.Base: "STRING" },
                { Ordinal: 2, Nullable.Value: true }, { Ordinal: 1 }, { Ordinal: 2, Type.Value.Base: "INT64", Nullable.Value: false }] &&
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
        var absolute = Bind("SELECT s.a + ABS(s.b) FROM Sales.S AS s", ["trace"]);
        check(absolute.Items.Count(i => i.Origin is not null) == 2, "GoogleSQL traces both operands through ABS");
        foreach (var rhs in new[] { "SUM(s.b) OVER ()", "unknown_alias.b" })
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

        foreach (var malformed in new[]
        {
            "INSERT T (a,b) VALUES (1,2),(3)", "INSERT T (a,b) SELECT 1", "INSERT T (a,b) SELECT 1,2 UNION ALL SELECT 3",
            "INSERT T (a,) VALUES (1)", "INSERT T (a) VALUES (1,)", "INSERT T (a) VALUES (1),", "INSERT T (a,A) SELECT 1,2",
            "INSERT T (a) VALUES (*)", "INSERT T (a) VALUES (s.*)", "INSERT T (a) SELECT (*)", "INSERT T (`d.a`) VALUES (1)",
            "SELECT 1 ORDER BY 1 UNION ALL SELECT 2", "SELECT 1 LIMIT 1 UNION ALL SELECT 2",
            "INSERT T VALUES (1)", "INSERT `bad\u202ename` (a) VALUES (1)", "INSERT T (`bad\u202ename`) VALUES (1)",
            "SELECT 1 AS x UNION ALL BY NAME SELECT 2 AS y", "SELECT 1 AS x UNION DISTINCT CORRESPONDING SELECT 2 AS y",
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
        var projections = Bind("INSERT T(a) VALUES (3); INSERT T(a) SELECT 4; SELECT 5;", ["outputType"]);
        check(!projections.IsIncomplete && projections.Edges.Count == 0 &&
            projections.Items.Where(i => i.Kind == "output").Select(i => i.Type?.Value?.Base).SequenceEqual(["INT64", "INT64", "INT64"]),
            "regular and INSERT projections do not depend on assignment, trace or conversion hints");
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

    private static void NameBasedSets(Action<bool, string> check)
    {
        foreach (var rule in new[] { "BY NAME", "STRICT CORRESPONDING" })
        {
            var text = $"SELECT 1 AS x, 2 AS y UNION ALL {rule} SELECT 3 AS Y, 4 AS X";
            foreach (var family in new[] { "setMapping", "trace", "lineage" })
            {
                var result = Bind(text, [family]);
                check(!result.IsIncomplete && result.Edges.Count == 2 &&
                    result.Edges.All(e => e.Kind == "branchByName" &&
                        result.Items[e.From].Ordinal != result.Items[e.To].Ordinal &&
                        string.Equals(result.Items[e.From].Name?.Value, result.Items[e.To].Name?.Value, StringComparison.OrdinalIgnoreCase)),
                    $"GoogleSQL {family} matches {rule} by name across reversed positions");
            }
        }
        foreach (var (mode, keyword) in new[]
        {
            ("", "CORRESPONDING"), ("INNER ", "BY NAME"), ("LEFT OUTER ", "BY NAME"),
            ("FULL ", "CORRESPONDING"), ("FULL OUTER ", "BY NAME ON (a, b, c)"), ("LEFT ", "CORRESPONDING BY (a, b)")
        })
        {
            var text = $"SELECT 1 AS a, 2 AS b /* match */ {mode}UNION ALL {keyword} SELECT 3 AS b, 4 AS c";
            var parsed = GoogleSqlParser.Parse(text, new(ExtendedSetMatching: true));
            var result = Bind(text, ["setMapping"]);
            check(!parsed.HasErrors && parsed.ToFullText() == text && !result.IsIncomplete &&
                result.Edges is [{ Kind: "branchByName", From: 5, To: 3 }],
                $"GoogleSQL {mode} {keyword} preserves tokens and maps only the shared column");
        }
        const string prefix = "INSERT T (one, two) SELECT 1 AS x, 2 AS y UNION ALL BY NAME ";
        var ordered = Bind(prefix + "SELECT 3 AS y, 4 AS x", ["insertTarget"]);
        check(ordered.Edges.Count(e => e.Kind == "assigns") == 2 && ordered.Edges.Count(e => e.Kind == "branchByName") == 2,
            "a name-based insert still writes in result order");
        var reordered = Bind(prefix + "ON (y,x) SELECT 3 AS y, 4 AS x", ["insertTarget"]);
        check(reordered.IsIncomplete && reordered.Edges.Count == 2 && reordered.Edges.All(e => e.Kind == "branchByName"),
            "a reordered name list cannot be assigned by first-branch ordinal");
        foreach (var sql in new[]
        {
            "SELECT 1 AS a UNION ALL BY NAME SELECT 2 AS b", "SELECT 1 AS a UNION ALL CORRESPONDING SELECT 2 AS b",
            "SELECT 1 AS a, 2 AS A UNION ALL BY NAME SELECT 3 AS a, 4 AS b",
            "SELECT 1 UNION ALL BY NAME SELECT 2", "SELECT 1 AS a UNION ALL BY NAME SELECT * FROM t",
            "SELECT 1 AS a UNION ALL BY NAME ON (a,A) SELECT 2 AS a",
            "SELECT 1 AS a UNION ALL BY NAME ON (a,) SELECT 2 AS a",
            "SELECT 1 AS a UNION ALL BY NAME ON (b) SELECT 2 AS a",
            "SELECT 1 AS a FULL OUTER UNION ALL SELECT 2 AS a",
            "SELECT 1 AS a LEFT UNION ALL STRICT CORRESPONDING SELECT 2 AS a",
            "SELECT 1 AS a UNION ALL BY NAME SELECT 2 AS a UNION ALL SELECT 3 AS a"
        })
            check(Bind(sql, ["setMapping"]) is { IsIncomplete: true, Edges.Count: 0 },
                "GoogleSQL rejects incomplete, duplicated or mixed correspondence for " + sql);
    }

    private static void Scopes(Action<bool, string> check)
    {
        var types = Bind("WITH c AS (SELECT 1 AS x) SELECT x FROM c", ["outputType"]);
        check(!types.IsIncomplete && types.Items.Where(i => i.Kind == "output").ToArray() is
            [{ Type.Value.Base: "INT64" }, { Type.Value.Base: "INT64", Type.Evidence: "inferred" }] &&
            types.Items.All(i => i.Origin is null && i.Relation is null) && types.Edges.Count == 0,
            "GoogleSQL CTE direct types do not require tracing or mappings");
        var union = Bind("WITH c AS (SELECT 1 AS x UNION ALL SELECT 1.5 AS y) SELECT x FROM c", ["outputType"]);
        check(union.Items.Last(i => i.Kind == "output").Type?.Value?.Base == "FLOAT64" &&
            union.Items.First(i => i.Kind == "output") is { Type.Value.Base: "INT64", SetType.Value.Base: "FLOAT64" },
            "a named CTE exposes the common type without replacing its first arm's local type");
        var skipped = Bind("SELECT x FROM UNNEST([1]) AS x; SELECT a.id FROM ds.A a", ["lineage"]);
        check(skipped.IsIncomplete && skipped.Items.Last(i => i.Kind == "output").Origin is ["ds", "A", "id"],
            "an unresolved UNNEST origin does not suppress a later independent projection");
        const string values = "DECLARE n INT64 DEFAULT (SELECT MAX(v) FROM ds.T); DECLARE m INT64 DEFAULT n; " +
            "DECLARE k INT64 DEFAULT CAST(m AS INT64); SELECT n, m, k, k+1, 2";
        var dependent = Bind(values, ["lineage", "outputType"]);
        check(dependent.IsIncomplete && dependent.Items.Where(i => i.SourceFree == true).ToArray() is [{ Form: "literal" }] &&
            dependent.Items.Count(i => i is { Form: "local", Type.Value.Base: "INT64" }) == 3 &&
            dependent.Items.All(i => i.Kind != "expression"), "a scalar type cannot certify source-free defaults or their dependents");
        const string hops = "WITH c AS (SELECT /* 🧭 */ s.amount AS net FROM Sales.Orders s),\r\n" +
            "d AS (SELECT c.net AS cost FROM c) SELECT t.cost AS final FROM (SELECT d.cost FROM d) t";
        foreach (var family in new[] { "lineage", "trace" })
        {
            var result = Bind(hops, [family]);
            var declarations = result.Items.Where(i => i.DeclarationKind is not null).ToArray();
            var outputs = result.Items.Where(i => i.Kind == "output").ToArray();
            check(!result.IsIncomplete && declarations.Select(i => i.DeclarationKind).SequenceEqual(["cte", "cte", "derived"]) &&
                declarations.All(i => i.Identifier is { } id && hops[id.Start..id.End] == i.Declaration) &&
                outputs is [{ Origin: ["Sales", "Orders", "amount"], Qualifier: "s" }, { Origin: ["c", "net"] },
                    { Origin: ["d", "cost"] }, { Origin: ["t", "cost"] }] &&
                outputs.All(i => i.Relation is { } relation && result.Items[relation].Scope == i.Scope && i.Type is null) &&
                outputs.Zip(outputs.Skip(1)).All(pair =>
                    result.Edges.Contains(new QueryHintEdge("contributes", pair.First.Id, pair.Second.Id, "syntax"))),
                $"GoogleSQL {family} walks a CTE chain and a derived alias with exact UTF-16 declaration ranges");
        }
        var joined = Bind("WITH c AS (SELECT i.x AS p FROM ds.Items i) SELECT a.p + b.p AS total FROM c a JOIN c b ON a.p=b.p",
            ["lineage"]);
        var inputs = joined.Items.Where(i => i.Kind == "expression").ToArray();
        check(!joined.IsIncomplete && inputs is [{ Origin: ["c", "p"], Qualifier: "a" }, { Origin: ["c", "p"], Qualifier: "b" }] &&
            inputs[0].Relation != inputs[1].Relation &&
            joined.Items[inputs[0].Relation!.Value].DefinitionId == joined.Items[inputs[1].Relation!.Value].DefinitionId &&
            joined.Edges.Count(e => joined.Items[e.From].Kind == "expression" && joined.Items[e.To].Name?.Value == "total") == 2,
            "repeated references retain their own aliases and both contributors to a calculation");
        var nested = Bind("WITH c AS (SELECT 1 AS x) SELECT c.x, t.x FROM c CROSS JOIN " +
            "(WITH c AS (SELECT 2 AS x) SELECT x FROM c) t", ["trace"]);
        var reads = nested.Items.Where(i => i is { Kind: "source", Name.Value: "c" }).ToArray();
        check(!nested.IsIncomplete && reads.Length == 2 && reads.Select(i => i.DefinitionId).Distinct().Count() == 2 &&
            reads.All(i => i.DefinitionId is { } id && nested.Items[id].Declaration == "c"),
            "a derived WITH shadows an outer CTE only inside its own lexical scope");
        var anonymous = Bind("SELECT x AS z FROM (SELECT s.id AS x FROM ds.Source s)", ["lineage"]);
        check(!anonymous.IsIncomplete && anonymous.Items.Last(i => i.Kind == "output").Origin is ["x"] &&
            anonymous.Edges.Any(e => anonymous.Items[e.From].Origin is ["ds", "Source", "id"] &&
                anonymous.Items[e.To].Name?.Value == "z"),
            "anonymous GoogleSQL derived columns keep their underlying output without fabricating an alias");
        foreach (var partial in new[] { "a.x + b.x", "a.x + @unknown", "a.x + (SELECT b.x FROM t b)" })
        {
            var result = Bind("SELECT " + partial + " AS incomplete, a.y AS known FROM ds.A a", ["lineage", "trace"]);
            check(result.IsIncomplete && result.Items.All(i => i.Kind != "expression") &&
                result.Edges is [{ Kind: "contributes" } link] && result.Items[link.To].Name?.Value == "known",
                "unresolved operands retire only the incomplete calculation, never a subset of its origins");
        }
        var scalar = Bind("SELECT COALESCE((SELECT a.id), b.id) AS n FROM ds.A a JOIN ds.B b ON a.id=b.id", ["lineage"]);
        check(scalar.Items.Where(i => i.Kind == "expression").ToArray() is
            [{ Origin: ["ds", "A", "id"] }, { Origin: ["ds", "B", "id"] }],
            "a source-free scalar subquery resolves through the enclosing aliases");

        const string temp = "CREATE TEMP TABLE t AS SELECT s.id FROM ds.Source s; INSERT t (id) VALUES (1); " +
            "SELECT id FROM _SESSION.t; DROP TABLE IF EXISTS _SESSION.t; CREATE TEMP TABLE t (v INT64); SELECT v FROM t;";
        var script = Bind(temp, ["lineage", "trace"]);
        var temps = script.Items.Where(i => i.DeclarationKind == "temp").ToArray();
        var uses = script.Items.Where(i => i.DefinitionId is not null).ToArray();
        check(!script.IsIncomplete && temps.Length == 2 &&
            uses.Select(i => i.Usage).SequenceEqual(["write", "read", "read"]) &&
            uses.Select(i => i.DefinitionId).SequenceEqual([temps[0].Id, temps[0].Id, temps[1].Id]) &&
            script.Edges.Count(e => script.Items[e.From].Kind == "output" && script.Items[e.To].Kind == "output") == 1 &&
            script.Edges.All(e => script.Items[e.From].Scope != temps[0].Id || script.Items[e.To].Scope == temps[0].Id),
            "temporary writes, session-qualified reads, DROP and redefinition bind in script order");
        const string rewrite = "CREATE TEMP TABLE t AS SELECT s.id FROM ds.S s; INSERT t (id) SELECT id FROM t; SELECT id FROM t;";
        var written = Bind(rewrite, ["trace"]);
        var readers = written.Items.Where(i => i.Origin is ["t", "id"]).ToArray();
        check(readers.Length == 2 && written.Edges.Single(e => written.Items[e.From].Origin is ["ds", "S", "id"]).To == readers[0].Id &&
            written.Edges.All(e => e.To != readers[1].Id || written.Items[e.From].Kind == "source"),
            "a temporary write no longer exposes the creating projection as the only source after the write");
        var readAt = rewrite.LastIndexOf("SELECT", StringComparison.Ordinal);
        var refocused = Bind(rewrite, ["lineage"], focus: new(readAt, readAt + 6));
        check(refocused.Items.Last(i => i.Kind == "output").Origin is ["t", "id"] &&
            refocused.Edges.All(e => refocused.Items[e.From].Kind != "output"),
            "focus cannot skip a temporary write when proving the base source");
        var local = Bind("DECLARE n INT64; SELECT n, 3 AS three; SELECT a.x + 1 AS more FROM ds.A a", ["lineage"]);
        check(local.Items.Where(i => i.SourceFree == true).ToArray() is
            [{ Form: "local" }, { Form: "literal" }, { Kind: "expression" }] &&
            local.Items.Where(i => i.Origin is not null).All(i => i.SourceFree is null),
            "literal and script-local inputs do not erase another operand's lineage");
        var at = temp.LastIndexOf("SELECT", StringComparison.Ordinal);
        var focused = Bind(temp, ["trace"], focus: new(at, at + 6));
        check(focused.Items.Where(i => i.DefinitionId is not null).ToArray() is [{ Usage: "read" }] &&
            focused.Items.Last(i => i.Kind == "output").Origin is ["t", "v"],
            "focused reads retain earlier definition lifetimes without unrelated statements");
        foreach (var bad in new[]
        {
            "WITH c AS (SELECT 1 AS x, 2 AS X) SELECT x FROM c",
            "WITH c AS (SELECT 1 AS x), C AS (SELECT 2 AS x) SELECT x FROM c",
            "WITH c(x) AS (SELECT 1) SELECT x FROM c",
            "WITH RECURSIVE c AS (SELECT 1 AS x UNION ALL SELECT x FROM c) SELECT x FROM c",
            "WITH c AS (SELECT * FROM t) SELECT x FROM c",
            "SELECT x FROM ds.A a JOIN ds.B b ON a.x=b.x",
            "SELECT a.x FROM ds.A a JOIN ds.B A ON a.x=A.x",
            "SELECT x FROM _SESSION.t",
            "CREATE TEMP TABLE t (x INT64); DROP TABLE t; SELECT x FROM t",
            "CREATE TEMP TABLE IF NOT EXISTS t (x INT64); SELECT x FROM t",
            "EXECUTE IMMEDIATE 'SELECT 1'; SELECT x FROM t"
        })
            check(Bind(bad, ["lineage"]) is { IsIncomplete: true } result &&
                result.Items.All(i => i.Origin is null) && result.Edges.All(e => result.Items[e.From].Kind != "output"),
                "GoogleSQL withholds ambiguous, recursive or unverifiable origins for " + bad);
    }

    private static void Limits(Action<bool, string> check)
    {
        var deep = "SELECT " + new string('(', 256) + "1" + new string(')', 256);
        var wide = "SELECT " + string.Join(',', Enumerable.Repeat("1", QueryHintBuilder.MaxItems));
        check(Bind(deep) is { IsIncomplete: true, Items.Count: 0 } && Bind(wide) is { Reasons: ["budget"], Items.Count: 0 },
            "GoogleSQL parser depth and graph limits fail closed");
        // 99 whole-row stars over 40 inputs, 38 qualified stars, and two contributors to t0.x.
        var columns = string.Join(',', Enumerable.Repeat("*", 99).Concat(Enumerable.Repeat("t0.*", 38)));
        var sources = string.Join(" CROSS JOIN ", Enumerable.Range(0, 40).Select(i => $"c t{i}"));
        var sql = $"WITH c AS (SELECT 1 AS x) SELECT t0.x, {columns}";
        check(Bind($"{sql} FROM {sources}", ["trace"]) is { Reasons: ["unknownWidth"], Edges.Count: 2 } &&
            Bind($"{sql} REPLACE (2 AS x) FROM {sources}", ["trace"]) is { Reasons: ["budget"], Items.Count: 0, Edges.Count: 0 },
            "one REPLACE reference above the combined wildcard and trace limit retires the whole GoogleSQL graph");
        check(Bind("SELECT 1 AS `x\u202ey`") is { IsIncomplete: true, Items: [_, { Name: null, Type.Value.Base: "INT64" }] },
            "unsafe alias is never emitted as metadata");
        try { Bind("SELECT 1", token: new CancellationToken(true)); check(false, "cancelled GoogleSQL analysis returned"); }
        catch (OperationCanceledException) { check(true, "GoogleSQL analysis observes cancellation before parsing"); }
    }

    private static void Inspection(Action<bool, string> check)
    {
        const string cte = "WITH c AS (SELECT '🧭' AS v, 2 AS n)\r\nSELECT a.n FROM c a JOIN c b ON a.n=b.n";
        foreach (var family in new[] { "cteColumns", "cteReferences", "cteSchema" })
        {
            var result = Bind(cte, [family]);
            var owner = result.Items.Single(i => i.DeclarationKind == "cte");
            var outputs = result.Items.Where(i => i.Kind == "output" && i.Scope == owner.Id).ToArray();
            check((owner.ColumnsComplete == true) == (family != "cteReferences") &&
                (owner.ReferencesComplete == true) == (family == "cteReferences") &&
                outputs is [{ Name.Value: "v", Ordinal: 1 }, { Name.Value: "n", Ordinal: 2 }] &&
                (outputs[0].Type?.Value?.Base == "STRING") == (family == "cteSchema") &&
                result.Items.Count(i => i.DefinitionId == owner.Id && i.Usage == "read" && cte[i.Span.Start..i.Span.End] == "c") == 2,
                $"GoogleSQL {family} separately proves the ordered schema and complete reference list");
        }
        const string union = "WITH c AS (SELECT 1 AS x) SELECT x FROM c UNION ALL SELECT 2";
        var schemaOnly = Bind(union, ["cteSchema"]);
        check(schemaOnly.Items.Any(i => i is { DeclarationKind: "cte", ColumnsComplete: true }) &&
            schemaOnly.Items.Any(i => i is { Name.Value: "x", Type.Value.Base: "INT64" }) &&
            schemaOnly.Items.All(i => i.SetType is null) &&
            Bind(union, ["cteSchema", "setMapping"]).Items.Any(i => i.SetType?.Value?.Base == "INT64"),
            "GoogleSQL schema inspection must not publish an unrequested common set type");
        const string combined = "CREATE TEMP TABLE dst(n FLOAT64); " +
            "INSERT dst WITH c AS (SELECT 1 AS n) SELECT s.* REPLACE (s.n + 1 AS n) FROM c AS s";
        foreach (var family in new[] { "implicitConversion", "narrowing" })
        {
            var graph = Bind(combined, ["tempWrites", "cteReferences", "cteColumns", family]);
            var definition = graph.Items.Single(i => i.DeclarationKind == "cte");
            var temp = graph.Items.Single(i => i.DeclarationKind == "temp");
            check(definition is { ColumnsComplete: true, ReferencesComplete: true } && temp.ReferencesComplete == true &&
                graph.Items.Single(i => i.Usage == "write").DefinitionId == temp.Id &&
                graph.Items.Single(i => i.Kind == "target") is { Implicit: true, Type.Value.Base: "FLOAT64" } &&
                graph.Items.Single(i => i.Kind == "star") is { Source: { } id, Replacements: [var expression], Scope: { } scope } &&
                graph.Items[scope].WildcardMatch == "position" && graph.Items[expression].Type?.Value?.Base == "INT64" &&
                graph.Items.Single(i => i.Usage == "read") is { Name.Value: "s", Local: true } read &&
                read.Id == id && read.DefinitionId == definition.Id && graph.Items.All(i => i.Conversion is null),
                "inspection retains one CTE use and typed wildcard ingredients for " + family);
        }
        var declared = Bind("CREATE TEMP TABLE t(label STRING(3)); INSERT t(label) VALUES ('long'); SELECT label FROM t",
            ["tempSchema", "tempReads", "tempWrites", "narrowing"]);
        check(declared.Items[0] is { ColumnsComplete: true, ReferencesComplete: true } &&
            declared.Items[1] is { Form: null, Type.Value.Capacity: { Unit: "characters", Size: 3 } } &&
            declared.Items.Last(i => i.Kind == "output").Type is { Value: { Base: "STRING", Capacity: null } } &&
            declared.Items.Single(i => i.Kind == "conversion").Conversion is { Context: "write", CertainLoss: true },
            "declared widths remain available in a temporary schema and write conversion but disappear on read");
        var ddl = Bind("CREATE TEMP TABLE t(label STRING(3)); SELECT label FROM t", ["outputType", "tempSchema"]);
        check(ddl.Items.Where(i => i.Kind == "output").ToArray() is
            [{ Form: null, Type.Value.Capacity.Size: 3 }, { Form: "column", Type.Value.Base: "STRING" }],
            "the schema inspector never turns a DDL identifier into a second output label");
        var gap = Bind("WITH c AS (SELECT * FROM t) SELECT * FROM c", ["cteColumns", "cteReferences"]);
        check(gap.Items.Single(i => i.DeclarationKind == "cte") is { ColumnsComplete: null, ReferencesComplete: true },
            "an opaque CTE can still have proven references");
        var hidden = Bind("WITH c AS (SELECT 1 AS x) SELECT x FROM c WHERE EXISTS(SELECT 1 FROM c)", ["cteReferences"]);
        check(hidden.Reasons.Contains("unresolved") && hidden.Items.All(i => i.ReferencesComplete is null),
            "an unbound predicate reference suppresses partial counts and explains the omission");
        var many = string.Join(" UNION ALL ", Enumerable.Repeat("SELECT 1 FROM c", QueryHintBuilder.MaxItems + 1));
        var oversized = Bind($"WITH c AS (SELECT 1 AS x) SELECT 1 WHERE EXISTS ({many})", ["cteReferences"]);
        check(oversized.Reasons.Contains("budget") && oversized.Items.All(i => i.ReferencesComplete is null),
            "the inspection limit covers hidden references even when the outer graph is tiny");
        const string temps = "CREATE TEMP TABLE t (id INT64); INSERT INTO t VALUES (1); SELECT id FROM t; DROP TABLE t; " +
            "CREATE TEMP TABLE t AS SELECT 'x' AS name; SELECT name FROM t";
        foreach (var family in new[] { "tempReads", "tempWrites", "tempColumns", "tempSchema" })
        {
            var result = Bind(temps, [family]);
            var definitions = result.Items.Where(i => i.DeclarationKind == "temp").ToArray();
            check(definitions.Length == 2 && definitions.All(i => (i.ColumnsComplete == true) == (family is "tempColumns" or "tempSchema")
                && (i.ReferencesComplete == true) == (family is "tempReads" or "tempWrites")) &&
                definitions.All(d => result.Items.Count(i => i.DefinitionId == d.Id && i.Usage == "read") == 1) &&
                result.Items.Single(i => i.Usage == "write").DefinitionId == definitions[0].Id &&
                (result.Items.Single(i => i.Scope == definitions[0].Id && i.Kind == "output").Type?.Value?.Base == "INT64") == (family == "tempSchema"),
                $"GoogleSQL {family} keeps temp declaration lifetimes and separates reads from writes");
        }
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
        var structured = BigQueryEntries.FromTable(new() { Schema = new() { Fields = [
            new() { Name = "payload", Type = "RECORD", Fields = [new() { Name = "nested", Type = "STRING" }] },
            new() { Name = "name", Type = "STRING" }
        ] } });
        var ambiguous = BigQueryEntries.FromTable(new() { Schema = new() { Fields = [
            new() { Name = "one", Type = "STRING" }, new() { Name = "ONE", Type = "STRING" }
        ] } });
        BigQueryEntry Entry(string name, BigQueryDetail? value) => new("bqTable", "bqTables", null, name, 1, null, Detail: value);
        var read = new BigQueryReader(search.Limits, search.Pool, null).Read(Project, Dataset, [
            new("bqView", "bqViews", null, "Summary", 1, null, Detail: detail),
            new("bqRoutine", "bqRoutines", "scalar", "Compute", 1, null, Detail: new(null, null, null, [])),
            new("bqRoutine", "bqRoutines", "procedure", "Rebuild", 1, null, Detail: new(null, null, null, [])),
            Entry("Tree", structured), Entry("Ambiguous", ambiguous),
            new("bqView", "bqViews", null, "TreeView", 1, null, Detail: structured),
            Entry("KeyOrders", OrdersWithKey()), Entry("Customers", CustomerKey()),
            CallEntry("SaveAmount", "procedure", """
                {"routineType":"PROCEDURE","arguments":[{"name":"amount","mode":"IN","dataType":{"typeKind":"INT64"}},
                    {"name":"result","mode":"OUT","dataType":{"typeKind":"INT64"}}]}
                """),
            CallEntry("fee", "scalar", """
                {"routineType":"SCALAR_FUNCTION","arguments":[{"name":"price","dataType":{"typeKind":"NUMERIC"}}]}
                """),
            CallEntry("Ambiguous", "scalar", """
                {"routineType":"SCALAR_FUNCTION","arguments":[{"name":"rate","dataType":{"typeKind":"INT64"}}]}
                """),
            CallEntry("Ambiguous", "scalar", """
                {"routineType":"SCALAR_FUNCTION","arguments":[{"name":"price","dataType":{"typeKind":"NUMERIC"}}]}
                """),
            CallEntry("unverified", "scalar", """
                {"routineType":"SCALAR_FUNCTION","arguments":[{"name":"x","argumentKind":"ANY_TYPE"}]}
                """),
            Entry("Orders", detail), Entry("Listed", null), Entry("Bulk", detail with { Bulk = true }),
            Entry("Prior", detail with { Carried = true, Stale = true }), Entry("Cut", detail with { ColumnsCut = true }),
            Entry("Catalog", IndexedShape()), Entry("Incomplete", IncompleteShape()),
            new("bqRoutine", "bqRoutines", "scalar", "asFloat", 1, null, Detail: FunctionShape())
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
        foreach (var name in new[] { "Tree", "TreeView" })
        {
            var source = Local($"SELECT 1 FROM Sales.{name}", families: ["objectColumns"]);
            check(source.Items.Single(i => i.Kind == "source").Object?.Columns == 2,
                "GoogleSQL counts only top-level fields in a complete schema for " + name);
            check(Local($"SELECT 1 FROM Sales.{name}", families: ["objectPeek"]).Items.All(i => i.Object?.Columns is null),
                "GoogleSQL omits counts when only Peek is enabled");
        }
        var repeated = Local(string.Concat(Enumerable.Repeat("SELECT 1 FROM Sales.Orders a; ", 64)) +
            "SELECT o.Id FROM Sales.Orders o", families: ["objectKind", "outputType"]);
        check(!repeated.IsIncomplete && repeated.Items.Count(i => i.Object?.Alias == "a") == 64 &&
            repeated.Items.Last(i => i.Kind == "output").Type?.Value?.Base == "INT64" &&
            repeated.Items.Single(i => i.Object?.Alias == "o").Object?.Path is [Project, Dataset, "Orders"],
            "repeated references share an exact owner lookup without exhausting the budget for subsequent types");
        var partial = Local("SELECT 1 FROM Sales.Ambiguous", families: ["objectKind", "objectColumns"]);
        check(partial.Items.Single(i => i.Kind == "source").Object is { Kind: "table", Columns: null }
            && partial.Reasons.Contains("incompleteMetadata"), "a path gap suppresses only the column count");
        foreach (var family in new[] { "objectKind", "objectColumns", "objectPeek" })
        {
            var result = Local("SELECT 1 FROM Sales.Orders o", families: [family]);
            check(result.Items.Single(i => i.Kind == "source").Object is
                { Path: [Project, Dataset, "Orders"], Kind: "table", Alias: "o", Columns: null, Indexes: null },
                "GoogleSQL does not count a legacy flat schema for " + family);
        }
        foreach (var (sql, kind) in new[] { ("SELECT * FROM Sales.Summary", "view"),
            ("CALL Sales.Rebuild()", "routine"), ("SELECT Sales.Compute(2)", "routine") })
            check(Local(sql, families: ["objectPeek"]).Items.Any(i => i.Object?.Kind == kind),
                "GoogleSQL verifies the held object before Peek for " + sql);
        foreach (var sql in new[] { "WITH Orders AS (SELECT 1 AS Id) SELECT * FROM Orders", "SELECT * FROM Sales.orders",
            "SELECT * FROM Sales.Listed", "SELECT * FROM Sales.Bulk", "SELECT * FROM _SESSION.Orders", "CALL Sales.Orders()",
            "CALL Sales.Compute()", "SELECT Sales.Rebuild(2)" })
            check(Local(sql, families: ["objectKind", "objectPeek"]).Items.All(i => i.Object is null),
                "GoogleSQL excludes shadowed, stale and unsupported objects: " + sql);
        var reviewed = Local("SELECT Sales.asFloat(c.id), c.address.zip FROM Sales.Catalog AS c",
            families: ["objectColumns", "objectPeek", "argument", "outputType", "nullability"]);
        check(reviewed.Items.Where(i => i.Kind == "output").ToArray() is
                [{ Type.Value.Base: "FLOAT64" }, { Type.Value.Base: "STRING", Nullable.Value: true }] &&
            reviewed.Items.Single(i => i.Kind == "argument").Argument?.Parameter == "x" &&
            reviewed.Items.Single(i => i.Object?.Kind == "table").Object is { Columns: 8, Alias: "c" } &&
            reviewed.Items.Single(i => i.Object?.Kind == "routine").Object?.Path is [Project, Dataset, "asFloat"],
            "object labels, routine parameters and nested expression evidence share held metadata");
        var called = Local("CALL Sales.SaveAmount(2, result)", families: ["objectPeek", "argument"]);
        check(called.Items.Count(i => i.Kind == "scope") == 1 &&
            called.Items.Single(i => i.Kind == "source").Object?.Kind == "routine" &&
            called.Items.Count(i => i.Argument is not null) == 2, "CALL inspection and parameter hints share one statement");
        var relation = Local("SELECT c.Id FROM Sales.KeyOrders o JOIN Sales.Customers c " +
            "ON c.Id = o.CustomerId AND o.Tenant=c.Tenant", families: ["relationship", "objectColumns", "outputType"]);
        check(relation.Items.Count(i => i.Object?.Columns == 2) == 2 &&
            relation.Items.Single(i => i.Kind == "relationship").Key?.Enforcement == "unenforced" &&
            relation.Items.Single(i => i.Kind == "output").Type?.Value?.Base == "INT64",
            "inspecting both table schemas preserves the independent relationship and indexed output");
        IndexedInference(check, (sql, families) => Local(sql, families: families));
        Relationships(check, (sql, families) => Local(sql, families: families));
        bool Known(string sql) => Local(sql) is { IsIncomplete: false, Items: [_, { Type.Value.Base: "INT64", Type.Evidence: "index" }] };
        bool Unknown(string sql) => Local(sql) is { IsIncomplete: true } result && result.Items.All(i => i.Type is null && i.Nullable is null);
        foreach (var path in new[] { "Orders", "Sales.Orders", "`varia-emulator.Sales.Orders`", "`varia-emulator`.Sales.Orders",
            "varia-emulator.Sales.Orders" })
            check(Known($"SELECT S.iD FROM {path} AS s"), "exact GoogleSQL table and case-insensitive alias/column for " + path);
        check(Local("SELECT * FROM Orders", families: ["starCount", "starPreview", "starAction"]) is
            { Projections: null, Items: [_, { Kind: "star", Source: null, Sources: null }] },
            "even a hot detailed GoogleSQL object cannot certify a complete persistent field list");
        check(Local("SELECT Id, Label, price FROM Orders", families: Both) is
            { IsIncomplete: true, Items: [_, { Type.Value.Base: "INT64", Nullable: null },
                { Type.Value.Base: "STRING", Type.Value.Capacity: null, Nullable: null },
                { Type.Value.Base: "NUMERIC", Type.Value.Precision: null, Nullable: null }] },
            "indexed expressions drop target parameters, and flattened nullability does not prove mode");
        foreach (var shadow in new[] { "WITH Orders AS (SELECT 'a' AS Id) SELECT Id FROM Orders",
            "CREATE TEMP TABLE Orders AS SELECT 'a' AS Id; SELECT Id FROM Orders" })
        {
            var result = Local(shadow, families: ["lineage", "outputType"]);
            check(result.Items.Last(i => i.Kind == "output") is
                { Type: { Value.Base: "STRING", Evidence: "inferred" }, Origin: ["Orders", "Id"] } &&
                result.Items.All(i => i.Type?.Evidence != "index"), "a local definition cannot inherit a permanent table's type");
        }
        check(Local("SELECT Id FROM Orders", null).Items.All(i => i.Type is null) &&
            Local("SELECT Id FROM Sales.Orders", null) is { IsIncomplete: false },
            "one-part paths need a dataset while two-part paths only need the billing project");
        check(Known("DECLARE id STRING; SELECT id FROM Sales.Orders") &&
            Unknown("DECLARE id STRING; SELECT id FROM Sales.Listed"), "a missing column does not prove a variable binding");
        check(Unknown("SELECT Id FROM Orders; SET @@dataset_project_id = 'other-project';") &&
            Unknown("CREATE TEMP TABLE Orders (Id UNKNOWN_TYPE); SELECT Id FROM Orders"),
            "job-wide project changes and unresolved temporary columns suppress permanent bindings");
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
