namespace Varia.Backend.Language;

internal sealed record HintParameter(string Name, string? Type = null, string? Mode = null);
internal sealed record HintColumnPair(string Child, string Parent);
internal sealed record HintEquality(string FirstAlias, string FirstColumn, string SecondAlias, string SecondColumn);
internal sealed record HintConstraint(string? Name, string Enforcement, HintColumnPair[] Pairs, bool Unique);

/// <summary>Arguments and declared relationships have their own bounded evidence. No parsed signature
/// display strings, identifier similarity, row counts or generated SQL contribute to a match.</summary>
internal static class QueryHintRelationships
{
    internal const int MaxPairs = 32;
    internal const int MaxArguments = 128;

    // Only resolved positional signatures. An optional trailing parameter does not shift earlier roles.
    internal static HintParameter[]? BuiltIn(bool google, string name, int count)
    {
        if (name.Length > 32 || !name.All(char.IsAscii)) return null;
        var key = name.ToUpperInvariant();
        if (!google && !TsqlCatalog.FunctionMap.ContainsKey(key)) return null;
        string[]? parameters = (google, key, count) switch
        {
            (false, "SUBSTRING", 3) => ["expression", "start", "length"],
            (false, "DATEFROMPARTS", 3) => ["year", "month", "day"],
            (false, "REPLACE", 3) => ["string_expression", "string_pattern", "string_replacement"],
            (false, "CHARINDEX", 2 or 3) => ["expressionToFind", "expressionToSearch", "start_location"],
            (false, "REPLICATE", 2) => ["string_expression", "integer_expression"],
            (true, "SUBSTR", 2 or 3) => ["value", "position", "length"],
            (true, "REPLACE", 3) => ["original_value", "from_pattern", "to_pattern"],
            (true, "REPEAT", 2) => ["original_value", "repetitions"],
            (true, "STRPOS", 2) => ["value", "subvalue"],
            _ => null
        };
        return parameters?.Take(count).Select(role => new HintParameter(role)).ToArray();
    }

    internal static bool SameName(string? actual, string parameter) => actual is not null &&
        string.Equals(actual.TrimStart('@'), parameter.TrimStart('@'), StringComparison.OrdinalIgnoreCase);

    internal static bool Equality(List<HintEquality> pairs, string? a, string? first, string? b, string? second)
    {
        if (pairs.Count >= MaxPairs || !QueryHintRequest.SafeLabel(a) || !QueryHintRequest.SafeLabel(b) ||
            !QueryHintRequest.SafeLabel(first) || !QueryHintRequest.SafeLabel(second)) return false;
        pairs.Add(new(a!, first!, b!, second!));
        return true;
    }

    internal static QueryHintItem? Match(int scope, QueryHintSpan span, string left, string right,
        List<HintEquality> predicates, IReadOnlyList<HintConstraint> forward, IReadOnlyList<HintConstraint> reverse,
        bool complete, bool partial, IEqualityComparer<string> columns, IEqualityComparer<string> aliases)
    {
        if (predicates.Count == 0 || string.Equals(left, right, StringComparison.OrdinalIgnoreCase) || aliases.Equals(left, right)) return null;
        // Normalize orientation only after the catalog has established which comparisons are valid.
        var equalities = new Dictionary<string, string>(columns);
        var used = new HashSet<string>(columns);
        foreach (var (a, x, b, y) in predicates)
        {
            var direct = aliases.Equals(a, left) && aliases.Equals(b, right);
            if (!direct && !(aliases.Equals(b, left) && aliases.Equals(a, right))) return null;
            if (!equalities.TryAdd(direct ? x : y, direct ? y : x) || !used.Add(direct ? y : x)) return null;
        }
        QueryHintKey? hit = null;
        if (!Check(forward, false) || !Check(reverse, true) || hit is null) return null;
        var all = hit.Pairs.Length == equalities.Count;
        if (all ? !complete : !partial) return null;
        return new(0, all ? "relationship" : "partialKey", span, Scope: scope, Key: hit);

        bool Check(IReadOnlyList<HintConstraint> keys, bool reversed)
        {
            foreach (var key in keys)
            {
                if (key.Pairs.Length is 0 or > MaxPairs) return false;
                bool Includes(HintColumnPair p) => equalities.TryGetValue(reversed ? p.Parent : p.Child, out var target) &&
                    columns.Equals(target, reversed ? p.Child : p.Parent);
                int count = key.Pairs.Count(Includes);
                if (count == 0) continue;
                if (hit is not null || count != equalities.Count) return false;
                hit = new(reversed ? right : left, reversed ? left : right, key.Name, key.Enforcement,
                    [.. key.Pairs.Select(pair => new QueryHintKeyPair(pair.Child, pair.Parent, Includes(pair)))],
                    count == key.Pairs.Length && key.Unique && key.Enforcement == "enforced" ? true : null);
            }
            return true;
        }
    }
}
