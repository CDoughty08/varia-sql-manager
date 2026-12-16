using Varia.Backend.BigQuery;

namespace Varia.Backend.Language;

internal sealed partial class GoogleSqlQueryHints
{
    private static GoogleSqlIdentifierExpression? PathRoot(GoogleSqlExpressionNode node)
    {
        while (node is GoogleSqlMemberAccessExpression member) node = member.Target;
        return node as GoogleSqlIdentifierExpression;
    }

    private Value PathValue(GoogleSqlExpressionNode expression, List<Relation> sources, int scope, int depth)
    {
        List<string> names = [];
        while (expression is GoogleSqlMemberAccessExpression member)
        {
            if (names.Count >= 24) return TooDeep;
            if (Identifier(member.Member) is not { } name) return Unsupported;
            names.Add(name);
            expression = member.Target;
        }
        if (expression is GoogleSqlIdentifierExpression id)
        {
            if (id.Identifier.IsKeyword("DEFAULT") || Identifier(id.Identifier) is not { } name) return Unsupported;
            names.Add(name);
            names.Reverse();
            return Reference(names, sources) with { Column = sources.Count > 0 };
        }
        var value = Infer(expression, sources, scope, depth + 1);
        for (var i = names.Count - 1; i >= 0; i--) value = Member(value, names[i]);
        return value;
    }

    // A later write preserves the shape of a temporary table, not the nullability of individual
    // values in its initializer. Carry this state down the selected path without copying a whole tree.
    private static Value Child(Value owner, Value child) => child with
    {
        Evidence = owner.Evidence == "inferred" ? "inferred" : child.Evidence,
        TypeOnly = owner.TypeOnly || child.TypeOnly,
        Nullable = owner.TypeOnly ? null : child.Nullable,
        Computation = null, LiteralKind = null, UntypedNull = false, Extended = false
    };

    private static Value? ElementOf(Value array) => array.Element is { } element ? Child(array, element) : null;

    private static Value Member(Value owner, string name)
    {
        if (owner.Type is null) return owner with { Nullable = null, UntypedNull = false };
        if (owner.Fields is null || !owner.Fields.TryGetValue(Key(name), out var child)) return Unresolved;
        child = Child(owner, child);
        return child with
        {
            Nullable = MayBeNull(owner.Nullable, child.Nullable),
            Extended = owner.Extended && child.Nullable == false,
            InferredNullable = child.InferredNullable || owner.InferredNullable && child.Nullable != true
        };
    }

    private Value Reference(IReadOnlyList<string> path, List<Relation> sources)
    {
        var root = path[0];
        var key = Key(root);
        var at = 1;
        var value = Unresolved;
        if (sources.Count == 0) value = locals.GetValueOrDefault(key, Unresolved);
        else
        {
            // A case variant can also name a range variable or its offset.
            // Never fall back to a field just because the exact alias lookup missed.
            if (!root.All(char.IsAscii) && sources.Exists(r =>
                r.KeyName != key && StringComparer.OrdinalIgnoreCase.Equals(r.KeyName, key) ||
                r.Offset != key && StringComparer.OrdinalIgnoreCase.Equals(r.Offset, key))) return Ambiguous;
            var relation = sources.FirstOrDefault(r => r.KeyName == key);
            var offset = sources.FirstOrDefault(r => r.Offset == key);
            if (offset is not null || relation?.Element is not null)
            {
                var slot = offset ?? relation!;
                // A qualifier distinguishes a scalar field from its value table, but
                // a STRUCT or JSON field can also be the first part of that path.
                if (offset is not null && slot.Element?.Type is null ||
                    slot.Element?.Fields is { } fields && (catalog.CaseVariant(fields, root) ||
                        fields.TryGetValue(key, out var shadow) &&
                        (offset is not null || path.Count == 1 || shadow.Type is null or "STRUCT" or "JSON")) ||
                    sources.Exists(r => r != slot && !Excludes(r, root))) return Ambiguous;
                value = From(slot, offset is not null ? new("INT64", false) : slot.Element!);
            }
            else if (relation is not null)
            {
                if (path.Count == 1 || AliasCollision(sources, root)) return Ambiguous;
                value = Column(relation, path[at++]);
            }
            else
            {
                // A missing field in a partial index cannot rule out an unqualified binding.
                Relation? selected = null;
                foreach (var source in sources)
                {
                    if (sources.Count > 1 && Excludes(source, root)) continue;
                    if (selected is not null) return Ambiguous;
                    selected = source;
                }
                if (selected is not null) value = Column(selected, root);
            }
        }
        while (at < path.Count) value = Member(value, path[at++]);
        return value;
    }

    // A field on a STRUCT or JSON column can look exactly like a qualified
    // column. A positive collision vetoes both the type and any origin link.
    private bool AliasCollision(List<Relation> sources, string name)
    {
        var key = Key(name);
        return sources.Exists(source => source.Definition is { } local
            ? catalog.CaseVariant(local.Columns, name) ||
                local.Columns.ContainsKey(key) && LocalValue(local, key).Type is null or "STRUCT" or "JSON"
            : source.Element?.Fields is { } fields ? catalog.PathCollision(fields, name)
            : source.Table is { } table && catalog.PathCollision(table.Name, name));
    }

    private bool Excludes(Relation source, string name)
    {
        var key = Key(name);
        if (StringComparer.OrdinalIgnoreCase.Equals(source.Offset, key) ||
            StringComparer.OrdinalIgnoreCase.Equals(source.KeyName, key)) return false;
        if (source.Element is { } element)
            return element.Type is not null && (element.Fields is null ||
                !element.Fields.ContainsKey(key) && !catalog.CaseVariant(element.Fields, name));
        if (source.Definition is { } local)
            return !local.Unknown && !local.Columns.ContainsKey(key) && !catalog.CaseVariant(local.Columns, name);
        return source.Table is { } table && catalog.Excludes(table.Name, name);
    }

    private Value Column(Relation source, string column)
    {
        var key = Key(column);
        if (source.Definition is { } local)
        {
            var known = LocalValue(local, key);
            return From(source, known with { Nullable = local.Written ? null : known.Nullable, TypeOnly = local.Written || known.TypeOnly,
                Extended = !local.Written && known.Extended, Evidence = "inferred",
                Computation = null, LiteralKind = null, UntypedNull = false });
        }
        if (source.Element is { } element) return From(source, Member(element, column));
        return source.Table is { } table ? From(source, catalog.Column(table.Name, column)) : Unresolved;
    }

    private static Value From(Relation source, Value value) =>
        // A join can prove nullability even when the index only proves a type. Only a
        // previously required field qualifies for the stronger source-not-null label.
        source.Extended && value.Type is not null ? value with
        {
            Nullable = true, Extended = value.Nullable == false,
            InferredNullable = value.InferredNullable || value.Nullable != true
        } : value;

    private Value LocalValue(Definition local, string key)
    {
        if (local.Unknown) return Unresolved;
        if (local.PrivateValues is { } shape) return shape.GetValueOrDefault(key, Unresolved);
        if (!local.Columns.TryGetValue(key, out var slot)) return Unresolved;
        return slot < 0 ? Ambiguous : values.GetValueOrDefault(slot, Unresolved);
    }

    private Value Target(GoogleSqlNameNode name, string[] path, string column)
    {
        if (TempPath(path) && temporary.TryGetValue(Key(path[^1]), out var temp))
            return temp is not null && temp.Name == path[^1] ? LocalValue(temp, Key(column)) : Unresolved;
        return catalog.Column(name, column);
    }
}
