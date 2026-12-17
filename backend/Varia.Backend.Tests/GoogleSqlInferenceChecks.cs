using Google.Apis.Bigquery.v2.Data;
using Google.Apis.Json;
using Varia.Backend.Language;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

internal static partial class GoogleSqlQueryHintChecks
{
    private static void Inference(Action<bool, string> check)
    {
        WildcardConversions(check);
        const string exact = "SELECT CAST(18014398509481984 AS FLOAT64), CAST(18014398509481985 AS FLOAT64), " +
            "CAST(9223372036854775807 AS FLOAT64), CAST(-9223372036854775808 AS FLOAT64)";
        check(Bind(exact, ["narrowing"]).Items.Where(i => i.Conversion is not null).Select(i => i.Conversion).ToArray()
            is [{ IntegerFits: true }, { IntegerFits: null }, { IntegerFits: null }, { IntegerFits: true }],
            "only exactly representable integers above 2^53 rule out floating-point precision loss");
        const string signedLiterals = "SELECT -1, -(1), (+2.5), +((2.5)), -(1 + 2)";
        var signedOutputs = Bind(signedLiterals).Items.Skip(1).ToArray();
        check(signedOutputs.Select(i => i.Form).SequenceEqual(["literal", "literal", "literal", "literal", "expression"]) &&
            signedOutputs.Select(i => i.Type?.Value?.Base).SequenceEqual(["INT64", "INT64", "FLOAT64", "FLOAT64", "INT64"]) &&
            signedLiterals[signedOutputs[3].Span.Start..signedOutputs[3].Span.End] == "+((2.5))",
            "signed numbers retain literal filtering and the whole output span through parentheses");
        var numbers = Bind("SELECT 1 + 2, 1 / 2, 3 * NUMERIC '1.1', NUMERIC '2' - BIGNUMERIC '3', 1 + 1.2, 'ab' || 'c'");
        check(!numbers.IsIncomplete && numbers.Items.Skip(1).Select(i => i.Type?.Value?.Base)
            .SequenceEqual(["INT64", "FLOAT64", "NUMERIC", "BIGNUMERIC", "FLOAT64", "STRING"]),
            "GoogleSQL arithmetic follows numeric signatures, including INT64 division and concatenation");
        check(Bind("SELECT IF(TRUE, 1, NUMERIC '2'), COALESCE(NULL, 2), IFNULL(SAFE_CAST('x' AS INT64), 0), " +
            "CASE WHEN TRUE THEN 1 END, CASE WHEN FALSE THEN NULL ELSE NULL END").Items is
            [_, { Type.Value.Base: "NUMERIC", Nullable.Value: false }, { Type.Value.Base: "INT64", Nullable.Value: false },
                { Type.Value.Base: "INT64", Nullable.Value: false }, { Type.Value.Base: "INT64", Nullable.Value: true },
                { Type.Value.Base: "INT64", Nullable.Value: true }], "conditional supertypes distinguish an absent ELSE and NULL-only sets");
        check(Bind("SELECT COUNT(*), SUM(x), AVG(x), MIN(x), ARRAY_AGG(x) FROM UNNEST([1,2]) AS x").Items is
            [_, { Type.Value.Base: "INT64", Computation: "aggregate", Nullable.Value: false },
                { Type.Value.Base: "INT64", Nullable.Value: true }, { Type.Value.Base: "FLOAT64" },
                { Type.Value.Base: "INT64" }, { Type.Value.Base: "ARRAY<INT64>" }],
            "GoogleSQL built-in aggregate results use the bound UNNEST element type");
        check(Bind("SELECT ROW_NUMBER() OVER (), AVG(n) OVER (ORDER BY n) FROM UNNEST([NUMERIC '1']) n").Items is
            [_, { Type.Value.Base: "INT64", Computation: "window" }, { Type.Value.Base: "NUMERIC", Computation: "window" }],
            "analytic calls preserve the result type and identify window computations");
        check(Bind("SELECT STRUCT(7 AS x), STRUCT(7 AS x).x, [1, 2], [1, 2][SAFE_OFFSET(3)], CAST([1] AS ARRAY<INT64>)").Items is
            [_, { Type.Value.Base: "STRUCT<INT64>" }, { Type.Value.Base: "INT64", Nullable.Value: false },
                { Type.Value.Base: "ARRAY<INT64>" }, { Type.Value.Base: "INT64", Nullable.Value: true },
                { Type.Value.Base: "ARRAY<INT64>" }], "array, struct and safe element access retain separate shape and nullability");
        check(Bind("SELECT [STRUCT(7 AS id, [STRUCT('x' AS code)] AS tags)], STRUCT(1 AS id, @p AS untyped)").Items is
            [_, { Type.Value.Base: "ARRAY<STRUCT<INT64, ARRAY<STRUCT<STRING>>>>" }, { Type.Value.Base: "STRUCT" }] &&
            Bind("SELECT STRUCT(" + string.Join(',', Enumerable.Range(1, 64).Select(i => $"1 AS col{i}")) + ")").Items is
            [_, { Type.Value.Base: "STRUCT" }], "nested labels omit field names and fall back as a unit for unknown or wide shapes");
        static string Nested(int count) => Enumerable.Range(0, count).Aggregate("1", (value, _) => $"STRUCT({value} AS x)");
        var deep = Bind($"SELECT {Nested(8)}, {Nested(9)}, {Nested(9)}{string.Concat(Enumerable.Repeat(".x", 9))}");
        check(deep.Items is [_, { Type.Value.Base: { } full }, { Type.Value.Base: "STRUCT" }, { Type.Value.Base: "INT64" }] &&
            full.Count(c => c == '<') == 8 && full.Count(c => c == '>') == 8,
            "the eight-level display budget collapses a deeper label without dropping a provable field path");
        foreach (var sql in new[] { "WITH c AS (SELECT 7 AS n FROM UNNEST(@items) x) SELECT c.n FROM c",
            "SELECT c.n FROM (SELECT 7 AS n FROM UNNEST(@items) x) c" })
        foreach (var extra in new[] { "insertTarget", "setMapping", "lineage", "starAction", "implicitConversion", "narrowing" })
        {
            var retained = Bind(sql, ["outputType", "nullability", extra]);
            check(retained.Items.Where(i => i.Kind == "output").ToArray() is
                [{ Type.Value.Base: "INT64", Nullable.Value: false }, { Type.Value.Base: "INT64", Nullable.Value: false }] &&
                retained.Edges.Count == 0, extra + " preserves an independent constant above an opaque array");
        }
        foreach (var clause in new[] { "ORDER BY", "GROUP BY" })
        foreach (var ordinalFamilies in new string[][] { ["ordinal"], ["ordinal", "lineage"] })
        {
            var arrayOrdinal = Bind($"WITH c AS (SELECT x AS v FROM UNNEST(@items) x {clause} 1) SELECT v FROM c",
                ordinalFamilies);
            check(arrayOrdinal.Items.Single(i => i.Kind == "ordinal").Output is { } targetOutput &&
                arrayOrdinal.Items[targetOutput] is { Kind: "output", Name.Value: "v", Type: null } &&
                arrayOrdinal.Edges.Count == 0 && arrayOrdinal.Items.All(i => i.DefinitionId is null),
                "an unverified array can support positional links without proving the value's origin");
        }
        const string implicitArray = "WITH c AS (SELECT 7 AS n FROM (SELECT @items AS xs) d CROSS JOIN d.xs x) SELECT c.n FROM c";
        foreach (var families in new string[][] { ["outputType"], ["outputType", "lineage"],
            ["outputType", "insertTarget"], ["outputType", "starAction"] })
        {
            var retained = Bind(implicitArray, families);
            check(retained.Items.Count(i => i is { Kind: "output", Type.Value.Base: "INT64" }) == 2 &&
                retained.Edges.Count == 0, "an implicit unknown array preserves independent output types without an origin");
        }
        var foldedSources = Bind("SELECT `né` FROM (SELECT 1 AS `Né`) a CROSS JOIN (SELECT 's' AS `né`) b",
            ["outputType", "lineage"]);
        check(foldedSources.Items.Last(i => i.Kind == "output") is { Type: null, Origin: null, Relation: null } &&
            foldedSources.Edges.Count == 0, "a competing local case variant suppresses both type and lineage");
        var mixedArray = Bind("WITH c AS (SELECT 7 AS n, x AS v FROM UNNEST(@items) x) " +
            "SELECT c.*, c.n AS k, c.v AS u FROM c", ["starAction", "lineage", "outputType"]);
        check(mixedArray.Items.Any(i => i is { Kind: "output", Name.Value: "k", Type.Value.Base: "INT64" }) &&
            mixedArray.Items.Any(i => i is { Kind: "output", Name.Value: "u", Type: null, Origin: null }) &&
            mixedArray.Items.Single(i => i.Kind == "star").Source is { } id &&
            mixedArray.Items[id] is { Local: true, DefinitionId: null, Usage: null },
            "an unknown array leaves the wildcard shape and independent types intact without inventing origins");
        const string pair = "(x.a, x.b).a FROM (SELECT 1 AS a, 2 AS b) x";
        check(Bind("SELECT " + pair).Items.All(i => i.Kind != "output" || i.Span.Start != 7 || i.Type is null) &&
            Bind("SELECT STRUCT" + pair).Items.Any(i => i.Kind == "output" && i.Span.Start == 7 && i.Type?.Value?.Base == "INT64"),
            "only STRUCT inherits field names from path expressions, never an anonymous tuple");
        check(Bind("SELECT item.x, idx FROM UNNEST([STRUCT(7 AS x)]) AS item WITH OFFSET AS idx").Items is
            [_, { Type.Value.Base: "INT64", Nullable.Value: false }, { Type.Value.Base: "INT64", Nullable.Value: false }],
            "UNNEST exposes struct fields and an independent INT64 offset");
        check(Bind("SELECT entry.code FROM UNNEST([STRUCT(1 AS code), STRUCT(2 AS code)]) entry").Items is
            [_, { Type.Value.Base: "INT64", Nullable.Value: false }] &&
            Bind("SELECT STRUCT<code INT64>(1).code").Items is [_, { Type.Value.Base: "INT64", Nullable.Value: false }],
            "typed and inferred struct constructors expose only fields from a confirmed layout");
        check(Bind("DECLARE x ARRAY<STRING(20)>; SELECT y FROM UNNEST(x) y;", ["outputType"]).Items is
            [_, { Type.Value.Base: "STRING", Type.Value.Capacity: null }], "array declarations preserve element type but drop capacities on read");
        check(Bind("DECLARE n NUMERIC(8,2); DECLARE b BYTES(4); SELECT n, b, n + 1, n + 1.25", ["outputType"]).Items is
            [_, { Type.Value.Base: "NUMERIC", Type.Value.Precision: null }, { Type.Value.Base: "BYTES", Type.Value.Capacity: null },
                { Type.Value.Base: "NUMERIC" }, { Type.Value.Base: "NUMERIC" }], "declaration facets and floating-literal coercion");
        check(Bind("SELECT CAST(1 AS NUMERIC) + x, CAST(1 AS NUMERIC) + STRUCT(1.25 AS y).y, " +
            "CAST(1 AS NUMERIC) + [1.25][OFFSET(0)] FROM UNNEST([1.25]) x",
            ["outputType"]).Items is [_, { Type.Value.Base: "FLOAT64" }, { Type.Value.Base: "FLOAT64" }, { Type.Value.Base: "FLOAT64" }],
            "materialized float fields and array elements do not retain literal-only coercions");
        check(Bind("WITH c AS (SELECT 1 x UNION ALL SELECT NUMERIC '2' x) SELECT c.x FROM c").Items.Last() is
            { Type.Value.Base: "NUMERIC", Nullable.Value: false }, "a local read observes the common set type, never just the first branch");
        foreach (var (left, operation, right, nullable) in new[]
        {
            ("1", "UNION ALL", "CAST(NULL AS INT64)", true),
            ("1", "EXCEPT DISTINCT", "CAST(NULL AS INT64)", false),
            ("CAST(NULL AS INT64)", "EXCEPT DISTINCT", "1", true),
            ("CAST(NULL AS INT64)", "INTERSECT DISTINCT", "1", false),
            ("1", "INTERSECT DISTINCT", "CAST(NULL AS INT64)", false)
        })
        {
            var sql = $"WITH c AS (SELECT {left} AS n {operation} SELECT {right}) SELECT c.n FROM c";
            foreach (var families in new string[][] { Both, ["nullability"] })
                check(Bind(sql, families).Items.Last().Nullable?.Value == nullable,
                    "the result of " + operation + " has its own nullability independently of the input labels");
        }
        const string byName = "SELECT 1 id, 'x' label UNION ALL BY NAME SELECT 'y' label, 2.0 id";
        check(Bind(byName, ["setMapping"]).Items is
            [_, _, { Type.Value.Base: "INT64", SetType.Value.Base: "FLOAT64" }, { Type.Value.Base: "STRING" },
                _, { Type.Value.Base: "STRING" }, { Type.Value.Base: "FLOAT64" }],
            "setMapping alone includes the local and result types for independently configured type detail");
        const string declarations = "CREATE TEMP TABLE x AS SELECT CAST(1 AS NUMERIC) amount; " +
            "CREATE TEMP TABLE y (t STRING(10)); ";
        var targetsOnly = Bind(declarations + "INSERT y(t) VALUES ('a'); INSERT x(amount) VALUES (2)", ["insertTarget"]);
        check(targetsOnly.Items.All(i => i.Span.Start >= declarations.Length && i.DeclarationKind is null && i.Origin is null) &&
            targetsOnly.Items.Where(i => i.Kind == "target").ToArray() is
                [{ Name.Value: "t", Implicit: null, Type.Value.Capacity: { Size: 10, Unit: "characters" } },
                    { Name.Value: "amount", Implicit: null, Type.Value.Base: "NUMERIC" }] &&
            targetsOnly.Items.Where(i => i.Kind == "output").ToArray() is [{ Type: null }, { Type: null }] &&
            targetsOnly.Edges is [{ Kind: "assigns", From: 3, To: 1 }, { Kind: "assigns", From: 7, To: 5 }],
            "insertTarget retains each private declaration's type as provisional graph IDs are reused");
        var setsOnly = Bind(declarations + "SELECT x.amount, y.t FROM x CROSS JOIN y UNION ALL SELECT 2, 'more'", ["setMapping"]);
        check(setsOnly.Items.All(i => i.Span.Start >= declarations.Length && i.DeclarationKind is null && i.Origin is null) &&
            setsOnly.Items.Where(i => i.Kind == "output").ToArray() is
                [{ Type.Value.Base: "NUMERIC", SetType.Value.Base: "NUMERIC" },
                    { Type.Value: { Base: "STRING", Capacity: null }, SetType.Value.Base: "STRING" },
                    { Type.Value.Base: "INT64" }, { Type.Value.Base: "STRING" }] &&
            setsOnly.Edges is [{ Kind: "branch", From: 5, To: 2 }, { Kind: "branch", From: 6, To: 3 }],
            "setMapping uses private CTAS and declared field types without publishing their scopes or read capacities");
        check(Bind("CREATE TEMP TABLE dst AS SELECT [STRUCT(1 AS id)] AS items; " +
            "INSERT dst(items) SELECT [STRUCT(2 AS id)]", ["insertTarget"]).Items.Single(i => i.Kind == "target")
                .Type?.Value?.Base == "ARRAY<STRUCT<INT64>>",
            "a CTAS destination retains the proven nested layout independently of output labels");
        const string parameterized = "CREATE TEMP TABLE dst(s STRING(2), b BYTES(3), n NUMERIC(5,2)); ";
        foreach (var statement in new[] { "INSERT dst VALUES ('four', b'xyz', 1)", "INSERT dst SELECT 'four', b'xyz', 1" })
        {
            var sql = parameterized + statement;
            var inferredList = Bind(sql, ["insertTarget"]);
            check(inferredList.Items.All(i => i.Span.Start >= parameterized.Length && i.DeclarationKind is null) &&
                inferredList.Items.Where(i => i.Kind == "target").ToArray() is
                [{ Implicit: true, Type.Value.Capacity: { Size: 2, Unit: "characters" } },
                    { Implicit: true, Type.Value.Capacity: { Size: 3, Unit: "bytes" } },
                    { Implicit: true, Type.Value: { Precision: 5, Scale: 2 } }] &&
                Bind(sql, ["narrowing"]).Items.Any(i => i.Conversion is { Context: "write", CertainLoss: true, To.Base: "STRING" }),
                "a simple parameterized declaration proves implicit order and write checks without output labels");
        }
        foreach (var column in new[] { "STRING(0)", "NUMERIC(2,3)", "BYTES(2) DEFAULT b'x'", "ARRAY<INT64>" })
            check(Bind($"CREATE TEMP TABLE dst(x {column}); INSERT dst VALUES (1)", ["insertTarget", "narrowing"]).Items
                .All(i => i.Kind != "target" && i.Conversion is null),
                "a malformed, modified or non-scalar declaration cannot establish implicit destination order");
        const string joinedWrite = "CREATE TEMP TABLE t AS SELECT r.i AS v FROM (SELECT 1 AS x) l " +
            "LEFT JOIN (SELECT 2 AS i) r ON FALSE; INSERT t(v) VALUES (1); SELECT v FROM t";
        foreach (var families in new string[][] { ["nullability"], Both, ["nullability", "insertTarget", "trace"] })
            check(Bind(joinedWrite, families).Items.Where(i => i is { Kind: "output", Name.Value: "v" }).ToArray() is
                [{ Nullable: { Value: true, Evidence: "inferred" }, NullExtended: true }, { Nullable: null, NullExtended: null }],
                "a write retires outer-join null extension with the creating projection's nullability");
        foreach (var source in new[] { "UNNEST([1]) i", "(SELECT [1] AS vals) d CROSS JOIN d.vals i",
            "(SELECT [1] AS vals) d CROSS JOIN UNNEST(d.vals) i" })
            foreach (var family in new[] { "insertTarget", "trace" })
            {
                var mapped = Bind("INSERT dst(v) SELECT i FROM " + source, [family]);
                check(mapped.Edges.Where(e => e.Kind == "assigns").ToArray() is [{ From: var output, To: var destination }] &&
                    mapped.Items[output] is { Name.Value: "i", Type: null, Nullable: null, Origin: null } &&
                    mapped.Items[destination] is { Kind: "target", Name.Value: "v" } && mapped.Items.All(i => i.Type is null),
                    $"GoogleSQL {family} preserves explicit writes across {source} without publishing inferred fields or a guessed origin");
            }
        const string arrays = "WITH c AS (SELECT [1] AS vals UNION ALL SELECT [CAST(NULL AS INT64)] AS vals) " +
            "SELECT i FROM c d CROSS JOIN d.vals i";
        check(Bind(arrays).Items.Last(i => i.Kind == "output") is { Type.Value.Base: "INT64", Nullable.Value: true },
            "the element of a local array set includes nullability from both arms after implicit UNNEST");
        const string afterWrite = "CREATE TEMP TABLE t AS SELECT [STRUCT(1 AS id)] AS items; " +
            "INSERT t(items) VALUES ([STRUCT(CAST(NULL AS INT64) AS id)]); " +
            "SELECT i.id, t.items[OFFSET(0)].id FROM t CROSS JOIN UNNEST(t.items) i";
        foreach (var families in new string[][] { Both, ["outputType", "nullability", "insertTarget"] })
            check(Bind(afterWrite, families).Items.TakeLast(2).ToArray() is [{ Type.Value.Base: "INT64", Nullable: null },
                { Type.Value.Base: "INT64", Nullable: null }],
                "a temporary write preserves nested types and retires field nullability independently of target hints");
        check(Bind("SELECT id FROM UNNEST([STRUCT('s' AS id)]) AS r WITH OFFSET AS id").Items is
            [_, { Type: null, Nullable: null }], "an offset cannot override a same-named UNNEST field");
        check(Bind("SELECT id, id.id FROM UNNEST([STRUCT('s' AS id)]) AS id").Items is
            [_, { Type: null, Nullable: null }, { Type.Value.Base: "STRING" }],
            "a field named like its value table needs a qualifier to establish its type");
        foreach (var sql in new[]
        {
            "SELECT e.x FROM UNNEST([STRUCT(1 AS x, STRUCT('s' AS x) AS e)]) AS e",
            "SELECT `cÉ`.x FROM UNNEST([STRUCT(1 AS x, STRUCT('s' AS x) AS `cé`)]) AS `cÉ`",
            "SELECT `cÉ` FROM UNNEST([STRUCT('s' AS `cé`)]) AS e WITH OFFSET AS `cÉ`",
            "SELECT `cé`.x FROM UNNEST([STRUCT(1 AS x, STRUCT('s' AS x) AS `cé`)]) AS `cÉ`",
            "SELECT `cé` FROM UNNEST([STRUCT('s' AS `cé`)]) AS e WITH OFFSET AS `cÉ`"
        })
            check(Bind(sql).Items is [_, { Type: null, Nullable: null }],
                "an UNNEST alias or offset cannot override a competing element path");
        check(Bind("SELECT item FROM (SELECT [1] AS ids) d CROSS JOIN `d.ids` AS item") is { IsIncomplete: true } quoted &&
            quoted.Items.All(i => i.Name?.Value != "item" || i.Type is null),
            "a single quoted table name cannot prove an implicit UNNEST even when an array path has the same spelling");
        var widths = Bind("CREATE TEMP TABLE t (a STRING(2), b BYTES(2)); " +
            "INSERT t (a,b) VALUES ('a😀',b'xy'), ('éy',b'xyz'), ('😀😀😀',b'\\x41')", ["narrowing"]);
        check(widths.Items.Where(i => i.Kind == "conversion").Select(i => i.Conversion?.CertainLoss)
            .SequenceEqual([null, null, true, true, true, null]),
            "STRING counts Unicode code points, BYTES counts literal bytes, and escape sequences are unproven");
        var limits = Bind("CREATE TEMP TABLE t (a NUMERIC(38,9), b BIGNUMERIC(76,38), c NUMERIC(29)); " +
            "INSERT t (a,b,c) VALUES (1,2,3)", ["insertTarget"]);
        check(limits.Items.Where(i => i.Kind == "target").ToArray() is
            [{ Type.Value: { Precision: 38, Scale: 9 } }, { Type.Value: { Precision: 76, Scale: 38 } },
                { Type.Value: { Precision: 29, Scale: 0 } }],
            "numeric bounds include the fractional digits, with an omitted declared scale defaulting to zero");
        var aliasCase = Bind("SELECT `cé` FROM (SELECT 's' AS `cé`) AS `cÉ`", ["outputType", "lineage"]);
        check(aliasCase.Items.Last(i => i.Kind == "output") is { Type: null, Origin: null, Relation: null } &&
            aliasCase.Edges.Count == 0, "a competing range alias cannot lend its field a source or type by exact case alone");
        const string tempSet = "CREATE TEMP TABLE t AS SELECT 1 AS a UNION ALL SELECT 2.5 AS b";
        foreach (var families in new string[][] { ["setMapping"], ["outputType", "setMapping"] })
        {
            var resultSet = Bind(tempSet, families);
            check(resultSet.Edges is [{ Kind: "branch" }] &&
                resultSet.Items.Count(i => i.SetType?.Value?.Base == "FLOAT64") == 1,
                "a CTAS set mapping and its combined type survive without projection hints");
        }
        var named = Bind(byName, ["outputType", "implicitConversion"]);
        check(named.Items.Where(i => i.SetType is not null).Select(i => i.SetType?.Value?.Base).SequenceEqual(["FLOAT64", "STRING"]) &&
            named.Items.Where(i => i.Kind == "conversion").ToArray() is [{ Conversion: { Context: "set", From.Base: "INT64", To.Base: "FLOAT64" },
                Span: { Start: 7, End: 8 } }], "name-based set conversions attach to their original output and first result slot");
        var unproved = Bind("SELECT 1 AS x, 'a' AS y LEFT OUTER UNION ALL BY NAME SELECT 2.0 AS x", ["outputType", "implicitConversion"]);
        check(unproved.Edges is [{ Kind: "branchByName" }] && unproved.Items.All(i => i.Conversion is null && i.SetType is null),
            "a name-padded set cannot supply an invented supertype or conversion");
        const string arithmetic = "SELECT /* 😀 */ 1 + CAST(2 AS FLOAT64)";
        var implicitOnly = Bind(arithmetic, ["implicitConversion"]);
        foreach (var (sql, family, operand) in new[]
        {
            ("SELECT CAST(1.5 AS INT64) IS NULL", "narrowing", "1.5"),
            ("SELECT (1 + CAST(2 AS FLOAT64)) IS NOT NULL", "implicitConversion", "1")
        })
        {
            var tested = Bind(sql, ["outputType", "nullability", family]);
            check(tested.Items.Single(i => i.Kind == "output") is { Type.Value.Base: "BOOL", Nullable.Value: false } &&
                tested.Items.Single(i => i.Kind == "conversion") is { Span: var argument } &&
                sql[argument.Start..argument.End] == operand,
                "a null test preserves conversions inside its operand and remains a non-null Boolean");
        }
        const string typedField = "SELECT STRUCT<x FLOAT64>(1).x";
        var constructed = Bind(typedField, ["implicitConversion", "outputType"]);
        check(constructed.Items.Single(i => i.Kind == "output").Type?.Value?.Base == "FLOAT64" &&
            constructed.Items.Single(i => i.Kind == "conversion") is
                { Conversion: { Explicit: false, From.Base: "INT64", To.Base: "FLOAT64" }, Span: var convertedField } &&
            typedField[convertedField.Start..convertedField.End] == "1", "a typed STRUCT coerces its field at the original site");
        foreach (var invalid in new[] { "SELECT STRUCT<x FLOAT64, y BOOL>(1, 2)", "SELECT ARRAY<FLOAT64>[1, TRUE]" })
            check(Bind(invalid, ["implicitConversion"]).Items.All(i => i.Conversion is null),
                "an incompatible element cannot leave an apparent conversion on an earlier field");
        var unboundRow = Bind("INSERT Sales.Unknown VALUES (1 + CAST(2 AS FLOAT64))", ["implicitConversion"]);
        check(unboundRow.Edges.Count == 0 && unboundRow.Items.All(i => i.Kind != "target" && i.Destination is null) &&
            unboundRow.Items.Single(i => i.Kind == "conversion").Conversion is
                { Context: "expression", From.Base: "INT64", To.Base: "FLOAT64" },
            "the conversions in a VALUES expression do not depend on a known destination order");
        check(implicitOnly.Items is [_, { Type: null, Nullable: null }, { Conversion: { Explicit: false, Context: "expression",
            From.Base: "INT64", To.Base: "FLOAT64" }, Span: { } site }] && arithmetic[site.Start..site.End] == "1" &&
            Bind(arithmetic, ["narrowing"]).Items.Any(i => i.Conversion is { Explicit: true, To.Base: "FLOAT64" }),
            "coercion-only requests omit output labels and distinguish explicit operands at exact UTF-16 offsets");
        foreach (var unsupported in new[] { "SELECT @unknown + 1", "SELECT IF(TRUE, '1', 2)", "SELECT [1, TRUE]",
            "SELECT ABS(1,)", "SELECT [1,]", "SELECT [1][OFFSET(0,)]", "SELECT [1][OFFSET(p => 0)]", "SELECT STRUCT(1 AS a,)",
            "SELECT CAST([STRUCT(1 AS x)] AS ARRAY<STRUCT<x STRING>>)[OFFSET(0)].x",
            "SELECT x FROM UNNEST(@items) x", "SELECT a.x FROM UNNEST([STRUCT(1 AS y)]) a",
            "SELECT 1 UNION ALL SELECT TRUE", "SELECT 1 UNION ALL SELECT *, 2 FROM f", "SELECT [1,2].value",
            "DECLARE a NUMERIC(40, 2); SELECT a", "DECLARE b STRING(0); SELECT b",
            "DECLARE x BIGNUMERIC(77,38); SELECT x", "DECLARE x NUMERIC(2,3); SELECT x",
            "DECLARE x BYTES(1,2); SELECT x", "DECLARE x BIGNUMERIC(76,39); SELECT x" })
        {
            var result = Bind(unsupported, ["outputType", "implicitConversion"]);
            check(result.IsIncomplete && result.Items.All(i => i.SetType is null && i.Conversion is null) &&
                (unsupported.Contains("UNION", StringComparison.Ordinal) || result.Items.All(i => i.Type is null)),
                "GoogleSQL avoids unknown operands, mismatches and invalid parameters for " + unsupported);
        }
    }

    private static void WildcardConversions(Action<bool, string> check)
    {
        foreach (var projection in new[] { "s.*", "s.x" })
        {
            var fieldSet = Bind("DECLARE v STRUCT<x INT64>; SELECT v.x AS x UNION ALL SELECT " + projection +
                " FROM (SELECT CAST(2 AS FLOAT64) AS x) s", ["implicitConversion", "narrowing"]);
            check(fieldSet.Items.Any(i => i is { Kind: "output", Form: "local" }) &&
                (projection == "s.*" ? fieldSet.Items.Any(i => i.WildcardMatch == "position") &&
                    fieldSet.Items.Any(i => i is { Form: "local", Type.Value.Base: "INT64" }) :
                    fieldSet.Items.Any(i => i.Conversion is { Context: "set", Column: false, From.Base: "INT64", To.Base: "FLOAT64" })),
                "a script variable field is not a column when paired with " + projection);
        }
        foreach (var number in new[] { "-1.5", "-(1.5)", "+((1.5))" })
        {
            const string tail = " UNION ALL SELECT CAST(2 AS NUMERIC) AS x";
            var literalSet = Bind("SELECT " + number + " AS x" + tail, ["implicitConversion"]);
            var replaced = Bind("SELECT * REPLACE (" + number + " AS x) FROM (SELECT 0 AS x) t" + tail, ["implicitConversion"]);
            check(literalSet.Items.Any(i => i.Conversion is { Context: "set", From.Base: "FLOAT64", To.Base: "NUMERIC" }) &&
                replaced.Items.Any(i => i is { Kind: "expression", SourceFree: true, Type.Value.Base: "FLOAT64" }),
                "direct and replacement set expressions agree on signed floating literal coercion for " + number);
        }
        foreach (var (family, operand, replacementSql) in new[]
        {
            ("implicitConversion", "s.n", "s.n + NUMERIC '2'"),
            ("narrowing", "1.5", "CAST(1.5 AS INT64)")
        })
        {
            var plainStar = $"SELECT * REPLACE ({replacementSql} AS n) FROM (SELECT 1 AS n) s";
            foreach (var demand in new string[][] { [family], [family, "starCount"], [family, "trace"] })
            {
                var actual = Bind(plainStar, demand);
                check(actual.Items.Single(i => i.Kind == "conversion") is { Span: var innerSite } &&
                    plainStar[innerSite.Start..innerSite.End] == operand &&
                    (demand.Length != 1 || actual.Projections is null && actual.Items.All(i => i.Kind != "expression")),
                    "a standalone REPLACE exposes inner conversions without requesting the star's shape");
            }
        }
        const string write = "CREATE TEMP TABLE dst(a FLOAT64, b STRING(2), c NUMERIC(6,2));\r\n" +
            "INSERT dst(a,b,c) WITH src AS (SELECT 1 AS x, 2 AS y, 3 AS z)\r\n" +
            "SELECT /* 🧭 */ s.* EXCEPT (y) REPLACE ('🌊ab' AS z), 4 AS tail FROM src AS s";
        const string first = "SELECT s.* FROM (SELECT 1 AS x, 'sample' AS y) s ";
        foreach (var family in new[] { "implicitConversion", "narrowing" })
        {
            var result = Bind(write, [family]);
            var arm = result.Items.Single(i => i.WildcardMatch == "position");
            var star = result.Items.Single(i => i.Kind == "star");
            check(star.Scope == arm.Id && star.Source is { } source && result.Items[source] is
                { Local: true, Name.Value: "s", DefinitionId: { } definition } &&
                result.Items[definition] is { DeclarationKind: "cte", Declaration: "src" } &&
                result.Items.Where(i => i.Scope == definition).ToArray() is
                    [{ Type.Value.Base: "INT64" }, { Type.Value.Base: "INT64" }, { Name.Value: "z", Type.Value.Base: "INT64" }] &&
                star.Replacements is [var replaced] && result.Items[replaced] is
                    { Kind: "expression", Name.Value: "z", Type.Value.Base: "STRING", Span: var site, Relation: null } &&
                write[site.Start..site.End] == "'🌊ab'" &&
                result.Items[star.Id + 1] is { Name.Value: "tail", Ordinal: null, Type.Value.Base: "INT64" } &&
                result.Items.Where(i => i.Kind == "target").ToArray() is
                    [{ Type.Value.Base: "FLOAT64" }, { Type.Value.Capacity: { Size: 2, Unit: "characters" } },
                        { Type.Value: { Base: "NUMERIC", Precision: 6, Scale: 2 } }] &&
                result.Edges.Count == 0 && result.Items.All(i => i.Conversion is null && i.Nullable is null),
                $"GoogleSQL {family} exposes only typed ingredients for an opaque write, preserving original REPLACE offsets");

            foreach (var op in new[] { "UNION ALL", "UNION ALL BY NAME", "INTERSECT DISTINCT STRICT CORRESPONDING" })
            {
                var positional = op == "UNION ALL";
                var rhs = positional ? " SELECT 2.5 AS x, 'a' AS y" : " SELECT 'a' AS y, 2.5 AS x";
                var set = Bind(first + op + rhs, [family]);
                var arms = set.Items.Where(i => i.WildcardMatch is not null).ToArray();
                check(arms.Length == 2 && arms.All(i => i.WildcardMatch == (positional ? "position" : "name")) &&
                    set.Items.Single(i => i.Kind == "source").DefinitionId is { } derived &&
                    set.Items[derived] is { DeclarationKind: "derived", Declaration: "s" } &&
                    set.Items.Where(i => i.Scope == derived).ToArray() is [{ Type.Value.Base: "INT64" }, { Type.Value.Base: "STRING" }] &&
                    set.Items.Single(i => i.Scope == arms[1].Id && i.Name?.Value == "x").Type?.Value?.Base == "FLOAT64" &&
                    set.Items.All(i => i.SetType is null && i.Conversion is null) && set.Edges.Count == 0,
                    $"GoogleSQL {family} leaves {op} to exact wildcard stitching with both input types");
            }
        }

        const string target = "CREATE TEMP TABLE dst(a FLOAT64); INSERT dst ";
        const string replaceArray = "SELECT d.* REPLACE (d.v AS v) FROM ";
        var proven = Bind(target + replaceArray + "(SELECT x AS v FROM UNNEST([1]) x) d", ["implicitConversion"]);
        check(proven.Items.Single(i => i.Kind == "star") is { Source: { } array, Replacements: [var element] } &&
            proven.Items[array] is { DefinitionId: { } local, Usage: "read" } &&
            proven.Items.Single(i => i.Scope == local) is { Name.Value: "v", Type.Value.Base: "INT64" } &&
            proven.Items[element] is { Type.Value.Base: "INT64", Relation: var relation } && relation == array &&
            proven.Items.Single(i => i.Kind == "target") is { Implicit: true, Type.Value.Base: "FLOAT64" },
            "a proven array supplies its exact local output and replacement types without enabling type labels");
        foreach (var from in new[] { "(SELECT COUNT(*) AS v FROM ds.T HAVING TRUE) d",
            "(SELECT x AS v FROM UNNEST(@items) x) d CROSS JOIN (SELECT 8 AS sibling) other" })
        {
            var opaque = Bind(target + replaceArray + from, ["narrowing"]);
            check(opaque.Items.Single(i => i.Kind == "star") is
                    { Scope: { } owner, Source: { } sourceId, Replacements: [var expr] } &&
                opaque.Items[owner].WildcardMatch == "position" &&
                opaque.Items[sourceId] is { Local: true, DefinitionId: null, Usage: null } &&
                opaque.Items[expr] is { Type: null, Origin: null, Relation: null } &&
                opaque.Items.All(i => i.Conversion is null && (i.Kind != "output" || i.Type is null)) &&
                opaque.Items.Single(i => i.Kind == "target").Type?.Value?.Base == "FLOAT64" && opaque.Edges.Count == 0,
                "a names-only local cannot lend its missing or recycled scope ID to a typed wildcard: " + from);
        }
        var direct = Bind(target + "SELECT * EXCEPT (y) REPLACE (s.y AS x) FROM (SELECT 'str' AS x, 2 AS y) s", ["implicitConversion"]);
        check(direct.Items.Single(i => i.Kind == "target") is { Implicit: true, Type.Value.Base: "FLOAT64" } &&
            direct.Items.Single(i => i.Kind == "star") is { Source: { } read, Replacements: [var expression] } &&
            direct.Items[expression] is { Name.Value: "x", Type.Value.Base: "INT64", Relation: { } input, Origin: ["s", "y"] } &&
            input == read && direct.Edges.Count == 0, "a replacement can read an excluded input without inheriting its destination's type");
        const string wrapped = "SELECT * REPLACE (((s.x)) AS x) FROM (SELECT 1 AS x) s";
        var wrappedSql = target + wrapped;
        var replacedColumn = Bind(wrappedSql, ["implicitConversion"]);
        check(replacedColumn.Items.Single(i => i.Kind == "star") is { Source: { } wrappedOwner, Replacements: [var piece] } &&
            replacedColumn.Items[piece] is { Type.Value.Base: "INT64", Relation: { } wrappedRelation,
                Origin: ["s", "x"], Span: var wrappedSite } &&
            wrappedOwner == wrappedRelation && wrappedSql[wrappedSite.Start..wrappedSite.End] == "((s.x))",
            "a parenthesized replacement retains its column proof and entire display span");
        const string nestedWrite = "CREATE TEMP TABLE dst(x STRING(2)); " +
            "INSERT dst SELECT s.* EXCEPT(rec) REPLACE ((s.rec.v) AS x) " +
            "FROM (SELECT 'old' AS x, STRUCT('long' AS v) AS rec) s";
        var nestedWriteFacts = Bind(nestedWrite, ["narrowing"]);
        check(nestedWriteFacts.Items.Single(i => i.Kind == "star") is { Replacements: [var nestedPiece] } &&
            nestedWriteFacts.Items[nestedPiece] is { Form: "column", Type.Value.Base: "STRING", Relation: null, Origin: null,
                Span: var nestedPath } && nestedWrite[nestedPath.Start..nestedPath.End] == "(s.rec.v)",
            "a replacement field can prove a column conversion without a direct lineage link");
        var missing = Bind(target + "SELECT * REPLACE (s.missing AS x) FROM (SELECT 1 AS x) s", ["narrowing", "trace"]);
        check(missing.Items.Single(i => i.Kind == "star").Replacements is [var unsolved] &&
            missing.Items[unsolved] is { Type: null, Origin: null, Relation: null } && missing.Edges.Count == 0,
            "an unresolved replacement never reuses the original wildcard column type");
        foreach (var unproven in new[] {
            first + "LEFT OUTER UNION ALL BY NAME SELECT 2 AS x",
            first + "UNION ALL SELECT * FROM Sales.Unknown",
            first + "UNION ALL SELECT * FROM _SESSION.missing",
            first + "UNION ALL SELECT a.x, a.y FROM t a CROSS JOIN u A",
            target + "SELECT * REPLACE ('z' AS missing) FROM (SELECT 1 AS x) s"
        })
        {
            var blocked = Bind(unproven, ["narrowing"]);
            check(blocked.IsIncomplete && blocked.Items.All(i => i.WildcardMatch is null && i.Conversion is null) && blocked.Edges.Count == 0,
                "an unsupported wildcard arm cannot authorize a partial conversion route: " + unproven);
        }
    }

    private static BigQueryDetail IndexedShape() => BigQueryEntries.FromTable(NewtonsoftJsonSerializer.Instance.Deserialize<Table>("""
        { "type": "TABLE", "schema": { "fields": [
          {"name":"id","type":"INTEGER","mode":"REQUIRED"},
          {"name":"title","type":"STRING","mode":"NULLABLE","maxLength":"3"},
          {"name":"code","type":"BYTES","mode":"REQUIRED","maxLength":"8"},
          {"name":"total","type":"NUMERIC","mode":"REQUIRED","precision":"8","scale":"2"},
          {"name":"address","type":"RECORD","mode":"NULLABLE","fields":[{"name":"zip","type":"STRING","mode":"REQUIRED"}]},
          {"name":"items","type":"RECORD","mode":"REPEATED","fields":[
            {"name":"price","type":"NUMERIC","mode":"REQUIRED","precision":"11","scale":"2"},
            {"name":"sku","type":"STRING","mode":"NULLABLE"}]},
          {"name":"ids","type":"INTEGER","mode":"REPEATED"},
          {"name":"other","type":"STRING"}
        ]}}
        """));

    private static BigQueryDetail IncompleteShape() => BigQueryEntries.FromTable(NewtonsoftJsonSerializer.Instance.Deserialize<Table>("""
        {"schema":{"fields":[{"name":"id","type":"INT64","mode":"REQUIRED"},{"name":"Id","type":"STRING","mode":"NULLABLE"}]}}
        """));

    private static BigQueryDetail FunctionShape() => BigQueryEntries.FromRoutine(NewtonsoftJsonSerializer.Instance.Deserialize<Routine>("""
        {"routineType":"SCALAR_FUNCTION","arguments":[{"name":"x","dataType":{"typeKind":"INT64"}}],"returnType":{"typeKind":"FLOAT64"}}
        """));

    private static void IndexedInference(Action<bool, string> check, Func<string, string[], QueryHintResult> bind)
    {
        var legacy = bind("SELECT r.Id FROM (SELECT 1 AS x) l LEFT JOIN Sales.Orders r ON FALSE", Both);
        check(legacy.Items.Last(i => i.Kind == "output") is { Type: { Value.Base: "INT64", Evidence: "index" },
            Nullable: { Value: true, Evidence: "inferred" }, NullExtended: null },
            "a join over a flattened column proves nullability separately from its indexed type, never a required source");
        var fields = bind("SELECT c.id, c.title, address.zip, c.address.zip, c.items, c.ids, c.total FROM Sales.Catalog c", Both);
        check(!fields.IsIncomplete && fields.Items is [_, { Type.Value.Base: "INT64", Nullable: { Value: false, Evidence: "index" } },
            { Type.Value.Base: "STRING", Type.Value.Capacity: null, Nullable.Value: true },
            { Type.Value.Base: "STRING", Nullable.Value: true }, { Name.Value: "zip", Nullable.Value: true },
            { Type.Value.Base: "ARRAY<STRUCT<NUMERIC, STRING>>" }, { Type.Value.Base: "ARRAY<INT64>" },
            { Type.Value.Base: "NUMERIC", Type.Value.Precision: null }], "REST mode, parameters and parent indexes drive GoogleSQL labels");
        foreach (var array in new[] { "UNNEST(c.items)", "c.items" })
            check(bind($"SELECT i.price, i.sku FROM Sales.Catalog c CROSS JOIN {array} i", Both).Items is
                [_, { Type.Value.Base: "NUMERIC", Nullable.Value: false }, { Type.Value.Base: "STRING", Nullable.Value: true }],
                "correlated arrays preserve raw field boundaries through " + array);
        check(bind("SELECT i.price, c.id FROM Sales.Catalog c LEFT JOIN UNNEST(c.items) i ON TRUE", Both).Items is
            [_, { NullExtended: true, Type.Value.Base: "NUMERIC", Nullable: { Value: true, Evidence: "inferred" } },
                { NullExtended: null, Nullable.Value: false }], "outer UNNEST extends only the nullable child");
        check(bind("SELECT i.sku FROM Sales.Catalog c LEFT JOIN UNNEST(c.items) i ON TRUE", Both).Items is
            [_, { NullExtended: null, Nullable.Value: true }], "already nullable fields do not imply a required source");
        check(bind("SELECT c.items[SAFE_OFFSET(2)].price FROM Sales.Catalog c", Both).Items is
            [_, { Type: { Value.Base: "NUMERIC", Evidence: "inferred" }, Nullable: { Value: true, Evidence: "inferred" } }],
            "safe indexing infers nullability without claiming an indexed nullable field");
        check(bind("SELECT c.ids[SAFE_OFFSET(2)], STRUCT(c.id AS n).n FROM Sales.Catalog c", Both).Items is
            [_, { Type.Evidence: "inferred", Nullable: { Value: true, Evidence: "inferred" } },
                { Type.Evidence: "inferred", Nullable: { Value: false, Evidence: "inferred" } }],
            "computed reads of indexed values stay under local inference controls");
        check(bind("SELECT Sales.asFloat(c.id) FROM Sales.Catalog c", ["outputType"]).Items is
            [_, { Type: { Value.Base: "FLOAT64", Evidence: "index" } }], "one verified scalar routine signature supplies its return type");
        check(bind("SELECT Sales.asFloat(c.id) FROM Sales.Catalog c", ["argument", "outputType"]).Items is
            [_, { Type.Value.Base: "FLOAT64" }, { Argument: { Parameter: "x", Type: "INT64" } }],
            "type and argument review share a verified routine signature with ordered output slots");
        const string insert = "INSERT Sales.Catalog (title, code, total) VALUES ('four', b'a', 1)";
        var typedStar = bind("INSERT Sales.Catalog(title, code, total) SELECT s.* FROM " +
            "(SELECT 'note' AS title, b'x' AS code, 2 AS total) s", ["narrowing"]);
        check(typedStar.Items.Any(i => i.WildcardMatch == "position") &&
            typedStar.Items.Where(i => i.Kind == "target").ToArray() is
                [{ Type.Value.Capacity: { Size: 3, Unit: "characters" } }, { Type.Value.Capacity: { Size: 8, Unit: "bytes" } },
                    { Type.Value: { Base: "NUMERIC", Precision: 8, Scale: 2 } }] &&
            typedStar.Items.Where(i => i.Kind == "output").ToArray() is
                [{ Type.Value.Base: "STRING" }, { Type.Value.Base: "BYTES" }, { Type.Value.Base: "INT64" }] &&
            typedStar.Items.All(i => i.Conversion is null) && typedStar.Edges.Count == 0,
            "an indexed destination supplies exact constraints for deferred local wildcard checks");
        var targets = bind(insert, ["insertTarget"]);
        check(targets.Items.Where(i => i.Kind == "target").ToArray() is
            [{ Type.Value.Capacity: { Size: 3, Unit: "characters" } }, { Type.Value.Capacity: { Size: 8, Unit: "bytes" } },
                { Type.Value: { Base: "NUMERIC", Precision: 8, Scale: 2 } }] &&
            targets.Items.Where(i => i.Kind == "output").All(i => i.Type is null),
            "insertTarget alone exposes declared capacities without enabling any output hints");
        var write = bind(insert, ["outputType", "narrowing"]);
        check(write.Items.Where(i => i.Kind == "target").ToArray() is
            [{ Type.Value.Capacity: { Size: 3, Unit: "characters" } }, { Type.Value.Capacity: { Size: 8, Unit: "bytes" } },
                { Type.Value: { Base: "NUMERIC", Precision: 8, Scale: 2 } }] &&
            write.Items.Where(i => i.Kind == "conversion").ToArray() is
                [{ Conversion: { Context: "write", CertainLoss: true, LiteralLength: 4, To.Base: "STRING" } },
                    { Conversion: { To.Base: "BYTES", LiteralLength: 1, CertainLoss: null } }, { Conversion: { From.Base: "INT64", To.Precision: 8 } }],
            "writes retain width units, exact ASCII overflow and parameterized numeric targets");
        const string literals = "INSERT Sales.Catalog (title) VALUES ('😃ab'), ('😃abc'), ('a\\nbc'), ('')";
        check(bind(literals, ["narrowing"]).Items.Where(i => i.Conversion is not null).Select(i => i.Conversion).ToArray() is
            [{ LiteralLength: 3, CertainLoss: null }, { LiteralLength: 4, CertainLoss: true },
                { LiteralLength: null, CertainLoss: null }, { LiteralLength: 0, CertainLoss: null }],
            "simple STRING literals count code points, retain empty strings and never guess escape decoding");
        const string setWrite = "CREATE TEMP TABLE t (x NUMERIC(2)); INSERT t(x) SELECT 1 UNION ALL SELECT 999; " +
            "INSERT t(x) VALUES (1), (999)";
        check(Bind(setWrite, ["narrowing"]).Items.Where(i => i.Conversion?.Context == "write")
            .Select(i => i.Conversion).ToArray() is [{ IntegerFits: null }, { IntegerFits: true }, { IntegerFits: null }],
            "a combined GoogleSQL write cannot reuse the first branch's in-range literal proof");
        const string compare = "SELECT a.id FROM Sales.Catalog a JOIN Sales.Catalog b ON a.id=b.total WHERE a.id < NUMERIC '2'";
        var comparisons = bind(compare, ["implicitConversion"]);
        const string negated = "SELECT a.id FROM Sales.Catalog a JOIN Sales.Catalog b ON NOT (a.id=b.total) " +
            "WHERE NOT (a.id < NUMERIC '2')";
        var negative = bind(negated, ["implicitConversion"]).Items.Where(i => i.Conversion is not null).ToArray();
        check(negative is [{ Conversion: { Context: "join", Column: true } }, { Conversion: { Context: "predicate", Column: true } }] &&
            negative.All(i => negated[i.Span.Start..i.Span.End] == "a.id"),
            "logical NOT retains the clause of each comparison and its exact column span");
        check(bind("DECLARE id STRING; SELECT id + CAST(1 AS FLOAT64) FROM Sales.Catalog", ["implicitConversion"])
            .Items.Any(i => i.Conversion is { Column: true, From.Base: "INT64", To.Base: "FLOAT64" }),
            "a confirmed table column takes precedence over a same-named local in column-side coercions");
        check(comparisons.Items.Where(i => i.Conversion is not null).ToArray() is
            [{ Conversion: { Context: "join", Column: true, From.Base: "INT64", To.Base: "NUMERIC" } },
                { Conversion: { Context: "predicate", Column: true, To.Base: "NUMERIC" } }] &&
            comparisons.Items.Where(i => i.Conversion is not null).All(i => compare[i.Span.Start..i.Span.End] == "a.id"),
            "join and predicate coercions use the exact column operand, independent of output types");
        foreach (var query in new[] { "SELECT c.items.price FROM Sales.Catalog c", "SELECT other FROM Sales.Catalog",
            "SELECT id FROM Sales.Incomplete", "SELECT Sales.asFloat('1')", "SELECT Sales.asFloat(1,)",
            "SELECT i.price FROM Sales.Listed c, UNNEST(c.items) i",
            "SELECT id FROM Sales.Catalog a JOIN Sales.Catalog b ON a.id=b.id" })
            check(bind(query, Both) is { IsIncomplete: true } unknown && unknown.Items.All(i => i.Type is null && i.Nullable is null),
                "missing mode, array boundary, bad UDF argument or ambiguous path suppresses " + query);
    }
}
