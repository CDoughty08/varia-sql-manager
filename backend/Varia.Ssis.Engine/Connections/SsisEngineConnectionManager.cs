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
    XElement? RawObjectData);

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

        if (evaluatePropertyExpression is not null && def.PropertyExpressions.Count > 0)
        {
            string? serverOverride = null;
            string? catalogOverride = null;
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
            }

            if (serverOverride is not null || catalogOverride is not null)
            {
                effectiveConnString = ApplyServerAndCatalogOverrides(effectiveConnString, serverOverride, catalogOverride);
            }
        }

        var kind = ClassifyKind(def.CreationName, effectiveConnString);
        var translatedFromOleDb = false;
        string? originalProvider = null;

        if (kind == SsisEngineConnectionKind.SqlServer && IsOleDbCreationName(def.CreationName))
        {
            var translated = SsisOleDbToSqlClientTranslator.Translate(effectiveConnString);
            effectiveConnString = translated.ConnectionString;
            translatedFromOleDb = translated.IsSqlServerOleDb;
            originalProvider = translated.OriginalProvider;
        }
        else if (kind == SsisEngineConnectionKind.SqlServer && SsisOleDbToSqlClientTranslator.TryExtractProvider(effectiveConnString) is not null)
        {
            var translated = SsisOleDbToSqlClientTranslator.Translate(effectiveConnString);
            effectiveConnString = translated.ConnectionString;
            translatedFromOleDb = translated.IsSqlServerOleDb;
            originalProvider = translated.OriginalProvider;
        }

        return new ResolvedSsisConnection(
            Name: def.ObjectName,
            DtsId: def.DtsId,
            CreationName: def.CreationName,
            Kind: kind,
            ConnectionString: effectiveConnString,
            TranslatedFromOleDb: translatedFromOleDb,
            OriginalProvider: originalProvider,
            RetainSameConnection: def.RetainSameConnection,
            RawObjectData: def.RawObjectData);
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

    private static string ApplyServerAndCatalogOverrides(string connStr, string? server, string? catalog)
    {
        var pairs = SsisOleDbToSqlClientTranslator.ParseKeyValuePairs(connStr);
        var updated = new List<string>(pairs.Count + 2);
        var replacedServer = false;
        var replacedCatalog = false;

        foreach (var (k, v) in pairs)
        {
            if (server is not null && (k.Equals("Data Source", StringComparison.OrdinalIgnoreCase) || k.Equals("Server", StringComparison.OrdinalIgnoreCase)))
            {
                updated.Add($"{k}={SsisOleDbToSqlClientTranslator.QuoteValueIfNeeded(server)}");
                replacedServer = true;
            }
            else if (catalog is not null && (k.Equals("Initial Catalog", StringComparison.OrdinalIgnoreCase) || k.Equals("Database", StringComparison.OrdinalIgnoreCase)))
            {
                updated.Add($"{k}={SsisOleDbToSqlClientTranslator.QuoteValueIfNeeded(catalog)}");
                replacedCatalog = true;
            }
            else
            {
                updated.Add($"{k}={v}");
            }
        }

        if (server is not null && !replacedServer) updated.Add($"Data Source={SsisOleDbToSqlClientTranslator.QuoteValueIfNeeded(server)}");
        if (catalog is not null && !replacedCatalog) updated.Add($"Initial Catalog={SsisOleDbToSqlClientTranslator.QuoteValueIfNeeded(catalog)}");
        return string.Join(';', updated);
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
