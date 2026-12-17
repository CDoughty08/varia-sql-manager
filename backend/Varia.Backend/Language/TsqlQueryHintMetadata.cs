using Microsoft.SqlServer.TransactSql.ScriptDom;
using Varia.Backend.Search;

namespace Varia.Backend.Language;

internal sealed partial class TsqlQueryHintCatalog
{
    private sealed record Owner(Database Database, int Id, int[] Children);
    private readonly Dictionary<(string Database, string Schema, string Name), Owner?> owners = [];
    private bool heavyLookup;

    private Owner? Detail(string? current, SchemaObjectName path, bool qualify)
    {
        var name = path.DatabaseIdentifier?.Value ?? current;
        var schema = path.SchemaIdentifier?.Value ?? (qualify || name != home ? null : defaultSchema);
        var table = path.BaseIdentifier.Value;
        if (path.ServerIdentifier is not null || name is null || schema is null || table.StartsWith('#') ||
            contained && (name != home || current != home) || !IdentifierOk(name) || !IdentifierOk(schema) ||
            !IdentifierOk(table) || schema.Equals("sys", StringComparison.OrdinalIgnoreCase) ||
            schema.Equals("INFORMATION_SCHEMA", StringComparison.OrdinalIgnoreCase)) return null;
        var key = (name, schema, table);
        if (owners.TryGetValue(key, out var cached)) return cached;
        if (owners.Count >= 64) { facts.Incomplete("budget"); return null; }
        if (!databases.TryGetValue(name, out var db)) databases.Add(name, db = Open(name));
        if (db is null) return owners[key] = null;
        heavyLookup = true;
        var source = db.Table;
        var keys = db.Info.Held!.ExistingLookup(source);
        var owner = -1;
        var candidates = keys is not null && !db.Info.DottedI ? keys.Named(table) : Enumerable.Range(0, source.NamesCount);
        foreach (var at in candidates)
        {
            if (!Charge()) return null;
            if (source.Parent(at) >= 0 || !db.Comparer.Equals(source.Name(at), table) || !db.Comparer.Equals(source.Schema(at), schema)) continue;
            if (owner >= 0) return owners[key] = null;
            owner = at;
        }
        if (owner < 0) return owners[key] = null;
        List<int> children = [];
        var entries = keys is { HasChildren: true } ? keys.Children(owner) : Enumerable.Range(0, source.Count);
        foreach (var at in entries)
        {
            if (!Charge()) return null;
            if (source.Parent(at) == owner) children.Add(at);
        }
        return owners[key] = new(db, owner, [.. children]);
    }

    private bool Charge()
    {
        token.ThrowIfCancellationRequested();
        if (++visits <= MaxVisits) return true;
        facts.Incomplete("budget");
        return false;
    }

    internal HintParameter[]? Routine(string? current, SchemaObjectName name, int count, bool procedure)
    {
        if (count is < 1 or > QueryHintRelationships.MaxArguments || Detail(current, name, qualify: true) is not { } owner)
            return null;
        var table = owner.Database.Table;
        if (table.Kind(owner.Id) != (procedure ? "procedure" : "function") ||
            !procedure && table.Subtype(owner.Id) is not ("scalar" or "clrScalar")) return null;
        var roles = new HintParameter[count];
        HashSet<string> seen = new(StringComparer.OrdinalIgnoreCase);
        foreach (var at in owner.Children)
        {
            if (!Charge()) return null;
            if (table.Kind(at) != "parameter") continue;
            var parameter = table.Name(at);
            if (!IdentifierOk(parameter) || !parameter.StartsWith('@') || !seen.Add(parameter) ||
                table.Typed(at) is not { } type || type.Ordinal < 1 || type.Ordinal > count ||
                roles[type.Ordinal - 1] is not null || !QueryHintRequest.SafeLabel(type.TypeText) ||
                !procedure && (type.Flags & TypedFlags.Output) != 0) return null;
            roles[type.Ordinal - 1] = new(parameter, type.TypeText, (type.Flags & TypedFlags.Output) != 0 ? "INOUT" : "IN");
        }
        return roles.All(role => role is not null) ? roles : null;
    }

    internal string[]? ImplicitColumns(string? current, SchemaObjectName name)
    {
        if (Detail(current, name, qualify: false) is not { } owner || Columns(owner, writes: true) is not { } columns)
            return null;
        return [.. columns.OrderBy(c => c.Key).Select(c => c.Value)];
    }

    private Dictionary<short, string>? Columns(Owner owner, bool writes)
    {
        var table = owner.Database.Table;
        if (table.Kind(owner.Id) != "table") return null;
        // Column flags cannot establish write eligibility for history, external or system tables.
        if (writes && (table.Subtype(owner.Id) is not null || table.System(owner.Id))) return null;
        Dictionary<short, string> fields = [];
        HashSet<string> seen = new(StringComparer.OrdinalIgnoreCase);
        var catalogNames = new HashSet<string>(owner.Database.Comparer);
        foreach (var at in owner.Children)
        {
            if (!Charge()) return null;
            if (table.Kind(at) != "column") continue;
            var column = table.Name(at);
            if (!IdentifierOk(column) || !seen.Add(column) || !catalogNames.Add(column) || table.Typed(at) is not { Ordinal: > 0 } field ||
                !fields.TryAdd(field.Ordinal, column)) return null;
            if (writes && (field is not { Hidden: false, ColumnSet: false, Sparse: false, GeneratedAlwaysType: 0 } ||
                (field.Flags & (TypedFlags.Identity | TypedFlags.Computed)) != 0 ||
                field.SystemTypeId is 0 or 189 || field.UserDefinedType || field.TableType)) return null;
        }
        return fields.Count is > 0 and < QueryHintBuilder.MaxItems ? fields : null;
    }

    internal QueryHintItem? Join(string? current, int scope, QueryHintSpan span, NamedTableReference left, NamedTableReference right,
        string a, string b, List<HintEquality> equalities, bool complete, bool partial)
    {
        if (Detail(current, left.SchemaObject, qualify: false) is not { } l ||
            Detail(current, right.SchemaObject, qualify: false) is not { } r || l.Database != r.Database || l.Id == r.Id ||
            Columns(l, false) is not { } first || Columns(r, false) is not { } second ||
            References(l, r, first, second) is not { } forward || References(r, l, second, first) is not { } reverse) return null;
        var aliases = current == l.Database.Info.Database ? l.Database.Comparer : StringComparer.Ordinal;
        return QueryHintRelationships.Match(scope, span, a, b, equalities, forward, reverse, complete, partial,
            l.Database.Comparer, aliases);
    }

    private List<HintConstraint>? References(Owner child, Owner parent, Dictionary<short, string> from, Dictionary<short, string> to)
    {
        var table = child.Database.Table;
        List<HintConstraint> keys = [];
        foreach (var at in child.Children)
        {
            if (!Charge()) return null;
            if (table.Kind(at) != "key" || table.Subtype(at) != "foreign") continue;
            if (table.Referenced(at) < 0) return null;
            if (table.Referenced(at) != parent.Id) continue;
            var status = table.Details?.KeyFlags(at) ?? SqlKeyFlags.Unknown;
            if ((status & SqlKeyFlags.ForeignKey) == 0 || keys.Count >= 64 || !IdentifierOk(table.Name(at))) return null;
            var pairs = new List<HintColumnPair>();
            HashSet<short> fields = [];
            foreach (var pair in table.KeyColumns(at))
            {
                if (!Charge() || pairs.Count >= QueryHintRelationships.MaxPairs || !fields.Add(pair.Referenced) ||
                    !from.TryGetValue(pair.Column, out var column) || !to.TryGetValue(pair.Referenced, out var target) ||
                    pairs.Any(p => p.Child == column)) return null;
                pairs.Add(new(column, target));
            }
            if (pairs.Count == 0) return null;
            bool unique = false;
            foreach (var index in parent.Children)
            {
                if (!Charge()) return null;
                if (table.Kind(index) is not ("key" or "index") ||
                    table.Details?.KeyFlags(index) != (SqlKeyFlags.Index | SqlKeyFlags.Unique)) continue;
                var count = 0;
                HashSet<short> columns = [];
                foreach (var field in table.KeyColumns(index))
                {
                    if (!Charge()) return null;
                    if ((field.Flags & KeyColumnFlags.Included) != 0) continue;
                    count++;
                    columns.Add(field.Column);
                }
                if (count == fields.Count && columns.SetEquals(fields)) { unique = true; break; }
            }
            keys.Add(new(table.Name(at), status == SqlKeyFlags.ForeignKey ? "enforced" : "declared", [.. pairs], unique));
        }
        return keys;
    }
}
