using Microsoft.SqlServer.TransactSql.ScriptDom;

namespace Varia.Backend.Language;

internal sealed partial class TsqlQueryHints
{
    private void Insert(InsertStatement statement)
    {
        var insert = statement.InsertSpecification;
        if (!inserts && !Track && !conversions)
        {
            if (insert.InsertSource is ValuesInsertSource && !types && !nullability) return;
            if (insert.InsertSource is SelectInsertSource source && !Projections &&
                (!sets || source.Select is QuerySpecification) &&
                (!starLabels || source.Select is QuerySpecification query && !HasStar(query))) return;
        }
        implicitList = insert.Columns.Count == 0 && insert.OutputClause is null && insert.OutputIntoClause is null &&
            insert.InsertSource is SelectInsertSource or ValuesInsertSource { IsDefaultValues: false, RowValues.Count: > 0 }
            ? OmittedList(statement) : null;
        // An unproved destination list cannot authorize assignments. The SELECT's own star sources,
        // local projection and set positions are independent of the destination order.
        var omittedSource = insert.Columns.Count == 0 ? insert.InsertSource as SelectInsertSource : null;
        if (omittedSource is not null && (implicitList is not null || Projections || sets || Track || starLabels) &&
            insert.OutputClause is null && insert.OutputIntoClause is null &&
            insert.Target is NamedTableReference or VariableTableReference)
        {
            if (implicitList is null && (inserts || trace || conversions)) facts.Incomplete("unsupported");
            var before = slots.Count;
            MapSelect(omittedSource.Select, Span(statement), insert, statement.WithCtesAndXmlNamespaces);
            // Unsupported branches can return before Targets records a known local write.
            if (slots.Count != before || OverBudget || !Track) return;
        }
        // A VALUES expression can have its own type even when no target order was requested or proved.
        var projectRows = (EvaluateTypes || inspect) && insert.OutputClause is null && insert.OutputIntoClause is null &&
            insert.InsertSource is ValuesInsertSource { IsDefaultValues: false, RowValues.Count: > 0 };
        var missingTargets = Width(insert) == 0 && !projectRows;
        if (Track && (omittedSource is not null || missingTargets))
        {
            // A known local write is useful even without a proven destination list. Never pair by table order.
            var id = slots.Count;
            slots.Add((new(id, "scope", Span(statement)), null));
            WriteUse(insert, id, statement.WithCtesAndXmlNamespaces);
            if (slots.Count == id + 1) slots.RemoveAt(id);
            facts.Incomplete("unsupported");
            return;
        }
        if (insert.OutputClause is not null || insert.OutputIntoClause is not null || missingTargets ||
            insert.Target is not (NamedTableReference or VariableTableReference))
        {
            facts.Incomplete("unsupported");
            return;
        }
        if (insert.InsertSource is SelectInsertSource select)
        {
            MapSelect(select.Select, Span(statement), insert, statement.WithCtesAndXmlNamespaces);
            return;
        }
        if (statement.WithCtesAndXmlNamespaces is not null) { facts.Incomplete("unsupported"); return; }
        if (insert.InsertSource is not ValuesInsertSource { IsDefaultValues: false, RowValues.Count: > 0 } values ||
            values.RowValues.Any(row => row.ColumnValues.Count == 0))
        {
            facts.Incomplete("unsupported");
            return;
        }
        var root = slots.Count;
        if (!Targets(insert, Span(statement))) return;
        if (inspect && !inserts && !trace && !lineage && !EvaluateTypes) return;
        var width = Width(insert);
        var expected = width > 0 ? width : values.RowValues[0].ColumnValues.Count;
        var uniform = values.RowValues.All(row => row.ColumnValues.Count == expected);
        if (!uniform || width == 0 && (inserts || trace || conversions)) facts.Incomplete("unsupported");
        var matches = width > 0 && uniform;
        var starts = new List<int>();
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
            if (matches && (inserts || trace || conversions)) Pair("assigns", scope + 1, root + 1, width);
            starts.Add(scope + 1);
            if (trace)
                for (var j = 0; j < row.ColumnValues.Count && !OverBudget; j++)
                    Trace(row.ColumnValues[j], scope, scope + 1 + j);
        }
        if (matches && conversions) afterValues.Add(() => Results(starts, width, root + 1, rows: true));
    }

    private bool Targets(InsertSpecification insert, QueryHintSpan span, WithCtesAndXmlNamespaces? clause = null)
    {
        if (Width(insert) >= QueryHintBuilder.MaxItems - slots.Count)
        {
            oversized = true;
            return false;
        }
        var variable = (insert.Target as VariableTableReference)?.Variable;
        var table = (insert.Target as NamedTableReference)?.SchemaObject;
        var path = table is null ? new[] { variable!.Name } : table.Identifiers.Select(p => p?.Value ?? "").ToArray();
        if (path.Length is < 1 or > 4 || path.Any(part => !Safe(part)))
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
        // Target slots must precede the WITH scopes. Check shadowing before consulting the
        // physical catalog, even when the CTE's own projected columns cannot be proven.
        var shadowed = table is not null && PossibleCteTarget(table, clause);
        slots.Add((new(root, "scope", span, Destination: Width(insert) > 0 ? path : null), null));
        Func<Value>? Probe(string name) => !shadowed && (inserts || conversions) ? Target(insert, name) : null;
        if (implicitList is { } omitted)
            foreach (var label in omitted.Columns)
            {
                token.ThrowIfCancellationRequested();
                slots.Add((new(slots.Count, "target", omitted.Span, Scope: root, Ordinal: slots.Count - root,
                    Name: new(label, omitted.Evidence), Implicit: true), Probe(label)));
            }
        foreach (var column in insert.Columns)
        {
            token.ThrowIfCancellationRequested();
            var label = column.MultiPartIdentifier.Identifiers[0].Value;
            slots.Add((new(slots.Count, "target", Span(column), Scope: root, Ordinal: slots.Count - root,
                Name: new(label, "syntax")), Probe(label)));
        }
        WriteUse(insert, root, clause);
        return true;
    }

    private void MapSelect(QueryExpression expression, QueryHintSpan span, InsertSpecification? insert = null,
        WithCtesAndXmlNamespaces? clause = null)
    {
        var branches = new List<(QuerySpecification Query, string? Operation)>();
        if (!Branches(expression, null, branches))
        {
            facts.Incomplete("unsupported");
            return;
        }
        var known = !branches.Any(b => HasStar(b.Query));
        if (!Projections && !Track && (insert is null || !inserts) &&
            (!sets || branches.Count == 1) && (!starLabels || known)) return;
        var root = slots.Count;
        if (insert is null) slots.Add((new(root, "scope", span, ReturnsRows: true), null));
        else if (!Targets(insert, span, clause)) return;
        if (!With(clause, root)) return;

        // Prove the entire route before publishing even a matching prefix. The combined type and
        // write conversions stay separate from the original branch expressions.
        var destination = insert is null ? 0 : Width(insert);
        var width = destination > 0 ? destination : branches[0].Query.SelectElements.Count;
        var assignment = destination > 0 && (inserts || trace || conversions);
        // Inspection can visit additional sources without proving assignments, set
        // results or wildcard mappings through those branches.
        var admitted = branches.All(b => MappingInput(b.Query));
        var route = admitted && (assignment || branches.Count > 1 && (sets || trace || lineage || conversions));
        var matches = admitted && known && branches.All(b => b.Query.SelectElements.Count == width);
        if (!admitted || known && !matches) facts.Incomplete("unsupported");
        var starts = new List<int>();
        foreach (var (query, operation) in branches)
        {
            token.ThrowIfCancellationRequested();
            var scope = slots.Count;
            slots.Add((new(scope, "scope", Span(query), Parent: root, SetOperator: operation,
                WildcardMatch: route && !known ? "position" : null), null));
            var first = Project(query, scope, 0, out var inputs);
            if (OverBudget) return;
            if ((route || starLabels || trace || lineage) && first >= 0 && HasStar(query))
                PlanStars(clause, query, first, inputs);
            // A failed local binding leaves no output list for this branch. Never link a partial route.
            if (first < 0) matches = false;
            starts.Add(first);
        }
        if (!matches) return;
        if (assignment) Pair("assigns", starts[0], root + 1, width);
        if (types || sets || conversions) afterValues.Add(() => Results(starts, width, destination > 0 ? root + 1 : null));
        // A combined type or set conversion needs the exact branch links that prove its result slot.
        if (!route && !types) return;
        foreach (var other in starts.Skip(1)) Pair("branch", other, starts[0], width);
    }

    private bool MappingInput(QuerySpecification query) => query.FromClause is null ||
        query.FromClause.TableReferences is [NamedTableReference or QueryDerivedTable or InlineDerivedTable or VariableTableReference] ||
        stars && HasStar(query);

    // ScriptDom's guarded parse bounds both parenthesis depth and SELECT count. Walk in source order
    // so an operator labels the leftmost SELECT on its right, including mixed-precedence sets.
    private bool Branches(QueryExpression expression, string? operation, List<(QuerySpecification, string?)> branches)
    {
        token.ThrowIfCancellationRequested();
        if (expression.ForClause is not null) return false;
        if (expression is QuerySpecification query)
        {
            if (!SimpleProjection(query) || !inspect && !Projections && !MappingInput(query)) return false;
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

    // Nested declarations can precede a list. Each list itself is contiguous.
    private void Pair(string kind, int from, int to, int width)
    {
        for (var i = 0; i < width && !OverBudget; i++)
        {
            token.ThrowIfCancellationRequested();
            edges.Add(new(kind, from + i, to + i, kind == "assigns" && implicitList is { } omitted ? omitted.Evidence : "syntax"));
        }
    }

    private void TraceProjection(QuerySpecification query, int scope, int first, List<Input> inputs)
    {
        foreach (var input in inputs)
        {
            if (OverBudget) return;
            if (input.Opaque) continue;
            input.Source = slots.Count;
            if (objects && input.Table is not null)
                AddInspection(scope, input.Span, input.Path, input.Alias, "read", "relation");
            else slots.Add((new(slots.Count, "source", input.Span, Scope: scope, Name: new(input.Path[^1], "syntax"),
                DefinitionId: input.Local?.Id, Usage: "read"), null));
        }
        if (!trace && !lineage) return;
        for (var i = 0; i < query.SelectElements.Count && !OverBudget; i++)
        {
            token.ThrowIfCancellationRequested();
            var output = first + i;
            if (query.SelectElements[i] is SelectScalarExpression scalar)
                Trace(scalar.Expression, scope, output, inputs);
            else if (query.SelectElements[i] is SelectStarExpression star)
            {
                var source = star.Qualifier is null ? inputs.Count == 1 ? inputs[0] : null
                    : star.Qualifier.Identifiers is [var id] ? inputs.FirstOrDefault(input => input.Qualifier == id.Value) : null;
                if (source is not null) slots[output] = (slots[output].Item with { Source = source.Source }, null);
            }
        }
    }

    private void Trace(ScalarExpression expression, int scope, int output, List<Input>? inputs = null)
    {
        // Consumers treat contributors as exhaustive. Keep an expression only if every operand resolved,
        // including any local definitions on its path. A neighboring output can still be complete.
        int firstItem = slots.Count, firstEdge = edges.Count;
        if (TraceOperands(expression, scope, output, inputs) || OverBudget) return;
        slots.RemoveRange(firstItem, slots.Count - firstItem);
        edges.RemoveRange(firstEdge, edges.Count - firstEdge);
        incompleteOutputs.Add(output);
    }

    private bool TraceOperands(ScalarExpression expression, int scope, int output, List<Input>? inputs)
    {
        var pending = new Stack<ScalarExpression>();
        pending.Push(expression);
        while (!OverBudget && pending.TryPop(out var current))
        {
            token.ThrowIfCancellationRequested();
            if (slots.Count + pending.Count > QueryHintBuilder.MaxItems) { oversized = true; return false; }
            switch (current)
            {
                case BinaryExpression binary:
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
                case CoalesceExpression coalesce:
                    foreach (var argument in coalesce.Expressions.Reverse()) pending.Push(argument);
                    continue;
                case FunctionCall { CallTarget: null, OverClause: null } call when
                    call.FunctionName.Value.ToUpperInvariant() is "ISNULL" or "CONCAT" or "ABS" or "LEN" or "UPPER" or "LOWER":
                    foreach (var argument in call.Parameters.Reverse()) pending.Push(argument);
                    continue;
                case ScalarSubquery { QueryExpression: QuerySpecification
                    { FromClause: null, WhereClause: null, GroupByClause: null, HavingClause: null,
                        TopRowFilter: null, OrderByClause: null, SelectElements: [SelectScalarExpression { Expression:
                        ColumnReferenceExpression { MultiPartIdentifier.Identifiers.Count: 2 } outer }] } inner } when SimpleProjection(inner):
                    // The only correlated form with no possible nearer relation or extra input.
                    pending.Push(outer);
                    continue;
                case VariableReference or Literal when !SourceFree(current):
                    facts.Incomplete("unresolved");
                    return false;
                case Literal or VariableReference or ColumnReferenceExpression { ColumnType: ColumnType.Regular }:
                    break;
                default:
                    facts.Incomplete("unsupported");
                    return false;
            }
            var operand = output;
            if (current != expression)
            {
                operand = slots.Count;
                var name = current switch
                {
                    ColumnReferenceExpression { MultiPartIdentifier.Identifiers: { Count: > 0 } parts } => parts[^1].Value,
                    VariableReference variable => variable.Name,
                    _ => null
                };
                slots.Add((new(operand, "expression", Span(current), Scope: scope,
                    Name: QueryHintRequest.SafeLabel(name, 128) ? new(name, "syntax") : null,
                    SourceFree: SourceFree(current) ? true : null), null));
                edges.Add(new("contributes", operand, output, "syntax"));
            }
            if (current is ColumnReferenceExpression column && !BindField(column, operand, inputs ?? []))
                return false;
        }
        return true;
    }
}
