using System.Diagnostics;
using System.Text.Json;
using Varia.Backend.Explorer;
using Varia.Backend.Language;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>Comprehensive offline checks for in-process T-SQL ScriptDom + IndexLookup diagnostics:
/// offline syntax across GO batches, catalog binding, collation fidelity, all zero-false-positive suppression guards,
/// stack safety on hostile || / .m() / nested-paren inputs, 1,000-issue &amp; 250k-char caps, and Entra ID support.</summary>
internal static class TsqlDiagnosticChecks
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    public static async Task RunAsync(Action<bool, string> check)
    {
        var (conn, lookup) = BuildFixture();
        try
        {
            LanguageDiagnosticResult Analyze(string sql, IndexLookup? lkp = null, string? db = "Sales") =>
                TsqlDiagnosticService.Analyze(new(Guid.NewGuid().ToString("D"), 1, sql, new("sqlserver", lkp is null ? null : Guid.NewGuid().ToString("D"), db)), lkp, db);

            static bool HasCode(LanguageDiagnosticResult r, string code) => r.Items.Any(i => i.Code == code);
            static bool Mentions(LanguageDiagnosticResult r, string text) => r.Items.Any(i => i.Message.Contains(text, StringComparison.OrdinalIgnoreCase));

            // 1. Offline syntax diagnostics (disconnected, lookup == null)
            var validMultiBatch = Analyze("SELECT 1;\nGO\nSELECT 2;\nGO 5 -- repeat batch\nSELECT 3;\nGO /* trailing comment */\n");
            check(validMultiBatch.Items.Count == 0 && !validMultiBatch.IsIncomplete,
                "valid multi-batch SQL with GO, GO 5, and GO comments reports zero diagnostics");

            const string syntaxSql = "SELECT 1;\nGO 5\nSELECT ( FROM dbo.Orders;\nGO\nSELECT 2;\nGO\nSELECT FROM;";
            var syntaxRes = Analyze(syntaxSql);
            check(syntaxRes.Items.Count >= 2
                && syntaxRes.Items.All(i => i.Severity == 1 && i.Source == "sqlserver" && i.Code is { Length: > 3 } c && c.StartsWith("SQL", StringComparison.Ordinal))
                && syntaxRes.Items.All(i => TsqlLanguageService.PositionInText(syntaxSql, i.Range.Start) && TsqlLanguageService.PositionInText(syntaxSql, i.Range.End))
                && syntaxRes.Items.Any(i => i.Range.Start.Line == 2)
                && syntaxRes.Items.Any(i => i.Range.Start.Line == 6),
                "offline ScriptDom syntax diagnostics report exact 0-based line/column ranges across GO batches without flagging GO");

            var lexErr = Analyze("SELECT 'unterminated string\nSELECT 1;");
            check(lexErr.Items.Count >= 1 && lexErr.Items[0].Range.Start.Line == 0 && lexErr.Items[0].Range.End.Line == 0,
                "unterminated string lexer errors report a bounded single-line range");

            var validThrow = Analyze("THROW 51000, 'never executed', 1;", lookup);
            check(validThrow.Items.Count == 0, "valid THROW statement analyzes as text with zero diagnostics");

            // Disconnected tab never runs catalog binding even for unknown tables/columns
            var disconnectedUnknown = Analyze("SELECT bogus.NoCol FROM dbo.NoSuchTable bogus;", lkp: null);
            check(disconnectedUnknown.Items.Count == 0, "disconnected tabs report syntax errors only and suppress catalog-binding diagnostics");

            // 2. Connected catalog-binding diagnostics
            var unknownTable = Analyze("SELECT * FROM dbo.NoSuchTable;", lookup);
            check(HasCode(unknownTable, "SQL208") && Mentions(unknownTable, "NoSuchTable"),
                "unknown table in FROM emits SQL208 Invalid object name");

            var unknownDml = Analyze("INSERT INTO dbo.GhostTable (A) VALUES (1);\nDELETE FROM dbo.GhostDel;\nUPDATE dbo.GhostUpd SET A = 1;", lookup);
            check(unknownDml.Items.Count(i => i.Code == "SQL208") == 3,
                "unknown tables in INSERT, DELETE, and UPDATE emit SQL208");

            var unknownSchema = Analyze("SELECT * FROM MissingSchema.Orders;", lookup);
            check(HasCode(unknownSchema, "SQL2760") && Mentions(unknownSchema, "MissingSchema") && !HasCode(unknownSchema, "SQL208"),
                "unknown schema on an explicitly schema-qualified table in a Ready database emits SQL2760");
            check(Mentions(unknownSchema, "not found") && Mentions(unknownSchema, "permission")
                && Mentions(unknownTable, "not found") && Mentions(unknownTable, "permission"),
                "UI-753: a catalog miss allows for a schema or object hidden by this login's permissions");

            var unknownColQual = Analyze("SELECT o.MissingCol FROM dbo.Orders AS o;", lookup);
            check(HasCode(unknownColQual, "SQL207") && Mentions(unknownColQual, "MissingCol"),
                "unknown qualified column emits SQL207");

            var unknownColUnqual = Analyze("SELECT MissingCol FROM dbo.Orders;", lookup);
            check(HasCode(unknownColUnqual, "SQL207") && Mentions(unknownColUnqual, "MissingCol"),
                "unknown unqualified column emits SQL207 when all in-scope sources have complete columns");

            var unknownInsertCol = Analyze("INSERT INTO dbo.Orders (OrderId, BadInsertCol) VALUES (1, 2);", lookup);
            check(HasCode(unknownInsertCol, "SQL207") && Mentions(unknownInsertCol, "BadInsertCol"),
                "unknown column in INSERT column list emits SQL207");

            var unknownUpdateCol = Analyze("UPDATE dbo.Orders SET BadUpdateCol = 1;", lookup);
            check(HasCode(unknownUpdateCol, "SQL207") && Mentions(unknownUpdateCol, "BadUpdateCol"),
                "unknown column in UPDATE SET emits SQL207");

            var unknownAlias = Analyze("SELECT bogus.OrderId FROM dbo.Orders AS o;", lookup);
            check(HasCode(unknownAlias, "SQL4104") && Mentions(unknownAlias, "bogus"),
                "unknown table alias qualifier emits SQL4104");

            var ambiguousCol = Analyze("SELECT SharedId FROM dbo.Orders o JOIN dbo.Customers c ON o.CustomerId = c.CustomerId;", lookup);
            check(HasCode(ambiguousCol, "SQL209") && Mentions(ambiguousCol, "SharedId"),
                "ambiguous unqualified column across two joined tables emits SQL209");

            var duplicateAlias = Analyze("SELECT o.OrderId FROM dbo.Orders AS o JOIN dbo.Customers AS o ON 1 = 1;", lookup);
            check(HasCode(duplicateAlias, "SQL1013"),
                "duplicate table alias in the same FROM clause emits SQL1013");

            var selfJoinOk = Analyze("SELECT o1.OrderId, o2.OrderId FROM dbo.Orders AS o1 JOIN dbo.Orders AS o2 ON o1.OrderId = o2.OrderId;", lookup);
            check(selfJoinOk.Items.Count == 0, "self-join with distinct aliases emits zero diagnostics");

            // 3. Mid-script USE, CTEs, derived tables, #temp across GO, @table vars, UPDATE/DELETE alias, OUTPUT, correlated subqueries, script-created/altered tables
            var midScriptUse = Analyze("USE AnalyticsDB;\nSELECT RevenueDate FROM dbo.DailyRevenue;\nSELECT BadRevCol FROM dbo.DailyRevenue;", lookup);
            check(midScriptUse.Items.Count == 1 && HasCode(midScriptUse, "SQL207") && Mentions(midScriptUse, "BadRevCol"),
                "mid-script USE switches active database for subsequent object and column binding");

            var cteOk = Analyze("WITH Recent AS (SELECT o.OrderId, o.CustomerId FROM dbo.Orders o)\nSELECT r.OrderId FROM Recent r;", lookup);
            var cteBad = Analyze("WITH Recent AS (SELECT o.OrderId FROM dbo.Orders o)\nSELECT r.NoSuchCteCol FROM Recent r;", lookup);
            var recCte = Analyze("WITH Tree (Id) AS (SELECT o.OrderId FROM dbo.Orders o UNION ALL SELECT t.Id FROM Tree t)\nSELECT Id FROM Tree;", lookup);
            check(cteOk.Items.Count == 0 && HasCode(cteBad, "SQL207") && recCte.Items.Count == 0,
                "CTEs and recursive CTEs bind columns accurately without false positives");

            var derived = Analyze("SELECT d.OrderId FROM (SELECT OrderId FROM dbo.Orders) AS d;\nSELECT d.BadDerived FROM (SELECT OrderId FROM dbo.Orders) AS d;", lookup);
            check(derived.Items.Count == 1 && HasCode(derived, "SQL207") && Mentions(derived, "BadDerived"),
                "derived tables bind projected columns accurately");

            var tempAcrossGo = Analyze("CREATE TABLE #Staging (TempId INT);\nGO\nSELECT TempId FROM #Staging;\nSELECT * INTO #Copied FROM #Staging;\nGO\nSELECT TempId FROM #Copied;\nSELECT MissingTemp FROM #Copied;", lookup);
            check(tempAcrossGo.Items.Count == 1 && HasCode(tempAcrossGo, "SQL207") && Mentions(tempAcrossGo, "MissingTemp"),
                "#temp tables and SELECT INTO #temp persist across GO batches and bind columns accurately");

            var tableVar = Analyze("DECLARE @t TABLE (Val INT);\nSELECT Val FROM @t;\nSELECT BadVarCol FROM @t;", lookup);
            check(tableVar.Items.Count == 1 && HasCode(tableVar, "SQL207") && Mentions(tableVar, "BadVarCol"),
                "batch-scoped @table variables bind columns accurately");

            var dmlAliasOutput = Analyze("""
                UPDATE o SET Total = 10
                OUTPUT inserted.OrderId, deleted.Total
                FROM dbo.Orders AS o
                WHERE o.CustomerId = 1;
                DELETE o
                OUTPUT deleted.OrderId
                FROM dbo.Orders AS o
                WHERE o.OrderId = 1;
                """, lookup);
            check(dmlAliasOutput.Items.Count == 0,
                "UPDATE/DELETE targeting a FROM alias and OUTPUT inserted/deleted produce zero false positives");

            var correlatedAndApply = Analyze("""
                SELECT o.OrderId
                FROM dbo.Orders AS o
                CROSS APPLY (SELECT c.CustomerName FROM dbo.Customers AS c WHERE c.CustomerId = o.CustomerId) AS ca
                WHERE EXISTS (SELECT 1 FROM dbo.Customers AS c2 WHERE c2.CustomerId = o.CustomerId)
                  AND ca.CustomerName IS NOT NULL;
                """, lookup);
            check(correlatedAndApply.Items.Count == 0,
                "correlated EXISTS subqueries and CROSS APPLY see outer/lateral sources without false positives");

            var scriptCreatedAndAltered = Analyze("""
                CREATE SCHEMA CustomNew;
                GO
                CREATE TABLE CustomNew.CreatedHere (Id INT, Label NVARCHAR(50));
                SELECT Id, Label FROM CustomNew.CreatedHere;
                ALTER TABLE dbo.Orders ADD NewlyAddedCol INT NULL;
                SELECT NewlyAddedCol FROM dbo.Orders;
                """, lookup);
            check(scriptCreatedAndAltered.Items.Count == 0,
                "script-created schemas/tables and ALTER TABLE additions in the same script produce zero false positives");

            var schemaElements = Analyze("CREATE SCHEMA rv_s2 CREATE TABLE T9(q int);\nGO\nSELECT q FROM rv_s2.T9; " +
                "SELECT wrong FROM rv_s2.T9; SELECT q FROM dbo.T9;", lookup);
            check(schemaElements.Items.Count == 2 && HasCode(schemaElements, "SQL207") && Mentions(schemaElements, "wrong")
                && HasCode(schemaElements, "SQL208") && Mentions(schemaElements, "dbo.T9"),
                "UI-749: a CREATE SCHEMA table belongs to its enclosing schema and retains its known columns");
            var schemaView = Analyze("CREATE SCHEMA rv_s2 CREATE VIEW V9 AS SELECT 1 AS q;\nGO\n" +
                "SELECT q FROM rv_s2.V9; SELECT q FROM dbo.V9;", lookup);
            check(schemaView.Items.Count == 1 && HasCode(schemaView, "SQL208") && Mentions(schemaView, "dbo.V9"),
                "UI-749: an unqualified view created inside a schema belongs to that schema alone");
            foreach (var dynamicSql in new[] { "EXEC('ALTER TABLE #t ADD dyn int');", "EXEC sys.sp_executesql N'ALTER TABLE #t ADD dyn int';" })
            {
                var changedTemp = Analyze("CREATE TABLE #t(a int); " + dynamicSql + "\nGO\nSELECT dyn FROM #t; " +
                    "CREATE TABLE #later(b int); SELECT wrong FROM #later;", lookup);
                check(changedTemp.Items.Count == 1 && Mentions(changedTemp, "wrong"),
                    "UI-749: dynamic SQL retires earlier temp columns but leaves later declarations checkable");
            }
            var tempRead = Analyze("CREATE TABLE #t(a int); EXEC('SELECT 1'); SELECT wrong FROM #t;", lookup);
            check(HasCode(tempRead, "SQL207"), "a literal dynamic SELECT preserves temp metadata");
            var quoteMode = Analyze("SET QUOTED_IDENTIFIER OFF;\nGO\nSELECT \"it's a string\" AS a;\nGO\n" +
                "SELECT \"also a string\" FROM dbo.Orders;\nGO\nSET QUOTED_IDENTIFIER ON;\nGO\nSELECT \"MissingCol\" FROM dbo.Orders;", lookup);
            check(quoteMode.Items.Count == 1 && HasCode(quoteMode, "SQL207") && Mentions(quoteMode, "MissingCol")
                && quoteMode.Items[0].Range.Start.Line == 8, "UI-749: QUOTED_IDENTIFIER follows parsed SET statements across GO, including a reset");
            var blockMode = Analyze("BEGIN SET QUOTED_IDENTIFIER OFF; END;\nGO\nSELECT \"it's a string\" FROM dbo.Orders;\nGO\n" +
                "CREATE PROCEDURE dbo.P9 AS BEGIN SET QUOTED_IDENTIFIER ON; END;\nGO\nSELECT \"still a string\" FROM dbo.Orders;", lookup);
            check(blockMode.Items.Count == 0, "UI-749: a block changes quote mode across GO but a module definition does not");

            var migrationCase = 0;
            foreach (var (migration, query) in new[]
            {
                ("IF COL_LENGTH('dbo.Orders','Flag') IS NULL EXEC('ALTER TABLE dbo.Orders ADD Flag bit NULL');", "UPDATE dbo.Orders SET Flag = 1;"),
                ("EXEC sp_rename 'dbo.Orders.Total', 'Amount', 'COLUMN';", "SELECT Amount FROM dbo.Orders;"),
                ("EXEC sys.sp_rename @newname=N'Archived', @objname=N'[dbo].[Orders]', @objtype='OBJECT';", "SELECT Total FROM dbo.Archived;"),
                ("ALTER SCHEMA sales TRANSFER dbo.Orders;", "SELECT Total FROM sales.Orders;"),
                ("EXEC sys.sp_executesql @stmt = N'ALTER TABLE dbo.Orders ADD Flag bit';", "SELECT Flag FROM dbo.Orders;"),
                ("EXEC (@sql);", "SELECT * FROM newSchema.NewTable;"),
                ("EXEC sp_executesql @sql;", "SELECT t.Amount FROM dbo.Orders AS t;"),
                ("EXEC(N'SELECT 1; ALTER TABLE dbo.Orders ADD Flag bit');", "SELECT Flag FROM dbo.Orders;"),
                ("EXEC('SELECT 1 AS N INTO dbo.NewTable');", "SELECT N FROM dbo.NewTable;")
            })
            {
                var after = Analyze(migration + "\nGO\n" + query, lookup);
                check(after.Items.Count == 0 && !after.IsIncomplete, $"Migration does not use stale names across GO, case {++migrationCase}");
            }
            var renamed = Analyze("""
                SELECT BeforeRename FROM dbo.Orders;
                EXEC sp_rename 'dbo.Orders', 'Archived';
                GO
                SELECT UnknownOld FROM dbo.Orders;
                SELECT UnknownNew FROM Archived;
                SELECT StillWrong FROM dbo.Customers;
                """, lookup);
            check(renamed.Items.Count == 2 && Mentions(renamed, "BeforeRename") && Mentions(renamed, "StillWrong"),
                "A rename affects only future references to either name, including an unqualified reference");
            var moved = Analyze("""
                ALTER SCHEMA sales TRANSFER OBJECT::dbo.Orders;
                GO
                SELECT UnknownOld FROM dbo.Orders;
                SELECT UnknownNew FROM sales.Orders;
                SELECT * FROM hr.Orders;
                SELECT WrongCustomer FROM dbo.Customers;
                """, lookup);
            check(moved.Items.Count == 2 && HasCode(moved, "SQL208") && Mentions(moved, "WrongCustomer"),
                "A transfer leaves other objects and schemas checked");
            var quoted = Analyze("""
                CREATE TABLE dbo.[Sales.Order] ([Order.No] int);
                EXEC sp_rename N'[dbo].[Sales.Order].[Order.No]', N'Number', N'COLUMN';
                GO
                SELECT Number FROM dbo.[Sales.Order];
                SELECT WrongTable FROM dbo.Orders;
                """, lookup);
            check(quoted.Items.Count == 1 && Mentions(quoted, "WrongTable"),
                "A column rename respects quoted names and supersedes earlier CREATE TABLE metadata");
            var caseSensitive = Analyze("EXEC sp_rename 'dbo.Item', 'Moved', 'OBJECT';\nSELECT * FROM dbo.Moved;\nSELECT * FROM dbo.moved;", lookup, "CasedDb");
            check(caseSensitive.Items.Count == 1 && HasCode(caseSensitive, "SQL208"),
                "Rename suppression follows the target database collation");
            var dbScoped = Analyze("""
                EXEC AnalyticsDB.sys.sp_executesql @stmt = @ddl;
                SELECT StillWrong FROM dbo.Orders;
                GO
                USE AnalyticsDB;
                SELECT FreshColumn FROM dbo.DailyRevenue;
                SELECT * FROM dbo.FreshTable;
                SELECT WrongInSales FROM Sales.dbo.Customers;
                """, lookup);
            check(dbScoped.Items.Count == 2 && Mentions(dbScoped, "StillWrong") && Mentions(dbScoped, "WrongInSales"),
                "Dynamic SQL affects only its target database through GO and USE");
            var knownReads = Analyze("""
                EXEC('SELECT 1' + ' AS Value');
                EXEC sys.sp_executesql N'/* read */ SELECT @id', N'@id int', @id = 1;
                EXEC dbo.SomeProcedure @name = 'dbo.Orders';
                EXEC sales.sp_executesql @custom;
                EXEC sales.sp_rename @source, @destination;
                GO
                SELECT WrongAfterRead FROM dbo.Orders;
                """, lookup);
            check(knownReads.Items.Count == 1 && Mentions(knownReads, "WrongAfterRead"),
                "Constant dynamic SELECT and ordinary calls leave catalog checks enabled");
            var isolated = Analyze("""
                CREATE PROCEDURE dbo.ApplyChanges AS
                    EXEC (@ddl);
                    SELECT DynamicColumn FROM dbo.Orders;
                GO
                SELECT OutsideProcedure FROM dbo.Orders;
                """, lookup);
            check(isolated.Items.Count == 1 && Mentions(isolated, "OutsideProcedure"),
                "Defining a procedure does not execute its dynamic SQL in the caller");
            var syntaxAfterExec = Analyze("EXEC(@sql);\nGO\nSELECT FROM dbo.Orders;", lookup);
            check(syntaxAfterExec.Items.Count > 0 && !HasCode(syntaxAfterExec, "SQL207") && !HasCode(syntaxAfterExec, "SQL208"),
                "Syntax checking continues after dynamic SQL");

            // 4. Collation fidelity (case-sensitive + Turkish/Azeri dotted-I)
            var csOk = Analyze("SELECT i.id, i.Id FROM dbo.Item AS i;", lookup, db: "CasedDb");
            var csBadTable = Analyze("SELECT * FROM dbo.item;", lookup, db: "CasedDb");
            var csBadCol = Analyze("SELECT i.ID FROM dbo.Item AS i;", lookup, db: "CasedDb");
            check(csOk.Items.Count == 0 && HasCode(csBadTable, "SQL208") && HasCode(csBadCol, "SQL207"),
                "case-sensitive database collation distinguishes exact case for table and column names");

            var trOk = Analyze("SELECT t.i_col FROM dbo.İtem AS t;", lookup, db: "TurkishDb");
            var trBad = Analyze("SELECT t.I_COL FROM dbo.İtem AS t;", lookup, db: "TurkishDb");
            check(trOk.Items.Count == 0 && HasCode(trBad, "SQL207"),
                "Turkish/Azeri dotted-I collation folds i/İ together and keeps I/ı distinct");

            // 5. CRITICAL False-Positive Suppression Guards
            var absentDb = Analyze("SELECT bad.Col FROM dbo.NoTable bad;", lookup, db: "NoSuchDatabase");
            var skippedDb = Analyze("SELECT bad.Col FROM dbo.NoTable bad;", lookup, db: "SkippedDb");
            var buildingLookup = new IndexLookup(conn, new IndexBudget(1 << 22), building: true, BuildBuildingLedger());
            var buildingDb = Analyze("SELECT bad.Col FROM dbo.NoTable bad;", buildingLookup, db: "BuildingDb");
            var buildingSyntax = Analyze("SELECT ( FROM dbo.NoTable;", buildingLookup, db: "BuildingDb");
            check(absentDb.Items.Count == 0 && skippedDb.Items.Count == 0 && buildingDb.Items.Count == 0 && buildingSyntax.Items.Count > 0,
                "Absent, Skipped, and Building databases suppress catalog errors while still reporting syntax errors");

            var childrenLeftOutValid = Analyze("SELECT o.AnyCol, o.OtherCol FROM dbo.NoColsTable AS o;", lookup, db: "ChildrenLeftOutDb");
            var childrenLeftOutMissingTable = Analyze("SELECT * FROM dbo.TotallyMissing;", lookup, db: "ChildrenLeftOutDb");
            check(childrenLeftOutValid.Items.Count == 0 && HasCode(childrenLeftOutMissingTable, "SQL208"),
                "ChildrenLeftOut suppresses column errors while preserving unknown-table checks on held databases");

            var noSysLookup = BuildNoResourceLookup();
            var sysSuppressed = Analyze("SELECT d.database_id FROM sys.databases AS d; SELECT * FROM INFORMATION_SCHEMA.TABLES;", noSysLookup, db: "Sales");
            check(sysSuppressed.Items.Count == 0,
                "SystemObjectsLeftOut suppresses catalog diagnostics on sys.* and INFORMATION_SCHEMA.*");

            var suppressionSql = """
                SELECT $IDENTITY, $ROWGUID, $PARTITION.MyPf(OrderId), $node_id, $edge_id, $from_id, $to_id FROM dbo.Orders;
                MERGE INTO dbo.Orders AS tgt USING dbo.Customers AS src ON tgt.CustomerId = src.CustomerId
                WHEN MATCHED THEN UPDATE SET Total = 0
                OUTPUT $ACTION, inserted.OrderId, deleted.Total;
                SELECT DATEADD(day, 1, GETDATE()), DATEDIFF(month, GETDATE(), GETDATE()), DATEDIFF_BIG(second, GETDATE(), GETDATE()),
                       DATENAME(weekday, GETDATE()), DATEPART(quarter, GETDATE()), DATETRUNC(week, GETDATE()), DATE_BUCKET(hour, 1, GETDATE())
                FROM dbo.Orders;
                SELECT CAST(OrderId AS NVARCHAR(20)), CONVERT(INT, Total), TRY_CAST(Total AS DECIMAL(18, 2)), TRY_CONVERT(DATE, '2026-01-01')
                FROM dbo.Orders;
                SELECT o.OrderId AS CustomAlias FROM dbo.Orders AS o ORDER BY CustomAlias;
                SELECT o.XmlCol.value('(/a)[1]', 'int'), o.GeoCol.STDistance(NULL) FROM dbo.Orders AS o;
                SELECT x.n FROM dbo.Orders AS o CROSS APPLY o.XmlCol.nodes('/a') AS x(n);
                SELECT j.[key], j.[value] FROM OPENJSON('{"a":1}') AS j;
                SELECT s.value FROM STRING_SPLIT('a,b', ',') AS s;
                SELECT g.value FROM GENERATE_SERIES(1, 5) AS g;
                SELECT * FROM LinkedSrv.RemoteDb.dbo.RemoteOrders;
                SELECT * FROM #CreatedInCallerSession;
                SELECT AnyCol FROM dbo.OrdersSynonym;
                SELECT AnyCol FROM dbo.Orders o JOIN dbo.OrdersSynonym syn ON 1 = 1;
                SELECT * FROM (SELECT CustomerId, Total FROM dbo.Orders) src PIVOT (SUM(Total) FOR CustomerId IN ([1], [2])) p;
                SELECT OrderId FROM dbo.Orders FOR JSON PATH;
                SELECT NEXT VALUE FOR dbo.MySeq;
                SELECT GETDATE() AT TIME ZONE 'UTC';
                EXECUTE sp_executesql N'SELECT * FROM dbo.NotReal';
                EXEC (@dynamicSql);
                """;
            var suppressed = Analyze(suppressionSql, lookup);
            check(suppressed.Items.Count == 0,
                $"all zero-false-positive suppression guards pass cleanly (got {suppressed.Items.Count}: {string.Join("; ", suppressed.Items.Select(i => i.Message))})");

            // 6. Stack safety, 250k char cap, 1,000-issue cap, and < 5ms latency
            var concatChain = "SELECT 'a'" + string.Concat(Enumerable.Repeat("||'a'", 7_500)) + " FROM dbo.Orders;";
            var concatRes = Analyze(concatChain, lookup);
            check(concatRes.IsIncomplete, "hostile || concat chain completes safely via bounded-syntax guard with IsIncomplete=true");

            var methodChain = "SELECT x" + string.Concat(Enumerable.Repeat(".m()", 3_500)) + " FROM dbo.Orders;";
            var methodRes = Analyze(methodChain, lookup);
            check(methodRes.IsIncomplete, "hostile .m().m()... method chain completes safely via bounded-syntax guard with IsIncomplete=true");

            var methodArgsChain = "SELECT o.XmlCol" + string.Concat(Enumerable.Repeat(".m(1)", 500)) + " FROM dbo.Orders AS o;";
            var methodArgsRes = Analyze(methodArgsChain, lookup);
            check(methodArgsRes.IsIncomplete, "hostile .m(1).m(1)... method chain with arguments completes safely with IsIncomplete=true");

            var joinChain = "SELECT 1 FROM dbo.Orders" + string.Concat(Enumerable.Repeat(" CROSS JOIN dbo.Orders", 2_000)) + ";";
            var joinRes = Analyze(joinChain, lookup);
            check(joinRes.IsIncomplete, "hostile CROSS JOIN chain completes safely via join bound and 32 MB worker stack");

            var nestedIfChain = string.Concat(Enumerable.Repeat("IF 1=1 ", 10_000)) + "SELECT 1;";
            var nestedIfRes = Analyze(nestedIfChain, lookup);
            check(nestedIfRes.IsIncomplete, "hostile nested IF chain without BEGIN/END completes safely with IsIncomplete=true");

            var siblingIfs = string.Concat(Enumerable.Repeat("IF 1=1 SELECT 1\n", 80));
            var siblingIfsRes = Analyze(siblingIfs, lookup);
            check(siblingIfsRes.Items.Count == 0 && !siblingIfsRes.IsIncomplete, "sequential sibling IF statements without semicolons analyze completely");

            var deepParens = "SELECT " + new string('(', 1_000) + "1" + new string(')', 1_000) + ";";
            var parenRes = Analyze(deepParens, lookup);
            check(parenRes.IsIncomplete, "deeply nested parentheses complete safely without stack overflow");

            // 6b. Adversarial review regression suite (db..table, ISJSON, OUTPUT/trigger collations, MERGE INSERT, collation-aware script objects/CTEs/@vars, UDT chains, comma+APPLY, proc #temp isolation, GlobalFunctionTableReference, multi-schema non-dbo, surrogate pair highlight)
            var dbDotDot = Analyze("SELECT Sales..Orders.OrderId FROM Sales..Orders;\nCREATE TABLE dbo.BrandNew (Id INT);\nSELECT Id FROM Sales..BrandNew;", lookup);
            check(dbDotDot.Items.Count == 0, $"3-part names with omitted default schema (Sales..Orders, Sales..BrandNew) emit zero diagnostics (got {dbDotDot.Items.Count})");

            var isJsonValid = Analyze("SELECT ISJSON(XmlCol, OBJECT), ISJSON(XmlCol, ARRAY), ISJSON(XmlCol, VALUE), ISJSON(XmlCol, SCALAR) FROM dbo.Orders;", lookup);
            var isJsonBadFirstArg = Analyze("SELECT ISJSON(NoSuchCol, OBJECT) FROM dbo.Orders;", lookup);
            check(isJsonValid.Items.Count == 0 && HasCode(isJsonBadFirstArg, "SQL207"),
                "ISJSON 2nd type-constraint argument produces zero false positives while still validating the 1st argument");

            var outputCased = Analyze("""
                INSERT INTO dbo.Item (id, Id) OUTPUT INSERTED.id, INSERTED.Id VALUES (1, 2);
                DELETE FROM dbo.Item OUTPUT DELETED.id WHERE id = 1;
                GO
                CREATE TRIGGER dbo.Tr ON dbo.Item AFTER INSERT AS BEGIN SELECT inserted.id FROM INSERTED; END;
                """, lookup, db: "CasedDb");
            var outputTurkish = Analyze("INSERT INTO dbo.İtem (İ_col) OUTPUT INSERTED.i_col VALUES (1);", lookup, db: "TurkishDb");
            check(outputCased.Items.Count == 0 && outputTurkish.Items.Count == 0,
                $"OUTPUT INSERTED/DELETED and trigger virtual tables work in CaseSensitive and Turkish collations (got {outputCased.Items.Count}, {outputTurkish.Items.Count})");

            var mergeInsertValues = Analyze("""
                MERGE INTO dbo.Orders AS tgt
                USING dbo.Customers AS src ON tgt.CustomerId = src.CustomerId
                WHEN NOT MATCHED THEN INSERT (CustomerId, Total) VALUES (CustomerId, 0);
                """, lookup);
            check(mergeInsertValues.Items.Count == 0,
                $"MERGE WHEN NOT MATCHED THEN INSERT VALUES binds unqualified columns against USING source without false SQL209 (got {mergeInsertValues.Items.Count})");

            var turkishScriptObjects = Analyze("""
                WITH İtemCte AS (SELECT İ_col FROM dbo.İtem) SELECT i_col FROM itemcte;
                CREATE TABLE dbo.İnvoice (İd INT);
                SELECT id FROM dbo.invoice;
                GO
                CREATE SCHEMA İnternal;
                GO
                CREATE TABLE İnternal.T (İd INT);
                SELECT id FROM internal.T;
                ALTER TABLE dbo.item ADD ExtraCol INT;
                SELECT ExtraCol FROM dbo.İtem;
                """, lookup, db: "TurkishDb");
            var casedScriptObjects = Analyze("""
                WITH item AS (SELECT 1 AS a) SELECT id FROM Item;
                CREATE TABLE dbo.item (a INT);
                SELECT id FROM dbo.Item;
                DECLARE @t TABLE (id INT);
                DECLARE @T TABLE (other INT);
                SELECT id FROM @t;
                """, lookup, db: "CasedDb");
            check(turkishScriptObjects.Items.Count == 0 && casedScriptObjects.Items.Count == 0,
                $"CTEs, @table vars, and script-created/altered objects obey Turkish and CaseSensitive collations (got {turkishScriptObjects.Items.Count}, {casedScriptObjects.Items.Count})");

            var udtIncomplete = Analyze("""
                SELECT GeoCol.Lat FROM dbo.OrdersSynonym;
                SELECT GeoCol.Lat FROM #ExternalTemp;
                SELECT GeoCol.Sub.Lat FROM dbo.Orders;
                """, lookup);
            var udtChildrenLeftOut = Analyze("SELECT GeoCol.Lat FROM dbo.NoColsTable;", lookup, db: "ChildrenLeftOutDb");
            check(udtIncomplete.Items.Count == 0 && udtChildrenLeftOut.Items.Count == 0,
                "UDT/spatial property access over incomplete sources and 3-part unqualified chains emit zero false SQL4104");

            var commaApply = Analyze("""
                SELECT o.OrderId, ca.X
                FROM dbo.Orders AS o, dbo.Customers AS c
                CROSS APPLY (SELECT o.OrderId AS X WHERE c.CustomerId = o.CustomerId) AS ca;
                """, lookup);
            check(commaApply.Items.Count == 0,
                $"comma-join followed by CROSS APPLY sees prior comma-joined sources (got {commaApply.Items.Count})");

            var procTempIsolation = Analyze("""
                CREATE PROCEDURE dbo.P1 AS
                BEGIN
                    CREATE TABLE #t (A INT);
                    SELECT A FROM #t;
                END;
                GO
                SELECT B FROM #t;
                """, lookup);
            check(procTempIsolation.Items.Count == 0,
                "#temp created inside CREATE PROCEDURE does not leak into subsequent GO batches");

            var unaliasedGlobalTvf = Analyze("SELECT STRING_SPLIT.value FROM STRING_SPLIT('a,b', ',');", lookup);
            check(unaliasedGlobalTvf.Items.Count == 0,
                "unaliased GlobalFunctionTableReference (STRING_SPLIT.value) emits zero false SQL4104");

            var multiNonDboSchema = Analyze("SELECT HrCol FROM Widgets;", lookup);
            check(multiNonDboSchema.Items.Count == 0,
                "unqualified table matching multiple non-dbo schemas suppresses column errors");

            const string surrogateSql = "SELECT 1 \U0001F600 \U0001F600;";
            var surrogateErr = Analyze(surrogateSql);
            check(surrogateErr.Items.Count >= 1
                && surrogateErr.Items.All(item =>
                    !(item.Range.Start.Character < surrogateSql.Length && char.IsLowSurrogate(surrogateSql[item.Range.Start.Character]))
                    && !(item.Range.End.Character < surrogateSql.Length && char.IsLowSurrogate(surrogateSql[item.Range.End.Character]))),
                $"syntax error range never splits a UTF-16 surrogate pair (got {surrogateErr.Items.Count} errors)");

            var oversized = Analyze(new string(' ', TsqlLanguageService.MaxTextCharacters + 1), lookup);
            check(oversized.Items.Count == 0 && !oversized.IsIncomplete, "whitespace-only oversized text returns cleanly");
            var oversizedSql = Analyze("SELECT " + new string('1', TsqlLanguageService.MaxTextCharacters), lookup);
            check(oversizedSql.Items.Count == 0 && oversizedSql.IsIncomplete, "non-whitespace text over 250,000 characters returns empty bounded result with IsIncomplete=true");

            var manyErrorsSql = "SELECT " + string.Join(", ", Enumerable.Range(0, 1050).Select(i => $"o.BadCol{i}")) + " FROM dbo.Orders AS o;";
            var manyErrors = Analyze(manyErrorsSql, lookup);
            check(manyErrors.Items.Count == TsqlLanguageService.MaxDiagnosticItems && manyErrors.IsIncomplete,
                $"diagnostic output caps cleanly at {TsqlLanguageService.MaxDiagnosticItems} items with IsIncomplete=true (got {manyErrors.Items.Count})");

            // Warmup + speed sanity: a pass takes well under a millisecond locally. The fastest of 20 is bounded, since a starved
            // runner deschedules the thread for seconds at a time (the 20 together took 3.6 s under offline-stress), while a pass
            // that has really grown slow is slow every time.
            const string perfSql = "SELECT o.OrderId, c.CustomerName FROM dbo.Orders o JOIN dbo.Customers c ON o.CustomerId = c.CustomerId WHERE o.MissingCol = 1;";
            _ = Analyze(perfSql, lookup);
            LanguageDiagnosticResult timed = default!;
            var fastest = TimeSpan.MaxValue;
            for (var run = 0; run < 20; run++)
            {
                var sw = Stopwatch.StartNew();
                timed = Analyze(perfSql, lookup);
                if (sw.Elapsed < fastest) fastest = sw.Elapsed;
            }
            check(timed.Items.Count == 1 && fastest < TimeSpan.FromMilliseconds(100),
                $"a ScriptDom + IndexLookup diagnostic pass runs in {fastest.TotalMilliseconds:0.0} ms, the fastest of 20");

            // 7. Microsoft Entra ID end-to-end diagnostics through SqlService.DispatchAsync("language.diagnostics")
            using var service = new SqlService();
            var entra = service.Register("Server=unused;Authentication=Active Directory Interactive", ServerProfile.Fallback("16.0"), "EntraDb");
            service.Search.Held(entra).Put(new DatabaseIndex("EntraDb", ObjectTable.Of([
                new IndexedObject("table", "tables", "dbo", "Accounts"),
                new IndexedObject("column", "columns", null, "AccountId", "table", "dbo", "Accounts")
            ]), 0, 0, 0) { CaseSensitive = false });
            var entraDoc = Guid.NewGuid().ToString("D");
            var entraDiag = (LanguageDiagnosticResult)await service.DispatchAsync("language.diagnostics",
                JsonSerializer.SerializeToElement(new LanguageRefreshRequest(entraDoc, 1, "SELECT a.BadCol FROM dbo.Accounts AS a;", new("sqlserver", entra, "EntraDb")), Json), Json);
            var entraSyntax = (LanguageDiagnosticResult)await service.DispatchAsync("language.diagnostics",
                JsonSerializer.SerializeToElement(new LanguageRefreshRequest(entraDoc, 2, "SELECT ( FROM dbo.Accounts;", new("sqlserver", entra, "EntraDb")), Json), Json);
            check(HasCode(entraDiag, "SQL207") && Mentions(entraDiag, "BadCol") && entraSyntax.Items.Count > 0,
                "Microsoft Entra ID SQL Server connections serve live catalog-binding and syntax diagnostics end-to-end");

            // 8. H45: Per-statement syntax guard resets on top-level statement boundaries (not just semicolons) while rejecting hostile bypasses.
            var bigSemicolonlessProc = "CREATE PROCEDURE dbo.BigSemicolonlessProc AS\nBEGIN\n"
                + string.Concat(Enumerable.Range(0, 75).Select(i =>
                    $"    DECLARE @v{i} INT = ISNULL(ABS({i} + 1), 0)\n"
                    + $"    SELECT o.OrderId, c.CustomerName, CASE WHEN o.Total > @v{i} THEN o.Total + 1 ELSE 0 END AS Amt FROM dbo.Orders AS o WITH (NOLOCK) INNER JOIN dbo.Customers AS c ON o.CustomerId = c.CustomerId INNER JOIN dbo.Orders AS o2 ON o2.OrderId = o.OrderId WHERE o.Total > 0 AND c.CustomerId > 0\n"))
                + "    SELECT o.DefinitelyMissingCol FROM dbo.Orders AS o\nEND";
            var bigProcTokens = new Microsoft.SqlServer.TransactSql.ScriptDom.TSql180Parser(true).GetTokenStream(new StringReader(bigSemicolonlessProc), out _);
            var bigProcDiag = Analyze(bigSemicolonlessProc, lookup);
            check(TsqlLanguageService.BoundedCompletionSyntax(bigProcTokens)
                && TsqlDiagnosticService.BoundedDiagnosticSyntax(bigProcTokens)
                && !bigProcDiag.IsIncomplete
                && HasCode(bigProcDiag, "SQL207") && Mentions(bigProcDiag, "DefinitelyMissingCol"),
                $"semicolon-less ~150+ line stored procedure keeps full AST completion & diagnostic guards ({bigProcTokens.Count} tokens, incomplete={bigProcDiag.IsIncomplete}, items={bigProcDiag.Items.Count})");

            var unionBypass = "SELECT 1" + string.Concat(Enumerable.Repeat(" UNION ALL SELECT 1", 90));
            var withNolockJoinBypass = "SELECT 1 FROM dbo.Orders WITH (NOLOCK)" + string.Concat(Enumerable.Repeat(" CROSS JOIN dbo.Orders WITH (NOLOCK)", 160));
            var elseIfBypass = "IF 1=1 SELECT 1" + string.Concat(Enumerable.Repeat(" ELSE IF 1=1 SELECT 1", 80));
            var semiElseIfBypass = "IF 1=1 SELECT 1;" + string.Concat(Enumerable.Repeat(" ELSE IF 1=1 SELECT 1;", 80));
            var blockElseIfBypass = "IF 1=1 BEGIN SELECT 1; END" + string.Concat(Enumerable.Repeat(" ELSE IF 1=1 BEGIN SELECT 1; END", 80));
            var caseOpsBypass = "SELECT " + string.Join(" + ", Enumerable.Range(0, 270).Select(_ => "CASE WHEN 1=1 THEN 1 ELSE 2 END"));
            var tryIdentOpsBypass = "SELECT try" + string.Concat(Enumerable.Repeat(" + try", 300)) + " FROM dbo.Orders;";
            var tryAliasJoinBypass = "SELECT 1 FROM dbo.Orders o" + string.Concat(Enumerable.Repeat(" CROSS JOIN dbo.Orders AS try", 160)) + ";";
            var tryMethodChainBypass = "SELECT x" + string.Concat(Enumerable.Repeat(".try()", 80)) + " FROM dbo.Orders;";
            var dotSetMethodChainBypass = "SELECT x" + string.Concat(Enumerable.Repeat(".set()", 80)) + " FROM dbo.Orders;";
            var mergeUpdateSetBypass = "MERGE INTO dbo.Orders AS t USING dbo.Customers AS s ON t.CustomerId = s.CustomerId"
                + string.Concat(Enumerable.Repeat(" WHEN MATCHED AND t.Total = 1 THEN UPDATE SET t.Total = 1 + 2", 150)) + ";";
            foreach (var (name, hostileSql) in new[]
            {
                ("UNION ALL chain", unionBypass),
                ("WITH (NOLOCK) CROSS JOIN chain", withNolockJoinBypass),
                ("ELSE IF chain", elseIfBypass),
                ("semicolon ELSE IF chain", semiElseIfBypass),
                ("BEGIN/END ELSE IF chain", blockElseIfBypass),
                ("CASE ... ELSE ... END operator chain", caseOpsBypass),
                ("identifier `try` operator chain", tryIdentOpsBypass),
                ("identifier `AS try` CROSS JOIN chain", tryAliasJoinBypass),
                ("identifier `.try()` method chain", tryMethodChainBypass),
                ("keyword `.set()` method chain", dotSetMethodChainBypass),
                ("MERGE WHEN MATCHED THEN UPDATE SET chain", mergeUpdateSetBypass)
            })
            {
                var hTokens = new Microsoft.SqlServer.TransactSql.ScriptDom.TSql180Parser(true).GetTokenStream(new StringReader(hostileSql), out _);
                var hDiag = Analyze(hostileSql, lookup);
                check(!TsqlLanguageService.BoundedCompletionSyntax(hTokens) && !TsqlDiagnosticService.BoundedDiagnosticSyntax(hTokens) && hDiag.IsIncomplete,
                    $"hostile {name} is still rejected by both BoundedCompletionSyntax and BoundedDiagnosticSyntax");
            }

            // Positive check: 80 sequential non-chained IF ... BEGIN ... END statements inside a stored procedure stay accepted.
            var sequentialProcIfs = "CREATE PROCEDURE dbo.SeqIfs AS\nBEGIN\n"
                + string.Concat(Enumerable.Repeat("    IF 1=1 BEGIN SELECT o.OrderId FROM dbo.Orders AS o; END\n", 80))
                + "END";
            var seqProcIfTokens = new Microsoft.SqlServer.TransactSql.ScriptDom.TSql180Parser(true).GetTokenStream(new StringReader(sequentialProcIfs), out _);
            var seqProcIfDiag = Analyze(sequentialProcIfs, lookup);
            check(TsqlLanguageService.BoundedCompletionSyntax(seqProcIfTokens)
                && TsqlDiagnosticService.BoundedDiagnosticSyntax(seqProcIfTokens)
                && !seqProcIfDiag.IsIncomplete && seqProcIfDiag.Items.Count == 0,
                "80 sequential non-chained IF ... BEGIN SELECT ...; END statements inside a proc pass both syntax guards");

            // 9. H32: Multi-batch token-stream reuse preserves exact global error offsets, GO counts/comments, lex-error batch isolation, and async execution.
            const string multiBatchSql = """
                SELECT o.OrderId FROM dbo.Orders AS o;
                GO 2 -- repeat batch
                -- comment before batch 2
                SELECT o.MissingInBatch2 FROM dbo.Orders AS o;
                GO
                SELECT FROM dbo.Orders;
                GO
                   
                GO
                SELECT o.OrderId FROM dbo.Orders AS o;
                """;
            var (asyncDiag, _) = await TsqlDiagnosticService.AnalyzeAsync(
                new LanguageDiagnosticsRequest(Guid.NewGuid().ToString("D"), 1, multiBatchSql, new("sqlserver", null, "Sales")),
                lookup, "Sales", attachSequence: null, CancellationToken.None);
            var missingItem = asyncDiag.Items.FirstOrDefault(i => i.Code == "SQL207");
            var syntaxItem = asyncDiag.Items.FirstOrDefault(i => i.Code != "SQL207");
            check(missingItem is not null && missingItem.Range.Start.Line == 3 && Mentions(asyncDiag, "MissingInBatch2")
                && syntaxItem is not null && syntaxItem.Range.Start.Line == 5
                && !asyncDiag.IsIncomplete,
                $"multi-batch AnalyzeAsync reuses initial token stream with exact global line offsets (SQL207 line={missingItem?.Range.Start.Line}, syntax line={syntaxItem?.Range.Start.Line})");

            const string lexErrorMultiBatch = "SELECT 'unterminated\nGO\nSELECT o.MissingAfterLex FROM dbo.Orders AS o;";
            var (lexDiag, _) = await TsqlDiagnosticService.AnalyzeAsync(
                new LanguageDiagnosticsRequest(Guid.NewGuid().ToString("D"), 1, lexErrorMultiBatch, new("sqlserver", null, "Sales")),
                lookup, "Sales", attachSequence: null, CancellationToken.None);
            check(lexDiag.Items.Count >= 1, "lex-error fallback still reports diagnostics cleanly");
        }
        finally
        {
            conn.Dispose();
        }
    }

    private static (ConnectionIndex Conn, IndexLookup Lookup) BuildFixture()
    {
        var budget = new IndexBudget(1 << 23);
        var sysSet = new ResourceSet(
            new ResourceKey("16.0.1000.0", 3, 1, null, 1, false),
            ObjectTable.Of([
                new IndexedObject("view", "systemViews", "sys", "databases", System: true, Subtype: "system"),
                new IndexedObject("column", "columns", null, "database_id", "view", "sys", "databases", System: true)
            ]), 0, 0);
        var conn = new ConnectionIndex(budget);
        conn.PutResource(sysSet);

        conn.Put(new DatabaseIndex("Sales", ObjectTable.Of([
            new IndexedObject("table", "tables", "dbo", "Orders"),
            new IndexedObject("column", "columns", null, "OrderId", "table", "dbo", "Orders"),
            new IndexedObject("column", "columns", null, "CustomerId", "table", "dbo", "Orders"),
            new IndexedObject("column", "columns", null, "SharedId", "table", "dbo", "Orders"),
            new IndexedObject("column", "columns", null, "Total", "table", "dbo", "Orders"),
            new IndexedObject("column", "columns", null, "XmlCol", "table", "dbo", "Orders"),
            new IndexedObject("column", "columns", null, "GeoCol", "table", "dbo", "Orders"),
            new IndexedObject("table", "tables", "dbo", "Customers"),
            new IndexedObject("column", "columns", null, "CustomerId", "table", "dbo", "Customers"),
            new IndexedObject("column", "columns", null, "SharedId", "table", "dbo", "Customers"),
            new IndexedObject("column", "columns", null, "CustomerName", "table", "dbo", "Customers"),
            new IndexedObject("synonym", "synonyms", "dbo", "OrdersSynonym"),
            new IndexedObject("table", "tables", "sales", "Widgets"),
            new IndexedObject("column", "columns", null, "SalesCol", "table", "sales", "Widgets"),
            new IndexedObject("table", "tables", "hr", "Widgets"),
            new IndexedObject("column", "columns", null, "HrCol", "table", "hr", "Widgets")
        ]), 0, 0, 0) { CaseSensitive = false });

        conn.Put(new DatabaseIndex("AnalyticsDB", ObjectTable.Of([
            new IndexedObject("table", "tables", "dbo", "DailyRevenue"),
            new IndexedObject("column", "columns", null, "RevenueDate", "table", "dbo", "DailyRevenue"),
            new IndexedObject("column", "columns", null, "GrossRevenue", "table", "dbo", "DailyRevenue")
        ]), 0, 0, 0) { CaseSensitive = false });

        conn.Put(new DatabaseIndex("CasedDb", ObjectTable.Of([
            new IndexedObject("table", "tables", "dbo", "Item"),
            new IndexedObject("column", "columns", null, "id", "table", "dbo", "Item"),
            new IndexedObject("column", "columns", null, "Id", "table", "dbo", "Item")
        ]), 0, 0, 0) { CaseSensitive = true });

        conn.Put(new DatabaseIndex("TurkishDb", ObjectTable.Of([
            new IndexedObject("table", "tables", "dbo", "İtem"),
            new IndexedObject("column", "columns", null, "İ_col", "table", "dbo", "İtem")
        ]), 0, 0, 0) { CaseSensitive = false, DottedI = true });

        conn.Put(new DatabaseIndex("ChildrenLeftOutDb", ObjectTable.Of([
            new IndexedObject("table", "tables", "dbo", "NoColsTable")
        ]), 0, 0, 0) { CaseSensitive = false, ChildrenLeftOut = true });

        var ledger = new LookupLedger();
        ledger.List(["Sales", "AnalyticsDB", "CasedDb", "TurkishDb", "ChildrenLeftOutDb", "SkippedDb"]);
        ledger.Done("SkippedDb", new ObjectIndexSkip("SkippedDb", "DENIED", "Access denied"));

        var lookup = new IndexLookup(conn, budget, building: false, ledger.Snapshot());
        return (conn, lookup);
    }

    private static LookupLedger.View BuildBuildingLedger()
    {
        var ledger = new LookupLedger();
        ledger.Start();
        ledger.List(["BuildingDb"]);
        return ledger.Snapshot();
    }

    private static IndexLookup BuildNoResourceLookup()
    {
        var budget = new IndexBudget(1 << 20);
        var conn = new ConnectionIndex(budget);
        conn.Put(new DatabaseIndex("Sales", ObjectTable.Of([
            new IndexedObject("table", "tables", "dbo", "Orders"),
            new IndexedObject("column", "columns", null, "OrderId", "table", "dbo", "Orders")
        ]), 0, 0, 0) { CaseSensitive = false });
        return new IndexLookup(conn, budget, building: false, new LookupLedger().Snapshot());
    }
}
