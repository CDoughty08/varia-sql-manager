using System.Collections.Concurrent;
using System.Diagnostics;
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

public static class Program
{
    private static int passed;
    private static int failed;

    public static async Task<int> Main()
    {
        await RunSuiteAsync("RemotePolicyConfig validation, AllowedRoots, symlink escape & SYSTEM refusal", CheckPolicyAndRootsAsync);
        await RunSuiteAsync("PairingService PKI ACLs, expiry, constant-time token, 5-attempt lockout & CSR extension stripping", CheckPairingLifecycleAsync);
        await RunSuiteAsync("Kestrel TLS 1.3 + HTTP/2 mTLS per-connection allowlist, fail-closed middleware & instant revocation without restart", CheckKestrelMtlsAndRevocationAsync);
        await RunSuiteAsync("RemoteSessionBridge frame-aware Protocol v2 proxy, 4 MiB cap, MaxConcurrentRuns, AllowedRoots, sensitive zeroing & idle timeout", CheckSessionBridgeAsync);
        await RunSuiteAsync("RemoteProtocolV2 control depth (128), key length (4096), map limit (32768) & truncated DoS bounds", CheckRemoteProtocolV2BoundsAsync);
        await RunSuiteAsync("CapabilityProber Session 0 vs interactive user-session & RDS RemoteApp reporting", CheckCapabilityProberAsync);
        await RunSuiteAsync("RemoteAppSessionService (Tier 2B RDS/TSAppAllowList gating, mTLS /v2/winforms/remoteapp/*, atomic single-use, 60s expiry, exact user-SID Named Pipe)", () => RemoteAppSessionChecks.RunAsync(Check, (act, desc) => CheckThrows<PolicyValidationException>(act, desc)));
        await RunSuiteAsync("ServiceInstaller opt-in commands & NT AUTHORITY\\SYSTEM hard-refusal", CheckServiceInstallerAsync);
        await RunSuiteAsync("RemoteAuditLogger structured JSONL & strict zero-secret verification", CheckAuditLoggerAsync);
        await RunSuiteAsync("CLI Program (--pair, --status, --revoke-client, --serve SYSTEM refusal)", CheckCliEntrypointAsync);
        await RunSuiteAsync("Wave 6 RemoteHost audit checks (C-15, H-45, H-47, M-44)", () => Wave6RemoteHostAuditChecks.RunAsync(Check));
        if (OperatingSystem.IsWindows())
        {
            await RunSuiteAsync("SessionJobObject 1-session-to-1-Job-Object child process teardown on disconnect", CheckWindowsJobObjectTeardownAsync);
            await RunSuiteAsync("Real Windows child-process bridge disconnect & idle-timeout teardown (C3 regression)", CheckRealWindowsChildProcessBridgeTeardownAsync);
        }

        Console.WriteLine($"Varia.SsisRemoteHost.Tests: {passed} passed, {failed} failed.");
        return failed == 0 ? 0 : 1;
    }

    private static async Task RunSuiteAsync(string name, Func<Task> body)
    {
        var sw = Stopwatch.StartNew();
        try
        {
            await body();
            Console.WriteLine($"  PASS {name} ({sw.ElapsedMilliseconds} ms)");
        }
        catch (Exception ex)
        {
            failed++;
            Console.Error.WriteLine($"  FAIL {name}: {ex}");
        }
    }

    private static void Check(bool condition, string description)
    {
        if (condition)
        {
            Interlocked.Increment(ref passed);
            return;
        }
        Interlocked.Increment(ref failed);
        throw new InvalidOperationException("Check failed: " + description);
    }

    private static void CheckThrows<TException>(Action action, string description) where TException : Exception
    {
        try
        {
            action();
        }
        catch (TException)
        {
            Interlocked.Increment(ref passed);
            return;
        }
        Interlocked.Increment(ref failed);
        throw new InvalidOperationException($"Expected {typeof(TException).Name} for: {description}");
    }

    private static string CreateTempDir(string prefix)
    {
        var dir = Path.Combine(Path.GetTempPath(), $"varia-remotehost-test-{prefix}-{Guid.NewGuid():N}");
        Directory.CreateDirectory(dir);
        return dir;
    }

    private static void CleanupDir(string dir)
    {
        try { if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true); } catch { }
    }

    private static Task CheckPolicyAndRootsAsync()
    {
        var temp = CreateTempDir("policy");
        try
        {
            var allowed = Path.Combine(temp, "Allowed");
            var sibling = Path.Combine(temp, "AllowedEvil");
            var outside = Path.Combine(temp, "Outside");
            Directory.CreateDirectory(allowed);
            Directory.CreateDirectory(sibling);
            Directory.CreateDirectory(outside);

            var allowedFile = Path.Combine(allowed, "pkg.dtsx");
            var siblingFile = Path.Combine(sibling, "evil.dtsx");
            var outsideFile = Path.Combine(outside, "secret.dtsx");
            File.WriteAllText(allowedFile, "<DTS:Executable />");
            File.WriteAllText(siblingFile, "<DTS:Executable />");
            File.WriteAllText(outsideFile, "<DTS:Executable />");

            // 1. Loopback default validates cleanly.
            var defaultPolicy = new RemotePolicyConfig { DataDirectory = temp, AllowedRoots = [allowed] }.Validate();
            Check(IPAddress.IsLoopback(defaultPolicy.BindAddress), "Default bindAddress is loopback");
            Check(defaultPolicy.MaxConcurrentRuns == RemotePolicyConfig.DefaultMaxConcurrentRuns && defaultPolicy.MaxConcurrentRuns == 2, "Default maxConcurrentRuns is 2");
            Check(!defaultPolicy.AllowLanBind, "Default allowLanBind is false");
            Check(!defaultPolicy.AllowRemoteWinForms, "Default allowRemoteWinForms is false");

            // 2. Non-loopback bind refused unless allowLanBind=true.
            CheckThrows<PolicyValidationException>(
                () => new RemotePolicyConfig { BindAddress = "0.0.0.0", AllowLanBind = false }.Validate(),
                "Refuse non-loopback 0.0.0.0 when allowLanBind=false");
            CheckThrows<PolicyValidationException>(
                () => new RemotePolicyConfig { BindAddress = "192.168.1.50", AllowLanBind = false }.Validate(),
                "Refuse LAN IP when allowLanBind=false");
            var lanPolicy = new RemotePolicyConfig { BindAddress = "0.0.0.0", AllowLanBind = true, DataDirectory = temp }.Validate();
            Check(lanPolicy.BindAddress.Equals(IPAddress.Any), "Accept non-loopback when allowLanBind=true");

            // 3. MaxConcurrentRuns bounds & invalid mode rejected.
            CheckThrows<PolicyValidationException>(() => new RemotePolicyConfig { MaxConcurrentRuns = 0 }.Validate(), "Reject maxConcurrentRuns=0");
            CheckThrows<PolicyValidationException>(() => new RemotePolicyConfig { MaxConcurrentRuns = 99 }.Validate(), "Reject maxConcurrentRuns > 16");
            CheckThrows<PolicyValidationException>(() => new RemotePolicyConfig { Mode = "root" }.Validate(), "Reject unknown mode");

            // 4. AllowedRoots containment: inside allowed vs sibling prefix vs traversal vs device path vs ADS.
            Check(defaultPolicy.IsPathAllowed(allowedFile), "File inside AllowedRoots is permitted");
            Check(defaultPolicy.IsPathAllowed(Path.Combine(allowed, "sub", "future.csv")), "Non-existent file inside AllowedRoots is permitted");
            Check(!defaultPolicy.IsPathAllowed(siblingFile), "Sibling prefix AllowedEvil is denied");
            Check(!defaultPolicy.IsPathAllowed(outsideFile), "Outside directory file is denied");
            Check(!defaultPolicy.IsPathAllowed(Path.Combine(allowed, "..", "Outside", "secret.dtsx")), "Dot-dot traversal outside AllowedRoots is denied");
            Check(!defaultPolicy.IsPathAllowed(@"\\.\PhysicalDrive0"), "NT device path is denied");
            Check(!defaultPolicy.IsPathAllowed("//?/C:/Windows/win.ini"), "Forward-slash //?/ device prefix is denied");
            Check(!defaultPolicy.IsPathAllowed("//./PhysicalDrive0"), "Forward-slash //./ device prefix is denied");
            if (OperatingSystem.IsWindows())
            {
                Check(!defaultPolicy.IsPathAllowed(allowedFile + ":hiddenstream"), "NTFS ADS path is denied");

                // Real NTFS directory junction inside Allowed pointing to Outside must be denied!
                var junctionPath = Path.Combine(allowed, "escape_junction");
                using var mklink = Process.Start(new ProcessStartInfo
                {
                    FileName = "cmd.exe",
                    Arguments = $"/c mklink /J \"{junctionPath}\" \"{outside}\"",
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    CreateNoWindow = true
                })!;
                mklink.WaitForExit(10_000);
                Check(mklink.ExitCode == 0 && Directory.Exists(junctionPath), "Created test NTFS junction");
                Check(!defaultPolicy.IsPathAllowed(Path.Combine(junctionPath, "secret.dtsx")), "NTFS junction escaping AllowedRoots is denied");
                Check(!defaultPolicy.IsPathAllowed(Path.Combine(junctionPath, "nonexistent.dtsx")), "Non-existent leaf through escaping NTFS junction is denied");
                Directory.Delete(junctionPath);
            }

            // 5. Confined ephemeral file sync relative path validation.
            Check(ValidatedRemotePolicy.ValidateConfinedRelativePath("inputs/sales.csv", out var normRel, out _) && normRel == "inputs/sales.csv", "Valid relative sync path accepted");
            Check(!ValidatedRemotePolicy.ValidateConfinedRelativePath("../escape.csv", out _, out _), "Traversal relative path denied");
            Check(!ValidatedRemotePolicy.ValidateConfinedRelativePath(@"C:\abs\file.csv", out _, out _), "Drive-letter relative path denied");
            Check(!ValidatedRemotePolicy.ValidateConfinedRelativePath(@"\\server\share\a.csv", out _, out _), "UNC relative path denied");
            Check(!ValidatedRemotePolicy.ValidateConfinedRelativePath("data.csv:ads", out _, out _), "ADS colon in relative path denied");
            Check(!ValidatedRemotePolicy.ValidateConfinedRelativePath("/etc/passwd", out _, out _), "POSIX rooted relative path denied");

            // 6. NT AUTHORITY\SYSTEM hard-refusal.
            CheckThrows<InvalidOperationException>(
                () => RemotePolicyConfig.EnsureNotRunningAsLocalSystem(() => true),
                "Hard-refuse startup when running as NT AUTHORITY\\SYSTEM");
            RemotePolicyConfig.EnsureNotRunningAsLocalSystem(() => false);
            Check(true, "Allow startup for non-SYSTEM identity");
        }
        finally
        {
            CleanupDir(temp);
        }
        return Task.CompletedTask;
    }

    private static Task CheckPairingLifecycleAsync()
    {
        var temp = CreateTempDir("pairing");
        try
        {
            var fakeTime = new FakeTimeProvider(new DateTimeOffset(2026, 6, 1, 12, 0, 0, TimeSpan.Zero));
            var policy = new RemotePolicyConfig { DataDirectory = temp, Port = 47921 }.Validate();
            var auditLines = new ConcurrentQueue<string>();
            using var audit = new RemoteAuditLogger(Path.Combine(temp, "audit.jsonl"), line => auditLines.Enqueue(line), fakeTime);
            using var pairing = new PairingService(policy, audit, fakeTime);

            // 1. Generated ECDSA P-256 CA + Server cert with strict OS ACLs.
            Check(pairing.ServerFingerprintSha256.Length == 64, "Server fingerprint is 64-char SHA-256 hex");
            Check(File.Exists(pairing.CaKeyFilePath) && File.Exists(pairing.ServerKeyFilePath), "CA and server key files persisted");
            if (OperatingSystem.IsWindows())
            {
                var acl = new FileInfo(pairing.ServerKeyFilePath).GetAccessControl();
                Check(acl.AreAccessRulesProtected, "Server private key has protected owner-only DACL on Windows");
            }
            else if (OperatingSystem.IsLinux() || OperatingSystem.IsMacOS())
            {
                var mode = File.GetUnixFileMode(pairing.ServerKeyFilePath);
                Check(mode == (UnixFileMode.UserRead | UnixFileMode.UserWrite), $"Server private key mode is 0600 (got {mode})");
            }

            // 2. Disarmed by default; refuses null cert at TLS handshake.
            Check(!pairing.IsArmed, "Pairing starts disarmed");
            Check(!pairing.ValidateTlsClientCertificate(null, SslPolicyErrors.None), "TLS rejects null cert when disarmed");

            // 3. Pairing token expiry (15-minute TTL enforced deterministically with FakeTimeProvider).
            var expiring = pairing.ArmPairing(TimeSpan.FromMinutes(15));
            Check(pairing.IsArmed, "Pairing armed after ArmPairing");
            Check(expiring.PairingUri.StartsWith("varia-pair://127.0.0.1:47921?fp=", StringComparison.Ordinal), "Pairing URI formatted properly");
            Check(pairing.ValidateTlsClientCertificate(null, SslPolicyErrors.None), "TLS allows null cert while pairing is armed (for /v2/pair only)");

            fakeTime.Advance(TimeSpan.FromMinutes(15).Add(TimeSpan.FromSeconds(1)));
            Check(!pairing.IsArmed, "Pairing automatically disarms after 15-minute expiry");
            var expiredOutcome = pairing.EnrollClient(expiring.Token, "ignored", "expired-client", "127.0.0.1");
            Check(!expiredOutcome.Succeeded && expiredOutcome.HttpStatusCode == 404 && expiredOutcome.ErrorCode == "PAIRING_EXPIRED", "Expired pairing token rejected with 404 PAIRING_EXPIRED");

            // 4. Brute-force lockout after 5 failed attempts auto-burns the challenge!
            var lockoutChallenge = pairing.ArmPairing(TimeSpan.FromMinutes(15));
            for (var i = 1; i <= 4; i++)
            {
                var wrong = pairing.EnrollClient("wrong-token-" + i, "ignored", "attacker", "10.0.0.1");
                Check(!wrong.Succeeded && wrong.HttpStatusCode == 401, $"Failed attempt #{i} returned 401");
                Check(pairing.IsArmed, $"Pairing stays armed after {i} failed attempts");
            }
            var fifth = pairing.EnrollClient("wrong-token-5", "ignored", "attacker", "10.0.0.1");
            Check(!fifth.Succeeded && fifth.HttpStatusCode == 429 && fifth.ErrorCode == "PAIRING_LOCKED_OUT", "5th failed attempt returns 429 PAIRING_LOCKED_OUT");
            Check(!pairing.IsArmed, "5th failed attempt auto-burns pairing challenge");
            var afterBurn = pairing.EnrollClient(lockoutChallenge.Token, "ignored", "legit", "10.0.0.2");
            Check(!afterBurn.Succeeded && afterBurn.HttpStatusCode == 404, "Even valid token fails after brute-force auto-burn");

            // 5. CSR extension stripping: client submits malicious CSR requesting CA=true + custom OID + 9999 days!
            var validChallenge = pairing.ArmPairing(TimeSpan.FromMinutes(15));
            using var clientKey = ECDsa.Create(ECCurve.NamedCurves.nistP256);
            var maliciousCsr = new CertificateRequest(
                new X500DistinguishedName("CN=evil-admin, O=Attacker"),
                clientKey,
                HashAlgorithmName.SHA256);
            maliciousCsr.CertificateExtensions.Add(new X509BasicConstraintsExtension(true, true, 5, critical: true));
            maliciousCsr.CertificateExtensions.Add(new X509EnhancedKeyUsageExtension(
                new OidCollection { new Oid("1.3.6.1.5.5.7.3.1") }, critical: false)); // serverAuth!
            var csrPem = maliciousCsr.CreateSigningRequestPem();

            var enrolled = pairing.EnrollClient(validChallenge.Token, csrPem, "macbook-pro", "127.0.0.1", validityDays: 9999);
            Check(enrolled.Succeeded && enrolled.HttpStatusCode == 200, "Valid pairing enrollment succeeded");
            Check(!pairing.IsArmed, "Single-use pairing token burned immediately after enrollment");
            var replay = pairing.EnrollClient(validChallenge.Token, csrPem, "replay", "127.0.0.1");
            Check(!replay.Succeeded && replay.HttpStatusCode == 404, "Replaying single-use pairing token is rejected");

            using var issuedCert = X509Certificate2.CreateFromPem(enrolled.ClientCertPem!);
            var bc = issuedCert.Extensions.OfType<X509BasicConstraintsExtension>().Single();
            var eku = issuedCert.Extensions.OfType<X509EnhancedKeyUsageExtension>().Single();
            Check(!bc.CertificateAuthority, "Server stripped malicious CA=true from CSR (forced CA=false)");
            Check(eku.EnhancedKeyUsages.Count == 1 && eku.EnhancedKeyUsages[0].Value == "1.3.6.1.5.5.7.3.2", "Server stripped malicious serverAuth EKU and forced clientAuth only");
            var validitySpan = issuedCert.NotAfter.ToUniversalTime() - fakeTime.GetUtcNow().UtcDateTime;
            Check(validitySpan <= TimeSpan.FromDays(PairingService.MaxClientValidityDays + 1), $"Client cert validity bounded <= 180 days ({validitySpan.TotalDays:F1} d)");
            Check(pairing.IsAuthorizedClient(issuedCert, out _), "Issued client cert is authorized");

            // 6. C1 regression: corrupt/unreadable revoked.json MUST fail closed (never clear revokedThumbprints!).
            var revokedFile = Path.Combine(pairing.PkiDirectory, "revoked.json");
            var enrolledThumb = PairingService.GetSha256Thumbprint(issuedCert);
            Check(pairing.RevokeClient(enrolledThumb), "Revoked enrolled client");
            Check(!pairing.IsAuthorizedClient(issuedCert, out _), "Revoked client is rejected");

            // Corrupt revoked.json on disk -> MUST still reject (fail closed, NOT un-revoke!).
            File.WriteAllText(revokedFile, "{ corrupt-json");
            Check(!pairing.IsAuthorizedClient(issuedCert, out var corruptReason) && corruptReason is not null && corruptReason.Contains("failing closed", StringComparison.OrdinalIgnoreCase),
                $"Corrupt revoked.json fails closed instead of un-revoking ({corruptReason})");

            // Restore valid revoked.json -> recovers and keeps revoked client rejected.
            File.WriteAllText(revokedFile, $"[\"{enrolledThumb}\"]\n");
            Check(!pairing.IsAuthorizedClient(issuedCert, out var afterRestoreReason) && afterRestoreReason is not null && afterRestoreReason.Contains("revoked", StringComparison.OrdinalIgnoreCase),
                $"Recovered valid revoked.json preserves revocation ({afterRestoreReason})");

            // 7. Audit log must NEVER contain the pairing token!
            var allAudit = string.Join('\n', auditLines);
            Check(!allAudit.Contains(validChallenge.Token, StringComparison.Ordinal), "Audit log does not leak pairing token");
            Check(!allAudit.Contains(lockoutChallenge.Token, StringComparison.Ordinal), "Audit log does not leak burned pairing token");
        }
        finally
        {
            CleanupDir(temp);
        }
        return Task.CompletedTask;
    }

    private static async Task CheckKestrelMtlsAndRevocationAsync()
    {
        var temp = CreateTempDir("kestrel");
        try
        {
            var policy = new RemotePolicyConfig
            {
                BindAddress = "127.0.0.1",
                Port = 0, // Ephemeral port
                DataDirectory = temp,
                AllowRemoteWinForms = false
            }.Validate();

            var auditLines = new ConcurrentQueue<string>();
            using var audit = new RemoteAuditLogger(Path.Combine(temp, "audit.jsonl"), line => auditLines.Enqueue(line));
            using var pairing = new PairingService(policy, audit);
            var bridge = new RemoteSessionBridge(policy, audit, new EchoSessionBackendFactory());
            await using var server = new MtlsHostServer(policy, pairing, bridge, audit);
            await server.StartAsync();

            var baseUri = server.BoundUri!;
            Check(baseUri is not null && baseUri.Port > 0, $"Kestrel bound to ephemeral port ({baseUri})");

            // 1. While disarmed, TLS handshake with cert == null MUST fail at TLS layer!
            using (var unauthClient = CreateHttp2Client(pairing.ServerFingerprintSha256, clientCert: null))
            {
                var handshakeFailed = false;
                try
                {
                    using var req = new HttpRequestMessage(HttpMethod.Get, new Uri(baseUri!, "/v2/health"))
                    {
                        Version = HttpVersion.Version20,
                        VersionPolicy = HttpVersionPolicy.RequestVersionExact
                    };
                    using var resp = await unauthClient.SendAsync(req);
                    // On some platforms TLS 1.3 post-handshake client-cert rejection surfaces as HttpRequestException or 401/403.
                    handshakeFailed = resp.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden;
                }
                catch (HttpRequestException)
                {
                    handshakeFailed = true;
                }
                catch (AuthenticationException)
                {
                    handshakeFailed = true;
                }
                Check(handshakeFailed, "Disarmed Kestrel rejects client with cert == null");
            }

            // 2. Arm pairing, open unauthenticated HTTP/2 client, verify fail-closed middleware blocks /v2/health EVEN while armed!
            var challenge = pairing.ArmPairing(TimeSpan.FromMinutes(15), baseUri!.Port);
            using (var pairingClient = CreateHttp2Client(pairing.ServerFingerprintSha256, clientCert: null))
            {
                // Fail-closed middleware MUST reject /v2/health on an unauthenticated HTTP/2 connection opened while armed!
                using var healthReq = new HttpRequestMessage(HttpMethod.Get, new Uri(baseUri, "/v2/health"))
                {
                    Version = HttpVersion.Version20,
                    VersionPolicy = HttpVersionPolicy.RequestVersionExact
                };
                using var healthResp = await pairingClient.SendAsync(healthReq);
                Check(healthResp.StatusCode == HttpStatusCode.Unauthorized, $"Fail-closed middleware rejected unauthenticated HTTP/2 /v2/health while armed (got {(int)healthResp.StatusCode})");

                // Now enroll via POST /v2/pair over TLS 1.3 + HTTP/2!
                using var clientKey = ECDsa.Create(ECCurve.NamedCurves.nistP256);
                var csr = new CertificateRequest(new X500DistinguishedName("CN=desktop-1"), clientKey, HashAlgorithmName.SHA256);
                var pairReq = new HttpRequestMessage(HttpMethod.Post, new Uri(baseUri, "/v2/pair"))
                {
                    Version = HttpVersion.Version20,
                    VersionPolicy = HttpVersionPolicy.RequestVersionExact,
                    Content = JsonContent.Create(new { token = challenge.Token, csrPem = csr.CreateSigningRequestPem(), label = "test-desktop" })
                };
                using var pairResp = await pairingClient.SendAsync(pairReq);
                Check(pairResp.IsSuccessStatusCode, $"POST /v2/pair succeeded (got {(int)pairResp.StatusCode})");
                Check(pairResp.Version == HttpVersion.Version20, "Negotiated HTTP/2 over TLS 1.3");
                var pairJson = await pairResp.Content.ReadFromJsonAsync<JsonElement>();
                var clientCertPem = pairJson.GetProperty("clientCertPem").GetString()!;
                var enrolledThumb = pairJson.GetProperty("thumbprintSha256").GetString()!;

                // Disarmed immediately after single-use pairing -> /v2/pair returns 404 (or TLS rejection).
                using var pairAgainReq = new HttpRequestMessage(HttpMethod.Post, new Uri(baseUri, "/v2/pair"))
                {
                    Version = HttpVersion.Version20,
                    VersionPolicy = HttpVersionPolicy.RequestVersionExact,
                    Content = JsonContent.Create(new { token = challenge.Token, csrPem = csr.CreateSigningRequestPem(), label = "again" })
                };
                using var pairAgainResp = await pairingClient.SendAsync(pairAgainReq);
                Check(pairAgainResp.StatusCode == HttpStatusCode.NotFound, $"/v2/pair returns 404 when disarmed (got {(int)pairAgainResp.StatusCode})");

                // 3. Build mTLS client with the newly enrolled cert (NO Kestrel restart!) and call /v2/health & /v2/capabilities!
                using var rawCert = X509Certificate2.CreateFromPem(clientCertPem);
                using var certWithKey = rawCert.CopyWithPrivateKey(clientKey);
                var pfxBytes = certWithKey.Export(X509ContentType.Pkcs12);
                var flags = OperatingSystem.IsWindows()
                    ? X509KeyStorageFlags.UserKeySet | X509KeyStorageFlags.Exportable
                    : X509KeyStorageFlags.Exportable;
                using var clientCert = X509CertificateLoader.LoadPkcs12(pfxBytes, password: null, flags);

                using var mtlsClient = CreateHttp2Client(pairing.ServerFingerprintSha256, clientCert, out var observedProtocol);
                using var authedHealth = await mtlsClient.SendAsync(new HttpRequestMessage(HttpMethod.Get, new Uri(baseUri, "/v2/health"))
                {
                    Version = HttpVersion.Version20,
                    VersionPolicy = HttpVersionPolicy.RequestVersionExact
                });
                Check(authedHealth.IsSuccessStatusCode, $"Enrolled mTLS client accessed /v2/health without restarting Kestrel (got {(int)authedHealth.StatusCode})");
                Check(
                    OperatingSystem.IsMacOS()
                        ? observedProtocol() is SslProtocols.Tls13 or SslProtocols.Tls12
                        : observedProtocol() == SslProtocols.Tls13,
                    $"Connection negotiated TLS 1.3 (got {observedProtocol()})");

                using var capsResp = await mtlsClient.SendAsync(new HttpRequestMessage(HttpMethod.Get, new Uri(baseUri, "/v2/capabilities"))
                {
                    Version = HttpVersion.Version20,
                    VersionPolicy = HttpVersionPolicy.RequestVersionExact
                });
                Check(capsResp.IsSuccessStatusCode, "mTLS client accessed /v2/capabilities");

                // 3b. Full-duplex HTTP/2 streaming Protocol v2 PING -> PONG over real TLS 1.3 mTLS /v2/rpc!
                {
                    var reqPipe = new Pipe();
                    var duplexContent = new DuplexPipeHttpContent(reqPipe.Reader);
                    var rpcReq = new HttpRequestMessage(HttpMethod.Post, new Uri(baseUri, "/v2/rpc"))
                    {
                        Version = HttpVersion.Version20,
                        VersionPolicy = HttpVersionPolicy.RequestVersionExact,
                        Content = duplexContent
                    };

                    var sendTask = mtlsClient.SendAsync(rpcReq, HttpCompletionOption.ResponseHeadersRead);
                    var pingFrame = RemoteProtocolV2.EncodeFrame(RemoteFrameKind.Ping, 0, 4242, []);
                    await reqPipe.Writer.WriteAsync(pingFrame);
                    await reqPipe.Writer.FlushAsync();

                    using var rpcResp = await sendTask;
                    Check(rpcResp.IsSuccessStatusCode && rpcResp.Version == HttpVersion.Version20, "Full-duplex HTTP/2 /v2/rpc stream opened over TLS 1.3 mTLS");
                    await using var respStream = await rpcResp.Content.ReadAsStreamAsync();
                    var pongFrame = await RemoteProtocolV2.ReadFrameAsync(respStream, RemoteFrameDirection.ToClient, RemoteProtocolV2.MaxResponseBodyBytes, CancellationToken.None);
                    Check(pongFrame.HasValue && pongFrame.Value.Header.Kind == RemoteFrameKind.Pong && pongFrame.Value.Header.Arg == 4242, "Received Protocol v2 PONG (arg=4242) over live TLS 1.3 HTTP/2 /v2/rpc stream");
                    await reqPipe.Writer.CompleteAsync();
                }

                // 3c. L3: Invalid ?band query param rejected with 400 Bad Request.
                using var badBandResp = await mtlsClient.SendAsync(new HttpRequestMessage(HttpMethod.Post, new Uri(baseUri, "/v2/rpc?band=99.0"))
                {
                    Version = HttpVersion.Version20,
                    VersionPolicy = HttpVersionPolicy.RequestVersionExact
                });
                Check(badBandResp.StatusCode == HttpStatusCode.BadRequest, $"Invalid ?band=99.0 rejected with 400 (got {(int)badBandResp.StatusCode})");

                // 4. Authenticated /v2/renew issues a fresh leaf cert.
                using var renewKey = ECDsa.Create(ECCurve.NamedCurves.nistP256);
                var renewCsr = new CertificateRequest(new X500DistinguishedName("CN=desktop-1-renew"), renewKey, HashAlgorithmName.SHA256);
                using var renewResp = await mtlsClient.SendAsync(new HttpRequestMessage(HttpMethod.Post, new Uri(baseUri, "/v2/renew"))
                {
                    Version = HttpVersion.Version20,
                    VersionPolicy = HttpVersionPolicy.RequestVersionExact,
                    Content = JsonContent.Create(new { csrPem = renewCsr.CreateSigningRequestPem(), validityDays = 30 })
                });
                Check(renewResp.IsSuccessStatusCode, $"POST /v2/renew succeeded (got {(int)renewResp.StatusCode})");

                // 5. INSTANT REVOCATION WITHOUT RESTARTING KESTREL:
                // Revoke enrolledThumb while Kestrel is running and verify BOTH the existing pooled HTTP/2 connection
                // AND a brand-new mTLS connection are immediately rejected!
                Check(pairing.RevokeClient(enrolledThumb), "Revoked enrolled client thumbprint");

                using var revokedPooledResp = await mtlsClient.SendAsync(new HttpRequestMessage(HttpMethod.Get, new Uri(baseUri, "/v2/health"))
                {
                    Version = HttpVersion.Version20,
                    VersionPolicy = HttpVersionPolicy.RequestVersionExact
                });
                Check(revokedPooledResp.StatusCode == HttpStatusCode.Forbidden, $"Revoked client rejected IMMEDIATELY on existing pooled HTTP/2 connection (got {(int)revokedPooledResp.StatusCode})");

                using var freshRevokedClient = CreateHttp2Client(pairing.ServerFingerprintSha256, clientCert);
                var newConnRejected = false;
                try
                {
                    using var resp = await freshRevokedClient.SendAsync(new HttpRequestMessage(HttpMethod.Get, new Uri(baseUri, "/v2/health"))
                    {
                        Version = HttpVersion.Version20,
                        VersionPolicy = HttpVersionPolicy.RequestVersionExact
                    });
                    newConnRejected = resp.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden;
                }
                catch (HttpRequestException) { newConnRejected = true; }
                catch (AuthenticationException) { newConnRejected = true; }
                Check(newConnRejected, "Revoked client rejected IMMEDIATELY on fresh TLS handshake without restarting Kestrel");
            }
        }
        finally
        {
            CleanupDir(temp);
        }
    }

    private static async Task CheckSessionBridgeAsync()
    {
        var temp = CreateTempDir("bridge");
        try
        {
            var allowed = Path.Combine(temp, "Allowed");
            var outside = Path.Combine(temp, "Outside");
            Directory.CreateDirectory(allowed);
            Directory.CreateDirectory(outside);

            var policy = new RemotePolicyConfig
            {
                BindAddress = "127.0.0.1",
                Port = 0,
                DataDirectory = temp,
                AllowedRoots = [allowed],
                MaxConcurrentRuns = 1,
                IdleTimeoutSeconds = 60,
                AllowRemoteWinForms = false
            }.Validate();

            var auditLines = new ConcurrentQueue<string>();
            using var audit = new RemoteAuditLogger(Path.Combine(temp, "audit.jsonl"), line => auditLines.Enqueue(line));
            var mockFactory = new ScriptedBackendFactory();
            var bridge = new RemoteSessionBridge(policy, audit, mockFactory);

            var zeroedBuffers = new ConcurrentQueue<byte[]>();
            bridge.OnSensitiveFrameZeroed = buf => zeroedBuffers.Enqueue(buf);

            // Open two concurrent streams via duplex Pipes.
            var clientToBridge = new Pipe();
            var bridgeToClient = new Pipe();

            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            var bridgeTask = bridge.BridgeAsync(
                clientToBridge.Reader.AsStream(),
                bridgeToClient.Writer.AsStream(),
                new string('a', 64),
                "CN=test-client",
                "127.0.0.1",
                "16.0",
                cts.Token);

            var cOut = clientToBridge.Writer.AsStream();
            var cIn = bridgeToClient.Reader.AsStream();

            // 1. PING -> PONG round-trip passes cleanly through bridge.
            var pingBytes = RemoteProtocolV2.EncodeFrame(RemoteFrameKind.Ping, 0, 777, []);
            await cOut.WriteAsync(pingBytes, cts.Token);
            await cOut.FlushAsync(cts.Token);
            var pong = await RemoteProtocolV2.ReadFrameAsync(cIn, RemoteFrameDirection.ToClient, RemoteProtocolV2.MaxResponseBodyBytes, cts.Token);
            Check(pong.HasValue && pong.Value.Header.Kind == RemoteFrameKind.Pong && pong.Value.Header.Arg == 777, "PING/PONG bridged cleanly");

            // 2. C2 + M3: AllowedRoots, AllowRemoteWinForms (incl. params:null & bringToFront), and disallowed methods (dpapi.*) denied BEFORE forwarding!
            var deniedMethods = new (uint Id, string Method, Dictionary<string, object?>? Params, string ExpectedCode)[]
            {
                (10, "exec.run", new() { ["workspaceRoot"] = outside, ["packagePath"] = Path.Combine(outside, "p.dtsx") }, "POLICY_PATH_DENIED"),
                (11, "validate", new() { ["packagePath"] = Path.Combine(outside, "p.dtsx") }, "POLICY_PATH_DENIED"),
                (12, "winforms.open", null, "POLICY_WINFORMS_DISABLED"),
                (120, "ssisHost.winforms.bringToFront", new(), "POLICY_WINFORMS_DISABLED"),
                (121, "ssisHost.dpapi.protect", new() { ["dataBase64"] = "YWJj" }, "METHOD_NOT_ALLOWED"),
                (122, "ssisHost.unknown.method", new(), "METHOD_NOT_ALLOWED"),
                (13, "stage.upload", new() { ["relativePath"] = "../escape.dtsx", ["totalBytes"] = 100L }, "POLICY_PATH_DENIED"),
                (14, "ssisHost.connection.test", new() { ["creationName"] = "FLATFILE", ["connectionString"] = Path.Combine(outside, "secret.csv") }, "POLICY_PATH_DENIED"),
                (140, "ssisHost.connection.test", new() { ["creationName"] = "FLATFILE", ["workspaceRoot"] = allowed, ["connectionString"] = Path.Combine("..", "Outside", "secret.csv") }, "POLICY_PATH_DENIED")
            };

            foreach (var (id, method, p, expectedCode) in deniedMethods)
            {
                var reqDict = new Dictionary<string, object?> { ["method"] = method };
                if (p is not null) reqDict["params"] = p;
                var reqPayload = RemoteProtocolV2.EncodeMap(reqDict);
                var reqFrame = RemoteProtocolV2.EncodeFrame(RemoteFrameKind.Request, id, 5000, reqPayload);
                await cOut.WriteAsync(reqFrame, cts.Token);
                await cOut.FlushAsync(cts.Token);

                var resp = await RemoteProtocolV2.ReadFrameAsync(cIn, RemoteFrameDirection.ToClient, RemoteProtocolV2.MaxResponseBodyBytes, cts.Token);
                Check(resp.HasValue && resp.Value.Header.Kind == RemoteFrameKind.Response && resp.Value.Header.Id == id, $"Denied method {method} returned Protocol v2 Response");
                var respMap = RemoteProtocolV2.TryDecodeControlMap(resp!.Value.Body);
                var errMap = respMap?["error"] as Dictionary<string, object?>;
                Check((string?)errMap?["code"] == expectedCode, $"Denied method {method} returned {expectedCode} (got {errMap?["code"]})");
            }
            Check(mockFactory.ForwardedRequestCount == 0, $"None of the {deniedMethods.Length} policy-denied requests reached Varia.SsisHost child (forwarded={mockFactory.ForwardedRequestCount})");

            // 3. Oversized > 4 MiB request frame rejected cleanly with TOO_LARGE and stream stays in sync!
            var oversizeHeader = new byte[RemoteFrameHeader.Size];
            new RemoteFrameHeader(RemoteFrameKind.Request, (uint)(RemoteProtocolV2.MaxRequestBodyBytes + 16), 15, 5000).Write(oversizeHeader);
            await cOut.WriteAsync(oversizeHeader, cts.Token);
            var zeros = new byte[64 * 1024];
            var rem = RemoteProtocolV2.MaxRequestBodyBytes + 16;
            while (rem > 0)
            {
                var n = Math.Min(zeros.Length, rem);
                await cOut.WriteAsync(zeros.AsMemory(0, n), cts.Token);
                rem -= n;
            }
            await cOut.FlushAsync(cts.Token);
            var oversizeResp = await RemoteProtocolV2.ReadFrameAsync(cIn, RemoteFrameDirection.ToClient, RemoteProtocolV2.MaxResponseBodyBytes, cts.Token);
            var oversizeErr = RemoteProtocolV2.TryDecodeControlMap(oversizeResp!.Value.Body)?["error"] as Dictionary<string, object?>;
            Check((string?)oversizeErr?["code"] == "TOO_LARGE", "Request frame > 4 MiB rejected with TOO_LARGE");

            // 4. MaxConcurrentRuns = 1: first exec.run holds slot; second concurrent exec.run is denied with CONCURRENCY_LIMIT!
            mockFactory.HoldNextExecRun = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var run1Payload = RemoteProtocolV2.EncodeMap(new Dictionary<string, object?>
            {
                ["method"] = "ssisHost.exec.run",
                ["params"] = new Dictionary<string, object?>
                {
                    ["workspaceRoot"] = allowed,
                    ["packageEntryName"] = "ETL.dtsx",
                    ["packagePassword"] = "SuperSecretPkgPwd99!"
                }
            });
            await cOut.WriteAsync(RemoteProtocolV2.EncodeFrame(RemoteFrameKind.Request, 20, 5000, run1Payload), cts.Token);
            await cOut.FlushAsync(cts.Token);

            // Wait until backend received run1 so slot is definitely acquired.
            await mockFactory.ExecRunEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
            Check(bridge.ActiveRuns == 1, "ActiveRuns incremented to 1");

            // Sensitive frame body for run1 must already be zeroed!
            Check(zeroedBuffers.TryPeek(out _), "Sensitive frame zeroing hook fired");
            Check(zeroedBuffers.All(buf => buf.All(b => b == 0)), "Every captured sensitive frame buffer is 100% zeroed");

            // Second concurrent exec.run MUST fail immediately with CONCURRENCY_LIMIT!
            var run2Payload = RemoteProtocolV2.EncodeMap(new Dictionary<string, object?>
            {
                ["method"] = "ssisHost.exec.run",
                ["params"] = new Dictionary<string, object?> { ["workspaceRoot"] = allowed, ["packageEntryName"] = "ETL2.dtsx" }
            });
            await cOut.WriteAsync(RemoteProtocolV2.EncodeFrame(RemoteFrameKind.Request, 21, 5000, run2Payload), cts.Token);
            await cOut.FlushAsync(cts.Token);

            var run2Resp = await RemoteProtocolV2.ReadFrameAsync(cIn, RemoteFrameDirection.ToClient, RemoteProtocolV2.MaxResponseBodyBytes, cts.Token);
            var run2Err = RemoteProtocolV2.TryDecodeControlMap(run2Resp!.Value.Body)?["error"] as Dictionary<string, object?>;
            Check(run2Resp.Value.Header.Id == 21 && (string?)run2Err?["code"] == "CONCURRENCY_LIMIT", "Second concurrent exec.run rejected with CONCURRENCY_LIMIT");

            // Release run1 -> slot returns to 0!
            mockFactory.HoldNextExecRun.TrySetResult();
            var run1Resp = await RemoteProtocolV2.ReadFrameAsync(cIn, RemoteFrameDirection.ToClient, RemoteProtocolV2.MaxResponseBodyBytes, cts.Token);
            Check(run1Resp.HasValue && run1Resp.Value.Header.Id == 20, "First exec.run completed cleanly");
            Check(bridge.ActiveRuns == 0, "ActiveRuns returned to 0 after completion");

            // Close stream -> bridge completes cleanly.
            await clientToBridge.Writer.CompleteAsync();
            await bridgeTask.WaitAsync(TimeSpan.FromSeconds(5));
            Check(bridge.ActiveSessions == 0, "ActiveSessions returned to 0 after close");

            // Audit log must NEVER leak packagePassword!
            var allAudit = string.Join('\n', auditLines);
            Check(!allAudit.Contains("SuperSecretPkgPwd99!", StringComparison.Ordinal), "Bridge audit log does not leak packagePassword");
            Check(allAudit.Contains("\"rpc.exec.start\"", StringComparison.Ordinal) && allAudit.Contains("\"rpc.exec.end\"", StringComparison.Ordinal), "Bridge audited exec start and end");

            // 5. Idle timeout teardown: configure IdleTimeoutSeconds = 1 and verify bridge closes automatically!
            var idlePolicy = new RemotePolicyConfig
            {
                BindAddress = "127.0.0.1",
                Port = 0,
                DataDirectory = temp,
                IdleTimeoutSeconds = 1
            }.Validate();
            var idleBridge = new RemoteSessionBridge(idlePolicy, audit, new EchoSessionBackendFactory());
            var idleIn = new Pipe();
            var idleOut = new Pipe();
            var idleTask = idleBridge.BridgeAsync(
                idleIn.Reader.AsStream(),
                idleOut.Writer.AsStream(),
                new string('b', 64),
                "CN=idle-client",
                "127.0.0.1",
                null,
                CancellationToken.None);
            await idleTask.WaitAsync(TimeSpan.FromSeconds(5));
            Check(idleBridge.ActiveSessions == 0, "Idle timeout tore down inactive session automatically");

            // 6. C2 regression: unparseable MsgPack Request body fails closed with GoAway and NEVER reaches child!
            {
                var rawFactory = new ScriptedBackendFactory();
                var failClosedBridge = new RemoteSessionBridge(policy, audit, rawFactory);
                var pIn = new Pipe();
                var pOut = new Pipe();
                var t = failClosedBridge.BridgeAsync(pIn.Reader.AsStream(), pOut.Writer.AsStream(), new string('d', 64), "CN=bad-req", "127.0.0.1", null, CancellationToken.None);
                // Invalid MsgPack byte 0xC1 (never used in MessagePack).
                var badFrame = RemoteProtocolV2.EncodeFrame(RemoteFrameKind.Request, 1, 5000, [0xC1]);
                await pIn.Writer.WriteAsync(badFrame);
                await pIn.Writer.FlushAsync();
                var goAway = await RemoteProtocolV2.ReadFrameAsync(pOut.Reader.AsStream(), RemoteFrameDirection.ToClient, RemoteProtocolV2.MaxResponseBodyBytes, CancellationToken.None);
                Check(goAway.HasValue && goAway.Value.Header.Kind == RemoteFrameKind.GoAway, "Unparseable Request frame returns GOAWAY fail-closed");
                Check(rawFactory.ForwardedRequestCount == 0, "Unparseable Request frame NEVER forwarded to child");
                await pIn.Writer.CompleteAsync();
                await t.WaitAsync(TimeSpan.FromSeconds(5));
            }

            // 7. H1 regression: duplicate in-flight exec.run ID rejected with GOAWAY and leaks ZERO concurrency slots!
            {
                var dupPolicy = new RemotePolicyConfig
                {
                    BindAddress = "127.0.0.1",
                    Port = 0,
                    DataDirectory = temp,
                    AllowedRoots = [allowed],
                    MaxConcurrentRuns = 2,
                    IdleTimeoutSeconds = 30
                }.Validate();
                var dupFactory = new ScriptedBackendFactory { HoldNextExecRun = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously) };
                var dupBridge = new RemoteSessionBridge(dupPolicy, audit, dupFactory);
                var pIn = new Pipe();
                var pOut = new Pipe();
                var t = dupBridge.BridgeAsync(pIn.Reader.AsStream(), pOut.Writer.AsStream(), new string('e', 64), "CN=dup-id", "127.0.0.1", null, CancellationToken.None);
                var payload = RemoteProtocolV2.EncodeMap(new Dictionary<string, object?>
                {
                    ["method"] = "ssisHost.exec.run",
                    ["params"] = new Dictionary<string, object?> { ["workspaceRoot"] = allowed }
                });
                await pIn.Writer.WriteAsync(RemoteProtocolV2.EncodeFrame(RemoteFrameKind.Request, 77, 5000, payload));
                await pIn.Writer.FlushAsync();
                await dupFactory.ExecRunEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
                // Send second exec.run with SAME request Id=77!
                await pIn.Writer.WriteAsync(RemoteProtocolV2.EncodeFrame(RemoteFrameKind.Request, 77, 5000, payload));
                await pIn.Writer.FlushAsync();
                var goAway = await RemoteProtocolV2.ReadFrameAsync(pOut.Reader.AsStream(), RemoteFrameDirection.ToClient, RemoteProtocolV2.MaxResponseBodyBytes, CancellationToken.None);
                Check(goAway.HasValue && goAway.Value.Header.Kind == RemoteFrameKind.GoAway, "Duplicate in-flight exec.run ID triggers GOAWAY");
                dupFactory.HoldNextExecRun.TrySetResult();
                await pIn.Writer.CompleteAsync();
                await t.WaitAsync(TimeSpan.FromSeconds(5));
                Check(dupBridge.ActiveRuns == 0, "Zero MaxConcurrentRuns slot leak after duplicate-ID rejection");
            }

            // 8. H2 regression: MaxRunDurationSeconds terminates runaway exec.run even when PING resets idle timer!
            {
                var durPolicy = new RemotePolicyConfig
                {
                    BindAddress = "127.0.0.1",
                    Port = 0,
                    DataDirectory = temp,
                    AllowedRoots = [allowed],
                    MaxConcurrentRuns = 2,
                    MaxRunDurationSeconds = 1,
                    IdleTimeoutSeconds = 60
                }.Validate();
                var durFactory = new ScriptedBackendFactory { HoldNextExecRun = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously) };
                var durBridge = new RemoteSessionBridge(durPolicy, audit, durFactory);
                var pIn = new Pipe();
                var pOut = new Pipe();
                var t = durBridge.BridgeAsync(pIn.Reader.AsStream(), pOut.Writer.AsStream(), new string('9', 64), "CN=dur-client", "127.0.0.1", null, CancellationToken.None);
                var payload = RemoteProtocolV2.EncodeMap(new Dictionary<string, object?>
                {
                    ["method"] = "ssisHost.exec.run",
                    ["params"] = new Dictionary<string, object?> { ["workspaceRoot"] = allowed }
                });
                // Client passes Arg=0 (no deadline) trying to bypass duration cap!
                await pIn.Writer.WriteAsync(RemoteProtocolV2.EncodeFrame(RemoteFrameKind.Request, 88, 0, payload));
                await pIn.Writer.FlushAsync();
                await durFactory.ExecRunEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));
                await t.WaitAsync(TimeSpan.FromSeconds(5));
                Check(durBridge.ActiveRuns == 0 && durBridge.ActiveSessions == 0, "MaxRunDurationSeconds terminated runaway exec.run and released slot");
                // M1: Verify duration timeout sent Cancel with Arg = 2 (CancelReason.Deadline), never Arg = 0!
                Check(durFactory.LastCancelHeader is { Kind: RemoteFrameKind.Cancel, Id: 88, Arg: 2 },
                    $"MaxRunDurationSeconds sent Cancel(id=88, arg=2 Deadline) (got {durFactory.LastCancelHeader})");
            }

            // 9. H6 regression: Event frames (Live Data Viewer rows) from host are zeroed in finally!
            {
                var evZeroed = new ConcurrentQueue<byte[]>();
                var evFactory = new EventEmittingBackendFactory();
                var evBridge = new RemoteSessionBridge(policy, audit, evFactory) { OnSensitiveFrameZeroed = b => evZeroed.Enqueue(b) };
                var pIn = new Pipe();
                var pOut = new Pipe();
                var t = evBridge.BridgeAsync(pIn.Reader.AsStream(), pOut.Writer.AsStream(), new string('8', 64), "CN=ev-client", "127.0.0.1", null, CancellationToken.None);
                var evFrame = await RemoteProtocolV2.ReadFrameAsync(pOut.Reader.AsStream(), RemoteFrameDirection.ToClient, RemoteProtocolV2.MaxResponseBodyBytes, CancellationToken.None);
                Check(evFrame.HasValue && evFrame.Value.Header.Kind == RemoteFrameKind.Event, "Received Event frame from host");
                await pIn.Writer.CompleteAsync();
                await t.WaitAsync(TimeSpan.FromSeconds(5));
                Check(evZeroed.TryPeek(out _) && evZeroed.All(b => b.All(x => x == 0)), "Host Event frame body was zeroed in finally");
            }
        }
        finally
        {
            CleanupDir(temp);
        }
    }

    private static Task CheckCapabilityProberAsync()
    {
        var temp = CreateTempDir("caps");
        try
        {
            var policyWinFormsEnabled = new RemotePolicyConfig
            {
                DataDirectory = temp,
                Allow32BitRuntime = true,
                AllowRemoteWinForms = true
            }.Validate();

            // 1. Session 0 Windows Service without RDS -> remoteWinFormsModes MUST be empty!
            var session0Probe = new FakeEnvironmentProbe(
                new SessionEnvironmentInfo(SessionId: 0, IsSession0: true, IsInteractiveUserSession: false, IsWindowsServer: false, IsRdsRemoteAppSupported: false));
            var s0Caps = CapabilityProber.Probe(policyWinFormsEnabled, session0Probe);
            Check(s0Caps.IsSession0 && !s0Caps.IsInteractiveUserSession, "Session 0 reported accurately");
            Check(s0Caps.RemoteWinFormsModes.Count == 0, "Session 0 reports zero remoteWinFormsModes");
            Check(s0Caps.HighestSsisBand == "17.0" && s0Caps.Supports64BitRuntime && !s0Caps.Supports32BitRuntime, "SSIS bands and 64-bit reported; 32-bit accurately false without x86 host binary (H-47)");
            Check(s0Caps.InstalledOleDbProviders.Contains("MSOLEDBSQL19") && s0Caps.MsdtcAvailable, "OLE DB providers and MSDTC reported");

            // 2. Interactive User-Session -> advertises embedded-stream!
            var userSessionProbe = new FakeEnvironmentProbe(
                new SessionEnvironmentInfo(SessionId: 2, IsSession0: false, IsInteractiveUserSession: true, IsWindowsServer: false, IsRdsRemoteAppSupported: false));
            var userCaps = CapabilityProber.Probe(policyWinFormsEnabled, userSessionProbe);
            Check(!userCaps.IsSession0 && userCaps.IsInteractiveUserSession, "Interactive user session reported accurately");
            Check(userCaps.RemoteWinFormsModes.SequenceEqual(["embedded-stream"]), "Interactive user session advertises embedded-stream");

            // 3. Windows Server with verified RDS RemoteApp -> advertises rdp-remoteapp ONLY when mappedUserSid is configured & pipe is active (M4)!
            var rdsProbe = new FakeEnvironmentProbe(
                new SessionEnvironmentInfo(SessionId: 0, IsSession0: true, IsInteractiveUserSession: false, IsWindowsServer: true, IsRdsRemoteAppSupported: true));
            var unmappedRdsCaps = CapabilityProber.Probe(policyWinFormsEnabled, rdsProbe);
            Check(unmappedRdsCaps.RdsRemoteAppSupported && unmappedRdsCaps.RemoteWinFormsModes.Count == 0, "Verified RDS server WITHOUT mappedUserSid suppresses rdp-remoteapp");

            var policyWinFormsMapped = new RemotePolicyConfig
            {
                DataDirectory = temp,
                Allow32BitRuntime = true,
                AllowRemoteWinForms = true,
                MappedUserSid = "S-1-5-21-3623811015-3361044348-30300820-1001"
            }.Validate();
            var rdsCaps = CapabilityProber.Probe(policyWinFormsMapped, rdsProbe, remoteAppPipeActive: true);
            Check(rdsCaps.RdsRemoteAppSupported && rdsCaps.RemoteWinFormsModes.SequenceEqual(["rdp-remoteapp"]), "Verified RDS RemoteApp server with mappedUserSid + active pipe advertises rdp-remoteapp");
            var rdsPipeDownCaps = CapabilityProber.Probe(policyWinFormsMapped, rdsProbe, remoteAppPipeActive: false);
            Check(rdsPipeDownCaps.RemoteWinFormsModes.Count == 0, "Verified RDS server with inactive pipe listener suppresses rdp-remoteapp");

            // 4. Policy allowRemoteWinForms=false suppresses all remoteWinFormsModes even in interactive user session!
            var policyWinFormsDisabled = new RemotePolicyConfig { DataDirectory = temp, AllowRemoteWinForms = false }.Validate();
            var disabledCaps = CapabilityProber.Probe(policyWinFormsDisabled, userSessionProbe);
            Check(disabledCaps.RemoteWinFormsModes.Count == 0, "allowRemoteWinForms=false suppresses remoteWinFormsModes");
        }
        finally
        {
            CleanupDir(temp);
        }
        return Task.CompletedTask;
    }

    private static Task CheckServiceInstallerAsync()
    {
        // Hard-refuse SYSTEM accounts (including S-1-5-18 and .\SYSTEM)!
        foreach (var bad in new[] { "", "LocalSystem", @"NT AUTHORITY\SYSTEM", "SYSTEM", @".\SYSTEM", @".\LocalSystem", @"NT AUTHORITY\LocalSystem", "S-1-5-18" })
        {
            CheckThrows<Exception>(
                () => ServiceInstaller.BuildInstallWindowsServiceCommand(@"C:\Varia\Varia.SsisRemoteHost.exe", null, bad),
                $"ServiceInstaller refuses forbidden account '{bad}'");
        }

        // Refuse trailing backslash in path argument (prevents closing-quote escape).
        CheckThrows<ArgumentException>(
            () => ServiceInstaller.BuildInstallWindowsServiceCommand(@"C:\Varia\", null, @"CORP\svc-ssis$"),
            "ServiceInstaller refuses trailing backslash path");

        // Valid service account produces separate sc.exe key= / value ArgumentList entries.
        var svcCmd = ServiceInstaller.BuildInstallWindowsServiceCommand(
            @"C:\Varia\Varia.SsisRemoteHost.exe",
            @"C:\Varia\remote-host.policy.json",
            @"CORP\svc-ssis$");
        Check(svcCmd.FileName == "sc.exe", "Service install uses sc.exe");
        var startIdx = svcCmd.Arguments.ToList().IndexOf("start=");
        Check(startIdx >= 0 && startIdx + 1 < svcCmd.Arguments.Count && svcCmd.Arguments[startIdx + 1] == "demand", "Service install passes separate sc.exe args 'start=' and 'demand'");
        var objIdx = svcCmd.Arguments.ToList().IndexOf("obj=");
        Check(objIdx >= 0 && objIdx + 1 < svcCmd.Arguments.Count && svcCmd.Arguments[objIdx + 1] == @"CORP\svc-ssis$", "Service install passes separate sc.exe args 'obj=' and explicit non-SYSTEM account");

        var userCmd = ServiceInstaller.BuildInstallUserSessionCommand(@"C:\Varia\Varia.SsisRemoteHost.exe", null);
        Check(userCmd.FileName == "schtasks.exe" && userCmd.Arguments.Contains("LIMITED"), "User-Session install uses schtasks /RL LIMITED (zero admin)");

        return Task.CompletedTask;
    }

    private static Task CheckAuditLoggerAsync()
    {
        var temp = CreateTempDir("audit");
        try
        {
            var auditFile = Path.Combine(temp, "audit.jsonl");
            using (var logger = new RemoteAuditLogger(auditFile))
            {
                logger.Record(
                    "policy.denied",
                    "denied",
                    clientThumbprint: new string('f', 64),
                    remoteIp: "127.0.0.1",
                    method: "ssisHost.connection.test",
                    reason: "Failed Data Source=prod-sql;User ID=etl;Password=TopSecret123!;AccessToken=BearerXYZ");
                logger.Record(
                    "pairing.failed",
                    "denied",
                    remoteIp: "127.0.0.1",
                    reason: "Rejected uri=varia-pair://host:47921?fp=abc&token=SecretPairingTok999 Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload Basic dXNlcjpwYXNz");
            }

            var lines = File.ReadAllLines(auditFile);
            Check(lines.Length == 2, "Audit file wrote 2 JSONL lines");
            var combined = string.Join('\n', lines);
            Check(!combined.Contains("TopSecret123!", StringComparison.Ordinal), "Audit log scrubbed Password");
            Check(!combined.Contains("BearerXYZ", StringComparison.Ordinal), "Audit log scrubbed AccessToken");
            Check(!combined.Contains("SecretPairingTok999", StringComparison.Ordinal), "Audit log scrubbed pairing token");
            Check(!combined.Contains("eyJhbGciOiJIUzI1NiJ9", StringComparison.Ordinal), "Audit log scrubbed Authorization Bearer JWT");
            Check(!combined.Contains("dXNlcjpwYXNz", StringComparison.Ordinal), "Audit log scrubbed Basic auth token");
            Check(!combined.Contains("prod-sql", StringComparison.Ordinal), "Audit log scrubbed connection string");
            Check(lines[0].Contains("[REDACTED_CONNECTION_STRING]", StringComparison.Ordinal), "Audit log redacted connection string");
            Check(lines[1].Contains("[REDACTED]", StringComparison.Ordinal), "Audit log redacted pairing token");
            using var doc = JsonDocument.Parse(lines[0]);
            Check(doc.RootElement.GetProperty("eventType").GetString() == "policy.denied", "Audit JSONL parses cleanly");
        }
        finally
        {
            CleanupDir(temp);
        }
        return Task.CompletedTask;
    }

    private static async Task CheckCliEntrypointAsync()
    {
        var temp = CreateTempDir("cli");
        try
        {
            var policyPath = Path.Combine(temp, "policy.json");
            File.WriteAllText(policyPath, JsonSerializer.Serialize(new RemotePolicyConfig
            {
                BindAddress = "127.0.0.1",
                Port = 47921,
                DataDirectory = temp
            }));

            // 1. --pair outputs JSON with pairingUri + serverFingerprintSha256.
            var pairOut = new StringWriter();
            var pairErr = new StringWriter();
            var pairRc = await Varia.SsisRemoteHost.Program.RunCliAsync(["--pair", "--policy", policyPath], pairOut, pairErr);
            Check(pairRc == 0, $"--pair succeeded (rc={pairRc}, err={pairErr})");
            using var pairDoc = JsonDocument.Parse(pairOut.ToString());
            Check(pairDoc.RootElement.GetProperty("pairingUri").GetString()!.StartsWith("varia-pair://", StringComparison.Ordinal), "--pair printed varia-pair:// URI");

            // 2. --status reports armed pairing and fingerprint.
            var statusOut = new StringWriter();
            var statusRc = await Varia.SsisRemoteHost.Program.RunCliAsync(["--status", "--policy", policyPath], statusOut, new StringWriter());
            Check(statusRc == 0, "--status succeeded");
            using var statusDoc = JsonDocument.Parse(statusOut.ToString());
            Check(statusDoc.RootElement.GetProperty("pairingArmed").GetBoolean(), "--status reports pairingArmed=true");

            // 3. --revoke-client persists revocation.
            var revokeOut = new StringWriter();
            var revokeRc = await Varia.SsisRemoteHost.Program.RunCliAsync(["--revoke-client", new string('c', 64), "--policy", policyPath], revokeOut, new StringWriter());
            Check(revokeRc == 0 && revokeOut.ToString().Contains("Revoked client", StringComparison.Ordinal), "--revoke-client succeeded");

            // 4. --serve refuses NT AUTHORITY\SYSTEM with exit code 3.
            var serveErr = new StringWriter();
            var serveRc = await Varia.SsisRemoteHost.Program.RunCliAsync(
                ["--serve", "--policy", policyPath],
                new StringWriter(),
                serveErr,
                isLocalSystemProbe: () => true);
            Check(serveRc == 3 && serveErr.ToString().Contains("SYSTEM", StringComparison.Ordinal), "--serve refused NT AUTHORITY\\SYSTEM");

            // 5. --install-service invokes installer runner and refuses SYSTEM.
            ProcessCommandSpec? capturedSpec = null;
            var instRc = await Varia.SsisRemoteHost.Program.RunCliAsync(
                ["--install-service", "--policy", policyPath, "--account", @"CORP\svc-ssis$"],
                new StringWriter(),
                new StringWriter(),
                installerRunner: spec => { capturedSpec = spec; return new ServiceInstallOutcome(true, 0, "ok", ""); });
            Check(instRc == 0 && capturedSpec?.FileName == "sc.exe", "--install-service dispatched sc.exe cleanly");
        }
        finally
        {
            CleanupDir(temp);
        }
    }

    private static Task CheckWindowsJobObjectTeardownAsync()
    {
        if (!OperatingSystem.IsWindows()) return Task.CompletedTask;

        using var proc = Process.Start(new ProcessStartInfo
        {
            FileName = "cmd.exe",
            Arguments = "/c ping -n 30 127.0.0.1 >nul",
            UseShellExecute = false,
            CreateNoWindow = true
        })!;

        using (var job = new SessionJobObject())
        {
            job.AssignProcess(proc);
            Check(!proc.HasExited, "Child process alive while Job Object is open");
        }

        var exited = proc.WaitForExit(5000);
        Check(exited, "Disposing SessionJobObject immediately killed child process (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE)");
        return Task.CompletedTask;
    }

    private static async Task CheckRealWindowsChildProcessBridgeTeardownAsync()
    {
        if (!OperatingSystem.IsWindows()) return;
        var temp = CreateTempDir("real-child");
        try
        {
            // Spawn `sort.exe` (silent on stdout until EOF -> guarantees Process.StandardOutput.BaseStream
            // is genuinely blocked inside synchronous Win32 ReadFile when disconnect and idle timeout fire!).
            var sortExe = Path.Combine(Environment.SystemDirectory, "sort.exe");
            var policy = new RemotePolicyConfig
            {
                BindAddress = "127.0.0.1",
                Port = 0,
                DataDirectory = temp,
                IdleTimeoutSeconds = 1,
                SsisHostExecutablePath = sortExe
            }.Validate();

            using var audit = new RemoteAuditLogger(Path.Combine(temp, "audit.jsonl"));
            var trackingFactory = new PidTrackingBackendFactory(new SsisHostChildBackendFactory());
            var bridge = new RemoteSessionBridge(policy, audit, trackingFactory);

            // 1. Client disconnect while real child's synchronous stdout ReadFile is blocked.
            var discIn = new Pipe();
            var discOut = new Pipe();
            var discTask = bridge.BridgeAsync(
                discIn.Reader.AsStream(),
                discOut.Writer.AsStream(),
                new string('1', 64),
                "CN=real-child-disc",
                "127.0.0.1",
                null,
                CancellationToken.None);
            await Task.Delay(100);
            var discPid = trackingFactory.LastPid;
            Check(discPid.HasValue && discPid.Value > 0, "Spawned real child process for disconnect check");
            await discIn.Writer.CompleteAsync();
            await discTask.WaitAsync(TimeSpan.FromSeconds(5));
            Check(bridge.ActiveSessions == 0, "Real Windows child-process bridge completed without deadlock on client disconnect");
            Check(WaitForPidGone(discPid!.Value, 3000), "Real child process terminated (zero orphan) after client disconnect");

            // 2. Idle timeout while real child's synchronous stdout ReadFile is blocked in kernel!
            var sw = Stopwatch.StartNew();
            var idleIn = new Pipe();
            var idleOut = new Pipe();
            var idleTask = bridge.BridgeAsync(
                idleIn.Reader.AsStream(),
                idleOut.Writer.AsStream(),
                new string('2', 64),
                "CN=real-child-idle",
                "127.0.0.1",
                null,
                CancellationToken.None);
            await idleTask.WaitAsync(TimeSpan.FromSeconds(5));
            sw.Stop();
            var idlePid = trackingFactory.LastPid;
            Check(sw.ElapsedMilliseconds >= 800, $"Idle timeout actually waited for 1s idle window while ReadFile blocked ({sw.ElapsedMilliseconds} ms)");
            Check(bridge.ActiveSessions == 0, "Real Windows child-process bridge tore down without deadlock on idle timeout");
            Check(idlePid.HasValue && WaitForPidGone(idlePid.Value, 3000), "Real child process terminated (zero orphan) after idle timeout");
        }
        finally
        {
            CleanupDir(temp);
        }
    }

    private static bool WaitForPidGone(int pid, int timeoutMs)
    {
        var sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < timeoutMs)
        {
            try
            {
                using var p = Process.GetProcessById(pid);
                if (p.HasExited) return true;
            }
            catch (ArgumentException)
            {
                return true;
            }
            Thread.Sleep(25);
        }
        return false;
    }

    private sealed class PidTrackingBackendFactory(ISessionBackendFactory inner) : ISessionBackendFactory
    {
        public int? LastPid { get; private set; }
        public ISessionBackend CreateSessionBackend(ValidatedRemotePolicy policy, string? targetBand)
        {
            var b = inner.CreateSessionBackend(policy, targetBand);
            LastPid = b.ProcessId;
            return b;
        }
    }

    private static HttpClient CreateHttp2Client(string expectedServerFp, X509Certificate2? clientCert) =>
        CreateHttp2Client(expectedServerFp, clientCert, out _);

    private static HttpClient CreateHttp2Client(
        string expectedServerFp,
        X509Certificate2? clientCert,
        out Func<SslProtocols> getNegotiatedProtocol)
    {
        var protocol = SslProtocols.None;
        getNegotiatedProtocol = () => protocol;

        var handler = new SocketsHttpHandler
        {
            PooledConnectionLifetime = TimeSpan.FromMinutes(2),
            SslOptions = new SslClientAuthenticationOptions
            {
                EnabledSslProtocols = OperatingSystem.IsMacOS() ? SslProtocols.None : SslProtocols.Tls13,
                ApplicationProtocols = [SslApplicationProtocol.Http2],
                RemoteCertificateValidationCallback = (sender, cert, _, _) =>
                {
                    if (sender is SslStream ssl)
                        protocol = ssl.SslProtocol;
                    if (cert is null) return false;
                    using var c2 = X509CertificateLoader.LoadCertificate(cert.GetRawCertData());
                    return string.Equals(PairingService.GetSha256Thumbprint(c2), expectedServerFp, StringComparison.OrdinalIgnoreCase);
                }
            }
        };

        if (clientCert is not null)
        {
            handler.SslOptions.ClientCertificates = new X509CertificateCollection { clientCert };
        }

        return new HttpClient(handler)
        {
            DefaultRequestVersion = HttpVersion.Version20,
            DefaultVersionPolicy = HttpVersionPolicy.RequestVersionExact
        };
    }

    private sealed class FakeTimeProvider : TimeProvider
    {
        private DateTimeOffset current;
        public FakeTimeProvider(DateTimeOffset start) => current = start;
        public override DateTimeOffset GetUtcNow() => current;
        public void Advance(TimeSpan delta) => current = current.Add(delta);
    }

    private sealed class FakeEnvironmentProbe(SessionEnvironmentInfo session) : IHostEnvironmentProbe
    {
        public IReadOnlyList<SsisBandCapability> ProbeSsisBands() =>
        [
            new("16.0", "SQL Server 2022", true, @"C:\Program Files\Microsoft SQL Server\160\DTS"),
            new("17.0", "SQL Server 2025", true, @"C:\Program Files\Microsoft SQL Server\170\DTS")
        ];
        public bool Probe32BitRuntimeAvailable() => true;
        public IReadOnlyList<string> ProbeOleDbProviders() => ["MSOLEDBSQL19", "Microsoft.ACE.OLEDB.16.0"];
        public IReadOnlyList<string> ProbeInstalledExtensions(IReadOnlyList<SsisBandCapability> bands) => ["Tasks/SampleCustomTask"];
        public bool ProbeMsdtcAvailable() => true;
        public SessionEnvironmentInfo ProbeSessionEnvironment() => session;
    }

    private sealed class EchoSessionBackendFactory : ISessionBackendFactory
    {
        public ISessionBackend CreateSessionBackend(ValidatedRemotePolicy policy, string? targetBand) => new EchoBackend();
    }

    private sealed class ScriptedBackendFactory : ISessionBackendFactory
    {
        public int ForwardedRequestCount;
        public RemoteFrameHeader? LastCancelHeader;
        public TaskCompletionSource ExecRunEntered { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource? HoldNextExecRun { get; set; }

        public ISessionBackend CreateSessionBackend(ValidatedRemotePolicy policy, string? targetBand) => new ScriptedBackend(this);

        private sealed class ScriptedBackend : ISessionBackend
        {
            private readonly Pipe inPipe = new();
            private readonly Pipe outPipe = new();
            private readonly CancellationTokenSource cts = new();
            private readonly Task pump;

            public ScriptedBackend(ScriptedBackendFactory owner)
            {
                pump = Task.Run(async () =>
                {
                    var reader = inPipe.Reader.AsStream();
                    var writer = outPipe.Writer.AsStream();
                    try
                    {
                        while (!cts.IsCancellationRequested)
                        {
                            var frame = await RemoteProtocolV2.ReadFrameAsync(reader, RemoteFrameDirection.ToHost, RemoteProtocolV2.MaxRequestBodyBytes, cts.Token);
                            if (!frame.HasValue) break;
                            var f = frame.Value;
                            if (f.Header.Kind == RemoteFrameKind.Ping)
                            {
                                var pong = RemoteProtocolV2.EncodeFrame(RemoteFrameKind.Pong, 0, f.Header.Arg, []);
                                await writer.WriteAsync(pong, cts.Token);
                                await writer.FlushAsync(cts.Token);
                            }
                            else if (f.Header.Kind == RemoteFrameKind.Cancel)
                            {
                                owner.LastCancelHeader = f.Header;
                            }
                            else if (f.Header.Kind == RemoteFrameKind.Request)
                            {
                                Interlocked.Increment(ref owner.ForwardedRequestCount);
                                var map = RemoteProtocolV2.TryDecodeControlMap(f.Body);
                                var method = map?["method"] as string;
                                if (method is "ssisHost.exec.run" or "exec.run")
                                {
                                    owner.ExecRunEntered.TrySetResult();
                                    if (owner.HoldNextExecRun is not null)
                                    {
                                        // Release the read loop asynchronously so incoming Cancel frames are still read!
                                        var reqId = f.Header.Id;
                                        var hold = owner.HoldNextExecRun;
                                        _ = Task.Run(async () =>
                                        {
                                            try
                                            {
                                                await hold.Task.WaitAsync(cts.Token);
                                                var okBody = RemoteProtocolV2.EncodeMap(new Dictionary<string, object?>
                                                {
                                                    ["result"] = new Dictionary<string, object?> { ["ok"] = true }
                                                });
                                                var resp = RemoteProtocolV2.EncodeFrame(RemoteFrameKind.Response, reqId, 0, okBody);
                                                await writer.WriteAsync(resp, cts.Token);
                                                await writer.FlushAsync(cts.Token);
                                            }
                                            catch { }
                                        });
                                        continue;
                                    }
                                }
                                var okBodySync = RemoteProtocolV2.EncodeMap(new Dictionary<string, object?>
                                {
                                    ["result"] = new Dictionary<string, object?> { ["ok"] = true }
                                });
                                var respSync = RemoteProtocolV2.EncodeFrame(RemoteFrameKind.Response, f.Header.Id, 0, okBodySync);
                                await writer.WriteAsync(respSync, cts.Token);
                                await writer.FlushAsync(cts.Token);
                            }
                        }
                    }
                    catch { }
                    finally
                    {
                        await outPipe.Writer.CompleteAsync();
                    }
                });
            }

            public Stream Input => inPipe.Writer.AsStream();
            public Stream Output => outPipe.Reader.AsStream();
            public int? ProcessId => null;

            public async ValueTask DisposeAsync()
            {
                cts.Cancel();
                await inPipe.Writer.CompleteAsync();
                try { await pump; } catch { }
                cts.Dispose();
            }
        }
    }

    private sealed class EventEmittingBackendFactory : ISessionBackendFactory
    {
        public ISessionBackend CreateSessionBackend(ValidatedRemotePolicy policy, string? targetBand) => new EventBackend();

        private sealed class EventBackend : ISessionBackend
        {
            private readonly Pipe inPipe = new();
            private readonly Pipe outPipe = new();

            public EventBackend()
            {
                _ = Task.Run(async () =>
                {
                    var evPayload = RemoteProtocolV2.EncodeMap(new Dictionary<string, object?>
                    {
                        ["type"] = "execution.viewerBatch",
                        ["rows"] = "SensitivePiiRowData"
                    });
                    var frame = RemoteProtocolV2.EncodeFrame(RemoteFrameKind.Event, 1, 0, evPayload);
                    await outPipe.Writer.WriteAsync(frame);
                    await outPipe.Writer.FlushAsync();
                });
            }

            public Stream Input => inPipe.Writer.AsStream();
            public Stream Output => outPipe.Reader.AsStream();
            public int? ProcessId => null;

            public async ValueTask DisposeAsync()
            {
                await inPipe.Writer.CompleteAsync();
                await outPipe.Writer.CompleteAsync();
            }
        }
    }

    private sealed class EchoBackend : ISessionBackend
    {
        private readonly Pipe inPipe = new();
        private readonly Pipe outPipe = new();
        private readonly CancellationTokenSource cts = new();
        private readonly Task pump;

        public EchoBackend()
        {
            pump = Task.Run(async () =>
            {
                var reader = inPipe.Reader.AsStream();
                var writer = outPipe.Writer.AsStream();
                try
                {
                    while (!cts.IsCancellationRequested)
                    {
                        var frame = await RemoteProtocolV2.ReadFrameAsync(reader, RemoteFrameDirection.ToHost, RemoteProtocolV2.MaxRequestBodyBytes, cts.Token);
                        if (!frame.HasValue) break;
                        if (frame.Value.Header.Kind == RemoteFrameKind.Ping)
                        {
                            var pong = RemoteProtocolV2.EncodeFrame(RemoteFrameKind.Pong, 0, frame.Value.Header.Arg, []);
                            await writer.WriteAsync(pong, cts.Token);
                            await writer.FlushAsync(cts.Token);
                        }
                    }
                }
                catch { }
                finally
                {
                    await outPipe.Writer.CompleteAsync();
                }
            });
        }

        public Stream Input => inPipe.Writer.AsStream();
        public Stream Output => outPipe.Reader.AsStream();
        public int? ProcessId => null;

        public async ValueTask DisposeAsync()
        {
            cts.Cancel();
            await inPipe.Writer.CompleteAsync();
            try { await pump; } catch { }
            cts.Dispose();
        }
    }

    private static Task CheckRemoteProtocolV2BoundsAsync()
    {
        // Depth 72 nested maps + > 500-byte key must decode cleanly (matching Protocol v2 MaxDepth=128, MaxKeyBytes=4096).
        var longKey = "Package\\" + new string('S', 500);
        Dictionary<string, object?> current = new(StringComparer.Ordinal) { [longKey] = "ok" };
        for (var i = 0; i < 71; i++)
            current = new Dictionary<string, object?>(StringComparer.Ordinal) { ["n"] = current };
        var encoded = RemoteProtocolV2.EncodeMap(current);
        var decoded = RemoteProtocolV2.TryDecodeControlMap(encoded);
        Check(decoded is not null, "RemoteProtocolV2 decodes depth-72 map with >500-byte key");

        // Depth 129 must be rejected.
        var deepTooFar = new Dictionary<string, object?>(StringComparer.Ordinal) { ["leaf"] = 1L };
        for (var i = 0; i < 128; i++)
            deepTooFar = new Dictionary<string, object?>(StringComparer.Ordinal) { ["n"] = deepTooFar };
        Check(RemoteProtocolV2.TryDecodeControlMap(RemoteProtocolV2.EncodeMap(deepTooFar)) is null,
            "RemoteProtocolV2 rejects control map nested deeper than 128 containers");

        // Key > 4096 bytes must be rejected.
        var overKey = new Dictionary<string, object?>(StringComparer.Ordinal) { [new string('k', 4097)] = 1L };
        Check(RemoteProtocolV2.TryDecodeControlMap(RemoteProtocolV2.EncodeMap(overKey)) is null,
            "RemoteProtocolV2 rejects control map key exceeding 4096 UTF-8 bytes");

        // Truncated 3-byte map16 header claiming 32,768 entries (de 80 00) and map32 claiming 32,769 entries (df 00 00 80 01) must fail fast.
        Check(RemoteProtocolV2.TryDecodeControlMap([0xDE, 0x80, 0x00]) is null
              && RemoteProtocolV2.TryDecodeControlMap([0xDF, 0x00, 0x00, 0x80, 0x01]) is null,
            "RemoteProtocolV2 rejects truncated map16/map32 count-bomb headers before allocating");
        return Task.CompletedTask;
    }

    private sealed class DuplexPipeHttpContent : HttpContent
    {
        private readonly PipeReader reader;

        public DuplexPipeHttpContent(PipeReader reader)
        {
            this.reader = reader;
            Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("application/x-varia-protocol-v2");
        }

        protected override bool TryComputeLength(out long length)
        {
            length = -1;
            return false;
        }

        protected override async Task SerializeToStreamAsync(Stream stream, TransportContext? context)
        {
            while (true)
            {
                var result = await reader.ReadAsync().ConfigureAwait(false);
                var buffer = result.Buffer;
                foreach (var segment in buffer)
                    await stream.WriteAsync(segment).ConfigureAwait(false);
                await stream.FlushAsync().ConfigureAwait(false);
                reader.AdvanceTo(buffer.End);
                if (result.IsCompleted) break;
            }
        }
    }
}
