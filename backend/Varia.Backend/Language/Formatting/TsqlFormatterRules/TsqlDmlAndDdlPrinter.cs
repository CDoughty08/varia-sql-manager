using Microsoft.SqlServer.TransactSql.ScriptDom;

namespace Varia.Backend.Language.Formatting.TsqlFormatterRules;

/// <summary>
/// AST-to-Doc-IR printer for T-SQL DML (<c>INSERT</c>, <c>UPDATE</c>, <c>DELETE</c>, <c>MERGE</c>),
/// DDL (<c>CREATE TABLE</c>, <c>CREATE/ALTER PROC</c>), procedural blocks (<c>IF</c>/<c>ELSE IF</c>/<c>WHILE</c>,
/// <c>BEGIN...END</c>, <c>TRY...CATCH</c>, <c>forceBeginEnd</c>), <c>DECLARE</c>, <c>SET</c>,
/// <c>EXEC</c>, transactions, and simple utility statements.
/// </summary>
internal sealed class TsqlDmlAndDdlPrinter
{
    private readonly TsqlDocContext ctx;
    private readonly TsqlExpressionPrinter expr;
    private readonly TsqlStatementPrinter stmt;

    public TsqlDmlAndDdlPrinter(TsqlDocContext ctx, TsqlExpressionPrinter expr, TsqlStatementPrinter stmt)
    {
        this.ctx = ctx;
        this.expr = expr;
        this.stmt = stmt;
    }

    // ── INSERT ──

    public Doc FormatInsertStatement(InsertStatement ins, bool leadingSemicolonWith)
    {
        var spec = ins.InsertSpecification;
        var parts = new List<Doc>();
        Dictionary<string, TsqlCteColumnSet>? cteCols = null;

        if (ins.WithCtesAndXmlNamespaces is not null)
        {
            parts.Add(stmt.FormatWithClause(ins.WithCtesAndXmlNamespaces, leadingSemicolonWith, out cteCols));
            AppendClauseComments(parts, ins.WithCtesAndXmlNamespaces.LastTokenIndex + 1, spec.FirstTokenIndex);
            parts.Add(Doc.HardLine);
        }

        var scope = ctx.Scope.BuildScope(null, cteCols);
        var headerParts = new List<Doc> { Doc.Text(ctx.KwAt(spec.FirstTokenIndex, "INSERT")) };
        if (spec.TopRowFilter is not null)
        {
            headerParts.Add(Doc.Text(" " + stmt.FormatTopRowFilter(spec.TopRowFilter)));
        }
        if (spec.InsertOption == InsertOption.Into)
        {
            headerParts.Add(Doc.Text(" " + ctx.Kw(TSqlTokenType.Into, spec.FirstTokenIndex + 1, spec.Target.FirstTokenIndex - 1, "INTO")));
        }
        headerParts.Add(Doc.Text(" "));
        headerParts.Add(stmt.FormatTableReference(spec.Target, scope));

        var lastHeaderTok = spec.Target.LastTokenIndex;
        if (spec.Columns is { Count: > 0 })
        {
            var openColParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, spec.Target.LastTokenIndex + 1, spec.Columns[0].FirstTokenIndex - 1);
            var closeColParenIdx = openColParenIdx >= 0 ? FindMatchingCloseParen(openColParenIdx, spec.LastTokenIndex) : -1;
            var colEndBound = closeColParenIdx >= 0 ? closeColParenIdx : spec.Columns[^1].LastTokenIndex + 1;
            var colCursor = openColParenIdx >= 0 ? openColParenIdx + 1 : spec.Columns[0].FirstTokenIndex;
            var colItems = new List<TsqlListItem>(spec.Columns.Count);
            for (var i = 0; i < spec.Columns.Count; i++)
            {
                var c = spec.Columns[i];
                var leading = ctx.Stream.TakeLeadingComments(colCursor, c.FirstTokenIndex);
                var nextBound = i + 1 < spec.Columns.Count ? spec.Columns[i + 1].FirstTokenIndex : colEndBound;
                var trail = ctx.Stream.TryTakeTrailingCommentAfterOptionalComma(c.LastTokenIndex, nextBound);
                var hasBlankBefore = i > 0 && ctx.Stream.CountBlankLinesBetween(spec.Columns[i - 1].LastTokenIndex, c.FirstTokenIndex) > 0;
                colItems.Add(new TsqlListItem(expr.FormatColumnRef(c, scope: null), c.FirstTokenIndex, c.LastTokenIndex, trail, leading, hasBlankBefore));
                colCursor = c.LastTokenIndex + 1;
            }
            var trailingInCols = closeColParenIdx >= 0 ? ctx.Stream.TakeLeadingComments(colCursor, closeColParenIdx) : [];
            var colList = ctx.FormatCanonicalList(colItems, ctx.Options.InsertColLayout, ctx.Options.ColBreakOverN, "select", openColParenIdx >= 0 ? openColParenIdx : spec.Columns[0].FirstTokenIndex - 1);
            var firstColIsBareGo = colItems.Count > 0 && TsqlDocContext.StartsWithUnbracketedGo(colItems[0].Content);
            if (trailingInCols.Count > 0)
            {
                var tParts = new List<Doc> { colList };
                foreach (var tc in trailingInCols)
                {
                    tParts.Add(Doc.HardLine);
                    tParts.Add(TsqlDocContext.CommentDoc(tc));
                }
                colList = Doc.Concat(tParts);
            }
            if (firstColIsBareGo)
            {
                headerParts.Add(Doc.Text(" ("));
                headerParts.Add(colList);
                headerParts.Add(Doc.Text(")"));
            }
            else if (colList.HasForcedBreak || ctx.Options.InsertColLayout == "alwaysBreak")
            {
                headerParts.Add(Doc.Text(" ("));
                headerParts.Add(Doc.Indent(Doc.Concat(Doc.HardLine, colList)));
                headerParts.Add(Doc.HardLine);
                headerParts.Add(Doc.Text(")"));
            }
            else
            {
                headerParts.Add(Doc.Group(Doc.Concat(Doc.Text(" ("), Doc.Indent(Doc.Concat(Doc.SoftLine, colList)), Doc.SoftLine, Doc.Text(")"))));
            }
            lastHeaderTok = closeColParenIdx >= 0 ? closeColParenIdx : spec.Columns[^1].LastTokenIndex;
        }

        parts.Add(Doc.Concat(headerParts));

        var clauseCursor = lastHeaderTok + 1;
        if (spec.OutputClause is not null)
        {
            AppendClauseComments(parts, clauseCursor, spec.OutputClause.FirstTokenIndex);
            parts.Add(Doc.HardLine);
            parts.Add(FormatOutputClauseDoc(spec.OutputClause));
            clauseCursor = spec.OutputClause.LastTokenIndex + 1;
        }
        if (spec.OutputIntoClause is not null)
        {
            AppendClauseComments(parts, clauseCursor, spec.OutputIntoClause.FirstTokenIndex);
            parts.Add(Doc.HardLine);
            parts.Add(FormatOutputClauseDoc(spec.OutputIntoClause));
            clauseCursor = spec.OutputIntoClause.LastTokenIndex + 1;
        }

        AppendClauseComments(parts, clauseCursor, spec.InsertSource.FirstTokenIndex);
        parts.Add(Doc.HardLine);
        switch (spec.InsertSource)
        {
            case ValuesInsertSource valuesSrc:
                parts.Add(FormatValuesInsertSource(valuesSrc, scope));
                break;
            case SelectInsertSource selSrc:
                parts.Add(stmt.FormatQueryExpression(selSrc.Select, outerScope: null, isCteOrSubquery: false, cteColumns: cteCols));
                break;
            case ExecuteInsertSource execSrc:
                parts.Add(FormatExecuteSpecification(execSrc.Execute));
                break;
            default:
                parts.Add(ctx.EmitFragmentTokensPreserving(spec.InsertSource, preserveOriginalLineBreaks: false));
                break;
        }

        if (ins.OptimizerHints is { Count: > 0 })
            parts.Add(stmt.FormatOptionClause(ins.OptimizerHints));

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

    private Doc FormatValuesInsertSource(ValuesInsertSource src, TsqlQueryScope scope)
    {
        if (src.IsDefaultValues)
            return Doc.Text(ctx.KwPhrase(src.FirstTokenIndex, src.LastTokenIndex, "DEFAULT VALUES"));

        var valuesKw = ctx.KwAt(src.FirstTokenIndex, "VALUES");
        var rowItems = new List<TsqlListItem>(src.RowValues.Count);
        for (var rIdx = 0; rIdx < src.RowValues.Count; rIdx++)
        {
            var rv = src.RowValues[rIdx];
            var valCursor = rv.FirstTokenIndex + 1;
            var valItems = new List<TsqlListItem>(rv.ColumnValues.Count);
            for (var vIdx = 0; vIdx < rv.ColumnValues.Count; vIdx++)
            {
                var v = rv.ColumnValues[vIdx];
                var vLeading = ctx.Stream.TakeLeadingComments(valCursor, v.FirstTokenIndex);
                var vNextBound = vIdx + 1 < rv.ColumnValues.Count ? rv.ColumnValues[vIdx + 1].FirstTokenIndex : rv.LastTokenIndex;
                var vTrail = ctx.Stream.TryTakeTrailingCommentAfterOptionalComma(v.LastTokenIndex, vNextBound);
                var vBlankBefore = vIdx > 0 && ctx.Stream.CountBlankLinesBetween(rv.ColumnValues[vIdx - 1].LastTokenIndex, v.FirstTokenIndex) > 0;
                valItems.Add(new TsqlListItem(expr.FormatScalar(v, scope), v.FirstTokenIndex, v.LastTokenIndex, vTrail, vLeading, vBlankBefore));
                valCursor = v.LastTokenIndex + 1;
            }
            var trailingInRow = ctx.Stream.TakeLeadingComments(valCursor, rv.LastTokenIndex);
            var inner = ctx.FormatCanonicalList(valItems, ctx.Options.InsertValuesLayout, ctx.Options.InListBreakOverN, "values", rv.FirstTokenIndex, allowFill: true);
            if (trailingInRow.Count > 0)
            {
                var tParts = new List<Doc> { inner };
                foreach (var tc in trailingInRow)
                {
                    tParts.Add(Doc.HardLine);
                    tParts.Add(TsqlDocContext.CommentDoc(tc));
                }
                inner = Doc.Concat(tParts);
            }
            var rowDoc = inner.HasForcedBreak
                ? Doc.Concat(Doc.Text("("), Doc.Indent(Doc.Concat(Doc.HardLine, inner)), Doc.HardLine, Doc.Text(")"))
                : Doc.Concat(Doc.Text("("), inner, Doc.Text(")"));
            var nextBound = rIdx + 1 < src.RowValues.Count ? src.RowValues[rIdx + 1].FirstTokenIndex : src.LastTokenIndex + 1;
            var trail = ctx.Stream.TryTakeTrailingCommentAfterOptionalComma(rv.LastTokenIndex, nextBound);
            rowItems.Add(new TsqlListItem(rowDoc, rv.FirstTokenIndex, rv.LastTokenIndex, trail));
        }

        if (rowItems.Count == 1 && !rowItems[0].Content.HasForcedBreak && rowItems[0].TrailingComment is null)
        {
            return Doc.Group(Doc.Concat(
                Doc.Text(valuesKw),
                Doc.Indent(Doc.Concat(Doc.Line, rowItems[0].Content))));
        }

        var rowsDoc = ctx.FormatCanonicalList(rowItems, "alwaysBreak", 1, "values", src.FirstTokenIndex);
        return Doc.Concat(Doc.Text(valuesKw), Doc.Indent(Doc.Concat(Doc.HardLine, rowsDoc)));
    }

    // ── UPDATE ──

    public Doc FormatUpdateStatement(UpdateStatement upd, bool leadingSemicolonWith)
    {
        var spec = upd.UpdateSpecification;
        var parts = new List<Doc>();
        Dictionary<string, TsqlCteColumnSet>? cteCols = null;

        if (upd.WithCtesAndXmlNamespaces is not null)
        {
            parts.Add(stmt.FormatWithClause(upd.WithCtesAndXmlNamespaces, leadingSemicolonWith, out cteCols));
            parts.Add(Doc.HardLine);
        }

        var dmlTarget = spec.Target as NamedTableReference;
        var scope = ctx.Scope.BuildScope(spec.FromClause?.TableReferences, cteCols, dmlTarget: dmlTarget);

        var updateKw = spec.TopRowFilter is not null
            ? $"{ctx.KwAt(spec.FirstTokenIndex, "UPDATE")} {stmt.FormatTopRowFilter(spec.TopRowFilter)}"
            : ctx.KwAt(spec.FirstTokenIndex, "UPDATE");
        var setTokIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Set, spec.Target.LastTokenIndex + 1, spec.SetClauses[0].FirstTokenIndex - 1);
        var setKw = setTokIdx >= 0 ? ctx.KwAt(setTokIdx, "SET") : ctx.Casing.Keyword("SET");
        var setEndBound = spec.OutputClause?.FirstTokenIndex
            ?? spec.OutputIntoClause?.FirstTokenIndex
            ?? spec.FromClause?.FirstTokenIndex
            ?? spec.WhereClause?.FirstTokenIndex
            ?? (spec.LastTokenIndex + 1);
        var targetDoc = stmt.FormatTableReference(spec.Target, scope);
        var setItemsDoc = FormatSetClauses(spec.SetClauses, scope, setTokIdx >= 0 ? setTokIdx : spec.FirstTokenIndex, setEndBound);

        if (ctx.IsRiver)
        {
            var entries = new List<RiverEntry>
            {
                new(updateKw, targetDoc),
                new(setKw, setItemsDoc)
            };
            if (spec.OutputClause is not null)
                entries.Add(new RiverEntry(ctx.KwAt(spec.OutputClause.FirstTokenIndex, "OUTPUT"), ctx.EmitTokenRangePreserving(spec.OutputClause.FirstTokenIndex + 1, spec.OutputClause.LastTokenIndex, false)));
            if (spec.OutputIntoClause is not null)
                entries.Add(new RiverEntry(ctx.KwAt(spec.OutputIntoClause.FirstTokenIndex, "OUTPUT"), ctx.EmitTokenRangePreserving(spec.OutputIntoClause.FirstTokenIndex + 1, spec.OutputIntoClause.LastTokenIndex, false)));
            if (spec.FromClause is not null)
                stmt.AppendFromClauseRiverEntries(entries, spec.FromClause, scope);
            if (spec.WhereClause is not null)
                AppendDmlWhereRiverEntries(entries, spec.WhereClause, scope);

            parts.Add(Doc.RiverBlock(entries, ctx.Options.RiverAnchor, ctx.Options.RiverIncludeJoins, ctx.IsRiverIndent));
            if (upd.OptimizerHints is { Count: > 0 })
                parts.Add(stmt.FormatOptionClause(upd.OptimizerHints));
            return Doc.Concat(parts);
        }

        parts.Add(Doc.Concat(Doc.Text(updateKw + " "), targetDoc));
        if (setTokIdx > spec.Target.LastTokenIndex)
            AppendClauseComments(parts, spec.Target.LastTokenIndex + 1, setTokIdx);
        parts.Add(Doc.HardLine);

        var inlineSingleSet = spec.SetClauses.Count == 1
            && ctx.Options.UpdateSetLayout is "inlineIfSingle" or "inlineIfFits"
            && !setItemsDoc.HasForcedBreak;

        if (inlineSingleSet)
        {
            parts.Add(Doc.Concat(Doc.Text(setKw + " "), setItemsDoc));
        }
        else if (ctx.Options.UpdateSetLayout == "inlineIfFits" && !setItemsDoc.HasForcedBreak)
        {
            parts.Add(Doc.Group(Doc.Concat(Doc.Text(setKw), Doc.Indent(Doc.Concat(Doc.Line, setItemsDoc)))));
        }
        else
        {
            parts.Add(Doc.Text(setKw));
            parts.Add(Doc.Indent(Doc.Concat(Doc.HardLine, setItemsDoc)));
        }

        var updCursor = spec.SetClauses[^1].LastTokenIndex + 1;
        if (spec.OutputClause is not null)
        {
            AppendClauseComments(parts, updCursor, spec.OutputClause.FirstTokenIndex);
            parts.Add(Doc.HardLine);
            parts.Add(FormatOutputClauseDoc(spec.OutputClause));
            updCursor = spec.OutputClause.LastTokenIndex + 1;
        }
        if (spec.OutputIntoClause is not null)
        {
            AppendClauseComments(parts, updCursor, spec.OutputIntoClause.FirstTokenIndex);
            parts.Add(Doc.HardLine);
            parts.Add(FormatOutputClauseDoc(spec.OutputIntoClause));
            updCursor = spec.OutputIntoClause.LastTokenIndex + 1;
        }
        if (spec.FromClause is not null)
        {
            AppendClauseComments(parts, updCursor, spec.FromClause.FirstTokenIndex);
            parts.Add(Doc.HardLine);
            parts.Add(stmt.FormatFromClause(spec.FromClause, scope));
            updCursor = spec.FromClause.LastTokenIndex + 1;
        }
        if (spec.WhereClause is not null)
        {
            AppendClauseComments(parts, updCursor, spec.WhereClause.FirstTokenIndex);
            parts.Add(Doc.HardLine);
            parts.Add(stmt.FormatWhereClause(spec.WhereClause, scope, isSelectStatement: false));
        }
        if (upd.OptimizerHints is { Count: > 0 })
            parts.Add(stmt.FormatOptionClause(upd.OptimizerHints));

        return Doc.Concat(parts);
    }

    private Doc FormatSetClauses(IList<SetClause> setClauses, TsqlQueryScope scope, int anchorIdx, int endBound)
    {
        var items = new List<TsqlListItem>(setClauses.Count);
        var alignRows = new List<AlignRow>(setClauses.Count + 4);
        var canAlign = ctx.Options.AlignEquals && setClauses.Count > 1;
        var commaPos = ctx.ResolveCommaPos("set");
        var cursor = anchorIdx + 1;

        for (var i = 0; i < setClauses.Count; i++)
        {
            var sc = setClauses[i];
            var isLast = i == setClauses.Count - 1;
            var leading = ctx.Stream.TakeLeadingComments(cursor, sc.FirstTokenIndex);
            var hasBlankBefore = i > 0 && ctx.Stream.CountBlankLinesBetween(setClauses[i - 1].LastTokenIndex, sc.FirstTokenIndex) > 0;
            var nextBound = i + 1 < setClauses.Count ? setClauses[i + 1].FirstTokenIndex : endBound;
            var trail = ctx.Stream.TryTakeTrailingCommentAfterOptionalComma(sc.LastTokenIndex, nextBound);

            if (hasBlankBefore && ctx.Options.MaxBlankLines > 0)
                alignRows.Add(new AlignBreakRow(IsBlankLine: true));
            foreach (var lc in leading)
                alignRows.Add(new AlignBreakRow(IsBlankLine: false, CommentText: lc.FormattedText));

            Doc itemDoc;
            if (sc is AssignmentSetClause asc
                && !(asc.Variable is not null && asc.Column is not null)
                && TsqlStatementPrinter.TryFormatAssignmentKind(asc.AssignmentKind, out var op))
            {
                var lhs = asc.Column is not null
                    ? expr.FormatColumnRef(asc.Column, scope)
                    : Doc.Text(ctx.Casing.Variable(asc.Variable!.Name));
                var rhs = expr.FormatScalar(asc.NewValue, scope);
                itemDoc = Doc.Concat(lhs, ctx.FormatBinaryOp(op, "assignment", rightStartsWithUnaryMinus: false), rhs);

                var lhsFlat = ctx.PrintInline(lhs);
                var rhsFlat = ctx.PrintInline(rhs);
                if (lhsFlat.Contains('\n') || rhsFlat.Contains('\n'))
                {
                    canAlign = false;
                }
                else
                {
                    var leftCell = commaPos == "leading" && i > 0 ? (ctx.Options.CommaSpacing == "none" ? "," : ", ") + lhsFlat : lhsFlat;
                    var rightCell = commaPos != "leading" && !isLast ? rhsFlat + "," : rhsFlat;
                    alignRows.Add(new AlignDataRow(leftCell, op, rightCell, trail?.FormattedText, ctx.Options.TrailCommentGap));
                }
            }
            else if (sc is AssignmentSetClause compoundAsc
                && compoundAsc.Variable is not null
                && compoundAsc.Column is not null
                && TsqlStatementPrinter.TryFormatAssignmentKind(compoundAsc.AssignmentKind, out var compoundOp))
            {
                // T-SQL compound assignment `SET @x = Col = expr`
                var varName = ctx.Casing.Variable(compoundAsc.Variable.Name);
                var colDoc = expr.FormatColumnRef(compoundAsc.Column, scope);
                var rhs = expr.FormatScalar(compoundAsc.NewValue, scope);
                var eqOp = ctx.FormatBinaryOp("=", "assignment", rightStartsWithUnaryMinus: false);
                var secondOp = ctx.FormatBinaryOp(compoundOp, "assignment", rightStartsWithUnaryMinus: false);
                itemDoc = Doc.Concat(Doc.Text(varName), eqOp, colDoc, secondOp, rhs);
                canAlign = false;
            }
            else
            {
                itemDoc = ctx.EmitFragmentTokensPreserving(sc, preserveOriginalLineBreaks: false);
                canAlign = false;
            }

            items.Add(new TsqlListItem(itemDoc, sc.FirstTokenIndex, sc.LastTokenIndex, trail, leading, hasBlankBefore));
            cursor = sc.LastTokenIndex + 1;
        }

        var mode = ctx.Options.UpdateSetLayout switch
        {
            "onePerLine" => "alwaysBreak",
            "inlineIfFits" => "inlineIfFits",
            "inlineIfSingle" => setClauses.Count == 1 ? "inline" : "alwaysBreak",
            _ => "preserve"
        };

        if (canAlign && mode == "alwaysBreak")
            return Doc.AlignTable(alignRows);

        return ctx.FormatCanonicalList(items, mode, 1, "set", anchorIdx);
    }

    // ── DELETE ──

    public Doc FormatDeleteStatement(DeleteStatement del, bool leadingSemicolonWith)
    {
        var spec = del.DeleteSpecification;
        var parts = new List<Doc>();
        Dictionary<string, TsqlCteColumnSet>? cteCols = null;

        if (del.WithCtesAndXmlNamespaces is not null)
        {
            parts.Add(stmt.FormatWithClause(del.WithCtesAndXmlNamespaces, leadingSemicolonWith, out cteCols));
            parts.Add(Doc.HardLine);
        }

        var dmlTarget = spec.Target as NamedTableReference;
        var scope = ctx.Scope.BuildScope(spec.FromClause?.TableReferences, cteCols, dmlTarget: dmlTarget);

        var delKw = spec.TopRowFilter is not null
            ? $"{ctx.KwAt(spec.FirstTokenIndex, "DELETE")} {stmt.FormatTopRowFilter(spec.TopRowFilter)}"
            : ctx.KwAt(spec.FirstTokenIndex, "DELETE");
        var fromBeforeIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.From, spec.FirstTokenIndex + 1, spec.Target.FirstTokenIndex - 1);
        var deleteHeader = fromBeforeIdx >= 0 ? $"{delKw} {ctx.KwAt(fromBeforeIdx, "FROM")}" : delKw;
        var targetDoc = stmt.FormatTableReference(spec.Target, scope);

        if (ctx.IsRiver)
        {
            var entries = new List<RiverEntry>
            {
                new(deleteHeader, targetDoc)
            };
            if (spec.OutputClause is not null)
                entries.Add(new RiverEntry(ctx.KwAt(spec.OutputClause.FirstTokenIndex, "OUTPUT"), ctx.EmitTokenRangePreserving(spec.OutputClause.FirstTokenIndex + 1, spec.OutputClause.LastTokenIndex, false)));
            if (spec.OutputIntoClause is not null)
                entries.Add(new RiverEntry(ctx.KwAt(spec.OutputIntoClause.FirstTokenIndex, "OUTPUT"), ctx.EmitTokenRangePreserving(spec.OutputIntoClause.FirstTokenIndex + 1, spec.OutputIntoClause.LastTokenIndex, false)));
            if (spec.FromClause is not null)
                stmt.AppendFromClauseRiverEntries(entries, spec.FromClause, scope);
            if (spec.WhereClause is not null)
                AppendDmlWhereRiverEntries(entries, spec.WhereClause, scope);

            parts.Add(Doc.RiverBlock(entries, ctx.Options.RiverAnchor, ctx.Options.RiverIncludeJoins, ctx.IsRiverIndent));
            if (del.OptimizerHints is { Count: > 0 })
                parts.Add(stmt.FormatOptionClause(del.OptimizerHints));
            return Doc.Concat(parts);
        }

        parts.Add(Doc.Concat(Doc.Text(deleteHeader + " "), targetDoc));
        var delCursor = spec.Target.LastTokenIndex + 1;
        if (spec.OutputClause is not null)
        {
            AppendClauseComments(parts, delCursor, spec.OutputClause.FirstTokenIndex);
            parts.Add(Doc.HardLine);
            parts.Add(FormatOutputClauseDoc(spec.OutputClause));
            delCursor = spec.OutputClause.LastTokenIndex + 1;
        }
        if (spec.OutputIntoClause is not null)
        {
            AppendClauseComments(parts, delCursor, spec.OutputIntoClause.FirstTokenIndex);
            parts.Add(Doc.HardLine);
            parts.Add(FormatOutputClauseDoc(spec.OutputIntoClause));
            delCursor = spec.OutputIntoClause.LastTokenIndex + 1;
        }
        if (spec.FromClause is not null)
        {
            AppendClauseComments(parts, delCursor, spec.FromClause.FirstTokenIndex);
            parts.Add(Doc.HardLine);
            parts.Add(stmt.FormatFromClause(spec.FromClause, scope));
            delCursor = spec.FromClause.LastTokenIndex + 1;
        }
        if (spec.WhereClause is not null)
        {
            AppendClauseComments(parts, delCursor, spec.WhereClause.FirstTokenIndex);
            parts.Add(Doc.HardLine);
            parts.Add(stmt.FormatWhereClause(spec.WhereClause, scope, isSelectStatement: false));
        }
        if (del.OptimizerHints is { Count: > 0 })
            parts.Add(stmt.FormatOptionClause(del.OptimizerHints));

        return Doc.Concat(parts);
    }

    private void AppendDmlWhereRiverEntries(List<RiverEntry> entries, WhereClause where, TsqlQueryScope scope)
    {
        if (where.Cursor is not null)
        {
            entries.Add(new RiverEntry(
                ctx.KwAt(where.FirstTokenIndex, "WHERE"),
                ctx.EmitTokenRangePreserving(where.FirstTokenIndex + 1, where.LastTokenIndex, preserveOriginalLineBreaks: false)));
            return;
        }
        stmt.AppendPredicateRiverEntries(entries, where, "WHERE", where.SearchCondition, scope, isWhere: true, isSelect: false);
    }

    // ── MERGE ──

    public Doc FormatMergeStatement(MergeStatement mrg, bool leadingSemicolonWith)
    {
        var spec = mrg.MergeSpecification;
        var parts = new List<Doc>();
        Dictionary<string, TsqlCteColumnSet>? cteCols = null;

        if (mrg.WithCtesAndXmlNamespaces is not null)
        {
            parts.Add(stmt.FormatWithClause(mrg.WithCtesAndXmlNamespaces, leadingSemicolonWith, out cteCols));
            parts.Add(Doc.HardLine);
        }

        var refs = new List<TableReference> { spec.Target, spec.TableReference };
        var scope = ctx.Scope.BuildScope(refs, cteCols, dmlTarget: spec.Target as NamedTableReference, dmlTargetAlias: spec.TableAlias?.Value);

        var mergeHeader = new List<string> { ctx.KwAt(spec.FirstTokenIndex, "MERGE") };
        if (spec.TopRowFilter is not null)
            mergeHeader.Add(stmt.FormatTopRowFilter(spec.TopRowFilter));
        var intoIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Into, spec.FirstTokenIndex + 1, spec.Target.FirstTokenIndex - 1);
        if (intoIdx >= 0)
            mergeHeader.Add(ctx.KwAt(intoIdx, "INTO"));
        var mergeKw = string.Join(' ', mergeHeader);

        var targetDoc = stmt.FormatTableReference(spec.Target, scope);
        if (spec.TableAlias is not null)
        {
            targetDoc = Doc.Concat(targetDoc, Doc.Text(stmt.FormatTableAlias(spec.TableAlias, spec.Target.LastTokenIndex, spec.TableAlias.FirstTokenIndex)));
        }

        var usingKw = ctx.KwWord("USING", spec.Target.LastTokenIndex + 1, spec.TableReference.FirstTokenIndex - 1);
        var usingDoc = stmt.FormatTableReference(spec.TableReference, scope);
        var onKw = ctx.Kw(TSqlTokenType.On, spec.TableReference.LastTokenIndex + 1, spec.SearchCondition.FirstTokenIndex - 1, "ON");
        var onDoc = expr.FormatBoolean(spec.SearchCondition, scope, allowMultiline: true);

        var compact = ctx.Options.MergeLayout == "compact";

        parts.Add(Doc.Concat(Doc.Text(mergeKw + " "), targetDoc));
        parts.Add(Doc.HardLine);
        parts.Add(Doc.Concat(Doc.Text(usingKw + " "), usingDoc));
        parts.Add(Doc.HardLine);
        parts.Add(Doc.Concat(Doc.Text(onKw + " "), onDoc));

        var actionSearchStart = spec.SearchCondition.LastTokenIndex + 1;
        foreach (var actionClause in spec.ActionClauses)
        {
            parts.Add(Doc.HardLine);
            parts.Add(FormatMergeActionClause(actionClause, actionSearchStart, scope, compact));
            actionSearchStart = actionClause.LastTokenIndex + 1;
        }

        if (spec.OutputClause is not null)
        {
            parts.Add(Doc.HardLine);
            parts.Add(FormatOutputClauseDoc(spec.OutputClause));
        }
        if (spec.OutputIntoClause is not null)
        {
            parts.Add(Doc.HardLine);
            parts.Add(FormatOutputClauseDoc(spec.OutputIntoClause));
        }
        if (mrg.OptimizerHints is { Count: > 0 })
            parts.Add(stmt.FormatOptionClause(mrg.OptimizerHints));

        return Doc.Concat(parts);
    }

    private Doc FormatOutputClauseDoc(TSqlFragment outputClause)
    {
        if (outputClause.FirstTokenIndex < 0 || outputClause.LastTokenIndex < outputClause.FirstTokenIndex)
            return Doc.Empty;
        var outKw = ctx.KwAt(outputClause.FirstTokenIndex, "OUTPUT");
        if (outputClause.FirstTokenIndex >= outputClause.LastTokenIndex)
            return Doc.Text(outKw);
        var rest = ctx.EmitTokenRangePreserving(outputClause.FirstTokenIndex + 1, outputClause.LastTokenIndex, preserveOriginalLineBreaks: false);
        return Doc.Concat(Doc.Text(outKw + " "), rest);
    }

    private Doc FormatMergeActionClause(MergeActionClause clause, int searchStart, TsqlQueryScope scope, bool compact)
    {
        var whenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.When, searchStart, clause.Action.FirstTokenIndex - 1);
        var clauseStart = whenIdx >= 0 ? whenIdx : Math.Min(searchStart, clause.FirstTokenIndex);
        var thenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Then, clauseStart, clause.Action.FirstTokenIndex - 1);
        var headerEnd = clause.SearchCondition is not null ? clause.SearchCondition.FirstTokenIndex - 1 : (thenIdx >= 0 ? thenIdx - 1 : clause.Action.FirstTokenIndex - 1);

        string conditionPhrase;
        if (clause.Condition == MergeCondition.Matched)
        {
            conditionPhrase = ctx.KwPhrase(clauseStart, headerEnd, "WHEN MATCHED");
        }
        else if (clause.Condition == MergeCondition.NotMatchedBySource)
        {
            conditionPhrase = ctx.KwPhrase(clauseStart, headerEnd, "WHEN NOT MATCHED BY SOURCE");
        }
        else if (clause.Condition == MergeCondition.NotMatchedByTarget)
        {
            var hadBy = ctx.Stream.FindTokenIndex(TSqlTokenType.By, clauseStart, headerEnd) >= 0;
            conditionPhrase = hadBy
                ? ctx.KwPhrase(clauseStart, headerEnd, "WHEN NOT MATCHED BY TARGET")
                : ctx.KwPhrase(clauseStart, headerEnd, "WHEN NOT MATCHED");
        }
        else
        {
            conditionPhrase = ctx.KwPhrase(clauseStart, headerEnd, "WHEN NOT MATCHED");
        }

        var header = new List<Doc> { Doc.Text(conditionPhrase) };
        if (clause.SearchCondition is not null)
        {
            var andKw = ctx.Kw(TSqlTokenType.And, clauseStart, clause.SearchCondition.FirstTokenIndex - 1, "AND");
            header.Add(Doc.Text(" " + andKw + " "));
            header.Add(expr.FormatBoolean(clause.SearchCondition, scope, allowMultiline: false));
        }
        var thenKw = thenIdx >= 0 ? ctx.KwAt(thenIdx, "THEN") : ctx.Casing.Keyword("THEN");
        header.Add(Doc.Text(" " + thenKw));

        Doc actionDoc = clause.Action switch
        {
            DeleteMergeAction dma => Doc.Text(ctx.KwAt(dma.FirstTokenIndex, "DELETE")),
            UpdateMergeAction uma => FormatMergeUpdateAction(uma, scope, compact),
            InsertMergeAction ima => FormatMergeInsertAction(ima, scope),
            _ => ctx.EmitFragmentTokensPreserving(clause.Action, preserveOriginalLineBreaks: false)
        };

        if (compact && !actionDoc.HasForcedBreak)
        {
            return Doc.Concat(Doc.Concat(header), Doc.Text(" "), actionDoc);
        }

        return Doc.Concat(Doc.Concat(header), Doc.Indent(Doc.Concat(Doc.HardLine, actionDoc)));
    }

    private Doc FormatMergeUpdateAction(UpdateMergeAction uma, TsqlQueryScope scope, bool compact)
    {
        var setDoc = FormatSetClauses(uma.SetClauses, scope, uma.SetClauses.Count > 0 ? uma.SetClauses[0].FirstTokenIndex - 1 : uma.FirstTokenIndex, uma.LastTokenIndex + 1);
        var kw = ctx.KwPhrase(uma.FirstTokenIndex, uma.SetClauses.Count > 0 ? uma.SetClauses[0].FirstTokenIndex - 1 : uma.LastTokenIndex, "UPDATE SET");
        if (compact && !setDoc.HasForcedBreak)
            return Doc.Concat(Doc.Text(kw + " "), setDoc);
        return Doc.Concat(Doc.Text(kw), Doc.Indent(Doc.Concat(Doc.HardLine, setDoc)));
    }

    private Doc FormatMergeInsertAction(InsertMergeAction ima, TsqlQueryScope scope)
    {
        var parts = new List<Doc> { Doc.Text(ctx.KwAt(ima.FirstTokenIndex, "INSERT")) };
        var comma = ctx.InlineCommaSeparator();
        if (ima.Columns is { Count: > 0 })
        {
            parts.Add(Doc.Text(" (" + string.Join(comma, ima.Columns.Select(c => ctx.PrintInline(expr.FormatColumnRef(c, scope: null)))) + ")"));
        }
        if (ima.Source is { RowValues.Count: > 0 })
        {
            var row = ima.Source.RowValues[0];
            var valKw = ctx.Kw(TSqlTokenType.Values, ima.FirstTokenIndex, row.FirstTokenIndex - 1, "VALUES");
            parts.Add(Doc.Text(" " + valKw + " ("));
            for (var i = 0; i < row.ColumnValues.Count; i++)
            {
                if (i > 0) parts.Add(Doc.Text(comma));
                parts.Add(expr.FormatScalar(row.ColumnValues[i], scope));
            }
            parts.Add(Doc.Text(")"));
        }
        else
        {
            parts.Add(Doc.Text(" " + ctx.KwPhrase(ima.FirstTokenIndex, ima.LastTokenIndex, "DEFAULT VALUES")));
        }
        return Doc.Concat(parts);
    }

    // ── DECLARE & SET ──

    public Doc FormatDeclareVariableStatement(DeclareVariableStatement decl)
    {
        var kw = ctx.KwAt(decl.FirstTokenIndex, "DECLARE");
        var elems = decl.Declarations;

        if (elems.Count == 1)
        {
            return Doc.Concat(Doc.Text(kw + " "), FormatDeclareElement(elems[0]));
        }

        var commaPos = ctx.ResolveCommaPos("select");
        var canAlign = ctx.Options.AlignEquals && elems.All(e => e.Value is not null);
        var alignRows = new List<AlignRow>(elems.Count + 4);
        var items = new List<TsqlListItem>(elems.Count);
        var cursor = decl.FirstTokenIndex + 1;

        for (var i = 0; i < elems.Count; i++)
        {
            var el = elems[i];
            var isLast = i == elems.Count - 1;
            var leading = ctx.Stream.TakeLeadingComments(cursor, el.FirstTokenIndex);
            var hasBlankBefore = i > 0 && ctx.Stream.CountBlankLinesBetween(elems[i - 1].LastTokenIndex, el.FirstTokenIndex) > 0;
            var nextBound = i + 1 < elems.Count ? elems[i + 1].FirstTokenIndex : decl.LastTokenIndex + 1;
            var trail = ctx.Stream.TryTakeTrailingCommentAfterOptionalComma(el.LastTokenIndex, nextBound);
            var elemDoc = FormatDeclareElementParts(el, out var varName, out var typeAndNullDoc, out var valDoc);

            if (canAlign)
            {
                if (hasBlankBefore && ctx.Options.MaxBlankLines > 0)
                    alignRows.Add(new AlignBreakRow(IsBlankLine: true));
                foreach (var lc in leading)
                    alignRows.Add(new AlignBreakRow(IsBlankLine: false, CommentText: lc.FormattedText));

                var lhs = $"{varName} {ctx.PrintInline(typeAndNullDoc)}";
                var rhs = valDoc is not null ? ctx.PrintInline(valDoc) : "";
                if (lhs.Contains('\n') || rhs.Contains('\n'))
                {
                    canAlign = false;
                }
                else
                {
                    var leftCell = commaPos == "leading" && i > 0 ? (ctx.Options.CommaSpacing == "none" ? "," : ", ") + lhs : lhs;
                    var rightCell = commaPos != "leading" && !isLast ? rhs + "," : rhs;
                    alignRows.Add(new AlignDataRow(leftCell, "=", rightCell, trail?.FormattedText, ctx.Options.TrailCommentGap));
                }
            }

            items.Add(new TsqlListItem(elemDoc, el.FirstTokenIndex, el.LastTokenIndex, trail, leading, hasBlankBefore));
            cursor = el.LastTokenIndex + 1;
        }

        if (canAlign)
            return Doc.Concat(Doc.Text(kw), Doc.Indent(Doc.Concat(Doc.HardLine, Doc.AlignTable(alignRows))));

        var list = ctx.FormatCanonicalList(items, "alwaysBreak", 1, "select", decl.FirstTokenIndex);
        return Doc.Concat(Doc.Text(kw), Doc.Indent(Doc.Concat(Doc.HardLine, list)));
    }

    private Doc FormatDeclareElement(DeclareVariableElement el) =>
        FormatDeclareElementParts(el, out _, out _, out _);

    private Doc FormatDeclareElementParts(
        DeclareVariableElement el,
        out string varName,
        out Doc typeAndNullDoc,
        out Doc? valDoc)
    {
        // Variable declaration keeps exact declared casing (unless varCase is lower/upper)
        varName = ctx.Casing.Variable(el.VariableName.Value);
        var asIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.As, el.VariableName.LastTokenIndex + 1, el.DataType.FirstTokenIndex - 1);
        var typeDoc = expr.FormatDataType(el.DataType);
        if (asIdx >= 0)
            typeDoc = Doc.Concat(Doc.Text(ctx.AsAt(asIdx, asIdx) + " "), typeDoc);
        if (el.Nullable is not null)
        {
            var nullPhrase = ctx.KwPhrase(el.Nullable.FirstTokenIndex, el.Nullable.LastTokenIndex, el.Nullable.Nullable ? "NULL" : "NOT NULL");
            typeAndNullDoc = Doc.Concat(typeDoc, Doc.Text(" " + nullPhrase));
        }
        else
        {
            typeAndNullDoc = typeDoc;
        }

        if (el.Value is null)
        {
            valDoc = null;
            return Doc.Concat(Doc.Text(varName + " "), typeAndNullDoc);
        }

        valDoc = expr.FormatScalar(el.Value, scope: null);
        return Doc.Concat(
            Doc.Text(varName + " "),
            typeAndNullDoc,
            ctx.FormatBinaryOp("=", "assignment", rightStartsWithUnaryMinus: false),
            valDoc);
    }

    public Doc FormatDeclareTableVariableStatement(DeclareTableVariableStatement decl)
    {
        var body = decl.Body;
        var kw = ctx.KwAt(decl.FirstTokenIndex, "DECLARE");
        var varName = ctx.Casing.Variable(body.VariableName.Value);
        var tableIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Table, body.VariableName.LastTokenIndex + 1, body.Definition.FirstTokenIndex);
        var asIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.As, body.VariableName.LastTokenIndex + 1, tableIdx >= 0 ? tableIdx - 1 : body.Definition.FirstTokenIndex - 1);
        var tableKw = tableIdx >= 0 ? ctx.KwAt(tableIdx, "TABLE") : ctx.Casing.Keyword("TABLE");
        var def = FormatTableDefinition(body.Definition, body.FirstTokenIndex, body.LastTokenIndex);
        var header = asIdx >= 0 ? $"{kw} {varName} {ctx.AsAt(asIdx, asIdx)} {tableKw}" : $"{kw} {varName} {tableKw}";
        return Doc.Concat(Doc.Text(header), def);
    }

    public Doc FormatSetVariableStatement(SetVariableStatement setVar)
    {
        var endNoSemi = ctx.Stream.FindLastCodeBeforeTrailingSemicolons(setVar.FirstTokenIndex, setVar.LastTokenIndex);

        if (setVar.CursorDefinition is not null
            || setVar.FunctionCallExists
            || setVar.Identifier is not null
            || setVar.Expression is null
            || !TsqlStatementPrinter.TryFormatAssignmentKind(setVar.AssignmentKind, out var op))
        {
            return ctx.EmitTokenRangePreserving(setVar.FirstTokenIndex, endNoSemi, preserveOriginalLineBreaks: false);
        }

        var kw = ctx.KwAt(setVar.FirstTokenIndex, "SET");
        var varName = ctx.Casing.Variable(setVar.Variable.Name);
        return Doc.Concat(
            Doc.Text($"{kw} {varName}"),
            ctx.FormatBinaryOp(op, "assignment", rightStartsWithUnaryMinus: false),
            expr.FormatScalar(setVar.Expression, scope: null));
    }

    public Doc FormatPredicateSetStatement(PredicateSetStatement predSet)
    {
        var endIdx = ctx.Stream.FindLastCodeBeforeTrailingSemicolons(predSet.FirstTokenIndex, predSet.LastTokenIndex);

        // Every word in a PredicateSetStatement (`SET QUOTED_IDENTIFIER, ANSI_NULLS OFF`) is a keyword/option word,
        // even though ScriptDom tokenizes options like `QUOTED_IDENTIFIER` / `NOCOUNT` as `Identifier`.
        var parts = new List<Doc>();
        var hi = Math.Min(endIdx, ctx.Stream.Count - 1);
        var needSpace = false;
        for (var i = Math.Max(0, predSet.FirstTokenIndex); i <= hi; i++)
        {
            var tok = ctx.Stream[i];
            if (tok.TokenType == TSqlTokenType.EndOfFile) break;
            if (tok.TokenType == TSqlTokenType.WhiteSpace)
            {
                needSpace = true;
                continue;
            }
            if (TsqlTokenStream.IsComment(tok.TokenType))
            {
                if (ctx.Stream.IsCommentConsumed(i)) continue;
                ctx.Stream.MarkCommentConsumed(i);
                var formatted = ctx.Stream.FormatCommentToken(tok, allowStyleConversion: false);
                var isLine = formatted.StartsWith("--", StringComparison.Ordinal);
                if (needSpace && parts.Count > 0) parts.Add(Doc.Text(" "));
                parts.Add(ctx.Stream.IsSentinelToken(tok) || formatted.IndexOf('\n') >= 0
                    ? Doc.Verbatim(formatted)
                    : Doc.Text(formatted, isLine));
                if (isLine) { parts.Add(Doc.HardLine); needSpace = false; }
                else needSpace = true;
                continue;
            }
            if (tok.TokenType == TSqlTokenType.Comma)
            {
                parts.Add(Doc.Text(ctx.InlineCommaSeparator(i)));
                needSpace = false;
                continue;
            }
            if (needSpace && parts.Count > 0) parts.Add(Doc.Text(" "));
            needSpace = false;
            var raw = tok.Text ?? string.Empty;
            parts.Add(Doc.Text(ctx.Stream.IsSentinelToken(tok) ? raw : ctx.Casing.Keyword(raw)));
        }
        return Doc.Concat(parts);
    }

    // ── IF / ELSE IF / WHILE / BEGIN...END / TRY...CATCH / forceBeginEnd ──

    public Doc FormatIfStatement(
        IfStatement ifStmt,
        bool appendSemicolon,
        bool requireTrailingSemicolon,
        bool transferredOuterSemicolon,
        bool transferredOutSemicolon = false)
    {
        // Iterative loop over `ELSE IF` chains so long `IF ... ELSE IF ...` ladders never recurse on the C# stack.
        var parts = new List<Doc>();
        var current = ifStmt;

        while (true)
        {
            ctx.CancellationToken.ThrowIfCancellationRequested();
            parts.Add(Doc.Text(ctx.KwAt(current.FirstTokenIndex, "IF") + " "));
            var prevPredAliases = ctx.Scope.PushStatementExplicitAliases(current.Predicate);
            try
            {
                parts.Add(expr.FormatBoolean(current.Predicate, scope: null, allowMultiline: true));
            }
            finally
            {
                ctx.Scope.PopStatementExplicitAliases(prevPredAliases);
            }

            var thenFirst = ctx.EffectiveFirstTokenIndex(current.ThenStatement);
            var predTrail = ctx.Stream.TryTakeTrailingLineComment(current.Predicate.LastTokenIndex, thenFirst);
            if (predTrail is not null)
                parts.Add(ctx.TrailingCommentDoc(predTrail));

            var preThenComments = ctx.Stream.TakeLeadingComments(current.Predicate.LastTokenIndex + 1, thenFirst);

            var hasElse = current.ElseStatement is not null;
            var elseFirst = hasElse ? ctx.EffectiveFirstTokenIndex(current.ElseStatement!) : -1;
            var elseIdx = hasElse
                ? ctx.Stream.FindTokenIndex(TSqlTokenType.Else, current.ThenStatement.LastTokenIndex + 1, elseFirst - 1)
                : -1;
            var thenEndExclusive = elseIdx >= 0
                ? elseIdx
                : (stmt.ExtendEndForTruncatedLeaf(current.ThenStatement, current.ThenStatement.LastTokenIndex, ctx.Stream.Count, includeTrailingSemi: true) + 1);

            parts.Add(FormatControlFlowBody(
                current.ThenStatement,
                bodyEndExclusive: thenEndExclusive,
                leadingComments: preThenComments,
                hasFollowingElse: hasElse,
                appendSemicolon: !hasElse && appendSemicolon,
                requireTrailingSemicolon: !hasElse && requireTrailingSemicolon,
                transferredOuterSemicolon: !hasElse && transferredOuterSemicolon,
                transferredOutSemicolon: !hasElse && transferredOutSemicolon));

            if (current.ElseStatement is null)
                break;

            var elseKw = elseIdx >= 0
                ? ctx.KwAt(elseIdx, "ELSE")
                : ctx.Kw(TSqlTokenType.Else, current.ThenStatement.LastTokenIndex + 1, elseFirst - 1, "ELSE");
            parts.Add(Doc.HardLine);

            if (current.ElseStatement is IfStatement elseIf
                && (elseIdx < 0 || !ctx.Stream.HasCommentsInRange(elseIdx + 1, elseIf.FirstTokenIndex - 1)))
            {
                // Preserve `ELSE IF` chain cleanly without wrapping the `IF` inside `ELSE BEGIN IF ... END`!
                parts.Add(Doc.Text(elseKw + " "));
                current = elseIf;
                continue;
            }

            parts.Add(Doc.Text(elseKw));
            var elseTrail = elseIdx >= 0
                ? ctx.Stream.TryTakeTrailingLineComment(elseIdx, elseFirst)
                : null;
            if (elseTrail is not null)
                parts.Add(ctx.TrailingCommentDoc(elseTrail));

            var preElseComments = elseIdx >= 0
                ? ctx.Stream.TakeLeadingComments(elseIdx + 1, elseFirst)
                : [];

            parts.Add(FormatControlFlowBody(
                current.ElseStatement,
                bodyEndExclusive: stmt.ExtendEndForTruncatedLeaf(current.ElseStatement, current.ElseStatement.LastTokenIndex, ctx.Stream.Count, includeTrailingSemi: true) + 1,
                leadingComments: preElseComments,
                hasFollowingElse: false,
                appendSemicolon: appendSemicolon,
                requireTrailingSemicolon: requireTrailingSemicolon,
                transferredOuterSemicolon: transferredOuterSemicolon,
                transferredOutSemicolon: transferredOutSemicolon));
            break;
        }

        return Doc.Concat(parts);
    }

    public Doc FormatWhileStatement(
        WhileStatement whileStmt,
        bool appendSemicolon,
        bool requireTrailingSemicolon,
        bool transferredOuterSemicolon,
        bool transferredOutSemicolon = false)
    {
        var parts = new List<Doc>
        {
            Doc.Text(ctx.KwAt(whileStmt.FirstTokenIndex, "WHILE") + " ")
        };
        var prevWhileAliases = ctx.Scope.PushStatementExplicitAliases(whileStmt.Predicate);
        try
        {
            parts.Add(expr.FormatBoolean(whileStmt.Predicate, scope: null, allowMultiline: true));
        }
        finally
        {
            ctx.Scope.PopStatementExplicitAliases(prevWhileAliases);
        }
        var whileBodyFirst = ctx.EffectiveFirstTokenIndex(whileStmt.Statement);
        var predTrail = ctx.Stream.TryTakeTrailingLineComment(whileStmt.Predicate.LastTokenIndex, whileBodyFirst);
        if (predTrail is not null)
            parts.Add(ctx.TrailingCommentDoc(predTrail));

        var preBodyComments = ctx.Stream.TakeLeadingComments(whileStmt.Predicate.LastTokenIndex + 1, whileBodyFirst);

        parts.Add(FormatControlFlowBody(
            whileStmt.Statement,
            bodyEndExclusive: stmt.ExtendEndForTruncatedLeaf(whileStmt.Statement, whileStmt.Statement.LastTokenIndex, ctx.Stream.Count, includeTrailingSemi: true) + 1,
            leadingComments: preBodyComments,
            hasFollowingElse: false,
            appendSemicolon: appendSemicolon,
            requireTrailingSemicolon: requireTrailingSemicolon,
            transferredOuterSemicolon: transferredOuterSemicolon,
            transferredOutSemicolon: transferredOutSemicolon));
        return Doc.Concat(parts);
    }

    private Doc FormatControlFlowBody(
        TSqlStatement body,
        int bodyEndExclusive,
        IReadOnlyList<TsqlCommentInfo> leadingComments,
        bool hasFollowingElse,
        bool appendSemicolon,
        bool requireTrailingSemicolon,
        bool transferredOuterSemicolon,
        bool transferredOutSemicolon = false)
    {
        var forceMode = ctx.Classes.Rewrite && ctx.IsRuleEnabled("forceBeginEnd") ? ctx.Options.ForceBeginEnd : "preserve";
        var leadingDoc = leadingComments.Count > 0 ? ctx.RenderLeadingComments(leadingComments) : Doc.Empty;

        // `forceBeginEnd: on` wraps every single-statement IF/ELSE/WHILE body in BEGIN ... END
        if (forceMode == "on" && body is not BeginEndBlockStatement)
        {
            var beginKw = ctx.Casing.Keyword("BEGIN", isInserted: true);
            var endKw = ctx.Casing.Keyword("END", isInserted: true);
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", "forceBeginEnd", null, beginKw));
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", "forceBeginEnd", null, endKw));

            var innerDoc = stmt.FormatStatementList([body], ctx.EffectiveFirstTokenIndex(body), bodyEndExclusive, isBatchLevel: false, transferredOutFinalSemicolon: transferredOutSemicolon);
            var endText = appendSemicolon ? endKw + ";" : endKw;

            var blockInner = leadingDoc is EmptyDoc ? innerDoc : Doc.Concat(leadingDoc, innerDoc);
            return Doc.Concat(
                Doc.HardLine,
                Doc.Text(beginKw),
                ctx.Options.IndentBlocks ? Doc.Indent(Doc.Concat(Doc.HardLine, blockInner)) : Doc.Concat(Doc.HardLine, blockInner),
                Doc.HardLine,
                Doc.Text(endText));
        }

        // `forceBeginEnd: removeRedundant` unwraps BEGIN <single-stmt> END when safe (no dangling-else ambiguity
        // across any trailing IF/WHILE chain and no comments attached to BEGIN/END).
        if (forceMode == "removeRedundant"
            && body is BeginEndBlockStatement block
            && block.StatementList?.Statements.Count == 1)
        {
            var single = block.StatementList.Statements[0];
            var endIdx = block.LastTokenIndex;
            var hadEndSemi = ctx.Stream[endIdx].TokenType == TSqlTokenType.Semicolon;
            var endKeywordIdx = hadEndSemi ? ctx.Stream.FindPrevCodeToken(endIdx - 1, block.FirstTokenIndex) : endIdx;
            var singleFirst = ctx.EffectiveFirstTokenIndex(single);
            var hasDanglingElseRisk = hasFollowingElse
                && TsqlStatementPrinter.EndsWithUnmatchedIf(single, ctx, unwrapRedundantBlocks: true);
            var hasBlockComments = ctx.Stream.HasCommentsInRange(block.FirstTokenIndex, singleFirst - 1)
                || (endKeywordIdx > single.LastTokenIndex && ctx.Stream.HasCommentsInRange(single.LastTokenIndex + 1, endKeywordIdx));
            var hasLeadingSemiBeforeBody = ctx.Stream.FindTokenIndex(TSqlTokenType.Semicolon, block.FirstTokenIndex + 1, singleFirst - 1) >= 0;

            if (!hasDanglingElseRisk && !hasBlockComments && !hasLeadingSemiBeforeBody)
            {
                var rawBegin = ctx.Stream[block.FirstTokenIndex].Text ?? "BEGIN";
                var rawEnd = endKeywordIdx >= 0 ? (ctx.Stream[endKeywordIdx].Text ?? "END") : "END";
                ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", "forceBeginEnd", rawBegin, null));
                ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", "forceBeginEnd", rawEnd, null));

                var innerEndBound = endKeywordIdx > single.LastTokenIndex ? endKeywordIdx : single.LastTokenIndex + 1;
                var innerDoc = stmt.FormatStatementList(
                    [single],
                    singleFirst,
                    innerEndBound,
                    isBatchLevel: false,
                    requireFinalSemicolon: requireTrailingSemicolon,
                    transferredFinalSemicolon: transferredOuterSemicolon,
                    disallowLeadingSemicolonWith: true);
                var bodyWithComments = leadingDoc is EmptyDoc ? innerDoc : Doc.Concat(leadingDoc, innerDoc);
                return ctx.Options.IndentBlocks
                    ? Doc.Indent(Doc.Concat(Doc.HardLine, bodyWithComments))
                    : Doc.Concat(Doc.HardLine, bodyWithComments);
            }
        }

        if (body is BeginEndBlockStatement existingBlock)
        {
            var blockDoc = FormatBeginEndBlock(existingBlock, appendSemicolon);
            return leadingDoc is EmptyDoc
                ? Doc.Concat(Doc.HardLine, blockDoc)
                : Doc.Concat(Doc.HardLine, leadingDoc, blockDoc);
        }

        // Plain single statement without BEGIN...END — keep Doc.HardLine INSIDE Doc.Indent so line 1 indents properly!
        var singleDoc = stmt.FormatStatementList(
            [body],
            ctx.EffectiveFirstTokenIndex(body),
            bodyEndExclusive,
            isBatchLevel: false,
            requireFinalSemicolon: requireTrailingSemicolon,
            transferredFinalSemicolon: transferredOuterSemicolon,
            disallowLeadingSemicolonWith: true);
        var wrappedSingle = leadingDoc is EmptyDoc ? singleDoc : Doc.Concat(leadingDoc, singleDoc);
        return ctx.Options.IndentBlocks
            ? Doc.Indent(Doc.Concat(Doc.HardLine, wrappedSingle))
            : Doc.Concat(Doc.HardLine, wrappedSingle);
    }

    public Doc FormatBeginEndBlock(BeginEndBlockStatement block, bool appendSemicolon)
    {
        var endKeywordIdx = ctx.Stream.FindLastCodeBeforeTrailingSemicolons(block.FirstTokenIndex, block.LastTokenIndex);
        if (endKeywordIdx < block.FirstTokenIndex) endKeywordIdx = block.LastTokenIndex;
        var endKw = ctx.KwAt(endKeywordIdx, "END");
        var innerStmts = block.StatementList?.Statements ?? (IList<TSqlStatement>)[];

        Doc headerDoc;
        int bodyStartTokIdx;
        if (block is BeginEndAtomicBlockStatement)
        {
            // Natively compiled `BEGIN ATOMIC WITH (TRANSACTION ISOLATION LEVEL = SNAPSHOT, LANGUAGE = N'us_english') ... END`
            var withOpenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, block.FirstTokenIndex + 1, endKeywordIdx - 1);
            var withCloseIdx = withOpenIdx >= 0 ? FindMatchingCloseParen(withOpenIdx, endKeywordIdx - 1) : -1;
            if (withCloseIdx < 0)
            {
                return ctx.EmitTokenRangePreserving(block.FirstTokenIndex, endKeywordIdx, preserveOriginalLineBreaks: true, preserveOriginalIndent: true);
            }
            headerDoc = ctx.EmitTokenRangePreserving(block.FirstTokenIndex, withCloseIdx, preserveOriginalLineBreaks: false);
            bodyStartTokIdx = withCloseIdx + 1;
        }
        else
        {
            headerDoc = Doc.Text(ctx.KwAt(block.FirstTokenIndex, "BEGIN"));
            bodyStartTokIdx = block.FirstTokenIndex + 1;
        }

        var headerTrail = ctx.Stream.TryTakeTrailingLineComment(bodyStartTokIdx - 1, endKeywordIdx);
        if (headerTrail is not null)
            headerDoc = Doc.Concat(headerDoc, ctx.TrailingCommentDoc(headerTrail));

        var endText = appendSemicolon ? endKw + ";" : endKw;
        if (innerStmts.Count == 0)
        {
            var emptyComments = ctx.Stream.TakeCommentsInRange(bodyStartTokIdx, endKeywordIdx);
            if (emptyComments.Count == 0)
                return Doc.Concat(headerDoc, Doc.HardLine, Doc.Text(endText));
            var commentParts = new List<Doc>();
            for (var ci = 0; ci < emptyComments.Count; ci++)
            {
                if (ci > 0) commentParts.Add(Doc.HardLine);
                commentParts.Add(TsqlDocContext.CommentDoc(emptyComments[ci]));
            }
            var body = Doc.Concat(commentParts);
            return Doc.Concat(
                headerDoc,
                ctx.Options.IndentBlocks ? Doc.Indent(Doc.Concat(Doc.HardLine, body)) : Doc.Concat(Doc.HardLine, body),
                Doc.HardLine,
                Doc.Text(endText));
        }

        var innerDoc = stmt.FormatStatementList(innerStmts, bodyStartTokIdx, endKeywordIdx, isBatchLevel: false);

        return Doc.Concat(
            headerDoc,
            ctx.Options.IndentBlocks ? Doc.Indent(Doc.Concat(Doc.HardLine, innerDoc)) : Doc.Concat(Doc.HardLine, innerDoc),
            Doc.HardLine,
            Doc.Text(endText));
    }

    public Doc FormatTryCatchStatement(TryCatchStatement tc, bool appendSemicolon)
    {
        // Hard invariant: NEVER emit `;` after `END TRY`!
        var tryStmts = tc.TryStatements?.Statements ?? (IList<TSqlStatement>)[];
        var catchStmts = tc.CatchStatements?.Statements ?? (IList<TSqlStatement>)[];

        var endNoSemi = ctx.Stream.FindLastCodeBeforeTrailingSemicolons(tc.FirstTokenIndex, tc.LastTokenIndex);
        var catchTokIdx = endNoSemi;
        var endCatchIdx = ctx.Stream.FindPrevCodeToken(catchTokIdx - 1, tc.FirstTokenIndex);
        if (endCatchIdx < 0) endCatchIdx = Math.Max(tc.FirstTokenIndex, catchTokIdx - 2);

        var tryKwIdx = ctx.Stream.FindNextCodeToken(tc.FirstTokenIndex + 1, endCatchIdx);
        var tryBodyStart = tryKwIdx >= 0 ? tryKwIdx + 1 : tc.FirstTokenIndex + 2;
        var tryEndTok = tryStmts.Count > 0 && tc.TryStatements is not null && tc.TryStatements.LastTokenIndex >= 0
            ? tc.TryStatements.LastTokenIndex + 1
            : tryBodyStart;
        var catchSearchEnd = catchStmts.Count > 0 && tc.CatchStatements is not null && tc.CatchStatements.FirstTokenIndex >= 0
            ? tc.CatchStatements.FirstTokenIndex
            : endCatchIdx;

        var beginTry = ctx.KwPhrase(tc.FirstTokenIndex, tryKwIdx >= 0 ? tryKwIdx : Math.Min(tc.FirstTokenIndex + 4, endCatchIdx), "BEGIN TRY");
        var endTryIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.End, tryEndTok, catchSearchEnd - 1);
        var endTryKwIdx = endTryIdx >= 0 ? ctx.Stream.FindNextCodeToken(endTryIdx + 1, catchSearchEnd) : -1;
        var beginCatchIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Begin, Math.Max(tryEndTok, (endTryKwIdx >= 0 ? endTryKwIdx : endTryIdx) + 1), catchSearchEnd - 1);
        var catchKwIdx = beginCatchIdx >= 0 ? ctx.Stream.FindNextCodeToken(beginCatchIdx + 1, catchSearchEnd) : -1;

        var endTry = ctx.KwPhrase(endTryIdx >= 0 ? endTryIdx : tryEndTok, endTryKwIdx >= 0 ? endTryKwIdx : (beginCatchIdx >= 0 ? beginCatchIdx - 1 : catchSearchEnd), "END TRY");
        var beginCatch = ctx.KwPhrase(beginCatchIdx >= 0 ? beginCatchIdx : tryEndTok, catchKwIdx >= 0 ? catchKwIdx : catchSearchEnd, "BEGIN CATCH");
        var endCatch = ctx.KwPhrase(endCatchIdx, catchTokIdx, "END CATCH") + (appendSemicolon ? ";" : "");

        var tryTrail = tryKwIdx >= 0 ? ctx.Stream.TryTakeTrailingLineComment(tryKwIdx, endTryIdx >= 0 ? endTryIdx : endCatchIdx) : null;
        var endTryTrail = endTryKwIdx >= 0 ? ctx.Stream.TryTakeTrailingLineComment(endTryKwIdx, beginCatchIdx >= 0 ? beginCatchIdx : endCatchIdx) : null;
        var betweenTryAndCatchComments = endTryKwIdx >= 0 && beginCatchIdx > endTryKwIdx + 1
            ? ctx.Stream.TakeCommentsInRange(endTryKwIdx + 1, beginCatchIdx)
            : [];
        var beginCatchTrail = catchKwIdx >= 0 ? ctx.Stream.TryTakeTrailingLineComment(catchKwIdx, endCatchIdx) : null;

        var catchBodyStart = catchKwIdx >= 0 ? catchKwIdx + 1 : catchSearchEnd;

        Doc tryBody;
        if (tryStmts.Count > 0)
        {
            tryBody = stmt.FormatStatementList(tryStmts, tryBodyStart, endTryIdx >= 0 ? endTryIdx : tryEndTok, isBatchLevel: false);
        }
        else
        {
            var emptyTryComments = ctx.Stream.TakeCommentsInRange(tryBodyStart, endTryIdx >= 0 ? endTryIdx : endCatchIdx);
            tryBody = FormatStandaloneBlockComments(emptyTryComments);
        }

        Doc catchBody;
        if (catchStmts.Count > 0)
        {
            catchBody = stmt.FormatStatementList(catchStmts, catchBodyStart, endCatchIdx, isBatchLevel: false);
        }
        else
        {
            var emptyCatchComments = ctx.Stream.TakeCommentsInRange(catchBodyStart, endCatchIdx);
            catchBody = FormatStandaloneBlockComments(emptyCatchComments);
        }

        var parts = new List<Doc> { Doc.Text(beginTry) };
        if (tryTrail is not null)
            parts.Add(ctx.TrailingCommentDoc(tryTrail));
        if (tryBody is not EmptyDoc)
            parts.Add(ctx.Options.IndentBlocks ? Doc.Indent(Doc.Concat(Doc.HardLine, tryBody)) : Doc.Concat(Doc.HardLine, tryBody));
        parts.Add(Doc.HardLine);
        parts.Add(Doc.Text(endTry));
        if (endTryTrail is not null)
            parts.Add(ctx.TrailingCommentDoc(endTryTrail));
        foreach (var bc in betweenTryAndCatchComments)
        {
            var blanks = Math.Min(bc.BlankLinesBefore, ctx.Options.MaxBlankLines);
            parts.Add(blanks > 0 ? Doc.BlankLines(blanks) : Doc.HardLine);
            parts.Add(TsqlDocContext.CommentDoc(bc));
        }
        parts.Add(Doc.HardLine);
        parts.Add(Doc.Text(beginCatch));
        if (beginCatchTrail is not null)
            parts.Add(ctx.TrailingCommentDoc(beginCatchTrail));
        if (catchBody is not EmptyDoc)
            parts.Add(ctx.Options.IndentBlocks ? Doc.Indent(Doc.Concat(Doc.HardLine, catchBody)) : Doc.Concat(Doc.HardLine, catchBody));
        parts.Add(Doc.HardLine);
        parts.Add(Doc.Text(endCatch));

        return Doc.Concat(parts);
    }

    private static Doc FormatStandaloneBlockComments(IReadOnlyList<TsqlCommentInfo> comments)
    {
        if (comments.Count == 0) return Doc.Empty;
        var list = new List<Doc>(comments.Count * 2);
        for (var i = 0; i < comments.Count; i++)
        {
            if (i > 0) list.Add(Doc.HardLine);
            list.Add(TsqlDocContext.CommentDoc(comments[i]));
        }
        return Doc.Concat(list);
    }

    // ── Transactions (`tsqlSynTran`) ──

    public Doc FormatTransactionStatement(TransactionStatement tran, string verb)
    {
        var endNoSemi = ctx.Stream.FindLastCodeBeforeTrailingSemicolons(tran.FirstTokenIndex, tran.LastTokenIndex);
        var verbKw = ctx.KwAt(tran.FirstTokenIndex, verb);
        var tranIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Transaction, tran.FirstTokenIndex, endNoSemi);
        if (tranIdx < 0) tranIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Tran, tran.FirstTokenIndex, endNoSemi);

        var parts = new List<Doc> { Doc.Text(verbKw) };
        var lastEmittedIdx = tran.FirstTokenIndex;

        if (tran is BeginTransactionStatement { Distributed: true })
        {
            var distSearchEnd = tranIdx >= 0 ? tranIdx - 1 : endNoSemi;
            var distKw = ctx.Kw(TSqlTokenType.Distributed, tran.FirstTokenIndex + 1, distSearchEnd, "DISTRIBUTED");
            parts.Add(Doc.Text(" " + distKw));
            var distIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Distributed, tran.FirstTokenIndex + 1, distSearchEnd);
            if (distIdx >= 0) lastEmittedIdx = distIdx;
        }

        if (tranIdx >= 0)
        {
            var rawTran = ctx.Stream[tranIdx].Text ?? "TRANSACTION";
            var norm = ctx.NormalizeSynonym(rawTran, ctx.Options.TsqlSynTran, "tsqlSynTran", "TRANSACTION", "TRAN");
            parts.Add(Doc.Text(" " + norm));
            lastEmittedIdx = tranIdx;
        }
        if (tran.Name is not null)
        {
            parts.Add(Doc.Text(" " + ctx.Stream.GetRawSlice(tran.Name.FirstTokenIndex, tran.Name.LastTokenIndex)));
            lastEmittedIdx = Math.Max(lastEmittedIdx, tran.Name.LastTokenIndex);
        }
        if (tran is BeginTransactionStatement bt && bt.MarkDescription is not null)
        {
            var markStart = lastEmittedIdx + 1;
            parts.Add(Doc.Text(" " + ctx.KwPhrase(markStart, bt.MarkDescription.FirstTokenIndex - 1, "WITH MARK") + " "));
            parts.Add(expr.FormatScalar(bt.MarkDescription, scope: null));
            lastEmittedIdx = Math.Max(lastEmittedIdx, bt.MarkDescription.LastTokenIndex);
        }
        // Preserve any remaining unmodeled options (e.g. `WITH (DELAYED_DURABILITY = ON)` on COMMIT TRANSACTION)
        if (lastEmittedIdx < endNoSemi && ctx.Stream.FindNextCodeToken(lastEmittedIdx + 1, endNoSemi + 1) >= 0)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(ctx.EmitTokenRangePreserving(lastEmittedIdx + 1, endNoSemi, preserveOriginalLineBreaks: false));
        }
        return Doc.Concat(parts);
    }

    // ── EXEC / EXECUTE (`tsqlSynExec`, `tsqlProcParamAlign`, named param preservation) ──

    public Doc FormatExecuteStatement(ExecuteStatement execStmt)
    {
        var spec = execStmt.ExecuteSpecification;
        var endNoSemi = ctx.Stream.FindLastCodeBeforeTrailingSemicolons(execStmt.FirstTokenIndex, execStmt.LastTokenIndex);

        var specDoc = FormatExecuteSpecification(spec);
        if (execStmt.Options is { Count: > 0 } && execStmt.Options[0].FirstTokenIndex > spec.LastTokenIndex)
        {
            var withIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.With, spec.LastTokenIndex + 1, execStmt.Options[0].FirstTokenIndex - 1);
            var tailStart = withIdx >= 0 ? withIdx : execStmt.Options[0].FirstTokenIndex;
            var tailDoc = ctx.EmitTokenRangePreserving(tailStart, endNoSemi, preserveOriginalLineBreaks: false);
            return Doc.Concat(specDoc, Doc.HardLine, tailDoc);
        }

        if (endNoSemi > spec.LastTokenIndex && ctx.Stream.FindNextCodeToken(spec.LastTokenIndex + 1, endNoSemi + 1) >= 0)
        {
            var tailDoc = ctx.EmitTokenRangePreserving(spec.LastTokenIndex + 1, endNoSemi, preserveOriginalLineBreaks: false);
            return Doc.Concat(specDoc, Doc.Text(" "), tailDoc);
        }

        return specDoc;
    }

    private Doc FormatExecuteSpecification(ExecuteSpecification spec)
    {
        if (spec.ExecutableEntity is not ExecutableProcedureReference procRef
            || spec.ExecuteContext is not null
            || spec.LinkedServer is not null)
        {
            var endIdx = spec.LastTokenIndex;
            if (endIdx >= spec.FirstTokenIndex && ctx.Stream[endIdx].TokenType == TSqlTokenType.Semicolon) endIdx--;
            return ctx.EmitTokenRangePreserving(spec.FirstTokenIndex, endIdx, preserveOriginalLineBreaks: false);
        }

        var parts = new List<Doc>();
        var firstTok = ctx.Stream[spec.FirstTokenIndex];
        if (firstTok.TokenType is TSqlTokenType.Exec or TSqlTokenType.Execute)
        {
            var execKw = ctx.NormalizeSynonym(firstTok.Text ?? "EXEC", ctx.Options.TsqlSynExec, "tsqlSynExec", "EXECUTE", "EXEC");
            parts.Add(Doc.Text(execKw + " "));
        }

        if (spec.Variable is not null)
        {
            parts.Add(Doc.Text(ctx.Casing.Variable(spec.Variable.Name)));
            parts.Add(ctx.FormatBinaryOp("=", "assignment", rightStartsWithUnaryMinus: false));
        }

        if (procRef.ProcedureReference.ProcedureVariable is not null)
        {
            parts.Add(Doc.Text(ctx.Casing.Variable(procRef.ProcedureReference.ProcedureVariable.Name)));
        }
        else if (procRef.ProcedureReference.ProcedureReference is { } pr)
        {
            parts.Add(Doc.Text(stmt.FormatSchemaObjectName(pr.Name, isDdl: false, scope: null)));
            if (pr.Number is not null)
                parts.Add(Doc.Text(";" + pr.Number.Value));
        }

        var execParams = procRef.Parameters;
        if (execParams is { Count: > 0 })
        {
            var allNamed = execParams.All(p => p.Variable is not null);
            var commaPos = ctx.ResolveCommaPos("procParams");
            if (ctx.Options.TsqlProcParamAlign && allNamed && execParams.Count > 1)
            {
                var rows = new List<AlignRow>(execParams.Count + 4);
                var cursor = procRef.ProcedureReference.LastTokenIndex + 1;
                for (var i = 0; i < execParams.Count; i++)
                {
                    var p = execParams[i];
                    var isLast = i == execParams.Count - 1;
                    var leading = ctx.Stream.TakeLeadingComments(cursor, p.FirstTokenIndex);
                    var hasBlankBefore = i > 0 && ctx.Stream.CountBlankLinesBetween(execParams[i - 1].LastTokenIndex, p.FirstTokenIndex) > 0;
                    var nextBound = i + 1 < execParams.Count ? execParams[i + 1].FirstTokenIndex : spec.LastTokenIndex + 1;
                    var trail = ctx.Stream.TryTakeTrailingCommentAfterOptionalComma(p.LastTokenIndex, nextBound);

                    if (hasBlankBefore && ctx.Options.MaxBlankLines > 0)
                        rows.Add(new AlignBreakRow(IsBlankLine: true));
                    foreach (var lc in leading)
                        rows.Add(new AlignBreakRow(IsBlankLine: false, CommentText: lc.FormattedText));

                    // CRITICAL: Named EXEC parameter label `@Param` is NEVER re-cased!
                    var paramLabel = p.Variable!.Name;
                    var valText = FormatExecuteParamValue(p);
                    var leftCell = commaPos == "leading" && i > 0 ? (ctx.Options.CommaSpacing == "none" ? "," : ", ") + paramLabel : paramLabel;
                    var rightCell = commaPos != "leading" && !isLast ? valText + "," : valText;
                    rows.Add(new AlignDataRow(leftCell, "=", rightCell, trail?.FormattedText, ctx.Options.TrailCommentGap));
                    cursor = p.LastTokenIndex + 1;
                }
                parts.Add(Doc.Indent(Doc.Concat(Doc.HardLine, Doc.AlignTable(rows))));
            }
            else if (execParams.Count == 1)
            {
                parts.Add(Doc.Text(" " + FormatExecuteParamFull(execParams[0])));
            }
            else
            {
                var items = new List<TsqlListItem>(execParams.Count);
                var cursor = procRef.ProcedureReference.LastTokenIndex + 1;
                for (var i = 0; i < execParams.Count; i++)
                {
                    var p = execParams[i];
                    var leading = ctx.Stream.TakeLeadingComments(cursor, p.FirstTokenIndex);
                    var nextBound = i + 1 < execParams.Count ? execParams[i + 1].FirstTokenIndex : spec.LastTokenIndex + 1;
                    var trail = ctx.Stream.TryTakeTrailingCommentAfterOptionalComma(p.LastTokenIndex, nextBound);
                    items.Add(new TsqlListItem(Doc.Text(FormatExecuteParamFull(p)), p.FirstTokenIndex, p.LastTokenIndex, trail, leading));
                    cursor = p.LastTokenIndex + 1;
                }
                var listDoc = ctx.FormatCanonicalList(items, "inlineIfFits", 3, "procParams", procRef.FirstTokenIndex);
                parts.Add(Doc.Group(Doc.Indent(Doc.Concat(Doc.Line, listDoc))));
            }
        }

        return Doc.Concat(parts);
    }

    private string FormatExecuteParamFull(ExecuteParameter p)
    {
        var val = FormatExecuteParamValue(p);
        if (p.Variable is null) return val;
        // Named parameter label `@Param` NEVER re-cased!
        var op = ctx.FormatBinaryOpText("=", "assignment", rightStartsWithUnaryMinus: false);
        return $"{p.Variable.Name}{op}{val}";
    }

    private string FormatExecuteParamValue(ExecuteParameter p)
    {
        var valText = p.ParameterValue is null
            ? ctx.Kw(TSqlTokenType.Default, p.FirstTokenIndex, p.LastTokenIndex, "DEFAULT")
            : ctx.PrintInline(expr.FormatScalar(p.ParameterValue, scope: null));
        if (p.IsOutput)
        {
            var outTok = ctx.Stream[p.LastTokenIndex].Text ?? "OUTPUT";
            valText += " " + ctx.Casing.Keyword(outTok);
        }
        return valText;
    }

    // ── CREATE TABLE (`ddlOpenParen`, `indentDdlCols`, `alignDdl`, `ddlConstraintLayout`) ──

    public Doc FormatCreateTableStatement(CreateTableStatement createTbl)
    {
        var endNoSemi = ctx.Stream.FindLastCodeBeforeTrailingSemicolons(createTbl.FirstTokenIndex, createTbl.LastTokenIndex);

        // AS FILETABLE has no column list definition — preserve whole statement cleanly
        if (createTbl.Definition is null)
            return ctx.EmitTokenRangePreserving(createTbl.FirstTokenIndex, endNoSemi, preserveOriginalLineBreaks: false);

        var createKw = ctx.KwPhrase(createTbl.FirstTokenIndex, createTbl.SchemaObjectName.FirstTokenIndex - 1, "CREATE TABLE");
        var tblName = stmt.FormatSchemaObjectName(createTbl.SchemaObjectName, isDdl: true, scope: null);
        var openParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, createTbl.SchemaObjectName.LastTokenIndex + 1, endNoSemi);
        var defCloseParen = FindMatchingCloseParen(openParenIdx, endNoSemi);
        var defDoc = FormatTableDefinition(createTbl.Definition, createTbl.SchemaObjectName.LastTokenIndex, defCloseParen >= 0 ? defCloseParen : endNoSemi);
        var afterDefStart = defCloseParen >= 0 ? defCloseParen + 1 : createTbl.Definition.LastTokenIndex + 1;
        if (afterDefStart <= endNoSemi && ctx.Stream.FindNextCodeToken(afterDefStart, endNoSemi + 1) >= 0)
        {
            var tailDoc = ctx.EmitTokenRangePreserving(afterDefStart, endNoSemi, preserveOriginalLineBreaks: false);
            return Doc.Concat(Doc.Text($"{createKw} {tblName}"), defDoc, Doc.Text(" "), tailDoc);
        }

        return Doc.Concat(Doc.Text($"{createKw} {tblName}"), defDoc);
    }

    private int FindMatchingCloseParen(int openParenIdx, int maxIdx)
    {
        if (openParenIdx < 0 || openParenIdx > maxIdx) return -1;
        var depth = 0;
        var hi = Math.Min(maxIdx, ctx.Stream.Count - 1);
        for (var i = openParenIdx; i <= hi; i++)
        {
            var tt = ctx.Stream[i].TokenType;
            if (tt == TSqlTokenType.LeftParenthesis) depth++;
            else if (tt == TSqlTokenType.RightParenthesis)
            {
                depth--;
                if (depth == 0) return i;
            }
        }
        return -1;
    }

    private Doc FormatTableDefinition(TableDefinition def, int beforeParenTokIdx, int parentEndTokIdx)
    {
        var openParenDoc = ctx.Options.DdlOpenParen == "newLine"
            ? Doc.Concat(Doc.HardLine, Doc.Text("("))
            : Doc.Text(" (");

        var searchBound = Math.Max(def.LastTokenIndex, parentEndTokIdx);
        var openParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, beforeParenTokIdx + 1, searchBound);
        var closeParenIdx = openParenIdx >= 0 ? FindMatchingCloseParen(openParenIdx, Math.Max(searchBound, ctx.Stream.Count - 1)) : -1;
        if (openParenIdx < 0 || closeParenIdx < 0)
        {
            return ctx.EmitTokenRangePreserving(def.FirstTokenIndex, searchBound, preserveOriginalLineBreaks: false);
        }

        // Split table definition body strictly at top-level commas between `(` and `)` directly from the token stream
        // so ScriptDom bugs with short FirstTokenIndex/LastTokenIndex (temporal `PERIOD FOR SYSTEM_TIME (`, `HIDDEN`,
        // `ENCRYPTED WITH (... ALGORITHM = '...')`, `MASKED WITH (FUNCTION = '...')`, inline `INDEX ... NONCLUSTERED`)
        // can NEVER drop a single token!
        var itemSlices = SplitTopLevelCommaItems(openParenIdx + 1, closeParenIdx - 1);
        var colDefs = def.ColumnDefinitions;
        var firstConstraintStart = def.TableConstraints.Count > 0 ? def.TableConstraints.Min(c => c.FirstTokenIndex) : int.MaxValue;
        var commaPos = ctx.ResolveCommaPos("ddl");

        var rows = new List<AlignRow>(itemSlices.Count + 4);
        var plainItems = new List<TsqlListItem>(itemSlices.Count);
        var canAlignDdl = ctx.Options.AlignDdl && colDefs.Count > 1;
        var cursor = openParenIdx + 1;

        for (var idx = 0; idx < itemSlices.Count; idx++)
        {
            var (itemStart, itemEnd) = itemSlices[idx];
            var isLast = idx == itemSlices.Count - 1;
            var leading = ctx.Stream.TakeLeadingComments(cursor, itemStart);
            var hasBlankBefore = idx > 0 && ctx.Stream.CountBlankLinesBetween(itemSlices[idx - 1].End, itemStart) > 0;
            var nextBound = idx + 1 < itemSlices.Count ? itemSlices[idx + 1].Start : closeParenIdx;
            var trail = ctx.Stream.TryTakeTrailingCommentAfterOptionalComma(itemEnd, nextBound);

            // Match this token slice to its ColumnDefinition if one starts inside [itemStart..itemEnd]
            ColumnDefinition? matchedCol = null;
            for (var c = 0; c < colDefs.Count; c++)
            {
                if (colDefs[c].FirstTokenIndex >= itemStart && colDefs[c].FirstTokenIndex <= itemEnd)
                {
                    matchedCol = colDefs[c];
                    break;
                }
            }

            if (matchedCol is { } cd && cd.FirstTokenIndex == itemStart)
            {
                // DDL column definition: NEVER mutated by identCase! Use real `itemEnd` so HIDDEN / ENCRYPTED / MASKED never truncate.
                var colName = ctx.Identifiers.FormatIdentifier(cd.ColumnIdentifier, TsqlIdentifierRole.DdlDefinition);
                var typeStr = cd.DataType is not null ? ctx.PrintInline(expr.FormatDataType(cd.DataType)) : "";
                var restDoc = FormatColumnDefinitionTailDoc(cd, itemEnd);
                var hasMultilineTail = restDoc is not null && restDoc.HasForcedBreak;
                var restStr = restDoc is not null && !hasMultilineTail ? ctx.PrintInline(restDoc) : "";
                var rhs = string.IsNullOrEmpty(restStr) ? typeStr : (string.IsNullOrEmpty(typeStr) ? restStr : $"{typeStr} {restStr}");

                if (hasMultilineTail || rhs.Contains('\n'))
                {
                    canAlignDdl = false;
                }
                else if (canAlignDdl)
                {
                    if (hasBlankBefore && ctx.Options.MaxBlankLines > 0)
                        rows.Add(new AlignBreakRow(IsBlankLine: true));
                    foreach (var lc in leading)
                        rows.Add(new AlignBreakRow(IsBlankLine: false, CommentText: lc.FormattedText));

                    var leftCell = commaPos == "leading" && idx > 0 ? (ctx.Options.CommaSpacing == "none" ? "," : ", ") + colName : colName;
                    var rightCell = commaPos != "leading" && !isLast ? rhs + "," : rhs;
                    rows.Add(new AlignDataRow(leftCell, "", rightCell, trail?.FormattedText, ctx.Options.TrailCommentGap));
                }

                Doc itemDoc;
                if (hasMultilineTail && restDoc is not null)
                {
                    var head = string.IsNullOrEmpty(typeStr) ? colName : $"{colName} {typeStr}";
                    itemDoc = Doc.Concat(Doc.Text(head), restDoc);
                }
                else
                {
                    itemDoc = string.IsNullOrEmpty(rhs) ? Doc.Text(colName) : Doc.Text($"{colName} {rhs}");
                }
                plainItems.Add(new TsqlListItem(itemDoc, itemStart, itemEnd, trail, leading, hasBlankBefore));
            }
            else
            {
                // Table constraint, inline index (`INDEX ix NONCLUSTERED (...)`), or `PERIOD FOR SYSTEM_TIME (...)`
                // emitted across its full exact token span `[itemStart..itemEnd]`.
                var isFirstConstraint = firstConstraintStart >= itemStart && firstConstraintStart <= itemEnd;
                var cText = ctx.PrintInline(ctx.EmitTokenRangePreserving(itemStart, itemEnd, preserveOriginalLineBreaks: false));
                if (cText.Contains('\n'))
                {
                    canAlignDdl = false;
                }
                else if (canAlignDdl)
                {
                    rows.Add(new AlignBreakRow(IsBlankLine: (isFirstConstraint && ctx.Options.DdlConstraintLayout == "newLine") || (hasBlankBefore && ctx.Options.MaxBlankLines > 0)));
                    foreach (var lc in leading)
                        rows.Add(new AlignBreakRow(IsBlankLine: false, CommentText: lc.FormattedText));
                    var leftCell = commaPos == "leading" && idx > 0 ? (ctx.Options.CommaSpacing == "none" ? "," : ", ") + cText : cText;
                    if (commaPos != "leading" && !isLast) leftCell += ",";
                    rows.Add(new AlignDataRow(leftCell, "", "", trail?.FormattedText, ctx.Options.TrailCommentGap));
                    rows.Add(new AlignBreakRow(IsBlankLine: false));
                }
                plainItems.Add(new TsqlListItem(Doc.Text(cText), itemStart, itemEnd, trail, leading, hasBlankBefore));
            }

            cursor = itemEnd + 1;
        }

        var trailingBeforeClose = ctx.Stream.TakeLeadingComments(cursor, closeParenIdx);
        if (canAlignDdl && trailingBeforeClose.Count > 0)
        {
            foreach (var tc in trailingBeforeClose)
                rows.Add(new AlignBreakRow(IsBlankLine: false, CommentText: tc.FormattedText));
        }

        Doc bodyDoc = canAlignDdl
            ? Doc.AlignTable(rows)
            : ctx.FormatCanonicalList(plainItems, "alwaysBreak", 1, "ddl", beforeParenTokIdx);
        if (!canAlignDdl && trailingBeforeClose.Count > 0)
        {
            var tParts = new List<Doc> { bodyDoc };
            foreach (var tc in trailingBeforeClose)
            {
                tParts.Add(Doc.HardLine);
                tParts.Add(TsqlDocContext.CommentDoc(tc));
            }
            bodyDoc = Doc.Concat(tParts);
        }

        var indented = ctx.Options.IndentDdlCols
            ? Doc.Indent(Doc.Concat(Doc.HardLine, bodyDoc))
            : Doc.Concat(Doc.HardLine, bodyDoc);

        return Doc.Concat(openParenDoc, indented, Doc.HardLine, Doc.Text(")"));
    }

    private List<(int Start, int End)> SplitTopLevelCommaItems(int startIdx, int endInclusive)
    {
        var slices = new List<(int Start, int End)>();
        var hi = Math.Min(endInclusive, ctx.Stream.Count - 1);
        var depth = 0;
        var itemStart = -1;
        var itemEnd = -1;

        for (var i = Math.Max(0, startIdx); i <= hi; i++)
        {
            var tt = ctx.Stream[i].TokenType;
            if (TsqlTokenStream.IsTrivia(tt) || TsqlTokenStream.IsComment(tt)) continue;
            if (tt == TSqlTokenType.Comma && depth == 0)
            {
                if (itemStart >= 0) slices.Add((itemStart, itemEnd));
                itemStart = -1;
                itemEnd = -1;
                continue;
            }
            if (tt == TSqlTokenType.LeftParenthesis) depth++;
            else if (tt == TSqlTokenType.RightParenthesis && depth > 0) depth--;

            if (itemStart < 0) itemStart = i;
            itemEnd = i;
        }
        if (itemStart >= 0) slices.Add((itemStart, itemEnd));
        return slices;
    }

    private Doc? FormatColumnDefinitionTailDoc(ColumnDefinition cd, int effectiveEndTokIdx)
    {
        var realEnd = Math.Max(cd.LastTokenIndex, effectiveEndTokIdx);
        if (cd.DataType is null)
        {
            if (cd.ComputedColumnExpression is not null)
            {
                var asKw = ctx.AsAt(cd.ColumnIdentifier.LastTokenIndex + 1, cd.ComputedColumnExpression.FirstTokenIndex - 1);
                var exprText = ctx.PrintInline(expr.FormatScalar(cd.ComputedColumnExpression, scope: null));
                var afterExpr = cd.ComputedColumnExpression.LastTokenIndex + 1;
                if (afterExpr <= realEnd && ctx.Stream.FindNextCodeToken(afterExpr, realEnd + 1) >= 0)
                {
                    var extra = ctx.PrintInline(ctx.EmitTokenRangePreserving(afterExpr, realEnd, preserveOriginalLineBreaks: false)).Trim();
                    if (!string.IsNullOrEmpty(extra))
                        return Doc.Text($"{asKw} {exprText} {extra}");
                }
                return Doc.Text($"{asKw} {exprText}");
            }
            return null;
        }
        var start = cd.DataType.LastTokenIndex + 1;
        if (start > realEnd) return null;

        if (ctx.Options.DdlConstraintLayout == "newLine" && cd.Constraints is { Count: > 0 })
        {
            var firstConstraintStart = cd.Constraints[0].FirstTokenIndex;
            var parts = new List<Doc>();
            if (firstConstraintStart > start)
            {
                var pre = ctx.PrintInline(ctx.EmitTokenRangePreserving(start, firstConstraintStart - 1, preserveOriginalLineBreaks: false)).Trim();
                if (!string.IsNullOrEmpty(pre))
                    parts.Add(Doc.Text(" " + pre));
            }
            var constraintLines = new List<Doc>();
            for (var i = 0; i < cd.Constraints.Count; i++)
            {
                var c = cd.Constraints[i];
                var segEnd = i + 1 < cd.Constraints.Count ? cd.Constraints[i + 1].FirstTokenIndex - 1 : realEnd;
                var seg = ctx.PrintInline(ctx.EmitTokenRangePreserving(c.FirstTokenIndex, segEnd, preserveOriginalLineBreaks: false)).Trim();
                constraintLines.Add(Doc.HardLine);
                constraintLines.Add(Doc.Text(seg));
            }
            parts.Add(Doc.Indent(Doc.Concat(constraintLines)));
            return Doc.Concat(parts);
        }

        var preserveBreaks = ctx.Options.DdlConstraintLayout == "preserve"
            && ctx.Stream.HasNewlineBetween(cd.DataType.LastTokenIndex, realEnd);
        if (preserveBreaks)
        {
            var rawDoc = ctx.EmitTokenRangePreserving(start, realEnd, preserveOriginalLineBreaks: true);
            return Doc.Indent(Doc.Concat(Doc.HardLine, rawDoc));
        }

        var rawTail = ctx.PrintInline(ctx.EmitTokenRangePreserving(start, realEnd, preserveOriginalLineBreaks: false)).Trim();
        return string.IsNullOrEmpty(rawTail) ? null : Doc.Text(rawTail);
    }

    // ── CREATE / ALTER / CREATE OR ALTER PROCEDURE (`tsqlSynProc`, `indentProcParams`, `tsqlProcParamAlign`) ──

    public Doc FormatProcedureStatement(ProcedureStatementBody proc)
    {
        var endNoSemi = ctx.Stream.FindLastCodeBeforeTrailingSemicolons(proc.FirstTokenIndex, proc.LastTokenIndex);

        var procIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Procedure, proc.FirstTokenIndex, proc.ProcedureReference.FirstTokenIndex - 1);
        if (procIdx < 0) procIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Proc, proc.FirstTokenIndex, proc.ProcedureReference.FirstTokenIndex - 1);
        var verbFallback = proc switch
        {
            CreateProcedureStatement => "CREATE",
            AlterProcedureStatement => "ALTER",
            CreateOrAlterProcedureStatement => "CREATE OR ALTER",
            _ => "CREATE"
        };
        var verbKw = ctx.KwPhrase(proc.FirstTokenIndex, procIdx >= 0 ? procIdx - 1 : proc.ProcedureReference.FirstTokenIndex - 1, verbFallback);
        var rawProc = procIdx >= 0 ? (ctx.Stream[procIdx].Text ?? "PROCEDURE") : "PROCEDURE";
        var procKw = ctx.NormalizeSynonym(rawProc, ctx.Options.TsqlSynProc, "tsqlSynProc", "PROCEDURE", "PROC");

        var procName = stmt.FormatSchemaObjectName(proc.ProcedureReference.Name, isDdl: true, scope: null);
        if (proc.ProcedureReference.Number is not null)
            procName += ";" + proc.ProcedureReference.Number.Value;

        var parts = new List<Doc> { Doc.Text($"{verbKw} {procKw} {procName}") };

        var afterHeaderIdx = proc.ProcedureReference.LastTokenIndex;
        if (proc.Parameters is { Count: > 0 })
        {
            var openParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, proc.ProcedureReference.LastTokenIndex + 1, proc.Parameters[0].FirstTokenIndex - 1);
            var hasParens = openParenIdx >= 0;
            var closeParenIdx = hasParens
                ? ctx.Stream.FindTokenIndex(TSqlTokenType.RightParenthesis, proc.Parameters[^1].LastTokenIndex + 1, endNoSemi)
                : -1;
            afterHeaderIdx = closeParenIdx >= 0 ? closeParenIdx : proc.Parameters[^1].LastTokenIndex;

            var commaPos = ctx.ResolveCommaPos("procParams");
            Doc paramsDoc;
            if (ctx.Options.TsqlProcParamAlign && proc.Parameters.Count > 1)
            {
                var rows = new List<AlignRow>(proc.Parameters.Count + 4);
                var cursor = hasParens ? openParenIdx + 1 : proc.ProcedureReference.LastTokenIndex + 1;
                for (var i = 0; i < proc.Parameters.Count; i++)
                {
                    var p = proc.Parameters[i];
                    var isLast = i == proc.Parameters.Count - 1;
                    var leading = ctx.Stream.TakeLeadingComments(cursor, p.FirstTokenIndex);
                    var hasBlankBefore = i > 0 && ctx.Stream.CountBlankLinesBetween(proc.Parameters[i - 1].LastTokenIndex, p.FirstTokenIndex) > 0;
                    var nextBound = i + 1 < proc.Parameters.Count ? proc.Parameters[i + 1].FirstTokenIndex : endNoSemi + 1;
                    var trail = ctx.Stream.TryTakeTrailingCommentAfterOptionalComma(p.LastTokenIndex, nextBound);

                    if (hasBlankBefore && ctx.Options.MaxBlankLines > 0)
                        rows.Add(new AlignBreakRow(IsBlankLine: true));
                    foreach (var lc in leading)
                        rows.Add(new AlignBreakRow(IsBlankLine: false, CommentText: lc.FormattedText));

                    // CRITICAL: Stored procedure parameter names NEVER mutated by identCase or varCase!
                    var name = p.VariableName.Value;
                    var typeAndDef = FormatProcParamTypeAndDefault(p);
                    var leftCell = commaPos == "leading" && i > 0 ? (ctx.Options.CommaSpacing == "none" ? "," : ", ") + name : name;
                    var rightCell = commaPos != "leading" && !isLast ? typeAndDef + "," : typeAndDef;
                    rows.Add(new AlignDataRow(leftCell, "", rightCell, trail?.FormattedText, ctx.Options.TrailCommentGap));
                    cursor = p.LastTokenIndex + 1;
                }
                paramsDoc = Doc.AlignTable(rows);
            }
            else
            {
                var items = new List<TsqlListItem>(proc.Parameters.Count);
                var cursor = hasParens ? openParenIdx + 1 : proc.ProcedureReference.LastTokenIndex + 1;
                for (var i = 0; i < proc.Parameters.Count; i++)
                {
                    var p = proc.Parameters[i];
                    var leading = ctx.Stream.TakeLeadingComments(cursor, p.FirstTokenIndex);
                    var nextBound = i + 1 < proc.Parameters.Count ? proc.Parameters[i + 1].FirstTokenIndex : endNoSemi + 1;
                    var trail = ctx.Stream.TryTakeTrailingCommentAfterOptionalComma(p.LastTokenIndex, nextBound);
                    items.Add(new TsqlListItem(Doc.Text($"{p.VariableName.Value} {FormatProcParamTypeAndDefault(p)}"), p.FirstTokenIndex, p.LastTokenIndex, trail, leading));
                    cursor = p.LastTokenIndex + 1;
                }
                paramsDoc = ctx.FormatCanonicalList(items, "alwaysBreak", 1, "procParams", proc.ProcedureReference.LastTokenIndex);
            }

            if (hasParens)
            {
                parts.Add(Doc.Text(" ("));
                parts.Add(ctx.Options.IndentProcParams
                    ? Doc.Indent(Doc.Concat(Doc.HardLine, paramsDoc))
                    : Doc.Concat(Doc.HardLine, paramsDoc));
                parts.Add(Doc.HardLine);
                parts.Add(Doc.Text(")"));
            }
            else
            {
                parts.Add(ctx.Options.IndentProcParams
                    ? Doc.Indent(Doc.Concat(Doc.HardLine, paramsDoc))
                    : Doc.Concat(Doc.HardLine, paramsDoc));
            }
        }

        // Find the `AS` token that separates procedure header/options from body (skipping any `AS` inside `WITH EXECUTE AS ...`)
        var bodyStartLimit = proc.StatementList is { Statements.Count: > 0 }
            ? proc.StatementList.FirstTokenIndex
            : (proc.MethodSpecifier?.FirstTokenIndex ?? endNoSemi + 1);
        var asIdx = -1;
        for (var k = bodyStartLimit - 1; k > afterHeaderIdx; k--)
        {
            if (ctx.Stream[k].TokenType == TSqlTokenType.As)
            {
                asIdx = k;
                break;
            }
        }

        // Emit any procedure options (`WITH RECOMPILE`, `ENCRYPTION`, `EXECUTE AS`, `FOR REPLICATION`) between params and `AS`!
        var preAsEnd = asIdx >= 0 ? asIdx - 1 : bodyStartLimit - 1;
        if (afterHeaderIdx + 1 <= preAsEnd && ctx.Stream.FindNextCodeToken(afterHeaderIdx + 1, preAsEnd + 1) >= 0)
        {
            parts.Add(Doc.HardLine);
            parts.Add(ctx.EmitTokenRangePreserving(afterHeaderIdx + 1, preAsEnd, preserveOriginalLineBreaks: false));
        }

        if (asIdx >= 0)
        {
            parts.Add(Doc.HardLine);
            parts.Add(Doc.Text(ctx.AsAt(asIdx, asIdx)));
        }

        if (proc.StatementList is { Statements.Count: > 0 })
        {
            var prevModuleSchema = ctx.Scope.PushEnclosingModuleSchema(proc.ProcedureReference?.Name?.SchemaIdentifier?.Value);
            try
            {
                var bodyEnd = proc.StatementList.Statements[^1].LastTokenIndex == proc.LastTokenIndex ? proc.LastTokenIndex + 1 : endNoSemi + 1;
                var body = stmt.FormatStatementList(proc.StatementList.Statements, asIdx >= 0 ? asIdx + 1 : proc.StatementList.FirstTokenIndex, bodyEnd, isBatchLevel: false);
                parts.Add(Doc.HardLine);
                parts.Add(body);
            }
            finally
            {
                ctx.Scope.PopEnclosingModuleSchema(prevModuleSchema);
            }
        }
        else if (asIdx >= 0 && asIdx + 1 <= endNoSemi && ctx.Stream.FindNextCodeToken(asIdx + 1, endNoSemi + 1) >= 0)
        {
            // E.g. CLR procedure `AS EXTERNAL NAME ...`
            parts.Add(Doc.Text(" "));
            parts.Add(ctx.EmitTokenRangePreserving(asIdx + 1, endNoSemi, preserveOriginalLineBreaks: false));
        }

        return Doc.Concat(parts);
    }

    // ── CREATE / ALTER / CREATE OR ALTER VIEW ──

    public Doc FormatViewStatement(ViewStatementBody view)
    {
        var endNoSemi = ctx.Stream.FindLastCodeBeforeTrailingSemicolons(view.FirstTokenIndex, view.LastTokenIndex);

        var viewIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.View, view.FirstTokenIndex, view.SchemaObjectName.FirstTokenIndex - 1);
        var verbFallback = view switch
        {
            CreateViewStatement => "CREATE",
            AlterViewStatement => "ALTER",
            CreateOrAlterViewStatement => "CREATE OR ALTER",
            _ => "CREATE"
        };
        var verbKw = ctx.KwPhrase(view.FirstTokenIndex, viewIdx >= 0 ? viewIdx - 1 : view.SchemaObjectName.FirstTokenIndex - 1, verbFallback);
        var viewKw = viewIdx >= 0 ? ctx.KwAt(viewIdx, "VIEW") : ctx.Casing.Keyword("VIEW");
        var viewName = stmt.FormatSchemaObjectName(view.SchemaObjectName, isDdl: true, scope: null);
        var parts = new List<Doc> { Doc.Text($"{verbKw} {viewKw} {viewName}") };

        var afterHeaderIdx = view.SchemaObjectName.LastTokenIndex;
        if (view.Columns is { Count: > 0 })
        {
            var openParen = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, afterHeaderIdx + 1, view.Columns[0].FirstTokenIndex - 1);
            var closeParen = openParen >= 0 ? FindMatchingCloseParen(openParen, view.SelectStatement.FirstTokenIndex - 1) : -1;
            var cols = view.Columns.Select(c => ctx.Identifiers.FormatIdentifier(c, TsqlIdentifierRole.DdlDefinition)).ToList();
            parts.Add(Doc.Text($" ({string.Join(ctx.InlineCommaSeparator(), cols)})"));
            afterHeaderIdx = closeParen >= 0 ? closeParen : view.Columns[^1].LastTokenIndex;
        }

        // Locate the `AS` token before `view.SelectStatement`
        var asIdx = -1;
        for (var k = view.SelectStatement.FirstTokenIndex - 1; k > afterHeaderIdx; k--)
        {
            if (ctx.Stream[k].TokenType == TSqlTokenType.As)
            {
                asIdx = k;
                break;
            }
        }

        // Optional view options (`WITH SCHEMABINDING, VIEW_METADATA, ENCRYPTION`)
        var preAsEnd = asIdx >= 0 ? asIdx - 1 : view.SelectStatement.FirstTokenIndex - 1;
        if (afterHeaderIdx + 1 <= preAsEnd && ctx.Stream.FindNextCodeToken(afterHeaderIdx + 1, preAsEnd + 1) >= 0)
        {
            parts.Add(Doc.HardLine);
            parts.Add(ctx.EmitTokenRangePreserving(afterHeaderIdx + 1, preAsEnd, preserveOriginalLineBreaks: false));
        }

        if (asIdx >= 0)
        {
            parts.Add(Doc.HardLine);
            parts.Add(Doc.Text(ctx.AsAt(asIdx, asIdx)));
        }

        var preSelectComments = asIdx >= 0
            ? ctx.Stream.TakeLeadingComments(asIdx + 1, view.SelectStatement.FirstTokenIndex)
            : [];
        parts.Add(Doc.HardLine);
        if (preSelectComments.Count > 0)
        {
            parts.Add(ctx.RenderLeadingComments(preSelectComments));
        }
        var prevViewModuleSchema = ctx.Scope.PushEnclosingModuleSchema(view.SchemaObjectName?.SchemaIdentifier?.Value);
        try
        {
            parts.Add(stmt.FormatSelectStatement(view.SelectStatement, leadingSemicolonWith: false));
        }
        finally
        {
            ctx.Scope.PopEnclosingModuleSchema(prevViewModuleSchema);
        }

        if (view.WithCheckOption && view.SelectStatement.LastTokenIndex + 1 <= endNoSemi)
        {
            parts.Add(Doc.HardLine);
            parts.Add(ctx.EmitTokenRangePreserving(view.SelectStatement.LastTokenIndex + 1, endNoSemi, preserveOriginalLineBreaks: false));
        }

        return Doc.Concat(parts);
    }

    // ── CREATE / ALTER / CREATE OR ALTER FUNCTION ──

    public Doc FormatFunctionStatement(FunctionStatementBody fn)
    {
        var endNoSemi = ctx.Stream.FindLastCodeBeforeTrailingSemicolons(fn.FirstTokenIndex, fn.LastTokenIndex);

        var fnIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Function, fn.FirstTokenIndex, fn.Name.FirstTokenIndex - 1);
        var verbFallback = fn switch
        {
            CreateFunctionStatement => "CREATE",
            AlterFunctionStatement => "ALTER",
            CreateOrAlterFunctionStatement => "CREATE OR ALTER",
            _ => "CREATE"
        };
        var verbKw = ctx.KwPhrase(fn.FirstTokenIndex, fnIdx >= 0 ? fnIdx - 1 : fn.Name.FirstTokenIndex - 1, verbFallback);
        var fnKw = fnIdx >= 0 ? ctx.KwAt(fnIdx, "FUNCTION") : ctx.Casing.Keyword("FUNCTION");
        var fnName = stmt.FormatSchemaObjectName(fn.Name, isDdl: true, scope: null);
        var parts = new List<Doc> { Doc.Text($"{verbKw} {fnKw} {fnName}") };

        var openParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, fn.Name.LastTokenIndex + 1, fn.ReturnType?.FirstTokenIndex ?? endNoSemi);
        var closeParenIdx = openParenIdx >= 0 ? FindMatchingCloseParen(openParenIdx, endNoSemi) : -1;
        var afterHeaderIdx = closeParenIdx >= 0 ? closeParenIdx : fn.Name.LastTokenIndex;

        if (fn.Parameters is { Count: > 0 })
        {
            var items = new List<TsqlListItem>(fn.Parameters.Count);
            var cursor = openParenIdx >= 0 ? openParenIdx + 1 : fn.Name.LastTokenIndex + 1;
            var paramBound = closeParenIdx >= 0 ? closeParenIdx : endNoSemi + 1;
            for (var i = 0; i < fn.Parameters.Count; i++)
            {
                var p = fn.Parameters[i];
                var leading = ctx.Stream.TakeLeadingComments(cursor, p.FirstTokenIndex);
                var nextBound = i + 1 < fn.Parameters.Count ? fn.Parameters[i + 1].FirstTokenIndex : paramBound;
                var trail = ctx.Stream.TryTakeTrailingCommentAfterOptionalComma(p.LastTokenIndex, nextBound);
                items.Add(new TsqlListItem(Doc.Text($"{p.VariableName.Value} {FormatProcParamTypeAndDefault(p)}"), p.FirstTokenIndex, p.LastTokenIndex, trail, leading));
                cursor = p.LastTokenIndex + 1;
            }
            var paramsDoc = ctx.FormatCanonicalList(items, "alwaysBreak", 1, "procParams", fn.Name.LastTokenIndex);
            parts.Add(Doc.Text(" ("));
            parts.Add(ctx.Options.IndentProcParams
                ? Doc.Indent(Doc.Concat(Doc.HardLine, paramsDoc))
                : Doc.Concat(Doc.HardLine, paramsDoc));
            parts.Add(Doc.HardLine);
            parts.Add(Doc.Text(")"));
        }
        else if (openParenIdx >= 0 && closeParenIdx > openParenIdx)
        {
            parts.Add(Doc.Text("()"));
        }

        // Format `RETURNS ...`
        var bodyStartLimit = fn.StatementList is { Statements.Count: > 0 }
            ? fn.StatementList.FirstTokenIndex
            : (fn.MethodSpecifier?.FirstTokenIndex ?? endNoSemi + 1);
        if (fn.ReturnType is SelectFunctionReturnType inlineTvf)
        {
            var retIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Return, afterHeaderIdx + 1, inlineTvf.SelectStatement.FirstTokenIndex - 1);
            var asIdx = -1;
            for (var k = (retIdx >= 0 ? retIdx : inlineTvf.SelectStatement.FirstTokenIndex) - 1; k > afterHeaderIdx; k--)
            {
                if (ctx.Stream[k].TokenType == TSqlTokenType.As) { asIdx = k; break; }
            }
            var returnsEnd = asIdx >= 0 ? asIdx - 1 : (retIdx >= 0 ? retIdx - 1 : inlineTvf.SelectStatement.FirstTokenIndex - 1);
            if (afterHeaderIdx + 1 <= returnsEnd && ctx.Stream.FindNextCodeToken(afterHeaderIdx + 1, returnsEnd + 1) >= 0)
            {
                parts.Add(Doc.HardLine);
                parts.Add(ctx.EmitTokenRangePreserving(afterHeaderIdx + 1, returnsEnd, preserveOriginalLineBreaks: false));
            }
            if (asIdx >= 0)
            {
                parts.Add(Doc.HardLine);
                parts.Add(Doc.Text(ctx.AsAt(asIdx, asIdx)));
            }
            var retKw = retIdx >= 0 ? ctx.KwAt(retIdx, "RETURN") : ctx.Casing.Keyword("RETURN");
            var hasReturnParens = retIdx >= 0 && ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, retIdx + 1, inlineTvf.SelectStatement.FirstTokenIndex - 1) >= 0;
            parts.Add(Doc.HardLine);
            var prevInlineFnSchema = ctx.Scope.PushEnclosingModuleSchema(fn.Name?.SchemaIdentifier?.Value);
            try
            {
                if (hasReturnParens)
                {
                    parts.Add(Doc.Text(retKw + " ("));
                    parts.Add(Doc.Indent(Doc.Concat(Doc.HardLine, stmt.FormatSelectStatement(inlineTvf.SelectStatement, leadingSemicolonWith: false))));
                    parts.Add(Doc.HardLine);
                    parts.Add(Doc.Text(")"));
                }
                else
                {
                    parts.Add(Doc.Text(retKw));
                    parts.Add(Doc.Indent(Doc.Concat(Doc.HardLine, stmt.FormatSelectStatement(inlineTvf.SelectStatement, leadingSemicolonWith: false))));
                }
            }
            finally
            {
                ctx.Scope.PopEnclosingModuleSchema(prevInlineFnSchema);
            }
            return Doc.Concat(parts);
        }

        // Scalar or Multi-Statement TVF
        var fnAsIdx = -1;
        for (var k = bodyStartLimit - 1; k > afterHeaderIdx; k--)
        {
            if (ctx.Stream[k].TokenType == TSqlTokenType.As) { fnAsIdx = k; break; }
        }

        if (fn.ReturnType is ScalarFunctionReturnType scalarRet)
        {
            var returnsTokIdx = ctx.Stream.FindNextCodeToken(afterHeaderIdx + 1, scalarRet.DataType.FirstTokenIndex);
            var returnsKw = returnsTokIdx >= 0 ? ctx.Casing.Keyword(ctx.Stream[returnsTokIdx].Text ?? "RETURNS") : ctx.Casing.Keyword("RETURNS");
            parts.Add(Doc.HardLine);
            parts.Add(Doc.Concat(Doc.Text(returnsKw + " "), expr.FormatDataType(scalarRet.DataType)));
            afterHeaderIdx = scalarRet.LastTokenIndex;
        }
        else if (fn.ReturnType is TableValuedFunctionReturnType tvfRet && tvfRet.DeclareTableVariableBody is { } tvfBody)
        {
            var returnsTokIdx = ctx.Stream.FindNextCodeToken(afterHeaderIdx + 1, tvfBody.FirstTokenIndex);
            var returnsKw = returnsTokIdx >= 0 ? ctx.Casing.Keyword(ctx.Stream[returnsTokIdx].Text ?? "RETURNS") : ctx.Casing.Keyword("RETURNS");
            var tblKw = ctx.Kw(TSqlTokenType.Table, tvfBody.VariableName.LastTokenIndex + 1, tvfBody.Definition.FirstTokenIndex - 1, "TABLE");
            var varName = ctx.Casing.Variable(tvfBody.VariableName.Value);
            parts.Add(Doc.HardLine);
            parts.Add(Doc.Concat(Doc.Text($"{returnsKw} {varName} {tblKw}"), FormatTableDefinition(tvfBody.Definition, tvfBody.FirstTokenIndex, tvfBody.LastTokenIndex)));
            afterHeaderIdx = tvfRet.LastTokenIndex;
        }

        var preFnAsEnd = fnAsIdx >= 0 ? fnAsIdx - 1 : bodyStartLimit - 1;
        if (afterHeaderIdx + 1 <= preFnAsEnd && ctx.Stream.FindNextCodeToken(afterHeaderIdx + 1, preFnAsEnd + 1) >= 0)
        {
            parts.Add(Doc.HardLine);
            parts.Add(ctx.EmitTokenRangePreserving(afterHeaderIdx + 1, preFnAsEnd, preserveOriginalLineBreaks: false));
        }

        if (fnAsIdx >= 0)
        {
            parts.Add(Doc.HardLine);
            parts.Add(Doc.Text(ctx.AsAt(fnAsIdx, fnAsIdx)));
        }

        if (fn.StatementList is { Statements.Count: > 0 })
        {
            var prevFnSchema = ctx.Scope.PushEnclosingModuleSchema(fn.Name?.SchemaIdentifier?.Value);
            try
            {
                var bodyEnd = fn.StatementList.Statements[^1].LastTokenIndex == fn.LastTokenIndex ? fn.LastTokenIndex + 1 : endNoSemi + 1;
                var body = stmt.FormatStatementList(fn.StatementList.Statements, fnAsIdx >= 0 ? fnAsIdx + 1 : fn.StatementList.FirstTokenIndex, bodyEnd, isBatchLevel: false);
                parts.Add(Doc.HardLine);
                parts.Add(body);
            }
            finally
            {
                ctx.Scope.PopEnclosingModuleSchema(prevFnSchema);
            }
        }
        else if (fnAsIdx >= 0 && fnAsIdx + 1 <= endNoSemi && ctx.Stream.FindNextCodeToken(fnAsIdx + 1, endNoSemi + 1) >= 0)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(ctx.EmitTokenRangePreserving(fnAsIdx + 1, endNoSemi, preserveOriginalLineBreaks: false));
        }

        return Doc.Concat(parts);
    }

    // ── CREATE / ALTER / CREATE OR ALTER TRIGGER ──

    public Doc FormatTriggerStatement(TriggerStatementBody trg)
    {
        var endNoSemi = ctx.Stream.FindLastCodeBeforeTrailingSemicolons(trg.FirstTokenIndex, trg.LastTokenIndex);

        var trgIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Trigger, trg.FirstTokenIndex, trg.Name.FirstTokenIndex - 1);
        var verbFallback = trg switch
        {
            CreateTriggerStatement => "CREATE",
            AlterTriggerStatement => "ALTER",
            CreateOrAlterTriggerStatement => "CREATE OR ALTER",
            _ => "CREATE"
        };
        var verbKw = ctx.KwPhrase(trg.FirstTokenIndex, trgIdx >= 0 ? trgIdx - 1 : trg.Name.FirstTokenIndex - 1, verbFallback);
        var trgKw = trgIdx >= 0 ? ctx.KwAt(trgIdx, "TRIGGER") : ctx.Casing.Keyword("TRIGGER");
        var trgName = stmt.FormatSchemaObjectName(trg.Name, isDdl: true, scope: null);
        var parts = new List<Doc> { Doc.Text($"{verbKw} {trgKw} {trgName}") };

        var bodyStartLimit = trg.StatementList is { Statements.Count: > 0 }
            ? trg.StatementList.FirstTokenIndex
            : (trg.MethodSpecifier?.FirstTokenIndex ?? endNoSemi + 1);
        var asIdx = -1;
        for (var k = bodyStartLimit - 1; k > trg.Name.LastTokenIndex; k--)
        {
            if (ctx.Stream[k].TokenType == TSqlTokenType.As) { asIdx = k; break; }
        }

        var preAsEnd = asIdx >= 0 ? asIdx - 1 : bodyStartLimit - 1;
        var onSearchHi = trg.TriggerObject.FirstTokenIndex >= 0 ? trg.TriggerObject.FirstTokenIndex - 1 : preAsEnd;
        var onIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.On, trg.Name.LastTokenIndex + 1, onSearchHi);
        var onKw = onIdx >= 0 ? ctx.KwAt(onIdx, "ON") : ctx.Casing.Keyword("ON");

        var trgModuleSchema = trg.Name.SchemaIdentifier?.Value ?? trg.TriggerObject.Name?.SchemaIdentifier?.Value;
        var prevTrgSchema = ctx.Scope.PushEnclosingModuleSchema(trgModuleSchema);
        try
        {
            Doc targetDoc;
            int afterTargetIdx;
            if (trg.TriggerObject.Name is not null)
            {
                targetDoc = Doc.Text(stmt.FormatSchemaObjectName(trg.TriggerObject.Name, isDdl: false, scope: null, tableRefObject: trg.TriggerObject.Name));
                afterTargetIdx = trg.TriggerObject.LastTokenIndex >= 0
                    ? trg.TriggerObject.LastTokenIndex
                    : trg.TriggerObject.Name.LastTokenIndex;
            }
            else if (trg.TriggerObject.FirstTokenIndex >= 0 && trg.TriggerObject.LastTokenIndex >= trg.TriggerObject.FirstTokenIndex)
            {
                targetDoc = ctx.EmitFragmentTokensPreserving(trg.TriggerObject, preserveOriginalLineBreaks: false);
                afterTargetIdx = trg.TriggerObject.LastTokenIndex;
            }
            else
            {
                // ScriptDom leaves TriggerObject.FirstTokenIndex/LastTokenIndex as -1 for DDL triggers
                // (`ON DATABASE` / `ON ALL SERVER`). Locate the scope tokens immediately after `ON`.
                var targetStart = onIdx >= 0 ? ctx.Stream.FindNextCodeToken(onIdx + 1, preAsEnd + 1) : -1;
                var targetEnd = targetStart;
                if (targetStart >= 0 && ctx.Stream[targetStart].TokenType == TSqlTokenType.All)
                {
                    var serverIdx = ctx.Stream.FindNextCodeToken(targetStart + 1, preAsEnd + 1);
                    if (serverIdx >= 0) targetEnd = serverIdx;
                }
                if (targetStart >= 0 && targetEnd >= targetStart)
                {
                    targetDoc = ctx.EmitTokenRangePreserving(targetStart, targetEnd, preserveOriginalLineBreaks: false);
                    afterTargetIdx = targetEnd;
                }
                else
                {
                    targetDoc = Doc.Empty;
                    afterTargetIdx = onIdx >= 0 ? onIdx : trg.Name.LastTokenIndex;
                }
            }
            parts.Add(Doc.HardLine);
            parts.Add(Doc.Concat(Doc.Text(onKw + " "), targetDoc));

            if (afterTargetIdx + 1 <= preAsEnd && ctx.Stream.FindNextCodeToken(afterTargetIdx + 1, preAsEnd + 1) >= 0)
            {
                parts.Add(Doc.HardLine);
                parts.Add(ctx.EmitTokenRangePreserving(afterTargetIdx + 1, preAsEnd, preserveOriginalLineBreaks: false));
            }

            if (asIdx >= 0)
            {
                parts.Add(Doc.HardLine);
                parts.Add(Doc.Text(ctx.AsAt(asIdx, asIdx)));
            }

            if (trg.StatementList is { Statements.Count: > 0 })
            {
                var bodyEnd = trg.StatementList.Statements[^1].LastTokenIndex == trg.LastTokenIndex ? trg.LastTokenIndex + 1 : endNoSemi + 1;
                var body = stmt.FormatStatementList(trg.StatementList.Statements, asIdx >= 0 ? asIdx + 1 : trg.StatementList.FirstTokenIndex, bodyEnd, isBatchLevel: false);
                parts.Add(Doc.HardLine);
                parts.Add(body);
            }
            else if (asIdx >= 0 && asIdx + 1 <= endNoSemi && ctx.Stream.FindNextCodeToken(asIdx + 1, endNoSemi + 1) >= 0)
            {
                parts.Add(Doc.Text(" "));
                parts.Add(ctx.EmitTokenRangePreserving(asIdx + 1, endNoSemi, preserveOriginalLineBreaks: false));
            }
        }
        finally
        {
            ctx.Scope.PopEnclosingModuleSchema(prevTrgSchema);
        }

        return Doc.Concat(parts);
    }

    private string FormatProcParamTypeAndDefault(ProcedureParameter p)
    {
        var asIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.As, p.VariableName.LastTokenIndex + 1, p.DataType.FirstTokenIndex - 1);
        var typeText = ctx.PrintInline(expr.FormatDataType(p.DataType));
        if (asIdx >= 0)
            typeText = $"{ctx.AsAt(asIdx, asIdx)} {typeText}";
        var startAfterType = p.DataType.LastTokenIndex + 1;
        if (startAfterType > p.LastTokenIndex || ctx.Stream.FindNextCodeToken(startAfterType, p.LastTokenIndex + 1) < 0)
            return typeText;

        // Preserve `NULL` / `NOT NULL` / `VARYING`, `= default`, `OUT` vs `OUTPUT` (never rewriting OUT->OUTPUT!), and case `READONLY`!
        var tailParts = new List<string>();
        var cursor = startAfterType;
        if (p.Nullable is not null)
        {
            tailParts.Add(ctx.PrintInline(ctx.EmitFragmentTokensPreserving(p.Nullable, preserveOriginalLineBreaks: false)).Trim());
            cursor = Math.Max(cursor, p.Nullable.LastTokenIndex + 1);
        }
        if (p.Value is not null)
        {
            var eqIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.EqualsSign, cursor, p.Value.FirstTokenIndex - 1);
            var eqText = ctx.FormatBinaryOpText("=", "assignment", rightStartsWithUnaryMinus: false, eqIdx);
            var valText = ctx.PrintInline(expr.FormatScalar(p.Value, scope: null)).Trim();
            tailParts.Add(eqText.TrimStart() + valText);
            cursor = Math.Max(cursor, p.Value.LastTokenIndex + 1);
        }
        for (var i = cursor; i <= p.LastTokenIndex && i < ctx.Stream.Count; i++)
        {
            var tok = ctx.Stream[i];
            if (TsqlTokenStream.IsTrivia(tok.TokenType) || TsqlTokenStream.IsComment(tok.TokenType)) continue;
            var raw = tok.Text ?? string.Empty;
            if (raw.Equals("READONLY", StringComparison.OrdinalIgnoreCase)
                || raw.Equals("OUT", StringComparison.OrdinalIgnoreCase)
                || raw.Equals("OUTPUT", StringComparison.OrdinalIgnoreCase)
                || raw.Equals("VARYING", StringComparison.OrdinalIgnoreCase))
            {
                tailParts.Add(ctx.Casing.Keyword(raw));
            }
            else
            {
                tailParts.Add(ctx.PrintInline(ctx.EmitTokenRangePreserving(i, i, preserveOriginalLineBreaks: false)).Trim());
            }
        }
        var tail = string.Join(' ', tailParts.Where(s => !string.IsNullOrEmpty(s)));
        return string.IsNullOrEmpty(tail) ? typeText : $"{typeText} {tail}";
    }

    // ── Simple Utility Statements ──

    public Doc FormatThrowStatement(ThrowStatement t)
    {
        var kw = ctx.KwAt(t.FirstTokenIndex, "THROW");
        if (t.ErrorNumber is null) return Doc.Text(kw);
        var comma = ctx.InlineCommaSeparator();
        return Doc.Concat(
            Doc.Text(kw + " "),
            expr.FormatScalar(t.ErrorNumber, scope: null),
            Doc.Text(comma),
            expr.FormatScalar(t.Message, scope: null),
            Doc.Text(comma),
            expr.FormatScalar(t.State, scope: null));
    }

    public Doc FormatReturnStatement(ReturnStatement r)
    {
        var kw = ctx.KwAt(r.FirstTokenIndex, "RETURN");
        if (r.Expression is null) return Doc.Text(kw);
        return Doc.Concat(Doc.Text(kw + " "), expr.FormatScalar(r.Expression, scope: null));
    }

    public Doc FormatPrintStatement(PrintStatement p) =>
        Doc.Concat(Doc.Text(ctx.KwAt(p.FirstTokenIndex, "PRINT") + " "), expr.FormatScalar(p.Expression, scope: null));

    public Doc FormatUseStatement(UseStatement u)
    {
        var targetDb = u.DatabaseName?.Value;
        if (ctx.Metadata is not null
            && !string.IsNullOrEmpty(targetDb)
            && !string.Equals(targetDb, ctx.Metadata.DatabaseName, StringComparison.OrdinalIgnoreCase))
        {
            ctx.SuppressCatalogMetadataAfterUse();
        }
        var dbText = u.DatabaseName is not null
            ? ctx.Identifiers.FormatIdentifier(u.DatabaseName, TsqlIdentifierRole.Other)
            : string.Empty;
        return Doc.Text($"{ctx.KwAt(u.FirstTokenIndex, "USE")} {dbText}");
    }
}
