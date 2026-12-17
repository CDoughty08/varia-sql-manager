using System.Diagnostics;
using System.Text.Json;
using Varia.Backend.BigQuery;
using Varia.Backend.Language;
using Varia.Backend.Language.Formatting;

namespace Varia.Backend.Tests;

static class StatementScopeChecks
{
    public const string Argument = "--statement-scope-checks";
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    public static async Task RunAsync(Action<bool, string> check)
    {
        await TsqlGoBoundariesAndSnappingAsync(check);
        await TsqlCteAtomicAsync(check);
        await TsqlPreambleClosureAndTransitiveVarsAsync(check);
        await TableVariableScopeAsync(check);
        await TsqlTempTablesAndNonReplayableDmlAsync(check);
        await TsqlControlFlowAndRoutineGuardsAsync(check);
        await BigQueryStatementsAndDeclareVsParamAsync(check);
        await BigQueryTempFunctionsAndTempTablesAsync(check);
        LineMapAndErrorTranslation(check);
        await ResultNameMarkersAndLineMapAsync(check);
        await AdversarialRegressionChecksAsync(check);
        await StatefulPrimaryStatementChecksAsync(check);
        await ScalingAndCancellationChecksAsync(check);
        await FormatModeChecksAsync(check);
        await RpcDispatchAndValidationAsync(check);
    }

    private static async Task TsqlGoBoundariesAndSnappingAsync(Action<bool, string> check)
    {
        var sql = string.Join("\n",
        [
            "DECLARE @a INT = 1;",
            "SELECT @a;",
            "GO",
            "",
            "-- comment before second batch query",
            "SELECT @a AS FromBatch2;",
            "",
            "-- trailing comment after statement",
            "SELECT 2 AS SecondStmt;"
        ]);

        // Caret on line 6 (batch 2) must NEVER pull DECLARE @a from batch 1 across GO.
        var batch2 = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(sql, Line: 6, Column: 8, Dialect: Providers.SqlServer), CancellationToken.None);
        check(batch2.Found, "tsql: batch 2 statement found");
        check(batch2.PreambleRanges.Count == 0, "tsql: never crosses GO boundary for DECLARE");
        check(batch2.PrimaryRange is { StartLine: 6, EndLine: 6 }, "tsql: batch 2 primary range is line 6");
        check(batch2.BatchRange is { StartLine: 4, EndLine: 9 }, "tsql: batch 2 range stays after GO");
        check(batch2.EffectiveSql == "SELECT @a AS FromBatch2;", "tsql: batch 2 effective SQL has no cross-GO preamble");

        // Caret on blank line / comment line 8 snaps to immediately preceding statement (line 6), not line 9.
        var snapped = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(sql, Line: 8, Column: 1, Dialect: Providers.SqlServer), CancellationToken.None);
        check(snapped.Found && snapped.PrimaryRange is { StartLine: 6, EndLine: 6 }, "tsql: blank/comment line snaps to immediately preceding statement");

        // Caret on GO line itself returns Found = false (never crosses GO).
        var onGo = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(sql, Line: 3, Column: 1, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!onGo.Found, "tsql: caret on GO separator returns Found = false");
    }

    private static async Task TsqlCteAtomicAsync(Action<bool, string> check)
    {
        var sql = string.Join("\n",
        [
            "SELECT 1;",
            ";WITH cte AS (",
            "    SELECT 42 AS Val",
            ")",
            "SELECT Val",
            "FROM cte;"
        ]);

        var insideCte = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(sql, Line: 3, Column: 10, Dialect: Providers.SqlServer), CancellationToken.None);
        check(insideCte.Found, "tsql cte: found when caret inside CTE body");
        check(insideCte.PrimaryRange is { StartLine: 2, EndLine: 6 }, "tsql cte: WITH ... SELECT kept atomic (lines 2..6)");
        check(insideCte.EffectiveSql.StartsWith("WITH cte AS (", StringComparison.Ordinal) && insideCte.EffectiveSql.EndsWith("FROM cte;", StringComparison.Ordinal),
            "tsql cte: leading semicolon trimmed and full CTE statement preserved");

        const string read = "WITH c AS (SELECT 1 AS n) SELECT n FROM c;";
        const string indented = "DELETE FROM dbo.T WHERE Id = 1;\r\n    ;" + read;
        foreach (var column in new[] { 1, 3, 5 })
        {
            var result = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(indented, 2, column), CancellationToken.None);
            check(result.PrimaryRange is { Kind: "SELECT", StartLine: 2, StartColumn: 6 } && result.EffectiveSql == read,
                "tsql cte: indentation and the ;WITH separator never select the preceding DELETE");
        }
        var comment = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs("SELECT 1;\n    /* gap */ ;" + read, 2, 3), CancellationToken.None);
        check(comment.EffectiveSql == "SELECT 1;", "tsql cte: preceding comments still separate statements");
    }

    private static async Task TsqlPreambleClosureAndTransitiveVarsAsync(Action<bool, string> check)
    {
        var sql = string.Join("\n",
        [
            "USE [Sales];",
            "SET NOCOUNT ON;",
            "SET IDENTITY_INSERT dbo.Orders ON;",
            "DECLARE @base INT = 10;",
            "DECLARE @unused INT = 99;",
            "DECLARE @mid INT = @base + 5;",
            "SET @mid = @mid * 2;",
            "SET @unused = 100;",
            "SELECT @mid AS Result;"
        ]);

        var resolved = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(sql, Line: 9, Column: 5, Dialect: Providers.SqlServer, IncludeBatchSetPreamble: true), CancellationToken.None);
        check(resolved.Found, "tsql preamble: resolved");
        check(resolved.PreambleRanges.Count == 5, "tsql preamble: includes USE, SET NOCOUNT, @base, @mid, SET @mid (excludes IDENTITY_INSERT and @unused)");
        check(resolved.EffectiveSql.Contains("USE [Sales];", StringComparison.Ordinal), "tsql preamble: includes batch-local USE");
        check(resolved.EffectiveSql.Contains("SET NOCOUNT ON;", StringComparison.Ordinal), "tsql preamble: includes safe session SET");
        check(!resolved.EffectiveSql.Contains("IDENTITY_INSERT", StringComparison.Ordinal), "tsql preamble: excludes mutating SET IDENTITY_INSERT");
        check(resolved.EffectiveSql.Contains("DECLARE @base INT = 10;", StringComparison.Ordinal), "tsql preamble: transitive @base included");
        check(resolved.EffectiveSql.Contains("DECLARE @mid INT = @base + 5;", StringComparison.Ordinal), "tsql preamble: @mid included");
        check(resolved.EffectiveSql.Contains("SET @mid = @mid * 2;", StringComparison.Ordinal), "tsql preamble: pure SET @mid included");
        check(!resolved.EffectiveSql.Contains("@unused", StringComparison.Ordinal), "tsql preamble: unreferenced @unused excluded");
        check(resolved.Summary.Contains("+2 DECLARE", StringComparison.Ordinal) && resolved.Summary.Contains("+2 SET", StringComparison.Ordinal),
            "tsql preamble: summary reports preamble counts");

        // With includeBatchSetPreamble = false, USE and session SET are excluded while @var closure remains.
        var noBatchSet = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(sql, Line: 9, Column: 5, Dialect: Providers.SqlServer, IncludeBatchSetPreamble: false), CancellationToken.None);
        check(!noBatchSet.EffectiveSql.Contains("USE [Sales]", StringComparison.Ordinal) && !noBatchSet.EffectiveSql.Contains("SET NOCOUNT", StringComparison.Ordinal),
            "tsql preamble: includeBatchSetPreamble=false omits USE and session SET");
        check(noBatchSet.EffectiveSql.Contains("DECLARE @base", StringComparison.Ordinal) && noBatchSet.EffectiveSql.Contains("SET @mid = @mid * 2", StringComparison.Ordinal),
            "tsql preamble: includeBatchSetPreamble=false still keeps referenced @var closure");
    }

    private static async Task TableVariableScopeAsync(Action<bool, string> check)
    {
        static Task<ResolveStatementResult> At(string text, int line, int column = 1) =>
            StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(text, line, column, Dialect: Providers.SqlServer), CancellationToken.None);
        const string table = "DECLARE @tbl TABLE (id int PRIMARY KEY, label nvarchar(30));";
        const string insert = "INSERT INTO @tbl (id, label) VALUES (1, N'a'), (2, N'b');";
        const string read = "SELECT * FROM @tbl;";
        var indented = await At(table + "\r\n    " + read, 2);
        check(indented is { Found: true, PrimaryRange: { Kind: "SELECT", StartLine: 2, StartColumn: 5 },
                PreambleRanges: [{ Kind: "DECLARE", StartLine: 1 }] } &&
            indented.EffectiveSql == table + "\n" + read, "indentation belongs to the read, not the previous declaration");
        var adjacent = await At(table + read, 1, table.Length + 1);
        check(adjacent.PrimaryRange is { Kind: "SELECT" } && adjacent.PreambleRanges.Count == 1,
            "the first character after a semicolon belongs to the next statement");
        var first = await At(table + "\n  " + insert + "\n" + read, 2, 2);
        check(first.PrimaryRange is { Kind: "INSERT" } && first.EffectiveSql == table + "\n" + insert,
            "the first insert at the caret takes its declaration and no later statement");

        var script = string.Join("\r\n", "DECLARE @n int = 3;", table, insert, "SELECT 99;",
            "  INSERT @tbl VALUES (@n, N'c');", "  " + read, "SELECT 42;");
        var result = await At(script, 6, 6);
        check(result is { Found: true, PrimaryRange: { Kind: "SELECT", StartLine: 6, StartColumn: 3 },
            PreambleRanges: [{ Kind: "DECLARE" }, { Kind: "DECLARE" }, { Kind: "INSERT" }, { Kind: "INSERT", StartLine: 5 }],
            IsSingleQuery: false } && result.Summary.Contains("+2 INSERT", StringComparison.Ordinal) &&
            result.EffectiveSql == string.Join("\n", "DECLARE @n int = 3;", table, insert, "INSERT @tbl VALUES (@n, N'c');", read) &&
            result.LineMap[^1] is { SourceStartLine: 6, SourceStartColumn: 3 },
            "a table read includes each local fill and scalar dependency with its own highlight, original columns and no unrelated queries");
        var sameLine = await At(table + insert + read, 1, table.Length + insert.Length + 1);
        check(sameLine.PreambleRanges is [{ Kind: "DECLARE" }, { Kind: "INSERT" }] &&
            sameLine.LineMap[2].SourceStartColumn == table.Length + insert.Length + 1,
            "same-line table setup stops at the exact beginning of SELECT");
        const string scalar = "DECLARE @db sysname = DB_NAME();";
        const string fill = "INSERT @tbl VALUES (1, @db), (2, DB_NAME());";
        var setup = string.Join("\n", "USE tempdb;", scalar, "USE master;", table, fill, "USE msdb;", read);
        var databases = await At("USE model;\nSELECT 1;\n" + setup, 9);
        check(databases.EffectiveSql == setup && databases.PreambleRanges is
            [{ Kind: "USE", StartLine: 3 }, { Kind: "DECLARE" }, { Kind: "USE" }, { Kind: "DECLARE" }, { Kind: "INSERT" }, { Kind: "USE" }],
            "the scalar, table fill and final read keep their own databases without an unused USE");
        var noUse = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(setup, 7, 1, IncludeBatchSetPreamble: false), CancellationToken.None);
        check(noUse.EffectiveSql == string.Join("\n", scalar, table, fill, read),
            "disabling the session preamble keeps the table and scalar dependencies without USE");

        const string dates = "DECLARE @dates TABLE (d date);\nSET DATEFORMAT mdy;\n";
        const string dateRead = "INSERT @dates VALUES ('01/02/2025');\nSELECT d FROM @dates;";
        var conditional = await At(dates + "IF 1 = 1\n    SET DATEFORMAT dmy;\n" + dateRead, 6);
        check(!conditional.Found && conditional.EffectiveSql.Length == 0 &&
            conditional.Notes.Any(n => n.Contains("line 4", StringComparison.Ordinal)),
            "omitting a conditional DATEFORMAT could swap the month and day of a replayed INSERT");
        var direct = dates + "SET DATEFORMAT dmy;\n" + dateRead;
        check((await At(direct, 5)).EffectiveSql == direct, "top-level date formats replay in order before a local fill");
        foreach (var change in new[] { "BEGIN SET ROWCOUNT 1; END;", "IF 1 = 1 USE master;", "EXECUTE AS USER = 'dbo';" })
            check(await At(string.Join("\n", table, change, insert, read), 4) is { Found: false, EffectiveSql.Length: 0 },
                "an omitted session change prevents replay of a required local fill: " + change);
        var unrelatedSet = await At(string.Join("\n", table, "DECLARE @x int;", "IF 1=1 SET @x = 1;",
            "UPDATE dbo.T SET x = 1;", insert, read), 6);
        check(unrelatedSet.EffectiveSql == string.Join("\n", table, insert, read),
            "an unrelated variable assignment and UPDATE SET do not change the session");
        check(await At(string.Join("\n", table, "IF 1=1 SET DATEFIRST 1;", insert, "SELECT 7;"), 4)
            is { Found: true, EffectiveSql: "SELECT 7;" }, "an unused table fill does not block an independent read");
        check(await At("DECLARE @t TABLE (r float);\nSELECT RAND(1);\nINSERT @t VALUES (RAND());\nSELECT r FROM @t;", 4)
            is { Found: false, EffectiveSql.Length: 0 }, "RAND in a local fill can depend on an omitted seed");

        const string other = "DECLARE @u TABLE (id int);";
        const string joined = "UPDATE x SET id = 9 FROM dbo.A a JOIN dbo.B b ON EXISTS (SELECT 1 FROM ";
        var shadow = await At(string.Join("\n", table, insert, other, joined + "@u x) CROSS JOIN @tbl x;", read), 5);
        check(!shadow.Found && shadow.Notes.Any(n => n.Contains("@tbl", StringComparison.Ordinal) && n.Contains("line 4", StringComparison.Ordinal)),
            "a nested alias cannot hide an outer update of the required table");
        var innerRead = await At(string.Join("\n", table, insert, other, joined + "@tbl x) CROSS JOIN @u x;", read), 5);
        check(innerRead.EffectiveSql == string.Join("\n", table, insert, read),
            "a nested read sharing the update alias does not write the required table");

        const string receive = "RECEIVE TOP (1) message_type_name FROM dbo.q INTO @messages";
        foreach (var statement in new[] { receive + ";", "WAITFOR (" + receive + "), TIMEOUT 1000;" })
        {
            var messages = await At(string.Join("\n", "DECLARE @messages TABLE (kind nvarchar(256));",
                "INSERT @messages VALUES (N'initial');", statement, "SELECT * FROM @messages;"), 4);
            check(!messages.Found && messages.Notes.Any(n => n.Contains("@messages", StringComparison.Ordinal) && n.Contains("line 3", StringComparison.Ordinal)),
                "RECEIVE INTO prevents rebuilding only part of the local table, including inside WAITFOR");
        }
        foreach (var change in new[]
        {
            "IF 1=1 INSERT @tbl VALUES (4, 'd');", "INSERT @tbl EXEC dbo.LoadRows;",
            "INSERT @tbl SELECT id, label FROM dbo.Source;", "INSERT @tbl OUTPUT inserted.id VALUES (4, 'x');",
            "INSERT @tbl VALUES (NEXT VALUE FOR dbo.seq, 'x');", "UPDATE @tbl SET label = 'z';",
            "WITH x AS (SELECT label FROM @tbl) UPDATE x SET label = 'z';",
            "UPDATE x SET label = 'z' FROM (SELECT label FROM @tbl) x;",
            "DELETE FROM @tbl;", "INSERT @tbl VALUES ((SELECT MAX(id) FROM dbo.Source), 'x');"
        })
            check(await At(string.Join("\n", table, insert, change, read), 4) is { Found: false, EffectiveSql.Length: 0 },
                "a safe insert cannot hide another mutation of the same table: " + change);
        check(await At(string.Join("\n", table, insert, "SELECT * INTO dbo.Copy FROM @tbl;"), 3) is { Found: false }
            && await At(string.Join("\n", table, insert, "SELECT NEXT VALUE FOR dbo.seq FROM @tbl;"), 3) is { Found: false }
            && await At(string.Join("\n", table, insert, "SELECT * FROM @tbl;", "GO", read), 5) is { PreambleRanges.Count: 0 },
            "automatic table setup is local to a read in the same batch");
        check(await At(string.Join("\n", table, "IF 1=1 GOTO done;", insert, "done:", read), 5) is { Found: false } &&
            await At(string.Join("\n", table, "SET @n = (SELECT 1);", "INSERT @tbl VALUES (@n, 'x');", read), 4) is { Found: false } &&
            await At(string.Join("\n", table, "UPDATE @tbl SET id = 8;", insert, read), 4) is { Found: false },
            "a jump, dynamic scalar dependency or earlier unsafe mutation precludes rebuilding local rows");
        var unused = await At(string.Join("\n", table, insert, "SELECT 'GOTO' AS token;"), 3);
        check(unused.Found && unused.PreambleRanges.Count == 0 && unused.EffectiveSql == "SELECT 'GOTO' AS token;",
            "an unrelated read never acquires a table declaration or insert");
    }

    private static async Task TsqlTempTablesAndNonReplayableDmlAsync(Action<bool, string> check)
    {
        // Session-scoped #temp tables stay executable (never replayed) with a calm note citing creation line.
        var tempOnlySql = string.Join("\n",
        [
            "CREATE TABLE #orders (Id INT);",
            "INSERT INTO #orders VALUES (1);",
            "SELECT o.Id FROM #orders o;"
        ]);
        var tempRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(tempOnlySql, Line: 3, Column: 10, Dialect: Providers.SqlServer), CancellationToken.None);
        check(tempRes.Found, "tsql temp: resolved");
        check(!tempRes.EffectiveSql.Contains("CREATE TABLE #orders", StringComparison.Ordinal), "tsql temp: never replays CREATE TABLE #orders");
        check(!tempRes.EffectiveSql.Contains("INSERT INTO #orders", StringComparison.Ordinal), "tsql temp: never replays INSERT INTO #orders");
        check(tempRes.Notes.Any(n => n.Contains("Uses #orders from line 1", StringComparison.Ordinal)), "tsql temp: reports calm #orders note with line 1");

        // SELECT ... INTO #tmp must also never be replayed and must report line number.
        var selectInto = "SELECT 1 AS Id INTO #stage;\nSELECT * FROM #stage;";
        var intoResolved = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(selectInto, Line: 2, Column: 5, Dialect: Providers.SqlServer), CancellationToken.None);
        check(intoResolved.Found && !intoResolved.EffectiveSql.Contains("INTO #stage", StringComparison.Ordinal), "tsql select-into: never replays SELECT INTO #stage");
        check(intoResolved.Notes.Any(n => n.Contains("Uses #stage from line 1", StringComparison.Ordinal)), "tsql select-into: reports calm #stage note");

        // Conditional @dyn assignment inside IF MUST fail closed (never hoist stale DECLARE @dyn = 0).
        var dynSql = string.Join("\n",
        [
            "DECLARE @dyn INT = 0;",
            "IF 1 = 1 SET @dyn = 5;",
            "SELECT @dyn;"
        ]);
        var dynRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(dynSql, Line: 3, Column: 5, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!dynRes.Found && string.IsNullOrEmpty(dynRes.EffectiveSql), "tsql @dyn: fails closed instead of hoisting stale DECLARE @dyn = 0");
        check(dynRes.Notes.Any(n => n.Contains("@dyn", StringComparison.Ordinal) && n.Contains("line 2", StringComparison.Ordinal)), "tsql @dyn: refusal names @dyn and line 2");

        // Repro #1a: DELETE with dynamic SET @keep = (SELECT ...) MUST fail closed (never delete every row with stale '9999-12-31').
        var staleDeleteSql = string.Join("\n",
        [
            "DECLARE @keep date = '9999-12-31';",
            "SET @keep = (SELECT MIN(d) FROM dbo.Archive);",
            "DELETE FROM dbo.Orders WHERE d < @keep;"
        ]);
        var staleDeleteRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(staleDeleteSql, Line: 3, Column: 10, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!staleDeleteRes.Found && string.IsNullOrEmpty(staleDeleteRes.EffectiveSql), "tsql stale DELETE: fails closed instead of hoisting stale @keep");
        check(staleDeleteRes.Notes.Any(n => n.Contains("@keep", StringComparison.Ordinal) && n.Contains("line 2", StringComparison.Ordinal)), "tsql stale DELETE: refusal names @keep and line 2");

        // Repro #1b: DELETE against a table variable populated by INSERT MUST fail closed (never run against empty @keep).
        var tableVarDeleteSql = string.Join("\n",
        [
            "DECLARE @keep TABLE (Id INT);",
            "INSERT INTO @keep VALUES (1);",
            "DELETE FROM dbo.Orders WHERE Id NOT IN (SELECT Id FROM @keep);"
        ]);
        var tableVarDeleteRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(tableVarDeleteSql, Line: 3, Column: 10, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!tableVarDeleteRes.Found && string.IsNullOrEmpty(tableVarDeleteRes.EffectiveSql), "tsql table-var DELETE: fails closed instead of running against empty @keep");
        check(tableVarDeleteRes.Notes.Any(n => n.Contains("@keep", StringComparison.Ordinal) && n.Contains("line 2", StringComparison.Ordinal)), "tsql table-var DELETE: refusal names @keep and line 2");

        // Aliased UPDATE on a table variable also fails closed.
        var aliasedTblSql = string.Join("\n",
        [
            "DECLARE @t TABLE (Id INT);",
            "UPDATE a SET Id = 2 FROM @t a;",
            "SELECT * FROM @t;"
        ]);
        var aliasedTblRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(aliasedTblSql, Line: 3, Column: 5, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!aliasedTblRes.Found && aliasedTblRes.Notes.Any(n => n.Contains("@t", StringComparison.Ordinal) && n.Contains("line 2", StringComparison.Ordinal)),
            "tsql aliased table-var UPDATE: fails closed naming @t and line 2");

        // Repro #1c: DELETE with SELECT @id = ... assignment MUST fail closed (never run with @id NULL matching every row).
        var selectAssignDeleteSql = string.Join("\n",
        [
            "DECLARE @id INT;",
            "SELECT @id = MAX(OrderId) FROM dbo.T;",
            "DELETE FROM dbo.T WHERE @id IS NULL OR OrderId = @id;"
        ]);
        var selectAssignRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(selectAssignDeleteSql, Line: 3, Column: 10, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!selectAssignRes.Found && string.IsNullOrEmpty(selectAssignRes.EffectiveSql), "tsql select-assign DELETE: fails closed instead of running with NULL @id");
        check(selectAssignRes.Notes.Any(n => n.Contains("@id", StringComparison.Ordinal) && n.Contains("line 2", StringComparison.Ordinal)), "tsql select-assign DELETE: refusal names @id and line 2");

        // BigQuery stale variable DELETE (subquery SET and conditional IF ... SET) MUST also fail closed.
        var bqStaleDelete = string.Join("\n",
        [
            "DECLARE keep DATE DEFAULT DATE '9999-12-31';",
            "SET keep = (SELECT MIN(d) FROM ds.archive);",
            "DELETE FROM ds.orders WHERE d < keep;"
        ]);
        var bqStaleRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(bqStaleDelete, Line: 3, Column: 10, Dialect: Providers.BigQuery), CancellationToken.None);
        check(!bqStaleRes.Found && string.IsNullOrEmpty(bqStaleRes.EffectiveSql), "bq stale DELETE: fails closed instead of hoisting stale keep");
        check(bqStaleRes.Notes.Any(n => n.Contains("keep", StringComparison.Ordinal) && n.Contains("line 2", StringComparison.Ordinal)), "bq stale DELETE: refusal names keep and line 2");

        var bqCondDelete = string.Join("\n",
        [
            "DECLARE keep DATE DEFAULT DATE '9999-12-31';",
            "IF TRUE THEN SET keep = DATE '2025-01-01'; END IF;",
            "DELETE FROM ds.orders WHERE d < keep;"
        ]);
        var bqCondRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(bqCondDelete, Line: 3, Column: 10, Dialect: Providers.BigQuery), CancellationToken.None);
        check(!bqCondRes.Found && string.IsNullOrEmpty(bqCondRes.EffectiveSql), "bq conditional SET DELETE: fails closed instead of hoisting stale keep");
        check(bqCondRes.Notes.Any(n => n.Contains("keep", StringComparison.Ordinal) && n.Contains("line 2", StringComparison.Ordinal)), "bq conditional SET DELETE: refusal names keep and line 2");

        // C1: T-SQL OUTPUT ... INTO @tableVar populates @keep and MUST fail closed.
        var outputIntoSql = string.Join("\n",
        [
            "DECLARE @keep TABLE (Id INT);",
            "UPDATE dbo.Orders SET Flag = 1 OUTPUT inserted.Id INTO @keep WHERE Status = 'New';",
            "DELETE FROM dbo.Orders WHERE Id NOT IN (SELECT Id FROM @keep);"
        ]);
        var outputIntoRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(outputIntoSql, Line: 3, Column: 10, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!outputIntoRes.Found && string.IsNullOrEmpty(outputIntoRes.EffectiveSql), "C1 tsql OUTPUT INTO @keep: fails closed");
        check(outputIntoRes.Notes.Any(n => n.Contains("@keep", StringComparison.Ordinal) && n.Contains("line 2", StringComparison.Ordinal)), "C1 tsql OUTPUT INTO @keep: refusal names @keep and line 2");

        // C2a: T-SQL UPDATE ... SET @v = Col (AssignmentSetClause) MUST fail closed.
        var updateAssignSql = string.Join("\n",
        [
            "DECLARE @v INT = 0;",
            "UPDATE dbo.T SET @v = Col WHERE Id = 1;",
            "DELETE FROM dbo.Orders WHERE Id > @v;"
        ]);
        var updateAssignRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(updateAssignSql, Line: 3, Column: 10, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!updateAssignRes.Found && string.IsNullOrEmpty(updateAssignRes.EffectiveSql), "C2a tsql UPDATE SET @v = Col: fails closed");
        check(updateAssignRes.Notes.Any(n => n.Contains("@v", StringComparison.Ordinal) && n.Contains("line 2", StringComparison.Ordinal)), "C2a tsql UPDATE SET @v = Col: refusal names @v and line 2");

        // C2b: T-SQL EXEC @rc = dbo.MyProc (ExecuteSpecification.Variable) MUST fail closed.
        var execReturnSql = string.Join("\n",
        [
            "DECLARE @rc INT = 0;",
            "EXEC @rc = dbo.CheckReady;",
            "DELETE FROM dbo.Orders WHERE @rc = 0;"
        ]);
        var execReturnRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(execReturnSql, Line: 3, Column: 10, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!execReturnRes.Found && string.IsNullOrEmpty(execReturnRes.EffectiveSql), "C2b tsql EXEC @rc = proc: fails closed");
        check(execReturnRes.Notes.Any(n => n.Contains("@rc", StringComparison.Ordinal) && n.Contains("line 2", StringComparison.Ordinal)), "C2b tsql EXEC @rc = proc: refusal names @rc and line 2");

        // C3: BigQuery CALL ds.proc(keep) (OUT/INOUT argument) MUST fail closed.
        var bqCallSql = string.Join("\n",
        [
            "DECLARE keep DATE DEFAULT DATE '9999-12-31';",
            "CALL ds.compute_cutoff(keep);",
            "DELETE FROM ds.orders WHERE d < keep;"
        ]);
        var bqCallRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(bqCallSql, Line: 3, Column: 10, Dialect: Providers.BigQuery), CancellationToken.None);
        check(!bqCallRes.Found && string.IsNullOrEmpty(bqCallRes.EffectiveSql), "C3 bq CALL proc(keep): fails closed");
        check(bqCallRes.Notes.Any(n => n.Contains("keep", StringComparison.Ordinal) && n.Contains("line 2", StringComparison.Ordinal)), "C3 bq CALL proc(keep): refusal names keep and line 2");

        // H4: BigQuery mixed tuple SET (@@time_zone, x) = ('UTC', 2) fails closed when includeBatchSetPreamble=false, succeeds when true.
        var bqMixedTuple = string.Join("\n",
        [
            "DECLARE x INT64 DEFAULT 1;",
            "SET (@@time_zone, x) = ('UTC', 2);",
            "SELECT x;"
        ]);
        var h4Off = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(bqMixedTuple, Line: 3, Column: 5, Dialect: Providers.BigQuery, IncludeBatchSetPreamble: false), CancellationToken.None);
        check(!h4Off.Found && h4Off.Notes.Any(n => n.Contains("x", StringComparison.Ordinal) && n.Contains("line 2", StringComparison.Ordinal)),
            "H4 bq mixed tuple SET with includeBatchSetPreamble=false: fails closed naming x and line 2");
        var h4On = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(bqMixedTuple, Line: 3, Column: 5, Dialect: Providers.BigQuery, IncludeBatchSetPreamble: true), CancellationToken.None);
        check(h4On.Found && h4On.EffectiveSql.Contains("SET (@@time_zone, x)", StringComparison.Ordinal),
            "H4 bq mixed tuple SET with includeBatchSetPreamble=true: includes mixed tuple SET");

        // H5: Session-dependent built-ins (T-SQL SCOPE_IDENTITY(), @@ROWCOUNT; BigQuery @@row_count, ds.my_udf()) are impure and fail closed.
        var h5ScopeId = "DECLARE @id INT = SCOPE_IDENTITY();\nSELECT @id;";
        var h5a = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(h5ScopeId, Line: 2, Column: 5, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!h5a.Found && h5a.Notes.Any(n => n.Contains("@id", StringComparison.Ordinal) && n.Contains("line 1", StringComparison.Ordinal)),
            "H5 tsql SCOPE_IDENTITY(): fails closed");

        var h5RowCount = "DECLARE @n INT = 0;\nSET @n = @@ROWCOUNT;\nSELECT @n;";
        var h5b = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(h5RowCount, Line: 3, Column: 5, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!h5b.Found && h5b.Notes.Any(n => n.Contains("@n", StringComparison.Ordinal) && n.Contains("line 2", StringComparison.Ordinal)),
            "H5 tsql @@ROWCOUNT: fails closed");

        var h5BqSysVar = "DECLARE n INT64 DEFAULT @@row_count;\nSELECT n;";
        var h5c = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(h5BqSysVar, Line: 2, Column: 5, Dialect: Providers.BigQuery), CancellationToken.None);
        check(!h5c.Found && h5c.Notes.Any(n => n.Contains("n", StringComparison.Ordinal) && n.Contains("line 1", StringComparison.Ordinal)),
            "H5 bq @@row_count: fails closed");

        var h5BqUdf = "DECLARE v INT64 DEFAULT ds.my_udf(1);\nSELECT v;";
        var h5d = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(h5BqUdf, Line: 2, Column: 5, Dialect: Providers.BigQuery), CancellationToken.None);
        check(!h5d.Found && h5d.Notes.Any(n => n.Contains("v", StringComparison.Ordinal) && n.Contains("line 1", StringComparison.Ordinal)),
            "H5 bq qualified UDF ds.my_udf(): fails closed");

        // M8: BigQuery UPDATE tbl SET col = ... does NOT trigger a false-positive variable assignment on a same-named DECLARE variable.
        var m8Sql = string.Join("\n",
        [
            "DECLARE status STRING DEFAULT 'open';",
            "UPDATE ds.orders SET status = 'closed' WHERE id = 1;",
            "SELECT status;"
        ]);
        var m8Res = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(m8Sql, Line: 3, Column: 5, Dialect: Providers.BigQuery), CancellationToken.None);
        check(m8Res.Found && m8Res.EffectiveSql.Contains("DECLARE status", StringComparison.Ordinal) && !m8Res.EffectiveSql.Contains("UPDATE ds.orders", StringComparison.Ordinal),
            "M8 bq UPDATE ... SET status: does not false-positive against DECLARE status");
    }

    private static async Task TsqlControlFlowAndRoutineGuardsAsync(Action<bool, string> check)
    {
        var ifSql = string.Join("\n",
        [
            "IF @allowDelete = 1",
            "BEGIN",
            "    DELETE FROM dbo.Orders WHERE Id = 1;",
            "END"
        ]);
        var ifRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(ifSql, Line: 3, Column: 10, Dialect: Providers.SqlServer), CancellationToken.None);
        check(ifRes.Found && ifRes.PrimaryRange is { StartLine: 1, EndLine: 4 }, "tsql guard: IF block never stripped when caret on inner DELETE");
        check(ifRes.Notes.Any(n => n.Contains("control-flow", StringComparison.OrdinalIgnoreCase)), "tsql guard: IF block emits control-flow note");

        var trySql = string.Join("\n",
        [
            "BEGIN TRY",
            "    SELECT 1 / 0;",
            "END TRY",
            "BEGIN CATCH",
            "    SELECT ERROR_MESSAGE();",
            "END CATCH"
        ]);
        var tryRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(trySql, Line: 2, Column: 8, Dialect: Providers.SqlServer), CancellationToken.None);
        check(tryRes.Found && tryRes.PrimaryRange is { StartLine: 1, EndLine: 6 }, "tsql guard: TRY...CATCH stays atomic");

        var procSql = string.Join("\n",
        [
            "CREATE OR ALTER PROCEDURE dbo.GetOrders",
            "AS",
            "BEGIN",
            "    SELECT 1;",
            "END"
        ]);
        var procRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(procSql, Line: 4, Column: 8, Dialect: Providers.SqlServer), CancellationToken.None);
        check(procRes.Found && procRes.PrimaryRange is { StartLine: 1, EndLine: 5 }, "tsql guard: CREATE PROCEDURE stays atomic");
        check(procRes.Notes.Any(n => n.Contains("routine", StringComparison.OrdinalIgnoreCase)), "tsql guard: CREATE PROCEDURE emits routine note");
    }

    private static async Task BigQueryStatementsAndDeclareVsParamAsync(Action<bool, string> check)
    {
        var sql = string.Join("\n",
        [
            "# Comment with ; semicolon",
            "DECLARE target_day DATE DEFAULT DATE '2026-01-01';",
            "DECLARE unused_var STRING DEFAULT '''ignored;text''';",
            "SELECT 1 AS first_query;",
            "WITH recent AS (",
            "  SELECT target_day AS d, @named_param AS p",
            ")",
            "SELECT * FROM recent;"
        ]);

        var resolved = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(sql, Line: 6, Column: 12, Dialect: Providers.BigQuery), CancellationToken.None);
        check(resolved.Found, "bq: CTE query found");
        check(resolved.PrimaryRange is { StartLine: 5, EndLine: 8 }, "bq: WITH ... SELECT atomic across lines 5..8");
        check(resolved.PreambleRanges.Count == 1 && resolved.PreambleRanges[0].StartLine == 2, "bq: includes referenced bare DECLARE target_day only");
        check(!resolved.EffectiveSql.Contains("unused_var", StringComparison.Ordinal), "bq: excludes unreferenced DECLARE");
        check(resolved.EffectiveSql.StartsWith("DECLARE target_day", StringComparison.Ordinal), "bq: DECLARE emitted at top of effectiveSql");

        // External @named_param alone with no bare DECLARE reference stays a single query (so free dryRun gives exact bytes!).
        var paramOnlySql = "DECLARE named_param INT64 DEFAULT 1;\nSELECT @named_param;";
        var paramOnly = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(paramOnlySql, Line: 2, Column: 10, Dialect: Providers.BigQuery), CancellationToken.None);
        check(paramOnly.PreambleRanges.Count == 0, "bq: @named_param does NOT match bare DECLARE named_param");
        check(paramOnly.IsSingleQuery, "bq: single query with @named_param reports IsSingleQuery = true");

        // Pipe query stays atomic & IsSingleQuery = true.
        var pipeSql = "SELECT 1;\nFROM `proj.ds.tbl`\n|> WHERE x > 0\n|> SELECT x;";
        var pipeRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(pipeSql, Line: 3, Column: 5, Dialect: Providers.BigQuery), CancellationToken.None);
        check(pipeRes.Found && pipeRes.PrimaryRange is { StartLine: 2, EndLine: 4 } && pipeRes.IsSingleQuery, "bq: pipe query resolves atomically as single query");

        // Scripting block stays atomic and emits note.
        var blockSql = "BEGIN\n  DECLARE x INT64 DEFAULT 1;\n  SELECT x;\nEND;";
        var blockRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(blockSql, Line: 3, Column: 5, Dialect: Providers.BigQuery), CancellationToken.None);
        check(blockRes.Found && blockRes.PrimaryRange is { StartLine: 1, EndLine: 4 }, "bq: BEGIN...END block stays atomic");
        check(blockRes.Notes.Any(n => n.Contains("scripting block", StringComparison.OrdinalIgnoreCase)), "bq: BEGIN...END emits scripting block note");
    }

    private static async Task BigQueryTempFunctionsAndTempTablesAsync(Action<bool, string> check)
    {
        var sql = string.Join("\n",
        [
            "CREATE TEMP FUNCTION helper(x INT64) AS (x + 1);",
            "DECLARE base_val INT64 DEFAULT 10;",
            "CREATE TEMP FUNCTION compute(y INT64) AS (helper(y) + base_val);",
            "CREATE TEMP TABLE scratch AS SELECT 1 AS id;",
            "SELECT compute(id) FROM scratch;"
        ]);

        // DECLARE emitted FIRST before CREATE TEMP FUNCTIONs; CREATE TEMP TABLE is never prepended and emits a calm note.
        var res = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(sql, Line: 5, Column: 10, Dialect: Providers.BigQuery), CancellationToken.None);
        check(res.Found, "bq temp: resolved");
        check(res.PreambleRanges.Count == 3, "bq temp: includes helper, base_val, compute (transitively)");
        check(res.EffectiveSql.StartsWith("DECLARE base_val", StringComparison.Ordinal), "bq temp: DECLARE hoisted to top before CREATE TEMP FUNCTION");
        check(res.EffectiveSql.Contains("CREATE TEMP FUNCTION helper", StringComparison.Ordinal)
            && res.EffectiveSql.Contains("CREATE TEMP FUNCTION compute", StringComparison.Ordinal), "bq temp: transitive temp functions included");
        check(!res.EffectiveSql.Contains("CREATE TEMP TABLE scratch", StringComparison.Ordinal), "bq temp: CREATE TEMP TABLE omitted by default");
        check(res.Notes.Any(n => n.Contains("Uses temp table scratch from line 4", StringComparison.Ordinal)), "bq temp: calm note cites scratch temp table line 4");

        // Verify lineMap accurately maps hoisted DECLARE (effective line 1 -> source line 2) and primary SELECT (effective line 4 -> source line 5)!
        check(QueryMessages.TranslateLine(res.LineMap, 1) == 2, "bq temp lineMap: eff line 1 -> source line 2 (hoisted DECLARE)");
        check(QueryMessages.TranslateLine(res.LineMap, 2) == 1, "bq temp lineMap: eff line 2 -> source line 1 (helper)");
        check(QueryMessages.TranslateLine(res.LineMap, 3) == 3, "bq temp lineMap: eff line 3 -> source line 3 (compute)");
        check(QueryMessages.TranslateLine(res.LineMap, 4) == 5, "bq temp lineMap: eff line 4 -> source line 5 (SELECT)");
    }

    private static void LineMapAndErrorTranslation(Action<bool, string> check)
    {
        var map = new List<LineMapSegment>
        {
            new(EffectiveStartLine: 1, SourceStartLine: 3, LineCount: 2),   // eff 1..2 -> src 3..4
            new(EffectiveStartLine: 3, SourceStartLine: 18, LineCount: 5)   // eff 3..7 -> src 18..22
        };

        // SQL Server QueryMessages.ScriptLine translation
        check(QueryMessages.ScriptLine(1, 1, 1, null, map) == 3, "lineMap tsql: eff line 1 -> src line 3");
        check(QueryMessages.ScriptLine(1, 1, 2, null, map) == 4, "lineMap tsql: eff line 2 -> src line 4");
        check(QueryMessages.ScriptLine(1, 1, 3, null, map) == 18, "lineMap tsql: eff line 3 -> src line 18");
        check(QueryMessages.ScriptLine(1, 1, 6, null, map) == 21, "lineMap tsql: eff line 6 -> src line 21");
        check(QueryMessages.ScriptLine(1, 1, 3, "dbo.MyProc", map) is null, "lineMap tsql: stored procedure error stays null");

        // BigQuery SqlService.EditorPositions translation
        var rewritten = SqlService.EditorPositions("Unrecognized name: foo at [4:12]; see also [1:5]", 1, 1, out var firstLine, map);
        check(rewritten == "Unrecognized name: foo at [19:12]; see also [3:5]", "lineMap bq: EditorPositions maps all [line:column] positions");
        check(firstLine == 19, "lineMap bq: EditorPositions returns first mapped editor line");

        // Bound enforcement: > 256 segments throws INVALID_PARAMS.
        var tooMany = Enumerable.Range(1, QueryMessages.MaxLineMapSegments + 1)
            .Select(i => new LineMapSegment(i, i, 1))
            .ToList();
        var threwOverCap = false;
        try { QueryMessages.ValidateLineMap(tooMany); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { threwOverCap = true; }
        check(threwOverCap, "lineMap: ValidateLineMap rejects > 256 segments");

        var threwBadBound = false;
        try { QueryMessages.ValidateLineMap([new LineMapSegment(0, 1, 1)]); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { threwBadBound = true; }
        check(threwBadBound, "lineMap: ValidateLineMap rejects non-positive segment bounds");

        // H4: Rejects end-line overflow (> 1,000,000) and overlapping / non-monotonic effective ranges.
        var threwEffOverflow = false;
        try { QueryMessages.ValidateLineMap([new LineMapSegment(QueryMessages.MaxLineNumber, 1, 2)]); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { threwEffOverflow = true; }
        check(threwEffOverflow, "lineMap H4: ValidateLineMap rejects effective end-line overflow");

        var threwSrcOverflow = false;
        try { QueryMessages.ValidateLineMap([new LineMapSegment(1, QueryMessages.MaxLineNumber, 2)]); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { threwSrcOverflow = true; }
        check(threwSrcOverflow, "lineMap H4: ValidateLineMap rejects source end-line overflow");

        var threwOverlap = false;
        try { QueryMessages.ValidateLineMap([new LineMapSegment(1, 1, 3), new LineMapSegment(3, 10, 1)]); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { threwOverlap = true; }
        check(threwOverlap, "lineMap H4: ValidateLineMap rejects overlapping effective ranges");

        var threwUnordered = false;
        try { QueryMessages.ValidateLineMap([new LineMapSegment(5, 5, 2), new LineMapSegment(1, 1, 2)]); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { threwUnordered = true; }
        check(threwUnordered, "lineMap H4: ValidateLineMap rejects non-ascending effective ranges");

        // M3: EditorPositions shifts column on effective line 1 when startColumn > 1 is supplied with lineMap without SourceStartColumn.
        var colMap = new List<LineMapSegment> { new(1, 12, 2) };
        var colRewritten = SqlService.EditorPositions("Syntax error at [1:5]; detail at [2:3]", 1, 10, out var colFirstLine, colMap);
        check(colRewritten == "Syntax error at [12:14]; detail at [13:3]" && colFirstLine == 12, "lineMap M3: EditorPositions applies startColumn on effective line 1");

        // Mid-line column mapping when preambles are hoisted (BigQuery single-line DECLARE + SELECT repro):
        // "DECLARE x INT64 DEFAULT 1; SELECT x + undefined_col;" -> SELECT starts at col 28, error at [2:12] maps to [1:39], while [1:5] stays [1:5].
        var bqInline = "DECLARE x INT64 DEFAULT 1; SELECT x + undefined_col;";
        var bqInlineRes = GoogleSqlScanner.ResolveStatement(bqInline, line: 1, column: 35);
        check(bqInlineRes.Found && bqInlineRes.LineMap.Count == 2
            && bqInlineRes.LineMap[0].SourceStartColumn == 1
            && bqInlineRes.LineMap[1].SourceStartColumn == 28,
            "lineMap mid-line: BigQuery emits sourceStartColumn 1 and 28 for same-line DECLARE + SELECT");
        var midLineRewritten = SqlService.EditorPositions("Unrecognized name: undefined_col at [2:12]; decl at [1:5]", 1, 28, out var midLineFirst, bqInlineRes.LineMap);
        check(midLineRewritten == "Unrecognized name: undefined_col at [1:39]; decl at [1:5]" && midLineFirst == 1,
            "lineMap mid-line: EditorPositions maps [2:12] -> [1:39] and keeps [1:5] -> [1:5]");
    }

    private static async Task ResultNameMarkersAndLineMapAsync(Action<bool, string> check)
    {
        // T-SQL preserves directly preceding /* #Name=... */ and -- #Name=... markers and maps ResultNamePlan lines through LineMap.
        var tsqlNamed = string.Join("\n",
        [
            "DECLARE @x INT = 42;",
            "SELECT 1 AS Ignored;",
            "",
            "/* #Name=\"Open orders\" */",
            "SELECT @x AS Orders;",
            "-- #Name=\"Second\"",
            "SELECT 2 AS Two;"
        ]);
        var tsqlRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(tsqlNamed, Line: 5, Column: 5, Dialect: Providers.SqlServer), CancellationToken.None);
        check(tsqlRes.Found && tsqlRes.EffectiveSql.Contains("/* #Name=\"Open orders\" */", StringComparison.Ordinal),
            "tsql #Name: preserves preceding block marker comment");
        check(!tsqlRes.EffectiveSql.Contains("Second", StringComparison.Ordinal),
            "tsql #Name: does not pull following statement's marker");
        var parsedBatches = SqlScript.Parse(tsqlRes.EffectiveSql, sourceStartLine: 1);
        var plan = await ResultNamePlan.BuildAsync(parsedBatches[0], sourceStartLine: 1, CancellationToken.None, tsqlRes.LineMap);
        check(plan is { Slots.Count: 1 } && plan.Slots[0].Name == "Open orders" && plan.Slots[0].Line == 4,
            "tsql #Name: ResultNamePlan binds 'Open orders' and maps marker line to source line 4 via LineMap");

        // T-SQL single-line -- #Name=... marker on second statement and /* #Name=... */ before ;WITH CTE.
        var tsqlLineMarker = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(tsqlNamed, Line: 7, Column: 5, Dialect: Providers.SqlServer), CancellationToken.None);
        check(tsqlLineMarker.Found && tsqlLineMarker.EffectiveSql.Contains("-- #Name=\"Second\"", StringComparison.Ordinal),
            "tsql #Name: preserves preceding -- #Name line marker");

        var tsqlCteNamed = "SELECT 1\n/* #Name=\"CTE Result\" */\n;WITH c AS (SELECT 2 AS v) SELECT v FROM c;";
        var tsqlCteRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(tsqlCteNamed, Line: 3, Column: 15, Dialect: Providers.SqlServer), CancellationToken.None);
        check(tsqlCteRes.Found && tsqlCteRes.EffectiveSql.Contains("/* #Name=\"CTE Result\" */", StringComparison.Ordinal),
            "tsql #Name: preserves marker directly before ;WITH CTE");

        // BigQuery preserves directly preceding #Name marker and maps BigQueryResultNamePlan lines through LineMap.
        var bqNamed = string.Join("\n",
        [
            "DECLARE target_day DATE DEFAULT DATE '2026-01-01';",
            "SELECT 1 AS ignored;",
            "",
            "/* #Name=\"Daily totals\" */",
            "SELECT target_day AS d;"
        ]);
        var bqRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(bqNamed, Line: 5, Column: 5, Dialect: Providers.BigQuery), CancellationToken.None);
        check(bqRes.Found && bqRes.EffectiveSql.Contains("/* #Name=\"Daily totals\" */", StringComparison.Ordinal),
            "bq #Name: preserves preceding block marker comment");
        var bqPlan = BigQueryResultNamePlan.Build(bqRes.EffectiveSql, sourceStartLine: 1, bqRes.LineMap);
        check(bqPlan is { Slots.Count: 1 }
            && bqPlan.Slots[0].Name == "Daily totals"
            && bqPlan.Slots[0].MarkerLine == 4
            && bqPlan.Slots[0].EditorLine == 5
            && bqPlan.Slots[0].StartLine == 3,
            "bq #Name: BigQueryResultNamePlan maps MarkerLine=4 & EditorLine=5 via LineMap while keeping submitted StartLine=3");

        // M7: Trailing #Name on previous statement's line (separated by blank line / unrelated comment) must NOT be stolen in either dialect.
        var trailingMarkerSql = "SELECT 1; -- #Name=\"Wrong\"\n\n-- unrelated\nSELECT 2;";
        var m7Tsql = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(trailingMarkerSql, Line: 4, Column: 4, Dialect: Providers.SqlServer), CancellationToken.None);
        check(m7Tsql.Found && !m7Tsql.EffectiveSql.Contains("Wrong", StringComparison.Ordinal) && m7Tsql.EffectiveSql == "SELECT 2;",
            "M7 tsql #Name: does not steal trailing #Name from previous statement's line or cross unrelated comment");

        var m7Bq = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(trailingMarkerSql, Line: 4, Column: 4, Dialect: Providers.BigQuery), CancellationToken.None);
        check(m7Bq.Found && !m7Bq.EffectiveSql.Contains("Wrong", StringComparison.Ordinal) && m7Bq.EffectiveSql == "SELECT 2;",
            "M7 bq #Name: does not steal trailing #Name from previous statement's line or cross unrelated comment");

        // L9: Caret directly on a BigQuery /* #Name="Second" */ line above SELECT 2 resolves SELECT 2 (matching T-SQL), not SELECT 1.
        var l9BqSql = "SELECT 1;\n/* #Name=\"Second\" */\nSELECT 2;";
        var l9Bq = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(l9BqSql, Line: 2, Column: 5, Dialect: Providers.BigQuery), CancellationToken.None);
        check(l9Bq.Found && l9Bq.EffectiveSql.Contains("SELECT 2;", StringComparison.Ordinal) && !l9Bq.EffectiveSql.Contains("SELECT 1;", StringComparison.Ordinal),
            "L9 bq #Name: caret on #Name comment line resolves following SELECT 2");
    }

    private static async Task AdversarialRegressionChecksAsync(Action<bool, string> check)
    {
        // C2: T-SQL parse error between or before valid statements must fail closed to FallbackBatch (never silently execute adjacent DELETE).
        var brokenBetween = "DELETE FROM dbo.Orders WHERE Id = 1;\nSELECT FROM;\nSELECT 2;";
        var c2a = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(brokenBetween, Line: 2, Column: 5, Dialect: Providers.SqlServer), CancellationToken.None);
        check(c2a.Found && c2a.FallbackToBatch == true, "C2: caret on broken SELECT FROM between DELETE and SELECT fails closed to FallbackBatch");
        check(c2a.EffectiveSql.Contains("SELECT FROM", StringComparison.Ordinal), "C2: brokenBetween fallback preserves full batch rather than isolating DELETE");

        var brokenBefore = "SELECT FROM;\nDELETE FROM dbo.Orders WHERE Id = 1;";
        var c2b = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(brokenBefore, Line: 1, Column: 5, Dialect: Providers.SqlServer), CancellationToken.None);
        check(c2b.Found && c2b.FallbackToBatch == true, "C2: caret on broken SELECT FROM before DELETE fails closed to FallbackBatch");
        check(c2b.EffectiveSql.Contains("SELECT FROM", StringComparison.Ordinal), "C2: brokenBefore fallback preserves full batch rather than isolating DELETE");

        // H1: BigQuery DECLARE ... DEFAULT (SELECT ...) and SET x = (WITH ...) fail closed cleanly instead of dropping DECLARE / hoisting stale values.
        var bqImpureDecl = "DECLARE x INT64 DEFAULT (SELECT COUNT(*) FROM ds.t);\nSELECT x;";
        var h1a = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(bqImpureDecl, Line: 2, Column: 5, Dialect: Providers.BigQuery), CancellationToken.None);
        check(!h1a.Found && string.IsNullOrEmpty(h1a.EffectiveSql), "H1: BigQuery DECLARE DEFAULT (SELECT ...) fails closed cleanly");
        check(h1a.Notes.Any(n => n.Contains("x", StringComparison.Ordinal) && n.Contains("line 1", StringComparison.Ordinal)), "H1: BigQuery impure DECLARE refusal names x and line 1");

        var bqImpureSet = "DECLARE y INT64;\nSET y = (WITH c AS (SELECT 1 AS v) SELECT v FROM c);\nSELECT y;";
        var h1b = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(bqImpureSet, Line: 3, Column: 5, Dialect: Providers.BigQuery), CancellationToken.None);
        check(!h1b.Found && string.IsNullOrEmpty(h1b.EffectiveSql), "H1: BigQuery SET with WITH/SELECT subquery fails closed cleanly");
        check(h1b.Notes.Any(n => n.Contains("y", StringComparison.Ordinal) && n.Contains("line 2", StringComparison.Ordinal)), "H1: BigQuery impure SET refusal names y and line 2");

        // Round 2 M1: Pure expressions containing FROM (EXTRACT, TRIM, SUBSTRING, IS DISTINCT FROM) ARE hoisted, while pipe subqueries `(FROM ...)` fail closed.
        var bqExtract = "DECLARE yr INT64 DEFAULT EXTRACT(YEAR FROM CURRENT_DATE());\nSELECT yr;";
        var r2Pure = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(bqExtract, Line: 2, Column: 4, Dialect: Providers.BigQuery), CancellationToken.None);
        check(r2Pure.Found && r2Pure.PreambleRanges.Count == 1 && r2Pure.EffectiveSql.StartsWith("DECLARE yr", StringComparison.Ordinal),
            "R2 M1: BigQuery DECLARE DEFAULT EXTRACT(YEAR FROM CURRENT_DATE()) is hoisted as pure");

        var bqPipeSubquery = "DECLARE n INT64 DEFAULT (FROM ds.t |> AGGREGATE COUNT(*));\nSELECT n;";
        var r2Impure = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(bqPipeSubquery, Line: 2, Column: 4, Dialect: Providers.BigQuery), CancellationToken.None);
        check(!r2Impure.Found && string.IsNullOrEmpty(r2Impure.EffectiveSql) && r2Impure.Notes.Any(n => n.Contains("n", StringComparison.Ordinal) && n.Contains("line 1", StringComparison.Ordinal)),
            "R2 M1: BigQuery DECLARE DEFAULT (FROM ds.t |> ...) pipe subquery fails closed naming n and line 1");

        // H3: 300 DECLAREs + unrelated DELETE + SELECT using all 300 MUST fail closed (Found=false, NEVER fall back to batch including DELETE!).
        var tsql300Lines = new List<string>(302);
        var sumTerms = new List<string>(300);
        for (var i = 1; i <= 300; i++)
        {
            tsql300Lines.Add($"DECLARE @v{i} INT = {i};");
            sumTerms.Add($"@v{i}");
        }
        tsql300Lines.Add("DELETE FROM dbo.T WHERE 1=0;");
        tsql300Lines.Add("SELECT " + string.Join(" + ", sumTerms) + ";");
        var h3Tsql = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(string.Join("\n", tsql300Lines), Line: 302, Column: 5, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!h3Tsql.Found && !h3Tsql.FallbackToBatch && string.IsNullOrEmpty(h3Tsql.EffectiveSql) && h3Tsql.Notes.Any(n => n.Contains("256", StringComparison.Ordinal)),
            "H3: T-SQL 300 DECLAREs + DELETE fails closed without including DELETE");

        var bq300Lines = new List<string>(302);
        var bqTerms = new List<string>(300);
        for (var i = 1; i <= 300; i++)
        {
            bq300Lines.Add($"DECLARE v{i} INT64 DEFAULT {i};");
            bqTerms.Add($"v{i}");
        }
        bq300Lines.Add("DELETE FROM ds.t WHERE FALSE;");
        bq300Lines.Add("SELECT " + string.Join(" + ", bqTerms) + ";");
        var h3Bq = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(string.Join("\n", bq300Lines), Line: 302, Column: 5, Dialect: Providers.BigQuery), CancellationToken.None);
        check(!h3Bq.Found && !h3Bq.FallbackToBatch && string.IsNullOrEmpty(h3Bq.EffectiveSql) && h3Bq.Notes.Any(n => n.Contains("256", StringComparison.Ordinal)),
            "H3: BigQuery 300 DECLAREs + DELETE fails closed without including DELETE");

        // Oversize T-SQL batch (> 262,144 chars) and deep parenthesis nesting (> 128) fail closed instead of running the full batch.
        var oversizeBatch = new string(' ', ResultNames.MaxParseChars + 10) + "\nDELETE FROM dbo.T WHERE 1=0;\nSELECT 1;";
        var oversizeRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(oversizeBatch, Line: 3, Column: 3, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!oversizeRes.Found && !oversizeRes.FallbackToBatch && string.IsNullOrEmpty(oversizeRes.EffectiveSql),
            "H3: T-SQL oversize batch fails closed without running full batch");

        var deepNesting = "SELECT " + new string('(', ResultNames.MaxParenDepth + 5) + "1" + new string(')', ResultNames.MaxParenDepth + 5) + ";\nDELETE FROM dbo.T WHERE 1=0;";
        var deepRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(deepNesting, Line: 1, Column: 3, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!deepRes.Found && !deepRes.FallbackToBatch && string.IsNullOrEmpty(deepRes.EffectiveSql),
            "H3: T-SQL deep parenthesis nesting fails closed without running full batch");

        // H5: SessionSet variable dependencies are hoisted in both T-SQL and BigQuery.
        var tsqlSessionVar = "DECLARE @rows INT = 10;\nSET ROWCOUNT @rows;\nSELECT 1;";
        var h5Tsql = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(tsqlSessionVar, Line: 3, Column: 4, Dialect: Providers.SqlServer), CancellationToken.None);
        check(h5Tsql.Found && h5Tsql.PreambleRanges.Count == 2 && h5Tsql.EffectiveSql.Contains("DECLARE @rows", StringComparison.Ordinal),
            "H5: T-SQL SET ROWCOUNT @rows hoists DECLARE @rows");

        var bqSessionVar = "DECLARE target_ds STRING DEFAULT 'analytics';\nSET @@dataset_id = target_ds;\nSELECT 1;";
        var h5Bq = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(bqSessionVar, Line: 3, Column: 4, Dialect: Providers.BigQuery), CancellationToken.None);
        check(h5Bq.Found && h5Bq.PreambleRanges.Count == 2 && h5Bq.EffectiveSql.StartsWith("DECLARE target_ds", StringComparison.Ordinal),
            "H5: BigQuery SET @@dataset_id = target_ds hoists DECLARE target_ds");

        // M2: Single-line fallback batch before GO has non-zero-width batchRange; unterminated preamble before THROW gets ';'; impure DECLARE emits note.
        var m2Fallback = "SELECT FROM\nGO\nSELECT 2;";
        var m2a = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(m2Fallback, Line: 1, Column: 4, Dialect: Providers.SqlServer), CancellationToken.None);
        check(m2a.Found && m2a.FallbackToBatch == true && m2a.BatchRange is { StartLine: 1, EndLine: 1, EndColumn: > 1 },
            "M2: single-line fallback batch before GO has non-zero-width EndColumn");

        var m2Throw = "DECLARE @code INT = 50001\nTHROW @code, 'boom', 1;";
        var m2b = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(m2Throw, Line: 2, Column: 4, Dialect: Providers.SqlServer), CancellationToken.None);
        check(m2b.Found && m2b.EffectiveSql.Contains("DECLARE @code INT = 50001;", StringComparison.Ordinal),
            "M2: unterminated preamble before THROW receives trailing semicolon");

        var m2ImpureDecl = "DECLARE @a INT = (SELECT 1);\nSELECT @a;";
        var m2c = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(m2ImpureDecl, Line: 2, Column: 4, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!m2c.Found && string.IsNullOrEmpty(m2c.EffectiveSql) && m2c.Notes.Any(n => n.Contains("@a", StringComparison.Ordinal) && n.Contains("line 1", StringComparison.Ordinal)),
            "M2: impure T-SQL DECLARE fails closed naming @a and line 1 (never causes Msg 137)");

        // M3: BigQuery temp.<fn>() qualified call hoists CREATE TEMP FUNCTION temp.<fn>.
        var m3TempFn = "CREATE TEMP FUNCTION temp.my_fn(x INT64) AS (x + 1);\nSELECT temp.my_fn(41);";
        var m3Res = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(m3TempFn, Line: 2, Column: 10, Dialect: Providers.BigQuery), CancellationToken.None);
        check(m3Res.Found && m3Res.PreambleRanges.Count == 1 && m3Res.EffectiveSql.Contains("CREATE TEMP FUNCTION temp.my_fn", StringComparison.Ordinal),
            "M3: BigQuery temp.my_fn() hoists CREATE TEMP FUNCTION temp.my_fn");

        // L1: Earlier GO batch temp scan ignores comments, strings, INSERT INTO #t, and recognizes [#bracketed]; GO@x is not a GO separator.
        var l1Temps = string.Join("\n",
        [
            "-- CREATE TABLE #commented (id INT);",
            "SELECT 'CREATE TABLE #quoted (id INT)';",
            "INSERT INTO #inserted VALUES (1);",
            "CREATE TABLE [#bracketed] (id INT);",
            "GO",
            "SELECT * FROM #commented JOIN #quoted ON 1=1 JOIN #inserted ON 1=1 JOIN [#bracketed] ON 1=1;"
        ]);
        var l1a = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(l1Temps, Line: 6, Column: 5, Dialect: Providers.SqlServer), CancellationToken.None);
        check(l1a.Found && l1a.Notes.Any(n => n.Contains("Uses #bracketed from line 4", StringComparison.Ordinal)),
            "L1: earlier-batch scan recognizes bracketed [#bracketed] creation");
        check(!l1a.Notes.Any(n => n.Contains("#commented", StringComparison.Ordinal) || n.Contains("#quoted", StringComparison.Ordinal) || n.Contains("#inserted", StringComparison.Ordinal)),
            "L1: earlier-batch scan ignores comments, string literals, and INSERT INTO #t");

        var l1GoAt = "DECLARE @x INT = 1;\nSELECT 1 AS GO@x;\nGO@x\nSELECT @x;";
        var l1b = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(l1GoAt, Line: 3, Column: 1, Dialect: Providers.SqlServer), CancellationToken.None);
        check(l1b.Found, "L1: GO@x is not mistaken for a GO batch separator line");
    }

    private static async Task StatefulPrimaryStatementChecksAsync(Action<bool, string> check)
    {
        // Exact review repro: replaying SET NOCOUNT ON while dropping UPDATE would reset @@ROWCOUNT to 0 and flip IF to INSERT!
        const string upsertSql = "SET NOCOUNT ON; UPDATE dbo.T SET v = 2 WHERE id = 1; IF @@ROWCOUNT = 0 INSERT dbo.T(id,v) VALUES (1,2);";
        var ifCol = upsertSql.IndexOf("IF ", StringComparison.Ordinal) + 1;
        var upsertRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(upsertSql, Line: 1, Column: ifCol, Dialect: Providers.SqlServer, IncludeBatchSetPreamble: true), CancellationToken.None);
        check(!upsertRes.Found && !upsertRes.FallbackToBatch && string.IsNullOrEmpty(upsertRes.EffectiveSql),
            "tsql stateful primary: SET NOCOUNT + omitted UPDATE + IF @@ROWCOUNT = 0 refuses isolation (Found=false, no EffectiveSql)");
        check(upsertRes.Notes.Any(n => n.Contains("@@ROWCOUNT", StringComparison.Ordinal)),
            "tsql stateful primary: @@ROWCOUNT refusal cites @@ROWCOUNT");

        var upsertNoSet = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(upsertSql, Line: 1, Column: ifCol, Dialect: Providers.SqlServer, IncludeBatchSetPreamble: false), CancellationToken.None);
        check(!upsertNoSet.Found && !upsertNoSet.FallbackToBatch && string.IsNullOrEmpty(upsertNoSet.EffectiveSql),
            "tsql stateful primary: IF @@ROWCOUNT = 0 also refuses isolation when IncludeBatchSetPreamble=false");

        // T-SQL @@ERROR, SCOPE_IDENTITY(), @@IDENTITY, ROWCOUNT_BIG(), @@TRANCOUNT, SESSION_CONTEXT() after omitted statements fail closed.
        var errSql = "UPDATE dbo.T SET v = 2 WHERE id = 1;\nIF @@ERROR <> 0 RAISERROR('Update failed', 16, 1);";
        var errRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(errSql, Line: 2, Column: 5, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!errRes.Found && string.IsNullOrEmpty(errRes.EffectiveSql) && errRes.Notes.Any(n => n.Contains("@@ERROR", StringComparison.Ordinal)),
            "tsql stateful primary: IF @@ERROR <> 0 after omitted UPDATE fails closed citing @@ERROR");

        var scopeIdSql = "INSERT INTO dbo.T(v) VALUES (1);\nSELECT SCOPE_IDENTITY();";
        var scopeIdRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(scopeIdSql, Line: 2, Column: 8, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!scopeIdRes.Found && string.IsNullOrEmpty(scopeIdRes.EffectiveSql) && scopeIdRes.Notes.Any(n => n.Contains("SCOPE_IDENTITY()", StringComparison.Ordinal)),
            "tsql stateful primary: SELECT SCOPE_IDENTITY() after omitted INSERT fails closed");

        var identitySql = "INSERT INTO dbo.T(v) VALUES (1);\nSELECT @@IDENTITY;";
        var identityRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(identitySql, Line: 2, Column: 8, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!identityRes.Found && string.IsNullOrEmpty(identityRes.EffectiveSql) && identityRes.Notes.Any(n => n.Contains("@@IDENTITY", StringComparison.Ordinal)),
            "tsql stateful primary: SELECT @@IDENTITY after omitted INSERT fails closed");

        var rowcountBigSql = "UPDATE dbo.T SET v = 2 WHERE id = 1;\nIF ROWCOUNT_BIG() = 0 INSERT dbo.T(id,v) VALUES (1,2);";
        var rowcountBigRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(rowcountBigSql, Line: 2, Column: 5, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!rowcountBigRes.Found && string.IsNullOrEmpty(rowcountBigRes.EffectiveSql) && rowcountBigRes.Notes.Any(n => n.Contains("ROWCOUNT_BIG()", StringComparison.Ordinal)),
            "tsql stateful primary: IF ROWCOUNT_BIG() after omitted UPDATE fails closed");

        var trancountSql = "BEGIN TRAN;\nUPDATE dbo.T SET v = 2 WHERE id = 1;\nIF @@TRANCOUNT > 0 COMMIT;";
        var trancountRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(trancountSql, Line: 3, Column: 5, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!trancountRes.Found && string.IsNullOrEmpty(trancountRes.EffectiveSql) && trancountRes.Notes.Any(n => n.Contains("@@TRANCOUNT", StringComparison.Ordinal)),
            "tsql stateful primary: IF @@TRANCOUNT > 0 after omitted BEGIN TRAN fails closed");

        var sessionCtxSql = "EXEC sys.sp_set_session_context N'tenant', 42;\nSELECT SESSION_CONTEXT(N'tenant');";
        var sessionCtxRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(sessionCtxSql, Line: 2, Column: 8, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!sessionCtxRes.Found && string.IsNullOrEmpty(sessionCtxRes.EffectiveSql) && sessionCtxRes.Notes.Any(n => n.Contains("SESSION_CONTEXT()", StringComparison.Ordinal)),
            "tsql stateful primary: SELECT SESSION_CONTEXT() after omitted EXEC fails closed");

        var contextInfoSql = "SET CONTEXT_INFO 0x01;\nSELECT CONTEXT_INFO();";
        var contextInfoRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(contextInfoSql, Line: 2, Column: 8, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!contextInfoRes.Found && string.IsNullOrEmpty(contextInfoRes.EffectiveSql) && contextInfoRes.Notes.Any(n => n.Contains("CONTEXT_INFO()", StringComparison.Ordinal)),
            "tsql stateful primary: SELECT CONTEXT_INFO() after omitted SET CONTEXT_INFO fails closed");

        var cursorStatusSql = "DECLARE c CURSOR FOR SELECT 1;\nOPEN c;\nSELECT CURSOR_STATUS('global', 'c');";
        var cursorStatusRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(cursorStatusSql, Line: 3, Column: 8, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!cursorStatusRes.Found && string.IsNullOrEmpty(cursorStatusRes.EffectiveSql) && cursorStatusRes.Notes.Any(n => n.Contains("CURSOR_STATUS()", StringComparison.Ordinal)),
            "tsql stateful primary: SELECT CURSOR_STATUS() after omitted cursor statements fails closed");

        var currentTranIdSql = "BEGIN TRAN;\nSELECT CURRENT_TRANSACTION_ID();";
        var currentTranIdRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(currentTranIdSql, Line: 2, Column: 8, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!currentTranIdRes.Found && string.IsNullOrEmpty(currentTranIdRes.EffectiveSql) && currentTranIdRes.Notes.Any(n => n.Contains("CURRENT_TRANSACTION_ID()", StringComparison.Ordinal)),
            "tsql stateful primary: SELECT CURRENT_TRANSACTION_ID() after omitted BEGIN TRAN fails closed");

        var dateFirstSql = "IF 1 = 1 SET DATEFIRST 1;\nSELECT @@DATEFIRST;";
        var dateFirstRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(dateFirstSql, Line: 2, Column: 8, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!dateFirstRes.Found && string.IsNullOrEmpty(dateFirstRes.EffectiveSql) && dateFirstRes.Notes.Any(n => n.Contains("@@DATEFIRST", StringComparison.Ordinal)),
            "tsql stateful primary: SELECT @@DATEFIRST after omitted conditional SET DATEFIRST fails closed");

        var hoistedSetRowCountSql = "UPDATE dbo.T SET v = 2 WHERE id = 1;\nSET ROWCOUNT @@ROWCOUNT;\nSELECT * FROM dbo.Orders;";
        var hoistedSetRowCountRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(hoistedSetRowCountSql, Line: 3, Column: 8, Dialect: Providers.SqlServer, IncludeBatchSetPreamble: true), CancellationToken.None);
        check(!hoistedSetRowCountRes.Found && string.IsNullOrEmpty(hoistedSetRowCountRes.EffectiveSql) && hoistedSetRowCountRes.Notes.Any(n => n.Contains("@@ROWCOUNT", StringComparison.Ordinal)),
            "tsql stateful primary: hoisted SET ROWCOUNT @@ROWCOUNT after omitted UPDATE fails closed");

        var hoistedSetDateFirstSql = "UPDATE dbo.T SET v = 2 WHERE id = 1;\nSET DATEFIRST @@ROWCOUNT;\nSELECT 1;";
        var hoistedSetDateFirstRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(hoistedSetDateFirstSql, Line: 3, Column: 5, Dialect: Providers.SqlServer, IncludeBatchSetPreamble: true), CancellationToken.None);
        check(!hoistedSetDateFirstRes.Found && string.IsNullOrEmpty(hoistedSetDateFirstRes.EffectiveSql) && hoistedSetDateFirstRes.Notes.Any(n => n.Contains("@@ROWCOUNT", StringComparison.Ordinal)),
            "tsql stateful primary: hoisted SET DATEFIRST @@ROWCOUNT after omitted UPDATE fails closed");

        var hoistedSetLockTimeoutSql = "UPDATE dbo.T SET v = 2 WHERE id = 1;\nSET LOCK_TIMEOUT @@ROWCOUNT;\nSELECT 1;";
        var hoistedSetLockTimeoutRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(hoistedSetLockTimeoutSql, Line: 3, Column: 5, Dialect: Providers.SqlServer, IncludeBatchSetPreamble: true), CancellationToken.None);
        check(!hoistedSetLockTimeoutRes.Found && string.IsNullOrEmpty(hoistedSetLockTimeoutRes.EffectiveSql) && hoistedSetLockTimeoutRes.Notes.Any(n => n.Contains("@@ROWCOUNT", StringComparison.Ordinal)),
            "tsql stateful primary: hoisted SET LOCK_TIMEOUT @@ROWCOUNT after omitted UPDATE fails closed");

        var errInTrySql = string.Join("\n",
        [
            "SELECT 1;",
            "BEGIN TRY",
            "    SELECT ERROR_MESSAGE();",
            "END TRY",
            "BEGIN CATCH",
            "    SELECT 1;",
            "END CATCH"
        ]);
        var errInTryRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(errInTrySql, Line: 3, Column: 8, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!errInTryRes.Found && string.IsNullOrEmpty(errInTryRes.EffectiveSql) && errInTryRes.Notes.Any(n => n.Contains("ERROR_MESSAGE()", StringComparison.Ordinal)),
            "tsql stateful primary: ERROR_MESSAGE() inside BEGIN TRY (before BEGIN CATCH) fails closed");

        // No prior statements (single-statement batch) and non-stateful server globals do NOT falsely refuse.
        var soloRowCount = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs("SELECT @@ROWCOUNT;", Line: 1, Column: 8, Dialect: Providers.SqlServer), CancellationToken.None);
        check(soloRowCount.Found && soloRowCount.EffectiveSql == "SELECT @@ROWCOUNT;",
            "tsql stateful primary: single-statement SELECT @@ROWCOUNT; succeeds");

        var soloServerName = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs("SELECT @@SERVERNAME;", Line: 1, Column: 8, Dialect: Providers.SqlServer), CancellationToken.None);
        check(soloServerName.Found && soloServerName.EffectiveSql == "SELECT @@SERVERNAME;",
            "tsql stateful primary: single-statement SELECT @@SERVERNAME; succeeds");

        var nonStatefulAfterOmitted = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs("SELECT 1;\nSELECT @@SERVERNAME, @@VERSION, @@SPID;", Line: 2, Column: 8, Dialect: Providers.SqlServer), CancellationToken.None);
        check(nonStatefulAfterOmitted.Found && nonStatefulAfterOmitted.EffectiveSql == "SELECT @@SERVERNAME, @@VERSION, @@SPID;",
            "tsql stateful primary: non-stateful @@SERVERNAME/@@VERSION/@@SPID after omitted statement succeeds");

        // Self-contained TRY...CATCH ERROR_MESSAGE() and routine definitions after omitted statements do NOT falsely refuse.
        var tryCatchAfterOmitted = string.Join("\n",
        [
            "SELECT 1;",
            "BEGIN TRY",
            "    SELECT 1 / 0;",
            "END TRY",
            "BEGIN CATCH",
            "    SELECT ERROR_MESSAGE();",
            "END CATCH"
        ]);
        var tryCatchRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(tryCatchAfterOmitted, Line: 3, Column: 8, Dialect: Providers.SqlServer), CancellationToken.None);
        check(tryCatchRes.Found && tryCatchRes.EffectiveSql.StartsWith("BEGIN TRY", StringComparison.Ordinal),
            "tsql stateful primary: self-contained TRY...CATCH ERROR_MESSAGE() after omitted statement succeeds");

        var procAfterGo = "SELECT 1;\nGO\nCREATE OR ALTER PROCEDURE dbo.UpsertT AS BEGIN UPDATE dbo.T SET v = 2; IF @@ROWCOUNT = 0 INSERT dbo.T(v) VALUES (2); END;";
        var procRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(procAfterGo, Line: 3, Column: 20, Dialect: Providers.SqlServer), CancellationToken.None);
        check(procRes.Found && procRes.EffectiveSql.StartsWith("CREATE OR ALTER PROCEDURE", StringComparison.Ordinal),
            "tsql stateful primary: CREATE PROCEDURE referencing @@ROWCOUNT in its own GO batch succeeds");

        // BigQuery equivalents: @@row_count, @@error.message, @@last_job_id, @@script.* after omitted statements fail closed.
        var bqUpsertSql = string.Join("\n",
        [
            "SET @@time_zone = 'UTC';",
            "UPDATE ds.t SET v = 2 WHERE id = 1;",
            "IF @@row_count = 0 THEN",
            "  INSERT INTO ds.t (id, v) VALUES (1, 2);",
            "END IF;"
        ]);
        var bqUpsertRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(bqUpsertSql, Line: 3, Column: 5, Dialect: Providers.BigQuery), CancellationToken.None);
        check(!bqUpsertRes.Found && !bqUpsertRes.FallbackToBatch && string.IsNullOrEmpty(bqUpsertRes.EffectiveSql)
            && bqUpsertRes.Notes.Any(n => n.Contains("@@row_count", StringComparison.Ordinal)),
            "bq stateful primary: IF @@row_count = 0 after omitted UPDATE fails closed citing @@row_count");

        var bqErrSql = "UPDATE ds.t SET v = 2 WHERE id = 1;\nSELECT @@error.message;";
        var bqErrRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(bqErrSql, Line: 2, Column: 8, Dialect: Providers.BigQuery), CancellationToken.None);
        check(!bqErrRes.Found && string.IsNullOrEmpty(bqErrRes.EffectiveSql)
            && bqErrRes.Notes.Any(n => n.Contains("@@error.message", StringComparison.Ordinal)),
            "bq stateful primary: SELECT @@error.message after omitted UPDATE fails closed citing @@error.message");

        var bqLastJobSql = "UPDATE ds.t SET v = 2 WHERE id = 1;\nSELECT @@last_job_id;";
        var bqLastJobRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(bqLastJobSql, Line: 2, Column: 8, Dialect: Providers.BigQuery), CancellationToken.None);
        check(!bqLastJobRes.Found && string.IsNullOrEmpty(bqLastJobRes.EffectiveSql)
            && bqLastJobRes.Notes.Any(n => n.Contains("@@last_job_id", StringComparison.Ordinal)),
            "bq stateful primary: SELECT @@last_job_id after omitted UPDATE fails closed");

        var bqSoloRowCount = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs("SELECT @@row_count;", Line: 1, Column: 8, Dialect: Providers.BigQuery), CancellationToken.None);
        check(bqSoloRowCount.Found && bqSoloRowCount.EffectiveSql == "SELECT @@row_count;",
            "bq stateful primary: single-statement SELECT @@row_count; succeeds");

        var bqNonStateful = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs("SELECT 1;\nSELECT @@time_zone;", Line: 2, Column: 8, Dialect: Providers.BigQuery), CancellationToken.None);
        check(bqNonStateful.Found && bqNonStateful.EffectiveSql == "SELECT @@time_zone;",
            "bq stateful primary: non-stateful @@time_zone after omitted statement succeeds");

        var bqSelfContainedException = string.Join("\n",
        [
            "SELECT 1;",
            "BEGIN",
            "  SELECT 1 / 0;",
            "EXCEPTION WHEN ERROR THEN",
            "  SELECT @@error.message;",
            "END;"
        ]);
        var bqExcRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(bqSelfContainedException, Line: 3, Column: 5, Dialect: Providers.BigQuery), CancellationToken.None);
        check(bqExcRes.Found && bqExcRes.EffectiveSql.StartsWith("BEGIN", StringComparison.Ordinal),
            "bq stateful primary: self-contained BEGIN...EXCEPTION @@error.message after omitted statement succeeds");

        var bqProcAfterOmitted = string.Join("\n",
        [
            "SELECT 1;",
            "CREATE OR REPLACE PROCEDURE ds.upsert_t()",
            "BEGIN",
            "  UPDATE ds.t SET v = 2 WHERE id = 1;",
            "  IF @@row_count = 0 THEN INSERT INTO ds.t (id, v) VALUES (1, 2); END IF;",
            "END;"
        ]);
        var bqProcRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(bqProcAfterOmitted, Line: 5, Column: 8, Dialect: Providers.BigQuery), CancellationToken.None);
        check(bqProcRes.Found && bqProcRes.EffectiveSql.StartsWith("CREATE OR REPLACE PROCEDURE", StringComparison.Ordinal),
            "bq stateful primary: CREATE PROCEDURE referencing @@row_count after omitted statement succeeds");

        // BigQuery H1 negative regressions: @@error.message in BEGIN body before EXCEPTION, non-reserved begin/exception columns,
        // and CASE ... END loop alias inside EXCEPTION must not spoof or leak exception handler depth.
        var bqErrBeforeException = string.Join("\n",
        [
            "UPDATE ds.t SET v = 2 WHERE id = 1;",
            "BEGIN",
            "  SELECT @@error.message;",
            "EXCEPTION WHEN ERROR THEN",
            "  SELECT 1;",
            "END;"
        ]);
        var bqErrBeforeExcRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(bqErrBeforeException, Line: 3, Column: 8, Dialect: Providers.BigQuery), CancellationToken.None);
        check(!bqErrBeforeExcRes.Found && string.IsNullOrEmpty(bqErrBeforeExcRes.EffectiveSql)
            && bqErrBeforeExcRes.Notes.Any(n => n.Contains("@@error.message", StringComparison.Ordinal)),
            "bq stateful primary: @@error.message in BEGIN body before EXCEPTION WHEN ERROR THEN fails closed");

        var bqNonReservedCols = "UPDATE ds.t SET v = 2 WHERE id = 1;\nSELECT begin, exception, @@error.message FROM ds.events;";
        var bqNonReservedRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(bqNonReservedCols, Line: 2, Column: 8, Dialect: Providers.BigQuery), CancellationToken.None);
        check(!bqNonReservedRes.Found && string.IsNullOrEmpty(bqNonReservedRes.EffectiveSql)
            && bqNonReservedRes.Notes.Any(n => n.Contains("@@error.message", StringComparison.Ordinal)),
            "bq stateful primary: non-reserved begin/exception column names cannot spoof EXCEPTION handler");

        var bqCaseEndLoopLeak = string.Join("\n",
        [
            "UPDATE ds.t SET v = 2 WHERE id = 1;",
            "IF TRUE THEN",
            "  BEGIN",
            "    SELECT 1 / 0;",
            "  EXCEPTION WHEN ERROR THEN",
            "    SELECT CASE WHEN 1 = 1 THEN 1 END loop;",
            "  END;",
            "  SELECT @@error.message;",
            "END IF;"
        ]);
        var bqCaseEndLoopRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(bqCaseEndLoopLeak, Line: 8, Column: 8, Dialect: Providers.BigQuery), CancellationToken.None);
        check(!bqCaseEndLoopRes.Found && string.IsNullOrEmpty(bqCaseEndLoopRes.EffectiveSql)
            && bqCaseEndLoopRes.Notes.Any(n => n.Contains("@@error.message", StringComparison.Ordinal)),
            "bq stateful primary: CASE ... END loop alias inside EXCEPTION does not leak exceptionDepth to trailing @@error.message");
    }

    private static async Task ScalingAndCancellationChecksAsync(Action<bool, string> check)
    {
        // Linear GoogleSQL worklist closure: 20,000 chained DECLAREs (~798 KB) must NOT blow up quadratically (previously 11-12 s).
        var chain = new List<string>(20_001) { "DECLARE v0 INT64 DEFAULT 1;" };
        for (var i = 1; i < 20_000; i++)
            chain.Add($"DECLARE v{i} INT64 DEFAULT v{i - 1} + 1;");
        chain.Add("SELECT v19999;");
        var chainSql = string.Join("\n", chain);
        var sw = Stopwatch.StartNew();
        var chainRes = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(chainSql, Line: 20_001, Column: 5, Dialect: Providers.BigQuery), CancellationToken.None);
        sw.Stop();
        check(!chainRes.Found && !chainRes.FallbackToBatch && chainRes.Notes.Any(n => n.Contains("256", StringComparison.Ordinal)),
            "perf bq: 20k chained DECLAREs fail closed cleanly at 256-segment cap");
        check(sw.ElapsedMilliseconds < 2_000, $"perf bq: 20k chained DECLAREs finished in {sw.ElapsedMilliseconds} ms (< 2000 ms, linear worklist)");

        // Cancellation token is honored immediately on both T-SQL and BigQuery.
        using var cancelledCts = new CancellationTokenSource();
        cancelledCts.Cancel();
        var tsqlCancelled = false;
        try { await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs("SELECT 1;", Line: 1, Column: 1, Dialect: Providers.SqlServer), cancelledCts.Token); }
        catch (OperationCanceledException) { tsqlCancelled = true; }
        check(tsqlCancelled, "perf cancel: T-SQL ResolveAsync honors CancellationToken");

        var bqCancelled = false;
        try { await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs("SELECT 1;", Line: 1, Column: 1, Dialect: Providers.BigQuery), cancelledCts.Token); }
        catch (OperationCanceledException) { bqCancelled = true; }
        check(bqCancelled, "perf cancel: BigQuery ResolveAsync honors CancellationToken");
    }

    private static async Task FormatModeChecksAsync(Action<bool, string> check)
    {
        // PR #1001 Must Fix #5: mode="format" resolves PrimaryRange despite execution-purity hazards (impure DECLARE,
        // table-variable DML, @@ROWCOUNT) and returns Found=false (never FallbackToBatch) on syntax errors.
        var impureDeclareSql = string.Join("\n",
        [
            "DECLARE @x INT = (SELECT COUNT(*) FROM dbo.Orders);",
            "SELECT @x, a FROM dbo.Orders o;",
            "SELECT 2;"
        ]);
        var execImpure = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(impureDeclareSql, Line: 2, Column: 8, Dialect: Providers.SqlServer), CancellationToken.None);
        var fmtImpure = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(impureDeclareSql, Line: 2, Column: 8, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
        check(!execImpure.Found && fmtImpure.Found && fmtImpure.PrimaryRange is { StartLine: 2, EndLine: 2 } && fmtImpure.PreambleRanges.Count == 0,
            $"PR1001 MF5 tsql format mode: impure DECLARE resolves line 2 cleanly (execFound={execImpure.Found}, fmtFound={fmtImpure.Found}, range={fmtImpure.PrimaryRange})");

        var tableVarDmlSql = string.Join("\n",
        [
            "DECLARE @t TABLE (Id INT);",
            "INSERT INTO @t VALUES (1);",
            "SELECT * FROM @t;",
            "SELECT 99;"
        ]);
        var fmtTableVar = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(tableVarDmlSql, Line: 3, Column: 5, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
        check(fmtTableVar.Found && fmtTableVar.PrimaryRange is { StartLine: 3, EndLine: 3 } && !fmtTableVar.FallbackToBatch,
            $"PR1001 MF5 tsql format mode: table-variable DML resolves line 3 cleanly (range={fmtTableVar.PrimaryRange})");

        var rowcountSql = "UPDATE dbo.T SET x = 1;\nSELECT @@ROWCOUNT;\nSELECT 2;";
        var fmtRowcount = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(rowcountSql, Line: 2, Column: 5, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
        check(fmtRowcount.Found && fmtRowcount.PrimaryRange is { StartLine: 2, EndLine: 2 },
            $"PR1001 MF5 tsql format mode: @@ROWCOUNT resolves line 2 cleanly (range={fmtRowcount.PrimaryRange})");

        var tsqlSyntaxErr = "SELECT FROM WHERE;\nSELECT 2;";
        var fmtTsqlErr = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(tsqlSyntaxErr, Line: 1, Column: 5, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
        check(!fmtTsqlErr.Found && !fmtTsqlErr.FallbackToBatch,
            "PR1001 MF5 tsql format mode: syntax error returns Found=false and never FallbackToBatch");

        // BigQuery format mode: impure DECLARE / SET resolves target statement cleanly, and syntax error returns Found=false
        var bqImpureSql = string.Join("\n",
        [
            "DECLARE keep DATE DEFAULT DATE '9999-12-31';",
            "SET keep = (SELECT MIN(d) FROM ds.archive);",
            "SELECT id FROM ds.orders o WHERE d < keep;",
            "SELECT 2;"
        ]);
        var execBqImpure = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(bqImpureSql, Line: 3, Column: 8, Dialect: Providers.BigQuery), CancellationToken.None);
        var fmtBqImpure = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(bqImpureSql, Line: 3, Column: 8, Dialect: Providers.BigQuery, Mode: "format"), CancellationToken.None);
        check(!execBqImpure.Found && fmtBqImpure.Found && fmtBqImpure.PrimaryRange is { StartLine: 3, EndLine: 3 } && fmtBqImpure.PreambleRanges.Count == 0,
            $"PR1001 MF5 bq format mode: impure SET resolves line 3 cleanly (execFound={execBqImpure.Found}, fmtFound={fmtBqImpure.Found}, range={fmtBqImpure.PrimaryRange})");

        var bqUnclosed = "SELECT 'unterminated";
        var fmtBqErr = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(bqUnclosed, Line: 1, Column: 5, Dialect: Providers.BigQuery, Mode: "format"), CancellationToken.None);
        check(!fmtBqErr.Found && !fmtBqErr.FallbackToBatch,
            "PR1001 MF5 bq format mode: lexical/syntax error returns Found=false and never FallbackToBatch");

        // PR #1001 R2 SF2: 300K GO-less T-SQL script in format mode resolves line 2 via script-boundary fallback (no execute refusal!)
        var big300kTsql = "SELECT 1;\nSELECT a b FROM dbo.T x;\n" + string.Concat(Enumerable.Repeat("SELECT 1234567890 AS col_value;\n", 10_000));
        var big300kExec = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(big300kTsql, Line: 2, Column: 8, Dialect: Providers.SqlServer, Mode: "execute"), CancellationToken.None);
        var big300kFmt = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(big300kTsql, Line: 2, Column: 8, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
        check(!big300kExec.Found && big300kFmt.Found && big300kFmt.PrimaryRange is { StartLine: 2, EndLine: 2 }
            && !big300kFmt.Notes.Any(n => n.Contains("execute", StringComparison.OrdinalIgnoreCase)),
            $"PR1001 R2 SF2 tsql: 300K GO-less batch resolves line 2 in format mode (execFound={big300kExec.Found}, fmtFound={big300kFmt.Found}, range={big300kFmt.PrimaryRange})");

        // PR #1001 R2 Audit Medium: oversized GO-less script starting with BEGIN TRANSACTION does not get stuck in beginDepth > 0
        var big300kBeginTran = "BEGIN TRANSACTION;\nSELECT a b FROM dbo.T x;\n" + string.Concat(Enumerable.Repeat("SELECT 1234567890 AS col_value;\n", 10_000));
        var big300kTranFmt = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(big300kBeginTran, Line: 2, Column: 8, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
        check(big300kTranFmt.Found && big300kTranFmt.PrimaryRange is { StartLine: 2, EndLine: 2 },
            $"PR1001 R2 Audit M2: 300K GO-less script starting with BEGIN TRANSACTION resolves line 2 cleanly (found={big300kTranFmt.Found}, range={big300kTranFmt.PrimaryRange})");

        // PR #1001 R2 SF2: T-SQL nesting depth limit in format mode uses formatting wording, never execution wording
        var deepParensTsql = "SELECT " + new string('(', 140) + "1" + new string(')', 140) + ";";
        var deepFmt = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(deepParensTsql, Line: 1, Column: 5, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
        check(!deepFmt.Found && deepFmt.Notes.Any(n => n.Contains("format", StringComparison.OrdinalIgnoreCase))
            && !deepFmt.Notes.Any(n => n.Contains("execute", StringComparison.OrdinalIgnoreCase)),
            $"PR1001 R2 SF2 tsql: deep paren refusal uses formatting wording in format mode (notes={string.Join("; ", deepFmt.Notes)})");

        // PR #1001 R2 SF2: BigQuery format mode only refuses lexer errors in or before the caret's statement (not on a later line)
        var bqLaterErr = "SELECT a b FROM ds.t x;\nSELECT 'unterminated";
        var bqLine1Fmt = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(bqLaterErr, Line: 1, Column: 8, Dialect: Providers.BigQuery, Mode: "format"), CancellationToken.None);
        var bqLine2Fmt = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(bqLaterErr, Line: 2, Column: 8, Dialect: Providers.BigQuery, Mode: "format"), CancellationToken.None);
        check(bqLine1Fmt.Found && bqLine1Fmt.PrimaryRange is { StartLine: 1, EndLine: 1 } && !bqLine2Fmt.Found,
            $"PR1001 R2 SF2 bq: lexer error on later line allows line 1 format and refuses line 2 (l1={bqLine1Fmt.Found}, l2={bqLine2Fmt.Found})");

        // PR #1001 R2 Nit: caret on comment/blank line between statements in format mode returns Found=false ('No statement at the caret.')
        var betweenSql = "SELECT 1;\n-- note\n\nSELECT 2;";
        var tsqlGapComment = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(betweenSql, Line: 2, Column: 3, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
        var tsqlGapBlank = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(betweenSql, Line: 3, Column: 1, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
        var bqGapComment = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(betweenSql, Line: 2, Column: 3, Dialect: Providers.BigQuery, Mode: "format"), CancellationToken.None);
        var bqGapBlank = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(betweenSql, Line: 3, Column: 1, Dialect: Providers.BigQuery, Mode: "format"), CancellationToken.None);
        check(!tsqlGapComment.Found && !tsqlGapBlank.Found && !bqGapComment.Found && !bqGapBlank.Found,
            "PR1001 R2 Nit: caret on comment or blank line between statements returns Found=false in format mode for both dialects");

        // PR #1001 R3 SF3: caret in leading indentation of a statement picks that statement in format mode (with & without semicolons, both dialects)
        const string tsqlIndentedSemi = "SELECT a b FROM t x;\n    SELECT c d FROM u y;";
        const string tsqlIndentedNoSemi = "SELECT a b FROM t x\n    SELECT c d FROM u y";
        const string bqIndentedSemi = "SELECT a b FROM t x;\n    SELECT c d FROM u y;";
        const string bqIndentedNoTrailingSemi = "SELECT a b FROM t x;\n    SELECT c d FROM u y";
        const string bqIndentedAfterComment = "-- header\n    SELECT c d FROM u y";

        foreach (var col in new[] { 1, 3 })
        {
            var rTsqlSemi = await StatementScopeResolver.ResolveAsync(
                new ResolveStatementArgs(tsqlIndentedSemi, Line: 2, Column: col, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
            check(rTsqlSemi.Found && rTsqlSemi.PrimaryRange is { StartLine: 2, StartColumn: 5, EndLine: 2, EndColumn: 25 },
                $"PR1001 R3 SF3 tsql (semi, col={col}): leading whitespace picks statement on line 2 (got found={rTsqlSemi.Found}, range={rTsqlSemi.PrimaryRange})");

            var rTsqlNoSemi = await StatementScopeResolver.ResolveAsync(
                new ResolveStatementArgs(tsqlIndentedNoSemi, Line: 2, Column: col, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
            check(rTsqlNoSemi.Found && rTsqlNoSemi.PrimaryRange is { StartLine: 2, StartColumn: 5, EndLine: 2, EndColumn: 24 },
                $"PR1001 R3 SF3 tsql (no-semi, col={col}): leading whitespace picks statement on line 2 (got found={rTsqlNoSemi.Found}, range={rTsqlNoSemi.PrimaryRange})");

            var rBqSemi = await StatementScopeResolver.ResolveAsync(
                new ResolveStatementArgs(bqIndentedSemi, Line: 2, Column: col, Dialect: Providers.BigQuery, Mode: "format"), CancellationToken.None);
            check(rBqSemi.Found && rBqSemi.PrimaryRange is { StartLine: 2, StartColumn: 5, EndLine: 2, EndColumn: 25 },
                $"PR1001 R3 SF3 bq (semi, col={col}): leading whitespace picks statement on line 2 (got found={rBqSemi.Found}, range={rBqSemi.PrimaryRange})");

            var rBqNoSemi = await StatementScopeResolver.ResolveAsync(
                new ResolveStatementArgs(bqIndentedNoTrailingSemi, Line: 2, Column: col, Dialect: Providers.BigQuery, Mode: "format"), CancellationToken.None);
            check(rBqNoSemi.Found && rBqNoSemi.PrimaryRange is { StartLine: 2, StartColumn: 5, EndLine: 2, EndColumn: 24 },
                $"PR1001 R3 SF3 bq (no trailing semi, col={col}): leading whitespace picks statement on line 2 (got found={rBqNoSemi.Found}, range={rBqNoSemi.PrimaryRange})");

            var rBqCommentNoSemi = await StatementScopeResolver.ResolveAsync(
                new ResolveStatementArgs(bqIndentedAfterComment, Line: 2, Column: col, Dialect: Providers.BigQuery, Mode: "format"), CancellationToken.None);
            check(rBqCommentNoSemi.Found && rBqCommentNoSemi.PrimaryRange is { StartLine: 2, StartColumn: 5, EndLine: 2, EndColumn: 24 },
                $"PR1001 R3 SF3 bq (comment + no semi, col={col}): leading whitespace picks statement on line 2 (got found={rBqCommentNoSemi.Found}, range={rBqCommentNoSemi.PrimaryRange})");
        }

        // Indented comment line still returns Found=false in both dialects
        const string indentedCommentBetween = "SELECT 1;\n    -- comment\n    SELECT 2;";
        var tsqlIndentedComment = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(indentedCommentBetween, Line: 2, Column: 1, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
        var bqIndentedComment = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(indentedCommentBetween, Line: 2, Column: 1, Dialect: Providers.BigQuery, Mode: "format"), CancellationToken.None);
        check(!tsqlIndentedComment.Found && !bqIndentedComment.Found,
            "PR1001 R3 SF3: indented comment-only line still returns Found=false in format mode for both dialects");

        // PR #1001 R3 SF5: oversized GO-less T-SQL format fallback without semicolons AND with semicolon-less neighbor
        var noSemi300k = string.Concat(Enumerable.Repeat("SELECT Total t FROM dbo.Orders o WHERE OrderId > 1\n", 5_883));
        check(noSemi300k.Length == 300_033, $"PR1001 R3 SF5 setup: no-semicolon script length is {noSemi300k.Length}");
        var noSemi300kFmt = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(noSemi300k, Line: 2, Column: 8, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
        check(noSemi300kFmt.Found && noSemi300kFmt.PrimaryRange is { StartLine: 2, StartColumn: 1, EndLine: 2, EndColumn: 51 },
            $"PR1001 R3 SF5a: 300K GO-less T-SQL script with NO semicolons resolves line 2 cleanly (found={noSemi300kFmt.Found}, range={noSemi300kFmt.PrimaryRange})");

        var filler10k = string.Concat(Enumerable.Repeat("SELECT 1234567890 AS col_value;\n", 10_000));
        foreach (var (label, head) in new[]
        {
            ("EXEC", "EXEC dbo.p"),
            ("IF BEGIN END", "IF @x = 1 BEGIN SELECT 1 one; END"),
            ("SELECT", "SELECT a b FROM dbo.T x"),
            ("BEGIN TRAN", "BEGIN TRAN t1")
        })
        {
            var neighborSql = head + "\nSELECT  c   d FROM dbo.U y;\n" + filler10k;
            var neighborFmt = await StatementScopeResolver.ResolveAsync(
                new ResolveStatementArgs(neighborSql, Line: 2, Column: 8, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
            check(neighborFmt.Found && neighborFmt.PrimaryRange is { StartLine: 2, StartColumn: 1, EndLine: 2, EndColumn: 28 },
                $"PR1001 R3 SF5b ({label}): semicolon-less neighbor does not merge into line 2 in oversized batch (found={neighborFmt.Found}, range={neighborFmt.PrimaryRange})");
        }

        // PR #1001 R3 Cert High #1: leading-whitespace override must NOT hijack a multi-line statement sharing its closing line with a 2nd statement
        const string sharedLineFrom = "SELECT 1\nFROM dbo.T; SELECT 2;";
        const string sharedLineIndent = "SELECT\n    1; SELECT 2;";

        // Normal T-SQL, Oversized T-SQL, and BigQuery
        var sharedFromTsql = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(sharedLineFrom, Line: 2, Column: 1, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
        check(sharedFromTsql.Found && sharedFromTsql.PrimaryRange is { StartLine: 1, StartColumn: 1, EndLine: 2, EndColumn: 12 },
            $"PR1001 R3 H1 tsql normal: SELECT 1\\nFROM dbo.T; SELECT 2; at (2,1) keeps stmt 0 (range={sharedFromTsql.PrimaryRange})");

        var sharedFromTsqlBig = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(sharedLineFrom + "\n" + filler10k, Line: 2, Column: 1, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
        check(sharedFromTsqlBig.Found && sharedFromTsqlBig.PrimaryRange is { StartLine: 1, StartColumn: 1, EndLine: 2, EndColumn: 12 },
            $"PR1001 R3 H1 tsql oversized: SELECT 1\\nFROM dbo.T; SELECT 2; at (2,1) keeps stmt 0 (range={sharedFromTsqlBig.PrimaryRange})");

        var sharedFromBq = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(sharedLineFrom, Line: 2, Column: 1, Dialect: Providers.BigQuery, Mode: "format"), CancellationToken.None);
        check(sharedFromBq.Found && sharedFromBq.PrimaryRange is { StartLine: 1, StartColumn: 1, EndLine: 2, EndColumn: 12 },
            $"PR1001 R3 H1 bq: SELECT 1\\nFROM dbo.T; SELECT 2; at (2,1) keeps stmt 0 (range={sharedFromBq.PrimaryRange})");

        foreach (var col in new[] { 1, 3 })
        {
            var siTsql = await StatementScopeResolver.ResolveAsync(
                new ResolveStatementArgs(sharedLineIndent, Line: 2, Column: col, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
            check(siTsql.Found && siTsql.PrimaryRange is { StartLine: 1, StartColumn: 1, EndLine: 2, EndColumn: 7 },
                $"PR1001 R3 H1 tsql normal: SELECT\\n    1; SELECT 2; at (2,{col}) keeps stmt 0 (range={siTsql.PrimaryRange})");

            var siTsqlBig = await StatementScopeResolver.ResolveAsync(
                new ResolveStatementArgs(sharedLineIndent + "\n" + filler10k, Line: 2, Column: col, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
            check(siTsqlBig.Found && siTsqlBig.PrimaryRange is { StartLine: 1, StartColumn: 1, EndLine: 2, EndColumn: 7 },
                $"PR1001 R3 H1 tsql oversized: SELECT\\n    1; SELECT 2; at (2,{col}) keeps stmt 0 (range={siTsqlBig.PrimaryRange})");

            var siBq = await StatementScopeResolver.ResolveAsync(
                new ResolveStatementArgs(sharedLineIndent, Line: 2, Column: col, Dialect: Providers.BigQuery, Mode: "format"), CancellationToken.None);
            check(siBq.Found && siBq.PrimaryRange is { StartLine: 1, StartColumn: 1, EndLine: 2, EndColumn: 7 },
                $"PR1001 R3 H1 bq: SELECT\\n    1; SELECT 2; at (2,{col}) keeps stmt 0 (range={siBq.PrimaryRange})");
        }

        // PR #1001 R3 Cert Medium #3: oversized no-semicolon T-SQL with caret inside WITH CTE, parenthesized WHERE/CASE, and IF ... BEGIN ... END
        var noSemiTail = string.Concat(Enumerable.Repeat("SELECT Total t FROM dbo.Orders o WHERE OrderId > 1\n", 5_883));
        var noSemiWithCte = "WITH cte AS (\n    SELECT Total t FROM dbo.Orders o\n)\nSELECT * FROM cte\n" + noSemiTail;
        var cteRes = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(noSemiWithCte, Line: 2, Column: 12, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
        check(cteRes.Found && cteRes.PrimaryRange is { StartLine: 1, StartColumn: 1, EndLine: 4, EndColumn: 18 },
            $"PR1001 R3 M3a: >262K no-semi T-SQL resolves caret inside WITH CTE body (found={cteRes.Found}, range={cteRes.PrimaryRange})");

        var noSemiParenWhere = "SELECT 1 FROM dbo.A\nSELECT Total t\nFROM dbo.Orders o\nWHERE (OrderId > 1 AND CASE WHEN Total > 0 THEN 1 ELSE 0 END = 1)\n" + noSemiTail;
        var parenRes = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(noSemiParenWhere, Line: 4, Column: 36, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
        check(parenRes.Found && parenRes.PrimaryRange is { StartLine: 2, StartColumn: 1, EndLine: 4, EndColumn: 66 },
            $"PR1001 R3 M3b: >262K no-semi T-SQL resolves caret inside parenthesized WHERE + CASE (found={parenRes.Found}, range={parenRes.PrimaryRange})");

        var noSemiIfBegin = "SELECT 1 FROM dbo.A\nIF @x = 1\nBEGIN\n    SELECT Total t FROM dbo.Orders o\nEND\n" + noSemiTail;
        var ifBeginRes = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(noSemiIfBegin, Line: 4, Column: 12, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
        check(ifBeginRes.Found && ifBeginRes.PrimaryRange is { StartLine: 2, StartColumn: 1, EndLine: 5, EndColumn: 4 },
            $"PR1001 R3 M3c: >262K no-semi T-SQL resolves caret inside IF ... BEGIN ... END block (found={ifBeginRes.Found}, range={ifBeginRes.PrimaryRange})");

        // PR #1001 R3 Cert Low #8: caret inside leading inline block comment on line 2 returns Found=false in oversized T-SQL (matching normal T-SQL & BigQuery)
        const string inlineBlockComment = "SELECT 1;\n    /* comment */ SELECT 2;";
        var inlineNormal = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(inlineBlockComment, Line: 2, Column: 8, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
        var inlineOversized = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(inlineBlockComment + "\n" + filler10k, Line: 2, Column: 8, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
        var inlineBq = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(inlineBlockComment, Line: 2, Column: 8, Dialect: Providers.BigQuery, Mode: "format"), CancellationToken.None);
        check(!inlineNormal.Found && !inlineOversized.Found && !inlineBq.Found,
            $"PR1001 R3 L8: caret inside leading /* comment */ returns Found=false across normal/oversized T-SQL and BigQuery (n={inlineNormal.Found}, o={inlineOversized.Found}, bq={inlineBq.Found})");

        // PR #1001 R4 MF1: oversized GO-less batches (both with `;` filler and without `;` filler) must match under-limit
        // ranges for UPDATE, multi-line UPDATE, CTE + UPDATE, MERGE (every line), INSERT ... EXEC, ALTER DATABASE ... SET,
        // and ALTER TABLE ... ALTER COLUMN.
        var noSemiFiller10k = string.Concat(Enumerable.Repeat("SELECT 1234567890 AS col_value\n", 10_000));
        var mf1Cases = new (string Label, string Head, (int Line, int Column)[] Carets)[]
        {
            ("one-line UPDATE", "UPDATE dbo.T SET a = 1 WHERE b = 2;", [(1, 1), (1, 3), (1, 10)]),
            ("multi-line UPDATE", "UPDATE dbo.T\nSET a = 1\nWHERE b = 2;", [(1, 3)]),
            ("UPDATE ... FROM", "UPDATE o\nSET o.a = 1\nFROM dbo.Orders o\nWHERE o.b = 2;", [(1, 3)]),
            ("CTE + UPDATE", "WITH c AS (SELECT 1 AS a)\nUPDATE c\nSET a = 1;", [(1, 3), (2, 3)]),
            ("MERGE", "MERGE dbo.Target AS t\nUSING dbo.Source AS s ON t.id = s.id\nWHEN MATCHED THEN UPDATE SET t.a = s.a\nWHEN NOT MATCHED THEN INSERT (id, a) VALUES (s.id, s.a);", [(1, 3), (2, 3), (3, 3), (4, 3)]),
            ("INSERT ... EXEC", "SELECT 1;\nINSERT INTO dbo.T (a) EXEC dbo.p;", [(2, 2)]),
            ("ALTER DATABASE ... SET", "ALTER DATABASE CURRENT\nSET RECOVERY SIMPLE;", [(1, 3)]),
            ("ALTER TABLE ... ALTER COLUMN", "ALTER TABLE dbo.T\nALTER COLUMN a INT NOT NULL;", [(1, 3)]),
            // Semicolon-less variants exercise starter-cut narrowing + continuation classification directly
            ("one-line UPDATE (no-semi)", "UPDATE dbo.T SET a = 1 WHERE b = 2", [(1, 1), (1, 10)]),
            ("multi-line UPDATE (no-semi)", "UPDATE dbo.T\nSET a = 1\nWHERE b = 2", [(1, 3)]),
            ("CTE + UPDATE (no-semi)", "WITH c AS (SELECT 1 AS a)\nUPDATE c\nSET a = 1", [(1, 3), (2, 3)]),
            ("INSERT ... EXEC (no-semi)", "SELECT 1\nINSERT INTO dbo.T (a) EXEC dbo.p", [(2, 2)]),
            ("ALTER DATABASE ... SET (no-semi)", "ALTER DATABASE CURRENT\nSET RECOVERY SIMPLE", [(1, 3)]),
            ("ALTER TABLE ... ALTER COLUMN (no-semi)", "ALTER TABLE dbo.T\nALTER COLUMN a INT NOT NULL", [(1, 3)])
        };
        foreach (var (label, head, carets) in mf1Cases)
        {
            var smallWithSemi = head + "\nSELECT 1234567890 AS col_value;\n";
            var bigWithSemi = head + "\n" + filler10k;
            var smallNoSemi = head + "\nSELECT 1234567890 AS col_value\n";
            var bigNoSemi = head + "\n" + noSemiFiller10k;

            foreach (var (line, col) in carets)
            {
                var expSemi = await StatementScopeResolver.ResolveAsync(
                    new ResolveStatementArgs(smallWithSemi, Line: line, Column: col, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
                var gotSemi = await StatementScopeResolver.ResolveAsync(
                    new ResolveStatementArgs(bigWithSemi, Line: line, Column: col, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
                check(expSemi.Found && gotSemi.Found && expSemi.PrimaryRange == gotSemi.PrimaryRange,
                    $"PR1001 R4 MF1 ({label}, semi-filler, {line}:{col}): matches under-limit range (exp={expSemi.PrimaryRange}, got={gotSemi.PrimaryRange}, notes={string.Join("; ", gotSemi.Notes)})");

                var expNoSemi = await StatementScopeResolver.ResolveAsync(
                    new ResolveStatementArgs(smallNoSemi, Line: line, Column: col, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
                var gotNoSemi = await StatementScopeResolver.ResolveAsync(
                    new ResolveStatementArgs(bigNoSemi, Line: line, Column: col, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
                check(expNoSemi.Found && gotNoSemi.Found && expNoSemi.PrimaryRange == gotNoSemi.PrimaryRange,
                    $"PR1001 R4 MF1 ({label}, no-semi-filler, {line}:{col}): matches under-limit range (exp={expNoSemi.PrimaryRange}, got={gotNoSemi.PrimaryRange}, notes={string.Join("; ", gotNoSemi.Notes)})");
            }
        }

        // PR #1001 R4 MF1 timing: 990K oversized UPDATE and MERGE stay well under 2000 ms
        var filler30k = string.Concat(Enumerable.Repeat("SELECT 1234567890 AS col_value;\n", 30_900));
        var big990kUpdate = "UPDATE dbo.T\nSET a = 1\nWHERE b = 2;\n" + filler30k;
        var big990kMerge = "MERGE dbo.Target AS t\nUSING dbo.Source AS s ON t.id = s.id\nWHEN MATCHED THEN UPDATE SET t.a = s.a\nWHEN NOT MATCHED THEN INSERT (id, a) VALUES (s.id, s.a);\n" + filler30k;
        check(big990kUpdate.Length > 980_000 && big990kUpdate.Length < 1_000_000,
            $"PR1001 R4 MF1 timing setup: 990K UPDATE length is {big990kUpdate.Length}");

        var swUpd = Stopwatch.StartNew();
        var big990kUpdRes = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(big990kUpdate, Line: 1, Column: 3, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
        swUpd.Stop();
        check(big990kUpdRes.Found && big990kUpdRes.PrimaryRange is { StartLine: 1, StartColumn: 1, EndLine: 3, EndColumn: 13 } && swUpd.ElapsedMilliseconds < 2_000,
            $"PR1001 R4 MF1 timing: 990K UPDATE resolved in {swUpd.ElapsedMilliseconds} ms (< 2000 ms, range={big990kUpdRes.PrimaryRange})");

        var swMrg = Stopwatch.StartNew();
        var big990kMrgRes = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(big990kMerge, Line: 2, Column: 3, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
        swMrg.Stop();
        check(big990kMrgRes.Found && big990kMrgRes.PrimaryRange is { StartLine: 1, StartColumn: 1, EndLine: 4, EndColumn: 57 } && swMrg.ElapsedMilliseconds < 2_000,
            $"PR1001 R4 MF1 timing: 990K MERGE resolved in {swMrg.ElapsedMilliseconds} ms (< 2000 ms, range={big990kMrgRes.PrimaryRange})");

        // PR #1001 R4 Cert Medium: exercise TryWidenStatementWindowEnd genuinely on an oversized no-semicolon
        // statement whose pass-1 starter cut fails to parse (`CREATE LOGIN [u] WITH PASSWORD = 'x'`, cut at `WITH`).
        const string widenHead = "CREATE LOGIN [u] WITH PASSWORD = 'x'";
        var smallWiden = widenHead + "\nSELECT 1234567890 AS col_value\n";
        var bigWiden = widenHead + "\n" + noSemiFiller10k;
        var widenTokens = SqlFormatLexer.Tokenize(bigWiden, SqlFormatDialect.Tsql, CancellationToken.None);
        TsqlFormatter.TryNarrowToEnclosingStatementWindow(
            widenTokens, segTokStart: 0, segStart: 0, segEnd: bigWiden.Length,
            relAbsStart: 0, relAbsEnd: 6, out var pass1Start, out var pass1End, keepTopLevelBlocks: true);
        var didWiden = TsqlFormatter.TryWidenStatementWindowEnd(
            widenTokens, bigWiden.Length, pass1Start, pass1End, ResultNames.MaxParseChars, out var pass2End);
        check(pass1Start == 0 && pass1End < widenHead.Length && didWiden && pass2End >= widenHead.Length,
            $"PR1001 R4 Cert M1 setup: pass-1 cut at WITH ({pass1Start}..{pass1End} < {widenHead.Length}) and TryWidenStatementWindowEnd widened to {pass2End}");

        var expWiden = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(smallWiden, Line: 1, Column: 3, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
        var swWiden = Stopwatch.StartNew();
        var gotWiden = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(bigWiden, Line: 1, Column: 3, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
        swWiden.Stop();
        check(expWiden.Found && gotWiden.Found && expWiden.PrimaryRange == gotWiden.PrimaryRange && swWiden.ElapsedMilliseconds < 2_000,
            $"PR1001 R4 Cert M1: oversized no-semi CREATE LOGIN WITH PASSWORD recovered via widen retry in {swWiden.ElapsedMilliseconds} ms (< 2000 ms, exp={expWiden.PrimaryRange}, got={gotWiden.PrimaryRange})");

        // Merge audit Low: TryWidenStatementWindowEnd must not cut prematurely at a starter keyword after `AT TIME ZONE`.
        // Keep `atTzSql.Length > maxWindowChars` so `segEnd <= maxEndOffset` is FALSE and `nextStarterEnd` is genuinely exercised.
        const string atTzHead = "SELECT GETDATE() AT TIME ZONE throw AS dt";
        var atTzSql = atTzHead + "\nSELECT 2\n" + new string(' ', 128) + "SELECT 3";
        var atTzTokens = SqlFormatLexer.Tokenize(atTzSql, SqlFormatDialect.Tsql, CancellationToken.None);
        var atTzZoneEnd = atTzHead.IndexOf("ZONE", StringComparison.Ordinal) + "ZONE".Length;
        var atTzSelect2Offset = atTzSql.IndexOf("SELECT 2", StringComparison.Ordinal);
        var atTzMaxWindowChars = atTzSelect2Offset + 32;
        var atTzWidened = TsqlFormatter.TryWidenStatementWindowEnd(
            atTzTokens, atTzSql.Length, winStart: 0, currentWinEnd: atTzZoneEnd, maxWindowChars: atTzMaxWindowChars, out var atTzEnd);
        check(atTzSql.Length > atTzMaxWindowChars && atTzWidened && atTzEnd == atTzSelect2Offset,
            $"Merge audit Low: TryWidenStatementWindowEnd skips AT TIME ZONE <starter> via nextStarterEnd (widened={atTzWidened}, end={atTzEnd}, expected={atTzSelect2Offset})");

        // PR #1001 R4 SF1: oversized fallback refuses module bodies (PROCEDURE/TRIGGER/VIEW) cut before batch end
        // instead of returning a truncated fragment, and uses 'statement exceeds' wording.
        var bigProcSemi = "CREATE PROCEDURE p AS\nSELECT a b FROM t x\nSELECT 2 two\n" + filler10k;
        var bigProcNoSemi = "CREATE PROCEDURE p AS\nSELECT a b FROM t x\nSELECT 2 two\n" + noSemiFiller10k;
        var bigTrig = "CREATE TRIGGER tr ON dbo.T AFTER INSERT AS\nSELECT a b FROM t x\nSELECT 2 two\n" + filler10k;
        var bigMidView = "SELECT 1;\nCREATE VIEW v AS SELECT 2 AS x;\n" + filler10k;

        foreach (var (label, sql, line, col) in new[]
        {
            ("CREATE PROCEDURE (semi filler)", bigProcSemi, 2, 3),
            ("CREATE PROCEDURE (no-semi filler)", bigProcNoSemi, 2, 3),
            ("CREATE TRIGGER", bigTrig, 2, 3),
            ("mid-batch CREATE VIEW", bigMidView, 2, 5)
        })
        {
            var modRes = await StatementScopeResolver.ResolveAsync(
                new ResolveStatementArgs(sql, Line: line, Column: col, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
            check(!modRes.Found && !modRes.FallbackToBatch
                && modRes.Notes.Any(n => n.Contains("statement exceeds", StringComparison.OrdinalIgnoreCase) && n.Contains("262,144", StringComparison.Ordinal)),
                $"PR1001 R4 SF1 ({label}): refuses truncated module body with statement parse-limit note (found={modRes.Found}, range={modRes.PrimaryRange}, notes={string.Join("; ", modRes.Notes)})");
        }

        // PR #1001 R4 Cert L1: caret on a leading comment line before a truncated CREATE PROCEDURE returns
        // 'No statement at the caret.' instead of the parse-limit refusal.
        var bigProcLeadingComment = "-- header\nCREATE PROCEDURE p AS\nSELECT 1;\n" + filler10k;
        var leadingCommentRes = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(bigProcLeadingComment, Line: 1, Column: 3, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
        check(!leadingCommentRes.Found && !leadingCommentRes.FallbackToBatch
            && leadingCommentRes.Notes.Any(n => n.Contains("No statement at the caret", StringComparison.OrdinalIgnoreCase))
            && !leadingCommentRes.Notes.Any(n => n.Contains("parse limit", StringComparison.OrdinalIgnoreCase)),
            $"PR1001 R4 Cert L1: leading comment before truncated CREATE PROCEDURE reports 'No statement at the caret.' (notes={string.Join("; ", leadingCommentRes.Notes)})");

        // PR #1001 R4 Nit: single statement > 262,144 chars reports 'statement exceeds' (not 'batch exceeds')
        var single270kStmt = "SELECT 1" + new string(' ', 270_000) + ";";
        var single270kRes = await StatementScopeResolver.ResolveAsync(
            new ResolveStatementArgs(single270kStmt, Line: 1, Column: 3, Dialect: Providers.SqlServer, Mode: "format"), CancellationToken.None);
        check(!single270kRes.Found && !single270kRes.FallbackToBatch
            && single270kRes.Notes.Any(n => n.Contains("statement exceeds", StringComparison.OrdinalIgnoreCase))
            && !single270kRes.Notes.Any(n => n.Contains("batch exceeds", StringComparison.OrdinalIgnoreCase)),
            $"PR1001 R4 Nit: >262K single statement reports 'statement exceeds' (notes={string.Join("; ", single270kRes.Notes)})");
    }

    private static async Task RpcDispatchAndValidationAsync(Action<bool, string> check)
    {
        using var service = new SqlService();
        check(service.Methods.Contains("language.resolveStatement"), "rpc: MethodNames includes language.resolveStatement");
        check(service.LaneOf("language.resolveStatement") == Protocol.RequestLane.Lookup, "rpc: language.resolveStatement runs on Lookup lane");
        check(Providers.Of("language.resolveStatement").Contains(Providers.SqlServer)
            && Providers.Of("language.resolveStatement").Contains(Providers.BigQuery), "rpc: language.resolveStatement serves both providers");

        var tsqlReq = JsonSerializer.SerializeToElement(new { sql = "DECLARE @a INT = 1;\nSELECT @a;", line = 2, column = 3, dialect = "sqlserver" }, Json);
        var tsqlRes = (ResolveStatementResult)await service.DispatchAsync("language.resolveStatement", tsqlReq, Json);
        check(tsqlRes.Found && tsqlRes.Dialect == Providers.SqlServer && tsqlRes.PreambleRanges.Count == 1, "rpc: dispatches T-SQL resolution");

        var bqReq = JsonSerializer.SerializeToElement(new { sql = "SELECT 1;\nSELECT 2;", line = 2, column = 3, dialect = "bigquery" }, Json);
        var bqRes = (ResolveStatementResult)await service.DispatchAsync("language.resolveStatement", bqReq, Json);
        check(bqRes.Found && bqRes.Dialect == Providers.BigQuery && bqRes.EffectiveSql == "SELECT 2;", "rpc: dispatches BigQuery resolution");

        var badLineReq = JsonSerializer.SerializeToElement(new { sql = "SELECT 1;", line = 0, column = 1, dialect = "sqlserver" }, Json);
        var rejected = false;
        try { await service.DispatchAsync("language.resolveStatement", badLineReq, Json); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { rejected = true; }
        check(rejected, "rpc: rejects line < 1 with INVALID_PARAMS");

        // PR #1001 R2 SF5: validate resolveStatement.mode ordinally (rejects 'FORMAT', 'bogus', 100k-char strings)
        foreach (var badMode in new[] { "FORMAT", "EXECUTE", "bogus", new string('x', 100_000) })
        {
            var badModeReq = JsonSerializer.SerializeToElement(new { sql = "SELECT 1;", line = 1, column = 1, dialect = "sqlserver", mode = badMode }, Json);
            var modeRejected = false;
            try { await service.DispatchAsync("language.resolveStatement", badModeReq, Json); }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { modeRejected = true; }
            check(modeRejected, $"PR1001 R2 SF5: rejects invalid resolveStatement.mode (len={badMode.Length}) with INVALID_PARAMS");
        }

        // PR #1001 R3 SF7: validate language.formatSql database parameter via RPC dispatch & FormatSqlAsync
        // (empty, blank, >1024, control, format, lone surrogate) and verify 1,024 chars succeeds
        var badFormatDbs = new (string Label, string Value, string ExpectedSubstr)[]
        {
            ("empty", "", "1,024"),
            ("whitespace", "   ", "1,024"),
            ("1025 chars", new string('a', 1_025), "1,024"),
            ("BEL control", "a\u0007b", "control or format"),
            ("LRM format", "a\u200Eb", "control or format")
        };
        foreach (var (label, badDb, expectedSubstr) in badFormatDbs)
        {
            var req = JsonSerializer.SerializeToElement(new { sql = "SELECT 1;", dialect = "sqlserver", database = badDb }, Json);
            var dbRejected = false;
            var msgMatched = false;
            try { await service.DispatchAsync("language.formatSql", req, Json); }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
            {
                dbRejected = true;
                msgMatched = ex.Message.Contains(expectedSubstr, StringComparison.OrdinalIgnoreCase);
            }
            check(dbRejected && msgMatched, $"PR1001 R3 SF7: language.formatSql rejects {label} database with INVALID_PARAMS");
        }

        // System.Text.Json rejects lone surrogates at JSON deserialize time; test FormatSqlAsync directly to cover the
        // MessagePack / C# surrogate guard (SqlService.Language.cs:227-228) as well.
        var surrogateRejected = false;
        var surrogateMsgMatched = false;
        try { await service.FormatSqlAsync(new FormatSqlArgs(Sql: "SELECT 1;", Dialect: Providers.SqlServer, Database: "\uD800"), CancellationToken.None); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
        {
            surrogateRejected = true;
            surrogateMsgMatched = ex.Message.Contains("surrogate", StringComparison.OrdinalIgnoreCase);
        }
        check(surrogateRejected && surrogateMsgMatched, "PR1001 R3 SF7: language.formatSql rejects lone surrogate database with INVALID_PARAMS");

        var maxLenDbReq = JsonSerializer.SerializeToElement(new { sql = "SELECT 1;", dialect = "sqlserver", database = new string('a', 1_024) }, Json);
        var maxLenDbRes = (FormatSqlResult)await service.DispatchAsync("language.formatSql", maxLenDbReq, Json);
        check(!maxLenDbRes.Aborted, "PR1001 R3 SF7: language.formatSql accepts 1,024-char database");
    }
}
