using System.Data.Common;
using System.Data.Odbc;
using System.Xml.Linq;
using Microsoft.Data.SqlClient;
using Varia.Ssis.Core;
using Varia.Ssis.ScriptSdk;

namespace Varia.Ssis.Engine.Connections;

public enum SsisEngineConnectionKind
{
    Unknown = 0,
    SqlServer = 1,
    Odbc = 2,
    FlatFile = 3,
    File = 4,
    Http = 5,
    Ftp = 6,
    Smtp = 7,
}

public sealed record ResolvedSsisConnection(
    string Name,
    string DtsId,
    string CreationName,
    SsisEngineConnectionKind Kind,
    string ConnectionString,
    bool TranslatedFromOleDb,
    string? OriginalProvider,
    bool RetainSameConnection,
    XElement? RawObjectData,
    IReadOnlyList<string>? TranslationWarnings = null);

/// <summary>
/// Cross-platform connection manager factory supporting SQL Server (OLE DB translated &amp; ADO.NET),
/// ODBC (<see cref="OdbcConnection"/> with actionable missing-libodbc/driver diagnostics on POSIX),
/// FLATFILE/FILE, HTTP, FTP, and SMTP connections.
/// </summary>
public sealed class SsisEngineConnectionManager : IAsyncDisposable
{
    private readonly List<ConnectionManagerDocument> _definitions = [];
    private readonly Dictionary<string, DbConnection> _retainedConnections = new(StringComparer.OrdinalIgnoreCase);
    private readonly SemaphoreSlim _retainGate = new(1, 1);

    public SsisEngineConnectionManager(
        IEnumerable<ConnectionManagerDocument>? packageConnections,
        IEnumerable<ConnectionManagerDocument>? projectConnections = null)
    {
        if (packageConnections is not null)
        {
            _definitions.AddRange(packageConnections);
        }
        if (projectConnections is not null)
        {
            _definitions.AddRange(projectConnections);
        }
    }

    public IReadOnlyList<ConnectionManagerDocument> Definitions => _definitions;

    public ConnectionManagerDocument? FindDefinition(string nameOrId)
    {
        if (string.IsNullOrWhiteSpace(nameOrId))
        {
            return null;
        }

        var trimmed = nameOrId.Trim();
        var normalizedGuid = NormalizeGuid(trimmed);

        foreach (var def in _definitions)
        {
            if (!string.IsNullOrEmpty(def.DtsId)
                && string.Equals(NormalizeGuid(def.DtsId), normalizedGuid, StringComparison.OrdinalIgnoreCase))
            {
                return def;
            }
            if (string.Equals(def.ObjectName, trimmed, StringComparison.OrdinalIgnoreCase))
            {
                return def;
            }
            if (!string.IsNullOrEmpty(def.RefId)
                && (string.Equals(def.RefId, trimmed, StringComparison.OrdinalIgnoreCase)
                    || def.RefId.EndsWith($"[{trimmed}]", StringComparison.OrdinalIgnoreCase)))
            {
                return def;
            }
        }

        return null;
    }

    public ResolvedSsisConnection Resolve(
        string nameOrId,
        Func<string, string?>? evaluatePropertyExpression = null)
    {
        var def = FindDefinition(nameOrId)
            ?? throw new SsisEngineException(
                SsisEngineErrorCodes.ConnectionNotFound,
                $"Connection manager '{nameOrId}' was not found in the package or project.");

        return ResolveDocument(def, evaluatePropertyExpression);
    }

    public ResolvedSsisConnection ResolveDocument(
        ConnectionManagerDocument def,
        Func<string, string?>? evaluatePropertyExpression = null)
    {
        ArgumentNullException.ThrowIfNull(def);

        var effectiveConnString = def.ConnectionString ?? ExtractFallbackConnectionString(def) ?? string.Empty;
        var effectiveRetain = def.RetainSameConnection;

        if (evaluatePropertyExpression is not null && def.PropertyExpressions.Count > 0)
        {
            string? serverOverride = null;
            string? catalogOverride = null;
            string? userNameOverride = null;
            string? passwordOverride = null;
            string? serverUrlOverride = null;
            string? serverPortOverride = null;
            string? smtpServerOverride = null;
            foreach (var expr in def.PropertyExpressions)
            {
                var evaluated = evaluatePropertyExpression(expr.Expression);
                if (evaluated is null) continue;
                if (expr.Name.Equals("ConnectionString", StringComparison.OrdinalIgnoreCase))
                {
                    effectiveConnString = evaluated;
                }
                else if (expr.Name.Equals("ServerName", StringComparison.OrdinalIgnoreCase))
                {
                    serverOverride = evaluated;
                }
                else if (expr.Name.Equals("InitialCatalog", StringComparison.OrdinalIgnoreCase))
                {
                    catalogOverride = evaluated;
                }
                else if (expr.Name.Equals("UserName", StringComparison.OrdinalIgnoreCase)
                    || expr.Name.Equals("UserID", StringComparison.OrdinalIgnoreCase)
                    || expr.Name.Equals("ServerUserName", StringComparison.OrdinalIgnoreCase))
                {
                    userNameOverride = evaluated;
                }
                else if (expr.Name.Equals("Password", StringComparison.OrdinalIgnoreCase)
                    || expr.Name.Equals("ServerPassword", StringComparison.OrdinalIgnoreCase))
                {
                    passwordOverride = evaluated;
                }
                else if (expr.Name.Equals("ServerURL", StringComparison.OrdinalIgnoreCase))
                {
                    serverUrlOverride = evaluated;
                }
                else if (expr.Name.Equals("ServerPort", StringComparison.OrdinalIgnoreCase))
                {
                    serverPortOverride = evaluated;
                }
                else if (expr.Name.Equals("SmtpServer", StringComparison.OrdinalIgnoreCase))
                {
                    smtpServerOverride = evaluated;
                }
                else if (expr.Name.Equals("RetainSameConnection", StringComparison.OrdinalIgnoreCase))
                {
                    if (bool.TryParse(evaluated.Trim(), out var parsedRetain))
                    {
                        effectiveRetain = parsedRetain;
                    }
                    else if (evaluated.Trim() is "1" or "-1")
                    {
                        effectiveRetain = true;
                    }
                    else if (evaluated.Trim() == "0")
                    {
                        effectiveRetain = false;
                    }
                }
            }

            var preKind = ClassifyKind(def.CreationName, effectiveConnString);
            var hasNonUrlOverrides = serverOverride is not null
                || catalogOverride is not null
                || userNameOverride is not null
                || passwordOverride is not null
                || serverPortOverride is not null
                || smtpServerOverride is not null;

            if (serverUrlOverride is not null && !hasNonUrlOverrides
                && preKind == SsisEngineConnectionKind.Http
                && (!effectiveConnString.Contains('=', StringComparison.Ordinal) || IsBareHttpUrl(effectiveConnString)))
            {
                effectiveConnString = serverUrlOverride;
            }
            else if (serverUrlOverride is not null || hasNonUrlOverrides)
            {
                effectiveConnString = ApplyConnectionPropertyOverrides(
                    effectiveConnString,
                    serverOverride,
                    catalogOverride,
                    userNameOverride,
                    passwordOverride,
                    serverUrlOverride,
                    serverPortOverride,
                    smtpServerOverride,
                    preKind);
            }
        }

        var kind = ClassifyKind(def.CreationName, effectiveConnString);
        var translatedFromOleDb = false;
        string? originalProvider = null;
        IReadOnlyList<string>? translationWarnings = null;

        if (kind == SsisEngineConnectionKind.SqlServer && IsOleDbCreationName(def.CreationName))
        {
            var translated = SsisOleDbToSqlClientTranslator.Translate(effectiveConnString);
            effectiveConnString = translated.ConnectionString;
            translatedFromOleDb = translated.IsSqlServerOleDb;
            originalProvider = translated.OriginalProvider;
            translationWarnings = translated.Warnings;
        }
        else if (kind == SsisEngineConnectionKind.SqlServer && SsisOleDbToSqlClientTranslator.TryExtractProvider(effectiveConnString) is not null)
        {
            var translated = SsisOleDbToSqlClientTranslator.Translate(effectiveConnString);
            effectiveConnString = translated.ConnectionString;
            translatedFromOleDb = translated.IsSqlServerOleDb;
            originalProvider = translated.OriginalProvider;
            translationWarnings = translated.Warnings;
        }

        return new ResolvedSsisConnection(
            Name: def.ObjectName,
            DtsId: def.DtsId,
            CreationName: def.CreationName,
            Kind: kind,
            ConnectionString: effectiveConnString,
            TranslatedFromOleDb: translatedFromOleDb,
            OriginalProvider: originalProvider,
            RetainSameConnection: effectiveRetain,
            RawObjectData: def.RawObjectData,
            TranslationWarnings: translationWarnings);
    }

    public async Task<(DbConnection Connection, bool IsRetained)> AcquireDbConnectionAsync(
        ResolvedSsisConnection resolved,
        CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(resolved);

        if (resolved.RetainSameConnection)
        {
            await _retainGate.WaitAsync(cancellationToken).ConfigureAwait(false);
            try
            {
                var key = !string.IsNullOrEmpty(resolved.DtsId) ? resolved.DtsId : resolved.Name;
                if (_retainedConnections.TryGetValue(key, out var existing))
                {
                    if (existing.State == System.Data.ConnectionState.Open)
                    {
                        return (existing, true);
                    }
                    _retainedConnections.Remove(key);
                    try { await existing.DisposeAsync().ConfigureAwait(false); } catch { }
                }

                var opened = await OpenNewDbConnectionAsync(resolved, cancellationToken).ConfigureAwait(false);
                _retainedConnections[key] = opened;
                return (opened, true);
            }
            finally
            {
                _retainGate.Release();
            }
        }

        var conn = await OpenNewDbConnectionAsync(resolved, cancellationToken).ConfigureAwait(false);
        return (conn, false);
    }

    public static async Task<DbConnection> OpenNewDbConnectionAsync(
        ResolvedSsisConnection resolved,
        CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(resolved);

        switch (resolved.Kind)
        {
            case SsisEngineConnectionKind.SqlServer:
            {
                var conn = new SqlConnection(resolved.ConnectionString);
                try
                {
                    await conn.OpenAsync(cancellationToken).ConfigureAwait(false);
                    return conn;
                }
                catch
                {
                    await conn.DisposeAsync().ConfigureAwait(false);
                    throw;
                }
            }

            case SsisEngineConnectionKind.Odbc:
            {
                OdbcConnection conn;
                try
                {
                    conn = new OdbcConnection(resolved.ConnectionString);
                }
                catch (Exception ex) when (IsMissingOdbcNativeLibrary(ex))
                {
                    throw new SsisEngineException(
                        SsisEngineErrorCodes.OdbcDriverMissing,
                        CreateOdbcMissingDriverDiagnostic(ex.Message, OperatingSystem.IsWindows(), OperatingSystem.IsMacOS()),
                        ex);
                }

                try
                {
                    await conn.OpenAsync(cancellationToken).ConfigureAwait(false);
                    return conn;
                }
                catch (Exception ex) when (IsMissingOdbcNativeLibrary(ex) || ex is OdbcException)
                {
                    await conn.DisposeAsync().ConfigureAwait(false);
                    if (IsMissingOdbcNativeLibrary(ex) || IsOdbcDriverNotFoundError(ex))
                    {
                        throw new SsisEngineException(
                            SsisEngineErrorCodes.OdbcDriverMissing,
                            CreateOdbcMissingDriverDiagnostic(ex.Message, OperatingSystem.IsWindows(), OperatingSystem.IsMacOS()),
                            ex);
                    }
                    throw new SsisEngineException(
                        SsisEngineErrorCodes.TaskFailed,
                        $"ODBC connection '{resolved.Name}' failed to open: {ConnectionStringSanitizer.StripSensitiveKeys(ex.Message)}",
                        ex);
                }
                catch
                {
                    await conn.DisposeAsync().ConfigureAwait(false);
                    throw;
                }
            }

            default:
                throw new SsisEngineException(
                    SsisEngineErrorCodes.UnsupportedProvider,
                    $"Connection manager '{resolved.Name}' ({resolved.CreationName}) is not a relational database connection.");
        }
    }

    public static string CreateOdbcMissingDriverDiagnostic(string? nativeDetail, bool isWindows, bool isMacOs)
    {
        var installHint = isWindows
            ? "Install the target ODBC driver (for example, Microsoft ODBC Driver 18 for SQL Server) in Windows ODBC Data Source Administrator."
            : isMacOs
                ? "Install unixODBC (`brew install unixodbc`) and the target ODBC driver so `libodbc.2.dylib` is available."
                : "Install unixODBC (`sudo apt-get install unixodbc` / `dnf install unixODBC`) and the target ODBC driver so `libodbc.so.2` is available.";

        var suffix = string.IsNullOrWhiteSpace(nativeDetail)
            ? string.Empty
            : $" Detail: {ConnectionStringSanitizer.StripSensitiveKeys(nativeDetail)}";

        return $"ODBC runtime library (libodbc / unixODBC) or configured ODBC driver is missing on this host. {installHint}{suffix}";
    }

    public Dictionary<string, SsisConnectionDescriptor> BuildScriptDescriptors(Func<string, string?>? evaluatePropertyExpression = null)
    {
        var map = new Dictionary<string, SsisConnectionDescriptor>(StringComparer.OrdinalIgnoreCase);
        foreach (var def in _definitions)
        {
            try
            {
                var resolved = ResolveDocument(def, evaluatePropertyExpression);
                map[def.ObjectName] = new SsisConnectionDescriptor(def.ObjectName, resolved.ConnectionString, def.CreationName);
            }
            catch (SsisEngineException)
            {
                // Non-SQL OLE DB connections still pass raw descriptor to Tier B scripts if explicitly requested.
                map[def.ObjectName] = new SsisConnectionDescriptor(def.ObjectName, def.ConnectionString ?? string.Empty, def.CreationName);
            }
        }
        return map;
    }

    public static SsisEngineConnectionKind ClassifyKind(string? creationName, string? connectionString)
    {
        var cn = (creationName ?? string.Empty).Trim();
        if (cn.Equals("OLEDB", StringComparison.OrdinalIgnoreCase))
        {
            return SsisEngineConnectionKind.SqlServer;
        }
        // Check ODBC before ADO.NET so `ADO.NET:System.Data.Odbc.OdbcConnection` routes to Odbc.
        if (cn.Equals("ODBC", StringComparison.OrdinalIgnoreCase)
            || cn.Contains("OdbcConnection", StringComparison.OrdinalIgnoreCase))
        {
            return SsisEngineConnectionKind.Odbc;
        }
        if (cn.Equals("ADO.NET", StringComparison.OrdinalIgnoreCase)
            || cn.Contains("SqlConnection", StringComparison.OrdinalIgnoreCase)
            || cn.Contains("SqlClient", StringComparison.OrdinalIgnoreCase))
        {
            return SsisEngineConnectionKind.SqlServer;
        }
        if (cn.StartsWith("ADO.NET:", StringComparison.OrdinalIgnoreCase))
        {
            // Non-SqlClient ADO.NET providers (e.g. Oracle, OleDbConnection) are not SQL Server.
            return SsisEngineConnectionKind.Unknown;
        }
        if (cn.Equals("FLATFILE", StringComparison.OrdinalIgnoreCase))
        {
            return SsisEngineConnectionKind.FlatFile;
        }
        if (cn.Equals("FILE", StringComparison.OrdinalIgnoreCase))
        {
            return SsisEngineConnectionKind.File;
        }
        if (cn.Equals("HTTP", StringComparison.OrdinalIgnoreCase))
        {
            return SsisEngineConnectionKind.Http;
        }
        if (cn.Equals("FTP", StringComparison.OrdinalIgnoreCase))
        {
            return SsisEngineConnectionKind.Ftp;
        }
        if (cn.Equals("SMTP", StringComparison.OrdinalIgnoreCase))
        {
            return SsisEngineConnectionKind.Smtp;
        }

        if (!string.IsNullOrWhiteSpace(connectionString))
        {
            var provider = SsisOleDbToSqlClientTranslator.TryExtractProvider(connectionString);
            if (SsisOleDbToSqlClientTranslator.IsSqlServerOleDbProvider(provider))
            {
                return SsisEngineConnectionKind.SqlServer;
            }
            if (connectionString.Contains("Driver=", StringComparison.OrdinalIgnoreCase)
                || connectionString.Contains("Dsn=", StringComparison.OrdinalIgnoreCase))
            {
                return SsisEngineConnectionKind.Odbc;
            }
        }

        return SsisEngineConnectionKind.Unknown;
    }

    private static bool IsOleDbCreationName(string? creationName) =>
        !string.IsNullOrWhiteSpace(creationName)
        && creationName.Trim().Equals("OLEDB", StringComparison.OrdinalIgnoreCase);

    private static bool IsMissingOdbcNativeLibrary(Exception ex)
    {
        for (var cur = ex; cur is not null; cur = cur.InnerException)
        {
            if (cur is DllNotFoundException or EntryPointNotFoundException)
            {
                return true;
            }
            if (cur.Message.Contains("libodbc", StringComparison.OrdinalIgnoreCase)
                || cur.Message.Contains("unixodbc", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    private static bool IsOdbcDriverNotFoundError(Exception ex) =>
        ex.Message.Contains("IM002", StringComparison.OrdinalIgnoreCase)
        || ex.Message.Contains("Data source name not found", StringComparison.OrdinalIgnoreCase)
        || ex.Message.Contains("Can't open lib", StringComparison.OrdinalIgnoreCase);

    private static string? ExtractFallbackConnectionString(ConnectionManagerDocument def)
    {
        if (def.RawObjectData is null) return null;
        var inner = def.RawObjectData.Elements().FirstOrDefault();
        if (inner is null) return null;

        var attr = inner.Attributes().FirstOrDefault(a => a.Name.LocalName.Equals("ConnectionString", StringComparison.OrdinalIgnoreCase));
        if (attr is not null) return attr.Value;

        var urlAttr = inner.Attributes().FirstOrDefault(a => a.Name.LocalName.Equals("ServerURL", StringComparison.OrdinalIgnoreCase));
        if (urlAttr is not null) return urlAttr.Value;

        var serverAttr = inner.Attributes().FirstOrDefault(a => a.Name.LocalName.Equals("ServerName", StringComparison.OrdinalIgnoreCase));
        if (serverAttr is not null) return serverAttr.Value;

        return null;
    }

    private static string ApplyConnectionPropertyOverrides(
        string connStr,
        string? server,
        string? catalog,
        string? userName,
        string? password,
        string? serverUrl,
        string? serverPort,
        string? smtpServer,
        SsisEngineConnectionKind kind)
    {
        // Preserve bare non-KV connection strings (e.g. "https://api.example/v1?a=1", "ftp.example:21", "mail.example")
        // so applying UserName/Password/ServerPort overrides does not wipe out or mangle the target URL or host.
        var trimmedRaw = connStr.Trim();
        var isBareHttp = kind == SsisEngineConnectionKind.Http && IsBareHttpUrl(trimmedRaw);
        var pairs = isBareHttp ? [] : SsisOleDbToSqlClientTranslator.ParseKeyValuePairs(connStr);
        var updated = new List<string>(pairs.Count + 6);
        var replacedServer = false;
        var replacedCatalog = false;
        var replacedUser = false;
        var replacedPassword = false;
        var replacedUrl = false;
        var replacedPort = false;
        var replacedSmtp = false;

        if (pairs.Count == 0 && trimmedRaw.Length > 0)
        {
            if (kind == SsisEngineConnectionKind.Http)
            {
                updated.Add($"ServerURL={SsisOleDbToSqlClientTranslator.QuoteValueIfNeeded(serverUrl ?? trimmedRaw)}");
                replacedUrl = true;
            }
            else if (kind == SsisEngineConnectionKind.Ftp)
            {
                if (server is null)
                {
                    updated.Add($"ServerName={SsisOleDbToSqlClientTranslator.QuoteValueIfNeeded(trimmedRaw)}");
                    replacedServer = true;
                }
            }
            else if (kind == SsisEngineConnectionKind.Smtp)
            {
                if (smtpServer is null)
                {
                    updated.Add($"SmtpServer={SsisOleDbToSqlClientTranslator.QuoteValueIfNeeded(trimmedRaw)}");
                    replacedSmtp = true;
                }
            }
            else if (server is null)
            {
                updated.Add($"Data Source={SsisOleDbToSqlClientTranslator.QuoteValueIfNeeded(trimmedRaw)}");
                replacedServer = true;
            }
        }

        foreach (var (k, v) in pairs)
        {
            if (server is not null && (k.Equals("Data Source", StringComparison.OrdinalIgnoreCase) || k.Equals("Server", StringComparison.OrdinalIgnoreCase) || k.Equals("ServerName", StringComparison.OrdinalIgnoreCase)))
            {
                updated.Add($"{k}={SsisOleDbToSqlClientTranslator.QuoteValueIfNeeded(server)}");
                replacedServer = true;
            }
            else if (catalog is not null && (k.Equals("Initial Catalog", StringComparison.OrdinalIgnoreCase) || k.Equals("Database", StringComparison.OrdinalIgnoreCase)))
            {
                updated.Add($"{k}={SsisOleDbToSqlClientTranslator.QuoteValueIfNeeded(catalog)}");
                replacedCatalog = true;
            }
            else if (userName is not null && (k.Equals("User ID", StringComparison.OrdinalIgnoreCase) || k.Equals("Uid", StringComparison.OrdinalIgnoreCase) || k.Equals("UserName", StringComparison.OrdinalIgnoreCase) || k.Equals("ServerUserName", StringComparison.OrdinalIgnoreCase)))
            {
                updated.Add($"{k}={SsisOleDbToSqlClientTranslator.QuoteValueIfNeeded(userName)}");
                replacedUser = true;
            }
            else if (password is not null && (k.Equals("Password", StringComparison.OrdinalIgnoreCase) || k.Equals("Pwd", StringComparison.OrdinalIgnoreCase) || k.Equals("ServerPassword", StringComparison.OrdinalIgnoreCase)))
            {
                updated.Add($"{k}={SsisOleDbToSqlClientTranslator.QuoteValueIfNeeded(password)}");
                replacedPassword = true;
            }
            else if (serverUrl is not null && k.Equals("ServerURL", StringComparison.OrdinalIgnoreCase))
            {
                updated.Add($"{k}={SsisOleDbToSqlClientTranslator.QuoteValueIfNeeded(serverUrl)}");
                replacedUrl = true;
            }
            else if (serverPort is not null && (k.Equals("ServerPort", StringComparison.OrdinalIgnoreCase) || k.Equals("Port", StringComparison.OrdinalIgnoreCase)))
            {
                updated.Add($"{k}={SsisOleDbToSqlClientTranslator.QuoteValueIfNeeded(serverPort)}");
                replacedPort = true;
            }
            else if (smtpServer is not null && k.Equals("SmtpServer", StringComparison.OrdinalIgnoreCase))
            {
                updated.Add($"{k}={SsisOleDbToSqlClientTranslator.QuoteValueIfNeeded(smtpServer)}");
                replacedSmtp = true;
            }
            else
            {
                updated.Add($"{k}={v}");
            }
        }

        if (server is not null && !replacedServer)
        {
            var serverKey = kind is SsisEngineConnectionKind.Ftp ? "ServerName" : "Data Source";
            updated.Add($"{serverKey}={SsisOleDbToSqlClientTranslator.QuoteValueIfNeeded(server)}");
        }
        if (catalog is not null && !replacedCatalog)
        {
            updated.Add($"Initial Catalog={SsisOleDbToSqlClientTranslator.QuoteValueIfNeeded(catalog)}");
        }
        if (userName is not null && !replacedUser)
        {
            var userKey = kind is SsisEngineConnectionKind.Ftp or SsisEngineConnectionKind.Http ? "ServerUserName" : "User ID";
            updated.Add($"{userKey}={SsisOleDbToSqlClientTranslator.QuoteValueIfNeeded(userName)}");
        }
        if (password is not null && !replacedPassword)
        {
            var pwdKey = kind is SsisEngineConnectionKind.Ftp or SsisEngineConnectionKind.Http ? "ServerPassword" : "Password";
            updated.Add($"{pwdKey}={SsisOleDbToSqlClientTranslator.QuoteValueIfNeeded(password)}");
        }
        if (serverUrl is not null && !replacedUrl)
        {
            updated.Add($"ServerURL={SsisOleDbToSqlClientTranslator.QuoteValueIfNeeded(serverUrl)}");
        }
        if (serverPort is not null && !replacedPort)
        {
            updated.Add($"ServerPort={SsisOleDbToSqlClientTranslator.QuoteValueIfNeeded(serverPort)}");
        }
        if (smtpServer is not null && !replacedSmtp)
        {
            updated.Add($"SmtpServer={SsisOleDbToSqlClientTranslator.QuoteValueIfNeeded(smtpServer)}");
        }
        return string.Join(';', updated);
    }

    private static bool IsBareHttpUrl(string value)
    {
        var t = value.Trim();
        return (t.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
            || t.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
            && Uri.TryCreate(t, UriKind.Absolute, out _);
    }

    private static string NormalizeGuid(string value) =>
        value.Trim().Trim('{', '}');

    public async ValueTask DisposeAsync()
    {
        await _retainGate.WaitAsync().ConfigureAwait(false);
        try
        {
            foreach (var conn in _retainedConnections.Values)
            {
                try { await conn.DisposeAsync().ConfigureAwait(false); } catch { }
            }
            _retainedConnections.Clear();
        }
        finally
        {
            _retainGate.Release();
            _retainGate.Dispose();
        }
    }
}
