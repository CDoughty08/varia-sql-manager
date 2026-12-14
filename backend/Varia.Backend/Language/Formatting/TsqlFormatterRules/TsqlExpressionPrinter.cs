using Microsoft.SqlServer.TransactSql.ScriptDom;

namespace Varia.Backend.Language.Formatting.TsqlFormatterRules;

/// <summary>
/// AST-to-Doc-IR printer for T-SQL scalar expressions, boolean predicates, <c>CASE</c>,
/// <c>IN (...)</c>, <c>OVER (...)</c>, data types, function calls, and operators.
/// </summary>
internal sealed class TsqlExpressionPrinter
{
    private readonly TsqlDocContext ctx;
    private readonly Func<QueryExpression, TsqlQueryScope?, bool, Doc> formatQuery;

    public TsqlExpressionPrinter(
        TsqlDocContext ctx,
        Func<QueryExpression, TsqlQueryScope?, bool, Doc> formatQuery)
    {
        this.ctx = ctx;
        this.formatQuery = formatQuery;
    }

    public Doc FormatScalar(ScalarExpression? expr, TsqlQueryScope? scope)
    {
        if (expr is null) return Doc.Empty;
        ctx.CancellationToken.ThrowIfCancellationRequested();
        if (ctx.Depth >= TsqlDocContext.MaxRecursionDepth)
            return ctx.EmitFragmentTokensPreserving(expr);

        ctx.Depth++;
        try
        {
            var usedPreservingFallback = false;
            var result = expr switch
            {
                ColumnReferenceExpression col => FormatColumnRef(col, scope, out usedPreservingFallback),
                StringLiteral str => FormatStringLiteral(str),
                BinaryLiteral bin => Doc.Text(ctx.Casing.NumberLiteral(LiteralTokenSlice(bin))),
                NumericLiteral num => Doc.Text(ctx.Casing.NumberLiteral(LiteralTokenSlice(num))),
                RealLiteral real => Doc.Text(ctx.Casing.NumberLiteral(LiteralTokenSlice(real))),
                IntegerLiteral intLit => Doc.Text(ctx.Casing.NumberLiteral(LiteralTokenSlice(intLit))),
                MoneyLiteral mon => Doc.Text(LiteralTokenSlice(mon)),
                NullLiteral nl => Doc.Text(ctx.Casing.NullLiteral(LiteralTokenSlice(nl), isInIsOrNotNull: false)),
                DefaultLiteral def => Doc.Text(ctx.Casing.Keyword(LiteralTokenSlice(def))),
                MaxLiteral max => Doc.Text(ctx.Casing.Keyword(LiteralTokenSlice(max))),
                VariableReference varRef => Doc.Text(ctx.Casing.Variable(varRef.Name)),
                GlobalVariableExpression gvar => Doc.Text(ctx.Casing.SystemFunction(gvar.Name)),
                UnaryExpression unary => FormatUnary(unary, scope),
                BinaryExpression binary => FormatBinary(binary, scope),
                ParenthesisExpression paren => FormatParenScalar(paren, scope),
                CastCall cast => FormatCastCall(cast, isTry: false, scope),
                TryCastCall tryCast => FormatTryCastCall(tryCast, scope),
                ConvertCall conv => FormatConvertCall(conv, isTry: false, scope),
                TryConvertCall tryConv => FormatTryConvertCall(tryConv, scope),
                CoalesceExpression coal => FormatCoalesce(coal, scope),
                NullIfExpression nullIf => FormatNullIf(nullIf, scope),
                IIfCall iif => FormatIif(iif, scope),
                LeftFunctionCall left => FormatLeftRight("LEFT", left.Parameters, left.FirstTokenIndex, left.LastTokenIndex, scope),
                RightFunctionCall right => FormatLeftRight("RIGHT", right.Parameters, right.FirstTokenIndex, right.LastTokenIndex, scope),
                FunctionCall fn => FormatFunctionCall(fn, scope, out usedPreservingFallback),
                SearchedCaseExpression sc => FormatSearchedCase(sc, scope),
                SimpleCaseExpression simple => FormatSimpleCase(simple, scope),
                ScalarSubquery subq => FormatSubquery(subq.QueryExpression, subq.FirstTokenIndex, subq.LastTokenIndex, scope),
                _ => FormatFallbackScalar(expr, out usedPreservingFallback)
            };

            if (!usedPreservingFallback
                && expr is PrimaryExpression { Collation: not null } prim
                && expr is not StringLiteral)
            {
                var collateKw = ctx.Kw(TSqlTokenType.Collate, prim.FirstTokenIndex, prim.Collation.FirstTokenIndex - 1, "COLLATE");
                var collationText = TsqlIdentifierRules.RawIdentifierText(prim.Collation);
                result = Doc.Concat(result, Doc.Text($" {collateKw} {collationText}"));
            }

            return result;
        }
        finally
        {
            ctx.Depth--;
        }
    }

    private string LiteralTokenSlice(Literal lit)
    {
        if (lit.Collation is null)
            return ctx.Stream.GetRawSlice(lit.FirstTokenIndex, lit.LastTokenIndex);
        var collateIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Collate, lit.FirstTokenIndex + 1, lit.Collation.FirstTokenIndex - 1);
        var litEnd = collateIdx > lit.FirstTokenIndex
            ? ctx.Stream.FindPrevCodeToken(collateIdx - 1, lit.FirstTokenIndex)
            : lit.FirstTokenIndex;
        return ctx.Stream.GetRawSlice(lit.FirstTokenIndex, litEnd >= lit.FirstTokenIndex ? litEnd : lit.FirstTokenIndex);
    }

    private Doc FormatFallbackScalar(ScalarExpression expr, out bool usedPreservingFallback)
    {
        usedPreservingFallback = true;
        return ctx.EmitFragmentTokensPreserving(expr);
    }

    public Doc FormatColumnRef(ColumnReferenceExpression col, TsqlQueryScope? scope, bool isWildcardInSelect = false) =>
        FormatColumnRef(col, scope, out _, isWildcardInSelect);

    private Doc FormatColumnRef(ColumnReferenceExpression col, TsqlQueryScope? scope, out bool usedPreservingFallback, bool isWildcardInSelect = false)
    {
        usedPreservingFallback = false;
        if (col.ColumnType == ColumnType.Wildcard)
        {
            if (col.MultiPartIdentifier is { Identifiers.Count: > 0 } starIds)
            {
                var genAlias = ctx.Scope.TryResolveGeneratedAliasForQualifier(col.MultiPartIdentifier, scope);
                if (genAlias is not null)
                {
                    var origQual = string.Join(".", starIds.Identifiers.Select(id => TsqlIdentifierRules.RawIdentifierText(id)));
                    var newAlias = ctx.Identifiers.FormatInsertedIdentifier(genAlias, TsqlIdentifierRole.Alias);
                    if (!string.Equals(origQual, newAlias, StringComparison.Ordinal))
                        ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", "autoGenAliases", origQual, newAlias));
                    return Doc.Text(newAlias + ".*");
                }
                var parts = new List<Doc>(starIds.Count * 2 + 2);
                for (var i = 0; i < starIds.Count; i++)
                {
                    var isAliasQual = i == starIds.Count - 1
                        && scope is not null
                        && scope.ByQualifier.TryGetValue(starIds[i].Value, out var qSrc)
                        && qSrc.IsAliased;
                    var role = isAliasQual ? TsqlIdentifierRole.Alias
                        : (starIds.Count >= 2 && i == starIds.Count - 2 ? TsqlIdentifierRole.Schema : TsqlIdentifierRole.Table);
                    if (i > 0) parts.Add(Doc.Text(DotSeparatorBetween(starIds[i - 1].LastTokenIndex, starIds[i].FirstTokenIndex)));
                    parts.Add(Doc.Text(ctx.Identifiers.FormatIdentifier(starIds[i], role)));
                }
                parts.Add(Doc.Text(".*"));
                return Doc.Concat(parts);
            }

            if (isWildcardInSelect
                && ctx.Scope.CanQualifyColumns
                && ctx.Options.QualifyExpandStarPrefix
                && scope is { Sources.Count: 1 })
            {
                var qual = ctx.Identifiers.FormatInsertedIdentifier(scope.Sources[0].EffectiveQualifier, TsqlIdentifierRole.Alias);
                ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", "qualifyExpandStarPrefix", "*", qual + ".*"));
                return Doc.Text(qual + ".*");
            }
            return Doc.Text("*");
        }

        if (col.ColumnType != ColumnType.Regular)
        {
            usedPreservingFallback = true;
            return ctx.EmitFragmentTokensPreserving(col, preserveOriginalLineBreaks: false);
        }

        if (col.MultiPartIdentifier is null || col.MultiPartIdentifier.Identifiers.Count == 0)
        {
            usedPreservingFallback = true;
            return ctx.EmitFragmentTokensPreserving(col, preserveOriginalLineBreaks: false);
        }

        var (insertQual, replaceQual, stripSchema, catColSpelling) = ctx.Scope.ResolveColumn(col, scope);
        var idents = col.MultiPartIdentifier.Identifiers;
        if (idents.Count == 1 && insertQual is null)
        {
            return Doc.Text(ctx.Identifiers.FormatIdentifier(idents[0], TsqlIdentifierRole.Column, catalogSpelling: catColSpelling));
        }

        var outParts = new List<Doc>(idents.Count * 2 + 2);

        if (insertQual is not null && idents.Count == 1)
        {
            var qualFormatted = ctx.Identifiers.FormatInsertedIdentifier(insertQual, TsqlIdentifierRole.Alias);
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", "qualifyColumns", null, qualFormatted + "."));
            outParts.Add(Doc.Text(qualFormatted));
            outParts.Add(Doc.Text("."));
        }

        if (stripSchema && replaceQual is not null && idents.Count == 3)
        {
            var origQual = $"{TsqlIdentifierRules.RawIdentifierText(idents[0])}.{TsqlIdentifierRules.RawIdentifierText(idents[1])}";
            var newAlias = ctx.Identifiers.FormatInsertedIdentifier(replaceQual, TsqlIdentifierRole.Alias);
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", "autoGenAliases", origQual, newAlias));
            outParts.Add(Doc.Text(newAlias));
            outParts.Add(Doc.Text("."));
            outParts.Add(Doc.Text(ctx.Identifiers.FormatIdentifier(idents[2], TsqlIdentifierRole.Column, catalogSpelling: catColSpelling)));
            return Doc.Concat(outParts);
        }

        for (var i = 0; i < idents.Count; i++)
        {
            if (i > 0) outParts.Add(Doc.Text(DotSeparatorBetween(idents[i - 1].LastTokenIndex, idents[i].FirstTokenIndex)));
            var id = idents[i];
            var isLast = i == idents.Count - 1;

            if (!isLast && i == idents.Count - 2 && replaceQual is not null)
            {
                var origText = TsqlIdentifierRules.RawIdentifierText(id);
                var newAlias = ctx.Identifiers.FormatInsertedIdentifier(replaceQual, TsqlIdentifierRole.Alias);
                if (!string.Equals(origText, newAlias, StringComparison.Ordinal))
                    ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", "autoGenAliases", origText, newAlias));
                outParts.Add(Doc.Text(newAlias));
                continue;
            }

            var isAliasQualifier = !isLast && i == idents.Count - 2
                && scope is not null
                && scope.ByQualifier.TryGetValue(id.Value, out var qualSrc)
                && qualSrc.IsAliased;
            var role = isLast ? TsqlIdentifierRole.Column
                : isAliasQualifier ? TsqlIdentifierRole.Alias
                : (idents.Count >= 3 && i == idents.Count - 3 ? TsqlIdentifierRole.Schema : TsqlIdentifierRole.Table);
            outParts.Add(Doc.Text(ctx.Identifiers.FormatIdentifier(id, role, catalogSpelling: isLast ? catColSpelling : null)));
        }

        return Doc.Concat(outParts);
    }

    internal string DotSeparatorBetween(int prevTokIdx, int nextTokIdx)
    {
        var dots = 0;
        var hi = Math.Min(nextTokIdx, ctx.Stream.Count);
        for (var k = Math.Max(0, prevTokIdx + 1); k < hi; k++)
        {
            if (ctx.Stream[k].TokenType == TSqlTokenType.Dot) dots++;
        }
        return dots > 1 ? new string('.', dots) : ".";
    }

    private Doc FormatStringLiteral(StringLiteral str)
    {
        ctx.CheckUnicodePrefixLint(str);
        var raw = LiteralTokenSlice(str);
        var doc = raw.IndexOf('\n') >= 0 ? Doc.Verbatim(raw) : Doc.Text(raw);
        if (str.Collation is not null)
        {
            var collateKw = ctx.Kw(TSqlTokenType.Collate, str.FirstTokenIndex, str.Collation.FirstTokenIndex - 1, "COLLATE");
            var collationText = TsqlIdentifierRules.RawIdentifierText(str.Collation);
            doc = Doc.Concat(doc, Doc.Text($" {collateKw} {collationText}"));
        }
        return doc;
    }

    private Doc FormatUnary(UnaryExpression unary, TsqlQueryScope? scope)
    {
        var op = unary.UnaryExpressionType switch
        {
            UnaryExpressionType.Negative => StartsWithUnaryMinus(unary.Expression) ? "- " : "-",
            UnaryExpressionType.Positive => "+",
            UnaryExpressionType.BitwiseNot => "~",
            _ => "-"
        };
        return Doc.Concat(Doc.Text(op), FormatScalar(unary.Expression, scope));
    }

    private Doc FormatBinary(BinaryExpression root, TsqlQueryScope? scope)
    {
        // Iteratively flatten arbitrary binary expression spines (e.g. 40,000-term `+` chains)
        // in O(N) time and O(1) C# stack depth so Doc.Concat never quadratically re-copies left spines.
        var splitConcatSpacing = !string.Equals(
            ctx.ResolveOpSpacing("concat"),
            ctx.ResolveOpSpacing("arithmetic"),
            StringComparison.Ordinal);
        var preserveArithSpacing = ctx.ResolveOpSpacing("arithmetic") == "preserve";
        var preserveConcatSpacing = ctx.ResolveOpSpacing("concat") == "preserve";
        var stringLikeNodes = splitConcatSpacing ? ComputeStringLikeExpressions(root) : null;

        var work = new Stack<(bool IsOp, ScalarExpression? Expr, BinaryExpression? OpNode)>(16);
        work.Push((false, root, null));
        var parts = new List<Doc>(8);

        while (work.Count > 0)
        {
            var (isOp, exprNode, opNode) = work.Pop();
            if (isOp && opNode is not null)
            {
                var isConcat = opNode.BinaryExpressionType == BinaryExpressionType.Add
                    && stringLikeNodes is not null
                    && stringLikeNodes.Contains(opNode);

                if (!TryFormatBinaryOp(opNode.BinaryExpressionType, isConcat, out var op, out var category))
                {
                    // Defensive guard; unknown BinaryExpressionType nodes are caught on expansion below.
                    parts.Add(ctx.EmitFragmentTokensPreserving(opNode, preserveOriginalLineBreaks: false));
                    continue;
                }

                var needOpTok = category == "concat" ? preserveConcatSpacing : preserveArithSpacing;
                var opTokIdx = needOpTok
                    ? ctx.Stream.FindNextCodeToken(opNode.FirstExpression.LastTokenIndex + 1, opNode.SecondExpression.FirstTokenIndex)
                    : -1;
                var rhsStartsMinus = StartsWithUnaryMinus(opNode.SecondExpression);
                parts.Add(ctx.FormatBinaryOp(op, category, rhsStartsMinus, opTokIdx));
                continue;
            }

            if (exprNode is BinaryExpression bin)
            {
                if (!TryFormatBinaryOp(bin.BinaryExpressionType, isConcat: false, out _, out _))
                {
                    parts.Add(ctx.EmitFragmentTokensPreserving(bin, preserveOriginalLineBreaks: false));
                }
                else
                {
                    work.Push((false, bin.SecondExpression, null));
                    work.Push((true, null, bin));
                    work.Push((false, bin.FirstExpression, null));
                }
            }
            else if (exprNode is not null)
            {
                parts.Add(FormatScalar(exprNode, scope));
            }
        }

        return Doc.Concat(parts);
    }

    private static bool TryFormatBinaryOp(BinaryExpressionType type, bool isConcat, out string op, out string category)
    {
        switch (type)
        {
            case BinaryExpressionType.Add:
                op = "+";
                category = isConcat ? "concat" : "arithmetic";
                return true;
            case BinaryExpressionType.Subtract:
                op = "-";
                category = "arithmetic";
                return true;
            case BinaryExpressionType.Multiply:
                op = "*";
                category = "arithmetic";
                return true;
            case BinaryExpressionType.Divide:
                op = "/";
                category = "arithmetic";
                return true;
            case BinaryExpressionType.Modulo:
                op = "%";
                category = "arithmetic";
                return true;
            case BinaryExpressionType.BitwiseAnd:
                op = "&";
                category = "arithmetic";
                return true;
            case BinaryExpressionType.BitwiseOr:
                op = "|";
                category = "arithmetic";
                return true;
            case BinaryExpressionType.BitwiseXor:
                op = "^";
                category = "arithmetic";
                return true;
            case BinaryExpressionType.Concat:
                op = "||";
                category = "concat";
                return true;
            case BinaryExpressionType.LeftShift:
                op = "<<";
                category = "arithmetic";
                return true;
            case BinaryExpressionType.RightShift:
                op = ">>";
                category = "arithmetic";
                return true;
            default:
                op = "";
                category = "arithmetic";
                return false;
        }
    }

    /// <summary>
    /// Iteratively computes which <see cref="ScalarExpression"/> nodes in a binary expression tree
    /// are string-like (string literals, <c>||</c> concat, parenthesized string-like expressions,
    /// or <c>+</c> expressions with at least one string-like operand) in O(N) time and O(1) stack depth.
    /// </summary>
    private static HashSet<ScalarExpression> ComputeStringLikeExpressions(BinaryExpression root)
    {
        var stringLike = new HashSet<ScalarExpression>(ReferenceEqualityComparer.Instance);
        var stack = new Stack<(ScalarExpression Node, bool Expanded)>(16);
        stack.Push((root, false));
        while (stack.Count > 0)
        {
            var (node, expanded) = stack.Pop();
            if (node is StringLiteral)
            {
                stringLike.Add(node);
                continue;
            }
            if (node is ParenthesisExpression paren)
            {
                if (!expanded)
                {
                    if (paren.Expression is not null)
                    {
                        stack.Push((paren, true));
                        stack.Push((paren.Expression, false));
                    }
                }
                else if (paren.Expression is not null && stringLike.Contains(paren.Expression))
                {
                    stringLike.Add(paren);
                }
                continue;
            }
            if (node is BinaryExpression bin)
            {
                if (bin.BinaryExpressionType == BinaryExpressionType.Concat)
                {
                    stringLike.Add(bin);
                    continue;
                }
                if (!expanded)
                {
                    if (bin.BinaryExpressionType == BinaryExpressionType.Add)
                        stack.Push((bin, true));
                    if (bin.SecondExpression is not null)
                        stack.Push((bin.SecondExpression, false));
                    if (bin.FirstExpression is not null)
                        stack.Push((bin.FirstExpression, false));
                }
                else if (bin.BinaryExpressionType == BinaryExpressionType.Add
                    && ((bin.FirstExpression is not null && stringLike.Contains(bin.FirstExpression))
                        || (bin.SecondExpression is not null && stringLike.Contains(bin.SecondExpression))))
                {
                    stringLike.Add(bin);
                }
            }
        }
        return stringLike;
    }

    private static bool StartsWithUnaryMinus(ScalarExpression expr)
    {
        var cur = expr;
        while (cur is BinaryExpression bin)
            cur = bin.FirstExpression;
        return cur is UnaryExpression { UnaryExpressionType: UnaryExpressionType.Negative };
    }

    private Doc FormatParenScalar(ParenthesisExpression paren, TsqlQueryScope? scope)
    {
        var openPad = ctx.ParenInsidePad(paren.FirstTokenIndex, isOpen: true);
        var closeParenIdx = paren.Collation is not null
            ? FindMatchingCloseParen(paren.FirstTokenIndex, paren.LastTokenIndex)
            : paren.LastTokenIndex;
        if (closeParenIdx < 0) closeParenIdx = paren.LastTokenIndex;
        var closePad = ctx.ParenInsidePad(closeParenIdx, isOpen: false);
        return Doc.Concat(
            Doc.Text("(" + openPad),
            FormatScalar(paren.Expression, scope),
            Doc.Text(closePad + ")"));
    }

    private Doc FormatCastCall(CastCall cast, bool isTry, TsqlQueryScope? scope)
    {
        var fnText = ctx.Casing.FunctionLikeKeyword(ctx.Stream[cast.FirstTokenIndex].Text ?? (isTry ? "TRY_CAST" : "CAST"));
        var openParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, cast.FirstTokenIndex + 1, cast.LastTokenIndex);
        var asIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.As, cast.Parameter.LastTokenIndex + 1, cast.DataType.FirstTokenIndex);
        var asRaw = asIdx >= 0 ? (ctx.Stream[asIdx].Text ?? "AS") : "AS";

        return Doc.Concat(
            Doc.Text(fnText + ctx.FnParenGap(cast.FirstTokenIndex, openParenIdx) + "("),
            FormatScalar(cast.Parameter, scope),
            Doc.Text(" " + ctx.Casing.AsKeyword(asRaw) + " "),
            FormatDataType(cast.DataType),
            Doc.Text(")"));
    }

    private Doc FormatTryCastCall(TryCastCall tryCast, TsqlQueryScope? scope)
    {
        var fnText = ctx.Casing.FunctionLikeKeyword(ctx.Stream[tryCast.FirstTokenIndex].Text ?? "TRY_CAST");
        var openParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, tryCast.FirstTokenIndex + 1, tryCast.LastTokenIndex);
        var asIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.As, tryCast.Parameter.LastTokenIndex + 1, tryCast.DataType.FirstTokenIndex);
        var asRaw = asIdx >= 0 ? (ctx.Stream[asIdx].Text ?? "AS") : "AS";

        return Doc.Concat(
            Doc.Text(fnText + ctx.FnParenGap(tryCast.FirstTokenIndex, openParenIdx) + "("),
            FormatScalar(tryCast.Parameter, scope),
            Doc.Text(" " + ctx.Casing.AsKeyword(asRaw) + " "),
            FormatDataType(tryCast.DataType),
            Doc.Text(")"));
    }

    private Doc FormatConvertCall(ConvertCall conv, bool isTry, TsqlQueryScope? scope)
    {
        var fnText = ctx.Casing.FunctionLikeKeyword(ctx.Stream[conv.FirstTokenIndex].Text ?? "CONVERT");
        var openParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, conv.FirstTokenIndex + 1, conv.LastTokenIndex);
        var comma = ctx.InlineCommaSeparator();
        var parts = new List<Doc>
        {
            Doc.Text(fnText + ctx.FnParenGap(conv.FirstTokenIndex, openParenIdx) + "("),
            FormatDataType(conv.DataType),
            Doc.Text(comma),
            FormatScalar(conv.Parameter, scope)
        };
        if (conv.Style is not null)
        {
            parts.Add(Doc.Text(comma));
            parts.Add(FormatScalar(conv.Style, scope));
        }
        parts.Add(Doc.Text(")"));
        return Doc.Concat(parts);
    }

    private Doc FormatTryConvertCall(TryConvertCall conv, TsqlQueryScope? scope)
    {
        var fnText = ctx.Casing.FunctionLikeKeyword(ctx.Stream[conv.FirstTokenIndex].Text ?? "TRY_CONVERT");
        var openParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, conv.FirstTokenIndex + 1, conv.LastTokenIndex);
        var comma = ctx.InlineCommaSeparator();
        var parts = new List<Doc>
        {
            Doc.Text(fnText + ctx.FnParenGap(conv.FirstTokenIndex, openParenIdx) + "("),
            FormatDataType(conv.DataType),
            Doc.Text(comma),
            FormatScalar(conv.Parameter, scope)
        };
        if (conv.Style is not null)
        {
            parts.Add(Doc.Text(comma));
            parts.Add(FormatScalar(conv.Style, scope));
        }
        parts.Add(Doc.Text(")"));
        return Doc.Concat(parts);
    }

    private Doc FormatCoalesce(CoalesceExpression coal, TsqlQueryScope? scope)
    {
        var fnText = ctx.Casing.FunctionLikeKeyword(ctx.Stream[coal.FirstTokenIndex].Text ?? "COALESCE");
        var openParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, coal.FirstTokenIndex + 1, coal.LastTokenIndex);
        var args = coal.Expressions.Select(e => FormatScalar(e, scope)).ToList();
        return FormatArgCall(fnText, ctx.FnParenGap(coal.FirstTokenIndex, openParenIdx), args);
    }

    private Doc FormatNullIf(NullIfExpression nullIf, TsqlQueryScope? scope)
    {
        var fnText = ctx.Casing.FunctionLikeKeyword(ctx.Stream[nullIf.FirstTokenIndex].Text ?? "NULLIF");
        var openParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, nullIf.FirstTokenIndex + 1, nullIf.LastTokenIndex);
        return FormatArgCall(
            fnText,
            ctx.FnParenGap(nullIf.FirstTokenIndex, openParenIdx),
            [FormatScalar(nullIf.FirstExpression, scope), FormatScalar(nullIf.SecondExpression, scope)]);
    }

    private Doc FormatIif(IIfCall iif, TsqlQueryScope? scope)
    {
        var fnText = ctx.Casing.FunctionLikeKeyword(ctx.Stream[iif.FirstTokenIndex].Text ?? "IIF");
        var openParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, iif.FirstTokenIndex + 1, iif.LastTokenIndex);
        return FormatArgCall(
            fnText,
            ctx.FnParenGap(iif.FirstTokenIndex, openParenIdx),
            [FormatBoolean(iif.Predicate, scope, allowMultiline: false), FormatScalar(iif.ThenExpression, scope), FormatScalar(iif.ElseExpression, scope)]);
    }

    private Doc FormatLeftRight(string defaultName, IList<ScalarExpression> parameters, int firstIdx, int lastIdx, TsqlQueryScope? scope)
    {
        var origName = ctx.Stream[firstIdx].Text ?? defaultName;
        var fnText = ctx.Casing.FunctionName(origName);
        var openParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, firstIdx + 1, lastIdx);
        var args = parameters.Select(p => FormatScalar(p, scope)).ToList();
        return FormatArgCall(fnText, ctx.FnParenGap(firstIdx, openParenIdx), args);
    }

    private Doc FormatFunctionCall(FunctionCall fn, TsqlQueryScope? scope, out bool usedPreservingFallback)
    {
        usedPreservingFallback = false;
        // Preserve COLLATE, WITHIN GROUP, TRIM(... FROM ...), JSON_OBJECT / JSON_ARRAYAGG clauses.
        // Note: IGNORE/RESPECT NULLS is detected via tokens after `)` below because ScriptDom initializes
        // `FunctionCall.IgnoreRespectNulls` to a non-null default even when no NULLS clause is present!
        if (fn.Collation is not null
            || fn.WithinGroupClause is not null
            || fn.TrimOptions is not null
            || fn.JsonParameters is { Count: > 0 }
            || fn.JsonOrderByClause is not null
            || fn.AbsentOrNullOnNull is { Count: > 0 }
            || fn.ReturnType is { Count: > 0 }
            || fn.WithArrayWrapper)
        {
            usedPreservingFallback = true;
            return ctx.EmitFragmentTokensPreserving(fn, preserveOriginalLineBreaks: false);
        }

        var openParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, fn.FunctionName.LastTokenIndex + 1, fn.LastTokenIndex);
        var closeParenIdx = FindMatchingCloseParen(openParenIdx, fn.LastTokenIndex);
        if (openParenIdx < 0 || closeParenIdx < 0)
        {
            usedPreservingFallback = true;
            return ctx.EmitFragmentTokensPreserving(fn, preserveOriginalLineBreaks: false);
        }

        // TRIM(' ' FROM Name) has a FROM keyword inside parens even when TrimOptions is null
        if (fn.FunctionName.Value.Equals("TRIM", StringComparison.OrdinalIgnoreCase)
            && ctx.Stream.FindTokenIndex(TSqlTokenType.From, openParenIdx + 1, closeParenIdx - 1) >= 0)
        {
            usedPreservingFallback = true;
            return ctx.EmitFragmentTokensPreserving(fn, preserveOriginalLineBreaks: false);
        }

        var overTokIdx = -1;
        if (fn.OverClause is null)
        {
            if (closeParenIdx != fn.LastTokenIndex
                && ctx.Stream.FindNextCodeToken(closeParenIdx + 1, fn.LastTokenIndex + 1) >= 0)
            {
                usedPreservingFallback = true;
                return ctx.EmitFragmentTokensPreserving(fn, preserveOriginalLineBreaks: false);
            }
        }
        else
        {
            // Verify that `OVER` immediately follows the matching `)` of the function's argument list
            // (ScriptDom may anchor OverClause.FirstTokenIndex at `OVER`, `(`, or the first inner clause).
            var nextAfterArgs = ctx.Stream.FindNextCodeToken(closeParenIdx + 1, fn.LastTokenIndex + 1);
            if (nextAfterArgs < 0 || ctx.Stream[nextAfterArgs].TokenType != TSqlTokenType.Over)
            {
                usedPreservingFallback = true;
                return ctx.EmitFragmentTokensPreserving(fn, preserveOriginalLineBreaks: false);
            }
            overTokIdx = nextAfterArgs;
            var overOpenParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, overTokIdx + 1, fn.LastTokenIndex);
            var overCloseParenIdx = overOpenParenIdx >= 0 ? FindMatchingCloseParen(overOpenParenIdx, fn.LastTokenIndex) : fn.OverClause.LastTokenIndex;
            var overEndIdx = Math.Max(fn.OverClause.LastTokenIndex, overCloseParenIdx);
            if (fn.LastTokenIndex > overEndIdx
                && ctx.Stream.FindNextCodeToken(overEndIdx + 1, fn.LastTokenIndex + 1) >= 0)
            {
                usedPreservingFallback = true;
                return ctx.EmitFragmentTokensPreserving(fn, preserveOriginalLineBreaks: false);
            }
        }

        var parts = new List<Doc>();
        var isQualified = fn.CallTarget is not null;
        if (fn.CallTarget is MultiPartIdentifierCallTarget mpt)
        {
            for (var i = 0; i < mpt.MultiPartIdentifier.Identifiers.Count; i++)
            {
                if (i > 0) parts.Add(Doc.Text(DotSeparatorBetween(mpt.MultiPartIdentifier.Identifiers[i - 1].LastTokenIndex, mpt.MultiPartIdentifier.Identifiers[i].FirstTokenIndex)));
                parts.Add(Doc.Text(ctx.Identifiers.FormatIdentifier(mpt.MultiPartIdentifier.Identifiers[i], TsqlIdentifierRole.Schema)));
            }
            parts.Add(Doc.Text("."));
        }
        else if (fn.CallTarget is ExpressionCallTarget exprTarget)
        {
            parts.Add(FormatScalar(exprTarget.Expression, scope));
            parts.Add(Doc.Text("."));
        }
        else if (fn.CallTarget is not null)
        {
            parts.Add(ctx.EmitFragmentTokensPreserving(fn.CallTarget, preserveOriginalLineBreaks: false));
            var sepTokIdx = ctx.Stream.FindNextCodeToken(fn.CallTarget.LastTokenIndex + 1, fn.FunctionName.FirstTokenIndex);
            if (sepTokIdx >= 0 && ctx.Stream[sepTokIdx].TokenType == TSqlTokenType.DoubleColon)
                parts.Add(Doc.Text("::"));
            else if (sepTokIdx >= 0 && ctx.Stream[sepTokIdx].TokenType == TSqlTokenType.Dot)
                parts.Add(Doc.Text("."));
        }

        var fnIdent = fn.FunctionName;
        var fnRendered = isQualified
            ? ctx.Identifiers.FormatIdentifier(fnIdent, TsqlIdentifierRole.Other)
            : (fnIdent.QuoteType == QuoteType.NotQuoted ? ctx.Casing.FunctionName(fnIdent.Value) : TsqlIdentifierRules.RawIdentifierText(fnIdent));

        parts.Add(Doc.Text(fnRendered + ctx.FnParenGap(fnIdent.LastTokenIndex, openParenIdx) + "("));

        if (fn.UniqueRowFilter is UniqueRowFilter.Distinct or UniqueRowFilter.All)
        {
            var tt = fn.UniqueRowFilter == UniqueRowFilter.Distinct ? TSqlTokenType.Distinct : TSqlTokenType.All;
            var fb = fn.UniqueRowFilter == UniqueRowFilter.Distinct ? "DISTINCT" : "ALL";
            parts.Add(Doc.Text(ctx.Kw(tt, openParenIdx + 1, fn.LastTokenIndex, fb) + " "));
        }

        var comma = ctx.InlineCommaSeparator();
        for (var i = 0; i < fn.Parameters.Count; i++)
        {
            if (i > 0) parts.Add(Doc.Text(comma));
            parts.Add(FormatScalar(fn.Parameters[i], scope));
        }

        parts.Add(Doc.Text(")"));

        if (fn.OverClause is not null)
        {
            parts.Add(Doc.Text(" "));
            parts.Add(FormatOverClause(fn.OverClause, scope, overTokIdx));
        }

        return Doc.Concat(parts);
    }

    private Doc FormatArgCall(string fnName, string gap, List<Doc> args)
    {
        var comma = ctx.InlineCommaSeparator();
        var parts = new List<Doc>(args.Count * 2 + 2) { Doc.Text(fnName + gap + "(") };
        for (var i = 0; i < args.Count; i++)
        {
            if (i > 0) parts.Add(Doc.Text(comma));
            parts.Add(args[i]);
        }
        parts.Add(Doc.Text(")"));
        return Doc.Concat(parts);
    }

    public Doc FormatDataType(DataTypeReference dataType)
    {
        if (dataType is SqlDataTypeReference sqlType)
        {
            ctx.CheckVarcharWithoutLengthLint(sqlType);
            // Multi-word SQL data type names (e.g. `DOUBLE PRECISION`, `CHARACTER VARYING(10)`, `NATIONAL CHAR(5)`)
            var typeNameEnd = sqlType.Parameters is { Count: > 0 }
                ? ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, sqlType.FirstTokenIndex, sqlType.Parameters[0].FirstTokenIndex - 1) - 1
                : sqlType.LastTokenIndex;
            if (sqlType.Name?.SchemaIdentifier is null
                && typeNameEnd > sqlType.FirstTokenIndex
                && ctx.Stream.FindNextCodeToken(sqlType.FirstTokenIndex + 1, typeNameEnd + 1) >= 0)
            {
                return ctx.EmitFragmentTokensPreserving(sqlType, preserveOriginalLineBreaks: false);
            }
            var parts = new List<Doc>();
            if (sqlType.Name?.SchemaIdentifier is { } sch)
            {
                parts.Add(Doc.Text(ctx.Identifiers.FormatIdentifier(sch, TsqlIdentifierRole.Schema)));
                parts.Add(Doc.Text("."));
            }
            if (sqlType.Name?.BaseIdentifier is { } baseId)
            {
                parts.Add(Doc.Text(ctx.Identifiers.FormatIdentifier(baseId, TsqlIdentifierRole.DataType)));
            }
            else
            {
                parts.Add(Doc.Text(ctx.Casing.DataType(sqlType.SqlDataTypeOption.ToString(), isQuoted: false)));
            }

            if (sqlType.Parameters is { Count: > 0 })
            {
                var comma = ctx.InlineCommaSeparator();
                parts.Add(Doc.Text("("));
                for (var i = 0; i < sqlType.Parameters.Count; i++)
                {
                    if (i > 0) parts.Add(Doc.Text(comma));
                    parts.Add(FormatScalar(sqlType.Parameters[i], scope: null));
                }
                parts.Add(Doc.Text(")"));
            }
            return Doc.Concat(parts);
        }

        if (dataType is UserDataTypeReference udt)
        {
            var parts = new List<Doc>();
            if (udt.Name?.SchemaIdentifier is { } sch)
            {
                parts.Add(Doc.Text(ctx.Identifiers.FormatIdentifier(sch, TsqlIdentifierRole.Schema)));
                parts.Add(Doc.Text("."));
            }
            if (udt.Name?.BaseIdentifier is { } baseId)
            {
                // Apply typeCase only to built-in system types that ScriptDom surfaces as UserDataTypeReference
                // (sysname, xml, geography, geometry, hierarchyid); preserve the exact case of user-defined types!
                var isSystemUdt = (udt.Name.SchemaIdentifier is null
                        || udt.Name.SchemaIdentifier.Value.Equals("sys", StringComparison.OrdinalIgnoreCase))
                    && udt.Name.DatabaseIdentifier is null
                    && udt.Name.ServerIdentifier is null
                    && IsScriptDomSystemUdt(baseId.Value);
                parts.Add(Doc.Text(ctx.Identifiers.FormatIdentifier(
                    baseId,
                    isSystemUdt ? TsqlIdentifierRole.DataType : TsqlIdentifierRole.Other)));
            }
            if (udt.Parameters is { Count: > 0 })
            {
                var comma = ctx.InlineCommaSeparator();
                parts.Add(Doc.Text("("));
                for (var i = 0; i < udt.Parameters.Count; i++)
                {
                    if (i > 0) parts.Add(Doc.Text(comma));
                    parts.Add(FormatScalar(udt.Parameters[i], scope: null));
                }
                parts.Add(Doc.Text(")"));
            }
            return Doc.Concat(parts);
        }

        if (dataType is XmlDataTypeReference xmlType)
        {
            var xmlTok = ctx.Stream[xmlType.FirstTokenIndex];
            var isQuotedXml = xmlTok.TokenType is TSqlTokenType.QuotedIdentifier or TSqlTokenType.AsciiStringOrQuotedIdentifier;
            var xmlText = isQuotedXml
                ? (xmlTok.Text ?? "xml")
                : ctx.Casing.DataType(xmlTok.Text ?? "xml", isQuoted: false);
            if (xmlType.LastTokenIndex > xmlType.FirstTokenIndex)
            {
                var tail = ctx.EmitTokenRangePreserving(xmlType.FirstTokenIndex + 1, xmlType.LastTokenIndex, preserveOriginalLineBreaks: false);
                return Doc.Concat(Doc.Text(xmlText), tail);
            }
            return Doc.Text(xmlText);
        }

        return ctx.EmitFragmentTokensPreserving(dataType, preserveOriginalLineBreaks: false);
    }

    private static bool IsScriptDomSystemUdt(string name) =>
        name.Equals("sysname", StringComparison.OrdinalIgnoreCase)
        || name.Equals("xml", StringComparison.OrdinalIgnoreCase)
        || name.Equals("geography", StringComparison.OrdinalIgnoreCase)
        || name.Equals("geometry", StringComparison.OrdinalIgnoreCase)
        || name.Equals("hierarchyid", StringComparison.OrdinalIgnoreCase);

    public Doc FormatOverClause(OverClause over, TsqlQueryScope? scope, int knownOverTokIdx = -1)
    {
        var overTokIdx = knownOverTokIdx >= 0 ? knownOverTokIdx : over.FirstTokenIndex;
        if (overTokIdx >= 0 && overTokIdx < ctx.Stream.Count && ctx.Stream[overTokIdx].TokenType != TSqlTokenType.Over)
        {
            var cur = overTokIdx;
            for (var step = 0; step < 3 && cur > 0; step++)
            {
                cur = ctx.Stream.FindPrevCodeToken(cur - 1);
                if (cur < 0) break;
                if (ctx.Stream[cur].TokenType == TSqlTokenType.Over)
                {
                    overTokIdx = cur;
                    break;
                }
            }
        }
        var overKw = ctx.KwAt(overTokIdx, "OVER");
        var openParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, overTokIdx + 1, Math.Max(over.LastTokenIndex, overTokIdx + 16));
        var closeParenIdx = openParenIdx >= 0 ? FindMatchingCloseParen(openParenIdx, ctx.Stream.Count - 1) : over.LastTokenIndex;
        var overEndIdx = closeParenIdx >= 0 ? closeParenIdx : over.LastTokenIndex;
        var gap = ctx.KwBeforeParenGap(overTokIdx, openParenIdx);

        if (over.WindowName is not null && (over.Partitions is null || over.Partitions.Count == 0) && over.OrderByClause is null && over.WindowFrameClause is null)
        {
            return Doc.Text($"{overKw} {ctx.Identifiers.FormatIdentifier(over.WindowName, TsqlIdentifierRole.Other)}");
        }

        var clauses = new List<(Doc Body, int FirstTok, int LastTok, IReadOnlyList<TsqlCommentInfo> Leading, TsqlCommentInfo? Trail)>();
        var cursor = openParenIdx + 1;

        if (over.WindowName is not null)
        {
            var lead = ctx.Stream.TakeLeadingComments(cursor, over.WindowName.FirstTokenIndex);
            var trail = ctx.Stream.TryTakeTrailingLineComment(over.WindowName.LastTokenIndex, over.LastTokenIndex);
            clauses.Add((Doc.Text(ctx.Identifiers.FormatIdentifier(over.WindowName, TsqlIdentifierRole.Other)), over.WindowName.FirstTokenIndex, over.WindowName.LastTokenIndex, lead, trail));
            cursor = over.WindowName.LastTokenIndex + 1;
        }
        if (over.Partitions is { Count: > 0 })
        {
            var partIdx = ctx.Stream.FindWordTokenIndex("PARTITION", cursor, over.Partitions[0].FirstTokenIndex - 1);
            var clauseStart = partIdx >= 0 ? partIdx : over.Partitions[0].FirstTokenIndex;
            var lead = ctx.Stream.TakeLeadingComments(cursor, clauseStart);
            var comma = ctx.InlineCommaSeparator();
            var partKw = partIdx >= 0 ? ctx.KwAt(partIdx, "PARTITION") : ctx.KwWord("PARTITION", cursor, over.Partitions[0].FirstTokenIndex - 1);
            var byKw = ctx.Kw(TSqlTokenType.By, cursor, over.Partitions[0].FirstTokenIndex - 1, "BY");
            var pParts = new List<Doc> { Doc.Text($"{partKw} {byKw} ") };
            for (var i = 0; i < over.Partitions.Count; i++)
            {
                if (i > 0) pParts.Add(Doc.Text(comma));
                pParts.Add(FormatScalar(over.Partitions[i], scope));
            }
            var lastTok = over.Partitions[^1].LastTokenIndex;
            var trail = ctx.Stream.TryTakeTrailingLineComment(lastTok, over.LastTokenIndex);
            clauses.Add((Doc.Concat(pParts), clauseStart, lastTok, lead, trail));
            cursor = lastTok + 1;
        }
        if (over.OrderByClause is not null)
        {
            var lead = ctx.Stream.TakeLeadingComments(cursor, over.OrderByClause.FirstTokenIndex);
            var trail = ctx.Stream.TryTakeTrailingLineComment(over.OrderByClause.LastTokenIndex, over.LastTokenIndex);
            clauses.Add((FormatOrderByElementsInline(over.OrderByClause, scope), over.OrderByClause.FirstTokenIndex, over.OrderByClause.LastTokenIndex, lead, trail));
            cursor = over.OrderByClause.LastTokenIndex + 1;
        }
        if (over.WindowFrameClause is not null)
        {
            var lead = ctx.Stream.TakeLeadingComments(cursor, over.WindowFrameClause.FirstTokenIndex);
            var trail = ctx.Stream.TryTakeTrailingLineComment(over.WindowFrameClause.LastTokenIndex, over.LastTokenIndex);
            clauses.Add((FormatWindowFrame(over.WindowFrameClause, scope), over.WindowFrameClause.FirstTokenIndex, over.WindowFrameClause.LastTokenIndex, lead, trail));
            cursor = over.WindowFrameClause.LastTokenIndex + 1;
        }

        var trailingBeforeClose = ctx.Stream.TakeLeadingComments(cursor, overEndIdx);
        if (clauses.Count == 0 && trailingBeforeClose.Count == 0)
            return Doc.Text($"{overKw}{gap}()");

        var mode = ctx.Options.WindowLayout;
        var hasComments = trailingBeforeClose.Count > 0
            || clauses.Any(c => c.Leading.Count > 0 || c.Trail is not null)
            || ctx.Stream.HasCommentsInRange(over.FirstTokenIndex, overEndIdx);
        var forceBreak = mode == "alwaysBreak"
            || (mode == "breakOverN" && clauses.Count > 1)
            || (mode == "respectFirstBreak" && openParenIdx >= 0 && ctx.Stream.HasNewlineBetween(openParenIdx, overEndIdx))
            || (mode == "preserve" && ctx.Stream.HasNewlineBetween(over.FirstTokenIndex, overEndIdx))
            || hasComments;

        if (mode == "inline" && !hasComments)
        {
            return Doc.Concat(
                Doc.Text($"{overKw}{gap}("),
                JoinWith(clauses.Select(c => c.Body).ToList(), Doc.Text(" ")),
                Doc.Text(")"));
        }

        if (forceBreak)
        {
            var innerLines = new List<Doc>();
            for (var i = 0; i < clauses.Count; i++)
            {
                var c = clauses[i];
                if (i > 0) innerLines.Add(Doc.HardLine);
                foreach (var lc in c.Leading)
                {
                    innerLines.Add(TsqlDocContext.CommentDoc(lc));
                    innerLines.Add(Doc.HardLine);
                }
                innerLines.Add(c.Body);
                if (c.Trail is { } tr)
                    innerLines.Add(ctx.TrailingCommentDoc(tr));
            }
            foreach (var tc in trailingBeforeClose)
            {
                if (innerLines.Count > 0) innerLines.Add(Doc.HardLine);
                innerLines.Add(TsqlDocContext.CommentDoc(tc));
            }
            return Doc.Concat(
                Doc.Text($"{overKw}{gap}("),
                Doc.Indent(Doc.Concat(Doc.HardLine, Doc.Concat(innerLines))),
                Doc.HardLine,
                Doc.Text(")"));
        }

        // inlineIfFits
        return Doc.Group(Doc.Concat(
            Doc.Text($"{overKw}{gap}("),
            Doc.Indent(Doc.Concat(Doc.SoftLine, JoinWith(clauses.Select(c => c.Body).ToList(), Doc.Line))),
            Doc.SoftLine,
            Doc.Text(")")));
    }

    public Doc FormatWindowFrame(WindowFrameClause frame, TsqlQueryScope? scope)
    {
        var typeKw = ctx.KwWord(frame.WindowFrameType == WindowFrameType.Range ? "RANGE" : "ROWS", frame.FirstTokenIndex, frame.Top.FirstTokenIndex - 1);
        if (frame.Bottom is null)
            return Doc.Concat(Doc.Text(typeKw + " "), FormatWindowDelimiter(frame.Top, scope));

        var betweenKw = ctx.Kw(TSqlTokenType.Between, frame.FirstTokenIndex, frame.Top.FirstTokenIndex - 1, "BETWEEN");
        var andKw = ctx.Kw(TSqlTokenType.And, frame.Top.LastTokenIndex + 1, frame.Bottom.FirstTokenIndex - 1, "AND");
        return Doc.Concat(
            Doc.Text($"{typeKw} {betweenKw} "),
            FormatWindowDelimiter(frame.Top, scope),
            Doc.Text($" {andKw} "),
            FormatWindowDelimiter(frame.Bottom, scope));
    }

    private Doc FormatWindowDelimiter(WindowDelimiter delim, TsqlQueryScope? scope) => delim.WindowDelimiterType switch
    {
        WindowDelimiterType.CurrentRow => Doc.Text(ctx.KwPhrase(delim.FirstTokenIndex, delim.LastTokenIndex, "CURRENT ROW")),
        WindowDelimiterType.UnboundedPreceding => Doc.Text(ctx.KwPhrase(delim.FirstTokenIndex, delim.LastTokenIndex, "UNBOUNDED PRECEDING")),
        WindowDelimiterType.UnboundedFollowing => Doc.Text(ctx.KwPhrase(delim.FirstTokenIndex, delim.LastTokenIndex, "UNBOUNDED FOLLOWING")),
        WindowDelimiterType.ValuePreceding => Doc.Concat(FormatScalar(delim.OffsetValue, scope), Doc.Text(" " + ctx.KwWord("PRECEDING", delim.OffsetValue.LastTokenIndex + 1, delim.LastTokenIndex))),
        WindowDelimiterType.ValueFollowing => Doc.Concat(FormatScalar(delim.OffsetValue, scope), Doc.Text(" " + ctx.KwWord("FOLLOWING", delim.OffsetValue.LastTokenIndex + 1, delim.LastTokenIndex))),
        _ => ctx.EmitFragmentTokensPreserving(delim, preserveOriginalLineBreaks: false)
    };

    public Doc FormatOrderByElementsInline(OrderByClause orderBy, TsqlQueryScope? scope)
    {
        var comma = ctx.InlineCommaSeparator();
        var orderKw = ctx.Kw(TSqlTokenType.Order, orderBy.FirstTokenIndex, orderBy.LastTokenIndex, "ORDER");
        var byKw = ctx.Kw(TSqlTokenType.By, orderBy.FirstTokenIndex, orderBy.LastTokenIndex, "BY");
        if (orderBy.All)
        {
            var allKw = ctx.Kw(TSqlTokenType.All, orderBy.FirstTokenIndex, orderBy.LastTokenIndex, "ALL");
            var sortPart = orderBy.AllSortOrder switch
            {
                SortOrder.Ascending => " " + ctx.Kw(TSqlTokenType.Asc, orderBy.FirstTokenIndex, orderBy.LastTokenIndex, "ASC"),
                SortOrder.Descending => " " + ctx.Kw(TSqlTokenType.Desc, orderBy.FirstTokenIndex, orderBy.LastTokenIndex, "DESC"),
                _ => ""
            };
            return Doc.Text($"{orderKw} {byKw} {allKw}{sortPart}");
        }
        var parts = new List<Doc> { Doc.Text($"{orderKw} {byKw} ") };
        for (var i = 0; i < orderBy.OrderByElements.Count; i++)
        {
            if (i > 0) parts.Add(Doc.Text(comma));
            parts.Add(FormatSortElement(orderBy.OrderByElements[i], scope));
        }
        return Doc.Concat(parts);
    }

    public Doc FormatSortElement(
        ExpressionWithSortOrder elem,
        TsqlQueryScope? scope,
        IReadOnlySet<string>? orderBySelectAliases = null)
    {
        Doc exprDoc;
        if (orderBySelectAliases is { Count: > 0 }
            && elem.Expression is ColumnReferenceExpression { ColumnType: ColumnType.Regular, MultiPartIdentifier.Identifiers.Count: 1 } colRef
            && orderBySelectAliases.Contains(colRef.MultiPartIdentifier.Identifiers[0].Value))
        {
            // SQL Server resolves a bare ORDER BY identifier against select-list aliases first;
            // never qualify it with a FROM table prefix, while still preserving any trailing COLLATE clause.
            exprDoc = Doc.Text(ctx.Identifiers.FormatIdentifier(colRef.MultiPartIdentifier.Identifiers[0], TsqlIdentifierRole.Alias));
            if (colRef.Collation is not null)
            {
                var collateKw = ctx.Kw(TSqlTokenType.Collate, colRef.FirstTokenIndex, colRef.Collation.FirstTokenIndex - 1, "COLLATE");
                var collationText = TsqlIdentifierRules.RawIdentifierText(colRef.Collation);
                exprDoc = Doc.Concat(exprDoc, Doc.Text($" {collateKw} {collationText}"));
            }
        }
        else
        {
            exprDoc = FormatScalar(elem.Expression, scope);
        }
        if (elem.SortOrder == SortOrder.Descending)
            return Doc.Concat(exprDoc, Doc.Text(" " + ctx.Kw(TSqlTokenType.Desc, elem.Expression.LastTokenIndex + 1, elem.LastTokenIndex, "DESC")));

        if (elem.SortOrder == SortOrder.Ascending)
        {
            if (ctx.Classes.Normalize && ctx.IsRuleEnabled("explicitAsc") && ctx.Options.ExplicitAsc == "omit")
            {
                var ascTokIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Asc, elem.Expression.LastTokenIndex + 1, elem.LastTokenIndex);
                var rawAsc = ascTokIdx >= 0 ? (ctx.Stream[ascTokIdx].Text ?? "ASC") : "ASC";
                ctx.DeclaredEdits.Add(new DeclaredTokenEdit("normalize", "explicitAsc", rawAsc, null));
                return exprDoc;
            }
            return Doc.Concat(exprDoc, Doc.Text(" " + ctx.Kw(TSqlTokenType.Asc, elem.Expression.LastTokenIndex + 1, elem.LastTokenIndex, "ASC")));
        }

        // NotSpecified
        if (ctx.Classes.Normalize && ctx.IsRuleEnabled("explicitAsc") && ctx.Options.ExplicitAsc == "always")
        {
            var ascKw = ctx.Casing.Keyword("ASC", isInserted: true);
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("normalize", "explicitAsc", null, ascKw));
            return Doc.Concat(exprDoc, Doc.Text(" " + ascKw));
        }
        return exprDoc;
    }

    // ── CASE Expressions ──

    private sealed record CaseBranchItem(
        string WhenKw,
        string ThenKw,
        Doc WhenDoc,
        Doc ThenDoc,
        IReadOnlyList<TsqlCommentInfo> LeadingComments,
        TsqlCommentInfo? TrailingComment,
        bool HasBlankBefore,
        bool HasWhenTrail = false);

    private int FindLastTokenIndex(TSqlTokenType type, int minIdx, int maxIdx)
    {
        var lo = Math.Max(0, minIdx);
        var hi = Math.Min(maxIdx, ctx.Stream.Count - 1);
        for (var i = hi; i >= lo; i--)
        {
            if (ctx.Stream[i].TokenType == type) return i;
        }
        return -1;
    }

    private Doc FormatSearchedCase(SearchedCaseExpression sc, TsqlQueryScope? scope)
    {
        var caseKw = ctx.KwAt(sc.FirstTokenIndex, "CASE");
        var endSearchEnd = sc.Collation is not null ? sc.Collation.FirstTokenIndex - 1 : sc.LastTokenIndex;
        var endTokIdx = FindLastTokenIndex(TSqlTokenType.End, sc.FirstTokenIndex, endSearchEnd);
        if (endTokIdx < 0) endTokIdx = sc.LastTokenIndex;

        var elseIdx = sc.ElseExpression is not null
            ? ctx.Stream.FindTokenIndex(TSqlTokenType.Else, sc.WhenClauses[^1].LastTokenIndex + 1, sc.ElseExpression.FirstTokenIndex - 1)
            : -1;
        var elseKw = elseIdx >= 0 ? ctx.KwAt(elseIdx, "ELSE") : ctx.Kw(TSqlTokenType.Else, sc.FirstTokenIndex, endTokIdx, "ELSE");
        var endKw = ctx.KwAt(endTokIdx, "END");

        var hasNestedCase = sc.WhenClauses.Any(w => ContainsCase(w.WhenExpression) || ContainsCase(w.ThenExpression))
            || (sc.ElseExpression is not null && ContainsCase(sc.ElseExpression));
        var hasComments = ctx.Stream.HasCommentsInRange(sc.FirstTokenIndex, endTokIdx);

        var branches = new List<CaseBranchItem>(sc.WhenClauses.Count);
        var cursor = sc.FirstTokenIndex + 1;
        for (var i = 0; i < sc.WhenClauses.Count; i++)
        {
            var wc = sc.WhenClauses[i];
            var leading = ctx.Stream.TakeLeadingComments(cursor, wc.FirstTokenIndex);
            var hasBlank = i > 0 && ctx.Stream.CountBlankLinesBetween(sc.WhenClauses[i - 1].LastTokenIndex, wc.FirstTokenIndex) > 0;
            var wKw = ctx.KwAt(wc.FirstTokenIndex, "WHEN");
            var tKw = ctx.Kw(TSqlTokenType.Then, wc.WhenExpression.LastTokenIndex + 1, wc.ThenExpression.FirstTokenIndex - 1, "THEN");
            var wDoc = FormatBoolean(wc.WhenExpression, scope, allowMultiline: false);
            var whenTrail = ctx.Stream.TryTakeTrailingLineComment(wc.WhenExpression.LastTokenIndex, wc.ThenExpression.FirstTokenIndex);
            if (whenTrail is not null)
                wDoc = Doc.Concat(wDoc, Doc.LineSuffix(whenTrail.FormattedText, ctx.Options.TrailCommentGap, whenTrail.IsLineComment));
            var tDoc = FormatScalar(wc.ThenExpression, scope);
            var trail = ctx.Stream.TryTakeTrailingLineComment(wc.LastTokenIndex, endTokIdx);
            branches.Add(new CaseBranchItem(wKw, tKw, wDoc, tDoc, leading, trail, hasBlank, HasWhenTrail: whenTrail is not null));
            cursor = wc.LastTokenIndex + 1;
        }

        IReadOnlyList<TsqlCommentInfo> elseLeading = [];
        TsqlCommentInfo? elseTrail = null;
        Doc? elseDoc = null;
        if (sc.ElseExpression is not null)
        {
            var elseAnchor = elseIdx >= 0 ? elseIdx : sc.ElseExpression.FirstTokenIndex;
            elseLeading = ctx.Stream.TakeLeadingComments(cursor, elseAnchor);
            elseDoc = FormatScalar(sc.ElseExpression, scope);
            elseTrail = ctx.Stream.TryTakeTrailingLineComment(sc.ElseExpression.LastTokenIndex, endTokIdx);
            cursor = sc.ElseExpression.LastTokenIndex + 1;
        }
        var endLeading = ctx.Stream.TakeLeadingComments(cursor, endTokIdx);

        if (ctx.Options.InlineShortCase && !hasNestedCase && !hasComments && branches.Count <= 2)
        {
            var inline = BuildInlineCase(caseKw, null, elseKw, endKw, branches, elseDoc);
            if (SqlFormatCore.TryMeasureFlatWidth(inline, ctx.Options.CaseInlineMaxChars, ctx.Options.TabWidth, out _))
                return inline;
        }

        return BuildMultilineCase(caseKw, null, elseKw, endKw, branches, elseDoc, elseLeading, elseTrail, endLeading);
    }

    private Doc FormatSimpleCase(SimpleCaseExpression sc, TsqlQueryScope? scope)
    {
        var caseKw = ctx.KwAt(sc.FirstTokenIndex, "CASE");
        var endSearchEnd = sc.Collation is not null ? sc.Collation.FirstTokenIndex - 1 : sc.LastTokenIndex;
        var endTokIdx = FindLastTokenIndex(TSqlTokenType.End, sc.FirstTokenIndex, endSearchEnd);
        if (endTokIdx < 0) endTokIdx = sc.LastTokenIndex;

        var elseIdx = sc.ElseExpression is not null
            ? ctx.Stream.FindTokenIndex(TSqlTokenType.Else, sc.WhenClauses[^1].LastTokenIndex + 1, sc.ElseExpression.FirstTokenIndex - 1)
            : -1;
        var elseKw = elseIdx >= 0 ? ctx.KwAt(elseIdx, "ELSE") : ctx.Kw(TSqlTokenType.Else, sc.FirstTokenIndex, endTokIdx, "ELSE");
        var endKw = ctx.KwAt(endTokIdx, "END");

        var inputDoc = FormatScalar(sc.InputExpression, scope);
        var hasNestedCase = ContainsCase(sc.InputExpression)
            || sc.WhenClauses.Any(w => ContainsCase(w.WhenExpression) || ContainsCase(w.ThenExpression))
            || (sc.ElseExpression is not null && ContainsCase(sc.ElseExpression));
        var hasComments = ctx.Stream.HasCommentsInRange(sc.FirstTokenIndex, endTokIdx);

        var branches = new List<CaseBranchItem>(sc.WhenClauses.Count);
        var cursor = sc.InputExpression.LastTokenIndex + 1;
        for (var i = 0; i < sc.WhenClauses.Count; i++)
        {
            var wc = sc.WhenClauses[i];
            var leading = ctx.Stream.TakeLeadingComments(cursor, wc.FirstTokenIndex);
            var hasBlank = i > 0 && ctx.Stream.CountBlankLinesBetween(sc.WhenClauses[i - 1].LastTokenIndex, wc.FirstTokenIndex) > 0;
            var wKw = ctx.KwAt(wc.FirstTokenIndex, "WHEN");
            var tKw = ctx.Kw(TSqlTokenType.Then, wc.WhenExpression.LastTokenIndex + 1, wc.ThenExpression.FirstTokenIndex - 1, "THEN");
            var wDoc = FormatScalar(wc.WhenExpression, scope);
            var whenTrail = ctx.Stream.TryTakeTrailingLineComment(wc.WhenExpression.LastTokenIndex, wc.ThenExpression.FirstTokenIndex);
            if (whenTrail is not null)
                wDoc = Doc.Concat(wDoc, Doc.LineSuffix(whenTrail.FormattedText, ctx.Options.TrailCommentGap, whenTrail.IsLineComment));
            var tDoc = FormatScalar(wc.ThenExpression, scope);
            var trail = ctx.Stream.TryTakeTrailingLineComment(wc.LastTokenIndex, endTokIdx);
            branches.Add(new CaseBranchItem(wKw, tKw, wDoc, tDoc, leading, trail, hasBlank, HasWhenTrail: whenTrail is not null));
            cursor = wc.LastTokenIndex + 1;
        }

        IReadOnlyList<TsqlCommentInfo> elseLeading = [];
        TsqlCommentInfo? elseTrail = null;
        Doc? elseDoc = null;
        if (sc.ElseExpression is not null)
        {
            var elseAnchor = elseIdx >= 0 ? elseIdx : sc.ElseExpression.FirstTokenIndex;
            elseLeading = ctx.Stream.TakeLeadingComments(cursor, elseAnchor);
            elseDoc = FormatScalar(sc.ElseExpression, scope);
            elseTrail = ctx.Stream.TryTakeTrailingLineComment(sc.ElseExpression.LastTokenIndex, endTokIdx);
            cursor = sc.ElseExpression.LastTokenIndex + 1;
        }
        var endLeading = ctx.Stream.TakeLeadingComments(cursor, endTokIdx);

        if (ctx.Options.InlineShortCase && !hasNestedCase && !hasComments && branches.Count <= 2)
        {
            var inline = BuildInlineCase(caseKw, inputDoc, elseKw, endKw, branches, elseDoc);
            if (SqlFormatCore.TryMeasureFlatWidth(inline, ctx.Options.CaseInlineMaxChars, ctx.Options.TabWidth, out _))
                return inline;
        }

        return BuildMultilineCase(caseKw, inputDoc, elseKw, endKw, branches, elseDoc, elseLeading, elseTrail, endLeading);
    }

    private static Doc BuildInlineCase(
        string caseKw,
        Doc? inputDoc,
        string elseKw,
        string endKw,
        List<CaseBranchItem> branches,
        Doc? elseDoc)
    {
        var parts = new List<Doc> { Doc.Text(caseKw) };
        if (inputDoc is not null) { parts.Add(Doc.Text(" ")); parts.Add(inputDoc); }
        foreach (var b in branches)
        {
            parts.Add(Doc.Text($" {b.WhenKw} "));
            parts.Add(b.WhenDoc);
            parts.Add(Doc.Text($" {b.ThenKw} "));
            parts.Add(b.ThenDoc);
        }
        if (elseDoc is not null)
        {
            parts.Add(Doc.Text($" {elseKw} "));
            parts.Add(elseDoc);
        }
        parts.Add(Doc.Text($" {endKw}"));
        return Doc.Concat(parts);
    }

    private Doc BuildMultilineCase(
        string caseKw,
        Doc? inputDoc,
        string elseKw,
        string endKw,
        List<CaseBranchItem> branches,
        Doc? elseDoc,
        IReadOnlyList<TsqlCommentInfo> elseLeading,
        TsqlCommentInfo? elseTrail,
        IReadOnlyList<TsqlCommentInfo> endLeading)
    {
        var bodyLines = new List<Doc>();
        var canAlignThen = ctx.Options.AlignCaseThen
            && branches.Count > 1
            && branches.All(c => !c.WhenDoc.HasForcedBreak && !c.HasWhenTrail && !c.ThenDoc.HasForcedBreak);

        if (canAlignThen)
        {
            var rows = new List<AlignRow>(branches.Count + 4);
            for (var i = 0; i < branches.Count; i++)
            {
                var b = branches[i];
                if (b.HasBlankBefore && ctx.Options.MaxBlankLines > 0)
                    rows.Add(new AlignBreakRow(IsBlankLine: true));
                foreach (var lc in b.LeadingComments)
                {
                    rows.Add(new AlignBreakRow(IsBlankLine: false));
                    rows.Add(new AlignDataRow(lc.FormattedText, "", ""));
                    rows.Add(new AlignBreakRow(IsBlankLine: false));
                }
                rows.Add(new AlignDataRow($"{b.WhenKw} {ctx.PrintInline(b.WhenDoc)}", b.ThenKw, ctx.PrintInline(b.ThenDoc), b.TrailingComment?.FormattedText, ctx.Options.TrailCommentGap));
            }
            bodyLines.Add(Doc.AlignTable(rows));
        }
        else
        {
            for (var i = 0; i < branches.Count; i++)
            {
                var b = branches[i];
                if (i > 0)
                    bodyLines.Add(b.HasBlankBefore && ctx.Options.MaxBlankLines > 0 ? Doc.BlankLines(1) : Doc.HardLine);
                foreach (var lc in b.LeadingComments)
                {
                    bodyLines.Add(Doc.Text(lc.FormattedText, lc.IsLineComment));
                    bodyLines.Add(Doc.HardLine);
                }
                bodyLines.Add((b.WhenDoc.HasForcedBreak || b.HasWhenTrail)
                    ? Doc.Concat(Doc.Text(b.WhenKw + " "), b.WhenDoc, Doc.Indent(Doc.Concat(Doc.HardLine, Doc.Text(b.ThenKw + " "), b.ThenDoc)))
                    : Doc.Concat(Doc.Text(b.WhenKw + " "), b.WhenDoc, Doc.Text(" " + b.ThenKw + " "), b.ThenDoc));
                if (b.TrailingComment is { } tr)
                    bodyLines.Add(Doc.LineSuffix(tr.FormattedText, ctx.Options.TrailCommentGap, tr.IsLineComment));
            }
        }

        if (elseDoc is not null)
        {
            bodyLines.Add(Doc.HardLine);
            foreach (var lc in elseLeading)
            {
                bodyLines.Add(Doc.Text(lc.FormattedText, lc.IsLineComment));
                bodyLines.Add(Doc.HardLine);
            }
            bodyLines.Add(Doc.Concat(Doc.Text(elseKw + " "), elseDoc));
            if (elseTrail is { } et)
                bodyLines.Add(Doc.LineSuffix(et.FormattedText, ctx.Options.TrailCommentGap, et.IsLineComment));
        }

        foreach (var lc in endLeading)
        {
            bodyLines.Add(Doc.HardLine);
            bodyLines.Add(TsqlDocContext.CommentDoc(lc));
        }

        var header = inputDoc is not null ? Doc.Concat(Doc.Text(caseKw + " "), inputDoc) : Doc.Text(caseKw);
        var indentWhen = ctx.Options.IndentCase && ctx.Options.CaseWhenAlign == "indent";
        var body = indentWhen
            ? Doc.Indent(Doc.Concat(Doc.HardLine, Doc.Concat(bodyLines)))
            : Doc.Concat(Doc.HardLine, Doc.Concat(bodyLines));

        return Doc.Concat(header, body, Doc.HardLine, Doc.Text(endKw));
    }

    private bool ContainsCase(TSqlFragment? frag)
    {
        if (frag is null) return false;
        if (frag is CaseExpression) return true;
        if (frag.FirstTokenIndex < 0 || frag.LastTokenIndex < frag.FirstTokenIndex) return false;
        var hi = Math.Min(frag.LastTokenIndex, ctx.Stream.Count - 1);
        for (var i = frag.FirstTokenIndex; i <= hi; i++)
        {
            if (ctx.Stream[i].TokenType == TSqlTokenType.Case)
                return true;
        }
        return false;
    }

    // ── Boolean Expressions & Predicates ──

    public Doc FormatBoolean(
        BooleanExpression? expr,
        TsqlQueryScope? scope,
        bool allowMultiline = true,
        bool forceLeadingBool = false,
        string? customAndPolicy = null,
        string? customOrPolicy = null)
    {
        if (expr is null) return Doc.Empty;
        ctx.CancellationToken.ThrowIfCancellationRequested();
        if (ctx.Depth >= TsqlDocContext.MaxRecursionDepth)
            return ctx.EmitFragmentTokensPreserving(expr);

        ctx.Depth++;
        try
        {
            return expr switch
            {
                BooleanBinaryExpression bin => FormatBooleanBinary(bin, scope, allowMultiline, forceLeadingBool, customAndPolicy, customOrPolicy),
                BooleanComparisonExpression cmp => FormatComparison(cmp, scope),
                BooleanParenthesisExpression paren => FormatBooleanParen(paren, scope, allowMultiline),
                BooleanNotExpression notExpr => Doc.Concat(Doc.Text(ctx.KwAt(notExpr.FirstTokenIndex, "NOT") + " "), FormatBoolean(notExpr.Expression, scope, allowMultiline)),
                BooleanIsNullExpression isNull => FormatIsNull(isNull, scope),
                BooleanTernaryExpression between => FormatBetween(between, scope),
                InPredicate inPred => FormatInPredicate(inPred, scope),
                LikePredicate like => FormatLikePredicate(like, scope),
                ExistsPredicate exists => FormatExistsPredicate(exists, scope),
                SubqueryComparisonPredicate subCmp => FormatSubqueryComparison(subCmp, scope),
                GraphMatchPredicate matchPred => FormatGraphMatchPredicate(matchPred),
                _ => ctx.EmitFragmentTokensPreserving(expr, preserveOriginalLineBreaks: false)
            };
        }
        finally
        {
            ctx.Depth--;
        }
    }

    private Doc FormatBooleanBinary(
        BooleanBinaryExpression root,
        TsqlQueryScope? scope,
        bool allowMultiline,
        bool forceLeadingBool,
        string? customAndPolicy,
        string? customOrPolicy = null)
    {
        var items = new List<(string? Op, BooleanExpression Expr)>();
        FlattenSameChain(root, items);

        if (!allowMultiline)
        {
            var inlineParts = new List<Doc>();
            for (var i = 0; i < items.Count; i++)
            {
                if (items[i].Op is { } op)
                {
                    var opKw = FindChainOpKw(items[i - 1].Expr.LastTokenIndex, items[i].Expr.FirstTokenIndex, op);
                    inlineParts.Add(Doc.Text(" " + opKw + " "));
                }
                inlineParts.Add(FormatBoolean(items[i].Expr, scope, allowMultiline: false));
            }
            return Doc.Concat(inlineParts);
        }

        var isOrChain = root.BinaryExpressionType == BooleanBinaryExpressionType.Or;
        var breakPolicy = isOrChain ? (customOrPolicy ?? ctx.Options.OrBreakPolicy) : (customAndPolicy ?? ctx.Options.AndBreakPolicy);
        var boolPos = forceLeadingBool ? "before" : ctx.Options.BoolPos;
        if (boolPos == "preserve")
        {
            // Infer from first operator's line position
            var firstExprEnd = items[0].Expr.LastTokenIndex;
            var secondExprStart = items[1].Expr.FirstTokenIndex;
            var opType = isOrChain ? TSqlTokenType.Or : TSqlTokenType.And;
            var opIdx = ctx.Stream.FindTokenIndex(opType, firstExprEnd + 1, secondExprStart - 1);
            boolPos = (opIdx >= 0 && ctx.Stream.HasNewlineBetween(opIdx, secondExprStart)) ? "after" : "before";
        }

        var hasInteriorComments = ctx.Stream.HasCommentsInRange(root.FirstTokenIndex, root.LastTokenIndex);
        var forceBreak = breakPolicy == "alwaysBreak"
            || (breakPolicy == "breakOverN" && items.Count > 2)
            || (breakPolicy == "respectFirstBreak" && items.Count >= 2 && ctx.Stream.HasNewlineBetween(items[0].Expr.LastTokenIndex, items[1].Expr.FirstTokenIndex))
            || hasInteriorComments;

        if (breakPolicy == "preserve")
        {
            var parts = new List<Doc>();
            TsqlCommentInfo? pendingPrevTrail = null;
            for (var i = 0; i < items.Count; i++)
            {
                var formatted = FormatBoolean(items[i].Expr, scope, allowMultiline: true, forceLeadingBool: forceLeadingBool);
                if (i == 0)
                {
                    parts.Add(formatted);
                    if (items.Count > 1 && ctx.Stream.TryTakeTrailingLineComment(items[i].Expr.LastTokenIndex, items[1].Expr.FirstTokenIndex) is { } firstTrail)
                    {
                        if (boolPos == "after")
                            pendingPrevTrail = firstTrail;
                        else
                            parts.Add(Doc.LineSuffix(firstTrail.FormattedText, ctx.Options.TrailCommentGap, firstTrail.IsLineComment));
                    }
                    continue;
                }
                var gapStart = items[i - 1].Expr.LastTokenIndex + 1;
                var gapEnd = items[i].Expr.FirstTokenIndex;
                var opKw = FindChainOpKw(items[i - 1].Expr.LastTokenIndex, items[i].Expr.FirstTokenIndex, items[i].Op!);
                TsqlCommentInfo? opTrail = null;
                if (boolPos == "after")
                {
                    var opIdx = ctx.Stream.FindWordTokenIndex(opKw, gapStart, gapEnd - 1);
                    if (opIdx >= 0)
                        opTrail = ctx.Stream.TryTakeTrailingLineComment(opIdx, gapEnd);
                }
                var betweenComments = ctx.Stream.TakeLeadingComments(gapStart, gapEnd);
                var broke = pendingPrevTrail is not null || opTrail is not null || betweenComments.Count > 0 || ctx.Stream.HasNewlineBetween(items[i - 1].Expr.LastTokenIndex, items[i].Expr.FirstTokenIndex);
                if (!broke)
                {
                    parts.Add(Doc.Text($" {opKw} "));
                    parts.Add(formatted);
                }
                else if (boolPos == "after")
                {
                    parts.Add(Doc.Text($" {opKw}"));
                    if (pendingPrevTrail is not null)
                    {
                        parts.Add(Doc.LineSuffix(pendingPrevTrail.FormattedText, ctx.Options.TrailCommentGap, pendingPrevTrail.IsLineComment));
                        pendingPrevTrail = null;
                    }
                    if (opTrail is not null)
                        parts.Add(Doc.LineSuffix(opTrail.FormattedText, ctx.Options.TrailCommentGap, opTrail.IsLineComment));
                    foreach (var c in betweenComments)
                    {
                        parts.Add(Doc.HardLine);
                        parts.Add(TsqlDocContext.CommentDoc(c));
                    }
                    parts.Add(Doc.HardLine);
                    parts.Add(formatted);
                }
                else
                {
                    foreach (var c in betweenComments)
                    {
                        parts.Add(Doc.HardLine);
                        parts.Add(TsqlDocContext.CommentDoc(c));
                    }
                    parts.Add(Doc.HardLine);
                    parts.Add(Doc.Text($"{opKw} "));
                    parts.Add(formatted);
                }
                if (i + 1 < items.Count && ctx.Stream.TryTakeTrailingLineComment(items[i].Expr.LastTokenIndex, items[i + 1].Expr.FirstTokenIndex) is { } trail)
                {
                    if (boolPos == "after")
                        pendingPrevTrail = trail;
                    else
                        parts.Add(Doc.LineSuffix(trail.FormattedText, ctx.Options.TrailCommentGap, trail.IsLineComment));
                }
            }
            return Doc.Concat(parts);
        }

        if (breakPolicy == "inline" && !hasInteriorComments)
        {
            var parts = new List<Doc>();
            for (var i = 0; i < items.Count; i++)
            {
                if (i > 0) parts.Add(Doc.Text($" {FindChainOpKw(items[i - 1].Expr.LastTokenIndex, items[i].Expr.FirstTokenIndex, items[i].Op!)} "));
                parts.Add(FormatBoolean(items[i].Expr, scope, allowMultiline: false));
            }
            return Doc.Concat(parts);
        }

        var lineDoc = forceBreak ? Doc.HardLine : Doc.Line;
        var chainParts = new List<Doc>();
        TsqlCommentInfo? pendingChainTrail = null;
        for (var i = 0; i < items.Count; i++)
        {
            var exprDoc = FormatBoolean(items[i].Expr, scope, allowMultiline: true, forceLeadingBool: forceLeadingBool);
            if (i == 0)
            {
                chainParts.Add(exprDoc);
                if (items.Count > 1 && ctx.Stream.TryTakeTrailingLineComment(items[0].Expr.LastTokenIndex, items[1].Expr.FirstTokenIndex) is { } firstTrail)
                {
                    if (boolPos == "after")
                        pendingChainTrail = firstTrail;
                    else
                        chainParts.Add(Doc.LineSuffix(firstTrail.FormattedText, ctx.Options.TrailCommentGap, firstTrail.IsLineComment));
                }
                continue;
            }
            var gapStart = items[i - 1].Expr.LastTokenIndex + 1;
            var gapEnd = items[i].Expr.FirstTokenIndex;
            var opKw = FindChainOpKw(items[i - 1].Expr.LastTokenIndex, items[i].Expr.FirstTokenIndex, items[i].Op!);
            TsqlCommentInfo? opTrail = null;
            if (boolPos == "after")
            {
                var opIdx = ctx.Stream.FindWordTokenIndex(opKw, gapStart, gapEnd - 1);
                if (opIdx >= 0)
                    opTrail = ctx.Stream.TryTakeTrailingLineComment(opIdx, gapEnd);
            }
            var betweenComments = ctx.Stream.TakeLeadingComments(gapStart, gapEnd);
            if (boolPos == "after")
            {
                chainParts.Add(Doc.Text($" {opKw}"));
                if (pendingChainTrail is not null)
                {
                    chainParts.Add(Doc.LineSuffix(pendingChainTrail.FormattedText, ctx.Options.TrailCommentGap, pendingChainTrail.IsLineComment));
                    pendingChainTrail = null;
                }
                if (opTrail is not null)
                    chainParts.Add(Doc.LineSuffix(opTrail.FormattedText, ctx.Options.TrailCommentGap, opTrail.IsLineComment));
                foreach (var c in betweenComments)
                {
                    chainParts.Add(Doc.HardLine);
                    chainParts.Add(Doc.Text(c.FormattedText, c.IsLineComment));
                }
                chainParts.Add(lineDoc);
                chainParts.Add(exprDoc);
            }
            else
            {
                foreach (var c in betweenComments)
                {
                    chainParts.Add(Doc.HardLine);
                    chainParts.Add(Doc.Text(c.FormattedText, c.IsLineComment));
                }
                chainParts.Add(lineDoc);
                chainParts.Add(Doc.Text($"{opKw} "));
                chainParts.Add(exprDoc);
            }
            if (i + 1 < items.Count && ctx.Stream.TryTakeTrailingLineComment(items[i].Expr.LastTokenIndex, items[i + 1].Expr.FirstTokenIndex) is { } trail)
            {
                if (boolPos == "after")
                    pendingChainTrail = trail;
                else
                    chainParts.Add(Doc.LineSuffix(trail.FormattedText, ctx.Options.TrailCommentGap, trail.IsLineComment));
            }
        }

        var combined = Doc.Concat(chainParts);
        return forceBreak ? combined : Doc.Group(combined);
    }

    private static void FlattenSameChain(BooleanBinaryExpression root, List<(string? Op, BooleanExpression Expr)> output)
    {
        var kind = root.BinaryExpressionType;
        var opStr = kind == BooleanBinaryExpressionType.Or ? "OR" : "AND";
        var stack = new Stack<BooleanExpression>();
        stack.Push(root);
        var first = true;
        while (stack.Count > 0)
        {
            var cur = stack.Pop();
            if (cur is BooleanBinaryExpression bin && bin.BinaryExpressionType == kind)
            {
                stack.Push(bin.SecondExpression);
                stack.Push(bin.FirstExpression);
            }
            else
            {
                output.Add((first ? null : opStr, cur));
                first = false;
            }
        }
    }

    internal bool TryFormatComparisonOp(BooleanComparisonType comparisonType, out string effectiveOp)
    {
        switch (comparisonType)
        {
            case BooleanComparisonType.Equals:
                effectiveOp = "=";
                return true;
            case BooleanComparisonType.GreaterThan:
                effectiveOp = ">";
                return true;
            case BooleanComparisonType.LessThan:
                effectiveOp = "<";
                return true;
            case BooleanComparisonType.GreaterThanOrEqualTo:
                effectiveOp = ">=";
                return true;
            case BooleanComparisonType.LessThanOrEqualTo:
                effectiveOp = "<=";
                return true;
            case BooleanComparisonType.NotEqualToBrackets:
                effectiveOp = ctx.NormalizeInequality("<>");
                return true;
            case BooleanComparisonType.NotEqualToExclamation:
                effectiveOp = ctx.NormalizeInequality("!=");
                return true;
            case BooleanComparisonType.NotLessThan:
                effectiveOp = "!<";
                return true;
            case BooleanComparisonType.NotGreaterThan:
                effectiveOp = "!>";
                return true;
            default:
                effectiveOp = "";
                return false;
        }
    }

    public Doc FormatComparison(BooleanComparisonExpression cmp, TsqlQueryScope? scope)
    {
        if (!TryFormatComparisonOp(cmp.ComparisonType, out var effectiveOp))
            return ctx.EmitFragmentTokensPreserving(cmp, preserveOriginalLineBreaks: false);

        var opTokIdx = ctx.Stream.FindNextCodeToken(cmp.FirstExpression.LastTokenIndex + 1, cmp.SecondExpression.FirstTokenIndex);

        var left = FormatScalar(cmp.FirstExpression, scope);
        var right = FormatScalar(cmp.SecondExpression, scope);
        return Doc.Concat(left, ctx.FormatBinaryOp(effectiveOp, "comparison", StartsWithUnaryMinus(cmp.SecondExpression), opTokIdx), right);
    }

    private Doc FormatBooleanParen(BooleanParenthesisExpression paren, TsqlQueryScope? scope, bool allowMultiline)
    {
        var openPad = ctx.ParenInsidePad(paren.FirstTokenIndex, isOpen: true);
        var closePad = ctx.ParenInsidePad(paren.LastTokenIndex, isOpen: false);

        if (allowMultiline && paren.Expression is BooleanBinaryExpression { BinaryExpressionType: BooleanBinaryExpressionType.Or })
        {
            var layout = ctx.Options.ParenOrLayout;
            if (layout == "alwaysBreak")
            {
                return Doc.Concat(
                    Doc.Text("("),
                    Doc.Indent(Doc.Concat(Doc.HardLine, FormatBoolean(paren.Expression, scope, allowMultiline: true))),
                    Doc.HardLine,
                    Doc.Text(")"));
            }
            if (layout == "inline")
            {
                return Doc.Concat(
                    Doc.Text("(" + openPad),
                    FormatBoolean(paren.Expression, scope, allowMultiline: false),
                    Doc.Text(closePad + ")"));
            }
            if (layout == "inlineIfFits")
            {
                return Doc.Group(Doc.Concat(
                    Doc.Text("(" + openPad),
                    Doc.Indent(Doc.Concat(Doc.SoftLine, FormatBoolean(paren.Expression, scope, allowMultiline: true, customOrPolicy: "inlineIfFits"))),
                    Doc.SoftLine,
                    Doc.Text(closePad + ")")));
            }
        }

        return Doc.Concat(
            Doc.Text("(" + openPad),
            FormatBoolean(paren.Expression, scope, allowMultiline: allowMultiline && ctx.Options.ParenOrLayout != "inline"),
            Doc.Text(closePad + ")"));
    }

    private string FindChainOpKw(int prevEnd, int nextStart, string op) =>
        ctx.Kw(op == "OR" ? TSqlTokenType.Or : TSqlTokenType.And, prevEnd + 1, nextStart - 1, op);

    public Doc FormatSynthesizedParenthesizedBoolean(BooleanExpression inner, TsqlQueryScope? scope, bool allowMultiline)
    {
        var openPad = ctx.Options.ParenSpace == "inside" ? " " : "";
        var closePad = openPad;
        if (allowMultiline && inner is BooleanBinaryExpression { BinaryExpressionType: BooleanBinaryExpressionType.Or })
        {
            var layout = ctx.Options.ParenOrLayout;
            if (layout == "alwaysBreak")
            {
                return Doc.Concat(
                    Doc.Text("("),
                    Doc.Indent(Doc.Concat(Doc.HardLine, FormatBoolean(inner, scope, allowMultiline: true))),
                    Doc.HardLine,
                    Doc.Text(")"));
            }
            if (layout == "inline")
            {
                return Doc.Concat(
                    Doc.Text("(" + openPad),
                    FormatBoolean(inner, scope, allowMultiline: false),
                    Doc.Text(closePad + ")"));
            }
            if (layout == "inlineIfFits")
            {
                return Doc.Group(Doc.Concat(
                    Doc.Text("(" + openPad),
                    Doc.Indent(Doc.Concat(Doc.SoftLine, FormatBoolean(inner, scope, allowMultiline: true, customOrPolicy: "inlineIfFits"))),
                    Doc.SoftLine,
                    Doc.Text(closePad + ")")));
            }
        }
        return Doc.Concat(
            Doc.Text("(" + openPad),
            FormatBoolean(inner, scope, allowMultiline: allowMultiline && ctx.Options.ParenOrLayout != "inline"),
            Doc.Text(closePad + ")"));
    }

    private Doc FormatIsNull(BooleanIsNullExpression isNull, TsqlQueryScope? scope)
    {
        // AST-role casing: `IS NULL` and `IS NOT NULL` follow `kwCase` (NOT `literalCase`).
        var start = isNull.Expression.LastTokenIndex + 1;
        var end = isNull.LastTokenIndex;
        var isKw = ctx.Kw(TSqlTokenType.Is, start, end, "IS");
        var nullKw = ctx.Kw(TSqlTokenType.Null, start, end, "NULL");
        var phrase = isNull.IsNot
            ? $"{isKw} {ctx.Kw(TSqlTokenType.Not, start, end, "NOT")} {nullKw}"
            : $"{isKw} {nullKw}";
        return Doc.Concat(FormatScalar(isNull.Expression, scope), Doc.Text(" " + phrase));
    }

    private Doc FormatBetween(BooleanTernaryExpression between, TsqlQueryScope? scope)
    {
        var isNot = between.TernaryExpressionType == BooleanTernaryExpressionType.NotBetween;
        var btwKw = ctx.Kw(TSqlTokenType.Between, between.FirstExpression.LastTokenIndex + 1, between.SecondExpression.FirstTokenIndex - 1, "BETWEEN");
        var kw = isNot
            ? $"{ctx.Kw(TSqlTokenType.Not, between.FirstExpression.LastTokenIndex + 1, between.SecondExpression.FirstTokenIndex - 1, "NOT")} {btwKw}"
            : btwKw;
        var andKw = ctx.Kw(TSqlTokenType.And, between.SecondExpression.LastTokenIndex + 1, between.ThirdExpression.FirstTokenIndex - 1, "AND");
        var first = FormatScalar(between.FirstExpression, scope);
        var second = FormatScalar(between.SecondExpression, scope);
        var third = FormatScalar(between.ThirdExpression, scope);

        var breakBetween = ctx.Options.BetweenInline == "breakAndIndent"
            || (ctx.Options.BetweenInline == "preserve" && ctx.Stream.HasNewlineBetween(between.SecondExpression.LastTokenIndex, between.ThirdExpression.FirstTokenIndex));

        if (breakBetween)
        {
            return Doc.Concat(
                first,
                Doc.Text($" {kw} "),
                second,
                Doc.Indent(Doc.Concat(Doc.HardLine, Doc.Text($"{andKw} "), third)));
        }

        return Doc.Concat(first, Doc.Text($" {kw} "), second, Doc.Text($" {andKw} "), third);
    }

    private Doc FormatInPredicate(InPredicate inPred, TsqlQueryScope? scope)
    {
        var lhs = FormatScalar(inPred.Expression, scope);
        var inTokIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.In, inPred.Expression.LastTokenIndex + 1, inPred.LastTokenIndex);
        var inWord = ctx.KwAt(inTokIdx, "IN");
        var inKw = inPred.NotDefined
            ? $"{ctx.Kw(TSqlTokenType.Not, inPred.Expression.LastTokenIndex + 1, inTokIdx - 1, "NOT")} {inWord}"
            : inWord;
        var openParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, Math.Max(inTokIdx + 1, inPred.FirstTokenIndex), inPred.LastTokenIndex);
        var gap = ctx.KwBeforeParenGap(inTokIdx, openParenIdx);

        if (inPred.Subquery is not null)
        {
            return Doc.Concat(lhs, Doc.Text($" {inKw}{gap}"), FormatSubquery(inPred.Subquery.QueryExpression, openParenIdx, inPred.LastTokenIndex, scope));
        }

        var closeParenIdx = openParenIdx >= 0 ? FindMatchingCloseParen(openParenIdx, inPred.LastTokenIndex) : inPred.LastTokenIndex;
        if (closeParenIdx < 0) closeParenIdx = inPred.LastTokenIndex;
        var cursor = openParenIdx >= 0 ? openParenIdx + 1 : inPred.FirstTokenIndex;
        var items = new List<TsqlListItem>(inPred.Values.Count);
        for (var i = 0; i < inPred.Values.Count; i++)
        {
            var val = inPred.Values[i];
            var leading = ctx.Stream.TakeCommentsInRange(cursor, val.FirstTokenIndex);
            var nextBound = i + 1 < inPred.Values.Count ? inPred.Values[i + 1].FirstTokenIndex : closeParenIdx;
            var trail = ctx.Stream.TryTakeTrailingCommentAfterOptionalComma(val.LastTokenIndex, nextBound)
                ?? ctx.Stream.TryTakeInlineBlockComment(val.LastTokenIndex, nextBound);
            items.Add(new TsqlListItem(FormatScalar(val, scope), val.FirstTokenIndex, val.LastTokenIndex, trail, leading));
            cursor = val.LastTokenIndex + 1;
        }
        var trailingInList = ctx.Stream.TakeCommentsInRange(cursor, closeParenIdx);

        var listDoc = ctx.FormatCanonicalList(
            items,
            ctx.Options.InListLayout,
            ctx.Options.InListBreakOverN,
            commaContext: "inList",
            openAnchorTokIdx: openParenIdx,
            allowFill: true);
        if (trailingInList.Count > 0)
        {
            var tParts = new List<Doc> { listDoc };
            foreach (var tc in trailingInList)
            {
                tParts.Add(Doc.HardLine);
                tParts.Add(TsqlDocContext.CommentDoc(tc));
            }
            listDoc = Doc.Concat(tParts);
        }

        if (ctx.Options.InListLayout == "inline" && !listDoc.HasForcedBreak)
        {
            return Doc.Concat(
                lhs,
                Doc.Text($" {inKw}{gap}("),
                listDoc,
                Doc.Text(")"));
        }

        if (ctx.Options.InListLayout == "fill" && !listDoc.HasForcedBreak)
        {
            return Doc.Concat(
                lhs,
                Doc.Text($" {inKw}{gap}("),
                Doc.Indent(listDoc),
                Doc.Text(")"));
        }

        if (listDoc.HasForcedBreak || ctx.Options.InListLayout == "alwaysBreak"
            || (ctx.Options.InListLayout == "breakOverN" && items.Count > ctx.Options.InListBreakOverN))
        {
            return Doc.Concat(
                lhs,
                Doc.Text($" {inKw}{gap}("),
                Doc.Indent(Doc.Concat(Doc.HardLine, listDoc)),
                Doc.HardLine,
                Doc.Text(")"));
        }

        return Doc.Group(Doc.Concat(
            lhs,
            Doc.Text($" {inKw}{gap}("),
            Doc.Indent(Doc.Concat(Doc.SoftLine, listDoc)),
            Doc.SoftLine,
            Doc.Text(")")));
    }

    private Doc FormatLikePredicate(LikePredicate like, TsqlQueryScope? scope)
    {
        var likeIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Like, like.FirstExpression.LastTokenIndex + 1, like.SecondExpression.FirstTokenIndex - 1);
        var likeWord = ctx.KwAt(likeIdx, "LIKE");
        var kw = like.NotDefined
            ? $"{ctx.Kw(TSqlTokenType.Not, like.FirstExpression.LastTokenIndex + 1, likeIdx - 1, "NOT")} {likeWord}"
            : likeWord;
        var parts = new List<Doc>
        {
            FormatScalar(like.FirstExpression, scope),
            Doc.Text($" {kw} "),
            FormatScalar(like.SecondExpression, scope)
        };
        if (like.EscapeExpression is not null)
        {
            parts.Add(Doc.Text(" " + ctx.Kw(TSqlTokenType.Escape, like.SecondExpression.LastTokenIndex + 1, like.EscapeExpression.FirstTokenIndex - 1, "ESCAPE") + " "));
            parts.Add(FormatScalar(like.EscapeExpression, scope));
        }
        return Doc.Concat(parts);
    }

    private Doc FormatExistsPredicate(ExistsPredicate exists, TsqlQueryScope? scope)
    {
        // In ScriptDom, ExistsPredicate.FirstTokenIndex can point to the `(` of Subquery rather than the
        // `EXISTS` keyword itself; locate the actual `TSqlTokenType.Exists` token safely.
        var existsTokIdx = -1;
        if (exists.FirstTokenIndex >= 0
            && exists.FirstTokenIndex < ctx.Stream.Count
            && ctx.Stream[exists.FirstTokenIndex].TokenType == TSqlTokenType.Exists)
        {
            existsTokIdx = exists.FirstTokenIndex;
        }
        else if (exists.FirstTokenIndex > 0)
        {
            var prev = ctx.Stream.FindPrevCodeToken(exists.FirstTokenIndex - 1);
            if (prev >= 0 && ctx.Stream[prev].TokenType == TSqlTokenType.Exists)
                existsTokIdx = prev;
        }

        var kw = existsTokIdx >= 0 ? ctx.KwAt(existsTokIdx, "EXISTS") : ctx.Casing.Keyword("EXISTS");
        var openParenIdx = exists.Subquery is not null && exists.Subquery.FirstTokenIndex >= 0
            ? ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, exists.Subquery.FirstTokenIndex, exists.Subquery.LastTokenIndex)
            : ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, existsTokIdx >= 0 ? existsTokIdx + 1 : exists.FirstTokenIndex, exists.LastTokenIndex);
        var gap = ctx.KwBeforeParenGap(existsTokIdx, openParenIdx);
        var closeParenIdx = exists.Subquery?.LastTokenIndex ?? exists.LastTokenIndex;
        return Doc.Concat(
            Doc.Text(kw + gap),
            FormatSubquery(exists.Subquery!.QueryExpression, openParenIdx, closeParenIdx, scope));
    }

    private Doc FormatSubqueryComparison(SubqueryComparisonPredicate subCmp, TsqlQueryScope? scope)
    {
        if (!TryFormatComparisonOp(subCmp.ComparisonType, out var op))
            return ctx.EmitFragmentTokensPreserving(subCmp, preserveOriginalLineBreaks: false);
        var qStart = subCmp.Expression.LastTokenIndex + 1;
        var qEnd = subCmp.Subquery.FirstTokenIndex - 1;
        string quantKw;
        if (subCmp.SubqueryComparisonPredicateType == SubqueryComparisonPredicateType.All)
        {
            quantKw = ctx.Kw(TSqlTokenType.All, qStart, qEnd, "ALL");
        }
        else
        {
            var someIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.Some, qStart, qEnd);
            quantKw = someIdx >= 0
                ? ctx.KwAt(someIdx, "SOME")
                : ctx.Kw(TSqlTokenType.Any, qStart, qEnd, "ANY");
        }
        var openParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, qStart, subCmp.Subquery.LastTokenIndex);
        return Doc.Concat(
            FormatScalar(subCmp.Expression, scope),
            ctx.FormatBinaryOp(op, "comparison", rightStartsWithUnaryMinus: false),
            Doc.Text(quantKw + ctx.KwBeforeParenGap(openParenIdx - 1, openParenIdx)),
            FormatSubquery(subCmp.Subquery.QueryExpression, subCmp.Subquery.FirstTokenIndex, subCmp.Subquery.LastTokenIndex, scope));
    }

    private Doc FormatGraphMatchPredicate(GraphMatchPredicate matchPred)
    {
        // ScriptDom's GraphMatchPredicate.FirstTokenIndex starts at the inner pattern (after `MATCH(`),
        // omitting both `MATCH` and `(`. Locate `(` and `MATCH` backwards from FirstTokenIndex!
        var startIdx = matchPred.FirstTokenIndex;
        var endIdx = matchPred.LastTokenIndex;
        var prevParen = ctx.Stream.FindPrevCodeToken(startIdx - 1);
        if (prevParen >= 0 && ctx.Stream[prevParen].TokenType == TSqlTokenType.LeftParenthesis)
        {
            var matchKwIdx = ctx.Stream.FindPrevCodeToken(prevParen - 1);
            if (matchKwIdx >= 0 && string.Equals(ctx.Stream[matchKwIdx].Text, "MATCH", StringComparison.OrdinalIgnoreCase))
            {
                var closeParenIdx = FindMatchingCloseParen(prevParen, ctx.Stream.Count - 1);
                var realEnd = Math.Max(endIdx, closeParenIdx);
                var kw = ctx.KwAt(matchKwIdx, "MATCH");
                var inner = ctx.EmitTokenRangePreserving(prevParen, realEnd, preserveOriginalLineBreaks: false);
                return Doc.Concat(Doc.Text(kw), inner);
            }
        }
        return ctx.EmitFragmentTokensPreserving(matchPred, preserveOriginalLineBreaks: false);
    }

    public Doc FormatSubquery(QueryExpression query, int openParenIdx, int closeParenIdx, TsqlQueryScope? scope)
    {
        var preComments = openParenIdx >= 0 && query.FirstTokenIndex > openParenIdx + 1
            ? ctx.Stream.TakeCommentsInRange(openParenIdx + 1, query.FirstTokenIndex)
            : [];
        var inner = formatQuery(query, scope, /* isCteOrSubquery */ true);
        var postComments = closeParenIdx > query.LastTokenIndex + 1
            ? ctx.Stream.TakeCommentsInRange(query.LastTokenIndex + 1, closeParenIdx)
            : [];

        if (preComments.Count > 0 || postComments.Count > 0)
        {
            var innerParts = new List<Doc>();
            if (preComments.Count > 0)
                innerParts.Add(ctx.RenderLeadingComments(preComments));
            innerParts.Add(inner);
            foreach (var pc in postComments)
            {
                innerParts.Add(Doc.HardLine);
                innerParts.Add(TsqlDocContext.CommentDoc(pc));
            }
            inner = Doc.Concat(innerParts);
        }

        var style = ctx.Options.SubqueryParenStyle;
        var prevCode = openParenIdx > 0 ? ctx.Stream.FindPrevCodeToken(openParenIdx - 1) : -1;
        var parenOnNewLine = style == "newLine"
            || (style == "preserve" && prevCode >= 0 && ctx.Stream.HasNewlineBetween(prevCode, openParenIdx));

        if (!inner.HasForcedBreak
            && ctx.Options.ShortStatementInline == "inlineIfFits"
            && SqlFormatCore.TryMeasureFlatWidth(inner, ctx.Options.ShortStatementMaxChars, ctx.Options.TabWidth, out _))
        {
            return Doc.Concat(Doc.Text("("), inner, Doc.Text(")"));
        }

        if (parenOnNewLine)
        {
            return Doc.Concat(
                Doc.HardLine,
                Doc.Text("("),
                Doc.Indent(Doc.Concat(Doc.HardLine, inner)),
                Doc.HardLine,
                Doc.Text(")"));
        }

        return Doc.Concat(
            Doc.Text("("),
            Doc.Indent(Doc.Concat(Doc.HardLine, inner)),
            Doc.HardLine,
            Doc.Text(")"));
    }

    private int FindMatchingCloseParen(int openParenIdx, int maxIdx)
    {
        if (openParenIdx < 0) return -1;
        var hi = Math.Min(maxIdx, ctx.Stream.Count - 1);
        var depth = 0;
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

    private static Doc JoinWith(List<Doc> docs, Doc sep)
    {
        if (docs.Count == 0) return Doc.Empty;
        if (docs.Count == 1) return docs[0];
        var parts = new List<Doc>(docs.Count * 2 - 1);
        for (var i = 0; i < docs.Count; i++)
        {
            if (i > 0) parts.Add(sep);
            parts.Add(docs[i]);
        }
        return Doc.Concat(parts);
    }
}
