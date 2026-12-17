namespace Varia.Backend.BigQuery;

/// <summary>Bounds for <see cref="GoogleSqlParser"/>.</summary>
internal sealed record GoogleSqlParserOptions(
    int MaxInputLength = GoogleSqlParser.DefaultMaxInputLength,
    int MaxNestingDepth = GoogleSqlParser.DefaultMaxNestingDepth);

/// <summary>Internal work counters emitted by <see cref="GoogleSqlParser.ParseWithStats"/> for linearity verification.</summary>
internal readonly record struct GoogleSqlParseStats(
    int TokenCount,
    int ConsumedSteps,
    int RecoverySteps,
    int RewoundTokens,
    bool BudgetExhausted)
{
    public int TotalSteps => ConsumedSteps + RecoverySteps;
}

/// <summary>
/// Zero-dependency, trivia-preserving, bounded recursive-descent GoogleSQL CST/AST parser.
/// Never throws on malformed, unsupported, oversized, or deeply nested input: every failed
/// statement falls back cleanly to <see cref="GoogleSqlUnparsedStatement"/> while preserving
/// exact byte-for-byte source round-trip and continuing to parse valid sibling statements.
/// </summary>
/// <remarks>
/// <c>CREATE SEARCH INDEX</c>, <c>CREATE VECTOR INDEX</c>, <c>CREATE ROW ACCESS POLICY</c> and reservation DDL parse as
/// <see cref="GoogleSqlUtilityStatement"/> token runs, like the <c>DROP</c>/<c>ALTER</c> forms.
/// </remarks>
internal static class GoogleSqlParser
{
    public const int DefaultMaxInputLength = 1_000_000;
    public const int DefaultMaxNestingDepth = 128;

    /// <summary>Official GoogleSQL reserved keywords (cannot be used as unquoted identifiers or implicit aliases).</summary>
    internal static readonly HashSet<string> ReservedKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "ALL", "AND", "ANY", "ARRAY", "AS", "ASC", "ASSERT_ROWS_MODIFIED", "AT", "BETWEEN", "BY",
        "CASE", "CAST", "COLLATE", "CONTAINS", "CREATE", "CROSS", "CUBE", "CURRENT", "DEFAULT",
        "DEFINE", "DESC", "DISTINCT", "ELSE", "END", "ENUM", "ESCAPE", "EXCEPT", "EXCLUDE", "EXISTS",
        "EXTRACT", "FALSE", "FETCH", "FOLLOWING", "FOR", "FROM", "FULL", "GROUP", "GROUPING", "GROUPS",
        "HASH", "HAVING", "IF", "IGNORE", "IN", "INNER", "INTERSECT", "INTERVAL", "INTO", "IS", "JOIN",
        "LATERAL", "LEFT", "LIKE", "LIMIT", "LOOKUP", "MERGE", "NATURAL", "NEW", "NO", "NOT", "NULL",
        "NULLS", "OF", "ON", "OR", "ORDER", "OUTER", "OVER", "PARTITION", "PRECEDING", "PROTO",
        "QUALIFY", "RANGE", "RECURSIVE", "RESPECT", "RIGHT", "ROLLUP", "ROWS", "SELECT", "SET", "SOME",
        "STRUCT", "TABLESAMPLE", "THEN", "TO", "TREAT", "TRUE", "UNBOUNDED", "UNION", "UNNEST",
        "USING", "WHEN", "WHERE", "WINDOW", "WITH", "WITHIN"
    };

    static readonly HashSet<string> FunctionLikeKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "CAST", "SAFE_CAST", "EXTRACT", "SUBSTRING", "COALESCE", "IFNULL", "NULLIF", "TREAT", "IF"
    };

    static readonly HashSet<string> NiladicFunctions = new(StringComparer.OrdinalIgnoreCase)
    {
        "CURRENT_DATE", "CURRENT_DATETIME", "CURRENT_TIME", "CURRENT_TIMESTAMP"
    };

    static readonly HashSet<string> PlainScalarTypes = new(StringComparer.OrdinalIgnoreCase)
    {
        "BOOL", "BOOLEAN", "INT64", "INT", "SMALLINT", "INTEGER", "BIGINT", "TINYINT", "BYTEINT",
        "FLOAT64", "DATE", "DATETIME", "TIME", "TIMESTAMP", "INTERVAL", "GEOGRAPHY", "JSON"
    };

    static readonly HashSet<string> ParameterizedScalarTypes = new(StringComparer.OrdinalIgnoreCase)
    {
        "STRING", "BYTES", "NUMERIC", "DECIMAL", "BIGNUMERIC", "BIGDECIMAL"
    };

    static readonly HashSet<string> TypedLiteralKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "DATE", "DATETIME", "TIME", "TIMESTAMP", "NUMERIC", "DECIMAL", "BIGNUMERIC", "BIGDECIMAL", "JSON"
    };

    static readonly HashSet<string> BlockEndStopWords = new(StringComparer.OrdinalIgnoreCase)
    {
        "END", "ELSE", "ELSEIF", "EXCEPTION", "UNTIL", "WHEN"
    };

    static readonly HashSet<string> UtilityStatementStarters = new(StringComparer.OrdinalIgnoreCase)
    {
        "DROP", "ALTER", "TRUNCATE", "UNDROP", "EXPORT", "LOAD", "GRANT", "REVOKE", "ASSERT", "ANALYZE", "EXPLAIN", "DESCRIBE"
    };

    static readonly HashSet<string> ValidStatementStarters = new(StringComparer.OrdinalIgnoreCase)
    {
        "SELECT", "WITH", "FROM",
        "INSERT", "UPDATE", "DELETE", "MERGE",
        "CREATE", "DECLARE", "SET",
        "BEGIN", "COMMIT", "ROLLBACK",
        "IF", "LOOP", "WHILE", "FOR", "REPEAT", "CASE",
        "CALL", "EXECUTE", "RAISE",
        "BREAK", "CONTINUE", "LEAVE", "ITERATE", "RETURN",
        "DROP", "ALTER", "TRUNCATE", "UNDROP", "EXPORT", "LOAD", "GRANT", "REVOKE", "ASSERT", "ANALYZE", "EXPLAIN", "DESCRIBE"
    };

    /// <summary>Parses a GoogleSQL script into a lossless CST with structured diagnostics.</summary>
    public static GoogleSqlScript Parse(string sql, GoogleSqlParserOptions? options = null) =>
        ParseWithStats(sql, options).Script;

    /// <summary>Parses a GoogleSQL script and returns internal work counters for linearity checks.</summary>
    internal static (GoogleSqlScript Script, GoogleSqlParseStats Stats) ParseWithStats(string sql, GoogleSqlParserOptions? options = null)
    {
        ArgumentNullException.ThrowIfNull(sql);
        var opts = options ?? new GoogleSqlParserOptions();
        var maxLen = opts.MaxInputLength > 0 ? opts.MaxInputLength : DefaultMaxInputLength;
        var maxDepth = opts.MaxNestingDepth > 0 ? opts.MaxNestingDepth : DefaultMaxNestingDepth;

        if (sql.Length > maxLen)
        {
            var diag = new GoogleSqlDiagnostic(
                GoogleSqlDiagnosticCode.InputTooLong,
                $"Input length {sql.Length} exceeds maximum supported length of {maxLen} characters.",
                0,
                sql.Length,
                1,
                1);
            var rawToken = new GoogleSqlToken(
                GoogleSqlTokenKind.UnparsedBlock,
                GoogleSqlTokenRole.Unparsed,
                sql,
                0,
                1,
                1,
                [],
                []);
            var eof = new GoogleSqlToken(
                GoogleSqlTokenKind.EndOfFile,
                GoogleSqlTokenRole.EndOfFile,
                "",
                0,
                1,
                1,
                [],
                []);
            var unparsed = new GoogleSqlUnparsedStatement([rawToken], null, diag);
            return (new GoogleSqlScript([unparsed], eof, [diag]), new GoogleSqlParseStats(1, 0, 1, 0, false));
        }

        var diagnostics = new List<GoogleSqlDiagnostic>();
        var tokens = Lex(sql, diagnostics);
        var state = new ParserState(tokens, diagnostics, maxDepth);
        var script = state.ParseScript();
        return (script, state.GetStats());
    }

    // ========================================================================
    // Lossless Lexer
    // ========================================================================

    static List<GoogleSqlToken> Lex(string sql, List<GoogleSqlDiagnostic> diagnostics)
    {
        var tokens = new List<GoogleSqlToken>(Math.Max(16, sql.Length / 6));
        var n = sql.Length;
        var pos = 0;
        var line = 1;
        var col = 1;

        void AdvanceChar()
        {
            if (sql[pos] == '\r')
            {
                if (pos + 1 < n && sql[pos + 1] == '\n') pos += 2;
                else pos++;
                line++;
                col = 1;
            }
            else if (sql[pos] == '\n')
            {
                pos++;
                line++;
                col = 1;
            }
            else
            {
                pos++;
                col++;
            }
        }

        void AdvanceSpan(int count)
        {
            var target = pos + count;
            while (pos < target && pos < n) AdvanceChar();
        }

        List<GoogleSqlTrivia> ScanTrivia(bool trailing)
        {
            List<GoogleSqlTrivia>? list = null;
            while (pos < n)
            {
                var c = sql[pos];
                if (c is '\r' or '\n')
                {
                    var start = pos;
                    var tLine = line;
                    var tCol = col;
                    if (c == '\r' && pos + 1 < n && sql[pos + 1] == '\n')
                    {
                        pos += 2;
                        line++;
                        col = 1;
                    }
                    else
                    {
                        pos++;
                        line++;
                        col = 1;
                    }
                    (list ??= []).Add(new(GoogleSqlTriviaKind.NewLine, sql[start..pos], start, tLine, tCol));
                    if (trailing) break;
                    continue;
                }

                if (IsHorizontalSpace(c))
                {
                    var start = pos;
                    var tLine = line;
                    var tCol = col;
                    while (pos < n && IsHorizontalSpace(sql[pos])) { pos++; col++; }
                    (list ??= []).Add(new(GoogleSqlTriviaKind.Whitespace, sql[start..pos], start, tLine, tCol));
                    continue;
                }

                if (c == '#')
                {
                    var start = pos;
                    var tLine = line;
                    var tCol = col;
                    while (pos < n && sql[pos] != '\n' && sql[pos] != '\r') { pos++; col++; }
                    (list ??= []).Add(new(GoogleSqlTriviaKind.HashComment, sql[start..pos], start, tLine, tCol));
                    continue;
                }

                if (c == '-' && pos + 1 < n && sql[pos + 1] == '-')
                {
                    var start = pos;
                    var tLine = line;
                    var tCol = col;
                    while (pos < n && sql[pos] != '\n' && sql[pos] != '\r') { pos++; col++; }
                    (list ??= []).Add(new(GoogleSqlTriviaKind.DashComment, sql[start..pos], start, tLine, tCol));
                    continue;
                }

                if (c == '/' && pos + 1 < n && sql[pos + 1] == '*')
                {
                    // BigQuery does NOT nest block comments.
                    var close = sql.IndexOf("*/", pos + 2, StringComparison.Ordinal);
                    var end = close < 0 ? n : close + 2;
                    // For trailing trivia, leave multi-line block comments as leading trivia of the next token.
                    if (trailing && sql.AsSpan(pos, end - pos).IndexOfAny('\r', '\n') >= 0)
                        break;
                    var start = pos;
                    var tLine = line;
                    var tCol = col;
                    AdvanceSpan(end - start);
                    var unterminated = close < 0;
                    if (unterminated)
                    {
                        diagnostics.Add(new(
                            GoogleSqlDiagnosticCode.UnterminatedBlockComment,
                            "Unterminated block comment.",
                            start,
                            end - start,
                            tLine,
                            tCol));
                    }
                    (list ??= []).Add(new(GoogleSqlTriviaKind.BlockComment, sql[start..end], start, tLine, tCol, unterminated));
                    continue;
                }

                break;
            }
            return list ?? [];
        }

        while (true)
        {
            var leading = ScanTrivia(trailing: false);
            if (pos >= n)
            {
                tokens.Add(new(
                    GoogleSqlTokenKind.EndOfFile,
                    GoogleSqlTokenRole.EndOfFile,
                    "",
                    pos,
                    line,
                    col,
                    leading,
                    []));
                break;
            }

            var tokStart = pos;
            var tokLine = line;
            var tokCol = col;
            var c = sql[pos];
            GoogleSqlTokenKind kind;
            GoogleSqlTokenRole role = GoogleSqlTokenRole.Unclassified;
            var unterminated = false;

            if (c == '`')
            {
                kind = GoogleSqlTokenKind.BacktickIdentifier;
                if (!ScanQuoted(sql, pos, '`', triple: false, out var end))
                {
                    unterminated = true;
                    diagnostics.Add(new(
                        GoogleSqlDiagnosticCode.UnterminatedIdentifier,
                        "Unterminated backtick identifier.",
                        tokStart,
                        end - tokStart,
                        tokLine,
                        tokCol));
                }
                AdvanceSpan(end - pos);
            }
            else if (c is '\'' or '"')
            {
                kind = GoogleSqlTokenKind.StringLiteral;
                role = GoogleSqlTokenRole.Literal;
                var triple = pos + 2 < n && sql[pos + 1] == c && sql[pos + 2] == c;
                if (!ScanQuoted(sql, pos, c, triple, out var end))
                {
                    unterminated = true;
                    diagnostics.Add(new(
                        GoogleSqlDiagnosticCode.UnterminatedString,
                        "Unterminated string literal.",
                        tokStart,
                        end - tokStart,
                        tokLine,
                        tokCol));
                }
                AdvanceSpan(end - pos);
            }
            else if (TryMatchStringPrefix(sql, pos, out var prefixLen))
            {
                kind = GoogleSqlTokenKind.StringLiteral;
                role = GoogleSqlTokenRole.Literal;
                var quotePos = pos + prefixLen;
                var quote = sql[quotePos];
                var triple = quotePos + 2 < n && sql[quotePos + 1] == quote && sql[quotePos + 2] == quote;
                if (!ScanQuoted(sql, quotePos, quote, triple, out var end))
                {
                    unterminated = true;
                    diagnostics.Add(new(
                        GoogleSqlDiagnosticCode.UnterminatedString,
                        "Unterminated string literal.",
                        tokStart,
                        end - tokStart,
                        tokLine,
                        tokCol));
                }
                AdvanceSpan(end - pos);
            }
            else if (c == '@' && pos + 1 < n && sql[pos + 1] == '@' && pos + 2 < n && IsWordStart(sql[pos + 2]))
            {
                kind = GoogleSqlTokenKind.SystemVariable;
                role = GoogleSqlTokenRole.SystemVariable;
                var end = pos + 3;
                while (end < n && (IsWordPart(sql[end]) || (sql[end] == '.' && end + 1 < n && IsWordStart(sql[end + 1]))))
                    end++;
                AdvanceSpan(end - pos);
            }
            else if (c == '@' && pos + 1 < n && IsWordStart(sql[pos + 1]))
            {
                kind = GoogleSqlTokenKind.Parameter;
                role = GoogleSqlTokenRole.ParameterName;
                var end = pos + 2;
                while (end < n && IsWordPart(sql[end])) end++;
                AdvanceSpan(end - pos);
            }
            else if (c == '?')
            {
                kind = GoogleSqlTokenKind.PositionalParameter;
                role = GoogleSqlTokenRole.ParameterName;
                AdvanceChar();
            }
            else if (IsWordStart(c))
            {
                kind = GoogleSqlTokenKind.Word;
                var end = pos + 1;
                while (end < n && IsWordPart(sql[end])) end++;
                AdvanceSpan(end - pos);
            }
            else if (c == '0' && pos + 1 < n && sql[pos + 1] is 'x' or 'X' && pos + 2 < n && char.IsAsciiHexDigit(sql[pos + 2]))
            {
                kind = GoogleSqlTokenKind.NumberLiteral;
                role = GoogleSqlTokenRole.Literal;
                var end = pos + 2;
                while (end < n && char.IsAsciiHexDigit(sql[end])) end++;
                AdvanceSpan(end - pos);
            }
            else if (char.IsAsciiDigit(c) || (c == '.' && pos + 1 < n && char.IsAsciiDigit(sql[pos + 1])))
            {
                kind = GoogleSqlTokenKind.NumberLiteral;
                role = GoogleSqlTokenRole.Literal;
                var end = pos;
                if (c == '.')
                {
                    end++;
                    while (end < n && char.IsAsciiDigit(sql[end])) end++;
                }
                else
                {
                    while (end < n && char.IsAsciiDigit(sql[end])) end++;
                    if (end < n && sql[end] == '.')
                    {
                        var afterDot = end + 1;
                        // Keep `5.` and `5.e3` as float literals, but do NOT swallow `.` before an
                        // identifier segment such as `my-proj-123.ds.tbl`.
                        var isMemberDot = afterDot < n && IsWordStart(sql[afterDot]) && !IsExponentStart(sql, afterDot);
                        if (!isMemberDot)
                        {
                            end++;
                            while (end < n && char.IsAsciiDigit(sql[end])) end++;
                        }
                    }
                }
                if (end < n && IsExponentStart(sql, end))
                {
                    var exp = end + 1;
                    if (exp < n && sql[exp] is '+' or '-') exp++;
                    end = exp + 1;
                    while (end < n && char.IsAsciiDigit(sql[end])) end++;
                }
                AdvanceSpan(end - pos);
            }
            else
            {
                var next = pos + 1 < n ? sql[pos + 1] : '\0';
                (kind, role, var len) = (c, next) switch
                {
                    ('|', '>') => (GoogleSqlTokenKind.Pipe, GoogleSqlTokenRole.Operator, 2),
                    ('|', '|') => (GoogleSqlTokenKind.Concat, GoogleSqlTokenRole.Operator, 2),
                    ('=', '>') => (GoogleSqlTokenKind.Arrow, GoogleSqlTokenRole.Operator, 2),
                    ('=', '=') => (GoogleSqlTokenKind.DoubleEqual, GoogleSqlTokenRole.Operator, 2),
                    ('!', '=') => (GoogleSqlTokenKind.NotEqual, GoogleSqlTokenRole.Operator, 2),
                    ('<', '>') => (GoogleSqlTokenKind.NotEqual, GoogleSqlTokenRole.Operator, 2),
                    ('<', '=') => (GoogleSqlTokenKind.LessThanOrEqual, GoogleSqlTokenRole.Operator, 2),
                    ('>', '=') => (GoogleSqlTokenKind.GreaterThanOrEqual, GoogleSqlTokenRole.Operator, 2),
                    ('(', _) => (GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, 1),
                    (')', _) => (GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, 1),
                    ('[', _) => (GoogleSqlTokenKind.OpenBracket, GoogleSqlTokenRole.Punctuation, 1),
                    (']', _) => (GoogleSqlTokenKind.CloseBracket, GoogleSqlTokenRole.Punctuation, 1),
                    (',', _) => (GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation, 1),
                    ('.', _) => (GoogleSqlTokenKind.Dot, GoogleSqlTokenRole.Punctuation, 1),
                    (';', _) => (GoogleSqlTokenKind.Semicolon, GoogleSqlTokenRole.Punctuation, 1),
                    (':', _) => (GoogleSqlTokenKind.Colon, GoogleSqlTokenRole.Punctuation, 1),
                    ('+', _) => (GoogleSqlTokenKind.Plus, GoogleSqlTokenRole.Operator, 1),
                    ('-', _) => (GoogleSqlTokenKind.Minus, GoogleSqlTokenRole.Operator, 1),
                    ('*', _) => (GoogleSqlTokenKind.Star, GoogleSqlTokenRole.Operator, 1),
                    ('/', _) => (GoogleSqlTokenKind.Slash, GoogleSqlTokenRole.Operator, 1),
                    ('%', _) => (GoogleSqlTokenKind.Percent, GoogleSqlTokenRole.Operator, 1),
                    ('&', _) => (GoogleSqlTokenKind.Ampersand, GoogleSqlTokenRole.Operator, 1),
                    ('|', _) => (GoogleSqlTokenKind.Bar, GoogleSqlTokenRole.Operator, 1),
                    ('^', _) => (GoogleSqlTokenKind.Caret, GoogleSqlTokenRole.Operator, 1),
                    ('~', _) => (GoogleSqlTokenKind.Tilde, GoogleSqlTokenRole.Operator, 1),
                    ('=', _) => (GoogleSqlTokenKind.Equal, GoogleSqlTokenRole.Operator, 1),
                    ('<', _) => (GoogleSqlTokenKind.LessThan, GoogleSqlTokenRole.Operator, 1),
                    ('>', _) => (GoogleSqlTokenKind.GreaterThan, GoogleSqlTokenRole.Operator, 1),
                    _ => (GoogleSqlTokenKind.Unknown, GoogleSqlTokenRole.Unclassified, 1)
                };
                AdvanceSpan(len);
            }

            var text = sql[tokStart..pos];
            var trailing = ScanTrivia(trailing: true);
            tokens.Add(new(kind, role, text, tokStart, tokLine, tokCol, leading, trailing, unterminated));
        }

        return tokens;
    }

    static bool IsHorizontalSpace(char c) => c is ' ' or '\t' or '\f' or '\v' or '\u00A0' or '\uFEFF';
    static bool IsWordStart(char c) => char.IsAsciiLetter(c) || c == '_';
    static bool IsWordPart(char c) => char.IsAsciiLetterOrDigit(c) || c == '_';

    static bool IsExponentStart(string sql, int pos)
    {
        var n = sql.Length;
        if (pos >= n || sql[pos] is not ('e' or 'E')) return false;
        var exp = pos + 1;
        if (exp < n && sql[exp] is '+' or '-') exp++;
        if (exp >= n || !char.IsAsciiDigit(sql[exp])) return false;
        while (exp < n && char.IsAsciiDigit(sql[exp])) exp++;
        return exp >= n || !IsWordPart(sql[exp]);
    }

    static bool TryMatchStringPrefix(string sql, int pos, out int length)
    {
        var n = sql.Length;
        length = 0;
        var c0 = sql[pos];
        if (c0 is not ('r' or 'R' or 'b' or 'B')) return false;
        if (pos + 1 < n && sql[pos + 1] is '\'' or '"')
        {
            length = 1;
            return true;
        }
        if (pos + 2 < n && sql[pos + 1] is 'r' or 'R' or 'b' or 'B'
            && char.ToLowerInvariant(sql[pos + 1]) != char.ToLowerInvariant(c0)
            && sql[pos + 2] is '\'' or '"')
        {
            length = 2;
            return true;
        }
        return false;
    }

    static bool ScanQuoted(string sql, int quoteAt, char quote, bool triple, out int end)
    {
        var n = sql.Length;
        var i = quoteAt + (triple ? 3 : 1);
        while (i < n)
        {
            var c = sql[i];
            if (c == '\\')
            {
                if (i + 1 >= n) { end = n; return false; }
                var next = sql[i + 1];
                if (!triple && next is '\r' or '\n') { end = i + 1; return false; }
                if (triple && next == '\r' && i + 2 < n && sql[i + 2] == '\n') i += 3;
                else i += 2;
                continue;
            }
            if (!triple && c is '\r' or '\n') { end = i; return false; }
            if (c == quote)
            {
                if (!triple) { end = i + 1; return true; }
                if (i + 2 < n && sql[i + 1] == quote && sql[i + 2] == quote) { end = i + 3; return true; }
            }
            i++;
        }
        end = n;
        return false;
    }

    /// <summary>Safe token category label for diagnostics — never exposes raw SQL text, identifiers, or literal values.</summary>
    static string DescribeToken(GoogleSqlToken tok) => tok.Kind switch
    {
        GoogleSqlTokenKind.EndOfFile => "end of input",
        GoogleSqlTokenKind.Word => "keyword or identifier",
        GoogleSqlTokenKind.BacktickIdentifier => "backtick identifier",
        GoogleSqlTokenKind.StringLiteral => "string literal",
        GoogleSqlTokenKind.NumberLiteral => "number literal",
        GoogleSqlTokenKind.Parameter => "query parameter",
        GoogleSqlTokenKind.PositionalParameter => "positional parameter",
        GoogleSqlTokenKind.SystemVariable => "system variable",
        GoogleSqlTokenKind.OpenParen => "'('",
        GoogleSqlTokenKind.CloseParen => "')'",
        GoogleSqlTokenKind.OpenBracket => "'['",
        GoogleSqlTokenKind.CloseBracket => "']'",
        GoogleSqlTokenKind.Comma => "','",
        GoogleSqlTokenKind.Dot => "'.'",
        GoogleSqlTokenKind.Semicolon => "';'",
        GoogleSqlTokenKind.Colon => "':'",
        GoogleSqlTokenKind.Pipe => "'|>'",
        GoogleSqlTokenKind.Arrow => "'=>'",
        GoogleSqlTokenKind.Concat => "'||'",
        GoogleSqlTokenKind.Equal => "'='",
        GoogleSqlTokenKind.DoubleEqual => "'=='",
        GoogleSqlTokenKind.NotEqual => "inequality operator",
        GoogleSqlTokenKind.LessThan => "'<'",
        GoogleSqlTokenKind.LessThanOrEqual => "'<='",
        GoogleSqlTokenKind.GreaterThan => "'>'",
        GoogleSqlTokenKind.GreaterThanOrEqual => "'>='",
        GoogleSqlTokenKind.Plus or GoogleSqlTokenKind.Minus or GoogleSqlTokenKind.Star
            or GoogleSqlTokenKind.Slash or GoogleSqlTokenKind.Percent
            or GoogleSqlTokenKind.Ampersand or GoogleSqlTokenKind.Bar
            or GoogleSqlTokenKind.Caret or GoogleSqlTokenKind.Tilde => "operator",
        _ => "unexpected character"
    };

    // ========================================================================
    // Recursive-Descent Parser State
    // ========================================================================

    sealed class ParseFailureException(GoogleSqlDiagnostic diagnostic) : Exception
    {
        public GoogleSqlDiagnostic Diagnostic { get; } = diagnostic;
    }

    sealed class BacktrackBudgetExhaustedException(GoogleSqlDiagnostic diagnostic) : Exception
    {
        public GoogleSqlDiagnostic Diagnostic { get; } = diagnostic;
    }

    sealed class ParserState
    {
        readonly List<GoogleSqlToken> _tokens;
        readonly List<GoogleSqlDiagnostic> _diagnostics;
        readonly int _maxDepth;
        readonly int[] _matchingCloseParen;
        readonly int[] _remainingEnds;
        readonly Dictionary<(int Pos, bool InBlock), GoogleSqlDiagnostic> _failedStatements = [];
        readonly HashSet<(GoogleSqlDiagnosticCode Code, int Start)> _seenDiagnostics = [];

        const string BudgetExhaustedMessage = "Speculative recovery budget exhausted; preserving scripting block verbatim.";

        int _pos;
        int _depth;
        int _openBlocks;
        int _backtrackBudget;
        bool _budgetExhausted;
        int _consumedSteps;
        int _recoverySteps;
        int _rewoundTokens;

        public ParserState(List<GoogleSqlToken> tokens, List<GoogleSqlDiagnostic> diagnostics, int maxDepth)
        {
            _tokens = tokens;
            _diagnostics = diagnostics;
            _maxDepth = maxDepth;
            _backtrackBudget = Math.Max(131_072, tokens.Count + (tokens.Count >> 1));
            foreach (var d in diagnostics) _seenDiagnostics.Add((d.Code, d.Start));

            // Precompute matching ')' indices in O(N) so StartsQuery / PeekStartsQuery runs in O(1) per paren level.
            _matchingCloseParen = new int[tokens.Count];
            Array.Fill(_matchingCloseParen, -1);
            var openStack = new Stack<int>();
            for (var i = 0; i < tokens.Count; i++)
            {
                if (tokens[i].Kind == GoogleSqlTokenKind.OpenParen)
                    openStack.Push(i);
                else if (tokens[i].Kind == GoogleSqlTokenKind.CloseParen && openStack.Count > 0)
                    _matchingCloseParen[openStack.Pop()] = i;
            }

            // Precompute suffix count of END keywords in O(N). Every GoogleSQL scripting block requires an END,
            // so _remainingEnds[i] is a strictly conservative upper bound on simultaneously open blocks from i onward.
            _remainingEnds = new int[tokens.Count + 1];
            for (var i = tokens.Count - 1; i >= 0; i--)
                _remainingEnds[i] = _remainingEnds[i + 1] + (tokens[i].IsKeyword("END") ? 1 : 0);
        }

        public GoogleSqlParseStats GetStats() =>
            new(_tokens.Count, _consumedSteps, _recoverySteps, _rewoundTokens, _budgetExhausted);

        GoogleSqlToken Current => _pos < _tokens.Count ? _tokens[_pos] : _tokens[^1];
        GoogleSqlToken Peek(int offset) => _pos + offset < _tokens.Count ? _tokens[_pos + offset] : _tokens[^1];
        GoogleSqlToken TokenAt(int index) => index >= 0 && index < _tokens.Count ? _tokens[index] : _tokens[^1];
        bool IsEof => Current.Kind == GoogleSqlTokenKind.EndOfFile;

        void EnterDepth()
        {
            if (++_depth > _maxDepth)
            {
                var tok = Current;
                throw new ParseFailureException(new(
                    GoogleSqlDiagnosticCode.NestingDepthExceeded,
                    $"Maximum nesting depth of {_maxDepth} exceeded.",
                    tok.Start,
                    tok.Length,
                    tok.Line,
                    tok.Column));
            }
        }

        void ExitDepth() => _depth--;

        GoogleSqlDiagnostic CreateBudgetExhaustedDiagnostic(GoogleSqlToken tok) =>
            new(
                GoogleSqlDiagnosticCode.MissingToken,
                BudgetExhaustedMessage,
                tok.Start,
                tok.Length,
                tok.Line,
                tok.Column);

        void EnterBlock()
        {
            if (_budgetExhausted || _backtrackBudget <= 0)
            {
                _budgetExhausted = true;
                throw new BacktrackBudgetExhaustedException(CreateBudgetExhaustedDiagnostic(Current));
            }
            if (_openBlocks + 1 > _remainingEnds[_pos])
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Unclosed scripting block; expected END.");
            _openBlocks++;
        }

        void ExitBlock() => _openBlocks--;

        bool IsScriptingBlockStarterAt(int offset)
        {
            var tok = Peek(offset);
            if (tok.Kind != GoogleSqlTokenKind.Word) return false;
            if (tok.IsKeyword("IF") || tok.IsKeyword("LOOP") || tok.IsKeyword("WHILE")
                || tok.IsKeyword("FOR") || tok.IsKeyword("REPEAT") || tok.IsKeyword("CASE"))
                return true;
            if (tok.IsKeyword("BEGIN"))
            {
                var next = Peek(offset + 1);
                return !(next.IsKeyword("TRANSACTION") || next.IsKeyword("TRAN")
                    || next.Kind is GoogleSqlTokenKind.Semicolon or GoogleSqlTokenKind.EndOfFile);
            }
            return false;
        }

        ParseFailureException Fail(GoogleSqlDiagnosticCode code, string message, GoogleSqlToken? token = null)
        {
            var tok = token ?? Current;
            if (token is null
                && code is GoogleSqlDiagnosticCode.UnexpectedToken or GoogleSqlDiagnosticCode.MissingToken or GoogleSqlDiagnosticCode.UnsupportedStatement
                && IsTemplateStart(Current, Peek(1)))
            {
                code = GoogleSqlDiagnosticCode.TemplateSyntaxDetected;
                message = "Template syntax encountered; preserving statement verbatim.";
            }
            return new ParseFailureException(new(code, message, tok.Start, tok.Length, tok.Line, tok.Column));
        }

        GoogleSqlToken Consume(GoogleSqlTokenRole role)
        {
            var tok = Current;
            if (tok.Kind == GoogleSqlTokenKind.EndOfFile)
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Unexpected end of input.", tok);
            if (tok.IsUnterminated)
            {
                var code = tok.Kind == GoogleSqlTokenKind.BacktickIdentifier
                    ? GoogleSqlDiagnosticCode.UnterminatedIdentifier
                    : GoogleSqlDiagnosticCode.UnterminatedString;
                var kindDesc = tok.Kind == GoogleSqlTokenKind.BacktickIdentifier ? "backtick identifier" : "string literal";
                throw Fail(code, $"Unterminated {kindDesc}.", tok);
            }
            if (IsTemplateStart(tok, Peek(1)))
                throw Fail(GoogleSqlDiagnosticCode.TemplateSyntaxDetected, "Template syntax encountered; preserving statement verbatim.", tok);
            _pos++;
            _consumedSteps++;
            return tok with { Role = role };
        }

        GoogleSqlToken ConsumeKind(GoogleSqlTokenKind expected, GoogleSqlTokenRole role, string? description = null)
        {
            if (Current.Kind != expected)
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, $"Expected {description ?? expected.ToString()}, found {DescribeToken(Current)}.");
            return Consume(role);
        }

        (GoogleSqlToken First, IReadOnlyList<GoogleSqlToken>? Additional) ConsumeStringOrBytesLiteral(
            GoogleSqlTokenRole role,
            bool allowBytes,
            string? description = null)
        {
            if (Current.Kind != GoogleSqlTokenKind.StringLiteral)
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, $"Expected {description ?? "string literal"}, found {DescribeToken(Current)}.");
            if (!allowBytes && Current.IsBytesString)
                throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, $"Expected {description ?? "string literal"}, found bytes literal.");

            var first = Consume(role);
            var isBytes = first.IsBytesString;
            var prev = first;
            List<GoogleSqlToken>? additional = null;

            // GoogleSQL concatenates adjacent string/bytes literal chunks separated only by
            // whitespace or comments, rejecting mixed string/bytes chunks and unseparated chunks.
            while (Current.Kind == GoogleSqlTokenKind.StringLiteral)
            {
                if (Current.Start == prev.End)
                    throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, "Adjacent string or bytes literals must be separated by whitespace or comments.");
                if (Current.IsBytesString != isBytes)
                    throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, "Cannot concatenate string and bytes literals.");
                var next = Consume(role);
                (additional ??= []).Add(next);
                prev = next;
            }

            return (first, additional);
        }

        GoogleSqlToken ConsumeKeyword(string keyword, GoogleSqlTokenRole role = GoogleSqlTokenRole.Keyword)
        {
            if (!Current.IsKeyword(keyword))
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, $"Expected '{keyword}', found {DescribeToken(Current)}.");
            return Consume(role);
        }

        GoogleSqlToken? TryConsumeKeyword(string keyword, GoogleSqlTokenRole role = GoogleSqlTokenRole.Keyword) =>
            Current.IsKeyword(keyword) ? Consume(role) : null;

        GoogleSqlToken? TryConsumeKind(GoogleSqlTokenKind kind, GoogleSqlTokenRole role) =>
            Current.Kind == kind ? Consume(role) : null;

        bool IsIdentifierToken(GoogleSqlToken tok, bool allowReserved = false) =>
            tok.Kind == GoogleSqlTokenKind.BacktickIdentifier
            || (tok.Kind == GoogleSqlTokenKind.Word && (allowReserved || !ReservedKeywords.Contains(tok.Text)));

        GoogleSqlToken ConsumeIdentifier(GoogleSqlTokenRole role, bool allowReserved = false)
        {
            if (!IsIdentifierToken(Current, allowReserved))
                throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, $"Expected identifier, found {DescribeToken(Current)}.");
            return Consume(role);
        }

        static bool IsEmptyAngleBrackets(GoogleSqlToken tok) => tok.Kind == GoogleSqlTokenKind.NotEqual && tok.Text == "<>";

        // The two tokens of `<>` read as angle brackets, the trivia around it kept on the outer sides.
        static (GoogleSqlToken Lt, GoogleSqlToken Gt) SplitEmptyAngleBrackets(GoogleSqlToken ne) =>
            (ne with { Kind = GoogleSqlTokenKind.LessThan, Text = "<", TrailingTrivia = [] },
             new GoogleSqlToken(GoogleSqlTokenKind.GreaterThan, GoogleSqlTokenRole.Punctuation, ">", ne.Start + 1, ne.Line, ne.Column + 1, [], ne.TrailingTrivia));

        static bool IsTemplateStart(GoogleSqlToken a, GoogleSqlToken b) =>
            (a.Kind == GoogleSqlTokenKind.Unknown && a.Text == "$" && b.Kind == GoogleSqlTokenKind.Unknown && b.Text == "{")
            || (a.Kind == GoogleSqlTokenKind.Unknown && a.Text == "{" && b.Kind == GoogleSqlTokenKind.Unknown && b.Text == "{")
            || (a.Kind == GoogleSqlTokenKind.Unknown && a.Text == "{" && b.Kind == GoogleSqlTokenKind.Percent);

        void RecordDiagnosticOnce(GoogleSqlDiagnostic diag)
        {
            if (_seenDiagnostics.Add((diag.Code, diag.Start)))
                _diagnostics.Add(diag);
        }

        // --------------------------------------------------------------------
        // Script & Statement Dispatch
        // --------------------------------------------------------------------

        public GoogleSqlScript ParseScript()
        {
            var statements = new List<GoogleSqlStatementNode>();
            while (!IsEof)
            {
                var before = _pos;
                statements.Add(ParseStatementSafe(inBlock: false));
                if (_pos == before)
                {
                    var tok = Current;
                    var diag = new GoogleSqlDiagnostic(
                        GoogleSqlDiagnosticCode.UnexpectedToken,
                        $"Unexpected {DescribeToken(tok)}.",
                        tok.Start,
                        tok.Length,
                        tok.Line,
                        tok.Column);
                    RecordDiagnosticOnce(diag);
                    _pos++;
                    statements.Add(new GoogleSqlUnparsedStatement([tok with { Role = GoogleSqlTokenRole.Unparsed }], null, diag));
                }
            }
            return new GoogleSqlScript(statements, Current, _diagnostics);
        }

        GoogleSqlStatementNode ParseStatementSafe(bool inBlock)
        {
            var stmtStart = _pos;
            var savedDepth = _depth;
            var savedOpenBlocks = _openBlocks;

            if (Current.Kind == GoogleSqlTokenKind.Semicolon)
                return new GoogleSqlEmptyStatement(Consume(GoogleSqlTokenRole.Punctuation));

            // Non-throwing fast-fail for template syntax at statement start.
            if (IsTemplateStart(Current, Peek(1)))
            {
                var tok = Current;
                var tmplDiag = new GoogleSqlDiagnostic(
                    GoogleSqlDiagnosticCode.TemplateSyntaxDetected,
                    "Template syntax encountered; preserving statement verbatim.",
                    tok.Start,
                    tok.Length,
                    tok.Line,
                    tok.Column);
                return RecoverUnparsedStatement(stmtStart, inBlock, tmplDiag, stmtStart);
            }

            var hasLabel = IsIdentifierToken(Current, allowReserved: false) && Peek(1).Kind == GoogleSqlTokenKind.Colon;
            var blockOffset = hasLabel ? 2 : 0;

            // Non-throwing fast-fail for unrecognized/non-statement starters (e.g. stray END;, stray punctuation).
            if (!hasLabel && Current.Kind != GoogleSqlTokenKind.OpenParen)
            {
                if (Current.Kind != GoogleSqlTokenKind.Word)
                {
                    var tok = Current;
                    var badStartDiag = new GoogleSqlDiagnostic(
                        GoogleSqlDiagnosticCode.UnexpectedToken,
                        $"Unexpected {DescribeToken(tok)} at start of statement.",
                        tok.Start,
                        tok.Length,
                        tok.Line,
                        tok.Column);
                    return RecoverUnparsedStatement(stmtStart, inBlock, badStartDiag, stmtStart);
                }
                if (!ValidStatementStarters.Contains(Current.Text))
                {
                    var tok = Current;
                    var unsupDiag = new GoogleSqlDiagnostic(
                        GoogleSqlDiagnosticCode.UnsupportedStatement,
                        "Unsupported or unrecognized statement starter.",
                        tok.Start,
                        tok.Length,
                        tok.Line,
                        tok.Column);
                    return RecoverUnparsedStatement(stmtStart, inBlock, unsupDiag, stmtStart);
                }
            }

            // Once the global speculative recovery budget is exhausted, refuse further scripting-block
            // descent at every depth (including top-level) so total recovery work stays strictly O(N).
            if (_budgetExhausted)
            {
                var exhaustedDiag = CreateBudgetExhaustedDiagnostic(Current);
                if (inBlock)
                    throw new BacktrackBudgetExhaustedException(exhaustedDiag);
                if (IsScriptingBlockStarterAt(blockOffset))
                    return RecoverUnparsedStatement(stmtStart, inBlock: false, exhaustedDiag, stmtStart);
            }

            // Non-throwing fast-fail when statement entry would exceed max nesting depth (never cached).
            if (_depth + 1 > _maxDepth)
            {
                var tok = Current;
                var depthDiag = new GoogleSqlDiagnostic(
                    GoogleSqlDiagnosticCode.NestingDepthExceeded,
                    $"Maximum nesting depth of {_maxDepth} exceeded.",
                    tok.Start,
                    tok.Length,
                    tok.Line,
                    tok.Column);
                return RecoverUnparsedStatement(stmtStart, inBlock, depthDiag, stmtStart);
            }

            // O(1) non-throwing fast-fail for unclosed scripting blocks when fewer END tokens remain than open blocks require.
            if (IsScriptingBlockStarterAt(blockOffset) && _openBlocks + 1 > _remainingEnds[_pos + blockOffset])
            {
                var tok = Current;
                var unclosedDiag = new GoogleSqlDiagnostic(
                    GoogleSqlDiagnosticCode.MissingToken,
                    "Unclosed scripting block; expected END.",
                    tok.Start,
                    tok.Length,
                    tok.Line,
                    tok.Column);
                return RecoverUnparsedStatement(stmtStart, inBlock, unclosedDiag, stmtStart);
            }

            // Memoize failed (stmtStart, inBlock) positions to prevent O(2^n) backtracking on nested unclosed blocks.
            if (_failedStatements.TryGetValue((stmtStart, inBlock), out var priorReason))
            {
                if (inBlock && (_budgetExhausted || _backtrackBudget <= 0))
                {
                    _budgetExhausted = true;
                    throw new BacktrackBudgetExhaustedException(CreateBudgetExhaustedDiagnostic(Current));
                }
                return RecoverUnparsedStatement(stmtStart, inBlock, priorReason, stmtStart);
            }

            var diagStart = _diagnostics.Count;
            try
            {
                var stmt = ParseStatementCore(inBlock);
                if (!IsEof && stmt.Semicolon is null && !inBlock)
                    throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, $"Unexpected {DescribeToken(Current)} after statement.");
                if (inBlock && stmt.Semicolon is null && !IsEof && !IsBlockStopBoundary())
                    throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, $"Unexpected {DescribeToken(Current)} after statement in block.");
                return stmt;
            }
            catch (BacktrackBudgetExhaustedException ex)
            {
                var rewound = Math.Max(0, _pos - stmtStart) + 1;
                _rewoundTokens += rewound;
                _budgetExhausted = true;
                _pos = stmtStart;
                _depth = savedDepth;
                _openBlocks = savedOpenBlocks;
                if (_diagnostics.Count > diagStart)
                {
                    for (var i = diagStart; i < _diagnostics.Count; i++)
                        _seenDiagnostics.Remove((_diagnostics[i].Code, _diagnostics[i].Start));
                    _diagnostics.RemoveRange(diagStart, _diagnostics.Count - diagStart);
                }
                if (inBlock) throw;
                return RecoverUnparsedStatement(stmtStart, inBlock: false, ex.Diagnostic, stmtStart);
            }
            catch (ParseFailureException ex)
            {
                var failPos = _pos;
                var rewound = Math.Max(0, failPos - stmtStart) + 1;
                _rewoundTokens += rewound;
                _backtrackBudget -= rewound;
                if (_backtrackBudget <= 0)
                    _budgetExhausted = true;
                _pos = stmtStart;
                _depth = savedDepth;
                _openBlocks = savedOpenBlocks;
                if (_diagnostics.Count > diagStart)
                {
                    for (var i = diagStart; i < _diagnostics.Count; i++)
                        _seenDiagnostics.Remove((_diagnostics[i].Code, _diagnostics[i].Start));
                    _diagnostics.RemoveRange(diagStart, _diagnostics.Count - diagStart);
                }
                // Never cache NestingDepthExceeded: it depends on current _depth, not solely on token position.
                if (ex.Diagnostic.Code != GoogleSqlDiagnosticCode.NestingDepthExceeded)
                {
                    _failedStatements[(stmtStart, inBlock)] = ex.Diagnostic;
                    // An EOF-unclosed block fails identically at top level and inside blocks; share it to avoid O(N^2) re-scans.
                    if (ex.Diagnostic.Code == GoogleSqlDiagnosticCode.MissingToken && ex.Diagnostic.Start >= _tokens[^1].Start)
                        _failedStatements[(stmtStart, !inBlock)] = ex.Diagnostic;
                }
                if (inBlock && _budgetExhausted)
                    throw new BacktrackBudgetExhaustedException(CreateBudgetExhaustedDiagnostic(TokenAt(stmtStart)));
                return RecoverUnparsedStatement(stmtStart, inBlock, ex.Diagnostic, failPos);
            }
        }

        GoogleSqlUnparsedStatement RecoverUnparsedStatement(int stmtStart, bool inBlock, GoogleSqlDiagnostic reason, int failPos)
        {
            RecordDiagnosticOnce(reason);

            var raw = new List<GoogleSqlToken>();
            var parenDepth = 0;
            var bracketDepth = 0;
            var braceDepth = 0;
            var caseDepth = 0;

            while (!IsEof)
            {
                var tok = Current;
                var atZero = parenDepth == 0 && bracketDepth == 0 && braceDepth == 0;
                if (braceDepth == 0)
                {
                    // In GoogleSQL, ';' is never legal inside (...), [...], or CASE expressions,
                    // so outside template braces (${...} / {{...}}) it always terminates statement recovery.
                    if (tok.Kind == GoogleSqlTokenKind.Semicolon)
                    {
                        var semi = _tokens[_pos++] with { Role = GoogleSqlTokenRole.Punctuation };
                        _recoverySteps++;
                        if (inBlock && --_backtrackBudget <= 0)
                        {
                            _budgetExhausted = true;
                            throw new BacktrackBudgetExhaustedException(CreateBudgetExhaustedDiagnostic(TokenAt(stmtStart)));
                        }
                        return new GoogleSqlUnparsedStatement(raw, semi, reason);
                    }
                    if (inBlock && raw.Count > 0 && IsBlockStopBoundary())
                    {
                        var isUnclosedStop = _pos >= failPos && caseDepth == 0 && !tok.IsKeyword("WHEN");
                        if ((atZero && caseDepth == 0) || isUnclosedStop)
                            break;
                    }
                }

                if (tok.Kind == GoogleSqlTokenKind.OpenParen) parenDepth++;
                else if (tok.Kind == GoogleSqlTokenKind.CloseParen && parenDepth > 0) parenDepth--;
                else if (tok.Kind == GoogleSqlTokenKind.OpenBracket) bracketDepth++;
                else if (tok.Kind == GoogleSqlTokenKind.CloseBracket && bracketDepth > 0) bracketDepth--;
                else if (tok.Kind == GoogleSqlTokenKind.Unknown && tok.Text == "{") braceDepth++;
                else if (tok.Kind == GoogleSqlTokenKind.Unknown && tok.Text == "}" && braceDepth > 0) braceDepth--;
                else if (braceDepth == 0 && tok.Kind == GoogleSqlTokenKind.Word)
                {
                    var prev = raw.Count > 0 ? raw[^1] : null;
                    var isQualified = prev is { Kind: GoogleSqlTokenKind.Dot };
                    if (!isQualified)
                    {
                        if (tok.IsKeyword("CASE") && !(prev is not null && prev.IsKeyword("END")))
                            caseDepth++;
                        else if (tok.IsKeyword("END") && caseDepth > 0)
                            caseDepth--;
                    }
                }

                raw.Add(tok with { Role = GoogleSqlTokenRole.Unparsed });
                _pos++;
                _recoverySteps++;
                if (inBlock && --_backtrackBudget <= 0)
                {
                    _budgetExhausted = true;
                    throw new BacktrackBudgetExhaustedException(CreateBudgetExhaustedDiagnostic(TokenAt(stmtStart)));
                }
            }

            if (raw.Count == 0 && !IsEof)
            {
                raw.Add(Current with { Role = GoogleSqlTokenRole.Unparsed });
                _pos++;
                _recoverySteps++;
                if (inBlock && --_backtrackBudget <= 0)
                {
                    _budgetExhausted = true;
                    throw new BacktrackBudgetExhaustedException(CreateBudgetExhaustedDiagnostic(TokenAt(stmtStart)));
                }
            }

            return new GoogleSqlUnparsedStatement(raw, null, reason);
        }

        bool IsBlockStopBoundary() =>
            Current.Kind == GoogleSqlTokenKind.Word && BlockEndStopWords.Contains(Current.Text);

        GoogleSqlStatementNode ParseStatementCore(bool inBlock)
        {
            EnterDepth();
            try
            {
                if (IsTemplateStart(Current, Peek(1)))
                    throw Fail(GoogleSqlDiagnosticCode.TemplateSyntaxDetected, "Template syntax encountered; preserving statement verbatim.");

                // Optional label prefix: `my_label: BEGIN|LOOP|WHILE|FOR|REPEAT ...`
                GoogleSqlLabelPrefix? label = null;
                if (IsIdentifierToken(Current, allowReserved: false) && Peek(1).Kind == GoogleSqlTokenKind.Colon)
                {
                    var lbl = Consume(GoogleSqlTokenRole.Label);
                    var colon = ConsumeKind(GoogleSqlTokenKind.Colon, GoogleSqlTokenRole.Punctuation);
                    label = new GoogleSqlLabelPrefix(lbl, colon);
                }

                if (label is not null)
                {
                    if (Current.IsKeyword("BEGIN")) return ParseBeginEndStatement(label);
                    if (Current.IsKeyword("LOOP")) return ParseLoopStatement(label);
                    if (Current.IsKeyword("WHILE")) return ParseWhileStatement(label);
                    if (Current.IsKeyword("FOR")) return ParseForStatement(label);
                    if (Current.IsKeyword("REPEAT")) return ParseRepeatStatement(label);
                    throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, $"Expected block keyword after label, found {DescribeToken(Current)}.");
                }

                if (Current.Kind == GoogleSqlTokenKind.OpenParen
                    || Current.IsKeyword("SELECT")
                    || Current.IsKeyword("WITH")
                    || Current.IsKeyword("FROM"))
                {
                    var query = ParseQueryExpression();
                    var semi = TryConsumeKind(GoogleSqlTokenKind.Semicolon, GoogleSqlTokenRole.Punctuation);
                    return new GoogleSqlQueryStatement(query, semi);
                }

                if (Current.Kind != GoogleSqlTokenKind.Word)
                    throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, $"Unexpected {DescribeToken(Current)} at start of statement.");

                var word = Current.Text.ToUpperInvariant();
                return word switch
                {
                    "INSERT" => ParseInsertStatement(),
                    "UPDATE" => ParseUpdateStatement(),
                    "DELETE" => ParseDeleteStatement(),
                    "MERGE" => ParseMergeStatement(),
                    "CREATE" => IsUtilityCreate() ? ParseUtilityStatement() : ParseCreateStatement(),
                    "DECLARE" => ParseDeclareStatement(),
                    "SET" => ParseSetStatement(),
                    "BEGIN" => IsBeginTransaction() ? ParseTransactionStatement() : ParseBeginEndStatement(null),
                    "COMMIT" or "ROLLBACK" => ParseTransactionStatement(),
                    "IF" => ParseIfStatement(),
                    "LOOP" => ParseLoopStatement(null),
                    "WHILE" => ParseWhileStatement(null),
                    "FOR" => ParseForStatement(null),
                    "REPEAT" => ParseRepeatStatement(null),
                    "CASE" => ParseCaseStatement(),
                    "CALL" => ParseCallStatement(),
                    "EXECUTE" => ParseExecuteImmediateStatement(),
                    "RAISE" => ParseRaiseStatement(),
                    "BREAK" or "CONTINUE" or "LEAVE" or "ITERATE" or "RETURN" => ParseControlFlowStatement(),
                    _ when UtilityStatementStarters.Contains(word) => ParseUtilityStatement(),
                    _ => throw Fail(GoogleSqlDiagnosticCode.UnsupportedStatement, "Unsupported or unrecognized statement starter.")
                };
            }
            finally
            {
                ExitDepth();
            }
        }

        // Index, row access policy and reservation DDL have clauses the CREATE grammar does not model; read them as a
        // keyword and balanced tokens, as DROP SEARCH INDEX is, rather than failing a valid statement as a parse error.
        bool IsUtilityCreate()
        {
            var k = 1;
            if (Peek(k).IsKeyword("OR") && Peek(k + 1).IsKeyword("REPLACE")) k += 2;
            var word = Peek(k);
            return ((word.IsKeyword("SEARCH") || word.IsKeyword("VECTOR")) && Peek(k + 1).IsKeyword("INDEX"))
                || (word.IsKeyword("ROW") && Peek(k + 1).IsKeyword("ACCESS") && Peek(k + 2).IsKeyword("POLICY"))
                || word.IsKeyword("CAPACITY")
                || word.IsKeyword("RESERVATION")
                || word.IsKeyword("ASSIGNMENT");
        }

        bool IsBeginTransaction()
        {
            var next = Peek(1);
            return next.IsKeyword("TRANSACTION") || next.IsKeyword("TRAN") || next.Kind == GoogleSqlTokenKind.Semicolon || next.Kind == GoogleSqlTokenKind.EndOfFile;
        }

        // --------------------------------------------------------------------
        // Queries, CTEs, SELECT, Pipes & Set Operations
        // --------------------------------------------------------------------

        GoogleSqlQueryExpression ParseQueryExpression()
        {
            EnterDepth();
            try
            {
                var query = ParseQueryTerm();

                while (true)
                {
                    if (Current.Kind == GoogleSqlTokenKind.Pipe)
                    {
                        var stages = new List<GoogleSqlPipeStage>();
                        while (Current.Kind == GoogleSqlTokenKind.Pipe)
                            stages.Add(ParsePipeStage());
                        query = new GoogleSqlPipeQueryExpression(query, stages);
                        continue;
                    }

                    if (SetOperationModeLength(_pos) is var modeLength and >= 0)
                    {
                        List<GoogleSqlToken>? mode = null;
                        if (modeLength > 0)
                        {
                            mode = new List<GoogleSqlToken>(modeLength);
                            for (var m = 0; m < modeLength; m++) mode.Add(Consume(GoogleSqlTokenRole.Keyword));
                        }
                        var op = Consume(GoogleSqlTokenRole.Keyword);
                        GoogleSqlToken? mod = null;
                        if (Current.IsKeyword("ALL") || Current.IsKeyword("DISTINCT"))
                            mod = Consume(GoogleSqlTokenRole.Keyword);
                        var colMatch = new List<GoogleSqlToken>();
                        GoogleSqlSetOperationColumnList? columns = null;
                        if (Current.IsKeyword("BY") && Peek(1).IsKeyword("NAME"))
                        {
                            colMatch.Add(Consume(GoogleSqlTokenRole.Keyword));
                            colMatch.Add(Consume(GoogleSqlTokenRole.Keyword));
                            if (Current.IsKeyword("ON") && Peek(1).Kind == GoogleSqlTokenKind.OpenParen)
                            {
                                colMatch.Add(Consume(GoogleSqlTokenRole.Keyword));
                                columns = ParseSetOperationColumnList();
                            }
                        }
                        else if (Current.IsKeyword("CORRESPONDING") || (Current.IsKeyword("STRICT") && Peek(1).IsKeyword("CORRESPONDING")))
                        {
                            if (Current.IsKeyword("STRICT")) colMatch.Add(Consume(GoogleSqlTokenRole.Keyword));
                            colMatch.Add(Consume(GoogleSqlTokenRole.Keyword));
                            if (Current.IsKeyword("BY") && Peek(1).Kind == GoogleSqlTokenKind.OpenParen)
                            {
                                colMatch.Add(Consume(GoogleSqlTokenRole.Keyword));
                                columns = ParseSetOperationColumnList();
                            }
                        }
                        if (mode is not null && (colMatch.Count == 0 || colMatch[0].IsKeyword("STRICT")))
                            throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, "Expected BY NAME or CORRESPONDING after a mode prefix.");
                        var right = ParseQueryTerm();
                        var orderBy = Current.IsKeyword("ORDER") ? ParseOrderByClause() : null;
                        var limit = Current.IsKeyword("LIMIT") ? ParseLimitClause() : null;
                        query = new GoogleSqlSetOperationExpression(query, op, mod, colMatch, right, orderBy, limit, mode, columns);
                        continue;
                    }

                    break;
                }

                return query;
            }
            finally
            {
                ExitDepth();
            }
        }

        // `|> [mode] UNION|INTERSECT|EXCEPT [ALL|DISTINCT] [BY NAME [ON (cols)] | [STRICT] CORRESPONDING [BY (cols)]] (query), ...`:
        // the words up to the column list are the stage's keywords; the column list, when there is one, is its first payload.
        GoogleSqlPipeStage ParsePipeSetOperation(GoogleSqlToken pipe)
        {
            var kws = new List<GoogleSqlToken>();
            var modeLength = SetOperationModeLength(_pos);
            for (var m = 0; m < modeLength; m++) kws.Add(Consume(GoogleSqlTokenRole.Keyword));
            kws.Add(Consume(GoogleSqlTokenRole.Keyword));
            if (Current.IsKeyword("ALL") || Current.IsKeyword("DISTINCT"))
                kws.Add(Consume(GoogleSqlTokenRole.Keyword));
            var payload = new List<GoogleSqlNode>();
            if (Current.IsKeyword("BY") && Peek(1).IsKeyword("NAME"))
            {
                kws.Add(Consume(GoogleSqlTokenRole.Keyword));
                kws.Add(Consume(GoogleSqlTokenRole.Keyword));
                if (Current.IsKeyword("ON") && Peek(1).Kind == GoogleSqlTokenKind.OpenParen)
                {
                    kws.Add(Consume(GoogleSqlTokenRole.Keyword));
                    payload.Add(ParseSetOperationColumnList());
                }
            }
            else if (Current.IsKeyword("CORRESPONDING") || (Current.IsKeyword("STRICT") && Peek(1).IsKeyword("CORRESPONDING")))
            {
                if (Current.IsKeyword("STRICT")) kws.Add(Consume(GoogleSqlTokenRole.Keyword));
                kws.Add(Consume(GoogleSqlTokenRole.Keyword));
                // `CORRESPONDING BY (cols)`, not the start of the parenthesized query after a bare CORRESPONDING.
                if (Current.IsKeyword("BY") && Peek(1).Kind == GoogleSqlTokenKind.OpenParen)
                {
                    kws.Add(Consume(GoogleSqlTokenRole.Keyword));
                    payload.Add(ParseSetOperationColumnList());
                }
            }
            var queries = payload.Count;
            while (Current.Kind == GoogleSqlTokenKind.OpenParen)
            {
                var open = Consume(GoogleSqlTokenRole.Punctuation);
                var q = ParseQueryExpression();
                var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
                payload.Add(new GoogleSqlParenthesizedQueryExpression(open, q, close, null, null));
                if (Current.Kind == GoogleSqlTokenKind.Comma)
                    payload.Add(new GoogleSqlPipeTokenPayload([Consume(GoogleSqlTokenRole.Punctuation)]));
                else
                    break;
            }
            if (payload.Count == queries)
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one parenthesized query in pipe set operation.");
            return new(pipe, GoogleSqlPipeOperatorKind.SetOperation, kws, payload);
        }

        GoogleSqlSetOperationColumnList ParseSetOperationColumnList()
        {
            var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
            var cols = ParseIdentifierList(GoogleSqlTokenRole.ColumnIdentifier);
            if (cols.Count == 0 || cols[^1].TrailingComma is not null)
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected a column name in the matching list.");
            var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
            return new(open, cols, close);
        }

        static bool IsSetOperator(GoogleSqlToken tok) => tok.IsKeyword("UNION") || tok.IsKeyword("INTERSECT") || tok.IsKeyword("EXCEPT");

        /// <summary>
        /// The number of mode words (<c>INNER</c>, <c>FULL [OUTER]</c>, <c>LEFT [OUTER]</c>) before a set operator that
        /// starts at <paramref name="index"/>, or -1 when no set operation starts there.
        /// </summary>
        int SetOperationModeLength(int index)
        {
            var tok = TokenAt(index);
            if (IsSetOperator(tok)) return 0;
            if (tok.IsKeyword("INNER")) return IsSetOperator(TokenAt(index + 1)) ? 1 : -1;
            var n = tok.IsKeyword("FULL") || tok.IsKeyword("LEFT") ? 1 : 0;
            if (TokenAt(index + n).IsKeyword("OUTER")) n++;
            return n > 0 && IsSetOperator(TokenAt(index + n)) ? n : -1;
        }

        GoogleSqlQueryExpression ParseQueryTerm()
        {
            if (Current.IsKeyword("WITH"))
            {
                var withClause = ParseWithClause();
                var body = ParseQueryExpression();
                return new GoogleSqlWithQueryExpression(withClause, body);
            }

            if (Current.IsKeyword("SELECT"))
                return ParseSelectExpression();

            if (Current.IsKeyword("FROM"))
            {
                var from = ParseFromClause();
                return new GoogleSqlFromQueryExpression(from);
            }

            if (Current.Kind == GoogleSqlTokenKind.OpenParen)
            {
                var open = Consume(GoogleSqlTokenRole.Punctuation);
                var inner = ParseQueryExpression();
                var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
                var orderBy = Current.IsKeyword("ORDER") ? ParseOrderByClause() : null;
                var limit = Current.IsKeyword("LIMIT") ? ParseLimitClause() : null;
                return new GoogleSqlParenthesizedQueryExpression(open, inner, close, orderBy, limit);
            }

            throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, $"Expected query expression, found {DescribeToken(Current)}.");
        }

        GoogleSqlWithClause ParseWithClause()
        {
            var withKw = ConsumeKeyword("WITH");
            var recursiveKw = TryConsumeKeyword("RECURSIVE");
            var ctes = new List<GoogleSqlCteDefinition>();
            while (true)
            {
                var name = ConsumeIdentifier(GoogleSqlTokenRole.CteName);
                var asKw = ConsumeKeyword("AS");
                var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
                var query = ParseQueryExpression();
                var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
                var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                ctes.Add(new(name, asKw, open, query, close, comma));
                if (comma is null) break;
            }
            return new GoogleSqlWithClause(withKw, recursiveKw, ctes);
        }

        GoogleSqlSelectExpression ParseSelectExpression()
        {
            var selectKw = ConsumeKeyword("SELECT");
            GoogleSqlToken? distinctOrAll = null;
            if (Current.IsKeyword("ALL") || Current.IsKeyword("DISTINCT"))
                distinctOrAll = Consume(GoogleSqlTokenRole.Keyword);

            GoogleSqlSelectAsModifier? asMod = null;
            if (Current.IsKeyword("AS"))
            {
                var asKw = Consume(GoogleSqlTokenRole.Keyword);
                if (Current.IsKeyword("STRUCT") || Current.IsKeyword("VALUE"))
                    asMod = new(asKw, Consume(GoogleSqlTokenRole.Keyword));
                else
                    asMod = new(asKw, ConsumeIdentifier(GoogleSqlTokenRole.TypeName, allowReserved: false));
            }

            var items = ParseSelectItemList();
            var from = Current.IsKeyword("FROM") ? ParseFromClause() : null;
            var where = Current.IsKeyword("WHERE") ? ParseWhereClause() : null;
            var groupBy = Current.IsKeyword("GROUP") ? ParseGroupByClause() : null;
            var having = Current.IsKeyword("HAVING") ? ParseHavingClause() : null;
            var qualify = Current.IsKeyword("QUALIFY") ? ParseQualifyClause() : null;
            var window = Current.IsKeyword("WINDOW") ? ParseWindowClause() : null;
            var orderBy = Current.IsKeyword("ORDER") ? ParseOrderByClause() : null;
            var limit = Current.IsKeyword("LIMIT") ? ParseLimitClause() : null;

            return new GoogleSqlSelectExpression(
                selectKw, distinctOrAll, asMod, items,
                from, where, groupBy, having, qualify, window, orderBy, limit);
        }

        List<GoogleSqlSelectItem> ParseSelectItemList()
        {
            var items = new List<GoogleSqlSelectItem>();
            while (!IsEof && !IsSelectListTerminator())
            {
                var before = _pos;
                items.Add(ParseSelectItem());
                if (_pos == before) throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, $"Unexpected {DescribeToken(Current)} in SELECT list.");
                if (items[^1].TrailingComma is null) break;
            }
            if (items.Count == 0)
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one item in SELECT list.");
            return items;
        }

        bool IsSelectListTerminator() =>
            Current.Kind is GoogleSqlTokenKind.Semicolon or GoogleSqlTokenKind.CloseParen or GoogleSqlTokenKind.Pipe or GoogleSqlTokenKind.EndOfFile
            || Current.IsKeyword("FROM") || Current.IsKeyword("WHERE") || Current.IsKeyword("GROUP")
            || Current.IsKeyword("HAVING") || Current.IsKeyword("QUALIFY") || Current.IsKeyword("WINDOW")
            || Current.IsKeyword("ORDER") || Current.IsKeyword("LIMIT")
            || SetOperationModeLength(_pos) >= 0;

        GoogleSqlSelectItem ParseSelectItem()
        {
            if (Current.Kind == GoogleSqlTokenKind.Star)
            {
                var star = Consume(GoogleSqlTokenRole.Operator);
                var except = Current.IsKeyword("EXCEPT") ? ParseExceptClause() : null;
                var replace = Current.IsKeyword("REPLACE") ? ParseReplaceClause() : null;
                var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                return new GoogleSqlStarSelectItem(null, null, star, except, replace, comma);
            }

            var expr = ParseExpression();

            if (expr is GoogleSqlMemberAccessExpression { Member.Kind: GoogleSqlTokenKind.Star } memberStar
                && TryExtractName(memberStar.Target, out var qualifier))
            {
                var except = Current.IsKeyword("EXCEPT") ? ParseExceptClause() : null;
                var replace = Current.IsKeyword("REPLACE") ? ParseReplaceClause() : null;
                var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                return new GoogleSqlStarSelectItem(qualifier, memberStar.DotToken, memberStar.Member, except, replace, comma);
            }

            var alias = TryParseAlias();
            var trailingComma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
            return new GoogleSqlExpressionSelectItem(expr, alias, trailingComma);
        }

        /// <summary>Iteratively extracts a dotted <see cref="GoogleSqlNameNode"/> from a member-access chain (stack-safe for deep chains).</summary>
        static bool TryExtractName(GoogleSqlExpressionNode expr, out GoogleSqlNameNode name)
        {
            var segments = new List<GoogleSqlNameSegment>();
            var dots = new List<GoogleSqlToken>();
            var cur = expr;
            while (cur is GoogleSqlMemberAccessExpression mem)
            {
                segments.Add(new GoogleSqlNameSegment([mem.Member]));
                dots.Add(mem.DotToken);
                cur = mem.Target;
            }
            if (cur is GoogleSqlIdentifierExpression id)
            {
                segments.Add(new GoogleSqlNameSegment([id.Identifier]));
                segments.Reverse();
                dots.Reverse();
                name = new GoogleSqlNameNode(segments, dots);
                return true;
            }
            name = null!;
            return false;
        }

        GoogleSqlExceptClause ParseExceptClause()
        {
            var kw = ConsumeKeyword("EXCEPT");
            var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
            var cols = ParseIdentifierList(GoogleSqlTokenRole.ColumnIdentifier);
            if (cols.Count == 0)
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one column in EXCEPT clause.");
            var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
            return new(kw, open, cols, close);
        }

        GoogleSqlReplaceClause ParseReplaceClause()
        {
            var kw = ConsumeKeyword("REPLACE");
            var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
            var items = new List<GoogleSqlReplaceItem>();
            while (!IsEof && Current.Kind != GoogleSqlTokenKind.CloseParen)
            {
                var expr = ParseExpression();
                var asKw = ConsumeKeyword("AS");
                var alias = ConsumeIdentifier(GoogleSqlTokenRole.AliasIdentifier);
                var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                items.Add(new(expr, asKw, alias, comma));
                if (comma is null) break;
            }
            if (items.Count == 0)
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one replacement item in REPLACE clause.");
            var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
            return new(kw, open, items, close);
        }

        GoogleSqlAliasClause? TryParseAlias()
        {
            if (Current.IsKeyword("AS"))
            {
                var asKw = Consume(GoogleSqlTokenRole.Keyword);
                var alias = ConsumeIdentifier(GoogleSqlTokenRole.AliasIdentifier);
                return new(asKw, alias);
            }
            if (IsIdentifierToken(Current, allowReserved: false) && !IsPivotOperatorStart() && !IsMatchRecognizeStart())
                return new(null, Consume(GoogleSqlTokenRole.AliasIdentifier));
            return null;
        }

        // PIVOT and UNPIVOT are not reserved, so `FROM t PIVOT (...)` must not read PIVOT as t's implicit alias.
        bool IsPivotOperatorStart() =>
            (Current.IsKeyword("PIVOT") && Peek(1).Kind == GoogleSqlTokenKind.OpenParen)
            || (Current.IsKeyword("UNPIVOT")
                && (Peek(1).Kind == GoogleSqlTokenKind.OpenParen
                    || ((Peek(1).IsKeyword("INCLUDE") || Peek(1).IsKeyword("EXCLUDE")) && Peek(2).IsKeyword("NULLS"))));

        bool IsMatchRecognizeStart() => Current.IsKeyword("MATCH_RECOGNIZE") && Peek(1).Kind == GoogleSqlTokenKind.OpenParen;

        // --------------------------------------------------------------------
        // Pipe Stages (|>)
        // --------------------------------------------------------------------

        GoogleSqlPipeStage ParsePipeStage()
        {
            var pipe = ConsumeKind(GoogleSqlTokenKind.Pipe, GoogleSqlTokenRole.Operator, "'|>'");
            if (Current.Kind != GoogleSqlTokenKind.Word)
                throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, $"Expected pipe operator keyword after '|>', found {DescribeToken(Current)}.");

            var op = Current.Text.ToUpperInvariant();
            // `|> LEFT UNION ALL ...`: a mode word before a set operator, not a join.
            if (SetOperationModeLength(_pos) >= 0)
                return ParsePipeSetOperation(pipe);
            switch (op)
            {
                case "WHERE":
                {
                    var kw = Consume(GoogleSqlTokenRole.Keyword);
                    var expr = ParseExpression();
                    return new(pipe, GoogleSqlPipeOperatorKind.Where, [kw], [expr]);
                }
                case "SELECT":
                {
                    var kws = new List<GoogleSqlToken> { Consume(GoogleSqlTokenRole.Keyword) };
                    if (Current.IsKeyword("ALL") || Current.IsKeyword("DISTINCT"))
                        kws.Add(Consume(GoogleSqlTokenRole.Keyword));
                    if (Current.IsKeyword("AS") && (Peek(1).IsKeyword("STRUCT") || Peek(1).IsKeyword("VALUE")))
                    {
                        kws.Add(Consume(GoogleSqlTokenRole.Keyword));
                        kws.Add(Consume(GoogleSqlTokenRole.Keyword));
                    }
                    var items = ParseSelectItemList();
                    return new(pipe, GoogleSqlPipeOperatorKind.Select, kws, items);
                }
                case "EXTEND":
                {
                    var kw = Consume(GoogleSqlTokenRole.Keyword);
                    var items = ParseSelectItemList();
                    return new(pipe, GoogleSqlPipeOperatorKind.Extend, [kw], items);
                }
                case "SET":
                {
                    var kw = Consume(GoogleSqlTokenRole.Keyword);
                    var assigns = ParseAssignmentList();
                    return new(pipe, GoogleSqlPipeOperatorKind.Set, [kw], assigns);
                }
                case "DROP":
                {
                    var kw = Consume(GoogleSqlTokenRole.Keyword);
                    var cols = new List<GoogleSqlNode>();
                    while (!IsEof && !IsPipeStageTerminator())
                    {
                        var id = ConsumeIdentifier(GoogleSqlTokenRole.ColumnIdentifier);
                        var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                        cols.Add(new GoogleSqlIdentifierItem(id, comma));
                        if (comma is null || IsPipeStageTerminator()) break;
                    }
                    if (cols.Count == 0)
                        throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one column in pipe DROP stage.");
                    return new(pipe, GoogleSqlPipeOperatorKind.Drop, [kw], cols);
                }
                case "RENAME":
                {
                    var kw = Consume(GoogleSqlTokenRole.Keyword);
                    var renames = new List<GoogleSqlNode>();
                    while (!IsEof && !IsPipeStageTerminator())
                    {
                        var oldCol = ConsumeIdentifier(GoogleSqlTokenRole.ColumnIdentifier);
                        var asKw = ConsumeKeyword("AS");
                        var newCol = ConsumeIdentifier(GoogleSqlTokenRole.AliasIdentifier);
                        var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                        renames.Add(new GoogleSqlPipeRenameItem(oldCol, asKw, newCol, comma));
                        if (comma is null || IsPipeStageTerminator()) break;
                    }
                    if (renames.Count == 0)
                        throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one rename pair in pipe RENAME stage.");
                    return new(pipe, GoogleSqlPipeOperatorKind.Rename, [kw], renames);
                }
                case "AS":
                {
                    var kw = Consume(GoogleSqlTokenRole.Keyword);
                    var alias = ConsumeIdentifier(GoogleSqlTokenRole.AliasIdentifier);
                    return new(pipe, GoogleSqlPipeOperatorKind.As, [kw], [new GoogleSqlIdentifierExpression(alias)]);
                }
                case "AGGREGATE":
                {
                    var kw = Consume(GoogleSqlTokenRole.Keyword);
                    var payload = new List<GoogleSqlNode>();
                    if (!Current.IsKeyword("GROUP") && !IsPipeStageTerminator())
                        payload.AddRange(ParseSelectItemList());
                    if (Current.IsKeyword("GROUP"))
                        payload.Add(ParseGroupByClause());
                    if (payload.Count == 0)
                        throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected aggregate expressions or GROUP BY in pipe AGGREGATE stage.");
                    return new(pipe, GoogleSqlPipeOperatorKind.Aggregate, [kw], payload);
                }
                case "ORDER":
                {
                    var orderBy = ParseOrderByClause();
                    return new(pipe, GoogleSqlPipeOperatorKind.OrderBy, [], [orderBy]);
                }
                case "LIMIT":
                {
                    var limit = ParseLimitClause();
                    return new(pipe, GoogleSqlPipeOperatorKind.Limit, [], [limit]);
                }
                case "INNER" or "LEFT" or "RIGHT" or "FULL" or "CROSS" or "NATURAL" or "HASH" or "LOOKUP" or "JOIN":
                {
                    var mods = new List<GoogleSqlToken>();
                    while (IsJoinModifier(Current)) mods.Add(Consume(GoogleSqlTokenRole.Keyword));
                    mods.Add(ConsumeKeyword("JOIN"));
                    var target = ParseTablePrimary();
                    var payload = new List<GoogleSqlNode> { target };
                    if (Current.IsKeyword("ON"))
                        payload.Add(new GoogleSqlOnJoinCondition(Consume(GoogleSqlTokenRole.Keyword), ParseExpression()));
                    else if (Current.IsKeyword("USING"))
                        payload.Add(ParseUsingCondition());
                    return new(pipe, GoogleSqlPipeOperatorKind.Join, mods, payload);
                }
                case "UNION" or "INTERSECT" or "EXCEPT":
                    return ParsePipeSetOperation(pipe);
                case "CALL":
                {
                    var kw = Consume(GoogleSqlTokenRole.Keyword);
                    var tvf = ParseTableFunctionOrReference();
                    return new(pipe, GoogleSqlPipeOperatorKind.Call, [kw], [tvf]);
                }
                case "DISTINCT":
                {
                    var kw = Consume(GoogleSqlTokenRole.Keyword);
                    return new(pipe, GoogleSqlPipeOperatorKind.Distinct, [kw], []);
                }
                case "WINDOW":
                {
                    var kw = Consume(GoogleSqlTokenRole.Keyword);
                    var items = ParseSelectItemList();
                    return new(pipe, GoogleSqlPipeOperatorKind.Window, [kw], items);
                }
                case "TABLESAMPLE":
                {
                    var sample = ParseTableSampleClause();
                    return new(pipe, GoogleSqlPipeOperatorKind.TableSample, [], [sample]);
                }
                default:
                {
                    var kw = Consume(GoogleSqlTokenRole.Keyword);
                    var extra = ConsumeBalancedUntilPipeBoundary();
                    return new(pipe, GoogleSqlPipeOperatorKind.Other, [kw], extra.Count > 0 ? [new GoogleSqlPipeTokenPayload(extra)] : []);
                }
            }
        }

        bool IsPipeStageTerminator() =>
            Current.Kind is GoogleSqlTokenKind.Pipe or GoogleSqlTokenKind.Semicolon or GoogleSqlTokenKind.CloseParen or GoogleSqlTokenKind.EndOfFile;

        List<GoogleSqlToken> ConsumeBalancedUntilPipeBoundary()
        {
            var collected = new List<GoogleSqlToken>();
            var paren = 0;
            var bracket = 0;
            while (!IsEof)
            {
                if (Current.Kind == GoogleSqlTokenKind.Semicolon) break;
                if (paren == 0 && bracket == 0 && IsPipeStageTerminator()) break;
                if (Current.Kind == GoogleSqlTokenKind.OpenParen) paren++;
                else if (Current.Kind == GoogleSqlTokenKind.CloseParen)
                {
                    if (paren == 0) break;
                    paren--;
                }
                else if (Current.Kind == GoogleSqlTokenKind.OpenBracket) bracket++;
                else if (Current.Kind == GoogleSqlTokenKind.CloseBracket && bracket > 0) bracket--;
                collected.Add(Consume(Current.Role));
            }
            if (paren != 0 || bracket != 0)
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Unclosed delimiter in pipe stage.");
            return collected;
        }

        // --------------------------------------------------------------------
        // FROM, JOIN, UNNEST, WHERE, GROUP BY, HAVING, QUALIFY, WINDOW, ORDER BY, LIMIT
        // --------------------------------------------------------------------

        GoogleSqlFromClause ParseFromClause()
        {
            var fromKw = ConsumeKeyword("FROM");
            var source = ParseTableExpression();
            return new(fromKw, source);
        }

        GoogleSqlTableExpression ParseTableExpression()
        {
            var left = ParseTablePrimary();
            while (true)
            {
                if (Current.Kind == GoogleSqlTokenKind.Comma)
                {
                    var comma = Consume(GoogleSqlTokenRole.Punctuation);
                    var right = ParseTablePrimary();
                    left = new GoogleSqlJoinTableExpression(left, [], null, comma, right, null);
                    continue;
                }

                if (IsJoinStart())
                {
                    var mods = new List<GoogleSqlToken>();
                    while (IsJoinModifier(Current))
                        mods.Add(Consume(GoogleSqlTokenRole.Keyword));
                    var joinKw = ConsumeKeyword("JOIN");
                    var right = ParseTablePrimary();
                    GoogleSqlJoinCondition? cond = null;
                    if (Current.IsKeyword("ON"))
                        cond = new GoogleSqlOnJoinCondition(Consume(GoogleSqlTokenRole.Keyword), ParseExpression());
                    else if (Current.IsKeyword("USING"))
                        cond = ParseUsingCondition();
                    left = new GoogleSqlJoinTableExpression(left, mods, joinKw, null, right, cond);
                    continue;
                }

                break;
            }
            return left;
        }

        bool IsJoinStart()
        {
            if (Current.IsKeyword("JOIN")) return true;
            var look = 0;
            while (IsJoinModifier(Peek(look))) look++;
            return look > 0 && Peek(look).IsKeyword("JOIN");
        }

        static bool IsJoinModifier(GoogleSqlToken tok) =>
            tok.IsKeyword("INNER") || tok.IsKeyword("LEFT") || tok.IsKeyword("RIGHT")
            || tok.IsKeyword("FULL") || tok.IsKeyword("CROSS") || tok.IsKeyword("OUTER")
            || tok.IsKeyword("NATURAL") || tok.IsKeyword("HASH") || tok.IsKeyword("LOOKUP");

        GoogleSqlUsingJoinCondition ParseUsingCondition()
        {
            var usingKw = ConsumeKeyword("USING");
            var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
            var cols = ParseIdentifierList(GoogleSqlTokenRole.ColumnIdentifier);
            if (cols.Count == 0)
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one column in USING clause.");
            var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
            return new(usingKw, open, cols, close);
        }

        GoogleSqlWithOffsetClause? TryParseWithOffsetClause()
        {
            if (Current.IsKeyword("WITH") && Peek(1).IsKeyword("OFFSET"))
            {
                var withKw = Consume(GoogleSqlTokenRole.Keyword);
                var offsetKw = Consume(GoogleSqlTokenRole.Keyword);
                var offsetAlias = TryParseAlias();
                return new(withKw, offsetKw, offsetAlias);
            }
            return null;
        }

        GoogleSqlTableSampleClause ParseTableSampleClause()
        {
            var tsKw = ConsumeKeyword("TABLESAMPLE");
            var sysKw = ConsumeKeyword("SYSTEM");
            var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
            var amt = ParseExpression();
            var pctKw = ConsumeKeyword("PERCENT");
            var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
            return new(tsKw, sysKw, open, amt, pctKw, close);
        }

        GoogleSqlTableExpression ParseTablePrimary()
        {
            var primary = ParseTablePrimaryCore();
            // Each postfix operator wraps the preceding table, adding a level for downstream visitors.
            var depth = _depth;
            while (IsPivotOperatorStart() || IsMatchRecognizeStart())
            {
                if (++depth > _maxDepth)
                    throw Fail(GoogleSqlDiagnosticCode.NestingDepthExceeded, $"Maximum nesting depth of {_maxDepth} exceeded.");
                primary = Current.IsKeyword("PIVOT") ? ParsePivotOperator(primary)
                    : Current.IsKeyword("UNPIVOT") ? ParseUnpivotOperator(primary)
                    : ParseMatchRecognizeOperator(primary);
            }
            return primary;
        }

        GoogleSqlMatchRecognizeTableExpression ParseMatchRecognizeOperator(GoogleSqlTableExpression source)
        {
            var keyword = Consume(GoogleSqlTokenRole.Keyword);
            var (open, body, close) = ParseBalancedBody("MATCH_RECOGNIZE", "MATCH_RECOGNIZE clauses");
            var alias = TryParseAlias();
            return new(source, keyword, open, body, close, alias);
        }

        // GRAPH_TABLE (graph MATCH pattern [WHERE ...] COLUMNS (...)): the graph query is kept as balanced tokens.
        bool IsGraphTableStart() => Current.IsKeyword("GRAPH_TABLE") && Peek(1).Kind == GoogleSqlTokenKind.OpenParen;

        GoogleSqlGraphTableExpression ParseGraphTable()
        {
            var keyword = Consume(GoogleSqlTokenRole.Keyword);
            var (open, body, close) = ParseBalancedBody("GRAPH_TABLE", "a graph query in GRAPH_TABLE");
            var alias = TryParseAlias();
            return new(keyword, open, body, close, alias);
        }

        (GoogleSqlToken Open, List<GoogleSqlToken> Body, GoogleSqlToken Close) ParseBalancedBody(string construct, string expected)
        {
            var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
            var body = new List<GoogleSqlToken>();
            var depth = 0;
            while (!IsEof && !(depth == 0 && Current.Kind == GoogleSqlTokenKind.CloseParen))
            {
                if (Current.Kind == GoogleSqlTokenKind.Semicolon)
                    throw Fail(GoogleSqlDiagnosticCode.MissingToken, $"Unclosed {construct}.");
                if (Current.Kind is GoogleSqlTokenKind.OpenParen or GoogleSqlTokenKind.OpenBracket) depth++;
                else if (Current.Kind is GoogleSqlTokenKind.CloseParen or GoogleSqlTokenKind.CloseBracket) depth--;
                body.Add(Consume(Current.Role));
            }
            if (body.Count == 0)
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, $"Expected {expected}.");
            var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
            return (open, body, close);
        }

        GoogleSqlPivotTableExpression ParsePivotOperator(GoogleSqlTableExpression source)
        {
            var pivotKw = Consume(GoogleSqlTokenRole.Keyword);
            var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
            var aggregates = ParsePivotItems();
            if (aggregates.Count == 0)
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected an aggregate function call in PIVOT.");
            var forKw = ConsumeKeyword("FOR");
            // Binds tighter than IN so `FOR quarter IN (...)` is not read as an IN predicate.
            var input = ParseBitwiseOrExpression();
            var inKw = ConsumeKeyword("IN");
            var inOpen = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
            var columns = ParsePivotItems();
            if (columns.Count == 0)
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one pivot column in PIVOT ... IN.");
            var inClose = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
            var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
            var alias = TryParseAlias();
            return new(source, pivotKw, open, aggregates, forKw, input, inKw, inOpen, columns, inClose, close, alias);
        }

        List<GoogleSqlPivotItem> ParsePivotItems()
        {
            var items = new List<GoogleSqlPivotItem>();
            while (!IsEof && Current.Kind != GoogleSqlTokenKind.CloseParen && !Current.IsKeyword("FOR"))
            {
                var expr = ParseExpression();
                var alias = TryParseAlias();
                var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                items.Add(new(expr, alias, comma));
                if (comma is null) break;
            }
            return items;
        }

        GoogleSqlUnpivotTableExpression ParseUnpivotOperator(GoogleSqlTableExpression source)
        {
            var unpivotKw = Consume(GoogleSqlTokenRole.Keyword);
            GoogleSqlToken? nullsMode = null;
            GoogleSqlToken? nullsKw = null;
            if (Current.IsKeyword("INCLUDE") || Current.IsKeyword("EXCLUDE"))
            {
                nullsMode = Consume(GoogleSqlTokenRole.Keyword);
                nullsKw = ConsumeKeyword("NULLS");
            }
            var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
            var values = ParseUnpivotColumnSet(GoogleSqlTokenRole.AliasIdentifier);
            var forKw = ConsumeKeyword("FOR");
            var nameColumn = ConsumeIdentifier(GoogleSqlTokenRole.AliasIdentifier);
            var inKw = ConsumeKeyword("IN");
            var inOpen = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
            var items = new List<GoogleSqlUnpivotItem>();
            while (!IsEof && Current.Kind != GoogleSqlTokenKind.CloseParen)
            {
                var columns = ParseUnpivotColumnSet(GoogleSqlTokenRole.ColumnIdentifier);
                var asKw = TryConsumeKeyword("AS");
                GoogleSqlToken? label = null;
                if (Current.Kind is GoogleSqlTokenKind.StringLiteral or GoogleSqlTokenKind.NumberLiteral)
                    label = Consume(GoogleSqlTokenRole.Literal);
                else if (asKw is not null)
                    throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, $"Expected a string or integer label after AS in UNPIVOT, found {DescribeToken(Current)}.");
                var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                items.Add(new(columns, asKw, label, comma));
                if (comma is null) break;
            }
            if (items.Count == 0)
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one column in UNPIVOT ... IN.");
            var inClose = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
            var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
            var alias = TryParseAlias();
            return new(source, unpivotKw, nullsMode, nullsKw, open, values, forKw, nameColumn, inKw, inOpen, items, inClose, close, alias);
        }

        GoogleSqlUnpivotColumnSet ParseUnpivotColumnSet(GoogleSqlTokenRole role)
        {
            if (Current.Kind != GoogleSqlTokenKind.OpenParen)
                return new(null, [new GoogleSqlIdentifierItem(ConsumeIdentifier(role), null)], null);
            var open = Consume(GoogleSqlTokenRole.Punctuation);
            var columns = ParseIdentifierList(role);
            if (columns.Count == 0)
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one column in UNPIVOT column set.");
            var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
            return new(open, columns, close);
        }

        GoogleSqlTableExpression ParseTablePrimaryCore()
        {
            EnterDepth();
            try
            {
                if (Current.IsKeyword("UNNEST"))
                {
                    var unnestKw = Consume(GoogleSqlTokenRole.Keyword);
                    var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
                    var expr = ParseExpression();
                    var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
                    var alias = TryParseAlias();
                    var withOffset = TryParseWithOffsetClause();
                    return new GoogleSqlUnnestTableExpression(unnestKw, open, expr, close, alias, withOffset);
                }

                if (IsGraphTableStart())
                    return ParseGraphTable();

                if (Current.Kind == GoogleSqlTokenKind.OpenParen)
                {
                    var open = Consume(GoogleSqlTokenRole.Punctuation);
                    if (StartsQuery())
                    {
                        var query = ParseQueryExpression();
                        var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
                        var alias = TryParseAlias();
                        return new GoogleSqlSubqueryTableExpression(open, query, close, alias);
                    }
                    var inner = ParseTableExpression();
                    var closeParen = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
                    var parenAlias = TryParseAlias();
                    return new GoogleSqlParenthesizedTableExpression(open, inner, closeParen, parenAlias);
                }

                return ParseTableFunctionOrReference();
            }
            finally
            {
                ExitDepth();
            }
        }

        GoogleSqlTableExpression ParseTableFunctionOrReference()
        {
            var name = ParseDottedName(GoogleSqlTokenRole.TableIdentifier, allowWildcardSuffix: true);
            var endsWithWildcard = name.Segments[^1].Tokens[^1].Kind == GoogleSqlTokenKind.Star;
            if (Current.Kind == GoogleSqlTokenKind.OpenParen && !endsWithWildcard)
            {
                var fnName = ReclassifyCallableName(name);
                var open = Consume(GoogleSqlTokenRole.Punctuation);
                var args = ParseArgumentList();
                var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
                var alias = TryParseAlias();
                return new GoogleSqlTableFunctionExpression(fnName, open, args, close, alias);
            }

            // BigQuery's grammar puts FOR SYSTEM_TIME AS OF after the alias (`t AS o FOR SYSTEM_TIME AS OF ts`); the form
            // before it is accepted too.
            var forSysTime = TryParseForSystemTimeClause();
            var tblAlias = TryParseAlias();
            var forSysTimeAfterAlias = false;
            if (forSysTime is null && tblAlias is not null)
            {
                forSysTime = TryParseForSystemTimeClause();
                forSysTimeAfterAlias = forSysTime is not null;
            }
            var withOffset = TryParseWithOffsetClause();
            var sample = Current.IsKeyword("TABLESAMPLE") ? ParseTableSampleClause() : null;

            return new GoogleSqlTableReference(name, forSysTime, tblAlias, withOffset, sample, forSysTimeAfterAlias);
        }

        GoogleSqlForSystemTimeClause? TryParseForSystemTimeClause()
        {
            if (!Current.IsKeyword("FOR") || !Peek(1).IsKeyword("SYSTEM_TIME")) return null;
            var forKw = Consume(GoogleSqlTokenRole.Keyword);
            var sysTimeKw = Consume(GoogleSqlTokenRole.Keyword);
            var asKw = ConsumeKeyword("AS");
            var ofKw = ConsumeKeyword("OF");
            var tsExpr = ParseExpression();
            return new(forKw, sysTimeKw, asKw, ofKw, tsExpr);
        }

        static GoogleSqlNameNode ReclassifyCallableName(GoogleSqlNameNode name)
        {
            var segs = new List<GoogleSqlNameSegment>(name.Segments.Count);
            for (var i = 0; i < name.Segments.Count; i++)
            {
                var role = i == name.Segments.Count - 1 ? GoogleSqlTokenRole.FunctionName : GoogleSqlTokenRole.FunctionPrefix;
                var seg = name.Segments[i];
                var reclassified = new GoogleSqlToken[seg.Tokens.Count];
                for (var j = 0; j < seg.Tokens.Count; j++)
                    reclassified[j] = seg.Tokens[j] with { Role = role };
                segs.Add(new GoogleSqlNameSegment(reclassified));
            }
            return new GoogleSqlNameNode(segs, name.Dots);
        }

        GoogleSqlWhereClause ParseWhereClause()
        {
            var kw = ConsumeKeyword("WHERE");
            return new(kw, ParseExpression());
        }

        GoogleSqlGroupByClause ParseGroupByClause()
        {
            var groupKw = ConsumeKeyword("GROUP");
            var byKw = ConsumeKeyword("BY");
            if (Current.IsKeyword("ALL"))
                return new(groupKw, byKw, Consume(GoogleSqlTokenRole.Keyword), []);

            var items = new List<GoogleSqlGroupByItem>();
            while (!IsEof && !IsClauseTerminator())
            {
                if (Current.IsKeyword("GROUPING") && Peek(1).IsKeyword("SETS"))
                {
                    var grpKw = Consume(GoogleSqlTokenRole.Keyword);
                    var setsKw = Consume(GoogleSqlTokenRole.Keyword);
                    var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
                    var sets = new List<GoogleSqlGroupingSetElement>();
                    while (!IsEof && Current.Kind != GoogleSqlTokenKind.CloseParen)
                    {
                        if (Current.Kind == GoogleSqlTokenKind.OpenParen)
                        {
                            var setOpen = Consume(GoogleSqlTokenRole.Punctuation);
                            var setExprs = Current.Kind == GoogleSqlTokenKind.CloseParen
                                ? new List<GoogleSqlExpressionItem>()
                                : ParseExpressionList();
                            var setClose = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
                            var setComma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                            sets.Add(new(setOpen, setExprs, setClose, setComma));
                            if (setComma is null) break;
                        }
                        else
                        {
                            var singleExpr = ParseExpression();
                            var setComma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                            sets.Add(new(null, [new GoogleSqlExpressionItem(singleExpr, null)], null, setComma));
                            if (setComma is null) break;
                        }
                    }
                    if (sets.Count == 0)
                        throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one set in GROUPING SETS.");
                    var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
                    var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                    items.Add(new GoogleSqlGroupingSetsGroupByItem(grpKw, setsKw, open, sets, close, comma));
                    if (comma is null) break;
                }
                else if (Current.IsKeyword("ROLLUP") || Current.IsKeyword("CUBE"))
                {
                    var fnKw = Consume(GoogleSqlTokenRole.Keyword);
                    var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
                    var exprs = ParseExpressionList();
                    if (exprs.Count == 0)
                        throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one expression in ROLLUP/CUBE.");
                    var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
                    var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                    items.Add(new GoogleSqlRollupGroupByItem(fnKw, open, exprs, close, comma));
                    if (comma is null) break;
                }
                else
                {
                    var expr = ParseExpression();
                    GoogleSqlAliasClause? alias = Current.IsKeyword("AS") ? TryParseAlias() : null;
                    GoogleSqlToken? dir = Current.IsKeyword("ASC") || Current.IsKeyword("DESC") ? Consume(GoogleSqlTokenRole.Keyword) : null;
                    GoogleSqlToken? nullsKw = null;
                    GoogleSqlToken? nullsOrd = null;
                    if (Current.IsKeyword("NULLS"))
                    {
                        nullsKw = Consume(GoogleSqlTokenRole.Keyword);
                        if (Current.IsKeyword("FIRST") || Current.IsKeyword("LAST"))
                            nullsOrd = Consume(GoogleSqlTokenRole.Keyword);
                        else
                            throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected FIRST or LAST after NULLS.");
                    }
                    var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                    items.Add(new GoogleSqlGroupByExpressionItem(expr, alias, dir, nullsKw, nullsOrd, comma));
                    if (comma is null) break;
                }
            }
            if (items.Count == 0)
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one grouping item in GROUP BY clause.");
            return new(groupKw, byKw, null, items);
        }

        GoogleSqlHavingClause ParseHavingClause() => new(ConsumeKeyword("HAVING"), ParseExpression());
        GoogleSqlQualifyClause ParseQualifyClause() => new(ConsumeKeyword("QUALIFY"), ParseExpression());

        GoogleSqlWindowClause ParseWindowClause()
        {
            var kw = ConsumeKeyword("WINDOW");
            var defs = new List<GoogleSqlNamedWindowDefinition>();
            while (!IsEof && !IsClauseTerminator())
            {
                var name = ConsumeIdentifier(GoogleSqlTokenRole.AliasIdentifier);
                var asKw = ConsumeKeyword("AS");
                var spec = ParseWindowSpec();
                var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                defs.Add(new(name, asKw, spec, comma));
                if (comma is null) break;
            }
            if (defs.Count == 0)
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one named window definition in WINDOW clause.");
            return new(kw, defs);
        }

        GoogleSqlWindowSpec ParseWindowSpec()
        {
            var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
            GoogleSqlToken? baseName = null;
            if (IsIdentifierToken(Current, allowReserved: false)
                && !Current.IsKeyword("PARTITION") && !Current.IsKeyword("ORDER")
                && !Current.IsKeyword("ROWS") && !Current.IsKeyword("RANGE") && !Current.IsKeyword("GROUPS"))
            {
                baseName = Consume(GoogleSqlTokenRole.AliasIdentifier);
            }

            GoogleSqlWindowPartitionByClause? partitionBy = null;
            if (Current.IsKeyword("PARTITION"))
            {
                var partKw = Consume(GoogleSqlTokenRole.Keyword);
                var byKw = ConsumeKeyword("BY");
                var exprs = new List<GoogleSqlExpressionItem>();
                while (!IsEof && Current.Kind != GoogleSqlTokenKind.CloseParen
                    && !Current.IsKeyword("ORDER") && !Current.IsKeyword("ROWS") && !Current.IsKeyword("RANGE") && !Current.IsKeyword("GROUPS"))
                {
                    var e = ParseExpression();
                    var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                    exprs.Add(new(e, comma));
                    if (comma is null) break;
                }
                if (exprs.Count == 0)
                    throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one expression in PARTITION BY clause.");
                partitionBy = new(partKw, byKw, exprs);
            }

            var orderBy = Current.IsKeyword("ORDER") ? ParseOrderByClause() : null;

            GoogleSqlWindowFrameClause? frame = null;
            if (Current.IsKeyword("ROWS") || Current.IsKeyword("RANGE") || Current.IsKeyword("GROUPS"))
            {
                var unit = Consume(GoogleSqlTokenRole.Keyword);
                if (Current.IsKeyword("BETWEEN"))
                {
                    var between = Consume(GoogleSqlTokenRole.Keyword);
                    var startBound = ParseWindowFrameBound();
                    var andKw = ConsumeKeyword("AND");
                    var endBound = ParseWindowFrameBound();
                    frame = new(unit, between, startBound, andKw, endBound);
                }
                else
                {
                    var startBound = ParseWindowFrameBound();
                    frame = new(unit, null, startBound, null, null);
                }
            }

            var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
            return new(open, baseName, partitionBy, orderBy, frame, close);
        }

        GoogleSqlWindowFrameBound ParseWindowFrameBound()
        {
            if (Current.IsKeyword("UNBOUNDED"))
            {
                var u = Consume(GoogleSqlTokenRole.Keyword);
                var dir = Current.IsKeyword("PRECEDING") || Current.IsKeyword("FOLLOWING")
                    ? Consume(GoogleSqlTokenRole.Keyword)
                    : throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected PRECEDING or FOLLOWING after UNBOUNDED.");
                return new(null, [u, dir]);
            }
            if (Current.IsKeyword("CURRENT"))
            {
                var c = Consume(GoogleSqlTokenRole.Keyword);
                var r = ConsumeKeyword("ROW");
                return new(null, [c, r]);
            }
            var offset = ParseExpression();
            var boundDir = Current.IsKeyword("PRECEDING") || Current.IsKeyword("FOLLOWING")
                ? Consume(GoogleSqlTokenRole.Keyword)
                : throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected PRECEDING or FOLLOWING in window frame bound.");
            return new(offset, [boundDir]);
        }

        GoogleSqlOrderByClause ParseOrderByClause()
        {
            var orderKw = ConsumeKeyword("ORDER");
            var byKw = ConsumeKeyword("BY");
            var items = new List<GoogleSqlOrderByItem>();
            while (!IsEof && !IsClauseTerminator())
            {
                var expr = ParseExpression();
                GoogleSqlToken? dir = Current.IsKeyword("ASC") || Current.IsKeyword("DESC") ? Consume(GoogleSqlTokenRole.Keyword) : null;
                GoogleSqlToken? nullsKw = null;
                GoogleSqlToken? nullsOrd = null;
                if (Current.IsKeyword("NULLS"))
                {
                    nullsKw = Consume(GoogleSqlTokenRole.Keyword);
                    if (Current.IsKeyword("FIRST") || Current.IsKeyword("LAST"))
                        nullsOrd = Consume(GoogleSqlTokenRole.Keyword);
                    else
                        throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected FIRST or LAST after NULLS.");
                }
                var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                items.Add(new(expr, dir, nullsKw, nullsOrd, comma));
                if (comma is null) break;
            }
            if (items.Count == 0)
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one expression in ORDER BY clause.");
            return new(orderKw, byKw, items);
        }

        GoogleSqlLimitClause ParseLimitClause()
        {
            var limitKw = ConsumeKeyword("LIMIT");
            var count = ParseExpression();
            GoogleSqlToken? offsetKw = null;
            GoogleSqlExpressionNode? offset = null;
            if (Current.IsKeyword("OFFSET"))
            {
                offsetKw = Consume(GoogleSqlTokenRole.Keyword);
                offset = ParseExpression();
            }
            return new(limitKw, count, offsetKw, offset);
        }

        bool IsClauseTerminator() =>
            Current.Kind is GoogleSqlTokenKind.Semicolon or GoogleSqlTokenKind.CloseParen or GoogleSqlTokenKind.Pipe or GoogleSqlTokenKind.EndOfFile
            || Current.IsKeyword("FROM") || Current.IsKeyword("WHERE") || Current.IsKeyword("GROUP")
            || Current.IsKeyword("HAVING") || Current.IsKeyword("QUALIFY") || Current.IsKeyword("WINDOW")
            || Current.IsKeyword("ORDER") || Current.IsKeyword("LIMIT")
            || SetOperationModeLength(_pos) >= 0
            || Current.IsKeyword("ROWS") || Current.IsKeyword("RANGE") || Current.IsKeyword("GROUPS");

        // --------------------------------------------------------------------
        // DML: INSERT, UPDATE, DELETE, MERGE
        // --------------------------------------------------------------------

        GoogleSqlInsertStatement ParseInsertStatement()
        {
            var insertKw = ConsumeKeyword("INSERT");
            var intoKw = TryConsumeKeyword("INTO");
            var target = ParseDottedName(GoogleSqlTokenRole.TableIdentifier);

            GoogleSqlToken? openCols = null;
            List<GoogleSqlIdentifierItem> cols = [];
            GoogleSqlToken? closeCols = null;
            if (Current.Kind == GoogleSqlTokenKind.OpenParen && !PeekStartsQuery(1))
            {
                openCols = Consume(GoogleSqlTokenRole.Punctuation);
                cols = ParseIdentifierList(GoogleSqlTokenRole.ColumnIdentifier);
                if (cols.Count == 0)
                    throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one column in INSERT column list.");
                closeCols = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
            }

            GoogleSqlToken? valuesKw = null;
            List<GoogleSqlValuesRow> rows = [];
            GoogleSqlQueryExpression? sourceQuery = null;
            if (Current.IsKeyword("VALUES"))
            {
                valuesKw = Consume(GoogleSqlTokenRole.Keyword);
                while (true)
                {
                    var row = ParseValuesRow();
                    rows.Add(row);
                    if (row.TrailingComma is null) break;
                }
            }
            else
            {
                sourceQuery = ParseQueryExpression();
            }

            var semi = TryConsumeKind(GoogleSqlTokenKind.Semicolon, GoogleSqlTokenRole.Punctuation);
            return new(insertKw, intoKw, target, openCols, cols, closeCols, valuesKw, rows, sourceQuery, semi);
        }

        GoogleSqlValuesRow ParseValuesRow()
        {
            var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
            var vals = new List<GoogleSqlExpressionItem>();
            while (!IsEof && Current.Kind != GoogleSqlTokenKind.CloseParen)
            {
                var expr = Current.IsKeyword("DEFAULT")
                    ? new GoogleSqlIdentifierExpression(Consume(GoogleSqlTokenRole.Keyword))
                    : ParseExpression();
                var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                vals.Add(new(expr, comma));
                if (comma is null) break;
            }
            if (vals.Count == 0)
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one value in VALUES row.");
            var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
            var trailing = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
            return new(open, vals, close, trailing);
        }

        GoogleSqlUpdateStatement ParseUpdateStatement()
        {
            var updateKw = ConsumeKeyword("UPDATE");
            var target = ParseDottedName(GoogleSqlTokenRole.TableIdentifier);
            var alias = TryParseAlias();
            var setKw = ConsumeKeyword("SET");
            var assignments = ParseAssignmentList();
            var from = Current.IsKeyword("FROM") ? ParseFromClause() : null;
            var where = Current.IsKeyword("WHERE") ? ParseWhereClause() : null;
            var semi = TryConsumeKind(GoogleSqlTokenKind.Semicolon, GoogleSqlTokenRole.Punctuation);
            return new(updateKw, target, alias, setKw, assignments, from, where, semi);
        }

        List<GoogleSqlAssignmentItem> ParseAssignmentList()
        {
            var list = new List<GoogleSqlAssignmentItem>();
            while (!IsEof && !IsPipeStageTerminator() && !Current.IsKeyword("FROM") && !Current.IsKeyword("WHERE") && !Current.IsKeyword("WHEN"))
            {
                var lhs = ParseAssignmentTarget();
                var eq = ConsumeKind(GoogleSqlTokenKind.Equal, GoogleSqlTokenRole.Operator, "'='");
                var rhs = Current.IsKeyword("DEFAULT")
                    ? new GoogleSqlIdentifierExpression(Consume(GoogleSqlTokenRole.Keyword))
                    : ParseExpression();
                var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                list.Add(new(lhs, eq, rhs, comma));
                if (comma is null) break;
            }
            if (list.Count == 0)
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one assignment in SET clause.");
            return list;
        }

        GoogleSqlExpressionNode ParseAssignmentTarget()
        {
            GoogleSqlExpressionNode target = new GoogleSqlIdentifierExpression(ConsumeIdentifier(GoogleSqlTokenRole.ColumnIdentifier));
            while (Current.Kind == GoogleSqlTokenKind.Dot)
            {
                var dot = Consume(GoogleSqlTokenRole.Punctuation);
                var member = ConsumeIdentifier(GoogleSqlTokenRole.ColumnIdentifier, allowReserved: true);
                target = new GoogleSqlMemberAccessExpression(target, dot, member);
            }
            return target;
        }

        GoogleSqlDeleteStatement ParseDeleteStatement()
        {
            var deleteKw = ConsumeKeyword("DELETE");
            var fromKw = TryConsumeKeyword("FROM");
            var target = ParseDottedName(GoogleSqlTokenRole.TableIdentifier);
            var alias = TryParseAlias();
            var where = Current.IsKeyword("WHERE") ? ParseWhereClause() : null;
            var semi = TryConsumeKind(GoogleSqlTokenKind.Semicolon, GoogleSqlTokenRole.Punctuation);
            return new(deleteKw, fromKw, target, alias, where, semi);
        }

        GoogleSqlMergeStatement ParseMergeStatement()
        {
            var mergeKw = ConsumeKeyword("MERGE");
            var intoKw = TryConsumeKeyword("INTO");
            var target = ParseDottedName(GoogleSqlTokenRole.TableIdentifier);
            var targetAlias = TryParseAlias();
            var usingKw = ConsumeKeyword("USING");
            var source = ParseTablePrimary();
            var onKw = ConsumeKeyword("ON");
            var condition = ParseExpression();

            var whenClauses = new List<GoogleSqlMergeWhenClause>();
            while (Current.IsKeyword("WHEN"))
            {
                var whenKw = Consume(GoogleSqlTokenRole.Keyword);
                var notKw = TryConsumeKeyword("NOT");
                var matchedKw = ConsumeKeyword("MATCHED");
                GoogleSqlToken? byKw = null;
                GoogleSqlToken? byScope = null;
                if (Current.IsKeyword("BY"))
                {
                    byKw = Consume(GoogleSqlTokenRole.Keyword);
                    if (Current.IsKeyword("TARGET") || Current.IsKeyword("SOURCE"))
                        byScope = Consume(GoogleSqlTokenRole.Keyword);
                    else
                        throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected TARGET or SOURCE after BY in MERGE.");
                }
                GoogleSqlToken? andKw = null;
                GoogleSqlExpressionNode? whenCond = null;
                if (Current.IsKeyword("AND"))
                {
                    andKw = Consume(GoogleSqlTokenRole.Keyword);
                    whenCond = ParseExpression();
                }
                var thenKw = ConsumeKeyword("THEN");

                GoogleSqlMergeActionNode action;
                if (Current.IsKeyword("UPDATE"))
                {
                    var upd = Consume(GoogleSqlTokenRole.Keyword);
                    var set = ConsumeKeyword("SET");
                    var assigns = ParseAssignmentList();
                    action = new GoogleSqlMergeUpdateAction(upd, set, assigns);
                }
                else if (Current.IsKeyword("DELETE"))
                {
                    action = new GoogleSqlMergeDeleteAction(Consume(GoogleSqlTokenRole.Keyword));
                }
                else if (Current.IsKeyword("INSERT"))
                {
                    var ins = Consume(GoogleSqlTokenRole.Keyword);
                    GoogleSqlToken? openC = null;
                    List<GoogleSqlIdentifierItem> cols = [];
                    GoogleSqlToken? closeC = null;
                    if (Current.Kind == GoogleSqlTokenKind.OpenParen)
                    {
                        openC = Consume(GoogleSqlTokenRole.Punctuation);
                        cols = ParseIdentifierList(GoogleSqlTokenRole.ColumnIdentifier);
                        if (cols.Count == 0)
                            throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one column in MERGE INSERT column list.");
                        closeC = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
                    }
                    GoogleSqlToken? rowKw = TryConsumeKeyword("ROW");
                    GoogleSqlToken? valsKw = null;
                    GoogleSqlValuesRow? valsRow = null;
                    if (rowKw is null && Current.IsKeyword("VALUES"))
                    {
                        valsKw = Consume(GoogleSqlTokenRole.Keyword);
                        valsRow = ParseValuesRow();
                    }
                    action = new GoogleSqlMergeInsertAction(ins, openC, cols, closeC, rowKw, valsKw, valsRow);
                }
                else
                {
                    throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, $"Expected UPDATE, INSERT, or DELETE after THEN in MERGE, found {DescribeToken(Current)}.");
                }

                whenClauses.Add(new(whenKw, notKw, matchedKw, byKw, byScope, andKw, whenCond, thenKw, action));
            }

            if (whenClauses.Count == 0)
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one WHEN clause in MERGE statement.");

            var semi = TryConsumeKind(GoogleSqlTokenKind.Semicolon, GoogleSqlTokenRole.Punctuation);
            return new(mergeKw, intoKw, target, targetAlias, usingKw, source, onKw, condition, whenClauses, semi);
        }

        // --------------------------------------------------------------------
        // DDL: CREATE TABLE / VIEW / MATERIALIZED VIEW / FUNCTION / PROCEDURE
        // --------------------------------------------------------------------

        GoogleSqlCreateStatement ParseCreateStatement()
        {
            var createKw = ConsumeKeyword("CREATE");
            var modifiers = new List<GoogleSqlToken>();
            if (Current.IsKeyword("OR") && Peek(1).IsKeyword("REPLACE"))
            {
                modifiers.Add(Consume(GoogleSqlTokenRole.Keyword));
                modifiers.Add(Consume(GoogleSqlTokenRole.Keyword));
            }
            while (Current.IsKeyword("TEMP") || Current.IsKeyword("TEMPORARY")
                || Current.IsKeyword("EXTERNAL") || Current.IsKeyword("SNAPSHOT")
                || Current.IsKeyword("PUBLIC") || Current.IsKeyword("PRIVATE")
                || Current.IsKeyword("AGGREGATE"))
            {
                modifiers.Add(Consume(GoogleSqlTokenRole.Keyword));
            }

            GoogleSqlCreateObjectKind objKind;
            var objKindTokens = new List<GoogleSqlToken>();
            if (Current.IsKeyword("MATERIALIZED") && Peek(1).IsKeyword("VIEW"))
            {
                objKind = GoogleSqlCreateObjectKind.MaterializedView;
                objKindTokens.Add(Consume(GoogleSqlTokenRole.Keyword));
                objKindTokens.Add(Consume(GoogleSqlTokenRole.Keyword));
            }
            else if (Current.IsKeyword("TABLE") && Peek(1).IsKeyword("FUNCTION"))
            {
                objKind = GoogleSqlCreateObjectKind.TableFunction;
                objKindTokens.Add(Consume(GoogleSqlTokenRole.Keyword));
                objKindTokens.Add(Consume(GoogleSqlTokenRole.Keyword));
            }
            else if (Current.IsKeyword("TABLE"))
            {
                objKind = GoogleSqlCreateObjectKind.Table;
                objKindTokens.Add(Consume(GoogleSqlTokenRole.Keyword));
            }
            else if (Current.IsKeyword("VIEW"))
            {
                objKind = GoogleSqlCreateObjectKind.View;
                objKindTokens.Add(Consume(GoogleSqlTokenRole.Keyword));
            }
            else if (Current.IsKeyword("FUNCTION"))
            {
                objKind = GoogleSqlCreateObjectKind.Function;
                objKindTokens.Add(Consume(GoogleSqlTokenRole.Keyword));
            }
            else if (Current.IsKeyword("PROCEDURE"))
            {
                objKind = GoogleSqlCreateObjectKind.Procedure;
                objKindTokens.Add(Consume(GoogleSqlTokenRole.Keyword));
            }
            else if (Current.IsKeyword("SCHEMA"))
            {
                objKind = GoogleSqlCreateObjectKind.Schema;
                objKindTokens.Add(Consume(GoogleSqlTokenRole.Keyword));
            }
            else if (Current.Kind == GoogleSqlTokenKind.Word)
            {
                objKind = GoogleSqlCreateObjectKind.Other;
                objKindTokens.Add(Consume(GoogleSqlTokenRole.Keyword));
            }
            else
            {
                throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, $"Expected object kind after CREATE, found {DescribeToken(Current)}.");
            }

            var ifNotExists = new List<GoogleSqlToken>();
            if (Current.IsKeyword("IF") && Peek(1).IsKeyword("NOT") && Peek(2).IsKeyword("EXISTS"))
            {
                ifNotExists.Add(Consume(GoogleSqlTokenRole.Keyword));
                ifNotExists.Add(Consume(GoogleSqlTokenRole.Keyword));
                ifNotExists.Add(Consume(GoogleSqlTokenRole.Keyword));
            }

            var name = ParseDottedName(GoogleSqlTokenRole.DdlDefinitionName);
            var clauses = new List<GoogleSqlNode>();
            string? language = null;

            while (!IsEof && Current.Kind != GoogleSqlTokenKind.Semicolon)
            {
                var before = _pos;
                if (objKind == GoogleSqlCreateObjectKind.Other && objKindTokens[0].IsKeyword("MODEL")
                    && Peek(1).Kind == GoogleSqlTokenKind.OpenParen
                    && (Current.IsKeyword("TRANSFORM") || Current.IsKeyword("INPUT") || Current.IsKeyword("OUTPUT")
                        || (Current.IsKeyword("AS") && IsIdentifierToken(Peek(2), allowReserved: false) && Peek(3).IsKeyword("AS") && Peek(4).Kind == GoogleSqlTokenKind.OpenParen)))
                {
                    // BigQuery ML's `TRANSFORM (...)`, a remote model's `INPUT (...)`/`OUTPUT (...)` and the named training
                    // queries of `AS (training_data AS (...), custom_holiday AS (...))`: a keyword and its parenthesized
                    // list, kept as tokens like the clauses below.
                    var toks = new List<GoogleSqlToken> { Consume(GoogleSqlTokenRole.Keyword) };
                    var depth = 0;
                    do
                    {
                        if (Current.Kind == GoogleSqlTokenKind.OpenParen) depth++;
                        else if (Current.Kind == GoogleSqlTokenKind.CloseParen) depth--;
                        toks.Add(Consume(Current.Role));
                    }
                    while (depth > 0 && !IsEof && Current.Kind != GoogleSqlTokenKind.Semicolon);
                    if (depth != 0)
                        throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Unclosed '(' in CREATE MODEL clause.");
                    clauses.Add(new GoogleSqlDdlTokenClause(toks));
                }
                else if (Current.Kind == GoogleSqlTokenKind.OpenParen)
                {
                    if (objKind is GoogleSqlCreateObjectKind.Function or GoogleSqlCreateObjectKind.TableFunction or GoogleSqlCreateObjectKind.Procedure)
                        clauses.Add(ParseRoutineParameterList());
                    else
                        clauses.Add(ParseColumnDefinitionList(allowTypeless: objKind is GoogleSqlCreateObjectKind.View or GoogleSqlCreateObjectKind.MaterializedView));
                }
                else if (Current.IsKeyword("RETURNS"))
                {
                    clauses.Add(ParseReturnsClause());
                }
                else if (Current.IsKeyword("LANGUAGE"))
                {
                    var langClause = ParseLanguageClause();
                    language = langClause.LanguageName.Text;
                    clauses.Add(langClause);
                }
                else if (Current.IsKeyword("PARTITION") && Peek(1).IsKeyword("BY"))
                {
                    var pKw = Consume(GoogleSqlTokenRole.Keyword);
                    var bKw = Consume(GoogleSqlTokenRole.Keyword);
                    clauses.Add(new GoogleSqlPartitionByClause(pKw, bKw, ParseExpression()));
                }
                else if (Current.IsKeyword("CLUSTER") && Peek(1).IsKeyword("BY"))
                {
                    var cKw = Consume(GoogleSqlTokenRole.Keyword);
                    var bKw = Consume(GoogleSqlTokenRole.Keyword);
                    var clusterCols = new List<GoogleSqlExpressionItem>();
                    while (!IsEof && Current.Kind != GoogleSqlTokenKind.Semicolon
                        && !Current.IsKeyword("OPTIONS") && !Current.IsKeyword("AS") && !Current.IsKeyword("PARTITION"))
                    {
                        var colExpr = ParseExpression();
                        var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                        clusterCols.Add(new(colExpr, comma));
                        if (comma is null) break;
                    }
                    if (clusterCols.Count == 0)
                        throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one column in CLUSTER BY clause.");
                    clauses.Add(new GoogleSqlClusterByClause(cKw, bKw, clusterCols));
                }
                else if (Current.IsKeyword("OPTIONS"))
                {
                    clauses.Add(ParseOptionsClause());
                }
                else if (Current.IsKeyword("AS"))
                {
                    var asKw = Consume(GoogleSqlTokenRole.Keyword);
                    var isOpaqueLanguage = language is not null && !string.Equals(language, "SQL", StringComparison.OrdinalIgnoreCase);
                    if (isOpaqueLanguage && Current.Kind == GoogleSqlTokenKind.StringLiteral)
                    {
                        var (bodyTok, extraBodyToks) = ConsumeStringOrBytesLiteral(GoogleSqlTokenRole.OpaqueBody, allowBytes: false, "routine body literal");
                        clauses.Add(new GoogleSqlOpaqueBodyClause(asKw, language!, bodyTok, extraBodyToks));
                    }
                    else if (objKind == GoogleSqlCreateObjectKind.Function && Current.Kind == GoogleSqlTokenKind.OpenParen && !PeekStartsQuery(1))
                    {
                        var open = Consume(GoogleSqlTokenRole.Punctuation);
                        var expr = ParseExpression();
                        var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
                        clauses.Add(new GoogleSqlAsExpressionClause(asKw, open, expr, close));
                    }
                    else
                    {
                        clauses.Add(new GoogleSqlAsQueryClause(asKw, ParseQueryExpression()));
                    }
                }
                else if (Current.IsKeyword("BEGIN") && objKind == GoogleSqlCreateObjectKind.Procedure)
                {
                    clauses.Add(ParseBeginEndStatement(null, consumeSemicolon: false));
                }
                else if (Current.IsKeyword("DETERMINISTIC")
                    || (Current.IsKeyword("NOT") && Peek(1).IsKeyword("DETERMINISTIC")))
                {
                    var toks = new List<GoogleSqlToken>();
                    if (Current.IsKeyword("NOT")) toks.Add(Consume(GoogleSqlTokenRole.Keyword));
                    toks.Add(ConsumeKeyword("DETERMINISTIC"));
                    clauses.Add(new GoogleSqlDdlTokenClause(toks));
                }
                else if (Current.IsKeyword("DEFAULT") && Peek(1).IsKeyword("COLLATE"))
                {
                    var toks = new List<GoogleSqlToken>
                    {
                        Consume(GoogleSqlTokenRole.Keyword),
                        Consume(GoogleSqlTokenRole.Keyword)
                    };
                    var (colFirst, colExtra) = ConsumeStringOrBytesLiteral(GoogleSqlTokenRole.Literal, allowBytes: false, "collation string");
                    toks.Add(colFirst);
                    if (colExtra is not null) toks.AddRange(colExtra);
                    clauses.Add(new GoogleSqlDdlTokenClause(toks));
                }
                else if (IsWithPartitionColumns())
                {
                    // An external table's Hive partitioning, `WITH PARTITION COLUMNS [(name type, ...)]`: the keywords form a
                    // clause and their column list, when there is one, is read as a CREATE TABLE's is.
                    clauses.Add(new GoogleSqlDdlTokenClause([Consume(GoogleSqlTokenRole.Keyword), Consume(GoogleSqlTokenRole.Keyword), Consume(GoogleSqlTokenRole.Keyword)]));
                }
                else if (Current.IsKeyword("CLONE") || Current.IsKeyword("COPY") || Current.IsKeyword("LIKE") || Current.IsKeyword("REMOTE") || Current.IsKeyword("WITH"))
                {
                    var toks = new List<GoogleSqlToken> { Consume(GoogleSqlTokenRole.Keyword) };
                    while (!IsEof && Current.Kind != GoogleSqlTokenKind.Semicolon
                        && !Current.IsKeyword("OPTIONS") && !Current.IsKeyword("PARTITION")
                        && !Current.IsKeyword("CLUSTER") && !IsWithPartitionColumns()
                        && !(Current.IsKeyword("AS") && !Peek(1).IsKeyword("OF")))
                    {
                        toks.Add(Consume(Current.Role));
                    }
                    clauses.Add(new GoogleSqlDdlTokenClause(toks));
                }
                else
                {
                    throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, $"Unexpected {DescribeToken(Current)} in CREATE statement.");
                }

                if (_pos == before)
                    throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, $"Unexpected {DescribeToken(Current)} in CREATE statement.");
            }

            var semi = TryConsumeKind(GoogleSqlTokenKind.Semicolon, GoogleSqlTokenRole.Punctuation);
            return new(createKw, modifiers, objKind, objKindTokens, ifNotExists, name, clauses, semi);
        }

        bool IsWithPartitionColumns() =>
            Current.IsKeyword("WITH") && Peek(1).IsKeyword("PARTITION") && Peek(2).IsKeyword("COLUMNS");

        GoogleSqlColumnDefinitionList ParseColumnDefinitionList(bool allowTypeless = false)
        {
            var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
            var elements = new List<GoogleSqlTableElementNode>();
            while (!IsEof && Current.Kind != GoogleSqlTokenKind.CloseParen)
            {
                var isConstraint = Current.IsKeyword("CONSTRAINT")
                    || ((Current.IsKeyword("PRIMARY") || Current.IsKeyword("FOREIGN")) && Peek(1).IsKeyword("KEY"));
                if (isConstraint)
                {
                    var toks = new List<GoogleSqlToken>();
                    var paren = 0;
                    while (!IsEof)
                    {
                        if (Current.Kind == GoogleSqlTokenKind.Semicolon) break;
                        if (paren == 0 && (Current.Kind is GoogleSqlTokenKind.Comma or GoogleSqlTokenKind.CloseParen)) break;
                        if (Current.Kind == GoogleSqlTokenKind.OpenParen) paren++;
                        else if (Current.Kind == GoogleSqlTokenKind.CloseParen) paren--;
                        toks.Add(Consume(Current.Kind == GoogleSqlTokenKind.Word && ReservedKeywords.Contains(Current.Text) ? GoogleSqlTokenRole.Keyword : Current.Role));
                    }
                    var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                    elements.Add(new GoogleSqlTableConstraint(toks, comma));
                    if (comma is null) break;
                }
                else
                {
                    var colName = ConsumeIdentifier(GoogleSqlTokenRole.DdlDefinitionName);
                    GoogleSqlTypeNode? colType = null;
                    if (!allowTypeless || (Current.Kind is not (GoogleSqlTokenKind.Comma or GoogleSqlTokenKind.CloseParen) && !Current.IsKeyword("OPTIONS")))
                        colType = ParseType();
                    var extras = new List<GoogleSqlNode>();
                    while (!IsEof && Current.Kind is not (GoogleSqlTokenKind.Comma or GoogleSqlTokenKind.CloseParen))
                    {
                        if (Current.IsKeyword("NOT") && Peek(1).IsKeyword("NULL"))
                        {
                            extras.Add(new GoogleSqlNotNullConstraint(Consume(GoogleSqlTokenRole.Keyword), Consume(GoogleSqlTokenRole.Keyword)));
                        }
                        else if (Current.IsKeyword("DEFAULT"))
                        {
                            extras.Add(new GoogleSqlDefaultClause(Consume(GoogleSqlTokenRole.Keyword), ParseExpression()));
                        }
                        else if (Current.IsKeyword("OPTIONS"))
                        {
                            extras.Add(ParseOptionsClause());
                        }
                        else if (Current.IsKeyword("PRIMARY") || Current.IsKeyword("REFERENCES") || Current.IsKeyword("NOT") || Current.IsKeyword("ENFORCED") || Current.IsKeyword("HIDDEN") || Current.IsKeyword("GENERATED"))
                        {
                            var toks = new List<GoogleSqlToken>();
                            var paren = 0;
                            while (!IsEof)
                            {
                                if (Current.Kind == GoogleSqlTokenKind.Semicolon) break;
                                if (paren == 0 && (Current.Kind is GoogleSqlTokenKind.Comma or GoogleSqlTokenKind.CloseParen || Current.IsKeyword("OPTIONS") || Current.IsKeyword("DEFAULT")))
                                    break;
                                if (Current.Kind == GoogleSqlTokenKind.OpenParen) paren++;
                                else if (Current.Kind == GoogleSqlTokenKind.CloseParen) paren--;
                                toks.Add(Consume(Current.Role));
                            }
                            extras.Add(new GoogleSqlDdlTokenClause(toks));
                        }
                        else
                        {
                            throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, $"Unexpected {DescribeToken(Current)} in column definition.");
                        }
                    }
                    var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                    elements.Add(new GoogleSqlColumnDefinition(colName, colType, extras, comma));
                    if (comma is null) break;
                }
            }
            var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
            return new(open, elements, close);
        }

        GoogleSqlRoutineParameterList ParseRoutineParameterList()
        {
            var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
            var parameters = new List<GoogleSqlRoutineParameter>();
            while (!IsEof && Current.Kind != GoogleSqlTokenKind.CloseParen)
            {
                GoogleSqlToken? mode = null;
                if ((Current.IsKeyword("IN") || Current.IsKeyword("OUT") || Current.IsKeyword("INOUT"))
                    && IsIdentifierToken(Peek(1), allowReserved: false))
                {
                    mode = Consume(GoogleSqlTokenRole.Keyword);
                }
                var name = ConsumeIdentifier(GoogleSqlTokenRole.DdlDefinitionName);
                GoogleSqlTypeNode? type = null;
                GoogleSqlToken? anyKw = null;
                GoogleSqlToken? typeKw = null;
                if (Current.IsKeyword("ANY") && Peek(1).IsKeyword("TYPE"))
                {
                    anyKw = Consume(GoogleSqlTokenRole.Keyword);
                    typeKw = Consume(GoogleSqlTokenRole.Keyword);
                }
                else
                {
                    type = ParseType();
                }
                var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                parameters.Add(new(mode, name, type, anyKw, typeKw, comma));
                if (comma is null) break;
            }
            var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
            return new(open, parameters, close);
        }

        GoogleSqlReturnsClause ParseReturnsClause()
        {
            var kw = ConsumeKeyword("RETURNS");
            if (Current.IsKeyword("TABLE"))
            {
                var tableKw = Consume(GoogleSqlTokenRole.Keyword);
                if (Current.Kind == GoogleSqlTokenKind.LessThan)
                {
                    var lt = Consume(GoogleSqlTokenRole.Punctuation);
                    var fields = new List<GoogleSqlTableElementNode>();
                    while (!IsEof && Current.Kind != GoogleSqlTokenKind.GreaterThan)
                    {
                        var colName = ConsumeIdentifier(GoogleSqlTokenRole.DdlDefinitionName);
                        var colType = ParseType();
                        var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                        fields.Add(new GoogleSqlColumnDefinition(colName, colType, [], comma));
                        if (comma is null) break;
                    }
                    var gt = ConsumeKind(GoogleSqlTokenKind.GreaterThan, GoogleSqlTokenRole.Punctuation, "'>'");
                    return new(kw, null, tableKw, new GoogleSqlColumnDefinitionList(lt, fields, gt));
                }
                return new(kw, null, tableKw, null);
            }
            return new(kw, ParseType(), null, null);
        }

        GoogleSqlLanguageClause ParseLanguageClause()
        {
            var langKw = ConsumeKeyword("LANGUAGE");
            var langName = ConsumeIdentifier(GoogleSqlTokenRole.Keyword, allowReserved: false);
            return new(langKw, langName);
        }

        GoogleSqlOptionsClause ParseOptionsClause()
        {
            var kw = ConsumeKeyword("OPTIONS");
            var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
            var items = new List<GoogleSqlOptionItem>();
            while (!IsEof && Current.Kind != GoogleSqlTokenKind.CloseParen)
            {
                var optName = ConsumeIdentifier(GoogleSqlTokenRole.OptionName, allowReserved: false);
                var eq = ConsumeKind(GoogleSqlTokenKind.Equal, GoogleSqlTokenRole.Operator, "'='");
                var val = ParseExpression();
                var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                items.Add(new(optName, eq, val, comma));
                if (comma is null) break;
            }
            var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
            return new(kw, open, items, close);
        }

        GoogleSqlUtilityStatement ParseUtilityStatement()
        {
            var lead = Consume(GoogleSqlTokenRole.Keyword);
            var body = new List<GoogleSqlToken>();
            var paren = 0;
            var bracket = 0;
            while (!IsEof)
            {
                if (Current.Kind == GoogleSqlTokenKind.Semicolon) break;
                if (Current.Kind == GoogleSqlTokenKind.OpenParen) paren++;
                else if (Current.Kind == GoogleSqlTokenKind.CloseParen)
                {
                    if (paren == 0) throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, "Unmatched ')' in statement.");
                    paren--;
                }
                else if (Current.Kind == GoogleSqlTokenKind.OpenBracket) bracket++;
                else if (Current.Kind == GoogleSqlTokenKind.CloseBracket)
                {
                    if (bracket == 0) throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, "Unmatched ']' in statement.");
                    bracket--;
                }
                body.Add(Consume(Current.Role));
            }
            if (paren != 0 || bracket != 0)
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Unclosed delimiter in statement.");
            var semi = TryConsumeKind(GoogleSqlTokenKind.Semicolon, GoogleSqlTokenRole.Punctuation);
            return new(lead, body, semi);
        }

        // --------------------------------------------------------------------
        // Scripting Statements
        // --------------------------------------------------------------------

        GoogleSqlDeclareStatement ParseDeclareStatement()
        {
            var declKw = ConsumeKeyword("DECLARE");
            var vars = new List<GoogleSqlIdentifierItem>();
            while (true)
            {
                var name = ConsumeIdentifier(GoogleSqlTokenRole.VariableName);
                var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                vars.Add(new(name, comma));
                if (comma is null) break;
            }

            GoogleSqlTypeNode? type = null;
            if (!Current.IsKeyword("DEFAULT") && Current.Kind != GoogleSqlTokenKind.Semicolon && !IsEof)
                type = ParseType();

            GoogleSqlToken? defaultKw = null;
            GoogleSqlExpressionNode? defaultExpr = null;
            if (Current.IsKeyword("DEFAULT"))
            {
                defaultKw = Consume(GoogleSqlTokenRole.Keyword);
                defaultExpr = ParseExpression();
            }

            if (type is null && defaultExpr is null)
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, "DECLARE requires a type or DEFAULT expression.");

            var semi = TryConsumeKind(GoogleSqlTokenKind.Semicolon, GoogleSqlTokenRole.Punctuation);
            return new(declKw, vars, type, defaultKw, defaultExpr, semi);
        }

        GoogleSqlSetStatement ParseSetStatement()
        {
            var setKw = ConsumeKeyword("SET");
            GoogleSqlExpressionNode target;
            if (Current.Kind == GoogleSqlTokenKind.OpenParen)
            {
                var open = Consume(GoogleSqlTokenRole.Punctuation);
                var fields = new List<GoogleSqlArgumentNode>();
                while (!IsEof && Current.Kind != GoogleSqlTokenKind.CloseParen)
                {
                    var varTok = Current.Kind == GoogleSqlTokenKind.SystemVariable
                        ? Consume(GoogleSqlTokenRole.SystemVariable)
                        : ConsumeIdentifier(GoogleSqlTokenRole.VariableName);
                    var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                    fields.Add(new(null, null, new GoogleSqlIdentifierExpression(varTok), null, comma));
                    if (comma is null) break;
                }
                if (fields.Count == 0)
                    throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one variable in SET tuple target.");
                var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
                target = new GoogleSqlStructConstructorExpression(null, null, open, fields, close);
            }
            else if (Current.Kind == GoogleSqlTokenKind.SystemVariable)
            {
                target = new GoogleSqlIdentifierExpression(Consume(GoogleSqlTokenRole.SystemVariable));
            }
            else
            {
                target = new GoogleSqlIdentifierExpression(ConsumeIdentifier(GoogleSqlTokenRole.VariableName));
            }

            var eq = ConsumeKind(GoogleSqlTokenKind.Equal, GoogleSqlTokenRole.Operator, "'='");
            var value = ParseExpression();
            var semi = TryConsumeKind(GoogleSqlTokenKind.Semicolon, GoogleSqlTokenRole.Punctuation);
            return new(setKw, target, eq, value, semi);
        }

        GoogleSqlTransactionStatement ParseTransactionStatement()
        {
            var actionKw = Consume(GoogleSqlTokenRole.Keyword);
            GoogleSqlToken? txKw = Current.IsKeyword("TRANSACTION") || Current.IsKeyword("TRAN")
                ? Consume(GoogleSqlTokenRole.Keyword)
                : null;
            var semi = TryConsumeKind(GoogleSqlTokenKind.Semicolon, GoogleSqlTokenRole.Punctuation);
            return new(actionKw, txKw, semi);
        }

        List<GoogleSqlStatementNode> ParseBlockBody(Func<bool> isStop)
        {
            var stmts = new List<GoogleSqlStatementNode>();
            while (!IsEof && !isStop())
            {
                var before = _pos;
                stmts.Add(ParseStatementSafe(inBlock: true));
                if (_pos == before)
                    throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, $"Unexpected {DescribeToken(Current)} inside block.");
            }
            return stmts;
        }

        GoogleSqlBeginEndStatement ParseBeginEndStatement(GoogleSqlLabelPrefix? label, bool consumeSemicolon = true)
        {
            EnterBlock();
            try
            {
                var beginKw = ConsumeKeyword("BEGIN");
                var stmts = ParseBlockBody(() => Current.IsKeyword("END") || Current.IsKeyword("EXCEPTION"));

                GoogleSqlExceptionClause? exceptionClause = null;
                if (Current.IsKeyword("EXCEPTION"))
                {
                    var excKw = Consume(GoogleSqlTokenRole.Keyword);
                    var whenKw = ConsumeKeyword("WHEN");
                    var errKw = ConsumeKeyword("ERROR");
                    var thenKw = ConsumeKeyword("THEN");
                    var handlerStmts = ParseBlockBody(() => Current.IsKeyword("END"));
                    exceptionClause = new(excKw, whenKw, errKw, thenKw, handlerStmts);
                }

                var endKw = ConsumeKeyword("END");
                GoogleSqlToken? endLabel = label is not null && IsIdentifierToken(Current, allowReserved: false)
                    ? Consume(GoogleSqlTokenRole.Label)
                    : null;
                var semi = consumeSemicolon ? TryConsumeKind(GoogleSqlTokenKind.Semicolon, GoogleSqlTokenRole.Punctuation) : null;
                return new(label, beginKw, stmts, exceptionClause, endKw, endLabel, semi);
            }
            finally
            {
                ExitBlock();
            }
        }

        GoogleSqlIfStatement ParseIfStatement()
        {
            EnterBlock();
            try
            {
                var ifKw = ConsumeKeyword("IF");
                var cond = ParseExpression();
                var thenKw = ConsumeKeyword("THEN");
                var thenStmts = ParseBlockBody(() => Current.IsKeyword("ELSEIF") || Current.IsKeyword("ELSE") || Current.IsKeyword("END"));

                var elseIfs = new List<GoogleSqlElseIfClause>();
                while (Current.IsKeyword("ELSEIF"))
                {
                    var eifKw = Consume(GoogleSqlTokenRole.Keyword);
                    var eifCond = ParseExpression();
                    var eifThen = ConsumeKeyword("THEN");
                    var eifStmts = ParseBlockBody(() => Current.IsKeyword("ELSEIF") || Current.IsKeyword("ELSE") || Current.IsKeyword("END"));
                    elseIfs.Add(new(eifKw, eifCond, eifThen, eifStmts));
                }

                GoogleSqlElseStatementClause? elseClause = null;
                if (Current.IsKeyword("ELSE"))
                {
                    var elseKw = Consume(GoogleSqlTokenRole.Keyword);
                    var elseStmts = ParseBlockBody(() => Current.IsKeyword("END"));
                    elseClause = new(elseKw, elseStmts);
                }

                var endKw = ConsumeKeyword("END");
                var endIfKw = ConsumeKeyword("IF");
                var semi = TryConsumeKind(GoogleSqlTokenKind.Semicolon, GoogleSqlTokenRole.Punctuation);
                return new(ifKw, cond, thenKw, thenStmts, elseIfs, elseClause, endKw, endIfKw, semi);
            }
            finally
            {
                ExitBlock();
            }
        }

        GoogleSqlLoopStatement ParseLoopStatement(GoogleSqlLabelPrefix? label)
        {
            EnterBlock();
            try
            {
                var loopKw = ConsumeKeyword("LOOP");
                var stmts = ParseBlockBody(() => Current.IsKeyword("END"));
                var endKw = ConsumeKeyword("END");
                var endLoopKw = ConsumeKeyword("LOOP");
                GoogleSqlToken? endLabel = label is not null && IsIdentifierToken(Current, allowReserved: false)
                    ? Consume(GoogleSqlTokenRole.Label)
                    : null;
                var semi = TryConsumeKind(GoogleSqlTokenKind.Semicolon, GoogleSqlTokenRole.Punctuation);
                return new(label, loopKw, stmts, endKw, endLoopKw, endLabel, semi);
            }
            finally
            {
                ExitBlock();
            }
        }

        GoogleSqlWhileStatement ParseWhileStatement(GoogleSqlLabelPrefix? label)
        {
            EnterBlock();
            try
            {
                var whileKw = ConsumeKeyword("WHILE");
                var cond = ParseExpression();
                var doKw = ConsumeKeyword("DO");
                var stmts = ParseBlockBody(() => Current.IsKeyword("END"));
                var endKw = ConsumeKeyword("END");
                var endWhileKw = ConsumeKeyword("WHILE");
                GoogleSqlToken? endLabel = label is not null && IsIdentifierToken(Current, allowReserved: false)
                    ? Consume(GoogleSqlTokenRole.Label)
                    : null;
                var semi = TryConsumeKind(GoogleSqlTokenKind.Semicolon, GoogleSqlTokenRole.Punctuation);
                return new(label, whileKw, cond, doKw, stmts, endKw, endWhileKw, endLabel, semi);
            }
            finally
            {
                ExitBlock();
            }
        }

        GoogleSqlForStatement ParseForStatement(GoogleSqlLabelPrefix? label)
        {
            EnterBlock();
            try
            {
                var forKw = ConsumeKeyword("FOR");
                var varName = ConsumeIdentifier(GoogleSqlTokenRole.VariableName);
                var inKw = ConsumeKeyword("IN");
                var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
                var query = ParseQueryExpression();
                var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
                var doKw = ConsumeKeyword("DO");
                var stmts = ParseBlockBody(() => Current.IsKeyword("END"));
                var endKw = ConsumeKeyword("END");
                var endForKw = ConsumeKeyword("FOR");
                GoogleSqlToken? endLabel = label is not null && IsIdentifierToken(Current, allowReserved: false)
                    ? Consume(GoogleSqlTokenRole.Label)
                    : null;
                var semi = TryConsumeKind(GoogleSqlTokenKind.Semicolon, GoogleSqlTokenRole.Punctuation);
                return new(label, forKw, varName, inKw, open, query, close, doKw, stmts, endKw, endForKw, endLabel, semi);
            }
            finally
            {
                ExitBlock();
            }
        }

        GoogleSqlRepeatStatement ParseRepeatStatement(GoogleSqlLabelPrefix? label)
        {
            EnterBlock();
            try
            {
                var repeatKw = ConsumeKeyword("REPEAT");
                var stmts = ParseBlockBody(() => Current.IsKeyword("UNTIL") || Current.IsKeyword("END"));
                var untilKw = ConsumeKeyword("UNTIL");
                var cond = ParseExpression();
                var endKw = ConsumeKeyword("END");
                var endRepeatKw = ConsumeKeyword("REPEAT");
                GoogleSqlToken? endLabel = label is not null && IsIdentifierToken(Current, allowReserved: false)
                    ? Consume(GoogleSqlTokenRole.Label)
                    : null;
                var semi = TryConsumeKind(GoogleSqlTokenKind.Semicolon, GoogleSqlTokenRole.Punctuation);
                return new(label, repeatKw, stmts, untilKw, cond, endKw, endRepeatKw, endLabel, semi);
            }
            finally
            {
                ExitBlock();
            }
        }

        GoogleSqlCaseStatement ParseCaseStatement()
        {
            EnterBlock();
            try
            {
                var caseKw = ConsumeKeyword("CASE");
                GoogleSqlExpressionNode? inputExpr = Current.IsKeyword("WHEN") || Current.IsKeyword("END") ? null : ParseExpression();
                var whens = new List<GoogleSqlWhenStatementClause>();
                while (Current.IsKeyword("WHEN"))
                {
                    var wKw = Consume(GoogleSqlTokenRole.Keyword);
                    var cond = ParseExpression();
                    var thenKw = ConsumeKeyword("THEN");
                    var stmts = ParseBlockBody(() => Current.IsKeyword("WHEN") || Current.IsKeyword("ELSE") || Current.IsKeyword("END"));
                    whens.Add(new(wKw, cond, thenKw, stmts));
                }
                if (whens.Count == 0)
                    throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one WHEN clause in CASE statement.");
                GoogleSqlElseStatementClause? elseClause = null;
                if (Current.IsKeyword("ELSE"))
                {
                    var elseKw = Consume(GoogleSqlTokenRole.Keyword);
                    var stmts = ParseBlockBody(() => Current.IsKeyword("END"));
                    elseClause = new(elseKw, stmts);
                }
                var endKw = ConsumeKeyword("END");
                var endCaseKw = ConsumeKeyword("CASE");
                var semi = TryConsumeKind(GoogleSqlTokenKind.Semicolon, GoogleSqlTokenRole.Punctuation);
                return new(caseKw, inputExpr, whens, elseClause, endKw, endCaseKw, semi);
            }
            finally
            {
                ExitBlock();
            }
        }

        GoogleSqlCallStatement ParseCallStatement()
        {
            var callKw = ConsumeKeyword("CALL");
            var procName = ReclassifyCallableName(ParseDottedName(GoogleSqlTokenRole.FunctionPrefix));
            var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
            var args = ParseArgumentList();
            var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
            var semi = TryConsumeKind(GoogleSqlTokenKind.Semicolon, GoogleSqlTokenRole.Punctuation);
            return new(callKw, procName, open, args, close, semi);
        }

        GoogleSqlExecuteImmediateStatement ParseExecuteImmediateStatement()
        {
            var execKw = ConsumeKeyword("EXECUTE");
            var immKw = ConsumeKeyword("IMMEDIATE");
            var sqlExpr = ParseExpression();
            GoogleSqlIntoClause? intoClause = null;
            if (Current.IsKeyword("INTO"))
            {
                var intoKw = Consume(GoogleSqlTokenRole.Keyword);
                var targets = new List<GoogleSqlIdentifierItem>();
                while (true)
                {
                    var id = ConsumeIdentifier(GoogleSqlTokenRole.VariableName);
                    var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                    targets.Add(new(id, comma));
                    if (comma is null) break;
                }
                intoClause = new(intoKw, targets);
            }
            GoogleSqlUsingClause? usingClause = null;
            if (Current.IsKeyword("USING"))
            {
                var usingKw = Consume(GoogleSqlTokenRole.Keyword);
                var args = new List<GoogleSqlArgumentNode>();
                while (!IsEof && Current.Kind != GoogleSqlTokenKind.Semicolon)
                {
                    var expr = ParseExpression();
                    var alias = TryParseAlias();
                    var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                    args.Add(new(null, null, expr, alias, comma));
                    if (comma is null) break;
                }
                if (args.Count == 0)
                    throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one argument in EXECUTE IMMEDIATE USING clause.");
                usingClause = new(usingKw, args);
            }
            var semi = TryConsumeKind(GoogleSqlTokenKind.Semicolon, GoogleSqlTokenRole.Punctuation);
            return new(execKw, immKw, sqlExpr, intoClause, usingClause, semi);
        }

        GoogleSqlRaiseStatement ParseRaiseStatement()
        {
            var raiseKw = ConsumeKeyword("RAISE");
            GoogleSqlToken? usingKw = null;
            GoogleSqlToken? msgKw = null;
            GoogleSqlToken? eq = null;
            GoogleSqlExpressionNode? msgExpr = null;
            if (Current.IsKeyword("USING"))
            {
                usingKw = Consume(GoogleSqlTokenRole.Keyword);
                msgKw = ConsumeKeyword("MESSAGE");
                eq = ConsumeKind(GoogleSqlTokenKind.Equal, GoogleSqlTokenRole.Operator, "'='");
                msgExpr = ParseExpression();
            }
            var semi = TryConsumeKind(GoogleSqlTokenKind.Semicolon, GoogleSqlTokenRole.Punctuation);
            return new(raiseKw, usingKw, msgKw, eq, msgExpr, semi);
        }

        GoogleSqlControlFlowStatement ParseControlFlowStatement()
        {
            var kw = Consume(GoogleSqlTokenRole.Keyword);
            GoogleSqlToken? label = (kw.IsKeyword("LEAVE") || kw.IsKeyword("ITERATE") || kw.IsKeyword("BREAK") || kw.IsKeyword("CONTINUE"))
                && IsIdentifierToken(Current, allowReserved: false)
                ? Consume(GoogleSqlTokenRole.Label)
                : null;
            var semi = TryConsumeKind(GoogleSqlTokenKind.Semicolon, GoogleSqlTokenRole.Punctuation);
            return new(kw, label, semi);
        }

        // --------------------------------------------------------------------
        // Type Parser
        // --------------------------------------------------------------------

        GoogleSqlTypeNode ParseType()
        {
            EnterDepth();
            try
            {
                if (Current.Kind != GoogleSqlTokenKind.Word)
                    throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, $"Expected GoogleSQL type name, found {DescribeToken(Current)}.");

                var upper = Current.Text.ToUpperInvariant();
                if (upper == "ARRAY")
                {
                    var arrKw = Consume(GoogleSqlTokenRole.TypeName);
                    var lt = ConsumeKind(GoogleSqlTokenKind.LessThan, GoogleSqlTokenRole.Punctuation, "'<'");
                    var elem = ParseType();
                    var gt = ConsumeKind(GoogleSqlTokenKind.GreaterThan, GoogleSqlTokenRole.Punctuation, "'>'");
                    return new GoogleSqlArrayTypeNode(arrKw, lt, elem, gt);
                }

                if (upper == "RANGE")
                {
                    var rangeKw = Consume(GoogleSqlTokenRole.TypeName);
                    var lt = ConsumeKind(GoogleSqlTokenKind.LessThan, GoogleSqlTokenRole.Punctuation, "'<'");
                    var elem = ParseType();
                    var gt = ConsumeKind(GoogleSqlTokenKind.GreaterThan, GoogleSqlTokenRole.Punctuation, "'>'");
                    return new GoogleSqlRangeTypeNode(rangeKw, lt, elem, gt);
                }

                if (upper == "STRUCT")
                {
                    var structKw = Consume(GoogleSqlTokenRole.TypeName);
                    // `STRUCT<>` (no fields) lexes as the inequality operator: it splits into the type's two angle brackets.
                    if (IsEmptyAngleBrackets(Current))
                    {
                        var (emptyLt, emptyGt) = SplitEmptyAngleBrackets(Consume(GoogleSqlTokenRole.Punctuation));
                        return new GoogleSqlStructTypeNode(structKw, emptyLt, [], emptyGt);
                    }
                    var lt = ConsumeKind(GoogleSqlTokenKind.LessThan, GoogleSqlTokenRole.Punctuation, "'<'");
                    var fields = new List<GoogleSqlStructFieldType>();
                    while (!IsEof && Current.Kind != GoogleSqlTokenKind.GreaterThan)
                    {
                        GoogleSqlToken? fieldName = null;
                        var next = Peek(1);
                        var isNamed = (Current.Kind is GoogleSqlTokenKind.Word or GoogleSqlTokenKind.BacktickIdentifier)
                            && next.Kind is not (GoogleSqlTokenKind.Comma or GoogleSqlTokenKind.GreaterThan or GoogleSqlTokenKind.LessThan or GoogleSqlTokenKind.OpenParen)
                            && !next.IsKeyword("COLLATE") && !next.IsKeyword("NOT") && !next.IsKeyword("DEFAULT") && !next.IsKeyword("OPTIONS");
                        if (isNamed)
                            fieldName = Consume(GoogleSqlTokenRole.DdlDefinitionName);
                        var fieldType = ParseType();
                        var fieldExtras = new List<GoogleSqlNode>();
                        while (!IsEof && Current.Kind is not (GoogleSqlTokenKind.Comma or GoogleSqlTokenKind.GreaterThan))
                        {
                            if (Current.IsKeyword("NOT") && Peek(1).IsKeyword("NULL"))
                                fieldExtras.Add(new GoogleSqlNotNullConstraint(Consume(GoogleSqlTokenRole.Keyword), Consume(GoogleSqlTokenRole.Keyword)));
                            else if (Current.IsKeyword("DEFAULT"))
                                fieldExtras.Add(new GoogleSqlDefaultClause(Consume(GoogleSqlTokenRole.Keyword), ParseAdditiveExpression()));
                            else if (Current.IsKeyword("OPTIONS"))
                                fieldExtras.Add(ParseOptionsClause());
                            else
                                break;
                        }
                        var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                        fields.Add(new(fieldName, fieldType, fieldExtras, comma));
                        if (comma is null) break;
                    }
                    var gt = ConsumeKind(GoogleSqlTokenKind.GreaterThan, GoogleSqlTokenRole.Punctuation, "'>'");
                    return new GoogleSqlStructTypeNode(structKw, lt, fields, gt);
                }

                if (PlainScalarTypes.Contains(upper) || ParameterizedScalarTypes.Contains(upper))
                {
                    var typeTok = Consume(GoogleSqlTokenRole.TypeName);
                    GoogleSqlTypeParameterList? parameters = null;
                    if (ParameterizedScalarTypes.Contains(upper) && Current.Kind == GoogleSqlTokenKind.OpenParen)
                    {
                        var open = Consume(GoogleSqlTokenRole.Punctuation);
                        var args = ParseExpressionList();
                        if (args.Count == 0)
                            throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one type parameter.");
                        var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
                        parameters = new(open, args, close);
                    }
                    GoogleSqlCollateClause? collate = null;
                    if (Current.IsKeyword("COLLATE"))
                    {
                        var colKw = Consume(GoogleSqlTokenRole.Keyword);
                        var (colLit, extraColLits) = ConsumeStringOrBytesLiteral(GoogleSqlTokenRole.Literal, allowBytes: false, "collation literal");
                        collate = new(colKw, colLit, extraColLits);
                    }
                    return new GoogleSqlSimpleTypeNode(typeTok, parameters, collate);
                }

                throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, $"Unknown or unsupported GoogleSQL type ({DescribeToken(Current)}).");
            }
            finally
            {
                ExitDepth();
            }
        }

        // --------------------------------------------------------------------
        // Expression Parser (Precedence Climbing / Recursive Descent)
        // --------------------------------------------------------------------

        GoogleSqlExpressionNode ParseExpression()
        {
            EnterDepth();
            try
            {
                return ParseOrExpression();
            }
            finally
            {
                ExitDepth();
            }
        }

        GoogleSqlExpressionNode ParseOrExpression()
        {
            var left = ParseAndExpression();
            while (Current.IsKeyword("OR"))
            {
                var op = Consume(GoogleSqlTokenRole.Keyword);
                var right = ParseAndExpression();
                left = new GoogleSqlBinaryExpression(left, [op], right);
            }
            return left;
        }

        GoogleSqlExpressionNode ParseAndExpression()
        {
            var left = ParseNotExpression();
            while (Current.IsKeyword("AND"))
            {
                var op = Consume(GoogleSqlTokenRole.Keyword);
                var right = ParseNotExpression();
                left = new GoogleSqlBinaryExpression(left, [op], right);
            }
            return left;
        }

        GoogleSqlExpressionNode ParseNotExpression()
        {
            if (Current.IsKeyword("NOT"))
            {
                EnterDepth();
                try
                {
                    var op = Consume(GoogleSqlTokenRole.Keyword);
                    return new GoogleSqlUnaryExpression(op, ParseNotExpression());
                }
                finally
                {
                    ExitDepth();
                }
            }
            return ParseComparisonExpression();
        }

        GoogleSqlExpressionNode ParseComparisonExpression()
        {
            var left = ParseBitwiseOrExpression();
            while (true)
            {
                if (Current.Kind is GoogleSqlTokenKind.Equal or GoogleSqlTokenKind.DoubleEqual or GoogleSqlTokenKind.NotEqual
                    or GoogleSqlTokenKind.LessThan or GoogleSqlTokenKind.LessThanOrEqual
                    or GoogleSqlTokenKind.GreaterThan or GoogleSqlTokenKind.GreaterThanOrEqual)
                {
                    var op = Consume(GoogleSqlTokenRole.Operator);
                    var right = ParseBitwiseOrExpression();
                    left = new GoogleSqlBinaryExpression(left, [op], right);
                    continue;
                }

                if (Current.IsKeyword("IS"))
                {
                    var isKw = Consume(GoogleSqlTokenRole.Keyword);
                    var notKw = TryConsumeKeyword("NOT");
                    if (Current.IsKeyword("DISTINCT") && Peek(1).IsKeyword("FROM"))
                    {
                        var distKw = Consume(GoogleSqlTokenRole.Keyword);
                        var fromKw = Consume(GoogleSqlTokenRole.Keyword);
                        var ops = notKw is not null
                            ? new[] { isKw, notKw, distKw, fromKw }
                            : new[] { isKw, distKw, fromKw };
                        left = new GoogleSqlBinaryExpression(left, ops, ParseBitwiseOrExpression());
                        continue;
                    }
                    if (Current.IsKeyword("NULL") || Current.IsKeyword("TRUE") || Current.IsKeyword("FALSE") || Current.IsKeyword("UNKNOWN"))
                    {
                        var target = Consume(GoogleSqlTokenRole.Keyword);
                        left = new GoogleSqlIsExpression(left, isKw, notKw, target);
                        continue;
                    }
                    throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, $"Expected NULL, TRUE, FALSE, UNKNOWN, or DISTINCT FROM after IS, found {DescribeToken(Current)}.");
                }

                var isNegated = Current.IsKeyword("NOT")
                    && (Peek(1).IsKeyword("IN") || Peek(1).IsKeyword("BETWEEN") || Peek(1).IsKeyword("LIKE"));

                if (isNegated || Current.IsKeyword("IN") || Current.IsKeyword("BETWEEN") || Current.IsKeyword("LIKE"))
                {
                    var notKw = isNegated ? Consume(GoogleSqlTokenRole.Keyword) : null;
                    if (Current.IsKeyword("IN"))
                    {
                        var inKw = Consume(GoogleSqlTokenRole.Keyword);
                        GoogleSqlInTarget target;
                        if (Current.IsKeyword("UNNEST"))
                        {
                            var uKw = Consume(GoogleSqlTokenRole.Keyword);
                            var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
                            var uExpr = ParseExpression();
                            var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
                            target = new GoogleSqlInUnnestTarget(uKw, open, uExpr, close);
                        }
                        else
                        {
                            var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
                            if (StartsQuery())
                            {
                                var q = ParseQueryExpression();
                                var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
                                target = new GoogleSqlInSubqueryTarget(open, q, close);
                            }
                            else
                            {
                                var items = ParseExpressionList();
                                if (items.Count == 0)
                                    throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one expression in IN list.");
                                var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
                                target = new GoogleSqlInListTarget(open, items, close);
                            }
                        }
                        left = new GoogleSqlInExpression(left, notKw, inKw, target);
                        continue;
                    }

                    if (Current.IsKeyword("BETWEEN"))
                    {
                        var betweenKw = Consume(GoogleSqlTokenRole.Keyword);
                        var lower = ParseBitwiseOrExpression();
                        var andKw = ConsumeKeyword("AND");
                        var upper = ParseBitwiseOrExpression();
                        left = new GoogleSqlBetweenExpression(left, notKw, betweenKw, lower, andKw, upper);
                        continue;
                    }

                    if (Current.IsKeyword("LIKE"))
                    {
                        var ops = new List<GoogleSqlToken>();
                        if (notKw is not null) ops.Add(notKw);
                        ops.Add(Consume(GoogleSqlTokenRole.Keyword));
                        var quantified = false;
                        if (Current.IsKeyword("ANY") || Current.IsKeyword("SOME") || Current.IsKeyword("ALL"))
                        {
                            ops.Add(Consume(GoogleSqlTokenRole.Keyword));
                            quantified = true;
                        }
                        GoogleSqlExpressionNode right;
                        if (quantified && Current.IsKeyword("UNNEST") && Peek(1).Kind == GoogleSqlTokenKind.OpenParen)
                        {
                            var uKw = Consume(GoogleSqlTokenRole.Keyword);
                            var open = Consume(GoogleSqlTokenRole.Punctuation);
                            var uExpr = ParseExpression();
                            var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
                            right = new GoogleSqlUnnestExpression(uKw, open, uExpr, close);
                        }
                        else
                        {
                            right = ParseBitwiseOrExpression();
                        }
                        left = new GoogleSqlBinaryExpression(left, ops, right);
                        continue;
                    }
                }

                break;
            }
            return left;
        }

        GoogleSqlExpressionNode ParseBitwiseOrExpression()
        {
            var left = ParseBitwiseXorExpression();
            while (Current.Kind == GoogleSqlTokenKind.Bar)
            {
                var op = Consume(GoogleSqlTokenRole.Operator);
                left = new GoogleSqlBinaryExpression(left, [op], ParseBitwiseXorExpression());
            }
            return left;
        }

        GoogleSqlExpressionNode ParseBitwiseXorExpression()
        {
            var left = ParseBitwiseAndExpression();
            while (Current.Kind == GoogleSqlTokenKind.Caret)
            {
                var op = Consume(GoogleSqlTokenRole.Operator);
                left = new GoogleSqlBinaryExpression(left, [op], ParseBitwiseAndExpression());
            }
            return left;
        }

        GoogleSqlExpressionNode ParseBitwiseAndExpression()
        {
            var left = ParseShiftExpression();
            while (Current.Kind == GoogleSqlTokenKind.Ampersand)
            {
                var op = Consume(GoogleSqlTokenRole.Operator);
                left = new GoogleSqlBinaryExpression(left, [op], ParseShiftExpression());
            }
            return left;
        }

        GoogleSqlExpressionNode ParseShiftExpression()
        {
            var left = ParseAdditiveExpression();
            while ((Current.Kind == GoogleSqlTokenKind.LessThan && Peek(1).Kind == GoogleSqlTokenKind.LessThan && Peek(1).Start == Current.End)
                || (Current.Kind == GoogleSqlTokenKind.GreaterThan && Peek(1).Kind == GoogleSqlTokenKind.GreaterThan && Peek(1).Start == Current.End))
            {
                var op1 = Consume(GoogleSqlTokenRole.Operator);
                var op2 = Consume(GoogleSqlTokenRole.Operator);
                left = new GoogleSqlBinaryExpression(left, [op1, op2], ParseAdditiveExpression());
            }
            return left;
        }

        GoogleSqlExpressionNode ParseAdditiveExpression()
        {
            var left = ParseMultiplicativeExpression();
            while (Current.Kind is GoogleSqlTokenKind.Plus or GoogleSqlTokenKind.Minus)
            {
                var op = Consume(GoogleSqlTokenRole.Operator);
                left = new GoogleSqlBinaryExpression(left, [op], ParseMultiplicativeExpression());
            }
            return left;
        }

        GoogleSqlExpressionNode ParseMultiplicativeExpression()
        {
            var left = ParseUnaryExpression();
            // In GoogleSQL, `||` (concatenation) has multiplicative precedence alongside `*` and `/`.
            while (Current.Kind is GoogleSqlTokenKind.Star or GoogleSqlTokenKind.Slash or GoogleSqlTokenKind.Concat)
            {
                var op = Consume(GoogleSqlTokenRole.Operator);
                left = new GoogleSqlBinaryExpression(left, [op], ParseUnaryExpression());
            }
            return left;
        }

        GoogleSqlExpressionNode ParseUnaryExpression()
        {
            if (Current.Kind is GoogleSqlTokenKind.Plus or GoogleSqlTokenKind.Minus or GoogleSqlTokenKind.Tilde)
            {
                EnterDepth();
                try
                {
                    var op = Consume(GoogleSqlTokenRole.Operator);
                    return new GoogleSqlUnaryExpression(op, ParseUnaryExpression());
                }
                finally
                {
                    ExitDepth();
                }
            }
            return ParsePostfixExpression();
        }

        GoogleSqlExpressionNode ParsePostfixExpression()
        {
            var expr = ParsePrimaryExpression();
            while (true)
            {
                if (Current.Kind == GoogleSqlTokenKind.Dot)
                {
                    var dot = Consume(GoogleSqlTokenRole.Punctuation);
                    GoogleSqlToken member;
                    if (Current.Kind == GoogleSqlTokenKind.Star)
                        member = Consume(GoogleSqlTokenRole.Operator);
                    else if (Current.Kind is GoogleSqlTokenKind.Word or GoogleSqlTokenKind.BacktickIdentifier)
                        member = Consume(GoogleSqlTokenRole.ColumnIdentifier);
                    else
                        throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, $"Expected field name or '*' after '.', found {DescribeToken(Current)}.");
                    expr = new GoogleSqlMemberAccessExpression(expr, dot, member);
                    continue;
                }

                if (Current.Kind == GoogleSqlTokenKind.OpenBracket)
                {
                    var open = Consume(GoogleSqlTokenRole.Punctuation);
                    var index = ParseExpression();
                    var close = ConsumeKind(GoogleSqlTokenKind.CloseBracket, GoogleSqlTokenRole.Punctuation, "']'");
                    expr = new GoogleSqlSubscriptExpression(expr, open, index, close);
                    continue;
                }

                if (Current.IsKeyword("COLLATE"))
                {
                    var colKw = Consume(GoogleSqlTokenRole.Keyword);
                    var (colLit, extraColLits) = ConsumeStringOrBytesLiteral(GoogleSqlTokenRole.Literal, allowBytes: false, "collation string");
                    expr = new GoogleSqlCollateExpression(expr, new GoogleSqlCollateClause(colKw, colLit, extraColLits));
                    continue;
                }

                break;
            }
            return expr;
        }

        GoogleSqlExpressionNode ParsePrimaryExpression()
        {
            var tok = Current;

            if (tok.Kind == GoogleSqlTokenKind.NumberLiteral)
                return new GoogleSqlLiteralExpression(Consume(GoogleSqlTokenRole.Literal));

            if (tok.Kind == GoogleSqlTokenKind.StringLiteral)
            {
                var (first, additional) = ConsumeStringOrBytesLiteral(GoogleSqlTokenRole.Literal, allowBytes: true);
                return new GoogleSqlLiteralExpression(first, additional);
            }

            if (tok.Kind is GoogleSqlTokenKind.Parameter or GoogleSqlTokenKind.PositionalParameter)
                return new GoogleSqlIdentifierExpression(Consume(GoogleSqlTokenRole.ParameterName));

            if (tok.Kind == GoogleSqlTokenKind.SystemVariable)
                return new GoogleSqlIdentifierExpression(Consume(GoogleSqlTokenRole.SystemVariable));

            if (tok.Kind == GoogleSqlTokenKind.Star)
                return new GoogleSqlStarExpression(Consume(GoogleSqlTokenRole.Operator));

            if (tok.Kind == GoogleSqlTokenKind.OpenBracket)
                return ParseArrayConstructor(null, null);

            if (tok.Kind == GoogleSqlTokenKind.OpenParen)
                return ParseParenthesizedOrTupleOrSubquery();

            if (tok.Kind == GoogleSqlTokenKind.Word)
            {
                var upper = tok.Text.ToUpperInvariant();
                if (upper is "NULL" or "TRUE" or "FALSE")
                    return new GoogleSqlLiteralExpression(Consume(GoogleSqlTokenRole.LiteralKeyword));

                if (upper == "CASE")
                    return ParseCaseExpression();

                if (upper is "CAST" or "SAFE_CAST" && Peek(1).Kind == GoogleSqlTokenKind.OpenParen)
                    return ParseCastExpression();

                if (upper == "EXTRACT" && Peek(1).Kind == GoogleSqlTokenKind.OpenParen)
                    return ParseExtractExpression();

                if (upper == "EXISTS" && Peek(1).Kind == GoogleSqlTokenKind.OpenParen)
                    return ParseExistsExpression();

                if (upper == "INTERVAL")
                    return ParseIntervalExpression();

                if (upper == "STRUCT")
                {
                    if (Peek(1).Kind == GoogleSqlTokenKind.LessThan || (IsEmptyAngleBrackets(Peek(1)) && Peek(2).Kind == GoogleSqlTokenKind.OpenParen))
                    {
                        var structType = (GoogleSqlStructTypeNode)ParseType();
                        return ParseStructConstructor(null, structType);
                    }
                    if (Peek(1).Kind == GoogleSqlTokenKind.OpenParen)
                        return ParseStructConstructor(Consume(GoogleSqlTokenRole.Keyword), null);
                }

                if (upper == "ARRAY")
                {
                    if (Peek(1).Kind == GoogleSqlTokenKind.LessThan)
                    {
                        var arrType = (GoogleSqlArrayTypeNode)ParseType();
                        return ParseArrayConstructor(null, arrType);
                    }
                    if (Peek(1).Kind == GoogleSqlTokenKind.OpenBracket)
                        return ParseArrayConstructor(Consume(GoogleSqlTokenRole.Keyword), null);
                    if (Peek(1).Kind == GoogleSqlTokenKind.OpenParen)
                    {
                        var arrKw = Consume(GoogleSqlTokenRole.Keyword);
                        var open = Consume(GoogleSqlTokenRole.Punctuation);
                        var query = ParseQueryExpression();
                        var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
                        return new GoogleSqlArraySubqueryExpression(arrKw, open, query, close);
                    }
                }

                if (upper == "RANGE" && Peek(1).Kind == GoogleSqlTokenKind.LessThan)
                {
                    var rangeType = ParseType();
                    var (lit, extraLits) = ConsumeStringOrBytesLiteral(GoogleSqlTokenRole.Literal, allowBytes: false, "RANGE literal");
                    return new GoogleSqlTypedLiteralExpression(rangeType, lit, extraLits);
                }

                if (TypedLiteralKeywords.Contains(upper) && Peek(1).Kind == GoogleSqlTokenKind.StringLiteral)
                {
                    var typeTok = Consume(GoogleSqlTokenRole.TypeName);
                    var (litTok, extraLits) = ConsumeStringOrBytesLiteral(GoogleSqlTokenRole.Literal, allowBytes: false, "typed literal");
                    return new GoogleSqlTypedLiteralExpression(new GoogleSqlSimpleTypeNode(typeTok, null, null), litTok, extraLits);
                }

                if (upper == "SUBSTRING" && Peek(1).Kind == GoogleSqlTokenKind.OpenParen)
                    return ParseSubstringOrFunctionCall();

                if (IsDottedFunctionCall())
                    return ParseFunctionCall();

                if (NiladicFunctions.Contains(upper))
                    return new GoogleSqlIdentifierExpression(Consume(GoogleSqlTokenRole.FunctionName));

                return new GoogleSqlIdentifierExpression(ConsumeIdentifier(GoogleSqlTokenRole.ColumnIdentifier));
            }

            if (tok.Kind == GoogleSqlTokenKind.BacktickIdentifier)
            {
                if (IsDottedFunctionCall())
                    return ParseFunctionCall();
                return new GoogleSqlIdentifierExpression(Consume(GoogleSqlTokenRole.ColumnIdentifier));
            }

            throw Fail(GoogleSqlDiagnosticCode.UnexpectedToken, $"Expected expression, found {DescribeToken(tok)}.");
        }

        bool IsDottedFunctionCall()
        {
            var look = 0;
            if (Current.Kind is not (GoogleSqlTokenKind.Word or GoogleSqlTokenKind.BacktickIdentifier))
                return false;
            look++;
            while (Peek(look).Kind == GoogleSqlTokenKind.Dot
                && Peek(look + 1).Kind is GoogleSqlTokenKind.Word or GoogleSqlTokenKind.BacktickIdentifier)
            {
                look += 2;
            }
            return Peek(look).Kind == GoogleSqlTokenKind.OpenParen;
        }

        /// <summary>Parses <c>SUBSTRING(s FROM start [FOR len])</c> or <c>SUBSTRING(s, start [, len])</c> in a single pass with zero backtracking.</summary>
        GoogleSqlExpressionNode ParseSubstringOrFunctionCall()
        {
            var kw = Consume(GoogleSqlTokenRole.FunctionLikeKeyword);
            var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");

            if (Current.Kind == GoogleSqlTokenKind.CloseParen)
            {
                var emptyClose = Consume(GoogleSqlTokenRole.Punctuation);
                var nameNode = new GoogleSqlNameNode([new GoogleSqlNameSegment([kw])], []);
                return new GoogleSqlFunctionCallExpression(nameNode, open, null, [], null, null, null, null, null, emptyClose, TryParseOverClause());
            }

            if (IsIdentifierToken(Current, allowReserved: false) && Peek(1).Kind == GoogleSqlTokenKind.Arrow)
            {
                var namedArgs = ParseArgumentList();
                return FinishFunctionCall(new GoogleSqlNameNode([new GoogleSqlNameSegment([kw])], []), open, null, namedArgs);
            }

            var firstExpr = ParseExpression();
            if (Current.IsKeyword("FROM"))
            {
                var fromKw = Consume(GoogleSqlTokenRole.Keyword);
                var startExpr = ParseExpression();
                GoogleSqlToken? forKw = null;
                GoogleSqlExpressionNode? lenExpr = null;
                if (Current.IsKeyword("FOR"))
                {
                    forKw = Consume(GoogleSqlTokenRole.Keyword);
                    lenExpr = ParseExpression();
                }
                var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
                return new GoogleSqlSubstringExpression(kw, open, firstExpr, fromKw, startExpr, forKw, lenExpr, close);
            }

            var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
            var args = new List<GoogleSqlArgumentNode> { new(null, null, firstExpr, null, comma) };
            if (comma is not null)
                ParseArgumentListInto(args, allowAlias: false);

            return FinishFunctionCall(new GoogleSqlNameNode([new GoogleSqlNameSegment([kw])], []), open, null, args);
        }

        GoogleSqlFunctionCallExpression ParseFunctionCall()
        {
            var segments = new List<GoogleSqlNameSegment>();
            var dots = new List<GoogleSqlToken>();
            while (true)
            {
                segments.Add(new GoogleSqlNameSegment([Consume(GoogleSqlTokenRole.FunctionName)]));
                if (Current.Kind == GoogleSqlTokenKind.Dot)
                    dots.Add(Consume(GoogleSqlTokenRole.Punctuation));
                else
                    break;
            }

            for (var i = 0; i < segments.Count - 1; i++)
                segments[i] = new GoogleSqlNameSegment([segments[i].Tokens[0] with { Role = GoogleSqlTokenRole.FunctionPrefix }]);

            if (segments.Count == 1 && segments[0].Tokens[0].Kind == GoogleSqlTokenKind.Word && FunctionLikeKeywords.Contains(segments[0].Tokens[0].Text))
                segments[0] = new GoogleSqlNameSegment([segments[0].Tokens[0] with { Role = GoogleSqlTokenRole.FunctionLikeKeyword }]);

            var name = new GoogleSqlNameNode(segments, dots);
            var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
            GoogleSqlToken? distinct = Current.IsKeyword("DISTINCT") || Current.IsKeyword("ALL")
                ? Consume(GoogleSqlTokenRole.Keyword)
                : null;
            var args = ParseArgumentList();
            return FinishFunctionCall(name, open, distinct, args);
        }

        GoogleSqlFunctionCallExpression FinishFunctionCall(
            GoogleSqlNameNode name,
            GoogleSqlToken open,
            GoogleSqlToken? distinct,
            List<GoogleSqlArgumentNode> args)
        {
            // Official GoogleSQL aggregate clause order: [{IGNORE | RESPECT} NULLS] [HAVING {MAX | MIN} expr] [ORDER BY ...] [LIMIT n]
            GoogleSqlToken? nullsHandling = null;
            GoogleSqlToken? nullsKw = null;
            if ((Current.IsKeyword("IGNORE") || Current.IsKeyword("RESPECT")) && Peek(1).IsKeyword("NULLS"))
            {
                nullsHandling = Consume(GoogleSqlTokenRole.Keyword);
                nullsKw = Consume(GoogleSqlTokenRole.Keyword);
            }

            GoogleSqlHavingExtremeClause? havingExtreme = null;
            if (Current.IsKeyword("HAVING") && (Peek(1).IsKeyword("MAX") || Peek(1).IsKeyword("MIN")))
            {
                var havingKw = Consume(GoogleSqlTokenRole.Keyword);
                var extremeKw = Consume(GoogleSqlTokenRole.Keyword);
                var extremeExpr = ParseExpression();
                havingExtreme = new(havingKw, extremeKw, extremeExpr);
            }

            var orderBy = Current.IsKeyword("ORDER") ? ParseOrderByClause() : null;
            var limit = Current.IsKeyword("LIMIT") ? ParseLimitClause() : null;
            var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
            var over = TryParseOverClause();

            return new(name, open, distinct, args, nullsHandling, nullsKw, havingExtreme, orderBy, limit, close, over);
        }

        GoogleSqlOverClause? TryParseOverClause()
        {
            if (!Current.IsKeyword("OVER")) return null;
            var overKw = Consume(GoogleSqlTokenRole.Keyword);
            if (Current.Kind == GoogleSqlTokenKind.OpenParen)
                return new(overKw, null, ParseWindowSpec());
            return new(overKw, ConsumeIdentifier(GoogleSqlTokenRole.AliasIdentifier), null);
        }

        List<GoogleSqlArgumentNode> ParseArgumentList(bool allowAlias = false)
        {
            var args = new List<GoogleSqlArgumentNode>();
            ParseArgumentListInto(args, allowAlias);
            return args;
        }

        void ParseArgumentListInto(List<GoogleSqlArgumentNode> args, bool allowAlias)
        {
            while (!IsEof && Current.Kind != GoogleSqlTokenKind.CloseParen
                && !Current.IsKeyword("HAVING")
                && !Current.IsKeyword("IGNORE") && !Current.IsKeyword("RESPECT")
                && !Current.IsKeyword("ORDER") && !Current.IsKeyword("LIMIT"))
            {
                GoogleSqlToken? argName = null;
                GoogleSqlToken? arrow = null;
                if (IsIdentifierToken(Current, allowReserved: false) && Peek(1).Kind == GoogleSqlTokenKind.Arrow)
                {
                    argName = Consume(GoogleSqlTokenRole.NamedArgument);
                    arrow = Consume(GoogleSqlTokenRole.Operator);
                }
                var expr = IsDescriptorArgumentStart()
                    ? new GoogleSqlDescriptorArgumentExpression(Consume(GoogleSqlTokenRole.Keyword), ParseDottedName(GoogleSqlTokenRole.TableIdentifier))
                    : ParseExpression();
                var alias = allowAlias && Current.IsKeyword("AS") ? TryParseAlias() : null;
                var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                args.Add(new(argName, arrow, expr, alias, comma));
                if (comma is null) break;
            }
        }

        // `MODEL ds.m` / `TABLE ds.t`: a keyword directly followed by a name is never an expression.
        bool IsDescriptorArgumentStart() =>
            (Current.IsKeyword("MODEL") || Current.IsKeyword("TABLE"))
            && IsIdentifierToken(Peek(1), allowReserved: false);

        GoogleSqlStructConstructorExpression ParseStructConstructor(GoogleSqlToken? structKw, GoogleSqlStructTypeNode? explicitType)
        {
            var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
            var fields = ParseArgumentList(allowAlias: true);
            var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
            return new(structKw, explicitType, open, fields, close);
        }

        GoogleSqlArrayConstructorExpression ParseArrayConstructor(GoogleSqlToken? arrKw, GoogleSqlArrayTypeNode? explicitType)
        {
            var open = ConsumeKind(GoogleSqlTokenKind.OpenBracket, GoogleSqlTokenRole.Punctuation, "'['");
            var elems = new List<GoogleSqlExpressionItem>();
            while (!IsEof && Current.Kind != GoogleSqlTokenKind.CloseBracket)
            {
                var expr = ParseExpression();
                var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                elems.Add(new(expr, comma));
                if (comma is null) break;
            }
            var close = ConsumeKind(GoogleSqlTokenKind.CloseBracket, GoogleSqlTokenRole.Punctuation, "']'");
            return new(arrKw, explicitType, open, elems, close);
        }

        GoogleSqlExpressionNode ParseParenthesizedOrTupleOrSubquery()
        {
            var open = Consume(GoogleSqlTokenRole.Punctuation);
            if (StartsQuery())
            {
                var q = ParseQueryExpression();
                var closeQ = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
                return new GoogleSqlSubqueryExpression(open, q, closeQ);
            }

            var first = ParseExpression();
            if (Current.Kind == GoogleSqlTokenKind.Comma)
            {
                var fields = new List<GoogleSqlArgumentNode>
                {
                    new(null, null, first, null, Consume(GoogleSqlTokenRole.Punctuation))
                };
                while (!IsEof && Current.Kind != GoogleSqlTokenKind.CloseParen)
                {
                    var item = ParseExpression();
                    var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                    fields.Add(new(null, null, item, null, comma));
                    if (comma is null) break;
                }
                var closeTuple = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
                return new GoogleSqlStructConstructorExpression(null, null, open, fields, closeTuple);
            }

            var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
            return new GoogleSqlParenthesizedExpression(open, first, close);
        }

        GoogleSqlCaseExpression ParseCaseExpression()
        {
            var caseKw = ConsumeKeyword("CASE");
            GoogleSqlExpressionNode? input = Current.IsKeyword("WHEN") ? null : ParseExpression();
            var whens = new List<GoogleSqlWhenExpressionClause>();
            while (Current.IsKeyword("WHEN"))
            {
                var whenKw = Consume(GoogleSqlTokenRole.Keyword);
                var cond = ParseExpression();
                var thenKw = ConsumeKeyword("THEN");
                var res = ParseExpression();
                whens.Add(new(whenKw, cond, thenKw, res));
            }
            if (whens.Count == 0)
                throw Fail(GoogleSqlDiagnosticCode.MissingToken, "Expected at least one WHEN clause in CASE expression.");
            GoogleSqlElseExpressionClause? elseClause = null;
            if (Current.IsKeyword("ELSE"))
                elseClause = new(Consume(GoogleSqlTokenRole.Keyword), ParseExpression());
            var endKw = ConsumeKeyword("END");
            return new(caseKw, input, whens, elseClause, endKw);
        }

        GoogleSqlCastExpression ParseCastExpression()
        {
            var castKw = Consume(GoogleSqlTokenRole.FunctionLikeKeyword);
            var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
            var expr = ParseExpression();
            var asKw = ConsumeKeyword("AS");
            var targetType = ParseType();
            GoogleSqlCastFormatClause? format = null;
            if (Current.IsKeyword("FORMAT"))
            {
                var fmtKw = Consume(GoogleSqlTokenRole.Keyword);
                var fmtExpr = ParseExpression();
                var atTz = TryParseAtTimeZone();
                format = new(fmtKw, fmtExpr, atTz);
            }
            var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
            return new(castKw, open, expr, asKw, targetType, format, close);
        }

        GoogleSqlExtractExpression ParseExtractExpression()
        {
            var extKw = Consume(GoogleSqlTokenRole.FunctionLikeKeyword);
            var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
            var datePart = ConsumeIdentifier(GoogleSqlTokenRole.DatePart, allowReserved: true);
            GoogleSqlToken? openPart = null;
            GoogleSqlToken? partArg = null;
            GoogleSqlToken? closePart = null;
            if (Current.Kind == GoogleSqlTokenKind.OpenParen)
            {
                openPart = Consume(GoogleSqlTokenRole.Punctuation);
                partArg = ConsumeIdentifier(GoogleSqlTokenRole.DatePart, allowReserved: true);
                closePart = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
            }
            var fromKw = ConsumeKeyword("FROM");
            var expr = ParseExpression();
            var atTz = TryParseAtTimeZone();
            var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
            return new(extKw, open, datePart, openPart, partArg, closePart, fromKw, expr, atTz, close);
        }

        GoogleSqlAtTimeZoneClause? TryParseAtTimeZone()
        {
            if (Current.IsKeyword("AT") && Peek(1).IsKeyword("TIME") && Peek(2).IsKeyword("ZONE"))
            {
                return new(
                    Consume(GoogleSqlTokenRole.Keyword),
                    Consume(GoogleSqlTokenRole.Keyword),
                    Consume(GoogleSqlTokenRole.Keyword),
                    ParseExpression());
            }
            return null;
        }

        GoogleSqlExistsExpression ParseExistsExpression()
        {
            var kw = Consume(GoogleSqlTokenRole.FunctionLikeKeyword);
            var open = ConsumeKind(GoogleSqlTokenKind.OpenParen, GoogleSqlTokenRole.Punctuation, "'('");
            var query = ParseQueryExpression();
            var close = ConsumeKind(GoogleSqlTokenKind.CloseParen, GoogleSqlTokenRole.Punctuation, "')'");
            return new(kw, open, query, close);
        }

        GoogleSqlIntervalExpression ParseIntervalExpression()
        {
            EnterDepth();
            try
            {
                var kw = ConsumeKeyword("INTERVAL");
                var val = ParseAdditiveExpression();
                var part = ConsumeIdentifier(GoogleSqlTokenRole.DatePart, allowReserved: true);
                GoogleSqlToken? toKw = null;
                GoogleSqlToken? endPart = null;
                if (Current.IsKeyword("TO"))
                {
                    toKw = Consume(GoogleSqlTokenRole.Keyword);
                    endPart = ConsumeIdentifier(GoogleSqlTokenRole.DatePart, allowReserved: true);
                }
                return new(kw, val, part, toKw, endPart);
            }
            finally
            {
                ExitDepth();
            }
        }

        // --------------------------------------------------------------------
        // Shared Helpers
        // --------------------------------------------------------------------

        bool StartsQuery() => PeekStartsQuery(0);

        /// <summary>
        /// Returns true only when <c>_pos + offset</c> begins a query expression — never misclassifying
        /// parenthesized expressions such as <c>((SELECT 1) + 2)</c>, <c>((SELECT COUNT(*) FROM t) &gt; 0)</c>,
        /// or expression lists such as <c>IN ((SELECT 1), (SELECT 2))</c> as parenthesized queries.
        /// </summary>
        bool PeekStartsQuery(int offset)
        {
            var index = _pos + offset;
            var steps = 0;
            while (steps++ <= _maxDepth)
            {
                var tok = TokenAt(index);
                if (tok.IsKeyword("SELECT") || tok.IsKeyword("WITH") || tok.IsKeyword("FROM"))
                    return true;
                if (tok.Kind != GoogleSqlTokenKind.OpenParen)
                    return false;

                var closeIdx = index < _matchingCloseParen.Length ? _matchingCloseParen[index] : -1;
                if (closeIdx < 0) return false;

                // After skipping this balanced '(', the very next token must be a query continuation,
                // NOT a binary operator (+, >, etc.) or expression-list comma ','.
                var afterClose = TokenAt(closeIdx + 1);
                var isQueryContinuation = afterClose.Kind is GoogleSqlTokenKind.CloseParen
                    or GoogleSqlTokenKind.Semicolon
                    or GoogleSqlTokenKind.EndOfFile
                    or GoogleSqlTokenKind.Pipe
                    || SetOperationModeLength(closeIdx + 1) >= 0
                    || afterClose.IsKeyword("ORDER")
                    || afterClose.IsKeyword("LIMIT");
                if (!isQueryContinuation) return false;

                index++;
            }
            return false;
        }

        /// <summary>
        /// Parses a dotted path, supporting unquoted hyphenated BigQuery project IDs (e.g.
        /// <c>bigquery-public-data.samples.shakespeare</c>, <c>my-proj-123.ds.tbl</c>, or
        /// <c>my-proj-1.e2.t</c>) when the hyphenated first segment is immediately followed by <c>'.'</c>,
        /// and optional glued wildcard table suffixes (e.g. <c>p.d.events_*</c>) in table positions.
        /// </summary>
        GoogleSqlNameNode ParseDottedName(GoogleSqlTokenRole partRole, bool allowWildcardSuffix = false)
        {
            var segments = new List<GoogleSqlNameSegment>();
            var dots = new List<GoogleSqlToken>();

            if (TryLookAheadHyphenatedFirstSegment(out var hyphenatedCount, out var splitLastDotIndex))
            {
                if (splitLastDotIndex >= 0)
                {
                    var segTokens = new List<GoogleSqlToken>(hyphenatedCount);
                    for (var i = 0; i < hyphenatedCount - 1; i++)
                        segTokens.Add(Consume(partRole));
                    var numTok = Consume(partRole);
                    var headTok = new GoogleSqlToken(
                        GoogleSqlTokenKind.NumberLiteral,
                        partRole,
                        numTok.Text[..splitLastDotIndex],
                        numTok.Start,
                        numTok.Line,
                        numTok.Column,
                        numTok.LeadingTrivia,
                        []);
                    var dotTok = new GoogleSqlToken(
                        GoogleSqlTokenKind.Dot,
                        GoogleSqlTokenRole.Punctuation,
                        ".",
                        numTok.Start + splitLastDotIndex,
                        numTok.Line,
                        numTok.Column + splitLastDotIndex,
                        [],
                        []);
                    var tailTok = new GoogleSqlToken(
                        GoogleSqlTokenKind.Word,
                        partRole,
                        numTok.Text[(splitLastDotIndex + 1)..],
                        numTok.Start + splitLastDotIndex + 1,
                        numTok.Line,
                        numTok.Column + splitLastDotIndex + 1,
                        [],
                        numTok.TrailingTrivia);
                    segTokens.Add(headTok);
                    segments.Add(new GoogleSqlNameSegment(segTokens));
                    dots.Add(dotTok);
                    segments.Add(new GoogleSqlNameSegment([tailTok]));
                }
                else
                {
                    var segTokens = new List<GoogleSqlToken>(hyphenatedCount);
                    for (var i = 0; i < hyphenatedCount; i++)
                        segTokens.Add(Consume(partRole));
                    segments.Add(new GoogleSqlNameSegment(segTokens));
                }
            }
            else
            {
                segments.Add(new GoogleSqlNameSegment([ConsumeIdentifier(partRole, allowReserved: false)]));
            }

            var hasWildcardSuffix = false;
            while (Current.Kind == GoogleSqlTokenKind.Dot)
            {
                dots.Add(Consume(GoogleSqlTokenRole.Punctuation));
                if (allowWildcardSuffix && Current.Kind == GoogleSqlTokenKind.Star)
                {
                    segments.Add(new GoogleSqlNameSegment([Consume(partRole)]));
                    hasWildcardSuffix = true;
                    break;
                }
                segments.Add(new GoogleSqlNameSegment([ConsumeIdentifier(partRole, allowReserved: true)]));
            }

            if (allowWildcardSuffix && !hasWildcardSuffix
                && Current.Kind == GoogleSqlTokenKind.Star
                && Current.Start == segments[^1].Tokens[^1].End
                && segments[^1].Tokens[^1].Kind is GoogleSqlTokenKind.Word or GoogleSqlTokenKind.NumberLiteral
                && Peek(1).Kind != GoogleSqlTokenKind.OpenParen)
            {
                var lastSeg = segments[^1];
                var expanded = new List<GoogleSqlToken>(lastSeg.Tokens.Count + 1);
                expanded.AddRange(lastSeg.Tokens);
                expanded.Add(Consume(partRole));
                segments[^1] = new GoogleSqlNameSegment(expanded);
            }

            return new(segments, dots);
        }

        static bool TrySplitDottedIdentifierNumber(GoogleSqlToken tok, out int dotIndex)
        {
            dotIndex = -1;
            if (tok.Kind != GoogleSqlTokenKind.NumberLiteral) return false;
            var text = tok.Text;
            var dot = text.IndexOf('.');
            if (dot <= 0 || dot + 1 >= text.Length) return false;
            for (var i = 0; i < dot; i++)
                if (!char.IsAsciiDigit(text[i])) return false;
            if (!IsWordStart(text[dot + 1])) return false;
            for (var i = dot + 2; i < text.Length; i++)
                if (!IsWordPart(text[i])) return false;
            dotIndex = dot;
            return true;
        }

        bool TryLookAheadHyphenatedFirstSegment(out int tokenCount, out int splitLastDotIndex)
        {
            tokenCount = 0;
            splitLastDotIndex = -1;
            if (!IsIdentifierToken(Current, allowReserved: false) || Current.Kind == GoogleSqlTokenKind.BacktickIdentifier)
                return false;

            var count = 1;
            var prev = Current;
            var sawHyphen = false;
            while (true)
            {
                var next = Peek(count);
                if (next.Start != prev.End) break;
                if (next.Kind == GoogleSqlTokenKind.Minus
                    && Peek(count + 1).Kind is GoogleSqlTokenKind.Word or GoogleSqlTokenKind.NumberLiteral
                    && Peek(count + 1).Start == next.End)
                {
                    sawHyphen = true;
                    prev = Peek(count + 1);
                    count += 2;
                    if (TrySplitDottedIdentifierNumber(prev, out var dotIdx))
                    {
                        tokenCount = count;
                        splitLastDotIndex = dotIdx;
                        return true;
                    }
                    if (prev.Kind == GoogleSqlTokenKind.NumberLiteral && prev.Text.AsSpan().IndexOfAny('.', '+', '-') >= 0)
                        return false;
                    continue;
                }
                if (sawHyphen && next.Kind is GoogleSqlTokenKind.Word or GoogleSqlTokenKind.NumberLiteral)
                {
                    prev = next;
                    count++;
                    if (TrySplitDottedIdentifierNumber(prev, out var dotIdx))
                    {
                        tokenCount = count;
                        splitLastDotIndex = dotIdx;
                        return true;
                    }
                    if (prev.Kind == GoogleSqlTokenKind.NumberLiteral && prev.Text.AsSpan().IndexOfAny('.', '+', '-') >= 0)
                        return false;
                    continue;
                }
                break;
            }

            if (sawHyphen && Peek(count).Kind == GoogleSqlTokenKind.Dot)
            {
                tokenCount = count;
                return true;
            }
            return false;
        }

        List<GoogleSqlIdentifierItem> ParseIdentifierList(GoogleSqlTokenRole role)
        {
            var items = new List<GoogleSqlIdentifierItem>();
            while (!IsEof && Current.Kind != GoogleSqlTokenKind.CloseParen)
            {
                var id = ConsumeIdentifier(role);
                var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                items.Add(new(id, comma));
                if (comma is null) break;
            }
            return items;
        }

        List<GoogleSqlExpressionItem> ParseExpressionList()
        {
            var items = new List<GoogleSqlExpressionItem>();
            while (!IsEof && Current.Kind != GoogleSqlTokenKind.CloseParen)
            {
                var expr = ParseExpression();
                var comma = TryConsumeKind(GoogleSqlTokenKind.Comma, GoogleSqlTokenRole.Punctuation);
                items.Add(new(expr, comma));
                if (comma is null) break;
            }
            return items;
        }
    }
}
