using Varia.Backend.BigQuery;
using Varia.Backend.Language.Formatting.BigQueryFormatterRules;
using Varia.Backend.Search;
using static Varia.Backend.Language.QueryHintRelationships;
using static Varia.Backend.Language.GoogleSqlQueryHints;

namespace Varia.Backend.Language;

internal sealed partial class GoogleSqlHintCatalog
{
    private sealed record Metadata(string Project, string Dataset, string Name, BigQuerySchema Schema);
    private readonly Dictionary<BigQueryMetadata, BigQuerySchema> schemas = new(ReferenceEqualityComparer.Instance);
    private int schemaBytes = BigQueryMetadata.MaxBytes, schemaNodes = 8192;

    // SAFE. can modify a built-in. A matching dataset cannot prove a routine or its signature.
    private static bool BuiltInPath(string[] parts) => Key(parts[0]) == "SAFE" ||
        parts.Length == 2 && BqTokenRules.IsNamespacedBuiltIn(parts[0], parts[1]);

    // A flattened column, rendered routine signature or a bulk row cannot establish a key or a call.
    private Metadata? ReviewDetail(GoogleSqlNameNode name, string kind)
    {
        if (lookup is null || Path(name) is not { } parts ||
            kind != "table" && (parts.Length < 2 || !BqNames.IsRoutine(parts[^1]))) return null;
        if (kind == "scalar" && BuiltInPath(parts)) return null;
        context ??= readContext();
        if (context.Resolve(parts) is not { } path) return null;
        var (relation, fallback) = FindOwner(path, kind);
        if (relation is null)
        {
            if (fallback == Budget) facts.Incomplete("budget");
            return null;
        }
        return ReadSchema(relation) is { } schema ? new(path.Project, path.Dataset, path.Table, schema) : null;
    }

    // The bytes and nodes of a payload are charged once per request, even if several owners
    // share it. Its identity never proves an owner. Every scan still consumes the work budget.
    private BigQuerySchema? ReadSchema(Relation relation)
    {
        if (relation.CheckedSchema) return relation.Schema;
        relation.CheckedSchema = true;
        if (lookup?.HintMetadata(relation.Read, relation.Objects, relation.Owner, current) is not { } value) return null;
        if (schemas.TryGetValue(value, out var cached)) return relation.Schema = cached;
        if (schemas.Count >= 8 || schemaNodes < 0 || value.DecodedBytes > schemaBytes)
        {
            facts.Incomplete("budget");
            return null;
        }
        schemaBytes -= value.DecodedBytes;
        token.ThrowIfCancellationRequested();
        var schema = value.Read();
        if (!Charge(schema))
        {
            facts.Incomplete("budget");
            return null;
        }
        schemas.Add(value, schema);
        return relation.Schema = schema;
    }

    private bool Charge(BigQuerySchema schema)
    {
        schemaNodes -= (schema.Fields?.Length ?? 0) + (schema.PrimaryKey?.Length ?? 0) +
            (schema.ForeignKeys?.Length ?? 0) + (schema.Arguments?.Length ?? 0);
        if (schemaNodes < 0) return false;
        foreach (var key in schema.ForeignKeys ?? [])
            if ((schemaNodes -= key.Pairs.Length) < 0) return false;
        foreach (var argument in schema.Arguments ?? [])
            if (!Type(argument.Type)) return false;
        return Type(schema.ReturnType) && Fields(schema.ReturnColumns);

        // Routine ARRAY/RANGE elements and STRUCT fields share the encoded schema's depth limit.
        bool Type(BigQueryRoutineType? type)
        {
            token.ThrowIfCancellationRequested();
            return type is null || --schemaNodes >= 0 && Type(type.Element) && Fields(type.Fields);
        }

        bool Fields(BigQueryRoutineField[]? fields)
        {
            if (fields is null) return true;
            if ((schemaNodes -= fields.Length) < 0) return false;
            foreach (var field in fields)
                if (!Type(field.Type)) return false;
            return true;
        }
    }

    internal HintParameter[]? Parameters(GoogleSqlNameNode name, int count, bool procedure)
    {
        if (ReviewDetail(name, procedure ? "procedure" : "scalar")?.Schema.Arguments is not { } args ||
            args.Length != count || count is 0 or > MaxArguments || !Visit(count)) return null;
        var result = new HintParameter[count];
        HashSet<string> names = new(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < result.Length; i++)
        {
            var parameter = args[i];
            if (parameter.Name is not { } role || !QueryHintRequest.SafeLabel(role) || !names.Add(role) ||
                parameter.Mode is not (null or "IN" or "OUT" or "INOUT") || !procedure && parameter.Mode is "INOUT" or "OUT" ||
                parameter.Kind is not (null or "FIXED_TYPE") || parameter.Aggregate is true ||
                parameter.Type is not { } type || Scalar(type.Kind) is not { } scalar) return null;
            result[i] = new(role, scalar, parameter.Mode);
        }
        return result;
    }

    private static readonly IEqualityComparer<string> Identifiers = EqualityComparer<string>.Create(
        (a, b) => a is null ? b is null : b is not null && Key(a) == Key(b),
        name => StringComparer.Ordinal.GetHashCode(Key(name)));

    internal QueryHintItem? Join(int scope, QueryHintSpan span, GoogleSqlNameNode left, GoogleSqlNameNode right,
        string a, string b, List<HintEquality> equalities, bool complete, bool partial)
    {
        if (ReviewDetail(left, "table") is not { } l || ReviewDetail(right, "table") is not { } r || l == r ||
            !l.Schema.PathsComplete || !r.Schema.PathsComplete ||
            !Visit(l.Schema.Fields!.Length + r.Schema.Fields!.Length)) return null;
        if (Columns(l) is not { } first || Columns(r) is not { } second ||
            References(l, r, first, second) is not { } forward || References(r, l, second, first) is not { } reverse) return null;
        return Match(scope, span, a, b, equalities, forward, reverse, complete,
            partial && l.Schema.ForeignKeys is not null && r.Schema.ForeignKeys is not null, Identifiers, Identifiers);

        HashSet<string>? Columns(Metadata entry)
        {
            HashSet<string> fields = new(Identifiers);
            foreach (var field in entry.Schema.Fields!)
            {
                token.ThrowIfCancellationRequested();
                if (field.Parent >= 0) continue;
                // A path may instead access a field on a STRUCT or JSON column named like the alias.
                var scalar = field.Type is { } type ? Scalar(type) : null;
                if (scalar is null or "JSON" && (StringComparer.OrdinalIgnoreCase.Equals(a, field.Name) ||
                    StringComparer.OrdinalIgnoreCase.Equals(b, field.Name))) return null;
                if (field.Mode is "NULLABLE" or "REQUIRED" && scalar is not null) fields.Add(field.Name);
            }
            return fields;
        }

        List<HintConstraint>? References(Metadata child, Metadata parent, HashSet<string> from, HashSet<string> to)
        {
            List<HintConstraint> keys = [];
            foreach (var key in child.Schema.ForeignKeys ?? [])
            {
                token.ThrowIfCancellationRequested();
                if (!Visit(1 + key.Pairs.Length)) return null;
                if (key.Project != parent.Project || key.Dataset != parent.Dataset || key.Table != parent.Name) continue;
                if (key.Pairs.Length > MaxPairs || key.Name is not null && !QueryHintRequest.SafeLabel(key.Name) ||
                    parent.Schema.PrimaryKey is not { } pk || pk.Length != key.Pairs.Length ||
                    !pk.ToHashSet(Identifiers).SetEquals(key.Pairs.Select(p => p.ReferencedColumn))) return null;
                List<HintColumnPair> pairs = [];
                foreach (var pair in key.Pairs)
                {
                    if (!from.TryGetValue(pair.Column, out var column) ||
                        !to.TryGetValue(pair.ReferencedColumn, out var target)) return null;
                    pairs.Add(new(column, target));
                }
                keys.Add(new(key.Name, "unenforced", [.. pairs], false));
            }
            return keys;
        }
    }
}
