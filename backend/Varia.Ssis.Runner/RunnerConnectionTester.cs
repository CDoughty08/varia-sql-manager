using System.Data.Odbc;
using System.Diagnostics;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Text;
using Microsoft.Data.SqlClient;
using Varia.Ssis.Core;
using Varia.Ssis.Engine.Connections;

namespace Varia.Ssis.Runner;

public sealed record RunnerConnectionTestOutcome(
    bool Ok,
    string Status,
    long ElapsedMs,
    string Message,
    string? Details = null,
    string? Code = null);

/// <summary>
/// Cross-platform <c>ssisHost.connection.test</c> handler for <c>Varia.Ssis.Runner</c>.
/// Translates SQL Server OLE DB connections to <c>Microsoft.Data.SqlClient</c>, tests ODBC
/// via <c>System.Data.Odbc</c> with actionable missing-libodbc diagnostics, verifies file/flat-file
/// paths within optional workspace roots, and guards HTTP/SMTP probes against cloud metadata SSRF
/// via single-DNS resolution + IPv4-mapped unwrap + direct validated-IP socket connections.
/// </summary>
public static class RunnerConnectionTester
{
    public const int MaxCreationNameChars = 512;
    public const int MaxConnectionStringChars = 8_192;
    public const int MaxPathChars = 4_096;
    public const int MaxDiagnosticChars = 2_048;
    public const int MinTimeoutSeconds = 1;
    public const int MaxTimeoutSeconds = 60;
    public const int DefaultTimeoutSeconds = 15;

    public static async Task<RunnerConnectionTestOutcome> TestAsync(
        string creationName,
        string connectionString,
        int timeoutSeconds,
        string? workspaceRoot,
        CancellationToken cancellationToken,
        Func<string, Task<IPAddress[]>>? dnsResolver = null)
    {
        var sw = Stopwatch.StartNew();
        var secrets = RunnerSecretScrubber.ExtractConnectionSecrets(connectionString);
        RunnerConnectionTestOutcome raw;
        try
        {
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(Math.Clamp(timeoutSeconds, MinTimeoutSeconds, MaxTimeoutSeconds)));
            raw = await ExecuteTestAsync(creationName, connectionString, timeoutSeconds, workspaceRoot, timeoutCts.Token, dnsResolver).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (OperationCanceledException)
        {
            raw = new RunnerConnectionTestOutcome(
                Ok: false,
                Status: "failed",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: $"Connection test timed out after {timeoutSeconds}s.",
                Code: "TIMEOUT");
        }
        catch (Exception ex)
        {
            raw = new RunnerConnectionTestOutcome(
                Ok: false,
                Status: "failed",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: "Connection test failed.",
                Details: ex.Message,
                Code: "CONNECTION_FAILED");
        }

        var elapsed = Math.Max(0L, raw.ElapsedMs > 0 ? raw.ElapsedMs : sw.ElapsedMilliseconds);
        return new RunnerConnectionTestOutcome(
            Ok: raw.Ok,
            Status: raw.Status,
            ElapsedMs: elapsed,
            Message: Clip(RunnerSecretScrubber.Scrub(raw.Message, secrets), MaxDiagnosticChars),
            Details: raw.Details is null ? null : Clip(RunnerSecretScrubber.Scrub(raw.Details, secrets), MaxDiagnosticChars),
            Code: raw.Code);
    }

    private static async Task<RunnerConnectionTestOutcome> ExecuteTestAsync(
        string creationName,
        string connectionString,
        int timeoutSeconds,
        string? workspaceRoot,
        CancellationToken ct,
        Func<string, Task<IPAddress[]>>? dnsResolver)
    {
        var sw = Stopwatch.StartNew();
        var normalized = creationName.Trim().ToUpperInvariant();

        if (normalized.Contains("EXCEL", StringComparison.Ordinal)
            || normalized.Contains("MSMQ", StringComparison.Ordinal)
            || normalized.Contains("MSOLAP", StringComparison.Ordinal)
            || normalized.Contains("SMOSERVER", StringComparison.Ordinal)
            || normalized.Contains("WMI", StringComparison.Ordinal))
        {
            return new RunnerConnectionTestOutcome(
                Ok: false,
                Status: "unsupported",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: $"Connection manager type '{creationName}' requires native Windows ManagedDTS/COM drivers.",
                Code: "UNSUPPORTED_PROVIDER");
        }

        if (normalized.StartsWith("FLATFILE", StringComparison.Ordinal)
            || normalized is "FILE" or "MULTIFILE" or "MULTIFLATFILE")
        {
            return TestFileConnection(connectionString, workspaceRoot, sw);
        }

        if (normalized.StartsWith("HTTP", StringComparison.Ordinal))
        {
            return await TestHttpConnectionAsync(connectionString, sw, ct, dnsResolver).ConfigureAwait(false);
        }

        if (normalized.StartsWith("SMTP", StringComparison.Ordinal))
        {
            return await TestSmtpConnectionAsync(connectionString, sw, ct, dnsResolver).ConfigureAwait(false);
        }

        if (normalized.StartsWith("ODBC", StringComparison.Ordinal))
        {
            return await TestOdbcConnectionAsync(connectionString, timeoutSeconds, sw, ct).ConfigureAwait(false);
        }

        if (normalized.StartsWith("OLEDB", StringComparison.Ordinal)
            || normalized.StartsWith("ADO.NET", StringComparison.Ordinal)
            || normalized.StartsWith("SQL", StringComparison.Ordinal))
        {
            return await TestSqlConnectionAsync(creationName, connectionString, timeoutSeconds, sw, ct).ConfigureAwait(false);
        }

        return new RunnerConnectionTestOutcome(
            Ok: false,
            Status: "unsupported",
            ElapsedMs: sw.ElapsedMilliseconds,
            Message: $"Connection manager type '{creationName}' is not supported by the local .NET cross-platform runner.",
            Code: "UNSUPPORTED_PROVIDER");
    }

    private static async Task<RunnerConnectionTestOutcome> TestSqlConnectionAsync(
        string creationName,
        string connectionString,
        int timeoutSeconds,
        Stopwatch sw,
        CancellationToken ct)
    {
        string effectiveConnString;
        string? note = null;
        if (creationName.Contains("OLEDB", StringComparison.OrdinalIgnoreCase)
            || SsisOleDbToSqlClientTranslator.TryExtractProvider(connectionString) is not null)
        {
            var translated = SsisOleDbToSqlClientTranslator.Translate(connectionString);
            if (!translated.IsSqlServerOleDb && !string.IsNullOrEmpty(translated.OriginalProvider))
            {
                return new RunnerConnectionTestOutcome(
                    Ok: false,
                    Status: "unsupported",
                    ElapsedMs: sw.ElapsedMilliseconds,
                    Message: $"OLE DB provider '{translated.OriginalProvider}' requires Windows native drivers.",
                    Code: "UNSUPPORTED_PROVIDER");
            }
            effectiveConnString = translated.ConnectionString;
            if (!string.IsNullOrEmpty(translated.OriginalProvider))
            {
                note = $"Translated {translated.OriginalProvider} -> Microsoft.Data.SqlClient.";
            }
        }
        else
        {
            effectiveConnString = connectionString;
        }

        var builder = new SqlConnectionStringBuilder(effectiveConnString)
        {
            ConnectTimeout = Math.Clamp(timeoutSeconds, MinTimeoutSeconds, MaxTimeoutSeconds),
            Pooling = false,
        };
        await using var conn = new SqlConnection(builder.ConnectionString);
        await conn.OpenAsync(ct).ConfigureAwait(false);
        return new RunnerConnectionTestOutcome(
            Ok: true,
            Status: "succeeded",
            ElapsedMs: sw.ElapsedMilliseconds,
            Message: $"Connected to SQL Server ({conn.ServerVersion}).",
            Details: note);
    }

    private static async Task<RunnerConnectionTestOutcome> TestOdbcConnectionAsync(
        string connectionString,
        int timeoutSeconds,
        Stopwatch sw,
        CancellationToken ct)
    {
        try
        {
            await using var conn = new OdbcConnection(connectionString)
            {
                ConnectionTimeout = Math.Clamp(timeoutSeconds, MinTimeoutSeconds, MaxTimeoutSeconds),
            };
            await conn.OpenAsync(ct).ConfigureAwait(false);
            return new RunnerConnectionTestOutcome(
                Ok: true,
                Status: "succeeded",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: "ODBC connection succeeded.");
        }
        catch (Exception ex) when (IsMissingOdbcNativeOrDriver(ex))
        {
            return new RunnerConnectionTestOutcome(
                Ok: false,
                Status: "unsupported",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: SsisEngineConnectionManager.CreateOdbcMissingDriverDiagnostic(
                    ex.Message,
                    OperatingSystem.IsWindows(),
                    OperatingSystem.IsMacOS()),
                Code: "ODBC_DRIVER_MISSING");
        }
    }

    private static bool IsMissingOdbcNativeOrDriver(Exception ex)
    {
        for (var cur = ex; cur is not null; cur = cur.InnerException)
        {
            if (cur is DllNotFoundException or EntryPointNotFoundException)
            {
                return true;
            }
            if (cur.Message.Contains("libodbc", StringComparison.OrdinalIgnoreCase)
                || cur.Message.Contains("IM002", StringComparison.OrdinalIgnoreCase)
                || cur.Message.Contains("Data source name not found", StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    private static RunnerConnectionTestOutcome TestFileConnection(string connectionString, string? workspaceRoot, Stopwatch sw)
    {
        var rawPath = connectionString.Trim().Trim('"');
        if (string.IsNullOrWhiteSpace(rawPath))
        {
            return new RunnerConnectionTestOutcome(
                Ok: false,
                Status: "failed",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: "File connection path is empty.",
                Code: "INVALID_PATH");
        }

        string resolved;
        if (!string.IsNullOrWhiteSpace(workspaceRoot))
        {
            if (!SsisPathGuard.TryResolveContainedPath(workspaceRoot, rawPath, out resolved, out _, allowRoot: true))
            {
                return new RunnerConnectionTestOutcome(
                    Ok: false,
                    Status: "failed",
                    ElapsedMs: sw.ElapsedMilliseconds,
                    Message: "File path escapes the authorized workspace root.",
                    Code: "PATH_OUTSIDE_ROOT");
            }
        }
        else
        {
            resolved = Path.GetFullPath(rawPath);
        }

        if (File.Exists(resolved) || Directory.Exists(resolved))
        {
            return new RunnerConnectionTestOutcome(
                Ok: true,
                Status: "succeeded",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: $"Verified path exists: {Path.GetFileName(resolved)}");
        }

        var parentDir = Path.GetDirectoryName(resolved);
        if (!string.IsNullOrEmpty(parentDir) && Directory.Exists(parentDir))
        {
            return new RunnerConnectionTestOutcome(
                Ok: true,
                Status: "succeeded",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: "Target file does not exist yet, but its parent directory is accessible.");
        }

        return new RunnerConnectionTestOutcome(
            Ok: false,
            Status: "failed",
            ElapsedMs: sw.ElapsedMilliseconds,
            Message: "Target file and parent directory were not found.",
            Code: "NOT_FOUND");
    }

    private static async Task<RunnerConnectionTestOutcome> TestHttpConnectionAsync(
        string connectionString,
        Stopwatch sw,
        CancellationToken ct,
        Func<string, Task<IPAddress[]>>? dnsResolver)
    {
        var rawUrl = ExtractConnectionValue(connectionString, "ServerURL") ?? connectionString.Trim();
        if (!Uri.TryCreate(rawUrl, UriKind.Absolute, out var uri)
            || (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps))
        {
            return new RunnerConnectionTestOutcome(
                Ok: false,
                Status: "failed",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: "HTTP connection requires an absolute http:// or https:// URL.",
                Code: "INVALID_URL");
        }

        var (validatedIp, blockReason) = await ResolveAndValidateHostAsync(uri.Host, dnsResolver).ConfigureAwait(false);
        if (validatedIp is null)
        {
            return new RunnerConnectionTestOutcome(
                Ok: false,
                Status: "failed",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: blockReason ?? "Target host is blocked by SSRF policy.",
                Code: "SSRF_BLOCKED");
        }

        var port = uri.Port;
        using var tcp = new TcpClient(validatedIp.AddressFamily);
        await tcp.ConnectAsync(validatedIp, port, ct).ConfigureAwait(false);

        Stream stream = tcp.GetStream();
        if (uri.Scheme == Uri.UriSchemeHttps)
        {
            var ssl = new SslStream(stream, leaveInnerStreamOpen: false);
            await ssl.AuthenticateAsClientAsync(new SslClientAuthenticationOptions { TargetHost = uri.Host }, ct).ConfigureAwait(false);
            stream = ssl;
        }

        using (stream)
        {
            var pathAndQuery = string.IsNullOrEmpty(uri.PathAndQuery) ? "/" : uri.PathAndQuery;
            var hostHeader = uri.IsDefaultPort ? uri.Host : $"{uri.Host}:{uri.Port}";
            var reqBytes = Encoding.ASCII.GetBytes($"HEAD {pathAndQuery} HTTP/1.1\r\nHost: {hostHeader}\r\nConnection: close\r\n\r\n");
            await stream.WriteAsync(reqBytes, ct).ConfigureAwait(false);
            await stream.FlushAsync(ct).ConfigureAwait(false);

            var buf = new byte[512];
            var n = await stream.ReadAsync(buf, ct).ConfigureAwait(false);
            var statusLine = n > 0 ? Encoding.ASCII.GetString(buf, 0, n).Split('\n')[0].Trim() : string.Empty;
            var ok = statusLine.StartsWith("HTTP/", StringComparison.OrdinalIgnoreCase);
            return new RunnerConnectionTestOutcome(
                Ok: ok,
                Status: ok ? "succeeded" : "failed",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: ok ? $"HTTP endpoint responded: {statusLine}" : "HTTP endpoint did not return a valid HTTP response.");
        }
    }

    private static async Task<RunnerConnectionTestOutcome> TestSmtpConnectionAsync(
        string connectionString,
        Stopwatch sw,
        CancellationToken ct,
        Func<string, Task<IPAddress[]>>? dnsResolver)
    {
        var server = ExtractConnectionValue(connectionString, "SmtpServer") ?? connectionString.Trim();
        var host = server;
        var port = 25;
        var colon = server.LastIndexOf(':');
        if (colon > 0 && int.TryParse(server[(colon + 1)..], out var parsedPort) && parsedPort is > 0 and <= 65535)
        {
            host = server[..colon];
            port = parsedPort;
        }

        if (string.IsNullOrWhiteSpace(host))
        {
            return new RunnerConnectionTestOutcome(
                Ok: false,
                Status: "failed",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: "SMTP server host is empty.",
                Code: "INVALID_HOST");
        }

        var (validatedIp, blockReason) = await ResolveAndValidateHostAsync(host, dnsResolver).ConfigureAwait(false);
        if (validatedIp is null)
        {
            return new RunnerConnectionTestOutcome(
                Ok: false,
                Status: "failed",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: blockReason ?? "SMTP target host is blocked by SSRF policy.",
                Code: "SSRF_BLOCKED");
        }

        using var tcp = new TcpClient(validatedIp.AddressFamily);
        await tcp.ConnectAsync(validatedIp, port, ct).ConfigureAwait(false);
        return new RunnerConnectionTestOutcome(
            Ok: true,
            Status: "succeeded",
            ElapsedMs: sw.ElapsedMilliseconds,
            Message: $"Connected to SMTP server {host}:{port}.");
    }

    internal static async Task<(IPAddress? Address, string? BlockReason)> ResolveAndValidateHostAsync(
        string host,
        Func<string, Task<IPAddress[]>>? dnsResolver)
    {
        IPAddress[] addresses;
        if (IPAddress.TryParse(host, out var literal))
        {
            addresses = [literal];
        }
        else
        {
            addresses = dnsResolver is not null
                ? await dnsResolver(host).ConfigureAwait(false)
                : await Dns.GetHostAddressesAsync(host).ConfigureAwait(false);
        }

        if (addresses.Length == 0)
            return (null, $"Host '{host}' could not be resolved.");

        foreach (var raw in addresses)
        {
            var effective = raw.IsIPv4MappedToIPv6 ? raw.MapToIPv4() : raw;
            if (IsBlockedMetadataOrLinkLocal(effective))
            {
                return (null, $"Host '{host}' resolved to a blocked link-local or cloud metadata address.");
            }
        }

        var chosen = addresses[0].IsIPv4MappedToIPv6 ? addresses[0].MapToIPv4() : addresses[0];
        return (chosen, null);
    }

    internal static bool IsBlockedMetadataOrLinkLocal(IPAddress ip)
    {
        var effective = ip.IsIPv4MappedToIPv6 ? ip.MapToIPv4() : ip;
        if (effective.AddressFamily == AddressFamily.InterNetwork)
        {
            var bytes = effective.GetAddressBytes();
            // Reject full IPv4 link-local / cloud metadata CIDR 169.254.0.0/16.
            return bytes[0] == 169 && bytes[1] == 254;
        }
        if (effective.AddressFamily == AddressFamily.InterNetworkV6)
        {
            if (effective.IsIPv6LinkLocal) return true;
            // Reject AWS IMDSv2 IPv6 endpoint fd00:ec2::254.
            var b = effective.GetAddressBytes();
            if (b[0] == 0xfd && b[1] == 0x00 && b[2] == 0x0e && b[3] == 0xc2
                && b[14] == 0x02 && b[15] == 0x54)
            {
                return true;
            }
        }
        return false;
    }

    private static string? ExtractConnectionValue(string connectionString, string key)
    {
        foreach (var part in connectionString.Split(';'))
        {
            var eq = part.IndexOf('=');
            if (eq <= 0) continue;
            if (part[..eq].Trim().Equals(key, StringComparison.OrdinalIgnoreCase))
            {
                return part[(eq + 1)..].Trim().Trim('"');
            }
        }
        return null;
    }

    private static string Clip(string text, int maxChars) =>
        text.Length <= maxChars ? text : text[..maxChars];
}
