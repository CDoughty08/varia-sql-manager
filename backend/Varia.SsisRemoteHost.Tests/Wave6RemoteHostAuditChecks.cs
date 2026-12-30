using System.Collections.Concurrent;
using System.IO.Pipelines;
using System.Net;
using System.Net.Http.Json;
using System.Net.Security;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using Varia.SsisRemoteHost;

namespace Varia.SsisRemoteHost.Tests;

internal static class Wave6RemoteHostAuditChecks
{
    private const string ValidUserSid = "S-1-5-21-3623811015-3361044348-30300820-1001";

    public static async Task RunAsync(Action<bool, string> check)
    {
        CheckC15RemotePolicyFailClosed(check);
        await CheckH45RevocationDisconnectRenewCapSessionCapAndStagedBudgetAsync(check);
        await CheckH45RemoteAppPolicyPasswordAndEvictionAsync(check);
        CheckH47CapabilityProberAndBandForwarding(check);
        CheckM44AuditLoggerAsyncRotationAndRedaction(check);
        await CheckRound2RemoteHostAdversarialFixesAsync(check);
        await CheckUi502AndUi515SecurityFixesAsync(check);
    }

    private static void CheckC15RemotePolicyFailClosed(Action<bool, string> check)
    {
        var temp = CreateTempDir("c15-policy");
        try
        {
            var localFile = Path.Combine(temp, "sample.csv");
            File.WriteAllText(localFile, "a,b\n1,2\n");

            // Empty AllowedRoots MUST fail closed when AllowUnrestrictedFilePaths is false (Option A default).
            var defaultPolicy = new RemotePolicyConfig
            {
                DataDirectory = temp,
                AllowedRoots = []
            }.Validate();
            check(!defaultPolicy.AllowUnrestrictedFilePaths, "C-15: AllowUnrestrictedFilePaths defaults to false");
            check(!defaultPolicy.AllowScriptTasks, "C-15: AllowScriptTasks defaults to false");
            check(!defaultPolicy.TryValidateContainedPath(localFile, out _, out var denyReason) && denyReason is not null,
                "C-15: ValidatedRemotePolicy fails closed on empty AllowedRoots by default");

            var childEnv = defaultPolicy.BuildChildPolicyEnvironment();
            check(childEnv["VARIA_SSIS_ALLOW_SCRIPT_TASKS"] == "0", "C-15: Child env propagates VARIA_SSIS_ALLOW_SCRIPT_TASKS=0");
            check(childEnv["VARIA_SSIS_ALLOW_UNRESTRICTED_FILE_PATHS"] == "0", "C-15: Child env propagates VARIA_SSIS_ALLOW_UNRESTRICTED_FILE_PATHS=0");
            check(!string.IsNullOrEmpty(childEnv["VARIA_SSIS_MAX_STAGED_BYTES"]), "C-15: Child env propagates VARIA_SSIS_MAX_STAGED_BYTES");

            // Explicit opt-in allows local paths while still blocking UNC paths.
            var optInPolicy = new RemotePolicyConfig
            {
                DataDirectory = temp,
                AllowedRoots = [],
                AllowUnrestrictedFilePaths = true,
                AllowScriptTasks = true
            }.Validate();
            check(optInPolicy.TryValidateContainedPath(localFile, out _, out _),
                "C-15: Explicit AllowUnrestrictedFilePaths=true allows non-UNC local paths");
            check(!optInPolicy.TryValidateContainedPath(@"\\fileserver\share\x.csv", out _, out _),
                "C-15: Explicit AllowUnrestrictedFilePaths=true still refuses UNC paths when AllowUncPaths=false");
            var optInEnv = optInPolicy.BuildChildPolicyEnvironment();
            check(optInEnv["VARIA_SSIS_ALLOW_SCRIPT_TASKS"] == "1" && optInEnv["VARIA_SSIS_ALLOW_UNRESTRICTED_FILE_PATHS"] == "1",
                "C-15: Child env propagates opt-in flags accurately");
        }
        finally
        {
            CleanupDir(temp);
        }
    }

    private static async Task CheckH45RevocationDisconnectRenewCapSessionCapAndStagedBudgetAsync(Action<bool, string> check)
    {
        var temp = CreateTempDir("h45-mtls");
        try
        {
            var policy = new RemotePolicyConfig
            {
                BindAddress = "127.0.0.1",
                Port = 0,
                DataDirectory = temp,
                MaxConcurrentRuns = 2,
                MaxConcurrentSessions = 1,
                MaxStagedPayloadBytes = 4096
            }.Validate();

            using var audit = new RemoteAuditLogger(Path.Combine(temp, "audit.jsonl"));
            using var pairing = new PairingService(policy, audit);
            var backendFactory = new BlockingRecordingBackendFactory();
            var bridge = new RemoteSessionBridge(policy, audit, backendFactory);
            var envProbe = new StaticEnvProbe(new SessionEnvironmentInfo(2, false, true, false, false));
            await using var server = new MtlsHostServer(policy, pairing, bridge, audit, envProbe);
            await server.StartAsync();

            var baseUri = server.BoundUri!;

            // 1. /v2/renew replaces old cert 1-for-1 (no shadow certs) and enforces rate cap across rotated certs!
            using var cert1 = EnrollClientCert(pairing, "renew-client");
            var thumb1 = PairingService.GetSha256Thumbprint(cert1);
            using var http1 = CreateMtlsHttp2Client(pairing.ServerFingerprintSha256, cert1);

            X509Certificate2 currentCert = cert1;
            HttpClient currentHttp = http1;
            var ownedCerts = new List<X509Certificate2>();
            var ownedClients = new List<HttpClient>();
            try
            {
                // Perform 3 renewals (each rotating key/cert) — all 3 succeed and each immediately invalidates the prior cert!
                for (var i = 1; i <= 3; i++)
                {
                    var prevCert = currentCert;
                    var prevThumb = PairingService.GetSha256Thumbprint(prevCert);
                    var (nextCert, statusCode) = await RenewClientAsync(currentHttp, baseUri, pairing.ServerFingerprintSha256, $"renew-{i}");
                    check(statusCode == HttpStatusCode.OK && nextCert is not null, $"H-45: Renewal #{i} succeeded (status={(int)statusCode})");
                    ownedCerts.Add(nextCert!);

                    // Old cert MUST be immediately unauthorized (1-for-1 replacement, zero shadow certs)!
                    check(!pairing.IsThumbprintAuthorized(prevThumb), $"H-45: Old cert #{i - 1} immediately invalidated upon renewal #{i}");

                    var nextHttp = CreateMtlsHttp2Client(pairing.ServerFingerprintSha256, nextCert!);
                    ownedClients.Add(nextHttp);
                    currentCert = nextCert!;
                    currentHttp = nextHttp;
                }

                // 4th renewal within the same hour window MUST be rate-limited even though thumbprint rotated!
                var (_, fourthStatus) = await RenewClientAsync(currentHttp, baseUri, pairing.ServerFingerprintSha256, "renew-4");
                check(fourthStatus == HttpStatusCode.TooManyRequests, $"H-45: 4th renewal in lineage window rejected with 429 (got {(int)fourthStatus})");

                // 2. Concurrent /v2/rpc session cap (MaxConcurrentSessions = 1) + ?band=15.0 forwarding + active stream revocation disconnect!
                var rpcStream1Started = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                var reqContent1 = new PushStreamContent(rpcStream1Started);
                using var rpcReq1 = new HttpRequestMessage(HttpMethod.Post, new Uri(baseUri, "/v2/rpc?band=15.0"))
                {
                    Version = HttpVersion.Version20,
                    VersionPolicy = HttpVersionPolicy.RequestVersionExact,
                    Content = reqContent1
                };
                var rpcRespTask1 = currentHttp.SendAsync(rpcReq1, HttpCompletionOption.ResponseHeadersRead);
                await rpcStream1Started.Task.WaitAsync(TimeSpan.FromSeconds(5));
                await backendFactory.FirstBackendCreated.Task.WaitAsync(TimeSpan.FromSeconds(5));
                check(backendFactory.LastTargetBand == "15.0", $"H-47: /v2/rpc?band=15.0 forwarded targetBand='15.0' (got '{backendFactory.LastTargetBand}')");

                // Second concurrent /v2/rpc MUST be rejected with HTTP 429 TOO_MANY_SESSIONS!
                using var cert2 = EnrollClientCert(pairing, "second-client");
                using var http2 = CreateMtlsHttp2Client(pairing.ServerFingerprintSha256, cert2);
                using var rpcReq2 = new HttpRequestMessage(HttpMethod.Post, new Uri(baseUri, "/v2/rpc"))
                {
                    Version = HttpVersion.Version20,
                    VersionPolicy = HttpVersionPolicy.RequestVersionExact,
                    Content = new ByteArrayContent([])
                };
                using var rpcResp2 = await http2.SendAsync(rpcReq2, HttpCompletionOption.ResponseHeadersRead);
                check(rpcResp2.StatusCode == HttpStatusCode.TooManyRequests,
                    $"H-45: Excess concurrent /v2/rpc session rejected with 429 TOO_MANY_SESSIONS (got {(int)rpcResp2.StatusCode})");

                // Revoking the active client cert MUST actively disconnect the live /v2/rpc stream!
                var currentThumb = PairingService.GetSha256Thumbprint(currentCert);
                check(pairing.RevokeClient(currentThumb), "H-45: Revoked live /v2/rpc client cert");
                await backendFactory.FirstBackendDisposed.Task.WaitAsync(TimeSpan.FromSeconds(5));
                check(backendFactory.FirstBackendDisposed.Task.IsCompletedSuccessfully,
                    "H-45: Revoking client cert actively disconnected live /v2/rpc stream and disposed child session");
                reqContent1.Complete();
                try { using var r1 = await rpcRespTask1.WaitAsync(TimeSpan.FromSeconds(3)); } catch { }

                // 3. Out-of-process revocation (modifying revoked.json on disk) actively disconnects a live /v2/rpc stream!
                var liveStream2Started = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                var reqContent2 = new PushStreamContent(liveStream2Started);
                backendFactory.ResetNextDispose();
                using var rpcReq3 = new HttpRequestMessage(HttpMethod.Post, new Uri(baseUri, "/v2/rpc"))
                {
                    Version = HttpVersion.Version20,
                    VersionPolicy = HttpVersionPolicy.RequestVersionExact,
                    Content = reqContent2
                };
                var rpcRespTask3 = http2.SendAsync(rpcReq3, HttpCompletionOption.ResponseHeadersRead);
                await liveStream2Started.Task.WaitAsync(TimeSpan.FromSeconds(5));
                await backendFactory.NextBackendCreated.Task.WaitAsync(TimeSpan.FromSeconds(5));

                var thumb2 = PairingService.GetSha256Thumbprint(cert2);
                var revokedJsonPath = Path.Combine(pairing.PkiDirectory, "revoked.json");
                File.WriteAllText(revokedJsonPath, JsonSerializer.Serialize(new[] { thumb2 }));
                await backendFactory.NextBackendDisposed.Task.WaitAsync(TimeSpan.FromSeconds(5));
                check(backendFactory.NextBackendDisposed.Task.IsCompletedSuccessfully,
                    "H-45: Out-of-process revoked.json update actively disconnected live /v2/rpc stream via sweep timer");
                reqContent2.Complete();
                try { using var r3 = await rpcRespTask3.WaitAsync(TimeSpan.FromSeconds(3)); } catch { }
            }
            finally
            {
                foreach (var c in ownedClients) c.Dispose();
                foreach (var cert in ownedCerts) cert.Dispose();
            }

            // 4. Global & per-session MaxStagedPayloadBytes budget enforced in RemoteSessionBridge!
            {
                var budgetBridge = new RemoteSessionBridge(policy, audit, new EchoOkBackendFactory());
                var c2s = new Pipe();
                var s2c = new Pipe();
                var runTask = budgetBridge.BridgeAsync(
                    c2s.Reader.AsStream(),
                    s2c.Writer.AsStream(),
                    new string('a', 64),
                    "CN=stage-test",
                    "127.0.0.1",
                    null,
                    CancellationToken.None);

                // First stage.begin reserving 3000 bytes succeeds (limit = 4096).
                await SendRequestFrameAsync(c2s.Writer, 1, "ssisHost.stage.begin", new Dictionary<string, object?>
                {
                    ["kind"] = "package",
                    ["totalBytes"] = 3000L,
                    ["expectedChunks"] = 1L
                });
                var r1 = await ReadResponseMapAsync(s2c.Reader.AsStream());
                check(r1.ContainsKey("result"), "H-45: First stage.begin (3000/4096 bytes) succeeded");

                // Second concurrent stage.begin reserving 2000 bytes overflows global 4096 cap -> rejected with TOO_LARGE!
                await SendRequestFrameAsync(c2s.Writer, 2, "ssisHost.stage.begin", new Dictionary<string, object?>
                {
                    ["kind"] = "package",
                    ["totalBytes"] = 2000L,
                    ["expectedChunks"] = 1L
                });
                var r2 = await ReadResponseMapAsync(s2c.Reader.AsStream());
                var err2 = r2.TryGetValue("error", out var eo2) ? eo2 as Dictionary<string, object?> : null;
                check((string?)err2?["code"] == "TOO_LARGE",
                    $"H-45: Concurrent stage.begin exceeding MaxStagedPayloadBytes rejected with TOO_LARGE (got '{err2?["code"]}')");

                await c2s.Writer.CompleteAsync();
                await runTask.WaitAsync(TimeSpan.FromSeconds(5));
                check(budgetBridge.GlobalStagedReservedBytes == 0,
                    $"H-45: Global staged byte budget released cleanly on session close (remaining={budgetBridge.GlobalStagedReservedBytes})");
            }
        }
        finally
        {
            CleanupDir(temp);
        }
    }

    private static async Task CheckH45RemoteAppPolicyPasswordAndEvictionAsync(Action<bool, string> check)
    {
        var temp = CreateTempDir("h45-remoteapp");
        try
        {
            var fakeTime = new ManualTimeProvider(new DateTimeOffset(2026, 8, 1, 12, 0, 0, TimeSpan.Zero));
            var policy = new RemotePolicyConfig
            {
                DataDirectory = temp,
                AllowRemoteWinForms = true,
                AllowScriptTasks = false,
                AllowExecuteProcess = false,
                MappedUserSid = ValidUserSid,
                AllowedRoots = [temp]
            }.Validate();
            var rdsProbe = new StaticEnvProbe(new SessionEnvironmentInfo(0, true, false, IsWindowsServer: true, IsRdsRemoteAppSupported: true));
            using var audit = new RemoteAuditLogger(Path.Combine(temp, "audit.jsonl"), timeProvider: fakeTime);
            await using var service = new RemoteAppSessionService(
                policy,
                audit,
                rdsProbe,
                fakeTime,
                sessionTtl: TimeSpan.FromSeconds(60),
                completedRetentionTtl: TimeSpan.FromSeconds(30));

            var thumb = new string('d', 64);

            // 1. Disallowed ScriptTask XML rejected server-side with 403 BEFORE allocating an RDS session!
            var scriptPkgXml = "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executables><DTS:Executable DTS:CreationName=\"Microsoft.ScriptTask\" /></DTS:Executables></DTS:Executable>";
            var denied = service.CreateSession(thumb, "127.0.0.1", new RemoteAppSessionCreateRequest(
                "task", "16.0", Convert.ToBase64String(Encoding.UTF8.GetBytes(scriptPkgXml)),
                "{11111111-1111-1111-1111-111111111111}", null, "ST", null, null));
            check(!denied.Succeeded && denied.HttpStatusCode == 403 && denied.ErrorCode == "POLICY_TASK_DENIED",
                $"H-45: Tier 2B RDS CreateSession rejected disallowed ScriptTask with 403 POLICY_TASK_DENIED (got {denied.HttpStatusCode} {denied.ErrorCode})");
            check(service.ActiveSessionCount == 0, "H-45: Denied RDS session did not consume a slot");

            // 2. Allowed XML with PackagePassword forwards password + policy map over pipe, AND un-awaited completed session is evicted after retention TTL!
            var okXml = "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"0\"></DTS:Executable>";
            var created = service.CreateSession(thumb, "127.0.0.1", new RemoteAppSessionCreateRequest(
                "task", "16.0", Convert.ToBase64String(Encoding.UTF8.GetBytes(okXml)),
                "{11111111-1111-1111-1111-111111111111}", null, "SafeTask", null, null,
                PackagePassword: "EncryptedPkgPassword!99"));
            check(created.Succeeded && created.SessionId is not null, "H-45: Valid RDS session with PackagePassword allocated");

            var c2s = new Pipe();
            var s2c = new Pipe();
            using var serverStream = new DuplexStream(c2s.Reader.AsStream(), s2c.Writer.AsStream());
            using var clientStream = new DuplexStream(s2c.Reader.AsStream(), c2s.Writer.AsStream());
            var serverTask = service.HandlePipeClientStreamAsync(serverStream, ValidUserSid, CancellationToken.None);

            var claimBytes = RemoteProtocolV2.EncodeMap(new Dictionary<string, object?> { ["sessionId"] = created.SessionId! });
            await RemoteAppSessionService.WriteLengthPrefixedAsync(clientStream, claimBytes, CancellationToken.None);
            var jobBytes = await RemoteAppSessionService.ReadLengthPrefixedAsync(clientStream, 16 * 1024 * 1024, CancellationToken.None);
            var jobMap = jobBytes is not null ? RemoteProtocolV2.TryDecodeControlMap(jobBytes) : null;
            check(jobMap is not null
                && (string?)jobMap["packagePassword"] == "EncryptedPkgPassword!99"
                && jobMap.TryGetValue("policy", out var polObj)
                && polObj is Dictionary<string, object?> polMap
                && polMap.TryGetValue("allowScriptTasks", out var ast) && ast is false
                && polMap.TryGetValue("allowedRoots", out var ar) && ar is List<object?> roots && roots.Count == 1,
                "H-45: Tier 2B Named Pipe forwarded both packagePassword and active policy map");

            // Complete session WITHOUT anyone calling AwaitSessionAsync!
            var replyBytes = RemoteProtocolV2.EncodeMap(new Dictionary<string, object?>
            {
                ["ok"] = true,
                ["changed"] = true,
                ["cancelled"] = false,
                ["dialogResult"] = "OK",
                ["updatedXml"] = okXml
            });
            await RemoteAppSessionService.WriteLengthPrefixedAsync(clientStream, replyBytes, CancellationToken.None);
            await c2s.Writer.CompleteAsync();
            await serverTask.WaitAsync(TimeSpan.FromSeconds(5));

            check(service.ActiveSessionCount == 1, "H-45: Completed un-awaited session retained briefly until retention TTL");
            fakeTime.Advance(TimeSpan.FromSeconds(31));
            check(service.ActiveSessionCount == 0, "H-45: Un-awaited completed RDS session evicted & zeroed after retention TTL (no 16-slot leak)");
        }
        finally
        {
            CleanupDir(temp);
        }
    }

    private static void CheckH47CapabilityProberAndBandForwarding(Action<bool, string> check)
    {
        var temp = CreateTempDir("h47-caps");
        try
        {
            var probe = new StaticEnvProbe(new SessionEnvironmentInfo(2, false, true, false, false));

            // x64-only host reports Supports64BitRuntime=true and ignores legacy allow32BitRuntime policy JSON cleanly.
            var x64Dir = Path.Combine(temp, "x64only");
            Directory.CreateDirectory(x64Dir);
            var x64Host = Path.Combine(x64Dir, "Varia.SsisHost.exe");
            WriteMinimalPeHeader(x64Host, machine: 0x8664 /* AMD64 */);
            var legacyJson = $$"""{ "dataDirectory": "{{temp.Replace("\\", "\\\\")}}", "allow32BitRuntime": true, "ssisHostExecutablePath": "{{x64Host.Replace("\\", "\\\\")}}" }""";
            var loadedLegacy = JsonSerializer.Deserialize<RemotePolicyConfig>(legacyJson, RemotePolicyConfig.JsonOptions)!.Validate();
            var capsX64Only = CapabilityProber.Probe(loadedLegacy, probe);
            check(capsX64Only.Supports64BitRuntime,
                "H-47: CapabilityProber reports x64-only capabilities and ignores legacy allow32BitRuntime policy JSON cleanly");
        }
        finally
        {
            CleanupDir(temp);
        }
    }

    private static void CheckM44AuditLoggerAsyncRotationAndRedaction(Action<bool, string> check)
    {
        var temp = CreateTempDir("m44-audit");
        try
        {
            var auditPath = Path.Combine(temp, "audit.jsonl");

            // 1. Async channel non-blocking writes + flush on Dispose + rotation with bounded files!
            using (var logger = new RemoteAuditLogger(auditPath, maxFileBytes: 400, maxRotatedFiles: 2))
            {
                for (var i = 0; i < 20; i++)
                {
                    logger.Record(
                        "rpc.request",
                        "ok",
                        remoteIp: "127.0.0.1",
                        method: "ssisHost.execute",
                        reason: $"Batch item #{i} with padding to exceed small rotation threshold cleanly");
                }
            }

            check(File.Exists(auditPath), "M-44: Active audit.jsonl flushed on Dispose");
            check(File.Exists(auditPath + ".1"), "M-44: Log rotation created audit.jsonl.1 when exceeding maxFileBytes");
            check(!File.Exists(auditPath + ".3"), "M-44: Log rotation enforced maxRotatedFiles=2 cap");

            // 2. Complete secret redaction: apikey, SAS sig=, PEM private key, Bearer, SharedAccessSignature, URL user:pass@!
            var pemSecret = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n-----END PRIVATE KEY-----";
            var sanitized = RemoteAuditLogger.Sanitize(
                $"Failed apikey=SuperApiKey777 api_key=KeyTwo888 url=https://svc:UrlPass99!@storage.blob.core.windows.net/c?sv=2024-01-01&sig=AzureSasSigXYZ123 privateKey=PrivVal456 {pemSecret}",
                maxChars: 1024) ?? string.Empty;

            check(!sanitized.Contains("SuperApiKey777", StringComparison.Ordinal), "M-44: Scrubbed apikey=");
            check(!sanitized.Contains("KeyTwo888", StringComparison.Ordinal), "M-44: Scrubbed api_key=");
            check(!sanitized.Contains("UrlPass99!", StringComparison.Ordinal), "M-44: Scrubbed URL embedded password");
            check(!sanitized.Contains("AzureSasSigXYZ123", StringComparison.Ordinal), "M-44: Scrubbed Azure SAS sig= query token");
            check(!sanitized.Contains("PrivVal456", StringComparison.Ordinal), "M-44: Scrubbed privateKey=");
            check(!sanitized.Contains("MIIEvQIBADAN", StringComparison.Ordinal), "M-44: Scrubbed PEM private key block");
            check(sanitized.Contains("[REDACTED_PRIVATE_KEY]", StringComparison.Ordinal), "M-44: Emitted [REDACTED_PRIVATE_KEY] marker");
        }
        finally
        {
            CleanupDir(temp);
        }
    }

    private static async Task CheckRound2RemoteHostAdversarialFixesAsync(Action<bool, string> check)
    {
        var temp = CreateTempDir("r2-remotehost");
        try
        {
            // R2 #3: Base64 padding calculation (len % 3 == 0, 1, 2; incl. 1 MiB & 2 MiB) + end-to-end stage.chunk!
            foreach (var rawLen in new[] { 1, 2, 3, 1000, 1001, 1002, 1048576, 2097152 })
            {
                var b64 = Convert.ToBase64String(new byte[rawLen]);
                var calc = RemoteSessionBridge.ComputeBase64DecodedByteLength(b64);
                check(calc == rawLen, $"R2-#3: Base64 decoded byte length exact for len={rawLen} (mod3={rawLen % 3}, got {calc})");
            }

            var stagePolicy = new RemotePolicyConfig
            {
                DataDirectory = temp,
                MaxConcurrentRuns = 1,
                MaxConcurrentSessions = 4,
                MaxStagedPayloadBytes = 100_000
            }.Validate();
            using var audit = new RemoteAuditLogger(Path.Combine(temp, "audit-r2.jsonl"));

            // End-to-end stage.begin + stage.chunk for len % 3 == 0, 1, 2!
            {
                var bridge = new RemoteSessionBridge(stagePolicy, audit, new EchoOkBackendFactory());
                var c2s = new Pipe();
                var s2c = new Pipe();
                var runTask = bridge.BridgeAsync(
                    c2s.Reader.AsStream(), s2c.Writer.AsStream(),
                    new string('b', 64), "CN=b64-test", "127.0.0.1", null, CancellationToken.None);

                uint reqId = 1;
                foreach (var exactLen in new[] { 1000, 1001, 1002 })
                {
                    await SendRequestFrameAsync(c2s.Writer, reqId, "ssisHost.stage.begin", new Dictionary<string, object?>
                    {
                        ["kind"] = "package",
                        ["totalBytes"] = (long)exactLen,
                        ["expectedChunks"] = 1L
                    });
                    var beginResp = await ReadResponseMapAsync(s2c.Reader.AsStream());
                    var stageId = (string?)((Dictionary<string, object?>)beginResp["result"]!)["stageId"];
                    reqId++;

                    var chunkB64 = Convert.ToBase64String(new byte[exactLen]);
                    await SendRequestFrameAsync(c2s.Writer, reqId, "ssisHost.stage.chunk", new Dictionary<string, object?>
                    {
                        ["stageId"] = stageId,
                        ["index"] = 0L,
                        ["dataBase64"] = chunkB64
                    });
                    var chunkResp = await ReadResponseMapAsync(s2c.Reader.AsStream());
                    check(chunkResp.ContainsKey("result"), $"R2-#3: ssisHost.stage.chunk accepted exact base64 payload len={exactLen} (mod3={exactLen % 3})");
                    reqId++;

                    // One extra byte MUST still be rejected with TOO_LARGE.
                    await SendRequestFrameAsync(c2s.Writer, reqId, "ssisHost.stage.chunk", new Dictionary<string, object?>
                    {
                        ["stageId"] = stageId,
                        ["index"] = 1L,
                        ["dataBase64"] = Convert.ToBase64String(new byte[1])
                    });
                    var overResp = await ReadResponseMapAsync(s2c.Reader.AsStream());
                    var overErr = overResp.TryGetValue("error", out var oe) ? oe as Dictionary<string, object?> : null;
                    check((string?)overErr?["code"] == "TOO_LARGE", $"R2-#3: Extra byte past declared len={exactLen} rejected with TOO_LARGE");
                    reqId++;

                    await SendRequestFrameAsync(c2s.Writer, reqId, "ssisHost.stage.abort", new Dictionary<string, object?> { ["stageId"] = stageId });
                    _ = await ReadResponseMapAsync(s2c.Reader.AsStream());
                    reqId++;
                }

                await c2s.Writer.CompleteAsync();
                await runTask.WaitAsync(TimeSpan.FromSeconds(5));
                check(bridge.GlobalStagedReservedBytes == 0, "R2-#3: All staged bytes released after base64 padding test");
            }

            // R2 #9: SessionStageTracker accounting — CONCURRENCY_LIMIT, stage.commit (ok vs SHA-256 fail), validation-error non-release!
            {
                var bridge = new RemoteSessionBridge(stagePolicy, audit, new EchoOkBackendFactory());
                using var tracker = bridge.CreateStageTrackerForTests();

                check(tracker.TryReserveStageBegin(1, 5000), "R2-#9: Reserved 5000 bytes for stage-1");
                tracker.OnStageBeginCompleted(1, "stage-1");
                check(bridge.GlobalStagedReservedBytes == 5000, "R2-#9: GlobalStagedReservedBytes == 5000 after begin");

                // 1. CONCURRENCY_LIMIT rejection removes pendingConsumes without releasing active stage!
                tracker.TrackStageConsumption(2, "stage-1", RemoteSessionBridge.StageConsumeKind.Consumer);
                tracker.OnRequestRejectedLocally(2);
                check(tracker.PendingConsumeCount == 0 && bridge.GlobalStagedReservedBytes == 5000,
                    $"R2-#9: Local CONCURRENCY_LIMIT cleans pendingConsumes (count={tracker.PendingConsumeCount}) while keeping 5000 bytes reserved");

                // 2. Successful stage.commit keeps 5000 bytes reserved!
                tracker.TrackStageConsumption(3, "stage-1", RemoteSessionBridge.StageConsumeKind.Commit);
                tracker.OnRequestCompleted(3, new Dictionary<string, object?> { ["result"] = new Dictionary<string, object?> { ["committed"] = true } });
                check(bridge.GlobalStagedReservedBytes == 5000, "R2-#9: Successful stage.commit preserves 5000 reserved bytes");

                // 3. Consumer INVALID_PARAMS error before StageStore.Abort MUST NOT prematurely zero globalStagedReservedBytes!
                tracker.TrackStageConsumption(4, "stage-1", RemoteSessionBridge.StageConsumeKind.Consumer);
                tracker.OnRequestCompleted(4, new Dictionary<string, object?>
                {
                    ["error"] = new Dictionary<string, object?> { ["code"] = "INVALID_PARAMS", ["message"] = "Missing packageEntryName" }
                });
                check(bridge.GlobalStagedReservedBytes == 5000,
                    $"R2-#9: Pre-consumption INVALID_PARAMS error does NOT prematurely zero GlobalStagedReservedBytes (got {bridge.GlobalStagedReservedBytes})");

                // 4. Failed SHA-256 stage.commit deletes child stage -> releases 5000 reserved bytes!
                tracker.TrackStageConsumption(5, "stage-1", RemoteSessionBridge.StageConsumeKind.Commit);
                tracker.OnRequestCompleted(5, new Dictionary<string, object?>
                {
                    ["error"] = new Dictionary<string, object?> { ["code"] = "INVALID_PARAMS", ["message"] = "Staged snapshot SHA-256 digest did not match." }
                });
                check(bridge.GlobalStagedReservedBytes == 0,
                    $"R2-#9: Failed SHA-256 stage.commit releases reserved bytes (got {bridge.GlobalStagedReservedBytes})");
            }

            // R2 #8: RemoteAppSessionService atomic MaxActiveSessions + full XML policy!
            {
                var rdsPolicy = new RemotePolicyConfig
                {
                    DataDirectory = temp,
                    AllowRemoteWinForms = true,
                    AllowScriptTasks = false,
                    AllowExecuteProcess = false,
                    AllowPrivateTargetHosts = false,
                    MappedUserSid = ValidUserSid,
                    AllowedRoots = [temp]
                }.Validate();
                var rdsProbe = new StaticEnvProbe(new SessionEnvironmentInfo(0, true, false, IsWindowsServer: true, IsRdsRemoteAppSupported: true));
                await using var service = new RemoteAppSessionService(rdsPolicy, audit, rdsProbe);

                // Full XML policy checks on Tier 2B RDS server-side validation:
                var deniedPayloads = new (string Label, string Xml)[]
                {
                    ("Nested HttpConnection ProxyURL SSRF", "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:ConnectionManagers><DTS:ConnectionManager DTS:CreationName=\"HTTP\"><DTS:ObjectData><DTS:ConnectionManager><DTS:HttpConnection DTS:ServerURL=\"https://93.184.216.34/api\" DTS:ProxyURL=\"http://169.254.169.254:80\" /></DTS:ConnectionManager></DTS:ObjectData></DTS:ConnectionManager></DTS:ConnectionManagers></DTS:Executable>"),
                    ("ODATA Service Document Url SSRF", "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:ConnectionManagers><DTS:ConnectionManager DTS:CreationName=\"ODATA\"><DTS:ObjectData><DTS:ConnectionManager DTS:ConnectionString=\"Service Document Url=http://169.254.169.254/odata\" /></DTS:ObjectData></DTS:ConnectionManager></DTS:ConnectionManagers></DTS:Executable>"),
                    ("ODBC FILEDSN outside root", "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:ConnectionManagers><DTS:ConnectionManager DTS:CreationName=\"ODBC\"><DTS:ObjectData><DTS:ConnectionManager DTS:ConnectionString=\"FILEDSN=C:\\Windows\\win.ini\" /></DTS:ObjectData></DTS:ConnectionManager></DTS:ConnectionManagers></DTS:Executable>"),
                    ("Excel OLEDB outside root", "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:ConnectionManagers><DTS:ConnectionManager DTS:CreationName=\"EXCEL\"><DTS:ObjectData><DTS:ConnectionManager DTS:ConnectionString=\"Provider=Microsoft.ACE.OLEDB.12.0;Data Source=C:\\Windows\\book.xlsx\" /></DTS:ObjectData></DTS:ConnectionManager></DTS:ConnectionManagers></DTS:Executable>"),
                    ("Data Flow ScriptLanguage property", "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executables><DTS:Executable DTS:CreationName=\"Microsoft.Pipeline\"><DTS:ObjectData><pipeline><components><component id=\"1\" name=\"C\" componentClassID=\"Custom\"><properties><property name=\"ScriptLanguage\">CSharp</property></properties></component></components></pipeline></DTS:ObjectData></DTS:Executable></DTS:Executables></DTS:Executable>"),
                    ("Legacy DTS:Property ScriptTask", "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executable><DTS:Property DTS:Name=\"CreationName\">Microsoft.ScriptTask</DTS:Property></DTS:Executable></DTS:Executable>"),
                    ("XMLTask variable source", "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executables><DTS:Executable DTS:CreationName=\"Microsoft.XMLTask\"><DTS:ObjectData><XMLTaskData SourceType=\"Variable\" Source=\"User::Path\" /></DTS:ObjectData></DTS:Executable></DTS:Executables></DTS:Executable>"),
                    ("BulkInsertTask outside root", "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executables><DTS:Executable DTS:CreationName=\"Microsoft.BulkInsertTask\"><DTS:ObjectData><BulkInsertTaskData FormatFile=\"C:\\Windows\\fmt.xml\" /></DTS:ObjectData></DTS:Executable></DTS:Executables></DTS:Executable>"),
                    ("WebServiceTask dynamic WSDLFile expression", "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Executables><DTS:Executable DTS:CreationName=\"Microsoft.WebServiceTask\"><DTS:PropertyExpression DTS:Name=\"WSDLFile\">@[User::Wsdl]</DTS:PropertyExpression></DTS:Executable></DTS:Executables></DTS:Executable>")
                };
                foreach (var (label, xml) in deniedPayloads)
                {
                    var violation = service.ValidateRemoteAppPackageXmlPolicy(Encoding.UTF8.GetBytes(xml));
                    check(violation is not null, $"R2-#8: Tier 2B RemoteApp XML policy rejected {label}");
                }

                // Atomic MaxActiveSessions under parallel burst of 32 CreateSession calls!
                var safeXmlB64 = Convert.ToBase64String(Encoding.UTF8.GetBytes("<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"0\" />"));
                var thumb = new string('e', 64);
                var results = new ConcurrentBag<RemoteAppSessionCreateOutcome>();
                Parallel.For(0, 32, _ =>
                {
                    results.Add(service.CreateSession(thumb, "127.0.0.1", new RemoteAppSessionCreateRequest(
                        "task", "16.0", safeXmlB64, "{11111111-1111-1111-1111-111111111111}", null, "T", null, null)));
                });
                var okCount = results.Count(r => r.Succeeded);
                var rateLimitedCount = results.Count(r => !r.Succeeded && r.HttpStatusCode == 429);
                check(okCount == RemoteAppSessionService.MaxActiveSessions && rateLimitedCount == 32 - RemoteAppSessionService.MaxActiveSessions,
                    $"R2-#8: Atomic MaxActiveSessions admitted exactly {okCount}/{RemoteAppSessionService.MaxActiveSessions} under 32-way burst (429s={rateLimitedCount})");
            }

            // R2 #19: PairingService.RenewClient invalid CSR does NOT burn renewal quota!
            {
                var pkiDir = Path.Combine(temp, "pairing-r2");
                Directory.CreateDirectory(pkiDir);
                var pPolicy = new RemotePolicyConfig { DataDirectory = pkiDir }.Validate();
                using var pairing = new PairingService(pPolicy, audit);
                using var clientCert = EnrollClientCert(pairing, "quota-test");

                // 5 invalid CSR attempts MUST return 400 and MUST NOT burn the 3/hour renewal quota!
                for (var i = 0; i < 5; i++)
                {
                    var bad = pairing.RenewClient(clientCert, "NOT-A-VALID-CSR", "127.0.0.1");
                    check(!bad.Succeeded && bad.HttpStatusCode == 400, $"R2-#19: Invalid CSR #{i + 1} returned 400");
                }

                // Now 3 valid renewals MUST all succeed!
                X509Certificate2 current = clientCert;
                var toDispose = new List<X509Certificate2>();
                try
                {
                    for (var i = 1; i <= 3; i++)
                    {
                        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
                        var csr = new CertificateRequest(new X500DistinguishedName($"CN=valid-{i}"), key, HashAlgorithmName.SHA256);
                        var renewed = pairing.RenewClient(current, csr.CreateSigningRequestPem(), "127.0.0.1");
                        check(renewed.Succeeded && renewed.HttpStatusCode == 200 && renewed.ClientCertPem is not null,
                            $"R2-#19: Valid renewal #{i} succeeded after 5 invalid CSRs (quota not burned)");
                        var nextCert = X509Certificate2.CreateFromPem(renewed.ClientCertPem!);
                        toDispose.Add(nextCert);
                        current = nextCert;
                    }
                }
                finally
                {
                    foreach (var c in toDispose) c.Dispose();
                }
            }

            // R2 #23: RemoteAuditLogger JSON/single-URL/ODBC-brace redaction + transient I/O recovery!
            {
                var sanJson = RemoteAuditLogger.Sanitize("{\"apiKey\":\"sk-json-99\",\"password\":\"jsonPass!\",\"token\":\"tokJson123\"}") ?? string.Empty;
                check(!sanJson.Contains("sk-json-99", StringComparison.Ordinal)
                    && !sanJson.Contains("jsonPass!", StringComparison.Ordinal)
                    && !sanJson.Contains("tokJson123", StringComparison.Ordinal),
                    $"R2-#23: JSON-quoted secrets redacted (got '{sanJson}')");

                var sanUrl = RemoteAuditLogger.Sanitize("Fetch https://ghp_secretToken99@github.com/org/repo and https://:onlyPass77@host/db") ?? string.Empty;
                check(!sanUrl.Contains("ghp_secretToken99", StringComparison.Ordinal)
                    && !sanUrl.Contains("onlyPass77", StringComparison.Ordinal),
                    $"R2-#23: Single-part and empty-user URL tokens redacted (got '{sanUrl}')");

                var sanBrace = RemoteAuditLogger.Sanitize("Driver={ODBC};Pwd={semi;colon;pass};Server=srv") ?? string.Empty;
                check(!sanBrace.Contains("semi", StringComparison.Ordinal) && !sanBrace.Contains("colon", StringComparison.Ordinal) && !sanBrace.Contains("pass", StringComparison.Ordinal),
                    $"R2-#23: ODBC brace-quoted Pwd={{a;b}} fully redacted (got '{sanBrace}')");

                // Transient I/O resilience: lock audit.jsonl exclusively so first write fails with IOException,
                // then release lock and verify subsequent entries are written (background writer loop survived)!
                var resilientPath = Path.Combine(temp, "resilient-audit.jsonl");
                File.WriteAllText(resilientPath, string.Empty);
                using (var resilientLogger = new RemoteAuditLogger(resilientPath))
                {
                    using (var lockStream = new FileStream(resilientPath, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
                    {
                        resilientLogger.Record("test.transient", "ok", reason: "during-exclusive-lock");
                        await Task.Delay(120);
                    }
                    resilientLogger.Record("test.recovered", "ok", reason: "after-lock-released");
                }
                var logText = File.ReadAllText(resilientPath);
                check(logText.Contains("after-lock-released", StringComparison.Ordinal),
                    "R2-#23: RemoteAuditLogger writer loop survived transient IOException and wrote subsequent entries");
            }
        }
        finally
        {
            CleanupDir(temp);
        }
    }

    private static async Task CheckUi502AndUi515SecurityFixesAsync(Action<bool, string> check)
    {
        var temp = CreateTempDir("ui502-ui515");
        try
        {
            // 1. UI-502 (#1730): Full SSIS string literal unescaper (\xHHHH, \uHHHH, standard escapes, fail-closed on malformed/unrecognized/NUL).
            check(RemoteAppSessionService.TryExtractSimpleStringLiteral(@"""http://\x0031\x0036\x0039.254.169.254/""") == "http://169.254.169.254/",
                "UI-502: RemoteApp TryExtractSimpleStringLiteral decodes \\xHHHH escapes");
            check(RemoteAppSessionService.TryExtractSimpleStringLiteral(@"""C:\u005cWindows\u005Cwin.ini""") == @"C:\Windows\win.ini",
                "UI-502: RemoteApp TryExtractSimpleStringLiteral decodes \\uHHHH escapes");
            check(RemoteAppSessionService.TryExtractSimpleStringLiteral(@"""a\""b\\c\n\r\t""") == "a\"b\\c\n\r\t",
                "UI-502: RemoteApp TryExtractSimpleStringLiteral decodes standard SSIS escapes");
            check(RemoteAppSessionService.TryExtractSimpleStringLiteral(@"""http://\x31example.com/""") is null,
                "UI-502: RemoteApp TryExtractSimpleStringLiteral fails closed on short \\x escape");
            check(RemoteAppSessionService.TryExtractSimpleStringLiteral(@"""http://\uZZZZ.example.com/""") is null,
                "UI-502: RemoteApp TryExtractSimpleStringLiteral fails closed on invalid hex \\u escape");
            check(RemoteAppSessionService.TryExtractSimpleStringLiteral(@"""C:\qWindows\win.ini""") is null,
                "UI-502: RemoteApp TryExtractSimpleStringLiteral fails closed on unrecognized escape");
            check(RemoteAppSessionService.TryExtractSimpleStringLiteral(@"""http://169.254.169.254\x0000.example.com/""") is null
                && RemoteAppSessionService.TryExtractSimpleStringLiteral(@"""http://169.254.169.254\0.example.com/""") is null,
                "UI-502: RemoteApp TryExtractSimpleStringLiteral fails closed on NUL-byte escape");
            check(RemoteAppSessionService.TryExtractSimpleStringLiteral(@"""http://a"" + ""/b""") is null,
                "UI-502: RemoteApp TryExtractSimpleStringLiteral fails closed on compound expression");

            var allowedFile = Path.Combine(temp, "ok.csv");
            File.WriteAllText(allowedFile, "id\n1\n");

            var rdsPolicy = new RemotePolicyConfig
            {
                BindAddress = "127.0.0.1",
                Port = 0,
                DataDirectory = temp,
                AllowRemoteWinForms = true,
                AllowScriptTasks = false,
                AllowExecuteProcess = false,
                AllowPrivateTargetHosts = false,
                MappedUserSid = ValidUserSid,
                AllowedRoots = [temp]
            }.Validate();
            var rdsProbe = new StaticEnvProbe(new SessionEnvironmentInfo(0, true, false, IsWindowsServer: true, IsRdsRemoteAppSupported: true));
            using var audit = new RemoteAuditLogger(Path.Combine(temp, "audit-ui502-515.jsonl"));
            await using var remoteApp = new RemoteAppSessionService(rdsPolicy, audit, rdsProbe, pipeName: "varia-ui515-pipe-" + Guid.NewGuid().ToString("N"));

            var bypassPayloads = new (string Label, string Xml, string ExpectedCode)[]
            {
                (
                    "HTTP PropertyExpression \\xHHHH SSRF",
                    "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:ConnectionManagers><DTS:ConnectionManager DTS:CreationName=\"HTTP\"><DTS:PropertyExpression DTS:Name=\"ServerURL\">\"http://\\x0031\\x0036\\x0039.254.169.254/latest/meta-data/\"</DTS:PropertyExpression></DTS:ConnectionManager></DTS:ConnectionManagers></DTS:Executable>",
                    "SSRF_BLOCKED"
                ),
                (
                    "HTTP PropertyExpression \\uHHHH SSRF",
                    "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:ConnectionManagers><DTS:ConnectionManager DTS:CreationName=\"HTTP\"><DTS:PropertyExpression DTS:Name=\"ServerURL\">\"http://\\u0031\\u0036\\u0039.254.169.254/\"</DTS:PropertyExpression></DTS:ConnectionManager></DTS:ConnectionManagers></DTS:Executable>",
                    "SSRF_BLOCKED"
                ),
                (
                    "FILE PropertyExpression \\xHHHH AllowedRoots bypass",
                    "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:ConnectionManagers><DTS:ConnectionManager DTS:CreationName=\"FILE\"><DTS:PropertyExpression DTS:Name=\"ConnectionString\">\"C:\\x005cWindows\\x005cwin.ini\"</DTS:PropertyExpression></DTS:ConnectionManager></DTS:ConnectionManagers></DTS:Executable>",
                    "POLICY_PATH_DENIED"
                ),
                (
                    "FILE PropertyExpression \\uHHHH AllowedRoots bypass",
                    "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:ConnectionManagers><DTS:ConnectionManager DTS:CreationName=\"FILE\"><DTS:PropertyExpression DTS:Name=\"ConnectionString\">\"C:\\u005cWindows\\u005cSystem32\\u005ccmd.exe\"</DTS:PropertyExpression></DTS:ConnectionManager></DTS:ConnectionManagers></DTS:Executable>",
                    "POLICY_PATH_DENIED"
                ),
                (
                    "HTTP PropertyExpression malformed \\x escape fail-closed",
                    "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:ConnectionManagers><DTS:ConnectionManager DTS:CreationName=\"HTTP\"><DTS:PropertyExpression DTS:Name=\"ServerURL\">\"http://\\x31example.com/\"</DTS:PropertyExpression></DTS:ConnectionManager></DTS:ConnectionManagers></DTS:Executable>",
                    "SSRF_BLOCKED"
                )
            };
            foreach (var (label, xml, expectedCode) in bypassPayloads)
            {
                var v = remoteApp.ValidateRemoteAppPackageXmlPolicy(Encoding.UTF8.GetBytes(xml));
                check(v is not null && v.Value.Code == expectedCode,
                    $"UI-502: RemoteApp XML policy blocked {label} with {expectedCode} (got {v?.Code ?? "ALLOWED"})");
            }

            var allowedExprXml = $"<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"0\"><DTS:ConnectionManagers><DTS:ConnectionManager DTS:CreationName=\"FILE\"><DTS:PropertyExpression DTS:Name=\"ConnectionString\">\"{allowedFile.Replace("\\", "\\\\")}\"</DTS:PropertyExpression></DTS:ConnectionManager></DTS:ConnectionManagers></DTS:Executable>";
            var allowedViolation = remoteApp.ValidateRemoteAppPackageXmlPolicy(Encoding.UTF8.GetBytes(allowedExprXml));
            check(allowedViolation is null,
                $"UI-502: RemoteApp XML policy still permits valid escaped literal inside AllowedRoots (got {allowedViolation?.Code ?? "ok"})");

            // 2. UI-515 (#1743): MtlsHostServer.HandleRemoteAppAwaitSessionAsync cancels in-flight await immediately on
            //    certificate revocation (both direct ClientRevoked and out-of-process revoked.json sweep) and NEVER returns updatedXml to a revoked client!
            using var pairing = new PairingService(rdsPolicy, audit);
            var bridge = new RemoteSessionBridge(rdsPolicy, audit, new EchoOkBackendFactory());
            await using var server = new MtlsHostServer(rdsPolicy, pairing, bridge, audit, rdsProbe, remoteApp);
            await server.StartAsync();
            var baseUri = server.BoundUri!;

            static async Task WaitForTrackedStreamAsync(MtlsHostServer srv, int expectedCount)
            {
                var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(5);
                while (srv.ActiveTrackedStreamCount < expectedCount && DateTime.UtcNow < deadline)
                {
                    await Task.Delay(10);
                }
            }

            var safePkgB64 = Convert.ToBase64String(Encoding.UTF8.GetBytes("<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"0\"></DTS:Executable>"));

            // (a) Direct ClientRevoked cancels a 600s RemoteApp await immediately with 403 CLIENT_CERT_REVOKED_OR_UNTRUSTED!
            using (var certA = EnrollClientCert(pairing, "ui515-direct"))
            using (var httpA = CreateMtlsHttp2Client(pairing.ServerFingerprintSha256, certA))
            {
                var thumbA = PairingService.GetSha256Thumbprint(certA);
                var sessA = remoteApp.CreateSession(thumbA, "127.0.0.1", new RemoteAppSessionCreateRequest(
                    "task", "16.0", safePkgB64, "{11111111-1111-1111-1111-111111111111}", null, "T", null, null));
                check(sessA.Succeeded && sessA.SessionId is not null, "UI-515: Created session A for direct revocation test");

                var awaitTaskA = httpA.SendAsync(new HttpRequestMessage(HttpMethod.Post, new Uri(baseUri, "/v2/winforms/remoteapp/await"))
                {
                    Version = HttpVersion.Version20,
                    VersionPolicy = HttpVersionPolicy.RequestVersionExact,
                    Content = JsonContent.Create(new { sessionId = sessA.SessionId!, timeoutSeconds = 600 })
                });
                await WaitForTrackedStreamAsync(server, 1);
                check(server.ActiveTrackedStreamCount >= 1, "UI-515: In-flight RemoteApp await is registered in activeRpcStreams");

                check(pairing.RevokeClient(thumbA), "UI-515: Revoked client A mid-await");
                using var respA = await awaitTaskA.WaitAsync(TimeSpan.FromSeconds(5));
                var bodyA = await respA.Content.ReadAsStringAsync();
                check(respA.StatusCode == HttpStatusCode.Forbidden
                    && bodyA.Contains("CLIENT_CERT_REVOKED_OR_UNTRUSTED", StringComparison.Ordinal)
                    && !bodyA.Contains("updatedXml", StringComparison.Ordinal),
                    $"UI-515: Direct revocation cancelled 600s RemoteApp await immediately with 403 (got {(int)respA.StatusCode}: {bodyA})");
            }

            // (b) Out-of-process revoked.json update cancels an in-flight RemoteApp await via revocationSweepTimer!
            using (var certB = EnrollClientCert(pairing, "ui515-sweep"))
            using (var httpB = CreateMtlsHttp2Client(pairing.ServerFingerprintSha256, certB))
            {
                var thumbB = PairingService.GetSha256Thumbprint(certB);
                var sessB = remoteApp.CreateSession(thumbB, "127.0.0.1", new RemoteAppSessionCreateRequest(
                    "task", "16.0", safePkgB64, "{11111111-1111-1111-1111-111111111111}", null, "T", null, null));
                check(sessB.Succeeded && sessB.SessionId is not null, "UI-515: Created session B for sweep revocation test");

                var awaitTaskB = httpB.SendAsync(new HttpRequestMessage(HttpMethod.Post, new Uri(baseUri, "/v2/winforms/remoteapp/await"))
                {
                    Version = HttpVersion.Version20,
                    VersionPolicy = HttpVersionPolicy.RequestVersionExact,
                    Content = JsonContent.Create(new { sessionId = sessB.SessionId!, timeoutSeconds = 600 })
                });
                await WaitForTrackedStreamAsync(server, 1);

                var revokedPath = Path.Combine(pairing.PkiDirectory, "revoked.json");
                File.WriteAllText(revokedPath, JsonSerializer.Serialize(new[] { thumbB }));

                using var respB = await awaitTaskB.WaitAsync(TimeSpan.FromSeconds(5));
                var bodyB = await respB.Content.ReadAsStringAsync();
                check(respB.StatusCode == HttpStatusCode.Forbidden
                    && bodyB.Contains("CLIENT_CERT_REVOKED_OR_UNTRUSTED", StringComparison.Ordinal)
                    && !bodyB.Contains("updatedXml", StringComparison.Ordinal),
                    $"UI-515: Out-of-process revoked.json sweep cancelled 600s RemoteApp await with 403 (got {(int)respB.StatusCode}: {bodyB})");
            }

            // (c) Completion-vs-revocation race: write thumbC to revoked.json (no ClientRevoked event yet) AND immediately
            //     complete the Named Pipe session with sensitive updatedXml -> post-await IsThumbprintAuthorized check MUST suppress updatedXml!
            using (var certC = EnrollClientCert(pairing, "ui515-post-await"))
            using (var httpC = CreateMtlsHttp2Client(pairing.ServerFingerprintSha256, certC))
            {
                var thumbC = PairingService.GetSha256Thumbprint(certC);
                var sessC = remoteApp.CreateSession(thumbC, "127.0.0.1", new RemoteAppSessionCreateRequest(
                    "task", "16.0", safePkgB64, "{11111111-1111-1111-1111-111111111111}", null, "T", null, null));
                check(sessC.Succeeded && sessC.SessionId is not null, "UI-515: Created session C for post-await revocation race test");

                var awaitTaskC = httpC.SendAsync(new HttpRequestMessage(HttpMethod.Post, new Uri(baseUri, "/v2/winforms/remoteapp/await"))
                {
                    Version = HttpVersion.Version20,
                    VersionPolicy = HttpVersionPolicy.RequestVersionExact,
                    Content = JsonContent.Create(new { sessionId = sessC.SessionId!, timeoutSeconds = 60 })
                });
                await WaitForTrackedStreamAsync(server, 1);

                // Claim pipe first so pipe handoff is ready, then persist revocation to disk right before returning updatedXml.
                var c2s = new Pipe();
                var s2c = new Pipe();
                using var serverStream = new DuplexStream(c2s.Reader.AsStream(), s2c.Writer.AsStream());
                using var clientStream = new DuplexStream(s2c.Reader.AsStream(), c2s.Writer.AsStream());
                var pipeTask = remoteApp.HandlePipeClientStreamAsync(serverStream, ValidUserSid, CancellationToken.None);

                var claimBytes = RemoteProtocolV2.EncodeMap(new Dictionary<string, object?> { ["sessionId"] = sessC.SessionId! });
                await RemoteAppSessionService.WriteLengthPrefixedAsync(clientStream, claimBytes, CancellationToken.None);
                _ = await RemoteAppSessionService.ReadLengthPrefixedAsync(clientStream, 16 * 1024 * 1024, CancellationToken.None);

                // Persist revocation on disk right before completing the session so AwaitSessionAsync returns Succeeded=true with updatedXml!
                var revokedPath = Path.Combine(pairing.PkiDirectory, "revoked.json");
                File.WriteAllText(revokedPath, JsonSerializer.Serialize(new[] { thumbC }));

                var replyBytes = RemoteProtocolV2.EncodeMap(new Dictionary<string, object?>
                {
                    ["ok"] = true,
                    ["changed"] = true,
                    ["cancelled"] = false,
                    ["dialogResult"] = "OK",
                    ["updatedXml"] = "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"0\"><!-- SECRET_REVOKED_UPDATED_XML --></DTS:Executable>"
                });
                await RemoteAppSessionService.WriteLengthPrefixedAsync(clientStream, replyBytes, CancellationToken.None);
                await c2s.Writer.CompleteAsync();
                await pipeTask.WaitAsync(TimeSpan.FromSeconds(5));

                using var respC = await awaitTaskC.WaitAsync(TimeSpan.FromSeconds(5));
                var bodyC = await respC.Content.ReadAsStringAsync();
                check(respC.StatusCode == HttpStatusCode.Forbidden
                    && bodyC.Contains("CLIENT_CERT_REVOKED_OR_UNTRUSTED", StringComparison.Ordinal)
                    && !bodyC.Contains("SECRET_REVOKED_UPDATED_XML", StringComparison.Ordinal),
                    $"UI-515: Post-await revocation check blocked returning updatedXml to revoked client with 403 (got {(int)respC.StatusCode})");
            }
        }
        finally
        {
            CleanupDir(temp);
        }
    }

    private static void WriteMinimalPeHeader(string path, ushort machine)
    {
        var bytes = new byte[128];
        bytes[0] = (byte)'M';
        bytes[1] = (byte)'Z';
        // e_lfanew = 64
        bytes[0x3C] = 64;
        // PE\0\0
        bytes[64] = (byte)'P';
        bytes[65] = (byte)'E';
        bytes[66] = 0;
        bytes[67] = 0;
        bytes[68] = (byte)(machine & 0xFF);
        bytes[69] = (byte)((machine >> 8) & 0xFF);
        File.WriteAllBytes(path, bytes);
    }

    private static X509Certificate2 EnrollClientCert(PairingService pairing, string label)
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

    private static async Task<(X509Certificate2? Cert, HttpStatusCode Status)> RenewClientAsync(
        HttpClient client,
        Uri baseUri,
        string serverFp,
        string label)
    {
        using var key = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        var csr = new CertificateRequest(new X500DistinguishedName($"CN={label}"), key, HashAlgorithmName.SHA256);
        using var req = new HttpRequestMessage(HttpMethod.Post, new Uri(baseUri, "/v2/renew"))
        {
            Version = HttpVersion.Version20,
            VersionPolicy = HttpVersionPolicy.RequestVersionExact,
            Content = JsonContent.Create(new { csrPem = csr.CreateSigningRequestPem() })
        };
        using var resp = await client.SendAsync(req);
        if (!resp.IsSuccessStatusCode) return (null, resp.StatusCode);
        var json = await resp.Content.ReadFromJsonAsync<JsonElement>();
        var pem = json.GetProperty("clientCertPem").GetString()!;
        using var raw = X509Certificate2.CreateFromPem(pem);
        using var withKey = raw.CopyWithPrivateKey(key);
        var pfx = withKey.Export(X509ContentType.Pkcs12);
        var flags = OperatingSystem.IsWindows()
            ? X509KeyStorageFlags.UserKeySet | X509KeyStorageFlags.Exportable
            : X509KeyStorageFlags.Exportable;
        return (X509CertificateLoader.LoadPkcs12(pfx, password: null, flags), resp.StatusCode);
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

    private static async Task SendRequestFrameAsync(PipeWriter writer, uint id, string method, Dictionary<string, object?> parameters)
    {
        var body = RemoteProtocolV2.EncodeMap(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["method"] = method,
            ["params"] = parameters
        });
        var frame = RemoteProtocolV2.EncodeFrame(RemoteFrameKind.Request, id, 5000, body);
        await writer.WriteAsync(frame).ConfigureAwait(false);
    }

    private static async Task<Dictionary<string, object?>> ReadResponseMapAsync(Stream stream)
    {
        var frame = await RemoteProtocolV2.ReadFrameAsync(stream, RemoteFrameDirection.ToClient, RemoteProtocolV2.MaxResponseBodyBytes, CancellationToken.None).ConfigureAwait(false);
        return frame is not null ? RemoteProtocolV2.TryDecodeControlMap(frame.Value.Body) ?? new() : new();
    }

    private static string CreateTempDir(string suffix)
    {
        var dir = Path.Combine(Path.GetTempPath(), $"varia-w6-{suffix}-{Guid.NewGuid():N}");
        Directory.CreateDirectory(dir);
        return dir;
    }

    private static void CleanupDir(string dir)
    {
        try { if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true); } catch { }
    }

    private sealed class StaticEnvProbe(SessionEnvironmentInfo info) : IHostEnvironmentProbe
    {
        public SessionEnvironmentInfo ProbeSessionEnvironment() => info;
        public IReadOnlyList<SsisBandCapability> ProbeSsisBands() => [new("16.0", "SQL Server 2022", true, @"C:\Program Files\Microsoft SQL Server\160\DTS")];
        public IReadOnlyList<string> ProbeOleDbProviders() => ["MSOLEDBSQL19"];
        public bool ProbeMsdtcAvailable() => true;
        public IReadOnlyList<string> ProbeInstalledExtensions(IReadOnlyList<SsisBandCapability> bands) => [];
    }

    private sealed class PushStreamContent(TaskCompletionSource<bool> started) : HttpContent
    {
        private readonly TaskCompletionSource<bool> done = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public void Complete() => done.TrySetResult(true);

        protected override async Task SerializeToStreamAsync(Stream stream, TransportContext? context)
        {
            var hello = RemoteProtocolV2.EncodeMap(new Dictionary<string, object?>
            {
                ["versions"] = new List<object?> { 2L, 2L },
                ["generation"] = 1L
            });
            var frame = RemoteProtocolV2.EncodeFrame(RemoteFrameKind.Hello, 0, 0, hello);
            await stream.WriteAsync(frame).ConfigureAwait(false);
            await stream.FlushAsync().ConfigureAwait(false);
            started.TrySetResult(true);
            await done.Task.ConfigureAwait(false);
        }

        protected override bool TryComputeLength(out long length)
        {
            length = -1;
            return false;
        }
    }

    private sealed class BlockingRecordingBackendFactory : ISessionBackendFactory
    {
        public string? LastTargetBand { get; private set; }
        public TaskCompletionSource<bool> FirstBackendCreated { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource<bool> FirstBackendDisposed { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource<bool> NextBackendCreated { get; private set; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource<bool> NextBackendDisposed { get; private set; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private int count;

        public void ResetNextDispose()
        {
            NextBackendCreated = new(TaskCreationOptions.RunContinuationsAsynchronously);
            NextBackendDisposed = new(TaskCreationOptions.RunContinuationsAsynchronously);
        }

        public ISessionBackend CreateSessionBackend(ValidatedRemotePolicy policy, string? targetBand)
        {
            LastTargetBand = targetBand;
            var idx = Interlocked.Increment(ref count);
            if (idx == 1) FirstBackendCreated.TrySetResult(true);
            else NextBackendCreated.TrySetResult(true);
            return new BlockingBackend(idx == 1 ? FirstBackendDisposed : NextBackendDisposed);
        }

        private sealed class BlockingBackend(TaskCompletionSource<bool> disposedTcs) : ISessionBackend
        {
            private readonly Pipe stdinPipe = new();
            private readonly Pipe stdoutPipe = new();
            public Stream Input => stdinPipe.Writer.AsStream();
            public Stream Output => stdoutPipe.Reader.AsStream();
            public int? ProcessId => 9999;

            public ValueTask DisposeAsync()
            {
                stdinPipe.Writer.Complete();
                stdoutPipe.Writer.Complete();
                disposedTcs.TrySetResult(true);
                return ValueTask.CompletedTask;
            }
        }
    }

    private sealed class EchoOkBackendFactory : ISessionBackendFactory
    {
        public ISessionBackend CreateSessionBackend(ValidatedRemotePolicy policy, string? targetBand) => new EchoOkBackend();

        private sealed class EchoOkBackend : ISessionBackend
        {
            private readonly Pipe toHost = new();
            private readonly Pipe toClient = new();
            private readonly CancellationTokenSource cts = new();
            private readonly Task pump;

            public EchoOkBackend()
            {
                pump = Task.Run(PumpAsync);
            }

            public Stream Input => toHost.Writer.AsStream();
            public Stream Output => toClient.Reader.AsStream();
            public int? ProcessId => 8888;

            private async Task PumpAsync()
            {
                try
                {
                    var reader = toHost.Reader.AsStream();
                    while (!cts.IsCancellationRequested)
                    {
                        var frame = await RemoteProtocolV2.ReadFrameAsync(reader, RemoteFrameDirection.ToHost, RemoteProtocolV2.MaxRequestBodyBytes, cts.Token).ConfigureAwait(false);
                        if (frame is null) break;
                        if (frame.Value.Header.Kind == RemoteFrameKind.Request)
                        {
                            var ok = RemoteProtocolV2.EncodeMap(new Dictionary<string, object?>
                            {
                                ["result"] = new Dictionary<string, object?> { ["stageId"] = "stage-" + frame.Value.Header.Id }
                            });
                            var resp = RemoteProtocolV2.EncodeFrame(RemoteFrameKind.Response, frame.Value.Header.Id, 0, ok);
                            await toClient.Writer.WriteAsync(resp, cts.Token).ConfigureAwait(false);
                        }
                    }
                }
                catch { }
                finally
                {
                    toClient.Writer.Complete();
                }
            }

            public async ValueTask DisposeAsync()
            {
                await cts.CancelAsync().ConfigureAwait(false);
                toHost.Writer.Complete();
                try { await pump.WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false); } catch { }
                cts.Dispose();
            }
        }
    }

    private sealed class ManualTimeProvider(DateTimeOffset start) : TimeProvider
    {
        private readonly object gate = new();
        private DateTimeOffset now = start;
        private readonly List<ManualTimer> timers = [];

        public override DateTimeOffset GetUtcNow() { lock (gate) return now; }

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

        private sealed class ManualTimer(ManualTimeProvider owner, TimerCallback callback, object? state, DateTimeOffset dueAt) : ITimer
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

            public void Dispose() { lock (owner.gate) Disposed = true; }
            public ValueTask DisposeAsync() { Dispose(); return ValueTask.CompletedTask; }
        }
    }

    private sealed class DuplexStream(Stream readStream, Stream writeStream) : Stream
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
