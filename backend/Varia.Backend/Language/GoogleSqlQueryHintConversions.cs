using Varia.Backend.BigQuery;

namespace Varia.Backend.Language;

internal sealed partial class GoogleSqlQueryHints
{
    private readonly bool implicitConversions = request.Families.Contains("implicitConversion");
    private readonly bool narrowing = request.Families.Contains("narrowing");
    private bool Conversions => implicitConversions || narrowing;
    private bool Projects => types || nullability || ordinals;
    private bool Evaluate => types || nullability || sets || Conversions;
    private bool BindSources => Evaluate || ordinals || inserts || Track || stars;

    // Projection ids are consecutive within a branch. Wait until widths, routes and all branch types
    // are known before publishing common types and conversions on their exact operand spans.
    private readonly List<QueryHintItem> slots = [];
    private readonly List<QueryHintEdge> links = [];
    private readonly List<QueryHintItem> changes = [];
    private readonly Dictionary<int, Value> values = [];

    private int starReferences, projectedColumns;
    private bool OverBudget => projectedColumns > QueryHintBuilder.MaxItems || slots.Count + changes.Count > QueryHintBuilder.MaxItems ||
        links.Count > QueryHintBuilder.MaxEdges - starReferences;

    private bool Add(QueryHintItem item)
    {
        slots.Add(item);
        starReferences += (item.Sources?.Length ?? (item.Source is null ? 0 : 1)) + (item.Replacements?.Length ?? 0);
        return !OverBudget;
    }

    private bool Add(QueryHintEdge edge)
    {
        links.Add(edge);
        return !OverBudget;
    }

    // Private CTAS and an unresolved array below a named shape both use the same
    // bounded binder. Nothing from their provisional scope can escape publication.
    private readonly record struct GraphStart(int Slot, int Links, int Changes, int References, int Projections, int Columns);

    private GraphStart CaptureGraph() => new(next, links.Count, changes.Count, starReferences, projected.Count, projectedColumns);

    private bool DiscardGraph(GraphStart start)
    {
        if (OverBudget) return false;
        while (next > start.Slot)
        {
            values.Remove(--next);
            wildcardTypes.Remove(next);
            inspectedColumns.Remove(next);
        }
        slots.RemoveRange(start.Slot, slots.Count - start.Slot);
        links.RemoveRange(start.Links, links.Count - start.Links);
        changes.RemoveRange(start.Changes, changes.Count - start.Changes);
        projected.RemoveRange(start.Projections, projected.Count - start.Projections);
        starReferences = start.References;
        projectedColumns = start.Columns;
        return true;
    }

    private void Publish()
    {
        // Never expose a prefix with dangling forward references or partial traces.
        if (OverBudget) { facts.Incomplete("budget"); return; }
        foreach (var projection in projected)
        {
            token.ThrowIfCancellationRequested();
            if (!facts.Project(projection)) return;
        }
        foreach (var item in slots)
        {
            token.ThrowIfCancellationRequested();
            if (!facts.Add(WildcardType(item))) return;
        }
        foreach (var edge in links)
        {
            token.ThrowIfCancellationRequested();
            if (!facts.Add(edge)) return;
        }
        foreach (var item in changes)
        {
            token.ThrowIfCancellationRequested();
            if (!facts.Add(item with { Id = next++ })) return;
        }
        // CompleteReferences checks coverage against published usage spans, including preallocated sources.
        foreach (var scope in inspectedColumns) facts.CompleteColumns(scope);
        if (completedReferences is not null) facts.CompleteReferences(completedReferences);
    }

    private void Results(int[] starts, int width, List<(int From, int To)>[]? routes, int? target, bool unequalNames)
    {
        if (starts.Length == 1)
        {
            if (Conversions && target is { } root)
                for (var index = 0; index < width; index++) Write(starts[0] + index, root + 1 + index);
            return;
        }
        if (sets && !types)
        {
            foreach (var start in starts)
            {
                for (var i = start; i < slots.Count && slots[i].Kind == "output"; i++)
                {
                    token.ThrowIfCancellationRequested();
                    var branch = values[i];
                    if (branch.Type is not null) slots[i] = slots[i] with { Type = new(Display(branch), branch.Evidence) };
                }
            }
        }
        var first = starts[0];
        // Common conversions for nested/mixed chains or name-padding sets require intermediate slots.
        Dictionary<int, int>? mapping = routes is not null && starts.Length == 2 && !unequalNames
            ? routes[1].ToDictionary(pair => pair.To, pair => pair.From) : null;
        for (var i = 0; i < width; i++)
        {
            token.ThrowIfCancellationRequested();
            var id = first + i;
            var left = values[id];
            values[id] = Unsupported;
            var offset = i;
            if (starts.Length != 2 || unequalNames || routes is not null &&
                (mapping is null || !mapping.TryGetValue(i, out offset)))
            {
                if (types || nullability || Conversions) facts.Incomplete("unsupported");
                continue;
            }
            var rightId = starts[1] + offset;
            var right = values[rightId];
            if (Common([left, right]) is not { } type)
            {
                if (Evaluate) facts.Incomplete("unsupported");
                continue;
            }
            var a = ElementOf(left);
            var b = ElementOf(right);
            var element = a ?? b;
            var operation = slots[slots[rightId].Scope!.Value].SetOperator;
            if (element is not null) element = element with { Nullable = SetNullable(operation, a?.Nullable, b?.Nullable) };
            values[id] = new(type, SetNullable(operation, left.Nullable, right.Nullable), Target: new(type), Element: element);
            if (request.WantsSetType) slots[id] = slots[id] with { SetType = new(new(type), "inferred") };
            if (!Conversions) continue;
            Convert(slots[id], left, new(type), "set");
            Convert(slots[rightId], right, new(type), "set");
            if (target is { } destination && left.Type == right.Type) Write(id, destination + i + 1);
        }
    }

    // EXCEPT can remove left rows but never add a right-hand NULL. A NULL surviving
    // INTERSECT must have occurred on both sides.
    private static bool? SetNullable(string? operation, bool? left, bool? right) => operation switch
    {
        "union" => MayBeNull(left, right),
        "except" => left,
        "intersect" => left == false || right == false ? false : left == true && right == true ? true : null,
        _ => null
    };

    private void Write(int id, int destination)
    {
        var source = values[id];
        var target = values[destination];
        if (target.Target is not { } declared || !CanAssign(source, declared.Base))
        {
            facts.Incomplete(target.Type is null ? target.Reason : "unsupported");
            return;
        }
        Convert(slots[id], source, declared, "write");
    }

    private void Convert(QueryHintItem site, Value source, QueryHintType target, string context) =>
        Convert(site.Scope!.Value, site.Span, source.Column && site.Form == "column", source, target, context, false);

    private void Convert(int scope, GoogleSqlExpressionNode site, Value source, string target, string context = "expression",
        bool explicitCast = false)
    {
        if (!Conversions || scope < 0) return;
        Convert(scope, Span(site), source.Column && Form(site, hasFrom: true) == "column", source, new(target), context, explicitCast);
    }

    private void Convert(int scope, QueryHintSpan site, bool column, Value source, QueryHintType target,
        string context, bool explicitCast)
    {
        if (!Conversions || explicitCast && !narrowing || OverBudget ||
            source.Type is not { } from || source.Fields is not null || source.Element is not null ||
            new QueryHintType(from) == target) return;
        // A direct literal is the only expression whose length can be proven without evaluating SQL.
        // Escapes, chunking and raw-string prefixes have separate decoding rules. Never guess a length.
        int? length = null;
        if (source.LiteralKind == "string" && target.Base == from && target.Capacity?.Size is int)
        {
            var text = request.Text.AsSpan(site.Start, site.End - site.Start);
            if (from == "BYTES" && text.Length > 0 && text[0] is 'b' or 'B') text = text[1..];
            if (text.Length >= 2 && text[0] is '\'' or '"' && text[^1] == text[0] &&
                !text[1..^1].ContainsAny('\\', text[0]))
            {
                var content = text[1..^1];
                if (from == "BYTES" && !content.ContainsAnyExceptInRange(' ', '~')) length = content.Length;
                if (from == "STRING")
                {
                    // GoogleSQL measures STRING in Unicode code points, not UTF-16 units.
                    var count = 0;
                    foreach (var rune in content.EnumerateRunes()) count++;
                    length = count;
                }
            }
        }
        var loss = target.Capacity?.Size is int capacity && length > capacity;
        changes.Add(new(0, "conversion", site, Scope: scope, Conversion: new(new(from), target, context, column,
            explicitCast, loss ? true : null, length,
            source.LiteralKind == "integer" && !column ? QueryHintConversion.Fits(request.Text, site, from, target) : null)));
    }
}
