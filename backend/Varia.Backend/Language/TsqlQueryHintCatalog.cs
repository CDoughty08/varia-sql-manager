using Microsoft.SqlServer.TransactSql.ScriptDom;
using Varia.Backend.Search;

namespace Varia.Backend.Language;

/// <summary>A request-local set of exact column probes. The broker owns the lease scope.
/// Never allocate lookup arrays, request a tier load or use a completion result as evidence.</summary>
internal sealed partial class TsqlQueryHintCatalog(IndexLookup lookup, string? home, string? defaultSchema, bool contained,
    Func<DatabaseIndex, bool> stale, QueryHintBuilder facts, CancellationToken token)
{
    private const int MaxVisits = 128_000;
    private int visits, projectedColumns;
    private readonly Dictionary<string, Database?> databases = new(StringComparer.Ordinal);
    private readonly Dictionary<(string Database, string Name), string?> omittedSchemas = [];

    // ScriptDom represents database..object with an empty middle identifier. A different
    // database has no known default schema. Require a unique indexed dbo object there.
    internal string? Schema(string? current, SchemaObjectName path, bool qualify = false)
    {
        if (path.SchemaIdentifier?.Value is { Length: > 0 } schema) return schema;
        var name = path.DatabaseIdentifier?.Value ?? current;
        if (path.Identifiers.Count != 3) return !qualify && name == home ? defaultSchema : null;
        if (name == home && defaultSchema is not null) return defaultSchema;
        var table = path.BaseIdentifier.Value;
        if (name is null || !IdentifierOk(name) || !IdentifierOk(table) || table.StartsWith('#')
            || contained && (name != home || current != home)) return null;
        var key = (name, table);
        if (omittedSchemas.TryGetValue(key, out var cached)) return cached;
        if (omittedSchemas.Count >= 64) { facts.Incomplete("budget"); return null; }
        if (!databases.TryGetValue(name, out var db)) databases.Add(name, db = Open(name));
        if (db is null) return omittedSchemas[key] = null;
        var names = db.Table;
        var keys = db.Info.Held!.ExistingLookup(names);
        var candidates = keys is not null && !db.Info.DottedI ? keys.Named(table) : Enumerable.Range(0, names.NamesCount);
        string? found = null;
        foreach (var at in candidates)
        {
            if (!Charge()) return null;
            if (names.Parent(at) >= 0 || !db.Comparer.Equals(names.Name(at), table)) continue;
            if (found is not null || !db.Comparer.Equals(names.Schema(at), "dbo")) return omittedSchemas[key] = null;
            found = names.Schema(at);
        }
        return omittedSchemas[key] = found;
    }

    internal sealed class Column
    {
        internal TypedDetail? Detail;
        internal string? Reason;
        internal bool Found;
    }

    internal sealed class Star(string[] path)
    {
        internal readonly string[] Path = path;
        internal QueryHintProjection? Projection;
    }

    // Resolution follows the database comparer. The renderer joins each source to its
    // exact written path, so share one scan but keep one projection per spelling.
    internal sealed class StarSet(bool preview, bool conversions, IEqualityComparer<string> comparer)
    {
        private readonly Dictionary<(string Database, string Schema, string Table), Star> paths = [];
        private readonly SortedDictionary<short, (string Name, string? Label, QueryHintType? Type)> visible = [];
        private readonly HashSet<string> names = new(comparer);
        private bool invalid;

        internal Star Request((string Database, string Schema, string Table) key)
        {
            if (!paths.TryGetValue(key, out var star)) paths.Add(key, star = new([key.Database, key.Schema, key.Table]));
            return star;
        }

        internal bool Collect(string name, TypedDetail? value, ref int count)
        {
            if (invalid) return true;
            if (value is not { Ordinal: > 0, Hidden: not null, ColumnSet: false } column)
                invalid = true;
            else if (column.Hidden == false)
            {
                if (++count > QueryHintBuilder.MaxItems) return false;
                var type = preview || conversions ? TsqlQueryHintTypes.Indexed(column) : null;
                var label = preview && type is not null ? column.TypeText : null;
                if (type is not null && !TsqlQueryHintTypes.ValidProjection(type)) type = null;
                if (!IdentifierOk(name) || !names.Add(name) || !visible.TryAdd(column.Ordinal, (name, label, type)))
                    invalid = true;
            }
            return true;
        }

        internal void Complete()
        {
            if (invalid || visible.Count == 0) return;
            string[] columns = [.. visible.Values.Select(c => c.Name)];
            string?[]? types = preview ? [.. visible.Values.Select(c => c.Label)] : null;
            QueryHintType?[]? dataTypes = conversions ? [.. visible.Values.Select(c => c.Type)] : null;
            foreach (var star in paths.Values) star.Projection = new(star.Path, columns, types, dataTypes);
        }
    }

    internal sealed class Source(IEqualityComparer<string> comparer)
    {
        internal readonly Dictionary<string, Column> Columns = new(comparer);
        internal StarSet? Expansion;
        internal int? Parent;
        internal Column? Return;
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

    internal Column? Request(string? current, NamedTableReference source, string field, string? qualifier = null)
    {
        if (!IdentifierOk(field)) return null;
        var relation = Table(current, source, qualifier, out _, out var unavailable);
        if (relation is null) return unavailable ? new() { Reason = "incompleteMetadata" } : null;
        if (!relation.Columns.TryGetValue(field, out var column)) relation.Columns.Add(field, column = new());
        return column;
    }

    internal Star? RequestStar(string? current, NamedTableReference source, bool preview, bool conversions)
    {
        var relation = Table(current, source, null, out var key, out _);
        if (relation is null || key.Schema == "*") return null;
        relation.Expansion ??= new(preview, conversions, relation.Columns.Comparer);
        return relation.Expansion.Request(key);
    }

    private Source? Table(string? current, NamedTableReference source, string? qualifier,
        out (string Database, string Schema, string Table) key, out bool unavailable)
    {
        unavailable = false;
        key = default;
        var path = source.SchemaObject;
        var name = path.DatabaseIdentifier?.Value ?? current;
        var schema = Schema(current, path);
        var table = path.BaseIdentifier.Value;
        if (path.ServerIdentifier is not null || name is null || schema is null || table.StartsWith('#') ||
            contained && (name != home || current != home) || !IdentifierOk(name) || !IdentifierOk(schema) ||
            !IdentifierOk(table)) return null;

        if (!databases.TryGetValue(name, out var db)) databases.Add(name, db = Open(name));
        if (db is null) { unavailable = true; return null; }

        // An alias hides the original name. Compare aliases exactly across databases whose collations may differ.
        var comparer = current == name ? db.Comparer : StringComparer.Ordinal;
        if (qualifier is not null && !comparer.Equals(qualifier, source.Alias?.Value ?? table)) return null;
        key = (name, schema, table);
        return Relation(db, table, schema);
    }

    internal Column? Function(string? current, MultiPartIdentifier path, string function)
    {
        var name = path.Identifiers.Count == 2 ? path.Identifiers[0]?.Value : current;
        if (path.Identifiers.Count is < 1 or > 2 || path.Identifiers[^1]?.Value is not { } schema || name is null ||
            !IdentifierOk(name) || !IdentifierOk(schema) || !IdentifierOk(function) || contained && (current != home || name != home))
            return null;
        if (!databases.TryGetValue(name, out var db)) databases.Add(name, db = Open(name));
        if (db is null) return new() { Reason = "incompleteMetadata" };
        return Relation(db, function, schema).Return ??= new();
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
        var source = Relation(db, path[^1], schema);
        source.Inspect = true;
        source.CountColumns |= columns;
        source.CountIndexes |= indexes;
        return source;
    }

    private static Source Relation(Database db, string table, string schema)
    {
        if (!db.Tables.TryGetValue(table, out var schemas)) db.Tables.Add(table, schemas = new(db.Comparer));
        if (!schemas.TryGetValue(schema, out var relation)) schemas.Add(schema, relation = new(db.Comparer));
        return relation;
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
                    table.Kind(at) is not ("table" or "view" or "function") && !(source.Inspect && table.Kind(at) == "procedure")) continue;
                if (source.Parent is not null) source.Ambiguous = true;
                else
                {
                    source.Parent = at;
                    parents.Add(at, source);
                }
            }

            if (parents.Count == 0) continue;
            foreach (var (index, source) in parents)
            {
                if (source.Return is not { } result || table.Kind(index) != "function" ||
                    table.Subtype(index) is not ("scalar" or "clrScalar")) continue;
                if (source.Ambiguous) result.Reason = "ambiguous";
                result.Found = true;
                result.Detail = table.Typed(index);
            }
            IEnumerable<int> children = parents.Values.All(source => source.Columns.Count == 0 && source.Expansion is null &&
                !source.CountColumns && !source.CountIndexes) ? []
                : lookupKeys is { HasChildren: true }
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
                if (table.Kind(source.Parent!.Value) is not ("table" or "view")) continue;
                var name = table.Name(at);
                if (source.Expansion is { } star && !source.Ambiguous &&
                    !star.Collect(name, table.Typed(at), ref projectedColumns)) return false;
                if (!source.Columns.TryGetValue(name, out var column)) continue;
                if (column.Found || source.Ambiguous) column.Reason = "ambiguous";
                column.Found = true;
                column.Detail = table.Typed(at);
            }
            var invalidated = stale(db.Info.Held);
            foreach (var (at, source) in parents)
            {
                token.ThrowIfCancellationRequested();
                if (invalidated)
                {
                    if (source.Return is { } result) result.Reason = "incompleteMetadata";
                    foreach (var column in source.Columns.Values) column.Reason = "incompleteMetadata";
                    continue;
                }
                if (source.Ambiguous) continue;
                source.Expansion?.Complete();
                if (!source.Inspect || table.Schema(at) is not { } schema ||
                    !IdentifierOk(table.Name(at)) || !IdentifierOk(schema)) continue;
                var kind = table.Kind(at);
                source.Object = new([db.Info.Held.Database, schema, table.Name(at)], kind,
                    Columns: source.CountColumns && source.Width > 0 && kind is "table" or "view" or "function" ? source.Width : null,
                    Indexes: source.CountIndexes && source.Width > 0 && kind is "table" or "view" ? source.Indexes : null);
            }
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
