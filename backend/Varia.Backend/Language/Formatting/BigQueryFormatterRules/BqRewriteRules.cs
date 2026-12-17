using System.Text;
using Varia.Backend.BigQuery;

namespace Varia.Backend.Language.Formatting.BigQueryFormatterRules;

/// <summary>
/// Per-SELECT-block scope resolved for Rewrite ([R, meta]) rules:
/// <c>autoGenAliases</c>, <c>qualifyColumns</c>, and <c>identCase</c>.
/// </summary>
internal sealed class BqQueryScope
{
    public sealed record TableSourceInfo(
        GoogleSqlTableExpression Node,
        string? OriginalTableLeaf,
        string? ExistingAlias,
        string? GeneratedAlias,
        bool IsCte,
        HashSet<string>? KnownColumns,
        bool IsUnnest = false)
    {
        public string? EffectiveQualifier
        {
            get
            {
                var raw = ExistingAlias ?? GeneratedAlias ?? OriginalTableLeaf;
                return raw is null ? null : BqTokenRules.QuoteIdentifierIfNeeded(raw);
            }
        }
    }

    public List<TableSourceInfo> Sources { get; } = [];

    /// <summary>Map from <see cref="GoogleSqlTableReference"/> node reference to generated alias (when <c>autoGenAliases</c> adds one).</summary>
    public Dictionary<GoogleSqlTableReference, string> GeneratedAliases { get; } = new(ReferenceEqualityComparer.Instance);

    /// <summary>Map from unaliased table leaf name -> generated alias for rewriting existing <c>TableName.col</c> references.</summary>
    public Dictionary<string, string> TableNameToGeneratedAlias { get; } = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>Set of table aliases / qualifiers in scope (so <c>identCase</c> never re-cases table aliases).</summary>
    public HashSet<string> TableQualifiersInScope { get; } = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>Set of column aliases defined in SELECT (so ORDER BY / GROUP BY references to aliases are recognized).</summary>
    public HashSet<string> SelectAliases { get; } = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>Scalar UNNEST aliases and WITH OFFSET aliases that must never be prefixed with a table qualifier.</summary>
    public HashSet<string> ExemptColumnNames { get; } = new(StringComparer.OrdinalIgnoreCase);

    public bool HasSingleTable => Sources.Count == 1;
    public TableSourceInfo? SingleSource => Sources.Count == 1 ? Sources[0] : null;

    /// <summary>
    /// Attempts to resolve an unqualified column name against the current SELECT scope.
    /// Returns the qualifier to prepend (or null if exempt, already unambiguous/skipped, or ambiguous).
    /// Multi-table ambiguous columns are recorded via <see cref="BqFormatContext.RecordAmbiguousColumn"/>.
    /// </summary>
    public string? ResolveColumnQualifier(BqFormatContext ctx, string rawColName)
    {
        if (!ctx.PrintConfig.IsCompleteStatementRange) return null;
        if (!ctx.CanRewrite("qualifyColumns") || ctx.Options.QualifyColumns != "qualify")
            return null;
        if (Sources.Count == 0) return null;

        var clean = BqTokenRules.UnquoteBacktickSingle(rawColName);
        if (ctx.DeclaredVariables.ContainsKey(clean)) return null;
        if (SelectAliases.Contains(clean)) return null;
        if (ExemptColumnNames.Contains(clean)) return null;
        if (TableQualifiersInScope.Contains(clean)) return null;

        if (Sources.Count == 1)
        {
            if (ctx.Options.QualifySingleTableExempt || Sources[0].IsUnnest) return null;
            if (Sources[0].KnownColumns is not { } knownCols || !knownCols.Contains(clean)) return null;
            return Sources[0].EffectiveQualifier;
        }

        // Multi-table: check if ALL sources have known CTE/subquery column lists and exactly one matches.
        string? matchedQualifier = null;
        var allKnown = true;
        foreach (var src in Sources)
        {
            if (src.KnownColumns is null)
            {
                allKnown = false;
                break;
            }
            if (src.KnownColumns.Contains(clean))
            {
                if (matchedQualifier is not null)
                {
                    // Present in >1 source -> ambiguous!
                    ctx.RecordAmbiguousColumn(clean);
                    return null;
                }
                matchedQualifier = src.EffectiveQualifier;
            }
        }

        if (allKnown && matchedQualifier is not null)
            return matchedQualifier;

        // Multi-table with unknown external schema or unmatched -> strict leaveAndReport
        ctx.RecordAmbiguousColumn(clean);
        return null;
    }
}

/// <summary>
/// Implements BigQuery Rewrite ([R]) rules cleanly:
/// <c>whereAnchor</c> / <c>havingAnchor</c> / <c>qualifyAnchor</c> (with top-level OR safety,
/// <c>whereAnchorScope</c>, conflict detection with <c>boolPos: after</c>, and <c>removeExisting</c> guardrails),
/// <c>autoGenAliases</c> (with reserved-word guard and collision numbering), and <c>qualifyColumns</c>.
/// </summary>
internal static class BqRewriteRules
{
    public sealed record AnchorPlan(
        string? PrependAnchorText,     // e.g. "TRUE" or "1 = 1" or "1=1"
        bool WrapPredicateInParens,    // true when top-level OR + whereAnchorOrPolicy == "parenthesize"
        GoogleSqlExpressionNode EffectivePredicate,
        bool ForceLeadingBool,         // true when anchored (overrides boolPos: after)
        List<GoogleSqlToken> RemovedTokens);

    /// <summary>
    /// Returns true when argument <paramref name="argIndex"/> (0-based) of <paramref name="fn"/> is a
    /// GoogleSQL date-part or keyword argument position (e.g. <c>DATE_TRUNC(ts, MONTH)</c>,
    /// <c>DATE_TRUNC(ts, WEEK(MONDAY))</c>, <c>TIMESTAMP_TRUNC(ts, HOUR)</c>, <c>DATE_DIFF(a, b, DAY)</c>,
    /// <c>LAST_DAY(d, MONTH)</c>, <c>NORMALIZE(s, NFC)</c>) that must NEVER be qualified as a column.
    /// </summary>
    public static bool IsNonColumnFunctionArgument(GoogleSqlFunctionCallExpression fn, int argIndex)
    {
        if (fn.Name.Segments.Count == 0 || argIndex < 0) return false;
        // Only built-in / SAFE.* functions have keyword/date-part argument positions.
        if (fn.Name.Segments.Count > 2) return false;
        if (fn.Name.Segments.Count == 2)
        {
            var ns = BqTokenRules.UnquoteBacktickSingle(fn.Name.Segments[0].Text);
            if (!ns.Equals("SAFE", StringComparison.OrdinalIgnoreCase)) return false;
        }
        var leaf = BqTokenRules.UnquoteBacktickSingle(fn.Name.Segments[^1].Text);
        if (leaf.Equals("DATE_TRUNC", StringComparison.OrdinalIgnoreCase)
            || leaf.Equals("DATETIME_TRUNC", StringComparison.OrdinalIgnoreCase)
            || leaf.Equals("TIME_TRUNC", StringComparison.OrdinalIgnoreCase)
            || leaf.Equals("TIMESTAMP_TRUNC", StringComparison.OrdinalIgnoreCase)
            || leaf.Equals("LAST_DAY", StringComparison.OrdinalIgnoreCase)
            || leaf.Equals("NORMALIZE", StringComparison.OrdinalIgnoreCase)
            || leaf.Equals("NORMALIZE_AND_CASEFOLD", StringComparison.OrdinalIgnoreCase))
        {
            return argIndex == 1;
        }
        if (leaf.Equals("DATE_DIFF", StringComparison.OrdinalIgnoreCase)
            || leaf.Equals("DATETIME_DIFF", StringComparison.OrdinalIgnoreCase)
            || leaf.Equals("TIME_DIFF", StringComparison.OrdinalIgnoreCase)
            || leaf.Equals("TIMESTAMP_DIFF", StringComparison.OrdinalIgnoreCase))
        {
            return argIndex == 2;
        }
        if (leaf.Equals("WEEK", StringComparison.OrdinalIgnoreCase))
        {
            return argIndex == 0;
        }
        return false;
    }

    public static AnchorPlan PlanClauseAnchor(
        BqFormatContext ctx,
        string ruleName,
        string anchorMode,
        GoogleSqlExpressionNode predicate,
        bool isDmlWhere)
    {
        var empty = new AnchorPlan(null, false, predicate, false, []);
        if (!ctx.CanRewrite(ruleName) || anchorMode == "preserve")
            return empty;

        if (isDmlWhere && ruleName == "whereAnchor" && ctx.Options.WhereAnchorScope == "selectOnly")
            return empty;

        if (anchorMode == "removeExisting")
        {
            return TryPlanRemoveExistingAnchor(ctx, ruleName, predicate);
        }

        if (anchorMode is not ("TRUE" or "1=1"))
            return empty;

        // Conflict warning if boolPos is 'after' (SqlFormatService already emits whereAnchor conflict;
        // emit for havingAnchor / qualifyAnchor here too so report is complete).
        if (ctx.Classes.Layout && ctx.Options.BoolPos == "after" && ruleName != "whereAnchor")
        {
            ctx.RecordConflict(ruleName, $"{ruleName} keeps leading AND on anchored clauses even when boolPos is 'after'.");
        }

        // Do not double-anchor if predicate is already bare TRUE / 1=1 OR already anchored with leading AND
        if (IsAnchorExpression(predicate, out _))
            return empty with { ForceLeadingBool = true };

        if (StartsWithAndAnchor(predicate, out var existingKind))
        {
            // Already anchored with matching anchor (or any anchor — keep idempotent without stripping/re-adding).
            _ = existingKind;
            return empty with { ForceLeadingBool = true };
        }

        // Range & protected-span safety (MF3 / M5): never insert an anchor or wrap a partial predicate in parens
        // when the range cuts off mid-predicate or a protected span (`-- fmt: skip` / `{% if %}`) immediately follows.
        var predLast = BqLayoutHelpers.LastToken(predicate);
        if (ctx.IsAtUnclosedRangeEnd(predLast) || BqLayoutHelpers.EndsWithProtectedSpan(ctx, predLast))
            return empty;

        // Top-level OR safety check:
        var isTopLevelOr = predicate is GoogleSqlBinaryExpression { Operators: [var op] } && op.IsKeyword("OR");
        if (isTopLevelOr && ctx.Options.WhereAnchorOrPolicy == "skip")
            return empty;

        var anchorText = anchorMode == "TRUE"
            ? BqTokenRules.FormatInsertedLiteral(ctx, "TRUE")
            : (ctx.Options.AnchorSpacing == "compact" ? "1=1" : "1 = 1");

        var andKw = BqTokenRules.FormatInsertedKeyword(ctx, "AND");
        ctx.RecordEdit("rewrite", ruleName, null, $"{anchorText} {andKw}");
        if (isTopLevelOr)
        {
            ctx.RecordEdit("rewrite", ruleName, null, "(");
            ctx.RecordEdit("rewrite", ruleName, null, ")");
        }

        return new AnchorPlan(
            PrependAnchorText: anchorText,
            WrapPredicateInParens: isTopLevelOr,
            EffectivePredicate: predicate,
            ForceLeadingBool: true,
            RemovedTokens: []);
    }

    private static AnchorPlan TryPlanRemoveExistingAnchor(BqFormatContext ctx, string ruleName, GoogleSqlExpressionNode predicate)
    {
        // NEVER remove bare `WHERE TRUE` / `WHERE 1 = 1`, NEVER remove `OR`, NEVER remove `FALSE` / `1 = 0`.
        // Single-pass O(N) left-spine walk with ctx.Tick() so 5,000+ stacked anchors strip in linear time & memory
        // and emit a single combined declared edit.
        var spine = new List<GoogleSqlBinaryExpression>();
        var cur = predicate;
        while (cur is GoogleSqlBinaryExpression { Operators: [var op] } bin && op.IsKeyword("AND"))
        {
            ctx.Tick();
            spine.Add(bin);
            cur = bin.Left;
        }

        if (spine.Count == 0)
            return new AnchorPlan(null, false, predicate, false, []);

        var allRemoved = new List<GoogleSqlToken>();
        var idx = spine.Count - 1;
        GoogleSqlExpressionNode currentLeft = cur;

        while (idx >= 0 && IsAnchorExpression(currentLeft, out var anchorTokens))
        {
            ctx.Tick();
            var node = spine[idx];
            allRemoved.AddRange(anchorTokens);
            allRemoved.Add(node.Operators[0]);
            currentLeft = node.Right;
            idx--;
        }

        if (allRemoved.Count == 0)
            return new AnchorPlan(null, false, predicate, false, []);

        var rebuilt = currentLeft;
        for (var i = idx; i >= 0; i--)
        {
            ctx.Tick();
            rebuilt = spine[i] with { Left = rebuilt };
        }

        var sb = new StringBuilder(allRemoved.Count * 5);
        for (var i = 0; i < allRemoved.Count; i++)
        {
            if (i > 0) sb.Append(' ');
            sb.Append(allRemoved[i].Text);
        }
        ctx.RecordEdit("rewrite", ruleName, sb.ToString(), null);

        return new AnchorPlan(null, false, rebuilt, false, allRemoved);
    }

    private static bool StartsWithAndAnchor(GoogleSqlExpressionNode expr, out string kind)
    {
        var cur = expr;
        while (cur is GoogleSqlBinaryExpression { Operators: [var op] } bin && op.IsKeyword("AND"))
        {
            if (IsAnchorExpression(bin.Left, out _, out kind))
                return true;
            cur = bin.Left;
        }
        kind = "";
        return false;
    }

    public static bool IsAnchorExpression(GoogleSqlExpressionNode expr, out List<GoogleSqlToken> tokens) =>
        IsAnchorExpression(expr, out tokens, out _);

    private static bool IsAnchorExpression(GoogleSqlExpressionNode expr, out List<GoogleSqlToken> tokens, out string kind)
    {
        // Unwrap simple single-level parens around anchor? No — only unparenthesized TRUE or 1 = 1
        if (expr is GoogleSqlLiteralExpression lit && lit.AdditionalTokens is null
            && lit.Token.Kind == GoogleSqlTokenKind.Word
            && lit.Token.Text.Equals("TRUE", StringComparison.OrdinalIgnoreCase))
        {
            tokens = [lit.Token];
            kind = "TRUE";
            return true;
        }

        if (expr is GoogleSqlBinaryExpression { Operators: [var eqOp] } eq
            && eqOp.Kind == GoogleSqlTokenKind.Equal
            && eq.Left is GoogleSqlLiteralExpression { Token.Kind: GoogleSqlTokenKind.NumberLiteral, Token.Text: "1" } l1
            && eq.Right is GoogleSqlLiteralExpression { Token.Kind: GoogleSqlTokenKind.NumberLiteral, Token.Text: "1" } r1)
        {
            tokens = [l1.Token, eqOp, r1.Token];
            kind = "1=1";
            return true;
        }

        tokens = [];
        kind = "";
        return false;
    }

    /// <summary>Builds a <see cref="BqQueryScope"/> for a SELECT expression, computing generated aliases (if enabled) and resolving CTE column sets.</summary>
    public static BqQueryScope BuildSelectScope(BqFormatContext ctx, GoogleSqlSelectExpression select)
    {
        var scope = new BqQueryScope();

        // Collect SELECT aliases so ORDER BY / GROUP BY references to aliases are not misqualified.
        foreach (var item in select.Items)
        {
            if (item is GoogleSqlExpressionSelectItem { Alias: { } al })
                scope.SelectAliases.Add(BqTokenRules.UnquoteBacktickSingle(al.Alias.Text));
        }

        if (select.FromClause is null) return scope;

        var tableNodes = new List<GoogleSqlTableExpression>();
        CollectTableSources(select.FromClause.Source, tableNodes);

        var usedAliases = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        // First pass: collect existing aliases so generated aliases never collide
        foreach (var node in tableNodes)
        {
            var existing = GetExistingAlias(node);
            if (existing is not null)
            {
                var clean = BqTokenRules.UnquoteBacktickSingle(existing);
                usedAliases.Add(clean);
                scope.TableQualifiersInScope.Add(clean);
            }
            if (node is GoogleSqlTableReference tr)
            {
                var leaf = ExtractTableLeafName(tr.Name);
                if (leaf is not null) scope.TableQualifiersInScope.Add(leaf);
            }
        }

        var autoGenMode = ctx.Classes.Layout && ctx.CanRewrite("autoGenAliases") ? ctx.Options.AutoGenAliases : "preserve";
        HashSet<string>? unsafeToAliasLeaves = null;
        if (autoGenMode is "initials" or "firstLetter")
            unsafeToAliasLeaves = CollectUnsafeAutoGenAliasLeaves(select, tableNodes);

        var leafCounts = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        foreach (var node in tableNodes)
        {
            if (node is GoogleSqlTableReference tr)
            {
                var leaf = ExtractTableLeafName(tr.Name);
                if (leaf is not null)
                    leafCounts[leaf] = leafCounts.TryGetValue(leaf, out var c) ? c + 1 : 1;
            }
        }

        foreach (var node in tableNodes)
        {
            if (node is GoogleSqlTableReference tr)
            {
                var hasSentinel = ContainsSentinel(ctx, tr.Name);
                var leaf = hasSentinel ? null : ExtractTableLeafName(tr.Name);
                var existing = tr.Alias is not null ? BqTokenRules.UnquoteBacktickSingle(tr.Alias.Alias.Text) : null;
                var isCte = !hasSentinel && tr.Name.Segments.Count == 1 && leaf is not null && ctx.ActiveCteColumns.ContainsKey(leaf);
                HashSet<string>? knownCols = hasSentinel
                    ? null
                    : (isCte && leaf is not null
                        ? ctx.ActiveCteColumns[leaf]
                        : ResolveCatalogColumns(ctx.Metadata, tr.Name));

                string? generated = null;
                if (existing is null
                    && autoGenMode is "initials" or "firstLetter"
                    && leaf is not null
                    && !hasSentinel
                    && (unsafeToAliasLeaves is null || !unsafeToAliasLeaves.Contains(leaf)))
                {
                    generated = GenerateSafeAlias(leaf, autoGenMode, usedAliases);
                    usedAliases.Add(generated);
                    scope.GeneratedAliases[tr] = generated;
                    scope.TableQualifiersInScope.Add(generated);
                    // Only remap `TableName.col` -> `alias.col` when the table leaf appears once in FROM
                    if (leafCounts.TryGetValue(leaf, out var cnt) && cnt == 1)
                        scope.TableNameToGeneratedAlias[leaf] = generated;
                }

                var isImplicitUnnest = tr.WithOffset is not null;
                if (tr.WithOffset is { } wo)
                {
                    var offsetName = wo.Alias is not null ? BqTokenRules.UnquoteBacktickSingle(wo.Alias.Alias.Text) : "offset";
                    scope.ExemptColumnNames.Add(offsetName);
                }
                if (isImplicitUnnest && existing is not null)
                    scope.ExemptColumnNames.Add(existing);

                scope.Sources.Add(new BqQueryScope.TableSourceInfo(tr, leaf, existing, generated, isCte, knownCols, IsUnnest: isImplicitUnnest));
            }
            else if (node is GoogleSqlSubqueryTableExpression sub)
            {
                var existing = sub.Alias is not null ? BqTokenRules.UnquoteBacktickSingle(sub.Alias.Alias.Text) : null;
                var knownCols = ExtractQueryOutputColumns(sub.Query);
                scope.Sources.Add(new BqQueryScope.TableSourceInfo(sub, null, existing, null, false, knownCols));
            }
            else if (node is GoogleSqlUnnestTableExpression unnest)
            {
                var existing = unnest.Alias is not null ? BqTokenRules.UnquoteBacktickSingle(unnest.Alias.Alias.Text) : null;
                if (existing is not null)
                    scope.ExemptColumnNames.Add(existing);
                if (unnest.WithOffset is { } wo)
                {
                    var offsetName = wo.Alias is not null ? BqTokenRules.UnquoteBacktickSingle(wo.Alias.Alias.Text) : "offset";
                    scope.ExemptColumnNames.Add(offsetName);
                }
                scope.Sources.Add(new BqQueryScope.TableSourceInfo(unnest, null, existing, null, false, null, IsUnnest: true));
            }
            else if (node is GoogleSqlTableFunctionExpression tvf)
            {
                var existing = tvf.Alias is not null ? BqTokenRules.UnquoteBacktickSingle(tvf.Alias.Alias.Text) : null;
                scope.Sources.Add(new BqQueryScope.TableSourceInfo(tvf, null, existing, null, false, null));
            }
            else if (node is GoogleSqlPivotTableExpression or GoogleSqlUnpivotTableExpression or GoogleSqlMatchRecognizeTableExpression or GoogleSqlGraphTableExpression)
            {
                // The operator's output columns are not tracked, so nothing is ever qualified against it.
                var alias = GetExistingAlias(node);
                var existing = alias is not null ? BqTokenRules.UnquoteBacktickSingle(alias) : null;
                scope.Sources.Add(new BqQueryScope.TableSourceInfo(node, null, existing, null, false, null));
            }
        }

        return scope;
    }

    public static HashSet<string>? ExtractQueryOutputColumns(GoogleSqlQueryExpression query)
    {
        // H8: Iterative unwrapping (no StackOverflowException on 5,000-branch CTE UNION ALL!)
        var cur = query;
        while (true)
        {
            if (cur is GoogleSqlWithQueryExpression withQ) { cur = withQ.Body; continue; }
            if (cur is GoogleSqlParenthesizedQueryExpression parenQ) { cur = parenQ.Inner; continue; }
            if (cur is GoogleSqlSetOperationExpression setQ)
            {
                // A matching list, a mode prefix or plain CORRESPONDING can change the set of names.
                // A discarded name may still refer to a correlated outer column.
                if (setQ.ColumnList is not null || setQ.ModeKeywords is not null ||
                    setQ.ColumnMatchKeywords is [var first] && first.IsKeyword("CORRESPONDING")) return null;
                cur = setQ.Left;
                continue;
            }
            break;
        }
        if (cur is not GoogleSqlSelectExpression sel)
            return null;

        var cols = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var item in sel.Items)
        {
            if (item is GoogleSqlStarSelectItem)
                return null; // Unknown columns due to *
            if (item is GoogleSqlExpressionSelectItem exprItem)
            {
                if (exprItem.Alias is not null)
                {
                    cols.Add(BqTokenRules.UnquoteBacktickSingle(exprItem.Alias.Alias.Text));
                }
                else if (exprItem.Expression is GoogleSqlIdentifierExpression id)
                {
                    cols.Add(BqTokenRules.UnquoteBacktickSingle(id.Identifier.Text));
                }
                else if (exprItem.Expression is GoogleSqlMemberAccessExpression mem)
                {
                    cols.Add(BqTokenRules.UnquoteBacktickSingle(mem.Member.Text));
                }
                else
                {
                    // Anonymous expression without alias -> cannot reliably enumerate all columns
                    return null;
                }
            }
        }
        return cols;
    }

    /// <summary>
    /// Collects table leaf names that MUST NOT receive an auto-generated alias because doing so would
    /// break BigQuery name resolution:
    /// - bare / whole-row table references (e.g. <c>TO_JSON_STRING(orders)</c>),
    /// - FROM-path heads (e.g. <c>FROM ds.orders, orders.items AS e</c> or <c>UNNEST(orders.items)</c>),
    /// - references from any nested scope / correlated subquery (e.g. <c>WHERE EXISTS (... orders.id)</c>).
    /// </summary>
    private static HashSet<string> CollectUnsafeAutoGenAliasLeaves(
        GoogleSqlSelectExpression select,
        List<GoogleSqlTableExpression> tableNodes)
    {
        var unsafeLeaves = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        // 1. FROM-path heads (`FROM ds.orders, orders.items AS e`)
        foreach (var node in tableNodes)
        {
            if (node is GoogleSqlTableReference tr && tr.Name.Segments.Count >= 2)
            {
                var head = BqTokenRules.UnquoteBacktickSingle(tr.Name.Segments[0].Text);
                var dot = head.IndexOf('.');
                if (dot > 0) head = head[..dot];
                if (head.Length > 0) unsafeLeaves.Add(head);
            }
        }

        // 2. Iterative walk of the SELECT subtree to detect bare table refs, UNNEST/FROM-expr refs, and nested-scope refs
        var buf = new List<object>(16);
        var stack = new Stack<(GoogleSqlNode Node, bool InNestedOrFromExpr, bool IsMemberTarget)>();
        buf.Clear();
        select.CollectChildren(buf);
        for (var i = buf.Count - 1; i >= 0; i--)
        {
            if (buf[i] is GoogleSqlNode child)
                stack.Push((child, false, false));
        }

        while (stack.Count > 0)
        {
            var (cur, inNestedOrFromExpr, isMemberTarget) = stack.Pop();

            if (cur is GoogleSqlIdentifierExpression idExpr)
            {
                // Bare ref (`TO_JSON_STRING(orders)`) OR any identifier inside a nested scope / FROM expression (`orders.id` in EXISTS or `UNNEST(orders.items)`)
                if (!isMemberTarget || inNestedOrFromExpr)
                    unsafeLeaves.Add(BqTokenRules.UnquoteBacktickSingle(idExpr.Identifier.Text));
                continue;
            }

            if (cur is GoogleSqlTableReference nestedTr && inNestedOrFromExpr && nestedTr.Name.Segments.Count >= 2)
            {
                var head = BqTokenRules.UnquoteBacktickSingle(nestedTr.Name.Segments[0].Text);
                var dot = head.IndexOf('.');
                if (dot > 0) head = head[..dot];
                if (head.Length > 0) unsafeLeaves.Add(head);
            }

            if (cur is GoogleSqlMemberAccessExpression mem)
            {
                // Mark mem.Target as a member-access target (not bare) unless already in a nested/FROM-expr scope
                stack.Push((mem.Target, inNestedOrFromExpr, true));
                continue;
            }

            var childNested = inNestedOrFromExpr
                || cur is GoogleSqlQueryExpression
                || cur is GoogleSqlUnnestTableExpression
                || cur is GoogleSqlTableFunctionExpression
                || cur is GoogleSqlPivotTableExpression
                || cur is GoogleSqlUnpivotTableExpression
                || cur is GoogleSqlMatchRecognizeTableExpression
                || cur is GoogleSqlGraphTableExpression;

            buf.Clear();
            cur.CollectChildren(buf);
            for (var i = buf.Count - 1; i >= 0; i--)
            {
                if (buf[i] is GoogleSqlNode child)
                    stack.Push((child, childNested, false));
            }
        }

        return unsafeLeaves;
    }

    private static void CollectTableSources(GoogleSqlTableExpression expr, List<GoogleSqlTableExpression> output)
    {
        // Iterative explicit-stack traversal (C4: safe on arbitrarily deep JOIN chains)
        var stack = new Stack<GoogleSqlTableExpression>();
        stack.Push(expr);
        while (stack.Count > 0)
        {
            var cur = stack.Pop();
            switch (cur)
            {
                case GoogleSqlJoinTableExpression join:
                    stack.Push(join.Right);
                    stack.Push(join.Left);
                    break;
                case GoogleSqlParenthesizedTableExpression paren:
                    stack.Push(paren.Inner);
                    break;
                default:
                    output.Add(cur);
                    break;
            }
        }
    }

    private static string? GetExistingAlias(GoogleSqlTableExpression node) => node switch
    {
        GoogleSqlTableReference tr => tr.Alias?.Alias.Text,
        GoogleSqlSubqueryTableExpression sub => sub.Alias?.Alias.Text,
        GoogleSqlUnnestTableExpression un => un.Alias?.Alias.Text,
        GoogleSqlTableFunctionExpression tvf => tvf.Alias?.Alias.Text,
        GoogleSqlParenthesizedTableExpression par => par.Alias?.Alias.Text,
        GoogleSqlPivotTableExpression pivot => pivot.Alias?.Alias.Text,
        GoogleSqlUnpivotTableExpression unpivot => unpivot.Alias?.Alias.Text,
        GoogleSqlMatchRecognizeTableExpression match => match.Alias?.Alias.Text,
        GoogleSqlGraphTableExpression graph => graph.Alias?.Alias.Text,
        _ => null
    };

    public static string? ExtractTableLeafName(GoogleSqlNameNode name)
    {
        if (name.Segments.Count == 0) return null;
        var last = name.Segments[^1].Text;
        var unquoted = BqTokenRules.UnquoteBacktickSingle(last);
        var dot = unquoted.LastIndexOf('.');
        var leaf = dot >= 0 ? unquoted[(dot + 1)..] : unquoted;
        return leaf.Length > 0 ? leaf : null;
    }

    private static HashSet<string>? ResolveCatalogColumns(SqlFormatCatalogMetadata? metadata, GoogleSqlNameNode name)
    {
        if (metadata is null || name.Segments.Count == 0) return null;
        var parts = SplitTableNameParts(name);
        SqlFormatCatalogTable? found = parts.Count switch
        {
            1 => metadata.FindTable(null, parts[0]),
            2 => metadata.FindTable(parts[0], parts[1]),
            3 => metadata.FindTable(string.Concat(parts[0], ".", parts[1]), parts[2])
                ?? (string.Equals(parts[0], metadata.DatabaseName, StringComparison.OrdinalIgnoreCase)
                    ? metadata.FindTable(parts[1], parts[2])
                    : null),
            _ => null
        };
        if (found is not { ColumnsComplete: true, Columns.Count: > 0 }) return null;
        return found.ColumnsIgnoreCase;
    }

    private static List<string> SplitTableNameParts(GoogleSqlNameNode name)
    {
        var parts = new List<string>(3);
        foreach (var seg in name.Segments)
        {
            var raw = BqTokenRules.UnquoteBacktickSingle(seg.Text);
            if (string.IsNullOrEmpty(raw)) continue;

            // Preserve domain-scoped projects like `example.com:my-proj.dataset.table`
            var colonIdx = raw.IndexOf(':');
            if (colonIdx >= 0)
            {
                var dotAfterColon = raw.IndexOf('.', colonIdx + 1);
                if (dotAfterColon < 0)
                {
                    parts.Add(raw);
                    continue;
                }
                parts.Add(raw[..dotAfterColon]);
                raw = raw[(dotAfterColon + 1)..];
            }

            if (raw.Contains('.', StringComparison.Ordinal))
            {
                foreach (var piece in raw.Split('.', StringSplitOptions.RemoveEmptyEntries))
                    parts.Add(piece);
            }
            else if (raw.Length > 0)
            {
                parts.Add(raw);
            }
        }
        return parts;
    }

    private static bool ContainsSentinel(BqFormatContext ctx, GoogleSqlNameNode name)
    {
        foreach (var seg in name.Segments)
            foreach (var tok in seg.Tokens)
                if (ctx.IsSentinelToken(tok)) return true;
        return false;
    }

    /// <summary>
    /// Generates a safe, non-reserved, collision-free table alias:
    /// - <c>initials</c>: splits on <c>_</c> and camelCase/PascalCase boundaries (<c>order_items</c> -> <c>oi</c>, <c>OrderNotes</c> -> <c>on1</c> since <c>on</c> is reserved!).
    /// - <c>firstLetter</c>: true first ASCII letter + numeric suffix on collision or reserved word (<c>Orders</c> -> <c>o</c>, <c>OrderNotes</c> -> <c>o1</c>).
    /// </summary>
    public static string GenerateSafeAlias(string tableName, string mode, HashSet<string> usedAliases)
    {
        string baseAlias;
        if (mode == "firstLetter")
        {
            var first = '\0';
            foreach (var c in tableName)
            {
                if (char.IsAsciiLetter(c)) { first = char.ToLowerInvariant(c); break; }
            }
            baseAlias = first != '\0' ? first.ToString() : "t";
        }
        else
        {
            // initials
            var chars = new List<char>(6);
            var startWord = true;
            for (var i = 0; i < tableName.Length; i++)
            {
                var c = tableName[i];
                if (c is '_' or '-' or ' ' or '.')
                {
                    startWord = true;
                    continue;
                }
                if (!char.IsAsciiLetter(c))
                {
                    startWord = false;
                    continue;
                }
                var isCamelBoundary = !startWord && i > 0 && char.IsUpper(c) && char.IsLower(tableName[i - 1]);
                if (startWord || isCamelBoundary)
                {
                    chars.Add(char.ToLowerInvariant(c));
                    if (chars.Count >= 6) break;
                }
                startWord = false;
            }
            baseAlias = chars.Count > 0 ? new string(chars.ToArray()) : "t";
        }

        if (!GoogleSqlParser.ReservedKeywords.Contains(baseAlias) && !usedAliases.Contains(baseAlias))
            return baseAlias;

        for (var n = 1; ; n++)
        {
            var candidate = baseAlias + n.ToString(System.Globalization.CultureInfo.InvariantCulture);
            if (!GoogleSqlParser.ReservedKeywords.Contains(candidate) && !usedAliases.Contains(candidate))
                return candidate;
        }
    }
}
