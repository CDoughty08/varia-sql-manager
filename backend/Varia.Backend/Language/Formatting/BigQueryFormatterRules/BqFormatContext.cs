using System.Runtime.CompilerServices;
using Varia.Backend.BigQuery;

namespace Varia.Backend.Language.Formatting.BigQueryFormatterRules;

internal sealed class BqStackDepthExceededException() : Exception("Formatting aborted: SQL nesting exceeded safe stack depth.");

/// <summary>
/// O(1)-push parent-linked case-insensitive name set used for scoped aliases, CTEs,
/// and visible FROM range variables without copying parent hash sets (prevents quadratic allocation).
/// </summary>
internal sealed class ScopedNameSet
{
    private readonly ScopedNameSet? _parent;
    private readonly HashSet<string> _local = new(StringComparer.OrdinalIgnoreCase);

    public ScopedNameSet(ScopedNameSet? parent = null) => _parent = parent;

    public void Add(string name)
    {
        if (!string.IsNullOrEmpty(name))
            _local.Add(name);
    }

    public bool Contains(string name)
    {
        if (string.IsNullOrEmpty(name)) return false;
        for (var cur = this; cur is not null; cur = cur._parent)
        {
            if (cur._local.Contains(name)) return true;
        }
        return false;
    }
}

/// <summary>
/// Per-format-pass context shared across BigQuery CST/Doc-IR rule modules.
/// Tracks resolved options, enabled classes, prevailing source keyword casing,
/// declared variables, CTE/table scopes, and exact <see cref="DeclaredTokenEdit"/>s
/// for <see cref="SqlFormatVerifier"/>.
/// </summary>
internal sealed class BqFormatContext
{
    private static readonly HashSet<string> MetadataBackedRewriteRules = new(StringComparer.OrdinalIgnoreCase)
    {
        "identCase", "autoGenAliases", "qualifyColumns", "qualifyDefaultSchema"
    };

    public SqlFormatResolvedOptions Options { get; }
    public FormatEnabledClasses Classes { get; }
    public FormatBehaviorOptions Behavior { get; }
    public IReadOnlySet<string> DisabledRules { get; }
    public DocPrintConfig PrintConfig { get; }
    public string SentinelPrefix { get; }
    public CancellationToken CancellationToken { get; }
    public SqlFormatCatalogMetadata? Metadata { get; }
    public bool VerifyPerStatement { get; }
    public SentinelMaskResult? SentinelMask { get; }
    public Func<GoogleSqlStatementNode, int, Doc?>? TestStatementOverride { get; }
    public bool HasMetadata => Metadata is not null;
    public string PrevailingKeywordCase { get; }

    public List<DeclaredTokenEdit> DeclaredEdits { get; } = [];
    public List<FormatSqlConflict> Conflicts { get; } = [];
    public List<FormatSqlSkippedSpan> SkippedSpans { get; } = [];
    private int _outputAnchorIds;

    /// <summary>A new id for <see cref="Doc.AnchoredVerbatim"/>, so a skipped span can learn where its text was printed.</summary>
    public int NextOutputAnchorId() => ++_outputAnchorIds;
    public List<string> AmbiguousColumns { get; } = [];
    private readonly HashSet<string> _ambiguousSet = new(StringComparer.OrdinalIgnoreCase);
    private readonly HashSet<GoogleSqlTrivia> _editedComments = new(ReferenceEqualityComparer.Instance);
    private readonly List<GoogleSqlTrivia> _editedCommentOrder = [];

    /// <summary>Declared script variables mapped case-insensitively to their declared casing (colliding declarations excluded).</summary>
    public Dictionary<string, string> DeclaredVariables { get; } = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>Unqualified user-defined function / TVF names declared in this script via <c>CREATE [TEMP] [TABLE] FUNCTION</c>.</summary>
    public HashSet<string> DeclaredTempFunctions { get; } = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>Known in-scope CTE names and their projected column sets (null columns = unknown / contains *).</summary>
    public Dictionary<string, HashSet<string>?> ActiveCteColumns { get; } = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>Token Start offsets immediately followed (in the next token's leading trivia) by a protected span or template block sentinel.</summary>
    private readonly HashSet<int>? _tokensFollowedByProtectedSpan;

    /// <summary>True when the masked document contains any Jinja/dbt (<c>{{ }}</c>, <c>{% %}</c>, <c>{# #}</c>) or Dataform (<c>config { }</c>, <c>${ }</c>) template sentinel.</summary>
    public bool HasTemplateSentinels { get; }

    /// <summary>Start offset of the final non-EOF code token in the parsed script (or -1 if empty), used to detect unclosed range-end constructs.</summary>
    public int LastCodeTokenStart { get; }

    /// <summary>Parent-linked stack of visible FROM/JOIN range variables (aliases, unaliased table leaves, UNNEST/subquery/TVF aliases) across enclosing scopes.</summary>
    public ScopedNameSet? VisibleRangeVariables { get; private set; }

    private readonly HashSet<string> _reportedConflicts = new(StringComparer.Ordinal);
    private int _workCounter;

    public BqFormatContext(
        GoogleSqlScript script,
        string sentinelPrefix,
        SqlFormatResolvedOptions options,
        FormatEnabledClasses classes,
        FormatBehaviorOptions behavior,
        IReadOnlySet<string> disabledRules,
        DocPrintConfig printConfig,
        CancellationToken cancellationToken,
        SqlFormatCatalogMetadata? metadata = null,
        SentinelMaskResult? sentinelMask = null,
        bool verifyPerStatement = false,
        Func<GoogleSqlStatementNode, int, Doc?>? testStatementOverride = null)
    {
        Options = options;
        Classes = classes;
        Behavior = behavior;
        DisabledRules = disabledRules;
        PrintConfig = printConfig;
        SentinelPrefix = sentinelPrefix;
        CancellationToken = cancellationToken;
        Metadata = metadata;
        SentinelMask = sentinelMask;
        VerifyPerStatement = verifyPerStatement;
        TestStatementOverride = testStatementOverride;
        PrevailingKeywordCase = AnalyzeTokensAndPrevailingCase(
            script,
            sentinelPrefix,
            cancellationToken,
            out _tokensFollowedByProtectedSpan,
            out var hasTemplates,
            out var lastCodeStart);
        HasTemplateSentinels = hasTemplates || printConfig.DocumentHasTemplateSentinels;
        LastCodeTokenStart = lastCodeStart;
        CollectDeclaredVariablesAndTempFunctions(script, cancellationToken);
    }

    public void CopyDeclarationsFrom(BqFormatContext source)
    {
        foreach (var kv in source.DeclaredVariables)
            DeclaredVariables.TryAdd(kv.Key, kv.Value);
        foreach (var fn in source.DeclaredTempFunctions)
            DeclaredTempFunctions.Add(fn);
    }

    public ScopedNameSet? PushRangeVariables(ScopedNameSet? next)
    {
        var prev = VisibleRangeVariables;
        VisibleRangeVariables = next;
        return prev;
    }

    public void RestoreRangeVariables(ScopedNameSet? previous) => VisibleRangeVariables = previous;

    public bool IsVisibleRangeVariable(string name) =>
        VisibleRangeVariables is not null && VisibleRangeVariables.Contains(name);

    /// <summary>
    /// True when <paramref name="tok"/> is the final token of a range slice whose suffix does NOT begin
    /// at a clause or statement boundary (e.g. mid-expression `+ 1`, `, c`, `AS x`, `AND z = 3`, `DESC`).
    /// Structural insertions at such a boundary (trailing commas, anchor parentheses, <c>ASC</c>) must fail closed.
    /// </summary>
    public bool IsAtUnclosedRangeEnd(GoogleSqlToken? tok) =>
        PrintConfig.IsRange
        && !PrintConfig.RangeEndsAtClauseOrStatementBoundary
        && tok is not null
        && tok.Start == LastCodeTokenStart;

    public void Tick()
    {
        if ((++_workCounter & 255) == 0)
            CancellationToken.ThrowIfCancellationRequested();
    }

    /// <summary>Fail-closed execution stack guard so pathological deep AST nesting can never crash the backend process.</summary>
    public static void EnsureStack()
    {
        if (!RuntimeHelpers.TryEnsureSufficientExecutionStack())
            throw new BqStackDepthExceededException();
    }

    public void FlushMetrics() => SqlFormatMetrics.AddWork(_workCounter);

    public bool IsRuleEnabled(string ruleKey) => !DisabledRules.Contains(ruleKey);
    public bool CanCase(string ruleKey) => Classes.Casing && IsRuleEnabled(ruleKey);
    public bool CanNormalize(string ruleKey) => Classes.Normalize && IsRuleEnabled(ruleKey);
    public bool CanRewrite(string ruleKey) =>
        Classes.Rewrite
        && IsRuleEnabled(ruleKey)
        && (!MetadataBackedRewriteRules.Contains(ruleKey) || HasMetadata);

    public bool IsSentinelText(string text) =>
        !string.IsNullOrEmpty(SentinelPrefix) && text.Contains(SentinelPrefix, StringComparison.Ordinal);

    /// <summary>True when <paramref name="text"/> is a <c>-- fmt: skip</c>, <c>-- fmt: off</c>, or template block (<c>{% %}</c>, <c>{# #}</c>, Dataform block) sentinel.</summary>
    public bool IsProtectedSpanSentinel(string text) => IsProtectedSpanSentinelText(text, SentinelPrefix);

    /// <summary>
    /// True when <paramref name="text"/> is a block-comment template/directive sentinel (<c>_JB_</c>, <c>_JC_</c>, <c>_DFB_</c>,
    /// <c>_OFF_</c>, <c>_SKIP_</c>, and a Dataform <c>${...}</c> after a complete expression, <c>_DFE_</c>) that commas and boolean
    /// operators must never cross.
    /// </summary>
    public bool IsTemplateBlockSentinel(string text) =>
        !string.IsNullOrEmpty(SentinelPrefix)
        && text.Contains(SentinelPrefix, StringComparison.Ordinal)
        && (text.Contains("_JB_", StringComparison.Ordinal)
            || text.Contains("_JC_", StringComparison.Ordinal)
            || text.Contains("_DFB_", StringComparison.Ordinal)
            || text.Contains("_DFE_", StringComparison.Ordinal)
            || text.Contains("_OFF_", StringComparison.Ordinal)
            || text.Contains("_SKIP_", StringComparison.Ordinal));

    private static bool IsProtectedSpanSentinelText(string text, string sentinelPrefix) =>
        !string.IsNullOrEmpty(sentinelPrefix)
        && text.Contains(sentinelPrefix, StringComparison.Ordinal)
        && (text.Contains("_SKIP_", StringComparison.Ordinal)
            || text.Contains("_OFF_", StringComparison.Ordinal)
            || text.Contains("_JB_", StringComparison.Ordinal)
            || text.Contains("_JC_", StringComparison.Ordinal)
            || text.Contains("_JE_", StringComparison.Ordinal)
            || text.Contains("_DFB_", StringComparison.Ordinal)
            || text.Contains("_DFE_", StringComparison.Ordinal));

    private static bool IsTemplateSentinelText(string text, string sentinelPrefix) =>
        !string.IsNullOrEmpty(sentinelPrefix)
        && text.Contains(sentinelPrefix, StringComparison.Ordinal)
        && (text.Contains("_JE_", StringComparison.Ordinal)
            || text.Contains("_JB_", StringComparison.Ordinal)
            || text.Contains("_JC_", StringComparison.Ordinal)
            || text.Contains("_DFB_", StringComparison.Ordinal)
            || text.Contains("_DFE_", StringComparison.Ordinal));

    /// <summary>True when <paramref name="tok"/> is immediately followed by a <c>-- fmt: skip</c>/<c>off</c> span (either in its own trailing trivia or the next token's leading trivia).</summary>
    public bool IsImmediatelyFollowedByProtectedSpan(GoogleSqlToken? tok) =>
        tok is not null && _tokensFollowedByProtectedSpan is not null && _tokensFollowedByProtectedSpan.Contains(tok.Start);

    /// <summary>
    /// The statement's last code token when its <c>;</c> prints right after it (no comment before the <c>;</c>, and not
    /// dropped by <c>semicolons: 'finalOptional'</c>): a line comment printed after that token then moves past the
    /// <c>;</c>, where the next pass reads it as the <c>;</c>'s.
    /// </summary>
    public GoogleSqlToken? TokenBeforeStatementSemicolon { get; set; }

    /// <summary>The code token before <see cref="TokenBeforeStatementSemicolon"/>: where a list's last item ends when that is its final comma.</summary>
    public GoogleSqlToken? CodeBeforeStatementSemicolonToken { get; set; }

    /// <summary>Set while a statement lays out when its <c>;</c> takes a line of its own (a list's final comma and its comments).</summary>
    public bool BreakBeforeStatementSemicolon { get; set; }

    /// <summary>
    /// Set on a first run that collects the final commas <c>bqTrailingComma: 'remove'</c> drops with comments of their own
    /// (<see cref="BqLayoutHelpers.RemovesFinalComma"/>); without it such commas stay.
    /// </summary>
    public HashSet<GoogleSqlToken>? CommentedFinalCommas { get; init; }

    public bool SemicolonFollows(GoogleSqlToken? tok) => tok is not null && ReferenceEquals(tok, TokenBeforeStatementSemicolon);

    public bool IsSentinelToken(GoogleSqlToken tok) =>
        tok.Kind == GoogleSqlTokenKind.Word
        && !string.IsNullOrEmpty(SentinelPrefix)
        && tok.Text.StartsWith(SentinelPrefix, StringComparison.Ordinal);

    public readonly record struct CheckpointState(
        int DeclaredEditsCount,
        int ConflictsCount,
        int SkippedSpansCount,
        int AmbiguousColumnsCount,
        int EditedCommentsCount);

    public CheckpointState Checkpoint() => new(
        DeclaredEdits.Count,
        Conflicts.Count,
        SkippedSpans.Count,
        AmbiguousColumns.Count,
        _editedCommentOrder.Count);

    public void Rollback(CheckpointState cp)
    {
        if (DeclaredEdits.Count > cp.DeclaredEditsCount)
            DeclaredEdits.RemoveRange(cp.DeclaredEditsCount, DeclaredEdits.Count - cp.DeclaredEditsCount);

        if (_editedCommentOrder.Count > cp.EditedCommentsCount)
        {
            for (var i = cp.EditedCommentsCount; i < _editedCommentOrder.Count; i++)
                _editedComments.Remove(_editedCommentOrder[i]);
            _editedCommentOrder.RemoveRange(cp.EditedCommentsCount, _editedCommentOrder.Count - cp.EditedCommentsCount);
        }

        if (Conflicts.Count > cp.ConflictsCount)
        {
            for (var i = cp.ConflictsCount; i < Conflicts.Count; i++)
                _reportedConflicts.Remove(Conflicts[i].Rule + "|" + Conflicts[i].Message);
            Conflicts.RemoveRange(cp.ConflictsCount, Conflicts.Count - cp.ConflictsCount);
        }

        if (SkippedSpans.Count > cp.SkippedSpansCount)
            SkippedSpans.RemoveRange(cp.SkippedSpansCount, SkippedSpans.Count - cp.SkippedSpansCount);

        if (AmbiguousColumns.Count > cp.AmbiguousColumnsCount)
        {
            for (var i = cp.AmbiguousColumnsCount; i < AmbiguousColumns.Count; i++)
                _ambiguousSet.Remove(AmbiguousColumns[i]);
            AmbiguousColumns.RemoveRange(cp.AmbiguousColumnsCount, AmbiguousColumns.Count - cp.AmbiguousColumnsCount);
        }
    }

    public void RecordEdit(string changeClass, string rule, string? originalText, string? newText)
    {
        if (string.Equals(originalText, newText, StringComparison.Ordinal)) return;
        DeclaredEdits.Add(new DeclaredTokenEdit(changeClass, rule, originalText, newText));
    }

    /// <summary>
    /// Declares the rewrite of one source comment at most once, however many times a layout emits it: a layout that
    /// builds a token's comments for more than one candidate (a group and its fallback) prints only one of them, and a
    /// second declaration would fail verification on a statement with nothing wrong.
    /// </summary>
    public void RecordCommentEdit(GoogleSqlTrivia comment, string rule, string originalText, string newText)
    {
        if (string.Equals(originalText, newText, StringComparison.Ordinal) || !_editedComments.Add(comment)) return;
        _editedCommentOrder.Add(comment);
        DeclaredEdits.Add(new DeclaredTokenEdit("normalize", rule, originalText, newText));
    }

    public void RecordConflict(string rule, string message)
    {
        var key = rule + "|" + message;
        if (_reportedConflicts.Add(key))
            Conflicts.Add(new FormatSqlConflict(rule, message));
    }

    public void RecordAmbiguousColumn(string columnName)
    {
        var clean = BqTokenRules.UnquoteBacktickSingle(columnName);
        if (_ambiguousSet.Add(clean))
            AmbiguousColumns.Add(clean);
    }

    public string ResolveCommaPos(string contextName)
    {
        var overrideVal = contextName switch
        {
            "select" => Options.CommaPosContexts.Select,
            "inList" => Options.CommaPosContexts.InList,
            "ddl" => Options.CommaPosContexts.Ddl,
            "fnArgs" => Options.CommaPosContexts.FnArgs,
            "values" => Options.CommaPosContexts.Values,
            "set" => Options.CommaPosContexts.Set,
            "procParams" => Options.CommaPosContexts.ProcParams,
            "struct" => Options.CommaPosContexts.Struct,
            "options" => Options.CommaPosContexts.Options,
            "except" => Options.CommaPosContexts.Except,
            _ => "inherit"
        };
        return overrideVal == "inherit" ? Options.CommaPos : overrideVal;
    }

    public string ResolveOpSpacing(string category)
    {
        var overrideVal = category switch
        {
            "comparison" => Options.OpSpacingComparison,
            "arithmetic" => Options.OpSpacingArithmetic,
            "assignment" => Options.OpSpacingAssignment,
            "concat" => Options.OpSpacingConcat,
            _ => "inherit"
        };
        return overrideVal == "inherit" ? Options.OpSpacing : overrideVal;
    }

    public int EffectiveMaxLineWidth => PrintConfig.MaxLineWidth;
    public bool IsRiver => Options.ClauseAlign is "river" or "riverIndent";

    private static string AnalyzeTokensAndPrevailingCase(
        GoogleSqlScript script,
        string sentinelPrefix,
        CancellationToken ct,
        out HashSet<int>? tokensFollowedByProtectedSpan,
        out bool hasTemplateSentinels,
        out int lastCodeTokenStart)
    {
        int upper = 0, lower = 0, cap = 0, count = 0;
        HashSet<int>? followedByProtected = null;
        GoogleSqlToken? prevTok = null;
        var checkSentinels = !string.IsNullOrEmpty(sentinelPrefix);
        var sawTemplate = false;
        var lastStart = -1;

        foreach (var tok in script.DescendantTokens())
        {
            if ((++count & 255) == 0) ct.ThrowIfCancellationRequested();

            if (tok.Kind != GoogleSqlTokenKind.EndOfFile)
                lastStart = tok.Start;

            if (checkSentinels)
            {
                for (var li = 0; li < tok.LeadingTrivia.Count; li++)
                {
                    var trText = tok.LeadingTrivia[li].Text;
                    if (!sawTemplate && IsTemplateSentinelText(trText, sentinelPrefix))
                        sawTemplate = true;
                    if (prevTok is not null && IsProtectedSpanSentinelText(trText, sentinelPrefix))
                    {
                        followedByProtected ??= new HashSet<int>();
                        followedByProtected.Add(prevTok.Start);
                    }
                }
                if (tok.Kind != GoogleSqlTokenKind.EndOfFile)
                {
                    if (!sawTemplate && IsTemplateSentinelText(tok.Text, sentinelPrefix))
                        sawTemplate = true;
                    if (IsProtectedSpanSentinelText(tok.Text, sentinelPrefix))
                    {
                        followedByProtected ??= new HashSet<int>();
                        followedByProtected.Add(tok.Start);
                    }
                    else
                    {
                        for (var ti = 0; ti < tok.TrailingTrivia.Count; ti++)
                        {
                            var trText = tok.TrailingTrivia[ti].Text;
                            if (!sawTemplate && IsTemplateSentinelText(trText, sentinelPrefix))
                                sawTemplate = true;
                            if (IsProtectedSpanSentinelText(trText, sentinelPrefix))
                            {
                                followedByProtected ??= new HashSet<int>();
                                followedByProtected.Add(tok.Start);
                            }
                        }
                    }
                    prevTok = tok;
                }
            }

            if (tok.Kind != GoogleSqlTokenKind.Word || tok.Role != GoogleSqlTokenRole.Keyword) continue;
            if (checkSentinels && tok.Text.StartsWith(sentinelPrefix, StringComparison.Ordinal)) continue;
            var t = tok.Text;
            if (t.Length < 2) continue;

            var allUpper = true;
            var allLower = true;
            var isCap = char.IsUpper(t[0]);
            for (var i = 0; i < t.Length; i++)
            {
                var c = t[i];
                if (!char.IsLetter(c)) continue;
                if (!char.IsUpper(c)) allUpper = false;
                if (!char.IsLower(c)) allLower = false;
                if (i > 0 && !char.IsLower(c)) isCap = false;
            }
            if (allUpper) upper++;
            else if (allLower) lower++;
            else if (isCap) cap++;
        }

        tokensFollowedByProtectedSpan = followedByProtected;
        hasTemplateSentinels = sawTemplate;
        lastCodeTokenStart = lastStart;
        if (lower > upper && lower >= cap) return "lower";
        if (cap > upper && cap > lower) return "capitalize";
        return "upper";
    }

    private void CollectDeclaredVariablesAndTempFunctions(GoogleSqlScript script, CancellationToken ct)
    {
        HashSet<string>? colliding = null;
        var stack = new Stack<GoogleSqlStatementNode>();
        for (var i = script.Statements.Count - 1; i >= 0; i--)
            stack.Push(script.Statements[i]);

        var iter = 0;
        while (stack.Count > 0)
        {
            if ((++iter & 255) == 0) ct.ThrowIfCancellationRequested();
            var stmt = stack.Pop();
            switch (stmt)
            {
                case GoogleSqlDeclareStatement decl:
                    foreach (var v in decl.Variables)
                    {
                        if (v.Identifier.Kind != GoogleSqlTokenKind.Word) continue;
                        var name = v.Identifier.Text;
                        if (DeclaredVariables.TryGetValue(name, out var existing))
                        {
                            if (!string.Equals(existing, name, StringComparison.Ordinal))
                            {
                                colliding ??= new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                                colliding.Add(name);
                            }
                        }
                        else
                        {
                            DeclaredVariables[name] = name;
                        }
                    }
                    break;
                case GoogleSqlBeginEndStatement begin:
                    if (begin.ExceptionClause is not null)
                        for (var i = begin.ExceptionClause.Statements.Count - 1; i >= 0; i--)
                            stack.Push(begin.ExceptionClause.Statements[i]);
                    for (var i = begin.Statements.Count - 1; i >= 0; i--)
                        stack.Push(begin.Statements[i]);
                    break;
                case GoogleSqlIfStatement ifStmt:
                    if (ifStmt.ElseClause is not null)
                        for (var i = ifStmt.ElseClause.Statements.Count - 1; i >= 0; i--)
                            stack.Push(ifStmt.ElseClause.Statements[i]);
                    for (var i = ifStmt.ElseIfClauses.Count - 1; i >= 0; i--)
                        for (var j = ifStmt.ElseIfClauses[i].Statements.Count - 1; j >= 0; j--)
                            stack.Push(ifStmt.ElseIfClauses[i].Statements[j]);
                    for (var i = ifStmt.ThenStatements.Count - 1; i >= 0; i--)
                        stack.Push(ifStmt.ThenStatements[i]);
                    break;
                case GoogleSqlLoopStatement loop:
                    for (var i = loop.Statements.Count - 1; i >= 0; i--) stack.Push(loop.Statements[i]);
                    break;
                case GoogleSqlWhileStatement wh:
                    for (var i = wh.Statements.Count - 1; i >= 0; i--) stack.Push(wh.Statements[i]);
                    break;
                case GoogleSqlForStatement forStmt:
                    for (var i = forStmt.Statements.Count - 1; i >= 0; i--) stack.Push(forStmt.Statements[i]);
                    break;
                case GoogleSqlRepeatStatement rep:
                    for (var i = rep.Statements.Count - 1; i >= 0; i--) stack.Push(rep.Statements[i]);
                    break;
                case GoogleSqlCaseStatement cs:
                    if (cs.ElseClause is not null)
                        for (var i = cs.ElseClause.Statements.Count - 1; i >= 0; i--) stack.Push(cs.ElseClause.Statements[i]);
                    for (var i = cs.WhenClauses.Count - 1; i >= 0; i--)
                        for (var j = cs.WhenClauses[i].Statements.Count - 1; j >= 0; j--)
                            stack.Push(cs.WhenClauses[i].Statements[j]);
                    break;
                case GoogleSqlCreateStatement create:
                    if (create.ObjectKindKeywords.Any(k => k.IsKeyword("FUNCTION"))
                        && create.Name.Segments.Count == 1
                        && create.Name.Segments[0].Tokens.Count == 1
                        && create.Name.Segments[0].Tokens[0].Kind is GoogleSqlTokenKind.Word or GoogleSqlTokenKind.BacktickIdentifier)
                    {
                        DeclaredTempFunctions.Add(BqTokenRules.UnquoteBacktickSingle(create.Name.Segments[0].Tokens[0].Text));
                    }
                    if (create.ProcedureBody is not null)
                        stack.Push(create.ProcedureBody);
                    break;
            }
        }

        if (colliding is not null)
        {
            foreach (var name in colliding)
                DeclaredVariables.Remove(name);
        }
    }
}
