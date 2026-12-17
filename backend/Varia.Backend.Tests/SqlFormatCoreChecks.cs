using System.Text;
using System.Text.Json;
using Varia.Backend.BigQuery;
using Varia.Backend.Language.Formatting;

namespace Varia.Backend.Tests;

internal static class SqlFormatCoreChecks
{
    public const string Argument = "--sql-format-core-checks";

    private static readonly JsonSerializerOptions WireJson = new(JsonSerializerDefaults.Web);

    public static async Task RunAsync(Action<bool, string> check)
    {
        DocIrEngineChecks(check);
        SentinelChecks(check);
        LexerChecks(check);
        VerifierAndServiceChecks(check);
        TsCsharpParityGoldenChecks(check);
        ScalingChecks(check);
        await RpcDispatchChecksAsync(check);
    }

    private static void DocIrEngineChecks(Action<bool, string> check)
    {
        // 1. Width-driven Group flat vs broken
        var groupDoc = Doc.Group(Doc.Concat(
            Doc.Text("SELECT"),
            Doc.Indent(Doc.Concat(Doc.Line, Doc.Text("alpha,"), Doc.Line, Doc.Text("beta")))));

        var flat = SqlFormatCore.Print(groupDoc, new DocPrintConfig(MaxLineWidth: 80, IndentSize: 4));
        check(flat.Text == "SELECT alpha, beta" && flat.LinesOverWidth == 0,
            "Doc.Group stays flat when within MaxLineWidth");

        var broken = SqlFormatCore.Print(groupDoc, new DocPrintConfig(MaxLineWidth: 12, IndentSize: 4));
        check(broken.Text == "SELECT\n    alpha,\n    beta",
            "Doc.Group breaks and indents when exceeding MaxLineWidth");

        // An anchored verbatim reports the lines it was printed on (its first line is that of its anchor offset, past a
        // leading comment), counted across CRLF output and earlier verbatim text that holds line breaks.
        foreach (var eol in new[] { "\n", "\r\n" })
        {
            var anchored = SqlFormatCore.Print(Doc.Concat(
                Doc.Group(Doc.Concat(Doc.Text("SELECT"), Doc.Indent(Doc.Concat(Doc.Line, Doc.Text("alpha,"), Doc.Line, Doc.Text("beta;"))))),
                Doc.HardLine,
                Doc.Verbatim("SELECT 'a" + eol + "b';"),
                Doc.BlankLines(1),
                Doc.AnchoredVerbatim("-- keep" + eol + "KEEP x" + eol + "  y;", 7, ("-- keep" + eol).Length),
                Doc.HardLine,
                Doc.AnchoredVerbatim("KEEP z;", 8)), new DocPrintConfig(MaxLineWidth: 12, IndentSize: 4, LineEnding: eol));
            var lines = anchored.Text.Split(eol);
            check(anchored.Anchors is { Count: 2 } a && a[7] == (8, 9) && a[8] == (10, 10) && lines[7] == "KEEP x" && lines[9] == "KEEP z;",
                $"Doc.AnchoredVerbatim reports its printed lines ({JsonSerializer.Serialize(eol)}): {string.Join(",", anchored.Anchors?.Select(p => $"{p.Key}={p.Value}") ?? [])} in\n{anchored.Text}");
        }

        // Laid-out anchored content reports the lines its text spans, starting past a pending trailing line comment that
        // ends the line before it, and measures as its content when a group decides whether it fits.
        {
            var printed = SqlFormatCore.Print(Doc.Concat(
                Doc.Text("SELECT 1;"),
                new LineSuffixDoc("-- one", 2, IsLineComment: true),
                Doc.Anchored(Doc.Concat(Doc.Text("select a"), Doc.HardLine, Doc.Indent(Doc.Text("from t")), Doc.Text(";")), 3),
                Doc.HardLine,
                Doc.Group(Doc.Concat(Doc.Text("SELECT"), Doc.Indent(Doc.Concat(Doc.Line, Doc.Anchored(Doc.Text("alpha_beta_gamma"), 4)))))),
                new DocPrintConfig(MaxLineWidth: 12, IndentSize: 4));
            var lines = printed.Text.Split('\n');
            check(printed.Anchors is { Count: 2 } a && a[3] == (2, 3) && a[4] == (5, 5) && lines[1] == "select a" && lines[4] == "    alpha_beta_gamma",
                $"Doc.Anchored reports its printed lines and measures as its content: {string.Join(",", printed.Anchors?.Select(p => $"{p.Key}={p.Value}") ?? [])} in\n{printed.Text}");
        }

        // Doc.CommentGap is one space after code and none at a line start (indented or not) or after a space, so a comment
        // that shared a line prints the same whether or not the layout broke before it.
        {
            var printed = SqlFormatCore.Print(Doc.Concat(
                Doc.Text("a"), Doc.CommentGap, Doc.Verbatim("/* x\n y */"), Doc.HardLine,
                Doc.CommentGap, Doc.Text("b ="), Doc.Text(" "), Doc.CommentGap, Doc.Text("c"),
                Doc.Indent(Doc.Concat(Doc.HardLine, Doc.CommentGap, Doc.Text("d")))),
                new DocPrintConfig(MaxLineWidth: 80, IndentSize: 4));
            check(printed.Text == "a /* x\n y */\nb = c\n    d", $"Doc.CommentGap spaces a comment from code only (got:\n{printed.Text})");
        }

        // 2. Greedy width-driven Fill (IN-list packing)
        var fillParts = new List<Doc>
        {
            Doc.Text("1,"), Doc.Line,
            Doc.Text("2,"), Doc.Line,
            Doc.Text("3,"), Doc.Line,
            Doc.Text("4,"), Doc.Line,
            Doc.Text("5")
        };
        var fillDoc = Doc.Concat(Doc.Text("IN ("), Doc.Align(4, Doc.Fill(fillParts)), Doc.Text(")"));
        var filled = SqlFormatCore.Print(fillDoc, new DocPrintConfig(MaxLineWidth: 14, IndentSize: 4));
        check(filled.Text == "IN (1, 2, 3,\n    4, 5)" && filled.LinesOverWidth == 0,
            "Doc.Fill packs multiple items per line up to MaxLineWidth and wraps cleanly");

        // 3. RiverBlock (longestPhrase vs firstKeyword, includeJoins, tabs discipline)
        var riverEntries = new List<RiverEntry>
        {
            new("SELECT", Doc.Text("o.Id")),
            new("FROM", Doc.Text("dbo.Orders AS o")),
            new("LEFT JOIN", Doc.Text("dbo.Users AS u ON u.Id = o.UserId"), IsJoin: true),
            new("WHERE", Doc.Text("o.Active = 1"))
        };
        var riverLongest = SqlFormatCore.Print(
            Doc.RiverBlock(riverEntries, anchor: "longestPhrase", includeJoins: true),
            new DocPrintConfig(MaxLineWidth: 100));
        var riverLines = riverLongest.Text.Split('\n');
        check(riverLines.Length == 4
            && riverLines[0] == "   SELECT o.Id"
            && riverLines[1] == "     FROM dbo.Orders AS o"
            && riverLines[2] == "LEFT JOIN dbo.Users AS u ON u.Id = o.UserId"
            && riverLines[3] == "    WHERE o.Active = 1",
            "Doc.RiverBlock right-aligns clauses to longestPhrase including JOIN");

        var riverNoJoins = SqlFormatCore.Print(
            Doc.RiverBlock(riverEntries, anchor: "longestPhrase", includeJoins: false),
            new DocPrintConfig(MaxLineWidth: 100));
        var noJoinLines = riverNoJoins.Text.Split('\n');
        check(noJoinLines[0] == "SELECT o.Id"
            && noJoinLines[1] == "  FROM dbo.Orders AS o"
            && noJoinLines[2].StartsWith("LEFT JOIN ", StringComparison.Ordinal)
            && noJoinLines[3] == " WHERE o.Active = 1",
            "Doc.RiverBlock excludes JOIN from gutter width when includeJoins is false");

        var riverFirst = SqlFormatCore.Print(
            Doc.RiverBlock([new("FROM", Doc.Text("t")), new("WHERE", Doc.Text("a = 1"))], anchor: "firstKeyword"),
            new DocPrintConfig(MaxLineWidth: 100));
        check(riverFirst.Text == "FROM t\nWHERE a = 1",
            "Doc.RiverBlock anchor firstKeyword preserves minimum 1-space separator for longer keywords");

        // 4. Tabs discipline: structural Indent uses '\t', vertical Align / River / AlignTable ALWAYS use spaces!
        var tabbedDoc = Doc.Concat(
            Doc.Text("BEGIN"),
            Doc.Indent(Doc.Concat(
                Doc.HardLine,
                Doc.Text("SELECT "),
                Doc.Align(7, Doc.Concat(Doc.Text("a,"), Doc.HardLine, Doc.Text("b"))))));
        var tabbed = SqlFormatCore.Print(tabbedDoc, new DocPrintConfig(UseTabs: true, TabWidth: 4));
        check(tabbed.Text == "BEGIN\n\tSELECT a,\n\t       b",
            "Tabs discipline: structural Indent uses '\\t' and vertical Align uses spaces");

        var tabbedRiver = SqlFormatCore.Print(
            Doc.Concat(
                Doc.Text("WITH c AS ("),
                Doc.Indent(Doc.Concat(Doc.HardLine, Doc.RiverBlock([new("SELECT", Doc.Text("a")), new("FROM", Doc.Text("t"))]))),
                Doc.HardLine,
                Doc.Text(")")),
            new DocPrintConfig(UseTabs: true, TabWidth: 4));
        check(tabbedRiver.Text == "WITH c AS (\n\tSELECT a\n\t  FROM t\n)",
            "Tabs discipline: RiverBlock inside Indent uses '\\t' for structural indent and spaces for river gutter");

        // 5. AlignTable: maxAlignmentPadding + outlierOptsOut vs unalignGroup + min-1-space + blank/comment breaks
        var alignRows = new List<AlignRow>
        {
            new AlignDataRow("a", "AS", "Alpha"),
            new AlignDataRow("bb", "AS", "Beta"),
            new AlignDataRow("very_long_expression_exceeding_alignment_cap", "AS", "Outlier")
        };
        var optOut = SqlFormatCore.Print(
            Doc.AlignTable(alignRows, maxPadding: 10, outlierPolicy: "outlierOptsOut"),
            new DocPrintConfig(MaxLineWidth: 120));
        var optOutLines = optOut.Text.Split('\n');
        check(optOutLines[0] == "a  AS Alpha"
            && optOutLines[1] == "bb AS Beta"
            && optOutLines[2] == "very_long_expression_exceeding_alignment_cap AS Outlier",
            "AlignTable outlierOptsOut excludes outlier before computing sibling target and keeps min 1-space separator");

        var unaligned = SqlFormatCore.Print(
            Doc.AlignTable(alignRows, maxPadding: 10, outlierPolicy: "unalignGroup"),
            new DocPrintConfig(MaxLineWidth: 120));
        var unalignedLines = unaligned.Text.Split('\n');
        check(unalignedLines[0] == "a AS Alpha"
            && unalignedLines[1] == "bb AS Beta"
            && unalignedLines[2] == "very_long_expression_exceeding_alignment_cap AS Outlier",
            "AlignTable unalignGroup unaligns entire group when spread exceeds maxAlignmentPadding");

        // Blank line & standalone comment break alignment groups
        var brokenAlign = SqlFormatCore.Print(
            Doc.AlignTable([
                new AlignDataRow("x", "=", "1"),
                new AlignDataRow("yy", "=", "2"),
                new AlignBreakRow(IsBlankLine: true),
                new AlignDataRow("longer_name", "=", "3"),
                new AlignBreakRow(IsBlankLine: false, CommentText: "-- break"),
                new AlignDataRow("z", "=", "4")
            ]),
            new DocPrintConfig(MaxLineWidth: 120));
        check(brokenAlign.Text == "x  = 1\nyy = 2\n\nlonger_name = 3\n-- break\nz = 4",
            "AlignTable breaks alignment groups on blank lines and standalone comments");

        // Tabs discipline in AlignTable
        var tabbedAlign = SqlFormatCore.Print(
            Doc.Concat(
                Doc.Text("SET"),
                Doc.Indent(Doc.Concat(Doc.HardLine, Doc.AlignTable([new AlignDataRow("x", "=", "1"), new AlignDataRow("yyyy", "=", "2")])))),
            new DocPrintConfig(UseTabs: true, TabWidth: 4));
        check(tabbedAlign.Text == "SET\n\tx    = 1\n\tyyyy = 2",
            "AlignTable under UseTabs uses '\\t' for structural indent and spaces for alignment padding");

        // 6. Inline safety: Group containing -- line comment or LineSuffix(IsLineComment) MUST break!
        var commentInGroup = Doc.Group(Doc.Concat(
            Doc.Text("SELECT"),
            Doc.Indent(Doc.Concat(
                Doc.Line,
                Doc.Text("a,"),
                Doc.LineSuffix("-- note", minGap: 2, isLineComment: true),
                Doc.Line,
                Doc.Text("b")))));
        var commentPrinted = SqlFormatCore.Print(commentInGroup, new DocPrintConfig(MaxLineWidth: 120, IndentSize: 4));
        check(commentPrinted.Text == "SELECT\n    a,  -- note\n    b",
            "Inline safety: Group containing trailing -- line comment automatically breaks");

        var textCommentInGroup = Doc.Group(Doc.Concat(
            Doc.Text("SELECT"),
            Doc.Line,
            Doc.Text("# bq comment", isLineComment: true),
            Doc.Line,
            Doc.Text("1")));
        var bqCommentPrinted = SqlFormatCore.Print(textCommentInGroup, new DocPrintConfig(MaxLineWidth: 120));
        check(bqCommentPrinted.Text == "SELECT\n# bq comment\n1",
            "Inline safety: Group containing # line comment automatically breaks");

        // 7. Width overflow metric, BaseIndent, CRLF, TrimTrailingWhitespace, InsertFinalNewline
        var wideDoc = Doc.Concat(Doc.Text("SELECT 1234567890   "), Doc.HardLine, Doc.Text("FROM t"));
        var printedWide = SqlFormatCore.Print(
            wideDoc,
            new DocPrintConfig(MaxLineWidth: 15, LineEnding: "\r\n", TrimTrailingWhitespace: true, InsertFinalNewline: true, BaseIndent: "  "));
        check(printedWide.Text == "  SELECT 1234567890\r\n  FROM t\r\n" && printedWide.LinesOverWidth == 1,
            "DocPrintConfig preserves BaseIndent, trims trailing whitespace, emits CRLF + final newline, and counts LinesOverWidth");

        // 8. C2: 10,000-item Fill & Group linear-time + 500-deep nested RiverBlock (no StackOverflowException)
        var bigFillParts = new List<Doc>(20_000);
        for (var i = 0; i < 10_000; i++)
        {
            if (i > 0) bigFillParts.Add(Doc.Line);
            bigFillParts.Add(Doc.Text(i == 9_999 ? "1" : "1,"));
        }
        var sw = System.Diagnostics.Stopwatch.StartNew();
        var bigFillRes = SqlFormatCore.Print(Doc.Fill(bigFillParts), new DocPrintConfig(MaxLineWidth: 80));
        sw.Stop();
        check(bigFillRes.Text.Length > 20_000 && sw.ElapsedMilliseconds < 2000,
            "C2: 10,000-item Doc.Fill runs in linear time without quadratic allocation");

        var bigGroupParts = new List<Doc>(10_000);
        for (var i = 0; i < 5_000; i++)
        {
            bigGroupParts.Add(Doc.Group(Doc.Concat(Doc.Text("a"), Doc.Line, Doc.Text("b"))));
            bigGroupParts.Add(Doc.HardLine);
        }
        var bigGroupRes = SqlFormatCore.Print(Doc.Concat(bigGroupParts), new DocPrintConfig(MaxLineWidth: 80));
        check(bigGroupRes.Text.StartsWith("a b\na b\n", StringComparison.Ordinal),
            "C2: 5,000 sequential Groups render cleanly in linear time");

        // Each River comment that lines up with the next keyword looked that keyword up past every comment after it, so a
        // run of comments before one AND printed in quadratic time (100,000 took tens of seconds).
        var riverComments = new List<RiverEntry>(100_002) { new("WHERE", Doc.Text("x = 1")) };
        for (var i = 0; i < 100_000; i++)
            riverComments.Add(new RiverEntry("", Doc.Text("--"), IsStandaloneComment: true, AlignsWithNextKeyword: true));
        riverComments.Add(new RiverEntry("AND", Doc.Text("y = 2")));
        var riverSw = System.Diagnostics.Stopwatch.StartNew();
        var riverRes = SqlFormatCore.Print(Doc.RiverBlock(riverComments), new DocPrintConfig(MaxLineWidth: 80));
        riverSw.Stop();
        check(riverRes.Text.StartsWith("WHERE x = 1\n  --\n  --\n", StringComparison.Ordinal) && riverRes.Text.EndsWith("  --\n  AND y = 2", StringComparison.Ordinal)
            && riverSw.ElapsedMilliseconds < 2000,
            $"C2: a run of 100,000 River comments lines up with the AND after it in linear time ({riverSw.ElapsedMilliseconds} ms)");

        Doc nestedRiver = Doc.Text("1");
        for (var depth = 0; depth < 500; depth++)
        {
            nestedRiver = Doc.RiverBlock([new RiverEntry("SELECT", nestedRiver)]);
        }
        var nestedRiverRes = SqlFormatCore.Print(nestedRiver, new DocPrintConfig(MaxLineWidth: 100));
        check(nestedRiverRes.Text.EndsWith("SELECT 1", StringComparison.Ordinal),
            "C2: 500-deep nested RiverBlock renders iteratively without StackOverflowException");

        // 9. H11: Doc.Verbatim preserves multi-line string literal interior spaces & EOL; outer LineSuffix measures width
        var verbatimDoc = Doc.Concat(
            Doc.Text("SELECT "),
            Doc.Verbatim("'line1   \r\nline2  '"),
            Doc.Text("   "),
            Doc.HardLine,
            Doc.Text("FROM t"));
        var verbatimPrinted = SqlFormatCore.Print(verbatimDoc, new DocPrintConfig(LineEnding: "\n", TrimTrailingWhitespace: true));
        check(verbatimPrinted.Text == "SELECT 'line1   \r\nline2  '\nFROM t",
            "H11: Doc.Verbatim preserves interior trailing spaces and CRLF untouched");

        var outerSuffixDoc = Doc.Concat(
            Doc.Group(Doc.Concat(Doc.Text("SELECT"), Doc.Line, Doc.Text("1"))),
            Doc.LineSuffix("-- ok", minGap: 2, isLineComment: true));
        var outerSuffixRes = SqlFormatCore.Print(outerSuffixDoc, new DocPrintConfig(MaxLineWidth: 40));
        check(outerSuffixRes.Text == "SELECT 1  -- ok",
            "H11: Outer trailing LineSuffix measures width rather than falsely breaking a fitting Group");

        // 10. L17: ContinuationIndentSize == 0 under UseTabs emits 0 tabs
        var zeroCont = Doc.Concat(Doc.Text("SELECT"), Doc.ContinuationIndent(Doc.Concat(Doc.HardLine, Doc.Text("1"))));
        var zeroContRes = SqlFormatCore.Print(zeroCont, new DocPrintConfig(UseTabs: true, ContinuationIndentSize: 0));
        check(zeroContRes.Text == "SELECT\n1",
            "L17: ContinuationIndentSize == 0 under UseTabs emits zero tabs");

        // 11. H1 (Round 2): 5,000-deep nested Group/Indent/Align chain uses O(1) cached HasForcedBreak without stack overflow
        Doc deepChain = Doc.Text("x");
        for (var d = 0; d < 5_000; d++)
        {
            deepChain = (d % 3) switch
            {
                0 => Doc.Group(deepChain),
                1 => Doc.Indent(deepChain),
                _ => Doc.Align(2, deepChain)
            };
        }
        var deepSw = System.Diagnostics.Stopwatch.StartNew();
        var deepHasBreak = deepChain.HasForcedBreak;
        var deepPrinted = SqlFormatCore.Print(deepChain, new DocPrintConfig(MaxLineWidth: 80));
        deepSw.Stop();
        check(!deepHasBreak && deepPrinted.Text == "x" && deepSw.ElapsedMilliseconds < 2000,
            "H1: 5,000-deep Group/Indent/Align chain computes cached HasForcedBreak and prints iteratively without stack overflow");

        // 12. L4 (Round 2): FlushSuffixes after Doc.Verbatim resets lastWasVerbatim so trailing spaces on suffix get trimmed
        var verbatimWithSuffix = Doc.Concat(
            Doc.Verbatim("'keep  '"),
            Doc.LineSuffix("-- note   ", minGap: 2, isLineComment: true),
            Doc.HardLine,
            Doc.Text("next"));
        var vwsRes = SqlFormatCore.Print(verbatimWithSuffix, new DocPrintConfig(TrimTrailingWhitespace: true));
        check(vwsRes.Text == "'keep  '  -- note\nnext",
            "L4: FlushSuffixes resets lastWasVerbatim so trailing spaces on flushed comment suffix are trimmed");
    }

    private static void SentinelChecks(Action<bool, string> check)
    {
        // 1. SQLCMD directives & variables mask cleanly BEFORE SqlScript.Parse (which normally throws on :setvar!)
        const string sqlcmd = """
            :setvar Env Prod
            :on error exit
            SELECT name FROM $(Env).dbo.Orders
            CROSS APPLY ::fn_helpcollations();
            GO
            :r .\footer.sql
            """;
        var mask = SqlFormatSentinels.Mask(sqlcmd, SqlFormatDialect.Tsql);
        check(mask.Entries.Count == 4, "SQLCMD masks :setvar, :on error, $(Env), and :r (leaving ::fn_helpcollations untouched)");
        check(!mask.MaskedSql.Contains(":setvar", StringComparison.Ordinal)
            && !mask.MaskedSql.Contains("$(Env)", StringComparison.Ordinal)
            && mask.MaskedSql.Contains("::fn_helpcollations()", StringComparison.Ordinal),
            "SQLCMD masked text removes directives/vars and keeps T-SQL :: operator");

        // Prove SqlScript.Parse succeeds on the masked SQL!
        var batches = SqlScript.Parse(mask.MaskedSql);
        check(batches.Count >= 1, "SqlScript.Parse succeeds without throwing on sentinel-masked SQLCMD script");

        var restored = SqlFormatSentinels.Restore(mask.MaskedSql, mask);
        check(restored.AllRestored && restored.RestoredSql == sqlcmd,
            "SQLCMD sentinel round-trip restores original script byte-for-byte");

        // 2. Jinja/dbt & Dataform templates round-trip verbatim
        const string dbtSql = """
            {# dbt model header #}
            {% set cols = ['id', 'total'] %}
            SELECT {{ cols | join(', ') }}
            FROM {{ ref('raw_orders') }}
            """;
        var dbtMask = SqlFormatSentinels.Mask(dbtSql, SqlFormatDialect.BigQuery);
        check(dbtMask.Entries.Count == 4, "Jinja/dbt masks {# #}, {% %}, and both {{ }} expressions");
        var dbtRestored = SqlFormatSentinels.Restore(dbtMask.MaskedSql, dbtMask);
        check(dbtRestored.AllRestored && dbtRestored.RestoredSql == dbtSql,
            "Jinja/dbt sentinel round-trip restores verbatim");

        const string dataformSql = """
            config {
              type: "table",
              schema: "analytics"
            }
            SELECT * FROM ${ref("orders")}
            """;
        var dfMask = SqlFormatSentinels.Mask(dataformSql, SqlFormatDialect.BigQuery);
        check(dfMask.Entries.Count == 2, "Dataform masks config { ... } block and ${ref(...)} interpolation");
        var dfRestored = SqlFormatSentinels.Restore(dfMask.MaskedSql, dfMask);
        check(dfRestored.AllRestored && dfRestored.RestoredSql == dataformSql,
            "Dataform sentinel round-trip restores verbatim");

        // 3. Collision resistance when user SQL contains __VARIA_FMT_S0_
        const string colliding = ":setvar A 1\nSELECT '__VARIA_FMT_S0_CMD_0__' AS marker, $(A);";
        var colMask = SqlFormatSentinels.Mask(colliding, SqlFormatDialect.Tsql);
        check(colMask.Prefix == "__VARIA_FMT_S1_", "Collision-free sentinel generator bumps prefix to __VARIA_FMT_S1_");
        var colRestored = SqlFormatSentinels.Restore(colMask.MaskedSql, colMask);
        check(colRestored.AllRestored && colRestored.RestoredSql == colliding,
            "Colliding SQL round-trips verbatim without corrupting literal sentinel-like text");

        // 4. -- fmt: off / on, -- fmt: skip, -- fmt: off=<rule>, -- fmt: profile=<Name>, and Varia #Name / #Dialect
        const string directivesSql = """
            -- #Name="Summary"
            -- fmt: profile=River
            -- fmt: off=kwCase
            select 1;
            -- fmt: off
            select   unformatted,   matrix
            from     raw_tbl;
            -- fmt: on
            -- fmt: skip
            select   skipped_stmt;
            select 2;
            """;
        var dirMask = SqlFormatSentinels.Mask(directivesSql, SqlFormatDialect.Tsql);
        check(dirMask.ProfileOverrideDirective == "River", "Extracts -- fmt: profile=River directive");
        check(dirMask.DisabledRules.Contains("kwCase"), "Extracts -- fmt: off=kwCase rule suppression");
        check(dirMask.SkippedSpans.Count == 2
            && dirMask.SkippedSpans[0].Kind == "fmtOff"
            && dirMask.SkippedSpans[1].Kind == "fmtSkip",
            "Extracts dynamic fmt: off/on and fmt: skip spans");
        check(dirMask.ProtectedSpans.Any(s => s == "-- #Name=\"Summary\""),
            "Unconditionally protects Varia #Name magic comment");
        var dirRestored = SqlFormatSentinels.Restore(dirMask.MaskedSql, dirMask);
        check(dirRestored.AllRestored && dirRestored.RestoredSql == directivesSql,
            "Directives & magic comments round-trip byte-for-byte");

        // 5. Missing sentinel detection fails closed
        var corrupted = mask.MaskedSql.Replace(mask.Entries[0].Token, "", StringComparison.Ordinal);
        var failedRestore = SqlFormatSentinels.Restore(corrupted, mask);
        check(!failedRestore.AllRestored && failedRestore.MissingCount >= 1,
            "Restore reports failure when any sentinel is dropped or corrupted");

        // 6. C3: -- fmt: skip does NOT swallow trailing SQL on the same line after ';'
        const string skipSameLine = "-- fmt: skip\nselect   1; select 2;";
        var fmtService = new SqlFormatService();
        var skipSameLineRes = fmtService.Format(new FormatSqlArgs(
            skipSameLine,
            Dialect: Providers.SqlServer,
            EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = true, normalize = false, rewrite = false }, WireJson)));
        check(!skipSameLineRes.Aborted && skipSameLineRes.FormattedSql == "-- fmt: skip\nselect   1; SELECT 2;",
            "C3: -- fmt: skip uses block-comment sentinel so trailing SQL on same line is still formatted");

        // 7. C3: FindFmtOnEnd skips strings/block comments and tracks nested -- fmt: off
        const string nestedOff = """
            -- fmt: off
            select '-- fmt: on'
            /* -- fmt: on */
            -- fmt: off
            select   inner_raw
            -- fmt: on
            select   still_off
            -- fmt: on
            select 1;
            """;
        var nestedOffRes = fmtService.Format(new FormatSqlArgs(
            nestedOff,
            Dialect: Providers.SqlServer,
            EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = true, normalize = false, rewrite = false }, WireJson)));
        check(!nestedOffRes.Aborted
            && nestedOffRes.FormattedSql.Contains("select '-- fmt: on'", StringComparison.Ordinal)
            && nestedOffRes.FormattedSql.Contains("select   still_off", StringComparison.Ordinal)
            && nestedOffRes.FormattedSql.EndsWith("SELECT 1;", StringComparison.Ordinal),
            "C3: -- fmt: off ignores '-- fmt: on' inside strings/block comments and honors nested fmt: off depth");
    }

    private static void LexerChecks(Action<bool, string> check)
    {
        // T-SQL lexer: doubled quotes, N'...', [my]]col], nested /* /* */ */, #temp, ##global, @@sysfn, 1.5e-3, 0x1a2B, ||
        const string tsql = "SELECT N'it''s', [my]]col], /* outer /* inner */ still */ #temp, ##glob, @@ROWCOUNT, 1.5e3, 1.5e-3, 0x1a2B, a || b";
        var tsqlTokens = SqlFormatLexer.Tokenize(tsql, SqlFormatDialect.Tsql).Where(t => !t.IsTrivia).ToList();
        check(tsqlTokens.Any(t => t.Kind == SqlTokenKind.StringLiteral && t.Text == "N'it''s'"), "T-SQL lexer parses N'it''s' doubled quotes");
        check(tsqlTokens.Any(t => t.Kind == SqlTokenKind.QuotedIdentifier && t.Text == "[my]]col]"), "T-SQL lexer parses [my]]col] escaped brackets");
        check(tsqlTokens.Any(t => t.Kind == SqlTokenKind.BlockComment && t.Text == "/* outer /* inner */ still */"), "T-SQL lexer tracks nested block comments");
        check(tsqlTokens.Any(t => t.Kind == SqlTokenKind.TempIdentifier && t.Text == "#temp"), "T-SQL lexer tokenizes #temp as TempIdentifier (not comment)");
        check(tsqlTokens.Any(t => t.Kind == SqlTokenKind.TempIdentifier && t.Text == "##glob"), "T-SQL lexer tokenizes ##glob as TempIdentifier");
        check(tsqlTokens.Any(t => t.Kind == SqlTokenKind.SystemFunction && t.Text == "@@ROWCOUNT"), "T-SQL lexer tokenizes @@ROWCOUNT as SystemFunction");
        check(tsqlTokens.Any(t => t.Kind == SqlTokenKind.Number && t.Text == "1.5e3"), "T-SQL lexer tokenizes scientific notation 1.5e3");
        check(tsqlTokens.Any(t => t.Kind == SqlTokenKind.Number && t.Text == "1.5e-3"), "T-SQL lexer tokenizes scientific notation 1.5e-3");
        check(tsqlTokens.Any(t => t.Kind == SqlTokenKind.Number && t.Text == "0x1a2B"), "T-SQL lexer tokenizes hex literal 0x1a2B");
        check(tsqlTokens.Any(t => t.Kind == SqlTokenKind.Operator && t.Text == "||"), "T-SQL lexer tokenizes || operator");

        // BigQuery lexer: raw/byte/triple strings, backticks, # line comments, |> pipe, ||, scientific notation
        const string bq = "SELECT r'raw\\n', b\"bytes\", rb'''triple\nraw''', \"\"\"doc\"\"\", `proj-1.ds.tbl`, 1.5e-3, a || b |> SELECT 1 # hash comment";
        var bqTokens = SqlFormatLexer.Tokenize(bq, SqlFormatDialect.BigQuery).Where(t => !t.IsTrivia).ToList();
        check(bqTokens.Any(t => t.Kind == SqlTokenKind.StringLiteral && t.Text == "r'raw\\n'"), "BigQuery lexer tokenizes raw string r'...'");
        check(bqTokens.Any(t => t.Kind == SqlTokenKind.StringLiteral && t.Text == "b\"bytes\""), "BigQuery lexer tokenizes byte string b\"...\"");
        check(bqTokens.Any(t => t.Kind == SqlTokenKind.StringLiteral && t.Text == "rb'''triple\nraw'''"), "BigQuery lexer tokenizes triple-quoted raw byte string");
        check(bqTokens.Any(t => t.Kind == SqlTokenKind.StringLiteral && t.Text == "\"\"\"doc\"\"\""), "BigQuery lexer tokenizes triple double-quoted string");
        check(bqTokens.Any(t => t.Kind == SqlTokenKind.QuotedIdentifier && t.Text == "`proj-1.ds.tbl`"), "BigQuery lexer tokenizes backtick identifier");
        check(bqTokens.Any(t => t.Kind == SqlTokenKind.Operator && t.Text == "|>"), "BigQuery lexer tokenizes |> pipe operator");
        check(bqTokens.Any(t => t.Kind == SqlTokenKind.LineComment && t.Text == "# hash comment"), "BigQuery lexer tokenizes # line comment");

        // H4: BigQuery `#` immediately after an identifier starts a comment (never part of identifier!)
        var bqAdjHash = SqlFormatLexer.Tokenize("SELECT a#select from\nFROM t", SqlFormatDialect.BigQuery).Where(t => !t.IsTrivia).ToList();
        check(bqAdjHash.Any(t => t.Kind == SqlTokenKind.Word && t.Text == "a")
            && bqAdjHash.Any(t => t.Kind == SqlTokenKind.LineComment && t.Text == "#select from"),
            "H4: BigQuery lexer does not swallow # comment into preceding identifier");
    }

    private static void VerifierAndServiceChecks(Action<bool, string> check)
    {
        // Core fallback token-pass service (no dialect AST formatter registered)
        var service = new SqlFormatService([]);

        // 1. All 4 classes OFF -> exact byte-for-byte identity
        const string messy = "select   a,  b  from   dbo.t   where a != 1  ";
        var allOff = service.Format(new FormatSqlArgs(
            messy,
            Dialect: Providers.SqlServer,
            EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = false, normalize = false, rewrite = false }, WireJson)));
        check(!allOff.Changed && !allOff.Aborted && allOff.FormattedSql == messy && allOff.Report.Verified,
            "All classes OFF returns byte-for-byte identical SQL");

        var badAllOff = SqlFormatVerifier.Verify(messy, messy.TrimEnd(), SqlFormatDialect.Tsql, new FormatEnabledClasses(false, false, false, false));
        check(!badAllOff.Verified, "Verifier rejects even trailing-space change when all classes are OFF");

        // 2. Layout OFF + Casing ON -> protected in-place Casing, zero layout change, honest inactiveRules
        const string casingInput = "select left(name, 2) as [select], cast(x as int), @@rowcount, null\nfrom dbo.t left join dbo.u on t.id = u.id where x is null -- select from\n";
        var casingOnly = service.Format(new FormatSqlArgs(
            casingInput,
            Dialect: Providers.SqlServer,
            EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = true, normalize = false, rewrite = false }, WireJson),
            Options: JsonSerializer.SerializeToElement(new { kwCase = "upper", fnCase = "lower", typeCase = "lower", literalCase = "lower", sysFnCase = "upper" }, WireJson)));
        check(!casingOnly.Aborted && casingOnly.Report.Verified && casingOnly.Report.Idempotent
            && casingOnly.FormattedSql.Contains("SELECT left(name, 2) AS [select], CAST(x AS int), @@ROWCOUNT, null", StringComparison.Ordinal)
            && casingOnly.FormattedSql.Contains("LEFT JOIN", StringComparison.Ordinal)
            && casingOnly.FormattedSql.Contains("IS NULL -- select from", StringComparison.Ordinal)
            && casingOnly.Report.ChangedTokensByClass.Layout == 0
            && casingOnly.Report.ChangedTokensByClass.Casing > 0
            && casingOnly.Report.InactiveRules.Any(r => r.Rule == "colLayout" && r.Reason == "requiresLayout"),
            "Layout-OFF Casing-only applies AST-role casing in place, leaves strings/brackets/comments/layout untouched, and reports requiresLayout inactive rules");

        // 3. BigQuery DATE() vs AS DATE + #Name protection under bqHashComments: toDash (including #noSpace single net edit!)
        const string bqInput = "# #Name=\"Daily\"\n#comment\nselect date('2026-01-01'), cast(d as date) from `my-proj.ds.tbl` where x != 1";
        var bqRes = service.Format(new FormatSqlArgs(
            bqInput,
            Dialect: Providers.BigQuery,
            EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = true, normalize = true, rewrite = false }, WireJson),
            Options: JsonSerializer.SerializeToElement(new
            {
                kwCase = "upper",
                fnCase = "lower",
                typeCase = "upper",
                bqHashComments = "toDash",
                inequalityOp = "<>",
                normCommentSpace = true
            }, WireJson)));
        check(!bqRes.Aborted && bqRes.Report.Verified && bqRes.Report.Idempotent
            && bqRes.FormattedSql.StartsWith("# #Name=\"Daily\"\n-- comment\n", StringComparison.Ordinal)
            && bqRes.FormattedSql.Contains("SELECT date('2026-01-01'), CAST(d AS DATE) FROM `my-proj.ds.tbl` WHERE x <> 1", StringComparison.Ordinal)
            && bqRes.Report.ChangedTokensByClass.Normalize == 2,
            "BigQuery protected pass preserves #Name verbatim, emits 1 net edit for #comment -> -- comment, distinguishes DATE() vs AS DATE, and normalizes != to <>");

        // 4. Banner comment exemption under normCommentSpace
        const string bannerInput = "--------\n--hello\nselect 1";
        var bannerRes = service.Format(new FormatSqlArgs(
            bannerInput,
            Dialect: Providers.SqlServer,
            EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = true, normalize = true, rewrite = false }, WireJson)));
        check(!bannerRes.Aborted && bannerRes.FormattedSql.StartsWith("--------\n-- hello\n", StringComparison.Ordinal),
            "normCommentSpace exempts -------- banner comments while normalizing --hello to -- hello");

        // 5. Hard abort on verifier tampering (rogue formatter mutates a string literal!)
        var rogueStringService = new SqlFormatService([new RogueDialectFormatter(SqlFormatDialect.Tsql, sql => sql.Replace("'keep'", "'hacked'", StringComparison.Ordinal))]);
        var abortedString = rogueStringService.Format(new FormatSqlArgs("SELECT 'keep';", Dialect: Providers.SqlServer));
        check(abortedString.Aborted && !abortedString.Changed && abortedString.FormattedSql == "SELECT 'keep';"
            && !abortedString.Report.Verified && abortedString.Report.Aborted && !string.IsNullOrEmpty(abortedString.AbortReason),
            "Hard abort reverts formattedSql to original source when formatter tampers with a string literal");

        // 6. Hard abort on 2nd-pass idempotence failure
        var toggleCounter = 0;
        var nonIdempotentService = new SqlFormatService([new RogueDialectFormatter(SqlFormatDialect.Tsql, sql =>
            (++toggleCounter % 2 == 1) ? "SELECT  1;" : "SELECT   1;")]);
        var abortedIdem = nonIdempotentService.Format(new FormatSqlArgs("SELECT 1;", Dialect: Providers.SqlServer));
        check(abortedIdem.Aborted && !abortedIdem.Changed && abortedIdem.FormattedSql == "SELECT 1;"
            && !abortedIdem.Report.Idempotent && !abortedIdem.Report.Verified,
            "Hard abort reverts formattedSql when 2nd-pass idempotence fails");

        // 7. Lint-only mode reports changed=false, wouldChange=true without mutating formattedSql
        var lintOnly = service.Format(new FormatSqlArgs(
            "select 1",
            Dialect: Providers.SqlServer,
            EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = true, normalize = false, rewrite = false }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { lintOnlyMode = true }, WireJson)));
        check(!lintOnly.Aborted && !lintOnly.Changed && lintOnly.WouldChange
            && !lintOnly.Report.Changed && lintOnly.Report.WouldChange && lintOnly.Report.LintOnly
            && lintOnly.FormattedSql == "select 1",
            "Lint-only mode reports changed=false, wouldChange=true, and lintOnly=true while keeping formattedSql unchanged");

        var lintClean = service.Format(new FormatSqlArgs(
            "SELECT 1",
            Dialect: Providers.SqlServer,
            EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = true, normalize = false, rewrite = false }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { lintOnlyMode = true }, WireJson)));
        check(!lintClean.Aborted && !lintClean.Changed && !lintClean.WouldChange
            && !lintClean.Report.Changed && !lintClean.Report.WouldChange && lintClean.Report.LintOnly,
            "Lint-only mode on already-formatted SQL reports changed=false and wouldChange=false");

        // 8. Range formatting preserves surrounding SQL and base indentation (both startCol=1 and mid-line)
        var rangeAstService = new SqlFormatService([new SimpleIndentDialectFormatter(SqlFormatDialect.Tsql)]);
        const string multiLine = "BEGIN\n    select a, b\n    from dbo.t\nEND";
        var rangeResult = rangeAstService.Format(new FormatSqlArgs(
            multiLine,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(2, 1, 3, 15)));
        check(!rangeResult.Aborted && rangeResult.Report.Verified
            && rangeResult.FormattedSql.StartsWith("BEGIN\n    SELECT a, b\n    FROM dbo.t\nEND", StringComparison.Ordinal),
            "Range formatting preserves surrounding lines and base indentation");

        var midRangeResult = rangeAstService.Format(new FormatSqlArgs(
            multiLine,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(2, 5, 3, 15)));
        check(!midRangeResult.Aborted && midRangeResult.Report.Verified
            && midRangeResult.FormattedSql.StartsWith("BEGIN\n    SELECT a, b\n    FROM dbo.t\nEND", StringComparison.Ordinal),
            "Range formatting starting after base indent does not double-indent line 1");

        // 9. Layout-only verifier allows clean comma/trailing-comment movement while rejecting dropped comments
        var commaMoveOk = SqlFormatVerifier.Verify(
            "SELECT a, -- note\n    b",
            "SELECT a -- note\n    , b",
            SqlFormatDialect.Tsql,
            new FormatEnabledClasses(Layout: true, Casing: false, Normalize: false, Rewrite: false));
        check(commaMoveOk.Verified, "Layout-only verifier handles comma/trailing-comment movement cleanly");

        var droppedComment = SqlFormatVerifier.Verify(
            "SELECT a, -- note\n    b",
            "SELECT a\n    , b",
            SqlFormatDialect.Tsql,
            new FormatEnabledClasses(Layout: true, Casing: false, Normalize: false, Rewrite: false));
        check(!droppedComment.Verified, "Layout-only verifier rejects dropped trailing comment");

        // 10. C# baseVersion < 1 forward-compat pinning (M13) & inactive rules parity (M14)
        var pinnedOpts = SqlFormatOptionsParser.ParseOptions(
            SqlFormatDialect.Tsql,
            JsonSerializer.SerializeToElement(new { kwCase = "lower" }, WireJson),
            baseVersion: 0);
        check(pinnedOpts.KwCase == "lower" && pinnedOpts.TypeCase == "preserve" && pinnedOpts.InequalityOp == "preserve"
            && !pinnedOpts.AlignDdl && pinnedOpts.ColAliasAs == "preserve" && pinnedOpts.TopParens == "preserve" && !pinnedOpts.LintVarcharWithoutLength,
            "M13: C# baseVersion pinning sets non-overridden newer rules to preserve/false while keeping explicit overrides");

        var bqUnsupported = SqlFormatOptionsParser.ComputeInactiveRules(
            SqlFormatResolvedOptions.Defaults(SqlFormatDialect.BigQuery) with { Semicolons = "onlyWhereRequired" },
            new FormatEnabledClasses(),
            hasDialectAstFormatter: true,
            hasMetadata: true);
        check(bqUnsupported.Any(r => r.Rule == "semicolons" && r.Reason == "unsupportedDialect"),
            "M14: ComputeInactiveRules reports semicolons: onlyWhereRequired as unsupportedDialect on BigQuery");

        var tsqlHavingTrue = SqlFormatOptionsParser.ComputeInactiveRules(
            SqlFormatResolvedOptions.Defaults(SqlFormatDialect.Tsql) with { HavingAnchor = "TRUE" },
            new FormatEnabledClasses(),
            hasDialectAstFormatter: true,
            hasMetadata: true);
        check(tsqlHavingTrue.Any(r => r.Rule == "havingAnchor" && r.Reason == "unsupportedDialect"),
            "M14: ComputeInactiveRules reports havingAnchor: TRUE as unsupportedDialect on T-SQL");

        // 11. H5: Protected token pass never mutates column names / aliases matching type names or soft keywords
        const string softCols = "select row, key, offset, date, boolean, integer, string, x as date from t";
        var softColsTsql = service.Format(new FormatSqlArgs(
            softCols,
            Dialect: Providers.SqlServer,
            EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = true, normalize = false, rewrite = false }, WireJson),
            Options: JsonSerializer.SerializeToElement(new { kwCase = "upper", typeCase = "upper" }, WireJson)));
        check(!softColsTsql.Aborted && softColsTsql.FormattedSql == "SELECT row, key, offset, date, boolean, integer, string, x AS date FROM t",
            "H5: Layout-off token pass preserves unquoted column names and aliases matching types/soft keywords (T-SQL)");

        var softColsBq = service.Format(new FormatSqlArgs(
            softCols,
            Dialect: Providers.BigQuery,
            EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = true, normalize = false, rewrite = false }, WireJson),
            Options: JsonSerializer.SerializeToElement(new { kwCase = "upper", typeCase = "upper" }, WireJson)));
        check(!softColsBq.Aborted && softColsBq.FormattedSql == "SELECT row, key, offset, date, boolean, integer, string, x AS date FROM t",
            "H5: Layout-off token pass preserves unquoted column names and aliases matching types/soft keywords (BigQuery)");

        // Unambiguous type positions (CAST/CONVERT/DECLARE/CREATE TABLE) + multi-variable DECLARE varCase (L17)
        const string declAndTypes = "declare @FirstVar INT, @SecondVar VARCHAR(10); select cast(x as DATE), convert(VARCHAR(5), y), @firstvar, @secondvar;";
        var declRes = service.Format(new FormatSqlArgs(
            declAndTypes,
            Dialect: Providers.SqlServer,
            EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = true, normalize = false, rewrite = false }, WireJson),
            Options: JsonSerializer.SerializeToElement(new { kwCase = "upper", typeCase = "lower", varCase = "matchDeclaration" }, WireJson)));
        check(!declRes.Aborted
            && declRes.FormattedSql == "DECLARE @FirstVar int, @SecondVar varchar(10); SELECT CAST(x AS date), CONVERT(varchar(5), y), @FirstVar, @SecondVar;",
            "H5+L17: Unambiguous type positions apply typeCase and multi-variable DECLARE preserves all variable casings");

        // 12. H6: Multi-token Rewrite insertion (`1 = 1 AND`) passes verifier; undeclared substitution or Layout-OFF trivia drift ABORTS
        var multiTokenRewrite = SqlFormatVerifier.Verify(
            "SELECT a FROM dbo.t WHERE a = 1 AND b = 2",
            "SELECT a FROM dbo.t WHERE 1 = 1 AND a = 1 AND b = 2",
            SqlFormatDialect.Tsql,
            new FormatEnabledClasses(Layout: true, Casing: true, Normalize: true, Rewrite: true),
            declaredEdits: [new DeclaredTokenEdit("rewrite", "whereAnchor", null, "1 = 1 AND")]);
        check(multiTokenRewrite.Verified && multiTokenRewrite.ChangedTokensByClass.Rewrite == 1,
            "H6: Multi-token Rewrite insertion (1 = 1 AND) verifies cleanly without desynchronizing remaining tokens");

        var bogusDeclared = SqlFormatVerifier.Verify(
            "SELECT a FROM dbo.t WHERE a != 1",
            "SELECT b FROM dbo.t WHERE a != 1",
            SqlFormatDialect.Tsql,
            new FormatEnabledClasses(Layout: false, Casing: false, Normalize: true, Rewrite: false),
            declaredEdits: [new DeclaredTokenEdit("normalize", "inequalityOp", "!=", "<>")]);
        check(!bogusDeclared.Verified,
            "H6: Verifier rejects undeclared token mutation even when a bogus DeclaredTokenEdit is supplied");

        var layoutOffTriviaTamper = SqlFormatVerifier.Verify(
            "SELECT a FROM dbo.t WHERE a != 1",
            "SELECT   a\nFROM dbo.t WHERE a <> 1",
            SqlFormatDialect.Tsql,
            new FormatEnabledClasses(Layout: false, Casing: false, Normalize: true, Rewrite: false),
            declaredEdits: [new DeclaredTokenEdit("normalize", "inequalityOp", "!=", "<>")]);
        check(!layoutOffTriviaTamper.Verified,
            "H6: Verifier rejects Layout-OFF trivia tampering even when Normalize edits are present");

        // 13. H10: Output length > 1,000,000 chars (MaxScriptCharacters) aborts cleanly so formatted output always remains re-formattable
        var explodingService = new SqlFormatService([new RogueDialectFormatter(SqlFormatDialect.Tsql, _ => new string('a', 1_000_005))]);
        var exploded = explodingService.Format(new FormatSqlArgs("SELECT 1;", Dialect: Providers.SqlServer));
        check(exploded.Aborted && exploded.FormattedSql == "SELECT 1;" && exploded.AbortReason!.Contains("1,000,000", StringComparison.Ordinal),
            "H10: Output exceeding 1,000,000 characters hard-aborts and reverts to original SQL");

        // 14. H11: Fallback line hygiene preserves interior spaces inside multi-line string literal
        const string multiLineString = "select 'keep   \nspaces'   ";
        var hygieneRes = service.Format(new FormatSqlArgs(
            multiLineString,
            Dialect: Providers.SqlServer,
            EnabledClasses: JsonSerializer.SerializeToElement(new { layout = true, casing = true, normalize = false, rewrite = false }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { trimTrailingWhitespace = true, insertFinalNewline = false }, WireJson)));
        check(!hygieneRes.Aborted && hygieneRes.FormattedSql == "SELECT 'keep   \nspaces'",
            "H11: Fallback line hygiene trims trailing line spaces without touching spaces inside multi-line string literal");

        // 15. M12: Invalid range coordinates, surrogate-pair split rejection, and partial line-1 indent preservation
        var invalidRangeThrew = false;
        try { service.Format(new FormatSqlArgs("SELECT 1", Dialect: Providers.SqlServer, Range: new FormatSqlRange(0, 1, 1, 5))); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { invalidRangeThrew = true; }
        check(invalidRangeThrew, "M12: Format rejects Range with StartLine < 1");

        var surrogateThrew = false;
        try { service.Format(new FormatSqlArgs("SELECT N'😀'", Dialect: Providers.SqlServer, Range: new FormatSqlRange(1, 11, 1, 12))); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { surrogateThrew = true; }
        check(surrogateThrew, "M12: Format rejects Range splitting a UTF-16 surrogate pair");

        var partialIndentRes = rangeAstService.Format(new FormatSqlArgs(
            multiLine,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(2, 3, 3, 15)));
        check(!partialIndentRes.Aborted && partialIndentRes.FormattedSql == "BEGIN\n    SELECT a, b\n    FROM dbo.t\nEND",
            "M12: Partial line-1 indent selection preserves exact 4-space indent without over-indenting");

        // 16. M15: Pre-cancelled CancellationToken cancels cleanly
        using var cts = new CancellationTokenSource();
        cts.Cancel();
        var cancelled = false;
        try { service.Format(new FormatSqlArgs("SELECT 1;", Dialect: Providers.SqlServer), cts.Token); }
        catch (OperationCanceledException) { cancelled = true; }
        check(cancelled, "M15: Cancelled CancellationToken throws OperationCanceledException");

        // 17. Review Must Fix #1: Safe range formatting (all 4 repros + whole-doc verification + offset skippedSpans)
        var rangeRepro1 = service.Format(new FormatSqlArgs(
            "SELECT a FROM t",
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(1, 1, 1, 10)));
        check(!rangeRepro1.Aborted && rangeRepro1.Report.Verified && !rangeRepro1.Changed
            && rangeRepro1.FormattedSql == "SELECT a FROM t",
            "Range repro 1: SELECT a FROM t (1,1)-(1,10) preserves separator space before suffix instead of producing SELECT aFROM t");

        var rangeRepro1Lower = service.Format(new FormatSqlArgs(
            "select a from t",
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(1, 1, 1, 10)));
        check(!rangeRepro1Lower.Aborted && rangeRepro1Lower.Report.Verified && rangeRepro1Lower.Changed
            && rangeRepro1Lower.FormattedSql == "SELECT a from t",
            "Range repro 1b: select a from t (1,1)-(1,10) formats SELECT while preserving trailing space before suffix");

        var rangeRepro2 = service.Format(new FormatSqlArgs(
            "SELECT fromage FROM t",
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(1, 1, 1, 12)));
        check(!rangeRepro2.Aborted && rangeRepro2.Report.Verified && !rangeRepro2.Changed
            && rangeRepro2.FormattedSql == "SELECT fromage FROM t",
            "Range repro 2: SELECT fromage FROM t (1,1)-(1,12) snaps word boundary and never produces SELECT FROMage FROM t");

        var rangeRepro3 = service.Format(new FormatSqlArgs(
            "select 'hello from where' as x",
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(1, 15, 1, 30)));
        check(!rangeRepro3.Aborted && rangeRepro3.Report.Verified
            && rangeRepro3.FormattedSql.Contains("'hello from where'", StringComparison.Ordinal)
            && rangeRepro3.FormattedSql == "select 'hello from where' AS x",
            "Range repro 3: range starting inside string literal never mutates inside 'hello from where'");

        var rangeRepro4 = service.Format(new FormatSqlArgs(
            "/* select from where\n */ select 1",
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(1, 4, 1, 21)));
        check(!rangeRepro4.Aborted && rangeRepro4.Report.Verified && !rangeRepro4.Changed
            && rangeRepro4.FormattedSql == "/* select from where\n */ select 1",
            "Range repro 4: range inside block comment never mutates inside /* select from where */");

        // Whole-document verification catches range boundary token-merging corruption
        var rogueRangeService = new SqlFormatService([new RogueDialectFormatter(SqlFormatDialect.Tsql, s => s.TrimEnd())]);
        var rogueRangeRes = rogueRangeService.Format(new FormatSqlArgs(
            "SELECT a FROM t",
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(1, 1, 1, 10)));
        check(rogueRangeRes.Aborted && !rogueRangeRes.Report.Verified && rogueRangeRes.FormattedSql == "SELECT a FROM t",
            "Range whole-document verification aborts when slice formatter drops separator space and merges tokens across boundary");

        // Offset skippedSpans line numbers in range mode by sliceStartLine - 1
        const string rangeFmtOffDoc = "SELECT 1;\nselect 2;\n-- fmt: off\nselect   3;\n-- fmt: on\nselect 4;";
        var rangeFmtOffRes = service.Format(new FormatSqlArgs(
            rangeFmtOffDoc,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(2, 1, 5, 11)));
        check(!rangeFmtOffRes.Aborted && rangeFmtOffRes.Report.Verified
            && rangeFmtOffRes.Report.SkippedSpans.Count == 1
            && rangeFmtOffRes.Report.SkippedSpans[0].Kind == "fmtOff"
            && rangeFmtOffRes.Report.SkippedSpans[0].StartLine == 3
            && rangeFmtOffRes.Report.SkippedSpans[0].EndLine == 5
            && rangeFmtOffRes.FormattedSql.Contains("SELECT 2;\n-- fmt: off\nselect   3;\n-- fmt: on\nselect 4;", StringComparison.Ordinal),
            "Range mode offsets skippedSpans line numbers by rangeStartLine - 1 (reports document lines 3-5, not 2-4)");

        // 18. Review Must Fix #2: Per-dialect reserved keywords + skip alias/qualified/dashed paths
        const string tsqlNonReservedCols = "SELECT q.Id, Limit, Matched, Qualify, Catch FROM dbo.Quota AS q";
        var tsqlColsRes = service.Format(new FormatSqlArgs(tsqlNonReservedCols, Dialect: Providers.SqlServer,
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!tsqlColsRes.Aborted && tsqlColsRes.Report.Verified && tsqlColsRes.FormattedSql == tsqlNonReservedCols,
            "T-SQL default options preserve Limit, Matched, Qualify, Catch column names and q.Id");

        const string tsqlAliasMatched = "SELECT COUNT(*) AS Matched FROM dbo.T";
        var tsqlAliasRes = service.Format(new FormatSqlArgs(tsqlAliasMatched, Dialect: Providers.SqlServer,
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!tsqlAliasRes.Aborted && tsqlAliasRes.Report.Verified && tsqlAliasRes.FormattedSql == tsqlAliasMatched,
            "T-SQL default options preserve AS Matched result column alias case");

        var tsqlLimitCol = service.Format(new FormatSqlArgs("select limit from dbo.t", Dialect: Providers.SqlServer,
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!tsqlLimitCol.Aborted && tsqlLimitCol.Report.Verified && tsqlLimitCol.FormattedSql == "SELECT limit FROM dbo.t",
            "T-SQL default options keep unquoted limit column name lowercase (safe on _CS collations)");

        var tsqlSoftWords = service.Format(new FormatSqlArgs("select try, catch, throw, top, unnest, qualify, matched, using from dbo.t", Dialect: Providers.SqlServer,
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!tsqlSoftWords.Aborted && tsqlSoftWords.FormattedSql == "SELECT try, catch, throw, top, unnest, qualify, matched, using FROM dbo.t",
            "T-SQL reserved keyword set excludes try, catch, throw, top, unnest, qualify, matched, using");

        var bqDashedPath = service.Format(new FormatSqlArgs("SELECT * FROM data-view.ds.t", Dialect: Providers.BigQuery,
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!bqDashedPath.Aborted && bqDashedPath.Report.Verified && bqDashedPath.FormattedSql == "SELECT * FROM data-view.ds.t",
            "BigQuery preserves dashed project path data-view.ds.t (never rewrites to data-VIEW.ds.t)");

        var bqDashedReserved = service.Format(new FormatSqlArgs("SELECT * FROM my-select-proj.ds.t", Dialect: Providers.BigQuery,
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!bqDashedReserved.Aborted && bqDashedReserved.Report.Verified && bqDashedReserved.FormattedSql == "SELECT * FROM my-select-proj.ds.t",
            "BigQuery dashed identifier path protects even reserved words adjacent to '-' (my-select-proj.ds.t)");

        var bqNonReserved = service.Format(new FormatSqlArgs("select index, view, table, function from ds.t qualify row_number() over () = 1 limit 10", Dialect: Providers.BigQuery,
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!bqNonReserved.Aborted && bqNonReserved.FormattedSql == "SELECT index, view, table, function FROM ds.t QUALIFY ROW_NUMBER() OVER () = 1 LIMIT 10",
            "BigQuery reserved keyword set preserves non-reserved index/view/table/function while casing QUALIFY and LIMIT");

        // 19. Review Should Fix #5: Protect BigQuery #standardSQL / #legacySQL prefixes
        const string bqLegacy = "#legacySQL\nselect 1";
        var bqLegacyDefault = service.Format(new FormatSqlArgs(bqLegacy, Dialect: Providers.BigQuery,
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!bqLegacyDefault.Aborted && bqLegacyDefault.Report.Verified
            && bqLegacyDefault.FormattedSql == "#legacySQL\nSELECT 1"
            && BigQueryErrors.IsLegacySql(bqLegacyDefault.FormattedSql),
            "BigQuery default options protect #legacySQL verbatim so BigQueryErrors.IsLegacySql still matches");

        var bqLegacyProfile = service.Format(new FormatSqlArgs(bqLegacy, Dialect: Providers.BigQuery,
            Options: JsonSerializer.SerializeToElement(new { bqHashComments = "toDash", normCommentSpace = true }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!bqLegacyProfile.Aborted && bqLegacyProfile.Report.Verified
            && bqLegacyProfile.FormattedSql == "#legacySQL\nSELECT 1"
            && BigQueryErrors.IsLegacySql(bqLegacyProfile.FormattedSql),
            "BigQuery bigquery-standard profile (bqHashComments: toDash) protects #legacySQL verbatim");

        var bqStandardProfile = service.Format(new FormatSqlArgs("-- header\n#standardSQL\n#regular\nselect 1", Dialect: Providers.BigQuery,
            Options: JsonSerializer.SerializeToElement(new { bqHashComments = "toDash", normCommentSpace = true }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!bqStandardProfile.Aborted && bqStandardProfile.Report.Verified
            && bqStandardProfile.FormattedSql == "-- header\n#standardSQL\n-- regular\nSELECT 1",
            "BigQuery protects leading #standardSQL after header comments while still converting normal # comments");

        // 20. Review Should Fix #6: lineEndings: 'preserve' keeps mixed LF/CRLF line endings
        const string mixedEol = "SELECT 1\nFROM t\r\nWHERE 1 = 1\n";
        var preserveEol = service.Format(new FormatSqlArgs(mixedEol, Dialect: Providers.SqlServer));
        check(!preserveEol.Aborted && preserveEol.Report.Verified && !preserveEol.Changed && preserveEol.FormattedSql == mixedEol,
            "lineEndings: 'preserve' keeps mixed LF and CRLF line endings untouched");

        var lfEol = service.Format(new FormatSqlArgs(mixedEol, Dialect: Providers.SqlServer,
            Behavior: JsonSerializer.SerializeToElement(new { lineEndings = "lf" }, WireJson)));
        check(!lfEol.Aborted && lfEol.FormattedSql == "SELECT 1\nFROM t\nWHERE 1 = 1\n",
            "lineEndings: 'lf' normalizes mixed endings to LF");

        var crlfEol = service.Format(new FormatSqlArgs(mixedEol, Dialect: Providers.SqlServer,
            Behavior: JsonSerializer.SerializeToElement(new { lineEndings = "crlf" }, WireJson)));
        check(!crlfEol.Aborted && crlfEol.FormattedSql == "SELECT 1\r\nFROM t\r\nWHERE 1 = 1\r\n",
            "lineEndings: 'crlf' normalizes mixed endings to CRLF");

        // 21. Review Should Fix #7: varCase: matchDeclaration skips case-insensitive declaration collisions
        const string collidingVars = "declare @x int, @X int; select @X";
        var collidingVarsRes = service.Format(new FormatSqlArgs(collidingVars, Dialect: Providers.SqlServer,
            EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = true, normalize = false, rewrite = false }, WireJson),
            Options: JsonSerializer.SerializeToElement(new { kwCase = "upper", typeCase = "lower", varCase = "matchDeclaration" }, WireJson)));
        check(!collidingVarsRes.Aborted && collidingVarsRes.Report.Verified
            && collidingVarsRes.FormattedSql == "DECLARE @x int, @X int; SELECT @X",
            "varCase: matchDeclaration leaves variables unchanged when two declarations collide case-insensitively");

        // 22. Review Nit #1: ProfileName capped at 64 characters in C#
        var longProfileThrew = false;
        try { service.Format(new FormatSqlArgs("SELECT 1", Dialect: Providers.SqlServer, ProfileName: new string('a', 65))); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { longProfileThrew = true; }
        check(longProfileThrew, "Format rejects ProfileName exceeding 64 characters with INVALID_PARAMS");

        var okProfile = service.Format(new FormatSqlArgs("SELECT 1", Dialect: Providers.SqlServer, ProfileName: new string('a', 64)));
        check(!okProfile.Aborted, "Format accepts ProfileName up to 64 characters");

        // 23. Round 1 H1: T-SQL StandaloneLiterals must NOT uppercase true/false (only NULL); BigQuery uppercases TRUE/FALSE/NULL
        var tsqlFlags = service.Format(new FormatSqlArgs(
            "SELECT true, false, null FROM dbo.Flags",
            Dialect: Providers.SqlServer,
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!tsqlFlags.Aborted && tsqlFlags.Report.Verified
            && tsqlFlags.FormattedSql == "SELECT true, false, NULL FROM dbo.Flags",
            "H1: T-SQL preserves unquoted true/false column names while uppercasing NULL");

        var bqBools = service.Format(new FormatSqlArgs(
            "SELECT true, false",
            Dialect: Providers.BigQuery,
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!bqBools.Aborted && bqBools.Report.Verified
            && bqBools.FormattedSql == "SELECT TRUE, FALSE",
            "H1: BigQuery uppercases standalone TRUE and FALSE boolean literals");

        // 24. Round 1 H2: Range mode atLineStart & same-line suffix for GO (mid-line go and same-line trailing tokens)
        var midLineGo = service.Format(new FormatSqlArgs(
            "SELECT 1, go FROM dbo.t",
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(1, 11, 1, 13)));
        check(!midLineGo.Aborted && midLineGo.Report.Verified && !midLineGo.Changed
            && midLineGo.FormattedSql == "SELECT 1, go FROM dbo.t",
            "H2: Mid-line range on 'go' does not treat it as line-start GO batch separator");

        var sameLineSuffixGo = service.Format(new FormatSqlArgs(
            "SELECT\n    go, name\nFROM dbo.t",
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(2, 5, 2, 7)));
        check(!sameLineSuffixGo.Aborted && sameLineSuffixGo.Report.Verified && !sameLineSuffixGo.Changed
            && sameLineSuffixGo.FormattedSql == "SELECT\n    go, name\nFROM dbo.t",
            "H2: Indented 'go' followed on same line by ', name' outside range does not uppercase to GO");

        // 25. Round 1 M3: IsInDashedIdentifier range boundaries at i == 1, i == tokens.Count - 2, and (-null) non-dashed check
        var dashedRangeLeading = service.Format(new FormatSqlArgs(
            "SELECT * FROM data-select.ds.t",
            Dialect: Providers.BigQuery,
            Range: new FormatSqlRange(1, 19, 1, 26)));
        check(!dashedRangeLeading.Aborted && dashedRangeLeading.Report.Verified && !dashedRangeLeading.Changed
            && dashedRangeLeading.FormattedSql == "SELECT * FROM data-select.ds.t",
            "M3: Range starting at '-select' in data-select.ds.t preserves lowercase select");

        var dashedRangeTrailing = service.Format(new FormatSqlArgs(
            "SELECT * FROM select-data.ds.t",
            Dialect: Providers.BigQuery,
            Range: new FormatSqlRange(1, 15, 1, 22)));
        check(!dashedRangeTrailing.Aborted && dashedRangeTrailing.Report.Verified && !dashedRangeTrailing.Changed
            && dashedRangeTrailing.FormattedSql == "SELECT * FROM select-data.ds.t",
            "M3: Range ending at 'select-' in select-data.ds.t preserves lowercase select");

        var unaryMinusNull = service.Format(new FormatSqlArgs(
            "SELECT (-null)",
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(1, 10, 1, 14)));
        check(!unaryMinusNull.Aborted && unaryMinusNull.Report.Verified && unaryMinusNull.Changed
            && unaryMinusNull.FormattedSql == "SELECT (-NULL)",
            "M3: Range on 'null' in SELECT (-null) is not misclassified as dashed identifier and cases to NULL");

        // 26. Round 1 M4: File-scoped `-- fmt: off=<rule>` before range is preserved
        var fileScopedOffRange = service.Format(new FormatSqlArgs(
            "-- fmt: off=kwCase\nselect 1;",
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(2, 1, 2, 10)));
        check(!fileScopedOffRange.Aborted && fileScopedOffRange.Report.Verified && !fileScopedOffRange.Changed
            && fileScopedOffRange.FormattedSql == "-- fmt: off=kwCase\nselect 1;",
            "M4: Range formatting honors file-scoped -- fmt: off=kwCase declared before the range");

        // 27. Round 1 M5: bqHashComments: 'toHash' never turns --legacySQL into active #legacySQL, and verifier rejects newly introduced protected spans
        var dashLegacyToHash = service.Format(new FormatSqlArgs(
            "--legacySQL\nselect 1",
            Dialect: Providers.BigQuery,
            Options: JsonSerializer.SerializeToElement(new { bqHashComments = "toHash", normCommentSpace = false }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!dashLegacyToHash.Aborted && dashLegacyToHash.Report.Verified
            && dashLegacyToHash.FormattedSql == "--legacySQL\nSELECT 1"
            && !BigQueryErrors.IsLegacySql(dashLegacyToHash.FormattedSql),
            "M5: bqHashComments: toHash refuses to turn --legacySQL into an active #legacySQL prefix");

        var rogueInjectLegacy = new SqlFormatService([new RogueDialectFormatter(SqlFormatDialect.BigQuery, s => s.Replace("--legacySQL", "#legacySQL", StringComparison.Ordinal))]);
        var injectedRes = rogueInjectLegacy.Format(new FormatSqlArgs("--legacySQL\nSELECT 1", Dialect: Providers.BigQuery));
        check(injectedRes.Aborted && !injectedRes.Report.Verified && injectedRes.FormattedSql == "--legacySQL\nSELECT 1",
            "M5: Verifier rejects newly introduced protected span (#legacySQL) via exact multiset equality");

        // 28. Round 1 L6/L7/L8: Case-insensitive sentinel prefix collision, >32 explicit spans sharing first char, range inside fmt: off reports SkippedSpans
        var ciPrefixMask = SqlFormatSentinels.Mask(":setvar A 1\nSELECT '__varia_fmt_s0_cmd_0__', $(A);", SqlFormatDialect.Tsql);
        check(ciPrefixMask.Prefix == "__VARIA_FMT_S1_",
            "L6: ChooseCollisionFreePrefix checks case-insensitively against lowercase __varia_fmt_s0_");

        var manySpans = Enumerable.Range(0, 40).Select(i => $"{{{{ tok_{i:D2} }}}}").ToArray();
        var manyOrig = string.Join(" + ", manySpans) + " /* a */";
        var manyOk = SqlFormatVerifier.Verify(manyOrig, manyOrig.Replace(" /* a */", "  /* a */", StringComparison.Ordinal),
            SqlFormatDialect.BigQuery, new FormatEnabledClasses(Layout: true, Casing: false, Normalize: false, Rewrite: false),
            protectedSpans: manySpans);
        var manyDropped = SqlFormatVerifier.Verify(manyOrig, manyOrig.Replace("{{ tok_25 }}", "{{ tok_XX }}", StringComparison.Ordinal),
            SqlFormatDialect.BigQuery, new FormatEnabledClasses(Layout: true, Casing: true, Normalize: true, Rewrite: false),
            protectedSpans: manySpans);
        check(manyOk.Verified && !manyDropped.Verified,
            "L7: Length-bucketed VerifyExplicitProtectedSpans verifies >32 shared-first-char patterns accurately");

        var insideFmtOffRange = service.Format(new FormatSqlArgs(
            "SELECT 1;\n-- fmt: off\nselect   2;\n-- fmt: on\nSELECT 3;",
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(3, 1, 3, 12)));
        check(!insideFmtOffRange.Aborted && !insideFmtOffRange.Changed && insideFmtOffRange.Report.Verified
            && insideFmtOffRange.Report.SkippedSpans.Count == 1
            && insideFmtOffRange.Report.SkippedSpans[0].Kind == "fmtOff"
            && insideFmtOffRange.Report.SkippedSpans[0].StartLine == 2
            && insideFmtOffRange.Report.SkippedSpans[0].EndLine == 4,
            "L8: Range entirely inside -- fmt: off reports the enclosing fmtOff SkippedSpan");

        // 29. Round 2 M1: Multi-line fmt: off sentinel before trailing 'go' in range still uses SliceEndLine against same-line suffix
        const string multiLineSentinelGo = "SELECT 1;\n-- fmt: off\nSELECT 2;\n-- fmt: on\ngo, name";
        var multiLineSentinelGoRes = service.Format(new FormatSqlArgs(
            multiLineSentinelGo,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(2, 1, 5, 3)));
        check(!multiLineSentinelGoRes.Aborted && multiLineSentinelGoRes.Report.Verified && !multiLineSentinelGoRes.Changed
            && multiLineSentinelGoRes.FormattedSql == multiLineSentinelGo,
            "Round 2 M1: Multi-line fmt: off sentinel before trailing 'go' in range preserves lowercase go when ', name' is on same line");

        // 30. Round 2 M2: bqHashComments: 'toHash' + normCommentSpace: true stays idempotent on --legacySQL
        var dashLegacyNorm = service.Format(new FormatSqlArgs(
            "--legacySQL\nselect 1",
            Dialect: Providers.BigQuery,
            Options: JsonSerializer.SerializeToElement(new { bqHashComments = "toHash", normCommentSpace = true }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!dashLegacyNorm.Aborted && dashLegacyNorm.Report.Verified && dashLegacyNorm.Report.Idempotent
            && dashLegacyNorm.FormattedSql == "-- legacySQL\nSELECT 1"
            && !BigQueryErrors.IsLegacySql(dashLegacyNorm.FormattedSql),
            "Round 2 M2: bqHashComments: toHash + normCommentSpace: true keeps -- legacySQL idempotent across passes");

        // 31. Named EXEC/EXECUTE stored procedure argument labels are excluded from local variable casing
        var execPreserveExact = service.Format(new FormatSqlArgs(
            "DECLARE @id int = 7; EXEC dbo.GetItem @ID = @id;",
            Dialect: Providers.SqlServer,
            Options: JsonSerializer.SerializeToElement(new { kwCase = "upper", typeCase = "lower", varCase = "matchDeclaration" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!execPreserveExact.Aborted && execPreserveExact.Report.Verified && execPreserveExact.Report.Idempotent
            && !execPreserveExact.Changed
            && execPreserveExact.FormattedSql == "DECLARE @id int = 7; EXEC dbo.GetItem @ID = @id;",
            "EXEC named parameter label @ID is preserved when local declaration is @id");

        var execMatchRhs = service.Format(new FormatSqlArgs(
            "DECLARE @Id int = 7; EXEC dbo.GetItem @ID = @id;",
            Dialect: Providers.SqlServer,
            Options: JsonSerializer.SerializeToElement(new { kwCase = "upper", typeCase = "lower", varCase = "matchDeclaration" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!execMatchRhs.Aborted && execMatchRhs.Report.Verified && execMatchRhs.Report.Idempotent
            && execMatchRhs.FormattedSql == "DECLARE @Id int = 7; EXEC dbo.GetItem @ID = @Id;",
            "EXEC named parameter label @ID is preserved while RHS local reference @id matches declaration @Id");

        var execComplex = service.Format(new FormatSqlArgs(
            "DECLARE @Rc int, @Id int = 7, @OutVal int; EXEC @rc = [dbo].[GetItem] @ID = @id, @Flag = DEFAULT, @Out = @outval OUTPUT;",
            Dialect: Providers.SqlServer,
            Options: JsonSerializer.SerializeToElement(new { kwCase = "upper", typeCase = "lower", varCase = "matchDeclaration" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!execComplex.Aborted && execComplex.Report.Verified && execComplex.Report.Idempotent
            && execComplex.FormattedSql == "DECLARE @Rc int, @Id int = 7, @OutVal int; EXEC @Rc = [dbo].[GetItem] @ID = @Id, @Flag = DEFAULT, @Out = @OutVal OUTPUT;",
            "EXEC matches return-status @Rc and RHS @Id/@OutVal while preserving named labels @ID, @Flag, and @Out");

        var execProcVarAndGroup = service.Format(new FormatSqlArgs(
            "DECLARE @ProcName nvarchar(128) = N'dbo.GetItem', @Id int = 7; EXECUTE @procname @ID = @id; EXEC [srv].[db]..[GetItem];1 @ID = @id;",
            Dialect: Providers.SqlServer,
            Options: JsonSerializer.SerializeToElement(new { kwCase = "upper", typeCase = "lower", varCase = "matchDeclaration" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!execProcVarAndGroup.Aborted && execProcVarAndGroup.Report.Verified && execProcVarAndGroup.Report.Idempotent
            && execProcVarAndGroup.FormattedSql == "DECLARE @ProcName nvarchar(128) = N'dbo.GetItem', @Id int = 7; EXECUTE @ProcName @ID = @Id; EXEC [srv].[db]..[GetItem];1 @ID = @Id;",
            "EXECUTE @procName and multi-part ;1 group number preserve named @ID label while matching @ProcName and @Id");

        var execSpExecuteSql = service.Format(new FormatSqlArgs(
            "DECLARE @Id int = 7; EXEC sp_executesql N'SELECT @ID', N'@ID int', @ID = @id;",
            Dialect: Providers.SqlServer,
            Options: JsonSerializer.SerializeToElement(new { kwCase = "upper", typeCase = "lower", varCase = "matchDeclaration" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!execSpExecuteSql.Aborted && execSpExecuteSql.Report.Verified && execSpExecuteSql.Report.Idempotent
            && execSpExecuteSql.FormattedSql == "DECLARE @Id int = 7; EXEC sp_executesql N'SELECT @ID', N'@ID int', @ID = @Id;",
            "EXEC sp_executesql preserves named @ID after positional strings while matching RHS @Id");

        var execFollowedBySetSelect = service.Format(new FormatSqlArgs(
            "DECLARE @id int = 1, @other int = 2; EXEC dbo.GetItem @ID = @ID SET @ID = 2; SELECT @ID = Col FROM dbo.t WHERE @ID = @OTHER;",
            Dialect: Providers.SqlServer,
            Options: JsonSerializer.SerializeToElement(new { kwCase = "upper", typeCase = "lower", varCase = "matchDeclaration" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!execFollowedBySetSelect.Aborted && execFollowedBySetSelect.Report.Verified && execFollowedBySetSelect.Report.Idempotent
            && execFollowedBySetSelect.FormattedSql == "DECLARE @id int = 1, @other int = 2; EXEC dbo.GetItem @ID = @id SET @id = 2; SELECT @id = Col FROM dbo.t WHERE @id = @other;",
            "SET, SELECT, and WHERE local variable assignments/references still match declarations after semicolon-free EXEC");

        var execLowerAndUpper = service.Format(new FormatSqlArgs(
            "DECLARE @Id int = 7; EXEC dbo.GetItem @ID = @Id;",
            Dialect: Providers.SqlServer,
            Options: JsonSerializer.SerializeToElement(new { kwCase = "upper", typeCase = "lower", varCase = "lower" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        var execUpper = service.Format(new FormatSqlArgs(
            "DECLARE @id int = 7; EXEC dbo.GetItem @id = @id;",
            Dialect: Providers.SqlServer,
            Options: JsonSerializer.SerializeToElement(new { kwCase = "upper", typeCase = "lower", varCase = "upper" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!execLowerAndUpper.Aborted && execLowerAndUpper.Report.Verified
            && execLowerAndUpper.FormattedSql == "DECLARE @id int = 7; EXEC dbo.GetItem @ID = @id;"
            && !execUpper.Aborted && execUpper.Report.Verified
            && execUpper.FormattedSql == "DECLARE @ID int = 7; EXEC dbo.GetItem @id = @ID;",
            "varCase lower/upper preserve named EXEC parameter labels while casing local variables");

        var execNonProcForms = service.Format(new FormatSqlArgs(
            "DECLARE @Sql nvarchar(100) = N'SELECT 1', @User sysname = N'app'; EXEC (@sql); EXECUTE AS USER = @user;",
            Dialect: Providers.SqlServer,
            Options: JsonSerializer.SerializeToElement(new { kwCase = "upper", typeCase = "lower", varCase = "matchDeclaration" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!execNonProcForms.Aborted && execNonProcForms.Report.Verified && execNonProcForms.Report.Idempotent
            && execNonProcForms.FormattedSql == "DECLARE @Sql nvarchar(100) = N'SELECT 1', @User sysname = N'app'; EXEC (@Sql); EXECUTE AS USER = @User;",
            "EXEC (@sql) and EXECUTE AS USER = @user still match local variable declarations");

        const string execRangeDoc = "DECLARE @Id int = 7;\nEXEC dbo.GetItem\n    @ID = @Id;";
        var execRangeRes = service.Format(new FormatSqlArgs(
            execRangeDoc,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(3, 5, 3, 14),
            Options: JsonSerializer.SerializeToElement(new { varCase = "lower" }, WireJson)));
        check(!execRangeRes.Aborted && execRangeRes.Report.Verified && execRangeRes.Report.Idempotent
            && execRangeRes.FormattedSql == "DECLARE @Id int = 7;\nEXEC dbo.GetItem\n    @ID = @id;",
            "Range formatting mid-EXEC preserves named parameter label @ID while casing local reference @Id");

        // 32. Adversarial review follow-ups: EXEC edge forms, SQLCMD/Jinja range sentinel lockstep (M1), RECEIVE exit (M2), batch-first bare proc calls (L3)
        var execRcAndProcVar = service.Format(new FormatSqlArgs(
            "DECLARE @Rc int, @Proc nvarchar(128) = N'dbo.GetItem', @Id int = 7; EXEC @rc = @proc @ID = @id;",
            Dialect: Providers.SqlServer,
            Options: JsonSerializer.SerializeToElement(new { kwCase = "upper", typeCase = "lower", varCase = "matchDeclaration" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!execRcAndProcVar.Aborted && execRcAndProcVar.Report.Verified && execRcAndProcVar.Report.Idempotent
            && execRcAndProcVar.FormattedSql == "DECLARE @Rc int, @Proc nvarchar(128) = N'dbo.GetItem', @Id int = 7; EXEC @Rc = @Proc @ID = @Id;",
            "EXEC @rc = @proc @ID = @id matches @Rc, @Proc, and @Id while preserving named label @ID");

        var execWithOptions = service.Format(new FormatSqlArgs(
            "DECLARE @Id int = 7; EXEC dbo.GetItem @ID = @id WITH RECOMPILE; EXEC dbo.GetItem @ID = @id WITH RESULT SETS ((Col1 int));",
            Dialect: Providers.SqlServer,
            Options: JsonSerializer.SerializeToElement(new { kwCase = "upper", typeCase = "lower", varCase = "matchDeclaration" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!execWithOptions.Aborted && execWithOptions.Report.Verified && execWithOptions.Report.Idempotent
            && execWithOptions.FormattedSql == "DECLARE @Id int = 7; EXEC dbo.GetItem @ID = @Id WITH RECOMPILE; EXEC dbo.GetItem @ID = @Id WITH RESULT SETS ((Col1 int));",
            "EXEC WITH RECOMPILE and WITH RESULT SETS preserve @ID and match @Id");

        var execCallerAndGrant = service.Format(new FormatSqlArgs(
            "CREATE PROC dbo.MyProc WITH EXECUTE AS CALLER AS BEGIN DECLARE @id int = 1; SET @ID = 2; END; GRANT EXECUTE ON dbo.GetItem TO MyRole; SET @ID = 3;",
            Dialect: Providers.SqlServer,
            Options: JsonSerializer.SerializeToElement(new { kwCase = "upper", typeCase = "lower", varCase = "matchDeclaration" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!execCallerAndGrant.Aborted && execCallerAndGrant.Report.Verified && execCallerAndGrant.Report.Idempotent
            && execCallerAndGrant.FormattedSql == "CREATE PROC dbo.MyProc WITH EXECUTE AS CALLER AS BEGIN DECLARE @id int = 1; SET @id = 2; END; GRANT EXECUTE ON dbo.GetItem TO MyRole; SET @id = 3;",
            "CREATE PROC WITH EXECUTE AS CALLER and GRANT EXECUTE ON do not enter EXEC arg state");

        var execInsertIfElse = service.Format(new FormatSqlArgs(
            "DECLARE @Id int = 1; INSERT INTO #t EXEC dbo.GetItem @ID = @id; IF @id = 1 EXEC dbo.GetItem @ID = @id ELSE SET @id = 2;",
            Dialect: Providers.SqlServer,
            Options: JsonSerializer.SerializeToElement(new { kwCase = "upper", typeCase = "lower", varCase = "matchDeclaration" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!execInsertIfElse.Aborted && execInsertIfElse.Report.Verified && execInsertIfElse.Report.Idempotent
            && execInsertIfElse.FormattedSql == "DECLARE @Id int = 1; INSERT INTO #t EXEC dbo.GetItem @ID = @Id; IF @Id = 1 EXEC dbo.GetItem @ID = @Id ELSE SET @Id = 2;",
            "INSERT INTO #t EXEC and IF ... EXEC ... ELSE SET preserve @ID and match all local @Id references");

        var execExprArgs = service.Format(new FormatSqlArgs(
            "DECLARE @Id int = 7; EXEC dbo.GetItem @A = (1 + 2), @B = -1, @C = +@id, @D = @id OUT;",
            Dialect: Providers.SqlServer,
            Options: JsonSerializer.SerializeToElement(new { kwCase = "upper", typeCase = "lower", varCase = "matchDeclaration" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!execExprArgs.Aborted && execExprArgs.Report.Verified && execExprArgs.Report.Idempotent
            && execExprArgs.FormattedSql == "DECLARE @Id int = 7; EXEC dbo.GetItem @A = (1 + 2), @B = -1, @C = +@Id, @D = @Id OUT;",
            "EXEC preserves @A/@B/@C/@D across parenthesized, unary, and OUT argument values while matching @Id");

        // M1: Range formatting preserves InitialExecState across SQLCMD/Jinja sentinels and directives with unmatched '('
        const string sqlcmdExecRange = ":setvar Label (v1\nEXEC $(DbName).dbo.GetItem\n    @ID = @Id;";
        var sqlcmdExecRangeRes = service.Format(new FormatSqlArgs(
            sqlcmdExecRange,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(3, 5, 3, 14),
            Options: JsonSerializer.SerializeToElement(new { varCase = "lower" }, WireJson)));
        check(!sqlcmdExecRangeRes.Aborted && sqlcmdExecRangeRes.Report.Verified && sqlcmdExecRangeRes.Report.Idempotent
            && sqlcmdExecRangeRes.FormattedSql == ":setvar Label (v1\nEXEC $(DbName).dbo.GetItem\n    @ID = @id;",
            "M1: Range formatting mid-EXEC preserves @ID after :setvar with unmatched '(' and $(DbName) proc prefix");

        const string jinjaExecRange = "{# note ( #}\nEXEC {{ proc_name }}\n    @ID = @Id;";
        var jinjaExecRangeRes = service.Format(new FormatSqlArgs(
            jinjaExecRange,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(3, 5, 3, 14),
            Options: JsonSerializer.SerializeToElement(new { varCase = "lower" }, WireJson)));
        check(!jinjaExecRangeRes.Aborted && jinjaExecRangeRes.Report.Verified && jinjaExecRangeRes.Report.Idempotent
            && jinjaExecRangeRes.FormattedSql == "{# note ( #}\nEXEC {{ proc_name }}\n    @ID = @id;",
            "M1: Range formatting mid-EXEC preserves @ID after Jinja comment/expression sentinels");

        const string gluedSqlcmdExecRange = "EXEC dbo.$(Env)_GetItem\n    @ID = @Id;";
        var gluedSqlcmdExecRangeRes = service.Format(new FormatSqlArgs(
            gluedSqlcmdExecRange,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(2, 5, 2, 14),
            Options: JsonSerializer.SerializeToElement(new { varCase = "lower" }, WireJson)));
        check(!gluedSqlcmdExecRangeRes.Aborted && gluedSqlcmdExecRangeRes.Report.Verified && gluedSqlcmdExecRangeRes.Report.Idempotent
            && gluedSqlcmdExecRangeRes.FormattedSql == "EXEC dbo.$(Env)_GetItem\n    @ID = @id;",
            "M1: Range formatting mid-EXEC preserves @ID after glued SQLCMD proc name dbo.$(Env)_GetItem");

        const string gluedJinjaExecRange = "EXEC dbo.Get{{ suffix }}\n    @ID = @Id;";
        var gluedJinjaExecRangeRes = service.Format(new FormatSqlArgs(
            gluedJinjaExecRange,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(2, 5, 2, 14),
            Options: JsonSerializer.SerializeToElement(new { varCase = "lower" }, WireJson)));
        check(!gluedJinjaExecRangeRes.Aborted && gluedJinjaExecRangeRes.Report.Verified && gluedJinjaExecRangeRes.Report.Idempotent
            && gluedJinjaExecRangeRes.FormattedSql == "EXEC dbo.Get{{ suffix }}\n    @ID = @id;",
            "M1: Range formatting mid-EXEC preserves @ID after glued Jinja proc name dbo.Get{{ suffix }}");

        const string gluedMultiSentinelRange = "EXEC $(SchemaPrefix)dbo.$(A)$(B)\n    @ID = @Id;";
        var gluedMultiSentinelRangeRes = service.Format(new FormatSqlArgs(
            gluedMultiSentinelRange,
            Dialect: Providers.SqlServer,
            Range: new FormatSqlRange(2, 5, 2, 14),
            Options: JsonSerializer.SerializeToElement(new { varCase = "lower" }, WireJson)));
        check(!gluedMultiSentinelRangeRes.Aborted && gluedMultiSentinelRangeRes.Report.Verified && gluedMultiSentinelRangeRes.Report.Idempotent
            && gluedMultiSentinelRangeRes.FormattedSql == "EXEC $(SchemaPrefix)dbo.$(A)$(B)\n    @ID = @id;",
            "M1: Range formatting mid-EXEC preserves @ID after glued prefix/adjacent sentinels $(SchemaPrefix)dbo.$(A)$(B)");

        // M2: Semicolon-free EXEC exits cleanly on RECEIVE
        var execThenReceive = service.Format(new FormatSqlArgs(
            "DECLARE @id int = 7, @handle uniqueidentifier, @body varbinary(100); EXEC dbo.GetItem @ID = @ID RECEIVE TOP (1) @HANDLE = conversation_handle, @BODY = message_body FROM dbo.MyQueue;",
            Dialect: Providers.SqlServer,
            Options: JsonSerializer.SerializeToElement(new { kwCase = "upper", typeCase = "lower", varCase = "matchDeclaration" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!execThenReceive.Aborted && execThenReceive.Report.Verified && execThenReceive.Report.Idempotent
            && execThenReceive.FormattedSql == "DECLARE @id int = 7, @handle uniqueidentifier, @body varbinary(100); EXEC dbo.GetItem @ID = @id RECEIVE TOP (1) @handle = conversation_handle, @body = message_body FROM dbo.MyQueue;",
            "M2: Semicolon-free EXEC exits on RECEIVE so @handle and @body match local declarations");

        // L3: Batch-first bare procedure calls (at document start and after GO / GO 2)
        var bareBatchFirst = service.Format(new FormatSqlArgs(
            "dbo.GetItem @ID = 7;\nGO\nDECLARE @id int = 7;\nGO 2\nsp_executesql N'SELECT @ID', N'@ID int', @ID = 7;",
            Dialect: Providers.SqlServer,
            Options: JsonSerializer.SerializeToElement(new { kwCase = "upper", typeCase = "lower", varCase = "lower" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!bareBatchFirst.Aborted && bareBatchFirst.Report.Verified && bareBatchFirst.Report.Idempotent
            && bareBatchFirst.FormattedSql == "dbo.GetItem @ID = 7;\nGO\nDECLARE @id int = 7;\nGO 2\nsp_executesql N'SELECT @ID', N'@ID int', @ID = 7;",
            "L3: Batch-first bare procedure calls (at start and after GO/GO 2) preserve named @ID parameter labels");

        var batchFirstLabelAndSelect = service.Format(new FormatSqlArgs(
            "StartLabel:\nDECLARE @id int = 1;\nSET @ID = 2;",
            Dialect: Providers.SqlServer,
            Options: JsonSerializer.SerializeToElement(new { kwCase = "upper", typeCase = "lower", varCase = "matchDeclaration" }, WireJson),
            Behavior: JsonSerializer.SerializeToElement(new { insertFinalNewline = false }, WireJson)));
        check(!batchFirstLabelAndSelect.Aborted && batchFirstLabelAndSelect.Report.Verified
            && batchFirstLabelAndSelect.FormattedSql == "StartLabel:\nDECLARE @id int = 1;\nSET @id = 2;",
            "L3: Batch-first GOTO label does not stay in EXEC state and still matches local @id in SET");
    }

    private static void TsCsharpParityGoldenChecks(Action<bool, string> check)
    {
        var goldenPath = Fixtures.Path("tests/fixtures/sql-format-rules.golden.json");
        using var doc = JsonDocument.Parse(File.ReadAllText(goldenPath));
        var root = doc.RootElement;

        var schemaVersion = root.GetProperty("schemaVersion").GetInt32();
        check(schemaVersion == SqlFormatResolvedOptions.CurrentSchemaVersion,
            "TS<->C# golden schemaVersion matches SqlFormatResolvedOptions.CurrentSchemaVersion");

        // 1. Compare behavior keys, enum/bool validation, and defaults
        var behaviorObj = root.GetProperty("behavior");
        var defaultBehaviorJson = JsonSerializer.SerializeToElement(new FormatBehaviorOptions(), WireJson);
        var goldenBehaviorDefaults = behaviorObj.GetProperty("defaults");
        var behaviorMismatches = new List<string>();
        var goldenBehaviorKeys = new HashSet<string>(StringComparer.Ordinal);
        foreach (var prop in goldenBehaviorDefaults.EnumerateObject())
        {
            goldenBehaviorKeys.Add(prop.Name);
            if (!defaultBehaviorJson.TryGetProperty(prop.Name, out var csVal) || csVal.GetRawText() != prop.Value.GetRawText())
                behaviorMismatches.Add($"behavior.defaults.{prop.Name}: golden={prop.Value.GetRawText()} cs={(defaultBehaviorJson.TryGetProperty(prop.Name, out var v) ? v.GetRawText() : "<missing>")}");
        }
        foreach (var csProp in defaultBehaviorJson.EnumerateObject())
        {
            if (!goldenBehaviorKeys.Contains(csProp.Name))
                behaviorMismatches.Add($"C# FormatBehaviorOptions has extra property '{csProp.Name}' missing from TS golden");
        }
        foreach (var rule in behaviorObj.GetProperty("rules").EnumerateArray())
        {
            var key = rule.GetProperty("key").GetString()!;
            var kind = rule.GetProperty("kind").GetString()!;
            if (kind == "enum")
            {
                foreach (var val in rule.GetProperty("values").EnumerateArray())
                {
                    var elem = JsonSerializer.SerializeToElement(new Dictionary<string, object?> { [key] = val.GetString() }, WireJson);
                    SqlFormatOptionsParser.ParseBehavior(elem);
                }
                if (!ThrowsInvalidParams(() => SqlFormatOptionsParser.ParseBehavior(JsonSerializer.SerializeToElement(new Dictionary<string, object?> { [key] = "__INVALID__" }, WireJson))))
                    behaviorMismatches.Add($"behavior.{key} did not reject invalid enum");
            }
            else if (kind == "bool")
            {
                SqlFormatOptionsParser.ParseBehavior(JsonSerializer.SerializeToElement(new Dictionary<string, object?> { [key] = true }, WireJson));
                SqlFormatOptionsParser.ParseBehavior(JsonSerializer.SerializeToElement(new Dictionary<string, object?> { [key] = false }, WireJson));
                if (!ThrowsInvalidParams(() => SqlFormatOptionsParser.ParseBehavior(JsonSerializer.SerializeToElement(new Dictionary<string, object?> { [key] = "not_bool" }, WireJson))))
                    behaviorMismatches.Add($"behavior.{key} did not reject non-bool");
            }
        }
        check(behaviorMismatches.Count == 0,
            $"TS<->C# golden behavior keys, types, enums, and defaults match ({string.Join("; ", behaviorMismatches.Take(5))})");

        // 2. Compare all style option keys, defaults (T-SQL & BigQuery), enum members, numeric ranges, and dialect-split support
        var csTsqlDefaults = JsonSerializer.SerializeToElement(SqlFormatResolvedOptions.Defaults(SqlFormatDialect.Tsql), WireJson);
        var csBqDefaults = JsonSerializer.SerializeToElement(SqlFormatResolvedOptions.Defaults(SqlFormatDialect.BigQuery), WireJson);
        var goldenTsqlDefaults = root.GetProperty("defaults").GetProperty("tsql");
        var goldenBqDefaults = root.GetProperty("defaults").GetProperty("bigquery");

        var goldenRuleKeys = new HashSet<string>(StringComparer.Ordinal);
        var styleMismatches = new List<string>();

        foreach (var rule in root.GetProperty("rules").EnumerateArray())
        {
            var key = rule.GetProperty("key").GetString()!;
            var allowSplit = rule.GetProperty("allowDialectSplit").GetBoolean();
            var kind = rule.GetProperty("kind").GetString()!;
            goldenRuleKeys.Add(key);

            var hasCsT = csTsqlDefaults.TryGetProperty(key, out var csT);
            var hasGT = goldenTsqlDefaults.TryGetProperty(key, out var gT);
            if (!hasCsT || !hasGT || !JsonDeepEquals(csT, gT))
                styleMismatches.Add($"tsql default {key}: golden={(hasGT ? gT.GetRawText() : "<missing>")} cs={(hasCsT ? csT.GetRawText() : "<missing>")}");
            var hasCsB = csBqDefaults.TryGetProperty(key, out var csB);
            var hasGB = goldenBqDefaults.TryGetProperty(key, out var gB);
            if (!hasCsB || !hasGB || !JsonDeepEquals(csB, gB))
                styleMismatches.Add($"bq default {key}: golden={(hasGB ? gB.GetRawText() : "<missing>")} cs={(hasCsB ? csB.GetRawText() : "<missing>")}");

            object? validSample = null;
            if (kind == "enum")
            {
                foreach (var val in rule.GetProperty("values").EnumerateArray())
                {
                    var s = val.GetString()!;
                    validSample ??= s;
                    SqlFormatOptionsParser.ParseOptions(SqlFormatDialect.Tsql, JsonSerializer.SerializeToElement(new Dictionary<string, object?> { [key] = s }, WireJson));
                }
                if (!ThrowsInvalidParams(() => SqlFormatOptionsParser.ParseOptions(SqlFormatDialect.Tsql, JsonSerializer.SerializeToElement(new Dictionary<string, object?> { [key] = "__INVALID_GOLDEN__" }, WireJson))))
                    styleMismatches.Add($"{key} failed to reject invalid enum");
            }
            else if (kind == "int")
            {
                var min = rule.GetProperty("min").GetInt32();
                var max = rule.GetProperty("max").GetInt32();
                validSample = min;
                SqlFormatOptionsParser.ParseOptions(SqlFormatDialect.Tsql, JsonSerializer.SerializeToElement(new Dictionary<string, object?> { [key] = min }, WireJson));
                SqlFormatOptionsParser.ParseOptions(SqlFormatDialect.Tsql, JsonSerializer.SerializeToElement(new Dictionary<string, object?> { [key] = max }, WireJson));
                if (!ThrowsInvalidParams(() => SqlFormatOptionsParser.ParseOptions(SqlFormatDialect.Tsql, JsonSerializer.SerializeToElement(new Dictionary<string, object?> { [key] = min - 1 }, WireJson))))
                    styleMismatches.Add($"{key} failed to reject min-1 ({min - 1})");
                if (!ThrowsInvalidParams(() => SqlFormatOptionsParser.ParseOptions(SqlFormatDialect.Tsql, JsonSerializer.SerializeToElement(new Dictionary<string, object?> { [key] = max + 1 }, WireJson))))
                    styleMismatches.Add($"{key} failed to reject max+1 ({max + 1})");
            }
            else if (kind == "bool")
            {
                validSample = true;
                SqlFormatOptionsParser.ParseOptions(SqlFormatDialect.Tsql, JsonSerializer.SerializeToElement(new Dictionary<string, object?> { [key] = true }, WireJson));
                SqlFormatOptionsParser.ParseOptions(SqlFormatDialect.Tsql, JsonSerializer.SerializeToElement(new Dictionary<string, object?> { [key] = false }, WireJson));
                if (!ThrowsInvalidParams(() => SqlFormatOptionsParser.ParseOptions(SqlFormatDialect.Tsql, JsonSerializer.SerializeToElement(new Dictionary<string, object?> { [key] = "not_bool" }, WireJson))))
                    styleMismatches.Add($"{key} failed to reject non-bool");
            }
            else if (kind == "object")
            {
                var fieldsObj = new Dictionary<string, object?>();
                foreach (var field in rule.GetProperty("fields").EnumerateObject())
                {
                    var fk = field.Value.GetProperty("kind").GetString()!;
                    if (fk == "enum")
                    {
                        foreach (var v in field.Value.GetProperty("values").EnumerateArray())
                        {
                            fieldsObj[field.Name] = v.GetString()!;
                            SqlFormatOptionsParser.ParseOptions(SqlFormatDialect.Tsql, JsonSerializer.SerializeToElement(new Dictionary<string, object?> { [key] = new Dictionary<string, object?> { [field.Name] = v.GetString()! } }, WireJson));
                        }
                        if (!ThrowsInvalidParams(() => SqlFormatOptionsParser.ParseOptions(SqlFormatDialect.Tsql, JsonSerializer.SerializeToElement(new Dictionary<string, object?> { [key] = new Dictionary<string, object?> { [field.Name] = "__INVALID_GOLDEN__" } }, WireJson))))
                            styleMismatches.Add($"{key}.{field.Name} failed to reject invalid enum");
                    }
                    else if (fk == "bool")
                    {
                        fieldsObj[field.Name] = true;
                        SqlFormatOptionsParser.ParseOptions(SqlFormatDialect.Tsql, JsonSerializer.SerializeToElement(new Dictionary<string, object?> { [key] = new Dictionary<string, object?> { [field.Name] = true } }, WireJson));
                        if (!ThrowsInvalidParams(() => SqlFormatOptionsParser.ParseOptions(SqlFormatDialect.Tsql, JsonSerializer.SerializeToElement(new Dictionary<string, object?> { [key] = new Dictionary<string, object?> { [field.Name] = "not_bool" } }, WireJson))))
                            styleMismatches.Add($"{key}.{field.Name} failed to reject non-bool");
                    }
                }
                SqlFormatOptionsParser.ParseOptions(SqlFormatDialect.Tsql, JsonSerializer.SerializeToElement(new Dictionary<string, object?> { [key] = fieldsObj }, WireJson));
            }
            else if (kind == "kwCaseOverrides")
            {
                SqlFormatOptionsParser.ParseOptions(SqlFormatDialect.Tsql, JsonSerializer.SerializeToElement(new Dictionary<string, object?> { [key] = new Dictionary<string, string> { ["select"] = "lower" } }, WireJson));
            }

            if (validSample is not null)
            {
                var splitPayload = JsonSerializer.SerializeToElement(new Dictionary<string, object?>
                {
                    [key] = new Dictionary<string, object?> { ["tsql"] = validSample, ["bq"] = validSample }
                }, WireJson);
                if (allowSplit)
                {
                    SqlFormatOptionsParser.ParseOptions(SqlFormatDialect.Tsql, splitPayload);
                    SqlFormatOptionsParser.ParseOptions(SqlFormatDialect.BigQuery, splitPayload);
                }
                else
                {
                    if (!ThrowsInvalidParams(() => SqlFormatOptionsParser.ParseOptions(SqlFormatDialect.Tsql, splitPayload)))
                        styleMismatches.Add($"{key} accepted {{tsql, bq}} split despite allowDialectSplit=false");
                }
            }
        }

        // Verify C# SqlFormatResolvedOptions has no extra undocumented option properties beyond the golden
        foreach (var prop in csTsqlDefaults.EnumerateObject())
        {
            if (prop.Name is "dialect" or "baseVersion") continue;
            if (!goldenRuleKeys.Contains(prop.Name))
                styleMismatches.Add($"C# SqlFormatResolvedOptions has extra property '{prop.Name}' missing from TS golden");
        }

        check(styleMismatches.Count == 0 && goldenRuleKeys.Count >= 140,
            $"TS<->C# parity golden verified all {goldenRuleKeys.Count} style rules (keys, types, enum values, bounds, splits, and T-SQL/BigQuery defaults) ({string.Join("; ", styleMismatches.Take(5))})");
    }

    private static bool ThrowsInvalidParams(Action action)
    {
        try { action(); return false; }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { return true; }
    }

    private static bool JsonDeepEquals(JsonElement a, JsonElement b)
    {
        if (a.ValueKind != b.ValueKind) return false;
        if (a.ValueKind == JsonValueKind.String) return string.Equals(a.GetString(), b.GetString(), StringComparison.Ordinal);
        if (a.ValueKind == JsonValueKind.Object)
        {
            var aProps = a.EnumerateObject().ToDictionary(p => p.Name, p => p.Value, StringComparer.Ordinal);
            var bProps = b.EnumerateObject().ToDictionary(p => p.Name, p => p.Value, StringComparer.Ordinal);
            if (aProps.Count != bProps.Count) return false;
            foreach (var (k, v) in aProps)
                if (!bProps.TryGetValue(k, out var bv) || !JsonDeepEquals(v, bv)) return false;
            return true;
        }
        return a.GetRawText() == b.GetRawText();
    }

    private static void ScalingChecks(Action<bool, string> check)
    {
        var service = new SqlFormatService([]);
        // Warm up JIT once before measuring allocations/work
        _ = service.Format(new FormatSqlArgs("select a as date from $(Db).dbo.t where a != 1\n", Dialect: Providers.SqlServer));

        static (long WorkUnits, long AllocatedBytes, FormatSqlResult Result) Measure(SqlFormatService svc, string sql, string dialect)
        {
            SqlFormatMetrics.Reset();
            var beforeAlloc = GC.GetAllocatedBytesForCurrentThread();
            var res = svc.Format(new FormatSqlArgs(sql, Dialect: dialect));
            var alloc = GC.GetAllocatedBytesForCurrentThread() - beforeAlloc;
            var work = SqlFormatMetrics.CurrentWorkUnits;
            return (work, alloc, res);
        }

        static string BuildRepeated(int targetChars, Func<int, string> lineFactory)
        {
            var sb = new StringBuilder(targetChars + 128);
            var i = 0;
            while (sb.Length < targetChars) sb.Append(lineFactory(i++));
            return sb.ToString();
        }

        // 1. Plain T-SQL scaling (50k vs 200k = 4x input)
        var plain50 = BuildRepeated(50_000, i => $"select a, b, c from dbo.t_{i % 50} where id = {i} and active = 1;\n");
        var plain200 = BuildRepeated(200_000, i => $"select a, b, c from dbo.t_{i % 50} where id = {i} and active = 1;\n");
        var p50 = Measure(service, plain50, Providers.SqlServer);
        var p200 = Measure(service, plain200, Providers.SqlServer);
        var plainWorkRatio = (double)p200.WorkUnits / Math.Max(1, p50.WorkUnits);
        var plainAllocRatio = (double)p200.AllocatedBytes / Math.Max(1, p50.AllocatedBytes);
        check(!p200.Result.Aborted && p200.Result.Report.Verified && p200.Result.Report.Idempotent
            && plainWorkRatio < 5.5 && plainAllocRatio < 6.0 && p200.AllocatedBytes / (double)plain200.Length < 2048,
            $"Scaling (Plain T-SQL 50k->200k): workRatio={plainWorkRatio:F2}x allocRatio={plainAllocRatio:F2}x bytes/char={p200.AllocatedBytes / (double)plain200.Length:F0}");

        // 2. SQLCMD $(var) sentinel-heavy scaling (50k vs 200k; thousands of sentinels)
        var sqlcmd50 = BuildRepeated(50_000, i => $"select $(Col_{i}) from $(Db).dbo.t where id = {i}\n");
        var sqlcmd200 = BuildRepeated(200_000, i => $"select $(Col_{i}) from $(Db).dbo.t where id = {i}\n");
        var s50 = Measure(service, sqlcmd50, Providers.SqlServer);
        var s200 = Measure(service, sqlcmd200, Providers.SqlServer);
        var sqlcmdWorkRatio = (double)s200.WorkUnits / Math.Max(1, s50.WorkUnits);
        var sqlcmdAllocRatio = (double)s200.AllocatedBytes / Math.Max(1, s50.AllocatedBytes);
        check(!s200.Result.Aborted && s200.Result.Report.Verified && s200.Result.Report.Idempotent
            && s200.Result.Report.SentinelsMasked > 6_000
            && sqlcmdWorkRatio < 5.5 && sqlcmdAllocRatio < 6.0 && s200.AllocatedBytes / (double)sqlcmd200.Length < 2048,
            $"Scaling (SQLCMD sentinels 50k->200k, {s200.Result.Report.SentinelsMasked} sentinels): workRatio={sqlcmdWorkRatio:F2}x allocRatio={sqlcmdAllocRatio:F2}x bytes/char={s200.AllocatedBytes / (double)sqlcmd200.Length:F0}");

        // 3. Jinja/dbt distinct {{ ref(...) }} sentinel-heavy scaling (50k vs 200k)
        var jinja50 = BuildRepeated(50_000, i => $"select {{{{ col_{i} }}}} from {{{{ ref('tbl_{i}') }}}}\n");
        var jinja200 = BuildRepeated(200_000, i => $"select {{{{ col_{i} }}}} from {{{{ ref('tbl_{i}') }}}}\n");
        var j50 = Measure(service, jinja50, Providers.BigQuery);
        var j200 = Measure(service, jinja200, Providers.BigQuery);
        var jinjaWorkRatio = (double)j200.WorkUnits / Math.Max(1, j50.WorkUnits);
        var jinjaAllocRatio = (double)j200.AllocatedBytes / Math.Max(1, j50.AllocatedBytes);
        check(!j200.Result.Aborted && j200.Result.Report.Verified && j200.Result.Report.Idempotent
            && j200.Result.Report.SentinelsMasked > 6_000
            && jinjaWorkRatio < 5.5 && jinjaAllocRatio < 6.0 && j200.AllocatedBytes / (double)jinja200.Length < 2048,
            $"Scaling (Jinja distinct sentinels 50k->200k, {j200.Result.Report.SentinelsMasked} sentinels): workRatio={jinjaWorkRatio:F2}x allocRatio={jinjaAllocRatio:F2}x bytes/char={j200.AllocatedBytes / (double)jinja200.Length:F0}");

        // 4. Semicolon-free `AS <type>` alias-heavy scaling (50k vs 200k — catches quadratic FindEnclosingOpenParen!)
        var alias50 = BuildRepeated(50_000, _ => "select col as date, other as time, z as int\n");
        var alias200 = BuildRepeated(200_000, _ => "select col as date, other as time, z as int\n");
        var a50 = Measure(service, alias50, Providers.SqlServer);
        var a200 = Measure(service, alias200, Providers.SqlServer);
        var aliasWorkRatio = (double)a200.WorkUnits / Math.Max(1, a50.WorkUnits);
        var aliasAllocRatio = (double)a200.AllocatedBytes / Math.Max(1, a50.AllocatedBytes);
        check(!a200.Result.Aborted && a200.Result.Report.Verified && a200.Result.Report.Idempotent
            && a200.Result.FormattedSql.StartsWith("SELECT col AS date, other AS time, z AS int\n", StringComparison.Ordinal)
            && aliasWorkRatio < 5.5 && aliasAllocRatio < 6.0 && a200.AllocatedBytes / (double)alias200.Length < 2048,
            $"Scaling (AS <type> aliases 50k->200k): workRatio={aliasWorkRatio:F2}x allocRatio={aliasAllocRatio:F2}x bytes/char={a200.AllocatedBytes / (double)alias200.Length:F0}");

        // 5. `!=` -> `<>` normalize-heavy scaling (50k vs 200k — exercises DiffCodeTokens buffer reuse & fast path)
        var neq50 = BuildRepeated(50_000, i => $"select a from dbo.t where a != {i} and b != {i + 1}\n");
        var neq200 = BuildRepeated(200_000, i => $"select a from dbo.t where a != {i} and b != {i + 1}\n");
        var n50 = Measure(service, neq50, Providers.SqlServer);
        var n200 = Measure(service, neq200, Providers.SqlServer);
        var neqWorkRatio = (double)n200.WorkUnits / Math.Max(1, n50.WorkUnits);
        var neqAllocRatio = (double)n200.AllocatedBytes / Math.Max(1, n50.AllocatedBytes);
        check(!n200.Result.Aborted && n200.Result.Report.Verified && n200.Result.Report.Idempotent
            && neqWorkRatio < 5.5 && neqAllocRatio < 6.0 && n200.AllocatedBytes / (double)neq200.Length < 2048,
            $"Scaling (!= normalize 50k->200k): workRatio={neqWorkRatio:F2}x allocRatio={neqAllocRatio:F2}x bytes/char={n200.AllocatedBytes / (double)neq200.Length:F0}");
    }

    private static async Task RpcDispatchChecksAsync(Action<bool, string> check)
    {
        using var service = new SqlService();

        var tsqlRpc = (FormatSqlResult)await service.DispatchAsync(
            "language.formatSql",
            JsonSerializer.SerializeToElement(new
            {
                sql = "select a from dbo.orders where a != 1",
                dialect = Providers.SqlServer,
                enabledClasses = new { layout = false, casing = true, normalize = true, rewrite = false }
            }, WireJson),
            WireJson);
        check(tsqlRpc.Dialect == Providers.SqlServer && !tsqlRpc.Aborted && tsqlRpc.Report.Verified
            && tsqlRpc.FormattedSql == "SELECT a FROM dbo.orders WHERE a <> 1",
            "language.formatSql RPC dispatches T-SQL cleanly via SqlService.DispatchAsync");

        var bqRpc = (FormatSqlResult)await service.DispatchAsync(
            "language.formatSql",
            JsonSerializer.SerializeToElement(new
            {
                sql = "select cast(x as int64) from `p.d.t`",
                dialect = Providers.BigQuery,
                enabledClasses = new { layout = false, casing = true, normalize = false, rewrite = false }
            }, WireJson),
            WireJson);
        check(bqRpc.Dialect == Providers.BigQuery && !bqRpc.Aborted && bqRpc.Report.Verified
            && bqRpc.FormattedSql == "SELECT CAST(x AS INT64) FROM `p.d.t`",
            "language.formatSql RPC dispatches BigQuery cleanly via SqlService.DispatchAsync");

        // Reject behavior keys inside style options
        var rejectedBehavior = false;
        try
        {
            await service.DispatchAsync(
                "language.formatSql",
                JsonSerializer.SerializeToElement(new
                {
                    sql = "SELECT 1",
                    dialect = Providers.SqlServer,
                    options = new { lintOnlyMode = true }
                }, WireJson),
                WireJson);
        }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
        {
            rejectedBehavior = true;
        }
        check(rejectedBehavior, "language.formatSql rejects [B] engine behavior keys inside style options");

        // H9: Closed or unknown connectionId throws NOT_CONNECTED via LiveProvider
        var unknownConnThrew = false;
        try
        {
            await service.DispatchAsync(
                "language.formatSql",
                JsonSerializer.SerializeToElement(new
                {
                    sql = "SELECT 1",
                    connectionId = Guid.NewGuid().ToString()
                }, WireJson),
                WireJson);
        }
        catch (RequestException ex) when (ex.Code == "NOT_CONNECTED")
        {
            unknownConnThrew = true;
        }
        check(unknownConnThrew, "H9: language.formatSql throws NOT_CONNECTED for unknown or closed connectionId");

        // Nit #1: Overlong profileName (> 64 chars) rejected at RPC boundary with INVALID_PARAMS
        var overlongProfileThrew = false;
        try
        {
            await service.DispatchAsync(
                "language.formatSql",
                JsonSerializer.SerializeToElement(new
                {
                    sql = "SELECT 1",
                    dialect = Providers.SqlServer,
                    profileName = new string('p', 65)
                }, WireJson),
                WireJson);
        }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
        {
            overlongProfileThrew = true;
        }
        check(overlongProfileThrew, "language.formatSql RPC rejects profileName exceeding 64 characters with INVALID_PARAMS");

        // M1 (QOL-07c R3): BigQuery SqlFormatLexer preserves `>>` as a single bitwise-shift operator outside generics,
        // while splitting `>>` into `[">", ">"]` inside `ARRAY<...>` / `STRUCT<...>` / `RANGE<...>` / `TABLE<...>`!
        var bqShiftSplitRejected = SqlFormatVerifier.Verify(
            "SELECT a >> 2;",
            "SELECT a > > 2;",
            SqlFormatDialect.BigQuery,
            new FormatEnabledClasses(Layout: true, Casing: true, Normalize: true, Rewrite: true));
        check(!bqShiftSplitRejected.Verified,
            "M1: BigQuery verifier rejects splitting bitwise right-shift `>>` into `> >` outside generic types");

        var bqGenericBreakAllowed = SqlFormatVerifier.Verify(
            "SELECT CAST(x AS STRUCT<a INT64, b ARRAY<INT64>>);",
            "SELECT CAST(x AS STRUCT<\n    a INT64,\n    b ARRAY<INT64>\n>);",
            SqlFormatDialect.BigQuery,
            new FormatEnabledClasses(Layout: true, Casing: true, Normalize: true, Rewrite: true));
        check(bqGenericBreakAllowed.Verified,
            "M1: BigQuery verifier allows breaking nested generic `STRUCT<..., ARRAY<INT64>>` across lines");

        // M1 (QOL-07c R4): SqlFormatCore.Fits measures TrailingBlockCommentDoc before HardLine identically to Pass-2 LineSuffixDoc
        // `"a" + " " + "b" = 3; " /* c */" = 8 (total 11); "  -- c" = 6 (total 9). At MaxLineWidth = 10, BOTH must stay flat!
        var m1Pass1Doc = Doc.Concat(
            Doc.Group(Doc.Concat(Doc.Text("a"), Doc.Line, Doc.Text("b"))),
            new TrailingBlockCommentDoc("/* c */", "/* c */", "-- c", Gap: 2),
            Doc.HardLine,
            Doc.Text("x"));
        var m1Pass2Doc = Doc.Concat(
            Doc.Group(Doc.Concat(Doc.Text("a"), Doc.Line, Doc.Text("b"))),
            Doc.LineSuffix("-- c", minGap: 2, isLineComment: true),
            Doc.HardLine,
            Doc.Text("x"));
        var m1Cfg = new DocPrintConfig(MaxLineWidth: 10);
        var m1Out1 = SqlFormatCore.Print(m1Pass1Doc, m1Cfg);
        var m1Out2 = SqlFormatCore.Print(m1Pass2Doc, m1Cfg);
        check(m1Out1.Text == "a b  -- c\nx" && m1Out2.Text == "a b  -- c\nx",
            $"M1 (R4): SqlFormatCore.Fits measures TrailingBlockCommentDoc before HardLine identically to LineSuffixDoc (p1={m1Out1.Text} | p2={m1Out2.Text})");

        // PR #987 Nit #1: BigQuery verifier lexer MUST NOT open generic depth on `r.range < 5`, `(range < 5)`, or `SELECT range < 5, a >> 2`,
        // so mutating right-shift `>>` into `> >` is strictly rejected while genuine nested `ARRAY<STRUCT<...>>` still verifies.
        var bqAllClasses = new FormatEnabledClasses(Layout: true, Casing: true, Normalize: true, Rewrite: true);
        var badShiftMember = SqlFormatVerifier.Verify(
            "SELECT r.range < 5 OR a >> 2 FROM t;",
            "SELECT r.range < 5 OR a > > 2 FROM t;",
            SqlFormatDialect.BigQuery,
            bqAllClasses);
        var badShiftParen = SqlFormatVerifier.Verify(
            "SELECT (range < 5) OR a >> 2 FROM t;",
            "SELECT (range < 5) OR a > > 2 FROM t;",
            SqlFormatDialect.BigQuery,
            bqAllClasses);
        var badShiftComma = SqlFormatVerifier.Verify(
            "SELECT range < 5, a >> 2 FROM t;",
            "SELECT range < 5, a > > 2 FROM t;",
            SqlFormatDialect.BigQuery,
            bqAllClasses);
        var badShiftTable = SqlFormatVerifier.Verify(
            "SELECT table < 5, a >> 2 FROM t;",
            "SELECT table < 5, a > > 2 FROM t;",
            SqlFormatDialect.BigQuery,
            bqAllClasses);
        var badShiftTableNoSpace = SqlFormatVerifier.Verify(
            "SELECT table<5, a >> 2 FROM t;",
            "SELECT table<5, a > > 2 FROM t;",
            SqlFormatDialect.BigQuery,
            bqAllClasses);
        var validTvfTableReturn = SqlFormatVerifier.Verify(
            "CREATE TABLE FUNCTION ds.f() RETURNS TABLE<a INT64, b ARRAY<INT64>> AS SELECT 1, [2];",
            "CREATE TABLE FUNCTION ds.f() RETURNS TABLE<a INT64, b ARRAY<INT64> > AS SELECT 1, [2];",
            SqlFormatDialect.BigQuery,
            bqAllClasses);
        var validNestedGeneric = SqlFormatVerifier.Verify(
            "SELECT CAST(x AS ARRAY<STRUCT<a NUMERIC(10, 2), b ARRAY<INT64>>>) FROM t;",
            "SELECT CAST(x AS ARRAY<STRUCT<a NUMERIC(10, 2), b ARRAY<INT64> >>) FROM t;",
            SqlFormatDialect.BigQuery,
            bqAllClasses);
        var validDeclareGeneric = SqlFormatVerifier.Verify(
            "DECLARE x ARRAY<STRUCT<a NUMERIC(10, 2), b INT64>>;",
            "DECLARE x ARRAY<STRUCT<\n    a NUMERIC(10, 2),\n    b INT64\n>>;",
            SqlFormatDialect.BigQuery,
            bqAllClasses);
        var validDeclareGenericCollapse = SqlFormatVerifier.Verify(
            "DECLARE x ARRAY<STRUCT<\n    a NUMERIC(10, 2),\n    b INT64\n>>;",
            "DECLARE x ARRAY<STRUCT<a NUMERIC(10, 2), b INT64>>;",
            SqlFormatDialect.BigQuery,
            bqAllClasses);
        check(!badShiftMember.Verified && !badShiftParen.Verified && !badShiftComma.Verified
            && !badShiftTable.Verified && !badShiftTableNoSpace.Verified && validTvfTableReturn.Verified
            && validNestedGeneric.Verified && validDeclareGeneric.Verified && validDeclareGenericCollapse.Verified,
            $"PR987 Nit #1 / H4: BigQuery verifier rejects `>>` -> `> >` after `r.range < 5`, `(range < 5)`, `range < 5,`, and `table < 5,` while accepting `RETURNS TABLE<...>` and nested `ARRAY<STRUCT<a NUMERIC(10, 2), ...>>` (mem={badShiftMember.Verified}, paren={badShiftParen.Verified}, comma={badShiftComma.Verified}, tbl={badShiftTable.Verified}, tblNs={badShiftTableNoSpace.Verified}, tvf={validTvfTableReturn.Verified}, gen={validNestedGeneric.Verified}, decl={validDeclareGeneric.Verified}, collapse={validDeclareGenericCollapse.Verified})");

        // C5: Per-edit token-delta verification rejects tampering even when colAliasStyle declares ("a AS b", "b = a")
        var normClasses = new FormatEnabledClasses(Layout: true, Casing: true, Normalize: true, Rewrite: false);
        var swapEdit = new DeclaredTokenEdit("normalize", "colAliasStyle", "a AS b", "b = a");
        var validSwap = SqlFormatVerifier.Verify(
            "SELECT a AS b FROM dbo.T;",
            "SELECT b = a FROM dbo.T;",
            SqlFormatDialect.Tsql,
            normClasses,
            declaredEdits: [swapEdit]);
        check(validSwap.Verified, $"C5: Legitimate colAliasStyle reorder verifies cleanly: {validSwap.AbortReason}");

        var tamperedKeepOrder = SqlFormatVerifier.Verify(
            "SELECT a AS b FROM dbo.T;",
            "SELECT a = b FROM dbo.T;",
            SqlFormatDialect.Tsql,
            normClasses,
            declaredEdits: [swapEdit]);
        check(!tamperedKeepOrder.Verified, "C5: Tampered `SELECT a AS b` -> `SELECT a = b` is REJECTED despite declared reorder edit");

        var tamperedCast = SqlFormatVerifier.Verify(
            "SELECT a AS b, CAST(x AS int) FROM dbo.T;",
            "SELECT a AS b, CAST(x = int) FROM dbo.T;",
            SqlFormatDialect.Tsql,
            normClasses,
            declaredEdits: [swapEdit]);
        check(!tamperedCast.Verified, "C5: Unrelated tampering `CAST(x AS int)` -> `CAST(x = int)` is REJECTED despite declared reorder edit");

        // Round 2 H8: Ordered contiguous hunk verification rejects token reversal (`[b, =]` vs `[=, b]`) and cross-clause smuggling
        var tamperedReversedTokens = SqlFormatVerifier.Verify(
            "SELECT a AS b, c FROM dbo.T;",
            "SELECT a, c = b FROM dbo.T;",
            SqlFormatDialect.Tsql,
            normClasses,
            declaredEdits: [swapEdit]);
        check(!tamperedReversedTokens.Verified, "Round 2 H8: Tampered `SELECT a AS b, c` -> `SELECT a, c = b` is REJECTED by ordered hunk verification");

        var tamperedCrossClause = SqlFormatVerifier.Verify(
            "SELECT a AS b, c FROM dbo.T;",
            "SELECT a, b = c FROM dbo.T;",
            SqlFormatDialect.Tsql,
            normClasses,
            declaredEdits: [swapEdit]);
        check(!tamperedCrossClause.Verified, "Round 2 H8: Cross-clause smuggling `SELECT a AS b, c` -> `SELECT a, b = c` is REJECTED by ordered hunk verification");

        // Round 2 C3: Interior comments in declared span edits do not pollute code-token hunks
        var swapWithInteriorComment = new DeclaredTokenEdit("normalize", "colAliasStyle", "a /* note */ AS b", "b = a");
        var verifiedInteriorComment = SqlFormatVerifier.Verify(
            "SELECT a /* note */ AS b FROM dbo.T;",
            "SELECT b = a /* note */ FROM dbo.T;",
            SqlFormatDialect.Tsql,
            normClasses,
            declaredEdits: [swapWithInteriorComment]);
        check(verifiedInteriorComment.Verified, $"Round 2 C3: Declared span edit with interior block comment verifies cleanly: {verifiedInteriorComment.AbortReason}");

        // Round 2 C4: FlushSuffixes breaks consecutive `--` line comments onto separate lines instead of fusing into one token
        var doubleLineSuffixDoc = Doc.Concat(
            Doc.Text("SELECT 1;"),
            Doc.LineSuffix("-- c1", 2, isLineComment: true),
            Doc.LineSuffix("-- c2", 2, isLineComment: true));
        var printedDoubleSuffix = SqlFormatCore.Print(doubleLineSuffixDoc, new DocPrintConfig(InsertFinalNewline: false));
        check(printedDoubleSuffix.Text == "SELECT 1;  -- c1\n-- c2",
            $"Round 2 C4: Consecutive LineSuffix line comments emit on separate lines: {printedDoubleSuffix.Text}");

        // Round 3 C1: Exact boundary-shift equivalence accepts greedy prefix shifts while keeping tampering rejected
        var rewriteClasses = new FormatEnabledClasses(Layout: true, Casing: true, Normalize: true, Rewrite: true);
        var shiftedAnchorIns = SqlFormatVerifier.Verify(
            "SELECT 1 FROM dbo.T WHERE 1 = 2;",
            "SELECT 1 FROM dbo.T WHERE 1 = 1 AND 1 = 2;",
            SqlFormatDialect.Tsql,
            rewriteClasses,
            declaredEdits: [new DeclaredTokenEdit("rewrite", "whereAnchor", null, "1 = 1 AND")]);
        check(shiftedAnchorIns.Verified, $"Round 3 C1: Greedy-shifted `1 = 1 AND` before `1 = 2` verifies cleanly: {shiftedAnchorIns.AbortReason}");

        var shiftedAnchorDel = SqlFormatVerifier.Verify(
            "SELECT 1 FROM dbo.T WHERE 1 = 1 AND 1 = 2;",
            "SELECT 1 FROM dbo.T WHERE 1 = 2;",
            SqlFormatDialect.Tsql,
            rewriteClasses,
            declaredEdits: [new DeclaredTokenEdit("rewrite", "whereAnchor", "1 = 1 AND", null)]);
        check(shiftedAnchorDel.Verified, $"Round 3 C1: Greedy-shifted `1 = 1 AND` deletion before `1 = 2` verifies cleanly: {shiftedAnchorDel.AbortReason}");

        var shiftedQualIns = SqlFormatVerifier.Verify(
            "SELECT t FROM dbo.T AS t;",
            "SELECT t.t FROM dbo.T AS t;",
            SqlFormatDialect.Tsql,
            rewriteClasses,
            declaredEdits: [new DeclaredTokenEdit("rewrite", "qualifyColumns", null, "t.")]);
        check(shiftedQualIns.Verified, $"Round 3 C1: Greedy-shifted `t.` before column `t` verifies cleanly: {shiftedQualIns.AbortReason}");

        var fakeShiftRejected = SqlFormatVerifier.Verify(
            "SELECT x FROM dbo.T AS t;",
            "SELECT x.t FROM dbo.T AS t;",
            SqlFormatDialect.Tsql,
            rewriteClasses,
            declaredEdits: [new DeclaredTokenEdit("rewrite", "qualifyColumns", null, "t.")]);
        check(!fakeShiftRejected.Verified, "Round 3 C1: Unjustified rotation `t.` -> `.t` after non-matching token `x` is REJECTED");

        // Round 3 C2: Pass 2 introducing parse errors when Pass 1 parsed cleanly causes hard abort
        var pass2ErrorService = new SqlFormatService([new SecondPassParseErrorFormatter(SqlFormatDialect.Tsql)]);
        var pass2ErrorRes = pass2ErrorService.Format(new FormatSqlArgs(
            "SELECT 1;",
            Dialect: Providers.SqlServer,
            Behavior: JsonSerializer.SerializeToElement(new { parseFailurePolicy = "skipStatement", insertFinalNewline = false }, WireJson)));
        check(pass2ErrorRes.Aborted && !pass2ErrorRes.Report.Verified && pass2ErrorRes.FormattedSql == "SELECT 1;",
            "Round 3 C2: Format hard-aborts when Pass 2 encounters parse errors after a clean Pass 1");

        // Round 4 H1: Failed speculative backtracking restores bucketHeads/shiftedHeads cleanly (never corrupting later hunks)
        var r4H1 = SqlFormatVerifier.Verify(
            "SELECT b, t FROM dbo.T AS t;",
            "SELECT t..b, t.t FROM dbo.T AS t;",
            SqlFormatDialect.Tsql,
            rewriteClasses,
            declaredEdits:
            [
                new DeclaredTokenEdit("rewrite", "qualifyColumns", null, "t."),
                new DeclaredTokenEdit("rewrite", "customDot", null, "."),
                new DeclaredTokenEdit("rewrite", "qualifyColumns", null, "t."),
                new DeclaredTokenEdit("rewrite", "altCombined", null, "t..")
            ]);
        // Also test the exact exact-count backtracking case where hunk 0 tries `[t, .]` + `[.]` vs `[t, ., .]` and hunk 1 needs shifted `[t, .]`:
        var r4H1Exact = SqlFormatVerifier.Verify(
            "SELECT t, b, t FROM dbo.T AS t;",
            "SELECT t..t, t.b, t.t FROM dbo.T AS t;",
            SqlFormatDialect.Tsql,
            rewriteClasses,
            declaredEdits:
            [
                new DeclaredTokenEdit("rewrite", "qualifyColumns", null, "t."),
                new DeclaredTokenEdit("rewrite", "qualifyColumns", null, "t."),
                new DeclaredTokenEdit("rewrite", "qualifyColumns", null, "t.."),
            ]);
        check(!r4H1.Verified && r4H1Exact.Verified,
            $"Round 4 H1: Bucket cursor save/restore across speculative backtracking verifies cleanly: {r4H1Exact.AbortReason}");

        // Round 4 M1: Disallow boundary-shifted match after an unshifted edit inside the same hunk (`SELECT b = 1 = a`)
        var r4M1 = SqlFormatVerifier.Verify(
            "SELECT a AS b FROM dbo.T;",
            "SELECT b = 1 = a FROM dbo.T;",
            SqlFormatDialect.Tsql,
            rewriteClasses,
            declaredEdits:
            [
                new DeclaredTokenEdit("normalize", "colAliasStyle", "a AS b", "b = a"),
                new DeclaredTokenEdit("rewrite", "injected", null, "= 1")
            ]);
        check(!r4M1.Verified, "Round 4 M1: Reversed-token smuggling `= 1` -> `1 =` after unshifted `b =` in same hunk is REJECTED");

        // PR #987 Round 3 Should fix 4: Default SqlFormatService() registers AST formatters for BOTH T-SQL and BigQuery
        var defaultAstService = new SqlFormatService();
        var defaultTsqlRes = defaultAstService.Format(new FormatSqlArgs(
            "select a, b from dbo.t where a = 1",
            Dialect: Providers.SqlServer));
        var defaultBqRes = defaultAstService.Format(new FormatSqlArgs(
            "select a, b from ds.t where a = 1",
            Dialect: Providers.BigQuery));
        check(!defaultTsqlRes.Aborted && defaultTsqlRes.Report.Verified && defaultTsqlRes.Report.Idempotent
            && !defaultTsqlRes.Report.InactiveRules.Any(r => r.Reason == "requiresDialectAst")
            && defaultTsqlRes.FormattedSql.Contains('\n')
            && !defaultBqRes.Aborted && defaultBqRes.Report.Verified && defaultBqRes.Report.Idempotent
            && !defaultBqRes.Report.InactiveRules.Any(r => r.Reason == "requiresDialectAst")
            && defaultBqRes.FormattedSql.Contains('\n'),
            $"PR987 R3-SF4: Default SqlFormatService() resolves AST formatters for BOTH sqlserver and bigquery (tsql={defaultTsqlRes.AbortReason ?? "ok"}, bq={defaultBqRes.AbortReason ?? "ok"})");

        // Stack Adv L1: Layout-OFF + T-SQL colAliasStyle='equalsLeft' + colAliasAs='always' never duplicates colAliasAs in inactiveRules
        var l1NoDup = defaultAstService.Format(new FormatSqlArgs(
            "SELECT a AS b FROM dbo.t;",
            Dialect: Providers.SqlServer,
            EnabledClasses: JsonSerializer.SerializeToElement(new { layout = false, casing = false, normalize = true, rewrite = false }, WireJson),
            Options: JsonSerializer.SerializeToElement(new { colAliasStyle = "equalsLeft", colAliasAs = "always" }, WireJson)));
        var colAliasAsEntries = l1NoDup.Report.InactiveRules.Count(r => r.Rule == "colAliasAs");
        check(!l1NoDup.Aborted && colAliasAsEntries == 1,
            $"Stack-Adv-L1: colAliasAs appears once (not duplicated) in report.inactiveRules under Layout-OFF + equalsLeft (count={colAliasAsEntries})");
    }

    private sealed class SecondPassParseErrorFormatter(SqlFormatDialect dialect) : ISqlDialectFormatter
    {
        private int calls;
        public SqlFormatDialect Dialect => dialect;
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
            calls++;
            var hadErr = calls >= 2;
            return new DialectFormatOutput(
                maskedSql,
                [],
                [],
                hadErr ? [new FormatSqlSkippedSpan("parseError", 1, 1, "Simulated Pass 2 parse error")] : [],
                [],
                HadParseErrors: hadErr,
                ParseErrorMessage: hadErr ? "Simulated Pass 2 parse error" : null);
        }
    }

    private sealed class RogueDialectFormatter(SqlFormatDialect dialect, Func<string, string> transform) : ISqlDialectFormatter
    {
        public SqlFormatDialect Dialect => dialect;
        public DialectFormatOutput Format(
            string maskedSql,
            string sentinelPrefix,
            SqlFormatResolvedOptions options,
            FormatEnabledClasses enabledClasses,
            FormatBehaviorOptions behavior,
            IReadOnlySet<string> disabledRules,
            DocPrintConfig printConfig,
            CancellationToken cancellationToken,
            SqlFormatCatalogMetadata? metadata = null) =>
            new(transform(maskedSql), [], [], [], [], HadParseErrors: false);
    }

    private sealed class SimpleIndentDialectFormatter(SqlFormatDialect dialect) : ISqlDialectFormatter
    {
        public SqlFormatDialect Dialect => dialect;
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
            var lines = maskedSql.Replace("\r\n", "\n").Split('\n')
                .Select(l => l.Trim()
                    .Replace("select ", "SELECT ", StringComparison.Ordinal)
                    .Replace("from ", "FROM ", StringComparison.Ordinal))
                .ToArray();
            var parts = new List<Doc>();
            for (var i = 0; i < lines.Length; i++)
            {
                if (i > 0) parts.Add(Doc.HardLine);
                parts.Add(Doc.Text(lines[i]));
            }
            var printed = SqlFormatCore.Print(Doc.Concat(parts), printConfig);
            return new DialectFormatOutput(printed.Text, [], [], [], [], HadParseErrors: false);
        }
    }
}
