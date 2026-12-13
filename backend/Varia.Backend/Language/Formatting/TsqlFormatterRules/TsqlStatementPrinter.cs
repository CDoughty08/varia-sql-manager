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

    public Doc FormatBatchStatements(IList<TSqlStatement> statements)
    {
        if (statements.Count == 0)
        {
            var onlyComments = ctx.Stream.TakeCommentsInRange(0, ctx.Stream.Count);
            return FormatStandaloneCommentsOnly(onlyComments);
        }

        var doc = FormatStatementList(statements, rangeStartTokIdx: 0, rangeEndTokIdx: ctx.Stream.Count, isBatchLevel: true);
        return doc;
    }

    internal Doc FormatStatementList(
        IList<TSqlStatement> statements,
        int rangeStartTokIdx,
        int rangeEndTokIdx,
        bool isBatchLevel)
    {
        var parts = new List<Doc>();
        var cursorTok = rangeStartTokIdx;

        // Precompute original semicolon presence and desired semicolon placement for every statement boundary.
        var count = statements.Count;
        var origTrailingSemi = new bool[count];
        var origLeadingSemiBeforeWith = new bool[count];
        var emitTrailingSemi = new bool[count];
        var emitLeadingSemiWith = new bool[count];

        for (var i = 0; i < count; i++)
        {
            var stmt = statements[i];
            var prevEnd = i == 0 ? rangeStartTokIdx - 1 : statements[i - 1].LastTokenIndex;
            var nextStart = i + 1 < count ? statements[i + 1].FirstTokenIndex : rangeEndTokIdx;

            origTrailingSemi[i] = HasTrailingSemicolon(stmt, nextStart);
            origLeadingSemiBeforeWith[i] = HasWithCte(stmt) && HasLeadingSemicolonBeforeStmt(prevEnd, stmt.FirstTokenIndex, i > 0 && origTrailingSemi[i - 1]);
        }

        PlanSemicolons(statements, origTrailingSemi, origLeadingSemiBeforeWith, emitTrailingSemi, emitLeadingSemiWith);

        for (var i = 0; i < count; i++)
        {
            ctx.CancellationToken.ThrowIfCancellationRequested();
            var stmt = statements[i];

            var leadingComments = ctx.Stream.TakeCommentsInRange(cursorTok, stmt.FirstTokenIndex);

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

            var nextStmt = i + 1 < count ? statements[i + 1] : null;
            var nextStart = nextStmt?.FirstTokenIndex ?? rangeEndTokIdx;
            var nextIsThrow = nextStmt is ThrowStatement;

            var stmtDoc = FormatSingleStatement(
                stmt,
                leadingSemicolonWith: emitLeadingSemiWith[i],
                appendSemicolon: emitTrailingSemi[i],
                followedByThrow: nextIsThrow);

            // Consume any comments inside statement that weren't explicitly attached
            var strayInside = ctx.Stream.TakeCommentsInRange(stmt.FirstTokenIndex, stmt.LastTokenIndex + 1);
            if (strayInside.Count > 0)
            {
                var strayDocs = new List<Doc> { stmtDoc };
                foreach (var sc in strayInside)
                {
                    strayDocs.Add(Doc.LineSuffix(sc.FormattedText, ctx.Options.TrailCommentGap, sc.IsLineComment));
                }
                stmtDoc = Doc.Concat(strayDocs);
            }

            // Trailing line comment on same line as statement end (after optional semicolon)
            var trailingCheckStart = stmt.LastTokenIndex;
            var semiAfter = FindTrailingSemicolonTokenIndex(stmt, nextStart);
            if (semiAfter > trailingCheckStart) trailingCheckStart = semiAfter;
            var trail = ctx.Stream.TryTakeTrailingLineComment(trailingCheckStart, nextStart);
            if (trail is not null)
            {
                stmtDoc = Doc.Concat(stmtDoc, Doc.LineSuffix(trail.FormattedText, ctx.Options.TrailCommentGap, trail.IsLineComment));
            }

            parts.Add(stmtDoc);
            cursorTok = Math.Max(stmt.LastTokenIndex + 1, semiAfter >= 0 ? semiAfter + 1 : stmt.LastTokenIndex + 1);
        }

        // Emit any trailing comments at end of batch/block
        var trailingComments = ctx.Stream.TakeCommentsInRange(cursorTok, rangeEndTokIdx);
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
                parts.Add(c.IsSentinel ? Doc.Verbatim(c.FormattedText) : Doc.Text(c.FormattedText, c.IsLineComment));
            }
        }

        return Doc.Concat(parts);
    }

    private void PlanSemicolons(
        IList<TSqlStatement> statements,
        bool[] origTrailing,
        bool[] origLeadingWith,
        bool[] emitTrailing,
        bool[] emitLeadingWith)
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
            var canTerminate = CanHaveTrailingSemicolon(stmt, next);
            var requiredAfter = IsSemicolonRequiredAfter(stmt, next);

            if (!canTerminate)
            {
                emitTrailing[i] = false;
                continue;
            }

            emitTrailing[i] = semiMode switch
            {
                "always" => true,
                "onlyWhereRequired" => requiredAfter,
                _ => origTrailing[i] || (requiredAfter && !origLeadingWith[Math.Min(i + 1, n - 1)])
            };
        }

        // Apply `semicolonWith` rules (never emitting `;;WITH`!).
        for (var i = 0; i < n; i++)
        {
            if (!HasWithCte(statements[i])) continue;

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
                if (hasPrev && !emitTrailing[i - 1] && CanHaveTrailingSemicolon(statements[i - 1], statements[i]))
                {
                    // Yield where required: previous statement MUST be terminated before WITH!
                    emitTrailing[i - 1] = true;
                }
            }
            else // onlyWhenPreviousUnterminated
            {
                if (hasPrev)
                {
                    if (emitTrailing[i - 1])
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

        // Reconcile exact original vs emitted semicolon token counts per boundary so DeclaredTokenEdits are 100% exact!
        var origCount = 0;
        var emitCount = 0;
        for (var i = 0; i < n; i++)
        {
            if (origTrailing[i]) origCount++;
            if (origLeadingWith[i]) origCount++;
            if (emitTrailing[i]) emitCount++;
            if (emitLeadingWith[i]) emitCount++;
        }

        // Also count any standalone extra `;` tokens in the batch (e.g. `;;WITH` in input)
        if (emitCount > origCount)
        {
            for (var k = 0; k < emitCount - origCount; k++)
                ctx.DeclaredEdits.Add(new DeclaredTokenEdit("normalize", semiMode == "preserve" ? "semicolonWith" : "semicolons", null, ";"));
        }
        else if (origCount > emitCount)
        {
            for (var k = 0; k < origCount - emitCount; k++)
                ctx.DeclaredEdits.Add(new DeclaredTokenEdit("normalize", semiMode == "preserve" ? "semicolonWith" : "semicolons", ";", null));
        }
    }

    private bool CanHaveTrailingSemicolon(TSqlStatement stmt, TSqlStatement? next) => stmt switch
    {
        LabelStatement => false,
        TryCatchStatement => false,
        BeginEndBlockStatement => IsSemicolonRequiredAfter(stmt, next) || HasOwnEndingSemicolon(stmt),
        IfStatement ifStmt => IsSemicolonRequiredAfter(stmt, next) && FinalControlFlowBranchEndsWithBlock(ifStmt),
        WhileStatement whileStmt => IsSemicolonRequiredAfter(stmt, next) && FinalControlFlowBranchEndsWithBlock(whileStmt),
        CreateProcedureStatement or AlterProcedureStatement or CreateOrAlterProcedureStatement => false,
        CreateViewStatement or AlterViewStatement or CreateOrAlterViewStatement => false,
        CreateFunctionStatement or AlterFunctionStatement or CreateOrAlterFunctionStatement => false,
        CreateTriggerStatement or AlterTriggerStatement or CreateOrAlterTriggerStatement => false,
        _ => true
    };

    private bool FinalControlFlowBranchEndsWithBlock(TSqlStatement stmt)
    {
        var forceOn = ctx.Classes.Rewrite && ctx.IsRuleEnabled("forceBeginEnd") && ctx.Options.ForceBeginEnd == "on";
        var forceRemove = ctx.Classes.Rewrite && ctx.IsRuleEnabled("forceBeginEnd") && ctx.Options.ForceBeginEnd == "removeRedundant";
        var branch = stmt switch
        {
            IfStatement ifs => ifs.ElseStatement ?? ifs.ThenStatement,
            WhileStatement ws => ws.Statement,
            _ => stmt
        };
        while (branch is IfStatement nestedIf)
            branch = nestedIf.ElseStatement ?? nestedIf.ThenStatement;
        if (forceOn) return true;
        if (forceRemove && branch is BeginEndBlockStatement b && b.StatementList?.Statements.Count == 1) return false;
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

    private bool HasTrailingSemicolon(TSqlStatement stmt, int nextStmtStart)
    {
        // For IF / WHILE whose final branch is NOT an existing BEGIN...END block, any trailing `;`
        // at `stmt.LastTokenIndex` belongs to the inner statement (which plans its own semicolons).
        if (stmt is IfStatement or WhileStatement)
        {
            var leaf = stmt is IfStatement ifs ? (ifs.ElseStatement ?? ifs.ThenStatement) : ((WhileStatement)stmt).Statement;
            while (leaf is IfStatement nestedIf) leaf = nestedIf.ElseStatement ?? nestedIf.ThenStatement;
            if (leaf is not BeginEndBlockStatement) return false;
        }
        if (stmt.LastTokenIndex >= 0 && stmt.LastTokenIndex < ctx.Stream.Count
            && ctx.Stream[stmt.LastTokenIndex].TokenType == TSqlTokenType.Semicolon)
        {
            return true;
        }
        return FindTrailingSemicolonTokenIndex(stmt, nextStmtStart) >= 0;
    }

    private int FindTrailingSemicolonTokenIndex(TSqlStatement stmt, int nextStmtStart)
    {
        if (stmt.LastTokenIndex < 0) return -1;
        if (stmt.LastTokenIndex < ctx.Stream.Count && ctx.Stream[stmt.LastTokenIndex].TokenType == TSqlTokenType.Semicolon)
            return stmt.LastTokenIndex;

        var nextCode = ctx.Stream.FindNextCodeToken(stmt.LastTokenIndex + 1, nextStmtStart);
        if (nextCode >= 0 && ctx.Stream[nextCode].TokenType == TSqlTokenType.Semicolon)
        {
            // If it sits on the same line as the next `WITH`, treat it as leading `;WITH` instead of previous trailing `;`
            if (nextStmtStart < ctx.Stream.Count && ctx.Stream[nextStmtStart].TokenType == TSqlTokenType.With
                && !ctx.Stream.HasNewlineBetween(nextCode, nextStmtStart)
                && ctx.Stream.HasNewlineBetween(stmt.LastTokenIndex, nextCode))
            {
                return -1;
            }
            return nextCode;
        }
        return -1;
    }

    private bool HasLeadingSemicolonBeforeStmt(int prevStmtEnd, int stmtStart, bool prevClaimedTrailing)
    {
        var lo = Math.Max(0, prevStmtEnd + 1);
        var semis = 0;
        for (var i = lo; i < stmtStart && i < ctx.Stream.Count; i++)
        {
            if (ctx.Stream[i].TokenType == TSqlTokenType.Semicolon) semis++;
        }
        if (semis == 0) return false;
        if (prevClaimedTrailing)
        {
            // Check if prev's trailing semicolon was inside prevStmtEnd itself or between prevStmtEnd and stmtStart
            var prevEndedWithSemi = prevStmtEnd >= 0 && prevStmtEnd < ctx.Stream.Count && ctx.Stream[prevStmtEnd].TokenType == TSqlTokenType.Semicolon;
            return prevEndedWithSemi ? semis >= 1 : semis >= 2;
        }
        return true;
    }

    internal Doc FormatSingleStatement(
        TSqlStatement stmt,
        bool leadingSemicolonWith,
        bool appendSemicolon,
        bool followedByThrow)
    {
        ctx.CancellationToken.ThrowIfCancellationRequested();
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
            IfStatement ifStmt => dmlDdl.FormatIfStatement(ifStmt, appendSemicolon, followedByThrow),
            WhileStatement whileStmt => dmlDdl.FormatWhileStatement(whileStmt, appendSemicolon, followedByThrow),
            BeginEndBlockStatement block => dmlDdl.FormatBeginEndBlock(block, appendSemicolon),
            TryCatchStatement tryCatch => dmlDdl.FormatTryCatchStatement(tryCatch),
            BeginTransactionStatement beginTran => dmlDdl.FormatTransactionStatement(beginTran, "BEGIN"),
            CommitTransactionStatement commitTran => dmlDdl.FormatTransactionStatement(commitTran, "COMMIT"),
            RollbackTransactionStatement rollbackTran => dmlDdl.FormatTransactionStatement(rollbackTran, "ROLLBACK"),
            ExecuteStatement execStmt => dmlDdl.FormatExecuteStatement(execStmt),
            CreateTableStatement createTbl => dmlDdl.FormatCreateTableStatement(createTbl),
            ProcedureStatementBody proc => dmlDdl.FormatProcedureStatement(proc),
            ThrowStatement throwStmt => dmlDdl.FormatThrowStatement(throwStmt),
            ReturnStatement retStmt => dmlDdl.FormatReturnStatement(retStmt),
            PrintStatement printStmt => dmlDdl.FormatPrintStatement(printStmt),
            UseStatement useStmt => dmlDdl.FormatUseStatement(useStmt),
            _ => FormatFallbackStatement(stmt)
        };

        var handledSemiInternally = stmt is IfStatement or WhileStatement or BeginEndBlockStatement;
        if (appendSemicolon && !handledSemiInternally)
            return Doc.Concat(body, Doc.Text(";"));

        return body;
    }

    private Doc FormatFallbackStatement(TSqlStatement stmt)
    {
        var endIdx = stmt.LastTokenIndex;
        if (endIdx >= stmt.FirstTokenIndex && ctx.Stream[endIdx].TokenType == TSqlTokenType.Semicolon)
            endIdx--;
        return ctx.EmitTokenRangePreserving(stmt.FirstTokenIndex, endIdx, preserveOriginalLineBreaks: true);
    }

    // ── WITH CTE + SELECT ──

    internal Doc FormatWithClause(
        WithCtesAndXmlNamespaces withClause,
        bool leadingSemicolon,
        out Dictionary<string, IReadOnlyList<string>> cteColumnMap)
    {
        cteColumnMap = ctx.Scope.BuildCteColumnMap(withClause, outerScope: null);
        var parts = new List<Doc>();
        var withKw = (leadingSemicolon ? ";" : "") + ctx.Kw(TSqlTokenType.With, withClause.FirstTokenIndex, withClause.LastTokenIndex, "WITH");

        var ctes = withClause.CommonTableExpressions;
        for (var i = 0; i < ctes.Count; i++)
        {
            var cte = ctes[i];
            var isFirst = i == 0;
            var cteName = ctx.Identifiers.FormatIdentifier(cte.ExpressionName, TsqlIdentifierRole.CteDefinition);

            var headerParts = new List<Doc>();
            if (isFirst)
            {
                headerParts.Add(Doc.Text(withKw + " "));
            }
            else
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

            parts.Add(Doc.Concat(headerParts));

            var cteQueryDoc = FormatQueryExpression(cte.QueryExpression, outerScope: null, isCteOrSubquery: true, cteColumns: cteColumnMap);
            var cteBody = ctx.Options.IndentBlocks
                ? Doc.Indent(Doc.Concat(Doc.HardLine, cteQueryDoc))
                : Doc.Concat(Doc.HardLine, cteQueryDoc);

            parts.Add(cteBody);
            parts.Add(Doc.HardLine);
            parts.Add(Doc.Text(i < ctes.Count - 1 ? ")," : ")"));
        }

        return Doc.Concat(parts);
    }

    private Doc FormatSelectStatement(SelectStatement sel, bool leadingSemicolonWith)
    {
        var parts = new List<Doc>();
        Dictionary<string, IReadOnlyList<string>>? cteColumns = null;

        if (sel.WithCtesAndXmlNamespaces is not null)
        {
            parts.Add(FormatWithClause(sel.WithCtesAndXmlNamespaces, leadingSemicolonWith, out cteColumns));
            parts.Add(Doc.HardLine);
        }

        parts.Add(FormatQueryExpression(sel.QueryExpression, outerScope: null, isCteOrSubquery: false, cteColumns, intoTarget: sel.Into));

        if (sel.OptimizerHints is { Count: > 0 })
        {
            parts.Add(FormatOptionClause(sel.OptimizerHints));
        }

        return Doc.Concat(parts);
    }

    public Doc FormatQueryExpression(
        QueryExpression query,
        TsqlQueryScope? outerScope,
        bool isCteOrSubquery,
        IReadOnlyDictionary<string, IReadOnlyList<string>>? cteColumns,
        SchemaObjectName? intoTarget = null)
    {
        ctx.CancellationToken.ThrowIfCancellationRequested();

        if (query is QueryParenthesisExpression paren)
        {
            var inner = FormatQueryExpression(paren.QueryExpression, outerScope, isCteOrSubquery: true, cteColumns, intoTarget);
            var parts = new List<Doc>
            {
                Doc.Text("("),
                Doc.Indent(Doc.Concat(Doc.HardLine, inner)),
                Doc.HardLine,
                Doc.Text(")")
            };
            AppendQueryTrailingClauses(parts, paren.OrderByClause, paren.OffsetClause, paren.ForClause, outerScope);
            return Doc.Concat(parts);
        }

        if (query is BinaryQueryExpression bin)
        {
            var left = FormatQueryExpression(bin.FirstQueryExpression, outerScope, isCteOrSubquery, cteColumns, intoTarget);
            var right = FormatQueryExpression(bin.SecondQueryExpression, outerScope, isCteOrSubquery, cteColumns);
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
            var blanks = Math.Min(ctx.Options.SetOpBlankLines, ctx.Options.MaxBlankLines);
            var sep = blanks > 0 ? Doc.BlankLines(blanks) : Doc.HardLine;
            var parts = new List<Doc>
            {
                left,
                sep,
                Doc.Text(opKw),
                sep,
                right
            };
            AppendQueryTrailingClauses(parts, bin.OrderByClause, bin.OffsetClause, bin.ForClause, outerScope);
            return Doc.Concat(parts);
        }

        if (query is QuerySpecification spec)
        {
            return FormatQuerySpecification(spec, outerScope, isCteOrSubquery, cteColumns, intoTarget);
        }

        return ctx.EmitFragmentTokensPreserving(query);
    }

    private Doc FormatQuerySpecification(
        QuerySpecification spec,
        TsqlQueryScope? outerScope,
        bool isCteOrSubquery,
        IReadOnlyDictionary<string, IReadOnlyList<string>>? cteColumns,
        SchemaObjectName? intoTarget = null)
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

        var selectItemsDoc = FormatSelectElements(spec, scope, colLayout, out var selectIsSingleLine);

        if (ctx.IsRiver)
        {
            return FormatQuerySpecificationRiver(spec, scope, selectHeaderKw, selectItemsDoc, intoTarget);
        }

        // Left-aligned (or preserve) standard layout
        var parts = new List<Doc>();

        // SELECT header + items
        if (breakAfterDistinctTop || ctx.Options.NlAfterSelect || (!selectIsSingleLine && ctx.Options.SelectFirstColAlign == "indent"))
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

        if (intoTarget is not null)
        {
            var intoKw = ctx.Kw(TSqlTokenType.Into, spec.FirstTokenIndex, intoTarget.FirstTokenIndex, "INTO");
            parts.Add(Doc.HardLine);
            parts.Add(Doc.Text($"{intoKw} {FormatSchemaObjectName(intoTarget, isDdl: false, scope: null)}"));
        }

        // FROM & JOINs
        if (spec.FromClause is not null)
        {
            parts.Add(Doc.HardLine);
            parts.Add(FormatFromClause(spec.FromClause, scope));
        }

        // WHERE
        if (spec.WhereClause is not null)
        {
            parts.Add(Doc.HardLine);
            parts.Add(FormatWhereClause(spec.WhereClause, scope, isSelectStatement: true));
        }

        // GROUP BY
        if (spec.GroupByClause is not null)
        {
            parts.Add(Doc.HardLine);
            parts.Add(FormatGroupByClause(spec.GroupByClause, scope));
        }

        // HAVING
        if (spec.HavingClause is not null)
        {
            parts.Add(Doc.HardLine);
            parts.Add(FormatHavingClause(spec.HavingClause, scope));
        }

        // WINDOW
        if (spec.WindowClause is not null)
        {
            parts.Add(Doc.HardLine);
            parts.Add(FormatWindowClause(spec.WindowClause, scope));
        }

        // ORDER BY, OFFSET/FETCH, FOR XML/JSON
        AppendQueryTrailingClauses(parts, spec.OrderByClause, spec.OffsetClause, spec.ForClause, scope);

        return Doc.Concat(parts);
    }

    private Doc FormatQuerySpecificationRiver(
        QuerySpecification spec,
        TsqlQueryScope scope,
        string selectHeaderKw,
        Doc selectItemsDoc,
        SchemaObjectName? intoTarget = null)
    {
        var entries = new List<RiverEntry>
        {
            new(selectHeaderKw, selectItemsDoc)
        };

        if (intoTarget is not null)
        {
            var intoKw = ctx.Kw(TSqlTokenType.Into, spec.FirstTokenIndex, intoTarget.FirstTokenIndex, "INTO");
            entries.Add(new RiverEntry(intoKw, Doc.Text(FormatSchemaObjectName(intoTarget, isDdl: false, scope: null))));
        }

        if (spec.FromClause is not null)
        {
            AppendFromClauseRiverEntries(entries, spec.FromClause, scope);
        }

        if (spec.WhereClause is not null)
        {
            AppendPredicateRiverEntries(entries, spec.WhereClause, "WHERE", spec.WhereClause.SearchCondition, scope, isWhere: true, isSelect: true);
        }

        if (spec.GroupByClause is not null)
        {
            var gbKw = $"{ctx.Kw(TSqlTokenType.Group, spec.GroupByClause.FirstTokenIndex, spec.GroupByClause.LastTokenIndex, "GROUP")} {ctx.Kw(TSqlTokenType.By, spec.GroupByClause.FirstTokenIndex, spec.GroupByClause.LastTokenIndex, "BY")}";
            entries.Add(new RiverEntry(gbKw, FormatGroupByItems(spec.GroupByClause, scope)));
        }

        if (spec.HavingClause is not null)
        {
            AppendPredicateRiverEntries(entries, spec.HavingClause, "HAVING", spec.HavingClause.SearchCondition, scope, isWhere: false, isSelect: true);
        }

        if (spec.OrderByClause is not null)
        {
            var obKw = $"{ctx.Kw(TSqlTokenType.Order, spec.OrderByClause.FirstTokenIndex, spec.OrderByClause.LastTokenIndex, "ORDER")} {ctx.Kw(TSqlTokenType.By, spec.OrderByClause.FirstTokenIndex, spec.OrderByClause.LastTokenIndex, "BY")}";
            entries.Add(new RiverEntry(obKw, FormatOrderByItems(spec.OrderByClause, scope)));
        }

        if (spec.OffsetClause is not null)
        {
            entries.Add(new RiverEntry(ctx.KwAt(spec.OffsetClause.FirstTokenIndex, "OFFSET"), FormatOffsetBody(spec.OffsetClause, scope)));
        }

        if (spec.ForClause is not null)
        {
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
        if (ctx.Options.ShortStatementInline == "preserve")
        {
            // Only keep inline under `preserve` when the source query itself was single-line AND no list forces a break
            if (ctx.Stream.HasNewlineBetween(spec.FirstTokenIndex, spec.LastTokenIndex)) return false;
            return spec.SelectElements.Count <= 2 && spec.FromClause is null;
        }
        return true; // inlineIfFits
    }

    private Doc? TryFormatShortSelectInline(QuerySpecification spec, TsqlQueryScope scope, string selectHeaderKw)
    {
        if (spec.WhereClause is not null)
        {
            var plan = ctx.Scope.PlanWhereAnchor(spec.WhereClause.SearchCondition, isSelectStatement: true);
            if (plan.Action != TsqlAnchorAction.None) return null;
        }

        // Don't inline if colLayout == "alwaysBreak" and there are multiple columns
        if (spec.SelectElements.Count > 1 && ctx.Options.ColLayout == "alwaysBreak" && ctx.Options.ShortStatementInline != "inlineIfFits")
            return null;

        var parts = new List<Doc> { Doc.Text(selectHeaderKw + " ") };
        var comma = ctx.InlineCommaSeparator();
        for (var i = 0; i < spec.SelectElements.Count; i++)
        {
            if (i > 0) parts.Add(Doc.Text(comma));
            var itemDoc = FormatSelectElement(spec.SelectElements[i], scope, out _, out _, out _);
            if (itemDoc.HasForcedBreak) return null;
            parts.Add(itemDoc);
        }

        if (spec.FromClause is not null)
        {
            parts.Add(Doc.Text(" " + ctx.KwAt(spec.FromClause.FirstTokenIndex, "FROM") + " "));
            var tblDoc = FormatTableReference(spec.FromClause.TableReferences[0], scope);
            if (tblDoc.HasForcedBreak) return null;
            parts.Add(tblDoc);
        }

        if (spec.WhereClause is not null)
        {
            parts.Add(Doc.Text(" " + ctx.KwAt(spec.WhereClause.FirstTokenIndex, "WHERE") + " "));
            var predDoc = expr.FormatBoolean(spec.WhereClause.SearchCondition, scope, allowMultiline: false);
            if (predDoc.HasForcedBreak) return null;
            parts.Add(predDoc);
        }

        var candidate = Doc.Concat(parts);
        var flat = ctx.PrintInline(candidate);
        if (flat.Contains('\n')) return null;

        var limit = ctx.Options.ShortStatementInline == "inlineIfFits"
            ? Math.Min(ctx.Options.ShortStatementMaxChars, ctx.PrintConfig.MaxLineWidth > 0 ? ctx.PrintConfig.MaxLineWidth : ctx.Options.ShortStatementMaxChars)
            : (ctx.PrintConfig.MaxLineWidth > 0 ? ctx.PrintConfig.MaxLineWidth : 100);

        return flat.Length <= limit ? candidate : null;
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
            if (top.Expression is ParenthesisExpression)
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
        out bool isSingleLine)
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
            var commaAfter = ctx.Stream.FindTokenIndex(TSqlTokenType.Comma, el.LastTokenIndex + 1, nextBound - 1);
            var trailStart = commaAfter >= 0 && !ctx.Stream.HasNewlineBetween(el.LastTokenIndex, commaAfter) ? commaAfter : el.LastTokenIndex;
            var trail = ctx.Stream.TryTakeTrailingLineComment(trailStart, nextBound);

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
                    alignableRows.Add(new AlignDataRow(leftCell, "", "", trail?.FormattedText, ctx.Options.TrailCommentGap));
                }
            }
        }

        // Use AlignTable when `alignAs` or `alignEquals` is active and columns break across lines
        var willBreak = colLayout == "alwaysBreak"
            || (colLayout == "breakOverN" && items.Count > ctx.Options.ColBreakOverN)
            || items.Any(it => it.HasBlankLineBefore || it.TrailingComment is { IsLineComment: true } || (it.LeadingComments is { Count: > 0 }));

        if (willBreak && items.Count > 1 && ((canAlignAs && anyAsRow) || (canAlignEq && anyEqRow)))
        {
            isSingleLine = false;
            return Doc.AlignTable(alignableRows);
        }

        if (willBreak && items.Count > 1 && ctx.Options.AlignTrailComments && items.Count(it => it.TrailingComment is not null) >= 2
            && items.All(it => !it.Content.HasForcedBreak))
        {
            var commaPos = ctx.ResolveCommaPos("select");
            var trailRows = new List<AlignRow>(items.Count);
            for (var i = 0; i < items.Count; i++)
            {
                var it = items[i];
                if (it.HasBlankLineBefore) trailRows.Add(new AlignBreakRow(IsBlankLine: true));
                if (it.LeadingComments is { Count: > 0 })
                    foreach (var lc in it.LeadingComments) trailRows.Add(new AlignBreakRow(IsBlankLine: false, CommentText: lc.FormattedText));
                var flat = ctx.PrintInline(it.Content);
                if (commaPos == "leading" && i > 0) flat = (ctx.Options.CommaSpacing == "none" ? "," : ", ") + flat;
                if (commaPos != "leading" && i < items.Count - 1) flat += ",";
                trailRows.Add(new AlignDataRow(flat, "", it.TrailingComment?.FormattedText ?? ""));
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
                var parts = new List<Doc>();
                for (var i = 0; i < q.Identifiers.Count; i++)
                {
                    if (i > 0) parts.Add(Doc.Text("."));
                    parts.Add(Doc.Text(ctx.Identifiers.FormatIdentifier(q.Identifiers[i], i == q.Identifiers.Count - 1 ? TsqlIdentifierRole.Alias : TsqlIdentifierRole.Table)));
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
            var varName = ctx.Casing.Variable(setVar.Variable.Name);
            var op = FormatAssignmentKind(setVar.AssignmentKind);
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
            var exprDoc = expr.FormatScalar(scalar.Expression, scope);
            if (scalar.ColumnName is null) return exprDoc;

            var isOriginallyEqualsLeft = scalar.ColumnName.FirstTokenIndex < scalar.Expression.FirstTokenIndex;
            var aliasText = FormatColumnAliasIdentifier(scalar.ColumnName);
            var style = ctx.Classes.Normalize && ctx.IsRuleEnabled("colAliasStyle") ? ctx.Options.ColAliasStyle : "preserve";
            var wantEqualsLeft = style == "equalsLeft" || (style == "preserve" && isOriginallyEqualsLeft);

            if (wantEqualsLeft)
            {
                var exprFlat = ctx.PrintInline(exprDoc);
                var result = Doc.Concat(Doc.Text(aliasText), ctx.FormatBinaryOp("=", "assignment", rightStartsWithUnaryMinus: false), exprDoc);
                if (!isOriginallyEqualsLeft)
                {
                    var origSpan = ctx.Stream.GetRawSlice(scalar.FirstTokenIndex, scalar.LastTokenIndex);
                    var newSpan = ctx.PrintInline(result);
                    ctx.DeclaredEdits.Add(new DeclaredTokenEdit("normalize", "colAliasStyle", origSpan, newSpan));
                }
                if (!exprFlat.Contains('\n'))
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
            Doc rightResult;
            if (emitAs)
            {
                rightResult = Doc.Concat(exprDoc, Doc.Text($" {asKw} {aliasText}"));
                var exprFlat = ctx.PrintInline(exprDoc);
                if (!exprFlat.Contains('\n'))
                {
                    alignLeft = exprFlat;
                    alignSep = asKw;
                    alignRight = aliasText;
                }
            }
            else
            {
                rightResult = Doc.Concat(exprDoc, Doc.Text($" {aliasText}"));
            }

            if (isOriginallyEqualsLeft)
            {
                var origSpan = ctx.Stream.GetRawSlice(scalar.FirstTokenIndex, scalar.LastTokenIndex);
                var newSpan = ctx.PrintInline(rightResult);
                ctx.DeclaredEdits.Add(new DeclaredTokenEdit("normalize", "colAliasStyle", origSpan, newSpan));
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

    internal Doc FormatFromClause(FromClause from, TsqlQueryScope scope)
    {
        var fromKw = ctx.KwAt(from.FirstTokenIndex, "FROM");
        var parts = new List<Doc> { Doc.Text(fromKw + " ") };

        for (var i = 0; i < from.TableReferences.Count; i++)
        {
            if (i > 0) parts.Add(Doc.Text(ctx.InlineCommaSeparator()));
            parts.Add(FormatTableReference(from.TableReferences[i], scope));
        }

        return Doc.Concat(parts);
    }

    internal void AppendFromClauseRiverEntries(List<RiverEntry> entries, FromClause from, TsqlQueryScope scope)
    {
        var joinSteps = new List<(string Keyword, Doc Body, bool IsJoin)>();
        var first = from.TableReferences[0];
        CollectRiverTableSteps(first, scope, joinSteps, isFirstInFrom: true);

        if (from.TableReferences.Count > 1)
        {
            var commaTables = new List<Doc> { joinSteps[0].Body };
            for (var i = 1; i < from.TableReferences.Count; i++)
            {
                commaTables.Add(Doc.Text(","));
                commaTables.Add(Doc.HardLine);
                commaTables.Add(FormatTableReference(from.TableReferences[i], scope));
            }
            joinSteps[0] = (joinSteps[0].Keyword, Doc.Concat(commaTables), false);
        }

        foreach (var (kw, body, isJoin) in joinSteps)
            entries.Add(new RiverEntry(kw, body, IsJoin: isJoin));
    }

    private void CollectRiverTableSteps(
        TableReference tr,
        TsqlQueryScope scope,
        List<(string Keyword, Doc Body, bool IsJoin)> steps,
        bool isFirstInFrom)
    {
        if (tr is QualifiedJoin qj)
        {
            CollectRiverTableSteps(qj.FirstTableReference, scope, steps, isFirstInFrom);
            var joinKw = FormatQualifiedJoinKeyword(qj);
            var rhsTable = FormatTableReference(qj.SecondTableReference, scope);
            var onDoc = FormatJoinOnClauseRiver(qj, scope, out var separateOnEntry);
            if (separateOnEntry is not null)
            {
                steps.Add((joinKw, rhsTable, IsJoin: true));
                steps.Add((ctx.Casing.Keyword("ON"), separateOnEntry, IsJoin: true));
            }
            else
            {
                steps.Add((joinKw, Doc.Concat(rhsTable, onDoc), IsJoin: true));
            }
            return;
        }

        if (tr is UnqualifiedJoin uj)
        {
            CollectRiverTableSteps(uj.FirstTableReference, scope, steps, isFirstInFrom);
            var kw = FormatUnqualifiedJoinKeyword(uj);
            steps.Add((kw, FormatTableReference(uj.SecondTableReference, scope), IsJoin: true));
            return;
        }

        steps.Add((ctx.Casing.Keyword("FROM"), FormatTableReference(tr, scope), IsJoin: false));
    }

    internal Doc FormatTableReference(TableReference tr, TsqlQueryScope scope)
    {
        return tr switch
        {
            NamedTableReference named => FormatNamedTableReference(named, scope),
            QualifiedJoin qj => FormatQualifiedJoin(qj, scope),
            UnqualifiedJoin uj => FormatUnqualifiedJoin(uj, scope),
            QueryDerivedTable derived => FormatDerivedTable(derived, scope),
            VariableTableReference varTbl => FormatVariableTableRef(varTbl),
            PivotedTableReference pivot => FormatPivotedTable(pivot, scope),
            UnpivotedTableReference unpivot => FormatUnpivotedTable(unpivot, scope),
            OpenJsonTableReference openJson => FormatOpenJsonTable(openJson, scope),
            SchemaObjectFunctionTableReference tvf => FormatSchemaObjectFunctionTable(tvf, scope),
            JoinParenthesisTableReference jpt => Doc.Concat(Doc.Text("("), FormatTableReference(jpt.Join, scope), Doc.Text(")")),
            _ => ctx.EmitFragmentTokensPreserving(tr, preserveOriginalLineBreaks: false)
        };
    }

    internal Doc FormatNamedTableReference(NamedTableReference named, TsqlQueryScope scope)
    {
        var parts = new List<Doc>();
        parts.Add(Doc.Text(FormatSchemaObjectName(named.SchemaObject, isDdl: false, scope, named)));

        // Alias (explicit or auto-generated)
        if (named.Alias is not null)
        {
            parts.Add(Doc.Text(FormatTableAlias(named.Alias, named.SchemaObject.LastTokenIndex, named.Alias.FirstTokenIndex)));
        }
        else if (scope.GeneratedAliasesByNode.TryGetValue(named, out var genAlias))
        {
            var aliasRendered = ctx.Identifiers.FormatInsertedIdentifier(genAlias, TsqlIdentifierRole.Alias);
            var useAs = ctx.Options.TableAliasAs == "always";
            var inserted = useAs ? $"{ctx.Casing.AsKeyword("AS", isInserted: true)} {aliasRendered}" : aliasRendered;
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", "autoGenAliases", null, inserted));
            parts.Add(Doc.Text(" " + inserted));
        }

        // Table hints (`nolockWith`: multi-hint safe, never `WITH WITH`)
        if (named.TableHints is { Count: > 0 })
        {
            parts.Add(FormatTableHints(named));
        }

        return Doc.Concat(parts);
    }

    private Doc FormatTableHints(NamedTableReference named)
    {
        var firstHintTok = named.TableHints[0].FirstTokenIndex;
        var searchFrom = named.Alias?.LastTokenIndex ?? named.SchemaObject.LastTokenIndex;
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
            var raw = ctx.Stream.GetRawSlice(h.FirstTokenIndex, h.LastTokenIndex).Trim();
            hintSb.Append(ctx.Casing.Keyword(raw));
        }

        var prefix = wantWith ? $" {withKw}{ctx.KwBeforeParenGap(withIdx, openParenIdx)}" : " ";
        return Doc.Text($"{prefix}({hintSb})");
    }

    private static readonly HashSet<string> LegacyTableHintNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "NOLOCK", "READUNCOMMITTED", "READCOMMITTED", "READCOMMITTEDLOCK", "REPEATABLEREAD",
        "SERIALIZABLE", "UPDLOCK", "XLOCK", "HOLDLOCK", "TABLOCK", "TABLOCKX", "PAGLOCK",
        "ROWLOCK", "READPAST", "NOWAIT", "FORCESEEK", "FORCESCAN", "SNAPSHOT", "NOEXPAND",
        "FASTFIRSTROW", "KEEPIDENTITY", "KEEPDEFAULTS", "IGNORE_CONSTRAINTS", "IGNORE_TRIGGERS"
    };

    private Doc FormatSchemaObjectFunctionTable(SchemaObjectFunctionTableReference tvf, TsqlQueryScope scope)
    {
        // Legacy T-SQL `FROM dbo.Orders (NOLOCK, READPAST)` without an alias parses in ScriptDom as a TVF call.
        // Detect when every parameter is a known table hint and apply `nolockWith: addWith` cleanly!
        var isLegacyHints = tvf.Parameters.Count > 0
            && tvf.Parameters.All(p => p is ColumnReferenceExpression { MultiPartIdentifier.Identifiers.Count: 1 } col
                && LegacyTableHintNames.Contains(col.MultiPartIdentifier.Identifiers[0].Value));

        if (isLegacyHints)
        {
            var tblName = FormatSchemaObjectName(tvf.SchemaObject, isDdl: false, scope);
            var comma = ctx.InlineCommaSeparator();
            var hintTexts = tvf.Parameters.Select(p =>
                ctx.Casing.Keyword(((ColumnReferenceExpression)p).MultiPartIdentifier.Identifiers[0].Value)).ToList();

            var aliasPart = tvf.Alias is not null
                ? FormatTableAlias(tvf.Alias, tvf.LastTokenIndex - 1, tvf.Alias.FirstTokenIndex)
                : "";

            if (ctx.Classes.Normalize && ctx.IsRuleEnabled("nolockWith") && ctx.Options.NolockWith == "addWith")
            {
                var withKw = ctx.Casing.Keyword("WITH", isInserted: true);
                ctx.DeclaredEdits.Add(new DeclaredTokenEdit("normalize", "nolockWith", null, withKw));
                return Doc.Text($"{tblName}{aliasPart} {withKw}{ctx.KwBeforeParenGap()}({string.Join(comma, hintTexts)})");
            }
            return Doc.Text($"{tblName}{aliasPart} ({string.Join(comma, hintTexts)})");
        }

        return ctx.EmitFragmentTokensPreserving(tvf, preserveOriginalLineBreaks: false);
    }

    private string FormatTableAlias(Identifier alias, int tableLastTokIdx, int aliasFirstTokIdx)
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

    private Doc FormatQualifiedJoin(QualifiedJoin qj, TsqlQueryScope scope)
    {
        var left = FormatTableReference(qj.FirstTableReference, scope);
        var joinKw = FormatQualifiedJoinKeyword(qj);
        var right = FormatTableReference(qj.SecondTableReference, scope);
        var onClause = FormatJoinOnClause(qj, scope);

        var joinLine = Doc.Concat(Doc.Text(joinKw + " "), right, onClause);
        if (ctx.Options.IndentJoin && !ctx.IsRiver)
        {
            return Doc.Concat(left, Doc.Indent(Doc.Concat(Doc.HardLine, joinLine)));
        }
        return Doc.Concat(left, Doc.HardLine, joinLine);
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
            JoinHint.Hash => ctx.Casing.Keyword("HASH") + " ",
            JoinHint.Loop => ctx.Casing.Keyword("LOOP") + " ",
            JoinHint.Merge => ctx.Casing.Keyword("MERGE") + " ",
            JoinHint.Remote => ctx.Casing.Keyword("REMOTE") + " ",
            _ => ""
        };

        if (qj.QualifiedJoinType == QualifiedJoinType.Inner)
        {
            var mode = ctx.Classes.Normalize && ctx.IsRuleEnabled("joinInner") ? ctx.Options.JoinInner : "preserve";
            var wantInner = mode switch
            {
                "explicit" => true,
                "implicit" => false,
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

    private Doc FormatJoinOnClause(QualifiedJoin qj, TsqlQueryScope scope)
    {
        if (qj.SearchCondition is null) return Doc.Empty;

        var onTokIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.On, qj.SecondTableReference.LastTokenIndex + 1, qj.SearchCondition.FirstTokenIndex - 1);
        var onKw = onTokIdx >= 0 ? ctx.KwAt(onTokIdx, "ON") : ctx.Casing.Keyword("ON");
        var isSimpleSingle = qj.SearchCondition is BooleanComparisonExpression;

        var nlBeforeOn = ctx.Options.NlBeforeOn switch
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

    private Doc FormatJoinOnClauseRiver(QualifiedJoin qj, TsqlQueryScope scope, out Doc? separateOnEntry)
    {
        separateOnEntry = null;
        if (qj.SearchCondition is null) return Doc.Empty;

        var isSimpleSingle = qj.SearchCondition is BooleanComparisonExpression;
        if (ctx.Options.NlBeforeOn == "on" || !isSimpleSingle || ctx.Options.AlignOnEquals)
        {
            separateOnEntry = FormatOnPredicate(qj.SearchCondition, scope, allowAlign: ctx.Options.AlignOnEquals);
            return Doc.Empty;
        }
        return Doc.Concat(Doc.Text($" {ctx.Casing.Keyword("ON")} "), expr.FormatBoolean(qj.SearchCondition, scope, allowMultiline: false));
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
                var rows = new List<AlignRow>(conjuncts.Count);
                for (var i = 0; i < conjuncts.Count; i++)
                {
                    var cmp = (BooleanComparisonExpression)conjuncts[i];
                    var prefix = i == 0 ? "" : ctx.Casing.Keyword("AND") + " ";
                    var lhs = prefix + ctx.PrintInline(expr.FormatScalar(cmp.FirstExpression, scope));
                    var rhs = ctx.PrintInline(expr.FormatScalar(cmp.SecondExpression, scope));
                    var op = cmp.ComparisonType switch
                    {
                        BooleanComparisonType.Equals => "=",
                        BooleanComparisonType.NotEqualToBrackets => ctx.NormalizeInequality("<>"),
                        BooleanComparisonType.NotEqualToExclamation => ctx.NormalizeInequality("!="),
                        BooleanComparisonType.GreaterThan => ">",
                        BooleanComparisonType.LessThan => "<",
                        BooleanComparisonType.GreaterThanOrEqualTo => ">=",
                        BooleanComparisonType.LessThanOrEqualTo => "<=",
                        _ => "="
                    };
                    rows.Add(new AlignDataRow(lhs, op, rhs));
                }
                return Doc.AlignTable(rows);
            }
        }

        return expr.FormatBoolean(cond, scope, allowMultiline: true, customAndPolicy: ctx.Options.OnPredicateLayout);
    }

    private Doc FormatUnqualifiedJoin(UnqualifiedJoin uj, TsqlQueryScope scope)
    {
        var left = FormatTableReference(uj.FirstTableReference, scope);
        var kw = FormatUnqualifiedJoinKeyword(uj);
        var right = FormatTableReference(uj.SecondTableReference, scope);

        var isApply = uj.UnqualifiedJoinType is UnqualifiedJoinType.CrossApply or UnqualifiedJoinType.OuterApply;
        var indent = !ctx.IsRiver && ctx.Options.IndentJoin && (!isApply || ctx.Options.ApplyLayout == "sameAsJoin");
        var joinLine = Doc.Concat(Doc.Text(kw + " "), right);

        if (indent)
            return Doc.Concat(left, Doc.Indent(Doc.Concat(Doc.HardLine, joinLine)));
        return Doc.Concat(left, Doc.HardLine, joinLine);
    }

    private string FormatUnqualifiedJoinKeyword(UnqualifiedJoin uj) => uj.UnqualifiedJoinType switch
    {
        UnqualifiedJoinType.CrossJoin => ctx.Casing.Keyword("CROSS JOIN"),
        UnqualifiedJoinType.CrossApply => ctx.Casing.Keyword("CROSS APPLY"),
        UnqualifiedJoinType.OuterApply => ctx.Casing.Keyword("OUTER APPLY"),
        _ => ctx.Casing.Keyword("CROSS JOIN")
    };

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
        var agg = expr.FormatScalar(pivot.AggregateFunctionIdentifier is not null ? null : null, scope);
        _ = agg;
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
        var parts = new List<Doc>
        {
            Doc.Text(ctx.Casing.FunctionName("OPENJSON") + ctx.FnParenGap() + "("),
            expr.FormatScalar(openJson.Variable, scope)
        };
        if (openJson.RowPattern is not null)
        {
            parts.Add(Doc.Text(ctx.InlineCommaSeparator()));
            parts.Add(expr.FormatScalar(openJson.RowPattern, scope));
        }
        parts.Add(Doc.Text(")"));

        if (openJson.SchemaDeclarationItems is { Count: > 0 })
        {
            parts.Add(Doc.HardLine);
            parts.Add(Doc.Text(ctx.Casing.Keyword("WITH") + ctx.KwBeforeParenGap() + "("));
            var items = new List<TsqlListItem>(openJson.SchemaDeclarationItems.Count);
            foreach (var item in openJson.SchemaDeclarationItems)
            {
                items.Add(new TsqlListItem(ctx.EmitFragmentTokensPreserving(item, preserveOriginalLineBreaks: false), item.FirstTokenIndex, item.LastTokenIndex));
            }
            parts.Add(Doc.Indent(Doc.Concat(Doc.HardLine, ctx.FormatCanonicalList(items, "alwaysBreak", 1, "ddl", openJson.FirstTokenIndex))));
            parts.Add(Doc.HardLine);
            parts.Add(Doc.Text(")"));
        }

        if (openJson.Alias is not null)
        {
            parts.Add(Doc.Text(FormatTableAlias(openJson.Alias, openJson.Alias.FirstTokenIndex - 2, openJson.Alias.FirstTokenIndex)));
        }

        return Doc.Concat(parts);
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
            ctx.Scope.PlanWhereAnchor(where.SearchCondition, isSelectStatement),
            ruleKey: "whereAnchor");
    }

    internal Doc FormatHavingClause(HavingClause having, TsqlQueryScope scope) =>
        FormatAnchoredPredicateClause(
            ctx.KwAt(having.FirstTokenIndex, "HAVING"),
            having.SearchCondition,
            scope,
            ctx.Scope.PlanHavingAnchor(having.SearchCondition),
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
                    restParts.Add(Doc.Text($"{ctx.Casing.Keyword("AND")} "));
                    restParts.Add(expr.FormatBoolean(conjuncts[i], scope, allowMultiline: true, forceLeadingBool: true));
                }
                var rest = Doc.Concat(restParts);
                return Doc.Concat(
                    Doc.Text($"{kw} {anchorText}"),
                    ctx.Options.IndentBool ? Doc.Indent(Doc.Concat(Doc.HardLine, rest)) : Doc.Concat(Doc.HardLine, rest));
            }
        }

        if (plan.Action == TsqlAnchorAction.RemoveLeadingOrConjunct && plan.RemainingConjuncts is { Count: > 0 } remaining && plan.RemovedAnchors is { Count: > 0 } removed)
        {
            foreach (var (anchorExpr, andTok) in removed)
            {
                var rawAnchor = ctx.Stream.GetRawSlice(anchorExpr.FirstTokenIndex, anchorExpr.LastTokenIndex);
                ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", ruleKey, $"{rawAnchor} {andTok}", null));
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
                if (ctx.Options.BoolPos == "after")
                {
                    chainParts.Add(Doc.Text($" {ctx.Casing.Keyword("AND")}"));
                    chainParts.Add(Doc.HardLine);
                    chainParts.Add(cDoc);
                }
                else
                {
                    chainParts.Add(Doc.HardLine);
                    chainParts.Add(Doc.Text($"{ctx.Casing.Keyword("AND")} "));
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

    private void AppendPredicateRiverEntries(
        List<RiverEntry> entries,
        TSqlFragment clauseFragment,
        string clauseKeyword,
        BooleanExpression condition,
        TsqlQueryScope scope,
        bool isWhere,
        bool isSelect)
    {
        var kw = ctx.KwAt(clauseFragment.FirstTokenIndex, clauseKeyword);
        var plan = isWhere ? ctx.Scope.PlanWhereAnchor(condition, isSelect) : ctx.Scope.PlanHavingAnchor(condition);
        var ruleKey = isWhere ? "whereAnchor" : "havingAnchor";
        var anchorText = ctx.Options.AnchorSpacing == "compact" ? "1=1" : "1 = 1";
        var andKw = ctx.Casing.Keyword("AND", isInserted: plan.Action is TsqlAnchorAction.AddLeading or TsqlAnchorAction.AddAndParenthesize);

        if (plan.Action == TsqlAnchorAction.AddLeading)
        {
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", ruleKey, null, $"{anchorText} {andKw}"));
            entries.Add(new RiverEntry(kw, Doc.Text(anchorText)));
            AppendRiverConjuncts(entries, condition, scope, startWithAnd: true);
            return;
        }

        if (plan.Action == TsqlAnchorAction.AddAndParenthesize)
        {
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", ruleKey, null, $"{anchorText} {andKw}"));
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", ruleKey, null, "("));
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", ruleKey, null, ")"));
            entries.Add(new RiverEntry(kw, Doc.Text(anchorText)));
            entries.Add(new RiverEntry(andKw, Doc.Concat(Doc.Text("("), expr.FormatBoolean(condition, scope, allowMultiline: false), Doc.Text(")"))));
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
                    entries.Add(new RiverEntry(ctx.Casing.Keyword("AND"), expr.FormatBoolean(conjuncts[i], scope, allowMultiline: false)));
                return;
            }
        }

        if (plan.Action == TsqlAnchorAction.RemoveLeadingOrConjunct && plan.RemainingConjuncts is { Count: > 0 } remaining && plan.RemovedAnchors is { Count: > 0 } removed)
        {
            foreach (var (anchorExpr, andTok) in removed)
            {
                var rawAnchor = ctx.Stream.GetRawSlice(anchorExpr.FirstTokenIndex, anchorExpr.LastTokenIndex);
                ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", ruleKey, $"{rawAnchor} {andTok}", null));
            }
            for (var i = 0; i < remaining.Count; i++)
                entries.Add(new RiverEntry(i == 0 ? kw : ctx.Casing.Keyword("AND"), expr.FormatBoolean(remaining[i], scope, allowMultiline: false)));
            return;
        }

        AppendRiverConjuncts(entries, condition, scope, startWithAnd: false, firstKeyword: kw);
    }

    private void AppendRiverConjuncts(
        List<RiverEntry> entries,
        BooleanExpression condition,
        TsqlQueryScope scope,
        bool startWithAnd,
        string? firstKeyword = null)
    {
        var conjuncts = new List<BooleanExpression>();
        if (TsqlScopeAndRewriteRules.TryFlattenTopLevelAnd(condition, conjuncts) && conjuncts.Count > 1 && ctx.Options.AndBreakPolicy != "inline")
        {
            for (var i = 0; i < conjuncts.Count; i++)
            {
                var k = (i == 0 && !startWithAnd && firstKeyword is not null) ? firstKeyword : ctx.Casing.Keyword("AND");
                entries.Add(new RiverEntry(k, expr.FormatBoolean(conjuncts[i], scope, allowMultiline: false)));
            }
        }
        else
        {
            var k = startWithAnd ? ctx.Casing.Keyword("AND") : (firstKeyword ?? ctx.Casing.Keyword("WHERE"));
            entries.Add(new RiverEntry(k, expr.FormatBoolean(condition, scope, allowMultiline: true)));
        }
    }

    // ── GROUP BY, ORDER BY, OFFSET/FETCH, WINDOW, FOR, OPTION ──

    private Doc FormatGroupByClause(GroupByClause groupBy, TsqlQueryScope scope)
    {
        var kw = $"{ctx.Kw(TSqlTokenType.Group, groupBy.FirstTokenIndex, groupBy.LastTokenIndex, "GROUP")} {ctx.Kw(TSqlTokenType.By, groupBy.FirstTokenIndex, groupBy.LastTokenIndex, "BY")}";
        var body = FormatGroupByItems(groupBy, scope);
        if (body.HasForcedBreak || ctx.Options.GroupOrderLayout == "alwaysBreak")
            return Doc.Concat(Doc.Text(kw), Doc.Indent(Doc.Concat(Doc.HardLine, body)));
        return Doc.Group(Doc.Concat(Doc.Text(kw), Doc.Indent(Doc.Concat(Doc.Line, body))));
    }

    private Doc FormatGroupByItems(GroupByClause groupBy, TsqlQueryScope scope)
    {
        var items = new List<TsqlListItem>(groupBy.GroupingSpecifications.Count);
        foreach (var gs in groupBy.GroupingSpecifications)
        {
            var itemDoc = gs is ExpressionGroupingSpecification egs
                ? expr.FormatScalar(egs.Expression, scope)
                : ctx.EmitFragmentTokensPreserving(gs, preserveOriginalLineBreaks: false);
            items.Add(new TsqlListItem(itemDoc, gs.FirstTokenIndex, gs.LastTokenIndex));
        }
        return ctx.FormatCanonicalList(items, ctx.Options.GroupOrderLayout, ctx.Options.GroupOrderBreakOverN, "select", groupBy.FirstTokenIndex);
    }

    private Doc FormatOrderByClause(OrderByClause orderBy, TsqlQueryScope scope)
    {
        var kw = $"{ctx.Kw(TSqlTokenType.Order, orderBy.FirstTokenIndex, orderBy.LastTokenIndex, "ORDER")} {ctx.Kw(TSqlTokenType.By, orderBy.FirstTokenIndex, orderBy.LastTokenIndex, "BY")}";
        var body = FormatOrderByItems(orderBy, scope);
        if (body.HasForcedBreak || ctx.Options.GroupOrderLayout == "alwaysBreak")
            return Doc.Concat(Doc.Text(kw), Doc.Indent(Doc.Concat(Doc.HardLine, body)));
        return Doc.Group(Doc.Concat(Doc.Text(kw), Doc.Indent(Doc.Concat(Doc.Line, body))));
    }

    private Doc FormatOrderByItems(OrderByClause orderBy, TsqlQueryScope scope)
    {
        var items = new List<TsqlListItem>(orderBy.OrderByElements.Count);
        foreach (var el in orderBy.OrderByElements)
        {
            items.Add(new TsqlListItem(expr.FormatSortElement(el, scope), el.FirstTokenIndex, el.LastTokenIndex));
        }
        return ctx.FormatCanonicalList(items, ctx.Options.GroupOrderLayout, ctx.Options.GroupOrderBreakOverN, "select", orderBy.FirstTokenIndex);
    }

    private Doc FormatOffsetBody(OffsetClause offset, TsqlQueryScope scope)
    {
        var parts = new List<Doc>
        {
            expr.FormatScalar(offset.OffsetExpression, scope),
            Doc.Text(" " + ctx.Casing.Keyword("ROWS"))
        };
        if (offset.FetchExpression is not null)
        {
            parts.Add(Doc.Text(" " + ctx.Casing.Keyword("FETCH NEXT") + " "));
            parts.Add(expr.FormatScalar(offset.FetchExpression, scope));
            parts.Add(Doc.Text(" " + ctx.Casing.Keyword("ROWS ONLY")));
        }
        return Doc.Concat(parts);
    }

    private Doc FormatWindowClause(WindowClause windowClause, TsqlQueryScope scope)
    {
        var parts = new List<Doc> { Doc.Text(ctx.Casing.Keyword("WINDOW") + " ") };
        var comma = ctx.InlineCommaSeparator();
        for (var i = 0; i < windowClause.WindowDefinition.Count; i++)
        {
            if (i > 0) parts.Add(Doc.Text(comma));
            var def = windowClause.WindowDefinition[i];
            parts.Add(Doc.Text(ctx.Identifiers.FormatIdentifier(def.WindowName, TsqlIdentifierRole.Other) + " " + ctx.Casing.AsKeyword("AS") + " "));
            parts.Add(ctx.EmitFragmentTokensPreserving(def, preserveOriginalLineBreaks: false));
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
        TsqlQueryScope? scope)
    {
        if (orderBy is not null)
        {
            parts.Add(Doc.HardLine);
            parts.Add(FormatOrderByClause(orderBy, scope ?? new TsqlQueryScope()));
        }
        if (offset is not null)
        {
            parts.Add(Doc.HardLine);
            parts.Add(Doc.Concat(Doc.Text(ctx.Casing.Keyword("OFFSET") + " "), FormatOffsetBody(offset, scope ?? new TsqlQueryScope())));
        }
        if (forClause is not null)
        {
            parts.Add(Doc.HardLine);
            parts.Add(Doc.Concat(Doc.Text(ctx.Casing.Keyword("FOR") + " "), FormatForClauseBody(forClause)));
        }
    }

    internal Doc FormatOptionClause(IList<OptimizerHint> hints)
    {
        var optionKw = ctx.Casing.Keyword("OPTION");
        var gap = ctx.KwBeforeParenGap();
        var comma = ctx.InlineCommaSeparator();
        var rendered = hints.Select(h => ctx.PrintInline(ctx.EmitFragmentTokensPreserving(h, preserveOriginalLineBreaks: false))).ToList();
        var clause = Doc.Text($"{optionKw}{gap}({string.Join(comma, rendered)})");

        var onNewLine = ctx.Options.TsqlOptionClauseLayout switch
        {
            "sameLine" => false,
            "newLine" => true,
            _ => hints[0].FirstTokenIndex > 0 && ctx.Stream.HasNewlineBetween(hints[0].FirstTokenIndex - 3, hints[0].FirstTokenIndex)
        };

        return onNewLine ? Doc.Concat(Doc.HardLine, clause) : Doc.Concat(Doc.Text(" "), clause);
    }

    internal string FormatSchemaObjectName(
        SchemaObjectName name,
        bool isDdl,
        TsqlQueryScope? scope,
        NamedTableReference? namedRef = null)
    {
        var segs = new List<string>(4);
        if (name.ServerIdentifier is not null)
            segs.Add(ctx.Identifiers.FormatIdentifier(name.ServerIdentifier, TsqlIdentifierRole.Other));
        if (name.DatabaseIdentifier is not null)
            segs.Add(ctx.Identifiers.FormatIdentifier(name.DatabaseIdentifier, TsqlIdentifierRole.Other));

        if (name.SchemaIdentifier is not null)
        {
            var catSchema = !isDdl && namedRef is not null ? ctx.Scope.FindCatalogSchemaSpelling(namedRef) : null;
            segs.Add(ctx.Identifiers.FormatIdentifier(name.SchemaIdentifier, isDdl ? TsqlIdentifierRole.DdlDefinition : TsqlIdentifierRole.Schema, catalogSpelling: catSchema));
        }
        else if (!isDdl && namedRef is not null && ctx.Scope.ShouldQualifyDefaultSchema(namedRef, scope))
        {
            var defSchema = ctx.Identifiers.FormatInsertedIdentifier(ctx.Scope.DefaultSchema!, TsqlIdentifierRole.Schema);
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", "qualifyDefaultSchema", null, defSchema + "."));
            segs.Add(defSchema);
        }

        if (name.BaseIdentifier is not null)
        {
            var role = isDdl ? TsqlIdentifierRole.DdlDefinition
                : (TsqlIdentifierRules.IsTempName(name.BaseIdentifier.Value) ? TsqlIdentifierRole.TempTable
                : (scope is not null && name.SchemaIdentifier is null && scope.ActiveCtes.Contains(name.BaseIdentifier.Value) ? TsqlIdentifierRole.Other : TsqlIdentifierRole.Table));
            var catTable = !isDdl && namedRef is not null && role == TsqlIdentifierRole.Table ? ctx.Scope.FindCatalogTableSpelling(namedRef) : null;
            segs.Add(ctx.Identifiers.FormatIdentifier(name.BaseIdentifier, role, catalogSpelling: catTable));
        }

        return string.Join('.', segs);
    }

    internal static string FormatAssignmentKind(AssignmentKind kind) => kind switch
    {
        AssignmentKind.AddEquals => "+=",
        AssignmentKind.SubtractEquals => "-=",
        AssignmentKind.MultiplyEquals => "*=",
        AssignmentKind.DivideEquals => "/=",
        AssignmentKind.ModEquals => "%=",
        AssignmentKind.BitwiseAndEquals => "&=",
        AssignmentKind.BitwiseOrEquals => "|=",
        AssignmentKind.BitwiseXorEquals => "^=",
        _ => "="
    };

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
            parts.Add(c.IsSentinel ? Doc.Verbatim(c.FormattedText) : Doc.Text(c.FormattedText, c.IsLineComment));
        }
        return Doc.Concat(parts);
    }
}
