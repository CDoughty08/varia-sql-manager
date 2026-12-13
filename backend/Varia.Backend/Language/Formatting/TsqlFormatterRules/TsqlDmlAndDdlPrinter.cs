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

        if (spec.Columns is { Count: > 0 })
        {
            var colItems = new List<TsqlListItem>(spec.Columns.Count);
            foreach (var c in spec.Columns)
            {
                colItems.Add(new TsqlListItem(expr.FormatColumnRef(c, scope: null), c.FirstTokenIndex, c.LastTokenIndex));
            }
            var colList = ctx.FormatCanonicalList(colItems, ctx.Options.InsertColLayout, ctx.Options.ColBreakOverN, "select", spec.Columns[0].FirstTokenIndex - 1);
            if (colList.HasForcedBreak || ctx.Options.InsertColLayout == "alwaysBreak")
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
        }

        parts.Add(Doc.Concat(headerParts));

        if (spec.OutputClause is not null)
        {
            parts.Add(Doc.HardLine);
            parts.Add(ctx.EmitFragmentTokensPreserving(spec.OutputClause, preserveOriginalLineBreaks: false));
        }
        if (spec.OutputIntoClause is not null)
        {
            parts.Add(Doc.HardLine);
            parts.Add(ctx.EmitFragmentTokensPreserving(spec.OutputIntoClause, preserveOriginalLineBreaks: false));
        }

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

    private Doc FormatValuesInsertSource(ValuesInsertSource src, TsqlQueryScope scope)
    {
        if (src.IsDefaultValues)
            return Doc.Text(ctx.KwPhrase(src.FirstTokenIndex, src.LastTokenIndex, "DEFAULT VALUES"));

        var valuesKw = ctx.KwAt(src.FirstTokenIndex, "VALUES");
        var rowItems = new List<TsqlListItem>(src.RowValues.Count);
        for (var rIdx = 0; rIdx < src.RowValues.Count; rIdx++)
        {
            var rv = src.RowValues[rIdx];
            var valItems = new List<TsqlListItem>(rv.ColumnValues.Count);
            foreach (var v in rv.ColumnValues)
            {
                valItems.Add(new TsqlListItem(expr.FormatScalar(v, scope), v.FirstTokenIndex, v.LastTokenIndex));
            }
            var inner = ctx.FormatCanonicalList(valItems, ctx.Options.InsertValuesLayout, ctx.Options.InListBreakOverN, "values", rv.FirstTokenIndex, allowFill: true);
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
        var targetDoc = stmt.FormatTableReference(spec.Target, scope);
        var setItemsDoc = FormatSetClauses(spec.SetClauses, scope, setTokIdx >= 0 ? setTokIdx : spec.FirstTokenIndex);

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

        if (spec.OutputClause is not null)
        {
            parts.Add(Doc.HardLine);
            parts.Add(ctx.EmitFragmentTokensPreserving(spec.OutputClause, preserveOriginalLineBreaks: false));
        }
        if (spec.OutputIntoClause is not null)
        {
            parts.Add(Doc.HardLine);
            parts.Add(ctx.EmitFragmentTokensPreserving(spec.OutputIntoClause, preserveOriginalLineBreaks: false));
        }
        if (spec.FromClause is not null)
        {
            parts.Add(Doc.HardLine);
            parts.Add(stmt.FormatFromClause(spec.FromClause, scope));
        }
        if (spec.WhereClause is not null)
        {
            parts.Add(Doc.HardLine);
            parts.Add(stmt.FormatWhereClause(spec.WhereClause, scope, isSelectStatement: false));
        }
        if (upd.OptimizerHints is { Count: > 0 })
            parts.Add(stmt.FormatOptionClause(upd.OptimizerHints));

        return Doc.Concat(parts);
    }

    private Doc FormatSetClauses(IList<SetClause> setClauses, TsqlQueryScope scope, int anchorIdx)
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
            var nextBound = i + 1 < setClauses.Count ? setClauses[i + 1].FirstTokenIndex : int.MaxValue;
            var trail = ctx.Stream.TryTakeTrailingCommentAfterOptionalComma(sc.LastTokenIndex, nextBound);

            if (hasBlankBefore && ctx.Options.MaxBlankLines > 0)
                alignRows.Add(new AlignBreakRow(IsBlankLine: true));
            foreach (var lc in leading)
                alignRows.Add(new AlignBreakRow(IsBlankLine: false, CommentText: lc.FormattedText));

            Doc itemDoc;
            if (sc is AssignmentSetClause asc && !(asc.Variable is not null && asc.Column is not null))
            {
                var lhs = asc.Column is not null
                    ? expr.FormatColumnRef(asc.Column, scope)
                    : Doc.Text(ctx.Casing.Variable(asc.Variable!.Name));
                var op = TsqlStatementPrinter.FormatAssignmentKind(asc.AssignmentKind);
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
            else if (sc is AssignmentSetClause compoundAsc && compoundAsc.Variable is not null && compoundAsc.Column is not null)
            {
                // T-SQL compound assignment `SET @x = Col = expr`
                var varName = ctx.Casing.Variable(compoundAsc.Variable.Name);
                var colDoc = expr.FormatColumnRef(compoundAsc.Column, scope);
                var op = TsqlStatementPrinter.FormatAssignmentKind(compoundAsc.AssignmentKind);
                var rhs = expr.FormatScalar(compoundAsc.NewValue, scope);
                var eqOp = ctx.FormatBinaryOp("=", "assignment", rightStartsWithUnaryMinus: false);
                var secondOp = ctx.FormatBinaryOp(op, "assignment", rightStartsWithUnaryMinus: false);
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
        if (spec.OutputClause is not null)
        {
            parts.Add(Doc.HardLine);
            parts.Add(ctx.EmitFragmentTokensPreserving(spec.OutputClause, preserveOriginalLineBreaks: false));
        }
        if (spec.OutputIntoClause is not null)
        {
            parts.Add(Doc.HardLine);
            parts.Add(ctx.EmitFragmentTokensPreserving(spec.OutputIntoClause, preserveOriginalLineBreaks: false));
        }
        if (spec.FromClause is not null)
        {
            parts.Add(Doc.HardLine);
            parts.Add(stmt.FormatFromClause(spec.FromClause, scope));
        }
        if (spec.WhereClause is not null)
        {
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
            parts.Add(ctx.EmitFragmentTokensPreserving(spec.OutputClause, preserveOriginalLineBreaks: false));
        }
        if (spec.OutputIntoClause is not null)
        {
            parts.Add(Doc.HardLine);
            parts.Add(ctx.EmitFragmentTokensPreserving(spec.OutputIntoClause, preserveOriginalLineBreaks: false));
        }
        if (mrg.OptimizerHints is { Count: > 0 })
            parts.Add(stmt.FormatOptionClause(mrg.OptimizerHints));

        return Doc.Concat(parts);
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
        var setDoc = FormatSetClauses(uma.SetClauses, scope, uma.SetClauses.Count > 0 ? uma.SetClauses[0].FirstTokenIndex - 1 : uma.FirstTokenIndex);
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
        var def = FormatTableDefinition(body.Definition, body.FirstTokenIndex);
        var header = asIdx >= 0 ? $"{kw} {varName} {ctx.AsAt(asIdx, asIdx)} {tableKw}" : $"{kw} {varName} {tableKw}";
        return Doc.Concat(Doc.Text(header), def);
    }

    public Doc FormatSetVariableStatement(SetVariableStatement setVar)
    {
        var endNoSemi = setVar.LastTokenIndex;
        if (endNoSemi >= setVar.FirstTokenIndex && ctx.Stream[endNoSemi].TokenType == TSqlTokenType.Semicolon)
            endNoSemi--;

        if (setVar.CursorDefinition is not null
            || setVar.FunctionCallExists
            || setVar.Identifier is not null
            || setVar.Expression is null)
        {
            return ctx.EmitTokenRangePreserving(setVar.FirstTokenIndex, endNoSemi, preserveOriginalLineBreaks: false);
        }

        var kw = ctx.KwAt(setVar.FirstTokenIndex, "SET");
        var varName = ctx.Casing.Variable(setVar.Variable.Name);
        var op = TsqlStatementPrinter.FormatAssignmentKind(setVar.AssignmentKind);
        return Doc.Concat(
            Doc.Text($"{kw} {varName}"),
            ctx.FormatBinaryOp(op, "assignment", rightStartsWithUnaryMinus: false),
            expr.FormatScalar(setVar.Expression, scope: null));
    }

    public Doc FormatPredicateSetStatement(PredicateSetStatement predSet)
    {
        var endIdx = predSet.LastTokenIndex;
        if (endIdx >= predSet.FirstTokenIndex && ctx.Stream[endIdx].TokenType == TSqlTokenType.Semicolon)
            endIdx--;
        return ctx.EmitTokenRangePreserving(predSet.FirstTokenIndex, endIdx, preserveOriginalLineBreaks: false);
    }

    // ── IF / ELSE IF / WHILE / BEGIN...END / TRY...CATCH / forceBeginEnd ──

    public Doc FormatIfStatement(
        IfStatement ifStmt,
        bool appendSemicolon,
        bool requireTrailingSemicolon,
        bool transferredOuterSemicolon)
    {
        var parts = new List<Doc>
        {
            Doc.Text(ctx.KwAt(ifStmt.FirstTokenIndex, "IF") + " "),
            expr.FormatBoolean(ifStmt.Predicate, scope: null, allowMultiline: true)
        };

        var hasElse = ifStmt.ElseStatement is not null;
        parts.Add(Doc.HardLine);
        parts.Add(FormatControlFlowBody(
            ifStmt.ThenStatement,
            hasFollowingElse: hasElse,
            appendSemicolon: !hasElse && appendSemicolon,
            requireTrailingSemicolon: !hasElse && requireTrailingSemicolon,
            transferredOuterSemicolon: !hasElse && transferredOuterSemicolon));

        if (ifStmt.ElseStatement is not null)
        {
            var elseKw = ctx.Kw(TSqlTokenType.Else, ifStmt.ThenStatement.LastTokenIndex + 1, ifStmt.ElseStatement.FirstTokenIndex - 1, "ELSE");
            parts.Add(Doc.HardLine);
            if (ifStmt.ElseStatement is IfStatement elseIf)
            {
                // Preserve `ELSE IF` chain cleanly without wrapping the `IF` inside `ELSE BEGIN IF ... END`!
                parts.Add(Doc.Text(elseKw + " "));
                parts.Add(FormatIfStatement(elseIf, appendSemicolon, requireTrailingSemicolon, transferredOuterSemicolon));
            }
            else
            {
                parts.Add(Doc.Text(elseKw));
                parts.Add(Doc.HardLine);
                parts.Add(FormatControlFlowBody(
                    ifStmt.ElseStatement,
                    hasFollowingElse: false,
                    appendSemicolon: appendSemicolon,
                    requireTrailingSemicolon: requireTrailingSemicolon,
                    transferredOuterSemicolon: transferredOuterSemicolon));
            }
        }

        return Doc.Concat(parts);
    }

    public Doc FormatWhileStatement(
        WhileStatement whileStmt,
        bool appendSemicolon,
        bool requireTrailingSemicolon,
        bool transferredOuterSemicolon)
    {
        return Doc.Concat(
            Doc.Text(ctx.KwAt(whileStmt.FirstTokenIndex, "WHILE") + " "),
            expr.FormatBoolean(whileStmt.Predicate, scope: null, allowMultiline: true),
            Doc.HardLine,
            FormatControlFlowBody(
                whileStmt.Statement,
                hasFollowingElse: false,
                appendSemicolon: appendSemicolon,
                requireTrailingSemicolon: requireTrailingSemicolon,
                transferredOuterSemicolon: transferredOuterSemicolon));
    }

    private Doc FormatControlFlowBody(
        TSqlStatement body,
        bool hasFollowingElse,
        bool appendSemicolon,
        bool requireTrailingSemicolon,
        bool transferredOuterSemicolon)
    {
        var forceMode = ctx.Classes.Rewrite && ctx.IsRuleEnabled("forceBeginEnd") ? ctx.Options.ForceBeginEnd : "preserve";

        // `forceBeginEnd: on` wraps every single-statement IF/ELSE/WHILE body in BEGIN ... END
        if (forceMode == "on" && body is not BeginEndBlockStatement)
        {
            var beginKw = ctx.Casing.Keyword("BEGIN", isInserted: true);
            var endKw = ctx.Casing.Keyword("END", isInserted: true);
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", "forceBeginEnd", null, beginKw));
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", "forceBeginEnd", null, endKw));

            var innerDoc = stmt.FormatStatementList([body], body.FirstTokenIndex, body.LastTokenIndex + 1, isBatchLevel: false);
            var endText = appendSemicolon ? endKw + ";" : endKw;

            return Doc.Concat(
                Doc.Text(beginKw),
                ctx.Options.IndentBlocks ? Doc.Indent(Doc.Concat(Doc.HardLine, innerDoc)) : Doc.Concat(Doc.HardLine, innerDoc),
                Doc.HardLine,
                Doc.Text(endText));
        }

        // `forceBeginEnd: removeRedundant` unwraps BEGIN <single-stmt> END when safe (no dangling-else ambiguity)
        if (forceMode == "removeRedundant"
            && body is BeginEndBlockStatement block
            && block.StatementList?.Statements.Count == 1
            && !(hasFollowingElse && block.StatementList.Statements[0] is IfStatement)
            && !ctx.Stream.HasCommentsInRange(block.FirstTokenIndex, block.StatementList.Statements[0].FirstTokenIndex - 1))
        {
            var single = block.StatementList.Statements[0];
            var rawBegin = ctx.Stream[block.FirstTokenIndex].Text ?? "BEGIN";
            var endIdx = block.LastTokenIndex;
            var hadEndSemi = ctx.Stream[endIdx].TokenType == TSqlTokenType.Semicolon;
            var endKeywordIdx = hadEndSemi ? ctx.Stream.FindPrevCodeToken(endIdx - 1, block.FirstTokenIndex) : endIdx;
            var rawEnd = endKeywordIdx >= 0 ? (ctx.Stream[endKeywordIdx].Text ?? "END") : "END";
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", "forceBeginEnd", rawBegin, null));
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", "forceBeginEnd", rawEnd, null));

            var innerDoc = stmt.FormatStatementList(
                [single],
                single.FirstTokenIndex,
                single.LastTokenIndex + 1,
                isBatchLevel: false,
                requireFinalSemicolon: requireTrailingSemicolon,
                transferredFinalSemicolon: transferredOuterSemicolon);
            return ctx.Options.IndentBlocks ? Doc.Indent(innerDoc) : innerDoc;
        }

        if (body is BeginEndBlockStatement existingBlock)
        {
            return FormatBeginEndBlock(existingBlock, appendSemicolon);
        }

        // Plain single statement without BEGIN...END — propagate required trailing semicolon!
        var singleDoc = stmt.FormatStatementList(
            [body],
            body.FirstTokenIndex,
            body.LastTokenIndex + 1,
            isBatchLevel: false,
            requireFinalSemicolon: requireTrailingSemicolon,
            transferredFinalSemicolon: transferredOuterSemicolon);
        return ctx.Options.IndentBlocks ? Doc.Indent(singleDoc) : singleDoc;
    }

    public Doc FormatBeginEndBlock(BeginEndBlockStatement block, bool appendSemicolon)
    {
        var beginKw = ctx.KwAt(block.FirstTokenIndex, "BEGIN");
        var endTokIdx = block.LastTokenIndex;
        var hadEndSemi = endTokIdx >= block.FirstTokenIndex && ctx.Stream[endTokIdx].TokenType == TSqlTokenType.Semicolon;
        var endKeywordIdx = hadEndSemi ? ctx.Stream.FindPrevCodeToken(endTokIdx - 1, block.FirstTokenIndex) : endTokIdx;
        if (endKeywordIdx < 0) endKeywordIdx = endTokIdx;
        var endKw = ctx.KwAt(endKeywordIdx, "END");
        var innerStmts = block.StatementList?.Statements ?? (IList<TSqlStatement>)[];

        var innerDoc = innerStmts.Count > 0
            ? stmt.FormatStatementList(innerStmts, block.FirstTokenIndex + 1, endKeywordIdx, isBatchLevel: false)
            : Doc.Empty;

        var endText = appendSemicolon ? endKw + ";" : endKw;
        if (innerStmts.Count == 0)
            return Doc.Concat(Doc.Text(beginKw), Doc.HardLine, Doc.Text(endText));

        return Doc.Concat(
            Doc.Text(beginKw),
            ctx.Options.IndentBlocks ? Doc.Indent(Doc.Concat(Doc.HardLine, innerDoc)) : Doc.Concat(Doc.HardLine, innerDoc),
            Doc.HardLine,
            Doc.Text(endText));
    }

    public Doc FormatTryCatchStatement(TryCatchStatement tc, bool appendSemicolon)
    {
        // Hard invariant: NEVER emit `;` after `END TRY`!
        var tryStmts = tc.TryStatements?.Statements ?? (IList<TSqlStatement>)[];
        var catchStmts = tc.CatchStatements?.Statements ?? (IList<TSqlStatement>)[];

        var endNoSemi = tc.LastTokenIndex;
        if (endNoSemi >= tc.FirstTokenIndex && ctx.Stream[endNoSemi].TokenType == TSqlTokenType.Semicolon)
        {
            var prevCode = ctx.Stream.FindPrevCodeToken(endNoSemi - 1, tc.FirstTokenIndex);
            if (prevCode >= 0) endNoSemi = prevCode;
        }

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
        var beginCatchIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Begin, Math.Max(tryEndTok, endTryIdx + 1), catchSearchEnd - 1);

        var endTry = ctx.KwPhrase(endTryIdx >= 0 ? endTryIdx : tryEndTok, beginCatchIdx >= 0 ? beginCatchIdx - 1 : catchSearchEnd, "END TRY");
        var beginCatch = ctx.KwPhrase(beginCatchIdx >= 0 ? beginCatchIdx : tryEndTok, catchSearchEnd, "BEGIN CATCH");
        var endCatch = ctx.KwPhrase(endCatchIdx, catchTokIdx, "END CATCH") + (appendSemicolon ? ";" : "");

        var tryBody = tryStmts.Count > 0
            ? stmt.FormatStatementList(tryStmts, tryBodyStart, endTryIdx >= 0 ? endTryIdx : tryEndTok, isBatchLevel: false)
            : Doc.Empty;
        var catchBody = catchStmts.Count > 0
            ? stmt.FormatStatementList(catchStmts, catchSearchEnd, endCatchIdx, isBatchLevel: false)
            : Doc.Empty;

        var parts = new List<Doc> { Doc.Text(beginTry) };
        if (tryStmts.Count > 0)
            parts.Add(ctx.Options.IndentBlocks ? Doc.Indent(Doc.Concat(Doc.HardLine, tryBody)) : Doc.Concat(Doc.HardLine, tryBody));
        parts.Add(Doc.HardLine);
        parts.Add(Doc.Text(endTry));
        parts.Add(Doc.HardLine);
        parts.Add(Doc.Text(beginCatch));
        if (catchStmts.Count > 0)
            parts.Add(ctx.Options.IndentBlocks ? Doc.Indent(Doc.Concat(Doc.HardLine, catchBody)) : Doc.Concat(Doc.HardLine, catchBody));
        parts.Add(Doc.HardLine);
        parts.Add(Doc.Text(endCatch));

        return Doc.Concat(parts);
    }

    // ── Transactions (`tsqlSynTran`) ──

    public Doc FormatTransactionStatement(TransactionStatement tran, string verb)
    {
        var verbKw = ctx.KwAt(tran.FirstTokenIndex, verb);
        var tranIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Transaction, tran.FirstTokenIndex, tran.LastTokenIndex);
        if (tranIdx < 0) tranIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Tran, tran.FirstTokenIndex, tran.LastTokenIndex);

        var parts = new List<Doc> { Doc.Text(verbKw) };
        if (tranIdx >= 0)
        {
            var rawTran = ctx.Stream[tranIdx].Text ?? "TRANSACTION";
            var norm = ctx.NormalizeSynonym(rawTran, ctx.Options.TsqlSynTran, "tsqlSynTran", "TRANSACTION", "TRAN");
            parts.Add(Doc.Text(" " + norm));
        }
        if (tran.Name is not null)
        {
            parts.Add(Doc.Text(" " + ctx.Stream.GetRawSlice(tran.Name.FirstTokenIndex, tran.Name.LastTokenIndex)));
        }
        if (tran is BeginTransactionStatement bt && bt.MarkDescription is not null)
        {
            var markStart = tran.Name?.LastTokenIndex + 1 ?? (tranIdx >= 0 ? tranIdx + 1 : tran.FirstTokenIndex + 1);
            parts.Add(Doc.Text(" " + ctx.KwPhrase(markStart, bt.MarkDescription.FirstTokenIndex - 1, "WITH MARK") + " "));
            parts.Add(expr.FormatScalar(bt.MarkDescription, scope: null));
        }
        return Doc.Concat(parts);
    }

    // ── EXEC / EXECUTE (`tsqlSynExec`, `tsqlProcParamAlign`, named param preservation) ──

    public Doc FormatExecuteStatement(ExecuteStatement execStmt)
    {
        var spec = execStmt.ExecuteSpecification;
        var endNoSemi = execStmt.LastTokenIndex;
        if (endNoSemi >= execStmt.FirstTokenIndex && ctx.Stream[endNoSemi].TokenType == TSqlTokenType.Semicolon)
            endNoSemi--;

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
        var op = ctx.PrintInline(ctx.FormatBinaryOp("=", "assignment", rightStartsWithUnaryMinus: false));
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
        var endNoSemi = createTbl.LastTokenIndex;
        if (endNoSemi >= createTbl.FirstTokenIndex && ctx.Stream[endNoSemi].TokenType == TSqlTokenType.Semicolon)
            endNoSemi--;

        // AS FILETABLE has no column list definition — preserve whole statement cleanly
        if (createTbl.Definition is null)
            return ctx.EmitTokenRangePreserving(createTbl.FirstTokenIndex, endNoSemi, preserveOriginalLineBreaks: false);

        var createKw = ctx.KwPhrase(createTbl.FirstTokenIndex, createTbl.SchemaObjectName.FirstTokenIndex - 1, "CREATE TABLE");
        var tblName = stmt.FormatSchemaObjectName(createTbl.SchemaObjectName, isDdl: true, scope: null);
        var defDoc = FormatTableDefinition(createTbl.Definition, createTbl.SchemaObjectName.LastTokenIndex);

        var openParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, createTbl.SchemaObjectName.LastTokenIndex + 1, endNoSemi);
        var defCloseParen = FindMatchingCloseParen(openParenIdx, endNoSemi);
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

    private Doc FormatTableDefinition(TableDefinition def, int beforeParenTokIdx)
    {
        var openParenDoc = ctx.Options.DdlOpenParen == "newLine"
            ? Doc.Concat(Doc.HardLine, Doc.Text("("))
            : Doc.Text(" (");

        var colDefs = def.ColumnDefinitions;
        var constraints = def.TableConstraints;
        var indexes = def.Indexes;
        var hasSystemTime = def.SystemTimePeriod is not null;
        var totalItems = colDefs.Count + constraints.Count + indexes.Count + (hasSystemTime ? 1 : 0);
        var commaPos = ctx.ResolveCommaPos("ddl");

        var rows = new List<AlignRow>(totalItems + 4);
        var plainItems = new List<TsqlListItem>(totalItems);
        var canAlignDdl = ctx.Options.AlignDdl && colDefs.Count > 1;
        var openParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, beforeParenTokIdx + 1, def.LastTokenIndex);
        var cursor = openParenIdx >= 0 ? openParenIdx + 1 : beforeParenTokIdx + 1;

        var allNodes = new List<(TSqlFragment Node, bool IsFirstConstraint)>(totalItems);
        for (var i = 0; i < colDefs.Count; i++) allNodes.Add((colDefs[i], false));
        for (var j = 0; j < constraints.Count; j++) allNodes.Add((constraints[j], j == 0));
        for (var j = 0; j < indexes.Count; j++) allNodes.Add((indexes[j], false));
        if (def.SystemTimePeriod is not null) allNodes.Add((def.SystemTimePeriod, false));
        allNodes.Sort((a, b) => a.Node.FirstTokenIndex.CompareTo(b.Node.FirstTokenIndex));

        for (var idx = 0; idx < allNodes.Count; idx++)
        {
            var (node, isFirstConstraint) = allNodes[idx];
            var isLast = idx == allNodes.Count - 1;
            var leading = ctx.Stream.TakeLeadingComments(cursor, node.FirstTokenIndex);
            var hasBlankBefore = idx > 0 && ctx.Stream.CountBlankLinesBetween(allNodes[idx - 1].Node.LastTokenIndex, node.FirstTokenIndex) > 0;
            var nextBound = idx + 1 < allNodes.Count ? allNodes[idx + 1].Node.FirstTokenIndex : def.LastTokenIndex + 1;
            var trail = ctx.Stream.TryTakeTrailingCommentAfterOptionalComma(node.LastTokenIndex, nextBound);

            if (node is ColumnDefinition cd)
            {
                // DDL column definition: NEVER mutated by identCase!
                var colName = ctx.Identifiers.FormatIdentifier(cd.ColumnIdentifier, TsqlIdentifierRole.DdlDefinition);
                var typeStr = cd.DataType is not null ? ctx.PrintInline(expr.FormatDataType(cd.DataType)) : "";
                var restDoc = FormatColumnDefinitionTailDoc(cd);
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
                plainItems.Add(new TsqlListItem(itemDoc, cd.FirstTokenIndex, cd.LastTokenIndex, trail, leading, hasBlankBefore));
            }
            else
            {
                // Table constraint, inline index, or PERIOD FOR SYSTEM_TIME emitted in exact original source order
                var cText = ctx.PrintInline(ctx.EmitFragmentTokensPreserving(node, preserveOriginalLineBreaks: false));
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
                plainItems.Add(new TsqlListItem(Doc.Text(cText), node.FirstTokenIndex, node.LastTokenIndex, trail, leading, hasBlankBefore));
            }

            cursor = node.LastTokenIndex + 1;
        }

        Doc bodyDoc = canAlignDdl
            ? Doc.AlignTable(rows)
            : ctx.FormatCanonicalList(plainItems, "alwaysBreak", 1, "ddl", beforeParenTokIdx);

        var indented = ctx.Options.IndentDdlCols
            ? Doc.Indent(Doc.Concat(Doc.HardLine, bodyDoc))
            : Doc.Concat(Doc.HardLine, bodyDoc);

        return Doc.Concat(openParenDoc, indented, Doc.HardLine, Doc.Text(")"));
    }

    private Doc? FormatColumnDefinitionTailDoc(ColumnDefinition cd)
    {
        if (cd.DataType is null)
        {
            if (cd.ComputedColumnExpression is not null)
            {
                var asKw = ctx.AsAt(cd.ColumnIdentifier.LastTokenIndex + 1, cd.ComputedColumnExpression.FirstTokenIndex - 1);
                var exprText = ctx.PrintInline(expr.FormatScalar(cd.ComputedColumnExpression, scope: null));
                var afterExpr = cd.ComputedColumnExpression.LastTokenIndex + 1;
                if (afterExpr <= cd.LastTokenIndex && ctx.Stream.FindNextCodeToken(afterExpr, cd.LastTokenIndex + 1) >= 0)
                {
                    var extra = ctx.PrintInline(ctx.EmitTokenRangePreserving(afterExpr, cd.LastTokenIndex, preserveOriginalLineBreaks: false)).Trim();
                    if (!string.IsNullOrEmpty(extra))
                        return Doc.Text($"{asKw} {exprText} {extra}");
                }
                return Doc.Text($"{asKw} {exprText}");
            }
            return null;
        }
        var start = cd.DataType.LastTokenIndex + 1;
        if (start > cd.LastTokenIndex) return null;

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
                var segEnd = i + 1 < cd.Constraints.Count ? cd.Constraints[i + 1].FirstTokenIndex - 1 : cd.LastTokenIndex;
                var seg = ctx.PrintInline(ctx.EmitTokenRangePreserving(c.FirstTokenIndex, segEnd, preserveOriginalLineBreaks: false)).Trim();
                constraintLines.Add(Doc.HardLine);
                constraintLines.Add(Doc.Text(seg));
            }
            parts.Add(Doc.Indent(Doc.Concat(constraintLines)));
            return Doc.Concat(parts);
        }

        var preserveBreaks = ctx.Options.DdlConstraintLayout == "preserve"
            && ctx.Stream.HasNewlineBetween(cd.DataType.LastTokenIndex, cd.LastTokenIndex);
        if (preserveBreaks)
        {
            var rawDoc = ctx.EmitTokenRangePreserving(start, cd.LastTokenIndex, preserveOriginalLineBreaks: true);
            return Doc.Indent(Doc.Concat(Doc.HardLine, rawDoc));
        }

        var rawTail = ctx.PrintInline(ctx.EmitTokenRangePreserving(start, cd.LastTokenIndex, preserveOriginalLineBreaks: false)).Trim();
        return string.IsNullOrEmpty(rawTail) ? null : Doc.Text(rawTail);
    }

    // ── CREATE / ALTER / CREATE OR ALTER PROCEDURE (`tsqlSynProc`, `indentProcParams`, `tsqlProcParamAlign`) ──

    public Doc FormatProcedureStatement(ProcedureStatementBody proc)
    {
        var endNoSemi = proc.LastTokenIndex;
        if (endNoSemi >= proc.FirstTokenIndex && ctx.Stream[endNoSemi].TokenType == TSqlTokenType.Semicolon)
            endNoSemi--;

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
            var body = stmt.FormatStatementList(proc.StatementList.Statements, asIdx >= 0 ? asIdx + 1 : proc.StatementList.FirstTokenIndex, proc.LastTokenIndex + 1, isBatchLevel: false);
            parts.Add(Doc.HardLine);
            parts.Add(body);
        }
        else if (asIdx >= 0 && asIdx + 1 <= endNoSemi && ctx.Stream.FindNextCodeToken(asIdx + 1, endNoSemi + 1) >= 0)
        {
            // E.g. CLR procedure `AS EXTERNAL NAME ...`
            parts.Add(Doc.Text(" "));
            parts.Add(ctx.EmitTokenRangePreserving(asIdx + 1, endNoSemi, preserveOriginalLineBreaks: false));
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

        // Preserve `NULL` / `NOT NULL` / `VARYING`, `= default`, `OUT` vs `OUTPUT` (never rewriting OUT->OUTPUT!), and `READONLY`!
        var tail = ctx.PrintInline(ctx.EmitTokenRangePreserving(startAfterType, p.LastTokenIndex, preserveOriginalLineBreaks: false)).Trim();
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

    public Doc FormatUseStatement(UseStatement u) =>
        Doc.Text($"{ctx.KwAt(u.FirstTokenIndex, "USE")} {ctx.Identifiers.FormatIdentifier(u.DatabaseName, TsqlIdentifierRole.Other)}");
}
