using Varia.Backend.Explorer;
using Varia.Backend.Language;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

internal static partial class TsqlQueryHintChecks
{
    private static async Task Relationships(SqlService service, Action<bool, string> check)
    {
        var profile = ServerProfile.Fallback("16.0") with { Contained = false, DefaultSchema = "app" };
        var id = service.Register("Server=unused", profile, "Keys");
        var index = service.Search.Held(id);
        var data = RelationshipCatalog();
        index.Put(data);
        var before = (data.Recency.NamesStamp, data.Recency.ChildrenStamp);
        Task<QueryHintResult> Run(string sql, params string[] families) => Bind(service, sql, id, families);
        const string join = "SELECT c.Id FROM app.Orders o JOIN app.Customers c ON ";
        const string predicate = "c.Id = o.CustomerId AND (o.Tenant = c.Tenant)";
        var full = await Run(join + predicate, "relationship");
        check(full.Items is [_, { Kind: "relationship", Key: { Name: "fk_orders", Child: "o", Parent: "c", Unique: true,
            Enforcement: "enforced", Pairs: [{ Child: "CustomerId", Parent: "Id", Matched: true }, { Matched: true }] } }] &&
            full.Items[1].Span == new QueryHintSpan(join.Length, join.Length + predicate.Length),
            "SQL Server recognizes an exact reversed predicate with a verified usable unique key");
        const string folded = "O.customerid=C.ID AND C.tenant=O.TENANT";
        check((await Run(join + folded, "relationship", "setMapping")).Items.Any(i => i.Key?.Unique is true) &&
            (await Run("SELECT 1 FROM app.Customers c JOIN app.Orders o ON " + folded, "relationship"))
                .Items.Any(i => i.Key is { Child: "o", Parent: "c", Unique: true }),
            "SQL Server uses the current database comparer, preserving key direction on either side of JOIN");
        check((await Run(join + "o.CustomerId=c.Id AND o.Tenant COLLATE Latin1_General_CI_AS=c.Tenant", "relationship"))
                .Items.All(i => i.Key is null) &&
            (await Run(join.Replace("app.Customers c", "app.Customers FOR SYSTEM_TIME ALL AS c") + predicate, "relationship"))
                .Items.All(i => i.Key is null), "a changed comparison or historical source cannot prove key multiplicity");
        var missing = await Run(join + "o.CustomerId=c.Id", "partialKey");
        check(missing.Items is [_, { Kind: "partialKey", Key: { Unique: null, Pairs: [{ Matched: true },
            { Matched: false, Child: "Tenant", Parent: "Tenant" }] } }] &&
            (await Run(join + "o.CustomerId=c.Id", "relationship")).Items.All(i => i.Key is null) &&
            (await Run(join + predicate, "partialKey")).Items.All(i => i.Key is null),
            "partial matches require the partialKey family and never imply uniqueness");
        foreach (var condition in new[] { "o.CustomerId=c.Id OR o.Tenant=c.Tenant", "CAST(o.CustomerId AS int)=c.Id",
            "o.CustomerId=c.Id AND o.Tenant=c.Id", "o.Tenant=c.Id", "o.CustomerId=c.Id AND o.x=1", "CustomerId=c.Id" })
            check((await Run(join + condition, "partialKey", "relationship")).Items.All(i => i.Key is null),
                "incomplete, ambiguous or non-conjunctive predicates cannot support key suggestions");
        const string builtin = "SELECT /* 😀 */ SUBSTRING('abc', 2, 1)";
        var built = await Bind(service, builtin, families: ["argument"]);
        check(built.Items is [_, { Argument: { Routine: "builtIn", Parameter: "expression", Literal: true } },
            { Argument.Parameter: "start" }, { Argument.Parameter: "length" }] &&
            builtin[built.Items[1].Span.Start..built.Items[1].Span.End] == "'abc'", "SQL Server built-in roles match positional operands");
        const string wrapped = "SELECT SUBSTRING(('abc'), (@start), (2))";
        var args = await Bind(service, wrapped, families: ["argument"]);
        check(args.Items is [_, { Argument.Literal: true }, { Argument.SameName: true }, { Argument.Literal: true }] &&
            wrapped[args.Items[1].Span.Start..args.Items[1].Span.End] == "('abc')",
            "SQL Server filters use the parenthesized value and retain the entire argument span");
        foreach (var (name, arity) in new[] { ("SUBSTRING", 3), ("DATEFROMPARTS", 3), ("REPLACE", 3),
            ("CHARINDEX", 2), ("CHARINDEX", 3), ("REPLICATE", 2) })
        {
            var roles = QueryHintRelationships.BuiltIn(false, name, arity);
            check(roles?.Length == arity && TsqlCatalog.FunctionMap[name].Signatures is [var signature] &&
                roles.All(role => signature.Contains(role.Name, StringComparison.Ordinal)),
                "SQL Server argument roles agree with the single " + name + " signature");
        }
        var proc = await Run("DECLARE @status int; EXEC @status = app.SaveAmount 5, @status OUTPUT", "argument");
        check(proc.Items is [_, { Argument: { Routine: "procedure", Parameter: "@amount", Mode: "IN", Type: "int", Literal: true } },
            { Argument: { Parameter: "@status", Mode: "INOUT", SameName: true, Literal: false } }],
            "procedure argument positions exclude the return assignment and preserve output mode");
        var inspected = await Run("DECLARE @status int; EXEC @status = app.SaveAmount 5, @status OUTPUT", "objectPeek", "argument");
        check(inspected.Items is [{ Kind: "scope" }, { Scope: 0, Object: { Kind: "procedure", Path: ["Keys", "app", "SaveAmount"] } },
            { Scope: 0, Argument.Parameter: "@amount" }, { Scope: 0, Argument.Parameter: "@status" }],
            "procedure inspection and positional arguments share a single execution scope");
        check((await Run("SELECT app.Tax(42)", "argument")).Items is [_, { Argument: { Routine: "udf", Parameter: "@amount" } }],
            "SQL Server scalar routine uses an exact schema and typed ordinal");
        foreach (var sql in new[] { "EXEC app.SaveAmount @amount=7, @status=1", "EXEC ('SELECT 1')", "EXEC app.SaveAmount 1",
            "EXEC @name 1", "EXEC app.SaveAmount 1,2 OUTPUT", "SELECT app.Tax(1,2)", "SELECT app.Ambiguous(1)", "SELECT app.Unknown(5)" })
            check((await Run(sql, "argument")).Items.All(i => i.Argument is null), "no guessed overload, named, missing or dynamic argument");
        var implicitWrite = await Run("INSERT app.Plain VALUES (1,2), (3,4)", "insertTarget");
        check(implicitWrite.Items.Where(i => i.Kind == "target").ToArray() is
            [{ Implicit: true, Name: { Value: "first", Evidence: "index" } }, { Implicit: true, Name.Value: "second" }] &&
            implicitWrite.Edges is [{ To: 1, Evidence: "index" }, { To: 2 }, { To: 1 }, { To: 2 }],
            "verified ordered SQL table columns bind every VALUES row independent of index traversal order");
        const string projected = "INSERT app.Plain SELECT o.* FROM app.Orders AS o";
        var mapped = await Run(projected, "insertTarget", "starPreview", "argument", "narrowing");
        check(mapped.Items.Where(i => i.Kind == "target").ToArray() is
                [{ Implicit: true, Name: { Value: "first", Evidence: "index" }, Type: { Value.Base: "int", Evidence: "index" } },
                    { Implicit: true, Name.Value: "second", Type.Value.Base: "int" }] &&
            mapped.Items.All(i => i.Conversion is null) && mapped.Items.Any(i => i is { Parent: 0, WildcardMatch: "position" }) &&
            mapped.Items.Single(i => i.Kind == "star").Source is { } src &&
            mapped.Items[src].Path is ["Keys", "app", "Orders"] &&
            mapped.Projections is [{ Columns: ["CustomerId", "Tenant"] }] && mapped.Edges.Count == 0,
            "implicit INSERT keeps an ordered hot projection and waits for the entire wildcard before assigning");
        var mixed = await Run(projected + " UNION ALL SELECT SUBSTRING('abc', 1, 2), 7", "insertTarget", "argument");
        check(mixed.Items.Count(i => i.Implicit == true && i.Name?.Evidence == "index") == 2 &&
            mixed.Items.Count(i => i.WildcardMatch == "position") == 2 &&
            mixed.Items.Count(i => i.Argument is not null) == 3 && mixed.Edges.Count == 0 &&
            mixed.Projections is [{ Path: ["Keys", "app", "Orders"], Columns: ["CustomerId", "Tenant"], Types: null }],
            "an implicit target and argument roles keep the wildcard route without pairing a partial set or enabling preview types");
        var independent = await Run("INSERT app.IdentityTable SELECT 1 AS n", "outputType", "argument");
        check(Outputs(independent) is [{ Type.Value.Base: "int" }] && independent.Edges.Count == 0 &&
            independent.Items.All(i => i.Kind != "target" && i.Destination is null),
            "projection hints remain available when omitted target mapping is disabled");
        const string rowSql = "DECLARE @t TABLE (id int); INSERT @t VALUES (CAST(7 AS tinyint)), (CAST(NULL AS tinyint))";
        var rowTypes = await Bind(service, rowSql, families: ["outputType"]);
        var rowStates = await Bind(service, rowSql, families: ["nullability"]);
        check(!rowTypes.IsIncomplete && !rowStates.IsIncomplete &&
            rowTypes.Items.Where(i => i.Form is not null).ToArray() is
                [{ Type.Value.Base: "tinyint", Nullable: null }, { Type.Value.Base: "tinyint", Nullable: null }] &&
            rowStates.Items.Where(i => i.Form is not null).ToArray() is
                [{ Type: null, Nullable.Value: false }, { Type: null, Nullable.Value: true }] &&
            rowTypes.Items.Concat(rowStates.Items).All(i => i.Kind != "target" && i.Destination is null) &&
            rowTypes.Edges.Count == 0 && rowStates.Edges.Count == 0,
            "SQL Server VALUES inputs retain independent type and nullability without requesting implicit targets");
        var unknownRows = await Run("INSERT app.IdentityTable VALUES (CAST(7 AS tinyint))", "outputType", "insertTarget");
        check(unknownRows.IsIncomplete && Outputs(unknownRows) is [{ Type.Value.Base: "tinyint" }] &&
            unknownRows.Items.All(i => i.Kind != "target" && i.Destination is null) && unknownRows.Edges.Count == 0,
            "an unproved SQL Server destination cannot hide a VALUES input or authorize a positional link");
        check(await Bind(service, "INSERT T VALUES (1), (2,3)", families: ["outputType"]) is
            { IsIncomplete: true, Edges.Count: 0 }, "SQL Server still detects uneven VALUES rows without a destination list");
        foreach (var unpaired in new[] { await Run(projected, "starCount"),
            await Run(projected.Replace("app.Plain", "app.IdentityTable"), "insertTarget", "starCount") })
            check(unpaired.Projections is [{ Columns: ["CustomerId", "Tenant"] }] &&
                unpaired.Items.All(i => i.Kind != "target" && i.Destination is null && i.ReturnsRows is null) &&
                unpaired.Edges.Count == 0, "a disabled or unproved target leaves independent star evidence intact");

        foreach (var family in new[] { "implicitConversion", "narrowing" })
        {
            var catalogWrite = await Run("DECLARE @b bigint; INSERT app.Plain SELECT @b, 2", family);
            var localWrite = await Run("DECLARE @b bigint; DECLARE @t TABLE (id int); INSERT @t VALUES (@b)", family);
            foreach (var (write, provenance) in new[] { (catalogWrite, "index"), (localWrite, "syntax") })
                check(write.Items.Any(i => i is { Implicit: true, Type.Value.Base: "int" } && i.Type.Evidence == provenance) &&
                    write.Edges.Any(e => e.Kind == "assigns" && e.Evidence == provenance) &&
                    write.Items.Where(i => i.Conversion is not null).ToArray() is
                        [{ Conversion: { Context: "write", From.Base: "bigint", To.Base: "int", Explicit: false } }],
                    "a conversion-only request can prove a declared or indexed implicit assignment");
            foreach (var sql in new[] { "DECLARE @b bigint; INSERT app.IdentityTable SELECT @b",
                "DECLARE @b bigint; INSERT app.UnknownShape VALUES (@b)",
                "DECLARE @b bigint; CREATE TABLE #t(id int IDENTITY, k int); INSERT #t VALUES (@b)" })
            {
                var unproved = await Run(sql, family);
                check(!unproved.Items.Any(i => i.Kind == "target" || i.Conversion?.Context == "write") &&
                    !unproved.Edges.Any(e => e.Kind == "assigns"), "conversion requests cannot bypass the write eligibility proof");
            }
        }
        const string shadow = "DECLARE @b bigint; WITH Plain AS (SELECT CustomerId AS [first], Tenant AS [second] FROM app.Orders) INSERT Plain";
        var implicitCte = await Run(shadow + " SELECT @b, 1", "insertTarget", "implicitConversion", "outputType");
        var explicitCte = await Run(shadow + " ([first], [second]) SELECT @b, 1", "insertTarget", "implicitConversion");
        check(implicitCte.Items.All(i => i.Kind != "target" && i.Conversion is null) &&
            implicitCte.Edges.All(e => e.Kind != "assigns") && Outputs(implicitCte).Any(o => o.Type?.Value?.Base == "bigint") &&
            explicitCte.Items.Count(i => i.Kind == "target" && i.Type is null) == 2 && explicitCte.Items.All(i => i.Conversion is null) &&
            explicitCte.Edges.Count(e => e.Kind == "assigns") == 2,
            "a CTE destination cannot inherit implicit order, explicit types or assignment conversions from a physical namesake");

        var wide = "DECLARE @n smallint, @b bigint; SELECT p.*, " +
            string.Join(',', Enumerable.Repeat("@n+@b", QueryHintBuilder.MaxItems / 2)) + " FROM app.Plain p";
        check(await Run(wide, "starCount") is { Projections: [{ Columns: ["first", "second"] }] } &&
            await Run(wide, "starCount", "implicitConversion") is { Items.Count: 0, Edges.Count: 0, Projections: null, Reasons: ["budget"] },
            "late conversion growth drops the full wildcard graph before publishing projections");

        var reviewed = await Run(join.Replace("c.Id", "o.*, SUBSTRING('abc', 1, 2)") + predicate,
            "relationship", "partialKey", "argument", "starCount");
        check(reviewed.Items.Count(i => i.Argument is not null) == 3 && reviewed.Items.Single(i => i.Key is not null).Key?.Unique is true &&
            reviewed.Items.Single(i => i.Kind == "star").Source is { } reviewedSource &&
            reviewed.Items[reviewedSource].Path is ["Keys", "app", "Orders"],
            "late review sites do not shift a joined wildcard's source identity");

        const string all = "DECLARE @n bigint; SELECT o.*, c.Id, o.CustomerId+@n, SUBSTRING('abc', 1, 2) " +
            "FROM app.Orders o LEFT JOIN app.Customers c ON " + predicate;
        var combined = await Run(all, "relationship", "argument", "starPreview", "outputType", "nullability", "implicitConversion");
        check(Outputs(combined) is [{ Kind: "star", Source: { } input }, { Type.Value.Base: "int",
                Nullable: { Value: true, Evidence: "inferred" }, NullExtended: null }, { Type.Value.Base: "bigint" }, _] &&
            combined.Items[input].Path is ["Keys", "app", "Orders"] && combined.Items.Count(i => i.Argument is not null) == 3 &&
            combined.Items.Any(i => i.Key?.Unique == true) && combined.Items.Any(i =>
                i.Conversion is { Context: "expression", Column: true, From.Base: "int", To.Base: "bigint" }),
            "join, argument and wildcard sites coexist with conversion facts and an outer join with unknown source nullability");

        const string script = "DECLARE @t TABLE (a int, b int); SELECT SUBSTRING('abc', 1, 2); " +
            "INSERT @t SELECT s.* FROM (SELECT 1 AS x, 2 AS y) AS s";
        var at = script.IndexOf("INSERT", StringComparison.Ordinal);
        var focused = await Bind(service, script, families: ["trace", "argument"], focus: new(at, at + 6));
        check(focused.Items.Count(i => i.Implicit == true && i.Name?.Evidence == "syntax") == 2 &&
            focused.Items.Any(i => i.Usage == "write") && focused.Items.All(i => i.Argument is null) &&
            focused.Items.Single(i => i.Kind == "star").Source is { } local && focused.Items[local].Local == true &&
            focused.Edges.All(e => e.Kind != "assigns"),
            "focus retains the table variable and wildcard source without a previous statement's argument roles");
        foreach (var name in new[] { "Generated", "IdentityTable", "HiddenTable", "UnknownShape", "ComputedTable", "RowVersionTable" })
            check((await Run("INSERT app." + name + " VALUES (1)", "insertTarget")).Edges.Count == 0,
                "uncertain write eligibility or generated columns suppress implicit targets");
        foreach (var special in new[] { "OrderHistory", "RemoteTable", "GraphEdges", "SystemOwner" })
        {
            var omitted = await Run($"INSERT app.{special} VALUES (1)", "insertTarget");
            var specified = await Run($"INSERT app.{special}(v) VALUES (1)", "insertTarget");
            check(omitted.Items.All(i => i.Implicit is null) && omitted.Edges.Count == 0 &&
                specified.Edges is [{ Kind: "assigns", Evidence: "syntax" }],
                "only the explicit list proves a destination on a special owner: " + special);
        }
        check((await Run("CREATE TABLE #tmp (k int IDENTITY, v int); INSERT #tmp VALUES (3)", "insertTarget")).Edges.Count == 0 &&
            (await Run("DECLARE @t TABLE (a int, b int); INSERT @t SELECT 1,2", "insertTarget")).Edges.Count == 2,
            "only plain temporary column declarations prove a target list");
        check(before == (data.Recency.NamesStamp, data.Recency.ChildrenStamp) && !data.HasLookup && !data.Leased(IndexLedgerTier.Children),
            "relationship probes neither admit index arrays nor touch hot-tier recency");
        check((await Run("INSERT app.BadOrder VALUES (1,2)", "insertTarget")).Edges.Count == 0 &&
            (await Run("INSERT app.Ordinals VALUES (2,5)", "insertTarget")).Items.Where(x => x.Kind == "target")
                .Select(x => x.Name?.Value).SequenceEqual(["two", "five"]),
            "omitted targets require distinct column IDs ordered numerically even when dropped columns leave gaps");
        index.Put(RelationshipCatalog(caseSensitive: true));
        check((await Run(join + folded, "relationship")).Items.All(i => i.Key is null) &&
            (await Run(join + predicate, "relationship")).Items.Any(i => i.Key?.Unique is true),
            "case-sensitive databases require exact spelling");
        foreach (var status in new[] { SqlKeyFlags.NotTrusted, SqlKeyFlags.NotForReplication })
        {
            index.Put(RelationshipCatalog(foreignStatus: status));
            check((await Run(join + predicate, "relationship")).Items.Any(i => i.Key is { Enforcement: "declared", Unique: null }) &&
                (await Run(join + "o.CustomerId=c.Id", "partialKey")).Items.Any(i => i.Key is { Enforcement: "declared", Unique: null }),
                "untrusted or replication-dependent references remain declared-only");
        }
        index.Put(RelationshipCatalog(filtered: true));
        check((await Run(join + predicate, "relationship")).Items.Any(i => i.Key is { Unique: null }),
            "a filtered index cannot support declared multiplicity");
        index.Put(RelationshipCatalog(disabled: true));
        check((await Run(join + predicate, "relationship")).Items.Any(i => i.Key is { Enforcement: "declared", Unique: null }),
            "disabled references have no enforcement or uniqueness claim");
        index.Put(RelationshipCatalog(conflict: true));
        check((await Run(join + "o.CustomerId=c.Id", "partialKey")).Items.All(i => i.Key is null),
            "two competing references suppress partial-key hints");
    }

    private static DatabaseIndex RelationshipCatalog(bool filtered = false, bool disabled = false, bool conflict = false,
        bool caseSensitive = false, SqlKeyFlags foreignStatus = 0)
    {
        var b = new ObjectTable.Builder();
        var d = b.Details;
        d.IncludeSqlMetadata = true;
        int Add(string kind, string name, int parent = -1, string? subtype = null, bool system = false)
        {
            b.Text("app");
            b.Text(name);
            var at = b.Add(kind, kind + "s", subtype, parent == -1 ? "app" : null, name, null, system);
            if (parent != -1) b.Attach(at, parent, false);
            return at;
        }
        var number = d.AddType(b.Text("int"), -1, 56, 56, false, false);
        var stamp = d.AddType(b.Text("timestamp"), -1, 189, 189, false, false);
        const SqlColumnFlags known = SqlColumnFlags.GeneratedKnown | SqlColumnFlags.HiddenKnown |
            SqlColumnFlags.ColumnSetKnown | SqlColumnFlags.SparseKnown;
        void Field(int owner, string name, short ordinal, TypedFlags flags = 0, byte? generated = 0, bool timestamp = false) =>
            d.SetTyped(Add("column", name, owner), timestamp ? stamp : number, 4, 10, 0, ordinal, flags,
                generated is null ? 0 : known, generated);
        var customer = Add("table", "Customers");
        var orders = Add("table", "Orders");
        Field(orders, "CustomerId", 1);
        Field(orders, "Tenant", 2);
        Field(customer, "Id", 1);
        Field(customer, "Tenant", 2);
        d.StartKey(Add("index", "ux_customers", customer), -1,
            SqlKeyFlags.Index | SqlKeyFlags.Unique | (filtered ? SqlKeyFlags.Filtered : 0));
        d.AddKeyColumn(1, 0, 0);
        d.AddKeyColumn(2, 0, 0);
        for (int i = 0; i < (conflict ? 2 : 1); i++)
        {
            d.StartKey(Add("key", i == 0 ? "fk_orders" : "other", orders, "foreign"), customer,
                SqlKeyFlags.ForeignKey | foreignStatus | (disabled ? SqlKeyFlags.Disabled : 0));
            d.AddKeyColumn(1, 1, 0);
            d.AddKeyColumn(2, 2, 0);
        }
        var proc = Add("procedure", "SaveAmount");
        d.SetTyped(Add("parameter", "@amount", proc), number, 4, 10, 0, 1, 0);
        d.SetTyped(Add("parameter", "@status", proc), number, 4, 10, 0, 2, TypedFlags.Output);
        foreach (var function in new[] { "Tax", "Ambiguous", "Ambiguous" })
            d.SetTyped(Add("parameter", "@amount", Add("function", function, subtype: "scalar")), number, 4, 10, 0, 1, 0);
        var plain = Add("table", "Plain");
        Field(plain, "second", 2);
        Field(plain, "first", 1);
        var gapped = Add("table", "Ordinals");
        Field(gapped, "five", 5);
        Field(gapped, "two", 2);
        var duplicate = Add("table", "BadOrder");
        Field(duplicate, "x", 1);
        Field(duplicate, "y", 1);
        Field(Add("table", "Generated"), "v", 1, generated: 1);
        Field(Add("table", "OrderHistory", subtype: "history"), "v", 1);
        Field(Add("table", "RemoteTable", subtype: "external"), "v", 1);
        Field(Add("table", "GraphEdges", subtype: "graphEdge"), "v", 1);
        Field(Add("table", "SystemOwner", system: true), "v", 1);
        Field(Add("table", "IdentityTable"), "v", 1, TypedFlags.Identity);
        Field(Add("table", "ComputedTable"), "v", 1, TypedFlags.Computed);
        Field(Add("table", "HiddenTable"), "v", 1, TypedFlags.Hidden);
        Field(Add("table", "UnknownShape"), "v", 1, generated: null);
        Field(Add("table", "RowVersionTable"), "v", 1, timestamp: true);
        return new("Keys", b.Build(), 0, 0, 0) { CaseSensitive = caseSensitive };
    }
}
