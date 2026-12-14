using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;
using Google.Apis.Bigquery.v2.Data;

namespace Varia.Backend.BigQuery;

/// <summary>One BigQuery query parameter sent on <c>bigquery.dryRun</c> or <c>query.execute</c> (session-only; never persisted or logged).</summary>
internal sealed record BigQueryQueryParameterDto(
    string? Name = null,
    string Type = "",
    bool IsArray = false,
    bool IsNull = false,
    string? Value = null,
    IReadOnlyList<string>? ArrayValues = null);

/// <summary>Bounds mirrored by <c>bigQueryParameterLimits</c> in <c>src/shared/bigquery/parameters.ts</c>.</summary>
internal static partial class BigQueryParameterLimits
{
    public const int MaxCount = 128;
    public const int MaxNameChars = 128;
    public const int MaxValueChars = 65_536;
    public const int MaxArrayItems = 1_000;
    public const int MaxTotalValueChars = 262_144;

    public static readonly HashSet<string> ScalarTypes = new(StringComparer.Ordinal)
    {
        "STRING", "INT64", "FLOAT64", "NUMERIC", "BIGNUMERIC", "BOOL",
        "DATE", "DATETIME", "TIME", "TIMESTAMP", "BYTES", "JSON"
    };

    [GeneratedRegex(@"^[A-Za-z_][A-Za-z0-9_]{0,127}\z")]
    public static partial Regex NamePattern();

    [GeneratedRegex(@"^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?\z")]
    public static partial Regex DecimalPattern();

    [GeneratedRegex(@"^([0-9]{4})-([0-9]{2})-([0-9]{2})\z")]
    public static partial Regex DatePattern();

    [GeneratedRegex(@"^([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,6}))?\z")]
    public static partial Regex TimePattern();

    [GeneratedRegex(@"^([0-9]{4})-([0-9]{2})-([0-9]{2})[T ]([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,6}))?\z")]
    public static partial Regex DateTimePattern();

    [GeneratedRegex(@"^([0-9]{4})-([0-9]{2})-([0-9]{2})(?:[T ]([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,6}))?)?(?:Z|[+-][0-9]{2}(?::?[0-9]{2})?|\s+UTC)?\z", RegexOptions.IgnoreCase)]
    public static partial Regex TimestampPattern();
}

/// <summary>
/// Validates bounded BigQuery query parameters and converts them into Google REST API
/// <see cref="QueryParameter"/> objects with an explicit <c>ParameterMode</c> (<c>"NAMED"</c> or <c>"POSITIONAL"</c>).
/// Never logs or echoes parameter values in errors.
/// </summary>
internal static class BigQueryParameters
{
    public static (string? ParameterMode, IList<QueryParameter>? QueryParameters) Build(IReadOnlyList<BigQueryQueryParameterDto>? parameters) =>
        Build(parameters, validateScalarFormats: true);

    private static (string? ParameterMode, IList<QueryParameter>? QueryParameters) Build(IReadOnlyList<BigQueryQueryParameterDto>? parameters, bool validateScalarFormats)
    {
        if (parameters is null || parameters.Count == 0) return (null, null);
        if (parameters.Count > BigQueryParameterLimits.MaxCount)
            throw Invalid($"At most {BigQueryParameterLimits.MaxCount} query parameters are allowed.");

        var hasNamed = false;
        var hasPositional = false;
        var seenNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        long totalChars = 0;
        var list = new List<QueryParameter>(parameters.Count);

        for (var i = 0; i < parameters.Count; i++)
        {
            var item = parameters[i] ?? throw Invalid("A query parameter entry cannot be null.");
            if (string.IsNullOrEmpty(item.Type) || !BigQueryParameterLimits.ScalarTypes.Contains(item.Type))
                throw Invalid("Unsupported BigQuery query parameter type.");

            if (item.Name is not null)
            {
                hasNamed = true;
                if (item.Name.Length is 0 or > BigQueryParameterLimits.MaxNameChars || !BigQueryParameterLimits.NamePattern().IsMatch(item.Name))
                    throw Invalid("Query parameter name must start with a letter or underscore and contain only letters, digits, and underscores.");
                if (!seenNames.Add(item.Name))
                    throw Invalid("Duplicate query parameter name.");
            }
            else
            {
                hasPositional = true;
            }

            if (hasNamed && hasPositional)
                throw Invalid("GoogleSQL does not allow mixing named (@param) and positional (?) query parameters.");

            var parameterType = item.IsArray
                ? new QueryParameterType { Type = "ARRAY", ArrayType = new QueryParameterType { Type = item.Type } }
                : new QueryParameterType { Type = item.Type };

            var label = item.Name is not null ? $"@{item.Name}" : $"?{i + 1}";
            QueryParameterValue parameterValue;
            if (item.IsNull)
            {
                if (item.Value is not null || item.ArrayValues is not null)
                    throw Invalid($"Parameter {label}: a NULL query parameter cannot also specify a value.");
                parameterValue = new QueryParameterValue();
            }
            else if (item.IsArray)
            {
                if (item.Value is not null || item.ArrayValues is null)
                    throw Invalid($"Parameter {label}: an ARRAY query parameter must specify arrayValues and no scalar value.");
                if (item.ArrayValues.Count > BigQueryParameterLimits.MaxArrayItems)
                    throw Invalid($"Parameter {label}: an ARRAY query parameter may contain at most {BigQueryParameterLimits.MaxArrayItems} items.");
                var arrayValues = new List<QueryParameterValue>(item.ArrayValues.Count);
                for (var j = 0; j < item.ArrayValues.Count; j++)
                {
                    var elem = item.ArrayValues[j] ?? throw Invalid($"Parameter {label}: an ARRAY query parameter cannot contain a null element.");
                    ValidateScalar(item.Type, elem, ref totalChars, validateScalarFormats, label);
                    arrayValues.Add(new QueryParameterValue { Value = validateScalarFormats ? NormalizeScalar(item.Type, elem) : elem });
                }
                parameterValue = new QueryParameterValue { ArrayValues = arrayValues };
            }
            else
            {
                if (item.ArrayValues is not null || item.Value is null)
                    throw Invalid($"Parameter {label}: a scalar query parameter must specify a value and no arrayValues.");
                ValidateScalar(item.Type, item.Value, ref totalChars, validateScalarFormats, label);
                parameterValue = new QueryParameterValue { Value = validateScalarFormats ? NormalizeScalar(item.Type, item.Value) : item.Value };
            }

            list.Add(new QueryParameter
            {
                Name = item.Name,
                ParameterType = parameterType,
                ParameterValue = parameterValue
            });
        }

        return (hasNamed ? "NAMED" : "POSITIONAL", list);
    }

    /// <summary>
    /// Converts query parameters returned by BigQuery <c>jobs.get</c> into bounded DTOs and re-validates them through
    /// <see cref="Build"/> so re-running a re-attached parameterized job preserves its exact parameters safely.
    /// </summary>
    public static (List<BigQueryQueryParameterDto> Dtos, string ParameterMode, IList<QueryParameter> QueryParameters)? FromJobQuery(JobConfigurationQuery? query)
    {
        if (query?.QueryParameters is not { Count: > 0 } raw) return null;
        if (raw.Count > BigQueryParameterLimits.MaxCount)
            throw Invalid($"At most {BigQueryParameterLimits.MaxCount} query parameters are allowed.");
        var positional = string.Equals(query.ParameterMode, "POSITIONAL", StringComparison.OrdinalIgnoreCase);
        var dtos = new List<BigQueryQueryParameterDto>(raw.Count);
        for (var i = 0; i < raw.Count; i++)
        {
            var param = raw[i] ?? throw Invalid("A query parameter entry cannot be null.");
            var pType = param.ParameterType;
            var outerType = pType?.Type?.ToUpperInvariant();
            if (string.IsNullOrEmpty(outerType))
                throw Invalid("Unsupported BigQuery query parameter type.");
            bool isArray;
            string scalarType;
            if (outerType == "ARRAY")
            {
                isArray = true;
                scalarType = pType?.ArrayType?.Type?.ToUpperInvariant() ?? "";
                if (scalarType == "ARRAY" || !BigQueryParameterLimits.ScalarTypes.Contains(scalarType))
                    throw Invalid("This job uses a query parameter type (such as STRUCT, RANGE, or nested ARRAY) that cannot be re-run in place. Run the query again from a query tab.");
            }
            else if (BigQueryParameterLimits.ScalarTypes.Contains(outerType))
            {
                isArray = false;
                scalarType = outerType;
            }
            else
            {
                throw Invalid("This job uses a query parameter type (such as STRUCT or RANGE) that cannot be re-run in place. Run the query again from a query tab.");
            }

            var name = positional ? null : (string.IsNullOrEmpty(param.Name) ? null : param.Name);
            var val = param.ParameterValue;
            if (isArray)
            {
                if (val is null || (val.ArrayValues is null && val.Value is null))
                {
                    dtos.Add(new(name, scalarType, IsArray: true, IsNull: true));
                }
                else if (val.ArrayValues is { } items)
                {
                    if (items.Count > BigQueryParameterLimits.MaxArrayItems)
                        throw Invalid($"An ARRAY query parameter may contain at most {BigQueryParameterLimits.MaxArrayItems} items.");
                    var values = new List<string>(items.Count);
                    for (var j = 0; j < items.Count; j++)
                    {
                        var elem = items[j]?.Value ?? throw Invalid("An ARRAY query parameter cannot contain a null element.");
                        values.Add(elem);
                    }
                    dtos.Add(new(name, scalarType, IsArray: true, IsNull: false, ArrayValues: values));
                }
                else
                {
                    throw Invalid("An ARRAY query parameter must specify arrayValues.");
                }
            }
            else
            {
                if (val is null || (val.Value is null && val.ArrayValues is null))
                {
                    dtos.Add(new(name, scalarType, IsArray: false, IsNull: true));
                }
                else if (val.Value is not null)
                {
                    dtos.Add(new(name, scalarType, IsArray: false, IsNull: false, Value: val.Value));
                }
                else
                {
                    throw Invalid("A scalar query parameter must specify a scalar value.");
                }
            }
        }
        // Values recovered from BigQuery jobs.get already passed BigQuery's own validation (e.g. YYYY-M-D or named time zones);
        // keep all size/count/type/mode bounds while skipping strict Varia format regexes.
        var (mode, built) = Build(dtos, validateScalarFormats: false);
        return (dtos, mode!, built!);
    }

    private static void ValidateScalar(string type, string raw, ref long totalChars, bool validateFormat, string label)
    {
        if (raw.Length > BigQueryParameterLimits.MaxValueChars)
            throw Invalid($"Parameter {label}: value exceeds {BigQueryParameterLimits.MaxValueChars} characters.");
        totalChars += raw.Length;
        if (totalChars > BigQueryParameterLimits.MaxTotalValueChars)
            throw Invalid($"Total query parameter values exceed {BigQueryParameterLimits.MaxTotalValueChars} characters.");
        if (!validateFormat) return;

        switch (type)
        {
            case "STRING":
                return;
            case "INT64":
            {
                var trimmed = raw.Trim();
                if (!long.TryParse(trimmed, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out _))
                    throw Invalid("An INT64 query parameter must be a valid 64-bit integer.");
                return;
            }
            case "FLOAT64":
            {
                var trimmed = raw.Trim();
                if (string.Equals(trimmed, "NaN", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(trimmed, "Infinity", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(trimmed, "+Infinity", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(trimmed, "-Infinity", StringComparison.OrdinalIgnoreCase))
                    return;
                if (!double.TryParse(trimmed, NumberStyles.Float, CultureInfo.InvariantCulture, out var parsed) || !double.IsFinite(parsed))
                    throw Invalid("A FLOAT64 query parameter must be a valid floating-point number.");
                return;
            }
            case "NUMERIC":
            case "BIGNUMERIC":
            {
                var trimmed = raw.Trim();
                if (trimmed.Length == 0 || !BigQueryParameterLimits.DecimalPattern().IsMatch(trimmed))
                    throw Invalid($"A {type} query parameter must be a valid decimal number.");
                return;
            }
            case "BOOL":
            {
                var trimmed = raw.Trim();
                if (!string.Equals(trimmed, "true", StringComparison.OrdinalIgnoreCase)
                    && !string.Equals(trimmed, "false", StringComparison.OrdinalIgnoreCase))
                    throw Invalid("A BOOL query parameter must be true or false.");
                return;
            }
            case "DATE":
            {
                var m = BigQueryParameterLimits.DatePattern().Match(raw.Trim());
                if (!m.Success || !ValidDate(m.Groups[1].Value, m.Groups[2].Value, m.Groups[3].Value))
                    throw Invalid("A DATE query parameter must use YYYY-MM-DD format.");
                return;
            }
            case "TIME":
            {
                var m = BigQueryParameterLimits.TimePattern().Match(raw.Trim());
                if (!m.Success || !ValidTime(m.Groups[1].Value, m.Groups[2].Value, m.Groups[3].Value))
                    throw Invalid("A TIME query parameter must use HH:MM:SS[.ffffff] format.");
                return;
            }
            case "DATETIME":
            {
                var m = BigQueryParameterLimits.DateTimePattern().Match(raw.Trim());
                if (!m.Success || !ValidDate(m.Groups[1].Value, m.Groups[2].Value, m.Groups[3].Value)
                    || !ValidTime(m.Groups[4].Value, m.Groups[5].Value, m.Groups[6].Value))
                    throw Invalid("A DATETIME query parameter must use YYYY-MM-DD HH:MM:SS[.ffffff] format.");
                return;
            }
            case "TIMESTAMP":
            {
                var m = BigQueryParameterLimits.TimestampPattern().Match(raw.Trim());
                if (!m.Success || !ValidDate(m.Groups[1].Value, m.Groups[2].Value, m.Groups[3].Value))
                    throw Invalid("A TIMESTAMP query parameter must use a valid ISO-8601 timestamp.");
                if (m.Groups[4].Success && !ValidTime(m.Groups[4].Value, m.Groups[5].Value, m.Groups[6].Value))
                    throw Invalid("A TIMESTAMP query parameter has an invalid time component.");
                return;
            }
            case "BYTES":
            {
                var compact = string.Concat(raw.Where(c => !char.IsWhiteSpace(c)));
                if (compact.Length == 0) return;
                var needed = compact.Length;
                var buffer = new byte[needed];
                if (!Convert.TryFromBase64String(compact, buffer, out _))
                    throw Invalid("A BYTES query parameter must be valid Base64.");
                return;
            }
            case "JSON":
            {
                if (string.IsNullOrWhiteSpace(raw))
                    throw Invalid("A JSON query parameter must be valid JSON.");
                try
                {
                    using var _ = JsonDocument.Parse(raw, new JsonDocumentOptions { MaxDepth = 64 });
                    return;
                }
                catch (JsonException)
                {
                    throw Invalid("A JSON query parameter must be valid JSON.");
                }
            }
            default:
                throw Invalid("Unsupported BigQuery query parameter type.");
        }
    }

    private static string NormalizeScalar(string type, string raw) => type switch
    {
        "STRING" => raw,
        "BOOL" => raw.Trim().ToLowerInvariant(),
        "BYTES" => string.Concat(raw.Where(c => !char.IsWhiteSpace(c))),
        "JSON" => raw.Trim(),
        _ => raw.Trim()
    };

    private static bool ValidDate(string y, string mo, string d) =>
        int.TryParse(y, NumberStyles.None, CultureInfo.InvariantCulture, out var year)
        && int.TryParse(mo, NumberStyles.None, CultureInfo.InvariantCulture, out var month)
        && int.TryParse(d, NumberStyles.None, CultureInfo.InvariantCulture, out var day)
        && year is >= 1 and <= 9999 && month is >= 1 and <= 12 && day >= 1 && day <= DateTime.DaysInMonth(year, month);

    private static bool ValidTime(string h, string mi, string s) =>
        int.TryParse(h, NumberStyles.None, CultureInfo.InvariantCulture, out var hour)
        && int.TryParse(mi, NumberStyles.None, CultureInfo.InvariantCulture, out var minute)
        && int.TryParse(s, NumberStyles.None, CultureInfo.InvariantCulture, out var second)
        && hour is >= 0 and <= 23 && minute is >= 0 and <= 59 && second is >= 0 and <= 59;

    private static RequestException Invalid(string message) => new("INVALID_PARAMS", message);
}
