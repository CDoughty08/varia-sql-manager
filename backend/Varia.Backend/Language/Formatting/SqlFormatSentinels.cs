using System.Text;

namespace Varia.Backend.Language.Formatting;

internal sealed record SentinelEntry(
    string Token,
    string OriginalText,
    string Kind,
    int StartLine,
    int EndLine,
    bool IsProtectedSpan);

internal sealed record SentinelMaskResult(
    string MaskedSql,
    string Prefix,
    IReadOnlyList<SentinelEntry> Entries,
    IReadOnlyList<FormatSqlSkippedSpan> SkippedSpans,
    IReadOnlyList<string> DirectivesSeen,
    IReadOnlySet<string> DisabledRules,
    string? ProfileOverrideDirective,
    IReadOnlyList<string> ProtectedSpans);

internal sealed record SentinelRestoreResult(
    string RestoredSql,
    bool AllRestored,
    int MissingCount);

/// <summary>
/// Reversible pre-parse sentinel pass that runs BEFORE <see cref="SqlScript.Parse"/>.
/// Masks SQLCMD directives/variables, Jinja/dbt templates, Dataform blocks/interpolations,
/// dynamic <c>-- fmt: off</c> / <c>-- fmt: on</c> / <c>-- fmt: skip</c> spans, and Varia
/// <c>#Name</c> / <c>#Dialect</c> magic comments using collision-free sentinels.
/// </summary>
internal static class SqlFormatSentinels
{
    private const int CancelCheckMask = 4095;

    public static SentinelMaskResult Mask(string sql, SqlFormatDialect dialect, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var prefix = ChooseCollisionFreePrefix(sql);
        var entries = new List<SentinelEntry>();
        var skippedSpans = new List<FormatSqlSkippedSpan>();
        var directivesSeen = new List<string>();
        var disabledRules = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var protectedSpans = new List<string>();
        string? profileOverride = null;

        var sb = new StringBuilder(sql.Length + 64);
        var i = 0;
        var line = 1;
        var atLineStart = true;
        var iter = 0;

        string AddEntry(string kind, string original, int startLine, int endLine, bool isCommentWrapped, bool isBlockWrapped, bool isProtected)
        {
            var id = entries.Count;
            var core = $"{prefix}{kind}_{id}__";
            var token = isBlockWrapped ? $"/* {core} */"
                : isCommentWrapped ? $"-- {core}"
                : core;
            entries.Add(new SentinelEntry(token, original, kind, startLine, endLine, isProtected));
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
                sb.Append(AddEntry("CMD", original, line, line, isCommentWrapped: true, isBlockWrapped: false, isProtected: true));
                i = lineEnd;
                atLineStart = false;
                continue;
            }

            // 2. Dataform top-level blocks: `config { ... }`, `js { ... }`, `pre_operations { ... }`, `post_operations { ... }`
            if (atLineStart && TryMatchDataformBlock(sql, i, out var dfEnd, out var dfLines))
            {
                var original = sql[i..dfEnd];
                sb.Append(AddEntry("DFB", original, line, line + dfLines, isCommentWrapped: false, isBlockWrapped: true, isProtected: true));
                line += dfLines;
                i = dfEnd;
                atLineStart = false;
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
                    var isBlock = kindChar is '#' or '%';
                    sb.Append(AddEntry(kind, original, line, line + spanLines, isCommentWrapped: false, isBlockWrapped: isBlock, isProtected: true));
                    line += spanLines;
                    i = end;
                    atLineStart = false;
                    continue;
                }
            }

            // 4. SQLCMD inline variable `$(VarName)` (T-SQL)
            if (dialect == SqlFormatDialect.Tsql && ch == '$' && i + 1 < sql.Length && sql[i + 1] == '(')
            {
                var closeIdx = FindSimpleCloseParen(sql, i + 2);
                if (closeIdx > i + 2)
                {
                    var original = sql[i..(closeIdx + 1)];
                    sb.Append(AddEntry("VAR", original, line, line, isCommentWrapped: false, isBlockWrapped: false, isProtected: true));
                    i = closeIdx + 1;
                    atLineStart = false;
                    continue;
                }
            }

            // 5. Dataform `${ ... }` interpolation
            if (ch == '$' && i + 1 < sql.Length && sql[i + 1] == '{')
            {
                var closeIdx = FindBalancedBrace(sql, i + 1);
                if (closeIdx > i + 1)
                {
                    var original = sql[i..(closeIdx + 1)];
                    var spanLines = CountNewlines(original);
                    sb.Append(AddEntry("DFE", original, line, line + spanLines, isCommentWrapped: false, isBlockWrapped: false, isProtected: true));
                    line += spanLines;
                    i = closeIdx + 1;
                    atLineStart = false;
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

                // 6a. Varia magic comments `#Name` / `#Dialect` — unconditionally protected verbatim.
                if (IsVariaMagicCommentBody(body))
                {
                    sb.Append(AddEntry("VM", commentText, line, line, isCommentWrapped: true, isBlockWrapped: false, isProtected: true));
                    i = lineEnd;
                    atLineStart = false;
                    continue;
                }

                // 6b. Formatting directives: `fmt: off`, `fmt: on`, `fmt: skip`, `fmt: off=<rule>`, `fmt: profile=<Name>`
                if (TryParseFmtDirective(body, out var directiveKind, out var directiveArg))
                {
                    if (directiveKind == "off")
                    {
                        directivesSeen.Add("fmt: off");
                        var (offEnd, offEndLine) = FindFmtOnEnd(sql, lineEnd, line, dialect, cancellationToken);
                        var original = sql[i..offEnd];
                        // Emit as block comment so trailing SQL on the closing line is never swallowed.
                        sb.Append(AddEntry("OFF", original, line, offEndLine, isCommentWrapped: false, isBlockWrapped: true, isProtected: true));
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
                        sb.Append(AddEntry("SKIP", original, line, skipEndLine, isCommentWrapped: false, isBlockWrapped: true, isProtected: true));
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
                    sb.Append(AddEntry("VM", commentText, line, line + spanLines, isCommentWrapped: false, isBlockWrapped: true, isProtected: true));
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
                line += CountNewlines(literal);
                i = literalEnd;
                atLineStart = false;
                continue;
            }

            sb.Append(ch);
            i++;
            atLineStart = false;
        }

        return new SentinelMaskResult(
            sb.ToString(),
            prefix,
            entries,
            skippedSpans,
            directivesSeen,
            disabledRules,
            profileOverride,
            protectedSpans);
    }

    public static SentinelRestoreResult Restore(string formattedSql, SentinelMaskResult mask, CancellationToken cancellationToken = default)
    {
        if (mask.Entries.Count == 0)
            return new SentinelRestoreResult(formattedSql, AllRestored: true, MissingCount: 0);

        var result = formattedSql;
        var missing = 0;

        for (var idx = mask.Entries.Count - 1; idx >= 0; idx--)
        {
            if ((idx & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();

            var entry = mask.Entries[idx];
            var pos = result.IndexOf(entry.Token, StringComparison.Ordinal);
            if (pos < 0)
            {
                var core = $"{mask.Prefix}{entry.Kind}_{idx}__";
                if (!TryReplaceSentinelByCore(ref result, core, entry.OriginalText, entry.Token.StartsWith("--", StringComparison.Ordinal), entry.Token.StartsWith("/*", StringComparison.Ordinal)))
                {
                    missing++;
                }
                continue;
            }
            var second = result.IndexOf(entry.Token, pos + entry.Token.Length, StringComparison.Ordinal);
            if (second >= 0)
            {
                missing++;
                continue;
            }
            result = string.Concat(result.AsSpan(0, pos), entry.OriginalText, result.AsSpan(pos + entry.Token.Length));
        }

        var leftover = result.Contains(mask.Prefix, StringComparison.Ordinal);
        return new SentinelRestoreResult(result, AllRestored: missing == 0 && !leftover, MissingCount: missing + (leftover ? 1 : 0));
    }

    private static bool TryReplaceSentinelByCore(ref string text, string core, string replacement, bool isLineComment, bool isBlockComment)
    {
        var idx = text.IndexOf(core, StringComparison.Ordinal);
        if (idx < 0) return false;
        if (text.IndexOf(core, idx + core.Length, StringComparison.Ordinal) >= 0) return false;

        var start = idx;
        var end = idx + core.Length;
        if (isLineComment)
        {
            while (start > 0 && text[start - 1] is ' ' or '\t') start--;
            if (start >= 2 && text[start - 2] == '-' && text[start - 1] == '-') start -= 2;
            else if (start >= 1 && text[start - 1] == '#') start -= 1;
            else return false;
        }
        else if (isBlockComment)
        {
            while (start > 0 && text[start - 1] is ' ' or '\t') start--;
            if (start >= 2 && text[start - 2] == '/' && text[start - 1] == '*') start -= 2;
            else return false;
            while (end < text.Length && text[end] is ' ' or '\t') end++;
            if (end + 2 <= text.Length && text[end] == '*' && text[end + 1] == '/') end += 2;
            else return false;
        }
        text = string.Concat(text.AsSpan(0, start), replacement, text.AsSpan(end));
        return true;
    }

    private static string ChooseCollisionFreePrefix(string sql)
    {
        for (var n = 0; ; n++)
        {
            var candidate = $"__VARIA_FMT_S{n}_";
            if (!sql.Contains(candidate, StringComparison.Ordinal))
                return candidate;
        }
    }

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
                line += CountNewlines(sql[pos..litEnd]);
                pos = litEnd;
                continue;
            }

            // Skip block comments so `/* -- fmt: on */` never closes the span.
            if (ch == '/' && pos + 1 < sql.Length && sql[pos + 1] == '*')
            {
                var blockEnd = ScanBlockComment(sql, pos, nested: dialect == SqlFormatDialect.Tsql);
                line += CountNewlines(sql[pos..blockEnd]);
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
                line += CountNewlines(sql[pos..litEnd]);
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
                line += CountNewlines(sql[pos..end]);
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

    private static bool TryMatchDataformBlock(string sql, int start, out int endOffset, out int lineCount)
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

        var close = FindBalancedBrace(sql, pos);
        if (close < 0) return false;
        endOffset = close + 1;
        lineCount = CountNewlines(sql[start..endOffset]);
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

    private static int FindBalancedBrace(string sql, int openBraceIdx)
    {
        var depth = 0;
        var i = openBraceIdx;
        while (i < sql.Length)
        {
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

    private static int CountNewlines(string text)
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
