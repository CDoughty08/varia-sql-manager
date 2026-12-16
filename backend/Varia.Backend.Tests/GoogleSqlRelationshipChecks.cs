using Google.Apis.Bigquery.v2.Data;
using Google.Apis.Json;
using Varia.Backend.Language;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

internal static partial class GoogleSqlQueryHintChecks
{
    private static BigQueryDetail OrdersWithKey() => BigQueryEntries.FromTable(NewtonsoftJsonSerializer.Instance.Deserialize<Table>("""
        {"type":"TABLE","schema":{"fields":[
          {"name":"CustomerId","type":"INTEGER","mode":"REQUIRED"},{"name":"Tenant","type":"INTEGER","mode":"REQUIRED"}]},
        "tableConstraints":{"foreignKeys":[{"name":"fk_customer",
          "referencedTable":{"projectId":"varia-emulator","datasetId":"Sales","tableId":"Customers"},
          "columnReferences":[{"referencingColumn":"CustomerId","referencedColumn":"Id"},
            {"referencingColumn":"TENANT","referencedColumn":"tenant"}]}]}}
        """));

    private static BigQueryDetail CustomerKey() => BigQueryEntries.FromTable(NewtonsoftJsonSerializer.Instance.Deserialize<Table>("""
        {"type":"TABLE","schema":{"fields":[
          {"name":"Id","type":"INTEGER","mode":"REQUIRED"},{"name":"Tenant","type":"INTEGER","mode":"REQUIRED"}]},
        "tableConstraints":{"primaryKey":{"columns":["id","TENANT"]},"foreignKeys":[]}}
        """));

    private static BigQueryDetail Nested(int count, string prefix) => BigQueryEntries.FromTable(new Table
    {
        Type = "TABLE", Schema = new() { Fields = [new TableFieldSchema
        {
            Name = "row_data", Type = "RECORD", Mode = "REQUIRED",
            Fields = [.. Enumerable.Range(1, count).Select(i => new TableFieldSchema
                { Name = prefix + i, Type = "INTEGER", Mode = "REQUIRED" })]
        }] }
    });

    private static BigQueryEntry CallEntry(string name, string type, string json) =>
        new("bqRoutine", "bqRoutines", type, name, 1, null,
            Detail: BigQueryEntries.FromRoutine(NewtonsoftJsonSerializer.Instance.Deserialize<Routine>(json)));

    private static void Relationships(Action<bool, string> check, Func<string, string[], QueryHintResult> run)
    {
        const string join = "SELECT c.Id FROM Sales.KeyOrders o JOIN Sales.Customers c ON ";
        const string predicate = "c.Id = o.CustomerId AND o.Tenant=c.Tenant";
        var full = run(join + predicate, ["relationship"]);
        check(full.Items is [_, { Kind: "relationship", Key: { Enforcement: "unenforced", Unique: null,
            Child: "o", Parent: "c", Name: "fk_customer", Pairs: [{ Matched: true }, { Matched: true }] } }] &&
            full.Items[1].Span == new QueryHintSpan(join.Length, join.Length + predicate.Length),
            "GoogleSQL key joins are always declared and unenforced");
        const string folded = "O.customerid=C.ID AND C.tenant=O.TENANT";
        check(run(join + folded, ["relationship", "setMapping"]).Items.Any(i => i.Key?.Name == "fk_customer") &&
            run("SELECT 1 FROM Sales.Customers c JOIN Sales.KeyOrders o ON " + folded, ["relationship"])
                .Items.Any(i => i.Key is { Child: "o", Parent: "c", Enforcement: "unenforced" }) &&
            run(join + "O.customerid=C.ID", ["partialKey", "setMapping"]).Items.Any(i => i.Kind == "partialKey"),
            "GoogleSQL compares columns and aliases case-insensitively without changing exact table identity or key direction");
        check(run(join + "o.CustomerId=c.Id", ["partialKey"]).Items is
            [_, { Kind: "partialKey", Key: { Enforcement: "unenforced", Pairs: [{ Matched: true }, { Child: "Tenant", Matched: false }] } }] &&
            run(join + "o.CustomerId=c.Id", ["relationship"]).Items.All(i => i.Key is null) &&
            run(join + predicate, ["partialKey"]).Items.All(i => i.Key is null),
            "a missing GoogleSQL key pair is independent of relationship labels");
        foreach (var sql in new[] { join + "o.CustomerId=c.Id OR o.Tenant=c.Tenant", join + "CAST(o.CustomerId AS INT64)=c.Id",
            join + "o.CustomerId=c.Id AND o.Tenant=c.Id", join.Replace("KeyOrders", "Listed") + predicate,
            join.Replace("Customers", "customers") + predicate })
            check(run(sql, ["relationship", "partialKey"]).Items.All(i => i.Key is null),
                "unproven GoogleSQL key metadata or non-conjunctive predicates are omitted");
        check(run("CALL Sales.SaveAmount(2, result)", ["argument"]).Items is
            [_, { Argument: { Routine: "procedure", Parameter: "amount", Literal: true, Type: "INT64", Mode: "IN" } },
                { Argument: { Parameter: "result", Mode: "OUT", SameName: true, Literal: false } }],
            "GoogleSQL CALL preserves structured modes and exact argument order");
        check(run("SELECT Sales.fee(1)", ["argument"]).Items is
            [_, { Argument: { Routine: "udf", Parameter: "price", Type: "NUMERIC" } }],
            "qualified GoogleSQL functions read structured roles only");
        const string nested = "SELECT /* 😀 */ STRPOS(SUBSTR('abc', 2), 'b')";
        var slots = Bind(nested, ["argument"]).Items.Where(i => i.Kind == "argument").ToArray();
        check(slots.Select(i => i.Argument?.Parameter).SequenceEqual(["value", "subvalue", "value", "position"]) &&
            nested[slots[2].Span.Start..slots[2].Span.End] == "'abc'",
            "built-ins support exact arities and nested argument spans");
        foreach (var sql in new[] { "SELECT Sales.fee(price => 5)", "SELECT Sales.fee(5,6)", "SELECT Sales.unverified(5)",
            "SELECT Sales.Wrong(7)", "SELECT Sales.Ambiguous(7)", "CALL Sales.SaveAmount(2, 3)", "CALL Sales.SaveAmount(amount => 2, result => status)", "EXECUTE IMMEDIATE 'CALL p(1)'",
            "SELECT SUBSTR('a')" })
            check(run(sql, ["argument"]).Items.All(i => i.Argument is null), "GoogleSQL skips unproven or named calls");
        check(run("SELECT SUBSTR('abc', 1) FROM Sales.KeyOrders o JOIN Sales.Customers c ON " + predicate,
                ["argument", "setMapping", "relationship"]).Items.Count(i => i.Argument is not null) == 2,
            "other enabled families cannot suppress argument roles in a joined query");
        foreach (var family in new[] { "insertTarget", "argument", "relationship", "partialKey" })
        {
            var result = run("CREATE TEMP TABLE Orders(Id STRING); SELECT Id FROM Orders", ["outputType", family]);
            check(result.Items.LastOrDefault(item => item.Kind == "output") is { Type: { Value.Base: "STRING", Evidence: "inferred" } } &&
                result.Items.All(item => item.Type?.Evidence != "index"), "local declarations still shadow persistent metadata without trace or lineage");
        }
        const string projection = "SELECT s.* REPLACE (SUBSTR(s.b, 1) AS b) FROM (SELECT 1 AS a, 'abc' AS b) s";
        var independent = Bind(projection, ["argument", "starPreview"]);
        check(independent.Items.Count(i => i.Argument is not null) == 2 &&
            independent.Items.Single(i => i.Kind == "star") is { Source: { } src, Replacements: null } &&
            independent.Items[src] is { Local: true, Name.Value: "s" } && independent.Edges.Count == 0,
            "argument review does not suppress a derived star or request trace expressions");
        var joined = run(join.Replace("c.Id", "o.*, SUBSTR('abc', 1)") + predicate,
            ["relationship", "partialKey", "argument", "starCount"]);
        check(joined.Items.Single(i => i.Key is not null).Key?.Enforcement == "unenforced" &&
            joined.Items.Count(i => i.Argument is not null) == 2 &&
            joined.Items.Single(i => i.Kind == "star") is { Source: { } hot, Sources: null } &&
            joined.Items[hot] is { Name.Value: "o", Path: [Project, Dataset, "KeyOrders"] } &&
            joined.Projections is [{ Columns: ["CustomerId", "Tenant"], Types: null }],
            "a joined wildcard publishes just its selected table alongside independent key and argument facts");
        var opaque = run(join.Replace("c.Id", "o.* EXCEPT (absent), SUBSTR('abc', 1)") + predicate,
            ["relationship", "argument", "starCount"]);
        check(opaque.Items.Single(i => i.Key is not null).Key?.Enforcement == "unenforced" &&
            opaque.Items.Count(i => i.Argument is not null) == 2 && opaque.Projections is null &&
            opaque.Items.Single(i => i.Kind == "star").Source is null,
            "a rejected modifier cannot erase independent key and argument facts");
        var combined = run(join.Replace("c.Id", "o.*, c.*, Sales.fee(1)") + predicate + "; " +
            join.Replace("c.Id", "c.*").Replace("Customers", "Twin") + predicate + "; " +
            string.Concat(Enumerable.Range(1, 6).Select(i => $"SELECT * FROM Sales.Clients{i}; ")) +
            "SELECT Sales.fee(2), * FROM Sales.Customers", ["argument", "relationship", "starPreview"]);
        check(combined.Reasons.Contains("budget") && combined.Items.Count(i => i.Key?.Name == "fk_customer") == 1 &&
            combined.Items.Count(i => i.Argument?.Parameter == "price") == 2 &&
            combined.Projections is [{ Path: [Project, Dataset, "KeyOrders"] }, { Path: [Project, Dataset, "Customers"] },
                { Path: [Project, Dataset, "Twin"] }, .., { Path: [Project, Dataset, "Clients5"] }] shapes && shapes.Count == 8 &&
            combined.Items.Where(i => i.Kind == "star").TakeLast(2).ToArray() is [{ Source: null }, { Source: not null }],
            "one schema budget covers calls and stars by payload identity without transferring FK ownership or projection paths");

        // 8,188 fields leave four slots. A scalar argument needs two and a nested return needs three more.
        var bounded = run("SELECT *, Sales.fee(1), Sales.bundle(2) FROM Sales.NodeLimit", ["starCount", "argument"]);
        check(bounded.Reasons.Contains("budget") && bounded.Projections is [{ Columns: ["row_data"] }] &&
            bounded.Items.Where(i => i.Kind == "argument").ToArray() is [{ Argument.Parameter: "price" }] &&
            run("SELECT Sales.bundle(1)", ["argument"]).Items.Any(i => i.Argument?.Parameter == "quantity"),
            "nested table fields and routine return structures consume the same bounded node allowance");
        // Read the nested field and the projection from one table payload. Its remaining four
        // slots admit asFloat's argument and return type once, but cannot also admit fee's argument.
        var typed = run("SELECT n.*, n.row_data.field1, Sales.asFloat(1), Sales.fee(1) FROM Sales.NodeLimit n",
            ["outputType", "starPreview", "argument"]);
        check(typed.Reasons.Contains("budget") && typed.Projections is [{ Columns: ["row_data"], Types: ["STRUCT"] }] &&
            typed.Items.Where(i => i.Kind == "output").ToArray() is [
                { Type: { Value.Base: "INT64", Evidence: "index" } },
                { Type: { Value.Base: "FLOAT64", Evidence: "index" } }, { Type: null }] &&
            typed.Items.Where(i => i.Kind == "argument").ToArray() is [{ Argument.Parameter: "x" }],
            "nested inference and wildcard expansion share the request's schema budget with routine outputs and roles");
        var bytes = run("SELECT * FROM Sales.LargeA; SELECT * FROM Sales.LargeB", ["starCount"]);
        check(bytes.Reasons.Contains("budget") && bytes.Projections is [{ Path: [Project, Dataset, "LargeA"] }] &&
            run("SELECT * FROM Sales.LargeB", ["starCount"]).Projections is [{ Columns: ["row_data"] }],
            "structured metadata is charged by decoded size, including nested fields absent from the projection");
        var limited = run("SELECT row_data FROM Sales.LargeA; SELECT * FROM Sales.LargeB", ["outputType", "starCount"]);
        check(limited.Reasons.Contains("budget") && limited.Projections is null &&
            limited.Items is [_, { Type.Value.Base: "STRUCT" }, _, { Kind: "star", Source: null }],
            "a prior inferred record charges decoded bytes before a different owner can publish a star");
        var derived = Bind("SELECT x.value_col FROM (SELECT 1 AS value_col) x", ["outputType", "argument"]);
        check(derived.Items.Last(i => i.Kind == "output").Type?.Value?.Base == "INT64",
            "argument review preserves a derived projection with lineage and wildcard hints disabled");

        const string script = "CREATE TEMP TABLE temp_rows(a INT64, b STRING); SELECT REPEAT('x', 2); INSERT temp_rows " + projection;
        var at = script.IndexOf("INSERT", StringComparison.Ordinal);
        var mapped = Bind(script, ["trace", "insertTarget", "argument"], focus: new(at, at + 6));
        check(mapped.Items.Where(i => i.Kind == "target").ToArray() is
                [{ Name.Value: "a", Implicit: true }, { Name.Value: "b", Implicit: true }] &&
            mapped.Items.Any(i => i.WildcardMatch == "position") && mapped.Items.Any(i => i.Usage == "write") &&
            mapped.Items.Count(i => i.Argument is not null) == 2 &&
            mapped.Items.Single(i => i.Kind == "star") is { Source: { } source, Replacements: [var replacement] } &&
            mapped.Items[source] is { Local: true, DefinitionId: not null } &&
            mapped.Items[replacement] is { Kind: "expression", Name.Value: "b", Type: null } &&
            mapped.Edges.All(e => e.Kind != "assigns") && mapped.Edges.Any(e => e.To == replacement &&
                mapped.Items[e.From].Origin is ["s", "b"]),
            "focused local writes preserve replacement origins and arguments without pairing an opaque width");
        foreach (var unpaired in new[] { Bind(script, ["starPreview"]), run("INSERT Sales.Customers " + projection, ["insertTarget", "starCount"]) })
            check(unpaired.Items.Single(i => i.Kind == "star").Source is not null &&
                unpaired.Items.All(i => i.Kind != "target" && i.Destination is null) && unpaired.Edges.Count == 0,
                "a disabled or unproved target leaves independent local star evidence intact");
        const string implicitWrite = "CREATE TEMP TABLE dst(n FLOAT64); INSERT dst VALUES (1); INSERT dst SELECT 2";
        var conversions = Bind(implicitWrite, ["implicitConversion"]);
        check(!conversions.IsIncomplete && conversions.Edges.Count(e => e.Kind == "assigns") == 2 &&
            conversions.Items.Count(i => i is { Implicit: true, Name: { Value: "n", Evidence: "syntax" }, Type: null }) == 2 &&
            conversions.Items.Count(i => i.Conversion is { From.Base: "INT64", To.Base: "FLOAT64", Context: "write" }) == 2 &&
            Bind(implicitWrite, ["insertTarget"]).Items.Count(i => i is { Implicit: true, Type.Value.Base: "FLOAT64" }) == 2,
            "a proven implicit target supplies typed writes and conversions independently in both INSERT forms");
        var unknown = run("INSERT Sales.Customers SELECT 1, 2", ["implicitConversion", "outputType"]);
        check(unknown.IsIncomplete && unknown.Items.Count(i => i.Kind == "output") == 2 &&
            unknown.Items.All(i => i is { Implicit: null, Conversion: null, Destination: null }) && unknown.Edges.Count == 0,
            "an unproven implicit target cannot turn a source slot into its own write destination");
        const string insert = "CREATE TEMP TABLE temp_rows(a INT64, b STRING); INSERT temp_rows VALUES (1,'foo'),(2,'bar')";
        var write = Bind(insert, ["insertTarget"]);
        check(write.Items.Where(i => i.Kind == "target").ToArray() is [{ Name.Value: "a", Implicit: true },
            { Name.Value: "b", Implicit: true }] && write.Edges.Count(e => e.Kind == "assigns") == 4,
            "GoogleSQL plain script-local target order applies independently to each VALUES row");
        check(Bind("CREATE TEMP TABLE temp_rows(a INT64, b STRING); INSERT temp_rows SELECT 1, 'a'", ["insertTarget"]).Edges.Count == 2 &&
            Bind("CREATE TEMP TABLE t(a INT64, b STRING); INSERT t SELECT 1", ["insertTarget"]).Edges.Count == 0 &&
            run("INSERT Sales.Customers VALUES(1,2)", ["insertTarget"]).Edges.Count == 0 &&
            Bind("CREATE TEMP TABLE t(a INT64,); INSERT t VALUES (1)", ["insertTarget"]).Edges.Count == 0 &&
            Bind("CREATE TEMP TABLE t(`x.y` INT64); INSERT t VALUES (1)", ["insertTarget"]).Edges.Count == 0 &&
            Bind("CREATE TEMP TABLE t(a INT64 DEFAULT 42); INSERT t VALUES (1)", ["insertTarget"]).Edges.Count == 0 &&
            Bind("CREATE TEMP TABLE t AS SELECT 1 a; INSERT t VALUES(1)", ["insertTarget"]).Edges.Count == 0,
            "BigQuery rejects unknown write rules, unknown declarations and mismatched widths");
    }
}
