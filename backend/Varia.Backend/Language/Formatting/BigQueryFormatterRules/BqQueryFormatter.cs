using Varia.Backend.BigQuery;

namespace Varia.Backend.Language.Formatting.BigQueryFormatterRules;

/// <summary>
/// Formats GoogleSQL queries: <c>SELECT</c>, CTEs (<c>WITH [RECURSIVE]</c>), <c>FROM</c>/<c>JOIN</c>,
/// <c>UNNEST ... WITH OFFSET</c>, <c>* EXCEPT / REPLACE</c>, <c>WHERE</c>/<c>HAVING</c>/<c>QUALIFY</c>,
/// <c>GROUP BY</c>/<c>ORDER BY</c>/<c>WINDOW</c>/<c>LIMIT</c>, set operations, River alignment,
/// and BigQuery <c>|&gt;</c> pipe syntax.
/// </summary>
internal static class BqQueryFormatter
{
    public static Doc FormatQuery(BqFormatContext ctx, GoogleSqlQueryExpression query, bool isCteOrSubquery = false)
    {
        ctx.Tick();
        BqFormatContext.EnsureStack();
        return query switch
        {
            GoogleSqlWithQueryExpression withQ => FormatWithQuery(ctx, withQ, isCteOrSubquery),
            GoogleSqlSelectExpression sel => FormatSelect(ctx, sel, isCteOrSubquery),
            GoogleSqlFromQueryExpression fromQ => FormatFromClause(ctx, fromQ.FromClause, scope: null, isRiver: false),
            GoogleSqlSetOperationExpression setOp => FormatSetOperation(ctx, setOp, isCteOrSubquery),
            GoogleSqlParenthesizedQueryExpression parenQ => FormatParenthesizedQuery(ctx, parenQ, isCteOrSubquery),
            GoogleSqlPipeQueryExpression pipeQ => FormatPipeQuery(ctx, pipeQ, isCteOrSubquery),
            _ => Doc.Text(query.ToFullText())
        };
    }

    // ── WITH / CTEs ──

    private static Doc FormatWithQuery(BqFormatContext ctx, GoogleSqlWithQueryExpression withQ, bool isCteOrSubquery)
    {
        var w = withQ.WithClause;
        var addedCtes = new List<string>(w.Ctes.Count);
        var parts = new List<Doc>(w.Ctes.Count * 6 + 6)
        {
            BqLayoutHelpers.EmitToken(ctx, w.WithKeyword, BqTokenRules.FormatKeyword(ctx, w.WithKeyword))
        };
        if (w.RecursiveKeyword is not null)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, w.RecursiveKeyword, BqTokenRules.FormatKeyword(ctx, w.RecursiveKeyword)));
        }

        for (var i = 0; i < w.Ctes.Count; i++)
        {
            var cte = w.Ctes[i];
            if (i == 0)
            {
                parts.Add(Doc.Text(" "));
            }
            else
            {
                var blanks = Math.Min(ctx.Options.BlankBetweenCtes, ctx.Options.MaxBlankLines);
                parts.Add(blanks > 0 ? Doc.BlankLines(blanks) : Doc.HardLine);
            }

            // CTE name: NEVER cased by identCase; strip backticks only if legal & strip enabled
            var cteNameText = BqTokenRules.FormatIdentifierToken(ctx, cte.Name, allowIdentCase: false);
            parts.Add(BqLayoutHelpers.EmitToken(ctx, cte.Name, cteNameText));

            var asDoc = BqLayoutHelpers.EmitToken(ctx, cte.AsKeyword, BqTokenRules.FormatKeyword(ctx, cte.AsKeyword));
            if (ctx.Options.CteAsPlacement == "newLine")
            {
                parts.Add(Doc.HardLine);
                parts.Add(asDoc);
            }
            else
            {
                parts.Add(Doc.Text(" "));
                parts.Add(asDoc);
            }

            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, cte.OpenParen, "("));
            var cteBody = FormatQuery(ctx, cte.Query, isCteOrSubquery: true);
            parts.Add(ctx.Options.IndentBlocks
                ? Doc.Indent(Doc.Concat(Doc.HardLine, cteBody))
                : Doc.Concat(Doc.HardLine, cteBody));
            parts.Add(Doc.HardLine);
            parts.Add(BqLayoutHelpers.EmitToken(ctx, cte.CloseParen, ")"));

            if (cte.TrailingComma is not null)
            {
                parts.Add(BqLayoutHelpers.EmitSeparatorToken(ctx, cte.TrailingComma, ",", cte.CloseParen));
            }

            // Register CTE output columns for downstream CTEs and main query
            var cleanCte = BqTokenRules.UnquoteBacktickSingle(cte.Name.Text);
            if (!ctx.ActiveCteColumns.ContainsKey(cleanCte))
            {
                ctx.ActiveCteColumns[cleanCte] = BqRewriteRules.ExtractQueryOutputColumns(cte.Query);
                addedCtes.Add(cleanCte);
            }
        }

        try
        {
            parts.Add(Doc.HardLine);
            parts.Add(FormatQuery(ctx, withQ.Body, isCteOrSubquery));
        }
        finally
        {
            foreach (var c in addedCtes) ctx.ActiveCteColumns.Remove(c);
        }

        return Doc.Concat(parts);
    }

    // ── Set Operations (UNION / INTERSECT / EXCEPT) ──

    private static Doc FormatSetOperation(BqFormatContext ctx, GoogleSqlSetOperationExpression setOp, bool isCteOrSubquery)
    {
        // C4: Flatten left-leaning set-operation chains iteratively (`SELECT ... UNION ALL SELECT ... UNION ALL ...`)
        var spine = new List<GoogleSqlSetOperationExpression>();
        GoogleSqlQueryExpression leftmost = setOp;
        while (leftmost is GoogleSqlSetOperationExpression s)
        {
            spine.Add(s);
            leftmost = s.Left;
        }

        var blanks = Math.Min(ctx.Options.SetOpBlankLines, ctx.Options.MaxBlankLines);
        var sep = blanks > 0 ? Doc.BlankLines(blanks) : Doc.HardLine;
        var parts = new List<Doc>(spine.Count * 5 + 4)
        {
            FormatQuery(ctx, leftmost, isCteOrSubquery)
        };

        for (var i = spine.Count - 1; i >= 0; i--)
        {
            var cur = spine[i];
            parts.Add(sep);

            var opParts = new List<Doc>(10);
            foreach (var mode in cur.ModeKeywords ?? [])
            {
                opParts.Add(BqLayoutHelpers.EmitToken(ctx, mode, BqTokenRules.FormatKeyword(ctx, mode)));
                opParts.Add(Doc.Text(" "));
            }
            opParts.Add(BqLayoutHelpers.EmitToken(ctx, cur.OperatorKeyword, BqTokenRules.FormatKeyword(ctx, cur.OperatorKeyword)));
            if (cur.ModifierKeyword is not null)
            {
                opParts.Add(Doc.Text(" "));
                opParts.Add(BqLayoutHelpers.EmitToken(ctx, cur.ModifierKeyword, BqTokenRules.FormatKeyword(ctx, cur.ModifierKeyword)));
            }
            foreach (var cm in cur.ColumnMatchKeywords)
            {
                opParts.Add(Doc.Text(" "));
                opParts.Add(BqLayoutHelpers.EmitToken(ctx, cm, BqTokenRules.FormatKeyword(ctx, cm)));
            }
            if (cur.ColumnList is { } columns)
            {
                opParts.Add(Doc.Text(" "));
                opParts.Add(FormatSetOperationColumnList(ctx, columns));
            }
            parts.Add(Doc.Concat(opParts));
            parts.Add(sep);
            parts.Add(FormatQuery(ctx, cur.Right, isCteOrSubquery));

            if (cur.OrderByClause is { } ord)
            {
                parts.Add(Doc.HardLine);
                parts.Add(FormatOrderByClause(ctx, ord, new BqExpressionFormatter.ExprContext(), isRiver: false));
            }
            if (cur.LimitClause is { } lim)
            {
                parts.Add(Doc.HardLine);
                parts.Add(FormatLimitClause(ctx, lim, new BqExpressionFormatter.ExprContext()));
            }
        }

        return Doc.Concat(parts);
    }

    private static Doc FormatSetOperationColumnList(BqFormatContext ctx, GoogleSqlSetOperationColumnList list)
    {
        // Inline when it fits; otherwise, or when a line comment ends a line in it, one indented column per line.
        var items = new List<Doc>(list.Columns.Count * 2);
        for (var i = 0; i < list.Columns.Count; i++)
        {
            var col = list.Columns[i];
            items.Add(BqLayoutHelpers.EmitToken(ctx, col.Identifier, BqTokenRules.FormatIdentifierToken(ctx, col.Identifier, allowIdentCase: false)));
            if (i < list.Columns.Count - 1)
            {
                var next = list.Columns[i + 1].Identifier;
                items.Add(col.TrailingComma is { } comma && !BqLayoutHelpers.HasAnyComment(comma) && !BqLayoutHelpers.StartsWithLineComment(ctx, next)
                    ? Doc.Concat(Doc.Text(","), BqLayoutHelpers.InlineCommaSuffix(ctx, comma, next).Length > 1 ? Doc.Line : Doc.SoftLine)
                    : BqLayoutHelpers.EmitInlineComma(ctx, col.TrailingComma, next));
            }
            else if (col.TrailingComma is not null)
                items.Add(BqLayoutHelpers.EmitFinalTrailingComma(ctx, col.TrailingComma, isMultiLine: false, "trailing", allowAdd: false));
        }
        // A comment above the `)` stays with the columns, at their indent; the line break that ends it is the list's own.
        var closeComments = BqLayoutHelpers.EmitLeadingComments(ctx, list.CloseParen);
        if (closeComments is ConcatDoc { Parts: [.., LineDoc { Hard: true }] } concat)
            closeComments = Doc.Concat(concat.Parts.Take(concat.Parts.Count - 1).ToList());
        return Doc.Group(Doc.Concat(
            BqLayoutHelpers.EmitToken(ctx, list.OpenParen, "("),
            Doc.Indent(Doc.Concat(Doc.SoftLine, Doc.Concat(items), closeComments)),
            Doc.SoftLine,
            Doc.Text(")"),
            BqLayoutHelpers.EmitTrailingComments(ctx, list.CloseParen)));
    }

    private static Doc FormatParenthesizedQuery(BqFormatContext ctx, GoogleSqlParenthesizedQueryExpression pq, bool isCteOrSubquery)
    {
        var inner = FormatQuery(ctx, pq.Inner, isCteOrSubquery: true);
        var parts = new List<Doc>(8)
        {
            BqLayoutHelpers.EmitToken(ctx, pq.OpenParen, "("),
            ctx.Options.IndentBlocks ? Doc.Indent(Doc.Concat(Doc.HardLine, inner)) : Doc.Concat(Doc.HardLine, inner),
            Doc.HardLine,
            BqLayoutHelpers.EmitToken(ctx, pq.CloseParen, ")")
        };
        if (pq.OrderByClause is { } ord)
        {
            parts.Add(Doc.HardLine);
            parts.Add(FormatOrderByClause(ctx, ord, new BqExpressionFormatter.ExprContext(), isRiver: false));
        }
        if (pq.LimitClause is { } lim)
        {
            parts.Add(Doc.HardLine);
            parts.Add(FormatLimitClause(ctx, lim, new BqExpressionFormatter.ExprContext()));
        }
        return Doc.Concat(parts);
    }

    // ── SELECT ──

    private static Doc FormatSelect(BqFormatContext ctx, GoogleSqlSelectExpression sel, bool isCteOrSubquery)
    {
        var scope = BqRewriteRules.BuildSelectScope(ctx, sel);
        var outerRangeVars = ctx.VisibleRangeVariables;
        var selectRangeVars = outerRangeVars;
        if (sel.FromClause is not null)
        {
            selectRangeVars = new ScopedNameSet(outerRangeVars);
            CollectTableRangeVariables(sel.FromClause.Source, selectRangeVars);
        }

        var prevRangeVars = ctx.PushRangeVariables(selectRangeVars);
        try
        {
            var exprCtx = new BqExpressionFormatter.ExprContext(QueryScope: scope);
            var selectItemExprCtx = sel.AsModifier is not null
                ? exprCtx with { SuppressIdentCase = true }
                : exprCtx;

            // Check if this SELECT is eligible for single-line `shortStatementInline`
            // (including `SELECT * EXCEPT (a, b) FROM t;` and bare `SELECT 1` / `SELECT TRUE, FALSE`).
            var allowShortInline = !isCteOrSubquery && CanTryShortStatementInline(ctx, sel);

            var colLayout = isCteOrSubquery ? ctx.Options.CteColLayout : ctx.Options.ColLayout;
            var isRiver = ctx.IsRiver;

            // Build SELECT header modifiers (`DISTINCT`/`ALL`, `AS STRUCT`/`AS VALUE`)
            // H2: Defer SelectKeyword trailing comments to FormatSelectLeft / FormatSelectRiver so River uses EmitRiverClauseTrailingComments!
            var selectKwText = BqTokenRules.FormatKeyword(ctx, sel.SelectKeyword);
            var selectLeadComments = BqLayoutHelpers.EmitLeadingComments(ctx, sel.SelectKeyword);

            var modParts = new List<Doc>(4);
            if (sel.DistinctOrAll is not null)
                modParts.Add(BqLayoutHelpers.EmitToken(ctx, sel.DistinctOrAll, BqTokenRules.FormatKeyword(ctx, sel.DistinctOrAll)));
            if (sel.AsModifier is { } asMod)
            {
                if (modParts.Count > 0) modParts.Add(Doc.Text(" "));
                modParts.Add(BqLayoutHelpers.EmitToken(ctx, asMod.AsKeyword, BqTokenRules.FormatKeyword(ctx, asMod.AsKeyword)));
                modParts.Add(Doc.Text(" "));
                // M1: Only STRUCT and VALUE are built-in SELECT AS targets; preserve user proto/value-type names verbatim!
                var targetText = asMod.TargetKeyword.IsKeyword("STRUCT")
                    ? BqTokenRules.FormatTypeName(ctx, asMod.TargetKeyword)
                    : asMod.TargetKeyword.IsKeyword("VALUE")
                        ? BqTokenRules.FormatKeyword(ctx, asMod.TargetKeyword)
                        : asMod.TargetKeyword.Text;
                modParts.Add(BqLayoutHelpers.EmitToken(ctx, asMod.TargetKeyword, targetText));
            }
            var modDoc = Doc.Concat(modParts);

            // Pre-build SELECT item docs ONCE (zero duplicate edits!)
            var builtItems = new List<BuiltSelectItem>(sel.Items.Count);
            for (var i = 0; i < sel.Items.Count; i++)
            {
                var item = sel.Items[i];
                var hasBlankBefore = i > 0 && ctx.Options.PreserveSelectBlankLines
                    && BqLayoutHelpers.HasBlankLineBetweenWithSeparator(
                        BqLayoutHelpers.LastToken(sel.Items[i - 1]),
                        sel.Items[i - 1].TrailingComma,
                        BqLayoutHelpers.FirstToken(item));
                builtItems.Add(BuildSelectItem(ctx, item, selectItemExprCtx, hasBlankBefore));
            }

            // Fast path: `shortStatementInline` (when `inlineIfFits`, or `preserve` on bare/preserve single-line SELECT)
            if (allowShortInline && TryFormatShortSelectInline(ctx, sel, scope, outerRangeVars, selectLeadComments, selectKwText, modDoc, builtItems, out var inlineSelect))
            {
                return inlineSelect;
            }

            if (isRiver)
            {
                return FormatSelectRiver(ctx, sel, scope, outerRangeVars, exprCtx, selectLeadComments, selectKwText, modDoc, builtItems, colLayout);
            }

            return FormatSelectLeft(ctx, sel, scope, outerRangeVars, exprCtx, selectLeadComments, selectKwText, modDoc, builtItems, colLayout);
        }
        finally
        {
            ctx.RestoreRangeVariables(prevRangeVars);
        }
    }

    internal static void CollectTableRangeVariables(GoogleSqlTableExpression root, ScopedNameSet target)
    {
        var stack = new Stack<GoogleSqlTableExpression>();
        stack.Push(root);
        while (stack.Count > 0)
        {
            var cur = stack.Pop();
            switch (cur)
            {
                case GoogleSqlJoinTableExpression join:
                    stack.Push(join.Right);
                    stack.Push(join.Left);
                    break;
                case GoogleSqlParenthesizedTableExpression paren:
                    if (paren.Alias is not null)
                        target.Add(BqTokenRules.UnquoteBacktickSingle(paren.Alias.Alias.Text));
                    stack.Push(paren.Inner);
                    break;
                default:
                    RegisterSingleTableRangeVariable(cur, target);
                    break;
            }
        }
    }

    internal static void RegisterSingleTableRangeVariable(GoogleSqlTableExpression expr, ScopedNameSet target)
    {
        switch (expr)
        {
            case GoogleSqlTableReference tr:
                if (tr.Alias is not null)
                    target.Add(BqTokenRules.UnquoteBacktickSingle(tr.Alias.Alias.Text));
                else if (BqRewriteRules.ExtractTableLeafName(tr.Name) is { } leaf)
                    target.Add(leaf);
                break;
            case GoogleSqlUnnestTableExpression un when un.Alias is not null:
                target.Add(BqTokenRules.UnquoteBacktickSingle(un.Alias.Alias.Text));
                break;
            case GoogleSqlSubqueryTableExpression sub when sub.Alias is not null:
                target.Add(BqTokenRules.UnquoteBacktickSingle(sub.Alias.Alias.Text));
                break;
            case GoogleSqlTableFunctionExpression tvf when tvf.Alias is not null:
                target.Add(BqTokenRules.UnquoteBacktickSingle(tvf.Alias.Alias.Text));
                break;
            case GoogleSqlParenthesizedTableExpression par:
                if (par.Alias is not null)
                    target.Add(BqTokenRules.UnquoteBacktickSingle(par.Alias.Alias.Text));
                else
                    CollectTableRangeVariables(par.Inner, target);
                break;
            case GoogleSqlPivotTableExpression pivot when pivot.Alias is not null:
                target.Add(BqTokenRules.UnquoteBacktickSingle(pivot.Alias.Alias.Text));
                break;
            case GoogleSqlUnpivotTableExpression unpivot when unpivot.Alias is not null:
                target.Add(BqTokenRules.UnquoteBacktickSingle(unpivot.Alias.Alias.Text));
                break;
            case GoogleSqlMatchRecognizeTableExpression match when match.Alias is not null:
                target.Add(BqTokenRules.UnquoteBacktickSingle(match.Alias.Alias.Text));
                break;
            case GoogleSqlGraphTableExpression graph when graph.Alias is not null:
                target.Add(BqTokenRules.UnquoteBacktickSingle(graph.Alias.Alias.Text));
                break;
        }
    }

    internal static bool IsCorrelatedRangeVarPath(ScopedNameSet? visibleRangeVars, GoogleSqlNameNode name)
    {
        if (visibleRangeVars is null || name.Segments.Count < 2)
            return false;
        var seg0 = name.Segments[0];
        if (seg0.Tokens.Count != 1)
            return false;
        var first = BqTokenRules.UnquoteBacktickSingle(seg0.Text);
        return visibleRangeVars.Contains(first);
    }

    private sealed record BuiltSelectItem(
        Doc FullDoc,
        Doc ExprDoc,
        string? AliasSeparator, // "AS" or "" (implicit) or null (no alias)
        Doc? AliasDoc,
        GoogleSqlToken? FirstToken,
        GoogleSqlToken? LastToken,
        GoogleSqlToken? TrailingComma,
        bool HasLeadingBlankLine,
        bool AliasGapHasComments = false); // a comment between the expression and its alias

    private static BuiltSelectItem BuildSelectItem(
        BqFormatContext ctx,
        GoogleSqlSelectItem item,
        BqExpressionFormatter.ExprContext exprCtx,
        bool hasLeadingBlankLine)
    {
        if (item is GoogleSqlStarSelectItem star)
        {
            var starDoc = FormatStarSelectItem(ctx, star, exprCtx);
            var lastTok = star.ReplaceClause is not null ? star.ReplaceClause.CloseParen
                : star.ExceptClause is not null ? star.ExceptClause.CloseParen
                : star.StarToken;
            return new BuiltSelectItem(starDoc, starDoc, null, null, BqLayoutHelpers.FirstToken(star), lastTok, star.TrailingComma, hasLeadingBlankLine);
        }

        var exprItem = (GoogleSqlExpressionSelectItem)item;
        var isSentinelImplicitAlias = exprItem.Alias is not null
            && exprItem.Alias.AsKeyword is null
            && ctx.IsSentinelToken(exprItem.Alias.Alias);
        var itemExprCtx = exprCtx with { IsUnaliasedSelectOutput = exprItem.IsUnaliasedOutput || isSentinelImplicitAlias };
        var exprDoc = BqExpressionFormatter.FormatExpression(ctx, exprItem.Expression, itemExprCtx);

        if (exprItem.Alias is null)
        {
            return new BuiltSelectItem(
                exprDoc,
                exprDoc,
                null,
                null,
                BqLayoutHelpers.FirstToken(exprItem.Expression),
                BqLayoutHelpers.LastToken(exprItem.Expression),
                exprItem.TrailingComma,
                hasLeadingBlankLine);
        }

        var (aliasSep, aliasDoc, fullAliasPart) = FormatAliasClause(ctx, exprItem.Alias, isColumnAlias: true);
        var fullDoc = Doc.Concat(exprDoc, fullAliasPart);
        // A comment between the expression and its alias moves between the tokens around it on the next pass (`x AS /* c */ y`
        // under colAliasAs omit prints `x /* c */ y`; `x AS\n/* c */ y` prints `x AS /* c */ y`): wherever it sits, the
        // aligned list does not take it, on either pass.
        var aliasGapHasComments = (exprItem.Alias.AsKeyword is not null && BqLayoutHelpers.HasAnyComment(exprItem.Alias.AsKeyword))
            || BqLayoutHelpers.HasLeadingComment(exprItem.Alias.Alias)
            || (BqLayoutHelpers.LastToken(exprItem.Expression) is { } exprEnd && BqLayoutHelpers.HasTrailingComment(exprEnd));
        return new BuiltSelectItem(
            fullDoc,
            exprDoc,
            isSentinelImplicitAlias ? null : aliasSep,
            isSentinelImplicitAlias ? null : aliasDoc,
            BqLayoutHelpers.FirstToken(exprItem.Expression),
            exprItem.Alias.Alias,
            exprItem.TrailingComma,
            hasLeadingBlankLine,
            aliasGapHasComments);
    }

    private static (string Separator, Doc AliasDoc, Doc CombinedWithLeadingSpace) FormatAliasClause(
        BqFormatContext ctx,
        GoogleSqlAliasClause alias,
        bool isColumnAlias)
    {
        var ruleName = isColumnAlias ? "colAliasAs" : "tableAliasAs";
        var mode = ctx.CanNormalize(ruleName)
            ? (isColumnAlias ? ctx.Options.ColAliasAs : ctx.Options.TableAliasAs)
            : "preserve";

        // Never treat a masked template sentinel (`{{ ... }}` / `${ ... }`) as an alias for `AS` insertion/omission!
        if (ctx.IsSentinelToken(alias.Alias))
            mode = "preserve";

        var aliasText = BqTokenRules.FormatIdentifierToken(ctx, alias.Alias, allowIdentCase: false);
        var aliasDoc = BqLayoutHelpers.EmitToken(ctx, alias.Alias, aliasText);

        if (mode == "always")
        {
            if (alias.AsKeyword is not null)
            {
                var asText = BqTokenRules.FormatKeyword(ctx, alias.AsKeyword);
                var asDoc = BqLayoutHelpers.EmitToken(ctx, alias.AsKeyword, asText);
                return (asText, aliasDoc, Doc.Concat(Doc.Text(" "), asDoc, Doc.Text(" "), aliasDoc));
            }
            var insertedAs = BqTokenRules.FormatInsertedKeyword(ctx, "AS");
            ctx.RecordEdit("normalize", ruleName, null, insertedAs);
            return (insertedAs, aliasDoc, Doc.Concat(Doc.Text(" "), Doc.Text(insertedAs), Doc.Text(" "), aliasDoc));
        }

        if (mode == "omit")
        {
            if (alias.AsKeyword is not null)
            {
                ctx.RecordEdit("normalize", ruleName, alias.AsKeyword.Text, null);
                var omittedComments = BqLayoutHelpers.EmitOmittedTokenComments(ctx, alias.AsKeyword);
                return ("", aliasDoc, Doc.Concat(omittedComments, omittedComments is EmptyDoc ? Doc.Text(" ") : BqLayoutHelpers.SpaceAfter(omittedComments), aliasDoc));
            }
            return ("", aliasDoc, Doc.Concat(Doc.Text(" "), aliasDoc));
        }

        // preserve
        if (alias.AsKeyword is not null)
        {
            var asText = BqTokenRules.FormatKeyword(ctx, alias.AsKeyword);
            var asDoc = BqLayoutHelpers.EmitToken(ctx, alias.AsKeyword, asText);
            return (asText, aliasDoc, Doc.Concat(Doc.Text(" "), asDoc, Doc.Text(" "), aliasDoc));
        }
        return ("", aliasDoc, Doc.Concat(Doc.Text(" "), aliasDoc));
    }

    private static Doc FormatStarSelectItem(BqFormatContext ctx, GoogleSqlStarSelectItem star, BqExpressionFormatter.ExprContext exprCtx)
    {
        var parts = new List<Doc>(8);
        if (star.Qualifier is not null && star.DotToken is not null)
        {
            var qualRaw = BqTokenRules.RenderNameRaw(star.Qualifier);
            if (star.Qualifier.Segments.Count == 1
                && exprCtx.QueryScope is not null
                && exprCtx.QueryScope.TableNameToGeneratedAlias.TryGetValue(BqTokenRules.UnquoteBacktickSingle(qualRaw), out var genAlias))
            {
                ctx.RecordEdit("rewrite", "autoGenAliases", qualRaw, genAlias);
                parts.Add(BqLayoutHelpers.EmitToken(ctx, star.Qualifier.Segments[0].Tokens[0], genAlias));
            }
            else
            {
                parts.Add(FormatSimpleDottedQualifier(ctx, star.Qualifier));
            }
            parts.Add(BqLayoutHelpers.EmitToken(ctx, star.DotToken, "."));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, star.StarToken, "*"));
        }
        else if (exprCtx.QueryScope is { HasSingleTable: true, SingleSource: { IsUnnest: false, EffectiveQualifier: { } singleQual } }
            && ctx.CanRewrite("qualifyColumns")
            && ctx.Options.QualifyColumns == "qualify"
            && !ctx.Options.QualifySingleTableExempt
            && ctx.Options.QualifyExpandStarPrefix)
        {
            ctx.RecordEdit("rewrite", "qualifyColumns", null, singleQual + ".");
            parts.Add(BqLayoutHelpers.EmitLeadingComments(ctx, star.StarToken));
            parts.Add(Doc.Text(singleQual + ".*"));
            parts.Add(BqLayoutHelpers.EmitTrailingComments(ctx, star.StarToken));
        }
        else
        {
            parts.Add(BqLayoutHelpers.EmitToken(ctx, star.StarToken, "*"));
        }

        if (star.ExceptClause is { } ex)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(FormatExceptClause(ctx, ex));
        }
        if (star.ReplaceClause is { } rep)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(FormatReplaceClause(ctx, rep, exprCtx));
        }
        return Doc.Concat(parts);
    }

    private static Doc FormatSimpleDottedQualifier(BqFormatContext ctx, GoogleSqlNameNode name)
    {
        var parts = new List<Doc>(name.Segments.Count * 2);
        for (var i = 0; i < name.Segments.Count; i++)
        {
            if (i > 0) parts.Add(BqLayoutHelpers.EmitToken(ctx, name.Dots[i - 1], "."));
            foreach (var tok in name.Segments[i].Tokens)
                parts.Add(BqLayoutHelpers.EmitToken(ctx, tok, BqTokenRules.FormatIdentifierToken(ctx, tok, allowIdentCase: false)));
        }
        return Doc.Concat(parts);
    }

    private static Doc FormatExceptClause(BqFormatContext ctx, GoogleSqlExceptClause ex)
    {
        var kw = BqLayoutHelpers.EmitToken(ctx, ex.ExceptKeyword, BqTokenRules.FormatKeyword(ctx, ex.ExceptKeyword));
        var sp = BqLayoutHelpers.KwParenSpace(ctx, ex.ExceptKeyword, ex.OpenParen);
        var open = BqLayoutHelpers.EmitToken(ctx, ex.OpenParen, "(");
        var close = BqLayoutHelpers.EmitToken(ctx, ex.CloseParen, ")");

        var items = new List<BqLayoutHelpers.ListItemSpec>(ex.Columns.Count);
        foreach (var col in ex.Columns)
        {
            // EXCEPT column names match output column names: preserve case, strip backtick only if legal
            var colText = BqTokenRules.FormatIdentifierToken(ctx, col.Identifier, allowIdentCase: false);
            items.Add(new BqLayoutHelpers.ListItemSpec(
                BqLayoutHelpers.EmitToken(ctx, col.Identifier, colText),
                col.Identifier,
                col.Identifier,
                col.TrailingComma));
        }

        var listDoc = BqLayoutHelpers.FormatDelimitedList(
            ctx,
            items,
            ctx.Options.BqExceptLayout,
            breakOverN: 3,
            commaContext: "except",
            openContainerToken: ex.OpenParen,
            allowAddTrailingComma: false,
            estimatedPrefixWidth: 16);

        if (listDoc.HasForcedBreak
            || ctx.Options.BqExceptLayout == "alwaysBreak"
            || (items.Count == 1 && BqLayoutHelpers.IsSingleItemContainerBroken(ex.OpenParen, items[0].FirstToken, ctx.Options.BqExceptLayout)))
            return Doc.Concat(kw, Doc.Text(sp), open, Doc.Indent(Doc.Concat(Doc.HardLine, listDoc)), Doc.HardLine, close);
        return Doc.Concat(kw, Doc.Text(sp), open, listDoc, close);
    }

    private static Doc FormatReplaceClause(BqFormatContext ctx, GoogleSqlReplaceClause rep, BqExpressionFormatter.ExprContext exprCtx)
    {
        var kw = BqLayoutHelpers.EmitToken(ctx, rep.ReplaceKeyword, BqTokenRules.FormatKeyword(ctx, rep.ReplaceKeyword));
        var sp = BqLayoutHelpers.KwParenSpace(ctx, rep.ReplaceKeyword, rep.OpenParen);
        var open = BqLayoutHelpers.EmitToken(ctx, rep.OpenParen, "(");
        var close = BqLayoutHelpers.EmitToken(ctx, rep.CloseParen, ")");

        var items = new List<BqLayoutHelpers.ListItemSpec>(rep.Items.Count);
        foreach (var it in rep.Items)
        {
            var itemDoc = Doc.Concat(
                BqExpressionFormatter.FormatExpression(ctx, it.Expression, exprCtx with { IsUnaliasedSelectOutput = false }),
                Doc.Text(" "),
                BqLayoutHelpers.EmitToken(ctx, it.AsKeyword, BqTokenRules.FormatKeyword(ctx, it.AsKeyword)),
                Doc.Text(" "),
                BqLayoutHelpers.EmitToken(ctx, it.Alias, BqTokenRules.FormatIdentifierToken(ctx, it.Alias, allowIdentCase: false)));
            items.Add(new BqLayoutHelpers.ListItemSpec(itemDoc, BqLayoutHelpers.FirstToken(it.Expression), it.Alias, it.TrailingComma));
        }

        var listDoc = BqLayoutHelpers.FormatDelimitedList(
            ctx,
            items,
            ctx.Options.BqExceptLayout,
            breakOverN: 2,
            commaContext: "except",
            openContainerToken: rep.OpenParen,
            allowAddTrailingComma: false,
            estimatedPrefixWidth: 18);

        if (listDoc.HasForcedBreak
            || ctx.Options.BqExceptLayout == "alwaysBreak"
            || (items.Count == 1 && BqLayoutHelpers.IsSingleItemContainerBroken(rep.OpenParen, items[0].FirstToken, ctx.Options.BqExceptLayout)))
            return Doc.Concat(kw, Doc.Text(sp), open, Doc.Indent(Doc.Concat(Doc.HardLine, listDoc)), Doc.HardLine, close);
        return Doc.Concat(kw, Doc.Text(sp), open, listDoc, close);
    }

    private static bool HasInternalCommentWithNewline(GoogleSqlSelectExpression sel)
    {
        var first = sel.SelectKeyword;
        var last = BqLayoutHelpers.LastToken(sel);

        foreach (var tok in sel.DescendantTokens())
        {
            if (!ReferenceEquals(tok, first))
            {
                for (var i = 0; i < tok.LeadingTrivia.Count; i++)
                {
                    var tr = tok.LeadingTrivia[i];
                    if (tr.Kind is GoogleSqlTriviaKind.DashComment or GoogleSqlTriviaKind.HashComment
                        || (tr.Kind == GoogleSqlTriviaKind.BlockComment && tr.Text.Contains('\n')))
                        return true;
                }
            }
            var isLastToken = ReferenceEquals(tok, last);
            for (var i = 0; i < tok.TrailingTrivia.Count; i++)
            {
                var tr = tok.TrailingTrivia[i];
                if (tr.Kind == GoogleSqlTriviaKind.BlockComment && tr.Text.Contains('\n'))
                    return true;
                if (tr.Kind is GoogleSqlTriviaKind.DashComment or GoogleSqlTriviaKind.HashComment)
                {
                    // Only a single trailing line comment on the very last token of `sel` stays on one line
                    // (across `;` migration); any interior line comment forces an internal line break.
                    if (!isLastToken || BqLayoutHelpers.HasCommentAfter(tok.TrailingTrivia, i + 1))
                        return true;
                }
            }
        }
        return false;
    }

    private static bool CanTryShortStatementInline(BqFormatContext ctx, GoogleSqlSelectExpression sel)
    {
        if (ctx.Options.ShortStatementInline == "never") return false;
        if (sel.HavingClause is not null || sel.QualifyClause is not null || sel.WindowClause is not null) return false;
        if (HasInternalCommentWithNewline(sel)) return false;

        if (ctx.Options.ShortStatementInline == "preserve")
        {
            // Keep bare `SELECT 1` / `SELECT TRUE, FALSE` inline when already single-line in source,
            // OR any single-line query when colLayout == preserve & clauseAlign == preserve.
            var singleLineInSource = sel.Span.StartLine == sel.Span.EndLine;
            if (!singleLineInSource) return false;
            if (sel.FromClause is null && sel.WhereClause is null && sel.GroupByClause is null
                && sel.OrderByClause is null && sel.LimitClause is null)
                return true;
            return ctx.Options.ColLayout == "preserve" && ctx.Options.ClauseAlign == "preserve";
        }

        // inlineIfFits: allow simple single-table SELECTs (including `SELECT * EXCEPT (...) FROM t`)
        if (sel.FromClause?.Source is GoogleSqlJoinTableExpression or GoogleSqlSubqueryTableExpression) return false;
        return true;
    }

    private static bool TryFormatShortSelectInline(
        BqFormatContext ctx,
        GoogleSqlSelectExpression sel,
        BqQueryScope scope,
        ScopedNameSet? outerRangeVars,
        Doc selectLeadComments,
        string selectKwText,
        Doc modDoc,
        List<BuiltSelectItem> builtItems,
        out Doc result)
    {
        result = Doc.Empty;
        if (sel.HavingClause is not null || sel.QualifyClause is not null || sel.WindowClause is not null) return false;
        if (BqLayoutHelpers.HasTrailingComment(sel.SelectKeyword)) return false;

        // Check items can render flat without breaking
        var limit = ctx.EffectiveMaxLineWidth > 0
            ? Math.Min(ctx.Options.ShortStatementMaxChars, ctx.EffectiveMaxLineWidth)
            : ctx.Options.ShortStatementMaxChars;

        var noFollowingClauses = sel.FromClause is null && sel.WhereClause is null && sel.GroupByClause is null
            && sel.OrderByClause is null && sel.LimitClause is null;

        var flatParts = new List<Doc>(16) { Doc.Text(selectKwText) };
        if (modDoc is not EmptyDoc) { flatParts.Add(Doc.Text(" ")); flatParts.Add(modDoc); }
        flatParts.Add(Doc.Text(" "));

        for (var i = 0; i < builtItems.Count; i++)
        {
            var isLastOpen = noFollowingClauses && i == builtItems.Count - 1;
            if (isLastOpen ? BqLayoutHelpers.HasInternalForcedBreak(builtItems[i].FullDoc, ctx) : builtItems[i].FullDoc.HasForcedBreak)
                return false;
            if (builtItems[i].TrailingComma is { } tc && BqLayoutHelpers.HasAnyComment(tc)) return false;
            flatParts.Add(builtItems[i].FullDoc);
            if (i < builtItems.Count - 1)
            {
                flatParts.Add(Doc.Text(BqLayoutHelpers.InlineCommaSuffix(ctx, builtItems[i].TrailingComma, builtItems[i + 1].FirstToken)));
            }
            else if (builtItems[i].TrailingComma is { } finalTc)
            {
                // Preserve existing trailing comma if Normalize off, preserve, or comma is at protected span / unclosed range end (C1)
                if (!BqLayoutHelpers.RemovesFinalComma(ctx, finalTc))
                {
                    flatParts.Add(Doc.Text(","));
                }
            }
        }

        // Measure estimate BEFORE formatting FROM/WHERE/etc. so we don't do wasted work if header already exceeds limit
        var headerAndItems = Doc.Concat(flatParts);
        if (noFollowingClauses)
        {
            if (!BqLayoutHelpers.TryRenderDocFlatWithSuffix(headerAndItems, out var headFlat, out _, out _, allowConvertEndBlock: ctx.PrintConfig.AllowEofLineComment, excludeEndBlockComment: true, ctx: ctx, maxLength: limit))
                return false;
            // H1: Exclude trailing line/block-comment width so Pass 1 (before `;`) and Pass 2 (after `;` migration) compute identical widths!
            if (headFlat.Length > limit) return false;
        }
        else
        {
            if (!BqLayoutHelpers.TryRenderDocFlat(headerAndItems, out var headFlat, ctx: ctx, maxLength: limit) || headFlat.Length > limit)
                return false;
        }

        // If `whereAnchor` is active on a WHERE clause, let standard multi-line formatting handle it cleanly!
        if (sel.WhereClause is not null && ctx.CanRewrite("whereAnchor") && ctx.Options.WhereAnchor is "TRUE" or "1=1")
            return false;

        // C3 & H3: Checkpoint context before building clause docs (no whitespace-sensitive Span.Length pre-check!);
        // on overflow or non-flat result, roll back and return false so FormatSelect falls through with zero duplicate edits!
        var cp = ctx.Checkpoint();
        var ectx = new BqExpressionFormatter.ExprContext(QueryScope: scope);
        Doc? fromDoc = sel.FromClause is { } fromC ? FormatFromClause(ctx, fromC, scope, isRiver: false, outerRangeVars) : null;
        Doc? whereDoc = null;
        if (sel.WhereClause is { } whereC)
        {
            var anchor = BqRewriteRules.PlanClauseAnchor(ctx, "whereAnchor", ctx.Options.WhereAnchor, whereC.Predicate, isDmlWhere: false);
            var removedComments = new List<Doc>();
            foreach (var rt in anchor.RemovedTokens)
                removedComments.Add(BqLayoutHelpers.EmitOmittedTokenComments(ctx, rt));
            whereDoc = Doc.Concat(
                BqLayoutHelpers.EmitToken(ctx, whereC.WhereKeyword, BqTokenRules.FormatKeyword(ctx, whereC.WhereKeyword)),
                Doc.Concat(removedComments),
                Doc.Text(" "),
                BqExpressionFormatter.FormatBooleanChain(ctx, anchor.EffectivePredicate, ectx, layoutOverride: "inline", forceLeadingBool: anchor.ForceLeadingBool, anchor: anchor));
        }
        Doc? grpDoc = sel.GroupByClause is { } grpC ? FormatGroupByClause(ctx, grpC, ectx, isRiver: false) : null;
        Doc? ordDoc = sel.OrderByClause is { } ordC ? FormatOrderByInline(ctx, ordC, ectx) : null;
        Doc? limDoc = sel.LimitClause is { } limC ? FormatLimitClause(ctx, limC, ectx) : null;

        var inlineParts = new List<Doc>(flatParts);
        if (fromDoc is not null) { inlineParts.Add(Doc.Text(" ")); inlineParts.Add(fromDoc); }
        if (whereDoc is not null) { inlineParts.Add(Doc.Text(" ")); inlineParts.Add(whereDoc); }
        if (grpDoc is not null) { inlineParts.Add(Doc.Text(" ")); inlineParts.Add(grpDoc); }
        if (ordDoc is not null) { inlineParts.Add(Doc.Text(" ")); inlineParts.Add(ordDoc); }
        if (limDoc is not null) { inlineParts.Add(Doc.Text(" ")); inlineParts.Add(limDoc); }

        var candidate = Doc.Concat(inlineParts);
        if (BqLayoutHelpers.TryRenderDocFlatWithSuffix(candidate, out var fullFlat, out _, out _, allowConvertEndBlock: ctx.PrintConfig.AllowEofLineComment, excludeEndBlockComment: true, ctx: ctx, maxLength: limit))
        {
            if (fullFlat.Length <= limit)
            {
                // Commit final trailing comma removal edit only when inline fits and comma is not protected (C1)
                if (builtItems.Count > 0 && BqLayoutHelpers.RemovesFinalComma(ctx, builtItems[^1].TrailingComma))
                    ctx.RecordEdit("normalize", "bqTrailingComma", ",", null);
                result = selectLeadComments is not EmptyDoc ? Doc.Concat(selectLeadComments, candidate) : candidate;
                return true;
            }
        }

        ctx.Rollback(cp);
        return false;
    }

    private static Doc FormatSelectLeft(
        BqFormatContext ctx,
        GoogleSqlSelectExpression sel,
        BqQueryScope scope,
        ScopedNameSet? outerRangeVars,
        BqExpressionFormatter.ExprContext exprCtx,
        Doc selectLeadComments,
        string selectKwText,
        Doc modDoc,
        List<BuiltSelectItem> builtItems,
        string colLayout)
    {
        var parts = new List<Doc>(24);
        if (selectLeadComments is not EmptyDoc) parts.Add(selectLeadComments);

        // SELECT [DISTINCT|ALL] [AS STRUCT|VALUE]
        var selectTrailComments = BqLayoutHelpers.EmitTrailingComments(ctx, sel.SelectKeyword);
        var selectHeader = new List<Doc>(4) { Doc.Text(selectKwText) };
        if (selectTrailComments is not EmptyDoc) selectHeader.Add(selectTrailComments);
        if (modDoc is not EmptyDoc)
        {
            if (ctx.Options.DistinctTopPlacement == "breakAfter")
                selectHeader.Add(Doc.Indent(Doc.Concat(Doc.HardLine, modDoc)));
            else
            {
                selectHeader.Add(Doc.Text(" "));
                selectHeader.Add(modDoc);
            }
        }
        parts.Add(Doc.Concat(selectHeader));

        // SELECT column list
        var headerEndTok = sel.AsModifier?.TargetKeyword ?? sel.DistinctOrAll ?? sel.SelectKeyword;
        var nlAfterSelect = ctx.Options.NlAfterSelect && (colLayout != "inline");
        if (colLayout == "preserve" && builtItems.Count > 0 && builtItems[0].FirstToken is { } firstColTok)
            nlAfterSelect = BqLayoutHelpers.HasNewlineBetween(headerEndTok, firstColTok);
        var listCheckpoint = ctx.Checkpoint();
        var listDoc = FormatSelectItemList(ctx, sel, builtItems, colLayout, isRiver: false, nlAfterSelect: nlAfterSelect);
        var listBreaks = BqLayoutHelpers.HasInternalForcedBreak(listDoc, ctx);
        var headerHasTrailingComment = BqLayoutHelpers.HasTrailingComment(headerEndTok);
        var firstItemHasStandaloneLeadingComment = builtItems.Count > 0 && BqLayoutHelpers.HasStandaloneLeadingComment(builtItems[0].FirstToken);
        var breakAfterSelect = nlAfterSelect || (listBreaks && ctx.Options.NlAfterSelect) || headerHasTrailingComment || firstItemHasStandaloneLeadingComment;
        if (breakAfterSelect && !nlAfterSelect && colLayout == "preserve")
        {
            // colLayout 'preserve' reads nlAfterSelect from the source, so the next pass reads the line break printed here as
            // the source's: lay the list out as it will then (a one-item list that breaks takes bqTrailingComma 'add').
            ctx.Rollback(listCheckpoint);
            listDoc = FormatSelectItemList(ctx, sel, builtItems, colLayout, isRiver: false, nlAfterSelect: true);
        }

        if (breakAfterSelect)
        {
            parts.Add(Doc.Indent(Doc.Concat(Doc.HardLine, listDoc)));
        }
        else if (ctx.Options.SelectFirstColAlign == "afterKeyword" && listBreaks)
        {
            var alignCols = selectKwText.Length + 1;
            if (modDoc is not EmptyDoc && ctx.Options.DistinctTopPlacement != "breakAfter" && BqLayoutHelpers.TryRenderDocFlat(modDoc, out var modFlatForAlign))
                alignCols += modFlatForAlign.Length + 1;
            parts.Add(Doc.Text(" "));
            parts.Add(Doc.Align(alignCols, listDoc));
        }
        else
        {
            parts.Add(Doc.Text(" "));
            parts.Add(Doc.Indent(listDoc));
        }

        // FROM
        if (sel.FromClause is { } fromC)
        {
            parts.Add(Doc.HardLine);
            parts.Add(FormatFromClause(ctx, fromC, scope, isRiver: false, outerRangeVars));
        }

        // WHERE
        if (sel.WhereClause is { } whereC)
        {
            parts.Add(Doc.HardLine);
            parts.Add(FormatPredicateClauseLeft(ctx, whereC.WhereKeyword, whereC.Predicate, exprCtx, "whereAnchor", ctx.Options.WhereAnchor, isDmlWhere: false));
        }

        // GROUP BY
        if (sel.GroupByClause is { } grpC)
        {
            parts.Add(Doc.HardLine);
            parts.Add(FormatGroupByClause(ctx, grpC, exprCtx, isRiver: false));
        }

        // HAVING
        if (sel.HavingClause is { } havC)
        {
            parts.Add(Doc.HardLine);
            parts.Add(FormatPredicateClauseLeft(ctx, havC.HavingKeyword, havC.Predicate, exprCtx, "havingAnchor", ctx.Options.HavingAnchor, isDmlWhere: false));
        }

        // QUALIFY
        if (sel.QualifyClause is { } qualC)
        {
            parts.Add(Doc.HardLine);
            parts.Add(FormatPredicateClauseLeft(ctx, qualC.QualifyKeyword, qualC.Predicate, exprCtx, "qualifyAnchor", ctx.Options.QualifyAnchor, isDmlWhere: false));
        }

        // WINDOW
        if (sel.WindowClause is { } winC)
        {
            parts.Add(Doc.HardLine);
            parts.Add(FormatWindowClause(ctx, winC, exprCtx));
        }

        // ORDER BY
        if (sel.OrderByClause is { } ordC)
        {
            parts.Add(Doc.HardLine);
            parts.Add(FormatOrderByClause(ctx, ordC, exprCtx, isRiver: false));
        }

        // LIMIT
        if (sel.LimitClause is { } limC)
        {
            parts.Add(Doc.HardLine);
            parts.Add(FormatLimitClause(ctx, limC, exprCtx));
        }

        return Doc.Concat(parts);
    }

    private static void AddRiverLeadingComments(BqFormatContext ctx, GoogleSqlToken tok, List<RiverEntry> entries, bool alignWithKeyword = false)
    {
        if (BqLayoutHelpers.HasLeadingComment(tok)) AddRiverCommentEntries(ctx, tok.LeadingTrivia, entries, alignWithKeyword);
    }

    private static void AddRiverCommentEntries(BqFormatContext ctx, IReadOnlyList<GoogleSqlTrivia> trivia, List<RiverEntry> entries, bool alignWithKeyword = false)
    {
        for (var i = 0; i < trivia.Count; i++)
        {
            var tr = trivia[i];
            if (!BqLayoutHelpers.IsCommentTrivia(tr)) continue;
            var isSentinel = ctx.IsSentinelText(tr.Text);
            var formatted = BqTokenRules.FormatComment(ctx, tr, canConvertToLineComment: true);
            var isLine = formatted.StartsWith("--", StringComparison.Ordinal) || formatted.StartsWith('#');
            var doc = (isSentinel || formatted.Contains('\n'))
                ? Doc.Verbatim(formatted)
                : Doc.Text(formatted, isLineComment: isLine);
            // A template glued to the template before it (`${a}${b}`) shares its line, still glued.
            if (isSentinel && i > 0 && BqLayoutHelpers.IsCommentTrivia(trivia[i - 1]) && ctx.IsSentinelText(trivia[i - 1].Text)
                && entries.Count > 0 && entries[^1].IsStandaloneComment)
            {
                entries[^1] = entries[^1] with { Body = Doc.Concat(entries[^1].Body, doc) };
                continue;
            }
            entries.Add(new RiverEntry("", doc, IsStandaloneComment: true, AlignsWithNextKeyword: alignWithKeyword));
        }
    }

    /// <summary>
    /// The comments of the words River prints together as one clause keyword (<c>GROUP BY</c>, <c>LEFT OUTER JOIN</c>,
    /// <c>WHERE</c> and an anchor it drops). The next pass reads every comment printed on the keyword's line as the last
    /// word's, and one on a line below it as the body's first token's, which can lay the body out differently. So the
    /// words' trailing comments share the keyword's line when only the last of them is a line comment; when a line comment
    /// comes before another of them (<c>LEFT -- a</c> then <c>JOIN /* b */</c>), they go above the clause in source order
    /// with the words' leading comments, where the next pass reads them all as the first word's. Leading comments are added
    /// to <paramref name="entries"/>; the returned doc goes on the keyword's line.
    /// </summary>
    private static Doc AddRiverClauseWordComments(BqFormatContext ctx, IReadOnlyList<GoogleSqlToken> words, List<RiverEntry> entries)
    {
        if (!RiverClauseCommentsShareLine(words))
        {
            foreach (var w in words)
            {
                AddRiverLeadingComments(ctx, w, entries);
                AddRiverCommentEntries(ctx, w.TrailingTrivia, entries);
            }
            return Doc.Empty;
        }
        foreach (var w in words)
            AddRiverLeadingComments(ctx, w, entries);
        return EmitRiverClauseTrailingComments(ctx, words);
    }

    private static bool RiverClauseCommentsShareLine(IReadOnlyList<GoogleSqlToken> words)
    {
        var afterLineComment = false;
        foreach (var w in words)
        {
            foreach (var tr in w.TrailingTrivia)
            {
                if (!BqLayoutHelpers.IsCommentTrivia(tr)) continue;
                if (afterLineComment) return false;
                afterLineComment = tr.Kind is GoogleSqlTriviaKind.DashComment or GoogleSqlTriviaKind.HashComment;
            }
        }
        return true;
    }

    /// <summary>
    /// H7: Emits the trailing comments of a River clause keyword's words on the keyword's line (no stray leading space, no
    /// double spaces), spaced as EmitTrailingComments spaces them: on lines of their own (`BY /* a */` then `-- t`), the next
    /// pass read the later ones as the body's first token's and laid the clause out differently. Callers with more than one
    /// word check <see cref="RiverClauseCommentsShareLine"/> first.
    /// </summary>
    private static Doc EmitRiverClauseTrailingComments(BqFormatContext ctx, IReadOnlyList<GoogleSqlToken> words)
    {
        var comments = new List<GoogleSqlTrivia>(4);
        foreach (var w in words)
            foreach (var tr in w.TrailingTrivia)
                if (BqLayoutHelpers.IsCommentTrivia(tr)) comments.Add(tr);
        if (comments.Count == 0) return Doc.Empty;
        var parts = new List<Doc>(comments.Count * 2);
        for (var i = 0; i < comments.Count; i++)
        {
            var tr = comments[i];
            var isSentinel = ctx.IsSentinelText(tr.Text);
            // Output always emits a HardLine after the last comment, so a single-line block comment there converts cleanly.
            var formatted = BqTokenRules.FormatComment(ctx, tr, canConvertToLineComment: i == comments.Count - 1);
            var isLine = formatted.StartsWith("--", StringComparison.Ordinal) || formatted.StartsWith('#');
            if (i > 0) parts.Add(Doc.Text(isLine ? new string(' ', ctx.Options.TrailCommentGap) : " "));
            parts.Add(isSentinel || formatted.Contains('\n')
                ? Doc.Verbatim(formatted)
                : Doc.Text(formatted, isLineComment: isLine));
        }
        return Doc.Concat(parts);
    }

    private static Doc PrependTrailingClauseComments(BqFormatContext ctx, GoogleSqlToken tok, Doc body) =>
        PrependRiverClauseComments(EmitRiverClauseTrailingComments(ctx, [tok]), body);

    private static Doc PrependRiverClauseComments(Doc trail, Doc body) =>
        trail is EmptyDoc ? body : Doc.Concat(trail, Doc.HardLine, body);

    private static Doc FormatSelectRiver(
        BqFormatContext ctx,
        GoogleSqlSelectExpression sel,
        BqQueryScope scope,
        ScopedNameSet? outerRangeVars,
        BqExpressionFormatter.ExprContext exprCtx,
        Doc selectLeadComments,
        string selectKwText,
        Doc modDoc,
        List<BuiltSelectItem> builtItems,
        string colLayout)
    {
        var entries = new List<RiverEntry>(12);
        var selectLabel = selectKwText;
        Doc? overflowModDoc = null;
        GoogleSqlToken? foldedHeaderTrailTok = null;
        if (modDoc is not EmptyDoc)
        {
            // H1 / M4: Fold DISTINCT/ALL/AS STRUCT into selectLabel only when SELECT has no trailing comment and
            // modifier tokens have no leading comments (or interior comments); hoist any trailing comment on the final
            // modifier token via PrependTrailingClauseComments so Pass 1 and Pass 2 keep identical river gutter width!
            var distinctHasLead = sel.DistinctOrAll is not null && BqLayoutHelpers.HasLeadingComment(sel.DistinctOrAll);
            var distinctHasTrailNl = sel.DistinctOrAll is not null && BqLayoutHelpers.HasTrailingCommentFollowedByNewline(sel.DistinctOrAll);
            var asHasLeadOrInterior = sel.AsModifier is not null
                && (BqLayoutHelpers.HasLeadingComment(sel.AsModifier.AsKeyword)
                    || BqLayoutHelpers.HasTrailingComment(sel.AsModifier.AsKeyword)
                    || BqLayoutHelpers.HasLeadingComment(sel.AsModifier.TargetKeyword)
                    || (sel.DistinctOrAll is not null && BqLayoutHelpers.HasTrailingComment(sel.DistinctOrAll)));
            var asHasTrailNl = sel.AsModifier is not null && BqLayoutHelpers.HasTrailingCommentFollowedByNewline(sel.AsModifier.TargetKeyword);

            if (BqLayoutHelpers.HasTrailingComment(sel.SelectKeyword) || distinctHasLead || asHasLeadOrInterior)
            {
                overflowModDoc = modDoc;
            }
            else if (asHasTrailNl || (distinctHasTrailNl && sel.AsModifier is null))
            {
                var labelParts = new List<string>(4) { selectKwText };
                if (sel.DistinctOrAll is not null)
                    labelParts.Add(BqTokenRules.FormatKeyword(ctx, sel.DistinctOrAll));
                if (sel.AsModifier is { } asMod)
                {
                    labelParts.Add(BqTokenRules.FormatKeyword(ctx, asMod.AsKeyword));
                    var targetText = asMod.TargetKeyword.IsKeyword("STRUCT")
                        ? BqTokenRules.FormatTypeName(ctx, asMod.TargetKeyword)
                        : asMod.TargetKeyword.IsKeyword("VALUE")
                            ? BqTokenRules.FormatKeyword(ctx, asMod.TargetKeyword)
                            : asMod.TargetKeyword.Text;
                    labelParts.Add(targetText);
                }
                selectLabel = string.Join(' ', labelParts);
                foldedHeaderTrailTok = asHasTrailNl ? sel.AsModifier!.TargetKeyword : sel.DistinctOrAll;
            }
            else
            {
                var modBlockEdits = new List<(string Rule, string Before, string After)>();
                if (BqLayoutHelpers.TryRenderDocFlat(modDoc, out var modFlat, modBlockEdits, ctx: ctx))
                {
                    foreach (var (rule, before, after) in modBlockEdits)
                        ctx.RecordEdit("normalize", rule, before, after);
                    selectLabel = selectKwText + " " + modFlat;
                }
                else
                {
                    overflowModDoc = modDoc; // C3: Never drop DISTINCT / AS STRUCT when it carries comments!
                }
            }
        }

        var selectBody = FormatSelectItemList(ctx, sel, builtItems, colLayout, isRiver: true, nlAfterSelect: false);
        if (overflowModDoc is not null)
            selectBody = Doc.Concat(overflowModDoc, Doc.HardLine, selectBody);
        if (foldedHeaderTrailTok is not null)
            selectBody = PrependTrailingClauseComments(ctx, foldedHeaderTrailTok, selectBody);
        // H2: Use EmitRiverClauseTrailingComments via PrependTrailingClauseComments (matching FROM/WHERE/GROUP BY/ORDER BY!)
        selectBody = PrependTrailingClauseComments(ctx, sel.SelectKeyword, selectBody);
        entries.Add(new RiverEntry(selectLabel, selectBody));

        if (sel.FromClause is { } fromC)
        {
            AddFromRiverEntries(ctx, fromC, scope, outerRangeVars, entries);
        }

        if (sel.WhereClause is { } whereC)
        {
            AddPredicateRiverEntries(ctx, whereC.WhereKeyword, whereC.Predicate, exprCtx, "whereAnchor", ctx.Options.WhereAnchor, isDmlWhere: false, entries);
        }

        if (sel.GroupByClause is { } grpC)
        {
            var grpTrail = AddRiverClauseWordComments(ctx, [grpC.GroupKeyword, grpC.ByKeyword], entries);
            var grpKw = BqTokenRules.FormatKeyword(ctx, grpC.GroupKeyword) + " " + BqTokenRules.FormatKeyword(ctx, grpC.ByKeyword);
            var grpBody = PrependRiverClauseComments(grpTrail, FormatGroupByBody(ctx, grpC, exprCtx));
            entries.Add(new RiverEntry(grpKw, grpBody));
        }

        if (sel.HavingClause is { } havC)
        {
            AddPredicateRiverEntries(ctx, havC.HavingKeyword, havC.Predicate, exprCtx, "havingAnchor", ctx.Options.HavingAnchor, isDmlWhere: false, entries);
        }

        if (sel.QualifyClause is { } qualC)
        {
            AddPredicateRiverEntries(ctx, qualC.QualifyKeyword, qualC.Predicate, exprCtx, "qualifyAnchor", ctx.Options.QualifyAnchor, isDmlWhere: false, entries);
        }

        if (sel.WindowClause is { } winC)
        {
            AddRiverLeadingComments(ctx, winC.WindowKeyword, entries);
            var winKw = BqTokenRules.FormatKeyword(ctx, winC.WindowKeyword);
            var winBody = PrependTrailingClauseComments(ctx, winC.WindowKeyword, FormatWindowBody(ctx, winC, exprCtx));
            entries.Add(new RiverEntry(winKw, winBody));
        }

        if (sel.OrderByClause is { } ordC)
        {
            var ordTrail = AddRiverClauseWordComments(ctx, [ordC.OrderKeyword, ordC.ByKeyword], entries);
            var ordKw = BqTokenRules.FormatKeyword(ctx, ordC.OrderKeyword) + " " + BqTokenRules.FormatKeyword(ctx, ordC.ByKeyword);
            var ordBody = PrependRiverClauseComments(ordTrail, FormatOrderByBody(ctx, ordC, exprCtx));
            entries.Add(new RiverEntry(ordKw, ordBody));
        }

        if (sel.LimitClause is { } limC)
        {
            AddRiverLeadingComments(ctx, limC.LimitKeyword, entries);
            var limKw = BqTokenRules.FormatKeyword(ctx, limC.LimitKeyword);
            var limBody = PrependTrailingClauseComments(ctx, limC.LimitKeyword, FormatLimitBody(ctx, limC, exprCtx));
            entries.Add(new RiverEntry(limKw, limBody));
        }

        var riverDoc = Doc.RiverBlock(
            entries,
            anchor: ctx.Options.RiverAnchor,
            includeJoins: ctx.Options.RiverIncludeJoins,
            indentBody: ctx.Options.ClauseAlign == "riverIndent");

        return selectLeadComments is not EmptyDoc
            ? Doc.Concat(selectLeadComments, riverDoc)
            : riverDoc;
    }

    private static Doc FormatSelectItemList(
        BqFormatContext ctx,
        GoogleSqlSelectExpression sel,
        List<BuiltSelectItem> builtItems,
        string colLayout,
        bool isRiver,
        bool nlAfterSelect)
    {
        var commaPos = ctx.ResolveCommaPos("select");
        var openHeaderTok = sel.AsModifier?.TargetKeyword ?? sel.DistinctOrAll ?? sel.SelectKeyword;

        // M5: Compute `isMultiLine` using the exact same criteria as FormatDelimitedList (including inlineIfFits overflow & preserve source breaks!)
        // Under nlAfterSelect the line break after SELECT is the formatter's own, so colLayout 'respectFirstBreak' reads only
        // the break between the first two items: counted, it broke every list on the next pass whose first pass kept it inline.
        var firstBreakTok = nlAfterSelect ? null : openHeaderTok;
        var sourceFirstBroken = (builtItems.Count > 0 && firstBreakTok is not null && builtItems[0].FirstToken is { } f0 && BqLayoutHelpers.HasNewlineBetween(firstBreakTok, f0))
            || (builtItems.Count > 1 && BqLayoutHelpers.HasNewlineBetweenWithSeparator(builtItems[0].LastToken, builtItems[0].TrailingComma, builtItems[1].FirstToken));
        var sourceAnyBroken = false;
        if (colLayout == "preserve")
        {
            for (var i = 0; i < builtItems.Count - 1; i++)
            {
                if (BqLayoutHelpers.HasNewlineBetweenWithSeparator(builtItems[i].LastToken, builtItems[i].TrailingComma, builtItems[i + 1].FirstToken))
                {
                    sourceAnyBroken = true;
                    break;
                }
            }
        }
        var estimatedPrefix = isRiver ? 10 : 8;
        var widthOverflow = false;
        if (colLayout is "inlineIfFits" or "breakOverN" or "respectFirstBreak" && ctx.EffectiveMaxLineWidth > 0)
        {
            var len = estimatedPrefix;
            for (var i = 0; i < builtItems.Count; i++)
            {
                if (i == builtItems.Count - 1)
                {
                    if (!BqLayoutHelpers.TryRenderDocFlatWithSuffix(builtItems[i].FullDoc, out var flatLast, out _, out _, excludeEndBlockComment: true, ctx: ctx, maxLength: ctx.EffectiveMaxLineWidth - len))
                    {
                        widthOverflow = true;
                        break;
                    }
                    len += flatLast.Length;
                }
                else
                {
                    if (!BqLayoutHelpers.TryRenderDocFlat(builtItems[i].FullDoc, out var flat, ctx: ctx, maxLength: ctx.EffectiveMaxLineWidth - len))
                    {
                        widthOverflow = true;
                        break;
                    }
                    len += flat.Length + (ctx.Options.CommaSpacing == "none" ? 1 : 2);
                }
                if (len > ctx.EffectiveMaxLineWidth) { widthOverflow = true; break; }
            }
        }

        var anyItemForced = false;
        for (var i = 0; i < builtItems.Count; i++)
        {
            var itemForced = i == builtItems.Count - 1
                ? BqLayoutHelpers.HasInternalForcedBreak(builtItems[i].FullDoc, ctx)
                : builtItems[i].FullDoc.HasForcedBreak;
            // As FormatDelimitedList decides: a comment on an item's comma breaks the list as one on the item itself does
            // (the next pass may read it as either), and a blank line only where it is kept.
            if (itemForced
                || (builtItems[i].HasLeadingBlankLine && ctx.Options.MaxBlankLines > 0)
                || (i < builtItems.Count - 1 && builtItems[i].TrailingComma is { } itemComma && BqLayoutHelpers.HasAnyComment(itemComma)))
            {
                anyItemForced = true;
                break;
            }
        }

        var isMultiLine = colLayout == "alwaysBreak"
            || (colLayout == "breakOverN" && builtItems.Count > ctx.Options.ColBreakOverN)
            || anyItemForced
            || (colLayout == "respectFirstBreak" && sourceFirstBroken)
            || (colLayout == "preserve" && sourceAnyBroken)
            || widthOverflow;

        // SF6 / M4: In River mode, a standalone leading comment/sentinel on item 0 moves into openHeaderTok's trailing trivia on pass 2;
        // suppress alignment consistently when the SELECT header carries trailing comments so pass 1 and pass 2 agree!
        var riverHeaderHasTrail = isRiver && (BqLayoutHelpers.HasTrailingComment(openHeaderTok) || BqLayoutHelpers.HasTrailingComment(sel.SelectKeyword));

        // Optional `alignAs` on multi-line SELECT lists (using Doc.AlignTable with maxAlignmentPadding & alignOutlierPolicy!)
        // Row 0 follows the SELECT header on its line under river or without nlAfterSelect: a comment that began its own line
        // before the first item (`/* label */ a`) breaks that line, as it does in a list that is not aligned, so the next
        // pass does not read it as the header's trailing comment.
        var firstRowBreak = builtItems.Count > 0 && BqLayoutHelpers.StartsWithOwnLineComment(builtItems[0].FullDoc) ? BqLayoutHelpers.OwnLineBreak : Doc.Empty;
        if (!riverHeaderHasTrail && isMultiLine && ctx.Options.AlignAs && builtItems.Count > 1 && TryBuildAlignedSelectList(ctx, builtItems, commaPos, out var alignedSelect))
        {
            return Doc.Concat(firstRowBreak, alignedSelect);
        }

        // Optional `alignTrailComments` on multi-line SELECT lists when alignAs is off
        if (!riverHeaderHasTrail && isMultiLine && ctx.Options.AlignTrailComments && !ctx.Options.AlignAs && builtItems.Count > 1
            && TryBuildTrailCommentAlignedSelectList(ctx, builtItems, commaPos, EndsWithSelectList(sel), out var trailAlignedSelect))
        {
            return Doc.Concat(firstRowBreak, trailAlignedSelect);
        }

        var specs = new List<BqLayoutHelpers.ListItemSpec>(builtItems.Count);
        foreach (var bi in builtItems)
        {
            specs.Add(new BqLayoutHelpers.ListItemSpec(bi.FullDoc, bi.FirstToken, bi.LastToken, bi.TrailingComma, bi.HasLeadingBlankLine));
        }

        // M2: Only treat a 1-item SELECT list as multi-line for bqTrailingComma:add when nlAfterSelect is true AND item is not bare `*`!
        var singleItemMultiLine = nlAfterSelect && !(builtItems.Count == 1 && sel.Items[0] is GoogleSqlStarSelectItem);

        return BqLayoutHelpers.FormatDelimitedList(
            ctx,
            specs,
            colLayout,
            ctx.Options.ColBreakOverN,
            commaContext: "select",
            openContainerToken: firstBreakTok,
            allowAddTrailingComma: true,
            preserveBlankLines: ctx.Options.PreserveSelectBlankLines,
            estimatedPrefixWidth: estimatedPrefix,
            isSingleItemMultiLine: singleItemMultiLine,
            isOpenEnded: true);
    }

    private static bool TryBuildAlignedSelectList(
        BqFormatContext ctx,
        List<BuiltSelectItem> items,
        string commaPos,
        out Doc result)
    {
        result = Doc.Empty;
        if (commaPos == "preserve") return false;
        for (var i = 0; i < items.Count - 1; i++)
        {
            if (BqLayoutHelpers.HasTemplateBlockSentinelInGap(ctx, items[i].LastToken, items[i].TrailingComma, items[i + 1].FirstToken))
                return false;
        }
        var hasAnyAlias = items.Any(it => it.AliasDoc is not null);
        if (!hasAnyAlias) return false;
        // H7: Bail cleanly if a comment sits between any expression and its alias (see BuildSelectItem)
        if (items.Any(it => it.AliasGapHasComments)) return false;

        var cp = ctx.Checkpoint();
        var pendingBlockEdits = new List<(string Rule, string Before, string After)>();
        var rows = new List<AlignRow>(items.Count * 2);
        var leadingPrefix = BqLayoutHelpers.LeadingCommaPrefix(ctx);
        (string Comment, int Gap)? lastTrail = null;
        var lastEndsWithProtected = BqLayoutHelpers.EndsWithProtectedSpan(ctx, items[^1].LastToken)
            || ctx.IsAtUnclosedRangeEnd(items[^1].LastToken);
        var addFinalComma = ctx.CanNormalize("bqTrailingComma") && ctx.Options.BqTrailingComma == "add" && commaPos != "leading" && !lastEndsWithProtected;
        var removeFinalComma = BqLayoutHelpers.RemovesFinalComma(ctx, items[^1].TrailingComma);

        for (var i = 0; i < items.Count; i++)
        {
            var it = items[i];
            // A comment before a later item prints after its leading comma, where the next pass reads it as the comma's
            // comment and does not align: it does not align here either. So does the last item's line comment, which prints
            // after a final comma; a final comma's line comment that moves past the `;` is the `;`'s on the next pass.
            var isLastItem = i == items.Count - 1;
            var commaCommentMovesPastSemicolon = isLastItem && BqLayoutHelpers.FinalCommaCommentMovesPastSemicolon(ctx, it.FullDoc, it.TrailingComma);
            // Under leading commas a line comment after a comma that ended the item's line is the item's (CommaLineCommentMovesToItem).
            var commaCommentMovesToItem = commaPos == "leading" && !isLastItem && BqLayoutHelpers.CommaLineCommentMovesToItem(ctx, it.TrailingComma);
            if ((commaPos != "trailing" && it.TrailingComma is { } tcLead && BqLayoutHelpers.HasAnyComment(tcLead) && !commaCommentMovesPastSemicolon && !commaCommentMovesToItem)
                || (commaPos != "trailing" && isLastItem && BqLayoutHelpers.LineCommentMovesPastFinalComma(ctx, it.FullDoc, it.TrailingComma))
                || (commaPos == "leading" && i > 0 && it.FirstToken is { } itemFirst && BqLayoutHelpers.HasLeadingComment(itemFirst)))
            {
                ctx.Rollback(cp);
                return false;
            }

            if (i > 0 && it.HasLeadingBlankLine && ctx.Options.MaxBlankLines > 0)
                rows.Add(new AlignBreakRow(IsBlankLine: true));

            var isLast = i == items.Count - 1;
            var allowConvertEnd = !isLast || ctx.PrintConfig.AllowEofLineComment;
            var needTrailingComma = !isLast
                ? commaPos != "leading"
                : (!removeFinalComma && (it.TrailingComma is not null || addFinalComma));

            var prefix = (i > 0 && commaPos == "leading") ? leadingPrefix : "";

            if (it.AliasDoc is null)
            {
                if (!BqLayoutHelpers.TryRenderDocFlatWithSuffix(it.FullDoc, out var flat, out var trail, out var gap, pendingBlockEdits, allowConvertEndBlock: allowConvertEnd && !commaCommentMovesToItem, allowFill: false, ctx: ctx, ownLine: prefix.Length > 0 ? BqLayoutHelpers.OwnLineComments.Reject : BqLayoutHelpers.OwnLineComments.AtRowStart))
                {
                    ctx.Rollback(cp);
                    return false;
                }
                if ((commaPos == "trailing" || commaCommentMovesPastSemicolon || commaCommentMovesToItem) && it.TrailingComma is { } tc && BqLayoutHelpers.HasAnyComment(tc))
                {
                    if (trail is not null || !BqLayoutHelpers.TryExtractAlignableCommaTrailingComment(ctx, tc, out trail, allowConvertEndBlock: allowConvertEnd))
                    {
                        ctx.Rollback(cp);
                        return false;
                    }
                    gap = ctx.Options.TrailCommentGap;
                }
                if (isLast && trail is not null)
                {
                    lastTrail = (trail, gap);
                    trail = null;
                }
                rows.Add(new AlignBreakRow(IsBlankLine: false, CommentText: prefix + flat + (needTrailingComma ? "," : "") + (trail is not null ? new string(' ', gap) + trail : "")));
            }
            else
            {
                if (!BqLayoutHelpers.TryRenderDocFlat(it.ExprDoc, out var exprFlat, pendingBlockEdits, allowFill: false, ctx: ctx)
                    || !BqLayoutHelpers.TryRenderDocFlatWithSuffix(it.AliasDoc, out var aliasFlat, out var trail, out var gap, pendingBlockEdits, allowConvertEndBlock: allowConvertEnd && !commaCommentMovesToItem, allowFill: false, ctx: ctx, ownLine: BqLayoutHelpers.OwnLineComments.Reject))
                {
                    ctx.Rollback(cp);
                    return false;
                }
                // H4: Under commaPos == "trailing", pick up a single trailing line/convertible comment on the comma (and, under
                // any commaPos, a final comma's line comment that ends the row after the `;`)!
                if ((commaPos == "trailing" || commaCommentMovesPastSemicolon || commaCommentMovesToItem) && it.TrailingComma is { } tc && BqLayoutHelpers.HasAnyComment(tc))
                {
                    if (trail is not null || !BqLayoutHelpers.TryExtractAlignableCommaTrailingComment(ctx, tc, out trail, allowConvertEndBlock: allowConvertEnd))
                    {
                        ctx.Rollback(cp);
                        return false;
                    }
                    gap = ctx.Options.TrailCommentGap;
                }
                var rightText = aliasFlat + (needTrailingComma ? "," : "");
                if (isLast && trail is not null)
                {
                    lastTrail = (trail, gap);
                    trail = null;
                }
                rows.Add(new AlignDataRow(prefix + exprFlat, it.AliasSeparator ?? "", rightText, trail, gap));
            }
        }

        // Commit any deferred block-comment edits from TryRenderDocFlatWithSuffix
        foreach (var (rule, before, after) in pendingBlockEdits)
            ctx.RecordEdit("normalize", rule, before, after);

        // M5: Record conflict if bqTrailingComma='add' alongside leading commas
        if (ctx.CanNormalize("bqTrailingComma") && ctx.Options.BqTrailingComma == "add" && commaPos == "leading")
            ctx.RecordConflict("bqTrailingComma", "bqTrailingComma: 'add' is skipped when leading commas are active.");

        // Commit final trailing comma edit if we changed it
        var lastItem = items[^1];
        if (addFinalComma && lastItem.TrailingComma is null)
            ctx.RecordEdit("normalize", "bqTrailingComma", null, ",");
        else if (removeFinalComma && lastItem.TrailingComma is not null)
            ctx.RecordEdit("normalize", "bqTrailingComma", ",", null);

        result = Doc.AlignTable(rows, ctx.Options.MaxAlignmentPadding, ctx.Options.AlignOutlierPolicy);
        // The last row's comment waits for the end of the line, after a `;` that follows the list, as any trailing comment.
        if (lastTrail is var (lastComment, lastGap))
            result = Doc.Concat(result, Doc.LineSuffix(lastComment, lastGap, isLineComment: !lastComment.StartsWith("/*", StringComparison.Ordinal)));
        return true;
    }

    /// <summary>No clause follows the SELECT list: its last item's comment can end up after the statement's <c>;</c>.</summary>
    private static bool EndsWithSelectList(GoogleSqlSelectExpression sel) =>
        sel is { FromClause: null, WhereClause: null, GroupByClause: null, HavingClause: null, QualifyClause: null, WindowClause: null, OrderByClause: null, LimitClause: null };

    private static bool TryBuildTrailCommentAlignedSelectList(
        BqFormatContext ctx,
        List<BuiltSelectItem> items,
        string commaPos,
        bool endsStatement,
        out Doc result)
    {
        result = Doc.Empty;
        if (commaPos == "preserve") return false;
        for (var i = 0; i < items.Count - 1; i++)
        {
            if (BqLayoutHelpers.HasTemplateBlockSentinelInGap(ctx, items[i].LastToken, items[i].TrailingComma, items[i + 1].FirstToken))
                return false;
        }
        // C1: Under `commentStyle: 'block'`, line comments convert to inline `/* ... */` (not trailing line comments) — bail cleanly so no comment is ever dropped!
        if (ctx.CanNormalize("commentStyle") && ctx.Options.CommentStyle == "block") return false;

        // First pass (read-only): check if there is at least one contiguous run of >= 2 single-line items with trailing line (or convertible block) comments.
        var flatFlags = new bool[items.Count];
        var hasTrailFlags = new bool[items.Count];
        var flatTexts = new string?[items.Count];
        var docTrails = new string?[items.Count];
        var itemBlockEdits = new List<(string Rule, string Before, string After)>?[items.Count];

        for (var i = 0; i < items.Count; i++)
        {
            var it = items[i];
            // The comment after a list that ends the statement follows the `;` printed before it, where the next pass reads
            // it as the `;`'s: it is not lined up with the others on either pass.
            if (endsStatement && i == items.Count - 1)
                continue;
            if (it.TrailingComma is { } tc && BqLayoutHelpers.HasLeadingComment(tc))
                continue;
            // A line comment after a comma that ended its item's line is the item's under leading commas, and lines up as one.
            if (commaPos == "leading" && i > 0 && items[i - 1].TrailingComma is { } prevTc && BqLayoutHelpers.HasAnyComment(prevTc)
                && !BqLayoutHelpers.CommaLineCommentMovesToItem(ctx, prevTc))
                continue;
            if (commaPos == "leading" && i > 0 && it.FirstToken is { } itemFirst && BqLayoutHelpers.HasLeadingComment(itemFirst))
                continue;
            if (commaPos == "leading" && it.TrailingComma is { } curTc && BqLayoutHelpers.HasAnyComment(curTc)
                && !BqLayoutHelpers.CommaLineCommentMovesToItem(ctx, curTc))
                continue;
            var allowConvertEnd = i < items.Count - 1 || ctx.PrintConfig.AllowEofLineComment;
            // A comma comment that moves beside the item ends its line, so a block comment before that comma does not: it
            // stays a block comment, as the next pass reads it.
            var commaCommentMovesToItem = commaPos == "leading" && i < items.Count - 1 && BqLayoutHelpers.CommaLineCommentMovesToItem(ctx, it.TrailingComma);
            var localEdits = new List<(string Rule, string Before, string After)>();
            if (!BqLayoutHelpers.TryRenderDocFlatWithSuffix(it.FullDoc, out var flat, out var trail, out _, localEdits, allowConvertEndBlock: allowConvertEnd && !commaCommentMovesToItem, allowFill: false, ctx: ctx, ownLine: BqLayoutHelpers.OwnLineComments.AtRowStart))
                continue;

            var commaHasTrail = it.TrailingComma is { } tc2 && BqLayoutHelpers.HasTrailingComment(tc2);
            if (trail is not null && commaHasTrail)
                continue; // H7: Both item and comma carry trailing comments; let standard emission preserve both!

            if (trail is not null)
            {
                flatFlags[i] = true;
                flatTexts[i] = flat;
                docTrails[i] = trail;
                itemBlockEdits[i] = localEdits;
                hasTrailFlags[i] = true;
            }
            else if (commaHasTrail)
            {
                // C1: Treat a single line comment OR a single convertible block comment under `commentStyle: 'line'` identically!
                var alignableCount = 0;
                var otherCount = 0;
                for (var t = 0; t < it.TrailingComma!.TrailingTrivia.Count; t++)
                {
                    var tr = it.TrailingComma.TrailingTrivia[t];
                    if (tr.Kind is GoogleSqlTriviaKind.DashComment or GoogleSqlTriviaKind.HashComment)
                        alignableCount++;
                    else if (tr.Kind == GoogleSqlTriviaKind.BlockComment)
                    {
                        if (allowConvertEnd && BqTokenRules.TryPlanConvertibleBlockComment(ctx, tr, out _, out _))
                            alignableCount++;
                        else
                            otherCount++;
                    }
                }
                if (alignableCount == 1 && otherCount == 0)
                {
                    flatFlags[i] = true;
                    flatTexts[i] = flat;
                    itemBlockEdits[i] = localEdits;
                    hasTrailFlags[i] = true;
                }
            }
        }

        var hasAlignablePair = false;
        for (var i = 1; i < items.Count; i++)
        {
            if (hasTrailFlags[i] && hasTrailFlags[i - 1] && !(items[i].HasLeadingBlankLine && ctx.Options.MaxBlankLines > 0))
            {
                hasAlignablePair = true;
                break;
            }
        }
        if (!hasAlignablePair) return false;

        // Commit pass: build mixed Doc output, aligning contiguous flat commented runs via AlignTrailingCommentsOnLines
        var leadingPrefix = BqLayoutHelpers.LeadingCommaPrefix(ctx);
        var lastEndsWithProtected = BqLayoutHelpers.EndsWithProtectedSpan(ctx, items[^1].LastToken)
            || ctx.IsAtUnclosedRangeEnd(items[^1].LastToken);
        var addFinalComma = ctx.CanNormalize("bqTrailingComma") && ctx.Options.BqTrailingComma == "add" && commaPos != "leading" && !lastEndsWithProtected;
        var removeFinalComma = BqLayoutHelpers.RemovesFinalComma(ctx, items[^1].TrailingComma);

        var parts = new List<Doc>(items.Count * 4);
        var idx = 0;
        while (idx < items.Count)
        {
            if (flatFlags[idx] && hasTrailFlags[idx])
            {
                var run = new List<(string Code, string? Comment, bool IsBlankBefore)>();
                var runStart = idx;
                while (idx < items.Count && flatFlags[idx] && hasTrailFlags[idx] && (idx == runStart || !(items[idx].HasLeadingBlankLine && ctx.Options.MaxBlankLines > 0)))
                {
                    var it = items[idx];
                    if (itemBlockEdits[idx] is { Count: > 0 } edits)
                    {
                        foreach (var (r, b, a) in edits)
                            ctx.RecordEdit("normalize", r, b, a);
                    }
                    var trail = docTrails[idx];
                    var isLast = idx == items.Count - 1;
                    var allowConvertEnd = !isLast || ctx.PrintConfig.AllowEofLineComment;
                    if (trail is null && it.TrailingComma is { } tc2)
                    {
                        if (!BqLayoutHelpers.TryExtractAlignableCommaTrailingComment(ctx, tc2, out trail, allowConvertEndBlock: allowConvertEnd) || trail is null)
                        {
                            // Defensive fallback: should never happen given Pass 1 check, emit cleanly without dropping comment
                            var cDoc = BqLayoutHelpers.EmitTrailingComments(ctx, tc2);
                            BqLayoutHelpers.TryRenderDocFlatWithSuffix(cDoc, out _, out trail, out _, allowConvertEndBlock: allowConvertEnd);
                        }
                    }
                    var needTrailingComma = !isLast
                        ? commaPos != "leading"
                        : (!removeFinalComma && (it.TrailingComma is not null || addFinalComma));
                    var prefix = (idx > 0 && commaPos == "leading") ? leadingPrefix : "";
                    run.Add((prefix + flatTexts[idx]! + (needTrailingComma ? "," : ""), trail, false));
                    idx++;
                }

                if (runStart > 0)
                    parts.Add(items[runStart].HasLeadingBlankLine && ctx.Options.MaxBlankLines > 0 ? Doc.BlankLines(1) : Doc.HardLine);
                parts.Add(BqLayoutHelpers.AlignTrailingCommentsOnLines(ctx, run));
                continue;
            }

            // Regular (non-aligned or multi-line) item
            var item = items[idx];
            var isLastItem = idx == items.Count - 1;
            if (idx > 0)
            {
                var prev = items[idx - 1];
                var prevComma = commaPos == "leading" && BqLayoutHelpers.CommaLineCommentMovesToItem(ctx, prev.TrailingComma) ? null : prev.TrailingComma;
                parts.Add(BqLayoutHelpers.EmitItemLineBreak(ctx, prevComma, item.FirstToken, commaPos == "leading", item.HasLeadingBlankLine, allowBlankLines: true));
            }
            parts.Add(item.FullDoc);
            if (!isLastItem)
            {
                if (commaPos != "leading")
                    BqLayoutHelpers.EmitTrailingCommaWithComments(ctx, item.TrailingComma, parts);
                else if (BqLayoutHelpers.CommaLineCommentMovesToItem(ctx, item.TrailingComma))
                    parts.Add(BqLayoutHelpers.EmitTrailingComments(ctx, item.TrailingComma!));
            }
            else
            {
                var safeAllowAdd = !BqLayoutHelpers.EndsWithProtectedSpan(ctx, item.LastToken) && !ctx.IsAtUnclosedRangeEnd(item.LastToken);
                parts.Add(BqLayoutHelpers.EmitFinalTrailingComma(ctx, item.TrailingComma, isMultiLine: true, commaPos, allowAdd: safeAllowAdd));
            }
            idx++;
        }

        // If the final item was inside an aligned run, record trailing comma edit/conflict now (M5)
        var lastItem = items[^1];
        if (flatFlags[^1] && hasTrailFlags[^1])
        {
            if (ctx.CanNormalize("bqTrailingComma") && ctx.Options.BqTrailingComma == "add" && commaPos == "leading")
                ctx.RecordConflict("bqTrailingComma", "bqTrailingComma: 'add' is skipped when leading commas are active.");
            else if (addFinalComma && lastItem.TrailingComma is null)
                ctx.RecordEdit("normalize", "bqTrailingComma", null, ",");
            else if (removeFinalComma && lastItem.TrailingComma is not null)
                ctx.RecordEdit("normalize", "bqTrailingComma", ",", null);
        }

        result = Doc.Concat(parts);
        return true;
    }

    // ── FROM & JOIN ──

    public static Doc FormatFromClause(
        BqFormatContext ctx,
        GoogleSqlFromClause fromC,
        BqQueryScope? scope,
        bool isRiver,
        ScopedNameSet? outerRangeVars = null)
    {
        var fromDoc = BqLayoutHelpers.EmitToken(ctx, fromC.FromKeyword, BqTokenRules.FormatKeyword(ctx, fromC.FromKeyword));
        var prevRangeVars = ctx.PushRangeVariables(new ScopedNameSet(outerRangeVars ?? ctx.VisibleRangeVariables));
        try
        {
            var tableDoc = FormatTableExpressionLeft(ctx, fromC.Source, scope, fromC.FromKeyword);
            return Doc.Concat(fromDoc, Doc.Text(" "), tableDoc);
        }
        finally
        {
            ctx.RestoreRangeVariables(prevRangeVars);
        }
    }

    private static void AddFromRiverEntries(
        BqFormatContext ctx,
        GoogleSqlFromClause fromC,
        BqQueryScope scope,
        ScopedNameSet? outerRangeVars,
        List<RiverEntry> entries)
    {
        var chain = new List<(GoogleSqlJoinTableExpression? Join, GoogleSqlTableExpression Table)>();
        FlattenJoinChain(fromC.Source, chain);

        var fromRangeVars = new ScopedNameSet(outerRangeVars);
        var prevRangeVars = ctx.PushRangeVariables(fromRangeVars);
        try
        {
            AddRiverLeadingComments(ctx, fromC.FromKeyword, entries);
            var fromKw = BqTokenRules.FormatKeyword(ctx, fromC.FromKeyword);
            var fromBody = PrependTrailingClauseComments(ctx, fromC.FromKeyword, FormatTablePrimary(ctx, chain[0].Table, scope, fromC.FromKeyword));
            RegisterSingleTableRangeVariable(chain[0].Table, fromRangeVars);
            entries.Add(new RiverEntry(fromKw, fromBody));

            for (var i = 1; i < chain.Count; i++)
            {
                var join = chain[i].Join!;
                var right = chain[i].Table;
                if (join.CommaToken is not null)
                {
                    // A line comment after a comma that ended the table's line is the table's, as in a leading-comma list.
                    if (entries.Count > 0 && entries[^1] is { IsStandaloneComment: false, IsBlankLine: false } prevEntry
                        && BqLayoutHelpers.CommaLineCommentMovesToItem(ctx, join.CommaToken))
                    {
                        entries[^1] = prevEntry with { Body = Doc.Concat(prevEntry.Body, BqLayoutHelpers.EmitTrailingComments(ctx, join.CommaToken)) };
                        var plainBody = Doc.Concat(Doc.Text(BqLayoutHelpers.CommaBeforeItem(ctx, BqLayoutHelpers.FirstToken(right), ", ")), FormatTablePrimary(ctx, right, scope, join.CommaToken));
                        RegisterSingleTableRangeVariable(right, fromRangeVars);
                        entries.Add(new RiverEntry("", plainBody));
                        continue;
                    }
                    var commaDoc = BqLayoutHelpers.TryEmitCommaBesideOwnLineComment(ctx, join.CommaToken, out var besideComment, BqLayoutHelpers.BlankLineAfterCommaComment(ctx, BqLayoutHelpers.FirstToken(right)))
                        ? Doc.Concat(BqLayoutHelpers.EmitLeadingComments(ctx, join.CommaToken), besideComment)
                        : BqLayoutHelpers.HasTrailingComment(join.CommaToken)
                            ? Doc.Concat(BqLayoutHelpers.EmitToken(ctx, join.CommaToken, ","), Doc.Text(" "))
                            : Doc.Concat(BqLayoutHelpers.EmitLeadingComments(ctx, join.CommaToken), Doc.Text(BqLayoutHelpers.CommaBeforeItem(ctx, BqLayoutHelpers.FirstToken(right), ", ")));
                    var commaBody = Doc.Concat(commaDoc, FormatTablePrimary(ctx, right, scope, join.CommaToken));
                    RegisterSingleTableRangeVariable(right, fromRangeVars);
                    entries.Add(new RiverEntry("", commaBody));
                    continue;
                }

                var (joinKwText, joinTrailComments) = BuildJoinKeywordsForRiver(ctx, join.JoinModifiers, join.JoinKeyword!, entries);
                var rightDoc = FormatTablePrimary(ctx, right, scope, join.JoinKeyword);
                RegisterSingleTableRangeVariable(right, fromRangeVars);
                if (joinTrailComments is not EmptyDoc)
                    rightDoc = Doc.Concat(joinTrailComments, Doc.HardLine, rightDoc);

                if (join.Condition is GoogleSqlOnJoinCondition onCond)
                {
                    var onKw = BqTokenRules.FormatKeyword(ctx, onCond.OnKeyword);
                    var onPred = BqExpressionFormatter.FormatBooleanChain(
                        ctx,
                        onCond.Predicate,
                        new BqExpressionFormatter.ExprContext(QueryScope: scope),
                        layoutOverride: ctx.Options.OnPredicateLayout,
                        alignOnEquals: ctx.Options.AlignOnEquals);
                    var onHasComments = BqLayoutHelpers.HasAnyComment(onCond.OnKeyword);
                    if (ctx.Options.NlBeforeOn == "on" || BqLayoutHelpers.HasInternalForcedBreak(onPred) || ctx.Options.AlignOnEquals || onHasComments)
                    {
                        entries.Add(new RiverEntry(joinKwText, rightDoc, IsJoin: true));
                        AddRiverLeadingComments(ctx, onCond.OnKeyword, entries);
                        entries.Add(new RiverEntry(onKw, PrependTrailingClauseComments(ctx, onCond.OnKeyword, onPred)));
                    }
                    else
                    {
                        entries.Add(new RiverEntry(joinKwText, Doc.Concat(rightDoc, Doc.Text(" "), Doc.Text(onKw), Doc.Text(" "), onPred), IsJoin: true));
                    }
                }
                else if (join.Condition is GoogleSqlUsingJoinCondition usingCond)
                {
                    entries.Add(new RiverEntry(joinKwText, Doc.Concat(rightDoc, Doc.Text(" "), FormatUsingCondition(ctx, usingCond)), IsJoin: true));
                }
                else
                {
                    entries.Add(new RiverEntry(joinKwText, rightDoc, IsJoin: true));
                }
            }
        }
        finally
        {
            ctx.RestoreRangeVariables(prevRangeVars);
        }
    }

    private static void FlattenJoinChain(GoogleSqlTableExpression expr, List<(GoogleSqlJoinTableExpression? Join, GoogleSqlTableExpression Table)> output)
    {
        // C4: Iterative left-spine flattening (safe for arbitrarily deep JOIN chains)
        var reversed = new List<(GoogleSqlJoinTableExpression Join, GoogleSqlTableExpression Right)>();
        var cur = expr;
        while (cur is GoogleSqlJoinTableExpression join)
        {
            reversed.Add((join, join.Right));
            cur = join.Left;
        }
        output.Add((null, cur));
        for (var i = reversed.Count - 1; i >= 0; i--)
            output.Add((reversed[i].Join, reversed[i].Right));
    }

    private static Doc FormatTableExpressionLeft(BqFormatContext ctx, GoogleSqlTableExpression expr, BqQueryScope? scope, GoogleSqlToken? leadPrevTok = null)
    {
        var chain = new List<(GoogleSqlJoinTableExpression? Join, GoogleSqlTableExpression Table)>();
        FlattenJoinChain(expr, chain);

        var activeRangeVars = ctx.VisibleRangeVariables;
        var parts = new List<Doc>(chain.Count * 4) { FormatTablePrimary(ctx, chain[0].Table, scope, leadPrevTok) };
        if (activeRangeVars is not null)
            RegisterSingleTableRangeVariable(chain[0].Table, activeRangeVars);
        for (var i = 1; i < chain.Count; i++)
        {
            var join = chain[i].Join!;
            var right = chain[i].Table;
            if (join.CommaToken is not null)
            {
                parts.Add(BqLayoutHelpers.EmitToken(ctx, join.CommaToken, ","));
                parts.Add(Doc.HardLine);
                parts.Add(FormatTablePrimary(ctx, right, scope, join.CommaToken));
                if (activeRangeVars is not null)
                    RegisterSingleTableRangeVariable(right, activeRangeVars);
                continue;
            }

            var joinLine = FormatJoinStepLeft(ctx, join.JoinModifiers, join.JoinKeyword!, right, join.Condition, scope);
            parts.Add(ctx.Options.IndentJoin
                ? Doc.Indent(Doc.Concat(Doc.HardLine, joinLine))
                : Doc.Concat(Doc.HardLine, joinLine));
        }

        return Doc.Concat(parts);
    }

    public static Doc FormatJoinStepLeft(
        BqFormatContext ctx,
        IReadOnlyList<GoogleSqlToken> modifiers,
        GoogleSqlToken joinKw,
        GoogleSqlTableExpression right,
        GoogleSqlJoinCondition? cond,
        BqQueryScope? scope)
    {
        var parts = new List<Doc>(8)
        {
            FormatJoinKeywordsDoc(ctx, modifiers, joinKw),
            Doc.Text(" "),
            FormatTablePrimary(ctx, right, scope, joinKw)
        };
        if (ctx.VisibleRangeVariables is not null)
            RegisterSingleTableRangeVariable(right, ctx.VisibleRangeVariables);

        if (cond is GoogleSqlOnJoinCondition onCond)
        {
            var nlOn = ctx.Options.NlBeforeOn switch
            {
                "on" => true,
                "off" => false,
                _ => BqLayoutHelpers.LastToken(right) is { } rl && BqLayoutHelpers.HasNewlineBetween(rl, onCond.OnKeyword)
            };
            var onKwText = BqTokenRules.FormatKeyword(ctx, onCond.OnKeyword);
            var onHasComments = BqLayoutHelpers.HasAnyComment(onCond.OnKeyword);
            var alignOn = ctx.Options.AlignOnEquals && !onHasComments;
            var onPred = BqExpressionFormatter.FormatBooleanChain(
                ctx,
                onCond.Predicate,
                new BqExpressionFormatter.ExprContext(QueryScope: scope),
                layoutOverride: ctx.Options.OnPredicateLayout,
                alignOnEquals: alignOn,
                alignedFirstPrefix: alignOn ? onKwText + " " : null);

            var onDoc = alignOn
                ? onPred
                : Doc.Concat(
                    BqLayoutHelpers.EmitToken(ctx, onCond.OnKeyword, onKwText),
                    Doc.Text(" "),
                    onPred);

            var keepInline = !nlOn && ctx.Options.ShortOnInline && !BqLayoutHelpers.HasInternalForcedBreak(onPred);
            if (nlOn || !keepInline)
                parts.Add(Doc.Indent(Doc.Concat(Doc.HardLine, onDoc)));
            else
                parts.Add(Doc.Concat(Doc.Text(" "), onDoc));
        }
        else if (cond is GoogleSqlUsingJoinCondition usingCond)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(FormatUsingCondition(ctx, usingCond));
        }

        return Doc.Concat(parts);
    }

    private static Doc FormatJoinKeywordsDoc(BqFormatContext ctx, IReadOnlyList<GoogleSqlToken> modifiers, GoogleSqlToken joinKw)
    {
        var parts = new List<Doc>(6);
        var hasOuterDir = modifiers.Any(m => m.IsKeyword("LEFT") || m.IsKeyword("RIGHT") || m.IsKeyword("FULL"));
        var hasInner = modifiers.Any(m => m.IsKeyword("INNER"));
        var hasOuter = modifiers.Any(m => m.IsKeyword("OUTER"));
        var isBareJoin = modifiers.Count == 0;

        // `joinInner` ([N]): explicit (`JOIN` -> `INNER JOIN`), implicit (`INNER JOIN` -> `JOIN`)
        if (isBareJoin && ctx.CanNormalize("joinInner") && ctx.Options.JoinInner == "explicit")
        {
            var insertedInner = BqTokenRules.FormatInsertedKeyword(ctx, "INNER");
            ctx.RecordEdit("normalize", "joinInner", null, insertedInner);
            // A comment above `JOIN` stays above the whole `INNER JOIN`, not between the two words.
            parts.Add(BqLayoutHelpers.EmitLeadingComments(ctx, joinKw));
            parts.Add(Doc.Text(insertedInner));
            parts.Add(Doc.Text(" "));
            parts.Add(Doc.Text(BqTokenRules.FormatKeyword(ctx, joinKw)));
            parts.Add(BqLayoutHelpers.EmitTrailingComments(ctx, joinKw));
            return Doc.Concat(parts);
        }

        // A space separates each word from what was printed before it: nothing for a dropped word without comments (an
        // implicit `INNER` printed ` JOIN`, which the next pass trimmed), and none after a dropped word's own-line comment.
        void AddSpace() => parts.Add(BqLayoutHelpers.SpaceAfter(Doc.Concat(parts)));
        for (var i = 0; i < modifiers.Count; i++)
        {
            var m = modifiers[i];
            if (m.IsKeyword("INNER") && ctx.CanNormalize("joinInner") && ctx.Options.JoinInner == "implicit")
            {
                ctx.RecordEdit("normalize", "joinInner", m.Text, null);
                parts.Add(BqLayoutHelpers.EmitOmittedTokenComments(ctx, m));
                continue;
            }
            if (m.IsKeyword("OUTER") && hasOuterDir && ctx.CanNormalize("joinOuter") && ctx.Options.JoinOuter == "omit")
            {
                ctx.RecordEdit("normalize", "joinOuter", m.Text, null);
                parts.Add(BqLayoutHelpers.EmitOmittedTokenComments(ctx, m));
                continue;
            }
            AddSpace();
            parts.Add(BqLayoutHelpers.EmitToken(ctx, m, BqTokenRules.FormatKeyword(ctx, m)));

            if ((m.IsKeyword("LEFT") || m.IsKeyword("RIGHT") || m.IsKeyword("FULL"))
                && !hasOuter
                && ctx.CanNormalize("joinOuter")
                && ctx.Options.JoinOuter == "explicit")
            {
                var insertedOuter = BqTokenRules.FormatInsertedKeyword(ctx, "OUTER");
                ctx.RecordEdit("normalize", "joinOuter", null, insertedOuter);
                parts.Add(Doc.Text(" "));
                parts.Add(Doc.Text(insertedOuter));
            }
        }

        AddSpace();
        parts.Add(BqLayoutHelpers.EmitToken(ctx, joinKw, BqTokenRules.FormatKeyword(ctx, joinKw)));
        _ = hasInner;
        return Doc.Concat(parts);
    }

    /// <summary>
    /// C3: Builds the exact River JOIN keyword phrase directly (never falling back to bare <c>JOIN</c> when comments exist)
    /// while preserving all leading/trailing comments on modifiers and <c>JOIN</c>.
    /// </summary>
    private static (string KeywordText, Doc TrailingComments) BuildJoinKeywordsForRiver(
        BqFormatContext ctx,
        IReadOnlyList<GoogleSqlToken> modifiers,
        GoogleSqlToken joinKw,
        List<RiverEntry> entries)
    {
        var words = new List<string>(4);
        var trailComments = AddRiverClauseWordComments(ctx, [.. modifiers, joinKw], entries);
        var hasOuterDir = modifiers.Any(m => m.IsKeyword("LEFT") || m.IsKeyword("RIGHT") || m.IsKeyword("FULL"));
        var hasOuter = modifiers.Any(m => m.IsKeyword("OUTER"));
        var isBareJoin = modifiers.Count == 0;

        if (isBareJoin && ctx.CanNormalize("joinInner") && ctx.Options.JoinInner == "explicit")
        {
            var insertedInner = BqTokenRules.FormatInsertedKeyword(ctx, "INNER");
            ctx.RecordEdit("normalize", "joinInner", null, insertedInner);
            words.Add(insertedInner);
            words.Add(BqTokenRules.FormatKeyword(ctx, joinKw));
            return (string.Join(' ', words), trailComments);
        }

        for (var i = 0; i < modifiers.Count; i++)
        {
            var m = modifiers[i];
            if (m.IsKeyword("INNER") && ctx.CanNormalize("joinInner") && ctx.Options.JoinInner == "implicit")
            {
                ctx.RecordEdit("normalize", "joinInner", m.Text, null);
                continue;
            }
            if (m.IsKeyword("OUTER") && hasOuterDir && ctx.CanNormalize("joinOuter") && ctx.Options.JoinOuter == "omit")
            {
                ctx.RecordEdit("normalize", "joinOuter", m.Text, null);
                continue;
            }

            words.Add(BqTokenRules.FormatKeyword(ctx, m));

            if ((m.IsKeyword("LEFT") || m.IsKeyword("RIGHT") || m.IsKeyword("FULL"))
                && !hasOuter
                && ctx.CanNormalize("joinOuter")
                && ctx.Options.JoinOuter == "explicit")
            {
                var insertedOuter = BqTokenRules.FormatInsertedKeyword(ctx, "OUTER");
                ctx.RecordEdit("normalize", "joinOuter", null, insertedOuter);
                words.Add(insertedOuter);
            }
        }

        words.Add(BqTokenRules.FormatKeyword(ctx, joinKw));

        return (string.Join(' ', words), trailComments);
    }

    private static Doc FormatUsingCondition(BqFormatContext ctx, GoogleSqlUsingJoinCondition usingC)
    {
        var parts = new List<Doc>(usingC.Columns.Count * 2 + 4)
        {
            BqLayoutHelpers.EmitToken(ctx, usingC.UsingKeyword, BqTokenRules.FormatKeyword(ctx, usingC.UsingKeyword)),
            Doc.Text(BqLayoutHelpers.KwParenSpace(ctx, usingC.UsingKeyword, usingC.OpenParen)),
            BqLayoutHelpers.EmitToken(ctx, usingC.OpenParen, "(")
        };
        for (var i = 0; i < usingC.Columns.Count; i++)
        {
            var col = usingC.Columns[i];
            parts.Add(BqLayoutHelpers.EmitToken(ctx, col.Identifier, BqTokenRules.FormatIdentifierToken(ctx, col.Identifier, allowIdentCase: false)));
            if (i < usingC.Columns.Count - 1)
                parts.Add(BqLayoutHelpers.EmitInlineComma(ctx, col.TrailingComma, usingC.Columns[i + 1].Identifier));
            else if (col.TrailingComma is not null)
                parts.Add(BqLayoutHelpers.EmitFinalTrailingComma(ctx, col.TrailingComma, isMultiLine: false, "trailing", allowAdd: false));
        }
        parts.Add(BqLayoutHelpers.EmitToken(ctx, usingC.CloseParen, ")"));
        return Doc.Concat(parts);
    }

    private static Doc FormatForSystemTimeClause(BqFormatContext ctx, GoogleSqlForSystemTimeClause fst) => Doc.Concat(
        Doc.Text(" "),
        BqLayoutHelpers.EmitToken(ctx, fst.ForKeyword, BqTokenRules.FormatKeyword(ctx, fst.ForKeyword)),
        Doc.Text(" "),
        BqLayoutHelpers.EmitToken(ctx, fst.SystemTimeKeyword, BqTokenRules.FormatKeyword(ctx, fst.SystemTimeKeyword)),
        Doc.Text(" "),
        BqLayoutHelpers.EmitToken(ctx, fst.AsKeyword, BqTokenRules.FormatKeyword(ctx, fst.AsKeyword)),
        Doc.Text(" "),
        BqLayoutHelpers.EmitToken(ctx, fst.OfKeyword, BqTokenRules.FormatKeyword(ctx, fst.OfKeyword)),
        Doc.Text(" "),
        BqExpressionFormatter.FormatExpression(ctx, fst.TimestampExpression));

    public static Doc FormatTablePrimary(BqFormatContext ctx, GoogleSqlTableExpression expr, BqQueryScope? scope, GoogleSqlToken? prevTok = null)
    {
        BqFormatContext.EnsureStack();
        switch (expr)
        {
            case GoogleSqlTableReference tr:
            {
                var leaf = BqRewriteRules.ExtractTableLeafName(tr.Name);
                var isCte = tr.Name.Segments.Count == 1 && leaf is not null && ctx.ActiveCteColumns.ContainsKey(leaf);
                var isCorrelatedPath = IsCorrelatedRangeVarPath(ctx.VisibleRangeVariables, tr.Name);
                var lastTok = BqLayoutHelpers.LastToken(tr.Name)!;

                var parts = new List<Doc>(8)
                {
                    BqLayoutHelpers.EmitTableNameNode(ctx, tr.Name, isCteReference: isCte, isCorrelatedRangeVarPath: isCorrelatedPath)
                };

                if (tr.ForSystemTime is { } fst && !tr.ForSystemTimeAfterAlias)
                    parts.Add(FormatForSystemTimeClause(ctx, fst));

                if (tr.Alias is not null)
                {
                    parts.Add(FormatAliasClause(ctx, tr.Alias, isColumnAlias: false).CombinedWithLeadingSpace);
                }
                else if (scope is not null && scope.GeneratedAliases.TryGetValue(tr, out var genAlias))
                {
                    var useAs = ctx.CanNormalize("tableAliasAs") && ctx.Options.TableAliasAs == "always";
                    if (useAs)
                    {
                        var asKw = BqTokenRules.FormatInsertedKeyword(ctx, "AS");
                        ctx.RecordEdit("rewrite", "autoGenAliases", null, $"{asKw} {genAlias}");
                        parts.Add(Doc.Text($" {asKw} {genAlias}"));
                    }
                    else
                    {
                        ctx.RecordEdit("rewrite", "autoGenAliases", null, genAlias);
                        parts.Add(Doc.Text(" " + genAlias));
                    }
                }

                var beforeOffset = tr.Alias?.Alias ?? lastTok;
                if (tr.ForSystemTime is { } fstAfter && tr.ForSystemTimeAfterAlias)
                {
                    parts.Add(FormatForSystemTimeClause(ctx, fstAfter));
                    beforeOffset = BqLayoutHelpers.LastToken(fstAfter) ?? beforeOffset;
                }

                if (tr.WithOffset is { } wo)
                    parts.Add(FormatWithOffsetClause(ctx, wo, beforeOffset));

                if (tr.TableSample is { } ts)
                {
                    parts.Add(Doc.Text(" "));
                    parts.Add(FormatTableSampleClause(ctx, ts));
                }

                return Doc.Concat(parts);
            }

            case GoogleSqlUnnestTableExpression un:
            {
                var parts = new List<Doc>(8)
                {
                    BqLayoutHelpers.EmitToken(ctx, un.UnnestKeyword, BqTokenRules.FormatKeyword(ctx, un.UnnestKeyword)),
                    Doc.Text(BqLayoutHelpers.FnParenSpace(ctx, un.UnnestKeyword, un.OpenParen)),
                    BqLayoutHelpers.EmitToken(ctx, un.OpenParen, "("),
                    BqExpressionFormatter.FormatExpression(ctx, un.Expression, new BqExpressionFormatter.ExprContext(QueryScope: scope)),
                    BqLayoutHelpers.EmitToken(ctx, un.CloseParen, ")")
                };
                if (un.Alias is not null)
                    parts.Add(FormatAliasClause(ctx, un.Alias, isColumnAlias: false).CombinedWithLeadingSpace);
                if (un.WithOffset is { } wo)
                    parts.Add(FormatWithOffsetClause(ctx, wo, un.Alias?.Alias ?? un.CloseParen));
                return Doc.Concat(parts);
            }

            case GoogleSqlSubqueryTableExpression sub:
            {
                var parts = new List<Doc>(4)
                {
                    BqExpressionFormatter.FormatParenthesizedSubquery(ctx, sub.OpenParen, sub.Query, sub.CloseParen, prevTok: prevTok)
                };
                if (sub.Alias is not null)
                    parts.Add(FormatAliasClause(ctx, sub.Alias, isColumnAlias: false).CombinedWithLeadingSpace);
                return Doc.Concat(parts);
            }

            case GoogleSqlTableFunctionExpression tvf:
            {
                var parts = new List<Doc>(8)
                {
                    BqExpressionFormatter.FormatCallableName(ctx, tvf.Name),
                    Doc.Text(BqLayoutHelpers.FnParenSpace(ctx, tvf.Name.Segments[^1].Tokens[^1], tvf.OpenParen)),
                    BqLayoutHelpers.EmitToken(ctx, tvf.OpenParen, "(")
                };
                for (var i = 0; i < tvf.Arguments.Count; i++)
                {
                    parts.Add(BqExpressionFormatter.FormatArgument(ctx, tvf.Arguments[i], new BqExpressionFormatter.ExprContext(QueryScope: scope)));
                    if (i < tvf.Arguments.Count - 1)
                        parts.Add(BqLayoutHelpers.EmitInlineComma(ctx, tvf.Arguments[i].TrailingComma, BqLayoutHelpers.FirstToken(tvf.Arguments[i + 1])));
                    else if (tvf.Arguments[i].TrailingComma is not null)
                        parts.Add(BqLayoutHelpers.EmitFinalTrailingComma(ctx, tvf.Arguments[i].TrailingComma, isMultiLine: false, "trailing", allowAdd: false));
                }
                parts.Add(BqLayoutHelpers.EmitToken(ctx, tvf.CloseParen, ")"));
                if (tvf.Alias is not null)
                    parts.Add(FormatAliasClause(ctx, tvf.Alias, isColumnAlias: false).CombinedWithLeadingSpace);
                return Doc.Concat(parts);
            }

            case GoogleSqlParenthesizedTableExpression par:
            {
                var parts = new List<Doc>(6)
                {
                    BqLayoutHelpers.EmitToken(ctx, par.OpenParen, "("),
                    FormatTableExpressionLeft(ctx, par.Inner, scope),
                    BqLayoutHelpers.EmitToken(ctx, par.CloseParen, ")")
                };
                if (par.Alias is not null)
                    parts.Add(FormatAliasClause(ctx, par.Alias, isColumnAlias: false).CombinedWithLeadingSpace);
                return Doc.Concat(parts);
            }

            case GoogleSqlPivotTableExpression pivot:
                return FormatPivot(ctx, pivot, scope, prevTok);

            case GoogleSqlUnpivotTableExpression unpivot:
                return FormatUnpivot(ctx, unpivot, scope, prevTok);

            case GoogleSqlMatchRecognizeTableExpression match:
                return FormatMatchRecognize(ctx, match, scope, prevTok);
            case GoogleSqlGraphTableExpression graph:
                return FormatGraphTable(ctx, graph);

            default:
                return Doc.Text(expr.ToFullText());
        }
    }

    // PIVOT, UNPIVOT and MATCH_RECOGNIZE follow their source on its line, their body in parentheses that break and
    // indent when it does not fit (or holds a line comment). The names inside refer to the source's columns or to
    // pattern variables, not the enclosing SELECT's sources, so they are never qualified.
    private static Doc FormatPivot(BqFormatContext ctx, GoogleSqlPivotTableExpression pivot, BqQueryScope? scope, GoogleSqlToken? prevTok)
    {
        var body = new List<Doc>(16);
        AddPivotItems(ctx, body, pivot.Aggregates);
        body.Add(Doc.Line);
        body.Add(BqLayoutHelpers.EmitToken(ctx, pivot.ForKeyword, BqTokenRules.FormatKeyword(ctx, pivot.ForKeyword)));
        body.Add(Doc.Text(" "));
        body.Add(BqExpressionFormatter.FormatExpression(ctx, pivot.InputColumn, PivotExprContext));
        body.Add(Doc.Text(" "));
        body.Add(BqLayoutHelpers.EmitToken(ctx, pivot.InKeyword, BqTokenRules.FormatKeyword(ctx, pivot.InKeyword)));
        body.Add(Doc.Text(" "));
        var columns = new List<Doc>(pivot.PivotColumns.Count * 3);
        AddPivotItems(ctx, columns, pivot.PivotColumns);
        body.Add(OperatorParens(ctx, pivot.InOpenParen, Doc.Concat(columns), pivot.InCloseParen));

        var parts = new List<Doc>(6)
        {
            FormatTablePrimary(ctx, pivot.Source, scope, prevTok),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, pivot.PivotKeyword, BqTokenRules.FormatKeyword(ctx, pivot.PivotKeyword)),
            Doc.Text(BqLayoutHelpers.KwParenSpace(ctx, pivot.PivotKeyword, pivot.OpenParen)),
            OperatorParens(ctx, pivot.OpenParen, Doc.Concat(body), pivot.CloseParen)
        };
        if (pivot.Alias is not null)
            parts.Add(FormatAliasClause(ctx, pivot.Alias, isColumnAlias: false).CombinedWithLeadingSpace);
        return Doc.Concat(parts);
    }

    private static readonly BqExpressionFormatter.ExprContext PivotExprContext = new(AllowQualifyBareColumns: false);

    /// <summary>
    /// <c>( body )</c> on one line when it fits, otherwise the body indented on its own lines. A comment after the <c>)</c>
    /// stays outside the group: it ends the line wherever the next pass reads it (after a <c>;</c> it moved past), so it
    /// must not break the parentheses on one pass only.
    /// </summary>
    private static Doc OperatorParens(BqFormatContext ctx, GoogleSqlToken open, Doc body, GoogleSqlToken close) =>
        Doc.Concat(
            Doc.Group(Doc.Concat(
                BqLayoutHelpers.EmitToken(ctx, open, "("),
                Doc.Indent(Doc.Concat(Doc.SoftLine, body)),
                Doc.SoftLine,
                BqLayoutHelpers.EmitLeadingComments(ctx, close),
                Doc.Text(")"))),
            BqLayoutHelpers.EmitTrailingComments(ctx, close));

    /// <summary>A comma between operator items: a line break when the parentheses break, a space when they do not.</summary>
    private static Doc OperatorComma(BqFormatContext ctx, GoogleSqlToken? comma, GoogleSqlToken? next)
    {
        if (comma is not null && !BqLayoutHelpers.HasAnyComment(comma) && (next is null || !BqLayoutHelpers.StartsWithLineComment(ctx, next))
            && ctx.Options.CommaSpacing != "none")
            return Doc.Concat(Doc.Text(","), Doc.Line);
        return BqLayoutHelpers.EmitInlineComma(ctx, comma, next);
    }

    private static void AddPivotItems(BqFormatContext ctx, List<Doc> parts, IReadOnlyList<GoogleSqlPivotItem> items)
    {
        for (var i = 0; i < items.Count; i++)
        {
            var item = items[i];
            parts.Add(BqExpressionFormatter.FormatExpression(ctx, item.Expression, PivotExprContext));
            if (item.Alias is not null)
                parts.Add(FormatAliasClause(ctx, item.Alias, isColumnAlias: true).CombinedWithLeadingSpace);
            if (i < items.Count - 1)
                parts.Add(OperatorComma(ctx, item.TrailingComma, BqLayoutHelpers.FirstToken(items[i + 1])));
            else if (item.TrailingComma is not null)
                parts.Add(BqLayoutHelpers.EmitFinalTrailingComma(ctx, item.TrailingComma, isMultiLine: false, "trailing", allowAdd: false));
        }
    }

    private static Doc FormatUnpivot(BqFormatContext ctx, GoogleSqlUnpivotTableExpression unpivot, BqQueryScope? scope, GoogleSqlToken? prevTok)
    {
        var parts = new List<Doc>(12)
        {
            FormatTablePrimary(ctx, unpivot.Source, scope, prevTok),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, unpivot.UnpivotKeyword, BqTokenRules.FormatKeyword(ctx, unpivot.UnpivotKeyword))
        };
        var beforeParen = unpivot.UnpivotKeyword;
        if (unpivot.NullsModeKeyword is { } mode && unpivot.NullsKeyword is { } nulls)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, mode, BqTokenRules.FormatKeyword(ctx, mode)));
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, nulls, BqTokenRules.FormatKeyword(ctx, nulls)));
            beforeParen = nulls;
        }
        parts.Add(Doc.Text(BqLayoutHelpers.KwParenSpace(ctx, beforeParen, unpivot.OpenParen)));

        var body = new List<Doc>(12)
        {
            FormatUnpivotColumnSet(ctx, unpivot.ValueColumns),
            Doc.Line,
            BqLayoutHelpers.EmitToken(ctx, unpivot.ForKeyword, BqTokenRules.FormatKeyword(ctx, unpivot.ForKeyword)),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, unpivot.NameColumn, BqTokenRules.FormatIdentifierToken(ctx, unpivot.NameColumn)),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, unpivot.InKeyword, BqTokenRules.FormatKeyword(ctx, unpivot.InKeyword)),
            Doc.Text(" ")
        };
        var items = new List<Doc>(unpivot.Items.Count * 4);
        for (var i = 0; i < unpivot.Items.Count; i++)
        {
            var item = unpivot.Items[i];
            items.Add(FormatUnpivotColumnSet(ctx, item.Columns));
            if (item.AsKeyword is { } asKw)
            {
                items.Add(Doc.Text(" "));
                items.Add(BqLayoutHelpers.EmitToken(ctx, asKw, BqTokenRules.FormatKeyword(ctx, asKw)));
            }
            if (item.Label is { } label)
            {
                items.Add(Doc.Text(" "));
                var labelText = label.Kind == GoogleSqlTokenKind.StringLiteral
                    ? BqTokenRules.FormatStringLiteral(ctx, label)
                    : BqTokenRules.FormatNumberLiteral(ctx, label);
                items.Add(BqLayoutHelpers.EmitToken(ctx, label, labelText));
            }
            if (i < unpivot.Items.Count - 1)
                items.Add(OperatorComma(ctx, item.TrailingComma, BqLayoutHelpers.FirstToken(unpivot.Items[i + 1])));
            else if (item.TrailingComma is not null)
                items.Add(BqLayoutHelpers.EmitFinalTrailingComma(ctx, item.TrailingComma, isMultiLine: false, "trailing", allowAdd: false));
        }
        body.Add(OperatorParens(ctx, unpivot.InOpenParen, Doc.Concat(items), unpivot.InCloseParen));
        parts.Add(OperatorParens(ctx, unpivot.OpenParen, Doc.Concat(body), unpivot.CloseParen));
        if (unpivot.Alias is not null)
            parts.Add(FormatAliasClause(ctx, unpivot.Alias, isColumnAlias: false).CombinedWithLeadingSpace);
        return Doc.Concat(parts);
    }

    private static readonly HashSet<string> MatchRecognizeClauseWords = new(StringComparer.OrdinalIgnoreCase)
    {
        "PARTITION", "ORDER", "MEASURES", "AFTER", "PATTERN", "DEFINE", "OPTIONS"
    };

    // The body keeps its tokens and their spacing (a pattern such as `(a b+)` is not SQL); only its clauses start lines.
    private static Doc FormatMatchRecognize(BqFormatContext ctx, GoogleSqlMatchRecognizeTableExpression match, BqQueryScope? scope, GoogleSqlToken? prevTok)
    {
        var body = new List<Doc>(match.BodyTokens.Count * 2);
        var depth = 0;
        for (var i = 0; i < match.BodyTokens.Count; i++)
        {
            var tok = match.BodyTokens[i];
            if (i > 0)
            {
                if (depth == 0 && MatchRecognizeClauseWords.Contains(tok.Text))
                    body.Add(Doc.Line);
                else if (BqLayoutHelpers.HasHorizontalSpaceBetween(match.BodyTokens[i - 1], tok))
                    body.Add(Doc.Text(" "));
            }
            if (tok.Kind is GoogleSqlTokenKind.OpenParen or GoogleSqlTokenKind.OpenBracket) depth++;
            else if (tok.Kind is GoogleSqlTokenKind.CloseParen or GoogleSqlTokenKind.CloseBracket) depth--;
            body.Add(BqLayoutHelpers.EmitToken(ctx, tok, tok.Text, isVerbatim: tok.Kind == GoogleSqlTokenKind.StringLiteral && tok.IsTripleQuoted));
        }
        var parts = new List<Doc>(6)
        {
            FormatTablePrimary(ctx, match.Source, scope, prevTok),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, match.Keyword, BqTokenRules.FormatKeyword(ctx, match.Keyword)),
            Doc.Text(BqLayoutHelpers.KwParenSpace(ctx, match.Keyword, match.OpenParen)),
            OperatorParens(ctx, match.OpenParen, Doc.Concat(body), match.CloseParen)
        };
        if (match.Alias is not null)
            parts.Add(FormatAliasClause(ctx, match.Alias, isColumnAlias: false).CombinedWithLeadingSpace);
        return Doc.Concat(parts);
    }

    private static readonly HashSet<string> GraphTableClauseWords = new(StringComparer.OrdinalIgnoreCase)
    {
        "MATCH", "OPTIONAL", "WHERE", "COLUMNS", "RETURN", "LET", "FILTER", "ORDER", "LIMIT", "OFFSET", "NEXT"
    };

    // As MATCH_RECOGNIZE's body: the graph query keeps its tokens and their spacing (a pattern such as
    // `(a:Account)-[t:Transfers]->(b)` is not SQL); only its clauses at the top level start lines.
    private static Doc FormatGraphTable(BqFormatContext ctx, GoogleSqlGraphTableExpression graph)
    {
        var body = new List<Doc>(graph.BodyTokens.Count * 2);
        var depth = 0;
        for (var i = 0; i < graph.BodyTokens.Count; i++)
        {
            var tok = graph.BodyTokens[i];
            if (i > 0)
            {
                // OPTIONAL MATCH and ORDER BY start their line once, at their first word.
                var prev = graph.BodyTokens[i - 1];
                if (depth == 0 && GraphTableClauseWords.Contains(tok.Text) && prev.Kind != GoogleSqlTokenKind.Dot
                    && !(tok.IsKeyword("MATCH") && prev.IsKeyword("OPTIONAL")))
                    body.Add(Doc.Line);
                // A comment after the previous token prints a space before it, so one follows it too (`a. /* c */ filter`).
                else if (BqLayoutHelpers.HasHorizontalSpaceBetween(prev, tok) || BqLayoutHelpers.HasTrailingComment(prev))
                    body.Add(Doc.Text(" "));
            }
            if (tok.Kind is GoogleSqlTokenKind.OpenParen or GoogleSqlTokenKind.OpenBracket) depth++;
            else if (tok.Kind is GoogleSqlTokenKind.CloseParen or GoogleSqlTokenKind.CloseBracket) depth--;
            body.Add(BqLayoutHelpers.EmitToken(ctx, tok, tok.Text, isVerbatim: tok.Kind == GoogleSqlTokenKind.StringLiteral && tok.IsTripleQuoted));
        }
        var parts = new List<Doc>(4)
        {
            BqLayoutHelpers.EmitToken(ctx, graph.Keyword, BqTokenRules.FormatKeyword(ctx, graph.Keyword)),
            Doc.Text(BqLayoutHelpers.FnParenSpace(ctx, graph.Keyword, graph.OpenParen)),
            OperatorParens(ctx, graph.OpenParen, Doc.Concat(body), graph.CloseParen)
        };
        if (graph.Alias is not null)
            parts.Add(FormatAliasClause(ctx, graph.Alias, isColumnAlias: false).CombinedWithLeadingSpace);
        return Doc.Concat(parts);
    }

    private static Doc FormatUnpivotColumnSet(BqFormatContext ctx, GoogleSqlUnpivotColumnSet set)
    {
        var parts = new List<Doc>(set.Columns.Count * 2 + 2);
        if (set.OpenParen is { } open)
            parts.Add(BqLayoutHelpers.EmitToken(ctx, open, "("));
        for (var i = 0; i < set.Columns.Count; i++)
        {
            var col = set.Columns[i];
            parts.Add(BqLayoutHelpers.EmitToken(ctx, col.Identifier, BqTokenRules.FormatIdentifierToken(ctx, col.Identifier, allowIdentCase: false)));
            if (i < set.Columns.Count - 1)
                parts.Add(BqLayoutHelpers.EmitInlineComma(ctx, col.TrailingComma, set.Columns[i + 1].Identifier));
            else if (col.TrailingComma is not null)
                parts.Add(BqLayoutHelpers.EmitFinalTrailingComma(ctx, col.TrailingComma, isMultiLine: false, "trailing", allowAdd: false));
        }
        if (set.CloseParen is { } close)
            parts.Add(BqLayoutHelpers.EmitToken(ctx, close, ")"));
        return Doc.Concat(parts);
    }

    private static Doc FormatWithOffsetClause(BqFormatContext ctx, GoogleSqlWithOffsetClause wo, GoogleSqlToken prevTok)
    {
        var body = new List<Doc>(4)
        {
            BqLayoutHelpers.EmitToken(ctx, wo.WithKeyword, BqTokenRules.FormatKeyword(ctx, wo.WithKeyword)),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, wo.OffsetKeyword, BqTokenRules.FormatKeyword(ctx, wo.OffsetKeyword))
        };
        if (wo.Alias is not null)
            body.Add(FormatAliasClause(ctx, wo.Alias, isColumnAlias: false).CombinedWithLeadingSpace);

        var useNewLine = ctx.Options.BqUnnestOffsetLayout switch
        {
            "newLine" => true,
            "preserve" => BqLayoutHelpers.HasNewlineBetween(prevTok, wo.WithKeyword),
            _ => false
        };

        var clauseDoc = Doc.Concat(body);
        return useNewLine
            ? Doc.Indent(Doc.Concat(Doc.HardLine, clauseDoc))
            : Doc.Concat(Doc.Text(" "), clauseDoc);
    }

    private static Doc FormatTableSampleClause(BqFormatContext ctx, GoogleSqlTableSampleClause ts) =>
        Doc.Concat(
            BqLayoutHelpers.EmitToken(ctx, ts.TableSampleKeyword, BqTokenRules.FormatKeyword(ctx, ts.TableSampleKeyword)),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, ts.SystemKeyword, BqTokenRules.FormatKeyword(ctx, ts.SystemKeyword)),
            Doc.Text(BqLayoutHelpers.KwParenSpace(ctx, ts.SystemKeyword, ts.OpenParen)),
            BqLayoutHelpers.EmitToken(ctx, ts.OpenParen, "("),
            BqExpressionFormatter.FormatExpression(ctx, ts.Amount),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, ts.PercentKeyword, BqTokenRules.FormatKeyword(ctx, ts.PercentKeyword)),
            BqLayoutHelpers.EmitToken(ctx, ts.CloseParen, ")"));

    // ── WHERE / HAVING / QUALIFY ──

    public static Doc FormatPredicateClauseLeft(
        BqFormatContext ctx,
        GoogleSqlToken clauseKw,
        GoogleSqlExpressionNode predicate,
        BqExpressionFormatter.ExprContext exprCtx,
        string anchorRuleName,
        string anchorMode,
        bool isDmlWhere)
    {
        var anchor = BqRewriteRules.PlanClauseAnchor(ctx, anchorRuleName, anchorMode, predicate, isDmlWhere);
        var kwDoc = BqLayoutHelpers.EmitToken(ctx, clauseKw, BqTokenRules.FormatKeyword(ctx, clauseKw));

        // Preserve any comments that were attached to removed anchor tokens
        var removedComments = new List<Doc>();
        foreach (var rt in anchor.RemovedTokens)
            removedComments.Add(BqLayoutHelpers.EmitOmittedTokenComments(ctx, rt));

        var bodyDoc = BqExpressionFormatter.FormatBooleanChain(
            ctx,
            anchor.EffectivePredicate,
            exprCtx,
            forceLeadingBool: anchor.ForceLeadingBool,
            anchor: anchor);

        // M3: Honor `shortWhereInline: false` by breaking the predicate onto an indented new line when not anchored;
        // a comment that starts its own line before the predicate moves it there too, so the comment keeps its line
        // (a token's leading comments follow the line break that ended the line before, `/* c */ a = 1` included).
        if ((!ctx.Options.ShortWhereInline || BqLayoutHelpers.FirstToken(anchor.EffectivePredicate) is { } predicateFirst && BqLayoutHelpers.HasLeadingComment(predicateFirst))
            && anchor.PrependAnchorText is null && !anchor.ForceLeadingBool)
        {
            return Doc.Concat(kwDoc, Doc.Concat(removedComments), Doc.Indent(Doc.Concat(Doc.HardLine, bodyDoc)));
        }

        return Doc.Concat(kwDoc, Doc.Concat(removedComments), Doc.Text(" "), bodyDoc);
    }

    private static void AddPredicateRiverEntries(
        BqFormatContext ctx,
        GoogleSqlToken clauseKw,
        GoogleSqlExpressionNode predicate,
        BqExpressionFormatter.ExprContext exprCtx,
        string anchorRuleName,
        string anchorMode,
        bool isDmlWhere,
        List<RiverEntry> entries)
    {
        var anchor = BqRewriteRules.PlanClauseAnchor(ctx, anchorRuleName, anchorMode, predicate, isDmlWhere);
        var clauseTrail = AddRiverClauseWordComments(ctx, [clauseKw, .. anchor.RemovedTokens], entries);

        var kwText = BqTokenRules.FormatKeyword(ctx, clauseKw);
        var segments = BqExpressionFormatter.FlattenBooleanSegments(ctx, anchor.EffectivePredicate, exprCtx, anchor);

        var firstBody = PrependRiverClauseComments(clauseTrail, segments[0].OperandDoc);

        entries.Add(new RiverEntry(kwText, firstBody));
        for (var i = 1; i < segments.Count; i++)
        {
            var seg = segments[i];
            // A comment above AND or OR lines up with it, inside the clause, rather than at the start of the line.
            if (seg.LeadingOp is not null)
                AddRiverLeadingComments(ctx, seg.LeadingOp, entries, alignWithKeyword: true);
            var opText = seg.LeadingOp is not null
                ? BqTokenRules.FormatKeyword(ctx, seg.LeadingOp)
                : (seg.InsertedOpText ?? BqTokenRules.FormatInsertedKeyword(ctx, "AND"));
            var segBody = seg.LeadingOp is not null
                ? PrependTrailingClauseComments(ctx, seg.LeadingOp, seg.OperandDoc)
                : seg.OperandDoc;
            entries.Add(new RiverEntry(opText, segBody));
        }
    }

    // ── GROUP BY / ORDER BY / WINDOW / LIMIT ──

    private static Doc FormatGroupByClause(BqFormatContext ctx, GoogleSqlGroupByClause grp, BqExpressionFormatter.ExprContext ectx, bool isRiver)
    {
        var kw = Doc.Concat(
            BqLayoutHelpers.EmitToken(ctx, grp.GroupKeyword, BqTokenRules.FormatKeyword(ctx, grp.GroupKeyword)),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, grp.ByKeyword, BqTokenRules.FormatKeyword(ctx, grp.ByKeyword)));
        var body = FormatGroupByBody(ctx, grp, ectx);
        if (BqLayoutHelpers.HasInternalForcedBreak(body) && !isRiver)
            return Doc.Concat(kw, Doc.Indent(Doc.Concat(Doc.HardLine, body)));
        return Doc.Concat(kw, Doc.Text(" "), body);
    }

    private static Doc FormatGroupByBody(BqFormatContext ctx, GoogleSqlGroupByClause grp, BqExpressionFormatter.ExprContext ectx)
    {
        if (grp.AllKeyword is not null)
            return BqLayoutHelpers.EmitToken(ctx, grp.AllKeyword, BqTokenRules.FormatKeyword(ctx, grp.AllKeyword));

        var specs = new List<BqLayoutHelpers.ListItemSpec>(grp.Items.Count);
        foreach (var item in grp.Items)
        {
            var doc = FormatGroupByItem(ctx, item, ectx);
            specs.Add(new BqLayoutHelpers.ListItemSpec(doc, BqLayoutHelpers.FirstToken(item), BqLayoutHelpers.LastToken(item), item.TrailingComma));
        }

        return BqLayoutHelpers.FormatDelimitedList(
            ctx,
            specs,
            ctx.Options.GroupOrderLayout,
            ctx.Options.GroupOrderBreakOverN,
            commaContext: "select",
            openContainerToken: grp.ByKeyword,
            allowAddTrailingComma: false,
            estimatedPrefixWidth: 10,
            isOpenEnded: true);
    }

    private static Doc FormatGroupByItem(BqFormatContext ctx, GoogleSqlGroupByItem item, BqExpressionFormatter.ExprContext ectx)
    {
        switch (item)
        {
            case GoogleSqlGroupByExpressionItem ge:
            {
                var parts = new List<Doc>(8)
                {
                    BqExpressionFormatter.FormatExpression(ctx, ge.Expression, ectx with { IsUnaliasedSelectOutput = false })
                };
                if (ge.Alias is not null)
                    parts.Add(FormatAliasClause(ctx, ge.Alias, isColumnAlias: true).CombinedWithLeadingSpace);
                if (ge.DirectionKeyword is not null)
                {
                    parts.Add(Doc.Text(" "));
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, ge.DirectionKeyword, BqTokenRules.FormatKeyword(ctx, ge.DirectionKeyword)));
                }
                if (ge.NullsKeyword is not null && ge.NullsOrderKeyword is not null)
                {
                    parts.Add(Doc.Text(" "));
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, ge.NullsKeyword, BqTokenRules.FormatKeyword(ctx, ge.NullsKeyword)));
                    parts.Add(Doc.Text(" "));
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, ge.NullsOrderKeyword, BqTokenRules.FormatKeyword(ctx, ge.NullsOrderKeyword)));
                }
                return Doc.Concat(parts);
            }
            case GoogleSqlRollupGroupByItem roll:
            {
                var parts = new List<Doc>(roll.Expressions.Count * 2 + 4)
                {
                    BqLayoutHelpers.EmitToken(ctx, roll.RollupOrCubeKeyword, BqTokenRules.FormatKeyword(ctx, roll.RollupOrCubeKeyword)),
                    BqLayoutHelpers.EmitToken(ctx, roll.OpenParen, "(")
                };
                for (var i = 0; i < roll.Expressions.Count; i++)
                {
                    parts.Add(BqExpressionFormatter.FormatExpression(ctx, roll.Expressions[i].Expression, ectx));
                    if (i < roll.Expressions.Count - 1)
                        parts.Add(BqLayoutHelpers.EmitInlineComma(ctx, roll.Expressions[i].TrailingComma, BqLayoutHelpers.FirstToken(roll.Expressions[i + 1].Expression)));
                    else if (roll.Expressions[i].TrailingComma is not null)
                        parts.Add(BqLayoutHelpers.EmitFinalTrailingComma(ctx, roll.Expressions[i].TrailingComma, isMultiLine: false, "trailing", allowAdd: false));
                }
                parts.Add(BqLayoutHelpers.EmitToken(ctx, roll.CloseParen, ")"));
                return Doc.Concat(parts);
            }
            case GoogleSqlGroupingSetsGroupByItem gs:
            {
                var parts = new List<Doc>(gs.Sets.Count * 3 + 6)
                {
                    BqLayoutHelpers.EmitToken(ctx, gs.GroupingKeyword, BqTokenRules.FormatKeyword(ctx, gs.GroupingKeyword)),
                    Doc.Text(" "),
                    BqLayoutHelpers.EmitToken(ctx, gs.SetsKeyword, BqTokenRules.FormatKeyword(ctx, gs.SetsKeyword)),
                    Doc.Text(BqLayoutHelpers.KwParenSpace(ctx, gs.SetsKeyword, gs.OpenParen)),
                    BqLayoutHelpers.EmitToken(ctx, gs.OpenParen, "(")
                };
                for (var i = 0; i < gs.Sets.Count; i++)
                {
                    var setEl = gs.Sets[i];
                    if (setEl.OpenParen is not null) parts.Add(BqLayoutHelpers.EmitToken(ctx, setEl.OpenParen, "("));
                    for (var j = 0; j < setEl.Expressions.Count; j++)
                    {
                        parts.Add(BqExpressionFormatter.FormatExpression(ctx, setEl.Expressions[j].Expression, ectx));
                        if (j < setEl.Expressions.Count - 1)
                            parts.Add(BqLayoutHelpers.EmitInlineComma(ctx, setEl.Expressions[j].TrailingComma, BqLayoutHelpers.FirstToken(setEl.Expressions[j + 1].Expression)));
                        else if (setEl.Expressions[j].TrailingComma is not null)
                            parts.Add(BqLayoutHelpers.EmitFinalTrailingComma(ctx, setEl.Expressions[j].TrailingComma, isMultiLine: false, "trailing", allowAdd: false));
                    }
                    if (setEl.CloseParen is not null) parts.Add(BqLayoutHelpers.EmitToken(ctx, setEl.CloseParen, ")"));
                    if (i < gs.Sets.Count - 1)
                        parts.Add(BqLayoutHelpers.EmitInlineComma(ctx, setEl.TrailingComma, BqLayoutHelpers.FirstToken(gs.Sets[i + 1])));
                    else if (setEl.TrailingComma is not null)
                        parts.Add(BqLayoutHelpers.EmitFinalTrailingComma(ctx, setEl.TrailingComma, isMultiLine: false, "trailing", allowAdd: false));
                }
                parts.Add(BqLayoutHelpers.EmitToken(ctx, gs.CloseParen, ")"));
                return Doc.Concat(parts);
            }
            default:
                return Doc.Text(item.ToFullText());
        }
    }

    public static Doc FormatOrderByClause(BqFormatContext ctx, GoogleSqlOrderByClause ord, BqExpressionFormatter.ExprContext ectx, bool isRiver)
    {
        var kw = Doc.Concat(
            BqLayoutHelpers.EmitToken(ctx, ord.OrderKeyword, BqTokenRules.FormatKeyword(ctx, ord.OrderKeyword)),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, ord.ByKeyword, BqTokenRules.FormatKeyword(ctx, ord.ByKeyword)));
        var body = FormatOrderByBody(ctx, ord, ectx);
        if (BqLayoutHelpers.HasInternalForcedBreak(body) && !isRiver)
            return Doc.Concat(kw, Doc.Indent(Doc.Concat(Doc.HardLine, body)));
        return Doc.Concat(kw, Doc.Text(" "), body);
    }

    public static Doc FormatOrderByInline(BqFormatContext ctx, GoogleSqlOrderByClause ord, BqExpressionFormatter.ExprContext ectx)
    {
        var parts = new List<Doc>(ord.Items.Count * 2 + 4)
        {
            BqLayoutHelpers.EmitToken(ctx, ord.OrderKeyword, BqTokenRules.FormatKeyword(ctx, ord.OrderKeyword)),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, ord.ByKeyword, BqTokenRules.FormatKeyword(ctx, ord.ByKeyword)),
            Doc.Text(" ")
        };
        for (var i = 0; i < ord.Items.Count; i++)
        {
            parts.Add(FormatOrderByItem(ctx, ord.Items[i], ectx));
            if (i < ord.Items.Count - 1)
                parts.Add(BqLayoutHelpers.EmitInlineComma(ctx, ord.Items[i].TrailingComma, BqLayoutHelpers.FirstToken(ord.Items[i + 1])));
            else if (ord.Items[i].TrailingComma is not null)
                parts.Add(BqLayoutHelpers.EmitFinalTrailingComma(ctx, ord.Items[i].TrailingComma, isMultiLine: false, "trailing", allowAdd: false));
        }
        return Doc.Concat(parts);
    }

    private static Doc FormatOrderByBody(BqFormatContext ctx, GoogleSqlOrderByClause ord, BqExpressionFormatter.ExprContext ectx)
    {
        var specs = new List<BqLayoutHelpers.ListItemSpec>(ord.Items.Count);
        foreach (var item in ord.Items)
        {
            var doc = FormatOrderByItem(ctx, item, ectx);
            specs.Add(new BqLayoutHelpers.ListItemSpec(doc, BqLayoutHelpers.FirstToken(item.Expression), BqLayoutHelpers.LastToken(item), item.TrailingComma));
        }
        return BqLayoutHelpers.FormatDelimitedList(
            ctx,
            specs,
            ctx.Options.GroupOrderLayout,
            ctx.Options.GroupOrderBreakOverN,
            commaContext: "select",
            openContainerToken: ord.ByKeyword,
            allowAddTrailingComma: false,
            estimatedPrefixWidth: 10,
            isOpenEnded: true);
    }

    private static Doc FormatOrderByItem(BqFormatContext ctx, GoogleSqlOrderByItem item, BqExpressionFormatter.ExprContext ectx)
    {
        var parts = new List<Doc>(6)
        {
            BqExpressionFormatter.FormatExpression(ctx, item.Expression, ectx with { IsUnaliasedSelectOutput = false })
        };

        var ascMode = ctx.CanNormalize("explicitAsc") ? ctx.Options.ExplicitAsc : "preserve";
        var exprLast = BqLayoutHelpers.LastToken(item.Expression);
        if (item.DirectionKeyword is not null)
        {
            // An `ASC` with a comment before it stays: dropped, its comment ended the item, where the next pass read it as
            // the `,` or `;` after it and laid the list out differently.
            if (item.DirectionKeyword.IsKeyword("ASC") && ascMode == "omit" && !BqLayoutHelpers.HasLeadingComment(item.DirectionKeyword))
            {
                ctx.RecordEdit("normalize", "explicitAsc", item.DirectionKeyword.Text, null);
                parts.Add(BqLayoutHelpers.EmitOmittedTokenComments(ctx, item.DirectionKeyword));
            }
            else
            {
                parts.Add(Doc.Text(" "));
                parts.Add(BqLayoutHelpers.EmitToken(ctx, item.DirectionKeyword, BqTokenRules.FormatKeyword(ctx, item.DirectionKeyword)));
            }
        }
        else if (ascMode == "always"
            && !ctx.IsAtUnclosedRangeEnd(exprLast)
            && !BqLayoutHelpers.EndsWithProtectedSpan(ctx, exprLast))
        {
            var insertedAsc = BqTokenRules.FormatInsertedKeyword(ctx, "ASC");
            ctx.RecordEdit("normalize", "explicitAsc", null, insertedAsc);
            parts.Add(Doc.Text(" "));
            parts.Add(Doc.Text(insertedAsc));
        }

        if (item.NullsKeyword is not null && item.NullsOrderKeyword is not null)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, item.NullsKeyword, BqTokenRules.FormatKeyword(ctx, item.NullsKeyword)));
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, item.NullsOrderKeyword, BqTokenRules.FormatKeyword(ctx, item.NullsOrderKeyword)));
        }

        return Doc.Concat(parts);
    }

    private static Doc FormatWindowClause(BqFormatContext ctx, GoogleSqlWindowClause win, BqExpressionFormatter.ExprContext ectx) =>
        Doc.Concat(
            BqLayoutHelpers.EmitToken(ctx, win.WindowKeyword, BqTokenRules.FormatKeyword(ctx, win.WindowKeyword)),
            Doc.Text(" "),
            FormatWindowBody(ctx, win, ectx));

    private static Doc FormatWindowBody(BqFormatContext ctx, GoogleSqlWindowClause win, BqExpressionFormatter.ExprContext ectx)
    {
        var parts = new List<Doc>(win.Definitions.Count * 4);
        for (var i = 0; i < win.Definitions.Count; i++)
        {
            var def = win.Definitions[i];
            if (i > 0) parts.Add(Doc.HardLine);
            parts.Add(BqLayoutHelpers.EmitToken(ctx, def.Name, BqTokenRules.FormatIdentifierToken(ctx, def.Name, allowIdentCase: false)));
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, def.AsKeyword, BqTokenRules.FormatKeyword(ctx, def.AsKeyword)));
            parts.Add(Doc.Text(" "));
            parts.Add(BqExpressionFormatter.FormatWindowSpec(ctx, def.Specification, ectx));
            if (def.TrailingComma is not null)
                parts.Add(BqLayoutHelpers.EmitToken(ctx, def.TrailingComma, ","));
        }
        return Doc.Concat(parts);
    }

    public static Doc FormatLimitClause(BqFormatContext ctx, GoogleSqlLimitClause lim, BqExpressionFormatter.ExprContext ectx) =>
        Doc.Concat(
            BqLayoutHelpers.EmitToken(ctx, lim.LimitKeyword, BqTokenRules.FormatKeyword(ctx, lim.LimitKeyword)),
            Doc.Text(" "),
            FormatLimitBody(ctx, lim, ectx));

    public static Doc FormatLimitInline(BqFormatContext ctx, GoogleSqlLimitClause lim, BqExpressionFormatter.ExprContext ectx) =>
        FormatLimitClause(ctx, lim, ectx);

    private static Doc FormatLimitBody(BqFormatContext ctx, GoogleSqlLimitClause lim, BqExpressionFormatter.ExprContext ectx)
    {
        var parts = new List<Doc>(4) { BqExpressionFormatter.FormatExpression(ctx, lim.Count, ectx) };
        if (lim.OffsetKeyword is not null && lim.Offset is not null)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, lim.OffsetKeyword, BqTokenRules.FormatKeyword(ctx, lim.OffsetKeyword)));
            parts.Add(Doc.Text(" "));
            parts.Add(BqExpressionFormatter.FormatExpression(ctx, lim.Offset, ectx));
        }
        return Doc.Concat(parts);
    }

    // ── BigQuery Pipe Syntax (|>) ──

    private static Doc FormatPipeQuery(BqFormatContext ctx, GoogleSqlPipeQueryExpression pipeQ, bool isCteOrSubquery)
    {
        var outerRangeVars = ctx.VisibleRangeVariables;
        var pipeRangeVars = new ScopedNameSet(outerRangeVars);
        var prevRangeVars = ctx.PushRangeVariables(pipeRangeVars);
        try
        {
            var inputDoc = FormatQuery(ctx, pipeQ.Input, isCteOrSubquery);
            if (pipeQ.Input is GoogleSqlFromQueryExpression fromQ)
                CollectTableRangeVariables(fromQ.FromClause.Source, pipeRangeVars);
            else if (pipeQ.Input is GoogleSqlSelectExpression { FromClause: { } selFrom })
                CollectTableRangeVariables(selFrom.Source, pipeRangeVars);

            var stageDocs = new List<(Doc StageDoc, GoogleSqlPipeStage Stage)>(pipeQ.Stages.Count);
            foreach (var stage in pipeQ.Stages)
                stageDocs.Add((FormatPipeStage(ctx, stage, pipeRangeVars), stage));

            var anyForced = inputDoc.HasForcedBreak;
            if (!anyForced)
            {
                for (var i = 0; i < stageDocs.Count; i++)
                {
                    var forced = i == stageDocs.Count - 1
                        ? BqLayoutHelpers.HasInternalForcedBreak(stageDocs[i].StageDoc, ctx)
                        : stageDocs[i].StageDoc.HasForcedBreak;
                    if (forced) { anyForced = true; break; }
                }
            }
            var sourceFirstBroken = pipeQ.Stages.Count > 0
                && BqLayoutHelpers.LastToken(pipeQ.Input) is { } inLast
                && BqLayoutHelpers.HasNewlineBetween(inLast, pipeQ.Stages[0].PipeToken);

            var mode = ctx.Options.BqPipeLayout;
            if (mode == "preserve")
            {
                var preserveParts = new List<Doc>(stageDocs.Count * 3 + 1) { inputDoc };
                GoogleSqlToken? prevLast = BqLayoutHelpers.LastToken(pipeQ.Input);
                for (var i = 0; i < stageDocs.Count; i++)
                {
                    var (sDoc, stage) = stageDocs[i];
                    var broke = (prevLast is not null && BqLayoutHelpers.HasNewlineBetween(prevLast, stage.PipeToken))
                        || (i > 0 && stageDocs[i - 1].StageDoc.HasForcedBreak);
                    var stageForced = BqLayoutHelpers.HasInternalForcedBreak(sDoc, ctx);
                    if (broke || stageForced)
                        preserveParts.Add(ctx.Options.BqPipeIndent ? Doc.Indent(Doc.Concat(Doc.HardLine, sDoc)) : Doc.Concat(Doc.HardLine, sDoc));
                    else
                        preserveParts.Add(Doc.Concat(Doc.Text(" "), sDoc));
                    prevLast = BqLayoutHelpers.LastToken(stage);
                }
                return Doc.Concat(preserveParts);
            }

            var forceBreak = anyForced || mode switch
            {
                "alwaysBreak" => true,
                "breakOverN" => pipeQ.Stages.Count > ctx.Options.BqPipeBreakOverN,
                "respectFirstBreak" => sourceFirstBroken,
                "inline" => false,
                _ => false
            };

            if (!forceBreak && mode is "inlineIfFits" or "breakOverN" or "respectFirstBreak")
            {
                var maxW = ctx.EffectiveMaxLineWidth;
                if (maxW > 0)
                {
                    if (!BqLayoutHelpers.TryRenderDocFlat(inputDoc, out var inFlat, ctx: ctx, maxLength: maxW))
                    {
                        forceBreak = true;
                    }
                    else
                    {
                        var total = inFlat.Length;
                        for (var i = 0; i < stageDocs.Count; i++)
                        {
                            var sDoc = stageDocs[i].StageDoc;
                            if (i == stageDocs.Count - 1)
                            {
                                if (!BqLayoutHelpers.TryRenderDocFlatWithSuffix(sDoc, out var sFlat, out _, out _, excludeEndBlockComment: true, ctx: ctx, maxLength: maxW - total)) { forceBreak = true; break; }
                                total += 1 + sFlat.Length;
                            }
                            else
                            {
                                if (!BqLayoutHelpers.TryRenderDocFlat(sDoc, out var sFlat, ctx: ctx, maxLength: maxW - total)) { forceBreak = true; break; }
                                total += 1 + sFlat.Length;
                            }
                            if (total > maxW) { forceBreak = true; break; }
                        }
                    }
                }
            }

            var parts = new List<Doc>(stageDocs.Count * 3 + 1) { inputDoc };
            foreach (var (sDoc, _) in stageDocs)
            {
                if (forceBreak)
                    parts.Add(ctx.Options.BqPipeIndent ? Doc.Indent(Doc.Concat(Doc.HardLine, sDoc)) : Doc.Concat(Doc.HardLine, sDoc));
                else
                    parts.Add(Doc.Concat(Doc.Text(" "), sDoc));
            }
            return Doc.Concat(parts);
        }
        finally
        {
            ctx.RestoreRangeVariables(prevRangeVars);
        }
    }

    private static Doc FormatPipeStage(BqFormatContext ctx, GoogleSqlPipeStage stage, ScopedNameSet pipeRangeVars)
    {
        var pipeDoc = BqLayoutHelpers.EmitToken(ctx, stage.PipeToken, "|>");
        var ectx = new BqExpressionFormatter.ExprContext();

        switch (stage.Kind)
        {
            case GoogleSqlPipeOperatorKind.Where:
            {
                var kw = stage.OperatorKeywords[0];
                var pred = (GoogleSqlExpressionNode)stage.PayloadNodes[0];
                var clause = FormatPredicateClauseLeft(ctx, kw, pred, ectx, "whereAnchor", ctx.Options.WhereAnchor, isDmlWhere: false);
                return Doc.Concat(pipeDoc, Doc.Text(" "), clause);
            }

            case GoogleSqlPipeOperatorKind.Select:
            case GoogleSqlPipeOperatorKind.Extend:
            case GoogleSqlPipeOperatorKind.Window:
            {
                var kws = FormatKeywordList(ctx, stage.OperatorKeywords);
                var selItems = stage.PayloadNodes.OfType<GoogleSqlSelectItem>().ToList();
                var specs = new List<BqLayoutHelpers.ListItemSpec>(selItems.Count);
                foreach (var si in selItems)
                {
                    var built = BuildSelectItem(ctx, si, ectx, hasLeadingBlankLine: false);
                    specs.Add(new BqLayoutHelpers.ListItemSpec(built.FullDoc, built.FirstToken, built.LastToken, built.TrailingComma));
                }
                var listDoc = BqLayoutHelpers.FormatDelimitedList(
                    ctx,
                    specs,
                    layoutMode: "inlineIfFits",
                    breakOverN: ctx.Options.ColBreakOverN,
                    commaContext: "select",
                    openContainerToken: stage.OperatorKeywords[^1],
                    allowAddTrailingComma: stage.Kind == GoogleSqlPipeOperatorKind.Select,
                    estimatedPrefixWidth: 14,
                    isOpenEnded: true);
                if (BqLayoutHelpers.HasInternalForcedBreak(listDoc))
                    return Doc.Concat(pipeDoc, Doc.Text(" "), kws, Doc.Indent(Doc.Concat(Doc.HardLine, listDoc)));
                return Doc.Concat(pipeDoc, Doc.Text(" "), kws, Doc.Text(" "), listDoc);
            }

            case GoogleSqlPipeOperatorKind.Aggregate:
            {
                var kwDoc = BqLayoutHelpers.EmitToken(ctx, stage.OperatorKeywords[0], BqTokenRules.FormatKeyword(ctx, stage.OperatorKeywords[0]));
                var aggItems = stage.PayloadNodes.OfType<GoogleSqlSelectItem>().ToList();
                var grpClause = stage.PayloadNodes.OfType<GoogleSqlGroupByClause>().FirstOrDefault();

                var parts = new List<Doc>(8) { pipeDoc, Doc.Text(" "), kwDoc };
                if (aggItems.Count > 0)
                {
                    var specs = new List<BqLayoutHelpers.ListItemSpec>(aggItems.Count);
                    foreach (var si in aggItems)
                    {
                        var built = BuildSelectItem(ctx, si, ectx, hasLeadingBlankLine: false);
                        specs.Add(new BqLayoutHelpers.ListItemSpec(built.FullDoc, built.FirstToken, built.LastToken, built.TrailingComma));
                    }
                    var listDoc = BqLayoutHelpers.FormatDelimitedList(
                        ctx,
                        specs,
                        layoutMode: "inlineIfFits",
                        breakOverN: ctx.Options.ColBreakOverN,
                        commaContext: "select",
                        openContainerToken: stage.OperatorKeywords[0],
                        allowAddTrailingComma: false,
                        estimatedPrefixWidth: 16,
                        isOpenEnded: grpClause is null);
                    var aggBreaks = grpClause is null ? BqLayoutHelpers.HasInternalForcedBreak(listDoc) : listDoc.HasForcedBreak;
                    if (aggBreaks)
                        parts.Add(Doc.Indent(Doc.Concat(Doc.HardLine, listDoc)));
                    else
                        parts.Add(Doc.Concat(Doc.Text(" "), listDoc));
                }

                if (grpClause is not null)
                {
                    var grpDoc = FormatGroupByClause(ctx, grpClause, ectx, isRiver: false);
                    var shouldBreakGroup = BqLayoutHelpers.HasInternalForcedBreak(grpDoc) || aggItems.Count > 1
                        || (aggItems.Count > 0 && BqLayoutHelpers.HasTrailingCommentFollowedByNewline(BqLayoutHelpers.LastToken(aggItems[^1])))
                        || (aggItems.Count > 0 && BqLayoutHelpers.LastToken(aggItems[^1]) is { } al && BqLayoutHelpers.HasNewlineBetween(al, grpClause.GroupKeyword));
                    if (shouldBreakGroup)
                        parts.Add(Doc.Indent(Doc.Concat(Doc.HardLine, grpDoc)));
                    else
                        parts.Add(Doc.Concat(Doc.Text(" "), grpDoc));
                }

                return Doc.Concat(parts);
            }

            case GoogleSqlPipeOperatorKind.Set:
            {
                var kwDoc = BqLayoutHelpers.EmitToken(ctx, stage.OperatorKeywords[0], BqTokenRules.FormatKeyword(ctx, stage.OperatorKeywords[0]));
                var assigns = stage.PayloadNodes.OfType<GoogleSqlAssignmentItem>().ToList();
                var assignsDoc = BqDmlDdlScriptFormatter.FormatAssignmentList(ctx, assigns, ectx, stage.OperatorKeywords[0]);
                if (BqLayoutHelpers.HasInternalForcedBreak(assignsDoc))
                    return Doc.Concat(pipeDoc, Doc.Text(" "), kwDoc, Doc.Indent(Doc.Concat(Doc.HardLine, assignsDoc)));
                return Doc.Concat(pipeDoc, Doc.Text(" "), kwDoc, Doc.Text(" "), assignsDoc);
            }

            case GoogleSqlPipeOperatorKind.OrderBy:
            {
                var ord = (GoogleSqlOrderByClause)stage.PayloadNodes[0];
                return Doc.Concat(pipeDoc, Doc.Text(" "), FormatOrderByClause(ctx, ord, ectx, isRiver: false));
            }

            case GoogleSqlPipeOperatorKind.Limit:
            {
                var lim = (GoogleSqlLimitClause)stage.PayloadNodes[0];
                return Doc.Concat(pipeDoc, Doc.Text(" "), FormatLimitClause(ctx, lim, ectx));
            }

            case GoogleSqlPipeOperatorKind.Join:
            {
                var mods = stage.OperatorKeywords.Count > 1 ? stage.OperatorKeywords.Take(stage.OperatorKeywords.Count - 1).ToArray() : [];
                var joinKw = stage.OperatorKeywords[^1];
                var target = (GoogleSqlTableExpression)stage.PayloadNodes[0];
                var cond = stage.PayloadNodes.Count > 1 ? (GoogleSqlJoinCondition)stage.PayloadNodes[1] : null;
                return Doc.Concat(pipeDoc, Doc.Text(" "), FormatJoinStepLeft(ctx, mods, joinKw, target, cond, scope: null));
            }

            case GoogleSqlPipeOperatorKind.Drop:
            {
                var kwDoc = BqLayoutHelpers.EmitToken(ctx, stage.OperatorKeywords[0], BqTokenRules.FormatKeyword(ctx, stage.OperatorKeywords[0]));
                var cols = stage.PayloadNodes.OfType<GoogleSqlIdentifierItem>().ToList();
                var colParts = new List<Doc>(cols.Count * 2);
                for (var i = 0; i < cols.Count; i++)
                {
                    colParts.Add(BqLayoutHelpers.EmitToken(ctx, cols[i].Identifier, BqTokenRules.FormatIdentifierToken(ctx, cols[i].Identifier, allowIdentCase: false)));
                    if (i < cols.Count - 1)
                        colParts.Add(BqLayoutHelpers.EmitInlineComma(ctx, cols[i].TrailingComma, cols[i + 1].Identifier));
                    else if (cols[i].TrailingComma is not null)
                        colParts.Add(BqLayoutHelpers.EmitFinalTrailingComma(ctx, cols[i].TrailingComma, isMultiLine: false, "trailing", allowAdd: false));
                }
                return Doc.Concat(pipeDoc, Doc.Text(" "), kwDoc, Doc.Text(" "), Doc.Concat(colParts));
            }

            case GoogleSqlPipeOperatorKind.Rename:
            {
                var kwDoc = BqLayoutHelpers.EmitToken(ctx, stage.OperatorKeywords[0], BqTokenRules.FormatKeyword(ctx, stage.OperatorKeywords[0]));
                var items = stage.PayloadNodes.OfType<GoogleSqlPipeRenameItem>().ToList();
                var rParts = new List<Doc>(items.Count * 6);
                for (var i = 0; i < items.Count; i++)
                {
                    var r = items[i];
                    rParts.Add(BqLayoutHelpers.EmitToken(ctx, r.OldName, BqTokenRules.FormatIdentifierToken(ctx, r.OldName, allowIdentCase: false)));
                    rParts.Add(Doc.Text(" "));
                    rParts.Add(BqLayoutHelpers.EmitToken(ctx, r.AsKeyword, BqTokenRules.FormatKeyword(ctx, r.AsKeyword)));
                    rParts.Add(Doc.Text(" "));
                    rParts.Add(BqLayoutHelpers.EmitToken(ctx, r.NewName, BqTokenRules.FormatIdentifierToken(ctx, r.NewName, allowIdentCase: false)));
                    if (i < items.Count - 1)
                        rParts.Add(BqLayoutHelpers.EmitInlineComma(ctx, r.TrailingComma, items[i + 1].OldName));
                    else if (r.TrailingComma is not null)
                        rParts.Add(BqLayoutHelpers.EmitFinalTrailingComma(ctx, r.TrailingComma, isMultiLine: false, "trailing", allowAdd: false));
                }
                return Doc.Concat(pipeDoc, Doc.Text(" "), kwDoc, Doc.Text(" "), Doc.Concat(rParts));
            }

            case GoogleSqlPipeOperatorKind.As:
            {
                var kwDoc = BqLayoutHelpers.EmitToken(ctx, stage.OperatorKeywords[0], BqTokenRules.FormatKeyword(ctx, stage.OperatorKeywords[0]));
                var id = (GoogleSqlIdentifierExpression)stage.PayloadNodes[0];
                pipeRangeVars.Add(BqTokenRules.UnquoteBacktickSingle(id.Identifier.Text));
                return Doc.Concat(pipeDoc, Doc.Text(" "), kwDoc, Doc.Text(" "), BqLayoutHelpers.EmitToken(ctx, id.Identifier, BqTokenRules.FormatIdentifierToken(ctx, id.Identifier, allowIdentCase: false)));
            }

            case GoogleSqlPipeOperatorKind.Distinct:
            {
                return Doc.Concat(pipeDoc, Doc.Text(" "), BqLayoutHelpers.EmitToken(ctx, stage.OperatorKeywords[0], BqTokenRules.FormatKeyword(ctx, stage.OperatorKeywords[0])));
            }

            case GoogleSqlPipeOperatorKind.Call:
            {
                var kwDoc = BqLayoutHelpers.EmitToken(ctx, stage.OperatorKeywords[0], BqTokenRules.FormatKeyword(ctx, stage.OperatorKeywords[0]));
                var tvf = (GoogleSqlTableExpression)stage.PayloadNodes[0];
                return Doc.Concat(pipeDoc, Doc.Text(" "), kwDoc, Doc.Text(" "), FormatTablePrimary(ctx, tvf, scope: null));
            }

            case GoogleSqlPipeOperatorKind.TableSample:
            {
                var ts = (GoogleSqlTableSampleClause)stage.PayloadNodes[0];
                return Doc.Concat(pipeDoc, Doc.Text(" "), FormatTableSampleClause(ctx, ts));
            }

            case GoogleSqlPipeOperatorKind.SetOperation:
            {
                var kws = FormatKeywordList(ctx, stage.OperatorKeywords);
                // A line comment between its words leaves the rest of them indented under the pipe.
                var parts = new List<Doc>(stage.PayloadNodes.Count * 2 + 4) { pipeDoc, Doc.Text(" "), Doc.Indent(kws) };
                foreach (var payload in stage.PayloadNodes)
                {
                    if (payload is GoogleSqlSetOperationColumnList columns)
                    {
                        parts.Add(Doc.Text(" "));
                        parts.Add(FormatSetOperationColumnList(ctx, columns));
                    }
                    else if (payload is GoogleSqlParenthesizedQueryExpression pq)
                    {
                        parts.Add(Doc.Text(" "));
                        parts.Add(FormatParenthesizedQuery(ctx, pq, isCteOrSubquery: true));
                    }
                    else if (payload is GoogleSqlPipeTokenPayload tp)
                    {
                        foreach (var t in tp.Tokens)
                            parts.Add(BqLayoutHelpers.EmitToken(ctx, t, t.Text));
                    }
                }
                return Doc.Concat(parts);
            }

            default:
            {
                var parts = new List<Doc>(6) { pipeDoc };
                if (stage.OperatorKeywords.Count > 0)
                {
                    parts.Add(Doc.Text(" "));
                    parts.Add(FormatKeywordList(ctx, stage.OperatorKeywords));
                }
                foreach (var p in stage.PayloadNodes)
                {
                    if (p is GoogleSqlPipeTokenPayload tp)
                        parts.Add(BqDmlDdlScriptFormatter.FormatRawTokenSpan(ctx, tp.Tokens, leadingSpace: true));
                }
                return Doc.Concat(parts);
            }
        }
    }

    public static Doc FormatKeywordList(BqFormatContext ctx, IReadOnlyList<GoogleSqlToken> keywords)
    {
        var parts = new List<Doc>(keywords.Count * 2);
        for (var i = 0; i < keywords.Count; i++)
        {
            if (i > 0) parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, keywords[i], BqTokenRules.FormatKeyword(ctx, keywords[i])));
        }
        return Doc.Concat(parts);
    }
}
