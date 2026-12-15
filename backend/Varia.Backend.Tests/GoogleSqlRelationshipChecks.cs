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
            check(result.Items.LastOrDefault(item => item.Kind == "output") is { Type: null } &&
                result.Items.All(item => item.Type?.Evidence != "index"), "local declarations still shadow persistent metadata without trace or lineage");
        }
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
