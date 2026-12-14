using System.Text;
using Microsoft.SqlServer.TransactSql.ScriptDom;

namespace Varia.Backend.Language.Formatting.TsqlFormatterRules;

internal sealed record TsqlCommentInfo(
    int TokenIndex,
    string FormattedText,
    bool IsLineComment,
    bool IsSentinel,
    int BlankLinesBefore,
    int BlankLinesAfter);

/// <summary>
/// Tracks comments, blank lines, and sentinels over ScriptDom's <see cref="TSqlParserToken"/> stream
/// so that NO comment or sentinel token is ever dropped, duplicated, or corrupted.
/// </summary>
internal sealed class TsqlTokenStream
{
    private readonly IList<TSqlParserToken> tokens;
    private readonly SqlFormatResolvedOptions options;
    private readonly FormatEnabledClasses classes;
    private readonly IReadOnlySet<string> disabledRules;
    private readonly string sentinelPrefix;
    private readonly List<DeclaredTokenEdit> declaredEdits;
    private readonly bool[] consumedComments;
    private readonly List<int> consumedUndoLog = [];

    public TsqlTokenStream(
        IList<TSqlParserToken> tokens,
        SqlFormatResolvedOptions options,
        FormatEnabledClasses classes,
        IReadOnlySet<string> disabledRules,
        string sentinelPrefix,
        List<DeclaredTokenEdit> declaredEdits)
    {
        this.tokens = tokens;
        this.options = options;
        this.classes = classes;
        this.disabledRules = disabledRules;
        this.sentinelPrefix = sentinelPrefix;
        this.declaredEdits = declaredEdits;
        consumedComments = new bool[tokens.Count];
    }

    public int Count => tokens.Count;

    public int SnapshotConsumedComments() => consumedUndoLog.Count;

    public void RestoreConsumedComments(int watermark)
    {
        while (consumedUndoLog.Count > watermark)
        {
            var last = consumedUndoLog.Count - 1;
            consumedComments[consumedUndoLog[last]] = false;
            consumedUndoLog.RemoveAt(last);
        }
    }

    public List<TsqlCommentInfo> TakeLeadingComments(int startIdx, int endExclusive) => TakeCommentsInRange(startIdx, endExclusive);

    public int FindWordTokenIndex(string word, int startIdx, int endInclusive)
    {
        var hi = Math.Min(endInclusive, tokens.Count - 1);
        for (var i = Math.Max(0, startIdx); i <= hi; i++)
        {
            var tok = tokens[i];
            if (IsTrivia(tok.TokenType) || IsComment(tok.TokenType)) continue;
            if (tok.Text is not null && tok.Text.Equals(word, StringComparison.OrdinalIgnoreCase))
                return i;
        }
        return -1;
    }
    public TSqlParserToken this[int index] => tokens[index];

    public static bool IsComment(TSqlTokenType type) =>
        type is TSqlTokenType.SingleLineComment or TSqlTokenType.MultilineComment;

    public static bool IsTrivia(TSqlTokenType type) =>
        type is TSqlTokenType.WhiteSpace or TSqlTokenType.EndOfFile;

    public bool IsSentinelToken(TSqlParserToken tok) =>
        !string.IsNullOrEmpty(sentinelPrefix)
        && !string.IsNullOrEmpty(tok.Text)
        && tok.Text.Contains(sentinelPrefix, StringComparison.Ordinal);

    public bool IsCommentConsumed(int index) =>
        index >= 0 && index < consumedComments.Length && consumedComments[index];

    public void MarkCommentConsumed(int index)
    {
        if (index >= 0 && index < consumedComments.Length && !consumedComments[index])
        {
            consumedComments[index] = true;
            consumedUndoLog.Add(index);
        }
    }

    public bool HasNewlineBetween(int leftTokIdx, int rightTokIdx)
    {
        if (leftTokIdx < 0 || rightTokIdx <= leftTokIdx) return false;
        var end = Math.Min(rightTokIdx, tokens.Count);
        for (var i = leftTokIdx + 1; i < end; i++)
        {
            var text = tokens[i].Text;
            if (text is not null && text.IndexOf('\n') >= 0) return true;
        }
        return false;
    }

    public int CountBlankLinesBetween(int leftTokIdx, int rightTokIdx)
    {
        if (leftTokIdx < 0 || rightTokIdx <= leftTokIdx) return 0;
        var newlines = 0;
        var end = Math.Min(rightTokIdx, tokens.Count);
        for (var i = leftTokIdx + 1; i < end; i++)
        {
            var t = tokens[i];
            if (t.TokenType == TSqlTokenType.WhiteSpace && t.Text is not null)
            {
                newlines += CountNewlines(t.Text);
            }
            else if (IsComment(t.TokenType))
            {
                // Comments break direct blank-line counting between code tokens
                newlines = 0;
            }
        }
        return Math.Max(0, newlines - 1);
    }

    public bool HasCommentsInRange(int startIdx, int endIdx)
    {
        var lo = Math.Max(0, startIdx);
        var hi = Math.Min(tokens.Count - 1, endIdx);
        for (var i = lo; i <= hi; i++)
        {
            if (IsComment(tokens[i].TokenType) && !consumedComments[i])
                return true;
        }
        return false;
    }

    public bool HasLineCommentInRange(int startIdx, int endIdx)
    {
        var lo = Math.Max(0, startIdx);
        var hi = Math.Min(tokens.Count - 1, endIdx);
        for (var i = lo; i <= hi; i++)
        {
            if (tokens[i].TokenType == TSqlTokenType.SingleLineComment && !consumedComments[i])
                return true;
        }
        return false;
    }

    /// <summary>Extracts exact raw text across token indices <c>[startIdx..endIdx]</c>.</summary>
    public string GetRawSlice(int startIdx, int endIdx)
    {
        if (startIdx < 0 || endIdx < startIdx || startIdx >= tokens.Count) return string.Empty;
        var hi = Math.Min(endIdx, tokens.Count - 1);
        var sb = new StringBuilder();
        for (var i = startIdx; i <= hi; i++)
        {
            var t = tokens[i];
            if (t.TokenType != TSqlTokenType.EndOfFile && t.Text is not null)
                sb.Append(t.Text);
        }
        return sb.ToString();
    }

    /// <summary>
    /// Collects all unconsumed comments strictly inside <c>[fromIdx..beforeIdx)</c> in source order
    /// and marks them consumed.
    /// </summary>
    public List<TsqlCommentInfo> TakeCommentsInRange(int fromIdx, int beforeIdx)
    {
        var list = new List<TsqlCommentInfo>();
        var lo = Math.Max(0, fromIdx);
        var hi = Math.Min(beforeIdx, tokens.Count);
        for (var i = lo; i < hi; i++)
        {
            if (!IsComment(tokens[i].TokenType) || consumedComments[i]) continue;
            MarkCommentConsumed(i);
            var blankBefore = CountBlankLinesImmediatelyBefore(i);
            var blankAfter = CountBlankLinesImmediatelyAfter(i);
            var isStandaloneOrEol = IsStandaloneOrLineEndComment(i);
            var formatted = FormatCommentToken(tokens[i], allowStyleConversion: isStandaloneOrEol);
            var isLine = formatted.StartsWith("--", StringComparison.Ordinal);
            list.Add(new TsqlCommentInfo(i, formatted, isLine, IsSentinelToken(tokens[i]), blankBefore, blankAfter));
        }
        return list;
    }

    /// <summary>
    /// Checks if there is an unconsumed comment on the SAME line immediately after <paramref name="afterTokIdx"/>
    /// (before any newline or code token). If found, marks it consumed and returns it.
    /// </summary>
    public TsqlCommentInfo? TryTakeTrailingLineComment(int afterTokIdx, int stopBeforeIdx = int.MaxValue)
    {
        if (afterTokIdx < 0) return null;
        var limit = Math.Min(stopBeforeIdx, tokens.Count);
        for (var i = afterTokIdx + 1; i < limit; i++)
        {
            var tok = tokens[i];
            if (tok.TokenType == TSqlTokenType.EndOfFile) break;
            if (tok.TokenType == TSqlTokenType.WhiteSpace)
            {
                if (tok.Text is not null && tok.Text.IndexOf('\n') >= 0) break;
                continue;
            }
            if (IsComment(tok.TokenType))
            {
                if (consumedComments[i]) continue;
                // Only take a trailing comment if nothing else (no code token) follows on the same line!
                if (!HasCodeOnSameLineAfter(i))
                {
                    MarkCommentConsumed(i);
                    var formatted = FormatCommentToken(tok, allowStyleConversion: true);
                    var isLine = formatted.StartsWith("--", StringComparison.Ordinal);
                    return new TsqlCommentInfo(i, formatted, isLine, IsSentinelToken(tok), 0, CountBlankLinesImmediatelyAfter(i));
                }
                break;
            }
            break;
        }
        return null;
    }

    /// <summary>
    /// Takes an inline block comment immediately following <paramref name="afterTokIdx"/> (before the next item's
    /// code token), even when more items follow on the same line (e.g. <c>IN (1 /* a */, 2, 3)</c>).
    /// </summary>
    public TsqlCommentInfo? TryTakeInlineBlockComment(int afterTokIdx, int stopBeforeIdx)
    {
        if (afterTokIdx < 0) return null;
        var limit = Math.Min(stopBeforeIdx, tokens.Count);
        for (var i = afterTokIdx + 1; i < limit; i++)
        {
            var tok = tokens[i];
            if (tok.TokenType == TSqlTokenType.EndOfFile) break;
            if (tok.TokenType == TSqlTokenType.WhiteSpace) continue;
            if (tok.TokenType == TSqlTokenType.MultilineComment)
            {
                if (consumedComments[i]) continue;
                MarkCommentConsumed(i);
                var formatted = FormatCommentToken(tok, allowStyleConversion: false);
                return new TsqlCommentInfo(i, formatted, IsLineComment: false, IsSentinelToken(tok), 0, 0);
            }
            break;
        }
        return null;
    }

    /// <summary>
    /// Takes a trailing end-of-line comment after <paramref name="itemLastTok"/>, stepping over an optional
    /// same-line trailing comma (e.g. <c>a = 1, -- note</c> or <c>@p INT, /* note */</c>).
    /// </summary>
    public TsqlCommentInfo? TryTakeTrailingCommentAfterOptionalComma(int itemLastTok, int stopBeforeIdx)
    {
        if (itemLastTok < 0) return null;
        var direct = TryTakeTrailingLineComment(itemLastTok, stopBeforeIdx);
        if (direct is not null) return direct;

        // Only inspect tokens on the SAME line immediately after `itemLastTok` for an optional comma
        // so we never scan across newlines or into later statements (O(1) bounded).
        var limit = Math.Min(stopBeforeIdx, tokens.Count);
        var commaAfter = -1;
        for (var i = itemLastTok + 1; i < limit; i++)
        {
            var tok = tokens[i];
            if (tok.TokenType == TSqlTokenType.EndOfFile) break;
            if (tok.TokenType == TSqlTokenType.WhiteSpace)
            {
                if (tok.Text is not null && tok.Text.IndexOf('\n') >= 0) break;
                continue;
            }
            if (IsComment(tok.TokenType))
            {
                if (tok.Text is not null && tok.Text.IndexOf('\n') >= 0) break;
                continue;
            }
            if (tok.TokenType == TSqlTokenType.Comma)
                commaAfter = i;
            break;
        }
        if (commaAfter >= 0)
        {
            var afterComma = TryTakeTrailingLineComment(commaAfter, stopBeforeIdx);
            if (afterComma is not null) return afterComma;
            return TryTakeInlineBlockComment(itemLastTok, commaAfter);
        }
        return null;
    }

    public string FormatCommentToken(TSqlParserToken tok, bool allowStyleConversion)
    {
        var orig = tok.Text ?? string.Empty;
        if (IsSentinelToken(tok) || orig.Length == 0)
            return orig;
        return NormalizeStandaloneComment(
            orig,
            isBlockComment: tok.TokenType == TSqlTokenType.MultilineComment,
            allowStyleConversion,
            options,
            classes,
            disabledRules,
            sentinelPrefix,
            declaredEdits);
    }

    public static string NormalizeStandaloneComment(
        string orig,
        bool isBlockComment,
        bool allowStyleConversion,
        SqlFormatResolvedOptions options,
        FormatEnabledClasses classes,
        IReadOnlySet<string> disabledRules,
        string sentinelPrefix,
        List<DeclaredTokenEdit> declaredEdits)
    {
        if (!classes.Normalize || orig.Length == 0)
            return orig;
        if (!string.IsNullOrEmpty(sentinelPrefix) && orig.Contains(sentinelPrefix, StringComparison.Ordinal))
            return orig;

        var updated = orig;
        var rules = new List<string>(3);

        // 1. T-SQL nested block comments (`nestedBlockComments: flatten`)
        if (isBlockComment
            && options.NestedBlockComments == "flatten"
            && !disabledRules.Contains("nestedBlockComments"))
        {
            var flattened = FlattenNestedBlockComment(updated);
            if (!string.Equals(flattened, updated, StringComparison.Ordinal))
            {
                updated = flattened;
                rules.Add("nestedBlockComments");
            }
        }

        // 2. Comment style normalization (`--` <-> `/* */`), only when safe & unambiguous
        if (allowStyleConversion
            && options.CommentStyle != "preserve"
            && !disabledRules.Contains("commentStyle")
            && !IsBannerComment(updated))
        {
            if (options.CommentStyle == "line"
                && updated.StartsWith("/*", StringComparison.Ordinal)
                && updated.EndsWith("*/", StringComparison.Ordinal)
                && updated.Length >= 4
                && updated.IndexOf('\n') < 0
                && updated.IndexOf('\r') < 0)
            {
                var inner = updated[2..^2].Trim();
                if (!inner.Contains("/*", StringComparison.Ordinal) && !inner.Contains("*/", StringComparison.Ordinal))
                {
                    var converted = inner.Length == 0 ? "--" : "-- " + inner;
                    if (!string.Equals(converted, updated, StringComparison.Ordinal))
                    {
                        updated = converted;
                        rules.Add("commentStyle");
                    }
                }
            }
            else if (options.CommentStyle == "block"
                && updated.StartsWith("--", StringComparison.Ordinal))
            {
                var inner = updated[2..].Trim();
                if (!inner.Contains("/*", StringComparison.Ordinal) && !inner.Contains("*/", StringComparison.Ordinal))
                {
                    var converted = inner.Length == 0 ? "/* */" : $"/* {inner} */";
                    if (!string.Equals(converted, updated, StringComparison.Ordinal))
                    {
                        updated = converted;
                        rules.Add("commentStyle");
                    }
                }
            }
        }

        // 3. Space after `--` (`normCommentSpace`), strictly banner-exempt
        if (options.NormCommentSpace
            && !disabledRules.Contains("normCommentSpace")
            && updated.StartsWith("--", StringComparison.Ordinal)
            && !IsBannerComment(updated)
            && updated.Length > 2
            && !char.IsWhiteSpace(updated[2]))
        {
            updated = "-- " + updated[2..];
            rules.Add("normCommentSpace");
        }

        if (!string.Equals(orig, updated, StringComparison.Ordinal))
        {
            declaredEdits.Add(new DeclaredTokenEdit("normalize", string.Join("+", rules), orig, updated));
        }

        return updated;
    }

    public static bool IsBannerComment(string commentText)
    {
        if (!commentText.StartsWith("--", StringComparison.Ordinal)) return false;
        var rest = commentText[2..];
        return rest.Length >= 2 && rest.All(c => c is '-' or '=' or '*');
    }

    /// <summary>
    /// Flattens nested <c>/* outer /* inner */ still */</c> T-SQL block comments into a single-level
    /// <c>/* outer  inner  still */</c> comment while preserving the outer delimiters intact.
    /// </summary>
    public static string FlattenNestedBlockComment(string comment)
    {
        if (comment.Length < 8 || !comment.StartsWith("/*", StringComparison.Ordinal) || !comment.EndsWith("*/", StringComparison.Ordinal))
            return comment;

        var inner = comment[2..^2];
        if (!inner.Contains("/*", StringComparison.Ordinal) && !inner.Contains("*/", StringComparison.Ordinal))
            return comment;

        var sb = new StringBuilder(comment.Length);
        sb.Append("/*");
        var i = 0;
        var depth = 0;
        while (i < inner.Length)
        {
            if (i + 1 < inner.Length && inner[i] == '/' && inner[i + 1] == '*')
            {
                depth++;
                i += 2;
                continue;
            }
            if (i + 1 < inner.Length && inner[i] == '*' && inner[i + 1] == '/')
            {
                if (depth > 0) depth--;
                i += 2;
                continue;
            }
            sb.Append(inner[i++]);
        }
        sb.Append("*/");
        return sb.ToString();
    }

    public int FindNextCodeToken(int startIdx, int endExclusive = int.MaxValue)
    {
        var hi = Math.Min(endExclusive, tokens.Count);
        for (var i = Math.Max(0, startIdx); i < hi; i++)
        {
            var tt = tokens[i].TokenType;
            if (!IsTrivia(tt) && !IsComment(tt)) return i;
        }
        return -1;
    }

    public int FindPrevCodeToken(int startIdx, int minInclusive = 0)
    {
        var lo = Math.Max(0, minInclusive);
        for (var i = Math.Min(startIdx, tokens.Count - 1); i >= lo; i--)
        {
            var tt = tokens[i].TokenType;
            if (!IsTrivia(tt) && !IsComment(tt)) return i;
        }
        return -1;
    }

    public int FindTokenIndex(TSqlTokenType type, int startIdx, int endIdx)
    {
        var lo = Math.Max(0, startIdx);
        var hi = Math.Min(endIdx, tokens.Count - 1);
        for (var i = lo; i <= hi; i++)
        {
            if (tokens[i].TokenType == type) return i;
        }
        return -1;
    }

    public int FindLastCodeBeforeTrailingSemicolons(int minIdx, int lastIdx)
    {
        var cur = Math.Min(lastIdx, tokens.Count - 1);
        var lo = Math.Max(0, minIdx);
        while (cur >= lo)
        {
            var tt = tokens[cur].TokenType;
            if (tt == TSqlTokenType.Semicolon || IsTrivia(tt) || IsComment(tt))
            {
                cur--;
                continue;
            }
            return cur;
        }
        return lo;
    }

    private bool HasCodeOnSameLineAfter(int idx)
    {
        for (var i = idx + 1; i < tokens.Count; i++)
        {
            var tok = tokens[i];
            if (tok.TokenType == TSqlTokenType.EndOfFile) return false;
            if (tok.TokenType == TSqlTokenType.WhiteSpace)
            {
                if (tok.Text is not null && tok.Text.IndexOf('\n') >= 0) return false;
                continue;
            }
            if (IsComment(tok.TokenType))
            {
                if (tok.Text is not null && tok.Text.IndexOf('\n') >= 0) return false;
                continue;
            }
            return true;
        }
        return false;
    }

    private bool IsStandaloneOrLineEndComment(int idx)
    {
        if (HasCodeOnSameLineAfter(idx)) return false;
        return true;
    }

    private int CountBlankLinesImmediatelyBefore(int idx)
    {
        var newlines = 0;
        for (var i = idx - 1; i >= 0; i--)
        {
            if (tokens[i].TokenType != TSqlTokenType.WhiteSpace) break;
            if (tokens[i].Text is not null) newlines += CountNewlines(tokens[i].Text);
        }
        return Math.Max(0, newlines - 1);
    }

    private int CountBlankLinesImmediatelyAfter(int idx)
    {
        var newlines = 0;
        for (var i = idx + 1; i < tokens.Count; i++)
        {
            if (tokens[i].TokenType != TSqlTokenType.WhiteSpace) break;
            if (tokens[i].Text is not null) newlines += CountNewlines(tokens[i].Text);
        }
        return Math.Max(0, newlines - 1);
    }

    private static int CountNewlines(string text)
    {
        var count = 0;
        for (var i = 0; i < text.Length; i++)
        {
            if (text[i] == '\n') count++;
        }
        return count;
    }
}
