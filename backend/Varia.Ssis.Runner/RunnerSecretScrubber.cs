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

    [GeneratedRegex(
        @"(?i)\b(password|pwd|user\s*password|proxy\s*password|access\s*token|sharedaccesskey|accountkey|client\s*secret|user\s*secret)\s*=\s*(?:""(?:[^""]|"""")*""|'(?:[^']|'')*'|[^;\r\n]*)",
        RegexOptions.CultureInvariant)]
    private static partial Regex InlineSecretPattern();

    public static IReadOnlyList<string> ExtractConnectionSecrets(string? connectionString)
    {
        if (string.IsNullOrWhiteSpace(connectionString)) return [];
        var secrets = new List<string>();
        foreach (var part in connectionString.Split(';'))
        {
            var eq = part.IndexOf('=');
            if (eq <= 0) continue;
            var key = part[..eq].Trim();
            if (!SensitiveKeys.Contains(key)) continue;
            var val = part[(eq + 1)..].Trim().Trim('"', '\'');
            if (val.Length >= 3 && !secrets.Contains(val, StringComparer.Ordinal))
            {
                secrets.Add(val);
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
