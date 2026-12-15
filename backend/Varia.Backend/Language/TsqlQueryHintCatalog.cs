using Microsoft.SqlServer.TransactSql.ScriptDom;
using Varia.Backend.Search;

namespace Varia.Backend.Language;

/// <summary>A request-local set of exact column probes. The broker owns the lease scope.
/// Never allocate lookup arrays, request a tier load or use a completion result as evidence.</summary>
internal sealed partial class TsqlQueryHintCatalog(IndexLookup lookup, string? home, string? defaultSchema, bool contained,
    Func<DatabaseIndex, bool> stale, QueryHintBuilder facts, CancellationToken token)
{
    private const int MaxVisits = 128_000;
    private int visits;
    private readonly Dictionary<string, Database?> databases = new(StringComparer.Ordinal);

    internal sealed class Column
    {
        internal TypedDetail? Detail;
        internal string? Reason;
        internal bool Found;
    }

    private sealed class Source(IEqualityComparer<string> comparer)
    {
        internal readonly Dictionary<string, Column> Columns = new(comparer);
        internal int? Parent;
        internal bool Ambiguous;
    }

    private sealed class Database(LookupDatabase db, ObjectTable table, IEqualityComparer<string> comparer)
    {
        internal readonly LookupDatabase Info = db;
        internal readonly ObjectTable Table = table;
        internal readonly IEqualityComparer<string> Comparer = comparer;
        internal readonly Dictionary<string, Dictionary<string, Source>> Tables = new(comparer);
    }

    internal Column? Request(string? current, NamedTableReference source, IList<Identifier> parts)
    {
        var path = source.SchemaObject;
        var name = path.DatabaseIdentifier?.Value ?? current;
        var schema = path.SchemaIdentifier?.Value ?? (name == home ? defaultSchema : null);
        var table = path.BaseIdentifier.Value;
        if (path.ServerIdentifier is not null || name is null || schema is null || table.StartsWith('#') ||
            contained && (name != home || current != home) || !IdentifierOk(name) || !IdentifierOk(schema) ||
            !IdentifierOk(table) || !IdentifierOk(parts[^1].Value)) return null;

        if (!databases.TryGetValue(name, out var db)) databases.Add(name, db = Open(name));
        if (db is null) return new() { Reason = "incompleteMetadata" };

        // An alias hides the original name. Compare aliases exactly across databases whose collations may differ.
        var comparer = current == name ? db.Comparer : StringComparer.Ordinal;
        if (parts.Count == 2 && !comparer.Equals(parts[0].Value, source.Alias?.Value ?? table)) return null;
        if (!db.Tables.TryGetValue(table, out var schemas)) db.Tables.Add(table, schemas = new(db.Comparer));
        if (!schemas.TryGetValue(schema, out var relation)) schemas.Add(schema, relation = new(db.Comparer));
        var field = parts[^1].Value;
        if (!relation.Columns.TryGetValue(field, out var column)) relation.Columns.Add(field, column = new());
        return column;
    }

    private static bool IdentifierOk(string value) => QueryHintRequest.SafeLabel(value, 128);

    private Database? Open(string name)
    {
        if (lookup.LeaseHintDatabase(name) is not { } snapshot) return null;
        var (db, lease) = snapshot;
        if (db.State is not (LookupState.Ready or LookupState.Partial) ||
            db.Held is null || db.Held.ChildrenLeftOut || stale(db.Held)) return null;
        if (db.NamesCold || db.ChildrenCold || (lease.Hot & IndexLedgerTier.Names) == 0 ||
            db.Held.Tiered && (lease.Hot & IndexLedgerTier.Children) == 0 || lease.Table.ChildrenCold)
        {
            facts.Cold(name);
            return null;
        }
        return new(db, lease.Table, db.CaseSensitive is null ? StringComparer.Ordinal : TsqlCompletionService.CollationComparer(db));
    }

    internal bool Resolve()
    {
        foreach (var db in databases.Values)
        {
            token.ThrowIfCancellationRequested();
            if (db is null || db.Tables.Count == 0) continue;
            var table = db.Table;
            var lookupKeys = db.Info.Held!.ExistingLookup(table);
            // Each name bucket covers all case variants, even in a case-sensitive catalog. Probe it once.
            // The name arrays fold case using OrdinalIgnoreCase, which misses Turkish dotted-I pairs.
            // Without usable arrays do one bounded pass per tier for ALL requested keys, never per reference.
            IEnumerable<int> names = lookupKeys is not null && !db.Info.DottedI
                ? db.Tables.Keys.Distinct(StringComparer.OrdinalIgnoreCase).SelectMany(lookupKeys.Named)
                : Enumerable.Range(0, table.NamesCount);
            var parents = new Dictionary<int, Source>();
            foreach (var at in names)
            {
                if (!Visit()) return false;
                if (table.Parent(at) >= 0 || !db.Tables.TryGetValue(table.Name(at), out var schemas) ||
                    table.Schema(at) is not { } schema || !schemas.TryGetValue(schema, out var source) ||
                    table.Kind(at) is not ("table" or "view")) continue;
                if (source.Parent is not null) source.Ambiguous = true;
                else
                {
                    source.Parent = at;
                    parents.Add(at, source);
                }
            }

            if (parents.Count == 0) continue;
            IEnumerable<int> children = lookupKeys is { HasChildren: true }
                ? parents.Keys.SelectMany(lookupKeys.Children)
                : Enumerable.Range(table.NamesCount, table.Count - table.NamesCount);
            foreach (var at in children)
            {
                if (!Visit()) return false;
                if (!parents.TryGetValue(table.Parent(at), out var source) || table.Kind(at) != "column" ||
                    !source.Columns.TryGetValue(table.Name(at), out var column)) continue;
                if (column.Found || source.Ambiguous) column.Reason = "ambiguous";
                column.Found = true;
                column.Detail = table.Typed(at);
            }
            if (stale(db.Info.Held))
                foreach (var source in parents.Values)
                    foreach (var column in source.Columns.Values) column.Reason = "incompleteMetadata";
        }
        if (heavyLookup && databases.Values.Any(db => db?.Info.Held is { } read && stale(read)))
            throw new RequestException("STALE", "The query analysis context changed.");
        return true;

        bool Visit()
        {
            token.ThrowIfCancellationRequested();
            return ++visits <= MaxVisits;
        }
    }
}
