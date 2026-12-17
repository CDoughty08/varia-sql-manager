using System.Diagnostics;
using Varia.Backend.BigQuery;

namespace Varia.Backend.Tests;

/// <summary>
/// Offline checks for <see cref="GoogleSqlParser"/> and <see cref="GoogleSqlAst"/>:
/// full GoogleSQL grammar coverage, pipe syntax, DDL/DML/scripting, AST role disambiguation,
/// lossless byte-for-byte trivia round-trip, template safety, and fail-closed bounds.
/// </summary>
internal static class GoogleSqlParserChecks
{
    public const string Argument = "--googlesql-parser-checks";

    public static void Run(Action<bool, string> check)
    {
        GoogleSqlScript ParseAndAssertRoundTrip(string sql, string label, bool expectClean = true, GoogleSqlParserOptions? options = null)
        {
            var script = GoogleSqlParser.Parse(sql, options);
            var roundTrip = script.ToFullText();
            check(string.Equals(roundTrip, sql, StringComparison.Ordinal), $"round-trip exact match: {label}");
            if (expectClean)
            {
                var diagText = string.Join("; ", script.Diagnostics.Select(d => $"{d.Code}@{d.Line}:{d.Column}:{d.Message}"));
                check(!script.HasErrors && !script.HasUnparsedStatements, $"clean parse: {label}" + (diagText.Length > 0 ? $" [{diagText}]" : ""));
            }
            return script;
        }

        // 1. Empty, whitespace-only, comment-only, and multi-statement scripts with CRLF/LF/CR
        {
            var empty = ParseAndAssertRoundTrip("", "empty input");
            check(empty.Statements.Count == 0 && empty.EndOfFile.Kind == GoogleSqlTokenKind.EndOfFile, "empty script has 0 statements");

            var commentsOnly = ParseAndAssertRoundTrip("  # hash header\r\n-- dash note\n/* block \n comment */\n", "comments only");
            check(commentsOnly.Statements.Count == 0
                && commentsOnly.EndOfFile.LeadingTrivia.Any(t => t.Kind == GoogleSqlTriviaKind.HashComment)
                && commentsOnly.EndOfFile.LeadingTrivia.Any(t => t.Kind == GoogleSqlTriviaKind.DashComment)
                && commentsOnly.EndOfFile.LeadingTrivia.Any(t => t.Kind == GoogleSqlTriviaKind.BlockComment),
                "comment-only script preserves hash, dash, and block trivia on EOF");

            // BigQuery does NOT nest block comments: `/* a /* b */ SELECT 1` closes at the first `*/`.
            var nonNested = ParseAndAssertRoundTrip("/* outer /* inner */ SELECT 1;", "non-nested block comment");
            check(nonNested.Statements is [GoogleSqlQueryStatement], "non-nested block comment closes at first */ and parses SELECT 1");

            var multi = ParseAndAssertRoundTrip("SELECT 1;\r\nSELECT 2;\nSELECT 3", "multi-statement optional trailing semicolon");
            check(multi.Statements.Count == 3
                && multi.Statements[0].Semicolon is not null
                && multi.Statements[1].Semicolon is not null
                && multi.Statements[2].Semicolon is null
                && multi.Statements[0].Span.StartLine == 1
                && multi.Statements[1].Span.StartLine == 2
                && multi.Statements[2].Span.StartLine == 3,
                "multi-statement script tracks semicolons and 1-based line numbers across CRLF and LF");
        }

        // 2. Lexical fidelity: strings (single/double/triple/raw/bytes/rb/br), backticks, @param, @@sysvar, numbers, operators
        {
            const string sql = """"
                #Name LexicalCheck
                SELECT
                  'single\'s',
                  "double\"s",
                  '''triple
                single''',
                  """triple
                double""",
                  r'raw\path',
                  R"raw_double",
                  b'bytes',
                  rb'''raw_bytes_triple''',
                  br"""bytes_raw_triple""",
                  `my-proj.my_ds.my_table`,
                  @named_param,
                  ?,
                  @@dataset_project_id,
                  @@error.message,
                  0xFF0a,
                  123,
                  45.67,
                  .5,
                  5.,
                  1.5e-3,
                  2E+10,
                  'a' || 'b',
                  1 != 2,
                  1 <> 2,
                  1 << 2,
                  8 >> 1
                FROM `my-proj.my_ds.my_table`;
                """";
            var script = ParseAndAssertRoundTrip(sql, "lexical fidelity");
            var tokens = script.DescendantTokens().ToList();
            check(tokens.Any(t => t.Kind == GoogleSqlTokenKind.StringLiteral && t.IsRawString && t.IsBytesString && t.IsTripleQuoted),
                "rb/br triple-quoted string metadata flags detected");
            check(tokens.Any(t => t.Kind == GoogleSqlTokenKind.BacktickIdentifier && t.Text == "`my-proj.my_ds.my_table`"),
                "backtick identifier preserved");
            check(tokens.Any(t => t.Kind == GoogleSqlTokenKind.Parameter && t.Text == "@named_param" && t.Role == GoogleSqlTokenRole.ParameterName),
                "@param tokenized with ParameterName role");
            check(tokens.Any(t => t.Kind == GoogleSqlTokenKind.PositionalParameter && t.Text == "?" && t.Role == GoogleSqlTokenRole.ParameterName),
                "positional ? tokenized with ParameterName role");
            check(tokens.Any(t => t.Kind == GoogleSqlTokenKind.SystemVariable && t.Text == "@@error.message" && t.Role == GoogleSqlTokenRole.SystemVariable),
                "dotted @@system variable tokenized with SystemVariable role");
            check(tokens.Any(t => t.Kind == GoogleSqlTokenKind.NumberLiteral && t.Text == "0xFF0a")
                && tokens.Any(t => t.Kind == GoogleSqlTokenKind.NumberLiteral && t.Text == "1.5e-3"),
                "hex and scientific numeric literals tokenized");
            check(tokens.Any(t => t.Kind == GoogleSqlTokenKind.Concat && t.Text == "||")
                && tokens.Any(t => t.Kind == GoogleSqlTokenKind.NotEqual && t.Text == "!=")
                && tokens.Any(t => t.Kind == GoogleSqlTokenKind.NotEqual && t.Text == "<>"),
                "multi-char operators ||, !=, <> tokenized");
        }

        // 3. CTEs, SELECT modifiers, * EXCEPT / REPLACE, trailing commas, joins, UNNEST + WITH OFFSET, GROUP BY, HAVING, QUALIFY, WINDOW, ORDER BY, LIMIT, set ops
        {
            const string sql = """
                WITH RECURSIVE
                  base AS (
                    SELECT DISTINCT
                      a.id,
                      a.* EXCEPT (secret, internal_ts) REPLACE (a.amount * 100 AS amount),
                      elem,
                      pos,
                    FROM `proj.ds.orders` AS a
                    INNER JOIN `proj.ds.customers` c ON a.customer_id = c.id
                    LEFT OUTER JOIN `proj.ds.regions` USING (region_id)
                    CROSS JOIN UNNEST(a.tags) AS elem WITH OFFSET AS pos
                    WHERE a.status IN ('open', 'pending')
                      AND a.amount BETWEEN 10 AND 500
                      AND a.deleted_at IS NULL
                    GROUP BY ROLLUP(a.id, elem),
                    HAVING COUNT(*) > 1
                    QUALIFY ROW_NUMBER() OVER w = 1
                    WINDOW w AS (PARTITION BY a.id ORDER BY pos DESC NULLS LAST ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
                    ORDER BY a.id ASC NULLS FIRST, pos DESC,
                    LIMIT 50 OFFSET 10
                  ),
                  all_group AS (
                    SELECT AS STRUCT id, SUM(amount) total
                    FROM base, `proj.ds.extra` e
                    GROUP BY ALL
                  )
                (SELECT id FROM base)
                UNION ALL
                (SELECT id FROM all_group)
                INTERSECT DISTINCT
                SELECT id FROM base
                EXCEPT DISTINCT
                SELECT id FROM all_group;
                """;
            var script = ParseAndAssertRoundTrip(sql, "full SELECT / CTE / JOIN / UNNEST / QUALIFY / WINDOW / set ops");
            var queryStmt = script.Statements.Single() as GoogleSqlQueryStatement;
            var withQuery = queryStmt?.Query as GoogleSqlWithQueryExpression;
            check(withQuery is not null
                && withQuery.WithClause.RecursiveKeyword is not null
                && withQuery.WithClause.Ctes.Count == 2
                && withQuery.WithClause.Ctes[0].Name.Role == GoogleSqlTokenRole.CteName,
                "WITH RECURSIVE parses two CTEs with CteName roles");

            var baseSelect = withQuery!.WithClause.Ctes[0].Query as GoogleSqlSelectExpression;
            check(baseSelect is not null
                && baseSelect.DistinctOrAll?.IsKeyword("DISTINCT") == true
                && baseSelect.Items.Count == 4
                && baseSelect.Items[1] is GoogleSqlStarSelectItem { ExceptClause.Columns.Count: 2, ReplaceClause.Items.Count: 1 }
                && baseSelect.Items[3].TrailingComma is not null
                && baseSelect.QualifyClause is not null
                && baseSelect.WindowClause?.Definitions.Count == 1
                && baseSelect.OrderByClause?.Items.Count == 2
                && baseSelect.LimitClause?.Offset is not null,
                "SELECT parses DISTINCT, * EXCEPT/REPLACE, trailing comma, QUALIFY, WINDOW, ORDER BY NULLS, LIMIT OFFSET");

            var allGroupSelect = withQuery.WithClause.Ctes[1].Query as GoogleSqlSelectExpression;
            check(allGroupSelect is not null
                && allGroupSelect.AsModifier?.TargetKeyword.IsKeyword("STRUCT") == true
                && allGroupSelect.GroupByClause?.AllKeyword?.IsKeyword("ALL") == true
                && allGroupSelect.FromClause?.Source is GoogleSqlJoinTableExpression { CommaToken: not null },
                "SELECT AS STRUCT, comma join, and GROUP BY ALL parsed");

            check(withQuery.Body is GoogleSqlSetOperationExpression, "chained set operations parsed");
        }

        // 4. GoogleSQL Pipe Syntax (|>)
        {
            const string pipeSql = """
                FROM `proj.ds.sales`
                |> WHERE amount > 0
                |> EXTEND amount * 1.1 AS gross, 'ok' AS tag
                |> SET tag = UPPER(tag)
                |> DROP internal_note
                |> RENAME gross AS total_gross
                |> AS s
                |> AGGREGATE SUM(s.total_gross) AS rev, COUNT(*) AS cnt GROUP BY s.region DESC
                |> ORDER BY rev DESC NULLS LAST
                |> LIMIT 25 OFFSET 5
                |> LEFT JOIN `proj.ds.regions` AS r ON region = r.code
                |> SELECT region, rev, r.name
                |> UNION ALL (SELECT 'other' AS region, 0 AS rev, 'Other' AS name)
                |> CALL `proj.ds.enrich_regions`();
                """;
            var pipeScript = ParseAndAssertRoundTrip(pipeSql, "GoogleSQL pipe syntax full chain");
            var pipeQuery = (pipeScript.Statements.Single() as GoogleSqlQueryStatement)?.Query as GoogleSqlPipeQueryExpression;
            check(pipeQuery is not null
                && pipeQuery.Input is GoogleSqlFromQueryExpression
                && pipeQuery.Stages.Count == 13
                && pipeQuery.Stages[0].Kind == GoogleSqlPipeOperatorKind.Where
                && pipeQuery.Stages[1].Kind == GoogleSqlPipeOperatorKind.Extend
                && pipeQuery.Stages[2].Kind == GoogleSqlPipeOperatorKind.Set
                && pipeQuery.Stages[3].Kind == GoogleSqlPipeOperatorKind.Drop
                && pipeQuery.Stages[4].Kind == GoogleSqlPipeOperatorKind.Rename
                && pipeQuery.Stages[5].Kind == GoogleSqlPipeOperatorKind.As
                && pipeQuery.Stages[6].Kind == GoogleSqlPipeOperatorKind.Aggregate
                && pipeQuery.Stages[7].Kind == GoogleSqlPipeOperatorKind.OrderBy
                && pipeQuery.Stages[8].Kind == GoogleSqlPipeOperatorKind.Limit
                && pipeQuery.Stages[9].Kind == GoogleSqlPipeOperatorKind.Join
                && pipeQuery.Stages[10].Kind == GoogleSqlPipeOperatorKind.Select
                && pipeQuery.Stages[11].Kind == GoogleSqlPipeOperatorKind.SetOperation
                && pipeQuery.Stages[12].Kind == GoogleSqlPipeOperatorKind.Call,
                "all 13 GoogleSQL |> pipe stages parsed with exact operator kinds");

            // Pipe chained directly onto WITH + SELECT
            var withPipe = ParseAndAssertRoundTrip("WITH x AS (SELECT 1 AS a) SELECT a FROM x |> WHERE a = 1 |> DISTINCT;", "WITH + SELECT + pipe");
            check((withPipe.Statements.Single() as GoogleSqlQueryStatement)?.Query is GoogleSqlWithQueryExpression { Body: GoogleSqlPipeQueryExpression },
                "WITH + SELECT |> pipe parsed cleanly");
        }

        // 5. Expressions: CASE, CAST/SAFE_CAST, EXTRACT, SUBSTRING, EXISTS, IN/UNNEST, window OVER, SAFE./NET. prefixes, named args, STRUCT/ARRAY constructors & nested >>
        {
            const string exprSql = """
                SELECT
                  CASE status WHEN 'a' THEN 1 ELSE 0 END AS simple_case,
                  CASE WHEN x > 0 THEN 'pos' WHEN x < 0 THEN 'neg' ELSE 'zero' END AS searched_case,
                  CAST(x AS INT64),
                  SAFE_CAST(ts AS STRING FORMAT 'YYYY-MM-DD' AT TIME ZONE 'UTC'),
                  EXTRACT(DAY FROM ts AT TIME ZONE 'UTC'),
                  EXTRACT(WEEK(MONDAY) FROM DATE '2026-01-05'),
                  SUBSTRING(name FROM 1 FOR 3),
                  SUBSTRING(name, 1, 3),
                  EXISTS (SELECT 1 FROM t2 WHERE t2.id = t1.id),
                  x IN UNNEST(@ids),
                  (a, b) IN ((1, 2), (3, 4)),
                  SAFE.PARSE_DATE('%Y-%m-%d', ds),
                  NET.HOST(url),
                  my_fn(first_arg => 10, second_arg => 'hi'),
                  ARRAY_AGG(val IGNORE NULLS ORDER BY ts DESC LIMIT 3),
                  SUM(amt) OVER (PARTITION BY grp ORDER BY ts ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING),
                  STRUCT<a INT64, b ARRAY<STRUCT<k STRING, v INT64>>>(1, [STRUCT('x' AS k, 2 AS v)]),
                  STRUCT(1 AS a, 'b' AS b,),
                  ARRAY<INT64>[1, 2, 3,],
                  [10, 20][SAFE_OFFSET(0)],
                  ARRAY(SELECT id FROM t2),
                  INTERVAL 7 DAY
                FROM t1;
                """;
            var exprScript = ParseAndAssertRoundTrip(exprSql, "complex expressions");
            var sel = ((GoogleSqlQueryStatement)exprScript.Statements.Single()).Query as GoogleSqlSelectExpression;
            check(sel is not null && sel.Items.Count == 22, $"all 22 complex expressions parsed (got {sel?.Items.Count})");

            var tokens = exprScript.DescendantTokens().ToList();
            check(tokens.Any(t => t.Text == "SAFE" && t.Role == GoogleSqlTokenRole.FunctionPrefix)
                && tokens.Any(t => t.Text == "PARSE_DATE" && t.Role == GoogleSqlTokenRole.FunctionName)
                && tokens.Any(t => t.Text == "NET" && t.Role == GoogleSqlTokenRole.FunctionPrefix)
                && tokens.Any(t => t.Text == "HOST" && t.Role == GoogleSqlTokenRole.FunctionName),
                "SAFE. and NET. prefixes classified as FunctionPrefix + FunctionName");
            check(tokens.Any(t => t.Text == "first_arg" && t.Role == GoogleSqlTokenRole.NamedArgument)
                && tokens.Any(t => t.Text == "second_arg" && t.Role == GoogleSqlTokenRole.NamedArgument),
                "named arguments (arg => val) classified as NamedArgument");

            // Verify STRUCT<...> constructor vs type spec distinction
            var structItem = ((GoogleSqlExpressionSelectItem)sel!.Items[16]).Expression as GoogleSqlStructConstructorExpression;
            check(structItem is not null && structItem.ExplicitType is GoogleSqlStructTypeNode { Fields.Count: 2 },
                "STRUCT<a INT64, b ARRAY<STRUCT<...>>>(...) distinguishes nested >> type spec and constructor");
            var arrItem = ((GoogleSqlExpressionSelectItem)sel.Items[18]).Expression as GoogleSqlArrayConstructorExpression;
            check(arrItem is not null && arrItem.ExplicitType is GoogleSqlArrayTypeNode,
                "ARRAY<INT64>[...] distinguishes type spec and array constructor");
            var tupleIn = ((GoogleSqlExpressionSelectItem)sel.Items[10]).Expression as GoogleSqlInExpression;
            check(tupleIn is not null && tupleIn.Expression is GoogleSqlStructConstructorExpression { StructKeyword: null, ExplicitType: null },
                "(a, b) tuple literal parsed as anonymous struct constructor");
        }

        // 6. AST Role Disambiguation (DATE, INTEGER, INT64, BOOL, DECIMAL, LEFT, NULL, unaliased outputs)
        {
            const string roleSql = """
                SELECT
                  DATE(created_at),
                  CAST(created_at AS DATE) AS as_date,
                  DATE '2026-01-01' AS lit_date,
                  date,
                  t.date,
                  integer,
                  int64,
                  bool,
                  decimal,
                  CAST(x AS INTEGER),
                  CAST(x AS INT64),
                  CAST(x AS BOOL),
                  CAST(x AS DECIMAL(18, 2)),
                  LEFT(name, 3),
                  NULL,
                  x IS NULL,
                  x IS NOT NULL
                FROM my_table t
                LEFT JOIN other_table o ON t.id = o.id;
                """;
            var roleScript = ParseAndAssertRoundTrip(roleSql, "AST role disambiguation");
            var sel = (GoogleSqlSelectExpression)((GoogleSqlQueryStatement)roleScript.Statements.Single()).Query;

            var dateCall = (GoogleSqlFunctionCallExpression)((GoogleSqlExpressionSelectItem)sel.Items[0]).Expression;
            check(dateCall.Name.Parts.Single().Role == GoogleSqlTokenRole.FunctionName, "DATE(created_at) has FunctionName role");

            var castDate = (GoogleSqlCastExpression)((GoogleSqlExpressionSelectItem)sel.Items[1]).Expression;
            check(castDate.CastKeyword.Role == GoogleSqlTokenRole.FunctionLikeKeyword
                && ((GoogleSqlSimpleTypeNode)castDate.TargetType).TypeName.Role == GoogleSqlTokenRole.TypeName,
                "CAST(x AS DATE) has FunctionLikeKeyword + TypeName roles");

            var litDate = (GoogleSqlTypedLiteralExpression)((GoogleSqlExpressionSelectItem)sel.Items[2]).Expression;
            check(((GoogleSqlSimpleTypeNode)litDate.Type).TypeName.Role == GoogleSqlTokenRole.TypeName,
                "DATE '2026-01-01' has TypeName role");

            var bareDate = (GoogleSqlExpressionSelectItem)sel.Items[3];
            check(bareDate.IsUnaliasedOutput
                && ((GoogleSqlIdentifierExpression)bareDate.Expression).Identifier.Role == GoogleSqlTokenRole.ColumnIdentifier,
                "bare column `date` has ColumnIdentifier role and IsUnaliasedOutput == true");

            var qualifiedDate = (GoogleSqlMemberAccessExpression)((GoogleSqlExpressionSelectItem)sel.Items[4]).Expression;
            check(qualifiedDate.Member.Role == GoogleSqlTokenRole.ColumnIdentifier, "t.date has ColumnIdentifier role");

            // INTEGER / INT64 / BOOL / DECIMAL as columns vs types
            for (var idx = 5; idx <= 8; idx++)
            {
                var colItem = (GoogleSqlExpressionSelectItem)sel.Items[idx];
                check(colItem.IsUnaliasedOutput
                    && ((GoogleSqlIdentifierExpression)colItem.Expression).Identifier.Role == GoogleSqlTokenRole.ColumnIdentifier,
                    $"column item {idx} classified as ColumnIdentifier");
            }
            for (var idx = 9; idx <= 12; idx++)
            {
                var castExpr = (GoogleSqlCastExpression)((GoogleSqlExpressionSelectItem)sel.Items[idx]).Expression;
                check(((GoogleSqlSimpleTypeNode)castExpr.TargetType).TypeName.Role == GoogleSqlTokenRole.TypeName,
                    $"CAST target type item {idx} classified as TypeName");
            }

            // LEFT() function vs LEFT JOIN keyword
            var leftFn = (GoogleSqlFunctionCallExpression)((GoogleSqlExpressionSelectItem)sel.Items[13]).Expression;
            var leftJoin = (GoogleSqlJoinTableExpression)sel.FromClause!.Source;
            check(leftFn.Name.Parts.Single().Role == GoogleSqlTokenRole.FunctionName
                && leftJoin.JoinModifiers.Single().Role == GoogleSqlTokenRole.Keyword,
                "LEFT(name, 3) is FunctionName while LEFT JOIN is Keyword");

            // Standalone NULL vs IS NULL / IS NOT NULL
            var standaloneNull = (GoogleSqlLiteralExpression)((GoogleSqlExpressionSelectItem)sel.Items[14]).Expression;
            var isNull = (GoogleSqlIsExpression)((GoogleSqlExpressionSelectItem)sel.Items[15]).Expression;
            var isNotNull = (GoogleSqlIsExpression)((GoogleSqlExpressionSelectItem)sel.Items[16]).Expression;
            check(standaloneNull.Token.Role == GoogleSqlTokenRole.LiteralKeyword
                && isNull.TargetKeyword.Role == GoogleSqlTokenRole.Keyword
                && isNotNull.TargetKeyword.Role == GoogleSqlTokenRole.Keyword,
                "standalone NULL is LiteralKeyword while IS [NOT] NULL is Keyword");

            // Aliased vs unaliased SELECT output items
            check(!((GoogleSqlExpressionSelectItem)sel.Items[1]).IsUnaliasedOutput
                && ((GoogleSqlExpressionSelectItem)sel.Items[0]).IsUnaliasedOutput,
                "IsUnaliasedOutput distinguishes aliased and unaliased SELECT output items");
        }

        // 7. DML: INSERT, UPDATE, DELETE, MERGE
        {
            const string dmlSql = """
                INSERT INTO ds.target (id, name) VALUES (1, 'a'), (2, DEFAULT);
                INSERT ds.target SELECT id, name FROM ds.src;
                UPDATE ds.target AS t
                SET t.name = s.name, count = count + 1
                FROM ds.src AS s
                WHERE t.id = s.id;
                DELETE FROM ds.target WHERE id = 99;
                MERGE INTO ds.target t
                USING ds.src s
                ON t.id = s.id
                WHEN MATCHED AND s.deleted THEN DELETE
                WHEN MATCHED THEN UPDATE SET name = s.name
                WHEN NOT MATCHED BY TARGET THEN INSERT (id, name) VALUES (s.id, s.name)
                WHEN NOT MATCHED BY SOURCE THEN DELETE;
                """;
            var dml = ParseAndAssertRoundTrip(dmlSql, "DML statements");
            check(dml.Statements.Count == 5
                && dml.Statements[0] is GoogleSqlInsertStatement { ValuesRows.Count: 2 }
                && dml.Statements[1] is GoogleSqlInsertStatement { SourceQuery: not null }
                && dml.Statements[2] is GoogleSqlUpdateStatement { Assignments.Count: 2, FromClause: not null, WhereClause: not null }
                && dml.Statements[3] is GoogleSqlDeleteStatement { WhereClause: not null }
                && dml.Statements[4] is GoogleSqlMergeStatement { WhenClauses.Count: 4 },
                "INSERT (VALUES + query), UPDATE (with FROM), DELETE, and 4-branch MERGE parsed");
        }

        // 8. DDL: TABLE (columns + OPTIONS + PARTITION BY + CLUSTER BY + AS), VIEW, MATERIALIZED VIEW, SQL UDF, JS UDF opaque body, PROCEDURE
        {
            const string ddlSql = """"
                CREATE OR REPLACE TABLE `proj.ds.events` (
                  event_id INT64 NOT NULL OPTIONS (description = 'pk'),
                  date DATE DEFAULT CURRENT_DATE(),
                  payload STRUCT<kind STRING, tags ARRAY<STRING>>,
                  PRIMARY KEY (event_id) NOT ENFORCED,
                )
                PARTITION BY DATE_TRUNC(date, MONTH)
                CLUSTER BY event_id
                OPTIONS (expiration_timestamp = TIMESTAMP '2027-01-01 00:00:00 UTC', require_partition_filter = true);

                CREATE TEMP TABLE tmp_summary
                PARTITION BY dt
                AS SELECT DATE(ts) AS dt, COUNT(*) AS cnt FROM `proj.ds.events` GROUP BY 1;

                CREATE OR REPLACE VIEW ds.v_events (event_id OPTIONS (description = 'id'), date)
                OPTIONS (description = 'view')
                AS SELECT event_id, date FROM `proj.ds.events`;

                CREATE MATERIALIZED VIEW IF NOT EXISTS ds.mv_events
                PARTITION BY dt
                CLUSTER BY event_id
                AS SELECT DATE(ts) AS dt, event_id FROM `proj.ds.events`;

                CREATE TEMP FUNCTION add_tax(x NUMERIC) RETURNS NUMERIC AS (x * 1.08);

                CREATE OR REPLACE TEMP FUNCTION parse_custom(raw STRING)
                RETURNS STRUCT<ok BOOL, val INT64>
                LANGUAGE js
                OPTIONS (library = ['gs://bucket/helper.js'])
                AS r"""
                  // JS body with ; ' " /* not SQL */
                  if (!raw) { return { ok: false, val: 0 }; }
                  return { ok: true, val: parseInt(raw, 10) };
                """;

                CREATE OR REPLACE PROCEDURE ds.refresh_data(IN target_dt DATE, OUT rows_done INT64)
                OPTIONS (strict_mode = false)
                BEGIN
                  DECLARE cnt INT64 DEFAULT 0;
                  SET rows_done = cnt;
                END;
                """";
            var ddl = ParseAndAssertRoundTrip(ddlSql, "DDL statements including JS UDF opaque body");
            check(ddl.Statements.Count == 7, $"all 7 DDL statements parsed (got {ddl.Statements.Count})");

            var tbl = ddl.Statements[0] as GoogleSqlCreateStatement;
            check(tbl is not null
                && tbl.ObjectKind == GoogleSqlCreateObjectKind.Table
                && tbl.Columns?.Elements.Count == 4
                && tbl.Columns.Elements[0] is GoogleSqlColumnDefinition { Options: not null }
                && tbl.Columns.Elements[1] is GoogleSqlColumnDefinition { Name.Role: GoogleSqlTokenRole.DdlDefinitionName, Type: GoogleSqlSimpleTypeNode { TypeName.Role: GoogleSqlTokenRole.TypeName } }
                && tbl.PartitionBy is not null
                && tbl.ClusterBy is not null
                && tbl.Options?.Items.Count == 2,
                "CREATE TABLE parses column defs, column OPTIONS, table constraint, PARTITION BY, CLUSTER BY, table OPTIONS");

            var ctas = ddl.Statements[1] as GoogleSqlCreateStatement;
            check(ctas is not null && ctas.AsQuery is not null && ctas.PartitionBy is not null, "CREATE TEMP TABLE AS SELECT parsed");

            var view = ddl.Statements[2] as GoogleSqlCreateStatement;
            check(view is not null && view.ObjectKind == GoogleSqlCreateObjectKind.View && view.Columns?.Elements.Count == 2 && view.AsQuery is not null,
                "CREATE VIEW with typeless column list and OPTIONS parsed");

            var mv = ddl.Statements[3] as GoogleSqlCreateStatement;
            check(mv is not null && mv.ObjectKind == GoogleSqlCreateObjectKind.MaterializedView && mv.IfNotExistsKeywords.Count == 3,
                "CREATE MATERIALIZED VIEW IF NOT EXISTS parsed");

            var sqlUdf = ddl.Statements[4] as GoogleSqlCreateStatement;
            check(sqlUdf is not null && sqlUdf.ObjectKind == GoogleSqlCreateObjectKind.Function && sqlUdf.AsExpression is not null,
                "SQL UDF AS (expr) parsed");

            var jsUdf = ddl.Statements[5] as GoogleSqlCreateStatement;
            check(jsUdf is not null
                && jsUdf.LanguageClause?.LanguageName.Text.Equals("js", StringComparison.OrdinalIgnoreCase) == true
                && jsUdf.OpaqueBody is not null
                && jsUdf.OpaqueBody.BodyToken.Role == GoogleSqlTokenRole.OpaqueBody
                && jsUdf.OpaqueBody.BodyToken.Text.Contains("parseInt(raw, 10)", StringComparison.Ordinal),
                "JS UDF LANGUAGE js AS r\"\"\"...\"\"\" preserved verbatim as OpaqueBody");

            var proc = ddl.Statements[6] as GoogleSqlCreateStatement;
            check(proc is not null
                && proc.ObjectKind == GoogleSqlCreateObjectKind.Procedure
                && proc.Parameters?.Parameters.Count == 2
                && proc.ProcedureBody?.Statements.Count == 2,
                "CREATE PROCEDURE with IN/OUT params, OPTIONS, and BEGIN...END body parsed");
        }

        // 9. Scripting: DECLARE, SET, BEGIN/EXCEPTION/END, IF/ELSEIF/ELSE, LOOP, WHILE, FOR, REPEAT, CALL, EXECUTE IMMEDIATE, RAISE, transactions
        {
            const string scriptSql = """
                DECLARE i INT64 DEFAULT 0;
                DECLARE a, b STRING DEFAULT 'x';
                DECLARE items ARRAY<STRUCT<k STRING, v INT64>> DEFAULT [STRUCT('a', 1)];
                SET (a, b) = ('p', 'q');
                SET @@dataset_id = 'analytics';

                BEGIN TRANSACTION;
                COMMIT TRANSACTION;
                ROLLBACK TRANSACTION;

                outer_blk: BEGIN
                  IF i = 0 THEN
                    SET i = 1;
                  ELSEIF i = 1 THEN
                    SET i = 2;
                  ELSE
                    RAISE USING MESSAGE = 'unexpected';
                  END IF;

                  WHILE i < 3 DO
                    SET i = i + 1;
                  END WHILE;

                  my_loop: LOOP
                    LEAVE my_loop;
                  END LOOP my_loop;

                  FOR rec IN (SELECT 1 AS n) DO
                    CALL ds.log_step(rec.n, mode => 'fast');
                  END FOR;

                  REPEAT
                    SET i = i + 1;
                  UNTIL i >= 5
                  END REPEAT;

                  EXECUTE IMMEDIATE 'SELECT @x' INTO i USING 42 AS x;
                EXCEPTION WHEN ERROR THEN
                  SELECT @@error.message;
                  RAISE;
                END outer_blk;
                """;
            var sc = ParseAndAssertRoundTrip(scriptSql, "full BigQuery scripting blocks");
            check(sc.Statements.Count == 9
                && sc.Statements[0] is GoogleSqlDeclareStatement
                && sc.Statements[1] is GoogleSqlDeclareStatement { Variables.Count: 2 }
                && sc.Statements[2] is GoogleSqlDeclareStatement { Type: GoogleSqlArrayTypeNode }
                && sc.Statements[3] is GoogleSqlSetStatement
                && sc.Statements[4] is GoogleSqlSetStatement
                && sc.Statements[5] is GoogleSqlTransactionStatement
                && sc.Statements[6] is GoogleSqlTransactionStatement
                && sc.Statements[7] is GoogleSqlTransactionStatement
                && sc.Statements[8] is GoogleSqlBeginEndStatement { Label.Label.Text: "outer_blk", Statements.Count: 6, ExceptionClause.Statements.Count: 2 },
                "all scripting statements (DECLARE, SET, transactions, labeled BEGIN/EXCEPTION/END, IF/ELSEIF/ELSE, WHILE, LOOP, FOR, REPEAT, CALL, EXECUTE IMMEDIATE, RAISE) parsed");
        }

        // 10. Fail-closed recovery on syntax errors, sibling survival, templates (Dataform/dbt), unterminated literals, depth > 128, oversized > 1,000,000
        {
            // Broken statement 1 + valid sibling statement 2
            var brokenSibling = ParseAndAssertRoundTrip("SELECT 1 + * 2; SELECT 42 AS ok;", "syntax error + valid sibling", expectClean: false);
            check(brokenSibling.Statements.Count == 2
                && brokenSibling.Statements[0] is GoogleSqlUnparsedStatement
                && brokenSibling.Statements[1] is GoogleSqlQueryStatement
                && brokenSibling.HasErrors,
                "broken statement falls back to UnparsedStatement while valid sibling SELECT still parses");

            // Dataform & dbt templates
            var dataform = ParseAndAssertRoundTrip("SELECT * FROM ${ref('orders')}; SELECT 1;", "Dataform template + valid sibling", expectClean: false);
            check(dataform.Statements.Count == 2
                && dataform.Statements[0] is GoogleSqlUnparsedStatement { Reason.Code: GoogleSqlDiagnosticCode.TemplateSyntaxDetected }
                && dataform.Statements[1] is GoogleSqlQueryStatement,
                "Dataform ${ref(...)} fails closed safely without crashing and sibling statement parses");

            var dbt = ParseAndAssertRoundTrip("SELECT * FROM {{ ref('orders') }} {% if is_incremental() %} WHERE dt > '2026-01-01' {% endif %}; SELECT 2;", "dbt template + valid sibling", expectClean: false);
            check(dbt.Statements.Count == 2
                && dbt.Statements[0] is GoogleSqlUnparsedStatement { Reason.Code: GoogleSqlDiagnosticCode.TemplateSyntaxDetected }
                && dbt.Statements[1] is GoogleSqlQueryStatement,
                "dbt {{ ... }} / {% ... %} fails closed safely without crashing and sibling statement parses");

            // Unterminated string, backtick, and block comment
            var unterminatedStr = ParseAndAssertRoundTrip("SELECT 'unclosed\n; SELECT 1;", "unterminated single-quoted string", expectClean: false);
            check(unterminatedStr.Diagnostics.Any(d => d.Code == GoogleSqlDiagnosticCode.UnterminatedString)
                && unterminatedStr.Statements[0] is GoogleSqlUnparsedStatement
                && unterminatedStr.Statements[1] is GoogleSqlQueryStatement,
                "unterminated string emits UnterminatedString diagnostic, fails closed, and sibling statement parses");

            var unterminatedTick = ParseAndAssertRoundTrip("SELECT `unclosed\n; SELECT 1;", "unterminated backtick", expectClean: false);
            check(unterminatedTick.Diagnostics.Any(d => d.Code == GoogleSqlDiagnosticCode.UnterminatedIdentifier)
                && unterminatedTick.Statements[0] is GoogleSqlUnparsedStatement,
                "unterminated backtick emits UnterminatedIdentifier diagnostic");

            var unterminatedComment = ParseAndAssertRoundTrip("SELECT 1; /* unclosed comment", "unterminated trailing block comment", expectClean: false);
            check(unterminatedComment.Statements is [GoogleSqlQueryStatement]
                && unterminatedComment.Diagnostics.Any(d => d.Code == GoogleSqlDiagnosticCode.UnterminatedBlockComment),
                "unterminated trailing block comment emits diagnostic while preceding SELECT parses");

            // Deeply nested parens (> 128) + valid sibling
            var deepSql = "SELECT " + new string('(', 200) + "1" + new string(')', 200) + "; SELECT 99;";
            var deep = ParseAndAssertRoundTrip(deepSql, "deep nesting > 128 + valid sibling", expectClean: false);
            check(deep.Statements.Count == 2
                && deep.Statements[0] is GoogleSqlUnparsedStatement { Reason.Code: GoogleSqlDiagnosticCode.NestingDepthExceeded }
                && deep.Statements[1] is GoogleSqlQueryStatement,
                "nesting depth > 128 fails closed with NestingDepthExceeded without stack overflow and sibling statement parses");

            // Deeply nested unary NOT and ARRAY<...> types (> 128) also fail closed cleanly
            var deepNot = ParseAndAssertRoundTrip("SELECT " + string.Concat(Enumerable.Repeat("NOT ", 200)) + "TRUE; SELECT 1;", "deep unary NOT > 128", expectClean: false);
            check(deepNot.Statements.Count == 2
                && deepNot.Statements[0] is GoogleSqlUnparsedStatement { Reason.Code: GoogleSqlDiagnosticCode.NestingDepthExceeded }
                && deepNot.Statements[1] is GoogleSqlQueryStatement,
                "deep unary NOT chains > 128 fail closed with NestingDepthExceeded and sibling parses");

            var deepType = ParseAndAssertRoundTrip("DECLARE x " + string.Concat(Enumerable.Repeat("ARRAY<", 160)) + "INT64" + new string('>', 160) + "; SELECT 1;", "deep ARRAY<> type > 128", expectClean: false);
            check(deepType.Statements.Count == 2
                && deepType.Statements[0] is GoogleSqlUnparsedStatement { Reason.Code: GoogleSqlDiagnosticCode.NestingDepthExceeded }
                && deepType.Statements[1] is GoogleSqlQueryStatement,
                "deep nested ARRAY<...> types > 128 fail closed with NestingDepthExceeded and sibling parses");

            // Additional GoogleSQL edge cases: anonymous STRUCT<INT64, STRING>, empty OVER (), FOR SYSTEM_TIME + TABLESAMPLE, DECLARE without type, UNNEST WITH OFFSET without AS
            const string edgeSql = """
                DECLARE inferred DEFAULT 123;
                SELECT
                  CAST(NULL AS STRUCT<INT64, STRING>),
                  SUM(x) OVER (),
                  pos
                FROM `proj.ds.tbl` FOR SYSTEM_TIME AS OF TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 1 HOUR) AS snap TABLESAMPLE SYSTEM (10 PERCENT),
                UNNEST(snap.arr) elem WITH OFFSET pos;
                """;
            var edge = ParseAndAssertRoundTrip(edgeSql, "anonymous STRUCT type, empty OVER (), FOR SYSTEM_TIME + TABLESAMPLE, bare DECLARE DEFAULT");
            check(edge.Statements.Count == 2
                && edge.Statements[0] is GoogleSqlDeclareStatement { Type: null, DefaultExpression: not null }
                && edge.Statements[1] is GoogleSqlQueryStatement,
                "edge-case GoogleSQL constructs parse cleanly");

            // BigQuery's grammar puts FOR SYSTEM_TIME AS OF after the table's alias (`t AS o FOR SYSTEM_TIME AS OF ts`), which
            // failed to parse, so the formatter skipped the statement with a warning; the form before the alias still parses.
            foreach (var (sql, afterAlias) in new[]
            {
                ("SELECT o.id FROM `p.raw.orders` AS o FOR SYSTEM_TIME AS OF TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 1 HOUR) WHERE o.x = 1;", true),
                ("SELECT * FROM t t1 FOR SYSTEM_TIME AS OF '2024-01-01' TABLESAMPLE SYSTEM (10 PERCENT);", true),
                ("SELECT * FROM t FOR SYSTEM_TIME AS OF '2024-01-01' AS t1;", false)
            })
            {
                var parsed = ParseAndAssertRoundTrip(sql, $"FOR SYSTEM_TIME AS OF beside an alias: {sql}");
                check(parsed.Statements is [GoogleSqlQueryStatement { Query: GoogleSqlSelectExpression { FromClause.Source: GoogleSqlTableReference { ForSystemTime: not null, Alias: not null } tr } }]
                    && tr.ForSystemTimeAfterAlias == afterAlias,
                    $"FOR SYSTEM_TIME AS OF parses {(afterAlias ? "after" : "before")} the alias: {sql}");
            }
            var twice = ParseAndAssertRoundTrip("SELECT * FROM t AS t1 FOR SYSTEM_TIME AS OF '2024-01-01' FOR SYSTEM_TIME AS OF '2024-01-02';",
                "two FOR SYSTEM_TIME AS OF clauses", expectClean: false);
            check(twice.HasErrors || twice.HasUnparsedStatements, "A table takes one FOR SYSTEM_TIME AS OF, before or after its alias");

            // Oversized input (> 1,000,000 chars) + consistent EOF offset/line/column
            var oversizedSql = "SELECT '" + new string('a', GoogleSqlParser.DefaultMaxInputLength) + "';";
            var oversized = ParseAndAssertRoundTrip(oversizedSql, "oversized > 1,000,000 chars", expectClean: false);
            check(oversized.Statements.Count == 1
                && oversized.Statements[0] is GoogleSqlUnparsedStatement { Reason.Code: GoogleSqlDiagnosticCode.InputTooLong }
                && oversized.Diagnostics.Single().Code == GoogleSqlDiagnosticCode.InputTooLong
                && oversized.EndOfFile.Start == 0
                && oversized.EndOfFile.Line == 1
                && oversized.EndOfFile.Column == 1,
                "oversized input > 1,000,000 chars returns InputTooLong fail-closed UnparsedStatement with consistent EOF (0, L1C1) and exact round-trip");

            var oversizedNewlines = new string('\n', GoogleSqlParser.DefaultMaxInputLength + 1);
            var oversizedNl = ParseAndAssertRoundTrip(oversizedNewlines, "oversized 1,000,001 newlines", expectClean: false);
            check(oversizedNl.EndOfFile.Start == 0 && oversizedNl.EndOfFile.Line == 1 && oversizedNl.EndOfFile.Column == 1,
                "oversized newline-only input keeps consistent EOF offset/line/column (0, L1C1)");
        }

        // 11. Adversarial review regressions (C1-C3, H4-H5, M6-M10, L11-L15)
        {
            // C1: 40 nested unclosed IF blocks must recover linearly (verified via work counter, not a loose wall-clock cap)
            var unclosedIfs = string.Concat(Enumerable.Repeat("IF 1 THEN SELECT 1; ", 40));
            var (unclosedIfResult, c1Stats) = GoogleSqlParser.ParseWithStats(unclosedIfs);
            check(string.Equals(unclosedIfResult.ToFullText(), unclosedIfs, StringComparison.Ordinal)
                && unclosedIfResult.HasErrors
                && unclosedIfResult.HasUnparsedStatements
                && c1Stats.TotalSteps <= c1Stats.TokenCount * 3,
                $"C1: 40 nested unclosed IF blocks recover linearly (steps={c1Stats.TotalSteps}, tokens={c1Stats.TokenCount})");

            // C2: 30-deep nested SUBSTRING(SUBSTRING(..., 1, 2), 1, 2) must parse cleanly with zero backtracking
            var nestedSub = "s";
            for (var i = 0; i < 30; i++) nestedSub = $"SUBSTRING({nestedSub}, 1, 2)";
            var nestedSubSql = $"SELECT {nestedSub} FROM t;";
            var (nestedSubResult, c2Stats) = GoogleSqlParser.ParseWithStats(nestedSubSql);
            var subSel = (GoogleSqlSelectExpression)((GoogleSqlQueryStatement)nestedSubResult.Statements.Single()).Query;
            check(string.Equals(nestedSubResult.ToFullText(), nestedSubSql, StringComparison.Ordinal)
                && !nestedSubResult.HasErrors
                && ((GoogleSqlExpressionSelectItem)subSel.Items.Single()).Expression is GoogleSqlFunctionCallExpression
                && c2Stats.RewoundTokens == 0
                && c2Stats.TotalSteps <= c2Stats.TokenCount * 2,
                $"C2: 30-deep nested SUBSTRING parses cleanly with zero backtracking (steps={c2Stats.TotalSteps}, tokens={c2Stats.TokenCount})");

            // C3 Path A: Deeply nested INTERVAL must hit NestingDepthExceeded cleanly (never StackOverflow)
            var deepIntervalSql = "SELECT " + string.Concat(Enumerable.Repeat("INTERVAL ", 200)) + "1" + string.Concat(Enumerable.Repeat(" DAY", 200)) + "; SELECT 1;";
            var deepInterval = ParseAndAssertRoundTrip(deepIntervalSql, "C3a: deeply nested INTERVAL", expectClean: false);
            check(deepInterval.Statements.Count == 2
                && deepInterval.Statements[0] is GoogleSqlUnparsedStatement { Reason.Code: GoogleSqlDiagnosticCode.NestingDepthExceeded }
                && deepInterval.Statements[1] is GoogleSqlQueryStatement,
                "C3a: deeply nested INTERVAL hits NestingDepthExceeded cleanly and sibling statement parses");

            // C3 Path B: 30,000-term flat binary addition chain & 30,000-segment member-access chain (ToFullText, DescendantTokens, Span, TryExtractName)
            var flatAddSql = "SELECT " + string.Join(" + ", Enumerable.Repeat("1", 30_000)) + ";";
            var flatAdd = ParseAndAssertRoundTrip(flatAddSql, "C3b: 30,000-term flat binary addition chain");
            var flatAddSpan = flatAdd.Span;
            var flatAddTokCount = flatAdd.DescendantTokens().Count();
            check(flatAddSpan.Length == flatAddSql.Length && flatAddTokCount > 60_000,
                $"C3b: 30,000-term flat binary chain traverses iteratively (Span={flatAddSpan.Length}, Tokens={flatAddTokCount})");

            var flatMemberSql = "SELECT a" + string.Concat(Enumerable.Repeat(".b", 30_000)) + ".* FROM t;";
            var flatMember = ParseAndAssertRoundTrip(flatMemberSql, "C3b: 30,000-segment flat member chain + TryExtractName");
            var flatMemberSpan = flatMember.Span;
            var flatMemberSel = (GoogleSqlSelectExpression)((GoogleSqlQueryStatement)flatMember.Statements.Single()).Query;
            check(flatMemberSpan.Length == flatMemberSql.Length
                && flatMemberSel.Items.Single() is GoogleSqlStarSelectItem { Qualifier.Segments.Count: 30_001 },
                "C3b: 30,000-segment member-access chain + TryExtractName + Span run iteratively without StackOverflow");

            // H4: Unquoted hyphenated BigQuery project IDs in FROM/DDL/CALL (including e2 dataset names; while a - b and x-1.e2 remain subtraction)
            const string hyphenSql = """
                SELECT a - b AS diff, x-1.e2 AS sub_float, 5.e3 AS sci_float
                FROM bigquery-public-data.samples.shakespeare AS s;
                CREATE TABLE my-proj-123.ds.tbl (id INT64);
                SELECT * FROM my-proj-1.e2.t;
                SELECT * FROM my-proj-1.d2.t;
                CREATE SCHEMA my-proj-1.e2;
                CALL my-proj-1.e2.run_job(1);
                """;
            var hyphen = ParseAndAssertRoundTrip(hyphenSql, "H4: unquoted hyphenated BigQuery project IDs (including my-proj-1.e2.t) + subtraction");
            check(hyphen.Statements.Count == 6, $"H4: all 6 hyphenated-project statements parsed (got {hyphen.Statements.Count})");
            var hyphenSel = (GoogleSqlSelectExpression)((GoogleSqlQueryStatement)hyphen.Statements[0]).Query;
            var diffItem = (GoogleSqlExpressionSelectItem)hyphenSel.Items[0];
            var subFloatItem = (GoogleSqlExpressionSelectItem)hyphenSel.Items[1];
            var sciFloatItem = (GoogleSqlExpressionSelectItem)hyphenSel.Items[2];
            var tblRef = (GoogleSqlTableReference)hyphenSel.FromClause!.Source;
            var hyphenDdl = (GoogleSqlCreateStatement)hyphen.Statements[1];
            var e2Ref = (GoogleSqlTableReference)((GoogleSqlSelectExpression)((GoogleSqlQueryStatement)hyphen.Statements[2]).Query).FromClause!.Source;
            var d2Ref = (GoogleSqlTableReference)((GoogleSqlSelectExpression)((GoogleSqlQueryStatement)hyphen.Statements[3]).Query).FromClause!.Source;
            var e2Schema = (GoogleSqlCreateStatement)hyphen.Statements[4];
            var e2Call = (GoogleSqlCallStatement)hyphen.Statements[5];
            check(diffItem.Expression is GoogleSqlBinaryExpression { Operators: [{ Kind: GoogleSqlTokenKind.Minus }] }
                && subFloatItem.Expression is GoogleSqlBinaryExpression { Operators: [{ Kind: GoogleSqlTokenKind.Minus }], Right: GoogleSqlLiteralExpression { Token.Text: "1.e2" } }
                && sciFloatItem.Expression is GoogleSqlLiteralExpression { Token.Text: "5.e3" }
                && tblRef.Name.Segments.Count == 3
                && tblRef.Name.Segments[0].Text == "bigquery-public-data"
                && hyphenDdl.Name.Segments.Count == 3
                && hyphenDdl.Name.Segments[0].Text == "my-proj-123"
                && e2Ref.Name.Segments.Count == 3 && e2Ref.Name.Segments[0].Text == "my-proj-1" && e2Ref.Name.Segments[1].Text == "e2" && e2Ref.Name.Segments[2].Text == "t"
                && d2Ref.Name.Segments.Count == 3 && d2Ref.Name.Segments[0].Text == "my-proj-1" && d2Ref.Name.Segments[1].Text == "d2" && d2Ref.Name.Segments[2].Text == "t"
                && e2Schema.Name.Segments.Count == 2 && e2Schema.Name.Segments[0].Text == "my-proj-1" && e2Schema.Name.Segments[1].Text == "e2"
                && e2Call.ProcedureName.Segments.Count == 3 && e2Call.ProcedureName.Segments[0].Text == "my-proj-1" && e2Call.ProcedureName.Segments[1].Text == "e2" && e2Call.ProcedureName.Segments[2].Text == "run_job",
                "H4: my-proj-1.e2.t, my-proj-1.d2.t, my-proj-1.e2, and CALL my-proj-1.e2.run_job split cleanly while x-1.e2 and 5.e3 remain float literals");

            // M2: Non-integer floats or double dots inside hyphenated project IDs must fail closed (never produce clean 2-segment refs)
            foreach (var badHyphen in new[]
            {
                "SELECT * FROM my-proj-1.5.t;",
                "SELECT * FROM my-proj-1.e+2.t;",
                "SELECT * FROM my-proj-1..t;"
            })
            {
                var badHyphenRes = ParseAndAssertRoundTrip(badHyphen, $"M2 invalid hyphenated project: {badHyphen}", expectClean: false);
                check(badHyphenRes.HasErrors && badHyphenRes.Statements is [GoogleSqlUnparsedStatement],
                    $"M2: invalid non-integer hyphenated project fails closed: {badHyphen}");
            }

            // H5: Parenthesized expressions containing subqueries (never misclassified as parenthesized queries)
            const string parenSubquerySql = """
                SELECT ((SELECT 1) + 2) AS sum_val
                FROM t
                WHERE ((SELECT COUNT(*) FROM t2) > 0)
                  AND x IN ((SELECT 1), (SELECT 2));
                CREATE TEMP FUNCTION add_one(x INT64) RETURNS INT64 AS ((SELECT 1) + x);
                SELECT ((SELECT 1) UNION ALL (SELECT 2)) AS valid_paren_query;
                """;
            var parenSub = ParseAndAssertRoundTrip(parenSubquerySql, "H5: parenthesized expressions with subqueries + UDF");
            var h5Sel = (GoogleSqlSelectExpression)((GoogleSqlQueryStatement)parenSub.Statements[0]).Query;
            var h5Udf = (GoogleSqlCreateStatement)parenSub.Statements[1];
            check(((GoogleSqlExpressionSelectItem)h5Sel.Items.Single()).Expression is GoogleSqlParenthesizedExpression { Inner: GoogleSqlBinaryExpression }
                && h5Udf.AsExpression is { Expression: GoogleSqlBinaryExpression },
                "H5: ((SELECT 1) + 2), ((SELECT COUNT(*) FROM t2) > 0), IN ((SELECT 1), (SELECT 2)), and UDF AS ((SELECT 1) + x) parse cleanly");

            // M6: Implicit array UNNEST in FROM with WITH OFFSET
            const string implicitUnnestSql = "SELECT o.id, item, pos FROM orders o, o.items AS item WITH OFFSET AS pos;";
            var implicitUnnest = ParseAndAssertRoundTrip(implicitUnnestSql, "M6: implicit array UNNEST WITH OFFSET");
            var m6Sel = (GoogleSqlSelectExpression)((GoogleSqlQueryStatement)implicitUnnest.Statements.Single()).Query;
            check(m6Sel.FromClause?.Source is GoogleSqlJoinTableExpression { Right: GoogleSqlTableReference { WithOffset.Alias.Alias.Text: "pos" } },
                "M6: implicit array UNNEST in FROM parses WITH OFFSET AS pos on GoogleSqlTableReference");

            // M7: DECIMAL and BIGDECIMAL typed literals
            const string decLitSql = "SELECT DECIMAL '12.34' AS d, BIGDECIMAL '999999999999.123456' AS bd;";
            var decLit = ParseAndAssertRoundTrip(decLitSql, "M7: DECIMAL and BIGDECIMAL typed literals");
            var m7Sel = (GoogleSqlSelectExpression)((GoogleSqlQueryStatement)decLit.Statements.Single()).Query;
            check(((GoogleSqlExpressionSelectItem)m7Sel.Items[0]).Expression is GoogleSqlTypedLiteralExpression
                && ((GoogleSqlExpressionSelectItem)m7Sel.Items[1]).Expression is GoogleSqlTypedLiteralExpression,
                "M7: DECIMAL '...' and BIGDECIMAL '...' parse as GoogleSqlTypedLiteralExpression");

            // M8: Empty clause lists MUST fail closed with diagnostics (never clean ASTs)
            foreach (var invalidEmpty in new[]
            {
                "SELECT 1 ORDER BY;",
                "SELECT 1 GROUP BY ORDER BY 1;",
                "UPDATE t SET;",
                "SELECT 1 WHERE x IN ();",
                "CASE END CASE;",
                "SELECT * EXCEPT () FROM t;",
                "FROM t |> UNION ALL;"
            })
            {
                var bad = ParseAndAssertRoundTrip(invalidEmpty, $"M8 empty clause: {invalidEmpty}", expectClean: false);
                check(bad.HasErrors && bad.HasUnparsedStatements, $"M8: empty clause fails closed: {invalidEmpty}");
            }

            // M9: Broken CASE expression inside BEGIN...END does not prematurely close the enclosing block
            const string brokenCaseInBlockSql = """
                BEGIN
                  SELECT CASE WHEN x = 1 THEN + * 2 ELSE 3 END;
                  SELECT 42 AS survived;
                END;
                SELECT 99 AS after_block;
                """;
            var brokenCase = ParseAndAssertRoundTrip(brokenCaseInBlockSql, "M9: broken CASE inside BEGIN...END", expectClean: false);
            check(brokenCase.Statements.Count == 2
                && brokenCase.Statements[0] is GoogleSqlBeginEndStatement { Statements: [GoogleSqlUnparsedStatement, GoogleSqlQueryStatement] }
                && brokenCase.Statements[1] is GoogleSqlQueryStatement,
                "M9: RecoverUnparsedStatement tracks caseDepth so broken CASE stays inside BEGIN...END and sibling statements survive");

            // M10: Diagnostic messages NEVER leak raw SQL text, identifiers, or literal values
            const string secretSql = "SELECT 'SUPER_SECRET_VALUE_999' + * 2; BOGUS_SENSITIVE_IDENT_777 123;";
            var secretParsed = ParseAndAssertRoundTrip(secretSql, "M10: diagnostic redaction", expectClean: false);
            check(secretParsed.Diagnostics.Count >= 2
                && secretParsed.Diagnostics.All(d =>
                    !d.Message.Contains("SUPER_SECRET_VALUE_999", StringComparison.Ordinal)
                    && !d.Message.Contains("BOGUS_SENSITIVE_IDENT_777", StringComparison.Ordinal)),
                "M10: diagnostic messages never interpolate raw SQL text, identifiers, or literal values");

            // L11: |> TABLESAMPLE and |> HASH JOIN / |> LOOKUP JOIN
            const string pipeExtSql = """
                FROM ds.events
                |> TABLESAMPLE SYSTEM (10 PERCENT)
                |> HASH JOIN ds.users AS u ON user_id = u.id
                |> LOOKUP JOIN ds.geo AS g USING (country_code);
                """;
            var pipeExt = ParseAndAssertRoundTrip(pipeExtSql, "L11: pipe TABLESAMPLE + HASH/LOOKUP JOIN");
            var pipeExtQ = (GoogleSqlPipeQueryExpression)((GoogleSqlQueryStatement)pipeExt.Statements.Single()).Query;
            check(pipeExtQ.Stages.Count == 3
                && pipeExtQ.Stages[0].Kind == GoogleSqlPipeOperatorKind.TableSample
                && pipeExtQ.Stages[1].Kind == GoogleSqlPipeOperatorKind.Join
                && pipeExtQ.Stages[2].Kind == GoogleSqlPipeOperatorKind.Join,
                "L11: |> TABLESAMPLE, |> HASH JOIN, and |> LOOKUP JOIN parse cleanly");

            // L12: Columns named `primary`/`foreign` + DDL modifiers inside STRUCT<...>
            const string structModSql = """
                CREATE TABLE ds.t (
                  primary STRING,
                  foreign BOOL,
                  meta STRUCT<code STRING NOT NULL OPTIONS (description = 'c'), rank INT64 DEFAULT 0>,
                  nested ARRAY<STRUCT<x INT64 DEFAULT 0>>,
                  PRIMARY KEY (primary) NOT ENFORCED
                );
                """;
            var structMod = ParseAndAssertRoundTrip(structModSql, "L12: primary/foreign column names + STRUCT field modifiers");
            var l12Tbl = (GoogleSqlCreateStatement)structMod.Statements.Single();
            check(l12Tbl.Columns?.Elements.Count == 5
                && l12Tbl.Columns.Elements[0] is GoogleSqlColumnDefinition { Name.Text: "primary" }
                && l12Tbl.Columns.Elements[1] is GoogleSqlColumnDefinition { Name.Text: "foreign" }
                && l12Tbl.Columns.Elements[2] is GoogleSqlColumnDefinition { Type: GoogleSqlStructTypeNode { Fields.Count: 2 } }
                && l12Tbl.Columns.Elements[3] is GoogleSqlColumnDefinition { Type: GoogleSqlArrayTypeNode { ElementType: GoogleSqlStructTypeNode { Fields.Count: 1 } } }
                && l12Tbl.Columns.Elements[4] is GoogleSqlTableConstraint,
                "L12: primary/foreign columns distinguish from PRIMARY/FOREIGN KEY constraints and STRUCT fields support NOT NULL/DEFAULT/OPTIONS");

            // L13: CREATE TABLE ... CLONE ... FOR SYSTEM_TIME AS OF ... OPTIONS (...)
            const string cloneSql = "CREATE TABLE ds.backup CLONE ds.src FOR SYSTEM_TIME AS OF TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 1 HOUR) OPTIONS (description = 'snap');";
            var clone = ParseAndAssertRoundTrip(cloneSql, "L13: CLONE FOR SYSTEM_TIME AS OF + OPTIONS");
            check(clone.Statements.Single() is GoogleSqlCreateStatement { Options.Items.Count: 1 },
                "L13: CLONE FOR SYSTEM_TIME AS OF does not truncate at AS OF and preserves trailing OPTIONS");

            // L14: CALL ds.proc() assigns FunctionPrefix + FunctionName
            var callScript = ParseAndAssertRoundTrip("CALL my-proj-123.ds.refresh_proc(1);", "L14: CALL prefix roles");
            var callStmt = (GoogleSqlCallStatement)callScript.Statements.Single();
            check(callStmt.ProcedureName.Segments.Count == 3
                && callStmt.ProcedureName.Segments[0].Tokens.All(t => t.Role == GoogleSqlTokenRole.FunctionPrefix)
                && callStmt.ProcedureName.Segments[1].Tokens.All(t => t.Role == GoogleSqlTokenRole.FunctionPrefix)
                && callStmt.ProcedureName.Segments[2].Tokens.Single().Role == GoogleSqlTokenRole.FunctionName,
                "L14: CALL assigns FunctionPrefix to prefix segments and FunctionName to procedure name");

            // L15: || has multiplicative precedence (higher than +) & LIKE ANY/ALL UNNEST(...)
            const string precLikeSql = "SELECT a + b || c, name LIKE ANY UNNEST(['a%', 'b%']), name NOT LIKE ALL UNNEST(@pats) FROM t;";
            var precLike = ParseAndAssertRoundTrip(precLikeSql, "L15: || multiplicative precedence + LIKE ANY/ALL UNNEST");
            var l15Sel = (GoogleSqlSelectExpression)((GoogleSqlQueryStatement)precLike.Statements.Single()).Query;
            var concatPrec = ((GoogleSqlExpressionSelectItem)l15Sel.Items[0]).Expression as GoogleSqlBinaryExpression;
            var likeAny = ((GoogleSqlExpressionSelectItem)l15Sel.Items[1]).Expression as GoogleSqlBinaryExpression;
            var likeAll = ((GoogleSqlExpressionSelectItem)l15Sel.Items[2]).Expression as GoogleSqlBinaryExpression;
            check(concatPrec is { Operators: [{ Kind: GoogleSqlTokenKind.Plus }], Right: GoogleSqlBinaryExpression { Operators: [{ Kind: GoogleSqlTokenKind.Concat }] } }
                && likeAny is { Right: GoogleSqlUnnestExpression }
                && likeAll is { Right: GoogleSqlUnnestExpression },
                "L15: `a + b || c` parses as `a + (b || c)` and LIKE ANY/ALL UNNEST(...) parses cleanly");

            // Round 2 H1 + PR #958 Must fix #1 & Should fix #4: Linear-time scaling on END-bearing unclosed blocks (N vs 4N)
            {
                // 5,000 unclosed IFs without END (O(1) fast path)
                var manyUnclosedIfs = string.Concat(Enumerable.Repeat("IF 1 THEN SELECT 1; ", 5_000));
                var (manyUnclosedResult, r2h1Stats) = GoogleSqlParser.ParseWithStats(manyUnclosedIfs);
                check(string.Equals(manyUnclosedResult.ToFullText(), manyUnclosedIfs, StringComparison.Ordinal)
                    && manyUnclosedResult.HasErrors
                    && manyUnclosedResult.Statements.Count == 5_000
                    && r2h1Stats.TotalSteps <= r2h1Stats.TokenCount * 2,
                    $"R2-H1: 5,000 unclosed IF blocks recover linearly (steps={r2h1Stats.TotalSteps}, tokens={r2h1Stats.TokenCount})");

                // Must fix #1: "BEGIN SELECT 1; " x N + "END IF;" at N=3,000 (~48 KB) and 4N=12,000 (~192 KB)
                var beginEndIf1 = string.Concat(Enumerable.Repeat("BEGIN SELECT 1; ", 3_000)) + "END IF;";
                var beginEndIf4 = string.Concat(Enumerable.Repeat("BEGIN SELECT 1; ", 12_000)) + "END IF;";
                var (resBegin1, statsBegin1) = GoogleSqlParser.ParseWithStats(beginEndIf1);
                var (resBegin4, statsBegin4) = GoogleSqlParser.ParseWithStats(beginEndIf4);
                var beginRatio = (double)statsBegin4.TotalSteps / Math.Max(1, statsBegin1.TotalSteps);
                check(string.Equals(resBegin1.ToFullText(), beginEndIf1, StringComparison.Ordinal)
                    && string.Equals(resBegin4.ToFullText(), beginEndIf4, StringComparison.Ordinal)
                    && resBegin4.HasErrors
                    && resBegin4.Statements.Count == 12_001
                    && statsBegin4.TotalSteps <= statsBegin4.TokenCount * 5
                    && beginRatio <= 4.5,
                    $"PR958-MF1: BEGIN x 3k vs 12k (~192 KB) + END IF scales linearly (steps={statsBegin1.TotalSteps}->{statsBegin4.TotalSteps}, ratio={beginRatio:F2}x, tokens={statsBegin4.TokenCount})");

                // Must fix #1 variants: IF... + END IF x;, BEGIN... + END x y;, and unbalanced utility DROP TABLE t ( ;
                var ifEndIfX = string.Concat(Enumerable.Repeat("IF a THEN SELECT 1; ", 2_000)) + "END IF x;";
                var (resIfX, statsIfX) = GoogleSqlParser.ParseWithStats(ifEndIfX);
                check(string.Equals(resIfX.ToFullText(), ifEndIfX, StringComparison.Ordinal)
                    && resIfX.HasErrors
                    && resIfX.Statements.Count == 2_001
                    && statsIfX.TotalSteps <= Math.Max(160_000, statsIfX.TokenCount * 5),
                    $"PR958-MF1b: IF x 2k + END IF x; recovers linearly (steps={statsIfX.TotalSteps}, tokens={statsIfX.TokenCount})");

                var beginEndXY = string.Concat(Enumerable.Repeat("BEGIN SELECT 1; ", 2_000)) + "END x y;";
                var (resBeginXY, statsBeginXY) = GoogleSqlParser.ParseWithStats(beginEndXY);
                check(string.Equals(resBeginXY.ToFullText(), beginEndXY, StringComparison.Ordinal)
                    && resBeginXY.HasErrors
                    && resBeginXY.Statements.Count == 2_001
                    && statsBeginXY.TotalSteps <= Math.Max(160_000, statsBeginXY.TokenCount * 5),
                    $"PR958-MF1c: BEGIN x 2k + END x y; recovers linearly (steps={statsBeginXY.TotalSteps}, tokens={statsBeginXY.TokenCount})");

                var badUtility = string.Concat(Enumerable.Repeat("DROP TABLE t ( ; ", 2_000));
                var (resBadUtil, statsBadUtil) = GoogleSqlParser.ParseWithStats(badUtility);
                check(string.Equals(resBadUtil.ToFullText(), badUtility, StringComparison.Ordinal)
                    && resBadUtil.HasErrors
                    && resBadUtil.Statements.Count == 2_000
                    && statsBadUtil.TotalSteps <= statsBadUtil.TokenCount * 3,
                    $"PR958-MF1d: unbalanced utility DROP TABLE t ( ; x 2k recovers linearly (steps={statsBadUtil.TotalSteps}, tokens={statsBadUtil.TokenCount})");

                // Should fix #3: N x "IF 1 THEN SELECT 1; " + N x "END; " scaling at N=9,999 (~250 KB) vs 4N=39,999 (999,975 chars, ~1 MB cap)
                var mismatch10k = string.Concat(Enumerable.Repeat("IF 1 THEN SELECT 1; ", 9_999)) + string.Concat(Enumerable.Repeat("END; ", 9_999));
                var mismatch1Mb = string.Concat(Enumerable.Repeat("IF 1 THEN SELECT 1; ", 39_999)) + string.Concat(Enumerable.Repeat("END; ", 39_999));
                var (resMis10k, statsMis10k) = GoogleSqlParser.ParseWithStats(mismatch10k);
                var (resMis1Mb, statsMis1Mb) = GoogleSqlParser.ParseWithStats(mismatch1Mb);
                var misRatio = (double)statsMis1Mb.TotalSteps / Math.Max(1, statsMis10k.TotalSteps);
                check(mismatch1Mb.Length == 999_975
                    && string.Equals(resMis10k.ToFullText(), mismatch10k, StringComparison.Ordinal)
                    && string.Equals(resMis1Mb.ToFullText(), mismatch1Mb, StringComparison.Ordinal)
                    && resMis1Mb.HasErrors
                    && resMis1Mb.Statements.Count == 79_998
                    && statsMis1Mb.BudgetExhausted
                    && resMis1Mb.Diagnostics.Any(d => d.Message.Contains("Speculative recovery budget exhausted", StringComparison.Ordinal))
                    && statsMis1Mb.TotalSteps <= statsMis1Mb.TokenCount * 4
                    && misRatio <= 4.5,
                    $"PR958-SF3: mismatched IF/END; scales linearly 10k->39,999 (999,975 chars, steps={statsMis10k.TotalSteps}->{statsMis1Mb.TotalSteps}, ratio={misRatio:F2}x, tokens={statsMis1Mb.TokenCount})");
            }

            // Round 2 M2: Never cache NestingDepthExceeded — valid SELECT after 127 unclosed IFs inside BEGIN...END must still parse cleanly
            var depthPoisonSql = "BEGIN " + string.Concat(Enumerable.Repeat("IF 1 THEN SELECT 0; ", 127)) + "SELECT 1 AS valid_stmt; END;";
            var depthPoison = ParseAndAssertRoundTrip(depthPoisonSql, "R2-M2: unclosed IFs inside BEGIN...END", expectClean: false);
            var m2Block = depthPoison.Statements.SingleOrDefault() as GoogleSqlBeginEndStatement;
            check(m2Block is not null
                && m2Block.Statements.Count == 128
                && m2Block.Statements[^1] is GoogleSqlQueryStatement { Query: GoogleSqlSelectExpression },
                "R2-M2: SELECT 1 AS valid_stmt inside BEGIN...END parses cleanly after 127 unclosed IFs");

            // Round 2 M2b: Even when enough trailing END tokens exist to bypass _remainingEnds and genuinely hit NestingDepthExceeded,
            // NestingDepthExceeded must not be cached so SELECT 1 AS valid_stmt still parses cleanly at shallower depth.
            var genuineDepthPoisonSql = depthPoisonSql + " " + string.Concat(Enumerable.Repeat("SELECT CASE WHEN 1=1 THEN 1 END; ", 130));
            var genuineDepthPoison = ParseAndAssertRoundTrip(genuineDepthPoisonSql, "R2-M2b: genuine NestingDepthExceeded must not poison shallower re-parse", expectClean: false);
            var m2bBlock = genuineDepthPoison.Statements.FirstOrDefault() as GoogleSqlBeginEndStatement;
            check(m2bBlock is not null
                && m2bBlock.Statements.Count == 128
                && m2bBlock.Statements[^1] is GoogleSqlQueryStatement { Query: GoogleSqlSelectExpression }
                && genuineDepthPoison.Statements.Count == 131
                && genuineDepthPoison.Statements.Skip(1).All(s => s is GoogleSqlQueryStatement),
                "R2-M2b: NestingDepthExceeded is never cached even when trailing ENDs allow full depth descent");

            // Round 2 M3: Digit-ending hyphenated project IDs + e<digit>... dataset names alongside float exponents
            const string expVsDatasetSql = """
                SELECT 5., 5.e3, 5.e+3, 1.5e-3, 2E+10 FROM my-proj-123.e2e_tests.events;
                SELECT * FROM my-proj-123.e1_prod.users;
                """;
            var expVsDataset = ParseAndAssertRoundTrip(expVsDatasetSql, "R2-M3: my-proj-123.e2e_tests & e1_prod + float exponents");
            var m3First = (GoogleSqlSelectExpression)((GoogleSqlQueryStatement)expVsDataset.Statements[0]).Query;
            var m3Second = (GoogleSqlSelectExpression)((GoogleSqlQueryStatement)expVsDataset.Statements[1]).Query;
            var m3Ref1 = (GoogleSqlTableReference)m3First.FromClause!.Source;
            var m3Ref2 = (GoogleSqlTableReference)m3Second.FromClause!.Source;
            check(m3First.Items.Count == 5
                && m3Ref1.Name.Segments.Count == 3 && m3Ref1.Name.Segments[0].Text == "my-proj-123" && m3Ref1.Name.Segments[1].Text == "e2e_tests"
                && m3Ref2.Name.Segments.Count == 3 && m3Ref2.Name.Segments[0].Text == "my-proj-123" && m3Ref2.Name.Segments[1].Text == "e1_prod",
                "R2-M3: digit-ending project IDs with e2e_tests / e1_prod datasets and float literals (5., 5.e3, 5.e+3, 1.5e-3, 2E+10) all parse cleanly");
        }

        // 12. PR #958 Must fix #2: Unbalanced (, [, or CASE must stop at ';' and keep parsing valid sibling statements
        {
            var unbal3 = ParseAndAssertRoundTrip("SELECT (1;\nSELECT 2;\nSELECT 3;", "MF2: SELECT (1; SELECT 2; SELECT 3;", expectClean: false);
            check(unbal3.Statements is [GoogleSqlUnparsedStatement, GoogleSqlQueryStatement, GoogleSqlQueryStatement],
                "MF2: SELECT (1; recovers at ';' and parses SELECT 2; SELECT 3;");

            foreach (var (sql, label) in new[]
            {
                ("SELECT (; SELECT 2;", "SELECT (;"),
                ("SELECT [1, 2; SELECT 2;", "SELECT [1, 2;"),
                ("SELECT COUNT(* FROM t; SELECT 2;", "SELECT COUNT(* FROM t;"),
                ("INSERT INTO t VALUES (1; SELECT 2;", "INSERT INTO t VALUES (1;"),
                ("SELECT * FROM (SELECT 1; SELECT 2;", "SELECT * FROM (SELECT 1;"),
                ("SELECT CASE WHEN a THEN 1 FROM t; SELECT 2;", "SELECT CASE WHEN a THEN 1 FROM t;"),
                ("SELECT 1 FROM t WHERE\n;\nSELECT 2;", "control: WHERE ;")
            })
            {
                var r = ParseAndAssertRoundTrip(sql, $"MF2: {label}", expectClean: false);
                check(r.Statements is [GoogleSqlUnparsedStatement, GoogleSqlQueryStatement],
                    $"MF2: unbalanced opener recovers sibling statement: {label}");
            }

            // Inside scripting blocks & procedures
            var inBegin = ParseAndAssertRoundTrip("BEGIN SELECT (; END; SELECT 3;", "MF2: BEGIN SELECT (; END; SELECT 3;", expectClean: false);
            check(inBegin.Statements is [GoogleSqlBeginEndStatement { Statements: [GoogleSqlUnparsedStatement] }, GoogleSqlQueryStatement],
                "MF2: BEGIN SELECT (; END; SELECT 3; recovers block and sibling");

            var inBeginNoSemi = ParseAndAssertRoundTrip("BEGIN SELECT ( END; SELECT 3;", "MF2: BEGIN SELECT ( END; SELECT 3;", expectClean: false);
            check(inBeginNoSemi.Statements is [GoogleSqlBeginEndStatement { Statements: [GoogleSqlUnparsedStatement] }, GoogleSqlQueryStatement],
                "MF2: BEGIN SELECT ( END; SELECT 3; stops at END boundary and recovers sibling");

            var inBeginBeforeEnd = ParseAndAssertRoundTrip("BEGIN SELECT (1 + * 2 END; SELECT 3;", "M1: BEGIN SELECT (1 + * 2 END; SELECT 3;", expectClean: false);
            check(inBeginBeforeEnd.Statements is [GoogleSqlBeginEndStatement { Statements: [GoogleSqlUnparsedStatement] }, GoogleSqlQueryStatement],
                "M1: BEGIN SELECT (1 + * 2 END; SELECT 3; preserves enclosing BEGIN block and sibling");

            var inBeginCaseInParens = ParseAndAssertRoundTrip("BEGIN SELECT (1 + * CASE WHEN a THEN 1 END); END; SELECT 3;", "M1: CASE inside parens after failPos", expectClean: false);
            check(inBeginCaseInParens.Statements is [GoogleSqlBeginEndStatement { Statements: [GoogleSqlUnparsedStatement] }, GoogleSqlQueryStatement],
                "M1: broken expression containing CASE ... END inside parens stays intact inside BEGIN...END");

            var inIf = ParseAndAssertRoundTrip("IF x THEN SELECT (; SELECT 2; END IF; SELECT 3;", "MF2: IF x THEN SELECT (; SELECT 2; END IF; SELECT 3;", expectClean: false);
            check(inIf.Statements is [GoogleSqlIfStatement { ThenStatements: [GoogleSqlUnparsedStatement, GoogleSqlQueryStatement] }, GoogleSqlQueryStatement],
                "MF2: IF x THEN SELECT (; SELECT 2; END IF; SELECT 3; recovers inner and outer siblings");

            var inIfControl = ParseAndAssertRoundTrip("IF x THEN SELECT 1 +; END IF; SELECT 3;", "MF2: control IF x THEN SELECT 1 +;", expectClean: false);
            check(inIfControl.Statements is [GoogleSqlIfStatement { ThenStatements: [GoogleSqlUnparsedStatement] }, GoogleSqlQueryStatement],
                "MF2: control IF x THEN SELECT 1 +; END IF; SELECT 3; parses cleanly");

            var inProc = ParseAndAssertRoundTrip("CREATE PROCEDURE d.p() BEGIN SELECT (; END; SELECT 9;", "MF2: CREATE PROCEDURE d.p() BEGIN SELECT (; END; SELECT 9;", expectClean: false);
            check(inProc.Statements is [GoogleSqlCreateStatement { ProcedureBody.Statements: [GoogleSqlUnparsedStatement] }, GoogleSqlQueryStatement],
                "MF2: CREATE PROCEDURE d.p() BEGIN SELECT (; END; SELECT 9; recovers procedure and sibling");

            // Preserve ${...} / {{...}} template brace handling even when ';' appears inside braces
            var tmplSemi = ParseAndAssertRoundTrip("SELECT ${foo(1; 2)}; SELECT 2;", "MF2: template braces protect inner ';'", expectClean: false);
            check(tmplSemi.Statements is [GoogleSqlUnparsedStatement { Reason.Code: GoogleSqlDiagnosticCode.TemplateSyntaxDetected }, GoogleSqlQueryStatement],
                "MF2: template ${...} brace depth still protects semicolons inside template expressions");
        }

        // 13. PR #958 Should fix #6: Newly supported forms + pinned fail-closed out-of-scope forms
        {
            // Supported: UNION ALL BY NAME, GROUP BY GROUPING SETS, ANY_VALUE(x HAVING MAX/MIN y), FROM p.d.events_*
            const string supportedExtSql = """
                SELECT 1 AS a, 2 AS b
                UNION ALL BY NAME
                SELECT 2 AS b, 1 AS a;

                FROM t1
                |> UNION ALL BY NAME (SELECT 1 AS a);

                SELECT a, b, SUM(c) AS total
                FROM p.d.events_* AS e
                GROUP BY GROUPING SETS ((a, b), (a), (), b);

                SELECT ANY_VALUE(x HAVING MAX y) AS hi, ANY_VALUE(x HAVING MIN y) AS lo
                FROM my-proj-1.e2.events_*;

                SELECT
                  ANY_VALUE(x IGNORE NULLS HAVING MAX y) AS hi_ign,
                  ARRAY_AGG(x RESPECT NULLS HAVING MIN y ORDER BY z DESC LIMIT 5) AS agg_full
                FROM t;
                """;
            var ext = ParseAndAssertRoundTrip(supportedExtSql, "SF6: UNION ALL BY NAME, GROUPING SETS, HAVING MAX/MIN, events_*");
            check(ext.Statements.Count == 5, $"SF6: all 5 extended GoogleSQL statements parsed (got {ext.Statements.Count})");
            var unionByName = ((GoogleSqlQueryStatement)ext.Statements[0]).Query as GoogleSqlSetOperationExpression;
            var pipeByName = ((GoogleSqlQueryStatement)ext.Statements[1]).Query as GoogleSqlPipeQueryExpression;
            var grpSetsSel = ((GoogleSqlQueryStatement)ext.Statements[2]).Query as GoogleSqlSelectExpression;
            var havingExtSel = ((GoogleSqlQueryStatement)ext.Statements[3]).Query as GoogleSqlSelectExpression;
            var aggOrderSel = ((GoogleSqlQueryStatement)ext.Statements[4]).Query as GoogleSqlSelectExpression;
            check(unionByName is { ColumnMatchKeywords.Count: 2 }
                && pipeByName is { Stages: [{ Kind: GoogleSqlPipeOperatorKind.SetOperation, OperatorKeywords.Count: 4 }] }
                && grpSetsSel is { FromClause.Source: GoogleSqlTableReference { Name.Segments: [_, _, { Text: "events_*" }] }, GroupByClause.Items: [GoogleSqlGroupingSetsGroupByItem { Sets.Count: 4 }] }
                && havingExtSel is { FromClause.Source: GoogleSqlTableReference { Name.Segments: [{ Text: "my-proj-1" }, { Text: "e2" }, { Text: "events_*" }] } }
                && ((GoogleSqlExpressionSelectItem)havingExtSel.Items[0]).Expression is GoogleSqlFunctionCallExpression { HavingExtreme.ExtremeKeyword.Text: "MAX" }
                && ((GoogleSqlExpressionSelectItem)havingExtSel.Items[1]).Expression is GoogleSqlFunctionCallExpression { HavingExtreme.ExtremeKeyword.Text: "MIN" }
                && ((GoogleSqlExpressionSelectItem)aggOrderSel!.Items[0]).Expression is GoogleSqlFunctionCallExpression { NullsHandlingKeyword.Text: "IGNORE", HavingExtreme.ExtremeKeyword.Text: "MAX" }
                && ((GoogleSqlExpressionSelectItem)aggOrderSel.Items[1]).Expression is GoogleSqlFunctionCallExpression { NullsHandlingKeyword.Text: "RESPECT", HavingExtreme.ExtremeKeyword.Text: "MIN", InCallOrderBy: not null, InCallLimit: not null },
                "SF6/H2: UNION ALL BY NAME, GROUPING SETS, IGNORE/RESPECT NULLS before HAVING MAX/MIN + ORDER BY + LIMIT, and p.d.events_* parsed cleanly");

            // H2 negative: reversed HAVING MAX before IGNORE NULLS must fail closed
            var badAggOrder = ParseAndAssertRoundTrip("SELECT ANY_VALUE(x HAVING MAX y IGNORE NULLS) FROM t;", "H2 invalid aggregate clause order", expectClean: false);
            check(badAggOrder.HasErrors && badAggOrder.Statements is [GoogleSqlUnparsedStatement],
                "H2: invalid HAVING MAX y IGNORE NULLS order fails closed");

            // L1 negative: invalid wildcard table suffixes (double star, backtick-glued star, TVF with star) must fail closed
            foreach (var badWildcard in new[]
            {
                "SELECT * FROM p.d.**;",
                "SELECT * FROM `p.d.events_`*;",
                "SELECT * FROM foo*(1);",
                "SELECT * FROM p.d.*(1);"
            })
            {
                var badWcRes = ParseAndAssertRoundTrip(badWildcard, $"L1 invalid wildcard table: {badWildcard}", expectClean: false);
                check(badWcRes.HasErrors && badWcRes.Statements is [GoogleSqlUnparsedStatement],
                    $"L1: invalid wildcard table syntax fails closed: {badWildcard}");
            }

            // Pinned fail-closed out-of-scope forms (documented on GoogleSqlParser; exact round-trip + valid sibling survival)
            foreach (var (sql, label) in new[]
            {
                ("SELECT WITH DIFFERENTIAL_PRIVACY OPTIONS (epsilon = 1, privacy_unit_column = id) item FROM t; SELECT 1 AS sibling;", "SELECT WITH DIFFERENTIAL_PRIVACY"),
                ("SELECT * FROM d.t WITH DIFFERENTIAL_PRIVACY OPTIONS (epsilon = 1); SELECT 1 AS sibling;", "WITH DIFFERENTIAL_PRIVACY")
            })
            {
                var pinned = ParseAndAssertRoundTrip(sql, $"SF6 fail-closed: {label}", expectClean: false);
                check(pinned.HasErrors
                    && pinned.Statements is [GoogleSqlUnparsedStatement, GoogleSqlQueryStatement],
                    $"SF6: known out-of-scope form fails closed with exact round-trip and sibling survival: {label}");
            }

            // GRAPH_TABLE, an empty STRUCT<> and pipe set operations with a mode or column matching used to fail closed.
            var graph = ParseAndAssertRoundTrip("SELECT * FROM GRAPH_TABLE(g MATCH (a:Account)-[t:Transfers]->{1,3}(b) WHERE a.id = 1 COLUMNS (a.id, b.id AS b_id)) AS gt", "GRAPH_TABLE");
            check(graph.Statements is [GoogleSqlQueryStatement { Query: GoogleSqlSelectExpression { FromClause.Source: GoogleSqlGraphTableExpression { Alias: not null, BodyTokens.Count: > 10 } } }],
                "GRAPH_TABLE parses as a table expression that keeps its graph query as tokens");
            var emptyStruct = ParseAndAssertRoundTrip("SELECT STRUCT<>() AS a, STRUCT< >() AS b, x <> y AS c", "empty STRUCT<>");
            check(emptyStruct.Statements is [GoogleSqlQueryStatement { Query: GoogleSqlSelectExpression { Items: [GoogleSqlExpressionSelectItem { Expression: GoogleSqlStructConstructorExpression { ExplicitType.Fields.Count: 0 } }, GoogleSqlExpressionSelectItem { Expression: GoogleSqlStructConstructorExpression { ExplicitType.Fields.Count: 0 } }, _] } }],
                "An empty STRUCT<> constructor parses with and without a space between its brackets, and `<>` stays an operator elsewhere");
            foreach (var pipeSql in new[]
            {
                "FROM t |> LEFT UNION ALL CORRESPONDING (FROM u)",
                "FROM t |> FULL OUTER UNION ALL BY NAME ON (a, b) (FROM u), (FROM v)",
                "FROM t |> INNER INTERSECT DISTINCT STRICT CORRESPONDING BY (a, b) (SELECT a, b FROM u)",
                "FROM t |> UNION ALL CORRESPONDING (FROM u) |> EXCEPT DISTINCT BY NAME (FROM w)"
            })
            {
                var pipe = ParseAndAssertRoundTrip(pipeSql, $"pipe set operation: {pipeSql}");
                check(pipe.Statements is [GoogleSqlQueryStatement { Query: GoogleSqlPipeQueryExpression { Stages: var stages } }] && stages.All(s => s.Kind == GoogleSqlPipeOperatorKind.SetOperation),
                    $"A pipe set operation with a mode or column matching parses as a set-operation stage: {pipeSql}");
            }

            // PIVOT/UNPIVOT operators and MODEL/TABLE descriptor arguments parse (they used to fail closed as parse errors).
            static GoogleSqlTableExpression? FromSource(GoogleSqlScript script) =>
                script.Statements is [GoogleSqlQueryStatement { Query: GoogleSqlSelectExpression { FromClause: { } from } }] ? from.Source : null;

            var pivot = ParseAndAssertRoundTrip("SELECT * FROM t PIVOT(SUM(sales) AS total, COUNT(*) n FOR quarter IN ('Q1' AS q1, 'Q2')) AS p", "PIVOT operator");
            check(FromSource(pivot) is GoogleSqlPivotTableExpression { Source: GoogleSqlTableReference { Alias: null }, Aggregates.Count: 2, PivotColumns.Count: 2, InputColumn: GoogleSqlIdentifierExpression, Alias: not null },
                "PIVOT parses as an operator on its source, not as the source's implicit alias");
            var pivotSub = ParseAndAssertRoundTrip("SELECT * FROM (SELECT a, b FROM t) AS s PIVOT(MAX(a) FOR b IN (1, 2)) UNPIVOT(v FOR k IN (`1`, `2`))", "PIVOT then UNPIVOT on a subquery");
            check(FromSource(pivotSub) is GoogleSqlUnpivotTableExpression { Source: GoogleSqlPivotTableExpression { Source: GoogleSqlSubqueryTableExpression { Alias: not null } } },
                "PIVOT and UNPIVOT chain on an aliased subquery");
            var unpivot = ParseAndAssertRoundTrip("SELECT * FROM t UNPIVOT EXCLUDE NULLS ((a, b) FOR s IN ((q1, q2) AS 'h1', (q3, q4) AS 2))", "multi-column UNPIVOT");
            check(FromSource(unpivot) is GoogleSqlUnpivotTableExpression { NullsModeKeyword: not null, ValueColumns.Columns.Count: 2, Items: [{ Label: not null }, { Label: not null }] },
                "multi-column UNPIVOT with EXCLUDE NULLS and literal labels parses");
            var pivotAlias = ParseAndAssertRoundTrip("SELECT pivot FROM t pivot JOIN u unpivot ON TRUE", "PIVOT/UNPIVOT as plain aliases");
            check(pivotAlias.Statements is [GoogleSqlQueryStatement { Query: GoogleSqlSelectExpression { FromClause.Source: GoogleSqlJoinTableExpression { Left: GoogleSqlTableReference { Alias: not null }, Right: GoogleSqlTableReference { Alias: not null } } } }],
                "PIVOT/UNPIVOT without a parenthesis stay implicit aliases");
            var descriptors = ParseAndAssertRoundTrip("SELECT * FROM ML.PREDICT(MODEL `p.d.m`, TABLE d.t, STRUCT(0.5 AS threshold)); SELECT f(table) FROM t;", "MODEL/TABLE descriptor arguments");
            check(descriptors.Statements is [GoogleSqlQueryStatement { Query: GoogleSqlSelectExpression { FromClause.Source: GoogleSqlTableFunctionExpression { Arguments: [{ Expression: GoogleSqlDescriptorArgumentExpression }, { Expression: GoogleSqlDescriptorArgumentExpression }, _] } } }, GoogleSqlQueryStatement],
                "ML.PREDICT(MODEL ..., TABLE ...) parses descriptor arguments; a bare `table` column stays an expression");
            var pivotBad = ParseAndAssertRoundTrip("SELECT * FROM t PIVOT(SUM(x) FOR y IN ()); SELECT 1 AS sibling;", "PIVOT with empty IN", expectClean: false);
            check(pivotBad.Statements is [GoogleSqlUnparsedStatement, GoogleSqlQueryStatement], "a PIVOT with an empty IN list still fails closed");

            // Valid index, row access policy and reservation DDL used to fail closed as parse errors.
            foreach (var ddl in new[]
            {
                "CREATE SEARCH INDEX IF NOT EXISTS i ON d.t (ALL COLUMNS) OPTIONS (analyzer = 'LOG_ANALYZER')",
                "CREATE OR REPLACE VECTOR INDEX vi ON d.t (embedding) STORING (a, b) OPTIONS (index_type = 'IVF')",
                "CREATE ROW ACCESS POLICY IF NOT EXISTS f ON d.t GRANT TO ('user:a@example.com') FILTER USING (region = 'US')",
                "CREATE RESERVATION `admin.region-us.prod` OPTIONS (slot_capacity = 100)"
            })
            {
                var parsed = ParseAndAssertRoundTrip(ddl + "; SELECT 1 AS sibling;", ddl);
                check(!parsed.HasErrors && parsed.Statements is [GoogleSqlUtilityStatement { LeadKeyword.Text: "CREATE" }, GoogleSqlQueryStatement],
                    $"Utility CREATE parses as a token run: {ddl}");
            }

            // A Hive-partitioned external table's `WITH PARTITION COLUMNS [(...)]` used to fail closed as a parse error.
            var hive = ParseAndAssertRoundTrip("CREATE OR REPLACE EXTERNAL TABLE d.ext (a INT64) WITH PARTITION COLUMNS (dt DATE, region STRING) WITH CONNECTION `us.conn` OPTIONS (format = 'PARQUET', uris = ['gs://b/x/*']); SELECT 1 AS sibling;", "WITH PARTITION COLUMNS");
            check(!hive.HasErrors && hive.Statements is [GoogleSqlCreateStatement { Clauses: [GoogleSqlColumnDefinitionList, GoogleSqlDdlTokenClause { Tokens.Count: 3 }, GoogleSqlColumnDefinitionList { Elements.Count: 2 }, GoogleSqlDdlTokenClause, GoogleSqlOptionsClause] }, GoogleSqlQueryStatement],
                "WITH PARTITION COLUMNS is a clause whose column list parses as a CREATE TABLE's, apart from WITH CONNECTION");
            var hiveAuto = ParseAndAssertRoundTrip("CREATE EXTERNAL TABLE d.ext WITH CONNECTION `us.conn` WITH PARTITION COLUMNS OPTIONS (format = 'CSV', uris = ['gs://b/x/*'])", "WITH PARTITION COLUMNS without a list");
            check(!hiveAuto.HasErrors && hiveAuto.Statements is [GoogleSqlCreateStatement { Clauses: [GoogleSqlDdlTokenClause { Tokens.Count: 3 }, GoogleSqlDdlTokenClause { Tokens.Count: 3 }, GoogleSqlOptionsClause] }],
                "WITH PARTITION COLUMNS without a column list ends the WITH CONNECTION clause before it");

            var match = ParseAndAssertRoundTrip("SELECT * FROM t MATCH_RECOGNIZE (PARTITION BY a ORDER BY ts MEASURES COUNT(*) AS n PATTERN (x y+ z{1,3}) DEFINE y AS y.v > x.v) AS mr", "MATCH_RECOGNIZE");
            check(FromSource(match) is GoogleSqlMatchRecognizeTableExpression { Source: GoogleSqlTableReference { Alias: null }, Alias: not null, BodyTokens.Count: > 10 },
                "MATCH_RECOGNIZE parses as an operator on its source with its body kept as tokens");
            var operatorChain = "SELECT * FROM t" + string.Concat(Enumerable.Repeat(" UNPIVOT (v FOR k IN (a, b))", 24)) + "; SELECT 1;";
            var boundedChain = ParseAndAssertRoundTrip(operatorChain, "table operator depth", expectClean: false, options: new(MaxNestingDepth: 16));
            check(boundedChain.Statements is [GoogleSqlUnparsedStatement, GoogleSqlQueryStatement]
                && boundedChain.Diagnostics.Any(d => d.Code == GoogleSqlDiagnosticCode.NestingDepthExceeded),
                "A long chain of table operators reaches the nesting limit and preserves its sibling");

            var matchAlias = ParseAndAssertRoundTrip("SELECT match_recognize FROM t match_recognize", "MATCH_RECOGNIZE as a plain alias");
            check(FromSource(matchAlias) is GoogleSqlTableReference { Alias: not null }, "MATCH_RECOGNIZE without a parenthesis stays an implicit alias");

            // Set-operation modes (INNER, FULL/LEFT [OUTER]) and column matching (CORRESPONDING, BY NAME ON (...)) used to
            // fail closed as parse errors.
            foreach (var (sql, mode, matching, columns) in new (string, int, int, int)[]
            {
                ("SELECT a FROM ds.t1 UNION ALL CORRESPONDING SELECT a FROM ds.t2", 0, 1, 0),
                ("SELECT a FROM t1 FULL UNION ALL BY NAME SELECT a FROM t2", 1, 2, 0),
                ("SELECT a FROM t1 LEFT OUTER UNION ALL BY NAME ON (a) SELECT a FROM t2", 2, 3, 1),
                ("SELECT a FROM t1 UNION ALL STRICT CORRESPONDING BY (a) SELECT a FROM t2", 0, 3, 1),
                ("SELECT a FROM t1 INNER UNION DISTINCT CORRESPONDING SELECT a FROM t2", 1, 1, 0),
                ("SELECT a, b FROM t1 FULL OUTER EXCEPT DISTINCT CORRESPONDING BY (a, b) SELECT a, b FROM t2", 2, 2, 2),
                ("SELECT 1 AS a LEFT INTERSECT DISTINCT BY NAME SELECT 1 AS a", 1, 2, 0),
                ("SELECT a FROM t1 WHERE x = 1 FULL UNION ALL CORRESPONDING SELECT a FROM t2", 1, 1, 0),
                ("(SELECT a FROM t1) FULL UNION ALL BY NAME (SELECT a FROM t2)", 1, 2, 0)
            })
            {
                var parsed = ParseAndAssertRoundTrip(sql + "; SELECT 1 AS sibling;", sql);
                check(!parsed.HasErrors && parsed.Statements is [GoogleSqlQueryStatement { Query: GoogleSqlSetOperationExpression setOp }, GoogleSqlQueryStatement]
                    && (setOp.ModeKeywords?.Count ?? 0) == mode && setOp.ColumnMatchKeywords.Count == matching && (setOp.ColumnList?.Columns.Count ?? 0) == columns,
                    $"A set operation with a mode or column matching parses: {sql}");
            }
            foreach (var bad in new[]
            {
                "SELECT a FROM t1 UNION ALL STRICT SELECT a FROM t2",
                "SELECT a FROM t1 UNION ALL BY NAME ON () SELECT a FROM t2",
                "SELECT a FROM t1 FULL SELECT a FROM t2"
            })
            {
                var parsed = ParseAndAssertRoundTrip(bad + "; SELECT 1 AS sibling;", bad, expectClean: false);
                check(parsed.Statements is [GoogleSqlUnparsedStatement, GoogleSqlQueryStatement], $"An incomplete set operation still fails closed: {bad}");
            }
            var joinStill = ParseAndAssertRoundTrip("SELECT a FROM t1 FULL OUTER JOIN t2 USING (a) LEFT JOIN t3 ON TRUE", "FULL/LEFT joins next to set-operation modes");
            check(FromSource(joinStill) is GoogleSqlJoinTableExpression { Left: GoogleSqlJoinTableExpression }, "FULL OUTER JOIN and LEFT JOIN still parse as joins");
        }

        // 14. PR #958 Should fix #7: Shared lexical golden comparing GoogleSqlScanner and GoogleSqlParser
        {
            const string sharedGoldenSql = """"
                # hash header with ORDER BY fake and 'unclosed quote in comment
                SELECT
                  'single\'s -- not comment',
                  "double\"s # not comment",
                  '''triple
                single ; not boundary''',
                  """triple
                double /* not comment */""",
                  r'raw\path',
                  R"raw_double",
                  b'bytes',
                  rb'''raw_bytes_triple''',
                  br"""bytes_raw_triple""",
                  `my-proj.my_ds.my_table`,
                  0xFF0a,
                  123,
                  45.67,
                  .5,
                  5.,
                  5.e3,
                  1.5e-3,
                  2E+10
                FROM my-proj-1.e2.t /* non-nested /* comment */
                ORDER BY 1;
                SELECT @@dataset_project_id FROM `my-proj.my_ds.my_table`;
                FROM my-proj-123.e2e_tests.events |> ORDER BY 1 DESC;
                """";
            var parsedGolden = ParseAndAssertRoundTrip(sharedGoldenSql, "SF7: shared lexical golden");
            var scannedGolden = GoogleSqlScanner.ScanScript(sharedGoldenSql);
            check(!scannedGolden.Unbalanced
                && scannedGolden.Statements.Count == parsedGolden.Statements.Count
                && scannedGolden.Statements.Count == 3
                && scannedGolden.Statements[0].StartLine == parsedGolden.Statements[0].Span.StartLine
                && scannedGolden.Statements[1].StartLine == parsedGolden.Statements[1].Span.StartLine
                && scannedGolden.Statements[2].StartLine == parsedGolden.Statements[2].Span.StartLine,
                "SF7: GoogleSqlScanner.ScanScript and GoogleSqlParser agree on statement counts and 1-based start lines across tricky GoogleSQL tokens");

            // Single-query read-only & ORDER BY & session-default agreement across strings, comments, floats, backticks, hyphenated paths, and pipes
            const string singleReadOnly = """"
                # comment with ORDER BY and @@dataset_project_id
                SELECT 'ORDER BY @@dataset_project_id', r'raw\x', rb'''multi
                line''', 5., 5.e3, 1.5e-3, 0xAB
                FROM my-proj-1.e2.t /* a /* b */
                """";
            var roParsed = ParseAndAssertRoundTrip(singleReadOnly, "SF7: single read-only golden");
            var roInspected = GoogleSqlScanner.InspectReadOnlySelect(singleReadOnly);
            var roOrder = GoogleSqlScanner.HasTopLevelOrderBy(singleReadOnly);
            var roSession = GoogleSqlScanner.SessionDefaults(singleReadOnly);
            check(roParsed.Statements is [GoogleSqlQueryStatement { Query: GoogleSqlSelectExpression { OrderByClause: null } }]
                && roInspected.Allowed
                && !roOrder
                && !roSession.Mentions,
                "SF7: GoogleSqlScanner and GoogleSqlParser agree on comments/strings/raw/bytes/triple quotes/floats/hyphenated paths");

            // Pipe ORDER BY agreement
            const string pipeOrderSql = "FROM my-proj-1.e2.t |> ORDER BY a DESC;";
            var pipeOrderParsed = ParseAndAssertRoundTrip(pipeOrderSql, "SF7: pipe ORDER BY golden");
            check(pipeOrderParsed.Statements is [GoogleSqlQueryStatement { Query: GoogleSqlPipeQueryExpression { Stages: [{ Kind: GoogleSqlPipeOperatorKind.OrderBy }] } }]
                && GoogleSqlScanner.HasTopLevelOrderBy(pipeOrderSql),
                "SF7: GoogleSqlScanner and GoogleSqlParser agree on |> ORDER BY");

            // Template boundary agreement
            const string tmplGoldenSql = "SELECT * FROM ${ref('orders')}; SELECT * FROM {{ ref('items') }}; SELECT 1;";
            var tmplParsed = ParseAndAssertRoundTrip(tmplGoldenSql, "SF7: template golden", expectClean: false);
            var tmplScanned = GoogleSqlScanner.ScanScript(tmplGoldenSql);
            check(tmplParsed.Statements.Count == 3
                && tmplScanned.Statements.Count == 3
                && tmplParsed.Statements[2] is GoogleSqlQueryStatement,
                "SF7: GoogleSqlScanner and GoogleSqlParser agree on statement count around ${...} and {{...}} templates");

            // Unterminated literal / comment error line agreement
            foreach (var (badSql, expectedCode, label) in new[]
            {
                ("SELECT 1,\n'unterminated", GoogleSqlDiagnosticCode.UnterminatedString, "unterminated string"),
                ("SELECT 1,\n`unterminated", GoogleSqlDiagnosticCode.UnterminatedIdentifier, "unterminated backtick"),
                ("SELECT 1;\n/* unterminated", GoogleSqlDiagnosticCode.UnterminatedBlockComment, "unterminated block comment")
            })
            {
                var pBad = ParseAndAssertRoundTrip(badSql, $"SF7: {label}", expectClean: false);
                var sBad = GoogleSqlScanner.InspectReadOnlySelect(badSql);
                var diag = pBad.Diagnostics.FirstOrDefault(d => d.Code == expectedCode);
                check(!sBad.Allowed && diag is not null && diag.Line == sBad.Line,
                    $"SF7: GoogleSqlScanner and GoogleSqlParser agree on 1-based error line for {label} (line={diag?.Line})");
            }
        }

        // 15. PR #958 Nit: O(1) cached GoogleSqlNode.Span across an 8,000-term expression chain + record equality stability
        {
            var chainSql = "SELECT " + string.Join(" + ", Enumerable.Repeat("1", 8_000)) + ";";
            var chainScript = ParseAndAssertRoundTrip(chainSql, "Nit: 8,000-term chain cached Span");
            var chainSel = (GoogleSqlSelectExpression)((GoogleSqlQueryStatement)chainScript.Statements.Single()).Query;
            var rootExpr = ((GoogleSqlExpressionSelectItem)chainSel.Items.Single()).Expression;

            // Collect all 7,999 binary nodes top-down
            var binNodes = new List<GoogleSqlBinaryExpression>(8_000);
            var cur = rootExpr;
            while (cur is GoogleSqlBinaryExpression bin)
            {
                binNodes.Add(bin);
                cur = bin.Left;
            }

            // Record equality & with-clone Span invalidation checks
            var tok1 = new GoogleSqlToken(GoogleSqlTokenKind.NumberLiteral, GoogleSqlTokenRole.Literal, "1", 0, 1, 1, [], []);
            var tokPlus = new GoogleSqlToken(GoogleSqlTokenKind.Plus, GoogleSqlTokenRole.Operator, "+", 2, 1, 3, [], []);
            var tok2 = new GoogleSqlToken(GoogleSqlTokenKind.NumberLiteral, GoogleSqlTokenRole.Literal, "2", 4, 1, 5, [], []);
            var tok3 = new GoogleSqlToken(GoogleSqlTokenKind.NumberLiteral, GoogleSqlTokenRole.Literal, "345", 4, 1, 5, [], []);
            var sharedOps = new[] { tokPlus };
            var eqNodeA = new GoogleSqlBinaryExpression(new GoogleSqlLiteralExpression(tok1), sharedOps, new GoogleSqlLiteralExpression(tok2));
            var eqNodeB = new GoogleSqlBinaryExpression(new GoogleSqlLiteralExpression(tok1), sharedOps, new GoogleSqlLiteralExpression(tok2));
            var eqBefore = eqNodeA.Equals(eqNodeB) && eqNodeA.GetHashCode() == eqNodeB.GetHashCode();
            var spanBeforeClone = eqNodeA.Span;
            var eqAfter = eqNodeA.Equals(eqNodeB) && eqNodeA.GetHashCode() == eqNodeB.GetHashCode();
            var withClone = eqNodeA with { Right = new GoogleSqlLiteralExpression(tok3) };
            var withCloneSpanOk = spanBeforeClone.End == 5 && withClone.Span.Start == 0 && withClone.Span.End == 7 && withClone.Span.Length == 7;

            var swSpan = Stopwatch.StartNew();
            var totalSpanLen = 0L;
            // Read .Span top-down across every binary node
            for (var i = 0; i < binNodes.Count; i++)
                totalSpanLen += binNodes[i].Span.Length;
            // Read .Span bottom-up across every binary node (all cache hits)
            for (var i = binNodes.Count - 1; i >= 0; i--)
                totalSpanLen += binNodes[i].Span.Length;
            swSpan.Stop();

            var rootSpan = binNodes[0].Span;
            var leafBinSpan = binNodes[^1].Span;
            check(binNodes.Count == 7_999
                && eqBefore && eqAfter && withCloneSpanOk
                && rootSpan.Start == 7
                && rootSpan.End == chainSql.Length - 1
                && rootSpan.StartLine == 1 && rootSpan.EndLine == 1
                && leafBinSpan.Start == 7 && leafBinSpan.Length == 5
                && totalSpanLen > 0
                && swSpan.ElapsedMilliseconds < 1_000,
                $"Nit: reading .Span on all 7,999 binary nodes of 8k-term chain is O(1) amortized ({swSpan.ElapsedMilliseconds} ms, rootSpan={rootSpan.Start}..{rootSpan.End}), preserves record equality, and invalidates on `with` clone");
        }

        // 16. PR #958 Review: Multi-part adjacent string and bytes literals (whitespace/comment separated, raw/bytes/typed/COLLATE, mixed/unseparated rejection)
        {
            // Basic adjacent string literals (single, double, triple-quoted)
            const string basicSql = "SELECT 'a' 'b', 'c' \"d\" '''e''' \"\"\"f\"\"\";";
            var basicParsed = ParseAndAssertRoundTrip(basicSql, "Multi-part string literals (quote styles)");
            var basicSel = (GoogleSqlSelectExpression)((GoogleSqlQueryStatement)basicParsed.Statements.Single()).Query;
            var basicLit1 = (GoogleSqlLiteralExpression)((GoogleSqlExpressionSelectItem)basicSel.Items[0]).Expression;
            var basicLit2 = (GoogleSqlLiteralExpression)((GoogleSqlExpressionSelectItem)basicSel.Items[1]).Expression;
            check(basicLit1.Tokens.Count == 2
                && basicLit1.Token.Text == "'a'"
                && basicLit1.AdditionalTokens is [{ Text: "'b'" }]
                && basicLit1.Span.Start == 7
                && basicLit1.Span.End == 14
                && basicLit2.Tokens.Count == 4
                && basicLit2.ToFullText() == "'c' \"d\" '''e''' \"\"\"f\"\"\"",
                "Multi-part string literals keep all chunks and trivia in one GoogleSqlLiteralExpression");

            // Raw + non-raw string chunks
            const string rawSql = "SELECT r'abc' 'def' R\"ghi\" r'''jkl''';";
            var rawParsed = ParseAndAssertRoundTrip(rawSql, "Multi-part raw + standard string literals");
            var rawSel = (GoogleSqlSelectExpression)((GoogleSqlQueryStatement)rawParsed.Statements.Single()).Query;
            var rawLit = (GoogleSqlLiteralExpression)((GoogleSqlExpressionSelectItem)rawSel.Items.Single()).Expression;
            check(rawLit.Tokens.Count == 4
                && rawLit.Token.IsRawString
                && !rawLit.Token.IsBytesString
                && !rawLit.Tokens[1].IsRawString
                && rawLit.Tokens[2].IsRawString
                && rawLit.Tokens[3].IsRawString
                && rawLit.Tokens[3].IsTripleQuoted,
                "Multi-part raw + non-raw string chunks parse into one GoogleSqlLiteralExpression");

            // Comment-separated chunks (block, dash line, hash line, and comment without spaces)
            const string commentSql = "SELECT 'a' /* mid */ 'b' -- line\n 'c' # hash comment\n 'd', 'x'/*tight*/'y';";
            var commentParsed = ParseAndAssertRoundTrip(commentSql, "Comment-separated multi-part string literals");
            var commentSel = (GoogleSqlSelectExpression)((GoogleSqlQueryStatement)commentParsed.Statements.Single()).Query;
            var commentLit1 = (GoogleSqlLiteralExpression)((GoogleSqlExpressionSelectItem)commentSel.Items[0]).Expression;
            var commentLit2 = (GoogleSqlLiteralExpression)((GoogleSqlExpressionSelectItem)commentSel.Items[1]).Expression;
            check(commentLit1.Tokens.Count == 4
                && commentLit1.DescendantTokens().Count() == 4
                && commentLit1.ToFullText() == "'a' /* mid */ 'b' -- line\n 'c' # hash comment\n 'd'"
                && commentLit1.Span.StartLine == 1 && commentLit1.Span.EndLine == 3
                && commentLit2.Tokens.Count == 2
                && commentLit2.ToFullText() == "'x'/*tight*/'y'",
                "Comment-separated string chunks (/* */, --, #, no-space /* */) stay in one expression with verbatim trivia");

            // Multi-part bytes literals (all prefix orders and quote styles + comments)
            const string bytesSql = "SELECT b'a' br'b' B\"\"\"c\"\"\", rb'x' /* mid */ B'y' -- line\n b'''z''';";
            var bytesParsed = ParseAndAssertRoundTrip(bytesSql, "Multi-part bytes literals");
            var bytesSel = (GoogleSqlSelectExpression)((GoogleSqlQueryStatement)bytesParsed.Statements.Single()).Query;
            var bytesLit1 = (GoogleSqlLiteralExpression)((GoogleSqlExpressionSelectItem)bytesSel.Items[0]).Expression;
            var bytesLit2 = (GoogleSqlLiteralExpression)((GoogleSqlExpressionSelectItem)bytesSel.Items[1]).Expression;
            check(bytesLit1.Tokens.Count == 3
                && bytesLit1.Tokens.All(t => t.IsBytesString)
                && bytesLit1.Tokens[1].IsRawString
                && bytesLit2.Tokens.Count == 3
                && bytesLit2.Tokens.All(t => t.IsBytesString)
                && bytesLit2.ToFullText() == "rb'x' /* mid */ B'y' -- line\n b'''z'''",
                "Multi-part bytes literals (b, B, br, rb, triple-quoted, comment-separated) parse into one expression");

            // Multi-part literals followed by aliases and a valid second statement
            const string followSql = "SELECT 'a' 'b' AS col, 'c' 'd' col2; SELECT 1;";
            var followParsed = ParseAndAssertRoundTrip(followSql, "Multi-part literals with aliases and following statement");
            var followSel = (GoogleSqlSelectExpression)((GoogleSqlQueryStatement)followParsed.Statements[0]).Query;
            var followItem0 = (GoogleSqlExpressionSelectItem)followSel.Items[0];
            var followItem1 = (GoogleSqlExpressionSelectItem)followSel.Items[1];
            check(followParsed.Statements.Count == 2
                && followParsed.Statements[1] is GoogleSqlQueryStatement
                && followItem0.Expression is GoogleSqlLiteralExpression { AdditionalTokens.Count: 1 }
                && followItem0.Alias is { AsKeyword: not null, Alias.Text: "col" }
                && followItem1.Expression is GoogleSqlLiteralExpression { AdditionalTokens.Count: 1 }
                && followItem1.Alias is { AsKeyword: null, Alias.Text: "col2" },
                "Multi-part string literals preserve explicit/implicit aliases and valid following statements");

            // Multi-part literals in DECLARE, OPTIONS, DEFAULT COLLATE, JS UDF body, typed literals, and COLLATE
            const string contextsSql =
                "DECLARE x STRING DEFAULT 'a' 'b';\n" +
                "CREATE TABLE d.t (c STRING COLLATE 'und:' 'ci') DEFAULT COLLATE 'und:' 'ci' OPTIONS(description = 'line 1 ' 'line 2');\n" +
                "CREATE TEMP FUNCTION f() RETURNS INT64 LANGUAGE js AS 'return ' '1;';\n" +
                "SELECT JSON '{\"a\":' '1}', DATE '2024-' '01-01', RANGE<DATE> '[2020-01-01,' ' 2020-01-02)', 'x' 'y' COLLATE 'und:' 'ci';";
            var contextsParsed = ParseAndAssertRoundTrip(contextsSql, "Multi-part literals in DECLARE, OPTIONS, DEFAULT COLLATE, JS UDF, typed literals, COLLATE");
            var udfCreate = (GoogleSqlCreateStatement)contextsParsed.Statements[2];
            var ctxSel = (GoogleSqlSelectExpression)((GoogleSqlQueryStatement)contextsParsed.Statements[3]).Query;
            var udfBody = udfCreate.Clauses.OfType<GoogleSqlOpaqueBodyClause>().Single();
            var jsonLit = (GoogleSqlTypedLiteralExpression)((GoogleSqlExpressionSelectItem)ctxSel.Items[0]).Expression;
            var dateLit = (GoogleSqlTypedLiteralExpression)((GoogleSqlExpressionSelectItem)ctxSel.Items[1]).Expression;
            var rangeLit = (GoogleSqlTypedLiteralExpression)((GoogleSqlExpressionSelectItem)ctxSel.Items[2]).Expression;
            var collateExpr = (GoogleSqlCollateExpression)((GoogleSqlExpressionSelectItem)ctxSel.Items[3]).Expression;
            var collateLit = (GoogleSqlLiteralExpression)collateExpr.Expression;
            check(contextsParsed.Statements.Count == 4
                && contextsParsed.Statements[0] is GoogleSqlDeclareStatement
                && contextsParsed.Statements[1] is GoogleSqlCreateStatement
                && udfBody.BodyTokens.Count == 2 && udfBody.BodyTokens[0].Text == "'return '" && udfBody.BodyTokens[1].Text == "'1;'"
                && jsonLit.LiteralTokens.Count == 2 && jsonLit.LiteralTokens[0].Text == "'{\"a\":'" && jsonLit.LiteralTokens[1].Text == "'1}'"
                && dateLit.LiteralTokens.Count == 2 && dateLit.LiteralTokens[0].Text == "'2024-'" && dateLit.LiteralTokens[1].Text == "'01-01'"
                && rangeLit.LiteralTokens.Count == 2 && rangeLit.LiteralTokens[0].Text == "'[2020-01-01,'" && rangeLit.LiteralTokens[1].Text == "' 2020-01-02)'"
                && collateLit.Tokens.Count == 2 && collateLit.Tokens[0].Text == "'x'" && collateLit.Tokens[1].Text == "'y'"
                && collateExpr.Collate.CollationTokens.Count == 2
                && collateExpr.Collate.CollationTokens[0].Text == "'und:'"
                && collateExpr.Collate.CollationTokens[1].Text == "'ci'",
                "Multi-part string literals work across DECLARE, OPTIONS, DEFAULT COLLATE, JS UDF body, typed literals (JSON/DATE/RANGE), and COLLATE with symmetric token-list views");

            // O(1) zero-copy token-view indexing across a 10,000-chunk string literal
            var manyChunksSql = "SELECT " + string.Join(" ", Enumerable.Repeat("'a'", 10_000)) + ";";
            var manyChunksParsed = ParseAndAssertRoundTrip(manyChunksSql, "10,000-chunk multi-part string literal");
            var manyChunksSel = (GoogleSqlSelectExpression)((GoogleSqlQueryStatement)manyChunksParsed.Statements.Single()).Query;
            var manyChunksLit = (GoogleSqlLiteralExpression)((GoogleSqlExpressionSelectItem)manyChunksSel.Items.Single()).Expression;
            var swChunks = Stopwatch.StartNew();
            var chunkChars = 0;
            for (var i = 0; i < manyChunksLit.Tokens.Count; i++)
                chunkChars += manyChunksLit.Tokens[i].Length;
            var enumCount = 0;
            foreach (var chunkTok in manyChunksLit.Tokens)
                enumCount += chunkTok.Text == "'a'" ? 1 : 0;
            swChunks.Stop();
            check(manyChunksLit.Tokens.Count == 10_000
                && chunkChars == 30_000
                && enumCount == 10_000
                && swChunks.ElapsedMilliseconds < 1_000,
                $"GoogleSqlTokenSequenceView provides O(1) zero-copy indexing and enumeration over 10,000 literal chunks ({swChunks.ElapsedMilliseconds} ms)");

            // Mixed string + bytes chunks MUST still fail (while keeping lossless round-trip and sibling recovery)
            foreach (var (mixedSql, label) in new[]
            {
                ("SELECT 'a' b'b'; SELECT 1;", "string then bytes"),
                ("SELECT b'a' 'b'; SELECT 1;", "bytes then string"),
                ("SELECT r'a' rb'b'; SELECT 1;", "raw string then raw bytes"),
                ("SELECT br'a' r'b'; SELECT 1;", "raw bytes then raw string"),
                ("SELECT 'a' 'b' b'c'; SELECT 1;", "two strings then bytes"),
                ("SELECT DATE '2024-' b'01-01'; SELECT 1;", "typed literal mixed bytes"),
                ("SELECT DATE b'2024-01-01'; SELECT 1;", "typed literal bytes")
            })
            {
                var mixedParsed = ParseAndAssertRoundTrip(mixedSql, $"Mixed literal rejection: {label}", expectClean: false);
                check(mixedParsed.Statements.Count == 2
                    && mixedParsed.Statements[0] is GoogleSqlUnparsedStatement
                    && mixedParsed.Statements[1] is GoogleSqlQueryStatement
                    && mixedParsed.Diagnostics.Any(d => d.Code == GoogleSqlDiagnosticCode.UnexpectedToken),
                    $"Mixed string/bytes literal fails cleanly and recovers sibling statement ({label})");
            }

            // Unseparated adjacent literals (no whitespace or comment between them) MUST also fail
            foreach (var (unsepSql, label) in new[]
            {
                ("SELECT 'a''b'; SELECT 1;", "unseparated single-quoted strings"),
                ("SELECT 'a'\"b\"; SELECT 1;", "unseparated mixed-quote strings"),
                ("SELECT b'a'b'b'; SELECT 1;", "unseparated bytes literals")
            })
            {
                var unsepParsed = ParseAndAssertRoundTrip(unsepSql, $"Unseparated literal rejection: {label}", expectClean: false);
                check(unsepParsed.Statements.Count == 2
                    && unsepParsed.Statements[0] is GoogleSqlUnparsedStatement
                    && unsepParsed.Statements[1] is GoogleSqlQueryStatement
                    && unsepParsed.Diagnostics.Any(d => d.Code == GoogleSqlDiagnosticCode.UnexpectedToken),
                    $"Unseparated adjacent literals fail cleanly and recover sibling statement ({label})");
            }
        }
    }
}
