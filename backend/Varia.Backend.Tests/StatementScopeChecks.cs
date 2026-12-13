using System.Text.Json;
using Varia.Backend.BigQuery;
using Varia.Backend.Language;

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
        await TsqlTempTablesAndNonReplayableDmlAsync(check);
        await TsqlControlFlowAndRoutineGuardsAsync(check);
        await BigQueryStatementsAndDeclareVsParamAsync(check);
        await BigQueryTempFunctionsAndTempTablesAsync(check);
        LineMapAndErrorTranslation(check);
        await AdversarialRegressionChecksAsync(check);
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

    private static async Task TsqlTempTablesAndNonReplayableDmlAsync(Action<bool, string> check)
    {
        var sql = string.Join("\n",
        [
            "CREATE TABLE #orders (Id INT);",
            "INSERT INTO #orders VALUES (1);",
            "DECLARE @t TABLE (Id INT);",
            "INSERT INTO @t VALUES (2);",
            "DECLARE @dyn INT = 0;",
            "IF 1 = 1 SET @dyn = 5;",
            "SELECT o.Id, t.Id, @dyn FROM #orders o CROSS JOIN @t t;"
        ]);

        var resolved = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(sql, Line: 7, Column: 10, Dialect: Providers.SqlServer), CancellationToken.None);
        check(resolved.Found, "tsql temp/dml: resolved");
        check(!resolved.EffectiveSql.Contains("CREATE TABLE #orders", StringComparison.Ordinal), "tsql temp/dml: never replays CREATE TABLE #orders");
        check(!resolved.EffectiveSql.Contains("INSERT INTO #orders", StringComparison.Ordinal), "tsql temp/dml: never replays INSERT INTO #orders");
        check(!resolved.EffectiveSql.Contains("INSERT INTO @t", StringComparison.Ordinal), "tsql temp/dml: never replays INSERT INTO @t");
        check(!resolved.EffectiveSql.Contains("IF 1 = 1", StringComparison.Ordinal), "tsql temp/dml: never replays conditional SET inside IF");
        check(resolved.EffectiveSql.Contains("DECLARE @t TABLE (Id INT);", StringComparison.Ordinal), "tsql temp/dml: includes pure DECLARE @t TABLE");
        check(resolved.EffectiveSql.Contains("DECLARE @dyn INT = 0;", StringComparison.Ordinal), "tsql temp/dml: includes unconditional DECLARE @dyn");
        check(resolved.Notes.Any(n => n.Contains("Uses #orders from line 1", StringComparison.Ordinal)), "tsql temp/dml: reports calm #orders note with line 1");
        check(resolved.Notes.Any(n => n.Contains("@t", StringComparison.Ordinal) && n.Contains("line 4", StringComparison.Ordinal)), "tsql temp/dml: reports @t DML not replayed note");
        check(resolved.Notes.Any(n => n.Contains("@dyn", StringComparison.Ordinal) && n.Contains("line 6", StringComparison.Ordinal)), "tsql temp/dml: reports conditional @dyn assignment note");

        // SELECT ... INTO #tmp must also never be replayed and must report line number.
        var selectInto = "SELECT 1 AS Id INTO #stage;\nSELECT * FROM #stage;";
        var intoResolved = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(selectInto, Line: 2, Column: 5, Dialect: Providers.SqlServer), CancellationToken.None);
        check(!intoResolved.EffectiveSql.Contains("INTO #stage", StringComparison.Ordinal), "tsql select-into: never replays SELECT INTO #stage");
        check(intoResolved.Notes.Any(n => n.Contains("Uses #stage from line 1", StringComparison.Ordinal)), "tsql select-into: reports calm #stage note");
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

        // Default (includeTempTables = false): DECLARE emitted FIRST before CREATE TEMP FUNCTIONs; CREATE TEMP TABLE NOT prepended, note emitted.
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

        // Opt-in includeTempTables = true includes CREATE TEMP TABLE scratch.
        var withTemp = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(sql, Line: 5, Column: 10, Dialect: Providers.BigQuery, IncludeTempTables: true), CancellationToken.None);
        check(withTemp.EffectiveSql.Contains("CREATE TEMP TABLE scratch", StringComparison.Ordinal), "bq temp: opt-in includeTempTables prepends CREATE TEMP TABLE");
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

        // M3: EditorPositions shifts column on effective line 1 when startColumn > 1 is supplied with lineMap.
        var colMap = new List<LineMapSegment> { new(1, 12, 2) };
        var colRewritten = SqlService.EditorPositions("Syntax error at [1:5]; detail at [2:3]", 1, 10, out var colFirstLine, colMap);
        check(colRewritten == "Syntax error at [12:14]; detail at [13:3]" && colFirstLine == 12, "lineMap M3: EditorPositions applies startColumn on effective line 1");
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

        // H1: BigQuery DECLARE ... DEFAULT (SELECT ...) and SET x = (WITH ...) reject subqueries and emit advisory notes.
        var bqImpureDecl = "DECLARE x INT64 DEFAULT (SELECT COUNT(*) FROM ds.t);\nSELECT x;";
        var h1a = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(bqImpureDecl, Line: 2, Column: 5, Dialect: Providers.BigQuery), CancellationToken.None);
        check(h1a.Found && h1a.PreambleRanges.Count == 0, "H1: BigQuery DECLARE DEFAULT (SELECT ...) is not replayed as pure preamble");
        check(h1a.Notes.Any(n => n.Contains("x assigned at line 1 (not replayed)", StringComparison.Ordinal)), "H1: BigQuery impure DECLARE emits advisory note");

        var bqImpureSet = "DECLARE y INT64;\nSET y = (WITH c AS (SELECT 1 AS v) SELECT v FROM c);\nSELECT y;";
        var h1b = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(bqImpureSet, Line: 3, Column: 5, Dialect: Providers.BigQuery), CancellationToken.None);
        check(h1b.Found && !h1b.EffectiveSql.Contains("WITH c AS", StringComparison.Ordinal), "H1: BigQuery SET with WITH/SELECT subquery is not replayed");
        check(h1b.Notes.Any(n => n.Contains("y assigned at line 2 (not replayed)", StringComparison.Ordinal)), "H1: BigQuery impure SET emits advisory note");

        // Round 2 M1: Pure expressions containing FROM (EXTRACT, TRIM, SUBSTRING, IS DISTINCT FROM) ARE hoisted, while pipe subqueries `(FROM ...)` are rejected as impure.
        var bqExtract = "DECLARE yr INT64 DEFAULT EXTRACT(YEAR FROM CURRENT_DATE());\nSELECT yr;";
        var r2Pure = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(bqExtract, Line: 2, Column: 4, Dialect: Providers.BigQuery), CancellationToken.None);
        check(r2Pure.Found && r2Pure.PreambleRanges.Count == 1 && r2Pure.EffectiveSql.StartsWith("DECLARE yr", StringComparison.Ordinal),
            "R2 M1: BigQuery DECLARE DEFAULT EXTRACT(YEAR FROM CURRENT_DATE()) is hoisted as pure");

        var bqPipeSubquery = "DECLARE n INT64 DEFAULT (FROM ds.t |> AGGREGATE COUNT(*));\nSELECT n;";
        var r2Impure = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(bqPipeSubquery, Line: 2, Column: 4, Dialect: Providers.BigQuery), CancellationToken.None);
        check(r2Impure.Found && r2Impure.PreambleRanges.Count == 0 && r2Impure.Notes.Any(n => n.Contains("n assigned at line 1 (not replayed)", StringComparison.Ordinal)),
            "R2 M1: BigQuery DECLARE DEFAULT (FROM ds.t |> ...) pipe subquery is rejected as impure with note");

        // H3: 300 contiguous DECLARE statements exceed 256 preambleRanges even though coalesced lineMap has 1 segment -> must fall back cleanly.
        var tsql300Lines = new List<string>(301);
        var sumTerms = new List<string>(300);
        for (var i = 1; i <= 300; i++)
        {
            tsql300Lines.Add($"DECLARE @v{i} INT = {i};");
            sumTerms.Add($"@v{i}");
        }
        tsql300Lines.Add("SELECT " + string.Join(" + ", sumTerms) + ";");
        var h3Tsql = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(string.Join("\n", tsql300Lines), Line: 301, Column: 5, Dialect: Providers.SqlServer), CancellationToken.None);
        check(h3Tsql.Found && h3Tsql.FallbackToBatch == true && h3Tsql.PreambleRanges.Count == 0 && h3Tsql.LineMap.Count <= QueryMessages.MaxLineMapSegments,
            "H3: T-SQL 300 contiguous DECLAREs fall back instead of exceeding 256 preambleRanges");

        var bq300Lines = new List<string>(301);
        var bqTerms = new List<string>(300);
        for (var i = 1; i <= 300; i++)
        {
            bq300Lines.Add($"DECLARE v{i} INT64 DEFAULT {i};");
            bqTerms.Add($"v{i}");
        }
        bq300Lines.Add("SELECT " + string.Join(" + ", bqTerms) + ";");
        var h3Bq = await StatementScopeResolver.ResolveAsync(new ResolveStatementArgs(string.Join("\n", bq300Lines), Line: 301, Column: 5, Dialect: Providers.BigQuery), CancellationToken.None);
        check(h3Bq.Found && h3Bq.FallbackToBatch == true && h3Bq.PreambleRanges.Count == 0 && h3Bq.LineMap.Count <= QueryMessages.MaxLineMapSegments,
            "H3: BigQuery 300 contiguous DECLAREs fall back instead of exceeding 256 preambleRanges");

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
        check(m2c.Found && m2c.PreambleRanges.Count == 0 && m2c.Notes.Any(n => n.Contains("@a assigned at line 1 (not replayed)", StringComparison.Ordinal)),
            "M2: impure T-SQL DECLARE emits advisory note");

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
    }
}
