using Microsoft.SqlServer.TransactSql.ScriptDom;
using Varia.Backend.Search;

namespace Varia.Backend.Language;

/// <summary>A request-local set of exact column probes. The broker owns the lease scope.
/// Never allocate lookup arrays, request a tier load or use a completion result as evidence.</summary>
internal sealed class TsqlQueryHintCatalog(IndexLookup lookup, string? home, string? defaultSchema, bool contained,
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

    internal sealed class Source(IEqualityComparer<string> comparer)
    {
        internal readonly Dictionary<string, Column> Columns = new(comparer);
        internal int? Parent;
        internal bool Ambiguous, Inspect, CountColumns, CountIndexes;
        internal int Width, Indexes;
        internal QueryHintObject? Object;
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

    // Catalog lookup uses the same leases, effective USE, exact database and bounded
    // child scan as output types. Never consult a completion or hydration fallback.
    internal Source? Inspect(string? current, string[] path, bool columns, bool indexes)
    {
        if (path.Length is < 1 or > 3 || path.Any(part => !IdentifierOk(part)) ||
            path[^1].StartsWith('#') || path[^1].StartsWith('@')) return null;
        var name = path.Length == 3 ? path[0] : current;
        var schema = path.Length >= 2 ? path[^2] : name == home ? defaultSchema : null;
        if (name is null || schema is null || !IdentifierOk(name) || !IdentifierOk(schema) ||
            contained && (name != home || current != home)) return null;
        if (!databases.TryGetValue(name, out var db)) databases.Add(name, db = Open(name));
        if (db is null || db.Info.Held is not { FailedPart: false } held || held.Database != name) return null;
        if (!db.Tables.TryGetValue(path[^1], out var schemas)) db.Tables.Add(path[^1], schemas = new(db.Comparer));
        if (!schemas.TryGetValue(schema, out var source)) schemas.Add(schema, source = new(db.Comparer));
        source.Inspect = true;
        source.CountColumns |= columns;
        source.CountIndexes |= indexes;
        return source;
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
                    table.Kind(at) is not ("table" or "view") &&
                    (!source.Inspect || table.Kind(at) is not ("procedure" or "function"))) continue;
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
                if (!parents.TryGetValue(table.Parent(at), out var source)) continue;
                // PK/UQ constraints may be returned by IndexLookup.Indexes as well as
                // their backing physical indexes. Count the latter exactly once.
                if (table.Kind(at) == "index") source.Indexes++;
                if (table.Kind(at) != "column") continue;
                source.Width++;
                if (table.Kind(table.Parent(at)) is not ("table" or "view") ||
                    !source.Columns.TryGetValue(table.Name(at), out var column)) continue;
                if (column.Found || source.Ambiguous) column.Reason = "ambiguous";
                column.Found = true;
                column.Detail = table.Typed(at);
            }
            var invalid = stale(db.Info.Held);
            foreach (var (at, source) in parents)
            {
                if (invalid)
                {
                    foreach (var column in source.Columns.Values) column.Reason = "incompleteMetadata";
                    continue;
                }
                if (!source.Inspect || source.Ambiguous || table.Schema(at) is not { } schema ||
                    !IdentifierOk(table.Name(at)) || !IdentifierOk(schema)) continue;
                var kind = table.Kind(at);
                source.Object = new([db.Info.Held.Database, schema, table.Name(at)], kind,
                    Columns: source.CountColumns && source.Width > 0 && kind is "table" or "view" or "function" ? source.Width : null,
                    Indexes: source.CountIndexes && source.Width > 0 && kind is "table" or "view" ? source.Indexes : null);
            }
        }
        return true;

        bool Visit()
        {
            token.ThrowIfCancellationRequested();
            return ++visits <= MaxVisits;
        }
    }
}
