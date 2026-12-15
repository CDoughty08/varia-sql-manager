using Varia.Backend.BigQuery;
using Varia.Backend.Search;
using static Varia.Backend.Language.GoogleSqlQueryHints;

namespace Varia.Backend.Language;

/// <summary>Only a path whose effective defaults and temporary shadowing are known may reach a persistent
/// index entry. A fully qualified path needs neither. Recheck the session before returning dependent facts.</summary>
internal sealed record GoogleSqlHintContext(string? Project, string? Dataset, string? SessionId)
{
    internal static GoogleSqlHintContext Capture(LanguageContext context, string? project, BigQueryTabSession? session)
    {
        if (session is null) return new(project, context.Dataset, null);
        var id = session.Id;
        if (session.Connection.Id != context.ConnectionId || session.Active || session.Tail is not null ||
            session.DefaultsStale || id is not null && !session.HasKnownDefaults ||
            session.DefaultProjectSet && session.DefaultProject != project || id != session.Id)
            return new(null, null, id);
        // The temp list can omit tables from jobs before adoption, incomplete child listings or a capped list.
        // Until the session can prove its history complete, only a tab without a session can use one-part names.
        return new(project, id is null ? context.Dataset : null, id);
    }

    internal (string Project, string Dataset, string Table)? Resolve(string[] path)
    {
        if (path.Length is < 1 or > 3) return null;
        var table = path[^1];
        var dataset = path.Length > 1 ? path[^2] : Dataset;
        var project = path.Length > 2 ? path[^3] : Project;
        if (!BqNames.IsProject(project) || !BqNames.IsDataset(dataset) || !BqNames.IsTable(table) ||
            string.Equals(dataset, "_SESSION", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(dataset, "INFORMATION_SCHEMA", StringComparison.OrdinalIgnoreCase)) return null;
        return (project!, dataset!, table);
    }
}

/// <summary>A request-scoped table reader. The caller holds the snapshot lease scope. Never hydrate
/// metadata or construct index lookup arrays on a background hint request.</summary>
internal sealed partial class GoogleSqlHintCatalog(BigQueryLookup? lookup, Func<GoogleSqlHintContext> readContext,
    Func<DatabaseIndex, bool> current, QueryHintBuilder facts, CancellationToken token)
{
    private readonly Dictionary<GoogleSqlTableReference, Source> sources = new(ReferenceEqualityComparer.Instance);
    private readonly HashSet<DatabaseIndex> reads = new(ReferenceEqualityComparer.Instance);
    private readonly Dictionary<(string Project, string Dataset, string Table, string Kind), (Relation?, Value)> owners = [];
    private GoogleSqlHintContext? context;
    private int visits = 250_000;
    private const int MaxSources = 64;
    private static readonly Value Missing = new(null, null, Reason: "incompleteMetadata");
    private static readonly Value Ambiguous = new(null, null, Reason: "ambiguous");
    private static readonly Value Budget = new(null, null, Reason: "budget");

    private sealed record Source(string? Alias, Relation? Relation, Value Fallback);
    private sealed record Relation(DatabaseIndex Read, ObjectTable Objects, int Owner, string[] Path)
    {
        internal Dictionary<string, Value>? Columns;
        internal bool CheckedSchema, CheckedStar;
        internal BigQuerySchema? Schema;
        internal Star? Star;
    }
    internal sealed record Star(QueryHintProjection Projection, HashSet<string> Names);

    internal void CheckContext()
    {
        token.ThrowIfCancellationRequested();
        if (context is not null && context != readContext() || reads.Any(read => !current(read)))
            throw new RequestException("STALE", "The query analysis context changed.");
    }

    private Source Find(GoogleSqlTableReference table)
    {
        if (sources.TryGetValue(table, out var source)) return source;
        if (sources.Count >= MaxSources) return new(null, null, Budget);
        sources.Add(table, source = Read(table));
        return source;
    }

    internal Value Column(GoogleSqlTableReference table, string? qualifier, string column)
    {
        if (!BqNames.IsColumn(column)) return Unsupported;
        var source = Find(table);
        if (source.Relation is not { } relation) return source.Fallback;
        var key = Key(column);
        if (qualifier is not null && Key(qualifier) != source.Alias) return Unresolved;
        if (qualifier is null && key == source.Alias) return Ambiguous;
        if (relation.Columns is null)
        {
            if (!Visit(relation.Objects.Count)) return Budget;
            relation.Columns = ReadColumns(relation);
        }
        return relation.Columns.GetValueOrDefault(key, source.Fallback);
    }

    internal Star? Wildcard(GoogleSqlTableReference table, bool preview)
    {
        var source = Find(table);
        if (source.Relation is not { } relation)
        {
            facts.Incomplete(source.Fallback.Reason);
            return null;
        }
        if (!relation.CheckedStar)
        {
            relation.CheckedStar = true;
            relation.Star = ReadStar(relation, preview);
        }
        return relation.Star;
    }

    // A flattened list cannot prove completeness. Keep the projection specific to this path
    // even when another table has exactly the same structured metadata.
    private Star? ReadStar(Relation relation, bool preview)
    {
        if (ReadSchema(relation) is not { PathsComplete: true, Fields: { Length: > 0 } fields } ||
            !Visit(fields.Length)) return null;
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        List<string> columns = [];
        List<string?>? types = preview ? [] : null;
        foreach (var field in fields)
        {
            token.ThrowIfCancellationRequested();
            if (field.Parent != -1) continue;
            if (!VisibleColumn(field.Name) || !names.Add(field.Name)) return null;
            if (columns.Count == QueryHintBuilder.MaxItems) { facts.Incomplete("budget"); return null; }
            columns.Add(field.Name);
            types?.Add(PreviewType(field));
        }
        return columns.Count == 0 ? null : new(new(relation.Path, [.. columns], types?.ToArray()), names);
    }

    internal static bool VisibleColumn(string name) => BqNames.IsColumn(name) && QueryHintRequest.SafeLabel(name) &&
        name.ToUpperInvariant() is not ("_PARTITIONTIME" or "_PARTITIONDATE" or "_TABLE_SUFFIX" or "_FILE_NAME" or
            "_CHANGE_TYPE" or "_CHANGE_TIMESTAMP" or "_CHANGE_SEQUENCE_NUMBER" or "_ROW_TIMESTAMP");

    private static string? PreviewType(Search.BigQueryField field)
    {
        // The name and its position can be known even if a missing mode leaves ARRAY status unknown.
        if (field.Mode is null || field.Type is null) return null;
        var type = field.Type switch
        {
            "RECORD" or "STRUCT" => "STRUCT",
            "FLOAT" => "FLOAT64",
            "RANGE" when field.RangeElement is "DATE" or "DATETIME" or "TIMESTAMP" => "RANGE<" + field.RangeElement + ">",
            _ => Scalar(field.Type)
        };
        return type is not null && field.Mode == "REPEATED" ? "ARRAY<" + type + ">" : type;
    }

    private Source Read(GoogleSqlTableReference table)
    {
        if (lookup is null) return new(null, null, Unresolved);
        if (Path(table.Name) is not { } parts) return new(null, null, Unsupported);
        context ??= readContext();
        if (context.Resolve(parts) is not { } path) return new(null, null, Unresolved);
        var alias = table.Alias is { } explicitAlias ? Identifier(explicitAlias.Alias) : path.Table;
        if (alias is null) return new(null, null, Unsupported);
        var (relation, fallback) = FindOwner(path, "table");
        return new(Key(alias), relation, fallback);
    }

    // A payload can be shared by multiple owners. Verify each exact path and kind separately,
    // caching successes and misses across projections, joins and positional routine calls.
    private (Relation? Relation, Value Fallback) FindOwner((string Project, string Dataset, string Table) path, string kind)
    {
        var key = (path.Project, path.Dataset, path.Table, kind);
        if (owners.TryGetValue(key, out var cached)) return cached;
        if (owners.Count >= MaxSources) return (null, Budget);
        return owners[key] = ReadOwner(path, kind);
    }

    private (Relation?, Value) ReadOwner((string Project, string Dataset, string Table) path, string kind)
    {
        if (lookup is null || lookup.ExactHintDataset(path.Project, path.Dataset) is not { } read || !current(read)) return (null, Missing);
        reads.Add(read);
        var (objects, details, namesHot, childrenHot) = lookup.LeaseDatasetForFormatCatalog(read);
        if (!namesHot || !childrenHot || details is null)
        {
            if (lookup.LeasedColdTiers(read, IndexLedgerTier.Names | IndexLedgerTier.Children) != IndexLedgerTier.None)
                facts.Cold(path.Project, path.Dataset);
            return (null, Missing);
        }

        if (!Visit(objects.Count)) return (null, Budget);
        var owner = -1;
        for (var at = 0; at < objects.Count; at++)
        {
            if ((at & 255) == 0) token.ThrowIfCancellationRequested();
            var candidate = objects.Kind(at);
            if (kind == "table" ? candidate is not ("bqTable" or "bqView" or "bqMaterializedView" or "bqExternalTable")
                : candidate != "bqRoutine") continue;
            if (objects.Name(at) != path.Table) continue;
            if (owner >= 0 || kind == "table" && candidate != "bqTable") return (null, Ambiguous);
            owner = at;
        }
        if (owner < 0 || kind != "table" && objects.Subtype(owner) != kind || details.ShardGroups.ContainsKey(owner) ||
            details.Of(owner) is not { Detailed: true, Whole: true, ColumnsCut: false, Stale: false, Unconfirmed: false, PutBack: false })
            return (null, Missing);

        return (new Relation(read, objects, owner, [path.Project, path.Dataset, path.Table]), Missing);
    }

    private bool Visit(int count)
    {
        if (count <= visits) { visits -= count; return true; }
        facts.Incomplete("budget");
        return false;
    }

    private Dictionary<string, Value> ReadColumns(Relation relation)
    {
        var (objects, owner) = (relation.Objects, relation.Owner);
        Dictionary<string, Value> columns = new(StringComparer.Ordinal);
        for (var at = 0; at < objects.Count; at++)
        {
            if ((at & 255) == 0) token.ThrowIfCancellationRequested();
            if (objects.Parent(at) != owner || objects.Kind(at) != "bqColumn") continue;
            var name = objects.Name(at);
            if (!BqNames.IsColumn(name)) continue; // Includes dotted nested paths.
            var key = Key(name);
            var type = objects.Subtype(at) is null && objects.Typed(at)?.TypeName is { } text ? ColumnType(text) : null;
            // The flattened Nullable bit cannot distinguish raw mode, unknown mode or repeated element mode.
            var value = type is null ? Missing : new Value(type, null, "index", "incompleteMetadata");
            if (!columns.TryAdd(key, value)) columns[key] = Ambiguous;
        }
        return columns;
    }

    private static string? ColumnType(string text)
    {
        var open = text.IndexOf('(');
        if (open < 0) return Scalar(text);
        if (!text.EndsWith(')') || open >= text.Length - 2 || text.Length > 64 ||
            text.AsSpan(open + 1, text.Length - open - 2).ContainsAnyExcept("0123456789, ")) return null;
        return Scalar(text[..open]) is "STRING" or "BYTES" or "NUMERIC" or "BIGNUMERIC" ? Scalar(text[..open]) : null;
    }

    private static string[]? Path(GoogleSqlNameNode name)
    {
        if (name.Segments.Count is < 1 or > 3) return null;
        var path = new string[name.Segments.Count];
        for (int at = 0; at < path.Length; at++)
        {
            var segment = name.Segments[at];
            if (segment.Tokens.Count == 1)
            {
                var part = segment.Tokens[0];
                if (part.Kind == GoogleSqlTokenKind.BacktickIdentifier && path.Length == 1 && !part.Text.Contains('\\'))
                {
                    // A fully quoted path can contain a domain-scoped project with dots.
                    var pieces = part.Text[1..^1].Split('.');
                    return pieces.Length <= 3 ? pieces : [string.Join('.', pieces[..^2]), pieces[^2], pieces[^1]];
                }
                var label = Identifier(part) ?? (part.Kind == GoogleSqlTokenKind.Word && part.Role == GoogleSqlTokenRole.FunctionName
                    ? part.Text : null);
                if (label is not { } value) return null;
                path[at] = value;
            }
            else
            {
                if (at != 0 || segment.Tokens.Any(t => t.Kind is not (GoogleSqlTokenKind.Word or
                    GoogleSqlTokenKind.NumberLiteral or GoogleSqlTokenKind.Minus))) return null;
                var text = segment.Text;
                if (text.Length != segment.Span.Length) return null;
                path[at] = text;
            }
        }
        return path;
    }
}
