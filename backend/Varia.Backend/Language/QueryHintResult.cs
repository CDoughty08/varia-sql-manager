using System.Text;
using Varia.Backend.BigQuery;
using Varia.Backend.Protocol;

namespace Varia.Backend.Language;

// Only local evidence can originate here. Provider and execution supplements belong to the renderer.
internal sealed record QueryHintFacet<T>(T? Value, string? Evidence = null, string? Unknown = null);
internal sealed record QueryHintCapacity(object Size, string Unit);
internal sealed record QueryHintType(string Base, QueryHintCapacity? Capacity = null, byte? Precision = null, byte? Scale = null, string? Collation = null);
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
            "FLOAT64" => value is >= -9_007_199_254_740_992 and <= 9_007_199_254_740_992,
            "numeric" or "decimal" or "NUMERIC" or "BIGNUMERIC" when to.Precision is { } p && to.Scale is { } s =>
                value == 0 || p - s >= value.ToString(System.Globalization.CultureInfo.InvariantCulture).TrimStart('-').Length,
            _ => false
        };
        return fits ? true : null;
    }
}
internal sealed record QueryHintItem(int Id, string Kind, QueryHintSpan Span, int? Parent = null, bool? ReturnsRows = null,
    int? Scope = null, int? Source = null, int? Ordinal = null, QueryHintFacet<string>? Name = null,
    QueryHintFacet<QueryHintType>? Type = null, QueryHintFacet<bool?>? Nullable = null,
    string? Form = null, int? AliasEnd = null, int? Output = null, string? Clause = null, int? AliasStart = null,
    string[]? Destination = null, string? SetOperator = null, int? ValuesRow = null,
    string[]? Origin = null, string? Qualifier = null, int? Relation = null, string? DeclarationKind = null,
    string? Declaration = null, QueryHintSpan? Identifier = null, int? DefinitionId = null, string? Usage = null,
    bool? SourceFree = null, string? Computation = null, bool? NullExtended = null,
    QueryHintFacet<QueryHintType>? SetType = null, QueryHintConversion? Conversion = null);
internal sealed record QueryHintEdge(string Kind, int From, int To, string Evidence);
internal sealed record QueryHintResult(int Version, string Provider, IReadOnlyList<QueryHintItem> Items, IReadOnlyList<QueryHintEdge> Edges,
    bool IsIncomplete, IReadOnlyList<string> Reasons, IReadOnlyList<string>? ColdDatabases = null, bool? ColdTruncated = null,
    int? ColdCount = null, long? AttachSequence = null) : IBoundedResponse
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
    private const int MaxCold = TsqlDiagnosticService.MaxColdDatabases;
    private readonly Dictionary<int, QueryHintItem> items = [];
    private readonly List<QueryHintEdge> edges = [];
    private readonly HashSet<string> reasons = new(StringComparer.Ordinal);
    private readonly HashSet<string> cold = new(StringComparer.Ordinal);
    private int metadata;
    private bool exhausted;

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

    internal bool Add(QueryHintItem item)
    {
        if (exhausted || items.Count >= MaxItems) { exhausted = true; return false; }
        if (item.Id < 0 || !item.Span.Valid(request.Text) || items.ContainsKey(item.Id) ||
            !Facet(item.Name) || !Facet(item.Type) || !Facet(item.Nullable)) throw Invalid();
        var owner = item.Kind == "scope" ? item.Parent : item.Scope;
        if (owner is { } id && (!items.TryGetValue(id, out var parent) || parent.Kind != "scope" ||
                item.Span.Start < parent.Span.Start || item.Span.End > parent.Span.End)) throw Invalid();
        if (item.Kind == "scope")
        {
            if (item.Destination is { } path && (path.Length is < 1 or > 4 || item.Parent is not null || item.ReturnsRows is true) ||
                item.SetOperator is not null && (item.SetOperator is not ("union" or "intersect" or "except") ||
                    item.Parent is null || item.ValuesRow is not null) ||
                item.ValuesRow is { } row && (row is < 1 or > MaxItems || item.Parent is null ||
                    items[item.Parent.Value].ReturnsRows is true)) throw Invalid();
            if (item.ReturnsRows is false || item.Parent is not null && item.ReturnsRows is true ||
                item.Scope is not null || item.Name is not null || item.Type is not null || item.Nullable is not null) throw Invalid();
        }
        else if (item.Kind is not ("output" or "expression" or "target" or "source" or "star" or "ordinal" or "conversion") ||
            item.Parent is not null || item.ReturnsRows is not null || item.Scope is null ||
            item.SetOperator is not null || item.Destination is not null || item.ValuesRow is not null ||
            item.Kind is "source" or "star" or "ordinal" && (item.Type is not null || item.Nullable is not null) ||
            item.Kind is "star" or "ordinal" && item.Name is not null) throw Invalid();
        if (item.Kind != "output" && (item.Form is not null || item.AliasEnd is not null || item.AliasStart is not null) ||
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
        }
        else if (item.Output is not null || item.Clause is not null) throw Invalid();
        if (item.Kind != "star" && item.Source is not null ||
            item.Kind is not ("output" or "target") && item.Ordinal is not null ||
            item.Kind == "target" && item.Ordinal is null || item.Ordinal is <= 0 or > TsqlLanguageService.MaxTextCharacters) throw Invalid();
        var bytes = item.Name?.Value is { } name ? LabelBytes(name) : 0;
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
        if (item.Kind != "output" || item.Ordinal is null || item.SetType is not { Value: { } common, Evidence: "inferred", Unknown: null } ||
            items[item.Scope!.Value] is not { Parent: not null, SetOperator: null, ValuesRow: null }) throw Invalid();
        return TypeBytes(common);
    }

    internal bool Add(QueryHintEdge edge)
    {
        if (exhausted || edges.Count >= MaxEdges) { exhausted = true; return false; }
        if (edge.From == edge.To || !items.ContainsKey(edge.From) || !items.ContainsKey(edge.To) ||
            edge.Kind is not ("contributes" or "branch" or "branchByName" or "assigns") ||
            edge.Kind == "branchByName" && request.Context.ProviderId != Providers.BigQuery || !Evidence(edge.Evidence)) throw Invalid();
        edges.Add(edge);
        return true;
    }

    internal QueryHintResult Build()
    {
        if (exhausted) return QueryHintResult.Budget(request.Version, request.Context.ProviderId, sequence);
        foreach (var item in items.Values)
        {
            if (item.Source is { } id && (!items.TryGetValue(id, out var source) || source.Kind != "source" || source.Scope != item.Scope))
                throw Invalid();
            if (item.Relation is { } relation && (!items.TryGetValue(relation, out var input) || input.Kind != "source" || input.Scope != item.Scope))
                throw Invalid();
            if (item.DefinitionId is { } definition && (!items.TryGetValue(definition, out var scope) ||
                scope.Kind != "scope" || scope.DeclarationKind is null)) throw Invalid();
        }
        return new(request.Version, request.Context.ProviderId, [.. items.Values], edges, reasons.Count != 0, [.. reasons],
            cold.Count == 0 ? null : [.. cold.Take(MaxCold)], cold.Count > MaxCold ? true : null, cold.Count > 0 ? cold.Count : null, sequence);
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
