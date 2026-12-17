using Varia.Backend.BigQuery;

namespace Varia.Backend.Language.Formatting.BigQueryFormatterRules;

/// <summary>
/// Formats all GoogleSQL expressions, types (<c>STRUCT&lt;...&gt;</c>, <c>ARRAY&lt;...&gt;</c>, <c>RANGE&lt;...&gt;</c>),
/// boolean predicate chains (<c>AND</c>/<c>OR</c>, <c>boolPos</c>, <c>parenOrLayout</c>), <c>CASE</c>, <c>IN</c>,
/// <c>BETWEEN</c>, window <c>OVER (...)</c>, <c>CAST</c>/<c>EXTRACT</c>, and operator/parenthesis spacing.
/// </summary>
internal static class BqExpressionFormatter
{
    public readonly record struct ExprContext(
        BqQueryScope? QueryScope = null,
        bool IsUnaliasedSelectOutput = false,
        bool IsDdlContext = false,
        bool AllowQualifyBareColumns = true,
        bool SuppressIdentCase = false);

    // ── Types ──

    public static Doc FormatType(BqFormatContext ctx, GoogleSqlTypeNode type)
    {
        ctx.Tick();
        BqFormatContext.EnsureStack();
        return type switch
        {
            GoogleSqlSimpleTypeNode simple => FormatSimpleType(ctx, simple),
            GoogleSqlArrayTypeNode arr => FormatArrayType(ctx, arr),
            GoogleSqlRangeTypeNode range => FormatRangeType(ctx, range),
            GoogleSqlStructTypeNode st => FormatStructType(ctx, st),
            _ => Doc.Text(type.ToFullText())
        };
    }

    private static Doc FormatSimpleType(BqFormatContext ctx, GoogleSqlSimpleTypeNode simple)
    {
        var parts = new List<Doc>(4)
        {
            BqLayoutHelpers.EmitToken(ctx, simple.TypeName, BqTokenRules.FormatTypeName(ctx, simple.TypeName))
        };

        if (simple.Parameters is { } p)
        {
            parts.Add(BqLayoutHelpers.EmitToken(ctx, p.OpenParen, "("));
            for (var i = 0; i < p.Arguments.Count; i++)
            {
                var arg = p.Arguments[i];
                parts.Add(FormatExpression(ctx, arg.Expression, new ExprContext(IsDdlContext: true, AllowQualifyBareColumns: false)));
                if (i < p.Arguments.Count - 1)
                {
                    parts.Add(BqLayoutHelpers.EmitInlineComma(ctx, arg.TrailingComma, BqLayoutHelpers.FirstToken(p.Arguments[i + 1].Expression)));
                }
            }
            parts.Add(BqLayoutHelpers.EmitToken(ctx, p.CloseParen, ")"));
        }

        if (simple.Collate is { } col)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(FormatCollateClause(ctx, col));
        }

        return Doc.Concat(parts);
    }

    private static Doc FormatCollateClause(BqFormatContext ctx, GoogleSqlCollateClause col)
    {
        var parts = new List<Doc>(4)
        {
            BqLayoutHelpers.EmitToken(ctx, col.CollateKeyword, BqTokenRules.FormatKeyword(ctx, col.CollateKeyword)),
            Doc.Text(" ")
        };
        var toks = col.CollationTokens;
        for (var i = 0; i < toks.Count; i++)
        {
            if (i > 0) parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, toks[i], BqTokenRules.FormatStringLiteral(ctx, toks[i]), isVerbatim: toks[i].IsTripleQuoted));
        }
        return Doc.Concat(parts);
    }

    private static Doc ClosingAnglePad(GoogleSqlNode inner, GoogleSqlToken closeGt)
    {
        var lastInner = BqLayoutHelpers.LastToken(inner);
        return lastInner is { Kind: GoogleSqlTokenKind.GreaterThan } && BqLayoutHelpers.HasHorizontalSpaceBetween(lastInner, closeGt)
            ? Doc.Text(" ")
            : Doc.Empty;
    }

    private static Doc FormatArrayType(BqFormatContext ctx, GoogleSqlArrayTypeNode arr) =>
        Doc.Concat(
            BqLayoutHelpers.EmitToken(ctx, arr.ArrayKeyword, BqTokenRules.FormatTypeName(ctx, arr.ArrayKeyword)),
            BqLayoutHelpers.EmitToken(ctx, arr.LessThan, "<"),
            FormatType(ctx, arr.ElementType),
            ClosingAnglePad(arr.ElementType, arr.GreaterThan),
            BqLayoutHelpers.EmitToken(ctx, arr.GreaterThan, ">"));

    private static Doc FormatRangeType(BqFormatContext ctx, GoogleSqlRangeTypeNode range) =>
        Doc.Concat(
            BqLayoutHelpers.EmitToken(ctx, range.RangeKeyword, BqTokenRules.FormatTypeName(ctx, range.RangeKeyword)),
            BqLayoutHelpers.EmitToken(ctx, range.LessThan, "<"),
            FormatType(ctx, range.ElementType),
            ClosingAnglePad(range.ElementType, range.GreaterThan),
            BqLayoutHelpers.EmitToken(ctx, range.GreaterThan, ">"));

    private static Doc FormatStructType(BqFormatContext ctx, GoogleSqlStructTypeNode st)
    {
        var head = Doc.Concat(
            BqLayoutHelpers.EmitToken(ctx, st.StructKeyword, BqTokenRules.FormatTypeName(ctx, st.StructKeyword)),
            BqLayoutHelpers.EmitToken(ctx, st.LessThan, "<"));
        var close = BqLayoutHelpers.EmitToken(ctx, st.GreaterThan, ">");

        // `STRUCT< >` keeps its space: without it the two brackets read back as one `<>` token.
        if (st.Fields.Count == 0)
            return Doc.Concat(head, st.LessThan.End < st.GreaterThan.Start ? Doc.Text(" ") : Doc.Empty, close);

        var items = new List<BqLayoutHelpers.ListItemSpec>(st.Fields.Count);
        foreach (var f in st.Fields)
        {
            var fParts = new List<Doc>(4);
            if (f.FieldName is not null)
            {
                fParts.Add(BqLayoutHelpers.EmitToken(ctx, f.FieldName, BqTokenRules.FormatIdentifierToken(ctx, f.FieldName, allowIdentCase: false)));
                fParts.Add(Doc.Text(" "));
            }
            fParts.Add(FormatType(ctx, f.FieldType));
            foreach (var extra in f.ConstraintsAndOptions)
            {
                fParts.Add(Doc.Text(" "));
                fParts.Add(BqDmlDdlScriptFormatter.FormatColumnExtra(ctx, extra));
            }
            var content = Doc.Concat(fParts);
            items.Add(new BqLayoutHelpers.ListItemSpec(
                content,
                BqLayoutHelpers.FirstToken(f),
                BqLayoutHelpers.LastToken(f.ConstraintsAndOptions.Count > 0 ? f.ConstraintsAndOptions[^1] : f.FieldType),
                f.TrailingComma));
        }

        var listDoc = BqLayoutHelpers.FormatDelimitedList(
            ctx,
            items,
            ctx.Options.BqStructLayout,
            breakOverN: 3,
            commaContext: "struct",
            openContainerToken: st.LessThan,
            allowAddTrailingComma: false,
            estimatedPrefixWidth: 8);

        if (listDoc.HasForcedBreak
            || ctx.Options.BqStructLayout == "alwaysBreak"
            || (items.Count == 1 && BqLayoutHelpers.IsSingleItemContainerBroken(st.LessThan, items[0].FirstToken, ctx.Options.BqStructLayout)))
        {
            return Doc.Concat(
                head,
                Doc.Indent(Doc.Concat(Doc.HardLine, listDoc)),
                Doc.HardLine,
                close);
        }

        var lastFieldLastTok = items[^1].LastToken;
        var closePad = lastFieldLastTok is { Kind: GoogleSqlTokenKind.GreaterThan } && BqLayoutHelpers.HasHorizontalSpaceBetween(lastFieldLastTok, st.GreaterThan)
            ? Doc.Text(" ")
            : Doc.Empty;
        return Doc.Concat(head, listDoc, closePad, close);
    }

    // ── Expressions ──

    public static Doc FormatExpression(BqFormatContext ctx, GoogleSqlExpressionNode expr, ExprContext ectx = default)
    {
        ctx.Tick();
        BqFormatContext.EnsureStack();
        if (IsLeftSpineNode(expr))
            return FormatLeftSpine(ctx, expr, ectx);

        return expr switch
        {
            GoogleSqlLiteralExpression lit => FormatLiteral(ctx, lit),
            GoogleSqlTypedLiteralExpression tlit => FormatTypedLiteral(ctx, tlit),
            GoogleSqlIntervalExpression iv => FormatInterval(ctx, iv, ectx),
            GoogleSqlIdentifierExpression id => FormatIdentifierExpr(ctx, id, ectx),
            GoogleSqlStarExpression star => FormatStarExpr(ctx, star, ectx),
            GoogleSqlUnaryExpression un => FormatUnary(ctx, un, ectx),
            GoogleSqlUnnestExpression unnest => FormatUnnestExpr(ctx, unnest, ectx),
            GoogleSqlCaseExpression cs => FormatCase(ctx, cs, ectx),
            GoogleSqlCastExpression cast => FormatCast(ctx, cast, ectx),
            GoogleSqlExtractExpression ext => FormatExtract(ctx, ext, ectx),
            GoogleSqlSubstringExpression substr => FormatSubstring(ctx, substr, ectx),
            GoogleSqlExistsExpression ex => FormatExists(ctx, ex),
            GoogleSqlFunctionCallExpression fn => FormatFunctionCall(ctx, fn, ectx),
            GoogleSqlStructConstructorExpression st => FormatStructConstructor(ctx, st, ectx),
            GoogleSqlArrayConstructorExpression arr => FormatArrayConstructor(ctx, arr, ectx),
            GoogleSqlArraySubqueryExpression arrSub => FormatArraySubquery(ctx, arrSub),
            GoogleSqlParenthesizedExpression paren => FormatParenthesized(ctx, paren, ectx),
            GoogleSqlSubqueryExpression subq => FormatSubqueryExpr(ctx, subq),
            GoogleSqlDescriptorArgumentExpression desc => Doc.Concat(
                BqLayoutHelpers.EmitToken(ctx, desc.Keyword, BqTokenRules.FormatKeyword(ctx, desc.Keyword)),
                Doc.Text(" "),
                BqLayoutHelpers.EmitTableNameNode(ctx, desc.Name, isCteReference: false)),
            _ => Doc.Text(expr.ToFullText())
        };
    }

    private static bool IsLeftSpineNode(GoogleSqlExpressionNode node) => node is
        GoogleSqlMemberAccessExpression
        or GoogleSqlSubscriptExpression
        or GoogleSqlCollateExpression
        or GoogleSqlBinaryExpression
        or GoogleSqlIsExpression
        or GoogleSqlBetweenExpression
        or GoogleSqlInExpression;

    private static Doc FormatLiteral(BqFormatContext ctx, GoogleSqlLiteralExpression lit)
    {
        var toks = lit.Tokens;
        var parts = new List<Doc>(toks.Count * 2);
        for (var i = 0; i < toks.Count; i++)
        {
            if (i > 0) parts.Add(Doc.Text(" "));
            var tok = toks[i];
            var formatted = tok.Kind switch
            {
                GoogleSqlTokenKind.StringLiteral => BqTokenRules.FormatStringLiteral(ctx, tok),
                GoogleSqlTokenKind.NumberLiteral => BqTokenRules.FormatNumberLiteral(ctx, tok),
                GoogleSqlTokenKind.Word when tok.Role == GoogleSqlTokenRole.LiteralKeyword => BqTokenRules.FormatLiteralKeyword(ctx, tok),
                GoogleSqlTokenKind.Word => BqTokenRules.FormatKeyword(ctx, tok),
                _ => tok.Text
            };
            parts.Add(BqLayoutHelpers.EmitToken(ctx, tok, formatted, isVerbatim: tok.Kind == GoogleSqlTokenKind.StringLiteral && tok.IsTripleQuoted));
        }
        return Doc.Concat(parts);
    }

    private static Doc FormatTypedLiteral(BqFormatContext ctx, GoogleSqlTypedLiteralExpression tlit)
    {
        var parts = new List<Doc>(4)
        {
            FormatType(ctx, tlit.Type),
            Doc.Text(" ")
        };
        var toks = tlit.LiteralTokens;
        for (var i = 0; i < toks.Count; i++)
        {
            if (i > 0) parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, toks[i], BqTokenRules.FormatStringLiteral(ctx, toks[i]), isVerbatim: toks[i].IsTripleQuoted));
        }
        return Doc.Concat(parts);
    }

    private static Doc FormatInterval(BqFormatContext ctx, GoogleSqlIntervalExpression iv, ExprContext ectx)
    {
        var parts = new List<Doc>(8)
        {
            BqLayoutHelpers.EmitToken(ctx, iv.IntervalKeyword, BqTokenRules.FormatKeyword(ctx, iv.IntervalKeyword)),
            Doc.Text(" "),
            FormatExpression(ctx, iv.Value, ectx with { IsUnaliasedSelectOutput = false }),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, iv.DatePart, BqTokenRules.FormatKeyword(ctx, iv.DatePart))
        };
        if (iv.ToKeyword is not null && iv.EndDatePart is not null)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, iv.ToKeyword, BqTokenRules.FormatKeyword(ctx, iv.ToKeyword)));
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, iv.EndDatePart, BqTokenRules.FormatKeyword(ctx, iv.EndDatePart)));
        }
        return Doc.Concat(parts);
    }

    private static Doc FormatIdentifierExpr(BqFormatContext ctx, GoogleSqlIdentifierExpression id, ExprContext ectx)
    {
        var tok = id.Identifier;
        if (tok.Role == GoogleSqlTokenRole.FunctionName)
            return BqLayoutHelpers.EmitToken(ctx, tok, BqTokenRules.FormatFunctionName(ctx, tok));
        if (tok.Role == GoogleSqlTokenRole.Keyword)
            return BqLayoutHelpers.EmitToken(ctx, tok, BqTokenRules.FormatKeyword(ctx, tok));

        var isVarRef = tok.Kind == GoogleSqlTokenKind.Word
            && !ectx.IsUnaliasedSelectOutput
            && ctx.DeclaredVariables.ContainsKey(tok.Text);

        // `identCase` strictly skips unaliased BigQuery SELECT output items, STRUCT(...) args, SELECT AS STRUCT/VALUE items, DDL definitions, and backticked identifiers!
        var allowIdentCase = tok.Role == GoogleSqlTokenRole.ColumnIdentifier
            && !ectx.IsUnaliasedSelectOutput
            && !ectx.IsDdlContext
            && !ectx.SuppressIdentCase
            && !isVarRef
            && !(ectx.QueryScope?.SelectAliases.Contains(tok.Text) ?? false);

        var text = BqTokenRules.FormatIdentifierToken(ctx, tok, allowIdentCase: allowIdentCase, isVariableRef: isVarRef);

        // `qualifyColumns` ([R, meta]): prepend table qualifier for unqualified column references when resolvable
        if (ectx.AllowQualifyBareColumns
            && ectx.QueryScope is not null
            && tok.Role == GoogleSqlTokenRole.ColumnIdentifier
            && !ctx.IsSentinelToken(tok)
            && !isVarRef)
        {
            var qualifier = ectx.QueryScope.ResolveColumnQualifier(ctx, tok.Text);
            if (!string.IsNullOrEmpty(qualifier))
            {
                ctx.RecordEdit("rewrite", "qualifyColumns", null, qualifier + ".");
                return Doc.Concat(
                    BqLayoutHelpers.EmitLeadingComments(ctx, tok),
                    Doc.Text(qualifier + "." + text),
                    BqLayoutHelpers.EmitTrailingComments(ctx, tok));
            }
        }

        return BqLayoutHelpers.EmitToken(ctx, tok, text);
    }

    private static Doc FormatStarExpr(BqFormatContext ctx, GoogleSqlStarExpression star, ExprContext ectx)
    {
        // C2: Never qualify expression-level `*` (e.g. `COUNT(*)` MUST stay `COUNT(*)`, NEVER `COUNT(o.*)`!).
        // SELECT-list `*` prefix expansion is handled exclusively by `BqQueryFormatter.FormatStarSelectItem`.
        _ = ectx;
        return BqLayoutHelpers.EmitToken(ctx, star.StarToken, "*");
    }

    /// <summary>
    /// Flattens ALL left-deep expression spines iteratively in one pass — covering pure and arbitrarily
    /// interleaved chains of member access (<c>.f</c>), subscript (<c>[0]</c>), <c>COLLATE</c>, binary
    /// operators, <c>IS</c>, <c>BETWEEN</c>, and <c>IN</c> — eliminating recursion depth risk and
    /// quadratic nested-<c>Doc.Concat</c> allocations.
    /// </summary>
    private static Doc FormatLeftSpine(BqFormatContext ctx, GoogleSqlExpressionNode expr, ExprContext ectx)
    {
        var spine = new List<GoogleSqlExpressionNode>();
        var root = expr;
        while (true)
        {
            ctx.Tick();
            if (root is GoogleSqlMemberAccessExpression m) { spine.Add(m); root = m.Target; }
            else if (root is GoogleSqlSubscriptExpression s) { spine.Add(s); root = s.Target; }
            else if (root is GoogleSqlCollateExpression c) { spine.Add(c); root = c.Expression; }
            else if (root is GoogleSqlBinaryExpression b) { spine.Add(b); root = b.Left; }
            else if (root is GoogleSqlIsExpression isE) { spine.Add(isE); root = isE.Expression; }
            else if (root is GoogleSqlBetweenExpression bt) { spine.Add(bt); root = bt.Expression; }
            else if (root is GoogleSqlInExpression inE) { spine.Add(inE); root = inE.Expression; }
            else break;
        }

        var innerCtx = ectx with { IsUnaliasedSelectOutput = false };
        var rootIsTableQualifier = false;
        Doc rootDoc;

        if (spine[^1] is GoogleSqlMemberAccessExpression)
        {
            // Check `autoGenAliases`: if `Orders.col` references an unaliased table that just got a generated alias `o`, rewrite `Orders` -> `o`!
            if (root is GoogleSqlIdentifierExpression idTarget
                && ectx.QueryScope is not null
                && ectx.QueryScope.TableNameToGeneratedAlias.TryGetValue(BqTokenRules.UnquoteBacktickSingle(idTarget.Identifier.Text), out var newAlias))
            {
                ctx.RecordEdit("rewrite", "autoGenAliases", idTarget.Identifier.Text, newAlias);
                rootDoc = BqLayoutHelpers.EmitToken(ctx, idTarget.Identifier, newAlias);
                rootIsTableQualifier = true;
            }
            else if (root is GoogleSqlIdentifierExpression qualifierId)
            {
                // Table alias / qualifier or struct root on LHS of `a.b`: NEVER re-case or re-qualify!
                rootIsTableQualifier = ectx.QueryScope is not null
                    && ectx.QueryScope.TableQualifiersInScope.Contains(BqTokenRules.UnquoteBacktickSingle(qualifierId.Identifier.Text));
                var qualText = BqTokenRules.FormatIdentifierToken(ctx, qualifierId.Identifier, allowIdentCase: false);
                rootDoc = BqLayoutHelpers.EmitToken(ctx, qualifierId.Identifier, qualText);
            }
            else
            {
                rootDoc = FormatExpression(ctx, root, innerCtx with { AllowQualifyBareColumns = false });
            }
        }
        else
        {
            rootDoc = FormatExpression(ctx, root, innerCtx);
        }

        var parts = new List<Doc>(spine.Count * 4 + 1) { rootDoc };
        var prevLast = BqLayoutHelpers.LastToken(root);

        for (var i = spine.Count - 1; i >= 0; i--)
        {
            ctx.Tick();
            var isOutermost = i == 0;
            switch (spine[i])
            {
                case GoogleSqlMemberAccessExpression step:
                {
                    var isFirstMemberAfterTableQualifier = i == spine.Count - 1 && rootIsTableQualifier;
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, step.DotToken, "."));
                    var memberText = step.Member.Kind == GoogleSqlTokenKind.Star
                        ? "*"
                        : BqTokenRules.FormatIdentifierToken(
                            ctx,
                            step.Member,
                            allowIdentCase: isFirstMemberAfterTableQualifier
                                && !(isOutermost && ectx.IsUnaliasedSelectOutput)
                                && !ectx.IsDdlContext
                                && !ectx.SuppressIdentCase);
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, step.Member, memberText));
                    prevLast = step.Member;
                    break;
                }

                case GoogleSqlSubscriptExpression sub:
                {
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, sub.OpenBracket, "["));
                    parts.Add(FormatExpression(ctx, sub.Index, innerCtx));
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, sub.CloseBracket, "]"));
                    prevLast = sub.CloseBracket;
                    break;
                }

                case GoogleSqlCollateExpression col:
                {
                    parts.Add(Doc.Text(" "));
                    parts.Add(FormatCollateClause(ctx, col.Collate));
                    prevLast = col.Collate.CollationTokens.Count > 0
                        ? col.Collate.CollationTokens[^1]
                        : col.Collate.CollateKeyword;
                    break;
                }

                case GoogleSqlBinaryExpression cur:
                {
                    var rightDoc = FormatExpression(ctx, cur.Right, innerCtx);
                    var rightFirst = BqLayoutHelpers.FirstToken(cur.Right);

                    // Multi-token keyword operators (`IS DISTINCT FROM`, `IS NOT DISTINCT FROM`, `NOT LIKE`, `LIKE ANY`, `<<`, `>>`, etc.)
                    if (cur.Operators.Count > 1)
                    {
                        var isShift = cur.Operators.Count == 2
                            && ((cur.Operators[0].Kind == GoogleSqlTokenKind.LessThan && cur.Operators[1].Kind == GoogleSqlTokenKind.LessThan)
                                || (cur.Operators[0].Kind == GoogleSqlTokenKind.GreaterThan && cur.Operators[1].Kind == GoogleSqlTokenKind.GreaterThan));
                        if (isShift)
                        {
                            var shiftSp = OperatorPadding(ctx, "arithmetic", prevLast, cur.Operators[0], cur.Operators[1], rightFirst);
                            if (shiftSp.Before.Length > 0) parts.Add(Doc.Text(shiftSp.Before));
                            parts.Add(BqLayoutHelpers.EmitToken(ctx, cur.Operators[0], cur.Operators[0].Text));
                            parts.Add(BqLayoutHelpers.EmitToken(ctx, cur.Operators[1], cur.Operators[1].Text));
                            if (shiftSp.After.Length > 0) parts.Add(Doc.Text(shiftSp.After));
                            parts.Add(rightDoc);
                        }
                        else
                        {
                            foreach (var opTok in cur.Operators)
                            {
                                parts.Add(Doc.Text(" "));
                                parts.Add(BqLayoutHelpers.EmitToken(ctx, opTok, BqTokenRules.FormatKeyword(ctx, opTok)));
                            }
                            parts.Add(Doc.Text(" "));
                            parts.Add(rightDoc);
                        }
                    }
                    else
                    {
                        var op = cur.Operators[0];
                        if (op.Kind == GoogleSqlTokenKind.Word)
                        {
                            if (op.IsKeyword("AND") || op.IsKeyword("OR"))
                            {
                                // The break a multi-line comment prints after itself does not count: the source had it
                                // only on the next pass, which then broke beside the operator where this pass did not.
                                var breakBeforeOp = BqLayoutHelpers.HasTrailingCommentFollowedByNewline(prevLast)
                                    || (BqLayoutHelpers.HasLeadingComment(op) && prevLast is not null && BqLayoutHelpers.HasNewlineBetweenBesideComments(prevLast, op));
                                var breakAfterOp = BqLayoutHelpers.HasTrailingCommentFollowedByNewline(op)
                                    || (rightFirst is not null && BqLayoutHelpers.HasLeadingComment(rightFirst) && BqLayoutHelpers.HasNewlineBetweenBesideComments(op, rightFirst));
                                if (breakBeforeOp)
                                {
                                    parts.Add(Doc.Indent(Doc.Concat(
                                        Doc.HardLine,
                                        BqLayoutHelpers.EmitToken(ctx, op, BqTokenRules.FormatKeyword(ctx, op)),
                                        breakAfterOp ? Doc.HardLine : Doc.Text(" "),
                                        rightDoc)));
                                }
                                else if (breakAfterOp)
                                {
                                    parts.Add(Doc.Text(" "));
                                    parts.Add(BqLayoutHelpers.EmitToken(ctx, op, BqTokenRules.FormatKeyword(ctx, op)));
                                    parts.Add(Doc.Indent(Doc.Concat(Doc.HardLine, rightDoc)));
                                }
                                else
                                {
                                    var opAndRight = Doc.Concat(
                                        Doc.Text(" "),
                                        BqLayoutHelpers.EmitToken(ctx, op, BqTokenRules.FormatKeyword(ctx, op)),
                                        Doc.Text(" "),
                                        rightDoc);
                                    // A multi-line comment beside the operator breaks the line after itself: the operand
                                    // continues indented rather than at the start of the condition.
                                    parts.Add(BqLayoutHelpers.HasLeadingMultiLineComment(op) || (rightFirst is not null && BqLayoutHelpers.HasLeadingMultiLineComment(rightFirst))
                                        ? Doc.Indent(opAndRight)
                                        : opAndRight);
                                }
                            }
                            else
                            {
                                parts.Add(Doc.Text(" "));
                                parts.Add(BqLayoutHelpers.EmitToken(ctx, op, BqTokenRules.FormatKeyword(ctx, op)));
                                parts.Add(Doc.Text(" "));
                                parts.Add(rightDoc);
                            }
                        }
                        else
                        {
                            var category = ClassifyBinaryOperator(op.Kind);
                            var (before, after) = OperatorPadding(ctx, category, prevLast, op, op, rightFirst);

                            // HARD INVARIANT (#9): Unary-minus guard (`a - -1` MUST NEVER become `a--1`, which turns `--1` into a line comment!)
                            if (op.Kind == GoogleSqlTokenKind.Minus && after.Length == 0 && StartsWithUnaryMinus(cur.Right))
                            {
                                after = " ";
                            }

                            var opText = BqTokenRules.FormatOperator(ctx, op);
                            if (before.Length > 0) parts.Add(Doc.Text(before));
                            parts.Add(BqLayoutHelpers.EmitToken(ctx, op, opText));
                            if (after.Length > 0) parts.Add(Doc.Text(after));
                            parts.Add(rightDoc);
                        }
                    }

                    prevLast = BqLayoutHelpers.LastToken(cur.Right);
                    break;
                }

                case GoogleSqlIsExpression isExpr:
                {
                    parts.Add(Doc.Text(" "));
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, isExpr.IsKeyword, BqTokenRules.FormatKeyword(ctx, isExpr.IsKeyword)));
                    if (isExpr.NotKeyword is not null)
                    {
                        parts.Add(Doc.Text(" "));
                        parts.Add(BqLayoutHelpers.EmitToken(ctx, isExpr.NotKeyword, BqTokenRules.FormatKeyword(ctx, isExpr.NotKeyword)));
                    }
                    parts.Add(Doc.Text(" "));
                    // IS NULL / IS NOT NULL / IS TRUE / IS FALSE / IS UNKNOWN follow kwCase!
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, isExpr.TargetKeyword, BqTokenRules.FormatKeyword(ctx, isExpr.TargetKeyword)));
                    prevLast = isExpr.TargetKeyword;
                    break;
                }

                case GoogleSqlBetweenExpression bet:
                {
                    if (bet.NotKeyword is not null)
                    {
                        parts.Add(Doc.Text(" "));
                        parts.Add(BqLayoutHelpers.EmitToken(ctx, bet.NotKeyword, BqTokenRules.FormatKeyword(ctx, bet.NotKeyword)));
                    }
                    parts.Add(Doc.Text(" "));
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, bet.BetweenKeyword, BqTokenRules.FormatKeyword(ctx, bet.BetweenKeyword)));
                    parts.Add(Doc.Text(" "));
                    parts.Add(FormatExpression(ctx, bet.Lower, innerCtx));

                    var shouldBreak = ctx.Options.BetweenInline switch
                    {
                        "breakAndIndent" => true,
                        "preserve" => BqLayoutHelpers.LastToken(bet.Lower) is { } ll && BqLayoutHelpers.HasNewlineBetween(ll, bet.AndKeyword),
                        _ => false
                    };

                    var andAndUpper = Doc.Concat(
                        BqLayoutHelpers.EmitToken(ctx, bet.AndKeyword, BqTokenRules.FormatKeyword(ctx, bet.AndKeyword)),
                        Doc.Text(" "),
                        FormatExpression(ctx, bet.Upper, innerCtx));

                    if (shouldBreak)
                        parts.Add(Doc.Indent(Doc.Concat(Doc.HardLine, andAndUpper)));
                    else
                        parts.Add(Doc.Concat(Doc.Text(" "), andAndUpper));

                    prevLast = BqLayoutHelpers.LastToken(bet.Upper);
                    break;
                }

                case GoogleSqlInExpression inExpr:
                {
                    if (inExpr.NotKeyword is not null)
                    {
                        parts.Add(Doc.Text(" "));
                        parts.Add(BqLayoutHelpers.EmitToken(ctx, inExpr.NotKeyword, BqTokenRules.FormatKeyword(ctx, inExpr.NotKeyword)));
                    }
                    parts.Add(Doc.Text(" "));
                    parts.Add(BqLayoutHelpers.EmitToken(ctx, inExpr.InKeyword, BqTokenRules.FormatKeyword(ctx, inExpr.InKeyword)));

                    switch (inExpr.Target)
                    {
                        case GoogleSqlInListTarget listTarget:
                        {
                            parts.Add(Doc.Text(BqLayoutHelpers.KwParenSpace(ctx, inExpr.InKeyword, listTarget.OpenParen)));
                            parts.Add(BqLayoutHelpers.EmitToken(ctx, listTarget.OpenParen, "("));

                            var itemSpecs = new List<BqLayoutHelpers.ListItemSpec>(listTarget.Items.Count);
                            foreach (var it in listTarget.Items)
                            {
                                itemSpecs.Add(new BqLayoutHelpers.ListItemSpec(
                                    FormatExpression(ctx, it.Expression, innerCtx),
                                    BqLayoutHelpers.FirstToken(it.Expression),
                                    BqLayoutHelpers.LastToken(it.Expression),
                                    it.TrailingComma));
                            }

                            var listDoc = BqLayoutHelpers.FormatDelimitedList(
                                ctx,
                                itemSpecs,
                                ctx.Options.InListLayout,
                                ctx.Options.InListBreakOverN,
                                commaContext: "inList",
                                openContainerToken: listTarget.OpenParen,
                                allowAddTrailingComma: false,
                                estimatedPrefixWidth: 16);

                            if (listDoc is FillDoc)
                            {
                                parts.Add(Doc.Indent(listDoc));
                                parts.Add(BqLayoutHelpers.EmitToken(ctx, listTarget.CloseParen, ")"));
                            }
                            else if (listDoc.HasForcedBreak
                                || (itemSpecs.Count == 1 && BqLayoutHelpers.IsSingleItemContainerBroken(listTarget.OpenParen, itemSpecs[0].FirstToken, ctx.Options.InListLayout)))
                            {
                                parts.Add(Doc.Indent(Doc.Concat(Doc.HardLine, listDoc)));
                                parts.Add(Doc.HardLine);
                                parts.Add(BqLayoutHelpers.EmitToken(ctx, listTarget.CloseParen, ")"));
                            }
                            else
                            {
                                parts.Add(listDoc);
                                parts.Add(BqLayoutHelpers.EmitToken(ctx, listTarget.CloseParen, ")"));
                            }
                            prevLast = listTarget.CloseParen;
                            break;
                        }
                        case GoogleSqlInSubqueryTarget subTarget:
                        {
                            parts.Add(Doc.Text(BqLayoutHelpers.KwParenSpace(ctx, inExpr.InKeyword, subTarget.OpenParen)));
                            parts.Add(FormatParenthesizedSubquery(ctx, subTarget.OpenParen, subTarget.Query, subTarget.CloseParen, prevTok: inExpr.InKeyword));
                            prevLast = subTarget.CloseParen;
                            break;
                        }
                        case GoogleSqlInUnnestTarget unnestTarget:
                        {
                            parts.Add(Doc.Text(" "));
                            parts.Add(BqLayoutHelpers.EmitToken(ctx, unnestTarget.UnnestKeyword, BqTokenRules.FormatKeyword(ctx, unnestTarget.UnnestKeyword)));
                            parts.Add(Doc.Text(BqLayoutHelpers.FnParenSpace(ctx, unnestTarget.UnnestKeyword, unnestTarget.OpenParen)));
                            parts.Add(BqLayoutHelpers.EmitToken(ctx, unnestTarget.OpenParen, "("));
                            parts.Add(FormatExpression(ctx, unnestTarget.Expression, innerCtx));
                            parts.Add(BqLayoutHelpers.EmitToken(ctx, unnestTarget.CloseParen, ")"));
                            prevLast = unnestTarget.CloseParen;
                            break;
                        }
                    }
                    break;
                }
            }
        }

        return Doc.Concat(parts);
    }

    private static Doc FormatUnary(BqFormatContext ctx, GoogleSqlUnaryExpression un, ExprContext ectx)
    {
        var innerCtx = ectx with { IsUnaliasedSelectOutput = false };
        var ops = new List<GoogleSqlUnaryExpression>();
        GoogleSqlExpressionNode cur = un;
        while (cur is GoogleSqlUnaryExpression u)
        {
            ctx.Tick();
            ops.Add(u);
            cur = u.Operand;
        }

        var parts = new List<Doc>(ops.Count * 2 + 1);
        for (var i = 0; i < ops.Count; i++)
        {
            var step = ops[i];
            if (step.Operator.IsKeyword("NOT"))
            {
                parts.Add(BqLayoutHelpers.EmitToken(ctx, step.Operator, BqTokenRules.FormatKeyword(ctx, step.Operator)));
                parts.Add(Doc.Text(" "));
            }
            else
            {
                parts.Add(BqLayoutHelpers.EmitToken(ctx, step.Operator, step.Operator.Text));
                // Unary +/-/~: keep glued to operand unless double-minus `--` would form a comment!
                var needsSpace = step.Operator.Kind == GoogleSqlTokenKind.Minus
                    && step.Operand is GoogleSqlUnaryExpression { Operator.Kind: GoogleSqlTokenKind.Minus };
                if (needsSpace) parts.Add(Doc.Text(" "));
            }
        }

        parts.Add(FormatExpression(ctx, cur, innerCtx));
        return Doc.Concat(parts);
    }

    private static bool StartsWithUnaryMinus(GoogleSqlExpressionNode expr)
    {
        var cur = expr;
        while (true)
        {
            if (cur is GoogleSqlBinaryExpression bin) cur = bin.Left;
            else if (cur is GoogleSqlSubscriptExpression sub) cur = sub.Target;
            else if (cur is GoogleSqlMemberAccessExpression mem) cur = mem.Target;
            else if (cur is GoogleSqlCollateExpression col) cur = col.Expression;
            else if (cur is GoogleSqlIsExpression isE) cur = isE.Expression;
            else if (cur is GoogleSqlBetweenExpression bet) cur = bet.Expression;
            else if (cur is GoogleSqlInExpression inE) cur = inE.Expression;
            else break;
        }
        return cur is GoogleSqlUnaryExpression { Operator.Kind: GoogleSqlTokenKind.Minus };
    }

    private static string ClassifyBinaryOperator(GoogleSqlTokenKind kind) => kind switch
    {
        GoogleSqlTokenKind.Equal or GoogleSqlTokenKind.DoubleEqual or GoogleSqlTokenKind.NotEqual
            or GoogleSqlTokenKind.LessThan or GoogleSqlTokenKind.LessThanOrEqual
            or GoogleSqlTokenKind.GreaterThan or GoogleSqlTokenKind.GreaterThanOrEqual => "comparison",
        GoogleSqlTokenKind.Concat => "concat",
        _ => "arithmetic"
    };

    public static (string Before, string After) OperatorPadding(
        BqFormatContext ctx,
        string category,
        GoogleSqlToken? leftLast,
        GoogleSqlToken opFirst,
        GoogleSqlToken opLast,
        GoogleSqlToken? rightFirst)
    {
        var mode = ctx.ResolveOpSpacing(category);
        return mode switch
        {
            "compact" => ("", ""),
            "preserve" => (
                leftLast is not null && BqLayoutHelpers.HasHorizontalSpaceBetween(leftLast, opFirst) ? " " : "",
                rightFirst is not null && BqLayoutHelpers.HasHorizontalSpaceBetween(opLast, rightFirst) ? " " : ""
            ),
            _ => (" ", " ")
        };
    }

    private static Doc FormatUnnestExpr(BqFormatContext ctx, GoogleSqlUnnestExpression unnest, ExprContext ectx) =>
        Doc.Concat(
            BqLayoutHelpers.EmitToken(ctx, unnest.UnnestKeyword, BqTokenRules.FormatKeyword(ctx, unnest.UnnestKeyword)),
            Doc.Text(BqLayoutHelpers.FnParenSpace(ctx, unnest.UnnestKeyword, unnest.OpenParen)),
            BqLayoutHelpers.EmitToken(ctx, unnest.OpenParen, "("),
            FormatExpression(ctx, unnest.Expression, ectx with { IsUnaliasedSelectOutput = false }),
            BqLayoutHelpers.EmitToken(ctx, unnest.CloseParen, ")"));

    private static Doc FormatCase(BqFormatContext ctx, GoogleSqlCaseExpression cs, ExprContext ectx)
    {
        // Comments above CASE stay outside it, so they do not decide whether it fits on one line: the next pass reads a
        // comment kept before a `,` it moved past as CASE's own.
        var caseLead = BqLayoutHelpers.EmitLeadingComments(ctx, cs.CaseKeyword);
        return Doc.Concat(caseLead, FormatCaseBody(ctx, cs, ectx));
    }

    private static Doc FormatCaseBody(BqFormatContext ctx, GoogleSqlCaseExpression cs, ExprContext ectx)
    {
        var innerCtx = ectx with { IsUnaliasedSelectOutput = false };
        var caseDoc = Doc.Concat(
            Doc.Text(BqTokenRules.FormatKeyword(ctx, cs.CaseKeyword)),
            BqLayoutHelpers.EmitTrailingComments(ctx, cs.CaseKeyword));
        var inputDoc = cs.InputExpression is not null ? FormatExpression(ctx, cs.InputExpression, innerCtx) : null;
        var canTryInline = ctx.Options.InlineShortCase && cs.WhenClauses.Count <= 16 && !ContainsNestedCase(ctx, cs);

        var whenDocs = new List<(Doc WhenKw, Doc Cond, Doc ThenKw, Doc Res)>(cs.WhenClauses.Count);
        foreach (var w in cs.WhenClauses)
        {
            ctx.Tick();
            whenDocs.Add((
                BqLayoutHelpers.EmitToken(ctx, w.WhenKeyword, BqTokenRules.FormatKeyword(ctx, w.WhenKeyword)),
                FormatExpression(ctx, w.Condition, innerCtx),
                BqLayoutHelpers.EmitToken(ctx, w.ThenKeyword, BqTokenRules.FormatKeyword(ctx, w.ThenKeyword)),
                FormatExpression(ctx, w.Result, innerCtx)
            ));
        }

        (Doc ElseKw, Doc Res)? elseDoc = cs.ElseClause is not null
            ? (BqLayoutHelpers.EmitToken(ctx, cs.ElseClause.ElseKeyword, BqTokenRules.FormatKeyword(ctx, cs.ElseClause.ElseKeyword)),
               FormatExpression(ctx, cs.ElseClause.Result, innerCtx))
            : null;
        var endDoc = BqLayoutHelpers.EmitToken(ctx, cs.EndKeyword, BqTokenRules.FormatKeyword(ctx, cs.EndKeyword));

        // Check `inlineShortCase` (never inline nested CASE or CASE with comments/forced breaks)
        if (canTryInline)
        {
            var inlineParts = new List<Doc>(whenDocs.Count * 6 + 6) { caseDoc };
            if (inputDoc is not null) { inlineParts.Add(Doc.Text(" ")); inlineParts.Add(inputDoc); }
            foreach (var (wk, cond, tk, res) in whenDocs)
            {
                inlineParts.Add(Doc.Text(" ")); inlineParts.Add(wk);
                inlineParts.Add(Doc.Text(" ")); inlineParts.Add(cond);
                inlineParts.Add(Doc.Text(" ")); inlineParts.Add(tk);
                inlineParts.Add(Doc.Text(" ")); inlineParts.Add(res);
            }
            if (elseDoc is { } ed)
            {
                inlineParts.Add(Doc.Text(" ")); inlineParts.Add(ed.ElseKw);
                inlineParts.Add(Doc.Text(" ")); inlineParts.Add(ed.Res);
            }
            inlineParts.Add(Doc.Text(" ")); inlineParts.Add(endDoc);

            var candidate = Doc.Concat(inlineParts);
            var limit = ctx.EffectiveMaxLineWidth > 0
                ? Math.Min(ctx.Options.CaseInlineMaxChars, ctx.EffectiveMaxLineWidth)
                : ctx.Options.CaseInlineMaxChars;
            // R7-H2: Allow a trailing comment on END (while R7-M1 still rejects any interior line comment!)
            if (BqLayoutHelpers.TryRenderDocFlatWithSuffix(candidate, out var flat, out _, out _, excludeEndBlockComment: true, ctx: ctx, maxLength: limit) && flat.Length <= limit)
                return candidate;
        }

        // Multi-line CASE
        var header = inputDoc is not null ? Doc.Concat(caseDoc, Doc.Text(" "), inputDoc) : caseDoc;
        var indentWhen = ctx.Options.IndentCase && ctx.Options.CaseWhenAlign == "indent";

        Doc bodyDoc;
        if (ctx.Options.AlignCaseThen && whenDocs.Count > 1 && TryBuildAlignedCaseBody(ctx, whenDocs, elseDoc, out var alignedBody))
        {
            bodyDoc = alignedBody;
        }
        else
        {
            var branchParts = new List<Doc>(whenDocs.Count * 2 + 2);
            for (var i = 0; i < whenDocs.Count; i++)
            {
                if (i > 0) branchParts.Add(Doc.HardLine);
                var (wk, cond, tk, res) = whenDocs[i];
                branchParts.Add(Doc.Concat(wk, Doc.Text(" "), cond, Doc.Text(" "), tk, Doc.Text(" "), res));
            }
            if (elseDoc is { } ed)
            {
                branchParts.Add(Doc.HardLine);
                branchParts.Add(Doc.Concat(ed.ElseKw, Doc.Text(" "), ed.Res));
            }
            bodyDoc = Doc.Concat(branchParts);
        }

        var indentedBody = indentWhen
            ? Doc.Indent(Doc.Concat(Doc.HardLine, bodyDoc))
            : Doc.Concat(Doc.HardLine, bodyDoc);

        return Doc.Concat(header, indentedBody, Doc.HardLine, endDoc);
    }

    private static bool TryBuildAlignedCaseBody(
        BqFormatContext ctx,
        List<(Doc WhenKw, Doc Cond, Doc ThenKw, Doc Res)> whenDocs,
        (Doc ElseKw, Doc Res)? elseDoc,
        out Doc result)
    {
        var rows = new List<AlignRow>(whenDocs.Count);
        var pendingBlockEdits = new List<(string Rule, string Before, string After)>();
        foreach (var (wk, cond, tk, res) in whenDocs)
        {
            if (!BqLayoutHelpers.TryRenderDocFlat(wk, out var wStr, pendingBlockEdits, allowFill: false, ctx: ctx)
                || !BqLayoutHelpers.TryRenderDocFlat(cond, out var cStr, pendingBlockEdits, allowFill: false, ctx: ctx)
                || !BqLayoutHelpers.TryRenderDocFlat(tk, out var tStr, pendingBlockEdits, allowFill: false, ctx: ctx)
                || !BqLayoutHelpers.TryRenderDocFlatWithSuffix(res, out var rStr, out var trail, out var gap, pendingBlockEdits, allowFill: false, ctx: ctx, ownLine: BqLayoutHelpers.OwnLineComments.Reject))
            {
                result = Doc.Empty;
                return false;
            }
            rows.Add(new AlignDataRow($"{wStr} {cStr}", tStr, rStr, trail, gap));
        }

        foreach (var (rule, before, after) in pendingBlockEdits)
            ctx.RecordEdit("normalize", rule, before, after);

        var tableDoc = Doc.AlignTable(rows, ctx.Options.MaxAlignmentPadding, ctx.Options.AlignOutlierPolicy);
        if (elseDoc is { } ed)
            result = Doc.Concat(tableDoc, Doc.HardLine, ed.ElseKw, Doc.Text(" "), ed.Res);
        else
            result = tableDoc;
        return true;
    }

    private static bool ContainsNestedCase(BqFormatContext ctx, GoogleSqlCaseExpression cs)
    {
        var stack = new Stack<object>();
        var buf = new List<object>(8);
        cs.CollectChildren(buf);
        foreach (var child in buf) stack.Push(child);
        while (stack.Count > 0)
        {
            ctx.Tick();
            var cur = stack.Pop();
            if (cur is GoogleSqlCaseExpression) return true;
            if (cur is GoogleSqlNode node)
            {
                buf.Clear();
                node.CollectChildren(buf);
                foreach (var ch in buf) stack.Push(ch);
            }
        }
        return false;
    }

    private static Doc FormatCast(BqFormatContext ctx, GoogleSqlCastExpression cast, ExprContext ectx)
    {
        var innerCtx = ectx with { IsUnaliasedSelectOutput = false };
        var parts = new List<Doc>(10)
        {
            BqLayoutHelpers.EmitToken(ctx, cast.CastKeyword, BqTokenRules.FormatFunctionLikeKeyword(ctx, cast.CastKeyword)),
            Doc.Text(BqLayoutHelpers.FnParenSpace(ctx, cast.CastKeyword, cast.OpenParen)),
            BqLayoutHelpers.EmitToken(ctx, cast.OpenParen, "("),
            FormatExpression(ctx, cast.Expression, innerCtx),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, cast.AsKeyword, BqTokenRules.FormatKeyword(ctx, cast.AsKeyword)),
            Doc.Text(" "),
            FormatType(ctx, cast.TargetType)
        };
        if (cast.FormatClause is { } fmt)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, fmt.FormatKeyword, BqTokenRules.FormatKeyword(ctx, fmt.FormatKeyword)));
            parts.Add(Doc.Text(" "));
            parts.Add(FormatExpression(ctx, fmt.FormatExpression, innerCtx));
            if (fmt.AtTimeZone is { } tz)
            {
                parts.Add(Doc.Text(" "));
                parts.Add(FormatAtTimeZone(ctx, tz, innerCtx));
            }
        }
        parts.Add(BqLayoutHelpers.EmitToken(ctx, cast.CloseParen, ")"));
        return Doc.Concat(parts);
    }

    private static Doc FormatAtTimeZone(BqFormatContext ctx, GoogleSqlAtTimeZoneClause tz, ExprContext ectx) =>
        Doc.Concat(
            BqLayoutHelpers.EmitToken(ctx, tz.AtKeyword, BqTokenRules.FormatKeyword(ctx, tz.AtKeyword)),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, tz.TimeKeyword, BqTokenRules.FormatKeyword(ctx, tz.TimeKeyword)),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, tz.ZoneKeyword, BqTokenRules.FormatKeyword(ctx, tz.ZoneKeyword)),
            Doc.Text(" "),
            FormatExpression(ctx, tz.TimeZoneExpression, ectx));

    private static Doc FormatExtract(BqFormatContext ctx, GoogleSqlExtractExpression ext, ExprContext ectx)
    {
        var innerCtx = ectx with { IsUnaliasedSelectOutput = false };
        var parts = new List<Doc>(12)
        {
            BqLayoutHelpers.EmitToken(ctx, ext.ExtractKeyword, BqTokenRules.FormatFunctionLikeKeyword(ctx, ext.ExtractKeyword)),
            Doc.Text(BqLayoutHelpers.FnParenSpace(ctx, ext.ExtractKeyword, ext.OpenParen)),
            BqLayoutHelpers.EmitToken(ctx, ext.OpenParen, "("),
            BqLayoutHelpers.EmitToken(ctx, ext.DatePart, BqTokenRules.FormatKeyword(ctx, ext.DatePart))
        };
        if (ext.OpenPartParen is not null && ext.PartArgument is not null && ext.ClosePartParen is not null)
        {
            parts.Add(BqLayoutHelpers.EmitToken(ctx, ext.OpenPartParen, "("));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, ext.PartArgument, BqTokenRules.FormatKeyword(ctx, ext.PartArgument)));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, ext.ClosePartParen, ")"));
        }
        parts.Add(Doc.Text(" "));
        parts.Add(BqLayoutHelpers.EmitToken(ctx, ext.FromKeyword, BqTokenRules.FormatKeyword(ctx, ext.FromKeyword)));
        parts.Add(Doc.Text(" "));
        parts.Add(FormatExpression(ctx, ext.Expression, innerCtx));
        if (ext.AtTimeZone is { } tz)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(FormatAtTimeZone(ctx, tz, innerCtx));
        }
        parts.Add(BqLayoutHelpers.EmitToken(ctx, ext.CloseParen, ")"));
        return Doc.Concat(parts);
    }

    private static Doc FormatSubstring(BqFormatContext ctx, GoogleSqlSubstringExpression sub, ExprContext ectx)
    {
        var innerCtx = ectx with { IsUnaliasedSelectOutput = false };
        var parts = new List<Doc>(12)
        {
            BqLayoutHelpers.EmitToken(ctx, sub.SubstringKeyword, BqTokenRules.FormatFunctionLikeKeyword(ctx, sub.SubstringKeyword)),
            Doc.Text(BqLayoutHelpers.FnParenSpace(ctx, sub.SubstringKeyword, sub.OpenParen)),
            BqLayoutHelpers.EmitToken(ctx, sub.OpenParen, "("),
            FormatExpression(ctx, sub.Source, innerCtx),
            Doc.Text(" "),
            BqLayoutHelpers.EmitToken(ctx, sub.FromKeyword, BqTokenRules.FormatKeyword(ctx, sub.FromKeyword)),
            Doc.Text(" "),
            FormatExpression(ctx, sub.StartExpression, innerCtx)
        };
        if (sub.ForKeyword is not null && sub.LengthExpression is not null)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, sub.ForKeyword, BqTokenRules.FormatKeyword(ctx, sub.ForKeyword)));
            parts.Add(Doc.Text(" "));
            parts.Add(FormatExpression(ctx, sub.LengthExpression, innerCtx));
        }
        parts.Add(BqLayoutHelpers.EmitToken(ctx, sub.CloseParen, ")"));
        return Doc.Concat(parts);
    }

    private static Doc FormatExists(BqFormatContext ctx, GoogleSqlExistsExpression ex) =>
        Doc.Concat(
            BqLayoutHelpers.EmitToken(ctx, ex.ExistsKeyword, BqTokenRules.FormatFunctionLikeKeyword(ctx, ex.ExistsKeyword)),
            Doc.Text(BqLayoutHelpers.KwParenSpace(ctx, ex.ExistsKeyword, ex.OpenParen)),
            FormatParenthesizedSubquery(ctx, ex.OpenParen, ex.Query, ex.CloseParen, prevTok: ex.ExistsKeyword));

    private static Doc FormatFunctionCall(BqFormatContext ctx, GoogleSqlFunctionCallExpression fn, ExprContext ectx)
    {
        var innerCtx = ectx with { IsUnaliasedSelectOutput = false };
        var parts = new List<Doc>(16);

        // Callable name (`SAFE.PARSE_DATE`, `NET.HOST`, `DATE`, `COALESCE`, `my_ds.my_udf`)
        parts.Add(FormatCallableName(ctx, fn.Name));

        var lastNameTok = fn.Name.Segments[^1].Tokens[^1];
        parts.Add(Doc.Text(BqLayoutHelpers.FnParenSpace(ctx, lastNameTok, fn.OpenParen)));
        parts.Add(BqLayoutHelpers.EmitToken(ctx, fn.OpenParen, "("));

        if (fn.DistinctKeyword is not null)
        {
            parts.Add(BqLayoutHelpers.EmitToken(ctx, fn.DistinctKeyword, BqTokenRules.FormatKeyword(ctx, fn.DistinctKeyword)));
            if (fn.Arguments.Count > 0) parts.Add(Doc.Text(" "));
        }

        var argsBroke = false;
        var innerParts = new List<Doc>(8);
        if (fn.Arguments.Count > 0)
        {
            var argSpecs = new List<BqLayoutHelpers.ListItemSpec>(fn.Arguments.Count);
            for (var argIdx = 0; argIdx < fn.Arguments.Count; argIdx++)
            {
                var arg = fn.Arguments[argIdx];
                var argCtx = BqRewriteRules.IsNonColumnFunctionArgument(fn, argIdx)
                    ? innerCtx with { AllowQualifyBareColumns = false }
                    : innerCtx;
                argSpecs.Add(new BqLayoutHelpers.ListItemSpec(
                    FormatArgument(ctx, arg, argCtx),
                    BqLayoutHelpers.FirstToken(arg),
                    BqLayoutHelpers.LastToken(arg.Alias is not null ? (GoogleSqlNode)arg.Alias : arg.Expression),
                    arg.TrailingComma));
            }
            var argList = BqLayoutHelpers.FormatDelimitedList(
                ctx,
                argSpecs,
                layoutMode: "inlineIfFits",
                breakOverN: 4,
                commaContext: "fnArgs",
                openContainerToken: fn.OpenParen,
                allowAddTrailingComma: false,
                estimatedPrefixWidth: 20);
            argsBroke = argList.HasForcedBreak;
            innerParts.Add(argList);
        }

        // L1: Build optional in-call clause docs BEFORE choosing separator/enclosing break so any forced break
        // (e.g. `ARRAY_AGG(a ORDER BY b -- note\nLIMIT 10)`) breaks cleanly and never displaces `-- note` past `LIMIT 10)`!
        var clauseDocs = new List<Doc>(4);

        if (fn.NullsHandlingKeyword is not null && fn.NullsKeyword is not null)
        {
            clauseDocs.Add(Doc.Concat(
                BqLayoutHelpers.EmitToken(ctx, fn.NullsHandlingKeyword, BqTokenRules.FormatKeyword(ctx, fn.NullsHandlingKeyword)),
                Doc.Text(" "),
                BqLayoutHelpers.EmitToken(ctx, fn.NullsKeyword, BqTokenRules.FormatKeyword(ctx, fn.NullsKeyword))));
        }

        if (fn.HavingExtreme is { } he)
        {
            clauseDocs.Add(Doc.Concat(
                BqLayoutHelpers.EmitToken(ctx, he.HavingKeyword, BqTokenRules.FormatKeyword(ctx, he.HavingKeyword)),
                Doc.Text(" "),
                BqLayoutHelpers.EmitToken(ctx, he.ExtremeKeyword, BqTokenRules.FormatKeyword(ctx, he.ExtremeKeyword)),
                Doc.Text(" "),
                FormatExpression(ctx, he.Expression, innerCtx)));
        }

        if (fn.InCallOrderBy is { } ord)
        {
            clauseDocs.Add(BqQueryFormatter.FormatOrderByInline(ctx, ord, innerCtx));
        }

        if (fn.InCallLimit is { } lim)
        {
            clauseDocs.Add(BqQueryFormatter.FormatLimitInline(ctx, lim, innerCtx));
        }

        var anyInnerForced = argsBroke || clauseDocs.Any(d => d.HasForcedBreak);
        var sep = anyInnerForced ? Doc.HardLine : Doc.Text(" ");
        foreach (var cd in clauseDocs)
        {
            if (innerParts.Count > 0) innerParts.Add(sep);
            innerParts.Add(cd);
        }

        if (anyInnerForced)
        {
            parts.Add(Doc.Indent(Doc.Concat(Doc.HardLine, Doc.Concat(innerParts))));
            parts.Add(Doc.HardLine);
        }
        else if (innerParts.Count > 0)
        {
            parts.Add(Doc.Concat(innerParts));
        }

        parts.Add(BqLayoutHelpers.EmitToken(ctx, fn.CloseParen, ")"));

        if (fn.OverClause is { } over)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(FormatOverClause(ctx, over, innerCtx));
        }

        return Doc.Concat(parts);
    }

    public static Doc FormatCallableName(BqFormatContext ctx, GoogleSqlNameNode name)
    {
        var isBuiltIn = BqTokenRules.IsBuiltInCallableName(ctx, name);
        var parts = new List<Doc>(name.Segments.Count * 2);
        for (var i = 0; i < name.Segments.Count; i++)
        {
            if (i > 0) parts.Add(BqLayoutHelpers.EmitToken(ctx, name.Dots[i - 1], "."));
            var seg = name.Segments[i];
            foreach (var tok in seg.Tokens)
            {
                var formatted = tok.Role switch
                {
                    GoogleSqlTokenRole.FunctionLikeKeyword when name.Segments.Count == 1 => BqTokenRules.FormatFunctionLikeKeyword(ctx, tok),
                    GoogleSqlTokenRole.FunctionName when isBuiltIn => BqTokenRules.FormatBuiltInFunctionToken(ctx, tok),
                    GoogleSqlTokenRole.FunctionPrefix when isBuiltIn => BqTokenRules.FormatBuiltInFunctionToken(ctx, tok),
                    _ => tok.Text
                };
                parts.Add(BqLayoutHelpers.EmitToken(ctx, tok, formatted));
            }
        }
        return Doc.Concat(parts);
    }

    public static Doc FormatArgument(BqFormatContext ctx, GoogleSqlArgumentNode arg, ExprContext ectx)
    {
        var parts = new List<Doc>(6);
        if (arg.Name is not null && arg.ArrowToken is not null)
        {
            parts.Add(BqLayoutHelpers.EmitToken(ctx, arg.Name, BqTokenRules.FormatIdentifierToken(ctx, arg.Name, allowIdentCase: false)));
            var (before, after) = OperatorPadding(ctx, "assignment", arg.Name, arg.ArrowToken, arg.ArrowToken, BqLayoutHelpers.FirstToken(arg.Expression));
            parts.Add(Doc.Text(before));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, arg.ArrowToken, "=>"));
            parts.Add(Doc.Text(after));
        }
        parts.Add(FormatExpression(ctx, arg.Expression, ectx));
        if (arg.Alias is { } al)
        {
            parts.Add(Doc.Text(" "));
            if (al.AsKeyword is not null)
            {
                parts.Add(BqLayoutHelpers.EmitToken(ctx, al.AsKeyword, BqTokenRules.FormatKeyword(ctx, al.AsKeyword)));
                parts.Add(Doc.Text(" "));
            }
            parts.Add(BqLayoutHelpers.EmitToken(ctx, al.Alias, BqTokenRules.FormatIdentifierToken(ctx, al.Alias, allowIdentCase: false)));
        }
        return Doc.Concat(parts);
    }

    public static Doc FormatOverClause(BqFormatContext ctx, GoogleSqlOverClause over, ExprContext ectx)
    {
        var overDoc = BqLayoutHelpers.EmitToken(ctx, over.OverKeyword, BqTokenRules.FormatKeyword(ctx, over.OverKeyword));
        if (over.WindowName is not null)
        {
            return Doc.Concat(
                overDoc,
                Doc.Text(" "),
                BqLayoutHelpers.EmitToken(ctx, over.WindowName, BqTokenRules.FormatIdentifierToken(ctx, over.WindowName, allowIdentCase: false)));
        }
        var spec = over.Specification!;
        var spaceBeforeParen = BqLayoutHelpers.KwParenSpace(ctx, over.OverKeyword, spec.OpenParen);
        return Doc.Concat(overDoc, Doc.Text(spaceBeforeParen), FormatWindowSpec(ctx, spec, ectx));
    }

    public static Doc FormatWindowSpec(BqFormatContext ctx, GoogleSqlWindowSpec spec, ExprContext ectx)
    {
        var openDoc = BqLayoutHelpers.EmitToken(ctx, spec.OpenParen, "(");
        // The `)` and its comments are emitted once and shared by every layout below: emitting a comment declares its
        // normalization edit, so a second emission would declare it twice and fail verification.
        var closeLead = BqLayoutHelpers.EmitLeadingComments(ctx, spec.CloseParen);
        var closeTrail = BqLayoutHelpers.EmitTrailingComments(ctx, spec.CloseParen);
        var closeDoc = Doc.Concat(closeLead, Doc.Text(")"), closeTrail);

        var clauses = new List<(Doc Doc, GoogleSqlToken? First, GoogleSqlToken? Last)>(4);
        if (spec.BaseWindowName is not null)
        {
            clauses.Add((
                BqLayoutHelpers.EmitToken(ctx, spec.BaseWindowName, BqTokenRules.FormatIdentifierToken(ctx, spec.BaseWindowName, allowIdentCase: false)),
                spec.BaseWindowName,
                spec.BaseWindowName));
        }
        if (spec.PartitionBy is { } pb)
        {
            var pbParts = new List<Doc>(pb.Expressions.Count * 2 + 4)
            {
                BqLayoutHelpers.EmitToken(ctx, pb.PartitionKeyword, BqTokenRules.FormatKeyword(ctx, pb.PartitionKeyword)),
                Doc.Text(" "),
                BqLayoutHelpers.EmitToken(ctx, pb.ByKeyword, BqTokenRules.FormatKeyword(ctx, pb.ByKeyword)),
                Doc.Text(" ")
            };
            for (var i = 0; i < pb.Expressions.Count; i++)
            {
                pbParts.Add(FormatExpression(ctx, pb.Expressions[i].Expression, ectx));
                if (i < pb.Expressions.Count - 1)
                    pbParts.Add(BqLayoutHelpers.EmitInlineComma(ctx, pb.Expressions[i].TrailingComma, BqLayoutHelpers.FirstToken(pb.Expressions[i + 1].Expression)));
                else if (pb.Expressions[i].TrailingComma is not null)
                    pbParts.Add(BqLayoutHelpers.EmitFinalTrailingComma(ctx, pb.Expressions[i].TrailingComma, isMultiLine: false, "trailing", allowAdd: false));
            }
            clauses.Add((Doc.Concat(pbParts), pb.PartitionKeyword, BqLayoutHelpers.LastToken(pb)));
        }
        if (spec.OrderBy is { } ord)
        {
            clauses.Add((BqQueryFormatter.FormatOrderByInline(ctx, ord, ectx), ord.OrderKeyword, BqLayoutHelpers.LastToken(ord)));
        }
        if (spec.Frame is { } fr)
        {
            clauses.Add((FormatWindowFrame(ctx, fr, ectx), fr.UnitKeyword, BqLayoutHelpers.LastToken(fr)));
        }

        if (clauses.Count == 0) return Doc.Concat(openDoc, closeDoc);

        var anyForced = clauses.Any(c => c.Doc.HasForcedBreak);
        var sourceBroken = clauses[0].First is { } cf && BqLayoutHelpers.HasNewlineBetween(spec.OpenParen, cf);
        if (!sourceBroken)
        {
            for (var i = 0; i < clauses.Count - 1; i++)
            {
                if (clauses[i].Last is { } a && clauses[i + 1].First is { } b && BqLayoutHelpers.HasNewlineBetween(a, b))
                {
                    sourceBroken = true;
                    break;
                }
            }
        }

        var mode = ctx.Options.WindowLayout;
        if (mode == "preserve")
        {
            if (!sourceBroken && !anyForced)
                return Doc.Concat(openDoc, JoinWithSpace(clauses), closeDoc);
            return BuildBrokenWindow(openDoc, clauses, closeDoc);
        }

        var forceBreak = anyForced || mode switch
        {
            "alwaysBreak" => true,
            "breakOverN" => clauses.Count > 1,
            "respectFirstBreak" => sourceBroken,
            _ => false
        };

        if (forceBreak) return BuildBrokenWindow(openDoc, clauses, closeDoc);
        if (mode == "inline") return Doc.Concat(openDoc, JoinWithSpace(clauses), closeDoc);

        // inlineIfFits via Doc.Group with clause-relative indent
        var groupBody = new List<Doc>(clauses.Count * 2 + 2) { Doc.SoftLine };
        for (var i = 0; i < clauses.Count; i++)
        {
            if (i > 0) groupBody.Add(Doc.Line);
            groupBody.Add(clauses[i].Doc);
        }
        // A comment after the `)` stays outside the group, as in BqQueryFormatter.OperatorParens: the next pass may read it
        // after a `,` or `;` that moved before it, so it must not break the parentheses on one pass only.
        return Doc.Concat(
            Doc.Group(Doc.Concat(
                openDoc,
                Doc.Indent(Doc.Concat(groupBody)),
                Doc.SoftLine,
                closeLead,
                Doc.Text(")"))),
            closeTrail);
    }

    private static Doc JoinWithSpace(List<(Doc Doc, GoogleSqlToken? First, GoogleSqlToken? Last)> clauses)
    {
        var parts = new List<Doc>(clauses.Count * 2);
        for (var i = 0; i < clauses.Count; i++)
        {
            if (i > 0) parts.Add(Doc.Text(" "));
            parts.Add(clauses[i].Doc);
        }
        return Doc.Concat(parts);
    }

    private static Doc BuildBrokenWindow(Doc openDoc, List<(Doc Doc, GoogleSqlToken? First, GoogleSqlToken? Last)> clauses, Doc closeDoc)
    {
        var inner = new List<Doc>(clauses.Count * 2);
        for (var i = 0; i < clauses.Count; i++)
        {
            inner.Add(Doc.HardLine);
            inner.Add(clauses[i].Doc);
        }
        return Doc.Concat(openDoc, Doc.Indent(Doc.Concat(inner)), Doc.HardLine, closeDoc);
    }

    private static Doc FormatWindowFrame(BqFormatContext ctx, GoogleSqlWindowFrameClause fr, ExprContext ectx)
    {
        var parts = new List<Doc>(10)
        {
            BqLayoutHelpers.EmitToken(ctx, fr.UnitKeyword, BqTokenRules.FormatKeyword(ctx, fr.UnitKeyword))
        };
        if (fr.BetweenKeyword is not null)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, fr.BetweenKeyword, BqTokenRules.FormatKeyword(ctx, fr.BetweenKeyword)));
        }
        parts.Add(Doc.Text(" "));
        parts.Add(FormatWindowFrameBound(ctx, fr.StartBound, ectx));
        if (fr.AndKeyword is not null && fr.EndBound is not null)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, fr.AndKeyword, BqTokenRules.FormatKeyword(ctx, fr.AndKeyword)));
            parts.Add(Doc.Text(" "));
            parts.Add(FormatWindowFrameBound(ctx, fr.EndBound, ectx));
        }
        return Doc.Concat(parts);
    }

    private static Doc FormatWindowFrameBound(BqFormatContext ctx, GoogleSqlWindowFrameBound bound, ExprContext ectx)
    {
        var parts = new List<Doc>(4);
        if (bound.OffsetExpression is not null)
        {
            parts.Add(FormatExpression(ctx, bound.OffsetExpression, ectx));
            parts.Add(Doc.Text(" "));
        }
        for (var i = 0; i < bound.Keywords.Count; i++)
        {
            if (i > 0) parts.Add(Doc.Text(" "));
            parts.Add(BqLayoutHelpers.EmitToken(ctx, bound.Keywords[i], BqTokenRules.FormatKeyword(ctx, bound.Keywords[i])));
        }
        return Doc.Concat(parts);
    }

    private static Doc FormatStructConstructor(BqFormatContext ctx, GoogleSqlStructConstructorExpression st, ExprContext ectx)
    {
        var innerCtx = ectx with { IsUnaliasedSelectOutput = false, SuppressIdentCase = true };
        var headParts = new List<Doc>(3);
        if (st.StructKeyword is not null)
            headParts.Add(BqLayoutHelpers.EmitToken(ctx, st.StructKeyword, BqTokenRules.FormatTypeName(ctx, st.StructKeyword)));
        if (st.ExplicitType is not null)
            headParts.Add(FormatStructType(ctx, st.ExplicitType));
        headParts.Add(BqLayoutHelpers.EmitToken(ctx, st.OpenParen, "("));
        var head = Doc.Concat(headParts);
        var close = BqLayoutHelpers.EmitToken(ctx, st.CloseParen, ")");

        if (st.Fields.Count == 0) return Doc.Concat(head, close);

        var items = new List<BqLayoutHelpers.ListItemSpec>(st.Fields.Count);
        foreach (var f in st.Fields)
        {
            items.Add(new BqLayoutHelpers.ListItemSpec(
                FormatArgument(ctx, f, innerCtx),
                BqLayoutHelpers.FirstToken(f),
                BqLayoutHelpers.LastToken(f.Alias is not null ? (GoogleSqlNode)f.Alias : f.Expression),
                f.TrailingComma));
        }

        var listDoc = BqLayoutHelpers.FormatDelimitedList(
            ctx,
            items,
            ctx.Options.BqStructLayout,
            breakOverN: 3,
            commaContext: "struct",
            openContainerToken: st.OpenParen,
            allowAddTrailingComma: false,
            estimatedPrefixWidth: 10);

        if (listDoc.HasForcedBreak
            || ctx.Options.BqStructLayout == "alwaysBreak"
            || (items.Count == 1 && BqLayoutHelpers.IsSingleItemContainerBroken(st.OpenParen, items[0].FirstToken, ctx.Options.BqStructLayout)))
            return Doc.Concat(head, Doc.Indent(Doc.Concat(Doc.HardLine, listDoc)), Doc.HardLine, close);
        return Doc.Concat(head, listDoc, close);
    }

    private static Doc FormatArrayConstructor(BqFormatContext ctx, GoogleSqlArrayConstructorExpression arr, ExprContext ectx)
    {
        var innerCtx = ectx with { IsUnaliasedSelectOutput = false };
        var headParts = new List<Doc>(3);
        if (arr.ArrayKeyword is not null)
            headParts.Add(BqLayoutHelpers.EmitToken(ctx, arr.ArrayKeyword, BqTokenRules.FormatTypeName(ctx, arr.ArrayKeyword)));
        if (arr.ExplicitType is not null)
            headParts.Add(FormatArrayType(ctx, arr.ExplicitType));
        headParts.Add(BqLayoutHelpers.EmitToken(ctx, arr.OpenBracket, "["));
        var head = Doc.Concat(headParts);
        var close = BqLayoutHelpers.EmitToken(ctx, arr.CloseBracket, "]");

        if (arr.Elements.Count == 0) return Doc.Concat(head, close);

        var items = new List<BqLayoutHelpers.ListItemSpec>(arr.Elements.Count);
        foreach (var el in arr.Elements)
        {
            items.Add(new BqLayoutHelpers.ListItemSpec(
                FormatExpression(ctx, el.Expression, innerCtx),
                BqLayoutHelpers.FirstToken(el.Expression),
                BqLayoutHelpers.LastToken(el.Expression),
                el.TrailingComma));
        }

        var listDoc = BqLayoutHelpers.FormatDelimitedList(
            ctx,
            items,
            ctx.Options.BqStructLayout,
            breakOverN: 4,
            commaContext: "struct",
            openContainerToken: arr.OpenBracket,
            allowAddTrailingComma: false,
            estimatedPrefixWidth: 8);

        if (listDoc.HasForcedBreak
            || ctx.Options.BqStructLayout == "alwaysBreak"
            || (items.Count == 1 && BqLayoutHelpers.IsSingleItemContainerBroken(arr.OpenBracket, items[0].FirstToken, ctx.Options.BqStructLayout)))
            return Doc.Concat(head, Doc.Indent(Doc.Concat(Doc.HardLine, listDoc)), Doc.HardLine, close);
        return Doc.Concat(head, listDoc, close);
    }

    private static Doc FormatArraySubquery(BqFormatContext ctx, GoogleSqlArraySubqueryExpression arrSub) =>
        Doc.Concat(
            BqLayoutHelpers.EmitToken(ctx, arrSub.ArrayKeyword, BqTokenRules.FormatTypeName(ctx, arrSub.ArrayKeyword)),
            FormatParenthesizedSubquery(ctx, arrSub.OpenParen, arrSub.Query, arrSub.CloseParen, prevTok: arrSub.ArrayKeyword));

    private static Doc FormatParenthesized(BqFormatContext ctx, GoogleSqlParenthesizedExpression paren, ExprContext ectx)
    {
        var innerCtx = ectx with { IsUnaliasedSelectOutput = false };
        var (openPad, closePad) = BqLayoutHelpers.GroupingParenPadding(
            ctx,
            paren.OpenParen,
            BqLayoutHelpers.FirstToken(paren.Inner),
            BqLayoutHelpers.LastToken(paren.Inner),
            paren.CloseParen);

        // Parenthesized OR group layout (`parenOrLayout`)
        Doc innerDoc;
        if (paren.Inner is GoogleSqlBinaryExpression { Operators: [var op] } && op.IsKeyword("OR"))
        {
            innerDoc = FormatBooleanChain(ctx, paren.Inner, innerCtx, ctx.Options.ParenOrLayout, forceLeadingBool: false, isInsideParens: true);
        }
        else
        {
            innerDoc = FormatExpression(ctx, paren.Inner, innerCtx);
        }

        if (innerDoc.HasForcedBreak)
        {
            return Doc.Concat(
                BqLayoutHelpers.EmitToken(ctx, paren.OpenParen, "("),
                Doc.Indent(Doc.Concat(Doc.HardLine, innerDoc)),
                Doc.HardLine,
                BqLayoutHelpers.EmitToken(ctx, paren.CloseParen, ")"));
        }

        return Doc.Concat(
            BqLayoutHelpers.EmitToken(ctx, paren.OpenParen, "("),
            Doc.Text(openPad),
            innerDoc,
            Doc.Text(closePad),
            BqLayoutHelpers.EmitToken(ctx, paren.CloseParen, ")"));
    }

    private static Doc FormatSubqueryExpr(BqFormatContext ctx, GoogleSqlSubqueryExpression subq) =>
        FormatParenthesizedSubquery(ctx, subq.OpenParen, subq.Query, subq.CloseParen);

    public static Doc FormatParenthesizedSubquery(
        BqFormatContext ctx,
        GoogleSqlToken openParen,
        GoogleSqlQueryExpression query,
        GoogleSqlToken closeParen,
        GoogleSqlToken? prevTok = null)
    {
        var inner = BqQueryFormatter.FormatQuery(ctx, query, isCteOrSubquery: true);
        var style = ctx.Options.SubqueryParenStyle;
        var openDoc = BqLayoutHelpers.EmitToken(ctx, openParen, "(");
        var closeDoc = BqLayoutHelpers.EmitToken(ctx, closeParen, ")");

        // H3: `subqueryParenStyle: 'preserve'` checks whether '(' itself started on a new line BEFORE '(', not after '('!
        var sourceNewLine = prevTok is not null
            ? BqLayoutHelpers.HasNewlineBetween(prevTok, openParen)
            : BqLayoutHelpers.HasNewline(openParen.LeadingTrivia);
        var useNewLine = style == "newLine" || (style == "preserve" && sourceNewLine);

        if (!inner.HasForcedBreak && !useNewLine && BqLayoutHelpers.TryRenderDocFlat(inner, out var flat) && flat.Length <= 60)
        {
            return Doc.Concat(openDoc, inner, closeDoc);
        }

        var body = ctx.Options.IndentBlocks
            ? Doc.Indent(Doc.Concat(Doc.HardLine, inner))
            : Doc.Concat(Doc.HardLine, inner);

        if (useNewLine)
            return Doc.Concat(Doc.HardLine, openDoc, body, Doc.HardLine, closeDoc);

        return Doc.Concat(openDoc, body, Doc.HardLine, closeDoc);
    }

    // ── Boolean Predicates (WHERE / HAVING / QUALIFY / ON) ──

    public sealed record BoolSegment(
        GoogleSqlToken? LeadingOp,       // null for first operand; AND / OR token for subsequent
        string? InsertedOpText,          // non-null when anchor inserts AND
        Doc OperandDoc,
        GoogleSqlToken? FirstToken,
        GoogleSqlToken? LastToken,
        Doc? EqLhsDoc = null,
        Doc? EqRhsDoc = null);

    /// <summary>
    /// Formats a boolean predicate chain (<c>WHERE</c>, <c>HAVING</c>, <c>QUALIFY</c>, <c>ON</c>, or parenthesized <c>OR</c>)
    /// honoring <c>boolPos</c>, <c>andBreakPolicy</c>, <c>orBreakPolicy</c>, <c>indentBool</c>, and <c>shortWhereInline</c>.
    /// </summary>
    public static List<BoolSegment> FlattenBooleanSegments(
        BqFormatContext ctx,
        GoogleSqlExpressionNode predicate,
        ExprContext ectx,
        BqRewriteRules.AnchorPlan? anchor = null,
        bool captureEqSides = false)
    {
        var segments = new List<BoolSegment>();

        if (anchor is { PrependAnchorText: not null })
        {
            segments.Add(new BoolSegment(null, null, Doc.Text(anchor.PrependAnchorText), null, null));
            var insertedAnd = BqTokenRules.FormatInsertedKeyword(ctx, "AND");
            if (anchor.WrapPredicateInParens)
            {
                var innerDoc = FormatBooleanChain(ctx, anchor.EffectivePredicate, ectx, ctx.Options.ParenOrLayout, forceLeadingBool: false, isInsideParens: true);
                var pad = ctx.Options.ParenSpace == "inside" ? " " : "";
                var wrapped = innerDoc.HasForcedBreak
                    ? Doc.Concat(Doc.Text("("), Doc.Indent(Doc.Concat(Doc.HardLine, innerDoc)), Doc.HardLine, Doc.Text(")"))
                    : Doc.Concat(Doc.Text("(" + pad), innerDoc, Doc.Text(pad + ")"));
                segments.Add(new BoolSegment(null, insertedAnd, wrapped, BqLayoutHelpers.FirstToken(anchor.EffectivePredicate), BqLayoutHelpers.LastToken(anchor.EffectivePredicate)));
                return segments;
            }
            var tail = new List<BoolSegment>();
            CollectFlatAndOr(ctx, anchor.EffectivePredicate, ectx, tail, captureEqSides);
            for (var i = 0; i < tail.Count; i++)
            {
                var seg = tail[i];
                if (i == 0)
                    segments.Add(seg with { InsertedOpText = insertedAnd });
                else
                    segments.Add(seg);
            }
            return segments;
        }

        CollectFlatAndOr(ctx, predicate, ectx, segments, captureEqSides, isAnchoredClause: anchor is { ForceLeadingBool: true });
        return segments;
    }

    private static void CollectFlatAndOr(
        BqFormatContext ctx,
        GoogleSqlExpressionNode expr,
        ExprContext ectx,
        List<BoolSegment> output,
        bool captureEqSides,
        bool isAnchoredClause = false)
    {
        // Only flatten homogeneous top-level chain (all AND or all OR) to preserve precedence cleanly!
        if (expr is GoogleSqlBinaryExpression { Operators: [var topOp] } && (topOp.IsKeyword("AND") || topOp.IsKeyword("OR")))
        {
            var kind = topOp.Text.ToUpperInvariant();
            var items = new List<(GoogleSqlToken? Op, GoogleSqlExpressionNode Node)>();
            CollectHomogeneous(expr, kind, items);
            for (var i = 0; i < items.Count; i++)
            {
                var (op, node) = items[i];
                output.Add(BuildBoolSegment(ctx, op, node, ectx, captureEqSides, isFirstAnchorSegment: isAnchoredClause && i == 0));
            }
            return;
        }

        output.Add(BuildBoolSegment(ctx, null, expr, ectx, captureEqSides, isFirstAnchorSegment: isAnchoredClause));
    }

    private static BoolSegment BuildBoolSegment(
        BqFormatContext ctx,
        GoogleSqlToken? op,
        GoogleSqlExpressionNode node,
        ExprContext ectx,
        bool captureEqSides,
        bool isFirstAnchorSegment = false)
    {
        var innerCtx = ectx with { IsUnaliasedSelectOutput = false };

        // H2: When segment 0 of an anchored clause is `1=1` / `1 = 1`, format its `=` strictly per `anchorSpacing`
        // so Pass 1 and Pass 2 agree regardless of `opSpacingComparison`!
        if (isFirstAnchorSegment
            && node is GoogleSqlBinaryExpression { Operators: [var anchorEq] } anchorBin
            && anchorEq.Kind == GoogleSqlTokenKind.Equal
            && BqRewriteRules.IsAnchorExpression(node, out _))
        {
            var pad = ctx.Options.AnchorSpacing == "compact" ? "" : " ";
            var lDoc = FormatExpression(ctx, anchorBin.Left, innerCtx);
            var rDoc = FormatExpression(ctx, anchorBin.Right, innerCtx);
            var eqDoc = BqLayoutHelpers.EmitToken(ctx, anchorEq, "=");
            return new BoolSegment(
                op,
                null,
                Doc.Concat(lDoc, Doc.Text(pad), eqDoc, Doc.Text(pad), rDoc),
                BqLayoutHelpers.FirstToken(node),
                BqLayoutHelpers.LastToken(node));
        }

        // C8: For `alignOnEquals`, build LHS & RHS docs directly from the AST `=` binary expression ONCE (zero string splitting, zero duplicate edits!).
        if (captureEqSides
            && node is GoogleSqlBinaryExpression { Operators: [var eqOp] } eqBin
            && eqOp.Kind == GoogleSqlTokenKind.Equal
            && !BqLayoutHelpers.HasAnyComment(eqOp))
        {
            var lhsDoc = FormatExpression(ctx, eqBin.Left, innerCtx);
            var rhsDoc = FormatExpression(ctx, eqBin.Right, innerCtx);
            var (before, after) = OperatorPadding(ctx, "comparison", BqLayoutHelpers.LastToken(eqBin.Left), eqOp, eqOp, BqLayoutHelpers.FirstToken(eqBin.Right));
            var fullDoc = Doc.Concat(lhsDoc, Doc.Text(before), Doc.Text("="), Doc.Text(after), rhsDoc);
            return new BoolSegment(
                op,
                null,
                fullDoc,
                BqLayoutHelpers.FirstToken(node),
                BqLayoutHelpers.LastToken(node),
                EqLhsDoc: lhsDoc,
                EqRhsDoc: rhsDoc);
        }

        return new BoolSegment(
            op,
            null,
            FormatExpression(ctx, node, innerCtx),
            BqLayoutHelpers.FirstToken(node),
            BqLayoutHelpers.LastToken(node));
    }

    private static void CollectHomogeneous(
        GoogleSqlExpressionNode expr,
        string opKind,
        List<(GoogleSqlToken? Op, GoogleSqlExpressionNode Node)> output)
    {
        // C4: Iterative left-spine flattening (safe for 5,000+ AND/OR terms!)
        var reversed = new List<(GoogleSqlToken? Op, GoogleSqlExpressionNode Node)>();
        var cur = expr;
        while (cur is GoogleSqlBinaryExpression { Operators: [var op] } bin && op.IsKeyword(opKind))
        {
            reversed.Add((op, bin.Right));
            cur = bin.Left;
        }
        output.Add((null, cur));
        for (var i = reversed.Count - 1; i >= 0; i--)
            output.Add(reversed[i]);
    }

    public static Doc FormatBooleanChain(
        BqFormatContext ctx,
        GoogleSqlExpressionNode predicate,
        ExprContext ectx,
        string? layoutOverride = null,
        bool forceLeadingBool = false,
        bool isInsideParens = false,
        BqRewriteRules.AnchorPlan? anchor = null,
        bool alignOnEquals = false,
        string? alignedFirstPrefix = null)
    {
        var segments = FlattenBooleanSegments(ctx, predicate, ectx, anchor, captureEqSides: alignOnEquals);
        if (segments.Count == 1)
            return alignedFirstPrefix is not null ? Doc.Concat(Doc.Text(alignedFirstPrefix), segments[0].OperandDoc) : segments[0].OperandDoc;

        var isOr = segments.Count > 1 && segments[1].LeadingOp is { } op1 && op1.IsKeyword("OR");
        var policy = layoutOverride ?? (isOr ? ctx.Options.OrBreakPolicy : ctx.Options.AndBreakPolicy);
        var boolPos = forceLeadingBool ? "before" : ctx.Options.BoolPos;

        var anyForced = false;
        for (var i = 0; i < segments.Count; i++)
        {
            var s = segments[i];
            var isLastOpen = !isInsideParens && i == segments.Count - 1;
            var opForced = isLastOpen
                ? BqLayoutHelpers.HasInternalForcedBreak(s.OperandDoc, ctx)
                : s.OperandDoc.HasForcedBreak;
            if (opForced || (s.LeadingOp is not null && BqLayoutHelpers.HasAnyComment(s.LeadingOp)))
            {
                anyForced = true;
                break;
            }
        }
        var sourceBroken = false;
        for (var i = 1; i < segments.Count; i++)
        {
            if (BqLayoutHelpers.HasNewlineBetweenWithSeparator(segments[i - 1].LastToken, segments[i].LeadingOp, segments[i].FirstToken))
            {
                sourceBroken = true;
                break;
            }
        }

        // H4: Check `anchor is { ForceLeadingBool: true }` as well as `PrependAnchorText` so anchored clauses stay multi-line on pass 2!
        var isAnchored = anchor is { PrependAnchorText: not null } or { ForceLeadingBool: true };
        var shouldBreak = anyForced || isAnchored || policy switch
        {
            "alwaysBreak" => true,
            "preserve" => sourceBroken,
            "respectFirstBreak" => sourceBroken,
            "breakOverN" => segments.Count > 2,
            "inline" => false,
            _ => !FitsSegmentsInline(ctx, segments, allowTrailingSuffix: !isInsideParens)
        };

        if (!shouldBreak)
        {
            var inline = new List<Doc>(segments.Count * 3 + 1);
            if (alignedFirstPrefix is not null) inline.Add(Doc.Text(alignedFirstPrefix));
            for (var i = 0; i < segments.Count; i++)
            {
                var s = segments[i];
                if (i > 0)
                {
                    inline.Add(Doc.Text(" "));
                    inline.Add(EmitBoolOp(ctx, s));
                    inline.Add(Doc.Text(" "));
                }
                inline.Add(s.OperandDoc);
            }
            return Doc.Concat(inline);
        }

        // Optional `alignOnEquals` when all segments are AST `lhs = rhs` comparisons with no comments on operators (C8)
        if (alignOnEquals && TryBuildAlignedOnEquals(ctx, segments, boolPos, alignedFirstPrefix, out var alignedOn))
            return alignedOn;

        // Multi-line boolean chain
        var parts = new List<Doc>(segments.Count * 4 + 1);
        if (alignedFirstPrefix is not null) parts.Add(Doc.Text(alignedFirstPrefix));
        for (var i = 0; i < segments.Count; i++)
        {
            var s = segments[i];
            if (i == 0)
            {
                parts.Add(s.OperandDoc);
                continue;
            }

            var hasSentinelInGap = s.LeadingOp is not null
                && BqLayoutHelpers.HasTemplateBlockSentinelInGap(ctx, segments[i - 1].LastToken, s.LeadingOp, s.FirstToken);
            // Under preserve an operator stays after its operand when the source had it there, unless a multi-line block
            // comment leads it: that comment ends its line, so the operator starts the next one, where the next pass reads it.
            // Under 'after', an operator that a comment already puts on a line of its own (`b = 2 -- x` above `AND c = 3`)
            // starts that line with its operand, indented like the operands after it.
            var commentStartsOpLine = s.LeadingOp is not null && segments[i - 1].LastToken is { } lastTok
                && BqLayoutHelpers.HasNewlineBetween(lastTok, s.LeadingOp)
                && (lastTok.TrailingTrivia.Any(t => t.Kind is GoogleSqlTriviaKind.DashComment or GoogleSqlTriviaKind.HashComment)
                    || BqLayoutHelpers.HasAnyComment(s.LeadingOp));
            var useAfter = hasSentinelInGap
                ? (segments[i - 1].LastToken is { } prevTok && !BqLayoutHelpers.HasNewlineBetween(prevTok, s.LeadingOp!))
                : (boolPos == "after" && !commentStartsOpLine)
                    || (boolPos == "preserve" && s.LeadingOp is not null && segments[i - 1].LastToken is { } pl
                        && !BqLayoutHelpers.HasNewlineBetween(pl, s.LeadingOp) && !BqLayoutHelpers.HasLeadingMultiLineComment(s.LeadingOp));

            // H2: `indentBool` applies whenever NOT anchored (`anchor is not { ForceLeadingBool: true }`)! The operand after
            // an operator that ends its line is indented as an operator that starts one.
            var shouldIndent = !isInsideParens && !ctx.IsRiver && ctx.Options.IndentBool && !isAnchored;
            if (useAfter)
            {
                parts.Add(Doc.Text(" "));
                parts.Add(EmitBoolOp(ctx, s));
                parts.Add(shouldIndent ? Doc.Indent(Doc.Concat(Doc.HardLine, s.OperandDoc)) : Doc.Concat(Doc.HardLine, s.OperandDoc));
            }
            else
            {
                var lineDoc = Doc.Concat(EmitBoolOp(ctx, s), Doc.Text(" "), s.OperandDoc);
                parts.Add(shouldIndent ? Doc.Indent(Doc.Concat(Doc.HardLine, lineDoc)) : Doc.Concat(Doc.HardLine, lineDoc));
            }
        }
        return Doc.Concat(parts);
    }

    private static bool TryBuildAlignedOnEquals(
        BqFormatContext ctx,
        List<BoolSegment> segments,
        string boolPos,
        string? firstRowPrefix,
        out Doc alignedDoc)
    {
        if (boolPos == "after" || segments.Count < 2)
        {
            alignedDoc = Doc.Empty;
            return false;
        }
        // L3: Under `boolPos == "preserve"` or when a template/block sentinel sits in a gap, bail cleanly
        for (var i = 1; i < segments.Count; i++)
        {
            if (segments[i].LeadingOp is { } op)
            {
                if (BqLayoutHelpers.HasTemplateBlockSentinelInGap(ctx, segments[i - 1].LastToken, op, segments[i].FirstToken))
                {
                    alignedDoc = Doc.Empty;
                    return false;
                }
                if (boolPos == "preserve" && segments[i - 1].LastToken is { } pl && !BqLayoutHelpers.HasNewlineBetween(pl, op))
                {
                    alignedDoc = Doc.Empty;
                    return false;
                }
            }
        }
        var rows = new List<AlignRow>(segments.Count);
        var pendingBlockEdits = new List<(string Rule, string Before, string After)>();
        for (var i = 0; i < segments.Count; i++)
        {
            var s = segments[i];
            // C8: Bail cleanly if operator has comments or segment is not an AST `=` binary comparison
            if (s.LeadingOp is not null && BqLayoutHelpers.HasAnyComment(s.LeadingOp))
            {
                alignedDoc = Doc.Empty;
                return false;
            }
            if (s.EqLhsDoc is null || s.EqRhsDoc is null)
            {
                alignedDoc = Doc.Empty;
                return false;
            }
            var allowConvertEnd = i < segments.Count - 1 || ctx.PrintConfig.AllowEofLineComment;
            if (!BqLayoutHelpers.TryRenderDocFlat(s.EqLhsDoc, out var lhsFlat, pendingBlockEdits, allowFill: false)
                || !BqLayoutHelpers.TryRenderDocFlatWithSuffix(s.EqRhsDoc, out var rhsFlat, out var trail, out var gap, pendingBlockEdits, allowConvertEndBlock: allowConvertEnd, allowFill: false, ownLine: BqLayoutHelpers.OwnLineComments.Reject))
            {
                alignedDoc = Doc.Empty;
                return false;
            }
            var prefix = i == 0 ? (firstRowPrefix ?? "") : (s.InsertedOpText ?? BqTokenRules.FormatKeyword(ctx, s.LeadingOp!)) + " ";
            rows.Add(new AlignDataRow(prefix + lhsFlat, "=", rhsFlat, trail, gap));
        }
        foreach (var (rule, before, after) in pendingBlockEdits)
            ctx.RecordEdit("normalize", rule, before, after);
        alignedDoc = Doc.AlignTable(rows, ctx.Options.MaxAlignmentPadding, ctx.Options.AlignOutlierPolicy);
        return true;
    }

    private static bool FitsSegmentsInline(BqFormatContext ctx, List<BoolSegment> segments, bool allowTrailingSuffix)
    {
        var maxW = ctx.EffectiveMaxLineWidth;
        if (maxW <= 0) return true;
        var len = 10; // clause keyword prefix estimate
        for (var i = 0; i < segments.Count; i++)
        {
            if (i > 0) len += 5;
            if (allowTrailingSuffix && i == segments.Count - 1)
            {
                if (!BqLayoutHelpers.TryRenderDocFlatWithSuffix(segments[i].OperandDoc, out var flatLast, out _, out _, excludeEndBlockComment: true, ctx: ctx, maxLength: maxW - len))
                    return false;
                len += flatLast.Length;
            }
            else
            {
                if (!BqLayoutHelpers.TryRenderDocFlat(segments[i].OperandDoc, out var flat, ctx: ctx, maxLength: maxW - len))
                    return false;
                len += flat.Length;
            }
            if (len > maxW) return false;
        }
        return true;
    }

    public static Doc EmitBoolOp(BqFormatContext ctx, BoolSegment seg)
    {
        if (seg.LeadingOp is not null)
            return BqLayoutHelpers.EmitToken(ctx, seg.LeadingOp, BqTokenRules.FormatKeyword(ctx, seg.LeadingOp));
        return Doc.Text(seg.InsertedOpText ?? BqTokenRules.FormatInsertedKeyword(ctx, "AND"));
    }
}
