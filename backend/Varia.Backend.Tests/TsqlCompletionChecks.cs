using System.Data;
using System.Diagnostics;
using System.Text.Json;
using Varia.Backend.Explorer;
using Varia.Backend.Language;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>Comprehensive offline checks for PR-5's in-process ScriptDom (<see cref="TsqlScopeReader"/>) +
/// <see cref="IndexLookup"/> T-SQL completion and hover engine: #temp across GO, @table/@scalar batch scoping,
/// CTEs, derived tables, APPLY, PIVOT/UNPIVOT, OUTPUT inserted/deleted, mid-script USE, FK-aware JOIN ON
/// (single, incoming &amp; composite), cross-DB/cross-schema fuzzy FROM jump, CAST/CONVERT types, DATEADD/DATEDIFF
/// date parts, @@ globals, built-in functions, 3-level hover, Turkish dotted-I &amp; CS collations, resource DB,
/// unindexed/partial/CHILDREN_LEFT_OUT graceful fallback, Entra ID, and zero STS completion child spawned.</summary>
internal static class TsqlCompletionChecks
{
    public static async Task RunAsync(Action<bool, string> check)
    {
        var (conn, budget, lookup, ledger) = await BuildRichFixtureAsync();
        try
        {
            LanguageCompletionResult Complete(string marked, string? db = "Sales", IndexLookup? customLookup = null)
            {
                var cursor = marked.IndexOf('|');
                var text = marked.Remove(cursor, 1);
                var req = new LanguageRequest(Guid.NewGuid().ToString(), 1, text, new("sqlserver", Guid.NewGuid().ToString(), db),
                    TsqlLanguageService.EndPosition(text[..cursor]));
                return TsqlCompletionService.Complete(req, customLookup ?? lookup, db);
            }

            LanguageHover? HoverAt(string marked, string? db = "Sales", IndexLookup? customLookup = null)
            {
                var cursor = marked.IndexOf('|');
                var text = marked.Remove(cursor, 1);
                var req = new LanguageRequest(Guid.NewGuid().ToString(), 1, text, new("sqlserver", Guid.NewGuid().ToString(), db),
                    TsqlLanguageService.EndPosition(text[..cursor]));
                return TsqlHoverService.Hover(req, customLookup ?? lookup, db);
            }

            static bool Has(LanguageCompletionResult r, string label) => r.Items.Any(i => i.Label == label);

            foreach (var (statement, kindNames) in new (string, string[])[]
            {
                ("DROP PROCEDURE sales.|", ["[uspOrders]"]),
                ("ALTER PROC [sales].|", ["[uspOrders]"]),
                ("CREATE OR ALTER VIEW sales.|", ["[vOrders]"]),
                ("DROP VIEW IF EXISTS sales.|", ["[vOrders]"]),
                ("ALTER FUNCTION sales.|", ["[fnTax]", "[fnRows]"]),
                ("DROP TRIGGER sales.|", ["[trOrders]"]),
                ("DROP TABLE IF EXISTS sales.|", ["[OrderBook]", "[Other]"]),
                ("DROP TABLE dbo.Orders, sales.|", ["[OrderBook]", "[Other]"]),
                ("SET IDENTITY_INSERT sales.|", ["[OrderBook]", "[Other]"]),
                ("ALTER TABLE dbo.Orders ADD FOREIGN KEY (id) REFERENCES sales.|", ["[OrderBook]", "[Other]"]),
                ("ENABLE TRIGGER sales.|", ["[trOrders]"]),
                ("SELECT NEXT VALUE FOR sales.|", ["[OrderNumber]"]),
                ("DROP SEQUENCE sales.|", ["[OrderNumber]"]),
                ("ALTER SEQUENCE sales.|", ["[OrderNumber]"]),
                ("DROP TYPE sales.|", ["[OrderCode]", "[OrderList]"])
            })
            {
                var names = Complete(statement);
                check(names.Items.Select(item => item.Label).Order().SequenceEqual(kindNames.Order()),
                    $"completion for {statement} limits names to the requested schema object kind");
            }
            foreach (var clause in new[] { "CREATE INDEX ix ON", "ALTER INDEX ALL ON", "DROP INDEX ix ON", "UPDATE STATISTICS",
                "CREATE TRIGGER tr ON", "DISABLE TRIGGER tr ON" })
            {
                var names = Complete(clause + " sales.|");
                check(Has(names, "[OrderBook]") && Has(names, "[vOrders]") && !Has(names, "[fnTax]") && !Has(names, "[fnRows]"),
                    $"{clause} lists tables and views");
            }
            foreach (var clause in new[] { "CREATE SYNONYM x FOR", "ALTER AUTHORIZATION ON", "ALTER SCHEMA dbo TRANSFER" })
                check(Has(Complete(clause + " sales.|"), "[OrderBook]") && Has(Complete(clause + " sales.|"), "[uspOrders]"),
                    $"{clause} accepts several kinds of schema objects");
            check(Has(Complete("DROP SYNONYM dbo.|"), "[Cust]") && !Has(Complete("DROP SYNONYM dbo.|"), "[Customers]")
                && Has(Complete("ALTER SCHEMA sales TRANSFER dbo.|"), "[Customers]")
                && !Has(Complete("CREATE TABLE sales.|"), "[fnTax]") && !Has(Complete("DROP QUEUE sales.|"), "[fnTax]"),
                "schema transfer and synonym names use indexed objects, unknown or new DDL names do not suggest scalar functions");
            foreach (var statement in new[] { "GRANT SELECT ON sales.|", "DENY EXECUTE ON OBJECT::sales.|", "REVOKE SELECT ON sales.|" })
            {
                var names = Complete(statement);
                check(Has(names, "[OrderBook]") && Has(names, "[uspOrders]") && Has(names, "[vOrders]") && Has(names, "[fnTax]")
                    && Has(names, "[fnRows]") && !Has(names, "[trOrders]"), $"completion for {statement} lists grantable schema objects");
            }
            check(Has(Complete("DROP TRIGGER trOr|"), "[sales].[trOrders]") && Has(Complete("DROP PROCEDURE uspOr|"), "[sales].[uspOrders]"),
                "unqualified DDL completes existing procedures and DML triggers in their owning schema");
            check(Has(Complete("DROP PROC IF EXISTS dbo.usp_get, [sales].|"), "[uspOrders]")
                && Has(Complete("DROP VIEW dbo.a, vOr|"), "[sales].[vOrders]"),
                "multiple-object DROP keeps the kind and accepts quoted schema names");

            var execParameters = Complete("EXEC sales.uspOrders @|");
            check(Has(Complete("SELECT r.| FROM AnalyticsDB..DailyRevenue r"), "[GrossRevenue]")
                && HoverAt("SELECT r.GrossRev|enue FROM AnalyticsDB..DailyRevenue r")?.Contents.Contains("GrossRevenue", StringComparison.Ordinal) == true
                && Has(Complete("EXEC Sales..usp_get @|", db: "AnalyticsDB"), "@id"),
                "database..object resolves columns, column hover and procedure arguments against that database");
            check(Has(Complete("EXEC dbo.synProc @|"), "@CustomerId") && Has(Complete("EXEC usp_get @|"), "@id")
                && !Has(Complete("EXEC usp_get @|"), "@archived") && Has(Complete("EXEC Archive.usp_get @|"), "@archived"),
                "EXEC follows a local synonym or prefers dbo for an unqualified duplicate but respects an explicit schema");
            check(execParameters.Items.Take(2).Select(item => item.Label).SequenceEqual(["@CustomerId", "@Since"])
                && execParameters.Items[0].TextEdit?.Range.Start.Character == "EXEC sales.uspOrders ".Length,
                "EXEC lists indexed procedure parameters before globals, replacing the typed @");
            var remaining = Complete("EXECUTE @result = [sales].[uspOrders] @customerid = 1, @|");
            check(Has(remaining, "@Since") && !Has(remaining, "@CustomerId"), "EXEC respects assigned names and the return parameter");
            check(!Has(Complete("EXEC sales.uspOrders @CustomerId = @|"), "@Since"), "EXEC argument values stay local variables");
            var positional = Complete("EXEC sales.uspOrders 1, @|");
            check(Has(positional, "@Since") && !Has(positional, "@CustomerId"), "EXEC respects positional arguments");
            var types = Complete("DECLARE @i sales.|");
            check(Has(types, "[OrderCode]") && Has(types, "[OrderList]") && !Has(types, "[fnTax]")
                && Has(Complete("CREATE TABLE t (Code [sales].|)"), "[OrderCode]"), "schema-qualified user data and table types");
            var synonym = Complete("SELECT c.| FROM dbo.Cust c");
            var alias = lookup.Objects("Sales", "dbo", "Cust").Value.Single();
            check(alias.Type is null && lookup.Columns(alias).Count == 0 && lookup.SynonymTarget(alias) == "[dbo].[Customers]",
                "a synonym target is index metadata, never a synthetic type or column");
            check(Has(synonym, "[customer_name]") && Has(synonym, "[id]") && !Has(synonym, "[total]"),
                "a synonym projected through an alias completes the base table's columns");
            check(Has(Complete("SELECT r.| FROM dbo.Revenue r"), "[GrossRevenue]"),
                "an explicit synonym database resolves against that database's index");
            check(Has(Complete("SELECT r.| FROM dbo.RevenueDefault r"), "[GrossRevenue]")
                && TsqlScopeReader.SynonymName("[AnalyticsDB]..[DailyRevenue]") == new TsqlObjectRef("AnalyticsDB", null, "DailyRevenue")
                && TsqlScopeReader.SynonymName("linked...Orders") is null, "a synonym accepts an omitted schema but never a linked server");
            var expansion = EditorLookup.Answer(lookup, new LanguageLookupArgs(Guid.NewGuid().ToString(),
                [new(["Sales", "dbo", "RevenueDefault"], Details: true), new(["Sales", "dbo", "Cycle"], Details: true),
                 new(["Sales", "dbo", "Ambiguous"], Details: true)]));
            check(expansion.Answers[0].Object is { Kind: "synonym", StarVisibilityKnown: true }
                && expansion.Answers[0].Items.Where(item => item.Kind == "column").Select(item => item.Name).SequenceEqual(["RevenueDate", "GrossRevenue"])
                && expansion.Answers.Skip(1).All(answer => answer.Items.All(item => item.Kind != "column")),
                "Expand * receives complete, ordered base columns on the original synonym path and rejects cycles and ambiguity");
            var legacy = EditorLookup.Answer(lookup, new LanguageLookupArgs(Guid.NewGuid().ToString(),
                [new(["Sales", "dbo", "Cust"], Details: true)])).Answers.Single();
            check(legacy.Object is { Kind: "synonym", StarVisibilityKnown: not true } && legacy.Items.Any(item => item.Name == "id"),
                "An older index without visibility flags still completes columns but cannot authorize Expand * through a synonym");
            check(Has(Complete("SELECT c.| FROM Sales.dbo.Cust c", db: "AnalyticsDB"), "[customer_name]"),
                "a two-part target belongs to the synonym database even when the active database differs");
            var skips = new LookupLedger();
            skips.Start();
            skips.List(["Sales", "AnalyticsDB"]);
            skips.Done("Sales", null);
            skips.Done("AnalyticsDB", new("AnalyticsDB", "ACCESS_DENIED", "inaccessible"));
            var unavailableLookup = new IndexLookup(conn, budget, false, skips.Snapshot());
            check(Complete("SELECT r.| FROM dbo.Revenue r", customLookup: unavailableLookup).Items.Count == 0,
                "a synonym cannot surface columns from an inaccessible database's older index");
            check(TsqlScopeReader.SynonymName("[dbo].[a.b]]c]") == new TsqlObjectRef(null, "dbo", "a.b]c"),
                "quoted synonym targets retain embedded dots and escaped brackets");
            foreach (var unavailable in new[] { "Cycle", "Remote", "Missing", "OldCache", "Ambiguous" })
                check(Complete($"SELECT s.| FROM dbo.{unavailable} s").Items.Count == 0,
                    $"a synonym with no unique local indexed target ({unavailable}) cannot invent columns");

            // 1. #temp tables (CREATE TABLE #Recent + SELECT INTO #Stage) persist across GO; DROP TABLE removes them; ##global_temp works.
            const string tempScript = """
                CREATE TABLE #Recent (OrderId INT NOT NULL, CutoffDate DATETIME2 NULL, Amount DECIMAL(18,2));
                CREATE TABLE ##GlobalCache (CacheKey NVARCHAR(64) NOT NULL, Payload NVARCHAR(MAX));
                SELECT o.id, o.total INTO #OrderCopy FROM dbo.Orders o;
                CREATE TABLE #Dropped (X INT);
                DROP TABLE IF EXISTS #Dropped;
                GO
                DECLARE @cutoff DATETIME2 = SYSUTCDATETIME();
                SELECT r.| FROM #Recent r WHERE r.CutoffDate >= @cutoff;
                """;
            var tempCols = Complete(tempScript);
            check(Has(tempCols, "[OrderId]") && Has(tempCols, "[CutoffDate]") && Has(tempCols, "[Amount]")
                && tempCols.Items.First(i => i.Label == "[OrderId]").Detail!.Contains("INT", StringComparison.OrdinalIgnoreCase),
                "#temp table defined before GO persists across GO and completes its declared columns with types");

            var tempUnqualified = Complete("CREATE TABLE #Recent (OrderId INT, Amount DECIMAL(18,2));\nGO\nSELECT | FROM #Recent");
            check(Has(tempUnqualified, "[OrderId]") && Has(tempUnqualified, "[Amount]"),
                "single unaliased #temp table completes bare bracketed column names");

            var selectInto = Complete("SELECT o.id, o.total INTO #OrderCopy FROM dbo.Orders o;\nGO\nSELECT s.| FROM #OrderCopy s");
            check(Has(selectInto, "[id]") && Has(selectInto, "[total]"),
                "SELECT ... INTO #temp projects columns across GO batches");

            var selectStarInto = Complete("SELECT * INTO #AllOrders FROM dbo.Orders;\nGO\nSELECT a.| FROM #AllOrders a");
            check(Has(selectStarInto, "[id]") && Has(selectStarInto, "[customer_id]") && Has(selectStarInto, "[total]"),
                "SELECT * INTO #temp expands columns from IndexLookup across GO batches");

            var fromTemp = Complete("CREATE TABLE #Recent (Id INT);\nCREATE TABLE ##GlobalCache (K INT);\nCREATE TABLE #Gone (X INT);\nDROP TABLE #Gone;\nGO\nSELECT * FROM #|");
            check(Has(fromTemp, "#Recent") && Has(fromTemp, "##GlobalCache") && !Has(fromTemp, "#Gone"),
                "FROM suggests active #temp and ##global_temp tables across GO while omitting dropped #temp tables");

            // 2. @table variables & @scalar variables are scoped strictly to the current GO batch.
            var sameBatchVars = Complete("DECLARE @cutoff DATETIME2 = GETUTCDATE(), @limit INT = 100;\nDECLARE @items TABLE (Sku NVARCHAR(32), Qty INT);\nSELECT @| FROM @items i");
            check(Has(sameBatchVars, "@cutoff") && Has(sameBatchVars, "@limit") && Has(sameBatchVars, "@items")
                && sameBatchVars.Items.First(i => i.Label == "@cutoff").Detail == "DATETIME2"
                && sameBatchVars.Items.First(i => i.Label == "@cutoff").TextEdit!.Range.Start.Character == "SELECT ".Length,
                "@scalar and @table variables complete in the same GO batch with declared types and replacement span covering @");

            var tableVarCols = Complete("DECLARE @items TABLE (Sku NVARCHAR(32), Qty INT);\nSELECT i.| FROM @items i");
            check(Has(tableVarCols, "[Sku]") && Has(tableVarCols, "[Qty]"),
                "@table variable alias-dot completes its declared columns");

            var nextBatchVars = Complete("DECLARE @oldVar INT = 1;\nDECLARE @oldTbl TABLE (A INT);\nGO\nDECLARE @newVar BIGINT = 2;\nSELECT @|");
            check(Has(nextBatchVars, "@newVar") && !Has(nextBatchVars, "@oldVar") && !Has(nextBatchVars, "@oldTbl"),
                "@scalar and @table variables do NOT leak across GO batch boundaries");

            var procParam = Complete("CREATE PROCEDURE dbo.RunReport @Region NVARCHAR(20), @TopN INT AS\nSELECT @|");
            check(Has(procParam, "@Region") && Has(procParam, "@TopN"),
                "stored procedure parameters complete as local @variables inside the procedure body");

            // 3. CTEs, derived tables, APPLY, PIVOT, UNPIVOT, OPENJSON, UPDATE/DELETE/MERGE/INSERT, OUTPUT inserted/deleted.
            var cteCols = Complete("WITH TopCust (CustId, Spend) AS (SELECT customer_id, total FROM dbo.Orders) SELECT tc.| FROM TopCust tc");
            check(Has(cteCols, "[CustId]") && Has(cteCols, "[Spend]"),
                "CTE with explicit column list completes those columns");

            var cteStar = Complete("WITH AllOrd AS (SELECT * FROM dbo.Orders) SELECT ao.| FROM AllOrd ao");
            check(Has(cteStar, "[id]") && Has(cteStar, "[customer_id]") && Has(cteStar, "[total]"),
                "CTE with SELECT * expands columns from IndexLookup");

            var derivedCols = Complete("SELECT d.| FROM (SELECT o.id, o.total AS Gross FROM dbo.Orders o) AS d");
            check(Has(derivedCols, "[id]") && Has(derivedCols, "[Gross]") && !Has(derivedCols, "[customer_id]"),
                "derived table exposes only its projected columns and aliases");

            var pivotCols = Complete("SELECT p.| FROM (SELECT customer_id, name, total FROM dbo.Orders) src PIVOT (SUM(total) FOR name IN ([Q1], [Q2])) AS p");
            check(Has(pivotCols, "[customer_id]") && Has(pivotCols, "[Q1]") && Has(pivotCols, "[Q2]") && !Has(pivotCols, "[total]") && !Has(pivotCols, "[name]"),
                "PIVOT exposes non-pivoted source columns plus IN pivot values while excluding value and pivot columns");

            var unpivotCols = Complete("SELECT u.| FROM (SELECT id, name, note FROM dbo.Orders) src UNPIVOT (Val FOR ColName IN (name, note)) AS u");
            check(Has(unpivotCols, "[id]") && Has(unpivotCols, "[Val]") && Has(unpivotCols, "[ColName]") && !Has(unpivotCols, "[name]") && !Has(unpivotCols, "[note]"),
                "UNPIVOT exposes unpivoted value & pivot columns plus non-unpivoted source columns");

            var openJson = Complete("SELECT j.| FROM OPENJSON(@doc) WITH (OrderKey INT, Status NVARCHAR(20)) AS j");
            check(Has(openJson, "[OrderKey]") && Has(openJson, "[Status]"),
                "OPENJSON WITH schema exposes its declared columns");

            var insertCols = Complete("INSERT INTO dbo.Orders (|) VALUES (1)");
            check(Has(insertCols, "[id]") && Has(insertCols, "[customer_id]") && Has(insertCols, "[total]"),
                "INSERT INTO table (|) completes target table's bare bracketed columns");

            var outputInserted = Complete("UPDATE dbo.Orders SET total = 10 OUTPUT inserted.| WHERE id = 1");
            check(Has(outputInserted, "[id]") && Has(outputInserted, "[total]") && Has(outputInserted, "[customer_id]"),
                "UPDATE ... OUTPUT inserted.| completes target table columns");

            var outputDeleted = Complete("DELETE FROM dbo.Orders OUTPUT deleted.| WHERE id = 1");
            check(Has(outputDeleted, "[id]") && Has(outputDeleted, "[customer_id]"),
                "DELETE ... OUTPUT deleted.| completes target table columns");

            var mergeScope = Complete("MERGE INTO dbo.Orders AS tgt USING dbo.Customers AS src ON tgt.|");
            check(Has(mergeScope, "[customer_id]") && Has(mergeScope, "[id]"),
                "MERGE target alias completes target columns");

            // 4. Mid-script USE switching active database for subsequent statements!
            var midUse = Complete("USE AnalyticsDB;\nGO\nSELECT d.| FROM dbo.DailyRevenue d", db: "Sales");
            check(Has(midUse, "[RevenueDate]") && Has(midUse, "[GrossRevenue]") && !Has(midUse, "[customer_id]"),
                "mid-script USE switches the active database for subsequent completions");

            var useDbs = Complete("USE |");
            check(Has(useDbs, "[Sales]") && Has(useDbs, "[AnalyticsDB]"),
                "USE | completes indexed database names");

            // 5. FK-aware JOIN ... ON completion (outgoing, incoming, AND composite multi-column FK — ranked #1!).
            var fkOutgoing = Complete("SELECT * FROM dbo.Orders o JOIN dbo.Customers c ON |");
            check(fkOutgoing.Items.Count > 0
                && fkOutgoing.Items[0].Label == "o.[customer_id] = c.[id]"
                && fkOutgoing.Items[0].Detail!.Contains("fk_orders_customers", StringComparison.OrdinalIgnoreCase)
                && fkOutgoing.Items[0].SortText!.StartsWith('!'),
                "outgoing FK suggests 'o.[customer_id] = c.[id]' ranked #1 in JOIN ... ON");

            var fkIncoming = Complete("SELECT * FROM dbo.Customers c JOIN dbo.Orders o ON |");
            check(fkIncoming.Items.Count > 0
                && fkIncoming.Items[0].Label == "c.[id] = o.[customer_id]"
                && fkIncoming.Items[0].SortText!.StartsWith('!'),
                "incoming FK suggests 'c.[id] = o.[customer_id]' ranked #1 in reversed JOIN ... ON");

            var fkComposite = Complete("SELECT * FROM dbo.OrderLines ol JOIN dbo.Shipments sh ON |", db: "AnalyticsDB");
            check(fkComposite.Items.Count > 0
                && fkComposite.Items[0].Label == "ol.[TenantId] = sh.[TenantId] AND ol.[OrderId] = sh.[OrderId]",
                "composite multi-column FK suggests full multi-column AND join predicate ranked #1");

            // 6. Cross-DB / cross-schema fuzzy FROM jump (current DB dbo -> other schemas -> other indexed DBs!).
            var crossDbJump = Complete("SELECT * FROM DailyRev|", db: "Sales");
            var jumpItem = crossDbJump.Items.FirstOrDefault(i => i.Label == "[AnalyticsDB].[dbo].[DailyRevenue]");
            check(jumpItem is not null && jumpItem.FilterText == "DailyRevenue" && jumpItem.TextEdit!.NewText == "[AnalyticsDB].[dbo].[DailyRevenue]"
                && jumpItem.Detail == "Table",
                "cross-DB fuzzy FROM jump surfaces [AnalyticsDB].[dbo].[DailyRevenue] with bare FilterText and concise Table detail");

            var crossSchemaJump = Complete("SELECT * FROM ArchOrd|", db: "Sales");
            check(crossSchemaJump.Items.Any(i => i.Label == "[Archive].[ArchiveOrders]" && i.FilterText == "ArchiveOrders"),
                "cross-schema fuzzy FROM jump surfaces [Archive].[ArchiveOrders] from another schema in current DB");

            // 7. T-SQL context sites: CAST/CONVERT types, DATEADD/DATEDIFF date parts, @@ globals, AfterFromTable, StatementStart, comments/strings.
            var castTypes = Complete("SELECT CAST(x AS |)");
            check(Has(castTypes, "INT") && Has(castTypes, "NVARCHAR") && Has(castTypes, "DATETIME2") && Has(castTypes, "UNIQUEIDENTIFIER")
                && !Has(castTypes, "SELECT") && !Has(castTypes, "Orders"),
                "CAST(x AS |) completes only T-SQL data types");

            var convertTypes = Complete("SELECT CONVERT(|, x)");
            check(Has(convertTypes, "INT") && Has(convertTypes, "DECIMAL") && Has(convertTypes, "VARCHAR") && !Has(convertTypes, "FROM"),
                "CONVERT(|, x) completes only T-SQL data types");

            foreach (var fn in new[] { "DATEADD", "DATEDIFF", "DATEDIFF_BIG", "DATENAME", "DATEPART", "DATETRUNC" })
            {
                var dp = Complete($"SELECT {fn}(|");
                check(Has(dp, "year") && Has(dp, "month") && Has(dp, "day") && Has(dp, "hour") && Has(dp, "millisecond") && !Has(dp, "SELECT"),
                    $"{fn}(|) completes only T-SQL date parts");
            }

            var globals = Complete("SELECT @@|");
            check(Has(globals, "@@ROWCOUNT") && Has(globals, "@@TRANCOUNT") && Has(globals, "@@ERROR") && Has(globals, "@@IDENTITY")
                && Has(globals, "@@SPID") && Has(globals, "@@VERSION")
                && globals.Items.First(i => i.Label == "@@ROWCOUNT").TextEdit!.Range.Start.Character == "SELECT ".Length,
                "@@| completes curated T-SQL system globals with replacement span covering @@");

            var afterFrom = Complete("SELECT * FROM dbo.Orders o |");
            check(Has(afterFrom, "WHERE") && Has(afterFrom, "INNER JOIN") && Has(afterFrom, "LEFT JOIN") && Has(afterFrom, "GROUP BY")
                && !Has(afterFrom, "INT"),
                "AfterFromTable completes valid FROM/JOIN continuation keywords");

            // Where a new name may go, the answer names the keywords that can follow there, from which the renderer decides whether
            // Enter keeps the word (`o` never becomes `ORDER BY`, while `wh` still accepts WHERE); the site does not change as the
            // word grows, so the answer is not made incomplete for it.
            foreach (var nameSite in new[]
            {
                "SELECT * FROM dbo.Orders o|", "SELECT * FROM Orders o|", "SELECT * FROM [dbo].[Orders] o|", "SELECT * FROM @t x|",
                "SELECT * FROM dbo.Orders o JOIN dbo.Customers c|", "SELECT * FROM dbo.Orders, dbo.Customers c|",
                "SELECT * FROM (SELECT 1 AS n) d|", "SELECT * FROM dbo.Orders o CROSS APPLY dbo.fn(o.id) f|",
                "SELECT * FROM dbo.Orders AS o|", "SELECT o.total AS t|", "SELECT COUNT(*) OVER (ORDER BY id) AS r|",
                "SELECT COUNT(*) cnt|", "SELECT o.total tot|", "SELECT 1 n|", "SELECT (SELECT o.total tot|",
                "SELECT * FROM OPENJSON(@j) WITH (a INT) j|", "SELECT * FROM dbo.Orders [o|]",
                "MERGE dbo.Orders t|", "MERGE INTO dbo.Orders AS t|", "MERGE dbo.Orders AS t USING dbo.Stage s|",
                "MERGE dbo.Orders AS t USING (SELECT 1 AS id) s|",
                "DECLARE @tot|", "DECLARE @a INT, @tot|", "WITH c|", "WITH a AS (SELECT 1 AS n), b|",
                "CREATE TABLE dbo.T (Id|", "CREATE TABLE dbo.T (a INT, b|", "DECLARE @t TABLE (a INT, b|",
                "SELECT * FROM dbo.Orders ord|", "SELECT * FROM dbo.Orders [order|]", "SELECT x [Fr|]",
                "SELECT CASE WHEN a = 1 THEN 'x' END status|", "SELECT NULL n|",
                "SELECT * FROM dbo.Orders |", "SELECT * FROM dbo.Orders or|", "SELECT * FROM dbo.Orders ORDER|", "SELECT * FROM dbo.Orders group|",
                "SELECT * FROM dbo.Orders LEFT|", "SELECT COUNT(*) c|", "SELECT a, b FR|", "SELECT COUNT(*) OV|", "WITH XMLN|",
                "CREATE TABLE dbo.T (Id INT, CONS|", "CREATE TABLE dbo.T (i|",
                "SELECT TOP 10 OrderId o|", "SELECT TOP (10) name n|", "SELECT TOP 5 WITH TIES name n|", "SELECT DISTINCT TOP 10 name n|",
                "SELECT TOP 10 PERCENT name n|", "SELECT TOP (@n) PERCENT WITH TIES name n|",
                "SELECT CURRENT_TIMESTAMP ts|", "SELECT CURRENT_USER cu|", "SELECT 0x01 al|", "SELECT $ROWGUID al|",
                "ALTER TABLE dbo.T ADD co|", "ALTER TABLE dbo.T ADD a INT, co|", "SELECT * FROM OPENJSON(@j) WITH (a INT, co|"
            })
            {
                var site = Complete(nameSite);
                check(site.NameFollowers is not null, $"a site where a new name may go names the keywords that can follow there: {nameSite}");
            }
            static bool Follows(LanguageCompletionResult result, string keyword) => result.NameFollowers?.Contains(keyword) == true;
            var sourceSite = Complete("SELECT * FROM dbo.Orders wh|");
            check(!sourceSite.IsIncomplete && Follows(sourceSite, "WHERE") && Follows(sourceSite, "ORDER") && Follows(sourceSite, "LEFT") && Follows(sourceSite, "JOIN"),
                "a source's alias site names the clauses that can follow it, and is not asked for again as the word grows");
            var selectItemSite = Complete("SELECT COUNT(*) c|");
            check(Follows(selectItemSite, "FROM") && Follows(selectItemSite, "OVER") && !Follows(selectItemSite, "COLLATE"),
                "a select item's alias site names the common words that can follow it, not rare ones that would take short aliases");
            check(Follows(Complete("WITH XMLN|"), "XMLNAMESPACES") && Follows(Complete("CREATE TABLE dbo.T (Id INT, CONS|"), "CONSTRAINT")
                && Complete("DECLARE @tot|").NameFollowers is { Count: 0 } && Complete("WITH a AS (SELECT 1 AS n), xm|").NameFollowers is { Count: 0 },
                "a CTE's and a column's name sites name what can follow them; a declared variable's site has nothing to follow");
            check(Follows(Complete("ALTER TABLE dbo.T ADD co|"), "CONSTRAINT") && Follows(Complete("ALTER TABLE dbo.T ADD a INT NULL, co|"), "CONSTRAINT")
                && Complete("SELECT * FROM OPENJSON(@j) WITH (a INT, co|").NameFollowers is { Count: 0 },
                "a column added by ALTER TABLE names a table column's followers; OPENJSON's WITH list holds only columns");
            foreach (var notAlias in new[]
            {
                "SELECT * FROM dbo.Orders o W|", "SELECT * FROM dbo.Orders AS o W|", "SELECT * FROM (SELECT 1 AS n) d W|",
                "SELECT * FROM dbo.Orders o WITH (NOLOCK) W|", "SELECT * FROM dbo.Orders o |", "SELECT * FROM dbo.Ord|",
                "SELECT o.to| FROM dbo.Orders o", "SELECT CAST(x AS IN|)", "SEL|", "CREATE VIEW v AS SEL|",
                "SELECT a, b|", "SELECT a + b|", "SELECT x a b|",
                "SELECT TOP 10 na|", "SELECT TOP (10) na|", "SELECT TOP 5 WITH TIES na|", "SELECT CASE WHEN a = 1 THEN b E|",
                "SELECT * FROM dbo.Orders WHERE a = b|", "DECLARE @a INT = @b|", "SET @a = @b|",
                "WITH a AS (SELECT 1 AS n) SELECT * FROM a WHERE x|", "MERGE dbo.Orders AS t USING dbo.Stage AS s ON t.id = s|",
                "CREATE TABLE dbo.T (a DECIMAL(18, x|", "INSERT INTO dbo.Orders (i|"
            })
            {
                var plain = Complete(notAlias);
                check(plain.NameFollowers is null, $"a suggestion site where no new name goes names no followers: {notAlias}");
            }
            foreach (var (source, namesOnly) in new[]
            {
                ("SELECT * FROM or|", true), ("SELECT * FROM dbo.Orders o JOIN user|", true), ("SELECT o.or| FROM dbo.Orders o", true),
                ("USE ma|", true), ("INSERT INTO dbo.Orders (or|", true),
                ("SELECT or|", false), ("SELECT * FROM dbo.Orders o WHERE or|", false), ("SELECT * FROM dbo.Orders o|", false), ("CREATE TABLE dbo.T (a DATE|", false)
            })
                check(Complete(source).NamesOnly == (namesOnly ? true : null), $"only a name can go at {source}: {namesOnly}");
            foreach (var (source, typesOnly) in new[]
            {
                ("DECLARE @x in|", true), ("SELECT CAST(a AS in|", true), ("SELECT CONVERT(in|", true), ("CREATE TABLE dbo.T (a dat|", true),
                ("DECLARE @t TABLE (a INT, b in|", true), ("ALTER TABLE dbo.T ADD b in|", true), ("ALTER TABLE dbo.T ALTER COLUMN a in|", true),
                ("CREATE FUNCTION dbo.f() RETURNS in|", true), ("ALTER TABLE dbo.T ADD a INT, b in|", true),
                ("ALTER TABLE dbo.T ADD a DECIMAL(18, 2) NOT NULL, b in|", true), ("SELECT * FROM OPENJSON(@j) WITH (a INT, b in|", true),
                ("SELECT * FROM OPENJSON(@j) WITH (b in|", true), ("SELECT 1; CREATE TABLE dbo.T (a INT); SELECT x, b in|", false),
                ("ALTER TABLE dbo.T ADD CONSTRAINT pk PRIMARY KEY (a, b|", false), ("SELECT f(a, b in|", false),
                ("SELECT in|", false), ("CREATE TABLE dbo.T (i|", false), ("CREATE TABLE dbo.T (a INT, b|", false), ("CREATE TABLE dbo.T (a INT NOT nu|", false),
                ("CREATE FUNCTION dbo.f(@a INT) RETURNS in|", true), ("SELECT * FROM dbo.Returns in|", false), ("SELECT * FROM Returns re|", false),
                ("INSERT INTO dbo.Returns va|", false), ("SELECT o.returns in| FROM dbo.Orders o", false),
                ("CREATE TABLE dbo.T (a INT REFERENCES dbo.U (id) ON DELETE CASCADE, b in|", true), ("CREATE PROCEDURE dbo.p @a in|", true), ("CREATE PROCEDURE dbo.p @a INT, @b da|", true), ("CREATE FUNCTION dbo.f (@a in|", true),
                ("CREATE PROCEDURE dbo.p @a AS in|", true), ("ALTER PROCEDURE dbo.p\n    @a INT = 1,\n    @b in|", true),
                ("CREATE PROCEDURE dbo.p AS SELECT @a in|", false), ("CREATE PROCEDURE dbo.p AS DECLARE @a INT; SET @a = @a in|", false)
            })
                check(Complete(source).TypesOnly == (typesOnly ? true : null), $"only a type can go at {source}: {typesOnly}");

            foreach (var optionSite in new[]
            {
                "CREATE TABLE dbo.T (a INT |", "CREATE TABLE dbo.T (a INT, b DECIMAL(18, 2) |", "CREATE TABLE dbo.T (a INT NOT nu|",
                "DECLARE @t TABLE (a VARCHAR(MAX) NULL |", "ALTER TABLE dbo.T ADD a INT |", "ALTER TABLE dbo.T ALTER COLUMN a INT |",
                "CREATE TABLE dbo.T (a INT IDENTITY(1, 1) NOT nu|", "CREATE TABLE dbo.T (a INT DEFAULT (0) NOT nu|", "CREATE TABLE dbo.T (a INT PRIMARY KEY id|",
                "CREATE TABLE dbo.T (a INT SPARSE nu|", "CREATE TABLE dbo.T (a dbo.MyType nu|", "CREATE TABLE dbo.T (a AS (b + 1) pe|",
                "CREATE TABLE dbo.T (a INT DEFAULT 0 |", "CREATE TABLE dbo.T (a INT CONSTRAINT df DEFAULT 0 NOT nu|"
            })
            {
                var options = Complete(optionSite);
                check(options.Items.Count > 0 && options.Items.All(item => item.Kind == 14) && options.TypesOnly is null && options.NameFollowers is null,
                    $"after a column's type only the column's options are listed: {optionSite}");
            }
            check(Has(Complete("CREATE TABLE dbo.T (a INT |"), "NOT NULL") && Has(Complete("CREATE TABLE dbo.T (a INT pr|"), "PRIMARY KEY"),
                "the column options include NOT NULL and PRIMARY KEY");
            foreach (var notOptions in new[]
            {
                "SELECT * FROM OPENJSON(@j) WITH (a INT |", "SELECT f(a INT |", "CREATE TABLE dbo.T (a INT, CONSTRAINT pk |", "CREATE TABLE dbo.T (a INT DEFAULT |",
                "CREATE TABLE dbo.T (a INT DEFAULT 1 + |", "CREATE TABLE dbo.T (a INT CHECK (a > |", "CREATE TABLE dbo.T (a INT) |", "CREATE TABLE dbo.T (a |"
            })
                check(!Complete(notOptions).Items.Any(item => item.Label == "NOT NULL"), $"no column options where no column's type ends: {notOptions}");
            var alterColumn = Complete("ALTER TABLE dbo.T ALTER COLUMN a INT |");
            check(Has(alterColumn, "NOT NULL") && Has(alterColumn, "COLLATE") && !Has(alterColumn, "DEFAULT") && !Has(alterColumn, "IDENTITY"),
                "ALTER COLUMN lists only the options it takes");
            var mergeAction = Complete("MERGE dbo.T AS t USING dbo.S AS s ON t.id = s.id WHEN MATCHED THEN up|");
            check(Has(mergeAction, "UPDATE SET") && Has(mergeAction, "DELETE") && mergeAction.Items.All(item => item.Kind == 14)
                && Has(Complete("MERGE dbo.T AS t USING dbo.S AS s ON t.id = s.id WHEN NOT MATCHED BY TARGET AND s.x > 0 THEN in|"), "INSERT")
                && !Has(Complete("MERGE dbo.T AS t USING dbo.S AS s ON t.id = s.id WHEN MATCHED THEN UPDATE SET a = CASE WHEN b = 1 THEN up|"), "UPDATE SET"),
                "a MERGE's THEN lists its actions; a CASE's THEN does not");

            bool MayStart(string source) => Complete(source).StatementMayStart == true;
            check(Has(Complete("SELECT * FROM dbo.Orders WHERE a = 1\nde|"), "DECLARE") && Has(Complete("SELECT * FROM dbo.Orders WHERE a = b\r\n  ins|"), "INSERT")
                && !Has(Complete("SELECT * FROM dbo.Orders WHERE a = 1 de|"), "DECLARE") && !Has(Complete("SELECT f(a,\nde|"), "DECLARE")
                && !Has(Complete("SELECT * FROM dbo.Orders WHERE a =\nde|"), "DECLARE") && MayStart("SELECT * FROM dbo.Orders WHERE a = 1\nde|"),
                "a word that starts its line after a finished value may start the next statement, as T-SQL's semicolon is optional");
            foreach (var mayStart in new[]
            {
                "SET @x = GETDATE()\nse|", "DECLARE @x VARCHAR(10)\nse|", "INSERT INTO dbo.T (a) VALUES (1)\nse|", "SELECT a FROM dbo.T WHERE x IN (1, 2)\nse|",
                "SET NOCOUNT ON\nse|", "BEGIN TRAN\nup|", "COMMIT\nse|", "SELECT a FROM dbo.T ORDER BY a DESC\nse|", "SET NOCOUNT OFF\nse|",
                "SET IDENTITY_INSERT dbo.T OFF\nse|", "RETURN\nse|", "BREAK\nse|", "CONTINUE\nse|", "CHECKPOINT\nse|", "done:\nse|",
                "INSERT INTO dbo.T DEFAULT VALUES\nse|", "ALTER TABLE dbo.T ADD CONSTRAINT fk FOREIGN KEY (a) REFERENCES dbo.U (a) ON DELETE CASCADE\nse|",
                "ALTER TABLE dbo.T NOCHECK CONSTRAINT ALL\nse|", "UPDATE dbo.T SET a = DEFAULT\nse|", "IF @a = 1 RETURN\nup|"
            })
                check(MayStart(mayStart) && Has(Complete(mayStart), "SELECT"), $"a statement may start on the line after a finished statement: {mayStart}");
            foreach (var mayNot in new[] { "SELECT f(a\nse|", "SELECT (SELECT a FROM dbo.T\nse|", "SELECT a +\nse|", "SELECT TOP 10\nco|", "SELECT TOP (10)\nco|", "SELECT TOP 5 WITH TIES\nsu|" })
                check(!MayStart(mayNot), $"no statement starts inside an open parenthesis or after an operator: {mayNot}");
            check(Complete("SELECT a FROM dbo.T WHERE a = 1\nse|").ContinuesQuery == true && Complete("IF @x = 1\nbe|").ContinuesQuery is null
                && Complete("UPDATE dbo.T SET a = 1\nwh|").ContinuesQuery == true,
                "a query or DML statement that may go on says so beside a new statement's start; IF's does not");
            foreach (var body in new[]
            {
                "CREATE PROCEDURE dbo.p @a INT AS\nbe|", "CREATE VIEW dbo.v AS\nse|", "CREATE FUNCTION dbo.f() RETURNS INT AS\nbe|", "ALTER PROCEDURE dbo.p AS se|",
                "CREATE TRIGGER dbo.tr ON dbo.T AFTER INSERT AS\nse|", "CREATE TRIGGER dbo.tr ON dbo.T AFTER INSERT, UPDATE AS\nbe|",
                "CREATE PROCEDURE dbo.p WITH EXECUTE AS OWNER AS\nse|", "CREATE PROCEDURE dbo.p @a AS INT, @b AS INT AS\nbe|"
            })
                check(Has(Complete(body), "BEGIN") && Has(Complete(body), "SELECT") && !Has(Complete(body), "WHERE"), $"a module's body starts with a statement: {body}");
            check(!Has(Complete("CREATE PROCEDURE dbo.p @a AS IN|"), "BEGIN") && !Has(Complete("CREATE PROCEDURE dbo.p AS SELECT a AS b|"), "BEGIN"),
                "a parameter's AS and a select item's AS in the body open no statement");
            // A module's body: a procedure's first query goes on like any other; a view or an inline function is one query.
            foreach (var goesOn in new[]
            {
                "CREATE PROCEDURE dbo.p AS\nSELECT a FROM dbo.T WHERE b = 1\ngr|", "CREATE TRIGGER dbo.tr ON dbo.T AFTER INSERT AS\nSELECT a FROM dbo.T WHERE b = 1\ngr|",
                "ALTER PROCEDURE dbo.p @a INT AS\nSELECT a FROM dbo.T t JOIN dbo.U u ON t.id = u.id\nwh|"
            })
                check(MayStart(goesOn) && Complete(goesOn).ContinuesQuery == true, $"a module's first query may go on beside a new statement: {goesOn}");
            foreach (var single in new[]
            {
                "CREATE VIEW dbo.v AS\nSELECT a FROM dbo.T t JOIN dbo.U u ON t.id = u.id\nwh|", "CREATE OR ALTER VIEW dbo.v AS\nSELECT a FROM dbo.T WHERE b = 1\ngr|",
                "CREATE FUNCTION dbo.f() RETURNS TABLE AS RETURN SELECT a FROM dbo.T WHERE b = 1\ngr|"
            })
                check(!MayStart(single) && !Has(Complete(single), "WHILE") && !Has(Complete(single), "GRANT"), $"no statement starts inside a view's or inline function's query: {single}");
            // What is open at the word, which the renderer ranks keywords from; the real lexer reads strings and nesting.
            foreach (var (source, caseOpen, mergeOpen, sortsFollow) in new[]
            {
                ("SELECT CASE WHEN a = 1 THEN 1 wh|", true, false, false), ("SELECT 'C:\\Temp\\' AS p, CASE WHEN a = 1 THEN 1 wh|", true, false, false),
                ("SELECT t.[end], CASE WHEN a = 1 THEN 1 wh|", true, false, false), ("SELECT CASE WHEN a = 1 THEN 1 END wh|", false, false, false),
                ("SELECT CASE WHEN EXISTS (SELECT 1 FROM dbo.U u JOIN dbo.V v ON u.id = v.id wh|", false, false, false),
                ("SELECT CASE WHEN a = 1 THEN (SELECT MAX(x) FROM dbo.U u wh|", false, false, false),
                ("MERGE dbo.T AS t USING dbo.S AS s ON t.id = s.id wh|", false, true, false), ("WITH c AS (SELECT 1 a) MERGE dbo.T AS t USING c ON t.id = c.a wh|", false, true, false),
                ("MERGE dbo.T AS t USING (SELECT id FROM dbo.S s JOIN dbo.U u ON s.id = u.id wh|", false, false, false),
                ("SELECT a FROM dbo.T t INNER MERGE JOIN dbo.U u ON t.id = u.id wh|", false, false, false),
                ("SELECT a FROM dbo.T ORDER BY a de|", false, false, true), ("SELECT ROW_NUMBER() OVER (ORDER BY a de|", false, false, true),
                ("CREATE INDEX ix ON dbo.T (a de|", false, false, true), ("CREATE TABLE dbo.T (a INT, PRIMARY KEY (a de|", false, false, true),
                ("SELECT a FROM dbo.T WHERE (x = 1 de|", false, false, false), ("SELECT a FROM dbo.T WHERE x IN (1, 2 de|", false, false, false),
                ("SELECT a FROM (SELECT a FROM dbo.T ORDER BY a) x WHERE b = 1 de|", false, false, false)
            })
            {
                var open = Complete(source);
                check(open.CaseOpen == (caseOpen ? true : null) && open.MergeOpen == (mergeOpen ? true : null) && open.SortsFollow == (sortsFollow ? true : null),
                    $"what is open at the word: {source}: case {caseOpen}, merge {mergeOpen}, sorts {sortsFollow}");
            }
            // Keyword-only sites: OFFSET's and FETCH's count, a DML trigger's events, a foreign key's events and actions.
            foreach (var (source, keyword) in new[]
            {
                ("SELECT a FROM dbo.T ORDER BY a OFFSET 5\nro|", "ROWS"), ("SELECT a FROM dbo.T ORDER BY a OFFSET 5 ROWS FETCH NEXT 5\nro|", "ROWS"),
                ("CREATE TRIGGER tr ON dbo.T AFTER INSERT, up|", "UPDATE"), ("CREATE TRIGGER tr ON dbo.T FOR up|", "UPDATE"), ("CREATE TRIGGER tr ON dbo.T INSTEAD OF de|", "DELETE"),
                ("ALTER TABLE dbo.T ADD CONSTRAINT fk FOREIGN KEY (a) REFERENCES dbo.U (a) ON de|", "DELETE"),
                ("CREATE TABLE dbo.T (a INT REFERENCES dbo.U ON up|", "UPDATE"), ("ALTER TABLE dbo.T ADD FOREIGN KEY (a) REFERENCES dbo.U (a) ON DELETE ca|", "CASCADE"),
                ("ALTER TABLE dbo.T ADD FOREIGN KEY (a) REFERENCES dbo.U (a) ON DELETE CASCADE ON up|", "UPDATE")
            })
            {
                var listed = Complete(source);
                check(Has(listed, keyword) && listed.Items.All(item => item.Kind == 14) && listed.StatementMayStart is null, $"only the keywords that can follow are listed: {source}");
            }
            check(Complete("CREATE TRIGGER tr ON DATABASE FOR cr|").Items.Count == 0, "a DDL trigger's events are not a DML trigger's");
            check(Has(Complete("CREATE FUNCTION dbo.f (@a INT) RETURNS @t ta|"), "TABLE") && Complete("CREATE FUNCTION dbo.f (@a INT) RETURNS @t ta|").TypesOnly == true
                && Has(Complete("DECLARE @t ta|"), "TABLE") && !Has(Complete("SELECT CAST(x AS ta|"), "TABLE"),
                "a declared variable and a function's returned table may take TABLE; a cast may not");
            check(!Has(Complete("SELECT CASE WHEN a = 1 THEN b ELSE co|"), "CONTINUE") && Has(Complete("IF @a = 1 SELECT 1 ELSE se|"), "SELECT"),
                "a CASE's ELSE starts no statement; IF's does");
            check(Has(Complete("SELECT a FROM dbo.T WHERE b = 2\nun|"), "UNION"), "a query's set operators follow a finished value");
            foreach (var noSet in new[]
            {
                "UPDATE dbo.T SET a = 1 WHERE b = 2\nex|", "INSERT INTO dbo.T (a) VALUES (1)\nex|", "ALTER TABLE dbo.T ADD CONSTRAINT uq un|", "IF @x = 1 ex|",
                "SET @a = 1 un|", "EXEC dbo.p @a = 1 un|", "DELETE FROM dbo.T WHERE a = 1\nun|"
            })
                check(!Has(Complete(noSet), "UNION") && !Has(Complete(noSet), "EXCEPT"), $"set operators follow only a query: {noSet}");
            int IndexOf(LanguageCompletionResult result, string label) => result.Items.ToList().FindIndex(item => item.Label == label);
            var lineAfterUpdate = Complete("BEGIN TRAN\nUPDATE dbo.T SET a = 1 WHERE b = 2\nco|");
            check(IndexOf(lineAfterUpdate, "COMMIT") >= 0 && IndexOf(lineAfterUpdate, "COMMIT") < IndexOf(lineAfterUpdate, "CONTINUE"),
                "COMMIT comes before CONTINUE among the statement keywords");
            check(Complete("CREATE TRIGGER tr ON dbo.T FOR in|").KeywordsOnly == true && Complete("CREATE TABLE dbo.T (a INT |").KeywordsOnly == true
                && Complete("SELECT a FROM dbo.T WHERE b = 1 |").KeywordsOnly is null, "a site that takes only its listed keywords says so");
            foreach (var (source, sorts) in new[]
            {
                ("SELECT rows FROM sys.partitions ORDER BY rows de|", true), ("SELECT a FROM dbo.T ORDER BY name, range de|", true), ("SELECT a FROM dbo.T ORDER BY offset de|", true),
                ("CREATE TABLE dbo.T (a INT, INDEX ix (a de|", true), ("CREATE TABLE dbo.T (a INT, INDEX ix (a, b de|", true),
                ("SELECT a FROM dbo.T ORDER BY a OFFSET 5 ROWS de|", false)
            })
                check(Complete(source).SortsFollow == (sorts ? true : null), $"ASC and DESC follow a sort item or an index's column: {source}: {sorts}");
            foreach (var (source, keyword) in new[]
            {
                ("SELECT a FROM dbo.T ORDER BY a OFFSET (@p - 1) * @s\nro|", "ROWS"), ("SELECT a FROM dbo.T ORDER BY a OFFSET @p * 10 ro|", "ROWS"),
                ("SELECT a FROM dbo.T ORDER BY a OFFSET 5 ROWS FETCH NEXT @n * 2 ro|", "ROWS"), ("SELECT a FROM dbo.T ORDER BY a OFFSET 5 ROWS fe|", "FETCH"),
                ("SELECT a FROM dbo.T ORDER BY a OFFSET 5 ROWS FETCH ne|", "NEXT"), ("SELECT a FROM dbo.T ORDER BY a OFFSET 5 ROWS FETCH NEXT 10 ROWS on|", "ONLY"),
                ("SELECT a FROM dbo.T WHERE b = 1 UNION\nse|", "SELECT"), ("SELECT a FROM dbo.T UNION ALL se|", "SELECT"), ("SELECT a FROM dbo.T UNION al|", "ALL"),
                ("FETCH NEXT FROM c in|", "INTO"), ("INSERT INTO dbo.T (a)\nva|", "VALUES"), ("INSERT INTO dbo.T va|", "VALUES"),
                ("INSERT INTO #t\nex|", "EXEC"), ("ALTER TABLE dbo.T ADD FOREIGN KEY (a) REFERENCES dbo.U (a) ON DELETE NO ac|", "ACTION")
            })
            {
                var listed = Complete(source);
                check(Has(listed, keyword) && listed.Items.All(item => item.Kind == 14) && listed.KeywordsOnly == true, $"only the keywords that can follow are listed: {source}");
            }
            check(!Has(Complete("FETCH NEXT FROM c in|"), "INNER JOIN"), "a cursor's FETCH is no table source");
            // Set operators follow a finished value in a SELECT at the word's own level, never an operand's start.
            var operandStart = Complete("SELECT a FROM dbo.T WHERE ex|");
            check(Has(operandStart, "EXISTS") && !Has(operandStart, "EXCEPT") && !Has(Complete("SELECT TOP 5 ex|"), "EXCEPT"),
                "no set operator where an operand starts");
            foreach (var withSet in new[]
            {
                "UPDATE dbo.T SET a = (SELECT b FROM dbo.U WHERE c = 1 un|", "INSERT INTO dbo.T SELECT a FROM dbo.U WHERE b = 1\nun|",
                "WITH c AS (SELECT a FROM dbo.T) SELECT a FROM c WHERE a = 1 un|"
            })
                check(Has(Complete(withSet), "UNION"), $"set operators follow a SELECT's value at the word's level: {withSet}");
            check(!Has(Complete("SELECT a FROM dbo.T WHERE b IN (SELECT c FROM dbo.U) AND d = (1 un|"), "UNION"), "a parenthesis that holds no query takes no set operator");
            check(Has(Complete("SELECT a FROM dbo.T WHERE b IN (se|"), "SELECT") && Has(Complete("SELECT a FROM dbo.T WHERE EXISTS (se|"), "SELECT")
                && !Has(Complete("SELECT a FROM dbo.T WHERE b = ABS(se|"), "SELECT"), "a subquery may open after IN ( or EXISTS (, not in a call");
            // After OFFSET n ROWS: FETCH, OPTION or FOR on its line; a new line may also start a statement.
            var offsetLine = Complete("SELECT a FROM dbo.T ORDER BY a OFFSET 5 ROWS\nse|");
            check(Has(offsetLine, "SELECT") && Has(offsetLine, "FETCH") && Has(Complete("SELECT a FROM dbo.T ORDER BY a OFFSET 5 ROWS op|"), "OPTION"),
                "after OFFSET n ROWS a new line may start a statement");
            check(Complete("SELECT offset + 5\nro|").KeywordsOnly is null && Complete("SELECT t.offset 5 ro|").KeywordsOnly is null,
                "a column named offset is no OFFSET clause");
            check(Has(Complete("SELECT a FROM dbo.T ORDER BY a OFFSET dbo.f(1) ro|"), "ROWS"), "OFFSET's count may call a schema-qualified function");
            var setAction = Complete("ALTER TABLE dbo.T ADD FOREIGN KEY (a) REFERENCES dbo.U (a) ON DELETE SET nu|");
            check(Has(setAction, "NULL") && Has(setAction, "DEFAULT") && setAction.KeywordsOnly == true, "ON DELETE SET takes NULL or DEFAULT");
            check(Complete("BULK INSERT dbo.T fr|").KeywordsOnly is null, "BULK INSERT takes no INSERT's source");
            foreach (var (source, keyword) in new[]
            {
                ("INSERT TOP (5) INTO dbo.T (a)\nse|", "SELECT"), ("INSERT INTO dbo.T WITH (TABLOCK) (a) va|", "VALUES"),
                ("MERGE dbo.T AS t USING dbo.U AS u ON t.a = u.a WHEN NOT MATCHED THEN INSERT (a) va|", "VALUES"),
                ("FETCH RELATIVE -1 FROM c in|", "INTO"), ("FETCH ne|", "NEXT"), ("FETCH ab|", "ABSOLUTE")
            })
            {
                var listed = Complete(source);
                check(Has(listed, keyword) && listed.KeywordsOnly == true, $"only the keywords that can follow are listed: {source}");
            }
            check(Has(Complete("FETCH NEXT FROM c INTO @id\nwh|"), "WHILE"), "a statement may start after a cursor FETCH's INTO list");
            // A cursor statement starts a statement even after one with no semicolon.
            const string cursorScript = "DECLARE cur CURSOR FOR SELECT id FROM dbo.T\nOPEN cur\n";
            check(Has(Complete(cursorScript + "FETCH NEXT FROM cur INTO @id\nwh|"), "WHILE") && Has(Complete(cursorScript + "FETCH ne|"), "NEXT")
                && Has(Complete(cursorScript + "PRINT @id\nFETCH ne|"), "NEXT") && !Has(Complete(cursorScript + "FETCH ne|"), "NEWID"),
                "a cursor FETCH after an unterminated statement is its own statement");
            check(Has(Complete("SELECT a FROM dbo.T ORDER BY a OFFSET 5 ROWS\nFETCH ne|"), "NEXT") && !Has(Complete("SELECT a FROM dbo.T ORDER BY a OFFSET 5 ROWS\nFETCH ne|"), "PRIOR"),
                "a query's paging FETCH is not a cursor's");
            // On a new line after FETCH ... FROM c or OFFSET n ROWS, what may still follow is listed with the statement keywords.
            var fetchLine = Complete("FETCH NEXT FROM cur\nin|");
            check(Has(fetchLine, "INTO") && Has(Complete("FETCH NEXT FROM cur\nse|"), "SELECT")
                && fetchLine.LineKeywords?.Contains("INTO") == true,
                "INTO or a statement may follow a FETCH's cursor on a new line");
            check(Has(Complete("SELECT a FROM dbo.T ORDER BY a OFFSET 5 ROWS\nop|"), "OPTION") && Has(Complete("SELECT a FROM dbo.T ORDER BY a OFFSET 5 ROWS\nfo|"), "FOR JSON"),
                "OPTION and FOR may follow OFFSET n ROWS on a new line");
            // Where only a name can go, nothing is listed (no function a word could turn into).
            foreach (var nameOnly in new[]
            {
                "OPEN cu|", "CLOSE cu|", "DEALLOCATE cu|", "OPEN GLOBAL cu|", "FETCH NEXT FROM cu|", "SELECT 1\nFETCH NEXT FROM cu|", "GOTO er|", "IF @@ERROR <> 0 GOTO er|",
                "BEGIN TRAN tr|", "COMMIT TRAN tr|", "SAVE TRAN sp|", "GRANT SELECT ON dbo.T TO ap|", "REVOKE SELECT ON dbo.T FROM in|", "CREATE SCHEMA ap|",
                "CREATE DATABASE ap|", "DROP DATABASE IF EXISTS ap|", "ALTER USER ap|", "ALTER USER app WITH DEFAULT_SCHEMA = ap|", "ALTER ROLE r ADD MEMBER ap|",
                "CREATE SCHEMA s AUTHORIZATION db|", "ALTER TABLE dbo.T DROP CONSTRAINT IF EXISTS ty|"
            })
            {
                var listed = Complete(nameOnly);
                check(listed.Items.Count == 0 && listed.KeywordsOnly == true, $"only a name can go here, so nothing is listed: {nameOnly}");
            }
            check(Has(Complete("BEGIN TRAN\nse|"), "SELECT"), "a statement may start on the line after BEGIN TRAN");
            foreach (var (source, keyword) in new[]
            {
                ("SET NOCOUNT o|", "ON"), ("SET DEADLOCK_PRIORITY lo|", "LOW"), ("SET STATISTICS i|", "IO"), ("SET STATISTICS IO o|", "ON"),
                ("SELECT SUM(a) OVER (ORDER BY b ROWS be|", "BETWEEN"), ("SELECT SUM(a) OVER (ORDER BY b ROWS BETWEEN un|", "UNBOUNDED PRECEDING"),
                ("SELECT SUM(a) OVER (ORDER BY b ROWS BETWEEN UNBOUNDED PRECEDING AND cu|", "CURRENT ROW"),
                ("SELECT SUM(a) OVER (ORDER BY b ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ro|", "ROW"), ("SELECT SUM(a) OVER (ORDER BY b ROWS 2 pr|", "PRECEDING"),
                ("MERGE dbo.T AS t USING dbo.U AS u ON t.a = u.a WHEN NOT MATCHED THEN INSERT (a) de|", "DEFAULT VALUES"),
                ("INSERT INTO dbo.T (a) OUTPUT inserted.a va|", "VALUES"), ("INSERT INTO dbo.T (a) OUTPUT inserted.a INTO @t (a) va|", "VALUES"),
                ("INSERT TOP (5) PERCENT INTO dbo.T se|", "SELECT")
            })
            {
                var listed = Complete(source);
                check(Has(listed, keyword) && listed.KeywordsOnly == true, $"only the keywords that can follow are listed: {source}");
            }
            check(Complete("SET DATEFIRST d|").Items.Count == 0 && Complete("SET IDENTITY_INSERT d|").KeywordsOnly is null, "a set option's value; IDENTITY_INSERT takes a table");
            check(!Has(Complete("MERGE dbo.T AS t USING dbo.U AS u ON t.a = u.a WHEN NOT MATCHED THEN INSERT (a) se|"), "SELECT"), "a MERGE's INSERT takes only VALUES or DEFAULT VALUES");
            check(!Has(Complete("GRANT SELECT ON dbo.T TO u\nun|"), "UNION") && !Has(Complete("DENY SELECT ON dbo.T TO u ex|"), "EXCEPT"), "a permission's SELECT is no query");
            var afterSetDefault = Complete("CREATE TABLE dbo.T (a INT REFERENCES dbo.U (id) ON DELETE SET DEFAULT ch|");
            check(Has(afterSetDefault, "CHECK") && !Has(afterSetDefault, "CHOOSE"), "ON DELETE SET DEFAULT is a finished action");
            var subquery = Complete("SELECT a FROM dbo.T WHERE b IN (se|").Items;
            check(subquery.Where(i => i.Label.StartsWith("SE", StringComparison.OrdinalIgnoreCase)).OrderBy(i => i.SortText, StringComparer.Ordinal).FirstOrDefault()?.Label == "SELECT",
                "SELECT leads the words starting se where a subquery may open");
            // A table or column named like a statement's word keeps its clause keywords.
            check(Has(Complete("SELECT * FROM dbo.Member wh|"), "WHERE") && Has(Complete("SELECT member fr|"), "FROM") && Has(Complete("SELECT * FROM dbo.Member\nor|"), "ORDER BY")
                && Complete("SELECT a FROM dbo.T t WHERE t.default_schema = ap|").KeywordsOnly is null, "MEMBER and DEFAULT_SCHEMA = are name places only in their own statements");
            foreach (var withDesc in new[]
            {
                "SELECT SUM(p.rows) OVER (ORDER BY p.rows de|", "SELECT ROW_NUMBER() OVER (ORDER BY rows de|", "SELECT SUM(a) OVER (PARTITION BY range ORDER BY a + 1 de|"
            })
                check(Has(Complete(withDesc), "DESC"), $"a column named rows or range opens no window frame: {withDesc}");
            check(Has(Complete("ALTER DATABASE db SET READ_ONLY\nse|"), "SELECT") && Has(Complete("ALTER DATABASE db SET RECOVERY si|"), "SIMPLE")
                && Has(Complete("ALTER DATABASE db SET re|"), "RECOVERY") && Has(Complete("SET NOCOUNT\nse|"), "SELECT"), "ALTER DATABASE's SET is its own; a new line ends a session option");
            var fetchNewLine = Complete("FETCH NEXT FROM cur\nwh|");
            check(Complete("FETCH NEXT FROM cur\nin|").LineKeywords?.Contains("INTO") == true && !Has(fetchNewLine, "wh") && Has(fetchNewLine, "WHILE"),
                "a cursor FETCH's FROM names no table, and INTO ranks first on the next line");
            check(Has(Complete("IF @@TRANCOUNT > 0 ROLLBACK TRAN el|"), "ELSE"), "ELSE may follow a transaction on its line inside an IF");
            check(Has(Complete("INSERT INTO dbo.T (a) OUTPUT inserted.a, inserted.b in|"), "INTO"), "an INSERT's OUTPUT clause may take INTO");
            check(Has(Complete("SELECT a FROM dbo.T ORDER BY a OFFSET 5 ROWS\nFETCH NEXT FROM cur INTO @id\nwh|"), "WHILE"), "a cursor FETCH after OFFSET n ROWS is its own statement");
            foreach (var nameOnly in new[]
            {
                "CREATE TRIGGER tr|", "CREATE VIEW re|", "CREATE STATISTICS st|", "DECLARE cu|", "DROP DATABASE IF EXISTS app, ap|",
                "GRANT SELECT ON dbo.T TO app, re|", "BACKUP DATABASE Re|",
                "ALTER LOGIN app WITH DEFAULT_DATABASE = ap|", "ALTER ROLE r WITH NAME = ap|"
            })
            {
                var listed = Complete(nameOnly);
                check(listed.Items.Count == 0 && listed.KeywordsOnly == true, $"only a name can go here, so nothing is listed: {nameOnly}");
            }
            check(Has(Complete("REVOKE SELECT ON dbo.T FROM app\nse|"), "SELECT") && Has(Complete("REVOKE SELECT ON dbo.T FROM app ca|"), "CASCADE")
                && Has(Complete("GRANT SELECT ON dbo.T TO app wi|"), "WITH GRANT OPTION"), "a principal is no table, and what follows it is listed");
            check(Has(Complete("SELECT 1\nope|"), "OPEN") && Has(Complete("|"), "DEALLOCATE") && Has(Complete("|"), "GOTO"), "the cursor statements and GOTO are statement keywords");
            foreach (var (source, keyword) in new[]
            {
                ("GRANT se|", "SELECT"), ("GRANT SELECT, up|", "UPDATE"), ("GRANT SELECT o|", "ON"), ("GRANT SELECT ON dbo.T to|", "TO"), ("REVOKE SELECT ON dbo.T fr|", "FROM"),
                ("SELECT a FROM dbo.T OPTION (re|", "RECOMPILE"), ("SELECT a FROM dbo.T OPTION (RECOMPILE, ma|", "MAXDOP"), ("SET no|", "NOCOUNT"),
                ("SET TRANSACTION ISOLATION LEVEL READ un|", "UNCOMMITTED"), ("SET TRANSACTION is|", "ISOLATION LEVEL"), ("DECLARE cur CURSOR FAST_FORWARD FOR se|", "SELECT"),
                ("SELECT a FROM dbo.T WINDOW w AS (ORDER BY b ROWS be|", "BETWEEN")
            })
            {
                var listed = Complete(source);
                check(Has(listed, keyword) && listed.KeywordsOnly == true, $"only the keywords that can follow are listed: {source}");
            }
            check(Has(Complete("DECLARE cur CURSOR FOR\nse|"), "SELECT") && Has(Complete("GRANT SELECT ON dbo.T TO u WITH GRANT OPTION\nse|"), "SELECT"),
                "a statement or a cursor's query may start on the next line");
            check(Complete("SELECT SUM(a) OVER (ORDER BY b ro|").LineKeywords?.Contains("ROWS") == true && Complete("SELECT SUM(a) OVER (ORDER BY b ROWS 1 PRECEDING) ro|").LineKeywords is null,
                "ROWS and RANGE may follow a window's ORDER BY item");
            // A column named name or login keeps its expression list in views, procedures, constraints and indexes.
            foreach (var expression in new[]
            {
                "CREATE VIEW dbo.v AS SELECT o.id FROM sys.objects o WHERE o.name = up|", "CREATE VIEW dbo.v AS SELECT name = up|",
                "CREATE PROCEDURE dbo.p AS\nSELECT id FROM sys.objects WHERE name = up|", "CREATE TABLE dbo.T (name varchar(10), CONSTRAINT ck CHECK (name = up|",
                "CREATE INDEX ix ON dbo.T (a) WHERE name = up|", "ALTER TABLE dbo.T ADD CONSTRAINT ck CHECK (login = up|", "ALTER VIEW dbo.v AS SELECT id FROM dbo.T WHERE name = up|"
            })
                check(Has(Complete(expression), "UPPER"), $"name = takes an expression outside a principal's options: {expression}");
            check(Complete("ALTER USER app WITH NAME = ap|").Items.Count == 0 && Complete("CREATE USER app WITH DEFAULT_SCHEMA = db|").Items.Count == 0
                && Complete("ALTER LOGIN app WITH PASSWORD = 'x', DEFAULT_DATABASE = ma|").Items.Count == 0, "a principal's name options take only a name");
            // ALTER DATABASE's SET is its own statement in the bounds: a new line after its option may start the next statement.
            foreach (var afterOption in new[]
            {
                "ALTER DATABASE db SET TRUSTWORTHY ON\nse|", "ALTER DATABASE db SET ANSI_NULLS OFF\nse|", "ALTER DATABASE db SET QUERY_STORE = ON\nse|",
                "ALTER DATABASE db SET READ_ONLY\nse|", "ALTER DATABASE db SET RECOVERY SIMPLE\nse|"
            })
                check(Has(Complete(afterOption), "SELECT"), $"a statement may start after ALTER DATABASE's option: {afterOption}");
            check(Has(Complete("ALTER DATABASE db SET TRUSTWORTHY o|"), "ON") && !Has(Complete("ALTER DATABASE db SET no|"), "NOCOUNT")
                && Complete("ALTER TABLE dbo.T SET |").KeywordsOnly is null && Has(Complete("ALTER TABLE dbo.T REBUILD\nSET no|"), "NOCOUNT"),
                "ALTER DATABASE's options are not a session's, and ALTER TABLE's SET takes neither");
            check(Has(Complete("SELECT a FROM dbo.T WHERE b = 2\nop|"), "OPTION") && Complete("SELECT a FROM dbo.T WHERE b = 2\nop|").LineKeywords?.Contains("OPTION") == true,
                "OPTION ranks ahead of OPEN on a new line after a finished query clause");
            check(!Has(Complete("GRANT SELECT (id, co|"), "CONTROL") && Has(Complete("GRANT CREATE ta|"), "TABLE") && Has(Complete("GRANT ALTER ANY sc|"), "SCHEMA")
                && Has(Complete("GRANT VIEW de|"), "DEFINITION"), "a GRANT's column list and its permissions' second words");
            check(Has(Complete("ALTER TABLE dbo.T ENABLE TRIGGER al|"), "ALL") && Has(Complete("ALTER TABLE dbo.T DISABLE TRIGGER ALL\nse|"), "SELECT"),
                "ENABLE TRIGGER takes ALL, and a statement may follow it");
            check(Complete("WITH a AS (SELECT 1 x), b AS (SELECT TOP 5 x FROM a ORDER BY x ro|").LineKeywords is null
                && Has(Complete("SELECT a FROM dbo.T WINDOW v AS (ORDER BY a), w AS (ORDER BY b ROWS be|"), "BETWEEN"), "a second CTE is no window; a second window is");
            foreach (var nameOnly in new[] { "CREATE UNIQUE NONCLUSTERED INDEX ap|", "CREATE INDEX ap|" })
            {
                var listed = Complete(nameOnly);
                check(listed.Items.Count == 0 && listed.KeywordsOnly == true, $"only a name can go here, so nothing is listed: {nameOnly}");
            }
            check(!Has(Complete("GRANT SELECT ON re|"), "REPLACE"), "a permission's ON is no join's");
            // A query's tail keywords are keyed after its clauses, so one letter keeps FROM, OVER and ORDER BY first.
            bool SortsBefore(LanguageCompletionResult result, string first, string second) =>
                result.Items.FirstOrDefault(i => i.Label == first) is { } a && result.Items.FirstOrDefault(i => i.Label == second) is { } b
                && string.CompareOrdinal(a.SortText, b.SortText) < 0;
            check(SortsBefore(Complete("SELECT a, b\nf|"), "FROM", "FOR JSON") && SortsBefore(Complete("SELECT a, b\no|"), "ORDER BY", "OPTION"),
                "one letter after a select list keeps FROM ahead of FOR JSON");
            check(Complete("UPDATE dbo.T SET a = 1 WHERE b = 2\nop|").LineKeywords?.Contains("OPTION") == true
                && Complete("SELECT CASE WHEN a = 1 THEN 'x'\nfo|").LineKeywords is null, "OPTION follows an UPDATE; no query tail inside an open CASE");
            check(Complete("ALTER TABLE dbo.T ENABLE TRIGGER tr1, re|").Items.Count == 0 && Has(Complete("DROP TABLE dbo.a, Or|"), "[dbo].[Orders]")
                && Has(Complete("DROP TABLE IF EXISTS dbo.a, Or|"), "[dbo].[Orders]") && Complete("CREATE SPATIAL INDEX sp|").Items.Count == 0
                && Complete("CREATE PRIMARY XML INDEX px|").Items.Count == 0 && Complete("GRANT SELECT ON SCHEMA::sa|").Items.Count == 0,
                "later names of a list, and more index kinds, take only a name");
            check(!Has(Complete("ALTER DATABASE SCOPED CONFIGURATION SET pa|"), "PARSEONLY"), "a database's scoped configuration takes no session options");
            var scoped = Complete("ALTER DATABASE SCOPED CONFIGURATION SET ma|");
            var secondary = Complete("ALTER DATABASE SCOPED CONFIGURATION FOR SECONDARY SET pa|");
            var scopedValue = Complete("ALTER DATABASE SCOPED CONFIGURATION SET LEGACY_CARDINALITY_ESTIMATION = o|");
            check(Has(scoped, "MAXDOP") && scoped.KeywordsOnly == true && Has(secondary, "PARAMETER_SNIFFING") && secondary.KeywordsOnly == true
                && Has(scopedValue, "ON") && Has(scopedValue, "OFF") && scopedValue.KeywordsOnly == true && !Has(scopedValue, "OPENJSON"),
                "a scoped configuration's options and values");
            check(!Has(Complete("ALTER DATABASE SCOPED CONFIGURATION SET cl|"), "CLEAR PROCEDURE_CACHE") && Has(Complete("ALTER DATABASE SCOPED CONFIGURATION cl|"), "CLEAR PROCEDURE_CACHE")
                && Has(Complete("ALTER DATABASE SCOPED CONFIGURATION se|"), "SET") && Has(Complete("ALTER DATABASE SCOPED CONFIGURATION FOR SECONDARY se|"), "SET")
                && !Has(Complete("ALTER DATABASE SCOPED CONFIGURATION SET MAXDOP = o|"), "ON"), "CLEAR PROCEDURE_CACHE follows CONFIGURATION, not SET");
            // Each statement's own words, listed alone (the catalogue gaps that once listed functions or nothing).
            foreach (var (source, keyword) in new[]
            {
                ("ALTER DATABASE db SET READ_ONLY, re|", "RECOVERY"), ("ALTER DATABASE db SET READ_ONLY, RECOVERY s|", "SIMPLE"),
                ("ALTER DATABASE db SET SINGLE_USER WITH ro|", "ROLLBACK IMMEDIATE"), ("ALTER DATABASE db SET SINGLE_USER WITH no|", "NO_WAIT"),
                ("ALTER DATABASE db SET SINGLE_USER WITH ROLLBACK im|", "IMMEDIATE"), ("ALTER DATABASE db SET SINGLE_USER WITH ROLLBACK AFTER 10 se|", "SECONDS"),
                ("KILL 53 wi|", "WITH STATUSONLY"), ("KILL 53 WITH st|", "STATUSONLY"), ("SELECT 1\nKILL 53 WITH st|", "STATUSONLY"),
                ("DBCC ch|", "CHECKDB"), ("DBCC CHECKDB WITH no|", "NO_INFOMSGS"), ("DBCC CHECKDB (db) WITH NO_INFOMSGS, ph|", "PHYSICAL_ONLY"),
                ("SELECT 1\nDBCC CHECKTABLE ('dbo.T') WITH ta|", "TABLERESULTS"), ("BEGIN DISTRIBUTED tr|", "TRANSACTION"),
                ("ALTER AUTHORIZATION o|", "ON"), ("ALTER AUTHORIZATION ON SCHEMA::app t|", "TO"), ("ALTER AUTHORIZATION ON ASYMMETRIC k|", "KEY::"),
                ("ALTER AUTHORIZATION ON dbo.T t|", "TO"), ("ALTER AUTHORIZATION ON dbo.Send TO sc|", "SCHEMA OWNER"),
                ("ALTER AUTHORIZATION ON OBJECT::dbo.Move TO sc|", "SCHEMA OWNER"), ("ALTER AUTHORIZATION ON OBJECT::db..T t|", "TO"),
                ("ALTER AUTHORIZATION ON Send t|", "TO"), ("ALTER LOGIN app WITH NAME = Send, pa|", "PASSWORD"), ("GRANT SELECT ON dbo.T (a, b) TO app WITH gr|", "GRANT OPTION"), ("ALTER DATABASE db SET RECOVERY FULL WITH ro|", "ROLLBACK IMMEDIATE"),
                ("ALTER DATABASE db SET AUTO_CLOSE OFF WITH no|", "NO_WAIT"), ("ALTER DATABASE db SET RECOVERY FULL WITH ROLLBACK AFTER 5 se|", "SECONDS"),
                ("ALTER DATABASE db SET SINGLE_USER WITH ROLLBACK IMMEDIATE\nDBCC CHECKDB (db, REPAIR_ALLOW_DATA_LOSS) WITH no|", "NO_INFOMSGS"),
                ("ALTER DATABASE db SET OFFLINE\nDBCC CHECKDB WITH NO_INFOMSGS, ph|", "PHYSICAL_ONLY"), ("GRANT VIEW SERVER STATE TO app\nDBCC SQLPERF(LOGSPACE) WITH no|", "NO_INFOMSGS"),
                ("DBCC SHRINKFILE (1) WITH wa|", "WAIT_AT_LOW_PRIORITY"), ("DECLARE c CURSOR FOR SELECT a FROM dbo.T FOR sy|", "SYSTEM_TIME"), ("CREATE js|", "JSON INDEX"),
                ("SELECT a COLLATE Latin1_General_100_BIN2|", "Latin1_General_100_BIN2"), ("GRANT VIEW an|", "ANY DEFINITION"), ("GRANT VIEW ANY de|", "DEFINITION"),
                ("GRANT CREATE ANY d|", "DATABASE"), ("GRANT ADMINISTER bu|", "BULK OPERATIONS"), ("GRANT ALTER ANY DATABASE dd|", "DDL TRIGGER"),
                ("GRANT ALTER ANY DATABASE o|", "ON"), ("GRANT ALTER ANY EVENT se|", "SESSION"), ("GRANT CONNECT re|", "REPLICATION"),
                ("GRANT SELECT ON dbo.T TO app, public WITH gr|", "GRANT OPTION"),
                ("ALTER AUTHORIZATION ON XML SCHEMA c|", "COLLECTION::"), ("ALTER AUTHORIZATION ON REMOTE SERVICE b|", "BINDING::"),
                ("ALTER AUTHORIZATION ON dbo.T TO SCHEMA o|", "OWNER"), ("GRANT ALTER ANY DATABASE SCOPED co|", "CONFIGURATION"),
                ("GRANT VIEW ANY er|", "ERROR LOG"), ("DBCC CHECKCONSTRAINTS WITH al|", "ALL_CONSTRAINTS"), ("CREATE APPLICATION ROLE r WITH pa|", "PASSWORD"),
                ("DBCC sh|", "SHOWCONTIG"), ("GRANT VIEW ANY ERROR l|", "LOG"), ("GRANT ADMINISTER BULK o|", "OPERATIONS"), ("GRANT AUTHENTICATE se|", "SERVER"), ("GRANT AUTHENTICATE SERVER t|", "TO"),
                ("GRANT VIEW ANY COLUMN ENCRYPTION KEY DEFINITION t|", "TO"), ("DECLARE c CURSOR FOR SELECT a FROM dbo.T FOR SYSTEM_TIME AS OF '2020-01-01' FOR up|", "UPDATE"),
                ("GRANT VIEW ANY COLUMN ma|", "MASTER KEY DEFINITION"), ("CREATE cr|", "CRYPTOGRAPHIC PROVIDER"),
                ("ALTER AUTHORIZATION ON OBJECT::dbo.T TO sc|", "SCHEMA OWNER"), ("CREATE un|", "UNIQUE"), ("CREATE ta|", "TABLE"), ("CREATE UNIQUE no|", "NONCLUSTERED"),
                ("CREATE UNIQUE CLUSTERED in|", "INDEX"), ("CREATE OR al|", "ALTER"), ("CREATE OR ALTER pr|", "PROCEDURE"),
                ("GRANT SELECT ON dbo.T TO app WITH gr|", "GRANT OPTION"), ("GRANT SELECT ON dbo.T TO app WITH GRANT op|", "OPTION"),
                ("SELECT a COLLATE la|", "Latin1_General_CI_AS"), ("CREATE TABLE dbo.T (a varchar(10) COLLATE da|", "DATABASE_DEFAULT"),
                ("ALTER LOGIN app en|", "ENABLE"), ("ALTER APPLICATION ROLE r WITH pa|", "PASSWORD"), ("CREATE USER u FOR lo|", "LOGIN"),
                ("CREATE USER u FROM ex|", "EXTERNAL PROVIDER"), ("DECLARE c CURSOR FOR SELECT a FROM dbo.T FOR up|", "UPDATE"),
                ("DECLARE c CURSOR LOCAL FAST_FORWARD FOR SELECT a FROM dbo.T WHERE b IN (SELECT c FROM dbo.U) FOR re|", "READ ONLY"),
                ("DECLARE c CURSOR FOR SELECT a FROM dbo.T FOR UPDATE o|", "OF"), ("GRANT ba|", "BACKUP DATABASE"), ("GRANT ba|", "BACKUP LOG"),
                ("GRANT co|", "CONNECT SQL"), ("GRANT co|", "CONNECT ANY DATABASE"), ("GRANT co|", "CONTROL SERVER"), ("GRANT BACKUP d|", "DATABASE"),
                ("GRANT BACKUP DATABASE t|", "TO"), ("GRANT CONNECT s|", "SQL"), ("GRANT CONNECT ANY d|", "DATABASE"), ("GRANT CONNECT ANY DATABASE t|", "TO"),
                ("GRANT CONTROL s|", "SERVER"), ("GRANT CONTROL SERVER t|", "TO"), ("GRANT IMPERSONATE an|", "ANY LOGIN"), ("GRANT IMPERSONATE ANY l|", "LOGIN"),
                ("GRANT ALTER ANY ap|", "APPLICATION ROLE"), ("GRANT ALTER an|", "ANY CREDENTIAL"), ("GRANT ALTER ANY APPLICATION ROLE t|", "TO")
            })
            {
                var listed = Complete(source);
                check(Has(listed, keyword) && listed.KeywordsOnly == true, $"only the keywords that can follow are listed: {source}: {keyword}");
            }
            // ALTER AUTHORIZATION ON |: an object (the default class) or a class; TO |: a principal or SCHEMA OWNER, a typed name kept on Enter.
            var authorizationOn = Complete("ALTER AUTHORIZATION ON sc|");
            var authorizationTo = Complete("ALTER AUTHORIZATION ON OBJECT::dbo.T TO sc|");
            check(Has(authorizationOn, "SCHEMA::") && Has(Complete("ALTER AUTHORIZATION ON |"), "[dbo].[Orders]") && authorizationOn.KeywordsOnly is null
                && Has(authorizationTo, "SCHEMA OWNER") && authorizationTo.NameFollowers?.Contains("SCHEMA") == true,
                "ALTER AUTHORIZATION's ON takes an object or a class, and its TO a principal or SCHEMA OWNER");
            check(!Has(Complete("ALTER DATABASE db SET SINGLE_USER WITH ROLLBACK IMMEDIATE\nDBCC CHECKDB (db, REPAIR_ALLOW_DATA_LOSS) WITH ro|"), "ROLLBACK IMMEDIATE")
                && !Has(Complete("GRANT VIEW SERVER STATE TO app\nDBCC SQLPERF(LOGSPACE) WITH gr|"), "GRANT OPTION"),
                "a later DBCC's WITH takes neither ALTER DATABASE's termination nor GRANT OPTION");
            // Every collation that a listed one starts with is listed too, so Enter never lengthens a typed collation.
            var collationEnds = new[] { "_CI_AS", "_CS_AS", "_CI_AI", "_CS_AI", "_BIN", "_BIN2", "_SC" };
            check(TsqlCatalog.CollationKeywords.All(name => Enumerable.Range(1, name.Length - 1).Where(cut => name[cut] == '_').Select(cut => name[..cut])
                    .Where(prefix => collationEnds.Any(end => prefix.EndsWith(end, StringComparison.Ordinal))).All(TsqlCatalog.CollationKeywords.Contains)),
                "each listed collation's shorter collations are listed");
            check(!Has(Complete("CREATE APPLICATION ROLE r WITH na|"), "NAME") && Has(Complete("ALTER APPLICATION ROLE r WITH na|"), "NAME"),
                "only ALTER APPLICATION ROLE renames");
            check(!Has(Complete("DECLARE c CURSOR FOR SELECT a FROM dbo.T FOR x|"), "XML"), "a cursor's query takes no FOR XML or FOR JSON");
            check(!Has(Complete("DECLARE c CURSOR FOR SELECT a FROM dbo.T WHERE b = 1 FOR sy|"), "SYSTEM_TIME") && Complete("ALTER AUTHORIZATION ON ASYMMETRIC KEY |") is { KeywordsOnly: true } key && key.Items.Count == 0,
                "FOR SYSTEM_TIME only after a table, and a whole class takes only its ::");
            check(!Has(Complete("CREATE un|"), "UNICODE") && Has(Complete("BEGIN di|"), "DISTRIBUTED TRANSACTION") && Has(Complete("BEGIN di|"), "DECLARE"),
                "CREATE lists its kinds, not functions; BEGIN takes a transaction as well as a block's statement");
            foreach (var nameOnly in new[] { "BEGIN DISTRIBUTED TRAN tr|", "ALTER AUTHORIZATION ON SCHEMA::ap|" })
            {
                var listed = Complete(nameOnly);
                check(listed.Items.Count == 0 && listed.KeywordsOnly == true, $"only a name can go here, so nothing is listed: {nameOnly}");
            }
            // The same words never reach a following statement, nor a place inside the statement where they do not go.
            foreach (var elsewhere in new[]
            {
                "ALTER DATABASE db SET READ_ONLY;\nSELECT a, ro|", "ALTER DATABASE db SET QUERY_STORE = ON (OPERATION_MODE = READ_WRITE, ro|",
                "KILL 53\nSELECT ro|", "DBCC CHECKDB\nSELECT a, ro|", "DBCC CHECKDB WITH NO_INFOMSGS\nSELECT a, ro|", "BEGIN TRAN\nSELECT di|", "ALTER AUTHORIZATION ON dbo.T TO dbo\nSELECT ro|",
                "CREATE TABLE dbo.T (a int)\nSELECT a, un|", "ALTER LOGIN app ENABLE\nSELECT a FROM dbo.T t WHERE t.x = en|",
                "CREATE USER u FOR LOGIN l\nSELECT a FROM dbo.T WHERE b = ro|", "DECLARE c CURSOR FOR SELECT a FROM dbo.T\nSELECT b FROM dbo.U WHERE c = up|",
                "SELECT a FROM dbo.T WHERE b IN (SELECT c FROM dbo.U FOR up|", "ALTER DATABASE db SET SINGLE_USER WITH ROLLBACK AFTER 10\nSELECT se|",
                "ALTER DATABASE db SET RECOVERY FULL\nBACKUP DATABASE db TO DISK = 'a.bak', ro|", "ALTER DATABASE db SET RECOVERY FULL\nRESTORE DATABASE db FROM DISK = 'a', ro|",
                "ALTER DATABASE db SET RECOVERY SIMPLE\nBACKUP LOG db TO MyDevice WITH ro|", "ALTER AUTHORIZATION ON DATABASE::db TO sa\nBACKUP DATABASE db TO sc|",
                "ALTER DATABASE db SET RECOVERY FULL\nTHROW 50000, |", "ALTER DATABASE db SET OFFLINE\nTHROW 50000, 'x', |",
                "ALTER DATABASE db SET OFFLINE\nRECEIVE conversation_handle, |",
                "DBCC CHECKDB WITH NO_INFOMSGS\nRECEIVE conversation_handle, m|", "DBCC CHECKDB WITH NO_INFOMSGS\nTHROW 50000, |",
                "DBCC CHECKDB (db) WITH NO_INFOMSGS, TABLERESULTS\nTHROW 50000, 'x', |", "ALTER APPLICATION ROLE r WITH NAME = n\nTHROW 50000, |",
                "ALTER LOGIN app WITH PASSWORD = 'x'\nTHROW 50000, |", "CREATE STATISTICS s ON dbo.T (a) WITH FULLSCAN\nTHROW 50000, |",
                "DECLARE c CURSOR FOR SELECT a FROM dbo.T\nSELECT b FROM dbo.U FOR |",
                "ALTER AUTHORIZATION ON dbo.T\nMOVE CONVERSATION @h TO |",
                "ALTER AUTHORIZATION ON dbo.T\nBACKUP DATABASE db TO |", "ALTER AUTHORIZATION ON dbo.T\nADD SENSITIVITY CLASSIFICATION TO |",
                "GRANT SELECT ON dbo.T TO app\nBACKUP DATABASE db TO MyDevice WITH |", "GRANT SELECT ON dbo.T TO app\nRESTORE DATABASE db FROM MyDevice WITH |",
                "GRANT SELECT ON dbo.T\nBACKUP DATABASE db TO MyDevice WITH |"
            })
                check(Complete(elsewhere).KeywordsOnly is null, $"a statement's own words stay in that statement: {elsewhere}");
            // WITH (...) after a table has its own keyword list. Check the whole list before
            // filtering to "no", which alone could hide a leaked STATUSONLY or GRANT OPTION.
            foreach (var (preceding, table) in new[] { ("KILL 53", "dbo.T"), ("GRANT SELECT ON dbo.T TO app", "dbo.U") })
            {
                var withHints = $"SELECT a FROM {table} WITH (";
                var afterStatement = Complete($"{preceding}\n{withHints}|");
                check(afterStatement.KeywordsOnly == true && Has(afterStatement, "NOLOCK")
                    && !Has(afterStatement, "STATUSONLY") && !Has(afterStatement, "GRANT OPTION")
                    && afterStatement.Items.Select(i => i.Label).SequenceEqual(Complete(withHints + "|").Items.Select(i => i.Label))
                    && Has(Complete($"{preceding}\n{withHints}no|"), "NOLOCK"),
                    $"a table hint list after {preceding} contains only the same hints as a standalone SELECT");
            }
            check(Has(Complete("KILL 53\nse|"), "SELECT") && Has(Complete("ALTER AUTHORIZATION ON dbo.T TO dbo\nse|"), "SELECT"), "a statement may start on the line after KILL or ALTER AUTHORIZATION");
            // SET STATISTICS IO ON is a session option, not CREATE STATISTICS' ON; a join on a table named Statistics is a join.
            foreach (var sql in new[] { "SET STATISTICS IO ON\nse|", "SET STATISTICS TIME ON\nse|", "SET STATISTICS IO, TIME ON\nse|" })
                check(Has(Complete(sql), "SELECT") && MayStart(sql), "a statement follows " + sql);
            check(Has(Complete("SET STATISTICS IO ON se|"), "SERVERPROPERTY"), "SET STATISTICS IO ON se reads like SET NOCOUNT ON se, no object site");
            check(Has(Complete("SELECT * FROM dbo.Orders o JOIN dbo.Statistics s ON re|"), "REPLACE"),
                "a join on a table named Statistics");
            check(Complete("DECLARE @t TABLE (id int)\nSELECT a FROM dbo.T WHERE b = 1\nop|").LineKeywords?.Contains("OPTION") == true,
                "a query after an unsplit table variable's DECLARE takes OPTION");
            check(!Has(Complete("DROP INDEX ix1 ON dbo.T, ix2 ON db|"), "DB_NAME") && Has(Complete("CREATE EVENT NOTIFICATION n ON DATABASE fo|"), "FOR")
                && !Has(Complete("CREATE EVENT NOTIFICATION n ON DATABASE fo|"), "FORMAT"), "a dropped list's second ON and an event notification's FOR");
            // A statement that ends in a keyword lets the next line start one, so Enter accepts the starter, not a function.
            foreach (var (prefix, starter) in new[]
            {
                ("GRANT SELECT ON dbo.T TO public", "GRANT"), ("DENY SELECT ON dbo.T TO app, public", "DELETE"), ("REVOKE SELECT ON dbo.T FROM public", "SELECT"),
                ("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ", "BEGIN"), ("CREATE LOGIN app WITH PASSWORD = 'x', CHECK_POLICY = OFF", "USE"),
                ("ALTER LOGIN app WITH CHECK_POLICY = OFF", "BEGIN"), ("ALTER LOGIN app WITH CHECK_EXPIRATION = ON", "SELECT"), ("REVERT", "SELECT"),
                ("EXEC sp_configure 'show advanced options', 1\nRECONFIGURE", "EXEC"), ("ALTER DATABASE db SET RECOVERY FULL", "USE"),
                ("UPDATE STATISTICS dbo.T WITH SAMPLE 50 PERCENT", "UPDATE"), ("ALTER INDEX ix ON dbo.T REBUILD PARTITION = ALL", "UPDATE"),
                ("ALTER TABLE dbo.T REBUILD PARTITION = ALL", "SELECT"), ("CLOSE ALL", "SELECT"), ("CLOSE MASTER KEY", "SELECT"),
                ("ALTER TABLE dbo.T ADD b int NULL DEFAULT 0 WITH VALUES", "SELECT"), ("SELECT a FROM dbo.T FOR BROWSE", "SELECT"),
                ("ALTER DATABASE db MODIFY FILEGROUP fg DEFAULT", "SELECT"), ("CREATE FULLTEXT CATALOG ft AS DEFAULT", "SELECT"),
                ("ALTER QUEUE q WITH STATUS = ON", "SELECT"), ("SHUTDOWN", "SELECT"),
            })
            {
                var sql = prefix + "\n" + starter[..2].ToLowerInvariant() + "|";
                check(Has(Complete(sql), starter) && MayStart(sql), "a statement may start after " + prefix);
            }
            check(!MayStart("SELECT TOP 10 PERCENT\nco|") && !MayStart("CREATE MASTER KEY\nen|"), "a TOP's PERCENT and an unfinished MASTER KEY go on");
            check(Complete("CREATE FULLTEXT INDEX ON dbo.T (a) KEY INDEX pk ON ca|").Items.Count == 0 && Complete("CREATE FULLTEXT INDEX ON dbo.T (a) KEY INDEX p|").Items.Count == 0,
                "a full-text index's KEY INDEX and catalogue take only a name");
            check(Has(Complete("CREATE EVENT NOTIFICATION n ON SERVER fo|"), "FOR") && Has(Complete("CREATE EVENT NOTIFICATION n ON QUEUE q fo|"), "FOR")
                && Has(Complete("CREATE EVENT NOTIFICATION n ON da|"), "DATABASE") && !Has(Complete("CREATE EVENT NOTIFICATION n ON da|"), "DATEADD")
                && Has(Complete("CREATE EVENT NOTIFICATION n ON DATABASE WITH FAN_IN fo|"), "FOR"), "an event notification's scopes");
            check(Has(Complete("ALTER DATABASE SCOPED CONFIGURATION FOR se|"), "SECONDARY") && Has(Complete("ALTER DATABASE SCOPED CONFIGURATION CLEAR p|"), "PROCEDURE_CACHE")
                && Has(Complete("ALTER DATABASE SCOPED CONFIGURATION SET ELEVATE_ONLINE = w|"), "WHEN_SUPPORTED")
                && !Has(Complete("ALTER DATABASE SCOPED CONFIGURATION SET PAUSED_RESUMABLE_INDEX_ABORT_DURATION_MINUTES = o|"), "ON"), "a scoped configuration's other words");
            check(Has(Complete("SET STATISTICS IO, TIME o|"), "ON") && Has(Complete("SET ANSI_NULLS, QUOTED_IDENTIFIER of|"), "OFF"), "a list of switches takes ON or OFF");
            check(Has(Complete("CREATE STATISTICS st ON dbo.T (a) WITH fu|"), "FULLSCAN") && Has(Complete("CREATE STATISTICS st ON dbo.T (a) WITH FULLSCAN, no|"), "NORECOMPUTE"),
                "statistics' options");
            check(Has(Complete("CREATE LOGIN app WITH PASSWORD = 'x', CHECK_EXPIRATION = ON, ch|"), "CHECK_POLICY") && !Has(Complete("CREATE LOGIN app WITH PASSWORD = 'x', ch|"), "CHOOSE"),
                "a login's later options");
            check(!Has(Complete("CREATE EVENT SESSION s ON SERVER fo|"), "FOR") && !Has(Complete("CREATE EVENT SESSION s ON SERVER wi|"), "WITH FAN_IN")
                && Has(Complete("CREATE EVENT NOTIFICATION n ON QUEUE dbo.q fo|"), "FOR") && Has(Complete("DROP EVENT NOTIFICATION n ON da|"), "DATABASE")
                && !Has(Complete("DROP EVENT NOTIFICATION n ON da|"), "DATEADD"), "an event notification's words, not an event session's");
            // Another statement's WITH, which the bounds do not split from a login's or statistics', takes none of their options.
            foreach (var sql in new[] { "ALTER LOGIN app ENABLE\nRAISERROR ('x', 16, 1) WITH no|", "CREATE STATISTICS st ON dbo.T (a)\nRAISERROR ('x', 16, 1) WITH no|",
                "ALTER LOGIN app WITH PASSWORD = 'x'\nDBCC CHECKDB WITH no|", "ALTER LOGIN app WITH PASSWORD = 'x'\nBACKUP DATABASE db TO DISK = 'a', no|",
                "CREATE STATISTICS st ON dbo.T (a) WITH FULLSCAN\nDBCC SHOW_STATISTICS ('dbo.T', st) WITH no|" })
                check(!Has(Complete(sql), "NO CREDENTIAL") && !Has(Complete(sql), "NORECOMPUTE"), "another statement's WITH: " + sql);
            foreach (var (prefix, starter) in new[] { ("ALTER DATABASE SCOPED CONFIGURATION SET PARAMETER_SNIFFING = PRIMARY", "SELECT"),
                ("ALTER TABLE dbo.T ALTER COLUMN c DROP ROWGUIDCOL", "SELECT"), ("EXEC dbo.p DEFAULT", "SELECT"), ("DROP MASTER KEY", "SELECT"), ("SETUSER", "SELECT"),
                ("ALTER TABLE dbo.T ADD CONSTRAINT fk FOREIGN KEY (a) REFERENCES dbo.U (a) NOT FOR REPLICATION", "SELECT") })
                check(MayStart(prefix + "\nse|"), "a statement may start after " + prefix);
            foreach (var attribute in new[] { "ROWGUIDCOL", "SPARSE", "PERSISTED", "MASKED", "HIDDEN" })
            {
                var next = Complete($"ALTER TABLE dbo.T ALTER COLUMN [c] DROP /* attribute */ {attribute}\r\nse|");
                check(next.StatementMayStart == true && Has(next, "SELECT"), $"a statement follows DROP {attribute} on a column");
            }
            var standaloneDrop = Complete("DROP QUEUE\nse|");
            check(standaloneDrop.StatementMayStart is null && !Has(standaloneDrop, "SERVERPROPERTY"),
                "a standalone DROP still expects an object name on the next line");
            check(Has(Complete("SET ANSI_NULLS, qu|"), "QUOTED_IDENTIFIER") && Has(Complete("SET STATISTICS IO, ti|"), "TIME") && !Has(Complete("SET ANSI_NULLS, qu|"), "QUOTENAME"),
                "a list of switches takes the next switch");
            check(Has(Complete("UPDATE STATISTICS dbo.T WITH fu|"), "FULLSCAN") && Has(Complete("UPDATE STATISTICS dbo.T WITH FULLSCAN, no|"), "NORECOMPUTE")
                && Has(Complete("CREATE STATISTICS st ON dbo.T (a) WHERE a > 1 WITH fu|"), "FULLSCAN"), "UPDATE STATISTICS' and a filtered statistics' options");
            check(Has(Complete("CREATE LOGIN app WITH PASSWORD = 'x', CHECK_POLICY = o|"), "ON") && Has(Complete("CREATE USER u WITH de|"), "DEFAULT_SCHEMA")
                && Has(Complete("ALTER USER u WITH DEFAULT_SCHEMA = dbo, na|"), "NAME"), "a login's switches and a user's options");
            check(Complete("GRANT SELECT ON dbo.T TO public, re|").Items.Count == 0 && Complete("REVOKE SELECT ON dbo.T FROM public, re|").Items.Count == 0,
                "a principal list after public takes only a name");
            // A new line after a table source or a finished column definition may start a statement.
            check(MayStart("SELECT * FROM dbo.T\nex|") && Has(Complete("SELECT * FROM dbo.T\nex|"), "EXEC") && Has(Complete("SELECT * FROM dbo.T\nin|"), "INNER JOIN")
                && MayStart("ALTER TABLE dbo.T ADD c int NOT NULL\nin|") && Has(Complete("ALTER TABLE dbo.T ADD c int NOT NULL\nin|"), "INSERT")
                && !MayStart("CREATE TABLE dbo.T (a int\nnu|") && !MayStart("CREATE VIEW v AS SELECT * FROM dbo.T\nex|"), "a statement after a table source or a column");
            check(!MayStart("ALTER TABLE dbo.T ADD c int\nCONSTRAINT df\nde|") && !MayStart("ALTER TABLE dbo.T ADD CONSTRAINT pk\npr|"), "a constraint's name is followed by its kind");
            foreach (var sql in new[] { "ALTER TABLE dbo.T NOCHECK CONSTRAINT fk", "ALTER TABLE dbo.T CHECK CONSTRAINT fk", "ALTER TABLE dbo.T DROP CONSTRAINT fk" })
                check(MayStart(sql + Environment.NewLine + "se|"), "a statement may start after " + sql);
            check(!Has(Complete("CREATE LOGIN app WITH PASSWORD = 'x'\nSHUTDOWN WITH no|"), "NO CREDENTIAL") && !Has(Complete("CREATE LOGIN app WITH PASSWORD = 'x'\nEND CONVERSATION @h WITH cl|"), "CHECK_POLICY")
                && Has(Complete("ALTER LOGIN app WITH CHECK_POLICY = OFF, CHECK_EXPIRATION = of|"), "OFF"), "a login's options stop at another statement and go on after OFF");
            check(Complete("CREATE STATISTICS st ON dbo.T (a) WHERE a > 1 WITH fu|").NameFollowers is null && Has(Complete("CREATE STATISTICS st ON dbo.T (a) WITH SAMPLE 10 pe|"), "PERCENT")
                && Has(Complete("CREATE STATISTICS st ON dbo.T (a) WITH INCREMENTAL = o|"), "ON") && Has(Complete("UPDATE STATISTICS dbo.T WITH PERSIST_SAMPLE_PERCENT = o|"), "OFF"),
                "statistics' sample units and switches");
            check(Has(Complete("DROP EVENT NOTIFICATION n, m ON da|"), "DATABASE") && Complete("CREATE EVENT NOTIFICATION n ON QUEUE qu|").Items.Count == 0, "event notifications' lists and queues");
            check(MayStart("ALTER TABLE dbo.T ADD c int PRIMARY KEY\nin|") && MayStart("ALTER TABLE dbo.T ADD c int IDENTITY\nin|") && MayStart("ALTER TABLE dbo.T ADD c int UNIQUE\nin|")
                && !MayStart("ALTER TABLE dbo.T ADD CONSTRAINT pk PRIMARY KEY\ncl|") && Has(Complete("BEGIN ALTER TABLE dbo.T ADD c int NULL\nen|"), "END")
                && MayStart("CREATE TABLE dbo.T (a int) ON PRIMARY\nse|"), "a column's last option, END and a filegroup end a statement");
            foreach (var sql in new[] { "ALTER TABLE dbo.T ADD c int CONSTRAINT pk PRIMARY KEY", "ALTER TABLE dbo.T ADD c int CONSTRAINT uq UNIQUE",
                "ALTER TABLE dbo.T ADD CONSTRAINT ck CHECK (c > 0), d int IDENTITY", "ALTER TABLE dbo.T DROP CONSTRAINT a, CONSTRAINT b", "ALTER TABLE dbo.T DROP COLUMN a, CONSTRAINT b",
                "CREATE TABLE dbo.T (a int) ON PRIMARY TEXTIMAGE_ON PRIMARY" })
                check(MayStart(sql + "\nse|"), "a statement may start after " + sql);
            foreach (var sql in new[] { "ALTER TABLE dbo.T ADD PRIMARY KEY", "ALTER TABLE dbo.T ADD UNIQUE", "ALTER TABLE dbo.T ADD c int NULL, PRIMARY KEY" })
                check(!MayStart(sql + "\ncl|"), "a table constraint's columns follow " + sql);
            check(!Has(Complete("CREATE LOGIN app WITH PASSWORD = 'x'\nREVERT WITH co|"), "CHECK_POLICY"),
                "REVERT's WITH is no login's");
            check(Has(Complete("GRANT SELECT ON queue t|"), "TO") && Has(Complete("CREATE INDEX ix ON queue (a)\nwh|"), "WHERE"), "a table named queue is a table");
            check(Complete("CREATE USER app FROM LOGIN app\ngr|").ContinuesQuery is null && Complete("SELECT a FROM dbo.T\ngr|").ContinuesQuery == true,
                "a login's FROM is no query's");
            check(MayStart("ALTER TABLE dbo.T ALTER COLUMN c ADD ROWGUIDCOL\nse|") && Has(Complete("CREATE USER send FOR LOGIN send WITH de|"), "DEFAULT_SCHEMA")
                && Has(Complete("CREATE LOGIN go WITH pa|"), "PASSWORD"), "ADD ROWGUIDCOL ends a statement; a principal named like a statement word keeps its options");
            foreach (var sql in new[] { "CREATE LOGIN [d\\u] FROM WINDOWS\ncr|", "RESTORE DATABASE d FROM bak\ngr|", "GET CONVERSATION GROUP @g FROM dbo.q\ncr|" })
                check(Complete(sql).ContinuesQuery is null, "no query goes on after " + sql);
            check(!Has(Complete("CREATE USER u WITHOUT LOGIN\nREVERT WITH |"), "DEFAULT_SCHEMA") && !Has(Complete("CREATE USER u WITHOUT LOGIN\nRAISERROR ('x', 16, 1) WITH |"), "DEFAULT_SCHEMA")
                && Has(Complete("UPDATE STATISTICS dbo.send WITH fu|"), "FULLSCAN") && Has(Complete("CREATE STATISTICS st ON dbo.send (a) WITH fu|"), "FULLSCAN"),
                "only an owner's own name skips the statement words");
            check(Complete("DROP SIGNATURE FROM dbo.p BY CERTIFICATE c\ngr|").ContinuesQuery is null, "DROP SIGNATURE's FROM is no query's");
            check(Complete("DROP TABLE #t\nRECEIVE * FROM dbo.q\nwh|").ContinuesQuery == true
                && !Has(Complete("CREATE LOGIN app WITH PASSWORD = 'x'\nWAITFOR (RECEIVE TOP (1) * FROM dbo.q), TIMEOUT 100\nWITH |"), "DEFAULT_DATABASE"),
                "a RECEIVE after DDL reads a queue, and WAITFOR is another statement");
            check(Complete("CREATE STATISTICS st ON dbo.T (a)\nwh|").LineKeywords is { } statsLine && statsLine.Contains("WHERE") && !statsLine.Contains("INCLUDE"),
                "statistics take WHERE, not INCLUDE");
            // OPTION is an UPDATE's, DELETE's or MERGE's hint, not UPDATE STATISTICS', IF UPDATE()'s, a cursor's FOR UPDATE's or a cursor query's.
            check(Complete("UPDATE STATISTICS dbo.T\nop|").LineKeywords is null && Complete("IF UPDATE(a)\nop|").LineKeywords is null
                && Complete("DECLARE c CURSOR FOR SELECT a FROM dbo.T FOR UPDATE OF a\nop|").LineKeywords is null
                && Complete("DECLARE c CURSOR FOR SELECT a FROM dbo.T WHERE b = 1\nop|").LineKeywords is null
                && Complete("WITH c AS (SELECT 1 x) UPDATE dbo.T SET a = 1 WHERE b = 2\nop|").LineKeywords?.Contains("OPTION") == true
                && Complete("WITH c AS (SELECT 1 x) SELECT x FROM c WHERE x = 1\nop|").LineKeywords?.Contains("OPTION") == true,
                "OPTION follows only a statement that takes a hint");
            check(Has(Complete("REVOKE CREATE TABLE fr|"), "FROM") && Has(Complete("REVOKE SELECT fr|"), "FROM") && Has(Complete("GRANT VIEW DATABASE st|"), "STATE")
                && Has(Complete("GRANT VIEW SERVER st|"), "STATE") && Has(Complete("GRANT SELECT ON dbo.T (a, b) t|"), "TO") && Has(Complete("GRANT SELECT (a, b) o|"), "ON")
                && Has(Complete("REVOKE SELECT ON dbo.T (a) fr|"), "FROM"), "REVOKE's FROM, VIEW ... STATE and a column list's ON or TO");
            foreach (var sql in new[] { "CREATE TRIGGER dbo.tr ON db|", "CREATE OR ALTER TRIGGER dbo.tr ON db|", "DISABLE TRIGGER dbo.tr ON db|", "ALTER INDEX ALL ON db|",
                "DROP INDEX IF EXISTS ix ON db|", "ENABLE TRIGGER tr1, tr2 ON db|", "CREATE STATISTICS st ON db|", "CREATE FULLTEXT INDEX ON db|" })
                check(!Has(Complete(sql), "DB_NAME"), "a table follows this ON: " + sql);
            check(Complete("DROP INDEX ix ON dbo.T, re|").Items.Count == 0 && Complete("CREATE JSON INDEX js|").Items.Count == 0
                && Complete("CREATE SELECTIVE XML INDEX sx|").Items.Count == 0 && Complete("CREATE VECTOR INDEX ve|").Items.Count == 0,
                "the next dropped index and more index kinds take only a name");
            check(Complete("CREATE INDEX ix ON dbo.T (a)\nwh|").LineKeywords?.Contains("WHERE") == true
                && Complete("CREATE INDEX ix ON dbo.T (a) INCLUDE (b)\nwh|").LineKeywords?.Contains("INCLUDE") == false
                && Complete("CREATE TRIGGER tr ON dbo.T (a)\nwh|").LineKeywords is null
                && Has(Complete("CREATE TRIGGER ddl ON DATABASE fo|"), "FOR") && !Has(Complete("CREATE TRIGGER ddl ON DATABASE fo|"), "FORMAT")
                && Has(Complete("CREATE TRIGGER ddl ON ALL SERVER af|"), "AFTER"), "a filtered index's WHERE and a database trigger's FOR");
            check(Has(Complete("GRANT cr|"), "CREATE TABLE") && Has(Complete("GRANT CREATE TABLE t|"), "TO") && Has(Complete("GRANT VIEW DATABASE STATE t|"), "TO"),
                "GRANT's two- and three-word permissions");
            check(Has(Complete("CREATE TABLE dbo.T (returns in|"), "INT") && Has(Complete("ALTER TABLE dbo.T ADD returns in|"), "INT"), "a column named returns takes a type");
            check(!Has(Complete("CREATE INDEX ix ON db|"), "DB_NAME") && !Has(Complete("ALTER TABLE dbo.T DISABLE TRIGGER ALL ON da|"), "DATEADD")
                && Has(Complete("DISABLE TRIGGER ALL ON DATABASE\nse|"), "SELECT"), "an index's or a trigger's ON names a table");
            check(Has(Complete("CREATE FUNCTION dbo.f () RETURNS ta|"), "TABLE"), "an inline function's RETURNS may take TABLE");
            check(MayStart("CREATE PROCEDURE dbo.p AS RETURN\nSELECT a FROM dbo.T WHERE b = 1\nse|"), "a procedure's RETURN is no inline function's query");
            check(Has(Complete("SELECT a FROM (SELECT o.total AS Gross FROM dbo.Orders o) AS d INNER MERGE JOIN dbo.Lines l ON l.x = d.|"), "[Gross]")
                && Has(Complete("SELECT a FROM (SELECT o.total AS Gross FROM dbo.Orders o) AS d LEFT OUTER MERGE JOIN dbo.Lines l ON l.x = d.|"), "[Gross]"),
                "a MERGE join hint does not split the query, so its earlier sources stay in scope");

            var stmtStart = Complete("|");
            check(Has(stmtStart, "SELECT") && Has(stmtStart, "WITH") && Has(stmtStart, "DECLARE") && !Has(stmtStart, "WHERE"),
                "StatementStart completes statement-starting keywords");

            check(Complete("SELECT 'hello |'").Items.Count == 0 && Complete("SELECT 1 -- comment |").Items.Count == 0,
                "comments and string literals suppress completion suggestions");

            // 8. Built-in functions + rich hover + 3-level hover (Database, Schema, Table/Proc/Func) + #temp/@var/CTE/alias/column hover.
            var exprFns = Complete("SELECT COAL|");
            foreach (var function in new[] { "STRING_SPLIT", "OPENJSON", "GENERATE_SERIES" })
            {
                foreach (var head in new[] { "SELECT * FROM ", "SELECT * FROM dbo.Orders JOIN ", "SELECT * FROM dbo.Orders CROSS APPLY " })
                    check(Has(Complete(head + function[..5] + "|"), function), $"{function} belongs in {head}");
                check(!Has(Complete("SELECT " + function[..5] + "|"), function)
                    && !Has(Complete("UPDATE " + function[..5] + "|"), function), $"{function} is not a scalar or writable target");
            }
            check(!Has(Complete("DELETE FROM STRIN|"), "STRING_SPLIT")
                && !Has(Complete("DELETE TOP (5) PERCENT FROM STRIN|"), "STRING_SPLIT")
                && Has(Complete("DELETE o FROM dbo.Orders o JOIN STRIN|"), "STRING_SPLIT")
                && Has(Complete("DELETE o FROM STRIN|"), "STRING_SPLIT"),
                "a DELETE target excludes table functions but a secondary FROM and JOIN still allow them");
            foreach (var clause in new[] { "CREATE INDEX ix ON dbo.Orders (", "CREATE INDEX ix ON dbo.Orders(id) INCLUDE (",
                "CREATE INDEX ix ON dbo.Orders (id) WHERE ", "CREATE STATISTICS st ON dbo.Orders (",
                "ALTER TABLE dbo.Orders ADD CONSTRAINT fk FOREIGN KEY (", "ALTER TABLE dbo.Orders ALTER COLUMN ",
                "ALTER TABLE dbo.Orders DROP COLUMN ", "ALTER TABLE dbo.Orders DROP COLUMN id, " })
                check(Has(Complete(clause + "cus|"), "[customer_id]"), $"column name completion for {clause}");
            check(Has(Complete("ALTER TABLE dbo.Orders ADD FOREIGN KEY (id) REFERENCES dbo.Customers(cus|"), "[customer_name]"),
                "REFERENCES uses the referenced table");
            foreach (var missing in new[] { "ALTER TABLE dbo.T DROP COLUMN id|", "ALTER TABLE dbo.T DROP COLUMN a, id|" })
                check(Complete(missing) is { Items.Count: 0, NamesOnly: true }, "missing DROP COLUMN metadata never offers functions");
            check(Has(Complete("CREATE TABLE #Recent (Id INT); DROP TABLE #Rec|"), "#Recent"),
                "a table-only DDL site still offers script-local temporary tables");
            const string triggerBody = "CREATE TRIGGER dbo.tr ON dbo.Orders AFTER UPDATE AS ";
            check(Has(Complete(triggerBody + "IF UPDATE(cus|) SELECT 1"), "[customer_id]")
                && Has(Complete(triggerBody + "SELECT i.| FROM inserted i"), "[total]")
                && Has(Complete(triggerBody + "SELECT * FROM |"), "inserted")
                && Has(Complete(triggerBody + "SELECT * FROM |"), "deleted")
                && !Has(Complete(triggerBody + "SELECT 1;\nGO\nSELECT * FROM |"), "inserted"),
                "trigger transition tables and UPDATE() belong only to their own trigger batch");
            var mergeColumns = Complete("MERGE dbo.Orders o USING dbo.Customers c ON o.id = c.id WHEN NOT MATCHED THEN INSERT (cus|) VALUES (1);");
            check(Has(mergeColumns, "[customer_id]") && !Has(mergeColumns, "[customer_name]"), "MERGE INSERT takes target columns only");
            var hints = Complete("SELECT * FROM dbo.Orders WITH (no|");
            check(Has(hints, "NOLOCK") && !Has(hints, "[note]") && !Has(hints, "NOT"), "WITH after FROM takes table hints");
            check(exprFns.Items.Any(i => i.Label == "COALESCE" && i.Kind == 3),
                "built-in T-SQL functions complete in expression positions");

            var dbHover = HoverAt("SELECT * FROM [Analy|ticsDB].[dbo].[DailyRevenue]", db: "Sales");
            check(dbHover is not null && dbHover.Contents.Contains("AnalyticsDB", StringComparison.Ordinal) && dbHover.Contents.Contains("Database", StringComparison.Ordinal)
                && dbHover.Contents.Contains("table", StringComparison.OrdinalIgnoreCase),
                "3-level hover Level 1: hovering Database segment shows database state, collation, and object counts");

            var schemaHover = HoverAt("SELECT * FROM [AnalyticsDB].[d|bo].[DailyRevenue]", db: "Sales");
            check(schemaHover is not null && schemaHover.Contents.Contains("dbo", StringComparison.Ordinal) && schemaHover.Contents.Contains("Schema", StringComparison.Ordinal)
                && schemaHover.Contents.Contains("DailyRevenue", StringComparison.Ordinal),
                "3-level hover Level 2: hovering Schema segment shows object counts and sample objects");

            var tableHover = HoverAt("SELECT * FROM dbo.Ord|ers", db: "Sales");
            check(tableHover is not null && tableHover.Contents.Contains(@"dbo\.Orders", StringComparison.Ordinal)
                && tableHover.Contents.Contains("PK", StringComparison.Ordinal)
                && tableHover.Contents.Contains("Foreign Keys", StringComparison.Ordinal)
                && tableHover.Contents.Contains(@"decimal\(18,2\)", StringComparison.Ordinal),
                "3-level hover Level 3: hovering Table shows columns, types, PK/FK badges, and Foreign Keys section");

            var procHover = HoverAt("EXEC dbo.usp_|get", db: "Sales");
            check(procHover is not null && procHover.Contents.Contains("Stored procedure", StringComparison.Ordinal) && procHover.Contents.Contains("@id", StringComparison.Ordinal),
                "hovering stored procedure shows its parameters and types");

            var funcHover = HoverAt("SELECT dbo.fn_|total(1)", db: "Sales");
            check(funcHover is not null && funcHover.Contents.Contains(@"RETURNS decimal\(18,2\)", StringComparison.Ordinal) && funcHover.Contents.Contains("@x", StringComparison.Ordinal),
                "hovering scalar function shows its parameters and return type");

            var colHover = HoverAt("SELECT o.custo|mer_id FROM dbo.Orders o", db: "Sales");
            check(colHover is not null && colHover.Contents.Contains(@"customer\_id", StringComparison.Ordinal) && colHover.Contents.Contains("FK", StringComparison.Ordinal)
                && colHover.Contents.Contains("Customers", StringComparison.Ordinal),
                "hovering FK column shows type, FK badge, owner table, and referenced target");

            var aliasHover = HoverAt("SELECT o|.customer_id FROM dbo.Orders o", db: "Sales");
            check(aliasHover is not null && aliasHover.Contents.Contains("Alias", StringComparison.Ordinal) && aliasHover.Contents.Contains("Orders", StringComparison.Ordinal),
                "hovering table alias shows its underlying table summary");

            var tempHover = HoverAt("CREATE TABLE #Recent (OrderId INT NOT NULL);\nGO\nSELECT * FROM #Rec|ent");
            check(tempHover is not null && tempHover.Contents.Contains("Temporary table", StringComparison.Ordinal) && tempHover.Contents.Contains("OrderId", StringComparison.Ordinal),
                "hovering #temp table shows its declared columns");

            var varHover = HoverAt("DECLARE @cutoff DATETIME2;\nSELECT @cut|off");
            check(varHover is not null && varHover.Contents.Contains("@cutoff", StringComparison.Ordinal) && varHover.Contents.Contains("DATETIME2", StringComparison.Ordinal),
                "hovering @scalar variable shows its declared type");

            var globalHover = HoverAt("SELECT @@ROW|COUNT");
            check(globalHover is not null && globalHover.Contents.Contains("@@ROWCOUNT", StringComparison.Ordinal) && globalHover.Contents.Contains("int", StringComparison.Ordinal),
                "hovering @@ global shows return type and description");

            var builtinHover = HoverAt("SELECT DATE|ADD(day, 1, GETDATE())");
            check(builtinHover is not null && builtinHover.Contents.Contains("DATEADD", StringComparison.Ordinal) && builtinHover.Contents.Contains("datepart", StringComparison.Ordinal),
                "hovering built-in T-SQL function shows signature and summary");

            // 9. Turkish dotted-I & Case-Sensitive collations!
            var csExact = Complete("SELECT x.| FROM dbo.Item x", db: "CasedDb");
            var csWrongCase = Complete("SELECT x.| FROM dbo.item x", db: "CasedDb");
            var csUpper = Complete("SELECT x.| FROM dbo.ITEM x", db: "CasedDb");
            check(Has(csExact, "[LowerItemCol]") && !Has(csExact, "[UpperItemCol]")
                && !Has(csWrongCase, "[LowerItemCol]")
                && Has(csUpper, "[UpperItemCol]") && !Has(csUpper, "[LowerItemCol]"),
                "case-sensitive database resolves dbo.Item vs dbo.ITEM strictly by exact case");

            var turkishLower = Complete("SELECT t.| FROM dbo.İTEMS t", db: "TurkishDb");
            var turkishUpper = Complete("SELECT t.| FROM dbo.ıtems t", db: "TurkishDb");
            check(Has(turkishLower, "[DottedCol]") && !Has(turkishLower, "[DotlessCol]")
                && Has(turkishUpper, "[DotlessCol]") && !Has(turkishUpper, "[DottedCol]"),
                "Turkish dotted-I collation pairs i with İ and ı with I in completion");

            // 10. Resource DB (sys & INFORMATION_SCHEMA) completion & hover!
            var sysObjs = Complete("SELECT * FROM sys.|", db: "Sales");
            var sysCols = Complete("SELECT o.| FROM sys.objects o", db: "Sales");
            check(Has(sysObjs, "[objects]") && Has(sysCols, "[name]") && Has(sysCols, "[object_id]"),
                "resource database sys views and columns complete in any indexed database");

            // 11. Graceful unindexed / partial / CHILDREN_LEFT_OUT / Building / Skipped handling!
            var unindexedTemp = Complete("CREATE TABLE #Local (A INT);\nDECLARE @x INT;\nSELECT l.| FROM #Local l", db: "Sales", customLookup: null);
            var unindexedGlobal = Complete("SELECT @@ROW|", db: "Sales", customLookup: null);
            check(Has(unindexedTemp, "[A]") && Has(unindexedGlobal, "@@ROWCOUNT"),
                "unindexed connection (indexOnConnect off) still completes #temp tables, @vars, built-ins, globals and keywords");

            var leftOutCols = Complete("SELECT o.| FROM dbo.NoChildren o", db: "LeftOutDb");
            var leftOutTables = Complete("SELECT * FROM dbo.|", db: "LeftOutDb");
            check(Has(leftOutTables, "[NoChildren]") && leftOutCols.IsIncomplete,
                "CHILDREN_LEFT_OUT database still completes table names and marks column completion incomplete gracefully");

            var buildingLookup = new IndexLookup(conn, budget, building: true, ledger.Snapshot());
            var whileBuilding = Complete("SELECT * FROM dbo.|", db: "Sales", customLookup: buildingLookup);
            check(whileBuilding.IsIncomplete,
                "while index is building, completion marks IsIncomplete so Monaco re-queries as databases land");

            // 12. Performance sanity check (should execute well under 50 ms even on contended CI; typically < 1 ms).
            var sw = Stopwatch.StartNew();
            for (var run = 0; run < 20; run++)
                _ = Complete("SELECT o.| FROM dbo.Orders o JOIN dbo.Customers c ON o.customer_id = c.id");
            sw.Stop();
            check(sw.ElapsedMilliseconds < 2000, $"20 ScriptDom + IndexLookup completions ran in {sw.ElapsedMilliseconds} ms");

            // 13. Adversarial Round 1 regressions:
            // (a) O(1) FindStatementBounds on 12,000 semicolon-free SET lines + repeated SELECT INTO cap + CancellationToken.
            var manySets = string.Concat(Enumerable.Repeat("SET @a = 1\n", 12_000)) + "SELECT o.| FROM dbo.Orders o";
            var swSets = Stopwatch.StartNew();
            var manySetsRes = Complete(manySets);
            swSets.Stop();
            check(Has(manySetsRes, "[customer_id]") && swSets.ElapsedMilliseconds < 1500,
                $"12,000 semicolon-free SET lines complete cleanly in O(N) ({swSets.ElapsedMilliseconds} ms)");

            var repeatedInto = string.Concat(Enumerable.Repeat("SELECT 1 AS a INTO #r;\n", 200)) + "SELECT x.| FROM #r x";
            var swInto = Stopwatch.StartNew();
            var repeatedIntoRes = Complete(repeatedInto);
            swInto.Stop();
            check(Has(repeatedIntoRes, "[a]") && swInto.ElapsedMilliseconds < 1500,
                $"200 repeated SELECT INTO #r statements stay bounded ({swInto.ElapsedMilliseconds} ms)");

            using var cancelledCts = new CancellationTokenSource();
            cancelledCts.Cancel();
            var threwCancel = false;
            try { _ = TsqlCompletionService.Complete(new LanguageRequest(Guid.NewGuid().ToString("D"), 1, "SELECT 1", new("sqlserver", null, "Sales"), new(0, 7)), lookup, "Sales", cancelledCts.Token); }
            catch (OperationCanceledException) { threwCancel = true; }
            check(threwCancel, "TsqlCompletionService threads and honors CancellationToken");

            // (b) Cross-DB jump fairness: huge BigDb (many columns) must not starve ZzzDb, and detail omits redundant db.schema.
            var fairBudget = new IndexBudget(1 << 25);
            var fairPool = new StringPool(fairBudget);
            var fairConn = new ConnectionIndex(fairBudget, null, fairPool);
            try
            {
                var bigRows = new List<IndexedObject>(12_000);
                for (var t = 0; t < 1_000; t++)
                {
                    var tbl = $"NoiseTable{t:D4}";
                    bigRows.Add(new("table", "tables", "dbo", tbl));
                    for (var c = 0; c < 10; c++)
                        bigRows.Add(new("column", "columns", null, $"Col{c}", "table", "dbo", tbl));
                }
                fairConn.Put(new DatabaseIndex("Sales", ObjectTable.Of([new IndexedObject("table", "tables", "dbo", "Orders")]), 0, 0, 0));
                fairConn.Put(new DatabaseIndex("BigDb", ObjectTable.Of(bigRows), 0, 0, 0));
                fairConn.Put(new DatabaseIndex("ZzzDb", ObjectTable.Of([new IndexedObject("table", "tables", "dbo", "TargetMetrics")]), 0, 0, 0));
                var fairLedger = new LookupLedger();
                fairLedger.Start();
                fairLedger.List(["Sales", "BigDb", "ZzzDb"]);
                foreach (var d in new[] { "Sales", "BigDb", "ZzzDb" }) fairLedger.Done(d, null);
                var fairLookup = new IndexLookup(fairConn, fairBudget, false, fairLedger.Snapshot());
                var fairJump = Complete("SELECT * FROM TargetMet|", db: "Sales", customLookup: fairLookup);
                var zzzHit = fairJump.Items.FirstOrDefault(i => i.Label == "[ZzzDb].[dbo].[TargetMetrics]");
                check(zzzHit is not null && zzzHit.Detail == "Table",
                    "cross-DB jump is fair across large DBs and omits redundant Database.Schema from cross-DB detail");
            }
            finally { fairConn.Dispose(); }

            // (c) Prefix < 2 chars in FROM with other indexed DBs marks IsIncomplete so completionCache re-queries at 2+ chars.
            var fromEmpty = Complete("SELECT * FROM |", db: "Sales");
            var fromOne = Complete("SELECT * FROM D|", db: "Sales");
            check(fromEmpty.IsIncomplete && fromOne.IsIncomplete,
                "FROM completion with <2 typed chars marks IsIncomplete when other indexed databases exist");

            // (d) Hover inline code spans never emit literal backslashes on parameterized types or function signatures.
            var globalIdentHover = HoverAt("SELECT @@IDENT|ITY");
            var fnDateAddHover = HoverAt("SELECT DATE|ADD(day, 1, GETDATE())");
            var decColHover = HoverAt("SELECT o.tot|al FROM dbo.Orders o", db: "Sales");
            var udtVarHover = HoverAt("DECLARE @x DECIMAL(18, 2);\nSELECT @|x");
            check(globalIdentHover is not null && globalIdentHover.Contents.Contains("`numeric(38,0)`", StringComparison.Ordinal)
                && fnDateAddHover is not null && fnDateAddHover.Contents.Contains("`DATEADD( datepart, number, date )`", StringComparison.Ordinal)
                && decColHover is not null && decColHover.Contents.Contains("`decimal(18,2)`", StringComparison.Ordinal)
                && udtVarHover is not null && udtVarHover.Contents.Contains("`DECIMAL(18,2)`", StringComparison.Ordinal),
                "hover inline code spans format types and signatures cleanly without literal backslashes");
            check(TsqlCatalog.FormatCodeSpan("a`b") == "``a`b``" && TsqlCatalog.FormatCodeSpan("`lead`") == "`` `lead` ``",
                "FormatCodeSpan escapes embedded and boundary backticks per CommonMark");

            // (e) Case-sensitive collation: duplicate-case columns `id` and `Id` both appear, and CS FK only matches exact-case table!
            var csDup = Complete("SELECT x.| FROM dbo.Item x", db: "CasedDb");
            check(Has(csDup, "[id]") && Has(csDup, "[Id]") && Has(csDup, "[LowerItemCol]"),
                "case-sensitive table preserves distinct columns differing only in case (id and Id)");
            var csSchemaWrong = HoverAt("SELECT * FROM DBO|.Item", db: "CasedDb");
            check(csSchemaWrong is null, "case-sensitive schema hover does not match wrong-case schema name");

            // (f) WITH CTE attached to DELETE / UPDATE / INSERT / MERGE, plus unfinished CTE body!
            var cteDelete = Complete("WITH Recent AS (SELECT 1 AS a) DELETE FROM Recent WHERE |", db: "Sales");
            var cteUpdate = Complete("WITH Recent AS (SELECT 1 AS a) UPDATE Recent SET | = 1", db: "Sales");
            var unfinishedCte = Complete("WITH C AS (SELECT o.| FROM dbo.Orders o)", db: "Sales");
            check(Has(cteDelete, "[a]") && Has(cteUpdate, "[a]") && Has(unfinishedCte, "[customer_id]"),
                "WITH CTE stays attached to DELETE/UPDATE and unfinished CTE bodies retain table scope");

            // (g) SELECT ... INTO #S2 FROM #S1 + mid-script USE persistence!
            var chainInto = Complete("CREATE TABLE #S1 (OrderId INT);\nSELECT * INTO #S2 FROM #S1;\nSELECT s.| FROM #S2 s", db: "Sales");
            var useInto = Complete("USE AnalyticsDB;\nSELECT * INTO #Rev FROM dbo.DailyRevenue;\nUSE Sales;\nSELECT r.| FROM #Rev r", db: "Sales");
            check(Has(chainInto, "[OrderId]") && Has(useInto, "[RevenueDate]") && Has(useInto, "[GrossRevenue]"),
                "SELECT INTO #temp inherits from #temp sources and stamps active database before subsequent USE");

            // (h) Empty auto-closed brackets `SELECT [|]` replace both `[` and `]` without doubling!
            var emptyBracketSql = "SELECT [] FROM dbo.Orders";
            var emptyBracketRes = Complete("SELECT [|] FROM dbo.Orders", db: "Sales");
            var ebItem = emptyBracketRes.Items.FirstOrDefault(i => i.Label == "[customer_id]");
            check(ebItem?.TextEdit is { } ebEdit
                && emptyBracketSql[..ebEdit.Range.Start.Character] + ebEdit.NewText + emptyBracketSql[ebEdit.Range.End.Character..] == "SELECT [customer_id] FROM dbo.Orders",
                "empty auto-closed brackets SELECT [|] replace both brackets cleanly without producing [[col]]");

            // (i) Hover on OUTPUT inserted/deleted + 3-part column `dbo.Orders.customer_id` + scalar UDT not misclassified as table variable!
            var outputHover = HoverAt("UPDATE dbo.Orders SET total = 1 OUTPUT inserted.custo|mer_id", db: "Sales");
            var threePartColHover = HoverAt("SELECT dbo.Orders.custo|mer_id FROM dbo.Orders", db: "Sales");
            var scalarUdtFrom = Complete("DECLARE @zip dbo.PostalCode;\nSELECT * FROM |", db: "Sales");
            var scalarUdtHover = HoverAt("DECLARE @zip dbo.PostalCode;\nSELECT @z|ip", db: "Sales");
            check(outputHover is not null && outputHover.Contents.Contains(@"customer\_id", StringComparison.Ordinal)
                && threePartColHover is not null && threePartColHover.Contents.Contains(@"customer\_id", StringComparison.Ordinal)
                && !Has(scalarUdtFrom, "@zip")
                && scalarUdtHover is not null && scalarUdtHover.Contents.Contains("Local variable", StringComparison.Ordinal) && !scalarUdtHover.Contents.Contains("Table variable", StringComparison.Ordinal),
                "hover resolves OUTPUT inserted/deleted & 3-part columns, and scalar UDT variables are not misclassified as table variables");

            // (j) Missing sites: `INSERT dbo.Orders (|`, `DECLARE @a INT, @b |`, `DECLARE @a AS |`, `SELECT dbo.|` scalar functions only!
            var insertNoInto = Complete("INSERT dbo.Orders (|", db: "Sales");
            var multiDeclare = Complete("DECLARE @a INT, @b |", db: "Sales");
            var declareAs = Complete("DECLARE @a AS |", db: "Sales");
            var exprSchemaDot = Complete("SELECT dbo.|", db: "Sales");
            check(Has(insertNoInto, "[customer_id]")
                && Has(multiDeclare, "INT") && Has(declareAs, "NVARCHAR")
                && Has(exprSchemaDot, "[fn_total]") && !Has(exprSchemaDot, "[usp_get]"),
                "INSERT without INTO, multi-var/AS DECLARE type sites, and scalar-only SELECT dbo. completion work cleanly");

            // (k) Clean UTF-8 en-dash (zero mojibake), no backticks in FK plain-text docs, DROP TABLE #t1, #t2, DATE_BUCKET, routine RETURNS @out TABLE!
            check(TsqlCatalog.DateParts.All(d => !d.Summary.Contains("â€", StringComparison.Ordinal))
                && TsqlCatalog.SystemGlobals.All(g => !g.Summary.Contains("â€", StringComparison.Ordinal)),
                "TsqlCatalog contains clean UTF-8 en-dashes with zero mojibake");
            var fkCleanDoc = Complete("SELECT * FROM dbo.Orders o JOIN dbo.Customers c ON |", db: "Sales");
            check(fkCleanDoc.Items[0].Documentation is { } fdoc && !fdoc.Contains('`', StringComparison.Ordinal),
                "FK JOIN ON plain-text documentation contains no raw Markdown backticks");
            var dropMulti = Complete("CREATE TABLE #t1 (a INT); CREATE TABLE #t2 (b INT); DROP TABLE #t1, #t2; SELECT * FROM |", db: "Sales");
            var dateBucket = Complete("SELECT DATE_BUCKET(|, 1, GETDATE())");
            var tvfReturn = Complete("CREATE FUNCTION dbo.fn_test(@a INT = (1), @b INT) RETURNS @out TABLE (Score INT) AS BEGIN SELECT x.| FROM @out x END", db: "Sales");
            check(!Has(dropMulti, "#t1") && !Has(dropMulti, "#t2")
                && Has(dateBucket, "day")
                && Has(tvfReturn, "[Score]"),
                "DROP TABLE #t1, #t2, DATE_BUCKET dateparts, nested-paren routine params, and RETURNS @out TABLE work");

            // (l) RefreshAsync cancellation via CloseAsync maps to STALE (never TIMEOUT), including when search.IndexAsync wraps OCE as RequestException("CANCELLED")!
            var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            using var refreshSvc = new TsqlLanguageService(
                activeDatabase: _ => "Sales",
                refreshIndex: async (_, ct) =>
                {
                    started.TrySetResult();
                    try { await Task.Delay(Timeout.Infinite, ct); }
                    catch (OperationCanceledException)
                    {
                        // Simulate ObjectSearchService.CheckSqlAsync throwing RequestException("CANCELLED") and SqlService.RefreshLanguageIndexAsync rethrowing OCE on ct.
                        ct.ThrowIfCancellationRequested();
                    }
                    return true;
                });
            var refreshDocId = Guid.NewGuid().ToString("D");
            var refreshTask = refreshSvc.RefreshAsync(new LanguageRefreshRequest(refreshDocId, 1, "SELECT 1", new("sqlserver", Guid.NewGuid().ToString("D"), "Sales")), CancellationToken.None);
            await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
            await refreshSvc.CloseAsync(refreshDocId, CancellationToken.None);
            string? refreshErrCode = null;
            try { await refreshTask; }
            catch (RequestException ex) { refreshErrCode = ex.Code; }
            check(refreshErrCode == "STALE", $"RefreshAsync cancelled by CloseAsync maps to STALE (got {refreshErrCode ?? "none"})");

            // (m) WaitForLookupAsync waits during initial build until Resource + activeDb land (without waiting for remaining DBs),
            // returns immediately when already held / not building / unlisted, wakes on cancel & Forget, and respects LookupWaitBudget!
            await VerifyWaitForLookupAsync(check);

            // (n) fe-editor-language-2: Statement boundaries before unterminated END / ELSE / END TRY / END CATCH without breaking CASE ... ELSE ... END.
            var cteBeforeEnd = Complete("BEGIN\nWITH c AS (SELECT id, total AS Gross FROM dbo.Orders)\nSELECT c.| FROM c\nEND");
            check(Has(cteBeforeEnd, "[id]") && Has(cteBeforeEnd, "[Gross]") && !Has(cteBeforeEnd, "[customer_id]"),
                "CTE projected columns complete via AST on last statement before unterminated END");

            var cteHoverBeforeEnd = HoverAt("BEGIN\nWITH c AS (SELECT id, total AS Gross FROM dbo.Orders)\nSELECT c.Gro|ss FROM c\nEND");
            check(cteHoverBeforeEnd is not null && cteHoverBeforeEnd.Contents.Contains("Gross", StringComparison.Ordinal),
                "hover resolves CTE projected column on last statement before unterminated END");

            // Middle table segment hover (at == 1) in 3-part schema.table.column expressions.
            var midTableHover = HoverAt("SELECT dbo.Ord|ers.id FROM dbo.Orders");
            var midTableCtx = TsqlScopeReader.ReadHover("SELECT dbo.Orders.id FROM dbo.Orders", new(0, 14), "Sales");
            var midTableTiers = TsqlHoverService.TouchedTiers(midTableCtx);
            check(midTableHover is not null && midTableHover.Contents.Contains("Orders", StringComparison.Ordinal)
                && midTableHover.Contents.Contains("Table", StringComparison.Ordinal)
                && midTableTiers.TryGetValue("Sales", out var salesTier) && salesTier.HasFlag(Varia.Backend.Search.IndexLedgerTier.Children),
                $"hover on middle table segment of 3-part schema.table.column resolves table hover and requests active DB children: {midTableHover?.Contents}");
            var dbSchemaObjHover = HoverAt("SELECT Sales.db|o.Orders FROM dbo.Orders");
            check(dbSchemaObjHover is not null && dbSchemaObjHover.Contents.Contains("dbo", StringComparison.Ordinal)
                && dbSchemaObjHover.Contents.Contains("Schema", StringComparison.Ordinal),
                $"hover on middle schema segment of 3-part db.schema.object still resolves schema hover: {dbSchemaObjHover?.Contents}");

            var derivedBeforeEnd = Complete("BEGIN\nSELECT d.| FROM (SELECT o.id, o.total AS Gross FROM dbo.Orders o) AS d\nEND");
            check(Has(derivedBeforeEnd, "[id]") && Has(derivedBeforeEnd, "[Gross]") && !Has(derivedBeforeEnd, "[customer_id]"),
                "derived table projected columns complete on last statement before unterminated END");

            var subqueryBeforeElse = Complete("IF 1 = 1\nSELECT s.| FROM (SELECT o.id, o.total AS Net FROM dbo.Orders o) AS s\nELSE\nSELECT 1");
            check(Has(subqueryBeforeElse, "[id]") && Has(subqueryBeforeElse, "[Net]") && !Has(subqueryBeforeElse, "[customer_id]"),
                "subquery-local derived alias completes on last statement before unterminated ELSE");

            var cteBeforeEndTry = Complete("BEGIN TRY\nWITH c AS (SELECT id, total AS Gross FROM dbo.Orders)\nSELECT c.| FROM c\nEND TRY\nBEGIN CATCH\nSELECT 1\nEND CATCH");
            check(Has(cteBeforeEndTry, "[id]") && Has(cteBeforeEndTry, "[Gross]") && !Has(cteBeforeEndTry, "[customer_id]"),
                "CTE projected columns complete inside BEGIN TRY ... END TRY without semicolon");

            var derivedBeforeEndCatch = Complete("BEGIN TRY\nSELECT 1\nEND TRY\nBEGIN CATCH\nSELECT d.| FROM (SELECT id, customer_name FROM dbo.Customers) AS d\nEND CATCH");
            check(Has(derivedBeforeEndCatch, "[id]") && Has(derivedBeforeEndCatch, "[customer_name]"),
                "derived table completes inside BEGIN CATCH ... END CATCH without semicolon");

            var caseElseEnd = Complete("SELECT CASE WHEN c.id = 1 THEN c.id ELSE c.| END FROM (SELECT o.id, o.total AS Gross FROM dbo.Orders o) AS c");
            check(Has(caseElseEnd, "[id]") && Has(caseElseEnd, "[Gross]") && !Has(caseElseEnd, "[customer_id]"),
                "CASE ... WHEN ... ELSE ... END is not split at ELSE or END");

            var nestedCaseInsideBeginEnd = Complete("BEGIN\nSELECT CASE WHEN c.id = 1 THEN CASE WHEN c.Gross > 0 THEN 1 ELSE 2 END ELSE c.| END FROM (SELECT o.id, o.total AS Gross FROM dbo.Orders o) AS c\nEND");
            check(Has(nestedCaseInsideBeginEnd, "[id]") && Has(nestedCaseInsideBeginEnd, "[Gross]") && !Has(nestedCaseInsideBeginEnd, "[customer_id]"),
                "nested CASE ... ELSE ... END inside BEGIN ... END keeps CASE intact while splitting at block END");

            // (o) fe-editor-language-1: Large active DB (> 500 objects) bounded top-K matches FinalizeResult order and marks IsIncomplete.
            VerifyLargeObjectSiteTopK(check);
            VerifyQualifiedTopK(check);

            // (p) fe-editor-language-4: Cross-database jump capped at 50 hits marks IsIncomplete = true (and false at exact 50).
            VerifyCrossDatabaseJumpIncompleteCap(check);

            // (q) fe-editor-language-3: Index-free completion and hover sites skip waitForLookup during initial build, while UseDatabase & TableTypeRef LocalVariable still wait.
            await VerifyIndexFreeSitesSkipLookupWaitAsync(check);

            // (r) H32 & H45: Async ReadCompletionAsync/ReadHoverAsync honour in-flight cancellation (including across SELECT INTO) and keep AST completion past long semicolon-less scripts.
            using (var parseHeld = new ManualResetEventSlim())
            using (var parseRelease = new ManualResetEventSlim())
            using (var inFlightCts = new CancellationTokenSource())
            {
                var blocker = TsqlScopeReader.RunOnParseThreadAsync(() =>
                {
                    parseHeld.Set();
                    parseRelease.Wait(TimeSpan.FromSeconds(10));
                    return 0;
                }, CancellationToken.None);
                check(parseHeld.Wait(TimeSpan.FromSeconds(5)), "foreground parse worker entered test hold");
                try
                {
                    var queued = TsqlScopeReader.ReadCompletionAsync("SELECT * INTO #t1 FROM dbo.Orders; SELECT t. FROM #t1 t", new(0, 44), "Sales", inFlightCts.Token);
                    check(!queued.IsCompleted, "ReadCompletionAsync is queued behind the held foreground parse worker");
                    inFlightCts.Cancel();
                    var cancelledInFlight = false;
                    try { _ = await queued.WaitAsync(TimeSpan.FromSeconds(5)); }
                    catch (OperationCanceledException) { cancelledInFlight = true; }
                    check(cancelledInFlight, "TsqlScopeReader.ReadCompletionAsync cancels in-flight while foreground parse worker is busy (including SELECT INTO)");
                }
                finally
                {
                    parseRelease.Set();
                    await blocker.WaitAsync(TimeSpan.FromSeconds(5));
                }
            }
            var longSemicolonlessScript = string.Concat(Enumerable.Range(0, 70).Select(i =>
                $"DECLARE @x{i} INT = ISNULL({i} + 1, 0)\nSELECT o.id, o.total FROM dbo.Orders o WITH (NOLOCK) JOIN dbo.Customers c ON o.customer_id = c.id WHERE o.total > @x{i}\n"))
                + "SELECT c. FROM (SELECT o.id, o.total AS GrossTotal FROM dbo.Orders o) AS c";
            var longScriptPos = new LanguagePosition(longSemicolonlessScript.Count(ch => ch == '\n'), "SELECT c.".Length);
            var longCtx = await TsqlScopeReader.ReadCompletionAsync(longSemicolonlessScript, longScriptPos, "Sales", CancellationToken.None);
            var longComp = TsqlCompletionService.Complete(longCtx, lookup, CancellationToken.None);
            check(Has(longComp, "[id]") && Has(longComp, "[GrossTotal]") && !Has(longComp, "[customer_id]"),
                "ReadCompletionAsync keeps full AST derived-table completion at the end of a long semicolon-less script");
        }
        finally
        {
            conn.Dispose();
        }
    }

    private sealed class MinimalSearchHost : IObjectSearchHost
    {
        public Varia.Backend.Explorer.ServerProfile Profile(string connectionId) => new(17, null, 3, null, false, true, true, 16);
        public Microsoft.Data.SqlClient.SqlConnection Connection(string connectionId, string? database) => throw new NotSupportedException();
        public Task OpenAsync(Microsoft.Data.SqlClient.SqlConnection connection, CancellationToken token) => throw new NotSupportedException();
    }

    private static async Task VerifyWaitForLookupAsync(Action<bool, string> check)
    {
        using var search = new ObjectSearchService(new MinimalSearchHost());
        var connId = Guid.NewGuid().ToString("D");

        // 1. Initial build in progress: WaitForLookupAsync waits until Resource + activeDb ("Sales") land, WITHOUT waiting for "SlowDb"!
        search.BeginSimulatedBuild(connId);
        var waitSales = search.WaitForLookupAsync(connId, "Sales", CancellationToken.None);
        check(!waitSales.IsCompleted, "WaitForLookupAsync waits while initial build has not yet read resource or active DB");

        search.CompleteSimulatedListing(connId, ["Sales", "SlowDb"]);
        check(!waitSales.IsCompleted, "WaitForLookupAsync continues waiting after listing until resource and Sales finish");

        var sysSet = new ResourceSet(
            new ResourceKey("17.0.1000.7", 3, 1, null, 1, false),
            ObjectTable.Of([
                new IndexedObject("view", "systemViews", "sys", "databases", System: true, Subtype: "system"),
                new IndexedObject("column", "columns", null, "database_id", "view", "sys", "databases", System: true)
            ]), 0, 0);
        search.CompleteSimulatedResource(connId, sysSet);
        check(!waitSales.IsCompleted, "WaitForLookupAsync still waits for active DB Sales after resource finishes");

        var salesDb = new DatabaseIndex("Sales", ObjectTable.Of([
            new IndexedObject("table", "tables", "dbo", "Orders"),
            new IndexedObject("column", "columns", null, "OrderId", "table", "dbo", "Orders")
        ]), 0, 0, 0);
        search.CompleteSimulatedDatabase(connId, "Sales", salesDb);

        var salesLookup = await waitSales.WaitAsync(TimeSpan.FromSeconds(5));
        check(salesLookup is not null
            && salesLookup.Database("Sales").Held is not null
            && salesLookup.Objects("Sales", "sys", "databases").Value.Count == 1,
            "WaitForLookupAsync wakes immediately when Resource + activeDb land without waiting for SlowDb");

        // 2. Unlisted database (e.g. tempdb) does not hang once ListedDone && ResourceDone!
        var tempdbLookup = await search.WaitForLookupAsync(connId, "tempdb", CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(5));
        check(tempdbLookup is not null && tempdbLookup.Database("tempdb").State == LookupState.Absent,
            "WaitForLookupAsync returns immediately for an unlisted database once listing and resource finish");

        // 3. Rebuild / freshness check with Sales already held returns synchronously (0 ms wait) even while SlowDb is still building!
        var rebuildLookup = search.WaitForLookupAsync(connId, "Sales", CancellationToken.None);
        check(rebuildLookup.IsCompleted && (await rebuildLookup)!.Database("Sales").Held is not null,
            "WaitForLookupAsync returns immediately (0 wait) when activeDb is already held during a build");

        search.EndSimulatedBuild(connId);
        var idleLookup = search.WaitForLookupAsync(connId, "Sales", CancellationToken.None);
        check(idleLookup.IsCompleted && (await idleLookup) is not null,
            "WaitForLookupAsync returns immediately when no build is running");

        // 4. Caller cancellation wakes WaitForLookupAsync immediately with OperationCanceledException.
        var connCancel = Guid.NewGuid().ToString("D");
        search.BeginSimulatedBuild(connCancel);
        using var cancelCts = new CancellationTokenSource();
        var cancelledWait = search.WaitForLookupAsync(connCancel, "Sales", cancelCts.Token);
        cancelCts.Cancel();
        var gotOce = false;
        try { _ = await cancelledWait.WaitAsync(TimeSpan.FromSeconds(5)); }
        catch (OperationCanceledException) { gotOce = true; }
        check(gotOce, "WaitForLookupAsync wakes immediately with OperationCanceledException on caller cancellation");
        search.EndSimulatedBuild(connCancel);

        // 5. Forget(connectionId) wakes WaitForLookupAsync immediately and returns null.
        var connForget = Guid.NewGuid().ToString("D");
        search.BeginSimulatedBuild(connForget);
        var forgetWait = search.WaitForLookupAsync(connForget, "Sales", CancellationToken.None);
        search.Forget(connForget);
        var forgetResult = await forgetWait.WaitAsync(TimeSpan.FromSeconds(5));
        check(forgetResult is null, "WaitForLookupAsync wakes immediately and returns null when connection is forgotten");

        // 6. LookupWaitBudget timeout falls back gracefully to Lookup(connectionId) without throwing.
        var connBudget = Guid.NewGuid().ToString("D");
        search.LookupWaitBudget = TimeSpan.FromMilliseconds(30);
        search.BeginSimulatedBuild(connBudget);
        var budgetResult = await search.WaitForLookupAsync(connBudget, "Sales", CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(5));
        check(budgetResult is not null && budgetResult.Database("Sales").State == LookupState.Absent,
            "WaitForLookupAsync falls back gracefully to current Lookup when LookupWaitBudget expires");
        search.EndSimulatedBuild(connBudget);
    }

    private static void VerifyLargeObjectSiteTopK(Action<bool, string> check)
    {
        var budget = new IndexBudget(1 << 24);
        var pool = new StringPool(budget);
        var conn = new ConnectionIndex(budget, null, pool);
        try
        {
            // 650 top-level tables across dbo (350) and Sales (300), inserted in non-alphabetical order,
            // plus late-index exact/prefix/contains/subsequence/bracket targets to verify bounded top-K ranking.
            var rows = new List<IndexedObject>(660);
            for (var i = 349; i >= 0; i--)
                rows.Add(new IndexedObject("table", "tables", "dbo", $"Tbl_{i:D4}"));
            for (var i = 299; i >= 0; i--)
                rows.Add(new IndexedObject("table", "tables", "Sales", $"Alpha_{i:D4}"));
            rows.Add(new IndexedObject("table", "tables", "dbo", "ZetaTarget"));
            rows.Add(new IndexedObject("table", "tables", "Sales", "ZetaTargetPrefix"));
            rows.Add(new IndexedObject("table", "tables", "dbo", "MyZetaTargetBox"));
            rows.Add(new IndexedObject("table", "tables", "Sales", "Weird]Name"));

            conn.Put(new DatabaseIndex("BigDb", ObjectTable.Of([.. rows]), 0, 0, 0));
            var ledger = new LookupLedger();
            ledger.Start();
            ledger.List(["BigDb"]);
            ledger.Done("BigDb", null);
            var lookup = new IndexLookup(conn, budget, false, ledger.Snapshot());

            LanguageCompletionResult CompleteBig(string marked)
            {
                var cursor = marked.IndexOf('|');
                var text = marked.Remove(cursor, 1);
                var req = new LanguageRequest(Guid.NewGuid().ToString(), 1, text, new("sqlserver", Guid.NewGuid().ToString(), "BigDb"),
                    TsqlLanguageService.EndPosition(text[..cursor]));
                return TsqlCompletionService.Complete(req, lookup, "BigDb");
            }

            // 1. Empty prefix: capped at MaxCompletionItems (500), IsIncomplete = true, dbo tables (priority 20) ranked before Sales tables (priority 25) alphabetically.
            var empty = CompleteBig("SELECT * FROM |");
            check(empty.IsIncomplete && empty.Items.Count == TsqlLanguageService.MaxCompletionItems
                && empty.Items[0].Label == "[dbo].[MyZetaTargetBox]"
                && empty.Items[1].Label == "[dbo].[Tbl_0000]"
                && empty.Items[350].Label == "[dbo].[Tbl_0349]"
                && empty.Items[351].Label == "[dbo].[ZetaTarget]"
                && empty.Items[352].Label == "[Sales].[Alpha_0000]",
                "large active DB empty-prefix object completion returns exact top-500 dbo-then-schema alphabetical order with IsIncomplete = true");

            // 2. Non-empty prefix matching tail rows past index 500: exact -> prefix -> contains ranked ahead of non-matches, still IsIncomplete = true.
            var prefixed = CompleteBig("SELECT * FROM ZetaTarget|");
            check(prefixed.IsIncomplete && prefixed.Items.Count == TsqlLanguageService.MaxCompletionItems
                && prefixed.Items[0].Label == "[dbo].[ZetaTarget]"
                && prefixed.Items[1].Label == "[Sales].[ZetaTargetPrefix]"
                && prefixed.Items[2].Label == "[dbo].[MyZetaTargetBox]",
                "large active DB non-empty prefix ranks exact, prefix, and contains matches from beyond index 500 first with IsIncomplete = true");

            // 3. Schema-name prefix matches via unquoted label (`Sales].[...`) without full materialization.
            var schemaPrefixed = CompleteBig("SELECT * FROM Sales|");
            check(schemaPrefixed.IsIncomplete
                && schemaPrefixed.Items[0].Label == "[Sales]"
                && schemaPrefixed.Items[1].Label == "[Sales].[Alpha_0000]",
                "large active DB schema prefix ranks schema exact match then schema-qualified tables via ObjectMatchRank");

            // 4. Bracketed identifier containing `]` still scores identically via fallback.
            var bracketed = CompleteBig("SELECT * FROM Weird|");
            check(bracketed.IsIncomplete && bracketed.Items[0].Label == "[Sales].[Weird]]Name]",
                "large active DB object with embedded right bracket ranks first when matched");

            // 5. Schema-contains branch (`ale` inside `Sales`) ranks matching-schema objects ahead of non-matching dbo objects.
            var schemaContains = CompleteBig("SELECT * FROM ale|");
            check(schemaContains.IsIncomplete
                && schemaContains.Items[0].Label == "[Sales].[Alpha_0000]"
                && schemaContains.Items.Take(303).Any(i => i.Label == "[Sales].[ZetaTargetPrefix]"),
                "large active DB schema-contains prefix ranks matching-schema objects ahead of non-matching dbo objects via ObjectMatchRank");

            // 6. Cross-schema+name subsequence branch (`SalZet` spanning `Sales` + `ZetaTargetPrefix`) ranks ahead of non-matches.
            var crossSubseq = CompleteBig("SELECT * FROM SalZet|");
            check(crossSubseq.IsIncomplete && crossSubseq.Items[0].Label == "[Sales].[ZetaTargetPrefix]",
                "large active DB cross-schema+name subsequence ranks first via IsSubsequencePair");
        }
        finally
        {
            conn.Dispose();
        }
    }

    private static void VerifyQualifiedTopK(Action<bool, string> check)
    {
        var budget = new IndexBudget(1 << 24);
        var conn = new ConnectionIndex(budget, null, new StringPool(budget));
        try
        {
            var rows = Enumerable.Range(0, 700).Reverse().Select(i => new IndexedObject("table", "tables", "dbo", $"Tbl_{i:D4}")).ToList();
            rows.AddRange([
                new("table", "tables", "dbo", "Tbl_0000"),
                new("table", "tables", "dbo", "tail"),
                new("view", "views", "dbo", "Tail"),
                new("table", "tables", "dbo", "Tail"),
                new("table", "tables", "dbo", "Tail]Prefix"),
                new("table", "tables", "dbo", "MyTail"),
                new("table", "tables", "other", "TailHidden"),
                new("procedure", "procedures", "dbo", "TailProc")
            ]);
            conn.Put(new DatabaseIndex("BigDb", ObjectTable.Of([.. rows]), 0, 0, 0));
            var ledger = new LookupLedger();
            ledger.Start();
            ledger.List(["BigDb"]);
            ledger.Done("BigDb", null);
            var lookup = new IndexLookup(conn, budget, false, ledger.Snapshot());
            foreach (var qualifier in new[] { "dbo.", "BigDb.dbo.", "BigDb.." })
            {
                var text = "SELECT * FROM " + qualifier + "Tail";
                var req = new LanguageRequest(Guid.NewGuid().ToString(), 1, text, new("sqlserver", Guid.NewGuid().ToString(), "BigDb"),
                    TsqlLanguageService.EndPosition(text));
                var answer = TsqlCompletionService.Complete(req, lookup, "BigDb");
                var expected = new[] { "[Tail]", "[Tail]", "[tail]", "[Tail]]Prefix]", "[MyTail]" }
                    .Concat(Enumerable.Range(0, TsqlLanguageService.MaxCompletionItems - 5).Select(i => $"[Tbl_{i:D4}]"));
                check(answer.IsIncomplete && answer.Items.Select(i => i.Label).SequenceEqual(expected)
                    && answer.Items[0].Kind == 8 && answer.Items[1].Kind == 7,
                    $"qualified {qualifier} keeps the full ranking with escaped labels, exact-case ties, kind filtering and duplicates");
            }
        }
        finally
        {
            conn.Dispose();
        }
    }

    private static void VerifyCrossDatabaseJumpIncompleteCap(Action<bool, string> check)
    {
        LanguageCompletionResult RunJump(int otherCount)
        {
            var budget = new IndexBudget(1 << 24);
            var pool = new StringPool(budget);
            var conn = new ConnectionIndex(budget, null, pool);
            try
            {
                conn.Put(new DatabaseIndex("SmallActive", ObjectTable.Of([
                    new IndexedObject("table", "tables", "dbo", "LocalOne"),
                    new IndexedObject("table", "tables", "dbo", "LocalTwo")
                ]), 0, 0, 0));
                var otherRows = Enumerable.Range(1, otherCount)
                    .Select(i => new IndexedObject("table", "tables", "dbo", $"JumpItem_{i:D3}"))
                    .ToArray();
                conn.Put(new DatabaseIndex("OtherDb", ObjectTable.Of(otherRows), 0, 0, 0));

                var ledger = new LookupLedger();
                ledger.Start();
                ledger.List(["SmallActive", "OtherDb"]);
                ledger.Done("SmallActive", null);
                ledger.Done("OtherDb", null);
                var lookup = new IndexLookup(conn, budget, false, ledger.Snapshot());

                const string sql = "SELECT * FROM JumpItem";
                var req = new LanguageRequest(Guid.NewGuid().ToString(), 1, sql, new("sqlserver", Guid.NewGuid().ToString(), "SmallActive"),
                    TsqlLanguageService.EndPosition(sql));
                return TsqlCompletionService.Complete(req, lookup, "SmallActive");
            }
            finally
            {
                conn.Dispose();
            }
        }

        // > 50 cross-DB matches with < 500 active-DB items: capped at 50 jump hits and MUST set IsIncomplete = true.
        var capped = RunJump(60);
        var cappedJumpCount = capped.Items.Count(i => i.Label.StartsWith("[OtherDb].[dbo].[JumpItem_", StringComparison.Ordinal));
        check(cappedJumpCount == 50 && capped.IsIncomplete,
            $"cross-database jump with 60 matches caps at 50 hits and sets IsIncomplete = true (hits={cappedJumpCount}, incomplete={capped.IsIncomplete})");

        // Exactly 50 cross-DB matches with < 500 total items: no overflow, IsIncomplete = false.
        var exact = RunJump(50);
        var exactJumpCount = exact.Items.Count(i => i.Label.StartsWith("[OtherDb].[dbo].[JumpItem_", StringComparison.Ordinal));
        check(exactJumpCount == 50 && !exact.IsIncomplete,
            $"cross-database jump with exact 50 matches keeps IsIncomplete = false (hits={exactJumpCount}, incomplete={exact.IsIncomplete})");
    }

    private static async Task VerifyIndexFreeSitesSkipLookupWaitAsync(Action<bool, string> check)
    {
        using var search = new ObjectSearchService(new MinimalSearchHost());
        var connId = Guid.NewGuid().ToString("D");
        search.BeginSimulatedBuild(connId);

        var waitCalls = 0;
        var waitEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var service = new TsqlLanguageService(
            indexLookup: search.Lookup,
            activeDatabase: ctx => ctx.Database,
            waitForLookup: (id, db, ct) =>
            {
                Interlocked.Increment(ref waitCalls);
                waitEntered.TrySetResult();
                return search.WaitForLookupAsync(id, db, ct);
            });

        LanguageRequest MakeReq(string marked, string docId, int version)
        {
            var cursor = marked.IndexOf('|');
            var text = marked.Remove(cursor, 1);
            return new LanguageRequest(docId, version, text, new("sqlserver", connId, "Sales"),
                TsqlLanguageService.EndPosition(text[..cursor]));
        }

        // 1. Index-free completion sites return immediately without invoking waitForLookup during an active initial build.
        var docFree = Guid.NewGuid().ToString("D");
        var v = 1;
        var stmtStart = await service.CompleteAsync(MakeReq("|", docFree, v++), CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(2));
        var datePart = await service.CompleteAsync(MakeReq("SELECT DATEADD(|, 1, GETDATE())", docFree, v++), CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(2));
        var sysGlobal = await service.CompleteAsync(MakeReq("SELECT @@|", docFree, v++), CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(2));
        var afterFrom = await service.CompleteAsync(MakeReq("SELECT * FROM dbo.Orders |", docFree, v++), CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(2));
        var localVarNoUdt = await service.CompleteAsync(MakeReq("DECLARE @x INT; SELECT @|", docFree, v++), CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(2));
        var noneComment = await service.CompleteAsync(MakeReq("-- comment |", docFree, v++), CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(2));

        // 2. Index-free hover sites also skip waitForLookup during an active initial build.
        var globalHover = await service.HoverAsync(MakeReq("SELECT @@ROW|COUNT", docFree, v++), CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(2));
        var typeHover = await service.HoverAsync(MakeReq("SELECT CAST(1 AS I|NT)", docFree, v++), CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(2));
        var fnHover = await service.HoverAsync(MakeReq("SELECT COU|NT(1)", docFree, v++), CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(2));
        var blankHover = await service.HoverAsync(MakeReq("   |", docFree, v++), CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(2));

        check(waitCalls == 0
            && stmtStart.Items.Any(i => i.Label == "SELECT")
            && datePart.Items.Any(i => i.Label == "day")
            && sysGlobal.Items.Any(i => i.Label == "@@ROWCOUNT")
            && afterFrom.Items.Any(i => i.Label == "WHERE")
            && localVarNoUdt.Items.Any(i => i.Label == "@x")
            && noneComment.Items.Count == 0
            && globalHover is not null && globalHover.Contents.Contains("@@ROWCOUNT", StringComparison.Ordinal)
            && typeHover is not null && typeHover.Contents.Contains("INT", StringComparison.Ordinal)
            && fnHover is not null && fnHover.Contents.Contains("COUNT", StringComparison.Ordinal)
            && blankHover is null,
            $"index-free completion & hover sites return immediately without waiting on initial build (waitCalls={waitCalls})");

        // 3. UseDatabase MUST still wait for lookup (never skipped) and wakes when cancelled or when index lands.
        waitEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var useCts = new CancellationTokenSource();
        var useTask = service.CompleteAsync(MakeReq("USE |", Guid.NewGuid().ToString("D"), 1), useCts.Token);
        await waitEntered.Task.WaitAsync(TimeSpan.FromSeconds(2));
        check(!useTask.IsCompleted, "UseDatabase completion still waits on initial build instead of skipping waitForLookup");
        useCts.Cancel();
        var useCancelled = false;
        try { _ = await useTask.WaitAsync(TimeSpan.FromSeconds(2)); }
        catch (OperationCanceledException) { useCancelled = true; }
        check(useCancelled, "cancelled UseDatabase completion wakes immediately from waitForLookup");

        // 4. LocalVariable WITH a user-defined TableTypeRef MUST still wait for lookup so IsConfirmedTableVariable can resolve it.
        waitEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var udtCts = new CancellationTokenSource();
        var udtTask = service.CompleteAsync(MakeReq("DECLARE @t dbo.OrderIds; SELECT @|", Guid.NewGuid().ToString("D"), 1), udtCts.Token);
        await waitEntered.Task.WaitAsync(TimeSpan.FromSeconds(2));
        check(!udtTask.IsCompleted, "LocalVariable completion with TableTypeRef still waits on initial build");
        udtCts.Cancel();
        var udtCancelled = false;
        try { _ = await udtTask.WaitAsync(TimeSpan.FromSeconds(2)); }
        catch (OperationCanceledException) { udtCancelled = true; }
        check(udtCancelled, "cancelled TableTypeRef LocalVariable completion wakes immediately from waitForLookup");

        search.EndSimulatedBuild(connId);
    }

    private static async Task<(ConnectionIndex Conn, IndexBudget Budget, IndexLookup Lookup, LookupLedger Ledger)> BuildRichFixtureAsync()
    {
        var budget = new IndexBudget(1 << 24);
        var pool = new StringPool(budget);
        var sales = (await new DatabaseReader("Sales", new ObjectIndexLimits(), pool).ReadAsync(SearchDetailChecks.Fixture(children: true, caseSensitive: false), false, CancellationToken.None))!;

        // Add Archive.ArchiveOrders in a second fixture database? Let's put Archive schema inside Sales or add a helper read with ArchiveOrders:
        // Actually we can keep Sales from SearchDetailChecks.Fixture (which has Orders, Customers, fk_orders_customers, usp_get, fn_total)
        // AND add a custom Sales archive table by augmenting or testing cross-schema in AnalyticsDB!
        // Let's make Sales have Archive.ArchiveOrders AND Orders/Customers/FKs by building a DataTableReader or putting Archive schema in Sales.
        // Simpler: build AnalyticsDB with dbo.DailyRevenue, dbo.OrderLines, dbo.Shipments (with composite FK!), and put Archive.ArchiveOrders in Sales via a cloned reader, OR test cross-schema on Sales's own second schema!
        // Let's check: SearchDetailChecks.Fixture has dbo.Orders, dbo.Customers, dbo.usp_get, dbo.fn_total, dbo.List — let's build Sales with Archive.ArchiveOrders added to AnalyticsDB or build a composite FK in AnalyticsDB!
        var conn = new ConnectionIndex(budget, null, pool);
        conn.Put(sales);

        // Add Archive schema table to Sales by putting a separate small database or checking Sales schemas:
        // Wait: ConnectionIndex replaces by database name, so let's add Archive.ArchiveOrders via a custom DatabaseReader for Sales that wraps SearchDetailChecks.Fixture, OR even cleaner: build AnalyticsDB with dbo + Archive schemas and composite FK!
        // Let's actually add Archive.ArchiveOrders to Sales by building a small SalesArchive? No, cross-schema test checks same DB, non-dbo schema!
        // So let's build AnalyticsDB with:
        //   dbo.DailyRevenue (RevenueDate date, GrossRevenue decimal(18,2))
        //   dbo.OrderLines (TenantId int, OrderId int, LineTotal decimal(18,2), FK -> Shipments(TenantId, OrderId))
        //   dbo.Shipments (TenantId int, OrderId int, ShippedAt datetime2)
        // AND for cross-schema in Sales: let's add Archive.ArchiveOrders into Sales by extending SearchDetailChecks.Fixture's DataTables!
        var salesWithArchive = await ReadSalesWithArchiveAsync(pool);
        conn.Put(salesWithArchive);

        var analytics = await ReadAnalyticsDbAsync(pool);
        conn.Put(analytics);

        // Case-sensitive DB (including duplicate-case columns `id` and `Id` on dbo.Item)
        var casedRows = new IndexedObject[]
        {
            new("table", "tables", "dbo", "Item"),
            new("column", "columns", null, "id", "table", "dbo", "Item"),
            new("column", "columns", null, "Id", "table", "dbo", "Item"),
            new("column", "columns", null, "LowerItemCol", "table", "dbo", "Item"),
            new("table", "tables", "dbo", "ITEM"),
            new("column", "columns", null, "UpperItemCol", "table", "dbo", "ITEM")
        };
        conn.Put(new DatabaseIndex("CasedDb", ObjectTable.Of(casedRows), 0, 0, 0) { CaseSensitive = true });

        // Turkish dotted-I DB
        var turkishRows = new IndexedObject[]
        {
            new("table", "tables", "dbo", "items"),
            new("column", "columns", null, "DottedCol", "table", "dbo", "items"),
            new("table", "tables", "dbo", "ITEMS"),
            new("column", "columns", null, "DotlessCol", "table", "dbo", "ITEMS")
        };
        var turkish = new DatabaseIndex("TurkishDb", ObjectTable.Of(turkishRows), 0, 0, 0) { CaseSensitive = false, DottedI = true };
        conn.Put(turkish);

        // CHILDREN_LEFT_OUT DB
        var leftOut = new DatabaseIndex("LeftOutDb", ObjectTable.Of([new IndexedObject("table", "tables", "dbo", "NoChildren")]), 0, 0, 0)
        {
            CaseSensitive = false,
            ChildrenLeftOut = true
        };
        conn.Put(leftOut);

        // Resource set with sys.objects
        var sysObjects = new IndexedObject("view", "systemViews", "sys", "objects", System: true, Subtype: "system");
        var sysCols = new IndexedObject[]
        {
            sysObjects,
            new("column", "columns", null, "name", "view", "sys", "objects", System: true),
            new("column", "columns", null, "object_id", "view", "sys", "objects", System: true)
        };
        conn.PutResource(new ResourceSet(new ResourceKey("17.0.1000.7", 3, 1, null, 1, false), ObjectTable.Of(sysCols), 0, 0));

        var ledger = new LookupLedger();
        ledger.Start();
        ledger.List(["Sales", "AnalyticsDB", "CasedDb", "TurkishDb", "LeftOutDb"]);
        foreach (var dbName in new[] { "Sales", "AnalyticsDB", "CasedDb", "TurkishDb" }) ledger.Done(dbName, null);
        ledger.Done("LeftOutDb", new("LeftOutDb", ObjectSearchService.ChildrenLeftOut, "left out"));

        return (conn, budget, new IndexLookup(conn, budget, false, ledger.Snapshot()), ledger);
    }

    internal static async Task<DatabaseIndex> ReadSalesWithArchiveAsync(StringPool pool)
    {
        var at = DateTime.UnixEpoch;
        var reader = SearchChecks.Batch(true,
            [
                [10, "dbo", "Orders", "U", at, 0, false, (byte)0, null],
                [20, "dbo", "Customers", "U", at, 0, false, (byte)0, null],
                [25, "Archive", "ArchiveOrders", "U", at, 0, false, (byte)0, null],
                [30, "dbo", "pk_orders", "PK", at, 10, false, (byte)0, null],
                [31, "dbo", "fk_orders_customers", "F", at, 10, false, (byte)0, null],
                [32, "dbo", "uq_customers", "UQ", at, 20, false, (byte)0, null],
                [40, "dbo", "usp_get", "P", at, 0, false, (byte)0, null],
                [41, "dbo", "fn_total", "FN", at, 0, false, (byte)0, null],
                [50, "sales", "OrderBook", "U", at, 0, false, (byte)0, null],
                [51, "sales", "uspOrders", "P", at, 0, false, (byte)0, null],
                [52, "sales", "vOrders", "V", at, 0, false, (byte)0, null],
                [53, "sales", "fnTax", "FN", at, 0, false, (byte)0, null],
                [54, "sales", "fnRows", "IF", at, 0, false, (byte)0, null],
                [55, "sales", "trOrders", "TR", at, 50, false, (byte)0, null],
                [60, "dbo", "Cust", "SN", at, 0, false, (byte)0, null],
                [61, "dbo", "Revenue", "SN", at, 0, false, (byte)0, null],
                [62, "dbo", "Cycle", "SN", at, 0, false, (byte)0, null],
                [63, "dbo", "Remote", "SN", at, 0, false, (byte)0, null],
                [64, "dbo", "Missing", "SN", at, 0, false, (byte)0, null],
                [65, "dbo", "OldCache", "SN", at, 0, false, (byte)0, null],
                [66, "dbo", "Ambiguous", "SN", at, 0, false, (byte)0, null],
                [67, "dbo", "Other", "U", at, 0, false, (byte)0, null],
                [68, "sales", "Other", "U", at, 0, false, (byte)0, null],
                [69, "sales", "OrderNumber", "SO", at, 0, false, (byte)0, null],
                [70, "dbo", "RevenueDefault", "SN", at, 0, false, (byte)0, null],
                [71, "dbo", "synProc", "SN", at, 0, false, (byte)0, null],
                [72, "Archive", "usp_get", "P", at, 0, false, (byte)0, null]
            ],
            [[500, "sales", "OrderCode", false, false, null], [501, "sales", "OrderList", true, false, 1001]],
            [],
            [
                [10, "id", 1, 56, (short)4, (byte)10, (byte)0, false, true, false, false],
                [10, "customer_id", 2, 56, (short)4, (byte)10, (byte)0, false, false, false, false],
                [10, "total", 3, 106, (short)9, (byte)18, (byte)2, true, false, false, false],
                [10, "name", 4, 231, (short)100, (byte)0, (byte)0, true, false, false, false],
                [10, "note", 5, 231, (short)-1, (byte)0, (byte)0, true, false, false, false],
                [20, "id", 1, 56, (short)4, (byte)10, (byte)0, false, false, false, false],
                [20, "customer_name", 2, 231, (short)100, (byte)0, (byte)0, false, false, false, false],
                [25, "id", 1, 56, (short)4, (byte)10, (byte)0, false, false, false, false],
                [67, "a", 1, 56, (short)4, (byte)10, (byte)0, false, false, false, false],
                [68, "b", 1, 56, (short)4, (byte)10, (byte)0, false, false, false, false]
            ],
            [[10, "pk_orders", (byte)1, 1], [20, "uq_customers", (byte)2, 2]],
            [],
            [
                [40, "@id", false, 1, 56, (short)4, (byte)10, (byte)0, false],
                [41, "", false, 0, 106, (short)9, (byte)18, (byte)2, false],
                [41, "@x", false, 1, 56, (short)4, (byte)10, (byte)0, false],
                [51, "@CustomerId", false, 1, 56, (short)4, (byte)10, (byte)0, false],
                [51, "@Since", false, 2, 56, (short)4, (byte)10, (byte)0, false],
                [72, "@archived", false, 1, 56, (short)4, (byte)10, (byte)0, false]
            ],
            allTypes: SearchChecks.SystemTypes,
            indexColumns: [[10, 1, 1, false, false], [20, 2, 1, false, false]],
            keys: [[30, 10, 1], [32, 20, 2]],
            foreignKeys: [[31, 2, 20, 1]],
            synonyms: new Dictionary<int, string>
            {
                [60] = "[dbo].[Customers]", [61] = "[AnalyticsDB].[dbo].[DailyRevenue]", [62] = "[dbo].[Cycle]",
                [63] = "[linked].[Sales].[dbo].[Orders]", [64] = "[Invisible].[dbo].[Orders]", [66] = "Other",
                [70] = "[AnalyticsDB]..[DailyRevenue]", [71] = "[sales].[uspOrders]"
            },
            caseSensitive: false);
        return (await new DatabaseReader("Sales", new ObjectIndexLimits(), pool).ReadAsync(reader, false, CancellationToken.None))!;
    }

    private static async Task<DatabaseIndex> ReadAnalyticsDbAsync(StringPool pool)
    {
        var at = DateTime.UnixEpoch;
        var reader = SearchChecks.Batch(true,
            [
                [7001, "dbo", "DailyRevenue", "U", at, 0, false, (byte)0, null],
                [7002, "dbo", "OrderLines", "U", at, 0, false, (byte)0, null],
                [7003, "dbo", "Shipments", "U", at, 0, false, (byte)0, null],
                [8001, "dbo", "fk_orderlines_shipments", "F", at, 7002, false, (byte)0, null]
            ],
            [],
            [],
            [
                [7001, "RevenueDate", 1, 40, (short)3, (byte)10, (byte)0, false, false, false, false, null, false, false],
                [7001, "GrossRevenue", 2, 106, (short)9, (byte)18, (byte)2, true, false, false, false, null, false, false],
                [7002, "TenantId", 1, 56, (short)4, (byte)10, (byte)0, false, false, false, false, null, false, false],
                [7002, "OrderId", 2, 56, (short)4, (byte)10, (byte)0, false, false, false, false, null, false, false],
                [7002, "LineTotal", 3, 106, (short)9, (byte)18, (byte)2, true, false, false, false, null, false, false],
                [7003, "TenantId", 1, 56, (short)4, (byte)10, (byte)0, false, false, false, false, null, false, false],
                [7003, "OrderId", 2, 56, (short)4, (byte)10, (byte)0, false, false, false, false, null, false, false],
                [7003, "ShippedAt", 3, 42, (short)8, (byte)27, (byte)7, true, false, false, false, null, false, false]
            ],
            [],
            [],
            [],
            // DatabaseReader only records visibility and ordinal alongside a known type.
            allTypes: [.. SearchChecks.SystemTypes, [40, "sys", "date", (byte)40, false, false],
                [42, "sys", "datetime2", (byte)42, false, false]],
            indexColumns: [],
            keys: [],
            foreignKeys: [[8001, 1, 7003, 1], [8001, 2, 7003, 2]],
            caseSensitive: false, columnFlags: true);
        return (await new DatabaseReader("AnalyticsDB", new ObjectIndexLimits(), pool).ReadAsync(reader, false, CancellationToken.None))!;
    }
}
