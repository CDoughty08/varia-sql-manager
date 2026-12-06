using System.Collections.Concurrent;
using System.IO.Pipelines;
using System.Net;
using System.Net.Http.Json;
using System.Net.Security;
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
        if (OperatingSystem.IsWindows())
        {
            CheckWindowsPipeAclExcludesBroadPrincipals(check);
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
                && awaitJson.GetProperty("updatedXml").GetString() == "<DTS:Executable><!-- remoteapp-saved --></DTS:Executable>",
                "Mutated .dtsx XML streamed back over mTLS HTTP/2 /v2/winforms/remoteapp/await");

            // 7. Deterministic 60 s expiry check via TestTimeProvider!
            var expCreated = remoteApp.CreateSession(PairingService.GetSha256Thumbprint(clientCertA), "127.0.0.1", MakeValidCreateReq());
            check(expCreated.Succeeded && expCreated.SessionId is not null, "Allocated expiring session");
            fakeTime.Advance(TimeSpan.FromSeconds(61));
            var expiredClaim = await SimulatePipeClaimAsync(remoteApp, expCreated.SessionId!, ValidUserSidA, writeOutcome: false);
            check(!expiredClaim.Accepted && expiredClaim.ErrorCode == "SESSION_EXPIRED", $"Session expired after 60 s (got {expiredClaim.ErrorCode})");

            // 8. Audit log never leaks package XML!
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
        PackageXmlBase64: Convert.ToBase64String(Encoding.UTF8.GetBytes("<DTS:Executable></DTS:Executable>")),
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

    private sealed class StaticSessionEnvProbe(SessionEnvironmentInfo sessionEnv) : IHostEnvironmentProbe
    {
        public IReadOnlyList<SsisBandCapability> ProbeSsisBands() => [new SsisBandCapability("16.0", "SQL Server 2022", true, null)];
        public bool Probe32BitRuntimeAvailable() => false;
        public IReadOnlyList<string> ProbeOleDbProviders() => [];
        public IReadOnlyList<string> ProbeInstalledExtensions(IReadOnlyList<SsisBandCapability> bands) => [];
        public bool ProbeMsdtcAvailable() => false;
        public SessionEnvironmentInfo ProbeSessionEnvironment() => sessionEnv;
    }

    private sealed class TestTimeProvider(DateTimeOffset initial) : TimeProvider
    {
        private DateTimeOffset now = initial;
        public override DateTimeOffset GetUtcNow() => now;
        public void Advance(TimeSpan delta) => now = now.Add(delta);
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
