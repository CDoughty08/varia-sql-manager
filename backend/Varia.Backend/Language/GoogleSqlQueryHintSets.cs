using Varia.Backend.BigQuery;

namespace Varia.Backend.Language;

internal sealed partial class GoogleSqlQueryHints
{
    private sealed record Branch(GoogleSqlSelectExpression Query, GoogleSqlSetOperationExpression? Operator);

    private bool MapSelect(GoogleSqlQueryExpression query, QueryHintSpan span, GoogleSqlInsertStatement? insert = null,
        int? parent = null, Definition? definition = null)
    {
        token.ThrowIfCancellationRequested();
        var enclosing = ctes;
        try
        {
            if (query is GoogleSqlWithQueryExpression with)
            {
                if (!Follow && !sets && !inserts && !Projects && !stars || with.WithClause.RecursiveKeyword is not null)
                    return Reject("unsupported");
                // Each WITH has a distinct namespace. Bind a definition before making its name
                // visible, so a nested definition can still read an enclosing object of that name.
                var owner = next;
                if (insert is not null)
                {
                    if (!Targets(insert)) return false;
                }
                else if (!facts.Add(new QueryHintItem(next++, "scope", span, Parent: parent,
                    ReturnsRows: parent is null && definition is null ? true : null))) return false;
                parent = owner;
                ctes = new(enclosing, StringComparer.OrdinalIgnoreCase);
                var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                foreach (var cte in with.WithClause.Ctes)
                {
                    token.ThrowIfCancellationRequested();
                    if (Identifier(cte.Name) is not { } name) return Reject("unsupported");
                    if (!names.Add(Key(name))) return Reject("ambiguous");
                    var entry = new Definition("cte", name, new(cte.Name.Start, cte.Name.End));
                    if (!MapSelect(cte.Query, Span(cte), parent: owner, definition: entry)) return false;
                    ctes[Key(name)] = entry;
                }
                query = with.Body;
            }
            return MapBranches(query, span, insert, parent, definition);
        }
        finally { ctes = enclosing; }
    }

    private bool MapBranches(GoogleSqlQueryExpression query, QueryHintSpan span, GoogleSqlInsertStatement? insert,
        int? parent, Definition? definition)
    {
        // The outer projection may still use a direct, named list even when this body
        // has no bindable inputs. Do not open a partial scope or give it a declaration ID.
        if (request.WantsStars && definition is { Kind: "cte" or "derived" or null } &&
            query is GoogleSqlSelectExpression local && NeedsShapeOnly(local) && Shape(local) is { } columns)
        {
            definition.Unknown = true;
            definition.StarColumns = columns;
            facts.Incomplete("unsupported");
            return true;
        }
        var branches = new List<Branch>();
        if (!Branches(query, branches, definition is not null, insert is not null && inserts)) return Reject("unsupported");
        if (insert is not null && !Projects && !inserts && !Follow && !stars && branches.Count == 1) return true;

        // Never pair a prefix of a mismatched positional set. Named sets can have unmatched
        // columns, but their surviving pairs must each be proven by a unique explicit name.
        var width = branches[0].Query.Items.Count;
        var known = branches.All(b => !b.Query.Items.Any(Star));
        var named = branches.Any(b => b.Operator?.ColumnMatchKeywords.Count > 0);
        var destination = insert is null ? 0 : Width(insert);
        var stable = known && (destination == 0 || destination == width);
        List<(int From, int To)>[]? links = null;
        if (known && named)
        {
            links = NamedRoutes(branches, out var preservesFirst);
            if (links is null)
            {
                // An unnamed column is invalid in a name-based set. Keep local projections for
                // named shapes whose intermediate orders cannot be represented as direct routes.
                if (branches.Any(b => b.Query.Items.Any(i => i is GoogleSqlExpressionSelectItem output &&
                    OutputName(output) is null))) return Reject("unsupported");
                facts.Incomplete("unsupported");
            }
            stable &= preservesFirst;
            if (!stable && destination > 0) facts.Incomplete("unsupported");
        }
        else if (known && (!stable || branches.Any(b => b.Query.Items.Count != width)))
        {
            stable = false;
            facts.Incomplete("unsupported");
        }
        var root = parent;
        if (insert is not null && parent is null)
        {
            root = next;
            if (!Targets(insert)) return false;
        }
        else if (branches.Count > 1 && parent is null)
        {
            root = next;
            if (!facts.Add(new QueryHintItem(next++, "scope", span, ReturnsRows: definition is null ? true : null))) return false;
        }

        if (definition is not null)
        {
            definition.Unknown = !stable;
            // A set's result type is not necessarily the type of its first arm.
            if (types && stable && branches.Count == 1 && definition.Kind is "cte" or "derived") definition.Types = [];
            if (request.WantsStars && stable && branches.Count == 1) definition.StarColumns = Shape(query);
        }
        // Let the renderer stitch only full shapes in the original first-arm order.
        // A nested definition can share a parent with unrelated branches, so it is
        // not a self-contained route. Never treat a named subset as positional.
        string? wildcardMatch = null;
        var demand = StarDemand.None;
        if (!known && definition is null &&
            (destination > 0 && (inserts || Follow) || branches.Count > 1 && (sets || Follow)))
        {
            if (!named) wildcardMatch = "position";
            else if (branches.Skip(1).All(b => b.Operator is
                { MatchMode: null, MatchColumns: null, ColumnMatchKeywords: [var firstKeyword, _] } &&
                (firstKeyword.IsKeyword("BY") || firstKeyword.IsKeyword("STRICT")))) wildcardMatch = "name";
            // An unsupported name order can retain direct local sources without requesting a catalog shape.
            demand = wildcardMatch is null ? StarDemand.LocalOnly : StarDemand.Full;
        }
        var starts = new int[branches.Count];
        var armScopes = wildcardMatch is null ? null : new int[branches.Count];
        for (var index = 0; index < branches.Count; index++)
        {
            token.ThrowIfCancellationRequested();
            var (select, op) = branches[index];
            var declares = index == 0 ? definition : null;
            var site = declares is not null || root is null ? span : Span(select);
            if (armScopes is not null) armScopes[index] = next;
            if (!Project(select, site, root, op, declares, out starts[index], out var detachedStar, demand)) return false;
            // Keep projecting siblings, but a session star without a binding precludes the entire route.
            if (detachedStar) wildcardMatch = null;
        }
        // A later unsupported FROM expression must not leave an apparently valid route prefix.
        if (wildcardMatch is not null && armScopes is not null)
            foreach (var scope in armScopes) facts.WildcardRoute(scope, wildcardMatch);
        if (!sets && !Follow && (insert is null || !inserts)) return true;
        var first = starts[0];
        if (stable && destination > 0 && (inserts || trace) && !Pair("assigns", first - 1, root!.Value, width)) return false;
        for (var index = 1; index < branches.Count; index++)
        {
            token.ThrowIfCancellationRequested();
            var start = starts[index];
            if (links is not null)
            {
                foreach (var (from, to) in links[index])
                {
                    token.ThrowIfCancellationRequested();
                    if (!facts.Add(new QueryHintEdge("branchByName", start + from, first + to, "syntax"))) return false;
                }
            }
            else if (stable && !named && !Pair("branch", start - 1, first - 1, width)) return false;
        }
        return true;
    }

    private List<(int From, int To)>[]? NamedRoutes(List<Branch> branches, out bool preservesFirst)
    {
        preservesFirst = false;
        var links = new List<(int From, int To)>[branches.Count];
        var left = Names(branches[0].Query);
        if (left is null) return null;
        var stable = true;
        for (var i = 1; i < branches.Count; i++)
        {
            token.ThrowIfCancellationRequested();
            if (branches[i].Operator is not { ColumnMatchKeywords.Count: > 0 } op ||
                Names(branches[i].Query) is not { } right) return null;
            var mode = op.MatchMode is [var prefix, ..] ? prefix.Text.ToUpperInvariant() :
                op.ColumnMatchKeywords[0].IsKeyword("CORRESPONDING") ? "INNER" : "STRICT";
            // Chained full/inner joins of output names can create a result whose order or
            // columns differ from every preceding branch. No synthetic slots in this graph.
            if (branches.Count > 2 && (mode != "STRICT" || op.MatchColumns is not null)) return null;
            List<string> selected = [];
            if (op.MatchColumns is { } explicitList)
            {
                var used = new HashSet<string>(StringComparer.Ordinal);
                foreach (var item in explicitList.Columns)
                {
                    token.ThrowIfCancellationRequested();
                    if (Identifier(item.Identifier) is not { } name || !used.Add(Key(name))) return null;
                    var key = Key(name);
                    if (mode switch
                    {
                        "FULL" => !left.ContainsKey(key) && !right.ContainsKey(key),
                        "LEFT" => !left.ContainsKey(key),
                        _ => !left.ContainsKey(key) || !right.ContainsKey(key)
                    }) return null;
                    selected.Add(key);
                }
            }
            else
            {
                if (mode == "STRICT" && (left.Count != right.Count || !left.Keys.All(right.ContainsKey))) return null;
                foreach (var key in left.Keys)
                    if (mode != "INNER" || right.ContainsKey(key)) selected.Add(key);
                if (mode == "FULL") selected.AddRange(right.Keys.Where(key => !left.ContainsKey(key)));
            }
            if (selected.Count == 0) return null;
            stable &= selected.SequenceEqual(left.Keys);
            links[i] = [];
            foreach (var key in selected)
                if (left.TryGetValue(key, out var a) && right.TryGetValue(key, out var b)) links[i].Add((b, a));
        }
        preservesFirst = stable;
        return links;
    }

    private Dictionary<string, int>? Names(GoogleSqlSelectExpression query)
    {
        var names = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (var column in query.Items)
        {
            token.ThrowIfCancellationRequested();
            if (column is not GoogleSqlExpressionSelectItem item || OutputName(item) is not { } name ||
                !names.TryAdd(Key(name), names.Count)) return null;
        }
        return names;
    }

    // Long unparenthesized UNION ALL chains are left-deep, independent of the parser's depth limit.
    private bool Branches(GoogleSqlQueryExpression query, List<Branch> branches, bool local, bool mapsInput)
    {
        // Projection facts survive joins without tracing. A mapping alone still needs an
        // INSERT input, a set arm or one of their local definitions.
        mapsInput |= local && (inserts || sets);
        // A trailing ORDER BY or LIMIT belongs at the end of the entire chain. A grouped
        // arm can also have its own clauses inside the parentheses.
        var pending = new Stack<(GoogleSqlQueryExpression, GoogleSqlSetOperationExpression?, bool)>();
        pending.Push((query, null, true));
        while (pending.TryPop(out var entry))
        {
            token.ThrowIfCancellationRequested();
            var (node, operation, allowTail) = entry;
            switch (node)
            {
                case GoogleSqlSelectExpression select when Flat(select) || SimpleProjection(select) &&
                    (Follow || select.FromClause?.Source is GoogleSqlSubqueryTableExpression ||
                     select.FromClause?.Source is GoogleSqlJoinTableExpression && (mapsInput || Projects) ||
                     request.WantsStars && (local || select.Items.Any(Star))):
                    if (!allowTail && (select.OrderByClause is not null || select.LimitClause is not null)) return false;
                    if (HasInvalidOperand(select)) return false;
                    branches.Add(new(select, operation));
                    break;
                case GoogleSqlParenthesizedQueryExpression parens:
                    if (!allowTail && (parens.OrderByClause is not null || parens.LimitClause is not null)) return false;
                    if (ordinals && parens.OrderByClause is not null) facts.Incomplete("unsupported");
                    pending.Push((parens.Inner, operation, true));
                    break;
                case GoogleSqlSetOperationExpression { ModifierKeyword: { } modifier } set:
                    mapsInput |= sets;
                    if (!allowTail && (set.OrderByClause is not null || set.LimitClause is not null)) return false;
                    if (ordinals && set.OrderByClause is not null) facts.Incomplete("unsupported");
                    if (!modifier.IsKeyword("DISTINCT") && !(set.OperatorKeyword.IsKeyword("UNION") && modifier.IsKeyword("ALL"))) return false;
                    if (set.Left is GoogleSqlSetOperationExpression left &&
                        (!left.OperatorKeyword.IsKeyword(set.OperatorKeyword.Text) || left.ModifierKeyword?.IsKeyword(modifier.Text) != true)) return false;
                    // A second tail on the same ungrouped arm would duplicate or reorder its clauses.
                    pending.Push((set.Right, set, allowTail && set.OrderByClause is null && set.LimitClause is null));
                    pending.Push((set.Left, operation, false));
                    break;
                default:
                    return false;
            }
        }
        return true;
    }
}
