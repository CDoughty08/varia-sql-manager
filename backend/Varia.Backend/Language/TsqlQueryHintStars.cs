using Microsoft.SqlServer.TransactSql.ScriptDom;

namespace Varia.Backend.Language;

internal sealed partial class TsqlQueryHints
{
    private sealed class StarInput(QueryHintSpan span, string name, NamedTableReference? table)
    {
        internal readonly QueryHintSpan Span = span;
        internal readonly string Name = name;
        internal readonly NamedTableReference? Table = table;
        internal TsqlQueryHintCatalog.Star? Expansion;
        internal int? DefinitionId;
        internal int? Id;
    }

    private readonly List<(int Slot, StarInput[] Inputs)> plannedStars = [];
    private readonly HashSet<int> typedStarScopes = [];
    private int starLinks;

    // Assign identities from the parser, never from a lower-cased or dot-joined name. The Quick Fix
    // resolver owns the final visible list, qualifier rendering, quote style and expansion policy.
    private void PlanStars(WithCtesAndXmlNamespaces? clause, QuerySpecification query, int first, List<Input> bound)
    {
        if (query.FromClause is not { } from) return;
        var ctes = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (clause is not null)
        {
            if (clause.XmlNamespaces is not null || clause.CommonTableExpressions.Count > QueryHintBuilder.MaxStarSources) return;
            foreach (var cte in clause.CommonTableExpressions)
            {
                if (!QueryHintRequest.SafeLabel(cte.ExpressionName.Value, 128) || !ctes.Add(cte.ExpressionName.Value) ||
                    !LocalShape(cte.QueryExpression, cte.Columns)) return;
            }
        }

        var sources = new List<StarInput>();
        var aliases = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var table in from.TableReferences)
            if (!Collect(table)) return;
        if (sources.Count == 0) return;
        var preview = request.Families.Contains("starPreview");
        for (var i = 0; i < query.SelectElements.Count; i++)
        {
            token.ThrowIfCancellationRequested();
            if (query.SelectElements[i] is not SelectStarExpression star) continue;
            StarInput[] inputs;
            if (star.Qualifier is null) inputs = [.. sources];
            else if (star.Qualifier.Identifiers is [var id] && sources.FirstOrDefault(s => s.Name == id.Value) is { } one) inputs = [one];
            else continue;
            starLinks += inputs.Length;
            if (OverBudget) return;
            foreach (var input in inputs)
            {
                if (input.Table is not null) input.Expansion ??= catalog?.RequestStar(database, input.Table, preview, conversions);
                else if (conversions && bound.FirstOrDefault(b => b.Qualifier == input.Name)?.Local is { } local)
                {
                    // The same FROM was bound by Sources, which rejects ambiguous aliases. Reuse
                    // its definition ID. Tracing and inspection already emit a read at this site.
                    typedStarScopes.Add(local.Id);
                    if (!Track) input.DefinitionId = local.Id;
                }
            }
            plannedStars.Add((first + i, inputs));
        }

        bool Collect(TableReference reference, int depth = 0)
        {
            token.ThrowIfCancellationRequested();
            if (depth >= QueryHintBuilder.MaxStarSources || sources.Count >= QueryHintBuilder.MaxStarSources) return false;
            switch (reference)
            {
                case JoinTableReference join when join is QualifiedJoin or UnqualifiedJoin { UnqualifiedJoinType: UnqualifiedJoinType.CrossJoin }
                    or UnqualifiedJoin { SecondTableReference: InlineDerivedTable }:
                    return Collect(join.FirstTableReference, depth + 1) && Collect(join.SecondTableReference, depth + 1);
                case JoinParenthesisTableReference parens:
                    return Collect(parens.Join, depth + 1);
                case QueryDerivedTable { Alias: { } alias } derived when LocalShape(derived.QueryExpression, derived.Columns):
                    return Add(Span(derived), alias.Value, null);
                case InlineDerivedTable { Alias: { } alias } inline when InlineShape(inline):
                    return Add(Span(inline), alias.Value, null);
                case NamedTableReference named:
                    var path = named.SchemaObject;
                    var name = path.BaseIdentifier.Value;
                    if (path.Identifiers.Count == 1 && ctes.Count > 0)
                    {
                        // A differently cased name might shadow a persistent object depending on collation.
                        if (!ctes.TryGetValue(name, out var spelling) || spelling != name) return false;
                        return Add(Span(path), named.Alias?.Value ?? name, null);
                    }
                    return Add(Span(path), named.Alias?.Value ?? name, named);
                default: return false;
            }
        }

        bool Add(QueryHintSpan span, string name, NamedTableReference? table)
        {
            if (!QueryHintRequest.SafeLabel(name, 128) || !aliases.Add(name)) return false;
            sources.Add(new(span, name, table));
            return true;
        }
    }

    private bool LocalShape(QueryExpression body, IList<Identifier> columns)
    {
        if (body is not QuerySpecification { ForClause: null } query ||
            query.SelectElements.Count is < 1 or > QueryHintBuilder.MaxItems ||
            columns.Count > 0 && columns.Count != query.SelectElements.Count) return false;
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < query.SelectElements.Count; i++)
        {
            token.ThrowIfCancellationRequested();
            if (query.SelectElements[i] is not SelectScalarExpression scalar) return false;
            var name = columns.Count > 0 ? columns[i].Value : scalar.ColumnName?.Value ??
                (scalar.Expression is ColumnReferenceExpression { Collation: null } column
                    ? column.MultiPartIdentifier?.Identifiers.LastOrDefault()?.Value : null);
            if (name is null || !QueryHintRequest.SafeLabel(name, 128) || !names.Add(name)) return false;
        }
        return true;
    }

    // Resolution is batched with direct column probes, so emit links only after every required
    // source proved a complete shape. The symbolic star still stops ordinal inference.
    private bool LinkStars()
    {
        if (plannedStars.Count == 0) return true;
        var projections = new HashSet<QueryHintProjection>();
        foreach (var (slot, inputs) in plannedStars)
        {
            token.ThrowIfCancellationRequested();
            if (inputs.Any(input => input.Table is not null && input.Expansion?.Projection is null)) continue;
            var star = slots[slot].Item;
            var ids = new int[inputs.Length];
            for (var i = 0; i < inputs.Length; i++)
            {
                var input = inputs[i];
                if (input.Id is null)
                {
                    if (slots.Count >= QueryHintBuilder.MaxItems) return false;
                    input.Id = slots.Count;
                    var shape = input.Expansion?.Projection;
                    if (shape is not null) projections.Add(shape);
                    slots.Add((new(slots.Count, "source", input.Span, Scope: star.Scope, Name: new(input.Name, "syntax"),
                        Path: shape?.Path, Local: shape is null ? true : null,
                        DefinitionId: input.DefinitionId, Usage: input.DefinitionId is null ? null : "read"), null));
                }
                ids[i] = input.Id.Value;
            }
            slots[slot] = (ids.Length == 1 ? star with { Source = ids[0] } : star with { Sources = ids }, null);
        }
        return projections.All(facts.Project);
    }
}
