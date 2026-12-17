using System.Text;
using Varia.Backend.BigQuery;

namespace Varia.Backend.Language.Formatting.BigQueryFormatterRules;

/// <summary>
/// Shared Doc-IR layout, trivia/comment preservation, 6-way/fill list formatting,
/// comma placement, and flat-measurement helpers for <see cref="BigQueryFormatter"/>.
/// </summary>
internal static class BqLayoutHelpers
{
    public static bool IsCommentTrivia(GoogleSqlTrivia t) =>
        t.Kind is GoogleSqlTriviaKind.DashComment or GoogleSqlTriviaKind.HashComment or GoogleSqlTriviaKind.BlockComment;

    public static bool HasNewline(IReadOnlyList<GoogleSqlTrivia> trivia)
    {
        for (var i = 0; i < trivia.Count; i++)
            if (trivia[i].Kind == GoogleSqlTriviaKind.NewLine) return true;
        return false;
    }

    public static bool HasSpace(IReadOnlyList<GoogleSqlTrivia> trivia)
    {
        for (var i = 0; i < trivia.Count; i++)
            if (trivia[i].Kind == GoogleSqlTriviaKind.Whitespace && trivia[i].Text.Length > 0) return true;
        return false;
    }

    public static int CountLeadingBlankLines(GoogleSqlToken tok)
    {
        var newlines = 0;
        for (var i = 0; i < tok.LeadingTrivia.Count; i++)
        {
            var t = tok.LeadingTrivia[i];
            if (t.Kind == GoogleSqlTriviaKind.NewLine) newlines++;
            else if (IsCommentTrivia(t)) break;
        }
        return newlines;
    }

    public static bool HasLeadingBlankLineBeforeToken(GoogleSqlToken tok)
    {
        var newlines = 0;
        for (var i = 0; i < tok.LeadingTrivia.Count; i++)
        {
            var t = tok.LeadingTrivia[i];
            if (t.Kind == GoogleSqlTriviaKind.NewLine) newlines++;
            else if (IsCommentTrivia(t)) newlines = 0;
        }
        return newlines >= 1;
    }

    /// <summary>
    /// Whether a blank line separates a script's last statement from the comments that end the script. The line break
    /// that ends the statement's line is its last token's trailing trivia, so counting only the end of file's own line
    /// breaks saw one blank line fewer: two became one, then none, and the script failed the idempotence check.
    /// </summary>
    public static bool HasBlankLineBeforeEofComment(GoogleSqlScript script) =>
        script.Statements.Count > 0 && LastToken(script.Statements[^1]) is { } last
            ? HasBlankLineBetween(last, script.EndOfFile)
            : CountLeadingBlankLines(script.EndOfFile) >= 2;

    /// <summary>
    /// What separates a script's last statement from the comments that end it: a blank line, a line break, or, when the
    /// first comment shared the statement's last line (a multi-line block comment, which the last token's trailing trivia
    /// leaves to the end of file), a space. Moved to a line of its own, that comment read differently from the one a
    /// dropped final <c>;</c> left beside the code, and a valid statement fell back.
    /// </summary>
    public static Doc BreakBeforeEofComments(BqFormatContext ctx, GoogleSqlScript script)
    {
        if (ctx.Options.MaxBlankLines > 0 && HasBlankLineBeforeEofComment(script)) return Doc.BlankLines(1);
        var lead = script.EndOfFile.LeadingTrivia;
        return lead.Count > 0 && lead[0].Column != 1 && IsCommentTrivia(lead[0]) ? Doc.CommentGap : Doc.HardLine;
    }

    /// <summary>Checks whether source had at least one blank line between <paramref name="prevLast"/> and <paramref name="nextFirst"/>.</summary>
    public static bool HasBlankLineBetween(GoogleSqlToken prevLast, GoogleSqlToken nextFirst)
    {
        var nl = 0;
        for (var i = 0; i < prevLast.TrailingTrivia.Count; i++)
            if (prevLast.TrailingTrivia[i].Kind == GoogleSqlTriviaKind.NewLine) nl++;
        for (var i = 0; i < nextFirst.LeadingTrivia.Count; i++)
        {
            var t = nextFirst.LeadingTrivia[i];
            if (t.Kind == GoogleSqlTriviaKind.NewLine) nl++;
            else if (IsCommentTrivia(t)) return nl >= 2;
        }
        return nl >= 2;
    }

    /// <summary>Checks whether source had at least one blank line between <paramref name="prevLast"/> and <paramref name="nextFirst"/>, optionally across an intervening separator token (e.g. a comma).</summary>
    public static bool HasBlankLineBetweenWithSeparator(GoogleSqlToken? prevLast, GoogleSqlToken? sepToken, GoogleSqlToken? nextFirst)
    {
        var nl = 0;
        // A list item's last token is often its own comma, so the token before a leading comma is not passed: when the
        // comma starts a line, that token's trailing trivia held the line break that ended the line before.
        var sepIsPrevLast = sepToken is not null && ReferenceEquals(sepToken, prevLast);
        if (prevLast is not null && !sepIsPrevLast)
        {
            for (var i = 0; i < prevLast.TrailingTrivia.Count; i++)
                if (prevLast.TrailingTrivia[i].Kind == GoogleSqlTriviaKind.NewLine) nl++;
        }
        if (sepToken is not null && !ReferenceEquals(sepToken, nextFirst))
        {
            var lead = 0;
            var leadComment = false;
            for (var i = 0; i < sepToken.LeadingTrivia.Count && !leadComment; i++)
            {
                var t = sepToken.LeadingTrivia[i];
                if (t.Kind == GoogleSqlTriviaKind.NewLine) lead++;
                else leadComment = IsCommentTrivia(t);
            }
            nl += sepIsPrevLast && lead > 0 ? lead + 1 : lead;
            if (leadComment)
            {
                if (nl >= 2) return true;
                // A blank line before a comment above the comma prints after the comma's line, so on the next pass it is
                // found there: count from the comment on.
                nl = 0;
            }
            for (var i = 0; i < sepToken.TrailingTrivia.Count; i++)
            {
                // M2: Keep counting newlines after trailing comments on the comma (`a, -- note\n\n    b`)!
                if (sepToken.TrailingTrivia[i].Kind == GoogleSqlTriviaKind.NewLine) nl++;
            }
        }
        if (nextFirst is not null)
        {
            for (var i = 0; i < nextFirst.LeadingTrivia.Count; i++)
            {
                var t = nextFirst.LeadingTrivia[i];
                if (t.Kind == GoogleSqlTriviaKind.NewLine) nl++;
                else if (IsCommentTrivia(t)) return nl >= 2;
            }
        }
        return nl >= 2;
    }

    /// <summary>Checks whether source had any line break between <paramref name="prevLast"/> and <paramref name="nextFirst"/>.</summary>
    public static bool HasNewlineBetween(GoogleSqlToken prevLast, GoogleSqlToken nextFirst) =>
        HasNewline(prevLast.TrailingTrivia) || HasNewline(nextFirst.LeadingTrivia);

    /// <summary>
    /// <see cref="HasNewlineBetween"/> without the line break that follows a multi-line block comment before
    /// <paramref name="nextFirst"/>: <see cref="EmitLeadingComments"/> prints one there whether or not the source had it, so
    /// counting it would lay the next pass out differently from this one.
    /// </summary>
    public static bool HasNewlineBetweenBesideComments(GoogleSqlToken prevLast, GoogleSqlToken nextFirst) =>
        HasNewline(prevLast.TrailingTrivia) || HasNewlineBesideComments(nextFirst.LeadingTrivia);

    /// <summary>
    /// <see cref="HasNewline"/> over leading trivia without a line break that follows a multi-line block comment, which
    /// <see cref="EmitLeadingComments"/> prints whether or not the source had it.
    /// </summary>
    private static bool HasNewlineBesideComments(IReadOnlyList<GoogleSqlTrivia> leadingTrivia)
    {
        var afterMultiLineComment = false;
        foreach (var t in leadingTrivia)
        {
            if (t.Kind == GoogleSqlTriviaKind.NewLine)
            {
                if (!afterMultiLineComment) return true;
                afterMultiLineComment = false;
            }
            else if (IsCommentTrivia(t))
            {
                afterMultiLineComment = t.Kind == GoogleSqlTriviaKind.BlockComment && t.Text.AsSpan().IndexOfAny('\r', '\n') >= 0;
            }
        }
        return false;
    }

    /// <summary>Whether a multi-line block comment leads <paramref name="tok"/>: it prints a line break after itself.</summary>
    public static bool HasLeadingMultiLineComment(GoogleSqlToken tok)
    {
        foreach (var t in tok.LeadingTrivia)
            if (t.Kind == GoogleSqlTriviaKind.BlockComment && t.Text.AsSpan().IndexOfAny('\r', '\n') >= 0) return true;
        return false;
    }

    /// <summary>
    /// Checks whether source had any line break between <paramref name="prevLast"/> and <paramref name="nextFirst"/>,
    /// including trivia on an intervening separator token (comma, AND, OR, etc.). A line break after a multi-line block
    /// comment does not count: the comment prints one there either way, so counting it laid a list that the source kept on
    /// one line (`a, /* x` ... `y */ b`) out one way and the next pass, which sees that break, another. An item whose last
    /// token is its own comma keeps the break before that comma in a token it no longer names: the comma then starts its
    /// line (<see cref="HasNewlineBeforeComma"/>).
    /// </summary>
    public static bool HasNewlineBetweenWithSeparator(GoogleSqlToken? prevLast, GoogleSqlToken? sepToken, GoogleSqlToken? nextFirst) =>
        (prevLast is not null && HasNewline(prevLast.TrailingTrivia))
        || (sepToken is not null && (HasNewlineBesideComments(sepToken.LeadingTrivia) || HasNewline(sepToken.TrailingTrivia)
            || (ReferenceEquals(prevLast, sepToken) && (sepToken.LeadingTrivia.Count > 0 ? sepToken.LeadingTrivia[0].Column : sepToken.Column) == 1)))
        || (nextFirst is not null && HasNewlineBesideComments(nextFirst.LeadingTrivia));

    /// <summary>Returns true when a single-item container had an explicit source line break after its opening token under <c>preserve</c>/<c>respectFirstBreak</c>.</summary>
    public static bool IsSingleItemContainerBroken(GoogleSqlToken? openContainerToken, GoogleSqlToken? firstItemToken, string layoutMode) =>
        openContainerToken is not null
        && firstItemToken is not null
        && layoutMode is "preserve" or "respectFirstBreak"
        && HasNewlineBetween(openContainerToken, firstItemToken);

    /// <summary>Checks whether source had horizontal whitespace immediately before <paramref name="tok"/> (between prev and tok).</summary>
    public static bool HasHorizontalSpaceBetween(GoogleSqlToken prev, GoogleSqlToken next) =>
        HasSpace(prev.TrailingTrivia) || HasSpace(next.LeadingTrivia) || HasNewlineBetween(prev, next);

    public static GoogleSqlToken? FirstToken(GoogleSqlNode node)
    {
        foreach (var tok in node.DescendantTokens())
            if (tok.Kind != GoogleSqlTokenKind.EndOfFile) return tok;
        return null;
    }

    /// <summary>The node's text from its first token on, without the comments and whitespace before that token.</summary>
    public static string TextFromFirstToken(GoogleSqlNode node)
    {
        var sb = new StringBuilder();
        var first = true;
        foreach (var tok in node.DescendantTokens())
        {
            if (tok.Kind == GoogleSqlTokenKind.EndOfFile) continue;
            if (first)
            {
                sb.Append(tok.Text);
                foreach (var tr in tok.TrailingTrivia) sb.Append(tr.Text);
                first = false;
            }
            else
            {
                tok.AppendFullText(sb);
            }
        }
        return sb.ToString().Trim();
    }

    public static GoogleSqlToken? LastToken(GoogleSqlNode node) => LastToken(node, skip: 0);

    /// <summary>The token before <paramref name="node"/>'s last one: the code before a statement's <c>;</c>.</summary>
    public static GoogleSqlToken? TokenBeforeLast(GoogleSqlNode node) => LastToken(node, skip: 1);

    public static GoogleSqlToken? LastToken(GoogleSqlNode node, int skip)
    {
        // Walk right-to-left iteratively so deep left-leaning spines find their rightmost token in O(right-edge depth)!
        var stack = new Stack<object>();
        var buf = new List<object>(8);
        stack.Push(node);
        while (stack.Count > 0)
        {
            var cur = stack.Pop();
            if (cur is GoogleSqlToken tok)
            {
                if (tok.Kind != GoogleSqlTokenKind.EndOfFile && skip-- == 0)
                    return tok;
                continue;
            }
            if (cur is GoogleSqlNode n)
            {
                buf.Clear();
                n.CollectChildren(buf);
                for (var i = 0; i < buf.Count; i++)
                    stack.Push(buf[i]);
            }
        }
        return null;
    }

    /// <summary>True when <paramref name="tok"/> is a <c>-- fmt: skip</c>/<c>-- fmt: off</c> sentinel, carries one in its trailing trivia, or is immediately followed by one on the next token.</summary>
    public static bool EndsWithProtectedSpan(BqFormatContext ctx, GoogleSqlToken? tok)
    {
        if (tok is null) return false;
        if (ctx.IsSentinelToken(tok)) return true;
        if (ctx.IsImmediatelyFollowedByProtectedSpan(tok)) return true;
        if (ctx.IsProtectedSpanSentinel(tok.Text)) return true;
        for (var i = 0; i < tok.TrailingTrivia.Count; i++)
        {
            if (ctx.IsProtectedSpanSentinel(tok.TrailingTrivia[i].Text))
                return true;
        }
        return false;
    }

    /// <summary>True when <paramref name="tok"/> carries a <c>-- fmt: skip</c>/<c>-- fmt: off</c> sentinel in its leading trivia or is one itself.</summary>
    public static bool StartsWithProtectedSpan(BqFormatContext ctx, GoogleSqlToken? tok)
    {
        if (tok is null) return false;
        for (var i = 0; i < tok.LeadingTrivia.Count; i++)
        {
            if (ctx.IsProtectedSpanSentinel(tok.LeadingTrivia[i].Text))
                return true;
        }
        return ctx.IsProtectedSpanSentinel(tok.Text);
    }

    /// <summary>True when any comment trivia entry in <paramref name="trivia"/> is a template/block sentinel (<c>JB</c>/<c>JC</c>/<c>DFB</c>/<c>OFF</c>/<c>SKIP</c>).</summary>
    public static bool HasTemplateBlockSentinel(BqFormatContext ctx, IReadOnlyList<GoogleSqlTrivia> trivia)
    {
        for (var i = 0; i < trivia.Count; i++)
        {
            if (IsCommentTrivia(trivia[i]) && ctx.IsTemplateBlockSentinel(trivia[i].Text))
                return true;
        }
        return false;
    }

    /// <summary>
    /// True when any template/block sentinel (<c>JB</c>/<c>JC</c>/<c>DFB</c>/<c>OFF</c>/<c>SKIP</c>) appears
    /// in the gap between <paramref name="prevLast"/>, an optional separator token (comma or <c>AND</c>/<c>OR</c>),
    /// and <paramref name="nextFirst"/>.
    /// </summary>
    public static bool HasTemplateBlockSentinelInGap(
        BqFormatContext ctx,
        GoogleSqlToken? prevLast,
        GoogleSqlToken? sepToken,
        GoogleSqlToken? nextFirst) =>
        (prevLast is not null && HasTemplateBlockSentinel(ctx, prevLast.TrailingTrivia))
        || (sepToken is not null && (HasTemplateBlockSentinel(ctx, sepToken.LeadingTrivia) || HasTemplateBlockSentinel(ctx, sepToken.TrailingTrivia)))
        || (nextFirst is not null && HasTemplateBlockSentinel(ctx, nextFirst.LeadingTrivia));

    /// <summary>True when any token inside <paramref name="node"/> carries a line comment or multi-line block comment.</summary>
    public static bool ContainsCommentWithNewline(GoogleSqlNode node)
    {
        foreach (var tok in node.DescendantTokens())
        {
            foreach (var t in tok.LeadingTrivia)
                if (t.Kind is GoogleSqlTriviaKind.DashComment or GoogleSqlTriviaKind.HashComment
                    || (t.Kind == GoogleSqlTriviaKind.BlockComment && t.Text.AsSpan().IndexOfAny('\r', '\n') >= 0))
                    return true;
            foreach (var t in tok.TrailingTrivia)
                if (t.Kind is GoogleSqlTriviaKind.DashComment or GoogleSqlTriviaKind.HashComment
                    || (t.Kind == GoogleSqlTriviaKind.BlockComment && t.Text.AsSpan().IndexOfAny('\r', '\n') >= 0))
                    return true;
        }
        return false;
    }

    public static bool HasAnyComment(GoogleSqlToken tok)
    {
        foreach (var t in tok.LeadingTrivia) if (IsCommentTrivia(t)) return true;
        foreach (var t in tok.TrailingTrivia) if (IsCommentTrivia(t)) return true;
        return false;
    }

    public static bool HasLeadingComment(GoogleSqlToken tok)
    {
        foreach (var t in tok.LeadingTrivia) if (IsCommentTrivia(t)) return true;
        return false;
    }

    public static bool HasTrailingComment(GoogleSqlToken tok)
    {
        foreach (var t in tok.TrailingTrivia) if (IsCommentTrivia(t)) return true;
        return false;
    }

    /// <summary>
    /// Emits all leading comments attached to <paramref name="tok"/>.
    /// Line comments and standalone block comments emit followed by <see cref="Doc.HardLine"/>;
    /// inline single-line block comments on the same line emit with a trailing space.
    /// </summary>
    /// <param name="endsScript">
    /// The comments end the script on the next pass (above a final <c>;</c> that <c>finalOptional</c> drops): one that
    /// shares its line with a later one prints as end-of-script comments do (<see cref="SharedLineCommentConverts"/>).
    /// </param>
    public static Doc EmitLeadingComments(BqFormatContext ctx, GoogleSqlToken tok, bool allowLeadingBlankLine = false, bool endsScript = false)
    {
        if (!HasLeadingComment(tok)) return Doc.Empty;

        var parts = new List<Doc>();
        var pendingNewlines = 0;
        var emittedAny = false;
        var previousEndedLine = false;

        for (var i = 0; i < tok.LeadingTrivia.Count; i++)
        {
            var tr = tok.LeadingTrivia[i];
            if (tr.Kind == GoogleSqlTriviaKind.NewLine)
            {
                pendingNewlines++;
                continue;
            }
            if (!IsCommentTrivia(tr)) continue;

            if (emittedAny && parts.Count > 0)
            {
                if (pendingNewlines >= 2 && ctx.Options.MaxBlankLines > 0)
                {
                    var blanks = Doc.BlankLines(Math.Min(pendingNewlines - 1, ctx.Options.MaxBlankLines));
                    if (parts[^1] is LineDoc or TextDoc { Value: " " })
                        parts[^1] = blanks;
                    else
                        parts.Add(blanks);
                }
                else if (pendingNewlines >= 1 && parts[^1] is TextDoc { Value: " " })
                {
                    parts[^1] = Doc.HardLine;
                }
            }

            var hasNewlineAfter = HasNewlineBeforeNextNonWs(tok.LeadingTrivia, i + 1);
            var isLine = tr.Kind is GoogleSqlTriviaKind.DashComment or GoogleSqlTriviaKind.HashComment;
            var isSentinel = ctx.IsSentinelText(tr.Text);
            var convertsOnSharedLine = endsScript && !hasNewlineAfter && HasCommentAfter(tok.LeadingTrivia, i + 1) && SharedLineCommentConverts(ctx, tr);
            var formatted = BqTokenRules.FormatComment(ctx, tr, canConvertToLineComment: hasNewlineAfter || convertsOnSharedLine);
            var nowLine = formatted.StartsWith("--", StringComparison.Ordinal) || formatted.StartsWith('#');

            // Leading trivia starts after the previous token's line break, or at a multi-line block comment that the
            // previous token's trailing trivia left on its line. A comment here began its own line unless it is that
            // comment or an earlier comment shares its line (and did not become a line comment, which ends it).
            var ownLine = emittedAny ? pendingNewlines > 0 || previousEndedLine : pendingNewlines > 0 || tok.LeadingTrivia[0].Column == 1;
            previousEndedLine = convertsOnSharedLine && nowLine;

            if (isSentinel && tok.Kind == GoogleSqlTokenKind.Semicolon && !isLine)
            {
                // A template block above a statement's `;` (`{% endif %}`, a Dataform `${when(...)}`) keeps the line it began
                // and its place beside the `;`: printed against the code before it and a space before the `;`, the next pass
                // read it as that code's trailing comment, and the statement fell back.
                // Beside an earlier comment or block on its line it stays one space apart when the source had one, as two
                // templates that expand to `AND b = 1` and `OR d = 2` need, and stays glued to one it touched (`{% if %}{% endif %}`).
                if (!emittedAny || pendingNewlines > 0)
                    parts.Add(ownLine ? OwnLineBreak : Doc.CommentGap);
                else if (tok.LeadingTrivia[i - 1].Kind == GoogleSqlTriviaKind.Whitespace && parts.Count > 0 && parts[^1] is not LineDoc { Hard: true })
                    parts.Add(Doc.Text(" "));
                parts.Add(Doc.Verbatim(formatted));
                if (hasNewlineAfter) parts.Add(Doc.HardLine);
            }
            else if (isSentinel)
            {
                parts.Add(Doc.Verbatim(formatted));
                // A template glued to the next one (`${a}${b}`) stays glued: the space would change what they expand to.
                var gluedToNext = !isLine && i + 1 < tok.LeadingTrivia.Count && IsCommentTrivia(tok.LeadingTrivia[i + 1])
                    && ctx.IsSentinelText(tok.LeadingTrivia[i + 1].Text);
                parts.Add(hasNewlineAfter || isLine ? Doc.HardLine : gluedToNext ? Doc.Empty : Doc.Text(" "));
            }
            else if (formatted.Contains('\n'))
            {
                // A multi-line comment keeps the line it began: printed beside the code before it when it began its own
                // line, or apart from the code it followed, the next pass reads it the other way and lays out differently.
                parts.Add(ownLine ? OwnLineBreak : Doc.CommentGap);
                parts.Add(Doc.Verbatim(formatted));
                parts.Add(Doc.HardLine);
            }
            else if (nowLine || hasNewlineAfter)
            {
                // Beside an earlier comment on its line, one space apart: before a `;` nothing else separates them.
                if (!ownLine) parts.Add(nowLine ? Doc.CommentGapBeforeLineComment : Doc.CommentGap);
                parts.Add(Doc.Text(formatted, isLineComment: nowLine, ownLine: ownLine));
                parts.Add(Doc.HardLine);
            }
            else
            {
                // Inline /* ... */ comment on same line before token. One that began its own line (`/* label */ expr`)
                // keeps doing so: printed after other text, the next pass read it as that text's trailing comment and
                // laid the statement out differently, so a valid statement fell back.
                if (!ownLine) parts.Add(Doc.CommentGap);
                parts.Add(Doc.Text(formatted, ownLine: ownLine));
                if (tok.Kind != GoogleSqlTokenKind.Semicolon)
                    parts.Add(Doc.Text(" "));
            }

            pendingNewlines = 0;
            emittedAny = true;
        }

        // If the last emitted comment already added HardLine and there were extra blank lines after it before tok:
        if (emittedAny && pendingNewlines >= 2 && ctx.Options.MaxBlankLines > 0 && parts.Count > 0 && parts[^1] is LineDoc { Hard: true })
        {
            parts[^1] = Doc.BlankLines(Math.Min(pendingNewlines - 1, ctx.Options.MaxBlankLines));
        }

        return Doc.Concat(parts);
    }

    /// <summary>
    /// L2: Splits leading comments emitted by <see cref="EmitLeadingComments"/> at the last forced break so
    /// standalone comments above a statement are hoisted before <see cref="Doc.AlignTable"/> while any same-line
    /// inline block comment (`-- header\n/* note */ SET a = 1;`) remains inside row 0's left-hand side!
    /// </summary>
    public static (Doc Hoisted, Doc InlinePrefix) SplitLeadingCommentsAtLastBreak(Doc leadComments)
    {
        if (leadComments is EmptyDoc) return (Doc.Empty, Doc.Empty);
        if (!leadComments.HasForcedBreak) return (Doc.Empty, leadComments);
        if (leadComments is ConcatDoc c)
        {
            var lastBreakIdx = -1;
            for (var i = c.Parts.Count - 1; i >= 0; i--)
            {
                if (c.Parts[i].HasForcedBreak && !IsSameLineOwnLineBlockComment(c.Parts[i]))
                {
                    lastBreakIdx = i;
                    break;
                }
            }
            if (lastBreakIdx < c.Parts.Count - 1)
            {
                // The inline prefix starts row 0 at a line start, so its block comment needs no break of its own.
                var inline = c.Parts.Skip(lastBreakIdx + 1)
                    .Select(part => part is TextDoc { OwnLine: true } text && IsSameLineOwnLineBlockComment(text) ? text with { OwnLine = false } : part)
                    .ToList();
                return (lastBreakIdx >= 0 ? Doc.Concat(c.Parts.Take(lastBreakIdx + 1).ToList()) : Doc.Empty, Doc.Concat(inline));
            }
        }
        return (leadComments, Doc.Empty);
    }

    // A single-line block comment that began its own line with code after it (`/* note */ SET a = 1;`): it breaks the line
    // before it only when printed after other text, never after itself.
    private static bool IsSameLineOwnLineBlockComment(Doc doc) =>
        doc is TextDoc { OwnLine: true, IsLineComment: false } text && !text.Value.Contains('\n');

    /// <summary>
    /// Whether <paramref name="doc"/> starts with a comment that began its own line (<c>/* label */ expr</c>). Flattened into
    /// an aligned row it loses that, so the row is printed after the text before it unless the line breaks first.
    /// </summary>
    public static bool StartsWithOwnLineComment(Doc doc)
    {
        var cur = doc;
        while (true)
        {
            switch (cur)
            {
                case TextDoc { OwnLine: true }:
                    return true;
                case ConcatDoc c:
                    var next = c.Parts.FirstOrDefault(part => part is not EmptyDoc);
                    if (next is null) return false;
                    cur = next;
                    continue;
                case GroupDoc g:
                    cur = g.Content;
                    continue;
                case IndentDoc ind:
                    cur = ind.Content;
                    continue;
                case AlignDoc al:
                    cur = al.Content;
                    continue;
                default:
                    return false;
            }
        }
    }

    /// <summary>
    /// A line break where an aligned list's first row starts with a comment that began its own line
    /// (<see cref="StartsWithOwnLineComment"/>): none at a line start, else one, as the comment itself breaks before it.
    /// </summary>
    public static readonly Doc OwnLineBreak = new TextDoc("", OwnLine: true);

    /// <summary>
    /// What a comment that began its own line (<c>/* note */ x</c>) does to a cell rendered flat for an aligned row.
    /// Flattened after other text it lost its line, and the next pass, reading it as that text's comment, laid the list out
    /// differently, so a valid statement fell back.
    /// </summary>
    public enum OwnLineComments
    {
        /// <summary>Measured as text: the caller only estimates a width.</summary>
        Flatten,
        /// <summary>The cell follows other text on its row (a right-hand side, an alias, a row after a leading comma): it does not align.</summary>
        Reject,
        /// <summary>The cell starts its row on a line of its own: the comment may open it, and nowhere else.</summary>
        AtRowStart
    }

    public static bool HasNewlineBeforeNextNonWs(IReadOnlyList<GoogleSqlTrivia> trivia, int startIndex)
    {
        for (var i = startIndex; i < trivia.Count; i++)
        {
            if (trivia[i].Kind == GoogleSqlTriviaKind.NewLine) return true;
            if (IsCommentTrivia(trivia[i])) return false;
        }
        return false;
    }

    /// <summary>
    /// Emits all trailing comments attached to <paramref name="tok"/>.
    /// Trailing line comments (`--` / `#`) emit via <see cref="Doc.LineSuffix"/> so semicolons/commas
    /// placed after the token never get swallowed into the comment.
    /// </summary>
    public static Doc EmitTrailingComments(BqFormatContext ctx, GoogleSqlToken tok)
    {
        if (!HasTrailingComment(tok)) return Doc.Empty;

        var parts = new List<Doc>();
        var sawNewline = false;
        for (var i = 0; i < tok.TrailingTrivia.Count; i++)
        {
            var tr = tok.TrailingTrivia[i];
            if (tr.Kind == GoogleSqlTriviaKind.NewLine) { sawNewline = true; continue; }
            if (!IsCommentTrivia(tr)) continue;

            var isSentinel = ctx.IsSentinelText(tr.Text);
            var isLine = tr.Kind is GoogleSqlTriviaKind.DashComment or GoogleSqlTriviaKind.HashComment;
            var hasMoreComments = HasCommentAfter(tok.TrailingTrivia, i + 1);

            // C4: For single-line convertible block comments under `commentStyle: 'line'`, defer block-vs-line conversion
            // to SqlFormatCore.Print (TrailingBlockCommentDoc) so conversion depends on the ACTUAL output newline,
            // guaranteeing 2nd-pass idempotence on every construct!
            if (!isSentinel && !hasMoreComments && !sawNewline
                && BqTokenRules.TryPlanConvertibleBlockComment(ctx, tr, out var normBlk, out var lineForm))
            {
                parts.Add(new TrailingBlockCommentDoc(tr.Text, normBlk, lineForm, ctx.Options.TrailCommentGap));
                continue;
            }

            var followedByNewline = HasNewlineBeforeNextNonWs(tok.TrailingTrivia, i + 1);
            var formatted = BqTokenRules.FormatComment(ctx, tr, canConvertToLineComment: !hasMoreComments && !sawNewline && followedByNewline);
            var nowLine = formatted.StartsWith("--", StringComparison.Ordinal) || formatted.StartsWith('#');

            if (isSentinel)
            {
                if (isLine)
                    parts.Add(Doc.LineSuffix(formatted, ctx.Options.TrailCommentGap, isLineComment: true));
                // A template glued to the template before it (`${a}${b}`) stays glued: the space would change what they expand to.
                else if (i > 0 && IsCommentTrivia(tok.TrailingTrivia[i - 1]) && ctx.IsSentinelText(tok.TrailingTrivia[i - 1].Text))
                    parts.Add(Doc.Verbatim(formatted));
                else
                    parts.Add(Doc.Concat(Doc.Text(" "), Doc.Verbatim(formatted)));
            }
            else if (nowLine)
            {
                parts.Add(Doc.LineSuffix(formatted, ctx.Options.TrailCommentGap, isLineComment: true));
            }
            else
            {
                // Inline block comment `/* ... */`
                // R7-H1: Emit single-line trailing block comments via TrailingBlockCommentDoc(CanConvertToLine: false)
                // so open-ended fill lists and inline width checks recognize them identically across `;` migration!
                if (formatted.Contains('\n'))
                {
                    parts.Add(Doc.Text(" "));
                    parts.Add(Doc.Verbatim(formatted));
                }
                else
                {
                    parts.Add(new TrailingBlockCommentDoc(formatted, formatted, formatted, Gap: 1, CanConvertToLine: false));
                }
            }
        }
        return Doc.Concat(parts);
    }

    /// <summary>
    /// Whether <c>commentStyle: 'line'</c> converts a block comment that shares its line with a later comment at the end of
    /// the script, or above a final <c>;</c> that <c>finalOptional</c> drops, where the next pass reads them as the script's
    /// end: converted, it ends its line and the later comment starts the next.
    /// </summary>
    public static bool SharedLineCommentConverts(BqFormatContext ctx, GoogleSqlTrivia trivia) =>
        BqTokenRules.TryPlanConvertibleBlockComment(ctx, trivia, out _, out _);

    public static bool HasCommentAfter(IReadOnlyList<GoogleSqlTrivia> trivia, int startIndex)
    {
        for (var i = startIndex; i < trivia.Count; i++)
            if (IsCommentTrivia(trivia[i])) return true;
        return false;
    }

    /// <summary>Emits a token with its leading and trailing comments preserved verbatim.</summary>
    public static Doc EmitToken(BqFormatContext ctx, GoogleSqlToken tok, string formattedText, bool isVerbatim = false)
    {
        var lead = EmitLeadingComments(ctx, tok);
        var core = isVerbatim || formattedText.Contains('\n')
            ? Doc.Verbatim(formattedText)
            : Doc.Text(formattedText);
        var trail = EmitTrailingComments(ctx, tok);
        return Doc.Concat(lead, core, trail);
    }

    /// <summary>
    /// A separator (a statement's <c>;</c>, a CTE's <c>,</c>) that carries its own trailing comment stays on its own line
    /// after code ending in a line comment. Pulled up beside that code, its comment would go to the line after, where the
    /// next pass reads it as the next statement's or CTE's leading comment and puts the blank line between them above it.
    /// </summary>
    public static Doc EmitSeparatorToken(BqFormatContext ctx, GoogleSqlToken separator, string text, GoogleSqlToken? codeBefore)
    {
        var doc = EmitToken(ctx, separator, text);
        return codeBefore is not null && HasCommentOnlyAfter(separator) && EndsWithLineComment(codeBefore)
            ? Doc.Concat(Doc.HardLine, doc)
            : doc;
    }

    /// <summary>A comment after <paramref name="tok"/> and none before it.</summary>
    public static bool HasCommentOnlyAfter(GoogleSqlToken tok) => HasTrailingComment(tok) && !HasLeadingComment(tok);

    private static bool EndsWithLineComment(GoogleSqlToken tok)
    {
        for (var i = tok.TrailingTrivia.Count - 1; i >= 0; i--)
        {
            var tr = tok.TrailingTrivia[i];
            if (tr.Kind is GoogleSqlTriviaKind.DashComment or GoogleSqlTriviaKind.HashComment) return true;
            if (IsCommentTrivia(tr)) return false;
        }
        return false;
    }

    /// <summary>
    /// The comments of a token the formatter drops so none is lost (<c>OUTER</c>, <c>AS</c>, <c>ASC</c>, a <c>,</c>), without the space
    /// <see cref="EmitLeadingComments"/> leaves before the token: the caller spaces what follows (<see cref="SpaceAfter"/>),
    /// or a comment that began its own line printed two spaces before the next word, and the next pass one.
    /// </summary>
    public static Doc EmitOmittedTokenComments(BqFormatContext ctx, GoogleSqlToken? omitted, bool endsScript = false)
    {
        if (omitted is null) return Doc.Empty;
        var lead = EmitLeadingComments(ctx, omitted, endsScript: endsScript);
        var trail = EmitTrailingComments(ctx, omitted);
        return trail is EmptyDoc ? WithoutTrailingSpace(lead) : Doc.Concat(lead, trail);
    }

    private static Doc WithoutTrailingSpace(Doc doc) => doc switch
    {
        TextDoc { Value: " " } => Doc.Empty,
        ConcatDoc { Parts.Count: > 0 } c => Doc.Concat(c.Parts.Take(c.Parts.Count - 1).Append(WithoutTrailingSpace(c.Parts[^1])).ToList()),
        _ => doc
    };

    /// <summary>
    /// The space before the next word after <paramref name="printed"/>: none after nothing (a dropped token without
    /// comments) or after a line break (a dropped token's own-line comment), where a space would indent the word.
    /// </summary>
    public static Doc SpaceAfter(Doc printed) => printed is EmptyDoc || EndsWithHardLine(printed) ? Doc.Empty : Doc.Text(" ");

    /// <summary>Whether <paramref name="doc"/> prints a <c>;</c> before anything else.</summary>
    public static bool StartsWithSemicolon(Doc doc) => doc switch
    {
        TextDoc t => t.Value.StartsWith(';'),
        ConcatDoc c => c.Parts.FirstOrDefault(p => p is not EmptyDoc) is { } first && StartsWithSemicolon(first),
        _ => false
    };

    /// <summary>Whether <paramref name="doc"/> ends with a line break.</summary>
    public static bool EndsWithHardLine(Doc doc) => doc switch
    {
        LineDoc { Hard: true } or BlankLinesDoc => true,
        ConcatDoc c => c.Parts.Count > 0 && EndsWithHardLine(c.Parts[^1]),
        _ => false
    };

    public static bool HasStandaloneLeadingComment(GoogleSqlToken? tok)
    {
        if (tok is null) return false;
        for (var i = 0; i < tok.LeadingTrivia.Count; i++)
        {
            var tr = tok.LeadingTrivia[i];
            if (!IsCommentTrivia(tr)) continue;
            if (tr.Kind is GoogleSqlTriviaKind.DashComment or GoogleSqlTriviaKind.HashComment
                || tr.Text.Contains('\n')
                || HasNewlineBeforeNextNonWs(tok.LeadingTrivia, i + 1))
                return true;
        }
        return false;
    }

    /// <summary>
    /// Whether a comma that leading commas move to the next line ends the line of the item before it with a line comment
    /// (<c>b, -- PII</c>): the comment is that item's, so it prints after the item (<c>, b  -- PII</c>) and the comma before the
    /// next item prints bare (<see cref="EmitItemLineBreak"/> without the comma). Printed beside the moved comma, it took a
    /// line of its own with the comma and the next item followed it with no comma before it. A comma that starts its own
    /// line, or has comments above it, keeps its comments (<see cref="EmitLeadingComma"/>).
    /// </summary>
    public static bool CommaLineCommentMovesToItem(BqFormatContext ctx, GoogleSqlToken? comma)
    {
        // Trailing trivia ends at the first line break, so a comma starts its line exactly when what leads it, or the comma
        // itself, is at column 1.
        if (comma is null || HasLeadingComment(comma) || HasNewline(comma.LeadingTrivia)
            || (comma.LeadingTrivia.Count > 0 ? comma.LeadingTrivia[0].Column : comma.Column) == 1)
            return false;
        GoogleSqlTrivia? comment = null;
        foreach (var tr in comma.TrailingTrivia)
        {
            if (!IsCommentTrivia(tr)) continue;
            if (comment is not null || ctx.IsSentinelText(tr.Text))
                return false;
            comment = tr;
        }
        // A block comment moves too when it ends the line and commentStyle 'line' turns it into a line comment.
        if (comment is null || (comment.Kind == GoogleSqlTriviaKind.BlockComment && (comment.Text.Contains('\n') || !HasNewline(comma.TrailingTrivia))))
            return false;
        // Only a preview: the comment's normalization is declared once, where it prints.
        var cp = ctx.Checkpoint();
        var formatted = BqTokenRules.FormatComment(ctx, comment, canConvertToLineComment: true);
        ctx.Rollback(cp);
        return formatted.StartsWith("--", StringComparison.Ordinal) || formatted.StartsWith('#');
    }

    private static bool TryGetSoleOwnLineTrailingComment(GoogleSqlToken tok, out GoogleSqlTrivia comment)
    {
        comment = default!;
        var found = false;
        for (var i = 0; i < tok.TrailingTrivia.Count; i++)
        {
            var tr = tok.TrailingTrivia[i];
            if (!IsCommentTrivia(tr)) continue;
            if (found || tr.Text.Contains('\n') || !HasNewlineBeforeNextNonWs(tok.TrailingTrivia, i + 1)) return false;
            comment = tr;
            found = true;
        }
        return found;
    }

    public static bool HasTrailingCommentFollowedByNewline(GoogleSqlToken? tok)
    {
        if (tok is null) return false;
        for (var i = 0; i < tok.TrailingTrivia.Count; i++)
        {
            var tr = tok.TrailingTrivia[i];
            if (!IsCommentTrivia(tr)) continue;
            if (tr.Kind is GoogleSqlTriviaKind.DashComment or GoogleSqlTriviaKind.HashComment
                || tr.Text.Contains('\n')
                || HasNewlineBeforeNextNonWs(tok.TrailingTrivia, i + 1))
                return true;
        }
        return false;
    }

    /// <summary>
    /// Emits a BigQuery table/routine <see cref="GoogleSqlNameNode"/>, preserving any interior comments
    /// between segments or dots (H7) while applying <c>bqBackticks</c> when no interior comments exist.
    /// </summary>
    public static Doc EmitTableNameNode(
        BqFormatContext ctx,
        GoogleSqlNameNode name,
        bool isCteReference,
        bool isCorrelatedRangeVarPath = false)
    {
        var allToks = new List<GoogleSqlToken>(8);
        foreach (var t in name.DescendantTokens())
            allToks.Add(t);
        if (allToks.Count == 0) return Doc.Empty;

        var hasInteriorComment = false;
        for (var i = 0; i < allToks.Count; i++)
        {
            if (i > 0 && HasLeadingComment(allToks[i])) { hasInteriorComment = true; break; }
            if (i < allToks.Count - 1 && HasTrailingComment(allToks[i])) { hasInteriorComment = true; break; }
        }

        if (!hasInteriorComment)
        {
            var text = BqTokenRules.FormatTableName(ctx, name, isCteReference, isCorrelatedRangeVarPath);
            return Doc.Concat(
                EmitLeadingComments(ctx, allToks[0]),
                Doc.Text(text),
                EmitTrailingComments(ctx, allToks[^1]));
        }

        // Interior comments present (`FROM proj /* c */ .ds.tbl`): emit token-by-token preserving every comment!
        var parts = new List<Doc>(allToks.Count * 2);
        for (var i = 0; i < allToks.Count; i++)
        {
            var t = allToks[i];
            if (i > 0 && (HasLeadingComment(t) || HasTrailingComment(allToks[i - 1])))
                parts.Add(Doc.Text(" "));
            parts.Add(EmitToken(ctx, t, t.Text));
        }
        return Doc.Concat(parts);
    }

    /// <summary>Formats spacing between a comma and the following inline item per <c>commaSpacing</c>.</summary>
    public static bool StartsWithLineComment(BqFormatContext ctx, GoogleSqlToken tok)
    {
        for (var i = 0; i < tok.LeadingTrivia.Count; i++)
        {
            var tr = tok.LeadingTrivia[i];
            if (tr.Kind is GoogleSqlTriviaKind.NewLine or GoogleSqlTriviaKind.Whitespace) continue;
            return tr.Kind is GoogleSqlTriviaKind.DashComment or GoogleSqlTriviaKind.HashComment && !ctx.IsSentinelText(tr.Text);
        }
        return false;
    }

    public static string InlineCommaSuffix(BqFormatContext ctx, GoogleSqlToken? commaTok, GoogleSqlToken? nextTok) =>
        ctx.Options.CommaSpacing switch
        {
            "none" => ",",
            "preserve" when commaTok is not null && nextTok is not null =>
                HasHorizontalSpaceBetween(commaTok, nextTok) ? ", " : ",",
            _ => ", "
        };

    /// <summary>
    /// H6: Emits an inline comma preserving any leading comments BEFORE the comma and trailing comments AFTER the comma
    /// (flushing trailing line comments with a HardLine so following items are never swallowed into the comment).
    /// </summary>
    public static Doc EmitInlineComma(BqFormatContext ctx, GoogleSqlToken? commaTok, GoogleSqlToken? nextTok)
    {
        if (commaTok is null || !HasAnyComment(commaTok))
        {
            // `a,\n -- note\n b` prints the comment right after the comma (it leads b); the next pass reads it as the
            // comma's trailing comment, padded by trailCommentGap, so pad it the same way now.
            if (nextTok is not null && StartsWithLineComment(ctx, nextTok))
                return Doc.Text("," + new string(' ', ctx.Options.TrailCommentGap));
            return Doc.Text(InlineCommaSuffix(ctx, commaTok, nextTok));
        }

        var lead = EmitLeadingComments(ctx, commaTok);
        // A comment above the comma does not change how one leading the next item prints beside it (see above).
        if (!HasTrailingComment(commaTok) && nextTok is not null && StartsWithLineComment(ctx, nextTok))
            return Doc.Concat(lead, Doc.Text("," + new string(' ', ctx.Options.TrailCommentGap)));
        var trail = EmitTrailingComments(ctx, commaTok);
        // A comma that starts its line (a comment above it) printed the comment below it beside it while that comment still
        // led the next item, then the item on the following line, after a blank line if one followed the comment: keep both.
        if (HasStandaloneLeadingComment(commaTok) && HasTrailingCommentFollowedByNewline(commaTok))
        {
            return Doc.Concat(lead, Doc.Text(","), trail, BlankLineAfterCommaComment(ctx, nextTok) ? Doc.BlankLines(1) : Doc.HardLine);
        }
        var hasLineSuffix = ContainsLineSuffix(trail);
        if (hasLineSuffix)
            return Doc.Concat(lead, Doc.Text(","), trail, Doc.HardLine);

        var trailingSpace = ctx.Options.CommaSpacing switch
        {
            "none" => "",
            "preserve" when nextTok is not null => HasHorizontalSpaceBetween(commaTok, nextTok) ? " " : "",
            _ => " "
        };
        return Doc.Concat(lead, Doc.Text(","), trail, trailingSpace.Length > 0 ? Doc.Text(trailingSpace) : Doc.Empty);
    }

    private static bool ContainsLineSuffix(Doc doc)
    {
        if (doc is LineSuffixDoc) return true;
        if (doc is ConcatDoc c)
        {
            for (var i = 0; i < c.Parts.Count; i++)
                if (ContainsLineSuffix(c.Parts[i])) return true;
        }
        return false;
    }

    /// <summary>
    /// H4: Extracts an optional single trailing line comment (or convertible block comment under <c>commentStyle: 'line'</c>)
    /// attached to <paramref name="commaTok"/> under <c>commaPos == 'trailing'</c> for alignment tables.
    /// Returns <see langword="false"/> if the comma has leading comments, multiple comments, non-convertible block comments,
    /// or if <c>commentStyle == 'block'</c> would turn a line comment into a block comment.
    /// </summary>
    public static bool TryExtractAlignableCommaTrailingComment(
        BqFormatContext ctx,
        GoogleSqlToken? commaTok,
        out string? trailingComment,
        bool allowConvertEndBlock = true)
    {
        trailingComment = null;
        if (commaTok is null || !HasAnyComment(commaTok)) return true;
        if (HasLeadingComment(commaTok)) return false;

        GoogleSqlTrivia? single = null;
        for (var i = 0; i < commaTok.TrailingTrivia.Count; i++)
        {
            var tr = commaTok.TrailingTrivia[i];
            if (!IsCommentTrivia(tr)) continue;
            if (single is not null) return false;
            single = tr;
        }
        if (single is null) return true;

        var trivia = single;
        if (trivia.Kind is GoogleSqlTriviaKind.DashComment or GoogleSqlTriviaKind.HashComment)
        {
            if (ctx.CanNormalize("commentStyle") && ctx.Options.CommentStyle == "block")
                return false;
            var formatted = BqTokenRules.FormatComment(ctx, trivia, canConvertToLineComment: true);
            if (!(formatted.StartsWith("--", StringComparison.Ordinal) || formatted.StartsWith('#')))
                return false;
            trailingComment = formatted;
            return true;
        }

        if (trivia.Kind == GoogleSqlTriviaKind.BlockComment
            && allowConvertEndBlock
            && BqTokenRules.TryPlanConvertibleBlockComment(ctx, trivia, out _, out _))
        {
            trailingComment = BqTokenRules.FormatComment(ctx, trivia, canConvertToLineComment: true);
            return true;
        }

        return false;
    }

    /// <summary>Formats a leading comma prefix at the start of a broken line per <c>commaSpacing</c>.</summary>
    public static string LeadingCommaPrefix(BqFormatContext ctx) =>
        ctx.Options.CommaSpacing == "none" ? "," : ", ";

    /// <summary>
    /// M3: Emits a leading comma at the start of a broken line, preserving any leading/trailing comments on
    /// <paramref name="prevComma"/> with clean single-space separation (never <c>,  /* note */b</c>).
    /// </summary>
    public static Doc EmitLeadingComma(BqFormatContext ctx, GoogleSqlToken? prevComma, GoogleSqlToken? nextFirst = null, bool blankAfterOwnLineComment = false)
    {
        if (prevComma is null || !HasAnyComment(prevComma))
            return Doc.Text(CommaBeforeItem(ctx, nextFirst, LeadingCommaPrefix(ctx)));

        var parts = new List<Doc>(5);
        if (HasLeadingComment(prevComma))
            parts.Add(EmitLeadingComments(ctx, prevComma));

        if (!HasTrailingComment(prevComma))
        {
            // A comment above the comma does not change how one below it prints beside the comma (CommaBeforeItem).
            parts.Add(Doc.Text(CommaBeforeItem(ctx, nextFirst, LeadingCommaPrefix(ctx))));
            return Doc.Concat(parts);
        }

        // `a,\n -- note\n b` first prints the comment beside the comma (it leads `b`); on the next pass the comment trails the
        // comma, so both print it the way CommaBeforeLineEndComment spaces it, or the statement falls back verbatim.
        if (TryEmitCommaBesideOwnLineComment(ctx, prevComma, out var beside, blankAfterOwnLineComment))
        {
            parts.Add(beside);
            return Doc.Concat(parts);
        }

        parts.Add(Doc.Text(","));
        var trail = EmitTrailingComments(ctx, prevComma);
        parts.Add(trail);
        if (trail.HasForcedBreak || HasTrailingCommentFollowedByNewline(prevComma))
            parts.Add(Doc.HardLine);
        else if (ctx.Options.CommaSpacing != "none")
            parts.Add(Doc.Text(" "));
        return Doc.Concat(parts);
    }

    /// <summary>
    /// A comma that starts a line and whose only trailing comment ends that line prints as <c>,  -- note</c>: the shape the
    /// first pass gives a comment that sat on its own line after the comma (<see cref="CommaBeforeItem"/>), so both passes
    /// agree. Several comments that end its line (<c>, /* a */ -- b</c>) print as trailing comments, then the line break,
    /// with the blank line below them when <paramref name="blankAfter"/>. Leading comments are the caller's.
    /// </summary>
    public static bool TryEmitCommaBesideOwnLineComment(BqFormatContext ctx, GoogleSqlToken comma, out Doc doc, bool blankAfter = false)
    {
        doc = Doc.Empty;
        if (!TrailingCommentsEndLine(ctx, comma))
            return false;
        if (!TryGetSoleOwnLineTrailingComment(comma, out var ownLine))
        {
            doc = Doc.Concat(Doc.Text(","), EmitTrailingComments(ctx, comma), blankAfter ? Doc.BlankLines(1) : Doc.HardLine);
            return true;
        }
        var formatted = BqTokenRules.FormatComment(ctx, ownLine, canConvertToLineComment: true);
        doc = Doc.Concat(
            Doc.Text(CommaBeforeLineEndComment(ctx, formatted)),
            Doc.Text(formatted),
            blankAfter ? Doc.BlankLines(1) : Doc.HardLine);
        return true;
    }

    /// <summary>
    /// The comma before a comment that ends its line, spaced as <see cref="EmitTrailingComments"/> spaces a comma's own
    /// trailing comment: a line comment by <c>trailCommentGap</c>, a block comment by one space.
    /// </summary>
    private static string CommaBeforeLineEndComment(BqFormatContext ctx, string formattedComment) =>
        formattedComment.StartsWith("--", StringComparison.Ordinal) || formattedComment.StartsWith('#')
            ? "," + new string(' ', ctx.Options.TrailCommentGap)
            : ", ";

    /// <summary>
    /// The comma that starts the line of an item, <paramref name="plain"/> unless the item opens with a single-line comment
    /// on its own line: that comment prints beside the comma, and the next pass reads it as the comma's trailing comment
    /// (<see cref="TryEmitCommaBesideOwnLineComment"/>), so it is spaced the way that pass spaces it.
    /// </summary>
    public static string CommaBeforeItem(BqFormatContext ctx, GoogleSqlToken? nextFirst, string plain)
    {
        if (nextFirst is null) return plain;
        for (var i = 0; i < nextFirst.LeadingTrivia.Count; i++)
        {
            var tr = nextFirst.LeadingTrivia[i];
            if (tr.Kind is GoogleSqlTriviaKind.NewLine or GoogleSqlTriviaKind.Whitespace) continue;
            if (!IsCommentTrivia(tr) || tr.Text.Contains('\n') || ctx.IsSentinelText(tr.Text) || !HasNewlineBeforeNextNonWs(nextFirst.LeadingTrivia, i + 1))
                return plain;
            // Only a preview: the comment's normalization is declared once, where it prints, or verification sees it twice.
            var cp = ctx.Checkpoint();
            var formatted = BqTokenRules.FormatComment(ctx, tr, canConvertToLineComment: true);
            ctx.Rollback(cp);
            return CommaBeforeLineEndComment(ctx, formatted);
        }
        return plain;
    }

    /// <summary>
    /// The line break before a list item that starts a line, then its leading comma when <paramref name="useLeading"/>.
    /// A comment on its own line after a leading comma prints as <c>, -- note</c>, and the next pass reads it as the comma's
    /// trailing comment, so a blank line stays on the side of the comment where it was rather than moving before the comma.
    /// </summary>
    public static Doc EmitItemLineBreak(
        BqFormatContext ctx,
        GoogleSqlToken? prevComma,
        GoogleSqlToken? nextFirst,
        bool useLeading,
        bool hasLeadingBlankLine,
        bool allowBlankLines)
    {
        var allowBlank = allowBlankLines && ctx.Options.MaxBlankLines > 0;
        if (!useLeading)
            return allowBlank && hasLeadingBlankLine ? Doc.BlankLines(1) : Doc.HardLine;
        if (prevComma is not null && TrailingCommentsEndLine(ctx, prevComma))
        {
            var before = allowBlank && NewlinesBeforeComment(prevComma.LeadingTrivia) > 0;
            // A blank line between leading comments is kept whatever the list's own blank-line policy (EmitLeadingComments),
            // so the one after this comment, which led the item on the first pass, is kept the same way.
            var after = BlankLineAfterCommaComment(ctx, nextFirst);
            return Doc.Concat(before ? Doc.BlankLines(1) : Doc.HardLine, EmitLeadingComma(ctx, prevComma, nextFirst, blankAfterOwnLineComment: after));
        }
        return Doc.Concat(allowBlank && hasLeadingBlankLine ? Doc.BlankLines(1) : Doc.HardLine, EmitLeadingComma(ctx, prevComma, nextFirst));
    }

    /// <summary>
    /// Whether <paramref name="comma"/>'s trailing comments, one or several (<c>, /* a */ -- b</c>), end its line. On the first
    /// pass they led the next item, so a blank line below them stays below them on every pass rather than moving above the
    /// comma.
    /// </summary>
    private static bool TrailingCommentsEndLine(BqFormatContext ctx, GoogleSqlToken comma)
    {
        var any = false;
        foreach (var tr in comma.TrailingTrivia)
        {
            if (!IsCommentTrivia(tr)) continue;
            if (tr.Text.Contains('\n') || ctx.IsSentinelText(tr.Text)) return false;
            any = true;
        }
        return any && comma.TrailingTrivia[^1].Kind == GoogleSqlTriviaKind.NewLine;
    }

    private static int NewlinesBeforeComment(IReadOnlyList<GoogleSqlTrivia> trivia)
    {
        var count = 0;
        for (var i = 0; i < trivia.Count; i++)
        {
            if (trivia[i].Kind == GoogleSqlTriviaKind.NewLine) count++;
            else if (IsCommentTrivia(trivia[i])) break;
        }
        return count;
    }

    /// <summary>
    /// Whether a blank line separates a comma's line-ending comment from <paramref name="next"/>, the item after it. On the
    /// first pass that comment led the item and kept the blank line below it (EmitLeadingComments), so the comma keeps it too.
    /// </summary>
    public static bool BlankLineAfterCommaComment(BqFormatContext ctx, GoogleSqlToken? next) =>
        ctx.Options.MaxBlankLines > 0 && next is not null && NewlinesBeforeContent(next.LeadingTrivia) > 0;

    private static int NewlinesBeforeContent(IReadOnlyList<GoogleSqlTrivia> trivia)
    {
        var count = 0;
        for (var i = 0; i < trivia.Count; i++)
        {
            if (trivia[i].Kind == GoogleSqlTriviaKind.NewLine) count++;
            else if (trivia[i].Kind != GoogleSqlTriviaKind.Whitespace) break;
        }
        return count;
    }

    /// <summary>Space between keyword and '(' per <c>kwBeforeParenSpace</c>.</summary>
    public static string KwParenSpace(BqFormatContext ctx, GoogleSqlToken kwTok, GoogleSqlToken openParen) =>
        ctx.Options.KwBeforeParenSpace switch
        {
            "compact" => "",
            "preserve" => HasHorizontalSpaceBetween(kwTok, openParen) ? " " : "",
            _ => " "
        };

    /// <summary>Space between function/cast name and '(' per <c>fnParenSpace</c>.</summary>
    public static string FnParenSpace(BqFormatContext ctx, GoogleSqlToken nameLastTok, GoogleSqlToken openParen) =>
        // A block comment that ends the name's trivia keeps a space on both sides (`UNNEST /* c */ (`), as it is printed.
        EndsWithInlineBlockComment(ctx, nameLastTok.TrailingTrivia) ? " " : ctx.Options.FnParenSpace switch
        {
            "before" => " ",
            "preserve" => HasHorizontalSpaceBetween(nameLastTok, openParen) ? " " : "",
            _ => ""
        };

    private static bool EndsWithInlineBlockComment(BqFormatContext ctx, IReadOnlyList<GoogleSqlTrivia> trivia)
    {
        for (var i = trivia.Count - 1; i >= 0; i--)
        {
            if (trivia[i].Kind is GoogleSqlTriviaKind.Whitespace or GoogleSqlTriviaKind.NewLine) continue;
            return trivia[i].Kind == GoogleSqlTriviaKind.BlockComment && !trivia[i].Text.Contains('\n') && !ctx.IsSentinelText(trivia[i].Text);
        }
        return false;
    }

    /// <summary>Space inside grouping parentheses per <c>parenSpace</c>.</summary>
    public static (string OpenPad, string ClosePad) GroupingParenPadding(
        BqFormatContext ctx,
        GoogleSqlToken openParen,
        GoogleSqlToken? firstInner,
        GoogleSqlToken? lastInner,
        GoogleSqlToken closeParen) =>
        ctx.Options.ParenSpace switch
        {
            "inside" => (" ", " "),
            "preserve" => (
                firstInner is not null && HasHorizontalSpaceBetween(openParen, firstInner) ? " " : "",
                lastInner is not null && HasHorizontalSpaceBetween(lastInner, closeParen) ? " " : ""
            ),
            _ => ("", "")
        };

    /// <summary>
    /// C1 / SF6: Returns <see langword="true"/> if <paramref name="doc"/> contains any forced break OTHER than
    /// a single <see cref="LineSuffixDoc"/> that <see cref="SqlFormatCore.Print"/> will defer to the end of the line
    /// without inserting an internal line break.
    /// Runs in strict O(N) time with zero stack copying and ticks cancellation via <paramref name="ctx"/>.
    /// </summary>
    public static bool HasInternalForcedBreak(Doc doc, BqFormatContext? ctx = null)
    {
        if (!doc.HasForcedBreak) return false;
        var sawTrailingSuffix = false;
        var stack = new List<Doc>(16) { doc };
        while (stack.Count > 0)
        {
            ctx?.Tick();
            var lastIdx = stack.Count - 1;
            var cur = stack[lastIdx];
            stack.RemoveAt(lastIdx);
            switch (cur)
            {
                case EmptyDoc:
                    break;
                case TrailingBlockCommentDoc:
                    if (sawTrailingSuffix) return true;
                    break;
                case TextDoc t:
                    // A comment that began its own line keeps it, so the clause or list it is in breaks.
                    if (t.IsLineComment || t.OwnLine || t.Value.Contains('\n')) return true;
                    if (sawTrailingSuffix && !string.IsNullOrWhiteSpace(t.Value) && t.Value is not ("," or ";"))
                        return true;
                    break;
                case VerbatimDoc v:
                    if (v.Value.Contains('\n')) return true;
                    if (sawTrailingSuffix)
                        return true;
                    break;
                case LineDoc l:
                    if (l.Hard) return true;
                    if (sawTrailingSuffix && !l.Soft) return true;
                    break;
                case LineSuffixDoc suf:
                    if (sawTrailingSuffix || suf.Value.Contains('\n'))
                        return true;
                    sawTrailingSuffix = true;
                    break;
                case ConcatDoc c:
                    for (var i = c.Parts.Count - 1; i >= 0; i--)
                        stack.Add(c.Parts[i]);
                    break;
                case FillDoc f:
                    for (var i = f.Parts.Count - 1; i >= 0; i--)
                        stack.Add(f.Parts[i]);
                    break;
                case IndentDoc ind:
                    stack.Add(ind.Content);
                    break;
                case AlignDoc al:
                    stack.Add(al.Content);
                    break;
                case GroupDoc grp:
                    if (grp.ForceBreak) return true;
                    stack.Add(grp.Content);
                    break;
                default:
                    return true;
            }
        }
        return false;
    }

    /// <summary>
    /// Pure flat-line renderer over an already-built <see cref="Doc"/> (zero AST re-walk, zero duplicate edits).
    /// Returns <see langword="false"/> if the doc contains any forced break, line comment, or multi-line verbatim text.
    /// Runs in strict O(N) time and ticks cancellation via <paramref name="ctx"/>.
    /// </summary>
    public static bool TryRenderDocFlat(
        Doc doc,
        out string flatText,
        List<(string Rule, string Before, string After)>? pendingBlockEdits = null,
        bool allowFill = true,
        BqFormatContext? ctx = null,
        int maxLength = int.MaxValue)
    {
        if (doc.HasForcedBreak)
        {
            flatText = "";
            return false;
        }
        if (ctx is not null && ctx.PrintConfig.MaxOutputCharacters > 0 && ctx.PrintConfig.MaxOutputCharacters < maxLength)
            maxLength = ctx.PrintConfig.MaxOutputCharacters;
        var sb = new StringBuilder(64);
        var stack = new List<Doc>(16) { doc };
        while (stack.Count > 0)
        {
            ctx?.Tick();
            var lastIdx = stack.Count - 1;
            var cur = stack[lastIdx];
            stack.RemoveAt(lastIdx);
            switch (cur)
            {
                case EmptyDoc:
                    break;
                case TextDoc t:
                    if (t.IsLineComment || t.Value.Contains('\n')) { flatText = ""; return false; }
                    sb.Append(t.Value);
                    if (sb.Length > maxLength) { flatText = ""; return false; }
                    break;
                case TrailingBlockCommentDoc blk:
                    if (sb.Length > 0) sb.Append(' ');
                    sb.Append(blk.BlockText);
                    if (sb.Length > maxLength) { flatText = ""; return false; }
                    if (!string.Equals(blk.OriginalText, blk.BlockText, StringComparison.Ordinal))
                        pendingBlockEdits?.Add(("normCommentSpace", blk.OriginalText, blk.BlockText));
                    break;
                case VerbatimDoc v:
                    if (v.Value.Contains('\n')) { flatText = ""; return false; }
                    sb.Append(v.Value);
                    if (sb.Length > maxLength) { flatText = ""; return false; }
                    break;
                case LineDoc l:
                    if (l.Hard) { flatText = ""; return false; }
                    if (!l.Soft)
                    {
                        sb.Append(' ');
                        if (sb.Length > maxLength) { flatText = ""; return false; }
                    }
                    break;
                case ConcatDoc c:
                    for (var i = c.Parts.Count - 1; i >= 0; i--)
                        stack.Add(c.Parts[i]);
                    break;
                case FillDoc f when allowFill:
                    for (var i = f.Parts.Count - 1; i >= 0; i--)
                        stack.Add(f.Parts[i]);
                    break;
                case IndentDoc ind:
                    stack.Add(ind.Content);
                    break;
                case AlignDoc al:
                    stack.Add(al.Content);
                    break;
                case GroupDoc grp:
                    if (grp.ForceBreak) { flatText = ""; return false; }
                    stack.Add(grp.Content);
                    break;
                default:
                    flatText = "";
                    return false;
            }
        }
        flatText = sb.ToString();
        return true;
    }

    /// <summary>
    /// Extracts an optional single trailing <see cref="LineSuffixDoc"/> (or end-of-row <see cref="TrailingBlockCommentDoc"/>
    /// when <paramref name="allowConvertEndBlock"/> is <see langword="true"/>) from a doc if the rest renders flat,
    /// enabling alignment tables and inline-width checks to preserve trailing comments cleanly.
    /// Runs in strict O(N) time with zero stack copying and ticks cancellation via <paramref name="ctx"/>.
    /// <paramref name="ownLine"/> says what a comment that began its own line does to an aligned cell (<see cref="OwnLineComments"/>).
    /// </summary>
    public static bool TryRenderDocFlatWithSuffix(
        Doc doc,
        out string flatText,
        out string? trailingComment,
        out int trailingGap,
        List<(string Rule, string Before, string After)>? pendingBlockEdits = null,
        bool allowConvertEndBlock = true,
        bool allowFill = true,
        bool excludeEndBlockComment = false,
        BqFormatContext? ctx = null,
        int maxLength = int.MaxValue,
        OwnLineComments ownLine = OwnLineComments.Flatten)
    {
        trailingComment = null;
        trailingGap = 2;
        if (ctx is not null && ctx.PrintConfig.MaxOutputCharacters > 0 && ctx.PrintConfig.MaxOutputCharacters < maxLength)
            maxLength = ctx.PrintConfig.MaxOutputCharacters;
        var sb = new StringBuilder(64);
        var stack = new List<Doc>(16) { doc };
        List<TrailingBlockCommentDoc>? pendingBlocks = null;
        StringBuilder? pendingWs = null;

        bool FlushPendingBlocksToSb()
        {
            if (pendingBlocks is not null && pendingBlocks.Count > 0)
            {
                for (var p = 0; p < pendingBlocks.Count; p++)
                {
                    var b = pendingBlocks[p];
                    if (sb.Length > 0) sb.Append(' ');
                    sb.Append(b.BlockText);
                    if (sb.Length > maxLength) return false;
                    if (!string.Equals(b.OriginalText, b.BlockText, StringComparison.Ordinal))
                        pendingBlockEdits?.Add(("normCommentSpace", b.OriginalText, b.BlockText));
                }
                pendingBlocks.Clear();
            }
            if (pendingWs is { Length: > 0 })
            {
                sb.Append(pendingWs);
                pendingWs.Clear();
                if (sb.Length > maxLength) return false;
            }
            return true;
        }

        while (stack.Count > 0)
        {
            ctx?.Tick();
            var lastIdx = stack.Count - 1;
            var cur = stack[lastIdx];
            stack.RemoveAt(lastIdx);
            switch (cur)
            {
                case EmptyDoc:
                    break;
                case TextDoc t:
                    if (t.IsLineComment || t.Value.Contains('\n')) { flatText = ""; return false; }
                    if (t.OwnLine && (ownLine == OwnLineComments.Reject || (ownLine == OwnLineComments.AtRowStart && (sb.Length > 0 || pendingBlocks is { Count: > 0 }))))
                    {
                        flatText = "";
                        return false;
                    }
                    if (trailingComment is not null)
                    {
                        if (string.IsNullOrWhiteSpace(t.Value)) break;
                        if (t.Value is "," or ";")
                        {
                            sb.Append(t.Value);
                            if (sb.Length > maxLength) { flatText = ""; return false; }
                            break;
                        }
                        flatText = "";
                        return false;
                    }
                    if (!string.IsNullOrWhiteSpace(t.Value))
                    {
                        if (!FlushPendingBlocksToSb()) { flatText = ""; return false; }
                    }
                    else if (pendingBlocks is { Count: > 0 })
                    {
                        // H1: Buffer whitespace following pending block comments separately so flushing
                        // emits `a /* c */ + 1` (never `a  /* c */+ 1`) and discarding end blocks drops trailing spaces.
                        pendingWs ??= new StringBuilder(4);
                        pendingWs.Append(t.Value);
                        break;
                    }
                    sb.Append(t.Value);
                    if (sb.Length > maxLength) { flatText = ""; return false; }
                    break;
                case TrailingBlockCommentDoc blk:
                    if (trailingComment is not null) { flatText = ""; return false; }
                    if (pendingWs is { Length: > 0 }) pendingWs.Clear();
                    pendingBlocks ??= new List<TrailingBlockCommentDoc>(2);
                    pendingBlocks.Add(blk);
                    break;
                case VerbatimDoc v:
                    if (v.Value.Contains('\n')) { flatText = ""; return false; }
                    if (trailingComment is not null) { flatText = ""; return false; }
                    if (!FlushPendingBlocksToSb()) { flatText = ""; return false; }
                    sb.Append(v.Value);
                    if (sb.Length > maxLength) { flatText = ""; return false; }
                    break;
                case LineDoc l:
                    if (l.Hard) { flatText = ""; return false; }
                    if (!l.Soft)
                    {
                        if (trailingComment is not null) { flatText = ""; return false; }
                        if (!FlushPendingBlocksToSb()) { flatText = ""; return false; }
                        sb.Append(' ');
                        if (sb.Length > maxLength) { flatText = ""; return false; }
                    }
                    break;
                case LineSuffixDoc suf:
                    if (trailingComment is not null || suf.Value.Contains('\n'))
                    {
                        flatText = "";
                        return false;
                    }
                    if (pendingBlocks is { Count: > 0 })
                    {
                        if (excludeEndBlockComment)
                        {
                            for (var p = 0; p < pendingBlocks.Count; p++)
                            {
                                var b = pendingBlocks[p];
                                if (!string.Equals(b.OriginalText, b.BlockText, StringComparison.Ordinal))
                                    pendingBlockEdits?.Add(("normCommentSpace", b.OriginalText, b.BlockText));
                            }
                            pendingBlocks.Clear();
                            pendingWs?.Clear();
                        }
                        else
                        {
                            pendingWs?.Clear();
                            if (!FlushPendingBlocksToSb()) { flatText = ""; return false; }
                        }
                    }
                    trailingComment = suf.Value;
                    trailingGap = suf.MinGap + suf.AlignPad;
                    break;
                case ConcatDoc c:
                    for (var i = c.Parts.Count - 1; i >= 0; i--)
                        stack.Add(c.Parts[i]);
                    break;
                case FillDoc f when allowFill:
                    for (var i = f.Parts.Count - 1; i >= 0; i--)
                        stack.Add(f.Parts[i]);
                    break;
                case IndentDoc ind:
                    stack.Add(ind.Content);
                    break;
                case AlignDoc al:
                    stack.Add(al.Content);
                    break;
                case GroupDoc grp:
                    if (grp.ForceBreak) { flatText = ""; return false; }
                    stack.Add(grp.Content);
                    break;
                default:
                    flatText = "";
                    return false;
            }
        }

        // Resolve any block comments that sit strictly at the end of the doc (nothing followed them).
        if (pendingBlocks is { Count: > 0 })
        {
            if (excludeEndBlockComment)
            {
                for (var p = 0; p < pendingBlocks.Count - 1; p++)
                {
                    var b = pendingBlocks[p];
                    if (!string.Equals(b.OriginalText, b.BlockText, StringComparison.Ordinal))
                        pendingBlockEdits?.Add(("normCommentSpace", b.OriginalText, b.BlockText));
                }
                var lastBlk = pendingBlocks[^1];
                if (lastBlk.CanConvertToLine && allowConvertEndBlock && trailingComment is null)
                {
                    trailingComment = lastBlk.LineText;
                    trailingGap = lastBlk.Gap;
                    pendingBlockEdits?.Add(("commentStyle", lastBlk.OriginalText, lastBlk.LineText));
                }
                else
                {
                    if (trailingComment is null)
                    {
                        trailingComment = lastBlk.BlockText;
                        trailingGap = 1;
                    }
                    if (!string.Equals(lastBlk.OriginalText, lastBlk.BlockText, StringComparison.Ordinal))
                        pendingBlockEdits?.Add(("normCommentSpace", lastBlk.OriginalText, lastBlk.BlockText));
                }
            }
            else
            {
                for (var p = 0; p < pendingBlocks.Count - 1; p++)
                {
                    var b = pendingBlocks[p];
                    if (sb.Length > 0) sb.Append(' ');
                    sb.Append(b.BlockText);
                    if (!string.Equals(b.OriginalText, b.BlockText, StringComparison.Ordinal))
                        pendingBlockEdits?.Add(("normCommentSpace", b.OriginalText, b.BlockText));
                }
                var lastBlk = pendingBlocks[^1];
                if (lastBlk.CanConvertToLine && allowConvertEndBlock && trailingComment is null)
                {
                    trailingComment = lastBlk.LineText;
                    trailingGap = lastBlk.Gap;
                    pendingBlockEdits?.Add(("commentStyle", lastBlk.OriginalText, lastBlk.LineText));
                }
                else
                {
                    if (sb.Length > 0) sb.Append(' ');
                    sb.Append(lastBlk.BlockText);
                    if (!string.Equals(lastBlk.OriginalText, lastBlk.BlockText, StringComparison.Ordinal))
                        pendingBlockEdits?.Add(("normCommentSpace", lastBlk.OriginalText, lastBlk.BlockText));
                }
                if (sb.Length > maxLength) { flatText = ""; return false; }
            }
        }

        flatText = sb.ToString();
        return true;
    }

    /// <summary>Item descriptor for the unified 6-way / fill comma-separated list formatter.</summary>
    public sealed record ListItemSpec(
        Doc Content,
        GoogleSqlToken? FirstToken,
        GoogleSqlToken? LastToken,
        GoogleSqlToken? SourceComma,
        bool HasLeadingBlankLine = false);

    /// <summary>
    /// Formats a comma-separated list using the canonical 6-way layout enum
    /// (<c>preserve | inline | inlineIfFits | breakOverN | respectFirstBreak | alwaysBreak</c>)
    /// plus width-driven <c>fill</c>, honoring <c>commaPos</c> per context, <c>commaSpacing</c>,
    /// inline safety invariants, and BigQuery trailing-comma preservation/normalization.
    /// </summary>
    public static Doc FormatDelimitedList(
        BqFormatContext ctx,
        IReadOnlyList<ListItemSpec> items,
        string layoutMode,
        int breakOverN,
        string commaContext,
        GoogleSqlToken? openContainerToken = null,
        bool allowAddTrailingComma = false,
        bool preserveBlankLines = false,
        int estimatedPrefixWidth = 0,
        bool isSingleItemMultiLine = false,
        bool isOpenEnded = false)
    {
        if (items.Count == 0) return Doc.Empty;

        var commaPos = ctx.ResolveCommaPos(commaContext);
        var anyForcedBreak = false;
        var anyTemplateGap = false;
        for (var i = 0; i < items.Count; i++)
        {
            if (i < items.Count - 1 && HasTemplateBlockSentinelInGap(ctx, items[i].LastToken, items[i].SourceComma, items[i + 1].FirstToken))
                anyTemplateGap = true;
            if (anyForcedBreak) continue;
            var isLastOpen = isOpenEnded && i == items.Count - 1;
            var itemForced = isLastOpen ? HasInternalForcedBreak(items[i].Content, ctx) : items[i].Content.HasForcedBreak;
            if (itemForced) { anyForcedBreak = true; continue; }
            // A blank line breaks the list only where it is kept: under maxBlankLines 0 the next pass no longer sees it.
            if (preserveBlankLines && ctx.Options.MaxBlankLines > 0 && i > 0 && items[i].HasLeadingBlankLine) { anyForcedBreak = true; continue; }
            var isLast = i == items.Count - 1;
            if (items[i].SourceComma is { } sc && HasAnyComment(sc) && !(isLast && FinalCommaCommentMovesPastSemicolon(ctx, items[i]))) { anyForcedBreak = true; continue; }
            if (isLast && LineCommentMovesPastFinalComma(ctx, items[i])) { anyForcedBreak = true; continue; }
        }

        // Check source first-break for `respectFirstBreak` (including newlines on the intervening comma!)
        var sourceFirstBroken = false;
        if (openContainerToken is not null && items[0].FirstToken is { } firstItemTok)
            sourceFirstBroken = HasNewlineBetween(openContainerToken, firstItemTok);
        if (!sourceFirstBroken && items.Count > 1)
            sourceFirstBroken = HasNewlineBetweenWithSeparator(items[0].LastToken, items[0].SourceComma, items[1].FirstToken);

        // Determine effective mode:
        // - preserve: keep source line breaks between items
        // - inline: single line unless forced break (comment / multi-line item)
        // - inlineIfFits: single line if fits MaxLineWidth, else break all
        // - breakOverN: break all if items.Count > breakOverN, else inlineIfFits
        // - respectFirstBreak: break all if sourceFirstBroken, else inlineIfFits
        // - alwaysBreak: break all
        // - fill: greedy width-driven packing via Doc.Fill
        if (layoutMode == "preserve")
        {
            return BuildPreserveList(ctx, items, commaPos, allowAddTrailingComma, preserveBlankLines, isSingleItemMultiLine);
        }

        if (layoutMode == "fill" && !anyForcedBreak && !anyTemplateGap && commaPos != "leading")
        {
            return BuildFillList(ctx, items, isOpenEnded);
        }

        var forceBreak = anyForcedBreak || layoutMode switch
        {
            "alwaysBreak" => true,
            "breakOverN" => items.Count > breakOverN,
            "respectFirstBreak" => sourceFirstBroken,
            "inline" => false,
            _ => false // inlineIfFits / fill fallback
        };

        // Measure whether an inlineIfFits list fits on one line (needed to know whether multi-line trailing comma applies)
        if (!forceBreak && layoutMode is "inlineIfFits" or "breakOverN" or "respectFirstBreak" or "fill")
        {
            var maxW = ctx.EffectiveMaxLineWidth;
            if (maxW > 0)
            {
                var flatLen = estimatedPrefixWidth;
                var canFlat = true;
                for (var i = 0; i < items.Count; i++)
                {
                    if (isOpenEnded && i == items.Count - 1)
                    {
                        if (!TryRenderDocFlatWithSuffix(items[i].Content, out var flatLast, out _, out _, excludeEndBlockComment: true, ctx: ctx, maxLength: maxW - flatLen))
                        {
                            canFlat = false;
                            break;
                        }
                        // H1: Exclude trailing line/block-comment width from inline-break threshold so Pass 1 (before `;`)
                        // and Pass 2 (after `;` migration) compute identical widths!
                        flatLen += flatLast.Length;
                    }
                    else
                    {
                        if (!TryRenderDocFlat(items[i].Content, out var flat, ctx: ctx, maxLength: maxW - flatLen))
                        {
                            canFlat = false;
                            break;
                        }
                        flatLen += flat.Length;
                    }
                    if (i < items.Count - 1) flatLen += ctx.Options.CommaSpacing == "none" ? 1 : 2;
                    if (flatLen > maxW) { canFlat = false; break; }
                }
                if (!canFlat) forceBreak = true;
            }
        }

        if (forceBreak)
        {
            return BuildMultiLineList(ctx, items, commaPos, allowAddTrailingComma, preserveBlankLines, isSingleItemMultiLine);
        }

        // Single-line (inline or fitting inlineIfFits)
        var inlineParts = new List<Doc>(items.Count * 3);
        for (var i = 0; i < items.Count; i++)
        {
            var item = items[i];
            inlineParts.Add(item.Content);
            if (i < items.Count - 1)
            {
                inlineParts.Add(EmitInlineComma(ctx, item.SourceComma, items[i + 1].FirstToken));
            }
            else
            {
                var safeAllowAdd = allowAddTrailingComma && !EndsWithProtectedSpan(ctx, item.LastToken) && !ctx.IsAtUnclosedRangeEnd(item.LastToken);
                inlineParts.Add(EmitListFinalComma(ctx, item, isMultiLine: items.Count == 1 && isSingleItemMultiLine, commaPos, safeAllowAdd));
            }
        }
        return Doc.Concat(inlineParts);
    }

    // A list's final trailing comma, and the comments beside it. The printer puts a line comment at the end of its line, so
    // one that trails the last item prints after the comma (`b -- c` then `,` prints `b,  -- c`), and after the statement's
    // `;` when that follows the comma (`b,;  -- c`). The next pass reads each comment where it printed, so the layout the
    // comments decide (whether they break the list, and the line the comma and the `;` take) must not change with that.

    /// <summary>
    /// Whether the last item ends in a line comment that prints after the list's final trailing comma, which the next pass
    /// reads as the comma's and breaks the list for, as a comment on any comma does: it breaks the list here too. A comment
    /// that moves past the statement's <c>;</c>, or stays the item's because <c>bqTrailingComma: 'remove'</c> drops the comma,
    /// does not.
    /// </summary>
    private static bool LineCommentMovesPastFinalComma(BqFormatContext ctx, ListItemSpec item) =>
        LineCommentMovesPastFinalComma(ctx, item.Content, item.SourceComma);

    internal static bool LineCommentMovesPastFinalComma(BqFormatContext ctx, Doc lastItem, GoogleSqlToken? finalComma) =>
        finalComma is not null && FinalCommaKept(ctx, finalComma) && !ctx.SemicolonFollows(finalComma) && EndsWithLineSuffix(lastItem);

    /// <summary>
    /// Whether the final trailing comma's comments are only a line comment that moves past the statement's <c>;</c>
    /// (<c>b, -- d</c> then <c>;</c> prints <c>b,;  -- d</c>, or <c>b;  -- d</c> when <c>bqTrailingComma: 'remove'</c> drops the
    /// comma): the next pass reads it as the <c>;</c>'s, so it does not break the list.
    /// </summary>
    private static bool FinalCommaCommentMovesPastSemicolon(BqFormatContext ctx, ListItemSpec item) =>
        FinalCommaCommentMovesPastSemicolon(ctx, item.Content, item.SourceComma);

    internal static bool FinalCommaCommentMovesPastSemicolon(BqFormatContext ctx, Doc lastItem, GoogleSqlToken? finalComma) =>
        finalComma is not null && ctx.SemicolonFollows(finalComma) && !HasLeadingComment(finalComma)
        && !EndsWithLineSuffix(lastItem) && TrailingCommentsPrintAsLineComment(ctx, finalComma, only: true);

    /// <summary>
    /// Whether a final trailing comma with comments of its own takes a line of its own because the last item ends in a line
    /// comment (<c>b -- c</c> then <c>, /* d */</c>). Printed after the item, the comma's comments went to the next line
    /// below <c>b,  -- c</c>, where the next pass read them as the next clause's or the <c>;</c>'s and moved them, or (a line
    /// comment before a <c>;</c>) as the next statement's, and the whole script aborted.
    /// </summary>
    private static bool FinalCommaStartsLine(BqFormatContext ctx, ListItemSpec item) =>
        item.SourceComma is { } comma && FinalCommaKept(ctx, comma) && HasTrailingComment(comma) && !HasLeadingComment(comma)
        && EndsWithLineSuffix(item);

    /// <summary>
    /// Whether the statement's <c>;</c> takes a line of its own after a final comma that starts its line (after the item's
    /// line comment, <see cref="FinalCommaStartsLine"/>, or its own comments above it) and ends in a line comment. Printed
    /// after the comma, the <c>;</c> went before that comment (<c>,;  -- d</c>), which the next pass read as the <c>;</c>'s
    /// and laid out differently; and a comment above the <c>;</c> prints beside such a comma, where the next pass reads it
    /// as the comma's.
    /// </summary>
    private static bool BreakBeforeSemicolonAfterFinalComma(BqFormatContext ctx, ListItemSpec item) =>
        item.SourceComma is { } comma && FinalCommaKept(ctx, comma) && ctx.SemicolonFollows(comma)
        && (FinalCommaStartsLine(ctx, item) || HasStandaloneLeadingComment(comma))
        && TrailingCommentsPrintAsLineComment(ctx, comma, only: false);

    private static bool FinalCommaKept(BqFormatContext ctx, GoogleSqlToken comma) => !RemovesFinalComma(ctx, comma);

    /// <summary>
    /// Whether <c>bqTrailingComma: 'remove'</c> drops a list's final comma here. One before a protected span or at an
    /// unclosed range end stays. One with comments of its own drops here only when its only comment is a line comment the
    /// statement's <c>;</c> takes either way (<c>b, -- c</c> then <c>;</c>) and the last item does not end in a line comment.
    /// Printed after the last item, any other's comments become that item's on the next pass, which can lay the list out
    /// differently (inline, aligned, or with the comma's line comment below the <c>;</c> as the next statement's): a first
    /// run collects those commas (<see cref="BqFormatContext.CommentedFinalCommas"/>), and the formatter then removes them
    /// from the text before it lays it out, as the next pass reads it (<see cref="BigQueryFormatter"/>).
    /// </summary>
    public static bool RemovesFinalComma(BqFormatContext ctx, GoogleSqlToken? comma)
    {
        if (comma is null || !ctx.CanNormalize("bqTrailingComma") || ctx.Options.BqTrailingComma != "remove"
            || EndsWithProtectedSpan(ctx, comma) || ctx.IsAtUnclosedRangeEnd(comma))
            return false;
        if (!HasAnyComment(comma)) return true;
        if (ctx.SemicolonFollows(comma) && !HasLeadingComment(comma) && TrailingCommentsPrintAsLineComment(ctx, comma, only: true)
            && !(ctx.CodeBeforeStatementSemicolonToken is { } lastItemEnd && EndsWithLineComment(lastItemEnd)))
            return true;
        // A comment above the comma keeps it: removed, its line is left empty below the comment, a blank line.
        if (ctx.CommentedFinalCommas is not { } collected || HasLeadingComment(comma)) return false;
        collected.Add(comma);
        return true;
    }

    private static bool EndsWithLineSuffix(ListItemSpec item) => EndsWithLineSuffix(item.Content);

    private static bool EndsWithLineSuffix(Doc item) => ContainsLineSuffix(SplitTrailingCommentDoc(item).TrailingComment);

    /// <summary>
    /// Whether <paramref name="comma"/>'s trailing comments print with a line comment (<paramref name="only"/>: nothing
    /// else), previewed so their normalization is declared once, where they print.
    /// </summary>
    private static bool TrailingCommentsPrintAsLineComment(BqFormatContext ctx, GoogleSqlToken comma, bool only)
    {
        if (!HasTrailingComment(comma)) return false;
        var cp = ctx.Checkpoint();
        var trail = EmitTrailingComments(ctx, comma);
        ctx.Rollback(cp);
        if (!ContainsLineSuffix(trail)) return false;
        return !only || trail is LineSuffixDoc || (trail is ConcatDoc c && c.Parts.All(p => p is LineSuffixDoc or EmptyDoc));
    }

    private static Doc EmitListFinalComma(BqFormatContext ctx, ListItemSpec item, bool isMultiLine, string commaPos, bool allowAdd)
    {
        var comma = EmitFinalTrailingComma(ctx, item.SourceComma, isMultiLine, commaPos, allowAdd);
        if (comma is EmptyDoc) return comma;
        if (BreakBeforeSemicolonAfterFinalComma(ctx, item)) ctx.BreakBeforeStatementSemicolon = true;
        return FinalCommaStartsLine(ctx, item) ? Doc.Concat(Doc.HardLine, comma) : comma;
    }

    internal static (Doc Core, Doc TrailingComment) SplitTrailingCommentDoc(Doc doc)
    {
        switch (doc)
        {
            case LineSuffixDoc:
            case TrailingBlockCommentDoc:
                return (Doc.Empty, doc);
            case ConcatDoc c when c.Parts.Count > 0:
            {
                var lastNonEmpty = -1;
                for (var i = c.Parts.Count - 1; i >= 0; i--)
                {
                    if (c.Parts[i] is not EmptyDoc) { lastNonEmpty = i; break; }
                }
                if (lastNonEmpty < 0) return (doc, Doc.Empty);
                var (subCore, subTrail) = SplitTrailingCommentDoc(c.Parts[lastNonEmpty]);
                if (subTrail is EmptyDoc) return (doc, Doc.Empty);
                var rebuilt = new List<Doc>(c.Parts.Count);
                for (var i = 0; i < c.Parts.Count; i++)
                {
                    if (i == lastNonEmpty)
                    {
                        if (subCore is not EmptyDoc) rebuilt.Add(subCore);
                    }
                    else
                    {
                        rebuilt.Add(c.Parts[i]);
                    }
                }
                return (rebuilt.Count == 0 ? Doc.Empty : Doc.Concat(rebuilt), subTrail);
            }
            case IndentDoc ind:
            {
                var (subCore, subTrail) = SplitTrailingCommentDoc(ind.Content);
                return subTrail is EmptyDoc ? (doc, Doc.Empty) : (subCore is EmptyDoc ? Doc.Empty : new IndentDoc(subCore, ind.Steps, ind.IsContinuation), subTrail);
            }
            case AlignDoc al:
            {
                var (subCore, subTrail) = SplitTrailingCommentDoc(al.Content);
                return subTrail is EmptyDoc ? (doc, Doc.Empty) : (subCore is EmptyDoc ? Doc.Empty : new AlignDoc(al.Spaces, subCore), subTrail);
            }
            case GroupDoc grp:
            {
                var (subCore, subTrail) = SplitTrailingCommentDoc(grp.Content);
                return subTrail is EmptyDoc ? (doc, Doc.Empty) : (subCore is EmptyDoc ? Doc.Empty : new GroupDoc(subCore, grp.ForceBreak), subTrail);
            }
            default:
                return (doc, Doc.Empty);
        }
    }

    private static Doc BuildFillList(BqFormatContext ctx, IReadOnlyList<ListItemSpec> items, bool isOpenEnded)
    {
        var fillParts = new List<Doc>(items.Count * 2);
        var commaSpace = ctx.Options.CommaSpacing == "none" ? "" : " ";
        Doc hoistedTrail = Doc.Empty;
        for (var i = 0; i < items.Count; i++)
        {
            var item = items[i];
            if (i < items.Count - 1)
            {
                fillParts.Add(Doc.Concat(item.Content, Doc.Text(",")));
                fillParts.Add(commaSpace.Length == 0 ? Doc.SoftLine : Doc.Line);
            }
            else
            {
                // R7-H1: For open-ended fill lists (e.g. multi-row INSERT VALUES), hoist ALL trailing LineSuffixDoc /
                // TrailingBlockCommentDoc nodes outside Doc.Fill(...) so Pass 1 and Pass 2 pack identically across `;` migration!
                var lastContent = item.Content;
                if (isOpenEnded)
                {
                    var hoistedParts = new List<Doc>();
                    while (true)
                    {
                        var (nextCore, nextTrail) = SplitTrailingCommentDoc(lastContent);
                        if (nextTrail is EmptyDoc) break;
                        lastContent = nextCore;
                        hoistedParts.Add(nextTrail);
                    }
                    if (hoistedParts.Count > 0)
                    {
                        hoistedParts.Reverse();
                        hoistedTrail = Doc.Concat(hoistedParts);
                    }
                }
                var trailing = EmitFinalTrailingComma(ctx, item.SourceComma, isMultiLine: false, "trailing", allowAdd: false);
                fillParts.Add(Doc.Concat(lastContent, trailing));
            }
        }
        var fillDoc = Doc.Fill(fillParts);
        return hoistedTrail is not EmptyDoc ? Doc.Concat(fillDoc, hoistedTrail) : fillDoc;
    }

    private static Doc BuildPreserveList(
        BqFormatContext ctx,
        IReadOnlyList<ListItemSpec> items,
        string commaPos,
        bool allowAddTrailingComma,
        bool preserveBlankLines,
        bool isSingleItemMultiLine)
    {
        var isMultiLine = items.Count == 1 && isSingleItemMultiLine;
        for (var i = 0; i < items.Count - 1; i++)
        {
            if (HasNewlineBetweenWithSeparator(items[i].LastToken, items[i].SourceComma, items[i + 1].FirstToken))
            {
                isMultiLine = true;
                break;
            }
        }

        // Whether each item breaks the line after it. An item that prints a line break (a multi-line item, a comment on its
        // own line) does; so does one that a trailing comma's own-line comments now lead: the next pass reads them as that
        // item's, so counting them only then laid the items after it out differently on each pass.
        var broken = new bool[items.Count];
        var forced = items[0].Content.HasForcedBreak;
        for (var i = 0; i < items.Count - 1; i++)
        {
            broken[i] = forced || HasNewlineBetweenWithSeparator(items[i].LastToken, items[i].SourceComma, items[i + 1].FirstToken);
            forced = items[i + 1].Content.HasForcedBreak
                || (broken[i] && !ResolveEffectiveCommaPosForPair(ctx, commaPos, items[i].LastToken, items[i].SourceComma, items[i + 1].FirstToken)
                    && CommaCommentsMoveBelowComma(ctx, items[i].SourceComma));
        }

        var parts = new List<Doc>(items.Count * 4);
        for (var i = 0; i < items.Count; i++)
        {
            var item = items[i];
            var isLast = i == items.Count - 1;
            var breakAfter = !isLast && broken[i];

            if (i > 0)
            {
                var prev = items[i - 1];
                if (broken[i - 1])
                {
                    var useLeading = ResolveEffectiveCommaPosForPair(ctx, commaPos, prev.LastToken, prev.SourceComma, item.FirstToken);
                    parts.Add(EmitItemLineBreak(ctx, prev.SourceComma, item.FirstToken, useLeading, item.HasLeadingBlankLine, preserveBlankLines));
                }
            }

            parts.Add(item.Content);

            if (!isLast)
            {
                if (breakAfter)
                {
                    var useLeading = ResolveEffectiveCommaPosForPair(ctx, commaPos, item.LastToken, item.SourceComma, items[i + 1].FirstToken);
                    if (!useLeading)
                    {
                        EmitTrailingCommaWithComments(ctx, item.SourceComma, parts);
                    }
                }
                else
                {
                    parts.Add(EmitInlineComma(ctx, item.SourceComma, items[i + 1].FirstToken));
                }
            }
            else
            {
                var safeAllowAdd = allowAddTrailingComma && !EndsWithProtectedSpan(ctx, item.LastToken) && !ctx.IsAtUnclosedRangeEnd(item.LastToken);
                parts.Add(EmitListFinalComma(ctx, item, isMultiLine, commaPos, safeAllowAdd));
            }
        }
        return Doc.Concat(parts);
    }

    private static Doc BuildMultiLineList(
        BqFormatContext ctx,
        IReadOnlyList<ListItemSpec> items,
        string commaPos,
        bool allowAddTrailingComma,
        bool preserveBlankLines,
        bool isSingleItemMultiLine)
    {
        var finalIsMultiLine = items.Count > 1 || isSingleItemMultiLine;
        var parts = new List<Doc>(items.Count * 4);
        for (var i = 0; i < items.Count; i++)
        {
            var item = items[i];
            var isLast = i == items.Count - 1;

            if (i > 0)
            {
                var prev = items[i - 1];
                var useLeading = ResolveEffectiveCommaPosForPair(ctx, commaPos, prev.LastToken, prev.SourceComma, item.FirstToken);
                var prevComma = useLeading && CommaLineCommentMovesToItem(ctx, prev.SourceComma) ? null : prev.SourceComma;
                parts.Add(EmitItemLineBreak(ctx, prevComma, item.FirstToken, useLeading, item.HasLeadingBlankLine, preserveBlankLines));
            }

            parts.Add(item.Content);

            if (!isLast)
            {
                var useLeading = ResolveEffectiveCommaPosForPair(ctx, commaPos, item.LastToken, item.SourceComma, items[i + 1].FirstToken);
                if (!useLeading)
                    EmitTrailingCommaWithComments(ctx, item.SourceComma, parts);
                else if (CommaLineCommentMovesToItem(ctx, item.SourceComma))
                    parts.Add(EmitTrailingComments(ctx, item.SourceComma!));
            }
            else
            {
                var safeAllowAdd = allowAddTrailingComma && !EndsWithProtectedSpan(ctx, item.LastToken) && !ctx.IsAtUnclosedRangeEnd(item.LastToken);
                parts.Add(EmitListFinalComma(ctx, item, isMultiLine: finalIsMultiLine, commaPos, safeAllowAdd));
            }
        }
        return Doc.Concat(parts);
    }

    /// <summary>
    /// Whether <see cref="EmitTrailingCommaWithComments"/> prints the comments before a trailing comma below it, on their
    /// own lines above the next item (comments that break the line, and no comment after the comma).
    /// </summary>
    private static bool CommaCommentsMoveBelowComma(BqFormatContext ctx, GoogleSqlToken? commaTok, Doc? lead = null) =>
        commaTok is not null && HasLeadingComment(commaTok) && !HasTrailingComment(commaTok) && !HasTemplateBlockSentinel(ctx, commaTok.LeadingTrivia)
        && (lead ?? EmitLeadingComments(ctx, commaTok)).HasForcedBreak;

    /// <summary>
    /// Emits a trailing comma with its leading and trailing comments cleanly.
    /// When a leading-comma source had standalone comments right before <c>,</c> (e.g. <c>a -- one\n -- two\n, b</c>)
    /// and no trailing comment on the comma itself, emits <c>,</c> then <c>HardLine</c> then those comments (trimming
    /// the duplicate final <c>HardLine</c>) so <c>-- one</c> flushes after <c>,</c> and <c>-- two</c> lands on its own line.
    /// </summary>
    public static void EmitTrailingCommaWithComments(BqFormatContext ctx, GoogleSqlToken? commaTok, List<Doc> parts)
    {
        if (commaTok is null)
        {
            parts.Add(Doc.Text(","));
            return;
        }
        var lead = EmitLeadingComments(ctx, commaTok);
        if (CommaCommentsMoveBelowComma(ctx, commaTok, lead))
        {
            parts.Add(Doc.Text(","));
            parts.Add(Doc.HardLine);
            parts.Add(TrimTrailingHardLine(lead));
            return;
        }
        if (lead is not EmptyDoc) parts.Add(lead);
        parts.Add(Doc.Text(","));
        var trail = EmitTrailingComments(ctx, commaTok);
        if (trail is not EmptyDoc) parts.Add(trail);
    }

    private static Doc TrimTrailingHardLine(Doc doc)
    {
        if (doc is LineDoc { Hard: true }) return Doc.Empty;
        if (doc is BlankLinesDoc bl)
            return bl.Count <= 1 ? Doc.Empty : Doc.BlankLines(bl.Count - 1);
        if (doc is ConcatDoc c && c.Parts.Count > 0)
        {
            var lastIdx = c.Parts.Count - 1;
            while (lastIdx >= 0 && c.Parts[lastIdx] is EmptyDoc) lastIdx--;
            if (lastIdx >= 0 && c.Parts[lastIdx] is LineDoc { Hard: true })
            {
                if (lastIdx == 0) return Doc.Empty;
                var trimmed = new List<Doc>(lastIdx);
                for (var i = 0; i < lastIdx; i++) trimmed.Add(c.Parts[i]);
                return Doc.Concat(trimmed);
            }
            if (lastIdx >= 0 && c.Parts[lastIdx] is BlankLinesDoc lastBl)
            {
                var trimmed = new List<Doc>(lastIdx + 1);
                for (var i = 0; i < lastIdx; i++) trimmed.Add(c.Parts[i]);
                if (lastBl.Count > 1) trimmed.Add(Doc.BlankLines(lastBl.Count - 1));
                return trimmed.Count == 0 ? Doc.Empty : Doc.Concat(trimmed);
            }
        }
        return doc;
    }

    private static bool ResolveEffectiveCommaPosForPair(
        BqFormatContext ctx,
        string commaPos,
        GoogleSqlToken? itemLast,
        GoogleSqlToken? sourceComma,
        GoogleSqlToken? nextFirst)
    {
        // Never move a comma across a JB/JC/DFB/OFF/SKIP template/directive sentinel in its leading trivia
        // or in the item gap; keep the comma on its source side so loops/conditionals stay syntactically valid.
        if (HasTemplateBlockSentinelInGap(ctx, itemLast, sourceComma, nextFirst))
            return itemLast is not null && sourceComma is not null && HasNewlineBeforeComma(itemLast, sourceComma);
        if (commaPos == "leading") return true;
        if (commaPos == "trailing") return false;
        // preserve: check if source had newline before the comma
        if (itemLast is not null && sourceComma is not null)
            return HasNewlineBeforeComma(itemLast, sourceComma);
        return false;
    }

    /// <summary>
    /// Checks whether source had a line break before <paramref name="sourceComma"/>. A column-list item's last token is its
    /// own comma, and the line break before it sits in the trailing trivia of a token the item no longer names; the comma's
    /// leading trivia then starts that line (column 1) only when such a break came before it. A line break right after a
    /// multi-line block comment before the comma does not count: <see cref="EmitLeadingComments"/> prints one there whether
    /// or not the source had it (`a /* m` ... `l */, -- c` puts the comma on the next line), so counting it made the next
    /// pass read a trailing comma as a leading one.
    /// </summary>
    internal static bool HasNewlineBeforeComma(GoogleSqlToken itemLast, GoogleSqlToken sourceComma)
    {
        if (!ReferenceEquals(itemLast, sourceComma)) return HasNewlineBetweenBesideComments(itemLast, sourceComma);
        var lead = sourceComma.LeadingTrivia;
        return HasNewlineBesideComments(lead) || (lead.Count > 0 ? lead[0].Column : sourceComma.Column) == 1;
    }

    /// <summary>
    /// Handles BigQuery trailing comma on the final item of a list:
    /// - Layout-only runs (<c>Classes.Normalize == false</c>) NEVER drop an existing trailing comma!
    /// - <c>add</c> applies ONLY on multi-line SELECT lists when not using leading commas.
    /// - <c>remove</c> drops an existing trailing comma and records the declared Normalize edit.
    /// </summary>
    public static Doc EmitFinalTrailingComma(
        BqFormatContext ctx,
        GoogleSqlToken? sourceTrailingComma,
        bool isMultiLine,
        string effectiveCommaPos,
        bool allowAdd)
    {
        var hasExisting = sourceTrailingComma is not null;

        if (!ctx.CanNormalize("bqTrailingComma") || ctx.Options.BqTrailingComma == "preserve")
        {
            if (!hasExisting) return Doc.Empty;
            return Doc.Concat(
                EmitLeadingComments(ctx, sourceTrailingComma!),
                Doc.Text(","),
                EmitTrailingComments(ctx, sourceTrailingComma!));
        }

        if (ctx.Options.BqTrailingComma == "remove")
        {
            if (!hasExisting) return Doc.Empty;
            // C1: Never drop an interior comma sitting before a protected span (`-- fmt: skip` / `{% if %}`) or an unclosed range
            // end, nor one with comments of its own (RemovesFinalComma).
            if (!RemovesFinalComma(ctx, sourceTrailingComma))
            {
                return Doc.Concat(
                    EmitLeadingComments(ctx, sourceTrailingComma!),
                    Doc.Text(","),
                    EmitTrailingComments(ctx, sourceTrailingComma!));
            }
            ctx.RecordEdit("normalize", "bqTrailingComma", ",", null);
            return EmitOmittedTokenComments(ctx, sourceTrailingComma);
        }

        // bqTrailingComma == "add"
        if (effectiveCommaPos == "leading")
        {
            // Defined behavior alongside leading commas: never append a dangling trailing comma on a leading-comma list;
            // preserve any existing trailing comma if present.
            if (allowAdd && isMultiLine)
            {
                ctx.RecordConflict("bqTrailingComma", "bqTrailingComma: 'add' is skipped when leading commas are active.");
            }
            if (!hasExisting) return Doc.Empty;
            return Doc.Concat(
                EmitLeadingComments(ctx, sourceTrailingComma!),
                Doc.Text(","),
                EmitTrailingComments(ctx, sourceTrailingComma!));
        }

        if (allowAdd && isMultiLine)
        {
            if (hasExisting)
            {
                return Doc.Concat(
                    EmitLeadingComments(ctx, sourceTrailingComma!),
                    Doc.Text(","),
                    EmitTrailingComments(ctx, sourceTrailingComma!));
            }
            ctx.RecordEdit("normalize", "bqTrailingComma", null, ",");
            return Doc.Text(",");
        }

        // Single-line list or non-SELECT list: keep existing trailing comma verbatim (never drop under `add`)
        if (hasExisting)
        {
            return Doc.Concat(
                EmitLeadingComments(ctx, sourceTrailingComma!),
                Doc.Text(","),
                EmitTrailingComments(ctx, sourceTrailingComma!));
        }
        return Doc.Empty;
    }

    /// <summary>
    /// Post-processes a sequence of single-line items with trailing comments to align trailing comments
    /// when <c>alignTrailComments</c> is enabled, honoring <c>maxAlignmentPadding</c>, <c>alignOutlierPolicy</c>,
    /// and <c>trailCommentGap</c>.
    /// </summary>
    public static Doc AlignTrailingCommentsOnLines(
        BqFormatContext ctx,
        IReadOnlyList<(string Code, string? Comment, bool IsBlankBefore)> lines)
    {
        if (!ctx.Options.AlignTrailComments || lines.Count <= 1)
        {
            var plain = new List<Doc>(lines.Count * 3);
            for (var i = 0; i < lines.Count; i++)
            {
                if (i > 0) plain.Add(lines[i].IsBlankBefore && ctx.Options.MaxBlankLines > 0 ? Doc.BlankLines(1) : Doc.HardLine);
                plain.Add(Doc.Text(lines[i].Code));
                if (!string.IsNullOrEmpty(lines[i].Comment))
                    plain.Add(Doc.LineSuffix(lines[i].Comment!, ctx.Options.TrailCommentGap, isLineComment: true));
            }
            return Doc.Concat(plain);
        }

        // Partition into contiguous groups of lines with trailing comments (blank lines and uncommented lines break groups).
        var result = new List<Doc>(lines.Count * 3);
        var iIdx = 0;
        while (iIdx < lines.Count)
        {
            if (string.IsNullOrEmpty(lines[iIdx].Comment))
            {
                if (iIdx > 0) result.Add(lines[iIdx].IsBlankBefore && ctx.Options.MaxBlankLines > 0 ? Doc.BlankLines(1) : Doc.HardLine);
                result.Add(Doc.Text(lines[iIdx].Code));
                iIdx++;
                continue;
            }

            var groupStart = iIdx;
            var rows = new List<AlignDataRow>();
            while (iIdx < lines.Count && !string.IsNullOrEmpty(lines[iIdx].Comment) && (iIdx == groupStart || !lines[iIdx].IsBlankBefore))
            {
                rows.Add(new AlignDataRow(lines[iIdx].Code, "", ""));
                iIdx++;
            }

            var (aligned, targetCol) = SqlFormatCore.ComputeAlignmentPlan(
                rows,
                ctx.Options.MaxAlignmentPadding,
                ctx.Options.AlignOutlierPolicy,
                ctx.PrintConfig.TabWidth);

            for (var k = 0; k < rows.Count; k++)
            {
                var lineIdx = groupStart + k;
                if (lineIdx > 0) result.Add(lines[lineIdx].IsBlankBefore && ctx.Options.MaxBlankLines > 0 ? Doc.BlankLines(1) : Doc.HardLine);
                var code = lines[lineIdx].Code;
                var extraPad = aligned[k] ? Math.Max(0, targetCol - SqlFormatCore.VisualWidthOf(code, ctx.PrintConfig.TabWidth)) : 0;
                result.Add(Doc.Text(code));
                result.Add(Doc.LineSuffix(lines[lineIdx].Comment!, ctx.Options.TrailCommentGap, isLineComment: true, alignPad: extraPad));
            }
        }

        return Doc.Concat(result);
    }
}
