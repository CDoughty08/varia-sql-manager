using System.Text;

namespace Varia.Backend.Language.Formatting;

/// <summary>
/// Wadler-style immutable Document Intermediate Representation (Doc-IR) shared by both
/// T-SQL and BigQuery formatters. Fully iterative (zero C# stack recursion on nested
/// <see cref="RiverBlockDoc"/> / <see cref="GroupDoc"/>), O(1) bottom-up <see cref="HasForcedBreak"/>,
/// O(N) zero-copy <see cref="FillDoc"/>, structural-tabs vs. alignment-spaces separation,
/// verbatim multi-line literal preservation, and padding-capped alignment groups.
/// </summary>
internal abstract record Doc
{
    public static readonly Doc Empty = new EmptyDoc();
    public static readonly Doc Line = new LineDoc(Soft: false, Hard: false);
    public static readonly Doc SoftLine = new LineDoc(Soft: true, Hard: false);
    public static readonly Doc HardLine = new LineDoc(Soft: false, Hard: true);

    /// <summary>Precomputed O(1) bottom-up indicator of whether flattening this doc is impossible.</summary>
    public abstract bool HasForcedBreak { get; }

    /// <summary>
    /// The space before a comment that shared its source line with the code before it: one space after that code, none at
    /// a line start or after a space. A plain space there would start the comment one column in when the layout broke
    /// before it, and the next pass, reading that comment as one that began its own line, would not.
    /// </summary>
    public static readonly Doc CommentGap = new TextDoc(" ");

    /// <summary>
    /// <see cref="CommentGap"/> before a line comment that follows another comment on its line. Beside a leading comma (the
    /// next item's own-line comments stay there, <see cref="SqlFormatCore.Print"/>) it is <see cref="DocPrintConfig.TrailCommentGap"/>
    /// wide, as the next pass, reading both comments as the comma's trailing comments, spaces it.
    /// </summary>
    public static readonly Doc CommentGapBeforeLineComment = new TextDoc(" ");

    public static Doc Text(string value, bool isLineComment = false, bool ownLine = false) =>
        string.IsNullOrEmpty(value) ? Empty : new TextDoc(value, isLineComment, ownLine);

    /// <summary>Emits text byte-for-byte verbatim (multi-line string literals, <c>-- fmt: off</c> blocks) without re-indenting, EOL-rewriting, or trimming interior lines.</summary>
    public static Doc Verbatim(string value) =>
        string.IsNullOrEmpty(value) ? Empty : new VerbatimDoc(value);

    /// <summary>
    /// Verbatim text whose output lines <see cref="SqlFormatCore.Print"/> reports under <paramref name="anchorId"/>
    /// (<see cref="DocPrintResult.Anchors"/>): the first is the line of <paramref name="anchorOffset"/> in the text.
    /// </summary>
    public static Doc AnchoredVerbatim(string value, int anchorId, int anchorOffset = 0) =>
        string.IsNullOrEmpty(value) ? Empty : new VerbatimDoc(value, anchorId, Math.Clamp(anchorOffset, 0, value.Length));

    /// <summary>
    /// Laid-out content whose output lines <see cref="SqlFormatCore.Print"/> reports under <paramref name="anchorId"/>
    /// (<see cref="DocPrintResult.Anchors"/>): from the line its first text lands on to the line its last text ends on.
    /// </summary>
    public static Doc Anchored(Doc content, int anchorId) =>
        content is EmptyDoc || anchorId <= 0 ? content : new AnchorDoc(content, anchorId);

    public static Doc BlankLines(int count) => new BlankLinesDoc(Math.Clamp(count, 0, 5));

    public static Doc Group(Doc content, bool forceBreak = false) => new GroupDoc(content, forceBreak);

    public static Doc Indent(Doc content, int steps = 1) => steps <= 0 ? content : new IndentDoc(content, steps, IsContinuation: false);

    public static Doc ContinuationIndent(Doc content) => new IndentDoc(content, Steps: 1, IsContinuation: true);

    public static Doc Align(int spaces, Doc content) => spaces <= 0 ? content : new AlignDoc(spaces, content);

    public static Doc Concat(params Doc[] parts) => Concat((IReadOnlyList<Doc>)parts);

    public static Doc Concat(IReadOnlyList<Doc> parts)
    {
        if (parts.Count == 0) return Empty;
        var flat = new List<Doc>(parts.Count);
        var hasBreak = false;
        foreach (var part in parts)
        {
            if (part is EmptyDoc) continue;
            if (part is ConcatDoc nested && nested.Parts.Count <= 4)
            {
                flat.AddRange(nested.Parts);
                if (nested.HasForcedBreak) hasBreak = true;
            }
            else
            {
                flat.Add(part);
                if (part.HasForcedBreak) hasBreak = true;
            }
        }
        return flat.Count switch
        {
            0 => Empty,
            1 => flat[0],
            _ => new ConcatDoc(flat, hasBreak)
        };
    }

    public static Doc Fill(IReadOnlyList<Doc> parts)
    {
        if (parts.Count == 0) return Empty;
        var hasBreak = false;
        for (var i = 0; i < parts.Count; i++)
        {
            if (parts[i].HasForcedBreak) { hasBreak = true; break; }
        }
        return new FillDoc(parts, hasBreak);
    }

    public static Doc LineSuffix(string text, int minGap = 2, bool isLineComment = true, int alignPad = 0) =>
        string.IsNullOrEmpty(text) ? Empty : new LineSuffixDoc(text, Math.Max(1, minGap), isLineComment, Math.Max(0, alignPad));

    public static Doc RiverBlock(
        IReadOnlyList<RiverEntry> entries,
        string anchor = "longestPhrase",
        bool includeJoins = true,
        bool indentBody = false) =>
        entries.Count == 0 ? Empty : new RiverBlockDoc(entries, anchor, includeJoins, indentBody);

    public static Doc AlignTable(
        IReadOnlyList<AlignRow> rows,
        int? maxPadding = null,
        string? outlierPolicy = null) =>
        rows.Count == 0 ? Empty : new AlignTableDoc(rows, maxPadding, outlierPolicy);

    public static Doc AlignGroup(
        IReadOnlyList<AlignRow> rows,
        int? maxPadding = null,
        string? outlierPolicy = null) => AlignTable(rows, maxPadding, outlierPolicy);
}

internal sealed record EmptyDoc : Doc
{
    public override bool HasForcedBreak => false;
}

/// <summary>
/// Text, or a comment. <paramref name="OwnLine"/> marks a comment that began its own source line: printed after other
/// text it starts a new line, as the source had it, so the next pass does not read it as a trailing comment.
/// </summary>
internal sealed record TextDoc(string Value, bool IsLineComment = false, bool OwnLine = false) : Doc
{
    public override bool HasForcedBreak { get; } = IsLineComment || OwnLine || Value.Contains('\n');
}

/// <summary>Verbatim text; a positive <paramref name="AnchorId"/> asks the printer where it landed (<see cref="Doc.AnchoredVerbatim"/>).</summary>
internal sealed record VerbatimDoc(string Value, int AnchorId = 0, int AnchorOffset = 0) : Doc
{
    public override bool HasForcedBreak { get; } = Value.Contains('\n');
}

/// <summary>Content the printer reports the output lines of (<see cref="Doc.Anchored"/>); it prints as its content.</summary>
internal sealed record AnchorDoc(Doc Content, int AnchorId) : Doc
{
    public override bool HasForcedBreak { get; } = Content.HasForcedBreak;
}

/// <summary>Where an <see cref="AnchorDoc"/>'s content ends: the printer puts it on its own stack, zero width.</summary>
internal sealed record AnchorEndDoc(int AnchorId) : Doc
{
    public override bool HasForcedBreak => false;
}

internal sealed record LineDoc(bool Soft, bool Hard) : Doc
{
    public override bool HasForcedBreak => Hard;
}

internal sealed record BlankLinesDoc(int Count) : Doc
{
    public override bool HasForcedBreak => true;
}

internal sealed record GroupDoc(Doc Content, bool ForceBreak = false) : Doc
{
    public override bool HasForcedBreak { get; } = ForceBreak || Content.HasForcedBreak;
}

internal sealed record IndentDoc(Doc Content, int Steps, bool IsContinuation) : Doc
{
    public override bool HasForcedBreak { get; } = Content.HasForcedBreak;
}

internal sealed record AlignDoc(int Spaces, Doc Content) : Doc
{
    public override bool HasForcedBreak { get; } = Content.HasForcedBreak;
}

internal sealed record ConcatDoc(IReadOnlyList<Doc> Parts, bool CachedForcedBreak) : Doc
{
    public override bool HasForcedBreak => CachedForcedBreak;
}

/// <summary>
/// Greedy width-driven fill node: alternating [content0, sep0, content1, sep1, content2, ...]
/// where separators break to a new line only when the next content item would overflow MaxLineWidth.
/// </summary>
internal sealed record FillDoc(IReadOnlyList<Doc> Parts, bool CachedForcedBreak) : Doc
{
    public override bool HasForcedBreak => CachedForcedBreak;
}

/// <summary>Zero-allocation tail slice used internally during iterative <see cref="FillDoc"/> rendering.</summary>
internal sealed record FillSliceDoc(IReadOnlyList<Doc> Parts, int Offset) : Doc
{
    public override bool HasForcedBreak => false;
}

/// <summary>
/// A trailing comment deferred to the end of the line, <paramref name="MinGap"/> spaces after the code plus
/// <paramref name="AlignPad"/> spaces that line it up with the comments of neighbouring lines.
/// </summary>
internal sealed record LineSuffixDoc(string Value, int MinGap, bool IsLineComment, int AlignPad = 0) : Doc
{
    public override bool HasForcedBreak { get; } = IsLineComment || Value.Contains('\n');
}

/// <summary>
/// One line of a river block. A standalone comment prints at the block's indent, or, with
/// <paramref name="AlignsWithNextKeyword"/>, where the next entry's keyword starts (a comment above <c>AND</c>).
/// </summary>
internal sealed record RiverEntry(
    string Keyword,
    Doc Body,
    bool IsJoin = false,
    bool IsStandaloneComment = false,
    bool IsBlankLine = false,
    bool AlignsWithNextKeyword = false);

internal sealed record RiverBlockDoc(
    IReadOnlyList<RiverEntry> Entries,
    string Anchor,
    bool IncludeJoins,
    bool IndentBody) : Doc
{
    public override bool HasForcedBreak => true;
}

internal abstract record AlignRow;

internal sealed record AlignDataRow(
    string Left,
    string Separator,
    string Right,
    string? TrailingComment = null,
    int TrailingCommentGap = 2) : AlignRow;

/// <summary>Explicit alignment-group break (blank line or standalone comment). Never aligns across a break.</summary>
internal sealed record AlignBreakRow(
    bool IsBlankLine,
    string? CommentText = null) : AlignRow;

internal sealed record AlignTableDoc(
    IReadOnlyList<AlignRow> Rows,
    int? MaxPaddingOverride,
    string? OutlierPolicyOverride) : Doc
{
    public override bool HasForcedBreak => true;
}

/// <summary>Internal control doc that trims trailing spaces on the current blank line without emitting a newline.</summary>
internal sealed record BlankLineMarkerDoc : Doc
{
    public override bool HasForcedBreak => true;
}

/// <summary>
/// Trailing single-line block comment attached to a token. When <see cref="CanConvertToLine"/> is <see langword="true"/>,
/// conversion to <c>--</c> / <c>#</c> is deferred to the printer so it depends strictly on whether the rendered output
/// places a line break (or allowed EOF) immediately after the comment, guaranteeing 2nd-pass idempotence (C4).
/// When <see cref="CanConvertToLine"/> is <see langword="false"/>, it always prints as <see cref="BlockText"/> while
/// still letting open-ended fill lists and inline width checks recognize it as a trailing comment across <c>;</c> migration (R7-H1).
/// </summary>
internal sealed record TrailingBlockCommentDoc(
    string OriginalText,
    string BlockText,
    string LineText,
    int Gap,
    bool CanConvertToLine = true) : Doc
{
    public override bool HasForcedBreak => false;
}

internal sealed class SqlFormatOutputLimitException(int maxChars)
    : Exception($"Formatted SQL exceeds maximum output length of {maxChars:N0} characters.");

internal sealed record DocPrintConfig(
    int MaxLineWidth = 100,
    bool UseTabs = false,
    int IndentSize = 4,
    int TabWidth = 4,
    int ContinuationIndentSize = 4,
    int MaxAlignmentPadding = 28,
    string AlignOutlierPolicy = "outlierOptsOut",
    int MaxBlankLines = 1,
    string LineEnding = "\n",
    bool TrimTrailingWhitespace = true,
    bool InsertFinalNewline = false,
    string BaseIndent = "",
    bool AllowEofLineComment = true,
    bool IsRange = false,
    bool RangeStartsAtStatementBoundary = true,
    bool RangeReachesDocumentEnd = true,
    bool RangeEndsAtClauseOrStatementBoundary = true,
    int MaxOutputCharacters = 0,
    bool DocumentHasTemplateSentinels = false,
    bool IsCompleteStatementRange = true,
    int TrailCommentGap = 2);

/// <summary>
/// The printed text. <paramref name="Anchors"/> maps each printed <see cref="Doc.AnchoredVerbatim"/> anchor to the
/// 1-based lines of <paramref name="Text"/> it occupies.
/// </summary>
internal sealed record DocPrintResult(
    string Text,
    int LinesOverWidth,
    IReadOnlyList<(string Rule, string Before, string After)>? CommentEdits = null,
    IReadOnlyDictionary<int, (int StartLine, int EndLine)>? Anchors = null);

internal static class SqlFormatCore
{
    private const int CancelCheckMask = 4095;

    private enum Mode
    {
        Flat,
        Break
    }

    private readonly record struct IndentFrame(int TabSteps, int StructuralSpaces, int AlignSpaces, int ContinuationSpaces)
    {
        public int VisualWidth(DocPrintConfig cfg) =>
            (TabSteps * cfg.TabWidth) + StructuralSpaces + ContinuationSpaces + AlignSpaces;

        public IndentFrame WithIndent(int steps, bool isContinuation, DocPrintConfig cfg)
        {
            if (isContinuation)
            {
                if (cfg.ContinuationIndentSize == 0) return this;
                return cfg.UseTabs
                    ? this with { TabSteps = TabSteps + 1 }
                    : this with { ContinuationSpaces = ContinuationSpaces + cfg.ContinuationIndentSize };
            }
            return cfg.UseTabs
                ? this with { TabSteps = TabSteps + steps }
                : this with { StructuralSpaces = StructuralSpaces + (steps * cfg.IndentSize) };
        }

        public IndentFrame WithAlign(int spaces) => this with { AlignSpaces = AlignSpaces + spaces };

        public void WritePrefix(StringBuilder sb, DocPrintConfig cfg)
        {
            if (cfg.BaseIndent.Length > 0) sb.Append(cfg.BaseIndent);
            if (TabSteps > 0) sb.Append('\t', TabSteps);
            var totalSpaces = StructuralSpaces + ContinuationSpaces + AlignSpaces;
            if (totalSpaces > 0) sb.Append(' ', totalSpaces);
        }
    }

    private readonly record struct Command(IndentFrame Indent, Mode Mode, Doc Doc);

    private readonly record struct PendingBlockComment(
        TrailingBlockCommentDoc Doc,
        int SbStart,
        int SbEnd,
        bool WasAtLineStart);

    /// <summary>Renders a Doc-IR tree iteratively according to <paramref name="config"/>.</summary>
    public static DocPrintResult Print(Doc root, DocPrintConfig config, CancellationToken cancellationToken = default)
    {
        var sb = new StringBuilder(256);
        var pendingSuffixes = new List<LineSuffixDoc>();
        List<(string Rule, string Before, string After)>? commentEdits = null;
        PendingBlockComment? pendingBlock = null;
        var stack = new List<Command>(64);
        var baseVisualWidth = VisualWidthOf(config.BaseIndent, config.TabWidth);

        var startIndent = new IndentFrame(0, 0, 0, 0);
        if (config.BaseIndent.Length > 0) sb.Append(config.BaseIndent);
        var currentCol = baseVisualWidth;
        var atLineStart = true;
        var lastWasVerbatim = false;
        var steps = 0;
        Dictionary<int, (int StartLine, int EndLine)>? anchors = null;
        Dictionary<int, int>? anchorStarts = null;
        // Line breaks before lineScanPos, which is always a line start: later edits only touch the line being written.
        var lineScanPos = 0;
        var lineBreaksBefore = 0;

        int CurrentLine()
        {
            for (var k = lineScanPos; k < sb.Length; k++)
            {
                var c = sb[k];
                // A `\r` at the end may be the first half of a `\r\n` still to come.
                if (c == '\n' || (c == '\r' && k + 1 < sb.Length && sb[k + 1] != '\n'))
                {
                    lineBreaksBefore++;
                    lineScanPos = k + 1;
                }
            }
            return lineBreaksBefore + 1;
        }

        void CommitPendingBlockAsBlock()
        {
            if (pendingBlock is not { } pb) return;
            if (!string.Equals(pb.Doc.OriginalText, pb.Doc.BlockText, StringComparison.Ordinal))
            {
                commentEdits ??= [];
                commentEdits.Add(("normCommentSpace", pb.Doc.OriginalText, pb.Doc.BlockText));
            }
            pendingBlock = null;
        }

        void ConvertPendingBlockToLine()
        {
            if (pendingBlock is not { } pb) return;
            // Remove any trailing horizontal whitespace emitted after the block comment before the newline
            if (sb.Length > pb.SbEnd)
            {
                var allWs = true;
                for (var k = pb.SbEnd; k < sb.Length; k++)
                {
                    if (sb[k] is not (' ' or '\t')) { allWs = false; break; }
                }
                if (!allWs)
                {
                    CommitPendingBlockAsBlock();
                    return;
                }
                sb.Length = pb.SbEnd;
            }

            var replacement = pb.WasAtLineStart
                ? pb.Doc.LineText
                : new string(' ', pb.Doc.Gap) + pb.Doc.LineText;
            sb.Remove(pb.SbStart, pb.SbEnd - pb.SbStart);
            sb.Insert(pb.SbStart, replacement);
            commentEdits ??= [];
            commentEdits.Add(("commentStyle", pb.Doc.OriginalText, pb.Doc.LineText));
            pendingBlock = null;
        }

        stack.Add(new Command(startIndent, Mode.Break, root));

        while (stack.Count > 0)
        {
            if ((++steps & CancelCheckMask) == 0)
            {
                cancellationToken.ThrowIfCancellationRequested();
            }
            if (config.MaxOutputCharacters > 0 && sb.Length > config.MaxOutputCharacters)
            {
                throw new SqlFormatOutputLimitException(config.MaxOutputCharacters);
            }

            var topIndex = stack.Count - 1;
            var cmd = stack[topIndex];
            stack.RemoveAt(topIndex);

            switch (cmd.Doc)
            {
                case EmptyDoc:
                    break;

                case TextDoc text when ReferenceEquals(text, Doc.CommentGapBeforeLineComment) && !HasPendingLineComment(pendingSuffixes) && CurrentLineStartsWithComma(sb):
                    while (sb.Length > 0 && sb[^1] == ' ')
                    {
                        sb.Length--;
                        currentCol--;
                    }
                    sb.Append(' ', config.TrailCommentGap);
                    currentCol += config.TrailCommentGap;
                    lastWasVerbatim = false;
                    break;

                case TextDoc text when ReferenceEquals(text, Doc.CommentGap) || ReferenceEquals(text, Doc.CommentGapBeforeLineComment):
                    // A pending trailing line comment breaks the line before the comment that follows.
                    if (HasPendingLineComment(pendingSuffixes)) break;
                    CommitPendingBlockAsBlock();
                    if (!atLineStart && sb.Length > 0 && sb[^1] is not (' ' or '\t'))
                    {
                        sb.Append(' ');
                        currentCol++;
                        lastWasVerbatim = false;
                    }
                    break;

                case TextDoc text:
                    // Beside a leading comma the comment stays put: the next pass reads it as the comma's trailing comment. A
                    // line that holds only padding (a River gutter) is already the comment's own line.
                    if (text.OwnLine && !atLineStart && !CurrentLineIsLeadingComma(sb) && !CurrentLineIsBlank(sb))
                    {
                        stack.Add(cmd with { Doc = text with { OwnLine = false } });
                        stack.Add(cmd with { Doc = Doc.HardLine });
                        break;
                    }
                    // A line comment kept beside a leading comma is spaced as that comma's trailing comment, trailCommentGap
                    // after it, whatever space the layout put there (a raw-token span's single space).
                    if (text.OwnLine && text.IsLineComment && !atLineStart && !HasPendingLineComment(pendingSuffixes) && CurrentLineIsLeadingComma(sb))
                    {
                        while (sb.Length > 0 && sb[^1] == ' ')
                        {
                            sb.Length--;
                            currentCol--;
                        }
                        sb.Append(' ', config.TrailCommentGap);
                        currentCol += config.TrailCommentGap;
                    }
                    if (HasPendingLineComment(pendingSuffixes))
                    {
                        if (string.IsNullOrWhiteSpace(text.Value))
                        {
                            // Suppress stray horizontal spaces while a trailing line comment is pending;
                            // if code follows, the pending comment flushes and breaks before it.
                            break;
                        }
                        if (text.Value is "," or ";")
                        {
                            // Keep separating `,` and terminating `;` immediately before the pending trailing line comment.
                            CommitPendingBlockAsBlock();
                            if (text.Value == ";")
                            {
                                // The next pass reads the comment as the `;`'s own, outside the aligned run it was padded for.
                                for (var k = 0; k < pendingSuffixes.Count; k++)
                                    if (pendingSuffixes[k].AlignPad > 0) pendingSuffixes[k] = pendingSuffixes[k] with { AlignPad = 0 };
                            }
                            EmitText(sb, text.Value, cmd.Indent, config, ref currentCol, ref atLineStart);
                            lastWasVerbatim = false;
                            break;
                        }
                        if (text.Value.StartsWith(",", StringComparison.Ordinal) && string.IsNullOrWhiteSpace(text.Value[1..]))
                        {
                            CommitPendingBlockAsBlock();
                            EmitText(sb, ",", cmd.Indent, config, ref currentCol, ref atLineStart);
                            FlushSuffixes(sb, pendingSuffixes, cmd.Indent, config, baseVisualWidth, ref currentCol, ref atLineStart, ref lastWasVerbatim);
                            EmitNewLine(sb, cmd.Indent, config, baseVisualWidth, trimLine: !lastWasVerbatim, ref currentCol, ref atLineStart);
                            lastWasVerbatim = false;
                            break;
                        }
                        CommitPendingBlockAsBlock();
                        if (!atLineStart && !lastWasVerbatim)
                        {
                            TrimCurrentLineTrailingSpaces(sb, true);
                        }
                        FlushSuffixes(sb, pendingSuffixes, cmd.Indent, config, baseVisualWidth, ref currentCol, ref atLineStart, ref lastWasVerbatim);
                        EmitNewLine(sb, cmd.Indent, config, baseVisualWidth, trimLine: !lastWasVerbatim, ref currentCol, ref atLineStart);
                        lastWasVerbatim = false;
                        var trimmedAfterComment = text.Value.TrimStart(' ', '\t');
                        if (trimmedAfterComment.Length > 0)
                            EmitText(sb, trimmedAfterComment, cmd.Indent, config, ref currentCol, ref atLineStart);
                        break;
                    }
                    if (pendingBlock is not null && !string.IsNullOrWhiteSpace(text.Value))
                    {
                        CommitPendingBlockAsBlock();
                    }
                    EmitText(sb, text.Value, cmd.Indent, config, ref currentCol, ref atLineStart);
                    lastWasVerbatim = false;
                    break;

                case TrailingBlockCommentDoc blk:
                {
                    CommitPendingBlockAsBlock();
                    if (HasPendingLineComment(pendingSuffixes))
                    {
                        if (!atLineStart && !lastWasVerbatim)
                            TrimCurrentLineTrailingSpaces(sb, true);
                        FlushSuffixes(sb, pendingSuffixes, cmd.Indent, config, baseVisualWidth, ref currentCol, ref atLineStart, ref lastWasVerbatim);
                        EmitNewLine(sb, cmd.Indent, config, baseVisualWidth, trimLine: !lastWasVerbatim, ref currentCol, ref atLineStart);
                        lastWasVerbatim = false;
                    }
                    var wasAtStart = atLineStart;
                    var sbStart = sb.Length;
                    if (!wasAtStart)
                    {
                        sb.Append(' ');
                        currentCol++;
                    }
                    sb.Append(blk.BlockText);
                    currentCol = AdvanceVisualColumn(currentCol, blk.BlockText, config.TabWidth);
                    atLineStart = false;
                    lastWasVerbatim = false;
                    if (blk.CanConvertToLine)
                    {
                        pendingBlock = new PendingBlockComment(blk, sbStart, sb.Length, wasAtStart);
                    }
                    else if (!string.Equals(blk.OriginalText, blk.BlockText, StringComparison.Ordinal))
                    {
                        commentEdits ??= [];
                        commentEdits.Add(("normCommentSpace", blk.OriginalText, blk.BlockText));
                    }
                    break;
                }

                case VerbatimDoc verbatim:
                    CommitPendingBlockAsBlock();
                    if (HasPendingLineComment(pendingSuffixes))
                    {
                        if (!atLineStart && !lastWasVerbatim)
                            TrimCurrentLineTrailingSpaces(sb, true);
                        FlushSuffixes(sb, pendingSuffixes, cmd.Indent, config, baseVisualWidth, ref currentCol, ref atLineStart, ref lastWasVerbatim);
                        EmitNewLine(sb, cmd.Indent, config, baseVisualWidth, trimLine: !lastWasVerbatim, ref currentCol, ref atLineStart);
                    }
                    if (verbatim.AnchorId > 0)
                    {
                        var line = CurrentLine();
                        anchors ??= [];
                        anchors.TryAdd(verbatim.AnchorId, (
                            line + CountLineBreaks(verbatim.Value, verbatim.AnchorOffset),
                            line + CountLineBreaks(verbatim.Value, verbatim.Value.Length)));
                    }
                    EmitVerbatim(sb, verbatim.Value, config.TabWidth, ref currentCol, ref atLineStart);
                    lastWasVerbatim = true;
                    break;

                case BlankLineMarkerDoc:
                    ConvertPendingBlockToLine();
                    TrimCurrentLineTrailingSpaces(sb, config.TrimTrailingWhitespace);
                    lastWasVerbatim = false;
                    break;

                case LineDoc line:
                    if (line.Hard || cmd.Mode == Mode.Break)
                    {
                        if (pendingSuffixes.Count == 0) ConvertPendingBlockToLine();
                        else CommitPendingBlockAsBlock();
                        FlushSuffixes(sb, pendingSuffixes, cmd.Indent, config, baseVisualWidth, ref currentCol, ref atLineStart, ref lastWasVerbatim);
                        EmitNewLine(sb, cmd.Indent, config, baseVisualWidth, trimLine: !lastWasVerbatim, ref currentCol, ref atLineStart);
                        lastWasVerbatim = false;
                    }
                    else if (!line.Soft && !HasPendingLineComment(pendingSuffixes))
                    {
                        sb.Append(' ');
                        currentCol++;
                        atLineStart = false;
                        lastWasVerbatim = false;
                    }
                    break;

                case BlankLinesDoc blanks:
                {
                    if (pendingSuffixes.Count == 0) ConvertPendingBlockToLine();
                    else CommitPendingBlockAsBlock();
                    FlushSuffixes(sb, pendingSuffixes, cmd.Indent, config, baseVisualWidth, ref currentCol, ref atLineStart, ref lastWasVerbatim);
                    var clamped = Math.Min(blanks.Count, config.MaxBlankLines);
                    if (!lastWasVerbatim) TrimCurrentLineTrailingSpaces(sb, config.TrimTrailingWhitespace);
                    sb.Append(config.LineEnding);
                    for (var i = 0; i < clamped; i++) sb.Append(config.LineEnding);
                    cmd.Indent.WritePrefix(sb, config);
                    currentCol = baseVisualWidth + cmd.Indent.VisualWidth(config);
                    atLineStart = true;
                    lastWasVerbatim = false;
                    break;
                }

                case ConcatDoc concat:
                    for (var i = concat.Parts.Count - 1; i >= 0; i--)
                        stack.Add(cmd with { Doc = concat.Parts[i] });
                    break;

                case IndentDoc indent:
                    stack.Add(cmd with { Indent = cmd.Indent.WithIndent(indent.Steps, indent.IsContinuation, config), Doc = indent.Content });
                    break;

                case AlignDoc align:
                    stack.Add(cmd with { Indent = cmd.Indent.WithAlign(align.Spaces), Doc = align.Content });
                    break;

                case AnchorDoc anchored:
                    // A pending trailing line comment ends the current line before the content's first text.
                    anchorStarts ??= [];
                    anchorStarts.TryAdd(anchored.AnchorId, CurrentLine() + (HasPendingLineComment(pendingSuffixes) ? 1 : 0));
                    stack.Add(cmd with { Doc = new AnchorEndDoc(anchored.AnchorId) });
                    stack.Add(cmd with { Doc = anchored.Content });
                    break;

                case AnchorEndDoc anchorEnd:
                    if (anchorStarts is not null && anchorStarts.Remove(anchorEnd.AnchorId, out var anchorStart))
                    {
                        anchors ??= [];
                        anchors.TryAdd(anchorEnd.AnchorId, (anchorStart, Math.Max(anchorStart, CurrentLine())));
                    }
                    break;

                case GroupDoc group:
                {
                    if (cmd.Mode == Mode.Flat && !group.ForceBreak)
                    {
                        // Outer group already verified flat fit; skip redundant O(N) Fits probe.
                        stack.Add(cmd with { Mode = Mode.Flat, Doc = group.Content });
                    }
                    else
                    {
                        var canFit = !group.ForceBreak
                            && !group.Content.HasForcedBreak
                            && Fits(config.MaxLineWidth, currentCol, stack, cmd with { Mode = Mode.Flat, Doc = group.Content }, config);
                        stack.Add(cmd with { Mode = canFit ? Mode.Flat : Mode.Break, Doc = group.Content });
                    }
                    break;
                }

                case FillDoc fill:
                    RenderFillSlice(fill.Parts, 0, cmd, stack, config, currentCol);
                    break;

                case FillSliceDoc slice:
                    RenderFillSlice(slice.Parts, slice.Offset, cmd, stack, config, currentCol);
                    break;

                case LineSuffixDoc suffix:
                    CommitPendingBlockAsBlock();
                    pendingSuffixes.Add(suffix);
                    break;

                case RiverBlockDoc river:
                    CommitPendingBlockAsBlock();
                    if (HasPendingLineComment(pendingSuffixes))
                    {
                        if (!atLineStart && !lastWasVerbatim)
                            TrimCurrentLineTrailingSpaces(sb, true);
                        FlushSuffixes(sb, pendingSuffixes, cmd.Indent, config, baseVisualWidth, ref currentCol, ref atLineStart, ref lastWasVerbatim);
                        EmitNewLine(sb, cmd.Indent, config, baseVisualWidth, trimLine: !lastWasVerbatim, ref currentCol, ref atLineStart);
                        lastWasVerbatim = false;
                    }
                    PushRiverBlockCommands(river, cmd.Indent, stack, config);
                    break;

                case AlignTableDoc table:
                    CommitPendingBlockAsBlock();
                    if (HasPendingLineComment(pendingSuffixes))
                    {
                        if (!atLineStart && !lastWasVerbatim)
                            TrimCurrentLineTrailingSpaces(sb, true);
                        FlushSuffixes(sb, pendingSuffixes, cmd.Indent, config, baseVisualWidth, ref currentCol, ref atLineStart, ref lastWasVerbatim);
                        EmitNewLine(sb, cmd.Indent, config, baseVisualWidth, trimLine: !lastWasVerbatim, ref currentCol, ref atLineStart);
                        lastWasVerbatim = false;
                    }
                    RenderAlignTable(table, cmd.Indent, sb, pendingSuffixes, config, baseVisualWidth, ref currentCol, ref atLineStart, ref lastWasVerbatim, cancellationToken);
                    break;
            }
        }

        if (pendingSuffixes.Count == 0 && config.AllowEofLineComment) ConvertPendingBlockToLine();
        else CommitPendingBlockAsBlock();
        FlushSuffixes(sb, pendingSuffixes, startIndent, config, baseVisualWidth, ref currentCol, ref atLineStart, ref lastWasVerbatim);

        if (!lastWasVerbatim)
            TrimCurrentLineTrailingSpaces(sb, config.TrimTrailingWhitespace);

        if (config.MaxOutputCharacters > 0 && sb.Length > config.MaxOutputCharacters)
            throw new SqlFormatOutputLimitException(config.MaxOutputCharacters);

        var finalText = sb.ToString();
        if (finalText.Length > 0 && config.InsertFinalNewline && !finalText.EndsWith(config.LineEnding, StringComparison.Ordinal))
        {
            finalText += config.LineEnding;
        }

        var overWidth = CountLinesOverWidth(finalText, config.MaxLineWidth, config.TabWidth);
        return new DocPrintResult(finalText, overWidth, commentEdits, anchors);
    }

    private static int CountLineBreaks(string text, int end)
    {
        var count = 0;
        for (var i = 0; i < end; i++)
        {
            if (text[i] == '\n' || (text[i] == '\r' && (i + 1 >= text.Length || text[i + 1] != '\n'))) count++;
        }
        return count;
    }

    private static void RenderFillSlice(IReadOnlyList<Doc> parts, int offset, Command cmd, List<Command> stack, DocPrintConfig config, int currentCol)
    {
        var remainingCount = parts.Count - offset;
        if (remainingCount <= 0) return;
        if (remainingCount == 1)
        {
            stack.Add(cmd with { Doc = parts[offset] });
            return;
        }

        var content = parts[offset];
        var separator = parts[offset + 1];
        var rest = offset + 2 < parts.Count ? new FillSliceDoc(parts, offset + 2) : Doc.Empty;

        if (content.HasForcedBreak)
        {
            stack.Add(cmd with { Mode = Mode.Break, Doc = rest });
            stack.Add(cmd with { Mode = Mode.Break, Doc = separator });
            stack.Add(cmd with { Mode = Mode.Break, Doc = content });
            return;
        }

        var nextContent = offset + 2 < parts.Count ? parts[offset + 2] : Doc.Empty;
        var sepFlat = !separator.HasForcedBreak && !nextContent.HasForcedBreak;
        var pairFits = sepFlat && FitsSingleLine(config.MaxLineWidth, currentCol, content, separator, nextContent, config);

        if (pairFits)
        {
            stack.Add(cmd with { Doc = rest });
            stack.Add(cmd with { Mode = Mode.Flat, Doc = separator });
            stack.Add(cmd with { Mode = Mode.Flat, Doc = content });
        }
        else
        {
            stack.Add(cmd with { Doc = rest });
            stack.Add(cmd with { Mode = Mode.Break, Doc = separator });
            stack.Add(cmd with { Mode = Mode.Flat, Doc = content });
        }
    }

    /// <summary>
    /// Expands a <see cref="RiverBlockDoc"/> purely onto the iterative command stack (zero C# recursion),
    /// supporting arbitrarily deep nested river blocks without risking <see cref="StackOverflowException"/>.
    /// </summary>
    private static void PushRiverBlockCommands(
        RiverBlockDoc river,
        IndentFrame baseIndent,
        List<Command> stack,
        DocPrintConfig config)
    {
        var gutterWidth = 0;
        var firstFound = false;
        for (var i = 0; i < river.Entries.Count; i++)
        {
            var e = river.Entries[i];
            if (e.IsBlankLine || e.IsStandaloneComment || (e.IsJoin && !river.IncludeJoins)) continue;
            var kwWidth = VisualWidthOf(e.Keyword, config.TabWidth);
            if (!firstFound)
            {
                gutterWidth = kwWidth;
                firstFound = true;
                if (river.Anchor == "firstKeyword") break;
            }
            else if (kwWidth > gutterWidth)
            {
                gutterWidth = kwWidth;
            }
        }

        var extraBodyIndent = river.IndentBody ? config.IndentSize : 0;

        // Push entries in reverse onto the LIFO stack so they execute in forward order 0..Count-1.
        for (var i = river.Entries.Count - 1; i >= 0; i--)
        {
            var entry = river.Entries[i];

            if (entry.IsBlankLine)
            {
                stack.Add(new Command(baseIndent, Mode.Break, new BlankLineMarkerDoc()));
            }
            else if (entry.IsStandaloneComment)
            {
                stack.Add(new Command(baseIndent, Mode.Break, entry.Body));
                if (entry.AlignsWithNextKeyword && RiverKeywordPad(river, i + 1, gutterWidth, config) is > 0 and var commentPad)
                    stack.Add(new Command(baseIndent, Mode.Break, Doc.Text(new string(' ', commentPad))));
            }
            else
            {
                var kw = entry.Keyword;
                var kwWidth = VisualWidthOf(kw, config.TabWidth);
                var leftPad = (!entry.IsJoin || river.IncludeJoins)
                    ? Math.Max(0, gutterWidth - kwWidth)
                    : 0;

                if (entry.Body is not EmptyDoc)
                {
                    var bodyAlignSpaces = Math.Max(gutterWidth, kwWidth) + 1 + extraBodyIndent;
                    var bodyIndent = baseIndent.WithAlign(bodyAlignSpaces);
                    stack.Add(new Command(bodyIndent, Mode.Break, entry.Body));
                    // Minimum 1-space separator invariant between clause keyword and body.
                    stack.Add(new Command(baseIndent, Mode.Break, Doc.Text(" ")));
                }

                stack.Add(new Command(baseIndent, Mode.Break, Doc.Text(kw)));
                if (leftPad > 0)
                {
                    // River padding ALWAYS uses spaces (never tabs), even under UseTabs = true.
                    stack.Add(new Command(baseIndent, Mode.Break, Doc.Text(new string(' ', leftPad))));
                }
            }

            if (i > 0)
            {
                stack.Add(new Command(baseIndent, Mode.Break, Doc.HardLine));
            }
        }
    }

    /// <summary>The padding before the keyword of the first keyword entry from <paramref name="start"/> on, as that entry prints it.</summary>
    private static int RiverKeywordPad(RiverBlockDoc river, int start, int gutterWidth, DocPrintConfig config)
    {
        for (var j = start; j < river.Entries.Count; j++)
        {
            var next = river.Entries[j];
            if (next.IsBlankLine || next.IsStandaloneComment) continue;
            return !next.IsJoin || river.IncludeJoins ? Math.Max(0, gutterWidth - VisualWidthOf(next.Keyword, config.TabWidth)) : 0;
        }
        return 0;
    }

    private static void RenderAlignTable(
        AlignTableDoc table,
        IndentFrame baseIndent,
        StringBuilder sb,
        List<LineSuffixDoc> pendingSuffixes,
        DocPrintConfig config,
        int baseVisualWidth,
        ref int currentCol,
        ref bool atLineStart,
        ref bool lastWasVerbatim,
        CancellationToken cancellationToken)
    {
        var cap = Math.Clamp(table.MaxPaddingOverride ?? config.MaxAlignmentPadding, 8, 60);
        var policy = table.OutlierPolicyOverride ?? config.AlignOutlierPolicy;

        // Partition rows into contiguous alignment groups broken by blank lines or standalone comments.
        var segments = new List<object>();
        var currentGroup = new List<AlignDataRow>();
        foreach (var row in table.Rows)
        {
            if (row is AlignDataRow data)
            {
                currentGroup.Add(data);
            }
            else if (row is AlignBreakRow br)
            {
                if (currentGroup.Count > 0)
                {
                    segments.Add(currentGroup);
                    currentGroup = [];
                }
                segments.Add(br);
            }
        }
        if (currentGroup.Count > 0) segments.Add(currentGroup);

        var emittedAny = false;
        foreach (var segment in segments)
        {
            if (segment is AlignBreakRow br)
            {
                if (!br.IsBlankLine && string.IsNullOrEmpty(br.CommentText))
                {
                    // Pure alignment-group separator: splits groups without emitting an extra blank line.
                    continue;
                }
                if (emittedAny)
                {
                    FlushSuffixes(sb, pendingSuffixes, baseIndent, config, baseVisualWidth, ref currentCol, ref atLineStart, ref lastWasVerbatim);
                    EmitNewLine(sb, baseIndent, config, baseVisualWidth, trimLine: !lastWasVerbatim, ref currentCol, ref atLineStart);
                }
                if (br.IsBlankLine)
                {
                    TrimCurrentLineTrailingSpaces(sb, config.TrimTrailingWhitespace);
                    lastWasVerbatim = false;
                }
                else if (!string.IsNullOrEmpty(br.CommentText))
                {
                    if (br.CommentText.Contains('\n'))
                    {
                        EmitVerbatim(sb, br.CommentText, config.TabWidth, ref currentCol, ref atLineStart);
                        lastWasVerbatim = true;
                    }
                    else
                    {
                        EmitText(sb, br.CommentText, baseIndent, config, ref currentCol, ref atLineStart);
                        lastWasVerbatim = false;
                    }
                }
                else
                {
                    lastWasVerbatim = false;
                }
                emittedAny = true;
                continue;
            }

            var group = (List<AlignDataRow>)segment;
            var (alignedMask, targetCol) = ComputeAlignmentPlan(group, cap, policy, config.TabWidth);

            for (var i = 0; i < group.Count; i++)
            {
                if ((i & CancelCheckMask) == 0) cancellationToken.ThrowIfCancellationRequested();
                if (config.MaxOutputCharacters > 0 && sb.Length > config.MaxOutputCharacters)
                    throw new SqlFormatOutputLimitException(config.MaxOutputCharacters);
                if (emittedAny)
                {
                    FlushSuffixes(sb, pendingSuffixes, baseIndent, config, baseVisualWidth, ref currentCol, ref atLineStart, ref lastWasVerbatim);
                    EmitNewLine(sb, baseIndent, config, baseVisualWidth, trimLine: !lastWasVerbatim, ref currentCol, ref atLineStart);
                }

                var row = group[i];
                var leftWidth = VisualWidthOf(row.Left, config.TabWidth);
                sb.Append(row.Left);
                currentCol += leftWidth;
                atLineStart = false;

                var extraPad = alignedMask[i] ? Math.Max(0, targetCol - leftWidth) : 0;
                // Minimum 1-space separator invariant + added padding spaces (strictly spaces, never tabs).
                var hasFollowing = !string.IsNullOrEmpty(row.Separator) || !string.IsNullOrEmpty(row.Right);
                if (hasFollowing)
                {
                    var totalGap = 1 + extraPad;
                    sb.Append(' ', totalGap);
                    currentCol += totalGap;
                }

                if (!string.IsNullOrEmpty(row.Separator))
                {
                    sb.Append(row.Separator);
                    currentCol += VisualWidthOf(row.Separator, config.TabWidth);
                    if (!string.IsNullOrEmpty(row.Right))
                    {
                        sb.Append(' ');
                        currentCol += 1;
                    }
                }

                if (!string.IsNullOrEmpty(row.Right))
                {
                    sb.Append(row.Right);
                    currentCol += VisualWidthOf(row.Right, config.TabWidth);
                }

                if (!string.IsNullOrEmpty(row.TrailingComment))
                {
                    pendingSuffixes.Add(new LineSuffixDoc(row.TrailingComment, Math.Max(1, row.TrailingCommentGap), IsLineComment: true));
                }

                lastWasVerbatim = false;
                emittedAny = true;
            }
        }
    }

    /// <summary>
    /// Computes which rows participate in alignment and their shared visual <c>targetCol</c> such that
    /// every participating row satisfies <c>targetCol - visualWidth(left) &lt;= cap</c>.
    /// Under <c>outlierOptsOut</c>, outliers are excluded before computing the sibling target;
    /// under <c>unalignGroup</c>, any spread exceeding <paramref name="cap"/> unaligns the entire group.
    /// </summary>
    internal static (bool[] Aligned, int TargetCol) ComputeAlignmentPlan(
        IReadOnlyList<AlignDataRow> group,
        int cap,
        string policy,
        int tabWidth = 4)
    {
        var n = group.Count;
        var aligned = new bool[n];
        if (n <= 1) return (aligned, 0);

        var widths = new int[n];
        var minLen = int.MaxValue;
        var maxLen = int.MinValue;
        for (var i = 0; i < n; i++)
        {
            var w = VisualWidthOf(group[i].Left, tabWidth);
            widths[i] = w;
            if (w < minLen) minLen = w;
            if (w > maxLen) maxLen = w;
        }

        if (maxLen - minLen <= cap)
        {
            Array.Fill(aligned, true);
            return (aligned, maxLen);
        }

        if (string.Equals(policy, "unalignGroup", StringComparison.Ordinal))
        {
            return (aligned, 0);
        }

        var indexed = new (int Idx, int Len)[n];
        for (var i = 0; i < n; i++) indexed[i] = (i, widths[i]);
        Array.Sort(indexed, static (a, b) => a.Len.CompareTo(b.Len));

        var bestStart = 0;
        var bestCount = 0;
        var bestTarget = int.MaxValue;
        var right = 0;

        for (var left = 0; left < n; left++)
        {
            while (right < n && indexed[right].Len - indexed[left].Len <= cap) right++;
            var count = right - left;
            var target = indexed[right - 1].Len;
            if (count > bestCount || (count == bestCount && target < bestTarget))
            {
                bestCount = count;
                bestStart = left;
                bestTarget = target;
            }
        }

        if (bestCount <= 1) return (aligned, 0);

        for (var i = bestStart; i < bestStart + bestCount; i++)
            aligned[indexed[i].Idx] = true;

        return (aligned, bestTarget);
    }

    /// <summary>Inline safety invariant: O(1) lookup via precomputed <see cref="Doc.HasForcedBreak"/>.</summary>
    internal static bool ContainsForcedBreakOrLineComment(Doc doc) => doc.HasForcedBreak;

    /// <summary>
    /// Zero-allocation bounded flat-width probe. Returns <see langword="true"/> with the exact single-line
    /// visual width when <paramref name="doc"/> has no forced breaks/newlines and fits within <paramref name="maxWidth"/>;
    /// exits immediately on overflow or forced breaks so nested subqueries never allocate or blow up.
    /// </summary>
    internal static bool TryMeasureFlatWidth(Doc doc, int maxWidth, int tabWidth, out int width)
    {
        width = 0;
        if (doc.HasForcedBreak || maxWidth < 0) return false;

        var stack = new Stack<Doc>();
        stack.Push(doc);
        while (stack.Count > 0)
        {
            switch (stack.Pop())
            {
                case EmptyDoc:
                case BlankLineMarkerDoc:
                    break;
                case TextDoc text:
                    if (text.IsLineComment || text.Value.Contains('\n')) return false;
                    width += VisualWidthOf(text.Value, tabWidth);
                    if (width > maxWidth) return false;
                    break;
                case VerbatimDoc verbatim:
                    if (verbatim.Value.Contains('\n')) return false;
                    width += VisualWidthOf(verbatim.Value, tabWidth);
                    if (width > maxWidth) return false;
                    break;
                case LineDoc line:
                    if (line.Hard) return false;
                    if (!line.Soft)
                    {
                        width += 1;
                        if (width > maxWidth) return false;
                    }
                    break;
                case BlankLinesDoc:
                case RiverBlockDoc:
                case AlignTableDoc:
                    return false;
                case LineSuffixDoc suffix:
                    if (suffix.IsLineComment || suffix.Value.Contains('\n')) return false;
                    width += suffix.MinGap + suffix.AlignPad + VisualWidthOf(suffix.Value, tabWidth);
                    if (width > maxWidth) return false;
                    break;
                case ConcatDoc concat:
                    for (var i = concat.Parts.Count - 1; i >= 0; i--)
                        stack.Push(concat.Parts[i]);
                    break;
                case IndentDoc ind:
                    stack.Push(ind.Content);
                    break;
                case AlignDoc align:
                    stack.Push(align.Content);
                    break;
                case AnchorDoc anchored:
                    stack.Push(anchored.Content);
                    break;
                case AnchorEndDoc:
                    break;
                case GroupDoc group:
                    if (group.ForceBreak) return false;
                    stack.Push(group.Content);
                    break;
                case FillDoc fill:
                    for (var i = fill.Parts.Count - 1; i >= 0; i--)
                        stack.Push(fill.Parts[i]);
                    break;
                case FillSliceDoc slice:
                    for (var i = slice.Parts.Count - 1; i >= slice.Offset; i--)
                        stack.Push(slice.Parts[i]);
                    break;
            }
        }
        return true;
    }

    private readonly record struct ProbeFrame(Mode Mode, Doc Doc, int Index = 0);

    /// <summary>
    /// Zero-copy lookahead: reads the local probe first, then lazily peeks <paramref name="outerStack"/>
    /// by index without calling <c>ToArray()</c>, and walks <see cref="ConcatDoc"/> / <see cref="FillDoc"/> /
    /// <see cref="FillSliceDoc"/> lazily one element at a time so probing a <see cref="GroupDoc"/> inside a
    /// 10,000-part <c>UNION ALL</c> or <c>JOIN</c> chain is O(1) instead of O(N).
    /// </summary>
    private static bool Fits(int maxWidth, int currentCol, List<Command> outerStack, Command first, DocPrintConfig config)
    {
        if (maxWidth <= 0) return true;
        var remaining = maxWidth - currentCol;
        if (remaining < 0) return false;

        var probe = new Stack<ProbeFrame>();
        probe.Push(new ProbeFrame(first.Mode, first.Doc));
        var outerIdx = outerStack.Count - 1;
        var sawLineCommentSuffix = false;

        while (remaining >= 0)
        {
            ProbeFrame frame;
            if (probe.Count > 0)
            {
                frame = probe.Pop();
            }
            else if (outerIdx >= 0)
            {
                var outerCmd = outerStack[outerIdx--];
                frame = new ProbeFrame(outerCmd.Mode, outerCmd.Doc);
            }
            else
            {
                break;
            }

            switch (frame.Doc)
            {
                case EmptyDoc:
                case BlankLineMarkerDoc:
                    break;
                case TextDoc text:
                    if (sawLineCommentSuffix)
                    {
                        if (string.IsNullOrWhiteSpace(text.Value)) break;
                        if (text.Value is "," or ";")
                        {
                            remaining -= 1;
                            break;
                        }
                        if (text.Value.StartsWith(",", StringComparison.Ordinal) && string.IsNullOrWhiteSpace(text.Value[1..]))
                        {
                            remaining -= 1;
                            return remaining >= 0;
                        }
                        // Print will flush the pending line-comment LineSuffix and break before this text, ending the current line.
                        return remaining >= 0;
                    }
                    // Print breaks before a comment that began its own line, so the line being measured ends here. Read as a
                    // comment on this line, one above a final `;` that `finalOptional` drops broke the group before it on
                    // this pass only: the next pass reads that comment as end-of-script trivia.
                    if (text.OwnLine) return remaining >= 0;
                    if (text.IsLineComment || text.Value.Contains('\n')) return false;
                    remaining -= VisualWidthOf(text.Value, config.TabWidth);
                    break;
                case TrailingBlockCommentDoc blk:
                {
                    if (sawLineCommentSuffix) return remaining >= 0;
                    var convertsToLine = blk.CanConvertToLine && TrailingBlockConvertsToLineInFits(probe, outerStack, outerIdx, config);
                    remaining -= convertsToLine
                        ? blk.Gap + VisualWidthOf(blk.LineText, config.TabWidth)
                        : 1 + VisualWidthOf(blk.BlockText, config.TabWidth);
                    break;
                }
                case VerbatimDoc verbatim:
                    if (sawLineCommentSuffix) return remaining >= 0;
                    if (verbatim.Value.Contains('\n')) return false;
                    remaining -= VisualWidthOf(verbatim.Value, config.TabWidth);
                    break;
                case LineDoc line:
                    if (line.Hard || frame.Mode == Mode.Break) return true;
                    if (!line.Soft && !sawLineCommentSuffix) remaining -= 1;
                    break;
                case BlankLinesDoc:
                case RiverBlockDoc:
                case AlignTableDoc:
                    return true;
                case LineSuffixDoc suffix:
                    if (sawLineCommentSuffix) return remaining >= 0;
                    // Outer trailing comments measure their width on the same line rather than blindly forcing a break;
                    // inner line comments inside the group are already rejected by `group.Content.HasForcedBreak`.
                    if (suffix.Value.Contains('\n')) return false;
                    remaining -= suffix.MinGap + suffix.AlignPad + VisualWidthOf(suffix.Value, config.TabWidth);
                    if (suffix.IsLineComment || EndsWithLineComment(suffix.Value))
                        sawLineCommentSuffix = true;
                    break;
                case ConcatDoc concat:
                    if (frame.Index < concat.Parts.Count)
                    {
                        if (frame.Index + 1 < concat.Parts.Count)
                            probe.Push(frame with { Index = frame.Index + 1 });
                        probe.Push(new ProbeFrame(frame.Mode, concat.Parts[frame.Index]));
                    }
                    break;
                case IndentDoc ind:
                    probe.Push(new ProbeFrame(frame.Mode, ind.Content));
                    break;
                case AlignDoc align:
                    probe.Push(new ProbeFrame(frame.Mode, align.Content));
                    break;
                case AnchorDoc anchored:
                    probe.Push(new ProbeFrame(frame.Mode, anchored.Content));
                    break;
                case AnchorEndDoc:
                    break;
                case GroupDoc group:
                    if (group.ForceBreak) return false;
                    probe.Push(new ProbeFrame(Mode.Flat, group.Content));
                    break;
                case FillDoc fill:
                    if (frame.Index < fill.Parts.Count)
                    {
                        if (frame.Index + 1 < fill.Parts.Count)
                            probe.Push(frame with { Mode = Mode.Flat, Index = frame.Index + 1 });
                        probe.Push(new ProbeFrame(Mode.Flat, fill.Parts[frame.Index]));
                    }
                    break;
                case FillSliceDoc slice:
                {
                    var pos = frame.Index == 0 ? slice.Offset : frame.Index;
                    if (pos < slice.Parts.Count)
                    {
                        if (pos + 1 < slice.Parts.Count)
                            probe.Push(frame with { Mode = Mode.Flat, Index = pos + 1 });
                        probe.Push(new ProbeFrame(Mode.Flat, slice.Parts[pos]));
                    }
                    break;
                }
            }
        }
        return remaining >= 0;
    }

    /// <summary>
    /// M1: Determines whether a <see cref="TrailingBlockCommentDoc"/> encountered during <see cref="Fits"/>
    /// will convert to a line comment before the next line break (or allowed EOF), matching <see cref="Print"/>
    /// so Pass 1 width probing agrees identically with Pass 2 <see cref="LineSuffixDoc"/> width probing.
    /// </summary>
    private static bool TrailingBlockConvertsToLineInFits(
        Stack<ProbeFrame> probe,
        List<Command> outerStack,
        int outerIdx,
        DocPrintConfig config)
    {
        var lookahead = new Stack<ProbeFrame>();
        var probeArr = probe.ToArray();
        for (var k = probeArr.Length - 1; k >= 0; k--)
            lookahead.Push(probeArr[k]);
        var oIdx = outerIdx;

        while (lookahead.Count > 0 || oIdx >= 0)
        {
            ProbeFrame c;
            if (lookahead.Count > 0)
            {
                c = lookahead.Pop();
            }
            else
            {
                var outerCmd = outerStack[oIdx--];
                c = new ProbeFrame(outerCmd.Mode, outerCmd.Doc);
            }
            switch (c.Doc)
            {
                case EmptyDoc:
                    break;
                case TextDoc text when string.IsNullOrWhiteSpace(text.Value):
                    break;
                case LineDoc line:
                    if (line.Hard || c.Mode == Mode.Break) return true;
                    break;
                case BlankLinesDoc:
                case BlankLineMarkerDoc:
                    return true;
                case ConcatDoc concat:
                    if (c.Index < concat.Parts.Count)
                    {
                        if (c.Index + 1 < concat.Parts.Count)
                            lookahead.Push(c with { Index = c.Index + 1 });
                        lookahead.Push(new ProbeFrame(c.Mode, concat.Parts[c.Index]));
                    }
                    break;
                case IndentDoc ind:
                    lookahead.Push(new ProbeFrame(c.Mode, ind.Content));
                    break;
                case AlignDoc align:
                    lookahead.Push(new ProbeFrame(c.Mode, align.Content));
                    break;
                case AnchorDoc anchored:
                    lookahead.Push(new ProbeFrame(c.Mode, anchored.Content));
                    break;
                case AnchorEndDoc:
                    break;
                case GroupDoc group:
                    lookahead.Push(new ProbeFrame(group.ForceBreak ? Mode.Break : Mode.Flat, group.Content));
                    break;
                default:
                    return false;
            }
        }
        return config.AllowEofLineComment;
    }

    private static bool FitsSingleLine(int maxWidth, int currentCol, Doc d0, Doc d1, Doc d2, DocPrintConfig config)
    {
        if (maxWidth <= 0) return true;
        var remaining = maxWidth - currentCol;
        if (remaining < 0) return false;

        var probe = new Stack<Doc>();
        probe.Push(d2);
        probe.Push(d1);
        probe.Push(d0);

        while (probe.Count > 0 && remaining >= 0)
        {
            switch (probe.Pop())
            {
                case EmptyDoc:
                case BlankLineMarkerDoc:
                    break;
                case TextDoc text:
                    if (text.IsLineComment || text.Value.Contains('\n')) return false;
                    remaining -= VisualWidthOf(text.Value, config.TabWidth);
                    break;
                case TrailingBlockCommentDoc blk:
                    remaining -= 1 + VisualWidthOf(blk.BlockText, config.TabWidth);
                    break;
                case VerbatimDoc verbatim:
                    if (verbatim.Value.Contains('\n')) return false;
                    remaining -= VisualWidthOf(verbatim.Value, config.TabWidth);
                    break;
                case LineDoc line:
                    if (line.Hard) return false;
                    if (!line.Soft) remaining -= 1;
                    break;
                case BlankLinesDoc:
                case RiverBlockDoc:
                case AlignTableDoc:
                    return false;
                case LineSuffixDoc suffix:
                    if (suffix.IsLineComment || suffix.Value.Contains('\n')) return false;
                    remaining -= suffix.MinGap + suffix.AlignPad + VisualWidthOf(suffix.Value, config.TabWidth);
                    break;
                case ConcatDoc concat:
                    for (var i = concat.Parts.Count - 1; i >= 0; i--) probe.Push(concat.Parts[i]);
                    break;
                case IndentDoc ind:
                    probe.Push(ind.Content);
                    break;
                case AlignDoc align:
                    probe.Push(align.Content);
                    break;
                case AnchorDoc anchored:
                    probe.Push(anchored.Content);
                    break;
                case AnchorEndDoc:
                    break;
                case GroupDoc group:
                    if (group.ForceBreak) return false;
                    probe.Push(group.Content);
                    break;
                case FillDoc fill:
                    for (var i = fill.Parts.Count - 1; i >= 0; i--) probe.Push(fill.Parts[i]);
                    break;
                case FillSliceDoc slice:
                    for (var i = slice.Parts.Count - 1; i >= slice.Offset; i--) probe.Push(slice.Parts[i]);
                    break;
            }
        }
        return remaining >= 0;
    }

    private static void EmitText(StringBuilder sb, string value, IndentFrame indent, DocPrintConfig config, ref int currentCol, ref bool atLineStart)
    {
        if (!value.Contains('\n'))
        {
            sb.Append(value);
            currentCol = AdvanceVisualColumn(currentCol, value, config.TabWidth);
            atLineStart = false;
            return;
        }

        var lines = value.Replace("\r\n", "\n").Split('\n');
        for (var i = 0; i < lines.Length; i++)
        {
            if (i > 0)
            {
                TrimCurrentLineTrailingSpaces(sb, config.TrimTrailingWhitespace);
                sb.Append(config.LineEnding);
                if (lines[i].Length > 0) indent.WritePrefix(sb, config);
                currentCol = VisualWidthOf(config.BaseIndent, config.TabWidth) + indent.VisualWidth(config);
            }
            sb.Append(lines[i]);
            currentCol = AdvanceVisualColumn(currentCol, lines[i], config.TabWidth);
            atLineStart = false;
        }
    }

    // True when the line being written holds nothing but block comments (and whitespace).
    private static bool CurrentLineIsOnlyBlockComments(StringBuilder sb)
    {
        var start = sb.Length;
        while (start > 0 && sb[start - 1] is not ('\n' or '\r')) start--;
        var line = sb.ToString(start, sb.Length - start).AsSpan().Trim();
        if (line.IsEmpty) return false;
        while (!line.IsEmpty)
        {
            if (!line.StartsWith("/*")) return false;
            var close = line[2..].IndexOf("*/");
            if (close < 0) return false;
            line = line[(close + 4)..].TrimStart();
        }
        return true;
    }

    // True when the first non-whitespace character of the line being written is a comma.
    private static bool CurrentLineStartsWithComma(StringBuilder sb)
    {
        var first = '\0';
        for (var i = sb.Length - 1; i >= 0 && sb[i] is not ('\n' or '\r'); i--)
        {
            if (sb[i] is not (' ' or '\t')) first = sb[i];
        }
        return first == ',';
    }

    // True when the line being written holds nothing but whitespace.
    private static bool CurrentLineIsBlank(StringBuilder sb)
    {
        for (var i = sb.Length - 1; i >= 0 && sb[i] is not ('\n' or '\r'); i--)
        {
            if (sb[i] is not (' ' or '\t')) return false;
        }
        return true;
    }

    // True when the line being written holds nothing but a single leading comma (and whitespace).
    private static bool CurrentLineIsLeadingComma(StringBuilder sb)
    {
        var sawComma = false;
        for (var i = sb.Length - 1; i >= 0; i--)
        {
            var c = sb[i];
            if (c is '\n' or '\r') return sawComma;
            if (c is ' ' or '\t') continue;
            if (c != ',' || sawComma) return false;
            sawComma = true;
        }
        return sawComma;
    }

    /// <summary>Appends verbatim text untouched (no re-indent, no EOL rewrite, no interior trailing-space trim).</summary>
    private static void EmitVerbatim(StringBuilder sb, string value, int tabWidth, ref int currentCol, ref bool atLineStart)
    {
        sb.Append(value);
        var lastLf = value.LastIndexOf('\n');
        if (lastLf < 0)
        {
            currentCol = AdvanceVisualColumn(currentCol, value, tabWidth);
            if (value.Length > 0) atLineStart = false;
        }
        else
        {
            var tail = value[(lastLf + 1)..];
            currentCol = VisualWidthOf(tail, tabWidth);
            atLineStart = tail.Length == 0;
        }
    }

    private static void EmitNewLine(StringBuilder sb, IndentFrame indent, DocPrintConfig config, int baseVisualWidth, bool trimLine, ref int currentCol, ref bool atLineStart)
    {
        if (trimLine) TrimCurrentLineTrailingSpaces(sb, config.TrimTrailingWhitespace);
        sb.Append(config.LineEnding);
        indent.WritePrefix(sb, config);
        currentCol = baseVisualWidth + indent.VisualWidth(config);
        atLineStart = true;
    }

    private static bool HasPendingLineComment(List<LineSuffixDoc> suffixes)
    {
        for (var i = 0; i < suffixes.Count; i++)
        {
            var s = suffixes[i];
            if (s.IsLineComment || EndsWithLineComment(s.Value)) return true;
        }
        return false;
    }

    private static void FlushSuffixes(
        StringBuilder sb,
        List<LineSuffixDoc> suffixes,
        IndentFrame indent,
        DocPrintConfig config,
        int baseVisualWidth,
        ref int currentCol,
        ref bool atLineStart,
        ref bool lastWasVerbatim)
    {
        if (suffixes.Count == 0) return;
        var prevWasLineComment = false;
        foreach (var suffix in suffixes)
        {
            if (config.MaxOutputCharacters > 0 && sb.Length > config.MaxOutputCharacters)
                throw new SqlFormatOutputLimitException(config.MaxOutputCharacters);
            if (prevWasLineComment)
            {
                // H7: Never collapse two trailing line comments onto the same line!
                EmitNewLine(sb, indent, config, baseVisualWidth, trimLine: config.TrimTrailingWhitespace, ref currentCol, ref atLineStart);
            }
            if (!atLineStart)
            {
                // After block comments that start the line, one space, as the next pass spaces them as the next token's
                // leading comments (a dropped `INNER`'s `/* a */ -- t` left at the start of the `JOIN` line).
                var gap = suffix.AlignPad == 0 && suffix.IsLineComment && CurrentLineIsOnlyBlockComments(sb) ? 1 : suffix.MinGap + suffix.AlignPad;
                sb.Append(' ', gap);
                currentCol += gap;
            }
            sb.Append(suffix.Value);
            currentCol = AdvanceVisualColumn(currentCol, suffix.Value, config.TabWidth);
            atLineStart = false;
            prevWasLineComment = suffix.IsLineComment || EndsWithLineComment(suffix.Value);
        }
        suffixes.Clear();
        lastWasVerbatim = false;
    }

    private static bool EndsWithLineComment(string value)
    {
        var lastLf = value.LastIndexOf('\n');
        var span = lastLf >= 0 ? value.AsSpan(lastLf + 1) : value.AsSpan();
        return span.TrimStart().StartsWith("--", StringComparison.Ordinal);
    }

    private static void TrimCurrentLineTrailingSpaces(StringBuilder sb, bool trim)
    {
        if (!trim) return;
        while (sb.Length > 0 && sb[^1] is ' ' or '\t')
            sb.Length--;
    }

    private static int AdvanceVisualColumn(int startCol, string text, int tabWidth)
    {
        var col = startCol;
        var tw = Math.Max(1, tabWidth);
        foreach (var ch in text)
        {
            if (ch == '\t') col += tw - (col % tw);
            else if (ch is not ('\r' or '\n')) col++;
        }
        return col;
    }

    public static int VisualWidthOf(string text, int tabWidth) => AdvanceVisualColumn(0, text, tabWidth);

    public static int CountLinesOverWidth(string text, int maxLineWidth, int tabWidth)
    {
        if (maxLineWidth <= 0 || string.IsNullOrEmpty(text)) return 0;
        var count = 0;
        var start = 0;
        for (var i = 0; i <= text.Length; i++)
        {
            if (i == text.Length || text[i] == '\n')
            {
                var end = i > start && text[i - 1] == '\r' ? i - 1 : i;
                var line = text[start..end];
                if (VisualWidthOf(line, tabWidth) > maxLineWidth) count++;
                start = i + 1;
            }
        }
        return count;
    }
}
