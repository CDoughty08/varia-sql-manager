using System.Text.Json;
using Varia.Backend.BigQuery;
using Varia.Backend.Language.Formatting;
using Varia.Backend.Language.Formatting.BigQueryFormatterRules;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// Comprehensive offline checks for <see cref="BigQueryFormatter"/> (QOL-07c):
/// AST-role casing, safe BigQuery <c>identCase</c>, pipe syntax (<c>|&gt;</c>),
/// <c>bqTrailingComma</c>, <c>bqStringQuotes</c>, <c>bqHashComments</c>,
/// <c>bqTypeAliases</c>, <c>bqBackticks</c>, nested <c>STRUCT</c>/<c>ARRAY</c>,
/// <c>EXCEPT</c>/<c>REPLACE</c>, <c>UNNEST ... WITH OFFSET</c>, DDL <c>OPTIONS</c>/<c>PARTITION BY</c>/<c>CLUSTER BY</c>,
/// scripting blocks, verbatim JS UDF bodies, <c>WHERE</c>/<c>HAVING</c>/<c>QUALIFY</c> anchors,
/// <c>semicolons: finalOptional</c>, shared Doc-IR alignment/River/tabs/operators/qualification,
/// parse-failure policies, templates/directives, and all 6 built-in profiles with full
/// <see cref="SqlFormatVerifier"/> + 2nd-pass idempotence verification.
/// </summary>
internal static class BigQueryFormatterChecks
{
    public const string Argument = "--bigquery-formatter-checks";

    private static readonly JsonSerializerOptions WireJson = new(JsonSerializerDefaults.Web);

    public static async Task RunAsync(Action<bool, string> check)
    {
        var service = new SqlFormatService();
        var testCatalog = new SqlFormatCatalogMetadata(
            DefaultSchema: "ds",
            IsCaseSensitiveOrBinary: false,
            Tables: [
                new SqlFormatCatalogTable("MyDataset", "MyTable", ["UnaliasedCol", "AliasedCol", "FilterCol", "WhereCol"]),
                new SqlFormatCatalogTable("ds", "orders", ["id", "order_id", "amount"]),
                new SqlFormatCatalogTable("ds", "items", ["oid", "id"]),
                new SqlFormatCatalogTable("ds", "t", ["id"]),
                new SqlFormatCatalogTable("p.d", "orders", ["id", "order_id", "amount"]),
                new SqlFormatCatalogTable("p.d", "my-table", ["id"])
            ]);

        FormatSqlResult Fmt(
            string sql,
            object? options = null,
            object? enabledClasses = null,
            object? behavior = null,
            FormatSqlRange? range = null,
            SqlFormatCatalogMetadata? metadata = null,
            CancellationToken cancellationToken = default)
        {
            var defaultBehavior = behavior ?? new { insertFinalNewline = false, verifyFormattingOutput = true };
            return service.Format(new FormatSqlArgs(
                sql,
                Dialect: Providers.BigQuery,
                Range: range,
                EnabledClasses: enabledClasses is null ? null : JsonSerializer.SerializeToElement(enabledClasses, WireJson),
                Options: options is null ? null : JsonSerializer.SerializeToElement(options, WireJson),
                Behavior: JsonSerializer.SerializeToElement(defaultBehavior, WireJson)),
                metadata,
                cancellationToken);
        }

        // 1. All-OFF byte-for-byte identity & Honest Layout-OFF AST pass
        {
            const string raw = "select   date('2026-01-01'),  cast(x as int),  \"hi\",  `col`  from  `my-proj.ds.tbl`  where a != 1  # note\n";
            var allOff = Fmt(raw, enabledClasses: new { layout = false, casing = false, normalize = false, rewrite = false });
            check(!allOff.Aborted && !allOff.Changed && allOff.Report.Verified && allOff.FormattedSql == raw,
                "All 4 style classes OFF produces byte-for-byte identity");

            var layoutOff = Fmt(
                raw,
                options: new
                {
                    kwCase = "upper",
                    fnCase = "lower",
                    typeCase = "upper",
                    bqTypeAliases = "canonical",
                    bqStringQuotes = "single",
                    bqBackticks = "strip",
                    bqHashComments = "toDash",
                    inequalityOp = "<>",
                    normCommentSpace = true
                },
                enabledClasses: new { layout = false, casing = true, normalize = true, rewrite = false });
            check(!layoutOff.Aborted && layoutOff.Report.Verified && layoutOff.Report.Idempotent
                && layoutOff.FormattedSql == "SELECT   date('2026-01-01'),  CAST(x AS INT64),  'hi',  col  FROM  `my-proj.ds.tbl`  WHERE a <> 1  -- note\n"
                && layoutOff.Report.ChangedTokensByClass.Layout == 0
                && layoutOff.Report.InactiveRules.Any(r => r.Rule == "bqPipeLayout" && r.Reason == "requiresLayout"),
                $"Layout-OFF runs AST-accurate Casing+Normalize in place with zero layout changes and reports requiresLayout inactive rules (got: {layoutOff.FormattedSql})");
        }

        // 2. AST-Role Casing ([C])
        {
            // DATE() (fnCase) vs CAST(... AS DATE) (typeCase) vs column `date` (untouched),
            // SAFE./NET. prefix casing vs user dataset prefix untouched, IS NULL vs NULL, fnLikeKwCase,
            // STRUCT/ARRAY as types, @@system_var untouched, backticks untouched, hex & exponent, inserted kw case.
            var res = Fmt(
                "select date(ts) as d, cast(x as date) as c, date, safe.parse_date('%Y', s), net.host(u), MyDataset.my_udf(a), coalesce(a, null), if(a is not null, true, false), cast(x as array<struct<v int64>>), @@dataset_project_id, `select`, 0x1a2B, 1.5e-3 from `p.d.t`",
                options: new
                {
                    kwCase = "upper",
                    fnCase = "lower",
                    fnLikeKwCase = "upper",
                    typeCase = "upper",
                    literalCase = "lower",
                    asCase = "lower",
                    hexLiteralCase = "upper",
                    exponentCase = "upper",
                    colLayout = "inline",
                    nlAfterSelect = false,
                    semicolons = "preserve"
                });
            check(!res.Aborted && res.Report.Verified && res.Report.Idempotent
                && res.FormattedSql.Contains("date(ts) as d", StringComparison.Ordinal)
                && res.FormattedSql.Contains("CAST(x as DATE) as c", StringComparison.Ordinal)
                && res.FormattedSql.Contains(", date,", StringComparison.Ordinal)
                && res.FormattedSql.Contains("safe.parse_date('%Y', s)", StringComparison.Ordinal)
                && res.FormattedSql.Contains("net.host(u)", StringComparison.Ordinal)
                && res.FormattedSql.Contains("MyDataset.my_udf(a)", StringComparison.Ordinal)
                && res.FormattedSql.Contains("COALESCE(a, null)", StringComparison.Ordinal)
                && res.FormattedSql.Contains("IF(a IS NOT NULL, true, false)", StringComparison.Ordinal)
                && res.FormattedSql.Contains("ARRAY<STRUCT<v INT64>>", StringComparison.Ordinal)
                && res.FormattedSql.Contains("@@dataset_project_id", StringComparison.Ordinal)
                && res.FormattedSql.Contains("`select`", StringComparison.Ordinal)
                && res.FormattedSql.Contains("0x1A2B", StringComparison.Ordinal)
                && res.FormattedSql.Contains("1.5E-3", StringComparison.Ordinal),
                $"AST-role casing distinguishes DATE()/AS DATE/date column, SAFE./NET. vs user dataset, IS NOT NULL vs null, STRUCT/ARRAY, @@sysvar, backticks, hex/exponent (got: {res.FormattedSql})");

            // Inserted keywords match prevailing lowercase source when kwCase == preserve
            var prevailingLower = Fmt(
                "select a x from t join u on t.id = u.id order by a",
                options: new
                {
                    kwCase = "preserve",
                    insertedKwCase = "matchPrevailing",
                    colAliasAs = "always",
                    joinInner = "explicit",
                    explicitAsc = "always",
                    colLayout = "inline",
                    nlAfterSelect = false,
                    semicolons = "preserve"
                });
            check(!prevailingLower.Aborted && prevailingLower.Report.Verified && prevailingLower.Report.Idempotent
                && prevailingLower.FormattedSql.Contains("a as x", StringComparison.Ordinal)
                && prevailingLower.FormattedSql.Contains("inner join u", StringComparison.Ordinal)
                && prevailingLower.FormattedSql.Contains("order by a asc", StringComparison.Ordinal),
                $"Inserted keywords match prevailing lowercase source when kwCase=preserve (got: {prevailingLower.FormattedSql})");

            // kwCaseOverrides
            var kwOv = Fmt(
                "select a from t where a = 1",
                options: new
                {
                    kwCase = "upper",
                    kwCaseOverrides = new Dictionary<string, string> { ["select"] = "lower" },
                    colLayout = "inline",
                    nlAfterSelect = false,
                    semicolons = "preserve"
                });
            check(!kwOv.Aborted && kwOv.Report.Verified && kwOv.FormattedSql.StartsWith("select a\nFROM t", StringComparison.Ordinal),
                $"kwCaseOverrides applies per-keyword casing override (got: {kwOv.FormattedSql})");
        }

        // 3. identCase ([R, meta]) safety invariants on BigQuery
        {
            const string sql = """
                WITH MyCte AS (
                    SELECT o.UnaliasedCol, o.AliasedCol AS MyAlias, `QuotedCol`
                    FROM MyProj.MyDataset.MyTable AS o
                    WHERE o.FilterCol = 1
                )
                SELECT UnaliasedOut, c.RefCol AS out_col
                FROM MyCte AS c
                WHERE c.WhereCol > 0;
                CREATE TABLE MyProj.MyDataset.NewTbl (
                    ColOne INT64
                )
                PARTITION BY DATE(PartCol)
                CLUSTER BY ClusCol
                OPTIONS (description = 'keep');
                """;
            // Without metadata, identCase is honestly reported inactive (requiresMetadata) and NEVER applied!
            var noMetaRes = Fmt(sql, options: new { identCase = "lower", colLayout = "inline", nlAfterSelect = false, bqDdlOptionsLayout = "inline" });
            check(!noMetaRes.Aborted && noMetaRes.Report.Verified && noMetaRes.Report.Idempotent
                && noMetaRes.Report.InactiveRules.Any(r => r.Rule == "identCase" && r.Reason == "requiresMetadata")
                && noMetaRes.FormattedSql.Contains("o.AliasedCol AS MyAlias,", StringComparison.Ordinal)
                && noMetaRes.FormattedSql.Contains("WHERE o.FilterCol = 1", StringComparison.Ordinal),
                $"identCase is inactive without metadata and does not rewrite identifiers (got:\n{noMetaRes.FormattedSql})");

            // With metadata, identCase applies safely while skipping unaliased SELECT outputs, aliases, backticks, CTEs, DDL defs, and BQ table paths
            var res = Fmt(sql, options: new { identCase = "lower", colLayout = "inline", nlAfterSelect = false, bqDdlOptionsLayout = "inline" }, metadata: testCatalog);
            check(!res.Aborted && res.Report.Verified && res.Report.Idempotent
                && !res.Report.InactiveRules.Any(r => r.Rule == "identCase")
                && res.FormattedSql.Contains("WITH MyCte AS", StringComparison.Ordinal)
                && res.FormattedSql.Contains("o.UnaliasedCol,", StringComparison.Ordinal)
                && res.FormattedSql.Contains("o.aliasedcol AS MyAlias,", StringComparison.Ordinal)
                && res.FormattedSql.Contains("`QuotedCol`", StringComparison.Ordinal)
                && res.FormattedSql.Contains("FROM MyProj.MyDataset.MyTable AS o", StringComparison.Ordinal)
                && res.FormattedSql.Contains("WHERE o.filtercol = 1", StringComparison.Ordinal)
                && res.FormattedSql.Contains("SELECT UnaliasedOut, c.refcol AS out_col", StringComparison.Ordinal)
                && res.FormattedSql.Contains("WHERE c.wherecol > 0;", StringComparison.Ordinal)
                && res.FormattedSql.Contains("CREATE TABLE MyProj.MyDataset.NewTbl", StringComparison.Ordinal)
                && res.FormattedSql.Contains("ColOne INT64", StringComparison.Ordinal)
                && res.FormattedSql.Contains("PARTITION BY DATE(PartCol)", StringComparison.Ordinal)
                && res.FormattedSql.Contains("CLUSTER BY ClusCol", StringComparison.Ordinal),
                $"identCase (with metadata) skips unaliased BQ SELECT outputs, aliases, backticks, CTEs, DDL definitions, and BQ table paths while casing column refs (abort={res.AbortReason}, got:\n{res.FormattedSql})");

            // identCase with Casing OFF + Rewrite ON + metadata (tests declared rewrite edit path in verifier!)
            var casingOffIdent = Fmt(
                "SELECT o.FilterCol AS f FROM MyProj.MyDs.MyTbl AS o WHERE o.WhereCol = 1;",
                options: new { identCase = "lower", colLayout = "inline", nlAfterSelect = false },
                enabledClasses: new { layout = true, casing = false, normalize = false, rewrite = true },
                metadata: testCatalog);
            check(!casingOffIdent.Aborted && casingOffIdent.Report.Verified && casingOffIdent.Report.Idempotent
                && casingOffIdent.FormattedSql.Contains("o.filtercol AS f", StringComparison.Ordinal)
                && casingOffIdent.FormattedSql.Contains("WHERE o.wherecol = 1;", StringComparison.Ordinal),
                $"identCase (with metadata) verifies cleanly when Casing=false and Rewrite=true (got: {casingOffIdent.FormattedSql})");
        }

        // 4. BigQuery Pipe Syntax (|>)
        {
            const string pipeSql = "from `p.d.orders` |> where status = 'OPEN' |> extend amount * 1.1 as gross |> set status = 'CLOSED' |> aggregate sum(gross) as total group by region |> order by total desc |> limit 10";
            var pipeBreak = Fmt(pipeSql, options: new { bqPipeLayout = "alwaysBreak", bqPipeIndent = true, semicolons = "finalOptional" });
            check(!pipeBreak.Aborted && pipeBreak.Report.Verified && pipeBreak.Report.Idempotent
                && pipeBreak.FormattedSql.Contains("FROM `p.d.orders`\n    |> WHERE status = 'OPEN'\n    |> EXTEND amount * 1.1 AS gross", StringComparison.Ordinal)
                && pipeBreak.FormattedSql.Contains("|> AGGREGATE SUM(gross) AS total", StringComparison.Ordinal)
                && pipeBreak.FormattedSql.Contains("GROUP BY region", StringComparison.Ordinal)
                && pipeBreak.FormattedSql.Contains("|> ORDER BY total DESC", StringComparison.Ordinal)
                && pipeBreak.FormattedSql.Contains("|> LIMIT 10", StringComparison.Ordinal),
                $"Pipe syntax formats all stages with bqPipeIndent=true (got:\n{pipeBreak.FormattedSql})");

            var pipeThresholdKeep = Fmt("FROM t |> WHERE a = 1 |> LIMIT 5", options: new { bqPipeLayout = "breakOverN", bqPipeBreakOverN = 3, semicolons = "preserve" });
            check(!pipeThresholdKeep.Aborted && pipeThresholdKeep.Report.Verified && !pipeThresholdKeep.FormattedSql.Contains('\n'),
                $"bqPipeLayout=breakOverN keeps <= N stages inline (got: {pipeThresholdKeep.FormattedSql})");

            var pipeThresholdBreak = Fmt("FROM t |> WHERE a = 1 |> SELECT a |> LIMIT 5", options: new { bqPipeLayout = "breakOverN", bqPipeBreakOverN = 2, semicolons = "preserve" });
            check(!pipeThresholdBreak.Aborted && pipeThresholdBreak.Report.Verified && pipeThresholdBreak.FormattedSql.Contains("\n|> WHERE", StringComparison.Ordinal),
                $"bqPipeLayout=breakOverN breaks > N stages (got:\n{pipeThresholdBreak.FormattedSql})");

            // fnParenSpace: before applies inside pipe AGGREGATE SUM (x) and CAST (x AS INT64)
            var pipeFnSpace = Fmt("FROM t |> AGGREGATE SUM(x) AS s, CAST(1 AS INT64) AS c", options: new { bqPipeLayout = "inline", fnParenSpace = "before", semicolons = "preserve" });
            check(!pipeFnSpace.Aborted && pipeFnSpace.Report.Verified
                && pipeFnSpace.FormattedSql.Contains("SUM (x)", StringComparison.Ordinal)
                && pipeFnSpace.FormattedSql.Contains("CAST (1 AS INT64)", StringComparison.Ordinal),
                $"fnParenSpace=before applies to pipe SUM (x) and CAST (1 AS INT64) (got: {pipeFnSpace.FormattedSql})");
        }

        // 5. bqTrailingComma (preserve / add / remove + Layout-only NEVER drops + leading-comma safety)
        {
            const string withTrailing = "SELECT\n    a,\n    b,\nFROM t;";
            // Layout-only (normalize=false) MUST NEVER drop existing trailing comma!
            var layoutOnlyKeep = Fmt(withTrailing, options: new { bqTrailingComma = "remove" }, enabledClasses: new { layout = true, casing = true, normalize = false, rewrite = false });
            check(!layoutOnlyKeep.Aborted && layoutOnlyKeep.Report.Verified && layoutOnlyKeep.FormattedSql == "SELECT\n    a,\n    b,\nFROM t;",
                $"Layout-only run NEVER drops existing trailing comma (got:\n{layoutOnlyKeep.FormattedSql})");

            // bqTrailingComma: add on multi-line SELECT adds trailing comma
            var added = Fmt("SELECT a, b FROM t;", options: new { bqTrailingComma = "add", colLayout = "alwaysBreak" });
            check(!added.Aborted && added.Report.Verified && added.Report.Idempotent
                && added.FormattedSql == "SELECT\n    a,\n    b,\nFROM t;",
                $"bqTrailingComma=add adds trailing comma on multi-line SELECT (got:\n{added.FormattedSql})");

            // bqTrailingComma: add does NOT add trailing comma on single-line SELECT!
            var addedSingle = Fmt("SELECT a, b FROM t;", options: new { bqTrailingComma = "add", colLayout = "inline", nlAfterSelect = false });
            check(!addedSingle.Aborted && addedSingle.Report.Verified && addedSingle.Report.Idempotent
                && addedSingle.FormattedSql == "SELECT a, b\nFROM t;",
                $"bqTrailingComma=add does NOT add trailing comma on single-line SELECT (got:\n{addedSingle.FormattedSql})");

            // bqTrailingComma: add + commaPos: leading -> defined non-contradictory behavior + conflict warning
            var addWithLeading = Fmt("SELECT a, b FROM t;", options: new { bqTrailingComma = "add", commaPos = "leading", colLayout = "alwaysBreak" });
            check(!addWithLeading.Aborted && addWithLeading.Report.Verified && addWithLeading.Report.Idempotent
                && addWithLeading.FormattedSql == "SELECT\n    a\n    , b\nFROM t;"
                && addWithLeading.Report.Conflicts.Any(c => c.Rule == "bqTrailingComma"),
                $"bqTrailingComma=add with leading commas skips dangling trailing comma and reports conflict (got:\n{addWithLeading.FormattedSql})");

            // bqTrailingComma: remove strips trailing comma
            var removed = Fmt(withTrailing, options: new { bqTrailingComma = "remove", colLayout = "alwaysBreak" });
            check(!removed.Aborted && removed.Report.Verified && removed.Report.Idempotent
                && removed.FormattedSql == "SELECT\n    a,\n    b\nFROM t;",
                $"bqTrailingComma=remove strips trailing comma cleanly (got:\n{removed.FormattedSql})");
        }

        // 6. bqStringQuotes (single / double + strict verbatim preservation of triple/raw/bytes!)
        {
            const string strSql = """""SELECT "it's \"ok\"", 'a\'b', """triple "doc\"""", '''triple 'sq\'''', r"raw\path", b"bytes", rb'raw_bytes', br"br_val" FROM t;""""";
            var toSingle = Fmt(strSql, options: new { bqStringQuotes = "single", colLayout = "inline", nlAfterSelect = false });
            check(!toSingle.Aborted && toSingle.Report.Verified && toSingle.Report.Idempotent
                && toSingle.FormattedSql.Contains("'it\\'s \"ok\"'", StringComparison.Ordinal)
                && toSingle.FormattedSql.Contains("'a\\'b'", StringComparison.Ordinal)
                && toSingle.FormattedSql.Contains("\"\"\"triple \"doc\\\"\"\"\"", StringComparison.Ordinal)
                && toSingle.FormattedSql.Contains("r\"raw\\path\"", StringComparison.Ordinal)
                && toSingle.FormattedSql.Contains("b\"bytes\"", StringComparison.Ordinal)
                && toSingle.FormattedSql.Contains("rb'raw_bytes'", StringComparison.Ordinal)
                && toSingle.FormattedSql.Contains("br\"br_val\"", StringComparison.Ordinal),
                $"bqStringQuotes=single converts plain strings with escaping while preserving triple/raw/bytes verbatim (got: {toSingle.FormattedSql})");

            var toDouble = Fmt("SELECT 'hello \"world\"', r'raw\\d' FROM t;", options: new { bqStringQuotes = "double", colLayout = "inline", nlAfterSelect = false });
            check(!toDouble.Aborted && toDouble.Report.Verified && toDouble.Report.Idempotent
                && toDouble.FormattedSql.Contains("\"hello \\\"world\\\"\"", StringComparison.Ordinal)
                && toDouble.FormattedSql.Contains("r'raw\\d'", StringComparison.Ordinal),
                $"bqStringQuotes=double converts plain single quotes and preserves raw strings (got: {toDouble.FormattedSql})");
        }

        // 7. bqHashComments (toDash / toHash + banner & #legacySQL/#standardSQL/#Name exemptions)
        {
            const string cmtSql = "#standardSQL\n# #Name=\"Sales\"\n########\n--------\n#note\n--legacySQL\n-- regular\nSELECT 1;";
            var toDash = Fmt(cmtSql, options: new { bqHashComments = "toDash", normCommentSpace = true });
            check(!toDash.Aborted && toDash.Report.Verified && toDash.Report.Idempotent
                && toDash.FormattedSql.Contains("#standardSQL\n", StringComparison.Ordinal)
                && toDash.FormattedSql.Contains("# #Name=\"Sales\"\n", StringComparison.Ordinal)
                && toDash.FormattedSql.Contains("########\n", StringComparison.Ordinal)
                && toDash.FormattedSql.Contains("--------\n", StringComparison.Ordinal)
                && toDash.FormattedSql.Contains("-- note\n", StringComparison.Ordinal),
                $"bqHashComments=toDash preserves #standardSQL, #Name, and banners while converting #note -> -- note (got:\n{toDash.FormattedSql})");

            var toHash = Fmt("--legacySQL\n--------\n-- hello\nSELECT 1;", options: new { bqHashComments = "toHash", normCommentSpace = true });
            check(!toHash.Aborted && toHash.Report.Verified && toHash.Report.Idempotent
                && toHash.FormattedSql.Contains("-- legacySQL\n", StringComparison.Ordinal)
                && !BigQueryErrors.IsLegacySql(toHash.FormattedSql)
                && toHash.FormattedSql.Contains("--------\n", StringComparison.Ordinal)
                && toHash.FormattedSql.Contains("# hello\n", StringComparison.Ordinal),
                $"bqHashComments=toHash converts -- hello -> # hello while refusing to activate --legacySQL or mutate banners (got:\n{toHash.FormattedSql})");
        }

        // 8. bqTypeAliases (canonical in type positions ONLY; NEVER mutates columns named integer/boolean/decimal/date/string/struct!)
        {
            const string typeSql = """
                DECLARE a INT;
                DECLARE b INTEGER;
                DECLARE c BIGINT;
                DECLARE d SMALLINT;
                DECLARE e TINYINT;
                DECLARE f BYTEINT;
                DECLARE g BOOLEAN;
                DECLARE h DECIMAL(10, 2);
                DECLARE i BIGDECIMAL;
                SELECT
                    integer, boolean, decimal, date, string, `struct`,
                    CAST(x AS INT) AS integer,
                    SAFE_CAST(y AS BOOLEAN) AS boolean,
                    CAST(z AS ARRAY<STRUCT<n BIGINT, m DECIMAL>>) AS nested
                FROM t;
                """;
            var canon = Fmt(typeSql, options: new { bqTypeAliases = "canonical", typeCase = "upper", colLayout = "inline", nlAfterSelect = false });
            check(!canon.Aborted && canon.Report.Verified && canon.Report.Idempotent
                && canon.FormattedSql.Contains("DECLARE a INT64;", StringComparison.Ordinal)
                && canon.FormattedSql.Contains("DECLARE b INT64;", StringComparison.Ordinal)
                && canon.FormattedSql.Contains("DECLARE c INT64;", StringComparison.Ordinal)
                && canon.FormattedSql.Contains("DECLARE d INT64;", StringComparison.Ordinal)
                && canon.FormattedSql.Contains("DECLARE e INT64;", StringComparison.Ordinal)
                && canon.FormattedSql.Contains("DECLARE f INT64;", StringComparison.Ordinal)
                && canon.FormattedSql.Contains("DECLARE g BOOL;", StringComparison.Ordinal)
                && canon.FormattedSql.Contains("DECLARE h NUMERIC(10, 2);", StringComparison.Ordinal)
                && canon.FormattedSql.Contains("DECLARE i BIGNUMERIC;", StringComparison.Ordinal)
                && canon.FormattedSql.Contains("SELECT integer, boolean, decimal, date, string, `struct`,", StringComparison.Ordinal)
                && canon.FormattedSql.Contains("CAST(x AS INT64) AS integer", StringComparison.Ordinal)
                && canon.FormattedSql.Contains("SAFE_CAST(y AS BOOL) AS boolean", StringComparison.Ordinal)
                && canon.FormattedSql.Contains("ARRAY<STRUCT<n INT64, m NUMERIC>>", StringComparison.Ordinal),
                $"bqTypeAliases=canonical rewrites all type aliases strictly in type positions while leaving columns/aliases untouched (got:\n{canon.FormattedSql})");
        }

        // 9. bqBackticks (preserve / always / perSegment / strip + reserved-word & legal-ident guard, NEVER invents prefixes!)
        {
            var always = Fmt("SELECT a FROM proj.ds.tbl;", options: new { bqBackticks = "always", colLayout = "inline", nlAfterSelect = false });
            check(!always.Aborted && always.Report.Verified && always.Report.Idempotent
                && always.FormattedSql.Contains("FROM `proj.ds.tbl`;", StringComparison.Ordinal),
                $"bqBackticks=always wraps whole table path without inventing prefixes (got: {always.FormattedSql})");

            var alwaysSingle = Fmt("SELECT a FROM orders;", options: new { bqBackticks = "always", colLayout = "inline", nlAfterSelect = false });
            check(!alwaysSingle.Aborted && alwaysSingle.Report.Verified && alwaysSingle.FormattedSql.Contains("FROM `orders`;", StringComparison.Ordinal),
                $"bqBackticks=always quotes bare table name without inventing project/dataset (got: {alwaysSingle.FormattedSql})");

            var perSeg = Fmt("SELECT a FROM `my-proj.ds.tbl`;", options: new { bqBackticks = "perSegment", colLayout = "inline", nlAfterSelect = false });
            check(!perSeg.Aborted && perSeg.Report.Verified && perSeg.Report.Idempotent
                && perSeg.FormattedSql.Contains("FROM `my-proj`.`ds`.`tbl`;", StringComparison.Ordinal),
                $"bqBackticks=perSegment splits whole-path backticks into per-segment backticks (got: {perSeg.FormattedSql})");

            var strip = Fmt("SELECT `col`, `order`, `my col`, `1abc` FROM `my-proj.ds.tbl` JOIN `clean_proj.clean_ds.clean_tbl` ON 1 = 1;",
                options: new { bqBackticks = "strip", colLayout = "inline", nlAfterSelect = false, joinInner = "preserve" });
            check(!strip.Aborted && strip.Report.Verified && strip.Report.Idempotent
                && strip.FormattedSql.Contains("SELECT col, `order`, `my col`, `1abc`", StringComparison.Ordinal)
                && strip.FormattedSql.Contains("FROM `my-proj.ds.tbl`", StringComparison.Ordinal)
                && strip.FormattedSql.Contains("JOIN clean_proj.clean_ds.clean_tbl", StringComparison.Ordinal),
                $"bqBackticks=strip strips legal identifiers and clean paths while keeping reserved/spaced/digit/hyphenated backticks (got:\n{strip.FormattedSql})");
        }

        // 10. Nested STRUCT/ARRAY, EXCEPT/REPLACE, SELECT AS STRUCT, UNNEST + WITH OFFSET, DDL OPTIONS/PARTITION/CLUSTER, Scripting, JS UDF verbatim!
        {
            const string nestedSql = "SELECT AS STRUCT a.* EXCEPT (secret, internal_id) REPLACE (a.val * 2 AS val), STRUCT<k STRING, v ARRAY<STRUCT<x INT64, y STRING>>>('a', [STRUCT(1 AS x, 'b' AS y)]) AS payload FROM t, UNNEST(t.items) AS item WITH OFFSET AS pos GROUP BY ALL;";
            var nested = Fmt(nestedSql, options: new { bqStructLayout = "alwaysBreak", bqExceptLayout = "alwaysBreak", bqUnnestOffsetLayout = "newLine" });
            check(!nested.Aborted && nested.Report.Verified && nested.Report.Idempotent
                && nested.FormattedSql.Contains("SELECT AS STRUCT", StringComparison.Ordinal)
                && nested.FormattedSql.Contains("EXCEPT (\n", StringComparison.Ordinal)
                && nested.FormattedSql.Contains("REPLACE (\n", StringComparison.Ordinal)
                && nested.FormattedSql.Contains("STRUCT<\n", StringComparison.Ordinal)
                && nested.FormattedSql.Contains("\n    WITH OFFSET AS pos", StringComparison.Ordinal)
                && nested.FormattedSql.Contains("GROUP BY ALL;", StringComparison.Ordinal),
                $"Nested STRUCT/ARRAY, EXCEPT/REPLACE, SELECT AS STRUCT, UNNEST WITH OFFSET, and GROUP BY ALL format cleanly (got:\n{nested.FormattedSql})");

            // DDL OPTIONS measures width INDEPENDENTLY of PARTITION BY / CLUSTER BY
            const string ddlSql = """
                CREATE OR REPLACE TABLE `p.d.events` (
                    event_id INT64 NOT NULL OPTIONS (description = 'pk'),
                    event_ts TIMESTAMP,
                    user_region STRING
                )
                PARTITION BY DATE_TRUNC(event_ts, DAY)
                CLUSTER BY user_region, event_id
                OPTIONS (description = 'Events', require_partition_filter = TRUE);
                """;
            var ddlRes = Fmt(ddlSql, options: new { maxLineWidth = 75, bqDdlOptionsLayout = "inlineIfFits", alignDdl = true });
            check(!ddlRes.Aborted && ddlRes.Report.Verified && ddlRes.Report.Idempotent
                && ddlRes.FormattedSql.Contains("PARTITION BY DATE_TRUNC(event_ts, DAY)\nCLUSTER BY user_region, event_id\nOPTIONS (description = 'Events', require_partition_filter = TRUE);", StringComparison.Ordinal),
                $"DDL OPTIONS measures width independently of PARTITION BY/CLUSTER BY and stays inline when <= 75 chars (got:\n{ddlRes.FormattedSql})");

            // JS UDF body untouched BYTE-FOR-BYTE verbatim (weird indentation, quotes, trailing spaces inside JS!)
            const string jsBody = "r\"\"\"\n  function  foo(x)  {\n    const s = \"keep 'quotes'   \";\n    return x + 1;\n  }\n\"\"\"";
            var udfSql = $"create temp function my_js(x int64) returns int64 language js as {jsBody};";
            var udfRes = Fmt(udfSql, options: new { bqStringQuotes = "single", kwCase = "upper", typeCase = "upper" });
            check(!udfRes.Aborted && udfRes.Report.Verified && udfRes.Report.Idempotent
                && udfRes.FormattedSql.Contains(jsBody, StringComparison.Ordinal),
                $"JS UDF opaque body survives byte-for-byte verbatim (got:\n{udfRes.FormattedSql})");

            // BigQuery Scripting (DECLARE, SET, BEGIN...EXCEPTION...END, IF/ELSEIF/ELSE/END IF, LOOP, CALL)
            const string scriptSql = """
                declare total int64 default 0;
                begin
                if total = 0 then
                set total = 1;
                elseif total < 0 then
                set total = 2;
                else
                call `p.d.my_proc`(total);
                end if;
                loop
                leave;
                end loop;
                exception when error then
                raise using message = @@error.message;
                end;
                """;
            var scriptRes = Fmt(scriptSql, options: new { indentSize = 2, semicolons = "finalOptional" });
            check(!scriptRes.Aborted && scriptRes.Report.Verified && scriptRes.Report.Idempotent
                && scriptRes.FormattedSql.Contains("DECLARE total INT64 DEFAULT 0;", StringComparison.Ordinal)
                && scriptRes.FormattedSql.Contains("  IF total = 0 THEN\n    SET total = 1;\n", StringComparison.Ordinal)
                && scriptRes.FormattedSql.Contains("EXCEPTION WHEN ERROR THEN\n  RAISE USING MESSAGE = @@error.message;\nEND", StringComparison.Ordinal),
                $"BigQuery scripting blocks format cleanly and keep inter-statement/block semicolons even under finalOptional (got:\n{scriptRes.FormattedSql})");
        }

        // 11. WHERE / HAVING / QUALIFY Anchors & Semicolons
        {
            // TRUE anchor + top-level OR parenthesize vs skip + conflict warning with boolPos: after
            var anchorOrParen = Fmt(
                "SELECT a FROM t WHERE a = 1 OR b = 2 HAVING SUM(a) > 0 QUALIFY ROW_NUMBER() OVER () = 1;",
                options: new
                {
                    whereAnchor = "TRUE",
                    havingAnchor = "1=1",
                    qualifyAnchor = "TRUE",
                    whereAnchorOrPolicy = "parenthesize",
                    boolPos = "after",
                    colLayout = "inline",
                    nlAfterSelect = false
                });
            check(!anchorOrParen.Aborted && anchorOrParen.Report.Verified && anchorOrParen.Report.Idempotent
                && anchorOrParen.FormattedSql.Contains("WHERE TRUE\nAND (a = 1 OR b = 2)", StringComparison.Ordinal)
                && anchorOrParen.FormattedSql.Contains("HAVING 1 = 1\nAND SUM(a) > 0", StringComparison.Ordinal)
                && anchorOrParen.FormattedSql.Contains("QUALIFY TRUE\nAND ROW_NUMBER() OVER () = 1", StringComparison.Ordinal)
                && anchorOrParen.Report.Conflicts.Any(c => c.Rule == "whereAnchor")
                && anchorOrParen.Report.Conflicts.Any(c => c.Rule == "havingAnchor")
                && anchorOrParen.Report.Conflicts.Any(c => c.Rule == "qualifyAnchor"),
                $"whereAnchor/havingAnchor/qualifyAnchor parenthesize top-level OR, keep leading AND, and report conflicts with boolPos=after (got:\n{anchorOrParen.FormattedSql})");

            var anchorOrSkip = Fmt(
                "SELECT a FROM t WHERE a = 1 OR b = 2;",
                options: new { whereAnchor = "TRUE", whereAnchorOrPolicy = "skip", colLayout = "inline", nlAfterSelect = false });
            check(!anchorOrSkip.Aborted && anchorOrSkip.Report.Verified
                && !anchorOrSkip.FormattedSql.Contains("TRUE", StringComparison.Ordinal),
                $"whereAnchorOrPolicy=skip skips anchoring top-level OR predicate (got:\n{anchorOrSkip.FormattedSql})");

            // whereAnchorScope: selectOnly (default) vs allDml
            var dmlDefault = Fmt("DELETE FROM t WHERE id = 1;", options: new { whereAnchor = "TRUE", whereAnchorScope = "selectOnly" });
            var dmlAll = Fmt("DELETE FROM t WHERE id = 1;", options: new { whereAnchor = "TRUE", whereAnchorScope = "allDml" });
            check(!dmlDefault.Aborted && dmlDefault.Report.Verified && !dmlDefault.FormattedSql.Contains("TRUE", StringComparison.Ordinal)
                && !dmlAll.Aborted && dmlAll.Report.Verified && dmlAll.FormattedSql.Contains("WHERE TRUE\nAND id = 1;", StringComparison.Ordinal),
                $"whereAnchorScope honors selectOnly vs allDml (default={dmlDefault.FormattedSql} | all={dmlAll.FormattedSql})");

            // removeExisting: strips ONLY top-level AND TRUE / AND 1=1 (never OR, bare WHERE TRUE, FALSE, 1=0!)
            var rmOk = Fmt("SELECT a FROM t WHERE TRUE AND a = 1 AND b = 2;", options: new { whereAnchor = "removeExisting", colLayout = "inline", nlAfterSelect = false });
            var rmSafeOr = Fmt("SELECT a FROM t WHERE TRUE OR a = 1;", options: new { whereAnchor = "removeExisting", colLayout = "inline", nlAfterSelect = false });
            var rmSafeBare = Fmt("SELECT a FROM t WHERE TRUE;", options: new { whereAnchor = "removeExisting", colLayout = "inline", nlAfterSelect = false });
            var rmSafeFalse = Fmt("SELECT a FROM t WHERE FALSE AND a = 1;", options: new { whereAnchor = "removeExisting", colLayout = "inline", nlAfterSelect = false });
            var rmSafe10 = Fmt("SELECT a FROM t WHERE 1 = 0 AND a = 1;", options: new { whereAnchor = "removeExisting", colLayout = "inline", nlAfterSelect = false });
            check(!rmOk.Aborted && rmOk.Report.Verified && !rmOk.FormattedSql.Contains("TRUE", StringComparison.Ordinal)
                && !rmSafeOr.Aborted && rmSafeOr.Report.Verified && rmSafeOr.FormattedSql.Contains("TRUE", StringComparison.Ordinal)
                && !rmSafeBare.Aborted && rmSafeBare.Report.Verified && rmSafeBare.FormattedSql.Contains("WHERE TRUE", StringComparison.Ordinal)
                && !rmSafeFalse.Aborted && rmSafeFalse.Report.Verified && rmSafeFalse.FormattedSql.Contains("FALSE", StringComparison.Ordinal)
                && !rmSafe10.Aborted && rmSafe10.Report.Verified && rmSafe10.FormattedSql.Contains("1 = 0", StringComparison.Ordinal),
                "whereAnchor=removeExisting removes only top-level AND TRUE/1=1 and never touches OR, bare WHERE TRUE, FALSE, or 1=0");

            // semicolons: finalOptional NEVER drops inter-statement ';'
            var multiSemi = Fmt("SELECT 1;\nSELECT 2;\nSELECT 3;", options: new { semicolons = "finalOptional" });
            check(!multiSemi.Aborted && multiSemi.Report.Verified && multiSemi.Report.Idempotent
                && multiSemi.FormattedSql == "SELECT 1;\n\nSELECT 2;\n\nSELECT 3",
                $"semicolons=finalOptional keeps inter-statement semicolons and drops only final semicolon (got:\n{multiSemi.FormattedSql})");
        }

        // 12. Shared Doc-IR Parity: River, Tabs Discipline, Alignment + Outlier Cap, Unary-Minus Guard, Fill IN-list, Window, Short Statement Inline, Qualify/AutoGenAliases
        {
            // River including BigQuery QUALIFY & LIMIT + Tabs discipline (`\t` indent, spaces align!)
            const string riverSql = "WITH c AS (SELECT a, b FROM t LEFT JOIN u ON u.id = t.id WHERE t.x = 1 AND t.y = 2 GROUP BY a, b QUALIFY ROW_NUMBER() OVER () = 1 LIMIT 5) SELECT a FROM c;";
            var riverRes = Fmt(riverSql, options: new { clauseAlign = "river", indentStyle = "tabs", tabWidth = 4, commaPos = "leading", cteColLayout = "alwaysBreak" });
            check(!riverRes.Aborted && riverRes.Report.Verified && riverRes.Report.Idempotent
                && riverRes.FormattedSql.Contains("\t   SELECT a", StringComparison.Ordinal)
                && riverRes.FormattedSql.Contains("\tLEFT JOIN u", StringComparison.Ordinal)
                && riverRes.FormattedSql.Contains("\t  QUALIFY ", StringComparison.Ordinal)
                && riverRes.FormattedSql.Contains("\t    LIMIT 5", StringComparison.Ordinal),
                $"River + tabs uses '\\t' for structural CTE indent and spaces for river gutter including QUALIFY and LIMIT (got:\n{riverRes.FormattedSql})");

            // Unary-minus guard under opSpacingArithmetic: compact -> `a - -1` MUST stay `a- -1`, NEVER `a--1`!
            var unaryGuard = Fmt("SELECT a - -1 FROM t;", options: new { opSpacingArithmetic = "compact", colLayout = "inline", nlAfterSelect = false });
            check(!unaryGuard.Aborted && unaryGuard.Report.Verified && unaryGuard.Report.Idempotent
                && unaryGuard.FormattedSql.Contains("a- -1", StringComparison.Ordinal)
                && !unaryGuard.FormattedSql.Contains("a--1", StringComparison.Ordinal),
                $"Unary-minus guard prevents `a - -1` from collapsing into `a--1` comment under compact spacing (got: {unaryGuard.FormattedSql})");

            // Width-driven IN-list `fill`
            var fillIn = Fmt("SELECT a FROM t WHERE id IN (1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12);",
                options: new { maxLineWidth = 40, inListLayout = "fill", colLayout = "inline", nlAfterSelect = false });
            check(!fillIn.Aborted && fillIn.Report.Verified && fillIn.Report.Idempotent
                && fillIn.FormattedSql.Contains("IN (1, 2, 3", StringComparison.Ordinal)
                && fillIn.FormattedSql.Contains('\n'),
                $"inListLayout=fill packs multiple items per line up to maxLineWidth (got:\n{fillIn.FormattedSql})");

            // shortStatementInline including `SELECT * EXCEPT (...) FROM ...;`
            var shortExcept = Fmt("SELECT\n    * EXCEPT (secret, internal_ts)\nFROM `p.d.t`;",
                options: new { shortStatementInline = "inlineIfFits", shortStatementMaxChars = 60 });
            check(!shortExcept.Aborted && shortExcept.Report.Verified && shortExcept.Report.Idempotent
                && shortExcept.FormattedSql == "SELECT * EXCEPT (secret, internal_ts) FROM `p.d.t`;",
                $"shortStatementInline=inlineIfFits keeps short SELECT * EXCEPT (...) on one line (got: {shortExcept.FormattedSql})");

            // alignAs with maxAlignmentPadding & outlierOptsOut + alignEquals on OPTIONS & SET
            var alignAsRes = Fmt(
                "SELECT a AS alpha, bb AS beta, very_long_expression_exceeding_cap_easily AS outlier FROM t;",
                options: new { alignAs = true, maxAlignmentPadding = 10, alignOutlierPolicy = "outlierOptsOut", colLayout = "alwaysBreak" });
            check(!alignAsRes.Aborted && alignAsRes.Report.Verified && alignAsRes.Report.Idempotent
                && alignAsRes.FormattedSql.Contains("    a  AS alpha,\n    bb AS beta,\n    very_long_expression_exceeding_cap_easily AS outlier", StringComparison.Ordinal),
                $"alignAs honors maxAlignmentPadding and outlierOptsOut (got:\n{alignAsRes.FormattedSql})");

            var alignSetRes = Fmt(
                "SET a = 1;\nSET longer_var = 2;",
                options: new { alignEquals = true });
            check(!alignSetRes.Aborted && alignSetRes.Report.Verified && alignSetRes.Report.Idempotent
                && alignSetRes.FormattedSql == "SET a          = 1;\nSET longer_var = 2;",
                $"alignEquals aligns consecutive SET statements (got:\n{alignSetRes.FormattedSql})");

            // autoGenAliases & qualifyColumns require metadata: inactive when metadata is null, active with metadata
            var autoAliasNoMeta = Fmt(
                "SELECT OrderNotes.id FROM `p.d.OrderNotes` JOIN `p.d.Orders` ON OrderNotes.order_id = Orders.id;",
                options: new { autoGenAliases = "initials", tableAliasAs = "always", colLayout = "inline", nlAfterSelect = false });
            check(!autoAliasNoMeta.Aborted && autoAliasNoMeta.Report.Verified
                && autoAliasNoMeta.Report.InactiveRules.Any(r => r.Rule == "autoGenAliases" && r.Reason == "requiresMetadata")
                && !autoAliasNoMeta.FormattedSql.Contains("AS on1", StringComparison.Ordinal),
                $"autoGenAliases is inactive without metadata (got:\n{autoAliasNoMeta.FormattedSql})");

            var autoAlias = Fmt(
                "SELECT OrderNotes.id FROM `p.d.OrderNotes` JOIN `p.d.Orders` ON OrderNotes.order_id = Orders.id;",
                options: new { autoGenAliases = "initials", tableAliasAs = "always", colLayout = "inline", nlAfterSelect = false },
                metadata: testCatalog);
            check(!autoAlias.Aborted && autoAlias.Report.Verified && autoAlias.Report.Idempotent
                && autoAlias.FormattedSql.Contains("`p.d.OrderNotes` AS on1", StringComparison.Ordinal)
                && autoAlias.FormattedSql.Contains("on1.id", StringComparison.Ordinal)
                && autoAlias.FormattedSql.Contains("`p.d.Orders` AS o", StringComparison.Ordinal),
                $"autoGenAliases=initials (with metadata) guards reserved 'on' -> 'on1' and rewrites table-qualified refs without touching bare columns (got:\n{autoAlias.FormattedSql})");

            var firstLetterAlias = Fmt(
                "SELECT Orders.id, OrderNotes.note FROM `p.d.Orders` JOIN `p.d.OrderNotes` ON Orders.id = OrderNotes.order_id;",
                options: new { autoGenAliases = "firstLetter", tableAliasAs = "omit", colLayout = "inline", nlAfterSelect = false },
                metadata: testCatalog);
            check(!firstLetterAlias.Aborted && firstLetterAlias.Report.Verified && firstLetterAlias.Report.Idempotent
                && firstLetterAlias.FormattedSql.Contains("`p.d.Orders` o", StringComparison.Ordinal)
                && firstLetterAlias.FormattedSql.Contains("`p.d.OrderNotes` o1", StringComparison.Ordinal),
                $"autoGenAliases=firstLetter (with metadata) numbers collisions Orders->o, OrderNotes->o1 (got:\n{firstLetterAlias.FormattedSql})");

            var qualCte = Fmt(
                "WITH a AS (SELECT id, name FROM t1), b AS (SELECT order_id, total FROM t2) SELECT id, total FROM a JOIN b ON a.id = b.order_id;",
                options: new { qualifyColumns = "qualify", colLayout = "inline", nlAfterSelect = false },
                metadata: testCatalog);
            check(!qualCte.Aborted && qualCte.Report.Verified && qualCte.Report.Idempotent
                && qualCte.FormattedSql.Contains("SELECT a.id, b.total", StringComparison.Ordinal)
                && qualCte.Report.AmbiguousColumns.Count == 0,
                $"qualifyColumns (with metadata) resolves unambiguous CTE columns from AST (got:\n{qualCte.FormattedSql})");

            foreach (var match in new[] { "UNION ALL CORRESPONDING", "INNER UNION ALL BY NAME", "UNION ALL BY NAME ON (k)" })
            {
                var correlated = Fmt(
                    $"WITH c AS (SELECT 1 AS k, 2 AS id {match} SELECT 3 AS k) SELECT (SELECT id FROM c LIMIT 1) FROM t1;",
                    options: new { qualifyColumns = "qualify", qualifySingleTableExempt = false },
                    metadata: testCatalog);
                check(!correlated.Aborted && correlated.Report.Verified && correlated.Report.SkippedSpans.Count == 0
                    && !correlated.FormattedSql.Contains("c.id", StringComparison.OrdinalIgnoreCase),
                    $"A column excluded by {match} still binds to the outer scope");
            }

            var qualAmb = Fmt(
                "SELECT id, id FROM t1 AS a JOIN t2 AS b ON a.k = b.k;",
                options: new { qualifyColumns = "qualify", colLayout = "inline", nlAfterSelect = false },
                metadata: testCatalog);
            check(!qualAmb.Aborted && qualAmb.Report.Verified && qualAmb.Report.Idempotent
                && qualAmb.Report.AmbiguousColumns.Count == 1
                && qualAmb.Report.AmbiguousColumns[0] == "id",
                $"qualifyColumns (with metadata) leaves ambiguous multi-table columns untouched and deduplicates AmbiguousColumns (got: [{string.Join(",", qualAmb.Report.AmbiguousColumns)}])");
        }

        // 13. Parse-Failure Policies, Templates/Directives & Range Formatting
        {
            const string partialBad = "select a from t;\nSELECT WITH DIFFERENTIAL_PRIVACY OPTIONS (epsilon = 1, privacy_unit_column = id) item FROM t;\nselect b from u;";
            var skipRes = Fmt(partialBad, options: new { colLayout = "inline", nlAfterSelect = false },
                behavior: new { parseFailurePolicy = "skipStatement", insertFinalNewline = false, verifyFormattingOutput = true });
            check(!skipRes.Aborted && skipRes.Report.Verified && skipRes.Report.Idempotent
                && skipRes.FormattedSql.Contains("SELECT a\nFROM t;", StringComparison.Ordinal)
                && skipRes.FormattedSql.Contains("SELECT WITH DIFFERENTIAL_PRIVACY OPTIONS (epsilon = 1, privacy_unit_column = id) item FROM t;", StringComparison.Ordinal)
                && skipRes.FormattedSql.Contains("SELECT b\nFROM u;", StringComparison.Ordinal)
                && skipRes.Report.SkippedSpans.Any(s => s.Kind == "parseError"),
                $"parseFailurePolicy=skipStatement formats valid sibling statements and preserves an unsupported differential privacy query verbatim (got:\n{skipRes.FormattedSql})");

            var abortRes = Fmt(partialBad,
                behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
            check(abortRes.Aborted && abortRes.FormattedSql == partialBad,
                "parseFailurePolicy=abort reverts to original SQL on unsupported syntax");

            var casingRes = Fmt(partialBad,
                behavior: new { parseFailurePolicy = "casingOnly", insertFinalNewline = false, verifyFormattingOutput = true });
            check(!casingRes.Aborted && casingRes.Report.Verified
                && casingRes.FormattedSql.Contains("SELECT a FROM t;", StringComparison.Ordinal),
                $"parseFailurePolicy=casingOnly falls back cleanly to protected token casing pass (got:\n{casingRes.FormattedSql})");

            // Jinja/dbt + Dataform + -- fmt: off
            const string templateSql = "config {\n  type: \"table\"\n}\n-- fmt: off\nselect   raw_col   from   raw_tbl;\n-- fmt: on\nselect a from ${ref(\"orders\")};";
            var tmplRes = Fmt(templateSql, options: new { colLayout = "inline", nlAfterSelect = false });
            check(!tmplRes.Aborted && tmplRes.Report.Verified && tmplRes.Report.Idempotent
                && tmplRes.FormattedSql.Contains("config {\n  type: \"table\"\n}", StringComparison.Ordinal)
                && tmplRes.FormattedSql.Contains("select   raw_col   from   raw_tbl;", StringComparison.Ordinal)
                && tmplRes.FormattedSql.Contains("SELECT a\nFROM ${ref(\"orders\")};", StringComparison.Ordinal),
                $"Dataform config/interpolation and -- fmt: off survive verbatim alongside formatted GoogleSQL (got:\n{tmplRes.FormattedSql})");

            // Range formatting preserves base indent
            const string rangeDoc = "BEGIN\n  select a, b from t;\nEND;";
            var rangeRes = Fmt(rangeDoc,
                options: new { colLayout = "alwaysBreak", indentSize = 2 },
                range: new FormatSqlRange(2, 1, 2, 22));
            check(!rangeRes.Aborted && rangeRes.Report.Verified && rangeRes.Report.Idempotent
                && rangeRes.FormattedSql == "BEGIN\n  SELECT\n    a,\n    b\n  FROM t;\nEND;",
                $"Range formatting preserves 2-space base indent inside scripting block (got:\n{rangeRes.FormattedSql})");
        }

        // 14. All 6 Built-In Profiles verified + 2nd-pass idempotent on complex real-world BigQuery script
        {
            const string showcase = """
                # #Name="MonthlyMetrics"
                # summary query
                with base as (
                select o.order_id, cast(o.amount as decimal) as amt, date(o.created_at) as dt,
                case when o.amount > 100 then 'high' when o.amount > 50 then 'med' else 'low' end as tier,
                row_number() over (partition by o.region order by o.created_at desc rows between unbounded preceding and current row) as rn
                from `my-proj.sales.orders` o
                left outer join `my-proj.sales.regions` r on o.region = r.code and o.active = true
                where o.status in ('OPEN', 'PENDING', 'PAID', 'SHIPPED', 'CLOSED', 'ARCHIVED') and o.amount != 0
                qualify rn = 1
                )
                from base
                |> where tier != 'low'
                |> aggregate sum(amt) as total group by dt
                |> order by dt
                |> limit 20;
                """;

            var profiles = new (string Name, object Options, object? Classes)[]
            {
                ("varia-calm", new { }, null),
                ("strict-sql-server", new { tableAliasAs = "always", joinOuter = "explicit" }, null),
                ("river", new { clauseAlign = "river", commaPos = "leading", alignAs = true, alignOnEquals = true, alignCaseThen = true }, null),
                ("compact", new { maxLineWidth = 120, indentSize = 2, colLayout = "inlineIfFits", cteColLayout = "inlineIfFits", nlAfterSelect = false, blankBetweenStatements = 0, blankBetweenCtes = 0, andBreakPolicy = "inlineIfFits", orBreakPolicy = "inlineIfFits", updateSetLayout = "inlineIfFits", bqPipeLayout = "inlineIfFits" }, null),
                ("casing-only", new { }, new { layout = false, casing = true, normalize = false, rewrite = false }),
                ("bigquery-standard", new { indentSize = 2, bqTrailingComma = "add", bqTypeAliases = "canonical", bqHashComments = "toDash", bqPipeIndent = true, semicolons = "finalOptional", tableAliasAs = "always" }, null)
            };

            foreach (var (name, opts, cls) in profiles)
            {
                var r = Fmt(showcase, options: opts, enabledClasses: cls);
                check(!r.Aborted && r.Report.Verified && r.Report.Idempotent,
                    $"Built-in profile '{name}' verifies cleanly and is 2nd-pass idempotent on full BigQuery showcase (abort={r.AbortReason})");
            }
        }

        // 15. Extended Doc-IR, DML, Window, Alignment, Comment & Option Interactions
        {
            // alignOnEquals + alignCaseThen + alignTrailComments
            var alignExtra = Fmt(
                """
                SELECT
                  CASE WHEN x = 1 THEN 'a' WHEN longer_cond = 2 THEN 'b' ELSE 'c' END AS c1,
                  a AS c2, -- first
                  longer_col_name AS c3 -- second
                FROM t1 AS a
                JOIN t2 AS b ON a.id = b.id AND a.longer_key = b.longer_key;
                """,
                options: new
                {
                    alignOnEquals = true,
                    alignCaseThen = true,
                    alignTrailComments = true,
                    inlineShortCase = false,
                    onPredicateLayout = "alwaysBreak",
                    colLayout = "alwaysBreak"
                });
            check(!alignExtra.Aborted && alignExtra.Report.Verified && alignExtra.Report.Idempotent
                && alignExtra.FormattedSql.Contains("WHEN x = 1           THEN 'a'", StringComparison.Ordinal)
                && alignExtra.FormattedSql.Contains("ON a.id          = b.id\n    AND a.longer_key = b.longer_key;", StringComparison.Ordinal)
                && alignExtra.FormattedSql.Contains("    a AS c2,               -- first\n    longer_col_name AS c3  -- second", StringComparison.Ordinal),
                $"alignOnEquals, alignCaseThen, and alignTrailComments align cleanly (got:\n{alignExtra.FormattedSql})");

            // alignOutlierPolicy: unalignGroup
            var unalignGroup = Fmt(
                "SELECT a AS alpha, bb AS beta, very_long_expression_exceeding_cap_easily AS outlier FROM t;",
                options: new { alignAs = true, maxAlignmentPadding = 10, alignOutlierPolicy = "unalignGroup", colLayout = "alwaysBreak" });
            check(!unalignGroup.Aborted && unalignGroup.Report.Verified && unalignGroup.Report.Idempotent
                && unalignGroup.FormattedSql.Contains("    a AS alpha,\n    bb AS beta,\n", StringComparison.Ordinal),
                $"alignOutlierPolicy=unalignGroup skips alignment for the entire group when any row exceeds cap (got:\n{unalignGroup.FormattedSql})");

            // INSERT / UPDATE / MERGE
            var dmlSql = """
                insert into `p.d.target` (id, name, total) values (1, 'a', 10), (2, 'b', 20);
                update `p.d.target` set name = 'x', total = 99 where id = 1;
                merge `p.d.target` as t using `p.d.src` as s on t.id = s.id when matched then update set t.total = s.total when not matched then insert (id, name, total) values (s.id, s.name, s.total);
                """;
            var dmlRes = Fmt(dmlSql, options: new { alignEquals = true, updateSetLayout = "onePerLine" });
            check(!dmlRes.Aborted && dmlRes.Report.Verified && dmlRes.Report.Idempotent
                && dmlRes.FormattedSql.Contains("INSERT INTO `p.d.target`", StringComparison.Ordinal)
                && dmlRes.FormattedSql.Contains("SET\n    name  = 'x',\n    total = 99", StringComparison.Ordinal)
                && dmlRes.FormattedSql.Contains("MERGE `p.d.target` AS t", StringComparison.Ordinal)
                && dmlRes.FormattedSql.Contains("WHEN MATCHED THEN", StringComparison.Ordinal)
                && dmlRes.FormattedSql.Contains("WHEN NOT MATCHED THEN", StringComparison.Ordinal),
                $"INSERT, UPDATE (with alignEquals), and MERGE format cleanly and idempotently (got:\n{dmlRes.FormattedSql})");

            // Named WINDOW clause + ROWS BETWEEN + windowLayout=alwaysBreak
            var winSql = "SELECT SUM(a) OVER w, ROW_NUMBER() OVER (PARTITION BY dept ORDER BY salary DESC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS rn FROM emp WINDOW w AS (PARTITION BY dept ORDER BY id);";
            var winRes = Fmt(winSql, options: new { windowLayout = "alwaysBreak", colLayout = "alwaysBreak" });
            check(!winRes.Aborted && winRes.Report.Verified && winRes.Report.Idempotent
                && winRes.FormattedSql.Contains("OVER (\n", StringComparison.Ordinal)
                && winRes.FormattedSql.Contains("ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW", StringComparison.Ordinal)
                && winRes.FormattedSql.Contains("\nWINDOW w AS (", StringComparison.Ordinal),
                $"Named WINDOW clause and ROWS BETWEEN format cleanly under windowLayout=alwaysBreak (got:\n{winRes.FormattedSql})");

            // fnParenSpace=before (including CAST and pipe SUM) + parenSpace=inside (grouping parens)
            var parenRes = Fmt("FROM t |> AGGREGATE SUM(CAST((x + 1) AS INT64)) AS total GROUP BY y;",
                options: new { fnParenSpace = "before", parenSpace = "inside", bqPipeLayout = "alwaysBreak" });
            check(!parenRes.Aborted && parenRes.Report.Verified && parenRes.Report.Idempotent
                && parenRes.FormattedSql.Contains("SUM (CAST (( x + 1 ) AS INT64))", StringComparison.Ordinal),
                $"fnParenSpace=before applies to CAST and pipe SUM, and parenSpace=inside pads grouping parens (got:\n{parenRes.FormattedSql})");

            // qualifyColumns + qualifyExpandStarPrefix + qualifySingleTableExempt=false (with metadata)
            var qualStar = Fmt("SELECT *, id FROM `p.d.orders` AS o;",
                options: new { qualifyColumns = "qualify", qualifySingleTableExempt = false, qualifyExpandStarPrefix = true, colLayout = "inline", nlAfterSelect = false },
                metadata: testCatalog);
            check(!qualStar.Aborted && qualStar.Report.Verified && qualStar.Report.Idempotent
                && qualStar.FormattedSql.Contains("SELECT o.*, o.id", StringComparison.Ordinal),
                $"qualifyColumns with qualifySingleTableExempt=false and qualifyExpandStarPrefix=true qualifies star and bare columns (got:\n{qualStar.FormattedSql})");

            // bqTrailingComma=add with commaPos=leading: skips adding a dangling trailing comma and reports conflict
            var leadTrail = Fmt("SELECT a, b, c FROM t;",
                options: new { commaPos = "leading", bqTrailingComma = "add", colLayout = "alwaysBreak" });
            check(!leadTrail.Aborted && leadTrail.Report.Verified && leadTrail.Report.Idempotent
                && leadTrail.FormattedSql.Contains("    a\n    , b\n    , c\nFROM t;", StringComparison.Ordinal)
                && leadTrail.Report.Conflicts.Any(c => c.Rule == "bqTrailingComma"),
                $"bqTrailingComma=add reports conflict and avoids dangling trailing comma alongside commaPos=leading (got:\n{leadTrail.FormattedSql})");

            // bqHashComments + normCommentSpace combined single edit + commentStyle=line/block
            var commentCombo = Fmt("#no space here\n/*inline block*/\nSELECT 1;",
                options: new { bqHashComments = "toDash", normCommentSpace = true, commentStyle = "line" });
            check(!commentCombo.Aborted && commentCombo.Report.Verified && commentCombo.Report.Idempotent
                && commentCombo.FormattedSql.Contains("-- no space here\n-- inline block\n", StringComparison.Ordinal),
                $"bqHashComments + normCommentSpace + commentStyle=line normalize comments cleanly (got:\n{commentCombo.FormattedSql})");

            // cteAsPlacement=newLine + betweenInline=breakAndIndent
            var cteBetween = Fmt("WITH c AS (SELECT a FROM t WHERE x BETWEEN 1 AND 10) SELECT a FROM c;",
                options: new { cteAsPlacement = "newLine", betweenInline = "breakAndIndent", colLayout = "inline", nlAfterSelect = false });
            check(!cteBetween.Aborted && cteBetween.Report.Verified && cteBetween.Report.Idempotent
                && cteBetween.FormattedSql.Contains("WITH c\nAS (", StringComparison.Ordinal)
                && cteBetween.FormattedSql.Contains("BETWEEN 1\n        AND 10", StringComparison.Ordinal),
                $"cteAsPlacement=newLine and betweenInline=breakAndIndent apply cleanly (got:\n{cteBetween.FormattedSql})");
        }

        // 16. Adversarial Review Round 1 Regressions (C1-C8, H1-H8, M1-M6, L1-L5)
        {
            // C1: Layout-OFF commentStyle=line MUST NOT convert mid-line block comments into line comments
            var c1Mid = Fmt("SELECT a/*c*/+1 FROM t;",
                options: new { commentStyle = "line" },
                enabledClasses: new { layout = false, casing = true, normalize = true, rewrite = false });
            var c1Eol = Fmt("SELECT a /* eol */\nFROM t;",
                options: new { commentStyle = "line" },
                enabledClasses: new { layout = false, casing = true, normalize = true, rewrite = false });
            check(!c1Mid.Aborted && c1Mid.Report.Verified && c1Mid.Report.Idempotent
                && c1Mid.FormattedSql.Contains("/* c */+1", StringComparison.Ordinal)
                && !c1Mid.FormattedSql.Contains("-- c+1", StringComparison.Ordinal)
                && !c1Eol.Aborted && c1Eol.Report.Verified && c1Eol.FormattedSql.Contains("-- eol\n", StringComparison.Ordinal),
                $"C1: Layout-OFF commentStyle=line keeps mid-line block comments intact and converts EOL block comments (mid={c1Mid.FormattedSql} | eol={c1Eol.FormattedSql})");

            // C2: qualifyColumns + qualifyExpandStarPrefix MUST NEVER turn COUNT(*) into COUNT(o.*)
            var c2 = Fmt("SELECT *, COUNT(*) FROM `p.d.orders` AS o;",
                options: new { qualifyColumns = "qualify", qualifySingleTableExempt = false, qualifyExpandStarPrefix = true, colLayout = "inline", nlAfterSelect = false },
                metadata: testCatalog);
            check(!c2.Aborted && c2.Report.Verified && c2.Report.Idempotent
                && c2.FormattedSql.Contains("SELECT o.*, COUNT(*)", StringComparison.Ordinal)
                && !c2.FormattedSql.Contains("COUNT(o.*)", StringComparison.Ordinal),
                $"C2: COUNT(*) is never rewritten to COUNT(o.*) while SELECT * expands to o.* (got: {c2.FormattedSql})");

            // C3: River mode preserves LEFT JOIN, DISTINCT, and clause/removed-anchor comments
            var c3Sql = """
                SELECT DISTINCT /* keep */ a
                -- before from
                FROM t1
                -- before join
                LEFT /* join note */ JOIN t2 ON t1.id = t2.id
                -- before where
                WHERE /* anchor note */ TRUE AND a = 1
                -- before group
                GROUP BY a
                -- before order
                ORDER BY a
                -- before limit
                LIMIT 5;
                """;
            var c3 = Fmt(c3Sql, options: new { clauseAlign = "river", whereAnchor = "removeExisting" });
            check(!c3.Aborted && c3.Report.Verified && c3.Report.Idempotent
                && c3.FormattedSql.Contains("DISTINCT", StringComparison.Ordinal)
                && c3.FormattedSql.Contains("LEFT JOIN", StringComparison.Ordinal)
                && c3.FormattedSql.Contains("-- before from", StringComparison.Ordinal)
                && c3.FormattedSql.Contains("-- before join", StringComparison.Ordinal)
                && c3.FormattedSql.Contains("/* join note */", StringComparison.Ordinal)
                && c3.FormattedSql.Contains("/* anchor note */", StringComparison.Ordinal)
                && c3.FormattedSql.Contains("-- before limit", StringComparison.Ordinal),
                $"C3: River mode preserves LEFT JOIN, DISTINCT, and all clause/removed-anchor comments (got:\n{c3.FormattedSql})");

            // C4: Deep left-leaning chains (5,000+ `+ 1` terms & 5,000+ `AND` terms) format without StackOverflowException
            var deepAddSql = "SELECT 1" + string.Concat(Enumerable.Repeat(" + 1", 5000)) + " FROM t;";
            var deepAdd = Fmt(deepAddSql, options: new { colLayout = "inline", nlAfterSelect = false });
            check(!deepAdd.Aborted && deepAdd.Report.Verified,
                $"C4: 5,000-term binary addition chain formats cleanly without stack overflow (abort={deepAdd.AbortReason})");

            var deepAndSql = "SELECT a FROM t WHERE x = 1" + string.Concat(Enumerable.Repeat(" AND x = 1", 2500)) + ";";
            var deepAnd = Fmt(deepAndSql, options: new { andBreakPolicy = "inline", colLayout = "inline", nlAfterSelect = false });
            check(!deepAnd.Aborted && deepAnd.Report.Verified,
                $"C4: 2,500-term AND chain formats cleanly without stack overflow (abort={deepAnd.AbortReason})");

            // C5: bqBackticks=perSegment keeps wildcard tables whole-path quoted
            var c5 = Fmt("SELECT a FROM `my-proj.ds.events_*`;",
                options: new { bqBackticks = "perSegment", colLayout = "inline", nlAfterSelect = false });
            check(!c5.Aborted && c5.Report.Verified && c5.Report.Idempotent
                && c5.FormattedSql.Contains("FROM `my-proj.ds.events_*`;", StringComparison.Ordinal),
                $"C5: bqBackticks=perSegment keeps wildcard table whole-path quoted (got: {c5.FormattedSql})");

            // C6: bqBackticks=strip preserves backticks on niladic functions
            var c6 = Fmt("SELECT `CURRENT_DATE`, `CURRENT_DATETIME`, `CURRENT_TIME`, `CURRENT_TIMESTAMP` FROM t;",
                options: new { bqBackticks = "strip", colLayout = "inline", nlAfterSelect = false });
            check(!c6.Aborted && c6.Report.Verified && c6.Report.Idempotent
                && c6.FormattedSql.Contains("`CURRENT_DATE`, `CURRENT_DATETIME`, `CURRENT_TIME`, `CURRENT_TIMESTAMP`", StringComparison.Ordinal),
                $"C6: bqBackticks=strip preserves backticks on niladic functions (got: {c6.FormattedSql})");

            // C7: qualifyColumns (with metadata) quotes reserved/hyphenated qualifiers & exempts scalar UNNEST + WITH OFFSET aliases
            var c7Quoted = Fmt("SELECT id FROM `p.d.my-table`;",
                options: new { qualifyColumns = "qualify", qualifySingleTableExempt = false, colLayout = "inline", nlAfterSelect = false },
                metadata: testCatalog);
            var c7Reserved = Fmt("SELECT id FROM t AS `order`;",
                options: new { qualifyColumns = "qualify", qualifySingleTableExempt = false, colLayout = "inline", nlAfterSelect = false },
                metadata: testCatalog);
            var c7Unnest = Fmt("SELECT elem FROM UNNEST([1, 2, 3]) AS elem;",
                options: new { qualifyColumns = "qualify", qualifySingleTableExempt = false, colLayout = "inline", nlAfterSelect = false },
                metadata: testCatalog);
            var c7Offset = Fmt("SELECT id, pos FROM `p.d.orders` AS o WITH OFFSET AS pos;",
                options: new { qualifyColumns = "qualify", qualifySingleTableExempt = false, colLayout = "inline", nlAfterSelect = false },
                metadata: testCatalog);
            check(!c7Quoted.Aborted && c7Quoted.Report.Verified && c7Quoted.FormattedSql.Contains("`my-table`.id", StringComparison.Ordinal)
                && !c7Reserved.Aborted && c7Reserved.Report.Verified && c7Reserved.FormattedSql.Contains("`order`.id", StringComparison.Ordinal)
                && !c7Unnest.Aborted && c7Unnest.Report.Verified && c7Unnest.FormattedSql.Contains("SELECT elem\n", StringComparison.Ordinal) && !c7Unnest.FormattedSql.Contains("elem.elem", StringComparison.Ordinal)
                && !c7Offset.Aborted && c7Offset.Report.Verified && !c7Offset.FormattedSql.Contains("o.pos", StringComparison.Ordinal),
                $"C7: qualifyColumns quotes reserved/hyphenated qualifiers and exempts scalar UNNEST & WITH OFFSET aliases (q={c7Quoted.FormattedSql} | r={c7Reserved.FormattedSql} | u={c7Unnest.FormattedSql} | o={c7Offset.FormattedSql})");

            // C8: alignOnEquals uses AST binary '=' (never splits inside 'k = v') and preserves comments on AND
            var c8Str = Fmt("SELECT a FROM t1 a JOIN t2 b ON a.k = 'x = y' AND a.long_key = b.long_key;",
                options: new { alignOnEquals = true, onPredicateLayout = "alwaysBreak", colLayout = "inline", nlAfterSelect = false });
            var c8Cmt = Fmt("SELECT a FROM t1 a JOIN t2 b ON a.id = b.id /* c */ AND a.long_key = b.long_key;",
                options: new { alignOnEquals = true, onPredicateLayout = "alwaysBreak", colLayout = "inline", nlAfterSelect = false });
            check(!c8Str.Aborted && c8Str.Report.Verified && c8Str.Report.Idempotent
                && c8Str.FormattedSql.Contains("ON a.k         = 'x = y'", StringComparison.Ordinal)
                && !c8Cmt.Aborted && c8Cmt.Report.Verified && c8Cmt.FormattedSql.Contains("/* c */", StringComparison.Ordinal),
                $"C8: alignOnEquals splits strictly on AST '=' and preserves AND comments (str={c8Str.FormattedSql} | cmt={c8Cmt.FormattedSql})");

            // H1: preserve/respectFirstBreak sees newlines attached to trailing commas and AND/OR tokens
            var h1 = Fmt("SELECT a,\nb FROM t WHERE x = 1 AND\ny = 2;",
                options: new { colLayout = "preserve", andBreakPolicy = "preserve", nlAfterSelect = false });
            check(!h1.Aborted && h1.Report.Verified && h1.Report.Idempotent
                && h1.FormattedSql.Contains("SELECT a,\n    b", StringComparison.Ordinal)
                && h1.FormattedSql.Contains("WHERE x = 1\n", StringComparison.Ordinal),
                $"H1: preserve sees newlines after comma and AND tokens (got:\n{h1.FormattedSql})");

            // H2: indentBool=true indents unanchored WHERE/HAVING/QUALIFY continuations
            var h2 = Fmt("SELECT a FROM t WHERE x = 1 AND y = 2;",
                options: new { indentBool = true, andBreakPolicy = "alwaysBreak", colLayout = "inline", nlAfterSelect = false });
            check(!h2.Aborted && h2.Report.Verified && h2.Report.Idempotent
                && h2.FormattedSql.Contains("WHERE x = 1\n    AND y = 2;", StringComparison.Ordinal),
                $"H2: indentBool=true indents unanchored WHERE AND lines (got:\n{h2.FormattedSql})");

            // H3: shortStatementInline overflowing limit preserves selectLeadComments and breaks to multi-line
            var h3 = Fmt("-- leading note\nSELECT col_alpha, col_beta FROM `my-proj.my_dataset.my_table` WHERE id = 1;",
                options: new { shortStatementInline = "inlineIfFits", shortStatementMaxChars = 50, bqBackticks = "perSegment" });
            check(!h3.Aborted && h3.Report.Verified && h3.Report.Idempotent
                && h3.FormattedSql.StartsWith("-- leading note\n", StringComparison.Ordinal)
                && h3.FormattedSql.Contains("\nFROM ", StringComparison.Ordinal),
                $"H3: shortStatementInline overflowing limit keeps leading comments and emits multi-line (got:\n{h3.FormattedSql})");

            // H4: Three 2nd-pass idempotence fixes on whereAnchor
            var h4Inline = Fmt("SELECT a FROM t WHERE x = 1;",
                options: new { whereAnchor = "TRUE", andBreakPolicy = "inlineIfFits", colLayout = "inline", nlAfterSelect = false });
            var h4Paren = Fmt("SELECT a FROM t WHERE a = 1 OR b = 2;",
                options: new { whereAnchor = "TRUE", whereAnchorOrPolicy = "parenthesize", parenSpace = "inside", colLayout = "inline", nlAfterSelect = false });
            var h4Stacked = Fmt("SELECT a FROM t WHERE TRUE AND TRUE AND a = 1;",
                options: new { whereAnchor = "removeExisting", colLayout = "inline", nlAfterSelect = false });
            check(!h4Inline.Aborted && h4Inline.Report.Verified && h4Inline.Report.Idempotent
                && !h4Paren.Aborted && h4Paren.Report.Verified && h4Paren.Report.Idempotent
                && h4Paren.FormattedSql.Contains("AND ( a = 1 OR b = 2 )", StringComparison.Ordinal)
                && !h4Stacked.Aborted && h4Stacked.Report.Verified && h4Stacked.Report.Idempotent
                && !h4Stacked.FormattedSql.Contains("TRUE", StringComparison.Ordinal),
                $"H4: whereAnchor idempotence holds for inlineIfFits, parenSpace=inside OR, and stacked removeExisting (i={h4Inline.FormattedSql} | p={h4Paren.FormattedSql} | s={h4Stacked.FormattedSql})");

            // H5: DDL constraint newLine + alignDdl, UPDATE/OPTIONS/SET/DECLARE '=' comments without duplicate edits
            var h5Ddl = Fmt("CREATE TABLE `p.d.t` (id INTEGER NOT NULL, label STRING NOT NULL);",
                options: new { alignDdl = true, ddlConstraintLayout = "newLine", bqTypeAliases = "canonical" });
            var h5EqCmt = Fmt("UPDATE t SET a /* c1 */ = 1, b = CAST(x AS INTEGER) WHERE id = 1;\nSET v1 /* c2 */ = 1;\nSET v2 = 2;",
                options: new { alignEquals = true, bqTypeAliases = "canonical" });
            check(!h5Ddl.Aborted && h5Ddl.Report.Verified && h5Ddl.Report.Idempotent
                && h5Ddl.FormattedSql.Contains("id INT64\n        NOT NULL", StringComparison.Ordinal)
                && !h5EqCmt.Aborted && h5EqCmt.Report.Verified && h5EqCmt.Report.Idempotent
                && h5EqCmt.FormattedSql.Contains("/* c1 */", StringComparison.Ordinal)
                && h5EqCmt.FormattedSql.Contains("/* c2 */", StringComparison.Ordinal),
                $"H5: ddlConstraintLayout=newLine honored with alignDdl=true, and '=' comments never duplicate edits (ddl=\n{h5Ddl.FormattedSql}\neq=\n{h5EqCmt.FormattedSql})");

            // H6: Layout-OFF range indent preserved + Layout-OFF parseFailurePolicy abort/skipStatement
            var h6Range = Fmt("BEGIN\n  select a from t;\nEND;",
                enabledClasses: new { layout = false, casing = true, normalize = false, rewrite = false },
                range: new FormatSqlRange(2, 2, 2, 19));
            var h6Abort = Fmt("select a from t;\nSELECT WITH DIFFERENTIAL_PRIVACY OPTIONS (epsilon = 1, privacy_unit_column = id) item FROM t;",
                enabledClasses: new { layout = false, casing = true, normalize = false, rewrite = false },
                behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
            var h6Skip = Fmt("select a from t;\nSELECT WITH DIFFERENTIAL_PRIVACY OPTIONS (epsilon = 1, privacy_unit_column = id) item FROM t;",
                enabledClasses: new { layout = false, casing = true, normalize = false, rewrite = false },
                behavior: new { parseFailurePolicy = "skipStatement", insertFinalNewline = false, verifyFormattingOutput = true });
            check(!h6Range.Aborted && h6Range.FormattedSql == "BEGIN\n  SELECT a FROM t;\nEND;"
                && h6Abort.Aborted
                && !h6Skip.Aborted && h6Skip.Report.SkippedSpans.Any(s => s.Kind == "parseError"),
                $"H6: Layout-OFF range preserves indentation and honors abort/skipStatement (range={h6Range.FormattedSql})");

            // H7: Interior table-name comment, AS comment under alignAs, mid-line trailing block comment, inline comma comments
            var h7 = Fmt("SELECT a /* c1 */ AS x, b /* c2 */, c FROM proj /* c3 */ .ds.tbl GROUP BY ROLLUP(a /* c4 */, b);",
                options: new { alignAs = true, commentStyle = "line" });
            check(!h7.Aborted && h7.Report.Verified && h7.Report.Idempotent
                && h7.FormattedSql.Contains("/* c1 */", StringComparison.Ordinal)
                && (h7.FormattedSql.Contains("-- c2", StringComparison.Ordinal) || h7.FormattedSql.Contains("/* c2 */", StringComparison.Ordinal))
                && h7.FormattedSql.Contains("/* c3 */", StringComparison.Ordinal)
                && h7.FormattedSql.Contains("/* c4 */", StringComparison.Ordinal),
                $"H7: Comments on AS, mid-line commas, table-path interior, and ROLLUP commas all survive verbatim (got:\n{h7.FormattedSql})");

            // H8: Nested generic `> >` preserves horizontal space so verifier does not see `>>`
            var h8 = Fmt("SELECT CAST(x AS ARRAY<ARRAY<INT64> >) FROM t;",
                options: new { colLayout = "inline", nlAfterSelect = false });
            check(!h8.Aborted && h8.Report.Verified && h8.Report.Idempotent
                && h8.FormattedSql.Contains("ARRAY<ARRAY<INT64> >", StringComparison.Ordinal),
                $"H8: Nested generic `> >` preserves horizontal space (got: {h8.FormattedSql})");

            // M1: SELECT AS MyProtoType preserves user value-type name in both Layout-ON and Layout-OFF
            var m1On = Fmt("select as MyProtoType a from t;", options: new { typeCase = "upper", colLayout = "inline", nlAfterSelect = false });
            var m1Off = Fmt("select as MyProtoType a from t;", options: new { typeCase = "upper" },
                enabledClasses: new { layout = false, casing = true, normalize = true, rewrite = false });
            check(!m1On.Aborted && m1On.Report.Verified && m1On.FormattedSql.Contains("SELECT AS MyProtoType", StringComparison.Ordinal)
                && !m1Off.Aborted && m1Off.Report.Verified && m1Off.FormattedSql.Contains("SELECT AS MyProtoType", StringComparison.Ordinal),
                $"M1: SELECT AS MyProtoType preserves user type name in Layout-ON and Layout-OFF (on={m1On.FormattedSql} | off={m1Off.FormattedSql})");

            // M2: Single-item SELECT with nlAfterSelect=false or bare `*` does NOT get dangling trailing comma under bqTrailingComma=add
            var m2Single = Fmt("SELECT a FROM t;", options: new { colLayout = "alwaysBreak", nlAfterSelect = false, bqTrailingComma = "add" });
            var m2Star = Fmt("SELECT * FROM t;", options: new { colLayout = "alwaysBreak", nlAfterSelect = true, bqTrailingComma = "add" });
            check(!m2Single.Aborted && m2Single.Report.Verified && !m2Single.FormattedSql.Contains("SELECT a,", StringComparison.Ordinal)
                && !m2Star.Aborted && m2Star.Report.Verified && !m2Star.FormattedSql.Contains("*,", StringComparison.Ordinal),
                $"M2: bqTrailingComma=add avoids single-line 1-item and bare `*` trailing commas (single={m2Single.FormattedSql} | star={m2Star.FormattedSql})");

            // M3: Directive-like block comments (`/* #Name="..." */`, `/* fmt: off */`) are NOT converted to line comments
            var m3 = Fmt("/* #Name=\"Sales\" */\n/* fmt: off */\nSELECT 1;", options: new { commentStyle = "line" });
            check(!m3.Aborted && m3.Report.Verified && m3.Report.Idempotent
                && m3.FormattedSql.Contains("/* #Name=\"Sales\" */", StringComparison.Ordinal),
                $"M3: Directive-like block comments are not converted under commentStyle=line (got:\n{m3.FormattedSql})");

            // M4 & L5: Layout-OFF DatePart, non-var Member/SelectAlias, CREATE VIEW inner table, CALL proc, per-statement CTE scoping
            var m4 = Fmt("DECLARE total INT64 DEFAULT 0;\nSELECT EXTRACT(day FROM d) AS total, o.total FROM t o ORDER BY total;\nCREATE VIEW ds.v AS SELECT a FROM ds.tbl;\nCALL ds.my_proc();",
                options: new { varCase = "upper", bqBackticks = "always" },
                enabledClasses: new { layout = false, casing = true, normalize = true, rewrite = false });
            var l5 = Fmt("WITH c AS (SELECT 1) SELECT * FROM c;\nSELECT * FROM c;",
                options: new { bqBackticks = "always" },
                enabledClasses: new { layout = false, casing = false, normalize = true, rewrite = false });
            check(!m4.Aborted && m4.Report.Verified
                && m4.FormattedSql.Contains("EXTRACT(DAY FROM d) AS total", StringComparison.Ordinal)
                && m4.FormattedSql.Contains("o.total", StringComparison.Ordinal)
                && m4.FormattedSql.Contains("ORDER BY total;", StringComparison.Ordinal)
                && m4.FormattedSql.Contains("FROM `ds.tbl`;", StringComparison.Ordinal)
                && m4.FormattedSql.Contains("CALL `ds.my_proc`();", StringComparison.Ordinal)
                && !l5.Aborted && l5.Report.Verified
                && l5.FormattedSql.Contains("FROM c;\nSELECT * FROM `c`;", StringComparison.Ordinal),
                $"M4/L5: Layout-OFF handles DatePart, member/alias var guard, CREATE VIEW inner tables, CALL, and per-statement CTE scope (m4=\n{m4.FormattedSql}\nl5=\n{l5.FormattedSql})");

            // M5: alignAs applies when inlineIfFits overflows maxLineWidth
            var m5 = Fmt("SELECT very_long_col_one AS alias_one, short AS alias_two, another_long_col_three AS alias_three FROM t;",
                options: new { colLayout = "inlineIfFits", maxLineWidth = 50, alignAs = true });
            check(!m5.Aborted && m5.Report.Verified && m5.Report.Idempotent
                && m5.FormattedSql.Contains("short                  AS alias_two", StringComparison.Ordinal),
                $"M5: alignAs applies when inlineIfFits overflows maxLineWidth (got:\n{m5.FormattedSql})");

            // M6: Single-item broken STRUCT / OPTIONS preserve break under preserve
            var m6 = Fmt("CREATE TABLE `p.d.t` (x STRUCT<\n  a INT64\n>)\nOPTIONS (\n  description = 'hi'\n);",
                options: new { bqStructLayout = "preserve", bqDdlOptionsLayout = "preserve" });
            check(!m6.Aborted && m6.Report.Verified && m6.Report.Idempotent
                && m6.FormattedSql.Contains("STRUCT<\n", StringComparison.Ordinal)
                && m6.FormattedSql.Contains("OPTIONS (\n", StringComparison.Ordinal),
                $"M6: Single-item broken STRUCT and OPTIONS preserve line breaks under preserve (got:\n{m6.FormattedSql})");

            // L1, L2, L3: Raw DDL non-reserved keywords, selectFirstColAlign after DISTINCT, fmt: off=kwCase with asCase=followKw
            var l1 = Fmt("alter table ds.tbl add column key string;", options: new { kwCase = "upper" });
            var l2 = Fmt("SELECT DISTINCT a, b FROM t;", options: new { nlAfterSelect = false, colLayout = "alwaysBreak", selectFirstColAlign = "afterKeyword" });
            var l3 = Fmt("-- fmt: off=kwCase\nselect a as b from t;", options: new { kwCase = "upper", asCase = "followKw", colLayout = "inline", nlAfterSelect = false });
            check(!l1.Aborted && l1.Report.Verified && l1.FormattedSql.Contains("ALTER TABLE ds.tbl ADD COLUMN key", StringComparison.Ordinal)
                && !l2.Aborted && l2.Report.Verified && l2.FormattedSql.Contains("SELECT DISTINCT a,\n                b\n", StringComparison.Ordinal)
                && !l3.Aborted && l3.Report.Verified && l3.FormattedSql.Contains("select a as b", StringComparison.Ordinal),
                $"L1/L2/L3: Raw DDL keywords, selectFirstColAlign after DISTINCT, and fmt: off=kwCase with asCase=followKw all pass (l1={l1.FormattedSql} | l2={l2.FormattedSql} | l3={l3.FormattedSql})");
        }

        // 17. Adversarial Review Round 2 Regressions (C1-C4, H1-H8, M1-M4, L1-L4)
        {
            // R2-C1: alignTrailComments + commentStyle=block never drops comments; alignTrailComments + commentStyle=line is idempotent
            var r2c1Block = Fmt("SELECT\n  a, -- first\n  longer_col -- second\nFROM t;",
                options: new { alignTrailComments = true, commentStyle = "block", colLayout = "alwaysBreak" });
            var r2c1Line = Fmt("SELECT a, /* first */\nlonger_col, /* second */\nc FROM t;",
                options: new { alignTrailComments = true, commentStyle = "line", colLayout = "alwaysBreak" });
            check(!r2c1Block.Aborted && r2c1Block.Report.Verified && r2c1Block.Report.Idempotent
                && r2c1Block.FormattedSql.Contains("/* first */", StringComparison.Ordinal)
                && r2c1Block.FormattedSql.Contains("/* second */", StringComparison.Ordinal)
                && !r2c1Line.Aborted && r2c1Line.Report.Verified && r2c1Line.Report.Idempotent
                && r2c1Line.FormattedSql.Contains("a,           -- first", StringComparison.Ordinal)
                && r2c1Line.FormattedSql.Contains("longer_col,  -- second", StringComparison.Ordinal),
                $"R2-C1: alignTrailComments handles commentStyle=block without dropping and commentStyle=line idempotently (blk=\n{r2c1Block.FormattedSql}\nln=\n{r2c1Line.FormattedSql})");

            // R2-C2: Breaking STRUCT<a INT64, b ARRAY<INT64>> splits >> cleanly without verifier abort; raw << / >> / ARRAY<ARRAY<INT64>> stay adjacent
            var r2c2Struct = Fmt("CREATE TABLE t (x STRUCT<a INT64, b ARRAY<INT64>>);",
                options: new { bqStructLayout = "alwaysBreak" });
            var r2c2Raw = Fmt("ASSERT (1 << 2) = 4;\nASSERT (8 >> 1) = 4;\nALTER TABLE ds.tbl ADD COLUMN x ARRAY<ARRAY<INT64>>;",
                options: new { kwCase = "upper" });
            check(!r2c2Struct.Aborted && r2c2Struct.Report.Verified && r2c2Struct.Report.Idempotent
                && r2c2Struct.FormattedSql.Contains("ARRAY<INT64>\n", StringComparison.Ordinal)
                && !r2c2Raw.Aborted && r2c2Raw.Report.Verified && r2c2Raw.Report.Idempotent
                && r2c2Raw.FormattedSql.Contains("1 << 2", StringComparison.Ordinal)
                && r2c2Raw.FormattedSql.Contains("8 >> 1", StringComparison.Ordinal)
                && r2c2Raw.FormattedSql.Contains("ARRAY<ARRAY<INT64>>", StringComparison.Ordinal),
                $"R2-C2: Nested >> splits cleanly in STRUCT and stays adjacent in ASSERT/ALTER raw spans (st=\n{r2c2Struct.FormattedSql}\nraw=\n{r2c2Raw.FormattedSql})");

            // R2-C3: shortStatementInline overflow rolls back cleanly and preserves River alignment
            var r2c3 = Fmt("SELECT col_alpha, col_beta FROM `my-proj.my_dataset.my_table` WHERE id = 1;",
                options: new { shortStatementInline = "inlineIfFits", shortStatementMaxChars = 40, clauseAlign = "river" });
            check(!r2c3.Aborted && r2c3.Report.Verified && r2c3.Report.Idempotent
                && r2c3.FormattedSql.Contains("  FROM ", StringComparison.Ordinal)
                && r2c3.FormattedSql.Contains(" WHERE ", StringComparison.Ordinal),
                $"R2-C3: shortStatementInline overflow rolls back cleanly to River mode (got:\n{r2c3.FormattedSql})");

            // R2-C4: commentStyle=line is 2nd-pass idempotent on all 4 single-line block-comment positions
            var r2c4Cases = new[]
            {
                "SELECT /* c */ a, b FROM t;",
                "SELECT a /* c */ FROM t;",
                "SELECT a, /* c */ b FROM t;",
                "SELECT a FROM t /* c */ WHERE x = 1;"
            };
            foreach (var sqlCase in r2c4Cases)
            {
                var r = Fmt(sqlCase, options: new { commentStyle = "line" });
                check(!r.Aborted && r.Report.Verified && r.Report.Idempotent,
                    $"R2-C4: commentStyle=line is 2nd-pass idempotent on '{sqlCase}' (abort={r.AbortReason}, got:\n{r.FormattedSql})");
            }

            // R2-H1: FormatRawTokenSpan never uppercases dataset before '.' or identifier after TABLE/COLUMN/etc.
            var r2h1 = Fmt("drop table data.orders;\nalter table data.table add column model string;",
                options: new { kwCase = "upper" });
            check(!r2h1.Aborted && r2h1.Report.Verified && r2h1.Report.Idempotent
                && r2h1.FormattedSql.Contains("DROP TABLE data.orders;", StringComparison.Ordinal)
                && r2h1.FormattedSql.Contains("ALTER TABLE data.table ADD COLUMN model", StringComparison.Ordinal),
                $"R2-H1: Raw DDL never uppercases dataset before '.' or table/column names matching non-reserved keywords (got:\n{r2h1.FormattedSql})");

            // R2-H2: whereAnchor=1=1 idempotence under anchorSpacing=compact AND anchorSpacing=spaced + opSpacingComparison=compact
            var r2h2a = Fmt("SELECT a FROM t WHERE x = 1;",
                options: new { whereAnchor = "1=1", anchorSpacing = "compact", colLayout = "inline", nlAfterSelect = false });
            var r2h2b = Fmt("SELECT a FROM t WHERE x = 1;",
                options: new { whereAnchor = "1=1", anchorSpacing = "spaced", opSpacingComparison = "compact", colLayout = "inline", nlAfterSelect = false });
            check(!r2h2a.Aborted && r2h2a.Report.Verified && r2h2a.Report.Idempotent
                && r2h2a.FormattedSql.Contains("WHERE 1=1\nAND x = 1;", StringComparison.Ordinal)
                && !r2h2b.Aborted && r2h2b.Report.Verified && r2h2b.Report.Idempotent
                && r2h2b.FormattedSql.Contains("WHERE 1 = 1\nAND x=1;", StringComparison.Ordinal),
                $"R2-H2: whereAnchor=1=1 honors anchorSpacing consistently across passes (a={r2h2a.FormattedSql} | b={r2h2b.FormattedSql})");

            // R2-H3: subqueryParenStyle=preserve checks before '(' not after '('
            var r2h3 = Fmt("SELECT a FROM (SELECT a, b FROM t WHERE x = 1) AS sub;",
                options: new { subqueryParenStyle = "preserve", colLayout = "inline", nlAfterSelect = false });
            check(!r2h3.Aborted && r2h3.Report.Verified && r2h3.Report.Idempotent
                && r2h3.FormattedSql.Contains("FROM (\n", StringComparison.Ordinal),
                $"R2-H3: subqueryParenStyle=preserve is 2nd-pass idempotent on inline subquery '(' (got:\n{r2h3.FormattedSql})");

            // R2-H4: Trailing -- comments before leading commas under commaPos=trailing are idempotent across all 4 alignment builders
            var r2h4As = Fmt("SELECT a AS alpha -- c1\n, long_col AS beta -- c2\nFROM t;",
                options: new { alignAs = true, commaPos = "trailing", colLayout = "alwaysBreak" });
            var r2h4Ddl = Fmt("CREATE TABLE t (a INT64 -- c1\n, long_col STRING -- c2\n);",
                options: new { alignDdl = true, commaPos = "trailing" });
            var r2h4Upd = Fmt("UPDATE t SET a = 1 -- c1\n, long_col = 2 -- c2\nWHERE id = 1;",
                options: new { alignEquals = true, commaPos = "trailing", updateSetLayout = "onePerLine" });
            var r2h4Opt = Fmt("CREATE TABLE t (id INT64) OPTIONS (a = 1 -- c1\n, long_opt = 2 -- c2\n);",
                options: new { alignEquals = true, commaPos = "trailing", bqDdlOptionsLayout = "alwaysBreak" });
            check(!r2h4As.Aborted && r2h4As.Report.Verified && r2h4As.Report.Idempotent
                && !r2h4Ddl.Aborted && r2h4Ddl.Report.Verified && r2h4Ddl.Report.Idempotent
                && !r2h4Upd.Aborted && r2h4Upd.Report.Verified && r2h4Upd.Report.Idempotent
                && !r2h4Opt.Aborted && r2h4Opt.Report.Verified && r2h4Opt.Report.Idempotent,
                $"R2-H4: All 4 alignment builders handle trailing '--' comments across leading->trailing comma moves idempotently (as={r2h4As.AbortReason}, ddl={r2h4Ddl.AbortReason}, upd={r2h4Upd.AbortReason}, opt={r2h4Opt.AbortReason})");

            // R2-H5: OPTIONS preserve sees newline attached to trailing comma
            var r2h5 = Fmt("CREATE TABLE t (id INT64)\nOPTIONS (a = 1,\nlonger_opt = 2);",
                options: new { bqDdlOptionsLayout = "preserve", alignEquals = true });
            check(!r2h5.Aborted && r2h5.Report.Verified && r2h5.Report.Idempotent
                && r2h5.FormattedSql.Contains("a          = 1,", StringComparison.Ordinal),
                $"R2-H5: OPTIONS preserve sees newline on comma and aligns idempotently (got:\n{r2h5.FormattedSql})");

            // R2-H6: Inline comma with leading block comment + trailing line comment preserves order and never swallows next item
            var r2h6 = Fmt("SELECT a FROM t GROUP BY ROLLUP(a /* before */, -- after\nb);",
                options: new { colLayout = "inline", nlAfterSelect = false });
            check(!r2h6.Aborted && r2h6.Report.Verified && r2h6.Report.Idempotent
                && (r2h6.FormattedSql.Contains("/* before */ ,", StringComparison.Ordinal) || r2h6.FormattedSql.Contains("/* before */,", StringComparison.Ordinal))
                && r2h6.FormattedSql.Contains("-- after\n", StringComparison.Ordinal),
                $"R2-H6: Inline comma preserves leading comment before comma and flushes trailing line comment (got:\n{r2h6.FormattedSql})");

            // R2-H7: River clause trailing comments have clean spacing and two trailing line comments never collapse into one
            var r2h7 = Fmt("SELECT a FROM t1 LEFT -- c1\nJOIN -- c2\nt2 ON t1.id = t2.id WHERE /* c3 */ a = 1 GROUP /* g1 */ BY /* g2 */ a;",
                options: new { clauseAlign = "river" });
            check(!r2h7.Aborted && r2h7.Report.Verified && r2h7.Report.Idempotent
                && r2h7.FormattedSql.Contains("-- c1\n", StringComparison.Ordinal)
                && r2h7.FormattedSql.Contains("-- c2\n", StringComparison.Ordinal)
                && !r2h7.FormattedSql.Contains("-- c1  -- c2", StringComparison.Ordinal)
                && !r2h7.FormattedSql.Contains("WHERE  /* c3 */", StringComparison.Ordinal),
                $"R2-H7: River trailing clause comments emit cleanly without double spaces or merged line comments (got:\n{r2h7.FormattedSql})");

            // R2-H8: Deep 2,500-branch CTE UNION ALL formats cleanly with qualifyColumns without stack overflow
            var deepUnionCte = "WITH u AS (SELECT id FROM t" + string.Concat(Enumerable.Repeat(" UNION ALL SELECT id FROM t", 2000)) + ") SELECT id FROM u;";
            var r2h8 = Fmt(deepUnionCte, options: new { qualifyColumns = "qualify", qualifySingleTableExempt = false, colLayout = "inline", nlAfterSelect = false }, metadata: testCatalog);
            check(!r2h8.Aborted && r2h8.Report.Verified,
                $"R2-H8: 2,000-branch CTE UNION ALL unwraps iteratively without stack overflow (abort={r2h8.AbortReason})");

            // R2-M1: Mid-line range formatting ending on /* c */ before + 2; NEVER converts /* c */ to -- c!
            const string midRangeSql = "SELECT a /* c */ + 2 FROM t;";
            var r2m1On = Fmt(midRangeSql, options: new { commentStyle = "line" }, range: new FormatSqlRange(1, 8, 1, 17));
            var r2m1Off = Fmt(midRangeSql, options: new { commentStyle = "line" },
                enabledClasses: new { layout = false, casing = true, normalize = true, rewrite = false },
                range: new FormatSqlRange(1, 8, 1, 17));
            check(!r2m1On.Aborted && r2m1On.FormattedSql.Contains("/* c */ + 2", StringComparison.Ordinal)
                && !r2m1Off.Aborted && r2m1Off.FormattedSql.Contains("/* c */ + 2", StringComparison.Ordinal),
                $"R2-M1: Mid-line range ending on /* c */ never converts to line comment (on={r2m1On.FormattedSql} | off={r2m1Off.FormattedSql})");

            // R2-M2: Blank line after trailing comment on comma in SELECT is preserved
            var r2m2 = Fmt("SELECT\n    a, -- note\n\n    b\nFROM t;",
                options: new { preserveSelectBlankLines = true, colLayout = "alwaysBreak" });
            check(!r2m2.Aborted && r2m2.Report.Verified && r2m2.Report.Idempotent
                && r2m2.FormattedSql.Contains("a,  -- note\n\n    b", StringComparison.Ordinal),
                $"R2-M2: Blank line after trailing comment on comma is preserved (got:\n{r2m2.FormattedSql})");

            // R2-M3: shortWhereInline=false breaks WHERE predicate onto indented new line
            var r2m3 = Fmt("SELECT a FROM t WHERE x = 1;",
                options: new { shortWhereInline = false, colLayout = "inline", nlAfterSelect = false });
            check(!r2m3.Aborted && r2m3.Report.Verified && r2m3.Report.Idempotent
                && r2m3.FormattedSql.Contains("WHERE\n    x = 1;", StringComparison.Ordinal),
                $"R2-M3: shortWhereInline=false breaks WHERE onto indented new line (got:\n{r2m3.FormattedSql})");

            // R2-M4: bqBackticks=perSegment protects partition ($) and snapshot (@) table decorators whole-path quoted
            var r2m4 = Fmt("SELECT * FROM `my-proj.ds.events$20250101` JOIN `my-proj.ds.snap@1700000000` ON TRUE;",
                options: new { bqBackticks = "perSegment", colLayout = "inline", nlAfterSelect = false });
            check(!r2m4.Aborted && r2m4.Report.Verified && r2m4.Report.Idempotent
                && r2m4.FormattedSql.Contains("`my-proj.ds.events$20250101`", StringComparison.Ordinal)
                && r2m4.FormattedSql.Contains("`my-proj.ds.snap@1700000000`", StringComparison.Ordinal),
                $"R2-M4: bqBackticks=perSegment protects $ partition and @ snapshot decorators (got:\n{r2m4.FormattedSql})");

            // R2-L1, L2, L3, L4
            var r2l1 = Fmt("/*----*/\nSELECT 1;", options: new { commentStyle = "line" });
            var r2l2 = Fmt("SELECT * FROM (WITH inner_cte AS (SELECT 1) SELECT * FROM inner_cte) JOIN inner_cte ON TRUE;\nCREATE TABLE t (id INT64) OPTIONS (`description` = 'hi');",
                options: new { bqBackticks = "strip" },
                enabledClasses: new { layout = false, casing = false, normalize = true, rewrite = false });
            var r2l3 = Fmt("-- leading set comment\nSET a = 1;\nSET longer_b = 2;", options: new { alignEquals = true });
            var r2l4 = Fmt("SELECT ARRAY_AGG(very_long_arg_one, very_long_arg_two, very_long_arg_three IGNORE NULLS ORDER BY very_long_arg_one LIMIT 5) FROM t WHERE id IN (\n  1\n);",
                options: new { maxLineWidth = 50, inListLayout = "preserve", colLayout = "inline", nlAfterSelect = false });
            check(!r2l1.Aborted && r2l1.FormattedSql.StartsWith("/*----*/\n", StringComparison.Ordinal)
                && !r2l2.Aborted && r2l2.FormattedSql.Contains("OPTIONS (description = 'hi')", StringComparison.Ordinal)
                && !r2l3.Aborted && r2l3.Report.Verified && r2l3.Report.Idempotent
                && r2l3.FormattedSql.StartsWith("-- leading set comment\nSET a        = 1;\nSET longer_b = 2;", StringComparison.Ordinal)
                && !r2l4.Aborted && r2l4.Report.Verified && r2l4.Report.Idempotent
                && !r2l4.FormattedSql.Contains("\n IGNORE NULLS", StringComparison.Ordinal)
                && r2l4.FormattedSql.Contains("IN (\n    1\n)", StringComparison.Ordinal),
                $"R2-L1/L2/L3/L4: Banner exemption, Layout-OFF OptionName strip, hoisted SET comment, broken fn clauses & IN preserve all pass (l1={r2l1.FormattedSql} | l2={r2l2.FormattedSql} | l3={r2l3.FormattedSql} | l4={r2l4.FormattedSql})");
        }

        // 18. Adversarial Review Round 3 Regressions (C1-C2, H1-H4, M1-M3, L1-L4)
        {
            // R3-C1: Open-ended inline lists, boolean chains, clauses, and bare short SELECT with trailing /* note */
            // under commentStyle=line are 100% 2nd-pass idempotent!
            var r3c1Cases = new (string Label, string Sql, object Opts)[]
            {
                ("inline SELECT list", "SELECT a, b /* note */\nFROM t;", new { commentStyle = "line", colLayout = "inlineIfFits", nlAfterSelect = false, shortStatementInline = "never" }),
                ("inline WHERE chain", "SELECT a FROM t WHERE x = 1 AND y = 2 /* note */\nORDER BY a;", new { commentStyle = "line", andBreakPolicy = "inlineIfFits", colLayout = "inline", nlAfterSelect = false, shortStatementInline = "never" }),
                ("inline GROUP/ORDER", "SELECT a, b FROM t GROUP BY a, b /* gnote */\nORDER BY a, b /* onote */;", new { commentStyle = "line", groupOrderLayout = "inlineIfFits", colLayout = "inline", nlAfterSelect = false, shortStatementInline = "never" }),
                ("inline UPDATE SET", "UPDATE t SET a = 1, b = 2 /* unote */\nWHERE id = 1;", new { commentStyle = "line", updateSetLayout = "inlineIfFits" }),
                ("bare short SELECT", "SELECT a, b /* note */", new { commentStyle = "line", shortStatementInline = "inlineIfFits" }),
                ("short SELECT + FROM", "SELECT a FROM t /* note */", new { commentStyle = "line", shortStatementInline = "inlineIfFits" }),
            };
            foreach (var (label, sqlCase, opts) in r3c1Cases)
            {
                var r = Fmt(sqlCase, options: opts);
                check(!r.Aborted && r.Report.Verified && r.Report.Idempotent,
                    $"R3-C1 ({label}): commentStyle=line is 2nd-pass idempotent on trailing /* note */ (abort={r.AbortReason}, got:\n{r.FormattedSql})");
            }

            // R3-C2: Mid-line range ending on EOF comment OR aligned table final row NEVER converts /* ... */ to `--`
            const string rangeAlignSql = "SELECT\n    a AS x,\n    longer_b AS y /* keep */ FROM t;";
            var r3c2Align = Fmt(rangeAlignSql, options: new { alignAs = true, commentStyle = "line", colLayout = "alwaysBreak", semicolons = "preserve" },
                range: new FormatSqlRange(1, 1, 3, 29));
            const string rangeSetSql = "SET a = 1;\nSET longer_b = 2 /* keep */ + 1;";
            var r3c2Set = Fmt(rangeSetSql, options: new { alignEquals = true, commentStyle = "line", semicolons = "preserve" },
                range: new FormatSqlRange(1, 1, 2, 28));
            const string rangeEofInlineSql = "SELECT 1; /* keep */ SELECT 2;";
            var r3c2Inline = Fmt(rangeEofInlineSql, options: new { commentStyle = "line" },
                range: new FormatSqlRange(1, 1, 1, 21));
            check(!r3c2Align.Aborted && r3c2Align.FormattedSql.Contains("/* keep */ FROM t;", StringComparison.Ordinal)
                && !r3c2Set.Aborted && r3c2Set.FormattedSql.Contains("/* keep */ + 1;", StringComparison.Ordinal)
                && !r3c2Inline.Aborted && r3c2Inline.FormattedSql.Contains("/* keep */ SELECT 2;", StringComparison.Ordinal),
                $"R3-C2: Mid-line range preserves block comment at end of aligned table & EOF slice (align={r3c2Align.FormattedSql} | set={r3c2Set.FormattedSql} | inline={r3c2Inline.FormattedSql})");

            // R3-H1: TryRenderDocFlat normalizes compact /*note*/ -> /* note */ inside River modDoc, alignAs ExprDoc, and alignEquals LhsDoc without aborting
            var r3h1River = Fmt("SELECT DISTINCT /*note*/ a FROM t;", options: new { clauseAlign = "river", commentStyle = "line", normCommentSpace = true });
            var r3h1AlignAs = Fmt("SELECT a /*note*/ AS x, longer_b AS y FROM t;", options: new { alignAs = true, commentStyle = "line", normCommentSpace = true, colLayout = "alwaysBreak" });
            check(!r3h1River.Aborted && r3h1River.Report.Verified && r3h1River.Report.Idempotent
                && r3h1River.FormattedSql.Contains("SELECT DISTINCT /* note */", StringComparison.Ordinal)
                && !r3h1AlignAs.Aborted && r3h1AlignAs.Report.Verified && r3h1AlignAs.Report.Idempotent
                && r3h1AlignAs.FormattedSql.Contains("a /* note */ AS x,", StringComparison.Ordinal),
                $"R3-H1: TryRenderDocFlat records normCommentSpace inside River modDoc and alignAs ExprDoc (river=\n{r3h1River.FormattedSql}\nalignAs=\n{r3h1AlignAs.FormattedSql})");

            // R3-H2: River SELECT /* note */ a FROM t; uses EmitRiverClauseTrailingComments cleanly (identical spacing on Pass 1 & Pass 2)
            var r3h2 = Fmt("SELECT /* note */ a FROM t;", options: new { clauseAlign = "river", commentStyle = "line" });
            check(!r3h2.Aborted && r3h2.Report.Verified && r3h2.Report.Idempotent
                && r3h2.FormattedSql.StartsWith("SELECT -- note\n", StringComparison.Ordinal),
                $"R3-H2: River SELECT trailing comment emits with exact single space and 2nd-pass idempotence (got:\n{r3h2.FormattedSql})");

            // R3-H3: Whitespace-padded short SELECT inlines on Pass 1 without Span.Length false rejection
            var r3h3 = Fmt("SELECT                    a                    FROM                    t;",
                options: new { shortStatementInline = "inlineIfFits", shortStatementMaxChars = 30 });
            check(!r3h3.Aborted && r3h3.Report.Verified && r3h3.Report.Idempotent
                && r3h3.FormattedSql == "SELECT a FROM t;",
                $"R3-H3: Whitespace-padded short SELECT inlines cleanly on Pass 1 (got: {r3h3.FormattedSql})");

            // R3-H4: Two same-line EOF block comments both convert cleanly to line comments on Pass 1 (idempotent!), also above
            // a final `;` that finalOptional drops, where the next pass reads them as the script's end; under commentStyle
            // 'preserve' they keep sharing their line.
            var r3h4 = Fmt("SELECT 1;\n/* c1 */ /* c2 */", options: new { commentStyle = "line" });
            check(!r3h4.Aborted && r3h4.Report.Verified && r3h4.Report.Idempotent
                && r3h4.FormattedSql == "SELECT 1;\n-- c1\n-- c2",
                $"R3-H4: Two same-line EOF block comments convert idempotently on Pass 1 (got:\n{r3h4.FormattedSql})");
            foreach (var (sql, options, expected) in new (string, object, string)[]
            {
                ("SELECT 1;\n/* c1 */ /* c2 */ /* c3 */\n-- d\n", new { commentStyle = "line" }, "SELECT 1;\n-- c1\n-- c2\n-- c3\n-- d"),
                ("SELECT a FROM t\n/* c1 */ /* c2 */\n;", new { commentStyle = "line", semicolons = "finalOptional" }, "FROM t\n-- c1\n-- c2"),
                ("SELECT a FROM t\n/* c1 */ /* c2 */ -- c3\n;\n", new { commentStyle = "line", semicolons = "finalOptional" }, "FROM t\n-- c1\n-- c2\n-- c3"),
                ("SELECT a FROM t\n/* c1 */ /* c2 */\n;", new { commentStyle = "line" }, "FROM t\n/* c1 */ -- c2\n;"),
                ("SELECT 1;\n/* c1 */ /* c2\n c3 */", new { commentStyle = "line" }, "SELECT 1;\n-- c1\n/* c2\n c3 */"),
                ("SELECT 1;\n/* c1 */ /* c2 */", new { commentStyle = "preserve" }, "SELECT 1;\n/* c1 */ /* c2 */")
            })
            {
                var r = Fmt(sql, options: options);
                check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && r.Report.SkippedSpans.Count == 0
                    && r.FormattedSql.Contains(expected, StringComparison.Ordinal),
                    $"R3-H4: Comments that share a line at the end of the script convert to line comments one per line under commentStyle 'line': {sql} (got:\n{r.FormattedSql})");
            }

            // R3-M2: Raw DDL utility preserves reserved keywords after ON/TO/etc. and known keyword pairs (ON TABLE, CONSTRAINT IF)
            var r3m2 = Fmt("grant select on table ds.tbl to 'user:a@b.com';\nalter table ds.tbl drop constraint if exists pk;",
                options: new { kwCase = "upper" });
            check(!r3m2.Aborted && r3m2.Report.Verified && r3m2.Report.Idempotent
                && r3m2.FormattedSql.Contains("GRANT SELECT ON TABLE ds.tbl TO 'user:a@b.com';", StringComparison.Ordinal)
                && r3m2.FormattedSql.Contains("ALTER TABLE ds.tbl DROP CONSTRAINT IF EXISTS pk;", StringComparison.Ordinal),
                $"R3-M2: Raw DDL cases ON TABLE, TO, and DROP CONSTRAINT IF EXISTS cleanly (got:\n{r3m2.FormattedSql})");

            // R3-M3: Leading comma with inline block comment emits single space before and after comment (`, /* note */ b`)
            var r3m3 = Fmt("SELECT a\n, /* note */ b FROM t;", options: new { commaPos = "leading", colLayout = "alwaysBreak" });
            check(!r3m3.Aborted && r3m3.Report.Verified && r3m3.Report.Idempotent
                && r3m3.FormattedSql.Contains(", /* note */ b", StringComparison.Ordinal)
                && !r3m3.FormattedSql.Contains(",  /* note */b", StringComparison.Ordinal),
                $"R3-M3: Leading comma with trailing block comment has clean spacing (got:\n{r3m3.FormattedSql})");

            // R3-L1, L2, L4: MERGE USING subqueryParenStyle=preserve, tab-width trail comment alignment, inline leading block comment on aligned SET
            var r3l1 = Fmt("MERGE INTO tgt USING (SELECT id FROM src WHERE x = 1) AS s ON tgt.id = s.id WHEN MATCHED THEN DELETE;",
                options: new { subqueryParenStyle = "preserve" });
            var r3l2 = Fmt("SELECT\n    a, -- c1\n    longer_b -- c2\nFROM t;",
                options: new { alignTrailComments = true, indentStyle = "tabs", tabWidth = 4, colLayout = "alwaysBreak" });
            var r3l4 = Fmt("/* note */ SET a = 1;\nSET longer_var_b = 2;",
                options: new { alignEquals = true });
            check(!r3l1.Aborted && r3l1.Report.Verified && r3l1.Report.Idempotent
                && !r3l2.Aborted && r3l2.Report.Verified && r3l2.Report.Idempotent
                && !r3l4.Aborted && r3l4.Report.Verified && r3l4.Report.Idempotent
                && r3l4.FormattedSql.StartsWith("/* note */ SET a = 1;\nSET longer_var_b = 2;", StringComparison.Ordinal),
                $"R3-L1/L2/L4: MERGE USING preserve, tabbed trail alignment, and inline /* note */ aligned SET all pass (l1={r3l1.AbortReason} | l2={r3l2.AbortReason} | l4=\n{r3l4.FormattedSql})");
        }

        // 19. Adversarial Review Round 4 Regressions (C1, H1-H3, M1, L1-L2)
        {
            // R4-C1: shortStatementInline=preserve + colLayout=preserve + clauseAlign=preserve NEVER drops QUALIFY/HAVING/WINDOW!
            var r4c1Qual = Fmt("SELECT a FROM t QUALIFY rn = 1;",
                options: new { shortStatementInline = "preserve", colLayout = "preserve", clauseAlign = "preserve" });
            var r4c1Hav = Fmt("SELECT a, COUNT(*) FROM t GROUP BY a HAVING COUNT(*) > 1;",
                options: new { shortStatementInline = "preserve", colLayout = "preserve", clauseAlign = "preserve" });
            var r4c1Win = Fmt("SELECT a FROM t WINDOW w AS (ORDER BY a);",
                options: new { shortStatementInline = "preserve", colLayout = "preserve", clauseAlign = "preserve" });
            check(!r4c1Qual.Aborted && r4c1Qual.Report.Verified && r4c1Qual.Report.Idempotent && r4c1Qual.FormattedSql.Contains("QUALIFY", StringComparison.Ordinal)
                && !r4c1Hav.Aborted && r4c1Hav.Report.Verified && r4c1Hav.Report.Idempotent && r4c1Hav.FormattedSql.Contains("HAVING", StringComparison.Ordinal)
                && !r4c1Win.Aborted && r4c1Win.Report.Verified && r4c1Win.Report.Idempotent && r4c1Win.FormattedSql.Contains("WINDOW", StringComparison.Ordinal),
                $"R4-C1: shortStatementInline=preserve never drops QUALIFY/HAVING/WINDOW (qual={r4c1Qual.FormattedSql} | hav={r4c1Hav.FormattedSql} | win={r4c1Win.FormattedSql})");

            // R4-H1: River SELECT /* note */ DISTINCT a FROM t; preserves token order and is 2nd-pass idempotent under preserve & line!
            var r4h1Pres = Fmt("SELECT /* note */ DISTINCT a FROM t;",
                options: new { clauseAlign = "river", commentStyle = "preserve" });
            var r4h1Line = Fmt("SELECT /* note */ DISTINCT a FROM t;",
                options: new { clauseAlign = "river", commentStyle = "line" });
            check(!r4h1Pres.Aborted && r4h1Pres.Report.Verified && r4h1Pres.Report.Idempotent
                && r4h1Pres.FormattedSql.IndexOf("/* note */", StringComparison.Ordinal) < r4h1Pres.FormattedSql.IndexOf("DISTINCT", StringComparison.Ordinal)
                && !r4h1Line.Aborted && r4h1Line.Report.Verified && r4h1Line.Report.Idempotent
                && r4h1Line.FormattedSql.IndexOf("-- note", StringComparison.Ordinal) < r4h1Line.FormattedSql.IndexOf("DISTINCT", StringComparison.Ordinal),
                $"R4-H1: River SELECT trailing comment before DISTINCT preserves order and idempotence (pres=\n{r4h1Pres.FormattedSql}\nline=\n{r4h1Line.FormattedSql})");

            // R4-H2: fill layout (`inListLayout=fill` + open-ended fill guard) with trailing /* note */ under commentStyle=line is 2nd-pass idempotent
            var r4h2In = Fmt("SELECT a FROM t WHERE id IN (1000, 2000, 3000, 4000 /* note */);",
                options: new { inListLayout = "fill", commentStyle = "line", maxLineWidth = 42, colLayout = "inline", nlAfterSelect = false, shortStatementInline = "never" });
            var r4h2TrailingBlk = new TrailingBlockCommentDoc("/* note */", "/* note */", "-- note", Gap: 2);
            check(!r4h2In.Aborted && r4h2In.Report.Verified && r4h2In.Report.Idempotent
                && BqLayoutHelpers.SplitTrailingCommentDoc(Doc.Concat(Doc.Text("b"), r4h2TrailingBlk)).TrailingComment is not EmptyDoc
                && BqLayoutHelpers.SplitTrailingCommentDoc(Doc.Concat(Doc.Text("a"), r4h2TrailingBlk, Doc.Text(" + 1"))).TrailingComment is EmptyDoc,
                $"R4-H2: fill layout & SplitTrailingCommentDoc guard work cleanly under commentStyle=line (abort={r4h2In.AbortReason}, got:\n{r4h2In.FormattedSql})");

            // R4-H3: MERGE compact, single-row INSERT VALUES, and pipe preserve with trailing /* note */ under commentStyle=line
            var r4h3Merge = Fmt("MERGE INTO tgt USING src ON tgt.id = src.id WHEN MATCHED THEN DELETE /* note */\nWHEN NOT MATCHED THEN INSERT (id) VALUES (src.id);",
                options: new { mergeLayout = "compact", commentStyle = "line" });
            var r4h3Ins = Fmt("INSERT INTO t (a) VALUES (1) /* note */",
                options: new { commentStyle = "line", semicolons = "preserve" });
            var r4h3Pipe = Fmt("FROM t |> WHERE a > 1 /* note */\n|> SELECT a",
                options: new { bqPipeLayout = "preserve", commentStyle = "line", semicolons = "preserve" });
            check(!r4h3Merge.Aborted && r4h3Merge.Report.Verified && r4h3Merge.Report.Idempotent
                && !r4h3Ins.Aborted && r4h3Ins.Report.Verified && r4h3Ins.Report.Idempotent
                && !r4h3Pipe.Aborted && r4h3Pipe.Report.Verified && r4h3Pipe.Report.Idempotent,
                $"R4-H3: MERGE compact, single-row INSERT VALUES, and pipe preserve are 2nd-pass idempotent (merge={r4h3Merge.AbortReason}, ins={r4h3Ins.AbortReason}, pipe={r4h3Pipe.AbortReason})");

            // R4-M1: Group width probe measures TrailingBlockCommentDoc before HardLine identically to Pass 2 LineSuffixDoc
            // `SELECT col_alpha_one, col_beta_two` (34) + `  -- c` (6) = 40 vs ` /* c */` (8) = 42!
            var r4m1 = Fmt("SELECT col_alpha_one, col_beta_two /* c */\nFROM t;",
                options: new { commentStyle = "line", colLayout = "inlineIfFits", nlAfterSelect = false, maxLineWidth = 40, shortStatementInline = "never" });
            check(!r4m1.Aborted && r4m1.Report.Verified && r4m1.Report.Idempotent,
                $"R4-M1: Boundary maxLineWidth with TrailingBlockCommentDoc is 2nd-pass idempotent (abort={r4m1.AbortReason}, got:\n{r4m1.FormattedSql})");

            // R4-L1: ARRAY_AGG(a ORDER BY b -- note\nLIMIT 10) keeps -- note BEFORE LIMIT 10
            var r4l1 = Fmt("SELECT ARRAY_AGG(a ORDER BY b -- note\nLIMIT 10) FROM t;",
                options: new { colLayout = "inline", nlAfterSelect = false, shortStatementInline = "never" });
            check(!r4l1.Aborted && r4l1.Report.Verified && r4l1.Report.Idempotent
                && r4l1.FormattedSql.IndexOf("-- note", StringComparison.Ordinal) < r4l1.FormattedSql.IndexOf("LIMIT 10", StringComparison.Ordinal),
                $"R4-L1: In-call ORDER BY trailing line comment stays before LIMIT 10 (got:\n{r4l1.FormattedSql})");

            // R4-L2: `-- header\n/* note */ SET a = 1;\nSET longer_var_b = 2;` hoists `-- header` while aligning `/* note */ SET a` with row 1
            var r4l2 = Fmt("-- header\n/* note */ SET a = 1;\nSET longer_var_b = 2;",
                options: new { alignEquals = true });
            check(!r4l2.Aborted && r4l2.Report.Verified && r4l2.Report.Idempotent
                && r4l2.FormattedSql == "-- header\n/* note */ SET a = 1;\nSET longer_var_b = 2;",
                $"R4-L2: Mixed standalone + inline leading comments split at last break and align row 0 accurately (got:\n{r4l2.FormattedSql})");
        }

        // 20. Adversarial Review Round 5 Regressions (H1-H2: FillDoc traversal + open-ended multi-row INSERT VALUES)
        {
            // R5-H1: Default `inListLayout=fill` inside WHERE boolean chain with trailing `/* note */` under `commentStyle=line`
            var r5h1In = Fmt("SELECT a FROM t WHERE x = 1 AND id IN (1, 2, 3) /* note */\nORDER BY a;",
                options: new { commentStyle = "line", andBreakPolicy = "inlineIfFits", inListLayout = "fill", colLayout = "inline", nlAfterSelect = false, shortStatementInline = "never" });
            var r5h1FillDoc = Doc.Fill([Doc.Text("1,"), Doc.Line, Doc.Text("2")]);
            check(!r5h1In.Aborted && r5h1In.Report.Verified && r5h1In.Report.Idempotent
                && !BqLayoutHelpers.HasInternalForcedBreak(Doc.Concat(r5h1FillDoc, Doc.LineSuffix("-- note", 2, true))),
                $"R5-H1: FillDoc handled in HasInternalForcedBreak / HasRemainingNonEmpty (abort={r5h1In.AbortReason}, got:\n{r5h1In.FormattedSql})");

            // R5-H2: Multi-row INSERT ... VALUES with trailing `/* note */` under `commentStyle=line` (both inlineIfFits & fill!)
            var r5h2a = Fmt("INSERT INTO t (a) VALUES (1), (2) /* note */",
                options: new { commentStyle = "line", insertValuesLayout = "inlineIfFits", semicolons = "preserve" });
            var r5h2b = Fmt("INSERT INTO t (a) VALUES (1), (2) /* note */",
                options: new { commentStyle = "line", insertValuesLayout = "fill", semicolons = "preserve" });
            check(!r5h2a.Aborted && r5h2a.Report.Verified && r5h2a.Report.Idempotent
                && !r5h2b.Aborted && r5h2b.Report.Verified && r5h2b.Report.Idempotent,
                $"R5-H2: Multi-row INSERT VALUES passes isOpenEnded=true cleanly under commentStyle=line (a={r5h2a.AbortReason}, b={r5h2b.AbortReason})");
        }

        // 21. Adversarial Review Round 6 Regressions (H1: trailing comment migration across ';', M1: FillDoc allowFill)
        {
            // R6-H1: Multi-row INSERT VALUES fill + open-ended inlineIfFits with long trailing comment across ';' migration (100% defaults!)
            var r6h1InsAlways = Fmt("INSERT INTO t (a) VALUES (1), (2) -- note",
                options: new { insertValuesLayout = "fill", semicolons = "always" });
            var r6h1InsFinalOpt = Fmt("INSERT INTO t (a) VALUES (1), (2); -- note",
                options: new { insertValuesLayout = "fill", semicolons = "finalOptional" });
            var r6h1GroupByDefault = Fmt("SELECT a FROM t GROUP BY col_one, col_two -- a long trailing comment that pushes the total line length well past 100 characters");
            var r6h1WhereDefault = Fmt("SELECT a FROM t WHERE x = 1 AND y = 2 -- a long trailing comment that pushes the total line length well past 100 characters",
                options: new { andBreakPolicy = "inlineIfFits" });
            check(!r6h1InsAlways.Aborted && r6h1InsAlways.Report.Verified && r6h1InsAlways.Report.Idempotent
                && r6h1InsAlways.FormattedSql.Contains("(1), (2);  -- note", StringComparison.Ordinal)
                && !r6h1InsFinalOpt.Aborted && r6h1InsFinalOpt.Report.Verified && r6h1InsFinalOpt.Report.Idempotent
                && r6h1InsFinalOpt.FormattedSql.Contains("(1), (2)  -- note", StringComparison.Ordinal)
                && !r6h1GroupByDefault.Aborted && r6h1GroupByDefault.Report.Verified && r6h1GroupByDefault.Report.Idempotent
                && !r6h1WhereDefault.Aborted && r6h1WhereDefault.Report.Verified && r6h1WhereDefault.Report.Idempotent,
                $"R6-H1: Trailing line comment migration across ';' is 100% idempotent for fill & open-ended inlineIfFits (insA={r6h1InsAlways.AbortReason}, insF={r6h1InsFinalOpt.AbortReason}, grp={r6h1GroupByDefault.AbortReason}, whr={r6h1WhereDefault.AbortReason})");

            // R6-M1: TryRenderDocFlat supports FillDoc with allowFill=true (FitsSegmentsInline / inlineShortCase)
            // while alignment tables pass allowFill=false so long FillDocs keep greedy wrapping!
            var r6m1Where = Fmt("SELECT a FROM t WHERE x = 1 AND id IN (1, 2, 3);",
                options: new { andBreakPolicy = "inlineIfFits", inListLayout = "fill", colLayout = "inline", nlAfterSelect = false, shortStatementInline = "never" });
            var r6m1Case = Fmt("SELECT CASE WHEN id IN (1, 2, 3) THEN 'y' ELSE 'n' END FROM t;",
                options: new { inlineShortCase = true, inListLayout = "fill", colLayout = "inline", nlAfterSelect = false, shortStatementInline = "never" });
            var r6m1LongAlign = Fmt("SELECT CASE WHEN id IN (100, 200, 300, 400, 500, 600, 700, 800, 900, 1000) THEN 'a' WHEN x = 1 THEN 'b' END FROM t;",
                options: new { alignCaseThen = true, inlineShortCase = false, inListLayout = "fill", maxLineWidth = 60 });
            check(!r6m1Where.Aborted && r6m1Where.Report.Verified && r6m1Where.Report.Idempotent
                && r6m1Where.FormattedSql.Contains("WHERE x = 1 AND id IN (1, 2, 3);", StringComparison.Ordinal)
                && !r6m1Case.Aborted && r6m1Case.Report.Verified && r6m1Case.Report.Idempotent
                && r6m1Case.FormattedSql.Contains("CASE WHEN id IN (1, 2, 3) THEN 'y' ELSE 'n' END", StringComparison.Ordinal)
                && !r6m1LongAlign.Aborted && r6m1LongAlign.Report.Verified && r6m1LongAlign.Report.Idempotent
                && r6m1LongAlign.FormattedSql.Split('\n').Any(l => l.Contains("100,", StringComparison.Ordinal) && !l.Contains("1000", StringComparison.Ordinal)),
                $"R6-M1: FillDoc flattens for inline width checks and preserves wrapping under alignment tables (whr=\n{r6m1Where.FormattedSql}\ncase=\n{r6m1Case.FormattedSql}\nlong=\n{r6m1LongAlign.FormattedSql})");
        }

        // 22. Adversarial Review Round 7 Regressions (H1: trailing block comment across omitted ';', H2: inlineShortCase, M1: interior LineSuffixDoc, L1: SplitTrailingCommentDoc HasForcedBreak)
        {
            // R7-H1: Long trailing non-convertible block comment (or commentStyle=block) migrating across omitted `;` under semicolons=finalOptional
            var r7h1InsBlk = Fmt("INSERT INTO t (a) VALUES (1), (2); /* a long trailing block comment that pushes the total line length well past 100 characters */",
                options: new { insertValuesLayout = "fill", semicolons = "finalOptional" });
            var r7h1GrpBlk = Fmt("SELECT a FROM t GROUP BY col_one, col_two; /* a long trailing block comment that pushes the total line length well past 100 characters */",
                options: new { semicolons = "finalOptional" });
            var r7h1InsToBlk = Fmt("INSERT INTO t (a) VALUES (1), (2); -- a long trailing line comment that pushes the total line length well past 100 characters",
                options: new { insertValuesLayout = "fill", semicolons = "finalOptional", commentStyle = "block" });
            var r7h1GrpToBlk = Fmt("SELECT a FROM t GROUP BY col_one, col_two; -- a long trailing line comment that pushes the total line length well past 100 characters",
                options: new { semicolons = "finalOptional", commentStyle = "block" });
            check(!r7h1InsBlk.Aborted && r7h1InsBlk.Report.Verified && r7h1InsBlk.Report.Idempotent
                && !r7h1GrpBlk.Aborted && r7h1GrpBlk.Report.Verified && r7h1GrpBlk.Report.Idempotent
                && !r7h1InsToBlk.Aborted && r7h1InsToBlk.Report.Verified && r7h1InsToBlk.Report.Idempotent
                && !r7h1GrpToBlk.Aborted && r7h1GrpToBlk.Report.Verified && r7h1GrpToBlk.Report.Idempotent,
                $"R7-H1: Trailing block comments migrating across omitted ';' are 100% idempotent in fill and open-ended inlineIfFits (insB={r7h1InsBlk.AbortReason}, grpB={r7h1GrpBlk.AbortReason}, insToB={r7h1InsToBlk.AbortReason}, grpToB={r7h1GrpToBlk.AbortReason})");

            // R7-H2: inlineShortCase (ON by default) handles trailing line/block comments on END identically across Pass 1 & Pass 2!
            var r7h2SetDefault = Fmt("SET v = CASE WHEN a = 1 THEN 1 ELSE 2 END -- note");
            var r7h2WhereDefault = Fmt("SELECT a FROM t WHERE x = CASE WHEN a = 1 THEN 1 ELSE 2 END -- note");
            var r7h2FinalOptLine = Fmt("SET v = CASE WHEN a = 1 THEN 1 ELSE 2 END; -- note",
                options: new { semicolons = "finalOptional" });
            var r7h2FinalOptBlk = Fmt("SET v = CASE WHEN a = 1 THEN 1 ELSE 2 END; /* a long trailing block comment that pushes total length well past 100 characters */",
                options: new { semicolons = "finalOptional" });
            check(!r7h2SetDefault.Aborted && r7h2SetDefault.Report.Verified && r7h2SetDefault.Report.Idempotent
                && r7h2SetDefault.FormattedSql.Contains("SET v = CASE WHEN a = 1 THEN 1 ELSE 2 END;  -- note", StringComparison.Ordinal)
                && !r7h2WhereDefault.Aborted && r7h2WhereDefault.Report.Verified && r7h2WhereDefault.Report.Idempotent
                && r7h2WhereDefault.FormattedSql.Contains("WHERE x = CASE WHEN a = 1 THEN 1 ELSE 2 END;  -- note", StringComparison.Ordinal)
                && !r7h2FinalOptLine.Aborted && r7h2FinalOptLine.Report.Verified && r7h2FinalOptLine.Report.Idempotent
                && !r7h2FinalOptBlk.Aborted && r7h2FinalOptBlk.Report.Verified && r7h2FinalOptBlk.Report.Idempotent,
                $"R7-H2: inlineShortCase handles trailing line/block comments idempotently under default & finalOptional (set={r7h2SetDefault.AbortReason}, whr={r7h2WhereDefault.AbortReason}, optL={r7h2FinalOptLine.AbortReason}, optB={r7h2FinalOptBlk.AbortReason})");

            // R7-M1: TryRenderDocFlatWithSuffix rejects interior LineSuffixDoc (both direct check and CASE WHEN -- mid)
            var r7m1Interior = BqLayoutHelpers.TryRenderDocFlatWithSuffix(
                Doc.Concat(Doc.Text("a"), Doc.LineSuffix("-- mid", 2, true), Doc.Text(" b")),
                out _, out _, out _);
            var r7m1Case = Fmt("SET v = CASE WHEN a = 1 -- mid\nTHEN 1 ELSE 2 END;");
            check(!r7m1Interior
                && !r7m1Case.Aborted && r7m1Case.Report.Verified && r7m1Case.Report.Idempotent
                && r7m1Case.FormattedSql.Contains("CASE\n    WHEN a = 1", StringComparison.Ordinal)
                && r7m1Case.FormattedSql.Contains("-- mid", StringComparison.Ordinal),
                $"R7-M1: Interior LineSuffixDoc rejected in TryRenderDocFlatWithSuffix and forces multi-line CASE (interior={r7m1Interior}, got:\n{r7m1Case.FormattedSql})");

            // R7-L1: SplitTrailingCommentDoc recomputes HasForcedBreak accurately on IndentDoc / AlignDoc / GroupDoc
            var innerWithSuffix = Doc.Concat(Doc.Text("x"), Doc.LineSuffix("-- c", 2, true));
            var (indCore, indTrail) = BqLayoutHelpers.SplitTrailingCommentDoc(Doc.Indent(innerWithSuffix));
            var (alCore, alTrail) = BqLayoutHelpers.SplitTrailingCommentDoc(Doc.Align(4, innerWithSuffix));
            var (grpCore, grpTrail) = BqLayoutHelpers.SplitTrailingCommentDoc(Doc.Group(innerWithSuffix));
            check(!indCore.HasForcedBreak && indTrail is LineSuffixDoc
                && !alCore.HasForcedBreak && alTrail is LineSuffixDoc
                && !grpCore.HasForcedBreak && grpTrail is LineSuffixDoc,
                $"R7-L1: SplitTrailingCommentDoc recomputes HasForcedBreak=false on IndentDoc/AlignDoc/GroupDoc (ind={indCore.HasForcedBreak}, al={alCore.HasForcedBreak}, grp={grpCore.HasForcedBreak})");
        }

        // 23. Adversarial Review Round 8 Regressions (H1: block+line trailing comment on short SELECT, H2: aligned SET/DECLARE trailing -- across ';')
        {
            // R8-H1: Preceding single-line block comment before trailing line comment does not block shortStatementInline
            var r8h1a = Fmt("SELECT a FROM t; /* c1 */ -- c2",
                options: new { shortStatementInline = "inlineIfFits", semicolons = "finalOptional" });
            var r8h1b = Fmt("SELECT a FROM t /* c1 */ /* c2 */",
                options: new { shortStatementInline = "inlineIfFits", commentStyle = "line", semicolons = "preserve" });
            check(!r8h1a.Aborted && r8h1a.Report.Verified && r8h1a.Report.Idempotent
                && r8h1a.FormattedSql == "SELECT a FROM t /* c1 */  -- c2"
                && !r8h1b.Aborted && r8h1b.Report.Verified && r8h1b.Report.Idempotent
                && r8h1b.FormattedSql == "SELECT a FROM t /* c1 */  -- c2",
                $"R8-H1: Short SELECT with `/* c1 */ -- c2` / `/* c1 */ /* c2 */` is 100% idempotent (a={r8h1a.FormattedSql} | b={r8h1b.FormattedSql})");

            // R8-H2: Aligned SET and DECLARE runs with trailing `-- note` across `;` insertion (`always`) and omission (`finalOptional`)
            var r8h2SetAlways = Fmt("SET a = 1;\nSET longer_b = 2 -- note",
                options: new { alignEquals = true, semicolons = "always" });
            var r8h2SetFinalOpt = Fmt("SET a = 1;\nSET longer_b = 2; -- note",
                options: new { alignEquals = true, semicolons = "finalOptional" });
            var r8h2DeclAlways = Fmt("DECLARE a INT64 DEFAULT 1;\nDECLARE longer_b INT64 DEFAULT 2 -- note",
                options: new { alignEquals = true, semicolons = "always" });
            var r8h2DeclFinalOpt = Fmt("DECLARE a INT64 DEFAULT 1;\nDECLARE longer_b INT64 DEFAULT 2; -- note",
                options: new { alignEquals = true, semicolons = "finalOptional" });
            check(!r8h2SetAlways.Aborted && r8h2SetAlways.Report.Verified && r8h2SetAlways.Report.Idempotent
                && r8h2SetAlways.FormattedSql == "SET a        = 1;\nSET longer_b = 2;  -- note"
                && !r8h2SetFinalOpt.Aborted && r8h2SetFinalOpt.Report.Verified && r8h2SetFinalOpt.Report.Idempotent
                && r8h2SetFinalOpt.FormattedSql == "SET a        = 1;\nSET longer_b = 2  -- note"
                && !r8h2DeclAlways.Aborted && r8h2DeclAlways.Report.Verified && r8h2DeclAlways.Report.Idempotent
                && r8h2DeclAlways.FormattedSql == "DECLARE a INT64        DEFAULT 1;\nDECLARE longer_b INT64 DEFAULT 2;  -- note"
                && !r8h2DeclFinalOpt.Aborted && r8h2DeclFinalOpt.Report.Verified && r8h2DeclFinalOpt.Report.Idempotent
                && r8h2DeclFinalOpt.FormattedSql == "DECLARE a INT64        DEFAULT 1;\nDECLARE longer_b INT64 DEFAULT 2  -- note",
                $"R8-H2: Aligned SET/DECLARE runs with trailing '-- note' are 100% idempotent across ';' migration (setA={r8h2SetAlways.AbortReason}, setF={r8h2SetFinalOpt.AbortReason}, decA={r8h2DeclAlways.AbortReason}, decF={r8h2DeclFinalOpt.AbortReason})");

            // R9-M1: Comment on `st.Value` followed by comment on `st.Semicolon` preserves comment order without reordering or abort
            var r9m1 = Fmt("SET a = 1;\nSET b = 2 -- note\n; -- semi_note",
                options: new { alignEquals = true });
            check(!r9m1.Aborted && r9m1.Report.Verified && r9m1.Report.Idempotent
                && r9m1.FormattedSql.IndexOf("-- note", StringComparison.Ordinal) >= 0
                && r9m1.FormattedSql.IndexOf("-- note", StringComparison.Ordinal) < r9m1.FormattedSql.IndexOf("-- semi_note", StringComparison.Ordinal),
                $"R9-M1: SET value comment followed by semicolon comment preserves order without abort (abort={r9m1.AbortReason}, got:\n{r9m1.FormattedSql})");
        }

        // 24. PR #987 Review Regressions (Must fix 1-5, Should fix 6-10, Perf & Cancellation)
        {
            // PR987-MF1: `fnCase` cases ONLY built-in GoogleSQL functions (and SAFE./NET./KEYS./AEAD. built-in namespaces),
            // leaving mixed-case temp UDFs, persistent UDFs, TVFs, qualified calls, backticked names, and unknown names untouched (Layout ON & OFF, upper & lower)
            const string udfSql =
                "create temp function AddOne(x int64) as (x + 1);\n" +
                "select AddOne(1), ds.MyUdf(2), udfs.myFunc(3), ds.count(4), CustomFn(5), `sum`(6), sum(x), safe.parse_date('%F', s), net.host(u), keys.new_keyset('AEAD') from ds.MyTvf(1);";
            foreach (var fnMode in new[] { "upper", "lower" })
            {
                foreach (var layoutOn in new[] { true, false })
                {
                    var udfRes = Fmt(
                        udfSql,
                        options: new { fnCase = fnMode, kwCase = "upper", colLayout = "inline", nlAfterSelect = false },
                        enabledClasses: new { layout = layoutOn, casing = true, normalize = false, rewrite = false });
                    var expectSum = fnMode == "upper" ? "SUM(x)" : "sum(x)";
                    var expectSafe = fnMode == "upper" ? "SAFE.PARSE_DATE('%F', s)" : "safe.parse_date('%F', s)";
                    var expectNet = fnMode == "upper" ? "NET.HOST(u)" : "net.host(u)";
                    var expectKeys = fnMode == "upper" ? "KEYS.NEW_KEYSET('AEAD')" : "keys.new_keyset('AEAD')";
                    check(!udfRes.Aborted && udfRes.Report.Verified && udfRes.Report.Idempotent
                        && udfRes.FormattedSql.Contains("AddOne(x", StringComparison.Ordinal)
                        && udfRes.FormattedSql.Contains("AddOne(1)", StringComparison.Ordinal)
                        && udfRes.FormattedSql.Contains("ds.MyUdf(2)", StringComparison.Ordinal)
                        && udfRes.FormattedSql.Contains("udfs.myFunc(3)", StringComparison.Ordinal)
                        && udfRes.FormattedSql.Contains("ds.count(4)", StringComparison.Ordinal)
                        && udfRes.FormattedSql.Contains("CustomFn(5)", StringComparison.Ordinal)
                        && udfRes.FormattedSql.Contains("`sum`(6)", StringComparison.Ordinal)
                        && udfRes.FormattedSql.Contains("ds.MyTvf(1)", StringComparison.Ordinal)
                        && udfRes.FormattedSql.Contains(expectSum, StringComparison.Ordinal)
                        && udfRes.FormattedSql.Contains(expectSafe, StringComparison.Ordinal)
                        && udfRes.FormattedSql.Contains(expectNet, StringComparison.Ordinal)
                        && udfRes.FormattedSql.Contains(expectKeys, StringComparison.Ordinal),
                        $"PR987-MF1: fnCase={fnMode} layout={layoutOn} preserves temp/persistent UDFs, TVFs, qualified, backticked & unknown names while casing built-ins (got:\n{udfRes.FormattedSql})");
                }
            }

            // PR987-MF2: 5,000-link left-deep postfix & predicate chains survive with Layout ON without stack overflow or quadratic allocation
            var deepSubSql = "SELECT a" + string.Concat(Enumerable.Repeat("[0]", 5000)) + " FROM t;";
            var deepMixedSql = "SELECT a" + string.Concat(Enumerable.Repeat(".f[0]", 2500)) + " FROM t;";
            var deepIsSql = "SELECT a" + string.Concat(Enumerable.Repeat(" IS NULL", 5000)) + " FROM t;";
            var deepInSql = "SELECT a" + string.Concat(Enumerable.Repeat(" IN (1)", 5000)) + " FROM t;";
            var deepBetSql = "SELECT a" + string.Concat(Enumerable.Repeat(" BETWEEN 1 AND 2", 5000)) + " FROM t;";
            var deepColSql = "SELECT a" + string.Concat(Enumerable.Repeat(" COLLATE 'und:ci'", 5000)) + " FROM t;";
            var flatOpts = new { colLayout = "inline", nlAfterSelect = false, inListLayout = "inline" };
            var subRes = Fmt(deepSubSql, options: flatOpts);
            var mixRes = Fmt(deepMixedSql, options: flatOpts);
            var isRes = Fmt(deepIsSql, options: flatOpts);
            var inRes = Fmt(deepInSql, options: flatOpts);
            var betRes = Fmt(deepBetSql, options: flatOpts);
            var colRes = Fmt(deepColSql, options: flatOpts);
            check(!subRes.Aborted && subRes.Report.Verified
                && !mixRes.Aborted && mixRes.Report.Verified
                && !isRes.Aborted && isRes.Report.Verified
                && !inRes.Aborted && inRes.Report.Verified
                && !betRes.Aborted && betRes.Report.Verified
                && !colRes.Aborted && colRes.Report.Verified,
                $"PR987-MF2: 5,000-link subscript/mixed-.f[0]/IS/IN/BETWEEN/COLLATE chains survive cleanly with Layout ON (sub={subRes.AbortReason}, mix={mixRes.AbortReason}, is={isRes.AbortReason}, in={inRes.AbortReason}, bet={betRes.AbortReason}, col={colRes.AbortReason})");

            // PR987-MF3: `-- fmt: skip` / `-- fmt: off` swallowing `;` never produces `;;` or `;,`
            const string fmtSkipTail = "select a,\n  b -- fmt: skip\nfrom t;";
            var skipDefault = Fmt(fmtSkipTail, options: new { semicolons = "always", colLayout = "alwaysBreak" });
            var skipBqStd = Fmt(fmtSkipTail, options: new { semicolons = "finalOptional", bqTrailingComma = "add", colLayout = "alwaysBreak", indentSize = 2 });
            const string fmtOffSemi = "select a from t\n-- fmt: off\n;\n-- fmt: on";
            var offSemiDefault = Fmt(fmtOffSemi, options: new { semicolons = "always" });
            const string fmtOffSecondStmt = "select 1;\n-- fmt: off\nselect 2;\n-- fmt: on";
            var offFinalOpt = Fmt(fmtOffSecondStmt, options: new { semicolons = "finalOptional" });
            check(!skipDefault.Aborted && skipDefault.Report.Verified && skipDefault.Report.Idempotent
                && !skipDefault.FormattedSql.Contains(";;", StringComparison.Ordinal)
                && !skipBqStd.Aborted && skipBqStd.Report.Verified && skipBqStd.Report.Idempotent
                && !skipBqStd.FormattedSql.Contains(";,", StringComparison.Ordinal)
                && !offSemiDefault.Aborted && offSemiDefault.Report.Verified && offSemiDefault.Report.Idempotent
                && !offSemiDefault.FormattedSql.Contains("FROM t;", StringComparison.Ordinal)
                && !offFinalOpt.Aborted && offFinalOpt.Report.Verified && offFinalOpt.Report.Idempotent
                && offFinalOpt.FormattedSql.Contains("SELECT 1;", StringComparison.Ordinal),
                $"PR987-MF3: fmt:skip/fmt:off swallowing ';' never appends duplicate ';' or ','; finalOptional keeps ';' before fmt:off (def=\n{skipDefault.FormattedSql}\n| bq=\n{skipBqStd.FormattedSql}\n| off=\n{offSemiDefault.FormattedSql}\n| opt=\n{offFinalOpt.FormattedSql})");

            // PR987-MF4 & PR987-SF8: Range formatting respects document/statement boundaries under default `semicolons` and `finalOptional`,
            // and preserves trailing newline on whole-line selections (with and without trailing `-- note`).
            var rngMidStmt = Fmt("select a,b from t where x=1", range: new FormatSqlRange(1, 1, 1, 11));
            var rngBeforeSemi = Fmt("select 1;\nselect   c from u;\nselect 2;", range: new FormatSqlRange(2, 1, 2, 18));
            var rngBeginBeforeSemi = Fmt("BEGIN\n  select   c from u;\nEND;", range: new FormatSqlRange(2, 1, 2, 20));
            var rngFinalOptMid = Fmt("select 1;\nselect   c from u;\nselect 2;",
                options: new { semicolons = "finalOptional" },
                range: new FormatSqlRange(2, 1, 2, 19));
            var rngSelectBeforeWhere = Fmt("select c /* x */ from u\nwhere a = 1;", range: new FormatSqlRange(1, 1, 2, 1));
            var rngWholeLine = Fmt("select 1;\nselect   c from u;\nselect 2;", range: new FormatSqlRange(2, 1, 3, 1));
            var rngWholeLineComment = Fmt("select 1;\nselect   c from u; -- note\nselect 2;", range: new FormatSqlRange(2, 1, 3, 1));
            check(!rngMidStmt.Aborted && rngMidStmt.Report.Verified && rngMidStmt.Report.Idempotent
                && !rngMidStmt.FormattedSql.Contains(';')
                && !rngBeforeSemi.Aborted && rngBeforeSemi.Report.Verified && rngBeforeSemi.Report.Idempotent
                && !rngBeforeSemi.FormattedSql.Contains(";;", StringComparison.Ordinal)
                && !rngBeginBeforeSemi.Aborted && rngBeginBeforeSemi.Report.Verified && rngBeginBeforeSemi.Report.Idempotent
                && !rngBeginBeforeSemi.FormattedSql.Contains(";;", StringComparison.Ordinal)
                && !rngFinalOptMid.Aborted && rngFinalOptMid.Report.Verified && rngFinalOptMid.Report.Idempotent
                && rngFinalOptMid.FormattedSql.Contains("FROM u;\nselect 2;", StringComparison.Ordinal)
                && !rngSelectBeforeWhere.Aborted && rngSelectBeforeWhere.Report.Verified && rngSelectBeforeWhere.Report.Idempotent
                && !rngSelectBeforeWhere.FormattedSql.Contains("u;", StringComparison.Ordinal)
                && rngSelectBeforeWhere.FormattedSql.Contains("\nwhere a = 1;", StringComparison.Ordinal)
                && !rngWholeLine.Aborted && rngWholeLine.Report.Verified && rngWholeLine.Report.Idempotent
                && rngWholeLine.FormattedSql.Contains("FROM u;\nselect 2;", StringComparison.Ordinal)
                && !rngWholeLineComment.Aborted && rngWholeLineComment.Report.Verified && rngWholeLineComment.Report.Idempotent
                && rngWholeLineComment.FormattedSql.Contains("-- note\nselect 2;", StringComparison.Ordinal),
                $"PR987-MF4/SF8: Range formatting respects statement/document boundaries and preserves whole-line trailing newline with/without comments (mid={rngMidStmt.FormattedSql} | semi={rngBeforeSemi.FormattedSql} | fopt={rngFinalOptMid.FormattedSql} | where={rngSelectBeforeWhere.FormattedSql} | whole={rngWholeLine.FormattedSql} | cmt={rngWholeLineComment.FormattedSql} abort={rngWholeLineComment.AbortReason})");

            // PR987-MF5: `identCase` and `autoGenAliases` honour inactive set without metadata AND preserve semantics when enabled with metadata
            const string structSql = "SELECT TO_JSON_STRING(STRUCT(UserId, t.OrderTotal)) FROM ds.orders AS t;";
            const string asStructSql = "SELECT AS STRUCT UserId, t.OrderTotal AS TotalAmt FROM ds.orders AS t;";
            const string payloadSql = "SELECT payload.UserId FROM ds.orders;";
            const string corrExistsSql = "SELECT orders.id FROM ds.orders WHERE EXISTS (SELECT 1 FROM ds.items WHERE items.oid = orders.id);";
            const string wholeRowSql = "SELECT TO_JSON_STRING(orders) FROM ds.orders;";
            const string fromPathSql = "SELECT e FROM ds.orders, orders.items AS e;";

            var structNoMeta = Fmt(structSql, options: new { identCase = "lower", colLayout = "inline", nlAfterSelect = false });
            var structWithMeta = Fmt(structSql, options: new { identCase = "lower", colLayout = "inline", nlAfterSelect = false }, metadata: testCatalog);
            var asStructWithMeta = Fmt(asStructSql, options: new { identCase = "lower", colLayout = "inline", nlAfterSelect = false }, metadata: testCatalog);
            var payloadWithMeta = Fmt(payloadSql, options: new { identCase = "upper", colLayout = "inline", nlAfterSelect = false }, metadata: testCatalog);
            var corrNoMeta = Fmt(corrExistsSql, options: new { autoGenAliases = "initials", colLayout = "inline", nlAfterSelect = false });
            var corrWithMeta = Fmt(corrExistsSql, options: new { autoGenAliases = "initials", colLayout = "inline", nlAfterSelect = false }, metadata: testCatalog);
            var wholeRowWithMeta = Fmt(wholeRowSql, options: new { autoGenAliases = "initials", colLayout = "inline", nlAfterSelect = false }, metadata: testCatalog);
            var fromPathWithMeta = Fmt(fromPathSql, options: new { autoGenAliases = "initials", colLayout = "inline", nlAfterSelect = false }, metadata: testCatalog);
            check(!structNoMeta.Aborted && structNoMeta.Report.InactiveRules.Any(r => r.Rule == "identCase" && r.Reason == "requiresMetadata")
                && structNoMeta.FormattedSql.Contains("STRUCT(UserId, t.OrderTotal)", StringComparison.Ordinal)
                && !structWithMeta.Aborted && structWithMeta.Report.Verified && structWithMeta.FormattedSql.Contains("STRUCT(UserId, t.OrderTotal)", StringComparison.Ordinal)
                && !asStructWithMeta.Aborted && asStructWithMeta.Report.Verified && asStructWithMeta.FormattedSql.Contains("SELECT AS STRUCT UserId, t.OrderTotal AS TotalAmt", StringComparison.Ordinal)
                && !payloadWithMeta.Aborted && payloadWithMeta.Report.Verified && payloadWithMeta.FormattedSql.Contains("payload.UserId", StringComparison.Ordinal)
                && !corrNoMeta.Aborted && corrNoMeta.Report.InactiveRules.Any(r => r.Rule == "autoGenAliases" && r.Reason == "requiresMetadata")
                && corrNoMeta.FormattedSql.Contains("FROM ds.orders\n", StringComparison.Ordinal)
                && !corrWithMeta.Aborted && corrWithMeta.Report.Verified && corrWithMeta.FormattedSql.Contains("FROM ds.orders\n", StringComparison.Ordinal)
                && !wholeRowWithMeta.Aborted && wholeRowWithMeta.Report.Verified && wholeRowWithMeta.FormattedSql.Contains("FROM ds.orders;", StringComparison.Ordinal)
                && !fromPathWithMeta.Aborted && fromPathWithMeta.Report.Verified
                && fromPathWithMeta.FormattedSql.Contains("FROM ds.orders,\norders.items AS e;", StringComparison.Ordinal),
                $"PR987-MF5: identCase & autoGenAliases respect inactive set and guard STRUCT/AS STRUCT/payload.UserId/correlated/whole-row/FROM-path-head (struct={structWithMeta.FormattedSql} | asStruct={asStructWithMeta.FormattedSql} | payload={payloadWithMeta.FormattedSql} | corr={corrWithMeta.FormattedSql} | whole={wholeRowWithMeta.FormattedSql} | path={fromPathWithMeta.FormattedSql})");

            // PR987-SF6: `bqBackticks` `perSegment` from unquoted `ds.t` and `strip` from `` `ds`.`t` `` verify cleanly via per-segment declared edits
            var btPerSeg = Fmt("SELECT * FROM ds.t;", options: new { bqBackticks = "perSegment", colLayout = "inline", nlAfterSelect = false });
            var btPerSeg3 = Fmt("SELECT * FROM proj.ds.t;", options: new { bqBackticks = "perSegment", colLayout = "inline", nlAfterSelect = false });
            var btStripDotted = Fmt("SELECT * FROM `ds`.`t`;", options: new { bqBackticks = "strip", colLayout = "inline", nlAfterSelect = false });
            var btStripMixed = Fmt("SELECT * FROM `my-proj`.`ds`.`t`;", options: new { bqBackticks = "strip", colLayout = "inline", nlAfterSelect = false });
            check(!btPerSeg.Aborted && btPerSeg.Report.Verified && btPerSeg.Report.Idempotent
                && btPerSeg.FormattedSql.Contains("FROM `ds`.`t`;", StringComparison.Ordinal)
                && !btPerSeg3.Aborted && btPerSeg3.Report.Verified && btPerSeg3.Report.Idempotent
                && btPerSeg3.FormattedSql.Contains("FROM `proj`.`ds`.`t`;", StringComparison.Ordinal)
                && !btStripDotted.Aborted && btStripDotted.Report.Verified && btStripDotted.Report.Idempotent
                && btStripDotted.FormattedSql.Contains("FROM ds.t;", StringComparison.Ordinal)
                && !btStripMixed.Aborted && btStripMixed.Report.Verified && btStripMixed.Report.Idempotent
                && btStripMixed.FormattedSql.Contains("FROM `my-proj`.ds.t;", StringComparison.Ordinal),
                $"PR987-SF6: bqBackticks perSegment & strip verify on dotted paths via per-segment edits (p2={btPerSeg.AbortReason}/{btPerSeg.FormattedSql} | s2={btStripDotted.AbortReason}/{btStripDotted.FormattedSql})");

            // PR987-SF7: Comment before a leading comma is preserved without aborting
            var leadCommaCmt = Fmt("select a -- one\n -- two\n, b from t");
            var leadCommaCmt3 = Fmt("select a -- one\n -- two\n, -- three\n b from t");
            check(!leadCommaCmt.Aborted && leadCommaCmt.Report.Verified && leadCommaCmt.Report.Idempotent
                && leadCommaCmt.FormattedSql.IndexOf("-- one", StringComparison.Ordinal) >= 0
                && leadCommaCmt.FormattedSql.IndexOf("-- one", StringComparison.Ordinal) < leadCommaCmt.FormattedSql.IndexOf("-- two", StringComparison.Ordinal)
                && !leadCommaCmt3.Aborted && leadCommaCmt3.Report.Verified && leadCommaCmt3.Report.Idempotent
                && leadCommaCmt3.FormattedSql.IndexOf("-- one", StringComparison.Ordinal) < leadCommaCmt3.FormattedSql.IndexOf("-- two", StringComparison.Ordinal)
                && leadCommaCmt3.FormattedSql.IndexOf("-- two", StringComparison.Ordinal) < leadCommaCmt3.FormattedSql.IndexOf("-- three", StringComparison.Ordinal),
                $"PR987-SF7: Comments before leading comma survive in order and idempotently (abort={leadCommaCmt.AbortReason}, got:\n{leadCommaCmt.FormattedSql}\n| 3:\n{leadCommaCmt3.FormattedSql})");

            // PR987-SF9 / Round 2 SF13: Linear allocation-ratio check (n vs 4n < 6.0) on commented CASE arms with alignCaseThen=true,
            // plus end-to-end cancellation check on service.Format(...) (not only TryRenderDocFlatWithSuffix helper).
            static string BuildCommentedCaseSql(int arms)
            {
                var sb = new System.Text.StringBuilder(arms * 40 + 64);
                sb.Append("SELECT CASE");
                for (var i = 0; i < arms; i++)
                    sb.Append($" WHEN x = {i} THEN /* c{i} */ {i}");
                sb.Append(" ELSE 0 END AS v FROM t;");
                return sb.ToString();
            }

            // Warm up JIT/static caches once before measuring allocation ratios
            _ = Fmt(BuildCommentedCaseSql(20), options: new { alignCaseThen = true, inlineShortCase = false });
            var caseSqlN = BuildCommentedCaseSql(500);
            var caseSql4N = BuildCommentedCaseSql(2000);
            var allocBeforeCaseN = GC.GetAllocatedBytesForCurrentThread();
            var caseResN = Fmt(caseSqlN, options: new { alignCaseThen = true, inlineShortCase = false });
            var allocCaseN = GC.GetAllocatedBytesForCurrentThread() - allocBeforeCaseN;
            var allocBeforeCase4N = GC.GetAllocatedBytesForCurrentThread();
            var caseRes4N = Fmt(caseSql4N, options: new { alignCaseThen = true, inlineShortCase = false });
            var allocCase4N = GC.GetAllocatedBytesForCurrentThread() - allocBeforeCase4N;
            var caseAllocRatio = allocCaseN > 0 ? (double)allocCase4N / allocCaseN : 99.0;
            check(!caseResN.Aborted && caseResN.Report.Verified
                && !caseRes4N.Aborted && caseRes4N.Report.Verified
                && caseAllocRatio < 6.0,
                $"PR987-SF9/SF13: Commented CASE arms scale linearly (n=500: {allocCaseN / 1024} KB, 4n=2000: {allocCase4N / 1024} KB, ratio={caseAllocRatio:F2} < 6.0)");

            // End-to-end cancellation check on service.Format(...) during doc build / print (Nit #3: named args + mid-run cancellation)
            var bigCancelSql = BuildCommentedCaseSql(12_000);
            var e2eCancelled = false;
            var swE2eCancel = System.Diagnostics.Stopwatch.StartNew();
            using (var e2eCts = new CancellationTokenSource())
            {
                e2eCts.CancelAfter(TimeSpan.FromMilliseconds(5));
                try
                {
                    var e2eArgs = new FormatSqlArgs(
                        Sql: bigCancelSql,
                        Dialect: "bigquery",
                        Options: JsonSerializer.SerializeToElement(new { alignCaseThen = true, inlineShortCase = false }));
                    _ = service.Format(e2eArgs, e2eCts.Token);
                }
                catch (OperationCanceledException)
                {
                    e2eCancelled = true;
                }
            }
            swE2eCancel.Stop();
            // Fallback on ultra-fast CPUs: use a larger script with 1 ms mid-run CancelAfter so cancellation still fires inside formatter execution
            if (!e2eCancelled)
            {
                var largerCancelSql = BuildCommentedCaseSql(24_000);
                using var retryCts = new CancellationTokenSource();
                retryCts.CancelAfter(TimeSpan.FromMilliseconds(1));
                try
                {
                    var retryArgs = new FormatSqlArgs(
                        Sql: largerCancelSql,
                        Dialect: "bigquery",
                        Options: JsonSerializer.SerializeToElement(new { alignCaseThen = true, inlineShortCase = false }));
                    _ = service.Format(retryArgs, retryCts.Token);
                }
                catch (OperationCanceledException)
                {
                    e2eCancelled = true;
                }
            }
            check(e2eCancelled && swE2eCancel.ElapsedMilliseconds < 2_000,
                $"PR987-SF9/SF13: End-to-end service.Format observes CancellationToken promptly ({swE2eCancel.ElapsedMilliseconds} ms)");

            // PR987-SF10: Default SqlFormatService() constructor resolves an AST formatter for BigQuery
            var defaultSvcCheck = Fmt("select a, b from t", options: new { colLayout = "alwaysBreak" });
            check(!defaultSvcCheck.Aborted && defaultSvcCheck.Report.Verified
                && !defaultSvcCheck.Report.InactiveRules.Any(r => r.Rule == "colLayout"),
                $"PR987-SF10: Default SqlFormatService() resolves BigQuery AST formatter (colLayout active)");
        }

        // 25. PR #987 Adversarial Round 2 Regressions (H1-H4, M1-M2, L1-L3)
        {
            // H1: TryRenderDocFlatWithSuffix preserves spacing around inline block comments (`a /* c */ + 1`, never `a  /* c */+ 1`)
            var h1Set = Fmt("SET x = a /* c */ + 1;\nSET yy = 2;", options: new { alignEquals = true });
            var h1Case = Fmt("SELECT CASE WHEN x = 1 THEN a /* c */ + 1 WHEN x = 2 THEN b ELSE 0 END FROM t;",
                options: new { alignCaseThen = true, inlineShortCase = false });
            var h1Select = Fmt("SELECT a /* c */ AND b -- one\n, cc -- two\nFROM t;",
                options: new { alignTrailComments = true, alignAs = false, colLayout = "alwaysBreak" });
            check(!h1Set.Aborted && h1Set.Report.Verified && h1Set.Report.Idempotent
                && h1Set.FormattedSql.Contains("a /* c */ + 1;", StringComparison.Ordinal)
                && !h1Set.FormattedSql.Contains("/* c */+", StringComparison.Ordinal)
                && !h1Case.Aborted && h1Case.Report.Verified && h1Case.Report.Idempotent
                && h1Case.FormattedSql.Contains("a /* c */ + 1", StringComparison.Ordinal)
                && !h1Case.FormattedSql.Contains("/* c */+", StringComparison.Ordinal)
                && !h1Select.Aborted && h1Select.Report.Verified && h1Select.Report.Idempotent
                && h1Select.FormattedSql.Contains("a /* c */ AND b,", StringComparison.Ordinal),
                $"PR987-R2-H1: Inline block comment spacing preserved in aligned SET/CASE/SELECT (set=\n{h1Set.FormattedSql}\n| case=\n{h1Case.FormattedSql}\n| sel=\n{h1Select.FormattedSql})");

            // H2: `semicolons: 'finalOptional'` never drops `;` before same-line `-- fmt: skip` or `-- fmt: off`
            var h2Skip = Fmt("SELECT 1; -- fmt: skip\nSELECT 2;", options: new { semicolons = "finalOptional" });
            var h2Off = Fmt("SELECT 1; -- fmt: off\nSELECT 2;\n-- fmt: on", options: new { semicolons = "finalOptional" });
            var h2SetSkip = Fmt("SET a = 1;\nSET bb = 2; -- fmt: skip\nSELECT 3;", options: new { alignEquals = true, semicolons = "finalOptional" });
            check(!h2Skip.Aborted && h2Skip.Report.Verified && h2Skip.Report.Idempotent
                && h2Skip.FormattedSql.Contains("SELECT 1;", StringComparison.Ordinal)
                && !h2Off.Aborted && h2Off.Report.Verified && h2Off.Report.Idempotent
                && h2Off.FormattedSql.Contains("SELECT 1;", StringComparison.Ordinal)
                && !h2SetSkip.Aborted && h2SetSkip.Report.Verified && h2SetSkip.Report.Idempotent
                && h2SetSkip.FormattedSql.Contains("SET bb = 2;", StringComparison.Ordinal),
                $"PR987-R2-H2: finalOptional keeps ';' before same-line fmt:skip/fmt:off (skip={h2Skip.FormattedSql} | off={h2Off.FormattedSql} | set={h2SetSkip.FormattedSql})");

            // H3: Scripting blocks pass closing keyword as nextTokenAfterSequence so `-- fmt: off\n;\n-- fmt: on` inside BEGIN...END never gets duplicate `;`
            const string h3Sql = "BEGIN\n  SELECT a FROM t\n  -- fmt: off\n  ;\n  -- fmt: on\nEND;";
            var h3Res = Fmt(h3Sql, options: new { semicolons = "always" });
            check(!h3Res.Aborted && h3Res.Report.Verified && h3Res.Report.Idempotent
                && !h3Res.FormattedSql.Contains("FROM t;", StringComparison.Ordinal)
                && h3Res.FormattedSql.Contains("-- fmt: off\n  ;\n  -- fmt: on", StringComparison.Ordinal),
                $"PR987-R2-H3: BEGIN...END passes END token so fmt:off semicolon inside block never gets duplicate ';' (abort={h3Res.AbortReason}, got:\n{h3Res.FormattedSql})");

            // H4: `DECLARE x ARRAY<STRUCT<a NUMERIC(10, 2), b INT64>>;` expands and collapses cleanly without verifier wiping genericStack at `)`
            var h4Expand = Fmt("DECLARE x ARRAY<STRUCT<a NUMERIC(10, 2), b INT64>>;", options: new { bqStructLayout = "alwaysBreak" });
            var h4Collapse = Fmt("DECLARE x ARRAY<STRUCT<\n    a NUMERIC(10, 2),\n    b INT64\n>>;", options: new { bqStructLayout = "inline" });
            check(!h4Expand.Aborted && h4Expand.Report.Verified && h4Expand.Report.Idempotent
                && h4Expand.FormattedSql.Contains("NUMERIC(10, 2),", StringComparison.Ordinal)
                && !h4Collapse.Aborted && h4Collapse.Report.Verified && h4Collapse.Report.Idempotent
                && h4Collapse.FormattedSql.Contains("ARRAY<STRUCT<a NUMERIC(10, 2), b INT64>>;", StringComparison.Ordinal),
                $"PR987-R2-H4: DECLARE ARRAY<STRUCT<a NUMERIC(10, 2), b INT64>> expands & collapses cleanly (exp={h4Expand.AbortReason}/{h4Expand.FormattedSql} | col={h4Collapse.AbortReason}/{h4Collapse.FormattedSql})");

            // M1: Leading-comma block comment (`SELECT a -- one\n/* two */ , b FROM t`) and blank line after leading-comma comment (`SELECT a -- one\n -- two\n\n, b FROM t`)
            var m1Blk = Fmt("SELECT a -- one\n/* two */ , b FROM t;", options: new { commentStyle = "preserve" });
            var m1Blank = Fmt("SELECT a -- one\n -- two\n\n, b FROM t;");
            check(!m1Blk.Aborted && m1Blk.Report.Verified && m1Blk.Report.Idempotent
                && m1Blk.FormattedSql.Contains("-- one", StringComparison.Ordinal)
                && m1Blk.FormattedSql.Contains("/* two */", StringComparison.Ordinal)
                && !m1Blank.Aborted && m1Blank.Report.Verified && m1Blank.Report.Idempotent
                && m1Blank.FormattedSql.Contains("-- one", StringComparison.Ordinal)
                && m1Blank.FormattedSql.Contains("-- two", StringComparison.Ordinal),
                $"PR987-R2-M1: Leading-comma block comment & trailing blank line after leading-comma comment verify & stay idempotent (blk={m1Blk.AbortReason}/\n{m1Blk.FormattedSql}\n| blank={m1Blank.AbortReason}/\n{m1Blank.FormattedSql})");

            // M2: `bqTrailingComma: 'add'` suppressed before next-line `-- fmt: off` / `-- fmt: skip`
            const string m2Sql = "SELECT a,\n  b\n-- fmt: off\nAS alias\nFROM t;\n-- fmt: on";
            var m2Res = Fmt(m2Sql, options: new { bqTrailingComma = "add", semicolons = "finalOptional", colLayout = "alwaysBreak", indentSize = 2 });
            check(!m2Res.Aborted && m2Res.Report.Verified && m2Res.Report.Idempotent
                && !m2Res.FormattedSql.Contains("b,", StringComparison.Ordinal)
                && m2Res.FormattedSql.Contains("  b\n-- fmt: off", StringComparison.Ordinal),
                $"PR987-R2-M2: bqTrailingComma=add suppressed before next-line fmt:off (abort={m2Res.AbortReason}, got:\n{m2Res.FormattedSql})");

            // L1: Backticked `CREATE TEMP FUNCTION \`MyFn\`(...)` registered in DeclaredTempFunctions
            var l1Res = Fmt("CREATE TEMP FUNCTION `SUM`(x INT64) AS (x + 1);\nSELECT SUM(1) FROM t;",
                options: new { fnCase = "lower", colLayout = "inline", nlAfterSelect = false });
            check(!l1Res.Aborted && l1Res.Report.Verified && l1Res.Report.Idempotent
                && l1Res.FormattedSql.Contains("SELECT SUM(1)", StringComparison.Ordinal),
                $"PR987-R2-L1: Backticked CREATE TEMP FUNCTION registers unquoted name in DeclaredTempFunctions (got:\n{l1Res.FormattedSql})");

            // L2: Layout-OFF protects non-table-qualifier `.Member` struct fields (`payload.UserId`, `o.payload.UserId`) from identCase (with metadata)
            var l2Res = Fmt("SELECT payload.UserId, o.payload.InnerField, o.FilterCol AS f FROM MyTable AS o;",
                options: new { identCase = "lower" },
                enabledClasses: new { layout = false, casing = false, normalize = false, rewrite = true },
                metadata: testCatalog);
            check(!l2Res.Aborted && l2Res.Report.Verified && l2Res.Report.Idempotent
                && l2Res.FormattedSql.Contains("payload.UserId", StringComparison.Ordinal)
                && l2Res.FormattedSql.Contains("o.payload.InnerField", StringComparison.Ordinal)
                && l2Res.FormattedSql.Contains("o.filtercol AS f", StringComparison.Ordinal),
                $"PR987-R2-L2: Layout-OFF protects non-table-qualifier & nested struct fields from identCase while casing table columns (got: {l2Res.FormattedSql})");

            // L3: Partial-indent range ending in `"\n  "` preserves its trailing newline + indent without aborting on `-- note`
            const string l3Sql = "select 1;\nselect   c from u; -- note\n  select 2;";
            var l3Res = Fmt(l3Sql, range: new FormatSqlRange(2, 1, 3, 3));
            check(!l3Res.Aborted && l3Res.Report.Verified && l3Res.Report.Idempotent
                && l3Res.FormattedSql.Contains("-- note\n  select 2;", StringComparison.Ordinal),
                $"PR987-R2-L3: Partial-indent range ending in '\\n  ' preserves newline and indent without aborting on '-- note' (abort={l3Res.AbortReason}, got:\n{l3Res.FormattedSql})");
        }

        // 26. PR #987 Round 2 Review Regressions (MF1-MF4, SF5-SF13, Nit)
        {
            // MF1 (#13): Never insert `;` next to Jinja/dbt/Dataform template tags or at end of templated models
            var dbtRefCalm = Fmt("select * from {{ ref('orders') }}", options: new { semicolons = "always", colLayout = "alwaysBreak", nlAfterSelect = true });
            var dbtIfCalm = Fmt("select a from t\n{% if var('x') %}\nwhere a = 1\n{% endif %}", options: new { semicolons = "always", colLayout = "alwaysBreak", nlAfterSelect = true });
            var dfSqlxCalm = Fmt("config { type: \"view\" }\nselect * from ${ref(\"a\")}", options: new { semicolons = "always", colLayout = "alwaysBreak", nlAfterSelect = true });
            var dbtRefStd = Fmt("select * from {{ ref('orders') }}", options: new { semicolons = "finalOptional", bqTrailingComma = "add", indentSize = 2 });
            var dbtIfStd = Fmt("select a from t\n{% if var('x') %}\nwhere a = 1\n{% endif %}", options: new { semicolons = "finalOptional", bqTrailingComma = "add", indentSize = 2 });
            var dfSqlxStd = Fmt("config { type: \"view\" }\nselect * from ${ref(\"a\")}", options: new { semicolons = "finalOptional", bqTrailingComma = "add", indentSize = 2 });
            check(!dbtRefCalm.Aborted && dbtRefCalm.Report.Verified && dbtRefCalm.Report.Idempotent
                && !dbtRefCalm.FormattedSql.Contains(';')
                && !dbtIfCalm.Aborted && dbtIfCalm.Report.Verified && dbtIfCalm.Report.Idempotent
                && !dbtIfCalm.FormattedSql.Contains(';')
                && !dfSqlxCalm.Aborted && dfSqlxCalm.Report.Verified && dfSqlxCalm.Report.Idempotent
                && !dfSqlxCalm.FormattedSql.Contains(';')
                && !dbtRefStd.Aborted && dbtRefStd.Report.Verified && !dbtRefStd.FormattedSql.Contains(';')
                && !dbtIfStd.Aborted && dbtIfStd.Report.Verified && !dbtIfStd.FormattedSql.Contains(';')
                && !dfSqlxStd.Aborted && dfSqlxStd.Report.Verified && !dfSqlxStd.FormattedSql.Contains(';'),
                $"PR987-R2-MF1: No ';' added to dbt/Jinja/Dataform templates (ref={dbtRefCalm.FormattedSql} | if={dbtIfCalm.FormattedSql} | sqlx={dfSqlxCalm.FormattedSql})");

            // MF2 (#14): Range formatting with bqTrailingComma='add' never adds comma when SELECT list continues past range
            var bqStdOpts = new { bqTrailingComma = "add", semicolons = "finalOptional", colLayout = "alwaysBreak", indentSize = 2 };
            var mf2Plus = Fmt("select a,\n  b\n  + 1 as c\nfrom t;", options: bqStdOpts, range: new FormatSqlRange(1, 1, 3, 1));
            var mf2Comma = Fmt("select a,\n  b\n  , c\nfrom t;", options: bqStdOpts, range: new FormatSqlRange(1, 1, 3, 1));
            var mf2As = Fmt("select a,\n  b\n  as x\nfrom t;", options: bqStdOpts, range: new FormatSqlRange(1, 1, 3, 1));
            var mf2CleanFrom = Fmt("select a,\n  b\nfrom t;", options: bqStdOpts, range: new FormatSqlRange(1, 1, 3, 1));
            check(!mf2Plus.Aborted && mf2Plus.Report.Verified && mf2Plus.Report.Idempotent
                && !mf2Plus.FormattedSql.Contains("b,", StringComparison.Ordinal)
                && !mf2Comma.Aborted && mf2Comma.Report.Verified && mf2Comma.Report.Idempotent
                && !mf2Comma.FormattedSql.Contains("b,", StringComparison.Ordinal)
                && !mf2As.Aborted && mf2As.Report.Verified && mf2As.Report.Idempotent
                && !mf2As.FormattedSql.Contains("b,", StringComparison.Ordinal)
                && !mf2CleanFrom.Aborted && mf2CleanFrom.Report.Verified && mf2CleanFrom.Report.Idempotent
                && mf2CleanFrom.FormattedSql.Contains("b,", StringComparison.Ordinal),
                $"PR987-R2-MF2: bqTrailingComma=add gated by range boundary (plus=\n{mf2Plus.FormattedSql}\n| comma=\n{mf2Comma.FormattedSql}\n| as=\n{mf2As.FormattedSql}\n| from=\n{mf2CleanFrom.FormattedSql})");

            // MF3 (#15, #16): Range formatting skips anchor insertion on partial predicate and skips ASC before out-of-range DESC
            var mf3WhereTrue = Fmt("select a\nfrom t\nwhere x = 1 or y = 2\n  and z = 3;",
                options: new { whereAnchor = "TRUE", whereAnchorOrPolicy = "parenthesize" },
                range: new FormatSqlRange(1, 1, 4, 1));
            var mf3Where11 = Fmt("select a\nfrom t\nwhere x = 1 or y = 2\n  and z = 3;",
                options: new { whereAnchor = "1=1", whereAnchorOrPolicy = "parenthesize" },
                range: new FormatSqlRange(1, 1, 4, 1));
            var mf3Having = Fmt("select a\nfrom t\ngroup by a\nhaving x = 1 or y = 2\n  and z = 3;",
                options: new { havingAnchor = "TRUE", whereAnchorOrPolicy = "parenthesize" },
                range: new FormatSqlRange(1, 1, 5, 1));
            var mf3Asc = Fmt("select a\nfrom t\norder by a\n  desc;",
                options: new { explicitAsc = "always" },
                range: new FormatSqlRange(1, 1, 4, 1));
            var mf3AscRiver = Fmt("select a\nfrom t\norder by a, b\n  desc;",
                options: new { explicitAsc = "always", clauseAlign = "river", commaPos = "leading", alignAs = true },
                range: new FormatSqlRange(1, 1, 4, 1));
            check(!mf3WhereTrue.Aborted && mf3WhereTrue.Report.Verified && mf3WhereTrue.Report.Idempotent
                && !mf3WhereTrue.FormattedSql.Contains("(x = 1 OR y = 2)", StringComparison.Ordinal)
                && !mf3Where11.Aborted && mf3Where11.Report.Verified && mf3Where11.Report.Idempotent
                && !mf3Where11.FormattedSql.Contains("(x = 1 OR y = 2)", StringComparison.Ordinal)
                && !mf3Having.Aborted && mf3Having.Report.Verified && mf3Having.Report.Idempotent
                && !mf3Having.FormattedSql.Contains("(x = 1 OR y = 2)", StringComparison.Ordinal)
                && !mf3Asc.Aborted && mf3Asc.Report.Verified && mf3Asc.Report.Idempotent
                && !mf3Asc.FormattedSql.Contains("a ASC", StringComparison.Ordinal)
                && !mf3AscRiver.Aborted && mf3AscRiver.Report.Verified && mf3AscRiver.Report.Idempotent
                && !mf3AscRiver.FormattedSql.Contains("b ASC", StringComparison.Ordinal),
                $"PR987-R2-MF3: Range boundary blocks partial-predicate anchor parens & out-of-range ASC (where={mf3WhereTrue.FormattedSql} | asc={mf3Asc.FormattedSql} | river={mf3AscRiver.FormattedSql})");

            // MF4 (#17): bqBackticks='always' never whole-path quotes correlated array paths (Layout ON & OFF)
            var mf4CommaOn = Fmt("select x from ds.orders o, o.line_items li;", options: new { bqBackticks = "always" });
            var mf4CommaOff = Fmt("select x from ds.orders o, o.line_items li;", options: new { bqBackticks = "always" },
                enabledClasses: new { layout = false, casing = true, normalize = true, rewrite = true });
            var mf4SubOn = Fmt("select (select sum(x) from o.items) from ds.orders o;", options: new { bqBackticks = "always" });
            var mf4SubOff = Fmt("select (select sum(x) from o.items) from ds.orders o;", options: new { bqBackticks = "always" },
                enabledClasses: new { layout = false, casing = true, normalize = true, rewrite = true });
            var mf4JoinOn = Fmt("select x from ds.t, t.arr as a cross join t.items i;", options: new { bqBackticks = "always" });
            var mf4JoinOff = Fmt("select x from ds.t, t.arr as a cross join t.items i;", options: new { bqBackticks = "always" },
                enabledClasses: new { layout = false, casing = true, normalize = true, rewrite = true });
            var mf4BareOn = Fmt("select x from t, t.arr;", options: new { bqBackticks = "always" });
            var mf4AsJoinOn = Fmt("select x from ds.o as o join o.items;", options: new { bqBackticks = "always" });
            check(!mf4CommaOn.Aborted && mf4CommaOn.Report.Verified && mf4CommaOn.FormattedSql.Contains("`ds.orders`", StringComparison.Ordinal) && !mf4CommaOn.FormattedSql.Contains("`o.line_items`", StringComparison.Ordinal)
                && !mf4CommaOff.Aborted && mf4CommaOff.Report.Verified && mf4CommaOff.FormattedSql.Contains("`ds.orders`", StringComparison.Ordinal) && !mf4CommaOff.FormattedSql.Contains("`o.line_items`", StringComparison.Ordinal)
                && !mf4SubOn.Aborted && mf4SubOn.Report.Verified && mf4SubOn.FormattedSql.Contains("`ds.orders`", StringComparison.Ordinal) && !mf4SubOn.FormattedSql.Contains("`o.items`", StringComparison.Ordinal)
                && !mf4SubOff.Aborted && mf4SubOff.Report.Verified && mf4SubOff.FormattedSql.Contains("`ds.orders`", StringComparison.Ordinal) && !mf4SubOff.FormattedSql.Contains("`o.items`", StringComparison.Ordinal)
                && !mf4JoinOn.Aborted && mf4JoinOn.Report.Verified && mf4JoinOn.FormattedSql.Contains("`ds.t`", StringComparison.Ordinal) && !mf4JoinOn.FormattedSql.Contains("`t.arr`", StringComparison.Ordinal) && !mf4JoinOn.FormattedSql.Contains("`t.items`", StringComparison.Ordinal)
                && !mf4JoinOff.Aborted && mf4JoinOff.Report.Verified && mf4JoinOff.FormattedSql.Contains("`ds.t`", StringComparison.Ordinal) && !mf4JoinOff.FormattedSql.Contains("`t.arr`", StringComparison.Ordinal) && !mf4JoinOff.FormattedSql.Contains("`t.items`", StringComparison.Ordinal)
                && !mf4BareOn.Aborted && mf4BareOn.Report.Verified && !mf4BareOn.FormattedSql.Contains("`t.arr`", StringComparison.Ordinal)
                && !mf4AsJoinOn.Aborted && mf4AsJoinOn.Report.Verified && mf4AsJoinOn.FormattedSql.Contains("`ds.o`", StringComparison.Ordinal) && !mf4AsJoinOn.FormattedSql.Contains("`o.items`", StringComparison.Ordinal),
                $"PR987-R2-MF4: Correlated array paths stay un-whole-quoted under bqBackticks=always (Layout ON & OFF) (on={mf4CommaOn.FormattedSql} | off={mf4CommaOff.FormattedSql} | sub={mf4SubOn.FormattedSql})");

            // SF5 (#18): Single-pass O(N) whereAnchor='removeExisting' verifies at 100 and 5,000 stacked anchors + allocation-ratio < 6.0
            static string BuildStackedAnchorsSql(int count)
            {
                var sb = new System.Text.StringBuilder(count * 9 + 40);
                sb.Append("SELECT x FROM t WHERE ");
                for (var i = 0; i < count; i++) sb.Append("TRUE AND ");
                sb.Append("a = 1;");
                return sb.ToString();
            }

            var anc100 = Fmt(BuildStackedAnchorsSql(100), options: new { whereAnchor = "removeExisting" });
            var anc5000 = Fmt(BuildStackedAnchorsSql(5000), options: new { whereAnchor = "removeExisting" });
            var ancSqlN = BuildStackedAnchorsSql(500);
            var ancSql4N = BuildStackedAnchorsSql(2000);
            var allocAncNStart = GC.GetAllocatedBytesForCurrentThread();
            var ancResN = Fmt(ancSqlN, options: new { whereAnchor = "removeExisting" });
            var allocAncN = GC.GetAllocatedBytesForCurrentThread() - allocAncNStart;
            var allocAnc4NStart = GC.GetAllocatedBytesForCurrentThread();
            var ancRes4N = Fmt(ancSql4N, options: new { whereAnchor = "removeExisting" });
            var allocAnc4N = GC.GetAllocatedBytesForCurrentThread() - allocAnc4NStart;
            var ancAllocRatio = allocAncN > 0 ? (double)allocAnc4N / allocAncN : 99.0;
            check(!anc100.Aborted && anc100.Report.Verified && anc100.Report.Idempotent && anc100.FormattedSql.Contains("WHERE a = 1;", StringComparison.Ordinal)
                && !anc5000.Aborted && anc5000.Report.Verified && anc5000.Report.Idempotent && anc5000.FormattedSql.Contains("WHERE a = 1;", StringComparison.Ordinal)
                && !ancResN.Aborted && !ancRes4N.Aborted && ancAllocRatio < 6.0,
                $"PR987-R2-SF5: Stacked whereAnchor=removeExisting verifies at 100 & 5,000 anchors and scales linearly (n=500: {allocAncN / 1024} KB, 4n=2000: {allocAnc4N / 1024} KB, ratio={ancAllocRatio:F2}, abort100={anc100.AbortReason}, abort5000={anc5000.AbortReason})");

            // SF6 (#19): Interior comments and Jinja {% for %} select lists stay 2nd-pass idempotent under compact and river
            var compactOpts = new
            {
                maxLineWidth = 120,
                indentSize = 2,
                colLayout = "inlineIfFits",
                cteColLayout = "inlineIfFits",
                nlAfterSelect = false,
                blankBetweenStatements = 0,
                blankBetweenCtes = 0,
                andBreakPolicy = "inlineIfFits",
                orBreakPolicy = "inlineIfFits",
                updateSetLayout = "inlineIfFits"
            };
            var riverOpts = new
            {
                clauseAlign = "river",
                commaPos = "leading",
                alignAs = true,
                alignOnEquals = true,
                alignCaseThen = true
            };
            var sf6Sub = Fmt("select a /* c1 */ . b, f /* c2 */ (1), x[ -- c3\n 0] from t", options: compactOpts);
            var sf6SubRiver = Fmt("select a /* c1 */ . b, f /* c2 */ (1), x[ -- c3\n 0] from t", options: riverOpts);
            var sf6NotLike = Fmt("select a from t where a = 1 and b = 2 and c not -- y\n like 'a%'", options: compactOpts);
            var sf6NotLikeRiver = Fmt("select a from t where a = 1 and b = 2 and c not -- y\n like 'a%'", options: riverOpts);
            const string jinjaForSql = "select\n  {% for col in cols %}\n  {{ col }} as c,\n  {% endfor %}\n  id as row_id\nfrom t";
            const string jinjaForMidSql = "select\n  a,\n  {% for col in cols %}\n  {{ col }},\n  {% endfor %}\n  b\nfrom t";
            const string jinjaForInlineSql = "select a, {% for col in cols %} {{ col }}, {% endfor %} b from t";
            var sf6JinjaCompact = Fmt(jinjaForSql, options: compactOpts);
            var sf6JinjaRiver = Fmt(jinjaForSql, options: riverOpts);
            var sf6JinjaMidCompact = Fmt(jinjaForMidSql, options: compactOpts);
            var sf6JinjaMidRiver = Fmt(jinjaForMidSql, options: riverOpts);
            var sf6JinjaInlCompact = Fmt(jinjaForInlineSql, options: compactOpts);
            var sf6JinjaInlRiver = Fmt(jinjaForInlineSql, options: riverOpts);
            check(!sf6Sub.Aborted && sf6Sub.Report.Verified && sf6Sub.Report.Idempotent
                && !sf6SubRiver.Aborted && sf6SubRiver.Report.Verified && sf6SubRiver.Report.Idempotent
                && !sf6NotLike.Aborted && sf6NotLike.Report.Verified && sf6NotLike.Report.Idempotent
                && !sf6NotLikeRiver.Aborted && sf6NotLikeRiver.Report.Verified && sf6NotLikeRiver.Report.Idempotent
                && !sf6JinjaCompact.Aborted && sf6JinjaCompact.Report.Verified && sf6JinjaCompact.Report.Idempotent
                && !sf6JinjaRiver.Aborted && sf6JinjaRiver.Report.Verified && sf6JinjaRiver.Report.Idempotent
                && !sf6JinjaMidCompact.Aborted && sf6JinjaMidCompact.Report.Verified && sf6JinjaMidCompact.Report.Idempotent
                && !sf6JinjaMidRiver.Aborted && sf6JinjaMidRiver.Report.Verified && sf6JinjaMidRiver.Report.Idempotent
                && !sf6JinjaInlCompact.Aborted && sf6JinjaInlCompact.Report.Verified && sf6JinjaInlCompact.Report.Idempotent
                && !sf6JinjaInlRiver.Aborted && sf6JinjaInlRiver.Report.Verified && sf6JinjaInlRiver.Report.Idempotent,
                $"PR987-R2-SF6: Compact & river idempotent with interior comments & Jinja for-loops (sub={sf6Sub.AbortReason}, notLike={sf6NotLike.AbortReason}, jCompact={sf6JinjaCompact.AbortReason}, jRiver={sf6JinjaRiver.AbortReason}, jMidC={sf6JinjaMidCompact.AbortReason}, jMidR={sf6JinjaMidRiver.AbortReason}, jInlC={sf6JinjaInlCompact.AbortReason}, jInlR={sf6JinjaInlRiver.AbortReason})");

            // SF7 (#20): Layout-OFF honestly reports skipped structural Normalize/Rewrite rules as requiresLayout
            var sf7Off = Fmt("select a, b from t x join u on true order by a",
                options: new
                {
                    explicitAsc = "always",
                    tableAliasAs = "always",
                    colAliasAs = "always",
                    joinInner = "explicit",
                    joinOuter = "omit",
                    bqTrailingComma = "add",
                    semicolons = "always",
                    whereAnchor = "TRUE",
                    havingAnchor = "1=1",
                    qualifyAnchor = "TRUE"
                },
                enabledClasses: new { layout = false, casing = true, normalize = true, rewrite = true });
            var sf7Inactive = sf7Off.Report.InactiveRules.Where(r => r.Reason == "requiresLayout").Select(r => r.Rule).ToHashSet(StringComparer.Ordinal);
            check(!sf7Off.Aborted && sf7Off.Report.Verified
                && sf7Off.FormattedSql == "SELECT a, b FROM t AS x JOIN u ON TRUE ORDER BY a"
                && sf7Off.Report.ChangedTokensByClass.Layout == 0
                && !sf7Inactive.Contains("tableAliasAs")
                && !sf7Inactive.Contains("colAliasAs")
                && sf7Inactive.Contains("explicitAsc")
                && sf7Inactive.Contains("joinInner")
                && sf7Inactive.Contains("joinOuter")
                && sf7Inactive.Contains("bqTrailingComma")
                && sf7Inactive.Contains("semicolons")
                && sf7Inactive.Contains("whereAnchor")
                && sf7Inactive.Contains("havingAnchor")
                && sf7Inactive.Contains("qualifyAnchor"),
                $"PR987-R2-SF7: Layout-OFF applies alias AS in-place with Layout=0 and reports remaining structural Normalize/Rewrite rules as requiresLayout (got: {sf7Off.FormattedSql} | inactive: {string.Join(", ", sf7Inactive)})");

            // SF8 (#24): commentWrapAtWidth is honestly reported as unsupportedDialect when enabled on BigQuery AST formatter
            var sf8Res = Fmt("SELECT a FROM t; -- this is a very long trailing comment exceeding forty characters",
                options: new { commentWrapAtWidth = true, maxLineWidth = 40 });
            check(!sf8Res.Aborted && sf8Res.Report.Verified
                && sf8Res.Report.InactiveRules.Any(r => r.Rule == "commentWrapAtWidth" && r.Reason == "unsupportedDialect"),
                $"PR987-R2-SF8: commentWrapAtWidth reported in inactiveRules as unsupportedDialect (got: {string.Join(", ", sf8Res.Report.InactiveRules.Select(r => $"{r.Rule}:{r.Reason}"))})");

            // SF9 (#21): Layout-OFF nested aliases and CTEs scale linearly (allocation ratio n vs 4n < 6.0)
            static string BuildNestedAliasSql(int count)
            {
                var sb = new System.Text.StringBuilder(count * 26 + 32);
                sb.Append("SELECT ");
                for (var i = 0; i < count; i++)
                {
                    if (i > 0) sb.Append(", ");
                    sb.Append($"(SELECT 1 AS z) AS a{i}");
                }
                sb.Append(" FROM t;");
                return sb.ToString();
            }
            var layoutOffClasses = new { layout = false, casing = true, normalize = true, rewrite = false };
            _ = Fmt(BuildNestedAliasSql(20), enabledClasses: layoutOffClasses);
            var aliasSqlN = BuildNestedAliasSql(500);
            var aliasSql4N = BuildNestedAliasSql(2000);
            var allocAliasNStart = GC.GetAllocatedBytesForCurrentThread();
            var aliasResN = Fmt(aliasSqlN, enabledClasses: layoutOffClasses);
            var allocAliasN = GC.GetAllocatedBytesForCurrentThread() - allocAliasNStart;
            var allocAlias4NStart = GC.GetAllocatedBytesForCurrentThread();
            var aliasRes4N = Fmt(aliasSql4N, enabledClasses: layoutOffClasses);
            var allocAlias4N = GC.GetAllocatedBytesForCurrentThread() - allocAlias4NStart;
            var aliasAllocRatio = allocAliasN > 0 ? (double)allocAlias4N / allocAliasN : 99.0;
            check(!aliasResN.Aborted && aliasResN.Report.Verified
                && !aliasRes4N.Aborted && aliasRes4N.Report.Verified
                && aliasAllocRatio < 6.0,
                $"PR987-R2-SF9: Layout-OFF nested aliases scale linearly (n=500: {allocAliasN / 1024} KB, 4n=2000: {allocAlias4N / 1024} KB, ratio={aliasAllocRatio:F2} < 6.0)");

            // SF9b: Layout-OFF nested CTEs scale linearly (allocation ratio n vs 4n < 6.0)
            static string BuildNestedCteSql(int count)
            {
                var sb = new System.Text.StringBuilder(count * 36 + 64);
                sb.Append("WITH ");
                for (var i = 0; i < count; i++)
                {
                    if (i > 0) sb.Append(", ");
                    sb.Append($"c{i} AS (WITH inner{i} AS (SELECT 1 AS v) SELECT v FROM inner{i})");
                }
                sb.Append(" SELECT * FROM c0;");
                return sb.ToString();
            }
            _ = Fmt(BuildNestedCteSql(10), enabledClasses: layoutOffClasses);
            var cteSqlN = BuildNestedCteSql(250);
            var cteSql4N = BuildNestedCteSql(1000);
            var allocCteNStart = GC.GetAllocatedBytesForCurrentThread();
            var cteResN = Fmt(cteSqlN, enabledClasses: layoutOffClasses);
            var allocCteN = GC.GetAllocatedBytesForCurrentThread() - allocCteNStart;
            var allocCte4NStart = GC.GetAllocatedBytesForCurrentThread();
            var cteRes4N = Fmt(cteSql4N, enabledClasses: layoutOffClasses);
            var allocCte4N = GC.GetAllocatedBytesForCurrentThread() - allocCte4NStart;
            var cteAllocRatio = allocCteN > 0 ? (double)allocCte4N / allocCteN : 99.0;
            check(!cteResN.Aborted && cteResN.Report.Verified
                && !cteRes4N.Aborted && cteRes4N.Report.Verified
                && cteAllocRatio < 6.0,
                $"PR987-R2-SF9b: Layout-OFF nested CTEs scale linearly (n=250: {allocCteN / 1024} KB, 4n=1000: {allocCte4N / 1024} KB, ratio={cteAllocRatio:F2} < 6.0)");

            // SF10 (#22): Deep-indent amplifying input aborts early inside Print at MaxOutputCharacters with bounded allocation
            var sbAmp = new System.Text.StringBuilder(160_000);
            sbAmp.Append("SELECT ");
            const int ampDepth = 80;
            for (var d = 0; d < ampDepth; d++) sbAmp.Append("CASE WHEN x = 1 THEN ");
            sbAmp.Append('[');
            for (var e = 0; e < 40_000; e++)
            {
                if (e > 0) sbAmp.Append(',');
                sbAmp.Append('1');
            }
            sbAmp.Append(']');
            for (var d = 0; d < ampDepth; d++) sbAmp.Append(" ELSE 0 END");
            sbAmp.Append(" FROM t;");
            var ampSql = sbAmp.ToString();
            var allocAmpStart = GC.GetAllocatedBytesForCurrentThread();
            var ampRes = Fmt(ampSql, options: new { indentSize = 8, inlineShortCase = false });
            var allocAmpBytes = GC.GetAllocatedBytesForCurrentThread() - allocAmpStart;
            check(ampRes.Aborted
                && (ampRes.AbortReason?.Contains("maximum output length", StringComparison.OrdinalIgnoreCase) ?? false)
                && allocAmpBytes < 128L * SqlFormatService.MaxOutputCharacters,
                $"PR987-R2-SF10: Amplifying deep-indent input aborts early at output cap with bounded allocation ({allocAmpBytes / (1024 * 1024)} MB, abort={ampRes.AbortReason})");

            // SF12 (#25): Ported BigQuery cases from SqlFormatCoreChecks against default SqlFormatService() (AST path)
            var bqDashProj1 = Fmt("select * from data-view.ds.t;");
            var bqDashProj2 = Fmt("select * from my-select-proj.ds.t;");
            var bqNonResCols = Fmt("select status, type, value, date, time, timestamp, count, key, options, language, format, name, data, replace, temp from my_table;",
                options: new { colLayout = "inline", nlAfterSelect = false });
            var bqLegacy = Fmt("#legacySQL\nselect a from [proj:ds.tbl];");
            check(!bqDashProj1.Aborted && bqDashProj1.Report.Verified && bqDashProj1.FormattedSql.Contains("data-view.ds.t", StringComparison.Ordinal)
                && !bqDashProj2.Aborted && bqDashProj2.Report.Verified && bqDashProj2.FormattedSql.Contains("my-select-proj.ds.t", StringComparison.Ordinal)
                && !bqNonResCols.Aborted && bqNonResCols.Report.Verified
                && bqNonResCols.FormattedSql.Contains("SELECT status, type, value, date, time, timestamp, count, key, options, language, format, name, data, replace, temp", StringComparison.Ordinal)
                && !bqLegacy.Aborted && bqLegacy.Report.Verified && bqLegacy.FormattedSql.StartsWith("#legacySQL\n", StringComparison.Ordinal),
                $"PR987-R2-SF12: Ported BigQuery production AST checks (dash1={bqDashProj1.FormattedSql} | dash2={bqDashProj2.FormattedSql} | cols={bqNonResCols.FormattedSql} | legacy={bqLegacy.FormattedSql})");

            // Nit: Multi-action ALTER TABLE (ADD COLUMN ... STRING, SET DATA TYPE STRING) & ASSERT (SELECT COUNT(*) ...)
            var nitAlterMulti = Fmt("alter table Ds.Tbl add column Language string, add column Options int64;");
            var nitAlterType = Fmt("alter table Ds.Tbl alter column c set data type string;");
            var nitAssert = Fmt("assert (select count(*) from t) > 0;");
            check(!nitAlterMulti.Aborted && nitAlterMulti.Report.Verified && nitAlterMulti.Report.Idempotent
                && nitAlterMulti.FormattedSql == "ALTER TABLE Ds.Tbl ADD COLUMN Language STRING, ADD COLUMN Options INT64;"
                && !nitAlterType.Aborted && nitAlterType.Report.Verified && nitAlterType.Report.Idempotent
                && nitAlterType.FormattedSql == "ALTER TABLE Ds.Tbl ALTER COLUMN c SET DATA TYPE STRING;"
                && !nitAssert.Aborted && nitAssert.Report.Verified && nitAssert.Report.Idempotent
                && nitAssert.FormattedSql == "ASSERT (SELECT COUNT(*) FROM t) > 0;",
                $"PR987-R2-Nit: Multi-action ALTER TABLE & ASSERT casing (multi={nitAlterMulti.FormattedSql} | type={nitAlterType.FormattedSql} | assert={nitAssert.FormattedSql})");
        }

        // 27. PR #987 Round 2 Adversarial Review Regressions (C1, H1-H3, M1-M5, L1-L3)
        {
            // C1: bqTrailingComma='remove' never drops interior commas at unclosed range end or before `-- fmt: skip`
            var c1Range = Fmt("select a,\n  b,\n  c\nfrom t;",
                options: new { bqTrailingComma = "remove", colLayout = "alwaysBreak", indentSize = 2 },
                range: new FormatSqlRange(1, 1, 3, 1));
            var c1RangeAligned = Fmt("select a as x,\n  b as yy,\n  c as z\nfrom t;",
                options: new { bqTrailingComma = "remove", colLayout = "alwaysBreak", alignAs = true, indentSize = 2 },
                range: new FormatSqlRange(1, 1, 3, 1));
            var c1Skip = Fmt("select a,\n  b,\n  -- fmt: skip\n  c\nfrom t;",
                options: new { bqTrailingComma = "remove", colLayout = "alwaysBreak", indentSize = 2 });
            check(!c1Range.Aborted && c1Range.Report.Verified && c1Range.Report.Idempotent
                && c1Range.FormattedSql.Contains("  b,\n  c", StringComparison.Ordinal)
                && !c1RangeAligned.Aborted && c1RangeAligned.Report.Verified && c1RangeAligned.Report.Idempotent
                && c1RangeAligned.FormattedSql.Contains("yy,\n  c", StringComparison.Ordinal)
                && !c1Skip.Aborted && c1Skip.Report.Verified && c1Skip.Report.Idempotent
                && c1Skip.FormattedSql.Contains("  b,\n", StringComparison.Ordinal),
                $"PR987-Adv3-C1: bqTrailingComma=remove preserves interior commas at range end & before fmt:skip (range=\n{c1Range.FormattedSql}\n| align=\n{c1RangeAligned.FormattedSql}\n| skip=\n{c1Skip.FormattedSql})");

            // H1: Non-reserved BigQuery keywords (`offset`, `update`, `return`) are valid implicit column aliases, NOT clause boundaries
            var bqStdH1 = new { bqTrailingComma = "add", semicolons = "finalOptional", colLayout = "alwaysBreak", indentSize = 2 };
            var h1Offset = Fmt("select a,\n  b\n  offset\nfrom t;", options: bqStdH1, range: new FormatSqlRange(1, 1, 3, 1));
            var h1Update = Fmt("select a,\n  b\n  update\nfrom t;", options: bqStdH1, range: new FormatSqlRange(1, 1, 3, 1));
            var h1Return = Fmt("select a,\n  b\n  return\nfrom t;", options: bqStdH1, range: new FormatSqlRange(1, 1, 3, 1));
            check(!h1Offset.Aborted && h1Offset.Report.Verified && !h1Offset.FormattedSql.Contains("b,", StringComparison.Ordinal)
                && !h1Update.Aborted && h1Update.Report.Verified && !h1Update.FormattedSql.Contains("b,", StringComparison.Ordinal)
                && !h1Return.Aborted && h1Return.Report.Verified && !h1Return.FormattedSql.Contains("b,", StringComparison.Ordinal),
                $"PR987-Adv3-H1: Non-reserved BQ keywords (offset/update/return) treated as unclosed range continuations (offset={h1Offset.FormattedSql} | upd={h1Update.FormattedSql} | ret={h1Return.FormattedSql})");

            // H2: FormatRawTokenSpan never rewrites column identifiers (`integer`, `boolean`, `date`, `string`) inside ASSERT
            var h2Assert = Fmt("assert (select count(*) from t where x = integer and not boolean and date > '2020-01-01') = 0;",
                options: new { bqTypeAliases = "canonical", typeCase = "upper", kwCase = "upper", fnCase = "upper" });
            check(!h2Assert.Aborted && h2Assert.Report.Verified && h2Assert.Report.Idempotent
                && h2Assert.FormattedSql.Contains("WHERE x = integer AND NOT boolean AND date > '2020-01-01'", StringComparison.Ordinal)
                && h2Assert.FormattedSql.Contains("SELECT COUNT(*)", StringComparison.Ordinal),
                $"PR987-Adv3-H2: ASSERT preserves column identifiers integer/boolean/date verbatim (got: {h2Assert.FormattedSql})");

            // H3: Layout-OFF flat JOIN chain scales linearly (n=500 vs 4n=2000 allocation ratio < 6.0)
            static string BuildFlatJoinChainSql(int joins)
            {
                var sb = new System.Text.StringBuilder(joins * 28 + 32);
                sb.Append("SELECT t0.id FROM ds.t0 AS t0");
                for (var i = 1; i <= joins; i++)
                    sb.Append($" JOIN ds.t{i} AS t{i} ON t{i}.id = t0.id");
                sb.Append(';');
                return sb.ToString();
            }
            var h3OffClasses = new { layout = false, casing = true, normalize = true, rewrite = false };
            _ = Fmt(BuildFlatJoinChainSql(10), options: new { bqBackticks = "always" }, enabledClasses: h3OffClasses);
            var joinSqlN = BuildFlatJoinChainSql(500);
            var joinSql4N = BuildFlatJoinChainSql(2000);
            var allocJoinNStart = GC.GetAllocatedBytesForCurrentThread();
            var joinResN = Fmt(joinSqlN, options: new { bqBackticks = "always" }, enabledClasses: h3OffClasses);
            var allocJoinN = GC.GetAllocatedBytesForCurrentThread() - allocJoinNStart;
            var allocJoin4NStart = GC.GetAllocatedBytesForCurrentThread();
            var joinRes4N = Fmt(joinSql4N, options: new { bqBackticks = "always" }, enabledClasses: h3OffClasses);
            var allocJoin4N = GC.GetAllocatedBytesForCurrentThread() - allocJoin4NStart;
            var joinAllocRatio = allocJoinN > 0 ? (double)allocJoin4N / allocJoinN : 99.0;
            check(!joinResN.Aborted && joinResN.Report.Verified
                && !joinRes4N.Aborted && joinRes4N.Report.Verified
                && joinAllocRatio < 6.0,
                $"PR987-Adv3-H3: Layout-OFF flat JOIN chain scales linearly (n=500: {allocJoinN / 1024} KB, 4n=2000: {allocJoin4N / 1024} KB, ratio={joinAllocRatio:F2} < 6.0)");

            // M1: Verifier resyncs realistic stacked whereAnchor='removeExisting' predicates (with trailing AND / 1 = 1 AND / multi-statement / no source `;` for n >= 16)
            var m1True40 = "SELECT x FROM t WHERE " + string.Concat(Enumerable.Repeat("TRUE AND ", 40)) + "a = 1 AND b = 2;";
            var m1Eq20 = "SELECT x FROM t WHERE " + string.Concat(Enumerable.Repeat("1 = 1 AND ", 20)) + "a = 1;";
            var m1Eq20NoSemi = "SELECT x FROM t WHERE " + string.Concat(Enumerable.Repeat("1 = 1 AND ", 20)) + "x = 1";
            var m1Eq100NoSemi = "SELECT x FROM t WHERE " + string.Concat(Enumerable.Repeat("1 = 1 AND ", 100)) + "x = 1";
            var m1Eq20FinalOpt = "SELECT x FROM t WHERE " + string.Concat(Enumerable.Repeat("1 = 1 AND ", 20)) + "x = 1;";
            var m1Multi = m1True40 + "\nSELECT y FROM u WHERE " + string.Concat(Enumerable.Repeat("TRUE AND ", 40)) + "c = 3 AND d = 4;";
            var m1Res1 = Fmt(m1True40, options: new { whereAnchor = "removeExisting" });
            var m1Res2 = Fmt(m1Eq20, options: new { whereAnchor = "removeExisting" });
            var m1Res3 = Fmt(m1Multi, options: new { whereAnchor = "removeExisting" });
            var m1ResNoSemi20 = Fmt(m1Eq20NoSemi, options: new { whereAnchor = "removeExisting" });
            var m1ResNoSemi100 = Fmt(m1Eq100NoSemi, options: new { whereAnchor = "removeExisting" });
            var m1ResFinalOpt = Fmt(m1Eq20FinalOpt, options: new { whereAnchor = "removeExisting", semicolons = "finalOptional" });
            check(!m1Res1.Aborted && m1Res1.Report.Verified && m1Res1.Report.Idempotent && !m1Res1.FormattedSql.Contains("TRUE", StringComparison.Ordinal)
                && !m1Res2.Aborted && m1Res2.Report.Verified && m1Res2.Report.Idempotent && !m1Res2.FormattedSql.Contains("1 = 1", StringComparison.Ordinal)
                && !m1Res3.Aborted && m1Res3.Report.Verified && m1Res3.Report.Idempotent && !m1Res3.FormattedSql.Contains("TRUE", StringComparison.Ordinal)
                && !m1ResNoSemi20.Aborted && m1ResNoSemi20.Report.Verified && m1ResNoSemi20.Report.Idempotent && m1ResNoSemi20.FormattedSql.Contains("WHERE x = 1;", StringComparison.Ordinal)
                && !m1ResNoSemi100.Aborted && m1ResNoSemi100.Report.Verified && m1ResNoSemi100.Report.Idempotent && m1ResNoSemi100.FormattedSql.Contains("WHERE x = 1;", StringComparison.Ordinal)
                && !m1ResFinalOpt.Aborted && m1ResFinalOpt.Report.Verified && m1ResFinalOpt.Report.Idempotent && m1ResFinalOpt.FormattedSql.Contains("WHERE x = 1", StringComparison.Ordinal) && !m1ResFinalOpt.FormattedSql.Contains(';'),
                $"PR987-Adv3-M1: Verifier resyncs stacked whereAnchor=removeExisting with and without source ';' (r1={m1Res1.AbortReason}, r2={m1Res2.AbortReason}, r3={m1Res3.AbortReason}, ns20={m1ResNoSemi20.AbortReason}, ns100={m1ResNoSemi100.AbortReason}, fopt={m1ResFinalOpt.AbortReason})");

            // M2: UPDATE SET ... FROM ... & Pipe `|> CROSS JOIN` / `|> AS` range-var tracking under bqBackticks='always' (Layout ON & OFF)
            const string m2UpdSql = "UPDATE ds.t SET x = (SELECT SUM(v) FROM u.items) FROM ds.u WHERE t.id = u.id;";
            const string m2PipeSql = "FROM ds.orders o |> CROSS JOIN o.items;";
            var m2UpdOn = Fmt(m2UpdSql, options: new { bqBackticks = "always" });
            var m2UpdOff = Fmt(m2UpdSql, options: new { bqBackticks = "always" }, enabledClasses: new { layout = false, casing = true, normalize = true, rewrite = true });
            var m2PipeOn = Fmt(m2PipeSql, options: new { bqBackticks = "always" });
            var m2PipeOff = Fmt(m2PipeSql, options: new { bqBackticks = "always" }, enabledClasses: new { layout = false, casing = true, normalize = true, rewrite = true });
            check(!m2UpdOn.Aborted && m2UpdOn.Report.Verified && m2UpdOn.FormattedSql.Contains("`ds.t`", StringComparison.Ordinal) && m2UpdOn.FormattedSql.Contains("`ds.u`", StringComparison.Ordinal) && !m2UpdOn.FormattedSql.Contains("`u.items`", StringComparison.Ordinal)
                && !m2UpdOff.Aborted && m2UpdOff.Report.Verified && m2UpdOff.FormattedSql.Contains("`ds.t`", StringComparison.Ordinal) && m2UpdOff.FormattedSql.Contains("`ds.u`", StringComparison.Ordinal) && !m2UpdOff.FormattedSql.Contains("`u.items`", StringComparison.Ordinal)
                && !m2PipeOn.Aborted && m2PipeOn.Report.Verified && m2PipeOn.FormattedSql.Contains("`ds.orders`", StringComparison.Ordinal) && !m2PipeOn.FormattedSql.Contains("`o.items`", StringComparison.Ordinal)
                && !m2PipeOff.Aborted && m2PipeOff.Report.Verified && m2PipeOff.FormattedSql.Contains("`ds.orders`", StringComparison.Ordinal) && !m2PipeOff.FormattedSql.Contains("`o.items`", StringComparison.Ordinal),
                $"PR987-Adv3-M2: UPDATE SET...FROM and Pipe |> CROSS JOIN protect correlated paths (Layout ON & OFF) (updOn={m2UpdOn.FormattedSql} | pipeOn={m2PipeOn.FormattedSql})");

            // M3: Range formatting on line 2 of templated dbt/Dataform documents does not append `;`
            var m3Dataform = Fmt("config { type: \"view\" }\nselect * from t", range: new FormatSqlRange(2, 1, 2, 16));
            var m3Jinja = Fmt("{% set x = 1 %}\nselect a from t", range: new FormatSqlRange(2, 1, 2, 16));
            check(!m3Dataform.Aborted && m3Dataform.Report.Verified && m3Dataform.Report.Idempotent && !m3Dataform.FormattedSql.Contains(';')
                && !m3Jinja.Aborted && m3Jinja.Report.Verified && m3Jinja.Report.Idempotent && !m3Jinja.FormattedSql.Contains(';'),
                $"PR987-Adv3-M3: Range formatting inside templated document appends no ';' (df={m3Dataform.FormattedSql} | jinja={m3Jinja.FormattedSql})");

            // M4: River + SELECT DISTINCT + standalone comment before item 0 stays 2nd-pass idempotent
            var m4River = Fmt("select distinct\n  /* col comment */\n  a as col_a,\n  long_col as col_b\nfrom t;",
                options: new { clauseAlign = "river", commaPos = "leading", alignAs = true, alignOnEquals = true, alignCaseThen = true });
            check(!m4River.Aborted && m4River.Report.Verified && m4River.Report.Idempotent
                && m4River.FormattedSql.Contains("SELECT DISTINCT\n                /* col comment */\n                a AS col_a", StringComparison.Ordinal),
                $"PR987-Adv3-M4: River SELECT DISTINCT with item-0 block comment is 2nd-pass idempotent (abort={m4River.AbortReason}, got:\n{m4River.FormattedSql})");

            // M5: explicitAsc='always' and whereAnchor='TRUE' do not insert before protected spans (`{% if %}` / `-- fmt: skip`)
            var m5Asc = Fmt("select a from t order by a {% if rev %} desc {% endif %}", options: new { explicitAsc = "always" });
            var m5Where = Fmt("select a from t where x = 1 or y = 2\n-- fmt: skip\nand z = 3;",
                options: new { whereAnchor = "TRUE", whereAnchorOrPolicy = "parenthesize" });
            check(!m5Asc.Aborted && m5Asc.Report.Verified && m5Asc.Report.Idempotent && !m5Asc.FormattedSql.Contains("ASC", StringComparison.Ordinal)
                && !m5Where.Aborted && m5Where.Report.Verified && m5Where.Report.Idempotent && !m5Where.FormattedSql.Contains("(x = 1 OR y = 2)", StringComparison.Ordinal),
                $"PR987-Adv3-M5: explicitAsc & whereAnchor guarded before protected spans (asc={m5Asc.FormattedSql} | where={m5Where.FormattedSql})");

            // L1: Layout-OFF MERGE visits merge.Source BEFORE registering source's own alias (`USING s.tbl AS s` -> `` `s.tbl` ``)
            var l1MergeOff = Fmt("MERGE ds.t AS t USING s.tbl AS s ON t.id = s.id WHEN MATCHED THEN DELETE;",
                options: new { bqBackticks = "always" },
                enabledClasses: new { layout = false, casing = true, normalize = true, rewrite = true });
            check(!l1MergeOff.Aborted && l1MergeOff.Report.Verified
                && l1MergeOff.FormattedSql.Contains("USING `s.tbl` AS s", StringComparison.Ordinal),
                $"PR987-Adv3-L1: Layout-OFF MERGE quotes USING s.tbl AS s cleanly (got: {l1MergeOff.FormattedSql})");

            // L3: SqlFormatCatalogMetadata marks duplicate (schema, name) pairs ambiguous (null)
            var dupMeta = new SqlFormatCatalogMetadata("ds", false,
            [
                new SqlFormatCatalogTable("ds", "dup", ["a"]),
                new SqlFormatCatalogTable("ds", "dup", ["b"]),
                new SqlFormatCatalogTable("ds", "uniq", ["c"])
            ]);
            check(dupMeta.FindTable("ds", "dup") is null
                && dupMeta.FindUniqueTableInDefaultSchema("dup") is null
                && dupMeta.FindTable("ds", "uniq") is { Name: "uniq" }
                && dupMeta.FindUniqueTableInDefaultSchema("uniq") is { Name: "uniq" },
                "PR987-Adv3-L3: SqlFormatCatalogMetadata marks duplicate (schema, name) ambiguous");
        }

        // 28. PR #987 Round 3 Review Regressions (MF1: range trailing whitespace, MF2: template sentinels in alias/comma position,
        //     SF1: river header + comment-insertion fuzz across every token gap × {block, line} × all built-in profiles,
        //     SF2: canonical dbt {{ config(...) }} preamble goldens, SF3: AND-in-OR trailing line comment drift & comment ordering)
        {
            // R3-MF1: BigQuery range formatting preserves mid-line trailing horizontal whitespace (verification ON & OFF)
            foreach (var verifyOn in new[] { true, false })
            {
                var beh = new { verifyFormattingOutput = verifyOn, insertFinalNewline = false };
                var r1 = Fmt("select 1; select 2;", behavior: beh, range: new FormatSqlRange(1, 1, 1, 11));
                var r2 = Fmt("select a from t where b = 1;", behavior: beh, range: new FormatSqlRange(1, 1, 1, 17));
                var r3 = Fmt("select a,b from t; -- note", behavior: beh, range: new FormatSqlRange(1, 1, 1, 20));
                var r4 = Fmt("select a from t where x = 1 or y = 2 and z = 3;", behavior: beh, range: new FormatSqlRange(1, 1, 1, 36));
                var r5 = Fmt("select a, b from t;", behavior: beh, range: new FormatSqlRange(1, 1, 1, 13));
                check(!r1.Aborted && r1.Report.Verified == verifyOn && r1.FormattedSql == "SELECT 1; select 2;"
                    && !r2.Aborted && r2.Report.Verified == verifyOn && r2.FormattedSql.EndsWith("t where b = 1;", StringComparison.Ordinal) && !r2.FormattedSql.Contains("twhere", StringComparison.Ordinal)
                    && !r3.Aborted && r3.Report.Verified == verifyOn && r3.FormattedSql.EndsWith("FROM t; -- note", StringComparison.Ordinal)
                    && !r4.Aborted && r4.Report.Verified == verifyOn && r4.FormattedSql.Contains("y = 2 and z = 3;", StringComparison.Ordinal) && !r4.FormattedSql.Contains("y =2", StringComparison.Ordinal)
                    && !r5.Aborted && r5.Report.Verified == verifyOn && r5.FormattedSql.EndsWith("b from t;", StringComparison.Ordinal) && !r5.FormattedSql.Contains("bfrom", StringComparison.Ordinal),
                    $"PR987-R3-MF1 (verify={verifyOn}): Mid-line range preserves trailing whitespace (r1={r1.FormattedSql} | r2={r2.FormattedSql} abort2={r2.AbortReason} | r3={r3.FormattedSql} | r4={r4.FormattedSql} | r5={r5.FormattedSql})");
            }

            // R3-MF2: Template sentinels in alias position never get `AS` or trailing `,` inserted (varia-calm & bigquery-standard)
            var bqStdProfileOpts = new
            {
                indentSize = 2,
                bqTrailingComma = "add",
                bqTypeAliases = "canonical",
                bqHashComments = "toDash",
                bqPipeIndent = true,
                semicolons = "finalOptional",
                tableAliasAs = "always"
            };
            var mf2Inputs = new[]
            {
                "select a {{ extra_cols() }} from t",
                "select a from t {{ limit_clause() }}",
                "select 1\n{{ config(materialized='view') }}"
            };
            foreach (var (profileName, opts) in new (string, object?)[] { ("varia-calm", null), ("bigquery-standard", bqStdProfileOpts) })
            {
                foreach (var sql in mf2Inputs)
                {
                    var res = Fmt(sql, options: opts);
                    check(!res.Aborted && res.Report.Verified && res.Report.Idempotent
                        && !res.FormattedSql.Contains("AS {{", StringComparison.OrdinalIgnoreCase)
                        && !res.FormattedSql.Contains("}},", StringComparison.Ordinal)
                        && !res.FormattedSql.Contains(';'),
                        $"PR987-R3-MF2 ({profileName}): Template sentinel never gets AS or trailing comma (in={sql.Replace("\n", "\\n")} -> out={res.FormattedSql.Replace("\n", "\\n")}, abort={res.AbortReason})");
                }
            }

            // R3-SF2: Canonical dbt model shape `{{ config(materialized='table') }}` formats cleanly under varia-calm & bigquery-standard
            const string dbtSimple = "{{ config(materialized='table') }}\nselect a, b from {{ ref('orders') }}";
            const string dbtBlank = "{{ config(materialized='table') }}\n\nselect a, b from {{ ref('orders') }}";
            const string dbtWith = "{{ config(materialized='table') }}\nwith cte as (select a, b from {{ ref('orders') }})\nselect a, b from cte";
            const string dbtMulti = "{{ config(materialized='table') }}\nselect a, b from {{ ref('orders') }};\nselect c from {{ ref('users') }}";

            var dbtSimpleCalm = Fmt(dbtSimple);
            var dbtSimpleStd = Fmt(dbtSimple, options: bqStdProfileOpts);
            var dbtBlankCalm = Fmt(dbtBlank);
            var dbtBlankStd = Fmt(dbtBlank, options: bqStdProfileOpts);
            var dbtWithCalm = Fmt(dbtWith);
            var dbtWithStd = Fmt(dbtWith, options: bqStdProfileOpts);
            var dbtMultiCalm = Fmt(dbtMulti);
            var dbtMultiStd = Fmt(dbtMulti, options: bqStdProfileOpts);

            check(!dbtSimpleCalm.Aborted && dbtSimpleCalm.Report.Verified && dbtSimpleCalm.Report.Idempotent && dbtSimpleCalm.Report.SkippedSpans.Count == 0
                && dbtSimpleCalm.FormattedSql == "{{ config(materialized='table') }}\nSELECT\n    a,\n    b\nFROM {{ ref('orders') }}"
                && !dbtSimpleStd.Aborted && dbtSimpleStd.Report.Verified && dbtSimpleStd.Report.Idempotent && dbtSimpleStd.Report.SkippedSpans.Count == 0
                && dbtSimpleStd.FormattedSql == "{{ config(materialized='table') }}\nSELECT\n  a,\n  b,\nFROM {{ ref('orders') }}"
                && !dbtBlankCalm.Aborted && dbtBlankCalm.Report.Verified && dbtBlankCalm.Report.Idempotent && dbtBlankCalm.Report.SkippedSpans.Count == 0
                && dbtBlankCalm.FormattedSql == "{{ config(materialized='table') }}\n\nSELECT\n    a,\n    b\nFROM {{ ref('orders') }}"
                && !dbtBlankStd.Aborted && dbtBlankStd.Report.Verified && dbtBlankStd.Report.Idempotent && dbtBlankStd.Report.SkippedSpans.Count == 0
                && dbtBlankStd.FormattedSql == "{{ config(materialized='table') }}\n\nSELECT\n  a,\n  b,\nFROM {{ ref('orders') }}"
                && !dbtWithCalm.Aborted && dbtWithCalm.Report.Verified && dbtWithCalm.Report.Idempotent && dbtWithCalm.Report.SkippedSpans.Count == 0
                && dbtWithCalm.FormattedSql.StartsWith("{{ config(materialized='table') }}\nWITH cte AS (", StringComparison.Ordinal)
                && !dbtWithStd.Aborted && dbtWithStd.Report.Verified && dbtWithStd.Report.Idempotent && dbtWithStd.Report.SkippedSpans.Count == 0
                && dbtWithStd.FormattedSql.StartsWith("{{ config(materialized='table') }}\nWITH cte AS (", StringComparison.Ordinal)
                && !dbtMultiCalm.Aborted && dbtMultiCalm.Report.Verified && dbtMultiCalm.Report.Idempotent && dbtMultiCalm.Report.SkippedSpans.Count == 0
                && dbtMultiCalm.FormattedSql == "{{ config(materialized='table') }}\nSELECT\n    a,\n    b\nFROM {{ ref('orders') }};\n\nSELECT\n    c\nFROM {{ ref('users') }}"
                && !dbtMultiStd.Aborted && dbtMultiStd.Report.Verified && dbtMultiStd.Report.Idempotent && dbtMultiStd.Report.SkippedSpans.Count == 0
                && dbtMultiStd.FormattedSql == "{{ config(materialized='table') }}\nSELECT\n  a,\n  b,\nFROM {{ ref('orders') }};\n\nSELECT\n  c,\nFROM {{ ref('users') }}",
                $"PR987-R3-SF2: Canonical dbt {{ config(...) }} models format cleanly under varia-calm & bigquery-standard (simpleCalm=\n{dbtSimpleCalm.FormattedSql}\n| simpleStd=\n{dbtSimpleStd.FormattedSql}\n| multiCalm=\n{dbtMultiCalm.FormattedSql})");

            // R3-SF3: Trailing line comment in AND chain inside OR stays on its predicate and never reorders comments
            var sf3Drift = Fmt("select a from t where a = 1 -- about a\n and b = 2\n or c = 3");
            var sf3Order = Fmt("select a from t where a = 1 -- one\n and b = 2 /* two */\n or c = 3");
            var idxAboutA = sf3Drift.FormattedSql.IndexOf("-- about a", StringComparison.Ordinal);
            var idxAndB = sf3Drift.FormattedSql.IndexOf("AND b = 2", StringComparison.Ordinal);
            var idxOne = sf3Order.FormattedSql.IndexOf("-- one", StringComparison.Ordinal);
            var idxTwo = sf3Order.FormattedSql.IndexOf("/* two */", StringComparison.Ordinal);
            check(!sf3Drift.Aborted && sf3Drift.Report.Verified && sf3Drift.Report.Idempotent
                && idxAboutA > 0 && idxAndB > idxAboutA
                && !sf3Order.Aborted && sf3Order.Report.Verified && sf3Order.Report.Idempotent
                && idxOne > 0 && idxTwo > idxOne,
                $"PR987-R3-SF3: Trailing line comment stays on a = 1 before AND b = 2 and never reorders comments (drift=\n{sf3Drift.FormattedSql}\n| order=\n{sf3Order.FormattedSql})");

            // R3-SF1a: River SELECT DISTINCT AS STRUCT header comments (line & block) stay idempotent and keep FROM aligned (never col 29)
            var riverProfileOpts = new
            {
                clauseAlign = "river",
                commaPos = "leading",
                alignAs = true,
                alignOnEquals = true,
                alignCaseThen = true
            };
            var sf1River1 = Fmt("select distinct -- c\n as struct a, b from t", options: riverProfileOpts);
            var sf1River2 = Fmt("select distinct as -- c\n struct a, b from t", options: riverProfileOpts);
            var sf1RiverBlk = Fmt("select distinct /* c */ as struct a, b from t", options: riverProfileOpts);
            var blkFromLine = sf1RiverBlk.FormattedSql.Split('\n').FirstOrDefault(l => l.Contains("FROM t", StringComparison.Ordinal)) ?? "";
            var blkFromCol = blkFromLine.IndexOf("FROM", StringComparison.Ordinal);
            check(!sf1River1.Aborted && sf1River1.Report.Verified && sf1River1.Report.Idempotent
                && !sf1River2.Aborted && sf1River2.Report.Verified && sf1River2.Report.Idempotent
                && !sf1RiverBlk.Aborted && sf1RiverBlk.Report.Verified && sf1RiverBlk.Report.Idempotent
                && blkFromCol is >= 0 and <= 6,
                $"PR987-R3-SF1a: River SELECT DISTINCT AS STRUCT comments idempotent and FROM stays aligned at col {blkFromCol} (r1={sf1River1.AbortReason}, r2={sf1River2.AbortReason}, blk=\n{sf1RiverBlk.FormattedSql})");

            // R3-SF1b: Deterministic comment-insertion fuzz sweep: EVERY token gap × {block, line} × ALL 6 built-in profiles
            var fuzzProfiles = new (string Name, object? Options, object? Classes)[]
            {
                ("varia-calm", null, null),
                ("strict-sql-server", new { tableAliasAs = "always", joinOuter = "explicit" }, null),
                ("river", riverProfileOpts, null),
                ("compact", new
                {
                    maxLineWidth = 120,
                    indentSize = 2,
                    colLayout = "inlineIfFits",
                    cteColLayout = "inlineIfFits",
                    nlAfterSelect = false,
                    blankBetweenStatements = 0,
                    blankBetweenCtes = 0,
                    andBreakPolicy = "inlineIfFits",
                    orBreakPolicy = "inlineIfFits",
                    updateSetLayout = "inlineIfFits",
                    bqPipeLayout = "inlineIfFits"
                }, null),
                ("casing-only", null, new { layout = false, casing = true, normalize = false, rewrite = false }),
                ("bigquery-standard", bqStdProfileOpts, null)
            };
            var fuzzCorpus = new[]
            {
                "select a from t order by a desc limit 10",
                "select a from t join u on t.id = u.id",
                "from t |> aggregate count(*) as n group by b",
                "select a from t qualify row_number() over (partition by b order by c desc) = 1",
                "update t set b = a + 1 where id = 2",
                "update t u set x = 1 where y = 2",
                "create table ds.t (a int64, b string)",
                "select distinct as struct a, b from t",
                "with c as (select a as x, b as y from t where a = 1 and b = 2) select x from c",
                "insert into ds.t (a, b) values (1, 2), (3, 4)",
                "merge ds.t as t using ds.s as s on t.id = s.id when matched then update set a = s.a when not matched then insert (id, a) values (s.id, s.a)",
                "select case when a = 1 then 'x' else 'z' end as tier from t where a in (1, 2, 3)",
                "select * except (secret) replace (a + 1 as a) from ds.t left outer join ds.u using (id) group by a having count(*) > 1",
                "declare x array<struct<a int64, b string>> default []; set x = [struct(1, 'a')];",
                "begin if x > 0 then select 1; else select 2; end if; end;",
                "select a, b from t where a = 1 and b = 2 or c = 3",
                "select a from t where c not like 'a%'"
            };
            var fuzzRuns = 0;
            var fuzzFailures = new List<string>();
            foreach (var baseSql in fuzzCorpus)
            {
                var toks = SqlFormatLexer.Tokenize(baseSql, SqlFormatDialect.BigQuery);
                var sigOffsets = new List<int>();
                for (var tIdx = 0; tIdx < toks.Count; tIdx++)
                {
                    if (!toks[tIdx].IsTrivia && !toks[tIdx].IsComment)
                        sigOffsets.Add(toks[tIdx].Start + toks[tIdx].Length);
                }
                // Insert comment in every gap between consecutive significant tokens (excluding splitting `t.id`? Include all gaps!)
                for (var g = 0; g < sigOffsets.Count - 1; g++)
                {
                    var insertAt = sigOffsets[g];
                    foreach (var (cmtKind, cmtText) in new[] { ("block", " /* c */ "), ("line", " -- c\n ") })
                    {
                        var mutated = baseSql.Insert(insertAt, cmtText);
                        foreach (var (profName, profOpts, profClasses) in fuzzProfiles)
                        {
                            fuzzRuns++;
                            var res = Fmt(mutated, options: profOpts, enabledClasses: profClasses);
                            if (res.Aborted || !res.Report.Verified || !res.Report.Idempotent)
                            {
                                if (fuzzFailures.Count < 8)
                                    fuzzFailures.Add($"[{profName}/{cmtKind}] {mutated.Replace("\n", "\\n")} -> {res.AbortReason}");
                            }
                        }
                    }
                }
            }
            check(fuzzFailures.Count == 0 && fuzzRuns > 1000,
                $"PR987-R3-SF1b: Comment-insertion fuzz sweep ({fuzzRuns} runs across every token gap × block/line × all 6 built-in profiles) has ZERO aborts (failures={fuzzFailures.Count}: {string.Join(" | ", fuzzFailures)})");

            // Stack Adv H2: UPDATE implicit table alias separated by line comment under bigquery-standard (`tableAliasAs='always'`)
            var h2BqUpd = Fmt("UPDATE t -- c\n u SET x = 1 WHERE y = 2", options: bqStdProfileOpts);
            check(!h2BqUpd.Aborted && h2BqUpd.Report.Verified && h2BqUpd.Report.Idempotent
                && h2BqUpd.FormattedSql.Contains("UPDATE t  -- c\nAS u", StringComparison.Ordinal),
                $"Stack-Adv-H2: BigQuery UPDATE t -- c\\n u inserts AS cleanly and stays idempotent (abort={h2BqUpd.AbortReason}, got:\n{h2BqUpd.FormattedSql})");

            // Stack Adv M1: DML target table template sentinels must never receive `AS` under `tableAliasAs='always'`
            var m1Del = Fmt("DELETE FROM t {{ extra_filter() }}", options: bqStdProfileOpts);
            var m1Upd = Fmt("UPDATE t {{ macro() }} SET a = 1 WHERE b = 2", options: bqStdProfileOpts);
            check(!m1Del.Aborted && m1Del.Report.Verified && m1Del.Report.Idempotent
                && !m1Del.FormattedSql.Contains("AS {{", StringComparison.Ordinal)
                && !m1Upd.Aborted && m1Upd.Report.Verified && m1Upd.Report.Idempotent
                && !m1Upd.FormattedSql.Contains("AS {{", StringComparison.Ordinal),
                $"Stack-Adv-M1: DML template sentinels never receive AS under tableAliasAs='always' (del={m1Del.FormattedSql} | upd={m1Upd.FormattedSql})");

            // Stack Adv M2: `SELECT 1;\n{{ post_hook() }}` under `semicolons='finalOptional'` preserves `;` before `_JE_` sentinel
            var m2PostHook = Fmt("SELECT 1;\n{{ post_hook() }}", options: bqStdProfileOpts);
            check(!m2PostHook.Aborted && m2PostHook.Report.Verified && m2PostHook.Report.Idempotent
                && m2PostHook.FormattedSql.Contains("SELECT 1;", StringComparison.Ordinal)
                && m2PostHook.FormattedSql.Contains("{{ post_hook() }}", StringComparison.Ordinal),
                $"Stack-Adv-M2: semicolons='finalOptional' preserves `;` before trailing `{{ post_hook() }}` sentinel (abort={m2PostHook.AbortReason}, got:\n{m2PostHook.FormattedSql})");

            // ── Round 4 Review Regressions (SF1, SF3, Nit 2, Nit 3) ──

            // R4-SF1: Jinja leading-comma loops, dbt for-loop, inline `{% if %}` items, and `AND`/`OR` around `{% if %}`
            // across varia-calm, bigquery-standard, strict-sql-server, and river — with verification ON and OFF!
            const string r4JinjaForLoop = "select a\n{% for c in cols %}\n, {{ c }}\n{% endfor %}\nfrom t";
            const string r4DbtForLoop = "select\n  id\n  {%- for c in cols %}\n  , sum({{ c }}) as {{ c }}_total\n  {%- endfor %}\nfrom t";
            const string r4InlineIfComma = "select a, b\n{% if x %}, c{% endif %}\nfrom t";
            const string r4OrAndIf = "select a from t\nwhere a = 1 or b = 2\n{% if x %}\nand c = 3\n{% endif %}";
            const string r4AndAfterIf = "select a from t\nwhere a = 1\n{% if x %}\nand b = 2\n{% endif %}";

            var r4Profiles = new (string Name, object? Options)[]
            {
                ("varia-calm", null),
                ("bigquery-standard", bqStdProfileOpts),
                ("strict-sql-server", new { tableAliasAs = "always", joinOuter = "explicit", colLayout = "alwaysBreak", commaPos = "trailing" }),
                ("river", riverProfileOpts),
                ("bool-after", new { boolPos = "after", andBreakPolicy = "alwaysBreak" })
            };

            var r4Sf1Failures = new List<string>();
            foreach (var (profName, profOpts) in r4Profiles)
            {
                foreach (var verifyOn in new[] { true, false })
                {
                    var beh = new { verifyFormattingOutput = verifyOn, insertFinalNewline = false };

                    // 1. Jinja for-loop leading comma: comma MUST stay AFTER `{% for c in cols %}` and BEFORE `{{ c }}`!
                    var rFor = Fmt(r4JinjaForLoop, options: profOpts, behavior: beh);
                    var iFor = rFor.FormattedSql.IndexOf("{% for c in cols %}", StringComparison.Ordinal);
                    var iComma1 = rFor.FormattedSql.IndexOf(',', Math.Max(0, iFor));
                    var iVar = rFor.FormattedSql.IndexOf("{{ c }}", StringComparison.Ordinal);
                    var iEndFor = rFor.FormattedSql.IndexOf("{% endfor %}", StringComparison.Ordinal);
                    var commaBeforeFor = iFor > 0 && rFor.FormattedSql[..iFor].Contains(',');
                    if (rFor.Aborted || (verifyOn && (!rFor.Report.Verified || !rFor.Report.Idempotent))
                        || commaBeforeFor || iFor < 0 || iComma1 <= iFor || iVar <= iComma1 || iEndFor <= iVar)
                    {
                        r4Sf1Failures.Add($"forLoop[{profName}/v={verifyOn}]: abort={rFor.AbortReason} out={rFor.FormattedSql.Replace("\n", "\\n")}");
                    }

                    // 2. dbt for-loop leading comma with alias: comma MUST stay inside `{%- for %}` before `SUM({{ c }})`!
                    var rDbt = Fmt(r4DbtForLoop, options: profOpts, behavior: beh);
                    var iDbtFor = rDbt.FormattedSql.IndexOf("{%- for c in cols %}", StringComparison.Ordinal);
                    var iDbtComma = rDbt.FormattedSql.IndexOf(',', Math.Max(0, iDbtFor));
                    var iDbtSum = rDbt.FormattedSql.IndexOf("SUM({{ c }})", StringComparison.Ordinal);
                    var iDbtEnd = rDbt.FormattedSql.IndexOf("{%- endfor %}", StringComparison.Ordinal);
                    var dbtCommaBeforeFor = iDbtFor > 0 && rDbt.FormattedSql[..iDbtFor].Contains(',');
                    if (rDbt.Aborted || (verifyOn && (!rDbt.Report.Verified || !rDbt.Report.Idempotent))
                        || dbtCommaBeforeFor || iDbtFor < 0 || iDbtComma <= iDbtFor || iDbtSum <= iDbtComma || iDbtEnd <= iDbtSum)
                    {
                        r4Sf1Failures.Add($"dbtForLoop[{profName}/v={verifyOn}]: abort={rDbt.AbortReason} out={rDbt.FormattedSql.Replace("\n", "\\n")}");
                    }

                    // 3. Inline `{% if x %}, c{% endif %}`: comma MUST stay AFTER `{% if x %}` and BEFORE `c` and `{% endif %}`!
                    var rIf = Fmt(r4InlineIfComma, options: profOpts, behavior: beh);
                    var iIf = rIf.FormattedSql.IndexOf("{% if x %}", StringComparison.Ordinal);
                    var iIfComma = rIf.FormattedSql.IndexOf(',', Math.Max(0, iIf));
                    var iIfC = rIf.FormattedSql.IndexOf('c', Math.Max(0, iIfComma));
                    var iEndIf = rIf.FormattedSql.IndexOf("{% endif %}", StringComparison.Ordinal);
                    if (rIf.Aborted || (verifyOn && (!rIf.Report.Verified || !rIf.Report.Idempotent))
                        || iIf < 0 || iIfComma <= iIf || iIfC <= iIfComma || iEndIf <= iIfC)
                    {
                        r4Sf1Failures.Add($"inlineIfComma[{profName}/v={verifyOn}]: abort={rIf.AbortReason} out={rIf.FormattedSql.Replace("\n", "\\n")}");
                    }

                    // 4. `where a = 1 or b = 2\n{% if x %}\nand c = 3\n{% endif %}`: AND MUST stay AFTER `{% if x %}` and BEFORE `c = 3` and `{% endif %}`!
                    var rOrAnd = Fmt(r4OrAndIf, options: profOpts, behavior: beh);
                    var iIf2 = rOrAnd.FormattedSql.IndexOf("{% if x %}", StringComparison.Ordinal);
                    var iAnd = rOrAnd.FormattedSql.IndexOf("AND c = 3", StringComparison.Ordinal);
                    var iEndIf2 = rOrAnd.FormattedSql.IndexOf("{% endif %}", StringComparison.Ordinal);
                    if (rOrAnd.Aborted || (verifyOn && (!rOrAnd.Report.Verified || !rOrAnd.Report.Idempotent))
                        || iIf2 < 0 || iAnd <= iIf2 || iEndIf2 <= iAnd)
                    {
                        r4Sf1Failures.Add($"orAndIf[{profName}/v={verifyOn}]: abort={rOrAnd.AbortReason} out={rOrAnd.FormattedSql.Replace("\n", "\\n")}");
                    }

                    // 5. Homogeneous AND chain with `{% if x %}\nand b = 2\n{% endif %}` (including `boolPos: "after"`): AND MUST stay AFTER `{% if x %}`!
                    var rAndAfter = Fmt(r4AndAfterIf, options: profOpts, behavior: beh);
                    var iIf3 = rAndAfter.FormattedSql.IndexOf("{% if x %}", StringComparison.Ordinal);
                    var iAnd3 = rAndAfter.FormattedSql.IndexOf("AND", Math.Max(0, iIf3), StringComparison.Ordinal);
                    var iEndIf3 = rAndAfter.FormattedSql.IndexOf("{% endif %}", StringComparison.Ordinal);
                    if (rAndAfter.Aborted || (verifyOn && (!rAndAfter.Report.Verified || !rAndAfter.Report.Idempotent))
                        || iIf3 < 0 || iAnd3 <= iIf3 || iEndIf3 <= iAnd3)
                    {
                        r4Sf1Failures.Add($"andAfterIf[{profName}/v={verifyOn}]: abort={rAndAfter.AbortReason} out={rAndAfter.FormattedSql.Replace("\n", "\\n")}");
                    }
                }
            }
            check(r4Sf1Failures.Count == 0,
                $"PR987-R4-SF1: Jinja leading-comma loops, dbt loop, inline if-comma, and OR/AND if-block preserve sentinel/comma/AND order with verify ON & OFF across all profiles (failures={r4Sf1Failures.Count}: {string.Join(" | ", r4Sf1Failures.Take(4))})");

            // R4-SF3: Per-statement verification fallback for BigQuery (multi-statement script where 1 of 4 statements fails
            // verification — tested for BOTH token mismatch AND 2nd-pass idempotence failure — leaves sibling 3 statements formatted!)
            const string r4MultiStmt = "select 1;\nselect x from y where z = 1;\nselect a, b from t;\nselect 2;";
            var r4TokenMismatchSvc = new SqlFormatService([
                new BigQueryFormatter((stmt, idx) => idx == 2 ? Doc.Text("SELECT a FROM t;") : null)
            ]);
            var r4TokenFallback = r4TokenMismatchSvc.Format(new FormatSqlArgs(
                Sql: r4MultiStmt,
                Dialect: Providers.BigQuery,
                Behavior: JsonSerializer.SerializeToElement(new { verifyFormattingOutput = true, insertFinalNewline = false }, WireJson)));
            var toggleFlip = 0;
            var r4IdempMismatchSvc = new SqlFormatService([
                new BigQueryFormatter((stmt, idx) =>
                {
                    if (idx != 2) return null;
                    return (Interlocked.Increment(ref toggleFlip) & 1) == 1
                        ? Doc.Text("SELECT a, b FROM t;")
                        : Doc.Text("SELECT\n    a,\n    b\nFROM t;");
                })
            ]);
            var r4IdempFallback = r4IdempMismatchSvc.Format(new FormatSqlArgs(
                Sql: r4MultiStmt,
                Dialect: Providers.BigQuery,
                Behavior: JsonSerializer.SerializeToElement(new { verifyFormattingOutput = true, insertFinalNewline = false }, WireJson)));
            check(!r4TokenFallback.Aborted && r4TokenFallback.Report.Verified && r4TokenFallback.Report.Idempotent
                && r4TokenFallback.Report.SkippedSpans.Count == 1
                && r4TokenFallback.FormattedSql.Contains("SELECT 1;", StringComparison.Ordinal)
                && r4TokenFallback.FormattedSql.Contains("SELECT\n    x\nFROM y\nWHERE z = 1;", StringComparison.Ordinal)
                && r4TokenFallback.FormattedSql.Contains("select a, b from t;", StringComparison.Ordinal)
                && r4TokenFallback.FormattedSql.Contains("SELECT 2;", StringComparison.Ordinal)
                && !r4IdempFallback.Aborted && r4IdempFallback.Report.Verified && r4IdempFallback.Report.Idempotent
                && r4IdempFallback.Report.SkippedSpans.Count == 1
                && r4IdempFallback.FormattedSql.Contains("SELECT 1;", StringComparison.Ordinal)
                && r4IdempFallback.FormattedSql.Contains("SELECT\n    x\nFROM y\nWHERE z = 1;", StringComparison.Ordinal)
                && r4IdempFallback.FormattedSql.Contains("select a, b from t;", StringComparison.Ordinal)
                && r4IdempFallback.FormattedSql.Contains("SELECT 2;", StringComparison.Ordinal),
                $"PR987-R4-SF3: BigQuery per-statement verification fallback recovers multi-statement scripts on token mismatch and 2nd-pass idempotence failure (tokAbort={r4TokenFallback.AbortReason}, idempAbort={r4IdempFallback.AbortReason}, tokOut=\n{r4TokenFallback.FormattedSql}\n| idempOut=\n{r4IdempFallback.FormattedSql})");

            // R4-Nit2: Inline Jinja comment `{# note #}` followed by code verifies cleanly under varia-calm, bigquery-standard, and casingOnly
            const string r4InlineJinjaComment = "select a {# note #} from t";
            var r4JcCalm = Fmt(r4InlineJinjaComment);
            var r4JcStd = Fmt(r4InlineJinjaComment, options: bqStdProfileOpts);
            var r4JcCase = Fmt(r4InlineJinjaComment, enabledClasses: new { layout = false, casing = true, normalize = false, rewrite = false });
            check(!r4JcCalm.Aborted && r4JcCalm.Report.Verified && r4JcCalm.Report.Idempotent
                && r4JcCalm.FormattedSql.Contains("{# note #}", StringComparison.Ordinal)
                && r4JcCalm.FormattedSql.Contains("FROM t", StringComparison.Ordinal)
                && !r4JcStd.Aborted && r4JcStd.Report.Verified && r4JcStd.Report.Idempotent
                && r4JcStd.FormattedSql.Contains("{# note #}", StringComparison.Ordinal)
                && r4JcStd.FormattedSql.Contains("FROM t", StringComparison.Ordinal)
                && !r4JcCase.Aborted && r4JcCase.Report.Verified && r4JcCase.Report.Idempotent
                && r4JcCase.FormattedSql == "SELECT a {# note #} FROM t",
                $"PR987-R4-Nit2: Inline `{{# note #}}` before code verifies cleanly under varia-calm, bigquery-standard, and casingOnly (calm={r4JcCalm.AbortReason}|{r4JcCalm.FormattedSql}, std={r4JcStd.AbortReason}|{r4JcStd.FormattedSql}, case={r4JcCase.AbortReason}|{r4JcCase.FormattedSql})");

            // R4-Nit3: Single-line range with no internal line break in a CRLF document emits CRLF (not LF) for both BigQuery and T-SQL
            const string r4CrlfDoc = "select 1;\r\nselect a, b from ds.t where x = 1;\r\nselect 2;\r\n";
            var r4CrlfBq = Fmt(
                r4CrlfDoc,
                options: new { colLayout = "alwaysBreak", shortStatementInline = "never" },
                behavior: new { lineEndings = "preserve", verifyFormattingOutput = true, insertFinalNewline = false },
                range: new FormatSqlRange(2, 1, 2, 35));
            var r4CrlfTsql = new SqlFormatService().Format(new FormatSqlArgs(
                Sql: r4CrlfDoc,
                Dialect: Providers.SqlServer,
                Range: new FormatSqlRange(2, 1, 2, 35),
                Options: JsonSerializer.SerializeToElement(new { colLayout = "alwaysBreak", shortStatementInline = "never" }, WireJson),
                Behavior: JsonSerializer.SerializeToElement(new { lineEndings = "preserve", verifyFormattingOutput = true, insertFinalNewline = false }, WireJson)));
            static bool HasBareLf(string s)
            {
                for (var k = 0; k < s.Length; k++)
                {
                    if (s[k] == '\n' && (k == 0 || s[k - 1] != '\r')) return true;
                }
                return false;
            }
            check(!r4CrlfBq.Aborted && r4CrlfBq.Report.Verified && r4CrlfBq.Report.Idempotent
                && r4CrlfBq.Changed && !HasBareLf(r4CrlfBq.FormattedSql)
                && r4CrlfBq.FormattedSql.Contains("\r\nFROM ds.t\r\nWHERE x = 1;", StringComparison.Ordinal)
                && !r4CrlfTsql.Aborted && r4CrlfTsql.Report.Verified && r4CrlfTsql.Report.Idempotent
                && r4CrlfTsql.Changed && !HasBareLf(r4CrlfTsql.FormattedSql)
                && r4CrlfTsql.FormattedSql.Contains("\r\nFROM ds.t", StringComparison.Ordinal),
                $"PR987-R4-Nit3: Single-line range in CRLF document preserves CRLF for both BigQuery and T-SQL (bqBareLf={HasBareLf(r4CrlfBq.FormattedSql)}, tsqlBareLf={HasBareLf(r4CrlfTsql.FormattedSql)}, bq={r4CrlfBq.FormattedSql.Replace("\r\n", "\\r\\n").Replace("\n", "\\n")})");

            // R4-Adv-M1 & L1: Per-statement verification fallback preserves script-level template sentinels,
            // trailing protected-span boundary (`-- fmt: off`), and `startsAfterCode` on non-first statements
            const string advFmtOffScript = "select a, b from t;\nselect 2;\n-- fmt: off\nselect 3;\n-- fmt: on";
            var advFmtOffSvc = new SqlFormatService([
                new BigQueryFormatter((stmt, idx) => idx == 0 ? Doc.Text("SELECT a FROM t;") : null)
            ]);
            var advFmtOffRes = advFmtOffSvc.Format(new FormatSqlArgs(
                Sql: advFmtOffScript,
                Dialect: Providers.BigQuery,
                Options: JsonSerializer.SerializeToElement(new { semicolons = "finalOptional" }, WireJson),
                Behavior: JsonSerializer.SerializeToElement(new { verifyFormattingOutput = true, insertFinalNewline = false }, WireJson)));

            const string advDbtScript = "{{ config(materialized='table') }}\nselect 1;\nselect a, b from t;\nselect 2";
            var advDbtSvc = new SqlFormatService([
                new BigQueryFormatter((stmt, idx) => idx == 1 ? Doc.Text("SELECT a FROM t;") : null)
            ]);
            var advDbtRes = advDbtSvc.Format(new FormatSqlArgs(
                Sql: advDbtScript,
                Dialect: Providers.BigQuery,
                Options: JsonSerializer.SerializeToElement(new { semicolons = "always" }, WireJson),
                Behavior: JsonSerializer.SerializeToElement(new { verifyFormattingOutput = true, insertFinalNewline = false }, WireJson)));

            // Low check: non-first statement beginning with `#standardSQL` under `bqHashComments: '--'` must re-mask
            // with `startsAfterCode: true` in isolated Pass 2 so it matches Pass 1 instead of masking as `BQD` and rolling back!
            const string advAfterCodeScript = "select a, b from t;\n#standardSQL\nselect 2;";
            var advAfterCodeSvc = new SqlFormatService([
                new BigQueryFormatter((stmt, idx) => idx == 0 ? Doc.Text("SELECT a FROM t;") : null)
            ]);
            var advAfterCodeRes = advAfterCodeSvc.Format(new FormatSqlArgs(
                Sql: advAfterCodeScript,
                Dialect: Providers.BigQuery,
                Options: JsonSerializer.SerializeToElement(new { bqHashComments = "toDash" }, WireJson),
                Behavior: JsonSerializer.SerializeToElement(new { verifyFormattingOutput = true, insertFinalNewline = false }, WireJson)));

            const string advTrailingMirror = "select a,\n{% if x %}b,{% endif %}\nc from t";
            var advMirrorVerifyOn = Fmt(advTrailingMirror, options: new { commaPos = "leading", colLayout = "alwaysBreak" });
            var advMirrorVerifyOff = Fmt(advTrailingMirror,
                options: new { commaPos = "leading", colLayout = "alwaysBreak" },
                behavior: new { verifyFormattingOutput = false, insertFinalNewline = false });
            var mirIfOn = advMirrorVerifyOn.FormattedSql.IndexOf("{% if x %}", StringComparison.Ordinal);
            var mirEndOn = advMirrorVerifyOn.FormattedSql.IndexOf("{% endif %}", StringComparison.Ordinal);
            var mirIfOff = advMirrorVerifyOff.FormattedSql.IndexOf("{% if x %}", StringComparison.Ordinal);
            var mirEndOff = advMirrorVerifyOff.FormattedSql.IndexOf("{% endif %}", StringComparison.Ordinal);

            check(!advFmtOffRes.Aborted && advFmtOffRes.Report.Verified && advFmtOffRes.Report.Idempotent
                && advFmtOffRes.FormattedSql.Contains("select a, b from t;", StringComparison.Ordinal)
                && advFmtOffRes.FormattedSql.Contains("SELECT 2;", StringComparison.Ordinal)
                && advFmtOffRes.Report.SkippedSpans.Count(s => s.Kind == "unsupportedConstruct") == 1
                && !advDbtRes.Aborted && advDbtRes.Report.Verified && advDbtRes.Report.Idempotent
                && advDbtRes.FormattedSql.Contains("{{ config(materialized='table') }}\nSELECT 1;", StringComparison.Ordinal)
                && advDbtRes.FormattedSql.Contains("select a, b from t;", StringComparison.Ordinal)
                && advDbtRes.FormattedSql.EndsWith("SELECT 2", StringComparison.Ordinal)
                && advDbtRes.Report.SkippedSpans.Count(s => s.Kind == "unsupportedConstruct") == 1
                && !advAfterCodeRes.Aborted && advAfterCodeRes.Report.Verified && advAfterCodeRes.Report.Idempotent
                && advAfterCodeRes.FormattedSql.Contains("select a, b from t;", StringComparison.Ordinal)
                && advAfterCodeRes.FormattedSql.Contains("-- standardSQL\nSELECT 2;", StringComparison.Ordinal)
                && advAfterCodeRes.Report.SkippedSpans.Count(s => s.Kind == "unsupportedConstruct") == 1
                && !advMirrorVerifyOn.Aborted && advMirrorVerifyOn.Report.Verified && advMirrorVerifyOn.Report.Idempotent
                && mirIfOn >= 0 && mirEndOn > mirIfOn
                && advMirrorVerifyOn.FormattedSql[mirIfOn..mirEndOn].Contains("b,", StringComparison.Ordinal)
                && !advMirrorVerifyOff.Aborted
                && mirIfOff >= 0 && mirEndOff > mirIfOff
                && advMirrorVerifyOff.FormattedSql[mirIfOff..mirEndOff].Contains("b,", StringComparison.Ordinal),
                $"PR987-R4-Adv: Per-statement fallback preserves fmt:off/dbt/startsAfterCode context without false rollback and mirror trailing-comma Jinja stays inside if-block (fmtOff=\n{advFmtOffRes.FormattedSql}\n| dbt=\n{advDbtRes.FormattedSql}\n| afterCode=\n{advAfterCodeRes.FormattedSql}\n| mirror=\n{advMirrorVerifyOn.FormattedSql})");
        }

        // QOL-08 C1: BuildBigQueryFormatCatalog + BqRewriteRules catalog-backed qualification (multi-table + 3-part backticked + single-table + unindexed none)
        {
            var budget = new IndexBudget(1 << 20);
            var noneLookup = new BigQueryLookup("my-proj", [], [], null, [], building: false, built: false, budget);
            check(SqlService.BuildBigQueryFormatCatalog(noneLookup, "my-proj", "sales", CancellationToken.None) is null,
                "QOL-08 C1: BuildBigQueryFormatCatalog returns null when BigQuery index is none");

            var ordTbl = new IndexedObject("bqTable", "bqTables", "sales", "orders");
            var ordId = new IndexedObject("bqColumn", "bqColumns", "sales", "order_id", ParentKind: "bqTable", ParentSchema: "sales", ParentName: "orders", ParentFolder: "bqTables");
            var ordAmt = new IndexedObject("bqColumn", "bqColumns", "sales", "amount", ParentKind: "bqTable", ParentSchema: "sales", ParentName: "orders", ParentFolder: "bqTables");
            var ordAddr = new IndexedObject("bqColumn", "bqColumns", "sales", "address", ParentKind: "bqTable", ParentSchema: "sales", ParentName: "orders", ParentFolder: "bqTables");
            var ordAddrCity = new IndexedObject("bqColumn", "bqColumns", "sales", "address.city", ParentKind: "bqTable", ParentSchema: "sales", ParentName: "orders", ParentFolder: "bqTables");
            var custTbl = new IndexedObject("bqTable", "bqTables", "sales", "customers");
            var custName = new IndexedObject("bqColumn", "bqColumns", "sales", "customer_name", ParentKind: "bqTable", ParentSchema: "sales", ParentName: "customers", ParentFolder: "bqTables");
            var custTier = new IndexedObject("bqColumn", "bqColumns", "sales", "tier", ParentKind: "bqTable", ParentSchema: "sales", ParentName: "customers", ParentFolder: "bqTables");
            var dsIndex = new DatabaseIndex("my-proj", ObjectTable.Of([ordTbl, ordId, ordAmt, ordAddr, ordAddrCity, custTbl, custName, custTier]), 0, 0, 0)
            {
                Dataset = "sales"
            };
            var bqLookup = new BigQueryLookup("my-proj", [], [dsIndex], null, [], building: false, built: true, budget);
            var bqCatalog = SqlService.BuildBigQueryFormatCatalog(bqLookup, "my-proj", "sales", CancellationToken.None);
            check(bqCatalog is not null
                && bqCatalog.DefaultSchema == "sales"
                && bqCatalog.DatabaseName == "my-proj"
                && bqCatalog.FindTable("sales", "orders") is { ColumnsComplete: true, Columns.Count: 3 }
                && bqCatalog.FindTable("my-proj.sales", "customers") is { ColumnsComplete: true, Columns.Count: 2 },
                "QOL-08 C1: BuildBigQueryFormatCatalog indexes top-level columns under both project.dataset and billing dataset");

            var multiJoin = Fmt(
                "SELECT order_id, customer_name FROM `my-proj.sales.orders` AS o JOIN sales.customers AS c ON o.order_id = c.tier;",
                options: new { qualifyColumns = "qualify", qualifySingleTableExempt = false, colLayout = "preserve", clauseAlign = "preserve", shortStatementInline = "preserve", nlAfterSelect = false },
                enabledClasses: new { layout = true, casing = false, normalize = false, rewrite = true },
                metadata: bqCatalog);
            check(!multiJoin.Aborted && multiJoin.Report.Verified && multiJoin.Report.Idempotent
                && multiJoin.Report.ChangedTokensByClass.Rewrite == 2
                && multiJoin.FormattedSql.Contains("o.order_id", StringComparison.Ordinal)
                && multiJoin.FormattedSql.Contains("c.customer_name", StringComparison.Ordinal)
                && multiJoin.Report.AmbiguousColumns.Count == 0,
                $"QOL-08 C1: BigQuery qualifyColumns resolves multi-table join columns from BigQuery catalog metadata (got:\n{multiJoin.FormattedSql})");

            var singleUnaliased = Fmt(
                "SELECT order_id, amount FROM orders;",
                options: new { qualifyColumns = "qualify", qualifySingleTableExempt = false, colLayout = "preserve", clauseAlign = "preserve", shortStatementInline = "preserve", nlAfterSelect = false },
                enabledClasses: new { layout = true, casing = false, normalize = false, rewrite = true },
                metadata: bqCatalog);
            check(!singleUnaliased.Aborted && singleUnaliased.Report.Verified && singleUnaliased.Report.Idempotent
                && singleUnaliased.Report.ChangedTokensByClass.Rewrite == 2
                && singleUnaliased.FormattedSql.Contains("orders.order_id", StringComparison.Ordinal)
                && singleUnaliased.FormattedSql.Contains("orders.amount", StringComparison.Ordinal),
                $"QOL-08 C1: BigQuery qualifyColumns qualifies single-table 1-part default-dataset table cleanly (got:\n{singleUnaliased.FormattedSql})");

            // QOL-08 R2 H1/M2: empty held index returns null, zero LRU pollution, default dataset visited first, external hydrated project included
            var emptyReady = new BigQueryLookup("my-proj", [], [], null, [], building: false, built: true, budget);
            check(SqlService.BuildBigQueryFormatCatalog(emptyReady, "my-proj", "sales", CancellationToken.None) is null,
                "QOL-08 R2 M2: BuildBigQueryFormatCatalog returns null when no catalog tables are held");

            var extTbl = new IndexedObject("bqTable", "bqTables", "public_ds", "shared_dim");
            var extCol = new IndexedObject("bqColumn", "bqColumns", "public_ds", "dim_id", ParentKind: "bqTable", ParentSchema: "public_ds", ParentName: "shared_dim", ParentFolder: "bqTables");
            var extDs = new DatabaseIndex("ext-proj", ObjectTable.Of([extTbl, extCol]), 0, 0, 0) { Dataset = "public_ds" };
            var alphaTbl = new IndexedObject("bqTable", "bqTables", "aaa_ds", "other");
            var alphaCol = new IndexedObject("bqColumn", "bqColumns", "aaa_ds", "other_id", ParentKind: "bqTable", ParentSchema: "aaa_ds", ParentName: "other", ParentFolder: "bqTables");
            var alphaDs = new DatabaseIndex("my-proj", ObjectTable.Of([alphaTbl, alphaCol]), 0, 0, 0) { Dataset = "aaa_ds" };
            var usedTouches = 0;
            var priLookup = new BigQueryLookup(
                "my-proj",
                [],
                [alphaDs, dsIndex, extDs],
                null,
                [],
                building: false,
                built: true,
                budget,
                externalHydratedProjects: ["ext-proj"],
                onUsed: _ => usedTouches++);
            var priCatalog = SqlService.BuildBigQueryFormatCatalog(priLookup, "my-proj", "sales", CancellationToken.None);
            check(priCatalog is not null
                && usedTouches == 0
                && priCatalog.Tables[0].Schema == "my-proj.sales"
                && priCatalog.FindTable("ext-proj.public_ds", "shared_dim") is { ColumnsComplete: true, Columns: ["dim_id"] },
                $"QOL-08 R2 H1/M2: BuildBigQueryFormatCatalog visits default dataset first, includes externalHydrated projects, and causes 0 LRU touches (touches={usedTouches}, first={priCatalog?.Tables.FirstOrDefault()?.Schema})");

            // QOL-08 R2 H2: Layout-OFF preserves custom indentation/spaces verbatim for qualifyColumns and alias AS normalization
            const string customBqSql = "SELECT   order_id,  customer_name   cname\n    FROM   `my-proj.sales.orders`   o\n    JOIN   sales.customers   c   ON   o.order_id = c.tier";
            var bqQualOff = Fmt(
                customBqSql,
                options: new { qualifyColumns = "qualify", qualifySingleTableExempt = false },
                enabledClasses: new { layout = false, casing = false, normalize = false, rewrite = true },
                behavior: new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true },
                metadata: bqCatalog);
            const string expectedBqQualOff = "SELECT   o.order_id,  c.customer_name   cname\n    FROM   `my-proj.sales.orders`   o\n    JOIN   sales.customers   c   ON   o.order_id = c.tier";
            check(!bqQualOff.Aborted && bqQualOff.Report.Verified && bqQualOff.Report.Idempotent
                && bqQualOff.Report.ChangedTokensByClass.Layout == 0
                && bqQualOff.Report.ChangedTokensByClass.Rewrite == 2
                && bqQualOff.FormattedSql == expectedBqQualOff,
                $"QOL-08 R2 H2: BigQuery Layout-OFF qualifyColumns preserves every space/newline byte-for-byte (got:\n{bqQualOff.FormattedSql})");

            var bqAsOff = Fmt(
                customBqSql,
                options: new { tableAliasAs = "always", colAliasAs = "always", bqBackticks = "preserve", bqStringQuotes = "preserve", bqHashComments = "preserve", bqTypeAliases = "preserve", inequalityOp = "preserve", normCommentSpace = false, commentStyle = "preserve" },
                enabledClasses: new { layout = false, casing = false, normalize = true, rewrite = false },
                behavior: new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true },
                metadata: bqCatalog);
            const string expectedBqAsOff = "SELECT   order_id,  customer_name   AS cname\n    FROM   `my-proj.sales.orders`   AS o\n    JOIN   sales.customers   AS c   ON   o.order_id = c.tier";
            check(!bqAsOff.Aborted && bqAsOff.Report.Verified && bqAsOff.Report.Idempotent
                && bqAsOff.Report.ChangedTokensByClass.Layout == 0
                && bqAsOff.Report.ChangedTokensByClass.Normalize == 3
                && bqAsOff.FormattedSql == expectedBqAsOff,
                $"QOL-08 R2 H2: BigQuery Layout-OFF Normalize AS Aliases preserves every space/newline byte-for-byte (got:\n{bqAsOff.FormattedSql})");

            // QOL-08 R3 C1: BigQuery Layout-OFF qualifyColumns + autoGenAliases=initials must NOT emit phantom aliases
            var bqR3c1 = Fmt(
                "SELECT order_id FROM sales.orders",
                options: new { qualifyColumns = "qualify", qualifySingleTableExempt = false, autoGenAliases = "initials" },
                enabledClasses: new { layout = false, casing = false, normalize = false, rewrite = true },
                behavior: new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true },
                metadata: bqCatalog);
            check(!bqR3c1.Aborted && bqR3c1.Report.Verified && bqR3c1.Report.Idempotent
                && bqR3c1.FormattedSql == "SELECT orders.order_id FROM sales.orders"
                && bqR3c1.Report.InactiveRules.Any(r => r.Rule == "autoGenAliases" && r.Reason == "requiresLayout"),
                $"QOL-08 R3 C1: BigQuery Layout-OFF qualifyColumns ignores autoGenAliases (no phantom alias) and reports requiresLayout (got: {bqR3c1.FormattedSql})");

            // QOL-08 R3 H1: BigQuery Layout-OFF omit AS with >=2 spaces on both sides does not abort
            var bqR3h1 = Fmt(
                "SELECT order_id   AS   oid FROM sales.orders   AS   o",
                options: new { colAliasAs = "omit", tableAliasAs = "omit", bqBackticks = "preserve", bqStringQuotes = "preserve", bqHashComments = "preserve", bqTypeAliases = "preserve", inequalityOp = "preserve", normCommentSpace = false, commentStyle = "preserve" },
                enabledClasses: new { layout = false, casing = false, normalize = true, rewrite = false },
                behavior: new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true },
                metadata: bqCatalog);
            check(!bqR3h1.Aborted && bqR3h1.Report.Verified && bqR3h1.Report.Idempotent
                && bqR3h1.Report.ChangedTokensByClass.Layout == 0
                && bqR3h1.FormattedSql == "SELECT order_id   oid FROM sales.orders   o",
                $"QOL-08 R3 H1: BigQuery Layout-OFF omit AS collapses trailing space run cleanly (got: {bqR3h1.AbortReason ?? bqR3h1.FormattedSql})");

            // QOL-08 R3 H2: BigQuery Layout-OFF omit AS + commentStyle=line with block comment before newline stays idempotent
            var bqR3h2 = Fmt(
                "SELECT a AS /* note */\n  x FROM t",
                options: new { colAliasAs = "omit", commentStyle = "line", bqBackticks = "preserve", bqStringQuotes = "preserve", bqHashComments = "preserve", bqTypeAliases = "preserve", inequalityOp = "preserve", normCommentSpace = false },
                enabledClasses: new { layout = false, casing = false, normalize = true, rewrite = false },
                behavior: new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true });
            check(!bqR3h2.Aborted && bqR3h2.Report.Verified && bqR3h2.Report.Idempotent
                && bqR3h2.FormattedSql == "SELECT a -- note\n  x FROM t",
                $"QOL-08 R3 H2: BigQuery Layout-OFF omit AS + commentStyle=line converts block comment before newline idempotently (got: {bqR3h2.AbortReason ?? bqR3h2.FormattedSql})");

            // QOL-08 R3 M3: Template sentinel in FROM is never duplicated as qualifier, and MERGE USING subquery alias gets AS
            var bqR3m3Sentinel = Fmt(
                "SELECT id FROM {{ ref('orders') }}",
                options: new { qualifyColumns = "qualify", qualifySingleTableExempt = false },
                enabledClasses: new { layout = false, casing = false, normalize = false, rewrite = true },
                behavior: new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true },
                metadata: bqCatalog);
            check(!bqR3m3Sentinel.Aborted && !bqR3m3Sentinel.Changed
                && bqR3m3Sentinel.FormattedSql == "SELECT id FROM {{ ref('orders') }}",
                $"QOL-08 R3 M3: BigQuery Layout-OFF never duplicates template sentinel as qualifier (got: {bqR3m3Sentinel.FormattedSql})");

            var bqR3m3Merge = Fmt(
                "MERGE sales.orders o USING (SELECT 1) s ON o.order_id = 1 WHEN MATCHED THEN DELETE",
                options: new { tableAliasAs = "always", bqBackticks = "preserve", bqStringQuotes = "preserve", bqHashComments = "preserve", bqTypeAliases = "preserve", inequalityOp = "preserve", normCommentSpace = false, commentStyle = "preserve" },
                enabledClasses: new { layout = false, casing = false, normalize = true, rewrite = false },
                behavior: new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true });
            check(!bqR3m3Merge.Aborted && bqR3m3Merge.Report.Verified && bqR3m3Merge.Report.Idempotent
                && bqR3m3Merge.FormattedSql == "MERGE sales.orders AS o USING (SELECT 1) AS s ON o.order_id = 1 WHEN MATCHED THEN DELETE",
                $"QOL-08 R3 M3: BigQuery Layout-OFF MERGE USING subquery alias receives AS (got: {bqR3m3Merge.AbortReason ?? bqR3m3Merge.FormattedSql})");
        }

        // 18. PR #1001 Review Regressions (Must Fix #1, Should Fix #8, Nit #4, Perf #4 / Should Fix #13 / Nit #5)
        {
            var reviewCatalog = new SqlFormatCatalogMetadata(
                DefaultSchema: "ds",
                IsCaseSensitiveOrBinary: false,
                Tables: [
                    new SqlFormatCatalogTable("ds", "orders", ["id", "order_id", "ts", "ts1", "ts2", "total"]),
                    new SqlFormatCatalogTable("ds", "customers", ["customer_id", "name"])
                ]);

            foreach (var layoutOn in new[] { false, true })
            {
                var modeLabel = layoutOn ? "Layout-ON" : "Layout-OFF";
                var classes = layoutOn
                    ? new { layout = true, casing = false, normalize = false, rewrite = true }
                    : new { layout = false, casing = false, normalize = false, rewrite = true };
                var qualOpts = new { qualifyColumns = "qualify", qualifySingleTableExempt = false, colLayout = "inline", nlAfterSelect = false };

                // DATE_TRUNC(ts, MONTH) & WEEK(MONDAY) & TIMESTAMP_TRUNC(ts, HOUR) & EXTRACT(DAY FROM ts) & DATE_DIFF(ts1, ts2, DAY)
                var dateSql = "SELECT DATE_TRUNC(ts, MONTH), DATE_TRUNC(ts, WEEK(MONDAY)), TIMESTAMP_TRUNC(ts, HOUR), EXTRACT(DAY FROM ts), DATE_DIFF(ts1, ts2, DAY) FROM ds.orders o;";
                var dateRes = Fmt(dateSql, options: qualOpts, enabledClasses: classes, metadata: reviewCatalog);
                check(!dateRes.Aborted && dateRes.Report.Verified && dateRes.Report.Idempotent
                    && dateRes.FormattedSql.Contains("DATE_TRUNC(o.ts, MONTH)", StringComparison.Ordinal)
                    && dateRes.FormattedSql.Contains("DATE_TRUNC(o.ts, WEEK(MONDAY))", StringComparison.Ordinal)
                    && dateRes.FormattedSql.Contains("TIMESTAMP_TRUNC(o.ts, HOUR)", StringComparison.Ordinal)
                    && dateRes.FormattedSql.Contains("EXTRACT(DAY FROM o.ts)", StringComparison.Ordinal)
                    && dateRes.FormattedSql.Contains("DATE_DIFF(o.ts1, o.ts2, DAY)", StringComparison.Ordinal)
                    && !dateRes.FormattedSql.Contains("o.MONTH", StringComparison.Ordinal)
                    && !dateRes.FormattedSql.Contains("o.MONDAY", StringComparison.Ordinal)
                    && !dateRes.FormattedSql.Contains("o.HOUR", StringComparison.Ordinal)
                    && !dateRes.FormattedSql.Contains("o.DAY", StringComparison.Ordinal),
                    $"PR1001 MF1 ({modeLabel}): date-part arguments are never qualified while real column args are (got: {dateRes.FormattedSql})");

                // TO_JSON_STRING(o) & ARRAY_AGG(t ORDER BY id) must NEVER qualify table/alias qualifier itself
                var structRefSql = "SELECT TO_JSON_STRING(o) FROM ds.orders o;";
                var structRefRes = Fmt(structRefSql, options: qualOpts, enabledClasses: classes, metadata: reviewCatalog);
                check(!structRefRes.Aborted && structRefRes.Report.Verified && structRefRes.Report.Idempotent
                    && structRefRes.FormattedSql.Contains("TO_JSON_STRING(o)", StringComparison.Ordinal)
                    && !structRefRes.FormattedSql.Contains("o.o", StringComparison.Ordinal),
                    $"PR1001 MF1 ({modeLabel}): TO_JSON_STRING(o) never qualifies table alias o as o.o (got: {structRefRes.FormattedSql})");

                var arrayAggSql = "SELECT ARRAY_AGG(t ORDER BY id) FROM ds.orders t;";
                var arrayAggRes = Fmt(arrayAggSql, options: qualOpts, enabledClasses: classes, metadata: reviewCatalog);
                check(!arrayAggRes.Aborted && arrayAggRes.Report.Verified && arrayAggRes.Report.Idempotent
                    && arrayAggRes.FormattedSql.Contains("ARRAY_AGG(t ORDER BY t.id)", StringComparison.Ordinal)
                    && !arrayAggRes.FormattedSql.Contains("t.t", StringComparison.Ordinal),
                    $"PR1001 MF1 ({modeLabel}): ARRAY_AGG(t ORDER BY id) qualifies id without qualifying t as t.t (got: {arrayAggRes.FormattedSql})");

                // Correlated EXISTS: customers has no `total` column, so `total` must NOT be rebound to `c.total`
                var corrSql = "SELECT o.id FROM ds.orders o WHERE EXISTS (SELECT 1 FROM ds.customers c WHERE c.customer_id = total);";
                var corrRes = Fmt(corrSql, options: qualOpts, enabledClasses: classes, metadata: reviewCatalog);
                check(!corrRes.Aborted && corrRes.Report.Verified && corrRes.Report.Idempotent
                    && !corrRes.FormattedSql.Contains("c.total", StringComparison.Ordinal),
                    $"PR1001 MF1 ({modeLabel}): correlated EXISTS never rebinds outer total to inner alias c (got: {corrRes.FormattedSql})");

                // Unknown column `nonexistent_col` must NOT be qualified
                var unknownSql = "SELECT id, nonexistent_col FROM ds.orders o;";
                var unknownRes = Fmt(unknownSql, options: qualOpts, enabledClasses: classes, metadata: reviewCatalog);
                check(!unknownRes.Aborted && unknownRes.Report.Verified && unknownRes.Report.Idempotent
                    && unknownRes.FormattedSql.Contains("o.id", StringComparison.Ordinal)
                    && !unknownRes.FormattedSql.Contains("o.nonexistent_col", StringComparison.Ordinal),
                    $"PR1001 MF1 ({modeLabel}): nonexistent_col is left unqualified while known id is qualified (got: {unknownRes.FormattedSql})");
            }

            // Should Fix #8: Layout-OFF partial range ending before table alias must NOT qualify bare column as table name
            const string partialBqSql = "SELECT 1;\nSELECT total FROM ds.orders o WHERE order_id > 1;";
            var partialBqRes = Fmt(
                partialBqSql,
                options: new { qualifyColumns = "qualify", qualifySingleTableExempt = false },
                enabledClasses: new { layout = false, casing = false, normalize = false, rewrite = true },
                range: new FormatSqlRange(1, 1, 2, 27),
                metadata: reviewCatalog);
            check(!partialBqRes.Aborted && !partialBqRes.FormattedSql.Contains("orders.total", StringComparison.Ordinal)
                && partialBqRes.Report.Conflicts.Any(c => c.Rule == "partialStatementRange"),
                $"PR1001 SF8/R2 SF1: BigQuery Layout-OFF partial range ending before alias never qualifies total and reports partialStatementRange conflict (got: {partialBqRes.FormattedSql})");

            // Nit #4: WITH OFFSET o -> WITH OFFSET AS o and omit AS before newline leaves no trailing space
            var offsetAs = Fmt(
                "SELECT elem, pos FROM UNNEST([1, 2]) elem WITH OFFSET pos",
                options: new { tableAliasAs = "always", colAliasAs = "preserve", bqBackticks = "preserve", bqStringQuotes = "preserve", bqHashComments = "preserve", bqTypeAliases = "preserve", inequalityOp = "preserve", normCommentSpace = false, commentStyle = "preserve" },
                enabledClasses: new { layout = false, casing = false, normalize = true, rewrite = false },
                behavior: new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true });
            check(!offsetAs.Aborted && offsetAs.Report.Verified && offsetAs.Report.Idempotent
                && offsetAs.FormattedSql == "SELECT elem, pos FROM UNNEST([1, 2]) AS elem WITH OFFSET AS pos",
                $"PR1001 Nit4: BigQuery Layout-OFF normalizes WITH OFFSET pos to WITH OFFSET AS pos (got: {offsetAs.AbortReason ?? offsetAs.FormattedSql})");

            var omitBeforeNl = Fmt(
                "SELECT id FROM ds.orders AS\n o",
                options: new { tableAliasAs = "omit", colAliasAs = "preserve", bqBackticks = "preserve", bqStringQuotes = "preserve", bqHashComments = "preserve", bqTypeAliases = "preserve", inequalityOp = "preserve", normCommentSpace = false, commentStyle = "preserve" },
                enabledClasses: new { layout = false, casing = false, normalize = true, rewrite = false },
                behavior: new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true });
            check(!omitBeforeNl.Aborted && omitBeforeNl.Report.Verified && omitBeforeNl.Report.Idempotent
                && omitBeforeNl.FormattedSql == "SELECT id FROM ds.orders\n o",
                $"PR1001 Nit4: BigQuery Layout-OFF omit AS before newline leaves no trailing space (got: {omitBeforeNl.AbortReason ?? omitBeforeNl.FormattedSql})");

            // Should Fix #13 + Nit #5 + Perf #4: BuildBigQueryFormatCatalog cache hit/miss, clipped-no-cache, defaultDataset override, BillingTables cap
            using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
            var connId = Guid.NewGuid().ToString("D");
            var connIndex = search.IndexForChecks(connId, IndexStoreScope.BigQuery("bq-fmt-check@example.com")!);
            search.MarkReadyForChecks(connId, bigQuery: true);

            DatabaseIndex MakeBqDs(string proj, string ds, params (string Table, string[] Cols)[] tables)
            {
                var entries = tables.Select(t => new BigQueryEntry(
                    "bqTable", "bqTables", null, t.Table, 1_700_000_000_000L, null,
                    Detail: new BigQueryDetail(null, 1_700_000_000_000L, null,
                        [.. t.Cols.Select(c => new BigQueryColumn(c, false, "INT64", false, null))],
                        Description: null))).ToList();
                return new BigQueryReader(search.Limits, search.Pool, null).Read(proj, ds, entries, children: true, definitions: false)!;
            }

            connIndex.Put(MakeBqDs("proj-a", "ds1", ("orders", ["id", "total"]), ("items", ["item_id", "order_id"])));
            connIndex.Put(MakeBqDs("proj-a", "ds2", ("customers", ["customer_id", "name"])));
            var bqLookup = search.LookupBigQuery(connId, "proj-a");
            var catalogCache = new SqlService.BqFormatCatalogCache();

            var cat1 = SqlService.BuildBigQueryFormatCatalog(bqLookup, "proj-a", "ds1", CancellationToken.None, catalogCache, cacheKey: "conn-1");
            var cat2 = SqlService.BuildBigQueryFormatCatalog(bqLookup, "proj-a", "ds1", CancellationToken.None, catalogCache, cacheKey: "conn-1");
            check(cat1 is not null && ReferenceEquals(cat1, cat2) && cat1.DefaultSchema == "ds1"
                && cat1.Tables.Any(t => t.Schema == "ds1" && t.Name == "orders" && t.Columns.Contains("total"))
                && cat1.Tables.Any(t => t.Schema == "proj-a.ds1" && t.Name == "orders"),
                "PR1001 SF13/Perf4: BuildBigQueryFormatCatalog returns cached assembled instance on cache hit with billing + qualified entries");

            // Dataset override produces a distinct defaultSchema catalog
            var catOverride = SqlService.BuildBigQueryFormatCatalog(bqLookup, "proj-a", "ds2", CancellationToken.None, catalogCache, cacheKey: "conn-1");
            check(catOverride is not null && !ReferenceEquals(cat1, catOverride) && catOverride.DefaultSchema == "ds2",
                "PR1001 SF13: BuildBigQueryFormatCatalog respects defaultDataset override and invalidates assembled cache");

            // Replacing a dataset ObjectTable invalidates assembled cache
            connIndex.Put(MakeBqDs("proj-a", "ds1", ("orders", ["id", "total", "currency"]), ("items", ["item_id", "order_id"])));
            var bqLookup2 = search.LookupBigQuery(connId, "proj-a");
            var catAfterReplace = SqlService.BuildBigQueryFormatCatalog(bqLookup2, "proj-a", "ds1", CancellationToken.None, catalogCache, cacheKey: "conn-1");
            check(catAfterReplace is not null && !ReferenceEquals(cat1, catAfterReplace)
                && catAfterReplace.Tables.Any(t => t.Schema == "ds1" && t.Name == "orders" && t.Columns.Contains("currency")),
                "PR1001 SF13: BuildBigQueryFormatCatalog misses cache when underlying dataset ObjectTable changes");

            // Nit #5 + clipped-no-cache rule: maxTables=3 counts BOTH QualifiedTables and BillingTables strictly,
            // and a clipped build does NOT pollute the per-dataset cache for a subsequent unclipped build!
            var clippedCache = new SqlService.BqFormatCatalogCache();
            var clipped = SqlService.BuildBigQueryFormatCatalog(bqLookup2, "proj-a", "ds1", CancellationToken.None, clippedCache, cacheKey: "conn-cap", maxTables: 3, maxColumns: 100);
            check(clipped is not null && clipped.Tables.Count <= 3 && clipped.IsPartialColumns,
                $"PR1001 Nit5: maxTables counts both QualifiedTables and BillingTables strictly (count={clipped?.Tables.Count}, partial={clipped?.IsPartialColumns})");
            var fullAfterClipped = SqlService.BuildBigQueryFormatCatalog(bqLookup2, "proj-a", "ds1", CancellationToken.None, clippedCache, cacheKey: "conn-full", maxTables: 100, maxColumns: 100);
            check(fullAfterClipped is not null && fullAfterClipped.Tables.Count == 6 && !fullAfterClipped.IsPartialColumns,
                $"PR1001 SF13: clipped dataset build never poisons per-dataset cache for subsequent full build (count={fullAfterClipped?.Tables.Count})");

            // Adversarial R2 M1: two tabs with different defaultDataset overrides on the same cacheKey stay cached without thrashing,
            // and a non-billing per-dataset cache entry never drops BillingTables when later queried as the billing project.
            var multiTabCache = new SqlService.BqFormatCatalogCache();
            var tabDs1First = SqlService.BuildBigQueryFormatCatalog(bqLookup2, "proj-a", "ds1", CancellationToken.None, multiTabCache, cacheKey: "shared-conn");
            var tabDs2First = SqlService.BuildBigQueryFormatCatalog(bqLookup2, "proj-a", "ds2", CancellationToken.None, multiTabCache, cacheKey: "shared-conn");
            var tabDs1Second = SqlService.BuildBigQueryFormatCatalog(bqLookup2, "proj-a", "ds1", CancellationToken.None, multiTabCache, cacheKey: "shared-conn");
            var tabDs2Second = SqlService.BuildBigQueryFormatCatalog(bqLookup2, "proj-a", "ds2", CancellationToken.None, multiTabCache, cacheKey: "shared-conn");
            check(tabDs1First is not null && ReferenceEquals(tabDs1First, tabDs1Second)
                && tabDs2First is not null && ReferenceEquals(tabDs2First, tabDs2Second)
                && !ReferenceEquals(tabDs1First, tabDs2First),
                "PR1001 Adv M1: two tabs with different defaultDataset overrides on the same cacheKey do not thrash assembled cache");

            var billingFlipCache = new SqlService.BqFormatCatalogCache();
            var asNonBilling = SqlService.BuildBigQueryFormatCatalog(bqLookup2, "other-billing", "ds1", CancellationToken.None, billingFlipCache, cacheKey: "flip-conn");
            var asBilling = SqlService.BuildBigQueryFormatCatalog(bqLookup2, "proj-a", "ds1", CancellationToken.None, billingFlipCache, cacheKey: "flip-conn");
            check(asNonBilling is not null && !asNonBilling.Tables.Any(t => t.Schema == "ds1")
                && asBilling is not null && asBilling.Tables.Any(t => t.Schema == "ds1" && t.Name == "orders"),
                "PR1001 Adv M1: non-billing DatasetTables cache entry never drops BillingTables when queried as billing project");

            // Adversarial R2 M3: GoogleSqlTableReference.WithOffset alias normalized when qualifyColumns == "qualify" + tableAliasAs == "always"
            var trWithOffset = Fmt(
                "SELECT id, pos FROM ds.orders o, o.items AS item WITH OFFSET pos",
                options: new { qualifyColumns = "qualify", qualifySingleTableExempt = false, tableAliasAs = "always", colAliasAs = "preserve", bqBackticks = "preserve", bqStringQuotes = "preserve", bqHashComments = "preserve", bqTypeAliases = "preserve", inequalityOp = "preserve", normCommentSpace = false, commentStyle = "preserve" },
                enabledClasses: new { layout = false, casing = false, normalize = true, rewrite = true },
                behavior: new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true },
                metadata: reviewCatalog);
            check(!trWithOffset.Aborted && trWithOffset.Report.Verified && trWithOffset.Report.Idempotent
                && trWithOffset.FormattedSql == "SELECT id, pos FROM ds.orders AS o, o.items AS item WITH OFFSET AS pos",
                $"PR1001 Adv M3: GoogleSqlTableReference WITH OFFSET alias normalizes AS under qualifyColumns=qualify (got: {trWithOffset.AbortReason ?? trWithOffset.FormattedSql})");

            // Adversarial R2 M4: BigQueryFormatter.IsCompleteStatementRange rejects unbalanced range crossing END IF;
            const string unbalancedIfSql = "IF TRUE THEN\n  SELECT total FROM ds.orders o;\nEND IF;\nSELECT 2;";
            var innerSelStart = unbalancedIfSql.IndexOf("SELECT total", StringComparison.Ordinal);
            var endIfEnd = unbalancedIfSql.IndexOf("END IF;", StringComparison.Ordinal) + "END IF;".Length;
            var outerSelEnd = unbalancedIfSql.Length;
            check(!BigQueryFormatter.IsCompleteStatementRange(unbalancedIfSql, innerSelStart, endIfEnd, CancellationToken.None)
                && !BigQueryFormatter.IsCompleteStatementRange(unbalancedIfSql, innerSelStart, outerSelEnd, CancellationToken.None)
                && BigQueryFormatter.IsCompleteStatementRange(unbalancedIfSql, innerSelStart, unbalancedIfSql.IndexOf("o;", StringComparison.Ordinal) + 2, CancellationToken.None),
                "PR1001 Adv M4: IsCompleteStatementRange rejects unbalanced ranges crossing END IF; while accepting complete inner statement");

            // Adversarial R3 M1: CREATE PROCEDURE ... BEGIN ... END; inner statements remain valid complete statement ranges
            const string procSql = "CREATE PROCEDURE ds.p()\nBEGIN\n  SELECT total FROM ds.orders o;\nEND;";
            var procInnerStart = procSql.IndexOf("SELECT total", StringComparison.Ordinal);
            var procInnerEnd = procSql.IndexOf("o;", StringComparison.Ordinal) + 2;
            check(BigQueryFormatter.IsCompleteStatementRange(procSql, procInnerStart, procInnerEnd, CancellationToken.None)
                && !BigQueryFormatter.IsCompleteStatementRange(procSql, procInnerStart, procSql.Length, CancellationToken.None),
                "PR1001 Adv R3 M1: IsCompleteStatementRange accepts inner statement inside CREATE PROCEDURE BEGIN..END and rejects slice across END;");

            search.Forget(connId);

            // PR #1001 R2 SF4: BqFormatCatalogCache holds assembled catalogs weakly via anchor ObjectTable so evicted/dropped tables are GC-collectable
            var weakCache = new SqlService.BqFormatCatalogCache();
            var catalogWeakRef = BuildEphemeralBqCatalogWeakRef(weakCache);
            var collected = false;
            for (var gcRound = 0; gcRound < 5; gcRound++)
            {
                GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, blocking: true, compacting: true);
                GC.WaitForPendingFinalizers();
                GC.Collect(GC.MaxGeneration, GCCollectionMode.Forced, blocking: true, compacting: true);
                if (!IsWeakTargetAlive(catalogWeakRef))
                {
                    collected = true;
                    break;
                }
            }
            check(collected,
                "PR1001 R2 SF4: BqFormatCatalogCache releases assembled SqlFormatCatalogMetadata for GC once its anchor ObjectTable is dropped");

            // PR #1001 R2 Nit: SqlFormatCatalogTable.ColumnsIgnoreCase caches one HashSet per catalog table
            var wideTable = new SqlFormatCatalogTable("ds", "wide", Enumerable.Range(0, 1_000).Select(i => $"col_{i}").ToList(), ColumnsComplete: true);
            check(ReferenceEquals(wideTable.ColumnsIgnoreCase, wideTable.ColumnsIgnoreCase) && wideTable.ColumnsIgnoreCase.Contains("COL_999"),
                "PR1001 R2 Nit: SqlFormatCatalogTable.ColumnsIgnoreCase reuses cached HashSet instance across references");
        }

        BigQueryFormatterLargeScriptChecks.Run(check);

        await Task.CompletedTask;
    }

    [System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.NoInlining)]
    private static WeakReference<SqlFormatCatalogMetadata> BuildEphemeralBqCatalogWeakRef(SqlService.BqFormatCatalogCache cache)
    {
        using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
        var connId = Guid.NewGuid().ToString("D");
        var connIndex = search.IndexForChecks(connId, IndexStoreScope.BigQuery("bq-weak-check@example.com")!);
        search.MarkReadyForChecks(connId, bigQuery: true);
        var entries = new List<BigQueryEntry>
        {
            new("bqTable", "bqTables", null, "events", 1_700_000_000_000L, null,
                Detail: new BigQueryDetail(null, 1_700_000_000_000L, null,
                    [new BigQueryColumn("event_id", false, "INT64", false, null)],
                    Description: null))
        };
        connIndex.Put(new BigQueryReader(search.Limits, search.Pool, null).Read("proj-ephemeral", "ds_ephemeral", entries, children: true, definitions: false)!);
        var lookup = search.LookupBigQuery(connId, "proj-ephemeral");
        var built = SqlService.BuildBigQueryFormatCatalog(lookup, "proj-ephemeral", "ds_ephemeral", CancellationToken.None, cache, cacheKey: connId);
        search.Forget(connId);
        if (built is null) throw new InvalidOperationException("Expected ephemeral catalog to build.");
        return new WeakReference<SqlFormatCatalogMetadata>(built);
    }

    [System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.NoInlining)]
    private static bool IsWeakTargetAlive<T>(WeakReference<T> weakRef) where T : class => weakRef.TryGetTarget(out _);
}
