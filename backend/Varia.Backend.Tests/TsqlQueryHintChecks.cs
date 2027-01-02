using System.Text.Json;
using System.Text.Json.Serialization;
using Varia.Backend.Explorer;
using Varia.Backend.Language;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

internal static partial class TsqlQueryHintChecks
{
    private static readonly JsonSerializerOptions Wire = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow
    };

    private static async Task<QueryHintResult> Bind(SqlService service, string text, string? connection = null,
        string[]? families = null, QueryHintSpan? focus = null, string? database = null)
    {
        var request = new QueryHintRequest(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), 5, text,
            new(Providers.SqlServer, connection, database), families ?? ["outputType", "nullability", "ordinal"], focus);
        var result = (QueryHintResult)await service.DispatchAsync("language.queryHints", JsonSerializer.SerializeToElement(request, Wire), Wire);
        await service.DispatchAsync("language.close", JsonSerializer.SerializeToElement(new { request.DocumentId }, Wire), Wire);
        return result;
    }

    private static QueryHintItem[] Outputs(QueryHintResult result) => [.. result.Items.Where(i => i.Kind is "output" or "star")];

    public static async Task RunAsync(Action<bool, string> check)
    {
        using var service = new SqlService(CheckStores.Unprobed());
        await Goldens(service, check);
        await Local(service, check);
        await SessionOptions(service, check);
        await Ordinals(service, check);
        await Stars(service, check);
        await Mappings(service, check);
        await Scopes(service, check);
        await InlineJoins(service, check);
        await Inspection(service, check);
        await Indexed(service, check);
        await Inference(service, check);
        await Relationships(service, check);
    }

    private static async Task Goldens(SqlService service, Action<bool, string> check)
    {
        var file = Path.Combine(AppContext.BaseDirectory, "Fixtures", "query-hints", "projections.json");
        using var fixtures = JsonDocument.Parse(await File.ReadAllTextAsync(file));
        var count = 0;
        foreach (var fixture in fixtures.RootElement.EnumerateArray())
        {
            if (fixture.GetProperty("provider").GetString() != Providers.SqlServer) continue;
            count++;
            var id = fixture.GetProperty("id").GetString();
            var text = fixture.GetProperty("text").GetString()!;
            var result = await Bind(service, text);
            var outputs = Outputs(result);
            var expected = fixture.GetProperty("outputs").EnumerateArray().ToArray();
            check(result is { Provider: "sqlserver", Version: 5, AttachSequence: null } &&
                result.Items[0] is { Kind: "scope", ReturnsRows: true } && outputs.Length == expected.Length,
                $"{id} returns exactly the ordered projection");
            for (var i = 0; i < expected.Length; i++)
            {
                var output = outputs[i];
                var spec = expected[i];
                var expression = spec.GetProperty("expression").GetString();
                check(text[output.Span.Start..output.Span.End] == expression && output.Scope == result.Items[0].Id &&
                    output.Kind == (expression == "*" ? "star" : "output") &&
                    output.Ordinal == spec.GetProperty("ordinal").Deserialize<int?>() &&
                    output.Name?.Value == spec.GetProperty("name").GetString() &&
                    output.Type?.Value?.Base == spec.GetProperty("type").GetString() &&
                    output.Nullable?.Value == spec.GetProperty("nullable").Deserialize<bool?>() &&
                    (spec.TryGetProperty("capacity", out var capacity)
                        ? JsonElement.DeepEquals(capacity, JsonSerializer.SerializeToElement(output.Type?.Value?.Capacity, Wire))
                        : output.Type?.Value?.Capacity is null), $"{id} slot {i + 1} matches the shared golden");
            }
        }
        check(count >= 4, "SQL projection fixtures were loaded");
    }

    private static async Task Local(SqlService service, Action<bool, string> check)
    {
        var literal = await Bind(service, "SELECT 1");
        var wire = JsonSerializer.SerializeToElement(literal, Wire);
        check(JsonElement.DeepEquals(wire, JsonSerializer.Deserialize<JsonElement>("""
            {"version":5,"provider":"sqlserver","items":[
              {"id":0,"kind":"scope","span":{"start":0,"end":8},"returnsRows":true},
              {"id":1,"kind":"output","span":{"start":7,"end":8},"scope":0,"ordinal":1,"form":"literal",
               "type":{"value":{"base":"int"},"evidence":"inferred"},"nullable":{"value":false,"evidence":"inferred"}}],
             "edges":[],"isIncomplete":false,"reasons":[]}
            """)), "offline result omits absent members, carries independent evidence and zero-based UTF-16 spans");

        var script = "DECLARE @x nvarchar(12), @n decimal(19,4), @y char; SET @y = 'a';\r\n" +
            "SELECT @x AS [x], @n, @y;\r\nGO\r\nSELECT @x;";
        var result = await Bind(service, script);
        check(Outputs(result) is [
            { Type: { Evidence: "syntax", Value: { Base: "nvarchar", Capacity: { Size: 12, Unit: "utf16" } } }, Nullable: null },
            { Type.Value: { Base: "decimal", Precision: 19, Scale: 4 } }, { Type.Value.Capacity.Size: 1 },
            { Ordinal: 1, Type: null, Nullable: null } ] && result.Reasons.Contains("unresolved"),
            "earlier scalar declarations retain facets, never prove nullability and expire at GO");
        var select = script.IndexOf("SELECT", StringComparison.Ordinal);
        check(Outputs(await Bind(service, script, families: ["outputType"], focus: new(select, select + 6))) is
            [{ Type.Value.Base: "nvarchar" }, _, _], "focus filters projections without dropping their preamble");

        const string before = "CREATE TABLE #t(n tinyint);\r\nGO\r\n";
        const string reads = "SELECT n FROM #t;SELECT 2;";
        var fields = string.Join(',', Enumerable.Range(0, QueryHintBuilder.MaxItems / 2).Select(i => $"c{i} int"));
        var large = before + reads + $"CREATE TABLE #a({fields});\r\nGO\r\nCREATE TABLE #b({fields});";
        string[] families = ["outputType", "tempReads"];
        check(await Bind(service, large, families: families) is { Items.Count: 0, Reasons: ["budget"] },
            "the complete script exceeds the graph budget");
        // A caret at SELECT covers its first character. A selection can end exactly at the next CREATE.
        foreach (var width in new[] { 1, reads.Length })
        {
            var page = await Bind(service, large, families: families, focus: new(before.Length, before.Length + width));
            var outputs = Outputs(page);
            check(page.Items.All(i => i.ReferencesComplete is null) && page.Items.Count(i => i.Usage == "read") == 1 &&
                outputs is [_, { Type.Value.Base: "tinyint" }, ..] &&
                outputs.Length == (width == 1 ? 2 : 3),
                "focus uses earlier batches without spending slots on later declarations or claiming complete references");
        }

        const string text = "SELECT N'🧭', 'it''s', CAST(NULL AS varchar), CAST(NULL AS nvarchar(max)), CAST(NULL AS datetime2(3));";
        check(Outputs(await Bind(service, text)) is [
            { Type.Value.Capacity: { Size: 2, Unit: "utf16" } }, { Type.Value.Capacity: { Size: 4, Unit: "bytes" } },
            { Type.Value.Capacity.Size: 30 }, { Type.Value.Capacity: { Size: "max", Unit: "utf16" } },
            { Type.Value: { Base: "datetime2", Scale: 3 }, Nullable.Value: true }],
            "literal widths count UTF-16 or ASCII bytes and casts preserve default length, MAX and fractional scale");
        check(Outputs(await Bind(service, "SELECT 7", families: ["nullability"])) is [{ Type: null, Nullable.Value: false }] &&
            Outputs(await Bind(service, "SELECT 7", families: ["outputType"])) is [{ Type.Value.Base: "int", Nullable: null }] &&
            Outputs(await Bind(service, "SELECT 7", families: ["ordinal"])) is [{ Ordinal: 1, Type: null, Nullable: null }] &&
            await Bind(service, "SELECT 7", families: ["ctePreview"]) is { IsIncomplete: false, Items.Count: 0 } &&
            await Bind(service, "SELECT 7", families: ["duration"]) is { Reasons: ["unsupported"], Items.Count: 0 },
            "select local families independently and avoid unrequested analysis");
        check(await Bind(service, "SELECT 7", families: ["outputType", "duration"]) is
            { IsIncomplete: true, Reasons: ["unsupported"], Items: [_, { Type.Value.Base: "int", Nullable: null }] },
            "an unsupported family does not erase known output types or claim a complete analysis");
        var unknown = await Bind(service, "SELECT NULL, 2147483648, 'é', CAST(NULL AS varchar(9000)), missing+1, 2 AS [a" + '\u202e' + "b]");
        check(Outputs(unknown) is [{ Type: null, Nullable.Value: true }, { Type: null }, { Type: null }, { Type: null }, { Type: null }, { Name: null }],
            "do not guess bare NULL type, overflow, code page, impossible capacity, computed result or unsafe label");
        check(await Bind(service, "SELECT 1,") is { Items.Count: 0, Reasons: ["unsupported"] } &&
            await Bind(service, "SELECT 1; SELECT x FROM") is { Items.Count: 0, Reasons: ["unsupported"] } &&
            await Bind(service, "SELECT " + string.Join(',', Enumerable.Repeat("1", QueryHintBuilder.MaxItems))) is
            { Items.Count: 0, Reasons: ["budget"] }, "syntax and graph limits fail closed without partial slots");
        var partial = await Bind(service, "SELECT 1 AS first_value, ABS(missing), *, 3 AS last_value FROM dbo.T");
        check(Outputs(partial) is [{ Ordinal: 1, Type.Value.Base: "int" }, { Ordinal: 2, Type: null }, { Kind: "star" },
            { Ordinal: null, Type.Value.Base: "int" }] && partial.Reasons.Contains("unresolved") && partial.Reasons.Contains("unknownWidth"),
            "partial semantic coverage preserves known slots without counting a star as a column");
    }

    private static async Task SessionOptions(SqlService service, Action<bool, string> check)
    {
        foreach (var prefix in new[]
        {
            "set statistics time,io on;", "SET STATISTICS IO, TIME OFF", "SET STATISTICS IO ON;\r\nGO\r\nSET STATISTICS TIME ON;",
            "SET NOCOUNT, XACT_ABORT ON; SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED;",
            "SET LOCK_TIMEOUT 2000; SET DEADLOCK_PRIORITY LOW;", "SET TEXTSIZE -1; SET ROWCOUNT 0;", SqlService.SessionPrologue
        })
        {
            var text = prefix + "\r\nDECLARE @n smallint; SELECT @n AS n, 2 AS b ORDER BY 1;";
            var result = await Bind(service, text, families: ["outputType", "ordinal"]);
            check(!result.IsIncomplete && Outputs(result) is [{ Type.Value.Base: "smallint" } n, { Type.Value.Base: "int" }] &&
                text[n.Span.Start..n.Span.End] == "@n" && result.Items.Single(i => i.Kind == "ordinal").Output == n.Id,
                "session options preserve local types, source offsets and ordinal links: " + prefix);
        }
        const string script = "DECLARE @n int; SET STATISTICS IO ON; SELECT @n; SET STATISTICS IO OFF; SELECT @n;";
        var last = script.LastIndexOf("SELECT", StringComparison.Ordinal);
        check(Outputs(await Bind(service, script, focus: new(last, last + 6))) is [{ Type.Value.Base: "int" } output] &&
            output.Span.Start == last + 7, "focused analysis retains declarations across statistics changes");
        var actions = await Bind(service, "SET STATISTICS TIME, IO ON; SELECT 1;", families: ["outputType", "run", "describeSchema"]);
        check(Outputs(actions) is [{ Type.Value.Base: "int" }] && actions.Executions is null &&
            actions.Items.All(i => i.DescribeCandidate != true), "statistics do not enable standalone Run or Describe actions");
        foreach (var prefix in new[] { "SET NOCOUNT, NOEXEC ON", "SET PARSEONLY ON", "SET SHOWPLAN_XML ON",
            "SET FMTONLY ON", "SET ANSI_DEFAULTS OFF", "SET STATISTICS IO ON; SET LANGUAGE British" })
            check(await Bind(service, prefix + "; SELECT 1") is { Items.Count: 0, Reasons: ["unsupported"] },
                "an unsafe session option still stops hint analysis: " + prefix);
    }

    private static async Task Ordinals(SqlService service, Action<bool, string> check)
    {
        const string text = "DECLARE @x int;\r\nSELECT /* 🧭 */ 1 AS [nice name], CAST(NULL AS varchar(4)) amount, " +
            "[prefix] = @x, t.Id, 2 + 3 FROM dbo.Things AS t ORDER BY 2 DESC, 1 ASC;";
        var result = await Bind(service, text, families: ["ordinal"]);
        var outputs = Outputs(result);
        check(!result.IsIncomplete && outputs is [
            { Form: "literal", Type: null, Nullable: null }, { Form: "cast" },
            { Form: "local", Name.Value: "prefix", AliasEnd: null },
            { Form: "column", Name.Value: "Id", AliasEnd: null }, { Form: "expression", AliasEnd: null }] &&
            outputs[0].AliasEnd == text.IndexOf("[nice name]", StringComparison.Ordinal) + "[nice name]".Length &&
            outputs[1].AliasEnd == text.IndexOf("amount", StringComparison.Ordinal) + "amount".Length &&
            outputs[2].AliasStart == text.IndexOf("[prefix]", StringComparison.Ordinal) &&
            text[outputs[0].Span.Start..outputs[0].Span.End] == "1",
            "projection forms and trailing alias anchors preserve expression spans and skip prefix aliases");
        var sites = result.Items.Where(item => item.Kind == "ordinal").ToArray();
        var second = text.IndexOf("2 DESC", StringComparison.Ordinal);
        var first = text.IndexOf("1 ASC", StringComparison.Ordinal);
        check(sites is [
            { Clause: "orderBy", Scope: 0, Output: 2 }, { Clause: "orderBy", Scope: 0, Output: 1 }] &&
            sites[0].Span == new QueryHintSpan(second, second + 1) && sites[1].Span == new QueryHintSpan(first, first + 1),
            "ORDER BY maps only the digits to prior output ids in sort order using UTF-16 offsets");

        var renamed = await Bind(service,
            "WITH c(x,y) AS (SELECT TOP (1) t.a AS y, [x] = t.b FROM dbo.T t ORDER BY 1, 2) SELECT c.x FROM c ORDER BY 1",
            families: ["ordinal", "trace"]);
        check(Outputs(renamed) is [{ Name.Value: "x" }, { Name.Value: "y" }, { Origin: ["c", "x"] }] &&
            renamed.Items.Where(i => i.Kind == "ordinal").ToArray() is [
                { Name: { Value: "y", Evidence: "syntax" } }, { Name.Value: "x" }, { Name: null }],
            "inner ordinals keep trailing and prefix aliases while the consumer sees the public CTE names");
        var anonymous = await Bind(service,
            "SELECT d.x FROM (SELECT TOP (1) a + 1 FROM dbo.T ORDER BY 1) d(x)", families: ["ordinal"]);
        check(Outputs(anonymous)[0].Name?.Value == "x" &&
            anonymous.Items.Single(i => i.Kind == "ordinal").Name is { Unknown: "unresolved", Value: null },
            "a derived table column list cannot invent an inner alias for an anonymous expression");

        var gap = await Bind(service, "SELECT 1; SELECT 1 AS x, *, 2 AS x FROM dbo.T ORDER BY 1, 2, 3");
        check(gap.Reasons.Contains("unknownWidth") &&
            gap.Items.Where(item => item.Kind == "ordinal").ToArray() is [{ Scope: 2, Output: 3 }],
            "positions restart in each scope and never cross a star, even with duplicate names");
        var invalid = await Bind(service, "SELECT 1 AS x ORDER BY x, 0, 01, -1, (1), 1 + 0, 1.0, 2, 2147483648");
        check(invalid.Items is [{ Kind: "scope" }, { Kind: "output" }] &&
            await Bind(service, "SELECT 1 AS x ORDER BY 1", families: ["outputType"]) is
                { Items: [_, { Kind: "output", Form: "literal", Type.Value.Base: "int" }] },
            "skip noncanonical, computed and out-of-range positions and omit sites when disabled");
        var wide = "SELECT " + string.Join(',', Enumerable.Repeat("1", QueryHintBuilder.MaxItems - 1)) + " ORDER BY 1";
        check(await Bind(service, wide, families: ["ordinal"]) is { Items.Count: 0, Reasons: ["budget"] },
            "ordinal sites count against the same item budget as projections");
    }

    private static async Task Stars(SqlService service, Action<bool, string> check)
    {
        const string local = "WITH [part] (x, y) AS (SELECT 1, 2) SELECT p.*, * FROM [part] p";
        foreach (var family in new[] { "starCount", "starPreview", "starAction" })
        {
            var shape = await Bind(service, local, families: [family]);
            check(shape is { Projections: null, Reasons: ["unknownWidth"], Items: [_, { Kind: "star", Source: 3 },
                { Kind: "star", Source: 3 }, { Kind: "source", Local: true, Path: null, Name.Value: "p" }] } &&
                local[shape.Items[1].Span.Start..shape.Items[1].Span.End] == "p.*",
                family + " identifies a local T-SQL CTE once, leaving the expansion and width to Quick Fix");
            const string unrelated = "CREATE TABLE #scratch (x int); DECLARE @scratch TABLE (y int); SELECT 1 AS z INTO #copy; ";
            var compact = await Bind(service, unrelated + "SELECT d.* FROM (SELECT 1 AS x) d", families: [family]);
            check(compact is { Reasons: ["unknownWidth"], Items: [_, { Kind: "star", Source: 2 }, { Kind: "source", Local: true }] } &&
                compact.Items.All(item => item.Span.Start >= unrelated.Length),
                family + " spends no graph slots on unrelated temporary declarations or SELECT INTO");
        }
        const string mixedSql = "WITH c AS (SELECT 1 AS x) SELECT p.x AS before_star, p.*, p.x AS after_star FROM c p ORDER BY 1, 3";
        var mixed = await Bind(service, mixedSql, families: ["starPreview", "lineage", "trace", "ordinal", "outputType"]);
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
        var inherited = await Bind(service, mixedSql, families: ["starCount", "outputType"]);
        check(Outputs(inherited) is [{ Type.Value.Base: "int" }, { Type.Value.Base: "int" }, { Kind: "star", Source: not null },
            { Type.Value.Base: "int", Ordinal: null }], "an independent wildcard request preserves inherited column types");
        var derived = await Bind(service, "SELECT d.*, 1 FROM (SELECT 1 x, 2 y) d", families: ["starAction", "outputType"]);
        check(derived.Items.Where(i => i.Scope == 0).ToArray() is [{ Source: not null }, { Type.Value.Base: "int", Ordinal: null }, { Local: true }] &&
            derived.Items.Count(i => i.Scope != 0 && i.Type?.Value?.Base == "int") == 2,
            "a derived wildcard preserves both inner types and the independent later type with no ordinal claim after the gap");
        var nested = await Bind(service, "WITH c AS (SELECT CAST(1 AS tinyint) AS x) SELECT * FROM c",
            families: ["starCount", "outputType"]);
        check(Outputs(nested) is [{ Type.Value.Base: "tinyint" }, { Kind: "star", Source: not null }],
            "enabling wildcard counts leaves CTE type hints available when the outer projection contains only a star");
        foreach (var (family, sql) in new[]
        {
            ("insertTarget", "INSERT dst(a, b) SELECT * FROM (SELECT 1 x) a JOIN (SELECT 2 y) b ON 1=1"),
            ("setMapping", "SELECT * FROM (SELECT 1 x) a CROSS JOIN (SELECT 2 y) b UNION ALL SELECT 3, 4"),
            ("trace", "INSERT dst(a, b) SELECT * FROM ((SELECT 1 x) a CROSS JOIN (SELECT 2 y) b)")
        })
        {
            var joined = await Bind(service, sql, families: [family]);
            check(joined.Items.Any(i => i.WildcardMatch == "position") &&
                joined.Items.SingleOrDefault(i => i.Kind == "star") is { Sources: [var left, var right] } &&
                joined.Items[left] is { Local: true, Name.Value: "a" } &&
                joined.Items[right] is { Local: true, Name.Value: "b" } &&
                joined.Edges.All(e => e.Kind == "contributes"),
                family + " alone identifies both local inputs but defers pairing until the complete wildcard resolves");
        }

        foreach (var family in new[] { "starCount", "starPreview", "starAction" })
        {
            var input = await Bind(service, "SELECT 1 UNION ALL SELECT 2; INSERT T SELECT d.* FROM (SELECT 3 x) d",
                families: [family]);
            check(input.Items.Count(i => i.Kind == "scope" && i.Parent is null) == 1 &&
                input.Items[0] is { ReturnsRows: null, Destination: null } &&
                input.Items.Single(i => i.Kind == "star").Source is { } localId && input.Items[localId].Local == true &&
                input.Items.All(i => i.Kind != "target" && i.WildcardMatch is null) && input.Edges.Count == 0,
                family + " alone resolves the INSERT input without inventing a destination list or binding the unrelated set");
        }
        const string ordered = "SELECT 4; INSERT T(a,b,c) SELECT TOP (1) CAST(1 AS tinyint) AS n, d.*, 3 " +
            "FROM (SELECT 2 x) d ORDER BY 1,3; SELECT 5;";
        var position = ordered.IndexOf("d.*", StringComparison.Ordinal);
        var focused = await Bind(service, ordered, families: ["ordinal", "starCount", "outputType"], focus: new(position, position + 3));
        check(Outputs(focused) is [{ Type.Value.Base: "int" }, { Type.Value.Base: "tinyint", Ordinal: 1 } initial,
                { Kind: "star", Source: not null }, { Type.Value.Base: "int", Ordinal: null }] &&
            focused.Items.Single(i => i.Kind == "ordinal").Output == initial.Id && focused.Edges.Count == 0,
            "a focused INSERT keeps independent type, count and prefix ordinal evidence without enabling mappings");

        // 249 stars × 16 aliases plus 8 direct reads × 2 links (declaration and reference) = 4,000.
        var manyStars = "WITH c AS (SELECT 1 AS n) SELECT " + string.Join(',', Enumerable.Repeat("*", 249)) +
            ", " + string.Join(',', Enumerable.Repeat("c0.n", 8));
        var from = " FROM " + string.Join(", ", Enumerable.Range(0, 16).Select(i => $"c AS c{i}"));
        var limit = await Bind(service, manyStars + from, families: ["trace", "starCount"]);
        check(limit.Edges.Count == 16 && limit.Items.Sum(i => i.Sources?.Length ?? 0) + limit.Edges.Count == QueryHintBuilder.MaxEdges &&
            await Bind(service, manyStars + ", c0.*" + from, families: ["trace", "starCount"]) is
                { Items.Count: 0, Edges.Count: 0, Projections: null, Reasons: ["budget"] },
            "one more wildcard cannot exceed the combined limit alongside local read and declaration links");
        const string collated = "SELECT * FROM (SELECT t.name COLLATE Latin1_General_CI_AS";
        foreach (var tail in new[] { " AS n FROM dbo.T t) d", " FROM dbo.T t) d(n)" })
            check((await Bind(service, collated + tail, families: ["starAction"])).Items.Any(i => i.Source is not null),
                "an explicit alias or column list names a collated expression");
        foreach (var sql in new[]
        {
            collated + " FROM dbo.T t) d",
            "SELECT COUNT(*), 2 * 3", "SELECT 1 WHERE EXISTS (SELECT * FROM t)", "SELECT * FROM dbo.T",
            "SELECT * FROM (SELECT *) x", "SELECT * FROM (SELECT 1, 2) x", "SELECT * FROM (SELECT 1 AS n, 2 AS n) x",
            "WITH x AS (SELECT 1 AS a) SELECT * FROM X", "SELECT x.* FROM (SELECT 1 AS code) X",
            "WITH [r\u00e9sum\u00e9] AS (SELECT 1 AS a) SELECT * FROM [resume]", "SELECT [resume].* FROM (SELECT 1 AS code) [r\u00e9sum\u00e9]",
            "WITH x AS (SELECT * FROM dbo.T) SELECT * FROM x", "SELECT * FROM (SELECT 1 x) a CROSS JOIN (SELECT 2 y) A"
        })
            check((await Bind(service, sql, families: ["starAction"])).Items.All(i => i.Source is null && i.Sources is null),
                "no expansion identity without a proven, unambiguous projection: " + sql);

        var id = service.Register("Server=unused", ServerProfile.Fallback("16.0") with { Contained = false, DefaultSchema = "app" }, "One");
        var index = service.Search.Held(id);
        var one = StarCatalog("One", ("T", "id", 3), ("t", "other", 1), ("Dot.Name", "cost", 1));
        var two = StarCatalog("Two", ("T", "external", 201), ("U", "boundary", 200));
        index.Put(one);
        index.Put(two);
        index.Put(StarCatalogIn("Elsewhere", "dbo", ("U", "remote", 2)));
        check(await Bind(service, "SELECT t.* FROM One..T AS t", id, ["starAction"]) is
            { Projections: [{ Path: ["One", "app", "T"], Columns: ["id1", "id2", "id3"] }] }
            && await Bind(service, "SELECT * FROM Elsewhere..U", id, ["starAction"]) is
            { Projections: [{ Path: ["Elsewhere", "dbo", "U"], Columns: ["remote1", "remote2"] }] }
            && await Bind(service, "SELECT * FROM Two..U", id, ["starAction"]) is { Projections: null },
            "database..object uses the home default or a unique indexed dbo object, never another database's guessed default");
        var before = (one.Recency.NamesStamp, one.Recency.ChildrenStamp);
        const string text = "SELECT x.*, y.*, *, x.* FROM T AS x JOIN app.t AS y ON 1 = 1";
        var separateCast = await Bind(service, "SELECT CAST('abcdef' AS varchar(2)); SELECT * FROM app.T", id, ["narrowing"]);
        check(separateCast.Projections is not { Count: > 0 } && separateCast.Items.Any(i => i.Conversion?.CertainLoss == true),
            "a standalone wildcard cannot spend the conversion budget for an independent narrowing hint");
        var wildcard = await Bind(service, "SELECT * FROM app.T", id, ["describeSchema", "implicitConversion", "starPreview"]);
        check(wildcard.Items.All(i => i.DescribeCandidate is null) &&
            wildcard.Items.Any(i => i is { Kind: "star", Source: not null }) &&
            wildcard.Projections is [{ DataTypes: [{ Base: "int" }, { Base: "int" }, { Base: "int" }] }],
            "a refused Describe preserves typed wildcard inputs for a requested preview");
        var setInput = await Bind(service, "SELECT * FROM app.T UNION ALL SELECT 1, 2, 3", id,
            ["describeSchema", "implicitConversion"]);
        check(setInput.Items.All(i => i.DescribeCandidate is null) &&
            setInput.Items.Any(i => i is { Kind: "star", Source: not null }) &&
            setInput.Projections is [{ DataTypes: [{ Base: "int" }, { Base: "int" }, { Base: "int" }] }],
            "a refused Describe preserves typed wildcard inputs to a set conversion without a preview");
        var split = await Bind(service, text, id, ["starPreview"]);
        check(split is { Projections: [{ Path: ["One", "app", "T"], Columns: ["id1", "id2", "id3"], Types: ["int", "int", "int"] },
                { Path: ["One", "app", "t"], Columns: ["other1"], Types: ["int"] }] } &&
            Outputs(split) is [{ Source: 5 }, { Source: 6 }, { Sources: [5, 6] }, { Source: 5 }] &&
            split.Items[5] is { Name.Value: "x", Path: ["One", "app", "T"] } &&
            text[split.Items[6].Span.Start..split.Items[6].Span.End] == "app.t",
            "case-sensitive SQL sources stay distinct, visible columns follow ordinal order, repeated inputs share one list");
        var ci = StarCatalog("CI", ("Orders", "id", 2), ("Wide", "col", QueryHintBuilder.MaxItems / 2 + 1));
        ci.CaseSensitive = false;
        index.Put(ci);
        var variants = await Bind(service, "SELECT * FROM app.Orders; SELECT * FROM app.orders; SELECT * FROM app.Orders",
            id, ["starPreview", "narrowing"], database: "CI");
        check(variants.Projections is [{ Path: ["CI", "app", "Orders"], Columns: ["id1", "id2"] },
                { Path: ["CI", "app", "orders"], Columns: ["id1", "id2"], Types: ["int", "int"],
                    DataTypes: [{ Base: "int" }, { Base: "int" }] }] &&
            Outputs(variants) is [{ Source: int a }, { Source: int b }, { Source: int c }] &&
            variants.Items[a].Path is ["CI", "app", "Orders"] && variants.Items[b].Path is ["CI", "app", "orders"] &&
            variants.Items[c].Path is ["CI", "app", "Orders"],
            "a case-insensitive match preserves every written path across statements and shares repeated exact paths");
        ci.Lookup(service.Search.Budget);
        var ciJoined = await Bind(service, "SELECT * FROM app.orders a JOIN APP.Orders b ON a.id1 = b.id1",
            id, ["starAction"], database: "CI");
        check(Outputs(ciJoined) is [{ Sources: [var ciLeft, var ciRight] }] &&
            ciJoined.Items[ciLeft].Path is ["CI", "app", "orders"] && ciJoined.Items[ciRight].Path is ["CI", "APP", "Orders"] &&
            ciJoined.Projections is [{ Columns: ["id1", "id2"] }, { Columns: ["id1", "id2"] }],
            "a case-insensitive self-join retains each spelling in FROM order with prebuilt lookup arrays");
        check(await Bind(service, "SELECT * FROM app.Wide; SELECT * FROM app.wide", id, ["starCount"], database: "CI") is
            { Projections: null, Items.Count: 0, Reasons: ["budget"] },
            "distinct spellings still charge every emitted column to the projection limit");
        var ambiguous = StarCatalog("Ambiguous", ("T", "x", 1), ("t", "y", 1));
        ambiguous.CaseSensitive = false;
        index.Put(ambiguous);
        check(await Bind(service, "SELECT * FROM app.T; SELECT * FROM app.t", id, ["starAction"], database: "Ambiguous") is
            { Projections: null, Items: [_, { Source: null }, _, { Source: null }] },
            "an ambiguous case-insensitive owner proves neither spelling");
        var inspected = await Bind(service, "SELECT x.* FROM T AS x", id, ["starPreview", "narrowing", "objectColumns", "objectIndexes"]);
        check(inspected.Items.Single(i => i.Object is not null) is
            { Usage: "read", Object: { Path: ["One", "app", "T"], Alias: "x", Columns: 4, Indexes: 0 } } read &&
            inspected.Items.Single(i => i.Kind == "star").Source is { } starId && inspected.Items[starId].Span == read.Span &&
            inspected.Projections is [{ Path: ["One", "app", "T"], Columns: ["id1", "id2", "id3"],
                Types: ["int", "int", "int"], DataTypes: [{ Base: "int" }, { Base: "int" }, { Base: "int" }] }],
            "one lease proves all catalog columns and only the visible typed wildcard projection for the same source");
        check(!one.HasLookup && !one.Leased(IndexLedgerTier.Names) && !one.Leased(IndexLedgerTier.Children) &&
            before == (one.Recency.NamesStamp, one.Recency.ChildrenStamp),
            "star resolution neither promotes the database nor builds arrays or retains a lease");
        one.Lookup(service.Search.Budget);
        var repeated = await Bind(service, "SELECT * FROM app.[Dot.Name]; SELECT * FROM One.app.[Dot.Name]", id, ["starCount"]);
        check(repeated.Projections is [{ Path: ["One", "app", "Dot.Name"], Columns: ["cost1"], Types: null }] &&
            repeated.Items.Count(i => i.Kind == "source") == 2,
            "one exact segment path is shared across scopes without leaking a source id or adding preview types");
        check(await Bind(service, "SELECT * FROM T", id, ["outputType"]) is { Projections: null, Items: [_, { Source: null }] },
            "existing analysis never projects columns when all star hints are off");
        foreach (var (sql, family, requested) in new[]
        {
            ("SELECT 1, * FROM app.T UNION ALL SELECT 2, 3, 4, 5", "insertTarget", "setMapping"),
            ("INSERT dbo.dst (a, b, c, d) SELECT 1, * FROM app.T", "setMapping", "insertTarget")
        })
        {
            var unmapped = await Bind(service, sql, id, ["outputType", family]);
            check(unmapped.Projections is null && unmapped.Items.Any(i => i.Type?.Value?.Base == "int") &&
                unmapped.Items.Any(i => i is { Kind: "star", Source: null, Sources: null }) &&
                unmapped.Items.All(i => i.WildcardMatch is null),
                family + " spends no SQL wildcard budget on an unrelated projection");
            var mapped = await Bind(service, sql, id, ["outputType", requested]);
            check(mapped.Projections is [{ Columns: ["id1", "id2", "id3"] }] &&
                mapped.Items.Any(i => i is { Kind: "star", Source: not null }) &&
                mapped.Items.Any(i => i.WildcardMatch == "position"),
                requested + " alone still proves a hot SQL wildcard on the matching input");
        }
        var cross = await Bind(service, "USE Two;\r\nGO\r\nSELECT * FROM app.T; SELECT * FROM T;", id, ["starAction"]);
        check(cross.Projections is [{ Path: ["Two", "app", "T"], Columns.Length: 201, Types: null }] &&
            Outputs(cross) is [{ Source: not null }, { Source: null }],
            "USE persists across GO, does not borrow the home schema and preserves all 201 columns for confirmation");
        check(await Bind(service, "SELECT * FROM Two.app.U", id, ["starPreview"]) is
            { Projections: [{ Columns.Length: 200, Types.Length: 200 }] },
            "the normal 200-column Quick Fix boundary is a complete projection");
        var broken = Catalog("Broken", "app", "T");
        index.Put(broken);
        index.Put(StarCatalog("Sparse", ("T", "x", 1)));
        index.Put(StarCatalog("Legacy", ("T", "x", 2)));
        index.Put(StarCatalog("Unknown", ("T", "x", 2)));
        index.Put(StarCatalog("TooWide", ("T", "x", QueryHintBuilder.MaxItems + 1)));
        check(await Bind(service, "SELECT * FROM TooWide.app.T", id, ["starCount"]) is
            { Projections: null, Items.Count: 0, Reasons: ["budget"] }, "an over-limit catalog never yields a partial width");
        var narrow = await Bind(service, "SELECT CAST('abcdef' AS varchar(2)); SELECT * FROM TooWide.app.T; " +
            "INSERT app.Missing SELECT * FROM TooWide.app.T; INSERT app.Dst(a,b,c) SELECT * FROM app.T", id, ["narrowing"]);
        check(narrow.Items.Any(i => i.Conversion is { Explicit: true, CertainLoss: true }) &&
            narrow.Items.Where(i => i.Kind == "star").ToArray() is [{ Source: null }, { Source: null }, { Source: not null }] &&
            narrow.Projections is [{ Path: ["One", "app", "T"], DataTypes: [{ Base: "int" }, { Base: "int" }, { Base: "int" }] }],
            "only a mapped wildcard spends the conversion budget, preserving independent narrowing evidence");
        var counts = await Bind(service, "SELECT * FROM TooWide.app.T; SELECT CAST('abcdef' AS varchar(2))", id,
            ["objectColumns", "narrowing"]);
        check(counts.Projections is null && counts.Items.Any(i => i.Object?.Columns == QueryHintBuilder.MaxItems + 2) &&
            counts.Items.Any(i => i.Conversion is { Explicit: true, CertainLoss: true }) &&
            counts.Items.Single(i => i.Kind == "star") is { Source: null, Sources: null },
            "counting indexed columns does not request an unrelated wildcard shape or displace conversion proof");
        foreach (var sql in new[] { "SELECT * FROM Broken.app.T", "SELECT * FROM Sparse.app.T",
            "SELECT * FROM Legacy.app.T", "SELECT * FROM Unknown.app.T",
            "SELECT t.* FROM T AS x", "SELECT * FROM T x JOIN app.Missing y ON 1=1", "SELECT * FROM #T" })
            check((await Bind(service, sql, id, ["starPreview"])) is { Projections: null } incomplete &&
                Outputs(incomplete).All(i => i.Source is null && i.Sources is null),
                "unverified visibility, alias or missing contributor suppresses the entire wildcard: " + sql);
        check(index.Evict(two, IndexLedgerTier.Names).Evicted &&
            await Bind(service, "SELECT * FROM Two.app.T", id, ["starAction"]) is
            { Projections: null, ColdDatabases: ["Two"], Items: [_, { Kind: "star", Source: null }] },
            "a cold database is reported without a load or a projected prefix");
        service.Search.MarkSqlStale(id, "One");
        check(await Bind(service, "SELECT * FROM T", id, ["starAction"]) is { Projections: null, Items: [_, { Source: null }] },
            "a stale database cannot supply expansion data");
    }

    private static DatabaseIndex StarCatalog(string database, params (string Name, string Prefix, int Count)[] definitions) =>
        StarCatalogIn(database, "app", definitions);

    private static DatabaseIndex StarCatalogIn(string database, string schema, params (string Name, string Prefix, int Count)[] definitions)
    {
        var b = new ObjectTable.Builder();
        b.Details.IncludeSqlMetadata = true;
        b.Text(schema);
        var type = b.Details.AddType(b.Text("int"), -1, 56, 56, false, false);
        var tables = definitions.Select(definition =>
        {
            b.Text(definition.Name);
            return b.Add("table", "Tables", null, schema, definition.Name, null, false);
        }).ToArray();
        for (int i = 0; i < definitions.Length; i++)
        {
            var (_, prefix, count) = definitions[i];
            for (var offset = count; offset >= 0; offset--)
            {
                var name = prefix + offset;
                b.Text(name);
                var at = b.Add("column", "Columns", null, null, name, null, false);
                b.Attach(at, tables[i], false);
                var flags = offset == 0 ? TypedFlags.Hidden : database == "Sparse" ? TypedFlags.ColumnSet : TypedFlags.None;
                var proof = SqlColumnFlags.HiddenKnown | SqlColumnFlags.ColumnSetKnown;
                if (offset == 1 && database == "Legacy") proof &= ~SqlColumnFlags.HiddenKnown;
                if (offset == 1 && database == "Unknown") proof &= ~SqlColumnFlags.ColumnSetKnown;
                b.Details.SetTyped(at, type, 4, 10, 0, (short)(offset + 1), flags, proof);
            }
        }
        return new(database, b.Build(), 0, 0, 0) { CaseSensitive = true };
    }

    private static async Task Mappings(SqlService service, Action<bool, string> check)
    {
        var columns = Enumerable.Range(1, 80).Select(i => "c" + i).ToArray();
        var swapped = columns.ToArray();
        (swapped[38], swapped[39]) = (swapped[39], swapped[38]);
        var text = $"INSERT INTO [sales.db].dbo.[order] ({string.Join(", ", columns)})\r\n" +
            $"SELECT {string.Join(", ", swapped.Select(name => "s." + name))} FROM stage AS s;";
        var result = await Bind(service, text, families: ["insertTarget"]);
        check(!result.IsIncomplete && result.Items[0] is
            { Destination: ["sales.db", "dbo", "order"], ReturnsRows: null, Parent: null } &&
            result.Items[81] is { Kind: "scope", Parent: 0, ReturnsRows: null } && result.Edges.Count == 80 &&
            result.Edges.Select((edge, i) => edge is { Kind: "assigns", Evidence: "syntax" } &&
                result.Items[edge.From] is { Kind: "output", Scope: 81, Type: null } input && input.Ordinal == i + 1 &&
                input.Name?.Value == swapped[i] && text[input.Span.Start..input.Span.End] == "s." + swapped[i] &&
                result.Items[edge.To] is { Kind: "target", Scope: 0 } target && target.Ordinal == i + 1 &&
                target.Name?.Value == columns[i] && text[target.Span.Start..target.Span.End] == columns[i]).All(ok => ok),
            "all 80 import positions map to the written list even when two adjacent source names are swapped");

        const string set = "SELECT 1 AS a, 2 AS b UNION ALL SELECT 3 AS b, 4 AS a " +
            "INTERSECT SELECT 5, 6 EXCEPT SELECT 7 AS x, 8 AS x";
        var union = await Bind(service, set, families: ["setMapping"]);
        check(!union.IsIncomplete && union.Items[0] is { Kind: "scope", ReturnsRows: true } &&
            union.Items[0].Span == new QueryHintSpan(0, set.Length) &&
            union.Items.Where(i => i.Parent == 0).Select(i => i.SetOperator).ToArray() is [null, "union", "intersect", "except"] &&
            union.Edges.Count == 6 && union.Edges.All(edge => edge is { Kind: "branch", Evidence: "syntax" } &&
                union.Items[edge.From].Scope > 1 && union.Items[edge.To].Scope == 1 &&
                union.Items[edge.From].Ordinal == union.Items[edge.To].Ordinal),
            "set mapping preserves mixed operator order and pairs by position through repeated and reversed aliases");

        var insertSet = "INSERT dbo.T (a, b) " + set;
        foreach (var family in new[] { "insertTarget", "trace", "setMapping" })
        {
            var mapped = await Bind(service, insertSet, families: [family]);
            var assignments = mapped.Edges.Where(e => e.Kind == "assigns").ToArray();
            check(!mapped.IsIncomplete && mapped.Edges.Count(e => e.Kind == "branch") == 6 &&
                (family == "setMapping" ? assignments.Length == 0 :
                 assignments is [{ From: 4, To: 1 }, { From: 5, To: 2 }]),
                family + " works independently and later branches only reach the destination through the first");
        }
        var combined = await Bind(service, "SELECT CAST(1 AS tinyint) AS n UNION SELECT 2",
            families: ["outputType", "nullability", "ordinal", "setMapping"]);
        check(Outputs(combined) is [{ Type.Value.Base: "tinyint", Nullable.Value: false }, { Type.Value.Base: "int" }] &&
            combined.Items.Where(i => i.Kind == "output").All(i => i.Scope != 0) && combined.Edges is [{ Kind: "branch" }],
            "keep local branch facts distinct from the separately inferred set type");
        const string independent = "SELECT 1 UNION ALL SELECT 2; INSERT T(a) SELECT 3; INSERT T(a) VALUES (4),(5);";
        var typesOnly = await Bind(service, independent, families: ["outputType"]);
        var nullsOnly = await Bind(service, independent, families: ["nullability"]);
        check(!typesOnly.IsIncomplete && Outputs(typesOnly).Length == 5 && typesOnly.Edges is [{ Kind: "branch" } branch] &&
            typesOnly.Items[branch.To] is { SetType.Value.Base: "int" } &&
            Outputs(typesOnly).All(i => i is { Type.Value.Base: "int", Nullable: null }) &&
            !nullsOnly.IsIncomplete && Outputs(nullsOnly).Length == 5 && nullsOnly.Edges.Count == 0 &&
            Outputs(nullsOnly).All(i => i is { Nullable.Value: false, Type: null }),
            "independent projections retain only the branch proof required by the combined type, with no assignment");
        var conversionOnly = await Bind(service, SetGolden, families: ["implicitConversion"]);
        check(conversionOnly.Edges is [{ Kind: "branch" } link] &&
            conversionOnly.Items.Where(i => i.Conversion?.Context == "set").ToArray() is [var change] &&
            change.Scope == conversionOnly.Items[link.To].Scope && change.Span == conversionOnly.Items[link.To].Span &&
            Outputs(conversionOnly).All(i => i.Type is null && i.SetType is null),
            "a set conversion keeps its exact source proof independently of output labels");
        var ordinal = await Bind(service, "INSERT T(a) SELECT TOP (1) 7 AS n ORDER BY 1", families: ["ordinal"]);
        check(ordinal.Edges.Count == 0 && ordinal.Items.Last() is { Kind: "ordinal", Clause: "orderBy" },
            "ordinal labels need no INSERT mapping");
        check(await Bind(service, "SELECT 1 UNION ALL SELECT 2; INSERT T(a) VALUES (3)", families: ["insertTarget"]) is
            { IsIncomplete: false, Items.Count: 4, Edges: [{ Kind: "assigns" }] } &&
            await Bind(service, "INSERT T VALUES (1); INSERT T(a) SELECT 2; SELECT * FROM (SELECT 1 x) d", families: ["setMapping"]) is
            { IsIncomplete: false, Items.Count: 0 }, "unrequested standalone statements add no slots or incomplete reasons");
        var mismatch = await Bind(service, "INSERT T(a) SELECT 1, 2 UNION ALL SELECT 3", families: ["outputType"]);
        check(mismatch.IsIncomplete && mismatch.Edges.Count == 0 && Outputs(mismatch).Length == 3 &&
            Outputs(mismatch).All(i => i.Type?.Value?.Base == "int"), "a width mismatch cannot erase local projection facts");

        var ordered = await Bind(service, "SELECT 1 AS first_name UNION SELECT 2 AS last_name ORDER BY 1",
            families: ["setMapping", "ordinal"]);
        check(ordered.Items.All(item => item.Kind != "ordinal") && ordered.Edges is [{ Kind: "branch" }],
            "a set-wide ORDER BY cannot reference the last branch's output");

        foreach (var empty in new[] { "", "-- no statement", "WITH c AS () SELECT 1 FROM c",
            "INSERT T(a) VALUES ()", "SELECT 1 UNION ALL SELECT", "SELECT 1 UNION ALL SELECT 2 ORDER BY" })
            check(await Bind(service, empty, families: ["outputType", "trace", "ordinal"]) is { Items.Count: 0, Edges.Count: 0 },
                "empty input or an incomplete statement never produces a partial projection");
        const string scoped = "SELECT 4; WITH c AS (SELECT CAST(1 AS smallint) AS n) " +
            "INSERT T(a) SELECT TOP (1) d.n FROM (SELECT n FROM c) d ORDER BY 1; SELECT 9;";
        var at = scoped.IndexOf("d.n", StringComparison.Ordinal);
        var focused = await Bind(service, scoped, families: ["outputType", "ordinal"], focus: new(at, at + 3));
        check(!focused.IsIncomplete && focused.Edges.Count == 0 && Outputs(focused) is
                [{ Type.Value.Base: "smallint" }, { Type.Value.Base: "smallint" }, { Type.Value.Base: "smallint" } final] &&
            focused.Items.Single(i => i.Kind == "ordinal").Output == final.Id,
            "a focused INSERT retains the CTE, derived projection and local sort position with mapping and trace disabled");
        var scopedSet = await Bind(service, "WITH c AS (SELECT 1 AS n) SELECT d.n FROM (SELECT n FROM c) d " +
            "UNION ALL SELECT 2 AS last_value ORDER BY 1", families: ["outputType", "ordinal"]);
        check(scopedSet.Edges is [{ Kind: "branch" } proof] && scopedSet.Items[proof.To].SetType?.Value?.Base == "int" &&
            scopedSet.Items.All(i => i.Kind != "ordinal") &&
            Outputs(scopedSet).Length == 4 && Outputs(scopedSet).All(i => i.Type?.Value?.Base == "int"),
            "a final set-wide sort never uses a branch's local ordinal or hides independent nested types");
        var broken = await Bind(service, "INSERT T(a) SELECT 1 UNION ALL SELECT 2 UNION ALL " +
            "SELECT d.n FROM (SELECT 3 AS n, 4 AS n) d", families: ["insertTarget", "setMapping", "outputType"]);
        check(broken.IsIncomplete && broken.Edges.Count == 0 && Outputs(broken)[0].Type?.Value?.Base == "int",
            "a failed final branch blocks all positional links without erasing earlier input types");

        const string values = "INSERT dbo.[T]]1] ([a]]b], [value]) VALUES (N'🧭', CAST(NULL AS int)),\r\n('x', 8 + 9)";
        var rows = await Bind(service, values, families: ["insertTarget", "trace", "outputType", "nullability"]);
        var scopes = rows.Items.Where(i => i.Parent == 0).ToArray();
        check(rows.Items[0].Destination is ["dbo", "T]1"] && rows.Items[1].Name?.Value == "a]b" &&
            scopes is [{ ValuesRow: 1 }, { ValuesRow: 2 }] &&
            values[scopes[0].Span.Start..scopes[0].Span.End] == "(N'🧭', CAST(NULL AS int))" &&
            Outputs(rows) is [{ Ordinal: 1, Type.Value.Capacity.Size: 2 }, { Ordinal: 2, Nullable.Value: true },
                { Ordinal: 1 }, { Ordinal: 2, Type.Value.Base: "int" }] &&
            rows.Edges.Where(e => e.Kind == "assigns").Select(e => e.To).ToArray() is [1, 2, 1, 2] &&
            rows.Items.Where(i => i.Kind == "expression").Select(i => values[i.Span.Start..i.Span.End]).ToArray() is ["NULL", "8", "9"],
            "VALUES carries one scoped list per row with UTF-16 spans, escaped names and independent operands");

        const string trace = "INSERT dbo.T (total, code) SELECT CAST(s.price * (s.units + 1) AS int) AS cost, s.code FROM dbo.S s";
        var traced = await Bind(service, trace, families: ["trace"]);
        var parts = traced.Items.Where(item => item.Kind == "expression").ToArray();
        var source = traced.Items.Single(i => i.Kind == "source");
        check(!traced.IsIncomplete && trace[source.Span.Start..source.Span.End] == "dbo.S" &&
            parts.Select(i => trace[i.Span.Start..i.Span.End]).ToArray() is ["s.price", "s.units", "1"] &&
            parts.Select(i => i.Name?.Value).ToArray() is ["price", "units", null] &&
            parts.All(i => traced.Edges.Contains(new QueryHintEdge("contributes", i.Id, 4, "syntax"))) &&
            traced.Edges.Where(e => e.From == source.Id).Select(e => e.To).ToArray()
                .SequenceEqual([parts[0].Id, parts[1].Id, 5]) && traced.Edges.Count(e => e.Kind == "assigns") == 2,
            "trace-only follows direct and nested operand ranges to their output and INSERT target, excluding the type name");
        var absolute = await Bind(service, "SELECT s.a + ABS(s.b) FROM dbo.S AS s", families: ["trace"]);
        check(absolute.Items.Count(i => i.Origin is not null) == 2, "T-SQL traces both operands through ABS");
        foreach (var rhs in new[] { "SUM(s.b) OVER ()", "unknown_alias.b" })
        {
            var partial = await Bind(service, $"INSERT dbo.T (x, y) SELECT s.a + {rhs}, s.id FROM dbo.S AS s", families: ["trace"]);
            check(partial.IsIncomplete && partial.Items.All(i => i.Kind != "expression") &&
                partial.Edges.Count(e => e.Kind == "assigns") == 2 &&
                partial.Edges.Where(e => e.Kind == "contributes").ToArray() is [{ From: 6, To: 5 }],
                "T-SQL withholds an incomplete operand list but keeps unrelated trace and target links for " + rhs);
        }
        var local = await Bind(service, "SELECT old.id, t.code FROM old t ORDER BY 2", families: ["ordinal", "trace"]);
        check(local.Items.Any(i => i is { Kind: "ordinal", Output: 2 }) &&
            local.Edges is [{ Kind: "contributes", To: 2 }], "a hidden source name cannot claim an alias's contribution");

        var star = await Bind(service, "INSERT dbo.T (x, y) SELECT 1, 2 UNION ALL SELECT s.*, 3 FROM S s",
            families: ["insertTarget", "setMapping", "trace", "outputType"]);
        check(star.Reasons.Contains("unknownWidth") && star.Edges.All(e => e.Kind == "contributes") &&
            Outputs(star) is [_, _, { Kind: "star", Source: not null }, { Ordinal: null, Type.Value.Base: "int" }],
            "an unresolved wildcard anywhere blocks the whole route but preserves independent source and type facts");

        foreach (var sql in new[]
        {
            "INSERT T (a,b) VALUES (1,2),(3)", "INSERT T (a) SELECT 1, 2",
            "INSERT T (a,b) SELECT 1,2 UNION SELECT 3,4 UNION SELECT 5",
            "INSERT T (a,) SELECT 1", "INSERT T (a, A) SELECT 1,2", "INSERT T (a) VALUES (1),",
            "INSERT T ([bad\u202ename]) VALUES (1)", "INSERT [bad\u202ename] (a) VALUES (1)",
            "INSERT T VALUES (1)", "INSERT T DEFAULT VALUES", "INSERT T (a) EXEC procname",
            "INSERT db..T (a) SELECT 1", "INSERT T (a) SELECT 1 FOR JSON AUTO",
            "INSERT T (a) OUTPUT inserted.a SELECT 1", "SET LANGUAGE British; INSERT T (a) SELECT 1",
            "INSERT T (a) SELECT t.x FROM X t JOIN Y y ON t.id=y.id", "SELECT 1 UNION SELECT 2, 3"
        })
        {
            var bad = await Bind(service, sql, families: ["trace", "insertTarget", "setMapping"]);
            check(bad.IsIncomplete && !bad.Edges.Any(e => e.Kind is "assigns" or "branch"),
                "never publish even a matching prefix for malformed, mismatched or unsupported mappings: " + sql);
        }
        foreach (var family in new[] { "objectKind", "tempReads" })
        {
            const string joined = "SELECT t.x FROM X t JOIN Y y ON t.id=y.id";
            foreach (var prefix in new[] { "INSERT T (a) ", "SELECT 1 UNION ALL ", "SELECT * FROM (SELECT 1 AS x) d UNION ALL " })
            {
                var inspected = await Bind(service, prefix + joined,
                    families: [family, "trace", "insertTarget", "setMapping", "outputType"]);
                check(inspected.IsIncomplete && inspected.Items.Count(i => i.Usage == "read") >= 2 &&
                    inspected.Items.All(i => i.WildcardMatch is null && i.SetType is null) &&
                    inspected.Edges.All(e => e.Kind is not ("assigns" or "branch")),
                    family + " can inspect a joined input without enabling unsupported mappings: " + prefix);
            }
        }
        var wide = string.Join(',', Enumerable.Repeat("1", 1000));
        check(await Bind(service, $"SELECT {wide} UNION ALL SELECT {wide}", families: ["setMapping"]) is
            { Items.Count: 0, Edges.Count: 0, Reasons: ["budget"] }, "graph exhaustion discards every column and edge together");
    }

    private static async Task Scopes(SqlService service, Action<bool, string> check)
    {
        const string sessionSql = "SELECT CAST(7 AS tinyint) AS k, s.n FROM #scratch AS s ORDER BY 1";
        foreach (var extra in new string[][] { [], ["lineage"], ["trace"] })
        {
            var sessionProjection = await Bind(service, sessionSql, families: ["outputType", "ordinal", .. extra]);
            check(Outputs(sessionProjection) is [{ Type.Value.Base: "tinyint" } known, { Type: null }] &&
                sessionProjection.Items.Single(i => i.Kind == "ordinal").Output == known.Id &&
                sessionProjection.Items.All(i => i.Kind != "source" && i.Origin is null && i.Relation is null),
                "an undeclared session table keeps independent T-SQL casts and ordinals without claiming a source");

            var sessionInsert = await Bind(service, "INSERT dbo.T(v) SELECT 7 FROM #scratch", families: ["insertTarget", .. extra]);
            var sessionSet = await Bind(service, "SELECT 7 FROM #scratch UNION ALL SELECT 8", families: ["setMapping", .. extra]);
            check(sessionInsert.Edges is [{ Kind: "assigns" }] && sessionSet.Edges is [{ Kind: "branch" }] &&
                sessionInsert.Items.Concat(sessionSet.Items).All(i => i.Type is null && i.Kind != "source" && i.Origin is null),
                "flat T-SQL INSERT and set arms keep positional routes independently of session metadata and tracing");
            const string sessionArm = "SELECT CAST(7 AS tinyint), s.* FROM #scratch s";
            var child = await Bind(service, "INSERT dst(a,b) " + sessionArm, families: ["outputType", .. extra]);
            check(Outputs(child) is [{ Type.Value.Base: "tinyint", Ordinal: 1 }, { Kind: "star", Source: null, Sources: null }] &&
                child.Items.All(i => i.Kind != "source" && i.Origin is null && i.Relation is null) && child.Projections is null,
                "a T-SQL cast survives an undeclared session wildcard inside an INSERT");
            var sessionStar = await Bind(service, "INSERT dst(a,b) SELECT d.* FROM (SELECT 1 AS x, 2 AS y) d UNION ALL " +
                sessionArm, families: ["outputType", "insertTarget", "setMapping", .. extra]);
            var arm = sessionStar.Items.Single(i => i.SetOperator == "union");
            check(sessionStar.IsIncomplete && sessionStar.Edges.All(e => e.Kind is not ("assigns" or "branch" or "branchByName")) &&
                Outputs(sessionStar).Where(i => i.Scope == arm.Id).ToArray() is
                    [{ Type.Value.Base: "tinyint", Ordinal: 1 }, { Kind: "star", Source: null, Sources: null }] &&
                sessionStar.Items.All(i => i.Scope != arm.Id || i.Kind != "source"),
                "the explicit cast survives but an unresolved T-SQL session star cannot certify a set or INSERT width");
            var sessionCte = await Bind(service, "WITH c AS (SELECT TOP (1) CAST(7 AS tinyint) AS k, s.n " +
                "FROM #scratch AS s ORDER BY 1) SELECT c.k FROM c", families: ["outputType", "nullability", "ordinal", .. extra]);
            check(Outputs(sessionCte) is [{ Type.Value.Base: "tinyint" } cast, { Type: null, Origin: null, Relation: null },
                { Type.Value.Base: "tinyint", Nullable.Value: false }] &&
                sessionCte.Items.Single(i => i.Kind == "ordinal").Output == cast.Id &&
                sessionCte.Items.All(i => i.Kind != "source" || i.DefinitionId is not null),
                "a nested T-SQL cast and ordinal survive an unknown input without linking the session table");
        }
        var droppedSession = await Bind(service, "DROP TABLE IF EXISTS #scratch; " + sessionSql,
            families: ["outputType", "ordinal", "lineage"]);
        check(droppedSession.IsIncomplete && droppedSession.Items.All(i => i.Kind is not ("output" or "ordinal")),
            "a dropped T-SQL table cannot use the undeclared session fallback");

        foreach (var (prefix, source) in new[]
        {
            ("", "(SELECT 1 AS n)"), ("CREATE TABLE #local (n int); ", "#local"),
            ("DECLARE @local TABLE (n int); ", "@local")
        })
        {
            var sql = prefix + $"SELECT d.n FROM dbo.T AS t JOIN {source} AS d ON t.n=d.n ORDER BY 1";
            foreach (var extra in new string[][] { [], ["lineage"], ["trace"] })
            {
                var result = await Bind(service, sql, families: ["outputType", "ordinal", .. extra]);
                check(Outputs(result) is [{ Type.Value.Base: "int" }, { Type.Value.Base: "int" } field] &&
                    result.Items.Single(i => i.Kind == "ordinal").Output == field.Id &&
                    (field.Origin is not null) == (extra.Length != 0) && (extra.Length != 0 || result.Edges.Count == 0),
                    "joined T-SQL local types and positions are independent of tracing and lineage: " + source);
            }
            var positions = await Bind(service, sql, families: ["ordinal"]);
            check(positions.Items.Count(i => i.Kind == "ordinal") == 1 && positions.Items.All(i => i.Type is null),
                "a joined T-SQL local keeps its ordinal without requesting types: " + source);
        }
        foreach (var extra in new string[][] { [], ["lineage"], ["trace"] })
        {
            var comma = await Bind(service, "WITH c AS (SELECT 1 AS n) SELECT c.n FROM c, dbo.T AS t ORDER BY 1",
                families: ["outputType", "ordinal", .. extra]);
            check(Outputs(comma) is [{ Type.Value.Base: "int" }, { Type.Value.Base: "int" } projected] &&
                comma.Items.Single(i => i.Kind == "ordinal").Output == projected.Id,
                "comma-joined CTE types and ordinals are independent of tracing");
        }
        const string plainJoin = "SELECT 1 AS x, b.n FROM dbo.A a LEFT JOIN dbo.B b ON a.n=b.n ORDER BY 1";
        foreach (var prefix in new[] { "", "CREATE TABLE #spare (n int); " })
        foreach (var extra in new string[][] { [], ["trace"], ["lineage"], ["insertTarget"], ["setMapping"] })
        {
            var ordinary = await Bind(service, prefix + plainJoin, families: ["outputType", "nullability", "ordinal", .. extra]);
            check(Outputs(ordinary).TakeLast(2).ToArray() is
                [{ Type.Value.Base: "int", Nullable.Value: false } literal, { Type: null, Nullable: null }] &&
                ordinary.Items.Single(i => i.Kind == "ordinal").Output == literal.Id,
                "a T-SQL join keeps independent literal and ordinal hints without guessing a column type or nullability");
        }

        const string joinedBody = "SELECT 1 AS x FROM dbo.A a JOIN dbo.B b ON a.id=b.id";
        foreach (var body in new[] { joinedBody, $"SELECT d.x FROM ({joinedBody}) d" })
        {
            var prefix = $"WITH c AS ({body}) ";
            foreach (var extra in new string[][] { [], ["ordinal"], ["lineage"] })
            {
                var insert = await Bind(service, prefix + "INSERT dbo.T(x) SELECT x FROM c", families: ["insertTarget", .. extra]);
                var union = await Bind(service, prefix + "SELECT x FROM c UNION ALL SELECT 2", families: ["setMapping", .. extra]);
                check(insert.Edges.Count(e => e.Kind == "assigns") == 1 && union.Edges.Count(e => e.Kind == "branch") == 1,
                    "joined local inputs keep INSERT and set mappings independently of projection and tracing requests");
            }
        }
        foreach (var sql in new[] { $"WITH c AS ({joinedBody}) SELECT c.x FROM c", $"SELECT c.x FROM ({joinedBody}) c" })
        {
            var joinedTypes = await Bind(service, sql, families: ["outputType"]);
            check(joinedTypes.Edges.Count == 0 && Outputs(joinedTypes) is
                [{ Type.Value.Base: "int" }, { Type.Value.Base: "int" }],
                "a join inside a local projection keeps the literal and inherited type without lineage");
        }
        var outerJoin = await Bind(service, "WITH c AS (SELECT 1 AS x) SELECT c.x FROM dbo.A a LEFT JOIN c ON a.id=c.x ORDER BY 1",
            families: ["outputType", "nullability", "ordinal"]);
        check(outerJoin.Edges.Count == 0 && Outputs(outerJoin) is
            [{ Type.Value.Base: "int", Nullable.Value: false }, { Type.Value.Base: "int", Nullable.Value: true, NullExtended: true } joinedColumn] &&
            outerJoin.Items.Single(i => i.Kind == "ordinal").Output == joinedColumn.Id,
            "a joined CTE keeps the type and ordinal and exposes null extension on the optional side");

        const string chain = "WITH c(gross, tax) AS (SELECT o.Amount, o.Tax FROM dbo.Orders o), n AS " +
            "(SELECT c.gross - c.tax AS net FROM c) SELECT n.net AS total FROM n ORDER BY 1";
        foreach (var family in new[] { "lineage", "trace" })
        {
            var graph = await Bind(service, chain, families: [family, "ordinal"]);
            var output = Outputs(graph);
            var operands = graph.Items.Where(i => i.Kind == "expression").ToArray();
            check(!graph.IsIncomplete && output is [
                { Name.Value: "gross", Origin: ["dbo", "Orders", "Amount"], Qualifier: "o" },
                { Name.Value: "tax", Origin: ["dbo", "Orders", "Tax"] },
                { Name.Value: "net", Origin: null }, { Name.Value: "total", Origin: ["n", "net"] }] &&
                operands is [{ Origin: ["c", "gross"] }, { Origin: ["c", "tax"] }] &&
                graph.Items.Single(i => i.Kind == "ordinal").Output == output[3].Id &&
                graph.Items.Count(i => i.DeclarationKind == "cte" && i.Identifier is not null) == 2 &&
                graph.Edges.Contains(new("contributes", output[0].Id, operands[0].Id, "syntax")) &&
                graph.Edges.Contains(new("contributes", operands[1].Id, output[2].Id, "syntax")) &&
                graph.Edges.Contains(new("contributes", output[2].Id, output[3].Id, "syntax")) &&
                graph.Edges.Contains(new("contributes", output[3].Relation!.Value, output[3].Id, "syntax")),
                family + " resolves CTE renames, multi-input expressions and final ordinals independently");
        }

        var derived = await Bind(service, "SELECT d.code FROM (SELECT CAST(5 AS tinyint) AS old_name) AS d(code)",
            families: ["trace", "outputType", "nullability"]);
        check(Outputs(derived) is [{ Name.Value: "code" }, { Origin: ["d", "code"], Type.Value.Base: "tinyint", Nullable.Value: false }] &&
            derived.Items.Single(i => i.DeclarationKind == "derived").Declaration == "d",
            "a derived column list renames the public field and retains a proven non-null literal cast");
        const string collated = "t.name COLLATE Latin1_General_CI_AS";
        foreach (var sql in new[]
        {
            $"SELECT d.name FROM (SELECT {collated} FROM dbo.T t) d",
            $"WITH d AS (SELECT {collated} FROM dbo.T t) SELECT d.name FROM d"
        })
        {
            var unnamed = await Bind(service, sql, families: ["lineage"]);
            check(unnamed.IsIncomplete && Outputs(unnamed) is [{ Name: null, Origin: ["dbo", "T", "name"] }] &&
                unnamed.Items.All(i => i.DefinitionId is null),
                "COLLATE preserves operand lineage without creating an implicit local column name");
        }
        foreach (var sql in new[]
        {
            $"SELECT d.n FROM (SELECT {collated} AS n FROM dbo.T t) d",
            $"SELECT d.n FROM (SELECT {collated} FROM dbo.T t) d(n)",
            $"WITH d(n) AS (SELECT {collated} FROM dbo.T t) SELECT d.n FROM d"
        })
        {
            var named = await Bind(service, sql, families: ["trace"]);
            check(Outputs(named) is [{ Name.Value: "n", Origin: ["dbo", "T", "name"] } inner, { Origin: ["d", "n"] } outer] &&
                named.Edges.Contains(new("contributes", inner.Id, outer.Id, "syntax")),
                "an explicit alias or local column list names a collated expression for downstream reads");
        }
        var joined = await Bind(service, "WITH c AS (SELECT 1 AS x) SELECT a.x + b.x AS sum_x, x FROM c a JOIN c b ON a.x=b.x",
            families: ["lineage"]);
        var refs = joined.Items.Where(i => i.Usage == "read").ToArray();
        check(refs.Length == 2 && refs[0].DefinitionId == refs[1].DefinitionId &&
            joined.Items.Where(i => i.Kind == "expression").Select(i => i.Relation).SequenceEqual(refs.Select(i => (int?)i.Id)) &&
            Outputs(joined)[^1].Origin is null && joined.Reasons.Contains("unresolved"),
            "use aliases to distinguish repeated CTE uses and suppress an ambiguous unqualified expression");

        const string create = "CREATE TABLE #t (a int, b nvarchar(7)); INSERT #t(a,b) VALUES(1,N'private'); SELECT b FROM #t;\nGO\n" +
            "SELECT a FROM #t; DROP TABLE #t; CREATE TABLE #t(a tinyint); SELECT a FROM #t;";
        var temps = await Bind(service, create, families: ["lineage", "outputType"]);
        var definitions = temps.Items.Where(i => i.DeclarationKind == "temp").ToArray();
        var reads = temps.Items.Where(i => i.Usage == "read").ToArray();
        check(definitions.Length == 2 && reads.Select(i => i.DefinitionId).SequenceEqual(new int?[] { definitions[0].Id, definitions[0].Id, definitions[1].Id }) &&
            temps.Items.Single(i => i.Usage == "write").DefinitionId == definitions[0].Id &&
            Outputs(temps).Where(i => i.Origin is not null).ToArray() is [
                { Type.Value.Capacity.Size: 7 }, { Type.Value.Base: "int" }, { Type.Value.Base: "tinyint" }] &&
            !JsonSerializer.Serialize(temps, Wire).Contains("private", StringComparison.Ordinal),
            "temporary tables survive GO, rebind only after DROP and never expose inserted values");

        var variables = await Bind(service, "DECLARE @t TABLE (x int); INSERT @t(x) VALUES (7); SELECT x FROM @t;\nGO\nSELECT x FROM @t;",
            families: ["trace", "outputType"]);
        check(variables.Items.Count(i => i.DeclarationKind == "tableVariable") == 1 && variables.Items.Count(i => i.Usage == "read") == 1 &&
            variables.Items.Count(i => i.Usage == "write") == 1 && variables.Reasons.Contains("unresolved"), "table variables expire at GO");
        var into = await Bind(service, "SELECT CAST(4 AS smallint) AS c INTO #x; SELECT c FROM #x", families: ["trace", "outputType"]);
        check(Outputs(into) is [{ Type.Value.Base: "smallint" }, { Type.Value.Base: "smallint", Origin: ["#x", "c"] }] &&
            into.Edges.Contains(new("contributes", Outputs(into)[0].Id, Outputs(into)[1].Id, "syntax")), "SELECT INTO records a verified script-local output and later read");
        foreach (var family in new[] { "trace", "lineage" })
        {
            foreach (var tail in new[] { "missing.b", "dbo.fn(o.b)", "@unknown", "(SELECT b FROM another)" })
            {
                var partial = await Bind(service, $"WITH c AS (SELECT o.a + {tail} AS bad, o.b AS good FROM Orders o) " +
                    "SELECT c.bad + c.good AS still_bad, c.good FROM c", families: [family]);
                var projected = Outputs(partial);
                check(partial.IsIncomplete && projected.Length == 4 &&
                    !partial.Items.Any(i => i.Kind == "expression") && partial.Edges.Count == 3 &&
                    partial.Edges.All(e => e.To == projected[1].Id || e.To == projected[3].Id),
                    "discard the whole failed expression and its dependants without suppressing siblings: " + tail);
            }
        }
        var distinct = await Bind(service, "DECLARE @n int = 4; WITH c AS (SELECT 1 AS [r\u00e9sum\u00e9]) " +
            "SELECT [resume], @\u0144, [r\u00e9sum\u00e9], @n FROM c", families: ["lineage", "outputType"]);
        check(Outputs(distinct) is [_, { Type: null, Origin: null }, { Type: null, SourceFree: null },
                { Type.Value.Base: "int", Origin: ["c", "r\u00e9sum\u00e9"] }, { Type.Value.Base: "int", SourceFree: true }],
            "a collation collision cannot prove a local column or a source-free variable without exact spelling");
        var free = await Bind(service, "DECLARE @n int = 4; SELECT @n, 5, t.a + @n + 1 FROM T t; " +
            "SET @n = (SELECT a FROM T); SELECT a + @n FROM T;", families: ["lineage"]);
        check(free.IsIncomplete && free.Items.Count(i => i.SourceFree == true) == 4 &&
            free.Items.Count(i => i.Kind == "expression") == 3 && free.Items.Where(i => i.SourceFree == true).All(i => i.Origin is null),
            "source-free literals and local leaves never survive an unknown assignment or a failed sibling");
        foreach (var assignment in new[] { "SELECT @n=t.n FROM dbo.T t", "SELECT @N=t.n FROM dbo.T t", "SET @N=(SELECT n FROM dbo.T)",
            "UPDATE dbo.T SET @n=n",
            "SELECT @ń=t.n FROM dbo.T t", "SET @ｎ=(SELECT n FROM dbo.T)" })
        {
            var script = "DECLARE @n int=0; " + assignment + "; SELECT a.x+@n AS total, a.y FROM dbo.A a";
            var start = script.LastIndexOf("SELECT", StringComparison.Ordinal);
            foreach (var focus in new QueryHintSpan?[] { null, new(start, start + 6) })
            {
                var assigned = await Bind(service, script, families: ["lineage"], focus: focus);
                check(assigned.IsIncomplete && assigned.Items.All(i => i.Kind != "expression" && i.SourceFree is null) &&
                    assigned.Edges is [{ Kind: "contributes" } e] && assigned.Items[e.To].Name?.Value == "y",
                    "a possible variable write invalidates source-free proof even outside focus: " + assignment);
            }
        }
        var changed = await Bind(service, "SELECT a INTO #t FROM dbo.Original; SELECT a FROM #t; " +
            "INSERT #t(a) SELECT b FROM dbo.Added; SELECT a FROM #t;", families: ["trace"]);
        var values = Outputs(changed);
        check(changed.Edges.Contains(new("contributes", values[0].Id, values[1].Id, "syntax")) &&
            !changed.Edges.Any(e => e.From == values[0].Id && e.To == values[^1].Id) &&
            changed.Edges.Any(e => e.From == values[^1].Relation && e.To == values[^1].Id),
            "a later insert stops lineage at the temporary table rather than claiming only its original rows");
        foreach (var tempWrite in new[] { "UPDATE t SET a = 1 FROM #t t", "DELETE FROM #t", "DELETE dbo.T OUTPUT deleted.a INTO #t" })
        {
            var flow = await Bind(service, "SELECT a INTO #t FROM dbo.Original; " + tempWrite + "; SELECT a FROM #t;", families: ["trace"]);
            var columns = Outputs(flow);
            check(columns.Length == 2 && !flow.Edges.Any(e => e.From == columns[0].Id && e.To == columns[1].Id),
                "a write invalidates prior temporary-table provenance: " + tempWrite);
        }
        foreach (var writtenAs in new[] { "#resume", "#Ｒésumé", "#re\u0301sume\u0301" })
        {
            var changedName = await Bind(service, "SELECT a INTO [#Résumé] FROM dbo.Original; INSERT [" + writtenAs +
                "](a) SELECT b FROM dbo.Added; SELECT a AS result FROM [#Résumé]", families: ["lineage"]);
            var result = Outputs(changedName)[^1];
            check(result.Name?.Value == "result" && changedName.Edges.Where(e => e.To == result.Id).ToArray() is [var read] &&
                read.From == result.Relation && changedName.Items[read.From].Usage == "read",
                "a possible write through a collation variant ends the original row lineage");
        }
        foreach (var kana in new[] { "#ア", "#ｱ" })
        {
            var sql = $"SELECT a INTO [#あ] FROM dbo.Original; INSERT [{kana}](a) SELECT b FROM dbo.Added; SELECT a AS x FROM [#あ]";
            var last = sql.LastIndexOf("SELECT", StringComparison.Ordinal);
            var update = await Bind(service, sql, families: ["lineage"], focus: new(last, last + 6));
            var result = Outputs(update)[^1];
            check(result.Name?.Value == "x" && update.Edges.Where(e => e.To == result.Id).ToArray() is [var read] &&
                read.From == result.Relation && update.Items[read.From].Usage == "read",
                "a write through a kana variant outside the focus can change the rows of the temporary table");
        }
        foreach (var insert in new[] {
            "INSERT dbo.Dest(a) OUTPUT inserted.a INTO #t(a) SELECT b FROM dbo.Added",
            "WITH w AS (SELECT a FROM #t) INSERT w(a) SELECT b FROM dbo.Added",
            "INSERT tempdb..#t(a) SELECT b FROM dbo.Added"
        })
        {
            var script = "SELECT CAST(a AS int) AS a INTO #t FROM dbo.Original; " + insert + "; SELECT a AS result FROM #t";
            var at = script.LastIndexOf("SELECT", StringComparison.Ordinal);
            foreach (var focus in new QueryHintSpan?[] { null, new(at, at + 6) })
            {
                var updated = await Bind(service, script, families: ["lineage", "outputType"], focus: focus);
                var result = Outputs(updated)[^1];
                check(result is { Name.Value: "result", Type.Value.Base: "int", Origin: ["#t", "a"] } &&
                    updated.Edges.Where(e => e.To == result.Id).ToArray() is [{ Kind: "contributes" } read] &&
                    read.From == result.Relation && updated.Items[read.From].Usage == "read",
                    "even out-of-focus writes preserve the temp shape but stop prior row provenance: " + insert);
            }
        }
        foreach (var family in new[] { "insertTarget", "trace" })
        foreach (var columns in new[] { "(a)", "" })
        {
            var shadow = await Bind(service, "CREATE TABLE #t(a int); WITH [#t] AS (SELECT a FROM dbo.Other) " +
                $"INSERT [#t]{columns} SELECT 1", families: ["lineage", family]);
            var expected = columns.Length == 0 ? 0 : 1;
            check(shadow.Items.Any(i => i.DeclarationKind == "temp") && shadow.Items.Any(i => i.DeclarationKind == "cte") &&
                shadow.Items.All(i => i.Usage != "write" && i.Implicit is null) &&
                shadow.Items.Count(i => i.Kind == "target") == expected && shadow.Edges.Count(e => e.Kind == "assigns") == expected,
                "a CTE shadowing a temporary table keeps only explicit target mappings with " + family);
        }
        foreach (var family in new[] { "lineage", "trace" })
        foreach (var prefix in new[] { "CREATE TABLE #t(a int); INSERT #t", "DECLARE @v TABLE (a int); INSERT @v" })
        foreach (var source in new[] { "SELECT COUNT(*) FROM dbo.T GROUP BY ROLLUP(k)", "SELECT * FROM dbo.T" })
        {
            var localWrite = await Bind(service, prefix + " " + source, families: [family]);
            check(localWrite.Items.Count(i => i.Usage == "write") == 1 && !localWrite.Edges.Any(e => e.Kind == "assigns"),
                "retain exactly one proven local write without guessing omitted column assignments: " + family + " " + prefix + " " + source);
        }
        foreach (var prefix in new[] { "CREATE TABLE #t(a int); INSERT #t", "DECLARE @v TABLE (a int); INSERT @v" })
        {
            var mappedGroup = await Bind(service, prefix + " SELECT COUNT(*) FROM dbo.T GROUP BY k", families: ["trace"]);
            check(mappedGroup.Items.Count(i => i.Usage == "write") == 1 && mappedGroup.Edges.Count(i => i.Kind == "assigns") == 1 &&
                mappedGroup.Items.Any(i => i is { Kind: "target", Name.Value: "a", Implicit: true }),
                "a supported grouping preserves the single declared destination and one local write");
        }
        foreach (var prefix in new[] { "CREATE TABLE #t(a int NULL); INSERT #t", "DECLARE @v TABLE (a int NULL); INSERT @v" })
        foreach (var request in new string[][] { ["lineage"], ["trace"], ["lineage", "insertTarget"], ["tempWrites"], ["tempWrites", "trace"] })
        {
            var defaultWrite = await Bind(service, prefix + " DEFAULT VALUES", families: request);
            check(defaultWrite.Items.Count(i => i.Usage == "write") == 1 && defaultWrite.Items.All(i => i.Implicit is null) &&
                defaultWrite.Edges.All(e => e.Kind != "assigns"), "DEFAULT VALUES proves a local write without an assignment list");
        }
        var unmapped = await Bind(service, "CREATE TABLE #t(a int); INSERT #t(a) VALUES(1)", families: ["lineage"]);
        check(unmapped.Items.Any(i => i.Usage == "write") && unmapped.Edges.Count == 0,
            "a lineage request retains local writes without enabling VALUES assignments");
        var missing = await Bind(service, "WITH c AS (SELECT 1 AS x) SELECT c.x + c.missing FROM c", families: ["lineage"]);
        check(missing.IsIncomplete && missing.Edges.Count == 0, "a missing local column invalidates a resolved sibling operand");
        var independent = await Bind(service, "WITH c AS (SELECT CAST(dbo.Udf(1) AS int) AS x) SELECT x FROM c",
            families: ["trace", "outputType"]);
        check(independent.IsIncomplete && independent.Edges.Count == 0 && Outputs(independent)[^1].Type?.Value?.Base == "int",
            "an unsupported operand cannot erase a separate explicit CAST type");
        var correlated = await Bind(service, "SELECT (SELECT o.Id) AS k, (SELECT o.Id FROM Other o) AS unknown_value FROM dbo.Orders o",
            families: ["lineage"]);
        check(correlated.Items.Where(i => i.Origin is not null).ToArray() is [{ Origin: ["dbo", "Orders", "Id"] }],
            "a nearer relation in a scalar subquery prevents accidental capture of the outer alias");
        foreach (var family in new[] { "lineage", "trace" })
        foreach (var apply in new[] { "CROSS APPLY", "OUTER APPLY" })
        {
            var lateral = await Bind(service, $"SELECT d.alias_n, d.mix_n, d.id FROM (SELECT 42 AS secret_outer_n) l {apply} " +
                "(SELECT TOP (1) secret_outer_n AS alias_n, o.object_id + secret_outer_n AS mix_n, o.object_id AS id FROM sys.objects o) d",
                families: [family]);
            check(lateral.Reasons.Contains("unresolved") && Outputs(lateral) is [
                _, { Origin: null }, { Origin: null }, { Origin: ["sys", "objects", "object_id"] } proven,
                { Origin: null }, { Origin: null }, { Origin: ["d", "id"] } result] &&
                lateral.Items.All(i => i.Kind != "expression") && lateral.Edges.Count == 3 &&
                lateral.Edges.Contains(new("contributes", proven.Id, result.Id, "syntax")),
                $"{family} withholds bare outer columns and their mixed expressions but keeps qualified paths under {apply}");
        }
        var nestedApply = await Bind(service, "SELECT d.n FROM (SELECT 1 AS outer_n) l CROSS APPLY " +
            "(SELECT s.n FROM (SELECT outer_n AS n FROM sys.objects) s) d", families: ["trace"]);
        check(nestedApply.IsIncomplete && nestedApply.Edges.Count == 0 && nestedApply.Items.All(i => i.Origin is null),
            "a nested derived table cannot turn a possible outer APPLY column into a physical origin");
        var localApply = await Bind(service, "SELECT d.x FROM (SELECT object_id AS n FROM sys.objects) l CROSS APPLY " +
            "(SELECT n AS x FROM (SELECT 1 AS n) q) d", families: ["lineage"]);
        check(!localApply.IsIncomplete && Outputs(localApply) is [
            { Origin: ["sys", "objects", "object_id"] }, _, { Origin: ["q", "n"] }, { Origin: ["d", "x"] }],
            "APPLY preserves a bare column on the left and a proven local field shadowing it on the right");
        foreach (var filter in new[] { "WHERE EXISTS (SELECT 1 FROM dbo.Flags)", "HAVING EXISTS (SELECT 1 FROM dbo.Flags)" })
        {
            var filtered = await Bind(service, $"SELECT (SELECT o.Id) AS plain, (SELECT o.Id {filter}) AS uncertain FROM dbo.Orders o",
                families: ["lineage"]);
            check(filtered.Items.Where(i => i.Origin is not null).ToArray() is [{ Origin: ["dbo", "Orders", "Id"] }] &&
                filtered.IsIncomplete, "only an unfiltered correlated scalar has a single proven input");
        }
        var write = await Bind(service, "DECLARE @v TABLE (x int); INSERT @v VALUES (2); INSERT dbo.T(x) SELECT x FROM @v;",
            families: ["trace"]);
        check(write.Items.Count(i => i.Usage == "write") == 1 && write.Edges.Count(e => e.Kind == "assigns") == 2 &&
            write.Items.Any(i => i is { Kind: "target", Implicit: true, Name.Value: "x" }),
            "a declared plain target and a later explicit write each contribute their own assignment edge");
        var nested = await Bind(service, "WITH c AS (SELECT 1 AS a) INSERT dbo.T(b) SELECT d.x FROM (SELECT a AS x FROM c) d;",
            families: ["trace"]);
        check(nested.Edges.Count(e => e.Kind == "assigns") == 1 && nested.Edges.Count(e => e.Kind == "contributes" && nested.Items[e.From].Kind == "output") == 2 &&
            nested.Edges.Count(e => e.Kind == "contributes" && nested.Items[e.From].Kind == "source") == 2,
            "an INSERT follows the final SELECT past CTE and derived declarations");
        foreach (var bad in new[]
        {
            "WITH c AS (SELECT x FROM c) SELECT x FROM c",
            "WITH c AS (SELECT 1 AS x UNION ALL SELECT x FROM c) SELECT x FROM c",
            "WITH c AS (SELECT x FROM d), d AS (SELECT 1 AS x) SELECT x FROM c",
            "WITH c AS (SELECT 1 AS x, 2 AS X) SELECT x FROM c",
            "WITH c(x,y) AS (SELECT 1) SELECT x FROM c",
            "WITH c AS (SELECT 1 AS x) SELECT c.y FROM c", "SELECT x FROM (SELECT 1) d",
            "CREATE TABLE #x(i int); DROP TABLE #x; SELECT i FROM #x",
            "CREATE TABLE #x(i int); CREATE TABLE #x(i bit); SELECT i FROM #x",
            "DECLARE @x int; DECLARE @x TABLE(i int); SELECT i FROM @x",
            "DECLARE @x TABLE(i int); DECLARE @x int; SELECT i FROM @x"
        })
        {
            var omitted = await Bind(service, bad, families: ["lineage"]);
            check(omitted.IsIncomplete && !omitted.Items.Any(i => i.Origin is not null), "never invent a local source: " + bad);
        }
        var deep = Enumerable.Range(0, 18).Aggregate("SELECT 1 AS x", (inner, _) => $"SELECT x FROM ({inner}) AS derived");
        check((await Bind(service, deep, families: ["lineage"])).IsIncomplete, "hostile nesting is bounded");
    }

    private static async Task InlineJoins(SqlService service, Action<bool, string> check)
    {
        const string rows = "(VALUES (1, N'A'), (2, N'Long'), (3, NULL)) AS v(id, label)";
        const string query = "SELECT d.n, v.id, v.label, 42 AS answer FROM (SELECT 1 AS n) d CROSS JOIN " + rows + " ORDER BY 2";
        foreach (var extra in new string[][] { [], ["lineage"], ["trace", "starCount", "objectKind"] })
        {
            var result = await Bind(service, query, families: ["outputType", "nullability", "ordinal", .. extra]);
            var output = result.Items.Where(i => i.Scope == 0 && i.Kind == "output").ToArray();
            check(output is [{ Type.Value.Base: "int" }, { Type.Value.Base: "int", Nullable.Value: false } id,
                { Type.Value: { Base: "nvarchar", Capacity.Size: 4 }, Nullable.Value: true }, { Type.Value.Base: "int" }] &&
                result.Items.Single(i => i.Kind == "ordinal").Output == id.Id &&
                query[id.Span.Start..id.Span.End] == "v.id" && (id.Origin is not null) == (extra.Length > 0),
                "CROSS JOIN VALUES retains both inputs, the common type of all rows, and outer sort positions");
        }
        foreach (var join in new[] { "LEFT JOIN ", "FULL JOIN ", "OUTER APPLY " })
        {
            var sql = "SELECT v.id FROM (SELECT 1 AS n) d " + join + rows + (join == "OUTER APPLY " ? "" : " ON d.n = v.id");
            check(Outputs(await Bind(service, sql))[^1] is { Type.Value.Base: "int", Nullable.Value: true, NullExtended: true },
                join + "null-extends the optional inline rows");
        }
        foreach (var sql in new[]
        {
            "SELECT id FROM " + rows, "SELECT v.id FROM dbo.T t, " + rows,
            "SELECT a.id FROM (SELECT v.id FROM " + rows + ") a",
            "SELECT v.id FROM ((SELECT 1 AS n) d INNER JOIN " + rows + " ON d.n = v.id)",
            "SELECT d.id FROM ((SELECT 1 AS id)) d",
            "SELECT v.id FROM (SELECT 1 AS k) a CROSS APPLY (VALUES (a.k)) v(id)"
        })
            check(Outputs(await Bind(service, sql))[^1] is { Name.Value: "id", Type.Value.Base: "int" },
                "a named inline source retains the field in " + sql);
        var star = await Bind(service, "SELECT v.*, 1 FROM " + rows, families: ["starAction", "outputType"]);
        check(star.Items.Where(i => i.Scope == 0).ToArray() is [{ Kind: "star", Source: not null },
            { Type.Value.Base: "int", Ordinal: null }, { Local: true }], "an inline wildcard keeps the following ordinal unknown");
        check((await Bind(service, "SELECT v.* FROM " + rows, families: ["starCount"])).Items is
            [_, { Source: 2 }, { Local: true } local] && local.Span.End - local.Span.Start == rows.Length,
            "a standalone inline wildcard has the exact source span without analyzing cell expressions");
        foreach (var bad in new[] { "(VALUES (1), (2, 3)) v(id)", "(VALUES (1)) v(id, x)", "(VALUES (1, 2)) v(id, ID)" })
        {
            var result = await Bind(service, "SELECT v.*, v.id FROM " + bad, families: ["starCount", "outputType", "trace"]);
            check(result.IsIncomplete && result.Items.All(i => i.Type is null && i.Origin is null && i.Source is null && i.Sources is null),
                "a malformed constructor cannot prove a column or wildcard for " + bad);
        }
        foreach (var opaque in new[] { "dbo.Split('a') AS f", "OPENJSON('[1]') f", "(SELECT * FROM dbo.Unknown) f",
            "(SELECT 1 AS n UNION ALL SELECT 2) f" })
        {
            var result = await Bind(service, "SELECT v.id, 7, f.mystery FROM " + rows + " CROSS JOIN " + opaque,
                families: ["outputType", "lineage"]);
            check(result.Items.Where(i => i.Kind == "output" && i.Scope == 0).ToArray() is
                [{ Type.Value.Base: "int" }, { Type.Value.Base: "int" }, { Type: null, Origin: null }],
                "an opaque joined source cannot erase independent facts or supply unknown fields for " + opaque);
        }
        foreach (var source in new[] { "STRING_SPLIT('a,b', ',')", "OPENJSON(N'[1]')", "dbo.Split('a')" })
        {
            var result = await Bind(service, "SELECT v.id, 7, id FROM " + rows + " CROSS APPLY " + source,
                families: ["outputType", "lineage"]);
            check(result.Items.Where(i => i.Kind == "output" && i.Scope == 0).ToArray() is
                [{ Type.Value.Base: "int" }, { Type.Value.Base: "int" }, { Type: null, Origin: null }],
                "an unaliased function must still participate in ambiguity checks for " + source);
        }
        var apply = await Bind(service, "SELECT v.id FROM (SELECT 1 AS k) a CROSS APPLY (VALUES (a.k), (2)) v(id)",
            families: ["trace", "outputType"]);
        check(apply.IsIncomplete && Outputs(apply)[^1] is { Type.Value.Base: "int", Origin: null } && apply.Edges.Count == 0,
            "a correlated VALUES expression cannot claim a complete literal trace");
        var split = await Bind(service, "SELECT v.id FROM (SELECT 1 AS k) a, (SELECT 2 AS k) b CROSS APPLY (VALUES (a.k)) v(id)");
        check(Outputs(split)[^1].Type is null, "APPLY cannot see a separate comma input as its left side");
        foreach (var prefix in new[] { "SELECT 1 UNION ALL ", "INSERT dst(x) " })
        {
            var result = await Bind(service, prefix + "SELECT v.id FROM dbo.T t CROSS JOIN " + rows,
                families: ["outputType", "insertTarget", "setMapping"]);
            check(Outputs(result)[^1] is { Name.Value: "id", Type.Value.Base: "int" } && result.IsIncomplete &&
                result.Edges.Count == 0 && result.Items.All(i => i.SetType is null),
                "a joined arm keeps its own outputs without enabling unproven mappings in " + prefix);
        }
    }

    private static async Task Inspection(SqlService service, Action<bool, string> check)
    {
        const string cte = "WITH c (n, v) AS (SELECT CAST(1 AS tinyint), 'x')\r\nSELECT a.n FROM c a JOIN c b ON a.n=b.n";
        foreach (var family in new[] { "cteColumns", "cteReferences", "cteSchema" })
        {
            var result = await Bind(service, cte, families: [family]);
            var owner = result.Items.Single(i => i.DeclarationKind == "cte");
            var outputs = result.Items.Where(i => i.Kind == "output" && i.Scope == owner.Id).ToArray();
            check((owner.ColumnsComplete == true) == (family != "cteReferences") &&
                (owner.ReferencesComplete == true) == (family == "cteReferences") &&
                outputs is [{ Name.Value: "n", Ordinal: 1 }, { Name.Value: "v", Ordinal: 2 }] &&
                (outputs[0].Type?.Value?.Base == "tinyint") == (family == "cteSchema") &&
                result.Items.Count(i => i.DefinitionId == owner.Id && i.Usage == "read" && cte[i.Span.Start..i.Span.End] == "c") == 2,
                $"T-SQL {family} independently certifies the explicit schema or the complete reference list");
        }
        const string union = "WITH c AS (SELECT 1 AS x) SELECT x FROM c UNION ALL SELECT 2";
        var schemaOnly = await Bind(service, union, families: ["cteSchema"]);
        check(schemaOnly.Items.Any(i => i is { DeclarationKind: "cte", ColumnsComplete: true }) &&
            schemaOnly.Items.Any(i => i is { Name.Value: "x", Type.Value.Base: "int" }) &&
            schemaOnly.Items.All(i => i.SetType is null) && schemaOnly.Items.Count(i => i.Type is not null) == 1 &&
            (await Bind(service, union, families: ["cteSchema", "setMapping"])).Items.Any(i => i.SetType?.Value?.Base == "int"),
            "T-SQL schema inspection withholds unrelated projection and common set types");
        var declared = await Bind(service, "DECLARE @v TABLE (n int NOT NULL); SELECT n FROM @v",
            families: ["tempSchema", "nullability"]);
        check(Outputs(declared) is [{ Form: null, Nullable: null, Type.Value.Base: "int" },
            { Form: "column", Nullable.Value: false, Type: null }],
            "a schema publishes the declared type while nullability stays on the expression reading it");
        foreach (var family in new[] { "implicitConversion", "narrowing" })
        {
            var mixed = await Bind(service, "DECLARE @t TABLE (id tinyint); WITH c AS (SELECT CAST(1 AS bigint) AS id) INSERT @t(id) SELECT * FROM c",
                families: [family, "cteReferences", "tempWrites"]);
            var owner = mixed.Items.Single(i => i.DeclarationKind == "cte");
            check(owner.ReferencesComplete == true && mixed.Items.Count(i => i.DefinitionId == owner.Id && i.Usage == "read") == 1 &&
                mixed.Items.Single(i => i.Kind == "output" && i.Scope == owner.Id).Type?.Value?.Base == "bigint" &&
                mixed.Items.Single(i => i.Kind == "target").Type?.Value?.Base == "tinyint" &&
                mixed.Items.Single(i => i.Kind == "star").Source is { } src && mixed.Items[src].Local == true &&
                mixed.Items.Count(i => i.Usage == "write") == 1,
                family + " preserves a typed local wildcard without counting its read twice");
        }
        var gap = await Bind(service, "WITH c AS (SELECT * FROM t) SELECT * FROM c", families: ["cteColumns", "cteReferences"]);
        check(gap.Items.Single(i => i.DeclarationKind == "cte") is { ColumnsComplete: null, ReferencesComplete: true },
            "a wildcard leaves a referenceable CTE without a proven column count");
        var missing = await Bind(service, "WITH c AS (SELECT 1 AS x) SELECT x FROM c WHERE EXISTS (SELECT x FROM c)",
            families: ["cteColumns", "cteReferences"]);
        check(missing.Reasons.Contains("unresolved") &&
            missing.Items.Single(i => i.DeclarationKind == "cte") is { ColumnsComplete: true, ReferencesComplete: null },
            "a hidden predicate use never becomes a misleading partial reference count");

        const string temps = "CREATE TABLE #t (id int); INSERT #t VALUES (1); SELECT id FROM #t; DROP TABLE #t; " +
            "SELECT 'abc' AS label INTO #t; SELECT label FROM #t; DECLARE @v TABLE (n int); INSERT @v(n) VALUES (4); SELECT n FROM @v";
        foreach (var family in new[] { "tempReads", "tempWrites", "tempColumns", "tempSchema" })
        {
            var result = await Bind(service, temps, families: [family]);
            var definitions = result.Items.Where(i => i.DeclarationKind is "temp" or "tableVariable").ToArray();
            check(definitions.Length == 3 && definitions.All(i => (i.ColumnsComplete == true) == (family is "tempColumns" or "tempSchema")
                && (i.ReferencesComplete == true) == (family is "tempReads" or "tempWrites")) &&
                definitions.All(d => result.Items.Count(i => i.DefinitionId == d.Id && i.Usage == "read") == 1) &&
                result.Items.Where(i => i.Usage == "write").Select(i => i.DefinitionId).SequenceEqual([definitions[0].Id, definitions[2].Id]) &&
                (result.Items.Single(i => i.Scope == definitions[1].Id && i.Kind == "output").Type?.Value?.Base == "varchar") == (family == "tempSchema"),
                $"T-SQL {family} distinguishes redefinitions, table variables, implicit writes and SELECT INTO");
        }
    }

    private static async Task Indexed(SqlService service, Action<bool, string> check)
    {
        var profile = ServerProfile.Fallback("16.0") with { Contained = false, DefaultSchema = "app" };
        var id = service.Register("Server=unused", profile, "One");
        var index = service.Search.Held(id);
        var one = Catalog("One", "app", "Thing", extra: 4000);
        var two = Catalog("Two", "app", "Thing", caseSensitive: true);
        index.Put(one);
        index.Put(two);
        index.Put(Catalog("Objects", "app", "Thing", inspection: true));
        foreach (var write in new[] { "UPDATE app.Thing SET Id = 1 WHERE 1 = 0;", "DELETE app.Thing WHERE 1 = 0;",
            "MERGE app.Thing AS t USING (VALUES(1)) s(Id) ON s.Id=t.Id WHEN MATCHED THEN DELETE;" })
        {
            const string read = "SELECT t.Id FROM app.Thing t;";
            var hints = await Bind(service, read + write + read, id, ["outputType", "lineage", "objectPeek"]);
            check(Outputs(hints) is [{ Type.Value.Base: "int" }, { Type.Value.Base: "int" }]
                && hints.Items.Count(item => item.Object?.Kind == "table") >= 2,
                "UI-747: typed projections and object hints survive data changes: " + write);
        }
        const string xmlCall = "app.value('(/a)[1]', 'int')";
        const string xmlSource = "(SELECT CAST('<a>1</a>' AS xml) AS app)";
        foreach (var families in new string[][] { ["argument"], ["outputType"], ["argument", "outputType", "objectPeek"] })
        {
            foreach (var sql in new[]
            {
                $"SELECT Objects.{xmlCall} FROM {xmlSource} AS Objects",
                $"USE Objects; WITH c AS {xmlSource} SELECT {xmlCall} FROM c",
                $"USE Objects; DECLARE @v TABLE (app xml); SELECT {xmlCall} FROM @v",
                $"USE Objects; CREATE TABLE #t (app xml); SELECT {xmlCall} FROM #t",
                $"USE Objects; SELECT CAST('<a/>' AS xml) AS app INTO #t; SELECT {xmlCall} FROM #t",
                $"SELECT (SELECT Objects.{xmlCall}) FROM {xmlSource} AS Objects"
            })
            {
                var method = await Bind(service, sql, id, families);
                check(method.Items.All(i => i.Type?.Value?.Base != "bigint" && i.Argument is null && i.Object?.Kind != "function") &&
                    (!families.Contains("outputType") || Outputs(method).Any(i => i.Form == "expression")),
                    "an XML method cannot borrow a scalar return or argument names: " + sql);
            }
            foreach (var sql in new[]
            {
                $"SELECT Objects.{xmlCall}",
                $"USE Objects; SELECT {xmlCall} FROM app.Thing AS app",
                $"USE Objects; WITH c(other) AS {xmlSource} SELECT {xmlCall} FROM c",
                $"USE Objects; DECLARE @v TABLE (other xml); SELECT {xmlCall} FROM @v",
                $"USE Objects; CREATE TABLE #t (app xml); DROP TABLE #t;\nGO\nCREATE TABLE #t (other xml); SELECT {xmlCall} FROM #t"
            })
            {
                var udf = await Bind(service, sql, id, families);
                check(udf.Items.Count(i => i.Type is { Value.Base: "bigint", Evidence: "index" }) == (families.Contains("outputType") ? 1 : 0) &&
                    udf.Items.Count(i => i.Argument?.Routine == "udf") == (families.Contains("argument") ? 2 : 0) &&
                    udf.Items.Count(i => i.Object?.Kind == "function") == (families.Contains("objectPeek") ? 1 : 0),
                    "ordinary scalar functions still bind independently: " + sql);
            }
        }
        foreach (var families in new string[][] { ["argument"], ["argument", "objectPeek"] })
        foreach (var column in new[] { "app", "other" })
        {
            var sql = $"USE Objects; CREATE TABLE #t ({column} xml); SELECT {xmlCall} FROM tempdb..#t AS t";
            var result = await Bind(service, sql, id, families);
            check(result.Items.Count(i => i.Argument?.Routine == "udf") == (column == "app" ? 0 : 2) &&
                result.Items.Count(i => i.Object?.Kind == "function") == (column != "app" && families.Contains("objectPeek") ? 1 : 0),
                "qualified local tables veto an XML method but preserve unshadowed UDFs: " + sql);
        }
        foreach (var families in new string[][] { ["objectPeek"], ["argument", "objectPeek"] })
        {
            var sql = $"USE Objects; WITH XMLNAMESPACES (DEFAULT 'urn:test'), c AS {xmlSource} SELECT {xmlCall} FROM c";
            var result = await Bind(service, sql, id, families);
            check(result.Items.Any(i => i.Kind == "scope") && result.Items.All(i => i.Argument is null && i.Object?.Kind != "function"),
                "skipping a WITH binding does not expose a colliding schema function: " + sql);
        }
        const string eligible = "SELECT t.Id FROM app.Thing AS t";
        foreach (var focus in new QueryHintSpan?[] { null, new(0, 1) })
        {
            var mixed = await Bind(service, eligible, id, ["describeSchema", "objectKind", "run"], focus, "Objects");
            check(!mixed.IsIncomplete && (mixed.Items.Single(i => i.Kind == "scope").DescribeCandidate == true) == (focus is null) &&
                mixed.Executions is [{ Kind: "select", VerifiedRead: false }] &&
                mixed.Items.Single(i => i.Kind == "source").Object is { Kind: "table", Path: ["Objects", "app", "Thing"] } &&
                Outputs(mixed) is [{ Ordinal: 1, Name.Value: "Id", Type: null }],
                "Run stays independent of inspection and Describe eligibility, which needs an unfocused whole read");
        }
        foreach (var (targetName, prefix) in new[] { ("Thing", ""), ("[#t]", "CREATE TABLE #t (Id int); ") })
        foreach (var list in new[] { "(Id)", "" })
        {
            var shadowedWrite = await Bind(service, prefix + $"WITH {targetName} AS (SELECT Id FROM app.Thing) " +
                $"INSERT {targetName}{list} SELECT 1", id, ["tempWrites", "objectPeek", "insertTarget", "narrowing"]);
            check(shadowedWrite.Items.Any(i => i is { Usage: "read", Object.Kind: "table" }) &&
                shadowedWrite.Items.All(i => i.Usage != "write" && i.Implicit is null && i.Conversion?.Context != "write") &&
                shadowedWrite.Items.Count(i => i is { Kind: "target", Type: null }) == (list.Length == 0 ? 0 : 1),
                "a shadowed destination cannot borrow write inspection or type evidence from " + targetName);
        }
        foreach (var family in new[] { "objectKind", "objectColumns", "objectIndexes", "objectPeek" })
        {
            var result = await Bind(service, "SELECT 1 FROM Objects.app.Thing AS t", id, [family]);
            check(result.Items.Single(i => i.Kind == "source").Object is
                { Path: ["Objects", "app", "Thing"], Kind: "table", Alias: "t" } obj &&
                obj.Columns == (family == "objectColumns" ? 8 : null) && obj.Indexes == (family == "objectIndexes" ? 2 : null),
                $"T-SQL {family} binds an exact object and excludes PK/UQ constraint entries from physical indexes");
        }
        foreach (var (sql, kind) in new[] { ("SELECT * FROM Objects.app.V", "view"),
            ("EXEC Objects.app.P", "procedure"), ("SELECT Objects.app.F(1)", "function") })
            check((await Bind(service, sql, id, ["objectPeek"])).Items.Any(i => i.Object?.Kind == kind),
                "static catalog kind is proven before Peek for " + sql);
        foreach (var sql in new[]
        {
            "SELECT Objects.app.value('(/a)[1]', 'int') FROM (SELECT CAST('<a>1</a>' AS xml) AS app) AS Objects",
            "WITH Objects AS (SELECT CAST('<a>1</a>' AS xml) AS app) SELECT Objects.app.value('(/a)[1]', 'int') FROM Objects",
            "SELECT (SELECT Objects.app.F(1)) FROM app.Thing AS [objects]",
            "SELECT Objects.app.F(1) FROM app.Thing t JOIN app.Thing AS Objects ON 1=1"
        })
        {
            var method = await Bind(service, sql, id, ["objectKind", "objectPeek"]);
            check(method.Items.Any(i => i is { Kind: "source", Usage: "read" }) && method.Items.All(i => i.Object?.Kind != "function"),
                "a column method cannot offer an unrelated catalog function: " + sql);
        }
        foreach (var sql in new[]
        {
            "SELECT 1 FROM (SELECT CAST('<a/>' AS xml) AS app) AS Objects CROSS APPLY Objects.app.nodes('/a') AS t(c)",
            "SELECT (SELECT COUNT(*) FROM Objects.app.nodes('/a') AS t(c)) FROM (SELECT CAST('<a/>' AS xml) AS app) AS [objects]",
            "USE Objects; WITH c AS (SELECT CAST('<a>1</a>' AS xml) AS app) SELECT app.value('(/a)[1]', 'int') FROM c",
            "USE Objects; WITH c AS (SELECT CAST('<a/>' AS xml) AS app, x.* FROM (SELECT 1 AS id) x) SELECT app.value('(/a)[1]', 'int') FROM c",
            "USE Objects; WITH c(app) AS (SELECT * FROM (SELECT CAST('<a/>' AS xml) AS doc) d) SELECT app.value('(/a)[1]', 'int') FROM c",
            "USE Objects; WITH c(app) AS (SELECT CAST('<a/>' AS xml) UNION ALL SELECT CAST('<b/>' AS xml)) SELECT app.value('(/a)[1]', 'int') FROM c",
            "USE Objects; SELECT app.value('(/a)[1]', 'int') FROM (SELECT CAST('<a/>' AS xml) AS app UNION ALL SELECT CAST('<b/>' AS xml)) d",
            "USE Objects; WITH c AS (SELECT * FROM (SELECT CAST('<a/>' AS xml) AS app) d) SELECT app.value('(/a)[1]', 'int') FROM c",
            "USE Objects; WITH c(app) AS (SELECT CAST('<a/>' AS xml)) SELECT 1 FROM c CROSS APPLY app.nodes('/a') AS t(c)",
            "USE Objects; SELECT app.value('(/a)[1]', 'int') FROM (SELECT CAST('<a/>' AS xml) AS app) AS x",
            "USE Objects; SELECT (SELECT app.value('(/a)[1]', 'int')) FROM (SELECT CAST('<a/>' AS xml)) AS x(app)",
            "USE Objects; DECLARE @t TABLE (app xml); SELECT app.value('(/a)[1]', 'int') FROM @t",
            "USE Objects; CREATE TABLE #t (app xml); SELECT app.value('(/a)[1]', 'int') FROM #t"
        })
        {
            var method = await Bind(service, sql, id, ["objectKind", "objectPeek"]);
            check(method.Items.Any(i => i.Kind == "scope") && method.Items.All(i => i.Object?.Kind != "function"),
                "neither table nor scalar methods on visible local columns can offer a catalog function: " + sql);
        }
        foreach (var sql in new[] { "SELECT Objects.app.[value](1)",
            "SELECT (SELECT 1 FROM app.Thing AS Objects), Objects.app.F(1) FROM app.Thing t",
            "SELECT 1 FROM Objects.app.nodes('/a') AS t(c)",
            "SELECT 1 FROM Objects.app.nodes('/a') AS Objects(c)",
            "USE Objects; SELECT app.F(1) FROM app.Thing AS app",
            "USE Objects; SELECT app.F(1) FROM (SELECT 1 AS app) AS t(other)",
            "USE Objects; WITH c(other) AS (SELECT * FROM (SELECT 1 AS app) x) SELECT app.F(1) FROM c",
            "USE Objects; SELECT 1 FROM (SELECT app.F(1) AS app) AS t" })
            check((await Bind(service, sql, id, ["objectPeek"])).Items.Any(i => i.Object?.Kind == "function"),
                "only a visible source qualifier or local column can veto a qualified function call: " + sql);
        foreach (var sql in new[] { "WITH Thing AS (SELECT 1 AS id) SELECT * FROM Thing", "SELECT * FROM [remote].One.app.Thing",
            "SELECT * FROM Objects.app.P", "EXEC Objects.app.Thing", "SELECT * FROM ##shared", "SELECT * FROM Two.app.thing" })
            check((await Bind(service, sql, id, ["objectKind", "objectPeek"])).Items.All(i => i.Object is null),
                "local, unsupported or mismatched objects cannot offer Peek: " + sql);
        check(one.Lookup(new IndexBudget(0)) is null, "deny lookup array admission for the scan-path check");
        var before = (one.Recency.NamesStamp, one.Recency.ChildrenStamp);
        var many = "SELECT " + string.Join(',', Enumerable.Repeat("t.Code", 150)) + " FROM thing AS t";
        var repeated = await Bind(service, many, id);
        check(before == (one.Recency.NamesStamp, one.Recency.ChildrenStamp), "passive hints never promote either hot tier");
        check(!repeated.IsIncomplete && !one.HasLookup && !one.Leased(IndexLedgerTier.Names) &&
            Outputs(repeated).Length == 150 && Outputs(repeated).All(i => i is
            { Type: { Evidence: "index", Value: { Base: "nvarchar", Capacity: { Size: 32, Unit: "utf16" } } },
                Nullable: { Value: true, Evidence: "index" } }),
            "denied arrays, thousands of tables and repeated requests share one bounded probe without retaining leases");
        const string focused = "DECLARE @n int; SELECT 8; INSERT dbo.T (a,b) SELECT Code, @n FROM Thing";
        var at = focused.IndexOf("Code", StringComparison.Ordinal);
        var mapping = await Bind(service, focused, id, families: ["trace", "outputType"], focus: new(at, at + 1));
        check(Outputs(mapping) is [{ Type: { Value.Base: "nvarchar", Evidence: "index" } }, { Type.Value.Base: "int" }] &&
            mapping.Edges.Count(e => e.Kind == "assigns") == 2 && !one.Leased(IndexLedgerTier.Children),
            "focus requests retain the complete route and declarations with independent hot-index evidence");
        var shadow = await Bind(service, "WITH Thing AS (SELECT CAST(1 AS tinyint) AS Id) SELECT Id FROM Thing; " +
            "SELECT Id FROM Thing; WITH Thing AS (SELECT Id FROM app.Thing) SELECT Id FROM Thing", id,
            families: ["lineage", "outputType"]);
        check(Outputs(shadow) is [{ Type.Value.Base: "tinyint" }, { Type.Value.Base: "tinyint" },
            { Type: { Value.Base: "int", Evidence: "index" } }, { Type.Value.Base: "int" }, { Type.Value.Base: "int" }],
            "CTE names shadow a persistent table only for one statement and explicit schema qualification bypasses the CTE");
        two.Lookup(service.Search.Budget);
        var cross = await Bind(service, "SELECT Id FROM Thing; USE Two;\nGO\nSELECT Id FROM Thing; " +
            "SELECT t.Id FROM app.Thing AS t; SELECT id FROM app.Thing; SELECT Code FROM One.app.Thing;", id);
        check(two.HasLookup && Outputs(cross) is [{ Type.Value.Base: "int", Nullable.Value: false }, { Type: null },
            { Type.Value.Base: "int", Nullable.Value: false }, { Type: null }, { Type.Value.Base: "nvarchar" }],
            "USE persists across GO, only home gets the default schema and exact cross-database reads use the target collation");
        check(await Bind(service, "SELECT Negative, Uncertain FROM Thing", id) is
            { Items: [_, { Type: null, Nullable.Value: true }, { Type.Value.Base: "int", Nullable: null }], Reasons: ["incompleteMetadata"] },
            "a corrupt Unicode byte length cannot turn into MAX and absent nullability cannot prove NOT NULL");
        check(Outputs(await Bind(service, "SELECT Id FROM app.Thing; SELECT Id FROM app.thing", id, database: "Two")) is
            [{ Type.Value.Base: "int" }, { Type: null }], "case variants reuse one name bucket without false ambiguity");
        index.Put(Catalog("Legacy", "app", "Thing", metadata: false));
        foreach (var sql in new[] { "SELECT Uncertain FROM Thing", "SELECT Id FROM Legacy.app.Thing" })
        {
            check(await Bind(service, sql, id) is
                { IsIncomplete: true, Items: [_, { Type.Value.Base: "int", Nullable: null }], Reasons: ["incompleteMetadata"] },
                "a missing nullability field or legacy snapshot retains the type without asserting NOT NULL");
            check(await Bind(service, sql, id, ["outputType"]) is
                { IsIncomplete: false, Items: [_, { Type.Value.Base: "int", Nullable: null }] },
                "unknown nullability does not degrade a type-only request");
        }
        var ambiguous = Catalog("Folded", "app", "Thing", duplicate: true);
        index.Put(ambiguous);
        check(await Bind(service, "SELECT Id FROM Folded.app.Thing", id) is
            { Items: [_, { Type: null, Nullable: null }], Reasons: ["ambiguous"] },
            "a case-folded duplicate cannot supply index facts by order");
        check(Outputs(await Bind(service, "SELECT Id FROM app.thing", id, database: "Two")) is [{ Type: null }] &&
            Outputs(await Bind(service, "SELECT Thing.Id, t.Missing, t.Odd, t.Price FROM Thing AS t", id)) is
            [{ Type: null }, { Type: null, Nullable: null }, { Type: null }, { Type.Value: { Precision: 18, Scale: 2 } }],
            "respect case, alias shadowing, absent typed details and invalid Unicode widths");
        foreach (var localName in new[] { "Thíng", "Ｔhing", "Thıng", "Thİng", "Thi\u0301ng" })
        {
            var local = $"WITH [{localName}] AS (SELECT CAST(1 AS tinyint) AS Id) SELECT Id FROM ";
            var uncertain = await Bind(service, local + "Thing", id, ["lineage", "outputType"]);
            check(!Outputs(uncertain).Any(o => o.Type?.Evidence == "index" || o.Origin is ["Thing", "Id"]),
                "an uncertain CTE spelling never falls back to a catalog match");
            var exact = await Bind(service, local + $"[{localName}]", id, ["lineage", "outputType"]);
            check(Outputs(exact)[^1].Type is { Value.Base: "tinyint" }, "exact Unicode CTE spelling remains resolvable");
        }
        var indexedSet = await Bind(service, "SELECT Id FROM Thing UNION SELECT Id FROM Thing", id, ["outputType"]);
        check(indexedSet.Edges is [{ Kind: "branch" }] && Outputs(indexedSet) is
            [{ Type: { Evidence: "index", Value.Base: "int" }, SetType: { Evidence: "inferred", Value.Base: "int" } },
                { Type: { Evidence: "index", Value.Base: "int" } }],
            "independent branch labels use each branch's own hot indexed type");
        foreach (var sql in new[] { "SELECT t.Id FROM (SELECT Id FROM Thing) t",
            "SELECT Id INTO #T FROM Thing; SELECT Id FROM #T", "WITH Thing AS (SELECT Id FROM app.Thing) SELECT Id FROM Thing" })
            check(Outputs(await Bind(service, sql, id, ["outputType"])) is
                [{ Type: { Evidence: "index", Value.Base: "int" } }, { Type: { Evidence: "inferred", Value.Base: "int" } }],
                "local projections keep the indexed type with tracing and mappings turned off");
        var inline = await Bind(service, "SELECT t.Id, v.n FROM Thing t CROSS JOIN (VALUES (1), (2)) v(n)", id);
        check(Outputs(inline).TakeLast(2).ToArray() is [{ Type: { Value.Base: "int", Evidence: "index" } },
            { Type: { Value.Base: "int", Evidence: "inferred" } }], "indexed and inline columns remain independently typed");
        var selfJoin = await Bind(service, "SELECT t.Id FROM Thing t LEFT JOIN Thing u ON t.Id=u.Id", id);
        check(Outputs(selfJoin) is [{ Type: { Evidence: "index", Value.Base: "int" }, Nullable.Value: false, Origin: null, NullExtended: null }],
            "the left alias in a self-join keeps its own indexed facts without inheriting null extension from the right");
        index.Put(RelationshipCatalog());
        foreach (var family in new[] { "relationship", "partialKey" })
        {
            var condition = "o.CustomerId=c.Id" + (family == "relationship" ? " AND o.Tenant=c.Tenant" : "");
            var sql = "SELECT 1 AS n, c.Id, SUBSTRING('abc', 1, 2) FROM app.Orders o LEFT JOIN app.Customers c ON " +
                condition + " ORDER BY 1";
            var reviewed = await Bind(service, sql, id, ["outputType", "nullability", "ordinal", "argument", family], database: "Keys");
            check(Outputs(reviewed) is [{ Type.Value.Base: "int", Nullable.Value: false } literal,
                { Type: { Evidence: "index", Value.Base: "int" }, Nullable: { Value: true, Evidence: "inferred" }, NullExtended: null }, _] &&
                reviewed.Items.Single(i => i.Kind == "ordinal").Output == literal.Id &&
                reviewed.Items.Single(i => i.Key is not null).Kind == family && reviewed.Items.Count(i => i.Argument is not null) == 3 &&
                reviewed.Edges.Count == 0, "key and argument hints preserve join output types without assuming declared nullability");
        }
        foreach (var text in new[]
        {
            "SELECT Id FROM Thing GROUP BY ROLLUP(Id)",
            "SELECT Id INTO dbo.Permanent FROM Thing", "SELECT Id FROM Thing FOR JSON AUTO",
            "SET LANGUAGE British; SELECT Id FROM Thing", "SET QUOTED_IDENTIFIER OFF; SELECT \"Id\" FROM Thing",
            "SELECT \"Id\" FROM Thing", "IF 1=1 USE Two; SELECT Id FROM Thing"
        })
            check(await Bind(service, text, id) is { Items.Count: 0, Reasons: ["unsupported"] }, "withhold unsafe shape: " + text);

        check(Outputs(await Bind(service, "SET QUOTED_IDENTIFIER ON; SELECT \"Id\" FROM Thing", id)) is [{ Type.Value.Base: "int" }],
            "explicit quoted identifier mode allows a quoted indexed column");
        const string options = "SET ANSI_NULLS, QUOTED_IDENTIFIER ON;\r\nGO\r\nset statistics time,io on;\r\n";
        check(Outputs(await Bind(service, options + "SELECT \"Id\" FROM Thing", id)) is [{ Type: { Evidence: "index", Value.Base: "int" } }],
            "combined identifier settings across GO and statistics preserve indexed output types");
        var contained = service.Register("Server=unused", profile with { Contained = true }, "One");
        service.Search.Held(contained).Put(Catalog("Two", "app", "Thing"));
        check(Outputs(await Bind(service, "SELECT Id FROM Two.app.Thing; USE Two; SELECT Id FROM app.Thing", contained)) is
            [{ Type: null }, { Type: null }], "a contained connection cannot bind foreign objects through USE or qualification");
        var omitted = Catalog("Omitted", "app", "Thing");
        omitted.ChildrenLeftOut = true;
        index.Put(omitted);
        check(await Bind(service, "SELECT Id FROM Omitted.app.Thing", id) is
            { Items: [_, { Type: null }], Reasons: ["incompleteMetadata"], ColdDatabases: null },
            "permanently omitted children are not cold or loadable");
        check(index.Evict(two, IndexLedgerTier.Names).Evicted &&
            await Bind(service, "SELECT Id, Code FROM Two.app.Thing", id) is
            { Items: [_, { Type: null }, { Type: null }], Reasons: ["incompleteMetadata"], ColdDatabases: ["Two"], ColdCount: 1 } &&
            !two.Leased(IndexLedgerTier.Names), "a cold read reports one exact database without loading or pinning a tier");
        var names = Enumerable.Range(0, 35).Select(i => "Extra" + i).ToArray();
        foreach (var name in names) index.Put(new(name, one.Table, 0, 0, 0));
        var large = string.Join(";", names.Select(name => $"SELECT Id FROM {name}.app.Thing"));
        check(await Bind(service, large, id) is { Items.Count: 0, Reasons: ["budget"] },
            "one visit limit covers every database and drops partial evidence on exhaustion");
        service.Search.MarkSqlStale(id, "One");
        check(await Bind(service, "SELECT Id FROM Thing", id) is { IsIncomplete: true, Items: [_, { Type: null, Nullable: null }] },
            "stale catalog facts cannot be emitted while refresh is pending");
        index.Put(Catalog("master", "app", "Thing"));
        service.DatabaseChanged(id, "One", null);
        check(Outputs(await Bind(service, "SELECT Id FROM Thing; SELECT Id FROM app.Thing", id)) is
            [{ Type: null }, { Type.Value.Base: "int" }], "a dropped home database cannot lend its default schema to master");
    }

    private static DatabaseIndex Catalog(string database, string schema, string name, bool caseSensitive = false, int extra = 0, bool duplicate = false, bool metadata = true, bool inspection = false)
    {
        var b = new ObjectTable.Builder();
        b.Text(schema);
        b.Text(name);
        for (var i = 0; i < extra; i++)
        {
            var other = "Other" + i;
            b.Text(other);
            b.Add("table", "Tables", null, schema, other, null, false);
        }
        var parent = b.Add("table", "Tables", null, schema, name, null, false);
        if (duplicate)
        {
            b.Text(name.ToLowerInvariant());
            b.Add("view", "Views", null, schema, name.ToLowerInvariant(), null, false);
        }
        if (inspection)
        {
            foreach (var (kind, label) in new[] { ("procedure", "P"), ("function", "F"), ("function", "nodes"), ("view", "V") })
            {
                b.Text(label);
                b.Add(kind, "Objects", null, schema, label, null, false);
            }
            b.Text("value");
            var value = b.Add("function", "Functions", "scalar", schema, "value", null, false);
            var result = b.Details.AddType(b.Text("bigint"), -1, 127, 127, false, false);
            var input = b.Details.AddType(b.Text("varchar"), -1, 167, 167, false, false);
            b.Details.SetTyped(value, result, 8, 19, 0, 0, TypedFlags.None);
            foreach (var (role, ordinal) in new[] { ("@path", 1), ("@kind", 2) })
            {
                b.Text(role);
                var child = b.Add("parameter", "Parameters", null, null, role, null, false);
                b.Attach(child, value, false);
                b.Details.SetTyped(child, input, 20, 0, 0, (short)ordinal, TypedFlags.None);
            }
            foreach (var (kind, label, subtype) in new[]
            {
                ("index", "IX", "nonclustered"), ("index", "PK", "clustered"),
                ("key", "PK", "primary"), ("key", "UK", "unique")
            })
            {
                b.Text(label);
                var child = b.Add(kind, "Objects", subtype, null, label, null, false);
                b.Attach(child, parent, false);
            }
        }
        var details = b.Details;
        details.IncludeSqlMetadata = metadata;
        var number = details.AddType(b.Text("int"), -1, 56, 56, false, false);
        var text = details.AddType(b.Text("nvarchar"), -1, 231, 231, false, false);
        var money = details.AddType(b.Text("decimal"), -1, 106, 106, false, false);
        int Column(string label)
        {
            b.Text(label);
            var at = b.Add("column", "Columns", null, null, label, null, false);
            b.Attach(at, parent, false);
            return at;
        }
        details.SetTyped(Column("Id"), number, 4, 10, 0, 1, TypedFlags.None, SqlColumnFlags.NullableKnown);
        details.SetTyped(Column("Code"), text, 64, 0, 0, 2, TypedFlags.Nullable, SqlColumnFlags.NullableKnown,
            collation: metadata ? b.Text("Latin1_General_100_BIN2") : -1);
        details.SetTyped(Column("OtherCode"), text, 64, 0, 0, 7, TypedFlags.Nullable, SqlColumnFlags.NullableKnown,
            collation: metadata ? b.Text("Latin1_General_100_CI_AS") : -1);
        details.SetTyped(Column("Odd"), text, 3, 0, 0, 3, TypedFlags.Nullable, SqlColumnFlags.NullableKnown);
        details.SetTyped(Column("Price"), money, 9, 18, 2, 4, TypedFlags.None, SqlColumnFlags.NullableKnown);
        details.SetTyped(Column("Negative"), text, -2, 0, 0, 6, TypedFlags.Nullable, SqlColumnFlags.NullableKnown);
        details.SetTyped(Column("Uncertain"), number, 4, 10, 0, 5, TypedFlags.None);
        Column("Missing");
        b.Text("TotalPrice");
        var function = b.Add("function", "Functions", "scalar", schema, "TotalPrice", null, false);
        b.Text("AggregateOnly");
        var aggregate = b.Add("function", "Functions", "aggregate", schema, "AggregateOnly", null, false);
        details.SetTyped(aggregate, money, 9, 18, 2, 0, TypedFlags.None);
        details.SetTyped(function, money, 9, 18, 2, 0, TypedFlags.None);
        return new(database, b.Build(), 0, 0, 0) { CaseSensitive = caseSensitive };
    }
}
