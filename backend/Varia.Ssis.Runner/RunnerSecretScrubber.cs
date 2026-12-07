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
        "Passwd",
        "Passphrase",
        "User Password",
        "ProxyPassword",
        "Proxy Password",
        "ServerPassword",
        "Server Password",
        "SmtpPassword",
        "FtpPassword",
        "Access Token",
        "AccessToken",
        "AuthToken",
        "Authorization",
        "ApiKey",
        "Api Key",
        "Api_Key",
        "SharedAccessKey",
        "SharedAccessSignature",
        "Sas",
        "SasToken",
        "AccountKey",
        "PrivateKey",
        "Private Key",
        "ClientSecret",
        "Client Secret",
        "User Secret",
        "Secret",
        "Token",
    };

    private static readonly string[] SensitiveNameTokens =
    [
        "password",
        "passwd",
        "passphrase",
        "pwd",
        "secret",
        "token",
        "apikey",
        "api_key",
        "accountkey",
        "sharedaccesskey",
        "sharedaccesssignature",
        "sastoken",
        "privatekey",
        "credential",
    ];

    [GeneratedRegex(
        @"(?i)\b(password|passwd|passphrase|pwd|user\s*password|proxy\s*password|server\s*password|smtp\s*password|ftp\s*password|access\s*token|auth\s*token|authorization|api[-_\s]*key|sharedaccesskey|sharedaccesssignature|sas(?:token)?|accountkey|private[-_\s]*key|client\s*secret|user\s*secret)\s*=\s*(?:""(?:[^""]|"""")*""|'(?:[^']|'')*'|\{(?:[^}]|\}\})*\}|[^;\r\n]*)",
        RegexOptions.CultureInvariant)]
    private static partial Regex InlineSecretPattern();

    [GeneratedRegex(
        @"(?i)\b(Bearer\s+)[A-Za-z0-9\-._~+/]+=*",
        RegexOptions.CultureInvariant)]
    private static partial Regex BearerTokenPattern();

    [GeneratedRegex(
        @"(?i)\b([a-z][a-z0-9+.\-]*://[^/\s:@]+:)([^/\s@]+)(@)",
        RegexOptions.CultureInvariant)]
    private static partial Regex UrlUserInfoPattern();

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
        var inBraces = false;
        var seenEquals = false;
        var atValueStart = false;

        for (var i = 0; i < input.Length; i++)
        {
            var ch = input[i];
            if (inBraces)
            {
                current.Append(ch);
                if (ch == '}')
                {
                    if (i + 1 < input.Length && input[i + 1] == '}')
                    {
                        current.Append(input[++i]);
                    }
                    else
                    {
                        inBraces = false;
                    }
                }
            }
            else if (quote is not null)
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
            else if (ch == ';')
            {
                segments.Add(current.ToString());
                current.Clear();
                seenEquals = false;
                atValueStart = false;
            }
            else if (!seenEquals && ch == '=')
            {
                seenEquals = true;
                atValueStart = true;
                current.Append(ch);
            }
            else if (atValueStart && char.IsWhiteSpace(ch))
            {
                current.Append(ch);
            }
            else if (atValueStart && ch is '"' or '\'')
            {
                quote = ch;
                atValueStart = false;
                current.Append(ch);
            }
            else if (atValueStart && ch == '{')
            {
                inBraces = true;
                atValueStart = false;
                current.Append(ch);
            }
            else
            {
                if (seenEquals) atValueStart = false;
                current.Append(ch);
            }
        }
        if (current.Length > 0) segments.Add(current.ToString());
        return segments;
    }

    public static string UnquoteConnectionValue(string value)
    {
        var trimmed = value.Trim();
        if (trimmed.Length >= 2)
        {
            if ((trimmed[0] == '"' && trimmed[^1] == '"')
                || (trimmed[0] == '\'' && trimmed[^1] == '\''))
            {
                var q = trimmed[0];
                return trimmed[1..^1].Replace(new string(q, 2), q.ToString(), StringComparison.Ordinal);
            }
            if (trimmed[0] == '{' && trimmed[^1] == '}')
            {
                return trimmed[1..^1].Replace("}}", "}", StringComparison.Ordinal);
            }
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
        // Also extract embedded URL userinfo passwords (e.g. https://user:secret@host/path).
        foreach (Match match in UrlUserInfoPattern().Matches(connectionString))
        {
            var urlPwd = match.Groups[2].Value;
            if (urlPwd.Length >= 3 && !secrets.Contains(urlPwd, StringComparer.Ordinal))
            {
                secrets.Add(urlPwd);
            }
        }
        return secrets;
    }

    public static string Scrub(string? text, IReadOnlyList<string>? secretsToScrub = null)
    {
        if (string.IsNullOrEmpty(text)) return string.Empty;
        var result = InlineSecretPattern().Replace(text, "$1=***");
        result = BearerTokenPattern().Replace(result, "$1***");
        result = UrlUserInfoPattern().Replace(result, "$1***$3");
        if (secretsToScrub is { Count: > 0 })
        {
            // Scrub longest secrets first so shorter substrings cannot partially mask longer secrets and leak their tails.
            IEnumerable<string> ordered = secretsToScrub.Count > 1
                ? secretsToScrub.OrderByDescending(static s => s?.Length ?? 0)
                : secretsToScrub;
            foreach (var secret in ordered)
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
