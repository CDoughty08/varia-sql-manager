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

    // Visit all table syntax, including places the projection binder does not descend
    // into (for example a subquery inside WHERE). Missing sites invalidate counts.
    private sealed class InspectionVisitor(TsqlQueryHints owner, int root) : TSqlFragmentVisitor
    {
        public override void Visit(NamedTableReference node) => owner.RememberUse(node.SchemaObject);
        public override void Visit(VariableTableReference node) => owner.RememberUse(node.Variable);

        public override void Visit(SchemaObjectFunctionTableReference node)
        {
            if (node.Alias is not null && !Safe(node.Alias.Value)) return;
            Routine(node.SchemaObject.Identifiers, Span(node.SchemaObject), node.Alias?.Value);
        }

        public override void Visit(FunctionCall node)
        {
            if (node.CallTarget is not MultiPartIdentifierCallTarget { MultiPartIdentifier: { } qualifier } ||
                qualifier.Identifiers.Count is not (1 or 2)) return;
            Routine([.. qualifier.Identifiers, node.FunctionName], new(qualifier.StartOffset, Span(node.FunctionName).End), null);
        }

        private void Routine(IList<Identifier> names, QueryHintSpan span, string? alias)
        {
            if (!owner.objects || root >= owner.slots.Count || names.Count is not (2 or 3) ||
                names.Any(id => !Safe(id?.Value))) return;
            owner.AddInspection(root, span, [.. names.Select(id => id.Value)], alias, "read", "function");
        }
    }
}
