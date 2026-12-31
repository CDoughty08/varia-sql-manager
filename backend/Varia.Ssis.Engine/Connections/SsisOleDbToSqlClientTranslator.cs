using System.Globalization;
using System.Text;
using Microsoft.Data.SqlClient;

namespace Varia.Ssis.Engine.Connections;

public sealed record SsisOleDbTranslationResult(
    bool IsSqlServerOleDb,
    string ConnectionString,
    string? OriginalProvider,
    IReadOnlyList<string> StrippedKeywords,
    IReadOnlyList<string> Warnings);

/// <summary>
/// Translates SQL Server OLE DB connection strings (<c>MSOLEDBSQL*</c>, <c>SQLNCLI*</c>, <c>SQLOLEDB*</c>)
/// into <see cref="SqlConnection"/> connection strings for cross-platform execution without logging secrets.
/// </summary>
public static class SsisOleDbToSqlClientTranslator
{
    private static readonly HashSet<string> SqlServerProviders = new(StringComparer.OrdinalIgnoreCase)
    {
        "MSOLEDBSQL",
        "MSOLEDBSQL.1",
        "MSOLEDBSQL19",
        "MSOLEDBSQL19.1",
        "SQLNCLI11",
        "SQLNCLI11.1",
        "SQLNCLI10",
        "SQLNCLI10.1",
        "SQLNCLI",
        "SQLOLEDB",
        "SQLOLEDB.1",
    };

    private static readonly HashSet<string> IgnoredOleDbOnlyKeywords = new(StringComparer.OrdinalIgnoreCase)
    {
        "Provider",
        "Auto Translate",
        "Persist Security Info",
        "Use Procedure for Prepare",
        "Tag with column collation when possible",
        "Initial File Name",
        "DataTypeCompatibility",
        "Current Language",
        "Extended Properties",
        "OLE DB Services",
        "General Timeout",
        "Prompt",
        "Locale Identifier",
        "Mode",
        "Window Handle",
    };

    public static bool IsSqlServerOleDbProvider(string? provider) =>
        !string.IsNullOrWhiteSpace(provider) && SqlServerProviders.Contains(provider.Trim());

    public static string? TryExtractProvider(string? connectionString)
    {
        if (string.IsNullOrWhiteSpace(connectionString))
        {
            return null;
        }

        string? lastProvider = null;
        foreach (var (key, value) in ParseKeyValuePairs(connectionString))
        {
            if (key.Equals("Provider", StringComparison.OrdinalIgnoreCase))
            {
                var unquoted = UnquoteValue(value.Trim());
                if (!string.IsNullOrWhiteSpace(unquoted))
                {
                    lastProvider = unquoted;
                }
            }
        }
        return lastProvider;
    }

    /// <summary>
    /// Translates an OLE DB or ADO.NET SQL Server connection string into a <see cref="SqlConnectionStringBuilder"/>
    /// connection string. Throws <see cref="SsisEngineException"/> fail-closed on non-SQL-Server OLE DB providers
    /// (such as ACE/Jet/Oracle/Analysis Services).
    /// </summary>
    public static SsisOleDbTranslationResult Translate(string connectionString)
    {
        ArgumentNullException.ThrowIfNull(connectionString);

        var pairs = ParseKeyValuePairs(connectionString);
        string? provider = null;
        foreach (var (k, v) in pairs)
        {
            if (k.Equals("Provider", StringComparison.OrdinalIgnoreCase))
            {
                var candidate = UnquoteValue(v.Trim());
                if (!string.IsNullOrWhiteSpace(candidate))
                {
                    if (!IsSqlServerOleDbProvider(candidate))
                    {
                        throw new SsisEngineException(
                            SsisEngineErrorCodes.UnsupportedProvider,
                            $"OLE DB provider '{candidate}' is not a SQL Server provider and cannot be translated to Microsoft.Data.SqlClient. Use a Windows execution target for this connection.");
                    }
                    provider = candidate;
                }
            }
        }

        var isOleDb = !string.IsNullOrWhiteSpace(provider);

        var builder = new SqlConnectionStringBuilder();
        var stripped = new List<string>();
        var warnings = new List<string>();
        var hasOleDbEncrypt = false;
        var hasOleDbTrust = false;

        foreach (var (rawKey, rawValue) in pairs)
        {
            var key = rawKey.Trim();
            var value = UnquoteValue(rawValue.Trim());
            if (key.Length == 0)
            {
                continue;
            }

            if (key.Equals("Provider", StringComparison.OrdinalIgnoreCase))
            {
                stripped.Add(key);
                continue;
            }

            if (IgnoredOleDbOnlyKeywords.Contains(key))
            {
                stripped.Add(key);
                continue;
            }

            switch (key.ToLowerInvariant())
            {
                case "data source":
                case "server":
                case "addr":
                case "address":
                case "network address":
                    builder.DataSource = value;
                    break;

                case "initial catalog":
                case "database":
                    builder.InitialCatalog = value;
                    break;

                case "integrated security":
                    builder.IntegratedSecurity = value.Equals("SSPI", StringComparison.OrdinalIgnoreCase)
                        || (TryParseBool(value, out var isec) && isec);
                    break;

                case "trusted_connection":
                    if (TryParseBool(value, out var trusted))
                    {
                        builder.IntegratedSecurity = trusted;
                    }
                    break;

                case "user id":
                case "uid":
                    builder.UserID = value;
                    break;

                case "password":
                case "pwd":
                    builder.Password = value;
                    break;

                // In OLE DB strings, prefer the properties read by SSIS to any leftover SqlClient aliases.
                case "use encryption for data":
                    stripped.Add(key);
                    hasOleDbEncrypt = isOleDb;
                    builder.Encrypt = ParseEncryptOption(value);
                    break;
                case "encrypt":
                    if (!hasOleDbEncrypt) builder.Encrypt = ParseEncryptOption(value);
                    break;

                case "trustservercertificate":
                case "trust server certificate":
                    var nativeTrust = key.Equals("Trust Server Certificate", StringComparison.OrdinalIgnoreCase);
                    if (hasOleDbTrust && !nativeTrust) break;
                    if (TryParseBool(value, out var tsc))
                    {
                        hasOleDbTrust = nativeTrust && isOleDb;
                        builder.TrustServerCertificate = tsc;
                    }
                    break;

                case "application name":
                case "app":
                    builder.ApplicationName = value;
                    break;

                case "connect timeout":
                case "connection timeout":
                case "timeout":
                    if (int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var timeout) && timeout >= 0)
                    {
                        builder.ConnectTimeout = timeout;
                    }
                    break;

                case "command timeout":
                    if (int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var cmdTimeout) && cmdTimeout >= 0)
                    {
                        builder.CommandTimeout = cmdTimeout;
                    }
                    break;

                case "packet size":
                case "packetsize":
                    if (int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var pktSize)
                        && pktSize is >= 512 and <= 32768)
                    {
                        builder.PacketSize = pktSize;
                    }
                    break;

                case "workstation id":
                case "wsid":
                    builder.WorkstationID = value;
                    break;

                case "multipleactiveresultsets":
                case "mars connection":
                    if (TryParseBool(value, out var mars))
                    {
                        builder.MultipleActiveResultSets = mars;
                    }
                    break;

                case "multisubnetfailover":
                case "multi subnet failover":
                    if (TryParseBool(value, out var msf))
                    {
                        builder.MultiSubnetFailover = msf;
                    }
                    break;

                case "applicationintent":
                case "application intent":
                    if (Enum.TryParse<ApplicationIntent>(value, ignoreCase: true, out var intent))
                    {
                        builder.ApplicationIntent = intent;
                    }
                    break;

                case "failover partner":
                    builder.FailoverPartner = value;
                    break;

                case "hostnameincertificate":
                case "host name in certificate":
                    builder.HostNameInCertificate = value;
                    break;

                case "authentication":
                    if (Enum.TryParse<SqlAuthenticationMethod>(value.Replace(" ", string.Empty, StringComparison.Ordinal), ignoreCase: true, out var authMethod))
                    {
                        builder.Authentication = authMethod;
                    }
                    break;

                case "pooling":
                    if (TryParseBool(value, out var pooling))
                    {
                        builder.Pooling = pooling;
                    }
                    break;

                case "max pool size":
                    if (int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var maxPool) && maxPool > 0)
                    {
                        builder.MaxPoolSize = maxPool;
                    }
                    break;

                case "min pool size":
                    if (int.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var minPool) && minPool >= 0)
                    {
                        builder.MinPoolSize = minPool;
                    }
                    break;

                default:
                    // Ignore unknown OLE DB-specific keywords safely without leaking values.
                    stripped.Add(key);
                    warnings.Add($"Stripped unrecognized OLE DB keyword '{key}' during SqlClient translation.");
                    break;
            }
        }

        // Explicitly set Encrypt=Mandatory for MSOLEDBSQL19* when Encrypt is omitted; other providers inherit SqlClient defaults.
        if (isOleDb
            && !pairs.Any(p => p.Key.Equals("Encrypt", StringComparison.OrdinalIgnoreCase)
                || p.Key.Equals("Use Encryption for Data", StringComparison.OrdinalIgnoreCase)))
        {
            if (provider!.StartsWith("MSOLEDBSQL19", StringComparison.OrdinalIgnoreCase))
            {
                builder.Encrypt = SqlConnectionEncryptOption.Mandatory;
            }
        }

        // Raise default TDS packet size for Data Flow throughput unless explicitly specified or MARS is enabled.
        // Cap unconditionally at 16383 bytes (Microsoft's documented TLS/Force-Encryption safe ceiling) so
        // servers with Force Encryption = Yes never fail with SSL packet-size errors even when client sets Encrypt=Optional.
        var hasExplicitPacketSize = pairs.Any(p =>
            p.Key.Equals("Packet Size", StringComparison.OrdinalIgnoreCase)
            || p.Key.Equals("PacketSize", StringComparison.OrdinalIgnoreCase));
        if (!hasExplicitPacketSize && !builder.MultipleActiveResultSets)
        {
            var ds = builder.DataSource;
            var isAzureCloudHost = ds.Contains(".database.windows.net", StringComparison.OrdinalIgnoreCase)
                || ds.Contains(".database.usgovcloudapi.net", StringComparison.OrdinalIgnoreCase)
                || ds.Contains(".database.chinacloudapi.cn", StringComparison.OrdinalIgnoreCase)
                || ds.Contains(".database.cloudapi.de", StringComparison.OrdinalIgnoreCase)
                || ds.Contains(".sql.azuresynapse.", StringComparison.OrdinalIgnoreCase)
                || ds.Contains(".fabric.microsoft.com", StringComparison.OrdinalIgnoreCase)
                || ds.Contains(".pbidedicated.windows.net", StringComparison.OrdinalIgnoreCase);
            if (!isAzureCloudHost)
            {
                builder.PacketSize = 16383;
            }
        }

        return new SsisOleDbTranslationResult(
            IsSqlServerOleDb: isOleDb,
            ConnectionString: builder.ConnectionString,
            OriginalProvider: provider,
            StrippedKeywords: stripped,
            Warnings: warnings);
    }

    private static SqlConnectionEncryptOption ParseEncryptOption(string value)
    {
        var trimmed = value.Trim();
        if (trimmed.Equals("strict", StringComparison.OrdinalIgnoreCase))
        {
            return SqlConnectionEncryptOption.Strict;
        }
        if (trimmed.Equals("mandatory", StringComparison.OrdinalIgnoreCase)
            || trimmed.Equals("yes", StringComparison.OrdinalIgnoreCase)
            || trimmed.Equals("true", StringComparison.OrdinalIgnoreCase)
            || trimmed == "1")
        {
            return SqlConnectionEncryptOption.Mandatory;
        }
        if (trimmed.Equals("optional", StringComparison.OrdinalIgnoreCase)
            || trimmed.Equals("no", StringComparison.OrdinalIgnoreCase)
            || trimmed.Equals("false", StringComparison.OrdinalIgnoreCase)
            || trimmed == "0")
        {
            return SqlConnectionEncryptOption.Optional;
        }
        return SqlConnectionEncryptOption.Mandatory;
    }

    private static bool TryParseBool(string value, out bool result)
    {
        var trimmed = value.Trim();
        if (trimmed.Equals("true", StringComparison.OrdinalIgnoreCase)
            || trimmed.Equals("yes", StringComparison.OrdinalIgnoreCase)
            || trimmed == "1")
        {
            result = true;
            return true;
        }
        if (trimmed.Equals("false", StringComparison.OrdinalIgnoreCase)
            || trimmed.Equals("no", StringComparison.OrdinalIgnoreCase)
            || trimmed == "0")
        {
            result = false;
            return true;
        }
        result = false;
        return false;
    }

    internal static string UnquoteValue(string value)
    {
        if (value.Length >= 2)
        {
            if (value[0] == '"' && value[^1] == '"')
            {
                return value[1..^1].Replace("\"\"", "\"", StringComparison.Ordinal);
            }
            if (value[0] == '\'' && value[^1] == '\'')
            {
                return value[1..^1].Replace("''", "'", StringComparison.Ordinal);
            }
            if (value[0] == '{' && value[^1] == '}' && IsSingleBraceQuoted(value))
            {
                return value[1..^1].Replace("}}", "}", StringComparison.Ordinal);
            }
        }
        return value;
    }

    private static bool IsSingleBraceQuoted(string value)
    {
        for (var i = 1; i < value.Length - 1; i++)
        {
            if (value[i] == '}')
            {
                if (i + 1 < value.Length - 1 && value[i + 1] == '}')
                {
                    i++;
                }
                else
                {
                    return false;
                }
            }
        }
        return true;
    }

    internal static string QuoteValueIfNeeded(string value)
    {
        if (value.Length == 0) return value;
        var needsQuote = value.Contains(';')
            || value.Contains('"')
            || value.Contains('\'')
            || char.IsWhiteSpace(value[0])
            || char.IsWhiteSpace(value[^1]);
        if (!needsQuote) return value;
        return "\"" + value.Replace("\"", "\"\"", StringComparison.Ordinal) + "\"";
    }

    internal static List<(string Key, string Value)> ParseKeyValuePairs(string input)
    {
        var pairs = new List<(string Key, string Value)>();
        var current = new StringBuilder(input.Length);
        char? quote = null;
        var inBraces = false;
        var seenEquals = false;
        var atValueStart = false;

        void FlushSegment()
        {
            var seg = current.ToString().Trim();
            current.Clear();
            seenEquals = false;
            atValueStart = false;
            if (seg.Length == 0) return;
            var eq = seg.IndexOf('=');
            if (eq > 0)
            {
                pairs.Add((seg[..eq].Trim(), seg[(eq + 1)..].Trim()));
            }
        }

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
                FlushSegment();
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

        FlushSegment();
        return pairs;
    }
}
