using System;
using System.Collections.Generic;
using System.Data.OleDb;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;

namespace Varia.SsisHost.Handlers;

internal sealed class HostConnectionTestRequest
{
    public HostConnectionTestRequest(
        string creationName,
        string connectionString,
        int timeoutSeconds,
        string? targetBand,
        string? workspaceRoot)
    {
        CreationName = creationName;
        ConnectionString = connectionString;
        TimeoutSeconds = timeoutSeconds;
        TargetBand = targetBand;
        WorkspaceRoot = workspaceRoot;
    }

    public string CreationName { get; }
    public string ConnectionString { get; }
    public int TimeoutSeconds { get; }
    public string? TargetBand { get; }
    public string? WorkspaceRoot { get; }
}

internal sealed class HostConnectionTestOutcome
{
    public HostConnectionTestOutcome(
        bool Ok,
        string Status,
        long ElapsedMs,
        string Message,
        string? Details = null,
        string? Code = null)
    {
        this.Ok = Ok;
        this.Status = Status;
        this.ElapsedMs = ElapsedMs;
        this.Message = Message;
        this.Details = Details;
        this.Code = Code;
    }

    public bool Ok { get; }
    public string Status { get; }
    public long ElapsedMs { get; }
    public string Message { get; }
    public string? Details { get; }
    public string? Code { get; }
}

/// <summary>
/// Windows native host handler for testing non-SQL SSIS connection managers (OLE DB, Flat File, Excel,
/// File, HTTP, SMTP, and custom ManagedDTS providers). Request frames are marked sensitive and zeroed
/// immediately after decoding; all diagnostic strings are strictly scrubbed of credentials.
/// </summary>
internal sealed class ConnectionTestHandler : ISsisHostHandler
{
    public const string MethodName = "ssisHost.connection.test";
    public const int MaxCreationNameChars = 512;
    public const int MaxConnectionStringChars = 8192;
    public const int MaxPathChars = 4096;
    public const int MaxDiagnosticChars = 2048;
    public const int MinTimeoutSeconds = 1;
    public const int MaxTimeoutSeconds = 60;
    public const int DefaultTimeoutSeconds = 15;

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
        "User Secret"
    };

    private static readonly Regex InlineSecretPattern = new(
        @"(?i)\b(password|pwd|user\s*password|proxy\s*password|access\s*token|sharedaccesskey|accountkey|client\s*secret|user\s*secret)\s*=\s*(?:""(?:[^""]|"""")*""|'(?:[^']|'')*'|[^;\r\n]*)",
        RegexOptions.Compiled);

    private readonly RuntimeAssemblyLoader? runtimeLoader;
    private readonly Func<HostConnectionTestRequest, CancellationToken, Task<HostConnectionTestOutcome>> executor;
    private readonly RemoteHostPolicyOptions? remotePolicy;
    private readonly Func<string, Task<IPAddress[]>>? dnsResolver;

    public ConnectionTestHandler(
        RuntimeAssemblyLoader? runtimeLoader = null,
        Func<HostConnectionTestRequest, CancellationToken, Task<HostConnectionTestOutcome>>? executor = null,
        RemoteHostPolicyOptions? remotePolicy = null,
        Func<string, Task<IPAddress[]>>? dnsResolver = null)
    {
        this.runtimeLoader = runtimeLoader;
        this.executor = executor ?? ExecuteDefaultAsync;
        this.remotePolicy = remotePolicy;
        this.dnsResolver = dnsResolver;
    }

    private RemoteHostPolicyOptions EffectivePolicy => remotePolicy ?? RemoteHostPolicyOptions.FromEnvironment();

    public string Method => MethodName;
    public bool IsSensitiveRequest => true;
    public bool IsSensitiveResponse => false;

    public async Task<object> HandleAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context)
    {
        ParamValidation.EnsureOnlyKeys(parameters, "creationName", "connectionString", "timeoutSeconds", "targetBand", "workspaceRoot");
        context.Token.ThrowIfCancellationRequested();

        var creationName = ParamValidation.RequireString(parameters, "creationName", 1, MaxCreationNameChars).Trim();
        var connectionString = ParamValidation.RequireString(parameters, "connectionString", 0, MaxConnectionStringChars);
        var timeoutSeconds = parameters.ContainsKey("timeoutSeconds") && parameters["timeoutSeconds"] is not null
            ? (int)ParamValidation.RequireInt64(parameters, "timeoutSeconds", MinTimeoutSeconds, MaxTimeoutSeconds)
            : DefaultTimeoutSeconds;
        var targetBand = ParamValidation.OptionalString(parameters, "targetBand", 3, 16);
        if (targetBand is not null && targetBand != "15.0" && targetBand != "16.0" && targetBand != "17.0")
            throw new RequestException("INVALID_PARAMS", "Parameter 'targetBand' must be 15.0, 16.0, or 17.0.");
        var workspaceRoot = ParamValidation.OptionalString(parameters, "workspaceRoot", 1, MaxPathChars);

        var secrets = ExtractSecretValues(connectionString);
        var sw = Stopwatch.StartNew();
        HostConnectionTestOutcome outcome;
        try
        {
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(context.Token);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(timeoutSeconds));
            outcome = await executor(
                new HostConnectionTestRequest(creationName, connectionString, timeoutSeconds, targetBand, workspaceRoot),
                timeoutCts.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (context.Token.IsCancellationRequested)
        {
            throw;
        }
        catch (OperationCanceledException)
        {
            outcome = new HostConnectionTestOutcome(
                Ok: false,
                Status: "failed",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: $"Connection test timed out after {timeoutSeconds}s.",
                Code: "TIMEOUT");
        }
        catch (Exception ex)
        {
            outcome = new HostConnectionTestOutcome(
                Ok: false,
                Status: "failed",
                ElapsedMs: sw.ElapsedMilliseconds,
                Message: "Connection test failed.",
                Details: ex.Message,
                Code: "CONNECTION_FAILED");
        }

        var elapsed = outcome.ElapsedMs > 0 ? outcome.ElapsedMs : sw.ElapsedMilliseconds;
        var scrubbedMessage = ScrubDiagnostics(outcome.Message, secrets);
        var scrubbedDetails = outcome.Details is not null ? ScrubDiagnostics(outcome.Details, secrets) : null;

        var result = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["ok"] = outcome.Ok,
            ["status"] = outcome.Status,
            ["elapsedMs"] = elapsed,
            ["message"] = scrubbedMessage
        };
        if (!string.IsNullOrEmpty(scrubbedDetails)) result["details"] = scrubbedDetails;
        if (!string.IsNullOrEmpty(outcome.Code)) result["code"] = outcome.Code;
        return result;
    }

    internal static string ScrubDiagnostics(string input, IReadOnlyList<string> secrets)
    {
        if (string.IsNullOrEmpty(input)) return string.Empty;
        var scrubbed = InlineSecretPattern.Replace(input, "$1=[REDACTED]");
        for (var i = 0; i < secrets.Count; i++)
        {
            var secret = secrets[i];
            if (secret.Length >= 3)
            {
                scrubbed = ReplaceCaseInsensitive(scrubbed, secret, "[REDACTED]");
            }
            else if (secret.Length > 0)
            {
                var escaped = Regex.Escape(secret);
                scrubbed = Regex.Replace(
                    scrubbed,
                    $@"(?i)(?<=^|[\s='""(:;,]){escaped}(?=$|[\s'""\);,:])",
                    "[REDACTED]");
            }
        }
        if (scrubbed.Length > MaxDiagnosticChars)
            scrubbed = scrubbed.Substring(0, MaxDiagnosticChars - 3) + "...";
        return scrubbed;
    }

    internal static List<string> ExtractSecretValues(string connectionString)
    {
        var values = new List<string>();
        if (string.IsNullOrEmpty(connectionString)) return values;
        foreach (var seg in SplitSegments(connectionString))
        {
            var trimmed = seg.Trim();
            var eq = trimmed.IndexOf('=');
            if (eq <= 0) continue;
            var key = trimmed.Substring(0, eq).Trim();
            if (!SensitiveKeys.Contains(key)) continue;
            var rawVal = Unquote(trimmed.Substring(eq + 1));
            if (!string.IsNullOrEmpty(rawVal)) values.Add(rawVal);
        }
        return values;
    }

    private async Task<HostConnectionTestOutcome> ExecuteDefaultAsync(HostConnectionTestRequest request, CancellationToken token)
    {
        var sw = Stopwatch.StartNew();
        var upper = request.CreationName.ToUpperInvariant();

        if (upper == "FLATFILE" || upper.StartsWith("FLATFILE:", StringComparison.Ordinal)
            || upper == "FILE" || upper == "MULTIFILE"
            || upper.StartsWith("FILE:", StringComparison.Ordinal)
            || upper.StartsWith("MULTIFILE:", StringComparison.Ordinal))
        {
            return TestFileConnection(request, sw, EffectivePolicy);
        }

        if (upper == "HTTP" || upper.StartsWith("HTTP:", StringComparison.Ordinal))
        {
            return await TestHttpConnectionAsync(request, sw, EffectivePolicy, dnsResolver, token).ConfigureAwait(false);
        }

        if (upper == "SMTP" || upper.StartsWith("SMTP:", StringComparison.Ordinal))
        {
            return await TestSmtpConnectionAsync(request, sw, EffectivePolicy, dnsResolver, token).ConfigureAwait(false);
        }

        if (upper == "OLEDB" || upper.StartsWith("OLEDB:", StringComparison.Ordinal)
            || upper == "EXCEL" || upper.StartsWith("EXCEL:", StringComparison.Ordinal))
        {
            return await TestOleDbConnectionAsync(request, sw, EffectivePolicy, dnsResolver, token).ConfigureAwait(false);
        }

        return await TestCustomManagedDtsConnectionAsync(request, sw, EffectivePolicy, dnsResolver, token).ConfigureAwait(false);
    }

    private static HostConnectionTestOutcome TestFileConnection(HostConnectionTestRequest request, Stopwatch sw, RemoteHostPolicyOptions policy)
    {
        var rawInput = request.ConnectionString.Trim();
        if (rawInput.Length == 0)
            return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, "File path is empty.", Code: "INVALID_CONNECTION");

        var upper = request.CreationName.ToUpperInvariant();
        var isMultiFile = upper == "MULTIFILE" || upper.StartsWith("MULTIFILE:", StringComparison.Ordinal);
        var rawPaths = isMultiFile
            ? rawInput.Split(new[] { '|' }, StringSplitOptions.RemoveEmptyEntries)
            : new[] { rawInput };

        if (rawPaths.Length == 0)
            return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, "File path is empty.", Code: "INVALID_CONNECTION");

        HostConnectionTestOutcome? lastSuccess = null;
        for (var i = 0; i < rawPaths.Length; i++)
        {
            var singleOutcome = TestSingleFilePath(rawPaths[i].Trim(), request.WorkspaceRoot, sw, policy);
            if (!singleOutcome.Ok)
                return singleOutcome;
            lastSuccess = singleOutcome;
        }

        return lastSuccess ?? new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, "File path is empty.", Code: "INVALID_CONNECTION");
    }

    private static HostConnectionTestOutcome TestSingleFilePath(
        string rawPath,
        string? workspaceRoot,
        Stopwatch sw,
        RemoteHostPolicyOptions policy)
    {
        if (rawPath.Length == 0)
            return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, "File path is empty.", Code: "INVALID_CONNECTION");

        if (rawPath.StartsWith(@"\\?\", StringComparison.Ordinal)
            || rawPath.StartsWith(@"\\.\", StringComparison.Ordinal)
            || rawPath.StartsWith(@"\??\", StringComparison.Ordinal)
            || rawPath.StartsWith("/??/", StringComparison.Ordinal)
            || rawPath.StartsWith("//?/", StringComparison.Ordinal)
            || rawPath.StartsWith("//./", StringComparison.Ordinal)
            || rawPath.StartsWith(@"\/", StringComparison.Ordinal)
            || rawPath.StartsWith(@"/\", StringComparison.Ordinal))
            return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, "Windows NT device paths are not permitted.", Code: "PATH_VIOLATION");

        if (policy.RemoteHostPolicyActive && RemoteHostPolicyGuard.HasForbiddenDevicePathOrAds(rawPath))
            return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, "NT device paths, alternate data streams, or control characters are forbidden.", Code: "POLICY_PATH_DENIED");

        if (policy.RemoteHostPolicyActive)
        {
            // H2: Pre-GetFileAttributesW UNC guard on rawPath BEFORE Path.GetFullPath/CanonicalizeRealPath!
            if (RemoteHostPolicyGuard.IsUncPath(rawPath) && !policy.AllowPrivateTargets)
            {
                return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, "UNC network paths are blocked unless allowPrivateTargetHosts=true.", Code: "SSRF_BLOCKED");
            }
        }

        string resolvedPath;
        try
        {
            resolvedPath = Path.IsPathRooted(rawPath)
                ? Path.GetFullPath(rawPath)
                : (!string.IsNullOrEmpty(workspaceRoot)
                    ? Path.GetFullPath(Path.Combine(workspaceRoot, rawPath))
                    : Path.GetFullPath(rawPath));
        }
        catch (Exception ex)
        {
            return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, "File path is invalid.", ex.Message, "INVALID_CONNECTION");
        }

        if (policy.RemoteHostPolicyActive)
        {
            if (!RemoteHostPolicyGuard.TryValidatePolicyFilePath(resolvedPath, policy, out var canonicalPath, out var errCode, out var errMsg))
            {
                return new HostConnectionTestOutcome(
                    false,
                    "failed",
                    sw.ElapsedMilliseconds,
                    errMsg ?? "Target path is denied by remote host policy.",
                    Code: errCode ?? "POLICY_PATH_DENIED");
            }
            resolvedPath = canonicalPath;
        }

        if (File.Exists(resolvedPath))
        {
            try
            {
                using var stream = File.OpenRead(resolvedPath);
                var info = new FileInfo(resolvedPath);
                return new HostConnectionTestOutcome(
                    true,
                    "succeeded",
                    sw.ElapsedMilliseconds,
                    $"File is accessible ({info.Length:N0} bytes).",
                    Path.GetFileName(resolvedPath));
            }
            catch (Exception ex)
            {
                return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, "File exists but could not be opened for reading.", ex.Message, "PERMISSION_DENIED");
            }
        }

        if (Directory.Exists(resolvedPath))
        {
            return new HostConnectionTestOutcome(true, "succeeded", sw.ElapsedMilliseconds, "Directory is accessible.", Path.GetFileName(resolvedPath));
        }

        return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, "Target file or directory does not exist.", Path.GetFileName(resolvedPath), "FILE_NOT_FOUND");
    }

    private static async Task<HostConnectionTestOutcome> TestHttpConnectionAsync(
        HostConnectionTestRequest request,
        Stopwatch sw,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver,
        CancellationToken token)
    {
        var urlText = ExtractKey(request.ConnectionString, "ServerURL") ?? request.ConnectionString.Trim();
        if (!Uri.TryCreate(urlText, UriKind.Absolute, out var uri)
            || (!string.Equals(uri.Scheme, "http", StringComparison.OrdinalIgnoreCase)
                && !string.Equals(uri.Scheme, "https", StringComparison.OrdinalIgnoreCase)))
        {
            return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, "HTTP connection manager requires a valid http:// or https:// URL.", Code: "INVALID_CONNECTION");
        }

        if (policy.RemoteHostPolicyActive)
        {
            var primaryResolution = await RemoteHostPolicyGuard.ResolveAndValidateTargetAsync(uri.DnsSafeHost, policy, dnsResolver, token).ConfigureAwait(false);
            if (!primaryResolution.Allowed || primaryResolution.ResolvedAddress is null)
            {
                return new HostConnectionTestOutcome(
                    false,
                    "failed",
                    sw.ElapsedMilliseconds,
                    primaryResolution.ErrorMessage ?? "HTTP target blocked by remote host SSRF policy.",
                    Code: primaryResolution.ErrorCode ?? "SSRF_BLOCKED");
            }

            var policyViolation = await ValidateHttpOrSmtpConnectionPolicyAsync(
                request,
                sw,
                policy,
                dnsResolver,
                token,
                "HTTP",
                alreadyValidatedUrl: urlText,
                alreadyValidatedHost: null).ConfigureAwait(false);
            if (policyViolation is not null)
                return policyViolation;

            return await TestHttpDirectValidatedIpAsync(uri, primaryResolution.ResolvedAddress, sw, token).ConfigureAwait(false);
        }

        var req = (HttpWebRequest)WebRequest.Create(uri);
        req.Method = "HEAD";
        req.AllowAutoRedirect = false;
        req.Timeout = request.TimeoutSeconds * 1000;
        req.ReadWriteTimeout = request.TimeoutSeconds * 1000;

        using var reg = token.Register(() => { try { req.Abort(); } catch { } });
        try
        {
            using var resp = (HttpWebResponse)await req.GetResponseAsync().ConfigureAwait(false);
            var code = (int)resp.StatusCode;
            return new HostConnectionTestOutcome(
                code >= 200 && code < 400,
                code >= 200 && code < 400 ? "succeeded" : "failed",
                sw.ElapsedMilliseconds,
                $"HTTP endpoint responded with {code} {resp.StatusDescription}.",
                $"{uri.Scheme}://{uri.Host}{(uri.IsDefaultPort ? string.Empty : ":" + uri.Port)}");
        }
        catch (WebException ex) when (ex.Response is HttpWebResponse errResp)
        {
            using (errResp)
            {
                var code = (int)errResp.StatusCode;
                // 405 Method Not Allowed on HEAD still proves the endpoint is reachable.
                var reachable = code == 405;
                return new HostConnectionTestOutcome(
                    reachable,
                    reachable ? "succeeded" : "failed",
                    sw.ElapsedMilliseconds,
                    reachable ? $"HTTP endpoint reachable (HEAD returned {code})." : $"HTTP endpoint returned {code} {errResp.StatusDescription}.",
                    $"{uri.Scheme}://{uri.Host}",
                    reachable ? null : "HTTP_ERROR");
            }
        }
    }

    /// <summary>
    /// TOCTOU-free HTTP/HTTPS HEAD probe under remote-host policy: connects directly to the
    /// single pre-validated IPAddress via TcpClient (+ SslStream SNI/hostname verification for HTTPS).
    /// </summary>
    private static async Task<HostConnectionTestOutcome> TestHttpDirectValidatedIpAsync(
        Uri uri,
        IPAddress validatedIp,
        Stopwatch sw,
        CancellationToken token)
    {
        var pathAndQuery = string.IsNullOrEmpty(uri.PathAndQuery) ? "/" : uri.PathAndQuery;
        var hostHeader = uri.IsDefaultPort ? uri.Host : $"{uri.Host}:{uri.Port}";
        if (ContainsHeaderControlChars(pathAndQuery) || ContainsHeaderControlChars(hostHeader))
        {
            return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, "HTTP URL contains forbidden control characters.", Code: "INVALID_CONNECTION");
        }

        using var tcp = new TcpClient(validatedIp.AddressFamily);
        using var reg = token.Register(() => { try { tcp.Dispose(); } catch { } });
        await tcp.ConnectAsync(validatedIp, uri.Port).ConfigureAwait(false);

        Stream transport = tcp.GetStream();
        SslStream? ssl = null;
        try
        {
            if (string.Equals(uri.Scheme, "https", StringComparison.OrdinalIgnoreCase))
            {
                ssl = new SslStream(transport, leaveInnerStreamOpen: false);
                await ssl.AuthenticateAsClientAsync(uri.DnsSafeHost).ConfigureAwait(false);
                transport = ssl;
            }

            var reqText = $"HEAD {pathAndQuery} HTTP/1.1\r\nHost: {hostHeader}\r\nUser-Agent: Varia-SsisHost\r\nConnection: close\r\n\r\n";
            var reqBytes = Encoding.ASCII.GetBytes(reqText);
            await transport.WriteAsync(reqBytes, 0, reqBytes.Length, token).ConfigureAwait(false);
            await transport.FlushAsync(token).ConfigureAwait(false);

            var statusLine = await ReadBoundedAsciiLineAsync(transport, 1024, token).ConfigureAwait(false);
            if (string.IsNullOrEmpty(statusLine) || !TryParseHttpStatusLine(statusLine!, out var code, out var reasonPhrase))
            {
                return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, "HTTP endpoint returned an invalid status line.", Code: "HTTP_ERROR");
            }

            var ok = (code >= 200 && code < 400) || code == 405;
            return new HostConnectionTestOutcome(
                ok,
                ok ? "succeeded" : "failed",
                sw.ElapsedMilliseconds,
                code == 405
                    ? $"HTTP endpoint reachable (HEAD returned {code})."
                    : $"HTTP endpoint responded with {code} {reasonPhrase}.",
                $"{uri.Scheme}://{uri.Host}{(uri.IsDefaultPort ? string.Empty : ":" + uri.Port)}",
                ok ? null : "HTTP_ERROR");
        }
        finally
        {
            ssl?.Dispose();
        }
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

    private static async Task<string?> ReadBoundedAsciiLineAsync(Stream stream, int maxBytes, CancellationToken token)
    {
        var buf = new byte[1];
        var sb = new StringBuilder(64);
        for (var i = 0; i < maxBytes; i++)
        {
            var n = await stream.ReadAsync(buf, 0, 1, token).ConfigureAwait(false);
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
        var codeText = line.Substring(firstSpace + 1, 3);
        if (!int.TryParse(codeText, out statusCode) || statusCode < 100 || statusCode > 599) return false;
        reason = line.Length > firstSpace + 5 ? line.Substring(firstSpace + 5).Trim() : string.Empty;
        return true;
    }

    internal static (string Host, int Port) ParseSmtpHostPort(string rawHost, int defaultPort)
    {
        var trimmed = rawHost.Trim();
        if (trimmed.StartsWith("[", StringComparison.Ordinal))
        {
            var closeBracket = trimmed.IndexOf(']');
            if (closeBracket > 1)
            {
                var ipv6Host = trimmed.Substring(1, closeBracket - 1);
                var remainder = trimmed.Substring(closeBracket + 1);
                if (remainder.StartsWith(":", StringComparison.Ordinal)
                    && int.TryParse(remainder.Substring(1), out var bracketPort)
                    && bracketPort > 0 && bracketPort <= 65535)
                {
                    return (ipv6Host, bracketPort);
                }
                return (ipv6Host, defaultPort);
            }
        }

        var firstColon = trimmed.IndexOf(':');
        var lastColon = trimmed.LastIndexOf(':');
        if (firstColon > 0 && firstColon == lastColon
            && int.TryParse(trimmed.Substring(lastColon + 1), out var parsedPort)
            && parsedPort > 0 && parsedPort <= 65535)
        {
            return (trimmed.Substring(0, lastColon), parsedPort);
        }

        // Bare IPv6 address (multiple colons, e.g. ::1 or 2001:db8::1) or bare hostname.
        return (trimmed, defaultPort);
    }

    private static async Task<HostConnectionTestOutcome> TestSmtpConnectionAsync(
        HostConnectionTestRequest request,
        Stopwatch sw,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver,
        CancellationToken token)
    {
        var rawHost = ExtractKey(request.ConnectionString, "SmtpServer") ?? request.ConnectionString.Trim();
        if (string.IsNullOrWhiteSpace(rawHost))
            return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, "SMTP server host is required.", Code: "INVALID_CONNECTION");

        var defaultPort = string.Equals(ExtractKey(request.ConnectionString, "EnableSsl"), "True", StringComparison.OrdinalIgnoreCase) ? 587 : 25;
        var parsed = ParseSmtpHostPort(rawHost, defaultPort);
        var host = parsed.Host;
        var port = parsed.Port;

        if (policy.RemoteHostPolicyActive)
        {
            var resolution = await RemoteHostPolicyGuard.ResolveAndValidateTargetAsync(host, policy, dnsResolver, token).ConfigureAwait(false);
            if (!resolution.Allowed || resolution.ResolvedAddress is null)
            {
                return new HostConnectionTestOutcome(
                    false,
                    "failed",
                    sw.ElapsedMilliseconds,
                    resolution.ErrorMessage ?? "SMTP target blocked by remote host SSRF policy.",
                    Code: resolution.ErrorCode ?? "SSRF_BLOCKED");
            }

            var policyViolation = await ValidateHttpOrSmtpConnectionPolicyAsync(
                request,
                sw,
                policy,
                dnsResolver,
                token,
                "SMTP",
                alreadyValidatedUrl: null,
                alreadyValidatedHost: rawHost).ConfigureAwait(false);
            if (policyViolation is not null)
                return policyViolation;

            var validatedIp = resolution.ResolvedAddress;
            using var validatedClient = new TcpClient(validatedIp.AddressFamily);
            using var validatedReg = token.Register(() => { try { validatedClient.Dispose(); } catch { } });
            await validatedClient.ConnectAsync(validatedIp, port).ConfigureAwait(false);
            return new HostConnectionTestOutcome(
                true,
                "succeeded",
                sw.ElapsedMilliseconds,
                $"SMTP server {host}:{port} accepted TCP connection.",
                $"{host}:{port}");
        }

        using var client = new TcpClient();
        using var reg = token.Register(() => { try { client.Dispose(); } catch { } });
        await client.ConnectAsync(host, port).ConfigureAwait(false);
        return new HostConnectionTestOutcome(
            true,
            "succeeded",
            sw.ElapsedMilliseconds,
            $"SMTP server {host}:{port} accepted TCP connection.",
            $"{host}:{port}");
    }

    private static async Task<HostConnectionTestOutcome> TestOleDbConnectionAsync(
        HostConnectionTestRequest request,
        Stopwatch sw,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver,
        CancellationToken token)
    {
        if (string.IsNullOrWhiteSpace(request.ConnectionString))
            return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, "Connection string is empty.", Code: "INVALID_CONNECTION");

        if (policy.RemoteHostPolicyActive)
        {
            var policyCheck = await ValidateOleDbOrExcelPolicyAsync(request, sw, policy, dnsResolver, token).ConfigureAwait(false);
            if (policyCheck is not null)
                return policyCheck;
        }

        using var conn = new OleDbConnection(request.ConnectionString);
        await conn.OpenAsync(token).ConfigureAwait(false);
        var provider = conn.Provider;
        var version = conn.ServerVersion;
        conn.Close();
        var details = !string.IsNullOrEmpty(version) ? $"{provider} (v{version})" : provider;
        return new HostConnectionTestOutcome(
            true,
            "succeeded",
            sw.ElapsedMilliseconds,
            "OLE DB connection succeeded.",
            details);
    }

    private static async Task<HostConnectionTestOutcome?> ValidateOleDbOrExcelPolicyAsync(
        HostConnectionTestRequest request,
        Stopwatch sw,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver,
        CancellationToken token)
    {
        var isFileOnlyProvider = RemoteHostPolicyGuard.IsFileOnlyOleDbProvider(request.CreationName, request.ConnectionString);

        // Always enforce embedded file-path keys (DBQ, File Name, FileName, AttachDbFilename, Initial File Name, FILEDSN, SAVEFILE)
        // and any URL keys (ServerURL, URL, ProxyURL, ServiceUrl, etc.) on every OLE DB / Excel connection string.
        var fileKeys = isFileOnlyProvider
            ? RemoteHostPolicyGuard.FileBackedConnectionFilePathKeys
            : RemoteHostPolicyGuard.EmbeddedConnectionFilePathKeys;
        var fileViolation = ValidateConnectionFilePaths(
            request.ConnectionString,
            fileKeys,
            sw,
            policy,
            "OLE DB/Excel",
            out var validatedFileCount);
        if (fileViolation is not null)
            return fileViolation;

        var (urlViolation, _) = await ValidateConnectionUrlValuesAsync(
            request.ConnectionString,
            sw,
            policy,
            dnsResolver,
            token,
            "OLE DB/Excel").ConfigureAwait(false);
        if (urlViolation is not null)
            return urlViolation;

        if (isFileOnlyProvider)
        {
            if (validatedFileCount == 0)
            {
                return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, "File-backed OLE DB/Excel connection requires a Data Source path.", Code: "POLICY_PATH_DENIED");
            }

            // Also validate any mixed secondary host attributes (e.g., Server, Failover Partner, ProxyServer).
            var secondaryHosts = RemoteHostPolicyGuard.ExtractAllConnectionStringValues(
                request.ConnectionString,
                RemoteHostPolicyGuard.FileBackedSecondaryHostKeys);
            if (secondaryHosts.Count > 0)
            {
                var secondaryViolation = await ValidateConnectionHostValuesAsync(
                    secondaryHosts,
                    sw,
                    policy,
                    dnsResolver,
                    token,
                    "OLE DB/Excel").ConfigureAwait(false);
                if (secondaryViolation is not null)
                    return secondaryViolation;
            }
            return null;
        }

        // H1 + P0-07: Validate EVERY occurrence across ALL canonical host synonym keys (including DataSource, Failover Partner, ProxyServer/ProxyHost).
        var serverTargets = RemoteHostPolicyGuard.ExtractAllConnectionStringValues(
            request.ConnectionString,
            RemoteHostPolicyGuard.ConnectionHostKeys);
        if (serverTargets.Count == 0)
        {
            return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, "OLE DB connection target host could not be validated under remote host policy.", Code: "SSRF_BLOCKED");
        }

        return await ValidateConnectionHostValuesAsync(
            serverTargets,
            sw,
            policy,
            dnsResolver,
            token,
            "OLE DB").ConfigureAwait(false);
    }

    internal static async Task<HostConnectionTestOutcome> RunBoundedSyncProviderTestAsync(
        Func<HostConnectionTestOutcome> work,
        Stopwatch sw,
        CancellationToken token,
        string creationName)
    {
        var workTask = Task.Run(() =>
        {
            try
            {
                return work();
            }
            catch (TargetInvocationException tie)
            {
                var inner = tie.InnerException ?? tie;
                return new HostConnectionTestOutcome(
                    false,
                    "failed",
                    sw.ElapsedMilliseconds,
                    $"Connection test failed for '{creationName}'.",
                    inner.Message,
                    "CONNECTION_FAILED");
            }
        });

        var cancelTcs = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        using var reg = token.Register(() => cancelTcs.TrySetResult(true));
        var completed = await Task.WhenAny(workTask, cancelTcs.Task).ConfigureAwait(false);
        if (completed != workTask)
        {
            // Observe any eventual background fault to prevent UnobservedTaskException.
            _ = workTask.ContinueWith(t => { _ = t.Exception; }, TaskContinuationOptions.OnlyOnFaulted);
            throw new OperationCanceledException("Connection test timed out or was canceled.", token);
        }

        return await workTask.ConfigureAwait(false);
    }

    private async Task<HostConnectionTestOutcome> TestCustomManagedDtsConnectionAsync(
        HostConnectionTestRequest request,
        Stopwatch sw,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver,
        CancellationToken token)
    {
        if (policy.RemoteHostPolicyActive)
        {
            var customCheck = await ValidateCustomConnectionPolicyAsync(request, sw, policy, dnsResolver, token).ConfigureAwait(false);
            if (customCheck is not null)
                return customCheck;
        }

        if (runtimeLoader is null)
        {
            return new HostConnectionTestOutcome(
                false,
                "unsupported",
                sw.ElapsedMilliseconds,
                $"Custom SSIS provider '{request.CreationName}' requires a local SQL Server Integration Services runtime (15.0/16.0/17.0).",
                Code: "SSIS_RUNTIME_MISSING");
        }

        var band = request.TargetBand ?? WindowsManagedDtsLocator.ResolveDefaultBand();
        return await RunBoundedSyncProviderTestAsync(() =>
        {
            try
            {
                var asm = runtimeLoader.LoadBand(band);
                ManagedDtsPackageLoader.WarmExtensionRegistries(asm);
                var pkgType = asm.GetType("Microsoft.SqlServer.Dts.Runtime.Package", throwOnError: false);
                if (pkgType is null)
                {
                    return new HostConnectionTestOutcome(
                        false,
                        "unsupported",
                        sw.ElapsedMilliseconds,
                        $"Loaded ManagedDTS band {band}, but Package type was unavailable.",
                        Code: "SSIS_RUNTIME_MISSING");
                }

                using var pkg = Activator.CreateInstance(pkgType) as IDisposable;
                if (pkg is null)
                    return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, "Could not instantiate ManagedDTS Package.", Code: "SSIS_RUNTIME_ERROR");

                var connectionsProp = pkgType.GetProperty("Connections");
                var connections = connectionsProp?.GetValue(pkg);
                var addMethod = connections?.GetType().GetMethod("Add", new[] { typeof(string) });
                var cm = addMethod?.Invoke(connections, new object[] { request.CreationName });
                if (cm is null)
                    return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, $"Provider '{request.CreationName}' could not be added to ManagedDTS Package.", Code: "PROVIDER_NOT_FOUND");

                cm.GetType().GetProperty("ConnectionString")?.SetValue(cm, request.ConnectionString);
                var acquire = cm.GetType().GetMethod("AcquireConnection", new[] { typeof(object) });
                var acquired = acquire?.Invoke(cm, new object?[] { null });
                try
                {
                    return new HostConnectionTestOutcome(
                        true,
                        "succeeded",
                        sw.ElapsedMilliseconds,
                        $"ManagedDTS acquired connection for '{request.CreationName}'.",
                        $"ManagedDTS band {band}");
                }
                finally
                {
                    if (acquired is not null)
                    {
                        var release = cm.GetType().GetMethod("ReleaseConnection", new[] { typeof(object) });
                        try { release?.Invoke(cm, new[] { acquired }); } catch { }
                    }
                }
            }
            catch (FileNotFoundException)
            {
                return new HostConnectionTestOutcome(
                    false,
                    "unsupported",
                    sw.ElapsedMilliseconds,
                    $"Custom provider '{request.CreationName}' requires local SQL Server Integration Services (ManagedDTS band {band}).",
                    Code: "SSIS_RUNTIME_MISSING");
            }
        }, sw, token, request.CreationName).ConfigureAwait(false);
    }

    private static async Task<HostConnectionTestOutcome?> ValidateCustomConnectionPolicyAsync(
        HostConnectionTestRequest request,
        Stopwatch sw,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver,
        CancellationToken token)
    {
        var isFileOnlyProvider = RemoteHostPolicyGuard.IsFileOnlyOleDbProvider(request.CreationName, request.ConnectionString);

        // H1 + H2: Validate EVERY canonical file path attribute (pre-GetFileAttributesW UNC guard + AllowedRoots + post-canonical UNC guard).
        var fileKeys = isFileOnlyProvider
            ? RemoteHostPolicyGuard.FileBackedConnectionFilePathKeys
            : RemoteHostPolicyGuard.EmbeddedConnectionFilePathKeys;
        var fileViolation = ValidateConnectionFilePaths(
            request.ConnectionString,
            fileKeys,
            sw,
            policy,
            "Custom provider",
            out var validatedFileCount);
        if (fileViolation is not null)
            return fileViolation;

        // H1: Validate EVERY canonical URL attribute across ServerURL / Url / ServiceUrl / ProxyURL / etc.
        var (urlViolation, validatedUrlCount) = await ValidateConnectionUrlValuesAsync(
            request.ConnectionString,
            sw,
            policy,
            dnsResolver,
            token,
            "Custom provider").ConfigureAwait(false);
        if (urlViolation is not null)
            return urlViolation;

        // H1 + P0-07: Validate EVERY canonical host synonym (including DataSource, Network Address, Failover Partner, ProxyServer/ProxyHost).
        var hostKeys = isFileOnlyProvider
            ? RemoteHostPolicyGuard.FileBackedSecondaryHostKeys
            : RemoteHostPolicyGuard.ConnectionHostKeys;
        var hostVals = RemoteHostPolicyGuard.ExtractAllConnectionStringValues(request.ConnectionString, hostKeys);

        if (hostVals.Count == 0
            && (request.CreationName.Equals("FTP", StringComparison.OrdinalIgnoreCase)
                || request.CreationName.StartsWith("FTP:", StringComparison.OrdinalIgnoreCase))
            && !string.IsNullOrWhiteSpace(request.ConnectionString))
        {
            hostVals.Add(request.ConnectionString.Trim());
        }

        if (hostVals.Count > 0)
        {
            var hostViolation = await ValidateConnectionHostValuesAsync(
                hostVals,
                sw,
                policy,
                dnsResolver,
                token,
                "Custom provider").ConfigureAwait(false);
            if (hostViolation is not null)
                return hostViolation;
        }

        var validatedAnyTarget = validatedFileCount > 0 || validatedUrlCount > 0 || hostVals.Count > 0;
        if (!validatedAnyTarget)
        {
            // C4: Fail closed for unrecognized custom connection strings whose target cannot be verified!
            return new HostConnectionTestOutcome(
                false,
                "failed",
                sw.ElapsedMilliseconds,
                $"Custom connection '{request.CreationName}' has no verifiable target host or allowed path under remote host policy.",
                Code: "POLICY_CONNECTION_DENIED");
        }

        return null;
    }

    private static async Task<HostConnectionTestOutcome?> ValidateHttpOrSmtpConnectionPolicyAsync(
        HostConnectionTestRequest request,
        Stopwatch sw,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver,
        CancellationToken token,
        string label,
        string? alreadyValidatedUrl,
        string? alreadyValidatedHost)
    {
        var fileViolation = ValidateConnectionFilePaths(
            request.ConnectionString,
            RemoteHostPolicyGuard.EmbeddedConnectionFilePathKeys,
            sw,
            policy,
            label,
            out _);
        if (fileViolation is not null)
            return fileViolation;

        var (urlViolation, _) = await ValidateConnectionUrlValuesAsync(
            request.ConnectionString,
            sw,
            policy,
            dnsResolver,
            token,
            label,
            alreadyValidatedUrl).ConfigureAwait(false);
        if (urlViolation is not null)
            return urlViolation;

        var hostVals = RemoteHostPolicyGuard.ExtractAllConnectionStringValues(
            request.ConnectionString,
            RemoteHostPolicyGuard.ConnectionHostKeys);
        if (hostVals.Count > 0)
        {
            var hostViolation = await ValidateConnectionHostValuesAsync(
                hostVals,
                sw,
                policy,
                dnsResolver,
                token,
                label,
                alreadyValidatedHost).ConfigureAwait(false);
            if (hostViolation is not null)
                return hostViolation;
        }

        return null;
    }

    private static HostConnectionTestOutcome? ValidateConnectionFilePaths(
        string connectionString,
        string[] keys,
        Stopwatch sw,
        RemoteHostPolicyOptions policy,
        string label,
        out int validatedCount)
    {
        var fileVals = RemoteHostPolicyGuard.ExtractAllConnectionStringValues(connectionString, keys);
        validatedCount = 0;
        for (var i = 0; i < fileVals.Count; i++)
        {
            // Pass raw connection-string path directly without combining caller workspaceRoot:
            // OleDbConnection and ManagedDTS receive the unmodified connection string and resolve
            // relative paths against process CWD, so TryValidatePolicyFilePath must enforce absolute paths.
            if (!RemoteHostPolicyGuard.TryValidatePolicyFilePath(fileVals[i], policy, out _, out var errCode, out var errMsg))
            {
                return new HostConnectionTestOutcome(
                    false,
                    "failed",
                    sw.ElapsedMilliseconds,
                    errMsg ?? $"{label} file path is denied by remote host policy.",
                    Code: errCode ?? "POLICY_PATH_DENIED");
            }
            validatedCount++;
        }
        return null;
    }

    private static async Task<(HostConnectionTestOutcome? Violation, int ValidatedCount)> ValidateConnectionUrlValuesAsync(
        string connectionString,
        Stopwatch sw,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver,
        CancellationToken token,
        string label,
        string? skipFirstExactUrl = null)
    {
        var urlVals = RemoteHostPolicyGuard.ExtractAllConnectionStringValues(
            connectionString,
            RemoteHostPolicyGuard.ConnectionUrlKeys);
        var validatedCount = 0;
        var skippedPrimary = false;
        for (var i = 0; i < urlVals.Count; i++)
        {
            if (!skippedPrimary
                && skipFirstExactUrl is not null
                && string.Equals(urlVals[i].Trim(), skipFirstExactUrl.Trim(), StringComparison.Ordinal))
            {
                skippedPrimary = true;
                validatedCount++;
                continue;
            }
            var violation = await ValidatePolicyUrlOrEndpointAsync(
                urlVals[i],
                sw,
                policy,
                dnsResolver,
                token,
                label).ConfigureAwait(false);
            if (violation is not null)
                return (violation, validatedCount);
            validatedCount++;
        }
        return (null, validatedCount);
    }

    private static async Task<HostConnectionTestOutcome?> ValidatePolicyUrlOrEndpointAsync(
        string rawUrl,
        Stopwatch sw,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver,
        CancellationToken token,
        string label)
    {
        var trimmed = (rawUrl ?? string.Empty).Trim();
        if (trimmed.Length == 0)
        {
            return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, $"{label} URL is empty.", Code: "INVALID_CONNECTION");
        }

        if (trimmed.StartsWith("file://", StringComparison.OrdinalIgnoreCase))
        {
            if (Uri.TryCreate(trimmed, UriKind.Absolute, out var fileUri) && !string.IsNullOrWhiteSpace(fileUri.LocalPath))
            {
                if ((fileUri.IsUnc || !string.IsNullOrWhiteSpace(fileUri.DnsSafeHost))
                    && !string.IsNullOrWhiteSpace(fileUri.DnsSafeHost))
                {
                    var uncHostRes = await RemoteHostPolicyGuard.ResolveAndValidateTargetAsync(fileUri.DnsSafeHost, policy, dnsResolver, token).ConfigureAwait(false);
                    if (!uncHostRes.Allowed)
                    {
                        return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, uncHostRes.ErrorMessage ?? $"{label} file:// UNC host blocked by SSRF policy.", Code: uncHostRes.ErrorCode ?? "SSRF_BLOCKED");
                    }
                }
                if (!RemoteHostPolicyGuard.TryValidatePolicyFilePath(fileUri.LocalPath, policy, out _, out var errCode, out var errMsg))
                {
                    return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, errMsg ?? $"{label} file:// URL is denied by remote host policy.", Code: errCode ?? "POLICY_PATH_DENIED");
                }
                return null;
            }
            return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, $"{label} contains an invalid file:// URL.", Code: "POLICY_PATH_DENIED");
        }

        if (RemoteHostPolicyGuard.LooksLikeNetworkUri(trimmed))
        {
            if (!Uri.TryCreate(trimmed, UriKind.Absolute, out var parsedUri) || string.IsNullOrWhiteSpace(parsedUri.DnsSafeHost))
            {
                return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, $"{label} URL is invalid.", Code: "INVALID_CONNECTION");
            }
            var urlRes = await RemoteHostPolicyGuard.ResolveAndValidateTargetAsync(parsedUri.DnsSafeHost, policy, dnsResolver, token).ConfigureAwait(false);
            if (!urlRes.Allowed)
            {
                return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, urlRes.ErrorMessage ?? $"{label} URL blocked by SSRF policy.", Code: urlRes.ErrorCode ?? "SSRF_BLOCKED");
            }
            return null;
        }

        if (RemoteHostPolicyGuard.HasForbiddenDevicePathOrControlChars(trimmed)
            || RemoteHostPolicyGuard.IsUncPath(trimmed)
            || IsWindowsDrivePath(trimmed))
        {
            if (!RemoteHostPolicyGuard.TryValidatePolicyFilePath(trimmed, policy, out _, out var errCode, out var errMsg))
            {
                return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, errMsg ?? $"{label} path is denied by remote host policy.", Code: errCode ?? "POLICY_PATH_DENIED");
            }
            return null;
        }

        if (trimmed.IndexOf("://", StringComparison.Ordinal) >= 0)
        {
            return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, $"{label} URL uses an unsupported scheme under remote host policy.", Code: "SSRF_BLOCKED");
        }

        if (RemoteHostPolicyGuard.TryExtractSqlOrNetworkHost(trimmed, out var bareHost, out var isLocal))
        {
            if (isLocal && !policy.AllowPrivateTargets)
            {
                return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, $"Local {label} target blocked unless allowPrivateTargetHosts=true.", Code: "SSRF_BLOCKED");
            }
            var bareRes = await RemoteHostPolicyGuard.ResolveAndValidateTargetAsync(bareHost, policy, dnsResolver, token).ConfigureAwait(false);
            if (!bareRes.Allowed)
            {
                return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, bareRes.ErrorMessage ?? $"{label} target blocked by SSRF policy.", Code: bareRes.ErrorCode ?? "SSRF_BLOCKED");
            }
            return null;
        }

        return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, $"{label} URL is invalid.", Code: "INVALID_CONNECTION");
    }

    private static async Task<HostConnectionTestOutcome?> ValidateConnectionHostValuesAsync(
        IReadOnlyList<string> hostVals,
        Stopwatch sw,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver,
        CancellationToken token,
        string label,
        string? skipFirstExactHost = null)
    {
        var skippedPrimary = false;
        for (var i = 0; i < hostVals.Count; i++)
        {
            var rawHost = hostVals[i];
            if (!skippedPrimary
                && skipFirstExactHost is not null
                && string.Equals(rawHost.Trim(), skipFirstExactHost.Trim(), StringComparison.Ordinal))
            {
                skippedPrimary = true;
                continue;
            }
            if (RemoteHostPolicyGuard.LooksLikeNetworkUri(rawHost))
            {
                var uriViolation = await ValidatePolicyUrlOrEndpointAsync(
                    rawHost,
                    sw,
                    policy,
                    dnsResolver,
                    token,
                    label).ConfigureAwait(false);
                if (uriViolation is not null)
                    return uriViolation;
                continue;
            }

            if (RemoteHostPolicyGuard.HasForbiddenDevicePathOrControlChars(rawHost) || IsWindowsDrivePath(rawHost))
            {
                if (!RemoteHostPolicyGuard.TryValidatePolicyFilePath(rawHost, policy, out _, out var errCode, out var errMsg))
                {
                    return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, errMsg ?? $"{label} file path is denied by remote host policy.", Code: errCode ?? "POLICY_PATH_DENIED");
                }
                continue;
            }

            if (RemoteHostPolicyGuard.IsUncPath(rawHost) && RemoteHostPolicyGuard.HasUncShareComponent(rawHost))
            {
                if (!RemoteHostPolicyGuard.TryValidatePolicyFilePath(rawHost, policy, out _, out var errCode, out var errMsg))
                {
                    return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, errMsg ?? $"{label} UNC path is denied by remote host policy.", Code: errCode ?? "POLICY_PATH_DENIED");
                }
            }

            if (!RemoteHostPolicyGuard.TryExtractSqlOrNetworkHost(rawHost, out var targetHost, out var isLocal))
            {
                return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, $"{label} target host could not be parsed under remote host policy.", Code: "SSRF_BLOCKED");
            }
            if (isLocal && !policy.AllowPrivateTargets)
            {
                return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, $"Local/named-pipe {label} targets are blocked unless allowPrivateTargetHosts=true.", Code: "SSRF_BLOCKED");
            }
            var hostRes = await RemoteHostPolicyGuard.ResolveAndValidateTargetAsync(targetHost, policy, dnsResolver, token).ConfigureAwait(false);
            if (!hostRes.Allowed)
            {
                return new HostConnectionTestOutcome(false, "failed", sw.ElapsedMilliseconds, hostRes.ErrorMessage ?? $"{label} host blocked by SSRF policy.", Code: hostRes.ErrorCode ?? "SSRF_BLOCKED");
            }
        }
        return null;
    }

    private static bool IsWindowsDrivePath(string value) =>
        value.Length >= 2 && char.IsLetter(value[0]) && value[1] == ':';

    private static string? ExtractKey(string connectionString, string targetKey)
    {
        foreach (var seg in SplitSegments(connectionString))
        {
            var trimmed = seg.Trim();
            var eq = trimmed.IndexOf('=');
            if (eq <= 0) continue;
            var key = trimmed.Substring(0, eq).Trim();
            if (string.Equals(key, targetKey, StringComparison.OrdinalIgnoreCase))
                return Unquote(trimmed.Substring(eq + 1));
        }
        return null;
    }

    private static List<string> SplitSegments(string input)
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
                        current.Append(input[++i]);
                    else
                        quote = null;
                }
            }
            else if (ch == '"' || ch == '\'')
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

    private static string Unquote(string value)
    {
        var trimmed = value.Trim();
        if (trimmed.Length >= 2 && ((trimmed[0] == '"' && trimmed[trimmed.Length - 1] == '"') || (trimmed[0] == '\'' && trimmed[trimmed.Length - 1] == '\'')))
        {
            var q = trimmed[0];
            return trimmed.Substring(1, trimmed.Length - 2).Replace(new string(q, 2), q.ToString());
        }
        return trimmed;
    }

    private static string ReplaceCaseInsensitive(string source, string find, string replacement)
    {
        var idx = source.IndexOf(find, StringComparison.OrdinalIgnoreCase);
        if (idx < 0) return source;
        var sb = new StringBuilder(source.Length);
        var pos = 0;
        while (idx >= 0)
        {
            sb.Append(source, pos, idx - pos);
            sb.Append(replacement);
            pos = idx + find.Length;
            idx = source.IndexOf(find, pos, StringComparison.OrdinalIgnoreCase);
        }
        sb.Append(source, pos, source.Length - pos);
        return sb.ToString();
    }
}
