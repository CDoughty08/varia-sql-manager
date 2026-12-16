using Varia.Backend.BigQuery;

namespace Varia.Backend.Language;

internal sealed partial class GoogleSqlQueryHints
{
    // A conversion-only request needs operand types for the renderer's exact expansion, not a
    // guessed width or a conversion on the star token. Leave unrelated outputs and targets alone.
    private readonly HashSet<int> wildcardTypes = [];

    private QueryHintItem WildcardType(QueryHintItem item)
    {
        if (item.Kind is not ("output" or "target") || item.Scope is not { } scope ||
            !wildcardTypes.Contains(scope) || !values.TryGetValue(item.Id, out var value) || value.Type is null) return item;
        // The renderer consumes scalar target labels as write evidence on deferred routes.
        // A legacy display type cannot certify the declaration, just as in Write.
        if (item.Kind == "target" && value.Target is null && value.Fields is null && value.Element is null)
            return item with { Type = null };
        if (item.Type is not null) return item;
        var type = item.Kind == "target" ? value.Target ?? Display(value) : Display(value);
        return item with { Type = new(type, value.Evidence) };
    }

    // Delay the handoff until every arm and every gap has bound. Otherwise a rejected final
    // branch can leave an apparently complete INSERT or set prefix in the render graph.
    private void WildcardRoute(string match, int? root, int[] starts, List<Branch> branches)
    {
        for (var i = 0; i < starts.Length; i++)
        {
            var count = branches[i].Query.Items.Count;
            if (count == 0) return;
            for (var j = 0; j < count; j++)
            {
                token.ThrowIfCancellationRequested();
                if (slots[starts[i] + j] is { Kind: "star", Source: null, Sources: null }) return;
            }
        }
        foreach (var start in starts)
        {
            var arm = slots[start].Scope!.Value;
            slots[arm] = slots[arm] with { WildcardMatch = match };
            if (Conversions) wildcardTypes.Add(arm);
        }
        if (Conversions && root is { } target) wildcardTypes.Add(target);
    }

    // The catalog interns one complete projection per exact resolved path. Repeated aliases
    // still need separate source IDs so modifiers and lineage refer to the correct occurrence.
    private readonly List<QueryHintProjection> projected = [];

    private bool StarSources(GoogleSqlSelectExpression select, List<Relation> inputs)
    {
        if (select.FromClause is not { } from || select.GroupByClause is not null ||
            inputs.Count is < 1 or > QueryHintBuilder.MaxStarSources) return false;
        if (ctes.Count > QueryHintBuilder.MaxStarSources) return Reject("budget");
        foreach (var input in inputs)
        {
            token.ThrowIfCancellationRequested();
            // Prove all candidates, even for a qualified star: another input may expose
            // a STRUCT column with the same name. Never fall through a local shadow.
            if (input.Definition is { } definition)
            {
                if (definition is not { StarColumns: not null, Written: false } ||
                    definition.Kind == "temp" || input.Path.LastOrDefault() != definition.Name ||
                    definition.Name is null && inputs.Count > 1) return false;
            }
            else
            {
                if (input.Table is not { } table ||
                    catalog.Wildcard(table, request.Families.Contains("starPreview"), Conversions) is not { } shape) return false;
                input.HotStar = shape;
            }
        }

        // A single USING join has a provable input order. The shared expansion helper
        // owns the output order and the contributors of each coalesced key.
        var pending = new Stack<GoogleSqlTableExpression>();
        pending.Push(from.Source);
        while (pending.TryPop(out var node))
        {
            token.ThrowIfCancellationRequested();
            if (node is not GoogleSqlJoinTableExpression join) continue;
            if (join.Condition is GoogleSqlUsingJoinCondition keys)
            {
                if (!ReferenceEquals(node, from.Source) || inputs.Count != 2) return false;
                var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                if (!keys.Columns.All(key => Identifier(key.Identifier) is { } col &&
                    seen.Add(col) && inputs.All(input => HasColumn(input, col)))) return false;
                inputs[0].UsingKeys = seen;
            }
            pending.Push(join.Right);
            pending.Push(join.Left);
        }
        return true;
    }

    private static bool HasColumn(Relation input, string name) =>
        (input.Definition?.StarColumns ?? input.HotStar?.Names)?.Contains(name) == true;

    private static string? Single(GoogleSqlNameNode path) =>
        path.Segments is [{ Tokens: [var token] }] ? Identifier(token) : null;

    // Unsupported bodies can still have explicit names. Array inputs need full binding
    // before we can decide whether only the enclosing projection's names are known.
    private bool NeedsShapeOnly(GoogleSqlSelectExpression select)
    {
        if (!SimpleProjection(select)) return true;
        if (select.FromClause is not { } from ||
            from.Source is GoogleSqlTableReference { ForSystemTime: null, WithOffset: null, TableSample: null }) return false;
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var opaque = false;
        var pending = new Stack<GoogleSqlTableExpression>();
        pending.Push(from.Source);
        var remaining = MaxJoinedSources * 2 - 1;
        while (pending.TryPop(out var node))
        {
            token.ThrowIfCancellationRequested();
            if (--remaining < 0) return false;
            string? name;
            switch (node)
            {
                case GoogleSqlJoinTableExpression join:
                    pending.Push(join.Right);
                    pending.Push(join.Left);
                    continue;
                case GoogleSqlTableReference { ForSystemTime: null, WithOffset: null, TableSample: null } table:
                    if (TableInput(table, out _) is not { } input) return false;
                    name = input.Correlated(names) ? Key(input.Alias ?? input.Path[^1]) : input.KeyName;
                    break;
                case GoogleSqlUnnestTableExpression unnest:
                    name = null;
                    if (unnest.Alias is { } element)
                    {
                        if (Identifier(element.Alias) is not { } value) return false;
                        name = Key(value);
                    }
                    if (unnest.WithOffset is { } position)
                    {
                        var offset = position.Alias is { } label ? Identifier(label.Alias) : "offset";
                        if (offset is null || !names.Add(Key(offset))) return false;
                    }
                    break;
                case GoogleSqlSubqueryTableExpression subquery:
                    name = null;
                    if (subquery.Alias is { } alias)
                    {
                        if (Identifier(alias.Alias) is not { } label) return false;
                        name = Key(label);
                    }
                    // Only inspect the immediate input. An ordinary nested SELECT can
                    // still bind its own expressions, even when one child is opaque.
                    var query = subquery.Query;
                    while (true)
                    {
                        token.ThrowIfCancellationRequested();
                        if (query is GoogleSqlParenthesizedQueryExpression group) query = group.Inner;
                        else if (query is GoogleSqlWithQueryExpression { WithClause.RecursiveKeyword: null } wrapper) query = wrapper.Body;
                        else break;
                    }
                    opaque |= query is GoogleSqlSelectExpression { AsModifier: not null } or
                        GoogleSqlFromQueryExpression or GoogleSqlPipeQueryExpression;
                    break;
                default:
                    return true;
            }
            if (name is not null && !names.Add(name)) return false;
        }
        return opaque;
    }

    private HashSet<string>? Shape(GoogleSqlQueryExpression expression)
    {
        if (expression is not GoogleSqlSelectExpression { AsModifier: null } query ||
            query.Items.Count is < 1 or > QueryHintBuilder.MaxItems) return null;
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var item in query.Items)
        {
            token.ThrowIfCancellationRequested();
            if (item is not GoogleSqlExpressionSelectItem output ||
                InvalidScalarStar(output.Expression) ||
                OutputName(output) is not { } name || !names.Add(name)) return null;
        }
        return names;
    }

    private bool AddStar(GoogleSqlSelectItem item, int scope, QueryHintSpan slot, List<Relation>? inputs,
        List<GoogleSqlReplaceItem> replacements, int afterSources)
    {
        int[]? ids = null, replacementIds = null;
        if (item is GoogleSqlStarSelectItem star && inputs is not null)
        {
            token.ThrowIfCancellationRequested();
            if (star.Qualifier is { } path)
            {
                // Do not mistake a struct field for an alias.
                inputs = Single(path) is { } name && inputs.All(input => !HasColumn(input, name)) &&
                    inputs.FirstOrDefault(input => (input.Alias ?? input.Path.LastOrDefault()) == name) is { } one ? [one] : null;
            }
            if (inputs is not null && ValidModifiers(star, inputs))
            {
                foreach (var input in inputs) input.Selected = true;
                ids = inputs.Select(input => input.Id).ToArray();
                if (Conversions)
                    foreach (var input in inputs)
                        // Shape-only inputs may have no scope, or a retired ID now owned by a sibling.
                        if (input.Definition is { ShapeOnly: false } definition) wildcardTypes.Add(definition.Scope);
                if ((Follow || Conversions) && star.ReplaceClause is { Items.Count: > 0 } replace)
                {
                    replacementIds = new int[replace.Items.Count];
                    for (var i = 0; i < replace.Items.Count; i++)
                    {
                        token.ThrowIfCancellationRequested();
                        replacementIds[i] = afterSources + replacements.Count;
                        replacements.Add(replace.Items[i]);
                    }
                }
            }
        }
        return Add(new QueryHintItem(next++, "star", slot, Scope: scope, Replacements: replacementIds,
            Source: ids is [var single] ? single : null, Sources: ids is { Length: > 1 } ? ids : null));
    }

    private bool Replacements(List<GoogleSqlReplaceItem> replacements, int scope, List<Relation> sources)
    {
        // Replacement names identify destination slots only. Trace the expression on
        // its own merits and never inherit the old column's origin or type.
        var start = next;
        var typed = Conversions && sources.All(input => input.Definition is not null || input.HotStar is not null);
        foreach (var item in replacements)
        {
            token.ThrowIfCancellationRequested();
            // Parentheses affect the display span, but a direct column inside
            // them still qualifies for column-only conversion hints.
            var operand = item.Expression;
            while (operand is GoogleSqlParenthesizedExpression parens) operand = parens.Inner;
            var origin = Resolve(operand, sources);
            var value = typed ? Infer(item.Expression, sources, scope) : Unsupported;
            if (typed && value.Type is null && !value.UntypedNull) facts.Incomplete(value.Reason);
            // A nested field can prove a column conversion without establishing
            // a direct base-column link. Leave the navigation proof independent.
            var form = Form(item.Expression, true);
            if (!Add(new QueryHintItem(next++, "expression", Span(item.Expression), Scope: scope,
                Name: new(Identifier(item.Alias), "syntax"), Type: value.Type is null ? null : new(Display(value), value.Evidence),
                Form: value.Type is not null && value.Column && form == "column" ? "column" : null,
                Origin: origin?.Path, Qualifier: origin?.Input.Alias,
                Relation: origin?.Input.Id, SourceFree: form == "literal" ? true : null))) return false;
        }
        if (!Follow) return true;
        for (var i = 0; i < replacements.Count; i++)
            if (!Trace(replacements[i].Expression, scope, start + i, sources)) return false;
        return true;
    }

    private bool ValidModifiers(GoogleSqlStarSelectItem star, List<Relation> inputs)
    {
        if (star.ExceptClause is null && star.ReplaceClause is null) return true;
        if (star.ReplaceClause?.Items.Count > QueryHintBuilder.MaxItems) return Reject("budget");
        var used = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (star.ExceptClause is { } except)
            foreach (var column in except.Columns)
                if (Identifier(column.Identifier) is not { } name || !used.Add(name) ||
                    !inputs.Any(i => HasColumn(i, name))) return false;
        if (star.ReplaceClause is { } replace)
            foreach (var column in replace.Items)
                if (InvalidScalarStar(column.Expression) || Identifier(column.Alias) is not { } name || !used.Add(name) ||
                    inputs.Count(i => HasColumn(i, name)) != 1 &&
                    !(inputs.Count == 2 && inputs[0].UsingKeys?.Contains(name) == true)) return false;
        return true;
    }
}
