using System.Text.Json;
using System.Text.Json.Serialization;

namespace Varia.Backend.Language;

// Source offsets only. A preview never transports or stores a second copy of the user's SQL.
internal sealed record QueryCteAnchor(string Name, QueryHintSpan Identifier, QueryHintSpan Span, QueryHintSpan Statement,
    QueryHintSpan[] Definitions, bool VerifiedDependencies);

internal static partial class QueryCtePreviews
{
    internal const int MaxDefinitions = 32, MaxCharacters = 65_536, MaxRows = 1_000;

    private sealed class Definition(string name, QueryHintSpan identifier, QueryHintSpan span)
    {
        internal string Name => name;
        internal QueryHintSpan Identifier => identifier;
        internal QueryHintSpan Span => span;
        internal bool Valid = true;
        internal bool Verified = true;
        internal LocalColumns? Output;
        internal readonly HashSet<int> Uses = [];
    }

    // A closed set of tables does not prove that a bare identifier is a column. In particular,
    // GoogleSQL can resolve a missing column as a variable in a persistent session.
    private sealed class LocalColumns
    {
        private readonly HashSet<string> names = new(StringComparer.OrdinalIgnoreCase);
        internal int Width { get; private set; }
        internal bool Named => Width == names.Count;
        internal bool Contains(string? name) => name is not null && names.TryGetValue(name, out var exact) && exact == name;

        internal bool Add(string? name) => ++Width <= 256 &&
            (name is null || QueryHintRequest.SafeLabel(name, 128) && names.Add(name));

        internal bool Expand(LocalColumns? source)
        {
            if (source is null || !source.Named) return false;
            foreach (var name in source.names)
                if (!Add(name)) return false;
            return true;
        }
    }

    private sealed class Chain(Definition[] definitions)
    {
        private readonly Dictionary<string, int> names = new(StringComparer.OrdinalIgnoreCase);

        internal bool Register(string text, QueryHintSpan statement)
        {
            if (!statement.Valid(text)) return false;
            var end = statement.Start;
            for (var i = 0; i < definitions.Length; i++)
            {
                var d = definitions[i];
                if (d.Name.Length is < 1 or > 128 || char.IsAsciiDigit(d.Name[0]) ||
                    d.Name.Any(c => c != '_' && !char.IsAsciiLetterOrDigit(c)) || !names.TryAdd(d.Name, i) ||
                    d.Span.Start <= end || d.Span.End >= statement.End || !d.Span.Valid(text) || !d.Identifier.Valid(text) ||
                    d.Identifier.Start != d.Span.Start || d.Identifier.End >= d.Span.End || text[d.Span.End - 1] != ')')
                    return false;
                end = d.Span.End;
            }
            return true;
        }

        internal LocalColumns? Local(string? name) =>
            name is not null && names.TryGetValue(name, out var i) && definitions[i].Name == name ? definitions[i].Output : null;

        // Reject ambiguous, self and forward references. Never reinterpret a missing dependency as a local read.
        internal void Source(int at, string name)
        {
            var d = definitions[at];
            if (!names.TryGetValue(name, out var index)) d.Verified = false;
            else if (index >= at || definitions[index].Name != name) d.Valid = false;
            else d.Uses.Add(index);
        }

        internal QueryCteAnchor? Anchor(int at, QueryHintSpan statement, bool isolated)
        {
            var current = definitions[at];
            var needed = new HashSet<int> { at };
            var verified = isolated;
            var length = 0;
            for (var i = at; i >= 0; i--)
            {
                if (!needed.Contains(i)) continue;
                var d = definitions[i];
                if (!d.Valid) return null;
                verified &= d.Verified;
                length += d.Span.End - d.Span.Start + 2;
                needed.UnionWith(d.Uses);
            }
            // Reserve room for WITH, the outer SELECT and quoted name, including the longest row limit.
            if (length + current.Name.Length + 48 > MaxCharacters) return null;
            return new(current.Name, current.Identifier, current.Span, statement,
                [.. needed.Order().Select(i => definitions[i].Span)], verified);
        }
    }

    private static bool Eligible(QueryHintRequest request, QueryHintSpan statement) =>
        request.Focus is not { } focus || focus.Start < statement.End && focus.End > statement.Start;

    private static bool Isolated(string text) =>
        !text.Contains('\0') && !text.Contains("$(", StringComparison.Ordinal);

    // Exactly reconstruct the allowed wrapper from a fresh parse of the proposed preview. This also excludes
    // omitted/extra definitions, extra statements, TOP PERCENT, OFFSET, lookalike limits in comments, etc.
    private static bool Matches(string sql, QueryCteAnchor? candidate, int rows, bool bigQuery)
    {
        if (candidate is not { VerifiedDependencies: true } anchor) return false;
        var definitions = string.Join(",\n", anchor.Definitions.Select(d => sql[d.Start..d.End]));
        var select = bigQuery
            ? FormattableString.Invariant($"SELECT * FROM `{anchor.Name}` LIMIT {rows};")
            : FormattableString.Invariant($"SELECT TOP ({rows}) * FROM [{anchor.Name}];");
        return sql == $"WITH\n{definitions}\n{select}";
    }

    private static readonly JsonSerializerOptions Strict = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        RespectNullableAnnotations = true,
        RespectRequiredConstructorParameters = true,
        AllowDuplicateProperties = false
    };

    // Leave existing safety callers untouched. Treat even a case variant as an attempt to opt in and reject it.
    internal static bool Requested(JsonElement parameters) => parameters.ValueKind == JsonValueKind.Object &&
        parameters.EnumerateObject().Any(p => p.Name.Equals("ctePreviewRows", StringComparison.OrdinalIgnoreCase));

    internal static ClassifySafetyArgs ReadSafety(JsonElement parameters)
    {
        try
        {
            if (parameters.Deserialize<ClassifySafetyArgs>(Strict) is
                { Sql: { Length: > 0 and <= MaxCharacters }, Dialect: Providers.SqlServer or Providers.BigQuery,
                  CtePreviewRows: >= 1 and <= MaxRows, StartLine: 1, AllowDeclareInReadOnly: false } args &&
                Guid.TryParseExact(args.ConnectionId, "D", out _))
                return args;
        }
        catch (JsonException) { }
        throw new RequestException("INVALID_PARAMS", "Invalid CTE preview safety request.");
    }

    internal static async Task<ClassifySafetyResult> VerifyAsync(ClassifySafetyArgs args, ClassifySafetyResult result,
        CancellationToken token)
    {
        if (args.CtePreviewRows is not { } rows || result is not
            { HasSyntaxErrors: false, ReadOnlySafe: true, Statements: [{ Category: "readOnly", ReadOnlyAllowed: true,
                ReadOnlyReason: null, TempOnly: false, BatchNumber: 1, Kind: "SELECT" or "WITH ... SELECT" }] } ||
            !Isolated(args.Sql)) return result;

        token.ThrowIfCancellationRequested();
        var verified = result.Dialect == Providers.BigQuery
            ? VerifyGoogleSql(args.Sql, rows, token)
            : await ResultNames.OnParseThreadAsync(() => VerifyTsql(args.Sql, rows, token), token).WaitAsync(token);
        token.ThrowIfCancellationRequested();
        return verified ? result with { VerifiedCteRead = true } : result;
    }
}
