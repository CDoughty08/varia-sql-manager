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
            string.Equals(dataset, "_SESSION", StringComparison.OrdinalIgnoreCase)) return null;
        return (project!, dataset!, table);
    }
}

/// <summary>A request-scoped single-table reader. The caller holds the snapshot lease scope. Never hydrate
/// metadata or construct index lookup arrays on a background hint request.</summary>
internal sealed class GoogleSqlHintCatalog(BigQueryLookup? lookup, Func<GoogleSqlHintContext> readContext,
    Func<DatabaseIndex, bool> current, QueryHintBuilder facts, CancellationToken token, QueryHintRequest request)
{
    private readonly Dictionary<GoogleSqlNameNode, Source> sources = new(ReferenceEqualityComparer.Instance);
    private readonly HashSet<DatabaseIndex> reads = new(ReferenceEqualityComparer.Instance);
    private GoogleSqlHintContext? context;
    private int visits = 250_000;
    private int remainingBytes = BigQueryMetadata.MaxBytes;
    private readonly Dictionary<BigQueryMetadata, int?> counts = new(ReferenceEqualityComparer.Instance);
    private readonly bool countsRequested = request.Families.Contains("objectColumns");
    private readonly bool inferColumns = request.Schema || request.Families.Any(id => id is "outputType" or "nullability");
    private const int MaxSources = 64;
    private static readonly Value Missing = new(null, null, Reason: "incompleteMetadata");
    private static readonly Value Ambiguous = new(null, null, Reason: "ambiguous");
    private static readonly Value Budget = new(null, null, Reason: "budget");

    private sealed record Source(string? Alias, Dictionary<string, Value>? Columns, Value Fallback, QueryHintObject? Object = null);

    internal void CheckContext()
    {
        token.ThrowIfCancellationRequested();
        if (context is not null && context != readContext() || reads.Any(read => !current(read)))
            throw new RequestException("STALE", "The query analysis context changed.");
    }

    internal Value Column(GoogleSqlTableReference table, string? qualifier, string column)
    {
        if (!BqNames.IsColumn(column)) return Unsupported;
        var source = Find(table.Name, table.Alias?.Alias);
        if (source.Columns is null) return source.Fallback;
        var key = Key(column);
        if (qualifier is not null && Key(qualifier) != source.Alias) return Unresolved;
        if (qualifier is null && key == source.Alias) return Ambiguous;
        return source.Columns.GetValueOrDefault(key, source.Fallback);
    }

    internal QueryHintObject? Inspect(GoogleSqlNameNode name, GoogleSqlToken? alias = null, string? routine = null)
    {
        var source = Find(name, alias, routine);
        if (source.Object is null) facts.Incomplete(source.Fallback.Reason);
        return source.Object;
    }

    private Source Find(GoogleSqlNameNode name, GoogleSqlToken? alias, string? routine = null)
    {
        if (sources.TryGetValue(name, out var source)) return source;
        if (sources.Count >= MaxSources) return new(null, null, Budget);
        sources.Add(name, source = Read(name, alias, routine));
        return source;
    }

    private Source Read(GoogleSqlNameNode nameNode, GoogleSqlToken? writtenAlias, string? routine)
    {
        if (lookup is null) return new(null, null, Unresolved);
        if (Path(nameNode) is not { } parts || routine is not null && (parts.Length < 2 || !BqNames.IsRoutine(parts[^1])))
            return new(null, null, Unsupported);
        context ??= readContext();
        if (context.Resolve(parts) is not { } path) return new(null, null, Unresolved);
        var alias = writtenAlias is null ? path.Table : Identifier(writtenAlias);
        if (alias is null) return new(null, null, Unsupported);
        if (lookup.ExactHintDataset(path.Project, path.Dataset) is not { } read || !current(read)) return new(null, null, Missing);
        reads.Add(read);
        var (objects, details, namesHot, childrenHot) = lookup.LeaseDatasetForFormatCatalog(read);
        if (!namesHot || !childrenHot || details is null)
        {
            if (lookup.LeasedColdTiers(read, IndexLedgerTier.Names | IndexLedgerTier.Children) != IndexLedgerTier.None)
                facts.Cold(path.Project, path.Dataset);
            return new(null, null, Missing);
        }

        // Bound total work across the script, including many references into the same large dataset.
        if (objects.Count > visits / 2) return new(null, null, Budget);
        visits -= objects.Count * 2;
        var owner = -1;
        for (var at = 0; at < objects.Count; at++)
        {
            if ((at & 255) == 0) token.ThrowIfCancellationRequested();
            if (objects.Name(at) != path.Table ||
                (routine is not null ? objects.Kind(at) != "bqRoutine" : objects.Kind(at) is not ("bqTable" or "bqView"))) continue;
            if (owner >= 0) return new(null, null, Ambiguous);
            owner = at;
        }
        if (owner < 0 || details.ShardGroups.ContainsKey(owner) || details.Of(owner) is not
            { Detailed: true, Whole: true, ColumnsCut: false, Stale: false, Unconfirmed: false, PutBack: false })
            return new(null, null, Missing);

        if (routine is not null && (routine == "expression" ? objects.Subtype(owner) is not ("scalar" or "aggregate")
            : objects.Subtype(owner) != routine)) return new(null, null, Unsupported);
        var kind = objects.Kind(owner) switch { "bqTable" => "table", "bqView" => "view", _ => "routine" };
        var target = new QueryHintObject([path.Project, path.Dataset, path.Table], kind, writtenAlias is null ? null : alias);
        if (kind != "routine" && countsRequested)
        {
            var metadata = lookup.HintMetadata(read, objects, owner, current);
            if (metadata is not null) target = target with { Columns = Count(metadata) };
            if (target.Columns is null) facts.Incomplete("incompleteMetadata");
        }
        if (kind != "table" || !inferColumns) return new(Key(alias), null, Missing, target);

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
        return new(Key(alias), columns, Missing, target);
    }

    // Decoding every owner of a wide join can dwarf a background pass. Charge the
    // uncompressed size across the request and retain only one count per distinct owner.
    private int? Count(BigQueryMetadata metadata)
    {
        if (counts.TryGetValue(metadata, out var count)) return count;
        if (metadata.DecodedBytes > remainingBytes) { facts.Incomplete("budget"); return null; }
        remainingBytes -= metadata.DecodedBytes;
        token.ThrowIfCancellationRequested();
        var schema = metadata.Read();
        token.ThrowIfCancellationRequested();
        return counts[metadata] = schema.PathsComplete ? schema.Fields!.Count(f => f.Parent == -1) : null;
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
