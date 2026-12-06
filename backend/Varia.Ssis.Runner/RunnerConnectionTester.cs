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
            return TestFileConnection(connectionString, workspaceRoot, normalized is "MULTIFILE" or "MULTIFLATFILE", sw);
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

    private static readonly byte[] AwsIpv6MetadataBytes =
    [
        0xFD, 0x00, 0x0E, 0xC2, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0x54,
    ];

    internal static bool IsUnsafeFilePathSyntax(string rawPath)
    {
        if (string.IsNullOrWhiteSpace(rawPath)) return true;
        if (rawPath.IndexOf('\0') >= 0) return true;
        var trimmed = rawPath.Trim();

        // Reject NT device namespaces (\\?\, \\.\, \??\) and UNC shares (\\host\share, //host/share)
        // unconditionally to block SMB/NTLM outbound authentication and device probing.
        if (trimmed.StartsWith(@"\\", StringComparison.Ordinal)
            || trimmed.StartsWith("//", StringComparison.Ordinal)
            || trimmed.StartsWith(@"\??\", StringComparison.Ordinal)
            || trimmed.StartsWith("/??/", StringComparison.Ordinal))
        {
            return true;
        }
        var slashNormalized = trimmed.Replace('/', '\\');
        if (slashNormalized.StartsWith(@"\\", StringComparison.Ordinal)
            || slashNormalized.StartsWith(@"\??\", StringComparison.Ordinal))
        {
            return true;
        }

        // Reject NTFS Alternate Data Streams (any ':' other than a single Windows drive letter prefix like C:\).
        var firstColon = trimmed.IndexOf(':');
        if (firstColon >= 0)
        {
            var isDrivePrefix = firstColon == 1 && char.IsLetter(trimmed[0]);
            if (!isDrivePrefix) return true;
            if (trimmed.IndexOf(':', firstColon + 1) >= 0) return true;
        }

        return false;
    }

    private static RunnerConnectionTestOutcome TestFileConnection(
        string connectionString,
        string? workspaceRoot,
        bool isMultiFile,
        Stopwatch sw)
    {
        var entries = isMultiFile
            ? connectionString.Split('|', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            : [connectionString];
        if (entries.Length == 0)
        {
            return new RunnerConnectionTestOutcome(
                Ok: false,
                Status: "failed",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: "File connection path is empty.",
                Code: "INVALID_PATH");
        }

        string? lastVerified = null;
        var existingCount = 0;
        var parentOnlyCount = 0;

        foreach (var entry in entries)
        {
            var rawPath = entry.Trim().Trim('"');
            if (string.IsNullOrWhiteSpace(rawPath))
            {
                return new RunnerConnectionTestOutcome(
                    Ok: false,
                    Status: "failed",
                    ElapsedMs: sw.ElapsedMilliseconds,
                    Message: "File connection path is empty.",
                    Code: "INVALID_PATH");
            }

            if (IsUnsafeFilePathSyntax(rawPath))
            {
                return new RunnerConnectionTestOutcome(
                    Ok: false,
                    Status: "failed",
                    ElapsedMs: sw.ElapsedMilliseconds,
                    Message: "UNC shares, NT device paths, and NTFS Alternate Data Streams are blocked.",
                    Code: "UNSAFE_PATH");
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
                if (IsUnsafeFilePathSyntax(resolved))
                {
                    return new RunnerConnectionTestOutcome(
                        Ok: false,
                        Status: "failed",
                        ElapsedMs: sw.ElapsedMilliseconds,
                        Message: "UNC shares, NT device paths, and NTFS Alternate Data Streams are blocked.",
                        Code: "UNSAFE_PATH");
                }
            }

            if (File.Exists(resolved) || Directory.Exists(resolved))
            {
                existingCount++;
                lastVerified = Path.GetFileName(resolved);
                continue;
            }

            var parentDir = Path.GetDirectoryName(resolved);
            if (!string.IsNullOrEmpty(parentDir) && Directory.Exists(parentDir))
            {
                parentOnlyCount++;
                lastVerified = Path.GetFileName(resolved);
                continue;
            }

            return new RunnerConnectionTestOutcome(
                Ok: false,
                Status: "failed",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: "Target file and parent directory were not found.",
                Code: "NOT_FOUND");
        }

        if (isMultiFile && entries.Length > 1)
        {
            return new RunnerConnectionTestOutcome(
                Ok: true,
                Status: "succeeded",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: $"Verified {entries.Length} file targets ({existingCount} existing, {parentOnlyCount} writable parent directories).");
        }

        if (existingCount > 0)
        {
            return new RunnerConnectionTestOutcome(
                Ok: true,
                Status: "succeeded",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: $"Verified path exists: {lastVerified}");
        }

        return new RunnerConnectionTestOutcome(
            Ok: true,
            Status: "succeeded",
            ElapsedMs: sw.ElapsedMilliseconds,
            Message: "Target file does not exist yet, but its parent directory is accessible.");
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

        var pathAndQuery = string.IsNullOrEmpty(uri.PathAndQuery) ? "/" : uri.PathAndQuery;
        var hostHeader = uri.IsDefaultPort ? uri.Host : $"{uri.Host}:{uri.Port}";
        if (ContainsHeaderControlChars(pathAndQuery) || ContainsHeaderControlChars(hostHeader))
        {
            return new RunnerConnectionTestOutcome(
                Ok: false,
                Status: "failed",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: "HTTP URL contains forbidden control characters.",
                Code: "INVALID_URL");
        }

        var (validatedIp, blockReason) = await ResolveAndValidateHostAsync(uri.DnsSafeHost, ct, dnsResolver).ConfigureAwait(false);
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
            await ssl.AuthenticateAsClientAsync(new SslClientAuthenticationOptions { TargetHost = uri.DnsSafeHost }, ct).ConfigureAwait(false);
            stream = ssl;
        }

        using (stream)
        {
            var reqBytes = Encoding.ASCII.GetBytes($"HEAD {pathAndQuery} HTTP/1.1\r\nHost: {hostHeader}\r\nUser-Agent: Varia-Ssis-Runner\r\nConnection: close\r\n\r\n");
            await stream.WriteAsync(reqBytes, ct).ConfigureAwait(false);
            await stream.FlushAsync(ct).ConfigureAwait(false);

            var statusLine = await ReadBoundedAsciiLineAsync(stream, 1024, ct).ConfigureAwait(false);
            if (string.IsNullOrEmpty(statusLine) || !TryParseHttpStatusLine(statusLine!, out var code, out var reasonPhrase))
            {
                return new RunnerConnectionTestOutcome(
                    Ok: false,
                    Status: "failed",
                    ElapsedMs: sw.ElapsedMilliseconds,
                    Message: "HTTP endpoint returned an invalid status line.",
                    Code: "HTTP_ERROR");
            }

            var ok = (code >= 200 && code < 400) || code == 405;
            return new RunnerConnectionTestOutcome(
                Ok: ok,
                Status: ok ? "succeeded" : "failed",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: code == 405
                    ? $"HTTP endpoint reachable (HEAD returned {code})."
                    : $"HTTP endpoint responded with {code} {reasonPhrase}.",
                Details: $"{uri.Scheme}://{uri.Host}{(uri.IsDefaultPort ? string.Empty : ":" + uri.Port)}",
                Code: ok ? null : "HTTP_ERROR");
        }
    }

    internal static (string Host, int Port) ParseSmtpHostPort(string rawHost, int defaultPort = 25)
    {
        var trimmed = rawHost.Trim();
        if (trimmed.StartsWith('['))
        {
            var closeBracket = trimmed.IndexOf(']');
            if (closeBracket > 1)
            {
                var ipv6Host = trimmed[1..closeBracket];
                var remainder = trimmed[(closeBracket + 1)..];
                if (remainder.StartsWith(':')
                    && int.TryParse(remainder[1..], out var bracketPort)
                    && bracketPort is > 0 and <= 65535)
                {
                    return (ipv6Host, bracketPort);
                }
                return (ipv6Host, defaultPort);
            }
        }

        var firstColon = trimmed.IndexOf(':');
        var lastColon = trimmed.LastIndexOf(':');
        if (firstColon > 0 && firstColon == lastColon
            && int.TryParse(trimmed[(lastColon + 1)..], out var parsedPort)
            && parsedPort is > 0 and <= 65535)
        {
            return (trimmed[..lastColon], parsedPort);
        }

        // Bare IPv6 address (multiple colons, e.g. ::1 or fd00:ec2::254) or bare hostname.
        return (trimmed, defaultPort);
    }

    private static async Task<RunnerConnectionTestOutcome> TestSmtpConnectionAsync(
        string connectionString,
        Stopwatch sw,
        CancellationToken ct,
        Func<string, Task<IPAddress[]>>? dnsResolver)
    {
        var server = ExtractConnectionValue(connectionString, "SmtpServer") ?? connectionString.Trim();
        var (host, port) = ParseSmtpHostPort(server, 25);

        if (string.IsNullOrWhiteSpace(host))
        {
            return new RunnerConnectionTestOutcome(
                Ok: false,
                Status: "failed",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: "SMTP server host is empty.",
                Code: "INVALID_HOST");
        }

        var (validatedIp, blockReason) = await ResolveAndValidateHostAsync(host, ct, dnsResolver).ConfigureAwait(false);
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
        CancellationToken ct = default,
        Func<string, Task<IPAddress[]>>? dnsResolver = null)
    {
        var trimmed = host.Trim();
        if (trimmed.StartsWith('[') && trimmed.EndsWith(']') && trimmed.Length > 2)
        {
            trimmed = trimmed[1..^1];
        }

        // Unconditionally reject IPv6 zone/scope ID notation (e.g. fd00:ec2::254%1, fe80::1%eth0, ::1%1).
        if (trimmed.Contains('%'))
        {
            return (null, "IPv6 zone/scope identifiers are forbidden by SSRF policy.");
        }

        IPAddress[] addresses;
        if (IPAddress.TryParse(trimmed, out var literal))
        {
            addresses = [literal];
        }
        else
        {
            ct.ThrowIfCancellationRequested();
            addresses = dnsResolver is not null
                ? await dnsResolver(trimmed).ConfigureAwait(false)
                : await Dns.GetHostAddressesAsync(trimmed, ct).ConfigureAwait(false);
        }

        if (addresses.Length == 0)
            return (null, $"Host '{trimmed}' could not be resolved.");

        foreach (var raw in addresses)
        {
            if (IsBlockedMetadataOrLinkLocal(raw))
            {
                return (null, $"Host '{trimmed}' resolved to a blocked link-local, zone-scoped, or cloud metadata address.");
            }
        }

        var chosen = addresses[0].IsIPv4MappedToIPv6 ? addresses[0].MapToIPv4() : addresses[0];
        return (chosen, null);
    }

    internal static bool IsBlockedMetadataOrLinkLocal(IPAddress ip)
    {
        // Reject IPv6 addresses carrying a non-zero ScopeId (zone ID) BEFORE any comparisons.
        if (ip.AddressFamily == AddressFamily.InterNetworkV6 && ip.ScopeId != 0)
        {
            return true;
        }

        var effective = ip.IsIPv4MappedToIPv6 ? ip.MapToIPv4() : ip;
        if (effective.AddressFamily == AddressFamily.InterNetwork)
        {
            return IsBlockedIpv4Bytes(effective.GetAddressBytes());
        }
        if (effective.AddressFamily == AddressFamily.InterNetworkV6)
        {
            var b = effective.GetAddressBytes();
            // Full 16-byte AWS IMDSv2 IPv6 metadata check (fd00:ec2::254).
            if (b.AsSpan().SequenceEqual(AwsIpv6MetadataBytes))
            {
                return true;
            }
            // Link-local fe80::/10, multicast ff00::/8, or unspecified ::.
            if (effective.IsIPv6LinkLocal || (b[0] == 0xFE && (b[1] & 0xC0) == 0x80) || b[0] == 0xFF || AllZero(b, 0, 16))
            {
                return true;
            }
            // Unwrap embedded IPv4 in NAT64 (64:ff9b::/96 & 64:ff9b:1::/48), SIIT (::ffff:0:0:0/96),
            // IPv4-mapped (::ffff:0:0/96), and deprecated IPv4-compatible (::/96).
            if (TryExtractEmbeddedIpv4(b, out var embeddedIpv4) && IsBlockedIpv4Bytes(embeddedIpv4))
            {
                return true;
            }
        }
        return false;
    }

    private static bool IsBlockedIpv4Bytes(byte[] bytes)
    {
        if (bytes.Length != 4) return true;
        var b0 = bytes[0];
        var b1 = bytes[1];
        // Unconditionally block 169.254.0.0/16 (link-local / cloud metadata), 0.0.0.0/8 (unspecified),
        // and 224.0.0.0/4+ (multicast/reserved/broadcast).
        return (b0 == 169 && b1 == 254) || b0 == 0 || b0 >= 224;
    }

    private static bool TryExtractEmbeddedIpv4(byte[] ipv6Bytes, out byte[] ipv4Bytes)
    {
        ipv4Bytes = [];
        if (ipv6Bytes.Length != 16) return false;

        // Well-known NAT64 prefix 64:ff9b::/96 (00 64 ff 9b 00..00)
        var isNat64WellKnown = ipv6Bytes[0] == 0x00 && ipv6Bytes[1] == 0x64
            && ipv6Bytes[2] == 0xFF && ipv6Bytes[3] == 0x9B
            && AllZero(ipv6Bytes, 4, 8);

        // Local-use NAT64 prefix 64:ff9b:1::/48 (RFC 8215: 00 64 ff 9b 00 01 ... [last 4 bytes])
        var isNat64Local = ipv6Bytes[0] == 0x00 && ipv6Bytes[1] == 0x64
            && ipv6Bytes[2] == 0xFF && ipv6Bytes[3] == 0x9B
            && ipv6Bytes[4] == 0x00 && ipv6Bytes[5] == 0x01;

        // SIIT IPv4-translated ::ffff:0:0:0/96 (00..00 ff ff 00 00)
        var isSiit = AllZero(ipv6Bytes, 0, 8)
            && ipv6Bytes[8] == 0xFF && ipv6Bytes[9] == 0xFF
            && ipv6Bytes[10] == 0x00 && ipv6Bytes[11] == 0x00;

        // IPv4-mapped ::ffff:0:0/96
        var isMapped = AllZero(ipv6Bytes, 0, 10)
            && ipv6Bytes[10] == 0xFF && ipv6Bytes[11] == 0xFF;

        // Deprecated IPv4-compatible ::/96 (excluding :: and ::1)
        var isCompat = AllZero(ipv6Bytes, 0, 12)
            && !(ipv6Bytes[12] == 0 && ipv6Bytes[13] == 0 && ipv6Bytes[14] == 0 && (ipv6Bytes[15] == 0 || ipv6Bytes[15] == 1));

        if (!isNat64WellKnown && !isNat64Local && !isSiit && !isMapped && !isCompat)
            return false;

        ipv4Bytes = [ipv6Bytes[12], ipv6Bytes[13], ipv6Bytes[14], ipv6Bytes[15]];
        return true;
    }

    private static bool AllZero(byte[] buf, int offset, int count)
    {
        for (var i = 0; i < count; i++)
        {
            if (buf[offset + i] != 0) return false;
        }
        return true;
    }

    private static bool ContainsHeaderControlChars(string value)
    {
        for (var i = 0; i < value.Length; i++)
        {
            var c = value[i];
            if (c == '\r' || c == '\n' || c == '\0' || char.IsControl(c))
                return true;
        }
        return false;
    }

    private static async Task<string?> ReadBoundedAsciiLineAsync(Stream stream, int maxBytes, CancellationToken ct)
    {
        var buf = new byte[1];
        var sb = new StringBuilder(64);
        for (var i = 0; i < maxBytes; i++)
        {
            var n = await stream.ReadAsync(buf, ct).ConfigureAwait(false);
            if (n == 0) break;
            var ch = (char)buf[0];
            if (ch == '\n') break;
            if (ch != '\r') sb.Append(ch);
        }
        return sb.Length > 0 ? sb.ToString() : null;
    }

    private static bool TryParseHttpStatusLine(string line, out int statusCode, out string reason)
    {
        statusCode = 0;
        reason = string.Empty;
        if (!line.StartsWith("HTTP/", StringComparison.OrdinalIgnoreCase)) return false;
        var firstSpace = line.IndexOf(' ');
        if (firstSpace < 0 || firstSpace + 4 > line.Length) return false;
        if (!int.TryParse(line.AsSpan(firstSpace + 1, 3), out statusCode) || statusCode < 100 || statusCode > 599) return false;
        reason = line.Length > firstSpace + 5 ? line[(firstSpace + 5)..].Trim() : string.Empty;
        return true;
    }

    private static string? ExtractConnectionValue(string connectionString, string key)
    {
        foreach (var part in RunnerSecretScrubber.SplitConnectionSegments(connectionString))
        {
            var eq = part.IndexOf('=');
            if (eq <= 0) continue;
            if (part[..eq].Trim().Equals(key, StringComparison.OrdinalIgnoreCase))
            {
                return RunnerSecretScrubber.UnquoteConnectionValue(part[(eq + 1)..]);
            }
        }
        return null;
    }

    private static string Clip(string text, int maxChars) =>
        text.Length <= maxChars ? text : text[..maxChars];
}
