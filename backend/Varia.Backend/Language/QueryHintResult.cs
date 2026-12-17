using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Varia.Backend.BigQuery;
using Varia.Backend.Protocol;

namespace Varia.Backend.Language;

// Only local evidence can originate here. Provider and execution supplements belong to the renderer.
internal sealed record QueryHintFacet<T>(T? Value, string? Evidence = null, string? Unknown = null);
internal sealed record QueryHintCapacity(object Size, string Unit);
internal sealed record QueryHintType(string Base, QueryHintCapacity? Capacity = null, byte? Precision = null, byte? Scale = null, string? Collation = null);
internal sealed record QueryHintObject(string[] Path, string Kind, string? Alias = null, int? Columns = null, int? Indexes = null);
internal sealed record QueryHintConversion(QueryHintType From, QueryHintType To, string Context, bool Column, bool Explicit,
    bool? CertainLoss = null, int? LiteralLength = null, bool? IntegerFits = null)
{
    // Prove the simple value can survive a narrower numeric domain without sending its contents.
    // Columns, compound expressions, decimals, and non-decimal literal syntax stay type-level risks.
    internal static bool? Fits(string text, QueryHintSpan span, string from, QueryHintType to)
    {
        if (from is not ("INT64" or "int") || span.End - span.Start > 20 ||
            !long.TryParse(text.AsSpan(span.Start, span.End - span.Start), System.Globalization.NumberStyles.AllowLeadingSign,
                System.Globalization.CultureInfo.InvariantCulture, out var value)) return null;
        var fits = to.Base switch
        {
            "tinyint" => value is >= 0 and <= byte.MaxValue,
            "smallint" => value is >= short.MinValue and <= short.MaxValue,
            "smallmoney" => value is >= -214_748 and <= 214_748,
            // Some larger integers are still exact. Use a wider integer for the round trip
            // because long.MaxValue rounds up to 2^63 in binary64.
            "FLOAT64" => (Int128)(double)value == value,
            "numeric" or "decimal" or "NUMERIC" or "BIGNUMERIC" when to.Precision is { } p && to.Scale is { } s =>
                value == 0 || p - s >= value.ToString(System.Globalization.CultureInfo.InvariantCulture).TrimStart('-').Length,
            _ => false
        };
        return fits ? true : null;
    }
}
internal sealed record QueryHintArgument(string Routine, string Parameter, bool Literal, bool SameName,
    string? Type = null, string? Mode = null);
internal sealed record QueryHintKeyPair(string Child, string Parent, bool Matched);
internal sealed record QueryHintKey(string Child, string Parent, string? Name, string Enforcement,
    QueryHintKeyPair[] Pairs, bool? Unique = null);
internal sealed record QueryHintItem(int Id, string Kind, QueryHintSpan Span, int? Parent = null, bool? ReturnsRows = null,
    int? Scope = null, int? Source = null, int? Ordinal = null, QueryHintFacet<string>? Name = null,
    QueryHintFacet<QueryHintType>? Type = null, QueryHintFacet<bool?>? Nullable = null,
    string? Form = null, int? AliasEnd = null, int? Output = null, string? Clause = null, int? AliasStart = null,
    string[]? Destination = null, string? SetOperator = null, int? ValuesRow = null,
    string[]? Origin = null, string? Qualifier = null, int? Relation = null, string? DeclarationKind = null,
    string? Declaration = null, QueryHintSpan? Identifier = null, int? DefinitionId = null, string? Usage = null,
    bool? SourceFree = null, string[]? Path = null, bool? Local = null, int[]? Sources = null,
    int[]? Replacements = null, string? WildcardMatch = null,
    bool? Implicit = null, QueryHintArgument? Argument = null, QueryHintKey? Key = null,
    string? Computation = null, bool? NullExtended = null,
    QueryHintFacet<QueryHintType>? SetType = null, QueryHintConversion? Conversion = null,
    bool? ColumnsComplete = null, bool? ReferencesComplete = null, QueryHintObject? Object = null,
    bool? DescribeCandidate = null);
internal sealed record QueryHintProjection(string[] Path, string[] Columns, string?[]? Types = null, QueryHintType?[]? DataTypes = null);
internal sealed record QueryHintEdge(string Kind, int From, int To, string Evidence);
internal sealed record QueryHintResult(int Version, string Provider, IReadOnlyList<QueryHintItem> Items, IReadOnlyList<QueryHintEdge> Edges,
    bool IsIncomplete, IReadOnlyList<string> Reasons, IReadOnlyList<string>? ColdDatabases = null, bool? ColdTruncated = null,
    int? ColdCount = null, long? AttachSequence = null, IReadOnlyList<QueryHintProjection>? Projections = null,
    IReadOnlyList<QueryRunAnchor>? Executions = null, IReadOnlyList<QueryCteAnchor>? CtePreviews = null) : IBoundedResponse
{
    int IBoundedResponse.MaxFrameBytes => 1024 * 1024;
    object IBoundedResponse.Truncated() => Budget(Version, Provider, AttachSequence);

    internal static QueryHintResult Budget(int version, string provider, long? sequence) =>
        new(version, provider, [], [], true, ["budget"], AttachSequence: sequence);
}

/// <summary>Enforce the shared bounds while emitting facts. On overflow drop the whole graph, never a tail
/// that could leave a misleading ordinal, list length or dangling reference. Main rechecks the graph against
/// the original source, including the semantic constraints on routes between scopes.</summary>
internal sealed class QueryHintBuilder(QueryHintRequest request, long? sequence)
{
    internal const int MaxItems = 2_000, MaxEdges = 4_000, MaxMetadataBytes = 256 * 1024;
    internal const int MaxStarSources = 64;
    private const int MaxCold = TsqlDiagnosticService.MaxColdDatabases;
    private static readonly JsonSerializerOptions ProjectionJson = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull
    };
    private readonly Dictionary<int, QueryHintItem> items = [];
    private readonly List<QueryRunAnchor> executions = [];

    internal bool RunAnchor(QueryRunAnchor candidate)
    {
        if (sequence is null || !candidate.Span.Valid(request.Text)) return false;
        // Plan the entire script so preceding session changes and result names still apply.
        // Only published anchors count against the focused response's action limit.
        if (request.Focus is { } focus && (focus.End <= candidate.Span.Start || focus.Start >= candidate.Span.End)) return true;
        if (executions.Count >= QueryRunAnchors.Limit) { executions.Clear(); Incomplete("budget"); return false; }
        executions.Add(candidate);
        return true;
    }
    private readonly List<QueryHintEdge> edges = [];
    private readonly List<QueryCteAnchor> previews = [];
    private readonly HashSet<string> reasons = new(StringComparer.Ordinal);
    private readonly HashSet<string> cold = new(StringComparer.Ordinal);
    private readonly HashSet<int> completeColumns = [];
    private bool completeReferences;
    private readonly Dictionary<(string, string, string), QueryHintProjection> projections = [];
    private int metadata, starReferences, projectedColumns;
    private bool exhausted;
    internal bool Exhausted => exhausted;

    // A projection and its reference list have separate proofs. A wildcard can block
    // the former without hiding the latter. Never infer a zero from missing inputs.
    internal void CompleteColumns(int scope) => completeColumns.Add(scope);
    internal void CompleteReferences(HashSet<QueryHintSpan> expected)
    {
        // A binder can handle a projection without visiting every subquery. Certify
        // counts only when every syntactic table use was accounted for.
        foreach (var item in items.Values)
            if (item.Usage is not null) expected.Remove(item.Span);
        completeReferences = request.Focus is null && expected.Count == 0;
        if (!completeReferences && items.Values.Any(item => request.ReferencesFor(item.DeclarationKind)))
            Incomplete("unresolved");
    }

    internal void Incomplete(string reason)
    {
        if (!Reason(reason)) throw Invalid();
        reasons.Add(reason);
    }

    internal void Cold(string databaseOrProject, string? dataset = null)
    {
        if (exhausted) return;
        if (sequence is null || (request.Context.ProviderId == Providers.SqlServer
            ? dataset is not null || !QueryHintRequest.SafeLabel(databaseOrProject, 128)
            : !BqNames.IsProject(databaseOrProject) || !BqNames.IsDataset(dataset))) throw Invalid();
        var key = dataset is null ? databaseOrProject : databaseOrProject + "." + dataset;
        if (cold.Contains(key)) return;
        if (cold.Count >= MaxItems || !Fits(Encoding.UTF8.GetByteCount(key))) { exhausted = true; return; }
        cold.Add(key);
        Incomplete("incompleteMetadata");
    }

    internal bool Preview(QueryCteAnchor anchor)
    {
        if (previews.Count >= QueryCtePreviews.MaxDefinitions)
        {
            // A partial group would make the statement look covered to the inspector.
            previews.RemoveAll(item => item.Statement == anchor.Statement);
            Incomplete("budget");
            return false;
        }
        if (exhausted || items.Count + previews.Count >= MaxItems || !Fits(LabelBytes(anchor.Name) + 8 * anchor.Definitions.Length))
        { exhausted = true; return false; }
        previews.Add(anchor);
        return true;
    }

    internal bool Add(QueryHintItem item)
    {
        if (exhausted || items.Count + previews.Count >= MaxItems) { exhausted = true; return false; }
        if (item.Id < 0 || !item.Span.Valid(request.Text) || items.ContainsKey(item.Id) ||
            !Facet(item.Name) || !Facet(item.Type) || !Facet(item.Nullable)) throw Invalid();
        if (item.DescribeCandidate is not null && (item.DescribeCandidate != true || !request.MayDescribe || sequence is null ||
            item.Kind != "scope" || item.Parent is not null || item.ReturnsRows != true || item.DeclarationKind is not null))
            throw Invalid();
        var owner = item.Kind == "scope" ? item.Parent : item.Scope;
        if (owner is { } id && (!items.TryGetValue(id, out var parent) || parent.Kind != "scope" ||
                item.Span.Start < parent.Span.Start || item.Span.End > parent.Span.End)) throw Invalid();
        if (item.Kind == "scope")
        {
            if (item.Destination is { } destination && (destination.Length is < 1 or > 4 || item.Parent is not null || item.ReturnsRows is true) ||
                item.SetOperator is not null && (item.SetOperator is not ("union" or "intersect" or "except") ||
                    item.Parent is null || item.ValuesRow is not null) ||
                item.ValuesRow is { } row && (row is < 1 or > MaxItems || item.Parent is null ||
                    items[item.Parent.Value].ReturnsRows is true)) throw Invalid();
            if (item.ReturnsRows is false || item.Parent is not null && item.ReturnsRows is true ||
                item.Scope is not null || item.Name is not null || item.Type is not null || item.Nullable is not null) throw Invalid();
        }
        else if (item.Kind is not ("output" or "expression" or "target" or "source" or "star" or "ordinal" or "conversion" or
            "argument" or "relationship" or "partialKey") ||
            item.Parent is not null || item.ReturnsRows is not null || item.Scope is null ||
            item.SetOperator is not null || item.Destination is not null || item.ValuesRow is not null ||
            item.Kind is "source" or "star" or "ordinal" && (item.Type is not null || item.Nullable is not null) ||
            item.Kind == "star" && item.Name is not null) throw Invalid();
        if (item.Kind != "output" && (item.AliasEnd is not null || item.AliasStart is not null || item.NullExtended is not null) ||
            item.Kind != "output" && item.Form is not null && (item is not
                { Kind: "expression", Form: "column", Type.Value: not null, Name.Evidence: "syntax", SourceFree: null } ||
                request.Context.ProviderId != Providers.BigQuery ||
                !request.Families.Any(f => f is "implicitConversion" or "narrowing")) ||
            item.AliasStart is { } aliasStart && (request.Context.ProviderId != Providers.SqlServer ||
                item.AliasEnd is not null || aliasStart < items[item.Scope!.Value].Span.Start ||
                !new QueryHintSpan(aliasStart, item.Span.Start).Valid(request.Text)) ||
            item.Form is not (null or "column" or "cast" or "local" or "literal" or "expression") ||
            item.AliasEnd is { } aliasEnd && (aliasEnd > items[item.Scope!.Value].Span.End ||
                !new QueryHintSpan(item.Span.End, aliasEnd).Valid(request.Text))) throw Invalid();
        if (item.Kind == "ordinal")
        {
            if (item.Output is not { } outputId || !items.TryGetValue(outputId, out var output) ||
                output.Kind != "output" || output.Scope != item.Scope || output.Ordinal is not { } number ||
                item.Span.Start < (output.AliasEnd ?? output.Span.End) || item.Clause is not ("orderBy" or "groupBy") ||
                item.Clause == "groupBy" && request.Context.ProviderId != Providers.BigQuery ||
                !request.Text.AsSpan(item.Span.Start, item.Span.End - item.Span.Start)
                    .SequenceEqual(number.ToString(System.Globalization.CultureInfo.InvariantCulture))) throw Invalid();
            if (item.Name is { } local && (request.Context.ProviderId != Providers.SqlServer ||
                items[item.Scope!.Value].DeclarationKind is not ("cte" or "derived") || output.Name?.Evidence != "syntax" ||
                local.Evidence != "syntax" && local.Unknown != "unresolved")) throw Invalid();
        }
        else if (item.Output is not null || item.Clause is not null) throw Invalid();
        if (item.Kind != "star" && (item.Source is not null || item.Sources is not null) ||
            item.Sources is { } ids && (item.Source is not null || ids.Length is < 2 or > MaxStarSources || ids.Distinct().Count() != ids.Length) ||
            item.Kind != "source" && (item.Path is not null || item.Local is not null) || item.Local is false ||
            item.Path is { } path && (item.Local is not null || item.DefinitionId is not null || !ProjectionPath(path)) ||
            item.Kind is not ("output" or "target") && item.Ordinal is not null ||
            item.Kind == "target" && item.Ordinal is null || item.Ordinal is <= 0 or > TsqlLanguageService.MaxTextCharacters) throw Invalid();
        var bytes = item.Name?.Value is { } name ? LabelBytes(name) : 0;
        bytes += ReviewBytes(item);
        if (item.ColumnsComplete is not null || item.ReferencesComplete is not null) throw Invalid();
        if (item.Object is { } obj)
        {
            var bq = request.Context.ProviderId == Providers.BigQuery;
            if (!request.Objects || sequence is null || item.Kind != "source" || item.DefinitionId is not null ||
                item.Local is not null || item.Path is not null || item.Usage is null ||
                obj.Path.Length != 3 || item.Name?.Value != obj.Path[2] ||
                obj.Kind is not ("table" or "view" or "procedure" or "function" or "routine") ||
                item.Usage == "write" && obj.Kind is not ("table" or "view") ||
                obj.Columns is < 0 || obj.Indexes is < 0 ||
                obj.Columns is not null && (!request.Families.Contains("objectColumns") || obj.Kind is "routine" or "procedure") ||
                obj.Indexes is not null && (!request.Families.Contains("objectIndexes") || obj.Kind is not ("table" or "view")) ||
                (bq ? obj.Kind is "function" or "procedure" || !BqNames.IsProject(obj.Path[0]) ||
                    !BqNames.IsDataset(obj.Path[1]) || obj.Path[1].Equals("_SESSION", StringComparison.OrdinalIgnoreCase) ||
                    obj.Path[1].Equals("INFORMATION_SCHEMA", StringComparison.OrdinalIgnoreCase) ||
                    !(obj.Kind == "routine" ? BqNames.IsRoutine(obj.Path[2]) : BqNames.IsTable(obj.Path[2]))
                    : obj.Kind == "routine" || obj.Alias is { Length: > 128 } || obj.Path.Any(s => !QueryHintRequest.SafeLabel(s, 128)) ||
                        obj.Path[2].StartsWith('#') || obj.Path[2].StartsWith('@'))) throw Invalid();
            bytes += obj.Path.Sum(LabelBytes) + (obj.Alias is null ? 0 : LabelBytes(obj.Alias));
        }
        if (item.WildcardMatch is { } match && (item.Kind != "scope" || item.Parent is null ||
            match is not ("position" or "name") || match == "name" && request.Context.ProviderId != Providers.BigQuery)) throw Invalid();
        if (item.Replacements is { } replacements && (item.Kind != "star" || request.Context.ProviderId != Providers.BigQuery ||
            replacements.Length is < 1 or > MaxItems || replacements.Distinct().Count() != replacements.Length)) throw Invalid();
        if (item.SourceFree is not null && (item.SourceFree != true || item.Kind is not ("expression" or "output") ||
            item.Origin is not null || item.Relation is not null)) throw Invalid();
        if (item.Origin is not null || item.Qualifier is not null || item.Relation is not null)
        {
            if (item.Kind is not ("expression" or "output") || item.Origin is { Length: < 1 or > 5 } ||
                item.Qualifier is not null && item.Origin is null) throw Invalid();
            if (item.Origin is not null) foreach (var segment in item.Origin) bytes += LabelBytes(segment);
            if (item.Qualifier is not null) bytes += LabelBytes(item.Qualifier);
        }
        if (item.DeclarationKind is not null || item.Declaration is not null || item.Identifier is not null)
        {
            if (item.Kind != "scope" || item.DeclarationKind is not ("cte" or "derived" or "temp" or "tableVariable") ||
                item.Declaration is null || item.Identifier is not { } identifier || !identifier.Valid(request.Text) ||
                identifier.Start < item.Span.Start || identifier.End > item.Span.End ||
                item.DeclarationKind == "tableVariable" && request.Context.ProviderId != Providers.SqlServer) throw Invalid();
            bytes += LabelBytes(item.Declaration);
        }
        if ((item.DefinitionId is not null || item.Usage is not null) &&
            (item.Kind != "source" || item.Usage is not (null or "read" or "write"))) throw Invalid();
        if (item.Destination is not null)
            foreach (var part in item.Destination) bytes += LabelBytes(part);
        if (item.Type?.Value is { } type) bytes += TypeBytes(type);
        bytes += InferenceBytes(item);
        if (item.Path is not null) bytes += item.Path.Sum(LabelBytes);
        starReferences += item.Sources?.Length ?? (item.Source is null ? 0 : 1);
        starReferences += item.Replacements?.Length ?? 0;
        if (starReferences > MaxEdges - edges.Count) { exhausted = true; return false; }
        if (!Fits(bytes)) return false;
        if (item.Kind == "star") Incomplete("unknownWidth");
        items.Add(item.Id, item);
        return true;
    }

    private static int TypeBytes(QueryHintType type)
    {
        if (type.Precision == 0 || type.Scale > type.Precision || type.Capacity is { } capacity &&
            (capacity.Size is not ("max" or int and > 0) || capacity.Unit is not ("bytes" or "characters" or "utf16")))
            throw Invalid();
        return LabelBytes(type.Base) + (type.Collation is null ? 0 : LabelBytes(type.Collation));
    }

    private int InferenceBytes(QueryHintItem item)
    {
        if (item.Kind == "conversion")
        {
            if (item.Conversion is not { } change || item.Name is not null || item.Type is not null || item.Nullable is not null ||
                item.NullExtended is not null || item.SetType is not null || item.Computation is not null ||
                change.Context is not ("predicate" or "join" or "expression" or "set" or "write") ||
                change.Explicit && change.Context != "expression" || change.CertainLoss == false || change.From == change.To ||
                change.IntegerFits is not null && (change.IntegerFits != true || change.Column ||
                    change.CertainLoss is not null || change.LiteralLength is not null) ||
                change.LiteralLength is { } length && (request.Context.ProviderId != Providers.BigQuery ||
                    change.Context != "write" || change.Column || length < 0 || length > item.Span.End - item.Span.Start - 2 ||
                    change.From.Base != change.To.Base || change.To.Capacity?.Size is not int capacity ||
                    (length > capacity) != (change.CertainLoss == true)) ||
                !request.Families.Contains("narrowing") && (change.Explicit || !request.Families.Contains("implicitConversion")))
                throw Invalid();
            return TypeBytes(change.From) + TypeBytes(change.To);
        }
        if (item.Conversion is not null ||
            item.Computation is not null && (item.Computation is not ("window" or "aggregate") || item.Form != "expression") ||
            item.NullExtended is not null && (item.NullExtended != true || item.Form != "column" ||
                item.Nullable is not { Value: true, Evidence: "inferred" })) throw Invalid();
        if (item.SetType is null) return 0;
        if (!request.WantsSetType || item.Kind != "output" || item.Ordinal is null ||
            item.SetType is not { Value: { } common, Evidence: "inferred", Unknown: null } ||
            items[item.Scope!.Value] is not { Parent: not null, SetOperator: null, ValuesRow: null }) throw Invalid();
        return TypeBytes(common);
    }

    internal bool Add(QueryHintEdge edge)
    {
        if (exhausted || edges.Count >= MaxEdges - starReferences) { exhausted = true; return false; }
        if (edge.From == edge.To || !items.ContainsKey(edge.From) || !items.ContainsKey(edge.To) ||
            edge.Kind is not ("contributes" or "branch" or "branchByName" or "assigns") ||
            edge.Kind == "branchByName" && request.Context.ProviderId != Providers.BigQuery || !Evidence(edge.Evidence)) throw Invalid();
        edges.Add(edge);
        return true;
    }

    private bool ProjectionPath(string[] path) => sequence is not null && request.WantsStars && path.Length == 3 &&
        (request.Context.ProviderId == Providers.SqlServer || request.Context.ProviderId == Providers.BigQuery &&
            BqNames.IsProject(path[0]) && BqNames.IsDataset(path[1]) && BqNames.IsTable(path[2]) &&
            !path[1].Equals("_SESSION", StringComparison.OrdinalIgnoreCase) &&
            !path[1].Equals("INFORMATION_SCHEMA", StringComparison.OrdinalIgnoreCase));

    // One complete visible list per exact path. Nested calls never duplicate or split a projection.
    internal bool Project(QueryHintProjection projection)
    {
        var (path, columns, types, dataTypes) = projection;
        if (!ProjectionPath(path) || columns.Length == 0 ||
            types is not null && (types.Length != columns.Length || !request.Families.Contains("starPreview")) ||
            dataTypes is not null && (dataTypes.Length != columns.Length || !request.WantsConversions))
            throw Invalid();
        var key = (path[0], path[1], path[2]);
        if (exhausted || columns.Length > MaxItems - projectedColumns) { exhausted = true; return false; }
        var bigQuery = request.Context.ProviderId == Providers.BigQuery;
        if (projections.ContainsKey(key) || bigQuery && !columns.All(GoogleSqlHintCatalog.VisibleColumn) ||
            columns.Distinct(bigQuery ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal).Count() != columns.Length) throw Invalid();
        projectedColumns += columns.Length;
        var bytes = path.Sum(LabelBytes) + columns.Sum(LabelBytes);
        if (types is not null)
            foreach (var type in types)
                if (type is not null) bytes += LabelBytes(type);
        if (dataTypes is not null)
        {
            // Match JSON.stringify in main, including null placeholders and punctuation.
            // BigQuery drops parameterized facets from expressions read from a table.
            foreach (var type in dataTypes)
            {
                if (type is null) continue;
                if (bigQuery
                    ? type.Base is not ("INT64" or "NUMERIC" or "BIGNUMERIC" or "FLOAT64" or "STRING" or "BYTES") ||
                        type != new QueryHintType(type.Base)
                    : !TsqlQueryHintTypes.ValidProjection(type)) throw Invalid();
            }
            bytes += JsonSerializer.SerializeToUtf8Bytes(dataTypes, ProjectionJson).Length;
        }
        if (!Fits(bytes)) return false;
        projections.Add(key, projection);
        return true;
    }

    internal QueryHintResult Build()
    {
        if (exhausted || items.Count + executions.Count + previews.Count > MaxItems)
            return QueryHintResult.Budget(request.Version, request.Context.ProviderId, sequence);
        var unreferenced = projections.Count > 0 ? projections.Keys.ToHashSet() : null;
        var replacementColumns = items.Values.Where(i => i is { Kind: "expression", Form: "column" })
            .Select(i => i.Id).ToHashSet();
        foreach (var item in items.Values)
        {
            if (item.Relation is { } relation && (!items.TryGetValue(relation, out var input) || input.Kind != "source" || input.Scope != item.Scope))
                throw Invalid();
            if (item.DefinitionId is { } definition && (!items.TryGetValue(definition, out var scope) ||
                scope.Kind != "scope" || scope.DeclarationKind is null)) throw Invalid();
            if (item.Path is { } path && !projections.ContainsKey((path[0], path[1], path[2]))) throw Invalid();
            if (item.Source is { } id) CheckSource(item, id);
            if (item.Sources is not null)
                foreach (var key in item.Sources) CheckSource(item, key);
            if (item.Replacements is not null)
                foreach (var key in item.Replacements)
                    if (!items.TryGetValue(key, out var expression) || expression.Kind != "expression" ||
                        expression.Scope != item.Scope || expression.Name?.Value is null ||
                        expression.Span.Start < item.Span.Start || expression.Span.End > item.Span.End ||
                        expression.Form == "column" && !replacementColumns.Remove(key)) throw Invalid();
        }
        if (unreferenced is { Count: > 0 } || replacementColumns.Count != 0) throw Invalid();
        QueryHintItem Inspect(QueryHintItem item)
        {
            if (item.DeclarationKind is null) return item;
            var columns = completeColumns.Contains(item.Id) && request.ColumnsFor(item.DeclarationKind);
            var references = completeReferences && request.ReferencesFor(item.DeclarationKind);
            return !columns && !references ? item : item with
            {
                ColumnsComplete = columns ? true : null, ReferencesComplete = references ? true : null
            };
        }
        return new(request.Version, request.Context.ProviderId, [.. items.Values.Select(Inspect)], edges, reasons.Count != 0, [.. reasons],
            cold.Count == 0 ? null : [.. cold.Take(MaxCold)], cold.Count > MaxCold ? true : null, cold.Count > 0 ? cold.Count : null, sequence,
            projections.Count > 0 ? [.. projections.Values] : null, executions.Count == 0 ? null : executions,
            previews.Count == 0 ? null : previews);

        void CheckSource(QueryHintItem item, int key)
        {
            if (!items.TryGetValue(key, out var source) || source.Kind != "source" || source.Scope != item.Scope) throw Invalid();
            if (source.Path is { } path) unreferenced?.Remove((path[0], path[1], path[2]));
        }
    }

    private int ReviewBytes(QueryHintItem item)
    {
        if (item.Implicit is not null && (item.Implicit != true || item.Kind != "target" ||
            items[item.Scope!.Value].Destination is null || item.Name is not { Evidence: "syntax" or "index", Value: not null } ||
            request.Context.ProviderId == Providers.BigQuery && item.Name.Evidence != "syntax" ||
            !request.Families.Any(f => f is "insertTarget" or "trace" or "implicitConversion" or "narrowing"))) throw Invalid();
        if ((item.Kind == "argument") != (item.Argument is not null) ||
            (item.Kind is "relationship" or "partialKey") != (item.Key is not null)) throw Invalid();
        if (item.Argument is null && item.Key is null) return 0;
        if (item.Name is not null || item.Type is not null || item.Nullable is not null ||
            !request.Families.Contains(item.Kind)) throw Invalid();
        if (item.Argument is { } argument)
        {
            if (argument.Routine is not ("procedure" or "udf" or "builtIn") ||
                argument.Mode is not (null or "IN" or "OUT" or "INOUT") ||
                argument.Mode is "OUT" or "INOUT" && (argument.Routine != "procedure" ||
                    request.Context.ProviderId == Providers.BigQuery && argument.Literal) ||
                argument.Routine != "builtIn" && sequence is null) throw Invalid();
            return LabelBytes(argument.Parameter) + (argument.Type is null ? 0 : LabelBytes(argument.Type));
        }
        var key = item.Key!;
        var partial = item.Kind == "partialKey";
        if (sequence is null || key.Pairs.Length is < 1 or > 32 || key.Child == key.Parent ||
            key.Enforcement is not ("enforced" or "declared" or "unenforced") ||
            (key.Enforcement == "unenforced") != (request.Context.ProviderId == Providers.BigQuery) ||
            key.Unique is false || key.Unique is true && (partial || key.Enforcement != "enforced") ||
            !key.Pairs.Any(p => p.Matched) || key.Pairs.Any(p => !p.Matched) != partial) throw Invalid();
        var bytes = LabelBytes(key.Child) + LabelBytes(key.Parent) + (key.Name is null ? 0 : LabelBytes(key.Name));
        foreach (var pair in key.Pairs) bytes += LabelBytes(pair.Child) + LabelBytes(pair.Parent);
        return bytes;
    }

    private bool Fits(int bytes)
    {
        metadata += bytes;
        if (metadata <= MaxMetadataBytes) return true;
        exhausted = true;
        return false;
    }

    private static int LabelBytes(string value) => QueryHintRequest.SafeLabel(value) ? Encoding.UTF8.GetByteCount(value) : throw Invalid();
    private static bool Reason(string? reason) => reason is "ambiguous" or "unresolved" or "unsupported" or "incompleteMetadata" or "unknownWidth" or "budget";
    private bool Evidence(string? evidence) => evidence is "syntax" or "inferred" || evidence == "index" && sequence is not null;
    private bool Facet<T>(QueryHintFacet<T>? facet) => facet is null ||
        (facet.Value is null ? facet.Evidence is null && Reason(facet.Unknown) : facet.Unknown is null && Evidence(facet.Evidence));
    private static RequestException Invalid() => new("BACKEND_ERROR", "Invalid query analysis result.");
}
