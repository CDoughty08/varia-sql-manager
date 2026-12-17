using Microsoft.SqlServer.TransactSql.ScriptDom;

namespace Varia.Backend.Language;

internal sealed partial class TsqlQueryHints
{
    private readonly HashSet<QueryHintSpan>? references = request.References ? [] : null;
    private readonly Dictionary<int, Inspection> inspections = [];
    private bool traversed;

    private void RememberUse(TSqlFragment reference)
    {
        token.ThrowIfCancellationRequested();
        if (!OverBudget && references is not null && references.Add(Span(reference)) && references.Count > QueryHintBuilder.MaxItems)
            oversized = true;
    }

    private sealed record Inspection(TsqlQueryHintCatalog.Source? Probe, string Kind, string? Alias);

    private void AddInspection(int scope, QueryHintSpan span, string[] path, string? alias, string usage, string expected)
    {
        token.ThrowIfCancellationRequested();
        if (OverBudget) return;
        var id = slots.Count;
        slots.Add((new(id, "source", span, Scope: scope, Name: new(path[^1], "syntax"), Usage: usage), null));
        if (!request.Objects) return;
        var probe = catalog?.Inspect(database, path, request.Families.Contains("objectColumns"), request.Families.Contains("objectIndexes"));
        inspections.Add(id, new(probe, expected, alias));
    }

    private QueryHintItem Inspect(QueryHintItem item, Inspection inspection)
    {
        var value = inspection.Probe?.Object;
        if (value is null || (inspection.Kind == "relation" ? value.Kind is not ("table" or "view") : value.Kind != inspection.Kind))
        {
            facts.Incomplete(inspection.Probe?.Ambiguous == true ? "ambiguous" : "incompleteMetadata");
            return item;
        }
        return item with { Object = value with { Alias = inspection.Alias }, Name = new(value.Path[^1], "index") };
    }

    private void Procedure(ExecuteStatement statement)
    {
        if (statement.ExecuteSpecification is not { ExecuteContext: null, LinkedServer: null, ExecutableEntity:
            ExecutableProcedureReference { ProcedureReference.ProcedureReference: { Number: null, Name: { } name } } } ||
            name.Identifiers.Count is not (2 or 3) || name.Identifiers.Any(id => !Safe(id?.Value)))
        {
            facts.Incomplete("unsupported");
            return;
        }
        var root = slots.Count;
        slots.Add((new(root, "scope", Span(statement)), null));
        AddInspection(root, Span(name), [.. name.Identifiers.Select(part => part.Value)], null, "read", "procedure");
    }

    // ScriptDom can represent column methods as either scalar or table functions.
    // Use only syntax and already-bound local declarations, never new catalog probes.
    private sealed record InspectionSource(int End, string? Qualifier, Func<string, bool>? HasColumn);

    // Arguments alone must not allocate projection slots or bind unrelated expressions.
    // Retain just enough local syntax to veto a column method in an otherwise unbound FROM.
    private readonly Dictionary<string, Func<string, bool>> argumentVariables = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, Func<string, bool>> argumentTemps = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, Func<string, bool>> routineCtes = new(StringComparer.OrdinalIgnoreCase);

    private void ReserveColumns(Dictionary<string, Func<string, bool>> names, Identifier name,
        TableDefinition? table, QueryExpression? query = null, IList<Identifier>? columns = null)
    {
        var key = Key(name.Value);
        if (table?.ColumnDefinitions is { Count: > 0 and <= QueryHintBuilder.MaxItems } fields)
            columns = [.. fields.Select(field => field.ColumnIdentifier)];
        if ((columns is null && query is null) || columns?.Any(column => column is null) == true ||
            !names.TryAdd(key, InspectionNames(columns, query)))
            names[key] = static _ => true;
    }

    // Compile and argument review can both run before inspection, or with inspection
    // disabled. Reuse its lexical scope walk once, lazily, before any scalar UDF lookup.
    private TSqlStatement? routineStatement;
    private readonly HashSet<FunctionCall> routineSites = [];

    private bool MayBeFunction(FunctionCall call)
    {
        if (catalog is null) return false;
        if (routineStatement is { } statement)
        {
            routineStatement = null;
            routineSites.Clear();
            VisitInspections(statement, null);
            token.ThrowIfCancellationRequested();
        }
        return routineSites.Contains(call);
    }

    private void VisitInspections(TSqlStatement statement, int? root)
    {
        // Object inspection also runs when WITH could not be bound (for example
        // WITH XMLNAMESPACES). Retain the same syntax-only collision guard there.
        if (statement is StatementWithCtesAndXmlNamespaces { WithCtesAndXmlNamespaces: { } clause } &&
            (root is null || objects && catalog is not null && ctes.Count < clause.CommonTableExpressions.Count))
            foreach (var cte in clause.CommonTableExpressions)
            {
                token.ThrowIfCancellationRequested();
                ReserveColumns(routineCtes, cte.ExpressionName, null, cte.QueryExpression, cte.Columns);
            }
        statement.Accept(new InspectionVisitor(this, root));
        routineCtes.Clear();
    }

    private List<InspectionSource>? InspectionSources(FromClause from)
    {
        if (from.TableReferences.Count > MaxJoinedSources) return null;
        var sources = new List<InspectionSource>();
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var pending = new Stack<TableReference>(from.TableReferences);
        while (pending.TryPop(out var table))
        {
            token.ThrowIfCancellationRequested();
            if (sources.Count + pending.Count >= MaxJoinedSources) return null;
            switch (table)
            {
                case JoinTableReference join:
                    pending.Push(join.FirstTableReference);
                    pending.Push(join.SecondTableReference);
                    continue;
                case JoinParenthesisTableReference wrapper:
                    pending.Push(wrapper.Join);
                    continue;
            }
            var name = table switch
            {
                TableReferenceWithAlias { Alias: { } alias } => alias.Value,
                NamedTableReference named => named.SchemaObject.BaseIdentifier?.Value,
                VariableTableReference variable => variable.Variable.Name,
                SchemaObjectFunctionTableReference function => function.SchemaObject.BaseIdentifier?.Value,
                GlobalFunctionTableReference function => function.Name?.Value,
                _ => null
            };
            var qualifier = name is not null && Safe(name) ? Key(name) : null;
            if (qualifier is not null && !names.Add(qualifier)) qualifier = null;
            sources.Add(new(Span(table).End, qualifier, InspectionColumns(table)));
        }
        return sources;
    }

    private Func<string, bool>? InspectionColumns(TableReference table)
    {
        // A known local source with an unresolved definition (for example a UNION
        // or a recursive CTE) cannot rule out a column method. Never use an index
        // match alone to choose a schema function in that scope.
        if (table is NamedTableReference { SchemaObject: { BaseIdentifier.Value: { } name } path })
        {
            var key = Key(name);
            if (path.Identifiers.Count == 1)
            {
                if (routineCtes.TryGetValue(key, out var provisional)) return provisional;
                if (ctes.TryGetValue(key, out var cte)) return Local(cte);
            }
            // tempdb..#t can expose the same local column as #t. This only
            // vetoes a method collision, never binds a qualified source.
            if (!name.StartsWith('#')) return null;
            if (temps.TryGetValue(key, out var temp)) return Local(temp);
            return argumentTemps.GetValueOrDefault(key);
        }
        if (table is VariableTableReference variable)
        {
            var key = Key(variable.Variable.Name);
            return argumentVariables.GetValueOrDefault(key) ?? Local(tableVariables.GetValueOrDefault(key));
        }
        if (table is not TableReferenceWithAliasAndColumns local) return null;
        return InspectionNames(local.Columns, (local as QueryDerivedTable)?.QueryExpression);

        static Func<string, bool> Local(Definition? definition) => definition is null
            ? static _ => true : definition.MayHaveColumn ?? definition.Columns.ContainsKey;
    }

    private Func<string, bool> InspectionNames(IList<Identifier>? declared, QueryExpression? expression)
    {
        // An explicit list replaces the SELECT names. A derived table may not have
        // been bound by Sources, for example on the left of an APPLY to a method.
        var columns = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (declared is { Count: > 0 and <= QueryHintBuilder.MaxItems })
        {
            foreach (var column in declared)
            {
                token.ThrowIfCancellationRequested();
                if (Safe(column.Value)) columns.Add(Key(column.Value));
            }
        }
        else if (declared is not { Count: > 0 } && expression is QuerySpecification
            { SelectElements.Count: <= QueryHintBuilder.MaxItems } query)
        {
            foreach (var element in query.SelectElements)
            {
                token.ThrowIfCancellationRequested();
                if (element is SelectStarExpression) return static _ => true;
                if (element is not SelectScalarExpression scalar) continue;
                var name = scalar.ColumnName?.Value ??
                    (scalar.Expression is ColumnReferenceExpression { Collation: null, ColumnType: ColumnType.Regular } column
                        ? column.MultiPartIdentifier?.Identifiers.LastOrDefault()?.Value : null);
                if (name is not null && Safe(name)) columns.Add(Key(name));
            }
        }
        else if (expression is not null || declared is { Count: > 0 }) return static _ => true;
        return columns.Contains;
    }

    // Visit all table syntax, including places the projection binder does not descend
    // into (for example a subquery inside WHERE). Missing sites invalidate counts.
    private sealed class InspectionVisitor(TsqlQueryHints owner, int? root) : TSqlFragmentVisitor
    {
        private readonly Stack<(QueryHintSpan From, Lazy<List<InspectionSource>?> Sources)> scopes = new();

        public override void ExplicitVisit(QuerySpecification node)
        {
            if ((root is not null && !owner.objects) || node.FromClause is not { } from)
            {
                base.ExplicitVisit(node);
                return;
            }
            // The SELECT list precedes FROM. Keep outer aliases visible to correlated calls.
            scopes.Push((Span(from), new(() => owner.InspectionSources(from))));
            try { base.ExplicitVisit(node); }
            finally { scopes.Pop(); }
        }

        public override void Visit(NamedTableReference node)
        {
            if (root is not null) owner.RememberUse(node.SchemaObject);
        }

        public override void Visit(VariableTableReference node)
        {
            if (root is not null) owner.RememberUse(node.Variable);
        }

        public override void Visit(SchemaObjectFunctionTableReference node)
        {
            if (node.Alias is not null && !Safe(node.Alias.Value)) return;
            Routine(node.SchemaObject.Identifiers, Span(node.SchemaObject), node.Alias?.Value);
        }

        public override void Visit(FunctionCall node)
        {
            if ((root is not null && !owner.objects) || owner.OverBudget ||
                node.CallTarget is not MultiPartIdentifierCallTarget { MultiPartIdentifier: { } qualifier } ||
                qualifier.Identifiers.Count is not (1 or 2)) return;
            Routine([.. qualifier.Identifiers, node.FunctionName], new(qualifier.StartOffset, Span(node.FunctionName).End), null, node);
        }

        private void Routine(IList<Identifier> names, QueryHintSpan span, string? alias, FunctionCall? call = null)
        {
            if (root is { } scopeId && (!owner.objects || scopeId >= owner.slots.Count)) return;
            if (root is null && call is null) return;
            if (owner.OverBudget || names.Count is not (2 or 3) ||
                names.Any(id => !Safe(id?.Value))) return;
            var head = Key(names[0].Value);
            foreach (var (from, scope) in scopes)
            {
                if (scope.Value is not { } sources) return;
                foreach (var source in sources)
                {
                    // A call in FROM cannot see its own alias or a later input.
                    if (span.Start >= from.Start && span.Start < from.End && source.End > span.Start) continue;
                    if (names.Count == 3
                        ? source.Qualifier is null || head.Equals(source.Qualifier, StringComparison.OrdinalIgnoreCase)
                        : source.HasColumn?.Invoke(head) == true) return;
                }
            }
            if (root is { } parent) owner.AddInspection(parent, span, [.. names.Select(part => part.Value)], alias, "read", "function");
            else if (call is not null) owner.routineSites.Add(call);
        }
    }
}
