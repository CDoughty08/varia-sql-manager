using System.Diagnostics;
using System.Text;
using System.Text.Json;
using Microsoft.SqlServer.TransactSql.ScriptDom;
using Varia.Backend.Explorer;
using Varia.Backend.Language;
using Varia.Backend.Language.Formatting;
using Varia.Backend.Language.Formatting.TsqlFormatterRules;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

internal static class TsqlFormatterChecks
{
    public const string Argument = "--tsql-formatter-checks";

    private static readonly JsonSerializerOptions WireJson = new(JsonSerializerDefaults.Web);

    private static readonly SqlFormatCatalogMetadata CiCatalog = new(
        DefaultSchema: "dbo",
        IsCaseSensitiveOrBinary: false,
        Tables:
        [
            new SqlFormatCatalogTable("dbo", "Orders", ["Id", "CustomerId", "OrderDate", "Total", "Status"]),
            new SqlFormatCatalogTable("dbo", "OrderNotes", ["Id", "OrderId", "NoteText"]),
            new SqlFormatCatalogTable("dbo", "Customers", ["Id", "Name", "Region"]),
            new SqlFormatCatalogTable("sales", "Invoices", ["InvoiceId", "OrderId", "Amount"])
        ]);

    private static readonly SqlFormatCatalogMetadata CsCatalog = CiCatalog with { IsCaseSensitiveOrBinary = true };

    public static async Task RunAsync(Action<bool, string> check)
    {
        var service = new SqlFormatService(); // Registers TsqlFormatter by default

        PreserveAndLayoutOffChecks(service, check);
        AstRoleCasingChecks(service, check);
        IdentCaseChecks(service, check);
        WhereAndHavingAnchorChecks(service, check);
        SemicolonsAndWithChecks(service, check);
        QuotingAndBracketsChecks(service, check);
        QualificationAndAliasesChecks(service, check);
        TsqlSpecificRulesChecks(service, check);
        LayoutAlignmentRiverAndCommentsChecks(service, check);
        BuiltInProfilesAndRpcChecks(service, check);
        Round1AdversarialRegressionChecks(service, check);
        Round2AdversarialRegressionChecks(service, check);
        Round3AdversarialRegressionChecks(service, check);
        Pr986ReviewRegressionChecks(service, check);
        PostReviewAdversarialRegressionChecks(service, check);
        await Round2ReviewRegressionChecksAsync(service, check);
        Round4ReviewRegressionChecks(service, check);
        Pr1001ReviewRegressionChecks(service, check);
        AdversarialCorpusPropertyChecks(service, check);
        FallbackStatementFormattedLineChecks(service, check);
        await RpcAndParseFailureChecksAsync(check);
    }

    private static FormatSqlResult Fmt(
        SqlFormatService service,
        string sql,
        object? options = null,
        object? enabledClasses = null,
        object? behavior = null,
        SqlFormatCatalogMetadata? catalog = null)
    {
        var args = new FormatSqlArgs(
            Sql: sql,
            Dialect: Providers.SqlServer,
            EnabledClasses: enabledClasses is null ? null : JsonSerializer.SerializeToElement(enabledClasses, WireJson),
            Options: options is null ? null : JsonSerializer.SerializeToElement(options, WireJson),
            Behavior: behavior is null
                ? JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = true }, WireJson)
                : JsonSerializer.SerializeToElement(behavior, WireJson));
        return service.Format(args, catalog: catalog);
    }

    private static void PreserveAndLayoutOffChecks(SqlFormatService service, Action<bool, string> check)
    {
        // 1. All 4 classes OFF -> byte-for-byte identity
        const string messy = "select   a,  b  from   dbo.Orders   where a != 1  ";
        var allOff = Fmt(service, messy, enabledClasses: new { layout = false, casing = false, normalize = false, rewrite = false });
        check(!allOff.Aborted && !allOff.Changed && allOff.FormattedSql == messy && allOff.Report.Verified,
            "All 4 classes OFF returns byte-for-byte identical T-SQL");

        // 2. Layout OFF + Casing/Normalize ON -> in-place protected pass, zero layout changes, reports requiresLayout
        var layoutOff = Fmt(
            service,
            "select   left(Name, 2), a  from  dbo.Orders  where a != 1 --note",
            enabledClasses: new { layout = false, casing = true, normalize = true, rewrite = false });
        check(!layoutOff.Aborted && layoutOff.Report.Verified && layoutOff.Report.Idempotent
            && layoutOff.FormattedSql == "SELECT   LEFT(Name, 2), a  FROM  dbo.Orders  WHERE a <> 1 -- note"
            && layoutOff.Report.ChangedTokensByClass.Layout == 0
            && layoutOff.Report.InactiveRules.Any(r => r.Rule == "colLayout" && r.Reason == "requiresLayout"),
            "Layout OFF runs in-place protected casing/normalize with zero layout mutation and reports requiresLayout");

        // 3. Layout ON + Casing OFF + Normalize OFF + Rewrite OFF -> reformats layout while keeping exact source keyword case
        var layoutOnly = Fmt(
            service,
            "select a, b from dbo.Orders where a = 1 and b = 2",
            enabledClasses: new { layout = true, casing = false, normalize = false, rewrite = false });
        check(!layoutOnly.Aborted && layoutOnly.Report.Verified && layoutOnly.Report.Idempotent
            && layoutOnly.FormattedSql.Contains("select\n    a,\n    b\nfrom dbo.Orders\nwhere", StringComparison.Ordinal)
            && !layoutOnly.FormattedSql.Contains("SELECT", StringComparison.Ordinal),
            "Layout-only (Casing OFF) formats structure cleanly without changing lowercase keyword casing");
    }

    private static void AstRoleCasingChecks(SqlFormatService service, Action<bool, string> check)
    {
        // LEFT() fnCase vs LEFT JOIN kwCase, IS NULL/NOT NULL kwCase vs standalone NULL literalCase,
        // fnLikeKwCase (CAST/CONVERT/TRY_CAST/COALESCE/NULLIF/IIF), @@ROWCOUNT sysFnCase, varCase matchDeclaration,
        // hexLiteralCase, exponentCase, asCase, typeCase (never inside [brackets])
        const string sql = """
            declare @OrderId int = 1;
            select left(c.Name, 3) as ShortName, cast(o.Total as [INT]), convert(VARCHAR(10), o.Id), try_cast(o.Id as BIGINT), coalesce(o.Status, null), nullif(o.Id, 0), iif(o.Id > 0, 0x1a2B, 1.5E3), @@rowcount, @orderid
            from dbo.Orders as o
            left join dbo.Customers as c on c.Id = o.CustomerId
            where o.Status is null and c.Name is not null;
            """;

        var res = Fmt(service, sql, options: new
        {
            kwCase = "upper",
            fnCase = "lower",
            fnLikeKwCase = "upper",
            literalCase = "lower",
            asCase = "lower",
            typeCase = "lower",
            sysFnCase = "upper",
            varCase = "matchDeclaration",
            hexLiteralCase = "upper",
            exponentCase = "lower",
            sqlBrackets = "preserve",
            colLayout = "alwaysBreak"
        });

        check(!res.Aborted && res.Report.Verified && res.Report.Idempotent,
            $"AST-role casing verifies and is idempotent: {res.AbortReason}");
        check(res.FormattedSql.Contains("left(c.Name, 3) as ShortName", StringComparison.Ordinal)
            && res.FormattedSql.Contains("LEFT JOIN dbo.Customers as c", StringComparison.Ordinal),
            $"AST-role casing distinguishes LEFT() (fnCase=lower) from LEFT JOIN (kwCase=upper) and respects asCase=lower. Actual:\n{res.FormattedSql}");
        check(res.FormattedSql.Contains("CAST(o.Total as [INT])", StringComparison.Ordinal)
            && res.FormattedSql.Contains("CONVERT(varchar(10), o.Id)", StringComparison.Ordinal)
            && res.FormattedSql.Contains("TRY_CAST(o.Id as bigint)", StringComparison.Ordinal)
            && res.FormattedSql.Contains("COALESCE(o.Status, null)", StringComparison.Ordinal)
            && res.FormattedSql.Contains("NULLIF(o.Id, 0)", StringComparison.Ordinal)
            && res.FormattedSql.Contains("IIF(o.Id > 0, 0x1A2B, 1.5e3)", StringComparison.Ordinal),
            $"AST-role casing handles fnLikeKwCase, [INT] bracket protection, typeCase, literalCase, hexLiteralCase, exponentCase. Actual:\n{res.FormattedSql}");
        check(res.FormattedSql.Contains("@@ROWCOUNT", StringComparison.Ordinal)
            && res.FormattedSql.Contains("@OrderId", StringComparison.Ordinal)
            && !res.FormattedSql.Contains("@orderid", StringComparison.Ordinal)
            && res.FormattedSql.Contains("IS NULL", StringComparison.Ordinal)
            && res.FormattedSql.Contains("IS NOT NULL", StringComparison.Ordinal),
            $"AST-role casing handles @@ROWCOUNT sysFnCase, varCase matchDeclaration, and IS NULL / IS NOT NULL kwCase. Actual:\n{res.FormattedSql}");

        // Capitalize kwCase never Title-cases @@ROWCOUNT, and kwCaseOverrides win per keyword
        var capRes = Fmt(service, "SELECT @@rowcount, a FROM dbo.Orders WHERE a IS NULL;", options: new
        {
            kwCase = "capitalize",
            sysFnCase = "upper",
            kwCaseOverrides = new Dictionary<string, string> { ["select"] = "upper", ["from"] = "lower" }
        });
        check(!capRes.Aborted && capRes.Report.Verified && capRes.Report.Idempotent
            && capRes.FormattedSql.Contains("SELECT", StringComparison.Ordinal)
            && capRes.FormattedSql.Contains("from dbo.Orders", StringComparison.Ordinal)
            && capRes.FormattedSql.Contains("Where a Is Null", StringComparison.Ordinal)
            && capRes.FormattedSql.Contains("@@ROWCOUNT", StringComparison.Ordinal),
            "kwCase capitalize + kwCaseOverrides work per keyword and never Title-case @@ROWCOUNT");

        // Inserted keywords match prevailing source case when kwCase == preserve
        var prevailingLower = Fmt(service, "select a from dbo.Orders join dbo.Customers on Orders.CustomerId = Customers.Id;", options: new
        {
            kwCase = "preserve",
            insertedKwCase = "matchPrevailing",
            joinInner = "explicit",
            colLayout = "inline"
        });
        check(!prevailingLower.Aborted && prevailingLower.Report.Verified && prevailingLower.Report.Idempotent
            && prevailingLower.FormattedSql.Contains("inner join dbo.Customers", StringComparison.Ordinal),
            "Inserted keywords match prevailing lowercase source case when kwCase == preserve");
    }

    private static void IdentCaseChecks(SqlFormatService service, Action<bool, string> check)
    {
        const string query = "SELECT o.Id, [Customer Note], o.Total AS GrandTotal FROM dbo.Orders AS o;";

        // Disconnected (no metadata) -> skips identCase and reports requiresMetadata
        var disconnected = Fmt(service, query, options: new { identCase = "lower" }, catalog: null);
        check(!disconnected.Aborted && disconnected.Report.Verified
            && disconnected.FormattedSql.Contains("dbo.Orders", StringComparison.Ordinal)
            && disconnected.FormattedSql.Contains("o.Id", StringComparison.Ordinal)
            && disconnected.Report.InactiveRules.Any(r => r.Rule == "identCase" && r.Reason == "requiresMetadata"),
            "identCase skips when disconnected and reports requiresMetadata");

        // Case-sensitive / binary collation -> skips identCase and reports disabledByDependency + conflict
        var csRes = Fmt(service, query, options: new { identCase = "lower" }, catalog: CsCatalog);
        check(!csRes.Aborted && csRes.Report.Verified
            && csRes.FormattedSql.Contains("dbo.Orders", StringComparison.Ordinal)
            && csRes.FormattedSql.Contains("o.Id", StringComparison.Ordinal)
            && csRes.Report.InactiveRules.Any(r => r.Rule == "identCase" && r.Reason == "disabledByDependency")
            && csRes.Report.Conflicts.Any(c => c.Rule == "identCase"),
            "identCase skips on case-sensitive/binary collation and reports inactive rule + conflict");

        // CI catalog with identCase: lower -> cases unquoted schema/table/col while preserving [Customer Note] and alias GrandTotal
        var ciLower = Fmt(service, query, options: new { identCase = "lower" }, catalog: CiCatalog);
        check(!ciLower.Aborted && ciLower.Report.Verified && ciLower.Report.Idempotent
            && ciLower.FormattedSql.Contains("o.id", StringComparison.Ordinal)
            && ciLower.FormattedSql.Contains("[Customer Note]", StringComparison.Ordinal)
            && ciLower.FormattedSql.Contains("o.total AS GrandTotal", StringComparison.Ordinal)
            && ciLower.FormattedSql.Contains("dbo.orders AS o", StringComparison.Ordinal),
            "identCase lower mutates unquoted schema/table/columns while preserving [bracketed] identifiers and aliases");

        // identCaseTargets checkboxes respected (e.g. tables only)
        var tablesOnly = Fmt(service, query, options: new
        {
            identCase = "upper",
            identCaseTargets = new { tables = true, columns = false, schemas = false }
        }, catalog: CiCatalog);
        check(!tablesOnly.Aborted && tablesOnly.Report.Verified && tablesOnly.Report.Idempotent
            && tablesOnly.FormattedSql.Contains("dbo.ORDERS", StringComparison.Ordinal)
            && tablesOnly.FormattedSql.Contains("o.Id", StringComparison.Ordinal),
            "identCaseTargets respects individual tables/columns/schemas checkboxes");

        // matchCatalog matches exact catalog spellings
        var matchCat = Fmt(service, "SELECT o.id, o.total FROM DBO.orders AS o;", options: new { identCase = "matchCatalog" }, catalog: CiCatalog);
        check(!matchCat.Aborted && matchCat.Report.Verified && matchCat.Report.Idempotent
            && matchCat.FormattedSql.Contains("o.Id", StringComparison.Ordinal)
            && matchCat.FormattedSql.Contains("o.Total", StringComparison.Ordinal)
            && matchCat.FormattedSql.Contains("dbo.Orders", StringComparison.Ordinal),
            "identCase matchCatalog restores exact catalog spelling for schemas, tables, and columns");

        // NEVER mutates CTE definitions, DDL table/col definitions, or stored procedure definitions/parameter names
        const string ddlAndCte = """
            WITH ActiveOrders AS (SELECT Id FROM dbo.Orders)
            SELECT Id FROM ActiveOrders;
            GO
            CREATE PROCEDURE dbo.GetOrder
                @OrderParam INT
            AS
            BEGIN
                CREATE TABLE #LocalStage (StageId INT NOT NULL);
                SELECT @OrderParam;
            END
            """;
        var protectedDefs = Fmt(service, ddlAndCte, options: new { identCase = "lower" }, catalog: CiCatalog);
        check(!protectedDefs.Aborted && protectedDefs.Report.Verified && protectedDefs.Report.Idempotent
            && protectedDefs.FormattedSql.Contains("WITH ActiveOrders AS", StringComparison.Ordinal)
            && protectedDefs.FormattedSql.Contains("CREATE PROCEDURE dbo.GetOrder", StringComparison.Ordinal)
            && protectedDefs.FormattedSql.Contains("@OrderParam", StringComparison.Ordinal)
            && protectedDefs.FormattedSql.Contains("CREATE TABLE #LocalStage", StringComparison.Ordinal)
            && protectedDefs.FormattedSql.Contains("StageId", StringComparison.Ordinal),
            "identCase NEVER mutates CTE definitions, DDL/procedure definitions, #temp tables, or procedure parameter names");
    }

    private static void WhereAndHavingAnchorChecks(SqlFormatService service, Action<bool, string> check)
    {
        // 1. whereAnchor: 1=1 parenthesizes top-level OR
        var orParen = Fmt(service, "SELECT a FROM dbo.Orders WHERE a = 1 OR b = 2;", options: new
        {
            whereAnchor = "1=1",
            whereAnchorOrPolicy = "parenthesize"
        });
        check(!orParen.Aborted && orParen.Report.Verified && orParen.Report.Idempotent
            && orParen.FormattedSql.Contains("WHERE 1 = 1\n    AND (a = 1", StringComparison.Ordinal),
            $"whereAnchor 1=1 parenthesizes top-level OR and stays idempotent: {orParen.AbortReason} | {orParen.FormattedSql}");

        // 2. whereAnchorOrPolicy: skip skips top-level OR
        var orSkip = Fmt(service, "SELECT a FROM dbo.Orders WHERE a = 1 OR b = 2;", options: new
        {
            whereAnchor = "1=1",
            whereAnchorOrPolicy = "skip"
        });
        check(!orSkip.Aborted && orSkip.Report.Verified && orSkip.Report.Idempotent
            && !orSkip.FormattedSql.Contains("1 = 1", StringComparison.Ordinal),
            "whereAnchorOrPolicy: skip leaves top-level OR unanchored");

        // 3. whereAnchor: TRUE is a no-op on T-SQL and reports unsupportedDialect
        var trueNoop = Fmt(service, "SELECT a FROM dbo.Orders WHERE a = 1;", options: new { whereAnchor = "TRUE" });
        check(!trueNoop.Aborted && trueNoop.Report.Verified
            && !trueNoop.FormattedSql.Contains("TRUE", StringComparison.Ordinal)
            && trueNoop.Report.InactiveRules.Any(r => r.Rule == "whereAnchor" && r.Reason == "unsupportedDialect"),
            "whereAnchor: TRUE is a safe no-op on T-SQL and reports unsupportedDialect");

        // 4. whereAnchor + boolPos: after -> anchor wins (leading AND) AND emits FormatSqlConflict warning
        var anchorConflict = Fmt(service, "SELECT a FROM dbo.Orders WHERE a = 1 AND b = 2;", options: new
        {
            whereAnchor = "1=1",
            boolPos = "after"
        });
        check(!anchorConflict.Aborted && anchorConflict.Report.Verified && anchorConflict.Report.Idempotent
            && anchorConflict.FormattedSql.Contains("WHERE 1 = 1\n    AND a = 1\n    AND b = 2", StringComparison.Ordinal)
            && anchorConflict.Report.Conflicts.Any(c => c.Rule == "whereAnchor"),
            "whereAnchor wins over boolPos: after (keeps leading AND) and emits explicit conflict warning");

        // 5. whereAnchorScope: selectOnly (default) skips UPDATE/DELETE, allDml applies to them
        var updSelectOnly = Fmt(service, "UPDATE dbo.Orders SET Status = 'Closed' WHERE Id = 5;", options: new
        {
            whereAnchor = "1=1",
            whereAnchorScope = "selectOnly"
        });
        var updAllDml = Fmt(service, "UPDATE dbo.Orders SET Status = 'Closed' WHERE Id = 5;", options: new
        {
            whereAnchor = "1=1",
            whereAnchorScope = "allDml"
        });
        check(!updSelectOnly.Aborted && !updSelectOnly.FormattedSql.Contains("1 = 1", StringComparison.Ordinal)
            && !updAllDml.Aborted && updAllDml.Report.Verified && updAllDml.Report.Idempotent
            && updAllDml.FormattedSql.Contains("WHERE 1 = 1\n    AND Id = 5", StringComparison.Ordinal),
            "whereAnchorScope selectOnly exempts UPDATE while allDml anchors UPDATE WHERE");

        // 6. removeExisting removes ONLY top-level AND 1=1 (never 1=1 OR x, bare WHERE 1=1, or 1=0)
        var remValid = Fmt(service, "SELECT a FROM dbo.Orders WHERE 1 = 1 AND a = 1 AND b = 2;", options: new { whereAnchor = "removeExisting" });
        var remOr = Fmt(service, "SELECT a FROM dbo.Orders WHERE 1 = 1 OR x = 2;", options: new { whereAnchor = "removeExisting" });
        var remBare = Fmt(service, "SELECT a FROM dbo.Orders WHERE 1 = 1;", options: new { whereAnchor = "removeExisting" });
        var remFalse = Fmt(service, "SELECT a FROM dbo.Orders WHERE 1 = 0 AND a = 1;", options: new { whereAnchor = "removeExisting" });
        check(!remValid.Aborted && remValid.Report.Verified && remValid.Report.Idempotent
            && !remValid.FormattedSql.Contains("1 = 1", StringComparison.Ordinal)
            && remValid.FormattedSql.Contains("WHERE a = 1", StringComparison.Ordinal),
            "whereAnchor: removeExisting strips top-level AND 1=1 cleanly");
        check(!remOr.Aborted && remOr.FormattedSql.Contains("1 = 1", StringComparison.Ordinal)
            && !remBare.Aborted && remBare.FormattedSql.Contains("1 = 1", StringComparison.Ordinal)
            && !remFalse.Aborted && remFalse.FormattedSql.Contains("1 = 0", StringComparison.Ordinal),
            "whereAnchor: removeExisting never strips 1=1 OR x, bare WHERE 1=1, or 1=0");

        // 7. havingAnchor
        var having = Fmt(service, "SELECT CustomerId, COUNT(*) AS Cnt FROM dbo.Orders GROUP BY CustomerId HAVING COUNT(*) > 5;", options: new
        {
            havingAnchor = "1=1"
        });
        check(!having.Aborted && having.Report.Verified && having.Report.Idempotent
            && having.FormattedSql.Contains("HAVING 1 = 1\n    AND COUNT(*) > 5", StringComparison.Ordinal),
            "havingAnchor: 1=1 anchors HAVING clause and passes verification + idempotence");
    }

    private static void SemicolonsAndWithChecks(SqlFormatService service, Action<bool, string> check)
    {
        // 1. onlyWhereRequired keeps ; before THROW, before WITH, after MERGE, and drops optional ;
        const string reqSql = """
            SELECT 1;
            SET NOCOUNT ON;
            THROW 50000, 'Boom', 1;
            """;
        var onlyReq = Fmt(service, reqSql, options: new { semicolons = "onlyWhereRequired" });
        check(!onlyReq.Aborted && onlyReq.Report.Verified && onlyReq.Report.Idempotent
            && !onlyReq.FormattedSql.Contains("SELECT 1;", StringComparison.Ordinal)
            && onlyReq.FormattedSql.Contains("SET NOCOUNT ON;", StringComparison.Ordinal)
            && !onlyReq.FormattedSql.EndsWith(";", StringComparison.Ordinal),
            $"semicolons: onlyWhereRequired drops optional semicolons while keeping ; before THROW: {onlyReq.FormattedSql}");

        // 2. MERGE ALWAYS keeps trailing semicolon under onlyWhereRequired
        const string mergeSql = "MERGE dbo.Orders AS t USING dbo.OrderNotes AS s ON t.Id = s.OrderId WHEN MATCHED THEN DELETE;";
        var mergeReq = Fmt(service, mergeSql, options: new { semicolons = "onlyWhereRequired" });
        check(!mergeReq.Aborted && mergeReq.Report.Verified && mergeReq.Report.Idempotent
            && mergeReq.FormattedSql.TrimEnd().EndsWith(";", StringComparison.Ordinal),
            "semicolons: onlyWhereRequired preserves required trailing semicolon on MERGE");

        // 3. NEVER emits ; after END TRY or GO
        const string tryCatchSql = """
            BEGIN TRY
                SELECT 1
            END TRY
            BEGIN CATCH
                THROW
            END CATCH
            GO
            SELECT 2
            """;
        var tryRes = Fmt(service, tryCatchSql, options: new { semicolons = "always" });
        check(!tryRes.Aborted && tryRes.Report.Verified && tryRes.Report.Idempotent
            && !tryRes.FormattedSql.Contains("END TRY;", StringComparison.Ordinal)
            && !tryRes.FormattedSql.Contains("GO;", StringComparison.Ordinal),
            "semicolons: always NEVER emits ; after END TRY or GO");

        // 4. forceBeginEnd: on before THROW emits END;
        const string ifBeforeThrow = "IF @x = 1 PRINT 'bad';\nTHROW 50000, 'err', 1;";
        var ifThrowRes = Fmt(service, ifBeforeThrow, options: new { forceBeginEnd = "on", semicolons = "onlyWhereRequired" });
        check(!ifThrowRes.Aborted && ifThrowRes.Report.Verified && ifThrowRes.Report.Idempotent
            && ifThrowRes.FormattedSql.Contains("END;\n", StringComparison.Ordinal),
            $"forceBeginEnd: on emits END; before THROW: {ifThrowRes.AbortReason} | {ifThrowRes.FormattedSql}");

        // 5. semicolonWith: always moves ; onto ;WITH (never ;;WITH); never terminates previous statement
        const string cteAfterStmt = "SELECT 1;\nWITH c AS (SELECT 2 AS n) SELECT n FROM c;";
        var semiWithAlways = Fmt(service, cteAfterStmt, options: new { semicolons = "always", semicolonWith = "always" });
        check(!semiWithAlways.Aborted && semiWithAlways.Report.Verified && semiWithAlways.Report.Idempotent
            && semiWithAlways.FormattedSql.Contains(";WITH c AS", StringComparison.Ordinal)
            && !semiWithAlways.FormattedSql.Contains(";;WITH", StringComparison.Ordinal)
            && !semiWithAlways.FormattedSql.Contains("SELECT 1;", StringComparison.Ordinal),
            $"semicolonWith: always moves previous ; onto ;WITH without ;;WITH: {semiWithAlways.FormattedSql}");

        const string semiWithInput = "SELECT 1\n;WITH c AS (SELECT 2 AS n) SELECT n FROM c";
        var semiWithNever = Fmt(service, semiWithInput, options: new { semicolons = "onlyWhereRequired", semicolonWith = "never" });
        check(!semiWithNever.Aborted && semiWithNever.Report.Verified && semiWithNever.Report.Idempotent
            && semiWithNever.FormattedSql.Contains("SELECT 1;", StringComparison.Ordinal)
            && !semiWithNever.FormattedSql.Contains(";WITH", StringComparison.Ordinal),
            $"semicolonWith: never terminates prior statement instead of ;WITH: {semiWithNever.FormattedSql}");

        // 6. finalOptional is safe no-op on T-SQL
        var finalOpt = Fmt(service, "SELECT 1;", options: new { semicolons = "finalOptional" });
        check(!finalOpt.Aborted && finalOpt.Report.Verified
            && finalOpt.FormattedSql.EndsWith(";", StringComparison.Ordinal)
            && finalOpt.Report.InactiveRules.Any(r => r.Rule == "semicolons" && r.Reason == "unsupportedDialect"),
            "semicolons: finalOptional is a safe no-op on T-SQL and reports unsupportedDialect");
    }

    private static void QuotingAndBracketsChecks(SqlFormatService service, Action<bool, string> check)
    {
        // strip: removes safe brackets & [int] data-type brackets, preserves [order]/[user]/[from]/[Group By], normalizes "quoted"
        const string stripInput = "SELECT [Id], [order], [user], [from], [Group By], \"Order Date\", \"SafeCol\", CAST([Total] AS [int]) FROM [dbo].[Orders];";
        var stripped = Fmt(service, stripInput, options: new { sqlBrackets = "strip", typeCase = "lower" });
        check(!stripped.Aborted && stripped.Report.Verified && stripped.Report.Idempotent
            && stripped.FormattedSql.Contains("Id,", StringComparison.Ordinal)
            && stripped.FormattedSql.Contains("[order],", StringComparison.Ordinal)
            && stripped.FormattedSql.Contains("[user],", StringComparison.Ordinal)
            && stripped.FormattedSql.Contains("[from],", StringComparison.Ordinal)
            && stripped.FormattedSql.Contains("[Group By],", StringComparison.Ordinal)
            && stripped.FormattedSql.Contains("[Order Date],", StringComparison.Ordinal)
            && stripped.FormattedSql.Contains("SafeCol,", StringComparison.Ordinal)
            && stripped.FormattedSql.Contains("CAST(Total AS int)", StringComparison.Ordinal)
            && stripped.FormattedSql.Contains("FROM dbo.Orders;", StringComparison.Ordinal),
            $"sqlBrackets: strip respects reserved words, strips [int], and normalizes double quotes: {stripped.FormattedSql}");

        // always: respects bracketSchema / bracketTableCol / bracketAlias
        const string alwaysInput = "SELECT o.Id AS OrderId FROM dbo.Orders AS o;";
        var alwaysRes = Fmt(service, alwaysInput, options: new
        {
            sqlBrackets = "always",
            bracketSchema = true,
            bracketTableCol = true,
            bracketAlias = false
        });
        check(!alwaysRes.Aborted && alwaysRes.Report.Verified && alwaysRes.Report.Idempotent
            && alwaysRes.FormattedSql.Contains("o.[Id] AS OrderId", StringComparison.Ordinal)
            && alwaysRes.FormattedSql.Contains("FROM [dbo].[Orders] AS o;", StringComparison.Ordinal),
            $"sqlBrackets: always respects bracketSchema/bracketTableCol/bracketAlias: {alwaysRes.FormattedSql}");
    }

    private static void QualificationAndAliasesChecks(SqlFormatService service, Action<bool, string> check)
    {
        // 1. qualifyDefaultSchema prefixes dbo. on real tables, NEVER on CTEs, #temp, or @tableVar
        const string schemaSql = """
            DECLARE @LocalTbl TABLE (Id INT);
            CREATE TABLE #TempTbl (Id INT);
            WITH MyCte AS (SELECT Id FROM Orders)
            SELECT c.Id FROM MyCte AS c
            INNER JOIN #TempTbl AS t ON t.Id = c.Id
            INNER JOIN @LocalTbl AS v ON v.Id = c.Id;
            """;
        var schemaRes = Fmt(service, schemaSql, options: new { qualifyDefaultSchema = "connectionDefault" }, catalog: CiCatalog);
        check(!schemaRes.Aborted && schemaRes.Report.Verified && schemaRes.Report.Idempotent
            && schemaRes.FormattedSql.Contains("FROM dbo.Orders", StringComparison.Ordinal)
            && schemaRes.FormattedSql.Contains("FROM MyCte AS c", StringComparison.Ordinal)
            && !schemaRes.FormattedSql.Contains("dbo.MyCte", StringComparison.Ordinal)
            && !schemaRes.FormattedSql.Contains("dbo.#TempTbl", StringComparison.Ordinal)
            && !schemaRes.FormattedSql.Contains("dbo.@LocalTbl", StringComparison.Ordinal),
            $"qualifyDefaultSchema prefixes real tables only (never CTE/#temp/@var): {schemaRes.FormattedSql}");

        // 2. qualifyColumns + ambiguous leaveAndReport (deduplicated matching [Id] and Id)
        const string qualSql = "SELECT Id, [Id], CustomerId, NoteText FROM dbo.Orders AS o INNER JOIN dbo.OrderNotes AS n ON n.OrderId = o.Id;";
        var qualRes = Fmt(service, qualSql, options: new { qualifyColumns = "qualify" }, catalog: CiCatalog);
        check(!qualRes.Aborted && qualRes.Report.Verified && qualRes.Report.Idempotent
            && qualRes.FormattedSql.Contains("o.CustomerId", StringComparison.Ordinal)
            && qualRes.FormattedSql.Contains("n.NoteText", StringComparison.Ordinal)
            && qualRes.Report.AmbiguousColumns.Count == 1
            && qualRes.Report.AmbiguousColumns[0].Equals("Id", StringComparison.OrdinalIgnoreCase),
            $"qualifyColumns qualifies unambiguous columns via alias and deduplicates ambiguous [Id]/Id: {qualRes.FormattedSql}");

        // 3. autoGenAliases: firstLetter (Orders -> o, OrderNotes -> o1), reserved-word guard (initials OrderNotes -> on1),
        //    updates existing table-qualified refs WITHOUT qualifying bare columns when qualifyColumns == preserve!
        const string aliasSql = "SELECT Orders.Total, OrderNotes.NoteText, Status FROM dbo.Orders INNER JOIN dbo.OrderNotes ON OrderNotes.OrderId = Orders.Id;";
        var firstLetterRes = Fmt(service, aliasSql, options: new { autoGenAliases = "firstLetter", qualifyColumns = "preserve" }, catalog: CiCatalog);
        check(!firstLetterRes.Aborted && firstLetterRes.Report.Verified && firstLetterRes.Report.Idempotent
            && firstLetterRes.FormattedSql.Contains("FROM dbo.Orders o", StringComparison.Ordinal)
            && firstLetterRes.FormattedSql.Contains("INNER JOIN dbo.OrderNotes o1", StringComparison.Ordinal)
            && firstLetterRes.FormattedSql.Contains("o.Total", StringComparison.Ordinal)
            && firstLetterRes.FormattedSql.Contains("o1.NoteText", StringComparison.Ordinal)
            && !firstLetterRes.FormattedSql.Contains("o.Status", StringComparison.Ordinal),
            $"autoGenAliases firstLetter emits o & o1, updates qualified refs, and leaves bare columns unqualified: {firstLetterRes.FormattedSql}");

        var initialsRes = Fmt(service, aliasSql, options: new { autoGenAliases = "initials", qualifyColumns = "preserve" }, catalog: CiCatalog);
        check(!initialsRes.Aborted && initialsRes.Report.Verified && initialsRes.Report.Idempotent
            && initialsRes.FormattedSql.Contains("INNER JOIN dbo.OrderNotes on1", StringComparison.Ordinal),
            $"autoGenAliases initials guards reserved word 'on' -> 'on1': {initialsRes.FormattedSql}");
    }

    private static void TsqlSpecificRulesChecks(SqlFormatService service, Action<bool, string> check)
    {
        // 1. Split joinInner / joinOuter
        const string joinSql = "SELECT a FROM dbo.Orders o JOIN dbo.Customers c ON c.Id = o.CustomerId LEFT OUTER JOIN dbo.OrderNotes n ON n.OrderId = o.Id;";
        var joinExplicit = Fmt(service, joinSql, options: new { joinInner = "explicit", joinOuter = "omit" });
        check(!joinExplicit.Aborted && joinExplicit.Report.Verified && joinExplicit.Report.Idempotent
            && joinExplicit.FormattedSql.Contains("INNER JOIN dbo.Customers", StringComparison.Ordinal)
            && joinExplicit.FormattedSql.Contains("LEFT JOIN dbo.OrderNotes", StringComparison.Ordinal)
            && !joinExplicit.FormattedSql.Contains("LEFT OUTER JOIN", StringComparison.Ordinal),
            "Split joinInner: explicit + joinOuter: omit normalizes JOIN and LEFT OUTER JOIN cleanly");

        var joinFlipped = Fmt(service, joinSql, options: new { joinInner = "implicit", joinOuter = "explicit" });
        check(!joinFlipped.Aborted && joinFlipped.Report.Verified && joinFlipped.Report.Idempotent
            && !joinFlipped.FormattedSql.Contains("INNER JOIN", StringComparison.Ordinal)
            && joinFlipped.FormattedSql.Contains("LEFT OUTER JOIN dbo.OrderNotes", StringComparison.Ordinal),
            "Split joinInner: implicit + joinOuter: explicit works independently");

        // 2. Split tsqlSynProc / tsqlSynTran / tsqlSynExec
        const string synSql = """
            CREATE PROC dbo.DoWork AS
            BEGIN
                BEGIN TRAN;
                EXEC dbo.Helper @Id = 1;
                COMMIT TRAN;
            END
            """;
        var synLong = Fmt(service, synSql, options: new { tsqlSynProc = "procedure", tsqlSynTran = "transaction", tsqlSynExec = "execute" });
        check(!synLong.Aborted && synLong.Report.Verified && synLong.Report.Idempotent
            && synLong.FormattedSql.Contains("CREATE PROCEDURE dbo.DoWork", StringComparison.Ordinal)
            && synLong.FormattedSql.Contains("BEGIN TRANSACTION;", StringComparison.Ordinal)
            && synLong.FormattedSql.Contains("EXECUTE dbo.Helper", StringComparison.Ordinal)
            && synLong.FormattedSql.Contains("COMMIT TRANSACTION;", StringComparison.Ordinal),
            "Split tsqlSynProc/Tran/Exec expand PROC/TRAN/EXEC cleanly");

        // 3. topParens + nolockWith (multi-hint safe, never WITH WITH)
        const string topHintSql = "SELECT TOP 10 Id FROM dbo.Orders (NOLOCK, READPAST) INNER JOIN dbo.Customers WITH (NOLOCK) ON Customers.Id = Orders.CustomerId;";
        var topHintRes = Fmt(service, topHintSql, options: new { topParens = "always", nolockWith = "addWith" });
        check(!topHintRes.Aborted && topHintRes.Report.Verified && topHintRes.Report.Idempotent
            && topHintRes.FormattedSql.Contains("TOP (10)", StringComparison.Ordinal)
            && topHintRes.FormattedSql.Contains("WITH (NOLOCK, READPAST)", StringComparison.Ordinal)
            && !topHintRes.FormattedSql.Contains("WITH WITH", StringComparison.Ordinal),
            $"topParens and multi-hint nolockWith format cleanly without WITH WITH: {topHintRes.FormattedSql}");

        // 4. colAliasStyle: equalsLeft & asRight (colAliasAs disabled under equalsLeft)
        const string aliasStyleSql = "SELECT o.Id AS OrderId, TotalAmount = o.Total FROM dbo.Orders AS o;";
        var eqLeft = Fmt(service, aliasStyleSql, options: new { colAliasStyle = "equalsLeft", colAliasAs = "always" });
        check(!eqLeft.Aborted && eqLeft.Report.Verified && eqLeft.Report.Idempotent
            && eqLeft.FormattedSql.Contains("OrderId = o.Id", StringComparison.Ordinal)
            && eqLeft.FormattedSql.Contains("TotalAmount = o.Total", StringComparison.Ordinal)
            && eqLeft.Report.InactiveRules.Any(r => r.Rule == "colAliasAs" && r.Reason == "disabledByDependency"),
            $"colAliasStyle: equalsLeft converts AS aliases and marks colAliasAs disabledByDependency: {eqLeft.FormattedSql}");

        var asRight = Fmt(service, aliasStyleSql, options: new { colAliasStyle = "asRight", colAliasAs = "always" });
        check(!asRight.Aborted && asRight.Report.Verified && asRight.Report.Idempotent
            && asRight.FormattedSql.Contains("o.Id AS OrderId", StringComparison.Ordinal)
            && asRight.FormattedSql.Contains("o.Total AS TotalAmount", StringComparison.Ordinal),
            $"colAliasStyle: asRight converts equalsLeft to AS right-hand aliases: {asRight.FormattedSql}");

        // 5. forceBeginEnd: on (ELSE IF chain kept flat!) & removeRedundant
        const string elseIfSql = "IF @a = 1 SET @x = 1 ELSE IF @a = 2 SET @x = 2 ELSE SET @x = 3;";
        var forceOn = Fmt(service, elseIfSql, options: new { forceBeginEnd = "on" });
        check(!forceOn.Aborted && forceOn.Report.Verified && forceOn.Report.Idempotent
            && forceOn.FormattedSql.Contains("ELSE IF @a = 2", StringComparison.Ordinal)
            && !forceOn.FormattedSql.Contains("ELSE\nBEGIN\n    IF @a = 2", StringComparison.Ordinal),
            $"forceBeginEnd: on wraps single statements while keeping ELSE IF chains flat: {forceOn.FormattedSql}");

        var forceRemove = Fmt(service, "IF @a = 1 BEGIN SET @x = 1; END", options: new { forceBeginEnd = "removeRedundant" });
        check(!forceRemove.Aborted && forceRemove.Report.Verified && forceRemove.Report.Idempotent
            && !forceRemove.FormattedSql.Contains("BEGIN", StringComparison.Ordinal),
            $"forceBeginEnd: removeRedundant unwraps redundant BEGIN...END: {forceRemove.FormattedSql}");

        // 6. goCase + blankBeforeGo / blankAfterGo + nestedBlockComments: flatten
        const string goAndNested = "/* outer /* inner */ tail */\nSELECT 1;\ngo 2\nSELECT 2;";
        var goRes = Fmt(service, goAndNested, options: new
        {
            goCase = "upper",
            blankBeforeGo = 1,
            blankAfterGo = 1,
            nestedBlockComments = "flatten"
        });
        check(!goRes.Aborted && goRes.Report.Verified && goRes.Report.Idempotent
            && goRes.FormattedSql.Contains("/* outer  inner  tail */", StringComparison.Ordinal)
            && goRes.FormattedSql.Contains("\n\nGO 2\n\n", StringComparison.Ordinal),
            $"goCase, blankBeforeGo/AfterGo, and nestedBlockComments: flatten work cleanly: {goRes.FormattedSql}");
    }

    private static void LayoutAlignmentRiverAndCommentsChecks(SqlFormatService service, Action<bool, string> check)
    {
        // 1. Unary-minus guard under opSpacing: compact (`a - -1` NEVER becomes `a--1`!)
        var unaryMinus = Fmt(service, "SELECT a - -1, b + 2 FROM dbo.Orders WHERE c = -5;", options: new
        {
            opSpacing = "compact",
            colLayout = "inline"
        });
        check(!unaryMinus.Aborted && unaryMinus.Report.Verified && unaryMinus.Report.Idempotent
            && !unaryMinus.FormattedSql.Contains("--", StringComparison.Ordinal)
            && unaryMinus.FormattedSql.Contains("a- -1", StringComparison.Ordinal)
            && unaryMinus.FormattedSql.Contains("b+2", StringComparison.Ordinal),
            $"Unary-minus guard prevents `a - -1` from turning into `--` comment under compact opSpacing: {unaryMinus.FormattedSql}");

        // 2. IN-list width-driven `fill`
        var inFill = Fmt(service, "SELECT Id FROM dbo.Orders WHERE Id IN (1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12);", options: new
        {
            inListLayout = "fill",
            maxLineWidth = 40
        });
        check(!inFill.Aborted && inFill.Report.Verified && inFill.Report.Idempotent
            && inFill.FormattedSql.Contains("IN (1, 2,", StringComparison.Ordinal)
            && inFill.FormattedSql.Contains("\n", StringComparison.Ordinal),
            $"inListLayout: fill packs items up to maxLineWidth and wraps cleanly: {inFill.FormattedSql}");

        // 3. River across main query, CTE, and UPDATE
        const string riverSql = """
            WITH c AS (SELECT Id, CustomerId FROM dbo.Orders WHERE Total > 0)
            SELECT c.Id, u.Name FROM c LEFT JOIN dbo.Customers AS u ON u.Id = c.CustomerId WHERE u.Region = 'West' ORDER BY c.Id;
            """;
        var riverRes = Fmt(service, riverSql, options: new { clauseAlign = "river", commaPos = "leading" });
        check(!riverRes.Aborted && riverRes.Report.Verified && riverRes.Report.Idempotent
            && riverRes.FormattedSql.Contains("   SELECT ", StringComparison.Ordinal)
            && riverRes.FormattedSql.Contains("     FROM ", StringComparison.Ordinal)
            && riverRes.FormattedSql.Contains("LEFT JOIN ", StringComparison.Ordinal)
            && riverRes.FormattedSql.Contains("    WHERE ", StringComparison.Ordinal),
            $"River layout aligns clauses consistently across CTE and main query: {riverRes.FormattedSql}");

        // 4. Tabs for structural indent, spaces for alignment/river
        var tabsRes = Fmt(service, "BEGIN\nSELECT a AS Alpha, long_col AS Beta FROM dbo.Orders;\nEND", options: new
        {
            indentStyle = "tabs",
            alignAs = true
        });
        check(!tabsRes.Aborted && tabsRes.Report.Verified && tabsRes.Report.Idempotent
            && tabsRes.FormattedSql.Contains("\n\tSELECT", StringComparison.Ordinal)
            && tabsRes.FormattedSql.Contains("\n\t\ta        AS Alpha,", StringComparison.Ordinal),
            $"Tabs discipline uses '\\t' for structural indent and spaces for alignment: {tabsRes.FormattedSql}");

        // 5. Inline safety: `--` comment forces break even under colLayout: inline
        var inlineComment = Fmt(service, "SELECT a, -- keep break\n b FROM dbo.Orders;", options: new { colLayout = "inline" });
        check(!inlineComment.Aborted && inlineComment.Report.Verified && inlineComment.Report.Idempotent
            && inlineComment.FormattedSql.Contains("a,  -- keep break\n", StringComparison.Ordinal),
            "Inline safety breaks SELECT list containing trailing -- comment");

        // 6. Banner comment exemption under normCommentSpace
        var banner = Fmt(service, "--------\n--hello\nSELECT 1;", options: new { normCommentSpace = true });
        check(!banner.Aborted && banner.Report.Verified && banner.Report.Idempotent
            && banner.FormattedSql.StartsWith("--------\n-- hello\n", StringComparison.Ordinal),
            "normCommentSpace exempts -------- banner while spacing --hello -> -- hello");

        // 7. SELECT INTO #temp, CASE alignCaseThen, OVER clause, CREATE TABLE alignDdl, MERGE, OPENJSON, SQLCMD + fmt: off
        const string richSql = """
            :setvar Env Prod
            -- fmt: off
            select   raw_col   from   raw_tbl;
            -- fmt: on
            SELECT o.Id,
                CASE WHEN o.Total > 100 THEN 'High' WHEN o.Total > 10 THEN 'Mid' ELSE 'Low' END AS Tier,
                ROW_NUMBER() OVER (PARTITION BY o.CustomerId ORDER BY o.OrderDate DESC) AS rn
            INTO #Summary
            FROM $(Env).dbo.Orders AS o
            OPTION (RECOMPILE);
            """;
        var richRes = Fmt(service, richSql, options: new { alignCaseThen = true, windowLayout = "alwaysBreak", tsqlOptionClauseLayout = "newLine" });
        check(!richRes.Aborted && richRes.Report.Verified && richRes.Report.Idempotent
            && richRes.FormattedSql.Contains(":setvar Env Prod", StringComparison.Ordinal)
            && richRes.FormattedSql.Contains("select   raw_col   from   raw_tbl;", StringComparison.Ordinal)
            && richRes.FormattedSql.Contains("INTO #Summary", StringComparison.Ordinal)
            && richRes.FormattedSql.Contains("FROM $(Env).dbo.Orders AS o", StringComparison.Ordinal)
            && richRes.FormattedSql.Contains("OPTION (RECOMPILE);", StringComparison.Ordinal),
            $"Rich T-SQL query (SQLCMD, fmt: off, CASE, OVER, INTO, OPTION) verifies and is idempotent: {richRes.AbortReason}");

        // 8. DDL constraint layout (`newLine` vs `inline`) & EXEC named parameter preservation + alignment
        const string ddlSql = "CREATE TABLE dbo.T (Id INT CONSTRAINT PK_T PRIMARY KEY, Name NVARCHAR(50) NOT NULL);";
        var ddlNewLine = Fmt(service, ddlSql, options: new { ddlConstraintLayout = "newLine" });
        check(!ddlNewLine.Aborted && ddlNewLine.Report.Verified && ddlNewLine.Report.Idempotent
            && ddlNewLine.FormattedSql.Contains("Id int\n        CONSTRAINT PK_T PRIMARY KEY,", StringComparison.Ordinal),
            $"ddlConstraintLayout: newLine breaks column constraint onto indented line: {ddlNewLine.FormattedSql}");

        const string execSql = "DECLARE @id INT = 1, @name NVARCHAR(20) = N'a';\nexec dbo.GetItem @ID = @ID, @LongName = @NAME;";
        var execRes = Fmt(service, execSql, options: new { varCase = "matchDeclaration", tsqlSynExec = "execute", tsqlProcParamAlign = true });
        check(!execRes.Aborted && execRes.Report.Verified && execRes.Report.Idempotent
            && execRes.FormattedSql.Contains("EXECUTE dbo.GetItem", StringComparison.Ordinal)
            && execRes.FormattedSql.Contains("@ID       = @id,", StringComparison.Ordinal)
            && execRes.FormattedSql.Contains("@LongName = @name;", StringComparison.Ordinal),
            $"EXEC preserves named parameter casing, aligns =, and applies varCase only to value variables: {execRes.FormattedSql}");

        // 9. Advisory lints (`lintVarcharWithoutLength`, `lintUnicodePrefix`) & `qualifyExpandStarPrefix`
        var lintRes = Fmt(service, "SELECT CAST(Name AS VARCHAR) FROM dbo.Customers WHERE Name = 'héllo';",
            options: new { lintVarcharWithoutLength = true, lintUnicodePrefix = true });
        check(!lintRes.Aborted && lintRes.Report.Verified && lintRes.Report.Idempotent
            && lintRes.Report.Conflicts.Any(c => c.Rule == "lintVarcharWithoutLength")
            && lintRes.Report.Conflicts.Any(c => c.Rule == "lintUnicodePrefix"),
            "lintVarcharWithoutLength and lintUnicodePrefix emit advisory notices without mutating SQL");

        var starCatalog = new SqlFormatCatalogMetadata(
            DefaultSchema: "dbo",
            IsCaseSensitiveOrBinary: false,
            Tables: [new SqlFormatCatalogTable("dbo", "Orders", ["Id", "Total"])]);
        var starRes = Fmt(service, "SELECT * FROM dbo.Orders AS o;",
            options: new { qualifyColumns = "qualify", qualifySingleTableExempt = false, qualifyExpandStarPrefix = true },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true },
            catalog: starCatalog);
        check(!starRes.Aborted && starRes.Report.Verified && starRes.Report.Idempotent
            && starRes.FormattedSql.Contains("o.*", StringComparison.Ordinal),
            $"qualifyExpandStarPrefix qualifies bare `*` to `o.*`: {starRes.FormattedSql}");

        // 10. Alias-bearing legacy hint (`FROM dbo.Orders o (nolock)`) + existing multi-hint WITH (`never WITH WITH`)
        var aliasHint = Fmt(service, "SELECT o.Id FROM dbo.Orders o (nolock) JOIN dbo.Customers c WITH (NOLOCK, READPAST) ON c.Id = o.CustomerId;", options: new { nolockWith = "addWith" });
        check(!aliasHint.Aborted && aliasHint.Report.Verified && aliasHint.Report.Idempotent
            && aliasHint.FormattedSql.Contains("FROM dbo.Orders o WITH (NOLOCK)", StringComparison.Ordinal)
            && aliasHint.FormattedSql.Contains("WITH (NOLOCK, READPAST)", StringComparison.Ordinal)
            && !aliasHint.FormattedSql.Contains("WITH WITH", StringComparison.Ordinal),
            $"Alias-bearing legacy hint adds WITH and preserves multi-hint WITH without WITH WITH: {aliasHint.FormattedSql}");
    }

    private static void BuiltInProfilesAndRpcChecks(SqlFormatService service, Action<bool, string> check)
    {
        const string sample = """
            with recent as (select id, customerid, total from dbo.orders where total != 0)
            select top 10 r.id as OrderId, c.name, case when r.total > 50 then 'Big' else 'Small' end as Bucket
            from recent r
            join dbo.customers c (nolock) on c.id = r.customerid
            where r.total > 10 and c.region in ('East', 'West', 'North')
            order by r.total desc;
            if @flag = 1
                print 'done'
            """;

        var profiles = new (string Name, object? Options, object? Classes)[]
        {
            ("Varia Calm", null, null),
            ("Strict SQL Server", new { sqlBrackets = "always", semicolonWith = "always", colAliasStyle = "asRight", tableAliasAs = "always", joinOuter = "explicit", tsqlSynExec = "execute", forceBeginEnd = "on" }, null),
            ("River", new { clauseAlign = "river", commaPos = "leading", alignAs = true, alignOnEquals = true, alignCaseThen = true }, null),
            ("Compact", new { maxLineWidth = 120, indentSize = 2, colLayout = "inlineIfFits", cteColLayout = "inlineIfFits", nlAfterSelect = false, blankBetweenStatements = 0, blankBetweenCtes = 0, andBreakPolicy = "inlineIfFits", orBreakPolicy = "inlineIfFits", updateSetLayout = "inlineIfFits" }, null),
            ("Casing Only", null, new { layout = false, casing = true, normalize = false, rewrite = false }),
            ("BigQuery Standard (on T-SQL)", new { indentSize = new { tsql = 4, bq = 2 }, semicolons = new { tsql = "always", bq = "finalOptional" }, tableAliasAs = "always" }, null)
        };

        foreach (var (name, opts, cls) in profiles)
        {
            var res = Fmt(service, sample, options: opts, enabledClasses: cls);
            check(!res.Aborted && res.Report.Verified && res.Report.Idempotent,
                $"Built-in profile '{name}' formats sample T-SQL with verification + 2nd-pass idempotence: {res.AbortReason}");
        }
    }

    private static async Task RpcAndParseFailureChecksAsync(Action<bool, string> check)
    {
        using var sqlService = new SqlService();

        // 1. Live RPC dispatch with Layout ON uses TsqlFormatter by default
        var rpc = (FormatSqlResult)await sqlService.DispatchAsync(
            "language.formatSql",
            JsonSerializer.SerializeToElement(new
            {
                sql = "select a, b from dbo.orders where a != 1",
                dialect = Providers.SqlServer,
                behavior = new { insertFinalNewline = false }
            }, WireJson),
            WireJson);
        check(!rpc.Aborted && rpc.Report.Verified && rpc.Report.Idempotent
            && rpc.FormattedSql == "SELECT\n    a,\n    b\nFROM dbo.orders\nWHERE a <> 1;",
            $"SqlService.DispatchAsync('language.formatSql') formats T-SQL via TsqlFormatter: {rpc.FormattedSql}");

        // 2. ParseFailurePolicy: skipStatement vs casingOnly vs abort
        const string broken = "select a from dbo.orders;\nSELECT FROM WHERE ???;\nselect b from dbo.customers;";
        var skip = (FormatSqlResult)await sqlService.DispatchAsync(
            "language.formatSql",
            JsonSerializer.SerializeToElement(new
            {
                sql = broken,
                dialect = Providers.SqlServer,
                behavior = new { parseFailurePolicy = "skipStatement", insertFinalNewline = false }
            }, WireJson),
            WireJson);
        check(!skip.Aborted && skip.Report.Verified && skip.Report.Idempotent
            && skip.Report.SkippedSpans.Any(s => s.Kind == "parseError")
            && skip.FormattedSql.Contains("SELECT FROM WHERE ???;", StringComparison.Ordinal)
            && skip.FormattedSql.Contains("FROM dbo.orders;", StringComparison.Ordinal),
            $"parseFailurePolicy: skipStatement skips broken statement verbatim while formatting valid siblings: {skip.AbortReason}");

        var abort = (FormatSqlResult)await sqlService.DispatchAsync(
            "language.formatSql",
            JsonSerializer.SerializeToElement(new
            {
                sql = "SELECT FROM WHERE ???;",
                dialect = Providers.SqlServer,
                behavior = new { parseFailurePolicy = "abort" }
            }, WireJson),
            WireJson);
        check(abort.Aborted && abort.FormattedSql == "SELECT FROM WHERE ???;",
            "parseFailurePolicy: abort reverts to source SQL on parse error");

        var casingFallback = (FormatSqlResult)await sqlService.DispatchAsync(
            "language.formatSql",
            JsonSerializer.SerializeToElement(new
            {
                sql = "select from where ???;",
                dialect = Providers.SqlServer,
                behavior = new { parseFailurePolicy = "casingOnly" }
            }, WireJson),
            WireJson);
        check(!casingFallback.Aborted && casingFallback.Report.Verified
            && casingFallback.FormattedSql == "SELECT FROM WHERE ???;",
            "parseFailurePolicy: casingOnly falls back to protected in-place casing on parse error");

        // 3. Ratio-based linear scaling checks near the 1 MB limit (time(4N)/time(N) < 6) for
        //    single-batch `select n;`, `UPDATE`, and `DELETE` scripts (catches O(N^2) regressions).
        var fmtSvc = new SqlFormatService();
        _ = fmtSvc.Format(new FormatSqlArgs("select 1;\nupdate dbo.t set a = 1 where id = 1;\ndelete from dbo.t where id = 1;", Dialect: Providers.SqlServer));

        static void CheckLinearRatio(SqlFormatService svc, string label, Func<int, string> generator, int nSmall, int nLarge, Action<bool, string> chk)
        {
            var smallSql = generator(nSmall);
            var largeSql = generator(nLarge);
            // Warm up on a tiny copy of this exact shape so JIT noise doesn't skew wall-clock sanity check.
            _ = svc.Format(new FormatSqlArgs(generator(32), Dialect: Providers.SqlServer));

            // Use deterministic work-unit scaling (immune to OS/CI scheduler contention under offline-stress)
            // paired with a generous wall-clock sanity bound to catch uncounted parser stalls.
            var swSmall = Stopwatch.StartNew();
            var rSmall = svc.Format(new FormatSqlArgs(smallSql, Dialect: Providers.SqlServer));
            swSmall.Stop();
            var workSmall = SqlFormatMetrics.CurrentWorkUnits;

            var swLarge = Stopwatch.StartNew();
            var rLarge = svc.Format(new FormatSqlArgs(largeSql, Dialect: Providers.SqlServer));
            swLarge.Stop();
            var workLarge = SqlFormatMetrics.CurrentWorkUnits;

            var workRatio = (double)workLarge / Math.Max(workSmall, 1);
            chk(!rSmall.Aborted && rSmall.Report.Verified && rSmall.Report.Idempotent
                && !rLarge.Aborted && rLarge.Report.Verified && rLarge.Report.Idempotent
                && workRatio < 6.0
                && swLarge.ElapsedMilliseconds < 15_000,
                $"Scaling ({label}): 4N/N work ratio={workRatio:F2}x < 6.0 ({nSmall} stmts {workSmall:N0}u/{swSmall.ElapsedMilliseconds}ms -> {nLarge} stmts [{largeSql.Length:N0} chars] {workLarge:N0}u/{swLarge.ElapsedMilliseconds}ms)");
        }

        CheckLinearRatio(
            fmtSvc,
            "select n;",
            count =>
            {
                var sb = new StringBuilder(count * 16);
                for (var i = 0; i < count; i++) sb.Append("select ").Append(i).Append(";\n");
                return sb.ToString();
            },
            nSmall: 3_000,
            nLarge: 12_000,
            check);

        CheckLinearRatio(
            fmtSvc,
            "UPDATE batch",
            count =>
            {
                var sb = new StringBuilder(count * 44);
                for (var i = 0; i < count; i++) sb.Append("update dbo.t set a = ").Append(i).Append(" where id = ").Append(i).Append(";\n");
                return sb.ToString();
            },
            nSmall: 2_500,
            nLarge: 10_000,
            check);

        CheckLinearRatio(
            fmtSvc,
            "DELETE batch",
            count =>
            {
                var sb = new StringBuilder(count * 36);
                for (var i = 0; i < count; i++) sb.Append("delete from dbo.t where id = ").Append(i).Append(";\n");
                return sb.ToString();
            },
            nSmall: 2_500,
            nLarge: 10_000,
            check);
    }

    private static void Round1AdversarialRegressionChecks(SqlFormatService service, Action<bool, string> check)
    {
        // C1: Required semicolons before THROW and WITH after IF/WHILE (including removeRedundant and semicolonWith: never)
        var c1a = Fmt(service, "IF @@TRANCOUNT > 0 ROLLBACK TRAN;\nTHROW;", options: new { semicolons = "onlyWhereRequired" });
        check(!c1a.Aborted && c1a.Report.Verified && c1a.Report.Idempotent
            && c1a.FormattedSql.Contains("ROLLBACK TRANSACTION;", StringComparison.Ordinal),
            $"C1a: Keeps required `;` on IF leaf before THROW under onlyWhereRequired: {c1a.FormattedSql}");

        var c1b = Fmt(service, "IF @x = 1 BEGIN SET @y = 1 END;\nTHROW;",
            options: new { forceBeginEnd = "removeRedundant", semicolons = "onlyWhereRequired" },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true });
        check(!c1b.Aborted && c1b.Report.Verified && c1b.Report.Idempotent
            && !c1b.FormattedSql.Contains("BEGIN", StringComparison.Ordinal)
            && c1b.FormattedSql.Contains("SET @y = 1;", StringComparison.Ordinal),
            $"C1b: Preserves required `;` before THROW when forceBeginEnd: removeRedundant unwraps block: {c1b.FormattedSql}");

        var c1bNormOff = Fmt(service, "IF @x = 1 BEGIN SET @y = 1 END;\nTHROW;",
            options: new { forceBeginEnd = "removeRedundant" },
            enabledClasses: new { layout = true, casing = true, normalize = false, rewrite = true });
        check(!c1bNormOff.Aborted && c1bNormOff.Report.Verified && c1bNormOff.Report.Idempotent
            && c1bNormOff.FormattedSql.Contains("SET @y = 1;", StringComparison.Ordinal),
            $"C1b/H9: removeRedundant semicolon transfer verifies cleanly with Normalize OFF: {c1bNormOff.AbortReason ?? c1bNormOff.FormattedSql}");

        var c1c = Fmt(service, "IF @x = 1 SET @y = 1;\nWITH c AS (SELECT 1 AS a) SELECT a FROM c;",
            options: new { semicolons = "onlyWhereRequired", semicolonWith = "never" });
        check(!c1c.Aborted && c1c.Report.Verified && c1c.Report.Idempotent
            && c1c.FormattedSql.Contains("SET @y = 1;", StringComparison.Ordinal)
            && !c1c.FormattedSql.Contains(";WITH", StringComparison.Ordinal),
            $"C1c: Keeps required `;` on IF leaf before WITH when semicolonWith: never: {c1c.FormattedSql}");

        // C2: Double-negation unary minus never compacts into `--` comment
        var c2 = Fmt(service, "SELECT - -1, - -@x, b FROM dbo.Orders;", options: new { opSpacing = "compact", colLayout = "inline" });
        check(!c2.Aborted && c2.Report.Verified && c2.Report.Idempotent
            && !c2.FormattedSql.Contains("--", StringComparison.Ordinal)
            && c2.FormattedSql.Contains("- -1", StringComparison.Ordinal)
            && c2.FormattedSql.Contains("- -@x", StringComparison.Ordinal),
            $"C2: Double unary minus preserves space to avoid `--` comment: {c2.FormattedSql}");

        // C3: autoGenAliases rewrites `Orders.*`, `dbo.Orders.Id`, and avoids breaking `UPDATE dbo.Orders ... FROM dbo.Orders`
        var c3a = Fmt(service, "SELECT Orders.*, dbo.Orders.Id FROM dbo.Orders;",
            options: new { autoGenAliases = "firstLetter" },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true },
            catalog: CiCatalog);
        check(!c3a.Aborted && c3a.Report.Verified && c3a.Report.Idempotent
            && c3a.FormattedSql.Contains("o.*,", StringComparison.Ordinal)
            && c3a.FormattedSql.Contains("o.Id", StringComparison.Ordinal)
            && c3a.FormattedSql.Contains("FROM dbo.Orders o;", StringComparison.Ordinal),
            $"C3a: autoGenAliases rewrites Orders.* and dbo.Orders.Id to o.* and o.Id: {c3a.FormattedSql}");

        var c3b = Fmt(service, "UPDATE dbo.Orders SET Status = 'Closed' FROM dbo.Orders WHERE Orders.Id = 1;",
            options: new { autoGenAliases = "firstLetter" },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true },
            catalog: CiCatalog);
        check(!c3b.Aborted && c3b.Report.Verified && c3b.Report.Idempotent
            && c3b.FormattedSql.Contains("UPDATE dbo.Orders", StringComparison.Ordinal)
            && c3b.FormattedSql.Contains("FROM dbo.Orders", StringComparison.Ordinal)
            && !c3b.FormattedSql.Contains("FROM dbo.Orders o", StringComparison.Ordinal),
            $"C3b: autoGenAliases does not orphan unaliased UPDATE target matching FROM table: {c3b.FormattedSql}");

        // C4: Omitted intermediate schema segments preserved verbatim (`MyDb..Orders`, `LinkedSrv...Customers`)
        var c4 = Fmt(service, "SELECT * FROM MyDb..Orders JOIN LinkedSrv...Customers ON 1 = 1;");
        check(!c4.Aborted && c4.Report.Verified && c4.Report.Idempotent
            && c4.FormattedSql.Contains("MyDb..Orders", StringComparison.Ordinal)
            && c4.FormattedSql.Contains("LinkedSrv...Customers", StringComparison.Ordinal),
            $"C4: Preserves MyDb..Orders and LinkedSrv...Customers verbatim: {c4.FormattedSql}");

        // C6: Complex T-SQL clauses never dropped or duplicated
        var c6Win = Fmt(service, "SELECT SUM(Total) OVER w FROM dbo.Orders WINDOW w AS (PARTITION BY CustomerId ORDER BY Id);");
        check(!c6Win.Aborted && c6Win.Report.Verified && c6Win.Report.Idempotent
            && c6Win.FormattedSql.Contains("WINDOW w AS (PARTITION BY CustomerId ORDER BY Id);", StringComparison.Ordinal)
            && !c6Win.FormattedSql.Contains("w AS w AS", StringComparison.Ordinal),
            $"C6a: WINDOW clause formats without duplicating `w AS`: {c6Win.AbortReason ?? c6Win.FormattedSql}");

        var c6WinRiver = Fmt(service, "SELECT SUM(Total) OVER w FROM dbo.Orders WINDOW w AS (PARTITION BY CustomerId ORDER BY Id);",
            options: new { clauseAlign = "river" });
        check(!c6WinRiver.Aborted && c6WinRiver.Report.Verified && c6WinRiver.Report.Idempotent
            && c6WinRiver.FormattedSql.Contains("WINDOW w AS (PARTITION BY CustomerId ORDER BY Id);", StringComparison.Ordinal),
            $"C6a-River: WINDOW clause is preserved under River layout: {c6WinRiver.FormattedSql}");

        var c6Xml = Fmt(service, "WITH XMLNAMESPACES ('urn:x' AS ns), c AS (SELECT 1 AS a) SELECT a FROM c;");
        check(!c6Xml.Aborted && c6Xml.Report.Verified && c6Xml.Report.Idempotent
            && c6Xml.FormattedSql.Contains("XMLNAMESPACES('urn:x' AS ns)", StringComparison.Ordinal),
            $"C6b: WITH XMLNAMESPACES preserved alongside CTE: {c6Xml.FormattedSql}");

        var c6Fn = Fmt(service, "SELECT STRING_AGG(Name, ',') WITHIN GROUP (ORDER BY Id), FIRST_VALUE(Name) IGNORE NULLS OVER (ORDER BY Id), UPPER(Name) COLLATE Latin1_General_CS_AS FROM dbo.Customers;");
        check(!c6Fn.Aborted && c6Fn.Report.Verified && c6Fn.Report.Idempotent
            && c6Fn.FormattedSql.Contains("WITHIN GROUP (ORDER BY Id)", StringComparison.Ordinal)
            && c6Fn.FormattedSql.Contains("IGNORE NULLS OVER (ORDER BY Id)", StringComparison.Ordinal)
            && c6Fn.FormattedSql.Contains("COLLATE Latin1_General_CS_AS", StringComparison.Ordinal),
            $"C6c: FunctionCall preserves WITHIN GROUP, IGNORE NULLS OVER, and COLLATE: {c6Fn.FormattedSql}");

        var c6Proc = Fmt(service, "CREATE PROC dbo.P;2 (@a INT NOT NULL, @b INT OUT) WITH RECOMPILE, EXECUTE AS CALLER FOR REPLICATION AS SELECT @a, @b;",
            options: new { tsqlSynExec = "exec", tsqlSynProc = "procedure" });
        check(!c6Proc.Aborted && c6Proc.Report.Verified && c6Proc.Report.Idempotent
            && c6Proc.FormattedSql.Contains("CREATE PROCEDURE dbo.P;2 (", StringComparison.Ordinal)
            && c6Proc.FormattedSql.Contains("@a int NOT NULL,", StringComparison.Ordinal)
            && c6Proc.FormattedSql.Contains("@b int OUT", StringComparison.Ordinal)
            && c6Proc.FormattedSql.Contains("WITH RECOMPILE, EXECUTE AS CALLER FOR REPLICATION", StringComparison.Ordinal),
            $"C6d/M1: CREATE PROC preserves ;2, parens, NOT NULL, OUT, WITH RECOMPILE, EXECUTE AS CALLER, FOR REPLICATION: {c6Proc.FormattedSql}");

        var c6Tbl = Fmt(service, "CREATE TABLE dbo.T (Id INT PRIMARY KEY, Total AS (Price * Qty) PERSISTED NOT NULL, INDEX IX_T (Id)) ON [PRIMARY] WITH (DATA_COMPRESSION = PAGE);");
        check(!c6Tbl.Aborted && c6Tbl.Report.Verified && c6Tbl.Report.Idempotent
            && c6Tbl.FormattedSql.Contains("PERSISTED NOT NULL", StringComparison.Ordinal)
            && c6Tbl.FormattedSql.Contains("INDEX IX_T(Id)", StringComparison.Ordinal)
            && c6Tbl.FormattedSql.Contains("ON [PRIMARY] WITH (DATA_COMPRESSION = PAGE)", StringComparison.Ordinal),
            $"C6e: CREATE TABLE preserves computed PERSISTED, inline INDEX, ON [PRIMARY], and WITH options: {c6Tbl.FormattedSql}");

        var c6Exec = Fmt(service, "EXEC dbo.P @a = 1 WITH RECOMPILE;\nEXEC ('SELECT 1') AT LinkedSrv;");
        check(!c6Exec.Aborted && c6Exec.Report.Verified && c6Exec.Report.Idempotent
            && c6Exec.FormattedSql.Contains("WITH RECOMPILE;", StringComparison.Ordinal)
            && c6Exec.FormattedSql.Contains("AT LinkedSrv;", StringComparison.Ordinal),
            $"C6f: EXEC preserves WITH RECOMPILE and AT LinkedSrv: {c6Exec.FormattedSql}");

        var c6Misc = Fmt(service, """
            MERGE TOP (5) INTO dbo.T AS t USING dbo.S AS s ON t.Id = s.Id WHEN NOT MATCHED THEN INSERT (Id) VALUES (s.Id) OUTPUT INSERTED.Id INTO @Out;
            UPDATE dbo.T SET @x = Col = 1 OUTPUT INSERTED.Id INTO @Out WHERE Id = 1;
            SELECT Id FROM dbo.T FOR SYSTEM_TIME AS OF '2026-01-01' AS t TABLESAMPLE (10 PERCENT) WHERE Id = SOME (SELECT Id FROM dbo.S) ORDER BY Id OFFSET 1 ROW FETCH FIRST 5 ROW ONLY;
            """);
        check(!c6Misc.Aborted && c6Misc.Report.Verified && c6Misc.Report.Idempotent
            && c6Misc.FormattedSql.Contains("MERGE TOP (5) INTO", StringComparison.Ordinal)
            && !c6Misc.FormattedSql.Contains("BY TARGET", StringComparison.Ordinal)
            && c6Misc.FormattedSql.Contains("OUTPUT INSERTED.Id INTO @Out;", StringComparison.Ordinal)
            && c6Misc.FormattedSql.Contains("@x = Col = 1", StringComparison.Ordinal)
            && c6Misc.FormattedSql.Contains("FOR SYSTEM_TIME AS OF '2026-01-01'", StringComparison.Ordinal)
            && c6Misc.FormattedSql.Contains("TABLESAMPLE (10 PERCENT)", StringComparison.Ordinal)
            && c6Misc.FormattedSql.Contains("= SOME (", StringComparison.Ordinal)
            && c6Misc.FormattedSql.Contains("OFFSET 1 ROW FETCH FIRST 5 ROW ONLY;", StringComparison.Ordinal),
            $"C6g: Preserves MERGE TOP/OUTPUT INTO/NOT MATCHED, UPDATE compound SET, FOR SYSTEM_TIME, TABLESAMPLE, SOME, OFFSET ROW/FIRST: {c6Misc.AbortReason ?? c6Misc.FormattedSql}");

        // H1: Speculative TryFormatShortSelectInline rollback + River UPDATE/DELETE WHERE with anchor
        var h1Short = Fmt(service, "SELECT a, b, c, d, e FROM dbo.VeryLongTableNameForTestingInlineAbort WHERE a != 1 AND b != 2 AND c != 3;",
            options: new { shortStatementInline = "inlineIfFits", shortStatementMaxChars = 40 });
        check(!h1Short.Aborted && h1Short.Report.Verified && h1Short.Report.Idempotent
            && h1Short.FormattedSql.Contains("a <> 1", StringComparison.Ordinal),
            $"H1a: Aborted TryFormatShortSelectInline rolls back DeclaredEdits cleanly: {h1Short.AbortReason}");

        var h1RiverDml = Fmt(service, "UPDATE dbo.Orders SET Status = 'Closed' OUTPUT INSERTED.Id INTO @Out WHERE Total > 10 AND Status != 'Closed';",
            options: new { clauseAlign = "river", whereAnchor = "1=1", whereAnchorScope = "allDml" },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true });
        check(!h1RiverDml.Aborted && h1RiverDml.Report.Verified && h1RiverDml.Report.Idempotent
            && h1RiverDml.FormattedSql.Contains("OUTPUT INSERTED.Id INTO @Out", StringComparison.Ordinal)
            && h1RiverDml.FormattedSql.Contains("WHERE 1 = 1", StringComparison.Ordinal),
            $"H1b/C6: River UPDATE preserves OUTPUT INTO and anchored WHERE cleanly: {h1RiverDml.AbortReason ?? h1RiverDml.FormattedSql}");

        // H2: Interior comments inside CASE, OVER, WHERE/AND, and multiple stray line comments never fuse
        var h2 = Fmt(service, """
            SELECT
                CASE
                    -- high tier
                    WHEN Total > 100 THEN 'H' -- big
                    -- default tier
                    ELSE 'L'
                END AS Tier,
                ROW_NUMBER() OVER (
                    -- group by customer
                    PARTITION BY CustomerId
                    -- newest first
                    ORDER BY Id DESC
                ) AS rn
            FROM dbo.Orders
            WHERE Total > 0 -- positive
                -- active only
                AND Status = 'Open';
            """);
        check(!h2.Aborted && h2.Report.Verified && h2.Report.Idempotent
            && h2.FormattedSql.Contains("-- high tier", StringComparison.Ordinal)
            && h2.FormattedSql.Contains("-- group by customer", StringComparison.Ordinal)
            && h2.FormattedSql.Contains("-- active only", StringComparison.Ordinal)
            && !h2.FormattedSql.Contains("-- positive -- active", StringComparison.Ordinal),
            $"H2: Preserves interior comments across CASE, OVER, WHERE/AND without fusing line comments: {h2.AbortReason ?? h2.FormattedSql}");

        // H3: sqlBrackets: strip + identCase: lower is 2nd-pass idempotent on mixed-case quoted identifiers
        var h3 = Fmt(service, "SELECT [CustomerId], [customerid] FROM dbo.Orders;",
            options: new { sqlBrackets = "strip", identCase = "lower" },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true },
            catalog: CiCatalog);
        check(!h3.Aborted && h3.Report.Verified && h3.Report.Idempotent
            && h3.FormattedSql.Contains("[CustomerId],", StringComparison.Ordinal)
            && h3.FormattedSql.Contains("customerid", StringComparison.Ordinal),
            $"H3: sqlBrackets: strip + identCase: lower preserves [CustomerId] for idempotence while stripping [customerid]: {h3.AbortReason ?? h3.FormattedSql}");

        // H4: colAliasStyle coalesces inner edits cleanly
        var h4 = Fmt(service, "SELECT [Amount] AS TotalAmt, CASE WHEN a != 1 THEN 1 ELSE 0 END AS Flag FROM dbo.Orders;",
            options: new { colAliasStyle = "equalsLeft", sqlBrackets = "strip", inequalityOp = "<>" });
        check(!h4.Aborted && h4.Report.Verified && h4.Report.Idempotent
            && h4.FormattedSql.Contains("TotalAmt = Amount,", StringComparison.Ordinal)
            && h4.FormattedSql.Contains("Flag = CASE WHEN a <> 1 THEN 1 ELSE 0 END", StringComparison.Ordinal),
            $"H4: colAliasStyle coalesces inner sqlBrackets and inequalityOp edits cleanly: {h4.AbortReason ?? h4.FormattedSql}");

        // H5: Casing OFF preserves original lowercase keywords across DML, TRY/CATCH, DDL, MERGE, removeExisting
        var h5 = Fmt(service, """
            begin try
                insert into dbo.t (a) values (1);
                merge into dbo.t as t using dbo.s as s on t.id = s.id when matched then delete;
                select a from dbo.t where 1 = 1 and a = 1 and b = 2;
            end try
            begin catch
                select 1;
            end catch;
            """,
            options: new { whereAnchor = "removeExisting" },
            enabledClasses: new { layout = true, casing = false, normalize = false, rewrite = true });
        check(!h5.Aborted && h5.Report.Verified && h5.Report.Idempotent
            && h5.FormattedSql.Contains("begin try", StringComparison.Ordinal)
            && h5.FormattedSql.Contains("end catch;", StringComparison.Ordinal)
            && h5.FormattedSql.Contains("insert into", StringComparison.Ordinal)
            && h5.FormattedSql.Contains("merge into", StringComparison.Ordinal)
            && h5.FormattedSql.Contains("when matched then", StringComparison.Ordinal)
            && !h5.FormattedSql.Contains("BEGIN TRY", StringComparison.Ordinal)
            && !h5.FormattedSql.Contains("AND", StringComparison.Ordinal),
            $"H5/H9: Casing OFF + Normalize OFF preserves lowercase keywords and END CATCH; cleanly: {h5.AbortReason ?? h5.FormattedSql}");

        // H6: OPENJSON(...) AS j and FROM dbo.Orders (NOLOCK) AS o with nolockWith: addWith
        var h6 = Fmt(service, "SELECT j.k FROM OPENJSON(@json) AS j JOIN dbo.Orders (NOLOCK) AS o ON o.Id = j.k;",
            options: new { nolockWith = "addWith", tableAliasAs = "preserve" });
        check(!h6.Aborted && h6.Report.Verified && h6.Report.Idempotent
            && h6.FormattedSql.Contains("OPENJSON(@json) AS j", StringComparison.Ordinal)
            && h6.FormattedSql.Contains("JOIN dbo.Orders AS o WITH (NOLOCK)", StringComparison.Ordinal),
            $"H6: OPENJSON AS j and FROM tbl (NOLOCK) AS o normalize and verify cleanly: {h6.AbortReason ?? h6.FormattedSql}");

        // H7: Table hint preserves index/column identifier casing inside WITH (INDEX(...))
        var h7 = Fmt(service, "SELECT Id FROM dbo.Orders WITH (INDEX(IX_Orders_CustomerId), nolock);");
        check(!h7.Aborted && h7.Report.Verified && h7.Report.Idempotent
            && h7.FormattedSql.Contains("INDEX(IX_Orders_CustomerId)", StringComparison.Ordinal)
            && h7.FormattedSql.Contains("NOLOCK", StringComparison.Ordinal),
            $"H7: FormatTableHints preserves IX_Orders_CustomerId casing while casing NOLOCK: {h7.FormattedSql}");

        // M2: Unaliased row breaks alignAs; alignTrailComments preserves gap; DECLARE applies varCase & multiline RHS guard
        var m2Align = Fmt(service, "SELECT a AS One, b, long_col_name AS Two FROM dbo.Orders;",
            options: new { alignAs = true, colLayout = "alwaysBreak" });
        check(!m2Align.Aborted && m2Align.Report.Verified && m2Align.Report.Idempotent
            && m2Align.FormattedSql.Contains("a AS One,\n    b,\n    long_col_name AS Two", StringComparison.Ordinal),
            $"M2a: Unaliased row breaks alignAs group without adding blank line: {m2Align.FormattedSql}");

        var m2Decl = Fmt(service, "DECLARE @A INT = 1, @LongVar NVARCHAR(10) = 'x\ny';",
            options: new { varCase = "lower", alignEquals = true });
        check(!m2Decl.Aborted && m2Decl.Report.Verified && m2Decl.Report.Idempotent
            && m2Decl.FormattedSql.Contains("@a int", StringComparison.Ordinal)
            && m2Decl.FormattedSql.Contains("@longvar nvarchar(10)", StringComparison.Ordinal),
            $"M2b: DECLARE applies varCase and guards multiline RHS cleanly: {m2Decl.AbortReason ?? m2Decl.FormattedSql}");

        // M3: IN (...) with block comment under fill and leading comma preserves block comment
        var m3 = Fmt(service, "SELECT Id FROM dbo.Orders WHERE Id IN (1 /* a */, 2, 3);",
            options: new { inListLayout = "fill", commaPos = "leading" });
        check(!m3.Aborted && m3.Report.Verified && m3.Report.Idempotent
            && m3.FormattedSql.Contains("/* a */", StringComparison.Ordinal),
            $"M3: IN list under fill + leading comma preserves interior block comments: {m3.AbortReason ?? m3.FormattedSql}");

        // M4: Deep 5,000-term AND chain formats cleanly without stack overflow
        var deepSb = new StringBuilder(60_000);
        deepSb.Append("SELECT 1 FROM dbo.Orders WHERE c0 = 1");
        for (var i = 1; i < 5_000; i++) deepSb.Append($" AND c{i} = 1");
        deepSb.Append(';');
        var m4 = Fmt(service, deepSb.ToString(), options: new { andBreakPolicy = "inline" });
        check(!m4.Aborted && m4.Report.Verified && m4.Report.Idempotent,
            $"M4: 5,000-term AND chain formats cleanly without stack overflow: {m4.AbortReason}");

        // M5: parseFailurePolicy: skipStatement does not split inside BEGIN...END blocks
        var m5 = Fmt(service, "BEGIN SELECT 1; SELECT 2; END;\nSELECT FROM ???;",
            behavior: new { parseFailurePolicy = "skipStatement", insertFinalNewline = false });
        check(!m5.Aborted && m5.Report.Verified && m5.Report.Idempotent
            && m5.FormattedSql.Contains("BEGIN\n    SELECT 1;", StringComparison.Ordinal)
            && m5.FormattedSql.Contains("SELECT FROM ???;", StringComparison.Ordinal),
            $"M5: skipStatement keeps BEGIN...END block intact when sibling statement fails parse: {m5.AbortReason ?? m5.FormattedSql}");

        // M6: Legacy-hint SchemaObjectFunctionTableReference participates in scope, default schema, and autoGenAliases
        var m6 = Fmt(service, "SELECT Id FROM Orders (NOLOCK);",
            options: new { qualifyDefaultSchema = "connectionDefault", autoGenAliases = "firstLetter", qualifyColumns = "qualify", qualifySingleTableExempt = false, nolockWith = "addWith" },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true },
            catalog: CiCatalog);
        check(!m6.Aborted && m6.Report.Verified && m6.Report.Idempotent
            && m6.FormattedSql.Contains("o.Id", StringComparison.Ordinal)
            && m6.FormattedSql.Contains("FROM dbo.Orders o WITH (NOLOCK);", StringComparison.Ordinal),
            $"M6: Legacy-hint FROM Orders (NOLOCK) shares scope, schema qualification, and autoGenAliases: {m6.AbortReason ?? m6.FormattedSql}");

        // L1-L4: inline IN list, GO 5.0 + nested comment on GO, concat chain, fmt: off=whereAnchor conflict suppression
        var l1 = Fmt(service, "SELECT Id FROM dbo.Orders WHERE Id IN (1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15);",
            options: new { inListLayout = "inline", maxLineWidth = 40 });
        check(!l1.Aborted && l1.Report.Verified && l1.Report.Idempotent
            && l1.FormattedSql.Contains("IN (1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15);", StringComparison.Ordinal),
            $"L1: inListLayout: inline stays flat even over maxLineWidth: {l1.FormattedSql}");

        var l2 = Fmt(service, "SELECT 1;\ngo /* a /* b */ */\nSELECT 2;",
            options: new { goCase = "upper", nestedBlockComments = "flatten" });
        check(!l2.Aborted && l2.Report.Verified && l2.Report.Idempotent
            && l2.FormattedSql.Contains("GO  /* a  b  */", StringComparison.Ordinal),
            $"L2: GO trailing nested block comment flattens cleanly: {l2.FormattedSql}");

        var l3 = Fmt(service, "SELECT 'a' + 'b' + 'c' FROM dbo.Orders;",
            options: new { opSpacing = "spaced", opSpacingConcat = "compact" });
        check(!l3.Aborted && l3.Report.Verified && l3.Report.Idempotent
            && l3.FormattedSql.Contains("'a'+'b'+'c'", StringComparison.Ordinal),
            $"L3: opSpacingConcat applies to entire string concat chain: {l3.FormattedSql}");

        var l4 = Fmt(service, "-- fmt: off=whereAnchor\nSELECT a FROM dbo.Orders WHERE a = 1 AND b = 2;",
            options: new { whereAnchor = "1=1", boolPos = "after" },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true });
        check(!l4.Aborted && l4.Report.Verified && l4.Report.Idempotent
            && !l4.Report.Conflicts.Any(c => c.Rule == "whereAnchor"),
            "L4: -- fmt: off=whereAnchor suppresses whereAnchor + boolPos: after conflict notice");
    }

    private static void Round2AdversarialRegressionChecks(SqlFormatService service, Action<bool, string> check)
    {
        // C1: FunctionCall with WITHIN GROUP OVER, TRIM(... FROM ...), JSON_OBJECT, JSON_ARRAYAGG
        var c1a = Fmt(service, "SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY Amount) OVER (PARTITION BY CustomerId) FROM dbo.Orders;");
        check(!c1a.Aborted && c1a.Report.Verified && c1a.Report.Idempotent
            && c1a.FormattedSql.Contains("WITHIN GROUP (ORDER BY Amount) OVER (PARTITION BY CustomerId)", StringComparison.Ordinal),
            $"R2-C1a: PERCENTILE_CONT WITHIN GROUP OVER preserved cleanly: {c1a.AbortReason ?? c1a.FormattedSql}");

        var c1b = Fmt(service, "SELECT TRIM(LEADING ' ' FROM Name), TRIM(' ' FROM Name), JSON_OBJECT('id': Id, 'name': Name ABSENT ON NULL), JSON_ARRAYAGG(Name ORDER BY Id NULL ON NULL) FROM dbo.Customers;");
        check(!c1b.Aborted && c1b.Report.Verified && c1b.Report.Idempotent
            && c1b.FormattedSql.Contains("TRIM(LEADING ' ' FROM Name)", StringComparison.Ordinal)
            && c1b.FormattedSql.Contains("TRIM(' ' FROM Name)", StringComparison.Ordinal)
            && c1b.FormattedSql.Contains("JSON_OBJECT(", StringComparison.Ordinal)
            && c1b.FormattedSql.Contains("JSON_ARRAYAGG(", StringComparison.Ordinal),
            $"R2-C1b: TRIM(... FROM ...), JSON_OBJECT, and JSON_ARRAYAGG preserved cleanly: {c1b.AbortReason ?? c1b.FormattedSql}");

        // C2: PrimaryExpression.Collation, SET cursor/method, GROUP BY ALL / WITH ROLLUP / WITH CUBE, ORDER BY ALL, SELECT INTO ... ON
        var c2Collate = Fmt(service, "SELECT Name COLLATE Latin1_General_CS_AS, @x COLLATE DATABASE_DEFAULT FROM dbo.Customers;");
        check(!c2Collate.Aborted && c2Collate.Report.Verified && c2Collate.Report.Idempotent
            && c2Collate.FormattedSql.Contains("Name COLLATE Latin1_General_CS_AS", StringComparison.Ordinal)
            && c2Collate.FormattedSql.Contains("@x COLLATE DATABASE_DEFAULT", StringComparison.Ordinal),
            $"R2-C2a: PrimaryExpression COLLATE preserved cleanly: {c2Collate.AbortReason ?? c2Collate.FormattedSql}");

        var c2Set = Fmt(service, "SET @cur = CURSOR LOCAL FAST_FORWARD FOR SELECT Id FROM dbo.Orders;\nSET @xml.modify('delete /root/item[1]');");
        check(!c2Set.Aborted && c2Set.Report.Verified && c2Set.Report.Idempotent
            && c2Set.FormattedSql.Contains("CURSOR LOCAL FAST_FORWARD FOR", StringComparison.Ordinal)
            && c2Set.FormattedSql.Contains("@xml.modify('delete /root/item[1]')", StringComparison.Ordinal),
            $"R2-C2b: SET @cur = CURSOR and SET @xml.modify(...) preserved cleanly: {c2Set.AbortReason ?? c2Set.FormattedSql}");

        var c2GroupOrderInto = Fmt(service, """
            SELECT Region, COUNT(*) AS Cnt
            INTO dbo.RegionSummary ON [PRIMARY]
            FROM dbo.Customers
            GROUP BY ALL Region WITH ROLLUP
            ORDER BY ALL DESC;
            """);
        check(!c2GroupOrderInto.Aborted && c2GroupOrderInto.Report.Verified && c2GroupOrderInto.Report.Idempotent
            && c2GroupOrderInto.FormattedSql.Contains("INTO dbo.RegionSummary ON [PRIMARY]", StringComparison.Ordinal)
            && c2GroupOrderInto.FormattedSql.Contains("GROUP BY ALL", StringComparison.Ordinal)
            && c2GroupOrderInto.FormattedSql.Contains("WITH ROLLUP", StringComparison.Ordinal)
            && c2GroupOrderInto.FormattedSql.Contains("ORDER BY ALL DESC", StringComparison.Ordinal),
            $"R2-C2c: INTO ... ON, GROUP BY ALL ... WITH ROLLUP, ORDER BY ALL DESC preserved in Left mode: {c2GroupOrderInto.AbortReason ?? c2GroupOrderInto.FormattedSql}");

        var c2River = Fmt(service, """
            SELECT Region, COUNT(*) AS Cnt
            INTO dbo.RegionSummary ON [PRIMARY]
            FROM dbo.Customers
            GROUP BY ALL Region WITH CUBE
            ORDER BY ALL ASC;
            """, options: new { clauseAlign = "river" });
        check(!c2River.Aborted && c2River.Report.Verified && c2River.Report.Idempotent
            && c2River.FormattedSql.Contains("dbo.RegionSummary ON [PRIMARY]", StringComparison.Ordinal)
            && c2River.FormattedSql.Contains("WITH CUBE", StringComparison.Ordinal)
            && c2River.FormattedSql.Contains("ALL ASC", StringComparison.Ordinal),
            $"R2-C2d: INTO ... ON, GROUP BY ALL ... WITH CUBE, ORDER BY ALL preserved in River mode: {c2River.AbortReason ?? c2River.FormattedSql}");

        // C3: colAliasStyle with interior block comment + comment normalization inside coalesced span
        var c3 = Fmt(service, "SELECT a /* note */ AS b, c /* outer /* inner */ */ AS d FROM dbo.Orders;",
            options: new { colAliasStyle = "equalsLeft", nestedBlockComments = "flatten" });
        check(!c3.Aborted && c3.Report.Verified && c3.Report.Idempotent
            && c3.FormattedSql.Contains("b = a", StringComparison.Ordinal)
            && c3.FormattedSql.Contains("/* note */", StringComparison.Ordinal)
            && c3.FormattedSql.Contains("/* outer  inner  */", StringComparison.Ordinal),
            $"R2-C3: colAliasStyle preserves interior comment and nested comment normalization edits: {c3.AbortReason ?? c3.FormattedSql}");

        // C4: Trailing comment on FROM/JOIN + statement end comment + stray comments stay idempotent across passes
        var c4 = Fmt(service, """
            SELECT a, b
            FROM dbo.Orders o -- main table
            JOIN dbo.Customers c ON c.Id = o.CustomerId; -- end of stmt

            SELECT 2;
            """);
        check(!c4.Aborted && c4.Report.Verified && c4.Report.Idempotent
            && c4.FormattedSql.Contains("FROM dbo.Orders o  -- main table", StringComparison.Ordinal)
            && c4.FormattedSql.Contains(";  -- end of stmt", StringComparison.Ordinal),
            $"R2-C4: FROM/JOIN and statement trailing comments stay attached and idempotent: {c4.AbortReason ?? c4.FormattedSql}");

        // C5: BEGIN ... END ; and BEGIN TRY ... END CATCH ; with whitespace/comment before semicolon
        var c5a = Fmt(service, "IF @x = 1 BEGIN SELECT 1; END /* done */ ;");
        check(!c5a.Aborted && c5a.Report.Verified && c5a.Report.Idempotent
            && c5a.FormattedSql.Contains("END", StringComparison.Ordinal)
            && c5a.FormattedSql.Contains("/* done */", StringComparison.Ordinal),
            $"R2-C5a: BEGIN ... END /* done */ ; does not drop END keyword: {c5a.AbortReason ?? c5a.FormattedSql}");

        var c5b = Fmt(service, "IF @x = 1 BEGIN SELECT 1; END ;",
            options: new { forceBeginEnd = "removeRedundant" },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true });
        check(!c5b.Aborted && c5b.Report.Verified && c5b.Report.Idempotent
            && !c5b.FormattedSql.Contains("BEGIN", StringComparison.Ordinal)
            && !c5b.FormattedSql.Contains("END", StringComparison.Ordinal),
            $"R2-C5b: forceBeginEnd: removeRedundant handles whitespace before `;` after END cleanly: {c5b.AbortReason ?? c5b.FormattedSql}");

        var c5c = Fmt(service, "BEGIN TRY SELECT 1; END TRY BEGIN CATCH SELECT 2; END CATCH ;",
            options: new { semicolons = "preserve" });
        check(!c5c.Aborted && c5c.Report.Verified && c5c.Report.Idempotent
            && c5c.FormattedSql.Contains("END CATCH;", StringComparison.Ordinal),
            $"R2-C5c: TRY...CATCH handles whitespace before `;` after END CATCH cleanly: {c5c.AbortReason ?? c5c.FormattedSql}");

        // C6: MERGE INTO dbo.Orders AS o with autoGenAliases never emits duplicate alias
        var c6 = Fmt(service, "MERGE INTO dbo.Orders AS o USING dbo.OrderNotes AS n ON o.Id = n.OrderId WHEN MATCHED THEN DELETE;",
            options: new { autoGenAliases = "initials", tableAliasAs = "omit" },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true },
            catalog: CiCatalog);
        check(!c6.Aborted && c6.Report.Verified && c6.Report.Idempotent
            && c6.FormattedSql.Contains("MERGE INTO dbo.Orders o", StringComparison.Ordinal)
            && !c6.FormattedSql.Contains("dbo.Orders o AS o", StringComparison.Ordinal)
            && !c6.FormattedSql.Contains("dbo.Orders o o", StringComparison.Ordinal),
            $"R2-C6/L2: MERGE target alias honors tableAliasAs and never duplicates under autoGenAliases: {c6.AbortReason ?? c6.FormattedSql}");

        // H1: DECLARE with alignEquals: true does not duplicate inner edits (e.g. sqlBrackets or inequalityOp)
        var h1 = Fmt(service, "DECLARE @a [int] = 1, @longVar [varchar](10) = CASE WHEN 1 != 2 THEN 'y' ELSE 'n' END;",
            options: new { alignEquals = true, sqlBrackets = "strip", inequalityOp = "<>" });
        check(!h1.Aborted && h1.Report.Verified && h1.Report.Idempotent
            && h1.FormattedSql.Contains("@a int", StringComparison.Ordinal)
            && h1.FormattedSql.Contains("1 <> 2", StringComparison.Ordinal),
            $"R2-H1: DECLARE with alignEquals formats type/value once without duplicate edits: {h1.AbortReason ?? h1.FormattedSql}");

        // H2: NormalizeSynonym preserves lowercase when already matching under Casing OFF; join hints read source tokens
        var h2 = Fmt(service, "begin transaction; select a from dbo.Orders inner hash join dbo.Customers on 1 = 1; commit transaction;",
            options: new { tsqlSynTran = "transaction" },
            enabledClasses: new { layout = true, casing = false, normalize = true, rewrite = false });
        check(!h2.Aborted && h2.Report.Verified && h2.Report.Idempotent
            && h2.FormattedSql.Contains("begin transaction;", StringComparison.Ordinal)
            && h2.FormattedSql.Contains("inner hash join", StringComparison.Ordinal)
            && !h2.FormattedSql.Contains("TRANSACTION", StringComparison.Ordinal)
            && !h2.FormattedSql.Contains("HASH", StringComparison.Ordinal),
            $"R2-H2: Casing OFF preserves matching lowercase transaction and HASH join hint: {h2.AbortReason ?? h2.FormattedSql}");

        // H3: ColumnsComplete = false (e.g. synonym or cold children) never falsely qualifies in multi-table query
        var incompleteCat = new SqlFormatCatalogMetadata(
            DefaultSchema: "dbo",
            IsCaseSensitiveOrBinary: false,
            Tables:
            [
                new SqlFormatCatalogTable("dbo", "Orders", ["Id", "CustomerId"], ColumnsComplete: true),
                new SqlFormatCatalogTable("dbo", "SynCustomers", [], ColumnsComplete: false)
            ]);
        var h3 = Fmt(service, "SELECT Id FROM dbo.Orders o JOIN dbo.SynCustomers s ON s.OrderId = o.Id;",
            options: new { qualifyColumns = "qualify" },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true },
            catalog: incompleteCat);
        check(!h3.Aborted && h3.Report.Verified && h3.Report.Idempotent
            && h3.FormattedSql.Contains("SELECT\n    Id\n", StringComparison.Ordinal)
            && !h3.FormattedSql.Contains("o.Id\n", StringComparison.Ordinal),
            $"R2-H3: Incomplete catalog table (ColumnsComplete: false) prevents unsafe column qualification: {h3.AbortReason ?? h3.FormattedSql}");

        // H4: Preserve trailing `;` on IF/WHILE ending with BEGIN...END; when Normalize OFF or semicolons: preserve, including nested WHILE
        var h4 = Fmt(service, "if @x = 1 while @y = 1 begin set @z = 1; end;",
            options: new { semicolons = "preserve" },
            enabledClasses: new { layout = true, casing = false, normalize = false, rewrite = false });
        check(!h4.Aborted && h4.Report.Verified && h4.Report.Idempotent
            && h4.FormattedSql.Contains("end;", StringComparison.Ordinal),
            $"R2-H4: Nested IF...WHILE...BEGIN...END; preserves trailing `;` when Normalize OFF: {h4.AbortReason ?? h4.FormattedSql}");

        // H5: colLayout: inlineIfFits + commentStyle: block and inListLayout: inline with block comments stay idempotent
        var h5a = Fmt(service, "SELECT\n    a, -- c1\n    b\nFROM dbo.Orders;",
            options: new { colLayout = "inlineIfFits", commentStyle = "block" });
        check(!h5a.Aborted && h5a.Report.Verified && h5a.Report.Idempotent
            && h5a.FormattedSql.Contains("a,  /* c1 */\n", StringComparison.Ordinal),
            $"R2-H5a: colLayout: inlineIfFits + commentStyle: block keeps /* c1 */ on item a and stays idempotent: {h5a.AbortReason ?? h5a.FormattedSql}");

        var h5b = Fmt(service, "SELECT Id FROM dbo.Orders WHERE Id IN (1 /* a */, 2 /* b */);",
            options: new { inListLayout = "inline" });
        check(!h5b.Aborted && h5b.Report.Verified && h5b.Report.Idempotent
            && h5b.FormattedSql.Contains("IN (1 /* a */, 2 /* b */);", StringComparison.Ordinal),
            $"R2-H5b: inListLayout: inline emits block comments inline inside parens and stays idempotent: {h5b.AbortReason ?? h5b.FormattedSql}");

        // H6: Range selection ending with `-- note\n` followed by next statement preserves trailing newline
        var h6Range = service.Format(new FormatSqlArgs(
            "select 1; -- note\nSELECT 2;",
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(1, 1, 2, 1)));
        check(!h6Range.Aborted && h6Range.Report.Verified && h6Range.Report.Idempotent
            && h6Range.FormattedSql == "SELECT 1;  -- note\nSELECT 2;",
            $"R2-H6: Range ending with `-- note\\n` before next line preserves boundary newline: {h6Range.AbortReason ?? h6Range.FormattedSql}");

        // H7: FROM dbo.Orders WITH (NOLOCK) AS o keeps hints before alias when nolockWith != addWith (e.g. preserve / Normalize OFF)
        var h7 = Fmt(service, "SELECT o.Id FROM dbo.Orders WITH (NOLOCK) AS o;",
            options: new { nolockWith = "preserve" },
            enabledClasses: new { layout = true, casing = true, normalize = false, rewrite = false });
        check(!h7.Aborted && h7.Report.Verified && h7.Report.Idempotent
            && h7.FormattedSql.Contains("FROM dbo.Orders WITH (NOLOCK) AS o;", StringComparison.Ordinal),
            $"R2-H7: Hints before alias stay in original order when Normalize OFF / nolockWith: preserve: {h7.AbortReason ?? h7.FormattedSql}");

        // M1: subqueryParenStyle: preserve and tsqlOptionClauseLayout: preserve handle comments/spaces before `(` / OPTION
        var m1 = Fmt(service, "SELECT a FROM dbo.Orders WHERE Id IN\n    (SELECT Id FROM dbo.Orders)\n    OPTION (RECOMPILE);",
            options: new { subqueryParenStyle = "preserve", tsqlOptionClauseLayout = "preserve" });
        check(!m1.Aborted && m1.Report.Verified && m1.Report.Idempotent
            && m1.FormattedSql.Contains("IN\n    (", StringComparison.Ordinal)
            && m1.FormattedSql.Contains("\nOPTION (RECOMPILE);", StringComparison.Ordinal),
            $"R2-M1: subqueryParenStyle & tsqlOptionClauseLayout preserve breaks across intervening whitespace/comments: {m1.AbortReason ?? m1.FormattedSql}");

        // M2: River whereAnchor + whereAnchorOrPolicy: parenthesize + parenSpace: inside is idempotent
        var m2 = Fmt(service, "SELECT Id FROM dbo.Orders WHERE a = 1 OR b = 2;",
            options: new { clauseAlign = "river", whereAnchor = "1=1", whereAnchorOrPolicy = "parenthesize", parenSpace = "inside" },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true });
        check(!m2.Aborted && m2.Report.Verified && m2.Report.Idempotent
            && m2.FormattedSql.Contains("( a = 1 OR b = 2 )", StringComparison.Ordinal),
            $"R2-M2: River whereAnchor parenthesize honors parenSpace: inside idempotently: {m2.AbortReason ?? m2.FormattedSql}");

        // M3: Skipped parse-error statement preserves interior CRLF inside multi-line string literal
        var m3Input = "SELECT 'line1\r\nline2' FROM ???;\r\nSELECT 1;";
        var m3 = Fmt(service, m3Input,
            behavior: new { parseFailurePolicy = "skipStatement", lineEndings = "preserve", insertFinalNewline = false });
        check(!m3.Aborted && m3.Report.Verified && m3.Report.Idempotent
            && m3.FormattedSql.Contains("'line1\r\nline2'", StringComparison.Ordinal),
            $"R2-M3: TrimOuterBlankLines preserves interior CRLF in skipped statement string literal: {m3.AbortReason ?? m3.FormattedSql}");

        // M4: Multi-part `..` preserved on column/star; omitted schema matches dbo in UPDATE; cross-db skips autoGenAliases
        var m4a = Fmt(service, "SELECT MyDb..Orders.Id, MyDb..Orders.* FROM MyDb..Orders;",
            options: new { autoGenAliases = "initials" },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true },
            catalog: CiCatalog);
        check(!m4a.Aborted && m4a.Report.Verified && m4a.Report.Idempotent
            && m4a.FormattedSql.Contains("MyDb..Orders.Id", StringComparison.Ordinal)
            && m4a.FormattedSql.Contains("MyDb..Orders.*", StringComparison.Ordinal)
            && m4a.FormattedSql.Contains("FROM MyDb..Orders;", StringComparison.Ordinal),
            $"R2-M4a: MyDb..Orders.Id and MyDb..Orders.* preserve double-dot and skip autoGenAliases: {m4a.AbortReason ?? m4a.FormattedSql}");

        var m4b = Fmt(service, "UPDATE Orders SET Status = 'Closed' FROM dbo.Orders WHERE Orders.Id = 1;",
            options: new { autoGenAliases = "initials" },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true },
            catalog: CiCatalog);
        check(!m4b.Aborted && m4b.Report.Verified && m4b.Report.Idempotent
            && m4b.FormattedSql.Contains("FROM dbo.Orders\n", StringComparison.Ordinal),
            $"R2-M4b: UPDATE Orders ... FROM dbo.Orders matches default schema and avoids breaking alias: {m4b.AbortReason ?? m4b.FormattedSql}");

        // M5: Multi-word SQL data types (`DOUBLE PRECISION`, `CHARACTER VARYING(20)`), `!<` / `!>`, multiline ON guard
        var m5a = Fmt(service, "CREATE TABLE dbo.T (A DOUBLE PRECISION, B CHARACTER VARYING(20), C NATIONAL CHAR(5));");
        check(!m5a.Aborted && m5a.Report.Verified && m5a.Report.Idempotent
            && m5a.FormattedSql.Contains("DOUBLE PRECISION", StringComparison.OrdinalIgnoreCase)
            && m5a.FormattedSql.Contains("CHARACTER VARYING(20)", StringComparison.OrdinalIgnoreCase)
            && m5a.FormattedSql.Contains("NATIONAL CHAR(5)", StringComparison.OrdinalIgnoreCase),
            $"R2-M5a: Multi-word SQL data types preserved cleanly: {m5a.AbortReason ?? m5a.FormattedSql}");

        var m5b = Fmt(service, "SELECT a.Id FROM dbo.Orders a JOIN dbo.Customers b ON a.Id !< b.Id AND a.Total !> 100 WHERE a.Id !< ALL (SELECT Id FROM dbo.Customers);",
            options: new { nlBeforeOn = "on", alignOnEquals = true });
        check(!m5b.Aborted && m5b.Report.Verified && m5b.Report.Idempotent
            && m5b.FormattedSql.Contains("!<", StringComparison.Ordinal)
            && m5b.FormattedSql.Contains("!>", StringComparison.Ordinal),
            $"R2-M5b: Legacy !< and !> operators preserved in aligned ON and subquery comparison: {m5b.AbortReason ?? m5b.FormattedSql}");

        // M6: Trailing comments after optional commas across UPDATE SET, DECLARE, CREATE TABLE, EXEC, CREATE PROC, VALUES
        var m6 = Fmt(service, """
            UPDATE dbo.Orders
            SET Status = 'A', -- first
                Total = 10 -- second
            WHERE Id = 1;
            DECLARE @a INT = 1, -- alpha
                    @b INT = 2; -- beta
            CREATE TABLE dbo.T (
                Id INT, -- pk
                Name NVARCHAR(50) -- label
            );
            """, options: new { alignEquals = true, alignDdl = true });
        check(!m6.Aborted && m6.Report.Verified && m6.Report.Idempotent
            && m6.FormattedSql.Contains("-- first", StringComparison.Ordinal)
            && m6.FormattedSql.Contains("-- alpha", StringComparison.Ordinal)
            && m6.FormattedSql.Contains("-- pk", StringComparison.Ordinal),
            $"R2-M6: Trailing comments after commas attach cleanly across UPDATE SET, DECLARE, CREATE TABLE: {m6.AbortReason ?? m6.FormattedSql}");

        // L1 & L2: GO with multiple trailing comments, WINDOW with comments before it, DECLARE @x INT NOT NULL
        var l1 = Fmt(service, "SELECT 1;\ngo /* a */ -- b\nSELECT 2;",
            options: new { goCase = "upper" });
        check(!l1.Aborted && l1.Report.Verified && l1.Report.Idempotent
            && l1.FormattedSql.Contains("GO  /* a */ -- b", StringComparison.Ordinal),
            $"R2-L1: GO with multiple trailing comments preserves all comments on GO line: {l1.AbortReason ?? l1.FormattedSql}");

        var l2 = Fmt(service, "DECLARE @x INT NOT NULL = 1;\nSELECT SUM(Total) OVER w FROM dbo.Orders /* w comment */ WINDOW w AS (PARTITION BY CustomerId);",
            options: new { kwCase = "upper" });
        check(!l2.Aborted && l2.Report.Verified && l2.Report.Idempotent
            && l2.FormattedSql.Contains("@x int NOT NULL = 1;", StringComparison.Ordinal)
            && l2.FormattedSql.Contains("WINDOW w AS (PARTITION BY CustomerId);", StringComparison.Ordinal),
            $"R2-L2: DECLARE NOT NULL and WINDOW with intervening comment preserve cleanly: {l2.AbortReason ?? l2.FormattedSql}");
    }

    private static void Round3AdversarialRegressionChecks(SqlFormatService service, Action<bool, string> check)
    {
        // C1: Greedy leading-equal-token prefix shifts verify cleanly end-to-end
        var c1Anchor = Fmt(service, "SELECT Id FROM dbo.Orders WHERE 1 = 2;",
            options: new { whereAnchor = "1=1" },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true });
        check(!c1Anchor.Aborted && c1Anchor.Report.Verified && c1Anchor.Report.Idempotent
            && c1Anchor.FormattedSql.Contains("WHERE 1 = 1\n    AND 1 = 2;", StringComparison.Ordinal),
            $"R3-C1a: whereAnchor: 1=1 before `1 = 2` verifies cleanly: {c1Anchor.AbortReason ?? c1Anchor.FormattedSql}");

        var c1Remove = Fmt(service, "SELECT Id FROM dbo.Orders WHERE 1 = 1 AND 1 = 2;",
            options: new { whereAnchor = "removeExisting" },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true });
        check(!c1Remove.Aborted && c1Remove.Report.Verified && c1Remove.Report.Idempotent
            && c1Remove.FormattedSql.Contains("WHERE 1 = 2;", StringComparison.Ordinal),
            $"R3-C1b: whereAnchor: removeExisting before `1 = 2` verifies cleanly: {c1Remove.AbortReason ?? c1Remove.FormattedSql}");

        var selfColCatalog = new SqlFormatCatalogMetadata(
            DefaultSchema: "dbo",
            IsCaseSensitiveOrBinary: false,
            Tables: [new SqlFormatCatalogTable("dbo", "T", ["t"])]);
        var c1Qual = Fmt(service, "SELECT t FROM dbo.T AS t;",
            options: new { qualifyColumns = "qualify", qualifySingleTableExempt = false },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true },
            catalog: selfColCatalog);
        check(!c1Qual.Aborted && c1Qual.Report.Verified && c1Qual.Report.Idempotent
            && c1Qual.FormattedSql.Contains("t.t", StringComparison.Ordinal),
            $"R3-C1c: qualifyColumns on column `t` with alias `t` verifies cleanly: {c1Qual.AbortReason ?? c1Qual.FormattedSql}");

        // C2: Never strip INNER under joinInner: implicit when a join hint (HASH/LOOP/MERGE/REMOTE) is present
        var c2 = Fmt(service, "SELECT a.Id FROM dbo.Orders a INNER HASH JOIN dbo.Customers b ON a.CustomerId = b.Id;",
            options: new { joinInner = "implicit" });
        check(!c2.Aborted && c2.Report.Verified && c2.Report.Idempotent
            && c2.FormattedSql.Contains("INNER HASH JOIN", StringComparison.Ordinal),
            $"R3-C2: joinInner: implicit preserves mandatory INNER before HASH JOIN: {c2.AbortReason ?? c2.FormattedSql}");

        // C3: CASE ... END COLLATE ... and NULL COLLATE ... preserve END and COLLATE without duplication
        var c3 = Fmt(service, "SELECT CASE WHEN 1 = 1 THEN 'a' ELSE 'b' END COLLATE Latin1_General_CS_AS, CASE Status WHEN 'A' THEN 'x' END COLLATE DATABASE_DEFAULT, NULL COLLATE Latin1_General_CS_AS FROM dbo.Orders;");
        check(!c3.Aborted && c3.Report.Verified && c3.Report.Idempotent
            && c3.FormattedSql.Contains("END COLLATE Latin1_General_CS_AS", StringComparison.Ordinal)
            && c3.FormattedSql.Contains("END COLLATE DATABASE_DEFAULT", StringComparison.Ordinal)
            && c3.FormattedSql.Contains("NULL COLLATE Latin1_General_CS_AS", StringComparison.Ordinal),
            $"R3-C3: Searched CASE, simple CASE, and NULL with COLLATE preserve END and COLLATE cleanly: {c3.AbortReason ?? c3.FormattedSql}");

        // C4: Trailing/multiple `AND 1 = 1` removal + mixed-case AND preservation under Casing OFF & River
        var c4a = Fmt(service, "SELECT Id FROM dbo.Orders WHERE a = 1 AND 1 = 1;",
            options: new { whereAnchor = "removeExisting" },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true });
        check(!c4a.Aborted && c4a.Report.Verified && c4a.Report.Idempotent
            && c4a.FormattedSql.Contains("WHERE a = 1;", StringComparison.Ordinal),
            $"R3-C4a: Trailing `AND 1 = 1` removed and verified cleanly: {c4a.AbortReason ?? c4a.FormattedSql}");

        var c4b = Fmt(service, "select Id from dbo.Orders where a = 1 and 1 = 1 AND b = 2 AND 1 = 1;",
            options: new { whereAnchor = "removeExisting" },
            enabledClasses: new { layout = true, casing = false, normalize = false, rewrite = true });
        check(!c4b.Aborted && c4b.Report.Verified && c4b.Report.Idempotent
            && c4b.FormattedSql.Contains("where a = 1\n    AND b = 2;", StringComparison.Ordinal),
            $"R3-C4b: Mixed-case middle/trailing `1 = 1` anchors removed preserving surviving `AND` under Casing OFF: {c4b.AbortReason ?? c4b.FormattedSql}");

        var c4River = Fmt(service, "SELECT Id FROM dbo.Orders WHERE a = 1 AND 1 = 1 AND b = 2 AND 1 = 1;",
            options: new { clauseAlign = "river", whereAnchor = "removeExisting" },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true });
        check(!c4River.Aborted && c4River.Report.Verified && c4River.Report.Idempotent
            && !c4River.FormattedSql.Contains("1 = 1", StringComparison.Ordinal),
            $"R3-C4c: River mode removes trailing/middle `AND 1 = 1` cleanly: {c4River.AbortReason ?? c4River.FormattedSql}");

        // H1: Optional `AS` preserved in DECLARE @x AS INT, DECLARE @t AS TABLE, and CREATE PROC @p AS INT
        var h1 = Fmt(service, """
            DECLARE @x AS INT = 1, @y AS NVARCHAR(10) = 'a';
            DECLARE @t AS TABLE (Id INT);
            GO
            CREATE PROC dbo.TestAsParam
                @p1 AS INT = 0,
                @p2 AS NVARCHAR(20)
            AS
            SELECT @p1, @p2;
            """, options: new { alignEquals = true, tsqlProcParamAlign = true });
        check(!h1.Aborted && h1.Report.Verified && h1.Report.Idempotent
            && h1.FormattedSql.Contains("@x AS int", StringComparison.Ordinal)
            && h1.FormattedSql.Contains("@t AS TABLE", StringComparison.Ordinal)
            && h1.FormattedSql.Contains("@p1 AS int", StringComparison.Ordinal)
            && h1.FormattedSql.Contains("@p2 AS nvarchar(20)", StringComparison.Ordinal),
            $"R3-H1: Optional AS preserved in DECLARE scalar, DECLARE TABLE, and CREATE PROC params: {h1.AbortReason ?? h1.FormattedSql}");

        // H2: Comment inside BEGIN...END prevents unwrap AND keeps required `END;` before `;WITH` under semicolonWith: never
        var h2 = Fmt(service, """
            IF @x = 1
            BEGIN -- keep
                SELECT 1;
            END
            ;WITH c AS (SELECT 1 AS a)
            SELECT a FROM c;
            """,
            options: new { forceBeginEnd = "removeRedundant", semicolonWith = "never" },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true });
        check(!h2.Aborted && h2.Report.Verified && h2.Report.Idempotent
            && h2.FormattedSql.Contains("END;\n", StringComparison.Ordinal)
            && h2.FormattedSql.Contains("\nWITH c AS", StringComparison.Ordinal),
            $"R3-H2: Comment-guarded BEGIN...END keeps required END; before WITH under removeRedundant + semicolonWith: never: {h2.AbortReason ?? h2.FormattedSql}");

        // H3: Trailing line comment on JOIN table forces ON onto next line (Left + River), and comma-FROM breaks cleanly
        var h3Left = Fmt(service, "SELECT o.Id FROM dbo.Orders o -- main\nJOIN dbo.Customers c -- cust\nON c.Id = o.CustomerId;",
            options: new { nlBeforeOn = "off" });
        check(!h3Left.Aborted && h3Left.Report.Verified && h3Left.Report.Idempotent
            && h3Left.FormattedSql.Contains("JOIN dbo.Customers c  -- cust\n", StringComparison.Ordinal)
            && h3Left.FormattedSql.Contains("ON c.Id = o.CustomerId;", StringComparison.Ordinal),
            $"R3-H3a: Trailing line comment on JOIN table forces ON onto next line even when nlBeforeOn: off: {h3Left.AbortReason ?? h3Left.FormattedSql}");

        var h3River = Fmt(service, "SELECT o.Id FROM dbo.Orders o\nJOIN dbo.Customers c -- cust\nON c.Id = o.CustomerId;",
            options: new { clauseAlign = "river", nlBeforeOn = "off" });
        check(!h3River.Aborted && h3River.Report.Verified && h3River.Report.Idempotent
            && h3River.FormattedSql.Contains("-- cust\n", StringComparison.Ordinal)
            && h3River.FormattedSql.Contains("ON c.Id = o.CustomerId;", StringComparison.Ordinal),
            $"R3-H3b: River mode puts ON on separate entry after JOIN table line comment: {h3River.AbortReason ?? h3River.FormattedSql}");

        var h3Comma = Fmt(service, "SELECT o.Id FROM dbo.Orders o -- first\n, dbo.Customers c;");
        check(!h3Comma.Aborted && h3Comma.Report.Verified && h3Comma.Report.Idempotent
            && h3Comma.FormattedSql.Contains("dbo.Orders o,  -- first\n", StringComparison.Ordinal)
            && h3Comma.FormattedSql.Contains("\ndbo.Customers c;", StringComparison.Ordinal),
            $"R3-H3c: Comma-separated FROM breaks cleanly after trailing line comment without commenting out next table: {h3Comma.AbortReason ?? h3Comma.FormattedSql}");

        // H4: FormatOnPredicate restores consumed comments on multiline CASE fallback under alignOnEquals: true
        var h4 = Fmt(service, """
            SELECT a.Id
            FROM dbo.Orders a
            JOIN dbo.Customers b
                ON a.Id = CASE WHEN 1 = 1 -- keep me
                    THEN 1 ELSE 2 END
                AND a.CustomerId = b.Id;
            """, options: new { nlBeforeOn = "on", alignOnEquals = true });
        check(!h4.Aborted && h4.Report.Verified && h4.Report.Idempotent
            && h4.FormattedSql.Contains("-- keep me", StringComparison.Ordinal),
            $"R3-H4: FormatOnPredicate multiline fallback preserves interior CASE comments via full snapshot/restore: {h4.AbortReason ?? h4.FormattedSql}");

        // H5: Empty BEGIN CATCH END CATCH preserves lowercase under Casing OFF
        var h5 = Fmt(service, "begin try\n    select 1;\nend try\nbegin catch\nend catch",
            enabledClasses: new { layout = true, casing = false, normalize = false, rewrite = false });
        check(!h5.Aborted && h5.Report.Verified && h5.Report.Idempotent
            && h5.FormattedSql.Contains("begin catch\nend catch", StringComparison.Ordinal)
            && !h5.FormattedSql.Contains("BEGIN", StringComparison.Ordinal)
            && !h5.FormattedSql.Contains("CATCH", StringComparison.Ordinal),
            $"R3-H5: Empty BEGIN CATCH END CATCH preserves lowercase under Casing OFF: {h5.AbortReason ?? h5.FormattedSql}");

        // H6 & M2: Opaque TVF and `SELECT *` CTE mark scope incomplete so qualifyColumns never mis-qualifies
        var h6Tvf = Fmt(service, "SELECT Id FROM dbo.Orders o CROSS APPLY dbo.GetItems(o.Id) x;",
            options: new { qualifyColumns = "qualify" },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true },
            catalog: CiCatalog);
        check(!h6Tvf.Aborted && h6Tvf.Report.Verified && h6Tvf.Report.Idempotent
            && h6Tvf.FormattedSql.Contains("SELECT\n    Id\n", StringComparison.Ordinal),
            $"R3-H6: Opaque TVF in CROSS APPLY prevents unsafe bare-column qualification: {h6Tvf.AbortReason ?? h6Tvf.FormattedSql}");

        var m2StarCte = Fmt(service, "WITH c AS (SELECT * FROM dbo.Customers) SELECT Id FROM dbo.Orders o JOIN c ON c.Id = o.CustomerId;",
            options: new { qualifyColumns = "qualify" },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true },
            catalog: CiCatalog);
        check(!m2StarCte.Aborted && m2StarCte.Report.Verified && m2StarCte.Report.Idempotent
            && m2StarCte.FormattedSql.Contains("SELECT\n    Id\n", StringComparison.Ordinal),
            $"R3-M2: CTE with SELECT * is marked incomplete and prevents unsafe qualification: {m2StarCte.AbortReason ?? m2StarCte.FormattedSql}");

        // M3: Interleaved table constraints/indexes in CREATE TABLE stay in original source order under alignDdl: true
        var m3 = Fmt(service, """
            CREATE TABLE dbo.Interleaved (
                Id INT NOT NULL,
                CONSTRAINT PK_Interleaved PRIMARY KEY (Id),
                Name NVARCHAR(50) NULL,
                INDEX IX_Interleaved_Name (Name),
                CreatedAt DATETIME2 NOT NULL
            );
            """, options: new { alignDdl = true });
        var idxId = m3.FormattedSql.IndexOf("Id", StringComparison.Ordinal);
        var idxPk = m3.FormattedSql.IndexOf("CONSTRAINT PK_Interleaved", StringComparison.Ordinal);
        var idxName = m3.FormattedSql.IndexOf("Name", StringComparison.Ordinal);
        var idxIx = m3.FormattedSql.IndexOf("INDEX IX_Interleaved_Name", StringComparison.Ordinal);
        var idxCreated = m3.FormattedSql.IndexOf("CreatedAt", StringComparison.Ordinal);
        check(!m3.Aborted && m3.Report.Verified && m3.Report.Idempotent
            && idxId >= 0 && idxId < idxPk && idxPk < idxName && idxName < idxIx && idxIx < idxCreated,
            $"R3-M3: CREATE TABLE preserves exact interleaved column/constraint/index source order: {m3.AbortReason ?? m3.FormattedSql}");

        // L1 & L2: Parenthesized expression with COLLATE under parenSpace: preserve + OPTION with many comments before hint
        var l1l2 = Fmt(service, "SELECT ( a ) COLLATE DATABASE_DEFAULT FROM dbo.Orders\nOPTION /* c1 */ /* c2 */ /* c3 */ ( /* c4 */ RECOMPILE );",
            options: new { parenSpace = "preserve", tsqlOptionClauseLayout = "preserve" });
        check(!l1l2.Aborted && l1l2.Report.Verified && l1l2.Report.Idempotent
            && l1l2.FormattedSql.Contains("( a ) COLLATE DATABASE_DEFAULT", StringComparison.Ordinal)
            && l1l2.FormattedSql.Contains("\nOPTION /* c1 */ /* c2 */ /* c3 */", StringComparison.Ordinal)
            && l1l2.FormattedSql.IndexOf("/* c4 */", StringComparison.Ordinal) < l1l2.FormattedSql.IndexOf("RECOMPILE", StringComparison.Ordinal),
            $"R3-L1/L2: Parenthesized COLLATE preserves inner spaces and OPTION preserves newline and in-place comments: {l1l2.AbortReason ?? l1l2.FormattedSql}");

        // Round 4 H2: River mode preserves exact order for `FROM a JOIN b ON a.Id = b.Id, c` (never reordering c before JOIN b)
        var r4H2 = Fmt(service, "SELECT a.Id FROM dbo.Orders a JOIN dbo.Customers b ON a.CustomerId = b.Id, -- cross\ndbo.OrderNotes c;",
            options: new { clauseAlign = "river" });
        var idxJoin = r4H2.FormattedSql.IndexOf("JOIN dbo.Customers b", StringComparison.Ordinal);
        var idxCross = r4H2.FormattedSql.IndexOf("dbo.OrderNotes c", StringComparison.Ordinal);
        check(!r4H2.Aborted && r4H2.Report.Verified && r4H2.Report.Idempotent
            && idxJoin >= 0 && idxCross > idxJoin
            && r4H2.FormattedSql.Contains("-- cross", StringComparison.Ordinal),
            $"R4-H2: River FROM ... JOIN ..., table keeps comma table after JOIN with trailing comment: {r4H2.AbortReason ?? r4H2.FormattedSql}");

        // Round 4 L1: Mixed-case consecutive `1 = 1` anchors under Casing OFF coalesce into one contiguous removed slice
        var r4L1 = Fmt(service, "select Id from dbo.Orders where 1 = 1 and 1 = 1 AND 1 = 2;",
            options: new { whereAnchor = "removeExisting" },
            enabledClasses: new { layout = true, casing = false, normalize = false, rewrite = true });
        check(!r4L1.Aborted && r4L1.Report.Verified && r4L1.Report.Idempotent
            && r4L1.FormattedSql.Contains("where 1 = 2;", StringComparison.Ordinal),
            $"R4-L1: Mixed-case consecutive leading `1 = 1` anchors before `1 = 2` verify under Casing OFF: {r4L1.AbortReason ?? r4L1.FormattedSql}");
    }

    private static void Pr986ReviewRegressionChecks(SqlFormatService service, Action<bool, string> check)
    {
        // ── MF-1 (Inline #1): Deep nesting & long operator chains survive on a 1 MB-stack thread without StackOverflow ──
        Exception? stackThreadEx = null;
        var deepCasesPassed = true;
        var deepThread = new Thread(() =>
        {
            try
            {
                var deepParens = "SELECT " + new string('(', 2_000) + "1" + new string(')', 2_000) + ";";
                var deepCase = "SELECT " + string.Concat(Enumerable.Repeat("CASE WHEN 1 = 1 THEN ", 2_000)) + "1"
                    + string.Concat(Enumerable.Repeat(" ELSE 0 END", 2_000)) + ";";
                var deepDerived = string.Concat(Enumerable.Repeat("SELECT * FROM (", 500)) + "SELECT 1 AS x"
                    + string.Concat(Enumerable.Repeat(") t", 500)) + ";";
                var deepIf = string.Concat(Enumerable.Repeat("IF 1 = 1 ", 2_000)) + "SELECT 1;";
                var deepBegin = string.Concat(Enumerable.Repeat("BEGIN ", 2_000)) + "SELECT 1;"
                    + string.Concat(Enumerable.Repeat(" END", 2_000));
                var deepIfBegin300 = string.Concat(Enumerable.Repeat("IF 1 = 1 BEGIN ", 300)) + "SELECT 1;"
                    + string.Concat(Enumerable.Repeat(" END", 300));
                var deepAbs = "SELECT " + string.Concat(Enumerable.Repeat("ABS(", 500)) + "1" + new string(')', 500) + ";";
                var longAnd = "SELECT 1 FROM dbo.t WHERE a = 1" + string.Concat(Enumerable.Repeat(" AND a = 1", 20_000)) + ";";
                var longConcat = "SELECT 'x'" + string.Concat(Enumerable.Repeat(" + 'x'", 20_000)) + ";";

                foreach (var deepInput in new[] { deepParens, deepCase, deepDerived, deepIf, deepBegin, deepIfBegin300, deepAbs })
                {
                    var skipped = Fmt(service, deepInput);
                    if (skipped.Aborted || !skipped.Report.Verified || !skipped.Report.Idempotent
                        || !skipped.Report.SkippedSpans.Any(s => s.Kind == "parseError"))
                    {
                        deepCasesPassed = false;
                        throw new Exception($"Deep input did not skip cleanly: aborted={skipped.Aborted} reason={skipped.AbortReason}");
                    }
                    var aborted = Fmt(service, deepInput, behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
                    if (!aborted.Aborted)
                    {
                        deepCasesPassed = false;
                        throw new Exception("Deep input under parseFailurePolicy: abort did not abort cleanly");
                    }
                }

                // 20k-term AND chain & 20k-term string concat chain run safely on the 32 MB parse worker without crashing
                var andRes = Fmt(service, longAnd);
                if (andRes.Aborted || !andRes.Report.Verified || !andRes.Report.Idempotent)
                    throw new Exception($"20k AND chain failed: {andRes.AbortReason}");

                var concatRes = Fmt(service, longConcat);
                if (concatRes.Aborted || !concatRes.Report.Verified || !concatRes.Report.Idempotent)
                    throw new Exception($"20k concat chain failed: {concatRes.AbortReason}");
            }
            catch (Exception ex)
            {
                stackThreadEx = ex;
            }
        }, maxStackSize: 1024 * 1024);
        deepThread.Start();
        deepThread.Join();
        check(stackThreadEx is null && deepCasesPassed,
            $"MF-1/Nit-4: Deep nesting (2k parens/CASE/IF/BEGIN, 500 derived/ABS, 300 IF/BEGIN) & 20k AND/concat chains survive on 1 MB-stack thread: {stackThreadEx?.Message}");

        // ── MF-2 (Inline #3): EXISTS / NOT EXISTS full-text goldens across all 4 shapes ──
        var existsIf = Fmt(service, "if exists (select 1 from dbo.Orders where Id = 1) print 'yes'");
        check(!existsIf.Aborted && existsIf.Report.Verified && existsIf.Report.Idempotent
            && existsIf.FormattedSql == "IF EXISTS (\n    SELECT\n        1\n    FROM dbo.Orders\n    WHERE Id = 1\n)\n    PRINT 'yes';",
            $"MF-2a: IF EXISTS full-text golden: {existsIf.AbortReason ?? existsIf.FormattedSql}");

        var existsIfNot = Fmt(service, "if not exists (select 1 from dbo.Orders where Id = 1) print 'no'");
        check(!existsIfNot.Aborted && existsIfNot.Report.Verified && existsIfNot.Report.Idempotent
            && existsIfNot.FormattedSql == "IF NOT EXISTS (\n    SELECT\n        1\n    FROM dbo.Orders\n    WHERE Id = 1\n)\n    PRINT 'no';",
            $"MF-2b: IF NOT EXISTS full-text golden: {existsIfNot.AbortReason ?? existsIfNot.FormattedSql}");

        var existsWhere = Fmt(service, "select o.Id from dbo.Orders o where exists (select 1 from dbo.Customers c where c.Id = o.CustomerId)");
        check(!existsWhere.Aborted && existsWhere.Report.Verified && existsWhere.Report.Idempotent
            && existsWhere.FormattedSql == "SELECT\n    o.Id\nFROM dbo.Orders o\nWHERE EXISTS (\n        SELECT\n            1\n        FROM dbo.Customers c\n        WHERE c.Id = o.CustomerId\n    );",
            $"MF-2c: WHERE EXISTS full-text golden: {existsWhere.AbortReason ?? existsWhere.FormattedSql}");

        var existsCase = Fmt(service, "select case when exists (select 1 from dbo.Orders) then 1 else 0 end as HasOrders");
        check(!existsCase.Aborted && existsCase.Report.Verified && existsCase.Report.Idempotent
            && existsCase.FormattedSql == "SELECT\n    CASE\n        WHEN EXISTS (\n            SELECT\n                1\n            FROM dbo.Orders\n        )\n            THEN 1\n        ELSE 0\n    END AS HasOrders;",
            $"MF-2d: CASE WHEN EXISTS full-text golden: {existsCase.AbortReason ?? existsCase.FormattedSql}");

        // ── MF-3 (Inline #2): QUOTED_IDENTIFIER OFF persists across GO and range prefixes; unknown QI never rewrites double-quoted tokens ──
        const string qiOffScript = "SET QUOTED_IDENTIFIER OFF\nGO\nCREATE PROCEDURE p AS SELECT * FROM t WHERE name = \"admin\"\nGO";
        var qiStrict = Fmt(service, qiOffScript, options: new { sqlBrackets = "always" });
        check(!qiStrict.Aborted && qiStrict.Report.Verified && qiStrict.Report.Idempotent
            && qiStrict.FormattedSql.Contains("WHERE [name] = \"admin\"", StringComparison.Ordinal)
            && !qiStrict.FormattedSql.Contains("[admin]", StringComparison.Ordinal),
            $"MF-3a: QUOTED_IDENTIFIER OFF preserved across GO under sqlBrackets:always: {qiStrict.AbortReason ?? qiStrict.FormattedSql}");

        var qiStrip = Fmt(service, qiOffScript, options: new { sqlBrackets = "strip" });
        check(!qiStrip.Aborted && qiStrip.Report.Verified && qiStrip.Report.Idempotent
            && qiStrip.FormattedSql.Contains("WHERE name = \"admin\"", StringComparison.Ordinal),
            $"MF-3b: QUOTED_IDENTIFIER OFF preserved across GO under sqlBrackets:strip: {qiStrip.AbortReason ?? qiStrip.FormattedSql}");

        var qiRange = service.Format(new FormatSqlArgs(
            qiOffScript,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(3, 1, 3, 59),
            Options: JsonSerializer.SerializeToElement(new { sqlBrackets = "always" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = true }, WireJson)));
        check(!qiRange.Aborted && qiRange.Report.Verified && qiRange.Report.Idempotent
            && qiRange.FormattedSql.Contains("\"admin\"", StringComparison.Ordinal)
            && !qiRange.FormattedSql.Contains("[admin]", StringComparison.Ordinal),
            $"MF-3c: Range formatting inherits QUOTED_IDENTIFIER OFF from document prefix: {qiRange.AbortReason ?? qiRange.FormattedSql}");

        const string qiUnknownScript = ":r init.sql\nSELECT \"admin\" FROM dbo.t;";
        var qiUnknownRange = service.Format(new FormatSqlArgs(
            qiUnknownScript,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(2, 1, 2, 27),
            Options: JsonSerializer.SerializeToElement(new { sqlBrackets = "strip" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = true }, WireJson)));
        check(!qiUnknownRange.Aborted && qiUnknownRange.Report.Verified && qiUnknownRange.Report.Idempotent
            && qiUnknownRange.FormattedSql.Contains("\"admin\"", StringComparison.Ordinal),
            $"MF-3d: Unknown QUOTED_IDENTIFIER state (after :r include) never rewrites double-quoted tokens: {qiUnknownRange.AbortReason ?? qiUnknownRange.FormattedSql}");

        // ── MF-4 (Inline #4): Sub-statement range formatting never inserts mid-statement `;` ──
        const string subStmtDoc = "SELECT\n    a,\n    b\nFROM t\nWHERE x = 1;";
        var subStmtRes = service.Format(new FormatSqlArgs(
            subStmtDoc,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(3, 1, 3, 6),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = true }, WireJson)));
        var reparseParser = new TSql180Parser(initialQuotedIdentifiers: true);
        IList<ParseError> reparseErrs;
        using (var sr = new StringReader(subStmtRes.FormattedSql))
            _ = reparseParser.Parse(sr, out reparseErrs);
        check(!subStmtRes.Aborted && subStmtRes.Report.Verified && subStmtRes.Report.Idempotent
            && subStmtRes.FormattedSql == subStmtDoc
            && reparseErrs.Count == 0,
            $"MF-4a: Sub-statement range (3:1-3:6) does not insert `;` mid-statement and still parses cleanly: {subStmtRes.AbortReason ?? subStmtRes.FormattedSql}");

        const string subStmtLowerDoc = "SELECT\n    a,\n    cast(b as int)\nFROM t\nWHERE x = 1;";
        var subStmtLowerRes = service.Format(new FormatSqlArgs(
            subStmtLowerDoc,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(3, 1, 3, 19),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = true }, WireJson)));
        check(!subStmtLowerRes.Aborted && subStmtLowerRes.Report.Verified && subStmtLowerRes.Report.Idempotent
            && subStmtLowerRes.FormattedSql == "SELECT\n    a,\n    CAST(b AS int)\nFROM t\nWHERE x = 1;",
            $"MF-4b: Sub-statement range applies safe in-place casing without inserting `;`: {subStmtLowerRes.AbortReason ?? subStmtLowerRes.FormattedSql}");

        // ── MF-5 (Inline #5): autoGenAliases does not shadow outer alias in correlated subquery ──
        const string correlatedSql = "SELECT o.Id FROM dbo.Orders AS o WHERE o.Total > (SELECT AVG(Total) FROM dbo.Orders WHERE CustomerId = o.CustomerId);";
        var corrRes = Fmt(service, correlatedSql,
            options: new { autoGenAliases = "initials" },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true },
            catalog: CiCatalog);
        check(!corrRes.Aborted && corrRes.Report.Verified && corrRes.Report.Idempotent
            && corrRes.FormattedSql.Contains("FROM dbo.Orders o1", StringComparison.Ordinal)
            && corrRes.FormattedSql.Contains("CustomerId = o.CustomerId", StringComparison.Ordinal),
            $"MF-5: autoGenAliases seeds usedAliases from outer scope chain (o -> o1) so correlated subquery keeps outer binding: {corrRes.AbortReason ?? corrRes.FormattedSql}");

        // ── MF-6 (Inline #6): qualifyColumns skips ORDER BY select-list aliases ──
        const string orderAliasSql = "SELECT o.Id AS Total, c.Name FROM dbo.Orders o JOIN dbo.Customers c ON c.Id = o.CustomerId ORDER BY Total;";
        var orderAliasRes = Fmt(service, orderAliasSql,
            options: new { qualifyColumns = "qualify" },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true },
            catalog: CiCatalog);
        check(!orderAliasRes.Aborted && orderAliasRes.Report.Verified && orderAliasRes.Report.Idempotent
            && orderAliasRes.FormattedSql.Contains("ORDER BY Total;", StringComparison.Ordinal)
            && !orderAliasRes.FormattedSql.Contains("ORDER BY o.Total", StringComparison.Ordinal),
            $"MF-6a: qualifyColumns skips bare ORDER BY select-list alias Total: {orderAliasRes.AbortReason ?? orderAliasRes.FormattedSql}");

        const string unionOrderAliasSql = "SELECT o.Id AS Total FROM dbo.Orders o UNION ALL SELECT c.Id FROM dbo.Customers c ORDER BY Total;";
        var unionOrderAliasRes = Fmt(service, unionOrderAliasSql,
            options: new { qualifyColumns = "qualify" },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true },
            catalog: CiCatalog);
        check(!unionOrderAliasRes.Aborted && unionOrderAliasRes.Report.Verified && unionOrderAliasRes.Report.Idempotent
            && unionOrderAliasRes.FormattedSql.Contains("ORDER BY Total;", StringComparison.Ordinal),
            $"MF-6b: qualifyColumns skips ORDER BY select-list alias on set operation head: {unionOrderAliasRes.AbortReason ?? unionOrderAliasRes.FormattedSql}");

        // ── MF-7 (Inline #7) + Perf-4: qualifyDefaultSchema catalog check, real SCHEMA_NAME(), and SqlService catalog caching ──
        var salesOnlyCatalog = new SqlFormatCatalogMetadata(
            DefaultSchema: "dbo",
            IsCaseSensitiveOrBinary: false,
            Tables: [new SqlFormatCatalogTable("sales", "Invoices", ["InvoiceId", "OrderId", "Amount"])]);
        var noDboQualRes = Fmt(service, "SELECT Amount FROM Invoices WHERE OrderId = 1;",
            options: new { qualifyDefaultSchema = "connectionDefault", qualifyColumns = "qualify", qualifySingleTableExempt = false },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true },
            catalog: salesOnlyCatalog);
        check(!noDboQualRes.Aborted && noDboQualRes.Report.Verified && noDboQualRes.Report.Idempotent
            && !noDboQualRes.FormattedSql.Contains("dbo.Invoices", StringComparison.Ordinal)
            && noDboQualRes.FormattedSql.Contains("FROM Invoices", StringComparison.Ordinal)
            && noDboQualRes.Report.InactiveRules.Any(r => r.Rule == "qualifyDefaultSchema" && r.Reason == "requiresMetadata")
            && salesOnlyCatalog.FindTable(null, "Invoices") is null,
            $"MF-7a: sales-only catalog with DefaultSchema=dbo never fabricates dbo.Invoices and reports qualifyDefaultSchema inactive: {noDboQualRes.AbortReason ?? noDboQualRes.FormattedSql}");

        var salesDefaultCatalog = salesOnlyCatalog with { DefaultSchema = "sales" };
        var salesQualRes = Fmt(service, "SELECT Amount FROM Invoices WHERE OrderId = 1;",
            options: new { qualifyDefaultSchema = "connectionDefault" },
            enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true },
            catalog: salesDefaultCatalog);
        check(!salesQualRes.Aborted && salesQualRes.Report.Verified && salesQualRes.Report.Idempotent
            && salesQualRes.FormattedSql.Contains("FROM sales.Invoices", StringComparison.Ordinal),
            $"MF-7b: DefaultSchema=sales qualifies Invoices as sales.Invoices: {salesQualRes.AbortReason ?? salesQualRes.FormattedSql}");

        check(ServerProfile.ProbeSql.Contains("SCHEMA_NAME()", StringComparison.Ordinal)
            && ServerProfile.ProbeSql.EndsWith(", SUSER_SID();", StringComparison.Ordinal),
            "MF-7c: ServerProfile.ProbeSql probes SCHEMA_NAME() at connect while keeping SUSER_SID() suffix");

        // Test real SqlService.BuildTsqlFormatCatalog & TryBuildTsqlFormatCatalog caching
        var fakeItems = new List<IndexedObject>(16_000);
        for (var t = 0; t < 2_000; t++)
        {
            var tbl = new IndexedObject("table", "tables", t == 0 ? "sales" : "dbo", t == 0 ? "Invoices" : $"Tbl_{t}", Modified: DateTime.UnixEpoch);
            fakeItems.Add(tbl);
            fakeItems.Add(DatabaseReader.Child(tbl, "column", "columns", "Id")!);
            fakeItems.Add(DatabaseReader.Child(tbl, "column", "columns", "Amount")!);
        }
        var dbIndex = new DatabaseIndex("AppDb", [.. fakeItems], 0, 0, 0);
        var swBuild = Stopwatch.StartNew();
        var builtCat = SqlService.BuildTsqlFormatCatalog(dbIndex.Table, hasChildren: true, defaultSchema: "sales", isCaseSensitiveOrBinary: false, CancellationToken.None);
        swBuild.Stop();
        check(builtCat.DefaultSchema == "sales"
            && builtCat.Tables.Count == 2_000
            && builtCat.FindUniqueTableInDefaultSchema("Invoices") is { Schema: "sales", Name: "Invoices", Columns.Count: 2 }
            && builtCat.FindTable(null, "Tbl_1") is null
            && swBuild.ElapsedMilliseconds < 2_000,
            $"MF-7d/Perf-4: BuildTsqlFormatCatalog builds 2k tables accurately in {swBuild.ElapsedMilliseconds}ms with real DefaultSchema");

        // End-to-end SqlService.TryBuildTsqlFormatCatalog + O(1) cache hit + invalidation + FormatSql wiring
        using (var liveSvc = new SqlService())
        {
            var connId = liveSvc.Register(
                "Server=unused;Database=SalesDb",
                ServerProfile.Fallback("16.0") with { DefaultSchema = "sales" },
                "SalesDb");
            var invTable = new IndexedObject("table", "tables", "sales", "Invoices");
            var invId = DatabaseReader.Child(invTable, "column", "columns", "InvoiceId")!;
            var invAmt = DatabaseReader.Child(invTable, "column", "columns", "Amount")!;
            liveSvc.Search.Held(connId).Put(new DatabaseIndex("SalesDb", ObjectTable.Of([invTable, invId, invAmt]), 0, 0, 0) { CaseSensitive = false });

            var cat1 = liveSvc.TryBuildTsqlFormatCatalog(connId, CancellationToken.None);
            var cat2 = liveSvc.TryBuildTsqlFormatCatalog(connId, CancellationToken.None);
            check(cat1 is not null && cat1.DefaultSchema == "sales" && ReferenceEquals(cat1, cat2),
                "MF-7e/Perf-4: SqlService.TryBuildTsqlFormatCatalog reads real DefaultSchema and hits O(1) cache on repeated calls");

            var rpcKnown = liveSvc.FormatSql(
                new FormatSqlArgs(
                    Sql: "SELECT InvoiceId FROM Invoices;",
                    Dialect: Providers.SqlServer,
                    ConnectionId: connId,
                    Options: JsonSerializer.SerializeToElement(new { qualifyDefaultSchema = "connectionDefault" }, WireJson),
                    Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = true }, WireJson)),
                CancellationToken.None);
            check(!rpcKnown.Aborted && rpcKnown.Report.Verified && rpcKnown.Report.Idempotent
                && rpcKnown.FormattedSql.Contains("FROM sales.Invoices;", StringComparison.Ordinal),
                $"MF-7f: SqlService.FormatSql end-to-end qualifies Invoices with session DefaultSchema=sales: {rpcKnown.AbortReason ?? rpcKnown.FormattedSql}");

            var rpcMissing = liveSvc.FormatSql(
                new FormatSqlArgs(
                    Sql: "SELECT Id FROM MissingTable;",
                    Dialect: Providers.SqlServer,
                    ConnectionId: connId,
                    Options: JsonSerializer.SerializeToElement(new { qualifyDefaultSchema = "connectionDefault" }, WireJson),
                    Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = true }, WireJson)),
                CancellationToken.None);
            check(!rpcMissing.Aborted && rpcMissing.Report.Verified && rpcMissing.Report.Idempotent
                && rpcMissing.FormattedSql.Contains("FROM MissingTable;", StringComparison.Ordinal)
                && !rpcMissing.FormattedSql.Contains("sales.MissingTable", StringComparison.Ordinal)
                && !rpcMissing.FormattedSql.Contains("dbo.MissingTable", StringComparison.Ordinal)
                && rpcMissing.Report.InactiveRules.Any(r => r.Rule == "qualifyDefaultSchema" && r.Reason == "requiresMetadata"),
                $"MF-7g: SqlService.FormatSql leaves unknown table unqualified and reports inactive rule: {rpcMissing.AbortReason ?? rpcMissing.FormattedSql}");

            // Swapping index ObjectTable invalidates cache
            var invTable2 = new IndexedObject("table", "tables", "sales", "Invoices");
            var ordTable2 = new IndexedObject("table", "tables", "sales", "Orders");
            liveSvc.Search.Held(connId).Put(new DatabaseIndex("SalesDb", ObjectTable.Of([invTable2, ordTable2]), 0, 0, 0) { CaseSensitive = false });
            var cat3 = liveSvc.TryBuildTsqlFormatCatalog(connId, CancellationToken.None);
            check(cat3 is not null && !ReferenceEquals(cat1, cat3) && cat3.Tables.Count == 2,
                "MF-7h/Perf-4: Swapping DatabaseIndex ObjectTable invalidates cached format catalog");

            // QOL-08 C1: FormatSqlArgs.Database overrides the connection's home DB so tabs switched to another DB qualify accurately
            var archOrders = new IndexedObject("table", "tables", "dbo", "ArchiveOrders");
            var archOrderId = DatabaseReader.Child(archOrders, "column", "columns", "ArchiveOrderId")!;
            var archCust = new IndexedObject("table", "tables", "dbo", "ArchiveCustomers");
            var archCustName = DatabaseReader.Child(archCust, "column", "columns", "CustomerName")!;
            liveSvc.Search.Held(connId).Put(new DatabaseIndex("ArchiveDb", ObjectTable.Of([archOrders, archOrderId, archCust, archCustName]), 0, 0, 0) { CaseSensitive = false });

            var overrideRes = liveSvc.FormatSql(
                new FormatSqlArgs(
                    Sql: "SELECT ArchiveOrderId, CustomerName FROM dbo.ArchiveOrders o JOIN dbo.ArchiveCustomers c ON o.ArchiveOrderId = c.CustomerName;",
                    Dialect: Providers.SqlServer,
                    ConnectionId: connId,
                    Database: "ArchiveDb",
                    EnabledClasses: JsonSerializer.SerializeToElement(new { layout = true, casing = false, normalize = false, rewrite = true }, WireJson),
                    Options: JsonSerializer.SerializeToElement(new { qualifyColumns = "qualify", qualifySingleTableExempt = false, colLayout = "preserve", clauseAlign = "preserve", nlAfterSelect = false }, WireJson),
                    Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = true }, WireJson)),
                CancellationToken.None);
            check(!overrideRes.Aborted && overrideRes.Report.Verified && overrideRes.Report.Idempotent
                && overrideRes.Report.ChangedTokensByClass.Rewrite == 2
                && overrideRes.FormattedSql.Contains("o.ArchiveOrderId", StringComparison.Ordinal)
                && overrideRes.FormattedSql.Contains("c.CustomerName", StringComparison.Ordinal),
                $"QOL-08 C1: FormatSqlArgs.Database qualifies against tab's active non-home DB ArchiveDb (got: {overrideRes.AbortReason ?? overrideRes.FormattedSql})");

            // QOL-08 C1/R2-M1 security boundary: reject empty, whitespace-only, control, lone surrogate, supplementary format, and >1024-char Database values
            var invalidDbs = new[] { "", "   ", "Bad\0Db", "Bad\nDb", "\uD800", "\uDB40\uDC01", new string('a', 1025) };
            var allRejected = true;
            foreach (var badDb in invalidDbs)
            {
                var caught = false;
                try
                {
                    _ = liveSvc.FormatSql(new FormatSqlArgs(Sql: "SELECT 1;", Dialect: Providers.SqlServer, ConnectionId: connId, Database: badDb), CancellationToken.None);
                }
                catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { caught = true; }
                allRejected &= caught;
            }
            check(allRejected, "QOL-08 R2 M1: FormatSqlArgs.Database rejects empty, blank, NUL/control, lone surrogate, supplementary format (U+E0001), and >1024-char values with INVALID_PARAMS");

            // QOL-08 R2 H2: T-SQL Layout-OFF in-place AST qualification and AS normalization preserve custom spaces/newlines verbatim without semicolonWith leak
            const string customTsql = "SELECT   ArchiveOrderId,  CustomerName   cname\n    FROM   dbo.ArchiveOrders   o\n    JOIN   dbo.ArchiveCustomers   c   ON   o.ArchiveOrderId = c.CustomerName";
            var tsqlQualOff = liveSvc.FormatSql(
                new FormatSqlArgs(
                    Sql: customTsql,
                    Dialect: Providers.SqlServer,
                    ConnectionId: connId,
                    Database: "ArchiveDb",
                    EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = false, normalize = false, rewrite = true }, WireJson),
                    Options: JsonSerializer.SerializeToElement(new { qualifyColumns = "qualify", qualifySingleTableExempt = false }, WireJson),
                    Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true }, WireJson)),
                CancellationToken.None);
            const string expectedTsqlQualOff = "SELECT   o.ArchiveOrderId,  c.CustomerName   cname\n    FROM   dbo.ArchiveOrders   o\n    JOIN   dbo.ArchiveCustomers   c   ON   o.ArchiveOrderId = c.CustomerName";
            check(!tsqlQualOff.Aborted && tsqlQualOff.Report.Verified && tsqlQualOff.Report.Idempotent
                && tsqlQualOff.Report.ChangedTokensByClass.Layout == 0
                && tsqlQualOff.Report.ChangedTokensByClass.Rewrite == 2
                && tsqlQualOff.FormattedSql == expectedTsqlQualOff,
                $"QOL-08 R2 H2: T-SQL Layout-OFF qualifyColumns preserves every space/newline byte-for-byte (got:\n{tsqlQualOff.FormattedSql})");

            var tsqlAsOff = liveSvc.FormatSql(
                new FormatSqlArgs(
                    Sql: customTsql,
                    Dialect: Providers.SqlServer,
                    ConnectionId: connId,
                    Database: "ArchiveDb",
                    EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = false, normalize = true, rewrite = false }, WireJson),
                    Options: JsonSerializer.SerializeToElement(new { tableAliasAs = "always", colAliasAs = "always", inequalityOp = "preserve", sqlBrackets = "preserve", normCommentSpace = false, commentStyle = "preserve" }, WireJson),
                    Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true }, WireJson)),
                CancellationToken.None);
            const string expectedTsqlAsOff = "SELECT   ArchiveOrderId,  CustomerName   AS cname\n    FROM   dbo.ArchiveOrders   AS o\n    JOIN   dbo.ArchiveCustomers   AS c   ON   o.ArchiveOrderId = c.CustomerName";
            check(!tsqlAsOff.Aborted && tsqlAsOff.Report.Verified && tsqlAsOff.Report.Idempotent
                && tsqlAsOff.Report.ChangedTokensByClass.Layout == 0
                && tsqlAsOff.Report.ChangedTokensByClass.Normalize == 3
                && tsqlAsOff.FormattedSql == expectedTsqlAsOff,
                $"QOL-08 R2 H2: T-SQL Layout-OFF Normalize AS Aliases preserves every space/newline byte-for-byte (got:\n{tsqlAsOff.FormattedSql})");

            const string cteWithSql = "SELECT 1\nWITH cte AS (SELECT 1 AS a) SELECT a FROM cte";
            var tsqlCteNoLeak = liveSvc.FormatSql(
                new FormatSqlArgs(
                    Sql: cteWithSql,
                    Dialect: Providers.SqlServer,
                    ConnectionId: connId,
                    Database: "ArchiveDb",
                    EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = false, normalize = true, rewrite = false }, WireJson),
                    Options: JsonSerializer.SerializeToElement(new { tableAliasAs = "always", colAliasAs = "always", inequalityOp = "preserve", sqlBrackets = "preserve", normCommentSpace = false, commentStyle = "preserve" }, WireJson),
                    Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true }, WireJson)),
                CancellationToken.None);
            check(!tsqlCteNoLeak.Aborted && !tsqlCteNoLeak.Changed && tsqlCteNoLeak.FormattedSql == cteWithSql,
                $"QOL-08 R2 H2: T-SQL Layout-OFF Normalize AS Aliases never leaks semicolonWith onto WITH cte (got:\n{tsqlCteNoLeak.FormattedSql})");

            // QOL-08 R3 C1: Layout-OFF qualifyColumns + autoGenAliases=initials must NOT emit phantom aliases and reports autoGenAliases:requiresLayout
            var r3c1 = liveSvc.FormatSql(
                new FormatSqlArgs(
                    Sql: "SELECT ArchiveOrderId FROM dbo.ArchiveOrders",
                    Dialect: Providers.SqlServer,
                    ConnectionId: connId,
                    Database: "ArchiveDb",
                    EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = false, normalize = false, rewrite = true }, WireJson),
                    Options: JsonSerializer.SerializeToElement(new { qualifyColumns = "qualify", qualifySingleTableExempt = false, autoGenAliases = "initials" }, WireJson),
                    Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true }, WireJson)),
                CancellationToken.None);
            check(!r3c1.Aborted && r3c1.Report.Verified && r3c1.Report.Idempotent
                && r3c1.FormattedSql == "SELECT ArchiveOrders.ArchiveOrderId FROM dbo.ArchiveOrders"
                && r3c1.Report.InactiveRules.Any(r => r.Rule == "autoGenAliases" && r.Reason == "requiresLayout"),
                $"QOL-08 R3 C1: T-SQL Layout-OFF qualifyColumns ignores autoGenAliases (no phantom alias) and reports requiresLayout (got: {r3c1.FormattedSql})");

            // QOL-08 R3 H1: Layout-OFF colAliasAs/tableAliasAs: omit with >=2 spaces on both sides of AS does not abort
            var r3h1 = liveSvc.FormatSql(
                new FormatSqlArgs(
                    Sql: "SELECT ArchiveOrderId   AS   oid FROM dbo.ArchiveOrders   AS   o",
                    Dialect: Providers.SqlServer,
                    ConnectionId: connId,
                    Database: "ArchiveDb",
                    EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = false, normalize = true, rewrite = false }, WireJson),
                    Options: JsonSerializer.SerializeToElement(new { colAliasAs = "omit", tableAliasAs = "omit", inequalityOp = "preserve", sqlBrackets = "preserve", normCommentSpace = false, commentStyle = "preserve" }, WireJson),
                    Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true }, WireJson)),
                CancellationToken.None);
            check(!r3h1.Aborted && r3h1.Report.Verified && r3h1.Report.Idempotent
                && r3h1.Report.ChangedTokensByClass.Layout == 0
                && r3h1.FormattedSql == "SELECT ArchiveOrderId   oid FROM dbo.ArchiveOrders   o",
                $"QOL-08 R3 H1: T-SQL Layout-OFF omit AS collapses trailing space run cleanly without abort (got: {r3h1.AbortReason ?? r3h1.FormattedSql})");

            // QOL-08 R3 M1: Deep 1,500-conjunct AND chain under Layout-OFF qualifyColumns runs iteratively without stack overflow
            var deepChain = "SELECT ArchiveOrderId FROM dbo.ArchiveOrders o WHERE " + string.Join(" AND ", Enumerable.Repeat("ArchiveOrderId > 0", 1500));
            var r3m1 = liveSvc.FormatSql(
                new FormatSqlArgs(
                    Sql: deepChain,
                    Dialect: Providers.SqlServer,
                    ConnectionId: connId,
                    Database: "ArchiveDb",
                    EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = false, normalize = false, rewrite = true }, WireJson),
                    Options: JsonSerializer.SerializeToElement(new { qualifyColumns = "qualify", qualifySingleTableExempt = false }, WireJson),
                    Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true }, WireJson)),
                CancellationToken.None);
            check(!r3m1.Aborted && r3m1.Report.Verified && r3m1.Report.ChangedTokensByClass.Rewrite == 1501,
                $"QOL-08 R3 M1: T-SQL Layout-OFF iterative spine handles 1,500-conjunct AND chain cleanly (aborted={r3m1.Aborted}, rw={r3m1.Report.ChangedTokensByClass.Rewrite})");

            // QOL-08 R3 M2: catalogInvalidatedByUse reports qualifyColumns:requiresMetadata and non-default module schema is respected
            var r3m2Use = liveSvc.FormatSql(
                new FormatSqlArgs(
                    Sql: "USE OtherDb;\nSELECT ArchiveOrderId FROM dbo.ArchiveOrders o;",
                    Dialect: Providers.SqlServer,
                    ConnectionId: connId,
                    Database: "ArchiveDb",
                    EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = false, normalize = false, rewrite = true }, WireJson),
                    Options: JsonSerializer.SerializeToElement(new { qualifyColumns = "qualify", qualifySingleTableExempt = false }, WireJson),
                    Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true }, WireJson)),
                CancellationToken.None);
            check(!r3m2Use.Aborted && !r3m2Use.Changed
                && r3m2Use.Report.InactiveRules.Any(r => r.Rule == "qualifyColumns" && r.Reason == "requiresMetadata"),
                $"QOL-08 R3 M2: Layout-OFF USE OtherDb reports qualifyColumns:requiresMetadata (got: {r3m2Use.FormattedSql})");

            var r3m2Proc = liveSvc.FormatSql(
                new FormatSqlArgs(
                    Sql: "CREATE PROCEDURE other_schema.P AS BEGIN SELECT ArchiveOrderId, CustomerName FROM ArchiveOrders JOIN ArchiveCustomers ON ArchiveOrders.ArchiveOrderId = ArchiveCustomers.CustomerName END",
                    Dialect: Providers.SqlServer,
                    ConnectionId: connId,
                    Database: "ArchiveDb",
                    EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = false, normalize = false, rewrite = true }, WireJson),
                    Options: JsonSerializer.SerializeToElement(new { qualifyColumns = "qualify", qualifySingleTableExempt = false }, WireJson),
                    Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true }, WireJson)),
                CancellationToken.None);
            check(!r3m2Proc.Aborted && !r3m2Proc.Changed
                && r3m2Proc.Report.InactiveRules.Any(r => r.Rule == "qualifyColumns" && r.Reason == "requiresMetadata"),
                $"QOL-08 R3 M2: Layout-OFF CREATE PROCEDURE in non-default schema pushes enclosing module schema (got: {r3m2Proc.FormattedSql})");

            // QOL-08 R3 L1: Legacy (SNAPSHOT) hint inside FROM is NOT qualified under Layout-OFF
            var r3l1 = liveSvc.FormatSql(
                new FormatSqlArgs(
                    Sql: "SELECT ArchiveOrderId FROM dbo.ArchiveOrders (SNAPSHOT)",
                    Dialect: Providers.SqlServer,
                    ConnectionId: connId,
                    Database: "ArchiveDb",
                    EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = false, normalize = false, rewrite = true }, WireJson),
                    Options: JsonSerializer.SerializeToElement(new { qualifyColumns = "qualify", qualifySingleTableExempt = false }, WireJson),
                    Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true }, WireJson)),
                CancellationToken.None);
            check(!r3l1.Aborted && r3l1.Report.Verified && r3l1.Report.Idempotent
                && r3l1.FormattedSql == "SELECT ArchiveOrders.ArchiveOrderId FROM dbo.ArchiveOrders (SNAPSHOT)",
                $"QOL-08 R3 L1: Layout-OFF preserves legacy (SNAPSHOT) table hint without misqualifying it (got: {r3l1.FormattedSql})");

            // QOL-08 R3 L3: Layout-OFF parseFailurePolicy=casingOnly rolls back normalize edits when AST parse fails
            var r3l3 = liveSvc.FormatSql(
                new FormatSqlArgs(
                    Sql: "select a from t where x != 1; SELECT FROM WHERE ???;",
                    Dialect: Providers.SqlServer,
                    ConnectionId: connId,
                    Database: "ArchiveDb",
                    EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = true, normalize = true, rewrite = false }, WireJson),
                    Options: JsonSerializer.SerializeToElement(new { tableAliasAs = "always", inequalityOp = "<>" }, WireJson),
                    Behavior: JsonSerializer.SerializeToElement(new { parseFailurePolicy = "casingOnly", insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true }, WireJson)),
                CancellationToken.None);
            check(!r3l3.Aborted && r3l3.Report.Verified
                && r3l3.FormattedSql.Contains("SELECT a FROM t WHERE x != 1;", StringComparison.Ordinal)
                && r3l3.Report.SkippedSpans.Any(s => s.Kind == "parseError"),
                $"QOL-08 R3 L3: Layout-OFF casingOnly rolls back normalize edits on parse error (got: {r3l3.FormattedSql})");
        }

        // ── MF-8 (Inline #8): forceBeginEnd: removeRedundant dangling ELSE guard across nested WHILE/IF ──
        const string danglingElseSql = "IF @a=1\nBEGIN\n  WHILE @b=1\n    IF @c=1 BREAK\nEND\nELSE\n  PRINT 1";
        foreach (var indentBlocks in new[] { false, true })
        {
            var deRes = Fmt(service, danglingElseSql,
                options: new { forceBeginEnd = "removeRedundant", indentBlocks },
                enabledClasses: new { layout = true, casing = true, normalize = true, rewrite = true });
            check(!deRes.Aborted && deRes.Report.Verified && deRes.Report.Idempotent
                && deRes.FormattedSql.Contains("BEGIN", StringComparison.Ordinal)
                && deRes.FormattedSql.Contains("END", StringComparison.Ordinal),
                $"MF-8 (indentBlocks={indentBlocks}): removeRedundant keeps BEGIN..END when inner WHILE/IF has unmatched IF before ELSE: {deRes.AbortReason ?? deRes.FormattedSql}");
        }

        // ── MF-9 (Inline #13): Verifier accepts repeated identical semicolon-less statements ──
        var repSet20 = "declare @x int = 0\n" + string.Concat(Enumerable.Repeat("set @x = @x + 1\n", 20)) + "select @x";
        var repSet200 = "declare @x int = 0\n" + string.Concat(Enumerable.Repeat("set @x = @x + 1\n", 200)) + "select @x";
        var repFetch50 = string.Concat(Enumerable.Repeat("fetch next from c into @a, @b\n", 50));
        var repPrint100 = string.Concat(Enumerable.Repeat("print 'step'\n", 100));
        var repSelect1000 = string.Concat(Enumerable.Range(1, 1_000).Select(n => $"select {n}\n"));
        foreach (var (name, sql) in new[]
        {
            ("20x SET", repSet20),
            ("200x SET", repSet200),
            ("50x FETCH", repFetch50),
            ("100x PRINT", repPrint100),
            ("1000x SELECT n", repSelect1000)
        })
        {
            var r = Fmt(service, sql);
            check(!r.Aborted && r.Report.Verified && r.Report.Idempotent,
                $"MF-9: Verifier passes on repeated statements ({name}): {r.AbortReason ?? "ok"}");
        }

        // ── MF-10 (Inline #10): Comments inside statements stay in place (never moved below statement) ──
        var ifComments = Fmt(service, "if @a = 1 -- cond\n select 1 -- body\nelse -- else\n select 2");
        check(!ifComments.Aborted && ifComments.Report.Verified && ifComments.Report.Idempotent
            && HasCommentsInRelativeOrder("if @a = 1 -- cond\n select 1 -- body\nelse -- else\n select 2", ifComments.FormattedSql)
            && ifComments.FormattedSql.IndexOf("-- cond", StringComparison.Ordinal) < ifComments.FormattedSql.IndexOf("SELECT 1", StringComparison.Ordinal)
            && ifComments.FormattedSql.IndexOf("-- body", StringComparison.Ordinal) < ifComments.FormattedSql.IndexOf("ELSE", StringComparison.Ordinal)
            && ifComments.FormattedSql.IndexOf("-- else", StringComparison.Ordinal) < ifComments.FormattedSql.IndexOf("SELECT 2", StringComparison.Ordinal),
            $"MF-10a: IF/ELSE interior comments stay attached in exact relative order: {ifComments.AbortReason ?? ifComments.FormattedSql}");

        var insComments = Fmt(service, "insert into t (a, -- first\n b) values (1, -- one\n 2)");
        check(!insComments.Aborted && insComments.Report.Verified && insComments.Report.Idempotent
            && insComments.FormattedSql.IndexOf("-- first", StringComparison.Ordinal) < insComments.FormattedSql.IndexOf("b", StringComparison.Ordinal)
            && insComments.FormattedSql.IndexOf("-- one", StringComparison.Ordinal) < insComments.FormattedSql.IndexOf("2", StringComparison.Ordinal),
            $"MF-10b: INSERT column & VALUES interior comments stay attached in exact relative order: {insComments.AbortReason ?? insComments.FormattedSql}");

        var preSemiComment = Fmt(service, "select 1 -- c\n;");
        check(!preSemiComment.Aborted && preSemiComment.Report.Verified && preSemiComment.Report.Idempotent
            && preSemiComment.FormattedSql.IndexOf("-- c", StringComparison.Ordinal) < preSemiComment.FormattedSql.IndexOf(';', StringComparison.Ordinal),
            $"MF-10c: Comment before statement semicolon stays before `;`: {preSemiComment.AbortReason ?? preSemiComment.FormattedSql}");

        // ── MF-11 (Inline #9): IF/ELSE/WHILE bodies without BEGIN indent on their first line ──
        var ifIndent = Fmt(service, "if @x = 1 update t set a = 1 else update t set a = 2");
        check(!ifIndent.Aborted && ifIndent.Report.Verified && ifIndent.Report.Idempotent
            && ifIndent.FormattedSql == "IF @x = 1\n    UPDATE t\n    SET\n        a = 1;\nELSE\n    UPDATE t\n    SET\n        a = 2;",
            $"MF-11a: Unblocked IF/ELSE body indents first line: {ifIndent.AbortReason ?? ifIndent.FormattedSql}");

        var whileIndent = Fmt(service, "while @i < 10 set @i = @i + 1");
        check(!whileIndent.Aborted && whileIndent.Report.Verified && whileIndent.Report.Idempotent
            && whileIndent.FormattedSql == "WHILE @i < 10\n    SET @i = @i + 1;",
            $"MF-11b: Unblocked WHILE body indents first line: {whileIndent.AbortReason ?? whileIndent.FormattedSql}");

        // ── MF-12 (Inline #11): Default typeCase does not recase user-defined types; READONLY is cased ──
        var udtDecl = Fmt(service, "declare @x dbo.OrderList, @y MyUdt, @z PhoneNumber, @s SYSNAME, @g GEOGRAPHY, @h HIERARCHYID, @m XML;");
        check(!udtDecl.Aborted && udtDecl.Report.Verified && udtDecl.Report.Idempotent
            && udtDecl.FormattedSql.Contains("dbo.OrderList", StringComparison.Ordinal)
            && udtDecl.FormattedSql.Contains("MyUdt", StringComparison.Ordinal)
            && udtDecl.FormattedSql.Contains("PhoneNumber", StringComparison.Ordinal)
            && udtDecl.FormattedSql.Contains("sysname", StringComparison.Ordinal)
            && udtDecl.FormattedSql.Contains("geography", StringComparison.Ordinal)
            && udtDecl.FormattedSql.Contains("hierarchyid", StringComparison.Ordinal)
            && udtDecl.FormattedSql.Contains("xml", StringComparison.Ordinal),
            $"MF-12a: typeCase preserves UDT casing while casing system UDTs (sysname/geography/hierarchyid/xml): {udtDecl.AbortReason ?? udtDecl.FormattedSql}");

        var tvpProc = Fmt(service, "create procedure dbo.p @rows dbo.OrderTVP readonly as select 1;");
        check(!tvpProc.Aborted && tvpProc.Report.Verified && tvpProc.Report.Idempotent
            && tvpProc.FormattedSql.Contains("dbo.OrderTVP READONLY", StringComparison.Ordinal),
            $"MF-12b: TVP parameter preserves UDT case and upper-cases READONLY: {tvpProc.AbortReason ?? tvpProc.FormattedSql}");

        // ── MF-13 (Inline #12): Multi-line block comment with trailing spaces preserves exact interior whitespace ──
        const string headerBlock = "/* header \n   author: x  \n*/\nselect 1";
        var headerRes = Fmt(service, headerBlock);
        check(!headerRes.Aborted && headerRes.Report.Verified && headerRes.Report.Idempotent
            && headerRes.FormattedSql.StartsWith("/* header \n   author: x  \n*/\nSELECT 1;", StringComparison.Ordinal),
            $"MF-13a: Multi-line block comment with trailing spaces formats cleanly without aborting: {headerRes.AbortReason ?? headerRes.FormattedSql}");

        const string goBlock = "select 3\n/* \ngo\n*/\nselect 4";
        var goBlockRes = Fmt(service, goBlock);
        check(!goBlockRes.Aborted && goBlockRes.Report.Verified && goBlockRes.Report.Idempotent
            && goBlockRes.FormattedSql.Contains("/* \ngo\n*/", StringComparison.Ordinal),
            $"MF-13b: Multi-line block comment containing GO and trailing space stays verbatim: {goBlockRes.AbortReason ?? goBlockRes.FormattedSql}");

        // ── SF-1 (Inline #14): Labels preserve casing consistently with GOTO ──
        var labelRes = Fmt(service, "Retry:\nselect 1;\ngoto Retry;");
        check(!labelRes.Aborted && labelRes.Report.Verified && labelRes.Report.Idempotent
            && labelRes.FormattedSql.Contains("Retry:", StringComparison.Ordinal)
            && labelRes.FormattedSql.Contains("GOTO Retry;", StringComparison.Ordinal),
            $"SF-1: Label definition preserves case matching GOTO: {labelRes.AbortReason ?? labelRes.FormattedSql}");

        // ── SF-4: verifyFormattingOutput:false reports verified=false and idempotent=false ──
        var unverifiedRes = Fmt(service, "select 1", behavior: new { insertFinalNewline = false, verifyFormattingOutput = false });
        check(!unverifiedRes.Aborted && !unverifiedRes.Report.Verified && !unverifiedRes.Report.Idempotent
            && unverifiedRes.FormattedSql == "SELECT 1;",
            $"SF-4: verifyFormattingOutput:false honestly reports verified=false, idempotent=false: verified={unverifiedRes.Report.Verified}");

        // ── Nits 1, 2, 3 ──
        var nitOutput = Fmt(service, "merge into dbo.Orders as t using dbo.Customers as s on t.CustomerId = s.Id when matched then update set t.Total = 1 output $action, inserted.id;");
        check(!nitOutput.Aborted && nitOutput.Report.Verified && nitOutput.Report.Idempotent
            && nitOutput.FormattedSql.Contains("OUTPUT $action", StringComparison.Ordinal),
            $"Nit-1a: OUTPUT keyword cased properly: {nitOutput.AbortReason ?? nitOutput.FormattedSql}");

        var nitWindow = Fmt(service, "select sum(Total) over (partition by CustomerId order by OrderDate rows between unbounded preceding and current row) from dbo.Orders;");
        check(!nitWindow.Aborted && nitWindow.Report.Verified && nitWindow.Report.Idempotent
            && nitWindow.FormattedSql.Contains("PARTITION BY CustomerId", StringComparison.Ordinal)
            && nitWindow.FormattedSql.Contains("ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW", StringComparison.Ordinal),
            $"Nit-1b: OVER PARTITION BY & window frame keywords cased properly: {nitWindow.AbortReason ?? nitWindow.FormattedSql}");

        var nitSetQi = Fmt(service, "set quoted_identifier off;");
        check(!nitSetQi.Aborted && nitSetQi.Report.Verified && nitSetQi.Report.Idempotent
            && nitSetQi.FormattedSql == "SET QUOTED_IDENTIFIER OFF;",
            $"Nit-1c: SET QUOTED_IDENTIFIER OFF cased properly: {nitSetQi.AbortReason ?? nitSetQi.FormattedSql}");

        var nitExec = Fmt(service, "exec p @a = 1;");
        var nitExecStrict = Fmt(service, "exec dbo.p @a = 1;", options: new { tsqlSynExec = "execute", sqlBrackets = "always" });
        check(!nitExec.Aborted && nitExec.Report.Verified && nitExec.Report.Idempotent
            && nitExec.FormattedSql == "EXEC p @a = 1;"
            && !nitExecStrict.Aborted && nitExecStrict.Report.Verified && nitExecStrict.Report.Idempotent
            && nitExecStrict.FormattedSql == "EXECUTE [dbo].[p] @a = 1;",
            $"Nit-2: Inline EXEC named arguments preserve space after `=`: {nitExec.FormattedSql} | {nitExecStrict.FormattedSql}");

        var nit4Part = Fmt(service, "select * from srv.db.dbo.t;", options: new { sqlBrackets = "always" });
        check(!nit4Part.Aborted && nit4Part.Report.Verified && nit4Part.Report.Idempotent
            && nit4Part.FormattedSql.Contains("FROM [srv].[db].[dbo].[t];", StringComparison.Ordinal),
            $"Nit-3: Strict sqlBrackets:always brackets all four parts of srv.db.dbo.t: {nit4Part.AbortReason ?? nit4Part.FormattedSql}");
    }

    private static void PostReviewAdversarialRegressionChecks(SqlFormatService service, Action<bool, string> check)
    {
        // ── H1: Pre-semicolon line comments on fallback statements do NOT swallow `;` ──
        var h1Drop = Fmt(service, "DROP TABLE t -- c\n;");
        check(!h1Drop.Aborted && h1Drop.Report.Verified && h1Drop.Report.Idempotent
            && h1Drop.FormattedSql.Contains("-- c\n;", StringComparison.Ordinal)
            && !h1Drop.FormattedSql.Contains("-- c;", StringComparison.Ordinal),
            $"H1a: Fallback statement DROP TABLE preserves `;` on line after `-- c`: {h1Drop.AbortReason ?? h1Drop.FormattedSql}");

        var h1SelectFallback = Fmt(service, "SELECT /* x */ 1 -- c\n;");
        check(!h1SelectFallback.Aborted && h1SelectFallback.Report.Verified && h1SelectFallback.Report.Idempotent
            && h1SelectFallback.FormattedSql.Contains("/* x */", StringComparison.Ordinal)
            && h1SelectFallback.FormattedSql.Contains("-- c\n;", StringComparison.Ordinal)
            && !h1SelectFallback.FormattedSql.Contains("-- c;", StringComparison.Ordinal),
            $"H1b: Rollback SELECT /* x */ 1 -- c preserves `;` after `-- c`: {h1SelectFallback.AbortReason ?? h1SelectFallback.FormattedSql}");

        // ── H2: asRight select-list alias formatter preserves line and multi-line comments ──
        var h2Line = Fmt(service, "SELECT a -- comment\n AS x FROM dbo.t;");
        check(!h2Line.Aborted && h2Line.Report.Verified && h2Line.Report.Idempotent
            && h2Line.FormattedSql.Contains("-- comment\n", StringComparison.Ordinal)
            && h2Line.FormattedSql.Contains("AS x", StringComparison.Ordinal)
            && !h2Line.FormattedSql.Contains("-- comment AS x", StringComparison.Ordinal),
            $"H2a: SELECT a -- comment\\n AS x keeps comment without commenting out AS x: {h2Line.AbortReason ?? h2Line.FormattedSql}");

        var h2Multi = Fmt(service, "SELECT a /* line1\nline2 */ AS x FROM dbo.t;");
        check(!h2Multi.Aborted && h2Multi.Report.Verified && h2Multi.Report.Idempotent
            && h2Multi.FormattedSql.Contains("/* line1\nline2 */", StringComparison.Ordinal)
            && h2Multi.FormattedSql.Contains("AS x", StringComparison.Ordinal),
            $"H2b: SELECT a /* multi-line */ AS x preserves multi-line block comment: {h2Multi.AbortReason ?? h2Multi.FormattedSql}");

        // ── H3: Interior-comment rollback keeps leading `;` on `;WITH` CTEs ──
        var h3SemiWith = Fmt(service, ";WITH c AS (SELECT /* interior */ 1 AS a) SELECT a FROM c;",
            options: new { semicolonWith = "always" });
        check(!h3SemiWith.Aborted && h3SemiWith.Report.Verified && h3SemiWith.Report.Idempotent
            && h3SemiWith.FormattedSql.TrimStart().StartsWith(";WITH", StringComparison.OrdinalIgnoreCase)
            && h3SemiWith.FormattedSql.Contains("/* interior */", StringComparison.Ordinal),
            $"H3: Interior-comment rollback preserves leading `;` on `;WITH` CTE: {h3SemiWith.AbortReason ?? h3SemiWith.FormattedSql}");

        // ── M1: IsCompleteStatementRange masks SQLCMD & requires endMatched ──
        const string m1SqlCmdRange = ":r init.sql\nselect \"admin\", a from dbo.t";
        var m1RangeRes = service.Format(new FormatSqlArgs(
            Sql: m1SqlCmdRange,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(2, 1, 2, 31),
            Options: JsonSerializer.SerializeToElement(new { sqlBrackets = "always" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = true }, WireJson)));
        check(!m1RangeRes.Aborted && m1RangeRes.Report.Verified && m1RangeRes.Report.Idempotent
            && m1RangeRes.FormattedSql.Contains("SELECT\n", StringComparison.Ordinal)
            && m1RangeRes.FormattedSql.Contains("\"admin\"", StringComparison.Ordinal)
            && !m1RangeRes.FormattedSql.Contains("[admin]", StringComparison.Ordinal)
            && m1RangeRes.FormattedSql.Contains("[dbo].[t]", StringComparison.Ordinal),
            $"M1a: Range inside SQLCMD script uses full TsqlFormatter AST layout while honoring Unknown QI: {m1RangeRes.AbortReason ?? m1RangeRes.FormattedSql}");

        const string m1BeginEnd = "BEGIN\n    SELECT 1;\nEND";
        check(!TsqlFormatter.IsCompleteStatementRange(m1BeginEnd, m1BeginEnd.IndexOf("SELECT", StringComparison.Ordinal), m1BeginEnd.Length, QuotedIdentifierState.On, CancellationToken.None),
            "M1b: Selecting `SELECT 1;\\nEND` without `BEGIN` is rejected as incomplete statement range (endMatched)");

        const string m1IfElse = "IF @a = 1\n    SELECT 1\nELSE\n    SELECT 2;";
        check(!TsqlFormatter.IsCompleteStatementRange(m1IfElse, m1IfElse.IndexOf("SELECT 1", StringComparison.Ordinal), m1IfElse.IndexOf("ELSE", StringComparison.Ordinal) + 4, QuotedIdentifierState.On, CancellationToken.None),
            "M1c: Selecting `SELECT 1\\nELSE` is rejected as incomplete statement range (endMatched)");

        // ── M2: Full-document `:r` SQLCMD includes transition QI to Unknown until explicit SET QI ──
        const string m2IncludeDoc = ":r init.sql\nGO\nSELECT \"admin\" FROM dbo.t;";
        foreach (var bracketMode in new[] { "always", "strip" })
        {
            var m2Res = Fmt(service, m2IncludeDoc, options: new { sqlBrackets = bracketMode });
            check(!m2Res.Aborted && m2Res.Report.Verified && m2Res.Report.Idempotent
                && m2Res.FormattedSql.Contains("\"admin\"", StringComparison.Ordinal)
                && !m2Res.FormattedSql.Contains("[admin]", StringComparison.Ordinal),
                $"M2a ({bracketMode}): Full-document `:r` sets QI=Unknown and protects \"admin\": {m2Res.AbortReason ?? m2Res.FormattedSql}");
        }

        const string m2ResetDoc = ":r init.sql\nGO\nSET QUOTED_IDENTIFIER ON\nGO\nSELECT \"admin\" FROM dbo.t;";
        var m2ResetRes = Fmt(service, m2ResetDoc, options: new { sqlBrackets = "always" });
        check(!m2ResetRes.Aborted && m2ResetRes.Report.Verified && m2ResetRes.Report.Idempotent
            && m2ResetRes.FormattedSql.Contains("[admin]", StringComparison.Ordinal),
            $"M2b: Explicit SET QUOTED_IDENTIFIER ON after `:r` restores QI=On: {m2ResetRes.AbortReason ?? m2ResetRes.FormattedSql}");

        // ── M3: Multi-line block comment with trailing spaces inside AlignBreakRow ──
        const string m3AlignedBlockComment = "CREATE TABLE dbo.t (\n    a int,\n    /* header   \n       detail   \n    */\n    b varchar(10)\n);";
        var m3Res = Fmt(service, m3AlignedBlockComment,
            options: new { alignDdl = true },
            behavior: new { insertFinalNewline = false, verifyFormattingOutput = true, trimTrailingWhitespace = true });
        check(!m3Res.Aborted && m3Res.Report.Verified && m3Res.Report.Idempotent
            && m3Res.FormattedSql.Contains("/* header   \n       detail   \n    */", StringComparison.Ordinal),
            $"M3a: Multi-line block comment with trailing spaces inside aligned CREATE TABLE stays verbatim: {m3Res.AbortReason ?? m3Res.FormattedSql}");

        const string m3AlignedSelect = "SELECT\n    a AS ShortCol,\n    /* header   \n       detail   \n    */\n    bb AS LongerCol\nFROM dbo.t;";
        var m3SelRes = Fmt(service, m3AlignedSelect,
            options: new { alignAs = true },
            behavior: new { insertFinalNewline = false, verifyFormattingOutput = true, trimTrailingWhitespace = true });
        check(!m3SelRes.Aborted && m3SelRes.Report.Verified && m3SelRes.Report.Idempotent
            && m3SelRes.FormattedSql.Contains("/* header   \n       detail   \n    */", StringComparison.Ordinal),
            $"M3b: Multi-line block comment with trailing spaces inside aligned SELECT stays verbatim: {m3SelRes.AbortReason ?? m3SelRes.FormattedSql}");

        // ── M4: Weak catalog cache allows evicted ObjectTable GC without DisconnectAsync ──
        using (var weakSvc = new SqlService())
        {
            var weakConn = weakSvc.Register("Server=unused;Database=GcDb", ServerProfile.Fallback("16.0") with { DefaultSchema = "sales" }, "GcDb");
            WeakReference CreateAndSwap()
            {
                var t1 = ObjectTable.Of([new IndexedObject("table", "tables", "sales", "OldTbl")]);
                weakSvc.Search.Held(weakConn).Put(new DatabaseIndex("GcDb", t1, 0, 0, 0) { CaseSensitive = false });
                var c1 = weakSvc.TryBuildTsqlFormatCatalog(weakConn, CancellationToken.None);
                var c2 = weakSvc.TryBuildTsqlFormatCatalog(weakConn, CancellationToken.None);
                check(c1 is not null && ReferenceEquals(c1, c2), "M4a: ConditionalWeakTable hits O(1) cache for live ObjectTable");

                // Swap with a new ObjectTable so t1 is no longer referenced by ObjectSearchService
                var t2 = ObjectTable.Of([new IndexedObject("table", "tables", "sales", "NewTbl")]);
                weakSvc.Search.Held(weakConn).Put(new DatabaseIndex("GcDb", t2, 0, 0, 0) { CaseSensitive = false });
                var c3 = weakSvc.TryBuildTsqlFormatCatalog(weakConn, CancellationToken.None);
                check(c3 is not null && !ReferenceEquals(c1, c3) && c3.FindUniqueTableInDefaultSchema("NewTbl") is not null,
                    "M4b: Swapping ObjectTable returns fresh catalog");
                return new WeakReference(t1);
            }

            var weakOld = CreateAndSwap();
            GC.Collect();
            GC.WaitForPendingFinalizers();
            GC.Collect();
            check(!weakOld.IsAlive, "M4c: Evicted ObjectTable is GC-eligible (not pinned by formatCatalogCache)");
        }

        // ── M5: ORDER BY <select-alias> COLLATE preserved + nested paren/UNION CollectSelectListAliases ──
        var m5Collate = Fmt(service, "SELECT o.Id AS Name FROM dbo.Orders o ORDER BY Name COLLATE Latin1_General_CS_AS;",
            options: new { qualifyColumns = "qualify", qualifySingleTableExempt = false },
            catalog: CiCatalog);
        check(!m5Collate.Aborted && m5Collate.Report.Verified && m5Collate.Report.Idempotent
            && m5Collate.FormattedSql.Contains("ORDER BY Name COLLATE Latin1_General_CS_AS;", StringComparison.Ordinal),
            $"M5a: ORDER BY select alias preserves COLLATE without qualifying: {m5Collate.AbortReason ?? m5Collate.FormattedSql}");

        var m5NestedUnion = Fmt(service, "((SELECT o.Id AS Total FROM dbo.Orders o) UNION ALL (SELECT o.Id FROM dbo.Orders o)) ORDER BY Total;",
            options: new { qualifyColumns = "qualify", qualifySingleTableExempt = false },
            catalog: CiCatalog);
        check(!m5NestedUnion.Aborted && m5NestedUnion.Report.Verified && m5NestedUnion.Report.Idempotent
            && m5NestedUnion.FormattedSql.Contains("ORDER BY Total;", StringComparison.Ordinal)
            && !m5NestedUnion.FormattedSql.Contains("ORDER BY o.Total", StringComparison.Ordinal),
            $"M5b: Nested parenthesized UNION preserves ORDER BY select-list alias: {m5NestedUnion.AbortReason ?? m5NestedUnion.FormattedSql}");

        // ── M6: Outer autoGenAliases never collides with explicit alias in correlated subquery ──
        var m6Shadow = Fmt(service,
            "SELECT Orders.Id FROM dbo.Orders WHERE EXISTS (SELECT 1 FROM dbo.Customers AS o WHERE o.ParentId = Orders.Id);",
            options: new { autoGenAliases = "initials" },
            catalog: CiCatalog);
        check(!m6Shadow.Aborted && m6Shadow.Report.Verified && m6Shadow.Report.Idempotent
            && m6Shadow.FormattedSql.Contains("FROM dbo.Orders o1", StringComparison.Ordinal)
            && m6Shadow.FormattedSql.Contains("WHERE o.ParentId = o1.Id", StringComparison.Ordinal)
            && !m6Shadow.FormattedSql.Contains("WHERE o.ParentId = o.Id", StringComparison.Ordinal),
            $"M6: Outer autoGenAliases avoids shadowing inner explicit alias `o`: {m6Shadow.AbortReason ?? m6Shadow.FormattedSql}");

        // ── L1: 2,000-branch ELSE IF chain survives 1 MB stack + 50-branch ELSE IF formats iteratively ──
        var sbElseIf2k = new StringBuilder("IF @x = 0 SELECT 0");
        for (var k = 1; k <= 2_000; k++)
            sbElseIf2k.Append(" ELSE IF @x = ").Append(k).Append(" SELECT ").Append(k);
        var elseIf2kSql = sbElseIf2k.Append(';').ToString();
        Exception? elseIfErr = null;
        FormatSqlResult? elseIf2kRes = null;
        var elseIfThread = new Thread(() =>
        {
            try { elseIf2kRes = Fmt(service, elseIf2kSql); }
            catch (Exception ex) { elseIfErr = ex; }
        }, maxStackSize: 1024 * 1024);
        elseIfThread.Start();
        elseIfThread.Join();
        check(elseIfErr is null && elseIf2kRes is not null && elseIf2kRes.Report.SkippedSpans.Count > 0,
            $"L1a: 2,000-branch ELSE IF chain fails closed cleanly on 1 MB stack: {elseIfErr?.Message ?? "ok"}");

        var sbElseIf50 = new StringBuilder("IF @x = 0 SELECT 0");
        for (var k = 1; k <= 50; k++)
            sbElseIf50.Append(" ELSE IF @x = ").Append(k).Append(" SELECT ").Append(k);
        var elseIf50Res = Fmt(service, sbElseIf50.Append(';').ToString());
        check(!elseIf50Res.Aborted && elseIf50Res.Report.Verified && elseIf50Res.Report.Idempotent
            && elseIf50Res.FormattedSql.Contains("ELSE IF @x = 50", StringComparison.Ordinal),
            $"L1b: 50-branch ELSE IF ladder formats iteratively and idempotently: {elseIf50Res.AbortReason ?? "ok"}");

        // ── L2a: Multi-statement TVF TableValuedFunctionReturnType recognized in CollectBatchLocalTables ──
        const string l2Tvf = "CREATE FUNCTION dbo.f()\nRETURNS @res TABLE (Id int, Name varchar(50))\nAS\nBEGIN\n    SELECT Id FROM @res r;\n    RETURN;\nEND;";
        var l2Parser = new TSql180Parser(initialQuotedIdentifiers: true);
        TSqlFragment l2Frag;
        using (var sr = new StringReader(l2Tvf))
            l2Frag = l2Parser.Parse(sr, out var l2Errs);
        var l2Rules = new TsqlScopeAndRewriteRules(
            SqlFormatOptionsParser.ParseOptions(SqlFormatDialect.Tsql, null, null),
            new FormatEnabledClasses(Layout: true, Casing: true, Normalize: true, Rewrite: true),
            new HashSet<string>(StringComparer.OrdinalIgnoreCase),
            CiCatalog,
            l2Frag);
        var innerSel = TsqlCasingRules.EnumerateStatementsIterative(l2Frag).OfType<SelectStatement>().First();
        var innerSpec = (QuerySpecification)innerSel.QueryExpression;
        var l2Scope = l2Rules.BuildScope(innerSpec.FromClause.TableReferences, cteColumns: null);
        check(l2Scope.Sources.Count == 1 && l2Scope.Sources[0].ColumnsComplete
            && l2Scope.Sources[0].Columns.Contains("Id", StringComparer.OrdinalIgnoreCase)
            && l2Scope.Sources[0].Columns.Contains("Name", StringComparer.OrdinalIgnoreCase),
            "L2a: TVF RETURNS @res TABLE columns collected in CollectBatchLocalTables");

        // ── L2b: Explicit SET QUOTED_IDENTIFIER ON after `:r` wins in SliceRange ──
        const string l2RangeAfterInclude = ":r init.sql\nSET QUOTED_IDENTIFIER ON\nSELECT \"admin\" FROM dbo.t;";
        var l2RangeRes = service.Format(new FormatSqlArgs(
            Sql: l2RangeAfterInclude,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(3, 1, 3, 27),
            Options: JsonSerializer.SerializeToElement(new { sqlBrackets = "always" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = true }, WireJson)));
        check(!l2RangeRes.Aborted && l2RangeRes.Report.Verified && l2RangeRes.Report.Idempotent
            && l2RangeRes.FormattedSql.Contains("[admin]", StringComparison.Ordinal),
            $"L2b: Explicit SET QUOTED_IDENTIFIER ON after `:r` overrides Unknown QI in SliceRange: {l2RangeRes.AbortReason ?? l2RangeRes.FormattedSql}");

        // ── Round 2 M1: ExplicitAliasCollector handles 20,000-term AND chain iteratively on 1 MB stack ──
        var sb20kAndAutoAlias = new StringBuilder("SELECT Id FROM dbo.Orders WHERE 1 = 1");
        for (var k = 0; k < 20_000; k++)
            sb20kAndAutoAlias.Append(" AND 1 = 1");
        var and20kAutoSql = sb20kAndAutoAlias.Append(';').ToString();
        Exception? and20kErr = null;
        FormatSqlResult? and20kRes = null;
        var and20kThread = new Thread(() =>
        {
            try { and20kRes = Fmt(service, and20kAutoSql, options: new { autoGenAliases = "initials" }, catalog: CiCatalog); }
            catch (Exception ex) { and20kErr = ex; }
        }, maxStackSize: 1024 * 1024);
        and20kThread.Start();
        and20kThread.Join();
        check(and20kErr is null && and20kRes is not null && !and20kRes.Aborted
            && and20kRes.Report.Verified && and20kRes.Report.Idempotent
            && and20kRes.FormattedSql.Contains("FROM dbo.Orders o", StringComparison.Ordinal),
            $"R2-M1: 20,000-term AND chain with autoGenAliases:initials formats cleanly on 1 MB stack without visitor recursion: {and20kErr?.Message ?? and20kRes?.AbortReason ?? "ok"}");

        // ── Round 2 L1: IF / WHILE predicates avoid shadowing inner explicit aliases under autoGenAliases ──
        var r2IfPred = Fmt(service,
            "IF EXISTS (SELECT Orders.Id FROM dbo.Orders WHERE EXISTS (SELECT 1 FROM dbo.Customers AS o WHERE o.ParentId = Orders.Id)) PRINT 1;",
            options: new { autoGenAliases = "initials" },
            catalog: CiCatalog);
        check(!r2IfPred.Aborted && r2IfPred.Report.Verified && r2IfPred.Report.Idempotent
            && r2IfPred.FormattedSql.Contains("FROM dbo.Orders o1", StringComparison.Ordinal)
            && r2IfPred.FormattedSql.Contains("WHERE o.ParentId = o1.Id", StringComparison.Ordinal)
            && !r2IfPred.FormattedSql.Contains("WHERE o.ParentId = o.Id", StringComparison.Ordinal),
            $"R2-L1a: IF predicate subquery autoGenAliases avoids shadowing inner explicit alias `o`: {r2IfPred.AbortReason ?? r2IfPred.FormattedSql}");

        var r2WhilePred = Fmt(service,
            "WHILE EXISTS (SELECT Orders.Id FROM dbo.Orders WHERE EXISTS (SELECT 1 FROM dbo.Customers AS o WHERE o.ParentId = Orders.Id)) BREAK;",
            options: new { autoGenAliases = "initials" },
            catalog: CiCatalog);
        check(!r2WhilePred.Aborted && r2WhilePred.Report.Verified && r2WhilePred.Report.Idempotent
            && r2WhilePred.FormattedSql.Contains("FROM dbo.Orders o1", StringComparison.Ordinal)
            && r2WhilePred.FormattedSql.Contains("WHERE o.ParentId = o1.Id", StringComparison.Ordinal)
            && !r2WhilePred.FormattedSql.Contains("WHERE o.ParentId = o.Id", StringComparison.Ordinal),
            $"R2-L1b: WHILE predicate subquery autoGenAliases avoids shadowing inner explicit alias `o`: {r2WhilePred.AbortReason ?? r2WhilePred.FormattedSql}");
    }

    private static async Task Round2ReviewRegressionChecksAsync(SqlFormatService service, Action<bool, string> check)
    {
        // ── R2-MF1: 250k `+` chain, 250k string concat, and 50k right-nested JOIN fail closed without StackOverflow ──
        var plus250k = "SELECT 1" + string.Concat(Enumerable.Repeat("+1", 250_000));
        var plus250kRes = Fmt(service, plus250k);
        check(!plus250kRes.Aborted && plus250kRes.Report.SkippedSpans.Count > 0,
            $"R2-MF1a: 250k-term `+` chain fails closed as skipped span without StackOverflow: {plus250kRes.AbortReason ?? "ok"}");

        var concat240k = "SELECT 'a'" + string.Concat(Enumerable.Repeat("+'a'", 240_000));
        var concat240kRes = Fmt(service, concat240k);
        check(!concat240kRes.Aborted && concat240kRes.Report.SkippedSpans.Count > 0,
            $"R2-MF1b: 240k-term string concat fails closed as skipped span without StackOverflow: {concat240kRes.AbortReason ?? "ok"}");

        var sbRightJoin = new StringBuilder(950_000);
        sbRightJoin.Append("SELECT 1 FROM t0");
        for (var j = 1; j <= 50_000; j++) sbRightJoin.Append(" JOIN t").Append(j);
        for (var j = 1; j <= 50_000; j++) sbRightJoin.Append(" ON 1=1");
        var rightJoinRes = Fmt(service, sbRightJoin.ToString());
        check(!rightJoinRes.Aborted && rightJoinRes.Report.SkippedSpans.Count > 0,
            $"R2-MF1c: 50k right-nested JOIN chain fails closed as skipped span without StackOverflow: {rightJoinRes.AbortReason ?? "ok"}");

        // ── R2-MF2: OPTION clause preserves and cases ALL hint keywords ──
        var optionCases = new (string Label, string Sql, string ExpectedFragment)[]
        {
            ("MAXDOP", "select 1 from dbo.t option (maxdop 1);", "OPTION (MAXDOP 1);"),
            ("MAXRECURSION", "with r as (select 1 as n union all select n + 1 from r where n < 5) select n from r option (maxrecursion 0);", "OPTION (MAXRECURSION 0);"),
            ("RECOMPILE+HASH JOIN", "select 1 from dbo.t option (recompile, hash join);", "OPTION (RECOMPILE, HASH JOIN);"),
            ("FORCE ORDER+LOOP+MERGE", "select 1 from dbo.t option (force order, loop join, merge join);", "OPTION (FORCE ORDER, LOOP JOIN, MERGE JOIN);"),
            ("OPTIMIZE FOR UNKNOWN", "select 1 from dbo.t where a = @a option (optimize for unknown);", "OPTION (OPTIMIZE FOR UNKNOWN);"),
            ("OPTIMIZE FOR (@a = 1)", "select 1 from dbo.t where a = @a option (optimize for (@a = 1, @b unknown));", "OPTION (OPTIMIZE FOR (@a = 1, @b UNKNOWN));"),
            ("USE HINT", "select 1 from dbo.t option (use hint ('ENABLE_QUERY_OPTIMIZER_HOTFIXES'));", "OPTION (USE HINT('ENABLE_QUERY_OPTIMIZER_HOTFIXES'));"),
            ("QUERYTRACEON", "select 1 from dbo.t option (querytraceon 9481);", "OPTION (QUERYTRACEON 9481);"),
            ("LABEL", "select 1 from dbo.t option (label = 'MyQuery');", "OPTION (LABEL = 'MyQuery');")
        };
        foreach (var (label, sql, expected) in optionCases)
        {
            var r = Fmt(service, sql);
            check(!r.Aborted && r.Report.Verified && r.Report.Idempotent
                && r.FormattedSql.Contains(expected, StringComparison.Ordinal),
                $"R2-MF2 ({label}): OPTION hint formatted cleanly: {r.AbortReason ?? r.FormattedSql}");
        }

        // ── R2-MF3: Line comments inside statements never add duplicate blank lines (idempotent) ──
        string[] commentPlacements =
        [
            "select a, b\n-- source\nfrom dbo.t",
            "select a, b\nfrom dbo.t\n-- filter\nwhere a = 1",
            "select a, b\nfrom dbo.t\n-- sort\norder by a",
            "select a\nfrom dbo.a\n-- join table b\njoin dbo.b on b.id = a.id",
            "select a\nfrom dbo.a\n-- left join dbo.old o on o.id = a.id\nwhere a.x = 1",
            "select 1\n-- second leg\nunion all\nselect 2",
            "select a, b from dbo.t order by a, -- first\n b",
            "select a, count(*) from dbo.t group by a, -- grp\n b",
            "select a from dbo.t where a in (1, -- one\n 2, 3)",
            "select coalesce(a, -- first\n b, c) from dbo.t",
            "with c as ( -- cte body\n select 1 as a\n) select a from c",
            "select a + -- plus\n b from dbo.t",
            "begin try\n    -- inside try\n    select 1;\nend try\nbegin catch\n    -- inside catch\n    select 2;\nend catch"
        ];
        for (var idx = 0; idx < commentPlacements.Length; idx++)
        {
            var sql = commentPlacements[idx];
            var r = Fmt(service, sql);
            check(!r.Aborted && r.Report.Verified && r.Report.Idempotent
                && !r.FormattedSql.Contains("\n\n", StringComparison.Ordinal)
                && HasCommentsInRelativeOrder(sql, r.FormattedSql),
                $"R2-MF3 (#{idx + 1}): Line comment placement stays verified, idempotent, with no extra blank line: {r.AbortReason ?? r.FormattedSql}");
        }

        // ── R2-MF4: CREATE/ALTER VIEW, FUNCTION, TRIGGER, CURSOR, CREATE INDEX with & without comments ──
        var viewRes = Fmt(service, "create or alter view dbo.vOrders as\n-- active orders\nselect o.Id, o.Total from dbo.Orders o where o.Total > 0;");
        check(!viewRes.Aborted && viewRes.Report.Verified && viewRes.Report.Idempotent
            && viewRes.FormattedSql.Contains("CREATE OR ALTER VIEW dbo.vOrders\nAS\n-- active orders\nSELECT", StringComparison.Ordinal),
            $"R2-MF4a: CREATE OR ALTER VIEW formats body cleanly with comment: {viewRes.AbortReason ?? viewRes.FormattedSql}");

        var scalarFn = Fmt(service, "create function dbo.fnDouble(@a int) returns int as begin\n    -- double\n    if @a > 1\n        return @a * 2;\n    return 0;\nend;");
        check(!scalarFn.Aborted && scalarFn.Report.Verified && scalarFn.Report.Idempotent
            && scalarFn.FormattedSql.Contains("CREATE FUNCTION dbo.fnDouble (\n    @a int\n)\nRETURNS int\nAS\nBEGIN", StringComparison.Ordinal)
            && scalarFn.FormattedSql.Contains("    IF @a > 1", StringComparison.Ordinal),
            $"R2-MF4b: Scalar CREATE FUNCTION formats indented body and parameters cleanly: {scalarFn.AbortReason ?? scalarFn.FormattedSql}");

        var inlineTvf = Fmt(service, "create function dbo.fnActive() returns table as return (select Id, Total from dbo.Orders where Total > 0);");
        check(!inlineTvf.Aborted && inlineTvf.Report.Verified && inlineTvf.Report.Idempotent
            && inlineTvf.FormattedSql.Contains("RETURNS TABLE\nAS\nRETURN\n    (\n        SELECT", StringComparison.Ordinal),
            $"R2-MF4c: Inline TVF RETURN (SELECT ...) formats cleanly: {inlineTvf.AbortReason ?? inlineTvf.FormattedSql}");

        var trgRes = Fmt(service, "create trigger dbo.trOrders on dbo.Orders after insert, update as begin set nocount on; select 1; end;");
        check(!trgRes.Aborted && trgRes.Report.Verified && trgRes.Report.Idempotent
            && trgRes.FormattedSql.Contains("CREATE TRIGGER dbo.trOrders\nON dbo.Orders\nAFTER INSERT, UPDATE\nAS\nBEGIN\n    SET NOCOUNT ON;", StringComparison.Ordinal),
            $"R2-MF4d: CREATE TRIGGER formats multi-line body and cases AFTER INSERT, UPDATE: {trgRes.AbortReason ?? trgRes.FormattedSql}");

        var cursorRes = Fmt(service, "declare c cursor local fast_forward for\n    select a -- col\n    from dbo.t;");
        check(!cursorRes.Aborted && cursorRes.Report.Verified && cursorRes.Report.Idempotent
            && cursorRes.FormattedSql.Contains("DECLARE c CURSOR LOCAL FAST_FORWARD FOR\n    SELECT a -- col\n    FROM dbo.t;", StringComparison.Ordinal),
            $"R2-MF4e: Cursor fallback preserves indentation, cases CURSOR LOCAL FAST_FORWARD, and stays idempotent with comment: {cursorRes.AbortReason ?? cursorRes.FormattedSql}");

        var idxRes = Fmt(service, "create nonclustered index ix_orders on dbo.Orders (\n    CustomerId,\n    OrderDate\n);");
        check(!idxRes.Aborted && idxRes.Report.Verified && idxRes.Report.Idempotent
            && idxRes.FormattedSql.Contains("(\n    CustomerId,\n    OrderDate\n);", StringComparison.Ordinal),
            $"R2-MF4f: CREATE INDEX preserves original indentation cleanly: {idxRes.AbortReason ?? idxRes.FormattedSql}");

        // ── R2-MF5: autoGenAliases skips aliasing tables referenced inside opaque APPLY sources ──
        string[] applyShapes =
        [
            "select * from Orders cross apply dbo.fn(Orders.Id) f;",
            "select * from Orders cross apply (values (Orders.Id)) v(x);",
            "select * from Orders cross apply string_split(Orders.Status, ',');",
            "select * from Orders cross apply sys.dm_exec_sql_text(Orders.Status);",
            "select * from Orders cross apply Orders.Status.nodes('/x') t(n);"
        ];
        foreach (var applySql in applyShapes)
        {
            var r = Fmt(service, applySql, options: new { autoGenAliases = "initials" }, catalog: CiCatalog);
            check(!r.Aborted && r.Report.Verified && r.Report.Idempotent
                && !r.FormattedSql.Contains("FROM Orders o", StringComparison.Ordinal),
                $"R2-MF5: APPLY opaque source never produces invalid Msg 4104 alias: {r.AbortReason ?? r.FormattedSql}");
        }

        // ── R2-SF6: 500 sibling IF/RAISERROR, 500 sibling IF/ROLLBACK, and 300-branch ELSE IF ladder ──
        var sibRaiserror = string.Concat(Enumerable.Range(1, 500).Select(n => $"if @a = {n} raiserror('x', 16, 1)\n"));
        var sibRaiserrorRes = Fmt(service, sibRaiserror);
        check(!sibRaiserrorRes.Aborted && sibRaiserrorRes.Report.Verified && sibRaiserrorRes.Report.Idempotent
            && sibRaiserrorRes.Report.SkippedSpans.Count == 0,
            $"R2-SF6a: 500 sibling IF/RAISERROR lines format cleanly without false nesting skip: {sibRaiserrorRes.AbortReason ?? $"skipped={sibRaiserrorRes.Report.SkippedSpans.Count}"}");

        var sibRollback = string.Concat(Enumerable.Range(1, 500).Select(n => $"if @@trancount > {n} rollback\n"));
        var sibRollbackRes = Fmt(service, sibRollback);
        check(!sibRollbackRes.Aborted && sibRollbackRes.Report.Verified && sibRollbackRes.Report.Idempotent
            && sibRollbackRes.Report.SkippedSpans.Count == 0,
            $"R2-SF6b: 500 sibling IF/ROLLBACK lines format cleanly: {sibRollbackRes.AbortReason ?? $"skipped={sibRollbackRes.Report.SkippedSpans.Count}"}");

        var sbElseIf300 = new StringBuilder("IF @x = 0 SELECT 0");
        for (var k = 1; k <= 300; k++)
            sbElseIf300.Append(" ELSE IF @x = ").Append(k).Append(" SELECT ").Append(k);
        var elseIf300Res = Fmt(service, sbElseIf300.Append(';').ToString());
        check(!elseIf300Res.Aborted && elseIf300Res.Report.Verified && elseIf300Res.Report.Idempotent
            && elseIf300Res.Report.SkippedSpans.Count == 0,
            $"R2-SF6c: 300-branch ELSE IF ladder formats cleanly: {elseIf300Res.AbortReason ?? $"skipped={elseIf300Res.Report.SkippedSpans.Count}"}");

        // ── R2-SF7: Dedicated 32 MB format worker does NOT block foreground parse worker ──
        // Deterministically occupy FormatParseWorker via a barrier gate, queue a real FormatAsync behind it,
        // wait until the gate confirms FormatParseWorker is active, then prove ForegroundParseWorker finishes
        // promptly while FormatAsync is still running (survives offline-stress CPU contention cleanly).
        _ = await TsqlScopeReader.RunOnParseThreadAsync(() => 0, CancellationToken.None);
        var medFormatSql = string.Concat(Enumerable.Range(1, 2_000).Select(n => $"select top 5 o.Id, c.Name from dbo.Orders o join dbo.Customers c on c.Id = o.CustomerId where o.Id = {n};\n"));
        using var formatWorkerActive = new ManualResetEventSlim(false);
        using var releaseFormatWorker = new ManualResetEventSlim(false);
        var gateTask = TsqlScopeReader.RunOnFormatThreadAsync(() =>
        {
            formatWorkerActive.Set();
            releaseFormatWorker.Wait(10_000);
            return 1;
        }, CancellationToken.None);
        var formatTask = service.FormatAsync(new FormatSqlArgs(medFormatSql, Dialect: Providers.SqlServer), CancellationToken.None);
        var workerEntered = formatWorkerActive.Wait(5_000);
        var fgWatch = Stopwatch.StartNew();
        var fgAnswer = await TsqlScopeReader.RunOnParseThreadAsync(() =>
        {
            var p = new TSql180Parser(initialQuotedIdentifiers: true);
            using var sr = new StringReader("SELECT 1;");
            p.Parse(sr, out var e);
            return e.Count;
        }, CancellationToken.None);
        fgWatch.Stop();
        var formatStillRunningDuringFg = !formatTask.IsCompleted;
        releaseFormatWorker.Set();
        await gateTask;
        var bigFormatRes = await formatTask;
        check(workerEntered && formatStillRunningDuringFg && fgAnswer == 0 && fgWatch.ElapsedMilliseconds < 2_000 && !bigFormatRes.Aborted && bigFormatRes.Report.Verified,
            $"R2-SF7: Foreground parse completed in {fgWatch.ElapsedMilliseconds}ms while FormatParseWorker was actively occupied and formatTask was in-flight");

        // ── R2-SF8: In-script USE OtherDb disables catalog rewrites & reports requiresMetadata ──
        var homeCatalog = CiCatalog with { DatabaseName = "HomeDb" };
        foreach (var useSql in new[]
        {
            "USE OtherDb;\nSELECT Total FROM Orders JOIN Customers ON Customers.Id = CustomerId;",
            "USE OtherDb\nGO\nSELECT Total FROM Orders JOIN Customers ON Customers.Id = CustomerId;"
        })
        {
            var useRes = Fmt(service, useSql,
                options: new { qualifyColumns = "qualify", autoGenAliases = "initials", qualifyDefaultSchema = "connectionDefault" },
                catalog: homeCatalog);
            check(!useRes.Aborted && useRes.Report.Verified && useRes.Report.Idempotent
                && !useRes.FormattedSql.Contains("dbo.Orders", StringComparison.Ordinal)
                && !useRes.FormattedSql.Contains("Orders o", StringComparison.Ordinal)
                && !useRes.FormattedSql.Contains("o.Total", StringComparison.Ordinal)
                && useRes.Report.InactiveRules.Any(r => r.Rule == "qualifyColumns" && r.Reason == "requiresMetadata")
                && useRes.Report.InactiveRules.Any(r => r.Rule == "autoGenAliases" && r.Reason == "requiresMetadata")
                && useRes.Report.InactiveRules.Any(r => r.Rule == "qualifyDefaultSchema" && r.Reason == "requiresMetadata"),
                $"R2-SF8: USE OtherDb suppresses home-DB catalog rewrites and reports requiresMetadata: {useRes.AbortReason ?? useRes.FormattedSql}");
        }

        // ── R2-SF9: Per-table ColumnsComplete tracking past 131,072-column cap ──
        var capItems = new List<IndexedObject>(6_000 * 31);
        for (var t = 0; t < 6_000; t++)
        {
            var tbl = new IndexedObject("table", "tables", "dbo", $"BigTbl_{t:D4}", Modified: DateTime.UnixEpoch);
            capItems.Add(tbl);
            for (var c = 0; c < 30; c++)
                capItems.Add(DatabaseReader.Child(tbl, "column", "columns", $"Col_{t:D4}_{c:D2}")!);
        }
        var capTable = ObjectTable.Of(capItems);
        var capCat = SqlService.BuildTsqlFormatCatalog(capTable, hasChildren: true, defaultSchema: "dbo", isCaseSensitiveOrBinary: false, CancellationToken.None, databaseName: "BigDb");
        var earlyT0 = capCat.FindTable("dbo", "BigTbl_0000");
        var earlyT1 = capCat.FindTable("dbo", "BigTbl_0001");
        var lateT5500 = capCat.FindTable("dbo", "BigTbl_5500");
        check(capCat.IsPartialColumns
            && earlyT0 is { ColumnsComplete: true, Columns.Count: 30 }
            && earlyT1 is { ColumnsComplete: true, Columns.Count: 30 }
            && lateT5500 is { ColumnsComplete: false, Columns.Count: 0 },
            "R2-SF9a: Per-table ColumnsComplete keeps early tables complete past 131,072-column cap");

        var earlyJoin = Fmt(service,
            "SELECT Col_0000_01, Col_0001_02 FROM dbo.BigTbl_0000 a JOIN dbo.BigTbl_0001 b ON a.Col_0000_00 = b.Col_0001_00;",
            options: new { qualifyColumns = "qualify" },
            catalog: capCat);
        check(!earlyJoin.Aborted && earlyJoin.Report.Verified && earlyJoin.Report.Idempotent
            && earlyJoin.FormattedSql.Contains("a.Col_0000_01", StringComparison.Ordinal)
            && earlyJoin.FormattedSql.Contains("b.Col_0001_02", StringComparison.Ordinal),
            $"R2-SF9b: Early tables below column cap still qualify cleanly in joins: {earlyJoin.AbortReason ?? earlyJoin.FormattedSql}");

        var lateJoin = Fmt(service,
            "SELECT Col_0000_01, Col_5500_02 FROM dbo.BigTbl_0000 a JOIN dbo.BigTbl_5500 b ON a.Col_0000_00 = b.Col_5500_00;",
            options: new { qualifyColumns = "qualify" },
            catalog: capCat);
        check(!lateJoin.Aborted && lateJoin.Report.Verified && lateJoin.Report.Idempotent
            && !lateJoin.FormattedSql.Contains("a.Col_0000_01", StringComparison.Ordinal)
            && lateJoin.Report.InactiveRules.Any(r => r.Rule == "qualifyColumns" && r.Reason == "requiresMetadata")
            && lateJoin.Report.Conflicts.Any(c => c.Rule == "qualifyColumns"),
            $"R2-SF9c: Truncated late table safely skips join qualification and reports partial metadata: {lateJoin.AbortReason ?? lateJoin.FormattedSql}");

        // ── R2-SF10: Range formatting O(N) forward cursor & local statement window ──
        static string BuildGoBatches(int count)
        {
            var sb = new StringBuilder(count * 14);
            for (var i = 1; i <= count; i++) sb.Append("select ").Append(i).Append("\nGO\n");
            return sb.ToString();
        }
        var goSmall = BuildGoBatches(1_500);
        var goLarge = BuildGoBatches(6_000);
        SqlFormatMetrics.Reset();
        var swGoSmall = Stopwatch.StartNew();
        var okGoSmall = TsqlFormatter.IsCompleteStatementRange(goSmall, 0, goSmall.Length, QuotedIdentifierState.On, CancellationToken.None);
        swGoSmall.Stop();
        var workGoSmall = SqlFormatMetrics.CurrentWorkUnits;

        SqlFormatMetrics.Reset();
        var swGoLarge = Stopwatch.StartNew();
        var okGoLarge = TsqlFormatter.IsCompleteStatementRange(goLarge, 0, goLarge.Length, QuotedIdentifierState.On, CancellationToken.None);
        swGoLarge.Stop();
        var workGoLarge = SqlFormatMetrics.CurrentWorkUnits;

        var goWorkRatio = (double)workGoLarge / Math.Max(workGoSmall, 1);
        check(okGoSmall && okGoLarge && goWorkRatio < 6.0 && swGoLarge.ElapsedMilliseconds < 5_000,
            $"R2-SF10a: IsCompleteStatementRange scales linearly on GO batches (work ratio={goWorkRatio:F2}x < 6.0, 1.5k={workGoSmall:N0}u/{swGoSmall.ElapsedMilliseconds}ms, 6k={workGoLarge:N0}u/{swGoLarge.ElapsedMilliseconds}ms)");

        var sbSingle480k = new StringBuilder(500_000);
        for (var i = 1; i <= 10_000; i++)
            sbSingle480k.Append("SELECT a, b FROM dbo.Orders WHERE Id = ").Append(i).Append(";\n");
        var single480k = sbSingle480k.ToString();
        var swOneLineRange = Stopwatch.StartNew();
        var oneLineRes = service.Format(new FormatSqlArgs(
            Sql: single480k,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(5_000, 1, 5_000, 46),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = true }, WireJson)));
        swOneLineRange.Stop();
        check(!oneLineRes.Aborted && oneLineRes.Report.Verified && oneLineRes.Report.Idempotent
            && swOneLineRange.ElapsedMilliseconds < 2_000,
            $"R2-SF10b: One-line range in ~480 KB single batch finishes fast ({swOneLineRange.ElapsedMilliseconds}ms < 2000ms): {oneLineRes.AbortReason ?? "ok"}");

        // ── R2-SF11: CLR `type::Method`, `;;select 1;;`, Normalize-off `;WITH`, range without trailing `;` ──
        var clrRes = Fmt(service, "select geography::Point(1, 2, 4326).STAsText(), hierarchyid::GetRoot();");
        check(!clrRes.Aborted && clrRes.Report.Verified && clrRes.Report.Idempotent
            && clrRes.FormattedSql.Contains("geography::Point(1, 2, 4326).STAsText()", StringComparison.Ordinal)
            && clrRes.FormattedSql.Contains("hierarchyid::GetRoot()", StringComparison.Ordinal),
            $"R2-SF11a: CLR static methods `geography::Point` and `hierarchyid::GetRoot()` format cleanly: {clrRes.AbortReason ?? clrRes.FormattedSql}");

        var emptySemisRes = Fmt(service, ";;select 1;;");
        check(!emptySemisRes.Aborted && emptySemisRes.Report.Verified && emptySemisRes.Report.Idempotent
            && emptySemisRes.FormattedSql == "SELECT 1;",
            $"R2-SF11b: Redundant empty semicolons `;;select 1;;` normalize cleanly to `SELECT 1;`: {emptySemisRes.AbortReason ?? emptySemisRes.FormattedSql}");

        var normOffWith = Fmt(service, "declare @a int\nwith c as (select 1 as a) select a from c",
            enabledClasses: new { layout = true, casing = true, normalize = false, rewrite = false });
        check(!normOffWith.Aborted && normOffWith.Report.Verified && normOffWith.Report.Idempotent
            && !normOffWith.FormattedSql.Contains(";WITH", StringComparison.OrdinalIgnoreCase),
            $"R2-SF11c: Layout+Casing with Normalize off never inserts `;WITH`: {normOffWith.AbortReason ?? normOffWith.FormattedSql}");

        const string noTrailSemiDoc = "select a, b from dbo.t;";
        var noTrailRange = service.Format(new FormatSqlArgs(
            Sql: noTrailSemiDoc,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(1, 1, 1, 23), // covers `select a, b from dbo.t` WITHOUT `;`
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = true }, WireJson)));
        check(!noTrailRange.Aborted && noTrailRange.Report.Verified && noTrailRange.Report.Idempotent
            && noTrailRange.FormattedSql == "SELECT\n    a,\n    b\nFROM dbo.t;",
            $"R2-SF11d: Range covering statement without its trailing `;` uses full AST layout without doubling `;`: {noTrailRange.AbortReason ?? noTrailRange.FormattedSql}");

        // ── R2-SF12: 1,000 chained LEFT JOINs & 1,000-member UNION ALL stay multi-line (iterative, no raw fallback) ──
        var sb1kJoin = new StringBuilder("SELECT t0.Id FROM dbo.t0 t0");
        for (var j = 1; j <= 1_000; j++)
            sb1kJoin.Append(" LEFT JOIN dbo.t").Append(j).Append(" t").Append(j).Append(" ON t").Append(j).Append(".Id = t0.Id");
        var res1kJoin = Fmt(service, sb1kJoin.Append(';').ToString());
        var maxJoinLineLen = res1kJoin.FormattedSql.Split('\n').Max(l => l.Length);
        check(!res1kJoin.Aborted && res1kJoin.Report.Verified && res1kJoin.Report.Idempotent
            && maxJoinLineLen < 200,
            $"R2-SF12a: 1,000 chained LEFT JOINs unwind iteratively (maxLine={maxJoinLineLen} < 200): {res1kJoin.AbortReason ?? "ok"}");

        var sb1kUnion = new StringBuilder("SELECT 1");
        for (var u = 2; u <= 1_000; u++)
            sb1kUnion.Append(" UNION ALL SELECT ").Append(u);
        var res1kUnion = Fmt(service, sb1kUnion.Append(';').ToString());
        var maxUnionLineLen = res1kUnion.FormattedSql.Split('\n').Max(l => l.Length);
        check(!res1kUnion.Aborted && res1kUnion.Report.Verified && res1kUnion.Report.Idempotent
            && maxUnionLineLen < 200,
            $"R2-SF12b: 1,000-member UNION ALL unwinds iteratively (maxLine={maxUnionLineLen} < 200): {res1kUnion.AbortReason ?? "ok"}");

        // ── R2-Nit1: Identifier-lexed T-SQL keywords & mixed COLLATE cased by AST role ──
        var nit1Cases = new (string Label, string Sql, string ExpectedSubstr)[]
        {
            ("SET DATEFIRST", "set datefirst 1;", "SET DATEFIRST 1;"),
            ("CURSOR", "declare c cursor local fast_forward for select 1;", "CURSOR LOCAL FAST_FORWARD"),
            ("FETCH NEXT", "fetch next from c into @a;", "FETCH NEXT"),
            ("NEXT VALUE FOR", "select next value for dbo.Seq;", "NEXT VALUE FOR"),
            ("WITHIN GROUP", "select string_agg(a, ',') within group (order by a) from dbo.t;", "WITHIN GROUP"),
            ("AT TIME ZONE", "select dt at time zone 'UTC' from dbo.t;", "AT TIME ZONE"),
            ("STRING COLLATE", "select 'x' collate Latin1_General_CI_AS;", "'x' COLLATE Latin1_General_CI_AS"),
            ("GROUPING SETS", "select a from dbo.t group by grouping sets ((a), ());", "GROUPING SETS"),
            ("FOR XML PATH", "select a from dbo.t for xml path('r');", "FOR XML PATH"),
            ("FOR SYSTEM_TIME", "select * from dbo.t for system_time all;", "FOR SYSTEM_TIME"),
            ("WAITFOR DELAY", "waitfor delay '00:00:01';", "WAITFOR DELAY"),
            ("WITH NOWAIT", "raiserror('hi', 0, 1) with nowait;", "WITH NOWAIT")
        };
        foreach (var (label, sql, expectedSubstr) in nit1Cases)
        {
            var nit1Res = Fmt(service, sql);
            check(!nit1Res.Aborted && nit1Res.Report.Verified && nit1Res.Report.Idempotent
                && nit1Res.FormattedSql.Contains(expectedSubstr, StringComparison.Ordinal),
                $"R2-Nit1 ({label}): Identifier-lexed keywords and string COLLATE cased cleanly: {nit1Res.AbortReason ?? nit1Res.FormattedSql}");
        }

        // ── R2-Nit2: Direct 1 MB-stack walker checks (no hop to 32 MB worker!) ──
        var sbDirectAnd = new StringBuilder("SELECT Id FROM dbo.Orders WHERE 1 = 1");
        for (var k = 0; k < 20_000; k++) sbDirectAnd.Append(" AND 1 = 1");
        var parsedBigFrag = TsqlScopeReader.RunOnFormatThread(() =>
        {
            var p = new TSql180Parser(initialQuotedIdentifiers: true);
            using var sr = new StringReader(sbDirectAnd.Append(';').ToString());
            return p.Parse(sr, out _);
        }, CancellationToken.None);

        Exception? directWalkerErr = null;
        var directStmtCount = 0;
        var directThread = new Thread(() =>
        {
            try
            {
                foreach (var s in TsqlCasingRules.EnumerateStatementsIterative(parsedBigFrag))
                    directStmtCount++;
                var opts = SqlFormatOptionsParser.ParseOptions(SqlFormatDialect.Tsql, JsonSerializer.SerializeToElement(new { autoGenAliases = "initials" }, WireJson), null);
                var rules = new TsqlScopeAndRewriteRules(
                    opts,
                    new FormatEnabledClasses(Layout: true, Casing: true, Normalize: true, Rewrite: true),
                    new HashSet<string>(StringComparer.OrdinalIgnoreCase),
                    CiCatalog,
                    parsedBigFrag);
                var prev = rules.PushStatementExplicitAliases(parsedBigFrag);
                rules.PopStatementExplicitAliases(prev);
            }
            catch (Exception ex)
            {
                directWalkerErr = ex;
            }
        }, maxStackSize: 1024 * 1024);
        directThread.Start();
        directThread.Join();
        check(directWalkerErr is null && directStmtCount == 1,
            $"R2-Nit2: Direct 1 MB-stack execution of EnumerateStatementsIterative, CollectBatchLocalTables, and ExplicitAliasCollector over 20k-term AND fragment succeeded: {directWalkerErr?.Message ?? "ok"}");

        // ── R2-Adv-C1: CheckNestingDepth guards `||`, `INNER HASH JOIN`, and `JOIN t WITH (NOLOCK)` right-nesting ──
        var pipeConcat195k = "SELECT 'a'" + string.Concat(Enumerable.Repeat("||'a'", 195_000));
        var pipeConcatRes = Fmt(service, pipeConcat195k);
        check(!pipeConcatRes.Aborted && pipeConcatRes.Report.SkippedSpans.Count > 0,
            $"R2-Adv-C1a: 195k `'a' || 'a'` (~975 KB) concat chain fails closed as skipped span without StackOverflow: {pipeConcatRes.AbortReason ?? $"skipped={pipeConcatRes.Report.SkippedSpans.Count}"}");

        var sbJoinNolock = new StringBuilder("SELECT 1 FROM t0");
        for (var j = 1; j <= 25_000; j++) sbJoinNolock.Append(" JOIN t").Append(j).Append(" WITH (NOLOCK)");
        for (var j = 1; j <= 25_000; j++) sbJoinNolock.Append(" ON 1=1");
        var joinNolockRes = Fmt(service, sbJoinNolock.ToString());
        check(!joinNolockRes.Aborted && joinNolockRes.Report.SkippedSpans.Count > 0,
            $"R2-Adv-C1b: 25k right-nested JOIN WITH (NOLOCK) (~860 KB) fails closed as skipped span without StackOverflow: {joinNolockRes.AbortReason ?? $"skipped={joinNolockRes.Report.SkippedSpans.Count}"}");

        var sbHashJoin = new StringBuilder("SELECT 1 FROM t0");
        for (var j = 1; j <= 30_000; j++) sbHashJoin.Append(" INNER HASH JOIN t").Append(j);
        for (var j = 1; j <= 30_000; j++) sbHashJoin.Append(" ON 1=1");
        var hashJoinRes = Fmt(service, sbHashJoin.ToString());
        check(!hashJoinRes.Aborted && hashJoinRes.Report.SkippedSpans.Count > 0,
            $"R2-Adv-C1c: 30k right-nested INNER HASH JOIN (~930 KB) fails closed as skipped span without StackOverflow: {hashJoinRes.AbortReason ?? $"skipped={hashJoinRes.Report.SkippedSpans.Count}"}");

        // ── R2-Adv-H1: IsContextualTsqlKeyword never uppercases user identifiers in fallback statements ──
        var idxIdentRes = Fmt(service, "CREATE INDEX ix ON dbo.Docs (Id, path, type, root, xml, json, owner, self, caller);");
        check(!idxIdentRes.Aborted && idxIdentRes.Report.Verified && idxIdentRes.Report.Idempotent
            && idxIdentRes.FormattedSql.Contains("(Id, path, type, root, xml, json, owner, self, caller)", StringComparison.Ordinal),
            $"R2-Adv-H1a: CREATE INDEX keeps lowercase identifiers (path/type/root/xml/json/owner/self/caller) untouched: {idxIdentRes.AbortReason ?? idxIdentRes.FormattedSql}");

        var retIdentRes = Fmt(service, "SELECT (id) /* mid */ + path + type + returns FROM dbo.returns;");
        check(!retIdentRes.Aborted && retIdentRes.Report.Verified && retIdentRes.Report.Idempotent
            && retIdentRes.FormattedSql.Contains("SELECT (id) /* mid */ + path + type + returns FROM dbo.returns;", StringComparison.Ordinal)
            && retIdentRes.Report.SkippedSpans.Any(s => s.Kind == "commentFallback"),
            $"R2-Adv-H1b: Fallback SELECT keeps lowercase column/table identifiers (path/type/returns) untouched and reports commentFallback: {retIdentRes.AbortReason ?? retIdentRes.FormattedSql}");

        // ── R2-Adv-M1: autoGenAliases skips aliasing tables referenced inside nested derived/subquery opaque sources ──
        foreach (var nestedOpaqueSql in new[]
        {
            "SELECT * FROM Orders CROSS APPLY (SELECT * FROM dbo.fn(Orders.Id)) sub;",
            "SELECT * FROM Orders WHERE EXISTS (SELECT 1 FROM STRING_SPLIT(Orders.Status, ','));"
        })
        {
            var r = Fmt(service, nestedOpaqueSql, options: new { autoGenAliases = "initials" }, catalog: CiCatalog);
            check(!r.Aborted && r.Report.Verified && r.Report.Idempotent
                && !r.FormattedSql.Contains("FROM Orders o", StringComparison.Ordinal),
                $"R2-Adv-M1: Nested derived/subquery opaque APPLY/TVF skips aliasing outer table: {r.AbortReason ?? r.FormattedSql}");
        }

        // ── R2-Adv-M2: USE OtherDb before range selection & inside semicolon-recovered batches ──
        var useRangeSql = "USE OtherDb;\nSELECT Total FROM Orders JOIN Customers ON Customers.Id = CustomerId;";
        var useRangeRes = service.Format(new FormatSqlArgs(
            Sql: useRangeSql,
            Dialect: Providers.SqlServer,
            Options: JsonSerializer.SerializeToElement(new { qualifyColumns = "qualify", autoGenAliases = "initials", qualifyDefaultSchema = "connectionDefault" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = true }, WireJson),
            Range: new FormatSqlRange(2, 1, 2, 70)),
            catalog: homeCatalog);
        check(!useRangeRes.Aborted && useRangeRes.Report.Verified && useRangeRes.Report.Idempotent
            && !useRangeRes.FormattedSql.Contains("dbo.Orders", StringComparison.Ordinal)
            && !useRangeRes.FormattedSql.Contains("Orders o", StringComparison.Ordinal)
            && useRangeRes.Report.InactiveRules.Any(r => r.Rule == "qualifyColumns" && r.Reason == "requiresMetadata"),
            $"R2-Adv-M2a: USE OtherDb before range suppresses home-DB catalog rewrites: {useRangeRes.AbortReason ?? useRangeRes.FormattedSql}");

        var useBackRangeSql = "USE OtherDb;\nUSE HomeDb;\nSELECT Total FROM Orders;";
        var useBackRes = service.Format(new FormatSqlArgs(
            Sql: useBackRangeSql,
            Dialect: Providers.SqlServer,
            Options: JsonSerializer.SerializeToElement(new { qualifyDefaultSchema = "connectionDefault" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = true }, WireJson),
            Range: new FormatSqlRange(3, 1, 3, 26)),
            catalog: homeCatalog);
        check(!useBackRes.Aborted && useBackRes.Report.Verified && useBackRes.Report.Idempotent
            && useBackRes.FormattedSql.Contains("dbo.Orders", StringComparison.Ordinal),
            $"R2-Adv-M2b: Later USE HomeDb before range restores home-DB catalog metadata: {useBackRes.AbortReason ?? useBackRes.FormattedSql}");

        var useRecovSql = "USE OtherDb;\nSELECT FROM;\nSELECT Total FROM Orders JOIN Customers ON Customers.Id = CustomerId;\nGO\nSELECT Total FROM Orders;";
        var useRecovRes = Fmt(service, useRecovSql,
            options: new { qualifyColumns = "qualify", autoGenAliases = "initials", qualifyDefaultSchema = "connectionDefault" },
            catalog: homeCatalog);
        check(!useRecovRes.Aborted && useRecovRes.Report.Verified && useRecovRes.Report.Idempotent
            && !useRecovRes.FormattedSql.Contains("dbo.Orders", StringComparison.Ordinal)
            && !useRecovRes.FormattedSql.Contains("Orders o", StringComparison.Ordinal)
            && useRecovRes.Report.InactiveRules.Count(r => r.Rule == "qualifyColumns") == 1,
            $"R2-Adv-M2c: USE OtherDb propagates across semicolon-recovered slices and later GO batches with deduplicated inactiveRules: {useRecovRes.AbortReason ?? useRecovRes.FormattedSql}");

        // ── R2-Adv-M3: DDL trigger `ON DATABASE` + `CREATE VIEW` / inline TVF trailing `;` ──
        var ddlTrgRes = Fmt(service, "create trigger tr_no_drop on database for drop_table as begin raiserror('no', 16, 1); rollback; end;");
        check(!ddlTrgRes.Aborted && ddlTrgRes.Report.Verified && ddlTrgRes.Report.Idempotent
            && ddlTrgRes.FormattedSql.Contains("CREATE TRIGGER tr_no_drop\nON DATABASE\nFOR drop_table\nAS\nBEGIN", StringComparison.Ordinal),
            $"R2-Adv-M3a: DDL trigger ON DATABASE formats cleanly without negative-index bug: {ddlTrgRes.AbortReason ?? ddlTrgRes.FormattedSql}");

        check(viewRes.FormattedSql.TrimEnd().EndsWith(";", StringComparison.Ordinal)
            && inlineTvf.FormattedSql.TrimEnd().EndsWith(";", StringComparison.Ordinal),
            $"R2-Adv-M3b: CREATE VIEW and inline TVF emit trailing `;` under semicolons: always");

        // ── R2-Adv-M4: `;;SELECT 1;;` and `;;;` under Normalize: false and semicolons: preserve ──
        foreach (var semiSql in new[] { ";;select 1;;", ";;;" })
        {
            var preserveRes = Fmt(service, semiSql, options: new { semicolons = "preserve" });
            check(!preserveRes.Aborted && preserveRes.Report.Verified && preserveRes.Report.Idempotent
                && preserveRes.FormattedSql.Count(ch => ch == ';') == semiSql.Count(ch => ch == ';'),
                $"R2-Adv-M4a ({semiSql}, preserve): Keeps redundant semicolons without aborting: {preserveRes.AbortReason ?? preserveRes.FormattedSql}");

            var normOffRes = Fmt(service, semiSql, enabledClasses: new { layout = true, casing = true, normalize = false, rewrite = false });
            check(!normOffRes.Aborted && normOffRes.Report.Verified && normOffRes.Report.Idempotent
                && normOffRes.FormattedSql.Count(ch => ch == ';') == semiSql.Count(ch => ch == ';'),
                $"R2-Adv-M4b ({semiSql}, Normalize=false): Keeps redundant semicolons without aborting: {normOffRes.AbortReason ?? normOffRes.FormattedSql}");
        }

        // ── R2-Adv-L1: Mid-line fallback statement never eats 1 space off continuation lines ──
        var midLineCursor = Fmt(service, "IF @x = 1 DECLARE c CURSOR FOR\n    SELECT a\n    FROM t;");
        check(!midLineCursor.Aborted && midLineCursor.Report.Verified && midLineCursor.Report.Idempotent
            && midLineCursor.FormattedSql.Contains("\n        SELECT a\n        FROM t;", StringComparison.Ordinal),
            $"R2-Adv-L1: Mid-line cursor fallback inside IF keeps full 4-space continuation indent: {midLineCursor.AbortReason ?? midLineCursor.FormattedSql}");

        Round3ReviewRegressionChecks(service, check);
    }

    private static void Round3ReviewRegressionChecks(SqlFormatService service, Action<bool, string> check)
    {
        var homeCatalog = CiCatalog with { DatabaseName = "HomeDb" };

        // ── R3-MF1: All 5 StackOverflow shapes fail closed as parseError skipped spans ──
        var r3Bombs = new (string Label, string Sql)[]
        {
            ("200k ~ prefix", "SELECT " + new string('~', 200_000) + "1"),
            ("240k NOT prefix", "SELECT 1 WHERE " + string.Concat(Enumerable.Repeat("NOT ", 240_000)) + "1=1"),
            ("+send reset bypass", "SELECT 1" + string.Concat(Enumerable.Repeat(string.Concat(Enumerable.Repeat("+1", 49_000)) + "+send", 5))),
            ("75k .STBuffer(1) method chain", "select @g" + string.Concat(Enumerable.Repeat(".STBuffer(1)", 75_000))),
            ("30k while/if/else/while", "while 1=1 " + string.Concat(Enumerable.Repeat("if 1=1 print 1 else while 1=1 ", 30_000)) + "print 2"),
            ("30k else if/if nesting", "if 1=1 select 0 " + string.Concat(Enumerable.Repeat("else if 1=1 if 1=1 select 1 ", 30_000)))
        };
        foreach (var (label, bombSql) in r3Bombs)
        {
            var r = Fmt(service, bombSql);
            check(!r.Aborted && r.Report.SkippedSpans.Any(s => s.Kind == "parseError"),
                $"R3-MF1 ({label}): Fails closed as parseError skipped span without StackOverflow: {r.AbortReason ?? $"skipped={r.Report.SkippedSpans.Count}"}");
        }

        // ── R3-MF2: Doubled `;` mid-script across always / onlyWhereRequired / preserve ──
        var doubledSemis = new (string Label, string Sql)[]
        {
            ("select 1; ;with", "select 1;\n;with c as (select 1 a) select a from c"),
            ("select 1; ;select 2", "select 1;\n;select 2"),
            ("declare ;; select", "declare @a int;;\nselect @a"),
            ("select 1;;;select 2", "select 1;;;select 2"),
            ("set nocount on; ;throw", "set nocount on;\n;throw 50000, 'x', 1;"),
            ("declare = 1; ;with", "declare @a int = 1;\n;with c as (select 1 a) select a from c")
        };
        foreach (var (label, sql) in doubledSemis)
        {
            foreach (var semiMode in new[] { "always", "onlyWhereRequired", "preserve" })
            {
                var r = Fmt(service, sql, options: new { semicolons = semiMode });
                check(!r.Aborted && r.Report.Verified && r.Report.Idempotent,
                    $"R3-MF2 ({label}, semicolons={semiMode}): Formats verified & idempotent without aborting: {r.AbortReason ?? r.FormattedSql}");
            }
        }

        // ── R3-MF3: Printers never drop tokens on valid T-SQL constructs (verify on & off) ──
        var r3Constructs = new (string Label, string Sql, string MustContain, string? MustNotContain)[]
        {
            ("BEGIN DISTRIBUTED TRANSACTION", "begin distributed transaction;", "BEGIN DISTRIBUTED TRANSACTION;", null),
            ("BEGIN ATOMIC WITH", "create procedure dbo.p with native_compilation, schemabinding as begin atomic with (transaction isolation level = snapshot, language = N'us_english') select 1; end", "BEGIN ATOMIC WITH", null),
            ("Temporal PERIOD + HIDDEN", "create table dbo.Hist (Id int primary key, ValidFrom datetime2 generated always as row start hidden not null, ValidTo datetime2 generated always as row end hidden not null, period for system_time (ValidFrom, ValidTo)) with (system_versioning = on);", "PERIOD FOR SYSTEM_TIME (ValidFrom, ValidTo)", null),
            ("ENCRYPTED WITH", "create table dbo.Sec (Id int, Ssn char(11) encrypted with (column_encryption_key = CEK1, encryption_type = deterministic, algorithm = 'AEAD_AES_256_CBC_HMAC_SHA_256'));", "'AEAD_AES_256_CBC_HMAC_SHA_256')", null),
            ("MASKED WITH", "create table dbo.M (Id int, Email varchar(100) masked with (function = 'default()'));", "'default()')", null),
            ("OPENJSON AS JSON", "select j.Id, j.Payload from openjson(@doc) with (Id int '$.id', Payload nvarchar(max) '$.payload' as json) j;", "AS JSON", null),
            ("Graph MATCH", "select p.Name, p2.Name from dbo.Person p, dbo.Follows f, dbo.Person p2 where match(p-(f)->p2);", "MATCH(p-(f)->p2)", null),
            ("Inline table-var index NONCLUSTERED", "declare @t table (Id int, Name nvarchar(50), index ix_name nonclustered (Name));", "NONCLUSTERED", null),
            ("TRUNCATE WITH PARTITIONS", "truncate table dbo.Big with (partitions (1, 3 to 5));", "(1, 3 TO 5));", null),
            ("TOP (SELECT ...)", "select top (select 1) a from dbo.t;", "TOP (\n    SELECT 1\n)", "TOP (("),
            ("NBSP + U+2028 whitespace", "select\u00A0a,\u2028b\u00A0from\u00A0dbo.t;", "FROM dbo.t;", null)
        };
        foreach (var (label, sql, mustContain, mustNotContain) in r3Constructs)
        {
            var rOn = Fmt(service, sql);
            var rOff = service.Format(new FormatSqlArgs(
                Sql: sql,
                Dialect: Providers.SqlServer,
                Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = false }, WireJson)));
            var okOn = !rOn.Aborted && rOn.Report.Verified && rOn.Report.Idempotent
                && rOn.FormattedSql.Contains(mustContain, StringComparison.OrdinalIgnoreCase)
                && (mustNotContain is null || !rOn.FormattedSql.Contains(mustNotContain, StringComparison.Ordinal));
            var okOff = !rOff.Aborted
                && rOff.FormattedSql.Contains(mustContain, StringComparison.OrdinalIgnoreCase)
                && (mustNotContain is null || !rOff.FormattedSql.Contains(mustNotContain, StringComparison.Ordinal));
            check(okOn && okOff,
                $"R3-MF3 ({label}): Preserves all tokens with verify on & off: {rOn.AbortReason ?? rOn.FormattedSql}");
        }
        var temporalRes = Fmt(service, "create table dbo.Hist (Id int primary key, ValidFrom datetime2 generated always as row start hidden not null, ValidTo datetime2 generated always as row end hidden not null, period for system_time (ValidFrom, ValidTo));");
        check(!temporalRes.Aborted && temporalRes.Report.Verified && temporalRes.Report.Idempotent
            && temporalRes.FormattedSql.Contains("HIDDEN", StringComparison.OrdinalIgnoreCase)
            && temporalRes.FormattedSql.Contains("PERIOD FOR SYSTEM_TIME (", StringComparison.OrdinalIgnoreCase),
            $"R3-MF3 (Temporal HIDDEN): Keeps both HIDDEN and PERIOD FOR SYSTEM_TIME (: {temporalRes.AbortReason ?? temporalRes.FormattedSql}");

        // ── R3-MF4: autoGenAliases leaves tables unaliased when referenced in MultiPartIdentifierCallTarget or CONTAINS/FREETEXT ──
        var r3AutoAliasCases = new (string Label, string Sql)[]
        {
            ("WHERE .STIsValid()", "select Id from Orders where Orders.Geo.STIsValid() = 1"),
            ("SELECT .value()", "select Orders.XmlCol.value('(a)[1]', 'int') from Orders"),
            ("ORDER BY .value()", "select Id from Orders order by Orders.XmlCol.value('(a)[1]', 'int')"),
            ("GROUP BY .STAsText()", "select Orders.Geo.STAsText() from Orders group by Orders.Geo.STAsText()"),
            ("JOIN ON .STDistance()", "select Orders.Id from Orders join Customers c on Orders.Geo.STDistance(c.Id) < 10"),
            ("WHERE CONTAINS()", "select Id from Orders where contains(Orders.Name, 'x')"),
            ("WHERE FREETEXT()", "select Id from Orders where freetext(Orders.Name, 'x')")
        };
        foreach (var (label, sql) in r3AutoAliasCases)
        {
            var r = Fmt(service, sql, options: new { autoGenAliases = "initials" }, catalog: homeCatalog);
            check(!r.Aborted && r.Report.Verified && r.Report.Idempotent
                && !r.FormattedSql.Contains("Orders o", StringComparison.Ordinal),
                $"R3-MF4 ({label}): Does not alias Orders into invalid Msg 4104 reference: {r.AbortReason ?? r.FormattedSql}");
        }

        // ── R3-MF5: 3-part & 4-part names never resolve against home catalog and report requiresMetadata ──
        var r3CrossDbCases = new (string Label, string Sql)[]
        {
            ("OtherDb 3-part", "SELECT Total FROM OtherDb.dbo.Orders JOIN OtherDb.dbo.Customers ON OtherDb.dbo.Customers.Id = CustomerId;"),
            ("Linked server 4-part", "SELECT Total FROM srv.OtherDb.dbo.Orders o JOIN srv.OtherDb.dbo.Customers c ON c.Id = o.CustomerId;"),
            ("tempdb 3-part", "SELECT Total FROM tempdb.dbo.Orders o JOIN tempdb.dbo.Customers c ON c.Id = o.CustomerId;")
        };
        foreach (var (label, sql) in r3CrossDbCases)
        {
            var r = Fmt(service, sql, options: new { qualifyColumns = "qualify", autoGenAliases = "initials" }, catalog: homeCatalog);
            check(!r.Aborted && r.Report.Verified && r.Report.Idempotent
                && !r.FormattedSql.Contains("Orders.Total", StringComparison.Ordinal)
                && !r.FormattedSql.Contains("o.Total", StringComparison.Ordinal)
                && r.Report.InactiveRules.Any(ir => ir.Rule == "qualifyColumns" && ir.Reason == "requiresMetadata"),
                $"R3-MF5 ({label}): Treats external db/server table columns as unknown and reports requiresMetadata: {r.AbortReason ?? r.FormattedSql}");
        }

        // ── R3-MF6: Deeply nested subqueries, EXISTS, and parenthesised JOINs format in O(N) well under 1 s ──
        var nestedScalar40 = "SELECT " + string.Concat(Enumerable.Repeat("(SELECT ", 40)) + "1" + new string(')', 40) + ";";
        var nestedExists40 = "SELECT 1 WHERE " + string.Concat(Enumerable.Repeat("EXISTS (SELECT 1 WHERE ", 40)) + "1 = 1" + new string(')', 40) + ";";
        var sbParenJoinLeft = new StringBuilder("SELECT 1 FROM ").Append('(', 60).Append("t0");
        for (var j = 1; j <= 60; j++) sbParenJoinLeft.Append(" JOIN t").Append(j).Append(" ON 1 = 1)");
        sbParenJoinLeft.Append(';');
        var sbParenJoinRight = new StringBuilder("SELECT 1 FROM t0");
        for (var j = 1; j <= 60; j++) sbParenJoinRight.Append(" JOIN (t").Append(j);
        sbParenJoinRight.Append(" JOIN t61 ON 1 = 1");
        for (var j = 1; j <= 60; j++) sbParenJoinRight.Append(") ON 1 = 1");
        sbParenJoinRight.Append(';');

        foreach (var (label, sql) in new[]
        {
            ("40 nested scalar subqueries", nestedScalar40),
            ("40 nested EXISTS", nestedExists40),
            ("60 left-nested paren JOINs", sbParenJoinLeft.ToString())
        })
        {
            var sw = Stopwatch.StartNew();
            var r = Fmt(service, sql);
            sw.Stop();
            check(!r.Aborted && r.Report.Verified && r.Report.Idempotent && sw.ElapsedMilliseconds < 2_000,
                $"R3-MF6 ({label}): Verified & idempotent in {sw.ElapsedMilliseconds}ms (< 2000ms): {r.AbortReason ?? "ok"}");
        }
        // Right-nested parenthesised JOINs (`t0 JOIN (t1 JOIN (t2 ...))`) trigger O(2^N) ANTLR backtracking
        // inside ScriptDom itself above ~12 levels; verify depth 12 formats cleanly and depth 60 fails closed fast!
        var sbParenJoinRight12 = new StringBuilder("SELECT 1 FROM t0");
        for (var j = 1; j <= 12; j++) sbParenJoinRight12.Append(" JOIN (t").Append(j);
        sbParenJoinRight12.Append(" JOIN t13 ON 1 = 1");
        for (var j = 1; j <= 12; j++) sbParenJoinRight12.Append(") ON 1 = 1");
        sbParenJoinRight12.Append(';');
        var swRight12 = Stopwatch.StartNew();
        var rRight12 = Fmt(service, sbParenJoinRight12.ToString());
        swRight12.Stop();
        check(!rRight12.Aborted && rRight12.Report.Verified && rRight12.Report.Idempotent && swRight12.ElapsedMilliseconds < 2_000,
            $"R3-MF6 (12 right-nested paren JOINs): Verified & idempotent in {swRight12.ElapsedMilliseconds}ms: {rRight12.AbortReason ?? "ok"}");

        var swRight60 = Stopwatch.StartNew();
        var rRight60 = Fmt(service, sbParenJoinRight.ToString());
        swRight60.Stop();
        check(!rRight60.Aborted && rRight60.Report.SkippedSpans.Any(s => s.Kind == "parseError") && swRight60.ElapsedMilliseconds < 2_000,
            $"R3-MF6 (60 right-nested paren JOINs): Fails closed as parseError skipped span in {swRight60.ElapsedMilliseconds}ms without ScriptDom backtracking timeout");

        // ── R3-MF7: Comments at top of CATCH, END TRY -- x, and between END TRY and BEGIN CATCH ──
        var tcTopCatch = Fmt(service, "begin try\n    select 1\nend try\nbegin catch\n    -- log\n    throw;\nend catch");
        check(!tcTopCatch.Aborted && tcTopCatch.Report.Verified && tcTopCatch.Report.Idempotent
            && tcTopCatch.Report.SkippedSpans.Count == 0
            && tcTopCatch.FormattedSql == "BEGIN TRY\n    SELECT 1;\nEND TRY\nBEGIN CATCH\n    -- log\n    THROW;\nEND CATCH",
            $"R3-MF7a (comment top of CATCH): Exact formatted golden: {tcTopCatch.AbortReason ?? tcTopCatch.FormattedSql}");

        var tcEndTryTrail = Fmt(service, "begin try\n    select 1\nend try -- x\nbegin catch\n    throw;\nend catch");
        check(!tcEndTryTrail.Aborted && tcEndTryTrail.Report.Verified && tcEndTryTrail.Report.Idempotent
            && tcEndTryTrail.Report.SkippedSpans.Count == 0
            && tcEndTryTrail.FormattedSql == "BEGIN TRY\n    SELECT 1;\nEND TRY  -- x\nBEGIN CATCH\n    THROW;\nEND CATCH",
            $"R3-MF7b (END TRY -- x): Exact formatted golden: {tcEndTryTrail.AbortReason ?? tcEndTryTrail.FormattedSql}");

        var tcBetween = Fmt(service, "begin try\n    select 1\nend try\n-- between\nbegin catch\n    throw;\nend catch");
        check(!tcBetween.Aborted && tcBetween.Report.Verified && tcBetween.Report.Idempotent
            && tcBetween.Report.SkippedSpans.Count == 0
            && tcBetween.FormattedSql == "BEGIN TRY\n    SELECT 1;\nEND TRY\n-- between\nBEGIN CATCH\n    THROW;\nEND CATCH",
            $"R3-MF7c (comment between END TRY and BEGIN CATCH): Exact formatted golden: {tcBetween.AbortReason ?? tcBetween.FormattedSql}");

        // ── R3-MF8: Clause-boundary comments produce real layout (no silent fallback!) ──
        var cbSelectFrom = Fmt(service, "select a, b\n-- note\nfrom t join s on s.x = t.x where t.a = 1");
        check(!cbSelectFrom.Aborted && cbSelectFrom.Report.Verified && cbSelectFrom.Report.Idempotent
            && cbSelectFrom.Report.SkippedSpans.Count == 0
            && cbSelectFrom.FormattedSql == "SELECT\n    a,\n    b\n-- note\nFROM t\nINNER JOIN s ON s.x = t.x\nWHERE t.a = 1;",
            $"R3-MF8a (own-line comment before FROM): Full layout with zero commentFallback: {cbSelectFrom.AbortReason ?? cbSelectFrom.FormattedSql}");

        var cbInlineBlock = Fmt(service, "select a, b /* note */ from t where a = 1");
        check(!cbInlineBlock.Aborted && cbInlineBlock.Report.Verified && cbInlineBlock.Report.Idempotent
            && cbInlineBlock.Report.SkippedSpans.Count == 0
            && cbInlineBlock.FormattedSql.Contains("SELECT\n    a,\n    b", StringComparison.Ordinal)
            && cbInlineBlock.FormattedSql.Contains("FROM t\nWHERE a = 1;", StringComparison.Ordinal),
            $"R3-MF8b (inline /* */ between clauses): Full layout with zero commentFallback: {cbInlineBlock.AbortReason ?? cbInlineBlock.FormattedSql}");

        var cbCteBody = Fmt(service, "with c as (\n-- cte\nselect a, b from t\n) select a, b from c");
        check(!cbCteBody.Aborted && cbCteBody.Report.Verified && cbCteBody.Report.Idempotent
            && cbCteBody.Report.SkippedSpans.Count == 0
            && cbCteBody.FormattedSql.Contains("-- cte\n    SELECT\n        a,\n        b\n    FROM t", StringComparison.Ordinal),
            $"R3-MF8c (comment in CTE body): Full layout with zero commentFallback: {cbCteBody.AbortReason ?? cbCteBody.FormattedSql}");

        var cbInList = Fmt(service, "select a from t where a in (\n-- first\n1,\n2\n)");
        check(!cbInList.Aborted && cbInList.Report.Verified && cbInList.Report.Idempotent
            && cbInList.Report.SkippedSpans.Count == 0
            && cbInList.FormattedSql.Contains("WHERE a IN (\n", StringComparison.Ordinal)
            && cbInList.FormattedSql.Contains("-- first", StringComparison.Ordinal),
            $"R3-MF8d (comment inside IN list): Full layout with zero commentFallback: {cbInList.AbortReason ?? cbInList.FormattedSql}");

        var cbInsertSelect = Fmt(service, "insert into t (a, b)\n-- load\nselect a, b from s");
        check(!cbInsertSelect.Aborted && cbInsertSelect.Report.Verified && cbInsertSelect.Report.Idempotent
            && cbInsertSelect.Report.SkippedSpans.Count == 0
            && cbInsertSelect.FormattedSql.Contains("INSERT INTO t (a, b)\n-- load\nSELECT\n    a,\n    b\nFROM s;", StringComparison.Ordinal),
            $"R3-MF8e (comment between INSERT and SELECT): Full layout with zero commentFallback: {cbInsertSelect.AbortReason ?? cbInsertSelect.FormattedSql}");

        // ── R3-SF4: Candidate formatted output exceeding MaxScriptCharacters (1M) aborts cleanly ──
        var sb985k = new StringBuilder("SELECT ");
        for (var c = 0; c < 328_000; c++)
        {
            if (c > 0) sb985k.Append(',');
            sb985k.Append('a');
        }
        var bigColList = sb985k.ToString();
        var bigColRes = Fmt(service, bigColList);
        check(bigColRes.Aborted && bigColRes.FormattedSql == bigColList
            && (bigColRes.AbortReason?.Contains("1,000,000", StringComparison.Ordinal) ?? false),
            $"R3-SF4: Output exceeding 1,000,000 chars aborts cleanly and reverts to original SQL: {bigColRes.AbortReason ?? $"len={bigColRes.FormattedSql.Length}"}");

        // ── R3-SF5: Range narrowing without semicolons & inside CREATE PROCEDURE ──
        var sbNoSemi500k = new StringBuilder(500_000);
        for (var i = 1; i <= 10_000; i++)
            sbNoSemi500k.Append("select a, b from dbo.Orders where Id = ").Append(i).Append('\n');
        var noSemi500k = sbNoSemi500k.ToString();
        var swNoSemiRange = Stopwatch.StartNew();
        var noSemiRangeRes = service.Format(new FormatSqlArgs(
            Sql: noSemi500k,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(5_000, 1, 5_000, 44),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = true }, WireJson)));
        swNoSemiRange.Stop();
        check(!noSemiRangeRes.Aborted && noSemiRangeRes.Report.Verified && noSemiRangeRes.Report.Idempotent
            && noSemiRangeRes.FormattedSql.Contains("SELECT\n    a,\n    b\nFROM dbo.Orders\nWHERE Id = 5000;", StringComparison.Ordinal)
            && swNoSemiRange.ElapsedMilliseconds < 2_000,
            $"R3-SF5a: No-semicolon 500 KB one-line range narrows cleanly and formats in {swNoSemiRange.ElapsedMilliseconds}ms: {noSemiRangeRes.AbortReason ?? "ok"}");

        var sbProc500k = new StringBuilder(510_000);
        sbProc500k.Append("CREATE PROCEDURE dbo.BigProc\nAS\nBEGIN\n");
        for (var i = 1; i <= 10_000; i++)
            sbProc500k.Append("    select a, b from dbo.Orders where Id = ").Append(i).Append(";\n");
        sbProc500k.Append("END\n");
        var proc500k = sbProc500k.ToString();
        var swProcRange = Stopwatch.StartNew();
        var procRangeRes = service.Format(new FormatSqlArgs(
            Sql: proc500k,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(5_003, 1, 5_003, 50),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = true }, WireJson)));
        swProcRange.Stop();
        check(!procRangeRes.Aborted && procRangeRes.Report.Verified && procRangeRes.Report.Idempotent
            && procRangeRes.FormattedSql.Contains("    SELECT\n        a,\n        b\n    FROM dbo.Orders\n    WHERE Id = 5000;", StringComparison.Ordinal)
            && swProcRange.ElapsedMilliseconds < 2_000,
            $"R3-SF5b: In-proc 500 KB one-line range narrows inside BEGIN...END and formats in {swProcRange.ElapsedMilliseconds}ms: {procRangeRes.AbortReason ?? "ok"}");

        // ── R3-Nits: Tab expansion in fallback re-indent & CREATE INDEX INCLUDE/ONLINE casing ──
        var tabFallbackRes = Fmt(service, "if 1=1\nbegin\n\tdeclare c cursor for\n\t\tselect a\n\t\tfrom t\nend");
        check(!tabFallbackRes.Aborted && tabFallbackRes.Report.Verified && tabFallbackRes.Report.Idempotent
            && !tabFallbackRes.FormattedSql.Contains('\t')
            && tabFallbackRes.FormattedSql.Contains("    DECLARE c CURSOR FOR\n        SELECT a\n        FROM t;", StringComparison.Ordinal),
            $"R3-Nit1: Tab-indented fallback re-indent expands tabs cleanly without mixing spaces and tabs: {tabFallbackRes.AbortReason ?? tabFallbackRes.FormattedSql}");

        var createIdxRes = Fmt(service, "create index ix on dbo.T (a) include(c) with (online = on);");
        check(!createIdxRes.Aborted && createIdxRes.Report.Verified && createIdxRes.Report.Idempotent
            && createIdxRes.FormattedSql.Contains("INCLUDE(c)", StringComparison.Ordinal)
            && createIdxRes.FormattedSql.Contains("ONLINE = ON", StringComparison.Ordinal),
            $"R3-Nit2: CREATE INDEX cases INCLUDE and ONLINE properly: {createIdxRes.AbortReason ?? createIdxRes.FormattedSql}");

        // ── R3-Adv1 & R3-Adv2 (Critical): CASE/OVER-window op-chain bypasses & INSERT..SELECT / BEGIN TRY..CATCH cfStack bypasses ──
        var r3AdvBombs = new (string Label, string Sql)[]
        {
            ("CASE op-chain bypass", "SELECT 1" + string.Concat(Enumerable.Repeat(string.Concat(Enumerable.Repeat("+1", 49_000)) + "+CASE WHEN 1=1 THEN 1 END", 5))),
            ("CASE boolean-chain bypass", "SELECT 1 WHERE 1=1" + string.Concat(Enumerable.Repeat(string.Concat(Enumerable.Repeat(" AND 1=1", 49_000)) + " AND 1=CASE WHEN 1=1 THEN 1 END", 2))),
            ("OVER send op-chain bypass", "SELECT 1" + string.Concat(Enumerable.Repeat(string.Concat(Enumerable.Repeat("+1", 49_000)) + "+SUM(1) OVER send", 5)) + " FROM t WINDOW send AS ()"),
            ("ELSE IF INSERT SELECT 30k", "if 1=1 insert t select 1 " + string.Concat(Enumerable.Repeat("else if 1=1 insert t select 1 ", 30_000))),
            ("WHILE IF INSERT SELECT 20k", "while 1=1 " + string.Concat(Enumerable.Repeat("if 1=1 insert t select 1 else while 1=1 ", 20_000)) + "print 1"),
            ("ELSE IF BEGIN TRY/CATCH 17k", "if 1=1 begin try end try begin catch end catch " + string.Concat(Enumerable.Repeat("else if 1=1 begin try end try begin catch end catch ", 17_000))),
            ("WHILE IF BEGIN TRY/CATCH 15k", "while 1=1 " + string.Concat(Enumerable.Repeat("if 1=1 begin try end try begin catch end catch else while 1=1 ", 15_000)) + "print 1")
        };
        foreach (var (label, sql) in r3AdvBombs)
        {
            var r = Fmt(service, sql);
            check(!r.Aborted && r.Report.SkippedSpans.Any(s => s.Kind == "parseError"),
                $"R3-Adv ({label}): Fails closed as parseError skipped span without crashing: aborted={r.Aborted}, skipped={r.Report.SkippedSpans.Count}");
        }

        // ── R3-Adv3 (High): autoGenAliases opaque call-target protection in CREATE VIEW, inline TVF, SET, DECLARE, RETURN, and 4-part call targets ──
        var r3AdvAliasCases = new (string Label, string Sql)[]
        {
            ("CREATE VIEW .STIsValid()", "CREATE VIEW dbo.v AS SELECT Id FROM Orders WHERE Orders.Geo.STIsValid() = 1;"),
            ("Inline TVF .STIsValid()", "CREATE FUNCTION dbo.f() RETURNS TABLE AS RETURN (SELECT Id FROM Orders WHERE Orders.Geo.STIsValid() = 1);"),
            ("SET @x = (SELECT ... .STIsValid())", "DECLARE @x INT; SET @x = (SELECT TOP 1 Id FROM Orders WHERE Orders.Geo.STIsValid() = 1);"),
            ("DECLARE @x = (SELECT ... .STIsValid())", "DECLARE @x INT = (SELECT TOP 1 Id FROM Orders WHERE Orders.Geo.STIsValid() = 1);"),
            ("RETURN (SELECT ... .STIsValid())", "RETURN (SELECT TOP 1 Id FROM Orders WHERE Orders.Geo.STIsValid() = 1);"),
            ("4-part HomeDb.dbo.Orders.Geo.STIsValid()", "SELECT Id FROM Orders WHERE HomeDb.dbo.Orders.Geo.STIsValid() = 1;")
        };
        foreach (var (label, sql) in r3AdvAliasCases)
        {
            var r = Fmt(service, sql, options: new { autoGenAliases = "initials" }, catalog: homeCatalog);
            check(!r.Aborted && r.Report.Verified && r.Report.Idempotent
                && !r.FormattedSql.Contains("Orders o", StringComparison.Ordinal),
                $"R3-Adv3 ({label}): Leaves Orders unaliased so qualifier stays valid: {r.AbortReason ?? r.FormattedSql}");
        }

        // ── R3-Adv4 (Medium): Comments right after JOIN / CROSS APPLY never reorder before the join keyword ──
        foreach (var (label, sql) in new[]
        {
            ("JOIN /* note */ s", "SELECT a FROM t JOIN /* note */ s ON s.x = t.x"),
            ("CROSS APPLY /* note */ fn()", "SELECT a FROM t CROSS APPLY /* note */ dbo.fn(t.a) f")
        })
        {
            var rDef = Fmt(service, sql);
            var rLayoutOnly = Fmt(service, sql, enabledClasses: new { layout = true, casing = true, normalize = false, rewrite = false });
            check(!rDef.Aborted && rDef.Report.Verified && rDef.Report.Idempotent && HasCommentsInRelativeOrder(sql, rDef.FormattedSql)
                && rDef.FormattedSql.Contains('\n') && rDef.Report.SkippedSpans.Count == 0,
                $"R3-Adv4 ({label}, default): Keeps comment after keyword with full layout: {rDef.AbortReason ?? rDef.FormattedSql}");
            check(!rLayoutOnly.Aborted && rLayoutOnly.Report.Verified && rLayoutOnly.Report.Idempotent && HasCommentsInRelativeOrder(sql, rLayoutOnly.FormattedSql)
                && rLayoutOnly.FormattedSql.Contains('\n') && rLayoutOnly.Report.SkippedSpans.Count == 0,
                $"R3-Adv4 ({label}, Normalize=off): Keeps comment after keyword with full layout: {rLayoutOnly.AbortReason ?? rLayoutOnly.FormattedSql}");
        }

        // ── R3-Adv5 (Medium): Preserved extra semicolons never reorder across comments ──
        foreach (var (label, sql) in new[]
        {
            ("SELECT 1;;\\n-- note\\nSELECT 2;", "SELECT 1;;\n-- note\nSELECT 2;"),
            ("SELECT 1;\\n-- note\\n;", "SELECT 1;\n-- note\n;")
        })
        {
            var rNormOff = Fmt(service, sql, enabledClasses: new { layout = true, casing = true, normalize = false, rewrite = false });
            var rPreserve = Fmt(service, sql, options: new { semicolons = "preserve" });
            check(!rNormOff.Aborted && rNormOff.Report.Verified && rNormOff.Report.Idempotent
                && rNormOff.FormattedSql.IndexOf(";;", StringComparison.Ordinal) < (sql.Contains(";;") ? rNormOff.FormattedSql.IndexOf("-- note", StringComparison.Ordinal) : int.MaxValue)
                && (!sql.EndsWith("\n;") || rNormOff.FormattedSql.IndexOf("-- note", StringComparison.Ordinal) < rNormOff.FormattedSql.LastIndexOf(';')),
                $"R3-Adv5 ({label}, Normalize=off): Preserves exact semicolon/comment stream order: {rNormOff.AbortReason ?? rNormOff.FormattedSql}");
            check(!rPreserve.Aborted && rPreserve.Report.Verified && rPreserve.Report.Idempotent
                && rPreserve.FormattedSql.IndexOf(";;", StringComparison.Ordinal) < (sql.Contains(";;") ? rPreserve.FormattedSql.IndexOf("-- note", StringComparison.Ordinal) : int.MaxValue)
                && (!sql.EndsWith("\n;") || rPreserve.FormattedSql.IndexOf("-- note", StringComparison.Ordinal) < rPreserve.FormattedSql.LastIndexOf(';')),
                $"R3-Adv5 ({label}, preserve): Preserves exact semicolon/comment stream order: {rPreserve.AbortReason ?? rPreserve.FormattedSql}");
        }

        // ── R3-Adv8 (Low): No-semicolon range narrowing keeps working AFTER an earlier IF/WHILE in the same batch ──
        var sbNoSemiAfterIf = new StringBuilder(500_000);
        sbNoSemiAfterIf.Append("IF @flag = 1 PRINT 'start'\n");
        for (var i = 1; i <= 10_000; i++)
            sbNoSemiAfterIf.Append("select a, b from dbo.Orders where Id = ").Append(i).Append('\n');
        var noSemiAfterIfSql = sbNoSemiAfterIf.ToString();
        var swAfterIfRange = Stopwatch.StartNew();
        var afterIfRangeRes = service.Format(new FormatSqlArgs(
            Sql: noSemiAfterIfSql,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(5_001, 1, 5_001, 45),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = true }, WireJson)));
        swAfterIfRange.Stop();
        check(!afterIfRangeRes.Aborted && afterIfRangeRes.Report.Verified && afterIfRangeRes.Report.Idempotent
            && afterIfRangeRes.FormattedSql.Contains("SELECT\n    a,\n    b\nFROM dbo.Orders\nWHERE Id = 5000;", StringComparison.Ordinal)
            && swAfterIfRange.ElapsedMilliseconds < 2_000,
            $"R3-Adv8: No-semicolon range narrows cleanly AFTER earlier IF statement ({swAfterIfRange.ElapsedMilliseconds}ms): {afterIfRangeRes.AbortReason ?? "ok"}");

        // ── R3-Adv10 (Low): TRUNCATE TABLE ... WITH (PARTITIONS (...)) inside single-statement IF/WHILE formats directly without fallback ──
        foreach (var (label, sql) in new[]
        {
            ("IF TRUNCATE PARTITIONS", "IF @x = 1 TRUNCATE TABLE dbo.t WITH (PARTITIONS (1, 3 TO 5));"),
            ("IF ELSE TRUNCATE PARTITIONS", "IF @x = 1 PRINT 1 ELSE TRUNCATE TABLE dbo.t WITH (PARTITIONS (1, 3 TO 5));"),
            ("WHILE TRUNCATE PARTITIONS", "WHILE @x = 1 TRUNCATE TABLE dbo.t WITH (PARTITIONS (1, 3 TO 5));")
        })
        {
            var r = Fmt(service, sql);
            check(!r.Aborted && r.Report.Verified && r.Report.Idempotent
                && r.Report.SkippedSpans.Count == 0
                && r.FormattedSql.Contains("WITH (PARTITIONS(1, 3 TO 5))", StringComparison.Ordinal),
                $"R3-Adv10 ({label}): Formats directly without fallback and preserves closing )): {r.AbortReason ?? r.FormattedSql}");
        }
    }

    private sealed class UnparseablePass1StubFormatter : ISqlDialectFormatter
    {
        public SqlFormatDialect Dialect => SqlFormatDialect.Tsql;

        public DialectFormatOutput Format(
            string maskedSql,
            string sentinelPrefix,
            SqlFormatResolvedOptions options,
            FormatEnabledClasses enabledClasses,
            FormatBehaviorOptions behavior,
            IReadOnlySet<string> disabledRules,
            DocPrintConfig printConfig,
            CancellationToken cancellationToken,
            SqlFormatCatalogMetadata? metadata = null)
        {
            if (maskedSql.Contains("BROKEN_SQL", StringComparison.Ordinal))
            {
                return new DialectFormatOutput(
                    maskedSql,
                    [],
                    [],
                    [new FormatSqlSkippedSpan("parseError", 1, 1, "Simulated pass-2 parse error.")],
                    [],
                    HadParseErrors: true,
                    ParseErrorMessage: "Simulated pass-2 parse error.");
            }
            return new DialectFormatOutput(
                "SELECT 1; -- BROKEN_SQL",
                [new DeclaredTokenEdit("normalize", "semicolons", null, ";"), new DeclaredTokenEdit("normalize", "comment", null, "-- BROKEN_SQL")],
                [],
                [],
                [],
                HadParseErrors: false);
        }
    }

    private static void Round4ReviewRegressionChecks(SqlFormatService service, Action<bool, string> check)
    {
        // ── R4-MF1: Parse-error & abort reasons are sanitized and capped surrogate-safely <= 480 chars ──
        var longLiteral1 = "select 'x" + new string('a', 3_000);
        var longLiteral2 = "select * from t where '" + new string('a', 3_000) + "'";
        foreach (var (label, sql) in new[] { ("unterminated 3k literal", longLiteral1), ("bad predicate 3k literal", longLiteral2) })
        {
            var skipRes = Fmt(service, sql, behavior: new { insertFinalNewline = false, verifyFormattingOutput = true, parseFailurePolicy = "skipStatement" });
            check(!skipRes.Aborted
                && skipRes.Report.SkippedSpans.Count > 0
                && skipRes.Report.SkippedSpans.All(s => s.Reason.Length is >= 1 and <= SqlFormatService.MaxReasonChars)
                && !skipRes.Report.SkippedSpans[0].Reason.Contains("aaaaaaaaaa", StringComparison.Ordinal),
                $"R4-MF1 ({label}, skipStatement): SkippedSpan reason is sanitized and <= 480 chars (len={skipRes.Report.SkippedSpans.FirstOrDefault()?.Reason.Length})");

            var abortRes = Fmt(service, sql, behavior: new { insertFinalNewline = false, verifyFormattingOutput = true, parseFailurePolicy = "abort" });
            check(abortRes.Aborted
                && abortRes.AbortReason is { Length: >= 1 and <= SqlFormatService.MaxReasonChars }
                && abortRes.Report.AbortReason is { Length: >= 1 and <= SqlFormatService.MaxReasonChars }
                && !abortRes.AbortReason.Contains("aaaaaaaaaa", StringComparison.Ordinal)
                && abortRes.Report.SkippedSpans.All(s => s.Reason.Length is >= 1 and <= SqlFormatService.MaxReasonChars),
                $"R4-MF1 ({label}, abort): AbortReason & SkippedSpans sanitized and <= 480 chars (len={abortRes.AbortReason?.Length})");
        }

        // Surrogate-safe truncation check (emoji surrogate pair right on boundary 479/480)
        var surrogateStr = new string('x', 478) + "😀" + "tail";
        var truncated = SqlFormatService.TruncateSurrogateSafe(surrogateStr, 480);
        check(truncated.Length <= 480 && !char.IsHighSurrogate(truncated[^2]) && !char.IsLowSurrogate(truncated[^2]),
            $"R4-MF1 (surrogate-safe): TruncateSurrogateSafe never splits UTF-16 surrogate pairs (len={truncated.Length})");

        // ── R4-MF2: Parenthesis-nested operator chains fail closed without StackOverflow ──
        var r4Bombs = new (string Label, string Sql)[]
        {
            ("5x45000 paren +", "SELECT " + new string('(', 5) + "1" + string.Concat(Enumerable.Repeat(string.Concat(Enumerable.Repeat("+1", 45_000)) + ")", 5))),
            ("5x49000 paren +", "SELECT " + new string('(', 5) + "1" + string.Concat(Enumerable.Repeat(string.Concat(Enumerable.Repeat("+1", 49_000)) + ")", 5))),
            ("9x25000 paren +", "SELECT " + new string('(', 9) + "1" + string.Concat(Enumerable.Repeat(string.Concat(Enumerable.Repeat("+1", 25_000)) + ")", 9))),
            ("12x20000 paren +", "SELECT " + new string('(', 12) + "1" + string.Concat(Enumerable.Repeat(string.Concat(Enumerable.Repeat("+1", 20_000)) + ")", 12))),
            ("COALESCE 5x45000", "SELECT " + string.Concat(Enumerable.Repeat("COALESCE(", 5)) + "1" + string.Concat(Enumerable.Repeat(string.Concat(Enumerable.Repeat("+1", 45_000)) + ", 1)", 5))),
            ("5x24000 paren AND", "SELECT 1 WHERE " + new string('(', 5) + "1=1" + string.Concat(Enumerable.Repeat(string.Concat(Enumerable.Repeat(" AND 1=1", 24_000)) + ")", 5)))
        };
        foreach (var (label, sql) in r4Bombs)
        {
            var r = Fmt(service, sql);
            check(!r.Aborted && r.Report.SkippedSpans.Any(s => s.Kind == "parseError"),
                $"R4-MF2 ({label}): Fails closed as parseError without overflowing stack");
        }

        // ── R4-MF3: Non-default-schema modules skip qualifyDefaultSchema & unqualified table catalog lookups ──
        var dualSchemaCatalog = new SqlFormatCatalogMetadata(
            DefaultSchema: "dbo",
            IsCaseSensitiveOrBinary: false,
            Tables:
            [
                new SqlFormatCatalogTable("dbo", "Orders", ["Id", "CustomerId", "DboOnly"]),
                new SqlFormatCatalogTable("sales", "Orders", ["Id", "SalesRepId"])
            ],
            DatabaseName: "SalesDb");

        var moduleRewriteOpts = new
        {
            qualifyDefaultSchema = "connectionDefault",
            qualifyColumns = "qualify",
            qualifySingleTableExempt = false,
            autoGenAliases = "initials",
            identCase = "matchCatalog"
        };

        var salesModules = new (string Label, string Sql)[]
        {
            ("sales PROCEDURE", "CREATE PROCEDURE sales.p AS SELECT id FROM orders;"),
            ("ALTER sales PROCEDURE", "ALTER PROCEDURE sales.p AS SELECT id FROM orders;"),
            ("sales VIEW", "CREATE VIEW sales.v AS SELECT id FROM orders;"),
            ("sales inline TVF", "CREATE FUNCTION sales.f() RETURNS TABLE AS RETURN (SELECT id FROM orders);"),
            ("sales scalar FUNCTION", "CREATE FUNCTION sales.sf() RETURNS INT AS BEGIN DECLARE @x INT; SELECT @x = id FROM orders; RETURN @x; END;"),
            ("sales TRIGGER", "CREATE TRIGGER sales.tr ON sales.Orders AFTER INSERT AS BEGIN SELECT id FROM orders; END;")
        };

        foreach (var (label, sql) in salesModules)
        {
            var r = Fmt(service, sql, options: moduleRewriteOpts, catalog: dualSchemaCatalog);
            check(!r.Aborted && r.Report.Verified && r.Report.Idempotent
                && !r.FormattedSql.Contains("dbo.Orders", StringComparison.OrdinalIgnoreCase)
                && !r.FormattedSql.Contains("orders o", StringComparison.OrdinalIgnoreCase)
                && !r.FormattedSql.Contains("o.Id", StringComparison.OrdinalIgnoreCase)
                && r.Report.InactiveRules.Any(ir => ir.Rule == "qualifyDefaultSchema" && ir.Reason == "requiresMetadata")
                && r.Report.InactiveRules.Any(ir => ir.Rule == "qualifyColumns" && ir.Reason == "requiresMetadata")
                && r.Report.InactiveRules.Any(ir => ir.Rule == "autoGenAliases" && ir.Reason == "requiresMetadata")
                && r.Report.InactiveRules.Any(ir => ir.Rule == "identCase" && ir.Reason == "requiresMetadata"),
                $"R4-MF3 ({label}): Skips dbo qualification/catalog binding on unqualified table and reports requiresMetadata: {r.AbortReason ?? r.FormattedSql}");
        }

        // Positive control: dbo-schema procedure STILL qualifies dbo.Orders when DefaultSchema is dbo
        var dboProcRes = Fmt(service, "CREATE PROCEDURE dbo.p AS SELECT id FROM orders;", options: new { qualifyDefaultSchema = "connectionDefault" }, catalog: dualSchemaCatalog);
        check(!dboProcRes.Aborted && dboProcRes.Report.Verified && dboProcRes.Report.Idempotent
            && dboProcRes.FormattedSql.Contains("FROM dbo.orders;", StringComparison.OrdinalIgnoreCase),
            $"R4-MF3 (dbo.p positive control): Qualifies default schema inside dbo-schema module: {dboProcRes.AbortReason ?? dboProcRes.FormattedSql}");

        // Explicitly qualified sales.Orders inside sales.p STILL resolves sales.Orders cleanly
        var explicitSalesRes = Fmt(service, "CREATE PROCEDURE sales.p AS SELECT salesrepid FROM sales.orders;", options: new { identCase = "matchCatalog" }, catalog: dualSchemaCatalog);
        check(!explicitSalesRes.Aborted && explicitSalesRes.Report.Verified && explicitSalesRes.Report.Idempotent
            && explicitSalesRes.FormattedSql.Contains("SalesRepId", StringComparison.Ordinal)
            && explicitSalesRes.FormattedSql.Contains("FROM sales.Orders;", StringComparison.Ordinal),
            $"R4-MF3 (explicit sales.Orders inside sales.p): Still resolves explicitly qualified table: {explicitSalesRes.AbortReason ?? explicitSalesRes.FormattedSql}");

        // ── R4-SF1: Recovery slices keep same-line trailing comments attached ──
        var rec1 = Fmt(service, "select * from t where;\nupdate x set a = 1; -- note");
        check(!rec1.Aborted && rec1.Report.Verified && rec1.Report.Idempotent
            && rec1.Report.SkippedSpans.Any(s => s.Kind == "parseError")
            && rec1.FormattedSql.Contains("a = 1;  -- note", StringComparison.Ordinal),
            $"R4-SF1a: Recovery slice keeps `-- note` attached to UPDATE line: {rec1.AbortReason ?? rec1.FormattedSql}");

        var rec2 = Fmt(service, "select 1 from;\nselect 3 -- c");
        check(!rec2.Aborted && rec2.Report.Verified && rec2.Report.Idempotent
            && rec2.Report.SkippedSpans.Any(s => s.Kind == "parseError")
            && rec2.FormattedSql.Contains("SELECT 3;  -- c", StringComparison.Ordinal),
            $"R4-SF1b: Recovery slice keeps `-- c` on SELECT 3 line and stays idempotent: {rec2.AbortReason ?? rec2.FormattedSql}");

        // ── R4-SF2: Unbracketed `go` at line start, `[window]` strip guard, `;WITH` in IF/WHILE body, and "output does not parse" ──
        foreach (var verify in new[] { true, false })
        {
            var beh = new { insertFinalNewline = false, verifyFormattingOutput = verify };

            var goColRes = Fmt(service, "select a, go from t", behavior: beh);
            var goLines = goColRes.FormattedSql.Split('\n');
            var startsWithBareGo = goLines.Any(l => l.Trim().Equals("go", StringComparison.OrdinalIgnoreCase));
            check(!goColRes.Aborted && !startsWithBareGo && (!verify || (goColRes.Report.Verified && goColRes.Report.Idempotent)),
                $"R4-SF2a (verify={verify}): `select a, go from t` never places unbracketed `go` alone on a line: {goColRes.AbortReason ?? goColRes.FormattedSql}");

            var singleGoRes = Fmt(service, "select go from t", options: new { nlAfterSelect = true }, behavior: beh);
            check(!singleGoRes.Aborted && !singleGoRes.FormattedSql.Split('\n').Any(l => l.Trim().Equals("go", StringComparison.OrdinalIgnoreCase))
                && (!verify || (singleGoRes.Report.Verified && singleGoRes.Report.Idempotent)),
                $"R4-SF2a2 (verify={verify}): `select go from t` with nlAfterSelect never places unbracketed `go` on its own line: {singleGoRes.AbortReason ?? singleGoRes.FormattedSql}");

            var winStripRes = Fmt(service, "select [window], [apply], [openjson] from dbo.t", options: new { sqlBrackets = "strip" }, behavior: beh);
            check(!winStripRes.Aborted && winStripRes.FormattedSql.Contains("[window]", StringComparison.Ordinal)
                && winStripRes.FormattedSql.Contains("[apply]", StringComparison.Ordinal)
                && winStripRes.FormattedSql.Contains("[openjson]", StringComparison.Ordinal)
                && (!verify || (winStripRes.Report.Verified && winStripRes.Report.Idempotent)),
                $"R4-SF2b (verify={verify}): sqlBrackets:strip preserves [window]/[apply]/[openjson]: {winStripRes.AbortReason ?? winStripRes.FormattedSql}");

            var ifCteRes = Fmt(service, "if 1 = 1 with c as (select 1 as a) select a from c", options: new { semicolonWith = "always" }, behavior: beh);
            check(!ifCteRes.Aborted && !ifCteRes.FormattedSql.Contains(";WITH", StringComparison.OrdinalIgnoreCase)
                && (!verify || (ifCteRes.Report.Verified && ifCteRes.Report.Idempotent)),
                $"R4-SF2c (verify={verify}): IF single-statement CTE never emits `;WITH`: {ifCteRes.AbortReason ?? ifCteRes.FormattedSql}");

            var whileCteRes = Fmt(service, "while 1 = 1 with c as (select 1 as a) select a from c", options: new { semicolonWith = "always" }, behavior: beh);
            check(!whileCteRes.Aborted && !whileCteRes.FormattedSql.Contains(";WITH", StringComparison.OrdinalIgnoreCase)
                && (!verify || (whileCteRes.Report.Verified && whileCteRes.Report.Idempotent)),
                $"R4-SF2c2 (verify={verify}): WHILE single-statement CTE never emits `;WITH`: {whileCteRes.AbortReason ?? whileCteRes.FormattedSql}");
        }

        var stubService = new SqlFormatService([new UnparseablePass1StubFormatter()]);
        var unparseableRes = Fmt(stubService, "select 1");
        check(unparseableRes.Aborted
            && unparseableRes.AbortReason is not null
            && unparseableRes.AbortReason.Contains("output does not parse", StringComparison.OrdinalIgnoreCase),
            $"R4-SF2d: Pass-2 introduced parse error reports 'output does not parse': {unparseableRes.AbortReason}");

        // ── R4-SF3: CRLF single-line range formatting emits zero bare LF ──
        const string crlfDoc = "select a from t\r\nselect b from s where x=1\r\nselect c from u";
        var crlfRangeRes = service.Format(new FormatSqlArgs(
            Sql: crlfDoc,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(2, 1, 2, 26),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = true, lineEndings = "preserve" }, WireJson)));
        var hasLoneLf = false;
        for (var idx = 0; idx < crlfRangeRes.FormattedSql.Length; idx++)
        {
            if (crlfRangeRes.FormattedSql[idx] == '\n' && (idx == 0 || crlfRangeRes.FormattedSql[idx - 1] != '\r'))
            {
                hasLoneLf = true;
                break;
            }
        }
        check(!crlfRangeRes.Aborted && crlfRangeRes.Report.Verified && crlfRangeRes.Report.Idempotent
            && crlfRangeRes.FormattedSql.Contains("SELECT\r\n    b\r\nFROM s\r\nWHERE x = 1;", StringComparison.Ordinal)
            && !hasLoneLf,
            $"R4-SF3: CRLF single-line range preserves CRLF with zero lone LF: {crlfRangeRes.AbortReason ?? crlfRangeRes.FormattedSql.Replace("\r", "\\r").Replace("\n", "\\n")}");

        // ── R4-SF4: `||=` (ConcatEquals) & graph `FOR PATH` with verification ON and OFF ──
        foreach (var verify in new[] { true, false })
        {
            var beh = new { insertFinalNewline = false, verifyFormattingOutput = verify };

            var concatEqRes = Fmt(service, "set @s ||= 'x'", behavior: beh);
            check(!concatEqRes.Aborted && concatEqRes.FormattedSql.Contains("SET @s ||= 'x';", StringComparison.Ordinal)
                && (!verify || (concatEqRes.Report.Verified && concatEqRes.Report.Idempotent)),
                $"R4-SF4a (verify={verify}): `SET @s ||= 'x'` preserves ||= operator: {concatEqRes.AbortReason ?? concatEqRes.FormattedSql}");

            var updConcatEqRes = Fmt(service, "update dbo.t set s ||= 'x'", behavior: beh);
            check(!updConcatEqRes.Aborted && updConcatEqRes.FormattedSql.Contains("s ||= 'x'", StringComparison.Ordinal)
                && (!verify || (updConcatEqRes.Report.Verified && updConcatEqRes.Report.Idempotent)),
                $"R4-SF4b (verify={verify}): `UPDATE SET s ||= 'x'` preserves ||= operator: {updConcatEqRes.AbortReason ?? updConcatEqRes.FormattedSql}");

            var forPathRes = Fmt(service, "select p1.Name from Person p1, friendOf for path f, Person for path p2 where match(shortest_path(p1(-(f)->p2)+))", behavior: beh);
            check(!forPathRes.Aborted
                && forPathRes.FormattedSql.Contains("friendOf FOR PATH f", StringComparison.Ordinal)
                && forPathRes.FormattedSql.Contains("Person FOR PATH p2", StringComparison.Ordinal)
                && (!verify || (forPathRes.Report.Verified && forPathRes.Report.Idempotent)),
                $"R4-SF4c (verify={verify}): Graph `FOR PATH` preserved and cased cleanly: {forPathRes.AbortReason ?? forPathRes.FormattedSql}");
        }

        // ── R4-SF5: `casingOnly` preserves parseError skippedSpans & marks layout inactive ──
        var casingOnlyRes = Fmt(
            service,
            "select 1\nGO\nselect * from where\nGO\nselect 2",
            behavior: new { insertFinalNewline = false, verifyFormattingOutput = true, parseFailurePolicy = "casingOnly" });
        check(!casingOnlyRes.Aborted && casingOnlyRes.Report.Verified && casingOnlyRes.Report.Idempotent
            && casingOnlyRes.FormattedSql.Contains("SELECT 1", StringComparison.Ordinal)
            && casingOnlyRes.Report.SkippedSpans.Any(s => s.Kind == "parseError")
            && casingOnlyRes.Report.InactiveRules.Any(r => r.Reason == "requiresLayout"),
            $"R4-SF5: casingOnly keeps parseError skippedSpans and marks layout inactive: spans={casingOnlyRes.Report.SkippedSpans.Count}, inactive={casingOnlyRes.Report.InactiveRules.Count}");

        // ── R4-Nits: OVER depth 7+, `select 1 /*x*/ ; /*y*/ ; select 2`, ENCRYPTED/MASKED/HISTORY_TABLE/AS JSON, JOIN/CASE block comments ──
        var overDepth7 = "select " + string.Concat(Enumerable.Repeat("(select sum(1) over (order by ", 7)) + "1" + string.Concat(Enumerable.Repeat("))", 7));
        var overDepth7Res = Fmt(service, overDepth7);
        check(!overDepth7Res.Aborted && overDepth7Res.Report.Verified && overDepth7Res.Report.Idempotent,
            $"R4-Nit1: Nested OVER(ORDER BY (subquery)) at depth 7 is verified and idempotent: {overDepth7Res.AbortReason}");

        foreach (var semiMode in new[] { "onlyWhereRequired", "always", "preserve" })
        {
            var cmtSemiRes = Fmt(service, "select 1 /*x*/ ; /*y*/ ; select 2", options: new { semicolons = semiMode });
            check(!cmtSemiRes.Aborted && cmtSemiRes.Report.Verified && cmtSemiRes.Report.Idempotent
                && HasCommentsInRelativeOrder("select 1 /*x*/ ; /*y*/ ; select 2", cmtSemiRes.FormattedSql),
                $"R4-Nit2 (semicolons={semiMode}): `select 1 /*x*/ ; /*y*/ ; select 2` is verified and idempotent: {cmtSemiRes.AbortReason ?? cmtSemiRes.FormattedSql}");
        }

        const string contextualKwSql = """
            create table dbo.T (
                a int masked with (function = 'default()'),
                b nvarchar(10) encrypted with (column_encryption_key = MyKey, encryption_type = deterministic, algorithm = 'AEAD_AES_256_CBC_HMAC_SHA_256')
            ) with (system_versioning = on (history_table = dbo.T_History));
            select * from openjson(@j) with (x nvarchar(max) '$.x' as json);
            """;
        var contextualKwRes = Fmt(service, contextualKwSql);
        check(!contextualKwRes.Aborted && contextualKwRes.Report.Verified && contextualKwRes.Report.Idempotent
            && contextualKwRes.FormattedSql.Contains("MASKED WITH", StringComparison.Ordinal)
            && contextualKwRes.FormattedSql.Contains("ENCRYPTED WITH", StringComparison.Ordinal)
            && contextualKwRes.FormattedSql.Contains("HISTORY_TABLE", StringComparison.Ordinal)
            && contextualKwRes.FormattedSql.Contains("AS JSON", StringComparison.Ordinal),
            $"R4-Nit4: Contextual keywords MASKED/ENCRYPTED/HISTORY_TABLE/AS JSON cased uppercase: {contextualKwRes.AbortReason ?? contextualKwRes.FormattedSql}");

        var joinBlockCmtRes = Fmt(service, "select * from t join u /* x */\n on t.id = u.id");
        check(!joinBlockCmtRes.Aborted && joinBlockCmtRes.Report.Verified && joinBlockCmtRes.Report.Idempotent
            && joinBlockCmtRes.FormattedSql.IndexOf("/* x */", StringComparison.Ordinal) < joinBlockCmtRes.FormattedSql.IndexOf("ON t.id", StringComparison.Ordinal),
            $"R4-BlockCmt1: `join u /* x */\\n on t.id = u.id` keeps /* x */ before ON: {joinBlockCmtRes.AbortReason ?? joinBlockCmtRes.FormattedSql}");

        var caseBlockCmtRes = Fmt(service, "select case when a = 1 /* x */\n then 1 end from t");
        check(!caseBlockCmtRes.Aborted && caseBlockCmtRes.Report.Verified && caseBlockCmtRes.Report.Idempotent
            && caseBlockCmtRes.FormattedSql.IndexOf("/* x */", StringComparison.Ordinal) < caseBlockCmtRes.FormattedSql.IndexOf("THEN 1", StringComparison.Ordinal),
            $"R4-BlockCmt2: `when a = 1 /* x */\\n then 1` keeps /* x */ before THEN: {caseBlockCmtRes.AbortReason ?? caseBlockCmtRes.FormattedSql}");

        // ── Round 4 Adversarial Review Follow-Up Checks (7 findings) ──

        // High #1: `||` Concat, `<<` LeftShift, `>>` RightShift, and legacy/unknown comparison ops never fabricate `+`/`=`
        foreach (var verifyFlag in new[] { true, false })
        {
            var concatRes = Fmt(service, "SELECT 'a' || 'b';", behavior: new { verifyFormattingOutput = verifyFlag });
            check(!concatRes.Aborted && (!verifyFlag || (concatRes.Report.Verified && concatRes.Report.Idempotent))
                && concatRes.FormattedSql.Contains("'a' || 'b'", StringComparison.Ordinal)
                && !concatRes.FormattedSql.Contains('+', StringComparison.Ordinal),
                $"R4-Adv-H1a (verify={verifyFlag}): `||` concat preserved verbatim: {concatRes.AbortReason ?? concatRes.FormattedSql}");

            var shiftRes = Fmt(service, "SELECT 1 << 2, 8 >> 1;", behavior: new { verifyFormattingOutput = verifyFlag });
            check(!shiftRes.Aborted && (!verifyFlag || (shiftRes.Report.Verified && shiftRes.Report.Idempotent))
                && shiftRes.FormattedSql.Contains("1 << 2", StringComparison.Ordinal)
                && shiftRes.FormattedSql.Contains("8 >> 1", StringComparison.Ordinal),
                $"R4-Adv-H1b (verify={verifyFlag}): `<<` and `>>` shift operators preserved: {shiftRes.AbortReason ?? shiftRes.FormattedSql}");
        }
        var concatCompactRes = Fmt(service, "SELECT 'a' || 'b';", options: new { opSpacingConcat = "compact", opSpacingArithmetic = "spaced" });
        check(!concatCompactRes.Aborted && concatCompactRes.Report.Verified && concatCompactRes.Report.Idempotent
            && concatCompactRes.FormattedSql.Contains("'a'||'b'", StringComparison.Ordinal),
            $"R4-Adv-H1c: `||` respects opSpacingConcat='compact': {concatCompactRes.AbortReason ?? concatCompactRes.FormattedSql}");

        // High #2: `CREATE TRIGGER sales.tr ON orders` never rewrites `ON orders` to `ON dbo.orders`
        var salesTrgUnqualRes = Fmt(
            service,
            "CREATE TRIGGER sales.tr ON orders AFTER INSERT AS SELECT id FROM orders;",
            options: new { qualifyDefaultSchema = "connectionDefault", identCase = "matchCatalog" },
            catalog: dualSchemaCatalog);
        check(!salesTrgUnqualRes.Aborted && salesTrgUnqualRes.Report.Verified && salesTrgUnqualRes.Report.Idempotent
            && salesTrgUnqualRes.FormattedSql.Contains("ON orders", StringComparison.Ordinal)
            && !salesTrgUnqualRes.FormattedSql.Contains("dbo.orders", StringComparison.OrdinalIgnoreCase)
            && !salesTrgUnqualRes.FormattedSql.Contains("ON Orders", StringComparison.Ordinal)
            && salesTrgUnqualRes.Report.InactiveRules.Any(r => r.Rule == "qualifyDefaultSchema" && r.Reason == "requiresMetadata"),
            $"R4-Adv-H2a: CREATE TRIGGER sales.tr ON orders preserves unqualified target table & body: {salesTrgUnqualRes.AbortReason ?? salesTrgUnqualRes.FormattedSql}");

        var salesTrgNoBodyRefRes = Fmt(
            service,
            "CREATE TRIGGER sales.tr ON orders AFTER INSERT AS RETURN;",
            options: new { qualifyDefaultSchema = "connectionDefault", identCase = "matchCatalog" },
            catalog: dualSchemaCatalog);
        check(!salesTrgNoBodyRefRes.Aborted && salesTrgNoBodyRefRes.Report.Verified && salesTrgNoBodyRefRes.Report.Idempotent
            && salesTrgNoBodyRefRes.FormattedSql.Contains("ON orders", StringComparison.Ordinal)
            && !salesTrgNoBodyRefRes.FormattedSql.Contains("dbo.orders", StringComparison.OrdinalIgnoreCase)
            && salesTrgNoBodyRefRes.Report.InactiveRules.Any(r => r.Rule == "qualifyDefaultSchema" && r.Reason == "requiresMetadata"),
            $"R4-Adv-H2b: CREATE TRIGGER sales.tr ON orders (no body table ref) preserves ON orders & reports requiresMetadata: {salesTrgNoBodyRefRes.AbortReason ?? salesTrgNoBodyRefRes.FormattedSql}");

        // Medium #3: `casingOnly` fallback does not leak discarded Batch-1 AST conflicts, ambiguousColumns, or commentFallback spans
        var ambigCatalog = new SqlFormatCatalogMetadata(
            DatabaseName: "TestDb",
            DefaultSchema: "dbo",
            IsCaseSensitiveOrBinary: false,
            Tables:
            [
                new SqlFormatCatalogTable("dbo", "Orders", ["Id", "CustomerId"], ColumnsComplete: true),
                new SqlFormatCatalogTable("dbo", "Customers", ["Id", "Name"], ColumnsComplete: true)
            ]);
        var casingOnlyMultiBatchRes = Fmt(
            service,
            "select (a) /* mid */ + b, Id from dbo.Orders o join dbo.Customers c on o.CustomerId = c.Id where a = 1 or b = 2;\nGO\nselect * from where",
            options: new { whereAnchor = "1=1", boolPos = "after", qualifyColumns = "qualify" },
            behavior: new { parseFailurePolicy = "casingOnly" },
            catalog: ambigCatalog);
        check(!casingOnlyMultiBatchRes.Aborted
            && casingOnlyMultiBatchRes.Report.Conflicts.Count == 0
            && casingOnlyMultiBatchRes.Report.AmbiguousColumns.Count == 0
            && casingOnlyMultiBatchRes.Report.SkippedSpans.Count > 0
            && casingOnlyMultiBatchRes.Report.SkippedSpans.All(s => s.Kind == "parseError")
            && casingOnlyMultiBatchRes.Report.InactiveRules.Any(r => r.Reason == "requiresLayout"),
            $"R4-Adv-M3: casingOnly multi-batch fallback keeps only parseError spans and drops discarded AST diagnostics: conflicts={casingOnlyMultiBatchRes.Report.Conflicts.Count}, ambig={casingOnlyMultiBatchRes.Report.AmbiguousColumns.Count}, spans={string.Join(",", casingOnlyMultiBatchRes.Report.SkippedSpans.Select(s => s.Kind))}");

        // Medium #4: Comment immediately before unbracketed `go` never leaves bare `go` at line start
        static bool HasBareGoAtLineStart(string sql)
        {
            foreach (var rawLine in sql.Split('\n'))
            {
                var t = rawLine.Trim();
                while (t.StartsWith("/*", StringComparison.Ordinal))
                {
                    var close = t.IndexOf("*/", 2, StringComparison.Ordinal);
                    if (close < 0) break;
                    t = t[(close + 2)..].TrimStart();
                }
                if (t.Equals("go", StringComparison.OrdinalIgnoreCase)) return true;
                if (t.StartsWith("go", StringComparison.OrdinalIgnoreCase)
                    && t.Length > 2
                    && !(char.IsLetterOrDigit(t[2]) || t[2] is '_' or '$' or '#'))
                {
                    return true;
                }
            }
            return false;
        }

        (string Name, string Sql, object Opts)[] goCommentCases =
        [
            ("block comment alwaysBreak", "SELECT a, /* c */ go FROM t;", new { colLayout = "alwaysBreak" }),
            ("block comment breakOverN=1", "SELECT a, /* c */ go FROM t;", new { colLayout = "breakOverN", colBreakOverN = 1 }),
            ("first item block comment nlAfterSelect", "SELECT /* c */ go FROM t;", new { nlAfterSelect = true, shortStatementInline = "never" }),
            ("line comment trailing comma alwaysBreak", "SELECT a -- note\n, go FROM t;", new { colLayout = "alwaysBreak", commaPos = "trailing" }),
            ("line comment trailing comma preserve", "SELECT a -- note\n, go FROM t;", new { colLayout = "preserve", commaPos = "trailing" }),
            ("line comment + block comment before go", "SELECT a -- note\n, /* c */ go FROM t;", new { colLayout = "alwaysBreak", commaPos = "trailing" })
        ];
        foreach (var (name, sql, opts) in goCommentCases)
        {
            foreach (var verifyFlag in new[] { true, false })
            {
                var goRes = Fmt(service, sql, options: opts, behavior: new { verifyFormattingOutput = verifyFlag });
                var goPass2 = verifyFlag ? goRes : Fmt(service, goRes.FormattedSql, options: opts, behavior: new { verifyFormattingOutput = false });
                check(!goRes.Aborted
                    && (!verifyFlag || (goRes.Report.Verified && goRes.Report.Idempotent))
                    && (verifyFlag || goPass2.FormattedSql == goRes.FormattedSql)
                    && !HasBareGoAtLineStart(goRes.FormattedSql),
                    $"R4-Adv-M4 ({name}, verify={verifyFlag}): never starts line with bare `go`: {goRes.AbortReason ?? goRes.FormattedSql}");
            }
        }

        // Low #5: Recovery slice `endLine` is not off-by-1 and lone-CR block comment is not treated as same-line
        var recEndLine1Res = Fmt(
            service,
            "select * from t where;\nupdate x set a = 1;",
            behavior: new { parseFailurePolicy = "skipStatement" });
        var recSpan1 = recEndLine1Res.Report.SkippedSpans.FirstOrDefault(s => s.Kind == "parseError");
        check(!recEndLine1Res.Aborted && recSpan1 is not null && recSpan1.StartLine == 1 && recSpan1.EndLine == 1,
            $"R4-Adv-L5a: 1-line broken statement reports StartLine=1, EndLine=1 (got {recSpan1?.StartLine}..{recSpan1?.EndLine})");

        var recEndLine3Res = Fmt(
            service,
            "select 1;\n\nselect * from t where;\nupdate x set a = 1;",
            behavior: new { parseFailurePolicy = "skipStatement" });
        var recSpan3 = recEndLine3Res.Report.SkippedSpans.FirstOrDefault(s => s.Kind == "parseError");
        check(!recEndLine3Res.Aborted && recSpan3 is not null && recSpan3.StartLine == 3 && recSpan3.EndLine == 3,
            $"R4-Adv-L5b: 1-line broken statement after blank line reports StartLine=3, EndLine=3 (got {recSpan3?.StartLine}..{recSpan3?.EndLine})");

        var recLoneCrRes = Fmt(
            service,
            "select * from t where; /* a\rb */\nupdate x set a = 1;",
            behavior: new { parseFailurePolicy = "skipStatement" });
        check(!recLoneCrRes.Aborted
            && recLoneCrRes.FormattedSql.Contains("UPDATE x", StringComparison.Ordinal)
            && recLoneCrRes.FormattedSql.Contains("/* a\rb */", StringComparison.Ordinal),
            $"R4-Adv-L5c: lone-CR block comment after semicolon handled cleanly: {recLoneCrRes.AbortReason ?? recLoneCrRes.FormattedSql}");

        // Low #6: `FormatBinary` propagates string-like concat spacing across parens and mixed precedence
        var concatPrecRes = Fmt(
            service,
            "SELECT ('a' + 'b') + c, 'a' + 1 * 2 + c, 1 + 2 * 3 FROM dbo.t;",
            options: new { opSpacingArithmetic = "spaced", opSpacingConcat = "compact", shortStatementInline = "inlineIfFits" });
        check(!concatPrecRes.Aborted && concatPrecRes.Report.Verified && concatPrecRes.Report.Idempotent
            && concatPrecRes.FormattedSql.Contains("('a'+'b')+c", StringComparison.Ordinal)
            && concatPrecRes.FormattedSql.Contains("'a'+1 * 2+c", StringComparison.Ordinal)
            && concatPrecRes.FormattedSql.Contains("1 + 2 * 3", StringComparison.Ordinal),
            $"R4-Adv-L6: concat spacing propagates across parens and mixed precedence: {concatPrecRes.AbortReason ?? concatPrecRes.FormattedSql}");

        // Low #7: `IsInsideWithOptionClause` does not uppercase CTE column names in AST or token fallback
        var cteColCasingRes = Fmt(
            service,
            "WITH cte (algorithm, history_table) AS (SELECT 1, 2) SELECT algorithm, history_table FROM cte;");
        check(!cteColCasingRes.Aborted && cteColCasingRes.Report.Verified && cteColCasingRes.Report.Idempotent
            && cteColCasingRes.FormattedSql.Contains("(algorithm, history_table)", StringComparison.Ordinal),
            $"R4-Adv-L7a: CTE column names `algorithm`/`history_table` remain lowercase: {cteColCasingRes.AbortReason ?? cteColCasingRes.FormattedSql}");

        var cteColFallbackRes = Fmt(
            service,
            "WITH cte (algorithm /* c */, history_table) AS (SELECT 1, 2) SELECT algorithm, history_table FROM cte;");
        check(!cteColFallbackRes.Aborted && cteColFallbackRes.Report.Verified && cteColFallbackRes.Report.Idempotent
            && cteColFallbackRes.FormattedSql.Contains("algorithm", StringComparison.Ordinal)
            && cteColFallbackRes.FormattedSql.Contains("history_table", StringComparison.Ordinal)
            && !cteColFallbackRes.FormattedSql.Contains("ALGORITHM", StringComparison.Ordinal)
            && !cteColFallbackRes.FormattedSql.Contains("HISTORY_TABLE", StringComparison.Ordinal),
            $"R4-Adv-L7b: CTE column names in token fallback remain lowercase: {cteColFallbackRes.AbortReason ?? cteColFallbackRes.FormattedSql}");
    }

    private static void AdversarialCorpusPropertyChecks(SqlFormatService service, Action<bool, string> check)
    {
        // R3-SF3: Adversarial corpus with EXPLICIT expected outcomes per entry (never silently skipping aborts!)
        (string Label, string Sql, bool ExpectMultilineOnDefault)[] corpus =
        [
            ("if exists", "if exists (select 1 from dbo.t) select 1 else select 2", true),
            ("if not exists begin/end", "if not exists (select 1 from dbo.t) begin select 1; end else begin select 2; end", true),
            ("case when exists", "select case when exists (select 1 from dbo.t) then 'y' else 'n' end", false),
            ("if/else inline comments", "if @a = 1 -- c1\n select 1 -- c2\nelse -- c3\n select 2 -- c4", true),
            ("insert column/value comments", "insert into dbo.t (a, -- col1\n b) values (1, -- val1\n 2)", true),
            ("pre-semi comment", "select 1 -- pre-semi\n;\nselect 2 -- eof", true),
            ("multiline block comment", "/* block \n trailing spaces  \n*/\nselect a, b from dbo.t where x = 1 -- tail", true),
            ("quoted_identifier off across GO", "SET QUOTED_IDENTIFIER OFF\nGO\nSELECT \"lit\" FROM dbo.t WHERE a = \"b\"\nGO", true),
            ("goto label loop", "Retry:\nIF @i < 3\nBEGIN\n    SET @i += 1;\n    GOTO Retry;\nEND", true),
            ("udt + window frame", "DECLARE @x dbo.MyType, @y SYSNAME;\nSELECT SUM(x) OVER (partition by y order by z rows between unbounded preceding and current row) FROM dbo.t;", true),
            ("exec named params", "EXEC dbo.RunJob @Id = 1;\nEXEC dbo.RunJob @Id = 1, @Name = 'test';", true),
            ("correlated scalar subquery", "SELECT o.Id FROM dbo.Orders o WHERE o.Total > (SELECT AVG(Total) FROM dbo.Orders WHERE CustomerId = o.CustomerId);", true),
            ("order by select alias", "SELECT o.Id AS Total FROM dbo.Orders o JOIN dbo.Customers c ON c.Id = o.CustomerId ORDER BY Total;", true),
            ("dangling else guard", "IF @a = 1 BEGIN WHILE @b = 1 IF @c = 1 BREAK END ELSE PRINT 1;", true),
            ("update set comments", "UPDATE dbo.Orders SET Status = 'X' -- c1\n, Total = 5 -- c2\nWHERE Id = 1; -- c3", true),
            ("interior expr comment fallback", "SELECT (a) /* mid */ + b FROM dbo.t /* after-from */ WHERE x = 1;", false),
            ("option hints", "SELECT 1 FROM dbo.t OPTION (maxdop 1, recompile, hash join, optimize for unknown);", true),
            ("clause-boundary comments", "SELECT a, b\n-- source\nFROM dbo.t\n-- filter\nWHERE a = 1;", true),
            ("create view", "CREATE VIEW dbo.v AS\n-- view body\nSELECT a, b FROM dbo.t;", true),
            ("create scalar function", "CREATE FUNCTION dbo.f(@x int) RETURNS int AS BEGIN RETURN @x + 1; END;", true),
            ("create trigger", "CREATE TRIGGER dbo.tr ON dbo.t AFTER INSERT AS BEGIN SET NOCOUNT ON; END;", true),
            ("cross apply tvf", "SELECT * FROM Orders CROSS APPLY dbo.fn(Orders.Id) f;", true),
            ("clr static methods", "SELECT geography::Point(1, 2, 4326).STAsText(), hierarchyid::GetRoot();", true),
            ("redundant semicolons", ";;SELECT 1;;", false),
            ("doubled semi before with", "select 1;\n;with c as (select 1 a) select a from c", true),
            ("sibling if raiserror/rollback", "IF @a = 1 RAISERROR('x', 16, 1)\nIF @a = 2 ROLLBACK", true),
            ("try/catch with catch comment", "BEGIN TRY\n    SELECT 1;\nEND TRY\nBEGIN CATCH\n    -- log\n    THROW;\nEND CATCH", true)
        ];

        object[] optionSets =
        [
            new { },
            new { sqlBrackets = "always", semicolons = "always", semicolonWith = "always", forceBeginEnd = "on" },
            new { sqlBrackets = "strip", semicolons = "onlyWhereRequired", forceBeginEnd = "removeRedundant" },
            new { clauseAlign = "river", commaPos = "leading" }
        ];

        var checkedRuns = 0;
        foreach (var (label, sql, expectMultiline) in corpus)
        {
            for (var optIdx = 0; optIdx < optionSets.Length; optIdx++)
            {
                var res = Fmt(service, sql, options: optionSets[optIdx]);
                checkedRuns++;
                check(!res.Aborted && res.Report.Verified && res.Report.Idempotent,
                    $"Corpus ({label}, opts #{optIdx}) must format verified & idempotent without aborting: {res.AbortReason ?? sql}");
                check(HasCommentsInRelativeOrder(sql, res.FormattedSql),
                    $"Corpus ({label}, opts #{optIdx}) comment relative order preserved: input={sql} -> output={res.FormattedSql}");
                if (optIdx == 0 && expectMultiline)
                {
                    check(res.FormattedSql.Contains('\n'),
                        $"Corpus ({label}) expected multi-line layout on default options, got: {res.FormattedSql}");
                }
            }
        }
        check(checkedRuns == corpus.Length * optionSets.Length, $"Adversarial corpus verified {checkedRuns} format runs with zero silent aborts");

        // ── Stack Adv H1: Mid-line T-SQL range formatting preserves trailing space/tab without poisoning PrintInline / FormatList ──
        foreach (var verifyOn in new[] { true, false })
        {
            var behEl = JsonSerializer.SerializeToElement(new { verifyFormattingOutput = verifyOn, insertFinalNewline = false }, WireJson);
            var alignAsEl = JsonSerializer.SerializeToElement(new { alignAs = true }, WireJson);
            var h1Top = service.Format(new FormatSqlArgs("select top (10) a from t; select 2;", Dialect: Providers.SqlServer, Range: new FormatSqlRange(1, 1, 1, 27), Behavior: behEl));
            var h1Ins = service.Format(new FormatSqlArgs("insert into t (a, b) values (1, 2); select 2;", Dialect: Providers.SqlServer, Range: new FormatSqlRange(1, 1, 1, 37), Behavior: behEl));
            var h1AlignSpace = service.Format(new FormatSqlArgs("select a as x, bb as y from t; select 2;", Dialect: Providers.SqlServer, Range: new FormatSqlRange(1, 1, 1, 32), Options: alignAsEl, Behavior: behEl));
            var h1AlignTab = service.Format(new FormatSqlArgs("select a as x, bb as y from t;\tselect 2;", Dialect: Providers.SqlServer, Range: new FormatSqlRange(1, 1, 1, 32), Options: alignAsEl, Behavior: behEl));
            var h1Decl = service.Format(new FormatSqlArgs("declare @x int = 1; select 2;", Dialect: Providers.SqlServer, Range: new FormatSqlRange(1, 1, 1, 21), Behavior: behEl));
            check(!h1Top.Aborted && h1Top.Report.Verified == verifyOn && h1Top.FormattedSql.EndsWith("; select 2;", StringComparison.Ordinal) && !h1Top.FormattedSql.Contains("(10 )", StringComparison.Ordinal)
                && !h1Ins.Aborted && h1Ins.Report.Verified == verifyOn && h1Ins.FormattedSql.EndsWith("; select 2;", StringComparison.Ordinal) && !h1Ins.FormattedSql.Contains("a ,", StringComparison.Ordinal)
                && !h1AlignSpace.Aborted && h1AlignSpace.Report.Verified == verifyOn && h1AlignSpace.FormattedSql.EndsWith("; select 2;", StringComparison.Ordinal)
                && !h1AlignTab.Aborted && h1AlignTab.Report.Verified == verifyOn && h1AlignTab.FormattedSql.EndsWith(";\tselect 2;", StringComparison.Ordinal)
                && !h1Decl.Aborted && h1Decl.Report.Verified == verifyOn && h1Decl.FormattedSql.EndsWith("; select 2;", StringComparison.Ordinal),
                $"Stack-Adv-H1 (verify={verifyOn}): T-SQL mid-line range preserves trailing space/tab cleanly (top={h1Top.AbortReason ?? h1Top.FormattedSql} | ins={h1Ins.AbortReason ?? h1Ins.FormattedSql} | alignSp={h1AlignSpace.AbortReason ?? h1AlignSpace.FormattedSql} | alignTab={h1AlignTab.AbortReason ?? h1AlignTab.FormattedSql} | decl={h1Decl.AbortReason ?? h1Decl.FormattedSql})");
        }

        // ── Stack Adv H2: Block-comment LineSuffix does not force a break or drop spaces; boolPos='after' keeps AND before trailing line comment ──
        var h2CaseBlk = Fmt(service, "SELECT CASE WHEN x = 1 /* note */\n THEN 2 END;");
        check(!h2CaseBlk.Aborted && h2CaseBlk.Report.Verified && h2CaseBlk.Report.Idempotent
            && h2CaseBlk.FormattedSql.Contains("WHEN x = 1", StringComparison.Ordinal)
            && h2CaseBlk.FormattedSql.Contains("THEN 2", StringComparison.Ordinal)
            && h2CaseBlk.FormattedSql.Contains("/* note */", StringComparison.Ordinal)
            && !h2CaseBlk.FormattedSql.Contains("1THEN", StringComparison.Ordinal),
            $"Stack-Adv-H2a: T-SQL CASE with trailing block comment formats verified & idempotent: {h2CaseBlk.AbortReason ?? h2CaseBlk.FormattedSql}");

        var h2BoolAfter = Fmt(service, "SELECT a FROM t WHERE a = 1 -- about a\n AND b = 2;", options: new { boolPos = "after" });
        var h2Lines = h2BoolAfter.FormattedSql.Split('\n');
        check(!h2BoolAfter.Aborted && h2BoolAfter.Report.Verified && h2BoolAfter.Report.Idempotent
            && h2Lines.Any(l => l.Contains("a = 1 AND  -- about a", StringComparison.Ordinal))
            && !h2Lines.Any(l => l.Trim() == "AND"),
            $"Stack-Adv-H2b: T-SQL boolPos='after' keeps AND on predicate line before trailing line comment: {h2BoolAfter.AbortReason ?? h2BoolAfter.FormattedSql}");

        // ── PR1000-BE1: Adversarial nested ELSE IF ladders across BEGIN blocks cannot bypass cumulative ELSE IF depth budget ──
        var deepLadder = new StringBuilder(64_000);
        const int nestedBeginLevels = 3;
        const int branchesPerLevel = 999;
        for (var level = 0; level < nestedBeginLevels; level++)
        {
            deepLadder.Append("IF 1=1 BREAK ");
            for (var b = 0; b < branchesPerLevel; b++)
                deepLadder.Append("ELSE IF 1=1 BREAK ");
            deepLadder.Append("ELSE BEGIN ");
        }
        deepLadder.Append("BREAK ");
        for (var level = 0; level < nestedBeginLevels; level++)
            deepLadder.Append("END ");
        var deepLadderSql = deepLadder.ToString();
        check(deepLadderSql.Length <= 100_000, $"PR1000-BE1: adversarial 3x999 ELSE IF/BEGIN script stays lean for CI ({deepLadderSql.Length})");

        var swAbort = Stopwatch.StartNew();
        var deepAbort = Fmt(service, deepLadderSql, behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        swAbort.Stop();
        check(deepAbort.Aborted
            && deepAbort.FormattedSql == deepLadderSql
            && deepAbort.Report.SkippedSpans.Any(s => s.Kind == "parseError")
            && swAbort.Elapsed < TimeSpan.FromSeconds(5),
            $"PR1000-BE1a: 3-level x 999-branch ELSE IF/BEGIN ladder aborts cleanly within deadline ({swAbort.ElapsedMilliseconds}ms, aborted={deepAbort.Aborted}, reason={deepAbort.AbortReason})");

        var swSkip = Stopwatch.StartNew();
        var deepSkip = Fmt(service, deepLadderSql, behavior: new { parseFailurePolicy = "skipStatement", insertFinalNewline = false, verifyFormattingOutput = true });
        swSkip.Stop();
        check(!deepSkip.Aborted
            && deepSkip.FormattedSql == deepLadderSql
            && deepSkip.Report.SkippedSpans.Any(s => s.Kind == "parseError")
            && swSkip.Elapsed < TimeSpan.FromSeconds(5),
            $"PR1000-BE1b: 3-level x 999-branch ELSE IF/BEGIN ladder returns safe skipped span under skipStatement ({swSkip.ElapsedMilliseconds}ms, skipped={deepSkip.Report.SkippedSpans.Count})");

        // ── PR1000-BE1c: Sequential sibling blocks (600-branch IF/ELSE IF followed by WHILE BEGIN with 450-branch IF/ELSE IF) must NOT false-abort ──
        var siblingScript = new StringBuilder(30_000);
        siblingScript.Append("DECLARE @i INT = 0;\n");
        siblingScript.Append("IF @i = 0 SET @i = 1\n");
        for (var b = 1; b <= 600; b++)
            siblingScript.Append($"ELSE IF @i = {b} SET @i = {b + 1}\n");
        siblingScript.Append("WHILE @i < 10\nBEGIN\n");
        siblingScript.Append("    IF @i = 0 SET @i = 1\n");
        for (var b = 1; b <= 450; b++)
            siblingScript.Append($"    ELSE IF @i = {b} SET @i = {b + 1}\n");
        siblingScript.Append("END;\n");
        var siblingResult = Fmt(service, siblingScript.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(!siblingResult.Aborted && siblingResult.Report.Verified && siblingResult.Report.SkippedSpans.Count == 0,
            $"PR1000-BE1c: 600-branch IF/ELSE IF followed by sibling WHILE BEGIN with 450-branch IF/ELSE IF does not false-abort (aborted={siblingResult.Aborted}, reason={siblingResult.AbortReason})");

        // ── PR1000-BE1d: Flat 1,500-branch ladder with mid-statement `UPDATE t SET a = 1` every 900th branch cannot bypass budget ──
        var flatUpdateLadder = new StringBuilder(40_000);
        flatUpdateLadder.Append("IF 1=1 BREAK ");
        for (var b = 1; b <= 1500; b++)
            flatUpdateLadder.Append(b % 900 == 0 ? "ELSE IF 1=1 UPDATE t SET a = 1 " : "ELSE IF 1=1 BREAK ");
        var flatUpdateSql = flatUpdateLadder.ToString();
        var flatUpdateRes = Fmt(service, flatUpdateSql, behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(flatUpdateRes.Aborted && flatUpdateRes.Report.SkippedSpans.Any(s => s.Kind == "parseError"),
            $"PR1000-BE1d: flat 1,500-branch ladder with UPDATE...SET every 900th branch is rejected (aborted={flatUpdateRes.Aborted}, skipped={flatUpdateRes.Report.SkippedSpans.Count})");

        // ── PR1000-BE1e: Flat 1,500-branch ladder with mid-statement `INSERT t EXEC p` every 500th branch cannot bypass budget ──
        var flatInsertExecLadder = new StringBuilder(40_000);
        flatInsertExecLadder.Append("IF 1=1 BREAK ");
        for (var b = 1; b <= 1500; b++)
            flatInsertExecLadder.Append(b % 500 == 0 ? "ELSE IF 1=1 INSERT t EXEC p " : "ELSE IF 1=1 BREAK ");
        var flatInsertExecRes = Fmt(service, flatInsertExecLadder.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(flatInsertExecRes.Aborted && flatInsertExecRes.Report.SkippedSpans.Any(s => s.Kind == "parseError"),
            $"PR1000-BE1e: flat 1,500-branch ladder with INSERT...EXEC every 500th branch is rejected (aborted={flatInsertExecRes.Aborted}, skipped={flatInsertExecRes.Report.SkippedSpans.Count})");

        // ── PR1000-BE1f: Nested 3x999 ladder with `UPDATE t SET a = 1` every 333rd branch cannot bypass cumulative budget ──
        var nestedUpdateLadder = new StringBuilder(70_000);
        for (var level = 0; level < 3; level++)
        {
            nestedUpdateLadder.Append("IF 1=1 BREAK ");
            for (var b = 1; b <= 999; b++)
                nestedUpdateLadder.Append(b % 333 == 0 ? "ELSE IF 1=1 UPDATE t SET a = 1 " : "ELSE IF 1=1 BREAK ");
            nestedUpdateLadder.Append("ELSE BEGIN ");
        }
        nestedUpdateLadder.Append("BREAK ");
        for (var level = 0; level < 3; level++)
            nestedUpdateLadder.Append("END ");
        var nestedUpdateRes = Fmt(service, nestedUpdateLadder.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(nestedUpdateRes.Aborted && nestedUpdateRes.Report.SkippedSpans.Any(s => s.Kind == "parseError"),
            $"PR1000-BE1f: nested 3x999 ladder with UPDATE...SET every 333rd branch is rejected (aborted={nestedUpdateRes.Aborted}, skipped={nestedUpdateRes.Report.SkippedSpans.Count})");

        // ── PR1000-BE1g: Flat 1,500-branch ladder with `DROP TABLE IF EXISTS #t` every 500th branch cannot bypass budget ──
        var flatDieLadder = new StringBuilder(45_000);
        flatDieLadder.Append("IF 1=1 BREAK ");
        for (var b = 1; b <= 1500; b++)
            flatDieLadder.Append(b % 500 == 0 ? "ELSE IF 1=1 DROP TABLE IF EXISTS #t " : "ELSE IF 1=1 BREAK ");
        var flatDieRes = Fmt(service, flatDieLadder.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(flatDieRes.Aborted && flatDieRes.Report.SkippedSpans.Any(s => s.Kind == "parseError"),
            $"PR1000-BE1g: flat 1,500-branch ladder with DROP TABLE IF EXISTS every 500th branch is rejected (aborted={flatDieRes.Aborted}, skipped={flatDieRes.Report.SkippedSpans.Count})");

        // ── PR1000-BE1h: Deliberate cumulative policy — 600-branch ladder whose ELSE BEGIN holds a 450-branch ladder skips at 1,001 ──
        var nested600Plus450 = new StringBuilder(30_000);
        nested600Plus450.Append("IF @i = 0 SET @i = 1 ");
        for (var b = 1; b <= 600; b++)
            nested600Plus450.Append($"ELSE IF @i = {b} SET @i = {b + 1} ");
        nested600Plus450.Append("ELSE BEGIN IF @j = 0 SET @j = 1 ");
        for (var b = 1; b <= 450; b++)
            nested600Plus450.Append($"ELSE IF @j = {b} SET @j = {b + 1} ");
        nested600Plus450.Append("END;");
        var nested600Plus450Res = Fmt(service, nested600Plus450.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(nested600Plus450Res.Aborted
            && nested600Plus450Res.Report.SkippedSpans.Any(s => s.Kind == "parseError" && s.Reason.Contains("1000", StringComparison.Ordinal)),
            $"PR1000-BE1h: 600-branch ladder with ELSE BEGIN holding 450-branch ladder hits cumulative 1,000 limit cleanly (aborted={nested600Plus450Res.Aborted}, reason={nested600Plus450Res.AbortReason})");

        // ── PR1000-BE1i (Nit 6): Flat 200-branch ELSE IF ladder with parenthesized `(SELECT n)` bodies formats cleanly without hitting 128 IF/WHILE depth ──
        var parenBodies = new StringBuilder(8_000);
        parenBodies.Append("IF @i = 0 (SELECT 0)\n");
        for (var b = 1; b <= 200; b++)
            parenBodies.Append($"ELSE IF @i = {b} (SELECT {b})\n");
        var parenBodiesRes = Fmt(service, parenBodies.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(!parenBodiesRes.Aborted && parenBodiesRes.Report.Verified && parenBodiesRes.Report.SkippedSpans.Count == 0,
            $"PR1000-BE1i: flat 200-branch ELSE IF with parenthesized (SELECT n) bodies formats cleanly (aborted={parenBodiesRes.Aborted}, reason={parenBodiesRes.AbortReason})");

        // ── PR1000-BE1j: Flat 1,500-branch ladder with quantified `ANY (SELECT 1) BEGIN BREAK END` every 900th branch cannot bypass budget ──
        var flatAnyLadder = new StringBuilder(45_000);
        flatAnyLadder.Append("IF 1=1 BREAK ");
        for (var b = 1; b <= 1500; b++)
            flatAnyLadder.Append(b % 900 == 0 ? "ELSE IF 1 = ANY (SELECT 1) BEGIN BREAK END " : "ELSE IF 1=1 BREAK ");
        var flatAnyRes = Fmt(service, flatAnyLadder.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(flatAnyRes.Aborted && flatAnyRes.Report.SkippedSpans.Any(s => s.Kind == "parseError"),
            $"PR1000-BE1j: flat 1,500-branch ladder with ANY (SELECT 1) BEGIN BREAK END every 900th branch is rejected (aborted={flatAnyRes.Aborted}, skipped={flatAnyRes.Report.SkippedSpans.Count})");

        // ── PR1000-BE1k: Nested 3x999 ladders with `ALL (SELECT 1) BEGIN ... END` and `ELSE WHILE 1 = SOME (SELECT 1) BEGIN ... END` cannot bypass cumulative budget ──
        var nestedAllLadder = new StringBuilder(70_000);
        for (var level = 0; level < 3; level++)
        {
            nestedAllLadder.Append("IF 1=1 BREAK ");
            for (var b = 1; b <= 999; b++)
                nestedAllLadder.Append(b % 333 == 0 ? "ELSE IF 1 = ALL (SELECT 1) BEGIN BREAK END " : "ELSE IF 1=1 BREAK ");
            nestedAllLadder.Append("ELSE WHILE 1 = SOME (SELECT 1) BEGIN ");
        }
        nestedAllLadder.Append("BREAK ");
        for (var level = 0; level < 3; level++)
            nestedAllLadder.Append("END ");
        var nestedAllRes = Fmt(service, nestedAllLadder.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(nestedAllRes.Aborted && nestedAllRes.Report.SkippedSpans.Any(s => s.Kind == "parseError"),
            $"PR1000-BE1k: nested 3x999 ladder with ALL/SOME quantified subqueries is rejected (aborted={nestedAllRes.Aborted}, skipped={nestedAllRes.Report.SkippedSpans.Count})");

        // ── PR1000-BE1l: Legitimate `IF 1 = ANY (SELECT 1) (SELECT 2)` formats cleanly without false abort ──
        var legitAnyParen = Fmt(service, "IF 1 = ANY (SELECT 1) (SELECT 2)", behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(!legitAnyParen.Aborted && legitAnyParen.Report.Verified && legitAnyParen.Report.SkippedSpans.Count == 0,
            $"PR1000-BE1l: legitimate IF 1 = ANY (SELECT 1) (SELECT 2) formats cleanly (aborted={legitAnyParen.Aborted}, reason={legitAnyParen.AbortReason})");

        // ── PR1000-BE1m: Flat (1,500) and nested (3x999) predicate bypass regressions (AT TIME ZONE, quoted fn((SELECT 1)), UPDATE(c), t.send, IS DISTINCT FROM/AT TIME ZONE/NEXT VALUE FOR with non-reserved starters) ──
        (string Label, string Branch)[] predicateAttackShapes =
        [
            ("AT TIME ZONE", "ELSE IF GETDATE() AT TIME ZONE (SELECT 'UTC') = GETDATE() BEGIN BREAK END "),
            ("quoted fn((SELECT 1))", "ELSE IF dbo.[fn]((SELECT 1)) = 1 BEGIN BREAK END "),
            ("UPDATE(c)", "ELSE IF UPDATE(c) BEGIN BREAK END "),
            ("qualified t.send", "ELSE IF t.send = 1 BEGIN BREAK END "),
            ("IS DISTINCT FROM send.fn()", "ELSE IF 1 IS DISTINCT FROM send.fn() BEGIN BREAK END "),
            ("AT TIME ZONE send.fn()", "ELSE IF GETDATE() AT TIME ZONE send.fn() = GETDATE() BEGIN BREAK END "),
            ("NEXT VALUE FOR send.seq", "ELSE IF NEXT VALUE FOR send.seq = 1 BEGIN BREAK END ")
        ];
        foreach (var (attackLabel, attackBranch) in predicateAttackShapes)
        {
            var flatAttack = new StringBuilder(50_000);
            flatAttack.Append("IF 1=1 BREAK ");
            for (var b = 1; b <= 1500; b++)
                flatAttack.Append(b % 900 == 0 ? attackBranch : "ELSE IF 1=1 BREAK ");
            var flatAttackRes = Fmt(service, flatAttack.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
            check(flatAttackRes.Aborted && flatAttackRes.Report.SkippedSpans.Any(s => s.Kind == "parseError" && s.Reason.Contains("1000", StringComparison.Ordinal)),
                $"PR1000-BE1m (flat {attackLabel}): 1,500-branch ladder hits ELSE IF 1000 budget (aborted={flatAttackRes.Aborted}, reason={flatAttackRes.AbortReason})");

            var nestedAttack = new StringBuilder(75_000);
            for (var level = 0; level < 3; level++)
            {
                nestedAttack.Append("IF 1=1 BREAK ");
                for (var b = 1; b <= 999; b++)
                    nestedAttack.Append(b % 333 == 0 ? attackBranch : "ELSE IF 1=1 BREAK ");
                nestedAttack.Append("ELSE BEGIN ");
            }
            nestedAttack.Append("BREAK ");
            for (var level = 0; level < 3; level++)
                nestedAttack.Append("END ");
            var nestedAttackRes = Fmt(service, nestedAttack.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
            check(nestedAttackRes.Aborted && nestedAttackRes.Report.SkippedSpans.Any(s => s.Kind == "parseError" && s.Reason.Contains("1000", StringComparison.Ordinal)),
                $"PR1000-BE1m (nested {attackLabel}): 3x999 ladder hits cumulative ELSE IF 1000 budget (aborted={nestedAttackRes.Aborted}, reason={nestedAttackRes.AbortReason})");
        }

        // ── PR1000-BE1n: Legitimate UPDATE(c), AT TIME ZONE, dbo.[fn]((SELECT 1)), IS DISTINCT FROM/NEXT VALUE FOR with non-reserved schema names format cleanly ──
        var legitUpdatePred = Fmt(service, "IF UPDATE(c) BEGIN SET @x = 1 END", behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(!legitUpdatePred.Aborted && legitUpdatePred.Report.Verified && legitUpdatePred.Report.SkippedSpans.Count == 0,
            $"PR1000-BE1n (UPDATE(c)): formats cleanly (aborted={legitUpdatePred.Aborted}, reason={legitUpdatePred.AbortReason})");
        var legitTzPred = Fmt(service, "IF GETDATE() AT TIME ZONE (SELECT 'UTC') = GETDATE() (SELECT 1)", behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(!legitTzPred.Aborted && legitTzPred.Report.Verified && legitTzPred.Report.SkippedSpans.Count == 0,
            $"PR1000-BE1n (AT TIME ZONE): formats cleanly (aborted={legitTzPred.Aborted}, reason={legitTzPred.AbortReason})");
        var legitQuotedFn = Fmt(service, "IF dbo.[fn]((SELECT 1)) = 1 (SELECT 2)", behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(!legitQuotedFn.Aborted && legitQuotedFn.Report.Verified && legitQuotedFn.Report.SkippedSpans.Count == 0,
            $"PR1000-BE1n (dbo.[fn]((SELECT 1))): formats cleanly (aborted={legitQuotedFn.Aborted}, reason={legitQuotedFn.AbortReason})");
        var legitDistinctSend = Fmt(service, "IF 1 IS DISTINCT FROM send.fn() BEGIN SET @x = 1 END", behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(!legitDistinctSend.Aborted && legitDistinctSend.Report.Verified && legitDistinctSend.Report.SkippedSpans.Count == 0,
            $"PR1000-BE1n (IS DISTINCT FROM send.fn()): formats cleanly (aborted={legitDistinctSend.Aborted}, reason={legitDistinctSend.AbortReason})");
        var legitTzSend = Fmt(service, "IF GETDATE() AT TIME ZONE send.fn() = GETDATE() BEGIN SET @x = 1 END", behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(!legitTzSend.Aborted && legitTzSend.Report.Verified && legitTzSend.Report.SkippedSpans.Count == 0,
            $"PR1000-BE1n (AT TIME ZONE send.fn()): formats cleanly (aborted={legitTzSend.Aborted}, reason={legitTzSend.AbortReason})");
        var legitNextValSend = Fmt(service, "IF NEXT VALUE FOR send.seq = 1 BEGIN SET @x = 1 END", behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(!legitNextValSend.Aborted && legitNextValSend.Report.Verified && legitNextValSend.Report.SkippedSpans.Count == 0,
            $"PR1000-BE1n (NEXT VALUE FOR send.seq): formats cleanly (aborted={legitNextValSend.Aborted}, reason={legitNextValSend.AbortReason})");

        // ── PR1000-BE1o (Round 3 MF1): Nested IFxK chains with mid-statement WITH / ALTER COLUMN, orphan-ELSE backstop, and ELSE WHILE chains fail closed ──
        var raiserrorNested = new StringBuilder(460_000);
        var if100 = string.Concat(Enumerable.Repeat("IF 1=1 ", 100));
        for (var i = 0; i < 600; i++)
        {
            raiserrorNested.Append(if100);
            raiserrorNested.Append("RAISERROR('x',16,1) WITH NOWAIT ELSE ");
        }
        var swRaiserror = Stopwatch.StartNew();
        var raiserrorNestedRes = Fmt(service, raiserrorNested.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        swRaiserror.Stop();
        check(raiserrorNestedRes.Aborted
            && raiserrorNestedRes.Report.SkippedSpans.Any(s => s.Kind == "parseError")
            && swRaiserror.Elapsed < TimeSpan.FromSeconds(5),
            $"PR1000-BE1o (RAISERROR WITH NOWAIT 100x600): fails closed fast without stack overflow ({swRaiserror.ElapsedMilliseconds}ms, aborted={raiserrorNestedRes.Aborted}, reason={raiserrorNestedRes.AbortReason})");

        var backupNested = new StringBuilder(260_000);
        for (var i = 0; i < 330; i++)
        {
            backupNested.Append(if100);
            backupNested.Append("BACKUP DATABASE d TO DISK='x' WITH INIT ELSE ");
        }
        var backupNestedRes = Fmt(service, backupNested.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(backupNestedRes.Aborted && backupNestedRes.Report.SkippedSpans.Any(s => s.Kind == "parseError"),
            $"PR1000-BE1o (BACKUP WITH INIT 100x330): fails closed with parseError (aborted={backupNestedRes.Aborted}, reason={backupNestedRes.AbortReason})");

        var alterColNested = new StringBuilder(20_000);
        for (var i = 0; i < 20; i++)
        {
            alterColNested.Append(if100);
            alterColNested.Append("ALTER TABLE t ALTER COLUMN c INT ELSE ");
        }
        var alterColNestedRes = Fmt(service, alterColNested.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(alterColNestedRes.Aborted && alterColNestedRes.Report.SkippedSpans.Any(s => s.Kind == "parseError"),
            $"PR1000-BE1o (ALTER TABLE ALTER COLUMN 100x20): fails closed with parseError (aborted={alterColNestedRes.Aborted}, reason={alterColNestedRes.AbortReason})");

        var orphanElseBackstop = new StringBuilder(20_000);
        for (var i = 0; i < 20; i++)
        {
            orphanElseBackstop.Append(if100);
            orphanElseBackstop.Append("SELECT 1 PRINT 2 ELSE ");
        }
        var orphanElseRes = Fmt(service, orphanElseBackstop.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(orphanElseRes.Aborted && orphanElseRes.Report.SkippedSpans.Any(s => s.Kind == "parseError" && s.Reason.Contains("128", StringComparison.Ordinal)),
            $"PR1000-BE1o (orphan-ELSE backstop 100x20): fails closed at 128 cap (aborted={orphanElseRes.Aborted}, reason={orphanElseRes.AbortReason})");

        var nestedElseWhile = new StringBuilder(60_000);
        nestedElseWhile.Append("IF @a=1 BREAK ");
        for (var i = 0; i < 1100; i++)
            nestedElseWhile.Append("ELSE WHILE 1=1 IF 1=1 EXEC p WITH RECOMPILE ");
        var nestedElseWhileRes = Fmt(service, nestedElseWhile.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(nestedElseWhileRes.Aborted && nestedElseWhileRes.Report.SkippedSpans.Any(s => s.Kind == "parseError"),
            $"PR1000-BE1o (nested ELSE WHILE IF EXEC WITH RECOMPILE x1100): fails closed with parseError (aborted={nestedElseWhileRes.Aborted}, reason={nestedElseWhileRes.AbortReason})");

        var flatElseWhile = new StringBuilder(40_000);
        flatElseWhile.Append("IF @a=1 BREAK ");
        for (var i = 0; i < 1100; i++)
            flatElseWhile.Append("ELSE WHILE 1=1 BREAK ");
        var flatElseWhileRes = Fmt(service, flatElseWhile.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(flatElseWhileRes.Aborted && flatElseWhileRes.Report.SkippedSpans.Any(s => s.Kind == "parseError" && s.Reason.Contains("1000", StringComparison.Ordinal)),
            $"PR1000-BE1o (flat ELSE WHILE x1100): fails closed at 1000 cap (aborted={flatElseWhileRes.Aborted}, reason={flatElseWhileRes.AbortReason})");

        // ── PR1000-BE1p (Round 3 MF3): Finished ladder count must not leak into a later sibling BEGIN / BEGIN TRY block ──
        static string BuildLadder(int branches)
        {
            var sb = new StringBuilder(branches * 24);
            sb.Append("IF @x = 0 BREAK ");
            for (var b = 1; b < branches; b++)
                sb.Append($"ELSE IF @x = {b} BREAK ");
            return sb.ToString();
        }
        var ladder600 = BuildLadder(600);
        var ladder450 = BuildLadder(450);

        var siblingBeginNoSep = Fmt(service, $"{ladder600} BEGIN {ladder450} END",
            behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(!siblingBeginNoSep.Aborted && siblingBeginNoSep.Report.Verified && siblingBeginNoSep.Report.SkippedSpans.Count == 0,
            $"PR1000-BE1p (600 ladder + BEGIN 450 END, no sep): formats cleanly (aborted={siblingBeginNoSep.Aborted}, reason={siblingBeginNoSep.AbortReason})");

        var siblingBeginWithSep = Fmt(service, $"{ladder600}; SELECT 1; BEGIN {ladder450} END",
            behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(!siblingBeginWithSep.Aborted && siblingBeginWithSep.Report.Verified && siblingBeginWithSep.Report.SkippedSpans.Count == 0,
            $"PR1000-BE1p (600 ladder; SELECT 1; BEGIN 450 END): formats cleanly (aborted={siblingBeginWithSep.Aborted}, reason={siblingBeginWithSep.AbortReason})");

        var siblingBeginTry = Fmt(service, $"{ladder600}; SELECT 1; BEGIN TRY {ladder450} END TRY BEGIN CATCH THROW; END CATCH",
            behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(!siblingBeginTry.Aborted && siblingBeginTry.Report.Verified && siblingBeginTry.Report.SkippedSpans.Count == 0,
            $"PR1000-BE1p (600 ladder; SELECT 1; BEGIN TRY 450 END TRY BEGIN CATCH THROW; END CATCH): formats cleanly (aborted={siblingBeginTry.Aborted}, reason={siblingBeginTry.AbortReason})");

        // ── PR1000-BE1q (Round 3 SF7): END/GET/MOVE CONVERSATION, SETUSER, and IS NULL ((SELECT n)) bodies do not stall IfPred ──
        var endConvSiblings = new StringBuilder(6_000);
        for (var i = 0; i < 130; i++)
            endConvSiblings.Append("IF @t = N'm' END CONVERSATION @h;\n");
        var endConvRes = Fmt(service, endConvSiblings.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(TsqlFormatter.CheckNestingDepth(endConvSiblings.ToString(), 1, default) is null
            && !endConvRes.Aborted && endConvRes.Report.Verified && endConvRes.Report.SkippedSpans.Count == 0,
            $"PR1000-BE1q (130 sibling IF ... END CONVERSATION): formats cleanly with 0 skipped spans (aborted={endConvRes.Aborted}, verified={endConvRes.Report.Verified}, skipped={endConvRes.Report.SkippedSpans.Count}, reason={endConvRes.AbortReason})");

        foreach (var (label, endConvSql) in new[]
        {
            ("bare END CONVERSATION", "end conversation @h;"),
            ("BEGIN ... END CONVERSATION WITH CLEANUP", "begin\nend conversation @h with cleanup;\nend"),
            ("END CONVERSATION WITH ERROR", "end conversation @h with error = 500 description = 'err';")
        })
        {
            var r = Fmt(service, endConvSql, behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
            check(!r.Aborted && r.Report.Verified && r.Report.SkippedSpans.Count == 0 && r.FormattedSql.Contains("END ", StringComparison.Ordinal),
                $"PR1000-BE1q ({label}): formats and verifies with 0 skipped spans (aborted={r.Aborted}, skipped={r.Report.SkippedSpans.Count}, reason={r.AbortReason})");
        }

        var isNullDoubleParen = new StringBuilder(8_000);
        isNullDoubleParen.Append("IF @x IS NULL ((SELECT 0)) ");
        for (var i = 1; i < 200; i++)
            isNullDoubleParen.Append($"ELSE IF @x IS NULL ((SELECT {i})) ");
        var isNullDoubleParenRes = Fmt(service, isNullDoubleParen.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(!isNullDoubleParenRes.Aborted && isNullDoubleParenRes.Report.Verified && isNullDoubleParenRes.Report.SkippedSpans.Count == 0,
            $"PR1000-BE1q (200-branch ELSE IF @x IS NULL ((SELECT n))): formats cleanly (aborted={isNullDoubleParenRes.Aborted}, verified={isNullDoubleParenRes.Report.Verified}, skipped={isNullDoubleParenRes.Report.SkippedSpans.Count})");

        var brokerAndSetuser = new StringBuilder(12_000);
        for (var i = 0; i < 50; i++)
            brokerAndSetuser.Append("IF @x = 1 GET CONVERSATION GROUP @g FROM q; IF @x = 2 MOVE CONVERSATION @h TO @g; IF @x = 3 SETUSER 'dbo';\n");
        var brokerSetuserRes = Fmt(service, brokerAndSetuser.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(TsqlFormatter.CheckNestingDepth(brokerAndSetuser.ToString(), 1, default) is null
            && !brokerSetuserRes.Aborted && brokerSetuserRes.Report.Verified && !brokerSetuserRes.Report.SkippedSpans.Any(s => s.Kind == "parseError"),
            $"PR1000-BE1q (150 sibling GET/MOVE CONVERSATION and SETUSER): formats without parseError refusal (aborted={brokerSetuserRes.Aborted}, verified={brokerSetuserRes.Report.Verified}, parseErrors={brokerSetuserRes.Report.SkippedSpans.Count(s => s.Kind == "parseError")})");

        // ── PR1000-BE1r (Round 3 SF8): FormatSqlArgs.RequestId validated as UUID ("D") in C# ──
        var invalidReqIdThrew = false;
        try
        {
            service.Format(new FormatSqlArgs("SELECT 1", Dialect: Providers.SqlServer, RequestId: "not-a-uuid"));
        }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
        {
            invalidReqIdThrew = true;
        }
        check(invalidReqIdThrew, "PR1000-BE1r: invalid RequestId throws RequestException(INVALID_PARAMS)");

        var nonHyphenReqIdThrew = false;
        try
        {
            service.Format(new FormatSqlArgs("SELECT 1", Dialect: Providers.SqlServer, RequestId: Guid.NewGuid().ToString("N")));
        }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
        {
            nonHyphenReqIdThrew = true;
        }
        check(nonHyphenReqIdThrew, "PR1000-BE1r: non-D-format RequestId throws RequestException(INVALID_PARAMS)");

        var validReqIdRes = service.Format(new FormatSqlArgs("select 1", Dialect: Providers.SqlServer, RequestId: Guid.NewGuid().ToString("D")));
        check(!validReqIdRes.Aborted && validReqIdRes.Report.Verified, "PR1000-BE1r: valid UUID D-format RequestId succeeds");

        // ── PR1000-BE1s (Round 4 MF2): Orphan-ELSE debt releases between sibling statements while MF1 chains stay refused ──
        var updateStats200 = new StringBuilder(16_000);
        for (var i = 0; i < 200; i++)
            updateStats200.Append("IF @a = 1 IF @b = 1 UPDATE STATISTICS dbo.t WITH FULLSCAN ELSE PRINT 1;\n");
        var updateStatsTopSql = updateStats200.ToString();
        var updateStatsProcSql = "CREATE PROCEDURE dbo.p AS\nBEGIN\n" + updateStatsTopSql + "END\n";

        foreach (var policy in new[] { "abort", "skipStatement" })
        {
            var topRes = Fmt(service, updateStatsTopSql, behavior: new { parseFailurePolicy = policy, insertFinalNewline = false, verifyFormattingOutput = true });
            check(!topRes.Aborted && topRes.Report.Verified && topRes.Report.SkippedSpans.Count == 0,
                $"PR1000-BE1s (200x UPDATE STATISTICS WITH FULLSCAN top-level, {policy}): formats with 0 skipped spans (aborted={topRes.Aborted}, skipped={topRes.Report.SkippedSpans.Count}, reason={topRes.AbortReason})");

            var procRes = Fmt(service, updateStatsProcSql, behavior: new { parseFailurePolicy = policy, insertFinalNewline = false, verifyFormattingOutput = true });
            check(!procRes.Aborted && procRes.Report.Verified && procRes.Report.SkippedSpans.Count == 0,
                $"PR1000-BE1s (200x UPDATE STATISTICS WITH FULLSCAN in proc, {policy}): formats with 0 skipped spans (aborted={procRes.Aborted}, skipped={procRes.Report.SkippedSpans.Count}, reason={procRes.AbortReason})");
        }

        var threeLevel100 = new StringBuilder(10_000);
        for (var i = 0; i < 100; i++)
            threeLevel100.Append("IF @a = 1 IF @b = 1 IF @c = 1 UPDATE STATISTICS dbo.t WITH FULLSCAN ELSE PRINT 1;\n");
        var threeLevelTopRes = Fmt(service, threeLevel100.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(!threeLevelTopRes.Aborted && threeLevelTopRes.Report.Verified && threeLevelTopRes.Report.SkippedSpans.Count == 0,
            $"PR1000-BE1s (100x 3-level nested IF UPDATE STATISTICS WITH FULLSCAN): formats with 0 skipped spans (aborted={threeLevelTopRes.Aborted}, skipped={threeLevelTopRes.Report.SkippedSpans.Count}, reason={threeLevelTopRes.AbortReason})");

        var mixedContinuations = new StringBuilder(30_000);
        for (var i = 0; i < 40; i++)
        {
            mixedContinuations.Append("IF @a = 1 IF @b = 1 SELECT TOP (5) WITH TIES c FROM dbo.t ORDER BY c ELSE PRINT 1;\n");
            mixedContinuations.Append("IF @a = 1 IF @b = 1 KILL 55 WITH STATUSONLY ELSE PRINT 1;\n");
            mixedContinuations.Append("IF @a = 1 IF @b = 1 BULK INSERT dbo.t FROM 'x.csv' ELSE PRINT 1;\n");
            mixedContinuations.Append("IF @a = 1 IF @b = 1 REVERT WITH COOKIE = @c ELSE PRINT 1;\n");
            mixedContinuations.Append("IF @a = 1 IF @b = 1 SHUTDOWN WITH NOWAIT ELSE PRINT 1;\n");
            mixedContinuations.Append("IF @a = 1 IF @b = 1 ALTER TABLE dbo.t ENABLE TRIGGER ALL ELSE PRINT 1;\n");
        }
        var mixedContRes = Fmt(service, mixedContinuations.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(!mixedContRes.Aborted && mixedContRes.Report.Verified && mixedContRes.Report.SkippedSpans.Count == 0,
            $"PR1000-BE1s (240x TOP WITH TIES / KILL WITH STATUSONLY / BULK INSERT / REVERT / SHUTDOWN / ALTER TABLE ENABLE TRIGGER siblings): formats with 0 skipped spans (aborted={mixedContRes.Aborted}, skipped={mixedContRes.Report.SkippedSpans.Count}, reason={mixedContRes.AbortReason})");

        // Direct guard checks: orphan-ELSE debt releases cleanly across 200 siblings even on an uncovered mid-statement starter,
        // while K=50x10 orphan-ELSE attack chains and 100x600 UPDATE STATISTICS chains remain refused at the 128 cap.
        var uncoveredOrphanSiblings = new StringBuilder(12_000);
        for (var i = 0; i < 200; i++)
            uncoveredOrphanSiblings.Append("IF @a = 1 IF @b = 1 PRINT 1 PRINT 2 ELSE PRINT 3; SELECT 1;\n");
        check(TsqlFormatter.CheckNestingDepth(uncoveredOrphanSiblings.ToString(), 1, default) is null,
            "PR1000-BE1s (200x sibling statements with orphan-ELSE debt): guard releases debt between siblings");

        var if50 = string.Concat(Enumerable.Repeat("IF 1=1 ", 50));
        var orphanAttackK50 = new StringBuilder(10_000);
        for (var i = 0; i < 10; i++)
        {
            orphanAttackK50.Append(if50);
            orphanAttackK50.Append("SELECT 1 PRINT 2 ELSE ");
        }
        var orphanAttackK50Err = TsqlFormatter.CheckNestingDepth(orphanAttackK50.ToString(), 1, default);
        check(orphanAttackK50Err is not null && orphanAttackK50Err.Contains("128", StringComparison.Ordinal),
            $"PR1000-BE1s (K=50x10 orphan-ELSE attack chain): still refused at 128 cap (err={orphanAttackK50Err})");

        var updateStatsAttack = new StringBuilder(460_000);
        for (var i = 0; i < 600; i++)
        {
            updateStatsAttack.Append(if100);
            updateStatsAttack.Append("UPDATE STATISTICS dbo.t WITH FULLSCAN ELSE ");
        }
        var updateStatsAttackRes = Fmt(service, updateStatsAttack.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(updateStatsAttackRes.Aborted && updateStatsAttackRes.Report.SkippedSpans.Any(s => s.Kind == "parseError" && s.Reason.Contains("128", StringComparison.Ordinal)),
            $"PR1000-BE1s (UPDATE STATISTICS WITH FULLSCAN 100x600 attack): fails closed at 128 cap (aborted={updateStatsAttackRes.Aborted}, reason={updateStatsAttackRes.AbortReason})");

        // Adversarial 2-uncovered-starter bypass check: `IF 1=1 x100 RECONFIGURE WITH OVERRIDE ELSE` followed by
        // `IF 1=1 ALTER TABLE ... ON DELETE CASCADE ON UPDATE CASCADE ELSE` must NOT allow mid-statement `DELETE`/`UPDATE`
        // to wipe orphan-ELSE debt! Verify refusal at 128 cap for both N=3 and N=450 without sidecar crash.
        foreach (var reps in new[] { 3, 450 })
        {
            var twoStarterBypass = new StringBuilder(reps * 900);
            for (var i = 0; i < reps; i++)
            {
                twoStarterBypass.Append(if100);
                twoStarterBypass.Append("RECONFIGURE WITH OVERRIDE ELSE ");
                twoStarterBypass.Append("IF 1=1 ALTER TABLE dbo.t ADD CONSTRAINT fk FOREIGN KEY (a) REFERENCES dbo.u(a) ON DELETE CASCADE ON UPDATE CASCADE ELSE ");
            }
            twoStarterBypass.Append("PRINT 1;");
            var bypassRes = Fmt(service, twoStarterBypass.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
            check(bypassRes.Aborted && bypassRes.Report.SkippedSpans.Any(s => s.Kind == "parseError" && s.Reason.Contains("128", StringComparison.Ordinal)),
                $"PR1000-BE1s (2-uncovered-starter orphan-ELSE wipe bypass N={reps}): fails closed at 128 cap (aborted={bypassRes.Aborted}, reason={bypassRes.AbortReason})");
        }

        // ── PR1000-BE1s (Round 5 SF3): 200-copy protocol siblings that genuinely build and release orphan-ELSE debt (plus FOR UPDATE control) ──
        foreach (var (debtLabel, debtStmt) in new[]
        {
            ("RECONFIGURE WITH OVERRIDE", "IF @a = 1 IF @b = 1 RECONFIGURE WITH OVERRIDE ELSE PRINT 1;\n"),
            ("ALTER TABLE ON DELETE CASCADE", "IF @a = 1 IF @b = 1 ALTER TABLE dbo.t ADD CONSTRAINT fk FOREIGN KEY (a) REFERENCES dbo.u(a) ON DELETE CASCADE ELSE PRINT 1;\n"),
            ("ALTER TABLE ON UPDATE CASCADE", "IF @a = 1 IF @b = 1 ALTER TABLE dbo.t ADD CONSTRAINT fk FOREIGN KEY (a) REFERENCES dbo.u(a) ON UPDATE CASCADE ELSE PRINT 1;\n"),
            ("DECLARE CURSOR FOR UPDATE OF (control)", "IF @a = 1 IF @b = 1 DECLARE c CURSOR FOR SELECT a FROM dbo.t FOR UPDATE OF a ELSE PRINT 1;\n")
        })
        {
            var sbDebt = new StringBuilder(200 * debtStmt.Length);
            for (var i = 0; i < 200; i++)
                sbDebt.Append(debtStmt);
            var debtTopSql = sbDebt.ToString();
            var debtProcSql = "CREATE PROCEDURE dbo.p_debt AS\nBEGIN\n" + debtTopSql + "END\n";

            foreach (var policy in new[] { "abort", "skipStatement" })
            {
                var topRes = Fmt(service, debtTopSql, behavior: new { parseFailurePolicy = policy, insertFinalNewline = false, verifyFormattingOutput = true });
                check(!topRes.Aborted && topRes.Report.Verified && topRes.Report.SkippedSpans.Count == 0,
                    $"PR1000-BE1s (200x {debtLabel} top-level, {policy}): formats with 0 skipped spans (aborted={topRes.Aborted}, skipped={topRes.Report.SkippedSpans.Count}, reason={topRes.AbortReason})");

                var procRes = Fmt(service, debtProcSql, behavior: new { parseFailurePolicy = policy, insertFinalNewline = false, verifyFormattingOutput = true });
                check(!procRes.Aborted && procRes.Report.Verified && procRes.Report.SkippedSpans.Count == 0,
                    $"PR1000-BE1s (200x {debtLabel} in proc, {policy}): formats with 0 skipped spans (aborted={procRes.Aborted}, skipped={procRes.Report.SkippedSpans.Count}, reason={procRes.AbortReason})");
            }
        }

        // ── PR1000-BE1t (Round 5 MF1): Valid ELSE IF ladders with BEGIN-less IF...ELSE / WHILE without semicolons format past 128 branches ──
        foreach (var branchCount in new[] { 200, 400 })
        {
            var sbLadder = new StringBuilder(branchCount * 56);
            sbLadder.Append("IF @x = 0 PRINT 0\n");
            for (var k = 1; k <= branchCount; k++)
                sbLadder.Append($"ELSE IF @x = {k} IF @y = 1 PRINT 2 ELSE PRINT {k}\n");
            var ladderSql = sbLadder.ToString();

            foreach (var policy in new[] { "abort", "skipStatement" })
            {
                var res = Fmt(service, ladderSql, behavior: new { parseFailurePolicy = policy, insertFinalNewline = false, verifyFormattingOutput = true });
                check(!res.Aborted && res.Report.Verified && res.Report.SkippedSpans.Count == 0,
                    $"PR1000-BE1t ({branchCount}-branch BEGIN-less IF..ELSE ladder top-level, {policy}): formats with 0 skipped spans (aborted={res.Aborted}, skipped={res.Report.SkippedSpans.Count}, reason={res.AbortReason})");
            }
        }

        foreach (var branchCount in new[] { 135, 200 })
        {
            var sbDispatch = new StringBuilder(branchCount * 72 + 128);
            sbDispatch.Append("CREATE PROCEDURE dbo.dispatch @op INT, @debug BIT AS\nBEGIN\n    IF @op = 0 EXEC dbo.op0\n");
            for (var k = 1; k <= branchCount; k++)
                sbDispatch.Append($"    ELSE IF @op = {k} IF @debug = 1 PRINT 'op{k}' ELSE EXEC dbo.op{k}\n");
            sbDispatch.Append("END\n");
            var dispatchSql = sbDispatch.ToString();

            foreach (var policy in new[] { "abort", "skipStatement" })
            {
                var res = Fmt(service, dispatchSql, behavior: new { parseFailurePolicy = policy, insertFinalNewline = false, verifyFormattingOutput = true });
                check(!res.Aborted && res.Report.Verified && res.Report.SkippedSpans.Count == 0,
                    $"PR1000-BE1t ({branchCount}-branch dispatch proc, {policy}): formats with 0 skipped spans (aborted={res.Aborted}, skipped={res.Report.SkippedSpans.Count}, reason={res.AbortReason})");
            }
        }

        var whileIfElseLadder = new StringBuilder(100 * 64);
        whileIfElseLadder.Append("IF @x = 0 PRINT 0\n");
        for (var k = 1; k <= 100; k++)
            whileIfElseLadder.Append($"ELSE IF @x = {k} WHILE @y = 1 IF @z = 1 BREAK ELSE PRINT 1\n");
        var whileIfElseRes = Fmt(service, whileIfElseLadder.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(!whileIfElseRes.Aborted && whileIfElseRes.Report.Verified && whileIfElseRes.Report.SkippedSpans.Count == 0,
            $"PR1000-BE1t (100-branch WHILE/IF/ELSE ladder): formats with 0 skipped spans (aborted={whileIfElseRes.Aborted}, skipped={whileIfElseRes.Report.SkippedSpans.Count}, reason={whileIfElseRes.AbortReason})");

        var reconfigLadder = new StringBuilder(200 * 48);
        reconfigLadder.Append("IF @x = 0 RECONFIGURE WITH OVERRIDE\n");
        for (var k = 1; k <= 200; k++)
            reconfigLadder.Append($"ELSE IF @x = {k} RECONFIGURE WITH OVERRIDE\n");
        var reconfigLadderRes = Fmt(service, reconfigLadder.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(!reconfigLadderRes.Aborted && reconfigLadderRes.Report.Verified && reconfigLadderRes.Report.SkippedSpans.Count == 0,
            $"PR1000-BE1t (200-branch RECONFIGURE WITH OVERRIDE ladder): formats with 0 skipped spans (aborted={reconfigLadderRes.Aborted}, skipped={reconfigLadderRes.Report.SkippedSpans.Count}, reason={reconfigLadderRes.AbortReason})");

        var printElseElseAttack = new StringBuilder(600 * 740);
        for (var i = 0; i < 600; i++)
        {
            printElseElseAttack.Append(if100);
            printElseElseAttack.Append("PRINT 1 ELSE PRINT 2 ELSE ");
        }
        var printElseElseRes = Fmt(service, printElseElseAttack.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(printElseElseRes.Aborted && printElseElseRes.Report.SkippedSpans.Any(s => s.Kind == "parseError" && s.Reason.Contains("128", StringComparison.Ordinal)),
            $"PR1000-BE1t (IFx100 PRINT 1 ELSE PRINT 2 ELSE x600 attack): fails closed at 128 cap (aborted={printElseElseRes.Aborted}, reason={printElseElseRes.AbortReason})");

        // ── PR1000-BE1o (Round 5 SF1): SELECT * / TOP 1 * / DISTINCT * before ELSE cannot bypass 128 cap or crash sidecar ──
        var if127 = string.Concat(Enumerable.Repeat("IF 1=1 ", 127));
        foreach (var (starLabel, prefix, body, reps) in new[]
        {
            ("SELECT * K127xN400", if127, "SELECT * ELSE ", 400),
            ("SELECT TOP 1 * K127xN400", if127, "SELECT TOP 1 * ELSE ", 400),
            ("SELECT DISTINCT * K127xN400", if127, "SELECT DISTINCT * ELSE ", 400),
            ("SELECT * K100xN600", if100, "SELECT * ELSE ", 600)
        })
        {
            var sbStar = new StringBuilder(reps * (prefix.Length + body.Length) + 16);
            for (var i = 0; i < reps; i++)
            {
                sbStar.Append(prefix);
                sbStar.Append(body);
            }
            sbStar.Append("PRINT 1");
            var swStar = Stopwatch.StartNew();
            var starRes = Fmt(service, sbStar.ToString(), behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
            swStar.Stop();
            check(starRes.Aborted
                && starRes.Report.SkippedSpans.Any(s => s.Kind == "parseError" && s.Reason.Contains("128", StringComparison.Ordinal))
                && swStar.Elapsed < TimeSpan.FromSeconds(3),
                $"PR1000-BE1o ({starLabel}): refused fast at 128 cap ({swStar.ElapsedMilliseconds}ms, aborted={starRes.Aborted}, reason={starRes.AbortReason})");

            var followUp = Fmt(service, "select 1", behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
            check(!followUp.Aborted && followUp.Report.Verified && followUp.Report.SkippedSpans.Count == 0 && followUp.FormattedSql == "SELECT 1;",
                $"PR1000-BE1o ({starLabel} follow-up): subsequent select 1 succeeds cleanly (aborted={followUp.Aborted}, out={followUp.FormattedSql})");
        }

        var nestedSelectStarBegin = string.Concat(Enumerable.Repeat("SELECT * BEGIN ", 200)) + string.Concat(Enumerable.Repeat("END ", 200));
        var nestedSelectStarBeginRes = Fmt(service, nestedSelectStarBegin, behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(nestedSelectStarBeginRes.Aborted && nestedSelectStarBeginRes.Report.SkippedSpans.Any(s => s.Kind == "parseError" && s.Reason.Contains("128", StringComparison.Ordinal)),
            $"PR1000-BE1o (nested SELECT * BEGIN x200): refused at 128 cap (aborted={nestedSelectStarBeginRes.Aborted}, reason={nestedSelectStarBeginRes.AbortReason})");

        var siblingBeginSelectStarEnd = string.Concat(Enumerable.Repeat("BEGIN SELECT * END\n", 200));
        var siblingBeginStarRes = Fmt(service, siblingBeginSelectStarEnd, behavior: new { parseFailurePolicy = "abort", insertFinalNewline = false, verifyFormattingOutput = true });
        check(!siblingBeginStarRes.Aborted && siblingBeginStarRes.Report.Verified && siblingBeginStarRes.Report.SkippedSpans.Count == 0,
            $"PR1000-BE1o (200 sibling BEGIN SELECT * END): formats cleanly with 0 skipped spans (aborted={siblingBeginStarRes.Aborted}, skipped={siblingBeginStarRes.Report.SkippedSpans.Count}, reason={siblingBeginStarRes.AbortReason})");
    }

    private static void Pr1001ReviewRegressionChecks(SqlFormatService service, Action<bool, string> check)
    {
        const string columns = "select a,b from t where a=1";
        var fragment = service.Format(new FormatSqlArgs(Sql: columns, Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(1, 8, 1, 11),
            EnabledClasses: JsonSerializer.SerializeToElement(new { layout = true, casing = true }, WireJson)));
        check(!fragment.Aborted && fragment.FormattedSql == columns
            && fragment.Report.Conflicts.Any(c => c.Rule == "partialStatementRange"),
            "UI-662 selecting only a,b leaves the statement unchanged with a partial selection explanation");

        // Should Fix #8: Layout-OFF partial range ending before table alias must NOT qualify bare column as table name
        const string partialSql = "SELECT 1;\nSELECT Total FROM dbo.Orders o WHERE Id > 1;";
        var partialRes = service.Format(new FormatSqlArgs(
            Sql: partialSql,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(1, 1, 2, 29),
            EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = false, normalize = false, rewrite = true }, WireJson),
            Options: JsonSerializer.SerializeToElement(new { qualifyColumns = "qualify", qualifySingleTableExempt = false }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, verifyFormattingOutput = true }, WireJson)),
            catalog: CiCatalog);
        check(!partialRes.Aborted && !partialRes.FormattedSql.Contains("Orders.Total", StringComparison.Ordinal)
            && partialRes.Report.Conflicts.Any(c => c.Rule == "partialStatementRange"),
            $"PR1001 SF8/R2 SF1: T-SQL Layout-OFF partial range ending before alias never qualifies Total and reports partialStatementRange conflict (got: {partialRes.FormattedSql})");

        // PR #1001 R2 SF1: Broken sibling statement in T-SQL:
        // (a) Separated by `;`: narrows cleanly to line 3 and normalizes line 3 just like BigQuery!
        const string brokenSiblingSemi = "SELECT a b FROM t x;\nSELEC oops FROM;\nSELECT c d FROM u y;";
        var brokenSemiRes = service.Format(new FormatSqlArgs(
            Sql: brokenSiblingSemi,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(3, 1, 3, 21),
            EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = false, normalize = true, rewrite = false }, WireJson),
            Options: JsonSerializer.SerializeToElement(new { tableAliasAs = "always", colAliasAs = "always", joinInner = "preserve", joinOuter = "preserve", explicitAsc = "preserve", semicolons = "preserve", inequalityOp = "preserve", sqlBrackets = "preserve", colAliasStyle = "preserve", topParens = "preserve", nolockWith = "preserve", tsqlSynProc = "preserve", tsqlSynTran = "preserve", tsqlSynExec = "preserve", normCommentSpace = false, commentStyle = "preserve" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true }, WireJson)));
        check(!brokenSemiRes.Aborted && brokenSemiRes.Changed
            && brokenSemiRes.FormattedSql == "SELECT a b FROM t x;\nSELEC oops FROM;\nSELECT c AS d FROM u AS y;",
            $"PR1001 R2 SF1a: T-SQL ranged Normalize AS succeeds on valid statement after semicolon-terminated broken sibling (got: {brokenSemiRes.AbortReason ?? brokenSemiRes.FormattedSql})");

        // (b) Unseparated syntax error (no `;` before line 3): fails closed AND reports parseError in skippedSpans!
        const string brokenSiblingNoSemi = "SELECT a b FROM t x;\nSELEC oops FROM\nSELECT c d FROM u y;";
        var brokenNoSemiRes = service.Format(new FormatSqlArgs(
            Sql: brokenSiblingNoSemi,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(3, 1, 3, 21),
            EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = false, normalize = true, rewrite = false }, WireJson),
            Options: JsonSerializer.SerializeToElement(new { tableAliasAs = "always", colAliasAs = "always", joinInner = "preserve", joinOuter = "preserve", explicitAsc = "preserve", semicolons = "preserve", inequalityOp = "preserve", sqlBrackets = "preserve", colAliasStyle = "preserve", topParens = "preserve", nolockWith = "preserve", tsqlSynProc = "preserve", tsqlSynTran = "preserve", tsqlSynExec = "preserve", normCommentSpace = false, commentStyle = "preserve" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true }, WireJson)));
        check(!brokenNoSemiRes.Aborted && !brokenNoSemiRes.Changed
            && brokenNoSemiRes.Report.SkippedSpans.Any(s => s.Kind == "parseError"),
            $"PR1001 R2 SF1b: T-SQL ranged Normalize AS reports parseError skippedSpan when unseparated syntax error blocks parsing (skipped={brokenNoSemiRes.Report.SkippedSpans.Count})");

        // Should Fix #9: Chained CTEs in T-SQL Layout-OFF push each CTE into scope before visiting subsequent CTE bodies
        const string chainedCteSql = "WITH x AS (SELECT Total FROM dbo.Orders), y AS (SELECT Total, Region FROM x JOIN dbo.Customers c ON 1=1) SELECT Total FROM y;";
        var chainedCteRes = Fmt(
            service,
            chainedCteSql,
            options: new { qualifyColumns = "qualify", qualifySingleTableExempt = false },
            enabledClasses: new { layout = false, casing = false, normalize = false, rewrite = true },
            catalog: CiCatalog);
        check(!chainedCteRes.Aborted && chainedCteRes.Report.Verified && chainedCteRes.Report.Idempotent
            && chainedCteRes.FormattedSql == "WITH x AS (SELECT Orders.Total FROM dbo.Orders), y AS (SELECT x.Total, c.Region FROM x JOIN dbo.Customers c ON 1=1) SELECT y.Total FROM y;",
            $"PR1001 SF9: T-SQL Layout-OFF chained CTE resolves earlier CTE columns in subsequent CTE body (got: {chainedCteRes.AbortReason ?? chainedCteRes.FormattedSql})");

        // Should Fix #13: Renderer's exact qualifyColumnsOverrides + enabledClasses preserves whitespace byte-for-byte
        const string qualWhitespaceSql = "SELECT   Id  FROM   dbo.Orders   o";
        var qualWhitespaceRes = Fmt(
            service,
            qualWhitespaceSql,
            options: new
            {
                qualifyColumns = "qualify",
                qualifySingleTableExempt = false,
                autoGenAliases = "preserve",
                qualifyDefaultSchema = "preserve",
                identCase = "preserve",
                whereAnchor = "preserve",
                havingAnchor = "preserve",
                qualifyAnchor = "preserve"
            },
            enabledClasses: new { layout = false, casing = false, normalize = false, rewrite = true },
            behavior: new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true },
            catalog: CiCatalog);
        check(!qualWhitespaceRes.Aborted && qualWhitespaceRes.Report.Verified && qualWhitespaceRes.Report.Idempotent
            && qualWhitespaceRes.FormattedSql == "SELECT   o.Id  FROM   dbo.Orders   o",
            $"PR1001 SF13: T-SQL Layout-OFF Qualify preserves whitespace byte-for-byte (got: {qualWhitespaceRes.AbortReason ?? qualWhitespaceRes.FormattedSql})");

        // Nit #4: MERGE target + USING aliases normalize AS, and omit AS before newline leaves no trailing space
        var mergeAsRes = Fmt(
            service,
            "MERGE dbo.Orders t USING dbo.Customers s ON t.Id = s.Id WHEN MATCHED THEN DELETE;",
            options: new { tableAliasAs = "always", colAliasAs = "preserve", joinInner = "preserve", joinOuter = "preserve", explicitAsc = "preserve", semicolons = "preserve", inequalityOp = "preserve", sqlBrackets = "preserve", colAliasStyle = "preserve", topParens = "preserve", nolockWith = "preserve", tsqlSynProc = "preserve", tsqlSynTran = "preserve", tsqlSynExec = "preserve", normCommentSpace = false, commentStyle = "preserve" },
            enabledClasses: new { layout = false, casing = false, normalize = true, rewrite = false },
            behavior: new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true });
        check(!mergeAsRes.Aborted && mergeAsRes.Report.Verified && mergeAsRes.Report.Idempotent
            && mergeAsRes.FormattedSql == "MERGE dbo.Orders AS t USING dbo.Customers AS s ON t.Id = s.Id WHEN MATCHED THEN DELETE;",
            $"PR1001 Nit4: T-SQL Layout-OFF MERGE normalizes AS on both target and USING aliases (got: {mergeAsRes.AbortReason ?? mergeAsRes.FormattedSql})");

        var omitNlRes = Fmt(
            service,
            "SELECT Id FROM dbo.Orders AS\n o;",
            options: new { tableAliasAs = "omit", colAliasAs = "preserve", joinInner = "preserve", joinOuter = "preserve", explicitAsc = "preserve", semicolons = "preserve", inequalityOp = "preserve", sqlBrackets = "preserve", colAliasStyle = "preserve", topParens = "preserve", nolockWith = "preserve", tsqlSynProc = "preserve", tsqlSynTran = "preserve", tsqlSynExec = "preserve", normCommentSpace = false, commentStyle = "preserve" },
            enabledClasses: new { layout = false, casing = false, normalize = true, rewrite = false },
            behavior: new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true });
        check(!omitNlRes.Aborted && omitNlRes.Report.Verified && omitNlRes.Report.Idempotent
            && omitNlRes.FormattedSql == "SELECT Id FROM dbo.Orders\n o;",
            $"PR1001 Nit4: T-SQL Layout-OFF omit AS before newline leaves no trailing space (got: {omitNlRes.AbortReason ?? omitNlRes.FormattedSql})");

        // Perf #3: Forward-append in-place edit application stays fast on 250K-char multi-statement script
        const string stmt = "SELECT a b FROM dbo.T o;\n";
        var repeatCount = (250_000 / stmt.Length) + 1;
        var bigSql = string.Concat(Enumerable.Repeat(stmt, repeatCount));
        var sw = Stopwatch.StartNew();
        var bigRes = Fmt(
            service,
            bigSql,
            options: new { tableAliasAs = "always", colAliasAs = "always", joinInner = "preserve", joinOuter = "preserve", explicitAsc = "preserve", semicolons = "preserve", inequalityOp = "preserve", sqlBrackets = "preserve", colAliasStyle = "preserve", topParens = "preserve", nolockWith = "preserve", tsqlSynProc = "preserve", tsqlSynTran = "preserve", tsqlSynExec = "preserve", normCommentSpace = false, commentStyle = "preserve" },
            enabledClasses: new { layout = false, casing = false, normalize = true, rewrite = false },
            behavior: new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = false });
        sw.Stop();
        check(!bigRes.Aborted && bigRes.Changed && bigRes.FormattedSql.StartsWith("SELECT a AS b FROM dbo.T AS o;\n", StringComparison.Ordinal)
            && sw.ElapsedMilliseconds < 5_000,
            $"PR1001 Perf3: 250K-char Layout-OFF Normalize AS applies {repeatCount * 2} edits in {sw.ElapsedMilliseconds} ms (< 5000 ms)");

        // PR #1001 R3 Nit (TsqlFormatter.cs:2812): parseError skipped-span line & column are document-relative when narrowed
        var big30kPrefix = string.Concat(Enumerable.Repeat("SELECT 1;\n", 30_000));
        var big30kBroken = big30kPrefix + "SELECT a b FROM t x WHERE;";
        var big30kErrRes = service.Format(new FormatSqlArgs(
            Sql: big30kBroken,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(30_001, 1, 30_001, 27),
            EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = false, normalize = true, rewrite = false }, WireJson),
            Options: JsonSerializer.SerializeToElement(new { tableAliasAs = "always", colAliasAs = "always", joinInner = "preserve", joinOuter = "preserve", explicitAsc = "preserve", semicolons = "preserve", inequalityOp = "preserve", sqlBrackets = "preserve", colAliasStyle = "preserve", topParens = "preserve", nolockWith = "preserve", tsqlSynProc = "preserve", tsqlSynTran = "preserve", tsqlSynExec = "preserve", normCommentSpace = false, commentStyle = "preserve" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true }, WireJson)));
        var errSpan30k = big30kErrRes.Report.SkippedSpans.FirstOrDefault(s => s.Kind == "parseError");
        check(!big30kErrRes.Aborted && !big30kErrRes.Changed
            && errSpan30k is { StartLine: 30_001 }
            && errSpan30k.Reason.Contains("Line 30001, column 26", StringComparison.Ordinal),
            $"PR1001 R3 Nit: narrowed 30K-line parseError reports line 30001 col 26 (got startLine={errSpan30k?.StartLine}, reason={errSpan30k?.Reason})");

        var midLinePrefix = string.Concat(Enumerable.Repeat("SELECT 1;\n", 500));
        var midLineBroken = midLinePrefix + "SELECT 1; SELECT a b FROM t x WHERE;";
        var midLineErrRes = service.Format(new FormatSqlArgs(
            Sql: midLineBroken,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(501, 11, 501, 37),
            EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = false, normalize = true, rewrite = false }, WireJson),
            Options: JsonSerializer.SerializeToElement(new { tableAliasAs = "always", colAliasAs = "always", joinInner = "preserve", joinOuter = "preserve", explicitAsc = "preserve", semicolons = "preserve", inequalityOp = "preserve", sqlBrackets = "preserve", colAliasStyle = "preserve", topParens = "preserve", nolockWith = "preserve", tsqlSynProc = "preserve", tsqlSynTran = "preserve", tsqlSynExec = "preserve", normCommentSpace = false, commentStyle = "preserve" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false, trimTrailingWhitespace = false, verifyFormattingOutput = true }, WireJson)));
        var errSpanMid = midLineErrRes.Report.SkippedSpans.FirstOrDefault(s => s.Kind == "parseError");
        check(!midLineErrRes.Aborted && !midLineErrRes.Changed
            && errSpanMid is { StartLine: 501 }
            && errSpanMid.Reason.Contains("Line 501, column 36", StringComparison.Ordinal),
            $"PR1001 R3 Nit: mid-line narrowed parseError adjusts column to 36 on line 501 (got startLine={errSpanMid?.StartLine}, reason={errSpanMid?.Reason})");
    }

    /// <summary>
    /// A statement that falls back is re-cased, re-indented and given its `;`, so its lines change and the editor's line
    /// diff cannot place it once statements above it grow: the report names where the printer put it in the formatted text.
    /// </summary>
    private static void FallbackStatementFormattedLineChecks(SqlFormatService service, Action<bool, string> check)
    {
        const string script = "select a, b, c, d from t where a = 1 and b = 2\n"
            + "select a /* x */ + b from t\n"
            + "select cast(a /* y */ as int) from t\n"
            + "if 1 = 1\n"
            + "begin\n"
            + "    select a, b from t where a = 1 and b = 2\n"
            + "    select c, d from t where c = 1 or d = 2\n"
            + "    select e from t group by e having count(*) > 1\n"
            + "    select a from t where x = 1 + /* z */ 2\n"
            + "end";
        static int LineOf(string text, string marker)
        {
            var at = text.IndexOf(marker, StringComparison.Ordinal);
            if (at < 0) return -1;
            var line = 1;
            for (var i = 0; i < at; i++)
                if (text[i] == '\n') line++;
            return line;
        }

        foreach (var (name, options) in new (string, object?)[] { ("default", null), ("river", new { clauseAlign = "river", commaPos = "leading" }) })
        {
            var r = Fmt(service, script, options);
            var spans = r.Report.SkippedSpans.Where(s => s.Kind == "commentFallback").OrderBy(s => s.StartLine).ToList();
            var expected = new[] { "/* x */", "/* y */", "/* z */" }.Select(m => LineOf(r.FormattedSql, m)).ToArray();
            check(!r.Aborted && spans.Select(s => s.StartLine).SequenceEqual([2, 3, 9])
                && expected.All(line => line > 0) && expected[0] > 2
                && spans.Select(s => s.FormattedStartLine ?? -1).SequenceEqual(expected)
                && spans.All(s => s.FormattedEndLine == s.FormattedStartLine),
                $"T-SQL statements that fall back around a comment ({name}) are reported at their formatted lines {string.Join(",", expected)} (got {string.Join(",", spans.Select(s => $"L{s.StartLine}->{s.FormattedStartLine}-{s.FormattedEndLine}"))}; formatted:\n{r.FormattedSql})");
        }

        // A fallback statement that spans lines is reported from its first line to its last.
        {
            const string multi = "select a, b, c, d from t where a = 1 and b = 2\nselect a /* x */\n  + b\nfrom t";
            var r = Fmt(service, multi);
            var span = r.Report.SkippedSpans.SingleOrDefault(s => s.Kind == "commentFallback");
            var start = LineOf(r.FormattedSql, "/* x */");
            check(!r.Aborted && span is { StartLine: 2, EndLine: 4 } && start > 2 && span.FormattedStartLine == start && span.FormattedEndLine == start + 2,
                $"A multi-line T-SQL fallback statement is reported at formatted lines {start}-{start + 2} (got {span?.FormattedStartLine}-{span?.FormattedEndLine}; formatted:\n{r.FormattedSql})");
        }
    }

    /// <summary>
    /// Verifies that every comment in <paramref name="formattedSql"/> stays in the exact same order
    /// as in <paramref name="originalSql"/> and never jumps across surrounding non-rewritten code anchors.
    /// </summary>
    private static bool HasCommentsInRelativeOrder(string originalSql, string formattedSql)
    {
        static List<SqlFormatToken> FilterNonTrivia(string sql) =>
            SqlFormatLexer.Tokenize(sql, SqlFormatDialect.Tsql).Where(t => !t.IsTrivia).ToList();

        var origTokens = FilterNonTrivia(originalSql);
        var fmtTokens = FilterNonTrivia(formattedSql);

        var origComments = origTokens.Where(t => t.IsComment).Select(t => t.Text).ToList();
        var fmtComments = fmtTokens.Where(t => t.IsComment).Select(t => t.Text).ToList();
        if (origComments.Count != fmtComments.Count) return false;

        // 1. Exact relative order among all comments themselves
        for (var i = 0; i < origComments.Count; i++)
        {
            var o = origComments[i].Trim();
            var f = fmtComments[i].Trim();
            // Account for normCommentSpace (`--x` -> `-- x`)
            var oNorm = o.StartsWith("--", StringComparison.Ordinal) && o.Length > 2 && !char.IsWhiteSpace(o[2]) ? "-- " + o[2..] : o;
            if (!string.Equals(o, f, StringComparison.Ordinal) && !string.Equals(oNorm, f, StringComparison.Ordinal))
                return false;
        }

        // 2. For every comment, verify that the nearest unique/literal/word anchor before it in orig
        //    never appears AFTER that comment in fmt (catches comments pushed past statement end).
        var commentIdx = 0;
        for (var i = 0; i < origTokens.Count; i++)
        {
            if (!origTokens[i].IsComment) continue;
            var thisCommentOrdinal = commentIdx++;

            // Find position of this comment in fmtTokens
            var fmtPos = -1;
            var seen = 0;
            for (var k = 0; k < fmtTokens.Count; k++)
            {
                if (fmtTokens[k].IsComment)
                {
                    if (seen == thisCommentOrdinal) { fmtPos = k; break; }
                    seen++;
                }
            }
            if (fmtPos < 0) return false;

            // Count how many code tokens follow this comment in orig vs fmt — if a comment jumped
            // past a statement keyword (`ELSE`, `SELECT`, `VALUES`, `WHERE`) that followed it in orig, reject!
            var origFollowingKeywords = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            for (var r = i + 1; r < origTokens.Count; r++)
            {
                if (origTokens[r].Kind == SqlTokenKind.Word) origFollowingKeywords.Add(origTokens[r].Text);
            }
            var origPrecedingKeywords = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            for (var l = 0; l < i; l++)
            {
                if (origTokens[l].Kind == SqlTokenKind.Word) origPrecedingKeywords.Add(origTokens[l].Text);
            }

            // Any word that appeared strictly AFTER the comment in orig (and never before it) must NOT appear before the comment in fmt!
            foreach (var kw in origFollowingKeywords)
            {
                if (origPrecedingKeywords.Contains(kw)) continue;
                for (var fl = 0; fl < fmtPos; fl++)
                {
                    if (fmtTokens[fl].Kind == SqlTokenKind.Word && fmtTokens[fl].Text.Equals(kw, StringComparison.OrdinalIgnoreCase))
                        return false;
                }
            }
        }

        return true;
    }
}
