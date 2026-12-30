using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.IO.Pipes;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Xml;
using Microsoft.Win32.SafeHandles;

namespace Varia.SsisRemoteHost;

public sealed record RemoteAppSessionCreateRequest(
    string? TargetKind,
    string? TargetBand,
    string? PackageXmlBase64,
    string? TaskId,
    string? TaskRefId,
    string? TaskName,
    string? ComponentId,
    string? ComponentName,
    string? PackagePassword = null,
    bool AllowUserKey = false);

public sealed record RemoteAppSessionAwaitRequest(
    string? SessionId,
    int? TimeoutSeconds);

public sealed record RemoteAppSessionCreateOutcome(
    bool Succeeded,
    int HttpStatusCode,
    string? ErrorCode = null,
    string? ErrorMessage = null,
    string? SessionId = null,
    DateTimeOffset? ExpiresAtUtc = null,
    string? RdpHost = null,
    int RdpPort = 3389,
    string? RemoteAppAlias = null,
    string? PipeName = null);

public sealed record RemoteAppSessionAwaitOutcome(
    bool Succeeded,
    int HttpStatusCode,
    string? ErrorCode = null,
    string? ErrorMessage = null,
    bool Changed = false,
    bool Cancelled = false,
    string? DialogResult = null,
    string? UpdatedXml = null,
    IReadOnlyList<string>? Warnings = null,
    IReadOnlyList<string>? Errors = null);

public sealed record RemoteAppPipeClaimResult(
    bool Accepted,
    string? ErrorCode,
    string? ErrorMessage);

/// <summary>
/// Tier 2B Windows Server RDS RemoteApp session broker:
/// - Strictly gated on verified Windows Server RDS / TSAppAllowList (rejects Windows Home/Pro fail-closed).
/// - Allocates atomically single-use opaque 192-bit sessionIds (60 s expiry) bound to the paired client cert's
///   exact mapped Windows user SID (never Everyone / Authenticated Users).
/// - Hosts an ACL'd local Windows Named Pipe whose server verifies the connecting peer's Windows SID
///   strictly equals the bound session user SID before handing over package XML, eliminating Event 4688 hijacking.
/// </summary>
public sealed class RemoteAppSessionService : IAsyncDisposable
{
    public const string DefaultPipeName = "Varia.SsisRemoteHost.RemoteWinForms";
    public static readonly TimeSpan DefaultSessionTtl = TimeSpan.FromSeconds(60);
    public static readonly TimeSpan DefaultCompletedRetentionTtl = TimeSpan.FromSeconds(120);
    public static readonly TimeSpan DefaultPipeHandshakeTimeout = TimeSpan.FromSeconds(15);
    public static readonly TimeSpan DefaultPipeWriteTimeout = TimeSpan.FromSeconds(30);
    public const int MaxPackageXmlBytes = 16 * 1024 * 1024;
    public const long MaxSessionRequestBytes = 24L * 1024 * 1024;
    public const int MaxActiveSessions = 16;
    public const int MaxAwaitSeconds = 1800;

    private const int StatePending = 0;
    private const int StateClaimed = 1;
    private const int StateCompleted = 2;
    private const int StateExpiredOrCancelled = 3;

    private readonly ValidatedRemotePolicy policy;
    private readonly RemoteAuditLogger audit;
    private readonly IHostEnvironmentProbe envProbe;
    private readonly TimeProvider timeProvider;
    private readonly string pipeName;
    private readonly TimeSpan sessionTtl;
    private readonly TimeSpan completedRetentionTtl;
    private readonly TimeSpan claimedMaxDuration;
    private readonly TimeSpan pipeHandshakeTimeout;
    private readonly TimeSpan pipeWriteTimeout;

    private readonly object sessionCreateGate = new();
    private readonly ConcurrentDictionary<string, RemoteAppSessionEntry> sessions = new(StringComparer.Ordinal);
    private CancellationTokenSource? pipeLoopCts;
    private Task? pipeLoopTask;
    private int pipeListenerActive;
    private int pipeSquatDetected;
    private int disposed;

    public RemoteAppSessionService(
        ValidatedRemotePolicy policy,
        RemoteAuditLogger audit,
        IHostEnvironmentProbe? envProbe = null,
        TimeProvider? timeProvider = null,
        string? pipeName = null,
        TimeSpan? sessionTtl = null,
        TimeSpan? completedRetentionTtl = null,
        TimeSpan? pipeHandshakeTimeout = null,
        TimeSpan? pipeWriteTimeout = null,
        TimeSpan? claimedMaxDuration = null)
    {
        this.policy = policy ?? throw new ArgumentNullException(nameof(policy));
        this.audit = audit ?? throw new ArgumentNullException(nameof(audit));
        this.envProbe = envProbe ?? CapabilityProber.DefaultHostEnvironmentProbe.Instance;
        this.timeProvider = timeProvider ?? TimeProvider.System;
        this.pipeName = string.IsNullOrWhiteSpace(pipeName) ? DefaultPipeName : pipeName.Trim();
        this.sessionTtl = sessionTtl ?? DefaultSessionTtl;
        this.completedRetentionTtl = completedRetentionTtl ?? DefaultCompletedRetentionTtl;
        this.claimedMaxDuration = claimedMaxDuration ?? TimeSpan.FromSeconds(Math.Max(60, policy.MaxRunDurationSeconds));
        this.pipeHandshakeTimeout = pipeHandshakeTimeout ?? DefaultPipeHandshakeTimeout;
        this.pipeWriteTimeout = pipeWriteTimeout ?? DefaultPipeWriteTimeout;
    }

    public string PipeName => pipeName;
    public int ActiveSessionCount => sessions.Count;
    public bool IsPipeListenerActive => Volatile.Read(ref pipeListenerActive) != 0;
    public bool IsPipeSquatDetected => Volatile.Read(ref pipeSquatDetected) != 0;

    public void StartPipeListenerIfSupported()
    {
        if (!OperatingSystem.IsWindows()) return;
        if (pipeLoopTask is not null || Volatile.Read(ref pipeSquatDetected) != 0) return;
        if (!policy.AllowRemoteWinForms) return;
        var env = envProbe.ProbeSessionEnvironment();
        if (!env.IsWindowsServer || !env.IsRdsRemoteAppSupported) return;
        var allowedSids = policy.GetAllMappedUserSids();
        if (allowedSids.Count == 0) return;

        // H5: Bind the FIRST pipe instance synchronously with PipeOptions.FirstPipeInstance so any pre-existing
        // squatter fails closed immediately instead of sharing an untrusted pipe namespace.
        NamedPipeServerStream firstServer;
        try
        {
            var pipeSecurity = BuildRestrictedPipeSecurity(allowedSids);
            firstServer = NamedPipeServerStreamAcl.Create(
                pipeName,
                PipeDirection.InOut,
                NamedPipeServerStream.MaxAllowedServerInstances,
                PipeTransmissionMode.Byte,
                PipeOptions.Asynchronous | PipeOptions.FirstPipeInstance,
                inBufferSize: 64 * 1024,
                outBufferSize: 64 * 1024,
                pipeSecurity);
        }
        catch (Exception ex) when (ex is UnauthorizedAccessException or IOException)
        {
            Volatile.Write(ref pipeSquatDetected, 1);
            Volatile.Write(ref pipeListenerActive, 0);
            audit.Record(
                "remoteapp.pipe.squat_detected",
                "denied",
                reason: $"Could not bind FirstPipeInstance for '{pipeName}' ({ex.GetType().Name}); refusing Tier 2B RemoteApp sessions.");
            return;
        }

        Volatile.Write(ref pipeListenerActive, 1);
        pipeLoopCts = new CancellationTokenSource();
        var ct = pipeLoopCts.Token;
        pipeLoopTask = Task.Run(() => OperatingSystem.IsWindows() ? RunWindowsPipeServerLoopAsync(firstServer, allowedSids, ct) : Task.CompletedTask, ct);
    }

    public RemoteAppSessionCreateOutcome CreateSession(
        string clientThumbprint,
        string remoteIp,
        RemoteAppSessionCreateRequest request)
    {
        if (request is null)
            return new RemoteAppSessionCreateOutcome(false, 400, "INVALID_BODY", "Session request body is required.");

        PurgeExpiredSessions();

        if (!policy.AllowRemoteWinForms)
        {
            audit.Record("remoteapp.create", "denied", clientThumbprint: clientThumbprint, remoteIp: remoteIp, reason: "allowRemoteWinForms=false");
            return new RemoteAppSessionCreateOutcome(false, 403, "POLICY_WINFORMS_DISABLED", "The remote Windows SSIS editor is disabled by policy (allowRemoteWinForms=false).");
        }

        if (Volatile.Read(ref pipeSquatDetected) != 0)
        {
            audit.Record("remoteapp.create", "denied", clientThumbprint: clientThumbprint, remoteIp: remoteIp, reason: "Named Pipe listener failed FirstPipeInstance binding (possible pipe squat).");
            return new RemoteAppSessionCreateOutcome(false, 503, "PIPE_UNAVAILABLE", "RemoteApp Named Pipe could not be exclusively bound; refusing Tier 2B session.");
        }

        // Strict Windows Server RDS / TSAppAllowList gate (Home unsupported, Pro disconnects local interactive user).
        var env = envProbe.ProbeSessionEnvironment();
        if (!env.IsWindowsServer || !env.IsRdsRemoteAppSupported)
        {
            audit.Record("remoteapp.create", "denied", clientThumbprint: clientThumbprint, remoteIp: remoteIp, reason: "RDS RemoteApp requires verified Windows Server TSAppAllowList.");
            return new RemoteAppSessionCreateOutcome(
                false,
                403,
                "RDS_REMOTEAPP_UNSUPPORTED",
                "Tier 2B RDP RemoteApp requires Windows Server with RDS TSAppAllowList enabled. Windows Home is unsupported and Windows Pro disconnects local interactive sessions.");
        }

        // Fail closed unless the paired client cert maps to an exact Windows user SID!
        var mappedSid = policy.ResolveMappedUserSid(clientThumbprint);
        if (string.IsNullOrWhiteSpace(mappedSid))
        {
            audit.Record("remoteapp.create", "denied", clientThumbprint: clientThumbprint, remoteIp: remoteIp, reason: "Client cert has no mappedUserSid in remote-host.policy.json.");
            return new RemoteAppSessionCreateOutcome(
                false,
                403,
                "USER_SID_UNMAPPED",
                "RDS RemoteApp requires mappedUserSid (or clientUserSidMap entry) in remote-host.policy.json bound to the exact Windows user SID.");
        }

        var targetKind = (request.TargetKind ?? string.Empty).Trim();
        if (targetKind is not ("task" or "component"))
            return new RemoteAppSessionCreateOutcome(false, 400, "INVALID_PARAMS", "targetKind must be 'task' or 'component'.");

        var targetBand = (request.TargetBand ?? string.Empty).Trim();
        if (targetBand is not ("15.0" or "16.0" or "17.0"))
            return new RemoteAppSessionCreateOutcome(false, 400, "INVALID_PARAMS", "targetBand must be '15.0', '16.0', or '17.0'.");

        if (string.IsNullOrWhiteSpace(request.TaskId) && string.IsNullOrWhiteSpace(request.TaskRefId) && string.IsNullOrWhiteSpace(request.TaskName))
            return new RemoteAppSessionCreateOutcome(false, 400, "INVALID_PARAMS", "At least one of taskId, taskRefId, or taskName is required.");

        if (targetKind == "component" && string.IsNullOrWhiteSpace(request.ComponentId) && string.IsNullOrWhiteSpace(request.ComponentName))
            return new RemoteAppSessionCreateOutcome(false, 400, "INVALID_PARAMS", "Component target requires componentId or componentName.");

        if (string.IsNullOrWhiteSpace(request.PackageXmlBase64))
            return new RemoteAppSessionCreateOutcome(false, 400, "INVALID_PARAMS", "packageXmlBase64 is required.");

        var maxBase64Chars = ((MaxPackageXmlBytes + 2) / 3) * 4 + 4;
        if (request.PackageXmlBase64.Length > maxBase64Chars)
            return new RemoteAppSessionCreateOutcome(false, 413, "TOO_LARGE", "Package XML exceeds the 16 MiB RemoteApp limit.");

        byte[] packageXmlUtf8;
        try
        {
            packageXmlUtf8 = Convert.FromBase64String(request.PackageXmlBase64);
        }
        catch (FormatException)
        {
            return new RemoteAppSessionCreateOutcome(false, 400, "INVALID_PARAMS", "packageXmlBase64 is not valid base64.");
        }

        if (packageXmlUtf8.Length == 0 || packageXmlUtf8.Length > MaxPackageXmlBytes)
        {
            CryptographicOperations.ZeroMemory(packageXmlUtf8);
            return new RemoteAppSessionCreateOutcome(false, 400, "INVALID_PARAMS", "Decoded package XML must be between 1 byte and 16 MiB.");
        }

        // H-45: Enforce remote host policy on Tier 2B RDS package XML BEFORE allocating a session!
        var policyViolation = ValidateRemoteAppPackageXmlPolicy(packageXmlUtf8);
        if (policyViolation is not null)
        {
            CryptographicOperations.ZeroMemory(packageXmlUtf8);
            var statusCode = policyViolation.Value.Code == "INVALID_PARAMS" ? 400 : 403;
            audit.Record("remoteapp.create", "denied", clientThumbprint: clientThumbprint, remoteIp: remoteIp, reason: policyViolation.Value.Message);
            return new RemoteAppSessionCreateOutcome(false, statusCode, policyViolation.Value.Code, policyViolation.Value.Message);
        }

        // Tier 2B RDS RemoteApp DPAPI UserKey opt-in gate: reject explicit UserKey/DPAPI payloads unless allowUserKey=true!
        if (!request.AllowUserKey && LooksLikeUserKeyPackageXml(packageXmlUtf8))
        {
            CryptographicOperations.ZeroMemory(packageXmlUtf8);
            audit.Record("remoteapp.create", "denied", clientThumbprint: clientThumbprint, remoteIp: remoteIp, reason: "UserKey (DPAPI) package requires allowUserKey=true on Tier 2B RDS RemoteApp.");
            return new RemoteAppSessionCreateOutcome(
                false,
                403,
                "SSIS_UNSUPPORTED_PROTECTION_LEVEL",
                "UserKey (DPAPI) encrypted packages require explicit Tier 2B RDS RemoteApp opt-in (allowUserKey=true).");
        }

        byte[]? packagePasswordUtf8 = null;
        if (!string.IsNullOrEmpty(request.PackagePassword))
        {
            if (request.PackagePassword.Length > 4096)
            {
                CryptographicOperations.ZeroMemory(packageXmlUtf8);
                return new RemoteAppSessionCreateOutcome(false, 400, "INVALID_PARAMS", "packagePassword exceeds maximum length.");
            }
            packagePasswordUtf8 = Encoding.UTF8.GetBytes(request.PackagePassword);
        }

        var sessionId = GenerateOpaqueSessionId();
        var now = timeProvider.GetUtcNow();
        var expiresAt = now.Add(sessionTtl);

        var entry = new RemoteAppSessionEntry(
            sessionId,
            PairingService.NormalizeThumbprint(clientThumbprint),
            mappedSid,
            expiresAt,
            targetKind,
            targetBand,
            packageXmlUtf8,
            packagePasswordUtf8,
            request.TaskId,
            request.TaskRefId,
            request.TaskName,
            request.ComponentId,
            request.ComponentName,
            request.AllowUserKey);

        bool reserved;
        lock (sessionCreateGate)
        {
            if (sessions.Count >= MaxActiveSessions)
            {
                reserved = false;
            }
            else
            {
                reserved = sessions.TryAdd(sessionId, entry);
            }
        }

        if (!reserved)
        {
            entry.Dispose();
            return new RemoteAppSessionCreateOutcome(false, 429, "TOO_MANY_SESSIONS", "Maximum concurrent RemoteApp sessions reached.");
        }

        // H6: Arm deterministic per-session TTL timer so unclaimed sessions fail closed with 410 SESSION_EXPIRED
        // and immediately zero packageXmlUtf8 even while AwaitSessionAsync is waiting or if never awaited.
        var expiryTimer = timeProvider.CreateTimer(
            static state =>
            {
                var tuple = ((RemoteAppSessionService Service, string Id, RemoteAppSessionEntry Entry))state!;
                tuple.Service.OnSessionExpiryTimerElapsed(tuple.Id, tuple.Entry);
            },
            (this, sessionId, entry),
            sessionTtl,
            Timeout.InfiniteTimeSpan);
        entry.AttachExpiryTimer(expiryTimer);

        var rdpHost = !string.IsNullOrWhiteSpace(policy.RdpHost)
            ? policy.RdpHost!
            : Environment.MachineName;

        audit.Record(
            "remoteapp.session.created",
            "ok",
            clientThumbprint: clientThumbprint,
            remoteIp: remoteIp,
            reason: $"Allocated single-use RemoteApp session expiring {expiresAt:O}.");

        return new RemoteAppSessionCreateOutcome(
            Succeeded: true,
            HttpStatusCode: 200,
            SessionId: sessionId,
            ExpiresAtUtc: expiresAt,
            RdpHost: rdpHost,
            RdpPort: policy.RdpPort,
            RemoteAppAlias: policy.RemoteAppAlias,
            PipeName: pipeName);
    }

    public async Task<RemoteAppSessionAwaitOutcome> AwaitSessionAsync(
        string clientThumbprint,
        string remoteIp,
        string? sessionId,
        int? timeoutSeconds,
        CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(sessionId))
            return new RemoteAppSessionAwaitOutcome(false, 400, "INVALID_PARAMS", "sessionId is required.");

        if (!sessions.TryGetValue(sessionId, out var entry))
            return new RemoteAppSessionAwaitOutcome(false, 404, "SESSION_NOT_FOUND", "RemoteApp session was not found or already completed.");

        var normalizedThumb = PairingService.NormalizeThumbprint(clientThumbprint);
        if (!string.Equals(entry.ClientThumbprint, normalizedThumb, StringComparison.OrdinalIgnoreCase))
        {
            audit.Record("remoteapp.await", "denied", clientThumbprint: clientThumbprint, remoteIp: remoteIp, reason: "Thumbprint mismatch on RemoteApp await.");
            return new RemoteAppSessionAwaitOutcome(false, 403, "FORBIDDEN", "Only the paired client certificate that allocated this session may await its result.");
        }

        var boundedTimeout = TimeSpan.FromSeconds(Math.Clamp(timeoutSeconds ?? policy.MaxRunDurationSeconds, 1, MaxAwaitSeconds));
        using var waitCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        waitCts.CancelAfter(boundedTimeout);

        try
        {
            // While still Pending, enforce the 60 s claim expiry deterministically as well.
            if (Volatile.Read(ref entry.State) == StatePending && timeProvider.GetUtcNow() >= entry.ExpiresAtUtc)
            {
                if (Interlocked.CompareExchange(ref entry.State, StateExpiredOrCancelled, StatePending) == StatePending)
                {
                    RemoveAndDispose(sessionId, entry);
                    return new RemoteAppSessionAwaitOutcome(false, 410, "SESSION_EXPIRED", "RemoteApp session expired before Varia.SsisHost connected.");
                }
            }

            var completion = await entry.Completion.Task.WaitAsync(waitCts.Token).ConfigureAwait(false);
            audit.Record("remoteapp.session.completed", completion.Succeeded ? "ok" : "error", clientThumbprint: clientThumbprint, remoteIp: remoteIp, reason: $"changed={completion.Changed}, cancelled={completion.Cancelled}");
            return completion;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            Interlocked.Exchange(ref entry.State, StateExpiredOrCancelled);
            entry.Completion.TrySetResult(new RemoteAppSessionAwaitOutcome(false, 499, "CANCELLED", "RemoteApp await was canceled by client."));
            return new RemoteAppSessionAwaitOutcome(false, 499, "CANCELLED", "RemoteApp await was canceled by client.");
        }
        catch (OperationCanceledException)
        {
            Interlocked.Exchange(ref entry.State, StateExpiredOrCancelled);
            return new RemoteAppSessionAwaitOutcome(false, 408, "TIMEOUT", "Timed out waiting for the Windows SSIS editor in the RemoteApp to complete.");
        }
        finally
        {
            RemoveAndDispose(sessionId, entry);
        }
    }

    /// <summary>
    /// Handles one connected Named Pipe client stream after the transport layer has authenticated the peer's
    /// exact Windows user SID. Exposed directly for cross-platform unit testing (Linux/macOS/Windows).
    /// </summary>
    public async Task<RemoteAppPipeClaimResult> HandlePipeClientStreamAsync(
        Stream pipeStream,
        string? authenticatedPeerUserSid,
        CancellationToken ct)
    {
        byte[]? claimBytes = null;
        byte[]? jobBytes = null;
        byte[]? resultBytes = null;
        RemoteAppSessionEntry? claimedEntry = null;
        try
        {
            RemoteAppSessionEntry entry;
            string packageXml;
            string? packagePassword;

            // Phase 1: Bound the initial claim frame read and any early error replies with pipeHandshakeTimeout,
            // disposing handshakeScope before entering Phases 2-3 so its timer/CTS never live for the 30-min dialog wait.
            using (var handshakeScope = CreateTimeoutScope(ct, pipeHandshakeTimeout))
            {
                var handshakeCt = handshakeScope.Token;

                claimBytes = await ReadLengthPrefixedAsync(pipeStream, 16 * 1024, handshakeCt).ConfigureAwait(false);
                if (claimBytes is null)
                    return new RemoteAppPipeClaimResult(false, "EMPTY_CLAIM", "Client closed pipe before sending sessionId.");

                var claimMap = RemoteProtocolV2.TryDecodeControlMap(claimBytes);
                CryptographicOperations.ZeroMemory(claimBytes);
                claimBytes = null;

                var sessionId = claimMap is not null && claimMap.TryGetValue("sessionId", out var sidObj)
                    ? sidObj as string
                    : null;
                if (string.IsNullOrWhiteSpace(sessionId))
                {
                    await WritePipeErrorAsync(pipeStream, "INVALID_CLAIM", "Missing sessionId.", handshakeCt).ConfigureAwait(false);
                    return new RemoteAppPipeClaimResult(false, "INVALID_CLAIM", "Missing sessionId.");
                }

                if (!sessions.TryGetValue(sessionId, out var foundEntry))
                {
                    await WritePipeErrorAsync(pipeStream, "SESSION_NOT_FOUND", "Session was not found.", handshakeCt).ConfigureAwait(false);
                    return new RemoteAppPipeClaimResult(false, "SESSION_NOT_FOUND", "Session was not found.");
                }
                entry = foundEntry;

                // CRITICAL SECURITY CHECK: Peer Windows SID MUST strictly match the exact user SID bound to the paired client cert!
                if (string.IsNullOrWhiteSpace(authenticatedPeerUserSid)
                    || !string.Equals(authenticatedPeerUserSid.Trim(), entry.ExpectedUserSid, StringComparison.OrdinalIgnoreCase))
                {
                    audit.Record(
                        "remoteapp.pipe.sid_mismatch",
                        "denied",
                        clientThumbprint: entry.ClientThumbprint,
                        reason: "Named Pipe peer Windows SID did not match the session's bound user SID.");
                    await WritePipeErrorAsync(pipeStream, "SID_MISMATCH", "Peer Windows user SID does not match this RemoteApp session.", handshakeCt).ConfigureAwait(false);
                    return new RemoteAppPipeClaimResult(false, "SID_MISMATCH", "Peer Windows user SID mismatch.");
                }

                // Enforce 60 s expiry BEFORE atomic claim!
                if (timeProvider.GetUtcNow() >= entry.ExpiresAtUtc)
                {
                    Interlocked.CompareExchange(ref entry.State, StateExpiredOrCancelled, StatePending);
                    entry.Completion.TrySetResult(new RemoteAppSessionAwaitOutcome(false, 410, "SESSION_EXPIRED", "RemoteApp session expired before claim."));
                    RemoveAndDispose(sessionId, entry);
                    await WritePipeErrorAsync(pipeStream, "SESSION_EXPIRED", "RemoteApp session has expired.", handshakeCt).ConfigureAwait(false);
                    return new RemoteAppPipeClaimResult(false, "SESSION_EXPIRED", "Session expired.");
                }

                // Atomically single-use claim: Pending -> Claimed.
                if (Interlocked.CompareExchange(ref entry.State, StateClaimed, StatePending) != StatePending)
                {
                    audit.Record("remoteapp.pipe.replay", "denied", clientThumbprint: entry.ClientThumbprint, reason: "Attempted replay of already-claimed RemoteApp sessionId.");
                    await WritePipeErrorAsync(pipeStream, "SESSION_ALREADY_CLAIMED", "RemoteApp sessionId has already been claimed.", handshakeCt).ConfigureAwait(false);
                    return new RemoteAppPipeClaimResult(false, "SESSION_ALREADY_CLAIMED", "Session already claimed.");
                }

                entry.CancelExpiryTimer();
                entry.ClaimedAtUtc = timeProvider.GetUtcNow();
                claimedEntry = entry;
                var (takenXml, takenPassword) = entry.TakeAndZeroSensitivePayload();
                if (takenXml is null)
                {
                    await WritePipeErrorAsync(pipeStream, "SESSION_ALREADY_CLAIMED", "Session payload was already consumed.", handshakeCt).ConfigureAwait(false);
                    return new RemoteAppPipeClaimResult(false, "SESSION_ALREADY_CLAIMED", "Session payload already consumed.");
                }
                packageXml = takenXml;
                packagePassword = takenPassword;
            }

            using var sessionLinkedCts = entry.TryCreateLinkedPipeCts(ct);
            if (sessionLinkedCts is null)
            {
                return new RemoteAppPipeClaimResult(false, "SESSION_EXPIRED", "Session was disposed before job handoff.");
            }

            var jobPayload = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["ok"] = true,
                ["sessionId"] = entry.SessionId,
                ["targetKind"] = entry.TargetKind,
                ["targetBand"] = entry.TargetBand,
                ["packageXml"] = packageXml,
                ["policy"] = BuildPipePolicyMap(),
                ["allowUserKey"] = entry.AllowUserKey
            };
            if (!string.IsNullOrEmpty(packagePassword)) jobPayload["packagePassword"] = packagePassword;
            if (entry.TaskId is not null) jobPayload["taskId"] = entry.TaskId;
            if (entry.TaskRefId is not null) jobPayload["taskRefId"] = entry.TaskRefId;
            if (entry.TaskName is not null) jobPayload["taskName"] = entry.TaskName;
            if (entry.ComponentId is not null) jobPayload["componentId"] = entry.ComponentId;
            if (entry.ComponentName is not null) jobPayload["componentName"] = entry.ComponentName;

            jobBytes = RemoteProtocolV2.EncodeMap(jobPayload, zeroBuffer: true);

            // Phase 2: Bound writing the job frame with pipeWriteTimeout (linked to session lifetime & host shutdown).
            using (var writeScope = CreateTimeoutScope(sessionLinkedCts.Token, pipeWriteTimeout))
            {
                await WriteLengthPrefixedAsync(pipeStream, jobBytes, writeScope.Token).ConfigureAwait(false);
            }
            CryptographicOperations.ZeroMemory(jobBytes);
            jobBytes = null;

            // Phase 3: Bound waiting for Varia.SsisHost.exe to return the WinForms OK/Cancel outcome with claimedMaxDuration
            // AND session lifetime cancellation (so AwaitSessionAsync timeout/cancellation or PurgeExpiredSessions immediately
            // unblocks a stalled pipe worker and disposes the NamedPipeServerStream).
            using (var resultScope = CreateTimeoutScope(sessionLinkedCts.Token, claimedMaxDuration))
            {
                resultBytes = await ReadLengthPrefixedAsync(pipeStream, MaxPackageXmlBytes + 256 * 1024, resultScope.Token).ConfigureAwait(false);
            }
            if (resultBytes is null)
            {
                var closedOutcome = new RemoteAppSessionAwaitOutcome(
                    Succeeded: true,
                    HttpStatusCode: 200,
                    Changed: false,
                    Cancelled: true,
                    DialogResult: "Cancel");
                CompleteSessionAndScheduleEviction(entry, closedOutcome);
                return new RemoteAppPipeClaimResult(true, null, null);
            }

            var resMap = RemoteProtocolV2.TryDecodeControlMap(resultBytes);
            CryptographicOperations.ZeroMemory(resultBytes);
            resultBytes = null;

            if (resMap is null)
            {
                var errOutcome = new RemoteAppSessionAwaitOutcome(false, 502, "INVALID_RESULT", "Invalid result payload returned from Varia.SsisHost.");
                CompleteSessionAndScheduleEviction(entry, errOutcome);
                return new RemoteAppPipeClaimResult(true, "INVALID_RESULT", "Invalid pipe result.");
            }

            if (resMap.TryGetValue("ok", out var okFlag) && okFlag is false)
            {
                var code = resMap.TryGetValue("code", out var c) ? c as string : "BACKEND_ERROR";
                var msg = resMap.TryGetValue("message", out var m) ? m as string : "The Windows SSIS editor in the RemoteApp failed.";
                var failOutcome = new RemoteAppSessionAwaitOutcome(false, 502, code, msg);
                CompleteSessionAndScheduleEviction(entry, failOutcome);
                return new RemoteAppPipeClaimResult(true, code, msg);
            }

            var changed = resMap.TryGetValue("changed", out var ch) && ch is true;
            var cancelled = resMap.TryGetValue("cancelled", out var cn) && cn is true;
            var dialogResult = resMap.TryGetValue("dialogResult", out var dr) ? dr as string : (changed ? "OK" : "Cancel");
            var updatedXml = resMap.TryGetValue("updatedXml", out var ux) ? ux as string : null;
            var warnings = ExtractStringList(resMap, "warnings");
            var errors = ExtractStringList(resMap, "errors");

            var successOutcome = new RemoteAppSessionAwaitOutcome(
                Succeeded: true,
                HttpStatusCode: 200,
                Changed: changed,
                Cancelled: cancelled,
                DialogResult: dialogResult,
                UpdatedXml: updatedXml,
                Warnings: warnings,
                Errors: errors);

            CompleteSessionAndScheduleEviction(entry, successOutcome);
            return new RemoteAppPipeClaimResult(true, null, null);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            if (claimedEntry is not null)
            {
                audit.Record(
                    "remoteapp.pipe.timeout",
                    "error",
                    clientThumbprint: claimedEntry.ClientThumbprint,
                    reason: "Named Pipe client I/O timed out or session was terminated.");
                CompleteSessionAndScheduleEviction(
                    claimedEntry,
                    new RemoteAppSessionAwaitOutcome(false, 408, "PIPE_TIMEOUT", "RemoteApp Named Pipe client timed out or session ended."));
            }
            else
            {
                audit.Record(
                    "remoteapp.pipe.timeout",
                    "denied",
                    reason: "Named Pipe client stalled before completing session claim handshake.");
            }
            return new RemoteAppPipeClaimResult(false, "PIPE_TIMEOUT", "Named Pipe I/O timed out or session ended.");
        }
        catch (Exception ex)
        {
            if (claimedEntry is not null)
            {
                CompleteSessionAndScheduleEviction(
                    claimedEntry,
                    new RemoteAppSessionAwaitOutcome(false, 502, "PIPE_ERROR", $"RemoteApp pipe session failed ({ex.GetType().Name})."));
            }
            return new RemoteAppPipeClaimResult(false, "PIPE_ERROR", ex.Message);
        }
        finally
        {
            if (claimBytes is not null) CryptographicOperations.ZeroMemory(claimBytes);
            if (jobBytes is not null) CryptographicOperations.ZeroMemory(jobBytes);
            if (resultBytes is not null) CryptographicOperations.ZeroMemory(resultBytes);
        }
    }

    [SupportedOSPlatform("windows")]
    internal static PipeSecurity BuildRestrictedPipeSecurity(IReadOnlyList<string> allowedUserSids)
    {
        var security = new PipeSecurity();
        using var currentIdentity = WindowsIdentity.GetCurrent();
        if (currentIdentity.User is not null)
        {
            security.AddAccessRule(new PipeAccessRule(currentIdentity.User, PipeAccessRights.FullControl, AccessControlType.Allow));
        }

        // Grant ReadWrite ONLY to explicitly mapped Windows user SIDs — NEVER Everyone or Authenticated Users!
        foreach (var sidText in allowedUserSids)
        {
            if (!RemotePolicyConfig.IsValidMappedWindowsUserSid(sidText)) continue;
            var sid = new SecurityIdentifier(sidText);
            security.AddAccessRule(new PipeAccessRule(sid, PipeAccessRights.ReadWrite, AccessControlType.Allow));
        }
        return security;
    }

    [SupportedOSPlatform("windows")]
    internal static string? TryGetPipeClientUserSid(SafePipeHandle pipeHandle)
    {
        if (pipeHandle is null || pipeHandle.IsInvalid || pipeHandle.IsClosed) return null;
        if (!GetNamedPipeClientProcessId(pipeHandle, out var clientPid) || clientPid == 0)
            return null;

        var processHandle = OpenProcess(ProcessQueryLimitedInformation, false, clientPid);
        if (processHandle == IntPtr.Zero) return null;

        var tokenHandle = IntPtr.Zero;
        var tokenInfoPtr = IntPtr.Zero;
        try
        {
            if (!OpenProcessToken(processHandle, TokenQuery, out tokenHandle) || tokenHandle == IntPtr.Zero)
                return null;

            _ = GetTokenInformation(tokenHandle, TokenUserInfoClass, IntPtr.Zero, 0, out var requiredLen);
            if (requiredLen == 0) return null;

            tokenInfoPtr = Marshal.AllocHGlobal((int)requiredLen);
            if (!GetTokenInformation(tokenHandle, TokenUserInfoClass, tokenInfoPtr, requiredLen, out _))
                return null;

            // TOKEN_USER begins with SID_AND_ATTRIBUTES whose first field is PSID Sid.
            var sidPtr = Marshal.ReadIntPtr(tokenInfoPtr);
            if (sidPtr == IntPtr.Zero) return null;

            var sid = new SecurityIdentifier(sidPtr);
            return sid.Value;
        }
        catch
        {
            return null;
        }
        finally
        {
            if (tokenInfoPtr != IntPtr.Zero) Marshal.FreeHGlobal(tokenInfoPtr);
            if (tokenHandle != IntPtr.Zero) CloseHandle(tokenHandle);
            CloseHandle(processHandle);
        }
    }

    [SupportedOSPlatform("windows")]
    private async Task RunWindowsPipeServerLoopAsync(
        NamedPipeServerStream firstServer,
        IReadOnlyList<string> allowedSids,
        CancellationToken ct)
    {
        NamedPipeServerStream? pendingServer = firstServer;
        try
        {
            while (!ct.IsCancellationRequested)
            {
                NamedPipeServerStream? server = pendingServer;
                pendingServer = null;
                try
                {
                    if (server is null)
                    {
                        var pipeSecurity = BuildRestrictedPipeSecurity(allowedSids);
                        server = NamedPipeServerStreamAcl.Create(
                            pipeName,
                            PipeDirection.InOut,
                            NamedPipeServerStream.MaxAllowedServerInstances,
                            PipeTransmissionMode.Byte,
                            PipeOptions.Asynchronous,
                            inBufferSize: 64 * 1024,
                            outBufferSize: 64 * 1024,
                            pipeSecurity);
                    }

                    await server.WaitForConnectionAsync(ct).ConfigureAwait(false);
                    var connected = server;
                    server = null;

                    // Create the next listening instance immediately so at least one server instance remains open
                    // under our restricted DACL (preventing squatting between handoffs).
                    if (!ct.IsCancellationRequested)
                    {
                        try
                        {
                            var nextSecurity = BuildRestrictedPipeSecurity(allowedSids);
                            pendingServer = NamedPipeServerStreamAcl.Create(
                                pipeName,
                                PipeDirection.InOut,
                                NamedPipeServerStream.MaxAllowedServerInstances,
                                PipeTransmissionMode.Byte,
                                PipeOptions.Asynchronous,
                                inBufferSize: 64 * 1024,
                                outBufferSize: 64 * 1024,
                                nextSecurity);
                        }
                        catch
                        {
                            pendingServer = null;
                        }
                    }

                    _ = Task.Run(async () =>
                    {
                        await using (connected)
                        {
                            // C1: Extract exact peer Windows user SID via kernel GetNamedPipeClientProcessId +
                            // OpenProcessToken(TOKEN_QUERY) BEFORE reading any bytes and without impersonation.
                            var peerSid = TryGetPipeClientUserSid(connected.SafePipeHandle);
                            await HandlePipeClientStreamAsync(connected, peerSid, ct).ConfigureAwait(false);
                        }
                    }, CancellationToken.None);
                }
                catch (OperationCanceledException)
                {
                    server?.Dispose();
                    break;
                }
                catch
                {
                    server?.Dispose();
                    try { await Task.Delay(250, ct).ConfigureAwait(false); } catch { break; }
                }
            }
        }
        finally
        {
            pendingServer?.Dispose();
            Volatile.Write(ref pipeListenerActive, 0);
        }
    }

    private void OnSessionExpiryTimerElapsed(string sessionId, RemoteAppSessionEntry entry)
    {
        if (Interlocked.CompareExchange(ref entry.State, StateExpiredOrCancelled, StatePending) == StatePending)
        {
            audit.Record("remoteapp.session.expired", "ok", clientThumbprint: entry.ClientThumbprint, reason: "RemoteApp session expired before Varia.SsisHost connected.");
            entry.Completion.TrySetResult(new RemoteAppSessionAwaitOutcome(false, 410, "SESSION_EXPIRED", "RemoteApp session expired before Varia.SsisHost connected."));
            RemoveAndDispose(sessionId, entry);
        }
    }

    private const uint ProcessQueryLimitedInformation = 0x1000;
    private const uint TokenQuery = 0x0008;
    private const int TokenUserInfoClass = 1;

    [SupportedOSPlatform("windows")]
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out uint clientProcessId);

    [SupportedOSPlatform("windows")]
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint desiredAccess, bool inheritHandle, uint processId);

    [SupportedOSPlatform("windows")]
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr processHandle, uint desiredAccess, out IntPtr tokenHandle);

    [SupportedOSPlatform("windows")]
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool GetTokenInformation(
        IntPtr tokenHandle,
        int tokenInformationClass,
        IntPtr tokenInformation,
        uint tokenInformationLength,
        out uint returnLength);

    [SupportedOSPlatform("windows")]
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    private Dictionary<string, object?> BuildPipePolicyMap()
    {
        var roots = new List<object?>(policy.AllowedRoots.Count);
        foreach (var r in policy.AllowedRoots) roots.Add(r);
        var blocked = new List<object?>(policy.BlockedTargetHosts.Count);
        foreach (var h in policy.BlockedTargetHosts) blocked.Add(h);
        return new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["active"] = true,
            ["allowedRoots"] = roots,
            ["allowPrivateTargets"] = policy.AllowPrivateTargetHosts,
            ["allowExecuteProcess"] = policy.AllowExecuteProcess,
            ["allowScriptTasks"] = policy.AllowScriptTasks,
            ["allowUnrestrictedFilePaths"] = policy.AllowUnrestrictedFilePaths,
            ["blockedTargetHosts"] = blocked
        };
    }

    internal static bool LooksLikeUserKeyPackageXml(byte[] packageXmlUtf8)
    {
        string xml;
        try
        {
            xml = Encoding.UTF8.GetString(packageXmlUtf8);
        }
        catch
        {
            return false;
        }
        if (xml.Length > 0 && xml[0] == '\uFEFF') xml = xml[1..];

        var settings = new XmlReaderSettings
        {
            DtdProcessing = DtdProcessing.Prohibit,
            XmlResolver = null,
            MaxCharactersInDocument = 64L * 1024 * 1024,
            IgnoreComments = true,
            IgnoreProcessingInstructions = true
        };

        var hasDeclaredProt = false;
        var anyUserKeyProt = false;
        var anyPasswordProt = false;
        var rootIsEncryptedData = false;
        var rootIsExecutable = false;
        var rootHasSalt = false;
        var hasDpapiEncryptedData = false;
        var hasPasswordEncryptedData = false;
        var hasInlineSaltIv = false;
        static bool IsUserKeyToken(string? v)
        {
            var t = (v ?? string.Empty).Trim();
            return t == "1" || t == "4"
                || t.Equals("EncryptSensitiveWithUserKey", StringComparison.OrdinalIgnoreCase)
                || t.Equals("EncryptAllWithUserKey", StringComparison.OrdinalIgnoreCase);
        }
        static bool IsPasswordToken(string? v)
        {
            var t = (v ?? string.Empty).Trim();
            return t == "2" || t == "3"
                || t.Equals("EncryptSensitiveWithPassword", StringComparison.OrdinalIgnoreCase)
                || t.Equals("EncryptAllWithPassword", StringComparison.OrdinalIgnoreCase);
        }
        try
        {
            using var sr = new StringReader(xml);
            using var reader = XmlReader.Create(sr, settings);
            var rootSeen = false;
            var rootDepth = -1;
            var needRead = true;
            while (!reader.EOF && (!needRead || reader.Read()))
            {
                needRead = true;
                if (reader.NodeType != XmlNodeType.Element) continue;
                var currentDepth = reader.Depth;
                var localName = reader.LocalName;

                if (!rootSeen)
                {
                    rootSeen = true;
                    rootDepth = currentDepth;
                    if (localName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase))
                    {
                        rootIsEncryptedData = true;
                        rootHasSalt = !string.IsNullOrWhiteSpace(ReadOptionalSalt(reader));
                        if (rootHasSalt) hasPasswordEncryptedData = true;
                        else hasDpapiEncryptedData = true;
                    }
                    else if (localName == "Executable")
                    {
                        rootIsExecutable = true;
                        var attrProt = (reader.GetAttribute("ProtectionLevel", "www.microsoft.com/SqlServer/Dts")
                            ?? reader.GetAttribute("DTS:ProtectionLevel")
                            ?? reader.GetAttribute("ProtectionLevel"))?.Trim();
                        if (!string.IsNullOrEmpty(attrProt))
                        {
                            hasDeclaredProt = true;
                            if (IsUserKeyToken(attrProt)) anyUserKeyProt = true;
                            else if (IsPasswordToken(attrProt)) anyPasswordProt = true;
                        }
                    }
                }
                else if (!rootIsEncryptedData
                    && rootDepth >= 0
                    && currentDepth == rootDepth + 1
                    && localName == "Property")
                {
                    var propName = reader.GetAttribute("Name", "www.microsoft.com/SqlServer/Dts")
                        ?? reader.GetAttribute("DTS:Name")
                        ?? reader.GetAttribute("Name");
                    if (string.Equals(propName, "ProtectionLevel", StringComparison.OrdinalIgnoreCase))
                    {
                        var propProt = reader.ReadElementContentAsString()?.Trim();
                        if (!string.IsNullOrEmpty(propProt))
                        {
                            hasDeclaredProt = true;
                            if (IsUserKeyToken(propProt)) anyUserKeyProt = true;
                            else if (IsPasswordToken(propProt)) anyPasswordProt = true;
                        }
                        // ReadElementContentAsString leaves the reader positioned on the next sibling node;
                        // do not advance again before inspecting it!
                        needRead = false;
                        continue;
                    }
                }

                if (localName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase))
                {
                    if (string.IsNullOrWhiteSpace(ReadOptionalSalt(reader)))
                        hasDpapiEncryptedData = true;
                    else
                        hasPasswordEncryptedData = true;
                }

                var elemSalt = ReadOptionalSalt(reader);
                var elemIv = ReadOptionalIv(reader);
                if (!string.IsNullOrWhiteSpace(elemSalt) && !string.IsNullOrWhiteSpace(elemIv))
                    hasInlineSaltIv = true;
            }
        }
        catch
        {
            return false;
        }

        // Unconditionally flag any saltless DPAPI <EncryptedData> or any UserKey ProtectionLevel declaration
        // (even if paired with a conflicting ProtectionLevel="0"/"2" attribute or earlier sibling property)!
        if (hasDpapiEncryptedData || anyUserKeyProt) return true;

        var isPasswordProtected = anyPasswordProt
            || (rootIsEncryptedData && rootHasSalt)
            || hasPasswordEncryptedData
            || hasInlineSaltIv;
        if (isPasswordProtected) return false;

        // ManagedDTS defaults an omitted ProtectionLevel on <DTS:Executable> to EncryptSensitiveWithUserKey (1).
        var isDefaultOmittedUserKey = !hasDeclaredProt && rootIsExecutable && !rootIsEncryptedData;
        return (rootIsEncryptedData && !rootHasSalt) || isDefaultOmittedUserKey;
    }

    private static string? ReadOptionalSalt(XmlReader reader) =>
        reader.GetAttribute("Salt", "www.microsoft.com/SqlServer/Dts")
        ?? reader.GetAttribute("DTS:Salt")
        ?? reader.GetAttribute("Salt", "www.microsoft.com/SqlServer/SSIS")
        ?? reader.GetAttribute("SSIS:Salt")
        ?? reader.GetAttribute("Salt");

    private static string? ReadOptionalIv(XmlReader reader) =>
        reader.GetAttribute("IV", "www.microsoft.com/SqlServer/Dts")
        ?? reader.GetAttribute("DTS:IV")
        ?? reader.GetAttribute("IV", "www.microsoft.com/SqlServer/SSIS")
        ?? reader.GetAttribute("SSIS:IV")
        ?? reader.GetAttribute("IV");

    internal (string Code, string Message)? ValidateRemoteAppPackageXmlPolicy(
        byte[] packageXmlUtf8,
        Func<string, IPAddress[]>? dnsResolver = null)
    {
        string xml;
        try
        {
            xml = Encoding.UTF8.GetString(packageXmlUtf8);
        }
        catch
        {
            return ("INVALID_PARAMS", "Package XML is not valid UTF-8.");
        }

        if (xml.Length > 0 && xml[0] == '\uFEFF') xml = xml[1..];
        XmlDocument doc;
        try
        {
            var settings = new XmlReaderSettings
            {
                DtdProcessing = DtdProcessing.Prohibit,
                XmlResolver = null,
                IgnoreComments = true,
                IgnoreWhitespace = true
            };
            using var sr = new StringReader(xml);
            using var reader = XmlReader.Create(sr, settings);
            doc = new XmlDocument { XmlResolver = null };
            doc.Load(reader);
        }
        catch (XmlException ex)
        {
            return ("INVALID_PARAMS", $"Package XML is malformed: {ex.Message}");
        }

        var enforceFilePaths = policy.AllowedRoots.Count > 0 || !policy.AllowUnrestrictedFilePaths;
        var hasNetworkPolicy = !policy.AllowPrivateTargetHosts || policy.BlockedTargetHosts.Count > 0;

        // 1. Gate ExecuteProcessTask and ScriptTask across attributes AND legacy <DTS:Property> elements.
        if (!policy.AllowExecuteProcess || !policy.AllowScriptTasks)
        {
            var execNodes = doc.SelectNodes("//*[@*[local-name()='CreationName' or local-name()='ExecutableType']]");
            if (execNodes is not null)
            {
                foreach (XmlNode node in execNodes)
                {
                    var v = CheckGatedExecutableTypes(GetAttrLocalIgnoreCase(node, "CreationName"), GetAttrLocalIgnoreCase(node, "ExecutableType"));
                    if (v is not null) return v;
                }
            }

            var legacyPropNodes = doc.SelectNodes("//*[local-name()='Property' and @*[local-name()='Name']]");
            if (legacyPropNodes is not null)
            {
                foreach (XmlNode prop in legacyPropNodes)
                {
                    var propName = GetAttrLocalIgnoreCase(prop, "Name");
                    if (string.Equals(propName, "CreationName", StringComparison.OrdinalIgnoreCase)
                        || string.Equals(propName, "ExecutableType", StringComparison.OrdinalIgnoreCase))
                    {
                        var v = CheckGatedExecutableTypes(prop.InnerText?.Trim(), null);
                        if (v is not null) return v;
                    }
                }
            }
        }

        // 2. Gate Data Flow Script Component via componentClassID, UserComponentTypeName, and ScriptLanguage.
        if (!policy.AllowScriptTasks)
        {
            var comps = doc.SelectNodes("//*[local-name()='component']");
            if (comps is not null)
            {
                foreach (XmlNode comp in comps)
                {
                    var classId = GetAttrLocalIgnoreCase(comp, "componentClassID") ?? string.Empty;
                    if (IsScriptComponentTypeName(classId))
                        return ("POLICY_TASK_DENIED", "Data Flow Script Component is disabled by remote host policy (allowScriptTasks=false).");

                    var props = comp.SelectNodes(".//*[local-name()='property']");
                    if (props is not null)
                    {
                        foreach (XmlNode p in props)
                        {
                            var pName = GetAttrLocalIgnoreCase(p, "name");
                            if (string.Equals(pName, "UserComponentTypeName", StringComparison.OrdinalIgnoreCase)
                                && IsScriptComponentTypeName(p.InnerText))
                            {
                                return ("POLICY_TASK_DENIED", "Data Flow Script Component is disabled by remote host policy (allowScriptTasks=false).");
                            }
                            if (string.Equals(pName, "ScriptLanguage", StringComparison.OrdinalIgnoreCase))
                            {
                                return ("POLICY_TASK_DENIED", "Data Flow Script Component is disabled by remote host policy (allowScriptTasks=false).");
                            }
                        }
                    }
                }
            }
        }

        // 3. Enforce SSRF, Excel/OLEDB/ODBC FILEDSN, nested HTTP/FTP/SMTP/WMI/OData elements, ProxyURL,
        //    legacy <DTS:Property>, and PropertyExpressions across ALL ConnectionManagers.
        var knownConnectionRefs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var cmNodes = doc.SelectNodes("//*[local-name()='ConnectionManager']");
        if (cmNodes is not null)
        {
            foreach (XmlNode cm in cmNodes)
            {
                if (cm.ParentNode is not null && string.Equals(cm.ParentNode.LocalName, "ObjectData", StringComparison.OrdinalIgnoreCase))
                    continue;

                AddKnownRef(knownConnectionRefs, GetAttrOrDtsProp(cm, "ObjectName"));
                AddKnownRef(knownConnectionRefs, GetAttrOrDtsProp(cm, "DTSID"));
                AddKnownRef(knownConnectionRefs, GetAttrOrDtsProp(cm, "refId"));

                var cn = (GetAttrOrDtsProp(cm, "CreationName") ?? string.Empty).Trim().ToUpperInvariant();
                var objectData = cm.SelectSingleNode("./*[local-name()='ObjectData']");
                var od = objectData?.SelectSingleNode("./*[local-name()='ConnectionManager']");
                var rawCs = GetAttrOrDtsProp(od, "ConnectionString") ?? GetAttrOrDtsProp(cm, "ConnectionString");

                if (!string.IsNullOrWhiteSpace(rawCs))
                {
                    var v = ValidateConnectionStringPolicy(cn, rawCs!, dnsResolver);
                    if (v is not null) return v;
                }

                // Inspect direct and nested <HttpConnection>/<FtpConnection>/<SmtpConnection>/<WmiConnection>/<ODataConnection> elements.
                var nestedViolation = ValidateObjectDataConnectionElements(cn, objectData, od, dnsResolver);
                if (nestedViolation is not null) return nestedViolation;

                // Inspect PropertyExpressions on ConnectionManagers.
                var isFileLike = IsFileLikeConnectionManager(cn, rawCs);
                var propExprs = cm.SelectNodes(".//*[local-name()='PropertyExpression']");
                if (propExprs is not null)
                {
                    foreach (XmlNode expr in propExprs)
                    {
                        var propName = GetAttrLocalIgnoreCase(expr, "Name");
                        if (!IsConnectionEndpointPropertyName(propName)) continue;
                        var exprText = expr.InnerText;
                        if (string.IsNullOrWhiteSpace(exprText)) continue;
                        var literal = TryExtractSimpleStringLiteral(exprText);
                        if (!string.IsNullOrWhiteSpace(literal))
                        {
                            var v = string.Equals(propName, "ConnectionString", StringComparison.OrdinalIgnoreCase)
                                ? ValidateConnectionStringPolicy(cn, literal!, dnsResolver)
                                : ValidateEndpointPropertyValue(cn, propName!, literal!, dnsResolver);
                            if (v is not null) return v;
                        }
                        else if (isFileLike && enforceFilePaths)
                        {
                            return ("POLICY_PATH_DENIED", $"Dynamic or un-evaluable '{propName}' expression on file-backed connection manager is blocked by host policy.");
                        }
                        else if (hasNetworkPolicy)
                        {
                            return ("SSRF_BLOCKED", $"Dynamic or un-evaluable '{propName}' expression on connection manager is blocked by host SSRF policy.");
                        }
                    }
                }
            }
        }

        // 4. Enforce all 7 gated task families + FileSystemTask + variable-sourced paths + PropertyExpressions.
        var taskViolation = ValidateTasksXmlPolicy(doc, knownConnectionRefs, enforceFilePaths, hasNetworkPolicy, dnsResolver);
        if (taskViolation is not null) return taskViolation;

        return null;
    }

    private (string Code, string Message)? CheckGatedExecutableTypes(string? creationName, string? execType)
    {
        if (!policy.AllowExecuteProcess
            && ((creationName?.Contains("ExecuteProcess", StringComparison.OrdinalIgnoreCase) ?? false)
                || (execType?.Contains("ExecuteProcess", StringComparison.OrdinalIgnoreCase) ?? false)))
        {
            return ("POLICY_TASK_DENIED", "Execute Process Task is disabled by remote host policy (allowExecuteProcess=false).");
        }
        if (!policy.AllowScriptTasks
            && ((creationName?.Contains("ScriptTask", StringComparison.OrdinalIgnoreCase) ?? false)
                || (execType?.Contains("ScriptTask", StringComparison.OrdinalIgnoreCase) ?? false)))
        {
            return ("POLICY_TASK_DENIED", "Script Task is disabled by remote host policy (allowScriptTasks=false).");
        }
        return null;
    }

    private (string Code, string Message)? ValidateObjectDataConnectionElements(
        string creationName,
        XmlNode? objectData,
        XmlNode? objectDataCm,
        Func<string, IPAddress[]>? dnsResolver)
    {
        var nodes = new List<XmlNode>();
        if (objectDataCm is not null)
        {
            nodes.Add(objectDataCm);
            CollectConnectionChildren(objectDataCm, nodes);
        }
        if (objectData is not null)
        {
            CollectConnectionChildren(objectData, nodes);
        }

        var endpointAttrs = new[]
        {
            "ServerURL", "URL", "ProxyURL", "ServiceDocumentUrl", "ServiceUrl", "Endpoint", "BaseUrl",
            "ServerName", "SmtpServer", "ProxyServer", "Server", "DataSource", "Host", "HostName"
        };
        var fileAttrs = new[] { "FileDsn", "SaveFile", "FileName" };
        var seen = new HashSet<XmlNode>();

        foreach (var node in nodes)
        {
            if (!seen.Add(node)) continue;
            if (!ReferenceEquals(node, objectDataCm))
            {
                var nestedCs = GetAttrOrDtsProp(node, "ConnectionString");
                if (!string.IsNullOrWhiteSpace(nestedCs))
                {
                    var v = ValidateConnectionStringPolicy(creationName, nestedCs!, dnsResolver);
                    if (v is not null) return v;
                }
            }
            foreach (var attrName in endpointAttrs)
            {
                var val = GetAttrOrDtsProp(node, attrName);
                if (!string.IsNullOrWhiteSpace(val))
                {
                    var v = ValidateEndpointPropertyValue(creationName, attrName, val!, dnsResolver);
                    if (v is not null) return v;
                }
            }
            foreach (var attrName in fileAttrs)
            {
                var val = GetAttrOrDtsProp(node, attrName);
                if (!string.IsNullOrWhiteSpace(val))
                {
                    var v = ValidatePolicyFilePath(val!, $"{creationName} {attrName}");
                    if (v is not null) return v;
                }
            }
        }
        return null;
    }

    private static void CollectConnectionChildren(XmlNode parent, List<XmlNode> output)
    {
        foreach (XmlNode child in parent.ChildNodes)
        {
            if (child.NodeType != XmlNodeType.Element) continue;
            var local = child.LocalName;
            if (string.Equals(local, "HttpConnection", StringComparison.OrdinalIgnoreCase)
                || string.Equals(local, "FtpConnection", StringComparison.OrdinalIgnoreCase)
                || string.Equals(local, "SmtpConnection", StringComparison.OrdinalIgnoreCase)
                || string.Equals(local, "WmiConnection", StringComparison.OrdinalIgnoreCase)
                || string.Equals(local, "ODataConnection", StringComparison.OrdinalIgnoreCase)
                || string.Equals(local, "ConnectionManager", StringComparison.OrdinalIgnoreCase)
                || local.EndsWith("Connection", StringComparison.OrdinalIgnoreCase))
            {
                output.Add(child);
                CollectConnectionChildren(child, output);
            }
        }
    }

    private (string Code, string Message)? ValidateConnectionStringPolicy(
        string upperCreationName,
        string rawCs,
        Func<string, IPAddress[]>? dnsResolver)
    {
        if (upperCreationName == "MULTIFILE" || upperCreationName.StartsWith("MULTIFILE:", StringComparison.Ordinal))
        {
            foreach (var p in rawCs.Split('|', StringSplitOptions.RemoveEmptyEntries))
            {
                var seg = p.Trim();
                if (seg.Length == 0) continue;
                var v = ValidatePolicyFilePath(seg, "MULTIFILE connection");
                if (v is not null) return v;
            }
            return null;
        }

        if (upperCreationName is "FILE" or "FLATFILE"
            || upperCreationName.StartsWith("FILE:", StringComparison.Ordinal)
            || upperCreationName.StartsWith("FLATFILE:", StringComparison.Ordinal))
        {
            return ValidatePolicyFilePath(rawCs, $"{upperCreationName} connection");
        }

        var isFileBacked = IsFileBackedOleDbProvider(upperCreationName, rawCs);
        if (isFileBacked)
        {
            var filePaths = ExtractConnStrValues(rawCs, "Data Source", "DataSource", "DBQ", "File Name", "FileName", "AttachDbFilename", "Initial File Name", "FILEDSN", "SAVEFILE");
            foreach (var fp in filePaths)
            {
                var v = ValidatePolicyFilePath(fp, "File-backed OLE DB/Excel connection");
                if (v is not null) return v;
            }
        }
        else
        {
            var extraFiles = ExtractConnStrValues(rawCs, "DBQ", "File Name", "FileName", "AttachDbFilename", "Initial File Name", "FILEDSN", "SAVEFILE");
            foreach (var fp in extraFiles)
            {
                var v = ValidatePolicyFilePath(fp, $"{upperCreationName} connection file path");
                if (v is not null) return v;
            }
        }

        var trimmed = rawCs.Trim();
        var isWmi = upperCreationName == "WMI" || upperCreationName.StartsWith("WMI:", StringComparison.Ordinal);

        var urlVals = ExtractConnStrValues(rawCs, "ServerURL", "URL", "Uri", "Endpoint", "BaseUrl", "ServiceUrl", "Service Document Url", "ServiceDocumentUrl", "ProxyURL");
        foreach (var url in urlVals)
        {
            var v = ValidateUrlOrFilePath(url, $"{upperCreationName} connection URL", dnsResolver);
            if (v is not null) return v;
        }
        if (urlVals.Count == 0 && LooksLikeNetworkUri(trimmed))
        {
            return ValidateUrlOrFilePath(trimmed, $"{upperCreationName} connection URL", dnsResolver);
        }

        var hostKeys = isFileBacked
            ? new[] { "Server", "Address", "Addr", "Network Address", "Host", "HostName", "ServerName", "SmtpServer", "SqlServerName", "Failover Partner", "FailoverPartner", "MirrorServer", "ProxyServer", "ProxyHost" }
            : new[] { "Data Source", "DataSource", "Server", "Address", "Addr", "Network Address", "Host", "HostName", "ServerName", "SmtpServer", "SqlServerName", "Failover Partner", "FailoverPartner", "MirrorServer", "ProxyServer", "ProxyHost" };
        var hostVals = ExtractConnStrValues(rawCs, hostKeys);
        foreach (var rawHost in hostVals)
        {
            if (LooksLikeNetworkUri(rawHost))
            {
                var v = ValidateUrlOrFilePath(rawHost, $"{upperCreationName} connection endpoint", dnsResolver);
                if (v is not null) return v;
                continue;
            }
            if (!isWmi && IsUncPath(rawHost) && HasUncShareComponent(rawHost))
            {
                var v = ValidatePolicyFilePath(rawHost, $"{upperCreationName} UNC target");
                if (v is not null) return v;
            }
            if (TryExtractNetworkHost(rawHost, out var host))
            {
                var v = ValidateTargetHost(host, $"{upperCreationName} connection target", dnsResolver);
                if (v is not null) return v;
            }
        }

        if (hostVals.Count == 0 && urlVals.Count == 0 && !trimmed.Contains('=')
            && (upperCreationName is "SMTP" or "FTP" or "HTTP" or "MSOLAP"
                || upperCreationName.StartsWith("SMTP:", StringComparison.Ordinal)
                || upperCreationName.StartsWith("FTP:", StringComparison.Ordinal)
                || upperCreationName.StartsWith("HTTP:", StringComparison.Ordinal)
                || upperCreationName.StartsWith("MSOLAP:", StringComparison.Ordinal)
                || isWmi))
        {
            if (TryExtractNetworkHost(trimmed, out var bareHost))
            {
                var v = ValidateTargetHost(bareHost, $"{upperCreationName} connection target", dnsResolver);
                if (v is not null) return v;
            }
        }

        return null;
    }

    private (string Code, string Message)? ValidateTasksXmlPolicy(
        XmlDocument doc,
        HashSet<string> knownConnectionRefs,
        bool enforceFilePaths,
        bool hasNetworkPolicy,
        Func<string, IPAddress[]>? dnsResolver)
    {
        var fsNodes = doc.SelectNodes("//*[local-name()='FileSystemData']");
        if (fsNodes is not null)
        {
            foreach (XmlNode fs in fsNodes)
            {
                if (IsTruthyFlag(GetChildOrAttrOrDtsProp(fs, "TaskIsSourceVariable"))
                    || IsTruthyFlag(GetChildOrAttrOrDtsProp(fs, "TaskIsDestinationVariable"))
                    || IsTruthyFlag(GetChildOrAttrOrDtsProp(fs, "IsSourcePathVariable"))
                    || IsTruthyFlag(GetChildOrAttrOrDtsProp(fs, "IsDestinationPathVariable")))
                {
                    var v = DenyVariablePath("File System Task", enforceFilePaths, hasNetworkPolicy);
                    if (v is not null) return v;
                }
                foreach (var attr in new[] { "TaskSourcePath", "TaskDestinationPath" })
                {
                    var val = GetChildOrAttrOrDtsProp(fs, attr);
                    if (!string.IsNullOrWhiteSpace(val))
                    {
                        var v = ValidateTaskPathValue(val!, $"File System Task {attr}", knownConnectionRefs, enforceFilePaths, requireAll: false);
                        if (v is not null) return v;
                    }
                }
            }
        }

        var execPkgNodes = doc.SelectNodes("//*[local-name()='ExecutePackageTask']");
        if (execPkgNodes is not null)
        {
            foreach (XmlNode ept in execPkgNodes)
            {
                var useProjectRef = string.Equals(GetChildOrAttrOrDtsProp(ept, "UseProjectReference"), "True", StringComparison.OrdinalIgnoreCase);
                var pkgName = GetChildOrAttrOrDtsProp(ept, "PackageName");
                var location = GetChildOrAttrOrDtsProp(ept, "Location");
                if (!string.IsNullOrWhiteSpace(pkgName))
                {
                    var trimmed = pkgName!.Trim();
                    if (useProjectRef)
                    {
                        if (LooksLikeFileSystemPath(trimmed) || trimmed.Contains("..") || trimmed.Contains('\\') || trimmed.Contains('/') || trimmed.Contains(':'))
                            return ("POLICY_PATH_DENIED", $"Execute Package Task project reference '{trimmed}' contains forbidden path traversal.");
                    }
                    else if (string.IsNullOrWhiteSpace(location)
                        || location!.Contains("File", StringComparison.OrdinalIgnoreCase)
                        || LooksLikeFileSystemPath(trimmed))
                    {
                        var v = ValidatePolicyFilePath(trimmed, "Execute Package Task PackageName");
                        if (v is not null) return v;
                    }
                }
            }
        }

        var fefeNodes = doc.SelectNodes("//*[local-name()='FEFEProperty']");
        if (fefeNodes is not null)
        {
            foreach (XmlNode fefe in fefeNodes)
            {
                var folder = GetAttrLocalIgnoreCase(fefe, "Folder") ?? GetAttrLocalIgnoreCase(fefe, "Directory");
                if (!string.IsNullOrWhiteSpace(folder))
                {
                    var v = ValidatePolicyFilePath(folder!, "ForEach File Enumerator Directory");
                    if (v is not null) return v;
                }
                var fileSpec = GetAttrLocalIgnoreCase(fefe, "FileSpec");
                if (!string.IsNullOrWhiteSpace(fileSpec))
                {
                    var v = ValidateFileSpec(fileSpec!);
                    if (v is not null) return v;
                }
            }
        }

        var feeNodes = doc.SelectNodes("//*[local-name()='ForEachEnumerator']");
        if (feeNodes is not null)
        {
            foreach (XmlNode fee in feeNodes)
            {
                var feeCn = GetAttrOrDtsProp(fee, "CreationName");
                var isFileEnum = (feeCn?.Contains("ForEachFileEnumerator", StringComparison.OrdinalIgnoreCase) ?? false)
                    || fee.SelectSingleNode(".//*[local-name()='ForEachFileEnumeratorProperties' or local-name()='FEFEProperty']") is not null;
                if (!isFileEnum) continue;

                var v = ValidateTaskExpressions(
                    fee.SelectNodes("./*[local-name()='PropertyExpression']"),
                    new[] { "Directory", "Folder", "FileSpec" },
                    "ForEach File Enumerator",
                    knownConnectionRefs,
                    enforceFilePaths,
                    hasNetworkPolicy,
                    dnsResolver,
                    requireLiteralFileCheck: true);
                if (v is not null) return v;
            }
        }

        var xmlTaskNodes = doc.SelectNodes("//*[local-name()='XMLTaskData']");
        if (xmlTaskNodes is not null)
        {
            foreach (XmlNode xt in xmlTaskNodes)
            {
                if (HasVariableTypeAttr(xt, "SourceType", "DestinationType", "SecondOperandType", "DiffGramDestinationType"))
                {
                    var v = DenyVariablePath("XML Task", enforceFilePaths, hasNetworkPolicy);
                    if (v is not null) return v;
                }
                var sourceType = GetChildOrAttrOrDtsProp(xt, "SourceType");
                var secondType = GetChildOrAttrOrDtsProp(xt, "SecondOperandType");
                foreach (var attr in new[] { "Source", "Destination", "SecondOperand", "DiffGramDestination" })
                {
                    if (attr == "Source" && string.Equals(sourceType, "DirectInput", StringComparison.OrdinalIgnoreCase)) continue;
                    if (attr == "SecondOperand" && string.Equals(secondType, "DirectInput", StringComparison.OrdinalIgnoreCase)) continue;
                    var val = GetChildOrAttrOrDtsProp(xt, attr);
                    if (!string.IsNullOrWhiteSpace(val))
                    {
                        var v = ValidateTaskPathValue(val!, $"XML Task {attr}", knownConnectionRefs, enforceFilePaths, requireAll: false);
                        if (v is not null) return v;
                    }
                }
            }
        }

        var bulkNodes = doc.SelectNodes("//*[local-name()='BulkInsertTaskData']");
        if (bulkNodes is not null)
        {
            foreach (XmlNode bt in bulkNodes)
            {
                foreach (var attr in new[] { "FormatFile", "DataFile", "SourceFile" })
                {
                    var val = GetChildOrAttrOrDtsProp(bt, attr);
                    if (!string.IsNullOrWhiteSpace(val))
                    {
                        var v = ValidatePolicyFilePath(val!, $"Bulk Insert Task {attr}");
                        if (v is not null) return v;
                    }
                }
            }
        }

        var ftpNodes = doc.SelectNodes("//*[local-name()='FtpData']");
        if (ftpNodes is not null)
        {
            foreach (XmlNode ftp in ftpNodes)
            {
                if (IsTruthyFlag(GetChildOrAttrOrDtsProp(ftp, "IsLocalPathVariable")))
                {
                    var v = DenyVariablePath("FTP Task LocalPath", enforceFilePaths, hasNetworkPolicy);
                    if (v is not null) return v;
                }
                var localPath = GetChildOrAttrOrDtsProp(ftp, "LocalPath");
                if (!string.IsNullOrWhiteSpace(localPath))
                {
                    var v = ValidateTaskPathValue(localPath!, "FTP Task LocalPath", knownConnectionRefs, enforceFilePaths, requireAll: false);
                    if (v is not null) return v;
                }
                var remotePath = GetChildOrAttrOrDtsProp(ftp, "RemotePath");
                if (!string.IsNullOrWhiteSpace(remotePath) && IsUncPath(remotePath!))
                {
                    var v = ValidatePolicyFilePath(remotePath!, "FTP Task RemotePath");
                    if (v is not null) return v;
                }
            }
        }

        var wsNodes = doc.SelectNodes("//*[local-name()='WSTaskData']");
        if (wsNodes is not null)
        {
            foreach (XmlNode ws in wsNodes)
            {
                if (string.Equals(GetChildOrAttrOrDtsProp(ws, "OutputType"), "Variable", StringComparison.OrdinalIgnoreCase))
                {
                    var v = DenyVariablePath("Web Service Task OutputLocation", enforceFilePaths, hasNetworkPolicy);
                    if (v is not null) return v;
                }
                var wsdlFile = GetChildOrAttrOrDtsProp(ws, "WSDLFile");
                if (!string.IsNullOrWhiteSpace(wsdlFile))
                {
                    var v = ValidateUrlOrFilePath(wsdlFile!, "Web Service Task WSDLFile", dnsResolver);
                    if (v is not null) return v;
                }
                var outputLoc = GetChildOrAttrOrDtsProp(ws, "OutputLocation");
                if (!string.IsNullOrWhiteSpace(outputLoc))
                {
                    var v = ValidateTaskPathValue(outputLoc!, "Web Service Task OutputLocation", knownConnectionRefs, enforceFilePaths, requireAll: false);
                    if (v is not null) return v;
                }
            }
        }

        var wmiNodes = doc.SelectNodes("//*[local-name()='WMIDataReaderTaskData' or local-name()='WMIEventWatcherTaskData']");
        if (wmiNodes is not null)
        {
            foreach (XmlNode wmi in wmiNodes)
            {
                var destType = GetChildOrAttrOrDtsProp(wmi, "DestinationType");
                var queryType = GetChildOrAttrOrDtsProp(wmi, "WqlQuerySourceType");
                if (string.Equals(destType, "Variable", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(queryType, "Variable", StringComparison.OrdinalIgnoreCase))
                {
                    var v = DenyVariablePath("WMI Task", enforceFilePaths, hasNetworkPolicy);
                    if (v is not null) return v;
                }
                if (!string.Equals(destType, "DirectInput", StringComparison.OrdinalIgnoreCase))
                {
                    var dest = GetChildOrAttrOrDtsProp(wmi, "Destination");
                    if (!string.IsNullOrWhiteSpace(dest))
                    {
                        var v = ValidateTaskPathValue(dest!, "WMI Task Destination", knownConnectionRefs, enforceFilePaths, requireAll: false);
                        if (v is not null) return v;
                    }
                }
                if (!string.Equals(queryType, "DirectInput", StringComparison.OrdinalIgnoreCase))
                {
                    var query = GetChildOrAttrOrDtsProp(wmi, "WqlQuerySource");
                    if (!string.IsNullOrWhiteSpace(query))
                    {
                        var v = ValidateTaskPathValue(query!, "WMI Task WqlQuerySource", knownConnectionRefs, enforceFilePaths, requireAll: false);
                        if (v is not null) return v;
                    }
                }
            }
        }

        var execNodes = doc.SelectNodes("//*[local-name()='Executable']");
        if (execNodes is not null)
        {
            foreach (XmlNode exec in execNodes)
            {
                var cn = GetAttrOrDtsProp(exec, "CreationName");
                var et = GetAttrOrDtsProp(exec, "ExecutableType");
                var isWmiTask = IsTaskMatch(cn, et, "WmiDataReaderTask") || IsTaskMatch(cn, et, "WmiEventWatcherTask")
                    || exec.SelectSingleNode("./*[local-name()='ObjectData']/*[local-name()='WMIDataReaderTaskData' or local-name()='WMIEventWatcherTaskData']") is not null;
                if (isWmiTask && !policy.AllowPrivateTargetHosts)
                {
                    var wmiData = exec.SelectSingleNode("./*[local-name()='ObjectData']/*[local-name()='WMIDataReaderTaskData' or local-name()='WMIEventWatcherTaskData']");
                    var wmiConnName = GetAttrLocalIgnoreCase(wmiData, "WmiConnectionName");
                    if (string.IsNullOrWhiteSpace(wmiConnName))
                        return ("SSRF_BLOCKED", "WMI Data Reader / Event Watcher Task targeting local host is blocked unless allowPrivateTargetHosts=true.");
                }

                var exprs = exec.SelectNodes("./*[local-name()='PropertyExpression']");
                if (exprs is null || exprs.Count == 0) continue;

                var checks = new (bool Match, string[] Props, string Label)[]
                {
                    (exec.SelectSingleNode("./*[local-name()='ObjectData']/*[local-name()='FileSystemData']") is not null || IsTaskMatch(cn, et, "FileSystemTask"),
                        new[] { "Source", "Destination", "TaskSourcePath", "TaskDestinationPath" }, "File System Task"),
                    (exec.SelectSingleNode("./*[local-name()='ObjectData']/*[local-name()='ExecutePackageTask']") is not null || IsTaskMatch(cn, et, "ExecutePackage"),
                        new[] { "PackageName", "Connection", "Location" }, "Execute Package Task"),
                    (exec.SelectSingleNode("./*[local-name()='ObjectData']/*[local-name()='XMLTaskData']") is not null || IsTaskMatch(cn, et, "XMLTask"),
                        new[] { "Source", "Destination", "SecondOperand", "DiffGramDestination" }, "XML Task"),
                    (exec.SelectSingleNode("./*[local-name()='ObjectData']/*[local-name()='BulkInsertTaskData']") is not null || IsTaskMatch(cn, et, "BulkInsertTask"),
                        new[] { "FormatFile", "DataFile", "SourceConnectionName" }, "Bulk Insert Task"),
                    (exec.SelectSingleNode("./*[local-name()='ObjectData']/*[local-name()='FtpData']") is not null || IsTaskMatch(cn, et, "FtpTask"),
                        new[] { "LocalPath", "RemotePath", "ConnectionName" }, "FTP Task"),
                    (exec.SelectSingleNode("./*[local-name()='ObjectData']/*[local-name()='WSTaskData']") is not null || IsTaskMatch(cn, et, "WebServiceTask"),
                        new[] { "WSDLFile", "OutputLocation", "HttpConnectionName" }, "Web Service Task"),
                    (isWmiTask,
                        new[] { "Destination", "WqlQuerySource", "WmiConnectionName" }, "WMI Task")
                };

                foreach (var (match, props, label) in checks)
                {
                    if (!match) continue;
                    var v = ValidateTaskExpressions(exprs, props, label, knownConnectionRefs, enforceFilePaths, hasNetworkPolicy, dnsResolver, requireLiteralFileCheck: false);
                    if (v is not null) return v;
                }
            }
        }

        return null;
    }

    private (string Code, string Message)? ValidateTaskExpressions(
        XmlNodeList? propExprs,
        string[] propNames,
        string taskLabel,
        HashSet<string> knownConnectionRefs,
        bool enforceFilePaths,
        bool hasNetworkPolicy,
        Func<string, IPAddress[]>? dnsResolver,
        bool requireLiteralFileCheck)
    {
        if (propExprs is null) return null;
        foreach (XmlNode expr in propExprs)
        {
            var propName = GetAttrLocalIgnoreCase(expr, "Name");
            if (string.IsNullOrWhiteSpace(propName)) continue;
            var matched = false;
            foreach (var p in propNames)
            {
                if (string.Equals(propName, p, StringComparison.OrdinalIgnoreCase)) { matched = true; break; }
            }
            if (!matched) continue;
            var exprText = expr.InnerText;
            if (string.IsNullOrWhiteSpace(exprText)) continue;

            var literal = TryExtractSimpleStringLiteral(exprText);
            if (!string.IsNullOrWhiteSpace(literal))
            {
                if (string.Equals(propName, "FileSpec", StringComparison.OrdinalIgnoreCase))
                {
                    var v = ValidateFileSpec(literal!);
                    if (v is not null) return v;
                }
                else if (string.Equals(propName, "WSDLFile", StringComparison.OrdinalIgnoreCase))
                {
                    var v = ValidateUrlOrFilePath(literal!, $"{taskLabel} '{propName}' expression", dnsResolver);
                    if (v is not null) return v;
                }
                else if (string.Equals(propName, "RemotePath", StringComparison.OrdinalIgnoreCase))
                {
                    if (IsUncPath(literal!))
                    {
                        var v = ValidatePolicyFilePath(literal!, $"{taskLabel} '{propName}' expression");
                        if (v is not null) return v;
                    }
                }
                else if (IsNetworkTaskPropertyName(propName!))
                {
                    if (LooksLikeNetworkUri(literal!.Trim()))
                    {
                        var v = ValidateUrlOrFilePath(literal!, $"{taskLabel} '{propName}' expression", dnsResolver);
                        if (v is not null) return v;
                    }
                    else if (LooksLikeFileSystemPath(literal!))
                    {
                        var v = ValidatePolicyFilePath(literal!, $"{taskLabel} '{propName}' expression");
                        if (v is not null) return v;
                    }
                }
                else
                {
                    var v = ValidateTaskPathValue(literal!, $"{taskLabel} '{propName}' expression", knownConnectionRefs, enforceFilePaths, requireLiteralFileCheck);
                    if (v is not null) return v;
                }
                continue;
            }

            if (IsNetworkTaskPropertyName(propName!) && hasNetworkPolicy)
                return ("SSRF_BLOCKED", $"Dynamic or un-evaluable {taskLabel} '{propName}' expression is blocked by host SSRF policy.");
            if (enforceFilePaths)
                return ("POLICY_PATH_DENIED", $"Dynamic or un-evaluable {taskLabel} '{propName}' expression is blocked by host file policy.");
            if (hasNetworkPolicy)
                return ("SSRF_BLOCKED", $"Dynamic or un-evaluable {taskLabel} '{propName}' expression is blocked by host SSRF policy.");
        }
        return null;
    }

    private (string Code, string Message)? ValidateEndpointPropertyValue(
        string creationName,
        string propName,
        string value,
        Func<string, IPAddress[]>? dnsResolver)
    {
        var trimmed = value.Trim();
        if (trimmed.Length == 0) return null;

        if (LooksLikeNetworkUri(trimmed))
            return ValidateUrlOrFilePath(trimmed, $"{creationName} {propName}", dnsResolver);

        var isWmi = creationName == "WMI" || creationName.StartsWith("WMI:", StringComparison.Ordinal);
        if (!isWmi && (IsUncPath(trimmed) || (trimmed.Length >= 2 && char.IsLetter(trimmed[0]) && trimmed[1] == ':')))
        {
            var v = ValidatePolicyFilePath(trimmed, $"{creationName} {propName}");
            if (v is not null) return v;
            if (trimmed.Length >= 2 && char.IsLetter(trimmed[0]) && trimmed[1] == ':')
                return null;
        }

        if (TryExtractNetworkHost(trimmed, out var host))
            return ValidateTargetHost(host, $"{creationName} {propName}", dnsResolver);

        if (string.Equals(propName, "ServerURL", StringComparison.OrdinalIgnoreCase)
            || string.Equals(propName, "URL", StringComparison.OrdinalIgnoreCase)
            || string.Equals(propName, "ProxyURL", StringComparison.OrdinalIgnoreCase))
        {
            return ValidateUrlOrFilePath(trimmed, $"{creationName} {propName}", dnsResolver);
        }
        return null;
    }

    private (string Code, string Message)? ValidateUrlOrFilePath(string value, string label, Func<string, IPAddress[]>? dnsResolver)
    {
        var trimmed = value.Trim();
        if (trimmed.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
            || trimmed.StartsWith("https://", StringComparison.OrdinalIgnoreCase)
            || trimmed.StartsWith("ftp://", StringComparison.OrdinalIgnoreCase)
            || trimmed.StartsWith("ftps://", StringComparison.OrdinalIgnoreCase)
            || trimmed.StartsWith("sftp://", StringComparison.OrdinalIgnoreCase))
        {
            if (!Uri.TryCreate(trimmed, UriKind.Absolute, out var uri) || string.IsNullOrWhiteSpace(uri.Host))
                return ("SSRF_BLOCKED", $"{label} contains an invalid or unparseable URI.");
            return ValidateTargetHost(uri.Host, label, dnsResolver);
        }
        if (trimmed.StartsWith("file://", StringComparison.OrdinalIgnoreCase))
        {
            if (Uri.TryCreate(trimmed, UriKind.Absolute, out var fileUri) && !string.IsNullOrWhiteSpace(fileUri.LocalPath))
                return ValidatePolicyFilePath(fileUri.LocalPath, label);
            return ("POLICY_PATH_DENIED", $"{label} contains an invalid file:// URI.");
        }
        return ValidatePolicyFilePath(trimmed, label);
    }

    private (string Code, string Message)? ValidateTaskPathValue(
        string val,
        string label,
        HashSet<string> knownConnectionRefs,
        bool enforceFilePaths,
        bool requireAll)
    {
        var trimmed = val.Trim();
        if (trimmed.Length == 0) return null;
        if (requireAll || LooksLikeFileSystemPath(trimmed))
            return ValidatePolicyFilePath(trimmed, label);
        if (enforceFilePaths && !knownConnectionRefs.Contains(trimmed) && !Guid.TryParse(trimmed, out _))
            return ValidatePolicyFilePath(trimmed, label);
        return null;
    }

    private (string Code, string Message)? ValidatePolicyFilePath(string candidatePath, string label)
    {
        var trimmed = (candidatePath ?? string.Empty).Trim();
        if (IsUncPath(trimmed) && !policy.AllowPrivateTargetHosts)
            return ("SSRF_BLOCKED", $"{label} UNC network path is blocked unless allowPrivateTargetHosts=true.");
        if (!policy.TryValidateContainedPath(trimmed, out _, out var reason))
            return ("POLICY_PATH_DENIED", $"{label} path denied by host policy: {reason}");
        return null;
    }

    private (string Code, string Message)? ValidateTargetHost(string host, string label, Func<string, IPAddress[]>? dnsResolver)
    {
        var trimmed = (host ?? string.Empty).Trim();
        if (trimmed.Length == 0) return ("INVALID_CONNECTION", $"{label} target host is empty.");
        if (trimmed.StartsWith('[') && trimmed.EndsWith(']') && trimmed.Length > 2)
            trimmed = trimmed[1..^1];
        if (trimmed.Contains('%'))
            return ("SSRF_BLOCKED", $"{label} IPv6 zone/scope identifiers are forbidden by host SSRF policy.");

        var lower = trimmed.ToLowerInvariant();
        foreach (var blocked in policy.BlockedTargetHosts)
        {
            if (string.Equals(lower, blocked, StringComparison.OrdinalIgnoreCase)
                || lower.EndsWith("." + blocked, StringComparison.OrdinalIgnoreCase))
            {
                return ("SSRF_BLOCKED", $"{label} target host '{trimmed}' is blocked by host policy.");
            }
        }

        IPAddress[] addresses;
        if (IPAddress.TryParse(trimmed, out var literal))
        {
            addresses = [literal];
        }
        else if (dnsResolver is not null)
        {
            try { addresses = dnsResolver(trimmed); }
            catch (Exception ex) { return ("DNS_FAILED", $"DNS resolution failed for '{trimmed}': {ex.Message}"); }
        }
        else
        {
            // Avoid blocking HTTP request thread on arbitrary external DNS if literal host is obviously localhost;
            // otherwise resolve with Dns.GetHostAddresses.
            if (string.Equals(lower, "localhost", StringComparison.OrdinalIgnoreCase) || lower.EndsWith(".localhost", StringComparison.OrdinalIgnoreCase))
            {
                addresses = [IPAddress.Loopback];
            }
            else
            {
                try { addresses = Dns.GetHostAddresses(trimmed); }
                catch (Exception ex) { return ("DNS_FAILED", $"DNS resolution failed for '{trimmed}': {ex.Message}"); }
            }
        }

        if (addresses.Length == 0)
            return ("DNS_FAILED", $"DNS resolution returned no addresses for '{trimmed}'.");

        foreach (var raw in addresses)
        {
            if (!IsIpAllowed(raw, out var reason))
                return ("SSRF_BLOCKED", $"{label} blocked by host SSRF policy: {reason}");
        }
        return null;
    }

    private bool IsIpAllowed(IPAddress raw, out string? reason)
    {
        reason = null;
        if (raw.AddressFamily == AddressFamily.InterNetworkV6 && raw.ScopeId != 0)
        {
            reason = "IPv6 addresses with zone/scope IDs are forbidden.";
            return false;
        }
        var ip = raw.AddressFamily == AddressFamily.InterNetworkV6 && raw.IsIPv4MappedToIPv6 ? raw.MapToIPv4() : raw;
        var ipStr = ip.ToString();
        foreach (var blocked in policy.BlockedTargetHosts)
        {
            if (string.Equals(ipStr, blocked, StringComparison.OrdinalIgnoreCase))
            {
                reason = $"Target IP '{ipStr}' is blocked by host policy.";
                return false;
            }
        }

        if (ip.AddressFamily == AddressFamily.InterNetwork)
            return IsIpv4Allowed(ip.GetAddressBytes(), ipStr, out reason);

        if (ip.AddressFamily == AddressFamily.InterNetworkV6)
        {
            var b = ip.GetAddressBytes();
            if (b.SequenceEqual(AwsIpv6MetadataBytes))
            {
                reason = "AWS IPv6 metadata fd00:ec2::254 is blocked.";
                return false;
            }
            if (b.All(x => x == 0) || (b[0] == 0xFE && (b[1] & 0xC0) == 0x80) || b[0] == 0xFF)
            {
                reason = $"Reserved/link-local/multicast IPv6 '{ipStr}' is blocked.";
                return false;
            }
            if (TryExtractEmbeddedIpv4(b, out var embedded))
            {
                var embeddedIp = new IPAddress(embedded);
                if (!IsIpv4Allowed(embedded, embeddedIp.ToString(), out var embeddedReason))
                {
                    reason = $"IPv6 '{ipStr}' embeds blocked IPv4: {embeddedReason}";
                    return false;
                }
            }
            if (b[0] == 0x00 && b[1] == 0x64 && b[2] == 0xFF && b[3] == 0x9B && b[4] == 0x00 && b[5] == 0x01
                && !policy.AllowPrivateTargetHosts)
            {
                reason = $"Local-use NAT64 IPv6 '{ipStr}' is blocked unless allowPrivateTargetHosts=true.";
                return false;
            }
            if (!policy.AllowPrivateTargetHosts)
            {
                var isLoopback = b[15] == 1 && b.Take(15).All(x => x == 0);
                if (isLoopback || (b[0] & 0xFE) == 0xFC)
                {
                    reason = $"Private/loopback IPv6 '{ipStr}' is blocked unless allowPrivateTargetHosts=true.";
                    return false;
                }
            }
            return true;
        }
        reason = "Unsupported IP address family.";
        return false;
    }

    private bool IsIpv4Allowed(byte[] b, string label, out string? reason)
    {
        reason = null;
        if ((b[0] == 169 && b[1] == 254) || b[0] == 0 || b[0] >= 224)
        {
            reason = $"Link-local/metadata/reserved IP '{label}' is blocked.";
            return false;
        }
        if (!policy.AllowPrivateTargetHosts)
        {
            if (b[0] == 127 || b[0] == 10 || (b[0] == 172 && b[1] >= 16 && b[1] <= 31)
                || (b[0] == 192 && b[1] == 168) || (b[0] == 100 && b[1] >= 64 && b[1] <= 127))
            {
                reason = $"Private/loopback IP '{label}' is blocked unless allowPrivateTargetHosts=true.";
                return false;
            }
        }
        return true;
    }

    private static readonly byte[] AwsIpv6MetadataBytes = IPAddress.Parse("fd00:ec2::254").GetAddressBytes();

    private static bool TryExtractEmbeddedIpv4(byte[] b, out byte[] ipv4)
    {
        ipv4 = [];
        if (b.Length != 16) return false;
        var isNat64 = b[0] == 0x00 && b[1] == 0x64 && b[2] == 0xFF && b[3] == 0x9B && b.Skip(4).Take(8).All(x => x == 0);
        var isSiit = b.Take(8).All(x => x == 0) && b[8] == 0xFF && b[9] == 0xFF && b[10] == 0 && b[11] == 0;
        var isMapped = b.Take(10).All(x => x == 0) && b[10] == 0xFF && b[11] == 0xFF;
        var isCompat = b.Take(12).All(x => x == 0) && !(b[12] == 0 && b[13] == 0 && b[14] == 0 && (b[15] == 0 || b[15] == 1));
        if (!isNat64 && !isSiit && !isMapped && !isCompat) return false;
        ipv4 = [b[12], b[13], b[14], b[15]];
        return true;
    }

    private static (string Code, string Message)? DenyVariablePath(string label, bool enforceFilePaths, bool hasNetworkPolicy)
    {
        if (enforceFilePaths) return ("POLICY_PATH_DENIED", $"{label} with variable-sourced path is blocked by host file policy.");
        if (hasNetworkPolicy) return ("SSRF_BLOCKED", $"{label} with variable-sourced path is blocked by host SSRF policy.");
        return null;
    }

    private static (string Code, string Message)? ValidateFileSpec(string fileSpec)
    {
        var spec = fileSpec.Trim();
        if (spec.Contains("..") || spec.Contains('\\') || spec.Contains('/') || spec.Contains(':') || RemotePolicyConfig.HasForbiddenPathPrefixOrChars(spec))
            return ("POLICY_PATH_DENIED", $"ForEach File Enumerator FileSpec '{spec}' contains forbidden traversal or rooted segments.");
        return null;
    }

    private static bool IsScriptComponentTypeName(string? val) =>
        !string.IsNullOrWhiteSpace(val)
        && (val!.Contains("ScriptComponent", StringComparison.OrdinalIgnoreCase)
            || val.Contains("4F885D04-B578-47B7-94A0-DE9C7DA25EE2", StringComparison.OrdinalIgnoreCase));

    private static bool IsTaskMatch(string? cn, string? et, string token) =>
        (cn?.Contains(token, StringComparison.OrdinalIgnoreCase) ?? false)
        || (et?.Contains(token, StringComparison.OrdinalIgnoreCase) ?? false);

    private static bool IsConnectionEndpointPropertyName(string? name) =>
        !string.IsNullOrWhiteSpace(name)
        && (name!.Equals("ConnectionString", StringComparison.OrdinalIgnoreCase)
            || name.Equals("ServerName", StringComparison.OrdinalIgnoreCase)
            || name.Equals("ServerURL", StringComparison.OrdinalIgnoreCase)
            || name.Equals("SmtpServer", StringComparison.OrdinalIgnoreCase)
            || name.Equals("URL", StringComparison.OrdinalIgnoreCase)
            || name.Equals("ProxyURL", StringComparison.OrdinalIgnoreCase)
            || name.Equals("ProxyServer", StringComparison.OrdinalIgnoreCase)
            || name.Equals("Service Document Url", StringComparison.OrdinalIgnoreCase)
            || name.Equals("DataSource", StringComparison.OrdinalIgnoreCase)
            || name.Equals("Server", StringComparison.OrdinalIgnoreCase));

    private static bool IsNetworkTaskPropertyName(string propName) =>
        propName.Equals("WSDLFile", StringComparison.OrdinalIgnoreCase)
        || propName.Equals("HttpConnectionName", StringComparison.OrdinalIgnoreCase)
        || propName.Equals("WmiConnectionName", StringComparison.OrdinalIgnoreCase)
        || propName.Equals("RemotePath", StringComparison.OrdinalIgnoreCase)
        || propName.Equals("ConnectionName", StringComparison.OrdinalIgnoreCase)
        || propName.Equals("Connection", StringComparison.OrdinalIgnoreCase)
        || propName.Equals("SourceConnectionName", StringComparison.OrdinalIgnoreCase);

    private static bool IsFileLikeConnectionManager(string upperCn, string? rawCs)
    {
        if (upperCn is "FILE" or "FLATFILE" or "MULTIFILE" or "EXCEL"
            || upperCn.StartsWith("FILE:", StringComparison.Ordinal)
            || upperCn.StartsWith("FLATFILE:", StringComparison.Ordinal)
            || upperCn.StartsWith("MULTIFILE:", StringComparison.Ordinal)
            || upperCn.StartsWith("EXCEL:", StringComparison.Ordinal))
            return true;
        return !string.IsNullOrWhiteSpace(rawCs) && IsFileBackedOleDbProvider(upperCn, rawCs!);
    }

    private static bool IsFileBackedOleDbProvider(string upperCn, string connStr)
    {
        if (upperCn == "EXCEL" || upperCn.StartsWith("EXCEL:", StringComparison.Ordinal)) return true;
        foreach (var provider in ExtractConnStrValues(connStr, "Provider"))
        {
            if (provider.Contains("ACE.OLEDB", StringComparison.OrdinalIgnoreCase)
                || provider.Contains("Jet.OLEDB", StringComparison.OrdinalIgnoreCase)
                || provider.Contains("VFPOLEDB", StringComparison.OrdinalIgnoreCase)
                || provider.Contains("SQLite", StringComparison.OrdinalIgnoreCase))
                return true;
        }
        return ExtractConnStrValues(connStr, "DBQ", "File Name", "FileName", "AttachDbFilename").Count > 0;
    }

    private static bool LooksLikeNetworkUri(string value) =>
        value.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
        || value.StartsWith("https://", StringComparison.OrdinalIgnoreCase)
        || value.StartsWith("ftp://", StringComparison.OrdinalIgnoreCase)
        || value.StartsWith("ftps://", StringComparison.OrdinalIgnoreCase)
        || value.StartsWith("sftp://", StringComparison.OrdinalIgnoreCase)
        || value.StartsWith("file://", StringComparison.OrdinalIgnoreCase);

    private static bool IsUncPath(string path) =>
        !string.IsNullOrEmpty(path) && path.Length >= 2 && !RemotePolicyConfig.HasForbiddenPathPrefixOrChars(path)
        && (path.StartsWith(@"\\", StringComparison.Ordinal) || path.StartsWith("//", StringComparison.Ordinal));

    private static bool HasUncShareComponent(string uncPath)
    {
        if (uncPath.Length <= 3) return false;
        var rest = uncPath[2..];
        var sep = rest.IndexOfAny(['\\', '/']);
        return sep > 0 && sep + 1 < rest.Length;
    }

    private static bool LooksLikeFileSystemPath(string value)
    {
        var trimmed = (value ?? string.Empty).Trim();
        if (trimmed.Length == 0) return false;
        if (RemotePolicyConfig.HasForbiddenPathPrefixOrChars(trimmed)) return true;
        if (trimmed.StartsWith('\\') || trimmed.StartsWith('/')) return true;
        if (trimmed.Length >= 2 && char.IsLetter(trimmed[0]) && trimmed[1] == ':') return true;
        if (trimmed.Contains('\\') || trimmed.Contains('/')) return true;
        if (trimmed is "." or ".." || trimmed.Contains("..")) return true;
        return false;
    }

    private static bool TryExtractNetworkHost(string rawDataSource, out string host)
    {
        host = string.Empty;
        var value = (rawDataSource ?? string.Empty).Trim().Trim('"', '\'');
        if (value.Length == 0) return false;

        if (value.StartsWith("lpc:", StringComparison.OrdinalIgnoreCase)
            || value.StartsWith("np:", StringComparison.OrdinalIgnoreCase)
            || value.StartsWith(@"\\", StringComparison.Ordinal))
        {
            if (value.StartsWith("np:", StringComparison.OrdinalIgnoreCase)) value = value[3..];
            if (value.StartsWith(@"\\", StringComparison.Ordinal))
            {
                var rest = value[2..];
                var slash = rest.IndexOf('\\');
                host = NormalizeLocalAlias(slash > 0 ? rest[..slash] : rest);
                return host.Length > 0;
            }
            if (value.StartsWith("lpc:", StringComparison.OrdinalIgnoreCase))
            {
                host = NormalizeLocalAlias(value[4..]);
                return host.Length > 0;
            }
            return false;
        }

        if (value is "." or @"\.") { host = "127.0.0.1"; return true; }
        if (value.StartsWith("tcp:", StringComparison.OrdinalIgnoreCase)) value = value[4..];
        var comma = value.IndexOf(',');
        if (comma > 0) value = value[..comma];
        var bs = value.IndexOf('\\');
        if (bs > 0) value = value[..bs];
        value = NormalizeLocalAlias(value.Trim());
        if (value.StartsWith('['))
        {
            var close = value.IndexOf(']');
            if (close > 1) value = value[1..close];
        }
        else
        {
            var fc = value.IndexOf(':');
            var lc = value.LastIndexOf(':');
            if (fc > 0 && fc == lc) value = value[..fc];
        }
        host = value.Trim();
        return host.Length > 0;
    }

    private static string NormalizeLocalAlias(string s)
    {
        var t = (s ?? string.Empty).Trim();
        return (t is "." or @"\." or @"\\."
            || t.Equals("(local)", StringComparison.OrdinalIgnoreCase)
            || t.StartsWith("(localdb)", StringComparison.OrdinalIgnoreCase))
            ? "127.0.0.1"
            : t;
    }

    private static List<string> ExtractConnStrValues(string connStr, params string[] keyNames)
    {
        var results = new List<string>();
        if (string.IsNullOrEmpty(connStr) || keyNames.Length == 0) return results;
        var current = new StringBuilder(connStr.Length);
        char? quote = null;
        var segments = new List<string>();
        for (var i = 0; i < connStr.Length; i++)
        {
            var ch = connStr[i];
            if (quote is not null)
            {
                current.Append(ch);
                if (ch == quote.Value)
                {
                    if (i + 1 < connStr.Length && connStr[i + 1] == quote.Value)
                        current.Append(connStr[++i]);
                    else
                        quote = null;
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

        foreach (var seg in segments)
        {
            var trimmed = seg.Trim();
            var eq = trimmed.IndexOf('=');
            if (eq <= 0) continue;
            var key = trimmed[..eq].Trim();
            foreach (var kn in keyNames)
            {
                if (string.Equals(key, kn, StringComparison.OrdinalIgnoreCase))
                {
                    var val = trimmed[(eq + 1)..].Trim();
                    if (val.Length >= 2 && ((val[0] == '"' && val[^1] == '"') || (val[0] == '\'' && val[^1] == '\'')))
                        val = val[1..^1].Replace($"{val[0]}{val[0]}", val[0].ToString()).Trim();
                    if (!string.IsNullOrWhiteSpace(val)) results.Add(val);
                    break;
                }
            }
        }
        return results;
    }

    internal static string? TryExtractSimpleStringLiteral(string? expr)
    {
        if (string.IsNullOrWhiteSpace(expr)) return null;
        var t = expr!.Trim();
        if (t.Length < 2 || t[0] != '"') return null;

        var sb = new StringBuilder(t.Length - 2);
        var pos = 1;
        while (pos < t.Length)
        {
            var c = t[pos++];
            if (c == '\0') return null;
            if (c == '"')
            {
                // Trailing content after closing quote means a compound expression (e.g. "a" + "b"); fail closed.
                return pos == t.Length ? sb.ToString() : null;
            }
            if (c == '\\')
            {
                if (pos >= t.Length) return null;
                var esc = t[pos++];
                switch (esc)
                {
                    case '"': sb.Append('"'); break;
                    case '\'': sb.Append('\''); break;
                    case '\\': sb.Append('\\'); break;
                    case '?': sb.Append('?'); break;
                    case 'n': sb.Append('\n'); break;
                    case 'r': sb.Append('\r'); break;
                    case 't': sb.Append('\t'); break;
                    case 'b': sb.Append('\b'); break;
                    case 'f': sb.Append('\f'); break;
                    case 'a': sb.Append('\a'); break;
                    case 'v': sb.Append('\v'); break;
                    case '0': return null; // Fail closed on NUL-byte escape smuggling.
                    case 'x':
                    case 'u':
                        if (pos + 4 <= t.Length && TryParseHex4(t, pos, out var codeUnit))
                        {
                            if (codeUnit == 0) return null;
                            sb.Append((char)codeUnit);
                            pos += 4;
                        }
                        else
                        {
                            return null;
                        }
                        break;
                    default:
                        return null;
                }
            }
            else
            {
                sb.Append(c);
            }
        }

        return null;
    }

    private static bool TryParseHex4(string text, int startIndex, out ushort value)
    {
        value = 0;
        for (var i = 0; i < 4; i++)
        {
            var ch = text[startIndex + i];
            int digit;
            if (ch >= '0' && ch <= '9') digit = ch - '0';
            else if (ch >= 'a' && ch <= 'f') digit = 10 + (ch - 'a');
            else if (ch >= 'A' && ch <= 'F') digit = 10 + (ch - 'A');
            else return false;
            value = (ushort)((value << 4) | digit);
        }
        return true;
    }

    private static bool IsTruthyFlag(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return false;
        var v = value!.Trim();
        return v.Equals("True", StringComparison.OrdinalIgnoreCase) || v == "1" || v == "-1";
    }

    private static bool HasVariableTypeAttr(XmlNode node, params string[] names)
    {
        foreach (var name in names)
        {
            if (string.Equals(GetChildOrAttrOrDtsProp(node, name), "Variable", StringComparison.OrdinalIgnoreCase))
                return true;
        }
        if (node.Attributes is not null)
        {
            foreach (XmlAttribute attr in node.Attributes)
            {
                if (attr.LocalName.EndsWith("Type", StringComparison.OrdinalIgnoreCase)
                    && string.Equals(attr.Value?.Trim(), "Variable", StringComparison.OrdinalIgnoreCase))
                    return true;
            }
        }
        return false;
    }

    private static void AddKnownRef(HashSet<string> set, string? value)
    {
        if (!string.IsNullOrWhiteSpace(value)) set.Add(value!.Trim());
    }

    private static string? GetAttrLocalIgnoreCase(XmlNode? node, string localName)
    {
        if (node?.Attributes is null) return null;
        foreach (XmlAttribute attr in node.Attributes)
        {
            if (string.Equals(attr.LocalName, localName, StringComparison.OrdinalIgnoreCase))
                return attr.Value;
        }
        return null;
    }

    private static string? GetAttrOrDtsProp(XmlNode? node, string name)
    {
        if (node is null) return null;
        var attr = GetAttrLocalIgnoreCase(node, name);
        if (!string.IsNullOrWhiteSpace(attr)) return attr;
        foreach (XmlNode child in node.ChildNodes)
        {
            if (!string.Equals(child.LocalName, "Property", StringComparison.OrdinalIgnoreCase)) continue;
            if (string.Equals(GetAttrLocalIgnoreCase(child, "Name"), name, StringComparison.OrdinalIgnoreCase))
            {
                var text = child.InnerText?.Trim();
                if (!string.IsNullOrWhiteSpace(text)) return text;
            }
        }
        return null;
    }

    private static string? GetChildOrAttrOrDtsProp(XmlNode? node, string name)
    {
        if (node is null) return null;
        var val = GetAttrOrDtsProp(node, name);
        if (!string.IsNullOrWhiteSpace(val)) return val;
        foreach (XmlNode child in node.ChildNodes)
        {
            if (string.Equals(child.LocalName, name, StringComparison.OrdinalIgnoreCase))
            {
                var text = child.InnerText?.Trim();
                if (!string.IsNullOrWhiteSpace(text)) return text;
            }
        }
        return null;
    }

    private void CompleteSessionAndScheduleEviction(RemoteAppSessionEntry entry, RemoteAppSessionAwaitOutcome outcome)
    {
        entry.CompletedAtUtc = timeProvider.GetUtcNow();
        Interlocked.Exchange(ref entry.State, StateCompleted);
        entry.Completion.TrySetResult(outcome);

        // H-45: Evict completed sessions that are never awaited so the 16 session slots and up to 16 MiB UpdatedXml payloads cannot leak permanently.
        if (sessions.ContainsKey(entry.SessionId))
        {
            var cleanupTimer = timeProvider.CreateTimer(
                static state =>
                {
                    var tuple = ((RemoteAppSessionService Service, string Id, RemoteAppSessionEntry Entry))state!;
                    tuple.Service.OnCompletedRetentionElapsed(tuple.Id, tuple.Entry);
                },
                (this, entry.SessionId, entry),
                completedRetentionTtl,
                Timeout.InfiniteTimeSpan);
            entry.AttachCompletionCleanupTimer(cleanupTimer);
        }
    }

    private void OnCompletedRetentionElapsed(string sessionId, RemoteAppSessionEntry entry)
    {
        if (sessions.TryRemove(sessionId, out var removed))
        {
            audit.Record("remoteapp.session.evicted", "ok", clientThumbprint: removed.ClientThumbprint, reason: "Evicted un-awaited completed RemoteApp session after retention TTL.");
            removed.Dispose();
        }
        else
        {
            entry.Dispose();
        }
    }

    private void PurgeExpiredSessions()
    {
        var now = timeProvider.GetUtcNow();
        foreach (var kv in sessions)
        {
            var entry = kv.Value;
            var state = Volatile.Read(ref entry.State);
            if (state == StatePending && now >= entry.ExpiresAtUtc)
            {
                if (Interlocked.CompareExchange(ref entry.State, StateExpiredOrCancelled, StatePending) == StatePending)
                {
                    entry.Completion.TrySetResult(new RemoteAppSessionAwaitOutcome(false, 410, "SESSION_EXPIRED", "RemoteApp session expired."));
                    RemoveAndDispose(kv.Key, entry);
                }
            }
            else if (state is StateCompleted or StateExpiredOrCancelled
                && entry.CompletedAtUtc.HasValue
                && now >= entry.CompletedAtUtc.Value + completedRetentionTtl)
            {
                RemoveAndDispose(kv.Key, entry);
            }
            else if (state == StateClaimed
                && entry.ClaimedAtUtc.HasValue
                && now >= entry.ClaimedAtUtc.Value + claimedMaxDuration)
            {
                if (Interlocked.CompareExchange(ref entry.State, StateExpiredOrCancelled, StateClaimed) == StateClaimed)
                {
                    entry.Completion.TrySetResult(new RemoteAppSessionAwaitOutcome(false, 408, "TIMEOUT", "RemoteApp session exceeded maximum active duration."));
                    RemoveAndDispose(kv.Key, entry);
                }
            }
        }
    }

    private void RemoveAndDispose(string sessionId, RemoteAppSessionEntry entry)
    {
        if (sessions.TryRemove(sessionId, out var removed))
            removed.Dispose();
        else
            entry.Dispose();
    }

    private static string GenerateOpaqueSessionId()
    {
        var bytes = RandomNumberGenerator.GetBytes(24); // 192 bits
        try
        {
            return Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');
        }
        finally
        {
            CryptographicOperations.ZeroMemory(bytes);
        }
    }

    private static IReadOnlyList<string>? ExtractStringList(Dictionary<string, object?> map, string key)
    {
        if (!map.TryGetValue(key, out var raw) || raw is not List<object?> list || list.Count == 0)
            return null;
        var outList = new List<string>(list.Count);
        foreach (var item in list)
        {
            if (item is string s) outList.Add(s);
        }
        return outList.Count > 0 ? outList : null;
    }

    private static async Task WritePipeErrorAsync(Stream stream, string code, string message, CancellationToken ct)
    {
        var bytes = RemoteProtocolV2.EncodeMap(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["ok"] = false,
            ["code"] = code,
            ["message"] = message
        });
        await WriteLengthPrefixedAsync(stream, bytes, ct).ConfigureAwait(false);
    }

    internal static async Task WriteLengthPrefixedAsync(Stream stream, byte[] payload, CancellationToken ct)
    {
        var lenBuf = new byte[4];
        BinaryPrimitives.WriteUInt32LittleEndian(lenBuf, (uint)payload.Length);
        await stream.WriteAsync(lenBuf, ct).ConfigureAwait(false);
        if (payload.Length > 0)
            await stream.WriteAsync(payload, ct).ConfigureAwait(false);
        await stream.FlushAsync(ct).ConfigureAwait(false);
    }

    internal static async Task<byte[]?> ReadLengthPrefixedAsync(Stream stream, int maxBytes, CancellationToken ct)
    {
        var lenBuf = new byte[4];
        var gotLen = await ReadExactOrEofAsync(stream, lenBuf, ct).ConfigureAwait(false);
        if (gotLen == 0) return null;
        if (gotLen < 4) throw new InvalidDataException("Truncated Named Pipe header.");
        var len = BinaryPrimitives.ReadUInt32LittleEndian(lenBuf);
        if (len == 0 || len > (uint)maxBytes) throw new InvalidDataException("Named Pipe payload length out of bounds.");
        var payload = new byte[len];
        var got = await ReadExactOrEofAsync(stream, payload, ct).ConfigureAwait(false);
        if (got < payload.Length)
        {
            CryptographicOperations.ZeroMemory(payload);
            throw new InvalidDataException("Truncated Named Pipe payload.");
        }
        return payload;
    }

    private static async Task<int> ReadExactOrEofAsync(Stream stream, byte[] buffer, CancellationToken ct)
    {
        var total = 0;
        while (total < buffer.Length)
        {
            var n = await stream.ReadAsync(buffer.AsMemory(total, buffer.Length - total), ct).ConfigureAwait(false);
            if (n == 0) break;
            total += n;
        }
        return total;
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref disposed, 1) != 0) return;
        if (pipeLoopCts is not null)
        {
            try { await pipeLoopCts.CancelAsync().ConfigureAwait(false); } catch { }
        }
        if (pipeLoopTask is not null)
        {
            try { await pipeLoopTask.WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false); } catch { }
        }
        pipeLoopCts?.Dispose();
        foreach (var kv in sessions)
        {
            if (sessions.TryRemove(kv.Key, out var entry))
            {
                entry.Completion.TrySetResult(new RemoteAppSessionAwaitOutcome(false, 503, "HOST_STOPPING", "Remote host is shutting down."));
                entry.Dispose();
            }
        }
    }

    private PipeTimeoutScope CreateTimeoutScope(CancellationToken outerCt, TimeSpan timeout)
    {
        var cts = CancellationTokenSource.CreateLinkedTokenSource(outerCt);
        ITimer? timer = null;
        if (timeout != Timeout.InfiniteTimeSpan)
        {
            if (timeout <= TimeSpan.Zero)
            {
                cts.Cancel();
            }
            else
            {
                timer = timeProvider.CreateTimer(
                    static state =>
                    {
                        var target = (CancellationTokenSource)state!;
                        try { target.Cancel(); } catch (ObjectDisposedException) { }
                    },
                    cts,
                    timeout,
                    Timeout.InfiniteTimeSpan);
            }
        }
        return new PipeTimeoutScope(cts, timer);
    }

    private readonly struct PipeTimeoutScope(CancellationTokenSource cts, ITimer? timer) : IDisposable
    {
        public CancellationToken Token => cts.Token;

        public void Dispose()
        {
            timer?.Dispose();
            cts.Dispose();
        }
    }

    private sealed class RemoteAppSessionEntry : IDisposable
    {
        private readonly object payloadGate = new();
        private readonly CancellationTokenSource sessionLifetimeCts = new();
        private byte[]? packageXmlUtf8;
        private byte[]? packagePasswordUtf8;
        private ITimer? expiryTimer;
        private ITimer? completionCleanupTimer;
        private bool entryDisposed;

        public RemoteAppSessionEntry(
            string sessionId,
            string clientThumbprint,
            string expectedUserSid,
            DateTimeOffset expiresAtUtc,
            string targetKind,
            string targetBand,
            byte[] packageXmlUtf8,
            byte[]? packagePasswordUtf8,
            string? taskId,
            string? taskRefId,
            string? taskName,
            string? componentId,
            string? componentName,
            bool allowUserKey)
        {
            SessionId = sessionId;
            ClientThumbprint = clientThumbprint;
            ExpectedUserSid = expectedUserSid;
            ExpiresAtUtc = expiresAtUtc;
            TargetKind = targetKind;
            TargetBand = targetBand;
            this.packageXmlUtf8 = packageXmlUtf8;
            this.packagePasswordUtf8 = packagePasswordUtf8;
            TaskId = taskId;
            TaskRefId = taskRefId;
            TaskName = taskName;
            ComponentId = componentId;
            ComponentName = componentName;
            AllowUserKey = allowUserKey;
        }

        public string SessionId { get; }
        public string ClientThumbprint { get; }
        public string ExpectedUserSid { get; }
        public DateTimeOffset ExpiresAtUtc { get; }
        public DateTimeOffset? ClaimedAtUtc { get; set; }
        public DateTimeOffset? CompletedAtUtc { get; set; }
        public string TargetKind { get; }
        public string TargetBand { get; }
        public string? TaskId { get; }
        public string? TaskRefId { get; }
        public string? TaskName { get; }
        public string? ComponentId { get; }
        public string? ComponentName { get; }
        public bool AllowUserKey { get; }
        public int State;
        public TaskCompletionSource<RemoteAppSessionAwaitOutcome> Completion { get; } =
            new(TaskCreationOptions.RunContinuationsAsynchronously);

        public CancellationTokenSource? TryCreateLinkedPipeCts(CancellationToken outerCt)
        {
            lock (payloadGate)
            {
                if (entryDisposed) return null;
                return CancellationTokenSource.CreateLinkedTokenSource(outerCt, sessionLifetimeCts.Token);
            }
        }

        public (string? PackageXml, string? PackagePassword) TakeAndZeroSensitivePayload()
        {
            lock (payloadGate)
            {
                if (packageXmlUtf8 is null) return (null, null);
                var xmlBytes = packageXmlUtf8;
                var pwdBytes = packagePasswordUtf8;
                packageXmlUtf8 = null;
                packagePasswordUtf8 = null;
                try
                {
                    var xml = Encoding.UTF8.GetString(xmlBytes);
                    var pwd = pwdBytes is not null ? Encoding.UTF8.GetString(pwdBytes) : null;
                    return (xml, pwd);
                }
                finally
                {
                    CryptographicOperations.ZeroMemory(xmlBytes);
                    if (pwdBytes is not null) CryptographicOperations.ZeroMemory(pwdBytes);
                }
            }
        }

        public void AttachExpiryTimer(ITimer timer)
        {
            lock (payloadGate)
            {
                if (entryDisposed || Volatile.Read(ref State) != StatePending)
                {
                    timer.Dispose();
                    return;
                }
                expiryTimer?.Dispose();
                expiryTimer = timer;
            }
        }

        public void AttachCompletionCleanupTimer(ITimer timer)
        {
            lock (payloadGate)
            {
                if (entryDisposed)
                {
                    timer.Dispose();
                    return;
                }
                completionCleanupTimer?.Dispose();
                completionCleanupTimer = timer;
            }
        }

        public void CancelExpiryTimer()
        {
            ITimer? toDispose;
            lock (payloadGate)
            {
                toDispose = expiryTimer;
                expiryTimer = null;
            }
            toDispose?.Dispose();
        }

        public void Dispose()
        {
            ITimer? toDisposeExpiry;
            ITimer? toDisposeCleanup;
            var shouldDisposeLifetimeCts = false;
            lock (payloadGate)
            {
                if (!entryDisposed)
                {
                    entryDisposed = true;
                    shouldDisposeLifetimeCts = true;
                }
                toDisposeExpiry = expiryTimer;
                expiryTimer = null;
                toDisposeCleanup = completionCleanupTimer;
                completionCleanupTimer = null;
                if (packageXmlUtf8 is not null)
                {
                    CryptographicOperations.ZeroMemory(packageXmlUtf8);
                    packageXmlUtf8 = null;
                }
                if (packagePasswordUtf8 is not null)
                {
                    CryptographicOperations.ZeroMemory(packagePasswordUtf8);
                    packagePasswordUtf8 = null;
                }
            }
            toDisposeExpiry?.Dispose();
            toDisposeCleanup?.Dispose();
            if (shouldDisposeLifetimeCts)
            {
                try { sessionLifetimeCts.Cancel(); } catch (ObjectDisposedException) { }
                sessionLifetimeCts.Dispose();
            }
        }
    }
}
