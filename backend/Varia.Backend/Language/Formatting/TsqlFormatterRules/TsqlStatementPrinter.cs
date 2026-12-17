using System.Text;
using Microsoft.SqlServer.TransactSql.ScriptDom;

namespace Varia.Backend.Language.Formatting.TsqlFormatterRules;

/// <summary>
/// AST-to-Doc-IR printer for T-SQL statements, batch lists, semicolons / <c>;WITH</c>,
/// CTEs, <c>SELECT</c> queries (both left-aligned and River), <c>FROM</c>/<c>JOIN</c>/<c>APPLY</c>,
/// <c>WHERE</c>/<c>HAVING</c> anchors, <c>GROUP BY</c>/<c>ORDER BY</c>, and set operations.
/// </summary>
internal sealed class TsqlStatementPrinter
{
    private readonly TsqlDocContext ctx;
    private readonly TsqlExpressionPrinter expr;
    private readonly TsqlDmlAndDdlPrinter dmlDdl;

    public TsqlStatementPrinter(TsqlDocContext ctx)
    {
        this.ctx = ctx;
        expr = new TsqlExpressionPrinter(ctx, (q, scope, isSub) => FormatQueryExpression(q, scope, isSub, cteColumns: null));
        dmlDdl = new TsqlDmlAndDdlPrinter(ctx, expr, this);
    }

    public Doc FormatBatchStatements(IList<TSqlStatement> statements, bool suppressFinalSemicolon = false)
    {
        if (statements.Count == 0)
        {
            var extraOnlySemis = CountStandaloneSemicolonsInRange(0, ctx.Stream.Count);
            var stripEmptySemis = ctx.Classes.Normalize && ctx.IsRuleEnabled("semicolons") && ctx.Options.Semicolons != "preserve";
            if (extraOnlySemis > 0 && !stripEmptySemis)
            {
                return ctx.EmitTokenRangePreserving(0, ctx.Stream.Count - 1, preserveOriginalLineBreaks: true, preserveOriginalIndent: true);
            }
            var onlyComments = ctx.Stream.TakeCommentsInRange(0, ctx.Stream.Count);
            if (extraOnlySemis > 0)
            {
                for (var s = 0; s < extraOnlySemis; s++)
                    ctx.DeclaredEdits.Add(new DeclaredTokenEdit("normalize", "semicolons", ";", null));
            }
            return FormatStandaloneCommentsOnly(onlyComments);
        }

        var doc = FormatStatementList(
            statements,
            rangeStartTokIdx: 0,
            rangeEndTokIdx: ctx.Stream.Count,
            isBatchLevel: true,
            suppressFinalSemicolon: suppressFinalSemicolon);
        return doc;
    }

    internal Doc FormatStatementList(
        IList<TSqlStatement> statements,
        int rangeStartTokIdx,
        int rangeEndTokIdx,
        bool isBatchLevel,
        bool requireFinalSemicolon = false,
        bool transferredFinalSemicolon = false,
        bool suppressFinalSemicolon = false,
        bool transferredOutFinalSemicolon = false,
        bool disallowLeadingSemicolonWith = false)
    {
        var parts = new List<Doc>();
        var cursorTok = rangeStartTokIdx;

        // Unified per-boundary semicolon accounting & planning:
        // Boundary `b` (0 <= b <= count) holds ALL `;` tokens between statement `b - 1`'s last non-semicolon code token
        // (or `LastTokenIndex + 1` when statement `b - 1` delegates trailing `;` to an inner statement list) and
        // statement `b`'s FirstTokenIndex (or `rangeEndTokIdx` for `b == count`).
        var count = statements.Count;
        var delegatesSemi = new bool[count];
        var effectiveFirst = new int[count];
        var effectiveLastCode = new int[count];
        var origBoundarySemis = new int[count + 1];
        var origTrailingSemi = new bool[count];
        var origLeadingSemiBeforeWith = new bool[count];
        var emitTrailingSemi = new bool[count];
        var emitLeadingSemiWith = new bool[count];
        var emitExtraSemis = new int[count + 1];
        var passRequireTrailingSemi = new bool[count];
        var passTransferredSemi = new bool[count];
        var passTransferredOutSemi = new bool[count];

        for (var i = 0; i < count; i++)
            effectiveFirst[i] = ctx.EffectiveFirstTokenIndex(statements[i]);

        for (var i = 0; i < count; i++)
        {
            var stmt = statements[i];
            var stmtFirst = effectiveFirst[i];
            var nextStart = i + 1 < count ? effectiveFirst[i + 1] : rangeEndTokIdx;
            delegatesSemi[i] = DelegatesTrailingSemicolon(stmt);

            var effEnd = stmt.LastTokenIndex;
            if (!delegatesSemi[i])
            {
                // Extend past ScriptDom's short LastTokenIndex on constructs like `TRUNCATE TABLE t WITH (PARTITIONS (1, 3 TO 5))`
                // where closing `))` tokens sit between `stmt.LastTokenIndex + 1` and the next `;` / statement!
                var scanEnd = Math.Min(nextStart, ctx.Stream.Count);
                for (var k = Math.Max(0, stmt.LastTokenIndex + 1); k < scanEnd; k++)
                {
                    var tt = ctx.Stream[k].TokenType;
                    if (TsqlTokenStream.IsTrivia(tt) || TsqlTokenStream.IsComment(tt)) continue;
                    if (tt == TSqlTokenType.Semicolon) break;
                    effEnd = k;
                }
                effEnd = ctx.Stream.FindLastCodeBeforeTrailingSemicolons(stmtFirst, effEnd);
            }
            else if (stmt is IfStatement or WhileStatement)
            {
                // If an unblocked IF/WHILE ends with a truncated leaf statement (e.g. `TRUNCATE TABLE t WITH (PARTITIONS (1, 3 TO 5))`),
                // advance effEnd past its unmatched closing `)` tokens (and optional `;`) so boundary semicolon/cursor accounting stays exact.
                effEnd = ExtendEndForTruncatedLeaf(UnwindFinalControlFlowBranch(stmt), effEnd, nextStart, includeTrailingSemi: true);
            }
            effectiveLastCode[i] = Math.Max(stmtFirst, effEnd);
        }

        for (var b = 0; b <= count; b++)
        {
            var gapStart = b == 0
                ? rangeStartTokIdx
                : (delegatesSemi[b - 1] ? Math.Max(statements[b - 1].LastTokenIndex, effectiveLastCode[b - 1]) + 1 : effectiveLastCode[b - 1] + 1);
            var gapEnd = b < count ? effectiveFirst[b] : rangeEndTokIdx;
            origBoundarySemis[b] = CountStandaloneSemicolonsInRange(gapStart, gapEnd);

            if (b == 0)
            {
                origLeadingSemiBeforeWith[0] = count > 0 && HasWithCte(statements[0]) && origBoundarySemis[0] > 0;
            }
            else if (b < count)
            {
                if (HasWithCte(statements[b]) && origBoundarySemis[b] == 1)
                {
                    var singleSemi = FindFirstSemicolonInRange(gapStart, gapEnd);
                    var isLeadingWith = singleSemi >= 0
                        && !ctx.Stream.HasNewlineBetween(singleSemi, effectiveFirst[b])
                        && ctx.Stream.HasNewlineBetween(effectiveLastCode[b - 1], singleSemi);
                    origTrailingSemi[b - 1] = !isLeadingWith;
                    origLeadingSemiBeforeWith[b] = isLeadingWith;
                }
                else if (HasWithCte(statements[b]) && origBoundarySemis[b] >= 2)
                {
                    origTrailingSemi[b - 1] = true;
                    origLeadingSemiBeforeWith[b] = true;
                }
                else
                {
                    origTrailingSemi[b - 1] = origBoundarySemis[b] > 0;
                    origLeadingSemiBeforeWith[b] = false;
                }
            }
            else
            {
                origTrailingSemi[count - 1] = origBoundarySemis[count] > 0;
            }
        }

        var stripEmptySemis = ctx.Classes.Normalize && ctx.IsRuleEnabled("semicolons") && ctx.Options.Semicolons != "preserve";

        PlanSemicolons(
            statements,
            delegatesSemi,
            origBoundarySemis,
            origTrailingSemi,
            origLeadingSemiBeforeWith,
            emitTrailingSemi,
            emitLeadingSemiWith,
            emitExtraSemis,
            passRequireTrailingSemi,
            passTransferredSemi,
            passTransferredOutSemi,
            requireFinalSemicolon,
            transferredFinalSemicolon,
            transferredOutFinalSemicolon,
            suppressFinalSemicolon,
            stripEmptySemis,
            disallowLeadingSemicolonWith);

        List<TsqlCommentInfo>? carriedStrayComments = null;

        for (var i = 0; i < count; i++)
        {
            ctx.CancellationToken.ThrowIfCancellationRequested();
            var stmt = statements[i];
            var stmtFirst = effectiveFirst[i];

            var leadingComments = ctx.Stream.TakeCommentsInRange(cursorTok, stmtFirst);
            if (carriedStrayComments is { Count: > 0 })
            {
                carriedStrayComments.AddRange(leadingComments);
                leadingComments = carriedStrayComments;
                carriedStrayComments = null;
            }

            if (emitExtraSemis[i] > 0 && leadingComments.Count > 0)
            {
                var blankCount = i > 0 ? Math.Min(ctx.Options.BlankBetweenStatements, ctx.Options.MaxBlankLines) : 0;
                if (!isBatchLevel && blankCount > 1) blankCount = 1;
                EmitInterleavedBoundary(
                    parts,
                    leadingComments,
                    cursorTok,
                    stmtFirst,
                    emitExtraSemis[i],
                    hasPrevStmt: i > 0,
                    hasNextStmt: true,
                    stmtBlankCount: blankCount);
            }
            else
            {
                if (i > 0)
                {
                    var blankCount = Math.Min(ctx.Options.BlankBetweenStatements, ctx.Options.MaxBlankLines);
                    if (!isBatchLevel && blankCount > 1) blankCount = 1;
                    if (leadingComments.Count > 0)
                    {
                        var leadingGap = Math.Max(blankCount, Math.Min(leadingComments[0].BlankLinesBefore, ctx.Options.MaxBlankLines));
                        parts.Add(leadingGap > 0 ? Doc.BlankLines(leadingGap) : Doc.HardLine);
                    }
                    else
                    {
                        parts.Add(blankCount > 0 ? Doc.BlankLines(blankCount) : Doc.HardLine);
                    }
                }

                if (leadingComments.Count > 0)
                {
                    parts.Add(ctx.RenderLeadingComments(leadingComments));
                }

                if (emitExtraSemis[i] > 0)
                {
                    parts.Add(Doc.Text(new string(';', emitExtraSemis[i])));
                }
            }

            var nextStart = i + 1 < count ? effectiveFirst[i + 1] : rangeEndTokIdx;

            var lastCodeBeforeSemi = effectiveLastCode[i];
            var semiSearchStart = delegatesSemi[i] ? Math.Max(stmt.LastTokenIndex, lastCodeBeforeSemi) + 1 : lastCodeBeforeSemi + 1;
            var firstSemiIdx = FindFirstSemicolonInRange(semiSearchStart, nextStart);
            var semiIdx = firstSemiIdx;

            var hasCommentsBeforeSemi = !delegatesSemi[i]
                && semiIdx > lastCodeBeforeSemi
                && ctx.Stream.HasCommentsInRange(lastCodeBeforeSemi + 1, semiIdx - 1);
            var deferSemiForPreSemiComments = emitTrailingSemi[i]
                && hasCommentsBeforeSemi
                && stmt is not (IfStatement or WhileStatement or BeginEndBlockStatement or TryCatchStatement);

            var stmtSnap = ctx.Snapshot();
            var appendSemiNow = emitTrailingSemi[i] && !deferSemiForPreSemiComments;
            var stmtDoc = FormatSingleStatement(
                stmt,
                leadingSemicolonWith: emitLeadingSemiWith[i],
                appendSemicolon: appendSemiNow,
                requireTrailingSemicolon: passRequireTrailingSemi[i],
                transferredOuterSemicolon: passTransferredSemi[i],
                transferredOutSemicolon: passTransferredOutSemi[i],
                fallbackEndTokIdx: lastCodeBeforeSemi);

            // Never move comments that appeared inside a statement past the end of the statement!
            // If any interior comment inside [stmtFirst..lastCodeBeforeSemi] wasn't explicitly
            // placed by the AST printer, roll back, emit token-preservingly, and report a `commentFallback` skipped span.
            if (ctx.Stream.HasCommentsInRange(stmtFirst, lastCodeBeforeSemi))
            {
                ctx.Restore(stmtSnap);
                var fallbackBody = FormatFallbackStatement(stmt, lastCodeBeforeSemi);
                if (emitLeadingSemiWith[i] && ctx.Stream[stmtFirst].TokenType != TSqlTokenType.Semicolon)
                    fallbackBody = Doc.Concat(Doc.Text(";"), fallbackBody);
                // Re-cased and re-indented, not verbatim: the printer reports where it lands, as the line diff cannot.
                var anchorId = ctx.NextOutputAnchorId();
                stmtDoc = Doc.Anchored(appendSemiNow
                    ? Doc.Concat(fallbackBody, Doc.Text(";"))
                    : fallbackBody, anchorId);

                var startLine = ctx.AbsoluteLineOf(stmtFirst);
                var endLine = Math.Max(startLine, ctx.AbsoluteLineOf(lastCodeBeforeSemi));
                ctx.SkippedSpans.Add(new FormatSqlSkippedSpan(
                    "commentFallback",
                    startLine,
                    endLine,
                    "Statement layout fell back to token-preserving casing to keep an interior comment in exact position.",
                    OutputAnchorId: anchorId));
            }
            else if (ctx.VerifyPerStatement
                && !passTransferredSemi[i]
                && !passTransferredOutSemi[i])
            {
                var verifyEndTok = delegatesSemi[i] ? Math.Max(stmt.LastTokenIndex, lastCodeBeforeSemi) : lastCodeBeforeSemi;
                if (!VerifySingleFormattedStatement(stmt, verifyEndTok, stmtDoc, stmtSnap, emitLeadingSemiWith[i], appendSemiNow))
                {
                    ctx.Restore(stmtSnap);
                    var fallbackBody = FormatFallbackStatement(stmt, lastCodeBeforeSemi);
                    if (emitLeadingSemiWith[i] && ctx.Stream[stmtFirst].TokenType != TSqlTokenType.Semicolon)
                        fallbackBody = Doc.Concat(Doc.Text(";"), fallbackBody);
                    var anchorId = ctx.NextOutputAnchorId();
                    stmtDoc = Doc.Anchored(appendSemiNow
                        ? Doc.Concat(fallbackBody, Doc.Text(";"))
                        : fallbackBody, anchorId);

                    var startLine = ctx.AbsoluteLineOf(stmtFirst);
                    var endLine = Math.Max(startLine, ctx.AbsoluteLineOf(lastCodeBeforeSemi));
                    ctx.SkippedSpans.Add(new FormatSqlSkippedSpan(
                        "unsupportedConstruct",
                        startLine,
                        endLine,
                        "Statement fell back to token-preserving formatting after verification mismatch.",
                        OutputAnchorId: anchorId));
                }
            }

            // Preserve comments that sat between the statement's last code token and its trailing `;`
            // (e.g. `SELECT 1 -- c\n;`) strictly BEFORE the `;` so relative comment/code order never changes!
            if (hasCommentsBeforeSemi && emitTrailingSemi[i])
            {
                var preSemiTrail = ctx.Stream.TryTakeTrailingLineComment(lastCodeBeforeSemi, semiIdx);
                var preSemiOthers = ctx.Stream.TakeCommentsInRange(lastCodeBeforeSemi + 1, semiIdx);
                var preParts = new List<Doc> { stmtDoc };
                var endedWithLineComment = false;
                if (preSemiTrail is not null)
                {
                    preParts.Add(ctx.TrailingCommentDoc(preSemiTrail));
                    endedWithLineComment = preSemiTrail.IsLineComment;
                }
                foreach (var c in preSemiOthers)
                {
                    preParts.Add(Doc.HardLine);
                    preParts.Add(TsqlDocContext.CommentDoc(c));
                    endedWithLineComment = c.IsLineComment;
                }
                if (deferSemiForPreSemiComments)
                {
                    if (endedWithLineComment) preParts.Add(Doc.HardLine);
                    preParts.Add(Doc.Text(";"));
                }
                stmtDoc = Doc.Concat(preParts);
            }

            // Attach trailing line comment on same line as statement end (after optional semicolon).
            // Never jump past unconsumed pre-semicolon comments when the semicolon itself was stripped.
            TsqlCommentInfo? trail = null;
            if (!hasCommentsBeforeSemi || emitTrailingSemi[i])
            {
                var trailingCheckStart = semiIdx > lastCodeBeforeSemi ? semiIdx : Math.Max(stmt.LastTokenIndex, lastCodeBeforeSemi);
                trail = ctx.Stream.TryTakeTrailingLineComment(trailingCheckStart, nextStart);
                if (trail is not null)
                {
                    stmtDoc = Doc.Concat(stmtDoc, ctx.TrailingCommentDoc(trail));
                }
            }

            // Consume any remaining comments strictly inside the statement body; comments after `lastCodeBeforeSemi`
            // (e.g. between stripped semicolons) belong to the boundary before the next statement so Pass 1 matches Pass 2.
            var strayEnd = delegatesSemi[i] ? Math.Max(stmt.LastTokenIndex, lastCodeBeforeSemi) : lastCodeBeforeSemi;
            var strayInside = ctx.Stream.TakeCommentsInRange(stmtFirst, Math.Min(strayEnd + 1, nextStart));
            if (strayInside.Count == 1 && !strayInside[0].IsLineComment && trail is null)
            {
                stmtDoc = Doc.Concat(stmtDoc, ctx.TrailingCommentDoc(strayInside[0]));
            }
            else if (strayInside.Count > 0)
            {
                carriedStrayComments = strayInside;
            }

            parts.Add(stmtDoc);
            var consumedFirstSemi = firstSemiIdx >= 0 && emitTrailingSemi[i];
            cursorTok = Math.Max(strayEnd + 1, consumedFirstSemi ? firstSemiIdx + 1 : strayEnd + 1);
            if (cursorTok > nextStart) cursorTok = nextStart;
        }

        // Emit any trailing extra semicolons and trailing comments at end of batch/block in exact stream order
        var trailingComments = ctx.Stream.TakeCommentsInRange(cursorTok, rangeEndTokIdx);
        if (carriedStrayComments is { Count: > 0 })
        {
            carriedStrayComments.AddRange(trailingComments);
            trailingComments = carriedStrayComments;
        }
        if (emitExtraSemis[count] > 0 && trailingComments.Count > 0)
        {
            EmitInterleavedBoundary(
                parts,
                trailingComments,
                cursorTok,
                rangeEndTokIdx,
                emitExtraSemis[count],
                hasPrevStmt: parts.Count > 0,
                hasNextStmt: false,
                stmtBlankCount: 0);
        }
        else
        {
            if (emitExtraSemis[count] > 0)
            {
                parts.Add(Doc.Text(new string(';', emitExtraSemis[count])));
            }
            if (trailingComments.Count > 0)
            {
                for (var i = 0; i < trailingComments.Count; i++)
                {
                    var c = trailingComments[i];
                    if (parts.Count > 0)
                    {
                        var blanks = Math.Min(c.BlankLinesBefore, ctx.Options.MaxBlankLines);
                        parts.Add(blanks > 0 ? Doc.BlankLines(blanks) : Doc.HardLine);
                    }
                    parts.Add(TsqlDocContext.CommentDoc(c));
                }
            }
        }

        return Doc.Concat(parts);
    }

    internal int ExtendEndForTruncatedLeaf(TSqlStatement leaf, int currentEnd, int maxExclusive, bool includeTrailingSemi = false)
    {
        if (leaf is not TruncateTableStatement || leaf.FirstTokenIndex < 0 || leaf.LastTokenIndex < leaf.FirstTokenIndex)
            return currentEnd;

        var openParens = 0;
        var scanLo = leaf.FirstTokenIndex;
        var scanHi = Math.Min(leaf.LastTokenIndex, ctx.Stream.Count - 1);
        for (var k = scanLo; k <= scanHi; k++)
        {
            var tt = ctx.Stream[k].TokenType;
            if (tt == TSqlTokenType.LeftParenthesis) openParens++;
            else if (tt == TSqlTokenType.RightParenthesis && openParens > 0) openParens--;
        }
        if (openParens == 0) return currentEnd;

        var end = Math.Max(currentEnd, leaf.LastTokenIndex);
        var limit = Math.Min(maxExclusive, ctx.Stream.Count);
        for (var k = leaf.LastTokenIndex + 1; k < limit && openParens > 0; k++)
        {
            var tt = ctx.Stream[k].TokenType;
            if (TsqlTokenStream.IsTrivia(tt) || TsqlTokenStream.IsComment(tt)) continue;
            if (tt == TSqlTokenType.RightParenthesis)
            {
                openParens--;
                end = k;
                continue;
            }
            break;
        }
        if (includeTrailingSemi)
        {
            var nextCode = ctx.Stream.FindNextCodeToken(end + 1, limit);
            if (nextCode >= 0 && ctx.Stream[nextCode].TokenType == TSqlTokenType.Semicolon)
                end = nextCode;
        }
        return end;
    }

    private void EmitInterleavedBoundary(
        List<Doc> parts,
        IReadOnlyList<TsqlCommentInfo> comments,
        int rangeStart,
        int rangeEnd,
        int extraSemiCount,
        bool hasPrevStmt,
        bool hasNextStmt,
        int stmtBlankCount)
    {
        // Collect the exact stream positions of up to `extraSemiCount` standalone semicolons in [rangeStart..rangeEnd)
        // so preserved extra semicolons and comments are NEVER reordered across each other.
        var semiPositions = new List<int>(extraSemiCount);
        var limit = Math.Min(rangeEnd, ctx.Stream.Count);
        for (var k = Math.Max(0, rangeStart); k < limit && semiPositions.Count < extraSemiCount; k++)
        {
            if (ctx.Stream[k].TokenType == TSqlTokenType.Semicolon)
                semiPositions.Add(k);
        }

        var ci = 0;
        var si = 0;
        var emittedAny = false;
        var emittedStmtGap = false;
        var lastTokIdx = rangeStart - 1;
        var lastWasLineComment = false;
        var lastWasSemi = false;

        while (ci < comments.Count || si < semiPositions.Count)
        {
            var pickSemi = si < semiPositions.Count
                && (ci >= comments.Count || semiPositions[si] < comments[ci].TokenIndex);

            if (pickSemi)
            {
                var semiTok = semiPositions[si++];
                var adjacentToPrev = (hasPrevStmt || emittedAny)
                    && !lastWasLineComment
                    && lastTokIdx >= 0
                    && !ctx.Stream.HasNewlineBetween(lastTokIdx, semiTok);
                if (!adjacentToPrev && (hasPrevStmt || emittedAny))
                {
                    if (hasPrevStmt && hasNextStmt && !emittedStmtGap && stmtBlankCount > 0)
                    {
                        parts.Add(Doc.BlankLines(stmtBlankCount));
                        emittedStmtGap = true;
                    }
                    else
                    {
                        parts.Add(Doc.HardLine);
                    }
                }
                parts.Add(Doc.Text(";"));
                emittedAny = true;
                lastTokIdx = semiTok;
                lastWasLineComment = false;
                lastWasSemi = true;
            }
            else
            {
                var c = comments[ci++];
                if (hasPrevStmt || emittedAny)
                {
                    var blanks = Math.Min(c.BlankLinesBefore, ctx.Options.MaxBlankLines);
                    if (hasPrevStmt && hasNextStmt && !emittedStmtGap)
                    {
                        blanks = Math.Max(stmtBlankCount, blanks);
                        emittedStmtGap = true;
                    }
                    parts.Add(blanks > 0 ? Doc.BlankLines(blanks) : Doc.HardLine);
                }
                parts.Add(TsqlDocContext.CommentDoc(c));
                emittedAny = true;
                lastTokIdx = c.TokenIndex;
                lastWasLineComment = c.IsLineComment;
                lastWasSemi = false;
            }
        }

        // If `extraSemiCount` exceeded scanned semicolons in [rangeStart..rangeEnd), emit remaining safely at end.
        while (si < extraSemiCount)
        {
            if (lastWasLineComment)
            {
                parts.Add(Doc.HardLine);
                lastWasLineComment = false;
            }
            parts.Add(Doc.Text(";"));
            si++;
            lastWasSemi = true;
            emittedAny = true;
        }

        if (hasNextStmt && emittedAny)
        {
            if (lastWasSemi && lastTokIdx >= 0 && !ctx.Stream.HasNewlineBetween(lastTokIdx, rangeEnd))
            {
                // Preserved semicolon sat directly on the same line before the next statement (e.g. `;SELECT 2;`).
            }
            else
            {
                parts.Add(Doc.HardLine);
            }
        }
    }

    private bool VerifySingleFormattedStatement(
        TSqlStatement stmt,
        int lastCodeBeforeSemi,
        Doc stmtDoc,
        TsqlContextSnapshot stmtSnap,
        bool emittedLeadingSemi,
        bool emittedTrailingSemi)
    {
        var origRaw = ctx.Stream.GetRawSlice(ctx.EffectiveFirstTokenIndex(stmt), lastCodeBeforeSemi);
        if (emittedLeadingSemi) origRaw = ";" + origRaw;
        if (emittedTrailingSemi) origRaw += ";";

        var fmtRendered = ctx.PrintInline(stmtDoc);
        var stmtEdits = ctx.DeclaredEdits.Count > stmtSnap.DeclaredEditsCount
            ? ctx.DeclaredEdits.GetRange(stmtSnap.DeclaredEditsCount, ctx.DeclaredEdits.Count - stmtSnap.DeclaredEditsCount)
            : null;

        var res = SqlFormatVerifier.Verify(
            origRaw,
            fmtRendered,
            SqlFormatDialect.Tsql,
            ctx.Classes,
            declaredEdits: stmtEdits,
            cancellationToken: ctx.CancellationToken);
        return res.Verified;
    }

    private bool DelegatesTrailingSemicolon(TSqlStatement stmt)
    {
        if (stmt is IfStatement or WhileStatement)
            return UnwindFinalControlFlowBranch(stmt) is not BeginEndBlockStatement;
        if (stmt is ProcedureStatementBody { StatementList.Statements.Count: > 0 } procBody
            && procBody.StatementList.Statements[^1].LastTokenIndex == stmt.LastTokenIndex)
            return true;
        if (stmt is FunctionStatementBody { StatementList.Statements.Count: > 0 } fnBody
            && fnBody.StatementList.Statements[^1].LastTokenIndex == stmt.LastTokenIndex)
            return true;
        if (stmt is TriggerStatementBody { StatementList.Statements.Count: > 0 } trgBody
            && trgBody.StatementList.Statements[^1].LastTokenIndex == stmt.LastTokenIndex)
            return true;
        return false;
    }

    private int FindFirstSemicolonInRange(int startInclusive, int endExclusive)
    {
        var hi = Math.Min(endExclusive, ctx.Stream.Count);
        for (var k = Math.Max(0, startInclusive); k < hi; k++)
        {
            if (ctx.Stream[k].TokenType == TSqlTokenType.Semicolon)
                return k;
        }
        return -1;
    }

    private int CountStandaloneSemicolonsInRange(int startInclusive, int endExclusive)
    {
        var count = 0;
        var hi = Math.Min(endExclusive, ctx.Stream.Count);
        for (var k = Math.Max(0, startInclusive); k < hi; k++)
        {
            if (ctx.Stream[k].TokenType == TSqlTokenType.Semicolon)
                count++;
        }
        return count;
    }

    private void PlanSemicolons(
        IList<TSqlStatement> statements,
        bool[] delegatesSemi,
        int[] origBoundarySemis,
        bool[] origTrailing,
        bool[] origLeadingWith,
        bool[] emitTrailing,
        bool[] emitLeadingWith,
        int[] emitExtraSemis,
        bool[] passRequireTrailingSemi,
        bool[] passTransferredSemi,
        bool[] passTransferredOutSemi,
        bool requireFinalSemicolon,
        bool transferredFinalSemicolon,
        bool transferredOutFinalSemicolon,
        bool suppressFinalSemicolon,
        bool stripEmptySemis,
        bool disallowLeadingSemicolonWith = false)
    {
        var n = statements.Count;
        var semiMode = ctx.Classes.Normalize && ctx.IsRuleEnabled("semicolons") ? ctx.Options.Semicolons : "preserve";
        // `finalOptional` is BigQuery-only; safe no-op (`preserve`) on T-SQL.
        if (semiMode == "finalOptional") semiMode = "preserve";

        var withMode = ctx.Classes.Normalize && ctx.IsRuleEnabled("semicolonWith") ? ctx.Options.SemicolonWith : "onlyWhenPreviousUnterminated";

        for (var i = 0; i < n; i++)
        {
            var stmt = statements[i];
            var next = i + 1 < n ? statements[i + 1] : null;
            var requiredAfter = IsSemicolonRequiredAfter(stmt, next) || (i == n - 1 && requireFinalSemicolon);
            var canTerminate = CanHaveTrailingSemicolon(stmt, next, requiredAfter, origTrailing[i]);

            if (!canTerminate || (suppressFinalSemicolon && i == n - 1 && !origTrailing[i]))
            {
                emitTrailing[i] = false;
                continue;
            }

            if (!ctx.Classes.Normalize)
            {
                emitTrailing[i] = origTrailing[i] || (i == n - 1 && transferredFinalSemicolon);
                continue;
            }

            emitTrailing[i] = semiMode switch
            {
                "always" => true,
                "onlyWhereRequired" => requiredAfter,
                _ => origTrailing[i] || (requiredAfter && !(i + 1 < n && origLeadingWith[i + 1]))
            };
        }

        // Apply `semicolonWith` rules (never emitting `;;WITH` and never emitting `;WITH` as the direct
        // single-statement body of IF/ELSE/WHILE where `;` would be a syntax error!).
        for (var i = 0; i < n; i++)
        {
            if (!HasWithCte(statements[i])) continue;
            if (disallowLeadingSemicolonWith && i == 0)
            {
                emitLeadingWith[i] = false;
                continue;
            }

            var hasPrev = i > 0;
            if (!ctx.Classes.Normalize || !ctx.IsRuleEnabled("semicolonWith"))
            {
                emitLeadingWith[i] = origLeadingWith[i] && !(hasPrev && emitTrailing[i - 1]);
                continue;
            }

            if (withMode == "always")
            {
                if (hasPrev && emitTrailing[i - 1])
                {
                    // Move trailing `;` from previous statement onto `;WITH` (zero net token count change, never `;;WITH`).
                    emitTrailing[i - 1] = false;
                }
                emitLeadingWith[i] = true;
            }
            else if (withMode == "never")
            {
                emitLeadingWith[i] = false;
                if (hasPrev && !emitTrailing[i - 1])
                {
                    var prevStmt = statements[i - 1];
                    if (CanHaveTrailingSemicolon(prevStmt, statements[i], requiredAfter: true, origTrailing[i - 1]))
                    {
                        // Yield where required: previous statement MUST be terminated before WITH!
                        emitTrailing[i - 1] = true;
                    }
                    // If previous statement is an unblocked IF/WHILE, passRequireTrailingSemi[i - 1] handles it below!
                }
            }
            else // onlyWhenPreviousUnterminated
            {
                if (hasPrev)
                {
                    if (emitTrailing[i - 1] || (statements[i - 1] is IfStatement or WhileStatement && !FinalControlFlowBranchEndsWithBlock(statements[i - 1]) && LeafHasTrailingSemicolon(statements[i - 1])))
                    {
                        emitLeadingWith[i] = false;
                    }
                    else
                    {
                        emitLeadingWith[i] = true;
                    }
                }
                else
                {
                    // First statement in batch: keep `;WITH` only if originally written
                    emitLeadingWith[i] = origLeadingWith[i];
                }
            }
        }

        // Propagate required trailing semicolons into IF/WHILE whose final branch is a single statement (no BEGIN...END)
        for (var i = 0; i < n; i++)
        {
            if (!ctx.Classes.Normalize && !origTrailing[i]) continue;
            var stmt = statements[i];
            if (stmt is not (IfStatement or WhileStatement)) continue;
            var next = i + 1 < n ? statements[i + 1] : null;
            var requiredAfter = IsSemicolonRequiredAfter(stmt, next) || (i == n - 1 && requireFinalSemicolon);
            var satisfiedByNextWith = i + 1 < n && emitLeadingWith[i + 1];
            if (requiredAfter && !satisfiedByNextWith && !emitTrailing[i])
            {
                passRequireTrailingSemi[i] = true;
                // If `forceBeginEnd: removeRedundant` unwrapped `BEGIN <single> END;` and removed outer `END`'s `;`,
                // transfer that outer `;` to the unwrapped single statement so net delta stays 0!
                if (origTrailing[i])
                    passTransferredSemi[i] = true;
            }
        }

        // Symmetric to `passTransferredSemi`: when `forceBeginEnd: on` wraps a single-statement IF/WHILE body
        // under `semicolons: onlyWhereRequired` and emits a required outer `END;`, the inner leaf's `;` moves
        // across the inserted `END` onto `END;` (zero net semicolon edit rather than 1 removal + 1 insertion).
        for (var i = 0; i < n; i++)
        {
            if (delegatesSemi[i]
                && emitTrailing[i]
                && semiMode == "onlyWhereRequired"
                && statements[i] is IfStatement or WhileStatement
                && LeafHasTrailingSemicolon(statements[i]))
            {
                passTransferredOutSemi[i] = true;
            }
        }

        // Reconcile exact original vs emitted semicolon token counts PER BOUNDARY so insertions at one boundary
        // and removals at another boundary (e.g. `select 1;\n;with ...` -> `SELECT 1;\n\nWITH ...;`) are BOTH declared!
        var hasForceBeginEndRewrite = false;
        for (var i = 0; i < n; i++)
        {
            if ((statements[i] is IfStatement or WhileStatement)
                && ctx.Classes.Rewrite
                && ctx.IsRuleEnabled("forceBeginEnd")
                && ctx.Options.ForceBeginEnd is "on" or "removeRedundant")
            {
                hasForceBeginEndRewrite = true;
                break;
            }
        }

        var editClass = !ctx.Classes.Normalize && (hasForceBeginEndRewrite || requireFinalSemicolon) ? "rewrite" : "normalize";
        var editRule = editClass == "rewrite" ? "forceBeginEnd" : (semiMode == "preserve" ? "semicolonWith" : "semicolons");

        for (var b = 0; b <= n; b++)
        {
            var origB = origBoundarySemis[b]
                - (b > 0 && passTransferredSemi[b - 1] ? 1 : 0)
                + (b > 0 && passTransferredOutSemi[b - 1] ? 1 : 0)
                + (b == n && transferredFinalSemicolon ? 1 : 0)
                - (b == n && transferredOutFinalSemicolon ? 1 : 0);
            var plannedB = (b > 0 && emitTrailing[b - 1] ? 1 : 0)
                + (b < n && emitLeadingWith[b] ? 1 : 0);

            if (!stripEmptySemis && origB > plannedB)
            {
                emitExtraSemis[b] = origB - plannedB;
            }
            else
            {
                emitExtraSemis[b] = 0;
            }

            var emitB = plannedB + emitExtraSemis[b];
            if (emitB > origB)
            {
                for (var k = 0; k < emitB - origB; k++)
                    ctx.DeclaredEdits.Add(new DeclaredTokenEdit(editClass, editRule, null, ";"));
            }
            else if (origB > emitB)
            {
                for (var k = 0; k < origB - emitB; k++)
                    ctx.DeclaredEdits.Add(new DeclaredTokenEdit(editClass, editRule, ";", null));
            }
        }
    }

    private bool CanHaveTrailingSemicolon(TSqlStatement stmt, TSqlStatement? next, bool requiredAfter, bool origHadTrailing) => stmt switch
    {
        LabelStatement => false,
        TryCatchStatement => origHadTrailing && (!ctx.Classes.Normalize || ctx.Options.Semicolons == "preserve"),
        BeginEndBlockStatement => requiredAfter || origHadTrailing || HasOwnEndingSemicolon(stmt),
        IfStatement ifStmt => (requiredAfter || (origHadTrailing && (!ctx.Classes.Normalize || ctx.Options.Semicolons == "preserve"))) && FinalControlFlowBranchEndsWithBlock(ifStmt),
        WhileStatement whileStmt => (requiredAfter || (origHadTrailing && (!ctx.Classes.Normalize || ctx.Options.Semicolons == "preserve"))) && FinalControlFlowBranchEndsWithBlock(whileStmt),
        CreateProcedureStatement or AlterProcedureStatement or CreateOrAlterProcedureStatement => origHadTrailing && (!ctx.Classes.Normalize || ctx.Options.Semicolons == "preserve"),
        ViewStatementBody => true,
        FunctionStatementBody { ReturnType: SelectFunctionReturnType } => true,
        FunctionStatementBody => origHadTrailing && (!ctx.Classes.Normalize || ctx.Options.Semicolons == "preserve"),
        TriggerStatementBody => origHadTrailing && (!ctx.Classes.Normalize || ctx.Options.Semicolons == "preserve"),
        _ => true
    };

    private static TSqlStatement UnwindFinalControlFlowBranch(TSqlStatement stmt)
    {
        var cur = stmt;
        while (true)
        {
            if (cur is IfStatement ifs) cur = ifs.ElseStatement ?? ifs.ThenStatement;
            else if (cur is WhileStatement ws) cur = ws.Statement;
            else break;
        }
        return cur;
    }

    private bool LeafHasTrailingSemicolon(TSqlStatement stmt) =>
        HasOwnEndingSemicolon(UnwindFinalControlFlowBranch(stmt));

    internal static bool EndsWithUnmatchedIf(TSqlStatement stmt, TsqlDocContext ctx, bool unwrapRedundantBlocks)
    {
        var cur = stmt;
        while (true)
        {
            if (cur is IfStatement ifs)
            {
                if (ifs.ElseStatement is null) return true;
                cur = ifs.ElseStatement;
            }
            else if (cur is WhileStatement ws)
            {
                cur = ws.Statement;
            }
            else if (unwrapRedundantBlocks
                && cur is BeginEndBlockStatement b
                && b.StatementList?.Statements.Count == 1)
            {
                var single = b.StatementList.Statements[0];
                var endIdx = b.LastTokenIndex;
                var hadEndSemi = endIdx >= b.FirstTokenIndex && ctx.Stream[endIdx].TokenType == TSqlTokenType.Semicolon;
                var endKwIdx = hadEndSemi ? ctx.Stream.FindPrevCodeToken(endIdx - 1, b.FirstTokenIndex) : endIdx;
                var singleFirst = ctx.EffectiveFirstTokenIndex(single);
                if (!ctx.Stream.HasCommentsInRange(b.FirstTokenIndex, singleFirst - 1)
                    && !(endKwIdx > single.LastTokenIndex && ctx.Stream.HasCommentsInRange(single.LastTokenIndex + 1, endKwIdx)))
                {
                    cur = single;
                    continue;
                }
                return false;
            }
            else
            {
                return false;
            }
        }
    }

    private bool FinalControlFlowBranchEndsWithBlock(TSqlStatement stmt)
    {
        var forceOn = ctx.Classes.Rewrite && ctx.IsRuleEnabled("forceBeginEnd") && ctx.Options.ForceBeginEnd == "on";
        var forceRemove = ctx.Classes.Rewrite && ctx.IsRuleEnabled("forceBeginEnd") && ctx.Options.ForceBeginEnd == "removeRedundant";
        var branch = UnwindFinalControlFlowBranch(stmt);
        if (forceOn) return true;
        if (forceRemove
            && branch is BeginEndBlockStatement b
            && b.StatementList?.Statements.Count == 1)
        {
            var single = b.StatementList.Statements[0];
            var endIdx = b.LastTokenIndex;
            var hadEndSemi = endIdx >= b.FirstTokenIndex && ctx.Stream[endIdx].TokenType == TSqlTokenType.Semicolon;
            var endKwIdx = hadEndSemi ? ctx.Stream.FindPrevCodeToken(endIdx - 1, b.FirstTokenIndex) : endIdx;
            var singleFirst = ctx.EffectiveFirstTokenIndex(single);
            if (!ctx.Stream.HasCommentsInRange(b.FirstTokenIndex, singleFirst - 1)
                && !(endKwIdx > single.LastTokenIndex && ctx.Stream.HasCommentsInRange(single.LastTokenIndex + 1, endKwIdx)))
            {
                return false;
            }
        }
        return branch is BeginEndBlockStatement;
    }

    private bool HasOwnEndingSemicolon(TSqlStatement stmt) =>
        stmt.LastTokenIndex >= 0 && stmt.LastTokenIndex < ctx.Stream.Count
        && ctx.Stream[stmt.LastTokenIndex].TokenType == TSqlTokenType.Semicolon;

    private static bool IsSemicolonRequiredAfter(TSqlStatement stmt, TSqlStatement? next)
    {
        if (stmt is MergeStatement) return true;
        if (next is ThrowStatement) return true;
        if (next is not null && HasWithCte(next)) return true;
        if (next is SendStatement or ReceiveStatement or GetConversationGroupStatement) return true;
        return false;
    }

    public static bool HasWithCte(TSqlStatement stmt) => stmt switch
    {
        StatementWithCtesAndXmlNamespaces s => s.WithCtesAndXmlNamespaces is not null,
        _ => false
    };

    internal Doc FormatSingleStatement(
        TSqlStatement stmt,
        bool leadingSemicolonWith,
        bool appendSemicolon,
        bool requireTrailingSemicolon,
        bool transferredOuterSemicolon,
        bool transferredOutSemicolon = false,
        int? fallbackEndTokIdx = null)
    {
        ctx.CancellationToken.ThrowIfCancellationRequested();
        if (ctx.Depth >= TsqlDocContext.MaxRecursionDepth)
        {
            var fb = FormatFallbackStatement(stmt, fallbackEndTokIdx);
            return appendSemicolon ? Doc.Concat(fb, Doc.Text(";")) : fb;
        }

        ctx.Depth++;
        var pushedExplicitAliases = stmt is SelectStatement or InsertStatement or UpdateStatement or DeleteStatement or MergeStatement
            or ViewStatementBody or FunctionStatementBody or SetVariableStatement or DeclareVariableStatement or ReturnStatement or PrintStatement;
        var prevExplicitAliases = pushedExplicitAliases
            ? ctx.Scope.PushStatementExplicitAliases(stmt)
            : null;
        try
        {
            var body = stmt switch
            {
                SelectStatement sel => FormatSelectStatement(sel, leadingSemicolonWith),
                InsertStatement ins => dmlDdl.FormatInsertStatement(ins, leadingSemicolonWith),
                UpdateStatement upd => dmlDdl.FormatUpdateStatement(upd, leadingSemicolonWith),
                DeleteStatement del => dmlDdl.FormatDeleteStatement(del, leadingSemicolonWith),
                MergeStatement mrg => dmlDdl.FormatMergeStatement(mrg, leadingSemicolonWith),
                DeclareVariableStatement decl => dmlDdl.FormatDeclareVariableStatement(decl),
                DeclareTableVariableStatement declTbl => dmlDdl.FormatDeclareTableVariableStatement(declTbl),
                SetVariableStatement setVar => dmlDdl.FormatSetVariableStatement(setVar),
                PredicateSetStatement predSet => dmlDdl.FormatPredicateSetStatement(predSet),
                IfStatement ifStmt => dmlDdl.FormatIfStatement(ifStmt, appendSemicolon, requireTrailingSemicolon, transferredOuterSemicolon, transferredOutSemicolon),
                WhileStatement whileStmt => dmlDdl.FormatWhileStatement(whileStmt, appendSemicolon, requireTrailingSemicolon, transferredOuterSemicolon, transferredOutSemicolon),
                BeginEndBlockStatement block => dmlDdl.FormatBeginEndBlock(block, appendSemicolon),
                TryCatchStatement tryCatch => dmlDdl.FormatTryCatchStatement(tryCatch, appendSemicolon),
                BeginTransactionStatement beginTran => dmlDdl.FormatTransactionStatement(beginTran, "BEGIN"),
                CommitTransactionStatement commitTran => dmlDdl.FormatTransactionStatement(commitTran, "COMMIT"),
                RollbackTransactionStatement rollbackTran => dmlDdl.FormatTransactionStatement(rollbackTran, "ROLLBACK"),
                ExecuteStatement execStmt => dmlDdl.FormatExecuteStatement(execStmt),
                CreateTableStatement createTbl => dmlDdl.FormatCreateTableStatement(createTbl),
                ProcedureStatementBody proc => dmlDdl.FormatProcedureStatement(proc),
                ViewStatementBody view => dmlDdl.FormatViewStatement(view),
                FunctionStatementBody fn => dmlDdl.FormatFunctionStatement(fn),
                TriggerStatementBody trg => dmlDdl.FormatTriggerStatement(trg),
                ThrowStatement throwStmt => dmlDdl.FormatThrowStatement(throwStmt),
                ReturnStatement retStmt => dmlDdl.FormatReturnStatement(retStmt),
                PrintStatement printStmt => dmlDdl.FormatPrintStatement(printStmt),
                UseStatement useStmt => dmlDdl.FormatUseStatement(useStmt),
                _ => FormatFallbackStatement(stmt, fallbackEndTokIdx)
            };

            var handledSemiInternally = stmt is IfStatement or WhileStatement or BeginEndBlockStatement or TryCatchStatement;
            if (appendSemicolon && !handledSemiInternally)
                return Doc.Concat(body, Doc.Text(";"));

            return body;
        }
        finally
        {
            if (pushedExplicitAliases)
                ctx.Scope.PopStatementExplicitAliases(prevExplicitAliases);
            ctx.Depth--;
        }
    }

    private Doc FormatFallbackStatement(TSqlStatement stmt, int? maxEndTokIdx = null)
    {
        var startIdx = ctx.EffectiveFirstTokenIndex(stmt);
        var endIdx = maxEndTokIdx.HasValue
            ? maxEndTokIdx.Value
            : ctx.Stream.FindLastCodeBeforeTrailingSemicolons(startIdx, stmt.LastTokenIndex);
        return ctx.EmitTokenRangePreserving(startIdx, endIdx, preserveOriginalLineBreaks: true, preserveOriginalIndent: true);
    }

    // ── WITH CTE + SELECT ──

    internal Doc FormatWithClause(
        WithCtesAndXmlNamespaces withClause,
        bool leadingSemicolon,
        out Dictionary<string, TsqlCteColumnSet> cteColumnMap)
    {
        cteColumnMap = ctx.Scope.BuildCteColumnMap(withClause, outerScope: null);
        var parts = new List<Doc>();
        var withKw = (leadingSemicolon ? ";" : "") + ctx.Kw(TSqlTokenType.With, withClause.FirstTokenIndex, withClause.LastTokenIndex, "WITH");

        var ctes = withClause.CommonTableExpressions;
        var emittedWithKeyword = false;

        if (withClause.XmlNamespaces is not null)
        {
            var xmlStart = ctx.Stream.FindWordTokenIndex("XMLNAMESPACES", withClause.FirstTokenIndex, withClause.XmlNamespaces.FirstTokenIndex);
            var commaAfterXml = ctes.Count > 0
                ? ctx.Stream.FindTokenIndex(TSqlTokenType.Comma, withClause.XmlNamespaces.LastTokenIndex, ctes[0].FirstTokenIndex - 1)
                : -1;
            var xmlEnd = commaAfterXml > 0
                ? ctx.Stream.FindPrevCodeToken(commaAfterXml - 1, withClause.FirstTokenIndex)
                : withClause.LastTokenIndex;
            if (xmlEnd < withClause.XmlNamespaces.LastTokenIndex) xmlEnd = withClause.XmlNamespaces.LastTokenIndex;

            parts.Add(Doc.Text(withKw + " "));
            parts.Add(ctx.EmitTokenRangePreserving(xmlStart >= 0 ? xmlStart : withClause.XmlNamespaces.FirstTokenIndex, xmlEnd, preserveOriginalLineBreaks: false));
            emittedWithKeyword = true;
            if (ctes.Count > 0)
            {
                parts.Add(Doc.Text(","));
                var blanks = Math.Min(ctx.Options.BlankBetweenCtes, ctx.Options.MaxBlankLines);
                parts.Add(blanks > 0 ? Doc.BlankLines(blanks) : Doc.HardLine);
            }
        }

        for (var i = 0; i < ctes.Count; i++)
        {
            var cte = ctes[i];
            var cteName = ctx.Identifiers.FormatIdentifier(cte.ExpressionName, TsqlIdentifierRole.CteDefinition);

            var headerParts = new List<Doc>();
            if (!emittedWithKeyword)
            {
                headerParts.Add(Doc.Text(withKw + " "));
                emittedWithKeyword = true;
            }
            else if (i > 0)
            {
                var blanks = Math.Min(ctx.Options.BlankBetweenCtes, ctx.Options.MaxBlankLines);
                parts.Add(blanks > 0 ? Doc.BlankLines(blanks) : Doc.HardLine);
            }

            headerParts.Add(Doc.Text(cteName));

            if (cte.Columns is { Count: > 0 })
            {
                var comma = ctx.InlineCommaSeparator();
                headerParts.Add(Doc.Text(" ("));
                for (var c = 0; c < cte.Columns.Count; c++)
                {
                    if (c > 0) headerParts.Add(Doc.Text(comma));
                    headerParts.Add(Doc.Text(ctx.Identifiers.FormatIdentifier(cte.Columns[c], TsqlIdentifierRole.CteDefinition)));
                }
                headerParts.Add(Doc.Text(")"));
            }

            var asKw = ctx.AsAt(cte.ExpressionName.LastTokenIndex + 1, cte.QueryExpression.FirstTokenIndex);
            var openParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, cte.ExpressionName.LastTokenIndex + 1, cte.QueryExpression.FirstTokenIndex);
            var closeParenIdx = cte.LastTokenIndex;
            var openGap = ctx.KwBeforeParenGap();
            if (ctx.Options.CteAsPlacement == "newLine")
            {
                headerParts.Add(Doc.HardLine);
                headerParts.Add(Doc.Text($"{asKw}{openGap}("));
            }
            else
            {
                headerParts.Add(Doc.Text($" {asKw}{openGap}("));
            }

            if (i > 0)
            {
                var prevCteEnd = ctes[i - 1].LastTokenIndex;
                var betweenCteComments = ctx.Stream.TakeCommentsInRange(prevCteEnd + 1, cte.FirstTokenIndex);
                if (betweenCteComments.Count > 0)
                    parts.Add(ctx.RenderLeadingComments(betweenCteComments));
            }

            parts.Add(Doc.Concat(headerParts));

            var ctePreComments = openParenIdx >= 0 && cte.QueryExpression.FirstTokenIndex > openParenIdx + 1
                ? ctx.Stream.TakeCommentsInRange(openParenIdx + 1, cte.QueryExpression.FirstTokenIndex)
                : [];
            var cteQueryDoc = FormatQueryExpression(cte.QueryExpression, outerScope: null, isCteOrSubquery: true, cteColumns: cteColumnMap);
            var ctePostComments = closeParenIdx > cte.QueryExpression.LastTokenIndex + 1
                ? ctx.Stream.TakeCommentsInRange(cte.QueryExpression.LastTokenIndex + 1, closeParenIdx)
                : [];

            var cteInnerParts = new List<Doc>();
            if (ctePreComments.Count > 0)
                cteInnerParts.Add(ctx.RenderLeadingComments(ctePreComments));
            cteInnerParts.Add(cteQueryDoc);
            foreach (var pc in ctePostComments)
            {
                cteInnerParts.Add(Doc.HardLine);
                cteInnerParts.Add(TsqlDocContext.CommentDoc(pc));
            }
            var cteInnerDoc = Doc.Concat(cteInnerParts);
            var cteBody = ctx.Options.IndentBlocks
                ? Doc.Indent(Doc.Concat(Doc.HardLine, cteInnerDoc))
                : Doc.Concat(Doc.HardLine, cteInnerDoc);

            parts.Add(cteBody);
            parts.Add(Doc.HardLine);
            parts.Add(Doc.Text(i < ctes.Count - 1 ? ")," : ")"));
        }

        return Doc.Concat(parts);
    }

    internal Doc FormatSelectStatement(SelectStatement sel, bool leadingSemicolonWith)
    {
        var parts = new List<Doc>();
        Dictionary<string, TsqlCteColumnSet>? cteColumns = null;

        if (sel.WithCtesAndXmlNamespaces is not null)
        {
            parts.Add(FormatWithClause(sel.WithCtesAndXmlNamespaces, leadingSemicolonWith, out cteColumns));
            AppendClauseComments(parts, sel.WithCtesAndXmlNamespaces.LastTokenIndex + 1, sel.QueryExpression.FirstTokenIndex);
            parts.Add(Doc.HardLine);
        }

        parts.Add(FormatQueryExpression(sel.QueryExpression, outerScope: null, isCteOrSubquery: false, cteColumns, intoTarget: sel.Into, intoOnFilegroup: sel.On));

        if (sel.OptimizerHints is { Count: > 0 })
        {
            parts.Add(FormatOptionClause(sel.OptimizerHints));
        }

        return Doc.Concat(parts);
    }

    private void AppendClauseComments(List<Doc> parts, int fromIdx, int beforeIdx)
    {
        if (beforeIdx <= fromIdx) return;
        var comments = ctx.Stream.TakeCommentsInRange(fromIdx, beforeIdx);
        foreach (var c in comments)
        {
            var blanks = Math.Min(c.BlankLinesBefore, ctx.Options.MaxBlankLines);
            parts.Add(blanks > 0 ? Doc.BlankLines(blanks) : Doc.HardLine);
            parts.Add(TsqlDocContext.CommentDoc(c));
        }
    }

    private void AppendRiverClauseComments(List<RiverEntry> entries, int fromIdx, int beforeIdx)
    {
        if (beforeIdx <= fromIdx) return;
        var comments = ctx.Stream.TakeCommentsInRange(fromIdx, beforeIdx);
        foreach (var c in comments)
        {
            if (c.BlankLinesBefore > 0 && ctx.Options.MaxBlankLines > 0)
                entries.Add(new RiverEntry("", Doc.Empty, IsBlankLine: true));
            entries.Add(new RiverEntry("", TsqlDocContext.CommentDoc(c), IsStandaloneComment: true));
        }
    }

    public Doc FormatQueryExpression(
        QueryExpression query,
        TsqlQueryScope? outerScope,
        bool isCteOrSubquery,
        IReadOnlyDictionary<string, TsqlCteColumnSet>? cteColumns,
        SchemaObjectName? intoTarget = null,
        Identifier? intoOnFilegroup = null)
    {
        ctx.CancellationToken.ThrowIfCancellationRequested();
        if (ctx.Depth >= TsqlDocContext.MaxRecursionDepth)
            return ctx.EmitFragmentTokensPreserving(query);

        ctx.Depth++;
        try
        {
            if (query is QueryParenthesisExpression paren)
            {
                var inner = FormatQueryExpression(paren.QueryExpression, outerScope, isCteOrSubquery: true, cteColumns, intoTarget, intoOnFilegroup);
                var parts = new List<Doc>
                {
                    Doc.Text("("),
                    Doc.Indent(Doc.Concat(Doc.HardLine, inner)),
                    Doc.HardLine,
                    Doc.Text(")")
                };
                AppendQueryTrailingClauses(parts, paren.OrderByClause, paren.OffsetClause, paren.ForClause, outerScope, CollectSelectListAliases(paren.QueryExpression));
                return Doc.Concat(parts);
            }

            if (query is BinaryQueryExpression topBin)
            {
                // Unwind left-recursive UNION / EXCEPT / INTERSECT chains iteratively so 5,000+ member
                // UNION ALL seed scripts incur zero C# stack depth and emit one flat ConcatDoc.
                var chain = new List<BinaryQueryExpression>();
                QueryExpression cur = topBin;
                while (cur is BinaryQueryExpression bq)
                {
                    chain.Add(bq);
                    cur = bq.FirstQueryExpression;
                }
                chain.Reverse();

                var blanks = Math.Min(ctx.Options.SetOpBlankLines, ctx.Options.MaxBlankLines);
                var sep = blanks > 0 ? Doc.BlankLines(blanks) : Doc.HardLine;
                var parts = new List<Doc>(chain.Count * 4 + 4)
                {
                    FormatQueryExpression(cur, outerScope, isCteOrSubquery, cteColumns, intoTarget, intoOnFilegroup)
                };

                foreach (var bin in chain)
                {
                    ctx.CancellationToken.ThrowIfCancellationRequested();
                    var opStart = bin.FirstQueryExpression.LastTokenIndex + 1;
                    var opEnd = bin.SecondQueryExpression.FirstTokenIndex - 1;
                    var opKw = bin.BinaryQueryExpressionType switch
                    {
                        BinaryQueryExpressionType.Union => bin.All
                            ? $"{ctx.Kw(TSqlTokenType.Union, opStart, opEnd, "UNION")} {ctx.Kw(TSqlTokenType.All, opStart, opEnd, "ALL")}"
                            : ctx.Kw(TSqlTokenType.Union, opStart, opEnd, "UNION"),
                        BinaryQueryExpressionType.Except => ctx.Kw(TSqlTokenType.Except, opStart, opEnd, "EXCEPT"),
                        BinaryQueryExpressionType.Intersect => ctx.Kw(TSqlTokenType.Intersect, opStart, opEnd, "INTERSECT"),
                        _ => ctx.Kw(TSqlTokenType.Union, opStart, opEnd, "UNION")
                    };
                    parts.Add(sep);
                    parts.Add(Doc.Text(opKw));
                    parts.Add(sep);
                    parts.Add(FormatQueryExpression(bin.SecondQueryExpression, outerScope, isCteOrSubquery, cteColumns));
                    AppendQueryTrailingClauses(parts, bin.OrderByClause, bin.OffsetClause, bin.ForClause, outerScope, bin.OrderByClause is not null ? CollectSelectListAliases(cur) : null);
                }
                return Doc.Concat(parts);
            }

            if (query is QuerySpecification spec)
            {
                return FormatQuerySpecification(spec, outerScope, isCteOrSubquery, cteColumns, intoTarget, intoOnFilegroup);
            }

            return ctx.EmitFragmentTokensPreserving(query);
        }
        finally
        {
            ctx.Depth--;
        }
    }

    private Doc FormatQuerySpecification(
        QuerySpecification spec,
        TsqlQueryScope? outerScope,
        bool isCteOrSubquery,
        IReadOnlyDictionary<string, TsqlCteColumnSet>? cteColumns,
        SchemaObjectName? intoTarget = null,
        Identifier? intoOnFilegroup = null)
    {
        var scope = ctx.Scope.BuildScope(spec.FromClause?.TableReferences, cteColumns, outerScope);
        var selectHeaderKw = BuildSelectHeaderKeyword(spec, out var breakAfterDistinctTop);
        var colLayout = isCteOrSubquery ? ctx.Options.CteColLayout : ctx.Options.ColLayout;
        var hasComments = ctx.Stream.HasCommentsInRange(spec.FirstTokenIndex, spec.LastTokenIndex);

        // Short statement inline check (e.g. `SELECT 1`, `SELECT a FROM t WHERE id = 1`)
        if (!ctx.IsRiver
            && !hasComments
            && intoTarget is null
            && spec.GroupByClause is null
            && spec.HavingClause is null
            && spec.OrderByClause is null
            && spec.WindowClause is null
            && spec.ForClause is null
            && (spec.FromClause is null || (spec.FromClause.TableReferences.Count == 1 && spec.FromClause.TableReferences[0] is NamedTableReference))
            && CanConsiderShortStatementInline(spec))
        {
            var inline = TryFormatShortSelectInline(spec, scope, selectHeaderKw);
            if (inline is not null) return inline;
        }

        var selectItemsDoc = FormatSelectElements(spec, scope, colLayout, out var selectIsSingleLine, out var firstSelectItemIsBareGo);

        if (ctx.IsRiver)
        {
            return FormatQuerySpecificationRiver(spec, scope, selectHeaderKw, selectItemsDoc, intoTarget, intoOnFilegroup);
        }

        // Left-aligned (or preserve) standard layout
        var parts = new List<Doc>();

        // SELECT header + items (never put an unbracketed `go` identifier at the start of a new line,
        // even after a leading block comment like `/* c */ go`!)
        if (!firstSelectItemIsBareGo && (breakAfterDistinctTop || ctx.Options.NlAfterSelect || (!selectIsSingleLine && ctx.Options.SelectFirstColAlign == "indent")))
        {
            parts.Add(Doc.Text(selectHeaderKw));
            parts.Add(Doc.Indent(Doc.Concat(Doc.HardLine, selectItemsDoc)));
        }
        else if (ctx.Options.SelectFirstColAlign == "afterKeyword")
        {
            parts.Add(Doc.Text(selectHeaderKw + " "));
            parts.Add(Doc.Align(selectHeaderKw.Length + 1, selectItemsDoc));
        }
        else
        {
            parts.Add(Doc.Text(selectHeaderKw + " "));
            parts.Add(Doc.Indent(selectItemsDoc));
        }

        var lastClauseEnd = spec.SelectElements.Count > 0 ? spec.SelectElements[^1].LastTokenIndex : spec.FirstTokenIndex;

        if (intoTarget is not null)
        {
            var intoIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Into, lastClauseEnd + 1, intoTarget.FirstTokenIndex);
            var intoStart = intoIdx >= 0 ? intoIdx : intoTarget.FirstTokenIndex;
            AppendClauseComments(parts, lastClauseEnd + 1, intoStart);
            var intoKw = ctx.Kw(TSqlTokenType.Into, spec.FirstTokenIndex, intoTarget.FirstTokenIndex, "INTO");
            parts.Add(Doc.HardLine);
            parts.Add(Doc.Text($"{intoKw} {FormatIntoTargetText(intoTarget, intoOnFilegroup)}"));
            lastClauseEnd = intoOnFilegroup?.LastTokenIndex ?? intoTarget.LastTokenIndex;
        }

        // FROM & JOINs
        if (spec.FromClause is not null)
        {
            AppendClauseComments(parts, lastClauseEnd + 1, spec.FromClause.FirstTokenIndex);
            parts.Add(Doc.HardLine);
            parts.Add(FormatFromClause(spec.FromClause, scope));
            lastClauseEnd = spec.FromClause.LastTokenIndex;
        }

        // WHERE
        if (spec.WhereClause is not null)
        {
            AppendClauseComments(parts, lastClauseEnd + 1, spec.WhereClause.FirstTokenIndex);
            parts.Add(Doc.HardLine);
            parts.Add(FormatWhereClause(spec.WhereClause, scope, isSelectStatement: true));
            lastClauseEnd = spec.WhereClause.LastTokenIndex;
        }

        // GROUP BY
        if (spec.GroupByClause is not null)
        {
            AppendClauseComments(parts, lastClauseEnd + 1, spec.GroupByClause.FirstTokenIndex);
            parts.Add(Doc.HardLine);
            parts.Add(FormatGroupByClause(spec.GroupByClause, scope));
            lastClauseEnd = spec.GroupByClause.LastTokenIndex;
        }

        // HAVING
        if (spec.HavingClause is not null)
        {
            AppendClauseComments(parts, lastClauseEnd + 1, spec.HavingClause.FirstTokenIndex);
            parts.Add(Doc.HardLine);
            parts.Add(FormatHavingClause(spec.HavingClause, scope));
            lastClauseEnd = spec.HavingClause.LastTokenIndex;
        }

        // WINDOW
        if (spec.WindowClause is not null)
        {
            AppendClauseComments(parts, lastClauseEnd + 1, spec.WindowClause.FirstTokenIndex);
            parts.Add(Doc.HardLine);
            parts.Add(FormatWindowClause(spec.WindowClause, scope));
            lastClauseEnd = spec.WindowClause.LastTokenIndex;
        }

        // ORDER BY, OFFSET/FETCH, FOR XML/JSON
        AppendQueryTrailingClauses(parts, spec.OrderByClause, spec.OffsetClause, spec.ForClause, scope, CollectSelectListAliases(spec), lastClauseEnd);

        return Doc.Concat(parts);
    }

    private string FormatIntoTargetText(SchemaObjectName intoTarget, Identifier? intoOnFilegroup)
    {
        var text = FormatSchemaObjectName(intoTarget, isDdl: false, scope: null);
        if (intoOnFilegroup is not null)
        {
            var onKw = ctx.Kw(TSqlTokenType.On, intoTarget.LastTokenIndex + 1, intoOnFilegroup.FirstTokenIndex - 1, "ON");
            text += $" {onKw} {ctx.Identifiers.FormatIdentifier(intoOnFilegroup, TsqlIdentifierRole.Other)}";
        }
        return text;
    }

    private Doc FormatQuerySpecificationRiver(
        QuerySpecification spec,
        TsqlQueryScope scope,
        string selectHeaderKw,
        Doc selectItemsDoc,
        SchemaObjectName? intoTarget = null,
        Identifier? intoOnFilegroup = null)
    {
        var entries = new List<RiverEntry>
        {
            new(selectHeaderKw, selectItemsDoc)
        };
        var lastClauseEnd = spec.SelectElements.Count > 0 ? spec.SelectElements[^1].LastTokenIndex : spec.FirstTokenIndex;

        if (intoTarget is not null)
        {
            var intoIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Into, lastClauseEnd + 1, intoTarget.FirstTokenIndex);
            AppendRiverClauseComments(entries, lastClauseEnd + 1, intoIdx >= 0 ? intoIdx : intoTarget.FirstTokenIndex);
            var intoKw = ctx.Kw(TSqlTokenType.Into, spec.FirstTokenIndex, intoTarget.FirstTokenIndex, "INTO");
            entries.Add(new RiverEntry(intoKw, Doc.Text(FormatIntoTargetText(intoTarget, intoOnFilegroup))));
            lastClauseEnd = intoOnFilegroup?.LastTokenIndex ?? intoTarget.LastTokenIndex;
        }

        if (spec.FromClause is not null)
        {
            AppendRiverClauseComments(entries, lastClauseEnd + 1, spec.FromClause.FirstTokenIndex);
            AppendFromClauseRiverEntries(entries, spec.FromClause, scope);
            lastClauseEnd = spec.FromClause.LastTokenIndex;
        }

        if (spec.WhereClause is not null)
        {
            AppendRiverClauseComments(entries, lastClauseEnd + 1, spec.WhereClause.FirstTokenIndex);
            AppendPredicateRiverEntries(entries, spec.WhereClause, "WHERE", spec.WhereClause.SearchCondition, scope, isWhere: true, isSelect: true);
            lastClauseEnd = spec.WhereClause.LastTokenIndex;
        }

        if (spec.GroupByClause is not null)
        {
            AppendRiverClauseComments(entries, lastClauseEnd + 1, spec.GroupByClause.FirstTokenIndex);
            var gbKw = $"{ctx.Kw(TSqlTokenType.Group, spec.GroupByClause.FirstTokenIndex, spec.GroupByClause.LastTokenIndex, "GROUP")} {ctx.Kw(TSqlTokenType.By, spec.GroupByClause.FirstTokenIndex, spec.GroupByClause.LastTokenIndex, "BY")}";
            entries.Add(new RiverEntry(gbKw, FormatGroupByItems(spec.GroupByClause, scope, includeAllPrefix: true)));
            lastClauseEnd = spec.GroupByClause.LastTokenIndex;
        }

        if (spec.HavingClause is not null)
        {
            AppendRiverClauseComments(entries, lastClauseEnd + 1, spec.HavingClause.FirstTokenIndex);
            AppendPredicateRiverEntries(entries, spec.HavingClause, "HAVING", spec.HavingClause.SearchCondition, scope, isWhere: false, isSelect: true);
            lastClauseEnd = spec.HavingClause.LastTokenIndex;
        }

        if (spec.WindowClause is not null)
        {
            AppendRiverClauseComments(entries, lastClauseEnd + 1, spec.WindowClause.FirstTokenIndex);
            entries.Add(new RiverEntry(FormatWindowKeyword(spec.WindowClause), FormatWindowClauseBody(spec.WindowClause)));
            lastClauseEnd = spec.WindowClause.LastTokenIndex;
        }

        if (spec.OrderByClause is not null)
        {
            AppendRiverClauseComments(entries, lastClauseEnd + 1, spec.OrderByClause.FirstTokenIndex);
            var obKw = $"{ctx.Kw(TSqlTokenType.Order, spec.OrderByClause.FirstTokenIndex, spec.OrderByClause.LastTokenIndex, "ORDER")} {ctx.Kw(TSqlTokenType.By, spec.OrderByClause.FirstTokenIndex, spec.OrderByClause.LastTokenIndex, "BY")}";
            entries.Add(new RiverEntry(obKw, FormatOrderByItems(spec.OrderByClause, scope, CollectSelectListAliases(spec))));
            lastClauseEnd = spec.OrderByClause.LastTokenIndex;
        }

        if (spec.OffsetClause is not null)
        {
            AppendRiverClauseComments(entries, lastClauseEnd + 1, spec.OffsetClause.FirstTokenIndex);
            entries.Add(new RiverEntry(ctx.KwAt(spec.OffsetClause.FirstTokenIndex, "OFFSET"), FormatOffsetBody(spec.OffsetClause, scope)));
            lastClauseEnd = spec.OffsetClause.LastTokenIndex;
        }

        if (spec.ForClause is not null)
        {
            AppendRiverClauseComments(entries, lastClauseEnd + 1, spec.ForClause.FirstTokenIndex);
            entries.Add(new RiverEntry(ctx.KwAt(spec.ForClause.FirstTokenIndex, "FOR"), FormatForClauseBody(spec.ForClause)));
        }

        return Doc.RiverBlock(
            entries,
            anchor: ctx.Options.RiverAnchor,
            includeJoins: ctx.Options.RiverIncludeJoins,
            indentBody: ctx.IsRiverIndent);
    }

    private bool CanConsiderShortStatementInline(QuerySpecification spec)
    {
        if (ctx.Options.ShortStatementInline == "never") return false;
        // A short inline query (<= 240 chars) cannot span > 256 tokens; bail out in O(1)
        // before speculatively formatting and discarding huge expression chains.
        if (spec.LastTokenIndex - spec.FirstTokenIndex > 256) return false;
        // Never attempt speculative inline formatting when the query contains a nested SELECT subquery
        // (prevents exponential 2^N rollback-and-reformat blowup on deeply nested scalar/EXISTS subqueries!).
        if (ContainsNestedSelectToken(spec)) return false;
        if (ctx.Options.ShortStatementInline == "preserve")
        {
            // Only keep inline under `preserve` when the source query itself was single-line AND no list forces a break
            if (ctx.Stream.HasNewlineBetween(spec.FirstTokenIndex, spec.LastTokenIndex)) return false;
            return spec.SelectElements.Count <= 2 && spec.FromClause is null;
        }
        return true; // inlineIfFits
    }

    private bool ContainsNestedSelectToken(QuerySpecification spec)
    {
        var start = Math.Max(0, spec.FirstTokenIndex + 1);
        var end = Math.Min(spec.LastTokenIndex, ctx.Stream.Count - 1);
        for (var i = start; i <= end; i++)
        {
            if (ctx.Stream[i].TokenType == TSqlTokenType.Select)
                return true;
        }
        return false;
    }

    private Doc? TryFormatShortSelectInline(QuerySpecification spec, TsqlQueryScope scope, string selectHeaderKw)
    {
        if (spec.WhereClause is not null)
        {
            var plan = ctx.Scope.PlanWhereAnchor(spec.WhereClause.SearchCondition, isSelectStatement: true, ctx.Stream);
            if (plan.Action != TsqlAnchorAction.None) return null;
        }

        // Don't inline if colLayout == "alwaysBreak" and there are multiple columns
        if (spec.SelectElements.Count > 1 && ctx.Options.ColLayout == "alwaysBreak" && ctx.Options.ShortStatementInline != "inlineIfFits")
            return null;

        var snap = ctx.Snapshot();
        var parts = new List<Doc> { Doc.Text(selectHeaderKw + " ") };
        var comma = ctx.InlineCommaSeparator();
        for (var i = 0; i < spec.SelectElements.Count; i++)
        {
            if (i > 0) parts.Add(Doc.Text(comma));
            var itemDoc = FormatSelectElement(spec.SelectElements[i], scope, out _, out _, out _);
            if (itemDoc.HasForcedBreak) { ctx.Restore(snap); return null; }
            parts.Add(itemDoc);
        }

        if (spec.FromClause is not null)
        {
            parts.Add(Doc.Text(" " + ctx.KwAt(spec.FromClause.FirstTokenIndex, "FROM") + " "));
            var tblDoc = FormatTableReference(spec.FromClause.TableReferences[0], scope);
            if (tblDoc.HasForcedBreak) { ctx.Restore(snap); return null; }
            parts.Add(tblDoc);
        }

        if (spec.WhereClause is not null)
        {
            parts.Add(Doc.Text(" " + ctx.KwAt(spec.WhereClause.FirstTokenIndex, "WHERE") + " "));
            var predDoc = expr.FormatBoolean(spec.WhereClause.SearchCondition, scope, allowMultiline: false);
            if (predDoc.HasForcedBreak) { ctx.Restore(snap); return null; }
            parts.Add(predDoc);
        }

        var candidate = Doc.Concat(parts);
        var limit = ctx.Options.ShortStatementInline == "inlineIfFits"
            ? Math.Min(ctx.Options.ShortStatementMaxChars, ctx.PrintConfig.MaxLineWidth > 0 ? ctx.PrintConfig.MaxLineWidth : ctx.Options.ShortStatementMaxChars)
            : (ctx.PrintConfig.MaxLineWidth > 0 ? ctx.PrintConfig.MaxLineWidth : 100);

        if (SqlFormatCore.TryMeasureFlatWidth(candidate, limit, ctx.Options.TabWidth, out _))
        {
            // Emit as a single-line flat TextDoc so nested Doc.Group nodes (e.g. OVER (ORDER BY ...))
            // cannot break at deep start columns on Pass 1 and flip HasNewlineBetween on Pass 2.
            return Doc.Text(ctx.PrintInline(candidate));
        }

        ctx.Restore(snap);
        return null;
    }

    private string BuildSelectHeaderKeyword(QuerySpecification spec, out bool breakAfterDistinctTop)
    {
        breakAfterDistinctTop = false;
        var tokens = new List<string> { ctx.KwAt(spec.FirstTokenIndex, "SELECT") };
        var headerEnd = spec.SelectElements.Count > 0 ? spec.SelectElements[0].FirstTokenIndex : spec.LastTokenIndex;

        if (spec.UniqueRowFilter == UniqueRowFilter.Distinct)
        {
            tokens.Add(ctx.Kw(TSqlTokenType.Distinct, spec.FirstTokenIndex + 1, headerEnd, "DISTINCT"));
            if (ctx.Options.DistinctTopPlacement == "breakAfter") breakAfterDistinctTop = true;
        }
        else if (spec.UniqueRowFilter == UniqueRowFilter.All)
        {
            tokens.Add(ctx.Kw(TSqlTokenType.All, spec.FirstTokenIndex + 1, headerEnd, "ALL"));
        }

        if (spec.TopRowFilter is { } top)
        {
            tokens.Add(FormatTopRowFilter(top));
            if (ctx.Options.DistinctTopPlacement == "breakAfter") breakAfterDistinctTop = true;
        }

        return string.Join(' ', tokens);
    }

    internal string FormatTopRowFilter(TopRowFilter top)
    {
        var topKw = ctx.KwAt(top.FirstTokenIndex, "TOP");
        var exprRaw = ctx.PrintInline(expr.FormatScalar(top.Expression, scope: null));
        var hasParens = top.Expression is ParenthesisExpression
            || (top.FirstTokenIndex >= 0 && ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, top.FirstTokenIndex + 1, top.Expression.FirstTokenIndex) >= 0);

        string exprPart;
        if (!hasParens && ctx.Classes.Normalize && ctx.IsRuleEnabled("topParens") && ctx.Options.TopParens == "always")
        {
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("normalize", "topParens", null, "("));
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("normalize", "topParens", null, ")"));
            exprPart = $"{ctx.KwBeforeParenGap()}({exprRaw})";
        }
        else if (hasParens)
        {
            if (top.Expression is ParenthesisExpression or ScalarSubquery)
                exprPart = $"{ctx.KwBeforeParenGap()}{exprRaw}";
            else
                exprPart = $"{ctx.KwBeforeParenGap()}({exprRaw})";
        }
        else
        {
            exprPart = " " + exprRaw;
        }

        var tail = "";
        if (top.Percent) tail += " " + ctx.Kw(TSqlTokenType.Percent, top.Expression.LastTokenIndex + 1, top.LastTokenIndex, "PERCENT");
        if (top.WithTies) tail += " " + ctx.Kw(TSqlTokenType.With, top.Expression.LastTokenIndex + 1, top.LastTokenIndex, "WITH") + " " + ctx.Kw(TSqlTokenType.Identifier, top.Expression.LastTokenIndex + 1, top.LastTokenIndex, "TIES");
        return $"{topKw}{exprPart}{tail}";
    }

    private Doc FormatSelectElements(
        QuerySpecification spec,
        TsqlQueryScope scope,
        string colLayout,
        out bool isSingleLine,
        out bool firstItemStartsBareGo)
    {
        var elements = spec.SelectElements;
        var items = new List<TsqlListItem>(elements.Count);
        var alignableRows = new List<AlignRow>();
        var canAlignAs = ctx.Options.AlignAs && ctx.Options.ColAliasStyle != "equalsLeft";
        var canAlignEq = ctx.Options.AlignEquals;
        var anyAsRow = false;
        var anyEqRow = false;

        var selectKwIdx = spec.FirstTokenIndex;
        for (var i = 0; i < elements.Count; i++)
        {
            var el = elements[i];
            var hasBlankBefore = i > 0
                && ctx.Options.PreserveSelectBlankLines
                && ctx.Stream.CountBlankLinesBetween(elements[i - 1].LastTokenIndex, el.FirstTokenIndex) > 0;

            var leading = i > 0
                ? ctx.Stream.TakeCommentsInRange(elements[i - 1].LastTokenIndex + 1, el.FirstTokenIndex)
                : ctx.Stream.TakeCommentsInRange(selectKwIdx + 1, el.FirstTokenIndex);

            var nextBound = i + 1 < elements.Count ? elements[i + 1].FirstTokenIndex : (spec.FromClause?.FirstTokenIndex ?? spec.LastTokenIndex + 1);
            var trail = ctx.Stream.TryTakeTrailingCommentAfterOptionalComma(el.LastTokenIndex, nextBound);

            var doc = FormatSelectElement(el, scope, out var alignLeft, out var alignSep, out var alignRight);
            items.Add(new TsqlListItem(doc, el.FirstTokenIndex, el.LastTokenIndex, trail, leading, hasBlankBefore));

            if (hasBlankBefore)
                alignableRows.Add(new AlignBreakRow(IsBlankLine: true));
            foreach (var lc in leading)
                alignableRows.Add(new AlignBreakRow(IsBlankLine: false, CommentText: lc.FormattedText));

            if (alignLeft is not null && alignSep is not null && alignRight is not null)
            {
                if (alignSep == "=") anyEqRow = true;
                else anyAsRow = true;

                var isLast = i == elements.Count - 1;
                var commaPos = ctx.ResolveCommaPos("select");
                var leftCell = commaPos == "leading" && i > 0 ? (ctx.Options.CommaSpacing == "none" ? "," : ", ") + alignLeft : alignLeft;
                var rightCell = commaPos != "leading" && !isLast ? alignRight + "," : alignRight;
                alignableRows.Add(new AlignDataRow(leftCell, alignSep, rightCell, trail?.FormattedText, ctx.Options.TrailCommentGap));
            }
            else if (canAlignAs || canAlignEq)
            {
                if (doc.HasForcedBreak)
                {
                    canAlignAs = false;
                    canAlignEq = false;
                }
                else
                {
                    // Unaligned row breaks an alignment group cleanly if multiline, or stays as no-sep row
                    var isLast = i == elements.Count - 1;
                    var commaPos = ctx.ResolveCommaPos("select");
                    var flat = ctx.PrintInline(doc);
                    if (flat.Contains('\n'))
                    {
                        canAlignAs = false;
                        canAlignEq = false;
                    }
                    else
                    {
                        var leftCell = commaPos == "leading" && i > 0 ? (ctx.Options.CommaSpacing == "none" ? "," : ", ") + flat : flat;
                        if (commaPos != "leading" && !isLast) leftCell += ",";
                        // Unaliased rows break the `AS`/`=` alignment group cleanly!
                        alignableRows.Add(new AlignBreakRow(IsBlankLine: false));
                        alignableRows.Add(new AlignDataRow(leftCell, "", "", trail?.FormattedText, ctx.Options.TrailCommentGap));
                        alignableRows.Add(new AlignBreakRow(IsBlankLine: false));
                    }
                }
            }
        }

        // Use AlignTable when `alignAs` or `alignEquals` is active and columns break across lines
        var willBreak = colLayout == "alwaysBreak"
            || (colLayout == "breakOverN" && items.Count > ctx.Options.ColBreakOverN)
            || items.Any(it => it.HasBlankLineBefore || it.TrailingComment is { IsLineComment: true } || (it.LeadingComments is { Count: > 0 }))
            || (colLayout != "inline" && items.Take(items.Count - 1).Any(it => it.TrailingComment is not null));

        firstItemStartsBareGo = items.Count > 0 && TsqlDocContext.StartsWithUnbracketedGo(items[0].Content);

        var anyBareGoItem = ctx.ResolveCommaPos("select") != "leading"
            && items.Any(it => TsqlDocContext.StartsWithUnbracketedGo(it.Content));

        if (!anyBareGoItem && willBreak && items.Count > 1 && ((canAlignAs && anyAsRow) || (canAlignEq && anyEqRow)))
        {
            isSingleLine = false;
            return Doc.AlignTable(alignableRows);
        }

        if (!anyBareGoItem && willBreak && items.Count > 1 && ctx.Options.AlignTrailComments && items.Count(it => it.TrailingComment is not null) >= 2
            && items.All(it => !it.Content.HasForcedBreak))
        {
            var commaPos = ctx.ResolveCommaPos("select");
            var trailRows = new List<AlignRow>(items.Count * 2);
            var extraGap = new string(' ', Math.Max(0, ctx.Options.TrailCommentGap - 1));
            for (var i = 0; i < items.Count; i++)
            {
                var it = items[i];
                if (it.HasBlankLineBefore) trailRows.Add(new AlignBreakRow(IsBlankLine: true));
                if (it.LeadingComments is { Count: > 0 })
                    foreach (var lc in it.LeadingComments) trailRows.Add(new AlignBreakRow(IsBlankLine: false, CommentText: lc.FormattedText));
                var flat = ctx.PrintInline(it.Content);
                if (commaPos == "leading" && i > 0) flat = (ctx.Options.CommaSpacing == "none" ? "," : ", ") + flat;
                if (commaPos != "leading" && i < items.Count - 1) flat += ",";
                if (it.TrailingComment is { } tc)
                {
                    // Align commented rows together while honoring TrailCommentGap (1 base space + extraGap + pad)
                    trailRows.Add(new AlignDataRow(flat, "", extraGap + tc.FormattedText));
                }
                else
                {
                    // Exclude uncommented rows from width calculation
                    trailRows.Add(new AlignBreakRow(IsBlankLine: false));
                    trailRows.Add(new AlignDataRow(flat, "", ""));
                    trailRows.Add(new AlignBreakRow(IsBlankLine: false));
                }
            }
            isSingleLine = false;
            return Doc.AlignTable(trailRows);
        }

        var result = ctx.FormatCanonicalList(
            items,
            colLayout,
            ctx.Options.ColBreakOverN,
            commaContext: "select",
            openAnchorTokIdx: selectKwIdx);

        isSingleLine = !result.HasForcedBreak && items.Count <= 1;
        return result;
    }

    private Doc FormatSelectElement(
        SelectElement elem,
        TsqlQueryScope scope,
        out string? alignLeft,
        out string? alignSep,
        out string? alignRight)
    {
        alignLeft = null;
        alignSep = null;
        alignRight = null;

        if (elem is SelectStarExpression star)
        {
            if (star.Qualifier is { Identifiers.Count: > 0 } q)
            {
                var genAlias = ctx.Scope.TryResolveGeneratedAliasForQualifier(q, scope);
                if (genAlias is not null)
                {
                    var origQual = string.Join(".", q.Identifiers.Select(id => TsqlIdentifierRules.RawIdentifierText(id)));
                    var newAlias = ctx.Identifiers.FormatInsertedIdentifier(genAlias, TsqlIdentifierRole.Alias);
                    if (!string.Equals(origQual, newAlias, StringComparison.Ordinal))
                        ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", "autoGenAliases", origQual, newAlias));
                    return Doc.Text(newAlias + ".*");
                }
                var parts = new List<Doc>();
                for (var i = 0; i < q.Identifiers.Count; i++)
                {
                    if (i > 0) parts.Add(Doc.Text(expr.DotSeparatorBetween(q.Identifiers[i - 1].LastTokenIndex, q.Identifiers[i].FirstTokenIndex)));
                    var isAliasQual = i == q.Identifiers.Count - 1
                        && scope.ByQualifier.TryGetValue(q.Identifiers[i].Value, out var qSrc)
                        && qSrc.IsAliased;
                    var role = isAliasQual ? TsqlIdentifierRole.Alias
                        : (q.Identifiers.Count >= 2 && i == q.Identifiers.Count - 2 ? TsqlIdentifierRole.Schema : TsqlIdentifierRole.Table);
                    parts.Add(Doc.Text(ctx.Identifiers.FormatIdentifier(q.Identifiers[i], role)));
                }
                parts.Add(Doc.Text(".*"));
                return Doc.Concat(parts);
            }
            if (ctx.Scope.CanQualifyColumns && ctx.Options.QualifyExpandStarPrefix && scope.Sources.Count == 1)
            {
                var qual = ctx.Identifiers.FormatInsertedIdentifier(scope.Sources[0].EffectiveQualifier, TsqlIdentifierRole.Alias);
                ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", "qualifyExpandStarPrefix", "*", qual + ".*"));
                return Doc.Text(qual + ".*");
            }
            return Doc.Text("*");
        }

        if (elem is SelectSetVariable setVar)
        {
            if (!TryFormatAssignmentKind(setVar.AssignmentKind, out var op))
                return ctx.EmitFragmentTokensPreserving(setVar, preserveOriginalLineBreaks: false);
            var varName = ctx.Casing.Variable(setVar.Variable.Name);
            var rhs = expr.FormatScalar(setVar.Expression, scope);
            var rhsFlat = ctx.PrintInline(rhs);
            if (!rhsFlat.Contains('\n'))
            {
                alignLeft = varName;
                alignSep = op;
                alignRight = rhsFlat;
            }
            return Doc.Concat(Doc.Text(varName), ctx.FormatBinaryOp(op, "assignment", rightStartsWithUnaryMinus: false), rhs);
        }

        if (elem is SelectScalarExpression scalar)
        {
            if (scalar.ColumnName is null)
                return expr.FormatScalar(scalar.Expression, scope);

            var isOriginallyEqualsLeft = scalar.ColumnName.FirstTokenIndex < scalar.Expression.FirstTokenIndex;
            var style = ctx.Classes.Normalize && ctx.IsRuleEnabled("colAliasStyle") ? ctx.Options.ColAliasStyle : "preserve";
            var wantEqualsLeft = style == "equalsLeft" || (style == "preserve" && isOriginallyEqualsLeft);
            var willSwapStyle = wantEqualsLeft != isOriginallyEqualsLeft;

            // Snapshot edits before formatting sub-expressions so inner edits (e.g. sqlBrackets or != -> <>)
            // are coalesced cleanly into ONE net edit when swapping alias style (`a AS b` <-> `b = a`).
            var editsBefore = ctx.DeclaredEdits.Count;
            var exprDoc = expr.FormatScalar(scalar.Expression, scope);
            var aliasText = FormatColumnAliasIdentifier(scalar.ColumnName);

            if (wantEqualsLeft)
            {
                var exprFlat = ctx.PrintInline(exprDoc);
                var result = Doc.Concat(Doc.Text(aliasText), ctx.FormatBinaryOp("=", "assignment", rightStartsWithUnaryMinus: false), exprDoc);
                if (willSwapStyle)
                {
                    CoalesceDeclaredEditsFrom(
                        editsBefore,
                        "colAliasStyle",
                        ctx.Stream.GetRawSlice(scalar.FirstTokenIndex, scalar.LastTokenIndex),
                        ctx.PrintInline(result));
                }
                var gapStart = Math.Min(scalar.Expression.LastTokenIndex, scalar.ColumnName.LastTokenIndex) + 1;
                var gapEnd = Math.Max(scalar.Expression.FirstTokenIndex, scalar.ColumnName.FirstTokenIndex);
                var midComments = gapEnd > gapStart ? ctx.Stream.TakeCommentsInRange(gapStart, gapEnd) : [];
                if (midComments.Count > 0)
                {
                    var withComments = new List<Doc> { result };
                    foreach (var mc in midComments)
                    {
                        withComments.Add(ctx.TrailingCommentDoc(mc));
                    }
                    result = Doc.Concat(withComments);
                }
                if (!exprFlat.Contains('\n') && midComments.Count == 0)
                {
                    alignLeft = aliasText;
                    alignSep = "=";
                    alignRight = exprFlat;
                }
                return result;
            }

            // Right-hand alias (`expr [AS] alias`)
            var hadAs = !isOriginallyEqualsLeft && ctx.Stream.FindTokenIndex(TSqlTokenType.As, scalar.Expression.LastTokenIndex + 1, scalar.ColumnName.FirstTokenIndex - 1) >= 0;
            var asMode = ctx.Classes.Normalize && ctx.IsRuleEnabled("colAliasAs") ? ctx.Options.ColAliasAs : "preserve";
            var emitAs = asMode switch
            {
                "always" => true,
                "omit" => false,
                _ => isOriginallyEqualsLeft ? true : hadAs
            };

            var asKw = hadAs
                ? ctx.AsAt(scalar.Expression.LastTokenIndex + 1, scalar.ColumnName.FirstTokenIndex - 1)
                : ctx.Casing.AsKeyword("AS", isInserted: true);
            var rGapStart = Math.Min(scalar.Expression.LastTokenIndex, scalar.ColumnName.LastTokenIndex) + 1;
            var rGapEnd = Math.Max(scalar.Expression.FirstTokenIndex, scalar.ColumnName.FirstTokenIndex);
            var rMidComments = rGapEnd > rGapStart ? ctx.Stream.TakeCommentsInRange(rGapStart, rGapEnd) : [];
            Doc midInline = Doc.Empty;
            var midBreaksLine = false;
            if (rMidComments.Count > 0)
            {
                midBreaksLine = rMidComments.Any(c => c.IsLineComment || c.FormattedText.IndexOf('\n') >= 0);
                var mParts = new List<Doc>(rMidComments.Count * 2 + 1);
                for (var ci = 0; ci < rMidComments.Count; ci++)
                {
                    var mc = rMidComments[ci];
                    mParts.Add(ci == 0 ? Doc.Text(" ") : Doc.HardLine);
                    mParts.Add(TsqlDocContext.CommentDoc(mc));
                }
                if (midBreaksLine)
                    mParts.Add(Doc.HardLine);
                midInline = Doc.Concat(mParts);
            }
            Doc rightResult;
            var sepBeforeAlias = midBreaksLine ? "" : " ";
            if (emitAs)
            {
                rightResult = midInline is EmptyDoc
                    ? Doc.Concat(exprDoc, Doc.Text($" {asKw} {aliasText}"))
                    : Doc.Concat(exprDoc, midInline, Doc.Text($"{sepBeforeAlias}{asKw} {aliasText}"));
                var exprFlat = ctx.PrintInline(exprDoc);
                if (!exprFlat.Contains('\n') && rMidComments.Count == 0)
                {
                    alignLeft = exprFlat;
                    alignSep = asKw;
                    alignRight = aliasText;
                }
            }
            else
            {
                rightResult = midInline is EmptyDoc
                    ? Doc.Concat(exprDoc, Doc.Text($" {aliasText}"))
                    : Doc.Concat(exprDoc, midInline, Doc.Text($"{sepBeforeAlias}{aliasText}"));
            }

            if (willSwapStyle)
            {
                CoalesceDeclaredEditsFrom(
                    editsBefore,
                    "colAliasStyle",
                    ctx.Stream.GetRawSlice(scalar.FirstTokenIndex, scalar.LastTokenIndex),
                    ctx.PrintInline(rightResult));
            }
            else if (emitAs && !hadAs)
            {
                ctx.DeclaredEdits.Add(new DeclaredTokenEdit("normalize", "colAliasAs", null, asKw));
            }
            else if (!emitAs && hadAs)
            {
                var asIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.As, scalar.Expression.LastTokenIndex + 1, scalar.ColumnName.FirstTokenIndex - 1);
                var rawAs = asIdx >= 0 ? (ctx.Stream[asIdx].Text ?? "AS") : "AS";
                ctx.DeclaredEdits.Add(new DeclaredTokenEdit("normalize", "colAliasAs", rawAs, null));
            }

            return rightResult;
        }

        return ctx.EmitFragmentTokensPreserving(elem, preserveOriginalLineBreaks: false);
    }

    private string FormatColumnAliasIdentifier(IdentifierOrValueExpression colName)
    {
        if (colName.Identifier is not null)
            return ctx.Identifiers.FormatIdentifier(colName.Identifier, TsqlIdentifierRole.Alias);
        return ctx.Stream.GetRawSlice(colName.FirstTokenIndex, colName.LastTokenIndex);
    }

    // ── FROM, JOIN, APPLY, PIVOT, OPENJSON ──

    private void CoalesceDeclaredEditsFrom(int editsBefore, string rule, string origSpan, string newSpan)
    {
        var hasInnerRewrite = false;
        List<DeclaredTokenEdit>? preservedCommentEdits = null;
        for (var k = editsBefore; k < ctx.DeclaredEdits.Count; k++)
        {
            var ed = ctx.DeclaredEdits[k];
            if (ed.ChangeClass == "rewrite") hasInnerRewrite = true;
            if (ed.Rule.Contains("normCommentSpace", StringComparison.Ordinal)
                || ed.Rule.Contains("commentStyle", StringComparison.Ordinal)
                || ed.Rule.Contains("nestedBlockComments", StringComparison.Ordinal))
            {
                preservedCommentEdits ??= [];
                preservedCommentEdits.Add(ed);
            }
        }
        if (ctx.DeclaredEdits.Count > editsBefore)
            ctx.DeclaredEdits.RemoveRange(editsBefore, ctx.DeclaredEdits.Count - editsBefore);
        if (preservedCommentEdits is not null)
            ctx.DeclaredEdits.AddRange(preservedCommentEdits);
        ctx.DeclaredEdits.Add(new DeclaredTokenEdit(hasInnerRewrite ? "rewrite" : "normalize", rule, origSpan, newSpan));
    }

    internal Doc FormatFromClause(FromClause from, TsqlQueryScope scope)
    {
        var fromKw = ctx.KwAt(from.FirstTokenIndex, "FROM");
        var parts = new List<Doc> { Doc.Text(fromKw + " ") };
        var prevHasForcedBreak = false;

        for (var i = 0; i < from.TableReferences.Count; i++)
        {
            if (i > 0)
            {
                if (prevHasForcedBreak)
                {
                    parts.Add(Doc.Text(","));
                    parts.Add(Doc.HardLine);
                }
                else
                {
                    parts.Add(Doc.Text(ctx.InlineCommaSeparator()));
                }
            }
            var tr = from.TableReferences[i];
            var trDoc = FormatTableReference(tr, scope);
            if (i < from.TableReferences.Count - 1)
            {
                var commaTrail = ctx.Stream.TryTakeTrailingCommentAfterOptionalComma(tr.LastTokenIndex, from.TableReferences[i + 1].FirstTokenIndex);
                if (commaTrail is not null)
                    trDoc = Doc.Concat(trDoc, Doc.LineSuffix(commaTrail.FormattedText, ctx.Options.TrailCommentGap, commaTrail.IsLineComment));
            }
            parts.Add(trDoc);
            prevHasForcedBreak = trDoc.HasForcedBreak;
        }

        return Doc.Concat(parts);
    }

    internal void AppendFromClauseRiverEntries(List<RiverEntry> entries, FromClause from, TsqlQueryScope scope)
    {
        var joinSteps = new List<(string Keyword, Doc Body, bool IsJoin)>();
        var first = from.TableReferences[0];
        var fromKw = ctx.KwAt(from.FirstTokenIndex, "FROM");
        CollectRiverTableSteps(first, fromKw, scope, joinSteps);

        if (from.TableReferences.Count > 1)
        {
            var lastStep = joinSteps[^1];
            var commaTables = new List<Doc> { lastStep.Body };
            var prevTr = from.TableReferences[0];
            for (var i = 1; i < from.TableReferences.Count; i++)
            {
                var curTr = from.TableReferences[i];
                var commaTrail = ctx.Stream.TryTakeTrailingCommentAfterOptionalComma(prevTr.LastTokenIndex, curTr.FirstTokenIndex);
                commaTables.Add(Doc.Text(","));
                if (commaTrail is not null)
                    commaTables.Add(Doc.LineSuffix(commaTrail.FormattedText, ctx.Options.TrailCommentGap, commaTrail.IsLineComment));
                commaTables.Add(Doc.HardLine);
                commaTables.Add(FormatTableReference(curTr, scope));
                prevTr = curTr;
            }
            joinSteps[^1] = (lastStep.Keyword, Doc.Concat(commaTables), lastStep.IsJoin);
        }

        foreach (var (kw, body, isJoin) in joinSteps)
            entries.Add(new RiverEntry(kw, body, IsJoin: isJoin));
    }

    private void CollectRiverTableSteps(
        TableReference tr,
        string fromKw,
        TsqlQueryScope scope,
        List<(string Keyword, Doc Body, bool IsJoin)> steps)
    {
        // Iterative left-spine unwind (zero recursion depth even on 1,000+ chained JOINs)
        var chain = new Stack<TableReference>();
        var cur = tr;
        while (cur is QualifiedJoin or UnqualifiedJoin)
        {
            chain.Push(cur);
            cur = cur is QualifiedJoin qj ? qj.FirstTableReference : ((UnqualifiedJoin)cur).FirstTableReference;
        }

        steps.Add((fromKw, FormatTableReference(cur, scope), IsJoin: false));

        while (chain.Count > 0)
        {
            var joinNode = chain.Pop();
            if (joinNode is QualifiedJoin qj)
            {
                var joinKw = FormatQualifiedJoinKeyword(qj);
                var rhsTable = FormatTableReference(qj.SecondTableReference, scope, out var rhsHasTrail);
                var onDoc = FormatJoinOnClauseRiver(qj, scope, forceSeparateOn: rhsTable.HasForcedBreak || rhsHasTrail, out var separateOnEntry);
                if (separateOnEntry is not null)
                {
                    var onKw = qj.SearchCondition is not null
                        ? ctx.Kw(TSqlTokenType.On, qj.SecondTableReference.LastTokenIndex + 1, qj.SearchCondition.FirstTokenIndex - 1, "ON")
                        : ctx.Casing.Keyword("ON");
                    steps.Add((joinKw, rhsTable, IsJoin: true));
                    steps.Add((onKw, separateOnEntry, IsJoin: true));
                }
                else
                {
                    steps.Add((joinKw, Doc.Concat(rhsTable, onDoc), IsJoin: true));
                }
            }
            else if (joinNode is UnqualifiedJoin uj)
            {
                var kw = FormatUnqualifiedJoinKeyword(uj);
                steps.Add((kw, FormatTableReference(uj.SecondTableReference, scope), IsJoin: true));
            }
        }
    }

    internal Doc FormatTableReference(TableReference tr, TsqlQueryScope scope) =>
        FormatTableReference(tr, scope, out _);

    internal Doc FormatTableReference(TableReference tr, TsqlQueryScope scope, out bool hasTrailingComment)
    {
        hasTrailingComment = false;
        ctx.CancellationToken.ThrowIfCancellationRequested();
        if (ctx.Depth >= TsqlDocContext.MaxRecursionDepth)
            return ctx.EmitFragmentTokensPreserving(tr, preserveOriginalLineBreaks: false);

        ctx.Depth++;
        try
        {
            var formatted = tr switch
            {
                NamedTableReference named => FormatNamedTableReference(named, scope),
                JoinTableReference join => FormatJoinChain(join, scope),
                QueryDerivedTable derived => FormatDerivedTable(derived, scope),
                VariableTableReference varTbl => FormatVariableTableRef(varTbl),
                PivotedTableReference pivot => FormatPivotedTable(pivot, scope),
                UnpivotedTableReference unpivot => FormatUnpivotedTable(unpivot, scope),
                OpenJsonTableReference openJson => FormatOpenJsonTable(openJson, scope),
                SchemaObjectFunctionTableReference tvf => FormatSchemaObjectFunctionTable(tvf, scope),
                JoinParenthesisTableReference jpt => Doc.Concat(Doc.Text("("), FormatTableReference(jpt.Join, scope), Doc.Text(")")),
                _ => ctx.EmitFragmentTokensPreserving(tr, preserveOriginalLineBreaks: false)
            };

            // Attach same-line trailing comments directly to leaf table references (e.g. `FROM dbo.Orders -- main`)
            // so they stay on their FROM/JOIN line instead of falling out as stray post-statement comments.
            if (tr is not (QualifiedJoin or UnqualifiedJoin))
            {
                var trTrail = ctx.Stream.TryTakeTrailingLineComment(tr.LastTokenIndex);
                if (trTrail is not null)
                {
                    hasTrailingComment = true;
                    formatted = Doc.Concat(formatted, Doc.LineSuffix(trTrail.FormattedText, ctx.Options.TrailCommentGap, trTrail.IsLineComment));
                }
            }
            return formatted;
        }
        finally
        {
            ctx.Depth--;
        }
    }

    internal Doc FormatNamedTableReference(NamedTableReference named, TsqlQueryScope scope)
    {
        var hintsBeforeAlias = named.Alias is not null
            && named.TableHints is { Count: > 0 }
            && named.TableHints[0].FirstTokenIndex < named.Alias.FirstTokenIndex;
        var reorderHintsAfterAlias = hintsBeforeAlias
            && ctx.Classes.Normalize
            && ctx.IsRuleEnabled("nolockWith")
            && ctx.Options.NolockWith == "addWith";
        var editsBefore = ctx.DeclaredEdits.Count;

        var parts = new List<Doc>();
        parts.Add(Doc.Text(FormatSchemaObjectName(named.SchemaObject, isDdl: false, scope, named.SchemaObject)));

        var beforeAliasIdx = named.SchemaObject.LastTokenIndex;
        if (named.TemporalClause is not null)
        {
            var tempFirst = named.TemporalClause.FirstTokenIndex;
            var tempLast = named.TemporalClause.LastTokenIndex;
            var nextAfterTable = ctx.Stream.FindNextCodeToken(named.SchemaObject.LastTokenIndex + 1);
            var forIdx = nextAfterTable >= 0 && ctx.Stream[nextAfterTable].TokenType == TSqlTokenType.For
                ? nextAfterTable
                : (tempFirst >= 0 ? ctx.Stream.FindTokenIndex(TSqlTokenType.For, named.SchemaObject.LastTokenIndex + 1, tempFirst) : -1);
            var tempStart = forIdx >= 0 ? forIdx : tempFirst;
            var tempEnd = tempLast;
            if (tempStart >= 0 && tempEnd < tempStart)
            {
                // ScriptDom leaves FirstTokenIndex/LastTokenIndex as -1 for `FOR SYSTEM_TIME ALL`
                // (and omits those tokens from `named.LastTokenIndex` when no alias/hint follows).
                var sysTimeIdx = ctx.Stream.FindNextCodeToken(tempStart + 1);
                var allIdx = sysTimeIdx >= 0 ? ctx.Stream.FindNextCodeToken(sysTimeIdx + 1) : -1;
                tempEnd = allIdx >= 0 ? allIdx : (sysTimeIdx >= 0 ? sysTimeIdx : tempStart);
            }
            if (tempStart >= 0 && tempEnd >= tempStart)
            {
                parts.Add(Doc.Text(" "));
                parts.Add(ctx.EmitTokenRangePreserving(tempStart, tempEnd, preserveOriginalLineBreaks: false));
                beforeAliasIdx = Math.Max(beforeAliasIdx, tempEnd);
            }
        }

        // SQL Server Graph `FOR PATH` clause (`FROM friendOf FOR PATH AS f`)
        if (named.ForPath)
        {
            var forPathEnd = named.Alias is not null
                ? named.Alias.FirstTokenIndex - 1
                : (named.TableSampleClause is not null
                    ? named.TableSampleClause.FirstTokenIndex - 1
                    : (named.TableHints is { Count: > 0 } ? named.TableHints[0].FirstTokenIndex - 1 : named.LastTokenIndex));
            var forIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.For, beforeAliasIdx + 1, forPathEnd);
            var pathIdx = forIdx >= 0 ? ctx.Stream.FindWordTokenIndex("PATH", forIdx + 1, forPathEnd) : -1;
            if (forIdx >= 0 && pathIdx > forIdx)
            {
                parts.Add(Doc.Text($" {ctx.KwAt(forIdx, "FOR")} {ctx.KwAt(pathIdx, "PATH")}"));
                beforeAliasIdx = Math.Max(beforeAliasIdx, pathIdx);
            }
            else
            {
                return ctx.EmitFragmentTokensPreserving(named, preserveOriginalLineBreaks: false);
            }
        }

        // If hints originally appeared before alias AND nolockWith is NOT normalizing to WITH, keep original order!
        if (hintsBeforeAlias && !reorderHintsAfterAlias)
        {
            parts.Add(FormatTableHints(named, hintsBeforeAlias: true));
        }

        // Alias (explicit or auto-generated)
        var afterAliasIdx = beforeAliasIdx;
        if (named.Alias is not null)
        {
            var aliasSearchStart = hintsBeforeAlias ? named.TableHints![^1].LastTokenIndex : beforeAliasIdx;
            parts.Add(Doc.Text(FormatTableAlias(named.Alias, aliasSearchStart, named.Alias.FirstTokenIndex)));
            afterAliasIdx = Math.Max(afterAliasIdx, named.Alias.LastTokenIndex);
        }
        else if (scope.GeneratedAliasesByNode.TryGetValue(named, out var genAlias))
        {
            var aliasRendered = ctx.Identifiers.FormatInsertedIdentifier(genAlias, TsqlIdentifierRole.Alias);
            var useAs = ctx.Options.TableAliasAs == "always";
            var inserted = useAs ? $"{ctx.Casing.AsKeyword("AS", isInserted: true)} {aliasRendered}" : aliasRendered;
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", "autoGenAliases", null, inserted));
            parts.Add(Doc.Text(" " + inserted));
        }

        if (named.TableSampleClause is not null)
        {
            var tsIdx = ctx.Stream.FindWordTokenIndex("TABLESAMPLE", afterAliasIdx + 1, named.TableSampleClause.FirstTokenIndex);
            var tsStart = tsIdx >= 0 ? tsIdx : named.TableSampleClause.FirstTokenIndex;
            parts.Add(Doc.Text(" "));
            parts.Add(ctx.EmitTokenRangePreserving(tsStart, named.TableSampleClause.LastTokenIndex, preserveOriginalLineBreaks: false));
        }

        // Table hints (`nolockWith`: multi-hint safe, never `WITH WITH`)
        if (named.TableHints is { Count: > 0 } && (!hintsBeforeAlias || reorderHintsAfterAlias))
        {
            parts.Add(FormatTableHints(named, hintsBeforeAlias));
        }

        var result = Doc.Concat(parts);
        if (reorderHintsAfterAlias)
        {
            CoalesceDeclaredEditsFrom(
                editsBefore,
                "nolockWith",
                ctx.Stream.GetRawSlice(named.FirstTokenIndex, named.LastTokenIndex),
                ctx.PrintInline(result));
        }

        return result;
    }

    private Doc FormatTableHints(NamedTableReference named, bool hintsBeforeAlias = false)
    {
        var firstHintTok = named.TableHints[0].FirstTokenIndex;
        var searchFrom = hintsBeforeAlias
            ? (named.TemporalClause?.LastTokenIndex ?? named.SchemaObject.LastTokenIndex)
            : (named.TableSampleClause?.LastTokenIndex
                ?? named.Alias?.LastTokenIndex
                ?? named.TemporalClause?.LastTokenIndex
                ?? named.SchemaObject.LastTokenIndex);
        var withIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.With, searchFrom + 1, firstHintTok - 1);
        var openParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, searchFrom + 1, firstHintTok - 1);
        var hadWith = withIdx >= 0;

        var wantWith = hadWith || (ctx.Classes.Normalize && ctx.IsRuleEnabled("nolockWith") && ctx.Options.NolockWith == "addWith");
        var withKw = hadWith ? ctx.KwAt(withIdx, "WITH") : ctx.Casing.Keyword("WITH", isInserted: true);
        if (wantWith && !hadWith)
        {
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("normalize", "nolockWith", null, withKw));
        }

        var comma = ctx.InlineCommaSeparator();
        var hintSb = new StringBuilder();
        for (var i = 0; i < named.TableHints.Count; i++)
        {
            var h = named.TableHints[i];
            if (i > 0)
            {
                var hadComma = ctx.Stream.FindTokenIndex(
                    TSqlTokenType.Comma,
                    named.TableHints[i - 1].LastTokenIndex + 1,
                    h.FirstTokenIndex - 1) >= 0;
                if (hadComma)
                {
                    hintSb.Append(comma);
                }
                else if (wantWith)
                {
                    ctx.DeclaredEdits.Add(new DeclaredTokenEdit("normalize", "nolockWith", null, ","));
                    hintSb.Append(comma);
                }
                else
                {
                    hintSb.Append(' ');
                }
            }
            hintSb.Append(FormatSingleTableHint(h));
        }

        var prefix = wantWith ? $" {withKw}{ctx.KwBeforeParenGap(withIdx, openParenIdx)}" : " ";
        return Doc.Text($"{prefix}({hintSb})");
    }

    private string FormatSingleTableHint(TableHint h)
    {
        // Only case the hint keyword token; preserve index/column identifiers inside INDEX(...) / FORCESEEK(...)!
        if (h.FirstTokenIndex < 0 || h.FirstTokenIndex >= ctx.Stream.Count)
            return ctx.Casing.Keyword(h.HintKind.ToString());

        var kwText = ctx.KwAt(h.FirstTokenIndex, ctx.Stream[h.FirstTokenIndex].Text ?? h.HintKind.ToString());
        if (h.LastTokenIndex <= h.FirstTokenIndex)
            return kwText;

        var tail = ctx.PrintInline(ctx.EmitTokenRangePreserving(h.FirstTokenIndex + 1, h.LastTokenIndex, preserveOriginalLineBreaks: false));
        if (tail.Length == 0) return kwText;
        var nextCode = ctx.Stream.FindNextCodeToken(h.FirstTokenIndex + 1, h.LastTokenIndex + 1);
        var sep = (nextCode >= 0 && ctx.Stream[nextCode].TokenType == TSqlTokenType.LeftParenthesis) ? "" : " ";
        return kwText + sep + tail;
    }

    private Doc FormatSchemaObjectFunctionTable(SchemaObjectFunctionTableReference tvf, TsqlQueryScope scope)
    {
        // Legacy T-SQL `FROM dbo.Orders (NOLOCK, READPAST)` without an alias parses in ScriptDom as a TVF call.
        // Detect when every parameter is a known table hint and share schema/alias/nolockWith rules with NamedTableReference!
        if (TsqlScopeAndRewriteRules.IsLegacyTableHintCall(tvf))
        {
            var editsBefore = ctx.DeclaredEdits.Count;
            var tblName = FormatSchemaObjectName(tvf.SchemaObject, isDdl: false, scope, tvf.SchemaObject);
            var comma = ctx.InlineCommaSeparator();
            var hintTexts = tvf.Parameters.Select(p => ctx.KwAt(p.FirstTokenIndex, ((ColumnReferenceExpression)p).MultiPartIdentifier.Identifiers[0].Value)).ToList();

            var closeParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.RightParenthesis, tvf.Parameters[^1].LastTokenIndex + 1, tvf.LastTokenIndex);
            var aliasPart = "";
            if (tvf.Alias is not null)
            {
                aliasPart = FormatTableAlias(tvf.Alias, closeParenIdx >= 0 ? closeParenIdx : tvf.Parameters[^1].LastTokenIndex, tvf.Alias.FirstTokenIndex);
            }
            else if (scope.GeneratedAliasesByNode.TryGetValue(tvf, out var genAlias))
            {
                var aliasRendered = ctx.Identifiers.FormatInsertedIdentifier(genAlias, TsqlIdentifierRole.Alias);
                var useAs = ctx.Options.TableAliasAs == "always";
                var inserted = useAs ? $"{ctx.Casing.AsKeyword("AS", isInserted: true)} {aliasRendered}" : aliasRendered;
                ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", "autoGenAliases", null, inserted));
                aliasPart = " " + inserted;
            }

            var wantWith = ctx.Classes.Normalize && ctx.IsRuleEnabled("nolockWith") && ctx.Options.NolockWith == "addWith";
            string rendered;
            if (wantWith)
            {
                var withKw = ctx.Casing.Keyword("WITH", isInserted: true);
                rendered = $"{tblName}{aliasPart} {withKw}{ctx.KwBeforeParenGap()}({string.Join(comma, hintTexts)})";
                if (tvf.Alias is not null)
                {
                    // Reordered `tbl (NOLOCK) alias` -> `tbl alias WITH (NOLOCK)`: coalesce edits into one net edit!
                    CoalesceDeclaredEditsFrom(
                        editsBefore,
                        "nolockWith",
                        ctx.Stream.GetRawSlice(tvf.FirstTokenIndex, tvf.LastTokenIndex),
                        rendered);
                }
                else
                {
                    ctx.DeclaredEdits.Add(new DeclaredTokenEdit("normalize", "nolockWith", null, withKw));
                }
            }
            else
            {
                // Preserve original ordering when nolockWith is not adding WITH
                rendered = tvf.Alias is not null
                    ? $"{tblName} ({string.Join(comma, hintTexts)}){aliasPart}"
                    : $"{tblName}{aliasPart} ({string.Join(comma, hintTexts)})";
            }
            return Doc.Text(rendered);
        }

        return ctx.EmitFragmentTokensPreserving(tvf, preserveOriginalLineBreaks: false);
    }

    internal string FormatTableAlias(Identifier alias, int tableLastTokIdx, int aliasFirstTokIdx)
    {
        var asIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.As, tableLastTokIdx + 1, aliasFirstTokIdx - 1);
        var hadAs = asIdx >= 0;
        var mode = ctx.Classes.Normalize && ctx.IsRuleEnabled("tableAliasAs") ? ctx.Options.TableAliasAs : "preserve";
        var emitAs = mode switch
        {
            "always" => true,
            "omit" => false,
            _ => hadAs
        };

        var aliasRendered = ctx.Identifiers.FormatIdentifier(alias, TsqlIdentifierRole.Alias);
        if (emitAs)
        {
            var asKw = hadAs ? ctx.AsAt(asIdx, asIdx) : ctx.Casing.AsKeyword("AS", isInserted: true);
            if (!hadAs) ctx.DeclaredEdits.Add(new DeclaredTokenEdit("normalize", "tableAliasAs", null, asKw));
            return $" {asKw} {aliasRendered}";
        }

        if (hadAs)
        {
            var rawAs = ctx.Stream[asIdx].Text ?? "AS";
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("normalize", "tableAliasAs", rawAs, null));
        }
        return $" {aliasRendered}";
    }

    private Doc FormatJoinChain(JoinTableReference topJoin, TsqlQueryScope scope)
    {
        // Unwind left-recursive JOIN / APPLY chains iteratively so 1,000+ chained JOINs incur
        // zero recursion depth and never fall back to a giant single-line raw token dump.
        var chain = new List<JoinTableReference>();
        TableReference cur = topJoin;
        while (cur is JoinTableReference j)
        {
            chain.Add(j);
            cur = j.FirstTableReference;
        }
        chain.Reverse();

        var parts = new List<Doc>(chain.Count * 2 + 1)
        {
            FormatTableReference(cur, scope)
        };

        foreach (var joinNode in chain)
        {
            ctx.CancellationToken.ThrowIfCancellationRequested();
            if (joinNode is QualifiedJoin qj)
            {
                var joinKwStart = ctx.Stream.FindNextCodeToken(qj.FirstTableReference.LastTokenIndex + 1, qj.SecondTableReference.FirstTokenIndex);
                var preJoinEnd = joinKwStart >= 0 ? joinKwStart : qj.SecondTableReference.FirstTokenIndex;
                var preJoinComments = ctx.Stream.TakeCommentsInRange(qj.FirstTableReference.LastTokenIndex + 1, preJoinEnd);
                var joinKwEnd = ctx.Stream.FindTokenIndex(TSqlTokenType.Join, qj.FirstTableReference.LastTokenIndex + 1, qj.SecondTableReference.FirstTokenIndex - 1);
                var postJoinKwComments = joinKwEnd >= 0
                    ? ctx.Stream.TakeCommentsInRange(joinKwEnd + 1, qj.SecondTableReference.FirstTokenIndex)
                    : [];
                var joinKw = FormatQualifiedJoinKeyword(qj);
                var right = FormatTableReference(qj.SecondTableReference, scope, out var rightHasTrail);
                var onClause = FormatJoinOnClause(qj, scope, forceNlBeforeOn: right.HasForcedBreak || rightHasTrail);
                var joinLine = BuildJoinWithPostKwComments(joinKw, joinKwEnd, postJoinKwComments, right, onClause);
                var joinTrail = ctx.Stream.TryTakeTrailingLineComment(qj.LastTokenIndex);
                if (joinTrail is not null)
                    joinLine = Doc.Concat(joinLine, Doc.LineSuffix(joinTrail.FormattedText, ctx.Options.TrailCommentGap, joinTrail.IsLineComment));
                foreach (var jc in preJoinComments)
                {
                    var blanks = Math.Min(jc.BlankLinesBefore, ctx.Options.MaxBlankLines);
                    parts.Add(blanks > 0 ? Doc.BlankLines(blanks) : Doc.HardLine);
                    parts.Add(TsqlDocContext.CommentDoc(jc));
                }
                if (ctx.Options.IndentJoin && !ctx.IsRiver)
                    parts.Add(Doc.Indent(Doc.Concat(Doc.HardLine, joinLine)));
                else
                {
                    parts.Add(Doc.HardLine);
                    parts.Add(joinLine);
                }
            }
            else if (joinNode is UnqualifiedJoin uj)
            {
                var joinKwStart = ctx.Stream.FindNextCodeToken(uj.FirstTableReference.LastTokenIndex + 1, uj.SecondTableReference.FirstTokenIndex);
                var preJoinEnd = joinKwStart >= 0 ? joinKwStart : uj.SecondTableReference.FirstTokenIndex;
                var preJoinComments = ctx.Stream.TakeCommentsInRange(uj.FirstTableReference.LastTokenIndex + 1, preJoinEnd);
                var joinKwEnd = ctx.Stream.FindPrevCodeToken(uj.SecondTableReference.FirstTokenIndex - 1, uj.FirstTableReference.LastTokenIndex + 1);
                var postJoinKwComments = joinKwEnd >= 0
                    ? ctx.Stream.TakeCommentsInRange(joinKwEnd + 1, uj.SecondTableReference.FirstTokenIndex)
                    : [];
                var kw = FormatUnqualifiedJoinKeyword(uj);
                var right = FormatTableReference(uj.SecondTableReference, scope);
                var isApply = uj.UnqualifiedJoinType is UnqualifiedJoinType.CrossApply or UnqualifiedJoinType.OuterApply;
                var indent = !ctx.IsRiver && ctx.Options.IndentJoin && (!isApply || ctx.Options.ApplyLayout == "sameAsJoin");
                var joinLine = BuildJoinWithPostKwComments(kw, joinKwEnd, postJoinKwComments, right, onClause: null);
                foreach (var jc in preJoinComments)
                {
                    var blanks = Math.Min(jc.BlankLinesBefore, ctx.Options.MaxBlankLines);
                    parts.Add(blanks > 0 ? Doc.BlankLines(blanks) : Doc.HardLine);
                    parts.Add(TsqlDocContext.CommentDoc(jc));
                }
                if (indent)
                    parts.Add(Doc.Indent(Doc.Concat(Doc.HardLine, joinLine)));
                else
                {
                    parts.Add(Doc.HardLine);
                    parts.Add(joinLine);
                }
            }
        }

        return Doc.Concat(parts);
    }

    private Doc BuildJoinWithPostKwComments(string joinKw, int joinKwEndIdx, IReadOnlyList<TsqlCommentInfo> postKwComments, Doc right, Doc? onClause)
    {
        if (postKwComments.Count == 0)
            return onClause is null ? Doc.Concat(Doc.Text(joinKw + " "), right) : Doc.Concat(Doc.Text(joinKw + " "), right, onClause);

        var segs = new List<Doc>(postKwComments.Count * 2 + 4) { Doc.Text(joinKw) };
        var prevTokIdx = joinKwEndIdx;
        var endedWithLineComment = false;
        foreach (var c in postKwComments)
        {
            var hasNl = prevTokIdx >= 0 && ctx.Stream.HasNewlineBetween(prevTokIdx, c.TokenIndex);
            if (c.IsLineComment || hasNl || endedWithLineComment)
            {
                segs.Add(hasNl || endedWithLineComment ? Doc.HardLine : Doc.Text(" "));
                segs.Add(TsqlDocContext.CommentDoc(c));
                endedWithLineComment = c.IsLineComment;
            }
            else
            {
                segs.Add(Doc.Text(" "));
                segs.Add(TsqlDocContext.CommentDoc(c));
                endedWithLineComment = false;
            }
            prevTokIdx = c.TokenIndex;
        }
        segs.Add(endedWithLineComment ? Doc.HardLine : Doc.Text(" "));
        segs.Add(right);
        if (onClause is not null) segs.Add(onClause);
        return Doc.Concat(segs);
    }

    private string FormatQualifiedJoinKeyword(QualifiedJoin qj)
    {
        var betweenStart = qj.FirstTableReference.LastTokenIndex + 1;
        var betweenEnd = qj.SecondTableReference.FirstTokenIndex - 1;
        var innerIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Inner, betweenStart, betweenEnd);
        var outerIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Outer, betweenStart, betweenEnd);
        var hadInner = innerIdx >= 0;
        var hadOuter = outerIdx >= 0;
        var joinWord = ctx.Kw(TSqlTokenType.Join, betweenStart, betweenEnd, "JOIN");

        string hint = qj.JoinHint switch
        {
            JoinHint.Hash => ctx.KwWord("HASH", betweenStart, betweenEnd) + " ",
            JoinHint.Loop => ctx.KwWord("LOOP", betweenStart, betweenEnd) + " ",
            JoinHint.Merge => ctx.KwWord("MERGE", betweenStart, betweenEnd) + " ",
            JoinHint.Remote => ctx.KwWord("REMOTE", betweenStart, betweenEnd) + " ",
            _ => ""
        };

        if (qj.QualifiedJoinType == QualifiedJoinType.Inner)
        {
            var mode = ctx.Classes.Normalize && ctx.IsRuleEnabled("joinInner") ? ctx.Options.JoinInner : "preserve";
            // T-SQL requires explicit `INNER` when a join hint (`HASH`/`LOOP`/`MERGE`/`REMOTE`) is present!
            var wantInner = mode switch
            {
                "explicit" => true,
                "implicit" => qj.JoinHint != JoinHint.None && hadInner,
                _ => hadInner
            };

            if (wantInner && !hadInner)
            {
                var ins = ctx.Casing.Keyword("INNER", isInserted: true);
                ctx.DeclaredEdits.Add(new DeclaredTokenEdit("normalize", "joinInner", null, ins));
                return $"{ins} {hint}{joinWord}";
            }
            if (!wantInner && hadInner)
            {
                var raw = ctx.Stream[innerIdx].Text ?? "INNER";
                ctx.DeclaredEdits.Add(new DeclaredTokenEdit("normalize", "joinInner", raw, null));
                return $"{hint}{joinWord}";
            }
            return wantInner ? $"{ctx.KwAt(innerIdx, "INNER")} {hint}{joinWord}" : $"{hint}{joinWord}";
        }

        // LEFT / RIGHT / FULL OUTER JOIN
        var sideWord = qj.QualifiedJoinType switch
        {
            QualifiedJoinType.LeftOuter => ctx.Kw(TSqlTokenType.Left, betweenStart, betweenEnd, "LEFT"),
            QualifiedJoinType.RightOuter => ctx.Kw(TSqlTokenType.Right, betweenStart, betweenEnd, "RIGHT"),
            QualifiedJoinType.FullOuter => ctx.Kw(TSqlTokenType.Full, betweenStart, betweenEnd, "FULL"),
            _ => ctx.Kw(TSqlTokenType.Left, betweenStart, betweenEnd, "LEFT")
        };

        var outerMode = ctx.Classes.Normalize && ctx.IsRuleEnabled("joinOuter") ? ctx.Options.JoinOuter : "preserve";
        var wantOuter = outerMode switch
        {
            "explicit" => true,
            "omit" => false,
            _ => hadOuter
        };

        string? outerWord = null;
        if (wantOuter && !hadOuter)
        {
            outerWord = ctx.Casing.Keyword("OUTER", isInserted: true);
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("normalize", "joinOuter", null, outerWord));
        }
        else if (!wantOuter && hadOuter)
        {
            var raw = ctx.Stream[outerIdx].Text ?? "OUTER";
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("normalize", "joinOuter", raw, null));
        }
        else if (wantOuter && hadOuter)
        {
            outerWord = ctx.KwAt(outerIdx, "OUTER");
        }

        return outerWord is not null
            ? $"{sideWord} {outerWord} {hint}{joinWord}"
            : $"{sideWord} {hint}{joinWord}";
    }

    private Doc FormatJoinOnClause(QualifiedJoin qj, TsqlQueryScope scope, bool forceNlBeforeOn = false)
    {
        if (qj.SearchCondition is null) return Doc.Empty;

        var onTokIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.On, qj.SecondTableReference.LastTokenIndex + 1, qj.SearchCondition.FirstTokenIndex - 1);
        var onKw = onTokIdx >= 0 ? ctx.KwAt(onTokIdx, "ON") : ctx.Casing.Keyword("ON");
        var isSimpleSingle = qj.SearchCondition is BooleanComparisonExpression;

        var nlBeforeOn = forceNlBeforeOn || ctx.Options.NlBeforeOn switch
        {
            "on" => !(ctx.Options.ShortOnInline && isSimpleSingle && !ctx.Options.AlignOnEquals),
            "off" => false,
            _ => onTokIdx >= 0 && ctx.Stream.HasNewlineBetween(qj.SecondTableReference.LastTokenIndex, onTokIdx)
        };

        var predDoc = FormatOnPredicate(qj.SearchCondition, scope, allowAlign: nlBeforeOn && ctx.Options.AlignOnEquals);
        if (nlBeforeOn)
        {
            return Doc.Indent(Doc.Concat(Doc.HardLine, Doc.Text(onKw + " "), predDoc));
        }

        if (predDoc.HasForcedBreak)
        {
            return Doc.Concat(Doc.Text($" {onKw} "), Doc.Indent(predDoc));
        }
        return Doc.Concat(Doc.Text($" {onKw} "), predDoc);
    }

    private Doc FormatJoinOnClauseRiver(QualifiedJoin qj, TsqlQueryScope scope, bool forceSeparateOn, out Doc? separateOnEntry)
    {
        separateOnEntry = null;
        if (qj.SearchCondition is null) return Doc.Empty;

        var isSimpleSingle = qj.SearchCondition is BooleanComparisonExpression;
        if (forceSeparateOn || ctx.Options.NlBeforeOn == "on" || !isSimpleSingle || ctx.Options.AlignOnEquals)
        {
            separateOnEntry = FormatOnPredicate(qj.SearchCondition, scope, allowAlign: ctx.Options.AlignOnEquals);
            return Doc.Empty;
        }
        var onKw = ctx.Kw(TSqlTokenType.On, qj.SecondTableReference.LastTokenIndex + 1, qj.SearchCondition.FirstTokenIndex - 1, "ON");
        return Doc.Concat(Doc.Text($" {onKw} "), expr.FormatBoolean(qj.SearchCondition, scope, allowMultiline: false));
    }

    private Doc FormatOnPredicate(BooleanExpression cond, TsqlQueryScope scope, bool allowAlign)
    {
        if (allowAlign && cond is BooleanBinaryExpression { BinaryExpressionType: BooleanBinaryExpressionType.And })
        {
            var conjuncts = new List<BooleanExpression>();
            if (TsqlScopeAndRewriteRules.TryFlattenTopLevelAnd(cond, conjuncts)
                && conjuncts.Count > 1
                && conjuncts.All(c => c is BooleanComparisonExpression))
            {
                var snap = ctx.Snapshot();
                var renderedParts = new List<(string Lhs, string Op, string Rhs)>(conjuncts.Count);
                var anyMultiline = false;
                for (var i = 0; i < conjuncts.Count; i++)
                {
                    var cmp = (BooleanComparisonExpression)conjuncts[i];
                    var andKw = i == 0 ? "" : ctx.Kw(TSqlTokenType.And, conjuncts[i - 1].LastTokenIndex + 1, cmp.FirstTokenIndex - 1, "AND") + " ";
                    var lhs = andKw + ctx.PrintInline(expr.FormatScalar(cmp.FirstExpression, scope));
                    var rhs = ctx.PrintInline(expr.FormatScalar(cmp.SecondExpression, scope));
                    if (lhs.Contains('\n') || rhs.Contains('\n'))
                    {
                        anyMultiline = true;
                        break;
                    }
                    if (!expr.TryFormatComparisonOp(cmp.ComparisonType, out var op))
                    {
                        anyMultiline = true;
                        break;
                    }
                    renderedParts.Add((lhs, op, rhs));
                }

                if (!anyMultiline)
                {
                    var rows = new List<AlignRow>(conjuncts.Count + 4);
                    for (var i = 0; i < conjuncts.Count; i++)
                    {
                        var cmp = (BooleanComparisonExpression)conjuncts[i];
                        if (i > 0)
                        {
                            var prevEnd = conjuncts[i - 1].LastTokenIndex;
                            if (ctx.Stream.CountBlankLinesBetween(prevEnd, cmp.FirstTokenIndex) > 0 && ctx.Options.MaxBlankLines > 0)
                                rows.Add(new AlignBreakRow(IsBlankLine: true));
                            foreach (var lc in ctx.Stream.TakeLeadingComments(prevEnd + 1, cmp.FirstTokenIndex))
                                rows.Add(new AlignBreakRow(IsBlankLine: false, CommentText: lc.FormattedText));
                        }
                        var trail = ctx.Stream.TryTakeTrailingLineComment(cmp.LastTokenIndex, cond.LastTokenIndex + 1);
                        rows.Add(new AlignDataRow(renderedParts[i].Lhs, renderedParts[i].Op, renderedParts[i].Rhs, trail?.FormattedText, ctx.Options.TrailCommentGap));
                    }
                    return Doc.AlignTable(rows);
                }

                ctx.Restore(snap);
            }
        }

        return expr.FormatBoolean(cond, scope, allowMultiline: true, customAndPolicy: ctx.Options.OnPredicateLayout);
    }

    private string FormatUnqualifiedJoinKeyword(UnqualifiedJoin uj)
    {
        var s = uj.FirstTableReference.LastTokenIndex + 1;
        var e = uj.SecondTableReference.FirstTokenIndex - 1;
        return uj.UnqualifiedJoinType switch
        {
            UnqualifiedJoinType.CrossJoin => ctx.KwPhrase(s, e, "CROSS JOIN"),
            UnqualifiedJoinType.CrossApply => ctx.KwPhrase(s, e, "CROSS APPLY"),
            UnqualifiedJoinType.OuterApply => ctx.KwPhrase(s, e, "OUTER APPLY"),
            _ => ctx.KwPhrase(s, e, "CROSS JOIN")
        };
    }

    private Doc FormatDerivedTable(QueryDerivedTable derived, TsqlQueryScope scope)
    {
        var subqDoc = expr.FormatSubquery(derived.QueryExpression, derived.FirstTokenIndex, derived.QueryExpression.LastTokenIndex + 1, scope);
        if (derived.Alias is null) return subqDoc;

        var aliasPart = FormatTableAlias(derived.Alias, derived.QueryExpression.LastTokenIndex + 1, derived.Alias.FirstTokenIndex);
        if (derived.Columns is { Count: > 0 })
        {
            var comma = ctx.InlineCommaSeparator();
            var cols = string.Join(comma, derived.Columns.Select(c => ctx.Identifiers.FormatIdentifier(c, TsqlIdentifierRole.Alias)));
            return Doc.Concat(subqDoc, Doc.Text($"{aliasPart} ({cols})"));
        }
        return Doc.Concat(subqDoc, Doc.Text(aliasPart));
    }

    private Doc FormatVariableTableRef(VariableTableReference varTbl)
    {
        var name = ctx.Casing.Variable(varTbl.Variable.Name);
        if (varTbl.Alias is null) return Doc.Text(name);
        return Doc.Text(name + FormatTableAlias(varTbl.Alias, varTbl.Variable.LastTokenIndex, varTbl.Alias.FirstTokenIndex));
    }

    private Doc FormatPivotedTable(PivotedTableReference pivot, TsqlQueryScope scope)
    {
        var baseTbl = FormatTableReference(pivot.TableReference, scope);
        var pivotStart = ctx.Stream.FindTokenIndex(TSqlTokenType.Pivot, pivot.TableReference.LastTokenIndex + 1, pivot.LastTokenIndex);
        if (pivotStart < 0) return ctx.EmitFragmentTokensPreserving(pivot);
        var pivotBody = ctx.EmitTokenRangePreserving(pivotStart, pivot.LastTokenIndex, preserveOriginalLineBreaks: false);
        return Doc.Concat(baseTbl, Doc.HardLine, pivotBody);
    }

    private Doc FormatUnpivotedTable(UnpivotedTableReference unpivot, TsqlQueryScope scope)
    {
        var baseTbl = FormatTableReference(unpivot.TableReference, scope);
        var start = ctx.Stream.FindTokenIndex(TSqlTokenType.Unpivot, unpivot.TableReference.LastTokenIndex + 1, unpivot.LastTokenIndex);
        if (start < 0) return ctx.EmitFragmentTokensPreserving(unpivot);
        var body = ctx.EmitTokenRangePreserving(start, unpivot.LastTokenIndex, preserveOriginalLineBreaks: false);
        return Doc.Concat(baseTbl, Doc.HardLine, body);
    }

    private Doc FormatOpenJsonTable(OpenJsonTableReference openJson, TsqlQueryScope scope)
    {
        var fnText = ctx.Casing.FunctionName(ctx.Stream[openJson.FirstTokenIndex].Text ?? "OPENJSON");
        var openParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, openJson.FirstTokenIndex + 1, openJson.LastTokenIndex);
        var parts = new List<Doc>
        {
            Doc.Text(fnText + ctx.FnParenGap(openJson.FirstTokenIndex, openParenIdx) + "("),
            expr.FormatScalar(openJson.Variable, scope)
        };
        if (openJson.RowPattern is not null)
        {
            parts.Add(Doc.Text(ctx.InlineCommaSeparator()));
            parts.Add(expr.FormatScalar(openJson.RowPattern, scope));
        }
        parts.Add(Doc.Text(")"));

        var lastBodyTok = openJson.RowPattern?.LastTokenIndex ?? openJson.Variable.LastTokenIndex;
        if (openJson.SchemaDeclarationItems is { Count: > 0 })
        {
            var withIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.With, lastBodyTok + 1, openJson.SchemaDeclarationItems[0].FirstTokenIndex - 1);
            var withOpenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, Math.Max(withIdx + 1, lastBodyTok + 1), openJson.SchemaDeclarationItems[0].FirstTokenIndex - 1);
            var withCloseIdx = withOpenIdx >= 0 ? FindMatchingCloseParenInStream(withOpenIdx) : -1;
            var withKw = withIdx >= 0 ? ctx.KwAt(withIdx, "WITH") : ctx.Casing.Keyword("WITH");
            parts.Add(Doc.HardLine);
            parts.Add(Doc.Text(withKw + ctx.KwBeforeParenGap(withIdx, withOpenIdx) + "("));
            var items = new List<TsqlListItem>(openJson.SchemaDeclarationItems.Count);
            if (withOpenIdx >= 0 && withCloseIdx > withOpenIdx)
            {
                // Split WITH (...) items by top-level comma directly from token stream so `AS JSON`
                // (omitted from ScriptDom's SchemaDeclarationItem.LastTokenIndex!) is never dropped!
                var depth = 0;
                var itemStart = -1;
                var itemEnd = -1;
                for (var k = withOpenIdx + 1; k < withCloseIdx; k++)
                {
                    var tt = ctx.Stream[k].TokenType;
                    if (TsqlTokenStream.IsTrivia(tt) || TsqlTokenStream.IsComment(tt)) continue;
                    if (tt == TSqlTokenType.Comma && depth == 0)
                    {
                        if (itemStart >= 0)
                            items.Add(new TsqlListItem(ctx.EmitTokenRangePreserving(itemStart, itemEnd, preserveOriginalLineBreaks: false), itemStart, itemEnd));
                        itemStart = -1;
                        itemEnd = -1;
                        continue;
                    }
                    if (tt == TSqlTokenType.LeftParenthesis) depth++;
                    else if (tt == TSqlTokenType.RightParenthesis && depth > 0) depth--;
                    if (itemStart < 0) itemStart = k;
                    itemEnd = k;
                }
                if (itemStart >= 0)
                    items.Add(new TsqlListItem(ctx.EmitTokenRangePreserving(itemStart, itemEnd, preserveOriginalLineBreaks: false), itemStart, itemEnd));
                lastBodyTok = withCloseIdx;
            }
            else
            {
                foreach (var item in openJson.SchemaDeclarationItems)
                {
                    items.Add(new TsqlListItem(ctx.EmitFragmentTokensPreserving(item, preserveOriginalLineBreaks: false), item.FirstTokenIndex, item.LastTokenIndex));
                }
                lastBodyTok = openJson.SchemaDeclarationItems[^1].LastTokenIndex;
            }
            parts.Add(Doc.Indent(Doc.Concat(Doc.HardLine, ctx.FormatCanonicalList(items, "alwaysBreak", 1, "ddl", openJson.FirstTokenIndex))));
            parts.Add(Doc.HardLine);
            parts.Add(Doc.Text(")"));
        }

        if (openJson.Alias is not null)
        {
            var closeParenBeforeAlias = ctx.Stream.FindTokenIndex(TSqlTokenType.RightParenthesis, lastBodyTok, openJson.Alias.FirstTokenIndex - 1);
            parts.Add(Doc.Text(FormatTableAlias(openJson.Alias, closeParenBeforeAlias >= 0 ? closeParenBeforeAlias : lastBodyTok, openJson.Alias.FirstTokenIndex)));
        }

        return Doc.Concat(parts);
    }

    private int FindMatchingCloseParenInStream(int openParenIdx)
    {
        if (openParenIdx < 0) return -1;
        var depth = 0;
        for (var k = openParenIdx; k < ctx.Stream.Count; k++)
        {
            var tt = ctx.Stream[k].TokenType;
            if (tt == TSqlTokenType.LeftParenthesis) depth++;
            else if (tt == TSqlTokenType.RightParenthesis)
            {
                depth--;
                if (depth == 0) return k;
            }
        }
        return -1;
    }

    // ── WHERE & HAVING (with Anchor Rules) ──

    internal Doc FormatWhereClause(WhereClause where, TsqlQueryScope scope, bool isSelectStatement)
    {
        if (where.Cursor is not null)
            return ctx.EmitFragmentTokensPreserving(where, preserveOriginalLineBreaks: false);

        return FormatAnchoredPredicateClause(
            ctx.KwAt(where.FirstTokenIndex, "WHERE"),
            where.SearchCondition,
            scope,
            ctx.Scope.PlanWhereAnchor(where.SearchCondition, isSelectStatement, ctx.Stream),
            ruleKey: "whereAnchor");
    }

    internal Doc FormatHavingClause(HavingClause having, TsqlQueryScope scope) =>
        FormatAnchoredPredicateClause(
            ctx.KwAt(having.FirstTokenIndex, "HAVING"),
            having.SearchCondition,
            scope,
            ctx.Scope.PlanHavingAnchor(having.SearchCondition, ctx.Stream),
            ruleKey: "havingAnchor");

    private Doc FormatAnchoredPredicateClause(
        string kw,
        BooleanExpression condition,
        TsqlQueryScope scope,
        TsqlAnchorPlan plan,
        string ruleKey)
    {
        var anchorText = ctx.Options.AnchorSpacing == "compact" ? "1=1" : "1 = 1";
        var andKw = ctx.Casing.Keyword("AND", isInserted: true);

        if (plan.Action == TsqlAnchorAction.AddLeading)
        {
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", ruleKey, null, $"{anchorText} {andKw}"));
            var body = expr.FormatBoolean(condition, scope, allowMultiline: true, forceLeadingBool: true);
            var rest = Doc.Concat(Doc.Text($"{andKw} "), body);
            return Doc.Concat(
                Doc.Text($"{kw} {anchorText}"),
                ctx.Options.IndentBool ? Doc.Indent(Doc.Concat(Doc.HardLine, rest)) : Doc.Concat(Doc.HardLine, rest));
        }

        if (plan.Action == TsqlAnchorAction.AddAndParenthesize)
        {
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", ruleKey, null, $"{anchorText} {andKw}"));
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", ruleKey, null, "("));
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", ruleKey, null, ")"));
            var paren = expr.FormatSynthesizedParenthesizedBoolean(condition, scope, allowMultiline: true);
            var rest = Doc.Concat(Doc.Text($"{andKw} "), paren);
            return Doc.Concat(
                Doc.Text($"{kw} {anchorText}"),
                ctx.Options.IndentBool ? Doc.Indent(Doc.Concat(Doc.HardLine, rest)) : Doc.Concat(Doc.HardLine, rest));
        }

        if (plan.Action == TsqlAnchorAction.AlreadyAnchored)
        {
            if (TsqlScopeAndRewriteRules.IsOneEqualsOne(condition))
                return Doc.Text($"{kw} {anchorText}");

            var conjuncts = new List<BooleanExpression>();
            if (TsqlScopeAndRewriteRules.TryFlattenTopLevelAnd(condition, conjuncts) && conjuncts.Count >= 2 && TsqlScopeAndRewriteRules.IsOneEqualsOne(conjuncts[0]))
            {
                var restParts = new List<Doc>();
                for (var i = 1; i < conjuncts.Count; i++)
                {
                    if (i > 1) restParts.Add(Doc.HardLine);
                    var srcAnd = ctx.Kw(TSqlTokenType.And, conjuncts[i - 1].LastTokenIndex + 1, conjuncts[i].FirstTokenIndex - 1, "AND");
                    restParts.Add(Doc.Text($"{srcAnd} "));
                    restParts.Add(expr.FormatBoolean(conjuncts[i], scope, allowMultiline: true, forceLeadingBool: true));
                }
                var rest = Doc.Concat(restParts);
                return Doc.Concat(
                    Doc.Text($"{kw} {anchorText}"),
                    ctx.Options.IndentBool ? Doc.Indent(Doc.Concat(Doc.HardLine, rest)) : Doc.Concat(Doc.HardLine, rest));
            }
        }

        if (plan.Action == TsqlAnchorAction.RemoveLeadingOrConjunct && plan.RemainingConjuncts is { Count: > 0 } remaining && plan.RemovedAnchorSlices is { Count: > 0 } removed)
        {
            foreach (var removedSlice in removed)
            {
                ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", ruleKey, removedSlice, null));
            }

            if (remaining.Count == 1)
            {
                return FormatUnanchoredPredicate(kw, remaining[0], scope);
            }

            var chainParts = new List<Doc>();
            for (var i = 0; i < remaining.Count; i++)
            {
                var cDoc = expr.FormatBoolean(remaining[i], scope, allowMultiline: true);
                if (i == 0) { chainParts.Add(cDoc); continue; }
                var srcAnd = FindSurvivingAndBefore(remaining[i - 1].LastTokenIndex + 1, remaining[i].FirstTokenIndex);
                if (ctx.Options.BoolPos == "after")
                {
                    chainParts.Add(Doc.Text($" {srcAnd}"));
                    chainParts.Add(Doc.HardLine);
                    chainParts.Add(cDoc);
                }
                else
                {
                    chainParts.Add(Doc.HardLine);
                    chainParts.Add(Doc.Text($"{srcAnd} "));
                    chainParts.Add(cDoc);
                }
            }
            var chainDoc = Doc.Concat(chainParts);
            return ctx.Options.IndentBool
                ? Doc.Concat(Doc.Text(kw + " "), Doc.Indent(chainDoc))
                : Doc.Concat(Doc.Text(kw + " "), chainDoc);
        }

        return FormatUnanchoredPredicate(kw, condition, scope);
    }

    private Doc FormatUnanchoredPredicate(string kw, BooleanExpression condition, TsqlQueryScope scope)
    {
        var isSimple = condition is BooleanComparisonExpression or BooleanIsNullExpression or LikePredicate or BooleanTernaryExpression;
        if (isSimple && ctx.Options.ShortWhereInline)
        {
            return Doc.Concat(Doc.Text(kw + " "), expr.FormatBoolean(condition, scope, allowMultiline: false));
        }

        var body = expr.FormatBoolean(condition, scope, allowMultiline: true);
        if (!ctx.Options.ShortWhereInline && !body.HasForcedBreak)
        {
            return ctx.Options.IndentBool
                ? Doc.Concat(Doc.Text(kw), Doc.Indent(Doc.Concat(Doc.HardLine, body)))
                : Doc.Concat(Doc.Text(kw), Doc.HardLine, body);
        }

        return ctx.Options.IndentBool
            ? Doc.Concat(Doc.Text(kw + " "), Doc.Indent(body))
            : Doc.Concat(Doc.Text(kw + " "), body);
    }

    internal void AppendPredicateRiverEntries(
        List<RiverEntry> entries,
        TSqlFragment clauseFragment,
        string clauseKeyword,
        BooleanExpression condition,
        TsqlQueryScope scope,
        bool isWhere,
        bool isSelect)
    {
        var kw = ctx.KwAt(clauseFragment.FirstTokenIndex, clauseKeyword);
        var plan = isWhere ? ctx.Scope.PlanWhereAnchor(condition, isSelect, ctx.Stream) : ctx.Scope.PlanHavingAnchor(condition, ctx.Stream);
        var ruleKey = isWhere ? "whereAnchor" : "havingAnchor";
        var anchorText = ctx.Options.AnchorSpacing == "compact" ? "1=1" : "1 = 1";
        var andKw = ctx.Casing.Keyword("AND", isInserted: plan.Action is TsqlAnchorAction.AddLeading or TsqlAnchorAction.AddAndParenthesize);

        if (plan.Action == TsqlAnchorAction.AddLeading)
        {
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", ruleKey, null, $"{anchorText} {andKw}"));
            entries.Add(new RiverEntry(kw, Doc.Text(anchorText)));
            AppendRiverConjuncts(entries, condition, scope, startWithAnd: true, insertedAndKw: andKw);
            return;
        }

        if (plan.Action == TsqlAnchorAction.AddAndParenthesize)
        {
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", ruleKey, null, $"{anchorText} {andKw}"));
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", ruleKey, null, "("));
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", ruleKey, null, ")"));
            entries.Add(new RiverEntry(kw, Doc.Text(anchorText)));
            entries.Add(new RiverEntry(andKw, expr.FormatSynthesizedParenthesizedBoolean(condition, scope, allowMultiline: false)));
            return;
        }

        if (plan.Action == TsqlAnchorAction.AlreadyAnchored)
        {
            if (TsqlScopeAndRewriteRules.IsOneEqualsOne(condition))
            {
                entries.Add(new RiverEntry(kw, Doc.Text(anchorText)));
                return;
            }
            var conjuncts = new List<BooleanExpression>();
            if (TsqlScopeAndRewriteRules.TryFlattenTopLevelAnd(condition, conjuncts) && conjuncts.Count >= 2 && TsqlScopeAndRewriteRules.IsOneEqualsOne(conjuncts[0]))
            {
                entries.Add(new RiverEntry(kw, Doc.Text(anchorText)));
                for (var i = 1; i < conjuncts.Count; i++)
                {
                    var srcAnd = ctx.Kw(TSqlTokenType.And, conjuncts[i - 1].LastTokenIndex + 1, conjuncts[i].FirstTokenIndex - 1, "AND");
                    entries.Add(new RiverEntry(srcAnd, expr.FormatBoolean(conjuncts[i], scope, allowMultiline: false)));
                }
                return;
            }
        }

        if (plan.Action == TsqlAnchorAction.RemoveLeadingOrConjunct && plan.RemainingConjuncts is { Count: > 0 } remaining && plan.RemovedAnchorSlices is { Count: > 0 } removed)
        {
            foreach (var removedSlice in removed)
            {
                ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", ruleKey, removedSlice, null));
            }
            for (var i = 0; i < remaining.Count; i++)
            {
                var k = i == 0 ? kw : FindSurvivingAndBefore(remaining[i - 1].LastTokenIndex + 1, remaining[i].FirstTokenIndex);
                entries.Add(new RiverEntry(k, expr.FormatBoolean(remaining[i], scope, allowMultiline: false)));
            }
            return;
        }

        AppendRiverConjuncts(entries, condition, scope, startWithAnd: false, firstKeyword: kw);
    }

    private string FindSurvivingAndBefore(int minTokIdx, int exprFirstTokIdx)
    {
        var prevCode = ctx.Stream.FindPrevCodeToken(exprFirstTokIdx - 1, minTokIdx);
        if (prevCode >= 0 && ctx.Stream[prevCode].TokenType == TSqlTokenType.And)
            return ctx.KwAt(prevCode, "AND");
        return ctx.Kw(TSqlTokenType.And, minTokIdx, exprFirstTokIdx - 1, "AND");
    }

    private void AppendRiverConjuncts(
        List<RiverEntry> entries,
        BooleanExpression condition,
        TsqlQueryScope scope,
        bool startWithAnd,
        string? firstKeyword = null,
        string? insertedAndKw = null)
    {
        var conjuncts = new List<BooleanExpression>();
        if (TsqlScopeAndRewriteRules.TryFlattenTopLevelAnd(condition, conjuncts) && conjuncts.Count > 1 && ctx.Options.AndBreakPolicy != "inline")
        {
            for (var i = 0; i < conjuncts.Count; i++)
            {
                string k;
                if (i == 0)
                    k = !startWithAnd && firstKeyword is not null ? firstKeyword : (insertedAndKw ?? ctx.Casing.Keyword("AND"));
                else
                    k = ctx.Kw(TSqlTokenType.And, conjuncts[i - 1].LastTokenIndex + 1, conjuncts[i].FirstTokenIndex - 1, "AND");
                entries.Add(new RiverEntry(k, expr.FormatBoolean(conjuncts[i], scope, allowMultiline: false)));
            }
        }
        else
        {
            var k = startWithAnd ? (insertedAndKw ?? ctx.Casing.Keyword("AND")) : (firstKeyword ?? ctx.Casing.Keyword("WHERE"));
            entries.Add(new RiverEntry(k, expr.FormatBoolean(condition, scope, allowMultiline: true)));
        }
    }

    // ── GROUP BY, ORDER BY, OFFSET/FETCH, WINDOW, FOR, OPTION ──

    private Doc FormatGroupByClause(GroupByClause groupBy, TsqlQueryScope scope)
    {
        var kw = $"{ctx.Kw(TSqlTokenType.Group, groupBy.FirstTokenIndex, groupBy.LastTokenIndex, "GROUP")} {ctx.Kw(TSqlTokenType.By, groupBy.FirstTokenIndex, groupBy.LastTokenIndex, "BY")}";
        if (groupBy.All)
        {
            var allEnd = groupBy.GroupingSpecifications.Count > 0 ? groupBy.GroupingSpecifications[0].FirstTokenIndex - 1 : groupBy.LastTokenIndex;
            kw += " " + ctx.Kw(TSqlTokenType.All, groupBy.FirstTokenIndex, allEnd, "ALL");
        }
        var body = FormatGroupByItems(groupBy, scope, includeAllPrefix: false);
        if (TsqlDocContext.StartsWithUnbracketedGo(body))
            return Doc.Concat(Doc.Text(kw + " "), body);
        if (body.HasForcedBreak || ctx.Options.GroupOrderLayout == "alwaysBreak")
            return Doc.Concat(Doc.Text(kw), Doc.Indent(Doc.Concat(Doc.HardLine, body)));
        return Doc.Group(Doc.Concat(Doc.Text(kw), Doc.Indent(Doc.Concat(Doc.Line, body))));
    }

    private Doc FormatGroupByItems(GroupByClause groupBy, TsqlQueryScope scope, bool includeAllPrefix = false)
    {
        var items = new List<TsqlListItem>(groupBy.GroupingSpecifications.Count);
        foreach (var gs in groupBy.GroupingSpecifications)
        {
            var itemDoc = gs is ExpressionGroupingSpecification egs
                ? expr.FormatScalar(egs.Expression, scope)
                : ctx.EmitFragmentTokensPreserving(gs, preserveOriginalLineBreaks: false);
            items.Add(new TsqlListItem(itemDoc, gs.FirstTokenIndex, gs.LastTokenIndex));
        }
        var listDoc = ctx.FormatCanonicalList(items, ctx.Options.GroupOrderLayout, ctx.Options.GroupOrderBreakOverN, "select", groupBy.FirstTokenIndex);

        if (includeAllPrefix && groupBy.All)
        {
            var allEnd = groupBy.GroupingSpecifications.Count > 0 ? groupBy.GroupingSpecifications[0].FirstTokenIndex - 1 : groupBy.LastTokenIndex;
            var allKw = ctx.Kw(TSqlTokenType.All, groupBy.FirstTokenIndex, allEnd, "ALL");
            listDoc = Doc.Concat(Doc.Text(allKw + " "), listDoc);
        }

        if (groupBy.GroupByOption is GroupByOption.Rollup or GroupByOption.Cube)
        {
            var tailStart = groupBy.GroupingSpecifications.Count > 0 ? groupBy.GroupingSpecifications[^1].LastTokenIndex + 1 : groupBy.FirstTokenIndex;
            var withKw = ctx.Kw(TSqlTokenType.With, tailStart, groupBy.LastTokenIndex, "WITH");
            var optKw = groupBy.GroupByOption == GroupByOption.Rollup
                ? ctx.KwWord("ROLLUP", tailStart, groupBy.LastTokenIndex)
                : ctx.KwWord("CUBE", tailStart, groupBy.LastTokenIndex);
            listDoc = Doc.Concat(listDoc, Doc.Text($" {withKw} {optKw}"));
        }

        return listDoc;
    }

    private HashSet<string>? CollectSelectListAliases(QueryExpression? query)
    {
        while (query is QueryParenthesisExpression or BinaryQueryExpression)
        {
            query = query is QueryParenthesisExpression paren
                ? paren.QueryExpression
                : ((BinaryQueryExpression)query).FirstQueryExpression;
        }
        if (query is not QuerySpecification spec || spec.SelectElements.Count == 0)
            return null;

        HashSet<string>? aliases = null;
        var cmp = ctx.Metadata?.IsCaseSensitiveOrBinary == true ? StringComparer.Ordinal : StringComparer.OrdinalIgnoreCase;
        foreach (var el in spec.SelectElements)
        {
            if (el is SelectScalarExpression { ColumnName.Value: { Length: > 0 } aliasName })
            {
                aliases ??= new HashSet<string>(cmp);
                aliases.Add(aliasName);
            }
        }
        return aliases;
    }

    private Doc FormatOrderByClause(OrderByClause orderBy, TsqlQueryScope scope, IReadOnlySet<string>? selectAliases = null)
    {
        var kw = $"{ctx.Kw(TSqlTokenType.Order, orderBy.FirstTokenIndex, orderBy.LastTokenIndex, "ORDER")} {ctx.Kw(TSqlTokenType.By, orderBy.FirstTokenIndex, orderBy.LastTokenIndex, "BY")}";
        var body = FormatOrderByItems(orderBy, scope, selectAliases);
        if (TsqlDocContext.StartsWithUnbracketedGo(body))
            return Doc.Concat(Doc.Text(kw + " "), body);
        if (body.HasForcedBreak || ctx.Options.GroupOrderLayout == "alwaysBreak")
            return Doc.Concat(Doc.Text(kw), Doc.Indent(Doc.Concat(Doc.HardLine, body)));
        return Doc.Group(Doc.Concat(Doc.Text(kw), Doc.Indent(Doc.Concat(Doc.Line, body))));
    }

    private Doc FormatOrderByItems(OrderByClause orderBy, TsqlQueryScope scope, IReadOnlySet<string>? selectAliases = null)
    {
        if (orderBy.All)
        {
            var allKw = ctx.Kw(TSqlTokenType.All, orderBy.FirstTokenIndex, orderBy.LastTokenIndex, "ALL");
            var sortPart = orderBy.AllSortOrder switch
            {
                SortOrder.Ascending => " " + ctx.Kw(TSqlTokenType.Asc, orderBy.FirstTokenIndex, orderBy.LastTokenIndex, "ASC"),
                SortOrder.Descending => " " + ctx.Kw(TSqlTokenType.Desc, orderBy.FirstTokenIndex, orderBy.LastTokenIndex, "DESC"),
                _ => ""
            };
            return Doc.Text(allKw + sortPart);
        }
        var items = new List<TsqlListItem>(orderBy.OrderByElements.Count);
        foreach (var el in orderBy.OrderByElements)
        {
            items.Add(new TsqlListItem(expr.FormatSortElement(el, scope, selectAliases), el.FirstTokenIndex, el.LastTokenIndex));
        }
        return ctx.FormatCanonicalList(items, ctx.Options.GroupOrderLayout, ctx.Options.GroupOrderBreakOverN, "select", orderBy.FirstTokenIndex);
    }

    private Doc FormatOffsetBody(OffsetClause offset, TsqlQueryScope scope)
    {
        var afterOffsetEnd = offset.FetchExpression is not null ? offset.FetchExpression.FirstTokenIndex - 1 : offset.LastTokenIndex;
        var rowOrRows1 = ctx.Stream.FindWordTokenIndex("ROW", offset.OffsetExpression.LastTokenIndex + 1, afterOffsetEnd) >= 0
            ? ctx.KwWord("ROW", offset.OffsetExpression.LastTokenIndex + 1, afterOffsetEnd)
            : ctx.KwWord("ROWS", offset.OffsetExpression.LastTokenIndex + 1, afterOffsetEnd);
        var parts = new List<Doc>
        {
            expr.FormatScalar(offset.OffsetExpression, scope),
            Doc.Text(" " + rowOrRows1)
        };
        if (offset.FetchExpression is not null)
        {
            var fetchStart = offset.OffsetExpression.LastTokenIndex + 1;
            var fetchEnd = offset.FetchExpression.FirstTokenIndex - 1;
            var fetchKw = ctx.Kw(TSqlTokenType.Fetch, fetchStart, fetchEnd, "FETCH");
            var firstOrNext = ctx.Stream.FindWordTokenIndex("FIRST", fetchStart, fetchEnd) >= 0
                ? ctx.KwWord("FIRST", fetchStart, fetchEnd)
                : ctx.KwWord("NEXT", fetchStart, fetchEnd);
            var tailStart = offset.FetchExpression.LastTokenIndex + 1;
            var rowOrRows2 = ctx.Stream.FindWordTokenIndex("ROW", tailStart, offset.LastTokenIndex) >= 0
                ? ctx.KwWord("ROW", tailStart, offset.LastTokenIndex)
                : ctx.KwWord("ROWS", tailStart, offset.LastTokenIndex);
            var onlyKw = ctx.KwWord("ONLY", tailStart, offset.LastTokenIndex);
            parts.Add(Doc.Text($" {fetchKw} {firstOrNext} "));
            parts.Add(expr.FormatScalar(offset.FetchExpression, scope));
            parts.Add(Doc.Text($" {rowOrRows2} {onlyKw}"));
        }
        return Doc.Concat(parts);
    }

    private string FormatWindowKeyword(WindowClause windowClause)
    {
        if (windowClause.FirstTokenIndex >= 0
            && windowClause.FirstTokenIndex < ctx.Stream.Count
            && string.Equals(ctx.Stream[windowClause.FirstTokenIndex].Text, "WINDOW", StringComparison.OrdinalIgnoreCase))
        {
            return ctx.KwAt(windowClause.FirstTokenIndex, "WINDOW");
        }
        var prevCode = ctx.Stream.FindPrevCodeToken(windowClause.FirstTokenIndex - 1);
        if (prevCode >= 0 && string.Equals(ctx.Stream[prevCode].Text, "WINDOW", StringComparison.OrdinalIgnoreCase))
            return ctx.KwAt(prevCode, "WINDOW");
        return ctx.Casing.Keyword("WINDOW");
    }

    private Doc FormatWindowClause(WindowClause windowClause, TsqlQueryScope scope) =>
        Doc.Concat(Doc.Text(FormatWindowKeyword(windowClause) + " "), FormatWindowClauseBody(windowClause, scope));

    private Doc FormatWindowClauseBody(WindowClause windowClause, TsqlQueryScope? scope = null)
    {
        var parts = new List<Doc>();
        var comma = ctx.InlineCommaSeparator();
        for (var i = 0; i < windowClause.WindowDefinition.Count; i++)
        {
            if (i > 0) parts.Add(Doc.Text(comma));
            var def = windowClause.WindowDefinition[i];
            var openParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, def.WindowName.LastTokenIndex + 1, def.LastTokenIndex);
            if (openParenIdx >= 0)
            {
                var asKw = ctx.AsAt(def.WindowName.LastTokenIndex + 1, openParenIdx - 1);
                parts.Add(Doc.Text($"{ctx.Identifiers.FormatIdentifier(def.WindowName, TsqlIdentifierRole.Other)} {asKw} ("));
                var inner = new List<Doc>();
                var cursor = openParenIdx + 1;
                if (def.RefWindowName is not null)
                {
                    inner.Add(Doc.Text(ctx.Identifiers.FormatIdentifier(def.RefWindowName, TsqlIdentifierRole.Other)));
                    cursor = def.RefWindowName.LastTokenIndex + 1;
                }
                if (def.Partitions is { Count: > 0 })
                {
                    var partKw = ctx.KwWord("PARTITION", cursor, def.Partitions[0].FirstTokenIndex - 1);
                    var byKw = ctx.Kw(TSqlTokenType.By, cursor, def.Partitions[0].FirstTokenIndex - 1, "BY");
                    var pParts = new List<Doc> { Doc.Text($"{partKw} {byKw} ") };
                    for (var p = 0; p < def.Partitions.Count; p++)
                    {
                        if (p > 0) pParts.Add(Doc.Text(comma));
                        pParts.Add(expr.FormatScalar(def.Partitions[p], scope));
                    }
                    inner.Add(Doc.Concat(pParts));
                    cursor = def.Partitions[^1].LastTokenIndex + 1;
                }
                if (def.OrderByClause is not null)
                {
                    inner.Add(expr.FormatOrderByElementsInline(def.OrderByClause, scope));
                    cursor = def.OrderByClause.LastTokenIndex + 1;
                }
                if (def.WindowFrameClause is not null)
                {
                    inner.Add(expr.FormatWindowFrame(def.WindowFrameClause, scope));
                }
                for (var k = 0; k < inner.Count; k++)
                {
                    if (k > 0) parts.Add(Doc.Text(" "));
                    parts.Add(inner[k]);
                }
                parts.Add(Doc.Text(")"));
            }
            else
            {
                parts.Add(ctx.EmitFragmentTokensPreserving(def, preserveOriginalLineBreaks: false));
            }
        }
        return Doc.Concat(parts);
    }

    private Doc FormatForClauseBody(ForClause forClause)
    {
        var start = forClause.FirstTokenIndex;
        if (start >= 0 && ctx.Stream[start].TokenType == TSqlTokenType.For) start++;
        return ctx.EmitTokenRangePreserving(start, forClause.LastTokenIndex, preserveOriginalLineBreaks: false);
    }

    private void AppendQueryTrailingClauses(
        List<Doc> parts,
        OrderByClause? orderBy,
        OffsetClause? offset,
        ForClause? forClause,
        TsqlQueryScope? scope,
        IReadOnlySet<string>? selectAliases = null,
        int prevClauseEnd = -1)
    {
        var cursor = prevClauseEnd;
        if (orderBy is not null)
        {
            if (cursor >= 0) AppendClauseComments(parts, cursor + 1, orderBy.FirstTokenIndex);
            parts.Add(Doc.HardLine);
            parts.Add(FormatOrderByClause(orderBy, scope ?? new TsqlQueryScope(), selectAliases));
            cursor = orderBy.LastTokenIndex;
        }
        if (offset is not null)
        {
            if (cursor >= 0) AppendClauseComments(parts, cursor + 1, offset.FirstTokenIndex);
            parts.Add(Doc.HardLine);
            parts.Add(Doc.Concat(Doc.Text(ctx.KwAt(offset.FirstTokenIndex, "OFFSET") + " "), FormatOffsetBody(offset, scope ?? new TsqlQueryScope())));
            cursor = offset.LastTokenIndex;
        }
        if (forClause is not null)
        {
            if (cursor >= 0) AppendClauseComments(parts, cursor + 1, forClause.FirstTokenIndex);
            parts.Add(Doc.HardLine);
            parts.Add(Doc.Concat(Doc.Text(ctx.KwAt(forClause.FirstTokenIndex, "FOR") + " "), FormatForClauseBody(forClause)));
        }
    }

    internal Doc FormatOptionClause(IList<OptimizerHint> hints)
    {
        // ScriptDom's OptimizerHint token ranges omit the hint keywords themselves (e.g. `MAXDOP 1` has
        // FirstTokenIndex pointing at `1`, `OPTIMIZE FOR (@a = 1)` points at `(`). Always locate the
        // enclosing `OPTION (...)` paren pair from ScriptTokenStream and emit tokens directly!
        var anchorIdx = hints[0].FirstTokenIndex;
        var openParenIdx = -1;
        var optIdx = -1;
        var backDepth = 0;
        for (var k = anchorIdx - 1; k >= 0; k--)
        {
            var tt = ctx.Stream[k].TokenType;
            if (TsqlTokenStream.IsTrivia(tt) || TsqlTokenStream.IsComment(tt)) continue;
            if (tt == TSqlTokenType.RightParenthesis)
            {
                backDepth++;
            }
            else if (tt == TSqlTokenType.LeftParenthesis)
            {
                if (backDepth > 0)
                {
                    backDepth--;
                }
                else
                {
                    var prev = ctx.Stream.FindPrevCodeToken(k - 1);
                    if (prev >= 0 && ctx.Stream[prev].TokenType == TSqlTokenType.Option)
                    {
                        openParenIdx = k;
                        optIdx = prev;
                        break;
                    }
                }
            }
        }

        var closeParenIdx = -1;
        if (openParenIdx >= 0)
        {
            var depth = 0;
            for (var k = openParenIdx; k < ctx.Stream.Count; k++)
            {
                var tt = ctx.Stream[k].TokenType;
                if (tt == TSqlTokenType.LeftParenthesis) depth++;
                else if (tt == TSqlTokenType.RightParenthesis)
                {
                    depth--;
                    if (depth == 0) { closeParenIdx = k; break; }
                }
            }
        }

        Doc clause;
        if (optIdx >= 0 && openParenIdx > optIdx && closeParenIdx > openParenIdx)
        {
            if (ctx.Stream.HasCommentsInRange(optIdx, closeParenIdx))
            {
                clause = ctx.EmitTokenRangePreserving(optIdx, closeParenIdx, preserveOriginalLineBreaks: false, caseOptionHintKeywords: true);
            }
            else
            {
                var optionKw = ctx.KwAt(optIdx, "OPTION");
                var gap = ctx.KwBeforeParenGap(optIdx, openParenIdx);
                var comma = ctx.InlineCommaSeparator();

                // Split interior tokens at top-level commas so each hint gets clean spacing & keyword casing.
                var rendered = new List<string>(hints.Count);
                var sliceStart = openParenIdx + 1;
                var depth = 0;
                for (var k = openParenIdx + 1; k < closeParenIdx; k++)
                {
                    var tt = ctx.Stream[k].TokenType;
                    if (tt == TSqlTokenType.LeftParenthesis) depth++;
                    else if (tt == TSqlTokenType.RightParenthesis && depth > 0) depth--;
                    else if (tt == TSqlTokenType.Comma && depth == 0)
                    {
                        var segText = ctx.PrintInline(ctx.EmitTokenRangePreserving(sliceStart, k - 1, preserveOriginalLineBreaks: false, caseOptionHintKeywords: true)).Trim();
                        if (segText.Length > 0) rendered.Add(segText);
                        sliceStart = k + 1;
                    }
                }
                if (sliceStart < closeParenIdx)
                {
                    var lastSeg = ctx.PrintInline(ctx.EmitTokenRangePreserving(sliceStart, closeParenIdx - 1, preserveOriginalLineBreaks: false, caseOptionHintKeywords: true)).Trim();
                    if (lastSeg.Length > 0) rendered.Add(lastSeg);
                }

                clause = Doc.Text($"{optionKw}{gap}({string.Join(comma, rendered)})");
            }
        }
        else
        {
            var optionKw = ctx.Casing.Keyword("OPTION");
            var comma = ctx.InlineCommaSeparator();
            var rendered = hints.Select(h => ctx.PrintInline(ctx.EmitTokenRangePreserving(h.FirstTokenIndex, h.LastTokenIndex, preserveOriginalLineBreaks: false, caseOptionHintKeywords: true))).ToList();
            clause = Doc.Text($"{optionKw} ({string.Join(comma, rendered)})");
        }

        var onNewLine = ctx.Options.TsqlOptionClauseLayout switch
        {
            "sameLine" => false,
            "newLine" => true,
            _ => optIdx > 0 && ctx.Stream.FindPrevCodeToken(optIdx - 1) is var prevOpt && prevOpt >= 0 && ctx.Stream.HasNewlineBetween(prevOpt, optIdx)
        };

        return onNewLine ? Doc.Concat(Doc.HardLine, clause) : Doc.Concat(Doc.Text(" "), clause);
    }

    internal string FormatSchemaObjectName(
        SchemaObjectName name,
        bool isDdl,
        TsqlQueryScope? scope,
        SchemaObjectName? tableRefObject = null)
    {
        var segs = new List<string>(4);
        var hasServer = name.ServerIdentifier is not null;
        var hasDb = name.DatabaseIdentifier is not null;

        if (hasServer)
        {
            segs.Add(ctx.Identifiers.FormatIdentifier(name.ServerIdentifier!, TsqlIdentifierRole.ServerOrDatabase));
            segs.Add(hasDb ? ctx.Identifiers.FormatIdentifier(name.DatabaseIdentifier!, TsqlIdentifierRole.ServerOrDatabase) : string.Empty);
        }
        else if (hasDb)
        {
            segs.Add(ctx.Identifiers.FormatIdentifier(name.DatabaseIdentifier!, TsqlIdentifierRole.ServerOrDatabase));
        }

        if (name.SchemaIdentifier is not null)
        {
            var catSchema = !isDdl && tableRefObject is not null ? ctx.Scope.FindCatalogSchemaSpelling(tableRefObject) : null;
            segs.Add(ctx.Identifiers.FormatIdentifier(name.SchemaIdentifier, isDdl ? TsqlIdentifierRole.DdlDefinition : TsqlIdentifierRole.Schema, catalogSpelling: catSchema));
        }
        else if (hasServer || hasDb)
        {
            // Preserve omitted intermediate schema segment (`MyDb..Orders`, `LinkedSrv...Orders`)!
            segs.Add(string.Empty);
        }
        else if (!isDdl && tableRefObject is not null && ctx.Scope.ShouldQualifyDefaultSchema(tableRefObject, scope))
        {
            var defSchema = ctx.Identifiers.FormatInsertedIdentifier(ctx.Scope.DefaultSchema!, TsqlIdentifierRole.Schema);
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", "qualifyDefaultSchema", null, defSchema + "."));
            segs.Add(defSchema);
        }

        if (name.BaseIdentifier is not null)
        {
            var role = isDdl ? TsqlIdentifierRole.DdlDefinition
                : (TsqlIdentifierRules.IsTempName(name.BaseIdentifier.Value) ? TsqlIdentifierRole.TempTable
                : (scope is not null && name.SchemaIdentifier is null && !hasDb && !hasServer && scope.ActiveCtes.Contains(name.BaseIdentifier.Value) ? TsqlIdentifierRole.Other : TsqlIdentifierRole.Table));
            var catTable = !isDdl && tableRefObject is not null && role == TsqlIdentifierRole.Table ? ctx.Scope.FindCatalogTableSpelling(tableRefObject) : null;
            segs.Add(ctx.Identifiers.FormatIdentifier(name.BaseIdentifier, role, catalogSpelling: catTable));
        }

        return string.Join('.', segs);
    }

    internal static bool TryFormatAssignmentKind(AssignmentKind kind, out string op)
    {
        op = kind switch
        {
            AssignmentKind.Equals => "=",
            AssignmentKind.AddEquals => "+=",
            AssignmentKind.SubtractEquals => "-=",
            AssignmentKind.MultiplyEquals => "*=",
            AssignmentKind.DivideEquals => "/=",
            AssignmentKind.ModEquals => "%=",
            AssignmentKind.BitwiseAndEquals => "&=",
            AssignmentKind.BitwiseOrEquals => "|=",
            AssignmentKind.BitwiseXorEquals => "^=",
            AssignmentKind.ConcatEquals => "||=",
            _ => string.Empty
        };
        return op.Length > 0;
    }

    private Doc FormatStandaloneCommentsOnly(List<TsqlCommentInfo> comments)
    {
        if (comments.Count == 0) return Doc.Empty;
        var parts = new List<Doc>(comments.Count * 2);
        for (var i = 0; i < comments.Count; i++)
        {
            var c = comments[i];
            if (i > 0)
            {
                var blanks = Math.Min(c.BlankLinesBefore, ctx.Options.MaxBlankLines);
                parts.Add(blanks > 0 ? Doc.BlankLines(blanks) : Doc.HardLine);
            }
            parts.Add(TsqlDocContext.CommentDoc(c));
        }
        return Doc.Concat(parts);
    }
}
