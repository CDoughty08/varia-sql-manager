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
            return expr switch
            {
                ColumnReferenceExpression col => FormatColumnRef(col, scope),
                StringLiteral str => FormatStringLiteral(str),
                BinaryLiteral bin => Doc.Text(ctx.Casing.NumberLiteral(ctx.Stream.GetRawSlice(bin.FirstTokenIndex, bin.LastTokenIndex))),
                NumericLiteral num => Doc.Text(ctx.Casing.NumberLiteral(ctx.Stream.GetRawSlice(num.FirstTokenIndex, num.LastTokenIndex))),
                RealLiteral real => Doc.Text(ctx.Casing.NumberLiteral(ctx.Stream.GetRawSlice(real.FirstTokenIndex, real.LastTokenIndex))),
                IntegerLiteral intLit => Doc.Text(ctx.Casing.NumberLiteral(ctx.Stream.GetRawSlice(intLit.FirstTokenIndex, intLit.LastTokenIndex))),
                MoneyLiteral mon => Doc.Text(ctx.Stream.GetRawSlice(mon.FirstTokenIndex, mon.LastTokenIndex)),
                NullLiteral nl => Doc.Text(ctx.Casing.NullLiteral(ctx.Stream.GetRawSlice(nl.FirstTokenIndex, nl.LastTokenIndex), isInIsOrNotNull: false)),
                DefaultLiteral def => Doc.Text(ctx.Casing.Keyword(ctx.Stream.GetRawSlice(def.FirstTokenIndex, def.LastTokenIndex))),
                MaxLiteral max => Doc.Text(ctx.Casing.Keyword(ctx.Stream.GetRawSlice(max.FirstTokenIndex, max.LastTokenIndex))),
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
                FunctionCall fn => FormatFunctionCall(fn, scope),
                SearchedCaseExpression sc => FormatSearchedCase(sc, scope),
                SimpleCaseExpression simple => FormatSimpleCase(simple, scope),
                ScalarSubquery subq => FormatSubquery(subq.QueryExpression, subq.FirstTokenIndex, subq.LastTokenIndex, scope),
                _ => ctx.EmitFragmentTokensPreserving(expr)
            };
        }
        finally
        {
            ctx.Depth--;
        }
    }

    public Doc FormatColumnRef(ColumnReferenceExpression col, TsqlQueryScope? scope, bool isWildcardInSelect = false)
    {
        if (col.ColumnType == ColumnType.Wildcard)
        {
            if (col.MultiPartIdentifier is { Identifiers.Count: > 0 } starIds)
            {
                var parts = new List<Doc>(starIds.Count * 2 + 2);
                for (var i = 0; i < starIds.Count; i++)
                {
                    var role = (i == starIds.Count - 1) ? TsqlIdentifierRole.Alias : TsqlIdentifierRole.Table;
                    if (i > 0) parts.Add(Doc.Text("."));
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
            return ctx.EmitFragmentTokensPreserving(col, preserveOriginalLineBreaks: false);

        if (col.MultiPartIdentifier is null || col.MultiPartIdentifier.Identifiers.Count == 0)
            return ctx.EmitFragmentTokensPreserving(col, preserveOriginalLineBreaks: false);

        var (insertQual, replaceQual, catColSpelling) = ctx.Scope.ResolveColumn(col, scope);
        var idents = col.MultiPartIdentifier.Identifiers;
        var outParts = new List<Doc>(idents.Count * 2 + 2);

        if (insertQual is not null && idents.Count == 1)
        {
            var qualFormatted = ctx.Identifiers.FormatInsertedIdentifier(insertQual, TsqlIdentifierRole.Alias);
            ctx.DeclaredEdits.Add(new DeclaredTokenEdit("rewrite", "qualifyColumns", null, qualFormatted + "."));
            outParts.Add(Doc.Text(qualFormatted));
            outParts.Add(Doc.Text("."));
        }

        for (var i = 0; i < idents.Count; i++)
        {
            if (i > 0) outParts.Add(Doc.Text("."));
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

    private Doc FormatStringLiteral(StringLiteral str)
    {
        ctx.CheckUnicodePrefixLint(str);
        var raw = ctx.Stream.GetRawSlice(str.FirstTokenIndex, str.LastTokenIndex);
        return raw.IndexOf('\n') >= 0 ? Doc.Verbatim(raw) : Doc.Text(raw);
    }

    private Doc FormatUnary(UnaryExpression unary, TsqlQueryScope? scope)
    {
        var op = unary.UnaryExpressionType switch
        {
            UnaryExpressionType.Negative => "-",
            UnaryExpressionType.Positive => "+",
            UnaryExpressionType.BitwiseNot => "~",
            _ => "-"
        };
        return Doc.Concat(Doc.Text(op), FormatScalar(unary.Expression, scope));
    }

    private Doc FormatBinary(BinaryExpression bin, TsqlQueryScope? scope)
    {
        var (op, category) = bin.BinaryExpressionType switch
        {
            BinaryExpressionType.Add => ("+", IsStringLike(bin.FirstExpression) || IsStringLike(bin.SecondExpression) ? "concat" : "arithmetic"),
            BinaryExpressionType.Subtract => ("-", "arithmetic"),
            BinaryExpressionType.Multiply => ("*", "arithmetic"),
            BinaryExpressionType.Divide => ("/", "arithmetic"),
            BinaryExpressionType.Modulo => ("%", "arithmetic"),
            BinaryExpressionType.BitwiseAnd => ("&", "arithmetic"),
            BinaryExpressionType.BitwiseOr => ("|", "arithmetic"),
            BinaryExpressionType.BitwiseXor => ("^", "arithmetic"),
            _ => ("+", "arithmetic")
        };

        var opTokIdx = ctx.Stream.FindNextCodeToken(bin.FirstExpression.LastTokenIndex + 1, bin.SecondExpression.FirstTokenIndex);
        var rhsStartsMinus = StartsWithUnaryMinus(bin.SecondExpression);
        var left = FormatScalar(bin.FirstExpression, scope);
        var right = FormatScalar(bin.SecondExpression, scope);
        return Doc.Concat(left, ctx.FormatBinaryOp(op, category, rhsStartsMinus, opTokIdx), right);
    }

    private static bool IsStringLike(ScalarExpression expr) => expr is StringLiteral;

    private static bool StartsWithUnaryMinus(ScalarExpression expr) => expr switch
    {
        UnaryExpression { UnaryExpressionType: UnaryExpressionType.Negative } => true,
        BinaryExpression bin => StartsWithUnaryMinus(bin.FirstExpression),
        _ => false
    };

    private Doc FormatParenScalar(ParenthesisExpression paren, TsqlQueryScope? scope)
    {
        var openPad = ctx.ParenInsidePad(paren.FirstTokenIndex, isOpen: true);
        var closePad = ctx.ParenInsidePad(paren.LastTokenIndex, isOpen: false);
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

    private Doc FormatFunctionCall(FunctionCall fn, TsqlQueryScope? scope)
    {
        // Complex calls with collation/XML/WITHIN GROUP fall back cleanly if needed
        if (fn.Collation is not null || fn.IgnoreRespectNulls is not null)
        {
            if (fn.OverClause is null)
                return ctx.EmitFragmentTokensPreserving(fn, preserveOriginalLineBreaks: false);
        }

        // Guard against unhandled trailing clauses after `)` (e.g. `WITHIN GROUP (ORDER BY ...)`)
        if (fn.OverClause is null && fn.LastTokenIndex >= fn.FirstTokenIndex && ctx.Stream[fn.LastTokenIndex].TokenType != TSqlTokenType.RightParenthesis)
        {
            return ctx.EmitFragmentTokensPreserving(fn, preserveOriginalLineBreaks: false);
        }

        var parts = new List<Doc>();
        var isQualified = fn.CallTarget is not null;
        if (fn.CallTarget is MultiPartIdentifierCallTarget mpt)
        {
            for (var i = 0; i < mpt.MultiPartIdentifier.Identifiers.Count; i++)
            {
                if (i > 0) parts.Add(Doc.Text("."));
                parts.Add(Doc.Text(ctx.Identifiers.FormatIdentifier(mpt.MultiPartIdentifier.Identifiers[i], TsqlIdentifierRole.Schema)));
            }
            parts.Add(Doc.Text("."));
        }
        else if (fn.CallTarget is not null)
        {
            parts.Add(ctx.EmitFragmentTokensPreserving(fn.CallTarget, preserveOriginalLineBreaks: false));
            parts.Add(Doc.Text("."));
        }

        var fnIdent = fn.FunctionName;
        var fnRendered = isQualified
            ? ctx.Identifiers.FormatIdentifier(fnIdent, TsqlIdentifierRole.Other)
            : (fnIdent.QuoteType == QuoteType.NotQuoted ? ctx.Casing.FunctionName(fnIdent.Value) : TsqlIdentifierRules.RawIdentifierText(fnIdent));

        var openParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, fnIdent.LastTokenIndex + 1, fn.LastTokenIndex);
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
            parts.Add(FormatOverClause(fn.OverClause, scope));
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
                parts.Add(Doc.Text(ctx.Identifiers.FormatIdentifier(baseId, TsqlIdentifierRole.DataType)));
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

        return ctx.EmitFragmentTokensPreserving(dataType, preserveOriginalLineBreaks: false);
    }

    public Doc FormatOverClause(OverClause over, TsqlQueryScope? scope)
    {
        var overKw = ctx.Casing.Keyword(ctx.Stream[over.FirstTokenIndex].Text ?? "OVER");
        var openParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, over.FirstTokenIndex + 1, over.LastTokenIndex);
        var gap = ctx.KwBeforeParenGap(over.FirstTokenIndex, openParenIdx);

        if (over.WindowName is not null && (over.Partitions is null || over.Partitions.Count == 0) && over.OrderByClause is null && over.WindowFrameClause is null)
        {
            return Doc.Text($"{overKw} {ctx.Identifiers.FormatIdentifier(over.WindowName, TsqlIdentifierRole.Other)}");
        }

        var clauses = new List<Doc>();
        if (over.WindowName is not null)
        {
            clauses.Add(Doc.Text(ctx.Identifiers.FormatIdentifier(over.WindowName, TsqlIdentifierRole.Other)));
        }
        if (over.Partitions is { Count: > 0 })
        {
            var comma = ctx.InlineCommaSeparator();
            var partKw = ctx.Kw(TSqlTokenType.Identifier, openParenIdx + 1, over.Partitions[0].FirstTokenIndex - 1, "PARTITION");
            var byKw = ctx.Kw(TSqlTokenType.By, openParenIdx + 1, over.Partitions[0].FirstTokenIndex - 1, "BY");
            var pParts = new List<Doc> { Doc.Text($"{partKw} {byKw} ") };
            for (var i = 0; i < over.Partitions.Count; i++)
            {
                if (i > 0) pParts.Add(Doc.Text(comma));
                pParts.Add(FormatScalar(over.Partitions[i], scope));
            }
            clauses.Add(Doc.Concat(pParts));
        }
        if (over.OrderByClause is not null)
        {
            clauses.Add(FormatOrderByElementsInline(over.OrderByClause, scope));
        }
        if (over.WindowFrameClause is not null)
        {
            clauses.Add(FormatWindowFrame(over.WindowFrameClause, scope));
        }

        if (clauses.Count == 0)
            return Doc.Text($"{overKw}{gap}()");

        var mode = ctx.Options.WindowLayout;
        var hasComments = ctx.Stream.HasCommentsInRange(over.FirstTokenIndex, over.LastTokenIndex);
        var forceBreak = mode == "alwaysBreak"
            || (mode == "breakOverN" && clauses.Count > 1)
            || (mode == "respectFirstBreak" && openParenIdx >= 0 && ctx.Stream.HasNewlineBetween(openParenIdx, over.LastTokenIndex))
            || (mode == "preserve" && ctx.Stream.HasNewlineBetween(over.FirstTokenIndex, over.LastTokenIndex))
            || hasComments;

        if (mode == "inline" && !hasComments)
        {
            return Doc.Concat(
                Doc.Text($"{overKw}{gap}("),
                JoinWith(clauses, Doc.Text(" ")),
                Doc.Text(")"));
        }

        if (forceBreak)
        {
            return Doc.Concat(
                Doc.Text($"{overKw}{gap}("),
                Doc.Indent(Doc.Concat(Doc.HardLine, JoinWith(clauses, Doc.HardLine))),
                Doc.HardLine,
                Doc.Text(")"));
        }

        // inlineIfFits
        return Doc.Group(Doc.Concat(
            Doc.Text($"{overKw}{gap}("),
            Doc.Indent(Doc.Concat(Doc.SoftLine, JoinWith(clauses, Doc.Line))),
            Doc.SoftLine,
            Doc.Text(")")));
    }

    private Doc FormatWindowFrame(WindowFrameClause frame, TsqlQueryScope? scope)
    {
        var typeKw = ctx.Casing.Keyword(frame.WindowFrameType == WindowFrameType.Range ? "RANGE" : "ROWS");
        if (frame.Bottom is null)
            return Doc.Concat(Doc.Text(typeKw + " "), FormatWindowDelimiter(frame.Top, scope));

        return Doc.Concat(
            Doc.Text(typeKw + " " + ctx.Casing.Keyword("BETWEEN") + " "),
            FormatWindowDelimiter(frame.Top, scope),
            Doc.Text(" " + ctx.Casing.Keyword("AND") + " "),
            FormatWindowDelimiter(frame.Bottom, scope));
    }

    private Doc FormatWindowDelimiter(WindowDelimiter delim, TsqlQueryScope? scope) => delim.WindowDelimiterType switch
    {
        WindowDelimiterType.CurrentRow => Doc.Text(ctx.Casing.Keyword("CURRENT ROW")),
        WindowDelimiterType.UnboundedPreceding => Doc.Text(ctx.Casing.Keyword("UNBOUNDED PRECEDING")),
        WindowDelimiterType.UnboundedFollowing => Doc.Text(ctx.Casing.Keyword("UNBOUNDED FOLLOWING")),
        WindowDelimiterType.ValuePreceding => Doc.Concat(FormatScalar(delim.OffsetValue, scope), Doc.Text(" " + ctx.Casing.Keyword("PRECEDING"))),
        WindowDelimiterType.ValueFollowing => Doc.Concat(FormatScalar(delim.OffsetValue, scope), Doc.Text(" " + ctx.Casing.Keyword("FOLLOWING"))),
        _ => ctx.EmitFragmentTokensPreserving(delim, preserveOriginalLineBreaks: false)
    };

    public Doc FormatOrderByElementsInline(OrderByClause orderBy, TsqlQueryScope? scope)
    {
        var comma = ctx.InlineCommaSeparator();
        var orderKw = ctx.Kw(TSqlTokenType.Order, orderBy.FirstTokenIndex, orderBy.LastTokenIndex, "ORDER");
        var byKw = ctx.Kw(TSqlTokenType.By, orderBy.FirstTokenIndex, orderBy.LastTokenIndex, "BY");
        var parts = new List<Doc> { Doc.Text($"{orderKw} {byKw} ") };
        for (var i = 0; i < orderBy.OrderByElements.Count; i++)
        {
            if (i > 0) parts.Add(Doc.Text(comma));
            parts.Add(FormatSortElement(orderBy.OrderByElements[i], scope));
        }
        return Doc.Concat(parts);
    }

    public Doc FormatSortElement(ExpressionWithSortOrder elem, TsqlQueryScope? scope)
    {
        var exprDoc = FormatScalar(elem.Expression, scope);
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

    private Doc FormatSearchedCase(SearchedCaseExpression sc, TsqlQueryScope? scope)
    {
        var caseKw = ctx.KwAt(sc.FirstTokenIndex, "CASE");
        var whenKw = ctx.Kw(TSqlTokenType.When, sc.FirstTokenIndex, sc.LastTokenIndex, "WHEN");
        var thenKw = ctx.Kw(TSqlTokenType.Then, sc.FirstTokenIndex, sc.LastTokenIndex, "THEN");
        var elseKw = ctx.Kw(TSqlTokenType.Else, sc.FirstTokenIndex, sc.LastTokenIndex, "ELSE");
        var endKw = ctx.KwAt(sc.LastTokenIndex, "END");

        var hasNestedCase = sc.WhenClauses.Any(w => ContainsCase(w.WhenExpression) || ContainsCase(w.ThenExpression))
            || (sc.ElseExpression is not null && ContainsCase(sc.ElseExpression));
        var hasComments = ctx.Stream.HasCommentsInRange(sc.FirstTokenIndex, sc.LastTokenIndex);

        var clausePairs = new List<(Doc WhenDoc, Doc ThenDoc)>(sc.WhenClauses.Count);
        foreach (var wc in sc.WhenClauses)
        {
            clausePairs.Add((FormatBoolean(wc.WhenExpression, scope, allowMultiline: false), FormatScalar(wc.ThenExpression, scope)));
        }
        var elseDoc = sc.ElseExpression is not null ? FormatScalar(sc.ElseExpression, scope) : null;

        if (ctx.Options.InlineShortCase && !hasNestedCase && !hasComments && clausePairs.Count <= 2)
        {
            var inline = BuildInlineCase(caseKw, null, whenKw, thenKw, elseKw, endKw, clausePairs, elseDoc);
            var flatText = ctx.PrintInline(inline);
            if (!flatText.Contains('\n') && flatText.Length <= ctx.Options.CaseInlineMaxChars)
                return inline;
        }

        return BuildMultilineCase(caseKw, null, whenKw, thenKw, elseKw, endKw, clausePairs, elseDoc);
    }

    private Doc FormatSimpleCase(SimpleCaseExpression sc, TsqlQueryScope? scope)
    {
        var caseKw = ctx.KwAt(sc.FirstTokenIndex, "CASE");
        var whenKw = ctx.Kw(TSqlTokenType.When, sc.FirstTokenIndex, sc.LastTokenIndex, "WHEN");
        var thenKw = ctx.Kw(TSqlTokenType.Then, sc.FirstTokenIndex, sc.LastTokenIndex, "THEN");
        var elseKw = ctx.Kw(TSqlTokenType.Else, sc.FirstTokenIndex, sc.LastTokenIndex, "ELSE");
        var endKw = ctx.KwAt(sc.LastTokenIndex, "END");

        var inputDoc = FormatScalar(sc.InputExpression, scope);
        var hasNestedCase = ContainsCase(sc.InputExpression)
            || sc.WhenClauses.Any(w => ContainsCase(w.WhenExpression) || ContainsCase(w.ThenExpression))
            || (sc.ElseExpression is not null && ContainsCase(sc.ElseExpression));
        var hasComments = ctx.Stream.HasCommentsInRange(sc.FirstTokenIndex, sc.LastTokenIndex);

        var clausePairs = new List<(Doc WhenDoc, Doc ThenDoc)>(sc.WhenClauses.Count);
        foreach (var wc in sc.WhenClauses)
        {
            clausePairs.Add((FormatScalar(wc.WhenExpression, scope), FormatScalar(wc.ThenExpression, scope)));
        }
        var elseDoc = sc.ElseExpression is not null ? FormatScalar(sc.ElseExpression, scope) : null;

        if (ctx.Options.InlineShortCase && !hasNestedCase && !hasComments && clausePairs.Count <= 2)
        {
            var inline = BuildInlineCase(caseKw, inputDoc, whenKw, thenKw, elseKw, endKw, clausePairs, elseDoc);
            var flatText = ctx.PrintInline(inline);
            if (!flatText.Contains('\n') && flatText.Length <= ctx.Options.CaseInlineMaxChars)
                return inline;
        }

        return BuildMultilineCase(caseKw, inputDoc, whenKw, thenKw, elseKw, endKw, clausePairs, elseDoc);
    }

    private static Doc BuildInlineCase(
        string caseKw,
        Doc? inputDoc,
        string whenKw,
        string thenKw,
        string elseKw,
        string endKw,
        List<(Doc WhenDoc, Doc ThenDoc)> clauses,
        Doc? elseDoc)
    {
        var parts = new List<Doc> { Doc.Text(caseKw) };
        if (inputDoc is not null) { parts.Add(Doc.Text(" ")); parts.Add(inputDoc); }
        foreach (var (w, t) in clauses)
        {
            parts.Add(Doc.Text($" {whenKw} "));
            parts.Add(w);
            parts.Add(Doc.Text($" {thenKw} "));
            parts.Add(t);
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
        string whenKw,
        string thenKw,
        string elseKw,
        string endKw,
        List<(Doc WhenDoc, Doc ThenDoc)> clauses,
        Doc? elseDoc)
    {
        var bodyLines = new List<Doc>();
        var canAlignThen = ctx.Options.AlignCaseThen && clauses.Count > 1 && clauses.All(c => !c.WhenDoc.HasForcedBreak && !c.ThenDoc.HasForcedBreak);

        if (canAlignThen)
        {
            var rows = new List<AlignRow>(clauses.Count);
            foreach (var (w, t) in clauses)
            {
                rows.Add(new AlignDataRow($"{whenKw} {ctx.PrintInline(w)}", thenKw, ctx.PrintInline(t)));
            }
            bodyLines.Add(Doc.AlignTable(rows));
        }
        else
        {
            for (var i = 0; i < clauses.Count; i++)
            {
                if (i > 0) bodyLines.Add(Doc.HardLine);
                bodyLines.Add(Doc.Concat(Doc.Text(whenKw + " "), clauses[i].WhenDoc, Doc.Text(" " + thenKw + " "), clauses[i].ThenDoc));
            }
        }

        if (elseDoc is not null)
        {
            bodyLines.Add(Doc.HardLine);
            bodyLines.Add(Doc.Concat(Doc.Text(elseKw + " "), elseDoc));
        }

        var header = inputDoc is not null ? Doc.Concat(Doc.Text(caseKw + " "), inputDoc) : Doc.Text(caseKw);
        var indentWhen = ctx.Options.IndentCase && ctx.Options.CaseWhenAlign == "indent";
        var body = indentWhen
            ? Doc.Indent(Doc.Concat(Doc.HardLine, Doc.Concat(bodyLines)))
            : Doc.Concat(Doc.HardLine, Doc.Concat(bodyLines));

        return Doc.Concat(header, body, Doc.HardLine, Doc.Text(endKw));
    }

    private static bool ContainsCase(TSqlFragment? frag)
    {
        if (frag is null) return false;
        if (frag is CaseExpression) return true;
        var found = false;
        frag.Accept(new CaseFinder(() => found = true));
        return found;
    }

    private sealed class CaseFinder(Action onFound) : TSqlFragmentVisitor
    {
        public override void ExplicitVisit(SearchedCaseExpression node) => onFound();
        public override void ExplicitVisit(SimpleCaseExpression node) => onFound();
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

        var forceBreak = breakPolicy == "alwaysBreak"
            || (breakPolicy == "breakOverN" && items.Count > 2)
            || (breakPolicy == "respectFirstBreak" && items.Count >= 2 && ctx.Stream.HasNewlineBetween(items[0].Expr.LastTokenIndex, items[1].Expr.FirstTokenIndex));

        if (breakPolicy == "preserve")
        {
            var parts = new List<Doc>();
            for (var i = 0; i < items.Count; i++)
            {
                var formatted = FormatBoolean(items[i].Expr, scope, allowMultiline: true, forceLeadingBool: forceLeadingBool);
                if (i == 0)
                {
                    parts.Add(formatted);
                    continue;
                }
                var opKw = FindChainOpKw(items[i - 1].Expr.LastTokenIndex, items[i].Expr.FirstTokenIndex, items[i].Op!);
                var broke = ctx.Stream.HasNewlineBetween(items[i - 1].Expr.LastTokenIndex, items[i].Expr.FirstTokenIndex);
                if (!broke)
                {
                    parts.Add(Doc.Text($" {opKw} "));
                    parts.Add(formatted);
                }
                else if (boolPos == "after")
                {
                    parts.Add(Doc.Text($" {opKw}"));
                    parts.Add(Doc.HardLine);
                    parts.Add(formatted);
                }
                else
                {
                    parts.Add(Doc.HardLine);
                    parts.Add(Doc.Text($"{opKw} "));
                    parts.Add(formatted);
                }
            }
            return Doc.Concat(parts);
        }

        if (breakPolicy == "inline" && !ctx.Stream.HasLineCommentInRange(root.FirstTokenIndex, root.LastTokenIndex))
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
        for (var i = 0; i < items.Count; i++)
        {
            var exprDoc = FormatBoolean(items[i].Expr, scope, allowMultiline: true, forceLeadingBool: forceLeadingBool);
            if (i == 0)
            {
                chainParts.Add(exprDoc);
                continue;
            }
            var opKw = FindChainOpKw(items[i - 1].Expr.LastTokenIndex, items[i].Expr.FirstTokenIndex, items[i].Op!);
            if (boolPos == "after")
            {
                chainParts.Add(Doc.Text($" {opKw}"));
                chainParts.Add(lineDoc);
                chainParts.Add(exprDoc);
            }
            else
            {
                chainParts.Add(lineDoc);
                chainParts.Add(Doc.Text($"{opKw} "));
                chainParts.Add(exprDoc);
            }
        }

        var combined = Doc.Concat(chainParts);
        return forceBreak ? combined : Doc.Group(combined);
    }

    private static void FlattenSameChain(BooleanBinaryExpression node, List<(string? Op, BooleanExpression Expr)> output)
    {
        var opStr = node.BinaryExpressionType == BooleanBinaryExpressionType.Or ? "OR" : "AND";
        if (node.FirstExpression is BooleanBinaryExpression leftBin && leftBin.BinaryExpressionType == node.BinaryExpressionType)
        {
            FlattenSameChain(leftBin, output);
        }
        else
        {
            output.Add((null, node.FirstExpression));
        }

        if (node.SecondExpression is BooleanBinaryExpression rightBin && rightBin.BinaryExpressionType == node.BinaryExpressionType)
        {
            var sub = new List<(string? Op, BooleanExpression Expr)>();
            FlattenSameChain(rightBin, sub);
            if (sub.Count > 0)
            {
                output.Add((opStr, sub[0].Expr));
                for (var i = 1; i < sub.Count; i++) output.Add(sub[i]);
            }
        }
        else
        {
            output.Add((opStr, node.SecondExpression));
        }
    }

    public Doc FormatComparison(BooleanComparisonExpression cmp, TsqlQueryScope? scope)
    {
        var rawOp = cmp.ComparisonType switch
        {
            BooleanComparisonType.Equals => "=",
            BooleanComparisonType.GreaterThan => ">",
            BooleanComparisonType.LessThan => "<",
            BooleanComparisonType.GreaterThanOrEqualTo => ">=",
            BooleanComparisonType.LessThanOrEqualTo => "<=",
            BooleanComparisonType.NotEqualToBrackets => "<>",
            BooleanComparisonType.NotEqualToExclamation => "!=",
            BooleanComparisonType.NotLessThan => "!<",
            BooleanComparisonType.NotGreaterThan => "!>",
            _ => "="
        };

        var effectiveOp = rawOp is "!=" or "<>" ? ctx.NormalizeInequality(rawOp) : rawOp;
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

        var items = new List<TsqlListItem>(inPred.Values.Count);
        for (var i = 0; i < inPred.Values.Count; i++)
        {
            var val = inPred.Values[i];
            var trail = ctx.Stream.TryTakeTrailingLineComment(val.LastTokenIndex, inPred.LastTokenIndex);
            items.Add(new TsqlListItem(FormatScalar(val, scope), val.FirstTokenIndex, val.LastTokenIndex, trail));
        }

        var listDoc = ctx.FormatCanonicalList(
            items,
            ctx.Options.InListLayout,
            ctx.Options.InListBreakOverN,
            commaContext: "inList",
            openAnchorTokIdx: openParenIdx,
            allowFill: true);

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
        var kw = ctx.KwAt(exists.FirstTokenIndex, "EXISTS");
        var openParenIdx = ctx.Stream.FindTokenIndex(TSqlTokenType.LeftParenthesis, exists.FirstTokenIndex + 1, exists.LastTokenIndex);
        var gap = ctx.KwBeforeParenGap(exists.FirstTokenIndex, openParenIdx);
        return Doc.Concat(Doc.Text(kw + gap), FormatSubquery(exists.Subquery.QueryExpression, openParenIdx, exists.LastTokenIndex, scope));
    }

    private Doc FormatSubqueryComparison(SubqueryComparisonPredicate subCmp, TsqlQueryScope? scope)
    {
        var op = subCmp.ComparisonType switch
        {
            BooleanComparisonType.Equals => "=",
            BooleanComparisonType.GreaterThan => ">",
            BooleanComparisonType.LessThan => "<",
            BooleanComparisonType.GreaterThanOrEqualTo => ">=",
            BooleanComparisonType.LessThanOrEqualTo => "<=",
            BooleanComparisonType.NotEqualToBrackets => ctx.NormalizeInequality("<>"),
            BooleanComparisonType.NotEqualToExclamation => ctx.NormalizeInequality("!="),
            _ => "="
        };
        var quant = subCmp.SubqueryComparisonPredicateType == SubqueryComparisonPredicateType.All ? "ALL" : "ANY";
        return Doc.Concat(
            FormatScalar(subCmp.Expression, scope),
            ctx.FormatBinaryOp(op, "comparison", rightStartsWithUnaryMinus: false),
            Doc.Text(ctx.Casing.Keyword(quant) + ctx.KwBeforeParenGap()),
            FormatSubquery(subCmp.Subquery.QueryExpression, subCmp.Subquery.FirstTokenIndex, subCmp.Subquery.LastTokenIndex, scope));
    }

    public Doc FormatSubquery(QueryExpression query, int openParenIdx, int closeParenIdx, TsqlQueryScope? scope)
    {
        var inner = formatQuery(query, scope, /* isCteOrSubquery */ true);
        var style = ctx.Options.SubqueryParenStyle;
        var parenOnNewLine = style == "newLine"
            || (style == "preserve" && openParenIdx > 0 && ctx.Stream.HasNewlineBetween(openParenIdx - 1, openParenIdx));

        if (!inner.HasForcedBreak && ctx.Options.ShortStatementInline == "inlineIfFits")
        {
            var flat = ctx.PrintInline(inner);
            if (!flat.Contains('\n') && flat.Length <= ctx.Options.ShortStatementMaxChars)
            {
                return Doc.Concat(Doc.Text("("), inner, Doc.Text(")"));
            }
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
