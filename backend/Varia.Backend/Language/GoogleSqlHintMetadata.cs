using Varia.Backend.BigQuery;
using Varia.Backend.Search;
using static Varia.Backend.Language.QueryHintRelationships;
using static Varia.Backend.Language.GoogleSqlQueryHints;

namespace Varia.Backend.Language;

internal sealed partial class GoogleSqlHintCatalog
{
    private sealed record Metadata(string Project, string Dataset, string Name, BigQuerySchema Schema);
    private readonly Dictionary<(string Project, string Dataset, string Name, string Kind), Metadata?> metadata = [];

    // A flattened column, rendered routine signature or a bulk row cannot establish a key or a call.
    private Metadata? ReviewDetail(GoogleSqlNameNode name, string kind)
    {
        if (lookup is null || Path(name) is not { } parts ||
            kind != "table" && (parts.Length < 2 || !BqNames.IsRoutine(parts[^1]))) return null;
        // SAFE. can modify a built-in function. A same-named dataset does not prove a UDF call.
        if (kind == "scalar" && parts.Length == 2 && Key(parts[0]) == "SAFE") return null;
        context ??= readContext();
        if (context.Resolve(parts) is not { } path) return null;
        var key = (path.Project, path.Dataset, path.Table, kind);
        if (metadata.TryGetValue(key, out var cached)) return cached;
        if (metadata.Count >= 8) { facts.Incomplete("budget"); return null; }
        metadata.Add(key, null);
        if (lookup.ExactHintDataset(path.Project, path.Dataset) is not { } read || !current(read)) return null;
        reads.Add(read);
        var (objects, details, namesHot, childrenHot) = lookup.LeaseDatasetForFormatCatalog(read);
        if (!namesHot || !childrenHot || details is null)
        {
            if (lookup.LeasedColdTiers(read, IndexLedgerTier.Names | IndexLedgerTier.Children) != IndexLedgerTier.None)
                facts.Cold(path.Project, path.Dataset);
            return null;
        }
        if ((visits -= objects.Count) < 0) { facts.Incomplete("budget"); return null; }
        int owner = -1;
        for (var at = 0; at < objects.Count; at++)
        {
            if ((at & 255) == 0) token.ThrowIfCancellationRequested();
            if (objects.Kind(at) != (kind == "table" ? "bqTable" : "bqRoutine") || objects.Name(at) != path.Table) continue;
            if (owner >= 0) return null;
            owner = at;
        }
        if (owner < 0 || kind != "table" && objects.Subtype(owner) != kind || details.ShardGroups.ContainsKey(owner) ||
            details.Of(owner) is not { Detailed: true, Whole: true, ColumnsCut: false, Stale: false, Unconfirmed: false, PutBack: false } ||
            !details.Metadata.TryGetValue(owner, out var value)) return null;
        token.ThrowIfCancellationRequested();
        return metadata[key] = new(path.Project, path.Dataset, path.Table, value.Read());
    }

    internal HintParameter[]? Parameters(GoogleSqlNameNode name, int count, bool procedure)
    {
        if (ReviewDetail(name, procedure ? "procedure" : "scalar")?.Schema.Arguments is not { } args ||
            args.Length != count || count is 0 or > MaxArguments) return null;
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
            (visits -= l.Schema.Fields!.Length + r.Schema.Fields!.Length) < 0) return null;
        var first = Columns(l);
        var second = Columns(r);
        if (References(l, r, first, second) is not { } forward || References(r, l, second, first) is not { } reverse) return null;
        return Match(scope, span, a, b, equalities, forward, reverse, complete,
            partial && l.Schema.ForeignKeys is not null && r.Schema.ForeignKeys is not null, Identifiers, Identifiers);

        HashSet<string> Columns(Metadata entry)
        {
            HashSet<string> fields = new(Identifiers);
            foreach (var field in entry.Schema.Fields!)
            {
                token.ThrowIfCancellationRequested();
                if (field.Parent < 0 && field.Mode is "NULLABLE" or "REQUIRED" &&
                    field.Type is { } type && Scalar(type) is not null) fields.Add(field.Name);
            }
            return fields;
        }

        List<HintConstraint>? References(Metadata child, Metadata parent, HashSet<string> from, HashSet<string> to)
        {
            List<HintConstraint> keys = [];
            foreach (var key in child.Schema.ForeignKeys ?? [])
            {
                token.ThrowIfCancellationRequested();
                if (--visits < 0) return null;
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
