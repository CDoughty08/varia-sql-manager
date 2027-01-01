using System.Data;
using System.Text.Json;
using Microsoft.Data.SqlClient;
using Varia.Backend.Explorer;
using Varia.Backend.Language;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

internal static partial class TsqlQueryHintChecks
{
    // Also checked against SQL Server's metadata in the opt-in language live suite.
    private const string ArithmeticGolden = """
        DECLARE @a decimal(12,2), @b decimal(10,4);
        SELECT @a + @b, @a - @b, @a * @b, @a / @b, @a % @b,
               CASE WHEN @b IS NULL THEN @a ELSE @b END, COALESCE(@a,@b),
               ISNULL(@a, @b), CAST(NULL AS varchar(30)) + 'ab', CAST(NULL AS nvarchar(8)) + N'🌈';
        """;

    private const string DecimalGolden = """
        DECLARE @d decimal(9,2), @wide decimal(38,10), @n numeric(38,10), @i int;
        SELECT ABS(@d), COALESCE(@d, 0), CASE WHEN @i > 0 THEN @d ELSE 1 END,
               @wide + @wide, @wide - 1, COALESCE(@d, @i), SUM(@d) OVER (), AVG(@d) OVER (),
               ABS(@n), @n + @d, 1 - @n, COALESCE(1, @n), COALESCE(@d, @n), COALESCE(@n, @d);
        """;

    private const string WidthGolden = """
        DECLARE @v varchar(5000), @n nvarchar(3000), @long varchar(max);
        SELECT @v+@v, @n+@n, @v+@long, LEN(@long), @v COLLATE Latin1_General_100_BIN2;
        """;
    private const string JoinGolden = "SELECT a.id, b.id FROM (SELECT 1 AS id) a LEFT JOIN (SELECT 2 AS id) b ON a.id=b.id;";
    private const string SetGolden = "SELECT CAST(1 AS smallint) UNION ALL SELECT CAST(2 AS bigint);";

    private static QueryHintItem[] DescribedOutputs(QueryHintResult graph)
    {
        var root = graph.Items.Single(i => i.ReturnsRows == true && i.Parent is null);
        return [.. Outputs(graph).Where(i => i.Scope == root.Id || i.SetType is not null && graph.Items[i.Scope!.Value].Parent == root.Id)];
    }

    internal static async Task LiveAsync(Action<bool, string> check, SqlService service, ConnectionInfo connection, SqlConnection probe)
    {
        const string metadata = """
            SELECT column_ordinal, system_type_name, is_nullable, collation_name
            FROM sys.dm_exec_describe_first_result_set(@sql, NULL, 0)
            WHERE is_hidden = 0 ORDER BY column_ordinal;
            """;
        foreach (var sql in new[]
        {
            ArithmeticGolden, DecimalGolden, WidthGolden, JoinGolden, SetGolden,
            "DECLARE @v decimal(24,8); SELECT AVG(@v), SUM(@v), COUNT_BIG(*), MIN(@v), MAX(@v);",
            "SELECT ROW_NUMBER() OVER (ORDER BY (SELECT NULL)), SUM(CAST(1 AS smallint)) OVER ();"
        })
        {
            var outputs = DescribedOutputs(await Bind(service, sql, connection.Id, ["outputType", "nullability"]));
            await using var command = new SqlCommand(metadata, probe) { CommandTimeout = 10 };
            command.Parameters.Add("@sql", SqlDbType.NVarChar, -1).Value = sql;
            await using var reader = await command.ExecuteReaderAsync();
            var count = 0;
            while (await reader.ReadAsync())
            {
                check(count < outputs.Length, "SQL Server exposes no more columns than the bounded projection");
                var item = outputs[count];
                var type = (item.SetType ?? item.Type)?.Value;
                var formatted = type switch
                {
                    { Precision: { } p, Scale: { } s } => $"{type.Base}({p},{s})",
                    { Capacity: { } capacity } => $"{type.Base}({capacity.Size})",
                    _ => type?.Base
                };
                check(reader.GetInt32(0) == ++count && reader.GetString(1) == formatted,
                    "bounded local inference matches SQL Server's described type in projection order");
                if (sql == JoinGolden)
                    check(item.Nullable?.Value == reader.GetBoolean(2), "join null extension agrees with SQL Server metadata");
                if (type?.Collation is { } collation)
                    check(reader.GetString(3) == collation, "explicit collation agrees with SQL Server metadata");
            }
            check(count != 0 && count == outputs.Length, "SQL Server's described width matches the local projection");
        }
    }

    private static async Task Inference(SqlService service, Action<bool, string> check)
    {
        async Task<QueryHintItem[]> Types(string text) => Outputs(await Bind(service, text, families: ["outputType"]));
        const string signedLiterals = "SELECT 1, -1, (+2.5), -(3), -(1 + 2)";
        var signedOutputs = await Types(signedLiterals);
        check(signedOutputs.Select(i => i.Form).SequenceEqual(["literal", "literal", "literal", "literal", "expression"]) &&
            signedOutputs.All(i => i.Type is not null) &&
            signedLiterals[signedOutputs[2].Span.Start..signedOutputs[2].Span.End] == "(+2.5)",
            "signed numbers obey the literal visibility setting and retain the entire expression span");
        check(DescribedOutputs(await Bind(service, WidthGolden)) is [
                { Type.Value.Capacity.Size: 8000 }, { Type.Value.Capacity.Size: 4000 }, { Type.Value.Capacity.Size: "max" },
                { Type.Value.Base: "bigint" }, { Type.Value.Collation: "Latin1_General_100_BIN2" }] &&
            DescribedOutputs(await Bind(service, JoinGolden)) is [{ Nullable.Value: false }, { Nullable.Value: true, NullExtended: true }] &&
            DescribedOutputs(await Bind(service, SetGolden)) is [{ Type.Value.Base: "smallint", SetType.Value.Base: "bigint" }],
            "provider comparison selects only the outer output and the combined set type with precise widths and join nullability");

        check(await Types(ArithmeticGolden) is [
            { Type.Value: { Base: "decimal", Precision: 15, Scale: 4 } },
            { Type.Value: { Precision: 15, Scale: 4 } },
            { Type.Value: { Precision: 23, Scale: 6 } },
            { Type.Value: { Precision: 27, Scale: 13 } },
            { Type.Value: { Precision: 10, Scale: 4 } },
            { Type.Value: { Precision: 14, Scale: 4 } }, { Type.Value: { Precision: 14, Scale: 4 } },
            { Type.Value: { Precision: 12, Scale: 2 } },
            { Type.Value.Capacity: { Size: 32, Unit: "bytes" } },
            { Type.Value.Capacity: { Size: 10, Unit: "utf16" } }],
            "decimal arithmetic, branch unification and ISNULL use distinct rules for scale and integral digits");

        check(await Types(DecimalGolden) is [
            { Type.Value: { Base: "decimal", Precision: 9, Scale: 2 } },
            { Type.Value: { Precision: 9, Scale: 2 } }, { Type.Value: { Precision: 9, Scale: 2 } },
            { Type.Value: { Precision: 38, Scale: 10 } }, { Type.Value: { Precision: 38, Scale: 10 } },
            { Type.Value: { Precision: 12, Scale: 2 } }, { Type.Value: { Precision: 38, Scale: 2 } },
            { Type.Value: { Precision: 38, Scale: 6 } },
            { Type.Value: { Base: "numeric", Precision: 38, Scale: 10 } },
            { Type.Value: { Base: "numeric", Precision: 38, Scale: 10 } },
            { Type.Value: { Base: "numeric", Precision: 38, Scale: 10 } },
            { Type.Value: { Base: "numeric", Precision: 38, Scale: 10 } },
            { Type.Value: { Base: "decimal", Precision: 38, Scale: 10 } },
            { Type.Value: { Base: "numeric", Precision: 38, Scale: 10 } }],
            "ABS and integer alternatives preserve decimal facets while addition caps precision before losing scale");

        const string decimalWrites = """
            DECLARE @d decimal(9,2);
            DECLARE @t TABLE (a decimal(9,2), b decimal(9,2), c decimal(8,2));
            INSERT @t (a,b,c) SELECT ABS(@d), COALESCE(@d, 0), ABS(@d);
            """;
        var convertedDecimals = await Bind(service, decimalWrites, families: ["narrowing"]);
        check(convertedDecimals.Items.Where(i => i.Conversion?.Context == "write").ToArray() is
            [{ Conversion: { From.Precision: 9, To.Precision: 8 } }] &&
            convertedDecimals.Items.Any(i => i.Conversion is { Context: "expression", IntegerFits: true }),
            "equal decimal destinations need no warning, the narrower one still does and zero fits the COALESCE result");
        var signedChoices = await Bind(service, """
            DECLARE @d decimal(9,2);
            SELECT COALESCE(@d, ((-(00123)))), CASE WHEN @d IS NULL THEN (+0001) ELSE @d END;
            """, families: ["narrowing"]);
        check(signedChoices.Items.Where(i => i.Conversion is not null).ToArray() is
            [{ Conversion.IntegerFits: true }, { Conversion.IntegerFits: true }],
            "parenthesized integer alternatives fit the common decimal just like bare literals");

        check(await Types("""
            DECLARE @a decimal(30,10), @b decimal(18,4), @c decimal(30,2), @d decimal(30,20), @i int;
            SELECT @a*@b, @c*@c, @d*@d, @a+@i, @a+1, 123.400, .05, 0x1234, -2 + 1;
            """) is [
            { Type.Value: { Precision: 38, Scale: 6 } }, { Type.Value: { Precision: 38, Scale: 4 } },
            { Type.Value: { Precision: 38, Scale: 17 } }, { Type.Value: { Precision: 31, Scale: 10 } },
            { Type.Value: { Precision: 31, Scale: 10 } }, { Type.Value: { Precision: 6, Scale: 3 } }, { Type.Value: { Precision: 2, Scale: 2 } },
            { Type.Value: { Base: "varbinary", Capacity: { Size: 2, Unit: "bytes" } } }, { Type.Value.Base: "int" }],
            "precision 38 products preserve six digits, low scales or remaining capacity and stable integer addition retains its scale");

        check(await Types("""
            DECLARE @d decimal(9,2), @part decimal(38,20), @wide decimal(38,10), @i int;
            SELECT @d + 1, 1 - @wide, @wide + @part, @part - @wide,
                   COALESCE(1, -12345678, @d), CASE @i WHEN 1 THEN (+0001) ELSE @d END, COALESCE(@i, 0);
            """) is [
            { Type: null }, { Type.Value: { Precision: 38, Scale: 10 } }, { Type.Value: { Precision: 38, Scale: 10 } },
            { Type.Value: { Precision: 38, Scale: 10 } }, { Type.Value: { Precision: 10, Scale: 2 } },
            { Type.Value: { Precision: 9, Scale: 2 } }, { Type.Value.Base: "int" }],
            "decimal scale follows integral capacity, signed literal alternatives use their own digits and ambiguous arithmetic stays unknown");

        check(await Types("""
            DECLARE @d decimal(12,2);
            SELECT (SUM(@d)), ((ROW_NUMBER() OVER (ORDER BY @d))), (CAST(1 AS int)), (1);
            """) is [{ Computation: "aggregate" }, { Computation: "window" }, { Form: "cast" }, { Form: "literal" }],
            "parentheses preserve the output family filter without changing the source span");
        check(await Types("SELECT CAST(unknown1 AS varchar(4)) + CAST(unknown2 AS varchar(5)), CAST(unknown1 AS varchar(4))")
            is [{ Type: null }, { Type.Value.Capacity.Size: 4 }],
            "a cast proves its width but cannot turn an unknown input collation into the database default");

        var aggregate = await Types("""
            DECLARE @d decimal(12,2), @i smallint;
            SELECT SUM(@d), AVG(@d), MAX(@d), COUNT(*), COUNT_BIG(*), SUM(@i),
                   SUM(@d) OVER (), ROW_NUMBER() OVER (ORDER BY @i), DENSE_RANK() OVER (ORDER BY @d),
                   LAG(@d) OVER (ORDER BY @d), ABS(-1), CONVERT(decimal(12,5), 2), TRY_CAST('x' AS int);
            """);
        check(aggregate is [
            { Computation: "aggregate", Type.Value: { Precision: 38, Scale: 2 } },
            { Computation: "aggregate", Type.Value: { Precision: 38, Scale: 6 } },
            { Type.Value: { Precision: 12, Scale: 2 } }, { Type.Value.Base: "int" }, { Type.Value.Base: "bigint" },
            { Type.Value.Base: "int" }, { Computation: "window", Type.Value: { Precision: 38, Scale: 2 } },
            { Computation: "window", Type.Value.Base: "bigint" }, { Computation: "window", Type.Value.Base: "bigint" },
            { Computation: "window", Type.Value.Precision: 12 }, { Computation: null, Type.Value.Base: "int" },
            { Form: "cast", Type.Value: { Precision: 12, Scale: 5 } }, { Form: "cast", Type.Value.Base: "int" }],
            "aggregate and window classification preserve proven returns and separate scalar casts");

        check(await Types("""
            DECLARE @v varchar(5000), @n nvarchar(3000), @m varchar(max), @b varbinary(44);
            SELECT @v + @v, @n + @n, @v + @m, @b + @b, CONCAT(@v,@m), @v + @n,
                   'abc' COLLATE Latin1_General_100_BIN2_UTF8 + 'xyz',
                   'a' COLLATE Latin1_General_BIN2 + 'b' COLLATE Latin1_General_CI_AS,
                   @v COLLATE database_default, LEN(@m);
            """) is [
            { Type.Value.Capacity.Size: 8000 }, { Type.Value.Capacity.Size: 4000 }, { Type.Value.Capacity.Size: "max" },
            { Type.Value.Capacity.Size: 88 }, { Type.Value.Capacity.Size: "max" }, { Type: null },
            { Type.Value: { Collation: "Latin1_General_100_BIN2_UTF8", Capacity: { Size: 6, Unit: "bytes" } } },
            { Type: null }, { Type: null }, { Type.Value.Base: "bigint" }],
            "bound text, binary and MAX capacities independently and decline mixed units and unproven collation");

        var profile = ServerProfile.Fallback("16.0") with { Contained = false, DefaultSchema = "app" };
        var id = service.Register("Server=unused", profile, "Inference");
        service.Search.Held(id).Put(Catalog("Inference", "app", "Thing"));
        async Task<QueryHintItem[]> Fields(string sql) => Outputs(await Bind(service, sql, id));
        foreach (var declaration in new[] { "DECLARE @t TABLE", "CREATE TABLE #t" })
        {
            var table = declaration.StartsWith("DECLARE", StringComparison.Ordinal) ? "@t" : "#t";
            var fields = await Fields($"{declaration}(id int NOT NULL, price money NULL); SELECT id,price FROM {table}");
            check(fields is [{ Form: null, Nullable: null }, { Form: null, Nullable: null },
                { Form: "column", Nullable.Value: false }, { Form: "column", Nullable.Value: true }],
                "declared nullability informs later reads without adding inferred labels to the declaration");
        }
        foreach (var (op, left, right) in new[] { ("LEFT", false, true), ("RIGHT", true, false), ("FULL", true, true), ("INNER", false, false) })
        {
            var joined = await Fields($"SELECT a.Id,b.Id,b.Code,Id FROM Thing a {op} JOIN Thing b ON a.Id=b.Id");
            check(joined is [{ Type.Value.Base: "int" }, { Type.Value.Base: "int" }, { NullExtended: null }, { Type: null }] &&
                joined[0].Nullable?.Value == left && joined[1].Nullable?.Value == right &&
                (joined[0].NullExtended == true) == left && (joined[1].NullExtended == true) == right,
                op + " joins tag proven null extension only, preserving already-nullable columns and abstaining on ambiguity");
        }
        check(await Fields("SELECT a.Id, d.x FROM Thing a OUTER APPLY (SELECT 1 AS x) d") is
                [_, { Nullable.Value: false }, { Nullable: { Value: true, Evidence: "inferred" }, NullExtended: true }] &&
            await Fields("SELECT Id, SUM(Price) AS total FROM Thing GROUP BY Id") is
                [{ Type.Value.Base: "int" }, { Type.Value: { Precision: 38, Scale: 2 } }] &&
            await Fields("SELECT app.TotalPrice(Id), app.Missing(Id), Price + Price FROM Thing") is
                [{ Type: { Value.Precision: 18, Evidence: "index" } }, { Type: null }, { Type.Value: { Precision: 19, Scale: 2 } }],
            "APPLY, grouped reductions and a scalar function's indexed return bind without catalog text heuristics");

        check(await Fields("""
            SELECT Code + Code, Code + OtherCode, Code + OtherCode COLLATE Latin1_General_100_BIN2, Code + N'!'
            FROM Thing
            """) is [
            { Type.Value: { Capacity.Size: 64, Collation: "Latin1_General_100_BIN2" } }, { Type: null },
            { Type.Value.Collation: "Latin1_General_100_BIN2" }, { Type.Value: { Capacity.Size: 33, Collation: "Latin1_General_100_BIN2" } }],
            "indexed collations combine when equal and yield to explicit COLLATE, while conflicting implicit labels stay unknown");
        check(await Fields("SELECT (b.Id), b.Code FROM Thing a LEFT JOIN Thing b ON a.Id=b.Id") is
            [{ Form: "column", NullExtended: true }, { Nullable: { Value: true, Evidence: "index" }, NullExtended: null }],
            "a nullable source keeps its indexed provenance when a join can also produce nulls");
        foreach (var sql in new[] { "DECLARE @n int; SELECT @n", "SELECT TRY_CAST('x' AS int)", "SELECT app.TotalPrice(Id) FROM Thing" })
        {
            var partial = await Bind(service, sql, id, ["outputType", "nullability"]);
            check(partial is { IsIncomplete: true, Reasons: ["unsupported"] } && Outputs(partial) is [{ Type: not null, Nullable: null }] &&
                await Bind(service, sql, id, ["outputType"]) is { IsIncomplete: false },
                "known syntax and function return types do not prove requested nullability");
        }
        check(await Fields("SELECT app.AggregateOnly(Id) FROM Thing") is [{ Type: null }],
            "a non-scalar return is not proof of a scalar function type");
        check(await Fields("SELECT a.Uncertain, b.Uncertain FROM Thing a LEFT JOIN Thing b ON a.Id=b.Id") is
            [{ Nullable: null }, { Nullable: { Value: true, Evidence: "inferred" }, NullExtended: null }],
            "absence of a source nullability flag never proves that an outer join changed it");
        service.Search.Held(id).Put(Catalog("LegacyInference", "app", "Thing", metadata: false));
        check(await Fields("SELECT Code, Code + Code FROM LegacyInference.app.Thing") is
            [{ Type.Value: { Collation: null, Capacity.Size: 32 }, Nullable: null }, { Type: null }],
            "legacy metadata can retain a direct string width without proving nullability or collation compatibility");

        await ConversionChecks(service, id, check);
        await WildcardConversions(service, id, check);
        var depth = "SELECT " + string.Join('+', Enumerable.Repeat("1", 80));
        check(await Bind(service, depth) is { Items.Count: 0, Reasons: ["budget"] } &&
            await Bind(service, depth, families: ["ordinal"]) is { Items.Count: 2, IsIncomplete: false },
            "limit recursive inference while ordinal-only analysis does not walk expression trees");
    }

    private static async Task WildcardConversions(SqlService service, string id, Action<bool, string> check)
    {
        const string local = """
            DECLARE @dst TABLE (a nvarchar(3), b decimal(8,2), c int);
            WITH src (code) AS (SELECT CAST(NULL AS nvarchar(64)))
            INSERT @dst(a,b,c) SELECT *, CAST(NULL AS bigint)
            FROM src AS l CROSS JOIN (SELECT CAST(NULL AS decimal(18,4)) AS amount) AS r;
            """;
        foreach (var family in new[] { "implicitConversion", "narrowing" })
        {
            var result = await Bind(service, local, families: [family]);
            var star = result.Items.Single(i => i.Kind == "star");
            check(star.Sources is [var a, var b] && result.Items[star.Scope!.Value].WildcardMatch == "position" &&
                result.Items[a] is { Local: true, Name.Value: "l", DefinitionId: { } left, Usage: "read" } &&
                result.Items[b] is { Local: true, Name.Value: "r", DefinitionId: { } right, Usage: "read" } &&
                result.Items[left].DeclarationKind == "cte" && result.Items[right].DeclarationKind == "derived" &&
                result.Items.Any(i => i.Scope == left && i is { Name.Value: "code", Type.Value.Capacity: { Size: 64, Unit: "utf16" } }) &&
                result.Items.Any(i => i.Scope == right && i is { Name.Value: "amount", Type.Value: { Precision: 18, Scale: 4 } }) &&
                result.Items.Any(i => i.Scope == star.Scope && i is { Kind: "output", Type.Value.Base: "bigint", Ordinal: null }) &&
                result.Items.Where(i => i.Kind == "target").ToArray() is [
                    { Type.Value.Capacity.Size: 3 }, { Type.Value: { Precision: 8, Scale: 2 } }, { Type.Value.Base: "int" }] &&
                result.Edges.Count == 0 && result.Items.All(i => i.Conversion is null),
                family + " alone exposes typed origins, siblings and targets without guessing a width or a write");
        }
        const string positional = "SELECT d.* FROM (SELECT CAST(NULL AS smallint) x) d UNION ALL SELECT CAST(NULL AS bigint)";
        var standalone = await Bind(service, positional, families: ["implicitConversion"]);
        check(standalone.Items.Count(i => i.WildcardMatch == "position") == 2 &&
            Outputs(standalone) is [{ Type.Value.Base: "smallint", Scope: { } definition }, { Kind: "star", Source: { } read },
                { Type.Value.Base: "bigint" }] && standalone.Items[read].DefinitionId == definition &&
            standalone.Edges.Count == 0 && standalone.Items.All(i => i.Conversion is null),
            "a conversion-only set retains the local definition and sibling type pending wildcard resolution");
        var set = await Bind(service, positional, families: ["narrowing", "trace"]);
        check(set.Items.Count(i => i.WildcardMatch == "position") == 2 &&
            set.Items.Count(i => i is { Kind: "source", DefinitionId: not null, Usage: "read" }) == 1 &&
            Outputs(set) is [{ Type.Value.Base: "smallint" }, { Kind: "star", Source: not null }, { Type.Value.Base: "bigint" }] &&
            set.Edges.All(e => e.Kind == "contributes") && set.Items.All(i => i.Conversion?.Context != "set"),
            "a trace keeps one local read and the other branch type without pre-empting Expand *");

        // Out-of-order metadata with a hidden field and an unprovable Unicode byte length.
        var builder = new ObjectTable.Builder();
        var details = builder.Details;
        details.IncludeSqlMetadata = true;
        builder.Text("app");
        builder.Text("SourceRows");
        var table = builder.Add("table", "Tables", null, "app", "SourceRows", null, false);
        var text = details.AddType(builder.Text("nvarchar"), -1, 231, 231, false, false);
        var number = details.AddType(builder.Text("decimal"), -1, 106, 106, false, false);
        int Column(string name)
        {
            builder.Text(name);
            var at = builder.Add("column", "Columns", null, null, name, null, false);
            builder.Attach(at, table, false);
            return at;
        }
        const SqlColumnFlags proof = SqlColumnFlags.HiddenKnown | SqlColumnFlags.ColumnSetKnown;
        details.SetTyped(Column("Cost"), number, 9, 18, 4, 4, TypedFlags.None, proof);
        details.SetTyped(Column("Odd"), text, 3, 0, 0, 3, TypedFlags.None, proof);
        details.SetTyped(Column("Hidden"), text, 64, 0, 0, 1, TypedFlags.Hidden, proof);
        details.SetTyped(Column("Code"), text, 64, 0, 0, 2, TypedFlags.None, proof, collation: builder.Text("Latin1_General_100_BIN2"));
        service.Search.Held(id).Put(new DatabaseIndex("TypedStars", builder.Build(), 0, 0, 0) { CaseSensitive = true });
        const string sql = "DECLARE @dst TABLE(code nvarchar(3), other int, amount decimal(8,2)); " +
            "INSERT @dst SELECT s.* FROM TypedStars.app.SourceRows s;";
        var indexed = await Bind(service, sql, id, ["narrowing"]);
        check(indexed.Projections is [{ Path: ["TypedStars", "app", "SourceRows"], Columns: ["Code", "Odd", "Cost"],
            Types: null, DataTypes: [
                { Base: "nvarchar", Capacity: { Size: 32, Unit: "utf16" }, Collation: "Latin1_General_100_BIN2" },
                null, { Base: "decimal", Precision: 18, Scale: 4 }] }] &&
            indexed.Items.Count(i => i is { Kind: "target", Implicit: true, Type.Evidence: "syntax" }) == 3 &&
            indexed.Items.All(i => i.Conversion is null) && indexed.Edges.Count == 0,
            "structured types align to the full visible projection with unknown slots intact and implicit targets proven");
        check((await Bind(service, sql, id, ["starPreview"])).Projections is [{ Types.Length: 3, DataTypes: null }] &&
            (await Bind(service, sql, id, ["starPreview", "implicitConversion"])).Projections is
                [{ Types: [not null, null, not null], DataTypes: [not null, null, not null] }],
            "preview labels and conversion facets are independently requested");
    }

    private static async Task ConversionChecks(SqlService service, string id, Action<bool, string> check)
    {
        const string joins = """
            DECLARE @big bigint, @small smallint;
            SELECT a.Id + @big FROM Thing a INNER JOIN Thing b ON b.Code = a.Id
            WHERE @small = a.Id AND a.Id = @big AND a.Code = 'ok';
            """;
        var result = await Bind(service, joins, id, ["implicitConversion"]);
        var changes = result.Items.Where(i => i.Kind == "conversion").ToArray();
        var sites = changes.ToDictionary(i => (i.Conversion!.Context, joins[i.Span.Start..i.Span.End]), i => i.Conversion!);
        check(changes.Length == 5 && sites[("join","b.Code")] is { Column: true, From.Base: "nvarchar", To.Base: "int" } &&
            sites[("predicate","@small")] is { Column: false, From.Base: "smallint", To.Base: "int" } &&
            sites[("predicate","a.Id")] is { Column: true, From.Base: "int", To.Base: "bigint" } &&
            sites[("predicate","'ok'")] is { Column: false, From.Base: "varchar", To: { Base: "nvarchar", Capacity.Size: 2 } } &&
            sites[("expression","a.Id")] is { To.Base: "bigint" } && Outputs(result) is [{ Type: null }],
            "join, predicate and arithmetic conversion spans identify only the coerced operand in either direction");

        var additions = await Bind(service, """
            DECLARE @narrow decimal(9,2);
            SELECT Code + 1, 2 + Code, Price + ((-1)), @narrow + ((-1)), CAST(1 AS date) FROM Thing
            """, id,
            ["outputType", "implicitConversion", "narrowing"]);
        check(Outputs(additions) is [{ Type.Value.Base: "int" }, { Type.Value.Base: "int" },
            { Type.Value: { Precision: 19, Scale: 2 } }, { Type: null }, _] &&
            additions.Items.Where(i => i.Conversion is not null).ToArray() is
                [{ Conversion: { Column: true, To.Base: "int" } }, { Conversion: { Column: true, To.Base: "int" } }],
            "numeric addition coerces text on either side, retains stable precision and excludes uncertain promotion and illegal conversions");

        const string writes = "INSERT app.Thing(Id,Code) SELECT CAST(1 AS bigint), CAST('x' AS nvarchar(90))";
        var write = await Bind(service, writes, id, ["narrowing"]);
        check(write.Items.Where(i => i.Conversion is { Explicit: false }).Select(i => i.Conversion).ToArray() is [
                { Context: "write", From.Base: "bigint", To.Base: "int" },
                { Context: "write", From.Capacity.Size: 90, To.Capacity: { Size: 32, Unit: "utf16" } }] &&
            (await Bind(service, writes, id, ["insertTarget"])).Items.Where(i => i.Kind == "target").ToArray() is
                [{ Type.Value.Base: "int" }, { Type.Value.Capacity.Size: 32 }],
            "assignment uses target metadata even when the target has lower precedence and output types are off");

        foreach (var definition in new[]
        {
            "SELECT CAST(1 AS tinyint) AS n INTO #dst;",
            "WITH c AS (SELECT CAST(1 AS tinyint) AS n) SELECT d.n INTO #dst FROM (SELECT n FROM c) AS d;"
        })
        {
            var sql = definition + " INSERT #dst(n) VALUES (2)";
            var local = await Bind(service, sql, families: ["insertTarget"], focus: new(definition.Length, sql.Length));
            check(!local.IsIncomplete && local.Items.Any(i => i is { Kind: "target", Type: { Value.Base: "tinyint", Evidence: "inferred" } }) &&
                Outputs(local).All(i => i.Type is null) && local.Edges is [{ Kind: "assigns" }],
                "a focused INSERT inherits SELECT INTO types through nested scopes even with output type disabled");
        }

        const string shadow = "WITH Thing AS (SELECT Price AS Id FROM app.Thing) INSERT Thing(Id) SELECT CAST(1 AS bigint)";
        var shadowed = await Bind(service, shadow, id, ["insertTarget", "narrowing"]);
        check(shadowed.Items.Any(i => i is { Kind: "target", Type: null }) && shadowed.Edges.Any(e => e.Kind == "assigns") &&
            shadowed.Items.All(i => i.Conversion?.Context != "write"),
            "a CTE destination cannot inherit an identically named physical table's type or conversion");
        check(Outputs(await Bind(service, writes, id, ["outputType"])) is
                [{ Type.Value.Base: "bigint" }, { Type.Value.Capacity.Size: 90 }] &&
            Outputs(await Bind(service, "INSERT app.Thing(Id) VALUES (CAST(NULL AS int))", id, ["nullability"])) is
                [{ Type: null, Nullable.Value: true }],
            "SELECT and VALUES inputs remain independently eligible when INSERT target labels are disabled");

        const string combined = "SELECT CAST(1 AS tinyint) AS x UNION ALL SELECT CAST(2 AS bigint)";
        var setOnly = await Bind(service, combined, families: ["setMapping"]);
        var assignmentOnly = await Bind(service, writes, id, ["insertTarget"]);
        check(Outputs(setOnly) is [{ SetType.Value.Base: "bigint", Type: null }, { SetType: null, Type: null }] &&
            Outputs(assignmentOnly).All(item => item.Type is null && item.SetType is null) &&
            assignmentOnly.Items.Any(i => i is { Kind: "target", Type.Value.Base: "int" }),
            "set and destination types work independently with output type switched off");
        var set = await Bind(service, combined, families: ["outputType", "implicitConversion"]);
        check(set.Edges is [{ Kind: "branch" }] &&
            Outputs(set) is [{ Type.Value.Base: "tinyint", SetType.Value.Base: "bigint" }, { Type.Value.Base: "bigint", SetType: null }] &&
            set.Items.Where(i => i.Conversion is not null).ToArray() is
                [{ Conversion: { Context: "set", From.Base: "tinyint", To.Base: "bigint" } }] &&
            (await Bind(service, "INSERT app.Thing(Id) SELECT * FROM Thing", id, ["narrowing"])).Items.All(i => i.Conversion is null) &&
            (await Bind(service, "SELECT 1 UNION SELECT 2,3", families: ["outputType"])).Items.All(i => i.SetType is null),
            "keep set input, set result and assignment distinct and never pair a partial width");
        foreach (var family in new[] { "implicitConversion", "narrowing" })
        {
            var independent = await Bind(service, combined, families: [family]);
            check(independent.Edges is [{ Kind: "branch" } link] &&
                independent.Items.Where(i => i.Conversion?.Context == "set").ToArray() is [var change] &&
                change.Span == independent.Items[link.To].Span && change.Scope == independent.Items[link.To].Scope &&
                Outputs(independent).All(i => i.Type is null && i.SetType is null),
                family + " alone retains the exact set conversion site and branch proof without output labels");
        }

        const string narrow = "SELECT CAST('private' AS varchar(3)), CAST(N'abc ' AS nvarchar(3)), ISNULL(CAST(NULL AS varchar(3)), 'abcdef')";
        foreach (var (family, sql) in new[]
        {
            ("narrowing", "INSERT dbo.Unknown VALUES (CAST('abcdef' AS varchar(3)))"),
            ("implicitConversion", "DECLARE @n smallint, @b bigint; INSERT dbo.Unknown VALUES (@n + @b)")
        })
        {
            var unboundRow = await Bind(service, sql, families: [family]);
            check(unboundRow.Edges.Count == 0 && unboundRow.Items.All(i => i.Kind != "target" && i.Destination is null) &&
                unboundRow.Items.Single(i => i.Kind == "conversion").Conversion is { Context: "expression" } inside &&
                inside.Explicit == (family == "narrowing"),
                "a VALUES expression proves its own conversions even when the destination columns are unknown");
        }
        var explicitResult = await Bind(service, narrow, families: ["narrowing"]);
        var evidence = explicitResult.Items.Where(i => i.Conversion is not null).Select(i => i.Conversion).ToArray();
        check(evidence is [
                { Explicit: true, CertainLoss: true, From.Capacity.Size: 7, To.Capacity.Size: 3 },
                { Explicit: true, CertainLoss: null, From.Capacity.Unit: "utf16" },
                { Explicit: false, CertainLoss: null, To.Capacity.Size: 3 }] &&
            !JsonSerializer.Serialize(explicitResult, Wire).Contains("private", StringComparison.Ordinal) &&
            (await Bind(service, narrow, families: ["implicitConversion"])).Items.Count(i => i.Conversion is not null) == 1 &&
            (await Bind(service, narrow, families: ["outputType"])).Items.All(i => i.Conversion is null),
            "explicit casts require narrowing, suppress certainty for discarded spaces, and never retain literal contents");
        const string integer = "SELECT CAST(42 AS tinyint), CAST(-1 AS tinyint), CAST(1000 AS decimal(4,2))";
        check((await Bind(service, integer, families: ["narrowing"])).Items.Where(i => i.Conversion is not null)
            .Select(i => i.Conversion).ToArray() is [{ IntegerFits: true }, { IntegerFits: null }, { IntegerFits: null }],
            "only a direct integer in the target range can rule out numeric narrowing");
        const string money = "SELECT CAST(214748 AS smallmoney), CAST(214749 AS smallmoney), CAST(-214748 AS smallmoney)";
        check((await Bind(service, money, families: ["narrowing"])).Items.Where(i => i.Conversion is not null)
            .Select(i => i.Conversion).ToArray() is [{ IntegerFits: true }, { IntegerFits: null }, { IntegerFits: true }],
            "the integer range of smallmoney excludes both partial endpoints");
        const string setWrite = "DECLARE @t TABLE (x tinyint); INSERT @t(x) SELECT 1 UNION ALL SELECT 999; " +
            "INSERT @t(x) VALUES (1), (999);";
        check((await Bind(service, setWrite, families: ["narrowing"])).Items.Where(i => i.Conversion?.Context == "write")
            .Select(i => i.Conversion).ToArray() is [{ IntegerFits: null }, { IntegerFits: true }, { IntegerFits: null }],
            "the first set branch cannot prove a combined write fits, while VALUES rows keep individual proofs");

        const string nested = "DECLARE @n smallint, @b bigint; SELECT CAST(@n+@b AS int), CONVERT(bigint,@n+@b), " +
            "TRY_CAST(@n+@b AS int), TRY_CONVERT(bigint,@n+@b); SELECT COUNT(@n+@b), COUNT_BIG(@n+@b), COUNT(*)";
        foreach (var families in new string[][] { ["implicitConversion"], ["narrowing"], ["implicitConversion", "narrowing"] })
        {
            var graph = await Bind(service, nested, families: families);
            var inner = graph.Items.Where(i => i.Conversion is { Explicit: false }).ToArray();
            check(!graph.IsIncomplete && inner.Length == 6 &&
                inner.All(i => nested[i.Span.Start..i.Span.End] == "@n" &&
                    i.Conversion is { From.Base: "smallint", To.Base: "bigint", Context: "expression" }) &&
                graph.Items.Count(i => i.Conversion is { Explicit: true }) == (families.Contains("narrowing") ? 2 : 0),
                "COUNT and non-text CAST operands emit implicit changes independently of explicit cast hints");
        }

        const string wrapped = "DECLARE @b bigint; SELECT CAST(('private') AS varchar(3)) " +
            "FROM (SELECT 1 AS id) AS d WHERE ((d.id)) = @b";
        var wrappers = await Bind(service, wrapped, families: ["narrowing"]);
        check(wrappers.Items.Where(i => i.Conversion is not null).ToArray() is [
                { Conversion: { Explicit: true, CertainLoss: true } } cast,
                { Conversion: { Column: true, Context: "predicate", From.Base: "int", To.Base: "bigint" } } site] &&
            wrapped[cast.Span.Start..cast.Span.End] == "'private'" && wrapped[site.Span.Start..site.Span.End] == "((d.id))",
            "only the measured literal uses the inner span, while parenthesized comparisons keep their column span");
        const string collated = "SELECT CAST('private' COLLATE Latin1_General_100_BIN2 AS varchar(3))";
        var labelled = await Bind(service, collated, families: ["narrowing"]);
        check(labelled.Items.All(i => i.Conversion?.CertainLoss != true || collated[i.Span.Start..i.Span.End] == "'private'"),
            "a COLLATE suffix must not be counted or sent as part of a measured literal");

        foreach (var condition in new[] { "CASE @n WHEN @b", "CASE WHEN @n = @b" })
        {
            var sql = "DECLARE @n smallint, @b bigint; SELECT " + condition + " THEN 1 ELSE 0 END";
            var converted = await Bind(service, sql, families: ["implicitConversion"]);
            check(converted.Items.Where(i => i.Conversion is not null).ToArray() is
                [{ Conversion: { Context: "predicate", From.Base: "smallint", To.Base: "bigint" } } operand] &&
                sql[operand.Span.Start..operand.Span.End] == "@n", "simple and searched CASE compare the same operand");
        }
        check((await Bind(service, "DECLARE @n smallint, @b bigint; SELECT CASE @n WHEN @b THEN 1 WHEN 2 THEN 3 END",
            families: ["implicitConversion"])).Items.All(i => i.Conversion is null),
            "multiple comparisons do not invent a single conversion at the shared CASE site");

        foreach (var newline in new[] { "\n", "\r\n" })
        {
            var literal = "'a\\" + newline + "b'";
            var continued = await Bind(service, "SELECT " + literal + ", N" + literal +
                ", CAST(" + literal + " AS varchar(2)), CAST(N" + literal + " AS nvarchar(2)), 'a\\b'",
                families: ["outputType", "narrowing"]);
            check(Outputs(continued) is [{ Type: null }, { Type: null }, { Type.Value.Capacity.Size: 2 },
                { Type.Value.Capacity.Size: 2 }, { Type.Value.Capacity.Size: 3 }] &&
                continued.Items.All(i => i.Conversion is null),
                "line continuations cannot inflate literal widths or prove truncation, but a plain backslash counts");
        }
    }
}
