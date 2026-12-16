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

/// <summary>A request-scoped catalog reader. The caller holds the snapshot lease scope. Never hydrate
/// metadata or construct index lookup arrays on a background hint request.</summary>
internal sealed partial class GoogleSqlHintCatalog(BigQueryLookup? lookup, Func<GoogleSqlHintContext> readContext,
    Func<DatabaseIndex, bool> current, QueryHintBuilder facts, CancellationToken token, QueryHintRequest request)
{
    private readonly Dictionary<GoogleSqlNameNode, Owner> sources = new(ReferenceEqualityComparer.Instance);
    private readonly Dictionary<(string Project, string Dataset, string Name, bool Routine), Owner> owners = [];
    private readonly bool countsRequested = request.Families.Contains("objectColumns");
    private readonly Dictionary<BigQueryMetadata, int?> counts = new(ReferenceEqualityComparer.Instance);
    private int remainingBytes = BigQueryMetadata.MaxBytes;
    private readonly Dictionary<BigQueryMetadata, BigQuerySchema> schemas = new(ReferenceEqualityComparer.Instance);
    private readonly Dictionary<BigQueryMetadata, Source> decoded = new(ReferenceEqualityComparer.Instance);
    private int remainingFields = 8192;
    private readonly HashSet<DatabaseIndex> reads = new(ReferenceEqualityComparer.Instance);
    private GoogleSqlHintContext? context;
    private int visits = 250_000;
    private const int MaxSources = 64;
    private static readonly Value Missing = new(null, null, Reason: "incompleteMetadata");
    private static readonly Value Ambiguous = new(null, null, Reason: "ambiguous");
    private static readonly Value Budget = new(null, null, Reason: "budget");

    private sealed record Source(BigQuerySchema? Routine, Dictionary<string, Value>? Columns, Value Fallback, bool Complete = false);

    internal void CheckContext()
    {
        token.ThrowIfCancellationRequested();
        if (context is not null && context != readContext() || reads.Any(read => !current(read)))
            throw new RequestException("STALE", "The query analysis context changed.");
    }

    internal Value Column(GoogleSqlNameNode table, string column)
    {
        if (!BqNames.IsColumn(column)) return Unsupported;
        var source = SourceOf(table, routine: false);
        return source.Columns?.GetValueOrDefault(Key(column), source.Fallback) ?? source.Fallback;
    }

    internal bool Excludes(GoogleSqlNameNode table, string name) =>
        SourceOf(table, routine: false) is { Complete: true, Columns: { } columns } && !columns.ContainsKey(Key(name));

    internal BigQuerySchema? Routine(GoogleSqlNameNode name) =>
        Path(name) is { Length: >= 2 } parts && !(parts.Length == 2 && Key(parts[0]) == "SAFE")
            ? SourceOf(name, routine: true).Routine : null;

    // Inspection can be requested without inference. Cache the verified owner first, then decode
    // types lazily. A repeated object label must not bind a view as a table or a procedure as a UDF.
    private sealed record Owner(Value Fallback, ObjectTable? Objects = null, int Index = -1, string[]? Path = null,
        BigQueryMetadata? Metadata = null)
    {
        internal Source? Bound;
    }

    internal QueryHintObject? Inspect(GoogleSqlNameNode name, GoogleSqlToken? alias = null, string? routine = null)
    {
        var label = alias is null ? null : Identifier(alias);
        if (alias is not null && label is null) return null;
        var owner = OwnerOf(name, routine is not null);
        if (owner.Objects is not { } objects || owner.Path is not { } path)
        {
            facts.Incomplete(owner.Fallback.Reason);
            return null;
        }
        var kind = objects.Kind(owner.Index) switch { "bqTable" => "table", "bqView" => "view", _ => "routine" };
        if (routine is not null && (routine == "expression" ? objects.Subtype(owner.Index) is not ("scalar" or "aggregate") ||
            Path(name) is [var prefix, _] && Key(prefix) == "SAFE" : objects.Subtype(owner.Index) != routine)) return null;
        int? columns = null;
        if (kind != "routine" && countsRequested)
        {
            if (owner.Metadata is { } payload) columns = Count(payload);
            if (columns is null) facts.Incomplete("incompleteMetadata");
        }
        return new(path, kind, label, columns);
    }

    private int? Count(BigQueryMetadata payload)
    {
        if (counts.TryGetValue(payload, out var count)) return count;
        if (payload.DecodedBytes > remainingBytes) { facts.Incomplete("budget"); return null; }
        remainingBytes -= payload.DecodedBytes;
        var schema = Schema(payload);
        token.ThrowIfCancellationRequested();
        return counts[payload] = schema is { PathsComplete: true, Fields: { } fields } ? fields.Count(f => f.Parent == -1) : null;
    }

    private Owner OwnerOf(GoogleSqlNameNode name, bool routine)
    {
        if (sources.TryGetValue(name, out var owner)) return owner;
        if (sources.Count >= QueryHintBuilder.MaxItems) return new(Budget);
        sources.Add(name, owner = Read(name, routine));
        return owner;
    }

    private Owner Read(GoogleSqlNameNode table, bool routine)
    {
        if (lookup is null) return new(Unresolved);
        if (Path(table) is not { } parts || routine && (parts.Length < 2 || !BqNames.IsRoutine(parts[^1]))) return new(Unsupported);
        context ??= readContext();
        if (context.Resolve(parts) is not { } path) return new(Unresolved);

        // Repeated mentions retain their own spans and aliases, but share the same exact
        // catalog probe. Count distinct lookups against the scan budget, not syntax nodes.
        var key = (path.Project, path.Dataset, path.Table, routine);
        if (owners.TryGetValue(key, out var known)) return known;
        if (owners.Count >= MaxSources) return new(Budget);
        return owners[key] = Probe(lookup, path, routine);
    }

    private Owner Probe(BigQueryLookup index, (string Project, string Dataset, string Table) path, bool routine)
    {
        if (index.ExactHintDataset(path.Project, path.Dataset) is not { } read || !current(read)) return new(Missing);
        reads.Add(read);
        var (objects, details, namesHot, childrenHot) = index.LeaseDatasetForFormatCatalog(read);
        if (!namesHot || !childrenHot || details is null)
        {
            if (index.LeasedColdTiers(read, IndexLedgerTier.Names | IndexLedgerTier.Children) != IndexLedgerTier.None)
                facts.Cold(path.Project, path.Dataset);
            return new(Missing);
        }

        // Bound total work across the script, including many references into the same large dataset.
        if (objects.Count > visits / 2) return new(Budget);
        visits -= objects.Count * 2;
        var owner = -1;
        for (var at = 0; at < objects.Count; at++)
        {
            if ((at & 255) == 0) token.ThrowIfCancellationRequested();
            if (objects.Name(at) != path.Table || (routine ? objects.Kind(at) != "bqRoutine" :
                objects.Kind(at) is not ("bqTable" or "bqView" or "bqMaterializedView" or "bqExternalTable"))) continue;
            if (owner >= 0 || objects.Kind(at) is not ("bqTable" or "bqView" or "bqRoutine")) return new(Ambiguous);
            owner = at;
        }
        if (owner < 0 || details.ShardGroups.ContainsKey(owner) || details.Of(owner) is not
            { Detailed: true, Whole: true, ColumnsCut: false, Stale: false, Unconfirmed: false, PutBack: false })
            return new(Missing);

        return new(Missing, objects, owner, [path.Project, path.Dataset, path.Table],
            index.HintMetadata(read, objects, owner, current));
    }

    private Source SourceOf(GoogleSqlNameNode name, bool routine)
    {
        var owner = OwnerOf(name, routine);
        return owner.Bound ??= Bind(owner, routine);
    }

    private Source Bind(Owner held, bool routine)
    {
        if (held.Objects is not { } objects) return new(null, null, held.Fallback);
        var owner = held.Index;
        if (routine ? objects.Kind(owner) != "bqRoutine" || objects.Subtype(owner) != "scalar" : objects.Kind(owner) != "bqTable")
            return new(null, null, Unsupported);
        if (held.Metadata is { } metadata)
        {
            if (decoded.TryGetValue(metadata, out var saved)) return saved;
            if (Schema(metadata) is not { } schema) return new(null, null, Budget);
            var source = routine ? new Source(schema, null, Missing) : Structured(schema);
            decoded.Add(metadata, source);
            return source;
        }
        if (routine) return new(null, null, Missing);

        // Legacy snapshots prove individual display types only, never structure or raw modes.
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
        return new(null, columns, Missing);
    }

    // Inspection, inference and key/argument review share the same eight-payload limit. Each hot
    // Children entry expands to at most 2 MiB and is decoded once per request.
    private BigQuerySchema? Schema(BigQueryMetadata value)
    {
        if (schemas.TryGetValue(value, out var cached)) return cached;
        if (schemas.Count >= 8) { facts.Incomplete("budget"); return null; }
        token.ThrowIfCancellationRequested();
        return schemas[value] = value.Read();
    }

    private Source Structured(BigQuerySchema schema)
    {
        if (!schema.PathsComplete || schema.Fields is not { } fields)
            return new(null, null, schema.Gaps.HasFlag(BigQueryPathGaps.Ambiguous) ? Ambiguous : Missing);
        if (fields.Length > remainingFields) return new(null, null, Budget);
        remainingFields -= fields.Length;
        var columns = new Dictionary<string, Value>(StringComparer.Ordinal);
        var records = new Dictionary<string, Value>?[fields.Length];
        for (var i = 0; i < fields.Length; i++)
        {
            token.ThrowIfCancellationRequested();
            var field = fields[i];
            var parent = field.Parent == -1 ? columns : field.Parent >= 0 && field.Parent < i ? records[field.Parent] : null;
            if (parent is null) continue;
            if (!BqNames.IsColumn(field.Name)) return new(null, null, Missing);
            var value = Missing;
            if (field.Mode is "REQUIRED" or "NULLABLE" or "REPEATED")
            {
                var nullable = field.Mode == "NULLABLE";
                if (field.Type is "RECORD" or "STRUCT")
                {
                    var children = records[i] = new(StringComparer.Ordinal);
                    value = new("STRUCT", nullable, "index", Fields: children);
                }
                else if (field.Type is { } raw && (raw == "FLOAT" ? "FLOAT64" : Scalar(raw)) is { } type)
                {
                    var declared = GoogleSqlQueryHints.Parameters(type, field.MaxLength, field.Precision, field.Scale);
                    value = new(type, nullable, "index", Target: declared);
                }
                if (field.Mode == "REPEATED" && value.Type is not null)
                    value = ArrayOf(value, false, "index");
            }
            if (!parent.TryAdd(Key(field.Name), value)) return new(null, null, Ambiguous);
        }
        return new(null, columns, Missing, Complete: true);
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
                if (Identifier(part, callablePath: true) is not { } value) return null;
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
