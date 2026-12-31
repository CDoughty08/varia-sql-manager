using System.Data.SqlTypes;
using System.Globalization;

namespace Varia.Ssis.Core.Expressions;

public static class SsisExpressionParser
{
    public static SsisExpressionParseResult Parse(string? input, SsisExpressionLimits? limits = null, bool allowAssignment = false,
        Func<string, bool>? isInputColumn = null)
    {
        var effectiveLimits = limits ?? SsisExpressionLimits.Default;
        var (allTokens, lexDiagnostics) = SsisExpressionLexer.Tokenize(input, effectiveLimits);
        var diagnostics = new List<SsisExpressionDiagnostic>(lexDiagnostics);

        if (diagnostics.Any(d => d.Code is SsisExpressionDiagnosticCodes.ExpressionTooLong or SsisExpressionDiagnosticCodes.TooManyTokens))
        {
            return new SsisExpressionParseResult(null, allTokens, diagnostics, []);
        }

        var significant = allTokens.Where(t => t.Kind != SsisExpressionTokenKind.Whitespace).ToList();
        if (significant.Count <= 1) // Only EndOfFile
        {
            diagnostics.Add(new SsisExpressionDiagnostic(
                SsisExpressionDiagnosticCodes.EmptyExpression,
                SsisExpressionDiagnosticSeverity.Error,
                "Expression cannot be empty.",
                0,
                0));
            return new SsisExpressionParseResult(null, allTokens, diagnostics, []);
        }

        var parser = new ParserState(significant, effectiveLimits, diagnostics, allowAssignment, isInputColumn);
        var root = parser.ParseRoot();
        return new SsisExpressionParseResult(root, allTokens, diagnostics, parser.References);
    }

    private sealed class ParserState(
        List<SsisExpressionToken> tokens,
        SsisExpressionLimits limits,
        List<SsisExpressionDiagnostic> diagnostics,
        bool allowAssignment,
        Func<string, bool>? isInputColumn)
    {
        private int index;
        private int depth;
        private int nodeCount;
        private bool limitTriggered;
        public List<SsisExpressionReference> References { get; } = [];

        private SsisExpressionToken Current => index < tokens.Count ? tokens[index] : tokens[^1];
        private SsisExpressionToken Peek(int offset) =>
            index + offset < tokens.Count ? tokens[index + offset] : tokens[^1];

        private SsisExpressionToken Advance()
        {
            var tok = Current;
            if (index < tokens.Count - 1) index++;
            return tok;
        }

        private bool MatchOperator(params string[] ops)
        {
            if (Current.Kind != SsisExpressionTokenKind.Operator) return false;
            foreach (var op in ops)
            {
                if (Current.Text == op)
                {
                    Advance();
                    return true;
                }
            }
            return false;
        }

        private bool MatchPunctuation(string text)
        {
            if (Current.Kind == SsisExpressionTokenKind.Punctuation && Current.Text == text)
            {
                Advance();
                return true;
            }
            return false;
        }

        private T TrackNode<T>(T node) where T : SsisExprNode
        {
            nodeCount++;
            if (nodeCount > limits.MaxAstNodes && !limitTriggered)
            {
                limitTriggered = true;
                diagnostics.Add(new SsisExpressionDiagnostic(
                    SsisExpressionDiagnosticCodes.TooManyNodes,
                    SsisExpressionDiagnosticSeverity.Error,
                    $"Expression AST exceeds maximum node limit of {limits.MaxAstNodes}.",
                    node.Start,
                    Math.Max(1, node.Length)));
            }
            return node;
        }

        private bool EnterDepth(SsisExpressionToken anchor)
        {
            depth++;
            if (depth > limits.MaxAstDepth)
            {
                if (!limitTriggered)
                {
                    limitTriggered = true;
                    diagnostics.Add(new SsisExpressionDiagnostic(
                        SsisExpressionDiagnosticCodes.MaxDepthExceeded,
                        SsisExpressionDiagnosticSeverity.Error,
                        $"Expression nesting depth exceeds maximum allowed depth of {limits.MaxAstDepth}.",
                        anchor.Start,
                        Math.Max(1, anchor.Length)));
                }
                depth--;
                return false;
            }
            return true;
        }

        public SsisExprNode ParseRoot()
        {
            var expr = ParseAssignment();
            if (!limitTriggered && Current.Kind != SsisExpressionTokenKind.EndOfFile)
            {
                var tok = Current;
                diagnostics.Add(new SsisExpressionDiagnostic(
                    SsisExpressionDiagnosticCodes.UnexpectedToken,
                    SsisExpressionDiagnosticSeverity.Error,
                    $"Unexpected token '{tok.Text}' after expression.",
                    tok.Start,
                    Math.Max(1, tok.Length)));
            }
            return expr;
        }

        // Assignment (opt-in via allowAssignment: true, lowest precedence, right-associative):
        // 2-token lookahead BEFORE ParseConditional() so `@[User::X] = @[User::Flag] ? 1 : 2`
        // parses with exact SSIS precedence while ParseEquality() keeps emitting EXPR_USE_DOUBLE_EQUALS.
        private SsisExprNode ParseAssignment()
        {
            if (allowAssignment
                && !limitTriggered
                && Current.Kind == SsisExpressionTokenKind.VariableRef
                && Peek(1).Kind == SsisExpressionTokenKind.Operator
                && Peek(1).Text == "=")
            {
                var varTok = Advance();
                var (ns, name) = ParseVariableName(varTok.Text);
                References.Add(new SsisExpressionReference(varTok.Text, ns, name, IsColumn: false, varTok.Start, varTok.Length));
                var target = TrackNode(new SsisVariableRefNode(varTok.Text, ns, name, IsColumn: false, varTok.Start, varTok.Length));
                var eqTok = Advance();
                if (!EnterDepth(eqTok)) return new SsisErrorNode(eqTok.Start, eqTok.Length);
                try
                {
                    var rhs = ParseAssignment();
                    return TrackNode(new SsisAssignmentNode(target, rhs, target.Start, EndOf(rhs) - target.Start));
                }
                finally
                {
                    depth--;
                }
            }

            return ParseConditional();
        }

        // Ternary conditional: cond ? thenExpr : elseExpr (right-associative)
        private SsisExprNode ParseConditional()
        {
            var expr = ParseLogicalOr();
            if (limitTriggered) return expr;

            if (Current.Kind == SsisExpressionTokenKind.Operator && Current.Text == "?")
            {
                var qTok = Advance();
                if (!EnterDepth(qTok)) return new SsisErrorNode(qTok.Start, qTok.Length);
                try
                {
                    var whenTrue = ParseConditional();
                    if (Current.Kind == SsisExpressionTokenKind.Operator && Current.Text == ":")
                    {
                        Advance();
                    }
                    else
                    {
                        diagnostics.Add(new SsisExpressionDiagnostic(
                            SsisExpressionDiagnosticCodes.ExpectedToken,
                            SsisExpressionDiagnosticSeverity.Error,
                            "Expected ':' in conditional '? :' expression.",
                            Current.Start,
                            Math.Max(1, Current.Length)));
                    }
                    var whenFalse = ParseConditional();
                    return TrackNode(new SsisConditionalNode(expr, whenTrue, whenFalse, expr.Start, EndOf(whenFalse) - expr.Start));
                }
                finally
                {
                    depth--;
                }
            }
            return expr;
        }

        // Logical OR: ||
        private SsisExprNode ParseLogicalOr() => ParseLeftBinary(ParseLogicalAnd, "||");

        // Logical AND: &&
        private SsisExprNode ParseLogicalAnd() => ParseLeftBinary(ParseBitwiseOr, "&&");

        // Bitwise OR: |
        private SsisExprNode ParseBitwiseOr() => ParseLeftBinary(ParseBitwiseXor, "|");

        // Bitwise XOR: ^
        private SsisExprNode ParseBitwiseXor() => ParseLeftBinary(ParseBitwiseAnd, "^");

        // Bitwise AND: &
        private SsisExprNode ParseBitwiseAnd() => ParseLeftBinary(ParseEquality, "&");

        // Equality: ==, != (plus friendly diagnostics for = and <>)
        private SsisExprNode ParseEquality()
        {
            var left = ParseRelational();
            while (!limitTriggered && Current.Kind == SsisExpressionTokenKind.Operator)
            {
                if (Current.Text is "==" or "!=")
                {
                    var op = Advance();
                    var right = ParseRelational();
                    left = TrackNode(new SsisBinaryNode(op.Text, left, right, left.Start, EndOf(right) - left.Start));
                }
                else if (Current.Text == "=")
                {
                    var op = Advance();
                    diagnostics.Add(new SsisExpressionDiagnostic(
                        SsisExpressionDiagnosticCodes.AssignmentInsteadOfEquality,
                        SsisExpressionDiagnosticSeverity.Error,
                        "Use '==' instead of '=' for equality comparisons in SSIS expressions.",
                        op.Start,
                        op.Length));
                    var right = ParseRelational();
                    left = TrackNode(new SsisBinaryNode("==", left, right, left.Start, EndOf(right) - left.Start));
                }
                else if (Current.Text == "<>")
                {
                    var op = Advance();
                    diagnostics.Add(new SsisExpressionDiagnostic(
                        SsisExpressionDiagnosticCodes.SqlNotEqualOperator,
                        SsisExpressionDiagnosticSeverity.Error,
                        "Use '!=' instead of '<>' for inequality comparisons in SSIS expressions.",
                        op.Start,
                        op.Length));
                    var right = ParseRelational();
                    left = TrackNode(new SsisBinaryNode("!=", left, right, left.Start, EndOf(right) - left.Start));
                }
                else
                {
                    break;
                }
            }
            return left;
        }

        // Relational: <, <=, >, >=
        private SsisExprNode ParseRelational() => ParseLeftBinary(ParseAdditive, "<", "<=", ">", ">=");

        // Additive: +, -
        private SsisExprNode ParseAdditive() => ParseLeftBinary(ParseMultiplicative, "+", "-");

        // Multiplicative: *, /, %
        private SsisExprNode ParseMultiplicative() => ParseLeftBinary(ParseUnary, "*", "/", "%");

        private SsisExprNode ParseLeftBinary(Func<SsisExprNode> next, params string[] ops)
        {
            var left = next();
            while (!limitTriggered && Current.Kind == SsisExpressionTokenKind.Operator && Array.IndexOf(ops, Current.Text) >= 0)
            {
                var op = Advance();
                var right = next();
                left = TrackNode(new SsisBinaryNode(op.Text, left, right, left.Start, EndOf(right) - left.Start));
            }
            return left;
        }

        // Unary: +, -, !, ~, (DT_...) cast (right-associative)
        private SsisExprNode ParseUnary()
        {
            if (limitTriggered) return new SsisErrorNode(Current.Start, Current.Length);

            // Explicit SSIS cast: (DT_TYPE [, arg1 [, arg2]]) operand
            if (Current.Kind == SsisExpressionTokenKind.Punctuation && Current.Text == "("
                && Peek(1).Kind == SsisExpressionTokenKind.TypeKeyword)
            {
                var openTok = Advance();
                if (!EnterDepth(openTok)) return new SsisErrorNode(openTok.Start, openTok.Length);
                try
                {
                    var (castType, closeTok) = ParseTypeSpec(openTok);
                    var operand = ParseUnary();
                    var spanLen = Math.Max(1, EndOf(operand) - openTok.Start);
                    return TrackNode(new SsisCastNode(castType, operand, openTok.Start, spanLen));
                }
                finally
                {
                    depth--;
                }
            }

            if (Current.Kind == SsisExpressionTokenKind.Operator && Current.Text is "+" or "-" or "!" or "~")
            {
                var op = Advance();
                if (!EnterDepth(op)) return new SsisErrorNode(op.Start, op.Length);
                try
                {
                    var operand = ParseUnary();
                    return TrackNode(new SsisUnaryNode(op.Text, operand, op.Start, EndOf(operand) - op.Start));
                }
                finally
                {
                    depth--;
                }
            }

            return ParsePrimary();
        }

        private SsisExprNode ParsePrimary()
        {
            if (limitTriggered) return new SsisErrorNode(Current.Start, Current.Length);

            var tok = Current;
            switch (tok.Kind)
            {
                case SsisExpressionTokenKind.StringLiteral:
                    Advance();
                    return TrackNode(new SsisLiteralNode(SsisValue.FromString(tok.DecodedString ?? string.Empty), tok.Start, tok.Length));

                case SsisExpressionTokenKind.BoolLiteral:
                    Advance();
                    var b = tok.Text.Equals("TRUE", StringComparison.OrdinalIgnoreCase);
                    return TrackNode(new SsisLiteralNode(SsisValue.FromBool(b), tok.Start, tok.Length));

                case SsisExpressionTokenKind.NumberLiteral:
                    Advance();
                    return TrackNode(ParseNumericLiteral(tok));

                case SsisExpressionTokenKind.ColumnRef when isInputColumn is not null
                    && tok.Text.Equals("[NULL]", StringComparison.OrdinalIgnoreCase) && Peek(1).Text == "(":
                case SsisExpressionTokenKind.NullKeyword:
                    Advance();
                    if (Current.Kind == SsisExpressionTokenKind.Punctuation && Current.Text == "(")
                    {
                        var open = Advance();
                        var (nullType, close) = ParseTypeSpec(open);
                        var totalLen = Math.Max(1, (close.Start + close.Length) - tok.Start);
                        return TrackNode(new SsisLiteralNode(SsisValue.Null(nullType), tok.Start, totalLen));
                    }
                    return TrackNode(new SsisLiteralNode(SsisValue.Null(SsisDataType.Unknown), tok.Start, tok.Length));

                case SsisExpressionTokenKind.VariableRef:
                    Advance();
                    var (ns, name) = ParseVariableName(tok.Text);
                    References.Add(new SsisExpressionReference(tok.Text, ns, name, IsColumn: false, tok.Start, tok.Length));
                    return TrackNode(new SsisVariableRefNode(tok.Text, ns, name, IsColumn: false, tok.Start, tok.Length));

                case SsisExpressionTokenKind.ColumnRef:
                    Advance();
                    var colName = tok.Text.Length >= 2 && tok.Text.StartsWith('[') && tok.Text.EndsWith(']')
                        ? tok.Text[1..^1]
                        : tok.Text.TrimStart('[');
                    // SSDT brackets function names in stored Data Flow expressions. [UPPER] by itself is still a column.
                    if (isInputColumn is not null && Current.Text == "(")
                        return ParseFunctionCall(tok with { Text = colName });
                    return ColumnReference(tok, colName);

                case SsisExpressionTokenKind.LineageRef:
                    Advance();
                    var lineageId = (tok.DecodedString ?? ExtractLineageId(tok.Text)).Trim();
                    if (lineageId.Length == 0)
                    {
                        return TrackNode(new SsisErrorNode(tok.Start, Math.Max(1, tok.Length)));
                    }
                    References.Add(new SsisExpressionReference(tok.Text, "Lineage", lineageId, IsColumn: true, tok.Start, tok.Length));
                    return TrackNode(new SsisLineageRefNode(tok.Text, lineageId, tok.Start, tok.Length));

                case SsisExpressionTokenKind.Identifier:
                    Advance();
                    if (Current.Kind == SsisExpressionTokenKind.Punctuation && Current.Text == "(")
                    {
                        return ParseFunctionCall(tok);
                    }
                    if (isInputColumn?.Invoke(tok.Text) == true)
                        return ColumnReference(tok, tok.Text);
                    diagnostics.Add(new SsisExpressionDiagnostic(
                        SsisExpressionDiagnosticCodes.UnexpectedToken,
                        SsisExpressionDiagnosticSeverity.Error,
                        $"Unexpected identifier '{tok.Text}'. Reference variables with '@[User::{tok.Text}]', columns with '[{tok.Text}]', or call a function with '{tok.Text}(...)'.",
                        tok.Start,
                        tok.Length));
                    return TrackNode(new SsisErrorNode(tok.Start, tok.Length));

                case SsisExpressionTokenKind.Punctuation when tok.Text == "(":
                    var openParen = Advance();
                    if (!EnterDepth(openParen)) return new SsisErrorNode(openParen.Start, openParen.Length);
                    try
                    {
                        var inner = ParseConditional();
                        if (!MatchPunctuation(")"))
                        {
                            diagnostics.Add(new SsisExpressionDiagnostic(
                                SsisExpressionDiagnosticCodes.ExpectedToken,
                                SsisExpressionDiagnosticSeverity.Error,
                                "Expected closing ')' to match '('.",
                                openParen.Start,
                                openParen.Length));
                        }
                        return inner;
                    }
                    finally
                    {
                        depth--;
                    }

                default:
                    if (tok.Kind != SsisExpressionTokenKind.EndOfFile) Advance();
                    diagnostics.Add(new SsisExpressionDiagnostic(
                        SsisExpressionDiagnosticCodes.UnexpectedToken,
                        SsisExpressionDiagnosticSeverity.Error,
                        tok.Kind == SsisExpressionTokenKind.EndOfFile
                            ? "Unexpected end of expression."
                            : $"Unexpected token '{tok.Text}'.",
                        tok.Start,
                        Math.Max(1, tok.Length)));
                    return TrackNode(new SsisErrorNode(tok.Start, Math.Max(1, tok.Length)));
            }
        }

        private SsisExprNode ColumnReference(SsisExpressionToken token, string name)
        {
            References.Add(new SsisExpressionReference(token.Text, "Column", name, IsColumn: true, token.Start, token.Length));
            return TrackNode(new SsisVariableRefNode(token.Text, "Column", name, IsColumn: true, token.Start, token.Length));
        }

        private SsisExprNode ParseFunctionCall(SsisExpressionToken fnTok)
        {
            var openParen = Advance(); // consume '('
            if (!EnterDepth(openParen)) return new SsisErrorNode(fnTok.Start, fnTok.Length);
            try
            {
                var args = new List<SsisExprNode>();
                if (!(Current.Kind == SsisExpressionTokenKind.Punctuation && Current.Text == ")"))
                {
                    while (!limitTriggered && Current.Kind != SsisExpressionTokenKind.EndOfFile)
                    {
                        if (args.Count >= limits.MaxFunctionArgs)
                        {
                            diagnostics.Add(new SsisExpressionDiagnostic(
                                SsisExpressionDiagnosticCodes.InvalidArgumentCount,
                                SsisExpressionDiagnosticSeverity.Error,
                                $"Function '{fnTok.Text}' exceeds maximum argument count ({limits.MaxFunctionArgs}).",
                                Current.Start,
                                Math.Max(1, Current.Length)));
                            break;
                        }
                        args.Add(ParseConditional());
                        if (!MatchPunctuation(",")) break;
                    }
                }

                var endPos = Current.Start + Current.Length;
                if (!MatchPunctuation(")"))
                {
                    diagnostics.Add(new SsisExpressionDiagnostic(
                        SsisExpressionDiagnosticCodes.ExpectedToken,
                        SsisExpressionDiagnosticSeverity.Error,
                        $"Expected ')' after arguments to '{fnTok.Text}'.",
                        Current.Start,
                        Math.Max(1, Current.Length)));
                    endPos = Current.Start;
                }
                return TrackNode(new SsisFunctionCallNode(fnTok.Text, args, fnTok.Start, Math.Max(1, endPos - fnTok.Start)));
            }
            finally
            {
                depth--;
            }
        }

        private (SsisDataType Type, SsisExpressionToken CloseTok) ParseTypeSpec(SsisExpressionToken openTok)
        {
            var typeTok = Current;
            if (typeTok.Kind != SsisExpressionTokenKind.TypeKeyword
                || !SsisDataType.TryParseKind(typeTok.Text, out var kind))
            {
                diagnostics.Add(new SsisExpressionDiagnostic(
                    SsisExpressionDiagnosticCodes.InvalidCastSpec,
                    SsisExpressionDiagnosticSeverity.Error,
                    $"Expected an SSIS data type (e.g. DT_WSTR, DT_I4, DT_NUMERIC) instead of '{typeTok.Text}'.",
                    typeTok.Start,
                    Math.Max(1, typeTok.Length)));
                if (Current.Kind != SsisExpressionTokenKind.EndOfFile && Current.Text != ")") Advance();
                var fallbackClose = Current;
                MatchPunctuation(")");
                return (SsisDataType.Unknown, fallbackClose);
            }

            Advance();
            var args = new List<int>();
            var invalidArg = false;

            while (MatchPunctuation(","))
            {
                var argTok = Current;
                if (argTok.Kind == SsisExpressionTokenKind.NumberLiteral
                    && int.TryParse(argTok.Text, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsedInt))
                {
                    args.Add(parsedInt);
                    Advance();
                }
                else
                {
                    invalidArg = true;
                    diagnostics.Add(new SsisExpressionDiagnostic(
                        SsisExpressionDiagnosticCodes.InvalidCastSpec,
                        SsisExpressionDiagnosticSeverity.Error,
                        $"Type parameter for {typeTok.Text} must be an integer constant.",
                        argTok.Start,
                        Math.Max(1, argTok.Length)));
                    if (Current.Kind != SsisExpressionTokenKind.EndOfFile && Current.Text != ")" && Current.Text != ",") Advance();
                }
            }

            var closeTok = Current;
            if (!MatchPunctuation(")"))
            {
                diagnostics.Add(new SsisExpressionDiagnostic(
                    SsisExpressionDiagnosticCodes.ExpectedToken,
                    SsisExpressionDiagnosticSeverity.Error,
                    $"Expected ')' to close type specification '{typeTok.Text}'.",
                    openTok.Start,
                    openTok.Length));
            }

            if (invalidArg) return (SsisDataType.DefaultForKind(kind), closeTok);

            var spanStart = openTok.Start;
            var spanLen = Math.Max(1, (closeTok.Start + closeTok.Length) - spanStart);
            var validated = ValidateTypeSpec(kind, args, typeTok.Text, spanStart, spanLen);
            return (validated, closeTok);
        }

        private SsisDataType ValidateTypeSpec(SsisDataTypeKind kind, List<int> args, string name, int start, int length)
        {
            switch (kind)
            {
                case SsisDataTypeKind.Wstr:
                    if (args.Count != 1 || args[0] < 1 || args[0] > 4000)
                    {
                        diagnostics.Add(new SsisExpressionDiagnostic(
                            SsisExpressionDiagnosticCodes.InvalidCastSpec,
                            SsisExpressionDiagnosticSeverity.Error,
                            "DT_WSTR requires a length between 1 and 4000, e.g. (DT_WSTR, 50).",
                            start, length));
                        return SsisDataType.Wstr(4000);
                    }
                    return SsisDataType.Wstr(args[0]);

                case SsisDataTypeKind.Str:
                    if (args.Count != 2 || args[0] < 1 || args[0] > 8000 || args[1] < 1)
                    {
                        diagnostics.Add(new SsisExpressionDiagnostic(
                            SsisExpressionDiagnosticCodes.InvalidCastSpec,
                            SsisExpressionDiagnosticSeverity.Error,
                            "DT_STR requires length (1..8000) and code page, e.g. (DT_STR, 50, 1252).",
                            start, length));
                        return SsisDataType.Str(255, 1252);
                    }
                    return SsisDataType.Str(args[0], args[1]);

                case SsisDataTypeKind.Numeric:
                    if (args.Count != 2 || args[0] < 1 || args[0] > 38 || args[1] < 0 || args[1] > args[0])
                    {
                        diagnostics.Add(new SsisExpressionDiagnostic(
                            SsisExpressionDiagnosticCodes.InvalidCastSpec,
                            SsisExpressionDiagnosticSeverity.Error,
                            "DT_NUMERIC requires precision (1..38) and scale (0..precision), e.g. (DT_NUMERIC, 18, 2).",
                            start, length));
                        return SsisDataType.Numeric(18, 2);
                    }
                    return SsisDataType.Numeric(args[0], args[1]);

                case SsisDataTypeKind.Decimal:
                    if (args.Count != 1 || args[0] < 0 || args[0] > 28)
                    {
                        diagnostics.Add(new SsisExpressionDiagnostic(
                            SsisExpressionDiagnosticCodes.InvalidCastSpec,
                            SsisExpressionDiagnosticSeverity.Error,
                            "DT_DECIMAL requires scale (0..28), e.g. (DT_DECIMAL, 4).",
                            start, length));
                        return SsisDataType.Decimal(4);
                    }
                    return SsisDataType.Decimal(args[0]);

                case SsisDataTypeKind.Bytes:
                    if (args.Count != 1 || args[0] < 1 || args[0] > 8000)
                    {
                        diagnostics.Add(new SsisExpressionDiagnostic(
                            SsisExpressionDiagnosticCodes.InvalidCastSpec,
                            SsisExpressionDiagnosticSeverity.Error,
                            "DT_BYTES requires length (1..8000), e.g. (DT_BYTES, 16).",
                            start, length));
                        return SsisDataType.Bytes(256);
                    }
                    return SsisDataType.Bytes(args[0]);

                case SsisDataTypeKind.DbTime2 or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.DbTimestampOffset:
                    if (args.Count != 1 || args[0] < 0 || args[0] > 7)
                    {
                        diagnostics.Add(new SsisExpressionDiagnostic(
                            SsisExpressionDiagnosticCodes.InvalidCastSpec,
                            SsisExpressionDiagnosticSeverity.Error,
                            $"{name} requires fractional seconds scale (0..7).",
                            start, length));
                        return SsisDataType.DefaultForKind(kind);
                    }
                    return new SsisDataType(kind, Scale: args[0]);

                case SsisDataTypeKind.Text:
                    if (args.Count != 1 || args[0] < 1)
                    {
                        diagnostics.Add(new SsisExpressionDiagnostic(
                            SsisExpressionDiagnosticCodes.InvalidCastSpec,
                            SsisExpressionDiagnosticSeverity.Error,
                            "DT_TEXT requires a code page parameter, e.g. (DT_TEXT, 1252).",
                            start, length));
                        return SsisDataType.Text(1252);
                    }
                    return SsisDataType.Text(args[0]);

                default:
                    if (args.Count != 0)
                    {
                        diagnostics.Add(new SsisExpressionDiagnostic(
                            SsisExpressionDiagnosticCodes.InvalidCastSpec,
                            SsisExpressionDiagnosticSeverity.Error,
                            $"{name} does not accept type parameters.",
                            start, length));
                    }
                    return SsisDataType.DefaultForKind(kind);
            }
        }

        private SsisExprNode ParseNumericLiteral(SsisExpressionToken tok)
        {
            var raw = tok.Text;
            var upper = raw.ToUpperInvariant();

            if (upper.StartsWith("0X", StringComparison.Ordinal))
            {
                var hexBody = upper[2..].TrimEnd('U', 'L');
                var unsigned = upper.Contains('U');
                var isLong = upper.Contains('L');
                if (unsigned && ulong.TryParse(hexBody, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out var ul))
                {
                    if (!isLong && ul <= uint.MaxValue) return new SsisLiteralNode(new SsisValue(SsisDataType.UI4, (uint)ul), tok.Start, tok.Length);
                    return new SsisLiteralNode(new SsisValue(SsisDataType.UI8, ul), tok.Start, tok.Length);
                }
                if (long.TryParse(hexBody, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out var hl))
                {
                    if (!isLong && hl >= int.MinValue && hl <= int.MaxValue) return new SsisLiteralNode(SsisValue.FromI4((int)hl), tok.Start, tok.Length);
                    return new SsisLiteralNode(SsisValue.FromI8(hl), tok.Start, tok.Length);
                }
                diagnostics.Add(new SsisExpressionDiagnostic(
                    SsisExpressionDiagnosticCodes.ArithmeticOverflow,
                    SsisExpressionDiagnosticSeverity.Error,
                    $"Hexadecimal literal '{raw}' is invalid or out of range.",
                    tok.Start, tok.Length));
                return new SsisErrorNode(tok.Start, tok.Length);
            }

            if (upper.EndsWith('F'))
            {
                if (float.TryParse(raw[..^1], NumberStyles.Float, CultureInfo.InvariantCulture, out var f) && float.IsFinite(f))
                    return new SsisLiteralNode(new SsisValue(SsisDataType.R4, f), tok.Start, tok.Length);
            }
            else if (upper.EndsWith('D'))
            {
                if (double.TryParse(raw[..^1], NumberStyles.Float, CultureInfo.InvariantCulture, out var d) && double.IsFinite(d))
                    return new SsisLiteralNode(SsisValue.FromR8(d), tok.Start, tok.Length);
            }
            else if (upper.EndsWith('M'))
            {
                var bodyM = raw[..^1];
                if (decimal.TryParse(bodyM, NumberStyles.Number, CultureInfo.InvariantCulture, out var m))
                    return new SsisLiteralNode(SsisValue.FromDecimal(m, ScaleOf(m)), tok.Start, tok.Length);
                if (SsisValue.TryParseSqlDecimal(bodyM, out var sdm))
                    return new SsisLiteralNode(SsisValue.FromSqlDecimal(sdm, Math.Clamp(PrecisionOf(bodyM), Math.Max(1, (int)sdm.Scale), 38), sdm.Scale), tok.Start, tok.Length);
            }
            else if (raw.Contains('.') || upper.Contains('E'))
            {
                // In SSIS, decimal literals like 0.00 or 12.34 evaluate as DT_NUMERIC/decimal unless scientific notation
                if (!upper.Contains('E'))
                {
                    if (decimal.TryParse(raw, NumberStyles.Number, CultureInfo.InvariantCulture, out var dec))
                    {
                        var scale = ScaleOf(dec);
                        var precision = Math.Clamp(PrecisionOf(raw), Math.Max(1, scale), 38);
                        return new SsisLiteralNode(SsisValue.FromNumeric(dec, precision, scale), tok.Start, tok.Length);
                    }
                    if (SsisValue.TryParseSqlDecimal(raw, out var sd))
                    {
                        var scale = (int)sd.Scale;
                        var precision = Math.Clamp(PrecisionOf(raw), Math.Max(1, scale), 38);
                        return new SsisLiteralNode(SsisValue.FromSqlDecimal(sd, precision, scale), tok.Start, tok.Length);
                    }
                }
                if (double.TryParse(raw, NumberStyles.Float, CultureInfo.InvariantCulture, out var dbl) && double.IsFinite(dbl))
                {
                    return new SsisLiteralNode(SsisValue.FromR8(dbl), tok.Start, tok.Length);
                }
            }
            else
            {
                var body = upper.TrimEnd('U', 'L');
                var unsigned = upper.Contains('U');
                var isLong = upper.Contains('L');
                if (unsigned)
                {
                    if (ulong.TryParse(body, NumberStyles.Integer, CultureInfo.InvariantCulture, out var u))
                    {
                        if (!isLong && u <= uint.MaxValue) return new SsisLiteralNode(new SsisValue(SsisDataType.UI4, (uint)u), tok.Start, tok.Length);
                        return new SsisLiteralNode(new SsisValue(SsisDataType.UI8, u), tok.Start, tok.Length);
                    }
                }
                else
                {
                    if (!isLong && int.TryParse(body, NumberStyles.Integer, CultureInfo.InvariantCulture, out var i4))
                        return new SsisLiteralNode(SsisValue.FromI4(i4), tok.Start, tok.Length);
                    if (long.TryParse(body, NumberStyles.Integer, CultureInfo.InvariantCulture, out var i8))
                        return new SsisLiteralNode(SsisValue.FromI8(i8), tok.Start, tok.Length);
                    if (decimal.TryParse(body, NumberStyles.Integer, CultureInfo.InvariantCulture, out var dec))
                        return new SsisLiteralNode(SsisValue.FromNumeric(dec, Math.Clamp(body.Length, 1, 38), 0), tok.Start, tok.Length);
                    if (SsisValue.TryParseSqlDecimal(body, out var sd))
                        return new SsisLiteralNode(SsisValue.FromSqlDecimal(sd, Math.Clamp(body.Length, 1, 38), 0), tok.Start, tok.Length);
                }
            }

            diagnostics.Add(new SsisExpressionDiagnostic(
                SsisExpressionDiagnosticCodes.ArithmeticOverflow,
                SsisExpressionDiagnosticSeverity.Error,
                $"Numeric literal '{raw}' is invalid or out of range.",
                tok.Start, tok.Length));
            return new SsisErrorNode(tok.Start, tok.Length);
        }

        private static string ExtractLineageId(string raw)
        {
            if (raw.StartsWith("#{", StringComparison.Ordinal))
            {
                return raw.EndsWith('}') ? raw[2..^1] : raw[2..];
            }
            if (raw.StartsWith('#'))
            {
                return raw[1..];
            }
            return raw;
        }

        private static (string Namespace, string Name) ParseVariableName(string raw)
        {
            var inner = raw;
            if (inner.StartsWith("@[", StringComparison.Ordinal))
            {
                inner = inner.EndsWith(']') ? inner[2..^1] : inner[2..];
            }
            else if (inner.StartsWith('@'))
            {
                inner = inner[1..];
            }

            var sep = inner.IndexOf("::", StringComparison.Ordinal);
            if (sep >= 0)
            {
                return (inner[..sep].Trim(), inner[(sep + 2)..].Trim());
            }
            return (string.Empty, inner.Trim());
        }

        private static int ScaleOf(decimal value)
        {
            var bits = decimal.GetBits(value);
            return (bits[3] >> 16) & 0x7F;
        }

        private static int PrecisionOf(string literal)
        {
            var count = 0;
            foreach (var c in literal)
            {
                if (char.IsDigit(c)) count++;
            }
            return Math.Max(1, count);
        }

        private static int EndOf(SsisExprNode node) => node.Start + node.Length;
    }
}
