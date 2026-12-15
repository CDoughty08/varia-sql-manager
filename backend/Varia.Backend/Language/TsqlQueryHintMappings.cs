using Microsoft.SqlServer.TransactSql.ScriptDom;

namespace Varia.Backend.Language;

internal sealed partial class TsqlQueryHints
{
    private void Insert(InsertStatement statement)
    {
        var insert = statement.InsertSpecification;
        if (insert.InsertSource is ValuesInsertSource && !types && !nullability && !inserts && !trace) return;
        if (insert.InsertSource is SelectInsertSource { Select: QuerySpecification } && !Projections && !inserts && !trace) return;
        if (statement.WithCtesAndXmlNamespaces is not null || insert.OutputClause is not null ||
            insert.OutputIntoClause is not null || insert.Columns.Count == 0 || insert.Target is not NamedTableReference)
        {
            facts.Incomplete("unsupported");
            return;
        }
        if (insert.InsertSource is SelectInsertSource select)
        {
            MapSelect(select.Select, Span(statement), insert);
            return;
        }
        if (insert.InsertSource is not ValuesInsertSource { IsDefaultValues: false, RowValues.Count: > 0 } values)
        {
            facts.Incomplete("unsupported");
            return;
        }
        var root = slots.Count;
        if (!Targets(insert, Span(statement))) return;
        var width = insert.Columns.Count;
        var matches = values.RowValues.All(row => row.ColumnValues.Count == width);
        if (!matches) facts.Incomplete("unsupported");
        for (var i = 0; i < values.RowValues.Count && !OverBudget; i++)
        {
            token.ThrowIfCancellationRequested();
            var row = values.RowValues[i];
            var scope = slots.Count;
            slots.Add((new(scope, "scope", Span(row), Parent: root, ValuesRow: i + 1), null));
            for (var j = 0; j < row.ColumnValues.Count && !OverBudget; j++)
            {
                token.ThrowIfCancellationRequested();
                Output(row.ColumnValues[j], scope, j + 1);
            }
            if (matches && (inserts || trace)) Pair("assigns", scope, root, width);
            if (trace)
                for (var j = 0; j < row.ColumnValues.Count && !OverBudget; j++)
                    Trace(row.ColumnValues[j], scope, scope + 1 + j);
        }
    }

    private bool Targets(InsertSpecification insert, QueryHintSpan span)
    {
        if (insert.Columns.Count >= QueryHintBuilder.MaxItems - slots.Count)
        {
            oversized = true;
            return false;
        }
        var path = ((NamedTableReference)insert.Target).SchemaObject.Identifiers;
        if (path.Count is < 1 or > 4 || path.Any(p => !QueryHintRequest.SafeLabel(p?.Value, 128)))
        {
            facts.Incomplete("unsupported");
            return false;
        }
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var column in insert.Columns)
        {
            token.ThrowIfCancellationRequested();
            if (column.ColumnType != ColumnType.Regular || column.MultiPartIdentifier?.Identifiers is not [var id] ||
                !QueryHintRequest.SafeLabel(id.Value, 128))
            {
                facts.Incomplete("unsupported");
                return false;
            }
            if (!names.Add(id.Value.TrimEnd(' ')))
            {
                facts.Incomplete("ambiguous");
                return false;
            }
        }

        var root = slots.Count;
        slots.Add((new(root, "scope", span, Destination: [.. path.Select(p => p.Value)]), null));
        foreach (var column in insert.Columns)
        {
            token.ThrowIfCancellationRequested();
            var label = column.MultiPartIdentifier.Identifiers[0].Value;
            slots.Add((new(slots.Count, "target", Span(column), Scope: root, Ordinal: slots.Count - root,
                Name: new(label, "syntax")), null));
        }
        return true;
    }

    private void MapSelect(QueryExpression expression, QueryHintSpan span, InsertSpecification? insert = null)
    {
        var branches = new List<(QuerySpecification Query, string? Operation)>();
        if (!Branches(expression, null, branches))
        {
            facts.Incomplete("unsupported");
            return;
        }
        if (!Projections && !trace && (insert is null || !inserts) && branches.Count == 1) return;
        var root = slots.Count;
        if (insert is null) slots.Add((new(root, "scope", span, ReturnsRows: true), null));
        else if (!Targets(insert, span)) return;

        // Prove the entire route before publishing even a matching prefix. Each nested output keeps
        // its own input facets. A set result or write conversion would require separate evidence.
        var width = insert?.Columns.Count ?? branches[0].Query.SelectElements.Count;
        var known = !branches.Any(b => b.Query.SelectElements.Any(element => element is SelectStarExpression));
        var matches = known && branches.All(b => b.Query.SelectElements.Count == width);
        if (known && !matches) facts.Incomplete("unsupported");
        var route = matches && (sets || trace || insert is not null && inserts);
        var first = slots.Count;
        foreach (var (query, operation) in branches)
        {
            token.ThrowIfCancellationRequested();
            var scope = slots.Count;
            Projection(query, Span(query), root, operation);
            if (OverBudget) return;
            if (!route) continue;
            if (scope != first) Pair("branch", scope, first, width);
            else if (insert is not null && (inserts || trace)) Pair("assigns", scope, root, width);
        }
    }

    // ScriptDom's guarded parse bounds both parenthesis depth and SELECT count. Walk in source order
    // so an operator labels the leftmost SELECT on its right, including mixed-precedence sets.
    private bool Branches(QueryExpression expression, string? operation, List<(QuerySpecification, string?)> branches)
    {
        token.ThrowIfCancellationRequested();
        if (expression.ForClause is not null) return false;
        if (expression is QuerySpecification query)
        {
            if (!Flat(query)) return false;
            branches.Add((query, operation));
            return true;
        }
        // A set-wide ORDER BY belongs to the result, not the last SELECT's projection.
        if (ordinals && expression.OrderByClause is not null) facts.Incomplete("unsupported");
        if (expression is QueryParenthesisExpression parens) return Branches(parens.QueryExpression, operation, branches);
        if (expression is not BinaryQueryExpression binary) return false;
        var next = binary.BinaryQueryExpressionType switch
        {
            BinaryQueryExpressionType.Union => "union",
            BinaryQueryExpressionType.Intersect when !binary.All => "intersect",
            BinaryQueryExpressionType.Except when !binary.All => "except",
            _ => null
        };
        return next is not null && Branches(binary.FirstQueryExpression, operation, branches) &&
            Branches(binary.SecondQueryExpression, next, branches);
    }

    // Scope ids immediately precede their ordered list. Trace operands and ordinal sites follow it.
    private void Pair(string kind, int from, int to, int width)
    {
        for (var i = 1; i <= width && !OverBudget; i++)
        {
            token.ThrowIfCancellationRequested();
            edges.Add(new(kind, from + i, to + i, "syntax"));
        }
    }

    private void TraceProjection(QuerySpecification query, int scope, NamedTableReference? source)
    {
        int? sourceId = null;
        string? qualifier = null;
        if (source is not null && QueryHintRequest.SafeLabel(source.SchemaObject.BaseIdentifier.Value, 128))
        {
            var name = source.SchemaObject.BaseIdentifier.Value;
            qualifier = source.Alias?.Value ?? name;
            sourceId = slots.Count;
            slots.Add((new(slots.Count, "source", Span(source.SchemaObject), Scope: scope, Name: new(name, "syntax")), null));
        }
        for (var i = 0; i < query.SelectElements.Count && !OverBudget; i++)
        {
            token.ThrowIfCancellationRequested();
            var output = scope + 1 + i;
            if (query.SelectElements[i] is SelectScalarExpression scalar)
                Trace(scalar.Expression, scope, output, sourceId, qualifier);
            else if (sourceId is not null && query.SelectElements[i] is SelectStarExpression star &&
                (star.Qualifier is null || star.Qualifier.Identifiers is [var id] && id.Value == qualifier))
                slots[output] = (slots[output].Item with { Source = sourceId }, null);
        }
    }

    // Follow only local operands. Never descend into a subquery or mistake a type argument for data.
    private void Trace(ScalarExpression expression, int scope, int output, int? source = null, string? qualifier = null)
    {
        // Validate all leaves before publishing a trace. An unsupported subtree invalidates only this expression.
        var leaves = new List<ScalarExpression>();
        var pending = new Stack<ScalarExpression>();
        pending.Push(expression);
        while (!OverBudget && pending.TryPop(out var current))
        {
            token.ThrowIfCancellationRequested();
            switch (current)
            {
                case BinaryExpression binary:
                    if (leaves.Count + pending.Count + 2 > QueryHintBuilder.MaxItems)
                    {
                        oversized = true;
                        return;
                    }
                    pending.Push(binary.SecondExpression);
                    pending.Push(binary.FirstExpression);
                    continue;
                case CastCall cast:
                    pending.Push(cast.Parameter);
                    continue;
                case ParenthesisExpression parens:
                    pending.Push(parens.Expression);
                    continue;
                case UnaryExpression unary:
                    pending.Push(unary.Expression);
                    continue;
                case Literal or VariableReference or ColumnReferenceExpression { ColumnType: ColumnType.Regular }:
                    break;
                default:
                    facts.Incomplete("unsupported");
                    return;
            }
            if (source is not null && current is ColumnReferenceExpression column)
            {
                var parts = column.MultiPartIdentifier?.Identifiers;
                if (!(parts is [_] || parts is [var prefix, _] && prefix.Value == qualifier))
                {
                    facts.Incomplete("unresolved");
                    return;
                }
            }
            leaves.Add(current);
        }
        foreach (var leaf in leaves)
        {
            token.ThrowIfCancellationRequested();
            if (OverBudget) return;
            var operand = output;
            if (leaf != expression)
            {
                operand = slots.Count;
                var name = leaf switch
                {
                    ColumnReferenceExpression { MultiPartIdentifier.Identifiers: { Count: > 0 } parts } => parts[^1].Value,
                    VariableReference variable => variable.Name,
                    _ => null
                };
                slots.Add((new(operand, "expression", Span(leaf), Scope: scope,
                    Name: QueryHintRequest.SafeLabel(name, 128) ? new(name, "syntax") : null), null));
                edges.Add(new("contributes", operand, output, "syntax"));
            }
            if (source is { } id && leaf is ColumnReferenceExpression)
                edges.Add(new("contributes", id, operand, "syntax"));
        }
    }
}
