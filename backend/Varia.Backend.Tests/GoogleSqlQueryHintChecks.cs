using System.Text.Json;
using TableField = Google.Apis.Bigquery.v2.Data.TableFieldSchema;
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
        ScopedMappings(check);
        Scopes(check);
        Stars(check);
        InlineJoins(check);
        NestedShapes(check);
        OpaqueTables(check);
        PersistentStars(check, connection);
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
            Bind("SELECT 1", ["outputType", "lineage", "ctePreview"]) is { IsIncomplete: false, Items: [_, { Type.Value.Base: "INT64" }] } &&
            Bind("SELECT 1", ["outputType", "lineage", "duration"]) is { Reasons: ["unsupported"], Items: [_, { Type.Value.Base: "INT64" }] },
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
        const string settings = "SET @@dataset_project_id='other-project';\r\nSET @@dataset_id='other';\r\nSET @@time_zone='UTC';\r\n";
        var afterSet = Bind(settings + "SELECT 1 AS x", ["outputType", "run"]);
        check(afterSet is { IsIncomplete: false, Executions: null, Items: [var scope, { Type.Value.Base: "INT64" }] } &&
            scope.Span.Start == settings.Length, "GoogleSQL SET preserves the exact following SELECT without isolating it for Run");
        check(Bind("DECLARE x INT64; SET x = (SELECT Id FROM Orders); SELECT x, 1", ["outputType", "lineage"]).Items is
            [_, { Type.Value.Base: "INT64", SourceFree: null }, { Type.Value.Base: "INT64", SourceFree: true }],
            "a reassigned script variable keeps its declared type without stale source-free lineage");
        const string escaped = "SET `\\x78` = (SELECT MAX(Id) FROM Orders); ";
        var assigned = Bind("DECLARE x INT64 DEFAULT 1; " + escaped + "SELECT x; SET x = 2; SELECT x; " +
            escaped + "SELECT x, 3", ["outputType", "lineage"]);
        check(assigned.IsIncomplete && assigned.Items.Where(i => i.Kind == "output").ToArray() is
            [{ Type.Value.Base: "INT64", SourceFree: null }, { SourceFree: true }, { SourceFree: null }, { SourceFree: true }],
            "escaped SET targets invalidate lineage again after a direct literal assignment without hiding other outputs");
        check(Bind("DECLARE a DEFAULT [STRUCT(1 AS x)]; SET a = [STRUCT(CAST(NULL AS INT64) AS x)]; " +
            "SELECT s.x FROM UNNEST(a) s").Items.Single(i => i.Kind == "output") is { Type.Value.Base: "INT64", Nullable: null },
            "SET cannot retain the initializer's nested nullability after replacing an array");
        check(Bind("DECLARE a DEFAULT [STRUCT(1 AS x)]; DECLARE b INT64; " +
            "SET (`\\x61`, b) = ([STRUCT(CAST(NULL AS INT64) AS x)], 2); SELECT s.x FROM UNNEST(a) s")
            .Items.Single(i => i.Kind == "output") is { Type.Value.Base: "INT64", Nullable: null },
            "an escaped tuple target also retires nested nullability without losing the declared field type");
        foreach (var query in new[] { "SELECT 1 UNION ALL BY NAME SELECT 2", "WITH RECURSIVE c AS (SELECT 1) SELECT 1 FROM c",
            "IF TRUE THEN SET @@dataset_id='other'; END IF; SELECT 1", "SELECT AS STRUCT 1 AS x",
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
            const string quoted = "WITH `x+y` AS (SELECT 1 AS v) SELECT * FROM `x+y`";
            var isolated = Bind(quoted, [family]);
            check(isolated is { Projections: null, Reasons: ["unknownWidth"] } &&
                isolated.Items.SingleOrDefault(i => i.Kind == "star")?.Source is { } read &&
                isolated.Items[read] is { Local: true, Name.Value: "x+y", Path: null, DefinitionId: { } owner } cte &&
                isolated.Items[owner].Declaration == "x+y" && quoted[cte.Span.Start..cte.Span.End] == "`x+y`",
                family + " resolves an exact quoted CTE before checking physical table names");
            var aliased = Bind("WITH `x+y` AS (SELECT 1 AS v) SELECT q.*, q.v AS copy FROM `x+y` q",
                [family, "outputType", "trace", "lineage"]);
            check(aliased.Projections is null && aliased.Items.SingleOrDefault(i => i.Kind == "star")?.Source is { } input &&
                aliased.Items[input] is { Local: true, Name.Value: "q", DefinitionId: { } quotedScope } &&
                aliased.Items[quotedScope].Declaration == "x+y" &&
                aliased.Items.Any(i => i is { Name.Value: "copy", Origin: ["x+y", "v"], Type.Value.Base: "INT64" } &&
                    i.Relation == input), family + " shares a quoted CTE read with explicit types and lineage");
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
        const string projection = "SELECT l.x AS x, r.y AS y FROM a l JOIN b r USING (id)";
        foreach (var text in new[] { $"WITH c AS ({projection}) SELECT * FROM c", $"SELECT * FROM ({projection}) c" })
        foreach (var family in new[] { "outputType", "nullability", "ordinal" })
        {
            var combined = Bind(text, ["starAction", family]);
            check(combined.Items.Single(i => i.Kind == "star").Source is { } local &&
                combined.Items[local] is { Local: true, Name.Value: "c", DefinitionId: not null } && combined.Projections is null &&
                combined.Items.Where(i => i.Kind == "output").Select(i => i.Name?.Value).SequenceEqual(["x", "y"]),
                "adding " + family + " preserves the independently proven local wildcard over a joined projection");
        }
        var mapping = Bind($"WITH c AS ({projection}) SELECT q.* FROM c q UNION ALL SELECT 1, 2", ["setMapping"]);
        check(mapping.Items.Single(i => i.Kind == "star").Source is { } linked &&
            mapping.Items[linked] is { Local: true, Name.Value: "q", DefinitionId: { } declared } &&
            mapping.Items[declared].Declaration == "c" && mapping.Items.Count(i => i.WildcardMatch == "position") == 2 &&
            mapping.Projections is null && mapping.Edges.Count == 0,
            "set mapping alone keeps the exact aliased source and both arms over a joined CTE");

        const string tables = " FROM (SELECT 1 AS id, 2 AS lhs) l JOIN (SELECT 1 AS id, 3 AS rhs) r ";
        const string rewrite = "SELECT * REPLACE (7 AS id)" + tables;
        foreach (var family in new[] { "starCount", "starAction", "starPreview" })
        {
            var coalesced = Bind(rewrite + "USING (id)", [family]);
            check(coalesced.Items.Single(i => i.Kind == "star") is { Sources: [var l, var r], Replacements: null } &&
                coalesced.Items[l] is { Local: true, Name.Value: "l" } && coalesced.Items[r] is { Local: true, Name.Value: "r" },
                family + " permits REPLACE on the one coalesced USING key");
            check(Bind(rewrite + "ON l.id = r.id", [family]).Items.Single(i => i.Kind == "star") is
                { Source: null, Sources: null, Replacements: null },
                family + " does not bind REPLACE to two independent output columns");
        }
        foreach (var family in new[] { "trace", "lineage" })
        {
            const string renamed = "SELECT * REPLACE (r.rhs AS id)" + tables + "USING (id)";
            var traced = Bind(renamed, [family]);
            check(traced.Items.Single(i => i.Kind == "star") is { Sources: [_, var second], Replacements: [var operand] } &&
                traced.Items[operand] is { Name.Value: "id", Origin: ["r", "rhs"], Relation: var relation, Type: null } &&
                relation == second && renamed[traced.Items[operand].Span.Start..traced.Items[operand].Span.End] == "r.rhs" &&
                traced.Edges.Any(edge => edge.From == second && edge.To == operand),
                family + " traces the replacement expression on a coalesced USING key");
            var literal = Bind(rewrite + "USING (id)", [family]);
            check(literal.Items.Single(i => i.Kind == "star").Replacements is [var constant] &&
                literal.Items[constant] is { SourceFree: true, Origin: null, Type: null } && literal.Edges.Count == 0,
                family + " preserves a source-free replacement for a coalesced key");
            foreach (var invalid in new[] { rewrite + "ON l.id = r.id",
                "SELECT l.* REPLACE (7 AS rhs)" + tables + "USING (id)",
                "SELECT * REPLACE (7 AS id) FROM (SELECT 1 AS id) JOIN (SELECT 2 AS id) r USING (id)" })
                check(Bind(invalid, [family]).Items.Single(i => i.Kind == "star") is
                    { Source: null, Sources: null, Replacements: null },
                    family + " rejects ambiguous, wrong-side or anonymously joined replacement targets");
        }
        foreach (var expression in new[] { "COUNT(*)", "2 * 3" })
            check(Bind($"SELECT * REPLACE ({expression} AS a) FROM (SELECT {expression} AS a) d", ["starAction"])
                is { Items: [_, { DeclarationKind: "derived" }, { Name.Value: "a" }, { Source: 4 }, { Local: true, DefinitionId: 1 }] },
                "valid GoogleSQL star operand in a local shape and REPLACE: " + expression);
        foreach (var inner in new[] { "SELECT x AS v FROM UNNEST(@items) AS x", "SELECT COUNT(*) AS v FROM ds.T HAVING TRUE" })
        foreach (var text in new[]
        {
            $"SELECT 3 AS known, d.*, d.v AS copied FROM ({inner}) d ORDER BY 1",
            $"WITH d AS ({inner}) SELECT 3 AS known, d.*, d.v AS copied FROM d ORDER BY 1"
        })
        foreach (var request in new[]
        {
            new[] { "starAction" }, new[] { "starAction", "lineage" }, new[] { "starAction", "outputType" },
            new[] { "starAction", "trace", "lineage", "outputType", "ordinal" }
        })
        {
            var result = Bind(text, request);
            var site = result.Items.Single(i => i.Kind == "star");
            var known = result.Items.Single(i => i.Name?.Value == "known");
            check(result.Items.Count(i => i.ReturnsRows == true) == 1 && result.Projections is null &&
                site.Source is { } id && result.Items[id] is { Local: true, Name.Value: "d" } &&
                text[site.Span.Start..site.Span.End] == "d.*" && result.Edges.Count == 0 &&
                result.Items.All(i => i.Origin is null && i.Usage is null && i.DefinitionId is null) &&
                result.Items.Single(i => i.Name?.Value == "copied") is { Type: null, Ordinal: null } &&
                (known.Type?.Value?.Base == "INT64") == request.Contains("outputType") &&
                (!request.Contains("ordinal") || result.Items.Single(i => i.Kind == "ordinal").Output == known.Id),
                "a named wildcard shape is independent of unsupported inner scopes and preserves other slots: " + text);
        }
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
            "SELECT * REPLACE (7 AS x) FROM (SELECT 1 AS id, 2 AS x) a JOIN (SELECT 3 AS id, 4 AS x) b USING (id)",
            "SELECT l.* REPLACE (7 AS rhs)" + tables + "USING (id)",
            "SELECT * FROM (SELECT 1 AS id) JOIN (SELECT 2 AS id) r USING (id)",
            "SELECT * EXCEPT (missing) FROM (SELECT 1 AS id) s", "SELECT * REPLACE (2 AS missing) FROM (SELECT 1 AS id) s",
            "SELECT * FROM (SELECT 1 + * AS bogus) d", "SELECT * REPLACE (1 + * AS a) FROM (SELECT 1 AS a) d",
            "SELECT *, 1 + * AS bogus FROM (SELECT 1 AS a) d",
            "WITH src AS (SELECT 1 AS x) SELECT * FROM SRC",
            "WITH `x+y` AS (SELECT 1 AS v) SELECT * FROM `X+y`",
            "WITH `x\\x2by` AS (SELECT 1 AS v) SELECT * FROM `x\\x2by`",
            "WITH src AS (SELECT 1 AS x) SELECT * FROM src a CROSS JOIN src A",
            "SELECT * FROM " + string.Join(',', Enumerable.Range(0, QueryHintBuilder.MaxStarSources + 1)
                .Select(n => "(SELECT 1 AS id) x" + n))
        })
            check(Bind(text, ["starCount", "starPreview", "starAction"]) is { Projections: null } result &&
                result.Items.All(i => i.Source is null && i.Sources is null),
                "no local GoogleSQL projection proof for an unsupported wildcard: " + text);
        check(Bind("SET @@dataset_id = 'other'; SELECT * FROM (SELECT 1 AS x) s", ["starCount"])
            .Items.Any(i => i is { Kind: "star", Source: not null }), "local wildcards remain visible after a dataset change");
    }

    private static void InlineJoins(Action<bool, string> check)
    {
        const string join = " FROM (SELECT 1 AS id) l LEFT JOIN ";
        foreach (var right in new[]
        {
            "(SELECT 1 AS id, 'a' AS note)",
            "UNNEST([STRUCT(1 AS id, 'a' AS note), STRUCT(2 AS id, 'b' AS note)])"
        })
        {
            var result = Bind("SELECT l.id, r.note" + join + right + " r ON r.id = l.id");
            check(result.Items.Where(i => i.Kind == "output" && i.Scope == 0).ToArray() is
                [{ Type.Value.Base: "INT64", Nullable.Value: false }, { Type.Value.Base: "STRING", Nullable.Value: true, NullExtended: true }],
                "an inline LEFT JOIN extends only the right-hand column with nulls: " + right);
        }

        foreach (var inner in new[]
        {
            "SELECT COUNT(*) AS n FROM ds.T HAVING COUNT(*) > 0",
            "SELECT id AS n FROM ds.T QUALIFY ROW_NUMBER() OVER (ORDER BY id) = 1"
        })
        {
            var sql = "SELECT 7 AS independent, l.id, r.n" + join + "(" + inner + ") r ON TRUE ORDER BY 1";
            var result = Bind(sql, ["outputType", "nullability", "ordinal"]);
            check(result.IsIncomplete && result.Items.Where(i => i.Kind == "output" && i.Scope == 0).ToArray() is
                [{ Type.Value.Base: "INT64", Nullable.Value: false } first, { Type.Value.Base: "INT64" }, { Type: null, Nullable: null }] &&
                result.Items.Any(i => i.Kind == "ordinal" && i.Output == first.Id) &&
                result.Items.All(i => i.Declaration != "r") && result.Edges.Count == 0,
                "an opaque named join input preserves independent outer hints without claiming its column type: " + inner);
        }
    }

    private static void NestedShapes(Action<bool, string> check)
    {
        foreach (var inner in new[]
        {
            "SELECT e AS x FROM UNNEST([1]) AS e",
            "SELECT e AS x FROM (SELECT [1] AS xs) d CROSS JOIN UNNEST(d.xs) AS e",
            "SELECT e AS x FROM (SELECT [1] AS xs) d CROSS JOIN d.xs AS e",
            "SELECT e AS x FROM (SELECT [1] AS xs) d, D.xs AS e"
        })
        {
            var isolated = Bind($"SELECT s.* FROM ({inner}) s", ["starAction"]);
            check(isolated.Items.Single(i => i.Kind == "star").Source is { } read &&
                isolated.Items[read] is { Local: true, Name.Value: "s", DefinitionId: { } derived, Usage: "read" } &&
                isolated.Items[derived].DeclarationKind == "derived" && isolated.Edges.Count == 0 &&
                isolated.Items.All(i => i.Type is null && i.Origin is null),
                "a proven element preserves the nested definition even for starAction alone: " + inner);
            var mixed = Bind($"WITH s AS ({inner}) SELECT s.*, s.x AS copied FROM s",
                ["starAction", "outputType", "nullability", "trace", "lineage"]);
            var element = mixed.Items.Single(i => i.Name?.Value == "x" && i.Kind == "output");
            var copy = mixed.Items.Single(i => i.Name?.Value == "copied");
            check(mixed.Projections is null && mixed.Items.Single(i => i.Kind == "star").Source is { } cte &&
                mixed.Items[cte] is { Local: true, DefinitionId: { } declaration } && element.Scope == declaration &&
                element is { Origin: null, Relation: null, Type.Value.Base: "INT64", Nullable.Value: false } &&
                copy is { Ordinal: null, Origin: ["s", "x"], Type.Value.Base: "INT64", Nullable.Value: false } &&
                copy.Relation == cte && mixed.Edges.Any(e => e.From == element.Id && e.To == copy.Id) &&
                mixed.Edges.All(e => e.To != element.Id),
                "an enumerated CTE preserves the proven element type and traces only as far as its output: " + inner);
        }
        foreach (var inner in new[]
        {
            "SELECT v AS x FROM (SELECT AS VALUE 1) AS v",
            "SELECT v AS x FROM (WITH c AS (SELECT 1 AS a) SELECT AS VALUE a FROM c) AS v",
            "SELECT v.n AS x FROM (SELECT AS STRUCT 1 AS n) AS v",
            "SELECT e AS x FROM (SELECT @items AS xs) d CROSS JOIN d.xs AS e",
            "SELECT e AS x FROM (SELECT @items AS xs) d, D.xs AS e"
        })
        foreach (var family in new[] { "starCount", "starPreview", "starAction" })
        {
            var isolated = Bind($"SELECT * FROM ({inner}) s", [family]);
            var mixed = Bind($"WITH s AS ({inner}) SELECT s.*, s.x AS copied FROM s",
                [family, "outputType", "trace", "lineage"]);
            foreach (var result in new[] { isolated, mixed })
                check(result.IsIncomplete && result.Projections is null && result.Edges.Count == 0 &&
                    result.Items.Single(i => i.Kind == "star").Source is { } read &&
                    result.Items.Single(i => i.Kind == "source") is { Id: var id, Local: true, Name.Value: "s", Path: null } &&
                    id == read && result.Items.All(i => i.Origin is null && i.Type is null && i.Usage is null &&
                        i.DefinitionId is null && i.DeclarationKind is null && i.Relation is null),
                    family + " uses only the explicitly named local shape over " + inner);
            check(mixed.Items.Single(i => i.Kind == "output") is { Name.Value: "copied", Ordinal: null, SourceFree: null },
                "a local name alone cannot prove the origin or type of its value");
        }
        foreach (var sql in new[]
        {
            "SELECT * FROM (SELECT AS VALUE 1) v",
            "SELECT * FROM (WITH c AS (SELECT 1 AS a) SELECT AS VALUE a FROM c) v",
            "SELECT e.* FROM UNNEST([STRUCT(1 AS x)]) e",
            "SELECT e.* FROM UNNEST(@items) e",
            "SELECT * FROM (SELECT [1] AS xs) d CROSS JOIN d.xs AS e",
            "SELECT * FROM (SELECT * FROM (SELECT AS VALUE 1) v) s",
            "SELECT * FROM (SELECT e AS x FROM (SELECT [1] AS xs) d CROSS JOIN d.xs AS e CROSS JOIN ds.T E) s"
        })
            check(Bind(sql, ["starAction", "outputType", "trace"]) is { Projections: null } denied &&
                denied.Items.All(i => i.Source is null && i.Sources is null),
                "no wildcard proof for a value table, a correlated path or duplicate input aliases: " + sql);

        var nested = Bind("WITH c AS (SELECT CAST(1 AS INT64) AS x) SELECT s.*, s.x AS copied FROM (SELECT c.x FROM c) s",
            ["starPreview", "trace", "outputType"]);
        var via = nested.Items.Single(i => i.Origin is ["c", "x"]);
        var copied = nested.Items.Single(i => i.Name?.Value == "copied");
        check(copied is { Type.Value.Base: "INT64", Origin: ["s", "x"] } &&
            nested.Edges.Any(e => e.Kind == "contributes" && e.From == via.Id && e.To == copied.Id) &&
            nested.Items.Single(i => i.Kind == "star").Source is { } source && nested.Items[source].DefinitionId == via.Scope,
            "an ordinary nested SELECT retains its cast, CTE lineage and declaration with wildcard hints enabled");
    }

    private static void OpaqueTables(Action<bool, string> check)
    {
        const string table = "`my-proj.ds.events_*`";
        const string inner = "SELECT 1 AS v FROM " + table;
        foreach (var opaque in new[] { table, "_SESSION.scratch" })
        {
            var computed = Bind("DECLARE n INT64 DEFAULT 5; SELECT (n), n + 1.5, CAST(3 AS STRING) AS v FROM " + opaque +
                " WHERE n < NUMERIC '2'", ["outputType", "nullability", "implicitConversion", "trace"]);
            check(computed.IsIncomplete && computed.Edges.Count == 0 && computed.Items is [_, { Type: null, Nullable: null },
                    { Type: null, Nullable: null }, { Type.Value.Base: "STRING", Nullable.Value: false }] &&
                computed.Items.All(i => i.Origin is null && i.SourceFree is null && i.Relation is null),
                "recursive inference over " + opaque + " cannot fall back to a variable or invent a predicate conversion");
        }
        foreach (var extra in new string[][] { [], ["trace"], ["lineage"], ["trace", "lineage"] })
        {
            string[] families = ["starAction", "outputType", "ordinal", .. extra];
            var flat = Bind($"SELECT 3 AS known, * FROM {table} ORDER BY 1", families);
            check(flat is { Projections: null, Edges.Count: 0, Items: [_, { Name.Value: "known", Type.Value.Base: "INT64", Ordinal: 1 },
                { Kind: "star", Source: null, Sources: null }, { Kind: "ordinal", Output: 1 }] },
                "an opaque wildcard table keeps the literal and ordinal without publishing a source");
            foreach (var text in new[]
            {
                $"SELECT 3 AS known, d.* FROM ({inner}) d ORDER BY 1",
                $"WITH d AS ({inner}) SELECT 3 AS known, d.* FROM d ORDER BY 1"
            })
            {
                var local = Bind(text, families);
                var known = local.Items.Single(i => i.Name?.Value == "known");
                check(local.Projections is null && local.Edges.Count == 0 &&
                    local.Items.Single(i => i.Kind == "star").Source is { } read &&
                    local.Items.Single(i => i.Kind == "source") is { Id: var id, Local: true, Name.Value: "d", Path: null,
                        DefinitionId: { } scope } && read == id &&
                    local.Items.Single(i => i.Scope == scope && i.Kind == "output") is
                        { Name.Value: "v", Type.Value.Base: "INT64", Origin: null, Relation: null } &&
                    known.Type?.Value?.Base == "INT64" && local.Items.Single(i => i.Kind == "ordinal").Output == known.Id,
                    "an explicit local projection remains available over an opaque wildcard table: " + text);
            }
            var route = Bind("DECLARE n INT64 DEFAULT 5; INSERT dst(a,b) SELECT d.* FROM (SELECT 1 AS x, 2 AS y) d " +
                $"UNION ALL SELECT n, s.* FROM {table} s", ["insertTarget", "setMapping", .. families]);
            var arm = route.Items.Single(i => i.SetOperator == "union");
            check(route.Items.Where(i => i.Scope == arm.Id).ToArray() is
                    [{ Name.Value: "n", Type: null, SourceFree: null, Origin: null }, { Kind: "star", Source: null, Sources: null }] &&
                route.Items.All(i => i.WildcardMatch is null) && route.Edges.Count == 0 && route.Projections is null,
                "an opaque source cannot turn a column into a script variable or certify a route across a wildcard");
        }
        foreach (var sql in new[]
        {
            $"WITH {table} AS (SELECT 1 AS v) SELECT 3 AS known, * FROM {table} ORDER BY 1",
            "SELECT 3 AS known, * FROM `my-proj.ds.events_\\x2a` ORDER BY 1",
            $"SELECT 3 AS known, * FROM ds.A a JOIN {table} b ON TRUE ORDER BY 1"
        })
            check(Bind(sql, ["starAction", "outputType", "ordinal", "trace"]) is { IsIncomplete: true, Projections: null } result &&
                result.Items.All(i => i.Name?.Value != "known" && i.Kind != "ordinal" && i.Source is null && i.Sources is null),
                "a dotted shadow, escaped name or partial join cannot take the opaque table fallback: " + sql);
    }

    private static void WildcardMappings(Action<bool, string> check)
    {
        const string unrelated = "SELECT 1 UNION ALL SELECT 2; INSERT T (x) SELECT 3; " +
            "WITH c AS (SELECT 4 AS n) SELECT COUNT(*), 7 * 2 FROM c; ";
        const string eligible = "INSERT T (x) SELECT * FROM (SELECT 4 AS x) d";
        foreach (var family in new[] { "starCount", "starPreview", "starAction" })
        {
            var result = Bind(unrelated + eligible, [family]);
            check(result.Reasons.SequenceEqual(["unknownWidth"]) && result.Edges.Count == 0 &&
                result.Items.All(i => i.Span.Start >= unrelated.Length) &&
                result.Items.Single(i => i.Kind == "star").Source is { } source && result.Items[source].Local == true,
                family + " skips star-free statements and still resolves the INSERT input");
        }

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
        var array = Bind("INSERT T (x) WITH d AS (SELECT n AS v FROM UNNEST([1]) n) " +
            "SELECT q.* REPLACE (q.v AS v) FROM d q", ["trace", "insertTarget"]);
        check(array.Items.Single(i => i.Kind == "star") is { Source: { } input, Replacements: [var value] } route &&
            array.Items[route.Scope!.Value].WildcardMatch == "position" &&
            array.Items[input] is { Local: true, Name.Value: "q", DefinitionId: { } definition, Usage: "read" } &&
            array.Items[value] is { Name.Value: "v", Origin: ["d", "v"], Qualifier: "q" } &&
            array.Items[value].Relation == input && array.Edges.Any(e => e.To == value && array.Items[e.From].Scope == definition),
            "a proven array keeps the local replacement linked to its explicit CTE output");
        var unsupported = Bind("INSERT T (x) WITH d AS (SELECT n AS v FROM UNNEST(@items) n) " +
            "SELECT q.* REPLACE (q.v AS v) FROM d q", ["trace", "insertTarget"]);
        check(unsupported.Items.Single(i => i.Kind == "star") is { Source: { } local, Replacements: [var replacement] } star &&
            unsupported.Items[star.Scope!.Value].WildcardMatch == "position" &&
            unsupported.Items[local] is { Local: true, Name.Value: "q", DefinitionId: null, Usage: null } &&
            unsupported.Items[replacement] is { Name.Value: "v", Origin: null, Relation: null, SourceFree: null } &&
            unsupported.Edges.Count == 0 && unsupported.Projections is null,
            "a shape-only INSERT can stitch positions without claiming a source for its replacement");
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
        var unnamed = Bind("SELECT * FROM (SELECT 1 AS x)", ["lineage"]);
        check(unnamed.Items is [_, { Parent: 0, Declaration: null } derived, { Name.Value: "x" }, { Source: 4 },
            { Name: null, Local: true, DefinitionId: null, Usage: "read" } source] && derived.Span == source.Span,
            "an anonymous wildcard keeps the exact declaring span without inventing a name or a declaration ID");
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
        check(!typesOnly.IsIncomplete && typesOnly.Edges is [{ Kind: "branch", From: 4, To: 2 }] &&
            typesOnly.Items[2].SetType?.Value?.Base == "INT64" && typesOnly.Items.Count(i => i.Kind == "output") == 5 &&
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
            var parsed = GoogleSqlParser.Parse(text);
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

    private static void ScopedMappings(Action<bool, string> check)
    {
        const string insert = "INSERT T(v) WITH c AS (SELECT 7 AS n) SELECT n FROM c " +
            "UNION ALL STRICT CORRESPONDING (SELECT 2 AS n ORDER BY 1 LIMIT 1)";
        var types = Bind(insert, ["outputType"]);
        var ordinals = Bind(insert, ["ordinal"]);
        var nulls = Bind(insert, ["nullability"]);
        check(!types.IsIncomplete && !ordinals.IsIncomplete &&
            types.Items.Where(i => i.Kind == "output").Select(i => i.Type?.Value?.Base).SequenceEqual(["INT64", "INT64", "INT64"]) &&
            ordinals.Items.Single(i => i.Kind == "ordinal") is { Clause: "orderBy", Scope: { } scope, Output: { } id } &&
            ordinals.Items[scope].SetOperator == "union" && ordinals.Items[id].Scope == scope &&
            nulls.Items.Where(i => i.Kind == "output").Select(i => i.Nullable?.Value).SequenceEqual([false, false, false]) &&
            types.Edges is [{ Kind: "branchByName", To: var setResult }] &&
            types.Items[setResult] is { Name.Value: "n", SetType.Value.Base: "INT64" } &&
            ordinals.Edges.Count == 0 && nulls.Edges.Count == 0 &&
            new[] { types, ordinals, nulls }.All(r => r.Items.All(i => i.Origin is null)),
            "a CTE feeding an INSERT and a grouped named arm keep local facts with all mappings disabled");
        var mapping = Bind(insert, ["insertTarget"]);
        check(!mapping.IsIncomplete && mapping.Edges is [{ Kind: "assigns", From: var first }, { Kind: "branchByName", To: var to }] &&
            first == to && mapping.Items[first].Name?.Value == "n" &&
            Bind("SELECT 1 AS n UNION ALL SELECT 2 AS n", ["insertTarget", "outputType"]) is
                { IsIncomplete: false, Edges: [{ Kind: "branch", From: 4, To: 2 }], Items.Count: 5 },
            "INSERT routes use their own first branch, never a CTE output or an unrelated set");
        foreach (var malformed in new[]
        {
            "WITH c AS (SELECT ABS(*) AS x) SELECT c.x FROM c",
            "INSERT T(v) SELECT d.x FROM (SELECT 1 + * AS x) d",
            "INSERT T(v) SELECT 1 AS x UNION ALL BY NAME SELECT 2 AS x LIMIT 1 LIMIT 2"
        })
        {
            var result = Bind(malformed + "; SELECT 42", ["insertTarget", "trace", "outputType"]);
            check(result.IsIncomplete && result.Edges.Count == 0 && result.Items.Where(i => i.Kind == "output").ToArray() is
                [{ Type.Value.Base: "INT64", SourceFree: true }],
                "invalid scoped operands and duplicate set tails cannot leave links or suppress later statements: " + malformed);
        }
        var nested = Bind("INSERT T(v) SELECT d.n FROM (SELECT 1 AS n) d UNION ALL SELECT s.n FROM ds.S s", ["trace"]);
        check(nested.Edges.Where(e => e.Kind == "assigns").ToArray() is [{ From: var firstArm, To: 1 }] &&
            nested.Items[firstArm].Origin is ["d", "n"] && nested.Edges.Any(e => e.Kind == "branch" &&
                e.To == firstArm && nested.Items[e.From].Origin is ["ds", "S", "n"]),
            "nested scopes cannot displace the first projected slot used as the assignment and set endpoint");
        var writes = Bind("CREATE TEMP TABLE t AS SELECT 1 AS v; INSERT t(v) SELECT 2; INSERT t(v) VALUES (3); SELECT v FROM t", ["lineage"]);
        check(!writes.IsIncomplete && writes.Items.Where(i => i.DefinitionId is not null).Select(i => i.Usage)
                .SequenceEqual(["write", "write", "read"]) && writes.Items.Count(i => i.SourceFree == true) == 3 &&
            writes.Edges is [{ Kind: "contributes", From: var source }] && writes.Items[source].Usage == "read",
            "lineage alone tracks SELECT and VALUES writes and retires the creating projection after a write");
        var mixed = Bind("SELECT d.* REPLACE (1 + * AS x), d.x FROM (SELECT 1 AS x) d", ["starAction", "lineage", "outputType"]);
        check(mixed.Items.Single(i => i.Kind == "star") is { Source: null, Sources: null } &&
            mixed.Items.Last(i => i.Kind == "output") is { Origin: ["d", "x"], Type.Value.Base: "INT64", Ordinal: null },
            "a malformed REPLACE cannot grant an edit or erase independent explicit fields following a star");
    }

    private static void Scopes(Action<bool, string> check)
    {
        const string sessionSql = "SELECT 7 AS k, n, s.id, n + 1 AS total FROM _SESSION.scratch AS s ORDER BY 1";
        foreach (var extra in new string[][] { [], ["lineage"], ["trace"], ["argument", "relationship", "partialKey"] })
        {
            var sessionProjection = Bind("DECLARE n INT64 DEFAULT 5; " + sessionSql, ["outputType", "ordinal", .. extra]);
            check(sessionProjection.Items.Where(i => i.Kind == "output").ToArray() is
                    [{ Type.Value.Base: "INT64" } known, { Type: null, SourceFree: null }, { Type: null }, { Type: null }] &&
                sessionProjection.Items.Single(i => i.Kind == "ordinal").Output == known.Id &&
                sessionProjection.Items.All(i => i.Kind != "source" && i.Origin is null && i.Relation is null) &&
                sessionProjection.Edges.Count == 0,
                "an unknown GoogleSQL session table keeps independent literals and ordinals without binding script variables");

            var sessionInsert = Bind("INSERT dst(v) SELECT 7 FROM _SESSION.scratch", ["insertTarget", .. extra]);
            var sessionSet = Bind("SELECT 7 FROM _SESSION.scratch UNION ALL SELECT 8", ["setMapping", .. extra]);
            check(sessionInsert.Edges is [{ Kind: "assigns" }] && sessionSet.Edges is [{ Kind: "branch" }] &&
                sessionInsert.Items.All(i => i.Type is null) &&
                sessionSet.Items.Where(i => i.Kind == "output").ToArray() is
                    [{ Type.Value.Base: "INT64", SetType.Value.Base: "INT64" }, { Type.Value.Base: "INT64" }] &&
                sessionInsert.Items.Concat(sessionSet.Items).All(i => i.Kind != "source" && i.Origin is null),
                "flat GoogleSQL INSERT and set arms keep positional routes independently of session metadata and tracing");
            var child = Bind("DECLARE n INT64 DEFAULT 5; INSERT dst(a,b,c) SELECT 7, n, s.* FROM _SESSION.scratch s",
                ["outputType", .. extra]);
            check(child.Items.Where(i => i.Kind is "output" or "star").ToArray() is
                    [{ Type.Value.Base: "INT64", Ordinal: 1 }, { Type: null, SourceFree: null }, { Kind: "star", Source: null, Sources: null }] &&
                child.Items.All(i => i.Kind != "source" && i.Origin is null && i.Relation is null) && child.Projections is null,
                "an INSERT session wildcard preserves the literal without promoting a possible column to a script variable");
            var sessionStar = Bind("INSERT dst(a,b) SELECT d.* FROM (SELECT 1 AS x, 2 AS y) d " +
                "UNION ALL SELECT 7, s.* FROM _SESSION.scratch s", ["outputType", "insertTarget", "setMapping", .. extra]);
            var arm = sessionStar.Items.Single(i => i.SetOperator == "union");
            check(sessionStar.IsIncomplete && sessionStar.Edges.All(e => e.Kind is not ("assigns" or "branch" or "branchByName")) &&
                sessionStar.Items.Where(i => i.Scope == arm.Id).ToArray() is
                    [{ Type.Value.Base: "INT64", Ordinal: 1 }, { Kind: "star", Source: null, Sources: null }] &&
                sessionStar.Items.All(i => i.WildcardMatch is null),
                "the explicit literal survives but an unresolved GoogleSQL session star cannot certify a set or INSERT width");
            var sessionCte = Bind("DECLARE n INT64 DEFAULT 5; WITH c AS (SELECT 7 AS k, n FROM _SESSION.scratch ORDER BY 1) " +
                "SELECT c.k FROM c", ["outputType", "nullability", "ordinal", .. extra]);
            check(sessionCte.Items.Where(i => i.Kind == "output").ToArray() is [{ Type.Value.Base: "INT64" } literal,
                { Type: null, Origin: null, Relation: null, SourceFree: null }, { Type.Value.Base: "INT64", Nullable.Value: false }] &&
                sessionCte.Items.Single(i => i.Kind == "ordinal").Output == literal.Id &&
                sessionCte.Items.All(i => i.Kind != "source" || i.DefinitionId is not null),
                "a nested GoogleSQL literal and ordinal survive an unknown input without linking a table or variable");
        }
        var droppedSession = Bind("CREATE TEMP TABLE scratch(n INT64); DROP TABLE scratch; " + sessionSql,
            ["outputType", "ordinal", "lineage"]);
        check(droppedSession.IsIncomplete && droppedSession.Items.All(i => i.Kind != "ordinal" && i.Name?.Value != "k"),
            "a GoogleSQL DROP tombstone cannot use the undeclared session fallback");

        foreach (var (prefix, source) in new[]
        {
            ("", "(SELECT 1 AS n)"), ("CREATE TEMP TABLE tmp AS SELECT 1 AS n; ", "tmp"),
            ("CREATE TEMP TABLE tmp AS SELECT 1 AS n; ", "_SESSION.tmp")
        })
        {
            var sql = prefix + $"SELECT d.n FROM ds.T AS t JOIN {source} AS d ON t.n=d.n ORDER BY 1";
            foreach (var extra in new string[][] { [], ["lineage"], ["trace"], ["setMapping"], ["argument"], ["relationship"], ["partialKey"] })
            {
                var result = Bind(sql, ["outputType", "ordinal", .. extra]);
                var follow = extra is ["trace" or "lineage"];
                check(result.Items.Where(i => i.Kind == "output").ToArray() is
                        [{ Type.Value.Base: "INT64" }, { Type.Value.Base: "INT64" } field] &&
                    result.Items.Single(i => i.Kind == "ordinal").Output == field.Id &&
                    (field.Origin is not null) == follow && (follow || result.Edges.Count == 0),
                    "joined GoogleSQL local fields and positions are independent of tracing and mapping: " + source);
            }
            var positions = Bind(sql, ["ordinal"]);
            check(positions.Items.Count(i => i.Kind == "ordinal") == 1 && positions.Items.All(i => i.Type is null),
                "a joined GoogleSQL local keeps its ordinal without requesting types: " + source);
        }
        const string plainJoin = "SELECT 1 AS x, b.n FROM ds.A a LEFT JOIN ds.B b ON a.n=b.n ORDER BY 1";
        foreach (var prefix in new[] { "", "CREATE TEMP TABLE spare (n INT64); " })
        foreach (var extra in new string[][] { [], ["trace"], ["lineage"], ["insertTarget"], ["setMapping"],
            ["argument"], ["relationship"], ["partialKey"] })
        {
            var ordinary = Bind(prefix + plainJoin, ["outputType", "nullability", "ordinal", .. extra]);
            check(ordinary.Items.Where(i => i.Kind == "output").TakeLast(2).ToArray() is
                [{ Type.Value.Base: "INT64", Nullable.Value: false } literal, { Type: null, Nullable: null }] &&
                ordinary.Items.Single(i => i.Kind == "ordinal").Output == literal.Id,
                "a GoogleSQL join keeps independent literal and ordinal hints without guessing a column type or nullability");
        }
        foreach (var mapping in new[] { "insertTarget", "setMapping" })
            check(Bind(plainJoin, [mapping]).Items.Count == 0, mapping + " alone does not publish an unrelated join");

        var types = Bind("WITH c AS (SELECT 1 AS x) SELECT x FROM c", ["outputType"]);
        check(!types.IsIncomplete && types.Items.Where(i => i.Kind == "output").ToArray() is
            [{ Type.Value.Base: "INT64" }, { Type.Value.Base: "INT64", Type.Evidence: "inferred" }] &&
            types.Items.All(i => i.Origin is null && i.Relation is null) && types.Edges.Count == 0,
            "GoogleSQL CTE direct types do not require tracing or mappings");
        const string joinedBody = "SELECT 1 AS x FROM dbo.A a JOIN dbo.B b ON a.id=b.id";
        foreach (var sql in new[] { $"WITH c AS ({joinedBody}) SELECT c.x FROM c", $"SELECT c.x FROM ({joinedBody}) c" })
        {
            var joinedTypes = Bind(sql, ["outputType"]);
            check(joinedTypes.Edges.Count == 0 && joinedTypes.Items.Where(i => i.Kind == "output").ToArray() is
                [{ Type.Value.Base: "INT64" }, { Type.Value.Base: "INT64" }],
                "a join inside a local GoogleSQL projection keeps the literal and inherited type without lineage");
        }
        var outerJoin = Bind("WITH c AS (SELECT 1 AS x) SELECT c.x FROM dbo.A a LEFT JOIN c ON a.id=c.x ORDER BY 1",
            ["outputType", "nullability", "ordinal"]);
        check(outerJoin.Edges.Count == 0 && outerJoin.Items.Where(i => i.Kind == "output").ToArray() is
            [{ Type.Value.Base: "INT64", Nullable.Value: false, NullExtended: null },
                { Type.Value.Base: "INT64", Nullable: { Value: true, Evidence: "inferred" }, NullExtended: true } joinedColumn] &&
            outerJoin.Items.Single(i => i.Kind == "ordinal").Output == joinedColumn.Id,
            "a LEFT JOIN extends the CTE read, leaving the defining literal non-null");

        foreach (var sql in new[] { "WITH c AS (SELECT 1 AS x) SELECT x, CAST(3 AS STRING), 4 FROM c ORDER BY 1",
            "SELECT x, CAST(3 AS STRING), 4 FROM (SELECT 1 AS x) c ORDER BY 1" })
        {
            var positions = Bind(sql, ["ordinal"]);
            var valuesOnly = Bind(sql, ["outputType"]);
            var states = Bind(sql, ["nullability"]);
            check(!positions.IsIncomplete && positions.Items.Single(i => i.Kind == "ordinal").Output is { } output &&
                positions.Items[output].Name?.Value == "x" && !valuesOnly.IsIncomplete &&
                valuesOnly.Items.Where(i => i.Kind == "output").Select(i => i.Type?.Value?.Base).SequenceEqual(["INT64", "INT64", "STRING", "INT64"]) &&
                states.Items.Where(i => i.Kind == "output").Select(i => i.Nullable?.Value).SequenceEqual([false, false, false, false]) &&
                states.Items.All(i => i.Type is null) && new[] { positions, valuesOnly, states }.All(r => r.Edges.Count == 0),
                "ordinal, type and nullability evidence over a local scope are independent of tracing: " + sql);
        }
        var hidden = Bind("DECLARE n STRING; WITH c AS (SELECT 1 AS x) SELECT (n) FROM c", ["outputType"]);
        check(hidden.Items.Last(i => i.Kind == "output").Type is null, "a local relation cannot fall back to a script variable");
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
        foreach (var partial in new[] { "a.x + b.x", "a.x + @unknown", "a.x + (SELECT b.x FROM t b)", "a.x + ds.lookup_value()" })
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
        foreach (var family in new[] { "lineage", "trace" })
        {
            var functions = Bind("SELECT DATE_TRUNC(o.created_at, MONTH), DATE_DIFF(o.to_date, o.from_date, WEEK(MONDAY)), " +
                "TIMESTAMP_TRUNC(o.posted_at, HOUR, o.zone_name), LAST_DAY(o.placed_at, YEAR), " +
                "NORMALIZE(o.code, NFC), NORMALIZE_AND_CASEFOLD(o.label, NFKC), o.month FROM ds.Orders o", [family]);
            check(!functions.IsIncomplete && functions.Items.Where(i => i.Origin is not null).Select(i => i.Origin![^1])
                    .Order().SequenceEqual(new[] { "created_at", "to_date", "from_date", "posted_at", "zone_name",
                        "placed_at", "code", "label", "month" }.Order()) &&
                functions.Items.Count(i => i.Kind == "expression") == 8,
                "date parts and normalization modes are syntax, while a time zone or an actual month column remains a value");
            var invalid = Bind("SELECT DATE_TRUNC(o.created_at, o.grain), o.id FROM ds.Orders o", [family]);
            check(invalid.IsIncomplete && invalid.Items.All(i => i.Kind != "expression") &&
                invalid.Items.Where(i => i.Origin is not null).ToArray() is [{ Origin: ["ds", "Orders", "id"] }],
                "an unrecognized syntax argument cannot leave an apparently complete source list");
        }

        const string mappingDdl = "CREATE TEMP TABLE d (x INT64); ";
        const string joinedInput = "SELECT a.id FROM A a JOIN B b ON a.id=b.id";
        foreach (var lineage in new[] { false, true })
        {
            var joinedWrite = Bind("INSERT INTO Contacts (id) " + joinedInput,
                lineage ? ["insertTarget", "lineage"] : ["insertTarget"]);
            var joinedSet = Bind(joinedInput + " UNION ALL SELECT 1",
                lineage ? ["setMapping", "lineage"] : ["setMapping"]);
            check(joinedWrite.Edges.Count(e => e.Kind == "assigns") == 1 &&
                joinedSet.Edges.Count(e => e.Kind == "branch") == 1 &&
                joinedWrite.Items.Any(item => item.Origin is not null) == lineage,
                "GoogleSQL joined inputs preserve target and set mappings independently of lineage");
        }
        foreach (var extra in new string[][] { [], ["setMapping"], ["argument"] })
        {
            var unprovedInsert = Bind("INSERT ds.Unknown SELECT 1; INSERT ds.D(dest) SELECT 2", ["insertTarget", .. extra]);
            check(unprovedInsert.IsIncomplete && unprovedInsert.Items.Count == 4 && unprovedInsert.Edges is [{ Kind: "assigns" }] &&
                unprovedInsert.Items.Any(i => i is { Kind: "target", Name.Value: "dest" }),
                "an unproved implicit target spends no mapping budget before a later explicit target");
        }
        var grouped = Bind("INSERT ds.Unknown SELECT 1 UNION ALL SELECT 2", ["insertTarget", "setMapping"]);
        check(grouped.Edges is [{ Kind: "branch" }], "an omitted destination preserves requested input set mappings");
        var destinationOnly = Bind(mappingDdl + "INSERT d(x) SELECT 1; DROP TABLE d;", ["insertTarget"]);
        var branchesOnly = Bind(mappingDdl + "DROP TABLE d; SELECT 1 UNION ALL SELECT 2;", ["setMapping"]);
        check(destinationOnly.Edges is [{ Kind: "assigns" }] && branchesOnly.Edges is [{ Kind: "branch" }] &&
            destinationOnly.Items.Concat(branchesOnly.Items).All(item => item.DeclarationKind is null && item.Origin is null),
            "GoogleSQL explicit targets and positional sets survive temporary DDL without unrelated hints");
        var implicitOnly = Bind(mappingDdl + "INSERT d SELECT 7 FROM _SESSION.scratch; INSERT d SELECT * FROM _SESSION.scratch",
            ["insertTarget", "argument"]);
        check(implicitOnly.Items.All(i => i.DeclarationKind is null && i.Kind != "source" && i.WildcardMatch is null) &&
            implicitOnly.Items.Count(i => i is { Kind: "target", Implicit: true, Name.Value: "x" }) == 2 &&
            implicitOnly.Edges is [{ Kind: "assigns", From: var from, To: var to }] &&
            implicitOnly.Items[from].Form == "literal" && implicitOnly.Items[to].Implicit == true,
            "private temporary column order proves an omitted destination without certifying an unknown session wildcard");
        check(Bind("DROP TABLE real_table; SELECT 1 UNION ALL SELECT 2;", ["setMapping"]).Edges.Count == 0 &&
            Bind("CREATE TABLE real_table (x INT64); INSERT real_table(x) SELECT 1;", ["insertTarget"]).Edges.Count == 0,
            "unsupported DDL still stops mapping-only requests");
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
        const string declared = "CREATE TEMP TABLE t(n INT64); INSERT t(n) VALUES(1); SELECT n FROM t";
        var readOffset = declared.LastIndexOf("SELECT", StringComparison.Ordinal);
        foreach (var focus in new QueryHintSpan?[] { null, new(readOffset, readOffset + 6) })
        {
            var declaredGraph = Bind(declared, ["trace", "lineage"], focus: focus);
            var column = declaredGraph.Items.Single(i => i is { Kind: "output", Form: null });
            var consumer = declaredGraph.Items.Single(i => i.Origin is not null);
            check(consumer.Origin is ["t", "n"] &&
                declaredGraph.Edges.Contains(new QueryHintEdge("contributes", column.Id, consumer.Id, "syntax")) &&
                declaredGraph.Items[consumer.Relation!.Value].DefinitionId == column.Scope,
                "a written temporary table retains the column declaration as a trace site, including after a skipped write");
        }
        var omitted = Bind("CREATE TEMP TABLE t AS SELECT s.id FROM ds.S s; INSERT t VALUES (9); SELECT id FROM t", ["lineage"]);
        check(omitted.Items.Where(i => i.DefinitionId is not null).Select(i => i.Usage).SequenceEqual(["write", "read"]) &&
            omitted.Edges.All(e => e.Kind == "contributes" && omitted.Items[e.From].Kind == "source"),
            "omitted target lists keep a write without fabricating an assignment or stale row origin");
        const string rejectedInput = "SELECT COUNT(*) FROM ds.src HAVING COUNT(*) > 0";
        const string declaredId = "CREATE TEMP TABLE t(id INT64); INSERT ";
        foreach (var family in new[] { "lineage", "trace" })
        {
            foreach (var prefix in new[] { declaredId + "t ", "CREATE TEMP TABLE t AS SELECT s.id FROM ds.S s; INSERT _SESSION.t " })
            {
                var unmapped = Bind(prefix + rejectedInput + "; SELECT id FROM t", [family]);
                var references = unmapped.Items.Where(i => i.DefinitionId is not null).ToArray();
                var read = unmapped.Items.Last(i => i.Kind == "output");
                check(unmapped.IsIncomplete && references is [{ Usage: "write" }, { Usage: "read" }] &&
                    references[0].DefinitionId == references[1].DefinitionId && read.Origin is ["t", "id"] &&
                    unmapped.Items.All(i => i.Kind != "target") && unmapped.Edges.All(e => e.Kind != "assigns" &&
                        (e.To != read.Id || unmapped.Items[e.From].Origin is null)),
                    $"GoogleSQL {family} retains an omitted-list write on a rejected projection without stale row origins");
            }
            var earlyTarget = Bind(declaredId + "t WITH c AS (" + rejectedInput + ") SELECT 1", [family]);
            check(earlyTarget.Items.Count(i => i.Usage == "write") == 1 && earlyTarget.Edges.All(e => e.Kind != "assigns"),
                $"GoogleSQL {family} records only one write when the input fails after target binding");
            foreach (var invalid in new[] { "t(id, id)", "ds.t" })
                check(Bind(declaredId + invalid + " " + rejectedInput, [family]).Items.All(i => i.Usage != "write"),
                    $"GoogleSQL {family} cannot recover a temporary write for {invalid}");
        }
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
        const string functionJoin = "WITH c AS (SELECT 1 AS x) SELECT c.x FROM c CROSS JOIN Sales.Items(1) AS f";
        foreach (var modes in new string[][] { ["cteReferences"], ["cteReferences", "objectPeek"] })
        {
            var joined = Bind(functionJoin, modes);
            var owner = joined.Items.SingleOrDefault(i => i.DeclarationKind == "cte");
            check(owner?.ReferencesComplete == true &&
                joined.Items.Count(i => i.Usage == "read" && i.DefinitionId == owner.Id) == 1,
                "a qualified table function leaves the CTE read intact with or without object inspection");
        }
        var opaqueFunction = Bind("SELECT 1, f.x FROM Sales.Items(1) AS f", ["outputType", "lineage"]);
        check(opaqueFunction.Items.Where(i => i.Kind == "output").ToArray() is
            [{ Type.Value.Base: "INT64" }, { Type: null, Origin: null, Relation: null }] &&
            opaqueFunction.Items.All(i => i.Object is null),
            "a table function supplies no column evidence but independent expressions retain their type");
        const string correlated = "WITH c AS (SELECT [1] AS vals) SELECT i FROM c d CROSS JOIN d.vals i";
        foreach (var modes in new string[][] { ["cteReferences"], ["cteReferences", "cteSchema"] })
        {
            var correlatedRead = Bind(correlated, modes);
            var owner = correlatedRead.Items.Single(i => i.DeclarationKind == "cte");
            check(owner.ReferencesComplete == true &&
                correlatedRead.Items.Count(i => i.Usage == "read" && i.DefinitionId == owner.Id) == 1 &&
                (correlatedRead.Items.Any(i => i.Type?.Value?.Base == "ARRAY<INT64>") == (modes.Length == 2)),
                "an implicit UNNEST uses a private array shape to verify references independently of schema labels");
            check(Bind(correlated.Replace("[1]", "@items"), modes).Items.All(i => i.ReferencesComplete != true),
                "an unverified implicit array cannot prove all CTE references");
        }
        const string union = "WITH c AS (SELECT 1 AS x) SELECT x FROM c UNION ALL SELECT 2";
        var schemaOnly = Bind(union, ["cteSchema"]);
        check(schemaOnly.Items.Any(i => i is { DeclarationKind: "cte", ColumnsComplete: true }) &&
            schemaOnly.Items.Any(i => i is { Name.Value: "x", Type.Value.Base: "INT64" }) &&
            schemaOnly.Items.All(i => i.SetType is null) && schemaOnly.Items.Count(i => i.Type is not null) == 1 &&
            Bind(union, ["cteSchema", "setMapping"]).Items.Any(i => i.SetType?.Value?.Base == "INT64"),
            "GoogleSQL schema inspection withholds unrelated projection and common set types");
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
            ["tempSchema", "tempReads", "tempWrites", "narrowing", "outputType"]);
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
        var reused = Bind("WITH a AS (SELECT e AS v FROM (WITH d AS (SELECT 1 AS n) SELECT n FROM d) src " +
            "CROSS JOIN UNNEST(@pending) e), b AS (SELECT 1 AS n), c AS (SELECT * FROM b) SELECT * FROM c",
            ["cteColumns", "narrowing"]);
        check(reused.Items.Where(i => i.DeclarationKind == "cte").ToArray() is
            [{ Declaration: "b", ColumnsComplete: true }, { Declaration: "c", ColumnsComplete: null }] &&
            reused.Items.All(i => i.Type is null),
            "an opaque array retires the nested declaration's column proof before reusing its scope ID");
        var unbound = Bind("WITH c AS (SELECT x AS v FROM UNNEST(@items) x) SELECT c.* REPLACE (c.v AS v) FROM c",
            ["cteSchema", "cteReferences", "starPreview", "narrowing"]);
        check(unbound.Items.Single(i => i.Kind == "star") is { Source: { } shape, Replacements: [var replacement] } &&
            unbound.Items[shape] is { Local: true, DefinitionId: null, Usage: null } &&
            unbound.Items[replacement] is { Type: null, Form: null, Relation: null } &&
            unbound.Items.All(i => i.ColumnsComplete is null && i.ReferencesComplete is null),
            "a named shape can support a wildcard without proving a CTE read or a replacement type");
        var detached = Bind("SELECT 7 FROM _SESSION.earlier", ["tempReads", "objectPeek", "outputType"]);
        check(detached.IsIncomplete && detached.Items is [_, { Type.Value.Base: "INT64" }],
            "an unverified session table cannot turn a placeholder into a verified source");
        const string localWrite = "CREATE TEMP TABLE src(id INT64); CREATE TEMP TABLE dst(id INT64); INSERT dst ";
        var readWrite = Bind(localWrite + "SELECT id FROM src", ["tempWrites", "tempReads"]);
        check(readWrite.Items.Where(i => i.DeclarationKind == "temp").ToArray() is
            [{ Id: var src, ReferencesComplete: true }, { Id: var dst, ReferencesComplete: true }] &&
            readWrite.Items.Single(i => i.Usage == "write").DefinitionId == dst &&
            readWrite.Items.Single(i => i.Usage == "read").DefinitionId == src &&
            readWrite.Items.All(i => i.Kind != "target") && readWrite.Edges.Count == 0,
            "an omitted target list preserves both the input read and the write without requesting mappings");
        var fallback = Bind(localWrite + "SELECT COUNT(*) FROM src HAVING COUNT(*) > 0", ["tempWrites", "tempReads"]);
        check(fallback.IsIncomplete && fallback.Items.Single(i => i.Usage == "write").DefinitionId ==
            fallback.Items.Single(i => i.Declaration == "dst").Id &&
            fallback.Items.All(i => i.ReferencesComplete is null && i.Kind != "target") && fallback.Edges.Count == 0,
            "an unsupported projection leaves the known write without claiming an exhaustive reference list");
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
            Entry("Orders", complete), Entry("orders", other), Entry("Twin", other),
            Entry("Catalog", IndexedShape()), Entry("Rates", Schema(
                new TableField { Name = "ratio", Type = "FLOAT", Mode = "NULLABLE" },
                new TableField { Name = "balance", Type = "BIGNUMERIC", Mode = "REQUIRED" },
                new TableField { Name = "flag", Type = "BOOLEAN", Mode = "REQUIRED" })),
            Entry("t\u00e9", other), Entry("Legacy", complete with { Metadata = null }),
            Entry("Unconfirmed", complete with { Unconfirmed = true }), Entry("PutBack", complete with { PutBack = true }),
            Entry("Prior", complete with { Carried = true, Stale = true }), Entry("Cut", complete with { ColumnsCut = true }),
            Entry("Bulk", complete with { Metadata = BigQueryMetadata.Bulk, Bulk = true }),
            Entry("ListedView", complete) with { Kind = "bqView", Folder = "bqViews" },
            Entry("Events20251002", complete) with { Shards = new("Events", 2, "20251001", "20251002") },
            Entry("MissingPaths", Schema(Field("x"), Field("with.dot"))), Entry("Duplicates", Schema(Field("x"), Field("X"))),
            Entry("MissingFields", Schema(Field("x"), new() { Name = "s", Type = "RECORD" })),
            Entry("Pseudo", Schema(Field("x"), Field("_PartitionTime"))),
            Entry("FullWidth", Schema([.. Enumerable.Range(0, QueryHintBuilder.MaxItems).Select(i => Field("c" + i))])),
            Entry("Wide", Schema([.. Enumerable.Range(0, QueryHintBuilder.MaxItems + 1).Select(i => Field("c" + i))]))
        ], children: true, definitions: true)!;
        index.Put(read);
        read.MarkStored(1);
        var alternate = new BigQueryReader(search.Limits, search.Pool, null).Read("report-project", Dataset,
            [Entry("Orders", other)], children: true, definitions: true)!;
        index.Put(alternate);
        var lookup = new BigQueryLookup(Project, [], [read, alternate], null, [], false, true, search.Budget,
            arraysBuilt: () => throw new Exception("star requests must not build lookup arrays"),
            onUsed: _ => throw new Exception("star requests must not touch recency"), ledger: search.Ledger);
        bool Current(DatabaseIndex held) => search.BigQueryHintsCurrent(connection.Id, held);
        BigQueryTabSession? session = null;
        QueryHintResult Stars(string sql, params string[] families) =>
            Bind(sql, families.Length == 0 ? ["starCount"] : families, lookup, connection.Id, _ => session, current: Current);

        var switchProject = Stars("SELECT * FROM Sales.Orders; SET @@dataset_project_id = 'report-project'; " +
            "SET @@dataset_id = 'Sales'; SELECT * FROM Orders; SET @@dataset_project_id = NULL; SELECT * FROM Sales.Orders");
        check(switchProject.Projections is [{ Path: [Project, Dataset, "Orders"], Columns.Length: 4 },
                { Path: ["report-project", Dataset, "Orders"], Columns: ["Id", "number"] }] &&
            switchProject.Items.Where(i => i.Kind == "source").Select(i => i.Path?[0]).SequenceEqual([Project, "report-project", Project]),
            "the same table name resolves to different schemas across a project assignment and reset");
        PersistentStarConversions(check, Stars);
        var inspected = Stars("SELECT o.Id, o.* REPLACE (o.Id + 1 AS Id) FROM Sales.Orders AS o",
            "objectColumns", "starPreview", "implicitConversion", "trace");
        check(inspected.Items.Single(i => i.Object is not null) is
                { Object: { Path: [Project, Dataset, "Orders"], Alias: "o", Columns: 4 }, Usage: "read", Path: null } readSite &&
            inspected.Items.Single(i => i.Kind == "star") is { Source: { } selected, Replacements: [var replacementId] } &&
            inspected.Items[selected] is { Name.Value: "o", Path: [Project, Dataset, "Orders"], Object: null } range &&
            range.Span == readSite.Span && inspected.Items.Single(i => i.Kind == "output") is { Type: null, Relation: { } projectedSource } &&
            projectedSource == selected && inspected.Items[replacementId] is { Kind: "expression", Type.Value.Base: "INT64" } &&
            inspected.Projections is [{ Types.Length: 4, DataTypes: [{ Base: "INT64" }, null, null, null] }],
            "object inspection and wildcard expansion preserve the exact range, trace and replacement IDs");
        var typed = Stars("SELECT o.* REPLACE ((o.Id) AS Id) FROM Sales.Orders AS o", "objectPeek", "starPreview", "narrowing");
        check(typed.Items.Single(i => i.Kind == "star") is { Source: { } binding, Replacements: [var operand] } &&
            typed.Items[operand] is { Kind: "expression", Type.Value.Base: "INT64", Form: "column", Relation: var replacedInput } &&
            replacedInput == binding && typed.Items[binding] is { Path: [Project, Dataset, "Orders"], Object: null } &&
            typed.Items.Single(i => i.Object is not null) is { Id: var inspectedId, Usage: "read", Path: null } &&
            inspectedId > operand && typed.Edges.Count == 0,
            "Peek appends a separate object after a typed replacement even when lineage and trace are disabled");
        var view = Stars("SELECT * FROM Sales.ListedView; SELECT Id FROM Sales.ListedView",
            "objectColumns", "starPreview", "outputType");
        check(view.Projections is null && view.Items.Single(i => i.Kind == "output").Type is null &&
            view.Items.Count(i => i.Object is { Kind: "view", Columns: 4 }) == 2,
            "a view's verified count cannot authorize a table projection or a direct column type");
        foreach (var family in new[] { "starCount", "starPreview", "starAction" })
        {
            const string sql = "SELECT t.* FROM Sales.Orders AS t";
            var result = Stars(sql, family);
            check(result is { Reasons: ["unknownWidth"], Items: [_, { Kind: "star", Source: 2 },
                    { Name.Value: "t", Local: null, Path: [Project, Dataset, "Orders"], DefinitionId: null }],
                    Projections: [{ Path: [Project, Dataset, "Orders"], Columns: ["Id", "items", "tags", "note"] } shape] }
                && sql[result.Items[2].Span.Start..result.Items[2].Span.End] == "Sales.Orders"
                && sql[result.Items[1].Span.Start..result.Items[1].Span.End] == "t.*"
                && (family == "starPreview" ? shape.Types is ["INT64", "ARRAY<STRUCT>", "ARRAY<STRING>", null] : shape.Types is null),
                family + " projects only exact root fields in REST order and leaves the missing mode unknown");
        }
        var joined = Stars("SELECT *, r.* FROM Sales.Orders l JOIN Sales.orders r USING (Id)");
        check(joined is { Items: [_, { Sources: [3, 4] }, { Source: 4 }, { Name.Value: "l" }, { Name.Value: "r" }],
                Projections: [{ Path: [Project, Dataset, "Orders"] }, { Path: [Project, Dataset, "orders"], Columns: ["Id", "number"] }] },
            "case-sensitive BigQuery table names retain separate projections in join order");
        check(Stars("SELECT l.*, r.* FROM Orders l JOIN `varia-emulator.Sales.Orders` r USING (Id); SELECT * FROM Sales.Orders")
                is { Projections.Count: 1, Items: [_, { Source: 3 }, { Source: 4 }, { Id: 3 }, { Id: 4 }, _, { Source: 7 }, { Id: 7 }] },
            "resolved paths deduplicate across aliases, spellings and statements without reusing syntax IDs");
        check(Stars("WITH Orders AS (SELECT 1 AS Id) SELECT * FROM Orders l JOIN Sales.orders r USING (Id)")
                is { Items: [_, { Declaration: "Orders" }, _, _, { Sources: [5, 6] }, { Local: true, DefinitionId: 1, Path: null },
                    { Path: [Project, Dataset, "orders"] }], Projections.Count: 1 },
            "a local CTE shadows the configured dataset while an independent explicit object stays available");
        check(Stars("SELECT t.* EXCEPT (note) REPLACE (4 AS Id) FROM Sales.Orders t") is
                { Items: [_, { Source: 2 }, { Name.Value: "t" }], Projections: [{ Columns: ["Id", "items", "tags", "note"] }] },
            "the helper receives the original shape before exclusions and replacements");
        var adjacent = Stars("SELECT t.Id, t.*, t.Id AS tail FROM Sales.Orders t ORDER BY 1", "starAction", "trace", "outputType", "ordinal");
        check(adjacent is { Items: [_,
                { Type.Value.Base: "INT64", Ordinal: 1, Origin: [Dataset, "Orders", "Id"], Qualifier: "t", Relation: 4 },
                { Source: 4 }, { Type.Value.Base: "INT64", Ordinal: null, Relation: 4 },
                { Id: 4, Name.Value: "t", Usage: "read", Path: [Project, Dataset, "Orders"] }, { Kind: "ordinal", Output: 1 }],
                Edges: [{ From: 4, To: 1 }, { From: 4, To: 3 }] },
            "adjacent outputs and the wildcard share one verified source, without shifting ordinal targets");
        check(Stars("SELECT r.*, r.* FROM Sales.Orders l JOIN Sales.orders r USING (Id)") is
            { Items: [_, { Source: 4 }, { Source: 4 }, { Path: null }, { Name.Value: "r", Path: [Project, Dataset, "orders"] }],
                Projections: [{ Path: [Project, Dataset, "orders"] }] },
            "repeated qualified stars share their selected source without sending the other table's projection");
        check(Stars("SELECT l.* EXCEPT (missing), r.* FROM Sales.Orders l JOIN Sales.orders r USING (Id)") is
            { Items: [_, { Source: null }, { Source: 4 }, { Path: null }, { Name.Value: "r" }],
                Projections: [{ Path: [Project, Dataset, "orders"] }] },
            "an unsupported modifier cannot leave an unused projection or prevent an independent expansion");
        var mixed = Stars("WITH c AS (SELECT 1 AS Id) SELECT c.Id, o.*, c.* FROM c JOIN Sales.Orders o USING (Id)",
            "lineage", "starPreview", "outputType");
        check(mixed.Projections is [{ Path: [Project, Dataset, "Orders"] }] &&
            mixed.Items.Where(i => i.Kind == "star").ToArray() is [{ Source: { } persistent }, { Source: { } local }] &&
            mixed.Items[persistent] is { Name.Value: "o", Path: [Project, Dataset, "Orders"] } &&
            mixed.Items[local] is { Local: true, Name.Value: "c" } &&
            mixed.Items.Single(i => i.Origin is not null) is { Origin: ["c", "Id"], Relation: { } relation } &&
            relation == local && mixed.Items[relation] is { Usage: "read", DefinitionId: { } declaration } && mixed.Items[declaration].Declaration == "c",
            "closing a CTE over an explicit name preserves local edges beside independent catalog and local stars");

        const string insert = "INSERT Sales.Target (a, b, c) SELECT 7, r.* EXCEPT (Id) " +
            "REPLACE (CAST(l.Id AS STRING) AS number), 9 FROM Sales.Orders l JOIN Sales.orders r USING (Id)";
        foreach (var family in new[] { "insertTarget", "trace", "lineage" })
        {
            var route = Stars(insert, family);
            var arm = route.Items.Single(i => i.WildcardMatch == "position");
            check(arm.Parent == 0 && route.Items.Where(i => i.Scope == arm.Id).Take(5).ToArray() is
                    [{ Ordinal: 1 }, { Id: 6, Source: 9 }, { Ordinal: null }, { Usage: "read", Path: null },
                        { Name.Value: "r", Path: [Project, Dataset, "orders"] }] &&
                route.Projections is [{ Columns: ["Id", "number"], Types: null }] &&
                (family == "insertTarget" ? route.Items[6].Replacements is null && route.Edges.Count == 0 :
                    route.Items[6].Replacements is [10] && route.Items[10] is { Name.Value: "number", Origin: null } replacement &&
                    insert[replacement.Span.Start..replacement.Span.End] == "CAST(l.Id AS STRING)" &&
                    route.Items[11] is { Origin: [Dataset, "Orders", "Id"], Relation: 8 } &&
                    route.Edges is [{ From: 11, To: 10 }, { From: 8, To: 11 }]),
                family + " uses the selected second input's original order and traces only the replacement expression");
        }
        var nested = Stars("SELECT d.v, t.*, t.items[OFFSET(0)].amount AS price FROM " +
            "(SELECT 'x' AS v) d CROSS JOIN Sales.Orders t ORDER BY 1", "starPreview", "outputType", "nullability", "ordinal", "trace");
        check(nested.Projections is [{ Path: [Project, Dataset, "Orders"], Columns: ["Id", "items", "tags", "note"] }] &&
            nested.Items.Where(i => i.Scope == 0).ToArray() is [
                { Id: 3, Ordinal: 1, Type.Value.Base: "STRING", Relation: 6 }, { Source: 7 },
                { Type.Value.Base: "INT64", Name.Value: "price", Ordinal: null, Relation: null },
                { Id: 6, DefinitionId: 1, Local: null, Path: null }, { Id: 7, Path: [Project, Dataset, "Orders"] },
                { Kind: "ordinal", Output: 3 }],
            "a derived definition cannot shift a persistent star's source or expose nested fields as root columns");
        foreach (var source in new[] { "UNNEST(t.items) i", "t.items i" })
        {
            var repeated = Stars("SELECT t.*, i.amount FROM Sales.Orders t CROSS JOIN " + source,
                "starCount", "outputType", "nullability");
            check(repeated is { Projections: null, Items: [_, { Kind: "star", Source: null },
                { Type.Value.Base: "INT64", Nullable.Value: false, Ordinal: null }] },
                "an unnest input suppresses star binding without losing independently verified nested fields for " + source);
        }
        var twins = Stars("SELECT a.* FROM Sales.orders a UNION ALL BY NAME SELECT b.* FROM Sales.Twin b", "setMapping");
        check(twins.Items.Where(i => i.Parent == 0).ToArray() is [{ WildcardMatch: "name" }, { WildcardMatch: "name" }] &&
            twins.Projections is [{ Path: [Project, Dataset, "orders"] }, { Path: [Project, Dataset, "Twin"] }] &&
            twins.Edges.Count == 0, "identical field payloads never conflate named set inputs at distinct physical paths");
        var rejectedArm = Stars("INSERT T (a,b) SELECT * FROM Sales.orders UNION ALL SELECT * FROM _SESSION.missing", "insertTarget");
        check(rejectedArm.Projections is [{ Path: [Project, Dataset, "orders"] }] && rejectedArm.Edges.Count == 0 &&
            rejectedArm.Items.All(i => i.WildcardMatch is null), "an unresolved later FROM cannot make a prefix look like a complete INSERT");
        check(Stars("SELECT * FROM Sales.FullWidth; SELECT * FROM Sales.orders") is
            { Reasons: ["budget"], Projections: null, Items.Count: 0, Edges.Count: 0 },
            "a second projection exceeding the cumulative column budget retires the whole graph");
        var unrelated = Stars("SELECT * FROM Sales.FullWidth; SELECT * FROM Sales.orders; " +
            "INSERT Sales.Target (dest) SELECT 1 AS src", "outputType", "insertTarget");
        check(unrelated is { Projections: null, Reasons: ["unknownWidth"], Edges: [{ Kind: "assigns", From: var src }] } &&
            unrelated.Items[src] is { Name.Value: "src", Type.Value.Base: "INT64" } &&
            unrelated.Items.Count(i => i.Kind == "star" && i.Source is null) == 2,
            "unrelated GoogleSQL wildcards cannot spend the column budget of a later typed INSERT");
        foreach (var (sql, family) in new[]
        {
            ("SELECT 1, * FROM Sales.orders UNION ALL SELECT 2, 3, 4", "insertTarget"),
            ("INSERT Sales.Target (a, b, c) SELECT 1, * FROM Sales.orders", "setMapping"),
            ("SELECT 1 AS x, * FROM Sales.orders UNION ALL CORRESPONDING SELECT 2 AS x", "setMapping")
        })
        {
            var unmapped = Stars(sql, "outputType", family);
            check(unmapped.Projections is null && unmapped.Items.Any(i => i.Type?.Value?.Base == "INT64") &&
                unmapped.Items.Any(i => i is { Kind: "star", Source: null, Sources: null }) &&
                unmapped.Items.All(i => i.WildcardMatch is null),
                family + " leaves an ineligible wildcard opaque and preserves explicit output types");
        }

        const string mixedTemp = "CREATE TEMP TABLE `Té` AS SELECT 'x' AS Id; ";
        foreach (var prefix in new[] { "WITH `Té` AS (SELECT 'x' AS Id) ", mixedTemp, mixedTemp + "DROP TABLE `Té`; " })
        {
            var scalar = Stars(prefix + "SELECT Id FROM `té`", "outputType", "lineage");
            var combined = Stars(prefix + "SELECT Id, * FROM `té`", "outputType", "lineage", "starAction");
            check(scalar.IsIncomplete && scalar.Items.All(i => i.Type?.Evidence != "index" && i.Origin is null) &&
                combined.Projections is null && combined.Items.All(i => i.Type?.Evidence != "index" && i.Source is null) &&
                Stars(prefix + "SELECT * FROM `té`").Projections is null,
                "an uncertain mixed-case Unicode local name never falls back to an indexed table");
        }
        check(Stars("SELECT Id FROM `té`", "outputType").Items.Any(i => i.Type?.Evidence == "index") &&
            Stars(mixedTemp + "SELECT * FROM Sales.`té`").Projections is [{ Path: [Project, Dataset, "té"] }],
            "a mixed-case local guard does not hide independent exact catalog paths");

        const string create = "CREATE TEMP TABLE Orders AS SELECT 1 AS Id; ";
        foreach (var script in new[] { create + "SELECT * FROM Orders", create + "SELECT * FROM orders",
            create + "DROP TABLE Orders; SELECT * FROM Orders", create + "SELECT * FROM _SESSION.Orders" })
        {
            var at = script.LastIndexOf("SELECT", StringComparison.Ordinal);
            var focused = Bind(script, ["lineage", "starAction"], lookup, connection.Id, current: Current, focus: new(at, at + 6));
            check(focused.Projections is null && focused.Items.All(i => i.Source is null && i.Sources is null) &&
                Stars(script, "starCount", "outputType").Projections is null && Stars(script).Projections is null,
                "a temporary name or DROP tombstone blocks the persistent wildcard even under focus");
        }
        foreach (var families in new[] { new[] { "starCount" }, new[] { "starPreview", "trace" }, new[] { "starAction", "outputType" } })
        {
            var independent = Stars(create + "SELECT * FROM Sales.Orders", families);
            check(independent.Projections is [{ Path: [Project, Dataset, "Orders"] }] &&
                independent.Items.Single(i => i.Kind == "star").Source is not null,
                "a script-local name never suppresses a separately qualified table in " + string.Join(", ", families));
        }
        check(Stars("SELECT * FROM Sales.Orders", "outputType") is { Projections: null, Items: [_, { Source: null }] },
            "complete metadata is never sent with wildcard families disabled");
        foreach (var table in new[] { "Legacy", "Unconfirmed", "PutBack", "Prior", "Cut", "Bulk", "ListedView", "Events20251002",
            "MissingPaths", "Duplicates", "MissingFields", "Pseudo", "ORDERS" })
            check(Stars("SELECT * FROM Sales." + table) is { Projections: null, Items: [_, { Source: null }] },
                "a partial, indirect or incorrectly cased schema never proves a wildcard on " + table);
        foreach (var sql in new[]
        {
            "WITH `T\u00e9` AS (SELECT 1 AS x) SELECT * FROM `t\u00e9`",
            "CREATE TEMP TABLE `T\u00e9` AS SELECT 1 AS x; DROP TABLE `T\u00e9`; SELECT * FROM `t\u00e9`",
            "WITH Orders AS (SELECT 1 AS x) SELECT * FROM orders", "SELECT * FROM Sales.orders Sales, Sales.Orders t",
            "WITH `Sales.Orders` AS (SELECT 1 AS x) SELECT * FROM `Sales.orders`",
            "SELECT * FROM _SESSION.Orders", "SELECT * FROM sales.Orders", "SELECT * FROM `varia-emulator.Sales.Orders*`",
            "SELECT items.* FROM Sales.Orders items", "SELECT * EXCEPT (missing) FROM Sales.Orders",
            "SET @@dataset_id = 'other'; SELECT * FROM Orders", "CREATE TEMP TABLE Orders AS SELECT 1 AS x; SELECT * FROM Orders"
        })
            check(Stars(sql) is { Projections: null } rejected && rejected.Items.All(i => i.Source is null && i.Sources is null),
                "no catalog fallback for an ambiguous source or unsupported syntax in " + sql);
        check(Stars("SELECT * FROM Sales.Orders; SET @@dataset_id = 'other'").Projections is [{ Path: [Project, Dataset, "Orders"] }] &&
            Stars("SET @@dataset_project_id = 'varia-emulator'; SET @@dataset_id = 'Sales'; SELECT * FROM Orders")
                .Projections is [{ Path: [Project, Dataset, "Orders"] }], "wildcards bind only to proven script defaults at their statement");
        var overflow = Stars("SELECT * FROM Sales.Orders; SELECT " +
            string.Join(',', Enumerable.Repeat("1", QueryHintBuilder.MaxItems)), "starPreview", "outputType");
        check(overflow is { Reasons: ["budget"], Items.Count: 0, Edges.Count: 0, Projections: null },
            "exhausting the item budget cannot leave an orphaned hot projection from an earlier statement");
        const string dotted = "WITH `Sales.Orders` AS (SELECT 'local' AS Id) SELECT Id, * FROM ";
        foreach (var spelling in new[] { "`Sales.Orders`", "`Sales.orders`" })
        {
            var mixedCase = Stars(dotted + spelling, "starAction", "outputType", "lineage");
            check(Stars(dotted + spelling).Items.All(i => i.Source is null) &&
                mixedCase.Reasons.Contains("ambiguous") && mixedCase.Projections is null &&
                mixedCase.Items.All(i => i.Origin is null && i.Type?.Evidence != "index" && i.Source is null),
                "a single quoted CTE name cannot also certify a permanent path: " + spelling);
        }
        var explicitPath = Stars(dotted + "Sales.Orders", "starAction", "outputType", "lineage");
        check(explicitPath.Projections is [{ Path: [Project, Dataset, "Orders"] }] &&
            explicitPath.Items.Any(i => i is { Origin: [Dataset, "Orders", "Id"], Type.Evidence: "index" }),
            "a two-token table path remains independent of a dotted CTE identifier");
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

    private static void PersistentStarConversions(Action<bool, string> check, Func<string, string[], QueryHintResult> bind)
    {
        const string insert = "CREATE TEMP TABLE dst(a FLOAT64, b STRING(2), c BYTES(4), d NUMERIC(4,1)); " +
            "INSERT dst(a,b,c,d) SELECT s.* EXCEPT (address, items, ids, other) FROM Sales.Catalog s";
        const string set = "SELECT r.* FROM Sales.Rates r UNION ALL ";
        foreach (var family in new[] { "implicitConversion", "narrowing" })
        {
            var write = bind(insert, [family]);
            check(write.Projections is [{ Path: [Project, Dataset, "Catalog"], Types: null,
                    Columns: ["id", "title", "code", "total", "address", "items", "ids", "other"],
                    DataTypes: [{ Base: "INT64" }, { Base: "STRING", Capacity: null }, { Base: "BYTES", Capacity: null },
                        { Base: "NUMERIC", Precision: null, Scale: null }, null, null, null, null] }] &&
                write.Items.Single(i => i.Kind == "star") is { Source: { } source, Scope: { } arm } &&
                write.Items[source] is { Path: [Project, Dataset, "Catalog"], Name.Value: "s" } &&
                write.Items[arm].WildcardMatch == "position" &&
                write.Items.Where(i => i.Kind == "target").ToArray() is
                    [{ Type.Value.Base: "FLOAT64" }, { Type.Value.Capacity: { Size: 2, Unit: "characters" } },
                        { Type.Value.Capacity: { Size: 4, Unit: "bytes" } }, { Type.Value: { Base: "NUMERIC", Precision: 4, Scale: 1 } }] &&
                write.Edges.Count == 0 && write.Items.All(i => i.Conversion is null && i.Nullable is null),
                family + " preserves indexed scalar positions before EXCEPT, with parameters only on the write target");

            foreach (var byName in new[] { false, true })
            {
                var body = byName ? "(SELECT TRUE AS flag, 1 AS balance, 2 AS ratio)" : "(SELECT 2 AS ratio, 1 AS balance, TRUE AS flag)";
                var sql = set + (byName ? "BY NAME " : "") + "SELECT * FROM " + body;
                var union = bind(sql, [family]);
                var arms = union.Items.Where(i => i.WildcardMatch is not null).ToArray();
                check(arms.Length == 2 && arms.All(i => i.WildcardMatch == (byName ? "name" : "position")) &&
                    union.Projections is [{ Path: [Project, Dataset, "Rates"], Types: null,
                        Columns: ["ratio", "balance", "flag"], DataTypes: [{ Base: "FLOAT64" }, { Base: "BIGNUMERIC" }, null] }] &&
                    union.Items.Single(i => i.Kind == "star" && i.Scope == arms[1].Id).Source is { } local &&
                    union.Items[local] is { Local: true, Path: null, DefinitionId: null, Span: var span } &&
                    sql[span.Start..span.End] == body &&
                    union.Items.Single(i => i.Name?.Value == "ratio") is { Type.Value.Base: "INT64", Scope: { } scope } &&
                    union.Items[scope].Span == span && union.Items[scope].Parent == arms[1].Id &&
                    union.Items.All(i => i.Conversion is null && i.SetType is null) && union.Edges.Count == 0,
                    family + " pairs persistent and anonymous derived operands by proven scope and span for " + sql);
            }
        }

        const string replace = "INSERT Sales.Catalog(title) SELECT /* 🧭 */ r.* EXCEPT (Id) REPLACE (l.title AS number) " +
            "FROM Sales.Catalog l JOIN Sales.orders r USING (id)";
        var replacement = bind(replace, ["starPreview", "narrowing"]);
        check(replacement.Projections is [{ Path: [Project, Dataset, "orders"], Columns: ["Id", "number"],
                Types: ["INT64", "INT64"], DataTypes: [{ Base: "INT64" }, { Base: "INT64" }] }] &&
            replacement.Items.Single(i => i.Kind == "star") is { Source: { } second, Replacements: [var expression] } &&
            replacement.Items[second] is { Name.Value: "r", Path: [Project, Dataset, "orders"] } &&
            replacement.Items[expression] is { Type: { Evidence: "index", Value: { Base: "STRING", Capacity: null } },
                Name.Value: "number", Relation: { } first, Span: var site } && replace[site.Start..site.End] == "l.title" &&
            first != second && replacement.Items[first] is { Usage: "read", Path: null } &&
            replacement.Items.Single(i => i.Kind == "target").Type?.Value?.Capacity is { Size: 3, Unit: "characters" } &&
            replacement.Edges.Count == 0 && replacement.Items.All(i => i.Conversion is null),
            "a qualified second source owns the projection while REPLACE reads the first source's exact expression");

        const string preview = "SELECT * FROM Sales.Orders";
        check(bind(preview, ["starPreview"]).Projections is [{ Types.Length: 4, DataTypes: null }] &&
            bind(preview, ["implicitConversion", "starPreview"]).Projections is
                [{ Types: ["INT64", "ARRAY<STRUCT>", "ARRAY<STRING>", null], DataTypes: [{ Base: "INT64" }, null, null, null] }],
            "array previews and absent modes retain aligned unknown conversion slots, independent of display labels");
        var joined = bind("CREATE TEMP TABLE dst(a FLOAT64, b FLOAT64, c FLOAT64); " +
            "INSERT dst SELECT * FROM Sales.orders l JOIN Sales.Twin r USING (Id)", ["implicitConversion"]);
        check(joined.Items.Single(i => i.Kind == "star") is { Sources: [var left, var right], Scope: { } owner } &&
            joined.Items[owner].WildcardMatch == "position" &&
            joined.Items[left].Path is [Project, Dataset, "orders"] && joined.Items[right].Path is [Project, Dataset, "Twin"] &&
            joined.Projections is { Count: 2 } shapes && shapes.All(p => p is
                { Columns: ["Id", "number"], DataTypes: [{ Base: "INT64" }, { Base: "INT64" }] }) &&
            joined.Items.Count(i => i is { Implicit: true, Type.Value.Base: "FLOAT64" }) == 3 &&
            joined.Items.All(i => i.Conversion is null) && joined.Edges.Count == 0,
            "USING retains both typed physical inputs before coalescing the key into one destination");
        var shadow = bind("WITH orders AS (SELECT 1.5 AS Id, 2 AS number) SELECT * FROM orders " +
            "UNION ALL SELECT * FROM Sales.orders", ["implicitConversion"]);
        check(shadow.Projections is [{ Path: [Project, Dataset, "orders"], DataTypes: [{ Base: "INT64" }, { Base: "INT64" }] }] &&
            shadow.Items.Where(i => i.Kind == "source").ToArray() is
                [{ Local: true, DefinitionId: { } cte, Path: null }, { Local: null, Path: [Project, Dataset, "orders"] }] &&
            shadow.Items.Any(i => i.Scope == cte && i.Name?.Value == "Id" && i.Type?.Value?.Base == "FLOAT64"),
            "a shadowing CTE keeps its own typed slots beside the separately qualified permanent table");
        var blocked = bind("SELECT * FROM Sales.orders UNION ALL SELECT * FROM Sales.Legacy", ["narrowing"]);
        check(blocked.Projections is [{ Path: [Project, Dataset, "orders"] }] &&
            blocked.Items.All(i => i.WildcardMatch is null && i.Conversion is null) && blocked.Edges.Count == 0,
            "a legacy shape cannot authorize even a prefix of a typed wildcard set");
        check(bind("SELECT * FROM Sales.FullWidth UNION ALL SELECT * FROM Sales.orders", ["narrowing", "starPreview"]) is
            { Reasons: ["budget"], Items.Count: 0, Projections: null, Edges.Count: 0 },
            "typed projection overflow drops both arms and every source reference");
        check(bind("SELECT * FROM Sales.FullWidth; SELECT * FROM Sales.orders; " +
            "CREATE TEMP TABLE dst(a STRING(2)); INSERT dst VALUES ('long')", ["narrowing"]) is
            { Projections: null } later && later.Items.Count(i => i is { Kind: "star", Source: null }) == 2 &&
            later.Items.Single(i => i.Kind == "conversion").Conversion is { Context: "write", CertainLoss: true },
            "a conversion request cannot spend the catalog projection budget on unrelated standalone stars");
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
        var customer = CustomerKey();
        var read = new BigQueryReader(search.Limits, search.Pool, null).Read(Project, Dataset, [
            new("bqView", "bqViews", null, "Summary", 1, null, Detail: detail),
            new("bqRoutine", "bqRoutines", "scalar", "Compute", 1, null, Detail: new(null, null, null, [])),
            new("bqRoutine", "bqRoutines", "procedure", "Rebuild", 1, null, Detail: new(null, null, null, [])),
            Entry("Tree", structured), Entry("Ambiguous", ambiguous),
            new("bqView", "bqViews", null, "TreeView", 1, null, Detail: structured),
            Entry("KeyOrders", OrdersWithKey()), Entry("StructOrders", OrdersWithKey(shadow: true)),
            Entry("Customers", customer), Entry("Twin", customer),
            .. Enumerable.Range(1, 6).Select(i => Entry("Clients" + i, CustomerKey())),
            Entry("NodeLimit", Nested(8187, "field")), Entry("LargeA", Nested(620, new string('\u00e9', 290))),
            Entry("LargeB", Nested(620, new string('\u00fc', 290))),
            CallEntry("bundle", "scalar", """
                {"routineType":"SCALAR_FUNCTION","arguments":[{"name":"quantity","dataType":{"typeKind":"INT64"}}],
                  "returnType":{"typeKind":"STRUCT","structType":{"fields":[{"name":"items","type":{"typeKind":"INT64"}}]}}}
                """),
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
        var net = new BigQueryReader(search.Limits, search.Pool, null).Read(Project, "NET", [
            CallEntry("HOST", "scalar", """
                {"routineType":"SCALAR_FUNCTION","arguments":[{"name":"userInput","dataType":{"typeKind":"STRING"}}]}
                """)
        ], children: true, definitions: true)!;
        index.Put(net);
        index.Put(read);
        read.MarkStored(1);
        var lookup = new BigQueryLookup(Project, [], [read, net], null, [], false, true, search.Budget,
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
        var reviewedRoutine = Local("SELECT Sales.asFloat(c.id), c.address.zip FROM Sales.Catalog AS c",
            families: ["objectColumns", "objectPeek", "argument", "outputType", "nullability"]);
        check(reviewedRoutine.Items.Where(i => i.Kind == "output").ToArray() is
                [{ Type.Value.Base: "FLOAT64" }, { Type.Value.Base: "STRING", Nullable.Value: true }] &&
            reviewedRoutine.Items.Single(i => i.Kind == "argument").Argument?.Parameter == "x" &&
            reviewedRoutine.Items.Single(i => i.Object?.Kind == "table").Object is { Columns: 8, Alias: "c" } &&
            reviewedRoutine.Items.Single(i => i.Object?.Kind == "routine").Object?.Path is [Project, Dataset, "asFloat"],
            "object labels, routine parameters and nested expression evidence share held metadata");
        var called = Local("CALL Sales.SaveAmount(2, result)", families: ["objectPeek", "argument"]);
        check(called.Items.Count(i => i.Kind == "scope") == 1 &&
            called.Items.Single(i => i.Kind == "source").Object?.Kind == "routine" &&
            called.Items.Count(i => i.Argument is not null) == 2, "CALL inspection and parameter hints share one statement");
        var barrier = Local("SELECT 1 AS n; CALL Sales.SaveAmount(2, result); SELECT 2 AS later",
            families: ["objectPeek", "outputType"]);
        check(barrier.IsIncomplete && barrier.Items.Single(i => i.Kind == "output") is { Name.Value: "n", Type.Value.Base: "INT64" } &&
            barrier.Items.Single(i => i.Object is not null).Object?.Kind == "routine",
            "Peek without argument hints preserves the CALL barrier and preceding projections");
        var builtIn = Local("SELECT NET.HOST('x'), `varia-emulator`.NET.HOST('x')", families: ["objectPeek", "argument"]);
        check(builtIn.Items.Single(i => i.Object is not null).Object?.Path is [Project, "NET", "HOST"] &&
            builtIn.Items.Single(i => i.Argument is not null).Argument?.Parameter == "userInput",
            "a namespaced built-in cannot borrow the qualified routine's Peek or parameter evidence");
        var relation = Local("SELECT c.Id FROM Sales.KeyOrders o JOIN Sales.Customers c " +
            "ON c.Id = o.CustomerId AND o.Tenant=c.Tenant", families: ["relationship", "objectColumns", "outputType"]);
        check(relation.Items.Count(i => i.Object?.Columns == 2) == 2 &&
            relation.Items.Single(i => i.Kind == "relationship").Key?.Enforcement == "unenforced" &&
            relation.Items.Single(i => i.Kind == "output").Type?.Value?.Base == "INT64",
            "inspecting both table schemas preserves the independent relationship and indexed output");
        IndexedInference(check, (sql, families) => Local(sql, families: families));
        Relationships(check, (sql, families) => Local(sql, families: families));
        foreach (var (family, tail) in new[] { ("relationship", " AND o.Tenant=c.Tenant"), ("partialKey", "") })
        {
            var reviewed = Local("SELECT 7 AS pos, c.Id, SUBSTR('abc', 1) FROM Sales.KeyOrders o " +
                "LEFT JOIN Sales.Customers c ON o.CustomerId=c.Id" + tail + " ORDER BY 1",
                families: ["outputType", "ordinal", "nullability", "argument", family]);
            check(reviewed.Items.Where(i => i.Kind == "output").ToArray() is
                    [{ Type.Value.Base: "INT64", Nullable.Value: false } pos,
                        { Type: { Value.Base: "INT64", Evidence: "index" }, Nullable: { Value: true, Evidence: "inferred" },
                            NullExtended: true }, _] &&
                reviewed.Items.Single(i => i.Kind == "ordinal").Output == pos.Id &&
                reviewed.Items.Single(i => i.Key is not null).Kind == family &&
                reviewed.Items.Count(i => i.Argument is not null) == 2 &&
                reviewed.Items.Count(i => i.Kind == "scope") == 1 && reviewed.Edges.Count == 0,
                "the verified required key gains outer nullability independently of argument roles and " + family);
        }
        bool Known(string sql) => Local(sql) is { IsIncomplete: false, Items: [_, { Type.Value.Base: "INT64", Type.Evidence: "index" }] };
        bool Unknown(string sql) => Local(sql) is { IsIncomplete: true } result && result.Items.All(i => i.Type is null && i.Nullable is null);
        const string setProject = "sEt /* project */ @@DATASET_PROJECT_ID = \"varia-emulator\"; ";
        const string setBoth = setProject + "SET @@dataset_id = 'Sales'; ";
        check(Known(setProject + "SELECT Id FROM Sales.Orders") && Unknown(setProject + "SELECT Id FROM Orders") &&
            Known(setBoth + "SELECT Id FROM Orders") && Unknown(setBoth + "SET @@dataset_id = 'sales'; SELECT Id FROM Orders") &&
            Known("SET @@query_label = 'report'; SET @@time_zone = 'UTC'; SELECT Id FROM Orders"),
            "SET changes the project and case-sensitive dataset independently of unrelated script settings");
        check(Unknown("SET @@dataset_project_id = 'other-project'; SELECT Id FROM Sales.Orders") &&
            Unknown("SET @@dataset_id = @p; SELECT Id FROM Orders") && Known("SET @@dataset_id = @p; SELECT Id FROM Sales.Orders") &&
            Unknown("SET (@@dataset_id, @@dataset_project_id) = (@d, @p); SELECT Id FROM Sales.Orders") &&
            Known("SET @@dataset_project_id = @p; SELECT Id FROM `varia-emulator.Sales.Orders`"),
            "dynamic defaults withhold only facts that rely on them");
        var successive = Local("SELECT Id FROM Orders; SET @@dataset_id = 'Other'; SELECT Id FROM Orders; " +
            "SET @@dataset_id = 'Sales'; SELECT Id FROM Orders");
        check(successive.Items.Where(i => i.Kind == "output").ToArray() is
            [{ Type.Evidence: "index" }, { Type: null }, { Type.Evidence: "index" }], "default changes apply in statement order");
        var focusedSet = setBoth + "SELECT Id FROM Orders";
        check(Bind(focusedSet, ["objectPeek", "outputType"], lookup, connection.Id, dataset: null, current: Current,
            focus: new(setBoth.Length, focusedSet.Length)).Items.Any(i => i.Object?.Path is [Project, Dataset, "Orders"]),
            "focused object hints see earlier SET statements even without a tab dataset");
        check(Local("SET @@dataset_project_id = 'other-project'; SELECT Sales.asFloat(1)",
            families: ["argument", "objectPeek", "outputType"]).Items.All(i => i.Argument is null && i.Type is null && i.Object is null),
            "a routine in the tab project cannot lend its signature to a different script project");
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
        foreach (var families in new string[][] { ["implicitConversion"], ["narrowing", "outputType", "insertTarget"] })
        {
            var deferred = Local("INSERT Sales.Orders(price) SELECT * FROM (SELECT 1 AS amount) d", families: families);
            check(deferred.Items.Any(i => i.WildcardMatch == "position") &&
                deferred.Items.Single(i => i.Kind == "target") is { Name.Value: "price", Type: null } &&
                deferred.Items.Single(i => i.Kind == "output").Type?.Value?.Base == "INT64" &&
                deferred.Items.All(i => i.Conversion is null),
                "a legacy numeric display label is not a declaration for deferred wildcard conversions");
        }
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
        var sessionInput = Local("DECLARE Id STRING; INSERT dst(v) SELECT Id FROM `_SESSION.Orders`",
            families: ["insertTarget", "outputType", "lineage"]);
        check(sessionInput.Edges is [{ Kind: "assigns" }] &&
            sessionInput.Items.All(i => i.Kind != "source" && i.Type is null && i.Origin is null && i.SourceFree is null),
            "a session input maps by position without borrowing an indexed type or same-named script variable");
        var localTemp = Local("CREATE TEMP TABLE Orders AS SELECT 's' AS Id; SELECT Id FROM Orders");
        check(Unknown("SELECT Id FROM Orders; SET @@dataset_project_id = 'other-project';") &&
            Unknown("CREATE TEMP TABLE Orders (Id UNKNOWN_TYPE); SELECT Id FROM Orders") &&
            !localTemp.IsIncomplete && localTemp.Items.Where(i => i.Kind == "output").ToArray() is
                [{ Type.Value.Base: "STRING" }, { Type.Value.Base: "STRING", Type.Evidence: "inferred" }],
            "job-wide project changes and temporary DDL suppress persistent bindings even without lineage");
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
        check(Unknown(setBoth + "SELECT Id FROM Orders") && Known(setBoth + "SELECT Id FROM Sales.Orders"),
            "setting a dataset cannot rule out a session temporary table");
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
