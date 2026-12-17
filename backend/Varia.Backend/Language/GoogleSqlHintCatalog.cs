using Varia.Backend.BigQuery;
using Varia.Backend.Search;
using static Varia.Backend.Language.GoogleSqlQueryHints;

namespace Varia.Backend.Language;

/// <summary>Only a path whose effective defaults and temporary shadowing are known may reach a persistent
/// index entry. A fully qualified path needs neither. Recheck the session before returning dependent facts.</summary>
internal sealed record GoogleSqlHintContext(string? Project, string? Dataset, string? SessionEpoch, bool MayHaveTempTables)
{
    internal static GoogleSqlHintContext Capture(LanguageContext context, string? project, BigQueryTabSession? session)
    {
        if (session is null) return new(project, context.Dataset, null, false);
        var epoch = session.StableHintEpoch();
        var id = session.Id;
        if (session.Connection.Id != context.ConnectionId || epoch is null ||
            session.DefaultProjectSet && session.DefaultProject != project || epoch != session.StableHintEpoch())
            return new(null, null, epoch, true);
        // The temp list can omit tables from jobs before adoption, incomplete child listings or a capped list.
        // Until the session can prove its history complete, only a tab without a session can use one-part names.
        return new(project, context.Dataset, epoch, id is not null);
    }

    internal (string Project, string Dataset, string Table)? Resolve(string[] path)
    {
        if (path.Length is < 1 or > 3 || path.Length == 1 && MayHaveTempTables) return null;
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
    private readonly Dictionary<GoogleSqlNameNode, Source> sources = new(ReferenceEqualityComparer.Instance);
    private readonly Dictionary<BigQuerySchema, Shape> decoded = new(ReferenceEqualityComparer.Instance);
    private readonly HashSet<DatabaseIndex> reads = new(ReferenceEqualityComparer.Instance);
    private readonly Dictionary<(string Project, string Dataset, string Table, bool Routine), (Relation? Relation, Value Fallback)> owners = [];
    private readonly Dictionary<BigQuerySchema, int> counts = new(ReferenceEqualityComparer.Instance);
    private readonly bool countsRequested = request.Families.Contains("objectColumns");
    // Keep the original session snapshot for the stale check. Only the script copy follows SET.
    private GoogleSqlHintContext? context, script;
    private GoogleSqlHintContext Snapshot => context ??= readContext();
    private GoogleSqlHintContext Defaults => script ?? Snapshot;
    internal void SetDataset(string? dataset) => script = Defaults with { Dataset = dataset };
    internal void SetProject(string? project, bool reset) =>
        script = Defaults with { Project = reset ? Snapshot.Project : project };
    private int visits = 250_000;
    private const int MaxSources = 64;
    private static readonly Value Missing = new(null, null, Reason: "incompleteMetadata");
    private static readonly Value Ambiguous = new(null, null, Reason: "ambiguous");
    private static readonly Value Budget = new(null, null, Reason: "budget");

    private sealed record Source(Relation? Relation, Value Fallback);
    private sealed record Shape(Dictionary<string, Value>? Columns, Value Fallback, bool Complete = false);
    private sealed record Relation(DatabaseIndex Read, ObjectTable Objects, int Owner, string[] Path, bool HasMetadata)
    {
        internal Shape? Shape;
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

    private Source Find(GoogleSqlNameNode name)
    {
        if (sources.TryGetValue(name, out var source)) return source;
        // Limit syntax nodes separately. Repeated aliases can share a single verified owner.
        if (sources.Count >= QueryHintBuilder.MaxItems) return new(null, Budget);
        sources.Add(name, source = Read(name));
        return source;
    }

    internal Value Column(GoogleSqlNameNode table, string column)
    {
        if (!BqNames.IsColumn(column)) return Unsupported;
        var shape = Columns(table);
        return shape.Columns?.GetValueOrDefault(Key(column), shape.Fallback) ?? shape.Fallback;
    }

    private Shape Columns(GoogleSqlNameNode table)
    {
        var source = Find(table);
        if (source.Relation is not { } relation) return new(null, source.Fallback);
        if (relation.Shape is { } known) return known;
        // Only a legacy snapshot can use flattened display types. A refused structured read
        // (including budget exhaustion) must not fall through to weaker evidence.
        if (!relation.HasMetadata)
            return relation.Shape = Visit(relation.Objects.Count) ? ReadColumns(relation) : new(null, Budget);
        if (ReadSchema(relation) is not { } schema) return relation.Shape = new(null, Missing);
        if (!decoded.TryGetValue(schema, out var shape)) decoded.Add(schema, shape = Structured(schema));
        return relation.Shape = shape;
    }

    internal Star? Wildcard(GoogleSqlTableReference table, bool preview, bool conversions)
    {
        var source = Find(table.Name);
        if (source.Relation is not { } relation)
        {
            facts.Incomplete(source.Fallback.Reason);
            return null;
        }
        if (!relation.CheckedStar)
        {
            relation.CheckedStar = true;
            relation.Star = ReadStar(relation, preview, conversions);
        }
        return relation.Star;
    }

    // A flattened list cannot prove completeness. Keep the projection specific to this path
    // even when another table has exactly the same structured metadata.
    private Star? ReadStar(Relation relation, bool preview, bool conversions)
    {
        if (ReadSchema(relation) is not { PathsComplete: true, Fields: { Length: > 0 } fields } ||
            !Visit(fields.Length)) return null;
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        List<string> columns = [];
        List<string?>? types = preview ? [] : null;
        List<QueryHintType?>? dataTypes = conversions ? [] : null;
        foreach (var field in fields)
        {
            token.ThrowIfCancellationRequested();
            if (field.Parent != -1) continue;
            if (!VisibleColumn(field.Name) || !names.Add(field.Name)) return null;
            if (columns.Count == QueryHintBuilder.MaxItems) { facts.Incomplete("budget"); return null; }
            columns.Add(field.Name);
            var type = preview || conversions ? PreviewType(field) : null;
            types?.Add(type);
            // Reading a table column yields an expression without parameterized facets.
            // A missing mode cannot distinguish a scalar from a repeated field.
            dataTypes?.Add(field.Mode is "REQUIRED" or "NULLABLE" &&
                type is "INT64" or "FLOAT64" or "NUMERIC" or "BIGNUMERIC" or "STRING" or "BYTES"
                ? new(type) : null);
        }
        return columns.Count == 0 ? null : new(new(relation.Path, [.. columns], types?.ToArray(), dataTypes?.ToArray()), names);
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

    // A differently cased non-ASCII name can veto an alias or an exclusion,
    // but cannot prove a positive binding. Index these names only on demand.
    private readonly Dictionary<object, HashSet<string>> folded = new(ReferenceEqualityComparer.Instance);

    internal bool CaseVariant<T>(Dictionary<string, T> columns, string name)
    {
        if (name.All(char.IsAscii) || columns.ContainsKey(name)) return false;
        if (!folded.TryGetValue(columns, out var names))
        {
            if (!Visit(columns.Count)) return true;
            folded.Add(columns, names = new(columns.Keys, StringComparer.OrdinalIgnoreCase));
        }
        return names.Contains(name);
    }

    // An absent mode can leave a known RECORD or JSON column without a usable
    // type. Its name still prevents a unique interpretation of a qualified path.
    internal bool PathCollision(Dictionary<string, Value> columns, string name) =>
        CaseVariant(columns, name) ||
        columns.TryGetValue(Key(name), out var field) && field.Type is null or "STRUCT" or "JSON";

    internal bool PathCollision(GoogleSqlNameNode table, string name) =>
        Columns(table).Columns is { } columns && PathCollision(columns, name);

    internal bool Excludes(GoogleSqlNameNode table, string name) =>
        Columns(table) is { Complete: true, Columns: { } columns } && !columns.ContainsKey(Key(name)) && !CaseVariant(columns, name);

    internal BigQuerySchema? Routine(GoogleSqlNameNode name) => ReviewDetail(name, "scalar")?.Schema;

    internal QueryHintObject? Inspect(GoogleSqlNameNode name, GoogleSqlToken? alias = null, string? routine = null)
    {
        var label = alias is null ? null : Identifier(alias);
        if (alias is not null && label is null || Path(name) is not { } parts ||
            routine is not null && (parts.Length < 2 || !BqNames.IsRoutine(parts[^1]) ||
                routine == "expression" && BuiltInPath(parts))) return null;
        if (Defaults.Resolve(parts) is not { } path) { facts.Incomplete("unresolved"); return null; }
        var (relation, fallback) = FindOwner(path, routine ?? "relation");
        if (relation is null)
        {
            facts.Incomplete(fallback.Reason);
            return null;
        }
        var kind = relation.Objects.Kind(relation.Owner) switch { "bqTable" => "table", "bqView" => "view", _ => "routine" };
        int? columns = null;
        if (kind != "routine" && countsRequested)
        {
            if (ReadSchema(relation) is { PathsComplete: true, Fields: { } fields } schema)
            {
                if (counts.TryGetValue(schema, out var count)) columns = count;
                else if (Visit(fields.Length)) columns = counts[schema] = fields.Count(f => f.Parent == -1);
            }
            else facts.Incomplete("incompleteMetadata");
        }
        return new(relation.Path, kind, label, columns);
    }

    private Source Read(GoogleSqlNameNode table)
    {
        if (lookup is null) return new(null, Unresolved);
        if (Path(table) is not { } parts) return new(null, Unsupported);
        if (Defaults.Resolve(parts) is not { } path) return new(null, Unresolved);
        var (relation, fallback) = FindOwner(path, "table");
        return new(relation, fallback);
    }

    // A payload can be shared by multiple owners. Verify each exact path and kind separately,
    // caching successes and misses across projections, joins and positional routine calls.
    private (Relation? Relation, Value Fallback) FindOwner((string Project, string Dataset, string Table) path, string kind)
    {
        var routine = kind is not ("table" or "relation");
        var key = (path.Project, path.Dataset, path.Table, routine);
        if (!owners.TryGetValue(key, out var cached))
        {
            if (owners.Count >= MaxSources) return (null, Budget);
            owners.Add(key, cached = ReadOwner(path, routine));
        }
        // An inspected view cannot lend a table a projection, column type or key. Likewise,
        // verifying a routine as an expression does not prove a scalar or procedure signature.
        if (cached.Relation is not { } relation) return cached;
        if (kind == "table" && relation.Objects.Kind(relation.Owner) != "bqTable") return (null, Ambiguous);
        if (routine)
        {
            var subtype = relation.Objects.Subtype(relation.Owner);
            if (kind == "expression" ? subtype is not ("scalar" or "aggregate") : subtype != kind) return (null, Missing);
        }
        return cached;
    }

    private (Relation?, Value) ReadOwner((string Project, string Dataset, string Table) path, bool routine)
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
            if (!routine ? candidate is not ("bqTable" or "bqView" or "bqMaterializedView" or "bqExternalTable")
                : candidate != "bqRoutine") continue;
            if (objects.Name(at) != path.Table) continue;
            if (owner >= 0 || !routine && candidate is not ("bqTable" or "bqView")) return (null, Ambiguous);
            owner = at;
        }
        if (owner < 0 || details.ShardGroups.ContainsKey(owner) ||
            details.Of(owner) is not { Detailed: true, Whole: true, ColumnsCut: false, Stale: false, Unconfirmed: false, PutBack: false })
            return (null, Missing);

        return (new Relation(read, objects, owner, [path.Project, path.Dataset, path.Table], details.Metadata.ContainsKey(owner)), Missing);
    }

    private bool Visit(int count)
    {
        if (count <= visits) { visits -= count; return true; }
        facts.Incomplete("budget");
        return false;
    }

    private Shape ReadColumns(Relation relation)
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
        return new(columns, Missing);
    }

    private Shape Structured(BigQuerySchema schema)
    {
        if (!schema.PathsComplete || schema.Fields is not { } fields)
            return new(null, schema.Gaps.HasFlag(BigQueryPathGaps.Ambiguous) ? Ambiguous : Missing);
        if (!Visit(fields.Length)) return new(null, Budget);
        var columns = new Dictionary<string, Value>(StringComparer.Ordinal);
        var records = new Dictionary<string, Value>?[fields.Length];
        for (var i = 0; i < fields.Length; i++)
        {
            token.ThrowIfCancellationRequested();
            var field = fields[i];
            var parent = field.Parent == -1 ? columns : field.Parent >= 0 && field.Parent < i ? records[field.Parent] : null;
            if (parent is null) continue;
            if (!BqNames.IsColumn(field.Name)) return new(null, Missing);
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
            if (!parent.TryAdd(Key(field.Name), value)) return new(null, Ambiguous);
        }
        return new(columns, Missing, Complete: true);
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
