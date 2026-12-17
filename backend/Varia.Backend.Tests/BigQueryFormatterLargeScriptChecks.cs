using System.Text;
using System.Text.Json;
using Varia.Backend.BigQuery;
using Varia.Backend.Language.Formatting;
using Varia.Backend.Language.Formatting.BigQueryFormatterRules;

namespace Varia.Backend.Tests;

/// <summary>
/// Large multi-statement GoogleSQL scripts (scripting, DDL, DML, PIVOT/UNPIVOT, ML descriptors, JS UDF bodies, comments
/// between statements) format without bogus skipped spans, and a genuine skipped span names the document lines where the
/// statement really is, also behind multi-line sentinels (<c>-- fmt: off</c>, Dataform blocks) and in a range.
/// </summary>
internal static class BigQueryFormatterLargeScriptChecks
{
    /// <summary>Runs these checks alone with every sweep exhaustive: by hand, never in <c>npm run check</c> or CI.</summary>
    public const string SweepsArgument = "--bigquery-formatter-sweeps";

    private static readonly JsonSerializerOptions WireJson = new(JsonSerializerDefaults.Web);

    // A nightly rollup: DECLARE/SET, temp tables, QUALIFY, PIVOT/UNPIVOT, MERGE, DML, BEGIN...EXCEPTION, transactions,
    // LOOP/WHILE/FOR/REPEAT, labels, CALL, EXECUTE IMMEDIATE, EXPORT DATA, DDL, SQL and JS UDFs, literals of every kind,
    // and a last statement without a semicolon.
    internal const string RollupScript = """"
        -- Nightly order rollup
        # hash comment at top
        DECLARE run_date DATE DEFAULT CURRENT_DATE('America/New_York');
        DECLARE cutoff TIMESTAMP DEFAULT TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 3 DAY);
        DECLARE regions ARRAY<STRING> DEFAULT ['us', 'eu', 'apac'];
        DECLARE cfg STRUCT<max_rows INT64, label STRING> DEFAULT STRUCT(1000 AS max_rows, 'nightly' AS label);
        DECLARE i INT64 DEFAULT 0;
        DECLARE row_count INT64;
        DECLARE x, y INT64 DEFAULT 1;

        SET row_count = (SELECT COUNT(*) FROM `my-project.sales_ds.orders` WHERE order_date = run_date);
        SET (x, y) = (SELECT AS STRUCT 1, 2);

        /* Stage 1: temp tables */
        CREATE TEMP TABLE recent_orders AS
        SELECT
          o.order_id,
          o.customer_id,
          o.amount,
          o.created_at,
          ROW_NUMBER() OVER (PARTITION BY o.customer_id ORDER BY o.created_at DESC) AS rn
        FROM `my-project.sales_ds.orders` AS o
        WHERE o.created_at >= cutoff
          AND o.status IN ('PAID', 'SHIPPED')
        QUALIFY rn <= 5;

        CREATE TEMP TABLE customer_totals AS
        WITH base AS (
          SELECT customer_id, SUM(amount) AS total, COUNT(*) AS n
          FROM recent_orders
          GROUP BY customer_id
        ), ranked AS (
          SELECT *, RANK() OVER (ORDER BY total DESC) AS r
          FROM base
        )
        SELECT * FROM ranked WHERE r <= 100;

        CREATE OR REPLACE TEMP TABLE pivoted AS
        SELECT * FROM (
          SELECT customer_id, EXTRACT(MONTH FROM created_at) AS m, amount FROM recent_orders
        )
        PIVOT (SUM(amount) FOR m IN (1 AS jan, 2 AS feb, 3 AS mar));

        CREATE TEMP TABLE unpivoted AS
        SELECT * FROM pivoted
        UNPIVOT (amount FOR month IN (jan, feb, mar));

        -- merge into dims
        MERGE `my-project.sales_ds.customer_dim` T
        USING customer_totals S
        ON T.customer_id = S.customer_id
        WHEN MATCHED AND S.total > T.lifetime_value THEN
          UPDATE SET lifetime_value = S.total, updated_at = CURRENT_TIMESTAMP()
        WHEN NOT MATCHED BY TARGET THEN
          INSERT (customer_id, lifetime_value, updated_at) VALUES (S.customer_id, S.total, CURRENT_TIMESTAMP())
        WHEN NOT MATCHED BY SOURCE AND T.updated_at < cutoff THEN
          DELETE;

        INSERT INTO `my-project.sales_ds.audit_log` (event, at_ts, details)
        VALUES ('rollup', CURRENT_TIMESTAMP(), JSON '{"rows": 10, "ok": true}'),
               ('rollup2', CURRENT_TIMESTAMP(), JSON '{"rows": 0}');

        UPDATE `my-project.sales_ds.orders` o
        SET o.flag = TRUE
        FROM customer_totals c
        WHERE o.customer_id = c.customer_id AND c.r <= 10;

        DELETE FROM `my-project.sales_ds.staging` WHERE load_date < DATE_SUB(run_date, INTERVAL 30 DAY);

        BEGIN
          DECLARE inner_count INT64 DEFAULT 0;
          SET inner_count = (SELECT COUNT(*) FROM customer_totals);
          IF inner_count = 0 THEN
            SELECT 'no data' AS msg;
          ELSEIF inner_count < 10 THEN
            SELECT 'little data' AS msg;
          ELSE
            SELECT 'lots of data' AS msg, inner_count;
          END IF;
        EXCEPTION WHEN ERROR THEN
          SELECT @@error.message, @@error.statement_text;
        END;

        BEGIN TRANSACTION;
        INSERT INTO `my-project.sales_ds.t1` SELECT * FROM recent_orders;
        DELETE FROM `my-project.sales_ds.t2` WHERE TRUE;
        COMMIT TRANSACTION;

        LOOP
          SET i = i + 1;
          IF i >= 3 THEN
            LEAVE;
          END IF;
        END LOOP;

        WHILE i < 10 DO
          SET i = i + 1;
          CONTINUE;
        END WHILE;

        FOR rec IN (SELECT customer_id, total FROM customer_totals LIMIT 5)
        DO
          INSERT INTO `my-project.sales_ds.top_customers` (customer_id, total) VALUES (rec.customer_id, rec.total);
        END FOR;

        REPEAT
          SET i = i - 1;
        UNTIL i <= 0
        END REPEAT;

        outer_loop: LOOP
          SET i = i + 1;
          IF i > 5 THEN LEAVE outer_loop; END IF;
        END LOOP outer_loop;

        CALL `my-project.sales_ds.refresh_stats`(run_date, 'full');

        EXECUTE IMMEDIATE 'SELECT COUNT(*) FROM `my-project.sales_ds.orders` WHERE amount > ?' INTO row_count USING 100;
        EXECUTE IMMEDIATE FORMAT('SELECT %d', 5);

        EXPORT DATA OPTIONS (
          uri = 'gs://my-bucket/exports/orders-*.csv',
          format = 'CSV',
          overwrite = TRUE,
          header = TRUE,
          field_delimiter = ','
        ) AS
        SELECT order_id, amount FROM recent_orders ORDER BY order_id;

        CREATE OR REPLACE TABLE `my-project.sales_ds.daily_summary`
        PARTITION BY DATE(created_at)
        CLUSTER BY customer_id
        OPTIONS (description = 'Daily summary', labels = [('team', 'sales')])
        AS
        SELECT customer_id, DATE(created_at) AS d, SUM(amount) AS total, ANY_VALUE(created_at) AS created_at
        FROM recent_orders
        GROUP BY customer_id, d;

        CREATE OR REPLACE VIEW `my-project.sales_ds.v_top` AS
        SELECT c.*, SAFE.PARSE_DATE('%Y-%m-%d', '2024-01-01') AS d, SAFE_DIVIDE(c.total, c.n) AS avg_amt
        FROM customer_totals c;

        CREATE TEMP FUNCTION add_one(x INT64) AS (x + 1);

        CREATE OR REPLACE FUNCTION `my-project.sales_ds.parse_json_js`(json_str STRING)
        RETURNS ARRAY<STRUCT<k STRING, v FLOAT64>>
        LANGUAGE js
        AS r"""
          var obj = JSON.parse(json_str);
          var out = [];
          for (var k in obj) { out.push({k: k, v: obj[k]}); }
          // a ; semicolon inside the body
          return out;
        """;

        CREATE TEMP FUNCTION multiline_js(a STRING)
        RETURNS STRING
        LANGUAGE js AS """
          return a + ";" + 'x';
        """;

        SELECT
          ARRAY<STRUCT<a INT64, b STRING>>[(1, 'x'), (2, 'y')] AS arr,
          STRUCT<id INT64, tags ARRAY<STRING>>(1, ['a', 'b']) AS s,
          [1, 2, 3] AS nums,
          (SELECT AS STRUCT 1 AS a, 'b' AS b) AS st,
          CASE WHEN amount > 100 THEN 'big' WHEN amount > 10 THEN 'mid' ELSE 'small' END AS bucket,
          INTERVAL 5 DAY AS iv,
          INTERVAL '1-2 3 4:5:6' YEAR TO SECOND AS iv2,
          DATE '2024-01-01' AS d,
          TIMESTAMP '2024-01-01 00:00:00 UTC' AS ts,
          NUMERIC '1.23' AS num,
          JSON '{"a": [1, 2]}' AS j,
          b'bytes' AS byt,
          r'raw\d+' AS re,
          'it\'s escaped\n' AS esc,
          """triple "quoted" string""" AS tq,
          @param_one AS p1,
          @@project_id AS proj,
          add_one(2) AS plus
        FROM recent_orders, UNNEST(regions) AS region WITH OFFSET AS pos
        WHERE region != 'xx'
        ORDER BY pos
        LIMIT 10;

        ASSERT (SELECT COUNT(*) FROM customer_totals) > 0 AS 'customer_totals must not be empty';

        SELECT * EXCEPT (rn) REPLACE (amount * 2 AS amount)
        FROM recent_orders
        WHERE created_at BETWEEN cutoff AND CURRENT_TIMESTAMP()
        WINDOW w AS (PARTITION BY customer_id ORDER BY created_at);

        SELECT customer_id, SUM(amount) OVER w AS running
        FROM recent_orders
        WINDOW w AS (PARTITION BY customer_id ORDER BY created_at ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW);

        -- final statement without semicolon
        SELECT 1 AS done
        """";

    // DDL, procedures, table functions, recursive CTEs, aggregates and subscripts, set operations, a CASE statement,
    // nested exception blocks, LOAD DATA, ML.PREDICT descriptors and comments holding semicolons.
    internal const string WarehouseScript = """"
        CREATE SCHEMA IF NOT EXISTS `my-project.staging_ds` OPTIONS (location = 'US');
        DROP TABLE IF EXISTS `my-project.staging_ds.tmp_events`;
        TRUNCATE TABLE `my-project.staging_ds.events`;
        ALTER TABLE `my-project.staging_ds.events` ADD COLUMN IF NOT EXISTS source STRING;
        ALTER TABLE `my-project.staging_ds.events` SET OPTIONS (expiration_timestamp = TIMESTAMP '2030-01-01 00:00:00 UTC');

        CREATE TABLE IF NOT EXISTS `my-project.staging_ds.events` (
          event_id STRING NOT NULL,
          user_id INT64,
          payload JSON,
          tags ARRAY<STRING>,
          attrs STRUCT<name STRING, score FLOAT64>,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP()
        )
        PARTITION BY DATE(created_at)
        CLUSTER BY user_id
        OPTIONS (require_partition_filter = TRUE);

        CREATE OR REPLACE PROCEDURE `my-project.staging_ds.load_events`(IN p_date DATE, OUT p_rows INT64)
        BEGIN
          DECLARE msg STRING;
          INSERT INTO `my-project.staging_ds.events` (event_id, user_id, created_at)
          SELECT GENERATE_UUID(), user_id, TIMESTAMP(p_date)
          FROM `my-project.raw_ds.events_*`
          WHERE _TABLE_SUFFIX BETWEEN FORMAT_DATE('%Y%m%d', p_date) AND FORMAT_DATE('%Y%m%d', DATE_ADD(p_date, INTERVAL 1 DAY));
          SET p_rows = @@row_count;
          IF p_rows = 0 THEN
            RAISE USING MESSAGE = FORMAT('No rows for %t', p_date);
          END IF;
          RETURN;
        END;

        CREATE OR REPLACE TABLE FUNCTION `my-project.staging_ds.events_for`(uid INT64)
        AS (
          SELECT * FROM `my-project.staging_ds.events` WHERE user_id = uid
        );

        CREATE MATERIALIZED VIEW `my-project.staging_ds.mv_counts`
        OPTIONS (enable_refresh = TRUE, refresh_interval_minutes = 60)
        AS SELECT user_id, COUNT(*) AS n FROM `my-project.staging_ds.events` GROUP BY user_id;

        WITH RECURSIVE nums AS (
          SELECT 1 AS n
          UNION ALL
          SELECT n + 1 FROM nums WHERE n < 10
        )
        SELECT n FROM nums;

        SELECT DISTINCT
          e.user_id,
          ARRAY_AGG(e.event_id IGNORE NULLS ORDER BY e.created_at DESC LIMIT 1)[SAFE_OFFSET(0)] AS last_event,
          APPROX_QUANTILES(e.attrs.score, 100)[OFFSET(50)] AS median_score,
          STRING_AGG(DISTINCT t, ', ' ORDER BY t) AS all_tags,
          COUNTIF(e.attrs.score > 0.5) AS high,
          JSON_VALUE(e.payload, '$.device.os') AS os,
          e.payload.device.model AS model,
          CAST(e.created_at AS STRING FORMAT 'YYYY-MM-DD') AS d,
          SAFE_CAST('12' AS INT64) AS twelve,
          IF(e.user_id IS NULL, 'anon', 'known') AS kind,
          e.user_id IS DISTINCT FROM 5 AS not_five,
          EXISTS (SELECT 1 FROM UNNEST(e.tags) AS tg WHERE tg = 'vip') AS is_vip,
          'x' LIKE ANY ('a%', 'x%') AS like_any
        FROM `my-project.staging_ds.events` FOR SYSTEM_TIME AS OF TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 1 HOUR) AS e
        LEFT JOIN UNNEST(e.tags) AS t
        CROSS JOIN UNNEST(GENERATE_ARRAY(1, 3)) AS k
        WHERE e.user_id IN UNNEST(@user_ids)
          AND e.created_at > TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 7 DAY)
        GROUP BY ALL
        HAVING COUNT(*) > 1
        ORDER BY e.user_id NULLS LAST;

        CREATE OR REPLACE TEMP TABLE hour_ago AS
        SELECT o.event_id FROM `my-project.staging_ds.events` AS o
          FOR SYSTEM_TIME AS OF TIMESTAMP_SUB(CURRENT_TIMESTAMP(), INTERVAL 1 HOUR)
        WHERE o.user_id IS NOT NULL;

        SELECT * FROM `my-project.staging_ds.events` TABLESAMPLE SYSTEM (10 PERCENT);

        SELECT user_id FROM a
        EXCEPT DISTINCT
        SELECT user_id FROM b
        INTERSECT DISTINCT
        SELECT user_id FROM c;

        CASE
          WHEN (SELECT COUNT(*) FROM a) > 0 THEN
            SELECT 'has rows';
          ELSE
            SELECT 'empty';
        END CASE;

        BEGIN
          BEGIN
            SELECT 1/0;
          EXCEPTION WHEN ERROR THEN
            SELECT 'inner', @@error.message;
            RAISE;
          END;
        EXCEPTION WHEN ERROR THEN
          SELECT 'outer';
        END;

        LOAD DATA OVERWRITE `my-project.staging_ds.loaded`
        FROM FILES (format = 'CSV', uris = ['gs://bucket/path/*.csv'], skip_leading_rows = 1);

        CREATE OR REPLACE EXTERNAL TABLE `my-project.staging_ds.ext`
        OPTIONS (format = 'PARQUET', uris = ['gs://bucket/p/*.parquet']);

        INSERT `my-project.staging_ds.events` (event_id) WITH src AS (SELECT 'a' AS id) SELECT id FROM src;

        SELECT * FROM ML.PREDICT(MODEL `my-project.ml.model1`, (SELECT * FROM `my-project.staging_ds.events`));


        SELECT
          a,
          -- trailing comment ; with semicolon
          b # hash ; comment
        FROM t /* block ; comment */
        WHERE c = 'semi;colon';

        SELECT FORMAT("%s", "double \"quoted\"") AS dq, '''triple 'single' quotes''' AS ts3;

        SELECT * FROM t1 JOIN t2 USING (id) FULL OUTER JOIN t3 ON t2.id = t3.id;

        SELECT ARRAY(SELECT AS STRUCT x, y FROM UNNEST([STRUCT(1 AS x, 2 AS y)])) AS arr_struct;

        SELECT RANGE(DATE '2024-01-01', DATE '2024-02-01') AS r;

        SELECT 1
        """";

    private static readonly (string Name, object? Options, object? Classes)[] Profiles =
    [
        ("varia-calm", null, null),
        ("strict-sql-server", new { tableAliasAs = "always", joinOuter = "explicit" }, null),
        ("river", new { clauseAlign = "river", commaPos = "leading", alignAs = true, alignOnEquals = true, alignCaseThen = true }, null),
        ("compact", new { maxLineWidth = 120, indentSize = 2, colLayout = "inlineIfFits", cteColLayout = "inlineIfFits", nlAfterSelect = false, blankBetweenStatements = 0, blankBetweenCtes = 0, andBreakPolicy = "inlineIfFits", orBreakPolicy = "inlineIfFits", updateSetLayout = "inlineIfFits" }, null),
        ("casing-only", null, new { layout = false, casing = true, normalize = false, rewrite = false }),
        ("bigquery-standard", new { indentSize = 2, bqTrailingComma = "add", bqTypeAliases = "canonical", bqHashComments = "toDash", semicolons = "finalOptional", tableAliasAs = "always" }, null)
    ];

    // The built-in profiles, plus the comma and comment-alignment choices that move trailing comments.
    private static readonly (string Name, object? Options, object? Classes)[] TrailingCommentProfiles =
    [
        .. Profiles,
        ("leading-commas", new { commaPos = "leading" }, null),
        ("aligned-comments", new { alignTrailComments = true, maxBlankLines = 0 }, null),
        ("river-aligned-comments", new { clauseAlign = "river", commaPos = "leading", alignAs = true, alignTrailComments = true, trailCommentGap = 4, nlAfterSelect = false }, null),
        ("inline-fit-aligned-comments", new { colLayout = "inlineIfFits", commaPos = "leading", alignTrailComments = true, semicolons = "finalOptional", kwCase = "lower" }, null)
    ];

    public static void Run(Action<bool, string> check, bool exhaustive = false)
    {
        var service = new SqlFormatService();

        // The sweeps below (and the profile and line-ending cross-products of a few repro tables) try every combination only
        // under SweepsArgument: thousands of formats, too slow for CI. The suite tries every stride-th one, each stride
        // coprime to the counts inside its loop so the sample still reaches every construct, comment shape and profile,
        // rotating which goes with which; a sweep whose stride a loop count could defeat checks its sample's coverage.
        // Three large-script checks are cut down too (the long CRLF script's repetitions, and the profiles that run the
        // commented and end-comment large scripts), back to their full form under SweepsArgument.
        Func<bool> Sample(int stride)
        {
            var i = 0;
            return () => exhaustive || i++ % stride == 0;
        }

        FormatSqlResult Fmt(string sql, object? options = null, object? classes = null, FormatSqlRange? range = null, string dialect = Providers.BigQuery) =>
            service.Format(new FormatSqlArgs(
                sql,
                Dialect: dialect,
                Range: range,
                EnabledClasses: classes is null ? null : JsonSerializer.SerializeToElement(classes, WireJson),
                Options: options is null ? null : JsonSerializer.SerializeToElement(options, WireJson),
                Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = true }, WireJson)),
                null,
                CancellationToken.None);

        static string Fallbacks(FormatSqlResult r) => string.Join("; ", r.Report.SkippedSpans
            .Where(s => s.Kind is not ("fmtOff" or "fmtSkip"))
            .Select(s => $"{s.Kind} L{s.StartLine}-{s.EndLine}: {s.Reason}"));

        // The pairs of loop values a sweep's sample missed: every value of each loop should meet every value of each other.
        static List<string> MissedPairs(List<string[]> every, List<string[]> taken)
        {
            var missed = new List<string>();
            for (var a = 0; a < every[0].Length; a++)
            for (var b = a + 1; b < every[0].Length; b++)
            {
                var met = taken.Select(t => (t[a], t[b])).ToHashSet();
                missed.AddRange(every.Select(t => (t[a], t[b])).Distinct().Where(p => !met.Contains(p)).Select(p => $"{p.Item1} with {p.Item2}"));
            }
            return missed;
        }

        static int LineOf(string sql, string marker)
        {
            var at = sql.IndexOf(marker, StringComparison.Ordinal);
            var line = 1;
            for (var i = 0; i < at; i++)
                if (sql[i] == '\n') line++;
            return line;
        }

        // 1. Valid large scripts format under every built-in profile with no skipped span, verified and idempotent.
        foreach (var (label, script) in new[] { ("rollup", RollupScript), ("warehouse", WarehouseScript) })
        {
            foreach (var (name, options, classes) in Profiles)
            {
                var r = Fmt(script, options, classes);
                check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0,
                    $"Large {label} script formats under '{name}' with no skipped span (abort={r.AbortReason}, spans={Fallbacks(r)})");
            }
        }

        // commaPos 'preserve' (Formatter Studio's preserve choice) keeps each comma on its source side. In a column list
        // (CREATE TABLE, STRUCT types) the item's last token is its own comma, so a comma that ended its line read as one
        // that started it: trailing commas turned leading, and every multi-column CREATE TABLE fell back with a warning.
        foreach (var (label, script) in new[] { ("rollup", RollupScript), ("warehouse", WarehouseScript) })
        {
            var r = Fmt(script, new { commaPos = "preserve" });
            check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0,
                $"Large {label} script formats under commaPos 'preserve' with no skipped span (abort={r.AbortReason}, spans={Fallbacks(r)})");
        }
        foreach (var (sql, expected) in new[]
        {
            ("CREATE TABLE t (\n  a INT64,\n  b STRING\n);", "    a INT64,\n    b STRING\n"),
            ("CREATE TABLE t (\n  a INT64\n  , b STRING\n);", "    a INT64\n    , b STRING\n"),
            ("CREATE TABLE t (\n  a INT64,\n  b STRING\n  , c DATE\n)\nPARTITION BY c\nCLUSTER BY a, b\nOPTIONS (description = 'x');", "    a INT64,\n    b STRING\n    , c DATE\n"),
            ("CREATE TABLE t (\n  a INT64, -- first\n  b STRING\n);", "    a INT64,  -- first\n    b STRING\n"),
            ("CREATE TABLE t (\n  a INT64 /* x */,\n  b STRING\n);", "    a INT64 /* x */,\n"),
            ("SELECT\n  a,\n  b\nFROM t;", "    a,\n    b\n"),
            ("SELECT\n  a\n  , b\nFROM t;", "    a\n    , b\n")
        })
        {
            var r = Fmt(sql, new { commaPos = "preserve" });
            check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0 && r.FormattedSql.Contains(expected, StringComparison.Ordinal),
                $"commaPos 'preserve' keeps each comma on its source side: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
        }

        // 2. A long script (both scripts repeated, CRLF) keeps verifying, with no skipped span. Four repetitions already pass
        // every statement shape and line-ending path; the exhaustive sweeps go to the full twelve.
        {
            var repeats = exhaustive ? 12 : 4;
            var sb = new StringBuilder();
            for (var i = 0; i < repeats; i++)
                sb.Append(RollupScript).Append(";\n").Append(WarehouseScript).Append(";\n");
            var longScript = sb.ToString().Replace("\n", "\r\n", StringComparison.Ordinal);
            var r = Fmt(longScript);
            check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0 && r.FormattedSql.Contains("\r\n", StringComparison.Ordinal),
                $"A {longScript.Length:N0}-character CRLF script of many statements formats with no skipped span (abort={r.AbortReason}, spans={Fallbacks(r)})");
        }

        // 3. Minimized repros of constructs that used to fall back verbatim as parse errors.
        foreach (var (sql, expected) in new[]
        {
            ("SELECT * FROM t PIVOT(SUM(sales) FOR quarter IN ('Q1', 'Q2'))", "FROM t PIVOT (SUM(sales) FOR quarter IN ('Q1', 'Q2'))"),
            ("select * from t pivot(sum(sales) as total, count(*) as n for quarter in ('Q1' as q1, 'Q2' as q2)) as p", "PIVOT (SUM(sales) AS total, COUNT(*) AS n FOR quarter IN ('Q1' AS q1, 'Q2' AS q2)) AS p"),
            ("SELECT * FROM (SELECT a, b FROM t) PIVOT(MAX(a) FOR b IN (1, 2))", ") PIVOT (MAX(a) FOR b IN (1, 2))"),
            ("SELECT * FROM t UNPIVOT(val FOR col IN (q1, q2))", "FROM t UNPIVOT (val FOR col IN (q1, q2))"),
            ("SELECT * FROM t UNPIVOT INCLUDE NULLS ((a, b) FOR s IN ((q1, q2) AS 'first', (q3, q4) AS 'second')) AS u", "UNPIVOT INCLUDE NULLS ((a, b) FOR s IN ((q1, q2) AS 'first', (q3, q4) AS 'second')) AS u"),
            ("SELECT * FROM t AS x PIVOT(SUM(x.v) FOR x.k IN ('a')) JOIN u ON u.id = id", "FROM t AS x PIVOT (SUM(x.v) FOR x.k IN ('a'))"),
            ("SELECT pivot FROM t pivot", "FROM t pivot"),
            ("SELECT * FROM ML.PREDICT(MODEL `p.ds.m`, TABLE ds.t, STRUCT(0.5 AS threshold))", "ML.PREDICT(MODEL `p.ds.m`, TABLE ds.t, STRUCT(0.5 AS threshold))"),
            ("SELECT * FROM APPENDS(TABLE ds.t, NULL, NULL)", "APPENDS(TABLE ds.t, NULL, NULL)"),
            ("CREATE SEARCH INDEX IF NOT EXISTS idx ON `p-1.ds.t` (ALL COLUMNS) OPTIONS (analyzer = 'LOG_ANALYZER');", "CREATE SEARCH INDEX IF NOT EXISTS idx ON `p-1.ds.t`"),
            ("create or replace vector index vi on ds.t (embedding) storing (a, b) options (index_type = 'IVF');", "CREATE OR REPLACE VECTOR INDEX vi ON ds.t"),
            ("CREATE ROW ACCESS POLICY f ON ds.t GRANT TO ('user:a@example.com') FILTER USING (region = 'US');", "GRANT TO ('user:a@example.com') FILTER USING (region = 'US')"),
            ("CREATE RESERVATION `admin.region-us.prod` OPTIONS (slot_capacity = 100);", "CREATE RESERVATION `admin.region-us.prod`"),
            ("SELECT * FROM ds.t MATCH_RECOGNIZE (ORDER BY ts MEASURES COUNT(*) AS n PATTERN (a b+) DEFINE b AS b.x > a.x);", "MATCH_RECOGNIZE (ORDER BY ts MEASURES COUNT(*) AS n PATTERN (a b+) DEFINE b AS b.x > a.x)"),
            ("SELECT * FROM t AS t1 FOR SYSTEM_TIME AS OF '2024-01-01';", "FROM t AS t1 FOR SYSTEM_TIME AS OF '2024-01-01';"),
            ("SELECT * FROM t t1 FOR SYSTEM_TIME AS OF '2024-01-01' JOIN u FOR SYSTEM_TIME AS OF '2024-01-02' AS u1 ON t1.a = u1.a;", "FROM t t1 FOR SYSTEM_TIME AS OF '2024-01-01'\nINNER JOIN u FOR SYSTEM_TIME AS OF '2024-01-02' AS u1 ON t1.a = u1.a;")
        })
        {
            var r = Fmt(sql);
            check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0 && r.FormattedSql.Contains(expected, StringComparison.Ordinal),
                $"Formats without a skipped span: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
        }

        // A comment on its own line after a trailing comma, under leading commas, printed `, -- note` and then `,  -- note`
        // on the next pass: not idempotent, so the statement fell back verbatim with an unsupportedConstruct span.
        foreach (var sql in new[]
        {
            "SELECT\n  a,\n  -- note\n  b\nFROM t;",
            "SELECT a, b FROM t\nGROUP BY\n  a,\n  # note\n  b\nORDER BY\n  a,\n  /* note */\n  b;",
            "CREATE TABLE t (\n  a INT64,\n  -- note\n  b STRING\n);",
            "INSERT INTO t (a,\n  -- c\n  b) VALUES (1,\n  -- d\n  2);",
            "UPDATE t SET a = 1,\n  -- e\n  b = 2 WHERE TRUE;"
        })
        {
            foreach (var options in new object[] { new { commaPos = "leading" }, new { clauseAlign = "river", commaPos = "leading", alignAs = true } })
            {
                var r = Fmt(sql, options);
                check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0 && r.FormattedSql.Contains(", ", StringComparison.Ordinal),
                    $"Leading commas keep an own-line comment idempotently: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
            }
        }

        // A comment on its own line beside a clause keyword printed after the keyword (`WHERE -- c`, `INNER -- c` once
        // JOIN gained INNER, `SELECT 1-- c` before a `;` on the next line); the next pass read it as the keyword's trailing
        // comment and padded it by trailCommentGap, so the statement fell back verbatim with a warning. A comment that
        // trailed the last item of an aligned list moved past the `;` on the next pass and lost its alignment padding.
        // 5 is coprime to the 18 profile and gap pairs of a row, so the rows rotate through every pair.
        var takeGap = Sample(5);
        var gapPairsRun = new HashSet<(string, int)>();
        foreach (var (sql, kept) in new[]
        {
            ("SELECT a FROM t\n-- join\nJOIN u ON t.a = u.a;", "-- join"),
            ("SELECT a FROM t\nJOIN u ON t.a = u.a\n-- second join\nJOIN v ON v.a = u.a;", "-- second join"),
            ("SELECT a FROM t\nLEFT JOIN u\n-- c\nON t.a = u.a;", "-- c"),
            ("SELECT a FROM t WHERE\n  -- first\n  a = 1;", "-- first"),
            ("SELECT a FROM t WHERE\n  /* first */\n  a = 1;", "/* first */"),
            ("SELECT a\nFROM\n  -- src\n  t;", "-- src"),
            ("WITH\n-- first\na AS (SELECT 1 AS x)\nSELECT * FROM a;", "-- first"),
            ("INSERT INTO t\n-- cols\n(a) VALUES (1);", "-- cols"),
            ("SELECT 1\n-- tail\n;", "-- tail"),
            ("SELECT a, b FROM t\n# grouping\nGROUP BY a, b\nHAVING\n  -- only many\n  COUNT(*) > 1;", "-- only many"),
            ("SELECT * FROM t1 JOIN t2 USING (id) FULL\n-- outer\nOUTER JOIN t3 ON t2.id = t3.id;", "-- outer"),
            ("SELECT * FROM t1 AS a LEFT\n-- outer\nOUTER JOIN t2 AS b USING (id);", "-- outer"),
            ("SELECT\n    a\n\n-- before\n   , -- after\n    b\nFROM t;", "-- before")
        })
        {
            foreach (var (name, options, classes) in Profiles)
            {
                // A rotating share of the gaps, each profile and gap pair at least once (all of them under the exhaustive sweeps).
                foreach (var gap in new[] { 2, 1, 4 })
                {
                    if (!takeGap()) continue;
                    gapPairsRun.Add((name, gap));
                    var merged = JsonSerializer.SerializeToElement(options ?? new { }, WireJson).Deserialize<Dictionary<string, object>>(WireJson)!;
                    merged["trailCommentGap"] = gap;
                    var r = Fmt(sql, merged, classes);
                    check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0
                        && r.FormattedSql.Split('\n').Any(l => l.Trim() == kept),
                        $"An own-line comment beside a clause keyword formats in place under {name}, trailCommentGap {gap}: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
                }
            }
        }
        check(gapPairsRun.Count == Profiles.Length * 3,
            $"The own-line comment checks run every profile with every trailCommentGap ({gapPairsRun.Count} of {Profiles.Length * 3} pairs)");
        {
            var r = Fmt("SELECT a FROM t\n-- join\nJOIN u ON t.a = u.a;");
            check(r.FormattedSql.Contains("-- join\nINNER JOIN u", StringComparison.Ordinal),
                $"A comment above JOIN stays above the INNER JOIN it becomes (got:\n{r.FormattedSql})");
            var where = Fmt("SELECT a FROM t WHERE\n  -- first\n  a = 1;");
            check(where.FormattedSql.Contains("WHERE\n    -- first\n    a = 1;", StringComparison.Ordinal),
                $"A comment above a WHERE predicate keeps its own line, indented with the predicate (got:\n{where.FormattedSql})");
        }
        // Under leading commas a comment after a comma prints beside it (`,  -- note`), and the next pass reads it as the
        // comma's own: a river comma join padded it by trailCommentGap, and in a list that keeps no blank lines (function
        // arguments, array literals) the blank line after it was dropped.
        foreach (var sql in new[]
        {
            "SELECT * FROM a,\n-- note\nb;",
            "SELECT f(a,\n  -- note\n\n  b) FROM t;",
            "SELECT f(a,\n  -- one\n\n  -- two\n  b) FROM t;",
            "SELECT [1,\n  -- one\n\n  -- two\n  2] AS a FROM t;"
        })
        {
            foreach (var options in new object[] { new { commaPos = "leading" }, new { clauseAlign = "river" }, new { clauseAlign = "river", commaPos = "leading", alignAs = true } })
            {
                var r = Fmt(sql, options);
                check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0,
                    $"A comment after a comma formats idempotently: {sql} {JsonSerializer.Serialize(options)} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
            }
        }
        // A comma alone on its line with a comment above it and one below: the comma starts a line on the first pass, so the
        // comment below prints beside it, `, -- c2`, which the next pass reads as the comma's own and pads by trailCommentGap
        // (and a block comment then pulled the next item onto its line, and a blank line after it was dropped), so a valid
        // statement fell back verbatim. Lists that print their commas inline (window PARTITION BY, ROLLUP, PIVOT IN,
        // DECLARE) did it under every profile.
        foreach (var template in new[]
        {
            "SELECT a{S}b FROM t;", "SELECT f(a{S}b) FROM t;", "INSERT INTO t (a{S}b) VALUES (1{S}2);", "SELECT a FROM t WHERE a LIKE ANY ('x'{S}'y');",
            "SELECT * FROM a{S}b;", "SELECT a FROM t ORDER BY a{S}b;", "SELECT ROW_NUMBER() OVER (PARTITION BY a{S}b ORDER BY c) AS rn FROM t;",
            "SELECT a FROM t GROUP BY ROLLUP (a{S}b);", "SELECT * FROM t PIVOT (SUM(v) FOR q IN ('a'{S}'b'));", "DECLARE x{S}y INT64;"
        })
        {
            foreach (var separator in new[] { "\n-- c1\n,\n-- c2\n", "\n\n-- c1\n,\n-- c2\n\n", "\n/* c1 */\n,\n# c2\n", "\n-- c1\n,\n/* c2 */\n", "\n-- c1\n,\n/* c2 */\n\n", ",\n-- c2\n\n" })
            {
                var sql = template.Replace("{S}", separator, StringComparison.Ordinal);
                foreach (var options in new object[] { new { commaPos = "leading" }, new { clauseAlign = "river", commaPos = "leading", alignAs = true }, new { }, new { clauseAlign = "river" }, new { commaPos = "leading", trailCommentGap = 4 } })
                {
                    var r = Fmt(sql, options);
                    check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0
                        && r.FormattedSql.Contains("c2", StringComparison.Ordinal) && (!separator.Contains("c1", StringComparison.Ordinal) || r.FormattedSql.Contains("c1", StringComparison.Ordinal)),
                        $"A comma between comments formats in place: {sql} {JsonSerializer.Serialize(options)} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
                }
            }
        }
        {
            var r = Fmt("SELECT a\n-- c1\n,\n-- c2\nb FROM t;", new { commaPos = "leading" });
            check(r.FormattedSql.Contains("    -- c1\n    ,  -- c2\n    b\n", StringComparison.Ordinal),
                $"A comma between comments keeps each comment on its side, the one below spaced by trailCommentGap (got:\n{r.FormattedSql})");
        }
        foreach (var (sql, options) in new (string, object)[]
        {
            ("INSERT INTO t (\n  a, -- a\n  b -- b\n)\nSELECT\n  1, -- x\n  2 -- y\n;", new { alignTrailComments = true }),
            ("SELECT\n  1000, -- x\n  2 -- y\n;", new { alignTrailComments = true }),
            ("SELECT\n  1000 AS aaaa, -- x\n  2 AS b -- y\n;", new { alignTrailComments = true, alignAs = true }),
            ("UPDATE t SET\n  aaaa = 1, -- x\n  b = 2 -- y\n;", new { alignTrailComments = true, alignEquals = true })
        })
        {
            var r = Fmt(sql, options);
            check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0,
                $"An aligned trailing comment before a final `;` formats idempotently: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
        }

        // A blank line next to that comment moved across the comma on the next pass (a leading comma's blank line was not
        // seen at all), and a comment inside an inline list (a window's PARTITION BY) gained a space: both fell back.
        foreach (var sql in new[]
        {
            "SELECT\n  a,\n\n  -- note\n  b\nFROM t;",
            "SELECT\n  a,\n  -- note\n\n  b\nFROM t;",
            "SELECT\n  a,\n\n  -- note\n\n  b\nFROM t;",
            "SELECT\n  a,\n\n  b\nFROM t;",
            "SELECT\n  a\n\n  , b\nFROM t;",
            "SELECT ROW_NUMBER() OVER (PARTITION BY a,\n  -- note\n  b ORDER BY c) AS rn FROM t;",
            "SELECT ROW_NUMBER() OVER (ORDER BY a,\n -- note\n b) AS rn FROM t;",
            "SELECT f(a,\n  # note\n  b), x IN (1,\n  -- one\n  2) FROM t;"
        })
        {
            foreach (var (name, options, classes) in Profiles)
            {
                var r = Fmt(sql, options, classes);
                check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0,
                    $"An own-line comment or blank line in a list formats under '{name}' with no skipped span: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
            }
        }

        // Under leading commas a comment that ends a comma's line keeps the trailCommentGap it had before own-line comments
        // were placed beside the comma (`,  -- note`); a line comment that trailed the comma keeps it beside the item it
        // followed (`a  -- first`, marked `~` below); a block comment keeps one space. Previewing the comment's normalization must not declare it twice, or the
        // statement fails verification and falls back.
        foreach (var gap in new[] { 1, 2, 4 })
        {
            var pad = "," + new string(' ', gap);
            foreach (var (sql, expected, extra) in new (string, string, object?)[]
            {
                ("SELECT COALESCE(\n  a, -- first\n  b, -- second\n  0\n) AS v FROM ds.t;", "~-- first", null),
                ("SELECT\n  a, -- first\n  b\nFROM ds.t;", "~-- first", null),
                ("SELECT\n  a,\n  -- note\n  b\nFROM ds.t;", pad + "-- note\n", null),
                ("SELECT a FROM ds.t ORDER BY a,\n  # note\n  b;", pad + "# note\n", null),
                ("SELECT a FROM ds.t ORDER BY a,\n  # note\n  b;", pad + "-- note\n", new { bqHashComments = "toDash" }),
                ("SELECT\n  a,\n  /* note */\n  b\nFROM ds.t;", ", /* note */\n", null),
                ("SELECT\n  a,\n  /* note */\n  b\nFROM ds.t;", pad + "-- note\n", new { commentStyle = "line" }),
                ("SELECT\n  a,\n  -- note\n  b\nFROM ds.t;", ", /* note */\n", new { commentStyle = "block" }),
                ("SELECT\n  a, /* first */\n  b\nFROM ds.t;", ", /* first */\n", null),
                ("CREATE TABLE ds.t (\n  a INT64, -- first\n  b STRING\n);", "~-- first", null),
                ("SELECT * FROM ds.a,\n-- note\nds.b;", pad + "-- note\n", new { clauseAlign = "river" })
            })
            {
                foreach (var baseOptions in new object[] { new { commaPos = "leading" }, new { clauseAlign = "river", commaPos = "leading", alignAs = true } })
                {
                    var merged = JsonSerializer.SerializeToElement(baseOptions, WireJson).Deserialize<Dictionary<string, object>>(WireJson)!;
                    if (extra is not null)
                        foreach (var (key, value) in JsonSerializer.SerializeToElement(extra, WireJson).Deserialize<Dictionary<string, object>>(WireJson)!)
                            merged[key] = value;
                    merged["trailCommentGap"] = gap;
                    var r = Fmt(sql, merged);
                    var placed = expected.StartsWith('~')
                        ? r.FormattedSql.Split('\n').Any(l => l.EndsWith(new string(' ', gap) + expected[1..], StringComparison.Ordinal)
                            && l.Length >= gap + expected.Length && l.TrimStart()[0] != ',' && l[^(gap + expected.Length)] != ' ')
                        : r.FormattedSql.Contains(expected, StringComparison.Ordinal);
                    check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0 && placed,
                        $"A comment ending a leading comma's line is spaced as {expected.TrimEnd()} under trailCommentGap {gap}: {sql} {JsonSerializer.Serialize(merged)} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
                }
            }
        }

        // A blank line that maxBlankLines 0 drops, or a comment that the next pass reads on the comma rather than on the item,
        // decided the layout (inline or broken, aligned or not) on one pass only, so the statement fell back.
        foreach (var (sql, options) in new (string, object)[]
        {
            ("SELECT\n  a,\n\n\n  b\nFROM ds.t;", new { maxBlankLines = 0 }),
            ("SELECT a, b FROM ds.t GROUP BY a,\n\n b ORDER BY a,\n\n b;", new { maxBlankLines = 0 }),
            ("SELECT\n  a,\n\n\n  b\nFROM ds.t;", new { maxBlankLines = 0, commaPos = "leading" }),
            ("SELECT\n  a, -- c1\n\n  b, -- c2\n  c -- c3\nFROM ds.t;", new { maxBlankLines = 0, alignTrailComments = true }),
            ("SELECT a -- c1\n  , b -- c2\n  , c -- c3\nFROM ds.t;", new { trailCommentGap = 5, alignTrailComments = true }),
            ("SELECT a -- c1\n  , b -- c2\n  , c -- c3\nFROM ds.t;", new { alignTrailComments = true })
        })
        {
            foreach (var (name, profile, classes) in Profiles.Where(p => p.Name is "compact" or "varia-calm"))
            {
                var merged = JsonSerializer.SerializeToElement(profile ?? new { }, WireJson).Deserialize<Dictionary<string, object>>(WireJson)!;
                foreach (var (key, value) in JsonSerializer.SerializeToElement(options, WireJson).Deserialize<Dictionary<string, object>>(WireJson)!)
                    merged[key] = value;
                var r = Fmt(sql, merged, classes);
                check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0,
                    $"A dropped blank line or a comma's comment lays a list out the same on both passes under '{name}': {sql} {JsonSerializer.Serialize(options)} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
            }
        }
        {
            var r = Fmt("SELECT a -- c1\n  , b -- c2\n  , c -- c3\nFROM ds.t;", new { colLayout = "inlineIfFits", alignTrailComments = true, trailCommentGap = 5 });
            check(r.FormattedSql.Contains("    a,     -- c1\n    b,     -- c2\n    c      -- c3\n", StringComparison.Ordinal),
                $"Trailing comments that move onto the commas stay aligned (got:\n{r.FormattedSql})");
        }

        // Several comments sharing the line after a comma (`/* a */ -- b`), with a blank line below or above them: the first
        // pass prints them beside a leading comma, the blank line below; the next pass reads them as the comma's and moved
        // the blank line above the comma (a River comma join also pulled the next table onto a block comment's line), so
        // a valid statement fell back under every leading-comma layout.
        {
            string[] lists =
            [
                "SELECT\n  x,\n  a{S}c\nFROM t;", "SELECT a, c FROM t GROUP BY a{S}c;", "SELECT f(a{S}c) FROM t;",
                "INSERT INTO t (a{S}c) VALUES (1, 2);", "UPDATE t SET a = 1{S}c = 2 WHERE TRUE;", "CREATE TABLE t (\n  a INT64{S}c STRING\n);",
                "SELECT * FROM a{S}c;", "SELECT ROW_NUMBER() OVER (PARTITION BY a{S}c ORDER BY d) AS rn FROM t;",
                "WITH q AS (SELECT 1 AS a){S}r AS (SELECT 2 AS c)\nSELECT * FROM q, r;"
            ];
            var commaProfiles = TrailingCommentProfiles
                .Append(("leading commas, gap 4", new { commaPos = "leading", trailCommentGap = 4 }, null))
                .Append(("commaPos preserve", new { commaPos = "preserve" }, null))
                .ToList();
            var take = Sample(23);
            var failures = new List<string>();
            var runs = 0;
            foreach (var list in lists)
            foreach (var comments in new[] { "/* a */ -- b", "/* a */ /* b */", "/* a */ /* b */ -- c" })
            foreach (var blankAbove in new[] { "", "\n" })
            foreach (var blankBelow in new[] { "", "\n" })
            foreach (var comma in new[] { ",\n", "\n  ,\n" })
            {
                var script = "SELECT 1;\n" + list.Replace("{S}", comma + blankAbove + "  " + comments + "\n" + blankBelow + "  ", StringComparison.Ordinal) + "\nSELECT 2;\n";
                foreach (var (name, options, classes) in commaProfiles)
                {
                    if (!take()) continue;
                    runs++;
                    var r = Fmt(script, options, classes);
                    if (r.Aborted || !r.Report.Verified || !r.Report.Idempotent || Fallbacks(r).Length > 0)
                        failures.Add($"[{name}] {script} (abort={r.AbortReason}, spans={Fallbacks(r)})");
                }
            }
            check(runs > 0 && failures.Count == 0,
                $"Several comments on the line after a comma, beside blank lines, format under every comma layout without a skipped span ({failures.Count} of {runs} failed, first: {failures.FirstOrDefault()})");
            foreach (var (sql, options, expected) in new (string, object, string)[]
            {
                ("SELECT 1;\nSELECT\n  x,\n  b,\n  /* a */ -- b\n\n  c\nFROM t;\nSELECT 2;\n", new { commaPos = "leading" }, "    , b\n    , /* a */  -- b\n\n    c\nFROM t;"),
                ("SELECT * FROM a,\n  /* a */ /* b */\n  c;", new { clauseAlign = "river" }, "       , /* a */ /* b */\n       c;")
            })
            {
                var r = Fmt(sql, options);
                check(!r.Aborted && r.Report.Verified && Fallbacks(r).Length == 0 && r.FormattedSql.Contains(expected, StringComparison.Ordinal),
                    $"Comments sharing a comma's line keep the blank line and the next item below them: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
            }
        }

        // A comment beside a SELECT list's final trailing comma. The printer puts a line comment at the end of its line, so the
        // last item's prints after the comma (`a, b,  -- c`), or after the `;` when that follows the comma (`b,;  -- c`), and
        // the next pass reads it there. Under colLayout 'inlineIfFits' that broke the list on one pass only; with a comment on
        // the comma too (`b -- c` then `, /* d */`), the comma's went to the next line, where the next pass read it as the next
        // clause's, the `;`'s or, before a `;`, the next statement's (aborting the whole script); aligned columns and
        // respectFirstBreak (which read the line break after SELECT that nlAfterSelect prints) laid out differently too.
        {
            var finalProfiles = TrailingCommentProfiles
                .Append(("inlineIfFits", new { colLayout = "inlineIfFits" }, null))
                .Append(("inlineIfFits, leading commas, gap 4", new { colLayout = "inlineIfFits", commaPos = "leading", trailCommentGap = 4 }, null))
                .Append(("respectFirstBreak", new { colLayout = "respectFirstBreak" }, null))
                .Append(("commaPos preserve", new { commaPos = "preserve" }, null))
                .Append(("aligned, finalOptional", new { commaPos = "leading", alignAs = true, semicolons = "finalOptional" }, null))
                .ToList();
            // 71 is the widest stride whose sample still pairs every value of each loop below with every value of each other.
            var take = Sample(71);
            var failures = new List<string>();
            var runs = 0;
            List<string[]> every = [], taken = [];
            foreach (var items in new[] { "SELECT\n  a,\n  b", "SELECT a, b", "SELECT a AS x, b AS y" })
            foreach (var beforeComma in new[] { "", " -- c\n  ", " /* c */", "\n  -- c\n  ", " /* c */ -- d\n  ", " # c\n  " })
            foreach (var afterComma in new[] { "\n", " -- d\n", " /* d */\n", " /* d */ -- e\n", "\n\n", " ", " /* d */ ", "\n  -- d\n" })
            foreach (var (head, tail) in new[] { ("SELECT 1;\n", "FROM t;\nSELECT 2;\n"), ("SELECT 1;\n", "FROM t WHERE a = 1;\nSELECT 2;\n"), ("SELECT 1;\n", ";\nSELECT 2;\n"), ("SELECT 1;\n", ""), ("BEGIN\n", ";\nEND;\n") })
            {
                var script = head + items + beforeComma + "," + afterComma + tail;
                foreach (var (name, options, classes) in finalProfiles)
                {
                    string[] values = [items, beforeComma, afterComma, head + tail, name];
                    every.Add(values);
                    if (!take()) continue;
                    taken.Add(values);
                    runs++;
                    var r = Fmt(script, options, classes);
                    if (r.Aborted || !r.Report.Verified || !r.Report.Idempotent || Fallbacks(r).Length > 0)
                        failures.Add($"[{name}] {script} (abort={r.AbortReason}, spans={Fallbacks(r)})");
                }
            }
            check(runs > 0 && failures.Count == 0,
                $"Comments beside a final trailing comma format under every layout without a skipped span ({failures.Count} of {runs} failed, first: {failures.FirstOrDefault()})");
            var missed = MissedPairs(every, taken);
            check(missed.Count == 0, $"The final trailing comma sweep's sample pairs every value of each loop with every other ({missed.Count} missed, first: {JsonSerializer.Serialize(missed.FirstOrDefault())})");
            foreach (var (sql, options, expected) in new (string, object?, string)[]
            {
                ("SELECT\n  a,\n  b -- c\n  ,\nFROM t;", new { colLayout = "inlineIfFits" }, "SELECT\n    a,\n    b,  -- c\nFROM t;"),
                ("SELECT a, b -- c\n, FROM t;", new { colLayout = "inlineIfFits" }, "SELECT\n    a,\n    b,  -- c\nFROM t;"),
                ("SELECT a, b -- c\n,\n;", new { colLayout = "inlineIfFits" }, "SELECT\n    a, b,;  -- c"),
                ("SELECT\n  a,\n  b -- c\n  , /* d */\nFROM t;", null, "    b  -- c\n    , /* d */\nFROM t;"),
                ("SELECT 1;\nSELECT a, b -- c\n , -- d\n;\nSELECT 2;", null, "    b  -- c\n    ,  -- d\n;\n\nSELECT 2;"),
                ("SELECT a, b, -- d\nFROM t;", new { colLayout = "respectFirstBreak" }, "SELECT\n    a,\n    b,  -- d\nFROM t;"),
                ("SELECT a, b -- d\nFROM t;", new { colLayout = "respectFirstBreak" }, "SELECT\n    a, b  -- d\nFROM t;")
            })
            {
                var r = Fmt(sql, options);
                check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0 && r.FormattedSql.Contains(expected, StringComparison.Ordinal),
                    $"A comment beside a final trailing comma keeps its place: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
            }
        }

        // BigQuery ML's CREATE MODEL clauses are valid GoogleSQL: they used to raise a parse-error span.
        foreach (var (sql, expected) in new[]
        {
            ("CREATE OR REPLACE MODEL ds.m2 TRANSFORM (ML.STANDARD_SCALER(x) OVER () AS x, y) OPTIONS (model_type = 'linear_reg') AS SELECT x, y FROM ds.t;", "TRANSFORM (ML.STANDARD_SCALER(x) OVER () AS x, y)"),
            ("create model `p.ds.m`\ntransform (\n  * except (ts),\n  ml.quantile_bucketize(age, 4) over () as age_bucket, -- bucket\n  label\n)\noptions (model_type = 'logistic_reg')\nas select * from ds.training;", "TRANSFORM ("),
            ("CREATE OR REPLACE MODEL ds.gen INPUT (prompt STRING) OUTPUT (content STRING) REMOTE WITH CONNECTION `us.conn` OPTIONS (endpoint = 'gemini-pro');", "INPUT (prompt STRING)\nOUTPUT (content STRING)"),
            ("CREATE OR REPLACE MODEL ds.arima OPTIONS (model_type = 'ARIMA_PLUS') AS (training_data AS (SELECT d, v FROM ds.t), custom_holiday AS (SELECT 'US' AS region FROM ds.h));", "AS (training_data AS (SELECT d, v FROM ds.t), custom_holiday AS (")
        })
        {
            foreach (var (name, options, classes) in Profiles)
            {
                var r = Fmt(sql, options, classes);
                check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0
                    && (name == "casing-only" || r.FormattedSql.Contains(expected, StringComparison.Ordinal)),
                    $"A CREATE MODEL clause formats under '{name}' with no skipped span: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
            }
        }

        // PIVOT and MATCH_RECOGNIZE break and indent their parentheses when they do not fit or hold a line comment.
        {
            var r = Fmt("SELECT * FROM t\nPIVOT (\n  SUM(x) -- total\n  FOR q IN ('a', -- first\n  'b')\n);");
            check(!r.Aborted && r.Report.Verified && Fallbacks(r).Length == 0
                && r.FormattedSql.Contains("FROM t PIVOT (\n    SUM(x)  -- total\n    FOR q IN (\n        'a',  -- first\n        'b'\n    )\n);", StringComparison.Ordinal),
                $"A PIVOT with line comments indents its continuation lines (got:\n{r.FormattedSql})");
            var quarters = string.Join(", ", Enumerable.Range(1, 7).Select(q => $"'Q{q}' AS q{q}"));
            var wide = Fmt($"SELECT * FROM sales PIVOT (SUM(amount) AS total_amount, COUNT(*) AS n FOR quarter IN ({quarters})) AS p;");
            check(!wide.Aborted && wide.Report.Verified && Fallbacks(wide).Length == 0
                && wide.FormattedSql.Split('\n').All(line => line.Length <= 100)
                && wide.FormattedSql.Contains("FROM sales PIVOT (\n    SUM(amount) AS total_amount,\n    COUNT(*) AS n\n    FOR quarter IN (", StringComparison.Ordinal),
                $"A PIVOT wider than maxLineWidth breaks inside its parentheses (got:\n{wide.FormattedSql})");
            var match = Fmt("SELECT * FROM ds.t MATCH_RECOGNIZE (PARTITION BY a ORDER BY ts MEASURES COUNT(*) AS n, LAST(y.v) AS lv PATTERN (x y+ z{1,3}) DEFINE y AS y.v > x.v, z AS z.v < 0) AS mr;");
            check(!match.Aborted && match.Report.Verified && Fallbacks(match).Length == 0
                && match.FormattedSql.Contains("MATCH_RECOGNIZE (\n    PARTITION BY a\n    ORDER BY ts\n    MEASURES COUNT(*) AS n, LAST(y.v) AS lv\n    PATTERN (x y+ z{1,3})\n    DEFINE y AS y.v > x.v, z AS z.v < 0\n) AS mr;", StringComparison.Ordinal),
                $"A long MATCH_RECOGNIZE puts each clause on its own line and keeps its pattern as written (got:\n{match.FormattedSql})");
        }

        // A line comment after an operator's `)` broke its parentheses on the first pass only (the next pass reads it after
        // the `;`), and so did an own-line comment above a final `;` that `finalOptional` drops (the next pass reads it as
        // end-of-script trivia), so a valid statement fell back with a warning; so did one with a blank line before that `;`.
        foreach (var (sql, calm) in new[]
        {
            ("SELECT a FROM t\n-- h\n\n;", "FROM t\n-- h\n\n;"),
            ("SELECT a FROM t\n/* h */\n\n\n;", "FROM t\n/* h */\n\n;"),
            ("SELECT * FROM t PIVOT (SUM(v) FOR k IN (1)) -- h\n;", "FROM t PIVOT (SUM(v) FOR k IN (1));  -- h"),
            ("SELECT * FROM t UNPIVOT (v FOR k IN (a, b)) -- h\n;", "FROM t UNPIVOT (v FOR k IN (a, b));  -- h"),
            ("SELECT * FROM t MATCH_RECOGNIZE (ORDER BY ts PATTERN (a) DEFINE a AS TRUE) -- h\n;", "MATCH_RECOGNIZE (ORDER BY ts PATTERN (a) DEFINE a AS TRUE);  -- h"),
            ("SELECT *\nFROM t PIVOT (SUM(v) FOR k IN ('a', 'b')) -- pivoted", "FROM t PIVOT (SUM(v) FOR k IN ('a', 'b'));  -- pivoted"),
            ("SELECT * FROM t PIVOT (SUM(v) FOR k IN (1) -- in\n) -- h\n;", "    FOR k IN (1)  -- in\n);  -- h"),
            ("SELECT * FROM t PIVOT (SUM(v) FOR k IN (1)) /* h */;", "FROM t PIVOT (SUM(v) FOR k IN (1)) /* h */;"),
            ("SELECT * FROM t PIVOT (SUM(v) FOR k IN (1))\n-- h\n;", "FROM t PIVOT (SUM(v) FOR k IN (1))\n-- h\n;"),
            ("SELECT * FROM t UNPIVOT (v FOR k IN (a, b))\n-- h\n;", "FROM t UNPIVOT (v FOR k IN (a, b))\n-- h\n;"),
            ("SELECT * FROM t MATCH_RECOGNIZE (ORDER BY ts PATTERN (a) DEFINE a AS TRUE)\n-- h\n;", "MATCH_RECOGNIZE (ORDER BY ts PATTERN (a) DEFINE a AS TRUE)\n-- h\n;"),
            ("SELECT * FROM t PIVOT (SUM(v) FOR k IN (1)) AS p\n-- h\n;", "PIVOT (SUM(v) FOR k IN (1)) AS p\n-- h\n;")
        })
        {
            foreach (var (name, options, classes) in Profiles.Append(("final-optional", new { semicolons = "finalOptional" }, null)))
            {
                foreach (var script in new[] { sql, "SELECT 1;\n" + sql + (sql.EndsWith(';') ? "\nSELECT 2;" : "") })
                {
                    var r = Fmt(script, options, classes);
                    check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0
                        && (name != "varia-calm" || r.FormattedSql.Contains(calm, StringComparison.Ordinal)),
                        $"A comment after a PIVOT, UNPIVOT or MATCH_RECOGNIZE, or above a final `;`, formats under '{name}' with no skipped span: {script} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
                }
            }
        }

        // A line comment after a window's `)` (`OVER (...)`, `WINDOW w AS (...)`) broke its parentheses on the first pass
        // only: the next pass reads it after the `,` or `;` printed before it. So did one above CASE that a leading-comma
        // source kept before the `,` (the next pass reads it as CASE's), and the last aligned comment of a list that ends
        // the statement lined the others up with it on the first pass only (river printed it before the `;`: `-- d;`).
        foreach (var (sql, calm) in new[]
        {
            ("SELECT a\nFROM t\nWINDOW w AS (ORDER BY a) -- c", "WINDOW w AS (ORDER BY a);  -- c"),
            ("SELECT a FROM t\nWINDOW\n  w AS (PARTITION BY a), -- c\n  w2 AS (w ORDER BY b) -- d\n;", "w2 AS (w ORDER BY b);  -- d"),
            ("SELECT ROW_NUMBER() OVER (ORDER BY a) -- c\n  , b\nFROM t;", "ROW_NUMBER() OVER (ORDER BY a),  -- c"),
            ("SELECT SUM(x) OVER (PARTITION BY a ORDER BY b ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) -- c\n, c FROM t;", "CURRENT ROW),  -- c"),
            ("SELECT IF(a, b, c)\n-- c\n, CASE WHEN a THEN (b) ELSE (c) END, 1 FROM t;", "    -- c\n    CASE WHEN a THEN (b) ELSE (c) END,"),
            ("SELECT IF(a, b, c) -- c\n, -- d\nCASE WHEN a THEN (b) ELSE (c) END, 1 FROM t;", "    -- d\n    CASE WHEN a THEN (b) ELSE (c) END,"),
            ("SELECT CURRENT_DATE AS d -- c\n, CURRENT_TIMESTAMP -- d\n;", "CURRENT_TIMESTAMP;  -- d"),
            ("SELECT DATE '2024-01-01', BIGNUMERIC '1' -- c\n, JSON '{}' -- d\n;", "JSON '{}';  -- d")
        })
        {
            foreach (var (name, options, classes) in TrailingCommentProfiles)
            {
                foreach (var script in new[] { sql, "SELECT 1;\n" + sql + (sql.EndsWith(';') ? "\nSELECT 2;" : "") })
                {
                    var r = Fmt(script, options, classes);
                    check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0
                        && (name != "varia-calm" || r.FormattedSql.Contains(calm, StringComparison.Ordinal))
                        && !r.FormattedSql.Contains("-- d;", StringComparison.Ordinal),
                        $"A comment beside a window, CASE or aligned list formats under '{name}' with no skipped span: {script} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
                }
            }
        }

        // A `;` (or a CTE's `,`) with its own comment, after code ending in a line comment, printed beside that code, and
        // its comment on the next line: the next pass read that comment as the next statement's and put the blank line
        // between statements above it, so Format Document aborted on the idempotence check. The separator now keeps its
        // own line.
        foreach (var (sql, calm) in new[]
        {
            ("SELECT 1 -- c\n; -- d\nSELECT 2;", "SELECT 1  -- c\n;  -- d\n\nSELECT 2;"),
            ("SELECT a\nFROM t\nJOIN u\n  -- why\n  ON u.id = t.id -- c\n; -- d\nSELECT 2;", "ON u.id = t.id  -- c\n;  -- d\n\nSELECT 2;"),
            ("SELECT\n  a,\n  -- note\n  b\nFROM t -- c\n; -- d\nSELECT 2;", "FROM t  -- c\n;  -- d\n\nSELECT 2;"),
            ("SET x = 1 -- c\n; -- d\nSELECT 2;", "SET x = 1  -- c\n;  -- d\n\nSELECT 2;"),
            ("BEGIN\n  SELECT 1 -- c\n  ; -- d\n  SELECT 2;\nEND;", "    SELECT 1  -- c\n    ;  -- d\n    SELECT 2;"),
            ("WITH x AS (SELECT 1 AS a) -- c\n, -- d\ny AS (SELECT * FROM x) SELECT * FROM y;", ")  -- c\n,  -- d\n\ny AS ("),
            ("SELECT 1 -- c\n; /* d */\nSELECT 2;", "SELECT 1  -- c\n; /* d */\n\nSELECT 2;")
        })
        {
            foreach (var (name, options, classes) in TrailingCommentProfiles)
            {
                foreach (var script in new[] { sql, sql.Replace("\n", "\r\n", StringComparison.Ordinal) })
                {
                    var r = Fmt(script, options, classes);
                    check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0
                        && (name != "varia-calm" || r.FormattedSql.Replace("\r\n", "\n", StringComparison.Ordinal).Contains(calm, StringComparison.Ordinal)),
                        $"A separator with its own comment after a line comment formats under '{name}': {script} (abort={r.AbortReason}, spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
                }
            }
        }

        // A multi-line block comment keeps the line it began, as a single-line one does. One that began its own line printed
        // beside the code before it with no space (`x = 1/* a`), and one that shared a line moved to the next; above a final
        // `;` that `finalOptional` drops, the next pass read it as end-of-script trivia and laid it out the other way, so a
        // valid statement fell back with a warning. The comment's interior lines stay as written. Comments that share a line
        // before a `;` keep one space apart (they printed `/* a *//* b */`), and at the end of the script they keep sharing it
        // (they were split, so the same comments above a dropped final `;` read differently on the next pass).
        var takeBlock = Sample(3);
        foreach (var (sql, calm) in new[]
        {
            ("SELECT a FROM t\n/* x */ /* y */\n;", "FROM t\n/* x */ /* y */\n;"),
            ("SELECT a FROM t\n/* x */ /* y */ -- z\n;", "FROM t\n/* x */ /* y */ -- z\n;"),
            ("SELECT a FROM t\n/* x */ /* y\n z */ /* w */\n;", "FROM t\n/* x */ /* y\n z */\n/* w */\n;"),
            ("SELECT f(a\n/* x */ /* y */\n) FROM t;", "    f(a\n    /* x */ /* y */\n    )"),
            ("SELECT 1;\n/* x */ /* y */", "SELECT 1;\n/* x */ /* y */"),
            ("SELECT a FROM t\nWHERE x = 1\n/* AND y = 2\n   AND z = 3 */;", "WHERE x = 1\n/* AND y = 2\n   AND z = 3 */\n;"),
            ("SELECT a FROM t\nWHERE x = 1\n/* AND y = 2\n   AND z = 3 */\n;", "WHERE x = 1\n/* AND y = 2\n   AND z = 3 */\n;"),
            ("SELECT a FROM t\nWHERE x = 1 /* AND y = 2\n AND z = 3 */;", "WHERE x = 1 /* AND y = 2\n AND z = 3 */\n;"),
            ("SELECT k FROM t\nGROUP BY k\nHAVING SUM(amount\n/* a\n   b */) > 0;", "HAVING SUM(amount\n/* a\n   b */\n) > 0;"),
            ("SELECT f(a /* a\n b */) AS c FROM t;", "    f(a /* a\n b */\n    ) AS c"),
            ("SELECT [1, 2\n/* a\n b */] AS arr FROM t;", "    [1, 2\n    /* a\n b */\n    ] AS arr"),
            ("SELECT a FROM t /* a */ /* b\n c */;", "FROM t /* a */ /* b\n c */\n;"),
            ("SELECT a FROM t\n/* a */ /* b\n c */\n;", "FROM t\n/* a */ /* b\n c */\n;"),
            ("SELECT a FROM t WHERE x = 1 /* a\n b */ -- c\n;", "WHERE x = 1 /* a\n b */\n-- c\n;"),
            ("DECLARE x INT64 DEFAULT 1 /* a\n b */;", "DECLARE x INT64 DEFAULT 1 /* a\n b */\n;"),
            ("SELECT 1; /* a\n b */", "SELECT 1; /* a\n b */"),
            ("SELECT 1 /* a */ /* b\n c */", "SELECT 1 /* a */; /* b\n c */")
        })
        {
            foreach (var (name, options, classes) in TrailingCommentProfiles.Append(("line-comments", new { commentStyle = "line", semicolons = "finalOptional" }, null)))
            {
                foreach (var script in new[] { sql, "SELECT 1;\n" + sql + (sql.EndsWith(';') ? "\nSELECT 2;" : "") })
                {
                    foreach (var eol in new[] { "\n", "\r\n" })
                    {
                        // Every script and line ending under the default; one in three, rotating, under the other profiles.
                        if (name != "varia-calm" && !takeBlock()) continue;
                        var r = Fmt(script.Replace("\n", eol, StringComparison.Ordinal), options, classes);
                        var lf = r.FormattedSql.Replace("\r\n", "\n", StringComparison.Ordinal);
                        check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0
                            && !System.Text.RegularExpressions.Regex.IsMatch(lf, @"\S/\*")
                            && (name != "varia-calm" || lf.Contains(calm, StringComparison.Ordinal)),
                            $"A multi-line block comment keeps its line under '{name}' ({JsonSerializer.Serialize(eol)}): {script} (abort={r.AbortReason}, spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
                    }
                }
            }
        }

        // The bug class behind both: a comment that the next pass reads somewhere else (after a `,` or `;` printed before
        // it, or as the next item's or statement's) must not change the layout. A line comment goes after every token of
        // statements made of grouped constructs, also with a leading-comma source, a second comment on the separator, or
        // one at the end, before a `;` that ends another statement, on its own line before the next statement, or in a block.
        // The comments are ones the formatter rewrites (`#c` and `--d` to `-- c`/`-- d`, `/*c*/` to `/* c */`): a rewrite
        // declares an edit each time its comment is emitted, so a layout that emits a token's comments twice (a window's
        // `)` once for its group and once for the other layouts) failed verification, which a comment left as written
        // cannot show.
        {
            string[] statements =
            [
                "SELECT ROW_NUMBER() OVER (ORDER BY a), SUM(x) OVER (PARTITION BY a ORDER BY b ROWS BETWEEN 1 PRECEDING AND CURRENT ROW), b FROM t WINDOW w AS (PARTITION BY a), w2 AS (w ORDER BY b)",
                "CREATE TABLE d AS SELECT SUM(x) OVER (PARTITION BY a) AS s, rn FROM t WINDOW w AS (PARTITION BY a ORDER BY b) ORDER BY rn",
                "SELECT (SELECT AS STRUCT 1 AS a) AS s, ARRAY(SELECT x FROM UNNEST(arr) AS x) AS xs FROM t",
                "SELECT IF(a, b, c), CASE WHEN a THEN (b) ELSE (c) END, CAST(a AS INT64), [1, 2], STRUCT(1 AS x), (SELECT 1) FROM t WHERE a IN (1, 2) AND EXISTS (SELECT 1)",
                "WITH x AS (SELECT 1 AS a), y AS (SELECT * FROM x) SELECT * FROM y",
                "SELECT * FROM t PIVOT (SUM(v) FOR k IN (1, 2)) JOIN u USING (id) GROUP BY ROLLUP (a, b) QUALIFY RANK() OVER (ORDER BY a) < 3",
                "INSERT INTO t (a, b) VALUES (1, f(2)), (3, 4)",
                "CREATE TABLE t (a INT64, b STRUCT<x INT64>) PARTITION BY DATE(ts) OPTIONS (description = 'x')",
                "SELECT CURRENT_DATE AS d, CURRENT_TIMESTAMP, a"
            ];
            var take = Sample(157);
            foreach (var stmt in statements)
            {
                var code = SqlFormatLexer.Tokenize(stmt, SqlFormatDialect.BigQuery).Where(t => !t.IsTrivia && !t.IsComment).ToList();
                var mutated = new List<string>();
                foreach (var (c, d) in new[] { (" #c\n", " --d\n"), (" /*c*/ ", " /*d*/ ") })
                {
                    for (var k = 0; k < code.Count; k++)
                    {
                        var at = code[k].Start + code[k].Length;
                        var rest = stmt[at..].TrimStart(' ');
                        mutated.Add(stmt[..at] + c + rest);
                        if (k + 1 < code.Count - 1)
                            mutated.Add(stmt[..at] + c + rest + d);
                        if (k + 1 < code.Count && rest.StartsWith(','))
                        {
                            mutated.Add(stmt[..at] + c + "  , " + rest[1..].TrimStart(' '));
                            mutated.Add(stmt[..at] + c + "," + d + rest[1..].TrimStart(' '));
                        }
                    }
                }
                var failures = new List<string>();
                foreach (var m in mutated)
                {
                    foreach (var script in new[] { "SELECT 1;\n" + m + ";\nSELECT 2;", "SELECT 1;\n" + m + "\n; -- d\nSELECT 2;", "BEGIN\n" + m + "\n; -- d\nSELECT 2;\nEND;" })
                    {
                        foreach (var (name, options, classes) in TrailingCommentProfiles)
                        {
                            if (!take()) continue;
                            var r = Fmt(script, options, classes);
                            if (r.Aborted || !r.Report.Verified || !r.Report.Idempotent || Fallbacks(r).Length > 0)
                                failures.Add($"[{name}] {script} (abort={r.AbortReason}, spans={Fallbacks(r)})");
                        }
                    }
                }
                check(failures.Count == 0,
                    $"A comment the formatter rewrites after any token formats under every profile, without a skipped span or abort: {stmt} ({failures.Count} failed, first: {failures.FirstOrDefault()})");
            }
            // River re-emits SELECT AS STRUCT's comments, which declared the rewrite twice.
            var structRiver = Fmt("SELECT 1;\nSELECT (SELECT AS STRUCT #c\n1 AS a) AS s, ARRAY(SELECT x FROM UNNEST(arr) AS x) AS xs FROM t;\nSELECT 2;",
                Profiles.Single(p => p.Name == "river").Options);
            check(!structRiver.Aborted && structRiver.Report.Verified && structRiver.Report.Idempotent && Fallbacks(structRiver).Length == 0,
                $"A rewritten comment after SELECT AS STRUCT formats under River without a skipped span (spans={Fallbacks(structRiver)}, got:\n{structRiver.FormattedSql})");
        }

        // However often a layout emits a source comment, its rewrite is declared once, and a rolled-back attempt forgets it.
        {
            var script = GoogleSqlParser.Parse("SELECT --h\n  a /*b*/ FROM t;");
            var ctx = new BqFormatContext(script, "", SqlFormatResolvedOptions.Defaults(SqlFormatDialect.BigQuery), new FormatEnabledClasses(),
                new FormatBehaviorOptions(), new HashSet<string>(), new DocPrintConfig(), CancellationToken.None);
            var select = BqLayoutHelpers.FirstToken(script.Statements[0])!;
            var cp = ctx.Checkpoint();
            BqLayoutHelpers.EmitTrailingComments(ctx, select);
            BqLayoutHelpers.EmitToken(ctx, select, "SELECT");
            var once = ctx.DeclaredEdits.Count;
            ctx.Rollback(cp);
            var rolledBack = ctx.DeclaredEdits.Count;
            BqLayoutHelpers.EmitTrailingComments(ctx, select);
            check(once == 1 && rolledBack == 0 && ctx.DeclaredEdits is [{ OriginalText: "--h", NewText: "-- h" }],
                $"A comment emitted twice declares its rewrite once, and again after a rollback (once={once}, rolledBack={rolledBack}, now={ctx.DeclaredEdits.Count})");
        }

        // A block comment that starts its own line with code after it (`/* label */ expr`) printed after the text before it
        // (`COALESCE(/* prefer new */ new_val, ...`), which the next pass read as that text's trailing comment, so a valid
        // statement fell back with a warning; so did one alone on the line of the final `;` (`FROM t/* c */ ;`).
        foreach (var (sql, comment, calm) in new[]
        {
            ("SELECT\n  COALESCE(\n    /* prefer new */ new_val,\n    old_val\n  ) AS v\nFROM t;", "/* prefer new */", "COALESCE(\n        /* prefer new */ new_val,\n        old_val\n    ) AS v\n"),
            ("SELECT f(\n/* c */ a, b) FROM t;", "/* c */", "f(\n        /* c */ a,\n        b\n    )\n"),
            ("SELECT\n  c.id,\n  /* name */ c.name\nFROM c;", "/* name */", "SELECT\n    c.id,\n    /* name */ c.name\nFROM c;"),
            ("SELECT\n  /* id */ c.id,\n  /* name */ c.name\nFROM c;", "/* name */", "SELECT\n    /* id */ c.id,\n    /* name */ c.name\nFROM c;"),
            ("SELECT a FROM t WHERE\n/* c */ a = 1;", "/* c */", "WHERE\n    /* c */ a = 1;"),
            ("SELECT a FROM t ORDER BY\n/* c */ a;", "/* c */", "ORDER BY\n    /* c */ a;"),
            ("SELECT a FROM t\n/* c */ WHERE a = 1;", "/* c */", "FROM t\n/* c */ WHERE a = 1;"),
            ("SELECT a FROM t\n/* c */;", "/* c */", "FROM t\n/* c */;"),
            ("SELECT a FROM t\n/* c */ ;", "/* c */", "FROM t\n/* c */;"),
            ("INSERT INTO t (\n  a,\n  /* second */ b\n) VALUES (1, 2);", "/* second */", "(\n    a,\n    /* second */ b\n)")
        })
        {
            foreach (var (name, options, classes) in Profiles)
            {
                var r = Fmt(sql, options, classes);
                // Under leading commas the comment prints beside the comma, like an own-line line comment does.
                check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0
                    && (name == "casing-only" || r.FormattedSql.Split('\n').Any(l => l.TrimStart().TrimStart(',').TrimStart().StartsWith(comment, StringComparison.Ordinal)))
                    && (name != "varia-calm" || r.FormattedSql.Contains(calm, StringComparison.Ordinal)),
                    $"A block comment that starts its own line before code keeps its line under '{name}' with no skipped span: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
            }
        }
        // The same comment flattened into an aligned list lost its line: before the first SELECT item under river with alignAs
        // (or without nlAfterSelect), row 0 printed beside the header, which the next pass read as the header's trailing
        // comment; and before a CREATE TABLE constraint under leading commas, the columns aligned around it while the next
        // pass read it as the comma's comment and did not align. Either way the valid statement fell back with a warning.
        foreach (var (sql, options, expected) in new (string, object, string)[]
        {
            ("SELECT\n  /* b */ a,\n  b AS c\nFROM t;", new { clauseAlign = "river", alignAs = true }, "SELECT\n       /* b */ a,\n"),
            ("SELECT\n  /* b */ a,\n  b AS c\nFROM t;", new { nlAfterSelect = false, alignAs = true }, "SELECT\n    /* b */ a,\n"),
            ("SELECT\n  /* b */ a,\n  b AS c\nFROM t;", new { clauseAlign = "river", alignTrailComments = true }, "SELECT\n       /* b */ a,\n"),
            ("CREATE TABLE t (\n  a INT64,\n  b INT64 DEFAULT 0,\n  /* b */ PRIMARY KEY (a) NOT ENFORCED\n);", new { commaPos = "leading" }, "    , /* b */ PRIMARY KEY(a) NOT ENFORCED\n")
        })
        {
            var r = Fmt(sql, options);
            check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0 && r.FormattedSql.Contains(expected, StringComparison.Ordinal),
                $"A block comment that starts the line of an aligned list's item keeps its line: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
        }
        var commentedScripts = new[]
        {
            ("rollup", RollupScript.Replace("SELECT\n  o.order_id,", "SELECT\n  /* b */ o.order_id,", StringComparison.Ordinal)),
            ("warehouse", WarehouseScript.Replace("  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP()\n)", "  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),\n  /* b */ PRIMARY KEY (event_id) NOT ENFORCED\n)", StringComparison.Ordinal))
        };
        check(commentedScripts.All(p => p.Item2.Contains("/* b */", StringComparison.Ordinal)), "The large scripts take the inserted block comments");
        foreach (var (label, script) in commentedScripts)
        {
            // The default, and the River and leading-comma layouts the two comments fell back under (every profile under the
            // exhaustive sweeps).
            foreach (var (name, options, classes) in Profiles.Where(p => exhaustive || p.Name is "varia-calm" or "river").Append(("leading", new { commaPos = "leading" }, null)))
            {
                var r = Fmt(script, options, classes);
                check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0,
                    $"Large {label} script with a block comment starting a list item's line formats under '{name}' with no skipped span (abort={r.AbortReason}, spans={Fallbacks(r)})");
            }
        }
        // Every item line of aligned lists, prefixed with a block comment, under the profiles and each alignment option.
        var alignOptions = Profiles.Select(p => (p.Name, p.Options, p.Classes)).Concat(new (string, object?, object?)[]
        {
            ("river+alignAs", new { clauseAlign = "river", alignAs = true }, null),
            ("nlAfterSelect off+alignAs", new { nlAfterSelect = false, alignAs = true }, null),
            ("river+alignTrailComments", new { clauseAlign = "river", alignTrailComments = true }, null),
            ("leading+alignDdl", new { commaPos = "leading", alignDdl = true }, null),
            ("leading+alignEquals", new { commaPos = "leading", alignEquals = true, alignOnEquals = true }, null)
        }).ToArray();
        foreach (var list in new[]
        {
            "SELECT\n  a,\n  b AS c,\n  d AS ee\nFROM t;",
            "CREATE TABLE t (\n  a INT64,\n  bb INT64 DEFAULT 0,\n  PRIMARY KEY (a) NOT ENFORCED,\n  c STRING\n);",
            "UPDATE t\nSET\n  a = 1,\n  bb = 2\nWHERE x = 1;"
        })
        {
            var lines = list.Split('\n');
            for (var li = 1; li < lines.Length; li++)
            {
                if (!lines[li].StartsWith("  ", StringComparison.Ordinal)) continue;
                var sql = string.Join('\n', lines.Select((l, k) => k == li ? "  /* b */ " + l[2..] : l));
                foreach (var (name, options, classes) in alignOptions)
                {
                    var r = Fmt(sql, options, classes);
                    check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0,
                        $"A block comment starting line {li + 1} of an aligned list formats under '{name}' with no skipped span: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
                }
            }
        }
        // The same comment anywhere in an aligned row: flattened into a cell after other text (an alias, `x AS\n/* c */ y`; a
        // right-hand side, `b =\n/* c */ 2`; a column type; an ON equality) or into a later SELECT item after its leading
        // comma (`, /* bc */ b` under River), it aligned the rows on the first pass while the next pass read it as that
        // text's comment and did not. A multi-line comment beside AND or OR inside a condition counted the break printed
        // after it as the source's on the next pass. A dropped word (`OUTER`, `INNER`, `ASC`, `AS`) left its comment two
        // spaces from the next word or at the end of its item, an implicit `INNER` printed ` JOIN`, a keyword's trailing
        // `/* a */ -- t` split onto two lines under River, and the next item's `/* c */ -- t` beside a leading comma was
        // spaced unlike the comma's own comments. Each fell back with a warning in a valid statement.
        {
            var river = Profiles.Single(p => p.Name == "river").Options!;
            foreach (var (sql, options, expected) in new (string, object, string)[]
            {
                ("SELECT\n  a,\n  /* b, */ c,\n  d AS dd,\n  eeee AS e\nFROM t;", river, ", /* b, */ c\n"),
                ("SELECT\n  a,\n  /* bc */ b,\n  ccc AS c1,\n  d AS dddd\nFROM t;", new { commaPos = "leading", alignAs = true }, "    , /* bc */ b\n"),
                ("SELECT\n  a,\n  ccc AS\n/* own */ c1,\n  d AS dddd\nFROM t;", river, ", ccc AS\n       /* own */ c1\n"),
                ("UPDATE t SET\n  a =\n/* c */ 1,\n  bbb = 2\nWHERE id = 1;", new { alignEquals = true }, "    a =\n    /* c */ 1,\n    bbb = 2\n"),
                ("CREATE TABLE t (\n  a\n/* c */ INT64,\n  bbbb STRING\n);", new { alignDdl = true }, "    a\n    /* c */ INT64,\n    bbbb STRING\n"),
                ("CREATE TABLE t (a INT64)\nOPTIONS (\n  description =\n/* c */ 'x',\n  friendly_name = 'y'\n);", new { alignEquals = true }, "    description =\n    /* c */ 'x',\n"),
                ("SELECT 1 FROM t JOIN u\n  ON t.id =\n/* c */ u.id\n  AND t.kk = u.kkkk;", new { alignOnEquals = true }, "    ON t.id =\n    /* c */ u.id\n"),
                ("SELECT CASE\n  WHEN a = 1 THEN\n/* c */ 'x'\n  WHEN bbbb = 2 THEN 'yy'\nEND AS k FROM t;", new { alignCaseThen = true }, "/* c */ 'x'"),
                ("SELECT 1 FROM t WHERE a = 1\n  AND /* x\n y */ b = 2\n  OR c = 3;", new { }, "WHERE a = 1 AND /* x\n y */\n    b = 2\n    OR c = 3;"),
                ("SELECT 1 FROM t WHERE a = 1\n  OR c = 3 AND /* x\n y */ d IN (1, 2);", new { }, "    OR c = 3 AND /* x\n y */\n        d IN (1, 2);"),
                ("SELECT 1 FROM t WHERE a = 1\n  OR c = 3 /* x\n y */ AND d IN (1, 2);", new { }, "    OR c = 3 /* x\n y */\n        AND d IN (1, 2);"),
                ("SELECT * FROM t1 JOIN t2 USING (id) FULL\n/* c */ OUTER JOIN t3 ON t2.id = t3.id;", new { }, "FULL\n/* c */ JOIN t3 ON t2.id = t3.id;"),
                ("SELECT * FROM a INNER JOIN b ON a.id = b.id;", new { joinInner = "implicit" }, "FROM a\nJOIN b ON a.id = b.id;"),
                ("SELECT * FROM a LEFT JOIN b ON a.id = b.id INNER /* a */ -- t\nJOIN c ON c.id = a.id;", new { joinInner = "implicit" }, "\n/* a */ -- t\nJOIN c ON c.id = a.id;"),
                ("SELECT a FROM t ORDER BY\n  x\n/* c */ ASC,\n  z ASC;", new { explicitAsc = "omit" }, "    x\n    /* c */ ASC,\n    z;"),
                ("CREATE TABLE t (a INT64)\nOPTIONS (\n  description = 'x' /* a */ -- t\n,\n  friendly_name = 'y'\n);", new { alignEquals = true, bqDdlOptionsLayout = "inlineIfFits" }, "    description   = 'x' /* a */,  -- t\n    friendly_name = 'y'\n"),
                ("UPDATE t SET a = 1 /* a */ -- t\n, bbb = 2 WHERE id = 1;", new { updateSetLayout = "inlineIfFits" }, "    a = 1 /* a */,  -- t\n    bbb = 2\n"),
                ("SELECT x AS /* c */ y, z AS w FROM t;", new { colAliasAs = "omit", alignAs = true, commaPos = "leading" }, "    x /* c */ y\n    , z w\n"),
                ("SELECT a\nFROM t\nORDER /* a */ -- t\nBY a;", new { clauseAlign = "river" }, "ORDER BY /* a */  -- t\n"),
                ("SELECT\n  a,\n/* c */ -- t\n  b\nFROM t;", new { commaPos = "leading" }, "    , /* c */  -- t\n    b\n")
            })
            {
                foreach (var script in new[] { sql, "SELECT 1;\n" + sql + "\nSELECT 2;" })
                {
                    foreach (var eol in new[] { "\n", "\r\n" })
                    {
                        var r = Fmt(script.Replace("\n", eol, StringComparison.Ordinal), options);
                        check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0
                            && r.FormattedSql.Replace("\r\n", "\n", StringComparison.Ordinal).Contains(expected, StringComparison.Ordinal),
                            $"A comment the next pass reads beside other code keeps the layout ({JsonSerializer.Serialize(options)}, {JsonSerializer.Serialize(eol)}): {script} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
                    }
                }
            }

            // The bug class: a comment at every token boundary of aligned lists, conditions and dropped words, under the
            // profiles and every alignment and dropped-word option. The comments are ones that began their own line, a
            // multi-line one, and a block and a line comment that share a line, alone on it or after the code.
            var classProfiles = TrailingCommentProfiles.Concat(new (string, object?, object?)[]
            {
                ("align-all-leading", new { commaPos = "leading", alignAs = true, alignEquals = true, alignDdl = true, alignOnEquals = true, alignCaseThen = true }, null),
                ("align-all", new { alignAs = true, alignEquals = true, alignDdl = true, alignOnEquals = true, alignCaseThen = true }, null),
                ("drop-words", new { colAliasAs = "omit", tableAliasAs = "omit", joinInner = "implicit", explicitAsc = "omit", bqTrailingComma = "remove", commaPos = "leading", alignAs = true }, null)
            }).ToArray();
            string[] statements =
            [
                "SELECT\n  a,\n  b,\n  ccc AS c1,\n  d AS dddd\nFROM t AS x\nLEFT OUTER JOIN u AS y\n  ON x.id = y.id\n  AND x.kk = y.kkkk\nINNER JOIN v ON v.id = x.id\nORDER BY a ASC, b DESC",
                "SELECT 1 FROM t WHERE a = 1\n  AND b = 2\n  OR c = 3 AND d IN (1, 2)\nGROUP BY a\nHAVING SUM(c) > 1 OR COUNT(*) = 2 AND MAX(a) < 3",
                "UPDATE t SET\n  a = 1,\n  bbb = 2\nWHERE id = 1",
                "CREATE TABLE ds.t (\n  a INT64,\n  bbbb STRING\n)\nOPTIONS (\n  description = 'x',\n  friendly_name = 'y'\n)",
                "SELECT CASE\n  WHEN a = 1 THEN 'x'\n  WHEN bbbb = 22 THEN 'yy'\nEND AS k\nFROM t",
                "WITH a AS (\n  SELECT x, y FROM t WHERE x > 1\n),\nb AS (SELECT y, COUNT(*) AS n FROM a GROUP BY y)\nSELECT a.x, b.n FROM a JOIN b USING (y) ORDER BY a.x DESC LIMIT 10",
                "SELECT\n  id,\n  SUM(v) OVER (PARTITION BY g ORDER BY ts ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AS s,\n  STRUCT(a AS p, b AS q) AS st\nFROM t\nQUALIFY ROW_NUMBER() OVER (PARTITION BY id ORDER BY ts) = 1",
                "MERGE ds.t AS tgt\nUSING ds.s AS src\nON tgt.id = src.id\nWHEN MATCHED THEN UPDATE SET v = src.v, w = src.w\nWHEN NOT MATCHED THEN INSERT (id, v) VALUES (src.id, src.v)",
                "IF x > 1 THEN\n  SET y = (SELECT MAX(a) FROM t WHERE b = 1 AND c = 2 OR d = 3);\nELSE\n  SELECT 2;\nEND IF"
            ];
            var take = Sample(131);
            foreach (var stmt in statements)
            {
                var code = SqlFormatLexer.Tokenize(stmt, SqlFormatDialect.BigQuery).Where(t => !t.IsTrivia && !t.IsComment).ToList();
                var failures = new List<string>();
                for (var k = 1; k < code.Count; k++)
                {
                    var end = code[k - 1].Start + code[k - 1].Length;
                    foreach (var comment in new[] { "\n/* c */ ", " /* x\n y */ ", "\n/* c */ -- t\n", " /* a */ -- t\n" })
                    {
                        var script = "SELECT 0;\n" + stmt[..end] + comment + stmt[code[k].Start..] + ";\nSELECT 9;";
                        foreach (var (name, options, classes) in classProfiles)
                        {
                            if (!take()) continue;
                            var r = Fmt(script, options, classes);
                            if (r.Aborted || !r.Report.Verified || !r.Report.Idempotent || Fallbacks(r).Length > 0)
                                failures.Add($"[{name}] {script} (abort={r.AbortReason}, spans={Fallbacks(r)})");
                        }
                    }
                }
                check(failures.Count == 0,
                    $"A comment at any token boundary of aligned lists, conditions and dropped words formats under every profile, without a skipped span or abort: {stmt} ({failures.Count} failed, first: {failures.FirstOrDefault()})");
            }
        }
        {
            // River prints a clause keyword's words (`GROUP BY`, `LEFT OUTER JOIN`, `WHERE` and a dropped anchor) on one line,
            // and the next pass reads a comment on that line as the last word's and one below it as the body's. Comments on
            // two of the words printed one word's per line, so `ORDER /* h */ BY /* a */ -- b` or `LEFT -- x` then
            // `JOIN /* a */ -- b` fell back with a warning, and one spilled below the keyword broke an inline list on the
            // next pass. Every pair of comment shapes on the words of each multi-word clause keyword must format.
            var river = Profiles.Single(p => p.Name == "river").Options!;
            var riverProfiles = new (string Name, object Options)[]
            {
                ("river", river),
                ("river-aligned-comments", TrailingCommentProfiles.Single(p => p.Name == "river-aligned-comments").Options!),
                ("riverIndent, dropped and inserted words", new { clauseAlign = "riverIndent", joinOuter = "omit", joinInner = "explicit", whereAnchor = "removeExisting", trailCommentGap = 3 }),
                ("river, implicit inner, line comments", new { clauseAlign = "river", joinOuter = "explicit", joinInner = "implicit", commentStyle = "line" }),
                ("river, block comments", new { clauseAlign = "river", commentStyle = "block" })
            };
            string[] templates =
            [
                "SELECT a, b FROM t ORDER{A}BY{B}a, b",
                "SELECT a FROM t GROUP{A}BY{B}CUBE (a, b)",
                "SELECT o.id FROM orders o LEFT{A}JOIN{B}customers c ON c.id = o.cid",
                "SELECT a FROM t FULL{A}OUTER{B}JOIN u ON u.id = t.id",
                "SELECT a FROM t INNER{A}JOIN{B}u USING (id)",
                "SELECT a FROM t WHERE{A}TRUE AND{B}a = 1 AND b = 2"
            ];
            string[] shapes = [" ", " /* a */ ", " -- a\n", "\n/* a */ -- b\n", " /* a */ -- b\n"];
            var take = Sample(13);
            var failures = new List<string>();
            foreach (var template in templates)
            foreach (var first in shapes)
            foreach (var last in shapes)
            {
                var stmt = template.Replace("{A}", first, StringComparison.Ordinal).Replace("{B}", last.Replace('a', 'c').Replace('b', 'd'), StringComparison.Ordinal);
                foreach (var eol in new[] { "\n", "\r\n" })
                foreach (var (name, options) in riverProfiles)
                {
                    if (!take()) continue;
                    var script = ("SELECT 0;\n" + stmt + ";\nSELECT 9;\n").Replace("\n", eol, StringComparison.Ordinal);
                    var r = Fmt(script, options);
                    if (r.Aborted || !r.Report.Verified || !r.Report.Idempotent || Fallbacks(r).Length > 0)
                        failures.Add($"[{name}] {JsonSerializer.Serialize(script)} (abort={r.AbortReason}, spans={Fallbacks(r)})");
                }
            }
            check(failures.Count == 0,
                $"Comments on two words of a River clause keyword format without a skipped span ({failures.Count} failed, first: {failures.FirstOrDefault()})");
            foreach (var (sql, expected) in new[]
            {
                ("SELECT a FROM t ORDER /* h */ BY /* a */ -- b\n  a;", "ORDER BY /* h */ /* a */  -- b\n"),
                ("SELECT o.id\nFROM orders o\nLEFT -- legacy\nJOIN /* hint */ -- reason\n  customers c ON c.id = o.cid;", "-- legacy\n/* hint */\n-- reason\nLEFT JOIN customers c\n")
            })
            {
                var r = Fmt("SELECT 1;\n" + sql, river);
                check(Fallbacks(r).Length == 0 && r.Report.Verified && r.FormattedSql.Contains(expected, StringComparison.Ordinal),
                    $"River keeps comments on two words of a clause keyword on its line, or above it when a line comment comes first: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
            }
        }
        {
            // bqTrailingComma 'remove' dropped a final comma with comments of its own, which then became the last item's on
            // the next pass: that pass kept the list inline (Compact) or aligned it (River) and the statement fell back with a
            // warning; and a line comment on both the last item and the comma before a `;` aborted the script. Keeping such
            // commas instead stopped 'remove' working for the most common shape (`b, -- note`). The formatter now takes them
            // out of the text before it lays the list out, so the comments are the last item's on both passes, and keeps
            // only a comma with a comment above it (removed, its line would leave a blank line below that comment). Every
            // shape, list and layout must format without a skipped span, and drop the comma wherever the same list
            // without comments drops it.
            // Under colLayout 'preserve' a one-item SELECT list that breaks onto the line after SELECT took 'add' only on
            // the next pass, which read that line break as the source's.
            var optionSets = new (string Name, object Options)[]
            {
                ("remove", new { bqTrailingComma = "remove" }),
                ("remove, compact", new { maxLineWidth = 120, indentSize = 2, colLayout = "inlineIfFits", cteColLayout = "inlineIfFits", nlAfterSelect = false, blankBetweenStatements = 0, blankBetweenCtes = 0, andBreakPolicy = "inlineIfFits", orBreakPolicy = "inlineIfFits", updateSetLayout = "inlineIfFits", bqTrailingComma = "remove" }),
                ("remove, river", new { clauseAlign = "river", commaPos = "leading", alignAs = true, alignOnEquals = true, alignCaseThen = true, bqTrailingComma = "remove" }),
                ("remove, aligned", new { bqTrailingComma = "remove", alignAs = true, alignEquals = true, alignDdl = true, alignTrailComments = true }),
                ("remove, preserve", new { bqTrailingComma = "remove", colLayout = "preserve", commaPos = "preserve" }),
                ("remove, line comments", new { bqTrailingComma = "remove", commentStyle = "line", semicolons = "finalOptional" }),
                ("remove, block comments, respectFirstBreak", new { bqTrailingComma = "remove", commentStyle = "block", colLayout = "respectFirstBreak" }),
                ("add, preserve", new { bqTrailingComma = "add", colLayout = "preserve", commaPos = "preserve" })
            };
            string[] lists =
            [
                "SELECT\n  a,\n  b{C}FROM t",
                "SELECT a AS x, b AS y{C}FROM t",
                "SELECT\n  a,\n  b{C}",
                "SELECT STRUCT(\n  1 AS a,\n  2 AS b{C}) AS s",
                "CREATE TABLE ds.t (\n  a INT64,\n  b STRING{C})",
                "CREATE TABLE ds.t (a INT64)\nOPTIONS (\n  description = 'x',\n  friendly_name = 'y'{C})",
                "SELECT * EXCEPT (a, b{C}) FROM t",
                "WITH c AS (\n  SELECT\n    a,\n    b{C}  FROM t\n)\nSELECT * FROM c",
                "CREATE TABLE ds.t (\n  a INT64,\n  s STRUCT<x INT64, y STRING{C}>\n)",
                "BEGIN\n  SELECT\n    a,\n    b{C}  FROM t;\nEND"
            ];
            string[] finalCommas = [", -- last\n", ", /* last */\n", ", /* a */ -- b\n", "\n  , -- last\n", "\n  -- above\n  ,\n", " -- x\n  , -- y\n", " /* x */, -- y\n", " -- x\n  , /* y */\n", ", /* c */ ", ",  # h\n", ", -- last\n\n"];
            // 27 is the widest stride whose sample still pairs every value of each loop below with every value of each other.
            var take = Sample(27);
            var failures = new List<string>();
            var kept = new List<string>();
            List<string[]> every = [], taken = [];
            foreach (var list in lists)
            foreach (var tail in new[] { ";\n", ";\nSELECT 2;\n" })
            foreach (var eol in new[] { "\n", "\r\n" })
            foreach (var (name, options) in optionSets)
            {
                string Script(string finalComma) => ("SELECT 1;\n" + list.Replace("{C}", finalComma, StringComparison.Ordinal) + tail).Replace("\n", eol, StringComparison.Ordinal);
                var commas = new Lazy<int>(() => Fmt(Script(",\n"), options).FormattedSql.Count(c => c == ','));
                foreach (var finalComma in finalCommas)
                {
                    string[] values = [list, tail, eol, name, finalComma];
                    every.Add(values);
                    if (!take()) continue;
                    taken.Add(values);
                    var script = Script(finalComma);
                    var r = Fmt(script, options);
                    if (r.Aborted || !r.Report.Verified || !r.Report.Idempotent || Fallbacks(r).Length > 0)
                        failures.Add($"[{name}] {JsonSerializer.Serialize(script)} (abort={r.AbortReason}, spans={Fallbacks(r)})");
                    else if (name.StartsWith("remove", StringComparison.Ordinal) && !finalComma.Contains("above", StringComparison.Ordinal)
                        && r.FormattedSql.Count(c => c == ',') != commas.Value)
                        kept.Add($"[{name}] {JsonSerializer.Serialize(script)} (got:\n{r.FormattedSql})");
                }
            }
            check(failures.Count == 0,
                $"A list's final comma with comments formats under bqTrailingComma remove and add without a skipped span or abort ({failures.Count} failed, first: {failures.FirstOrDefault()})");
            check(kept.Count == 0,
                $"bqTrailingComma 'remove' drops a final comma with comments of its own wherever it drops one without ({kept.Count} kept, first: {kept.FirstOrDefault()})");
            var missed = MissedPairs(every, taken);
            check(missed.Count == 0, $"The bqTrailingComma sweep's sample pairs every value of each loop with every other ({missed.Count} missed, first: {JsonSerializer.Serialize(missed.FirstOrDefault())})");
            // A final comma between the last item's line comment and a block comment of its own needs that comma, those
            // options and a multi-line list together, which the pairwise sample above need not reach: these always run.
            foreach (var (name, options) in optionSets.Where(o => o.Name is "add, preserve" or "remove, preserve"))
            foreach (var list in new[] { "SELECT\n  a,\n  b{C}FROM t", "SELECT\n  a,\n  b{C}", "CREATE TABLE ds.t (\n  a INT64,\n  b STRING{C})" })
            foreach (var eol in new[] { "\n", "\r\n" })
            {
                var script = ("SELECT 1;\n" + list.Replace("{C}", " -- x\n  , /* y */\n", StringComparison.Ordinal) + ";\n").Replace("\n", eol, StringComparison.Ordinal);
                var r = Fmt(script, options);
                check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0 && r.FormattedSql.Count(c => c == ',') == (name.StartsWith("remove", StringComparison.Ordinal) ? 1 : 2),
                    $"[{name}] A final comma between the last item's line comment and its own block comment formats without a skipped span, kept by add and dropped by remove: {JsonSerializer.Serialize(script)} (abort={r.AbortReason}, spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
            }
            foreach (var (sql, expected, lastRow) in new[]
            {
                ("SELECT\n  a,\n  b, -- last\nFROM t;", "    a,\n    b  -- last\nFROM t;", " b  -- last\n"),
                ("CREATE TABLE d.t (\n  a INT64,\n  b STRING, -- last col\n);", "    a INT64,\n    b STRING  -- last col\n);", " b STRING  -- last col\n"),
                ("SELECT a, b, /* c */ FROM t;", "    a,\n    b /* c */\nFROM t;", " b /* c */\n"),
                ("SELECT\n  a,\n  b\n  , -- last\nFROM t;", "    a,\n    b  -- last\nFROM t;", " b  -- last\n"),
                ("SELECT\n  a,\n  b,\nFROM t;", "    a,\n    b\nFROM t;", " b\nFROM t;"),
                ("SELECT\n  a,\n  b\n  -- above\n  ,\nFROM t;", "    b\n    -- above\n    ,\nFROM t;", "    -- above\n    ,\n")
            })
            {
                var r = Fmt("SELECT 1;\n" + sql, new { bqTrailingComma = "remove" });
                check(Fallbacks(r).Length == 0 && r.Report.Verified && r.FormattedSql.Contains(expected, StringComparison.Ordinal),
                    $"bqTrailingComma 'remove' drops a final comma and keeps its comments beside the last item: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
                var leading = Fmt("SELECT 1;\n" + sql, new { bqTrailingComma = "remove", commaPos = "leading" });
                check(Fallbacks(leading).Length == 0 && leading.Report.Verified && leading.FormattedSql.Contains(lastRow, StringComparison.Ordinal),
                    $"bqTrailingComma 'remove' drops a final comma beside leading commas too: {sql} (spans={Fallbacks(leading)}, got:\n{leading.FormattedSql})");
            }
            foreach (var sql in new[]
            {
                "CREATE TABLE t (\n  a INT64, -- a col\n  b STRING -- b col\n  -- end\n);",
                "SELECT\n  a, /* x */\n  b, -- y\n  c\nFROM t;"
            })
            {
                var r = Fmt(sql, new { bqTrailingComma = "remove", alignDdl = true, alignTrailComments = true });
                check(Fallbacks(r).Length == 0 && r.Report.Verified && r.FormattedSql.Count(c => c == ',') == sql.Count(c => c == ','),
                    $"bqTrailingComma 'remove' keeps the commas between items that have comments: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
            }
            var single = Fmt("SELECT 1;\nSELECT STRUCT(\n  1 AS a,\n  2 AS b -- last\n) AS s;", new { bqTrailingComma = "add", colLayout = "preserve", commaPos = "preserve" });
            check(Fallbacks(single).Length == 0 && single.FormattedSql.Contains(") AS s,;", StringComparison.Ordinal),
                $"colLayout 'preserve' lays out a one-item SELECT list the formatter breaks as the next pass reads it (spans={Fallbacks(single)}, got:\n{single.FormattedSql})");
        }
        {
            // A same-line block comment before the first of aligned SET statements stays in the first row.
            var r = Fmt("-- header\n/* note */ SET a = 1;\nSET longer_var_b = 2;", new { alignEquals = true });
            check(!r.Aborted && r.Report.Verified && Fallbacks(r).Length == 0
                && r.FormattedSql.StartsWith("-- header\n/* note */ SET a = 1;\nSET longer_var_b = 2;", StringComparison.Ordinal),
                $"A block comment before an aligned SET stays on its line (got:\n{r.FormattedSql})");
        }

        // A script ending in a comment below two or more blank lines kept one blank line fewer on each pass (the last
        // statement's line break was not counted), so the whole document failed the idempotence check and nothing formatted.
        foreach (var (sql, expected) in new[]
        {
            ("SELECT 1;\n\n\n-- footer\n", "SELECT 1;\n\n-- footer"),
            ("SELECT 1;\n\n\n/* footer */", "SELECT 1;\n\n/* footer */"),
            ("SELECT 1\n\n\n\n-- footer", "SELECT 1;\n\n-- footer"),
            ("SELECT 1;\n\n-- footer", "SELECT 1;\n\n-- footer"),
            ("SELECT 1;\n-- footer", "SELECT 1;\n-- footer"),
            ("SELECT 1; -- trailing\n\n\n-- footer", "SELECT 1;  -- trailing\n\n-- footer")
        })
        {
            foreach (var (name, options, classes) in Profiles)
            {
                // The large script under the default profile (every profile under the exhaustive sweeps); a short one stands in
                // for it under the others.
                var large = exhaustive || name == "varia-calm";
                var r = Fmt((large ? RollupScript : "SELECT a, b FROM t WHERE x = 1") + ";\n" + sql, options, classes);
                check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0
                    && (name is not ("varia-calm" or "strict-sql-server") || r.FormattedSql.EndsWith(expected, StringComparison.Ordinal)),
                    $"A script ending in a comment below blank lines formats under '{name}': {sql} (abort={r.AbortReason}, spans={Fallbacks(r)}, got:\n{r.FormattedSql[^Math.Min(r.FormattedSql.Length, 80)..]})");
            }
        }

        // A line comment that ends in spaces or a tab: trimTrailingWhitespace trims them, and the verifier compared comment
        // text exactly, so a valid statement beside the comment fell back with a warning and a comment between or after
        // statements aborted Format Document. Counted in the comment's width, a tab also broke a line the next pass kept
        // whole. Any comment anywhere in a script can end that way, so every line of the large scripts does here.
        {
            var failures = new List<string>();
            var scripts = new List<(string Label, string Sql, string Dialect)>
            {
                ("top", "-- top \nSELECT 1;", Providers.BigQuery),
                ("hash", "# top \nSELECT 1;", Providers.BigQuery),
                ("list", "SELECT\n  a, -- x \n  b\nFROM t;", Providers.BigQuery),
                ("before ;", "SELECT 1 -- top \n;", Providers.BigQuery),
                ("after ;", "SELECT 1; -- top \nSELECT 2;", Providers.BigQuery),
                ("end", "SELECT 1;\n-- end \n", Providers.BigQuery),
                ("tab", "-- top\t\nSELECT 1;", Providers.BigQuery),
                ("width", "SELECT a, x,\n  SUM(amount) OVER (PARTITION BY user_id ORDER BY ts ROWS BETWEEN 6 PRECEDING AND CURRENT ROW) AS r, b -- yy\t\t\t\nFROM t;", Providers.BigQuery),
                ("rollup", string.Join('\n', RollupScript.Split('\n').Select(l => l + " \t")), Providers.BigQuery),
                ("warehouse", string.Join('\n', WarehouseScript.Split('\n').Select(l => l + " \t")), Providers.BigQuery),
                ("T-SQL top", "-- top \nSELECT 1;", Providers.SqlServer),
                ("T-SQL list", "SELECT\n  a, -- x \n  b\nFROM t; -- y\t\nSELECT 2;\n-- end \n", Providers.SqlServer)
            };
            // 13 is coprime to the 11 profiles and the 44 combinations of each script, so the sample pairs every profile with
            // every line ending and trim setting and reaches every script (checked below). The width script, the one a
            // tab's width breaks, runs under every profile with trimTrailingWhitespace on, where the tab goes.
            var take = Sample(13);
            var widthProfiles = new HashSet<string>();
            var labelsRun = new HashSet<string>();
            List<string[]> every = [], taken = [];
            foreach (var (label, source, dialect) in scripts)
            foreach (var eol in new[] { "\n", "\r\n" })
            foreach (var trim in new[] { true, false })
            foreach (var (name, options, classes) in TrailingCommentProfiles.Append(("width-120-inline", new { maxLineWidth = 120, colLayout = "inlineIfFits" }, null)))
            {
                string[] values = [eol, trim ? "trim" : "keep", name];
                every.Add(values);
                var always = label == "width" && trim && eol == "\n";
                if (!take() && !always) continue;
                taken.Add(values);
                labelsRun.Add(label);
                if (always) widthProfiles.Add(name);
                var sql = source.Replace("\n", eol, StringComparison.Ordinal);
                var r = service.Format(new FormatSqlArgs(sql, Dialect: dialect,
                    EnabledClasses: classes is null ? null : JsonSerializer.SerializeToElement(classes, WireJson),
                    Options: options is null ? null : JsonSerializer.SerializeToElement(options, WireJson),
                    Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = true, trimTrailingWhitespace = trim }, WireJson)),
                    null, CancellationToken.None);
                if (r.Aborted || !r.Report.Verified || !r.Report.Idempotent || Fallbacks(r).Length > 0)
                    failures.Add($"{label} [{name}] trim={trim} eol={JsonSerializer.Serialize(eol)} (abort={r.AbortReason}, spans={Fallbacks(r)})");
                // The large scripts' multi-line string literals keep the spaces their lines now end in.
                else if (trim && classes is null && label is not ("rollup" or "warehouse") && r.FormattedSql.Split('\n').Any(l => l.TrimEnd('\r').EndsWith(' ') || l.TrimEnd('\r').EndsWith('\t')))
                    failures.Add($"{label} [{name}] eol={JsonSerializer.Serialize(eol)} kept trailing whitespace");
            }
            check(failures.Count == 0,
                $"A comment that ends in spaces or a tab formats with no skipped span or abort ({failures.Count} failed: {string.Join("; ", failures.Take(5))})");
            var missed = MissedPairs(every, taken);
            check(missed.Count == 0, $"The trailing-whitespace comment sweep's sample pairs every profile with every line ending and trim setting ({missed.Count} missed, first: {JsonSerializer.Serialize(missed.FirstOrDefault())})");
            check(labelsRun.SetEquals(scripts.Select(s => s.Label)) && widthProfiles.Count == TrailingCommentProfiles.Length + 1,
                $"The trailing-whitespace comment sweep runs every script, and the width script under every profile ({labelsRun.Count} of {scripts.Count} scripts, {widthProfiles.Count} of {TrailingCommentProfiles.Length + 1} profiles)");
        }

        // The layouts that keep the source's line breaks ('preserve' lists in Formatter Studio, boolPos 'preserve') read a
        // break the formatter itself prints as the source's on the next pass. A multi-line block comment prints one after
        // itself; one after a comma (`a, /* x` ... `y */ b`) or before it or an AND/OR (`a /* x` ... `y */ , b`) laid the
        // list out one way and the next pass another. A comment that a trailing comma's line moves above the next item
        // broke the line after that item only on the next pass, where it is the item's own. The column list whose items
        // end in their own comma (GROUP BY, ORDER BY) lost the break before a leading comma. Under River, a comment that
        // starts a comma join's line printed a blank line above it on the next pass. Each made a valid statement fall back.
        {
            string[] statements =
            [
                "SELECT a, b AS c, d FROM t",
                "SELECT a, b FROM t GROUP BY a, b ORDER BY a, b",
                "INSERT INTO t (a, b, c) VALUES (1, 2, 3), (4, 5, 6)",
                "UPDATE t SET a = 1, c = 2, d = 3 WHERE TRUE",
                "SELECT a FROM t WHERE x = 1 AND y = 2 OR z = 3",
                "SELECT f(a, b), [1, 2], STRUCT(1 AS x, 2 AS y) FROM t WHERE a IN (1, 2, 3)",
                "SELECT ROW_NUMBER() OVER (PARTITION BY a, b ORDER BY c, d) AS rn FROM t",
                "CREATE TABLE t (a INT64, b STRING) OPTIONS (description = 'x', labels = [('a', 'b')])",
                "WITH x AS (SELECT 1 AS a), y AS (SELECT 2 AS b) SELECT * FROM x, y"
            ];
            string[] multiLine = [" /* x\n y */ ", " /* x\n y */\n", "\n/* x\n y */ "];
            string[] singleLine = ["\n-- c\n", "\n/* c */\n", " -- c\n", " /* c */\n", "\n/* c */ "];
            const string allPreserve = "colLayout groupOrderLayout insertColLayout updateSetLayout insertValuesLayout inListLayout windowLayout bqStructLayout bqDdlOptionsLayout cteColLayout andBreakPolicy orBreakPolicy boolPos";
            var preserve = allPreserve.Split(' ').ToDictionary(k => k, _ => (object)"preserve");
            var preserveProfiles = new (string Name, object? Options, object? Classes)[]
            {
                ("all preserve", preserve, null),
                ("preserve, leading commas", new Dictionary<string, object>(preserve) { ["commaPos"] = "leading" }, null),
                ("preserve, commaPos preserve, river", new Dictionary<string, object>(preserve) { ["commaPos"] = "preserve", ["clauseAlign"] = "river" }, null)
            };
            var take = Sample(61);
            foreach (var stmt in statements)
            {
                var code = SqlFormatLexer.Tokenize(stmt, SqlFormatDialect.BigQuery).Where(t => !t.IsTrivia && !t.IsComment).ToList();
                var failures = new List<string>();
                for (var k = 0; k < code.Count - 1; k++)
                {
                    var at = code[k].Start + code[k].Length;
                    var rest = stmt[at..].TrimStart(' ');
                    foreach (var comment in multiLine.Concat(singleLine))
                    {
                        var script = "SELECT 1;\n" + stmt[..at] + comment + rest + ";\nSELECT 2;";
                        var profiles = multiLine.Contains(comment) ? preserveProfiles.Concat(TrailingCommentProfiles) : preserveProfiles;
                        foreach (var (name, options, classes) in profiles)
                        {
                            if (!take()) continue;
                            var r = Fmt(script, options, classes);
                            if (r.Aborted || !r.Report.Verified || !r.Report.Idempotent || Fallbacks(r).Length > 0)
                                failures.Add($"[{name}] {script} (abort={r.AbortReason}, spans={Fallbacks(r)})");
                        }
                    }
                }
                check(failures.Count == 0,
                    $"A comment at any token boundary formats under the layouts that keep source line breaks, without a skipped span: {stmt} ({failures.Count} failed, first: {failures.FirstOrDefault()})");
            }
            foreach (var (sql, options, expected) in new (string, object, string)[]
            {
                ("SELECT a, /* x\n y */  b, c\nFROM t;", new { colLayout = "preserve" }, "    a, /* x\n y */\n    b,\n"),
                ("SELECT a, b\nFROM t\nGROUP BY a, /* x\n y */ b;", new { groupOrderLayout = "preserve" }, "    a, /* x\n y */\n    b;"),
                ("INSERT INTO t (a, /* x\n y */  b, c)\nVALUES (1, 2, 3);", new { insertColLayout = "preserve" }, "    a, /* x\n y */\n    b,\n"),
                ("UPDATE t\nSET a = 1, /* a\n b */  c = 2\nWHERE TRUE;", new { updateSetLayout = "preserve" }, "    a = 1, /* a\n b */\n    c = 2\n"),
                ("SELECT a\n-- c\n, b, d FROM t;", new { colLayout = "preserve" }, "    a,\n    -- c\n    b,\n    d\n"),
                ("SELECT a FROM t WHERE x = 1 AND y = 2 /* x\n y */ OR z = 3;", new { boolPos = "preserve" }, "y = 2\n    /* x\n y */\n    OR z = 3;")
            })
            {
                var r = Fmt(sql, options);
                check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0 && r.FormattedSql.Contains(expected, StringComparison.Ordinal),
                    $"A comment that breaks a line keeps its place under {JsonSerializer.Serialize(options)}: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
            }

            // Comments on both sides of a separator. A multi-line block comment before a trailing comma printed a line break
            // before the comma, which commaPos 'preserve' then read as a leading comma's when a comment followed the comma.
            // Own-line comments above and below a lone comma of an ALTER TABLE action list (a raw-token span) printed the
            // lower one beside the comma, a single space after it; the next pass, reading it as the comma's, spaced a line
            // comment by trailCommentGap and joined the next action to a block comment.
            string[] separated =
            [
                .. statements,
                "ALTER TABLE t ADD COLUMN a STRING, DROP COLUMN b, ALTER COLUMN c SET DEFAULT 1",
                "CREATE SEARCH INDEX idx ON t (a, b) OPTIONS (analyzer = 'LOG_ANALYZER')"
            ];
            string[] before = [" /* x\n y */", "\n/* x\n y */", "\n-- c\n", "\n/* c */\n", " /* c */", ""];
            string[] after = [" -- d\n", " /* d */ ", "\n-- d\n", "\n# d\n", " /* d\n e */ ", "\n/* d */\n", "\n/* d\n e */\n", " /* d */\n", " "];
            var pairProfiles = preserveProfiles.Concat(TrailingCommentProfiles)
                .Append(("commaPos preserve", new { commaPos = "preserve" }, null))
                .Append(("leading commas, gap 4", new { commaPos = "leading", trailCommentGap = 4 }, null))
                .ToList();
            var takePair = Sample(157);
            foreach (var stmt in separated)
            {
                var code = SqlFormatLexer.Tokenize(stmt, SqlFormatDialect.BigQuery).Where(t => !t.IsTrivia && !t.IsComment).ToList();
                var failures = new List<string>();
                var runs = 0;
                foreach (var sep in code.Where(t => t.Text is "," || t.Text.Equals("AND", StringComparison.OrdinalIgnoreCase) || t.Text.Equals("OR", StringComparison.OrdinalIgnoreCase)))
                foreach (var b in before)
                foreach (var a in after)
                {
                    if (b.Length == 0 && a == " ") continue;
                    var script = "SELECT 1;\n" + stmt[..sep.Start].TrimEnd(' ') + b + (b.EndsWith('\n') ? "" : " ") + sep.Text + a + stmt[(sep.Start + sep.Length)..].TrimStart(' ') + ";\nSELECT 2;";
                    foreach (var (name, options, classes) in pairProfiles)
                    {
                        if (!takePair()) continue;
                        runs++;
                        var r = Fmt(script, options, classes);
                        if (r.Aborted || !r.Report.Verified || !r.Report.Idempotent || Fallbacks(r).Length > 0)
                            failures.Add($"[{name}] {script} (abort={r.AbortReason}, spans={Fallbacks(r)})");
                    }
                }
                check(runs > 0 && failures.Count == 0,
                    $"Comments on both sides of a separator format under every comma and comment layout, without a skipped span: {stmt} ({failures.Count} of {runs} failed, first: {failures.FirstOrDefault()})");
            }
            foreach (var (sql, options, expected) in new (string, object?, string)[]
            {
                ("SELECT a /* m\n l */, -- c\nb FROM t;", new { commaPos = "preserve" }, "    a /* m\n l */\n    ,  -- c\n    b\n"),
                ("ALTER TABLE t ADD COLUMN a STRING\n-- c\n,\n-- d\nDROP COLUMN b;", null, "-- c\n,  -- d\nDROP COLUMN b;"),
                ("ALTER TABLE t ADD COLUMN a STRING\n-- c\n,\n-- d\nDROP COLUMN b;", new { trailCommentGap = 4 }, "-- c\n,    -- d\nDROP COLUMN b;"),
                ("ALTER TABLE t ADD COLUMN a STRING\n-- c\n,\n/* d */\nDROP COLUMN b;", null, "-- c\n, /* d */\nDROP COLUMN b;")
            })
            {
                var r = Fmt(sql, options);
                check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0 && r.FormattedSql.Contains(expected, StringComparison.Ordinal),
                    $"Comments around a comma keep their place under {JsonSerializer.Serialize(options)}: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
            }
        }

        // A Hive-partitioned external table is valid GoogleSQL: it used to raise a parse-error span.
        foreach (var (sql, expected) in new[]
        {
            ("CREATE EXTERNAL TABLE `p.d.ext` WITH PARTITION COLUMNS (dt DATE) OPTIONS (format = 'PARQUET', uris = ['gs://b/x/*'], hive_partition_uri_prefix = 'gs://b/x');", "WITH PARTITION COLUMNS ("),
            ("create or replace external table d.ext (a int64) with partition columns (dt date, region string) with connection `us.conn` options (format = 'PARQUET', uris = ['gs://b/x/*']);", "WITH CONNECTION `us.conn`"),
            ("CREATE EXTERNAL TABLE d.ext WITH CONNECTION `us.conn` WITH PARTITION COLUMNS OPTIONS (format = 'CSV', uris = ['gs://b/x/*']);", "WITH PARTITION COLUMNS\nOPTIONS")
        })
        {
            foreach (var (name, options, classes) in Profiles)
            {
                var r = Fmt("SELECT 1;\n" + sql + "\nSELECT 2;", options, classes);
                check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0
                    && (name == "casing-only" || r.FormattedSql.Contains(expected, StringComparison.Ordinal)),
                    $"An external table WITH PARTITION COLUMNS formats under '{name}' with no skipped span: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
            }
        }

        // Set-operation modes and column matching are valid GoogleSQL: they used to raise a parse-error span.
        foreach (var (sql, op) in new[]
        {
            ("SELECT a FROM ds.t1 UNION ALL CORRESPONDING SELECT a FROM ds.t2;", "UNION ALL CORRESPONDING"),
            ("SELECT a FROM t1 FULL UNION ALL BY NAME SELECT a FROM t2;", "FULL UNION ALL BY NAME"),
            ("SELECT a FROM t1 left outer union all by name on (a) SELECT a FROM t2;", "LEFT OUTER UNION ALL BY NAME ON (a)"),
            ("SELECT a FROM t1 UNION ALL STRICT CORRESPONDING BY (a,b) SELECT a FROM t2;", "UNION ALL STRICT CORRESPONDING BY (a, b)"),
            ("SELECT a FROM t1 INNER UNION DISTINCT CORRESPONDING SELECT a FROM t2;", "INNER UNION DISTINCT CORRESPONDING")
        })
        {
            foreach (var (name, options, classes) in Profiles)
            {
                var r = Fmt(sql, options, classes);
                check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0
                    && (name == "casing-only" || r.FormattedSql.Split('\n').Any(l => l.Trim() == op)),
                    $"A set operation with a mode or column matching formats under '{name}' with no skipped span: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
            }
        }

        // 4. A genuine skipped span names the statement's own document lines.
        const string unsupported = "SELECT WITH DIFFERENTIAL_PRIVACY OPTIONS (epsilon = 1, privacy_unit_column = id) item FROM t;";
        {
            var script = RollupScript + ";\n\n" + WarehouseScript + ";\n" + unsupported + "\nSELECT 1;";
            var line = LineOf(script, unsupported);
            var r = Fmt(script);
            var spans = r.Report.SkippedSpans.Where(s => s.Kind == "parseError").ToList();
            var outLine = LineOf(r.FormattedSql, unsupported);
            check(!r.Aborted && spans.Count == 1 && spans[0].StartLine == line && spans[0].EndLine == line && r.FormattedSql.Contains(unsupported, StringComparison.Ordinal)
                && spans[0].FormattedStartLine == outLine && spans[0].FormattedEndLine == outLine,
                $"The unsupported statement after a long script is reported on its own line {line}, and on line {outLine} of the formatted text (spans={Fallbacks(r)}, formatted={spans.FirstOrDefault()?.FormattedStartLine})");
        }

        // The formatter re-indents a kept statement's first line in a block, trims its ends, and splits a line of several
        // statements, so the source lines cannot be mapped onto the formatted text by diffing: the backend reports where
        // the statement's text landed.
        foreach (var (label, script) in new[]
        {
            ("inside BEGIN...END", "BEGIN\n  select a, b from t;\n  " + unsupported + "\n  select c from u;\nEND;"),
            ("inside IF", "IF x > 1 THEN\n  select a, b from t;\n  " + unsupported + "\nELSE\n  select 1;\nEND IF;"),
            ("with trailing spaces", "select a, b, c from t where x = 1;\n" + unsupported + "   \nselect 1;"),
            ("indented", "select a, b, c from t where x = 1;\n  " + unsupported + "\nselect 1;"),
            ("on one line with others", "select a, b from t; " + unsupported + " select c, d from u;"),
            ("twice", unsupported + "\nselect a, b from t;\n" + unsupported + "\nselect 1;"),
            ("below a fmt: off region", "-- fmt: off\nSELECT   1,\n   2;\n-- fmt: on\nselect a, b from t;\n" + unsupported + "\nselect 2;"),
            ("after a multi-line Jinja tag", "{% set cols = [\n  'a',\n  'b'\n] %}\nselect a, b from t;\n" + unsupported + "\nselect 2;")
        })
        {
            var r = Fmt(script);
            var spans = r.Report.SkippedSpans.Where(s => s.Kind == "parseError").ToList();
            var lines = r.FormattedSql.Split('\n');
            var expected = Enumerable.Range(1, lines.Length).Where(n => lines[n - 1].Contains(unsupported, StringComparison.Ordinal)).ToList();
            check(!r.Aborted && spans.Count == expected.Count && expected.Count > 0
                && spans.Select(s => s.FormattedStartLine ?? -1).SequenceEqual(expected)
                && spans.All(s => s.FormattedEndLine == s.FormattedStartLine),
                $"A kept statement {label} is reported at its formatted line(s) {string.Join(",", expected)} (got {string.Join(",", spans.Select(s => s.FormattedStartLine))}; formatted:\n{r.FormattedSql})");
        }
        // The kept statement was found by its text with whitespace removed, comments and literals included, so a
        // commented-out or quoted copy above it took the span (and pushed a later real copy onto the wrong one).
        var bare = unsupported.TrimEnd(';');
        foreach (var (label, script, real) in new[]
        {
            ("below a line comment holding it", "-- old: " + unsupported + "\nselect a, b from t;\nselect c from u;\n" + unsupported + "\nselect 1;", 1),
            ("below a block comment holding it", "/* old:\n" + unsupported + "\n*/\nselect a, b from t;\nselect c from u;\n" + unsupported + "\nselect 1;", 1),
            ("below a trailing comment holding it", "select a, b from t; -- " + unsupported + "\nselect c from u;\n" + unsupported + "\nselect 1;", 1),
            ("below a string holding it", "EXECUTE IMMEDIATE '" + bare + "';\nselect a, b from t;\nselect c from u;\n" + unsupported + "\nselect 1;", 1),
            ("twice below a comment holding it", "# " + unsupported + "\nselect a from t;\n" + unsupported + "\nselect b from u;\n" + unsupported + "\nselect 1;", 2)
        })
        {
            var r = Fmt(script);
            var spans = r.Report.SkippedSpans.Where(s => s.Kind == "parseError").ToList();
            var lines = r.FormattedSql.Split('\n');
            // The real copies are the last lines that hold the statement alone (a block comment's copy is above them).
            var expected = Enumerable.Range(1, lines.Length).Where(n => lines[n - 1].Trim() == unsupported).TakeLast(real).ToList();
            check(!r.Aborted && expected.Count == real && spans.Count == real
                && spans.Select(s => s.FormattedStartLine ?? -1).SequenceEqual(expected),
                $"A kept statement {label} is reported at its own formatted line(s) {string.Join(",", expected)} (got {string.Join(",", spans.Select(s => s.FormattedStartLine))}; formatted:\n{r.FormattedSql})");
        }
        // A kept statement without its `;` (the script's last, or one before END) is a prefix of an earlier valid statement,
        // and a kept statement can be the tail of one: the search took that earlier statement's line.
        foreach (var (label, script, kept) in new[]
        {
            ("last, without a semicolon", "SELECT a FROM t WHERE x = 1;\nSELECT b FROM u;\nSELECT c FROM v;\nSELECT a FROM t WHERE", "SELECT a FROM t WHERE"),
            ("before END, without a semicolon", "BEGIN\n  SELECT a FROM t WHERE x = 1;\n  SELECT b FROM u;\n  SELECT a FROM t WHERE\nEND;", "SELECT a FROM t WHERE"),
            ("before ELSE, without a semicolon", "IF x > 1 THEN\n  SELECT a FROM t WHERE x = 1;\n  SELECT a FROM t WHERE\nELSE\n  SELECT 1;\nEND IF;", "SELECT a FROM t WHERE"),
            ("matching the tail of an earlier statement", "SELECT a FROM t WHERE x = 1;\nSELECT b FROM u;\nx = 1;", "x = 1;")
        })
        {
            var r = Fmt(script);
            var spans = r.Report.SkippedSpans.Where(s => s.Kind == "parseError").ToList();
            var lines = r.FormattedSql.Split('\n');
            var expected = Enumerable.Range(1, lines.Length).Where(n => lines[n - 1].Trim() == kept).ToList();
            check(!r.Aborted && expected.Count == 1 && spans.Count == 1
                && spans[0].StartLine == Array.FindIndex(script.Split('\n'), l => l.Trim() == kept) + 1 && spans[0].FormattedStartLine == expected[0],
                $"A kept statement {label} is reported at its own formatted line {string.Join(",", expected)} (spans={Fallbacks(r)}, got {spans.FirstOrDefault()?.FormattedStartLine}; formatted:\n{r.FormattedSql})");
        }
        {
            // A statement that fails verification falls back verbatim, leading comment and all; its formatted line is
            // where its first token landed, not its comment's.
            const string script = "select a, b from t;\n  -- keep me\n  select x, y from u where z = 1;\nselect 2;";
            var failing = new SqlFormatService([new BigQueryFormatter((stmt, idx) => idx == 1 ? Doc.Text("SELECT x FROM u;") : null)]);
            var r = failing.Format(new FormatSqlArgs(script, Dialect: Providers.BigQuery,
                Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = true }, WireJson)), null, CancellationToken.None);
            var spans = r.Report.SkippedSpans.Where(s => s.Kind == "unsupportedConstruct").ToList();
            var outLine = LineOf(r.FormattedSql, "select x, y from u where z = 1;");
            check(!r.Aborted && spans.Count == 1 && spans[0].StartLine == 3 && outLine > 3 && spans[0].FormattedStartLine == outLine && spans[0].FormattedEndLine == outLine,
                $"A statement that fell back after verification is reported at formatted line {outLine} (spans={Fallbacks(r)}, formatted={spans.FirstOrDefault()?.FormattedStartLine}, got:\n{r.FormattedSql})");
        }
        // The kept statement was found by searching the output for its code tokens, from the top: a statement kept as
        // written whose tokens equal an earlier formatted statement's (the same query again, or one already formatted under
        // kwCase preserve) took that earlier statement's lines, so Go to statement landed on a valid statement.
        foreach (var (label, script, failing, keptText) in new[]
        {
            ("the same query earlier", "SELECT a, b FROM t;\nSELECT 1;\nSELECT a, b FROM t;", 2, "SELECT a, b FROM t;"),
            ("an earlier formatted copy, comments inside", "SELECT\n    a\n    , b\nFROM t;\n\nSELECT 1;\n\nSELECT a\n-- c1\n,\n-- c2\nb FROM t;", 2, "SELECT a\n-- c1\n,\n-- c2\nb FROM t;"),
            ("the same query earlier, without a semicolon", "SELECT a, b FROM t;\nSELECT 1;\nSELECT a, b FROM t", 2, "SELECT a, b FROM t")
        })
        {
            var fallback = new SqlFormatService([new BigQueryFormatter((stmt, idx) => idx == failing ? Doc.Text("SELECT x FROM u;") : null)]);
            var r = fallback.Format(new FormatSqlArgs(script, Dialect: Providers.BigQuery,
                Options: JsonSerializer.SerializeToElement(new { commaPos = "leading", kwCase = "preserve" }, WireJson),
                Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = true }, WireJson)), null, CancellationToken.None);
            var spans = r.Report.SkippedSpans.Where(s => s.Kind == "unsupportedConstruct").ToList();
            var outLine = r.FormattedSql.LastIndexOf(keptText, StringComparison.Ordinal) is var at and >= 0 ? LineOf(r.FormattedSql[..at] + "\u0001", "\u0001") : -1;
            var keptLines = keptText.Split('\n').Length;
            check(!r.Aborted && spans.Count == 1 && outLine > 1 && spans[0].FormattedStartLine == outLine && spans[0].FormattedEndLine == outLine + keptLines - 1,
                $"A statement kept as written after {label} is reported at its own formatted lines {outLine}-{outLine + keptLines - 1} (spans={Fallbacks(r)}, formatted={spans.FirstOrDefault()?.FormattedStartLine}-{spans.FirstOrDefault()?.FormattedEndLine}, got:\n{r.FormattedSql})");
            var wire = JsonSerializer.Serialize(r.Report.SkippedSpans, WireJson);
            check(!wire.Contains("output", StringComparison.OrdinalIgnoreCase) && wire.Contains("\"formattedStartLine\"", StringComparison.Ordinal),
                $"A skipped span's printer anchor never reaches the wire: {wire}");
        }
        {
            // Layout OFF keeps every line break, so the formatted lines are the source lines.
            var script = "select a from t;\n" + unsupported + "\nselect 1;";
            var r = Fmt(script, classes: new { layout = false, casing = true, normalize = false, rewrite = false });
            var spans = r.Report.SkippedSpans.Where(s => s.Kind == "parseError").ToList();
            check(!r.Aborted && spans.Count == 1 && spans[0].StartLine == 2 && spans[0].FormattedStartLine == 2,
                $"Layout OFF reports a skipped span's formatted line as its source line (spans={Fallbacks(r)})");
        }

        // Each sentinel takes one line of the masked text, so lines below a multi-line one used to be reported too high.
        foreach (var (label, prefix) in new[]
        {
            ("-- fmt: off region", "-- fmt: off\nSELECT   1,\n   2,\n     3;\n-- fmt: on\n\nSELECT a FROM t;\n"),
            ("Dataform config block", "config {\n  type: \"table\",\n  schema: \"x\"\n}\n\nSELECT a FROM t;\n"),
            ("multi-line Jinja tag", "{% set cols = [\n  'a',\n  'b'\n] %}\nSELECT a FROM t;\n")
        })
        {
            var script = prefix + "\n" + unsupported + "\nSELECT 2 AS z;";
            var line = LineOf(script, unsupported);
            var r = Fmt(script);
            var spans = r.Report.SkippedSpans.Where(s => s.Kind == "parseError").ToList();
            check(!r.Aborted && spans.Count == 1 && spans[0].StartLine == line && spans[0].EndLine == line,
                $"A skipped span below a {label} names line {line} (spans={Fallbacks(r)})");
        }
        {
            const string tsql = "-- fmt: off\nSELECT   1,\n   2,\n     3;\n-- fmt: on\nGO\nSELECT a FROM t;\nGO\nSELECT * FROM WHERE;\nGO\nSELECT 2 AS z;\n";
            var r = Fmt(tsql, dialect: Providers.SqlServer);
            var spans = r.Report.SkippedSpans.Where(s => s.Kind == "parseError").ToList();
            check(!r.Aborted && spans.Count == 1 && spans[0].StartLine == 9,
                $"A T-SQL skipped span below a -- fmt: off region names line 9 (spans={Fallbacks(r)})");
        }
        // A T-SQL parse error's reason starts `Line N, column M:` with N counted in the masked text, off by a fmt: off region's
        // hidden lines. N names a document line like the span's StartLine (the editor moves both onto the formatted lines),
        // also with Layout ON, where dropping it lost which line of a multi-line batch holds the error.
        foreach (var prefix in new[] { "", "-- fmt: off\nSELECT   1,\n   2,\n   3,\n     4;\n-- fmt: on\nGO\n" })
        {
            var tsql = prefix + "select a, b, c from t where x = 1\nselect b from u\nGO\nselect c fromm where where\nGO\n";
            var errorLine = LineOf(tsql, "select c fromm");
            var laidOut = Fmt(tsql, dialect: Providers.SqlServer);
            var spans = laidOut.Report.SkippedSpans.Where(s => s.Kind == "parseError").ToList();
            check(!laidOut.Aborted && spans.Count == 1 && spans[0].StartLine == errorLine && spans[0].Reason.StartsWith($"Line {errorLine}, column ", StringComparison.Ordinal),
                $"A laid-out T-SQL skipped span's reason names its document line {errorLine} (spans={Fallbacks(laidOut)})");
            var kept = Fmt(tsql, classes: new { layout = false, casing = true, normalize = true, rewrite = false }, dialect: Providers.SqlServer);
            spans = kept.Report.SkippedSpans.Where(s => s.Kind == "parseError").ToList();
            check(!kept.Aborted && spans.Count == 1 && spans[0].StartLine == errorLine && spans[0].Reason.StartsWith($"Line {errorLine}, column ", StringComparison.Ordinal),
                $"With Layout OFF a T-SQL skipped span's reason names its document line {errorLine} (spans={Fallbacks(kept)})");
        }
        {
            const string tsql = "select a,b from t\nGO\nselect a,\n  b,\n  c\nfrom t\nwhere x = 1\n  and y = 2\n  and z fromm 3\nGO\n";
            var r = Fmt(tsql, dialect: Providers.SqlServer);
            var spans = r.Report.SkippedSpans.Where(s => s.Kind == "parseError").ToList();
            check(!r.Aborted && spans.Count == 1 && spans[0].StartLine == 3 && spans[0].EndLine == 10 && spans[0].Reason.StartsWith("Line 9, column 9: ", StringComparison.Ordinal),
                $"A laid-out T-SQL batch's parse error keeps the line and column inside the batch (spans={Fallbacks(r)})");
        }

        // 5. In a range, the span still names document lines.
        {
            var script = RollupScript + ";\n" + unsupported + "\nSELECT 3;";
            var line = LineOf(script, unsupported);
            var r = Fmt(script, range: new FormatSqlRange(line, 1, line + 1, 10));
            var spans = r.Report.SkippedSpans.Where(s => s.Kind == "parseError").ToList();
            var outLine = LineOf(r.FormattedSql, unsupported);
            check(!r.Aborted && spans.Count >= 1 && spans.All(s => s.StartLine == line && s.FormattedStartLine == outLine),
                $"A range's skipped span names document line {line}, and line {outLine} of the formatted document (spans={Fallbacks(r)})");
        }
        // A selection over part of a statement the formatter cannot parse took the script's first parse error, which can be
        // another statement's above it, in masked lines (a fmt: off region above shifted it up).
        const string brokenTail = "select with differential_privacy options (epsilon = 1, privacy_unit_column = id) a, b from t;";
        foreach (var (label, prefix) in new[]
        {
            ("below another unparsable statement", "SELECT 1;\nSELECT WITH DIFFERENTIAL_PRIVACY OPTIONS (epsilon = 1, privacy_unit_column = id) a FROM u;\n\n\n\n"),
            ("below a fmt: off region", "-- fmt: off\nSELECT   1,\n   2,\n   3;\n-- fmt: on\n"),
            ("below both", "-- fmt: off\nSELECT   1,\n   2;\n-- fmt: on\nSELECT WITH DIFFERENTIAL_PRIVACY OPTIONS (epsilon = 1, privacy_unit_column = id) a FROM u;\n\n")
        })
        {
            var script = prefix + brokenTail + "\nSELECT 2;";
            var line = LineOf(script, brokenTail);
            var r = Fmt(script, range: new FormatSqlRange(line, 1, line, 11));
            var spans = r.Report.SkippedSpans.Where(s => s.Kind == "parseError").ToList();
            check(!r.Aborted && spans.Count == 1 && spans[0].StartLine == line && spans[0].EndLine == line,
                $"A selection in a statement the formatter cannot parse reports that statement's line {line} {label} (spans={Fallbacks(r)})");
        }
        // Inside a multi-line statement the formatter cannot parse, a selection that does not parse on its own reported its
        // own error at its own line (`line 7: Unsupported or unrecognized statement starter`), not the statement's. That
        // statement stays as written, and the complete statements after it in the selection still lay out.
        {
            const string script = "SELECT 1;\nSELECT WITH DIFFERENTIAL_PRIVACY\n  OPTIONS (epsilon = 1, privacy_unit_column = id)\n  item,\n  COUNT(*) AS n\nFROM t\nWHERE x > 1\nGROUP BY item;\nSELECT 2;";
            var whole = Fmt(script).Report.SkippedSpans.Single(s => s.Kind == "parseError");
            foreach (var (label, range) in new[]
            {
                ("its WHERE line", new FormatSqlRange(7, 1, 7, 8)),
                ("its first lines", new FormatSqlRange(2, 1, 6, 5)),
                ("its tail and the statement after it", new FormatSqlRange(7, 1, 9, 10))
            })
            {
                var r = Fmt(script, range: range);
                var spans = r.Report.SkippedSpans.Where(s => s.Kind == "parseError").ToList();
                check(!r.Aborted && spans.Count == 1 && spans[0].StartLine == 2 && spans[0].EndLine == 8 && spans[0].FormattedStartLine == 2 && spans[0].Reason == whole.Reason
                        && r.FormattedSql.StartsWith(script[..script.IndexOf(";\nSELECT 2", StringComparison.Ordinal)], StringComparison.Ordinal),
                    $"A selection of {label} in a multi-line statement the formatter cannot parse keeps it as written and reports its lines 2-8 and error '{whole.Reason}' (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
            }
            // A selection that covers the statement whole keeps laying out the statements beside it.
            var all = Fmt("select 1;\n" + script[10..], range: new FormatSqlRange(1, 1, 9, 10));
            var allSpans = all.Report.SkippedSpans.Where(s => s.Kind == "parseError").ToList();
            check(!all.Aborted && allSpans.Count == 1 && allSpans[0].StartLine == 2 && allSpans[0].EndLine == 8 && all.FormattedSql.StartsWith("SELECT 1;\n\nSELECT WITH DIFFERENTIAL_PRIVACY", StringComparison.Ordinal),
                $"A selection over the whole statement the formatter cannot parse still lays out the statements beside it (spans={Fallbacks(all)}, got:\n{all.FormattedSql})");
        }
        // The cut part of a statement the formatter cannot parse was given the token pass with the rest of the selection: it
        // re-cased that statement under skipStatement, edited it under abort, and left the valid statements after it unlaid.
        {
            const string script = "select 0;\nSELECT WITH DIFFERENTIAL_PRIVACY OPTIONS (epsilon = 1, privacy_unit_column = id)\n  item, COUNT(*) AS n FROM t GROUP BY item;\nselect a, b, c, d from t join u on t.id = u.id where a = 1 and b = 2;\nselect x, y from v where z = 3;";
            var r = Fmt(script, range: new FormatSqlRange(3, 1, 5, 32));
            var spans = r.Report.SkippedSpans.Where(s => s.Kind == "parseError").ToList();
            const string expected = "select 0;\nSELECT WITH DIFFERENTIAL_PRIVACY OPTIONS (epsilon = 1, privacy_unit_column = id)\n  item, COUNT(*) AS n FROM t GROUP BY item;\nSELECT\n    a,\n    b,\n    c,\n    d\nFROM t\nINNER JOIN u ON t.id = u.id\nWHERE a = 1\n    AND b = 2;\n\nSELECT\n    x,\n    y\nFROM v\nWHERE z = 3;";
            check(!r.Aborted && r.FormattedSql == expected && spans.Count == 1 && spans[0].StartLine == 2 && spans[0].EndLine == 3,
                $"A selection from inside a statement the formatter cannot parse lays out the statements after it (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");

            const string tail = "select 1;\nselect with differential_privacy\n  options (epsilon = 1, privacy_unit_column = id) a from t\nwhere   x=1;\nselect 2;";
            foreach (var policy in new[] { "skipStatement", "abort" })
            {
                var kept = service.Format(new FormatSqlArgs(tail, Dialect: Providers.BigQuery, Range: new FormatSqlRange(3, 1, 4, 13),
                    Behavior: JsonSerializer.SerializeToElement(new { parseFailurePolicy = policy }, WireJson)), null, CancellationToken.None);
                var keptSpans = kept.Report.SkippedSpans.Where(s => s.Kind == "parseError").ToList();
                check(kept.Aborted == (policy == "abort") && kept.FormattedSql == tail && keptSpans.Count == 1 && keptSpans[0].StartLine == 2 && keptSpans[0].EndLine == 4,
                    $"Under parseFailurePolicy {policy} a selection inside a statement the formatter cannot parse leaves it as written (aborted={kept.Aborted}, spans={Fallbacks(kept)}, got:\n{kept.FormattedSql})");
            }
            var lint = service.Format(new FormatSqlArgs(script, Dialect: Providers.BigQuery, Range: new FormatSqlRange(3, 1, 5, 32),
                Behavior: JsonSerializer.SerializeToElement(new { lintOnlyMode = true }, WireJson)), null, CancellationToken.None);
            check(!lint.Aborted && lint.FormattedSql == script && !lint.Changed && lint.WouldChange && lint.Report.LintOnly && Fallbacks(lint) == Fallbacks(r),
                $"Lint-only mode reports the selection without editing it (changed={lint.Changed}, wouldChange={lint.WouldChange}, spans={Fallbacks(lint)})");
        }
        // Every selection over a script that mixes statements the formatter cannot parse with valid ones, whether it starts
        // or ends inside a statement: each statement it cannot parse that the selection touches stays exactly as written
        // and is reported under its whole-document lines and error, nothing valid is reported, and only abort aborts.
        {
            const string script = "begin\n  select a, b from t;\n  select with differential_privacy options (epsilon = 1, privacy_unit_column = id) a from t;\n  select c,\n         d\n  from u;\nend;\n-- fmt: off\nSELECT   1,\n   2;\n-- fmt: on\nselect with differential_privacy\n  options (\n    epsilon = 1,\n    privacy_unit_column = id\n  ) a\nfrom t;\nselect e from v where f = 1\n  and g = 2;\nselect with differential_privacy\noptions (epsilon = 1, privacy_unit_column = id) a from t where 1=1;\nselect 9;";
            const string valid = "select a,\n  b from t;\nwith c as (select 1 as x)\nselect x from c where x > 0;\nif true then\n  select 2;\n  update t set a = 1 where b = 2;\nend if;\nselect y,\n  z from w;";
            foreach (var crlf in new[] { false, true })
            foreach (var (label, source) in new[] { ("mixed", script), ("valid", valid) })
            {
                var sql = crlf ? source.Replace("\n", "\r\n", StringComparison.Ordinal) : source;
                var lines = source.Split('\n');
                var unparsed = Fmt(sql).Report.SkippedSpans.Where(s => s.Kind == "parseError").ToList();
                check(label == "valid" ? unparsed.Count == 0 : unparsed.Count == 3, $"The {label} sweep script reports {(label == "valid" ? 0 : 3)} statements as a whole document (spans={string.Join(",", unparsed.Select(u => $"{u.StartLine}-{u.EndLine}"))})");
                var failures = new List<string>();
                var take = Sample(19);
                foreach (var policy in new[] { "skipStatement", "abort" })
                for (var start = 1; start <= lines.Length; start++)
                for (var end = start; end <= Math.Min(lines.Length, start + 5); end++)
                foreach (var startColumn in new[] { 1, Math.Max(1, lines[start - 1].Length / 2) })
                // A selection can also stop just short of a line's last character (an unparsed statement's `;`).
                foreach (var endColumn in new[] { lines[end - 1].Length + 1, Math.Max(1, lines[end - 1].Length), Math.Max(1, lines[end - 1].Length / 2) }.Distinct())
                {
                    if ((end == start && endColumn <= startColumn) || !take()) continue;
                    var r = service.Format(new FormatSqlArgs(sql, Dialect: Providers.BigQuery, Range: new FormatSqlRange(start, startColumn, end, endColumn),
                        Behavior: JsonSerializer.SerializeToElement(new { parseFailurePolicy = policy, insertFinalNewline = false }, WireJson)), null, CancellationToken.None);
                    var at = $"{policy} {start}:{startColumn}-{end}:{endColumn}";
                    var touched = unparsed.Where(u => u.StartLine <= end && u.EndLine >= start).ToList();
                    var spans = r.Report.SkippedSpans.Where(s => s.Kind == "parseError").ToList();
                    if (r.Aborted)
                    {
                        if (policy != "abort" || touched.Count == 0 || r.FormattedSql != sql) failures.Add($"{at} aborted: {r.AbortReason}");
                        continue;
                    }
                    if (!r.Report.Verified) failures.Add($"{at} unverified");
                    foreach (var span in spans)
                        if (!unparsed.Any(u => u.StartLine == span.StartLine && u.EndLine == span.EndLine && u.Reason == span.Reason))
                            failures.Add($"{at} reported {span.StartLine}-{span.EndLine} '{span.Reason}'");
                    if (spans.Select(s => s.StartLine).Distinct().Count() != spans.Count)
                        failures.Add($"{at} reported a statement twice ({string.Join(",", spans.Select(s => $"{s.StartLine}@{s.FormattedStartLine}"))})");
                    var outLines = r.FormattedSql.Replace("\r\n", "\n", StringComparison.Ordinal).Split('\n').Select(l => l.Trim()).ToList();
                    foreach (var u in touched)
                    {
                        var block = lines[(u.StartLine - 1)..u.EndLine].Select(l => l.Trim()).ToList();
                        var keptAsWritten = Enumerable.Range(0, Math.Max(0, outLines.Count - block.Count + 1)).Any(i => outLines.Skip(i).Take(block.Count).SequenceEqual(block));
                        if (!keptAsWritten) failures.Add($"{at} changed the statement at lines {u.StartLine}-{u.EndLine}");
                        foreach (var formattedLine in spans.Where(s => s.StartLine == u.StartLine).Select(s => s.FormattedStartLine))
                            if (formattedLine is int fl && (fl > outLines.Count || outLines[fl - 1] != lines[u.StartLine - 1].Trim()))
                                failures.Add($"{at} placed the statement at lines {u.StartLine}-{u.EndLine} on formatted line {fl}");
                    }
                }
                check(failures.Count == 0, $"Every selection over the {label} script{(crlf ? " (CRLF)" : "")} keeps statements the formatter cannot parse as written and reports only them ({failures.Count} failures: {string.Join("; ", failures.Take(5))})");
            }
        }
        // Selections over a valid script with comments beside its `;`s, starting on the space after code or ending at a `;`
        // with code after it on its line. A range that ended there with a line comment that its layout moved past the `;`
        // (`SELECT 2 --x` / `; SELECT 3`) printed the code after the range into that comment: verification aborted, and
        // with it off the next statement was commented out. A range that started on the space before a fragment that parses
        // on its own (`UNION ALL| SELECT b`) lost that space, gluing the token before it to the fragment's first.
        {
            const string script = "select 1;\nselect 2 --x\n; select 3 from t where a = 1;\nselect a, b -- c\nfrom t; -- after\nselect 4; select 5 -- y\n;\nbegin\n  if n > 0 then select 'rows'; else\n  select 'none' --x\n;\tend if; end;\nselect a from t1 union all select b from t2;\nselect user_id from c where x = 1 and y = 2;\nselect * from t pivot(sum(v) for k in ('a')) -- p\n; select 6 /* z */ ; select 7\n-- q\n; select 8;";
            static IEnumerable<int> Columns(string line, bool end)
            {
                var columns = new SortedSet<int> { 1, Math.Max(1, line.Length / 2), line.Length + 1 };
                for (var c = 2; c <= line.Length; c++)
                {
                    if (!end && line[c - 1] == ' ' && line[c - 2] != ' ') columns.Add(c);
                    if (end && line[c - 2] == ';') columns.Add(c);
                    // After the space or tab that follows a `;`: that space then ended a moved line comment's line.
                    if (end && c > 2 && line[c - 2] is ' ' or '\t' && line[c - 3] == ';') columns.Add(c);
                }
                return columns;
            }
            static List<string> Code(string sql) => SqlFormatLexer.Tokenize(sql, SqlFormatDialect.BigQuery)
                .Where(t => !t.IsTrivia && !t.IsComment).Select(t => t.Text.ToUpperInvariant()).ToList();
            var sourceCode = Code(script);
            var lines = script.Split('\n');
            foreach (var eol in new[] { "\n", "\r\n" })
            {
                var sql = script.Replace("\n", eol, StringComparison.Ordinal);
                var failures = new List<string>();
                var runs = 0;
                var take = Sample(97);
                // A selection within one line that starts on the space after code (the `UNION ALL| SELECT b` class) always
                // runs, once, its verify setting alternating: a stride over every range reached none of the few that glue.
                var spaceStarts = new HashSet<(int, int)>();
                var spaceStartsRun = new HashSet<(int, int)>();
                var sameLineSpaceStarts = 0;
                for (var start = 1; start <= lines.Length; start++)
                for (var end = start; end <= Math.Min(lines.Length, start + 3); end++)
                foreach (var startColumn in Columns(lines[start - 1], end: false))
                foreach (var endColumn in Columns(lines[end - 1], end: true))
                {
                    if (end == start && endColumn <= startColumn) continue;
                    var range = new FormatSqlRange(start, startColumn, end, endColumn);
                    var line = lines[start - 1];
                    var onSpaceAfterCode = startColumn > 1 && startColumn <= line.Length && line[startColumn - 1] == ' ' && line[startColumn - 2] != ' ';
                    if (onSpaceAfterCode) spaceStarts.Add((start, startColumn));
                    var spaceVerify = end == start && onSpaceAfterCode ? sameLineSpaceStarts++ % 2 == 0 : (bool?)null;
                    foreach (var verify in new[] { true, false })
                    {
                        if (spaceVerify is bool only ? only != verify && !exhaustive : !take()) continue;
                        if (onSpaceAfterCode) spaceStartsRun.Add((start, startColumn));
                        runs++;
                        var r = service.Format(new FormatSqlArgs(sql, Dialect: Providers.BigQuery, Range: range,
                            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = verify }, WireJson)), null, CancellationToken.None);
                        var at = $"{start}:{startColumn}-{end}:{endColumn} verify={verify}";
                        if (r.Aborted) failures.Add($"{at} aborted: {r.AbortReason}");
                        else if (verify && !r.Report.Verified) failures.Add($"{at} unverified");
                        else if (Fallbacks(r).Length > 0) failures.Add($"{at} spans={Fallbacks(r)}");
                        else if (!verify && !Code(r.FormattedSql).SequenceEqual(sourceCode)) failures.Add($"{at} changed the code:\n{r.FormattedSql}");
                        else if (r.FormattedSql.Split('\n').Any(l => l.TrimEnd('\r').EndsWith(' ') || l.TrimEnd('\r').EndsWith('\t'))) failures.Add($"{at} left trailing whitespace:\n{r.FormattedSql}");
                    }
                }
                check(spaceStarts.Count > 0 && spaceStartsRun.SetEquals(spaceStarts),
                    $"The sampled selection sweep starts on every space after code in the script ({JsonSerializer.Serialize(eol)}, {spaceStartsRun.Count} of {spaceStarts.Count})");
                check(runs > 0 && failures.Count == 0,
                    $"Every selection over a valid script with comments beside its semicolons formats it without an abort, skipped span or changed code ({JsonSerializer.Serialize(eol)}, {failures.Count} of {runs} failed: {string.Join("; ", failures.Take(5))})");
            }
            foreach (var (sql, range, expected) in new (string, FormatSqlRange, string)[]
            {
                ("SELECT 1;\nSELECT 2 --x\n; SELECT 3 FROM t WHERE a = 1;\n", new FormatSqlRange(2, 1, 3, 20), "SELECT 1;\nSELECT 2;  -- x\nSELECT 3 FROM t WHERE a = 1;\n"),
                ("SELECT 1;\nSELECT 2 --x\n; SELECT 3 FROM t WHERE a = 1;\n", new FormatSqlRange(2, 1, 3, 2), "SELECT 1;\nSELECT 2;  -- x\nSELECT 3 FROM t WHERE a = 1;\n"),
                ("BEGIN\n  IF n > 0 THEN SELECT 'rows'; ELSE\n  SELECT 'none' --x\n; END IF; END;", new FormatSqlRange(3, 1, 4, 8), "  SELECT 'none';  -- x\nEND IF; END;"),
                ("SELECT a FROM t1 UNION ALL SELECT b FROM t2;\nSELECT 3;\n", new FormatSqlRange(1, 27, 1, 46), "SELECT a FROM t1 UNION ALL SELECT\n"),
                ("SELECT user_id FROM c;", new FormatSqlRange(1, 15, 1, 23), "SELECT user_id FROM c;"),
                // A range that ends after the space or tab past the `;`: that space no longer ends the comment's line.
                ("SELECT 1;\n  SELECT 2 --x\n  ; SELECT 3;\n", new FormatSqlRange(2, 1, 3, 5), "SELECT 1;\n  SELECT 2;  -- x\n  SELECT 3;\n"),
                ("SELECT 1;\n  SELECT 2 --x\n  ;\tSELECT 3;\n", new FormatSqlRange(2, 1, 3, 5), "SELECT 1;\n  SELECT 2;  -- x\n  SELECT 3;\n")
            })
            {
                foreach (var eol in new[] { "\n", "\r\n" })
                {
                    var r = Fmt(sql.Replace("\n", eol, StringComparison.Ordinal), range: range);
                    check(!r.Aborted && r.Report.Verified && Fallbacks(r).Length == 0 && r.FormattedSql.Replace("\r\n", "\n", StringComparison.Ordinal).Contains(expected, StringComparison.Ordinal),
                        $"Format Selection {range.StartLine}:{range.StartColumn}-{range.EndLine}:{range.EndColumn} keeps the code beside the range apart ({JsonSerializer.Serialize(eol)}, abort={r.AbortReason}, spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
                }
            }
            // With verification off nothing else notices the code after such a range joining its moved line comment, and the
            // sampled sweep reaches few of those ranges: these always run with it off.
            foreach (var range in new[] { new FormatSqlRange(1, 1, 3, 2), new FormatSqlRange(1, 1, 3, 3), new FormatSqlRange(2, 1, 3, 2), new FormatSqlRange(2, 1, 3, 3) })
            foreach (var eol in new[] { "\n", "\r\n" })
            {
                var sql = "select 1;\nselect 2 --x\n; select 3 from t where a = 1;\n".Replace("\n", eol, StringComparison.Ordinal);
                var r = service.Format(new FormatSqlArgs(sql, Dialect: Providers.BigQuery, Range: range,
                    Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = false }, WireJson)), null, CancellationToken.None);
                check(!r.Aborted && Code(r.FormattedSql).SequenceEqual(Code(sql)) && r.FormattedSql.Replace("\r\n", "\n", StringComparison.Ordinal).Contains("SELECT 2;  -- x\nselect 3 from t where a = 1;\n", StringComparison.Ordinal),
                    $"Format Selection {range.StartLine}:{range.StartColumn}-{range.EndLine}:{range.EndColumn} with verification off keeps the code after the range out of its moved line comment ({JsonSerializer.Serialize(eol)}, abort={r.AbortReason}, got:\n{r.FormattedSql})");
            }
            // With trimTrailingWhitespace off, the space the range ended on still goes: it separated the range from the code
            // after it, not ended a line.
            foreach (var eol in new[] { "\n", "\r\n" })
            {
                var r = service.Format(new FormatSqlArgs(("SELECT 1;\n  SELECT 2 --x\n  ; SELECT 3;\n").Replace("\n", eol, StringComparison.Ordinal), Dialect: Providers.BigQuery,
                    Range: new FormatSqlRange(2, 1, 3, 5),
                    Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = true, trimTrailingWhitespace = false }, WireJson)), null, CancellationToken.None);
                check(!r.Aborted && r.Report.Verified && r.FormattedSql.Replace("\r\n", "\n", StringComparison.Ordinal) == "SELECT 1;\n  SELECT 2;  -- x\n  SELECT 3;\n",
                    $"Format Selection that moves the code after it leaves no space at the end of the comment's line with trimTrailingWhitespace off ({JsonSerializer.Serialize(eol)}, abort={r.AbortReason}, got:\n{r.FormattedSql})");
            }
            // A statement the formatter cannot parse after that `;` moves onto the line below with the code after the range,
            // and is reported there.
            foreach (var eol in new[] { "\n", "\r\n" })
            {
                const string kept = "SELECT WITH DIFFERENTIAL_PRIVACY OPTIONS (epsilon = 1, privacy_unit_column = id) item FROM t;";
                var r = Fmt(("SELECT 1;\nSELECT 2 --x\n; " + kept + "\nSELECT 3;\n").Replace("\n", eol, StringComparison.Ordinal), range: new FormatSqlRange(2, 1, 3, 30));
                var spans = r.Report.SkippedSpans.Where(s => s.Kind == "parseError").ToList();
                check(!r.Aborted && r.Report.Verified && spans.Count == 1 && spans[0].StartLine == 3 && spans[0].FormattedStartLine == 3
                    && r.FormattedSql.Replace("\r\n", "\n", StringComparison.Ordinal) == "SELECT 1;\nSELECT 2;  -- x\n" + kept + "\nSELECT 3;\n",
                    $"A statement the formatter cannot parse after a selection's last `;` is reported on its new line ({JsonSerializer.Serialize(eol)}, spans={string.Join(",", spans.Select(s => $"{s.StartLine}@{s.FormattedStartLine}"))}, got:\n{r.FormattedSql})");
            }
            // T-SQL lays out a whole statement selected from the space after the previous one, which needs no `;`.
            var tsql = Fmt("SELECT 1 SELECT 2\n", range: new FormatSqlRange(1, 9, 1, 18), dialect: Providers.SqlServer);
            check(!tsql.Aborted && tsql.FormattedSql.StartsWith("SELECT 1 SELECT 2", StringComparison.Ordinal),
                $"A T-SQL selection that starts on the space after a statement keeps that space (got:\n{tsql.FormattedSql})");
        }
        // A selection cut inside a statement that ends just short of a statement the formatter cannot parse (before its `;`,
        // or inside its last token) took that statement into the laid-out part and also kept it as cut: it was reported
        // twice, once at the source lines it no longer has, so the warning counted two statements and Go to statement
        // landed on a valid one.
        foreach (var (sql, range) in new (string, FormatSqlRange)[]
        {
            ("SELECT a,\n  b FROM t;\nSELECT x FROM y WHERE z = 1;\nSELECT WITH DIFFERENTIAL_PRIVACY\n  OPTIONS (epsilon = 1, privacy_unit_column = id) item\nFROM gt;\nSELECT 3;\n", new FormatSqlRange(2, 3, 6, 8)),
            ("SELECT a,\n  b FROM t;\nSELECT x FROM y WHERE z = 1;\nSELECT WITH DIFFERENTIAL_PRIVACY\n  OPTIONS (epsilon = 1, privacy_unit_column = id) item\nFROM gt;\nSELECT 3;\n", new FormatSqlRange(2, 3, 6, 7)),
            ("SELECT a,\n  b FROM t;\nSELECT x FROM y WHERE z = 1;\nSELECT WITH DIFFERENTIAL_PRIVACY OPTIONS (epsilon = 1, privacy_unit_column = id) item FROM gt;\nSELECT 3;\n", new FormatSqlRange(2, 3, 4, 94))
        })
        {
            foreach (var eol in new[] { "\n", "\r\n" })
            {
                var r = Fmt(sql.Replace("\n", eol, StringComparison.Ordinal), range: range);
                var spans = r.Report.SkippedSpans.Where(s => s.Kind == "parseError").ToList();
                var outLines = r.FormattedSql.Replace("\r\n", "\n", StringComparison.Ordinal).Split('\n');
                check(!r.Aborted && spans.Count == 1 && spans[0].StartLine == 4 && spans[0].FormattedStartLine is int fl && fl <= outLines.Length
                    && outLines[fl - 1].StartsWith("SELECT WITH DIFFERENTIAL_PRIVACY", StringComparison.Ordinal),
                    $"A selection that stops inside an unparsed statement's end reports it once, where it was printed ({range.StartLine}:{range.StartColumn}-{range.EndLine}:{range.EndColumn}, {JsonSerializer.Serialize(eol)}, spans={string.Join(",", spans.Select(s => $"{s.StartLine}@{s.FormattedStartLine}"))}, got:\n{r.FormattedSql})");
            }
        }
        // A selection from inside a valid statement through the statements after it lays those out; the cut part stays
        // as written, with the partial-range conflict and no skipped span, under every parse-failure policy.
        foreach (var policy in new[] { "skipStatement", "abort", "casingOnly" })
        {
            const string sql = "select a, b, c\nfrom t\nwhere x = 1;\nselect d, e from u where f = 2;";
            var r = service.Format(new FormatSqlArgs(sql, Dialect: Providers.BigQuery, Range: new FormatSqlRange(2, 1, 4, 32),
                Behavior: JsonSerializer.SerializeToElement(new { parseFailurePolicy = policy, insertFinalNewline = false }, WireJson)), null, CancellationToken.None);
            check(!r.Aborted && r.FormattedSql == "select a, b, c\nfrom t\nwhere x = 1;\nSELECT\n    d,\n    e\nFROM u\nWHERE f = 2;" && Fallbacks(r).Length == 0
                    && r.Report.Conflicts.Any(c => c.Rule == "partialStatementRange"),
                $"Under parseFailurePolicy {policy} a selection from inside a valid statement lays out the statements after it (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
        }
        // A selection of part of a valid statement that does not parse on its own (`a, b, c` of a SELECT list, or its WHERE
        // line) was formatted as a script of its own: it warned that the formatter could not parse valid SQL. It now gets
        // the token pass and the partial-range conflict, as in T-SQL; a part that parses on its own still lays out.
        foreach (var (label, sql, range) in new (string, string, FormatSqlRange)[]
        {
            ("select-list items", "SELECT a, b, c\nFROM t\nWHERE x = 1;\nSELECT 2;", new FormatSqlRange(1, 8, 1, 15)),
            ("WHERE line", "SELECT a, b, c\nFROM t\nWHERE x = 1;\nSELECT 2;", new FormatSqlRange(3, 1, 3, 13)),
            ("FROM and WHERE lines", "select a, b, c\nfrom t\nwhere x = 1;\nselect 2;", new FormatSqlRange(2, 1, 3, 13)),
            ("items of a long script", RollupScript + ";\nSELECT a, b, c\nFROM t;", new FormatSqlRange(LineOf(RollupScript, "o.order_id,") , 1, LineOf(RollupScript, "o.amount,"), 12))
        })
        {
            var r = Fmt(sql, range: range);
            check(!r.Aborted && r.Report.Verified && Fallbacks(r).Length == 0 && r.Report.Conflicts.Any(c => c.Rule == "partialStatementRange"),
                $"Format Selection of {label} inside a valid statement reports no skipped span (spans={Fallbacks(r)}, conflicts={string.Join(",", r.Report.Conflicts.Select(c => c.Rule))}, got:\n{r.FormattedSql})");
        }
        {
            var r = Fmt("select a, b, c\nfrom t\nwhere x = 1;\nselect 2;", range: new FormatSqlRange(2, 1, 3, 13));
            check(r.FormattedSql.StartsWith("select a, b, c\nFROM t\nWHERE x = 1;", StringComparison.Ordinal),
                $"Format Selection of a partial range still cases its keywords (got:\n{r.FormattedSql})");
            var sub = Fmt("SELECT * FROM (select a,b from t) AS s;", range: new FormatSqlRange(1, 16, 1, 32));
            check(!sub.Aborted && Fallbacks(sub).Length == 0 && sub.FormattedSql.Contains("SELECT", StringComparison.Ordinal) && !sub.FormattedSql.Contains("select a,b", StringComparison.Ordinal),
                $"Format Selection of a subquery that parses on its own still lays it out (spans={Fallbacks(sub)}, got:\n{sub.FormattedSql})");
        }
        {
            const string tsql = "-- fmt: off\nSELECT   1,\n   2,\n   3;\n-- fmt: on\nGO\nselect 1\nGO\nselect a,\n  b\nfrom t\nwhere x fromm 3\n  and y = 2\nGO\n";
            var r = Fmt(tsql, range: new FormatSqlRange(9, 1, 13, 12), dialect: Providers.SqlServer);
            var spans = r.Report.SkippedSpans.Where(s => s.Kind == "parseError").ToList();
            check(!r.Aborted && spans.Count == 1 && spans[0].StartLine == 12 && spans[0].Reason.StartsWith("Line 12, column ", StringComparison.Ordinal),
                $"A T-SQL selection's parse error below a fmt: off region names document line 12 (spans={Fallbacks(r)})");
        }

        // 6. Formatting options and constructs that made valid statements fall back, abort, or lose their layout.
        bool Clean(FormatSqlResult r) => !r.Aborted && r.Report.Verified && r.Report.Idempotent && Fallbacks(r).Length == 0;

        // respectFirstBreak read the line break the formatter itself put after SELECT or VALUES as the source's first break,
        // so the next pass broke every list this pass kept on one line and the statement fell back.
        var firstBreak = new { colLayout = "respectFirstBreak", insertValuesLayout = "respectFirstBreak" };
        foreach (var (sql, expected) in new[]
        {
            ("SELECT a, b, c FROM t;", "SELECT\n    a, b, c\nFROM t;"),
            ("SELECT\n  a,\n  b, c\nFROM t;", "SELECT\n    a,\n    b,\n    c\nFROM t;"),
            ("INSERT INTO t (a, b) VALUES (1, 2), (3, 4);", "INSERT INTO t (a, b)\nVALUES\n    (1, 2), (3, 4);"),
            ("INSERT INTO t (a, b) VALUES (1, 2),\n  (3, 4);", "INSERT INTO t (a, b)\nVALUES\n    (1, 2),\n    (3, 4);")
        })
        {
            var r = Fmt(sql, firstBreak);
            check(Clean(r) && r.FormattedSql == expected,
                $"respectFirstBreak lays out a SELECT or VALUES list by its source's first break with no skipped span: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
        }

        // Casing Only: a selection that ends on the indentation before the next line got a line break added and aborted.
        foreach (var doc in new[] { "SELECT\n  t.*\nFROM t;\n", "select\n  t.*\nfrom t;\nselect 1;\n" })
        {
            var r = Fmt(doc, classes: new { layout = false, casing = true, normalize = false, rewrite = false }, range: new FormatSqlRange(1, 7, 2, 3));
            check(!r.Aborted && r.FormattedSql == doc,
                $"Casing Only over a selection that ends on the next line's indentation changes nothing and does not abort (abort={r.AbortReason}, got:\n{r.FormattedSql})");
        }

        // A selection that starts on an empty line deleted that line.
        foreach (var (sql, range, options, dialect) in new (string, FormatSqlRange, object?, string)[]
        {
            ("select 0;\n\nselect a, b from t;\nselect 1;\n", new FormatSqlRange(2, 1, 3, 20), null, Providers.BigQuery),
            ("select 0;\n\nselect a, b from t;\nselect 1;\n", new FormatSqlRange(2, 1, 3, 20), null, Providers.SqlServer),
            ("select 0;\n\n\n\nselect a, b from t;\nselect 1;\n", new FormatSqlRange(2, 1, 5, 20), new { maxBlankLines = 1 }, Providers.BigQuery)
        })
        {
            var r = Fmt(sql, options, range: range, dialect: dialect);
            check(!r.Aborted && r.FormattedSql == "select 0;\n\nSELECT\n    a,\n    b\nFROM t;\nselect 1;\n",
                $"A {dialect} selection that starts on an empty line keeps one blank line (got:\n{r.FormattedSql})");
        }

        // Under River, an own-line comment before AND or OR printed at column 0; it lines up with the keyword after it.
        foreach (var (sql, options, expected) in new (string, object, string)[]
        {
            ("SELECT a\nFROM t\nWHERE x = 1\n  -- exclude internal\n  AND y = 2;", new { clauseAlign = "river", commaPos = "leading" }, "SELECT a\n  FROM t\n WHERE x = 1\n   -- exclude internal\n   AND y = 2;"),
            ("SELECT a\nFROM t\nWHERE x = 1\n  -- one\n  OR y = 2;", new { clauseAlign = "river" }, "SELECT a\n  FROM t\n WHERE x = 1\n    -- one\n    OR y = 2;"),
            ("SELECT a, COUNT(*) AS n\nFROM t\nGROUP BY a\nHAVING n > 1\n  -- big\n  AND a > 0;", new { clauseAlign = "river", commaPos = "leading" }, "  SELECT a\n         , COUNT(*) AS n\n    FROM t\nGROUP BY a\n  HAVING n > 1\n     -- big\n     AND a > 0;"),
            ("SELECT a\nFROM t\nWHERE x = 1\n  -- exclude internal\n  AND y = 2;", new { clauseAlign = "riverIndent" }, "SELECT a\n  FROM t\n WHERE x = 1\n   -- exclude internal\n   AND y = 2;")
        })
        {
            var r = Fmt(sql, options);
            check(Clean(r) && r.FormattedSql == expected,
                $"Under {JsonSerializer.Serialize(options)} a comment before AND or OR lines up with it: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
        }

        // With leading commas, a line comment after an item's comma put the comma and the comment on a line of their own and
        // left the next item with no comma; the comment now stays beside the item it followed.
        foreach (var (sql, options, expected) in new (string, object, string)[]
        {
            ("SELECT\n  a,\n  b, -- PII\n  c AS d\nFROM t;", new { commaPos = "leading" }, "SELECT\n    a\n    , b  -- PII\n    , c AS d\nFROM t;"),
            ("SELECT\n  a, # hash\n  b\nFROM t;", new { commaPos = "leading" }, "SELECT\n    a  # hash\n    , b\nFROM t;"),
            ("SELECT a, b FROM t\nGROUP BY\n  a, -- g\n  b;", new { commaPos = "leading" }, "SELECT\n    a\n    , b\nFROM t\nGROUP BY\n    a  -- g\n    , b;"),
            ("CREATE TABLE t (\n  a INT64, -- first\n  b STRING\n);", new { commaPos = "leading" }, "CREATE TABLE t (\n    a   INT64  -- first\n    , b STRING\n);"),
            ("UPDATE t SET a = 1, -- e\n  b = 2 WHERE TRUE;", new { commaPos = "leading" }, "UPDATE t\nSET\n    a = 1  -- e\n    , b = 2\nWHERE TRUE;"),
            ("INSERT INTO t (a, -- c\n  b) VALUES (1, 2);", new { commaPos = "leading" }, "INSERT INTO t (\n    a  -- c\n    , b\n)\nVALUES (1, 2);"),
            ("SELECT\n  a AS x, -- one\n  b AS yy, -- two\n  c\nFROM t;", new { commaPos = "leading", alignAs = true }, "SELECT\n    a   AS x  -- one\n    , b AS yy  -- two\n    , c\nFROM t;"),
            ("SELECT\n  a, -- one\n  bb, -- two\n  c\nFROM t;", new { commaPos = "leading", alignTrailComments = true }, "SELECT\n    a     -- one\n    , bb  -- two\n    , c\nFROM t;"),
            ("SELECT * FROM a, -- note\nb;", new { clauseAlign = "river", commaPos = "leading" }, "SELECT *\n  FROM a  -- note\n       , b;")
        })
        {
            var r = Fmt(sql, options);
            check(Clean(r) && r.FormattedSql == expected,
                $"Under {JsonSerializer.Serialize(options)} a comment after a comma stays beside its item: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
        }

        // GRAPH_TABLE, an empty STRUCT<>, pipe set operations with a mode or column matching, and Dataform templates after
        // WHERE or on their own line before the `;` did not parse, or fell back.
        foreach (var (sql, expected) in new[]
        {
            ("SELECT * FROM GRAPH_TABLE(my_graph MATCH (n:Person) COLUMNS (n.name));", "SELECT\n    *\nFROM GRAPH_TABLE(my_graph MATCH (n:Person) COLUMNS (n.name));"),
            ("SELECT gt.name, gt.id\nFROM GRAPH_TABLE(\n  FinGraph\n  MATCH (p:Person)-[o:Owns]->(a:Account)\n  WHERE p.age > 30\n  COLUMNS (p.name AS name, a.id AS id)\n) AS gt\nJOIN t ON t.id = gt.id;",
                "SELECT\n    gt.name,\n    gt.id\nFROM GRAPH_TABLE(\n    FinGraph\n    MATCH (p:Person)-[o:Owns]->(a:Account)\n    WHERE p.age > 30\n    COLUMNS (p.name AS name, a.id AS id)\n) AS gt\nINNER JOIN t ON t.id = gt.id;"),
            ("select * from graph_table(g match (a)-[e]->{1,3}(b) return a.id, b.id) g2 where g2.x = 1;", "SELECT\n    *\nFROM GRAPH_TABLE(g match (a)-[e]->{1,3}(b) return a.id, b.id) g2\nWHERE g2.x = 1;"),
            ("SELECT STRUCT<>() AS s;", "SELECT STRUCT<>() AS s;"),
            ("SELECT STRUCT< >() AS s;", "SELECT STRUCT< >() AS s;"),
            ("SELECT a <> b, a<>b FROM t WHERE STRUCT<>() IS NOT NULL;", "SELECT\n    a <> b,\n    a <> b\nFROM t\nWHERE STRUCT<>() IS NOT NULL;"),
            ("FROM t\n|> LEFT UNION ALL CORRESPONDING (FROM u);", "FROM t\n|> LEFT UNION ALL CORRESPONDING (\n    FROM u\n);"),
            ("FROM t\n|> FULL OUTER UNION ALL BY NAME ON (a, b) (FROM u), (FROM v);", "FROM t\n|> FULL OUTER UNION ALL BY NAME ON (a, b) (\n    FROM u\n), (\n    FROM v\n);"),
            ("FROM t\n|> INNER INTERSECT DISTINCT STRICT CORRESPONDING BY (a, b) (SELECT a, b FROM u);", "FROM t\n|> INNER INTERSECT DISTINCT STRICT CORRESPONDING BY (a, b) (\n    SELECT\n        a,\n        b\n    FROM u\n);"),
            ("FROM t |> UNION ALL CORRESPONDING (FROM u) |> EXCEPT DISTINCT BY NAME (FROM w);", "FROM t\n|> UNION ALL CORRESPONDING (\n    FROM u\n)\n|> EXCEPT DISTINCT BY NAME (\n    FROM w\n);"),
            ("SELECT * FROM t\nWHERE x = 1 ${when(incremental(), `AND ts > (SELECT MAX(ts) FROM ${self()})`)}\nGROUP BY 1;", "SELECT\n    *\nFROM t\nWHERE x = 1 ${when(incremental(), `AND ts > (SELECT MAX(ts) FROM ${self()})`)}\nGROUP BY 1;"),
            ("SELECT * FROM t\nWHERE TRUE\n  ${when(incremental(), `AND ts > 1`)};", "SELECT\n    *\nFROM t\nWHERE TRUE\n${when(incremental(), `AND ts > 1`)};"),
            ("SELECT * FROM t\n${when(incremental(), `WHERE ts > 1`)};", "SELECT\n    *\nFROM t\n${when(incremental(), `WHERE ts > 1`)};"),
            ("SELECT * FROM t ${when(incremental(), `WHERE ts > 1`)};", "SELECT\n    *\nFROM t ${when(incremental(), `WHERE ts > 1`)};"),
            ("SELECT * FROM t WHERE a = ${when(incremental(), `1`, `2`)};", "SELECT\n    *\nFROM t\nWHERE a = ${when(incremental(), `1`, `2`)};"),
            ("SELECT * FROM t\n{% if x %}\nWHERE y\n{% endif %};", "SELECT\n    *\nFROM t\n{% if x %}\nWHERE y\n{% endif %};"),
            ("SELECT * FROM t\n{# note #};", "SELECT\n    *\nFROM t\n{# note #};")
        })
        {
            var r = Fmt(sql);
            check(Clean(r) && r.FormattedSql == expected,
                $"A GoogleSQL construct that used to fall back formats with no skipped span: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
            foreach (var (name, options, classes) in TrailingCommentProfiles)
            {
                var p = Fmt("SELECT 1;\n" + sql + "\nSELECT 2;", options, classes);
                check(Clean(p), $"A GoogleSQL construct that used to fall back formats under '{name}' with no skipped span: {sql} (spans={Fallbacks(p)}, got:\n{p.FormattedSql})");
            }
        }

        // With leading commas and commentStyle 'line', a block comment before a comma that carries a line comment made the
        // aligned layouts fall back; a block comment alone after a comma now moves beside its item as the line comment does.
        foreach (var (sql, options, expected) in new (string, object, string)[]
        {
            ("CREATE TABLE t (a INT64 /* x */, -- one\n  b STRING);", new { commaPos = "leading", commentStyle = "line" }, "CREATE TABLE t (\n    a   INT64 /* x */  -- one\n    , b STRING\n);"),
            ("SELECT a AS x /* q */, -- one\n  b AS y\nFROM t;", new { commaPos = "leading", commentStyle = "line", alignAs = true }, "SELECT\n    a   AS x /* q */  -- one\n    , b AS y\nFROM t;"),
            ("SELECT a, -- one\n  b /* x */, -- two\n  c\nFROM t;", new { commaPos = "leading", commentStyle = "line", alignTrailComments = true }, "SELECT\n    a            -- one\n    , b /* x */  -- two\n    , c\nFROM t;"),
            ("UPDATE t SET a = 1 /* x */, -- one\n  b = 2 WHERE TRUE;", new { commaPos = "leading", commentStyle = "line", alignEquals = true }, "UPDATE t\nSET\n    a   = 1 /* x */  -- one\n    , b = 2\nWHERE TRUE;"),
            ("CREATE TABLE t (a INT64) OPTIONS (description = 'x' /* x */, -- one\n  labels = []);", new { commaPos = "leading", commentStyle = "line", alignEquals = true }, "CREATE TABLE t (\n    a INT64\n)\nOPTIONS (\n    description = 'x' /* x */  -- one\n    , labels    = []\n);"),
            ("SELECT a, /* blk */\n  b, -- PII\n  c\nFROM t;", new { commaPos = "leading", commentStyle = "line" }, "SELECT\n    a  -- blk\n    , b  -- PII\n    , c\nFROM t;"),
            ("SELECT a, /* blk */\n  b\nFROM t;", new { commaPos = "leading" }, "SELECT\n    a\n    , /* blk */\n    b\nFROM t;")
        })
        {
            var r = Fmt(sql, options);
            check(Clean(r) && r.FormattedSql == expected,
                $"Under {JsonSerializer.Serialize(options)} a block comment beside a comma keeps the layout: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
        }

        // A selection's blank lines count those just above and below it toward maxBlankLines, a blank line of spaces or tabs
        // included; one that starts on a blank line takes the indent of its first line of code, not of that blank line.
        foreach (var (sql, range, options, dialect, expected) in new (string, FormatSqlRange, object?, string, string)[]
        {
            ("select 0;\n\n\nselect a, b from t;\n", new FormatSqlRange(3, 1, 4, 20), new { maxBlankLines = 1 }, Providers.BigQuery, "select 0;\n\nSELECT\n    a,\n    b\nFROM t;\n"),
            ("select a, b from t;\n\n\nselect 1;\n", new FormatSqlRange(1, 1, 3, 1), new { maxBlankLines = 1 }, Providers.BigQuery, "SELECT\n    a,\n    b\nFROM t;\n\nselect 1;\n"),
            ("select a, b from t;\n\n\t\n\nselect a, b from t;\n", new FormatSqlRange(2, 1, 5, 20), new { maxBlankLines = 2 }, Providers.BigQuery, "select a, b from t;\n\n\nSELECT\n    a,\n    b\nFROM t;\n"),
            ("\n\nselect a, b from t;\nselect 1;\n", new FormatSqlRange(2, 1, 3, 20), null, Providers.BigQuery, "\nSELECT\n    a,\n    b\nFROM t;\nselect 1;\n"),
            ("select 0;\n\n\nselect 1;\n", new FormatSqlRange(2, 1, 4, 1), new { maxBlankLines = 0 }, Providers.BigQuery, "select 0;\nselect 1;\n"),
            ("select 0;\n\n\nselect 1;\n", new FormatSqlRange(2, 1, 3, 1), new { maxBlankLines = 1 }, Providers.BigQuery, "select 0;\n\nselect 1;\n"),
            ("insert into t (a) values (1);\n\n\nselect a from t;\n\n\n\n", new FormatSqlRange(6, 1, 8, 1), new { maxBlankLines = 1 }, Providers.BigQuery, "insert into t (a) values (1);\n\n\nselect a from t;\n\n"),
            ("BEGIN\n  select 0;\n\n  select a, b from t;\nEND;\n", new FormatSqlRange(3, 1, 4, 22), null, Providers.BigQuery, "BEGIN\n  select 0;\n\n  SELECT\n      a,\n      b\n  FROM t;\nEND;\n"),
            ("create procedure p as\nbegin\n  select 0;\n\n  select a, b from t;\nend\n", new FormatSqlRange(4, 1, 5, 22), null, Providers.SqlServer, "create procedure p as\nbegin\n  select 0;\n\n  SELECT\n      a,\n      b\n  FROM t;\nend\n"),
            ("select 0;\n\t\nselect a, b from t;\nselect 1;\n", new FormatSqlRange(2, 1, 3, 20), null, Providers.BigQuery, "select 0;\n\nSELECT\n    a,\n    b\nFROM t;\nselect 1;\n")
        })
        {
            var r = Fmt(sql, options, range: range, dialect: dialect);
            check(!r.Aborted && r.FormattedSql == expected,
                $"A {dialect} selection at {range.StartLine}:{range.StartColumn}-{range.EndLine}:{range.EndColumn} keeps the blank lines and indent around it: {JsonSerializer.Serialize(sql)} (got {JsonSerializer.Serialize(r.FormattedSql)})");
        }

        // A Dataform template glued to a name stays part of it, one between an expression and its operand stays an
        // operand, templates beside one another keep the space between them or its absence, and one after a keyword that
        // still needs its operand (AT TIME ZONE, ROWS, INTERVAL 1, ADD COLUMN) is that operand.
        foreach (var (sql, expected) in new[]
        {
            ("SELECT revenue_${currency} AS rev FROM t;", "SELECT\n    revenue_${currency} AS rev\nFROM t;"),
            ("SELECT * FROM ds.events_${env} e;", "SELECT\n    *\nFROM ds.events_${env} e;"),
            ("SELECT * FROM ${a}_${b};", "SELECT\n    *\nFROM ${a}_${b};"),
            ("SELECT * FROM ${ref('a')}${suffix};", "SELECT\n    *\nFROM ${ref('a')}${suffix};"),
            ("SELECT {{ a }}${b} FROM t;", "SELECT\n    {{ a }}${b}\nFROM t;"),
            ("SELECT 1 FROM t WHERE x = 1\n${when(a, `AND b = 1`)} ${when(c, `OR d = 2`)}\n;", "SELECT\n    1\nFROM t\nWHERE x = 1\n${when(a, `AND b = 1`)} ${when(c, `OR d = 2`)}\n;"),
            ("SELECT 1 FROM t\n{% if a %}{% endif %} {% if b %}{% endif %}\n;", "SELECT\n    1\nFROM t\n{% if a %}{% endif %} {% if b %}{% endif %}\n;"),
            ("SELECT * FROM t WHERE x = 1 ${a}${b} AND y = 2;", "SELECT\n    *\nFROM t\nWHERE x = 1 ${a}${b} AND\n    y = 2;"),
            ("SELECT * FROM t WHERE x = 1 {% if a %}${b}{% endif %}\nGROUP BY 1;", "SELECT\n    *\nFROM t\nWHERE x = 1 {% if a %}${b}{% endif %}\nGROUP BY 1;"),
            ("SELECT * FROM t WHERE x = 1 ${m} OR y = 2;", "SELECT\n    *\nFROM t\nWHERE x = 1 ${m} OR\n    y = 2;"),
            ("SELECT EXTRACT(HOUR FROM ts AT TIME ZONE ${tz}) FROM t;", "SELECT\n    EXTRACT(HOUR FROM ts AT TIME ZONE ${tz})\nFROM t;"),
            ("SELECT SUM(x) OVER (ORDER BY d ROWS ${n} PRECEDING) FROM t;", "SELECT\n    SUM(x) OVER (ORDER BY d ROWS ${n} PRECEDING)\nFROM t;"),
            ("WITH RECURSIVE ${name} AS (SELECT 1) SELECT * FROM ${name};", "WITH RECURSIVE ${name} AS (\n    SELECT\n        1\n)\nSELECT\n    *\nFROM ${name};"),
            ("SELECT AS STRUCT ${cols} FROM t;", "SELECT AS STRUCT\n    ${cols}\nFROM t;"),
            ("SELECT DATE_ADD(d, INTERVAL 1 ${unit}) FROM t;", "SELECT\n    DATE_ADD(d, INTERVAL 1 ${unit})\nFROM t;"),
            ("alter table t add column ${col} string;", "ALTER TABLE t ADD COLUMN ${col} STRING;")
        })
        {
            var r = Fmt(sql);
            check(Clean(r) && r.FormattedSql == expected,
                $"A Dataform template keeps its place in the SQL: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
        }
        {
            var r = Fmt("SELECT a ${op} b FROM t;");
            check(!r.Aborted && !r.FormattedSql.Contains(" AS b", StringComparison.Ordinal),
                $"A Dataform template between an expression and its operand does not turn the operand into an alias (got:\n{r.FormattedSql})");
            r = Fmt("SELECT a, b ${extra}, c FROM t;", new { commaPos = "leading" });
            check(Clean(r) && r.FormattedSql == "SELECT\n    a\n    , b ${extra}\n    , c\nFROM t;",
                $"With leading commas a Dataform template before a comma stays with its item (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
            r = Fmt("SELECT * FROM t WHERE x = 1 AND y = 2 AND zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz = 3;", new { boolPos = "after" });
            check(Clean(r) && r.FormattedSql == "SELECT\n    *\nFROM t\nWHERE x = 1 AND\n    y = 2 AND\n    zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz = 3;",
                $"Under boolPos 'after' the operand after an operator that ends its line is indented (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
        }

        // A clause word after a `.` in GRAPH_TABLE (a.filter, a.next) is a property, not a clause; a comment before a
        // GRAPH_TABLE or UNNEST `(` keeps its space; a comment between a pipe set operation's words keeps the rest
        // indented; a set operation's column list breaks one column per line when a comment ends a line in it or it is long.
        foreach (var (sql, expected) in new[]
        {
            ("select * from graph_table(g match (a) where a.filter = 1 and a.next > 2 return a.offset as o, a.limit order by a.order limit 5);",
                "SELECT\n    *\nFROM GRAPH_TABLE(\n    g\n    match (a)\n    where a.filter = 1 and a.next > 2\n    return a.offset as o, a.limit\n    order by a.order\n    limit 5\n);"),
            ("SELECT * FROM GRAPH_TABLE /* c */ (g MATCH (n) COLUMNS (n.id));", "SELECT\n    *\nFROM GRAPH_TABLE /* c */ (g MATCH (n) COLUMNS (n.id));"),
            ("SELECT * FROM UNNEST /* c */ ([1, 2]);", "SELECT\n    *\nFROM UNNEST /* c */ ([1, 2]);"),
            ("FROM t\n|> LEFT -- x\n UNION ALL CORRESPONDING (FROM u);", "FROM t\n|> LEFT  -- x\n    UNION ALL CORRESPONDING (\n    FROM u\n);"),
            ("FROM t\n|> UNION ALL BY NAME ON (a, -- c\n b) (FROM u);", "FROM t\n|> UNION ALL BY NAME ON (\n    a,  -- c\n    b\n) (\n    FROM u\n);"),
            ("FROM t\n|> UNION ALL BY NAME ON (aaaaaaaaaaaaaaaa, bbbbbbbbbbbbbbbbbbbbbb, cccccccccccccccccccccc, ddddddddddddddddddd, eeeeeeeeeeeeee) (FROM u);",
                "FROM t\n|> UNION ALL BY NAME ON (\n    aaaaaaaaaaaaaaaa,\n    bbbbbbbbbbbbbbbbbbbbbb,\n    cccccccccccccccccccccc,\n    ddddddddddddddddddd,\n    eeeeeeeeeeeeee\n) (\n    FROM u\n);"),
            ("SELECT a FROM t1 UNION ALL CORRESPONDING BY (a,b) SELECT a FROM t2;", "SELECT\n    a\nFROM t1\n\nUNION ALL CORRESPONDING BY (a, b)\n\nSELECT\n    a\nFROM t2;")
        })
        {
            var r = Fmt(sql);
            check(Clean(r) && r.FormattedSql == expected,
                $"A GRAPH_TABLE, UNNEST or set operation keeps its layout: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
        }

        // Round-two cases: glued templates stay glued wherever they print, a template block glued to an expression template
        // stays part of the expression, an INTERVAL count of any form keeps its date-part template, a keyword used as a
        // name (`value`, `s.struct`) completes an expression, and a comment glued to a template keeps it a block.
        foreach (var (sql, options, expected) in new (string, object?, string)[]
        {
            ("SELECT a\nFROM t\nWHERE b = 1\n${a}${b}\nGROUP BY a", null, "SELECT\n    a\nFROM t\nWHERE b = 1\n${a}${b}\nGROUP BY a"),
            ("SELECT a\nFROM t\nWHERE b = 1\n${a}${b}", null, "SELECT\n    a\nFROM t\nWHERE b = 1\n${a}${b}"),
            ("SELECT a\nFROM t\nWHERE b = 1\n${a}${b}\nGROUP BY a", new { clauseAlign = "river" }, "  SELECT a\n    FROM t\n   WHERE b = 1\n${a}${b}\nGROUP BY a"),
            ("SELECT a ${x}${y} FROM t", null, "SELECT\n    a ${x}${y}\nFROM t"),
            ("SELECT a ${x}{{ y }} FROM t", null, "SELECT\n    a ${x}{{ y }}\nFROM t"),
            ("SELECT TIMESTAMP_ADD(ts, INTERVAL lookback_days ${unit}) FROM t", null, "SELECT\n    TIMESTAMP_ADD(ts, INTERVAL lookback_days ${unit})\nFROM t"),
            ("SELECT TIMESTAMP_ADD(ts, INTERVAL (1 + 2) ${unit}) FROM t", null, "SELECT\n    TIMESTAMP_ADD(ts, INTERVAL (1 + 2) ${unit})\nFROM t"),
            ("SELECT DATE_SUB(a, INTERVAL /* n */ 1 ${x}) FROM t", null, "SELECT\n    DATE_SUB(a, INTERVAL /* n */ 1 ${x})\nFROM t"),
            ("SELECT a FROM t WHERE value ${y}", null, "SELECT\n    a\nFROM t\nWHERE value ${y}"),
            ("SELECT a FROM t WHERE s.struct ${y}", null, "SELECT\n    a\nFROM t\nWHERE s.struct ${y}"),
            ("SELECT a FROM t WHERE b = 1 /* c */${b};", null, "SELECT\n    a\nFROM t\nWHERE b = 1 /* c */ ${b};"),
            ("SELECT f{# c #}(1) FROM t;", new { fnParenSpace = "none" }, "SELECT\n    f {# c #}(1)\nFROM t;"),
            ("SELECT * FROM GRAPH_TABLE(g MATCH (a) WHERE a./* c */filter = 1 COLUMNS (a.id));", null, "SELECT\n    *\nFROM GRAPH_TABLE(g MATCH (a) WHERE a. /* c */ filter = 1 COLUMNS (a.id));"),
            ("SELECT * FROM t WHERE a = 1 AND\n  b = 2 -- x\n  AND c = 3;", new { boolPos = "after" }, "SELECT\n    *\nFROM t\nWHERE a = 1 AND\n    b = 2  -- x\n    AND c = 3;"),
            ("SELECT * FROM t WHERE a = 1\n  -- x\n  AND b = 2;", new { boolPos = "after" }, "SELECT\n    *\nFROM t\nWHERE a = 1\n    -- x\n    AND b = 2;"),
            ("FROM t\n|> UNION ALL BY NAME ON (a, b\n  -- c\n) (FROM u);", null, "FROM t\n|> UNION ALL BY NAME ON (\n    a,\n    b\n    -- c\n) (\n    FROM u\n);")
        })
        {
            var r = Fmt(sql, options);
            check(Clean(r) && r.FormattedSql == expected,
                $"Under {JsonSerializer.Serialize(options)} a template, comment or condition keeps its place: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
        }

        // A selection of blank lines that ends inside the next line's indent keeps that indent, one that starts on a blank
        // line below a comment line takes the code's indent, and one that starts inside a line of spaces counts that line.
        foreach (var (sql, range, options, expected) in new (string, FormatSqlRange, object?, string)[]
        {
            ("BEGIN\n    SELECT 1;\n\n\n    select a from t;\nEND;", new FormatSqlRange(3, 1, 5, 3), new { maxBlankLines = 0 }, "BEGIN\n    SELECT 1;\n    select a from t;\nEND;"),
            ("BEGIN\n    SELECT 1;\n\n        -- odd comment indent\n    select a from t;\nEND;", new FormatSqlRange(3, 1, 6, 1), new { maxBlankLines = 1 }, "BEGIN\n    SELECT 1;\n\n    -- odd comment indent\n    SELECT\n        a\n    FROM t;\nEND;"),
            ("SELECT 1;\n  \n\n\n\nselect a from t;", new FormatSqlRange(2, 2, 6, 1), new { maxBlankLines = 1 }, "SELECT 1;\n \nselect a from t;")
        })
        {
            var r = Fmt(sql, options, range: range);
            check(!r.Aborted && r.Report.Verified && r.FormattedSql == expected,
                $"A selection at {range.StartLine}:{range.StartColumn}-{range.EndLine}:{range.EndColumn} keeps the indent and blank lines around it: {JsonSerializer.Serialize(sql)} (abort={r.AbortReason}, got {JsonSerializer.Serialize(r.FormattedSql)})");
        }

        // Round-three cases: an INTERVAL count of any form keeps its date-part template, a template before AS, DESC, `]`,
        // DEFAULT or ELSEIF adds SQL of its own, an alias named `value` completes an expression, a `{{ }}` glued to a
        // `${}` block is part of it, and a block comment that does not end its line keeps a trailing AND under boolPos 'after'.
        foreach (var (sql, options, expected) in new (string, object?, string)[]
        {
            ("SELECT DATE_ADD(d, INTERVAL 1 + 2 ${unit}) FROM t", null, "SELECT\n    DATE_ADD(d, INTERVAL 1 + 2 ${unit})\nFROM t"),
            ("SELECT DATE_ADD(d, INTERVAL a[OFFSET(0)] ${unit}) FROM t", null, "SELECT\n    DATE_ADD(d, INTERVAL a[OFFSET(0)] ${unit})\nFROM t"),
            ("SELECT DATE_ADD(d, INTERVAL 1 /* c */ ${unit}) FROM t", null, "SELECT\n    DATE_ADD(d, INTERVAL 1 /* c */ ${unit})\nFROM t"),
            ("SELECT DATE_ADD(d, INTERVAL 1 -- c\n ${unit}) FROM t", null, "SELECT\n    DATE_ADD(\n        d,\n        INTERVAL 1  -- c\n        ${unit}\n    )\nFROM t"),
            ("SELECT a FROM t WHERE d > CURRENT_DATE() - INTERVAL 1 DAY ${when(x, \"AND b\")}", null, "SELECT\n    a\nFROM t\nWHERE d > CURRENT_DATE() - INTERVAL 1 DAY ${when(x, \"AND b\")}"),
            ("SELECT a ${x} AS b FROM t", null, "SELECT\n    a ${x} AS b\nFROM t"),
            ("DECLARE x ${type} DEFAULT 1;", null, "DECLARE x ${type} DEFAULT 1;"),
            ("SELECT 1 AS value ${x};", null, "SELECT 1 AS value ${x};"),
            ("SELECT a FROM t WHERE TRUE ${a}{{ b }} AND c", null, "SELECT\n    a\nFROM t\nWHERE TRUE ${a}{{ b }} AND\n    c"),
            ("SELECT * FROM t WHERE a = 1 AND\n  b = 2 /* x */\n  AND c = 3;", new { boolPos = "after" }, "SELECT\n    *\nFROM t\nWHERE a = 1 AND\n    b = 2 /* x */ AND\n    c = 3;")
        })
        {
            var r = Fmt(sql, options);
            check(Clean(r) && r.FormattedSql == expected,
                $"Under {JsonSerializer.Serialize(options)} a template or condition keeps its place: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
        }

        // A selection that starts within the spaces of a blank line keeps the line break that ends them, and one of only
        // blank lines after code keeps the next line's indent and counts the blank lines below it.
        foreach (var (sql, range, options, expected) in new (string, FormatSqlRange, object?, string)[]
        {
            ("SELECT 1;\n\n  \nselect a from t;", new FormatSqlRange(3, 3, 4, 17), null, "SELECT 1;\n\n  \nSELECT\n    a\nFROM t;"),
            ("BEGIN\n  SELECT 1;\n\n      \n  select a from t;\nEND;", new FormatSqlRange(4, 7, 5, 3), null, "BEGIN\n  SELECT 1;\n\n      \n  select a from t;\nEND;"),
            ("BEGIN\n    SELECT 1;\n\n\n    select a from t;\nEND;", new FormatSqlRange(2, 14, 5, 3), new { maxBlankLines = 1 }, "BEGIN\n    SELECT 1;\n\n    select a from t;\nEND;"),
            ("SELECT 1;\n  \n\n    ", new FormatSqlRange(2, 2, 4, 5), null, "SELECT 1;\n \n")
        })
        {
            var r = Fmt(sql, options, range: range);
            check(!r.Aborted && r.Report.Verified && r.FormattedSql == expected,
                $"A selection at {range.StartLine}:{range.StartColumn}-{range.EndLine}:{range.EndColumn} keeps the line breaks around it: {JsonSerializer.Serialize(sql)} (abort={r.AbortReason}, got {JsonSerializer.Serialize(r.FormattedSql)})");
        }

        // Round-four cases: an INTERVAL count that is a call or a CASE keeps its date-part template (no `AS AS`), quotes
        // and comments in earlier code do not read as an INTERVAL, two values in a row end a count, a template after an
        // alias before FROM adds SQL of its own, and a run of `{{ }}` after a `${}` block stays with it.
        foreach (var (sql, expected) in new (string, string)[]
        {
            ("SELECT CURRENT_DATE() - INTERVAL IF(a, 1, 7) ${unit} AS x FROM t", "SELECT\n    CURRENT_DATE() - INTERVAL IF(a, 1, 7) ${unit} AS x\nFROM t"),
            ("SELECT CURRENT_DATE() - INTERVAL CASE WHEN a THEN 1 ELSE 7 END ${unit} AS x FROM t", "SELECT\n    CURRENT_DATE() - INTERVAL CASE WHEN a THEN 1 ELSE 7 END ${unit} AS x\nFROM t"),
            ("SELECT DATE_ADD(d, INTERVAL IF(a, 1, 7) ${unit}) AS y FROM t", "SELECT\n    DATE_ADD(d, INTERVAL IF(a, 1, 7) ${unit}) AS y\nFROM t"),
            ("SELECT * FROM t\nWHERE kind = 'interval' OR note = 'it\\'s late'\n${when(incremental(), `AND d > 1`)}", "SELECT\n    *\nFROM t\nWHERE kind = 'interval'\n    OR note = 'it\\'s late'\n${when(incremental(), `AND d > 1`)}"),
            ("SELECT * FROM t\nWHERE a = 1 /* don't */ -- keep INTERVAL 30 days\n${when(incremental(), `AND d > 1`)}", "SELECT\n    *\nFROM t\nWHERE a = 1 /* don't */  -- keep INTERVAL 30 days\n${when(incremental(), `AND d > 1`)}"),
            ("SELECT * FROM t WHERE d >= CURRENT_DATE() - INTERVAL 1 ${unit}\n${when(incremental(), `AND d > 1`)}", "SELECT\n    *\nFROM t\nWHERE d >= CURRENT_DATE() - INTERVAL 1 ${unit}\n${when(incremental(), `AND d > 1`)}"),
            ("SELECT\n  id,\n  name AS n ${when(withEmail, `, email`)}\nFROM t", "SELECT\n    id,\n    name AS n ${when(withEmail, `, email`)}\nFROM t"),
            ("SELECT * FROM t WHERE TRUE ${when(incremental(), `AND d > 1`)}{{ a }}{{ b }}", "SELECT\n    *\nFROM t\nWHERE TRUE ${when(incremental(), `AND d > 1`)}{{ a }}{{ b }}"),
            ("SELECT ${cols} FROM t", "SELECT\n    ${cols}\nFROM t"),
            ("SELECT DATE_ADD(d, INTERVAL t.end ${unit}) FROM t", "SELECT\n    DATE_ADD(d, INTERVAL t.end ${unit})\nFROM t")
        })
        {
            var r = Fmt(sql, null);
            check(Clean(r) && r.FormattedSql == expected,
                $"A Dataform template keeps its place: {sql} (spans={Fallbacks(r)}, got:\n{r.FormattedSql})");
        }
    }
}
