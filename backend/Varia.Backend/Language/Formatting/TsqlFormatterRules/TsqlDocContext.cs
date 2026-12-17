using System.Text;
using Microsoft.SqlServer.TransactSql.ScriptDom;

namespace Varia.Backend.Language.Formatting.TsqlFormatterRules;

internal sealed record TsqlContextSnapshot(
    int DeclaredEditsCount,
    int ConflictsCount,
    int SkippedSpansCount,
    int AmbiguousCount,
    int ConsumedCommentsWatermark);

internal sealed record TsqlListItem(
    Doc Content,
    int FirstTokenIndex,
    int LastTokenIndex,
    TsqlCommentInfo? TrailingComment = null,
    IReadOnlyList<TsqlCommentInfo>? LeadingComments = null,
    bool HasBlankLineBefore = false);

/// <summary>
/// Shared formatting context and canonical Doc-IR helpers (6-way list layouts, comma placement,
/// operator/paren spacing with unary-minus guard, comment attachment, lint checks, and safe
/// token-stream fallback emission).
/// </summary>
internal sealed class TsqlDocContext
{
    public const int MaxRecursionDepth = 200;

    public TsqlTokenStream Stream { get; }
    public SqlFormatResolvedOptions Options { get; }
    public FormatEnabledClasses Classes { get; }
    public FormatBehaviorOptions Behavior { get; }
    public IReadOnlySet<string> DisabledRules { get; }
    public DocPrintConfig PrintConfig { get; }
    public string SentinelPrefix { get; }
    public SqlFormatCatalogMetadata? Metadata { get; }
    public TsqlCasingRules Casing { get; }
    public TsqlIdentifierRules Identifiers { get; }
    public TsqlScopeAndRewriteRules Scope { get; }
    public List<DeclaredTokenEdit> DeclaredEdits { get; }
    public List<FormatSqlConflict> Conflicts { get; }
    public List<FormatSqlSkippedSpan> SkippedSpans { get; }
    public CancellationToken CancellationToken { get; }
    public int BatchStartLine { get; }
    public bool VerifyPerStatement { get; }

    public int Depth { get; set; }

    public bool CatalogInvalidatedByUse { get; private set; }

    public void SuppressCatalogMetadataAfterUse()
    {
        CatalogInvalidatedByUse = true;
        Scope.SuppressMetadata();
        Identifiers.SuppressMetadata();
    }

    public TsqlDocContext(
        TsqlTokenStream stream,
        SqlFormatResolvedOptions options,
        FormatEnabledClasses classes,
        FormatBehaviorOptions behavior,
        IReadOnlySet<string> disabledRules,
        DocPrintConfig printConfig,
        string sentinelPrefix,
        SqlFormatCatalogMetadata? metadata,
        TsqlCasingRules casing,
        TsqlIdentifierRules identifiers,
        TsqlScopeAndRewriteRules scope,
        List<DeclaredTokenEdit> declaredEdits,
        List<FormatSqlConflict> conflicts,
        List<FormatSqlSkippedSpan> skippedSpans,
        CancellationToken cancellationToken,
        int batchStartLine = 1,
        bool verifyPerStatement = false)
    {
        Stream = stream;
        Options = options;
        Classes = classes;
        Behavior = behavior;
        DisabledRules = disabledRules;
        PrintConfig = printConfig;
        SentinelPrefix = sentinelPrefix;
        Metadata = metadata;
        Casing = casing;
        Identifiers = identifiers;
        Scope = scope;
        DeclaredEdits = declaredEdits;
        Conflicts = conflicts;
        SkippedSpans = skippedSpans;
        CancellationToken = cancellationToken;
        BatchStartLine = Math.Max(1, batchStartLine);
        VerifyPerStatement = verifyPerStatement;
    }

    public bool IsRuleEnabled(string ruleKey) => !DisabledRules.Contains(ruleKey);

    public int AbsoluteLineOf(int tokIdx)
    {
        if (tokIdx < 0 || tokIdx >= Stream.Count) return BatchStartLine;
        return BatchStartLine + Math.Max(0, Stream[tokIdx].Line - 1);
    }

    /// <summary>
    /// An anchor id for the statement a skipped span is about to be added for (<see cref="Doc.Anchored"/>). Spans are only
    /// ever removed with the docs built since (<see cref="Restore"/>), so the next count names no printed doc yet.
    /// </summary>
    public int NextOutputAnchorId() => SkippedSpans.Count + 1;

    public TsqlContextSnapshot Snapshot() => new(
        DeclaredEdits.Count,
        Conflicts.Count,
        SkippedSpans.Count,
        Scope.AmbiguousColumns.Count,
        Stream.SnapshotConsumedComments());

    public void Restore(TsqlContextSnapshot snap)
    {
        if (DeclaredEdits.Count > snap.DeclaredEditsCount)
            DeclaredEdits.RemoveRange(snap.DeclaredEditsCount, DeclaredEdits.Count - snap.DeclaredEditsCount);
        if (Conflicts.Count > snap.ConflictsCount)
            Conflicts.RemoveRange(snap.ConflictsCount, Conflicts.Count - snap.ConflictsCount);
        if (SkippedSpans.Count > snap.SkippedSpansCount)
            SkippedSpans.RemoveRange(snap.SkippedSpansCount, SkippedSpans.Count - snap.SkippedSpansCount);
        Scope.RollbackAmbiguousTo(snap.AmbiguousCount);
        Stream.RestoreConsumedComments(snap.ConsumedCommentsWatermark);
    }

    public bool IsRiver => Options.ClauseAlign is "river" or "riverIndent";
    public bool IsRiverIndent => Options.ClauseAlign == "riverIndent";

    /// <summary>
    /// Formats a multi-word keyword phrase (e.g. <c>"CREATE TABLE"</c>, <c>"ORDER BY"</c>, <c>"END TRY"</c>)
    /// by reading each word's actual source spelling inside <c>[searchStart..searchEnd]</c> so <c>Casing: OFF</c>
    /// and <c>kwCase: preserve</c> never emit hardcoded uppercase keywords.
    /// </summary>
    public string KwPhrase(int searchStart, int searchEnd, string fallbackPhrase)
    {
        var words = fallbackPhrase.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        if (words.Length == 0) return string.Empty;
        var cursor = Math.Max(0, searchStart);
        var hi = Math.Min(searchEnd, Stream.Count - 1);
        var formatted = new string[words.Length];
        for (var w = 0; w < words.Length; w++)
        {
            var foundRaw = words[w];
            for (var i = cursor; i <= hi; i++)
            {
                var tok = Stream[i];
                if (TsqlTokenStream.IsTrivia(tok.TokenType) || TsqlTokenStream.IsComment(tok.TokenType))
                    continue;
                if (tok.Text is not null && tok.Text.Equals(words[w], StringComparison.OrdinalIgnoreCase))
                {
                    foundRaw = tok.Text;
                    cursor = i + 1;
                    break;
                }
            }
            formatted[w] = Casing.Keyword(foundRaw, isInserted: false);
        }
        return string.Join(' ', formatted);
    }

    /// <summary>
    /// Formats a source word token (keyword or contextual word) matched by case-insensitive text inside
    /// <c>[searchStart..searchEnd]</c>.
    /// </summary>
    public string KwWord(string word, int searchStart, int searchEnd)
    {
        var hi = Math.Min(searchEnd, Stream.Count - 1);
        for (var i = Math.Max(0, searchStart); i <= hi; i++)
        {
            var tok = Stream[i];
            if (TsqlTokenStream.IsTrivia(tok.TokenType) || TsqlTokenStream.IsComment(tok.TokenType))
                continue;
            if (tok.Text is not null && tok.Text.Equals(word, StringComparison.OrdinalIgnoreCase))
                return Casing.Keyword(tok.Text, isInserted: false);
        }
        return Casing.Keyword(word, isInserted: false);
    }

    /// <summary>
    /// Formats a source keyword token preserving its exact original spelling when <c>Casing</c> is OFF
    /// or <c>kwCase == preserve</c>, and applying <c>kwCase</c> / <c>kwCaseOverrides</c> when active.
    /// </summary>
    public string KwAt(int tokIdx, string fallback)
    {
        var raw = (tokIdx >= 0 && tokIdx < Stream.Count && !string.IsNullOrEmpty(Stream[tokIdx].Text))
            ? Stream[tokIdx].Text!
            : fallback;
        return Casing.Keyword(raw, isInserted: false);
    }

    public string Kw(TSqlTokenType tokenType, int searchStart, int searchEnd, string fallback)
    {
        var idx = Stream.FindTokenIndex(tokenType, searchStart, searchEnd);
        var raw = (idx >= 0 && !string.IsNullOrEmpty(Stream[idx].Text)) ? Stream[idx].Text! : fallback;
        return Casing.Keyword(raw, isInserted: false);
    }

    public string AsAt(int searchStart, int searchEnd, bool isInserted = false)
    {
        if (isInserted) return Casing.AsKeyword("AS", isInserted: true);
        var idx = Stream.FindTokenIndex(TSqlTokenType.As, searchStart, searchEnd);
        var raw = (idx >= 0 && !string.IsNullOrEmpty(Stream[idx].Text)) ? Stream[idx].Text! : "AS";
        return Casing.AsKeyword(raw, isInserted: false);
    }

    public string ResolveCommaPos(string context)
    {
        var specific = context switch
        {
            "select" => Options.CommaPosContexts.Select,
            "inList" => Options.CommaPosContexts.InList,
            "ddl" => Options.CommaPosContexts.Ddl,
            "fnArgs" => Options.CommaPosContexts.FnArgs,
            "values" => Options.CommaPosContexts.Values,
            "set" => Options.CommaPosContexts.Set,
            "procParams" => Options.CommaPosContexts.ProcParams,
            _ => "inherit"
        };
        return specific != "inherit" ? specific : Options.CommaPos;
    }

    public string ResolveOpSpacing(string category)
    {
        var specific = category switch
        {
            "comparison" => Options.OpSpacingComparison,
            "arithmetic" => Options.OpSpacingArithmetic,
            "assignment" => Options.OpSpacingAssignment,
            "concat" => Options.OpSpacingConcat,
            _ => "inherit"
        };
        return specific != "inherit" ? specific : Options.OpSpacing;
    }

    public string KwBeforeParenGap(int kwTokIdx = -1, int parenTokIdx = -1) => Options.KwBeforeParenSpace switch
    {
        "compact" => "",
        "preserve" => (kwTokIdx >= 0 && parenTokIdx > kwTokIdx && HasSpaceBetween(kwTokIdx, parenTokIdx)) ? " " : "",
        _ => " "
    };

    public string FnParenGap(int fnTokIdx = -1, int parenTokIdx = -1) => Options.FnParenSpace switch
    {
        "before" => " ",
        "preserve" => (fnTokIdx >= 0 && parenTokIdx > fnTokIdx && HasSpaceBetween(fnTokIdx, parenTokIdx)) ? " " : "",
        _ => ""
    };

    public string ParenInsidePad(int parenTokIdx = -1, bool isOpen = true) => Options.ParenSpace switch
    {
        "inside" => " ",
        "preserve" => parenTokIdx >= 0 && HasSpaceAdjacent(parenTokIdx, after: isOpen) ? " " : "",
        _ => ""
    };

    public string InlineCommaSeparator(int commaTokIdx = -1) => Options.CommaSpacing switch
    {
        "none" => ",",
        "preserve" => (commaTokIdx >= 0 && HasSpaceAdjacent(commaTokIdx, after: true)) ? ", " : ",",
        _ => ", "
    };

    public string NormalizeInequality(string rawOp)
    {
        if (!Classes.Normalize || !IsRuleEnabled("inequalityOp") || Options.InequalityOp == "preserve")
            return rawOp;
        if (Options.InequalityOp == "<>" && rawOp == "!=")
        {
            DeclaredEdits.Add(new DeclaredTokenEdit("normalize", "inequalityOp", "!=", "<>"));
            return "<>";
        }
        if (Options.InequalityOp == "!=" && rawOp == "<>")
        {
            DeclaredEdits.Add(new DeclaredTokenEdit("normalize", "inequalityOp", "<>", "!="));
            return "!=";
        }
        return rawOp;
    }

    private static readonly Doc SpacedPlusDoc = Doc.Text(" + ");
    private static readonly Doc SpacedMinusDoc = Doc.Text(" - ");
    private static readonly Doc SpacedMulDoc = Doc.Text(" * ");
    private static readonly Doc SpacedDivDoc = Doc.Text(" / ");
    private static readonly Doc SpacedEqDoc = Doc.Text(" = ");
    private static readonly Doc SpacedNeqDoc = Doc.Text(" <> ");

    /// <summary>
    /// Formats a binary operator with split category spacing and a strict unary-minus guard so
    /// <c>a - -1</c> under <c>compact</c> NEVER becomes <c>a--1</c> (which lexes as a line comment!).
    /// </summary>
    public Doc FormatBinaryOp(string opText, string category, bool rightStartsWithUnaryMinus, int opTokIdx = -1)
    {
        var formatted = FormatBinaryOpText(opText, category, rightStartsWithUnaryMinus, opTokIdx);
        return formatted switch
        {
            " + " => SpacedPlusDoc,
            " - " => SpacedMinusDoc,
            " * " => SpacedMulDoc,
            " / " => SpacedDivDoc,
            " = " => SpacedEqDoc,
            " <> " => SpacedNeqDoc,
            _ => Doc.Text(formatted)
        };
    }

    public string FormatBinaryOpText(string opText, string category, bool rightStartsWithUnaryMinus, int opTokIdx = -1)
    {
        var spacing = ResolveOpSpacing(category);
        if (spacing == "preserve" && opTokIdx >= 0)
        {
            var leftSp = HasSpaceAdjacent(opTokIdx, after: false) ? " " : "";
            var rightSp = HasSpaceAdjacent(opTokIdx, after: true) ? " " : "";
            if (opText == "-" && rightStartsWithUnaryMinus && rightSp.Length == 0)
                rightSp = " ";
            return leftSp + opText + rightSp;
        }

        if (spacing == "compact")
        {
            // Critical correctness guard: `a - -1` MUST keep a space after `-` when RHS begins with `-`!
            if (opText == "-" && rightStartsWithUnaryMinus)
                return "- ";
            return opText;
        }

        return " " + opText + " ";
    }

    public static bool StartsWithUnbracketedGo(Doc doc)
    {
        var cur = doc;
        while (true)
        {
            switch (cur)
            {
                case TextDoc td when td.Value.Length > 0:
                    return StartsWithUnbracketedGoText(td.Value);
                case VerbatimDoc vd when vd.Value.Length > 0:
                    return StartsWithUnbracketedGoText(vd.Value);
                case ConcatDoc cd when cd.Parts.Count > 0:
                    cur = cd.Parts[0];
                    continue;
                case GroupDoc gd:
                    cur = gd.Content;
                    continue;
                case IndentDoc id:
                    cur = id.Content;
                    continue;
                case AlignDoc ad:
                    cur = ad.Content;
                    continue;
                case AnchorDoc anchored:
                    cur = anchored.Content;
                    continue;
                default:
                    return false;
            }
        }
    }

    private static bool StartsWithUnbracketedGoText(string text)
    {
        var i = 0;
        while (i < text.Length && (text[i] == ' ' || text[i] == '\t')) i++;
        if (i + 2 > text.Length) return false;
        if ((text[i] != 'g' && text[i] != 'G') || (text[i + 1] != 'o' && text[i + 1] != 'O'))
            return false;
        if (i + 2 == text.Length) return true;
        var next = text[i + 2];
        return !(char.IsLetterOrDigit(next) || next is '_' or '$' or '#');
    }

    /// <summary>
    /// Unified 6-way canonical list formatter (+ greedy width-driven <c>fill</c>).
    /// Automatically enforces inline safety (breaks on <c>--</c> comments, multi-line items,
    /// or preserved blank-line groups).
    /// </summary>
    public Doc FormatCanonicalList(
        IReadOnlyList<TsqlListItem> items,
        string layoutMode,
        int breakOverN,
        string commaContext,
        int openAnchorTokIdx,
        bool allowFill = false)
    {
        if (items.Count == 0) return Doc.Empty;

        var commaPos = ResolveCommaPos(commaContext);
        var hasForcedBreakItem = false;
        for (var i = 0; i < items.Count; i++)
        {
            if (items[i].Content.HasForcedBreak
                || items[i].TrailingComment is { IsLineComment: true }
                || (items[i].TrailingComment is { } tc && tc.FormattedText.IndexOf('\n') >= 0)
                || (items[i].LeadingComments is { Count: > 0 })
                || items[i].HasBlankLineBefore)
            {
                hasForcedBreakItem = true;
                break;
            }
        }

        var effectiveMode = layoutMode switch
        {
            "breakOverN" => items.Count > breakOverN ? "alwaysBreak" : "inlineIfFits",
            "respectFirstBreak" => IsFirstItemBroken(items, openAnchorTokIdx) ? "alwaysBreak" : "inlineIfFits",
            "fill" => allowFill ? "fill" : "inlineIfFits",
            _ => layoutMode
        };

        if (effectiveMode == "preserve")
        {
            return FormatPreservedBreakList(items, commaPos);
        }

        if (effectiveMode == "fill" && !hasForcedBreakItem && commaPos != "leading")
        {
            var fillParts = new List<Doc>(items.Count * 2);
            for (var i = 0; i < items.Count; i++)
            {
                var item = items[i];
                var isLast = i == items.Count - 1;
                var core = item.TrailingComment is { } tc
                    ? Doc.Concat(item.Content, Doc.Text(" " + tc.FormattedText))
                    : item.Content;
                var piece = isLast
                    ? core
                    : Doc.Concat(core, Doc.Text(","));
                fillParts.Add(piece);
                if (!isLast)
                {
                    var nextIsBareGo = StartsWithUnbracketedGo(items[i + 1].Content);
                    fillParts.Add(nextIsBareGo
                        ? Doc.Text(Options.CommaSpacing == "none" ? "" : " ")
                        : (Options.CommaSpacing == "none" ? Doc.SoftLine : Doc.Line));
                }
            }
            return Doc.Fill(fillParts);
        }

        var forceBreak = effectiveMode == "alwaysBreak" || hasForcedBreakItem;

        if (effectiveMode == "inline" && !hasForcedBreakItem)
        {
            var inlineParts = new List<Doc>(items.Count * 2);
            for (var i = 0; i < items.Count; i++)
            {
                if (i > 0) inlineParts.Add(Doc.Text(InlineCommaSeparator()));
                inlineParts.Add(items[i].Content);
                if (items[i].TrailingComment is { } tc)
                    inlineParts.Add(Doc.Text(" " + tc.FormattedText));
            }
            return Doc.Concat(inlineParts);
        }

        // If any non-final item has a trailing comment (including a block comment converted from `--`),
        // force a break before emitting `Doc.LineSuffix` so the comment stays attached to its item rather
        // than jumping to the end of a flattened single-line list.
        if (!forceBreak)
        {
            for (var i = 0; i < items.Count - 1; i++)
            {
                if (items[i].TrailingComment is not null)
                {
                    forceBreak = true;
                    break;
                }
            }
        }

        // `alwaysBreak` or `inlineIfFits` (width-driven Doc.Group)
        var brokenOrGroupParts = new List<Doc>(items.Count * 4);
        var leadingComma = commaPos == "leading";
        var inlineSep = InlineCommaSeparator();

        for (var i = 0; i < items.Count; i++)
        {
            var item = items[i];
            var isLast = i == items.Count - 1;
            var itemStartsBareGo = StartsWithUnbracketedGo(item.Content);
            var useLeadingHere = i > 0 && (leadingComma || NeedsLeadingCommaForBareGo(items, i, commaPos, Options.MaxBlankLines));
            var keepBareGoInline = i > 0 && !leadingComma && !useLeadingHere && itemStartsBareGo;

            if (i > 0)
            {
                if (keepBareGoInline)
                    brokenOrGroupParts.Add(Doc.Text(Options.CommaSpacing == "none" ? "" : " "));
                else if (item.HasBlankLineBefore && Options.MaxBlankLines > 0)
                    brokenOrGroupParts.Add(Doc.BlankLines(1));
                else if (forceBreak)
                    brokenOrGroupParts.Add(Doc.HardLine);
                else
                    brokenOrGroupParts.Add(Options.CommaSpacing == "none" ? Doc.SoftLine : Doc.Line);
            }

            // ScriptDom treats unbracketed `go` as a batch separator even after a leading block comment
            // (`/* c */ go` on its own line). Keep a code token (`prev,`, `,`, or `SELECT`) on the same line
            // as any single-line block comment(s) + `go`.
            var emitLeadingCommaBeforeBlockComments = useLeadingHere
                && itemStartsBareGo
                && item.LeadingComments is { Count: > 0 }
                && AreAllSingleLineBlockComments(item.LeadingComments);
            if (emitLeadingCommaBeforeBlockComments)
            {
                brokenOrGroupParts.Add(Doc.Text(Options.CommaSpacing == "none" ? "," : ", "));
            }

            if (item.LeadingComments is { Count: > 0 })
            {
                var keepBlockCommentsInlineBeforeGo = itemStartsBareGo
                    && (keepBareGoInline
                        || emitLeadingCommaBeforeBlockComments
                        || (i == 0 && AreAllSingleLineBlockComments(item.LeadingComments)));
                for (var lcIdx = 0; lcIdx < item.LeadingComments.Count; lcIdx++)
                {
                    var lc = item.LeadingComments[lcIdx];
                    brokenOrGroupParts.Add(CommentDoc(lc));
                    if (keepBlockCommentsInlineBeforeGo)
                        brokenOrGroupParts.Add(Doc.Text(" "));
                    else
                        brokenOrGroupParts.Add(lc.BlankLinesAfter > 0 && Options.MaxBlankLines > 0 ? Doc.BlankLines(1) : Doc.HardLine);
                }
            }

            if (useLeadingHere && !emitLeadingCommaBeforeBlockComments)
            {
                var leadCommaText = Options.CommaSpacing == "none" ? "," : ", ";
                brokenOrGroupParts.Add(Doc.Text(leadCommaText));
            }

            brokenOrGroupParts.Add(item.Content);

            if (!leadingComma && !isLast && !NeedsLeadingCommaForBareGo(items, i + 1, commaPos, Options.MaxBlankLines))
            {
                brokenOrGroupParts.Add(Doc.Text(","));
            }

            if (item.TrailingComment is { } trail)
            {
                brokenOrGroupParts.Add(Doc.LineSuffix(trail.FormattedText, Options.TrailCommentGap, trail.IsLineComment));
            }
        }

        if (forceBreak)
            return Doc.Concat(brokenOrGroupParts);

        // When inlineIfFits can stay flat, leadingComma should still emit `, ` inline when flat;
        // build a clean flat-compatible Group when commaPos == "leading" using Doc.Group.
        if (leadingComma)
        {
            // Render flat version check via Doc.Group with trailing-style separator when flat, or break!
            // Actually `Doc.Group` cannot swap comma text between Flat/Break without a conditional,
            // so when `leadingComma` is active and `!forceBreak`, measure exact single-line width!
            var flatParts = new List<Doc>(items.Count * 2);
            for (var i = 0; i < items.Count; i++)
            {
                if (i > 0) flatParts.Add(Doc.Text(inlineSep));
                flatParts.Add(items[i].Content);
                if (items[i].TrailingComment is { } tc)
                    flatParts.Add(Doc.Text(" " + tc.FormattedText));
            }
            var flatDoc = Doc.Concat(flatParts);
            var flatPrinted = SqlFormatCore.Print(flatDoc, PrintConfig with { BaseIndent = "", InsertFinalNewline = false }, CancellationToken);
            if (!flatPrinted.Text.Contains('\n') && (PrintConfig.MaxLineWidth <= 0 || flatPrinted.Text.Length <= PrintConfig.MaxLineWidth - PrintConfig.IndentSize))
            {
                return flatDoc;
            }
            // Fall through to broken leading-comma layout
            var brokenLeading = new List<Doc>(items.Count * 4);
            for (var i = 0; i < items.Count; i++)
            {
                if (i > 0) brokenLeading.Add(Doc.HardLine);
                if (i > 0) brokenLeading.Add(Doc.Text(Options.CommaSpacing == "none" ? "," : ", "));
                brokenLeading.Add(items[i].Content);
                if (items[i].TrailingComment is { } trail)
                    brokenLeading.Add(Doc.LineSuffix(trail.FormattedText, Options.TrailCommentGap, trail.IsLineComment));
            }
            return Doc.Concat(brokenLeading);
        }

        return Doc.Group(Doc.Concat(brokenOrGroupParts));
    }

    private static bool AreAllSingleLineBlockComments(IReadOnlyList<TsqlCommentInfo>? comments)
    {
        if (comments is null || comments.Count == 0) return true;
        for (var i = 0; i < comments.Count; i++)
        {
            if (comments[i].IsLineComment || comments[i].FormattedText.IndexOf('\n') >= 0)
                return false;
        }
        return true;
    }

    private static bool NeedsLeadingCommaForBareGo(IReadOnlyList<TsqlListItem> items, int i, string commaPos, int maxBlankLines)
    {
        if (i <= 0 || commaPos == "leading") return false;
        var item = items[i];
        if (!StartsWithUnbracketedGo(item.Content)) return false;
        return items[i - 1].TrailingComment is not null
            || (item.HasBlankLineBefore && maxBlankLines > 0)
            || !AreAllSingleLineBlockComments(item.LeadingComments);
    }

    private Doc FormatPreservedBreakList(IReadOnlyList<TsqlListItem> items, string commaPos)
    {
        var parts = new List<Doc>(items.Count * 4);
        for (var i = 0; i < items.Count; i++)
        {
            var item = items[i];
            var isLast = i == items.Count - 1;
            var itemStartsBareGo = StartsWithUnbracketedGo(item.Content);
            var forceLeadingForGo = NeedsLeadingCommaForBareGo(items, i, commaPos, Options.MaxBlankLines);
            var keepBareGoInline = i > 0 && commaPos != "leading" && !forceLeadingForGo && itemStartsBareGo;
            var brokeBefore = i > 0 && !keepBareGoInline && (item.HasBlankLineBefore
                || Stream.HasNewlineBetween(items[i - 1].LastTokenIndex, item.FirstTokenIndex)
                || items[i - 1].TrailingComment is { IsLineComment: true }
                || item.LeadingComments is { Count: > 0 }
                || forceLeadingForGo);

            var useLeadingHere = false;
            if (brokeBefore)
            {
                if (commaPos == "leading" || forceLeadingForGo) useLeadingHere = true;
                else if (commaPos == "preserve")
                {
                    var commaIdx = Stream.FindTokenIndex(TSqlTokenType.Comma, items[i - 1].LastTokenIndex + 1, item.FirstTokenIndex - 1);
                    useLeadingHere = commaIdx >= 0 && Stream.HasNewlineBetween(items[i - 1].LastTokenIndex, commaIdx);
                }
            }

            if (i > 0)
            {
                if (brokeBefore)
                {
                    if (item.HasBlankLineBefore && Options.MaxBlankLines > 0)
                        parts.Add(Doc.BlankLines(1));
                    else
                        parts.Add(Doc.HardLine);
                }
                else
                {
                    parts.Add(Doc.Text(Options.CommaSpacing == "none" ? "" : " "));
                }
            }

            var emitLeadingCommaBeforeBlockComments = useLeadingHere
                && itemStartsBareGo
                && item.LeadingComments is { Count: > 0 }
                && AreAllSingleLineBlockComments(item.LeadingComments);
            if (emitLeadingCommaBeforeBlockComments)
                parts.Add(Doc.Text(Options.CommaSpacing == "none" ? "," : ", "));

            if (item.LeadingComments is { Count: > 0 })
            {
                var keepBlockCommentsInlineBeforeGo = itemStartsBareGo
                    && (keepBareGoInline
                        || emitLeadingCommaBeforeBlockComments
                        || (i == 0 && AreAllSingleLineBlockComments(item.LeadingComments)));
                for (var lcIdx = 0; lcIdx < item.LeadingComments.Count; lcIdx++)
                {
                    var lc = item.LeadingComments[lcIdx];
                    parts.Add(CommentDoc(lc));
                    parts.Add(keepBlockCommentsInlineBeforeGo ? Doc.Text(" ") : Doc.HardLine);
                }
            }

            if (useLeadingHere && !emitLeadingCommaBeforeBlockComments)
                parts.Add(Doc.Text(Options.CommaSpacing == "none" ? "," : ", "));

            parts.Add(item.Content);

            if (!isLast)
            {
                var nextForceLeadingForGo = NeedsLeadingCommaForBareGo(items, i + 1, commaPos, Options.MaxBlankLines);
                var nextKeepBareGoInline = commaPos != "leading" && !nextForceLeadingForGo && StartsWithUnbracketedGo(items[i + 1].Content);
                var nextBroke = !nextKeepBareGoInline && (items[i + 1].HasBlankLineBefore
                    || Stream.HasNewlineBetween(item.LastTokenIndex, items[i + 1].FirstTokenIndex)
                    || item.TrailingComment is { IsLineComment: true }
                    || items[i + 1].LeadingComments is { Count: > 0 }
                    || nextForceLeadingForGo);
                var nextIsLeading = false;
                if (nextBroke)
                {
                    if (commaPos == "leading" || nextForceLeadingForGo) nextIsLeading = true;
                    else if (commaPos == "preserve")
                    {
                        var commaIdx = Stream.FindTokenIndex(TSqlTokenType.Comma, item.LastTokenIndex + 1, items[i + 1].FirstTokenIndex - 1);
                        nextIsLeading = commaIdx >= 0 && Stream.HasNewlineBetween(item.LastTokenIndex, commaIdx);
                    }
                }
                if (!nextIsLeading) parts.Add(Doc.Text(","));
            }

            if (item.TrailingComment is { } trail)
                parts.Add(Doc.LineSuffix(trail.FormattedText, Options.TrailCommentGap, trail.IsLineComment));
        }
        return Doc.Concat(parts);
    }

    private bool IsFirstItemBroken(IReadOnlyList<TsqlListItem> items, int openAnchorTokIdx)
    {
        if (items.Count == 0) return false;
        if (openAnchorTokIdx >= 0 && Stream.HasNewlineBetween(openAnchorTokIdx, items[0].FirstTokenIndex))
            return true;
        if (items.Count >= 2 && Stream.HasNewlineBetween(items[0].LastTokenIndex, items[1].FirstTokenIndex))
            return true;
        return false;
    }

    /// <summary>
    /// Emits a comment token as <see cref="Doc.Verbatim"/> whenever it is a sentinel or spans multiple lines
    /// so interior trailing spaces and indentation inside block comments are never modified by the printer.
    /// </summary>
    public static Doc CommentDoc(TsqlCommentInfo c) =>
        c.IsSentinel || c.FormattedText.IndexOf('\n') >= 0
            ? Doc.Verbatim(c.FormattedText)
            : Doc.Text(c.FormattedText, c.IsLineComment);

    public Doc TrailingCommentDoc(TsqlCommentInfo c) =>
        c.IsSentinel || c.FormattedText.IndexOf('\n') >= 0
            ? Doc.Concat(Doc.Text(new string(' ', Math.Max(1, Options.TrailCommentGap))), Doc.Verbatim(c.FormattedText))
            : Doc.LineSuffix(c.FormattedText, Options.TrailCommentGap, c.IsLineComment);

    public Doc RenderLeadingComments(IReadOnlyList<TsqlCommentInfo> comments)
    {
        if (comments.Count == 0) return Doc.Empty;
        var parts = new List<Doc>(comments.Count * 2);
        for (var i = 0; i < comments.Count; i++)
        {
            var c = comments[i];
            if (i > 0)
            {
                parts.Add(c.BlankLinesBefore > 0 && Options.MaxBlankLines > 0
                    ? Doc.BlankLines(Math.Min(c.BlankLinesBefore, Options.MaxBlankLines))
                    : Doc.HardLine);
            }
            parts.Add(CommentDoc(c));
            if (i == comments.Count - 1)
            {
                parts.Add(c.BlankLinesAfter > 0 && Options.MaxBlankLines > 0
                    ? Doc.BlankLines(Math.Min(c.BlankLinesAfter, Options.MaxBlankLines))
                    : Doc.HardLine);
            }
        }
        return Doc.Concat(parts);
    }

    /// <summary>
    /// Renders a Doc to a flat string (used for measuring width and building <see cref="AlignDataRow"/> cells).
    /// </summary>
    public string PrintInline(Doc doc) =>
        SqlFormatCore.Print(doc, PrintConfig with { MaxLineWidth = 0, BaseIndent = "", InsertFinalNewline = false }, CancellationToken).Text;

    /// <summary>
    /// Returns the true opening token index of <paramref name="stmt"/>, recovering the leading
    /// <c>END CONVERSATION</c> tokens omitted by ScriptDom's <see cref="EndConversationStatement.FirstTokenIndex"/>.
    /// </summary>
    public int EffectiveFirstTokenIndex(TSqlStatement stmt) =>
        EffectiveFirstTokenIndex(Stream, stmt);

    public static int EffectiveFirstTokenIndex(TsqlTokenStream stream, TSqlStatement stmt)
    {
        var first = stmt.FirstTokenIndex;
        if (stmt is EndConversationStatement && first > 0 && first < stream.Count)
        {
            var convIdx = stream.FindPrevCodeToken(first - 1);
            if (convIdx > 0 && string.Equals(stream[convIdx].Text, "CONVERSATION", StringComparison.OrdinalIgnoreCase))
            {
                var endIdx = stream.FindPrevCodeToken(convIdx - 1);
                if (endIdx >= 0 && stream[endIdx].TokenType == TSqlTokenType.End)
                    return endIdx;
            }
        }
        return first;
    }

    public static int EffectiveFirstTokenIndex(IList<TSqlParserToken> stream, TSqlStatement stmt)
    {
        var first = stmt.FirstTokenIndex;
        if (stmt is EndConversationStatement && first > 0 && first < stream.Count)
        {
            var convIdx = -1;
            for (var k = first - 1; k >= 0; k--)
            {
                var tt = stream[k].TokenType;
                if (TsqlTokenStream.IsTrivia(tt) || TsqlTokenStream.IsComment(tt)) continue;
                convIdx = k;
                break;
            }
            if (convIdx > 0 && string.Equals(stream[convIdx].Text, "CONVERSATION", StringComparison.OrdinalIgnoreCase))
            {
                for (var k = convIdx - 1; k >= 0; k--)
                {
                    var tt = stream[k].TokenType;
                    if (TsqlTokenStream.IsTrivia(tt) || TsqlTokenStream.IsComment(tt)) continue;
                    if (tt == TSqlTokenType.End) return k;
                    break;
                }
            }
        }
        return first;
    }

    /// <summary>
    /// Safe token-stream preserving printer for T-SQL constructs without a specialized AST printer.
    /// Applies AST-role keyword/type/function/variable/number casing, <c>inequalityOp</c>,
    /// T-SQL synonym rules, and comment normalization without ever dropping a single token!
    /// </summary>
    public Doc EmitFragmentTokensPreserving(TSqlFragment fragment, bool preserveOriginalLineBreaks = true, bool preserveOriginalIndent = false)
    {
        if (fragment.FirstTokenIndex < 0 || fragment.LastTokenIndex < fragment.FirstTokenIndex)
            return Doc.Empty;
        return EmitTokenRangePreserving(fragment.FirstTokenIndex, fragment.LastTokenIndex, preserveOriginalLineBreaks, preserveOriginalIndent);
    }

    public Doc EmitTokenRangePreserving(
        int startIdx,
        int endIdx,
        bool preserveOriginalLineBreaks = true,
        bool preserveOriginalIndent = false,
        bool caseOptionHintKeywords = false)
    {
        if (startIdx < 0 || endIdx < startIdx || startIdx >= Stream.Count)
            return Doc.Empty;

        var hi = Math.Min(endIdx, Stream.Count - 1);
        var parts = new List<Doc>();
        var prevBeforeStart = startIdx > 0 ? Stream.FindPrevCodeToken(startIdx - 1) : -1;
        var lastSignificantType = prevBeforeStart >= 0 ? Stream[prevBeforeStart].TokenType : TSqlTokenType.None;
        string? lastSignificantText = prevBeforeStart >= 0 ? Stream[prevBeforeStart].Text : null;
        var pendingSpace = false;
        var justEndedLineFromLineComment = false;
        var atFreshLineStart = false;

        var baseIndentCols = 0;
        var tabWidth = Math.Max(1, Options.TabWidth);
        if (preserveOriginalIndent && startIdx > 0)
        {
            var prevTok = Stream[startIdx - 1];
            if (prevTok.TokenType == TSqlTokenType.WhiteSpace && prevTok.Text is { Length: > 0 } prevWs)
            {
                var prevLf = prevWs.LastIndexOf('\n');
                if (prevLf >= 0)
                {
                    baseIndentCols = MeasureVisualIndentColumns(prevWs.AsSpan(prevLf + 1), tabWidth);
                }
                else if (startIdx == 1
                    || (Stream[startIdx - 2].TokenType == TSqlTokenType.WhiteSpace
                        && (Stream[startIdx - 2].Text?.EndsWith('\n') ?? false))
                    || Stream[startIdx - 2].TokenType == TSqlTokenType.SingleLineComment)
                {
                    baseIndentCols = MeasureVisualIndentColumns(prevWs.AsSpan(), tabWidth);
                }
            }
        }

        for (var i = startIdx; i <= hi; i++)
        {
            if ((i & 255) == 0) CancellationToken.ThrowIfCancellationRequested();

            var tok = Stream[i];
            if (tok.TokenType == TSqlTokenType.EndOfFile) break;

            if (tok.TokenType == TSqlTokenType.WhiteSpace)
            {
                var wsText = tok.Text;
                var newlineCount = 0;
                var lastLf = -1;
                if (wsText is not null)
                {
                    for (var c = 0; c < wsText.Length; c++)
                    {
                        if (wsText[c] == '\n')
                        {
                            newlineCount++;
                            lastLf = c;
                        }
                    }
                }

                if (preserveOriginalLineBreaks && newlineCount > 0)
                {
                    if (justEndedLineFromLineComment)
                    {
                        newlineCount--;
                        justEndedLineFromLineComment = false;
                        if (newlineCount > 0)
                        {
                            var extraBlanks = Math.Min(newlineCount, Options.MaxBlankLines);
                            for (var b = 0; b < extraBlanks; b++)
                                parts.Add(Doc.HardLine);
                        }
                    }
                    else
                    {
                        var blanks = Math.Min(newlineCount - 1, Options.MaxBlankLines);
                        parts.Add(blanks > 0 ? Doc.BlankLines(blanks) : Doc.HardLine);
                    }

                    if (preserveOriginalIndent && wsText is not null && lastLf >= 0 && lastLf + 1 < wsText.Length)
                    {
                        var indentSpan = wsText.AsSpan(lastLf + 1);
                        var relCols = Math.Max(0, MeasureVisualIndentColumns(indentSpan, tabWidth) - baseIndentCols);
                        if (relCols > 0)
                            parts.Add(Doc.Text(BuildRelativeIndent(relCols, PrintConfig.UseTabs, tabWidth)));
                        atFreshLineStart = false;
                    }
                    else
                    {
                        atFreshLineStart = true;
                    }
                    pendingSpace = false;
                }
                else if (preserveOriginalIndent && atFreshLineStart && wsText is { Length: > 0 })
                {
                    // ScriptDom often emits `\n` and the following line's leading spaces as two separate WhiteSpace tokens.
                    var relCols = Math.Max(0, MeasureVisualIndentColumns(wsText.AsSpan(), tabWidth) - baseIndentCols);
                    if (relCols > 0)
                        parts.Add(Doc.Text(BuildRelativeIndent(relCols, PrintConfig.UseTabs, tabWidth)));
                    atFreshLineStart = false;
                    pendingSpace = false;
                }
                else
                {
                    if (!justEndedLineFromLineComment && !atFreshLineStart)
                        pendingSpace = true;
                }
                continue;
            }

            if (TsqlTokenStream.IsComment(tok.TokenType))
            {
                if (Stream.IsCommentConsumed(i)) continue;
                Stream.MarkCommentConsumed(i);
                var formatted = Stream.FormatCommentToken(tok, allowStyleConversion: false);
                var isLineComment = formatted.StartsWith("--", StringComparison.Ordinal);
                if (pendingSpace && parts.Count > 0) parts.Add(Doc.Text(" "));
                parts.Add(Stream.IsSentinelToken(tok) || formatted.IndexOf('\n') >= 0
                    ? Doc.Verbatim(formatted)
                    : Doc.Text(formatted, isLineComment));
                if (isLineComment && HasMoreVisibleTokens(i + 1, hi))
                {
                    parts.Add(Doc.HardLine);
                    justEndedLineFromLineComment = true;
                    atFreshLineStart = true;
                    pendingSpace = false;
                }
                else
                {
                    justEndedLineFromLineComment = false;
                    atFreshLineStart = false;
                    pendingSpace = true;
                }
                continue;
            }

            justEndedLineFromLineComment = false;
            atFreshLineStart = false;
            if (pendingSpace && parts.Count > 0 && NeedsSpaceBetween(lastSignificantType, tok.TokenType, lastSignificantText, tok.Text))
            {
                parts.Add(Doc.Text(" "));
            }
            pendingSpace = false;

            var rendered = RenderSingleFallbackToken(tok, i, lastSignificantType, lastSignificantText, hi, caseOptionHintKeywords);
            parts.Add(rendered);
            lastSignificantType = tok.TokenType;
            lastSignificantText = tok.Text;
        }

        return Doc.Concat(parts);
    }

    private Doc RenderSingleFallbackToken(
        TSqlParserToken tok,
        int idx,
        TSqlTokenType prevType,
        string? prevText,
        int maxIdx,
        bool caseOptionHintKeywords = false)
    {
        var text = tok.Text ?? string.Empty;
        if (Stream.IsSentinelToken(tok)) return Doc.Verbatim(text);

        // Multi-line string literals MUST be emitted via Doc.Verbatim so interior spaces & EOL are never touched!
        if (tok.TokenType is TSqlTokenType.AsciiStringLiteral or TSqlTokenType.UnicodeStringLiteral)
            return text.IndexOf('\n') >= 0 ? Doc.Verbatim(text) : Doc.Text(text);

        if (tok.TokenType is TSqlTokenType.QuotedIdentifier or TSqlTokenType.AsciiStringOrQuotedIdentifier)
            return Doc.Text(text);

        if (tok.TokenType == TSqlTokenType.Variable)
        {
            if (text.StartsWith("@@", StringComparison.Ordinal))
                return Doc.Text(Casing.SystemFunction(text));
            return Doc.Text(Casing.Variable(text));
        }

        if (tok.TokenType is TSqlTokenType.HexLiteral or TSqlTokenType.Numeric or TSqlTokenType.Real or TSqlTokenType.Integer)
            return Doc.Text(Casing.NumberLiteral(text));

        if (tok.TokenType == TSqlTokenType.Bang)
            return Doc.Text(text);

        if (tok.TokenType == TSqlTokenType.Null)
        {
            var isAfterIsNot = prevType is TSqlTokenType.Is or TSqlTokenType.Not;
            return Doc.Text(Casing.NullLiteral(text, isAfterIsNot));
        }

        if (tok.TokenType == TSqlTokenType.As)
            return Doc.Text(Casing.AsKeyword(text));

        if (tok.TokenType == TSqlTokenType.Proc || tok.TokenType == TSqlTokenType.Procedure)
            return Doc.Text(NormalizeSynonym(text, Options.TsqlSynProc, "tsqlSynProc", "PROCEDURE", "PROC"));

        if (tok.TokenType == TSqlTokenType.Tran || tok.TokenType == TSqlTokenType.Transaction)
            return Doc.Text(NormalizeSynonym(text, Options.TsqlSynTran, "tsqlSynTran", "TRANSACTION", "TRAN"));

        if (tok.TokenType == TSqlTokenType.Exec || tok.TokenType == TSqlTokenType.Execute)
        {
            var nextCode = Stream.FindNextCodeToken(idx + 1, maxIdx + 1);
            var nextIsAs = nextCode >= 0 && Stream[nextCode].TokenType == TSqlTokenType.As;
            var isSecurityOrOptionContext = nextIsAs
                || prevType is TSqlTokenType.With or TSqlTokenType.Grant or TSqlTokenType.Revoke
                    or TSqlTokenType.Deny or TSqlTokenType.Comma or TSqlTokenType.On;
            if (isSecurityOrOptionContext)
                return Doc.Text(Casing.Keyword(text));
            return Doc.Text(NormalizeSynonym(text, Options.TsqlSynExec, "tsqlSynExec", "EXECUTE", "EXEC"));
        }

        if (caseOptionHintKeywords && tok.TokenType == TSqlTokenType.Identifier && IsOptionHintKeyword(text))
            return Doc.Text(Casing.Keyword(text));

        // Function-like keywords (`CAST`, `CONVERT`, `TRY_CAST`, `TRY_CONVERT`, `COALESCE`, `NULLIF`, `IIF`)
        // and `LEFT`/`RIGHT` followed by `(` must be checked BEFORE `IsScriptDomKeyword`!
        if (prevType != TSqlTokenType.Dot)
        {
            var nextCode = Stream.FindNextCodeToken(idx + 1, maxIdx + 1);
            var nextIsParen = nextCode >= 0 && Stream[nextCode].TokenType == TSqlTokenType.LeftParenthesis;
            if (nextIsParen)
            {
                if (TsqlCasingRules.IsFunctionLikeKeyword(text))
                    return Doc.Text(Casing.FunctionLikeKeyword(text));
                if (tok.TokenType is TSqlTokenType.Left or TSqlTokenType.Right
                    || (tok.TokenType == TSqlTokenType.Identifier && TsqlCasingRules.IsBuiltInFunction(text)))
                    return Doc.Text(Casing.FunctionName(text));
            }
            if (tok.TokenType == TSqlTokenType.Identifier)
            {
                if (IsContextualTsqlKeyword(text, idx, prevType, prevText, nextCode, maxIdx))
                    return Doc.Text(Casing.Keyword(text));
                if (IsContextualBuiltInType(text, prevType, prevText))
                    return Doc.Text(Casing.DataType(text, isQuoted: false));
                return Doc.Text(text);
            }
        }

        if (tok.TokenType != TSqlTokenType.Identifier && IsScriptDomKeyword(tok.TokenType))
        {
            return Doc.Text(Casing.Keyword(text));
        }

        return Doc.Text(text);
    }

    private static readonly HashSet<string> OptionHintKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "MAXDOP", "MAXRECURSION", "RECOMPILE", "HASH", "LOOP", "MERGE", "CONCAT", "ORDER", "FORCE",
        "EXTERNALPUSHDOWN", "DISABLE_EXTERNALPUSHDOWN", "KEEP", "KEEPFIXED", "PLAN", "ROBUST", "FAST",
        "EXPAND", "VIEWS", "OPTIMIZE", "FOR", "UNKNOWN", "USE", "HINT", "QUERYTRACEON", "LABEL",
        "MIN_GRANT_PERCENT", "MAX_GRANT_PERCENT", "NO_PERFORMANCE_SPOOL",
        "IGNORE_NONCLUSTERED_COLUMNSTORE_INDEX", "SCALE", "OUT", "PARAMETERIZATION", "SIMPLE", "FORCED",
        "TABLE", "JOIN", "GROUP", "UNION", "BY", "DISABLE", "OPTIMIZER", "ROWGOAL", "COMPATIBILITY_LEVEL"
    };

    private static readonly HashSet<string> CursorOptionKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "LOCAL", "GLOBAL", "FORWARD_ONLY", "SCROLL", "STATIC", "KEYSET", "DYNAMIC",
        "FAST_FORWARD", "READ_ONLY", "SCROLL_LOCKS", "OPTIMISTIC", "TYPE_WARNING"
    };

    private static readonly HashSet<string> FetchDirectionKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "NEXT", "PRIOR", "FIRST", "LAST", "ABSOLUTE", "RELATIVE"
    };

    private static readonly HashSet<string> SetSessionOptionKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "DATEFIRST", "DATEFORMAT", "DEADLOCK_PRIORITY", "LOCK_TIMEOUT", "QUERY_GOVERNOR_COST_LIMIT",
        "CONTEXT_INFO", "LANGUAGE", "NOCOUNT", "XACT_ABORT", "ANSI_NULLS", "ANSI_PADDING",
        "ANSI_WARNINGS", "ARITHABORT", "CONCAT_NULL_YIELDS_NULL", "QUOTED_IDENTIFIER",
        "NUMERIC_ROUNDABORT", "IMPLICIT_TRANSACTIONS", "FMTONLY", "FORCEPLAN", "NOEXEC",
        "PARSEONLY", "SHOWPLAN_ALL", "SHOWPLAN_TEXT", "SHOWPLAN_XML", "STATISTICS",
        "ISOLATION", "LEVEL", "UNCOMMITTED", "COMMITTED", "REPEATABLE", "SNAPSHOT", "SERIALIZABLE"
    };

    private static readonly HashSet<string> ForXmlJsonKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "XML", "JSON", "RAW", "AUTO", "EXPLICIT", "PATH", "ROOT", "ELEMENTS", "XSINIL", "ABSENT",
        "TYPE", "BINARY", "BASE64", "XMLDATA", "XMLSCHEMA", "INCLUDE_NULL_VALUES",
        "WITHOUT_ARRAY_WRAPPER", "SYSTEM_TIME", "CONTAINED"
    };

    private static readonly HashSet<string> WithOptionKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "NOWAIT", "SCHEMABINDING", "VIEW_METADATA", "ENCRYPTION", "RECOMPILE", "CALLER", "SELF",
        "OWNER", "NATIVE_COMPILATION", "XMLNAMESPACES", "NOLOCK", "READUNCOMMITTED", "READCOMMITTED",
        "READCOMMITTEDLOCK", "REPEATABLEREAD", "SERIALIZABLE", "UPDLOCK", "XLOCK", "HOLDLOCK",
        "TABLOCK", "TABLOCKX", "PAGLOCK", "ROWLOCK", "READPAST", "PAST", "FORCESEEK", "FORCESCAN",
        "ONLINE", "PAD_INDEX", "STATISTICS_NORECOMPUTE", "SORT_IN_TEMPDB", "DROP_EXISTING",
        "ALLOW_ROW_LOCKS", "ALLOW_PAGE_LOCKS", "DATA_COMPRESSION", "FILLFACTOR", "MAXDOP",
        "IGNORE_DUP_KEY", "RESUMABLE", "MAX_DURATION", "OPTIMIZE_FOR_SEQUENTIAL_KEY",
        "DELAYED_DURABILITY", "PARTITIONS", "SYSTEM_VERSIONING", "HISTORY_TABLE", "DATA_CONSISTENCY_CHECK",
        "MEMORY_OPTIMIZED", "DURABILITY", "SCHEMA_AND_DATA", "SCHEMA_ONLY", "LANGUAGE", "ISOLATION",
        "LEVEL", "SNAPSHOT", "COLUMN_ENCRYPTION_KEY", "ENCRYPTION_TYPE", "ALGORITHM", "DETERMINISTIC", "RANDOMIZED"
    };

    internal static bool IsOptionHintKeyword(string word) => OptionHintKeywords.Contains(word);

    private bool IsContextualTsqlKeyword(
        string text,
        int idx,
        TSqlTokenType prevType,
        string? prevText,
        int nextCodeIdx,
        int maxIdx)
    {
        var nextTok = nextCodeIdx >= 0 && nextCodeIdx <= maxIdx ? Stream[nextCodeIdx] : null;
        var nextType = nextTok?.TokenType ?? TSqlTokenType.None;
        var nextText = nextTok?.Text;

        // `BEGIN TRY` / `END TRY` / `BEGIN CATCH` / `END CATCH` / `BEGIN ATOMIC` / `THROW`
        if ((text.Equals("TRY", StringComparison.OrdinalIgnoreCase) || text.Equals("CATCH", StringComparison.OrdinalIgnoreCase))
            && prevType is TSqlTokenType.Begin or TSqlTokenType.End)
            return true;
        if (text.Equals("ATOMIC", StringComparison.OrdinalIgnoreCase) && prevType == TSqlTokenType.Begin)
            return true;
        if (text.Equals("THROW", StringComparison.OrdinalIgnoreCase)
            && (prevType is TSqlTokenType.None or TSqlTokenType.Semicolon or TSqlTokenType.Begin or TSqlTokenType.End or TSqlTokenType.Else
                || (prevText is not null && (prevText.Equals("TRY", StringComparison.OrdinalIgnoreCase)
                    || prevText.Equals("CATCH", StringComparison.OrdinalIgnoreCase)))))
            return true;

        // `PERIOD FOR SYSTEM_TIME (...)` / `GENERATED ALWAYS AS ROW START|END [HIDDEN]`
        if (text.Equals("PERIOD", StringComparison.OrdinalIgnoreCase) && nextType == TSqlTokenType.For)
            return true;
        if (text.Equals("GENERATED", StringComparison.OrdinalIgnoreCase)
            && nextText is not null && nextText.Equals("ALWAYS", StringComparison.OrdinalIgnoreCase))
            return true;
        if (text.Equals("ALWAYS", StringComparison.OrdinalIgnoreCase)
            && prevText is not null && prevText.Equals("GENERATED", StringComparison.OrdinalIgnoreCase))
            return true;
        if (text.Equals("ROW", StringComparison.OrdinalIgnoreCase)
            && prevType == TSqlTokenType.As
            && nextText is not null && (nextText.Equals("START", StringComparison.OrdinalIgnoreCase) || nextText.Equals("END", StringComparison.OrdinalIgnoreCase)))
            return true;
        if (text.Equals("START", StringComparison.OrdinalIgnoreCase)
            && prevText is not null && prevText.Equals("ROW", StringComparison.OrdinalIgnoreCase))
            return true;
        if (text.Equals("HIDDEN", StringComparison.OrdinalIgnoreCase)
            && prevText is not null && (prevText.Equals("START", StringComparison.OrdinalIgnoreCase) || prevText.Equals("END", StringComparison.OrdinalIgnoreCase)))
            return true;

        // `CREATE INDEX ... ON dbo.T (a) INCLUDE (b)` — `INCLUDE` immediately after `)` and before `(`
        if (text.Equals("INCLUDE", StringComparison.OrdinalIgnoreCase)
            && prevType == TSqlTokenType.RightParenthesis
            && nextType == TSqlTokenType.LeftParenthesis)
            return true;

        // `RETURNS <type>` / `RETURNS @var TABLE` / `RETURNS TABLE` / `RETURNS NULL ON NULL INPUT`
        // Restrict strictly to function-header context (after `)`) so column/table identifiers named `returns` stay untouched.
        if (text.Equals("RETURNS", StringComparison.OrdinalIgnoreCase))
        {
            return prevType == TSqlTokenType.RightParenthesis
                && (nextType is TSqlTokenType.Variable or TSqlTokenType.Table or TSqlTokenType.Null
                    or TSqlTokenType.Identifier or TSqlTokenType.QuotedIdentifier
                    || (nextTok is not null && IsScriptDomKeyword(nextType)));
        }

        // `AFTER INSERT/UPDATE/DELETE`, `INSTEAD OF`
        if (text.Equals("AFTER", StringComparison.OrdinalIgnoreCase)
            && nextType is TSqlTokenType.Insert or TSqlTokenType.Update or TSqlTokenType.Delete)
            return true;
        if (text.Equals("INSTEAD", StringComparison.OrdinalIgnoreCase)
            && nextType == TSqlTokenType.Of)
            return true;

        // `WAITFOR DELAY` / `WAITFOR TIME`
        if ((text.Equals("DELAY", StringComparison.OrdinalIgnoreCase) || text.Equals("TIME", StringComparison.OrdinalIgnoreCase))
            && prevType == TSqlTokenType.WaitFor)
            return true;

        // `NEXT VALUE FOR`
        if (text.Equals("NEXT", StringComparison.OrdinalIgnoreCase)
            && nextText is not null && nextText.Equals("VALUE", StringComparison.OrdinalIgnoreCase))
            return true;
        if (text.Equals("VALUE", StringComparison.OrdinalIgnoreCase)
            && prevText is not null && prevText.Equals("NEXT", StringComparison.OrdinalIgnoreCase)
            && nextType == TSqlTokenType.For)
            return true;

        // `WITHIN GROUP`
        if (text.Equals("WITHIN", StringComparison.OrdinalIgnoreCase) && nextType == TSqlTokenType.Group)
            return true;

        // `GROUPING SETS`
        if (text.Equals("GROUPING", StringComparison.OrdinalIgnoreCase)
            && nextText is not null && nextText.Equals("SETS", StringComparison.OrdinalIgnoreCase))
            return true;
        if (text.Equals("SETS", StringComparison.OrdinalIgnoreCase)
            && prevText is not null && prevText.Equals("GROUPING", StringComparison.OrdinalIgnoreCase))
            return true;

        // `AT TIME ZONE`
        if (text.Equals("AT", StringComparison.OrdinalIgnoreCase)
            && nextText is not null && nextText.Equals("TIME", StringComparison.OrdinalIgnoreCase))
        {
            var third = Stream.FindNextCodeToken(nextCodeIdx + 1, maxIdx + 1);
            if (third >= 0 && (Stream[third].Text?.Equals("ZONE", StringComparison.OrdinalIgnoreCase) ?? false))
                return true;
        }
        if (text.Equals("TIME", StringComparison.OrdinalIgnoreCase)
            && prevText is not null && prevText.Equals("AT", StringComparison.OrdinalIgnoreCase)
            && nextText is not null && nextText.Equals("ZONE", StringComparison.OrdinalIgnoreCase))
            return true;
        if (text.Equals("ZONE", StringComparison.OrdinalIgnoreCase)
            && prevText is not null && prevText.Equals("TIME", StringComparison.OrdinalIgnoreCase))
            return true;

        // `FETCH NEXT/PRIOR/FIRST/LAST/ABSOLUTE/RELATIVE`
        if (prevType == TSqlTokenType.Fetch && FetchDirectionKeywords.Contains(text))
            return true;

        // `CURSOR LOCAL FAST_FORWARD ...`
        if (CursorOptionKeywords.Contains(text)
            && (prevType == TSqlTokenType.Cursor || (prevText is not null && CursorOptionKeywords.Contains(prevText))))
            return true;

        // `SET DATEFIRST` / `SET TRANSACTION ISOLATION LEVEL ...`
        if (SetSessionOptionKeywords.Contains(text)
            && (prevType is TSqlTokenType.Set or TSqlTokenType.Transaction or TSqlTokenType.Read
                || (prevText is not null && SetSessionOptionKeywords.Contains(prevText))))
            return true;

        // `ENCRYPTED WITH (...)` / `MASKED WITH (...)` column clauses and `OPENJSON ... WITH (... AS JSON)`
        if ((text.Equals("ENCRYPTED", StringComparison.OrdinalIgnoreCase)
                || text.Equals("MASKED", StringComparison.OrdinalIgnoreCase))
            && nextType == TSqlTokenType.With)
            return true;
        if (text.Equals("JSON", StringComparison.OrdinalIgnoreCase)
            && prevType == TSqlTokenType.As
            && IsInsideWithOptionClause(idx))
            return true;

        // `FOR XML PATH` / `FOR JSON AUTO` / `FOR SYSTEM_TIME` / graph `FOR PATH`
        if (ForXmlJsonKeywords.Contains(text))
        {
            if (prevType == TSqlTokenType.For)
            {
                return text.Equals("XML", StringComparison.OrdinalIgnoreCase)
                    || text.Equals("JSON", StringComparison.OrdinalIgnoreCase)
                    || text.Equals("SYSTEM_TIME", StringComparison.OrdinalIgnoreCase)
                    || text.Equals("PATH", StringComparison.OrdinalIgnoreCase);
            }
            if (IsInsideForXmlJsonClause(idx))
                return true;
        }

        // `WITH NOWAIT` / `WITH XMLNAMESPACES` / `WITH SCHEMABINDING` / `WITH (NOLOCK)` / `EXECUTE AS OWNER`
        if (WithOptionKeywords.Contains(text))
        {
            if (prevType == TSqlTokenType.With)
                return true;
            if ((text.Equals("CALLER", StringComparison.OrdinalIgnoreCase)
                    || text.Equals("SELF", StringComparison.OrdinalIgnoreCase)
                    || text.Equals("OWNER", StringComparison.OrdinalIgnoreCase))
                && prevType == TSqlTokenType.As)
            {
                var beforeAs = Stream.FindPrevCodeToken(idx - 1);
                var beforeExec = beforeAs >= 0 ? Stream.FindPrevCodeToken(beforeAs - 1) : -1;
                if (beforeExec >= 0 && Stream[beforeExec].TokenType is TSqlTokenType.Execute or TSqlTokenType.Exec)
                    return true;
            }
            if (IsInsideWithOptionClause(idx))
                return true;
        }

        return false;
    }

    private bool IsInsideForXmlJsonClause(int idx)
    {
        var depth = 0;
        var steps = 0;
        for (var k = idx - 1; k >= 0 && steps < 32; k--)
        {
            var tok = Stream[k];
            if (TsqlTokenStream.IsTrivia(tok.TokenType) || TsqlTokenStream.IsComment(tok.TokenType)) continue;
            steps++;

            if (tok.TokenType == TSqlTokenType.RightParenthesis)
            {
                depth++;
                continue;
            }
            if (tok.TokenType == TSqlTokenType.LeftParenthesis)
            {
                if (depth > 0) { depth--; continue; }
                return false;
            }
            if (depth > 0) continue;

            if (tok.TokenType == TSqlTokenType.For)
            {
                var afterFor = Stream.FindNextCodeToken(k + 1, idx + 1);
                if (afterFor >= 0 && Stream[afterFor].Text is { } aft)
                {
                    return aft.Equals("XML", StringComparison.OrdinalIgnoreCase)
                        || aft.Equals("JSON", StringComparison.OrdinalIgnoreCase)
                        || aft.Equals("SYSTEM_TIME", StringComparison.OrdinalIgnoreCase);
                }
                return false;
            }

            if (tok.TokenType is TSqlTokenType.Semicolon or TSqlTokenType.Select or TSqlTokenType.From
                or TSqlTokenType.Where or TSqlTokenType.Group or TSqlTokenType.Order or TSqlTokenType.Having
                or TSqlTokenType.Join or TSqlTokenType.Create or TSqlTokenType.Alter or TSqlTokenType.Index
                or TSqlTokenType.On or TSqlTokenType.Declare or TSqlTokenType.Set or TSqlTokenType.Update
                or TSqlTokenType.Insert or TSqlTokenType.Delete or TSqlTokenType.Union)
            {
                return false;
            }
        }
        return false;
    }

    private bool IsInsideWithOptionClause(int idx)
    {
        var depth = 0;
        var steps = 0;
        for (var k = idx - 1; k >= 0 && steps < 32; k--)
        {
            var tok = Stream[k];
            if (TsqlTokenStream.IsTrivia(tok.TokenType) || TsqlTokenStream.IsComment(tok.TokenType)) continue;
            steps++;

            if (tok.TokenType == TSqlTokenType.RightParenthesis)
            {
                depth++;
                continue;
            }
            if (tok.TokenType == TSqlTokenType.LeftParenthesis)
            {
                if (depth > 0) { depth--; continue; }
                var beforeOpen = Stream.FindPrevCodeToken(k - 1);
                if (beforeOpen < 0)
                    return false;
                var beforeType = Stream[beforeOpen].TokenType;
                if (beforeType == TSqlTokenType.With)
                    return true;
                // Only walk out of an enclosing parenthesized sub-option like
                // `WITH (SYSTEM_VERSIONING = ON (HISTORY_TABLE = dbo.T_History))`;
                // never walk out of an unrelated identifier-prefixed paren list such as a CTE column list
                // `WITH cte (algorithm, history_table) AS (...)`.
                if (beforeType == TSqlTokenType.On)
                {
                    var beforeOn = Stream.FindPrevCodeToken(beforeOpen - 1);
                    if (beforeOn >= 0 && Stream[beforeOn].TokenType == TSqlTokenType.EqualsSign)
                        continue;
                }
                return false;
            }
            if (depth > 0) continue;

            if (tok.TokenType == TSqlTokenType.With)
                return true;

            if (tok.TokenType == TSqlTokenType.On)
            {
                var beforeOn = Stream.FindPrevCodeToken(k - 1);
                if (beforeOn >= 0 && Stream[beforeOn].TokenType == TSqlTokenType.EqualsSign)
                    continue;
                return false;
            }

            if (tok.TokenType is TSqlTokenType.Semicolon or TSqlTokenType.Select or TSqlTokenType.From
                or TSqlTokenType.Where or TSqlTokenType.Group or TSqlTokenType.Order or TSqlTokenType.Having
                or TSqlTokenType.Join or TSqlTokenType.Create or TSqlTokenType.Alter or TSqlTokenType.Index
                or TSqlTokenType.Declare or TSqlTokenType.Set or TSqlTokenType.Update
                or TSqlTokenType.Insert or TSqlTokenType.Delete or TSqlTokenType.Union or TSqlTokenType.For)
            {
                return false;
            }
        }
        return false;
    }

    private static bool IsContextualBuiltInType(string text, TSqlTokenType prevType, string? prevText)
    {
        if (prevText is not null && prevText.Equals("RETURNS", StringComparison.OrdinalIgnoreCase))
            return TsqlCasingRules.IsBuiltInDataType(text);
        return false;
    }

    private bool HasMoreVisibleTokens(int startIdx, int endIdx)
    {
        for (var k = startIdx; k <= endIdx && k < Stream.Count; k++)
        {
            var tt = Stream[k].TokenType;
            if (tt == TSqlTokenType.EndOfFile) return false;
            if (TsqlTokenStream.IsTrivia(tt)) continue;
            if (TsqlTokenStream.IsComment(tt) && Stream.IsCommentConsumed(k)) continue;
            return true;
        }
        return false;
    }

    public string NormalizeSynonym(string origText, string mode, string ruleKey, string longForm, string shortForm)
    {
        if (!Classes.Normalize || !IsRuleEnabled(ruleKey) || mode == "preserve")
            return Casing.Keyword(origText);

        var targetBase = mode.Equals(longForm, StringComparison.OrdinalIgnoreCase) ? longForm : shortForm;
        var isChanging = !origText.Equals(targetBase, StringComparison.OrdinalIgnoreCase);
        var target = Casing.Keyword(isChanging ? targetBase : origText, isInserted: isChanging);

        if (isChanging)
        {
            DeclaredEdits.Add(new DeclaredTokenEdit("normalize", ruleKey, origText, target));
        }
        return target;
    }

    public void CheckVarcharWithoutLengthLint(SqlDataTypeReference dataType)
    {
        if (!Classes.Normalize || !Options.LintVarcharWithoutLength || !IsRuleEnabled("lintVarcharWithoutLength"))
            return;
        if (dataType.Parameters is { Count: > 0 }) return;
        var kind = dataType.SqlDataTypeOption;
        if (kind is SqlDataTypeOption.VarChar or SqlDataTypeOption.NVarChar or SqlDataTypeOption.Char
            or SqlDataTypeOption.NChar or SqlDataTypeOption.VarBinary or SqlDataTypeOption.Binary)
        {
            Conflicts.Add(new FormatSqlConflict(
                "lintVarcharWithoutLength",
                $"{dataType.Name?.BaseIdentifier?.Value ?? kind.ToString()} declared without explicit length."));
        }
    }

    public void CheckUnicodePrefixLint(StringLiteral literal)
    {
        if (!Classes.Normalize || !Options.LintUnicodePrefix || !IsRuleEnabled("lintUnicodePrefix"))
            return;
        if (literal.IsNational || string.IsNullOrEmpty(literal.Value)) return;
        for (var i = 0; i < literal.Value.Length; i++)
        {
            if (literal.Value[i] > 127)
            {
                Conflicts.Add(new FormatSqlConflict(
                    "lintUnicodePrefix",
                    "Non-ASCII string literal is missing the Unicode N'...' prefix."));
                return;
            }
        }
    }

    private bool HasSpaceBetween(int leftIdx, int rightIdx)
    {
        for (var i = leftIdx + 1; i < rightIdx && i < Stream.Count; i++)
        {
            if (Stream[i].TokenType == TSqlTokenType.WhiteSpace) return true;
        }
        return false;
    }

    private bool HasSpaceAdjacent(int tokIdx, bool after)
    {
        var adj = after ? tokIdx + 1 : tokIdx - 1;
        return adj >= 0 && adj < Stream.Count && Stream[adj].TokenType == TSqlTokenType.WhiteSpace;
    }

    private static bool NeedsSpaceBetween(TSqlTokenType prev, TSqlTokenType curr, string? prevText, string? currText)
    {
        if (prev == TSqlTokenType.None) return false;
        if (prev == TSqlTokenType.Dot || curr == TSqlTokenType.Dot) return false;
        if (prev == TSqlTokenType.DoubleColon || curr == TSqlTokenType.DoubleColon) return false;
        if (curr is TSqlTokenType.Comma or TSqlTokenType.Semicolon or TSqlTokenType.RightParenthesis) return false;
        if (prev == TSqlTokenType.LeftParenthesis) return false;
        if (curr == TSqlTokenType.LeftParenthesis && prev == TSqlTokenType.Identifier)
            return prevText is not null && prevText.Equals("SYSTEM_TIME", StringComparison.OrdinalIgnoreCase);
        return true;
    }

    private static int MeasureVisualIndentColumns(ReadOnlySpan<char> ws, int tabWidth)
    {
        var cols = 0;
        for (var i = 0; i < ws.Length; i++)
        {
            var ch = ws[i];
            if (ch == '\t') cols += tabWidth - (cols % tabWidth);
            else if (ch == '\r') continue;
            else cols++;
        }
        return cols;
    }

    private static string BuildRelativeIndent(int columns, bool useTabs, int tabWidth)
    {
        if (columns <= 0) return string.Empty;
        if (!useTabs) return new string(' ', columns);
        var tabs = columns / tabWidth;
        var rem = columns % tabWidth;
        if (tabs == 0) return new string(' ', rem);
        if (rem == 0) return new string('\t', tabs);
        return new string('\t', tabs) + new string(' ', rem);
    }

    private static bool IsScriptDomKeyword(TSqlTokenType tt) => tt is not (
        TSqlTokenType.None or TSqlTokenType.WhiteSpace or TSqlTokenType.EndOfFile
        or TSqlTokenType.SingleLineComment or TSqlTokenType.MultilineComment
        or TSqlTokenType.Identifier or TSqlTokenType.QuotedIdentifier or TSqlTokenType.Label
        or TSqlTokenType.AsciiStringLiteral or TSqlTokenType.UnicodeStringLiteral
        or TSqlTokenType.AsciiStringOrQuotedIdentifier
        or TSqlTokenType.Integer or TSqlTokenType.Numeric or TSqlTokenType.Real
        or TSqlTokenType.HexLiteral or TSqlTokenType.Money
        or TSqlTokenType.Variable or TSqlTokenType.PseudoColumn or TSqlTokenType.DollarPartition
        or TSqlTokenType.Dot or TSqlTokenType.Comma or TSqlTokenType.Semicolon or TSqlTokenType.Colon
        or TSqlTokenType.DoubleColon or TSqlTokenType.LeftParenthesis or TSqlTokenType.RightParenthesis
        or TSqlTokenType.EqualsSign or TSqlTokenType.Plus or TSqlTokenType.Minus
        or TSqlTokenType.Star or TSqlTokenType.Divide or TSqlTokenType.PercentSign
        or TSqlTokenType.LessThan or TSqlTokenType.GreaterThan or TSqlTokenType.Bang
        or TSqlTokenType.Ampersand or TSqlTokenType.VerticalLine or TSqlTokenType.Circumflex
        or TSqlTokenType.Tilde or TSqlTokenType.AddEquals or TSqlTokenType.SubtractEquals
        or TSqlTokenType.MultiplyEquals or TSqlTokenType.DivideEquals or TSqlTokenType.ModEquals
        or TSqlTokenType.BitwiseAndEquals or TSqlTokenType.BitwiseOrEquals or TSqlTokenType.BitwiseXorEquals
        or TSqlTokenType.Concat or TSqlTokenType.ConcatEquals);
}
