using System.Text;
using Varia.Backend.BigQuery;

namespace Varia.Backend.Language.Formatting.BigQueryFormatterRules;

/// <summary>
/// Formats GoogleSQL DML (<c>INSERT</c>, <c>UPDATE</c>, <c>DELETE</c>, <c>MERGE</c>),
/// DDL (<c>CREATE TABLE/VIEW/FUNCTION/PROCEDURE</c>, <c>PARTITION BY</c>, <c>CLUSTER BY</c>,
/// <c>OPTIONS (...)</c>, verbatim JS UDF bodies), and scripting statements
/// (<c>DECLARE</c>, <c>SET</c>, <c>BEGIN...END</c>, <c>EXCEPTION</c>, <c>IF</c>, <c>LOOP</c>,
/// <c>WHILE</c>, <c>FOR</c>, <c>REPEAT</c>, <c>CASE</c>, <c>CALL</c>, <c>EXECUTE IMMEDIATE</c>, <c>RAISE</c>).
/// </summary>
internal static class BqDmlDdlScriptFormatter
{
    /// <summary>
    /// Formats a list of statements (either top-level script or inside a scripting block),
    /// handling blank lines between statements, consecutive <c>SET</c>/<c>DECLARE</c> alignment (<c>alignEquals</c>),
    /// fail-closed verbatim <see cref="GoogleSqlUnparsedStatement"/> preservation, and BigQuery semicolon rules.
    /// </summary>
    public static Doc FormatStatementSequence(
        BqFormatContext ctx,
        IReadOnlyList<GoogleSqlStatementNode> statements,
        bool isTopLevel,
        GoogleSqlToken? nextTokenAfterSequence = null)
    {
        if (statements.Count == 0) return Doc.Empty;

        var parts = new List<Doc>(statements.Count * 3);
        var i = 0;
        while (i < statements.Count)
        {
            ctx.Tick();

            if (i > 0)
            {
                if (isTopLevel)
                {
                    var blanks = Math.Min(ctx.Options.BlankBetweenStatements, ctx.Options.MaxBlankLines);
                    // Keep consecutive DECLARE/SET statements compact when no blank line separated them in source
                    var bothSimpleDeclOrSet = IsSimpleDeclareOrSet(statements[i - 1]) && IsSimpleDeclareOrSet(statements[i]);
                    var sourceHadBlank = BqLayoutHelpers.LastToken(statements[i - 1]) is { } pl
                        && BqLayoutHelpers.FirstToken(statements[i]) is { } cf
                        && BqLayoutHelpers.HasBlankLineBetween(pl, cf);
                    if (bothSimpleDeclOrSet && !sourceHadBlank)
                        parts.Add(Doc.HardLine);
                    else
                        parts.Add(blanks > 0 ? Doc.BlankLines(blanks) : Doc.HardLine);
                }
                else
                {
                    var sourceHadBlank = BqLayoutHelpers.LastToken(statements[i - 1]) is { } pl
                        && BqLayoutHelpers.FirstToken(statements[i]) is { } cf
                        && BqLayoutHelpers.HasBlankLineBetween(pl, cf);
                    parts.Add(sourceHadBlank && ctx.Options.MaxBlankLines > 0 ? Doc.BlankLines(1) : Doc.HardLine);
                }
            }

            // Consecutive single-line SET statements aligned with `alignEquals`
            if (!(ctx.VerifyPerStatement && isTopLevel)
                && ctx.Options.AlignEquals && statements[i] is GoogleSqlSetStatement
                && TryFormatAlignedSetRun(ctx, statements, i, isTopLevel, nextTokenAfterSequence, out var alignedSetDoc, out var consumedSets))
            {
                parts.Add(alignedSetDoc);
                i += consumedSets;
                continue;
            }

            // Consecutive single-line DECLARE ... DEFAULT statements aligned with `alignEquals`
            if (!(ctx.VerifyPerStatement && isTopLevel)
                && ctx.Options.AlignEquals && statements[i] is GoogleSqlDeclareStatement { DefaultKeyword: not null }
                && TryFormatAlignedDeclareRun(ctx, statements, i, isTopLevel, nextTokenAfterSequence, out var alignedDeclDoc, out var consumedDecls))
            {
                parts.Add(alignedDeclDoc);
                i += consumedDecls;
                continue;
            }

            var isLastInSequence = i == statements.Count - 1;
            var isFinalTopLevel = isTopLevel && isLastInSequence;
            var nextTok = isLastInSequence ? nextTokenAfterSequence : BqLayoutHelpers.FirstToken(statements[i + 1]);
            var stmt = statements[i];

            if (isTopLevel && ctx.VerifyPerStatement && stmt is not GoogleSqlUnparsedStatement)
            {
                var stmtCp = ctx.Checkpoint();
                var nextStartsWithProtected = BqLayoutHelpers.StartsWithProtectedSpan(ctx, nextTok);
                var stmtDoc = ctx.TestStatementOverride?.Invoke(stmt, i)
                    ?? FormatStatement(ctx, stmt, isFinalTopLevel, nextTok);
                if (!VerifySingleFormattedStatement(ctx, stmt, i, stmtDoc, stmtCp, isFinalTopLevel, nextStartsWithProtected))
                {
                    ctx.Rollback(stmtCp);
                    // The kept text starts with the statement's leading comments; the span's line is its first token's.
                    var kept = stmt.ToFullText().Trim();
                    var fromFirstToken = BqLayoutHelpers.TextFromFirstToken(stmt);
                    var anchorId = ctx.NextOutputAnchorId();
                    stmtDoc = Doc.AnchoredVerbatim(kept, anchorId, kept.EndsWith(fromFirstToken, StringComparison.Ordinal) ? kept.Length - fromFirstToken.Length : 0);
                    ctx.SkippedSpans.Add(new FormatSqlSkippedSpan(
                        "unsupportedConstruct",
                        stmt.Span.StartLine,
                        stmt.Span.EndLine,
                        "Statement fell back to token-preserving formatting after verification mismatch.",
                        OutputAnchorId: anchorId));
                }
                parts.Add(stmtDoc);
            }
            else
            {
                var stmtDoc = isTopLevel && ctx.TestStatementOverride is not null
                    ? (ctx.TestStatementOverride(stmt, i) ?? FormatStatement(ctx, stmt, isFinalTopLevel, nextTok))
                    : FormatStatement(ctx, stmt, isFinalTopLevel, nextTok);
                parts.Add(stmtDoc);
            }
            i++;
        }

        return Doc.Concat(parts);
    }

    private static bool IsSimpleDeclareOrSet(GoogleSqlStatementNode stmt) =>
        stmt is GoogleSqlDeclareStatement or GoogleSqlSetStatement;

    private static bool VerifySingleFormattedStatement(
        BqFormatContext ctx,
        GoogleSqlStatementNode stmt,
        int stmtIndex,
        Doc stmtDoc,
        BqFormatContext.CheckpointState stmtCp,
        bool isFinalTopLevel,
        bool nextTokenStartsWithProtectedSpan)
    {
        var stmtPrintConfig = ctx.PrintConfig with
        {
            BaseIndent = "",
            InsertFinalNewline = false,
            AllowEofLineComment = isFinalTopLevel ? ctx.PrintConfig.AllowEofLineComment : true,
            DocumentHasTemplateSentinels = ctx.HasTemplateSentinels
        };

        var printed = SqlFormatCore.Print(stmtDoc, stmtPrintConfig, ctx.CancellationToken);
        var stmtEdits = new List<DeclaredTokenEdit>(
            (ctx.DeclaredEdits.Count - stmtCp.DeclaredEditsCount) + (printed.CommentEdits?.Count ?? 0));
        for (var k = stmtCp.DeclaredEditsCount; k < ctx.DeclaredEdits.Count; k++)
            stmtEdits.Add(ctx.DeclaredEdits[k]);
        if (printed.CommentEdits is { Count: > 0 })
        {
            foreach (var (rule, before, after) in printed.CommentEdits)
                stmtEdits.Add(new DeclaredTokenEdit("normalize", rule, before, after));
        }

        var origMasked = stmt.ToFullText().Trim();
        var fmtMasked = printed.Text;
        var hasSentinels = ctx.SentinelMask is { Entries.Count: > 0 };
        var origCheck = hasSentinels
            ? SqlFormatSentinels.Restore(origMasked, ctx.SentinelMask!).RestoredSql
            : origMasked;
        var fmtCheck = hasSentinels
            ? SqlFormatSentinels.Restore(fmtMasked, ctx.SentinelMask!).RestoredSql
            : fmtMasked;

        var res = SqlFormatVerifier.Verify(
            origCheck,
            fmtCheck,
            SqlFormatDialect.BigQuery,
            ctx.Classes,
            declaredEdits: stmtEdits.Count > 0 ? stmtEdits : null,
            formatAgain: firstCheck =>
            {
                if (string.Equals(origCheck, firstCheck, StringComparison.Ordinal) && ctx.TestStatementOverride is null)
                    return new SecondPassOutcome(firstCheck, Aborted: false);

                var reMask = hasSentinels
                    ? SqlFormatSentinels.Mask(
                        firstCheck,
                        SqlFormatDialect.BigQuery,
                        ctx.CancellationToken,
                        startsAfterCode: stmtIndex > 0 || !ctx.PrintConfig.RangeStartsAtStatementBoundary)
                    : null;
                var reInput = reMask is not null ? reMask.MaskedSql : firstCheck;
                var rePrefix = reMask is not null ? reMask.Prefix : ctx.SentinelPrefix;

                var reScript = GoogleSqlParser.Parse(
                    reInput,
                    new GoogleSqlParserOptions(MaxInputLength: Math.Max(GoogleSqlParser.DefaultMaxInputLength, reInput.Length)));
                if (reScript.HasErrors || reScript.HasUnparsedStatements || reScript.Statements.Count != 1)
                    return new SecondPassOutcome(firstCheck, Aborted: true, IntroducedParseErrors: true);

                var reCtx = new BqFormatContext(
                    reScript,
                    rePrefix,
                    ctx.Options,
                    ctx.Classes,
                    ctx.Behavior,
                    ctx.DisabledRules,
                    stmtPrintConfig,
                    ctx.CancellationToken,
                    ctx.Metadata,
                    reMask,
                    verifyPerStatement: false,
                    testStatementOverride: ctx.TestStatementOverride);
                reCtx.CopyDeclarationsFrom(ctx);

                var reStmt = reScript.Statements[0];
                var reDoc = reCtx.TestStatementOverride?.Invoke(reStmt, stmtIndex)
                    ?? FormatStatement(reCtx, reStmt, isFinalTopLevel, nextToken: null, nextTokenStartsWithProtectedSpan: nextTokenStartsWithProtectedSpan);
                if (BqLayoutHelpers.HasLeadingComment(reScript.EndOfFile))
                {
                    reDoc = Doc.Concat(
                        reDoc,
                        BqLayoutHelpers.BreakBeforeEofComments(reCtx, reScript),
                        BigQueryFormatter.EmitEofComments(reCtx, reScript.EndOfFile));
                }

                var rePrinted = SqlFormatCore.Print(reDoc, stmtPrintConfig, ctx.CancellationToken);
                var reOut = reMask is { Entries.Count: > 0 }
                    ? SqlFormatSentinels.Restore(rePrinted.Text, reMask).RestoredSql
                    : rePrinted.Text;
                return new SecondPassOutcome(reOut, Aborted: false);
            },
            cancellationToken: ctx.CancellationToken,
            verifySentinelProtectedSpans: hasSentinels);

        return res.Verified;
    }

    private static bool TryFormatAlignedSetRun(
        BqFormatContext ctx,
        IReadOnlyList<GoogleSqlStatementNode> statements,
        int startIndex,
        bool isTopLevel,
        GoogleSqlToken? nextTokenAfterSequence,
        out Doc result,
        out int count)
    {
        result = Doc.Empty;
        count = 0;

        var end = startIndex;
        while (end < statements.Count && statements[end] is GoogleSqlSetStatement)
        {
            if (end > startIndex)
            {
                var prevLast = BqLayoutHelpers.LastToken(statements[end - 1]);
                var curFirst = BqLayoutHelpers.FirstToken(statements[end]);
                if (prevLast is not null && curFirst is not null && BqLayoutHelpers.HasBlankLineBetween(prevLast, curFirst))
                    break;
                if (curFirst is not null && BqLayoutHelpers.HasLeadingComment(curFirst))
                    break;
            }
            end++;
        }

        count = end - startIndex;
        if (count < 2) return false;

        // Validate all can render without comments on `=` BEFORE building (H5)
        // R8-H2: Do NOT pre-reject trailing line comments on st.Value; TryRenderDocFlatWithSuffix +
        // BuildStatementRhsWithSemicolon handle trailing comments identically across `;` insertion/omission!
        for (var k = startIndex; k < end; k++)
        {
            var st = (GoogleSqlSetStatement)statements[k];
            if (BqLayoutHelpers.HasAnyComment(st.EqualsToken)
                || BqLayoutHelpers.ContainsCommentWithNewline(st.Target))
                return false;
        }

        // Pre-build each SET statement ONCE (zero duplicate edits, zero ToFullText fallback!)
        // L2: Split leading comments at the last forced break so standalone comments hoist above Doc.AlignTable
        // while any same-line inline block comment (`-- header\n/* note */ SET a = 1;`) stays inside row 0's lhsDoc!
        var firstSet = (GoogleSqlSetStatement)statements[startIndex];
        var (hoistedLead, inlineLead) = BqLayoutHelpers.SplitLeadingCommentsAtLastBreak(
            BqLayoutHelpers.EmitLeadingComments(ctx, firstSet.SetKeyword));

        var ectx = new BqExpressionFormatter.ExprContext(AllowQualifyBareColumns: false);
        var built = new List<(Doc LhsDoc, Doc RhsDoc, Doc FullDoc)>(count);
        for (var k = startIndex; k < end; k++)
        {
            var st = (GoogleSqlSetStatement)statements[k];
            var isLastInSeq = k == statements.Count - 1;
            var isFinalTop = isTopLevel && isLastInSeq;
            var nextTok = isLastInSeq ? nextTokenAfterSequence : BqLayoutHelpers.FirstToken(statements[k + 1]);
            var setKwDoc = k == startIndex
                ? (inlineLead is EmptyDoc
                    ? Doc.Concat(Doc.Text(BqTokenRules.FormatKeyword(ctx, st.SetKeyword)), BqLayoutHelpers.EmitTrailingComments(ctx, st.SetKeyword))
                    : Doc.Concat(inlineLead, Doc.Text(BqTokenRules.FormatKeyword(ctx, st.SetKeyword)), BqLayoutHelpers.EmitTrailingComments(ctx, st.SetKeyword)))
                : BqLayoutHelpers.EmitToken(ctx, st.SetKeyword, BqTokenRules.FormatKeyword(ctx, st.SetKeyword));
            var targetDoc = BqExpressionFormatter.FormatExpression(ctx, st.Target, ectx);
            var valueDoc = BqExpressionFormatter.FormatExpression(ctx, st.Value, ectx);
            var semiDoc = EmitStatementSemicolon(ctx, st.Semicolon, isFinalTop, BqLayoutHelpers.LastToken(st.Value), nextTok);
            var lhsDoc = Doc.Concat(setKwDoc, Doc.Text(" "), targetDoc);
            var rhsDoc = BuildStatementRhsWithSemicolon(valueDoc, semiDoc);
            var (beforeEq, afterEq) = BqExpressionFormatter.OperatorPadding(
                ctx, "assignment", BqLayoutHelpers.LastToken(st.Target), st.EqualsToken, st.EqualsToken, BqLayoutHelpers.FirstToken(st.Value));
            var fullDoc = Doc.Concat(lhsDoc, Doc.Text(beforeEq), BqLayoutHelpers.EmitToken(ctx, st.EqualsToken, "="), Doc.Text(afterEq), rhsDoc);
            built.Add((lhsDoc, rhsDoc, fullDoc));
        }

        var rows = new List<AlignRow>(count);
        var pendingBlockEdits = new List<(string Rule, string Before, string After)>();
        var allFlat = true;
        for (var i = 0; i < built.Count; i++)
        {
            var (lhsDoc, rhsDoc, _) = built[i];
            var allowConvertEnd = i < built.Count - 1 || ctx.PrintConfig.AllowEofLineComment;
            if (!BqLayoutHelpers.TryRenderDocFlat(lhsDoc, out var lhsFlat, pendingBlockEdits, allowFill: false, ctx: ctx)
                || !BqLayoutHelpers.TryRenderDocFlatWithSuffix(rhsDoc, out var rhsFlat, out var trail, out var gap, pendingBlockEdits, allowConvertEndBlock: allowConvertEnd, allowFill: false, ctx: ctx, ownLine: BqLayoutHelpers.OwnLineComments.Reject))
            {
                allFlat = false;
                break;
            }
            rows.Add(new AlignDataRow(lhsFlat, "=", rhsFlat, trail, gap));
        }

        if (allFlat)
        {
            foreach (var (rule, before, after) in pendingBlockEdits)
                ctx.RecordEdit("normalize", rule, before, after);
            var aligned = Doc.AlignTable(rows, ctx.Options.MaxAlignmentPadding, ctx.Options.AlignOutlierPolicy);
            result = hoistedLead is not EmptyDoc ? Doc.Concat(hoistedLead, aligned) : aligned;
            return true;
        }

        // Unaligned fallback reusing already-built FullDocs (zero duplicate edits, zero ToFullText!)
        var fallback = new List<Doc>(count * 2 + 1);
        if (hoistedLead is not EmptyDoc) fallback.Add(hoistedLead);
        for (var i = 0; i < built.Count; i++)
        {
            if (i > 0) fallback.Add(Doc.HardLine);
            fallback.Add(built[i].FullDoc);
        }
        result = Doc.Concat(fallback);
        return true;
    }

    private static bool TryFormatAlignedDeclareRun(
        BqFormatContext ctx,
        IReadOnlyList<GoogleSqlStatementNode> statements,
        int startIndex,
        bool isTopLevel,
        GoogleSqlToken? nextTokenAfterSequence,
        out Doc result,
        out int count)
    {
        result = Doc.Empty;
        count = 0;

        var end = startIndex;
        while (end < statements.Count && statements[end] is GoogleSqlDeclareStatement { DefaultKeyword: not null })
        {
            if (end > startIndex)
            {
                var prevLast = BqLayoutHelpers.LastToken(statements[end - 1]);
                var curFirst = BqLayoutHelpers.FirstToken(statements[end]);
                if (prevLast is not null && curFirst is not null && BqLayoutHelpers.HasBlankLineBetween(prevLast, curFirst))
                    break;
                if (curFirst is not null && BqLayoutHelpers.HasLeadingComment(curFirst))
                    break;
            }
            end++;
        }

        count = end - startIndex;
        if (count < 2) return false;

        for (var k = startIndex; k < end; k++)
        {
            var decl = (GoogleSqlDeclareStatement)statements[k];
            if (BqLayoutHelpers.HasAnyComment(decl.DefaultKeyword!))
                return false;
            if (decl.Type is not null && BqLayoutHelpers.ContainsCommentWithNewline(decl.Type))
                return false;
        }

        // Pre-build each DECLARE statement ONCE (H5: zero duplicate edits, zero ToFullText! L2: split at last forced break!)
        var firstDecl = (GoogleSqlDeclareStatement)statements[startIndex];
        var (hoistedLead, inlineLead) = BqLayoutHelpers.SplitLeadingCommentsAtLastBreak(
            BqLayoutHelpers.EmitLeadingComments(ctx, firstDecl.DeclareKeyword));

        var ectx = new BqExpressionFormatter.ExprContext(AllowQualifyBareColumns: false);
        var built = new List<(Doc LhsDoc, string DefaultKw, Doc RhsDoc, Doc FullDoc)>(count);
        for (var k = startIndex; k < end; k++)
        {
            var decl = (GoogleSqlDeclareStatement)statements[k];
            var isFinalTop = isTopLevel && k == statements.Count - 1;
            var declKwDoc = k == startIndex
                ? (inlineLead is EmptyDoc
                    ? Doc.Concat(Doc.Text(BqTokenRules.FormatKeyword(ctx, decl.DeclareKeyword)), BqLayoutHelpers.EmitTrailingComments(ctx, decl.DeclareKeyword))
                    : Doc.Concat(inlineLead, Doc.Text(BqTokenRules.FormatKeyword(ctx, decl.DeclareKeyword)), BqLayoutHelpers.EmitTrailingComments(ctx, decl.DeclareKeyword)))
                : BqLayoutHelpers.EmitToken(ctx, decl.DeclareKeyword, BqTokenRules.FormatKeyword(ctx, decl.DeclareKeyword));
            var leftParts = new List<Doc>(8) { declKwDoc, Doc.Text(" ") };
            for (var v = 0; v < decl.Variables.Count; v++)
            {
                var item = decl.Variables[v];
                leftParts.Add(BqLayoutHelpers.EmitToken(ctx, item.Identifier, BqTokenRules.FormatIdentifierToken(ctx, item.Identifier, allowIdentCase: false)));
                if (v < decl.Variables.Count - 1)
                    leftParts.Add(BqLayoutHelpers.EmitInlineComma(ctx, item.TrailingComma, decl.Variables[v + 1].Identifier));
            }
            if (decl.Type is not null)
            {
                leftParts.Add(Doc.Text(" "));
                leftParts.Add(BqExpressionFormatter.FormatType(ctx, decl.Type));
            }
            var lhsDoc = Doc.Concat(leftParts);
            var defaultKw = BqTokenRules.FormatKeyword(ctx, decl.DefaultKeyword!);
            var defaultExprDoc = BqExpressionFormatter.FormatExpression(ctx, decl.DefaultExpression!, ectx);
            var isLastInSeq = k == statements.Count - 1;
            var nextTok = isLastInSeq ? nextTokenAfterSequence : BqLayoutHelpers.FirstToken(statements[k + 1]);
            var semiDoc = EmitStatementSemicolon(ctx, decl.Semicolon, isFinalTop, BqLayoutHelpers.LastToken(decl.DefaultExpression!), nextTok);
            var rhsDoc = BuildStatementRhsWithSemicolon(defaultExprDoc, semiDoc);
            var fullDoc = Doc.Concat(lhsDoc, Doc.Text(" "), BqLayoutHelpers.EmitToken(ctx, decl.DefaultKeyword!, defaultKw), Doc.Text(" "), rhsDoc);
            built.Add((lhsDoc, defaultKw, rhsDoc, fullDoc));
        }

        var rows = new List<AlignRow>(count);
        var pendingBlockEdits = new List<(string Rule, string Before, string After)>();
        var allFlat = true;
        for (var i = 0; i < built.Count; i++)
        {
            var (lhsDoc, defaultKw, rhsDoc, _) = built[i];
            var allowConvertEnd = i < built.Count - 1 || ctx.PrintConfig.AllowEofLineComment;
            if (!BqLayoutHelpers.TryRenderDocFlat(lhsDoc, out var lhsFlat, pendingBlockEdits, allowFill: false, ctx: ctx)
                || !BqLayoutHelpers.TryRenderDocFlatWithSuffix(rhsDoc, out var rhsFlat, out var trail, out var gap, pendingBlockEdits, allowConvertEndBlock: allowConvertEnd, allowFill: false, ctx: ctx, ownLine: BqLayoutHelpers.OwnLineComments.Reject))
            {
                allFlat = false;
                break;
            }
            rows.Add(new AlignDataRow(lhsFlat, defaultKw, rhsFlat, trail, gap));
        }

        if (allFlat)
        {
            foreach (var (rule, before, after) in pendingBlockEdits)
                ctx.RecordEdit("normalize", rule, before, after);
            var aligned = Doc.AlignTable(rows, ctx.Options.MaxAlignmentPadding, ctx.Options.AlignOutlierPolicy);
            result = hoistedLead is not EmptyDoc ? Doc.Concat(hoistedLead, aligned) : aligned;
            return true;
        }

        var fallback = new List<Doc>(count * 2 + 1);
        if (hoistedLead is not EmptyDoc) fallback.Add(hoistedLead);
        for (var i = 0; i < built.Count; i++)
        {
            if (i > 0) fallback.Add(Doc.HardLine);
            fallback.Add(built[i].FullDoc);
        }
        result = Doc.Concat(fallback);
        return true;
    }

    private static Doc BuildStatementRhsWithSemicolon(Doc valueDoc, Doc semiDoc)
    {
        // R8-H2 & R9-M1: Hoist a trailing LineSuffixDoc off valueDoc to AFTER semiDoc ONLY when semiDoc is a bare
        // comment-free `;` (`Doc.Text(";")`) so comments on `st.Semicolon` are never reordered past `valTrail`!
        if (semiDoc is TextDoc { Value: ";" } && valueDoc.HasForcedBreak)
        {
            var (valCore, valTrail) = BqLayoutHelpers.SplitTrailingCommentDoc(valueDoc);
            if (valTrail is LineSuffixDoc)
                return Doc.Concat(valCore, semiDoc, valTrail);
        }
        return Doc.Concat(valueDoc, semiDoc);
    }

    public static Doc FormatStatement(
        BqFormatContext ctx,
        GoogleSqlStatementNode stmt,
        bool isFinalTopLevel,
        GoogleSqlToken? nextToken = null,
        bool nextTokenStartsWithProtectedSpan = false)
    {
        ctx.Tick();
        BqFormatContext.EnsureStack();
        if (stmt is GoogleSqlUnparsedStatement unparsed)
        {
            // Emit unparsed statement verbatim (preserve exact tokens and interior trivia!)
            var anchorId = ctx.NextOutputAnchorId();
            ctx.SkippedSpans.Add(new FormatSqlSkippedSpan(
                "parseError",
                unparsed.Span.StartLine,
                unparsed.Span.EndLine,
                unparsed.Reason.Message,
                OutputAnchorId: anchorId));
            return FormatUnparsedVerbatim(ctx, unparsed, anchorId);
        }

        if (stmt is GoogleSqlEmptyStatement empty)
        {
            return BqLayoutHelpers.EmitToken(ctx, empty.SemicolonToken, ";");
        }

        var bodyLastToken = stmt.Semicolon is null ? BqLayoutHelpers.LastToken(stmt) : null;
        var codeBeforeSemi = stmt.Semicolon is { } sc && BqLayoutHelpers.HasCommentOnlyAfter(sc) && ReferenceEquals(BqLayoutHelpers.LastToken(stmt), sc)
            ? BqLayoutHelpers.TokenBeforeLast(stmt)
            : null;
        // Whether the `;` prints right after the statement's last code token, previewed (its edits rolled back) before the
        // body lays out: list layouts depend on it (BqLayoutHelpers.LineCommentMovesPastFinalComma).
        var cp = ctx.Checkpoint();
        var semiPreview = EmitStatementSemicolon(ctx, stmt.Semicolon, isFinalTopLevel, bodyLastToken, nextToken, nextTokenStartsWithProtectedSpan, codeBeforeSemi);
        ctx.Rollback(cp);
        var outerBeforeSemi = ctx.TokenBeforeStatementSemicolon;
        var outerCodeBeforeSemi = ctx.CodeBeforeStatementSemicolonToken;
        var outerBreak = ctx.BreakBeforeStatementSemicolon;
        var semiFollows = BqLayoutHelpers.StartsWithSemicolon(semiPreview);
        ctx.TokenBeforeStatementSemicolon = semiFollows ? BqLayoutHelpers.LastToken(stmt, skip: stmt.Semicolon is null ? 0 : 1) : null;
        ctx.CodeBeforeStatementSemicolonToken = semiFollows ? BqLayoutHelpers.LastToken(stmt, skip: stmt.Semicolon is null ? 1 : 2) : null;
        ctx.BreakBeforeStatementSemicolon = false;
        Doc body;
        bool breakBeforeSemi;
        try
        {
            body = FormatStatementBody(ctx, stmt);
            breakBeforeSemi = ctx.BreakBeforeStatementSemicolon;
        }
        finally
        {
            ctx.TokenBeforeStatementSemicolon = outerBeforeSemi;
            ctx.CodeBeforeStatementSemicolonToken = outerCodeBeforeSemi;
            ctx.BreakBeforeStatementSemicolon = outerBreak;
        }

        var semi = EmitStatementSemicolon(ctx, stmt.Semicolon, isFinalTopLevel, bodyLastToken, nextToken, nextTokenStartsWithProtectedSpan, codeBeforeSemi);
        return breakBeforeSemi && semi is not EmptyDoc ? Doc.Concat(body, Doc.HardLine, semi) : Doc.Concat(body, semi);
    }

    private static Doc FormatStatementBody(BqFormatContext ctx, GoogleSqlStatementNode stmt) =>
        stmt switch
        {
            GoogleSqlQueryStatement qs => BqQueryFormatter.FormatQuery(ctx, qs.Query, isCteOrSubquery: false),
            GoogleSqlInsertStatement ins => FormatInsert(ctx, ins),
            GoogleSqlUpdateStatement upd => FormatUpdate(ctx, upd),
            GoogleSqlDeleteStatement del => FormatDelete(ctx, del),
            GoogleSqlMergeStatement merge => FormatMerge(ctx, merge),
            GoogleSqlCreateStatement create => FormatCreate(ctx, create),
            GoogleSqlUtilityStatement util => FormatUtility(ctx, util),
            GoogleSqlDeclareStatement decl => FormatDeclare(ctx, decl),
            GoogleSqlSetStatement set => FormatSet(ctx, set),
            GoogleSqlTransactionStatement tx => FormatTransaction(ctx, tx),
            GoogleSqlBeginEndStatement begin => FormatBeginEnd(ctx, begin),
            GoogleSqlIfStatement ifStmt => FormatIf(ctx, ifStmt),
            GoogleSqlLoopStatement loop => FormatLoop(ctx, loop),
            GoogleSqlWhileStatement wh => FormatWhile(ctx, wh),
            GoogleSqlForStatement forStmt => FormatFor(ctx, forStmt),
            GoogleSqlRepeatStatement rep => FormatRepeat(ctx, rep),
            GoogleSqlCaseStatement cs => FormatCaseStmt(ctx, cs),
            GoogleSqlCallStatement call => FormatCall(ctx, call),
            GoogleSqlExecuteImmediateStatement exec => FormatExecuteImmediate(ctx, exec),
            GoogleSqlRaiseStatement raise => FormatRaise(ctx, raise),
            GoogleSqlControlFlowStatement cf => FormatControlFlow(ctx, cf),
            _ => Doc.Verbatim(stmt.ToFullText().Trim())
        };

    private static Doc FormatUnparsedVerbatim(BqFormatContext ctx, GoogleSqlUnparsedStatement unparsed, int anchorId)
    {
        // Keep leading comments before the unparsed statement cleanly formatted/preserved,
        // and emit the unparsed token span verbatim so nothing inside is mutated!
        var sb = new StringBuilder();
        var tokens = unparsed.Tokens;
        Doc lead = Doc.Empty;
        for (var i = 0; i < tokens.Count; i++)
        {
            var tok = tokens[i];
            if (i == 0)
            {
                lead = BqLayoutHelpers.EmitLeadingComments(ctx, tok);
                sb.Append(tok.Text);
                foreach (var tr in tok.TrailingTrivia) sb.Append(tr.Text);
            }
            else
            {
                tok.AppendFullText(sb);
            }
        }
        if (unparsed.Semicolon is { } semi)
        {
            foreach (var tr in semi.LeadingTrivia) sb.Append(tr.Text);
            sb.Append(semi.Text);
            return Doc.Concat(lead, Doc.AnchoredVerbatim(sb.ToString().TrimEnd(), anchorId), BqLayoutHelpers.EmitTrailingComments(ctx, semi));
        }
        return Doc.Concat(lead, Doc.AnchoredVerbatim(sb.ToString().TrimEnd(), anchorId));
    }

    /// <summary>
    /// BigQuery semicolon discipline:
    /// - Inter-statement and block-statement semicolons are NEVER dropped!
    /// - Under <c>finalOptional</c>, ONLY the final top-level statement at the true end of the document
    ///   (not followed by a range suffix or a <c>-- fmt: off</c>/<c>skip</c> span) omits its semicolon.
    /// - Under <c>always</c>, any missing semicolon is appended UNLESS it sits directly adjacent to a
    ///   <c>-- fmt: skip</c>/<c>off</c> protected span (which may already contain the statement's <c>;</c> or tail)
    ///   OR sits at the end of a range slice that does not cleanly span to the end of the document.
    /// - Under <c>preserve</c> or <c>onlyWhereRequired</c> (T-SQL-only no-op), existing semicolons stay as-is.
    /// </summary>
    public static Doc EmitStatementSemicolon(
        BqFormatContext ctx,
        GoogleSqlToken? sourceSemi,
        bool isFinalTopLevel,
        GoogleSqlToken? stmtLastToken = null,
        GoogleSqlToken? nextToken = null,
        bool nextTokenStartsWithProtectedSpan = false,
        GoogleSqlToken? codeBeforeSemi = null)
    {
        var mode = ctx.CanNormalize("semicolons") ? ctx.Options.Semicolons : "preserve";
        codeBeforeSemi ??= stmtLastToken;
        var nextHasProtected = nextTokenStartsWithProtectedSpan || BqLayoutHelpers.StartsWithProtectedSpan(ctx, nextToken);
        var adjacentProtectedSpan = BqLayoutHelpers.EndsWithProtectedSpan(ctx, stmtLastToken)
            || nextHasProtected;
        var isTrueDocumentEnd = isFinalTopLevel
            && (!ctx.PrintConfig.IsRange || ctx.PrintConfig.RangeReachesDocumentEnd)
            && !BqLayoutHelpers.EndsWithProtectedSpan(ctx, sourceSemi)
            && !BqLayoutHelpers.EndsWithProtectedSpan(ctx, stmtLastToken)
            && !nextHasProtected;

        if (mode == "always")
        {
            if (sourceSemi is not null)
                return BqLayoutHelpers.EmitSeparatorToken(ctx, sourceSemi, ";", codeBeforeSemi);
            if (adjacentProtectedSpan)
                return Doc.Empty;
            // MF1: Never append a final `;` to a dbt/Jinja/Dataform templated model (wrapped in CREATE ... AS (...)).
            if (isFinalTopLevel && ctx.HasTemplateSentinels)
                return Doc.Empty;
            if (isFinalTopLevel && ctx.PrintConfig.IsRange
                && (!ctx.PrintConfig.RangeReachesDocumentEnd || !ctx.PrintConfig.RangeStartsAtStatementBoundary))
                return Doc.Empty;
            ctx.RecordEdit("normalize", "semicolons", null, ";");
            return Doc.Text(";");
        }

        if (mode == "finalOptional")
        {
            if (isTrueDocumentEnd)
            {
                if (sourceSemi is not null)
                {
                    ctx.RecordEdit("normalize", "semicolons", ";", null);
                    // Nothing follows the dropped `;`, so the line break (or blank lines) after a comment above it
                    // would end the text with a blank line that the next pass trims.
                    var comments = BqLayoutHelpers.EmitOmittedTokenComments(ctx, sourceSemi, endsScript: true);
                    return comments is ConcatDoc { Parts: [.., LineDoc { Hard: true } or BlankLinesDoc] } c && !BqLayoutHelpers.HasTrailingComment(sourceSemi)
                        ? Doc.Concat(c.Parts.Take(c.Parts.Count - 1).ToList())
                        : comments;
                }
                return Doc.Empty;
            }
            // Inter-statement, inside block, or range ending before document end: NEVER drop!
            if (sourceSemi is not null)
                return BqLayoutHelpers.EmitSeparatorToken(ctx, sourceSemi, ";", codeBeforeSemi);
            return Doc.Empty;
        }

        // preserve / onlyWhereRequired (no-op on BigQuery)
        return sourceSemi is not null ? BqLayoutHelpers.EmitSeparatorToken(ctx, sourceSemi, ";", codeBeforeSemi) : Doc.Empty;
    }

    // ── DML ──

    private static Doc FormatInsert(BqFormatContext ctx, GoogleSqlInsertStatement ins)
    {
        var parts = new List<Doc>(16)
        {
            BqLayoutHelpers.EmitToken(ctx, ins.InsertKeyword, BqTokenRules.FormatKeyword(ctx, ins.InsertKeyword))
        };
        if (ins.IntoKeyword is not null)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, ins.IntoKeyword, BqTokenRules.FormatKeyword(ctx, ins.IntoKeyword)));
        }
        parts.Add(Doc.Text(" "));
        parts.Add(EmitTableNameNode(ctx, ins.Target));

        if (ins.OpenColumnsParen is not null && ins.CloseColumnsParen is not null)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, ins.OpenColumnsParen, "("));
            var colSpecs = new List<BqLayoutHelpers.ListItemSpec>(ins.Columns.Count);
            foreach (var c in ins.Columns)
            {
                colSpecs.Add(new BqLayoutHelpers.ListItemSpec(
                    BqLayoutHelpers.EmitToken(ctx, c.Identifier, BqTokenRules.FormatIdentifierToken(ctx, c.Identifier, allowIdentCase: false)),
                    c.Identifier,
                    c.Identifier,
                    c.TrailingComma));
            }
            var colDoc = BqLayoutHelpers.FormatDelimitedList(
                ctx, colSpecs, ctx.Options.InsertColLayout, breakOverN: 4, commaContext: "ddl",
                openContainerToken: ins.OpenColumnsParen, allowAddTrailingComma: false, estimatedPrefixWidth: 24);
            if (colDoc.HasForcedBreak
                || (colSpecs.Count == 1 && BqLayoutHelpers.IsSingleItemContainerBroken(ins.OpenColumnsParen, colSpecs[0].FirstToken, ctx.Options.InsertColLayout)))
            {
                parts.Add(Doc.Indent(Doc.Concat(Doc.HardLine, colDoc)));
                parts.Add(Doc.HardLine);
            }
            else
            {
                parts.Add(colDoc);
            }
            parts.Add(BqLayoutHelpers.EmitToken(ctx, ins.CloseColumnsParen, ")"));
        }

        if (ins.ValuesKeyword is not null)
        {
            parts.Add(Doc.HardLine);
            parts.Add(BqLayoutHelpers.EmitToken(ctx, ins.ValuesKeyword, BqTokenRules.FormatKeyword(ctx, ins.ValuesKeyword)));

            var rowDocs = new List<BqLayoutHelpers.ListItemSpec>(ins.ValuesRows.Count);
            foreach (var row in ins.ValuesRows)
            {
                rowDocs.Add(new BqLayoutHelpers.ListItemSpec(
                    FormatValuesRow(ctx, row),
                    row.OpenParen,
                    row.CloseParen,
                    row.TrailingComma));
            }
            if (ins.ValuesRows.Count == 1 && !BqLayoutHelpers.HasInternalForcedBreak(rowDocs[0].Content))
            {
                parts.Add(Doc.Text(BqLayoutHelpers.KwParenSpace(ctx, ins.ValuesKeyword, ins.ValuesRows[0].OpenParen)));
                parts.Add(rowDocs[0].Content);
            }
            else
            {
                // The line break after VALUES is the formatter's own, so insertValuesLayout 'respectFirstBreak' reads only the
                // break between the first two rows: counted, the next pass broke every row list this pass kept inline.
                var rowsDoc = BqLayoutHelpers.FormatDelimitedList(
                    ctx, rowDocs, ctx.Options.InsertValuesLayout, breakOverN: 1, commaContext: "values",
                    openContainerToken: null, allowAddTrailingComma: false, estimatedPrefixWidth: 8,
                    isOpenEnded: true);
                parts.Add(Doc.Indent(Doc.Concat(Doc.HardLine, rowsDoc)));
            }
        }
        else if (ins.SourceQuery is not null)
        {
            parts.Add(Doc.HardLine);
            parts.Add(BqQueryFormatter.FormatQuery(ctx, ins.SourceQuery, isCteOrSubquery: false));
        }

        return Doc.Concat(parts);
    }

    private static Doc FormatValuesRow(BqFormatContext ctx, GoogleSqlValuesRow row)
    {
        var specs = new List<BqLayoutHelpers.ListItemSpec>(row.Values.Count);
        foreach (var v in row.Values)
        {
            specs.Add(new BqLayoutHelpers.ListItemSpec(
                BqExpressionFormatter.FormatExpression(ctx, v.Expression, new BqExpressionFormatter.ExprContext(AllowQualifyBareColumns: false)),
                BqLayoutHelpers.FirstToken(v.Expression),
                BqLayoutHelpers.LastToken(v.Expression),
                v.TrailingComma));
        }
        var valsDoc = BqLayoutHelpers.FormatDelimitedList(
            ctx, specs, ctx.Options.InsertValuesLayout, breakOverN: 6, commaContext: "values",
            openContainerToken: row.OpenParen, allowAddTrailingComma: false, estimatedPrefixWidth: 10);

        var open = BqLayoutHelpers.EmitToken(ctx, row.OpenParen, "(");
        var close = BqLayoutHelpers.EmitToken(ctx, row.CloseParen, ")");
        if (valsDoc is FillDoc)
            return Doc.Concat(open, Doc.Indent(valsDoc), close);
        if (valsDoc.HasForcedBreak
            || (specs.Count == 1 && BqLayoutHelpers.IsSingleItemContainerBroken(row.OpenParen, specs[0].FirstToken, ctx.Options.InsertValuesLayout)))
            return Doc.Concat(open, Doc.Indent(Doc.Concat(Doc.HardLine, valsDoc)), Doc.HardLine, close);
        return Doc.Concat(open, valsDoc, close);
    }

    private static Doc FormatUpdate(BqFormatContext ctx, GoogleSqlUpdateStatement upd)
    {
        var parts = new List<Doc>(16)
        {
            BqLayoutHelpers.EmitToken(ctx, upd.UpdateKeyword, BqTokenRules.FormatKeyword(ctx, upd.UpdateKeyword)),
            Doc.Text(" "),
            EmitTableNameNode(ctx, upd.Target)
        };
        if (upd.Alias is not null)
            parts.Add(FormatTableAlias(ctx, upd.Alias));

        var dmlTargetRangeVars = new ScopedNameSet(ctx.VisibleRangeVariables);
        if (upd.Alias is not null)
            dmlTargetRangeVars.Add(BqTokenRules.UnquoteBacktickSingle(upd.Alias.Alias.Text));
        else if (BqRewriteRules.ExtractTableLeafName(upd.Target) is { } updLeaf)
            dmlTargetRangeVars.Add(updLeaf);

        // M2: SET and WHERE see both the UPDATE target AND all FROM tables (e.g. `UPDATE ds.t SET x = (SELECT SUM(v) FROM u.items) FROM ds.u`),
        // while FROM itself still accumulates left-to-right starting from `dmlTargetRangeVars`.
        var setWhereRangeVars = dmlTargetRangeVars;
        if (upd.FromClause is { } updFrom)
        {
            setWhereRangeVars = new ScopedNameSet(dmlTargetRangeVars);
            BqQueryFormatter.CollectTableRangeVariables(updFrom.Source, setWhereRangeVars);
        }

        var prevRangeVars = ctx.PushRangeVariables(setWhereRangeVars);
        try
        {
            parts.Add(Doc.HardLine);
            parts.Add(BqLayoutHelpers.EmitToken(ctx, upd.SetKeyword, BqTokenRules.FormatKeyword(ctx, upd.SetKeyword)));

            var ectx = new BqExpressionFormatter.ExprContext(AllowQualifyBareColumns: false);
            var assignsDoc = FormatAssignmentList(ctx, upd.Assignments, ectx, upd.SetKeyword);
            var singleBroken = upd.Assignments.Count == 1
                && ctx.Options.UpdateSetLayout == "preserve"
                && BqLayoutHelpers.IsSingleItemContainerBroken(upd.SetKeyword, BqLayoutHelpers.FirstToken(upd.Assignments[0].Target), "preserve");
            if (BqLayoutHelpers.HasInternalForcedBreak(assignsDoc) || ctx.Options.UpdateSetLayout == "onePerLine" || singleBroken)
                parts.Add(Doc.Indent(Doc.Concat(Doc.HardLine, assignsDoc)));
            else
                parts.Add(Doc.Concat(Doc.Text(" "), assignsDoc));

            if (upd.FromClause is { } fromC)
            {
                parts.Add(Doc.HardLine);
                parts.Add(BqQueryFormatter.FormatFromClause(ctx, fromC, scope: null, isRiver: false, dmlTargetRangeVars));
            }
            if (upd.WhereClause is { } whereC)
            {
                parts.Add(Doc.HardLine);
                parts.Add(BqQueryFormatter.FormatPredicateClauseLeft(ctx, whereC.WhereKeyword, whereC.Predicate, ectx, "whereAnchor", ctx.Options.WhereAnchor, isDmlWhere: true));
            }
            return Doc.Concat(parts);
        }
        finally
        {
            ctx.RestoreRangeVariables(prevRangeVars);
        }
    }

    public static Doc FormatAssignmentList(
        BqFormatContext ctx,
        IReadOnlyList<GoogleSqlAssignmentItem> assignments,
        BqExpressionFormatter.ExprContext ectx,
        GoogleSqlToken setKw)
    {
        var layoutMode = ctx.Options.UpdateSetLayout switch
        {
            "onePerLine" => "alwaysBreak",
            "inlineIfSingle" => assignments.Count == 1 ? "inlineIfFits" : "alwaysBreak",
            "inlineIfFits" => "inlineIfFits",
            _ => "preserve"
        };

        var commaPos = ctx.ResolveCommaPos("set");

        // H5: Pre-build every assignment's LHS, RHS, and FullDoc ONCE so TryBuildAlignedAssignments never duplicates edits!
        var built = new List<(Doc LhsDoc, Doc RhsDoc, Doc FullDoc, GoogleSqlAssignmentItem Item)>(assignments.Count);
        foreach (var a in assignments)
        {
            var lhsDoc = BqExpressionFormatter.FormatExpression(ctx, a.Target, ectx);
            var rhsDoc = BqExpressionFormatter.FormatExpression(ctx, a.Value, ectx);
            var (beforeEq, afterEq) = BqExpressionFormatter.OperatorPadding(
                ctx, "assignment", BqLayoutHelpers.LastToken(a.Target), a.EqualsToken, a.EqualsToken, BqLayoutHelpers.FirstToken(a.Value));
            var fullDoc = Doc.Concat(
                lhsDoc,
                Doc.Text(beforeEq),
                BqLayoutHelpers.EmitToken(ctx, a.EqualsToken, "="),
                Doc.Text(afterEq),
                rhsDoc);
            built.Add((lhsDoc, rhsDoc, fullDoc, a));
        }

        // L3: Check width overflow for `inlineIfFits` and source breaks for `preserve` so `alignEquals` triggers whenever assignments break!
        var sourceBroken = false;
        if (layoutMode == "preserve")
        {
            for (var i = 0; i < assignments.Count - 1; i++)
            {
                if (BqLayoutHelpers.HasNewlineBetweenWithSeparator(
                    BqLayoutHelpers.LastToken(assignments[i].Value),
                    assignments[i].TrailingComma,
                    BqLayoutHelpers.FirstToken(assignments[i + 1].Target)))
                {
                    sourceBroken = true;
                    break;
                }
            }
        }
        var widthOverflow = false;
        if (layoutMode == "inlineIfFits" && ctx.EffectiveMaxLineWidth > 0)
        {
            var len = 8;
            for (var i = 0; i < built.Count; i++)
            {
                if (i == built.Count - 1)
                {
                    if (!BqLayoutHelpers.TryRenderDocFlatWithSuffix(built[i].FullDoc, out var flatLast, out _, out _, excludeEndBlockComment: true)) { widthOverflow = true; break; }
                    len += flatLast.Length;
                }
                else
                {
                    if (!BqLayoutHelpers.TryRenderDocFlat(built[i].FullDoc, out var flat)) { widthOverflow = true; break; }
                    len += flat.Length + 2;
                }
                if (len > ctx.EffectiveMaxLineWidth) { widthOverflow = true; break; }
            }
        }

        var anyAssignForced = false;
        for (var i = 0; i < built.Count; i++)
        {
            var forced = i == built.Count - 1
                ? BqLayoutHelpers.HasInternalForcedBreak(built[i].FullDoc)
                : built[i].FullDoc.HasForcedBreak;
            if (forced) { anyAssignForced = true; break; }
        }

        var isMultiLine = layoutMode == "alwaysBreak"
            || anyAssignForced
            || (layoutMode == "preserve" && sourceBroken)
            || widthOverflow;

        if (ctx.Options.AlignEquals && assignments.Count > 1 && isMultiLine
            && TryBuildAlignedAssignments(ctx, built, commaPos, out var aligned))
        {
            return aligned;
        }

        var specs = new List<BqLayoutHelpers.ListItemSpec>(built.Count);
        foreach (var b in built)
        {
            specs.Add(new BqLayoutHelpers.ListItemSpec(b.FullDoc, BqLayoutHelpers.FirstToken(b.Item.Target), BqLayoutHelpers.LastToken(b.Item.Value), b.Item.TrailingComma));
        }

        return BqLayoutHelpers.FormatDelimitedList(
            ctx, specs, layoutMode, breakOverN: 1, commaContext: "set",
            openContainerToken: setKw, allowAddTrailingComma: false, estimatedPrefixWidth: 8,
            isOpenEnded: true);
    }

    private static bool TryBuildAlignedAssignments(
        BqFormatContext ctx,
        List<(Doc LhsDoc, Doc RhsDoc, Doc FullDoc, GoogleSqlAssignmentItem Item)> built,
        string commaPos,
        out Doc result)
    {
        result = Doc.Empty;
        if (commaPos == "preserve") return false;
        for (var i = 0; i < built.Count - 1; i++)
        {
            if (BqLayoutHelpers.HasTemplateBlockSentinelInGap(
                ctx,
                BqLayoutHelpers.LastToken(built[i].Item.Value),
                built[i].Item.TrailingComma,
                BqLayoutHelpers.FirstToken(built[i + 1].Item.Target)))
                return false;
        }
        var cp = ctx.Checkpoint();
        var pendingBlockEdits = new List<(string Rule, string Before, string After)>();
        var rows = new List<AlignRow>(built.Count);
        var leadingPrefix = BqLayoutHelpers.LeadingCommaPrefix(ctx);
        for (var i = 0; i < built.Count; i++)
        {
            var b = built[i];
            var isLast = i == built.Count - 1;
            var allowConvertEnd = !isLast || ctx.PrintConfig.AllowEofLineComment;
            if (BqLayoutHelpers.HasAnyComment(b.Item.EqualsToken)
                || (commaPos != "trailing" && b.Item.TrailingComma is { } tcLead && BqLayoutHelpers.HasAnyComment(tcLead) && !CommaCommentMovesToRow(ctx, commaPos, tcLead, i == built.Count - 1))
                || (commaPos == "leading" && i > 0 && BqLayoutHelpers.FirstToken(b.Item.Target) is { } targetFirst && BqLayoutHelpers.HasLeadingComment(targetFirst)))
            {
                ctx.Rollback(cp);
                return false;
            }
            if (!BqLayoutHelpers.TryRenderDocFlat(b.LhsDoc, out var lhsFlat, pendingBlockEdits, allowFill: false)
                || !BqLayoutHelpers.TryRenderDocFlatWithSuffix(b.RhsDoc, out var rhsFlat, out var trail, out var gap, pendingBlockEdits, allowConvertEndBlock: allowConvertEnd && !CommaCommentMovesToRow(ctx, commaPos, b.Item.TrailingComma, isLast), allowFill: false, ownLine: BqLayoutHelpers.OwnLineComments.Reject))
            {
                ctx.Rollback(cp);
                return false;
            }
            // H4: Pick up single trailing line/convertible comment on the trailing comma
            if ((commaPos == "trailing" || CommaCommentMovesToRow(ctx, commaPos, b.Item.TrailingComma, i == built.Count - 1)) && b.Item.TrailingComma is { } tc && BqLayoutHelpers.HasAnyComment(tc))
            {
                if (trail is not null || !BqLayoutHelpers.TryExtractAlignableCommaTrailingComment(ctx, tc, out trail, allowConvertEndBlock: allowConvertEnd))
                {
                    ctx.Rollback(cp);
                    return false;
                }
                gap = ctx.Options.TrailCommentGap;
            }

            var prefix = (i > 0 && commaPos == "leading") ? leadingPrefix : "";
            var suffix = (!isLast && commaPos != "leading") ? "," : "";
            rows.Add(new AlignDataRow(prefix + lhsFlat, "=", rhsFlat + suffix, trail, gap));
        }
        foreach (var (rule, before, after) in pendingBlockEdits)
            ctx.RecordEdit("normalize", rule, before, after);
        result = Doc.AlignTable(rows, ctx.Options.MaxAlignmentPadding, ctx.Options.AlignOutlierPolicy);
        return true;
    }

    /// <summary>
    /// Under leading commas, whether a row's comma ends its line with a line comment that prints after the row, as the
    /// list that is not aligned prints it (<see cref="BqLayoutHelpers.CommaLineCommentMovesToItem"/>): the next pass reads it
    /// as the row's trailing comment and aligns, so this pass aligns it too.
    /// </summary>
    private static bool CommaCommentMovesToRow(BqFormatContext ctx, string commaPos, GoogleSqlToken? comma, bool isLast) =>
        commaPos == "leading" && !isLast && BqLayoutHelpers.CommaLineCommentMovesToItem(ctx, comma);

    private static Doc FormatDelete(BqFormatContext ctx, GoogleSqlDeleteStatement del)
    {
        var parts = new List<Doc>(10)
        {
            BqLayoutHelpers.EmitToken(ctx, del.DeleteKeyword, BqTokenRules.FormatKeyword(ctx, del.DeleteKeyword))
        };
        if (del.FromKeyword is not null)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, del.FromKeyword, BqTokenRules.FormatKeyword(ctx, del.FromKeyword)));
        }
        parts.Add(Doc.Text(" "));
        parts.Add(EmitTableNameNode(ctx, del.Target));
        if (del.Alias is not null)
            parts.Add(FormatTableAlias(ctx, del.Alias));

        if (del.WhereClause is { } whereC)
        {
            var dmlRangeVars = new ScopedNameSet(ctx.VisibleRangeVariables);
            if (del.Alias is not null)
                dmlRangeVars.Add(BqTokenRules.UnquoteBacktickSingle(del.Alias.Alias.Text));
            else if (BqRewriteRules.ExtractTableLeafName(del.Target) is { } delLeaf)
                dmlRangeVars.Add(delLeaf);
            var prevRangeVars = ctx.PushRangeVariables(dmlRangeVars);
            try
            {
                parts.Add(Doc.HardLine);
                parts.Add(BqQueryFormatter.FormatPredicateClauseLeft(
                    ctx, whereC.WhereKeyword, whereC.Predicate, new BqExpressionFormatter.ExprContext(AllowQualifyBareColumns: false),
                    "whereAnchor", ctx.Options.WhereAnchor, isDmlWhere: true));
            }
            finally
            {
                ctx.RestoreRangeVariables(prevRangeVars);
            }
        }
        return Doc.Concat(parts);
    }

    private static Doc FormatMerge(BqFormatContext ctx, GoogleSqlMergeStatement merge)
    {
        var ectx = new BqExpressionFormatter.ExprContext(AllowQualifyBareColumns: false);
        var parts = new List<Doc>(20)
        {
            BqLayoutHelpers.EmitToken(ctx, merge.MergeKeyword, BqTokenRules.FormatKeyword(ctx, merge.MergeKeyword))
        };
        if (merge.IntoKeyword is not null)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, merge.IntoKeyword, BqTokenRules.FormatKeyword(ctx, merge.IntoKeyword)));
        }
        parts.Add(Doc.Text(" "));
        parts.Add(EmitTableNameNode(ctx, merge.Target));
        if (merge.TargetAlias is not null)
            parts.Add(FormatTableAlias(ctx, merge.TargetAlias));

        var dmlRangeVars = new ScopedNameSet(ctx.VisibleRangeVariables);
        if (merge.TargetAlias is not null)
            dmlRangeVars.Add(BqTokenRules.UnquoteBacktickSingle(merge.TargetAlias.Alias.Text));
        else if (BqRewriteRules.ExtractTableLeafName(merge.Target) is { } mergeLeaf)
            dmlRangeVars.Add(mergeLeaf);

        var prevRangeVars = ctx.PushRangeVariables(dmlRangeVars);
        try
        {
            parts.Add(Doc.HardLine);
            parts.Add(BqLayoutHelpers.EmitToken(ctx, merge.UsingKeyword, BqTokenRules.FormatKeyword(ctx, merge.UsingKeyword)));
            parts.Add(Doc.Text(" "));
            parts.Add(BqQueryFormatter.FormatTablePrimary(ctx, merge.Source, scope: null, prevTok: merge.UsingKeyword));
            BqQueryFormatter.RegisterSingleTableRangeVariable(merge.Source, dmlRangeVars);

            parts.Add(Doc.HardLine);
            parts.Add(BqLayoutHelpers.EmitToken(ctx, merge.OnKeyword, BqTokenRules.FormatKeyword(ctx, merge.OnKeyword)));
            parts.Add(Doc.Text(" "));
            parts.Add(BqExpressionFormatter.FormatBooleanChain(ctx, merge.JoinCondition, ectx, layoutOverride: ctx.Options.OnPredicateLayout));

            var compact = ctx.Options.MergeLayout == "compact";
            foreach (var wc in merge.WhenClauses)
            {
                parts.Add(Doc.HardLine);
                var wParts = new List<Doc>(12)
                {
                    BqLayoutHelpers.EmitToken(ctx, wc.WhenKeyword, BqTokenRules.FormatKeyword(ctx, wc.WhenKeyword))
                };
                if (wc.NotKeyword is not null)
                {
                    wParts.Add(Doc.Text(" "));
                    wParts.Add(BqLayoutHelpers.EmitToken(ctx, wc.NotKeyword, BqTokenRules.FormatKeyword(ctx, wc.NotKeyword)));
                }
                wParts.Add(Doc.Text(" "));
                wParts.Add(BqLayoutHelpers.EmitToken(ctx, wc.MatchedKeyword, BqTokenRules.FormatKeyword(ctx, wc.MatchedKeyword)));
                if (wc.ByKeyword is not null && wc.ByScopeKeyword is not null)
                {
                    wParts.Add(Doc.Text(" "));
                    wParts.Add(BqLayoutHelpers.EmitToken(ctx, wc.ByKeyword, BqTokenRules.FormatKeyword(ctx, wc.ByKeyword)));
                    wParts.Add(Doc.Text(" "));
                    wParts.Add(BqLayoutHelpers.EmitToken(ctx, wc.ByScopeKeyword, BqTokenRules.FormatKeyword(ctx, wc.ByScopeKeyword)));
                }
                if (wc.AndKeyword is not null && wc.Condition is not null)
                {
                    wParts.Add(Doc.Text(" "));
                    wParts.Add(BqLayoutHelpers.EmitToken(ctx, wc.AndKeyword, BqTokenRules.FormatKeyword(ctx, wc.AndKeyword)));
                    wParts.Add(Doc.Text(" "));
                    wParts.Add(BqExpressionFormatter.FormatExpression(ctx, wc.Condition, ectx));
                }
                wParts.Add(Doc.Text(" "));
                wParts.Add(BqLayoutHelpers.EmitToken(ctx, wc.ThenKeyword, BqTokenRules.FormatKeyword(ctx, wc.ThenKeyword)));

                var actionDoc = FormatMergeAction(ctx, wc.Action, ectx);
                if (compact && !BqLayoutHelpers.HasInternalForcedBreak(actionDoc))
                {
                    wParts.Add(Doc.Text(" "));
                    wParts.Add(actionDoc);
                }
                else
                {
                    wParts.Add(Doc.Indent(Doc.Concat(Doc.HardLine, actionDoc)));
                }
                parts.Add(Doc.Concat(wParts));
            }

            return Doc.Concat(parts);
        }
        finally
        {
            ctx.RestoreRangeVariables(prevRangeVars);
        }
    }

    private static Doc FormatMergeAction(BqFormatContext ctx, GoogleSqlMergeActionNode action, BqExpressionFormatter.ExprContext ectx)
    {
        switch (action)
        {
            case GoogleSqlMergeDeleteAction del:
                return BqLayoutHelpers.EmitToken(ctx, del.DeleteKeyword, BqTokenRules.FormatKeyword(ctx, del.DeleteKeyword));

            case GoogleSqlMergeUpdateAction upd:
            {
                var assignsDoc = FormatAssignmentList(ctx, upd.Assignments, ectx, upd.SetKeyword);
                var head = Doc.Concat(
                    BqLayoutHelpers.EmitToken(ctx, upd.UpdateKeyword, BqTokenRules.FormatKeyword(ctx, upd.UpdateKeyword)),
                    Doc.Text(" "),
                    BqLayoutHelpers.EmitToken(ctx, upd.SetKeyword, BqTokenRules.FormatKeyword(ctx, upd.SetKeyword)));
                return BqLayoutHelpers.HasInternalForcedBreak(assignsDoc) || ctx.Options.UpdateSetLayout == "onePerLine"
                    ? Doc.Concat(head, Doc.Indent(Doc.Concat(Doc.HardLine, assignsDoc)))
                    : Doc.Concat(head, Doc.Text(" "), assignsDoc);
            }

            case GoogleSqlMergeInsertAction ins:
            {
                var parts = new List<Doc>(10)
                {
                    BqLayoutHelpers.EmitToken(ctx, ins.InsertKeyword, BqTokenRules.FormatKeyword(ctx, ins.InsertKeyword))
                };
                if (ins.OpenColumnsParen is not null && ins.CloseColumnsParen is not null)
                {
                    parts.Add(Doc.Text(" "));
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, ins.OpenColumnsParen, "("));
                    for (var i = 0; i < ins.Columns.Count; i++)
                    {
                        parts.Add(BqLayoutHelpers.EmitToken(ctx, ins.Columns[i].Identifier, BqTokenRules.FormatIdentifierToken(ctx, ins.Columns[i].Identifier, allowIdentCase: false)));
                        if (i < ins.Columns.Count - 1)
                            parts.Add(BqLayoutHelpers.EmitInlineComma(ctx, ins.Columns[i].TrailingComma, ins.Columns[i + 1].Identifier));
                        else if (ins.Columns[i].TrailingComma is not null)
                            parts.Add(BqLayoutHelpers.EmitFinalTrailingComma(ctx, ins.Columns[i].TrailingComma, isMultiLine: false, "trailing", allowAdd: false));
                    }
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, ins.CloseColumnsParen, ")"));
                }
                if (ins.RowKeyword is not null)
                {
                    parts.Add(Doc.Text(" "));
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, ins.RowKeyword, BqTokenRules.FormatKeyword(ctx, ins.RowKeyword)));
                }
                if (ins.ValuesKeyword is not null && ins.ValuesRow is not null)
                {
                    parts.Add(Doc.Text(" "));
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, ins.ValuesKeyword, BqTokenRules.FormatKeyword(ctx, ins.ValuesKeyword)));
                    parts.Add(Doc.Text(BqLayoutHelpers.KwParenSpace(ctx, ins.ValuesKeyword, ins.ValuesRow.OpenParen)));
                    parts.Add(FormatValuesRow(ctx, ins.ValuesRow));
                }
                return Doc.Concat(parts);
            }

            default:
                return Doc.Text(action.ToFullText());
        }
    }

    // ── DDL (CREATE TABLE / VIEW / FUNCTION / PROCEDURE) ──

    private static Doc FormatCreate(BqFormatContext ctx, GoogleSqlCreateStatement create)
    {
        var parts = new List<Doc>(24)
        {
            BqLayoutHelpers.EmitToken(ctx, create.CreateKeyword, BqTokenRules.FormatKeyword(ctx, create.CreateKeyword))
        };
        foreach (var mod in create.Modifiers)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, mod, BqTokenRules.FormatKeyword(ctx, mod)));
        }
        foreach (var ok in create.ObjectKindKeywords)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, ok, BqTokenRules.FormatKeyword(ctx, ok)));
        }
        foreach (var ine in create.IfNotExistsKeywords)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, ine, BqTokenRules.FormatKeyword(ctx, ine)));
        }
        parts.Add(Doc.Text(" "));
        // DDL definition name: NEVER cased by identCase; applies bqBackticks purely as quoting
        parts.Add(EmitTableNameNode(ctx, create.Name));

        for (var i = 0; i < create.Clauses.Count; i++)
        {
            var clause = create.Clauses[i];
            switch (clause)
            {
                case GoogleSqlColumnDefinitionList colList:
                    parts.Add(ctx.Options.DdlOpenParen == "newLine" ? Doc.HardLine : Doc.Text(" "));
                    parts.Add(FormatColumnDefinitionList(ctx, colList));
                    break;

                case GoogleSqlRoutineParameterList paramList:
                    parts.Add(FormatRoutineParameterList(ctx, paramList));
                    break;

                case GoogleSqlReturnsClause ret:
                    parts.Add(Doc.HardLine);
                    parts.Add(FormatReturnsClause(ctx, ret));
                    break;

                case GoogleSqlLanguageClause lang:
                    parts.Add(Doc.HardLine);
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, lang.LanguageKeyword, BqTokenRules.FormatKeyword(ctx, lang.LanguageKeyword)));
                    parts.Add(Doc.Text(" "));
                    // Preserve language name (`js`, `SQL`, `python`) verbatim or keyword-cased only for SQL
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, lang.LanguageName, lang.LanguageName.Text));
                    break;

                case GoogleSqlPartitionByClause partBy:
                    parts.Add(Doc.HardLine);
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, partBy.PartitionKeyword, BqTokenRules.FormatKeyword(ctx, partBy.PartitionKeyword)));
                    parts.Add(Doc.Text(" "));
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, partBy.ByKeyword, BqTokenRules.FormatKeyword(ctx, partBy.ByKeyword)));
                    parts.Add(Doc.Text(" "));
                    parts.Add(BqExpressionFormatter.FormatExpression(ctx, partBy.Expression, new BqExpressionFormatter.ExprContext(IsDdlContext: true, AllowQualifyBareColumns: false)));
                    break;

                case GoogleSqlClusterByClause clusBy:
                    parts.Add(Doc.HardLine);
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, clusBy.ClusterKeyword, BqTokenRules.FormatKeyword(ctx, clusBy.ClusterKeyword)));
                    parts.Add(Doc.Text(" "));
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, clusBy.ByKeyword, BqTokenRules.FormatKeyword(ctx, clusBy.ByKeyword)));
                    parts.Add(Doc.Text(" "));
                    for (var c = 0; c < clusBy.Columns.Count; c++)
                    {
                        parts.Add(BqExpressionFormatter.FormatExpression(ctx, clusBy.Columns[c].Expression, new BqExpressionFormatter.ExprContext(IsDdlContext: true, AllowQualifyBareColumns: false)));
                        if (c < clusBy.Columns.Count - 1)
                            parts.Add(BqLayoutHelpers.EmitInlineComma(ctx, clusBy.Columns[c].TrailingComma, BqLayoutHelpers.FirstToken(clusBy.Columns[c + 1].Expression)));
                        else if (clusBy.Columns[c].TrailingComma is not null)
                            parts.Add(BqLayoutHelpers.EmitFinalTrailingComma(ctx, clusBy.Columns[c].TrailingComma, isMultiLine: false, "trailing", allowAdd: false));
                    }
                    break;

                case GoogleSqlOptionsClause opt:
                    // Always starts on its own line so OPTIONS (...) width is measured INDEPENDENTLY of PARTITION BY / CLUSTER BY!
                    parts.Add(Doc.HardLine);
                    parts.Add(FormatOptionsClause(ctx, opt, estimatedPrefixWidth: 0));
                    break;

                case GoogleSqlAsQueryClause asQ:
                    parts.Add(Doc.HardLine);
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, asQ.AsKeyword, BqTokenRules.FormatKeyword(ctx, asQ.AsKeyword)));
                    parts.Add(Doc.HardLine);
                    parts.Add(BqQueryFormatter.FormatQuery(ctx, asQ.Query, isCteOrSubquery: false));
                    break;

                case GoogleSqlAsExpressionClause asExpr:
                    parts.Add(Doc.HardLine);
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, asExpr.AsKeyword, BqTokenRules.FormatKeyword(ctx, asExpr.AsKeyword)));
                    parts.Add(Doc.Text(" "));
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, asExpr.OpenParen, "("));
                    var exprDoc = BqExpressionFormatter.FormatExpression(ctx, asExpr.Expression, new BqExpressionFormatter.ExprContext(AllowQualifyBareColumns: false));
                    if (exprDoc.HasForcedBreak)
                    {
                        parts.Add(Doc.Indent(Doc.Concat(Doc.HardLine, exprDoc)));
                        parts.Add(Doc.HardLine);
                    }
                    else
                    {
                        parts.Add(exprDoc);
                    }
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, asExpr.CloseParen, ")"));
                    break;

                case GoogleSqlOpaqueBodyClause opaque:
                    // JS / Python UDF body: STRICTLY VERBATIM (never re-indent, never mutate quotes/whitespace/EOL!)
                    parts.Add(Doc.HardLine);
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, opaque.AsKeyword, BqTokenRules.FormatKeyword(ctx, opaque.AsKeyword)));
                    parts.Add(Doc.Text(" "));
                    var bodyToks = opaque.BodyTokens;
                    for (var b = 0; b < bodyToks.Count; b++)
                    {
                        if (b > 0) parts.Add(Doc.Text(" "));
                        parts.Add(BqLayoutHelpers.EmitToken(ctx, bodyToks[b], bodyToks[b].Text, isVerbatim: true));
                    }
                    break;

                case GoogleSqlBeginEndStatement procBody:
                    parts.Add(Doc.HardLine);
                    parts.Add(FormatBeginEnd(ctx, procBody));
                    break;

                case GoogleSqlDdlTokenClause rawClause:
                    parts.Add(Doc.HardLine);
                    if (rawClause.Tokens is [{ Role: GoogleSqlTokenRole.Keyword } clauseKw, { Kind: GoogleSqlTokenKind.OpenParen } clauseOpen, ..])
                    {
                        // `TRANSFORM (...)`: a clause keyword, not a function call, so it is spaced from its list as keywords are.
                        parts.Add(FormatRawTokenSpan(ctx, [clauseKw], leadingSpace: false));
                        parts.Add(Doc.Text(BqLayoutHelpers.KwParenSpace(ctx, clauseKw, clauseOpen)));
                        parts.Add(FormatRawTokenSpan(ctx, rawClause.Tokens.Skip(1).ToList(), leadingSpace: false));
                    }
                    else
                    {
                        parts.Add(FormatRawTokenSpan(ctx, rawClause.Tokens, leadingSpace: false));
                    }
                    break;
            }
        }

        return Doc.Concat(parts);
    }

    private sealed record BuiltDdlElement(
        GoogleSqlTableElementNode Element,
        string? TypedColName,
        Doc? TypedRightDoc,
        Doc FullDoc,
        GoogleSqlToken? TrailingComma,
        bool HasNameComments,
        bool HasNewLineConstraint);

    private static Doc FormatColumnDefinitionList(BqFormatContext ctx, GoogleSqlColumnDefinitionList list)
    {
        var open = BqLayoutHelpers.EmitToken(ctx, list.OpenParen, list.OpenParen.Text);
        var close = BqLayoutHelpers.EmitToken(ctx, list.CloseParen, list.CloseParen.Text);
        if (list.Elements.Count == 0) return Doc.Concat(open, close);

        // H5: Pre-build every DDL element ONCE so TryBuildAlignedDdlColumns never duplicates edits!
        var built = new List<BuiltDdlElement>(list.Elements.Count);
        foreach (var el in list.Elements)
            built.Add(BuildTableElement(ctx, el));

        var commaPos = ctx.ResolveCommaPos("ddl");
        Doc bodyDoc;
        if (ctx.Options.AlignDdl && built.Count > 1 && TryBuildAlignedDdlColumns(ctx, built, commaPos, out var alignedDdl))
        {
            bodyDoc = alignedDdl;
        }
        else
        {
            var specs = new List<BqLayoutHelpers.ListItemSpec>(built.Count);
            foreach (var b in built)
            {
                specs.Add(new BqLayoutHelpers.ListItemSpec(b.FullDoc, BqLayoutHelpers.FirstToken(b.Element), BqLayoutHelpers.LastToken(b.Element), b.TrailingComma));
            }
            bodyDoc = BqLayoutHelpers.FormatDelimitedList(
                ctx, specs, layoutMode: "alwaysBreak", breakOverN: 1, commaContext: "ddl",
                openContainerToken: list.OpenParen, allowAddTrailingComma: false);
        }

        var indented = ctx.Options.IndentDdlCols
            ? Doc.Indent(Doc.Concat(Doc.HardLine, bodyDoc))
            : Doc.Concat(Doc.HardLine, bodyDoc);
        return Doc.Concat(open, indented, Doc.HardLine, close);
    }

    private static BuiltDdlElement BuildTableElement(BqFormatContext ctx, GoogleSqlTableElementNode el)
    {
        if (el is GoogleSqlColumnDefinition col)
        {
            var nameText = BqTokenRules.FormatIdentifierToken(ctx, col.Name, allowIdentCase: false);
            var nameDoc = BqLayoutHelpers.EmitToken(ctx, col.Name, nameText);
            var hasNameComments = BqLayoutHelpers.HasAnyComment(col.Name);

            var fullParts = new List<Doc>(col.ConstraintsAndOptions.Count * 2 + 4) { nameDoc };
            var rightParts = new List<Doc>(col.ConstraintsAndOptions.Count * 2 + 2);
            var hasNewLineConstraint = false;

            if (col.Type is not null)
            {
                var typeDoc = BqExpressionFormatter.FormatType(ctx, col.Type);
                fullParts.Add(Doc.Text(" "));
                fullParts.Add(typeDoc);
                rightParts.Add(typeDoc);
            }
            foreach (var extra in col.ConstraintsAndOptions)
            {
                var extraDoc = FormatColumnExtra(ctx, extra);
                if (ctx.Options.DdlConstraintLayout == "newLine" && extra is not GoogleSqlOptionsClause)
                {
                    hasNewLineConstraint = true;
                    fullParts.Add(Doc.Indent(Doc.Concat(Doc.HardLine, extraDoc)));
                }
                else
                {
                    fullParts.Add(Doc.Text(" "));
                    fullParts.Add(extraDoc);
                    if (rightParts.Count > 0) rightParts.Add(Doc.Text(" "));
                    rightParts.Add(extraDoc);
                }
            }

            return new BuiltDdlElement(
                col,
                col.Type is not null ? nameText : null,
                col.Type is not null && !hasNewLineConstraint ? Doc.Concat(rightParts) : null,
                Doc.Concat(fullParts),
                col.TrailingComma,
                hasNameComments,
                hasNewLineConstraint);
        }

        var constraint = (GoogleSqlTableConstraint)el;
        return new BuiltDdlElement(
            constraint,
            null,
            null,
            FormatRawTokenSpan(ctx, constraint.Tokens, leadingSpace: false),
            constraint.TrailingComma,
            HasNameComments: false,
            HasNewLineConstraint: false);
    }

    private static bool TryBuildAlignedDdlColumns(
        BqFormatContext ctx,
        List<BuiltDdlElement> built,
        string commaPos,
        out Doc result)
    {
        result = Doc.Empty;
        if (commaPos == "preserve") return false;
        for (var i = 0; i < built.Count - 1; i++)
        {
            if (BqLayoutHelpers.HasTemplateBlockSentinelInGap(
                ctx,
                BqLayoutHelpers.LastToken(built[i].Element),
                built[i].TrailingComma,
                BqLayoutHelpers.FirstToken(built[i + 1].Element)))
                return false;
        }
        // H5: Honor `ddlConstraintLayout == "newLine"` whenever any column has a broken constraint
        if (built.Any(b => b.HasNewLineConstraint)) return false;
        var hasTypedCol = built.Count(b => b.TypedColName is not null && b.TypedRightDoc is not null) >= 2;
        if (!hasTypedCol) return false;

        var cp = ctx.Checkpoint();
        var pendingBlockEdits = new List<(string Rule, string Before, string After)>();
        var rows = new List<AlignRow>(built.Count * 2);
        var leadingPrefix = BqLayoutHelpers.LeadingCommaPrefix(ctx);
        for (var i = 0; i < built.Count; i++)
        {
            var b = built[i];
            // A comment before a later element (`/* c */ PRIMARY KEY (a)`) prints after its leading comma, where the next
            // pass reads it as the comma's comment and does not align: it does not align here either.
            if (b.HasNameComments
                || (commaPos != "trailing" && b.TrailingComma is { } tcLead && BqLayoutHelpers.HasAnyComment(tcLead) && !CommaCommentMovesToRow(ctx, commaPos, tcLead, i == built.Count - 1))
                || (commaPos == "leading" && i > 0 && BqLayoutHelpers.FirstToken(b.Element) is { } elementFirst && BqLayoutHelpers.HasLeadingComment(elementFirst)))
            {
                ctx.Rollback(cp);
                return false;
            }

            if (i > 0
                && BqLayoutHelpers.HasBlankLineBetweenWithSeparator(
                    BqLayoutHelpers.LastToken(built[i - 1].Element),
                    built[i - 1].TrailingComma,
                    BqLayoutHelpers.FirstToken(b.Element))
                && ctx.Options.MaxBlankLines > 0)
            {
                rows.Add(new AlignBreakRow(IsBlankLine: true));
            }

            var isLast = i == built.Count - 1;
            var prefix = (i > 0 && commaPos == "leading") ? leadingPrefix : "";
            var canRemoveLast = isLast && BqLayoutHelpers.RemovesFinalComma(ctx, b.TrailingComma);
            var hasComma = !isLast
                ? commaPos != "leading"
                : (b.TrailingComma is not null && !canRemoveLast);

            if (b.TypedColName is not null && b.TypedRightDoc is not null)
            {
                if (!BqLayoutHelpers.TryRenderDocFlatWithSuffix(b.TypedRightDoc, out var rightFlat, out var trail, out var gap, pendingBlockEdits, allowConvertEndBlock: !CommaCommentMovesToRow(ctx, commaPos, b.TrailingComma, isLast), allowFill: false, ctx: ctx, ownLine: BqLayoutHelpers.OwnLineComments.Reject))
                {
                    ctx.Rollback(cp);
                    return false;
                }
                if ((commaPos == "trailing" || CommaCommentMovesToRow(ctx, commaPos, b.TrailingComma, i == built.Count - 1)) && b.TrailingComma is { } tc && BqLayoutHelpers.HasAnyComment(tc))
                {
                    if (trail is not null || !BqLayoutHelpers.TryExtractAlignableCommaTrailingComment(ctx, tc, out trail))
                    {
                        ctx.Rollback(cp);
                        return false;
                    }
                    gap = ctx.Options.TrailCommentGap;
                }
                rows.Add(new AlignDataRow(prefix + b.TypedColName, "", rightFlat + (hasComma ? "," : ""), trail, gap));
            }
            else
            {
                if (!BqLayoutHelpers.TryRenderDocFlatWithSuffix(b.FullDoc, out var flat, out var trail, out var gap, pendingBlockEdits, allowConvertEndBlock: !CommaCommentMovesToRow(ctx, commaPos, b.TrailingComma, isLast), allowFill: false, ctx: ctx, ownLine: BqLayoutHelpers.OwnLineComments.AtRowStart))
                {
                    ctx.Rollback(cp);
                    return false;
                }
                if ((commaPos == "trailing" || CommaCommentMovesToRow(ctx, commaPos, b.TrailingComma, i == built.Count - 1)) && b.TrailingComma is { } tc && BqLayoutHelpers.HasAnyComment(tc))
                {
                    if (trail is not null || !BqLayoutHelpers.TryExtractAlignableCommaTrailingComment(ctx, tc, out trail))
                    {
                        ctx.Rollback(cp);
                        return false;
                    }
                    gap = ctx.Options.TrailCommentGap;
                }
                rows.Add(new AlignBreakRow(IsBlankLine: false, CommentText: prefix + flat + (hasComma ? "," : "") + (trail is not null ? new string(' ', gap) + trail : "")));
            }
        }

        foreach (var (rule, before, after) in pendingBlockEdits)
            ctx.RecordEdit("normalize", rule, before, after);

        var lastTc = built[^1].TrailingComma;
        if (BqLayoutHelpers.RemovesFinalComma(ctx, lastTc))
            ctx.RecordEdit("normalize", "bqTrailingComma", ",", null);

        result = Doc.AlignTable(rows, ctx.Options.MaxAlignmentPadding, ctx.Options.AlignOutlierPolicy);
        return true;
    }

    public static Doc FormatColumnExtra(BqFormatContext ctx, GoogleSqlNode extra) => extra switch
    {
        GoogleSqlNotNullConstraint nn => Doc.Concat(
            BqLayoutHelpers.EmitToken(ctx, nn.NotKeyword, BqTokenRules.FormatKeyword(ctx, nn.NotKeyword)),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, nn.NullKeyword, BqTokenRules.FormatKeyword(ctx, nn.NullKeyword))),
        GoogleSqlDefaultClause def => Doc.Concat(
            BqLayoutHelpers.EmitToken(ctx, def.DefaultKeyword, BqTokenRules.FormatKeyword(ctx, def.DefaultKeyword)),
            Doc.Text(" "),
            BqExpressionFormatter.FormatExpression(ctx, def.Value, new BqExpressionFormatter.ExprContext(IsDdlContext: true, AllowQualifyBareColumns: false))),
        GoogleSqlOptionsClause opt => FormatOptionsClause(ctx, opt, estimatedPrefixWidth: 28),
        GoogleSqlDdlTokenClause raw => FormatRawTokenSpan(ctx, raw.Tokens, leadingSpace: false),
        _ => Doc.Text(extra.ToFullText())
    };

    private static Doc FormatRoutineParameterList(BqFormatContext ctx, GoogleSqlRoutineParameterList list)
    {
        var open = BqLayoutHelpers.EmitToken(ctx, list.OpenParen, "(");
        var close = BqLayoutHelpers.EmitToken(ctx, list.CloseParen, ")");
        if (list.Parameters.Count == 0) return Doc.Concat(open, close);

        var specs = new List<BqLayoutHelpers.ListItemSpec>(list.Parameters.Count);
        foreach (var p in list.Parameters)
        {
            var parts = new List<Doc>(6);
            if (p.ModeKeyword is not null)
            {
                parts.Add(BqLayoutHelpers.EmitToken(ctx, p.ModeKeyword, BqTokenRules.FormatKeyword(ctx, p.ModeKeyword)));
                parts.Add(Doc.Text(" "));
            }
            parts.Add(BqLayoutHelpers.EmitToken(ctx, p.Name, BqTokenRules.FormatIdentifierToken(ctx, p.Name, allowIdentCase: false)));
            if (p.Type is not null)
            {
                parts.Add(Doc.Text(" "));
                parts.Add(BqExpressionFormatter.FormatType(ctx, p.Type));
            }
            else if (p.AnyTypeKeyword is not null && p.TypeKeyword is not null)
            {
                parts.Add(Doc.Text(" "));
                parts.Add(BqLayoutHelpers.EmitToken(ctx, p.AnyTypeKeyword, BqTokenRules.FormatKeyword(ctx, p.AnyTypeKeyword)));
                parts.Add(Doc.Text(" "));
                parts.Add(BqLayoutHelpers.EmitToken(ctx, p.TypeKeyword, BqTokenRules.FormatKeyword(ctx, p.TypeKeyword)));
            }
            specs.Add(new BqLayoutHelpers.ListItemSpec(Doc.Concat(parts), BqLayoutHelpers.FirstToken(p), BqLayoutHelpers.LastToken(p), p.TrailingComma));
        }

        var listDoc = BqLayoutHelpers.FormatDelimitedList(
            ctx, specs, layoutMode: "inlineIfFits", breakOverN: 3, commaContext: "procParams",
            openContainerToken: list.OpenParen, allowAddTrailingComma: false, estimatedPrefixWidth: 24);

        if (listDoc.HasForcedBreak)
        {
            var body = ctx.Options.IndentProcParams
                ? Doc.Indent(Doc.Concat(Doc.HardLine, listDoc))
                : Doc.Concat(Doc.HardLine, listDoc);
            return Doc.Concat(open, body, Doc.HardLine, close);
        }
        return Doc.Concat(open, listDoc, close);
    }

    private static Doc FormatReturnsClause(BqFormatContext ctx, GoogleSqlReturnsClause ret)
    {
        var parts = new List<Doc>(6)
        {
            BqLayoutHelpers.EmitToken(ctx, ret.ReturnsKeyword, BqTokenRules.FormatKeyword(ctx, ret.ReturnsKeyword))
        };
        if (ret.ReturnType is not null)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqExpressionFormatter.FormatType(ctx, ret.ReturnType));
        }
        if (ret.TableKeyword is not null)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, ret.TableKeyword, BqTokenRules.FormatKeyword(ctx, ret.TableKeyword)));
            if (ret.ReturnTableColumns is not null)
                parts.Add(FormatColumnDefinitionList(ctx, ret.ReturnTableColumns));
        }
        return Doc.Concat(parts);
    }

    /// <summary>
    /// Formats <c>OPTIONS (...)</c> honoring <c>bqDdlOptionsLayout</c>, <c>commaPosContexts.options</c>,
    /// <c>kwBeforeParenSpace</c>, and <c>alignEquals</c>, measuring width independently of PARTITION BY / CLUSTER BY.
    /// </summary>
    public static Doc FormatOptionsClause(BqFormatContext ctx, GoogleSqlOptionsClause opt, int estimatedPrefixWidth)
    {
        var kw = BqLayoutHelpers.EmitToken(ctx, opt.OptionsKeyword, BqTokenRules.FormatKeyword(ctx, opt.OptionsKeyword));
        var sp = BqLayoutHelpers.KwParenSpace(ctx, opt.OptionsKeyword, opt.OpenParen);
        var open = BqLayoutHelpers.EmitToken(ctx, opt.OpenParen, "(");
        var close = BqLayoutHelpers.EmitToken(ctx, opt.CloseParen, ")");

        if (opt.Items.Count == 0) return Doc.Concat(kw, Doc.Text(sp), open, close);

        var ectx = new BqExpressionFormatter.ExprContext(IsDdlContext: true, AllowQualifyBareColumns: false);
        var commaPos = ctx.ResolveCommaPos("options");

        // Build each option item ONCE
        var built = new List<(Doc LeftDoc, Doc RightDoc, Doc FullDoc, GoogleSqlOptionItem Item)>(opt.Items.Count);
        foreach (var item in opt.Items)
        {
            var lhs = BqLayoutHelpers.EmitToken(ctx, item.Name, BqTokenRules.FormatIdentifierToken(ctx, item.Name, allowIdentCase: false));
            var rhs = BqExpressionFormatter.FormatExpression(ctx, item.Value, ectx);
            var (beforeEq, afterEq) = BqExpressionFormatter.OperatorPadding(
                ctx, "assignment", item.Name, item.EqualsToken, item.EqualsToken, BqLayoutHelpers.FirstToken(item.Value));
            var full = Doc.Concat(lhs, Doc.Text(beforeEq), BqLayoutHelpers.EmitToken(ctx, item.EqualsToken, "="), Doc.Text(afterEq), rhs);
            built.Add((lhs, rhs, full, item));
        }

        // Check if OPTIONS should break (H5: use HasNewlineBetweenWithSeparator across adjacent items!)
        var mode = ctx.Options.BqDdlOptionsLayout;
        // A comment on an option's comma breaks the list as one ending the option does: the next pass reads
        // `'x' /* a */ -- t\n,` as `'x' /* a */,  -- t`, and laid the list out inline where this pass broke it.
        var anyForced = built.Any(b => b.FullDoc.HasForcedBreak || (b.Item.TrailingComma is { } optComma && BqLayoutHelpers.HasAnyComment(optComma)));
        var sourceFirstBroken = BqLayoutHelpers.HasNewlineBetween(opt.OpenParen, opt.Items[0].Name)
            || (opt.Items.Count > 1 && BqLayoutHelpers.HasNewlineBetweenWithSeparator(
                BqLayoutHelpers.LastToken(opt.Items[0].Value),
                opt.Items[0].TrailingComma,
                opt.Items[1].Name));
        var sourceAnyBroken = sourceFirstBroken;
        if (!sourceAnyBroken && mode == "preserve")
        {
            for (var i = 1; i < opt.Items.Count - 1; i++)
            {
                if (BqLayoutHelpers.HasNewlineBetweenWithSeparator(
                    BqLayoutHelpers.LastToken(opt.Items[i].Value),
                    opt.Items[i].TrailingComma,
                    opt.Items[i + 1].Name))
                {
                    sourceAnyBroken = true;
                    break;
                }
            }
        }

        var shouldBreak = anyForced || mode switch
        {
            "alwaysBreak" => true,
            "breakOverN" => opt.Items.Count > 2,
            "respectFirstBreak" => sourceFirstBroken,
            "preserve" => sourceAnyBroken,
            "inline" => false,
            _ => !FitsOptionsInline(ctx, built, estimatedPrefixWidth + 10)
        };

        if (shouldBreak && ctx.Options.AlignEquals && built.Count > 1 && commaPos != "preserve"
            && TryBuildAlignedOptions(ctx, built, commaPos, out var alignedOpts))
        {
            return Doc.Concat(kw, Doc.Text(sp), open, Doc.Indent(Doc.Concat(Doc.HardLine, alignedOpts)), Doc.HardLine, close);
        }

        var specs = new List<BqLayoutHelpers.ListItemSpec>(built.Count);
        foreach (var b in built)
            specs.Add(new BqLayoutHelpers.ListItemSpec(b.FullDoc, b.Item.Name, BqLayoutHelpers.LastToken(b.Item.Value), b.Item.TrailingComma));

        var listDoc = BqLayoutHelpers.FormatDelimitedList(
            ctx, specs, mode, breakOverN: 2, commaContext: "options",
            openContainerToken: opt.OpenParen, allowAddTrailingComma: false,
            estimatedPrefixWidth: estimatedPrefixWidth + 10);

        if (listDoc.HasForcedBreak
            || mode == "alwaysBreak"
            || (specs.Count == 1 && BqLayoutHelpers.IsSingleItemContainerBroken(opt.OpenParen, specs[0].FirstToken, mode)))
            return Doc.Concat(kw, Doc.Text(sp), open, Doc.Indent(Doc.Concat(Doc.HardLine, listDoc)), Doc.HardLine, close);
        return Doc.Concat(kw, Doc.Text(sp), open, listDoc, close);
    }

    private static bool FitsOptionsInline(
        BqFormatContext ctx,
        List<(Doc LeftDoc, Doc RightDoc, Doc FullDoc, GoogleSqlOptionItem Item)> built,
        int prefixWidth)
    {
        var maxW = ctx.EffectiveMaxLineWidth;
        if (maxW <= 0) return true;
        var len = prefixWidth;
        for (var i = 0; i < built.Count; i++)
        {
            if (!BqLayoutHelpers.TryRenderDocFlat(built[i].FullDoc, out var flat, ctx: ctx, maxLength: maxW - len)) return false;
            len += flat.Length;
            if (i < built.Count - 1) len += 2;
            if (len > maxW) return false;
        }
        return true;
    }

    private static bool TryBuildAlignedOptions(
        BqFormatContext ctx,
        List<(Doc LeftDoc, Doc RightDoc, Doc FullDoc, GoogleSqlOptionItem Item)> built,
        string commaPos,
        out Doc result)
    {
        result = Doc.Empty;
        if (commaPos == "preserve") return false;
        for (var i = 0; i < built.Count - 1; i++)
        {
            if (BqLayoutHelpers.HasTemplateBlockSentinelInGap(
                ctx,
                BqLayoutHelpers.LastToken(built[i].Item.Value),
                built[i].Item.TrailingComma,
                built[i + 1].Item.Name))
                return false;
        }
        var cp = ctx.Checkpoint();
        var pendingBlockEdits = new List<(string Rule, string Before, string After)>();
        var rows = new List<AlignRow>(built.Count);
        var leadingPrefix = BqLayoutHelpers.LeadingCommaPrefix(ctx);
        for (var i = 0; i < built.Count; i++)
        {
            var b = built[i];
            if (BqLayoutHelpers.HasAnyComment(b.Item.EqualsToken)
                || (commaPos != "trailing" && b.Item.TrailingComma is { } tcLead && BqLayoutHelpers.HasAnyComment(tcLead) && !CommaCommentMovesToRow(ctx, commaPos, tcLead, i == built.Count - 1))
                || (commaPos == "leading" && i > 0 && BqLayoutHelpers.HasLeadingComment(b.Item.Name)))
            {
                ctx.Rollback(cp);
                return false;
            }
            if (!BqLayoutHelpers.TryRenderDocFlat(b.LeftDoc, out var lhsFlat, pendingBlockEdits, allowFill: false, ctx: ctx)
                || !BqLayoutHelpers.TryRenderDocFlatWithSuffix(b.RightDoc, out var rhsFlat, out var trail, out var gap, pendingBlockEdits, allowConvertEndBlock: !CommaCommentMovesToRow(ctx, commaPos, b.Item.TrailingComma, i == built.Count - 1), allowFill: false, ctx: ctx, ownLine: BqLayoutHelpers.OwnLineComments.Reject))
            {
                ctx.Rollback(cp);
                return false;
            }
            // H4: Pick up single trailing line/convertible comment on the trailing comma
            if ((commaPos == "trailing" || CommaCommentMovesToRow(ctx, commaPos, b.Item.TrailingComma, i == built.Count - 1)) && b.Item.TrailingComma is { } tc && BqLayoutHelpers.HasAnyComment(tc))
            {
                if (trail is not null || !BqLayoutHelpers.TryExtractAlignableCommaTrailingComment(ctx, tc, out trail))
                {
                    ctx.Rollback(cp);
                    return false;
                }
                gap = ctx.Options.TrailCommentGap;
            }
            var isLast = i == built.Count - 1;
            var prefix = (i > 0 && commaPos == "leading") ? leadingPrefix : "";
            var canRemoveLastOpt = isLast && BqLayoutHelpers.RemovesFinalComma(ctx, b.Item.TrailingComma);
            var hasComma = !isLast
                ? commaPos != "leading"
                : (b.Item.TrailingComma is not null && !canRemoveLastOpt);
            rows.Add(new AlignDataRow(prefix + lhsFlat, "=", rhsFlat + (hasComma ? "," : ""), trail, gap));
        }

        foreach (var (rule, before, after) in pendingBlockEdits)
            ctx.RecordEdit("normalize", rule, before, after);

        if (BqLayoutHelpers.RemovesFinalComma(ctx, built[^1].Item.TrailingComma))
            ctx.RecordEdit("normalize", "bqTrailingComma", ",", null);

        result = Doc.AlignTable(rows, ctx.Options.MaxAlignmentPadding, ctx.Options.AlignOutlierPolicy);
        return true;
    }

    // ── Scripting Statements ──

    private static Doc FormatDeclare(BqFormatContext ctx, GoogleSqlDeclareStatement decl)
    {
        var parts = new List<Doc>(12)
        {
            BqLayoutHelpers.EmitToken(ctx, decl.DeclareKeyword, BqTokenRules.FormatKeyword(ctx, decl.DeclareKeyword)),
            Doc.Text(" ")
        };
        for (var i = 0; i < decl.Variables.Count; i++)
        {
            var v = decl.Variables[i];
            parts.Add(BqLayoutHelpers.EmitToken(ctx, v.Identifier, BqTokenRules.FormatIdentifierToken(ctx, v.Identifier, allowIdentCase: false)));
            if (i < decl.Variables.Count - 1)
                parts.Add(BqLayoutHelpers.EmitInlineComma(ctx, v.TrailingComma, decl.Variables[i + 1].Identifier));
        }
        if (decl.Type is not null)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqExpressionFormatter.FormatType(ctx, decl.Type));
        }
        if (decl.DefaultKeyword is not null && decl.DefaultExpression is not null)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, decl.DefaultKeyword, BqTokenRules.FormatKeyword(ctx, decl.DefaultKeyword)));
            parts.Add(Doc.Text(" "));
            parts.Add(BqExpressionFormatter.FormatExpression(ctx, decl.DefaultExpression, new BqExpressionFormatter.ExprContext(AllowQualifyBareColumns: false)));
        }
        return Doc.Concat(parts);
    }

    private static Doc FormatSet(BqFormatContext ctx, GoogleSqlSetStatement set)
    {
        var ectx = new BqExpressionFormatter.ExprContext(AllowQualifyBareColumns: false);
        var (beforeEq, afterEq) = BqExpressionFormatter.OperatorPadding(
            ctx, "assignment", BqLayoutHelpers.LastToken(set.Target), set.EqualsToken, set.EqualsToken, BqLayoutHelpers.FirstToken(set.Value));
        return Doc.Concat(
            BqLayoutHelpers.EmitToken(ctx, set.SetKeyword, BqTokenRules.FormatKeyword(ctx, set.SetKeyword)),
            Doc.Text(" "),
            BqExpressionFormatter.FormatExpression(ctx, set.Target, ectx),
            Doc.Text(beforeEq),
            BqLayoutHelpers.EmitToken(ctx, set.EqualsToken, "="),
            Doc.Text(afterEq),
            BqExpressionFormatter.FormatExpression(ctx, set.Value, ectx));
    }

    private static Doc FormatTransaction(BqFormatContext ctx, GoogleSqlTransactionStatement tx)
    {
        var actionDoc = BqLayoutHelpers.EmitToken(ctx, tx.ActionKeyword, BqTokenRules.FormatKeyword(ctx, tx.ActionKeyword));
        if (tx.TransactionKeyword is null) return actionDoc;
        return Doc.Concat(
            actionDoc,
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, tx.TransactionKeyword, BqTokenRules.FormatKeyword(ctx, tx.TransactionKeyword)));
    }

    private static Doc FormatLabelPrefix(BqFormatContext ctx, GoogleSqlLabelPrefix? label) =>
        label is null
            ? Doc.Empty
            : Doc.Concat(
                BqLayoutHelpers.EmitToken(ctx, label.Label, label.Label.Text),
                BqLayoutHelpers.EmitToken(ctx, label.ColonToken, ":"),
                Doc.HardLine);

    private static Doc FormatBlockInner(
        BqFormatContext ctx,
        IReadOnlyList<GoogleSqlStatementNode> stmts,
        GoogleSqlToken? nextTokenAfterBlock)
    {
        if (stmts.Count == 0) return Doc.Empty;
        var body = FormatStatementSequence(ctx, stmts, isTopLevel: false, nextTokenAfterSequence: nextTokenAfterBlock);
        return ctx.Options.IndentBlocks
            ? Doc.Indent(Doc.Concat(Doc.HardLine, body))
            : Doc.Concat(Doc.HardLine, body);
    }

    private static Doc FormatBeginEnd(BqFormatContext ctx, GoogleSqlBeginEndStatement begin)
    {
        var parts = new List<Doc>(10)
        {
            FormatLabelPrefix(ctx, begin.Label),
            BqLayoutHelpers.EmitToken(ctx, begin.BeginKeyword, BqTokenRules.FormatKeyword(ctx, begin.BeginKeyword)),
            FormatBlockInner(ctx, begin.Statements, begin.ExceptionClause?.ExceptionKeyword ?? begin.EndKeyword)
        };
        if (begin.ExceptionClause is { } exc)
        {
            parts.Add(Doc.HardLine);
            parts.Add(BqLayoutHelpers.EmitToken(ctx, exc.ExceptionKeyword, BqTokenRules.FormatKeyword(ctx, exc.ExceptionKeyword)));
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, exc.WhenKeyword, BqTokenRules.FormatKeyword(ctx, exc.WhenKeyword)));
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, exc.ErrorKeyword, BqTokenRules.FormatKeyword(ctx, exc.ErrorKeyword)));
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, exc.ThenKeyword, BqTokenRules.FormatKeyword(ctx, exc.ThenKeyword)));
            parts.Add(FormatBlockInner(ctx, exc.Statements, begin.EndKeyword));
        }
        parts.Add(Doc.HardLine);
        parts.Add(BqLayoutHelpers.EmitToken(ctx, begin.EndKeyword, BqTokenRules.FormatKeyword(ctx, begin.EndKeyword)));
        if (begin.EndLabel is not null)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, begin.EndLabel, begin.EndLabel.Text));
        }
        return Doc.Concat(parts);
    }

    private static Doc FormatIf(BqFormatContext ctx, GoogleSqlIfStatement ifStmt)
    {
        var ectx = new BqExpressionFormatter.ExprContext(AllowQualifyBareColumns: false);
        var afterThenTok = ifStmt.ElseIfClauses.Count > 0
            ? ifStmt.ElseIfClauses[0].ElseIfKeyword
            : (ifStmt.ElseClause?.ElseKeyword ?? ifStmt.EndKeyword);
        var parts = new List<Doc>(16)
        {
            BqLayoutHelpers.EmitToken(ctx, ifStmt.IfKeyword, BqTokenRules.FormatKeyword(ctx, ifStmt.IfKeyword)),
            Doc.Text(" "),
            BqExpressionFormatter.FormatExpression(ctx, ifStmt.Condition, ectx),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, ifStmt.ThenKeyword, BqTokenRules.FormatKeyword(ctx, ifStmt.ThenKeyword)),
            FormatBlockInner(ctx, ifStmt.ThenStatements, afterThenTok)
        };

        for (var eIdx = 0; eIdx < ifStmt.ElseIfClauses.Count; eIdx++)
        {
            var eif = ifStmt.ElseIfClauses[eIdx];
            var afterEifTok = eIdx + 1 < ifStmt.ElseIfClauses.Count
                ? ifStmt.ElseIfClauses[eIdx + 1].ElseIfKeyword
                : (ifStmt.ElseClause?.ElseKeyword ?? ifStmt.EndKeyword);
            parts.Add(Doc.HardLine);
            parts.Add(BqLayoutHelpers.EmitToken(ctx, eif.ElseIfKeyword, BqTokenRules.FormatKeyword(ctx, eif.ElseIfKeyword)));
            parts.Add(Doc.Text(" "));
            parts.Add(BqExpressionFormatter.FormatExpression(ctx, eif.Condition, ectx));
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, eif.ThenKeyword, BqTokenRules.FormatKeyword(ctx, eif.ThenKeyword)));
            parts.Add(FormatBlockInner(ctx, eif.Statements, afterEifTok));
        }

        if (ifStmt.ElseClause is { } el)
        {
            parts.Add(Doc.HardLine);
            parts.Add(BqLayoutHelpers.EmitToken(ctx, el.ElseKeyword, BqTokenRules.FormatKeyword(ctx, el.ElseKeyword)));
            parts.Add(FormatBlockInner(ctx, el.Statements, ifStmt.EndKeyword));
        }

        parts.Add(Doc.HardLine);
        parts.Add(BqLayoutHelpers.EmitToken(ctx, ifStmt.EndKeyword, BqTokenRules.FormatKeyword(ctx, ifStmt.EndKeyword)));
        parts.Add(Doc.Text(" "));
        parts.Add(BqLayoutHelpers.EmitToken(ctx, ifStmt.EndIfKeyword, BqTokenRules.FormatKeyword(ctx, ifStmt.EndIfKeyword)));
        return Doc.Concat(parts);
    }

    private static Doc FormatLoop(BqFormatContext ctx, GoogleSqlLoopStatement loop)
    {
        var parts = new List<Doc>(10)
        {
            FormatLabelPrefix(ctx, loop.Label),
            BqLayoutHelpers.EmitToken(ctx, loop.LoopKeyword, BqTokenRules.FormatKeyword(ctx, loop.LoopKeyword)),
            FormatBlockInner(ctx, loop.Statements, loop.EndKeyword),
            Doc.HardLine,
            BqLayoutHelpers.EmitToken(ctx, loop.EndKeyword, BqTokenRules.FormatKeyword(ctx, loop.EndKeyword)),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, loop.EndLoopKeyword, BqTokenRules.FormatKeyword(ctx, loop.EndLoopKeyword))
        };
        if (loop.EndLabel is not null)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, loop.EndLabel, loop.EndLabel.Text));
        }
        return Doc.Concat(parts);
    }

    private static Doc FormatWhile(BqFormatContext ctx, GoogleSqlWhileStatement wh)
    {
        var parts = new List<Doc>(12)
        {
            FormatLabelPrefix(ctx, wh.Label),
            BqLayoutHelpers.EmitToken(ctx, wh.WhileKeyword, BqTokenRules.FormatKeyword(ctx, wh.WhileKeyword)),
            Doc.Text(" "),
            BqExpressionFormatter.FormatExpression(ctx, wh.Condition, new BqExpressionFormatter.ExprContext(AllowQualifyBareColumns: false)),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, wh.DoKeyword, BqTokenRules.FormatKeyword(ctx, wh.DoKeyword)),
            FormatBlockInner(ctx, wh.Statements, wh.EndKeyword),
            Doc.HardLine,
            BqLayoutHelpers.EmitToken(ctx, wh.EndKeyword, BqTokenRules.FormatKeyword(ctx, wh.EndKeyword)),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, wh.EndWhileKeyword, BqTokenRules.FormatKeyword(ctx, wh.EndWhileKeyword))
        };
        if (wh.EndLabel is not null)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, wh.EndLabel, wh.EndLabel.Text));
        }
        return Doc.Concat(parts);
    }

    private static Doc FormatFor(BqFormatContext ctx, GoogleSqlForStatement f)
    {
        var parts = new List<Doc>(16)
        {
            FormatLabelPrefix(ctx, f.Label),
            BqLayoutHelpers.EmitToken(ctx, f.ForKeyword, BqTokenRules.FormatKeyword(ctx, f.ForKeyword)),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, f.VariableName, BqTokenRules.FormatIdentifierToken(ctx, f.VariableName, allowIdentCase: false)),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, f.InKeyword, BqTokenRules.FormatKeyword(ctx, f.InKeyword)),
            Doc.Text(BqLayoutHelpers.KwParenSpace(ctx, f.InKeyword, f.OpenParen)),
            BqExpressionFormatter.FormatParenthesizedSubquery(ctx, f.OpenParen, f.Query, f.CloseParen, prevTok: f.InKeyword),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, f.DoKeyword, BqTokenRules.FormatKeyword(ctx, f.DoKeyword)),
            FormatBlockInner(ctx, f.Statements, f.EndKeyword),
            Doc.HardLine,
            BqLayoutHelpers.EmitToken(ctx, f.EndKeyword, BqTokenRules.FormatKeyword(ctx, f.EndKeyword)),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, f.EndForKeyword, BqTokenRules.FormatKeyword(ctx, f.EndForKeyword))
        };
        if (f.EndLabel is not null)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, f.EndLabel, f.EndLabel.Text));
        }
        return Doc.Concat(parts);
    }

    private static Doc FormatRepeat(BqFormatContext ctx, GoogleSqlRepeatStatement rep)
    {
        var parts = new List<Doc>(12)
        {
            FormatLabelPrefix(ctx, rep.Label),
            BqLayoutHelpers.EmitToken(ctx, rep.RepeatKeyword, BqTokenRules.FormatKeyword(ctx, rep.RepeatKeyword)),
            FormatBlockInner(ctx, rep.Statements, rep.UntilKeyword),
            Doc.HardLine,
            BqLayoutHelpers.EmitToken(ctx, rep.UntilKeyword, BqTokenRules.FormatKeyword(ctx, rep.UntilKeyword)),
            Doc.Text(" "),
            BqExpressionFormatter.FormatExpression(ctx, rep.Condition, new BqExpressionFormatter.ExprContext(AllowQualifyBareColumns: false)),
            Doc.HardLine,
            BqLayoutHelpers.EmitToken(ctx, rep.EndKeyword, BqTokenRules.FormatKeyword(ctx, rep.EndKeyword)),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, rep.EndRepeatKeyword, BqTokenRules.FormatKeyword(ctx, rep.EndRepeatKeyword))
        };
        if (rep.EndLabel is not null)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, rep.EndLabel, rep.EndLabel.Text));
        }
        return Doc.Concat(parts);
    }

    private static Doc FormatCaseStmt(BqFormatContext ctx, GoogleSqlCaseStatement cs)
    {
        var ectx = new BqExpressionFormatter.ExprContext(AllowQualifyBareColumns: false);
        var parts = new List<Doc>(16)
        {
            BqLayoutHelpers.EmitToken(ctx, cs.CaseKeyword, BqTokenRules.FormatKeyword(ctx, cs.CaseKeyword))
        };
        if (cs.InputExpression is not null)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqExpressionFormatter.FormatExpression(ctx, cs.InputExpression, ectx));
        }
        for (var wIdx = 0; wIdx < cs.WhenClauses.Count; wIdx++)
        {
            var w = cs.WhenClauses[wIdx];
            var afterWhenTok = wIdx + 1 < cs.WhenClauses.Count
                ? cs.WhenClauses[wIdx + 1].WhenKeyword
                : (cs.ElseClause?.ElseKeyword ?? cs.EndKeyword);
            parts.Add(Doc.HardLine);
            parts.Add(BqLayoutHelpers.EmitToken(ctx, w.WhenKeyword, BqTokenRules.FormatKeyword(ctx, w.WhenKeyword)));
            parts.Add(Doc.Text(" "));
            parts.Add(BqExpressionFormatter.FormatExpression(ctx, w.Condition, ectx));
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, w.ThenKeyword, BqTokenRules.FormatKeyword(ctx, w.ThenKeyword)));
            parts.Add(FormatBlockInner(ctx, w.Statements, afterWhenTok));
        }
        if (cs.ElseClause is { } el)
        {
            parts.Add(Doc.HardLine);
            parts.Add(BqLayoutHelpers.EmitToken(ctx, el.ElseKeyword, BqTokenRules.FormatKeyword(ctx, el.ElseKeyword)));
            parts.Add(FormatBlockInner(ctx, el.Statements, cs.EndKeyword));
        }
        parts.Add(Doc.HardLine);
        parts.Add(BqLayoutHelpers.EmitToken(ctx, cs.EndKeyword, BqTokenRules.FormatKeyword(ctx, cs.EndKeyword)));
        parts.Add(Doc.Text(" "));
        parts.Add(BqLayoutHelpers.EmitToken(ctx, cs.EndCaseKeyword, BqTokenRules.FormatKeyword(ctx, cs.EndCaseKeyword)));
        return Doc.Concat(parts);
    }

    private static Doc FormatCall(BqFormatContext ctx, GoogleSqlCallStatement call)
    {
        var ectx = new BqExpressionFormatter.ExprContext(AllowQualifyBareColumns: false);
        var parts = new List<Doc>(call.Arguments.Count * 2 + 6)
        {
            BqLayoutHelpers.EmitToken(ctx, call.CallKeyword, BqTokenRules.FormatKeyword(ctx, call.CallKeyword)),
            Doc.Text(" "),
            EmitTableNameNode(ctx, call.ProcedureName),
            Doc.Text(BqLayoutHelpers.FnParenSpace(ctx, call.ProcedureName.Segments[^1].Tokens[^1], call.OpenParen)),
            BqLayoutHelpers.EmitToken(ctx, call.OpenParen, "(")
        };
        for (var i = 0; i < call.Arguments.Count; i++)
        {
            parts.Add(BqExpressionFormatter.FormatArgument(ctx, call.Arguments[i], ectx));
            if (i < call.Arguments.Count - 1)
                parts.Add(BqLayoutHelpers.EmitInlineComma(ctx, call.Arguments[i].TrailingComma, BqLayoutHelpers.FirstToken(call.Arguments[i + 1])));
            else if (call.Arguments[i].TrailingComma is not null)
                parts.Add(BqLayoutHelpers.EmitFinalTrailingComma(ctx, call.Arguments[i].TrailingComma, isMultiLine: false, "trailing", allowAdd: false));
        }
        parts.Add(BqLayoutHelpers.EmitToken(ctx, call.CloseParen, ")"));
        return Doc.Concat(parts);
    }

    private static Doc FormatExecuteImmediate(BqFormatContext ctx, GoogleSqlExecuteImmediateStatement exec)
    {
        var ectx = new BqExpressionFormatter.ExprContext(AllowQualifyBareColumns: false);
        var parts = new List<Doc>(12)
        {
            BqLayoutHelpers.EmitToken(ctx, exec.ExecuteKeyword, BqTokenRules.FormatKeyword(ctx, exec.ExecuteKeyword)),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, exec.ImmediateKeyword, BqTokenRules.FormatKeyword(ctx, exec.ImmediateKeyword)),
            Doc.Text(" "),
            BqExpressionFormatter.FormatExpression(ctx, exec.SqlExpression, ectx)
        };
        if (exec.IntoClause is { } intoC)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, intoC.IntoKeyword, BqTokenRules.FormatKeyword(ctx, intoC.IntoKeyword)));
            parts.Add(Doc.Text(" "));
            for (var i = 0; i < intoC.Targets.Count; i++)
            {
                parts.Add(BqLayoutHelpers.EmitToken(ctx, intoC.Targets[i].Identifier, BqTokenRules.FormatIdentifierToken(ctx, intoC.Targets[i].Identifier, allowIdentCase: false)));
                if (i < intoC.Targets.Count - 1)
                    parts.Add(BqLayoutHelpers.EmitInlineComma(ctx, intoC.Targets[i].TrailingComma, intoC.Targets[i + 1].Identifier));
            }
        }
        if (exec.UsingClause is { } usingC)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, usingC.UsingKeyword, BqTokenRules.FormatKeyword(ctx, usingC.UsingKeyword)));
            parts.Add(Doc.Text(" "));
            for (var i = 0; i < usingC.Arguments.Count; i++)
            {
                parts.Add(BqExpressionFormatter.FormatArgument(ctx, usingC.Arguments[i], ectx));
                if (i < usingC.Arguments.Count - 1)
                    parts.Add(BqLayoutHelpers.EmitInlineComma(ctx, usingC.Arguments[i].TrailingComma, BqLayoutHelpers.FirstToken(usingC.Arguments[i + 1])));
            }
        }
        return Doc.Concat(parts);
    }

    private static Doc FormatRaise(BqFormatContext ctx, GoogleSqlRaiseStatement raise)
    {
        var parts = new List<Doc>(10)
        {
            BqLayoutHelpers.EmitToken(ctx, raise.RaiseKeyword, BqTokenRules.FormatKeyword(ctx, raise.RaiseKeyword))
        };
        if (raise.UsingKeyword is not null && raise.MessageKeyword is not null && raise.EqualsToken is not null && raise.MessageExpression is not null)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, raise.UsingKeyword, BqTokenRules.FormatKeyword(ctx, raise.UsingKeyword)));
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, raise.MessageKeyword, BqTokenRules.FormatKeyword(ctx, raise.MessageKeyword)));
            var (beforeEq, afterEq) = BqExpressionFormatter.OperatorPadding(
                ctx, "assignment", raise.MessageKeyword, raise.EqualsToken, raise.EqualsToken, BqLayoutHelpers.FirstToken(raise.MessageExpression));
            parts.Add(Doc.Text(beforeEq));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, raise.EqualsToken, "="));
            parts.Add(Doc.Text(afterEq));
            parts.Add(BqExpressionFormatter.FormatExpression(ctx, raise.MessageExpression, new BqExpressionFormatter.ExprContext(AllowQualifyBareColumns: false)));
        }
        return Doc.Concat(parts);
    }

    private static Doc FormatControlFlow(BqFormatContext ctx, GoogleSqlControlFlowStatement cf)
    {
        var kw = BqLayoutHelpers.EmitToken(ctx, cf.Keyword, BqTokenRules.FormatKeyword(ctx, cf.Keyword));
        if (cf.TargetLabel is null) return kw;
        return Doc.Concat(kw, Doc.Text(" "), BqLayoutHelpers.EmitToken(ctx, cf.TargetLabel, cf.TargetLabel.Text));
    }

    private static Doc FormatUtility(BqFormatContext ctx, GoogleSqlUtilityStatement util) =>
        Doc.Concat(
            BqLayoutHelpers.EmitToken(ctx, util.LeadKeyword, BqTokenRules.FormatKeyword(ctx, util.LeadKeyword)),
            FormatRawTokenSpan(ctx, util.BodyTokens, leadingSpace: util.BodyTokens.Count > 0));

    // ── Shared Helpers ──

    private static Doc EmitTableNameNode(BqFormatContext ctx, GoogleSqlNameNode name) =>
        BqLayoutHelpers.EmitTableNameNode(ctx, name, isCteReference: false);

    private static Doc FormatTableAlias(BqFormatContext ctx, GoogleSqlAliasClause alias)
    {
        var mode = ctx.CanNormalize("tableAliasAs") ? ctx.Options.TableAliasAs : "preserve";
        if (ctx.IsSentinelToken(alias.Alias)) mode = "preserve";
        var aliasDoc = BqLayoutHelpers.EmitToken(ctx, alias.Alias, BqTokenRules.FormatIdentifierToken(ctx, alias.Alias, allowIdentCase: false));

        if (mode == "always")
        {
            if (alias.AsKeyword is not null)
                return Doc.Concat(Doc.Text(" "), BqLayoutHelpers.EmitToken(ctx, alias.AsKeyword, BqTokenRules.FormatKeyword(ctx, alias.AsKeyword)), Doc.Text(" "), aliasDoc);
            var insAs = BqTokenRules.FormatInsertedKeyword(ctx, "AS");
            ctx.RecordEdit("normalize", "tableAliasAs", null, insAs);
            return Doc.Concat(Doc.Text(" "), Doc.Text(insAs), Doc.Text(" "), aliasDoc);
        }
        if (mode == "omit")
        {
            if (alias.AsKeyword is not null)
            {
                ctx.RecordEdit("normalize", "tableAliasAs", alias.AsKeyword.Text, null);
                var omittedComments = BqLayoutHelpers.EmitOmittedTokenComments(ctx, alias.AsKeyword);
                return Doc.Concat(omittedComments, omittedComments is EmptyDoc ? Doc.Text(" ") : BqLayoutHelpers.SpaceAfter(omittedComments), aliasDoc);
            }
            return Doc.Concat(Doc.Text(" "), aliasDoc);
        }
        if (alias.AsKeyword is not null)
            return Doc.Concat(Doc.Text(" "), BqLayoutHelpers.EmitToken(ctx, alias.AsKeyword, BqTokenRules.FormatKeyword(ctx, alias.AsKeyword)), Doc.Text(" "), aliasDoc);
        return Doc.Concat(Doc.Text(" "), aliasDoc);
    }

    private static readonly HashSet<string> NonReservedDdlUtilityKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "TABLE", "VIEW", "KEY", "ENFORCED", "ADD", "COLUMN", "DROP", "ALTER", "REPLACE",
        "TEMP", "TEMPORARY", "MATERIALIZED", "EXTERNAL", "FUNCTION", "PROCEDURE", "ROUTINE",
        "SCHEMA", "DATASET", "SNAPSHOT", "CLONE", "COPY", "OPTIONS", "PRIMARY", "FOREIGN",
        "REFERENCES", "CONSTRAINT", "STORED", "GENERATED", "ALWAYS", "HIDDEN", "DATA", "TYPE",
        "RENAME", "CLUSTER", "PARTITION", "RETURNS", "LANGUAGE", "DETERMINISTIC", "REMOTE",
        "CONNECTION", "BEGIN", "TRANSACTION", "COMMIT", "ROLLBACK", "EXPORT", "LOAD", "TRUNCATE",
        "ASSERT", "GRANT", "REVOKE", "ROW", "ACCESS", "POLICY", "FILTER", "SEARCH", "VECTOR",
        "INDEX", "CAPACITY", "RESERVATION", "ASSIGNMENT", "MODEL", "TRANSFORM", "REPLICA",
        "UNDROP", "PRIVILEGES", "RESTRICT", "CASCADE", "ONLY", "VALUES", "BODY", "INPUT", "OUTPUT",
        "IF", "EXISTS", "NOT", "NULL", "DEFAULT", "SET", "STORING"
    };

    private static readonly HashSet<string> IdentifierIntroKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "TABLE", "VIEW", "SCHEMA", "DATASET", "FUNCTION", "PROCEDURE", "ROUTINE", "MODEL",
        "INDEX", "POLICY", "EXISTS", "FROM", "JOIN", "INTO", "SELECT", "WHERE", "AND", "OR",
        "BY", "ON", "AS", "SET", "COLUMN", "CONSTRAINT", "TO"
    };

    private static bool IsKnownKeywordPair(GoogleSqlToken prev, GoogleSqlToken cur) =>
        (prev.IsKeyword("SET") && (cur.IsKeyword("OPTIONS") || cur.IsKeyword("DATA") || cur.IsKeyword("DEFAULT")))
        || (prev.IsKeyword("TABLE") && (cur.IsKeyword("IF") || cur.IsKeyword("FUNCTION")))
        || (prev.IsKeyword("VIEW") && cur.IsKeyword("IF"))
        || (prev.IsKeyword("SCHEMA") && cur.IsKeyword("IF"))
        || (prev.IsKeyword("DATASET") && cur.IsKeyword("IF"))
        || (prev.IsKeyword("FUNCTION") && cur.IsKeyword("IF"))
        || (prev.IsKeyword("PROCEDURE") && cur.IsKeyword("IF"))
        || (prev.IsKeyword("ROUTINE") && cur.IsKeyword("IF"))
        || (prev.IsKeyword("INDEX") && cur.IsKeyword("IF"))
        || (prev.IsKeyword("POLICY") && cur.IsKeyword("IF"))
        || (prev.IsKeyword("OR") && cur.IsKeyword("REPLACE"))
        || (prev.IsKeyword("MODEL") && cur.IsKeyword("IF"))
        || (prev.IsKeyword("COLUMN") && cur.IsKeyword("IF"))
        || (prev.IsKeyword("CONSTRAINT") && cur.IsKeyword("IF"))
        || (prev.IsKeyword("ON") && (cur.IsKeyword("TABLE") || cur.IsKeyword("VIEW") || cur.IsKeyword("SCHEMA")
            || cur.IsKeyword("DATASET") || cur.IsKeyword("MODEL") || cur.IsKeyword("ROUTINE")
            || cur.IsKeyword("EXTERNAL") || cur.IsKeyword("FUNCTION") || cur.IsKeyword("PROCEDURE")));

    private static bool IsCommaSeparatedDdlActionKeyword(GoogleSqlToken cur, GoogleSqlToken? next) =>
        next is { Kind: GoogleSqlTokenKind.Word }
        && ((cur.IsKeyword("ADD") && (next.IsKeyword("COLUMN") || next.IsKeyword("CONSTRAINT") || next.IsKeyword("PRIMARY") || next.IsKeyword("FOREIGN")))
            || (cur.IsKeyword("DROP") && (next.IsKeyword("COLUMN") || next.IsKeyword("CONSTRAINT") || next.IsKeyword("PRIMARY") || next.IsKeyword("FOREIGN")))
            || (cur.IsKeyword("ALTER") && next.IsKeyword("COLUMN"))
            || (cur.IsKeyword("RENAME") && (next.IsKeyword("COLUMN") || next.IsKeyword("TO")))
            || (cur.IsKeyword("SET") && (next.IsKeyword("OPTIONS") || next.IsKeyword("DEFAULT") || next.IsKeyword("DATA"))));

    private static bool IsRawTypeNamePosition(IReadOnlyList<GoogleSqlToken> tokens, int i, int typeAngleDepth, bool inCastAfterAs)
    {
        if (typeAngleDepth > 0)
        {
            // Inside ARRAY<type>, RANGE<type>, STRUCT<col type, ...>: skip STRUCT field names immediately after `<` or `,` when followed by a type name
            var prev = tokens[i - 1];
            if (prev.Kind is GoogleSqlTokenKind.LessThan or GoogleSqlTokenKind.Comma)
            {
                if (i + 1 < tokens.Count && tokens[i + 1].Kind == GoogleSqlTokenKind.Word && BqTokenRules.IsBuiltInTypeName(tokens[i + 1].Text))
                    return false;
            }
            return true;
        }
        if (inCastAfterAs)
            return true;
        // `SET DATA TYPE <type>`
        if (i >= 2 && tokens[i - 1].IsKeyword("TYPE") && tokens[i - 2].IsKeyword("DATA"))
            return true;
        // `ADD COLUMN <col> <type>`
        if (i >= 2 && tokens[i - 1].Kind is GoogleSqlTokenKind.Word or GoogleSqlTokenKind.BacktickIdentifier
            && tokens[i - 2].IsKeyword("COLUMN")
            && (i < 3 || tokens[i - 3].IsKeyword("ADD")))
            return true;
        // `ADD COLUMN IF NOT EXISTS <col> <type>`
        if (i >= 5 && tokens[i - 1].Kind is GoogleSqlTokenKind.Word or GoogleSqlTokenKind.BacktickIdentifier
            && tokens[i - 2].IsKeyword("EXISTS") && tokens[i - 3].IsKeyword("NOT")
            && tokens[i - 4].IsKeyword("IF") && tokens[i - 5].IsKeyword("COLUMN"))
            return true;
        return false;
    }

    public static Doc FormatRawTokenSpan(BqFormatContext ctx, IReadOnlyList<GoogleSqlToken> tokens, bool leadingSpace)
    {
        if (tokens.Count == 0) return Doc.Empty;
        var parts = new List<Doc>(tokens.Count * 2 + 1);
        var prevWasKeyword = false;
        var prevWasType = false;
        var typeAngleDepth = 0;
        var parenDepth = 0;
        var castParenDepths = new Stack<int>();

        var lineBroken = false;
        for (var i = 0; i < tokens.Count; i++)
        {
            var tok = tokens[i];
            var nextTok = i + 1 < tokens.Count ? tokens[i + 1] : null;
            if (i == 0)
            {
                if (leadingSpace) parts.Add(Doc.Text(" "));
            }
            else
            {
                var prev = tokens[i - 1];
                if (!lineBroken && NeedsSpaceBetweenRawTokens(prev, tok))
                    parts.Add(Doc.Text(" "));
            }
            lineBroken = false;

            if (tok.Kind == GoogleSqlTokenKind.OpenParen)
            {
                parenDepth++;
                if (i > 0 && (tokens[i - 1].IsKeyword("CAST") || tokens[i - 1].IsKeyword("SAFE_CAST")))
                    castParenDepths.Push(parenDepth);
            }
            else if (tok.Kind == GoogleSqlTokenKind.CloseParen)
            {
                if (castParenDepths.Count > 0 && castParenDepths.Peek() == parenDepth)
                    castParenDepths.Pop();
                if (parenDepth > 0) parenDepth--;
            }
            else if (tok.Kind == GoogleSqlTokenKind.LessThan && prevWasType)
            {
                typeAngleDepth++;
            }
            else if (tok.Kind == GoogleSqlTokenKind.GreaterThan && typeAngleDepth > 0)
            {
                typeAngleDepth--;
            }

            // H1, M2 & H2: Guard ReservedKeywords only against dot-adjacent member/qualifier positions,
            // guard NonReservedDdlUtilityKeywords against dot-adjacent and IdentifierIntroKeywords positions
            // (allowing comma-separated ALTER TABLE actions like `, ADD COLUMN ...`), and apply FormatTypeName
            // strictly in syntactic type positions (never rewriting column names like `integer`/`boolean`/`date` in ASSERT!).
            var followedByDot = nextTok is { Kind: GoogleSqlTokenKind.Dot };
            var precededByDot = i > 0 && tokens[i - 1].Kind == GoogleSqlTokenKind.Dot;
            var precededByCommaAction = i > 0 && tokens[i - 1].Kind == GoogleSqlTokenKind.Comma && IsCommaSeparatedDdlActionKeyword(tok, nextTok);
            var precededByIdentPos = i > 0 && !precededByCommaAction && (tokens[i - 1].Kind is GoogleSqlTokenKind.Dot or GoogleSqlTokenKind.OpenParen or GoogleSqlTokenKind.Comma
                || (prevWasKeyword && IdentifierIntroKeywords.Contains(tokens[i - 1].Text) && !IsKnownKeywordPair(tokens[i - 1], tok)));
            var inCastAfterAs = castParenDepths.Count > 0 && castParenDepths.Peek() == parenDepth
                && i > 0 && prevWasKeyword && tokens[i - 1].IsKeyword("AS");
            var isTypePos = tok.Kind == GoogleSqlTokenKind.Word && !followedByDot && !precededByDot
                && IsRawTypeNamePosition(tokens, i, typeAngleDepth, inCastAfterAs);
            var isKw = false;
            var isType = false;
            string formatted;
            if (tok.Kind == GoogleSqlTokenKind.Word && tok.Role == GoogleSqlTokenRole.Keyword)
            {
                formatted = BqTokenRules.FormatKeyword(ctx, tok);
                isKw = true;
            }
            else if (tok.Kind == GoogleSqlTokenKind.Word && tok.Role == GoogleSqlTokenRole.TypeName)
            {
                formatted = BqTokenRules.FormatTypeName(ctx, tok);
                isType = true;
            }
            else if (tok.Kind == GoogleSqlTokenKind.Word && !followedByDot && !precededByDot
                && nextTok is { Kind: GoogleSqlTokenKind.OpenParen }
                && !ctx.DeclaredTempFunctions.Contains(tok.Text)
                && BqTokenRules.IsBuiltInFunction(tok.Text))
            {
                formatted = BqTokenRules.FormatBuiltInFunctionToken(ctx, tok);
            }
            else if (isTypePos && BqTokenRules.IsBuiltInTypeName(tok.Text))
            {
                formatted = BqTokenRules.FormatTypeName(ctx, tok);
                isType = true;
            }
            else if (tok.Kind == GoogleSqlTokenKind.Word && !followedByDot && !precededByDot
                && GoogleSqlParser.ReservedKeywords.Contains(tok.Text))
            {
                formatted = BqTokenRules.FormatKeyword(ctx, tok);
                isKw = true;
            }
            else if (tok.Kind == GoogleSqlTokenKind.Word && !followedByDot && !precededByIdentPos
                && NonReservedDdlUtilityKeywords.Contains(tok.Text))
            {
                formatted = BqTokenRules.FormatKeyword(ctx, tok);
                isKw = true;
            }
            else if (tok.Kind == GoogleSqlTokenKind.StringLiteral)
            {
                formatted = BqTokenRules.FormatStringLiteral(ctx, tok);
            }
            else if (tok.Kind == GoogleSqlTokenKind.NumberLiteral)
            {
                formatted = BqTokenRules.FormatNumberLiteral(ctx, tok);
            }
            else if (tok.Kind == GoogleSqlTokenKind.NotEqual)
            {
                formatted = BqTokenRules.FormatOperator(ctx, tok);
            }
            else
            {
                formatted = tok.Text;
            }
            prevWasKeyword = isKw;
            prevWasType = isType;
            parts.Add(BqLayoutHelpers.EmitToken(ctx, tok, formatted, isVerbatim: tok.Kind == GoogleSqlTokenKind.StringLiteral && tok.IsTripleQuoted));
            // A comment on its own line below a comma that starts its line prints beside that comma, then breaks the line
            // (SqlFormatCore.Print). The next pass reads it as the comma's trailing comment: a block comment there would
            // join the next token to it, so the line break after it is kept.
            if (nextTok is not null && tok.Kind == GoogleSqlTokenKind.Comma && StartsItsLine(i > 0 ? tokens[i - 1] : null, tok)
                && EndsWithBlockCommentBeforeLineBreak(tok.TrailingTrivia))
            {
                parts.Add(Doc.HardLine);
                lineBroken = true;
            }
        }
        return Doc.Concat(parts);
    }

    // Nothing but whitespace before the token on its line.
    private static bool StartsItsLine(GoogleSqlToken? prev, GoogleSqlToken tok)
    {
        for (var i = tok.LeadingTrivia.Count - 1; i >= 0; i--)
        {
            var kind = tok.LeadingTrivia[i].Kind;
            if (kind == GoogleSqlTriviaKind.NewLine) return true;
            if (kind != GoogleSqlTriviaKind.Whitespace) return false;
        }
        if (prev is null) return (tok.LeadingTrivia.Count > 0 ? tok.LeadingTrivia[0].Column : tok.Column) == 1;
        for (var i = prev.TrailingTrivia.Count - 1; i >= 0; i--)
        {
            var kind = prev.TrailingTrivia[i].Kind;
            if (kind == GoogleSqlTriviaKind.NewLine) return true;
            if (kind != GoogleSqlTriviaKind.Whitespace) return false;
        }
        return false;
    }

    // Trailing trivia whose last comment is a block comment with a line break after it.
    private static bool EndsWithBlockCommentBeforeLineBreak(IReadOnlyList<GoogleSqlTrivia> trailing)
    {
        var sawNewLine = false;
        for (var i = trailing.Count - 1; i >= 0; i--)
        {
            var kind = trailing[i].Kind;
            if (kind == GoogleSqlTriviaKind.NewLine) sawNewLine = true;
            else if (kind != GoogleSqlTriviaKind.Whitespace) return sawNewLine && kind == GoogleSqlTriviaKind.BlockComment;
        }
        return false;
    }

    private static bool NeedsSpaceBetweenRawTokens(GoogleSqlToken prev, GoogleSqlToken cur)
    {
        if (prev.Kind is GoogleSqlTokenKind.Dot or GoogleSqlTokenKind.OpenParen or GoogleSqlTokenKind.OpenBracket)
            return false;
        if (cur.Kind is GoogleSqlTokenKind.Dot or GoogleSqlTokenKind.Comma or GoogleSqlTokenKind.CloseParen or GoogleSqlTokenKind.CloseBracket or GoogleSqlTokenKind.Semicolon)
            return false;
        if (cur.Kind == GoogleSqlTokenKind.OpenParen && prev.Kind == GoogleSqlTokenKind.Word && !GoogleSqlParser.ReservedKeywords.Contains(prev.Text))
            return false;
        // C2: Preserve exact adjacency for `<<`, `>>`, and generic angle brackets (`ARRAY<ARRAY<INT64>>`)!
        if ((prev.Kind == GoogleSqlTokenKind.GreaterThan && cur.Kind == GoogleSqlTokenKind.GreaterThan)
            || (prev.Kind == GoogleSqlTokenKind.LessThan && cur.Kind == GoogleSqlTokenKind.LessThan)
            || (prev.Kind == GoogleSqlTokenKind.LessThan && !BqLayoutHelpers.HasHorizontalSpaceBetween(prev, cur))
            || (cur.Kind is GoogleSqlTokenKind.LessThan or GoogleSqlTokenKind.GreaterThan && !BqLayoutHelpers.HasHorizontalSpaceBetween(prev, cur)))
            return BqLayoutHelpers.HasHorizontalSpaceBetween(prev, cur);
        // Preserve glued hyphenated identifiers (`my-proj.ds.tbl`)
        if (prev.Kind == GoogleSqlTokenKind.Minus || cur.Kind == GoogleSqlTokenKind.Minus)
            return BqLayoutHelpers.HasHorizontalSpaceBetween(prev, cur);
        return true;
    }
}
