namespace Varia.Backend.Language.Formatting;

internal enum SqlTokenKind
{
    Word,
    TempIdentifier,
    QuotedIdentifier,
    StringLiteral,
    Number,
    Variable,
    SystemFunction,
    Operator,
    Punctuation,
    LineComment,
    BlockComment,
    Whitespace,
    Newline,
    Unknown
}

internal readonly record struct SqlFormatToken(
    SqlTokenKind Kind,
    string Text,
    int Start,
    int Length,
    int Line,
    int Column)
{
    public bool IsTrivia => Kind is SqlTokenKind.Whitespace or SqlTokenKind.Newline;
    public bool IsComment => Kind is SqlTokenKind.LineComment or SqlTokenKind.BlockComment;
}

internal sealed record DeclaredTokenEdit(
    string ChangeClass, // "normalize" | "rewrite"
    string Rule,
    string? OriginalText,
    string? NewText);

internal sealed record SecondPassOutcome(string Text, bool Aborted, bool IntroducedParseErrors = false);

internal sealed record SqlVerificationResult(
    bool Verified,
    bool Idempotent,
    string? AbortReason,
    FormatSqlClassCounts ChangedTokensByClass);

/// <summary>
/// Full dialect-aware SQL lexer for both T-SQL and GoogleSQL/BigQuery used by the
/// protected in-place formatter pass and <see cref="SqlFormatVerifier"/>.
/// </summary>
internal static class SqlFormatLexer
{
    private const int CancelCheckMask = 255;

    public static List<SqlFormatToken> Tokenize(string sql, SqlFormatDialect dialect, CancellationToken cancellationToken = default)
    {
        var tokens = new List<SqlFormatToken>(Math.Min(sql.Length / 3 + 8, 65536));
        var i = 0;
        var line = 1;
        var col = 1;
        var iter = 0;
        var genericStack = new List<(int ParenDepth, bool AllowsComma)>();
        var parenDepth = 0;

        while (i < sql.Length)
        {
            if ((++iter & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();

            var start = i;
            var startLine = line;
            var startCol = col;
            var ch = sql[i];

            // 1. Newlines
            if (ch == '\r')
            {
                i++;
                if (i < sql.Length && sql[i] == '\n') i++;
                tokens.Add(new SqlFormatToken(SqlTokenKind.Newline, sql[start..i], start, i - start, startLine, startCol));
                line++;
                col = 1;
                continue;
            }
            if (ch == '\n')
            {
                i++;
                tokens.Add(new SqlFormatToken(SqlTokenKind.Newline, "\n", start, 1, startLine, startCol));
                line++;
                col = 1;
                continue;
            }

            // 2. Horizontal & Unicode whitespace (including NBSP U+00A0, U+2028, U+2029, etc. — ScriptDom treats all char.IsWhiteSpace as trivia)
            if (ch is ' ' or '\t' or '\v' or '\f' || char.IsWhiteSpace(ch))
            {
                while (i < sql.Length && sql[i] is not ('\r' or '\n') && (sql[i] is ' ' or '\t' or '\v' or '\f' || char.IsWhiteSpace(sql[i]))) { i++; col++; }
                tokens.Add(new SqlFormatToken(SqlTokenKind.Whitespace, sql[start..i], start, i - start, startLine, startCol));
                continue;
            }

            // 2b. Jinja template comments (`{# ... #}`): lex as a single block comment BEFORE the
            // BigQuery `#` line-comment rule so inline `{# note #} from t` never swallows trailing SQL.
            if (ch == '{' && i + 1 < sql.Length && sql[i + 1] == '#')
            {
                var closeIdx = sql.IndexOf("#}", i + 2, StringComparison.Ordinal);
                if (closeIdx >= 0)
                {
                    var end = closeIdx + 2;
                    while (i < end) Advance(sql, ref i, ref line, ref col);
                    tokens.Add(new SqlFormatToken(SqlTokenKind.BlockComment, sql[start..i], start, i - start, startLine, startCol));
                    continue;
                }
            }

            // 3. Line comments (`--` both dialects; `#` BigQuery only)
            if ((ch == '-' && i + 1 < sql.Length && sql[i + 1] == '-')
                || (dialect == SqlFormatDialect.BigQuery && ch == '#'))
            {
                while (i < sql.Length && sql[i] is not ('\r' or '\n')) { i++; col++; }
                tokens.Add(new SqlFormatToken(SqlTokenKind.LineComment, sql[start..i], start, i - start, startLine, startCol));
                continue;
            }

            // 4. Block comments (`/* ... */`, nested on T-SQL)
            if (ch == '/' && i + 1 < sql.Length && sql[i + 1] == '*')
            {
                var nested = dialect == SqlFormatDialect.Tsql;
                var depth = 1;
                i += 2;
                col += 2;
                while (i < sql.Length && depth > 0)
                {
                    if (nested && sql[i] == '/' && i + 1 < sql.Length && sql[i + 1] == '*')
                    {
                        depth++;
                        i += 2;
                        col += 2;
                    }
                    else if (sql[i] == '*' && i + 1 < sql.Length && sql[i + 1] == '/')
                    {
                        depth--;
                        i += 2;
                        col += 2;
                    }
                    else
                    {
                        Advance(sql, ref i, ref line, ref col);
                    }
                }
                tokens.Add(new SqlFormatToken(SqlTokenKind.BlockComment, sql[start..i], start, i - start, startLine, startCol));
                continue;
            }

            // 5. Dialect-specific strings & quoted identifiers
            if (dialect == SqlFormatDialect.Tsql)
            {
                if ((ch is 'N' or 'n') && i + 1 < sql.Length && sql[i + 1] == '\'')
                {
                    i += 2; col += 2;
                    ScanDoubled(sql, '\'', ref i, ref line, ref col);
                    tokens.Add(new SqlFormatToken(SqlTokenKind.StringLiteral, sql[start..i], start, i - start, startLine, startCol));
                    continue;
                }
                if (ch == '\'')
                {
                    i++; col++;
                    ScanDoubled(sql, '\'', ref i, ref line, ref col);
                    tokens.Add(new SqlFormatToken(SqlTokenKind.StringLiteral, sql[start..i], start, i - start, startLine, startCol));
                    continue;
                }
                if (ch == '"')
                {
                    i++; col++;
                    ScanDoubled(sql, '"', ref i, ref line, ref col);
                    tokens.Add(new SqlFormatToken(SqlTokenKind.QuotedIdentifier, sql[start..i], start, i - start, startLine, startCol));
                    continue;
                }
                if (ch == '[')
                {
                    i++; col++;
                    ScanDoubled(sql, ']', ref i, ref line, ref col);
                    tokens.Add(new SqlFormatToken(SqlTokenKind.QuotedIdentifier, sql[start..i], start, i - start, startLine, startCol));
                    continue;
                }
                if (ch == '#')
                {
                    i++; col++;
                    if (i < sql.Length && sql[i] == '#') { i++; col++; }
                    while (i < sql.Length && IsIdentPart(sql[i], dialect)) { i++; col++; }
                    tokens.Add(new SqlFormatToken(SqlTokenKind.TempIdentifier, sql[start..i], start, i - start, startLine, startCol));
                    continue;
                }
            }
            else
            {
                var prefixLen = DetectBqStringPrefix(sql, i);
                if (prefixLen >= 0)
                {
                    var quotePos = i + prefixLen;
                    var q = sql[quotePos];
                    var triple = quotePos + 2 < sql.Length && sql[quotePos + 1] == q && sql[quotePos + 2] == q;
                    i = quotePos + (triple ? 3 : 1);
                    col += prefixLen + (triple ? 3 : 1);
                    ScanBqString(sql, q, triple, ref i, ref line, ref col);
                    tokens.Add(new SqlFormatToken(SqlTokenKind.StringLiteral, sql[start..i], start, i - start, startLine, startCol));
                    continue;
                }
                if (ch == '`')
                {
                    i++; col++;
                    while (i < sql.Length)
                    {
                        if (sql[i] == '\\' && i + 1 < sql.Length)
                        {
                            Advance(sql, ref i, ref line, ref col);
                            Advance(sql, ref i, ref line, ref col);
                            continue;
                        }
                        if (sql[i] == '`') { i++; col++; break; }
                        Advance(sql, ref i, ref line, ref col);
                    }
                    tokens.Add(new SqlFormatToken(SqlTokenKind.QuotedIdentifier, sql[start..i], start, i - start, startLine, startCol));
                    continue;
                }
            }

            // 6. Variables (`@var`) and system functions/variables (`@@ROWCOUNT` / `@@project_id`)
            if (ch == '@')
            {
                var isSys = i + 1 < sql.Length && sql[i + 1] == '@';
                i += isSys ? 2 : 1;
                col += isSys ? 2 : 1;
                while (i < sql.Length && IsIdentPart(sql[i], dialect)) { i++; col++; }
                var kind = isSys ? SqlTokenKind.SystemFunction : SqlTokenKind.Variable;
                tokens.Add(new SqlFormatToken(kind, sql[start..i], start, i - start, startLine, startCol));
                continue;
            }

            // 7. Numbers (hex `0x...`, decimals `12.34` / `.5`, scientific notation `1.5e3` / `1.5e-3` / `1E+10`)
            if (char.IsAsciiDigit(ch) || (ch == '.' && i + 1 < sql.Length && char.IsAsciiDigit(sql[i + 1])))
            {
                if (ch == '0' && i + 1 < sql.Length && sql[i + 1] is 'x' or 'X')
                {
                    i += 2; col += 2;
                    while (i < sql.Length && Uri.IsHexDigit(sql[i])) { i++; col++; }
                }
                else
                {
                    var sawDot = ch == '.';
                    if (sawDot) { i++; col++; }
                    while (i < sql.Length && char.IsAsciiDigit(sql[i])) { i++; col++; }
                    if (!sawDot && i < sql.Length && sql[i] == '.' && (i + 1 >= sql.Length || sql[i + 1] != '.'))
                    {
                        i++; col++;
                        while (i < sql.Length && char.IsAsciiDigit(sql[i])) { i++; col++; }
                    }
                    if (i < sql.Length && sql[i] is 'e' or 'E')
                    {
                        var expPos = i + 1;
                        if (expPos < sql.Length && sql[expPos] is '+' or '-') expPos++;
                        if (expPos < sql.Length && char.IsAsciiDigit(sql[expPos]))
                        {
                            col += (expPos - i);
                            i = expPos;
                            while (i < sql.Length && char.IsAsciiDigit(sql[i])) { i++; col++; }
                        }
                    }
                }
                tokens.Add(new SqlFormatToken(SqlTokenKind.Number, sql[start..i], start, i - start, startLine, startCol));
                continue;
            }

            // 8. Words (keywords / unquoted identifiers) — dialect-aware so BigQuery `#` starts a comment, never an ident char!
            if (IsIdentStart(ch))
            {
                i++; col++;
                while (i < sql.Length && IsIdentPart(sql[i], dialect)) { i++; col++; }
                tokens.Add(new SqlFormatToken(SqlTokenKind.Word, sql[start..i], start, i - start, startLine, startCol));
                continue;
            }

            // 9. Multi-character operators (including SQL Server 2025 `||=` concat-assignment)
            if (i + 2 < sql.Length && sql[i] == '|' && sql[i + 1] == '|' && sql[i + 2] == '=')
            {
                i += 3; col += 3;
                tokens.Add(new SqlFormatToken(SqlTokenKind.Operator, "||=", start, 3, startLine, startCol));
                continue;
            }
            if (i + 1 < sql.Length)
            {
                var two = sql.Substring(i, 2);
                var isMultiOp = two is "<>" or "!=" or "<=" or ">=" or "||" or "::" or "|>" or "=>"
                    or "+=" or "-=" or "*=" or "/=" or "%=" or "&=" or "|=" or "^=" or "<<" or "!<" or "!>"
                    || (two == ">>" && (dialect != SqlFormatDialect.BigQuery || genericStack.Count == 0));
                if (isMultiOp)
                {
                    i += 2; col += 2;
                    tokens.Add(new SqlFormatToken(SqlTokenKind.Operator, two, start, 2, startLine, startCol));
                    continue;
                }
            }

            // 10. Single-character punctuation vs operators
            if (ch is '(' or ')' or ',' or ';' or '.' or ':' or '{' or '}' or '[' or ']')
            {
                if (dialect == SqlFormatDialect.BigQuery)
                {
                    if (ch == ';')
                    {
                        genericStack.Clear();
                        parenDepth = 0;
                    }
                    else if (ch == '(')
                    {
                        parenDepth++;
                    }
                    else if (ch == ')')
                    {
                        if (parenDepth > 0)
                        {
                            parenDepth--;
                            while (genericStack.Count > 0 && genericStack[^1].ParenDepth > parenDepth)
                                genericStack.RemoveAt(genericStack.Count - 1);
                        }
                        else
                        {
                            genericStack.Clear();
                        }
                    }
                    else if (ch == ',')
                    {
                        while (genericStack.Count > 0 && genericStack[^1].ParenDepth == parenDepth && !genericStack[^1].AllowsComma)
                            genericStack.RemoveAt(genericStack.Count - 1);
                    }
                }
                i++; col++;
                tokens.Add(new SqlFormatToken(SqlTokenKind.Punctuation, ch.ToString(), start, 1, startLine, startCol));
                continue;
            }
            if (ch is '=' or '<' or '>' or '+' or '-' or '*' or '/' or '%' or '&' or '|' or '^' or '~' or '!' or '?')
            {
                if (dialect == SqlFormatDialect.BigQuery)
                {
                    if (ch == '<' && IsPrecededByBqGenericType(tokens, out var allowsComma))
                        genericStack.Add((parenDepth, allowsComma));
                    else if (ch == '>' && genericStack.Count > 0)
                        genericStack.RemoveAt(genericStack.Count - 1);
                }
                i++; col++;
                tokens.Add(new SqlFormatToken(SqlTokenKind.Operator, ch.ToString(), start, 1, startLine, startCol));
                continue;
            }

            i++; col++;
            tokens.Add(new SqlFormatToken(SqlTokenKind.Unknown, ch.ToString(), start, 1, startLine, startCol));
        }

        SqlFormatMetrics.AddWork(iter);
        return tokens;
    }

    private static readonly HashSet<string> BqNonTypePrevKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "SELECT", "WHERE", "AND", "OR", "NOT", "ON", "HAVING", "QUALIFY", "WHEN", "THEN", "ELSE",
        "CASE", "SET", "VALUES", "DISTINCT", "ALL", "FROM", "JOIN", "BY", "LIMIT", "OFFSET", "RETURN"
    };

    private static bool IsPrecededByBqGenericType(List<SqlFormatToken> tokens, out bool allowsComma)
    {
        allowsComma = false;
        var sawTrivia = false;
        for (var k = tokens.Count - 1; k >= 0; k--)
        {
            var kind = tokens[k].Kind;
            if (kind is SqlTokenKind.Whitespace or SqlTokenKind.Newline or SqlTokenKind.LineComment or SqlTokenKind.BlockComment)
            {
                sawTrivia = true;
                continue;
            }
            if (kind != SqlTokenKind.Word) return false;
            var t = tokens[k].Text;
            var isArrayOrRange = t.Equals("ARRAY", StringComparison.OrdinalIgnoreCase)
                || t.Equals("RANGE", StringComparison.OrdinalIgnoreCase);
            var isStruct = t.Equals("STRUCT", StringComparison.OrdinalIgnoreCase);
            var isTable = t.Equals("TABLE", StringComparison.OrdinalIgnoreCase);
            if (!isArrayOrRange && !isStruct && !isTable) return false;

            // Member access (`r.range < 5`, `t.array < 1`) is a column comparison, never a generic type!
            SqlFormatToken? prevNonTrivia = null;
            for (var p = k - 1; p >= 0; p--)
            {
                var pKind = tokens[p].Kind;
                if (pKind is SqlTokenKind.Whitespace or SqlTokenKind.Newline or SqlTokenKind.LineComment or SqlTokenKind.BlockComment)
                    continue;
                prevNonTrivia = tokens[p];
                break;
            }

            if (prevNonTrivia is { Kind: SqlTokenKind.Punctuation, Text: "." })
                return false;

            // TABLE is not reserved in GoogleSQL (`SELECT table < 5, a >> 2 FROM t` is a column comparison):
            // only open a TABLE<...> generic frame in type position (`RETURNS TABLE<...>`, or `param TABLE<...>`
            // with no whitespace before `<` and preceded by a non-clause identifier).
            if (isTable)
            {
                var isReturnsTable = prevNonTrivia is { Kind: SqlTokenKind.Word } pt
                    && pt.Text.Equals("RETURNS", StringComparison.OrdinalIgnoreCase);
                if (!isReturnsTable)
                {
                    if (sawTrivia) return false;
                    if (prevNonTrivia is not { Kind: SqlTokenKind.Word } prevWord
                        || BqNonTypePrevKeywords.Contains(prevWord.Text))
                        return false;
                }
            }

            allowsComma = isStruct || isTable;
            return true;
        }
        return false;
    }

    private static int DetectBqStringPrefix(string sql, int i)
    {
        var ch = sql[i];
        if (ch is '\'' or '"') return 0;
        if (ch is 'r' or 'R' or 'b' or 'B')
        {
            if (i + 1 < sql.Length && sql[i + 1] is '\'' or '"') return 1;
            if (i + 2 < sql.Length
                && ((ch is 'r' or 'R' && sql[i + 1] is 'b' or 'B') || (ch is 'b' or 'B' && sql[i + 1] is 'r' or 'R'))
                && sql[i + 2] is '\'' or '"')
                return 2;
        }
        return -1;
    }

    private static void ScanDoubled(string sql, char closeChar, ref int i, ref int line, ref int col)
    {
        while (i < sql.Length)
        {
            if (sql[i] == closeChar)
            {
                if (i + 1 < sql.Length && sql[i + 1] == closeChar)
                {
                    i += 2; col += 2;
                    continue;
                }
                i++; col++;
                return;
            }
            Advance(sql, ref i, ref line, ref col);
        }
    }

    private static void ScanBqString(string sql, char q, bool triple, ref int i, ref int line, ref int col)
    {
        while (i < sql.Length)
        {
            if (sql[i] == '\\' && i + 1 < sql.Length)
            {
                Advance(sql, ref i, ref line, ref col);
                Advance(sql, ref i, ref line, ref col);
                continue;
            }
            if (triple)
            {
                if (sql[i] == q && i + 2 < sql.Length && sql[i + 1] == q && sql[i + 2] == q)
                {
                    i += 3; col += 3;
                    return;
                }
            }
            else if (sql[i] == q)
            {
                i++; col++;
                return;
            }
            Advance(sql, ref i, ref line, ref col);
        }
    }

    private static void Advance(string sql, ref int i, ref int line, ref int col)
    {
        if (sql[i] == '\r')
        {
            i++;
            if (i < sql.Length && sql[i] == '\n') i++;
            line++;
            col = 1;
        }
        else if (sql[i] == '\n')
        {
            i++;
            line++;
            col = 1;
        }
        else
        {
            i++;
            col++;
        }
    }

    private static bool IsIdentStart(char c) => char.IsLetter(c) || c == '_';

    private static bool IsIdentPart(char c, SqlFormatDialect dialect) => dialect == SqlFormatDialect.Tsql
        ? (char.IsLetterOrDigit(c) || c is '_' or '$' or '#')
        : (char.IsLetterOrDigit(c) || c == '_');
}

/// <summary>
/// Multi-class formatter verifier enforcing byte-for-byte identity when all classes are OFF,
/// strict token-stream &amp; declared-edit matching per enabled style class, Layout-OFF trivia
/// preservation, verbatim protected spans, and 2nd-pass idempotence.
/// </summary>
internal static class SqlFormatVerifier
{
    private static readonly FormatSqlClassCounts ZeroCounts = new(0, 0, 0, 0);
    private const int ResyncLookahead = 64;
    private const int CancelCheckMask = 255;

    public static SqlVerificationResult Verify(
        string originalSql,
        string formattedSql,
        SqlFormatDialect dialect,
        FormatEnabledClasses classes,
        IReadOnlyList<string>? protectedSpans = null,
        IReadOnlyList<DeclaredTokenEdit>? declaredEdits = null,
        Func<string, SecondPassOutcome>? formatAgain = null,
        CancellationToken cancellationToken = default,
        bool verifySentinelProtectedSpans = false)
    {
        cancellationToken.ThrowIfCancellationRequested();

        // 1. All classes OFF -> exact byte-for-byte identity
        if (classes.AllOff)
        {
            if (!string.Equals(originalSql, formattedSql, StringComparison.Ordinal))
            {
                return new SqlVerificationResult(false, true, "All formatting style classes are disabled, but output differed from input.", ZeroCounts);
            }
            return new SqlVerificationResult(true, true, null, ZeroCounts);
        }

        var edits = declaredEdits ?? [];

        // Fast path: exact byte-for-byte identity with no declared edits satisfies every invariant and protected span.
        if (edits.Count == 0 && string.Equals(originalSql, formattedSql, StringComparison.Ordinal))
        {
            return FinishWithIdempotence(formattedSql, ZeroCounts, formatAgain, cancellationToken);
        }

        // 2. Protected spans (`-- fmt: off`, `-- fmt: skip`, Varia `#Name`/`#Dialect`, `#standardSQL`/`#legacySQL`, SQLCMD/Jinja/Dataform) must survive verbatim (and no new ones may be introduced).
        if (verifySentinelProtectedSpans)
        {
            var origProtected = protectedSpans ?? SqlFormatSentinels.Mask(originalSql, dialect, cancellationToken).ProtectedSpans;
            var fmtProtected = SqlFormatSentinels.Mask(formattedSql, dialect, cancellationToken).ProtectedSpans;
            if (!VerifyProtectedMultiset(origProtected, fmtProtected, cancellationToken))
            {
                return new SqlVerificationResult(false, true, "A protected verbatim span (fmt: off, fmt: skip, dialect prefix, template, or Varia magic comment) was modified, added, or lost.", ZeroCounts);
            }
        }
        else if (protectedSpans is { Count: > 0 })
        {
            if (!VerifyExplicitProtectedSpans(originalSql, formattedSql, protectedSpans, cancellationToken))
            {
                return new SqlVerificationResult(false, true, "A protected verbatim span (fmt: off, fmt: skip, or Varia magic comment) was modified or lost.", ZeroCounts);
            }
        }

        var origTokens = SqlFormatLexer.Tokenize(originalSql, dialect, cancellationToken);
        var fmtTokens = SqlFormatLexer.Tokenize(formattedSql, dialect, cancellationToken);

        // Validate declared edit classes against enabled classes
        var declaredNormalize = 0;
        var declaredRewrite = 0;
        foreach (var edit in edits)
        {
            if (edit.ChangeClass == "rewrite")
            {
                if (!classes.Rewrite)
                    return new SqlVerificationResult(false, true, "Rewrite class is disabled, but rewrite token edits were emitted.", ZeroCounts);
                declaredRewrite++;
            }
            else if (edit.ChangeClass == "normalize")
            {
                if (!classes.Normalize)
                    return new SqlVerificationResult(false, true, "Normalize class is disabled, but normalize token edits were emitted.", ZeroCounts);
                declaredNormalize++;
            }
        }

        // 3. Casing-only (Layout OFF, Casing ON, Normalize OFF, Rewrite OFF)
        if (!classes.Layout && classes.Casing && !classes.Normalize && !classes.Rewrite)
        {
            if (origTokens.Count != fmtTokens.Count)
            {
                return new SqlVerificationResult(false, true, "Casing-only mode changed token count or layout.", ZeroCounts);
            }
            var casingChanges = 0;
            for (var i = 0; i < origTokens.Count; i++)
            {
                if ((i & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
                var a = origTokens[i];
                var b = fmtTokens[i];
                if (a.Kind != b.Kind)
                {
                    return new SqlVerificationResult(false, true, $"Casing-only mode changed token kind from {a.Kind} to {b.Kind}.", ZeroCounts);
                }
                if (string.Equals(a.Text, b.Text, StringComparison.Ordinal)) continue;

                if (IsCaseable(a.Kind) && string.Equals(a.Text, b.Text, StringComparison.OrdinalIgnoreCase))
                {
                    casingChanges++;
                }
                else
                {
                    return new SqlVerificationResult(false, true, $"Casing-only mode modified non-casing token ({a.Kind}).", ZeroCounts);
                }
            }
            return FinishWithIdempotence(formattedSql, new FormatSqlClassCounts(0, casingChanges, 0, 0), formatAgain, cancellationToken);
        }

        // 4. Layout-only or Layout + Casing (Normalize OFF, Rewrite OFF)
        if (!classes.Normalize && !classes.Rewrite)
        {
            var origSig = origTokens.Where(t => !t.IsTrivia).ToList();
            var fmtSig = fmtTokens.Where(t => !t.IsTrivia).ToList();
            if (!TokensMatchLayoutOnly(origSig, fmtSig, allowCaseDiff: classes.Casing, out var mismatchReason))
            {
                return new SqlVerificationResult(false, true, mismatchReason, ZeroCounts);
            }
            var casingChanges = classes.Casing ? CountCasingChanges(origSig, fmtSig) : 0;
            var layoutChanges = CountLayoutDelta(origTokens, fmtTokens);
            if (!classes.Layout && layoutChanges > 0)
            {
                return new SqlVerificationResult(false, true, "Layout class is disabled, but whitespace/line breaks changed.", ZeroCounts);
            }
            return FinishWithIdempotence(formattedSql, new FormatSqlClassCounts(classes.Layout ? layoutChanges : 0, casingChanges, 0, 0), formatAgain, cancellationToken);
        }

        // 5. Normalize and/or Rewrite enabled:
        //    5a. Partition declared edits into comment edits vs code edits and extract ordered per-edit diff hunks.
        var commentEdits = new List<DeclaredTokenEdit>();
        var declaredSubHunks = new List<DeclaredSubHunk>(edits.Count);
        var nextGroupId = 0;
        var hasDeclaredStringEdit = false;
        var structuralInsertDeleteCount = 0;
        var editsContainNewline = false;
        Dictionary<string, (List<SqlFormatToken> Parts, List<SqlFormatToken> CodeParts, bool AllComments, bool HasString)>? editTokenCache =
            edits.Count > 16 ? new Dictionary<string, (List<SqlFormatToken>, List<SqlFormatToken>, bool, bool)>(Math.Min(edits.Count, 256), StringComparer.Ordinal) : null;
        var emptyTokenList = new List<SqlFormatToken>(0);

        (List<SqlFormatToken> Parts, List<SqlFormatToken> CodeParts, bool AllComments, bool HasString) TokenizeEditFragment(string? text)
        {
            if (string.IsNullOrEmpty(text)) return (emptyTokenList, emptyTokenList, false, false);
            if (editTokenCache is not null && editTokenCache.TryGetValue(text, out var cached))
                return cached;

            var raw = SqlFormatLexer.Tokenize(text, dialect, cancellationToken);
            var parts = new List<SqlFormatToken>(raw.Count);
            var codeParts = new List<SqlFormatToken>(raw.Count);
            var allComments = true;
            var hasString = false;
            for (var tIdx = 0; tIdx < raw.Count; tIdx++)
            {
                var tok = raw[tIdx];
                if (tok.IsTrivia) continue;
                parts.Add(tok);
                if (!tok.IsComment)
                {
                    allComments = false;
                    codeParts.Add(tok);
                    if (tok.Kind == SqlTokenKind.StringLiteral) hasString = true;
                }
            }
            var entry = (parts, codeParts, parts.Count > 0 && allComments, hasString);
            if (editTokenCache is not null && editTokenCache.Count < 4096)
                editTokenCache[text] = entry;
            return entry;
        }

        for (var eIdx = 0; eIdx < edits.Count; eIdx++)
        {
            if ((eIdx & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
            var edit = edits[eIdx];
            var (origParts, origCodeParts, origAllComments, origHasString) = TokenizeEditFragment(edit.OriginalText);
            var (newParts, newCodeParts, newAllComments, newHasString) = TokenizeEditFragment(edit.NewText);

            if ((edit.OriginalText?.Contains('\n') ?? false) || (edit.NewText?.Contains('\n') ?? false))
                editsContainNewline = true;

            var isCommentEdit = origAllComments || newAllComments;

            if (isCommentEdit)
            {
                commentEdits.Add(edit);
                if (origParts.Count != newParts.Count) structuralInsertDeleteCount++;
            }
            else
            {
                if (origCodeParts.Count == 0 && newCodeParts.Count == 0)
                    continue;

                if (origCodeParts.Count == 0)
                {
                    if (newHasString) hasDeclaredStringEdit = true;
                    declaredSubHunks.Add(new DeclaredSubHunk(nextGroupId++, 0, 0, [], newCodeParts));
                }
                else if (newCodeParts.Count == 0)
                {
                    if (origHasString) hasDeclaredStringEdit = true;
                    declaredSubHunks.Add(new DeclaredSubHunk(nextGroupId++, 0, 0, origCodeParts, []));
                }
                else if (origCodeParts.Count == 1 && newCodeParts.Count == 1)
                {
                    if (!SingleTokenMatches(origCodeParts[0], newCodeParts[0], classes.Casing))
                    {
                        if (origHasString || newHasString) hasDeclaredStringEdit = true;
                        declaredSubHunks.Add(new DeclaredSubHunk(nextGroupId++, 0, 1, origCodeParts, newCodeParts));
                    }
                }
                else
                {
                    var (_, editHunks) = DiffCodeTokensToHunks(origCodeParts, newCodeParts, classes.Casing, cancellationToken);
                    if (editHunks.Count > 0)
                    {
                        var groupId = nextGroupId++;
                        var maxOrigGap = origCodeParts.Count;
                        for (var h = 0; h < editHunks.Count; h++)
                        {
                            var hunk = editHunks[h];
                            if (hunk.Removed.Any(t => t.Kind == SqlTokenKind.StringLiteral)
                                || hunk.Inserted.Any(t => t.Kind == SqlTokenKind.StringLiteral))
                            {
                                hasDeclaredStringEdit = true;
                            }
                            declaredSubHunks.Add(new DeclaredSubHunk(groupId, h, maxOrigGap, hunk.Removed, hunk.Inserted));
                        }
                    }
                }
                if (origCodeParts.Count != newCodeParts.Count) structuralInsertDeleteCount++;
            }
        }

        //    5b. Strict Layout-OFF trivia discipline:
        //        - If all declared edits are 1-to-1 same-token replacements, EVERY whitespace & newline token must stay byte-for-byte identical.
        //        - Even if edits inserted/deleted tokens, forbid arbitrary newline drift or trivia changes beyond the edited sites.
        if (!classes.Layout)
        {
            var origTriv = origTokens.Where(t => t.IsTrivia).Select(t => t.Text).ToList();
            var fmtTriv = fmtTokens.Where(t => t.IsTrivia).Select(t => t.Text).ToList();
            if (structuralInsertDeleteCount == 0)
            {
                if (origTriv.Count != fmtTriv.Count || !origTriv.SequenceEqual(fmtTriv, StringComparer.Ordinal))
                {
                    return new SqlVerificationResult(false, true, "Layout class is disabled, but whitespace or line breaks were modified.", ZeroCounts);
                }
            }
            else
            {
                if (!editsContainNewline)
                {
                    var origEols = origTokens.Count(t => t.Kind == SqlTokenKind.Newline);
                    var fmtEols = fmtTokens.Count(t => t.Kind == SqlTokenKind.Newline);
                    if (origEols != fmtEols)
                        return new SqlVerificationResult(false, true, "Layout class is disabled, but line breaks were added or removed.", ZeroCounts);
                }
                var trivDiff = CountTriviaMultisetDiff(origTriv, fmtTriv);
                if (trivDiff > structuralInsertDeleteCount * 2)
                {
                    return new SqlVerificationResult(false, true, "Layout class is disabled, but whitespace changed outside declared token insertions/deletions.", ZeroCounts);
                }
            }
        }

        //    5c-5e. Single-pass partition of origTokens and fmtTokens into comments, string literals, and code tokens.
        var origComments = new List<string>();
        var fmtComments = new List<string>();
        var origStrings = new List<string>();
        var fmtStrings = new List<string>();
        var origCode = new List<SqlFormatToken>(origTokens.Count);
        var fmtCode = new List<SqlFormatToken>(fmtTokens.Count);

        for (var k = 0; k < origTokens.Count; k++)
        {
            if ((k & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
            var tok = origTokens[k];
            if (tok.IsTrivia) continue;
            if (tok.IsComment) { origComments.Add(CommentKey(tok.Text)); continue; }
            if (!hasDeclaredStringEdit && tok.Kind == SqlTokenKind.StringLiteral) origStrings.Add(tok.Text);
            origCode.Add(tok);
        }
        for (var k = 0; k < fmtTokens.Count; k++)
        {
            if ((k & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
            var tok = fmtTokens[k];
            if (tok.IsTrivia) continue;
            if (tok.IsComment) { fmtComments.Add(CommentKey(tok.Text)); continue; }
            if (!hasDeclaredStringEdit && tok.Kind == SqlTokenKind.StringLiteral) fmtStrings.Add(tok.Text);
            fmtCode.Add(tok);
        }

        //    5c. Verify comment tokens against exact declared comment edits (handles comment movement cleanly!).
        if (!VerifyCommentsWithDeclaredEdits(origComments, fmtComments, commentEdits, out var commentError))
        {
            return new SqlVerificationResult(false, true, commentError, ZeroCounts);
        }

        //    5d. Protect string literals unless explicitly declared in code edits.
        if (!hasDeclaredStringEdit && !origStrings.SequenceEqual(fmtStrings, StringComparer.Ordinal))
        {
            return new SqlVerificationResult(false, true, "Formatting unexpectedly modified a string literal.", ZeroCounts);
        }

        //    5e. Anchor-resyncing diff over code tokens (`!IsTrivia && !IsComment`) matched against ordered contiguous
        //        declared diff hunks (preserving token order, hunk adjacency, and multi-hunk group locality).
        var (casingCount, actualHunks) = DiffCodeTokensToHunks(origCode, fmtCode, classes.Casing, cancellationToken);

        if (!HunksMatchDeclaredEdits(origCode, fmtCode, actualHunks, declaredSubHunks, nextGroupId, classes.Casing, cancellationToken))
        {
            var actualRemCount = actualHunks.Sum(h => h.Removed.Count);
            var actualInsCount = actualHunks.Sum(h => h.Inserted.Count);
            var expectedRemCount = declaredSubHunks.Sum(h => h.Removed.Count);
            var expectedInsCount = declaredSubHunks.Sum(h => h.Inserted.Count);
            return new SqlVerificationResult(
                false,
                true,
                $"Formatting produced undeclared token changes (removed: {actualRemCount} vs declared {expectedRemCount}; inserted: {actualInsCount} vs declared {expectedInsCount}).",
                ZeroCounts);
        }

        var layoutCount = classes.Layout ? CountLayoutDelta(origTokens, fmtTokens) : 0;
        var counts = new FormatSqlClassCounts(layoutCount, classes.Casing ? casingCount : 0, declaredNormalize, declaredRewrite);
        return FinishWithIdempotence(formattedSql, counts, formatAgain, cancellationToken);
    }

    private static SqlVerificationResult FinishWithIdempotence(
        string formattedSql,
        FormatSqlClassCounts counts,
        Func<string, SecondPassOutcome>? formatAgain,
        CancellationToken cancellationToken)
    {
        if (formatAgain is not null)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var second = formatAgain(formattedSql);
            if (second.IntroducedParseErrors)
            {
                return new SqlVerificationResult(false, false, "Formatting output does not parse.", counts);
            }
            if (second.Aborted || !string.Equals(formattedSql, second.Text, StringComparison.Ordinal))
            {
                return new SqlVerificationResult(false, false, "Formatting output failed 2nd-pass idempotence check.", counts);
            }
        }
        return new SqlVerificationResult(true, true, null, counts);
    }

    /// <summary>
    /// A comment as the verifier compares it: a line comment runs to the end of its line, so the spaces and tabs that end
    /// it are line-end whitespace that <c>trimTrailingWhitespace</c> removes, not part of what it says. Block comments end
    /// in <c>*/</c> or <c>#}</c>, so trimming leaves them as they are.
    /// </summary>
    private static string CommentKey(string text) => text.TrimEnd(' ', '\t');

    private static bool VerifyCommentsWithDeclaredEdits(
        List<string> origComments,
        List<string> fmtComments,
        List<DeclaredTokenEdit> commentEdits,
        out string? error)
    {
        error = null;
        var expected = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var c in origComments)
            expected[c] = expected.TryGetValue(c, out var n) ? n + 1 : 1;

        foreach (var edit in commentEdits)
        {
            if (!string.IsNullOrEmpty(edit.OriginalText))
            {
                var originalKey = CommentKey(edit.OriginalText);
                if (!expected.TryGetValue(originalKey, out var n) || n <= 0)
                {
                    error = "Declared comment edit referenced a comment not present in source SQL.";
                    return false;
                }
                if (n == 1) expected.Remove(originalKey);
                else expected[originalKey] = n - 1;
            }
            if (!string.IsNullOrEmpty(edit.NewText))
            {
                var newKey = CommentKey(edit.NewText);
                expected[newKey] = expected.TryGetValue(newKey, out var n) ? n + 1 : 1;
            }
        }

        var actual = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var c in fmtComments)
            actual[c] = actual.TryGetValue(c, out var n) ? n + 1 : 1;

        if (expected.Count != actual.Count)
        {
            error = "Formatting unexpectedly modified, added, or dropped a comment.";
            return false;
        }
        foreach (var (key, count) in expected)
        {
            if (!actual.TryGetValue(key, out var actualCount) || actualCount != count)
            {
                error = "Formatting unexpectedly modified or dropped a comment.";
                return false;
            }
        }
        return true;
    }

    private sealed record CodeDiffHunk(
        int OrigStart,
        int FmtStart,
        List<SqlFormatToken> Removed,
        List<SqlFormatToken> Inserted);

    private sealed record DeclaredSubHunk(
        int GroupId,
        int OrderInGroup,
        int MaxOrigGap,
        List<SqlFormatToken> Removed,
        List<SqlFormatToken> Inserted);

    /// <summary>
    /// Exact local-window DP LCS diff over code tokens returning contiguous diff hunks (broken whenever
    /// an unchanged anchor token synchronizes <paramref name="orig"/> and <paramref name="fmt"/>).
    /// </summary>
    private static (int CasingChanges, List<CodeDiffHunk> Hunks) DiffCodeTokensToHunks(
        List<SqlFormatToken> orig,
        List<SqlFormatToken> fmt,
        bool allowCaseDiff,
        CancellationToken cancellationToken)
    {
        var casing = 0;
        var hunks = new List<CodeDiffHunk>();
        CodeDiffHunk? openHunk = null;
        var i = 0;
        var j = 0;
        var origEnd = orig.Count;
        var fmtEnd = fmt.Count;
        var iter = 0;
        int[,]? dp = null;
        Dictionary<(SqlTokenKind Kind, string Key), List<int>>? origPositions = null;
        Dictionary<(SqlTokenKind Kind, string Key), List<int>>? fmtPositions = null;

        void AddRemoved(int origIdx, int fmtIdx)
        {
            if (openHunk is null)
            {
                openHunk = new CodeDiffHunk(origIdx, fmtIdx, [], []);
                hunks.Add(openHunk);
            }
            openHunk.Removed.Add(orig[origIdx]);
        }

        void AddInserted(int origIdx, int fmtIdx)
        {
            if (openHunk is null)
            {
                openHunk = new CodeDiffHunk(origIdx, fmtIdx, [], []);
                hunks.Add(openHunk);
            }
            openHunk.Inserted.Add(fmt[fmtIdx]);
        }

        // O(N) common-prefix and common-suffix stripping resolves single-site large deletions/insertions
        // (e.g. 40..5,000 stacked WHERE anchors even when trailing expressions contain `AND` or `=`) directly!
        while (i < origEnd && j < fmtEnd && SingleTokenMatches(orig[i], fmt[j], allowCaseDiff))
        {
            if ((++iter & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
            if (!string.Equals(orig[i].Text, fmt[j].Text, StringComparison.Ordinal)) casing++;
            i++;
            j++;
        }

        // Strip a single trailing inserted or removed `;` (e.g. semicolons=always / finalOptional) before common-suffix
        // stripping ONLY when the immediately preceding token matches the other side's tail (so removing `END` after
        // an existing `;` like `BEGIN SET @x = 1; END` -> `SET @x = 1;` does not misclassify the existing `;` as inserted).
        var trailingSemiInsertedIdx = -1;
        var trailingSemiRemovedIdx = -1;
        if (fmtEnd - 1 > j && origEnd > i
            && fmt[fmtEnd - 1] is { Kind: SqlTokenKind.Punctuation, Text: ";" }
            && orig[origEnd - 1] is not { Kind: SqlTokenKind.Punctuation, Text: ";" }
            && SingleTokenMatches(orig[origEnd - 1], fmt[fmtEnd - 2], allowCaseDiff))
        {
            trailingSemiInsertedIdx = --fmtEnd;
        }
        else if (origEnd - 1 > i && fmtEnd > j
            && orig[origEnd - 1] is { Kind: SqlTokenKind.Punctuation, Text: ";" }
            && fmt[fmtEnd - 1] is not { Kind: SqlTokenKind.Punctuation, Text: ";" }
            && SingleTokenMatches(orig[origEnd - 2], fmt[fmtEnd - 1], allowCaseDiff))
        {
            trailingSemiRemovedIdx = --origEnd;
        }

        var suffixMatched = 0;
        while (origEnd > i && fmtEnd > j && SingleTokenMatches(orig[origEnd - 1], fmt[fmtEnd - 1], allowCaseDiff))
        {
            if ((++iter & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
            if (!string.Equals(orig[origEnd - 1].Text, fmt[fmtEnd - 1].Text, StringComparison.Ordinal)) casing++;
            origEnd--;
            fmtEnd--;
            suffixMatched++;
        }

        while (i < origEnd && j < fmtEnd)
        {
            if ((++iter & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();

            if (SingleTokenMatches(orig[i], fmt[j], allowCaseDiff))
            {
                if (!string.Equals(orig[i].Text, fmt[j].Text, StringComparison.Ordinal)) casing++;
                openHunk = null;
                i++;
                j++;
                continue;
            }

            // O(1) resync probes for common 1-2 token insertions/deletions and 1-to-1 / 3-to-1 replacements
            // (e.g. `;`, `,`, `AS`, `WITH`, `o`, `o.`, `!=` -> `<>`, `'a'` -> `"a"`, `Orders` -> `o`, `dbo.Orders` -> `o`)
            // requiring a 2-token contiguous sync (or exact slice end) so we never run the 64x64 LCS DP window on routine edits.
            if (StrongSyncAt(orig, origEnd, fmt, fmtEnd, i, j + 1, allowCaseDiff))
            {
                AddInserted(i, j);
                j++;
                continue;
            }
            if (j + 2 <= fmtEnd && StrongSyncAt(orig, origEnd, fmt, fmtEnd, i, j + 2, allowCaseDiff))
            {
                AddInserted(i, j);
                AddInserted(i, j + 1);
                j += 2;
                continue;
            }
            if (StrongSyncAt(orig, origEnd, fmt, fmtEnd, i + 1, j, allowCaseDiff))
            {
                AddRemoved(i, j);
                i++;
                continue;
            }
            if (IsSingleTokenReplacementPair(orig[i], fmt[j]) && StrongSyncAt(orig, origEnd, fmt, fmtEnd, i + 1, j + 1, allowCaseDiff))
            {
                AddRemoved(i, j);
                AddInserted(i, j);
                i++;
                j++;
                continue;
            }
            if (i + 2 <= origEnd && StrongSyncAt(orig, origEnd, fmt, fmtEnd, i + 2, j, allowCaseDiff))
            {
                AddRemoved(i, j);
                AddRemoved(i + 1, j);
                i += 2;
                continue;
            }
            if (i + 3 <= origEnd
                && IsThreeToOneQualifiedReplacement(orig, i, fmt[j])
                && StrongSyncAt(orig, origEnd, fmt, fmtEnd, i + 3, j + 1, allowCaseDiff))
            {
                AddRemoved(i, j);
                AddRemoved(i + 1, j);
                AddRemoved(i + 2, j);
                AddInserted(i + 3, j);
                i += 3;
                j++;
                continue;
            }

            // Compute exact LCS over bounded lookahead window [i..i+m) x [j..j+n) using a single reused DP buffer.
            var m = Math.Min(ResyncLookahead, origEnd - i);
            var n = Math.Min(ResyncLookahead, fmtEnd - j);
            dp ??= new int[ResyncLookahead + 1, ResyncLookahead + 1];
            for (var b = 0; b <= n; b++) dp[m, b] = 0;
            for (var a = 0; a < m; a++) dp[a, n] = 0;

            for (var a = m - 1; a >= 0; a--)
            {
                for (var b = n - 1; b >= 0; b--)
                {
                    if (SingleTokenMatches(orig[i + a], fmt[j + b], allowCaseDiff))
                        dp[a, b] = 1 + dp[a + 1, b + 1];
                    else
                        dp[a, b] = Math.Max(dp[a + 1, b], dp[a, b + 1]);
                }
            }

            var largeSkewWeakMatch = Math.Abs((origEnd - i) - (fmtEnd - j)) > ResyncLookahead / 2
                && dp[0, 0] < Math.Max(2, Math.Min(m, n) / 4);

            if (dp[0, 0] == 0 || largeSkewWeakMatch)
            {
                // Large contiguous deletion or insertion (> ResyncLookahead tokens, e.g. stripping 40..5000 stacked
                // WHERE anchors even when a trailing `AND`/`=` accidentally matches once inside the 64-token window):
                // lazily index token positions once in O(N) and find the nearest resync anchor in O(log N)!
                if (i + m < origEnd || j + n < fmtEnd)
                {
                    origPositions ??= BuildTokenPositionIndex(orig, allowCaseDiff, cancellationToken);
                    fmtPositions ??= BuildTokenPositionIndex(fmt, allowCaseDiff, cancellationToken);

                    var requirePairMatch = dp[0, 0] > 0;
                    var bestCost = int.MaxValue;
                    var bestK = -1;
                    var bestL = -1;

                    if (i + m < origEnd)
                    {
                        for (var b = 0; b < n; b++)
                        {
                            var k = FindNextAnchorPosition(origPositions, orig, origEnd, fmt, fmtEnd, j + b, i + m, allowCaseDiff, requirePairMatch);
                            if (k >= 0)
                            {
                                var cost = (k - i) + b;
                                if (cost < bestCost)
                                {
                                    bestCost = cost;
                                    bestK = k;
                                    bestL = j + b;
                                }
                            }
                        }
                    }

                    if (j + n < fmtEnd)
                    {
                        for (var a = 0; a < m; a++)
                        {
                            var l = FindNextAnchorPosition(fmtPositions, fmt, fmtEnd, orig, origEnd, i + a, j + n, allowCaseDiff, requirePairMatch);
                            if (l >= 0)
                            {
                                var cost = a + (l - j);
                                if (cost < bestCost)
                                {
                                    bestCost = cost;
                                    bestK = i + a;
                                    bestL = l;
                                }
                            }
                        }
                    }

                    if (bestK >= 0 && bestL >= 0)
                    {
                        while (i < bestK)
                        {
                            if ((++iter & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
                            AddRemoved(i++, j);
                        }
                        while (j < bestL)
                        {
                            if ((++iter & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
                            AddInserted(i, j++);
                        }
                        continue;
                    }
                }

                if (dp[0, 0] == 0)
                {
                    // No common token inside the window or further ahead: skip the whole window instead of one token per DP.
                    for (var a = 0; a < m; a++) AddRemoved(i + a, j);
                    for (var b = 0; b < n; b++) AddInserted(i + m, j + b);
                    i += m;
                    j += n;
                    continue;
                }
            }

            // Follow optimal LCS traceback until we hit the first matching anchor token (and consume it).
            // Prefer the diagonal on ties so periodic token streams longer than `ResyncLookahead` never
            // falsely skip real matches; only defer a 1-token match when immediately followed by another
            // mismatch AND skipping keeps the optimal LCS while reaching a >=2-token contiguous sync
            // (e.g. `dbo.Orders.Id` -> `o.Id` skips the first `.` to sync on `. Id`).
            var pa = 0;
            var pb = 0;
            while (pa < m && pb < n)
            {
                if (SingleTokenMatches(orig[i + pa], fmt[j + pb], allowCaseDiff))
                {
                    var nextAlsoMatches = pa + 1 < m && pb + 1 < n
                        && SingleTokenMatches(orig[i + pa + 1], fmt[j + pb + 1], allowCaseDiff);
                    if (!nextAlsoMatches)
                    {
                        if (dp[pa + 1, pb] == dp[pa, pb]
                            && DeferredPathReachesStrongSync(orig, fmt, i, j, pa + 1, pb, m, n, dp, allowCaseDiff))
                        {
                            AddRemoved(i + pa, j + pb);
                            pa++;
                            continue;
                        }
                        if (dp[pa, pb + 1] == dp[pa, pb]
                            && DeferredPathReachesStrongSync(orig, fmt, i, j, pa, pb + 1, m, n, dp, allowCaseDiff))
                        {
                            AddInserted(i + pa, j + pb);
                            pb++;
                            continue;
                        }
                    }
                    if (!string.Equals(orig[i + pa].Text, fmt[j + pb].Text, StringComparison.Ordinal)) casing++;
                    openHunk = null;
                    pa++;
                    pb++;
                    break;
                }
                if (dp[pa, pb + 1] >= dp[pa + 1, pb])
                {
                    AddInserted(i + pa, j + pb);
                    pb++;
                }
                else
                {
                    AddRemoved(i + pa, j + pb);
                    pa++;
                }
            }
            i += pa;
            j += pb;
        }

        SqlFormatMetrics.AddWork(iter);
        while (i < origEnd) AddRemoved(i++, j);
        while (j < fmtEnd) AddInserted(i, j++);
        if (suffixMatched > 0) openHunk = null;
        if (trailingSemiInsertedIdx >= 0) AddInserted(orig.Count, trailingSemiInsertedIdx);
        else if (trailingSemiRemovedIdx >= 0) AddRemoved(trailingSemiRemovedIdx, fmt.Count);
        return (casing, hunks);
    }

    private static Dictionary<(SqlTokenKind Kind, string Key), List<int>> BuildTokenPositionIndex(
        List<SqlFormatToken> tokens,
        bool allowCaseDiff,
        CancellationToken cancellationToken)
    {
        var map = new Dictionary<(SqlTokenKind Kind, string Key), List<int>>(Math.Min(tokens.Count, 4096));
        for (var idx = 0; idx < tokens.Count; idx++)
        {
            if ((idx & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
            var tok = tokens[idx];
            var key = (tok.Kind, allowCaseDiff && IsCaseable(tok.Kind) ? tok.Text.ToUpperInvariant() : tok.Text);
            if (!map.TryGetValue(key, out var list))
            {
                list = new List<int>(2);
                map[key] = list;
            }
            list.Add(idx);
        }
        return map;
    }

    private static int FindNextAnchorPosition(
        Dictionary<(SqlTokenKind Kind, string Key), List<int>> targetIndex,
        List<SqlFormatToken> target,
        int targetEnd,
        List<SqlFormatToken> probe,
        int probeEnd,
        int probeIdx,
        int minTargetPos,
        bool allowCaseDiff,
        bool requirePairMatch)
    {
        var tok = probe[probeIdx];
        var key = (tok.Kind, allowCaseDiff && IsCaseable(tok.Kind) ? tok.Text.ToUpperInvariant() : tok.Text);
        if (!targetIndex.TryGetValue(key, out var positions)) return -1;
        var posIdx = positions.BinarySearch(minTargetPos);
        if (posIdx < 0) posIdx = ~posIdx;
        if (!requirePairMatch || probeIdx + 1 >= probeEnd)
            return posIdx < positions.Count && positions[posIdx] < targetEnd ? positions[posIdx] : -1;

        var nextProbe = probe[probeIdx + 1];
        // Check a bounded number of candidate occurrences for a 2-token match so O(1) lookup stays strictly linear overall
        var limit = Math.Min(positions.Count, posIdx + 8);
        for (var p = posIdx; p < limit; p++)
        {
            var candidate = positions[p];
            if (candidate >= targetEnd) break;
            if (candidate + 1 < targetEnd && SingleTokenMatches(target[candidate + 1], nextProbe, allowCaseDiff))
                return candidate;
        }
        return -1;
    }

    private static bool IsIdentToken(SqlFormatToken tok) =>
        tok.Kind is SqlTokenKind.Word or SqlTokenKind.QuotedIdentifier;

    private static bool IsSingleTokenReplacementPair(SqlFormatToken a, SqlFormatToken b) =>
        (a.Kind == SqlTokenKind.Operator && b.Kind == SqlTokenKind.Operator)
        || (a.Kind == SqlTokenKind.StringLiteral && b.Kind == SqlTokenKind.StringLiteral)
        || (IsIdentToken(a) && IsIdentToken(b));

    private static bool IsThreeToOneQualifiedReplacement(List<SqlFormatToken> orig, int i, SqlFormatToken fmtTok) =>
        orig[i + 1].Kind == SqlTokenKind.Punctuation
        && orig[i + 1].Text == "."
        && IsIdentToken(orig[i])
        && IsIdentToken(orig[i + 2])
        && IsIdentToken(fmtTok);

    private static bool StrongSyncAt(
        List<SqlFormatToken> orig,
        int origEnd,
        List<SqlFormatToken> fmt,
        int fmtEnd,
        int oi,
        int fj,
        bool allowCaseDiff)
    {
        if (oi > origEnd || fj > fmtEnd) return false;
        if (oi == origEnd && fj == fmtEnd) return true;
        if (oi == origEnd || fj == fmtEnd) return false;
        if (!SingleTokenMatches(orig[oi], fmt[fj], allowCaseDiff)) return false;
        if (oi + 1 == origEnd && fj + 1 == fmtEnd) return true;
        return oi + 1 < origEnd && fj + 1 < fmtEnd
            && SingleTokenMatches(orig[oi + 1], fmt[fj + 1], allowCaseDiff);
    }

    private static bool DeferredPathReachesStrongSync(
        List<SqlFormatToken> orig,
        List<SqlFormatToken> fmt,
        int i,
        int j,
        int qa,
        int qb,
        int m,
        int n,
        int[,] dp,
        bool allowCaseDiff)
    {
        const int maxProbeSteps = 8;
        var steps = 0;
        while (qa < m && qb < n && steps < maxProbeSteps)
        {
            if (SingleTokenMatches(orig[i + qa], fmt[j + qb], allowCaseDiff))
            {
                if (qa + 1 < m && qb + 1 < n && SingleTokenMatches(orig[i + qa + 1], fmt[j + qb + 1], allowCaseDiff))
                    return true;
                if (dp[qa + 1, qb] == dp[qa, qb]) { qa++; steps++; continue; }
                if (dp[qa, qb + 1] == dp[qa, qb]) { qb++; steps++; continue; }
                return false;
            }
            if (dp[qa, qb + 1] >= dp[qa + 1, qb]) qb++;
            else qa++;
            steps++;
        }
        return false;
    }

    private static (bool IsRemoved, SqlTokenKind Kind, string Key) SubHunkBucketKey(DeclaredSubHunk sub, bool allowCaseDiff)
    {
        if (sub.Removed.Count > 0)
        {
            var t = sub.Removed[0];
            return (true, t.Kind, allowCaseDiff && IsCaseable(t.Kind) ? t.Text.ToUpperInvariant() : t.Text);
        }
        var ins = sub.Inserted[0];
        return (false, ins.Kind, allowCaseDiff && IsCaseable(ins.Kind) ? ins.Text.ToUpperInvariant() : ins.Text);
    }

    private static bool TokenSliceMatches(
        List<SqlFormatToken> actual,
        int offset,
        List<SqlFormatToken> expected,
        bool allowCaseDiff) =>
        TokenRangeMatches(actual, offset, expected, 0, expected.Count, allowCaseDiff);

    private static bool TokenRangeMatches(
        List<SqlFormatToken> actual,
        int actualOffset,
        List<SqlFormatToken> expected,
        int expectedOffset,
        int length,
        bool allowCaseDiff)
    {
        if (actualOffset < 0 || actualOffset + length > actual.Count) return false;
        if (expectedOffset < 0 || expectedOffset + length > expected.Count) return false;
        for (var i = 0; i < length; i++)
        {
            if (!SingleTokenMatches(actual[actualOffset + i], expected[expectedOffset + i], allowCaseDiff)) return false;
        }
        return true;
    }

    /// <summary>
    /// Verifies every contiguous actual diff hunk in document order against exact ordered declared sub-hunks.
    /// Supports adjacent independent edits coalescing into a single actual hunk and mathematically exact
    /// greedy-prefix boundary shifts for pure multi-token insertions/deletions (verified against the real
    /// preceding tokens in <paramref name="origCode"/>/<paramref name="fmtCode"/>), while strictly enforcing:
    /// (1) exact token sequence order within each sub-hunk (preventing token reversal like <c>[b, =]</c> vs <c>[=, b]</c>),
    /// (2) exact sub-hunk order and bounded original-token locality for multi-hunk edits (preventing split-edit smuggling across clauses).
    /// </summary>
    private static bool HunksMatchDeclaredEdits(
        List<SqlFormatToken> origCode,
        List<SqlFormatToken> fmtCode,
        List<CodeDiffHunk> actualHunks,
        List<DeclaredSubHunk> declared,
        int groupCount,
        bool allowCaseDiff,
        CancellationToken cancellationToken)
    {
        var totalActualRem = 0;
        var totalActualIns = 0;
        foreach (var h in actualHunks)
        {
            totalActualRem += h.Removed.Count;
            totalActualIns += h.Inserted.Count;
        }
        var totalDeclRem = 0;
        var totalDeclIns = 0;
        foreach (var d in declared)
        {
            totalDeclRem += d.Removed.Count;
            totalDeclIns += d.Inserted.Count;
        }
        if (totalActualRem != totalDeclRem || totalActualIns != totalDeclIns) return false;
        if (declared.Count == 0) return actualHunks.Count == 0;

        var buckets = new Dictionary<(bool IsRemoved, SqlTokenKind Kind, string Key), List<int>>(declared.Count);
        Dictionary<(bool IsRemoved, SqlTokenKind Kind, string Key), List<(int SubIdx, int Shift)>>? shiftedBuckets = null;

        for (var idx = 0; idx < declared.Count; idx++)
        {
            if ((idx & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
            var sub = declared[idx];
            var key = SubHunkBucketKey(sub, allowCaseDiff);
            if (!buckets.TryGetValue(key, out var list))
            {
                list = [];
                buckets[key] = list;
            }
            list.Add(idx);

            // Index pure single-hunk multi-token insertions/deletions by their shifted start tokens (1..m-1)
            // so greedy leading-equal-token shifts (e.g. `WHERE 1 = 2` -> `WHERE 1 = 1 AND 1 = 2` or `t` -> `t.t`)
            // are verified in O(1) lookup against exact adjacent stream tokens.
            if (sub.OrderInGroup == 0 && sub.MaxOrigGap == 0)
            {
                var isPureDel = sub.Removed.Count >= 2 && sub.Inserted.Count == 0;
                var isPureIns = sub.Inserted.Count >= 2 && sub.Removed.Count == 0;
                if (isPureDel || isPureIns)
                {
                    var seq = isPureDel ? sub.Removed : sub.Inserted;
                    shiftedBuckets ??= [];
                    for (var shift = 1; shift < seq.Count; shift++)
                    {
                        var tok = seq[shift];
                        var sKey = (isPureDel, tok.Kind, allowCaseDiff && IsCaseable(tok.Kind) ? tok.Text.ToUpperInvariant() : tok.Text);
                        if (!shiftedBuckets.TryGetValue(sKey, out var sList))
                        {
                            sList = [];
                            shiftedBuckets[sKey] = sList;
                        }
                        sList.Add((idx, shift));
                    }
                }
            }
        }

        var bucketHeads = new Dictionary<(bool IsRemoved, SqlTokenKind Kind, string Key), int>(buckets.Count);
        var shiftedHeads = shiftedBuckets is null
            ? null
            : new Dictionary<(bool IsRemoved, SqlTokenKind Kind, string Key), int>(shiftedBuckets.Count);

        var used = new bool[declared.Count];
        var usedCount = 0;
        var groupNextOrder = new int[groupCount];
        var groupLastOrigPos = new int[groupCount];
        Array.Fill(groupLastOrigPos, -1);

        var chosenBuffer = new List<int>();
        for (var hIdx = 0; hIdx < actualHunks.Count; hIdx++)
        {
            if ((hIdx & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
            var hunk = actualHunks[hIdx];
            chosenBuffer.Clear();
            var budget = 4096;
            if (!MatchSingleHunk(
                origCode,
                fmtCode,
                hunk,
                0,
                0,
                allowShiftedRem: true,
                allowShiftedIns: true,
                declared,
                buckets,
                bucketHeads,
                shiftedBuckets,
                shiftedHeads,
                used,
                groupNextOrder,
                groupLastOrigPos,
                chosenBuffer,
                allowCaseDiff,
                ref budget,
                cancellationToken))
            {
                return false;
            }
            usedCount += chosenBuffer.Count;
        }

        return usedCount == declared.Count;
    }

    private static bool MatchSingleHunk(
        List<SqlFormatToken> origCode,
        List<SqlFormatToken> fmtCode,
        CodeDiffHunk hunk,
        int remOffset,
        int insOffset,
        bool allowShiftedRem,
        bool allowShiftedIns,
        List<DeclaredSubHunk> declared,
        Dictionary<(bool IsRemoved, SqlTokenKind Kind, string Key), List<int>> buckets,
        Dictionary<(bool IsRemoved, SqlTokenKind Kind, string Key), int> bucketHeads,
        Dictionary<(bool IsRemoved, SqlTokenKind Kind, string Key), List<(int SubIdx, int Shift)>>? shiftedBuckets,
        Dictionary<(bool IsRemoved, SqlTokenKind Kind, string Key), int>? shiftedHeads,
        bool[] used,
        int[] groupNextOrder,
        int[] groupLastOrigPos,
        List<int> chosen,
        bool allowCaseDiff,
        ref int budget,
        CancellationToken cancellationToken)
    {
        if (remOffset == hunk.Removed.Count && insOffset == hunk.Inserted.Count) return true;
        if (--budget < 0) return false;
        if ((budget & 63) == 0) cancellationToken.ThrowIfCancellationRequested();

        var curOrigPos = hunk.OrigStart + remOffset;
        var curFmtPos = hunk.FmtStart + insOffset;

        // Pass 0: exact unshifted candidates starting with Removed[remOffset]
        // Pass 1: exact unshifted pure-insertion candidates starting with Inserted[insOffset]
        // Pass 2: boundary-shifted pure-deletion candidates starting with Removed[remOffset]
        // Pass 3: boundary-shifted pure-insertion candidates starting with Inserted[insOffset]
        for (var pass = 0; pass < 4; pass++)
        {
            var isShifted = pass >= 2;
            var isRemovedPass = (pass & 1) == 0;

            if (isRemovedPass && remOffset >= hunk.Removed.Count) continue;
            if (!isRemovedPass && insOffset >= hunk.Inserted.Count) continue;
            if (isShifted)
            {
                if (shiftedBuckets is null) continue;
                if (isRemovedPass && !allowShiftedRem) continue;
                if (!isRemovedPass && !allowShiftedIns) continue;
            }

            var leadTok = isRemovedPass ? hunk.Removed[remOffset] : hunk.Inserted[insOffset];
            var bucketKey = (isRemovedPass, leadTok.Kind, allowCaseDiff && IsCaseable(leadTok.Kind) ? leadTok.Text.ToUpperInvariant() : leadTok.Text);

            if (!isShifted)
            {
                if (!buckets.TryGetValue(bucketKey, out var candidates)) continue;
                var prevHead = bucketHeads.GetValueOrDefault(bucketKey, 0);
                var head = prevHead;
                while (head < candidates.Count && used[candidates[head]]) head++;
                bucketHeads[bucketKey] = head;

                HashSet<(int RemLen, int InsLen, bool IsContinuation)>? triedShapes = null;
                for (var cIdx = head; cIdx < candidates.Count; cIdx++)
                {
                    if ((cIdx & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
                    var subIdx = candidates[cIdx];
                    if (used[subIdx]) continue;
                    var sub = declared[subIdx];

                    // Enforce strict order & locality within multi-hunk declared edits.
                    if (groupNextOrder[sub.GroupId] != sub.OrderInGroup) continue;
                    var prevOrigPos = groupLastOrigPos[sub.GroupId];
                    if (sub.OrderInGroup > 0)
                    {
                        if (prevOrigPos < 0 || curOrigPos < prevOrigPos || curOrigPos - prevOrigPos > sub.MaxOrigGap)
                            continue;
                    }

                    if (!TokenSliceMatches(hunk.Removed, remOffset, sub.Removed, allowCaseDiff)
                        || !TokenSliceMatches(hunk.Inserted, insOffset, sub.Inserted, allowCaseDiff))
                    {
                        continue;
                    }

                    var shapeKey = (sub.Removed.Count, sub.Inserted.Count, sub.OrderInGroup > 0);
                    if (sub.OrderInGroup == 0 && sub.MaxOrigGap == 0)
                    {
                        triedShapes ??= [];
                        if (!triedShapes.Add(shapeKey)) continue;
                    }

                    used[subIdx] = true;
                    groupNextOrder[sub.GroupId] = sub.OrderInGroup + 1;
                    groupLastOrigPos[sub.GroupId] = curOrigPos;
                    chosen.Add(subIdx);

                    var nextAllowShiftedRem = isRemovedPass ? false : allowShiftedRem;
                    var nextAllowShiftedIns = (!isRemovedPass || sub.Inserted.Count > 0) ? false : allowShiftedIns;

                    if (MatchSingleHunk(
                        origCode,
                        fmtCode,
                        hunk,
                        remOffset + sub.Removed.Count,
                        insOffset + sub.Inserted.Count,
                        nextAllowShiftedRem,
                        nextAllowShiftedIns,
                        declared,
                        buckets,
                        bucketHeads,
                        shiftedBuckets,
                        shiftedHeads,
                        used,
                        groupNextOrder,
                        groupLastOrigPos,
                        chosen,
                        allowCaseDiff,
                        ref budget,
                        cancellationToken))
                    {
                        return true;
                    }

                    chosen.RemoveAt(chosen.Count - 1);
                    groupLastOrigPos[sub.GroupId] = prevOrigPos;
                    groupNextOrder[sub.GroupId] = sub.OrderInGroup;
                    used[subIdx] = false;
                }

                bucketHeads[bucketKey] = prevHead;
            }
            else
            {
                if (!shiftedBuckets!.TryGetValue(bucketKey, out var sCandidates)) continue;
                var prevSHead = shiftedHeads!.GetValueOrDefault(bucketKey, 0);
                var sHead = prevSHead;
                while (sHead < sCandidates.Count && used[sCandidates[sHead].SubIdx]) sHead++;
                shiftedHeads![bucketKey] = sHead;

                var stream = isRemovedPass ? origCode : fmtCode;
                var streamPos = isRemovedPass ? curOrigPos : curFmtPos;
                var actualList = isRemovedPass ? hunk.Removed : hunk.Inserted;
                var actualOff = isRemovedPass ? remOffset : insOffset;

                HashSet<(int Len, int Shift)>? triedShifts = null;
                for (var cIdx = sHead; cIdx < sCandidates.Count; cIdx++)
                {
                    if ((cIdx & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
                    var (subIdx, shift) = sCandidates[cIdx];
                    if (used[subIdx]) continue;
                    var sub = declared[subIdx];
                    var expectedSeq = isRemovedPass ? sub.Removed : sub.Inserted;
                    var len = expectedSeq.Count;

                    // Mathematically exact boundary-shift check:
                    // 1. When at hunk start (`actualOff == 0`), the preceding `shift` tokens MUST be true unchanged
                    //    anchor tokens present in BOTH `origCode[OrigStart - shift..]` and `fmtCode[FmtStart - shift..]`.
                    //    When chaining after an earlier shifted edit (`actualOff > 0`), verify against `stream[streamPos - shift..]`.
                    // 2. The actual slice at `actualOff` MUST match `expected[shift..len]` followed by `expected[0..shift]`.
                    var anchorValid = actualOff == 0
                        ? (hunk.OrigStart >= shift
                            && hunk.FmtStart >= shift
                            && TokenRangeMatches(origCode, hunk.OrigStart - shift, expectedSeq, 0, shift, allowCaseDiff)
                            && TokenRangeMatches(fmtCode, hunk.FmtStart - shift, expectedSeq, 0, shift, allowCaseDiff))
                        : (streamPos >= shift
                            && TokenRangeMatches(stream, streamPos - shift, expectedSeq, 0, shift, allowCaseDiff));

                    if (!anchorValid
                        || !TokenRangeMatches(actualList, actualOff, expectedSeq, shift, len - shift, allowCaseDiff)
                        || !TokenRangeMatches(actualList, actualOff + (len - shift), expectedSeq, 0, shift, allowCaseDiff))
                    {
                        continue;
                    }

                    triedShifts ??= [];
                    if (!triedShifts.Add((len, shift))) continue;

                    var prevOrigPos = groupLastOrigPos[sub.GroupId];
                    used[subIdx] = true;
                    groupNextOrder[sub.GroupId] = sub.OrderInGroup + 1;
                    groupLastOrigPos[sub.GroupId] = curOrigPos;
                    chosen.Add(subIdx);

                    if (MatchSingleHunk(
                        origCode,
                        fmtCode,
                        hunk,
                        remOffset + sub.Removed.Count,
                        insOffset + sub.Inserted.Count,
                        allowShiftedRem: isRemovedPass ? true : allowShiftedRem,
                        allowShiftedIns: !isRemovedPass ? true : allowShiftedIns,
                        declared,
                        buckets,
                        bucketHeads,
                        shiftedBuckets,
                        shiftedHeads,
                        used,
                        groupNextOrder,
                        groupLastOrigPos,
                        chosen,
                        allowCaseDiff,
                        ref budget,
                        cancellationToken))
                    {
                        return true;
                    }

                    chosen.RemoveAt(chosen.Count - 1);
                    groupLastOrigPos[sub.GroupId] = prevOrigPos;
                    groupNextOrder[sub.GroupId] = sub.OrderInGroup;
                    used[subIdx] = false;
                }

                shiftedHeads![bucketKey] = prevSHead;
            }
        }

        return false;
    }

    private static int CountTriviaMultisetDiff(List<string> a, List<string> b)
    {
        var counts = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var item in a) counts[item] = counts.TryGetValue(item, out var n) ? n + 1 : 1;
        var diff = 0;
        foreach (var item in b)
        {
            if (counts.TryGetValue(item, out var n) && n > 0) counts[item] = n - 1;
            else diff++;
        }
        foreach (var remaining in counts.Values) diff += remaining;
        return diff;
    }

    private static bool IsCaseable(SqlTokenKind kind) =>
        kind is SqlTokenKind.Word or SqlTokenKind.Variable or SqlTokenKind.SystemFunction or SqlTokenKind.Number;

    private static bool TokensMatchLayoutOnly(
        List<SqlFormatToken> orig,
        List<SqlFormatToken> fmt,
        bool allowCaseDiff,
        out string? reason)
    {
        reason = null;
        if (orig.Count != fmt.Count)
        {
            reason = $"Token count changed from {orig.Count} to {fmt.Count}.";
            return false;
        }

        var exactOk = true;
        for (var i = 0; i < orig.Count; i++)
        {
            if (!SingleTokenMatches(orig[i], fmt[i], allowCaseDiff))
            {
                exactOk = false;
                break;
            }
        }
        if (exactOk) return true;

        // Clean comma / trailing-comment movement: code tokens match 1:1 AND comment multiset is identical.
        var origCode = orig.Where(t => !t.IsComment).ToList();
        var fmtCode = fmt.Where(t => !t.IsComment).ToList();
        if (origCode.Count != fmtCode.Count)
        {
            reason = "Code token count changed under Layout mode.";
            return false;
        }
        for (var i = 0; i < origCode.Count; i++)
        {
            if (!SingleTokenMatches(origCode[i], fmtCode[i], allowCaseDiff))
            {
                reason = $"Token mismatch at code position {i}: expected {origCode[i].Kind} but found {fmtCode[i].Kind}.";
                return false;
            }
        }
        var origComments = orig.Where(t => t.IsComment).Select(t => CommentKey(t.Text)).OrderBy(s => s, StringComparer.Ordinal).ToList();
        var fmtComments = fmt.Where(t => t.IsComment).Select(t => CommentKey(t.Text)).OrderBy(s => s, StringComparer.Ordinal).ToList();
        if (!origComments.SequenceEqual(fmtComments, StringComparer.Ordinal))
        {
            reason = "Comments were modified or lost under Layout mode.";
            return false;
        }
        return true;
    }

    private static bool SingleTokenMatches(SqlFormatToken a, SqlFormatToken b, bool allowCaseDiff)
    {
        if (a.Kind != b.Kind) return false;
        if (string.Equals(a.Text, b.Text, StringComparison.Ordinal)) return true;
        return allowCaseDiff && IsCaseable(a.Kind) && string.Equals(a.Text, b.Text, StringComparison.OrdinalIgnoreCase);
    }

    private static int CountCasingChanges(List<SqlFormatToken> orig, List<SqlFormatToken> fmt)
    {
        var origCode = orig.Where(t => !t.IsComment).ToList();
        var fmtCode = fmt.Where(t => !t.IsComment).ToList();
        var len = Math.Min(origCode.Count, fmtCode.Count);
        var count = 0;
        for (var i = 0; i < len; i++)
        {
            if (origCode[i].Kind == fmtCode[i].Kind
                && IsCaseable(origCode[i].Kind)
                && !string.Equals(origCode[i].Text, fmtCode[i].Text, StringComparison.Ordinal)
                && string.Equals(origCode[i].Text, fmtCode[i].Text, StringComparison.OrdinalIgnoreCase))
            {
                count++;
            }
        }
        return count;
    }

    private static int CountLayoutDelta(List<SqlFormatToken> orig, List<SqlFormatToken> fmt)
    {
        var a = orig.Where(t => t.IsTrivia).Select(t => t.Text).ToList();
        var b = fmt.Where(t => t.IsTrivia).Select(t => t.Text).ToList();
        var len = Math.Min(a.Count, b.Count);
        var changes = Math.Abs(a.Count - b.Count);
        for (var i = 0; i < len; i++)
        {
            if (!string.Equals(a[i], b[i], StringComparison.Ordinal)) changes++;
        }
        return changes;
    }

    private static bool VerifyProtectedMultiset(
        IReadOnlyList<string> origSpans,
        IReadOnlyList<string> fmtSpans,
        CancellationToken cancellationToken)
    {
        var origCounts = new Dictionary<string, int>(origSpans.Count, StringComparer.Ordinal);
        for (var i = 0; i < origSpans.Count; i++)
        {
            if ((i & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
            var span = origSpans[i];
            if (string.IsNullOrEmpty(span)) continue;
            origCounts[span] = origCounts.TryGetValue(span, out var c) ? c + 1 : 1;
        }

        var fmtCounts = new Dictionary<string, int>(fmtSpans.Count, StringComparer.Ordinal);
        for (var i = 0; i < fmtSpans.Count; i++)
        {
            if ((i & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
            var span = fmtSpans[i];
            if (string.IsNullOrEmpty(span)) continue;
            fmtCounts[span] = fmtCounts.TryGetValue(span, out var c) ? c + 1 : 1;
        }

        if (origCounts.Count != fmtCounts.Count)
            return false;

        var checkedEntries = 0;
        foreach (var (span, needed) in origCounts)
        {
            if ((++checkedEntries & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
            if (!fmtCounts.TryGetValue(span, out var actual) || actual != needed)
                return false;
        }
        SqlFormatMetrics.AddWork(origSpans.Count + fmtSpans.Count + checkedEntries);
        return true;
    }

    private static bool VerifyExplicitProtectedSpans(
        string originalSql,
        string formattedSql,
        IReadOnlyList<string> protectedSpans,
        CancellationToken cancellationToken)
    {
        var unique = new List<string>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        for (var i = 0; i < protectedSpans.Count; i++)
        {
            if ((i & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
            var span = protectedSpans[i];
            if (!string.IsNullOrEmpty(span) && seen.Add(span)) unique.Add(span);
        }
        if (unique.Count == 0) return true;

        if (unique.Count <= 32)
        {
            for (var idx = 0; idx < unique.Count; idx++)
            {
                if ((idx & 3) == 0) cancellationToken.ThrowIfCancellationRequested();
                var span = unique[idx];
                var origCount = CountOccurrences(originalSql, span, cancellationToken);
                var fmtCount = CountOccurrences(formattedSql, span, cancellationToken);
                if (fmtCount < origCount) return false;
            }
            return true;
        }

        // Length-bucketed non-overlapping single-pass scan using ReadOnlySpan alternate lookup:
        // O(N * distinctLengths) even when all patterns share the same first character, matching CountOccurrences semantics.
        var byLengthMap = new Dictionary<int, Dictionary<string, int>>();
        var firstChars = new HashSet<char>();
        for (var id = 0; id < unique.Count; id++)
        {
            var span = unique[id];
            firstChars.Add(span[0]);
            if (!byLengthMap.TryGetValue(span.Length, out var bucket))
            {
                bucket = new Dictionary<string, int>(StringComparer.Ordinal);
                byLengthMap[span.Length] = bucket;
            }
            bucket[span] = id;
        }
        var lengthBuckets = new (int Length, Dictionary<string, int>.AlternateLookup<ReadOnlySpan<char>> Lookup)[byLengthMap.Count];
        var bi = 0;
        foreach (var (len, dict) in byLengthMap)
        {
            lengthBuckets[bi++] = (len, dict.GetAlternateLookup<ReadOnlySpan<char>>());
        }

        var origCounts = CountLengthBucketedNonOverlapping(originalSql, unique.Count, firstChars, lengthBuckets, cancellationToken);
        var fmtCounts = CountLengthBucketedNonOverlapping(formattedSql, unique.Count, firstChars, lengthBuckets, cancellationToken);
        for (var id = 0; id < unique.Count; id++)
        {
            if (fmtCounts[id] < origCounts[id]) return false;
        }
        return true;
    }

    private static int[] CountLengthBucketedNonOverlapping(
        string haystack,
        int patternCount,
        HashSet<char> firstChars,
        (int Length, Dictionary<string, int>.AlternateLookup<ReadOnlySpan<char>> Lookup)[] lengthBuckets,
        CancellationToken cancellationToken)
    {
        var counts = new int[patternCount];
        var nextAllowed = new int[patternCount];
        var hs = haystack.AsSpan();
        for (var i = 0; i < hs.Length; i++)
        {
            if ((i & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
            if (!firstChars.Contains(hs[i])) continue;
            for (var b = 0; b < lengthBuckets.Length; b++)
            {
                var (len, lookup) = lengthBuckets[b];
                if (i + len <= hs.Length && lookup.TryGetValue(hs.Slice(i, len), out var patId) && i >= nextAllowed[patId])
                {
                    counts[patId]++;
                    nextAllowed[patId] = i + len;
                }
            }
        }
        return counts;
    }

    private static int CountOccurrences(string haystack, string needle, CancellationToken cancellationToken)
    {
        var count = 0;
        var pos = 0;
        while ((pos = haystack.IndexOf(needle, pos, StringComparison.Ordinal)) >= 0)
        {
            if ((++count & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
            pos += needle.Length;
        }
        return count;
    }
}
