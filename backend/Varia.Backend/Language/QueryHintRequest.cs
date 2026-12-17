using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Varia.Backend.BigQuery;

namespace Varia.Backend.Language;

internal sealed record QueryHintSpan(int Start, int End)
{
    internal bool Valid(string text) => Start >= 0 && Start < End && End <= text.Length && Boundary(text, Start) && Boundary(text, End);

    private static bool Boundary(string text, int at) => at == 0 || at == text.Length ||
        !(char.IsSurrogatePair(text, at - 1) || text[at - 1] == '\r' && text[at] == '\n');
}

internal sealed record QueryHintRequest(string RequestId, string DocumentId, int Version, string Text, LanguageContext Context,
    string[] Families, QueryHintSpan? Focus = null)
{
    // The Web defaults accept quoted numbers, case-insensitive and missing members. This new contract has none.
    private static readonly JsonSerializerOptions Strict = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        RespectNullableAnnotations = true,
        RespectRequiredConstructorParameters = true,
        AllowDuplicateProperties = false
    };

    // Mirrors src/shared/query-hints/catalog.ts. A requested family only selects local analysis, never an action.
    internal static readonly string[] CommonFamilies = [
        "outputType", "nullability", "insertTarget", "implicitConversion", "narrowing", "lineage", "ordinal", "argument",
        "starCount", "starPreview", "starAction", "relationship", "partialKey", "setMapping", "trace", "run", "lastRun",
        "duration", "rowCount", "viewResults", "viewHistory", "viewPlan", "cteColumns", "cteReferences", "cteSchema",
        "ctePreview", "tempColumns", "tempReads", "tempWrites", "tempSchema", "objectKind", "objectColumns", "objectPeek"
    ];
    internal static readonly string[] SqlFamilies = ["describeSchema", "objectIndexes"];
    internal static readonly string[] BigQueryFamilies = ["viewJob", "scanBytes", "scanCost", "estimateDetails"];

    internal static bool IsInspection(string id) => id is "cteColumns" or "cteSchema" or "cteReferences" or
        "tempColumns" or "tempSchema" or "tempReads" or "tempWrites" || IsObject(id);

    internal static bool IsObject(string id) => id is "objectKind" or "objectColumns" or "objectIndexes" or "objectPeek";
    internal bool MayDescribe => Families.Contains("describeSchema") && Focus is null &&
        Context is { ProviderId: Providers.SqlServer, ConnectionId: not null } &&
        Text.Length <= DescribeOutputRequest.MaxText && !Text.Contains('\0');
    internal bool Inspect => Families.Any(IsInspection);
    internal bool Objects => Families.Any(IsObject);
    internal bool Schema => Families.Any(id => id is "cteSchema" or "tempSchema");
    // Schema inspection can infer column types privately but cannot publish a common set type.
    internal bool WantsSetType => Families.Any(id => id is "outputType" or "setMapping");
    internal bool References => Families.Any(id => id is "cteReferences" or "tempReads" or "tempWrites");
    internal bool SchemaFor(string? declaration) => declaration switch
    {
        "cte" => Families.Contains("cteSchema"),
        "temp" or "tableVariable" => Families.Contains("tempSchema"),
        _ => false
    };
    internal bool ColumnsFor(string? declaration) => declaration switch
    {
        "cte" => Families.Any(id => id is "cteColumns" or "cteSchema"),
        "temp" or "tableVariable" => Families.Any(id => id is "tempColumns" or "tempSchema"),
        _ => false
    };
    internal bool ReferencesFor(string? declaration) => declaration switch
    {
        "cte" => Families.Contains("cteReferences"),
        "temp" or "tableVariable" => Families.Any(id => id is "tempReads" or "tempWrites"),
        _ => false
    };

    internal static bool IsStar(string family) => family is "starCount" or "starPreview" or "starAction";
    internal bool WantsConversions => Families.Any(id => id is "implicitConversion" or "narrowing");
    internal bool WantsStars => WantsConversions || Families.Any(id => IsStar(id) || id is "insertTarget" or "setMapping" or "trace" or "lineage");

    private static int MaxFamilies => CommonFamilies.Length + Math.Max(SqlFamilies.Length, BigQueryFamilies.Length);
    private static RequestException Invalid() => new("INVALID_PARAMS", "Invalid query analysis request.");

    internal static QueryHintRequest Read(JsonElement value)
    {
        if (value.ValueKind != JsonValueKind.Object ||
            !value.TryGetProperty("families", out var families) || families.ValueKind != JsonValueKind.Array ||
            families.GetArrayLength() < 1 || families.GetArrayLength() > MaxFamilies ||
            value.TryGetProperty("focus", out var focus) && focus.ValueKind != JsonValueKind.Object ||
            !value.TryGetProperty("context", out var context) || context.ValueKind != JsonValueKind.Object ||
            context.EnumerateObject().Any(property => property.Value.ValueKind != JsonValueKind.String))
            throw Invalid();
        try { return value.Deserialize<QueryHintRequest>(Strict) ?? throw Invalid(); }
        catch (JsonException) { throw Invalid(); }
    }

    internal void Validate()
    {
        if (!Uuid(RequestId) || !Uuid(DocumentId) || Version < 1 || Text is null || Text.Length > TsqlLanguageService.MaxTextCharacters ||
            Focus is not null && !Focus.Valid(Text) || Context is null || Context.ConnectionId is { } id && !Uuid(id) ||
            Context.DefaultSchema is not null || Families is null || Families.Length < 1 || Families.Length > MaxFamilies)
            throw Invalid();
        var providerFamilies = Context.ProviderId switch
        {
            Providers.SqlServer when Context.Project is null && Context.Dataset is null &&
                (Context.Database is null || SafeLabel(Context.Database, 128)) => SqlFamilies,
            Providers.BigQuery when Context.Database is null && (Context.Project is null || BqNames.IsProject(Context.Project)) &&
                (Context.Dataset is null || BqNames.IsDataset(Context.Dataset)) => BigQueryFamilies,
            _ => throw Invalid()
        };
        var selected = new HashSet<string>(StringComparer.Ordinal);
        foreach (var family in Families)
            if (family is not { Length: > 0 and <= 32 } || !selected.Add(family) ||
                !CommonFamilies.Contains(family) && !providerFamilies.Contains(family))
                throw Invalid();
    }

    internal static bool Uuid(string? value) => value is { Length: 36 } && Guid.TryParseExact(value, "D", out var id) &&
        (id == Guid.Empty || id == Guid.AllBitsSet ||
            value[14] is >= '1' and <= '8' && char.ToLowerInvariant(value[19]) is '8' or '9' or 'a' or 'b');

    internal static bool SafeLabel(string? value, int max = 1024)
    {
        if (value is null || value.Length > max || string.IsNullOrWhiteSpace(value)) return false;
        for (int at = 0; at < value.Length;)
        {
            if (!Rune.TryGetRuneAt(value, at, out var rune) || Rune.GetUnicodeCategory(rune) is
                UnicodeCategory.Control or UnicodeCategory.Format or UnicodeCategory.LineSeparator or UnicodeCategory.ParagraphSeparator)
                return false;
            at += rune.Utf16SequenceLength;
        }
        return true;
    }
}
