using System.Text;
using System.Text.RegularExpressions;

namespace Varia.Ssis.Runner;

/// <summary>
/// Scrubs package passwords, connection string credentials, and caller-provided secret values
/// from all logs, JSON outputs, and connection test diagnostics.
/// </summary>
public static partial class RunnerSecretScrubber
{
    private static readonly HashSet<string> SensitiveKeys = new(StringComparer.OrdinalIgnoreCase)
    {
        "Password",
        "Pwd",
        "User Password",
        "ProxyPassword",
        "Proxy Password",
        "Access Token",
        "AccessToken",
        "SharedAccessKey",
        "AccountKey",
        "ClientSecret",
        "Client Secret",
        "User Secret",
    };

    private static readonly string[] SensitiveNameTokens =
    [
        "password",
        "passwd",
        "pwd",
        "secret",
        "token",
        "apikey",
        "api_key",
        "accountkey",
        "sharedaccesskey",
        "privatekey",
        "credential",
    ];

    [GeneratedRegex(
        @"(?i)\b(password|pwd|user\s*password|proxy\s*password|access\s*token|sharedaccesskey|accountkey|client\s*secret|user\s*secret)\s*=\s*(?:""(?:[^""]|"""")*""|'(?:[^']|'')*'|[^;\r\n]*)",
        RegexOptions.CultureInvariant)]
    private static partial Regex InlineSecretPattern();

    public static bool IsSensitiveVariableOrParamName(string? name)
    {
        if (string.IsNullOrWhiteSpace(name)) return false;
        var lowered = name.Trim().ToLowerInvariant();
        foreach (var token in SensitiveNameTokens)
        {
            if (lowered.Contains(token, StringComparison.Ordinal)) return true;
        }
        return false;
    }

    public static List<string> SplitConnectionSegments(string input)
    {
        var segments = new List<string>();
        var current = new StringBuilder(input.Length);
        char? quote = null;
        for (var i = 0; i < input.Length; i++)
        {
            var ch = input[i];
            if (quote is not null)
            {
                current.Append(ch);
                if (ch == quote.Value)
                {
                    if (i + 1 < input.Length && input[i + 1] == quote.Value)
                    {
                        current.Append(input[++i]);
                    }
                    else
                    {
                        quote = null;
                    }
                }
            }
            else if (ch is '"' or '\'')
            {
                quote = ch;
                current.Append(ch);
            }
            else if (ch == ';')
            {
                segments.Add(current.ToString());
                current.Clear();
            }
            else
            {
                current.Append(ch);
            }
        }
        if (current.Length > 0) segments.Add(current.ToString());
        return segments;
    }

    public static string UnquoteConnectionValue(string value)
    {
        var trimmed = value.Trim();
        if (trimmed.Length >= 2
            && ((trimmed[0] == '"' && trimmed[^1] == '"')
                || (trimmed[0] == '\'' && trimmed[^1] == '\'')))
        {
            var q = trimmed[0];
            return trimmed[1..^1].Replace(new string(q, 2), q.ToString(), StringComparison.Ordinal);
        }
        return trimmed;
    }

    public static IReadOnlyList<string> ExtractConnectionSecrets(string? connectionString)
    {
        if (string.IsNullOrWhiteSpace(connectionString)) return [];
        var secrets = new List<string>();
        foreach (var part in SplitConnectionSegments(connectionString))
        {
            var eq = part.IndexOf('=');
            if (eq <= 0) continue;
            var key = part[..eq].Trim();
            if (!SensitiveKeys.Contains(key)) continue;
            var rawVal = part[(eq + 1)..].Trim();
            var unquoted = UnquoteConnectionValue(rawVal);
            if (unquoted.Length >= 3 && !secrets.Contains(unquoted, StringComparer.Ordinal))
            {
                secrets.Add(unquoted);
            }
            if (rawVal.Length >= 3 && rawVal != unquoted && !secrets.Contains(rawVal, StringComparer.Ordinal))
            {
                secrets.Add(rawVal);
            }
        }
        return secrets;
    }

    public static string Scrub(string? text, IReadOnlyList<string>? secretsToScrub = null)
    {
        if (string.IsNullOrEmpty(text)) return string.Empty;
        var result = InlineSecretPattern().Replace(text, "$1=***");
        if (secretsToScrub is { Count: > 0 })
        {
            foreach (var secret in secretsToScrub)
            {
                if (!string.IsNullOrEmpty(secret) && secret.Length >= 3)
                {
                    result = result.Replace(secret, "***", StringComparison.Ordinal);
                }
            }
        }
        return result;
    }
}
