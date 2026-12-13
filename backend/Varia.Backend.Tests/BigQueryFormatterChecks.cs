using System.Text.Json;
using Varia.Backend.BigQuery;
using Varia.Backend.Language.Formatting;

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

        FormatSqlResult Fmt(
            string sql,
            object? options = null,
            object? enabledClasses = null,
            object? behavior = null,
            FormatSqlRange? range = null)
        {
            var defaultBehavior = behavior ?? new { insertFinalNewline = false, verifyFormattingOutput = true };
            return service.Format(new FormatSqlArgs(
                sql,
                Dialect: Providers.BigQuery,
                Range: range,
                EnabledClasses: enabledClasses is null ? null : JsonSerializer.SerializeToElement(enabledClasses, WireJson),
                Options: options is null ? null : JsonSerializer.SerializeToElement(options, WireJson),
                Behavior: JsonSerializer.SerializeToElement(defaultBehavior, WireJson)));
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
            var res = Fmt(sql, options: new { identCase = "lower", colLayout = "inline", nlAfterSelect = false, bqDdlOptionsLayout = "inline" });
            check(!res.Aborted && res.Report.Verified && res.Report.Idempotent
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
                $"identCase skips unaliased BQ SELECT outputs, aliases, backticks, CTEs, DDL definitions, and BQ table paths while casing column refs (got:\n{res.FormattedSql})");

            // identCase with Casing OFF + Rewrite ON (tests declared rewrite edit path in verifier!)
            var casingOffIdent = Fmt(
                "SELECT o.FilterCol AS f FROM MyProj.MyDs.MyTbl AS o WHERE o.WhereCol = 1;",
                options: new { identCase = "lower", colLayout = "inline", nlAfterSelect = false },
                enabledClasses: new { layout = true, casing = false, normalize = false, rewrite = true });
            check(!casingOffIdent.Aborted && casingOffIdent.Report.Verified && casingOffIdent.Report.Idempotent
                && casingOffIdent.FormattedSql.Contains("o.filtercol AS f", StringComparison.Ordinal)
                && casingOffIdent.FormattedSql.Contains("WHERE o.wherecol = 1;", StringComparison.Ordinal),
                $"identCase verifies cleanly when Casing=false and Rewrite=true (got: {casingOffIdent.FormattedSql})");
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

            // autoGenAliases (reserved-word guard: OrderNotes -> on is reserved -> on1; firstLetter: Orders -> o, OrderNotes -> o1) + qualifyColumns (CTE resolution + multi-table ambiguous leaveAndReport)
            var autoAlias = Fmt(
                "SELECT OrderNotes.id FROM `p.d.OrderNotes` JOIN `p.d.Orders` ON OrderNotes.order_id = Orders.id;",
                options: new { autoGenAliases = "initials", tableAliasAs = "always", colLayout = "inline", nlAfterSelect = false });
            check(!autoAlias.Aborted && autoAlias.Report.Verified && autoAlias.Report.Idempotent
                && autoAlias.FormattedSql.Contains("`p.d.OrderNotes` AS on1", StringComparison.Ordinal)
                && autoAlias.FormattedSql.Contains("on1.id", StringComparison.Ordinal)
                && autoAlias.FormattedSql.Contains("`p.d.Orders` AS o", StringComparison.Ordinal),
                $"autoGenAliases=initials guards reserved 'on' -> 'on1' and rewrites table-qualified refs without touching bare columns (got:\n{autoAlias.FormattedSql})");

            var firstLetterAlias = Fmt(
                "SELECT Orders.id, OrderNotes.note FROM `p.d.Orders` JOIN `p.d.OrderNotes` ON Orders.id = OrderNotes.order_id;",
                options: new { autoGenAliases = "firstLetter", tableAliasAs = "omit", colLayout = "inline", nlAfterSelect = false });
            check(!firstLetterAlias.Aborted && firstLetterAlias.Report.Verified && firstLetterAlias.Report.Idempotent
                && firstLetterAlias.FormattedSql.Contains("`p.d.Orders` o", StringComparison.Ordinal)
                && firstLetterAlias.FormattedSql.Contains("`p.d.OrderNotes` o1", StringComparison.Ordinal),
                $"autoGenAliases=firstLetter numbers collisions Orders->o, OrderNotes->o1 (got:\n{firstLetterAlias.FormattedSql})");

            var qualCte = Fmt(
                "WITH a AS (SELECT id, name FROM t1), b AS (SELECT order_id, total FROM t2) SELECT id, total FROM a JOIN b ON a.id = b.order_id;",
                options: new { qualifyColumns = "qualify", colLayout = "inline", nlAfterSelect = false });
            check(!qualCte.Aborted && qualCte.Report.Verified && qualCte.Report.Idempotent
                && qualCte.FormattedSql.Contains("SELECT a.id, b.total", StringComparison.Ordinal)
                && qualCte.Report.AmbiguousColumns.Count == 0,
                $"qualifyColumns resolves unambiguous CTE columns from AST (got:\n{qualCte.FormattedSql})");

            var qualAmb = Fmt(
                "SELECT id, id FROM t1 AS a JOIN t2 AS b ON a.k = b.k;",
                options: new { qualifyColumns = "qualify", colLayout = "inline", nlAfterSelect = false });
            check(!qualAmb.Aborted && qualAmb.Report.Verified && qualAmb.Report.Idempotent
                && qualAmb.Report.AmbiguousColumns.Count == 1
                && qualAmb.Report.AmbiguousColumns[0] == "id",
                $"qualifyColumns leaves ambiguous multi-table columns untouched and deduplicates AmbiguousColumns (got: [{string.Join(",", qualAmb.Report.AmbiguousColumns)}])");
        }

        // 13. Parse-Failure Policies, Templates/Directives & Range Formatting
        {
            const string partialBad = "select a from t;\nSELECT * FROM tbl PIVOT(SUM(x) FOR y IN ('a'));\nselect b from u;";
            var skipRes = Fmt(partialBad, options: new { colLayout = "inline", nlAfterSelect = false },
                behavior: new { parseFailurePolicy = "skipStatement", insertFinalNewline = false, verifyFormattingOutput = true });
            check(!skipRes.Aborted && skipRes.Report.Verified && skipRes.Report.Idempotent
                && skipRes.FormattedSql.Contains("SELECT a\nFROM t;", StringComparison.Ordinal)
                && skipRes.FormattedSql.Contains("PIVOT(SUM(x) FOR y IN ('a'));", StringComparison.Ordinal)
                && skipRes.FormattedSql.Contains("SELECT b\nFROM u;", StringComparison.Ordinal)
                && skipRes.Report.SkippedSpans.Any(s => s.Kind == "parseError"),
                $"parseFailurePolicy=skipStatement formats valid sibling statements and preserves unsupported PIVOT verbatim (got:\n{skipRes.FormattedSql})");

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

            // qualifyColumns + qualifyExpandStarPrefix + qualifySingleTableExempt=false
            var qualStar = Fmt("SELECT *, id FROM `p.d.orders` AS o;",
                options: new { qualifyColumns = "qualify", qualifySingleTableExempt = false, qualifyExpandStarPrefix = true, colLayout = "inline", nlAfterSelect = false });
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

        await Task.CompletedTask;
    }
}
