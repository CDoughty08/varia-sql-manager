using System.Text;
using System.Text.Json;
using Varia.Backend.Language.Formatting;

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

        // 3. Linear scaling check on real TsqlFormatter (20k -> 80k chars)
        var fmtSvc = new SqlFormatService();
        static string BuildBatch(int targetChars)
        {
            var sb = new StringBuilder(targetChars + 128);
            var i = 0;
            while (sb.Length < targetChars)
                sb.Append($"select a, b from dbo.t_{i % 20} where id != {i++};\n");
            return sb.ToString();
        }
        var s20 = BuildBatch(20_000);
        var s80 = BuildBatch(80_000);
        _ = fmtSvc.Format(new FormatSqlArgs("select 1;", Dialect: Providers.SqlServer));
        var sw20 = System.Diagnostics.Stopwatch.StartNew();
        var r20 = fmtSvc.Format(new FormatSqlArgs(s20, Dialect: Providers.SqlServer));
        sw20.Stop();
        var sw80 = System.Diagnostics.Stopwatch.StartNew();
        var r80 = fmtSvc.Format(new FormatSqlArgs(s80, Dialect: Providers.SqlServer));
        sw80.Stop();
        check(!r20.Aborted && r20.Report.Verified && !r80.Aborted && r80.Report.Verified && r80.Report.Idempotent
            && sw80.ElapsedMilliseconds < 5_000,
            $"TsqlFormatter scales smoothly on 80k script ({sw20.ElapsedMilliseconds}ms -> {sw80.ElapsedMilliseconds}ms)");
    }
}
