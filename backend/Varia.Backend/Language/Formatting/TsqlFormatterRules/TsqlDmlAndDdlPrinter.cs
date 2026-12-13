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
        Dictionary<string, IReadOnlyList<string>>? cteCols = null;

        if (ins.WithCtesAndXmlNamespaces is not null)
        {
            parts.Add(stmt.FormatWithClause(ins.WithCtesAndXmlNamespaces, leadingSemicolonWith, out cteCols));
            parts.Add(Doc.HardLine);
        }

        var scope = ctx.Scope.BuildScope(null, cteCols);
        var headerParts = new List<Doc> { Doc.Text(ctx.Casing.Keyword("INSERT")) };
        if (spec.TopRowFilter is not null)
        {
            headerParts.Add(Doc.Text(" " + stmt.FormatTopRowFilter(spec.TopRowFilter)));
        }
        if (spec.InsertOption == InsertOption.Into)
        {
            headerParts.Add(Doc.Text(" " + ctx.Casing.Keyword("INTO")));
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
            return Doc.Text(ctx.Casing.Keyword("DEFAULT VALUES"));

        var valuesKw = ctx.Casing.Keyword("VALUES");
        var rowItems = new List<TsqlListItem>(src.RowValues.Count);
        foreach (var rv in src.RowValues)
        {
            var valItems = new List<TsqlListItem>(rv.ColumnValues.Count);
            foreach (var v in rv.ColumnValues)
            {
                valItems.Add(new TsqlListItem(expr.FormatScalar(v, scope), v.FirstTokenIndex, v.LastTokenIndex));
            }
            var inner = ctx.FormatCanonicalList(valItems, ctx.Options.InsertValuesLayout, ctx.Options.InListBreakOverN, "values", rv.FirstTokenIndex, allowFill: true);
            var rowDoc = inner.HasForcedBreak
                ? Doc.Concat(Doc.Text("("), Doc.Indent(Doc.Concat(Doc.HardLine, inner)), Doc.HardLine, Doc.Text(")"))
                : Doc.Concat(Doc.Text("("), inner, Doc.Text(")"));
            var trail = ctx.Stream.TryTakeTrailingLineComment(rv.LastTokenIndex, src.LastTokenIndex + 1);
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
        Dictionary<string, IReadOnlyList<string>>? cteCols = null;

        if (upd.WithCtesAndXmlNamespaces is not null)
        {
            parts.Add(stmt.FormatWithClause(upd.WithCtesAndXmlNamespaces, leadingSemicolonWith, out cteCols));
            parts.Add(Doc.HardLine);
        }

        var dmlTarget = spec.Target as NamedTableReference;
        var scope = ctx.Scope.BuildScope(spec.FromClause?.TableReferences, cteCols, dmlTarget: dmlTarget);

        var updateKw = spec.TopRowFilter is not null
            ? $"{ctx.Casing.Keyword("UPDATE")} {stmt.FormatTopRowFilter(spec.TopRowFilter)}"
            : ctx.Casing.Keyword("UPDATE");
        var targetDoc = stmt.FormatTableReference(spec.Target, scope);
        var setItemsDoc = FormatSetClauses(spec.SetClauses, scope, spec.FirstTokenIndex);

        if (ctx.IsRiver)
        {
            var entries = new List<RiverEntry>
            {
                new(updateKw, targetDoc),
                new(ctx.Casing.Keyword("SET"), setItemsDoc)
            };
            if (spec.OutputClause is not null)
                entries.Add(new RiverEntry(ctx.Casing.Keyword("OUTPUT"), ctx.EmitTokenRangePreserving(spec.OutputClause.FirstTokenIndex + 1, spec.OutputClause.LastTokenIndex, false)));
            if (spec.FromClause is not null)
                stmt.AppendFromClauseRiverEntries(entries, spec.FromClause, scope);
            if (spec.WhereClause is not null)
                entries.Add(new RiverEntry(ctx.Casing.Keyword("WHERE"), FormatUpdateDeleteWhereRiverBody(spec.WhereClause, scope)));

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
            parts.Add(Doc.Concat(Doc.Text(ctx.Casing.Keyword("SET") + " "), setItemsDoc));
        }
        else if (ctx.Options.UpdateSetLayout == "inlineIfFits" && !setItemsDoc.HasForcedBreak)
        {
            parts.Add(Doc.Group(Doc.Concat(Doc.Text(ctx.Casing.Keyword("SET")), Doc.Indent(Doc.Concat(Doc.Line, setItemsDoc)))));
        }
        else
        {
            parts.Add(Doc.Text(ctx.Casing.Keyword("SET")));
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
        var alignRows = new List<AlignRow>(setClauses.Count);
        var canAlign = ctx.Options.AlignEquals && setClauses.Count > 1;
        var commaPos = ctx.ResolveCommaPos("set");

        for (var i = 0; i < setClauses.Count; i++)
        {
            var sc = setClauses[i];
            var isLast = i == setClauses.Count - 1;
            var trail = ctx.Stream.TryTakeTrailingLineComment(sc.LastTokenIndex);

            Doc itemDoc;
            if (sc is AssignmentSetClause asc)
            {
                var lhs = asc.Column is not null
                    ? expr.FormatColumnRef(asc.Column, scope)
                    : Doc.Text(ctx.Casing.Variable(asc.Variable.Name));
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
            else
            {
                itemDoc = ctx.EmitFragmentTokensPreserving(sc, preserveOriginalLineBreaks: false);
                canAlign = false;
            }

            items.Add(new TsqlListItem(itemDoc, sc.FirstTokenIndex, sc.LastTokenIndex, trail));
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
        Dictionary<string, IReadOnlyList<string>>? cteCols = null;

        if (del.WithCtesAndXmlNamespaces is not null)
        {
            parts.Add(stmt.FormatWithClause(del.WithCtesAndXmlNamespaces, leadingSemicolonWith, out cteCols));
            parts.Add(Doc.HardLine);
        }

        var dmlTarget = spec.Target as NamedTableReference;
        var scope = ctx.Scope.BuildScope(spec.FromClause?.TableReferences, cteCols, dmlTarget: dmlTarget);

        var delKw = spec.TopRowFilter is not null
            ? $"{ctx.Casing.Keyword("DELETE")} {stmt.FormatTopRowFilter(spec.TopRowFilter)}"
            : ctx.Casing.Keyword("DELETE");
        var hadFromBeforeTarget = ctx.Stream.FindTokenIndex(TSqlTokenType.From, spec.FirstTokenIndex + 1, spec.Target.FirstTokenIndex - 1) >= 0;
        var deleteHeader = hadFromBeforeTarget ? $"{delKw} {ctx.Casing.Keyword("FROM")}" : delKw;
        var targetDoc = stmt.FormatTableReference(spec.Target, scope);

        if (ctx.IsRiver)
        {
            var entries = new List<RiverEntry>
            {
                new(deleteHeader, targetDoc)
            };
            if (spec.FromClause is not null)
                stmt.AppendFromClauseRiverEntries(entries, spec.FromClause, scope);
            if (spec.WhereClause is not null)
                entries.Add(new RiverEntry(ctx.Casing.Keyword("WHERE"), FormatUpdateDeleteWhereRiverBody(spec.WhereClause, scope)));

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

    private Doc FormatUpdateDeleteWhereRiverBody(WhereClause where, TsqlQueryScope scope)
    {
        if (where.Cursor is not null)
            return ctx.EmitFragmentTokensPreserving(where, preserveOriginalLineBreaks: false);
        var full = stmt.FormatWhereClause(where, scope, isSelectStatement: false);
        // Strip leading "WHERE " prefix from full clause? Easier: format condition directly with anchor plan!
        var plan = ctx.Scope.PlanWhereAnchor(where.SearchCondition, isSelectStatement: false);
        if (plan.Action == TsqlAnchorAction.None)
            return expr.FormatBoolean(where.SearchCondition, scope, allowMultiline: true);
        // When anchor applies under DML river, keep standard formatting inside river body
        var kwPrefix = ctx.Casing.Keyword("WHERE") + " ";
        var rendered = ctx.PrintInline(full);
        if (rendered.StartsWith(kwPrefix, StringComparison.Ordinal))
            return Doc.Text(rendered[kwPrefix.Length..]);
        return expr.FormatBoolean(where.SearchCondition, scope, allowMultiline: true);
    }

    // ── MERGE ──

    public Doc FormatMergeStatement(MergeStatement mrg, bool leadingSemicolonWith)
    {
        var spec = mrg.MergeSpecification;
        var parts = new List<Doc>();
        Dictionary<string, IReadOnlyList<string>>? cteCols = null;

        if (mrg.WithCtesAndXmlNamespaces is not null)
        {
            parts.Add(stmt.FormatWithClause(mrg.WithCtesAndXmlNamespaces, leadingSemicolonWith, out cteCols));
            parts.Add(Doc.HardLine);
        }

        var refs = new List<TableReference> { spec.Target, spec.TableReference };
        var scope = ctx.Scope.BuildScope(refs, cteCols);

        var hadInto = ctx.Stream.FindTokenIndex(TSqlTokenType.Into, spec.FirstTokenIndex + 1, spec.Target.FirstTokenIndex - 1) >= 0;
        var mergeKw = hadInto ? ctx.Casing.Keyword("MERGE INTO") : ctx.Casing.Keyword("MERGE");
        var targetDoc = stmt.FormatTableReference(spec.Target, scope);
        if (spec.TableAlias is not null)
        {
            var aliasText = ctx.Identifiers.FormatIdentifier(spec.TableAlias, TsqlIdentifierRole.Alias);
            var hadAs = ctx.Stream.FindTokenIndex(TSqlTokenType.As, spec.Target.LastTokenIndex + 1, spec.TableAlias.FirstTokenIndex - 1) >= 0;
            targetDoc = Doc.Concat(targetDoc, Doc.Text(hadAs ? $" {ctx.Casing.AsKeyword("AS")} {aliasText}" : $" {aliasText}"));
        }

        var usingDoc = stmt.FormatTableReference(spec.TableReference, scope);
        var onDoc = expr.FormatBoolean(spec.SearchCondition, scope, allowMultiline: true);

        var compact = ctx.Options.MergeLayout == "compact";

        parts.Add(Doc.Concat(Doc.Text(mergeKw + " "), targetDoc));
        parts.Add(Doc.HardLine);
        parts.Add(Doc.Concat(Doc.Text(ctx.Casing.Keyword("USING") + " "), usingDoc));
        parts.Add(Doc.HardLine);
        parts.Add(Doc.Concat(Doc.Text(ctx.Casing.Keyword("ON") + " "), onDoc));

        foreach (var actionClause in spec.ActionClauses)
        {
            parts.Add(Doc.HardLine);
            parts.Add(FormatMergeActionClause(actionClause, scope, compact));
        }

        if (spec.OutputClause is not null)
        {
            parts.Add(Doc.HardLine);
            parts.Add(ctx.EmitFragmentTokensPreserving(spec.OutputClause, preserveOriginalLineBreaks: false));
        }
        if (mrg.OptimizerHints is { Count: > 0 })
            parts.Add(stmt.FormatOptionClause(mrg.OptimizerHints));

        return Doc.Concat(parts);
    }

    private Doc FormatMergeActionClause(MergeActionClause clause, TsqlQueryScope scope, bool compact)
    {
        var conditionKw = clause.Condition switch
        {
            MergeCondition.Matched => "WHEN MATCHED",
            MergeCondition.NotMatchedBySource => "WHEN NOT MATCHED BY SOURCE",
            MergeCondition.NotMatchedByTarget => "WHEN NOT MATCHED BY TARGET",
            _ => "WHEN NOT MATCHED"
        };

        var header = new List<Doc> { Doc.Text(ctx.Casing.Keyword(conditionKw)) };
        if (clause.SearchCondition is not null)
        {
            header.Add(Doc.Text(" " + ctx.Casing.Keyword("AND") + " "));
            header.Add(expr.FormatBoolean(clause.SearchCondition, scope, allowMultiline: false));
        }
        header.Add(Doc.Text(" " + ctx.Casing.Keyword("THEN")));

        Doc actionDoc = clause.Action switch
        {
            DeleteMergeAction => Doc.Text(ctx.Casing.Keyword("DELETE")),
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
        var setDoc = FormatSetClauses(uma.SetClauses, scope, uma.FirstTokenIndex);
        var kw = ctx.Casing.Keyword("UPDATE SET");
        if (compact && !setDoc.HasForcedBreak)
            return Doc.Concat(Doc.Text(kw + " "), setDoc);
        return Doc.Concat(Doc.Text(kw), Doc.Indent(Doc.Concat(Doc.HardLine, setDoc)));
    }

    private Doc FormatMergeInsertAction(InsertMergeAction ima, TsqlQueryScope scope)
    {
        var parts = new List<Doc> { Doc.Text(ctx.Casing.Keyword("INSERT")) };
        var comma = ctx.InlineCommaSeparator();
        if (ima.Columns is { Count: > 0 })
        {
            parts.Add(Doc.Text(" (" + string.Join(comma, ima.Columns.Select(c => ctx.PrintInline(expr.FormatColumnRef(c, scope: null)))) + ")"));
        }
        if (ima.Source is { RowValues.Count: > 0 })
        {
            var row = ima.Source.RowValues[0];
            parts.Add(Doc.Text(" " + ctx.Casing.Keyword("VALUES") + " ("));
            for (var i = 0; i < row.ColumnValues.Count; i++)
            {
                if (i > 0) parts.Add(Doc.Text(comma));
                parts.Add(expr.FormatScalar(row.ColumnValues[i], scope));
            }
            parts.Add(Doc.Text(")"));
        }
        else
        {
            parts.Add(Doc.Text(" " + ctx.Casing.Keyword("DEFAULT VALUES")));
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
        if (ctx.Options.AlignEquals && elems.All(e => e.Value is not null))
        {
            var rows = new List<AlignRow>(elems.Count);
            for (var i = 0; i < elems.Count; i++)
            {
                var el = elems[i];
                var isLast = i == elems.Count - 1;
                var lhs = $"{el.VariableName.Value} {ctx.PrintInline(expr.FormatDataType(el.DataType))}";
                var rhs = ctx.PrintInline(expr.FormatScalar(el.Value, scope: null));
                var leftCell = commaPos == "leading" && i > 0 ? (ctx.Options.CommaSpacing == "none" ? "," : ", ") + lhs : lhs;
                var rightCell = commaPos != "leading" && !isLast ? rhs + "," : rhs;
                rows.Add(new AlignDataRow(leftCell, "=", rightCell));
            }
            return Doc.Concat(Doc.Text(kw), Doc.Indent(Doc.Concat(Doc.HardLine, Doc.AlignTable(rows))));
        }

        var items = new List<TsqlListItem>(elems.Count);
        foreach (var el in elems)
        {
            var trail = ctx.Stream.TryTakeTrailingLineComment(el.LastTokenIndex, decl.LastTokenIndex + 1);
            items.Add(new TsqlListItem(FormatDeclareElement(el), el.FirstTokenIndex, el.LastTokenIndex, trail));
        }

        var list = ctx.FormatCanonicalList(items, "alwaysBreak", 1, "select", decl.FirstTokenIndex);
        return Doc.Concat(Doc.Text(kw), Doc.Indent(Doc.Concat(Doc.HardLine, list)));
    }

    private Doc FormatDeclareElement(DeclareVariableElement el)
    {
        // Variable declaration keeps exact declared casing (unless varCase is lower/upper)
        var varName = ctx.Casing.Variable(el.VariableName.Value);
        var typeDoc = expr.FormatDataType(el.DataType);
        if (el.Value is null)
            return Doc.Concat(Doc.Text(varName + " "), typeDoc);

        return Doc.Concat(
            Doc.Text(varName + " "),
            typeDoc,
            ctx.FormatBinaryOp("=", "assignment", rightStartsWithUnaryMinus: false),
            expr.FormatScalar(el.Value, scope: null));
    }

    public Doc FormatDeclareTableVariableStatement(DeclareTableVariableStatement decl)
    {
        var body = decl.Body;
        var kw = ctx.Casing.Keyword("DECLARE");
        var varName = ctx.Casing.Variable(body.VariableName.Value);
        var tableKw = ctx.Casing.Keyword("TABLE");
        var def = FormatTableDefinition(body.Definition, body.FirstTokenIndex);
        return Doc.Concat(Doc.Text($"{kw} {varName} {tableKw}"), def);
    }

    public Doc FormatSetVariableStatement(SetVariableStatement setVar)
    {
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

    public Doc FormatIfStatement(IfStatement ifStmt, bool appendSemicolon, bool followedByThrow)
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
            followedByThrow: !hasElse && followedByThrow));

        if (ifStmt.ElseStatement is not null)
        {
            var elseKw = ctx.Kw(TSqlTokenType.Else, ifStmt.ThenStatement.LastTokenIndex + 1, ifStmt.ElseStatement.FirstTokenIndex - 1, "ELSE");
            parts.Add(Doc.HardLine);
            if (ifStmt.ElseStatement is IfStatement elseIf)
            {
                // Preserve `ELSE IF` chain cleanly without wrapping the `IF` inside `ELSE BEGIN IF ... END`!
                parts.Add(Doc.Text(elseKw + " "));
                parts.Add(FormatIfStatement(elseIf, appendSemicolon, followedByThrow));
            }
            else
            {
                parts.Add(Doc.Text(elseKw));
                parts.Add(Doc.HardLine);
                parts.Add(FormatControlFlowBody(
                    ifStmt.ElseStatement,
                    hasFollowingElse: false,
                    appendSemicolon: appendSemicolon,
                    followedByThrow: followedByThrow));
            }
        }

        return Doc.Concat(parts);
    }

    public Doc FormatWhileStatement(WhileStatement whileStmt, bool appendSemicolon, bool followedByThrow)
    {
        return Doc.Concat(
            Doc.Text(ctx.KwAt(whileStmt.FirstTokenIndex, "WHILE") + " "),
            expr.FormatBoolean(whileStmt.Predicate, scope: null, allowMultiline: true),
            Doc.HardLine,
            FormatControlFlowBody(whileStmt.Statement, hasFollowingElse: false, appendSemicolon: appendSemicolon, followedByThrow: followedByThrow));
    }

    private Doc FormatControlFlowBody(
        TSqlStatement body,
        bool hasFollowingElse,
        bool appendSemicolon,
        bool followedByThrow)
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
            var endText = (appendSemicolon || followedByThrow) ? endKw + ";" : endKw;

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
            var rawEnd = ctx.Stream[hadEndSemi ? endIdx - 1 : endIdx].Text ?? "END";
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", "forceBeginEnd", rawBegin, null));
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", "forceBeginEnd", rawEnd, null));

            var innerDoc = stmt.FormatStatementList([single], single.FirstTokenIndex, single.LastTokenIndex + 1, isBatchLevel: false);
            return ctx.Options.IndentBlocks ? Doc.Indent(innerDoc) : innerDoc;
        }

        if (body is BeginEndBlockStatement existingBlock)
        {
            return FormatBeginEndBlock(existingBlock, appendSemicolon || followedByThrow);
        }

        // Plain single statement without BEGIN...END
        var singleDoc = stmt.FormatStatementList([body], body.FirstTokenIndex, body.LastTokenIndex + 1, isBatchLevel: false);
        return ctx.Options.IndentBlocks ? Doc.Indent(singleDoc) : singleDoc;
    }

    public Doc FormatBeginEndBlock(BeginEndBlockStatement block, bool appendSemicolon)
    {
        var beginKw = ctx.KwAt(block.FirstTokenIndex, "BEGIN");
        var endTokIdx = block.LastTokenIndex;
        var hadEndSemi = endTokIdx >= block.FirstTokenIndex && ctx.Stream[endTokIdx].TokenType == TSqlTokenType.Semicolon;
        var endKeywordIdx = hadEndSemi ? endTokIdx - 1 : endTokIdx;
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

    public Doc FormatTryCatchStatement(TryCatchStatement tc)
    {
        // Hard invariant: NEVER emit `;` after `END TRY`!
        var beginTry = ctx.Casing.Keyword("BEGIN TRY");
        var endTry = ctx.Casing.Keyword("END TRY");
        var beginCatch = ctx.Casing.Keyword("BEGIN CATCH");
        var endCatch = ctx.Casing.Keyword("END CATCH");

        var tryStmts = tc.TryStatements?.Statements ?? (IList<TSqlStatement>)[];
        var catchStmts = tc.CatchStatements?.Statements ?? (IList<TSqlStatement>)[];

        var tryEndTok = tc.TryStatements is not null && tc.TryStatements.LastTokenIndex >= 0
            ? tc.TryStatements.LastTokenIndex + 1
            : tc.FirstTokenIndex + 2;
        var catchStartTok = tc.CatchStatements is not null && tc.CatchStatements.FirstTokenIndex >= 0
            ? tc.CatchStatements.FirstTokenIndex
            : tryEndTok;

        var tryBody = tryStmts.Count > 0
            ? stmt.FormatStatementList(tryStmts, tc.FirstTokenIndex + 2, tryEndTok, isBatchLevel: false)
            : Doc.Empty;
        var catchBody = catchStmts.Count > 0
            ? stmt.FormatStatementList(catchStmts, catchStartTok, tc.LastTokenIndex - 1, isBatchLevel: false)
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
        var verbKw = ctx.Casing.Keyword(verb);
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
            parts.Add(Doc.Text(" " + ctx.Casing.Keyword("WITH MARK") + " "));
            parts.Add(expr.FormatScalar(bt.MarkDescription, scope: null));
        }
        return Doc.Concat(parts);
    }

    // ── EXEC / EXECUTE (`tsqlSynExec`, `tsqlProcParamAlign`, named param preservation) ──

    public Doc FormatExecuteStatement(ExecuteStatement execStmt)
    {
        return FormatExecuteSpecification(execStmt.ExecuteSpecification);
    }

    private Doc FormatExecuteSpecification(ExecuteSpecification spec)
    {
        if (spec.ExecutableEntity is not ExecutableProcedureReference procRef)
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
                var rows = new List<AlignRow>(execParams.Count);
                for (var i = 0; i < execParams.Count; i++)
                {
                    var p = execParams[i];
                    var isLast = i == execParams.Count - 1;
                    // CRITICAL: Named EXEC parameter label `@Param` is NEVER re-cased!
                    var paramLabel = p.Variable!.Name;
                    var valText = FormatExecuteParamValue(p);
                    var leftCell = commaPos == "leading" && i > 0 ? (ctx.Options.CommaSpacing == "none" ? "," : ", ") + paramLabel : paramLabel;
                    var rightCell = commaPos != "leading" && !isLast ? valText + "," : valText;
                    rows.Add(new AlignDataRow(leftCell, "=", rightCell));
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
                foreach (var p in execParams)
                {
                    items.Add(new TsqlListItem(Doc.Text(FormatExecuteParamFull(p)), p.FirstTokenIndex, p.LastTokenIndex));
                }
                var listDoc = ctx.FormatCanonicalList(items, "inlineIfFits", 3, "procParams", procRef.FirstTokenIndex);
                parts.Add(Doc.Group(Doc.Indent(Doc.Concat(Doc.Line, listDoc))));
            }
        }

        if (spec.ExecuteContext is not null || spec.LinkedServer is not null)
        {
            // Rare trailing context — preserve via fallback if present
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
            ? ctx.Casing.Keyword("DEFAULT")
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
        var createKw = ctx.Casing.Keyword("CREATE TABLE");
        var tblName = stmt.FormatSchemaObjectName(createTbl.SchemaObjectName, isDdl: true, scope: null);
        var defDoc = FormatTableDefinition(createTbl.Definition, createTbl.SchemaObjectName.LastTokenIndex);
        return Doc.Concat(Doc.Text($"{createKw} {tblName}"), defDoc);
    }

    private Doc FormatTableDefinition(TableDefinition def, int beforeParenTokIdx)
    {
        var openParenDoc = ctx.Options.DdlOpenParen == "newLine"
            ? Doc.Concat(Doc.HardLine, Doc.Text("("))
            : Doc.Text(" (");

        var colDefs = def.ColumnDefinitions;
        var constraints = def.TableConstraints;
        var totalItems = colDefs.Count + constraints.Count;
        var commaPos = ctx.ResolveCommaPos("ddl");

        var rows = new List<AlignRow>(totalItems);
        var plainItems = new List<TsqlListItem>(totalItems);
        var canAlignDdl = ctx.Options.AlignDdl && colDefs.Count > 1;

        for (var i = 0; i < colDefs.Count; i++)
        {
            var cd = colDefs[i];
            var isLast = i == totalItems - 1;
            // DDL column definition: NEVER mutated by identCase!
            var colName = ctx.Identifiers.FormatIdentifier(cd.ColumnIdentifier, TsqlIdentifierRole.DdlDefinition);
            var typeStr = cd.DataType is not null ? ctx.PrintInline(expr.FormatDataType(cd.DataType)) : "";
            var restDoc = FormatColumnDefinitionTailDoc(cd);
            var hasMultilineTail = restDoc is not null && restDoc.HasForcedBreak;
            var restStr = restDoc is not null && !hasMultilineTail ? ctx.PrintInline(restDoc) : "";
            var rhs = string.IsNullOrEmpty(restStr) ? typeStr : (string.IsNullOrEmpty(typeStr) ? restStr : $"{typeStr} {restStr}");
            var trail = ctx.Stream.TryTakeTrailingLineComment(cd.LastTokenIndex);

            if (hasMultilineTail || rhs.Contains('\n'))
            {
                canAlignDdl = false;
            }
            else
            {
                var leftCell = commaPos == "leading" && i > 0 ? (ctx.Options.CommaSpacing == "none" ? "," : ", ") + colName : colName;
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
            plainItems.Add(new TsqlListItem(itemDoc, cd.FirstTokenIndex, cd.LastTokenIndex, trail));
        }

        for (var j = 0; j < constraints.Count; j++)
        {
            var c = constraints[j];
            var idx = colDefs.Count + j;
            var isLast = idx == totalItems - 1;
            var cText = ctx.PrintInline(ctx.EmitFragmentTokensPreserving(c, preserveOriginalLineBreaks: false));
            var trail = ctx.Stream.TryTakeTrailingLineComment(c.LastTokenIndex);

            if (canAlignDdl)
            {
                rows.Add(new AlignBreakRow(IsBlankLine: j == 0 && ctx.Options.DdlConstraintLayout == "newLine"));
                var leftCell = commaPos == "leading" && idx > 0 ? (ctx.Options.CommaSpacing == "none" ? "," : ", ") + cText : cText;
                if (commaPos != "leading" && !isLast) leftCell += ",";
                rows.Add(new AlignDataRow(leftCell, "", "", trail?.FormattedText, ctx.Options.TrailCommentGap));
            }
            plainItems.Add(new TsqlListItem(Doc.Text(cText), c.FirstTokenIndex, c.LastTokenIndex, trail));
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
                return Doc.Text($"{ctx.Casing.AsKeyword("AS")} {ctx.PrintInline(expr.FormatScalar(cd.ComputedColumnExpression, scope: null))}");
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
        var verb = proc switch
        {
            CreateProcedureStatement => "CREATE",
            AlterProcedureStatement => "ALTER",
            CreateOrAlterProcedureStatement => "CREATE OR ALTER",
            _ => "CREATE"
        };

        var procIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Procedure, proc.FirstTokenIndex, proc.ProcedureReference.FirstTokenIndex - 1);
        if (procIdx < 0) procIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Proc, proc.FirstTokenIndex, proc.ProcedureReference.FirstTokenIndex - 1);
        var rawProc = procIdx >= 0 ? (ctx.Stream[procIdx].Text ?? "PROCEDURE") : "PROCEDURE";
        var procKw = ctx.NormalizeSynonym(rawProc, ctx.Options.TsqlSynProc, "tsqlSynProc", "PROCEDURE", "PROC");

        var procName = stmt.FormatSchemaObjectName(proc.ProcedureReference.Name, isDdl: true, scope: null);
        var parts = new List<Doc> { Doc.Text($"{ctx.Casing.Keyword(verb)} {procKw} {procName}") };

        if (proc.Parameters is { Count: > 0 })
        {
            var commaPos = ctx.ResolveCommaPos("procParams");
            Doc paramsDoc;
            if (ctx.Options.TsqlProcParamAlign && proc.Parameters.Count > 1)
            {
                var rows = new List<AlignRow>(proc.Parameters.Count);
                for (var i = 0; i < proc.Parameters.Count; i++)
                {
                    var p = proc.Parameters[i];
                    var isLast = i == proc.Parameters.Count - 1;
                    // CRITICAL: Stored procedure parameter names NEVER mutated by identCase or varCase!
                    var name = p.VariableName.Value;
                    var typeAndDef = FormatProcParamTypeAndDefault(p);
                    var leftCell = commaPos == "leading" && i > 0 ? (ctx.Options.CommaSpacing == "none" ? "," : ", ") + name : name;
                    var rightCell = commaPos != "leading" && !isLast ? typeAndDef + "," : typeAndDef;
                    rows.Add(new AlignDataRow(leftCell, "", rightCell));
                }
                paramsDoc = Doc.AlignTable(rows);
            }
            else
            {
                var items = new List<TsqlListItem>(proc.Parameters.Count);
                foreach (var p in proc.Parameters)
                {
                    items.Add(new TsqlListItem(Doc.Text($"{p.VariableName.Value} {FormatProcParamTypeAndDefault(p)}"), p.FirstTokenIndex, p.LastTokenIndex));
                }
                paramsDoc = ctx.FormatCanonicalList(items, "alwaysBreak", 1, "procParams", proc.ProcedureReference.LastTokenIndex);
            }

            parts.Add(ctx.Options.IndentProcParams
                ? Doc.Indent(Doc.Concat(Doc.HardLine, paramsDoc))
                : Doc.Concat(Doc.HardLine, paramsDoc));
        }

        parts.Add(Doc.HardLine);
        parts.Add(Doc.Text(ctx.Casing.AsKeyword("AS")));

        if (proc.StatementList is { Statements.Count: > 0 })
        {
            var asIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.As, proc.FirstTokenIndex, proc.StatementList.FirstTokenIndex - 1);
            var body = stmt.FormatStatementList(proc.StatementList.Statements, asIdx >= 0 ? asIdx + 1 : proc.StatementList.FirstTokenIndex, proc.LastTokenIndex + 1, isBatchLevel: false);
            parts.Add(Doc.HardLine);
            parts.Add(body);
        }

        return Doc.Concat(parts);
    }

    private string FormatProcParamTypeAndDefault(ProcedureParameter p)
    {
        var typeText = ctx.PrintInline(expr.FormatDataType(p.DataType));
        var parts = new List<string> { typeText };
        if (p.Value is not null)
        {
            var op = ctx.PrintInline(ctx.FormatBinaryOp("=", "assignment", rightStartsWithUnaryMinus: false));
            parts.Add($"{op}{ctx.PrintInline(expr.FormatScalar(p.Value, scope: null))}");
        }
        if (p.Modifier == ParameterModifier.Output)
            parts.Add(ctx.Casing.Keyword("OUTPUT"));
        else if (p.Modifier == ParameterModifier.ReadOnly)
            parts.Add(ctx.Casing.Keyword("READONLY"));
        return string.Join(' ', parts).Replace(" = ", " = ", StringComparison.Ordinal);
    }

    // ── Simple Utility Statements ──

    public Doc FormatThrowStatement(ThrowStatement t)
    {
        var kw = ctx.Casing.Keyword("THROW");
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
        var kw = ctx.Casing.Keyword("RETURN");
        if (r.Expression is null) return Doc.Text(kw);
        return Doc.Concat(Doc.Text(kw + " "), expr.FormatScalar(r.Expression, scope: null));
    }

    public Doc FormatPrintStatement(PrintStatement p) =>
        Doc.Concat(Doc.Text(ctx.Casing.Keyword("PRINT") + " "), expr.FormatScalar(p.Expression, scope: null));

    public Doc FormatUseStatement(UseStatement u) =>
        Doc.Text($"{ctx.Casing.Keyword("USE")} {ctx.Identifiers.FormatIdentifier(u.DatabaseName, TsqlIdentifierRole.Other)}");
}
