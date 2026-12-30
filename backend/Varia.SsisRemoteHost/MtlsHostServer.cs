using System.Collections.Concurrent;
using System.Net.Security;
using System.Security.Authentication;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Connections;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Varia.SsisRemoteHost;

public sealed record PairRequestBody(string? Token, string? CsrPem, string? Label, int? ValidityDays);
public sealed record RenewRequestBody(string? CsrPem, int? ValidityDays);

/// <summary>
/// Kestrel TLS 1.3 + HTTP/2 mTLS server using per-connection ServerOptionsSelectionCallback
/// so paired client allowlists and instant revocations reload dynamically without restarting Kestrel.
/// </summary>
public sealed class MtlsHostServer : IAsyncDisposable
{
    public const int MaxJsonRequestBytes = 64 * 1024;
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    private readonly ValidatedRemotePolicy policy;
    private readonly PairingService pairingService;
    private readonly RemoteSessionBridge sessionBridge;
    private readonly RemoteAuditLogger audit;
    private readonly IHostEnvironmentProbe? envProbe;
    private readonly RemoteAppSessionService remoteAppService;
    private readonly bool ownsRemoteAppService;
    private readonly DateTimeOffset startedAtUtc = DateTimeOffset.UtcNow;
    private readonly object activeRpcStreamsGate = new();
    private readonly Dictionary<string, Dictionary<string, CancellationTokenSource>> activeRpcStreams = new(StringComparer.OrdinalIgnoreCase);

    private WebApplication? app;
    private Timer? revocationSweepTimer;

    public MtlsHostServer(
        ValidatedRemotePolicy policy,
        PairingService pairingService,
        RemoteSessionBridge sessionBridge,
        RemoteAuditLogger audit,
        IHostEnvironmentProbe? envProbe = null,
        RemoteAppSessionService? remoteAppService = null)
    {
        this.policy = policy ?? throw new ArgumentNullException(nameof(policy));
        this.pairingService = pairingService ?? throw new ArgumentNullException(nameof(pairingService));
        this.sessionBridge = sessionBridge ?? throw new ArgumentNullException(nameof(sessionBridge));
        this.audit = audit ?? throw new ArgumentNullException(nameof(audit));
        this.envProbe = envProbe;
        if (remoteAppService is not null)
        {
            this.remoteAppService = remoteAppService;
            ownsRemoteAppService = false;
        }
        else
        {
            this.remoteAppService = new RemoteAppSessionService(policy, audit, envProbe);
            ownsRemoteAppService = true;
        }
    }

    public RemoteAppSessionService RemoteAppSessions => remoteAppService;

    public Uri? BoundUri { get; private set; }

    internal int ActiveTrackedStreamCount
    {
        get
        {
            lock (activeRpcStreamsGate)
            {
                var count = 0;
                foreach (var bucket in activeRpcStreams.Values)
                    count += bucket.Count;
                return count;
            }
        }
    }

    public WebApplication BuildApplication(bool useWindowsService = false)
    {
        var builder = WebApplication.CreateSlimBuilder();
        builder.Logging.ClearProviders();

        if (useWindowsService && OperatingSystem.IsWindows())
        {
            builder.Host.UseWindowsService(opts => opts.ServiceName = ServiceInstaller.DefaultServiceName);
        }

        builder.WebHost.ConfigureKestrel(kestrel =>
        {
            kestrel.AddServerHeader = false;
            kestrel.Limits.MaxRequestBodySize = MaxJsonRequestBytes;
            kestrel.Limits.MinRequestBodyDataRate = null;
            kestrel.Limits.MinResponseDataRate = null;

            kestrel.Listen(policy.BindAddress, policy.Port, listenOptions =>
            {
                listenOptions.Protocols = HttpProtocols.Http2;
                listenOptions.UseHttps(SelectTlsOptionsAsync, state: this);
            });
        });

        var built = builder.Build();
        ConfigurePipeline(built);
        return built;
    }

    public async Task StartAsync(bool useWindowsService = false, CancellationToken ct = default)
    {
        if (app is not null)
            throw new InvalidOperationException("MtlsHostServer is already started.");

        app = BuildApplication(useWindowsService);
        pairingService.ClientRevoked += CancelActiveStreamsForThumbprint;
        revocationSweepTimer = new Timer(_ => SweepRevokedRpcStreams(), null, TimeSpan.FromMilliseconds(500), TimeSpan.FromMilliseconds(500));
        remoteAppService.StartPipeListenerIfSupported();
        await app.StartAsync(ct).ConfigureAwait(false);

        var server = app.Services.GetRequiredService<IServer>();
        var addresses = server.Features.Get<IServerAddressesFeature>()?.Addresses;
        var first = addresses?.FirstOrDefault();
        if (!string.IsNullOrWhiteSpace(first))
            BoundUri = new Uri(first);

        audit.Record("host.start", "ok", reason: $"Listening on {BoundUri} (mode={policy.Mode}).");
    }

    public async Task WaitForShutdownAsync(CancellationToken ct = default)
    {
        if (app is null) return;
        await app.WaitForShutdownAsync(ct).ConfigureAwait(false);
    }

    public async Task StopAsync(CancellationToken ct = default)
    {
        if (app is null) return;
        audit.Record("host.stop", "ok", reason: "Stopping host server.");
        pairingService.ClientRevoked -= CancelActiveStreamsForThumbprint;
        revocationSweepTimer?.Dispose();
        revocationSweepTimer = null;
        CancelAllActiveRpcStreams();
        await app.StopAsync(ct).ConfigureAwait(false);
        await app.DisposeAsync().ConfigureAwait(false);
        app = null;
    }

    private void CancelActiveStreamsForThumbprint(string thumbprint)
    {
        if (string.IsNullOrWhiteSpace(thumbprint)) return;
        var normalized = PairingService.NormalizeThumbprint(thumbprint);
        CancellationTokenSource[] toCancel;
        lock (activeRpcStreamsGate)
        {
            if (!activeRpcStreams.TryGetValue(normalized, out var streams) || streams.Count == 0)
                return;
            toCancel = [.. streams.Values];
        }
        for (var i = 0; i < toCancel.Length; i++)
        {
            try { toCancel[i].Cancel(); } catch { }
        }
    }

    private void CancelAllActiveRpcStreams()
    {
        var toCancel = new List<CancellationTokenSource>();
        lock (activeRpcStreamsGate)
        {
            foreach (var bucket in activeRpcStreams.Values)
            {
                foreach (var cts in bucket.Values)
                    toCancel.Add(cts);
            }
        }
        for (var i = 0; i < toCancel.Count; i++)
        {
            try { toCancel[i].Cancel(); } catch { }
        }
    }

    private void SweepRevokedRpcStreams()
    {
        string[] activeThumbs;
        lock (activeRpcStreamsGate)
        {
            if (activeRpcStreams.Count == 0) return;
            activeThumbs = [.. activeRpcStreams.Keys];
        }
        for (var i = 0; i < activeThumbs.Length; i++)
        {
            if (!pairingService.IsThumbprintAuthorized(activeThumbs[i]))
            {
                CancelActiveStreamsForThumbprint(activeThumbs[i]);
            }
        }
    }

    private ValueTask<SslServerAuthenticationOptions> SelectTlsOptionsAsync(
        SslStream stream,
        SslClientHelloInfo clientHelloInfo,
        object? state,
        CancellationToken cancellationToken)
    {
        // Per-connection SslServerAuthenticationOptions: never mutates shared HttpsConnectionAdapterOptions.
        var options = new SslServerAuthenticationOptions
        {
            ServerCertificate = pairingService.ServerCertificate,
            EnabledSslProtocols = OperatingSystem.IsMacOS() ? SslProtocols.None : SslProtocols.Tls13,
            ClientCertificateRequired = true,
            CertificateRevocationCheckMode = X509RevocationMode.NoCheck,
            ApplicationProtocols = [SslApplicationProtocol.Http2],
            RemoteCertificateValidationCallback = (_, cert, _, errors) =>
                pairingService.ValidateTlsClientCertificate(cert, errors)
        };
        return ValueTask.FromResult(options);
    }

    private void ConfigurePipeline(WebApplication webApp)
    {
        // Unconditional fail-closed authentication middleware on every HTTP/2 stream/request.
        webApp.Use(async (context, next) =>
        {
            var path = context.Request.Path.Value ?? string.Empty;
            var remoteIp = context.Connection.RemoteIpAddress?.ToString() ?? "unknown";

            if (string.Equals(path, "/v2/pair", StringComparison.OrdinalIgnoreCase)
                || string.Equals(path, "/pair", StringComparison.OrdinalIgnoreCase))
            {
                if (!pairingService.IsArmed)
                {
                    context.Response.StatusCode = StatusCodes.Status404NotFound;
                    await context.Response.WriteAsJsonAsync(new { error = "PAIRING_NOT_ARMED" }, JsonOptions).ConfigureAwait(false);
                    return;
                }
                await next().ConfigureAwait(false);
                return;
            }

            // Re-verify client certificate allowlist & revocation on EVERY request,
            // blocking reused unauthenticated HTTP/2 connections AND newly revoked certs immediately!
            var clientCert = context.Connection.ClientCertificate;
            if (!pairingService.IsAuthorizedClient(clientCert, out var denyReason))
            {
                var thumb = clientCert is not null ? PairingService.GetSha256Thumbprint(clientCert) : null;
                audit.Record(
                    "connection.rejected",
                    "denied",
                    clientThumbprint: thumb,
                    clientSubject: clientCert?.Subject,
                    remoteIp: remoteIp,
                    reason: denyReason);
                context.Response.StatusCode = clientCert is null
                    ? StatusCodes.Status401Unauthorized
                    : StatusCodes.Status403Forbidden;
                await context.Response.WriteAsJsonAsync(
                    new { error = clientCert is null ? "CLIENT_CERT_REQUIRED" : "CLIENT_CERT_REVOKED_OR_UNTRUSTED", message = denyReason },
                    JsonOptions).ConfigureAwait(false);
                return;
            }

            await next().ConfigureAwait(false);
        });

        webApp.MapPost("/v2/pair", HandlePairAsync);
        webApp.MapPost("/pair", HandlePairAsync);

        webApp.MapPost("/v2/renew", HandleRenewAsync);
        webApp.MapPost("/renew", HandleRenewAsync);

        webApp.MapGet("/v2/health", HandleHealthAsync);
        webApp.MapGet("/v2/capabilities", HandleCapabilitiesAsync);

        webApp.MapPost("/v2/rpc", HandleRpcStreamAsync);
        webApp.MapPost("/v2/session", HandleRpcStreamAsync);

        webApp.MapPost("/v2/winforms/remoteapp/sessions", HandleRemoteAppCreateSessionAsync);
        webApp.MapPost("/v2/winforms/remoteapp/await", HandleRemoteAppAwaitSessionAsync);
    }

    private async Task HandlePairAsync(HttpContext context)
    {
        var remoteIp = context.Connection.RemoteIpAddress?.ToString() ?? "unknown";
        var (body, tooLarge) = await ReadJsonBodyAsync<PairRequestBody>(context).ConfigureAwait(false);
        if (tooLarge)
        {
            context.Response.StatusCode = StatusCodes.Status413PayloadTooLarge;
            await context.Response.WriteAsJsonAsync(new { error = "PAYLOAD_TOO_LARGE", message = "Pairing payload exceeds maximum allowed size." }, JsonOptions).ConfigureAwait(false);
            return;
        }
        if (body is null)
        {
            context.Response.StatusCode = StatusCodes.Status400BadRequest;
            await context.Response.WriteAsJsonAsync(new { error = "INVALID_BODY", message = "Invalid JSON pairing payload." }, JsonOptions).ConfigureAwait(false);
            return;
        }

        var outcome = pairingService.EnrollClient(
            body.Token,
            body.CsrPem,
            body.Label,
            remoteIp,
            body.ValidityDays ?? PairingService.MaxClientValidityDays);

        context.Response.StatusCode = outcome.HttpStatusCode;
        if (outcome.Succeeded)
        {
            await context.Response.WriteAsJsonAsync(new
            {
                ok = true,
                clientCertPem = outcome.ClientCertPem,
                caCertPem = outcome.CaCertPem,
                thumbprintSha256 = outcome.ThumbprintSha256,
                expiresAtUtc = outcome.ExpiresAtUtc
            }, JsonOptions).ConfigureAwait(false);
        }
        else
        {
            await context.Response.WriteAsJsonAsync(new
            {
                ok = false,
                error = outcome.ErrorCode,
                message = outcome.ErrorMessage
            }, JsonOptions).ConfigureAwait(false);
        }
    }

    private async Task HandleRenewAsync(HttpContext context)
    {
        var remoteIp = context.Connection.RemoteIpAddress?.ToString() ?? "unknown";
        var (body, tooLarge) = await ReadJsonBodyAsync<RenewRequestBody>(context).ConfigureAwait(false);
        if (tooLarge)
        {
            context.Response.StatusCode = StatusCodes.Status413PayloadTooLarge;
            await context.Response.WriteAsJsonAsync(new { error = "PAYLOAD_TOO_LARGE", message = "Renew payload exceeds maximum allowed size." }, JsonOptions).ConfigureAwait(false);
            return;
        }
        if (body is null)
        {
            context.Response.StatusCode = StatusCodes.Status400BadRequest;
            await context.Response.WriteAsJsonAsync(new { error = "INVALID_BODY", message = "Invalid JSON renew payload." }, JsonOptions).ConfigureAwait(false);
            return;
        }

        var outcome = pairingService.RenewClient(
            context.Connection.ClientCertificate,
            body.CsrPem,
            remoteIp,
            body.ValidityDays ?? PairingService.MaxClientValidityDays);

        context.Response.StatusCode = outcome.HttpStatusCode;
        if (outcome.Succeeded)
        {
            await context.Response.WriteAsJsonAsync(new
            {
                ok = true,
                clientCertPem = outcome.ClientCertPem,
                caCertPem = outcome.CaCertPem,
                thumbprintSha256 = outcome.ThumbprintSha256,
                expiresAtUtc = outcome.ExpiresAtUtc
            }, JsonOptions).ConfigureAwait(false);
        }
        else
        {
            await context.Response.WriteAsJsonAsync(new
            {
                ok = false,
                error = outcome.ErrorCode,
                message = outcome.ErrorMessage
            }, JsonOptions).ConfigureAwait(false);
        }
    }

    private Task HandleHealthAsync(HttpContext context)
    {
        var cert = context.Connection.ClientCertificate!;
        var thumb = PairingService.GetSha256Thumbprint(cert);
        audit.Record("connection.accepted", "ok", clientThumbprint: thumb, clientSubject: cert.Subject, remoteIp: context.Connection.RemoteIpAddress?.ToString(), method: "GET /v2/health");
        return context.Response.WriteAsJsonAsync(new
        {
            ok = true,
            service = "Varia.SsisRemoteHost",
            version = CapabilityProber.CurrentHostVersion,
            mode = policy.Mode,
            uptimeSeconds = (long)(DateTimeOffset.UtcNow - startedAtUtc).TotalSeconds,
            activeSessions = sessionBridge.ActiveSessions,
            activeRuns = sessionBridge.ActiveRuns,
            maxConcurrentRuns = policy.MaxConcurrentRuns
        }, JsonOptions);
    }

    private Task HandleCapabilitiesAsync(HttpContext context)
    {
        var cert = context.Connection.ClientCertificate;
        var thumb = cert is not null ? PairingService.GetSha256Thumbprint(cert) : null;
        bool? pipeActive = OperatingSystem.IsWindows() ? remoteAppService.IsPipeListenerActive : null;
        var caps = CapabilityProber.Probe(policy, envProbe, clientThumbprint: thumb, remoteAppPipeActive: pipeActive);
        return context.Response.WriteAsJsonAsync(caps, JsonOptions);
    }

    private async Task HandleRpcStreamAsync(HttpContext context)
    {
        var maxBodyFeature = context.Features.Get<IHttpMaxRequestBodySizeFeature>();
        if (maxBodyFeature is not null && !maxBodyFeature.IsReadOnly)
            maxBodyFeature.MaxRequestBodySize = null;

        var cert = context.Connection.ClientCertificate!;
        var thumb = PairingService.GetSha256Thumbprint(cert);
        var remoteIp = context.Connection.RemoteIpAddress?.ToString() ?? "unknown";
        var band = context.Request.Query["band"].ToString();
        if (!string.IsNullOrWhiteSpace(band) && band is not ("15.0" or "16.0" or "17.0"))
        {
            context.Response.StatusCode = StatusCodes.Status400BadRequest;
            await context.Response.WriteAsJsonAsync(new { error = "INVALID_BAND", message = "Query parameter 'band' must be 15.0, 16.0, or 17.0." }, JsonOptions).ConfigureAwait(false);
            return;
        }

        // H-45: Cap concurrent /v2/rpc child Varia.SsisHost.exe sessions BEFORE starting the stream.
        using var sessionLease = sessionBridge.TryAcquireSessionLease();
        if (sessionLease is null)
        {
            audit.Record(
                "policy.denied",
                "denied",
                clientThumbprint: thumb,
                clientSubject: cert.Subject,
                remoteIp: remoteIp,
                method: "POST /v2/rpc",
                reason: $"Concurrent /v2/rpc session limit reached (maxConcurrentSessions={policy.MaxConcurrentSessions}).");
            context.Response.StatusCode = StatusCodes.Status429TooManyRequests;
            await context.Response.WriteAsJsonAsync(
                new { error = "TOO_MANY_SESSIONS", message = $"Maximum concurrent RPC sessions reached ({policy.MaxConcurrentSessions})." },
                JsonOptions).ConfigureAwait(false);
            return;
        }

        // H-45: Track this live /v2/rpc stream by client thumbprint under lock so bucket cleanup can never
        // orphan a newly registered stream from revocation disconnect.
        using var streamCts = CancellationTokenSource.CreateLinkedTokenSource(context.RequestAborted);
        var streamKey = RegisterActiveStream(thumb, streamCts);

        try
        {
            // Re-check authorization after registering stream to close any race with concurrent revocation.
            if (!pairingService.IsThumbprintAuthorized(thumb))
            {
                context.Response.StatusCode = StatusCodes.Status403Forbidden;
                await context.Response.WriteAsJsonAsync(
                    new { error = "CLIENT_CERT_REVOKED_OR_UNTRUSTED", message = "Client certificate has been revoked." },
                    JsonOptions).ConfigureAwait(false);
                return;
            }

            context.Response.StatusCode = StatusCodes.Status200OK;
            context.Response.ContentType = "application/x-varia-protocol-v2";
            await context.Response.StartAsync(streamCts.Token).ConfigureAwait(false);

            await sessionBridge.BridgeAsync(
                context.Request.Body,
                context.Response.Body,
                thumb,
                cert.Subject,
                remoteIp,
                string.IsNullOrWhiteSpace(band) ? null : band,
                streamCts.Token,
                preAcquiredSessionLease: sessionLease,
                isClientAuthorized: () => pairingService.IsThumbprintAuthorized(thumb)).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (streamCts.IsCancellationRequested && !context.RequestAborted.IsCancellationRequested)
        {
            // Revocation cancelled this live stream; abort the HTTP/2 stream cleanly.
            try { context.Abort(); } catch { }
        }
        finally
        {
            UnregisterActiveStream(thumb, streamKey);
        }
    }

    private string RegisterActiveStream(string thumb, CancellationTokenSource cts)
    {
        var key = Guid.NewGuid().ToString("N");
        lock (activeRpcStreamsGate)
        {
            if (!activeRpcStreams.TryGetValue(thumb, out var thumbBucket))
            {
                thumbBucket = new Dictionary<string, CancellationTokenSource>(StringComparer.Ordinal);
                activeRpcStreams[thumb] = thumbBucket;
            }
            thumbBucket[key] = cts;
        }
        return key;
    }

    private void UnregisterActiveStream(string thumb, string key)
    {
        lock (activeRpcStreamsGate)
        {
            if (activeRpcStreams.TryGetValue(thumb, out var thumbBucket))
            {
                thumbBucket.Remove(key);
                if (thumbBucket.Count == 0)
                    activeRpcStreams.Remove(thumb);
            }
        }
    }

    private async Task HandleRemoteAppCreateSessionAsync(HttpContext context)
    {
        var maxBodyFeature = context.Features.Get<IHttpMaxRequestBodySizeFeature>();
        if (maxBodyFeature is not null && !maxBodyFeature.IsReadOnly)
            maxBodyFeature.MaxRequestBodySize = RemoteAppSessionService.MaxSessionRequestBytes;

        var cert = context.Connection.ClientCertificate!;
        var thumb = PairingService.GetSha256Thumbprint(cert);
        var remoteIp = context.Connection.RemoteIpAddress?.ToString() ?? "unknown";

        var (body, tooLarge) = await ReadJsonBodyAsync<RemoteAppSessionCreateRequest>(context).ConfigureAwait(false);
        if (tooLarge)
        {
            context.Response.StatusCode = StatusCodes.Status413PayloadTooLarge;
            await context.Response.WriteAsJsonAsync(new { ok = false, error = "PAYLOAD_TOO_LARGE", message = "RemoteApp session payload exceeds maximum allowed size." }, JsonOptions).ConfigureAwait(false);
            return;
        }
        if (body is null)
        {
            context.Response.StatusCode = StatusCodes.Status400BadRequest;
            await context.Response.WriteAsJsonAsync(new { ok = false, error = "INVALID_BODY", message = "Invalid JSON RemoteApp session payload." }, JsonOptions).ConfigureAwait(false);
            return;
        }

        var outcome = remoteAppService.CreateSession(thumb, remoteIp, body);
        context.Response.StatusCode = outcome.HttpStatusCode;
        if (outcome.Succeeded)
        {
            await context.Response.WriteAsJsonAsync(new
            {
                ok = true,
                sessionId = outcome.SessionId,
                expiresAtUtc = outcome.ExpiresAtUtc,
                rdpHost = outcome.RdpHost,
                rdpPort = outcome.RdpPort,
                remoteAppAlias = outcome.RemoteAppAlias,
                pipeName = outcome.PipeName
            }, JsonOptions).ConfigureAwait(false);
        }
        else
        {
            await context.Response.WriteAsJsonAsync(new
            {
                ok = false,
                error = outcome.ErrorCode,
                message = outcome.ErrorMessage
            }, JsonOptions).ConfigureAwait(false);
        }
    }

    private async Task HandleRemoteAppAwaitSessionAsync(HttpContext context)
    {
        var cert = context.Connection.ClientCertificate!;
        var thumb = PairingService.GetSha256Thumbprint(cert);
        var remoteIp = context.Connection.RemoteIpAddress?.ToString() ?? "unknown";

        var (body, tooLarge) = await ReadJsonBodyAsync<RemoteAppSessionAwaitRequest>(context).ConfigureAwait(false);
        if (tooLarge)
        {
            context.Response.StatusCode = StatusCodes.Status413PayloadTooLarge;
            await context.Response.WriteAsJsonAsync(new { ok = false, error = "PAYLOAD_TOO_LARGE", message = "RemoteApp await payload exceeds maximum allowed size." }, JsonOptions).ConfigureAwait(false);
            return;
        }
        if (body is null || string.IsNullOrWhiteSpace(body.SessionId))
        {
            context.Response.StatusCode = StatusCodes.Status400BadRequest;
            await context.Response.WriteAsJsonAsync(new { ok = false, error = "INVALID_BODY", message = "sessionId is required." }, JsonOptions).ConfigureAwait(false);
            return;
        }

        using var awaitCts = CancellationTokenSource.CreateLinkedTokenSource(context.RequestAborted);
        var streamKey = RegisterActiveStream(thumb, awaitCts);
        try
        {
            // Re-check authorization after registering stream to close any race with concurrent revocation.
            if (!pairingService.IsThumbprintAuthorized(thumb))
            {
                audit.Record(
                    "remoteapp.await.revoked",
                    "denied",
                    clientThumbprint: thumb,
                    clientSubject: cert.Subject,
                    remoteIp: remoteIp,
                    method: "POST /v2/winforms/remoteapp/await",
                    reason: "Client certificate was revoked before RemoteApp await began.");
                context.Response.StatusCode = StatusCodes.Status403Forbidden;
                await context.Response.WriteAsJsonAsync(
                    new { ok = false, error = "CLIENT_CERT_REVOKED_OR_UNTRUSTED", message = "Client certificate has been revoked." },
                    JsonOptions).ConfigureAwait(false);
                return;
            }

            var outcome = await remoteAppService.AwaitSessionAsync(
                thumb,
                remoteIp,
                body.SessionId,
                body.TimeoutSeconds,
                awaitCts.Token).ConfigureAwait(false);

            if (context.RequestAborted.IsCancellationRequested) return;

            // Re-check authorization immediately before writing updatedXml to block revoked clients even if
            // the session completed concurrently with revocation.
            if (!pairingService.IsThumbprintAuthorized(thumb))
            {
                audit.Record(
                    "remoteapp.await.revoked",
                    "denied",
                    clientThumbprint: thumb,
                    clientSubject: cert.Subject,
                    remoteIp: remoteIp,
                    method: "POST /v2/winforms/remoteapp/await",
                    reason: "Client certificate was revoked during RemoteApp await; suppressed response payload.");
                if (context.Response.HasStarted)
                {
                    try { context.Abort(); } catch { }
                    return;
                }
                context.Response.StatusCode = StatusCodes.Status403Forbidden;
                await context.Response.WriteAsJsonAsync(
                    new { ok = false, error = "CLIENT_CERT_REVOKED_OR_UNTRUSTED", message = "Client certificate has been revoked." },
                    JsonOptions).ConfigureAwait(false);
                return;
            }

            if (awaitCts.IsCancellationRequested)
            {
                // Server shutdown cancelled this active await.
                try { context.Abort(); } catch { }
                return;
            }

            context.Response.StatusCode = outcome.HttpStatusCode;
            if (outcome.Succeeded)
            {
                await context.Response.WriteAsJsonAsync(new
                {
                    ok = true,
                    changed = outcome.Changed,
                    cancelled = outcome.Cancelled,
                    dialogResult = outcome.DialogResult,
                    updatedXml = outcome.UpdatedXml,
                    warnings = outcome.Warnings,
                    errors = outcome.Errors
                }, JsonOptions, awaitCts.Token).ConfigureAwait(false);
            }
            else
            {
                await context.Response.WriteAsJsonAsync(new
                {
                    ok = false,
                    error = outcome.ErrorCode,
                    message = outcome.ErrorMessage
                }, JsonOptions, awaitCts.Token).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (awaitCts.IsCancellationRequested && !context.RequestAborted.IsCancellationRequested)
        {
            // Revocation or shutdown cancelled this await while writing the response; abort cleanly.
            try { context.Abort(); } catch { }
        }
        finally
        {
            UnregisterActiveStream(thumb, streamKey);
        }
    }

    private static async Task<(T? Value, bool TooLarge)> ReadJsonBodyAsync<T>(HttpContext context) where T : class
    {
        using var readTimeout = CancellationTokenSource.CreateLinkedTokenSource(context.RequestAborted);
        readTimeout.CancelAfter(TimeSpan.FromSeconds(15));
        try
        {
            var value = await JsonSerializer.DeserializeAsync<T>(context.Request.Body, JsonOptions, readTimeout.Token).ConfigureAwait(false);
            return (value, false);
        }
        catch (Microsoft.AspNetCore.Http.BadHttpRequestException ex) when (ex.StatusCode == StatusCodes.Status413PayloadTooLarge)
        {
            return (null, true);
        }
        catch
        {
            return (null, false);
        }
    }

    public async ValueTask DisposeAsync()
    {
        await StopAsync().ConfigureAwait(false);
        if (ownsRemoteAppService)
            await remoteAppService.DisposeAsync().ConfigureAwait(false);
    }
}
