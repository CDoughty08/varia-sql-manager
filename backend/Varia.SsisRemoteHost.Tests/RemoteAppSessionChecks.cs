using System.Collections.Concurrent;
using System.IO.Pipelines;
using System.IO.Pipes;
using System.Net;
using System.Net.Http.Json;
using System.Net.Security;
using System.Runtime.Versioning;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using Varia.SsisRemoteHost;

namespace Varia.SsisRemoteHost.Tests;

internal static class RemoteAppSessionChecks
{
    private const string ValidUserSidA = "S-1-5-21-3623811015-3361044348-30300820-1001";
    private const string ValidUserSidB = "S-1-5-21-3623811015-3361044348-30300820-1002";

    public static async Task RunAsync(Action<bool, string> check, Action<Action, string> checkThrowsPolicy)
    {
        await CheckRdsGatingAndUserSidValidationAsync(check, checkThrowsPolicy).ConfigureAwait(false);
        await CheckLiveMtlsEndpointsSidPipeAtomicSingleUseAndExpiryAsync(check).ConfigureAwait(false);
        await CheckActiveAwaitExpiryTimerAndSession0BridgeRejectionAsync(check).ConfigureAwait(false);
        await CheckTier2BUserKeyForwardingAndTier2ARejectionAsync(check).ConfigureAwait(false);
        await CheckHungPipeTimeoutsAndSessionLifecycleCancellationAsync(check).ConfigureAwait(false);
        if (OperatingSystem.IsWindows())
        {
            CheckWindowsPipeAclExcludesBroadPrincipals(check);
            await CheckRealWindowsLoopbackNamedPipeSidAndSquatDefenseAsync(check).ConfigureAwait(false);
        }
    }

    private static Task CheckRdsGatingAndUserSidValidationAsync(Action<bool, string> check, Action<Action, string> checkThrowsPolicy)
    {
        var temp = Path.Combine(Path.GetTempPath(), $"varia-remoteapp-gate-{Guid.NewGuid():N}");
        Directory.CreateDirectory(temp);
        try
        {
            // 1. Policy validation rejects Everyone, Authenticated Users, SYSTEM, and invalid SIDs!
            checkThrowsPolicy(() => new RemotePolicyConfig { DataDirectory = temp, MappedUserSid = "S-1-1-0" }.Validate(), "Reject Everyone SID S-1-1-0");
            checkThrowsPolicy(() => new RemotePolicyConfig { DataDirectory = temp, MappedUserSid = "S-1-5-11" }.Validate(), "Reject Authenticated Users SID S-1-5-11");
            checkThrowsPolicy(() => new RemotePolicyConfig { DataDirectory = temp, MappedUserSid = "S-1-5-18" }.Validate(), "Reject SYSTEM SID S-1-5-18");
            checkThrowsPolicy(() => new RemotePolicyConfig { DataDirectory = temp, RemoteAppAlias = "Varia|Evil" }.Validate(), "Reject pipe in RemoteAppAlias");

            var thumb = new string('a', 64);
            using var audit = new RemoteAuditLogger(Path.Combine(temp, "audit.jsonl"));

            // 2. Windows Pro / Home (IsWindowsServer=false) rejected fail-closed with 403 RDS_REMOTEAPP_UNSUPPORTED!
            var proPolicy = new RemotePolicyConfig
            {
                DataDirectory = temp,
                AllowRemoteWinForms = true,
                MappedUserSid = ValidUserSidA
            }.Validate();
            var winProProbe = new StaticSessionEnvProbe(new SessionEnvironmentInfo(2, false, true, IsWindowsServer: false, IsRdsRemoteAppSupported: false));
            var proService = new RemoteAppSessionService(proPolicy, audit, winProProbe);
            var proRes = proService.CreateSession(thumb, "127.0.0.1", MakeValidCreateReq());
            check(!proRes.Succeeded && proRes.HttpStatusCode == 403 && proRes.ErrorCode == "RDS_REMOTEAPP_UNSUPPORTED",
                $"Windows Pro rejected with 403 RDS_REMOTEAPP_UNSUPPORTED (got {proRes.HttpStatusCode} {proRes.ErrorCode})");

            // 3. Windows Server WITHOUT TSAppAllowList rejected fail-closed!
            var serverNoTsProbe = new StaticSessionEnvProbe(new SessionEnvironmentInfo(0, true, false, IsWindowsServer: true, IsRdsRemoteAppSupported: false));
            var noTsService = new RemoteAppSessionService(proPolicy, audit, serverNoTsProbe);
            var noTsRes = noTsService.CreateSession(thumb, "127.0.0.1", MakeValidCreateReq());
            check(!noTsRes.Succeeded && noTsRes.HttpStatusCode == 403 && noTsRes.ErrorCode == "RDS_REMOTEAPP_UNSUPPORTED",
                "Windows Server without TSAppAllowList rejected with 403 RDS_REMOTEAPP_UNSUPPORTED");

            // 4. Verified RDS Server WITHOUT mappedUserSid fails closed with 403 USER_SID_UNMAPPED!
            var unmappedPolicy = new RemotePolicyConfig
            {
                DataDirectory = temp,
                AllowRemoteWinForms = true,
                MappedUserSid = null
            }.Validate();
            var rdsProbe = new StaticSessionEnvProbe(new SessionEnvironmentInfo(0, true, false, IsWindowsServer: true, IsRdsRemoteAppSupported: true));
            var unmappedService = new RemoteAppSessionService(unmappedPolicy, audit, rdsProbe);
            var unmappedRes = unmappedService.CreateSession(thumb, "127.0.0.1", MakeValidCreateReq());
            check(!unmappedRes.Succeeded && unmappedRes.HttpStatusCode == 403 && unmappedRes.ErrorCode == "USER_SID_UNMAPPED",
                "Unmapped client cert fails closed with 403 USER_SID_UNMAPPED");

            // 5. allowRemoteWinForms=false fails closed with 403 POLICY_WINFORMS_DISABLED!
            var disabledPolicy = new RemotePolicyConfig
            {
                DataDirectory = temp,
                AllowRemoteWinForms = false,
                MappedUserSid = ValidUserSidA
            }.Validate();
            var disabledService = new RemoteAppSessionService(disabledPolicy, audit, rdsProbe);
            var disabledRes = disabledService.CreateSession(thumb, "127.0.0.1", MakeValidCreateReq());
            check(!disabledRes.Succeeded && disabledRes.HttpStatusCode == 403 && disabledRes.ErrorCode == "POLICY_WINFORMS_DISABLED",
                "allowRemoteWinForms=false fails closed with 403 POLICY_WINFORMS_DISABLED");
        }
        finally
        {
            try { if (Directory.Exists(temp)) Directory.Delete(temp, recursive: true); } catch { }
        }
        return Task.CompletedTask;
    }

    private static async Task CheckLiveMtlsEndpointsSidPipeAtomicSingleUseAndExpiryAsync(Action<bool, string> check)
    {
        var temp = Path.Combine(Path.GetTempPath(), $"varia-remoteapp-mtls-{Guid.NewGuid():N}");
        Directory.CreateDirectory(temp);
        try
        {
            var fakeTime = new TestTimeProvider(new DateTimeOffset(2026, 7, 1, 12, 0, 0, TimeSpan.Zero));
            var policy = new RemotePolicyConfig
            {
                BindAddress = "127.0.0.1",
                Port = 0,
                DataDirectory = temp,
                AllowRemoteWinForms = true,
                MappedUserSid = ValidUserSidA,
                RemoteAppAlias = "VariaSsisHost",
                RdpHost = "rds-etl-01.corp.local",
                RdpPort = 3389
            }.Validate();

            var auditLines = new ConcurrentQueue<string>();
            using var audit = new RemoteAuditLogger(Path.Combine(temp, "audit.jsonl"), line => auditLines.Enqueue(line), fakeTime);
            using var pairing = new PairingService(policy, audit, fakeTime);
            var rdsProbe = new StaticSessionEnvProbe(new SessionEnvironmentInfo(0, true, false, IsWindowsServer: true, IsRdsRemoteAppSupported: true));
            await using var remoteApp = new RemoteAppSessionService(policy, audit, rdsProbe, fakeTime, pipeName: "varia-test-pipe-" + Guid.NewGuid().ToString("N"));
            var bridge = new RemoteSessionBridge(policy, audit);
            await using var server = new MtlsHostServer(policy, pairing, bridge, audit, rdsProbe, remoteApp);
            await server.StartAsync();

            var baseUri = server.BoundUri!;
            using var clientCertA = EnrollCert(pairing, "desktop-a");
            using var clientCertB = EnrollCert(pairing, "desktop-b");
            using var httpA = CreateMtlsHttp2Client(pairing.ServerFingerprintSha256, clientCertA);
            using var httpB = CreateMtlsHttp2Client(pairing.ServerFingerprintSha256, clientCertB);

            // 1. Allocate single-use session over authenticated mTLS HTTP/2 POST /v2/winforms/remoteapp/sessions!
            using var createResp = await httpA.SendAsync(new HttpRequestMessage(HttpMethod.Post, new Uri(baseUri, "/v2/winforms/remoteapp/sessions"))
            {
                Version = HttpVersion.Version20,
                VersionPolicy = HttpVersionPolicy.RequestVersionExact,
                Content = JsonContent.Create(MakeValidCreateReq())
            });
            check(createResp.IsSuccessStatusCode && createResp.Version == HttpVersion.Version20, $"POST /v2/winforms/remoteapp/sessions succeeded over HTTP/2 (status={(int)createResp.StatusCode})");
            var createJson = await createResp.Content.ReadFromJsonAsync<JsonElement>();
            var sessionId = createJson.GetProperty("sessionId").GetString()!;
            check(sessionId.Length >= 24, "Allocated high-entropy opaque sessionId");
            check(createJson.GetProperty("rdpHost").GetString() == "rds-etl-01.corp.local", "Returned configured rdpHost");
            check(createJson.GetProperty("remoteAppAlias").GetString() == "VariaSsisHost", "Returned configured remoteAppAlias");

            // 2. Cross-client await isolation: client B CANNOT await client A's sessionId!
            using var stealResp = await httpB.SendAsync(new HttpRequestMessage(HttpMethod.Post, new Uri(baseUri, "/v2/winforms/remoteapp/await"))
            {
                Version = HttpVersion.Version20,
                VersionPolicy = HttpVersionPolicy.RequestVersionExact,
                Content = JsonContent.Create(new { sessionId, timeoutSeconds = 5 })
            });
            check(stealResp.StatusCode == HttpStatusCode.Forbidden, $"Cross-client await rejected with 403 Forbidden (got {(int)stealResp.StatusCode})");

            // 3. Start client A's mTLS /v2/winforms/remoteapp/await in parallel with Named Pipe handoff tests!
            var awaitTask = httpA.SendAsync(new HttpRequestMessage(HttpMethod.Post, new Uri(baseUri, "/v2/winforms/remoteapp/await"))
            {
                Version = HttpVersion.Version20,
                VersionPolicy = HttpVersionPolicy.RequestVersionExact,
                Content = JsonContent.Create(new { sessionId, timeoutSeconds = 15 })
            });

            // 4. Mismatched Windows user SID (Event 4688 hijacker on multi-user RDS host) MUST be rejected with SID_MISMATCH
            //    and MUST NOT consume the victim's session!
            var mismatchClaim = await SimulatePipeClaimAsync(remoteApp, sessionId, ValidUserSidB, writeOutcome: false);
            check(!mismatchClaim.Accepted && mismatchClaim.ErrorCode == "SID_MISMATCH", $"Mismatched peer Windows SID rejected with SID_MISMATCH (got {mismatchClaim.ErrorCode})");

            // 5. Legitimate user with exact matching Windows SID claims session and streams mutated .dtsx XML back!
            var legitClaim = await SimulatePipeClaimAsync(remoteApp, sessionId, ValidUserSidA, writeOutcome: true);
            check(legitClaim.Accepted, "Exact matching Windows user SID claimed session cleanly");

            // 6. Replay of the SAME sessionId (even by the SAME matching user SID!) MUST fail atomically!
            var replayClaim = await SimulatePipeClaimAsync(remoteApp, sessionId, ValidUserSidA, writeOutcome: false);
            check(!replayClaim.Accepted && (replayClaim.ErrorCode == "SESSION_ALREADY_CLAIMED" || replayClaim.ErrorCode == "SESSION_NOT_FOUND"),
                $"Single-use sessionId rejected replay (got {replayClaim.ErrorCode})");

            using var awaitResp = await awaitTask.WaitAsync(TimeSpan.FromSeconds(10));
            check(awaitResp.IsSuccessStatusCode, $"POST /v2/winforms/remoteapp/await succeeded (status={(int)awaitResp.StatusCode})");
            var awaitJson = await awaitResp.Content.ReadFromJsonAsync<JsonElement>();
            check(awaitJson.GetProperty("changed").GetBoolean()
                && awaitJson.GetProperty("updatedXml").GetString() == "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"0\"><!-- remoteapp-saved --></DTS:Executable>",
                "Mutated .dtsx XML streamed back over mTLS HTTP/2 /v2/winforms/remoteapp/await");

            // 7. Deterministic 60 s expiry check via TestTimeProvider (H6 timer immediately evicts & zeroes expired entry)!
            var expCreated = remoteApp.CreateSession(PairingService.GetSha256Thumbprint(clientCertA), "127.0.0.1", MakeValidCreateReq());
            check(expCreated.Succeeded && expCreated.SessionId is not null, "Allocated expiring session");
            fakeTime.Advance(TimeSpan.FromSeconds(61));
            check(remoteApp.ActiveSessionCount == 0, "H6: Expiry timer immediately evicted and zeroed unclaimed session after 60 s");
            var expiredClaim = await SimulatePipeClaimAsync(remoteApp, expCreated.SessionId!, ValidUserSidA, writeOutcome: false);
            check(!expiredClaim.Accepted && (expiredClaim.ErrorCode == "SESSION_EXPIRED" || expiredClaim.ErrorCode == "SESSION_NOT_FOUND"),
                $"Expired session rejected after 60 s (got {expiredClaim.ErrorCode})");

            // 8. L2: Oversized POST body to /v2/winforms/remoteapp/await returns 413 PAYLOAD_TOO_LARGE (not 400 INVALID_BODY)!
            using var hugeReq = new HttpRequestMessage(HttpMethod.Post, new Uri(baseUri, "/v2/winforms/remoteapp/await"))
            {
                Version = HttpVersion.Version20,
                VersionPolicy = HttpVersionPolicy.RequestVersionExact,
                Content = new StringContent("{\"sessionId\":\"" + new string('x', 300 * 1024) + "\"}", Encoding.UTF8, "application/json")
            };
            using var tooLargeResp = await httpA.SendAsync(hugeReq);
            check((int)tooLargeResp.StatusCode == 413, $"L2: Oversized await body returned HTTP 413 (got {(int)tooLargeResp.StatusCode})");

            // 9. Audit log never leaks package XML!
            var allAudit = string.Join('\n', auditLines);
            check(!allAudit.Contains("remoteapp-saved", StringComparison.Ordinal), "Audit log does not leak mutated package XML");
            check(allAudit.Contains("remoteapp.pipe.sid_mismatch", StringComparison.Ordinal), "Audit log recorded SID mismatch denial");
        }
        finally
        {
            try { if (Directory.Exists(temp)) Directory.Delete(temp, recursive: true); } catch { }
        }
    }

    [System.Runtime.Versioning.SupportedOSPlatform("windows")]
    private static void CheckWindowsPipeAclExcludesBroadPrincipals(Action<bool, string> check)
    {
        var security = RemoteAppSessionService.BuildRestrictedPipeSecurity([ValidUserSidA]);
        var rules = security.GetAccessRules(includeExplicit: true, includeInherited: false, typeof(SecurityIdentifier));
        var worldSid = new SecurityIdentifier(WellKnownSidType.WorldSid, null);
        var authUsersSid = new SecurityIdentifier(WellKnownSidType.AuthenticatedUserSid, null);
        var targetSid = new SecurityIdentifier(ValidUserSidA);

        var hasTarget = false;
        var hasWorld = false;
        var hasAuthUsers = false;
        foreach (System.Security.AccessControl.AuthorizationRule rule in rules)
        {
            if (rule.IdentityReference is SecurityIdentifier sid)
            {
                if (sid.Equals(targetSid)) hasTarget = true;
                if (sid.Equals(worldSid)) hasWorld = true;
                if (sid.Equals(authUsersSid)) hasAuthUsers = true;
            }
        }
        check(hasTarget, "Named Pipe PipeSecurity explicitly grants exact mapped user SID");
        check(!hasWorld && !hasAuthUsers, "Named Pipe PipeSecurity NEVER grants Everyone (WorldSid) or Authenticated Users");
    }

    private static async Task<RemoteAppPipeClaimResult> SimulatePipeClaimAsync(
        RemoteAppSessionService service,
        string sessionId,
        string peerSid,
        bool writeOutcome)
    {
        var c2s = new Pipe();
        var s2c = new Pipe();
        using var serverDuplex = new DuplexPipeStream(c2s.Reader.AsStream(), s2c.Writer.AsStream());
        using var clientDuplex = new DuplexPipeStream(s2c.Reader.AsStream(), c2s.Writer.AsStream());

        var serverTask = service.HandlePipeClientStreamAsync(serverDuplex, peerSid, CancellationToken.None);

        var claim = RemoteProtocolV2.EncodeMap(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["sessionId"] = sessionId
        });
        await RemoteAppSessionService.WriteLengthPrefixedAsync(clientDuplex, claim, CancellationToken.None).ConfigureAwait(false);

        var jobBytes = await RemoteAppSessionService.ReadLengthPrefixedAsync(clientDuplex, 16 * 1024 * 1024, CancellationToken.None).ConfigureAwait(false);
        var jobMap = jobBytes is not null ? RemoteProtocolV2.TryDecodeControlMap(jobBytes) : null;
        if (writeOutcome && jobMap is not null && jobMap.TryGetValue("ok", out var ok) && ok is true)
        {
            var pkg = jobMap["packageXml"] as string ?? string.Empty;
            var reply = RemoteProtocolV2.EncodeMap(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["ok"] = true,
                ["changed"] = true,
                ["cancelled"] = false,
                ["dialogResult"] = "OK",
                ["updatedXml"] = pkg.Replace("</DTS:Executable>", "<!-- remoteapp-saved --></DTS:Executable>")
            });
            await RemoteAppSessionService.WriteLengthPrefixedAsync(clientDuplex, reply, CancellationToken.None).ConfigureAwait(false);
        }

        await c2s.Writer.CompleteAsync().ConfigureAwait(false);
        return await serverTask.ConfigureAwait(false);
    }

    private static RemoteAppSessionCreateRequest MakeValidCreateReq() => new(
        TargetKind: "task",
        TargetBand: "16.0",
        PackageXmlBase64: Convert.ToBase64String(Encoding.UTF8.GetBytes("<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"0\"></DTS:Executable>")),
        TaskId: "{11111111-1111-1111-1111-111111111111}",
        TaskRefId: "Package\\CustomTask",
        TaskName: "CustomTask",
        ComponentId: null,
        ComponentName: null);

    private static X509Certificate2 EnrollCert(PairingService pairing, string label)
    {
        var challenge = pairing.ArmPairing(TimeSpan.FromMinutes(10));
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var csr = new CertificateRequest(new X500DistinguishedName($"CN={label}"), key, HashAlgorithmName.SHA256);
        var enrolled = pairing.EnrollClient(challenge.Token, csr.CreateSigningRequestPem(), label, "127.0.0.1");
        if (!enrolled.Succeeded || enrolled.ClientCertPem is null)
            throw new InvalidOperationException("Failed to enroll test client cert.");
        using var raw = X509Certificate2.CreateFromPem(enrolled.ClientCertPem);
        using var withKey = raw.CopyWithPrivateKey(key);
        var pfx = withKey.Export(X509ContentType.Pkcs12);
        var flags = OperatingSystem.IsWindows()
            ? X509KeyStorageFlags.UserKeySet | X509KeyStorageFlags.Exportable
            : X509KeyStorageFlags.Exportable;
        return X509CertificateLoader.LoadPkcs12(pfx, password: null, flags);
    }

    private static HttpClient CreateMtlsHttp2Client(string expectedServerFp, X509Certificate2 clientCert)
    {
        var handler = new SocketsHttpHandler
        {
            SslOptions = new SslClientAuthenticationOptions
            {
                EnabledSslProtocols = OperatingSystem.IsMacOS() ? SslProtocols.None : SslProtocols.Tls13,
                ApplicationProtocols = [SslApplicationProtocol.Http2],
                ClientCertificates = new X509CertificateCollection { clientCert },
                RemoteCertificateValidationCallback = (_, cert, _, _) =>
                {
                    if (cert is null) return false;
                    using var c2 = X509CertificateLoader.LoadCertificate(cert.GetRawCertData());
                    return string.Equals(PairingService.GetSha256Thumbprint(c2), expectedServerFp, StringComparison.OrdinalIgnoreCase);
                }
            }
        };
        return new HttpClient(handler, disposeHandler: true);
    }

    private static async Task CheckActiveAwaitExpiryTimerAndSession0BridgeRejectionAsync(Action<bool, string> check)
    {
        var temp = Path.Combine(Path.GetTempPath(), $"varia-remoteapp-r2-{Guid.NewGuid():N}");
        Directory.CreateDirectory(temp);
        try
        {
            var thumb = new string('b', 64);
            var policy = new RemotePolicyConfig
            {
                Mode = RemotePolicyConfig.ModeWindowsService,
                DataDirectory = temp,
                AllowRemoteWinForms = true,
                MappedUserSid = ValidUserSidA
            }.Validate();
            var rdsProbe = new StaticSessionEnvProbe(new SessionEnvironmentInfo(0, true, false, IsWindowsServer: true, IsRdsRemoteAppSupported: true));
            using var audit = new RemoteAuditLogger(Path.Combine(temp, "audit.jsonl"));
            var clock = new TestTimeProvider(new DateTimeOffset(2026, 12, 6, 12, 0, 0, TimeSpan.Zero));
            await using var service = new RemoteAppSessionService(policy, audit, rdsProbe, clock, sessionTtl: TimeSpan.FromSeconds(60));

            // H6: Active AwaitSessionAsync MUST wake up and return 410 SESSION_EXPIRED when 60 s TTL timer fires!
            var created = service.CreateSession(thumb, "127.0.0.1", MakeValidCreateReq());
            check(created.Succeeded && created.SessionId is not null, "H6: Created session with 60 s expiry timer");

            var awaitTask = service.AwaitSessionAsync(thumb, "127.0.0.1", created.SessionId!, timeoutSeconds: 1800, CancellationToken.None);
            clock.Advance(TimeSpan.FromSeconds(61));
            var expiredOutcome = await awaitTask.WaitAsync(TimeSpan.FromSeconds(5)).ConfigureAwait(false);
            check(!expiredOutcome.Succeeded && expiredOutcome.HttpStatusCode == 410 && expiredOutcome.ErrorCode == "SESSION_EXPIRED",
                $"H6: Active AwaitSessionAsync returned 410 SESSION_EXPIRED on TTL fire (got {expiredOutcome.HttpStatusCode} {expiredOutcome.ErrorCode})");
            check(service.ActiveSessionCount == 0, "H6: Expired session removed & zeroed immediately");

            // H1: RemoteSessionBridge in ModeWindowsService MUST reject ssisHost.winforms.open (even stream:false) with SESSION0_UNSUPPORTED!
            var bridge = new RemoteSessionBridge(policy, audit, new NoOpBackendFactory());
            var reqPipe = new Pipe();
            var resPipe = new Pipe();
            var bridgeTask = bridge.BridgeAsync(reqPipe.Reader.AsStream(), resPipe.Writer.AsStream(), thumb, "CN=test", "127.0.0.1", "16.0", CancellationToken.None);

            var openReq = RemoteProtocolV2.EncodeMap(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["method"] = "ssisHost.winforms.open",
                ["params"] = new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["sessionId"] = "sess-s0-bypass",
                    ["targetKind"] = "task",
                    ["targetBand"] = "16.0",
                    ["stream"] = false
                }
            });
            var frameBytes = RemoteProtocolV2.EncodeFrame(RemoteFrameKind.Request, 1, 5000, openReq);
            await reqPipe.Writer.WriteAsync(frameBytes).ConfigureAwait(false);
            await reqPipe.Writer.CompleteAsync().ConfigureAwait(false);

            var respFrame = await RemoteProtocolV2.ReadFrameAsync(resPipe.Reader.AsStream(), RemoteFrameDirection.ToClient, RemoteProtocolV2.MaxResponseBodyBytes, CancellationToken.None).ConfigureAwait(false);
            var respMap = respFrame is not null ? RemoteProtocolV2.TryDecodeControlMap(respFrame.Value.Body) : null;
            var errObj = respMap is not null && respMap.TryGetValue("error", out var eo) ? eo as Dictionary<string, object?> : null;
            var errCode = errObj is not null && errObj.TryGetValue("code", out var ec) ? ec as string : null;
            check(errCode == "SESSION0_UNSUPPORTED", $"H1: Windows Service bridge rejected winforms.open(stream:false) with SESSION0_UNSUPPORTED (got '{errCode}')");
            await bridgeTask.WaitAsync(TimeSpan.FromSeconds(5)).ConfigureAwait(false);
        }
        finally
        {
            try { Directory.Delete(temp, recursive: true); } catch { }
        }
    }

    private static async Task CheckTier2BUserKeyForwardingAndTier2ARejectionAsync(Action<bool, string> check)
    {
        var temp = Path.Combine(Path.GetTempPath(), $"varia-remoteapp-userkey-{Guid.NewGuid():N}");
        Directory.CreateDirectory(temp);
        try
        {
            var policy = new RemotePolicyConfig
            {
                BindAddress = "127.0.0.1",
                Port = 0,
                Mode = RemotePolicyConfig.ModeUserSession,
                DataDirectory = temp,
                AllowRemoteWinForms = true,
                MappedUserSid = ValidUserSidA,
                RemoteAppAlias = "VariaSsisHost",
                RdpHost = "rds-userkey.corp.local",
                RdpPort = 3389
            }.Validate();

            var auditLines = new ConcurrentQueue<string>();
            using var audit = new RemoteAuditLogger(Path.Combine(temp, "audit.jsonl"), line => auditLines.Enqueue(line));
            using var pairing = new PairingService(policy, audit);
            var rdsProbe = new StaticSessionEnvProbe(new SessionEnvironmentInfo(2, false, true, IsWindowsServer: true, IsRdsRemoteAppSupported: true));
            await using var remoteApp = new RemoteAppSessionService(policy, audit, rdsProbe, pipeName: "varia-test-uk-pipe-" + Guid.NewGuid().ToString("N"));
            var bridge = new RemoteSessionBridge(policy, audit, new NoOpBackendFactory());
            await using var server = new MtlsHostServer(policy, pairing, bridge, audit, rdsProbe, remoteApp);
            await server.StartAsync();

            var baseUri = server.BoundUri!;
            using var clientCert = EnrollCert(pairing, "mac-userkey-client");
            var thumb = PairingService.GetSha256Thumbprint(clientCert);
            using var http = CreateMtlsHttp2Client(pairing.ServerFingerprintSha256, clientCert);

            const string userKeySensitiveXml =
                "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"1\" DTS:ObjectName=\"UkSensitive\">" +
                "<DTS:Property DTS:Name=\"SensitiveVal\" DTS:Sensitive=\"1\"><EncryptedData xmlns=\"http://www.w3.org/2001/04/xmlenc#\"><CipherData><CipherValue>DPAPI_SECRET_BLOB_1</CipherValue></CipherData></EncryptedData></DTS:Property>" +
                "</DTS:Executable>";
            const string userKeyAllXml =
                "<EncryptedData xmlns=\"http://www.w3.org/2001/04/xmlenc#\"><CipherData><CipherValue>DPAPI_ALL_BLOB_4</CipherValue></CipherData></EncryptedData>";

            // 1. Tier 2B without allowUserKey=true MUST reject UserKey packages fail-closed with 403 SSIS_UNSUPPORTED_PROTECTION_LEVEL!
            var deniedUk1 = remoteApp.CreateSession(thumb, "127.0.0.1", new RemoteAppSessionCreateRequest(
                TargetKind: "task",
                TargetBand: "16.0",
                PackageXmlBase64: Convert.ToBase64String(Encoding.UTF8.GetBytes(userKeySensitiveXml)),
                TaskId: null,
                TaskRefId: null,
                TaskName: "CustomTask",
                ComponentId: null,
                ComponentName: null,
                AllowUserKey: false));
            check(!deniedUk1.Succeeded && deniedUk1.HttpStatusCode == 403 && deniedUk1.ErrorCode == "SSIS_UNSUPPORTED_PROTECTION_LEVEL",
                $"Tier 2B CreateSession rejects ProtectionLevel=1 when allowUserKey=false ({deniedUk1.HttpStatusCode} {deniedUk1.ErrorCode})");

            var deniedUk4 = remoteApp.CreateSession(thumb, "127.0.0.1", new RemoteAppSessionCreateRequest(
                TargetKind: "task",
                TargetBand: "16.0",
                PackageXmlBase64: Convert.ToBase64String(Encoding.UTF8.GetBytes(userKeyAllXml)),
                TaskId: null,
                TaskRefId: null,
                TaskName: "CustomTask",
                ComponentId: null,
                ComponentName: null,
                AllowUserKey: false));
            check(!deniedUk4.Succeeded && deniedUk4.HttpStatusCode == 403 && deniedUk4.ErrorCode == "SSIS_UNSUPPORTED_PROTECTION_LEVEL",
                $"Tier 2B CreateSession rejects EncryptAllWithUserKey root EncryptedData when allowUserKey=false ({deniedUk4.HttpStatusCode} {deniedUk4.ErrorCode})");

            // 2. Tier 2B with allowUserKey=true over mTLS HTTP/2 allocates session (no allowUserKey or XML in create response!),
            //    delivers allowUserKey=true strictly over the SID-verified Named Pipe, and streams back updated DPAPI XML!
            using var createResp = await http.SendAsync(new HttpRequestMessage(HttpMethod.Post, new Uri(baseUri, "/v2/winforms/remoteapp/sessions"))
            {
                Version = HttpVersion.Version20,
                VersionPolicy = HttpVersionPolicy.RequestVersionExact,
                Content = JsonContent.Create(new RemoteAppSessionCreateRequest(
                    TargetKind: "task",
                    TargetBand: "16.0",
                    PackageXmlBase64: Convert.ToBase64String(Encoding.UTF8.GetBytes(userKeySensitiveXml)),
                    TaskId: null,
                    TaskRefId: null,
                    TaskName: "CustomTask",
                    ComponentId: null,
                    ComponentName: null,
                    AllowUserKey: true))
            });
            check(createResp.IsSuccessStatusCode, $"Tier 2B POST /v2/winforms/remoteapp/sessions accepted allowUserKey=true (status={(int)createResp.StatusCode})");
            var createJsonText = await createResp.Content.ReadAsStringAsync();
            check(!createJsonText.Contains("allowUserKey", StringComparison.OrdinalIgnoreCase)
                && !createJsonText.Contains("DPAPI_SECRET_BLOB_1", StringComparison.Ordinal),
                "CreateSession response omits allowUserKey and package XML (never leaked to .rdp)");
            using var createDoc = JsonDocument.Parse(createJsonText);
            var ukSessionId = createDoc.RootElement.GetProperty("sessionId").GetString()!;

            var awaitTask = http.SendAsync(new HttpRequestMessage(HttpMethod.Post, new Uri(baseUri, "/v2/winforms/remoteapp/await"))
            {
                Version = HttpVersion.Version20,
                VersionPolicy = HttpVersionPolicy.RequestVersionExact,
                Content = JsonContent.Create(new { sessionId = ukSessionId, timeoutSeconds = 15 })
            });

            // Simulate SID-verified Named Pipe claim and verify jobMap carries allowUserKey=true!
            bool? pipeSawAllowUserKey = null;
            {
                var c2s = new Pipe();
                var s2c = new Pipe();
                using var serverDuplex = new DuplexPipeStream(c2s.Reader.AsStream(), s2c.Writer.AsStream());
                using var clientDuplex = new DuplexPipeStream(s2c.Reader.AsStream(), c2s.Writer.AsStream());
                var pipeServerTask = remoteApp.HandlePipeClientStreamAsync(serverDuplex, ValidUserSidA, CancellationToken.None);

                var claim = RemoteProtocolV2.EncodeMap(new Dictionary<string, object?>(StringComparer.Ordinal) { ["sessionId"] = ukSessionId });
                await RemoteAppSessionService.WriteLengthPrefixedAsync(clientDuplex, claim, CancellationToken.None).ConfigureAwait(false);
                var jobBytes = await RemoteAppSessionService.ReadLengthPrefixedAsync(clientDuplex, 16 * 1024 * 1024, CancellationToken.None).ConfigureAwait(false);
                var jobMap = jobBytes is not null ? RemoteProtocolV2.TryDecodeControlMap(jobBytes) : null;
                pipeSawAllowUserKey = jobMap is not null && jobMap.TryGetValue("allowUserKey", out var auk) ? auk as bool? : null;

                var pkg = jobMap?["packageXml"] as string ?? string.Empty;
                var reply = RemoteProtocolV2.EncodeMap(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["ok"] = true,
                    ["changed"] = true,
                    ["cancelled"] = false,
                    ["dialogResult"] = "OK",
                    ["updatedXml"] = pkg.Replace("DPAPI_SECRET_BLOB_1", "DPAPI_REENCRYPTED_BLOB_2")
                });
                await RemoteAppSessionService.WriteLengthPrefixedAsync(clientDuplex, reply, CancellationToken.None).ConfigureAwait(false);
                await c2s.Writer.CompleteAsync().ConfigureAwait(false);
                var claimRes = await pipeServerTask.ConfigureAwait(false);
                check(claimRes.Accepted, "SID-verified Named Pipe accepted Tier 2B UserKey session");
            }
            check(pipeSawAllowUserKey == true, "Tier 2B Named Pipe job payload explicitly carries allowUserKey=true");

            using var awaitResp = await awaitTask.WaitAsync(TimeSpan.FromSeconds(10));
            check(awaitResp.IsSuccessStatusCode, "Tier 2B UserKey await succeeded");
            var awaitJson = await awaitResp.Content.ReadFromJsonAsync<JsonElement>();
            check(awaitJson.GetProperty("updatedXml").GetString()?.Contains("DPAPI_REENCRYPTED_BLOB_2") == true,
                "Tier 2B UserKey await returned DPAPI-preserved updated XML");

            // 3. Tier 2B EncryptAllWithUserKey (ProtectionLevel=4 root EncryptedData) accepted when allowUserKey=true!
            var okUk4 = remoteApp.CreateSession(thumb, "127.0.0.1", new RemoteAppSessionCreateRequest(
                TargetKind: "task",
                TargetBand: "16.0",
                PackageXmlBase64: Convert.ToBase64String(Encoding.UTF8.GetBytes(userKeyAllXml)),
                TaskId: null,
                TaskRefId: null,
                TaskName: "CustomTask",
                ComponentId: null,
                ComponentName: null,
                AllowUserKey: true));
            check(okUk4.Succeeded && okUk4.SessionId is not null, "Tier 2B accepts EncryptAllWithUserKey when allowUserKey=true");

            // 3b. Adversarial bypass checks (Round 2):
            //     - Compact Format 2/6 <DTS:Property DTS:Name="ProtectionLevel">0</DTS:Property><EncryptedData> without whitespace
            //     - Crafted ProtectionLevel="2" with saltless DPAPI <EncryptedData>
            //     - Omitted default ProtectionLevel on <DTS:Executable> (SSIS defaults omitted ProtectionLevel to UserKey=1)
            const string compactFormat2DpapiXml = "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Property DTS:Name=\"ProtectionLevel\">0</DTS:Property><EncryptedData xmlns=\"http://www.w3.org/2001/04/xmlenc#\"><CipherData><CipherValue>DPAPI_COMPACT</CipherValue></CipherData></EncryptedData></DTS:Executable>";
            const string craftedProt2SaltlessXml = "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"2\"><EncryptedData xmlns=\"http://www.w3.org/2001/04/xmlenc#\"><CipherData><CipherValue>DPAPI_CRAFTED</CipherValue></CipherData></EncryptedData></DTS:Executable>";
            const string omittedProtDefaultXml = "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ObjectName=\"OmittedDefaultPkg\" />";

            var denyCompact = remoteApp.CreateSession(thumb, "127.0.0.1", new RemoteAppSessionCreateRequest(
                "task", "16.0", Convert.ToBase64String(Encoding.UTF8.GetBytes(compactFormat2DpapiXml)),
                null, null, "CustomTask", null, null, AllowUserKey: false));
            check(!denyCompact.Succeeded && denyCompact.HttpStatusCode == 403 && denyCompact.ErrorCode == "SSIS_UNSUPPORTED_PROTECTION_LEVEL",
                $"Compact Format 2/6 ProtectionLevel=0 + immediately following <EncryptedData> rejected when allowUserKey=false (got {denyCompact.HttpStatusCode} {denyCompact.ErrorCode})");

            var denyCraftedProt2 = remoteApp.CreateSession(thumb, "127.0.0.1", new RemoteAppSessionCreateRequest(
                "task", "16.0", Convert.ToBase64String(Encoding.UTF8.GetBytes(craftedProt2SaltlessXml)),
                null, null, "CustomTask", null, null, AllowUserKey: false));
            check(!denyCraftedProt2.Succeeded && denyCraftedProt2.HttpStatusCode == 403 && denyCraftedProt2.ErrorCode == "SSIS_UNSUPPORTED_PROTECTION_LEVEL",
                $"Crafted ProtectionLevel=2 + saltless DPAPI <EncryptedData> rejected when allowUserKey=false (got {denyCraftedProt2.HttpStatusCode} {denyCraftedProt2.ErrorCode})");

            var denyOmitted = remoteApp.CreateSession(thumb, "127.0.0.1", new RemoteAppSessionCreateRequest(
                "task", "16.0", Convert.ToBase64String(Encoding.UTF8.GetBytes(omittedProtDefaultXml)),
                null, null, "CustomTask", null, null, AllowUserKey: false));
            check(!denyOmitted.Succeeded && denyOmitted.HttpStatusCode == 403 && denyOmitted.ErrorCode == "SSIS_UNSUPPORTED_PROTECTION_LEVEL",
                $"Omitted default ProtectionLevel on <DTS:Executable> rejected fail-closed when allowUserKey=false (got {denyOmitted.HttpStatusCode} {denyOmitted.ErrorCode})");

            var allowOmitted = remoteApp.CreateSession(thumb, "127.0.0.1", new RemoteAppSessionCreateRequest(
                "task", "16.0", Convert.ToBase64String(Encoding.UTF8.GetBytes(omittedProtDefaultXml)),
                null, null, "CustomTask", null, null, AllowUserKey: true));
            check(allowOmitted.Succeeded && allowOmitted.SessionId is not null,
                "Omitted default ProtectionLevel accepted on Tier 2B when allowUserKey=true");

            // 3c. Duplicate / conflicting ProtectionLevel declarations (Round 3):
            //     Format 2/6 duplicate properties (0 then 1) and mixed root attribute (0) + child property (1) MUST fail closed!
            const string dupPropUserKeyXml = "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Property DTS:Name=\"ProtectionLevel\">0</DTS:Property><DTS:Property DTS:Name=\"ProtectionLevel\">1</DTS:Property></DTS:Executable>";
            const string mixedAttrPropUserKeyXml = "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"0\"><DTS:Property DTS:Name=\"ProtectionLevel\">1</DTS:Property></DTS:Executable>";

            var denyDupProp = remoteApp.CreateSession(thumb, "127.0.0.1", new RemoteAppSessionCreateRequest(
                "task", "16.0", Convert.ToBase64String(Encoding.UTF8.GetBytes(dupPropUserKeyXml)),
                null, null, "CustomTask", null, null, AllowUserKey: false));
            check(!denyDupProp.Succeeded && denyDupProp.HttpStatusCode == 403 && denyDupProp.ErrorCode == "SSIS_UNSUPPORTED_PROTECTION_LEVEL",
                $"Duplicate ProtectionLevel properties (0 then 1) rejected fail-closed when allowUserKey=false (got {denyDupProp.HttpStatusCode} {denyDupProp.ErrorCode})");

            var denyMixedAttrProp = remoteApp.CreateSession(thumb, "127.0.0.1", new RemoteAppSessionCreateRequest(
                "task", "16.0", Convert.ToBase64String(Encoding.UTF8.GetBytes(mixedAttrPropUserKeyXml)),
                null, null, "CustomTask", null, null, AllowUserKey: false));
            check(!denyMixedAttrProp.Succeeded && denyMixedAttrProp.HttpStatusCode == 403 && denyMixedAttrProp.ErrorCode == "SSIS_UNSUPPORTED_PROTECTION_LEVEL",
                $"Mixed root ProtectionLevel=0 + child Property ProtectionLevel=1 rejected fail-closed when allowUserKey=false (got {denyMixedAttrProp.HttpStatusCode} {denyMixedAttrProp.ErrorCode})");

            // 4. STRICT SECURITY BOUNDARY: RemoteSessionBridge MUST reject allowUserKey=true on Tier 2A embedded stream
            //    AND every service-hosted RPC (validate, execute, metadataRefresh, extensionInspect)!
            var forbiddenRpcMethods = new[]
            {
                "ssisHost.winforms.open",
                "ssisHost.exec.validate",
                "ssisHost.exec.run",
                "ssisHost.metadata.refresh",
                "ssisHost.extensions.inspect"
            };
            foreach (var rpcMethod in forbiddenRpcMethods)
            {
                var reqPipe = new Pipe();
                var resPipe = new Pipe();
                var bridgeTask = bridge.BridgeAsync(reqPipe.Reader.AsStream(), resPipe.Writer.AsStream(), thumb, "CN=test", "127.0.0.1", "16.0", CancellationToken.None);

                var rpcBody = RemoteProtocolV2.EncodeMap(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["method"] = rpcMethod,
                    ["params"] = new Dictionary<string, object?>(StringComparer.Ordinal)
                    {
                        ["targetBand"] = "16.0",
                        ["allowUserKey"] = true,
                        ["stream"] = rpcMethod == "ssisHost.winforms.open"
                    }
                });
                await reqPipe.Writer.WriteAsync(RemoteProtocolV2.EncodeFrame(RemoteFrameKind.Request, 1, 5000, rpcBody)).ConfigureAwait(false);
                await reqPipe.Writer.CompleteAsync().ConfigureAwait(false);

                var respFrame = await RemoteProtocolV2.ReadFrameAsync(resPipe.Reader.AsStream(), RemoteFrameDirection.ToClient, RemoteProtocolV2.MaxResponseBodyBytes, CancellationToken.None).ConfigureAwait(false);
                var respMap = respFrame is not null ? RemoteProtocolV2.TryDecodeControlMap(respFrame.Value.Body) : null;
                var errObj = respMap is not null && respMap.TryGetValue("error", out var eo) ? eo as Dictionary<string, object?> : null;
                var errCode = errObj is not null && errObj.TryGetValue("code", out var ec) ? ec as string : null;
                check(errCode == "SSIS_UNSUPPORTED_PROTECTION_LEVEL",
                    $"RemoteSessionBridge rejects allowUserKey=true on '{rpcMethod}' fail-closed (got '{errCode}')");
                await bridgeTask.WaitAsync(TimeSpan.FromSeconds(5)).ConfigureAwait(false);
            }

            // 5. Audit log NEVER leaks UserKey package XML or DPAPI payloads!
            var allAudit = string.Join('\n', auditLines);
            check(!allAudit.Contains("DPAPI_SECRET_BLOB_1", StringComparison.Ordinal)
                && !allAudit.Contains("DPAPI_REENCRYPTED_BLOB_2", StringComparison.Ordinal)
                && !allAudit.Contains("DPAPI_ALL_BLOB_4", StringComparison.Ordinal),
                "Audit log never leaks UserKey package XML or DPAPI ciphertexts");
        }
        finally
        {
            try { Directory.Delete(temp, recursive: true); } catch { }
        }
    }

    private static async Task CheckHungPipeTimeoutsAndSessionLifecycleCancellationAsync(Action<bool, string> check)
    {
        var temp = Path.Combine(Path.GetTempPath(), $"varia-remoteapp-ui541-{Guid.NewGuid():N}");
        Directory.CreateDirectory(temp);
        try
        {
            var policy = new RemotePolicyConfig
            {
                DataDirectory = temp,
                AllowRemoteWinForms = true,
                MappedUserSid = ValidUserSidA
            }.Validate();
            var rdsProbe = new StaticSessionEnvProbe(new SessionEnvironmentInfo(0, true, false, IsWindowsServer: true, IsRdsRemoteAppSupported: true));
            using var audit = new RemoteAuditLogger(Path.Combine(temp, "audit-ui541.jsonl"));
            var clock = new TestTimeProvider(new DateTimeOffset(2026, 6, 1, 0, 0, 0, TimeSpan.Zero));
            await using var service = new RemoteAppSessionService(
                policy,
                audit,
                rdsProbe,
                clock,
                pipeHandshakeTimeout: TimeSpan.FromSeconds(10),
                pipeWriteTimeout: TimeSpan.FromSeconds(10),
                claimedMaxDuration: TimeSpan.FromSeconds(30));

            var thumb = new string('9', 64);

            static async Task WaitForTimerDueAtAsync(TestTimeProvider testClock, DateTimeOffset expectedDueAt)
            {
                var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(5);
                while (!testClock.HasActiveTimerDueAt(expectedDueAt) && DateTime.UtcNow < deadline)
                {
                    await Task.Yield();
                }
            }

            // 1. Hung pipe client stalls before sending claim frame -> advancing fake clock past pipeHandshakeTimeout cancels cleanly.
            {
                var c2s = new Pipe();
                var s2c = new Pipe();
                using var serverStream = new DuplexPipeStream(c2s.Reader.AsStream(), s2c.Writer.AsStream());
                var expectedHandshakeDue = clock.GetUtcNow().Add(TimeSpan.FromSeconds(10));
                var handleTask = service.HandlePipeClientStreamAsync(serverStream, ValidUserSidA, CancellationToken.None);

                await WaitForTimerDueAtAsync(clock, expectedHandshakeDue).ConfigureAwait(false);
                clock.Advance(TimeSpan.FromSeconds(11));

                var claimRes = await handleTask.WaitAsync(TimeSpan.FromSeconds(5)).ConfigureAwait(false);
                check(!claimRes.Accepted && claimRes.ErrorCode == "PIPE_TIMEOUT",
                    $"UI-541: Hung pipe client stalled before claim frame times out cleanly with PIPE_TIMEOUT (got {claimRes.ErrorCode})");
            }

            // 2. Claimed pipe client stalls waiting to send WinForms outcome; cancelling AwaitSessionAsync immediately unblocks the pipe worker!
            {
                var created = service.CreateSession(thumb, "127.0.0.1", MakeValidCreateReq());
                check(created.Succeeded && created.SessionId is not null, "UI-541: Created session for AwaitSessionAsync cancel test");

                var c2s = new Pipe();
                var s2c = new Pipe();
                using var serverStream = new DuplexPipeStream(c2s.Reader.AsStream(), s2c.Writer.AsStream());
                using var clientStream = new DuplexPipeStream(s2c.Reader.AsStream(), c2s.Writer.AsStream());
                var handleTask = service.HandlePipeClientStreamAsync(serverStream, ValidUserSidA, CancellationToken.None);

                using var awaitCts = new CancellationTokenSource();
                var awaitTask = service.AwaitSessionAsync(thumb, "127.0.0.1", created.SessionId!, timeoutSeconds: 60, awaitCts.Token);

                // Complete claim handshake and receive job payload, then stall indefinitely without sending a result frame.
                var claimBytes = RemoteProtocolV2.EncodeMap(new Dictionary<string, object?> { ["sessionId"] = created.SessionId! });
                await RemoteAppSessionService.WriteLengthPrefixedAsync(clientStream, claimBytes, CancellationToken.None).ConfigureAwait(false);
                var jobBytes = await RemoteAppSessionService.ReadLengthPrefixedAsync(clientStream, 16 * 1024 * 1024, CancellationToken.None).ConfigureAwait(false);
                check(jobBytes is not null, "UI-541: Pipe client received job payload before stalling");

                awaitCts.Cancel();
                var awaitRes = await awaitTask.WaitAsync(TimeSpan.FromSeconds(5)).ConfigureAwait(false);
                var pipeRes = await handleTask.WaitAsync(TimeSpan.FromSeconds(5)).ConfigureAwait(false);
                check(!awaitRes.Succeeded && awaitRes.ErrorCode == "CANCELLED"
                    && !pipeRes.Accepted && pipeRes.ErrorCode == "PIPE_TIMEOUT"
                    && service.ActiveSessionCount == 0,
                    $"UI-541: Cancelling AwaitSessionAsync immediately unblocks stalled claimed pipe worker (await={awaitRes.ErrorCode}, pipe={pipeRes.ErrorCode}, active={service.ActiveSessionCount})");
            }

            // 3. Claimed pipe client stalls past claimedMaxDuration without any awaiter -> fake clock advance cancels pipe worker cleanly!
            {
                var created = service.CreateSession(thumb, "127.0.0.1", MakeValidCreateReq());
                check(created.Succeeded && created.SessionId is not null, "UI-541: Created session for claimedMaxDuration test");

                var c2s = new Pipe();
                var s2c = new Pipe();
                using var serverStream = new DuplexPipeStream(c2s.Reader.AsStream(), s2c.Writer.AsStream());
                using var clientStream = new DuplexPipeStream(s2c.Reader.AsStream(), c2s.Writer.AsStream());
                var expectedResultDue = clock.GetUtcNow().Add(TimeSpan.FromSeconds(30));
                var handleTask = service.HandlePipeClientStreamAsync(serverStream, ValidUserSidA, CancellationToken.None);

                var claimBytes = RemoteProtocolV2.EncodeMap(new Dictionary<string, object?> { ["sessionId"] = created.SessionId! });
                await RemoteAppSessionService.WriteLengthPrefixedAsync(clientStream, claimBytes, CancellationToken.None).ConfigureAwait(false);
                _ = await RemoteAppSessionService.ReadLengthPrefixedAsync(clientStream, 16 * 1024 * 1024, CancellationToken.None).ConfigureAwait(false);

                await WaitForTimerDueAtAsync(clock, expectedResultDue).ConfigureAwait(false);
                check(clock.ActiveTimerCount == 1,
                    $"UI-541: Handshake and write timers are disposed before Phase 3 result wait (activeTimers={clock.ActiveTimerCount})");
                clock.Advance(TimeSpan.FromSeconds(31));

                var pipeRes = await handleTask.WaitAsync(TimeSpan.FromSeconds(5)).ConfigureAwait(false);
                check(!pipeRes.Accepted && pipeRes.ErrorCode == "PIPE_TIMEOUT",
                    $"UI-541: Claimed pipe stalled past claimedMaxDuration exits cleanly with PIPE_TIMEOUT (got {pipeRes.ErrorCode})");
            }
        }
        finally
        {
            try { Directory.Delete(temp, recursive: true); } catch { }
        }
    }

    [SupportedOSPlatform("windows")]
    private static async Task CheckRealWindowsLoopbackNamedPipeSidAndSquatDefenseAsync(Action<bool, string> check)
    {
        var temp = Path.Combine(Path.GetTempPath(), $"varia-remoteapp-winpipe-{Guid.NewGuid():N}");
        Directory.CreateDirectory(temp);
        try
        {
            using var currentIdentity = WindowsIdentity.GetCurrent();
            var realUserSid = currentIdentity.User?.Value;
            if (string.IsNullOrWhiteSpace(realUserSid) || !RemotePolicyConfig.IsValidMappedWindowsUserSid(realUserSid))
            {
                // Skip only if running under a synthetic non-domain/non-user account (e.g., SYSTEM in exotic CI).
                check(true, "C1: Skipped real Windows user loopback check under non-user account");
                return;
            }

            var thumb = new string('c', 64);
            var pipeName = $"Varia.Test.RemoteWinForms.{Guid.NewGuid():N}";
            var policy = new RemotePolicyConfig
            {
                DataDirectory = temp,
                AllowRemoteWinForms = true,
                MappedUserSid = realUserSid
            }.Validate();
            var rdsProbe = new StaticSessionEnvProbe(new SessionEnvironmentInfo(0, true, false, IsWindowsServer: true, IsRdsRemoteAppSupported: true));
            using var audit = new RemoteAuditLogger(Path.Combine(temp, "audit.jsonl"));

            await using var service = new RemoteAppSessionService(policy, audit, rdsProbe, pipeName: pipeName);
            service.StartPipeListenerIfSupported();
            check(service.IsPipeListenerActive && !service.IsPipeSquatDetected, "C1+H5: Real Windows Named Pipe bound cleanly with FirstPipeInstance");

            // C1: Connect a real NamedPipeClientStream (default TokenImpersonationLevel.None) and verify kernel peer SID extraction succeeds BEFORE reading!
            var created = service.CreateSession(thumb, "127.0.0.1", MakeValidCreateReq());
            check(created.Succeeded && created.SessionId is not null, "C1: Allocated RemoteApp session for real Windows pipe");
            var awaitTask = service.AwaitSessionAsync(thumb, "127.0.0.1", created.SessionId!, timeoutSeconds: 15, CancellationToken.None);

            await using (var client = new NamedPipeClientStream(".", pipeName, PipeDirection.InOut, System.IO.Pipes.PipeOptions.Asynchronous))
            {
                await client.ConnectAsync(5000).ConfigureAwait(false);
                var claim = RemoteProtocolV2.EncodeMap(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["sessionId"] = created.SessionId!
                });
                await RemoteAppSessionService.WriteLengthPrefixedAsync(client, claim, CancellationToken.None).ConfigureAwait(false);

                var jobBytes = await RemoteAppSessionService.ReadLengthPrefixedAsync(client, 16 * 1024 * 1024 + 256 * 1024, CancellationToken.None).ConfigureAwait(false);
                var jobMap = jobBytes is not null ? RemoteProtocolV2.TryDecodeControlMap(jobBytes) : null;
                check(jobMap is not null && jobMap.TryGetValue("ok", out var okFlag) && okFlag is true,
                    $"C1: Real Windows Named Pipe authenticated peer SID without RunAsClient impersonation error (code={(jobMap is not null && jobMap.TryGetValue("code", out var jc) ? jc : "ok")})");

                var pkg = jobMap?["packageXml"] as string ?? string.Empty;
                var reply = RemoteProtocolV2.EncodeMap(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["ok"] = true,
                    ["changed"] = true,
                    ["cancelled"] = false,
                    ["dialogResult"] = "OK",
                    ["updatedXml"] = pkg.Replace("</DTS:Executable>", "<!-- win-loopback-ok --></DTS:Executable>")
                }, zeroBuffer: true);
                await RemoteAppSessionService.WriteLengthPrefixedAsync(client, reply, CancellationToken.None).ConfigureAwait(false);
            }

            var outcome = await awaitTask.WaitAsync(TimeSpan.FromSeconds(10)).ConfigureAwait(false);
            check(outcome.Succeeded && outcome.Changed && outcome.UpdatedXml is not null && outcome.UpdatedXml.Contains("win-loopback-ok"),
                "C1: Real Windows Named Pipe round-trip returned mutated XML to AwaitSessionAsync");

            // H5: Pipe squatting detection — a second service attempting to bind an already-open pipe MUST fail closed!
            var squattedPipe = $"Varia.Test.Squat.{Guid.NewGuid():N}";
            using var squatter = new NamedPipeServerStream(squattedPipe, PipeDirection.InOut, NamedPipeServerStream.MaxAllowedServerInstances, PipeTransmissionMode.Byte, System.IO.Pipes.PipeOptions.Asynchronous);
            await using var victimService = new RemoteAppSessionService(policy, audit, rdsProbe, pipeName: squattedPipe);
            victimService.StartPipeListenerIfSupported();
            check(victimService.IsPipeSquatDetected && !victimService.IsPipeListenerActive, "H5: Pre-existing squatter triggers FirstPipeInstance fail-closed detection");
            var denied = victimService.CreateSession(thumb, "127.0.0.1", MakeValidCreateReq());
            check(!denied.Succeeded && denied.HttpStatusCode == 503 && denied.ErrorCode == "PIPE_UNAVAILABLE",
                $"H5: Squatted pipe service refuses CreateSession with 503 PIPE_UNAVAILABLE (got {denied.HttpStatusCode} {denied.ErrorCode})");
        }
        finally
        {
            try { Directory.Delete(temp, recursive: true); } catch { }
        }
    }

    private sealed class NoOpBackendFactory : ISessionBackendFactory
    {
        public ISessionBackend CreateSessionBackend(ValidatedRemotePolicy policy, string? targetBand) => new NoOpBackendSession();

        private sealed class NoOpBackendSession : ISessionBackend
        {
            private readonly Pipe toBackend = new();
            private readonly Pipe fromBackend = new();
            public Stream Input => toBackend.Writer.AsStream();
            public Stream Output => fromBackend.Reader.AsStream();
            public int? ProcessId => null;
            public ValueTask DisposeAsync()
            {
                try { toBackend.Writer.Complete(); } catch { }
                try { fromBackend.Writer.Complete(); } catch { }
                return ValueTask.CompletedTask;
            }
        }
    }

    private sealed class StaticSessionEnvProbe(SessionEnvironmentInfo sessionEnv) : IHostEnvironmentProbe
    {
        public IReadOnlyList<SsisBandCapability> ProbeSsisBands() => [new SsisBandCapability("16.0", "SQL Server 2022", true, null)];
        public IReadOnlyList<string> ProbeOleDbProviders() => [];
        public IReadOnlyList<string> ProbeInstalledExtensions(IReadOnlyList<SsisBandCapability> bands) => [];
        public bool ProbeMsdtcAvailable() => false;
        public SessionEnvironmentInfo ProbeSessionEnvironment() => sessionEnv;
    }

    private sealed class TestTimeProvider(DateTimeOffset initial) : TimeProvider
    {
        private readonly object gate = new();
        private readonly List<ManualTimer> timers = [];
        private DateTimeOffset now = initial;

        public int ActiveTimerCount
        {
            get
            {
                lock (gate) return timers.Count(t => !t.Disposed);
            }
        }

        public bool HasActiveTimerDueAt(DateTimeOffset expectedDueAt)
        {
            lock (gate) return timers.Any(t => !t.Disposed && t.DueAt == expectedDueAt);
        }

        public override DateTimeOffset GetUtcNow()
        {
            lock (gate) return now;
        }

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            lock (gate)
            {
                var due = dueTime == Timeout.InfiniteTimeSpan ? DateTimeOffset.MaxValue : now.Add(dueTime);
                var timer = new ManualTimer(this, callback, state, due);
                timers.Add(timer);
                return timer;
            }
        }

        public void Advance(TimeSpan delta)
        {
            List<ManualTimer> toFire = [];
            lock (gate)
            {
                now = now.Add(delta);
                for (var i = timers.Count - 1; i >= 0; i--)
                {
                    var t = timers[i];
                    if (t.Disposed) { timers.RemoveAt(i); continue; }
                    if (t.DueAt <= now)
                    {
                        timers.RemoveAt(i);
                        toFire.Add(t);
                    }
                }
            }
            foreach (var t in toFire)
            {
                if (!t.Disposed) t.Callback(t.State);
            }
        }

        private sealed class ManualTimer(TestTimeProvider owner, TimerCallback callback, object? state, DateTimeOffset dueAt) : ITimer
        {
            public TimerCallback Callback { get; } = callback;
            public object? State { get; } = state;
            public DateTimeOffset DueAt { get; private set; } = dueAt;
            public bool Disposed { get; private set; }

            public bool Change(TimeSpan dueTime, TimeSpan period)
            {
                lock (owner.gate)
                {
                    if (Disposed) return false;
                    DueAt = dueTime == Timeout.InfiniteTimeSpan ? DateTimeOffset.MaxValue : owner.now.Add(dueTime);
                    return true;
                }
            }

            public void Dispose()
            {
                lock (owner.gate) Disposed = true;
            }

            public ValueTask DisposeAsync()
            {
                Dispose();
                return ValueTask.CompletedTask;
            }
        }
    }

    private sealed class DuplexPipeStream(Stream readStream, Stream writeStream) : Stream
    {
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() => writeStream.Flush();
        public override Task FlushAsync(CancellationToken cancellationToken) => writeStream.FlushAsync(cancellationToken);
        public override int Read(byte[] buffer, int offset, int count) => readStream.Read(buffer, offset, count);
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) => readStream.ReadAsync(buffer, cancellationToken);
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => writeStream.Write(buffer, offset, count);
        public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default) => writeStream.WriteAsync(buffer, cancellationToken);
    }
}
