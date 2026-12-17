using System.Text;

namespace Varia.Backend.Language.Formatting;

internal sealed record SentinelEntry(
    string Token,
    string OriginalText,
    string Kind,
    int StartLine,
    int EndLine,
    int OriginalStart,
    int OriginalEnd,
    bool IsProtectedSpan);

internal sealed record SentinelMaskResult(
    string MaskedSql,
    string Prefix,
    IReadOnlyList<SentinelEntry> Entries,
    IReadOnlyList<FormatSqlSkippedSpan> SkippedSpans,
    IReadOnlyList<string> DirectivesSeen,
    IReadOnlySet<string> DisabledRules,
    IReadOnlyList<(string Rule, int Offset)> DisabledRuleDirectives,
    string? ProfileOverrideDirective,
    IReadOnlyList<string> ProtectedSpans);

internal sealed record SentinelRestoreResult(
    string RestoredSql,
    bool AllRestored,
    int MissingCount);

/// <summary>
/// Maps a 1-based line of <see cref="SentinelMaskResult.MaskedSql"/> back to the unmasked slice: a sentinel takes one
/// line where its original (a <c>-- fmt: off</c> region, a multi-line template or Dataform block) may take several.
/// </summary>
internal sealed class MaskedLineMap
{
    private static readonly MaskedLineMap Identity = new([], []);

    // Ascending masked lines that hold a multi-line sentinel, and the lines each one hides.
    private readonly int[] _lines;
    private readonly int[] _extra;

    private MaskedLineMap(int[] lines, int[] extra)
    {
        _lines = lines;
        _extra = extra;
    }

    public static MaskedLineMap Build(SentinelMaskResult mask) => Build(mask.MaskedSql, mask.Entries);

    /// <summary>Builds the map for any text that holds the sentinels in <paramref name="entries"/>, such as the formatted output.</summary>
    public static MaskedLineMap Build(string masked, IReadOnlyList<SentinelEntry> entries)
    {
        if (entries.Count == 0) return Identity;
        var found = new List<(int At, int Hidden)>();
        foreach (var entry in entries)
        {
            var hidden = CountLineBreaks(entry.OriginalText, 0, entry.OriginalText.Length) - CountLineBreaks(entry.Token, 0, entry.Token.Length);
            if (hidden <= 0) continue;
            var at = masked.IndexOf(entry.Token, StringComparison.Ordinal);
            if (at >= 0) found.Add((at, hidden));
        }
        if (found.Count == 0) return Identity;
        found.Sort((a, b) => a.At.CompareTo(b.At));
        var lines = new List<int>();
        var extra = new List<int>();
        var pos = 0;
        var line = 1;
        foreach (var (at, hidden) in found)
        {
            line += CountLineBreaks(masked, pos, at);
            pos = at;
            if (lines.Count > 0 && lines[^1] == line) extra[^1] += hidden;
            else
            {
                lines.Add(line);
                extra.Add(hidden);
            }
        }
        return new MaskedLineMap([.. lines], [.. extra]);
    }

    /// <summary>The slice line where a span starting on masked <paramref name="line"/> starts.</summary>
    public int ToSliceStartLine(int line) => line + HiddenBefore(line, inclusive: false);

    /// <summary>The slice line where a span ending on masked <paramref name="line"/> ends (past any sentinel on that line).</summary>
    public int ToSliceEndLine(int line) => line + HiddenBefore(line, inclusive: true);

    private int HiddenBefore(int line, bool inclusive)
    {
        var total = 0;
        for (var i = 0; i < _lines.Length; i++)
        {
            if (_lines[i] > line || (!inclusive && _lines[i] == line)) break;
            total += _extra[i];
        }
        return total;
    }

    private static int CountLineBreaks(string text, int start, int end)
    {
        var count = 0;
        for (var i = start; i < end; i++)
        {
            var c = text[i];
            if (c == '\n') count++;
            else if (c == '\r' && (i + 1 >= text.Length || text[i + 1] != '\n')) count++;
        }
        return count;
    }
}

/// <summary>
/// Reversible pre-parse sentinel pass that runs BEFORE <see cref="SqlScript.Parse"/>.
/// Masks SQLCMD directives/variables, Jinja/dbt templates, Dataform blocks/interpolations,
/// dynamic <c>-- fmt: off</c> / <c>-- fmt: on</c> / <c>-- fmt: skip</c> spans, and Varia
/// <c>#Name</c> / <c>#Dialect</c> magic comments using collision-free sentinels.
/// </summary>
internal static class SqlFormatSentinels
{
    private const int CancelCheckMask = 255;

    public static SentinelMaskResult Mask(
        string sql,
        SqlFormatDialect dialect,
        CancellationToken cancellationToken = default,
        bool startsAfterCode = false,
        bool startsAtLineStart = true)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var prefix = ChooseCollisionFreePrefix(sql);
        var entries = new List<SentinelEntry>();
        var skippedSpans = new List<FormatSqlSkippedSpan>();
        var directivesSeen = new List<string>();
        var disabledRules = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var disabledRuleDirectives = new List<(string Rule, int Offset)>();
        var protectedSpans = new List<string>();
        string? profileOverride = null;

        var sb = new StringBuilder(sql.Length + 64);
        var i = 0;
        var line = 1;
        var atLineStart = startsAtLineStart;
        var seenCode = startsAfterCode;
        var seenSqlCode = startsAfterCode;
        var iter = 0;
        // The last code character copied, and where the word it ends starts in the output, so a Dataform `${...}` can tell
        // whether it follows a complete expression.
        var lastCodeChar = '\0';
        var lastWordStart = -1;
        var lastWordEnd = -1;
        // The word before that one, when only spaces separate them (`INTERVAL 1`).
        var prevWordStart = -1;
        var prevWordEnd = -1;
        // Where the last template block ended in the source: one glued to it (`${a}${b}`) is a block too.
        var lastBlockEnd = -1;
        // Where the last `${...}` block ended: a `{{ ... }}` glued to it was decided with it.
        var lastDfeBlockEnd = -1;

        string AddEntry(string kind, string original, int startLine, int endLine, int origStart, int origEnd, bool isCommentWrapped, bool isBlockWrapped, bool isProtected)
        {
            var id = entries.Count;
            var core = $"{prefix}{kind}_{id}__";
            var token = isBlockWrapped ? $"/* {core} */"
                : isCommentWrapped ? $"-- {core}"
                : core;
            entries.Add(new SentinelEntry(token, original, kind, startLine, endLine, origStart, origEnd, isProtected));
            if (isProtected) protectedSpans.Add(original);
            return token;
        }

        while (i < sql.Length)
        {
            if ((++iter & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();

            var ch = sql[i];

            if (ch == '\r')
            {
                sb.Append('\r');
                i++;
                if (i < sql.Length && sql[i] == '\n')
                {
                    sb.Append('\n');
                    i++;
                }
                line++;
                atLineStart = true;
                continue;
            }
            if (ch == '\n')
            {
                sb.Append('\n');
                i++;
                line++;
                atLineStart = true;
                continue;
            }

            if (ch is ' ' or '\t')
            {
                sb.Append(ch);
                i++;
                continue;
            }

            // 1. SQLCMD full-line directives (T-SQL only): `:setvar`, `:r`, `:connect`, `:on error`, `!!cmd` (NOT `::`!)
            if (dialect == SqlFormatDialect.Tsql && atLineStart
                && ((ch == ':' && (i + 1 >= sql.Length || sql[i + 1] != ':'))
                    || (ch == '!' && i + 1 < sql.Length && sql[i + 1] == '!')))
            {
                var lineEnd = FindLineEnd(sql, i);
                var original = sql[i..lineEnd];
                sb.Append(AddEntry("CMD", original, line, line, i, lineEnd, isCommentWrapped: true, isBlockWrapped: false, isProtected: true));
                i = lineEnd;
                atLineStart = false;
                seenCode = true;
                continue;
            }

            // 2. Dataform top-level blocks: `config { ... }`, `js { ... }`, `pre_operations { ... }`, `post_operations { ... }`
            if (atLineStart && TryMatchDataformBlock(sql, i, out var dfEnd, out var dfLines, cancellationToken))
            {
                var original = sql[i..dfEnd];
                sb.Append(AddEntry("DFB", original, line, line + dfLines, i, dfEnd, isCommentWrapped: false, isBlockWrapped: true, isProtected: true));
                line += dfLines;
                i = dfEnd;
                atLineStart = false;
                seenCode = true;
                continue;
            }

            // 3. Jinja / dbt constructs (`{# ... #}`, `{% ... %}`, `{{ ... }}`)
            if (ch == '{' && i + 1 < sql.Length && sql[i + 1] is '#' or '%' or '{')
            {
                var kindChar = sql[i + 1];
                var closeSeq = kindChar == '#' ? "#}" : kindChar == '%' ? "%}" : "}}";
                var closeIdx = sql.IndexOf(closeSeq, i + 2, StringComparison.Ordinal);
                if (closeIdx >= 0)
                {
                    var end = closeIdx + 2;
                    var original = sql[i..end];
                    var spanLines = CountNewlines(original);
                    var kind = kindChar == '#' ? "JC" : kindChar == '%' ? "JB" : "JE";
                    var isStandalonePreamble = kindChar == '{'
                        && atLineStart
                        && !seenSqlCode
                        && IsFollowedOnlyByRestOfLineTrivia(sql, end, dialect);
                    var isBlock = kindChar is '#' or '%' || isStandalonePreamble || (kindChar == '{' && lastDfeBlockEnd == i);
                    if (kindChar == '{' && isBlock && !isStandalonePreamble) lastDfeBlockEnd = end;
                    var tokenStart = sb.Length;
                    sb.Append(AddEntry(kind, original, line, line + spanLines, i, end, isCommentWrapped: false, isBlockWrapped: isBlock, isProtected: true));
                    if (isBlock) lastBlockEnd = end;
                    line += spanLines;
                    i = end;
                    atLineStart = false;
                    seenCode = true;
                    if (!isBlock)
                    {
                        seenSqlCode = true;
                        lastCodeChar = '_';
                        prevWordStart = -1;
                        lastWordStart = tokenStart;
                        lastWordEnd = sb.Length;
                    }
                    continue;
                }
            }

            // 4. SQLCMD inline variable `$(VarName)` (T-SQL)
            if (dialect == SqlFormatDialect.Tsql && ch == '$' && i + 1 < sql.Length && sql[i + 1] == '(')
            {
                var closeIdx = FindSimpleCloseParen(sql, i + 2);
                if (closeIdx > i + 2)
                {
                    var end = closeIdx + 1;
                    var original = sql[i..end];
                    sb.Append(AddEntry("VAR", original, line, line, i, end, isCommentWrapped: false, isBlockWrapped: false, isProtected: true));
                    i = end;
                    atLineStart = false;
                    seenCode = true;
                    seenSqlCode = true;
                    continue;
                }
            }

            // 5. Dataform `${ ... }` interpolation
            if (ch == '$' && i + 1 < sql.Length && sql[i + 1] == '{')
            {
                var closeIdx = FindBalancedBrace(sql, i + 1, cancellationToken);
                if (closeIdx > i + 1)
                {
                    var end = closeIdx + 1;
                    var original = sql[i..end];
                    var spanLines = CountNewlines(original);
                    // Between a complete expression and the end of a clause (`WHERE TRUE ${when(incremental(), \`AND ...\`)}`) the
                    // interpolation adds SQL of its own, as a template block does: masked as an identifier there, it ended the
                    // statement's parse. One glued to a name (`events_${env}`) is part of that name, and one before an operand
                    // (`a ${op} b`) is not a clause of its own: both stay identifiers.
                    var isBlock = dialect == SqlFormatDialect.BigQuery && seenSqlCode
                        && i > 0 && (char.IsWhiteSpace(sql[i - 1]) || lastBlockEnd == i || (i > 1 && sql[i - 2] == '*' && sql[i - 1] == '/'))
                        && CompletesExpression(
                            lastCodeChar,
                            // A keyword after a `.` is a name (`s.struct`).
                            lastWordStart > 0 && sb[lastWordStart - 1] == '.' ? "_"
                                : lastWordStart >= 0 ? sb.ToString(lastWordStart, lastWordEnd - lastWordStart) : null,
                            prevWordStart >= 0 ? sb.ToString(prevWordStart, prevWordEnd - prevWordStart) : null,
                            prevWordStart >= 0 ? WordBefore(sb, prevWordStart) : null)
                        && !FollowsIntervalCount(sb)
                        && EndsClause(sql, end, dialect, cancellationToken);
                    var tokenStart = sb.Length;
                    sb.Append(AddEntry("DFE", original, line, line + spanLines, i, end, isCommentWrapped: false, isBlockWrapped: isBlock, isProtected: true));
                    if (isBlock) lastBlockEnd = lastDfeBlockEnd = end;
                    line += spanLines;
                    i = end;
                    atLineStart = false;
                    seenCode = true;
                    seenSqlCode = true;
                    if (!isBlock)
                    {
                        lastCodeChar = '_';
                        prevWordStart = -1;
                        lastWordStart = tokenStart;
                        lastWordEnd = sb.Length;
                    }
                    continue;
                }
            }

            // 6. Line comments (`--` for both dialects; `#` for BigQuery)
            if ((ch == '-' && i + 1 < sql.Length && sql[i + 1] == '-')
                || (dialect == SqlFormatDialect.BigQuery && ch == '#'))
            {
                var markerLen = ch == '#' ? 1 : 2;
                var lineEnd = FindLineEnd(sql, i);
                var commentText = sql[i..lineEnd];
                var body = commentText[markerLen..].Trim();

                // 6a. BigQuery leading dialect prefixes `#standardSQL` / `#legacySQL` before any SQL statement.
                if (dialect == SqlFormatDialect.BigQuery && !seenCode && ch == '#' && IsBigQueryDialectPrefix(commentText))
                {
                    sb.Append(AddEntry("BQD", commentText, line, line, i, lineEnd, isCommentWrapped: true, isBlockWrapped: false, isProtected: true));
                    i = lineEnd;
                    atLineStart = false;
                    continue;
                }

                // 6b. Varia magic comments `#Name` / `#Dialect` — unconditionally protected verbatim.
                if (IsVariaMagicCommentBody(body))
                {
                    sb.Append(AddEntry("VM", commentText, line, line, i, lineEnd, isCommentWrapped: true, isBlockWrapped: false, isProtected: true));
                    i = lineEnd;
                    atLineStart = false;
                    continue;
                }

                // 6c. Formatting directives: `fmt: off`, `fmt: on`, `fmt: skip`, `fmt: off=<rule>`, `fmt: profile=<Name>`
                if (TryParseFmtDirective(body, out var directiveKind, out var directiveArg))
                {
                    if (directiveKind == "off")
                    {
                        directivesSeen.Add("fmt: off");
                        var (offEnd, offEndLine) = FindFmtOnEnd(sql, lineEnd, line, dialect, cancellationToken);
                        var original = sql[i..offEnd];
                        // Emit as block comment so trailing SQL on the closing line is never swallowed.
                        sb.Append(AddEntry("OFF", original, line, offEndLine, i, offEnd, isCommentWrapped: false, isBlockWrapped: true, isProtected: true));
                        skippedSpans.Add(new FormatSqlSkippedSpan("fmtOff", line, offEndLine, "Disabled by -- fmt: off directive."));
                        line = offEndLine;
                        i = offEnd;
                        atLineStart = false;
                        continue;
                    }
                    if (directiveKind == "skip")
                    {
                        directivesSeen.Add("fmt: skip");
                        var (skipEnd, skipEndLine) = FindFmtSkipEnd(sql, lineEnd, line, dialect, cancellationToken);
                        var original = sql[i..skipEnd];
                        // Emit as block comment so `-- fmt: skip\nSELECT 1; SELECT 2;` never comments out `SELECT 2;`.
                        sb.Append(AddEntry("SKIP", original, line, skipEndLine, i, skipEnd, isCommentWrapped: false, isBlockWrapped: true, isProtected: true));
                        skippedSpans.Add(new FormatSqlSkippedSpan("fmtSkip", line, skipEndLine, "Skipped by -- fmt: skip directive."));
                        line = skipEndLine;
                        i = skipEnd;
                        atLineStart = false;
                        continue;
                    }
                    if (directiveKind == "offRule" && !string.IsNullOrEmpty(directiveArg))
                    {
                        directivesSeen.Add($"fmt: off={directiveArg}");
                        disabledRules.Add(directiveArg);
                        disabledRuleDirectives.Add((directiveArg, i));
                    }
                    else if (directiveKind == "profile" && !string.IsNullOrEmpty(directiveArg))
                    {
                        directivesSeen.Add($"fmt: profile={directiveArg}");
                        profileOverride = directiveArg;
                    }
                    else if (directiveKind == "on")
                    {
                        directivesSeen.Add("fmt: on");
                    }
                }

                sb.Append(commentText);
                i = lineEnd;
                atLineStart = false;
                continue;
            }

            // 7. Block comments (`/* ... */`, nested on T-SQL)
            if (ch == '/' && i + 1 < sql.Length && sql[i + 1] == '*')
            {
                var end = ScanBlockComment(sql, i, nested: dialect == SqlFormatDialect.Tsql);
                var commentText = sql[i..end];
                var spanLines = CountNewlines(commentText);
                var inner = commentText.Length >= 4 ? commentText[2..^2].Trim() : string.Empty;
                if (IsVariaMagicCommentBody(inner))
                {
                    sb.Append(AddEntry("VM", commentText, line, line + spanLines, i, end, isCommentWrapped: false, isBlockWrapped: true, isProtected: true));
                }
                else
                {
                    sb.Append(commentText);
                }
                line += spanLines;
                i = end;
                atLineStart = false;
                continue;
            }

            // 8. Strings and quoted identifiers (copied verbatim so sentinels never trigger inside literals)
            if (TryScanQuotedLiteral(sql, i, dialect, out var literalEnd))
            {
                var literal = sql[i..literalEnd];
                sb.Append(literal);
                lastCodeChar = literal[^1];
                lastWordStart = -1;
                prevWordStart = -1;
                line += CountNewlines(literal);
                i = literalEnd;
                atLineStart = false;
                seenCode = true;
                seenSqlCode = true;
                continue;
            }

            var continuesWord = IsWordChar(ch) && lastWordStart >= 0 && lastWordEnd == sb.Length;
            if (IsWordChar(ch) && !continuesWord)
            {
                prevWordStart = lastWordStart;
                prevWordEnd = lastWordEnd;
                lastWordStart = sb.Length;
            }
            else if (!IsWordChar(ch))
            {
                lastWordStart = -1;
                prevWordStart = -1;
            }
            sb.Append(ch);
            lastCodeChar = ch;
            if (IsWordChar(ch)) lastWordEnd = sb.Length;
            i++;
            atLineStart = false;
            seenCode = true;
            seenSqlCode = ch != ';';
        }

        SqlFormatMetrics.AddWork(iter);

        return new SentinelMaskResult(
            sb.ToString(),
            prefix,
            entries,
            skippedSpans,
            directivesSeen,
            disabledRules,
            disabledRuleDirectives,
            profileOverride,
            protectedSpans);
    }

    private static bool IsWordChar(char c) => char.IsLetterOrDigit(c) || c is '_' or '@';

    // Words after which GoogleSQL expects an expression, a table or a name: what follows them is not after a complete
    // expression.
    private static readonly HashSet<string> OperandKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "ADD", "ALL", "ALTER", "AND", "ANY", "ARRAY", "AS", "ASSERT", "BEGIN", "BETWEEN", "BY", "CALL", "CASE", "CLONE",
        "CLUSTER", "COLUMN", "COPY", "CREATE", "DATA", "DECLARE", "DEFAULT", "DELETE", "DISTINCT", "DO", "DROP", "ELSE",
        "ELSEIF", "ESCAPE", "EXCEPT", "EXISTS", "FOR", "FROM", "FUNCTION", "GROUPS", "HAVING", "IF", "IMMEDIATE", "IN",
        "INSERT", "INTERSECT", "INTERVAL", "INTO", "IS", "JOIN", "LIKE", "LIMIT", "MERGE", "MODEL", "NOT", "OF", "OFFSET",
        "ON", "OR", "OVER", "PARTITION", "PROCEDURE", "QUALIFY", "RANGE", "RECURSIVE", "RENAME", "REPLACE", "RETURN",
        "RETURNS", "ROWS", "SCHEMA", "SELECT", "SET", "SNAPSHOT", "SOME", "STRUCT", "TABLE", "THEN", "TO", "TRUNCATE",
        "UNION", "UNTIL", "UPDATE", "USING", "VALUES", "VIEW", "WHEN", "WHERE", "WHILE", "WINDOW", "WITH"
    };

    // Words that start the next clause or condition, so a template before them ends the one before.
    private static readonly HashSet<string> ClauseEndKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "AND", "AS", "ASC", "CROSS", "DEFAULT", "DESC", "DO", "ELSE", "ELSEIF", "END", "EXCEPT", "FROM", "FULL", "GROUP", "HAVING", "INNER",
        "INTERSECT", "JOIN", "LEFT", "LIMIT", "OFFSET", "ON", "OR", "ORDER", "QUALIFY", "RIGHT", "THEN", "UNION", "USING", "WHEN",
        "WHERE", "WINDOW"
    };

    /// <summary>
    /// Whether code ending in <paramref name="last"/> (the word it ends, and the word before that, when it ends one) is a
    /// complete expression. A number after INTERVAL still needs its date part.
    /// </summary>
    // VALUE and ZONE are names too, keywords only in `SELECT AS VALUE` and `AT TIME ZONE`.
    private static bool CompletesExpression(char last, string? word, string? previousWord, string? thirdWord) =>
        last is ')' or ']' or '\'' or '"' or '`'
        || (IsWordChar(last) && word is not null && !OperandKeywords.Contains(word)
            && !(string.Equals(word, "VALUE", StringComparison.OrdinalIgnoreCase) && string.Equals(previousWord, "AS", StringComparison.OrdinalIgnoreCase)
                && thirdWord is not null && (string.Equals(thirdWord, "SELECT", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(thirdWord, "DISTINCT", StringComparison.OrdinalIgnoreCase) || string.Equals(thirdWord, "ALL", StringComparison.OrdinalIgnoreCase)))
            && !(string.Equals(word, "ZONE", StringComparison.OrdinalIgnoreCase) && string.Equals(previousWord, "TIME", StringComparison.OrdinalIgnoreCase)));

    /// <summary>
    /// Whether the masked text so far ends in <c>INTERVAL</c> and its count, an expression of any form (<c>INTERVAL 1</c>, <c>INTERVAL -n</c>,
    /// <c>INTERVAL t.days</c>, <c>INTERVAL (a + b)</c>, <c>INTERVAL f(x)</c>), so a template next is the date part.
    /// </summary>
    private static bool FollowsIntervalCount(StringBuilder sb)
    {
        // Counts are short: a scan that long is past any INTERVAL this template could follow.
        var floor = Math.Max(0, sb.Length - 4096);
        var depth = 0;
        var caseDepth = 0;
        var sawCount = false;
        // What lies just right of the scan at depth 0: nothing (an operator), a value, or a bracketed group.
        var right = 0;
        const int valueRight = 1, groupRight = 2;
        var i = sb.Length - 1;
        while (i >= floor)
        {
            var c = sb[i];
            if (c is '\n' or '\r') { i = SkipLineCommentBefore(sb, i); continue; }
            if (char.IsWhiteSpace(c)) { i--; continue; }
            if (c == '/' && i > 0 && sb[i - 1] == '*')
            {
                i -= 2;
                while (i > 0 && !(sb[i] == '*' && sb[i - 1] == '/')) i--;
                i -= 2;
                continue;
            }
            if (c is '\'' or '"' or '`')
            {
                i = SkipQuotedBackward(sb, i);
                if (depth > 0 || caseDepth > 0) continue;
                if (right != 0) return false;
                right = valueRight;
                sawCount = true;
                continue;
            }
            if (c is ')' or ']')
            {
                if (depth == 0 && caseDepth == 0 && right == valueRight) return false;
                depth++;
                i--;
                continue;
            }
            if (c is '(' or '[')
            {
                if (depth == 0) return false;
                if (--depth == 0 && caseDepth == 0) { right = groupRight; sawCount = true; }
                i--;
                continue;
            }
            if (depth > 0) { i--; continue; }
            if (c is ',' or ';' or '{' or '}') return false;
            if (IsWordChar(c) || c == '@')
            {
                var wordEnd = i + 1;
                while (i >= 0 && (IsWordChar(sb[i]) || sb[i] == '@')) i--;
                var word = sb.ToString(i + 1, wordEnd - i - 1);
                // A keyword after a `.` is a name (`t.end`, `t.day`).
                if (i >= 0 && sb[i] == '.') word = "_";
                if (caseDepth > 0)
                {
                    if (string.Equals(word, "END", StringComparison.OrdinalIgnoreCase)) caseDepth++;
                    else if (string.Equals(word, "CASE", StringComparison.OrdinalIgnoreCase) && --caseDepth == 0) { right = valueRight; sawCount = true; }
                    continue;
                }
                if (string.Equals(word, "INTERVAL", StringComparison.OrdinalIgnoreCase)) return sawCount;
                // The name of a call (`IF(a, 1, 7)`) or of an array (`a[OFFSET(0)]`).
                if (right == groupRight) { right = valueRight; continue; }
                if (right != 0) return false; // two values in a row: the later one is a date part or an alias
                if (string.Equals(word, "END", StringComparison.OrdinalIgnoreCase)) { caseDepth = 1; continue; }
                if (IntervalCountStopWords.Contains(word)) return false;
                right = valueRight;
                sawCount = true;
                continue;
            }
            right = 0;
            i--;
        }
        return false;
    }

    // From the closing quote at i, the index before the string's opening quote, past escaped quotes and triple quotes.
    private static int SkipQuotedBackward(StringBuilder sb, int i)
    {
        var q = sb[i];
        if (q != '`' && i >= 2 && sb[i - 1] == q && sb[i - 2] == q)
        {
            var k = i - 3;
            while (k >= 2 && !(sb[k] == q && sb[k - 1] == q && sb[k - 2] == q && !IsEscaped(sb, k - 2))) k--;
            return k - 3;
        }
        var j = i - 1;
        while (j >= 0 && !(sb[j] == q && !IsEscaped(sb, j))) j--;
        return j - 1;
    }

    private static bool IsEscaped(StringBuilder sb, int k)
    {
        var n = 0;
        while (k - 1 - n >= 0 && sb[k - 1 - n] == '\\') n++;
        return (n & 1) == 1;
    }

    // Words that are no part of an INTERVAL count: a date part ends the interval, and the rest end the expression.
    private static readonly HashSet<string> IntervalCountStopWords = new(StringComparer.OrdinalIgnoreCase)
    {
        "MICROSECOND", "MILLISECOND", "SECOND", "MINUTE", "HOUR", "DAY", "DAYOFWEEK", "DAYOFYEAR", "WEEK", "ISOWEEK", "MONTH",
        "QUARTER", "YEAR", "ISOYEAR", "TO", "AND", "OR", "NOT", "SELECT", "FROM", "WHERE", "ON", "HAVING", "QUALIFY", "WHEN",
        "THEN", "ELSE", "CASE", "END", "BY", "AS", "SET", "IN", "IS", "LIKE", "BETWEEN", "RETURN", "IF", "ELSEIF", "DO", "DEFAULT"
    };

    // From the line break at i, the index before the line comment that ends the line above it, or i - 1 when none does.
    private static int SkipLineCommentBefore(StringBuilder sb, int i)
    {
        var lineStart = i;
        while (lineStart > 0 && sb[lineStart - 1] is not ('\n' or '\r')) lineStart--;
        for (var k = lineStart; k < i; k++)
        {
            var c = sb[k];
            if (c is '\'' or '"' or '`')
            {
                var triple = c != '`' && k + 2 < i && sb[k + 1] == c && sb[k + 2] == c;
                k += triple ? 3 : 1;
                while (k < i && !(sb[k] == c && (!triple || (k + 2 < i && sb[k + 1] == c && sb[k + 2] == c))))
                    k += sb[k] == '\\' ? 2 : 1;
                if (triple) k += 2;
            }
            else if (c == '/' && k + 1 < i && sb[k + 1] == '*')
            {
                k += 2;
                while (k + 1 < i && !(sb[k] == '*' && sb[k + 1] == '/')) k++;
                k++;
            }
            else if (c == '#' || (c == '-' && k + 1 < i && sb[k + 1] == '-')) return k - 1;
        }
        return i - 1;
    }

    // The word before the one that starts at <paramref name="start"/>, past spaces.
    private static string? WordBefore(StringBuilder sb, int start)
    {
        var i = start - 1;
        while (i >= 0 && char.IsWhiteSpace(sb[i])) i--;
        var end = i + 1;
        while (i >= 0 && IsWordChar(sb[i])) i--;
        return end > i + 1 ? sb.ToString(i + 1, end - i - 1) : null;
    }

    /// <summary>
    /// Whether the code after a template that ends at <paramref name="start"/> ends a clause: the end of the script, a
    /// `;` or `)`, the keyword of the next clause or condition, a pipe, or another template, past spaces and comments.
    /// </summary>
    private static bool EndsClause(string sql, int start, SqlFormatDialect dialect, CancellationToken cancellationToken)
    {
        if (start < sql.Length && IsWordChar(sql[start])) return false;
        var i = start;
        while (i < sql.Length)
        {
            var ch = sql[i];
            // A `${...}` or `{{ ... }}` glued to this template is decided with it: the run ends a clause when what follows does.
            if (i == start && (ch == '$' || ch == '{') && i + 1 < sql.Length && sql[i + 1] == '{')
            {
                var close = ch == '$' ? FindBalancedBrace(sql, i + 1, cancellationToken) : sql.IndexOf("}}", i + 2, StringComparison.Ordinal) + 1;
                if (close <= i + 1) return true;
                start = i = close + 1;
                if (i < sql.Length && IsWordChar(sql[i])) return false;
                continue;
            }
            if (char.IsWhiteSpace(ch)) { i++; continue; }
            if ((ch == '-' && i + 1 < sql.Length && sql[i + 1] == '-') || (dialect == SqlFormatDialect.BigQuery && ch == '#'))
            {
                while (i < sql.Length && sql[i] != '\n') i++;
                continue;
            }
            if (ch == '/' && i + 1 < sql.Length && sql[i + 1] == '*')
            {
                var close = sql.IndexOf("*/", i + 2, StringComparison.Ordinal);
                if (close < 0) return true;
                i = close + 2;
                continue;
            }
            if (ch is ';' or ')' or ']') return true;
            if ((ch == '$' || ch == '{') && i + 1 < sql.Length && sql[i + 1] is '{' or '%' or '#') return true;
            if (ch == '|' && i + 1 < sql.Length && sql[i + 1] == '>') return true;
            if (!IsWordChar(ch)) return false;
            var wordEnd = i;
            while (wordEnd < sql.Length && IsWordChar(sql[wordEnd])) wordEnd++;
            return ClauseEndKeywords.Contains(sql[i..wordEnd]);
        }
        return true;
    }

    public static SentinelRestoreResult Restore(string formattedSql, SentinelMaskResult mask, CancellationToken cancellationToken = default)
    {
        if (mask.Entries.Count == 0)
            return new SentinelRestoreResult(formattedSql, AllRestored: true, MissingCount: 0);

        cancellationToken.ThrowIfCancellationRequested();
        var entries = mask.Entries;
        var prefix = mask.Prefix;

        long estimatedCapacity = formattedSql.Length;
        for (var k = 0; k < entries.Count; k++)
        {
            if ((k & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
            estimatedCapacity += entries[k].OriginalText.Length - entries[k].Token.Length;
        }
        var sb = new StringBuilder((int)Math.Clamp(estimatedCapacity, 16, 4_000_000));
        var seen = new bool[entries.Count];
        var cursor = 0;
        var foundCount = 0;
        var invalidCount = 0;
        var iter = 0;

        while (cursor < formattedSql.Length)
        {
            if ((++iter & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();

            var coreStart = formattedSql.IndexOf(prefix, cursor, StringComparison.Ordinal);
            if (coreStart < 0)
            {
                sb.Append(formattedSql.AsSpan(cursor));
                break;
            }

            var p = coreStart + prefix.Length;
            var kindStart = p;
            while (p < formattedSql.Length && formattedSql[p] is >= 'A' and <= 'Z') p++;
            var kindEnd = p;

            var valid = kindEnd > kindStart && p < formattedSql.Length && formattedSql[p] == '_';
            var id = -1;
            var coreEnd = p;
            if (valid)
            {
                p++; // skip '_'
                var idStart = p;
                long parsedId = 0;
                while (p < formattedSql.Length && char.IsAsciiDigit(formattedSql[p]))
                {
                    parsedId = parsedId * 10 + (formattedSql[p] - '0');
                    if (parsedId >= entries.Count) { valid = false; break; }
                    p++;
                }
                if (valid && p > idStart && p + 1 < formattedSql.Length && formattedSql[p] == '_' && formattedSql[p + 1] == '_')
                {
                    id = (int)parsedId;
                    coreEnd = p + 2;
                }
                else
                {
                    valid = false;
                }
            }

            var replaceStart = coreStart;
            var replaceEnd = coreEnd;
            if (valid)
            {
                var entry = entries[id];
                if (!formattedSql.AsSpan(kindStart, kindEnd - kindStart).Equals(entry.Kind, StringComparison.Ordinal) || seen[id])
                {
                    valid = false;
                }
                else if (entry.Token.StartsWith("/*", StringComparison.Ordinal))
                {
                    var wsStart = coreStart;
                    while (wsStart > cursor && formattedSql[wsStart - 1] is ' ' or '\t') wsStart--;
                    if (wsStart - 2 >= cursor && formattedSql[wsStart - 2] == '/' && formattedSql[wsStart - 1] == '*')
                        replaceStart = wsStart - 2;
                    else
                        valid = false;

                    var wsEnd = coreEnd;
                    while (wsEnd < formattedSql.Length && formattedSql[wsEnd] is ' ' or '\t') wsEnd++;
                    if (wsEnd + 2 <= formattedSql.Length && formattedSql[wsEnd] == '*' && formattedSql[wsEnd + 1] == '/')
                        replaceEnd = wsEnd + 2;
                    else
                        valid = false;
                }
                else if (entry.Token.StartsWith("--", StringComparison.Ordinal))
                {
                    var wsStart = coreStart;
                    while (wsStart > cursor && formattedSql[wsStart - 1] is ' ' or '\t') wsStart--;
                    if (wsStart - 2 >= cursor && formattedSql[wsStart - 2] == '-' && formattedSql[wsStart - 1] == '-')
                        replaceStart = wsStart - 2;
                    else if (wsStart - 1 >= cursor && formattedSql[wsStart - 1] == '#')
                        replaceStart = wsStart - 1;
                    else
                        valid = false;
                }

                if (valid)
                {
                    seen[id] = true;
                    foundCount++;
                    sb.Append(formattedSql.AsSpan(cursor, replaceStart - cursor));
                    sb.Append(entry.OriginalText);
                    cursor = replaceEnd;
                    continue;
                }
            }

            invalidCount++;
            var advanceTo = coreStart + prefix.Length;
            sb.Append(formattedSql.AsSpan(cursor, advanceTo - cursor));
            cursor = advanceTo;
        }

        SqlFormatMetrics.AddWork(iter + entries.Count);
        var missingCount = (entries.Count - foundCount) + invalidCount;
        return new SentinelRestoreResult(sb.ToString(), AllRestored: missingCount == 0, MissingCount: missingCount);
    }

    private static bool IsFollowedOnlyByRestOfLineTrivia(string sql, int pos, SqlFormatDialect dialect)
    {
        var p = pos;
        while (p < sql.Length && sql[p] is ' ' or '\t') p++;
        if (p >= sql.Length) return true;
        if (sql[p] is '\r' or '\n') return true;
        if (sql[p] == '-' && p + 1 < sql.Length && sql[p + 1] == '-') return true;
        if (dialect == SqlFormatDialect.BigQuery && sql[p] == '#') return true;
        return false;
    }

    private static string ChooseCollisionFreePrefix(string sql)
    {
        for (var n = 0; ; n++)
        {
            var candidate = $"__VARIA_FMT_S{n}_";
            if (!sql.Contains(candidate, StringComparison.OrdinalIgnoreCase))
                return candidate;
        }
    }

    internal static bool IsBigQueryDialectPrefix(string commentText) =>
        MatchesDialectPrefix(commentText, "#standardsql")
        || MatchesDialectPrefix(commentText, "#legacysql");

    private static bool MatchesDialectPrefix(string text, string prefix) =>
        text.Length >= prefix.Length
        && text.AsSpan(0, prefix.Length).Equals(prefix, StringComparison.OrdinalIgnoreCase)
        && (text.Length == prefix.Length || (!char.IsLetterOrDigit(text[prefix.Length]) && text[prefix.Length] != '_'));

    private static bool IsVariaMagicCommentBody(string trimmedBody) =>
        trimmedBody.StartsWith("#Name", StringComparison.OrdinalIgnoreCase)
        || trimmedBody.StartsWith("#Dialect", StringComparison.OrdinalIgnoreCase);

    private static bool TryParseFmtDirective(string trimmedBody, out string kind, out string? arg)
    {
        kind = string.Empty;
        arg = null;
        if (!trimmedBody.StartsWith("fmt:", StringComparison.OrdinalIgnoreCase)) return false;
        var rest = trimmedBody[4..].Trim();
        if (rest.Equals("off", StringComparison.OrdinalIgnoreCase))
        {
            kind = "off";
            return true;
        }
        if (rest.Equals("on", StringComparison.OrdinalIgnoreCase))
        {
            kind = "on";
            return true;
        }
        if (rest.Equals("skip", StringComparison.OrdinalIgnoreCase))
        {
            kind = "skip";
            return true;
        }
        if (rest.StartsWith("off=", StringComparison.OrdinalIgnoreCase))
        {
            var ruleName = rest[4..].Trim();
            if (ruleName.Length is >= 1 and <= 64)
            {
                kind = "offRule";
                arg = ruleName;
                return true;
            }
        }
        if (rest.StartsWith("profile=", StringComparison.OrdinalIgnoreCase))
        {
            var profileName = rest[8..].Trim();
            if (profileName.Length is >= 1 and <= 64)
            {
                kind = "profile";
                arg = profileName;
                return true;
            }
        }
        return false;
    }

    /// <summary>
    /// Finds the matching <c>-- fmt: on</c> line while skipping quoted strings and block comments
    /// and tracking nested <c>-- fmt: off</c> depth.
    /// </summary>
    private static (int EndOffset, int EndLine) FindFmtOnEnd(
        string sql,
        int afterOffLineEnd,
        int offLine,
        SqlFormatDialect dialect,
        CancellationToken cancellationToken)
    {
        var pos = afterOffLineEnd;
        var line = offLine;
        var depth = 1;
        var iter = 0;

        while (pos < sql.Length)
        {
            if ((++iter & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();

            var ch = sql[pos];
            if (ch == '\r')
            {
                pos += (pos + 1 < sql.Length && sql[pos + 1] == '\n') ? 2 : 1;
                line++;
                continue;
            }
            if (ch == '\n')
            {
                pos++;
                line++;
                continue;
            }

            // Skip strings & quoted identifiers so `-- fmt: on` inside a literal never closes the span.
            if (TryScanQuotedLiteral(sql, pos, dialect, out var litEnd))
            {
                line += CountNewlines(sql.AsSpan(pos, litEnd - pos));
                pos = litEnd;
                continue;
            }

            // Skip block comments so `/* -- fmt: on */` never closes the span.
            if (ch == '/' && pos + 1 < sql.Length && sql[pos + 1] == '*')
            {
                var blockEnd = ScanBlockComment(sql, pos, nested: dialect == SqlFormatDialect.Tsql);
                line += CountNewlines(sql.AsSpan(pos, blockEnd - pos));
                pos = blockEnd;
                continue;
            }

            // Check real line comments (`--` or `#` on BigQuery) for nested `fmt: off` / matching `fmt: on`.
            if ((ch == '-' && pos + 1 < sql.Length && sql[pos + 1] == '-')
                || (dialect == SqlFormatDialect.BigQuery && ch == '#'))
            {
                var markerLen = ch == '#' ? 1 : 2;
                var lineEnd = FindLineEnd(sql, pos);
                var body = sql[(pos + markerLen)..lineEnd].Trim();
                if (TryParseFmtDirective(body, out var kind, out _))
                {
                    if (kind == "off") depth++;
                    else if (kind == "on")
                    {
                        depth--;
                        if (depth == 0) return (lineEnd, line);
                    }
                }
                pos = lineEnd;
                continue;
            }

            pos++;
        }

        return (sql.Length, line);
    }

    private static (int EndOffset, int EndLine) FindFmtSkipEnd(
        string sql,
        int afterSkipLineEnd,
        int skipLine,
        SqlFormatDialect dialect,
        CancellationToken cancellationToken)
    {
        var pos = afterSkipLineEnd;
        var line = skipLine;
        if (pos < sql.Length && sql[pos] == '\r') { pos += (pos + 1 < sql.Length && sql[pos + 1] == '\n') ? 2 : 1; line++; }
        else if (pos < sql.Length && sql[pos] == '\n') { pos++; line++; }
        else return (pos, line);

        while (pos < sql.Length)
        {
            var le = FindLineEnd(sql, pos);
            if (!string.IsNullOrWhiteSpace(sql[pos..le])) break;
            pos = le;
            if (pos < sql.Length && sql[pos] == '\r') { pos += (pos + 1 < sql.Length && sql[pos + 1] == '\n') ? 2 : 1; line++; }
            else if (pos < sql.Length && sql[pos] == '\n') { pos++; line++; }
            else return (pos, line);
        }

        var sawContent = false;
        var iter = 0;
        while (pos < sql.Length)
        {
            if ((++iter & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();

            var ch = sql[pos];
            if (ch is '\r' or '\n')
            {
                var nextPos = pos + (ch == '\r' && pos + 1 < sql.Length && sql[pos + 1] == '\n' ? 2 : 1);
                var nextEnd = FindLineEnd(sql, nextPos);
                var nextTrimmed = nextPos < sql.Length ? sql[nextPos..nextEnd].Trim() : string.Empty;
                if (sawContent && (nextTrimmed.Length == 0 || (dialect == SqlFormatDialect.Tsql && nextTrimmed.Equals("GO", StringComparison.OrdinalIgnoreCase))))
                {
                    return (pos, line);
                }
                pos = nextPos;
                line++;
                continue;
            }
            if (TryScanQuotedLiteral(sql, pos, dialect, out var litEnd))
            {
                line += CountNewlines(sql.AsSpan(pos, litEnd - pos));
                pos = litEnd;
                sawContent = true;
                continue;
            }
            if (ch == '-' && pos + 1 < sql.Length && sql[pos + 1] == '-')
            {
                pos = FindLineEnd(sql, pos);
                continue;
            }
            if (dialect == SqlFormatDialect.BigQuery && ch == '#')
            {
                pos = FindLineEnd(sql, pos);
                continue;
            }
            if (ch == '/' && pos + 1 < sql.Length && sql[pos + 1] == '*')
            {
                var end = ScanBlockComment(sql, pos, dialect == SqlFormatDialect.Tsql);
                line += CountNewlines(sql.AsSpan(pos, end - pos));
                pos = end;
                continue;
            }
            if (ch == ';')
            {
                return (pos + 1, line);
            }
            if (!char.IsWhiteSpace(ch))
            {
                sawContent = true;
            }
            pos++;
        }
        return (sql.Length, line);
    }

    private static bool TryMatchDataformBlock(string sql, int start, out int endOffset, out int lineCount, CancellationToken cancellationToken)
    {
        endOffset = start;
        lineCount = 0;
        ReadOnlySpan<string> keywords = ["config", "js", "pre_operations", "post_operations"];
        string? matched = null;
        foreach (var kw in keywords)
        {
            if (start + kw.Length <= sql.Length
                && sql.AsSpan(start, kw.Length).Equals(kw, StringComparison.Ordinal)
                && (start + kw.Length == sql.Length || !IsIdentChar(sql[start + kw.Length])))
            {
                matched = kw;
                break;
            }
        }
        if (matched is null) return false;

        var pos = start + matched.Length;
        while (pos < sql.Length && sql[pos] is ' ' or '\t' or '\r' or '\n') pos++;
        if (pos >= sql.Length || sql[pos] != '{') return false;

        var close = FindBalancedBrace(sql, pos, cancellationToken);
        if (close < 0) return false;
        endOffset = close + 1;
        lineCount = CountNewlines(sql.AsSpan(start, endOffset - start));
        return true;
    }

    private static int FindSimpleCloseParen(string sql, int start)
    {
        for (var i = start; i < sql.Length; i++)
        {
            var ch = sql[i];
            if (ch == ')') return i;
            if (ch is '\r' or '\n' or '(' or ';') return -1;
        }
        return -1;
    }

    private static int FindBalancedBrace(string sql, int openBraceIdx, CancellationToken cancellationToken)
    {
        var depth = 0;
        var i = openBraceIdx;
        var iter = 0;
        while (i < sql.Length)
        {
            if ((++iter & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
            var ch = sql[i];
            if (ch is '\'' or '"' or '`')
            {
                var quote = ch;
                i++;
                while (i < sql.Length && sql[i] != quote)
                {
                    if (sql[i] == '\\' && i + 1 < sql.Length) i += 2;
                    else i++;
                }
                if (i < sql.Length) i++;
                continue;
            }
            if (ch == '/' && i + 1 < sql.Length && sql[i + 1] == '/')
            {
                i = FindLineEnd(sql, i);
                continue;
            }
            if (ch == '/' && i + 1 < sql.Length && sql[i + 1] == '*')
            {
                var end = sql.IndexOf("*/", i + 2, StringComparison.Ordinal);
                i = end < 0 ? sql.Length : end + 2;
                continue;
            }
            if (ch == '{') depth++;
            else if (ch == '}')
            {
                depth--;
                if (depth == 0) return i;
            }
            i++;
        }
        return -1;
    }

    private static int ScanBlockComment(string sql, int start, bool nested)
    {
        var depth = 1;
        var i = start + 2;
        while (i < sql.Length && depth > 0)
        {
            if (nested && sql[i] == '/' && i + 1 < sql.Length && sql[i + 1] == '*')
            {
                depth++;
                i += 2;
            }
            else if (sql[i] == '*' && i + 1 < sql.Length && sql[i + 1] == '/')
            {
                depth--;
                i += 2;
            }
            else
            {
                i++;
            }
        }
        return i;
    }

    private static bool TryScanQuotedLiteral(string sql, int i, SqlFormatDialect dialect, out int end)
    {
        end = i;
        var ch = sql[i];

        if (dialect == SqlFormatDialect.Tsql)
        {
            if ((ch is 'N' or 'n') && i + 1 < sql.Length && sql[i + 1] == '\'')
            {
                end = ScanDoubledQuote(sql, i + 1, '\'');
                return true;
            }
            if (ch == '\'') { end = ScanDoubledQuote(sql, i, '\''); return true; }
            if (ch == '"') { end = ScanDoubledQuote(sql, i, '"'); return true; }
            if (ch == '[') { end = ScanDoubledQuote(sql, i, ']'); return true; }
            return false;
        }

        var prefixLen = 0;
        var isRaw = false;
        if (ch is 'r' or 'R' or 'b' or 'B')
        {
            if (i + 1 < sql.Length && sql[i + 1] is '\'' or '"')
            {
                prefixLen = 1;
                isRaw = ch is 'r' or 'R';
            }
            else if (i + 2 < sql.Length
                && ((ch is 'r' or 'R' && sql[i + 1] is 'b' or 'B') || (ch is 'b' or 'B' && sql[i + 1] is 'r' or 'R'))
                && sql[i + 2] is '\'' or '"')
            {
                prefixLen = 2;
                isRaw = true;
            }
        }

        var quoteStart = i + prefixLen;
        if (quoteStart < sql.Length && sql[quoteStart] is '\'' or '"')
        {
            var q = sql[quoteStart];
            var triple = quoteStart + 2 < sql.Length && sql[quoteStart + 1] == q && sql[quoteStart + 2] == q;
            end = ScanBqString(sql, quoteStart, q, triple, isRaw);
            return true;
        }

        if (ch == '`')
        {
            var pos = i + 1;
            while (pos < sql.Length)
            {
                if (sql[pos] == '\\' && pos + 1 < sql.Length) { pos += 2; continue; }
                if (sql[pos] == '`') { pos++; break; }
                pos++;
            }
            end = pos;
            return true;
        }

        return false;
    }

    private static int ScanDoubledQuote(string sql, int start, char closeChar)
    {
        var i = start + 1;
        while (i < sql.Length)
        {
            if (sql[i] == closeChar)
            {
                if (i + 1 < sql.Length && sql[i + 1] == closeChar) { i += 2; continue; }
                return i + 1;
            }
            i++;
        }
        return sql.Length;
    }

    private static int ScanBqString(string sql, int quoteStart, char q, bool triple, bool isRaw)
    {
        var i = quoteStart + (triple ? 3 : 1);
        while (i < sql.Length)
        {
            if (sql[i] == '\\' && i + 1 < sql.Length)
            {
                _ = isRaw;
                i += 2;
                continue;
            }
            if (triple)
            {
                if (sql[i] == q && i + 2 < sql.Length && sql[i + 1] == q && sql[i + 2] == q)
                    return i + 3;
            }
            else if (sql[i] == q)
            {
                return i + 1;
            }
            i++;
        }
        return sql.Length;
    }

    private static int FindLineEnd(string sql, int start)
    {
        var i = start;
        while (i < sql.Length && sql[i] is not ('\r' or '\n')) i++;
        return i;
    }

    private static int CountNewlines(ReadOnlySpan<char> text)
    {
        var count = 0;
        for (var i = 0; i < text.Length; i++)
        {
            if (text[i] == '\r')
            {
                count++;
                if (i + 1 < text.Length && text[i + 1] == '\n') i++;
            }
            else if (text[i] == '\n')
            {
                count++;
            }
        }
        return count;
    }

    private static bool IsIdentChar(char c) => char.IsLetterOrDigit(c) || c == '_';
}

internal static class SqlFormatMetrics
{
    [ThreadStatic]
    private static long workUnits;

    public static void Reset() => workUnits = 0;
    public static void AddWork(long units) => workUnits += units;
    public static void SetWork(long units) => workUnits = units;
    public static long CurrentWorkUnits => workUnits;
}
