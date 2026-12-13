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

            // Oversized input (> 1,000,000 chars)
            var oversizedSql = "SELECT '" + new string('a', GoogleSqlParser.DefaultMaxInputLength) + "';";
            var oversized = ParseAndAssertRoundTrip(oversizedSql, "oversized > 1,000,000 chars", expectClean: false);
            check(oversized.Statements.Count == 1
                && oversized.Statements[0] is GoogleSqlUnparsedStatement { Reason.Code: GoogleSqlDiagnosticCode.InputTooLong }
                && oversized.Diagnostics.Single().Code == GoogleSqlDiagnosticCode.InputTooLong,
                "oversized input > 1,000,000 chars returns InputTooLong fail-closed UnparsedStatement with exact round-trip");
        }

        // 11. Adversarial review regressions (C1-C3, H4-H5, M6-M10, L11-L15)
        {
            // C1: 40 nested unclosed IF blocks must NOT backtrack exponentially (must finish well under 5,000 ms)
            var unclosedIfs = string.Concat(Enumerable.Repeat("IF 1 THEN SELECT 1; ", 40));
            // Warm up JIT once on a tiny sample before timing.
            _ = GoogleSqlParser.Parse("IF 1 THEN SELECT 1; ");
            var swIf = Stopwatch.StartNew();
            var unclosedIfResult = ParseAndAssertRoundTrip(unclosedIfs, "C1: 40 nested unclosed IF blocks", expectClean: false);
            swIf.Stop();
            check(unclosedIfResult.HasErrors && unclosedIfResult.HasUnparsedStatements && swIf.ElapsedMilliseconds < 5_000,
                $"C1: 40 nested unclosed IF blocks recover linearly without O(2^n) blowup ({swIf.ElapsedMilliseconds} ms)");

            // C2: 30-deep nested SUBSTRING(SUBSTRING(..., 1, 2), 1, 2) must parse cleanly in linear time (< 5,000 ms)
            var nestedSub = "s";
            for (var i = 0; i < 30; i++) nestedSub = $"SUBSTRING({nestedSub}, 1, 2)";
            var nestedSubSql = $"SELECT {nestedSub} FROM t;";
            var swSub = Stopwatch.StartNew();
            var nestedSubResult = ParseAndAssertRoundTrip(nestedSubSql, "C2: 30-deep nested SUBSTRING");
            swSub.Stop();
            var subSel = (GoogleSqlSelectExpression)((GoogleSqlQueryStatement)nestedSubResult.Statements.Single()).Query;
            check(((GoogleSqlExpressionSelectItem)subSel.Items.Single()).Expression is GoogleSqlFunctionCallExpression && swSub.ElapsedMilliseconds < 5_000,
                $"C2: 30-deep nested SUBSTRING parses cleanly without O(2^n) backtracking ({swSub.ElapsedMilliseconds} ms)");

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

            // H4: Unquoted hyphenated BigQuery project IDs in FROM/DDL (while a - b remains subtraction in expressions)
            const string hyphenSql = """
                SELECT a - b AS diff
                FROM bigquery-public-data.samples.shakespeare AS s;
                CREATE TABLE my-proj-123.ds.tbl (id INT64);
                """;
            var hyphen = ParseAndAssertRoundTrip(hyphenSql, "H4: unquoted hyphenated BigQuery project IDs + subtraction");
            check(hyphen.Statements.Count == 2, "H4: both hyphenated-project statements parsed");
            var hyphenSel = (GoogleSqlSelectExpression)((GoogleSqlQueryStatement)hyphen.Statements[0]).Query;
            var diffItem = (GoogleSqlExpressionSelectItem)hyphenSel.Items.Single();
            var tblRef = (GoogleSqlTableReference)hyphenSel.FromClause!.Source;
            var hyphenDdl = (GoogleSqlCreateStatement)hyphen.Statements[1];
            check(diffItem.Expression is GoogleSqlBinaryExpression { Operators: [{ Kind: GoogleSqlTokenKind.Minus }] }
                && tblRef.Name.Segments.Count == 3
                && tblRef.Name.Segments[0].Text == "bigquery-public-data"
                && hyphenDdl.Name.Segments.Count == 3
                && hyphenDdl.Name.Segments[0].Text == "my-proj-123",
                "H4: bigquery-public-data & my-proj-123 parse as 3-segment names while a - b parses as subtraction");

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

            // Round 2 H1: 5,000 repeated unclosed IF blocks must finish in O(N) (< 5,000 ms) with exact round-trip
            var manyUnclosedIfs = string.Concat(Enumerable.Repeat("IF 1 THEN SELECT 1; ", 5_000));
            var swManyIf = Stopwatch.StartNew();
            var manyUnclosedResult = ParseAndAssertRoundTrip(manyUnclosedIfs, "R2-H1: 5,000 unclosed IF blocks", expectClean: false);
            swManyIf.Stop();
            check(manyUnclosedResult.HasErrors
                && manyUnclosedResult.Statements.Count == 5_000
                && swManyIf.ElapsedMilliseconds < 5_000,
                $"R2-H1: 5,000 unclosed IF blocks recover linearly without O(N^2) blowup ({swManyIf.ElapsedMilliseconds} ms)");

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
    }
}
