using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using Varia.SsisHost.Protocol;

namespace Varia.SsisHost.Handlers;

/// <summary>Modular handler contract registered with SsisHostDispatcher. Future PRs add one handler class per area.</summary>
internal interface ISsisHostHandler
{
    string Method { get; }
    bool IsSensitiveRequest { get; }
    bool IsSensitiveResponse { get; }
    Task<object> HandleAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context);
}

internal static class ParamValidation
{
    public static void EnsureOnlyKeys(IReadOnlyDictionary<string, object?> parameters, params string[] allowedKeys)
    {
        foreach (var key in parameters.Keys)
        {
            var known = false;
            for (var i = 0; i < allowedKeys.Length; i++)
            {
                if (string.Equals(key, allowedKeys[i], StringComparison.Ordinal))
                {
                    known = true;
                    break;
                }
            }
            if (!known) throw new RequestException("INVALID_PARAMS", "Unknown request parameter.");
        }
    }

    public static string RequireString(IReadOnlyDictionary<string, object?> parameters, string key, int minLength, int maxLength)
    {
        if (!parameters.TryGetValue(key, out var raw) || raw is not string value || value.Length < minLength || value.Length > maxLength)
            throw new RequestException("INVALID_PARAMS", $"Parameter '{key}' is required and must be a valid string.");
        return value;
    }

    public static string? OptionalString(IReadOnlyDictionary<string, object?> parameters, string key, int minLength, int maxLength)
    {
        if (!parameters.TryGetValue(key, out var raw) || raw is null) return null;
        if (raw is not string value || value.Length < minLength || value.Length > maxLength)
            throw new RequestException("INVALID_PARAMS", $"Parameter '{key}' must be a valid string.");
        return value;
    }

    public static long RequireInt64(IReadOnlyDictionary<string, object?> parameters, string key, long min, long max)
    {
        if (!parameters.TryGetValue(key, out var raw))
            throw new RequestException("INVALID_PARAMS", $"Parameter '{key}' is required.");
        long value;
        if (raw is long l) value = l;
        else if (raw is int i) value = i;
        else throw new RequestException("INVALID_PARAMS", $"Parameter '{key}' must be an integer.");
        if (value < min || value > max)
            throw new RequestException("INVALID_PARAMS", $"Parameter '{key}' is out of range.");
        return value;
    }

    public static byte[] DecodeBoundedBase64(string base64, int maxDecodedBytes, string paramName, bool requireNonEmpty = true)
    {
        // Reject oversized base64 strings before allocating; check decoded size strictly after decoding.
        var maxChars = ((maxDecodedBytes + 2) / 3) * 4 + 4;
        if (base64.Length > maxChars)
            throw new RequestException("TOO_LARGE", $"Parameter '{paramName}' exceeds the maximum allowed size.");
        byte[] decoded;
        try { decoded = Convert.FromBase64String(base64); }
        catch (FormatException)
        {
            throw new RequestException("INVALID_PARAMS", $"Parameter '{paramName}' is not valid base64.");
        }
        if (requireNonEmpty && decoded.Length == 0)
        {
            SecureBuffer.Zero(decoded);
            throw new RequestException("INVALID_PARAMS", $"Parameter '{paramName}' must not be empty.");
        }
        if (decoded.Length > maxDecodedBytes)
        {
            SecureBuffer.Zero(decoded);
            throw new RequestException("TOO_LARGE", $"Parameter '{paramName}' exceeds the maximum allowed size.");
        }
        return decoded;
    }
}
