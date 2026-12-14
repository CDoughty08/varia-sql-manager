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

internal sealed record SecondPassOutcome(string Text, bool Aborted);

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

            // 2. Horizontal whitespace
            if (ch is ' ' or '\t' or '\v' or '\f')
            {
                while (i < sql.Length && sql[i] is ' ' or '\t' or '\v' or '\f') { i++; col++; }
                tokens.Add(new SqlFormatToken(SqlTokenKind.Whitespace, sql[start..i], start, i - start, startLine, startCol));
                continue;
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

            // 9. Multi-character operators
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
        //    5a. Partition declared edits into comment edits vs code edits and tokenize code edits.
        var commentEdits = new List<DeclaredTokenEdit>();
        var expectedRemovedCode = new List<SqlFormatToken>(edits.Count);
        var expectedInsertedCode = new List<SqlFormatToken>(edits.Count);
        var structuralInsertDeleteCount = 0;
        var editsContainNewline = false;
        Dictionary<string, (List<SqlFormatToken> Parts, bool AllComments)>? editTokenCache =
            edits.Count > 16 ? new Dictionary<string, (List<SqlFormatToken>, bool)>(Math.Min(edits.Count, 256), StringComparer.Ordinal) : null;
        var emptyTokenList = new List<SqlFormatToken>(0);

        (List<SqlFormatToken> Parts, bool AllComments) TokenizeEditFragment(string? text)
        {
            if (string.IsNullOrEmpty(text)) return (emptyTokenList, false);
            if (editTokenCache is not null && editTokenCache.TryGetValue(text, out var cached))
                return cached;

            var raw = SqlFormatLexer.Tokenize(text, dialect, cancellationToken);
            var parts = new List<SqlFormatToken>(raw.Count);
            var allComments = true;
            for (var tIdx = 0; tIdx < raw.Count; tIdx++)
            {
                var tok = raw[tIdx];
                if (tok.IsTrivia) continue;
                parts.Add(tok);
                if (!tok.IsComment) allComments = false;
            }
            var entry = (parts, parts.Count > 0 && allComments);
            if (editTokenCache is not null && editTokenCache.Count < 4096)
                editTokenCache[text] = entry;
            return entry;
        }

        for (var eIdx = 0; eIdx < edits.Count; eIdx++)
        {
            if ((eIdx & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
            var edit = edits[eIdx];
            var (origParts, origAllComments) = TokenizeEditFragment(edit.OriginalText);
            var (newParts, newAllComments) = TokenizeEditFragment(edit.NewText);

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
                expectedRemovedCode.AddRange(origParts);
                expectedInsertedCode.AddRange(newParts);
                if (origParts.Count != newParts.Count) structuralInsertDeleteCount++;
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
        var hasDeclaredStringEdit = false;
        for (var k = 0; k < expectedRemovedCode.Count; k++)
            if (expectedRemovedCode[k].Kind == SqlTokenKind.StringLiteral) { hasDeclaredStringEdit = true; break; }
        if (!hasDeclaredStringEdit)
        {
            for (var k = 0; k < expectedInsertedCode.Count; k++)
                if (expectedInsertedCode[k].Kind == SqlTokenKind.StringLiteral) { hasDeclaredStringEdit = true; break; }
        }

        for (var k = 0; k < origTokens.Count; k++)
        {
            if ((k & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
            var tok = origTokens[k];
            if (tok.IsTrivia) continue;
            if (tok.IsComment) { origComments.Add(tok.Text); continue; }
            if (!hasDeclaredStringEdit && tok.Kind == SqlTokenKind.StringLiteral) origStrings.Add(tok.Text);
            origCode.Add(tok);
        }
        for (var k = 0; k < fmtTokens.Count; k++)
        {
            if ((k & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
            var tok = fmtTokens[k];
            if (tok.IsTrivia) continue;
            if (tok.IsComment) { fmtComments.Add(tok.Text); continue; }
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

        //    5e. Anchor-resyncing diff over code tokens (`!IsTrivia && !IsComment`) matched against exact declared (OriginalText, NewText) edits!
        var (casingCount, actualRemoved, actualInserted) = DiffCodeTokens(origCode, fmtCode, classes.Casing, cancellationToken);

        if (!TokenBagsMatch(actualRemoved, expectedRemovedCode, classes.Casing, cancellationToken)
            || !TokenBagsMatch(actualInserted, expectedInsertedCode, classes.Casing, cancellationToken))
        {
            return new SqlVerificationResult(
                false,
                true,
                $"Formatting produced undeclared token changes (removed: {actualRemoved.Count} vs declared {expectedRemovedCode.Count}; inserted: {actualInserted.Count} vs declared {expectedInsertedCode.Count}).",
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
            if (second.Aborted || !string.Equals(formattedSql, second.Text, StringComparison.Ordinal))
            {
                return new SqlVerificationResult(false, false, "Formatting output failed 2nd-pass idempotence check.", counts);
            }
        }
        return new SqlVerificationResult(true, true, null, counts);
    }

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
                if (!expected.TryGetValue(edit.OriginalText, out var n) || n <= 0)
                {
                    error = "Declared comment edit referenced a comment not present in source SQL.";
                    return false;
                }
                if (n == 1) expected.Remove(edit.OriginalText);
                else expected[edit.OriginalText] = n - 1;
            }
            if (!string.IsNullOrEmpty(edit.NewText))
            {
                expected[edit.NewText] = expected.TryGetValue(edit.NewText, out var n) ? n + 1 : 1;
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

    /// <summary>
    /// Exact local-window DP LCS diff over code tokens supporting arbitrary multi-token insertions/deletions
    /// (e.g., <c>1 = 1 AND</c>, <c>WITH (NOLOCK)</c>, <c>BEGIN ... END</c>) even when inserted tokens overlap
    /// neighboring expressions like <c>a = 1 AND</c>, without desynchronizing the remaining stream.
    /// </summary>
    private static (int CasingChanges, List<SqlFormatToken> Removed, List<SqlFormatToken> Inserted) DiffCodeTokens(
        List<SqlFormatToken> orig,
        List<SqlFormatToken> fmt,
        bool allowCaseDiff,
        CancellationToken cancellationToken)
    {
        var casing = 0;
        var removed = new List<SqlFormatToken>();
        var inserted = new List<SqlFormatToken>();
        var i = 0;
        var j = 0;
        var origEnd = orig.Count;
        var fmtEnd = fmt.Count;
        var iter = 0;
        int[,]? dp = null;
        Dictionary<(SqlTokenKind Kind, string Key), List<int>>? origPositions = null;
        Dictionary<(SqlTokenKind Kind, string Key), List<int>>? fmtPositions = null;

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
        // stripping so trailing expressions (like `x = 1` after 20+ removed `1 = 1 AND` anchors) strip cleanly in O(N).
        if (fmtEnd > j && fmt[fmtEnd - 1] is { Kind: SqlTokenKind.Punctuation, Text: ";" }
            && (origEnd <= i || orig[origEnd - 1] is not { Kind: SqlTokenKind.Punctuation, Text: ";" }))
        {
            inserted.Add(fmt[--fmtEnd]);
        }
        else if (origEnd > i && orig[origEnd - 1] is { Kind: SqlTokenKind.Punctuation, Text: ";" }
            && (fmtEnd <= j || fmt[fmtEnd - 1] is not { Kind: SqlTokenKind.Punctuation, Text: ";" }))
        {
            removed.Add(orig[--origEnd]);
        }

        while (origEnd > i && fmtEnd > j && SingleTokenMatches(orig[origEnd - 1], fmt[fmtEnd - 1], allowCaseDiff))
        {
            if ((++iter & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
            if (!string.Equals(orig[origEnd - 1].Text, fmt[fmtEnd - 1].Text, StringComparison.Ordinal)) casing++;
            origEnd--;
            fmtEnd--;
        }

        while (i < origEnd && j < fmtEnd)
        {
            if ((++iter & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();

            if (SingleTokenMatches(orig[i], fmt[j], allowCaseDiff))
            {
                if (!string.Equals(orig[i].Text, fmt[j].Text, StringComparison.Ordinal)) casing++;
                i++;
                j++;
                continue;
            }

            // O(1) fast paths for single-token replacement (`!=` -> `<>`, type alias, backtick, string quote),
            // single-token insertion (`,`, `;`, `AS`, `ASC`, `INNER`), and single-token deletion — avoiding the 64x64 DP window.
            if (i + 1 < origEnd && j + 1 < fmtEnd
                && SingleTokenMatches(orig[i + 1], fmt[j + 1], allowCaseDiff)
                && !SingleTokenMatches(orig[i], fmt[j + 1], allowCaseDiff)
                && !SingleTokenMatches(orig[i + 1], fmt[j], allowCaseDiff))
            {
                removed.Add(orig[i++]);
                inserted.Add(fmt[j++]);
                continue;
            }
            if (j + 1 < fmtEnd && SingleTokenMatches(orig[i], fmt[j + 1], allowCaseDiff)
                && (i + 1 >= origEnd || j + 2 >= fmtEnd || SingleTokenMatches(orig[i + 1], fmt[j + 2], allowCaseDiff)))
            {
                inserted.Add(fmt[j++]);
                continue;
            }
            if (i + 1 < origEnd && SingleTokenMatches(orig[i + 1], fmt[j], allowCaseDiff)
                && (i + 2 >= origEnd || j + 1 >= fmtEnd || SingleTokenMatches(orig[i + 2], fmt[j + 1], allowCaseDiff)))
            {
                removed.Add(orig[i++]);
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
                            removed.Add(orig[i++]);
                        }
                        while (j < bestL)
                        {
                            if ((++iter & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
                            inserted.Add(fmt[j++]);
                        }
                        continue;
                    }
                }

                if (dp[0, 0] == 0)
                {
                    // No common token inside the window or further ahead: skip the whole window instead of one token per DP.
                    for (var a = 0; a < m; a++) removed.Add(orig[i + a]);
                    for (var b = 0; b < n; b++) inserted.Add(fmt[j + b]);
                    i += m;
                    j += n;
                    continue;
                }
            }

            // Follow optimal LCS traceback until we hit the first matching anchor token (and consume it).
            var pa = 0;
            var pb = 0;
            while (pa < m && pb < n)
            {
                if (SingleTokenMatches(orig[i + pa], fmt[j + pb], allowCaseDiff))
                {
                    if (!string.Equals(orig[i + pa].Text, fmt[j + pb].Text, StringComparison.Ordinal)) casing++;
                    pa++;
                    pb++;
                    break;
                }
                if (dp[pa, pb + 1] >= dp[pa + 1, pb])
                {
                    inserted.Add(fmt[j + pb]);
                    pb++;
                }
                else
                {
                    removed.Add(orig[i + pa]);
                    pa++;
                }
            }
            i += pa;
            j += pb;
        }

        SqlFormatMetrics.AddWork(iter);
        while (i < origEnd) removed.Add(orig[i++]);
        while (j < fmtEnd) inserted.Add(fmt[j++]);
        return (casing, removed, inserted);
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

    private static bool TokenBagsMatch(
        List<SqlFormatToken> actual,
        List<SqlFormatToken> declared,
        bool allowCaseDiff,
        CancellationToken cancellationToken)
    {
        if (actual.Count != declared.Count) return false;
        if (actual.Count == 0) return true;

        var counts = new Dictionary<(SqlTokenKind Kind, string Key), int>(declared.Count);
        for (var i = 0; i < declared.Count; i++)
        {
            if ((i & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
            var tok = declared[i];
            var key = (tok.Kind, allowCaseDiff && IsCaseable(tok.Kind) ? tok.Text.ToUpperInvariant() : tok.Text);
            counts[key] = counts.TryGetValue(key, out var n) ? n + 1 : 1;
        }

        for (var i = 0; i < actual.Count; i++)
        {
            if ((i & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
            var tok = actual[i];
            var key = (tok.Kind, allowCaseDiff && IsCaseable(tok.Kind) ? tok.Text.ToUpperInvariant() : tok.Text);
            if (!counts.TryGetValue(key, out var n) || n <= 0) return false;
            if (n == 1) counts.Remove(key);
            else counts[key] = n - 1;
        }

        return counts.Count == 0;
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
        var origComments = orig.Where(t => t.IsComment).Select(t => t.Text).OrderBy(s => s, StringComparer.Ordinal).ToList();
        var fmtComments = fmt.Where(t => t.IsComment).Select(t => t.Text).OrderBy(s => s, StringComparer.Ordinal).ToList();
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
