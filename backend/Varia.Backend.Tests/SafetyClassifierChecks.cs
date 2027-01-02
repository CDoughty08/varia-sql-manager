using System.Text.Json;
using System.Text.Json.Nodes;
using Google.Apis.Auth.OAuth2;
using Varia.Backend.BigQuery;
using Varia.Backend.Language;
using Varia.Backend.Protocol;

namespace Varia.Backend.Tests;

internal static class SafetyClassifierChecks
{
    public const string Argument = "--safety-classifier-checks";

    private static readonly JsonSerializerOptions WireJson = new(JsonSerializerDefaults.Web);

    public static async Task RunAsync(Action<bool, string> check)
    {
        await TsqlClassificationAsync(check);
        BigQueryClassification(check);
        await SqlServerReadOnlyEnforcementAsync(check);
        BigQueryReadOnlyScriptInspection(check);
        await RpcAndBigQueryFakeExecutionChecksAsync(check);
        await AdversarialRegressionChecksAsync(check);
    }

    private static async Task TsqlClassificationAsync(Action<bool, string> check)
    {
        foreach (var (sql, label) in new[]
        {
            ("CREATE TABLE dbo.t (id int)", "CREATE TABLE"),
            ("ALTER TABLE t ADD c int", "ALTER TABLE ADD"),
            ("ALTER TABLE t DROP COLUMN c", "ALTER TABLE DROP COLUMN"),
            ("ALTER TABLE t DROP CONSTRAINT c", "ALTER TABLE DROP CONSTRAINT"),
            ("ALTER TABLE t NOCHECK CONSTRAINT ALL", "ALTER TABLE NOCHECK CONSTRAINT"),
            ("ALTER TABLE t WITH NOCHECK CHECK CONSTRAINT c", "ALTER TABLE CHECK CONSTRAINT"),
            ("ALTER TABLE t DISABLE TRIGGER ALL", "ALTER TABLE DISABLE TRIGGER"),
            ("ALTER TABLE t ENABLE TRIGGER tr", "ALTER TABLE ENABLE TRIGGER"),
            ("ALTER TABLE t SWITCH TO u", "ALTER TABLE SWITCH TO"),
            ("ALTER LOGIN [disable] ENABLE", "ALTER LOGIN ENABLE"),
            ("ALTER LOGIN l DISABLE", "ALTER LOGIN DISABLE"),
            ("CREATE COLUMNSTORE INDEX i ON t (c)", "CREATE COLUMNSTORE INDEX"),
            ("CREATE CLUSTERED COLUMNSTORE INDEX i ON t", "CREATE CLUSTERED COLUMNSTORE INDEX"),
            ("WAITFOR DELAY '00:00:05'", "WAITFOR DELAY"),
            ("WAITFOR TIME '17:00:00'", "WAITFOR TIME"),
            ("WRITETEXT dbo.t.c @ptr 'text'", "WRITETEXT"),
            ("READTEXT dbo.t.c @ptr 0 10", "READTEXT"),
            ("UPDATETEXT dbo.t.c @ptr 0 1 'new'", "UPDATETEXT"),
            ("SET CONTEXT_INFO 0x01", "SET CONTEXT_INFO"),
            ("SET IDENTITY_INSERT t ON", "SET IDENTITY_INSERT"),
            ("UPDATE STATISTICS dbo.t", "UPDATE STATISTICS"),
            ("BEGIN TRANSACTION", "BEGIN TRANSACTION"),
            ("SET FIPS_FLAGGER 'ENTRY'", "SET FIPS_FLAGGER"),
            ("BULK INSERT dbo.t FROM 'rows.csv'", "BULK INSERT"),
            ("ALTER INDEX ix ON dbo.t REBUILD", "ALTER INDEX"),
            ("ENABLE TRIGGER tr ON dbo.t", "ENABLE TRIGGER"),
            ("DISABLE TRIGGER tr ON dbo.t", "DISABLE TRIGGER"),
            ("CREATE XML SCHEMA COLLECTION x AS N'<x/>'", "CREATE XML SCHEMA COLLECTION"),
            ("DROP FULLTEXT INDEX ON dbo.t", "DROP FULLTEXT INDEX")
        })
        {
            var result = await StatementSafetyClassifier.ClassifyAsync(
                new ClassifySafetyArgs(sql, Dialect: Providers.SqlServer), CancellationToken.None);
            check(!result.HasSyntaxErrors && !result.ReadOnlySafe && result.Statements is [{ ReadOnlyAllowed: false } blocked]
                && blocked.Kind == label && blocked.ReadOnlyReason == $"{label} is not allowed in Read-Only mode.",
                $"Read-Only names {label} as SQL words without quoting user input");
        }

        foreach (var sql in new[] { "SELECT NEXT VALUE FOR dbo.seq", "SELECT * FROM OPENROWSET('SQLNCLI', 'Server=x;', 'SELECT 1')" })
        {
            var local = await StatementSafetyClassifier.ClassifyAsync(
                new ClassifySafetyArgs(sql, Dialect: Providers.SqlServer), CancellationToken.None);
            var cross = await new MultiQuery.ReadOnlySqlValidator().ValidateTSqlAsync(sql, 1, CancellationToken.None);
            check(local.Statements is [{ ReadOnlyAllowed: false, ReadOnlyReason: { } reason }]
                && reason.EndsWith("in Read-Only mode.", StringComparison.Ordinal)
                && cross is [var violation] && violation.Message.EndsWith("in cross-engine read-only mode.", StringComparison.Ordinal),
                $"Read-Only names the correct query mode for {sql}");
        }

        // Pure read-only + safe session SETs.
        var ro = await StatementSafetyClassifier.ClassifyAsync(
            new ClassifySafetyArgs(
                """
                SET NOCOUNT ON;
                SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
                SET STATISTICS IO ON;
                WITH cte AS (SELECT 1 AS Id)
                SELECT * FROM cte;
                """,
                Dialect: Providers.SqlServer),
            CancellationToken.None);
        check(!ro.HasSyntaxErrors && ro.ReadOnlySafe && ro.Statements.Count == 4
            && ro.Statements.All(s => s.Category == "readOnly" && s.ReadOnlyAllowed),
            "tsql readOnly + safe SET options classify as readOnly and ReadOnlySafe");

        // DML scoped vs unscoped (including tautological WHERE and MERGE WHEN NOT MATCHED BY SOURCE THEN DELETE).
        var dml = await StatementSafetyClassifier.ClassifyAsync(
            new ClassifySafetyArgs(
                """
                DELETE FROM dbo.Orders WHERE Id = 42;
                UPDATE dbo.Orders SET State = 2 WHERE Id = 1;
                INSERT INTO dbo.Orders (Id) VALUES (3);
                DELETE FROM dbo.Orders;
                UPDATE dbo.Orders SET State = 0 WHERE 1 = 1;
                DELETE FROM dbo.Orders WHERE Id = 5 OR 1 = 1;
                MERGE INTO dbo.Target AS t USING dbo.Source AS s ON t.Id = s.Id
                WHEN MATCHED THEN UPDATE SET t.Name = s.Name
                WHEN NOT MATCHED BY SOURCE THEN DELETE;
                """,
                Dialect: Providers.SqlServer),
            CancellationToken.None);
        check(dml.Statements.Count == 7
            && dml.Statements[0].Category == "dmlScoped"
            && dml.Statements[1].Category == "dmlScoped"
            && dml.Statements[2].Category == "dmlScoped"
            && dml.Statements[3].Category == "dmlUnscoped"
            && dml.Statements[4].Category == "dmlUnscoped"
            && dml.Statements[5].Category == "dmlUnscoped"
            && dml.Statements[6].Category == "dmlUnscoped",
            "tsql DML distinguishes scoped vs unscoped/tautological WHERE and MERGE source-delete");

        // Destructive DDL + dynamic SQL + otherWrite.
        var ddl = await StatementSafetyClassifier.ClassifyAsync(
            new ClassifySafetyArgs(
                """
                DROP TABLE dbo.OldOrders;
                TRUNCATE TABLE dbo.AuditLog;
                ALTER TABLE dbo.Orders DROP COLUMN LegacyNote;
                ALTER TABLE dbo.Orders SWITCH TO dbo.Archive;
                ALTER DATABASE AppDb SET SINGLE_USER;
                RESTORE DATABASE AppDb FROM DISK = 'x.bak';
                DBCC CHECKDB ('AppDb');
                SHUTDOWN;
                KILL 51;
                SELECT * INTO dbo.BackupOrders FROM dbo.Orders;
                EXEC('SELECT 1');
                EXEC sp_executesql N'SELECT 1';
                SELECT * FROM OPENROWSET('SQLNCLI', 'Server=x;', 'SELECT 1');
                CREATE TABLE dbo.NewTbl (Id INT);
                SET IDENTITY_INSERT dbo.NewTbl ON;
                """,
                Dialect: Providers.SqlServer),
            CancellationToken.None);
        check(ddl.Statements.Count == 15
            && ddl.Statements.Take(10).All(s => s.Category == "destructiveDdl" && !s.TempOnly && !s.ReadOnlyAllowed)
            && ddl.Statements[10].Category == "dynamicSql"
            && ddl.Statements[11].Category == "dynamicSql"
            && ddl.Statements[12].Category == "dynamicSql"
            && ddl.Statements[13].Category == "otherWrite"
            && ddl.Statements[14].Category == "otherWrite",
            "tsql destructiveDdl, dynamicSql, and otherWrite classify accurately");

        var insertExec = await StatementSafetyClassifier.ClassifyAsync(
            new ClassifySafetyArgs(
                """
                INSERT INTO #t EXEC dbo.LoadOrders;
                INSERT INTO dbo.Archive EXEC (N'SELECT Id FROM dbo.Orders');
                """,
                Dialect: Providers.SqlServer),
            CancellationToken.None);
        check(insertExec.Statements.Count == 2
            && insertExec.Statements.All(s => s.Category == "dynamicSql" && !s.TempOnly && !s.ReadOnlyAllowed),
            "tsql INSERT ... EXEC guards both stored procedure and SQL text execution regardless of destination");

        var remoteInto = await StatementSafetyClassifier.ClassifyAsync(
            new ClassifySafetyArgs("SELECT * INTO dbo.Import FROM OPENROWSET('SQLNCLI', 'Server=x', 'SELECT 1');", Dialect: Providers.SqlServer),
            CancellationToken.None);
        check(remoteInto.Statements.Count == 2
            && remoteInto.Statements.Any(s => s.Category == "destructiveDdl" && s.TargetName == "dbo.Import")
            && remoteInto.Statements.Any(s => s.Category == "dynamicSql")
            && remoteInto.Statements.All(s => !s.TempOnly && !s.ReadOnlyAllowed),
            "tsql SELECT INTO a permanent table from a remote source triggers both DDL and dynamic SQL policies");

        var composed = await StatementSafetyClassifier.ClassifyAsync(
            new ClassifySafetyArgs(
                """
                INSERT INTO #Audit SELECT * FROM
                    (DELETE FROM dbo.Orders OUTPUT DELETED.Id) AS d;
                INSERT INTO dbo.Audit SELECT * FROM
                    (UPDATE dbo.Orders SET Qty = 0 OUTPUT INSERTED.Id WHERE Id = 1) AS u;
                """,
                Dialect: Providers.SqlServer),
            CancellationToken.None);
        check(composed.Statements.Count == 4
            && composed.Statements.Count(s => s.Kind == "INSERT" && s.Category == "dmlScoped") == 2
            && composed.Statements.Any(s => s.Category == "dmlUnscoped" && s.TargetName == "dbo.Orders" && s.StartLine == 2 && !s.TempOnly)
            && composed.Statements.Any(s => s.Kind == "UPDATE" && s.Category == "dmlScoped" && s.StartLine == 4)
            && composed.Statements.All(s => !s.ReadOnlyAllowed),
            "tsql composed writes keep the outer INSERT and independently guard the source DML with its own scope and location");

        // Full recursive AST walk inside IF / BEGIN / TRY..CATCH.
        var nested = await StatementSafetyClassifier.ClassifyAsync(
            new ClassifySafetyArgs(
                """
                IF 1 = 1
                BEGIN
                    DROP TABLE dbo.SecretTable;
                END
                BEGIN TRY
                    DELETE FROM dbo.Orders;
                END TRY
                BEGIN CATCH
                    PRINT 'err';
                END CATCH
                """,
                Dialect: Providers.SqlServer),
            CancellationToken.None);
        check(nested.Statements.Any(s => s.Category == "destructiveDdl" && s.Kind == "DROP TABLE")
            && nested.Statements.Any(s => s.Category == "dmlUnscoped" && s.Kind == "DELETE (no WHERE)")
            && !nested.ReadOnlySafe,
            "tsql recursive AST walk surfaces nested DROP TABLE and DELETE inside IF/TRY blocks");

        // Local #temp & @tableVar exempt from prompts; ##globalTemp stays guarded.
        var temps = await StatementSafetyClassifier.ClassifyAsync(
            new ClassifySafetyArgs(
                """
                DECLARE @tv TABLE (Id INT);
                DELETE FROM @tv;
                DELETE FROM #localTmp;
                TRUNCATE TABLE #localTmp;
                DROP TABLE #localTmp;
                SELECT * INTO #localCopy FROM dbo.Orders;
                DELETE FROM ##globalTmp;
                DROP TABLE ##globalTmp;
                """,
                Dialect: Providers.SqlServer),
            CancellationToken.None);
        check(temps.Statements.Count == 8
            && temps.Statements[1].TempOnly && temps.Statements[1].Category == "dmlUnscoped"
            && temps.Statements[2].TempOnly && temps.Statements[2].Category == "dmlUnscoped"
            && temps.Statements[3].TempOnly && temps.Statements[3].Category == "destructiveDdl"
            && temps.Statements[4].TempOnly && temps.Statements[4].Category == "destructiveDdl"
            && temps.Statements[5].TempOnly && temps.Statements[5].Category == "destructiveDdl"
            && !temps.Statements[6].TempOnly && temps.Statements[6].Category == "dmlUnscoped"
            && !temps.Statements[7].TempOnly && temps.Statements[7].Category == "destructiveDdl"
            && temps.Statements.All(s => !s.ReadOnlyAllowed),
            "tsql local #temp/@tableVar have TempOnly=true while ##globalTemp stays TempOnly=false and all writes blocked in ReadOnly");

        // Fail-closed unparsed on syntax errors, GO n, oversize, and deep parentheses.
        var syntaxErr = await StatementSafetyClassifier.ClassifyAsync(
            new ClassifySafetyArgs("SELECT * FROM WHERE;", Dialect: Providers.SqlServer),
            CancellationToken.None);
        check(syntaxErr.HasSyntaxErrors && !syntaxErr.ReadOnlySafe && syntaxErr.Statements.Any(s => s.Category == "unparsed"),
            "tsql syntax errors fail closed to unparsed");

        var goRepeat = await StatementSafetyClassifier.ClassifyAsync(
            new ClassifySafetyArgs("SELECT 1;\nGO 3", Dialect: Providers.SqlServer),
            CancellationToken.None);
        check(goRepeat.HasSyntaxErrors && !goRepeat.ReadOnlySafe && goRepeat.Statements.Any(s => s.Category == "unparsed"),
            "tsql GO n repetition fails closed to unparsed");

        var repeatedWrite = await StatementSafetyClassifier.ClassifyAsync(
            new ClassifySafetyArgs("SELECT 1;\nGO\nTRUNCATE TABLE dbo.Orders;\nGO 2\nSELECT 2;", Dialect: Providers.SqlServer, StartLine: 10),
            CancellationToken.None);
        check(repeatedWrite.HasSyntaxErrors && !repeatedWrite.ReadOnlySafe
            && repeatedWrite.Statements.Any(s => s.Kind == "GO 2" && s.Category == "unparsed" && !s.ReadOnlyAllowed)
            && repeatedWrite.Statements.Count(s => s.Category == "destructiveDdl") == 1
            && repeatedWrite.Statements.Any(s => s.Kind == "TRUNCATE TABLE" && s.BatchNumber == 2 && s.StartLine == 12 && !s.TempOnly)
            && repeatedWrite.Statements.Any(s => s.BatchNumber == 3 && s.StartLine == 14),
            "tsql GO n keeps a single classification of the repeated write and preserves subsequent batch positions");

        var deepParens = new string('(', ResultNames.MaxParenDepth + 5) + "1" + new string(')', ResultNames.MaxParenDepth + 5);
        var deepRes = await StatementSafetyClassifier.ClassifyAsync(
            new ClassifySafetyArgs($"SELECT {deepParens};", Dialect: Providers.SqlServer),
            CancellationToken.None);
        check(deepRes.HasSyntaxErrors && !deepRes.ReadOnlySafe && deepRes.Statements.Any(s => s.Category == "unparsed"),
            "tsql MaxParenDepth overflow fails closed to unparsed");
    }

    private static void BigQueryClassification(Action<bool, string> check)
    {
        var ro = GoogleSqlScanner.ClassifySafety(
            """
            WITH cte AS (SELECT 1 AS id) SELECT * FROM cte;
            FROM my_dataset.events |> WHERE id > 0 |> SELECT id;
            """);
        check(!ro.HasSyntaxErrors && ro.ReadOnlySafe && ro.Statements.Count == 2
            && ro.Statements.All(s => s.Category == "readOnly" && s.ReadOnlyAllowed),
            "bigquery SELECT, WITH...SELECT, and FROM |> pipe queries classify as readOnly");

        var risky = GoogleSqlScanner.ClassifySafety(
            """
            DELETE FROM prod.users WHERE TRUE;
            UPDATE prod.users SET active = FALSE WHERE 1 = 1;
            TRUNCATE TABLE prod.events;
            DROP TABLE prod.legacy;
            CREATE OR REPLACE TABLE prod.summary AS SELECT 1;
            MERGE prod.t AS t USING prod.s AS s ON t.id = s.id WHEN NOT MATCHED BY SOURCE THEN DELETE;
            EXECUTE IMMEDIATE 'DROP TABLE prod.x';
            CALL prod.clean_up();
            LOAD DATA OVERWRITE prod.staging FROM FILES(format = 'CSV', uris = ['gs://b/f.csv']);
            """);
        check(risky.Statements.Count == 9
            && risky.Statements[0].Category == "dmlUnscoped"
            && risky.Statements[1].Category == "dmlUnscoped"
            && risky.Statements[2].Category == "destructiveDdl"
            && risky.Statements[3].Category == "destructiveDdl"
            && risky.Statements[4].Category == "destructiveDdl"
            && risky.Statements[5].Category == "dmlUnscoped"
            && risky.Statements[6].Category == "dynamicSql"
            && risky.Statements[7].Category == "dynamicSql"
            && risky.Statements[8].Category == "destructiveDdl",
            "bigquery detects tautological WHERE TRUE/1=1, TRUNCATE, DROP, CREATE OR REPLACE, MERGE source-delete, EXECUTE IMMEDIATE, CALL, LOAD DATA OVERWRITE");

        var script = GoogleSqlScanner.ClassifySafety(
            """
            BEGIN
              IF TRUE THEN
                DROP TABLE prod.inner_drop;
              END IF;
            END;
            """);
        check(script.Statements.Any(s => s.Category == "destructiveDdl" && s.Kind == "DROP TABLE") && !script.ReadOnlySafe,
            "bigquery SCRIPT inner-statement inspection detects nested DROP TABLE");

        var unknown = GoogleSqlScanner.ClassifySafety("MYSTERY_VERB foo;");
        check(unknown.HasSyntaxErrors && !unknown.ReadOnlySafe && unknown.Statements.Any(s => s.Category == "unparsed"),
            "bigquery unclassified statement fails closed to unparsed");

        var unclosed = GoogleSqlScanner.ClassifySafety("SELECT 'unterminated");
        check(unclosed.HasSyntaxErrors && !unclosed.ReadOnlySafe && unclosed.Statements.Any(s => s.Category == "unparsed"),
            "bigquery unclosed string fails closed to unparsed");
    }

    private static async Task SqlServerReadOnlyEnforcementAsync(Action<bool, string> check)
    {
        // Strict mode rejects DECLARE / SET @x / PRINT / USE / SET IDENTITY_INSERT / SELECT INTO / INSERT #t.
        var strictBlocked = new[]
        {
            "SELECT 1;\nGO 2",
            "DECLARE @x INT = 1;",
            "SET @x = 2;",
            "PRINT 'hello';",
            "USE master;",
            "SET IDENTITY_INSERT dbo.Orders ON;",
            "SELECT * INTO #t FROM dbo.Orders;",
            "INSERT INTO #t VALUES (1);",
            "EXEC sp_who2;",
            "DELETE FROM dbo.Orders WHERE Id = 1;"
        };
        foreach (var sql in strictBlocked)
        {
            var violations = await StatementSafetyClassifier.ValidateSqlServerReadOnlyAsync(sql, 1, allowDeclareInReadOnly: false, CancellationToken.None);
            check(violations.Count > 0, $"strict ReadOnly SQL Server rejects: {sql}");
        }

        // Toggle enabled permits scalar DECLARE & SET @var, while still blocking DML/DDL/SELECT INTO.
        var declareAllowed = await StatementSafetyClassifier.ValidateSqlServerReadOnlyAsync(
            "DECLARE @id INT = 5; SET @id = 10; SELECT @id AS Id;",
            1,
            allowDeclareInReadOnly: true,
            CancellationToken.None);
        check(declareAllowed.Count == 0, "allowDeclareInReadOnly=true permits DECLARE and scalar SET @var with SELECT");

        var declareStillBlocksWrite = await StatementSafetyClassifier.ValidateSqlServerReadOnlyAsync(
            "DECLARE @id INT = 5; INSERT INTO #t VALUES (@id);",
            1,
            allowDeclareInReadOnly: true,
            CancellationToken.None);
        check(declareStillBlocksWrite.Count > 0, "allowDeclareInReadOnly=true still blocks writes even to #temp");
    }

    private static void BigQueryReadOnlyScriptInspection(Action<bool, string> check)
    {
        foreach (var query in new[]
        {
            "SELECT 1 AS n; FROM sales.orders |> INSERT INTO sales.orders",
            "WITH t AS (FROM sales.orders |> DELETE) SELECT * FROM t",
            "DECLARE n INT64 DEFAULT (SELECT 1 |> WRITE t); SELECT n",
            "SELECT (FROM x |> EXPORT DATA)", "(FROM t |> CALL ds.f() |> DROP TABLE t)",
            "SELECT 1 |> unknown_op x", "FROM t |> CALL ds.f() |> INSERT INTO t"
        })
        {
            check(!GoogleSqlScanner.InspectReadOnlyScript(query, allowDeclare: true).Allowed
                && !GoogleSqlScanner.ClassifySafety(query, allowDeclareInReadOnly: true).ReadOnlySafe,
                $"BigQuery Read-Only inspection and classification reject unsafe pipe in {query}");
        }
        const string safe = "SELECT '|> INSERT'; /* |> WRITE */ FROM t |> CALL ds.f() |> SET x = 1 |> DROP y";
        check(GoogleSqlScanner.InspectReadOnlyScript(safe).Allowed && GoogleSqlScanner.ClassifySafety(safe).ReadOnlySafe,
            "BigQuery Read-Only allows table functions and column transformations and ignores pipe text in literals and comments");
        var refusal = GoogleSqlScanner.InspectReadOnlyScript("SELECT 1;\nFROM t\n|> 'hidden value'");
        check(!refusal.Allowed && refusal.Line == 3 && !refusal.Message.Contains("hidden value", StringComparison.Ordinal),
            "BigQuery Read-Only locates invalid operators without echoing literals");
        check(GoogleSqlScanner.InspectReadOnlyScript("SELECT 1; WITH c AS (SELECT 2) SELECT * FROM c; FROM ds.t |> SELECT x;").Allowed,
            "bigquery InspectReadOnlyScript allows SELECT, WITH...SELECT, FROM |> pipe, and multi-SELECT scripts");
        check(!GoogleSqlScanner.InspectReadOnlyScript("DECLARE x INT64 DEFAULT 1; SELECT x;", allowDeclare: false).Allowed,
            "bigquery InspectReadOnlyScript rejects DECLARE when allowDeclare=false");
        check(GoogleSqlScanner.InspectReadOnlyScript("DECLARE x INT64 DEFAULT 1; SELECT x;", allowDeclare: true).Allowed,
            "bigquery InspectReadOnlyScript allows DECLARE prefix when allowDeclare=true");
        check(!GoogleSqlScanner.InspectReadOnlyScript("WITH c AS (SELECT 1) INSERT INTO ds.t SELECT * FROM c;", allowDeclare: true).Allowed,
            "bigquery InspectReadOnlyScript rejects WITH ... INSERT");
        check(!GoogleSqlScanner.InspectReadOnlyScript("CALL ds.proc();", allowDeclare: true).Allowed,
            "bigquery InspectReadOnlyScript rejects CALL");
        check(!GoogleSqlScanner.InspectReadOnlyScript("EXECUTE IMMEDIATE 'SELECT 1';", allowDeclare: true).Allowed,
            "bigquery InspectReadOnlyScript rejects EXECUTE IMMEDIATE");
        check(!GoogleSqlScanner.InspectReadOnlyScript("#legacySQL\nSELECT 1;", allowDeclare: true).Allowed,
            "bigquery InspectReadOnlyScript rejects #legacySQL");
    }

    private static async Task RpcAndBigQueryFakeExecutionChecksAsync(Action<bool, string> check)
    {
        var store = CheckStores.Unprobed();
        using var service = new SqlService(store);

        // 1. language.classifySafety RPC roundtrip via DispatchAsync
        var rpcResult = (ClassifySafetyResult)await service.DispatchAsync(
            "language.classifySafety",
            JsonSerializer.SerializeToElement(new ClassifySafetyArgs("DROP TABLE dbo.Users;", Dialect: Providers.SqlServer), WireJson),
            WireJson);
        check(rpcResult.Dialect == Providers.SqlServer && rpcResult.Statements.Count == 1 && rpcResult.Statements[0].Category == "destructiveDdl",
            "language.classifySafety RPC classifies T-SQL via SqlService.DispatchAsync");

        // 2. query.execute with readOnly: true on SQL Server rejects before touching any connection
        var threwSqlReadOnly = false;
        try
        {
            await service.DispatchAsync(
                "query.execute",
                JsonSerializer.SerializeToElement(new QueryArgs(
                    ConnectionId: Guid.NewGuid().ToString("D"),
                    SessionId: Guid.NewGuid().ToString("D"),
                    Database: "master",
                    Sql: "DELETE FROM dbo.Orders;",
                    QueryId: Guid.NewGuid().ToString("D"),
                    MaxRows: 100,
                    TimeoutSeconds: 30,
                    ReadOnly: true), WireJson),
                WireJson);
        }
        catch (RequestException ex) when (ex.Code == "READ_ONLY_VIOLATION")
        {
            threwSqlReadOnly = true;
        }
        check(threwSqlReadOnly, "query.execute with readOnly=true throws READ_ONLY_VIOLATION for mutating T-SQL");

        // 3. BigQueryFake query.execute with readOnly=true: dryRun mutation check + child-job DML audit
        var fake = BigQueryFake.Google();
        const string bqBase = "https://bigquery.googleapis.com/bigquery/v2/projects/varia-emulator";
        var dryRunStatementType = "DELETE";
        var childStatementType = "SELECT";
        long? childDmlAffected = null;

        fake.On("GET", bqBase + "/datasets", new BigQueryFake.Reply(200, "{\"datasets\":[]}"));
        fake.On("GET", bqBase + "/queries/[^/]+", _ => new BigQueryFake.Reply(200, JsonSerializer.Serialize(new
        {
            kind = "bigquery#getQueryResultsResponse",
            jobReference = new { projectId = "varia-emulator", jobId = "job-1", location = "US" },
            jobComplete = true,
            schema = new { fields = new[] { new { name = "x", type = "INT64", mode = "NULLABLE" } } },
            rows = Array.Empty<object>(),
            totalRows = "0"
        })));
        fake.On("POST", bqBase + "/jobs", req =>
        {
            var body = JsonNode.Parse(req.Body)!;
            var isDryRun = body["configuration"]?["dryRun"]?.GetValue<bool>() == true;
            if (isDryRun)
            {
                return new BigQueryFake.Reply(200, JsonSerializer.Serialize(new
                {
                    kind = "bigquery#job",
                    jobReference = new { projectId = "varia-emulator", jobId = "dry-1", location = "US" },
                    status = new { state = "DONE" },
                    statistics = new { query = new { totalBytesProcessed = "0", statementType = dryRunStatementType } }
                }));
            }
            var isCreateSession = body["configuration"]?["query"]?["createSession"]?.GetValue<bool>() == true;
            if (isCreateSession)
            {
                return new BigQueryFake.Reply(200, JsonSerializer.Serialize(new
                {
                    kind = "bigquery#job",
                    jobReference = new { projectId = "varia-emulator", jobId = "sess-job-1", location = "US" },
                    status = new { state = "DONE" },
                    statistics = new { sessionInfo = new { sessionId = "sess-1" }, query = new { totalBytesProcessed = "0", statementType = "SELECT" } }
                }));
            }
            return new BigQueryFake.Reply(200, JsonSerializer.Serialize(new
            {
                kind = "bigquery#job",
                jobReference = new { projectId = "varia-emulator", jobId = "job-1", location = "US" },
                status = new { state = "DONE" },
                statistics = new { numChildJobs = 1, query = new { totalBytesProcessed = "0", statementType = "SCRIPT" } }
            }));
        });
        fake.On("GET", bqBase + "/jobs", req =>
        {
            var parentId = System.Web.HttpUtility.ParseQueryString(req.Uri.Query)["parentJobId"] ?? "job-1";
            return new BigQueryFake.Reply(200, JsonSerializer.Serialize(new
            {
                kind = "bigquery#jobList",
                jobs = new[]
                {
                    new
                    {
                        id = "varia-emulator:US.child_1",
                        jobReference = new { projectId = "varia-emulator", jobId = "child_1", location = "US" },
                        state = "DONE",
                        statistics = new
                        {
                            creationTime = "1",
                            parentJobId = parentId,
                            query = new
                            {
                                statementType = childStatementType,
                                numDmlAffectedRows = childDmlAffected?.ToString()
                            }
                        }
                    }
                }
            }));
        });
        fake.On("GET", bqBase + "/jobs/[^/]+", req =>
        {
            var id = req.Url[(req.Url.LastIndexOf('/') + 1)..];
            if (id == "child_1")
            {
                return new BigQueryFake.Reply(200, JsonSerializer.Serialize(new
                {
                    kind = "bigquery#job",
                    jobReference = new { projectId = "varia-emulator", jobId = "child_1", location = "US" },
                    status = new { state = "DONE" },
                    statistics = new
                    {
                        query = new
                        {
                            statementType = childStatementType,
                            numDmlAffectedRows = childDmlAffected?.ToString()
                        }
                    }
                }));
            }
            return new BigQueryFake.Reply(200, JsonSerializer.Serialize(new
            {
                kind = "bigquery#job",
                jobReference = new { projectId = "varia-emulator", jobId = id, location = "US" },
                status = new { state = "DONE" },
                statistics = new { numChildJobs = 1, query = new { totalBytesProcessed = "0", statementType = "SCRIPT" } }
            }));
        });

        var env = new BigQueryEnvironment(null, fake.Factory, new SubjectTokens([]));
        using var bqService = new SqlService(store: CheckStores.Unprobed(), bigQuery: env);
        bqService.BigQuery.RetryDelay = TimeSpan.FromMilliseconds(1);
        bqService.BigQuery.ChildPollMs = 20;
        var connInfo = (ConnectionInfo)await bqService.DispatchAsync(
            "connections.connect",
            JsonSerializer.SerializeToElement(new BigQueryConnectOptions(
                Provider: Providers.BigQuery,
                Project: "varia-emulator",
                Location: "US",
                Authentication: "gcloud",
                Credential: new BigQueryCredentialMaterial("metadata")), WireJson),
            WireJson);

        var beforePipe = fake.Seen.Count;
        var blockedPipe = false;
        try
        {
            var result = (QueryResult)await bqService.DispatchAsync("query.execute",
                JsonSerializer.SerializeToElement(new QueryArgs(ConnectionId: connInfo.Id, SessionId: Guid.NewGuid().ToString("D"),
                    Database: null, Sql: "SELECT 1 AS n; FROM sales.orders |> INSERT INTO sales.orders",
                    QueryId: Guid.NewGuid().ToString("D"), MaxRows: 100, TimeoutSeconds: 30, NoSession: true, ReadOnly: true), WireJson), WireJson);
            blockedPipe = result.Error?.Code == "READ_ONLY_VIOLATION";
        }
        catch (RequestException ex) when (ex.Code == "READ_ONLY_VIOLATION") { blockedPipe = true; }
        check(blockedPipe && fake.Seen.Count == beforePipe, "Read-Only refuses a later pipe write before any BigQuery request");

        // dryRun reporting DELETE rejects even if SQL text looked like SELECT.
        var threwBqDryRun = false;
        var dryRunDiag = "";
        try
        {
            var res = (QueryResult)await bqService.DispatchAsync(
                "query.execute",
                JsonSerializer.SerializeToElement(new QueryArgs(
                    ConnectionId: connInfo.Id,
                    SessionId: Guid.NewGuid().ToString("D"),
                    Database: null,
                    Sql: "SELECT 1;",
                    QueryId: Guid.NewGuid().ToString("D"),
                    MaxRows: 100,
                    TimeoutSeconds: 30,
                    NoSession: true,
                    ReadOnly: true), WireJson),
                WireJson);
            dryRunDiag = $"{res.Status}:{res.Error?.Code}:{res.Error?.Message}";
            threwBqDryRun = res.Status == "failed" && res.Error?.Code == "READ_ONLY_VIOLATION";
        }
        catch (RequestException ex) when (ex.Code == "READ_ONLY_VIOLATION")
        {
            threwBqDryRun = true;
        }
        check(threwBqDryRun, "query.execute BigQuery readOnly=true rejects when dryRun reports non-SELECT/SCRIPT statementType (" + dryRunDiag + ")");

        // dryRun reports SCRIPT, but child job reports DELETE with DML rows -> child-job audit rejects with READ_ONLY_VIOLATION.
        dryRunStatementType = "SCRIPT";
        childStatementType = "DELETE";
        childDmlAffected = 3;
        var threwBqChildAudit = false;
        try
        {
            var res = (QueryResult)await bqService.DispatchAsync(
                "query.execute",
                JsonSerializer.SerializeToElement(new QueryArgs(
                    ConnectionId: connInfo.Id,
                    SessionId: Guid.NewGuid().ToString("D"),
                    Database: null,
                    Sql: "SELECT 1;",
                    QueryId: Guid.NewGuid().ToString("D"),
                    MaxRows: 100,
                    TimeoutSeconds: 30,
                    NoSession: true,
                    ReadOnly: true), WireJson),
                WireJson);
            threwBqChildAudit = res.Status == "failed" && res.Error?.Code == "READ_ONLY_VIOLATION";
        }
        catch (RequestException ex) when (ex.Code == "READ_ONLY_VIOLATION")
        {
            threwBqChildAudit = true;
        }
        check(threwBqChildAudit, "query.execute BigQuery readOnly=true audits child jobs and rejects DML with READ_ONLY_VIOLATION");

        // query.executeMulti with readOnly=true rejects mutating BigQuery script via MultiQueryCoordinator preflight.
        var multiRes = (QueryMultiResult)await bqService.DispatchAsync(
            "query.executeMulti",
            JsonSerializer.SerializeToElement(new QueryMultiArgs(
                QueryId: Guid.NewGuid().ToString("D"),
                SessionId: Guid.NewGuid().ToString("D"),
                Mode: "fireAndForget",
                Targets: [new MultiQueryTargetArgs("t1", connInfo.Id, "BQ Prod", Environment: "Production")],
                MaxRows: 100,
                TimeoutSeconds: 30,
                Sql: "DROP TABLE prod.users;",
                ReadOnly: true), WireJson),
            WireJson);
        check(multiRes.Status == "failed" && multiRes.Targets.Any(t => t.Error?.Code == "READ_ONLY_VIOLATION"),
            "query.executeMulti with readOnly=true rejects mutating script with READ_ONLY_VIOLATION");
    }

    private static async Task AdversarialRegressionChecksAsync(Action<bool, string> check)
    {
        // Finding 1: SET ROWCOUNT / SET TEXTSIZE / SET LOCK_TIMEOUT subtree violations.
        var setSubtree = await StatementSafetyClassifier.ClassifyAsync(
            new ClassifySafetyArgs(
                """
                SET ROWCOUNT (NEXT VALUE FOR dbo.Seq);
                SET TEXTSIZE (SELECT COUNT(*) FROM OPENROWSET('SQLNCLI', 'Server=x', 'SELECT 1'));
                SET LOCK_TIMEOUT (NEXT VALUE FOR dbo.Seq);
                """,
                Dialect: Providers.SqlServer),
            CancellationToken.None);
        check(!setSubtree.ReadOnlySafe && setSubtree.Statements.Count == 3 && setSubtree.Statements.All(s => !s.ReadOnlyAllowed),
            "tsql SET ROWCOUNT/TEXTSIZE/LOCK_TIMEOUT rejects subtree side effects in Read-Only mode");

        // Finding 3: BigQuery labeled blocks propagate classification to inner statements.
        var bqLabel = GoogleSqlScanner.ClassifySafety(
            """
            outer_lbl: BEGIN
              DROP TABLE prod.users;
            END;
            """);
        check(bqLabel.Statements.Any(s => s.Category == "destructiveDdl" && s.Kind == "DROP TABLE") && !bqLabel.ReadOnlySafe,
            "bigquery labeled block surfaces inner DROP TABLE as destructiveDdl");

        // Finding 4: Mixed #temp + permanent OUTPUT INTO and SELECT INTO #temp FROM OPENROWSET.
        var mixedTemp = await StatementSafetyClassifier.ClassifyAsync(
            new ClassifySafetyArgs(
                """
                DELETE FROM #t OUTPUT deleted.Id INTO dbo.Audit WHERE 1 = 1;
                UPDATE #t SET x = 1 OUTPUT inserted.x INTO dbo.Audit WHERE Id = 1;
                INSERT INTO #t OUTPUT inserted.x INTO dbo.Audit VALUES (1);
                DELETE FROM #t OUTPUT deleted.Id INTO #t2 WHERE 1 = 1;
                SELECT * INTO #t FROM OPENROWSET('SQLNCLI', 'Server=x', 'SELECT 1');
                """,
                Dialect: Providers.SqlServer),
            CancellationToken.None);
        check(mixedTemp.Statements.Count == 5
            && !mixedTemp.Statements[0].TempOnly
            && !mixedTemp.Statements[1].TempOnly
            && !mixedTemp.Statements[2].TempOnly
            && mixedTemp.Statements[3].TempOnly
            && mixedTemp.Statements[4].Category == "dynamicSql" && !mixedTemp.Statements[4].TempOnly,
            "tsql OUTPUT INTO permanent table and SELECT INTO #temp FROM OPENROWSET are never TempOnly-exempt");

        // Finding 6: IPC caps parity (TargetName <= 256, Summary/ReadOnlyReason <= 1024, Statements <= 100_000).
        var longName = new string('a', 300);
        var longSummary = new string('b', 1500);
        var overList = Enumerable.Range(0, StatementSafetyClassifier.MaxResultStatements + 5)
            .Select(i => new ClassifiedStatement("readOnly", "SELECT", 1 + i, 1, 1 + i, 8, 1, TempOnly: false, ReadOnlyAllowed: true, Summary: longSummary, TargetName: longName, ReadOnlyReason: longSummary))
            .ToList();
        var bounded = StatementSafetyClassifier.FinalizeSafetyResult(Providers.SqlServer, overList, hasSyntaxErrors: false);
        check(bounded.Statements.Count == StatementSafetyClassifier.MaxResultStatements
            && bounded.HasSyntaxErrors
            && !bounded.ReadOnlySafe
            && bounded.Statements[0].TargetName!.Length <= 256
            && bounded.Statements[0].Summary.Length <= 1024
            && bounded.Statements[0].ReadOnlyReason!.Length <= 1024
            && bounded.Statements[^1].Category == "unparsed",
            "FinalizeSafetyResult enforces IPC bounds and fails closed on overflow");

        // Finding 7 & 13: MERGE tautological AND, BigQuery tautologies (-1 = -1, NOT (1 = 2), NOT FALSE), and T-SQL inequalities/IS NULL.
        var tsqlTaut = await StatementSafetyClassifier.ClassifyAsync(
            new ClassifySafetyArgs(
                """
                MERGE dbo.Target AS t USING dbo.Src AS s ON t.Id = s.Id WHEN NOT MATCHED BY SOURCE AND 1 = 1 THEN DELETE;
                DELETE FROM dbo.T WHERE 1 < 2;
                DELETE FROM dbo.T WHERE 2 > 1;
                DELETE FROM dbo.T WHERE 1 <= 1;
                DELETE FROM dbo.T WHERE 1 IS NOT NULL;
                DELETE FROM dbo.T WHERE NULL IS NULL;
                DELETE FROM dbo.T WHERE NOT (NULL IS NOT NULL);
                """,
                Dialect: Providers.SqlServer),
            CancellationToken.None);
        check(tsqlTaut.Statements.Count == 7 && tsqlTaut.Statements.All(s => s.Category == "dmlUnscoped"),
            "tsql detects MERGE WHEN NOT MATCHED BY SOURCE AND 1 = 1 and inequality/IS NULL tautologies");

        var bqTaut = GoogleSqlScanner.ClassifySafety(
            """
            MERGE ds.T t USING ds.S s ON t.id = s.id WHEN NOT MATCHED BY SOURCE AND 1 = 1 THEN DELETE;
            MERGE ds.T t USING ds.S s ON t.id = s.id WHEN NOT MATCHED BY SOURCE AND t.active = FALSE THEN DELETE;
            DELETE FROM ds.T WHERE NOT (1 = 2);
            DELETE FROM ds.T WHERE NOT (FALSE);
            DELETE FROM ds.T WHERE -1 = -1;
            DELETE FROM ds.T WHERE 1 < 2;
            """);
        check(bqTaut.Statements.Count == 6
            && bqTaut.Statements[0].Category == "dmlUnscoped"
            && bqTaut.Statements[1].Category == "dmlScoped"
            && bqTaut.Statements[2].Category == "dmlUnscoped"
            && bqTaut.Statements[3].Category == "dmlUnscoped"
            && bqTaut.Statements[4].Category == "dmlUnscoped"
            && bqTaut.Statements[5].Category == "dmlUnscoped",
            "bigquery detects MERGE source-delete tautology, NOT(1=2), NOT(FALSE), -1=-1, and 1<2");

        // Finding 11: SET @cursor rejected even with allowDeclareInReadOnly, and DECLARE @table subtree violation sets ReadOnlyReason.
        var cursorDeclare = await StatementSafetyClassifier.ClassifyAsync(
            new ClassifySafetyArgs(
                """
                SET @c = CURSOR FOR SELECT 1;
                DECLARE @t TABLE (Id INT DEFAULT (NEXT VALUE FOR dbo.Seq));
                """,
                Dialect: Providers.SqlServer,
                AllowDeclareInReadOnly: true),
            CancellationToken.None);
        check(!cursorDeclare.ReadOnlySafe
            && cursorDeclare.Statements.Count == 2
            && !cursorDeclare.Statements[0].ReadOnlyAllowed && cursorDeclare.Statements[0].Kind == "SET @cursor"
            && !cursorDeclare.Statements[1].ReadOnlyAllowed && !string.IsNullOrEmpty(cursorDeclare.Statements[1].ReadOnlyReason),
            "tsql rejects SET @cursor and populates ReadOnlyReason on DECLARE @table subtree violations");

        // Finding 12: BigQuery InspectReadOnlyScript validates DECLARE and rejects WITH (.
        check(!GoogleSqlScanner.InspectReadOnlyScript("DECLARE x INVALID_TYPE DEFAULT; SELECT 1;", allowDeclare: true).Allowed,
            "bigquery InspectReadOnlyScript validates DECLARE statements");
        check(!GoogleSqlScanner.InspectReadOnlyScript("WITH (SELECT 1) SELECT 1;", allowDeclare: true).Allowed,
            "bigquery InspectReadOnlyScript rejects WITH ( syntax");
        check(GoogleSqlScanner.InspectReadOnlyScript("WITH c AS (SELECT 1) SELECT * FROM c;", allowDeclare: true).Allowed,
            "bigquery InspectReadOnlyScript continues allowing WITH <ident> ... SELECT");

        // Round 2 Low #2: BigQuery trailing block end labels (END lbl / END LOOP lbl / END WHILE lbl / END REPEAT lbl).
        var bqTrailingLabels = GoogleSqlScanner.ClassifySafety(
            """
            outer_lbl: BEGIN
              DROP TABLE prod.users;
            END outer_lbl;
            loop_lbl: LOOP
              SELECT 1;
              LEAVE loop_lbl;
            END LOOP loop_lbl;
            while_lbl: WHILE TRUE DO
              SELECT 1;
              BREAK while_lbl;
            END WHILE while_lbl;
            """);
        check(!bqTrailingLabels.HasSyntaxErrors
            && bqTrailingLabels.Statements.All(s => s.Category != "unparsed")
            && bqTrailingLabels.Statements.Any(s => s.Category == "destructiveDdl" && s.Kind == "DROP TABLE"),
            "bigquery consumes matching trailing block labels without emitting unparsed syntax errors");

        // Round 2 Low #4: TempOnly gated on absence of extra subtree violations (e.g. NEXT VALUE FOR in #temp INSERT).
        var seqInTempInsert = await StatementSafetyClassifier.ClassifyAsync(
            new ClassifySafetyArgs(
                """
                INSERT INTO #t VALUES (NEXT VALUE FOR dbo.Seq);
                INSERT INTO #t VALUES (1);
                """,
                Dialect: Providers.SqlServer),
            CancellationToken.None);
        check(seqInTempInsert.Statements.Count == 2
            && !seqInTempInsert.Statements[0].TempOnly
            && seqInTempInsert.Statements[1].TempOnly,
            "tsql INSERT INTO #t with NEXT VALUE FOR is not TempOnly-exempt while plain INSERT INTO #t stays TempOnly");
    }
}
