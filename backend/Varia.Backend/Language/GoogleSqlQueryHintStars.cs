using Varia.Backend.BigQuery;

namespace Varia.Backend.Language;

internal sealed partial class GoogleSqlQueryHints
{
    private readonly HashSet<QueryHintProjection> projected = new(ReferenceEqualityComparer.Instance);

    private sealed class StarInput(QueryHintSpan span, string? name, HashSet<string> columns, QueryHintProjection? projection = null)
    {
        internal readonly QueryHintSpan Span = span;
        internal readonly string? Name = name;
        internal readonly HashSet<string> Columns = columns;
        internal readonly QueryHintProjection? Projection = projection;
        internal HashSet<string>? UsingKeys;
        internal int Id = -1;
    }

    // Resolve local declarations first. A catalog hit cannot disambiguate a local name or
    // an implicit UNNEST rooted at an earlier range variable.
    private bool StarSources(GoogleSqlQueryExpression query, out GoogleSqlSelectExpression select, out List<StarInput> inputs)
    {
        select = null!;
        inputs = [];
        var ctes = new Dictionary<string, HashSet<string>>(StringComparer.Ordinal);
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (query is GoogleSqlWithQueryExpression withQuery)
        {
            if (withQuery.WithClause.RecursiveKeyword is not null ||
                withQuery.WithClause.Ctes.Count > QueryHintBuilder.MaxStarSources) return false;
            foreach (var cte in withQuery.WithClause.Ctes)
            {
                token.ThrowIfCancellationRequested();
                if (Identifier(cte.Name) is not { } name || !names.Add(name) || Shape(cte.Query) is not { } columns) return false;
                ctes.Add(name, columns);
            }
            query = withQuery.Body;
        }
        if (query is not GoogleSqlSelectExpression { AsModifier: null, FromClause: { } from, GroupByClause: null,
                HavingClause: null, QualifyClause: null, WindowClause: null } body ||
            !body.Items.Any(item => item is GoogleSqlStarSelectItem) || HasInvalidOperand(body)) return false;
        select = body;
        var aliases = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        return Collect(from.Source, inputs, 0);

        bool Collect(GoogleSqlTableExpression source, List<StarInput> list, int depth)
        {
            token.ThrowIfCancellationRequested();
            // Comma and JOIN chains are parsed iteratively. The left spine can be much deeper than
            // the parser's expression nesting limit before the first source has been visited.
            if (depth >= QueryHintBuilder.MaxStarSources || list.Count >= QueryHintBuilder.MaxStarSources) return false;
            switch (source)
            {
                case GoogleSqlJoinTableExpression join:
                    if (!Collect(join.Left, list, depth + 1) || !Collect(join.Right, list, depth + 1)) return false;
                    if (join.Condition is not GoogleSqlUsingJoinCondition keys) return true;
                    // Keep USING to a single proven join. The shared expansion helper owns key ordering.
                    if (!ReferenceEquals(source, from.Source) || list.Count != 2) return false;
                    var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                    if (!keys.Columns.All(key => Identifier(key.Identifier) is { } col &&
                        seen.Add(col) && list.All(input => input.Columns.Contains(col)))) return false;
                    // Bare stars expose the joined key once, before the remaining columns.
                    list[0].UsingKeys = seen;
                    return true;
                case GoogleSqlTableReference { ForSystemTime: null, WithOffset: null, TableSample: null } table
                    when Single(table.Name) is { } name && !name.Contains('.') && ctes.TryGetValue(name, out var columns):
                    var exposed = table.Alias is null ? name : Identifier(table.Alias.Alias);
                    if (exposed is null || !aliases.Add(exposed)) return false;
                    list.Add(new(Span(table.Name), exposed, columns));
                    return true;
                case GoogleSqlTableReference { ForSystemTime: null, WithOffset: null, TableSample: null } persistent:
                    if (Single(persistent.Name) is { } possibleCte && names.Contains(possibleCte) ||
                        TablePath(persistent.Name) is not { } path ||
                        (path.Length == 1 ? names : aliases).Contains(path[0])) return false;
                    // Neither a script-local table nor a DROP tombstone proves a persistent schema.
                    if (TempPath(path) && (path.Length == 2 || temporary.ContainsKey(Key(path[^1])))) return false;
                    var range = persistent.Alias is null ? path[^1] : Identifier(persistent.Alias.Alias);
                    if (range is null || !aliases.Add(range) ||
                        catalog.Wildcard(persistent, request.Families.Contains("starPreview")) is not { } shape) return false;
                    list.Add(new(Span(persistent.Name), range, shape.Names, shape.Projection));
                    return true;
                case GoogleSqlSubqueryTableExpression derived when Shape(derived.Query) is { } fields:
                    var alias = derived.Alias is null ? null : Identifier(derived.Alias.Alias);
                    if (alias is null ? derived.Alias is not null || !ReferenceEquals(source, from.Source) : !aliases.Add(alias)) return false;
                    list.Add(new(Span(derived), alias, fields));
                    return true;
                default: return false;
            }
        }
    }

    private static string? Single(GoogleSqlNameNode path) =>
        path.Segments is [{ Tokens: [var token] }] ? Identifier(token) : null;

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

    private bool PrepareStars(GoogleSqlSelectExpression select, int scope, List<StarInput> inputs,
        Dictionary<GoogleSqlSelectItem, List<StarInput>> links)
    {
        foreach (var item in select.Items)
        {
            token.ThrowIfCancellationRequested();
            if (item is not GoogleSqlStarSelectItem star) continue;
            var linked = inputs;
            if (star.Qualifier is { } path)
            {
                // Do not mistake a struct field for an alias.
                if (Single(path) is not { } name || inputs.Any(input => input.Columns.Contains(name)) ||
                    inputs.FirstOrDefault(input => input.Name == name) is not { } one) continue;
                linked = [one];
            }
            if (!ValidModifiers(star, linked)) continue;
            foreach (var input in linked)
            {
                if (input.Id >= 0) continue;
                var projection = input.Projection;
                if (projection is not null && projected.Add(projection) && !facts.Project(projection)) return false;
                input.Id = next++;
                if (!facts.Add(new QueryHintItem(input.Id, "source", input.Span, Scope: scope,
                    Name: input.Name is null ? null : new(input.Name, "syntax"), Path: projection?.Path,
                    Local: projection is null ? true : null))) return false;
            }
            links.Add(star, linked);
        }
        return true;
    }

    private bool ValidModifiers(GoogleSqlStarSelectItem star, List<StarInput> inputs)
    {
        if (star.ExceptClause is null && star.ReplaceClause is null) return true;
        var used = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (star.ExceptClause is { } except)
            foreach (var column in except.Columns)
                if (Identifier(column.Identifier) is not { } name || !used.Add(name) ||
                    !inputs.Any(i => i.Columns.Contains(name))) return false;
        if (star.ReplaceClause is { } replace)
            foreach (var column in replace.Items)
                if (InvalidScalarStar(column.Expression) || Identifier(column.Alias) is not { } name || !used.Add(name) ||
                    inputs.Count(i => i.Columns.Contains(name)) != 1 &&
                    !(inputs.Count == 2 && inputs[0].UsingKeys?.Contains(name) == true)) return false;
        return true;
    }
}
