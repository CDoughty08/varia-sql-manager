using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.IO.Pipes;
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
    string? PackagePassword = null);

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
        TimeSpan? completedRetentionTtl = null)
    {
        this.policy = policy ?? throw new ArgumentNullException(nameof(policy));
        this.audit = audit ?? throw new ArgumentNullException(nameof(audit));
        this.envProbe = envProbe ?? CapabilityProber.DefaultHostEnvironmentProbe.Instance;
        this.timeProvider = timeProvider ?? TimeProvider.System;
        this.pipeName = string.IsNullOrWhiteSpace(pipeName) ? DefaultPipeName : pipeName.Trim();
        this.sessionTtl = sessionTtl ?? DefaultSessionTtl;
        this.completedRetentionTtl = completedRetentionTtl ?? DefaultCompletedRetentionTtl;
        claimedMaxDuration = TimeSpan.FromSeconds(Math.Max(60, policy.MaxRunDurationSeconds));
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
            return new RemoteAppSessionCreateOutcome(false, 403, "POLICY_WINFORMS_DISABLED", "Remote WinForms hosting is disabled by policy (allowRemoteWinForms=false).");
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

        if (sessions.Count >= MaxActiveSessions)
        {
            CryptographicOperations.ZeroMemory(packageXmlUtf8);
            if (packagePasswordUtf8 is not null) CryptographicOperations.ZeroMemory(packagePasswordUtf8);
            return new RemoteAppSessionCreateOutcome(false, 429, "TOO_MANY_SESSIONS", "Maximum concurrent RemoteApp sessions reached.");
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
            request.ComponentName);

        if (!sessions.TryAdd(sessionId, entry))
        {
            entry.Dispose();
            return new RemoteAppSessionCreateOutcome(false, 500, "INTERNAL_ERROR", "Could not allocate session.");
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
            entry.Completion.TrySetResult(new RemoteAppSessionAwaitOutcome(false, 499, "CANCELLED", "RemoteApp await was cancelled by client."));
            return new RemoteAppSessionAwaitOutcome(false, 499, "CANCELLED", "RemoteApp await was cancelled by client.");
        }
        catch (OperationCanceledException)
        {
            Interlocked.Exchange(ref entry.State, StateExpiredOrCancelled);
            return new RemoteAppSessionAwaitOutcome(false, 408, "TIMEOUT", "Timed out waiting for the RemoteApp WinForms editor to complete.");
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
            claimBytes = await ReadLengthPrefixedAsync(pipeStream, 16 * 1024, ct).ConfigureAwait(false);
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
                await WritePipeErrorAsync(pipeStream, "INVALID_CLAIM", "Missing sessionId.", ct).ConfigureAwait(false);
                return new RemoteAppPipeClaimResult(false, "INVALID_CLAIM", "Missing sessionId.");
            }

            if (!sessions.TryGetValue(sessionId, out var entry))
            {
                await WritePipeErrorAsync(pipeStream, "SESSION_NOT_FOUND", "Session was not found.", ct).ConfigureAwait(false);
                return new RemoteAppPipeClaimResult(false, "SESSION_NOT_FOUND", "Session was not found.");
            }

            // CRITICAL SECURITY CHECK: Peer Windows SID MUST strictly match the exact user SID bound to the paired client cert!
            if (string.IsNullOrWhiteSpace(authenticatedPeerUserSid)
                || !string.Equals(authenticatedPeerUserSid.Trim(), entry.ExpectedUserSid, StringComparison.OrdinalIgnoreCase))
            {
                audit.Record(
                    "remoteapp.pipe.sid_mismatch",
                    "denied",
                    clientThumbprint: entry.ClientThumbprint,
                    reason: "Named Pipe peer Windows SID did not match the session's bound user SID.");
                await WritePipeErrorAsync(pipeStream, "SID_MISMATCH", "Peer Windows user SID does not match this RemoteApp session.", ct).ConfigureAwait(false);
                return new RemoteAppPipeClaimResult(false, "SID_MISMATCH", "Peer Windows user SID mismatch.");
            }

            // Enforce 60 s expiry BEFORE atomic claim!
            if (timeProvider.GetUtcNow() >= entry.ExpiresAtUtc)
            {
                Interlocked.CompareExchange(ref entry.State, StateExpiredOrCancelled, StatePending);
                entry.Completion.TrySetResult(new RemoteAppSessionAwaitOutcome(false, 410, "SESSION_EXPIRED", "RemoteApp session expired before claim."));
                RemoveAndDispose(sessionId, entry);
                await WritePipeErrorAsync(pipeStream, "SESSION_EXPIRED", "RemoteApp session has expired.", ct).ConfigureAwait(false);
                return new RemoteAppPipeClaimResult(false, "SESSION_EXPIRED", "Session expired.");
            }

            // Atomically single-use claim: Pending -> Claimed.
            if (Interlocked.CompareExchange(ref entry.State, StateClaimed, StatePending) != StatePending)
            {
                audit.Record("remoteapp.pipe.replay", "denied", clientThumbprint: entry.ClientThumbprint, reason: "Attempted replay of already-claimed RemoteApp sessionId.");
                await WritePipeErrorAsync(pipeStream, "SESSION_ALREADY_CLAIMED", "RemoteApp sessionId has already been claimed.", ct).ConfigureAwait(false);
                return new RemoteAppPipeClaimResult(false, "SESSION_ALREADY_CLAIMED", "Session already claimed.");
            }

            entry.CancelExpiryTimer();
            entry.ClaimedAtUtc = timeProvider.GetUtcNow();
            claimedEntry = entry;
            var (packageXml, packagePassword) = entry.TakeAndZeroSensitivePayload();
            if (packageXml is null)
            {
                await WritePipeErrorAsync(pipeStream, "SESSION_ALREADY_CLAIMED", "Session payload was already consumed.", ct).ConfigureAwait(false);
                return new RemoteAppPipeClaimResult(false, "SESSION_ALREADY_CLAIMED", "Session payload already consumed.");
            }

            var jobPayload = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["ok"] = true,
                ["sessionId"] = entry.SessionId,
                ["targetKind"] = entry.TargetKind,
                ["targetBand"] = entry.TargetBand,
                ["packageXml"] = packageXml,
                ["policy"] = BuildPipePolicyMap()
            };
            if (!string.IsNullOrEmpty(packagePassword)) jobPayload["packagePassword"] = packagePassword;
            if (entry.TaskId is not null) jobPayload["taskId"] = entry.TaskId;
            if (entry.TaskRefId is not null) jobPayload["taskRefId"] = entry.TaskRefId;
            if (entry.TaskName is not null) jobPayload["taskName"] = entry.TaskName;
            if (entry.ComponentId is not null) jobPayload["componentId"] = entry.ComponentId;
            if (entry.ComponentName is not null) jobPayload["componentName"] = entry.ComponentName;

            jobBytes = RemoteProtocolV2.EncodeMap(jobPayload, zeroBuffer: true);
            await WriteLengthPrefixedAsync(pipeStream, jobBytes, ct).ConfigureAwait(false);
            CryptographicOperations.ZeroMemory(jobBytes);
            jobBytes = null;

            // Wait for Varia.SsisHost.exe to return the WinForms OK/Cancel outcome over the same pipe.
            resultBytes = await ReadLengthPrefixedAsync(pipeStream, MaxPackageXmlBytes + 256 * 1024, ct).ConfigureAwait(false);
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
                var msg = resMap.TryGetValue("message", out var m) ? m as string : "RemoteApp WinForms editor failed.";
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
                    }, ct);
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

    private (string Code, string Message)? ValidateRemoteAppPackageXmlPolicy(byte[] packageXmlUtf8)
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

        // Gate ExecuteProcessTask and ScriptTask / ScriptComponent server-side before allocating an RDS session.
        var execNodes = doc.SelectNodes("//*[@*[local-name()='CreationName' or local-name()='ExecutableType']]");
        if (execNodes is not null)
        {
            foreach (XmlNode node in execNodes)
            {
                var cn = GetAttrLocal(node, "CreationName") ?? string.Empty;
                var et = GetAttrLocal(node, "ExecutableType") ?? string.Empty;
                if (!policy.AllowExecuteProcess
                    && (cn.Contains("ExecuteProcess", StringComparison.OrdinalIgnoreCase)
                        || et.Contains("ExecuteProcess", StringComparison.OrdinalIgnoreCase)))
                {
                    return ("POLICY_TASK_DENIED", "Execute Process Task is disabled by remote host policy (allowExecuteProcess=false).");
                }
                if (!policy.AllowScriptTasks
                    && (cn.Contains("ScriptTask", StringComparison.OrdinalIgnoreCase)
                        || et.Contains("ScriptTask", StringComparison.OrdinalIgnoreCase)))
                {
                    return ("POLICY_TASK_DENIED", "Script Task is disabled by remote host policy (allowScriptTasks=false).");
                }
            }
        }

        if (!policy.AllowScriptTasks)
        {
            var comps = doc.SelectNodes("//*[local-name()='component']");
            if (comps is not null)
            {
                foreach (XmlNode comp in comps)
                {
                    var classId = GetAttrLocal(comp, "componentClassID") ?? string.Empty;
                    if (classId.Contains("ScriptComponent", StringComparison.OrdinalIgnoreCase)
                        || classId.Contains("4F885D04-B578-47B7-94A0-DE9C7DA25EE2", StringComparison.OrdinalIgnoreCase))
                    {
                        return ("POLICY_TASK_DENIED", "Data Flow Script Component is disabled by remote host policy (allowScriptTasks=false).");
                    }
                }
            }
        }

        // Enforce file/UNC containment on file-backed connection managers in XML.
        var cmNodes = doc.SelectNodes("//*[local-name()='ConnectionManager']");
        if (cmNodes is not null)
        {
            foreach (XmlNode cm in cmNodes)
            {
                if (cm.ParentNode is not null && string.Equals(cm.ParentNode.LocalName, "ObjectData", StringComparison.Ordinal))
                    continue;
                var cn = (GetAttrLocal(cm, "CreationName") ?? string.Empty).Trim().ToUpperInvariant();
                var od = cm.SelectSingleNode(".//*[local-name()='ObjectData']/*[local-name()='ConnectionManager']");
                var rawCs = GetAttrLocal(od, "ConnectionString") ?? GetAttrLocal(cm, "ConnectionString");
                if (string.IsNullOrWhiteSpace(rawCs)) continue;

                if (cn is "FILE" or "FLATFILE" or "MULTIFILE"
                    || cn.StartsWith("FILE:", StringComparison.Ordinal)
                    || cn.StartsWith("FLATFILE:", StringComparison.Ordinal)
                    || cn.StartsWith("MULTIFILE:", StringComparison.Ordinal))
                {
                    var parts = cn == "MULTIFILE" || cn.StartsWith("MULTIFILE:", StringComparison.Ordinal)
                        ? rawCs.Split('|', StringSplitOptions.RemoveEmptyEntries)
                        : [rawCs];
                    foreach (var p in parts)
                    {
                        var seg = p.Trim();
                        if (seg.Length == 0) continue;
                        if (!policy.TryValidateContainedPath(seg, out _, out var reason))
                            return ("POLICY_PATH_DENIED", $"RemoteApp package file path denied by host policy: {reason}");
                    }
                }
            }
        }

        return null;
    }

    private static string? GetAttrLocal(XmlNode? node, string localName)
    {
        if (node?.Attributes is null) return null;
        foreach (XmlAttribute attr in node.Attributes)
        {
            if (string.Equals(attr.LocalName, localName, StringComparison.Ordinal))
                return attr.Value;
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

    private sealed class RemoteAppSessionEntry : IDisposable
    {
        private readonly object payloadGate = new();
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
            string? componentName)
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
        public int State;
        public TaskCompletionSource<RemoteAppSessionAwaitOutcome> Completion { get; } =
            new(TaskCreationOptions.RunContinuationsAsynchronously);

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
            lock (payloadGate)
            {
                entryDisposed = true;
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
        }
    }
}
