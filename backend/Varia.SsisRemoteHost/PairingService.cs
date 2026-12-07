using System.Collections.Concurrent;
using System.Net;
using System.Net.Security;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;

namespace Varia.SsisRemoteHost;

public sealed record PairingChallenge(
    string PairingUri,
    string Token,
    string ServerFingerprintSha256,
    DateTimeOffset ExpiresAtUtc);

public sealed record PairedClientRecord(
    string ThumbprintSha256,
    string Subject,
    string Label,
    DateTimeOffset IssuedAtUtc,
    DateTimeOffset ExpiresAtUtc,
    string? LineageId = null);

public sealed record PairingEnrollOutcome(
    bool Succeeded,
    int HttpStatusCode,
    string? ErrorCode = null,
    string? ErrorMessage = null,
    string? ClientCertPem = null,
    string? CaCertPem = null,
    string? ThumbprintSha256 = null,
    DateTimeOffset? ExpiresAtUtc = null);

/// <summary>
/// Manages ECDSA P-256 host CA and TLS server certificates, single-use time-bounded pairing codes
/// with constant-time validation and 5-attempt lockout, CSR extension stripping (CA=false, EKU=clientAuth,
/// <= 180 day validity), client cert allowlist, and instant hot-reloaded revocation.
/// </summary>
public sealed class PairingService : IDisposable
{
    public const int DefaultPairingTtlMinutes = 15;
    public const int MaxPairingTtlMinutes = 60;
    public const int MaxFailedAttempts = 5;
    public const int MaxClientValidityDays = 180;
    public const int RateLimitMaxRequestsPerMinute = 10;
    public const int MaxRenewalsPerWindow = 3;
    public static readonly TimeSpan RenewalRateWindow = TimeSpan.FromHours(1);
    public const int MaxPairedClients = 64;

    private static readonly Oid ClientAuthEkuOid = new("1.3.6.1.5.5.7.3.2");
    private static readonly Oid ServerAuthEkuOid = new("1.3.6.1.5.5.7.3.1");

    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
    {
        WriteIndented = true
    };

    private readonly object stateGate = new();
    private readonly string pkiDir;
    private readonly string caPfxPath;
    private readonly string caCertPemPath;
    private readonly string serverPfxPath;
    private readonly string serverCertPemPath;
    private readonly string clientsPath;
    private readonly string revokedPath;
    private readonly string pairingStatePath;
    private readonly IPAddress bindAddress;
    private readonly int port;
    private readonly RemoteAuditLogger audit;
    private readonly TimeProvider timeProvider;

    private readonly ConcurrentDictionary<string, Queue<DateTimeOffset>> ipRateWindows = new(StringComparer.Ordinal);
    private readonly Dictionary<string, Queue<DateTimeOffset>> clientRenewalWindows = new(StringComparer.OrdinalIgnoreCase);
    private Dictionary<string, PairedClientRecord> pairedClients = new(StringComparer.OrdinalIgnoreCase);
    private HashSet<string> revokedThumbprints = new(StringComparer.OrdinalIgnoreCase);
    private bool revocationStoreCorrupt;
    private bool clientsStoreCorrupt;
    private PersistedPairingState? activePairing;
    private long clientsFileStamp;
    private long revokedFileStamp;
    private long pairingFileStamp;

    /// <summary>Raised synchronously when a client thumbprint is revoked in-process so live streams disconnect immediately.</summary>
    public event Action<string>? ClientRevoked;

    private X509Certificate2 caCertificate;
    private X509Certificate2 serverCertificate;
    private bool disposed;

    public PairingService(
        ValidatedRemotePolicy policy,
        RemoteAuditLogger audit,
        TimeProvider? timeProvider = null)
    {
        if (policy is null) throw new ArgumentNullException(nameof(policy));
        this.audit = audit ?? throw new ArgumentNullException(nameof(audit));
        this.timeProvider = timeProvider ?? TimeProvider.System;
        bindAddress = policy.BindAddress;
        port = policy.Port;

        pkiDir = Path.Combine(policy.DataDirectory, "pki");
        Directory.CreateDirectory(pkiDir);
        SecureFileAcl.RestrictDirectoryToCurrentUser(pkiDir);

        caPfxPath = Path.Combine(pkiDir, "ca.pfx");
        caCertPemPath = Path.Combine(pkiDir, "ca.crt");
        serverPfxPath = Path.Combine(pkiDir, "server.pfx");
        serverCertPemPath = Path.Combine(pkiDir, "server.crt");
        clientsPath = Path.Combine(pkiDir, "clients.json");
        revokedPath = Path.Combine(pkiDir, "revoked.json");
        pairingStatePath = Path.Combine(pkiDir, "pairing.json");

        (caCertificate, serverCertificate) = EnsureHostCertificates();
        ReloadStateFromDiskIfChanged(force: true);
    }

    public X509Certificate2 CaCertificate => caCertificate;
    public X509Certificate2 ServerCertificate => serverCertificate;
    public string CaCertPem => caCertificate.ExportCertificatePem();
    public string ServerFingerprintSha256 => GetSha256Thumbprint(serverCertificate);
    public string PkiDirectory => pkiDir;
    public string ServerKeyFilePath => serverPfxPath;
    public string CaKeyFilePath => caPfxPath;

    public bool IsArmed
    {
        get
        {
            lock (stateGate)
            {
                ReloadStateFromDiskIfChanged(force: false);
                return IsActivePairingArmedLocked();
            }
        }
    }

    public IReadOnlyList<PairedClientRecord> ListPairedClients()
    {
        lock (stateGate)
        {
            ReloadStateFromDiskIfChanged(force: false);
            return [.. pairedClients.Values.OrderBy(c => c.IssuedAtUtc)];
        }
    }

    public IReadOnlyCollection<string> ListRevokedThumbprints()
    {
        lock (stateGate)
        {
            ReloadStateFromDiskIfChanged(force: false);
            return [.. revokedThumbprints.Order(StringComparer.OrdinalIgnoreCase)];
        }
    }

    public PairingChallenge ArmPairing(TimeSpan? ttl = null, int? effectivePort = null)
    {
        var duration = ttl ?? TimeSpan.FromMinutes(DefaultPairingTtlMinutes);
        if (duration <= TimeSpan.Zero || duration > TimeSpan.FromMinutes(MaxPairingTtlMinutes))
            throw new ArgumentOutOfRangeException(nameof(ttl), $"Pairing TTL must be between 1 second and {MaxPairingTtlMinutes} minutes.");

        var randomBytes = RandomNumberGenerator.GetBytes(24); // 192 bits of entropy
        var token = Base64UrlEncode(randomBytes);
        var tokenHashHex = ComputeTokenHashHex(token);
        CryptographicOperations.ZeroMemory(randomBytes);

        var now = timeProvider.GetUtcNow();
        var expiresAt = now.Add(duration);

        lock (stateGate)
        {
            activePairing = new PersistedPairingState
            {
                TokenSha256Hex = tokenHashHex,
                CreatedAtUtc = now,
                ExpiresAtUtc = expiresAt,
                FailedAttempts = 0,
                Consumed = false,
                LockedOut = false
            };
            SavePairingStateLocked();
        }

        var host = IPAddress.IsLoopback(bindAddress)
            ? (bindAddress.AddressFamily == System.Net.Sockets.AddressFamily.InterNetworkV6 ? "[::1]" : "127.0.0.1")
            : (bindAddress.AddressFamily == System.Net.Sockets.AddressFamily.InterNetworkV6 ? $"[{bindAddress}]" : bindAddress.ToString());
        var listenPort = effectivePort ?? port;
        var uri = $"varia-pair://{host}:{listenPort}?fp={ServerFingerprintSha256}&token={token}";

        audit.Record("pairing.armed", "ok", reason: $"Pairing armed until {expiresAt:O}");
        return new PairingChallenge(uri, token, ServerFingerprintSha256, expiresAt);
    }

    public void DisarmPairing()
    {
        lock (stateGate)
        {
            activePairing = null;
            if (File.Exists(pairingStatePath))
            {
                try { File.Delete(pairingStatePath); } catch { }
            }
            pairingFileStamp = 0;
        }
    }

    public PairingEnrollOutcome EnrollClient(
        string? token,
        string? csrPem,
        string? label,
        string remoteIp,
        int validityDays = MaxClientValidityDays)
    {
        var now = timeProvider.GetUtcNow();
        if (!CheckIpRateLimit(remoteIp, now))
        {
            audit.Record("pairing.failed", "denied", remoteIp: remoteIp, reason: "Pairing rate limit exceeded.");
            return new PairingEnrollOutcome(false, 429, "RATE_LIMITED", "Too many pairing attempts from this address.");
        }

        lock (stateGate)
        {
            ReloadStateFromDiskIfChanged(force: false);

            if (activePairing is null || activePairing.Consumed || activePairing.LockedOut)
            {
                audit.Record("pairing.failed", "denied", remoteIp: remoteIp, reason: "Pairing is not armed.");
                return new PairingEnrollOutcome(false, 404, "PAIRING_NOT_ARMED", "Pairing is not currently armed.");
            }

            if (now >= activePairing.ExpiresAtUtc)
            {
                activePairing.Consumed = true;
                SavePairingStateLocked();
                audit.Record("pairing.failed", "denied", remoteIp: remoteIp, reason: "Pairing challenge expired.");
                return new PairingEnrollOutcome(false, 404, "PAIRING_EXPIRED", "Pairing challenge has expired.");
            }

            if (string.IsNullOrWhiteSpace(token))
            {
                return RecordFailedPairingAttemptLocked(remoteIp, "Missing pairing token.");
            }

            var submittedHash = Convert.FromHexString(ComputeTokenHashHex(token.Trim()));
            var expectedHash = Convert.FromHexString(activePairing.TokenSha256Hex);
            var matched = submittedHash.Length == expectedHash.Length
                && CryptographicOperations.FixedTimeEquals(submittedHash, expectedHash);
            CryptographicOperations.ZeroMemory(submittedHash);
            CryptographicOperations.ZeroMemory(expectedHash);

            if (!matched)
            {
                return RecordFailedPairingAttemptLocked(remoteIp, "Invalid pairing token.");
            }

            if (string.IsNullOrWhiteSpace(csrPem))
            {
                return new PairingEnrollOutcome(false, 400, "INVALID_CSR", "PKCS#10 CSR PEM is required.");
            }

            if (pairedClients.Count >= MaxPairedClients)
            {
                audit.Record("pairing.failed", "denied", remoteIp: remoteIp, reason: $"Paired client limit ({MaxPairedClients}) reached.");
                return new PairingEnrollOutcome(false, 429, "CLIENT_LIMIT_REACHED", $"Maximum paired clients ({MaxPairedClients}) reached. Revoke unused clients first.");
            }

            var issued = IssueClientCertificateFromCsr(csrPem, label, validityDays, now, out var errorCode, out var errorMessage);
            if (issued is null)
            {
                audit.Record("pairing.failed", "denied", remoteIp: remoteIp, reason: errorMessage);
                return new PairingEnrollOutcome(false, 400, errorCode, errorMessage);
            }

            using (issued)
            {
                var thumbprint = GetSha256Thumbprint(issued);
                var record = new PairedClientRecord(
                    thumbprint,
                    issued.Subject,
                    SanitizeLabel(label),
                    now,
                    issued.NotAfter.ToUniversalTime(),
                    LineageId: thumbprint);

                pairedClients[thumbprint] = record;
                SaveClientsLocked();

                // Single-use: burn pairing challenge immediately upon success.
                activePairing.Consumed = true;
                SavePairingStateLocked();

                audit.Record(
                    "pairing.succeeded",
                    "ok",
                    clientThumbprint: thumbprint,
                    clientSubject: record.Subject,
                    remoteIp: remoteIp,
                    reason: $"Client '{record.Label}' enrolled.");

                return new PairingEnrollOutcome(
                    Succeeded: true,
                    HttpStatusCode: 200,
                    ClientCertPem: issued.ExportCertificatePem(),
                    CaCertPem: CaCertPem,
                    ThumbprintSha256: thumbprint,
                    ExpiresAtUtc: record.ExpiresAtUtc);
            }
        }
    }

    public PairingEnrollOutcome RenewClient(
        X509Certificate2? currentClientCert,
        string? csrPem,
        string remoteIp,
        int validityDays = MaxClientValidityDays)
    {
        if (!IsAuthorizedClient(currentClientCert, out var denyReason))
        {
            audit.Record("client.renewed", "denied", remoteIp: remoteIp, reason: denyReason);
            return new PairingEnrollOutcome(false, 401, "UNAUTHORIZED", denyReason);
        }

        if (string.IsNullOrWhiteSpace(csrPem))
            return new PairingEnrollOutcome(false, 400, "INVALID_CSR", "PKCS#10 CSR PEM is required.");

        var now = timeProvider.GetUtcNow();
        if (!CheckIpRateLimit(remoteIp, now))
        {
            audit.Record("client.renewed", "denied", remoteIp: remoteIp, reason: "Renewal IP rate limit exceeded.");
            return new PairingEnrollOutcome(false, 429, "RATE_LIMITED", "Too many renewal requests from this address.");
        }

        lock (stateGate)
        {
            ReloadStateFromDiskIfChanged(force: false);
            var oldThumb = GetSha256Thumbprint(currentClientCert!);
            // M6: Re-verify authorization inside stateGate after hot-reload to close TOCTOU window.
            if (revocationStoreCorrupt || clientsStoreCorrupt
                || revokedThumbprints.Contains(oldThumb)
                || !pairedClients.TryGetValue(oldThumb, out var oldRecord))
            {
                audit.Record("client.renewed", "denied", clientThumbprint: oldThumb, remoteIp: remoteIp, reason: "Client certificate revoked or no longer authorized.");
                return new PairingEnrollOutcome(false, 403, "CLIENT_REVOKED", "Client certificate has been revoked or is no longer authorized.");
            }

            // H-45: Check per-client-lineage renewal rate limit WITHOUT burning quota before CSR validation succeeds.
            var lineageId = string.IsNullOrWhiteSpace(oldRecord.LineageId) ? oldThumb : oldRecord.LineageId!;
            if (!HasClientRenewalQuotaLocked(lineageId, now))
            {
                audit.Record("client.renewed", "denied", clientThumbprint: oldThumb, remoteIp: remoteIp, reason: "Per-client renewal rate limit exceeded.");
                return new PairingEnrollOutcome(false, 429, "RATE_LIMITED", $"Too many certificate renewals for this client (limit {MaxRenewalsPerWindow} per hour).");
            }

            var existingLabel = oldRecord.Label;

            var issued = IssueClientCertificateFromCsr(csrPem, existingLabel, validityDays, now, out var errorCode, out var errorMessage);
            if (issued is null)
            {
                audit.Record("client.renewed", "denied", clientThumbprint: oldThumb, remoteIp: remoteIp, reason: errorMessage);
                return new PairingEnrollOutcome(false, 400, errorCode, errorMessage);
            }

            using (issued)
            {
                var newThumb = GetSha256Thumbprint(issued);
                var record = new PairedClientRecord(
                    newThumb,
                    issued.Subject,
                    existingLabel,
                    now,
                    issued.NotAfter.ToUniversalTime(),
                    LineageId: lineageId);

                // H-45: Atomically replace oldThumb with newThumb (1-for-1 rotation) with rollback if disk persistence fails.
                pairedClients.Remove(oldThumb);
                pairedClients[newThumb] = record;
                try
                {
                    SaveClientsLocked();
                }
                catch
                {
                    pairedClients.Remove(newThumb);
                    pairedClients[oldThumb] = oldRecord;
                    throw;
                }
                RecordClientRenewalLocked(lineageId, now);

                audit.Record(
                    "client.renewed",
                    "ok",
                    clientThumbprint: newThumb,
                    clientSubject: record.Subject,
                    remoteIp: remoteIp,
                    reason: $"Renewed (replaced) from {oldThumb[..Math.Min(16, oldThumb.Length)]}.");

                return new PairingEnrollOutcome(
                    Succeeded: true,
                    HttpStatusCode: 200,
                    ClientCertPem: issued.ExportCertificatePem(),
                    CaCertPem: CaCertPem,
                    ThumbprintSha256: newThumb,
                    ExpiresAtUtc: record.ExpiresAtUtc);
            }
        }
    }

    private bool HasClientRenewalQuotaLocked(string lineageId, DateTimeOffset now)
    {
        if (!clientRenewalWindows.TryGetValue(lineageId, out var window))
            return true;
        var cutoff = now.Subtract(RenewalRateWindow);
        while (window.Count > 0 && window.Peek() < cutoff)
            window.Dequeue();
        return window.Count < MaxRenewalsPerWindow;
    }

    private void RecordClientRenewalLocked(string lineageId, DateTimeOffset now)
    {
        if (!clientRenewalWindows.TryGetValue(lineageId, out var window))
        {
            window = new Queue<DateTimeOffset>();
            clientRenewalWindows[lineageId] = window;
        }
        var cutoff = now.Subtract(RenewalRateWindow);
        while (window.Count > 0 && window.Peek() < cutoff)
            window.Dequeue();
        window.Enqueue(now);
    }

    public bool IsThumbprintAuthorized(string? thumbprintSha256)
    {
        if (string.IsNullOrWhiteSpace(thumbprintSha256)) return false;
        var normalized = NormalizeThumbprint(thumbprintSha256);
        if (normalized.Length != 64) return false;

        lock (stateGate)
        {
            ReloadStateFromDiskIfChanged(force: false);
            if (revocationStoreCorrupt || clientsStoreCorrupt)
                return false;
            if (revokedThumbprints.Contains(normalized))
                return false;
            return pairedClients.ContainsKey(normalized);
        }
    }

    public bool RevokeClient(string thumbprintSha256)
    {
        var normalized = NormalizeThumbprint(thumbprintSha256);
        if (normalized.Length != 64)
            throw new ArgumentException("Client certificate SHA-256 thumbprint must be 64 hex characters.", nameof(thumbprintSha256));

        bool added;
        lock (stateGate)
        {
            ReloadStateFromDiskIfChanged(force: false);
            added = revokedThumbprints.Add(normalized);
            var removedFromClients = pairedClients.Remove(normalized);
            SaveRevokedLocked();
            if (removedFromClients)
                SaveClientsLocked();
            audit.Record("client.revoked", "ok", clientThumbprint: normalized, reason: added ? "Client thumbprint revoked." : "Client thumbprint was already revoked.");
        }

        // H-45: Immediately notify live stream listeners so open /v2/rpc streams disconnect without waiting for poll.
        try { ClientRevoked?.Invoke(normalized); } catch { }
        return added;
    }

    /// <summary>
    /// Per-connection TLS RemoteCertificateValidationCallback invoked inside Kestrel's
    /// ServerOptionsSelectionCallback. Rejects missing client certs at TLS handshake time whenever
    /// pairing is NOT armed.
    /// </summary>
    public bool ValidateTlsClientCertificate(X509Certificate? cert, SslPolicyErrors sslPolicyErrors)
    {
        _ = sslPolicyErrors;
        lock (stateGate)
        {
            ReloadStateFromDiskIfChanged(force: false);
            if (cert is null)
            {
                return IsActivePairingArmedLocked();
            }
        }

        using var cert2 = cert is X509Certificate2 existing
            ? X509CertificateLoader.LoadCertificate(existing.RawData)
            : X509CertificateLoader.LoadCertificate(cert.GetRawCertData());
        return IsAuthorizedClient(cert2, out _);
    }

    public bool IsAuthorizedClient(X509Certificate2? cert, out string? denialReason)
    {
        denialReason = null;
        if (cert is null)
        {
            denialReason = "Client certificate is required.";
            return false;
        }

        var thumbprint = GetSha256Thumbprint(cert);
        lock (stateGate)
        {
            ReloadStateFromDiskIfChanged(force: false);
            if (revocationStoreCorrupt)
            {
                denialReason = "Revocation store is unreadable or corrupt; failing closed.";
                return false;
            }
            if (clientsStoreCorrupt)
            {
                denialReason = "Paired clients store is unreadable or corrupt; failing closed.";
                return false;
            }
            if (revokedThumbprints.Contains(thumbprint))
            {
                denialReason = "Client certificate has been revoked.";
                return false;
            }
            if (!pairedClients.ContainsKey(thumbprint))
            {
                denialReason = "Client certificate is not in the paired allowlist.";
                return false;
            }
        }

        var now = timeProvider.GetUtcNow();
        if (now < cert.NotBefore.ToUniversalTime() || now > cert.NotAfter.ToUniversalTime())
        {
            denialReason = "Client certificate is expired or not yet valid.";
            return false;
        }

        // Verify leaf constraints: CA=false and EKU=clientAuth.
        var basic = cert.Extensions.OfType<X509BasicConstraintsExtension>().FirstOrDefault();
        if (basic is null || basic.CertificateAuthority)
        {
            denialReason = "Client certificate must be a non-CA leaf certificate.";
            return false;
        }

        var eku = cert.Extensions.OfType<X509EnhancedKeyUsageExtension>().FirstOrDefault();
        var hasClientAuth = false;
        if (eku is not null)
        {
            foreach (var oid in eku.EnhancedKeyUsages)
            {
                if (string.Equals(oid.Value, ClientAuthEkuOid.Value, StringComparison.Ordinal))
                {
                    hasClientAuth = true;
                    break;
                }
            }
        }
        if (!hasClientAuth)
        {
            denialReason = "Client certificate is missing clientAuth EKU.";
            return false;
        }

        // Cryptographically verify chain signature against host CA.
        using var chain = new X509Chain();
        chain.ChainPolicy.TrustMode = X509ChainTrustMode.CustomRootTrust;
        chain.ChainPolicy.CustomTrustStore.Add(caCertificate);
        chain.ChainPolicy.RevocationMode = X509RevocationMode.NoCheck;
        chain.ChainPolicy.VerificationFlags = X509VerificationFlags.NoFlag;
        chain.ChainPolicy.VerificationTime = now.UtcDateTime;
        if (!chain.Build(cert))
        {
            denialReason = "Client certificate chain verification failed.";
            return false;
        }

        return true;
    }

    private PairingEnrollOutcome RecordFailedPairingAttemptLocked(string remoteIp, string reason)
    {
        if (activePairing is null)
            return new PairingEnrollOutcome(false, 404, "PAIRING_NOT_ARMED", "Pairing is not armed.");

        activePairing.FailedAttempts++;
        if (activePairing.FailedAttempts >= MaxFailedAttempts)
        {
            activePairing.LockedOut = true;
            activePairing.Consumed = true;
            SavePairingStateLocked();
            audit.Record("pairing.lockedOut", "denied", remoteIp: remoteIp, reason: $"Pairing auto-burned after {MaxFailedAttempts} failed attempts.");
            return new PairingEnrollOutcome(false, 429, "PAIRING_LOCKED_OUT", "Pairing challenge locked out and burned after too many failed attempts.");
        }

        SavePairingStateLocked();
        audit.Record("pairing.failed", "denied", remoteIp: remoteIp, reason: reason);
        return new PairingEnrollOutcome(false, 401, "INVALID_TOKEN", "Invalid pairing token.");
    }

    private bool CheckIpRateLimit(string remoteIp, DateTimeOffset now)
    {
        var cutoff = now.AddMinutes(-1);
        if (ipRateWindows.Count > 1024)
        {
            foreach (var kv in ipRateWindows)
            {
                lock (kv.Value)
                {
                    while (kv.Value.Count > 0 && kv.Value.Peek() < cutoff)
                        kv.Value.Dequeue();
                    if (kv.Value.Count == 0)
                        ipRateWindows.TryRemove(kv.Key, out _);
                }
            }
            if (ipRateWindows.Count > 4096)
                ipRateWindows.Clear();
        }

        var key = string.IsNullOrWhiteSpace(remoteIp) ? "unknown" : remoteIp;
        var window = ipRateWindows.GetOrAdd(key, _ => new Queue<DateTimeOffset>());
        lock (window)
        {
            while (window.Count > 0 && window.Peek() < cutoff)
                window.Dequeue();
            if (window.Count >= RateLimitMaxRequestsPerMinute)
                return false;
            window.Enqueue(now);
            return true;
        }
    }

    private X509Certificate2? IssueClientCertificateFromCsr(
        string csrPem,
        string? label,
        int validityDays,
        DateTimeOffset now,
        out string? errorCode,
        out string? errorMessage)
    {
        errorCode = null;
        errorMessage = null;

        CertificateRequest parsedCsr;
        try
        {
            // Verify CSR cryptographic signature; we intentionally discard all client-supplied extensions below.
            parsedCsr = CertificateRequest.LoadSigningRequestPem(
                csrPem,
                HashAlgorithmName.SHA256,
                CertificateRequestLoadOptions.UnsafeLoadCertificateExtensions);
        }
        catch (Exception ex)
        {
            errorCode = "INVALID_CSR";
            errorMessage = $"Could not parse or verify CSR signature: {ex.Message}";
            return null;
        }

        var safeLabel = SanitizeLabel(label);
        var subject = new X500DistinguishedName($"CN=varia-client-{safeLabel}, O=Varia SQL Manager");

        // Build a brand-new CertificateRequest copying ONLY the verified public key — stripping ALL CSR extensions!
        // Dispose extracted native public key handles deterministically via `using`.
        using var ecdsaPub = parsedCsr.PublicKey.GetECDsaPublicKey();
        using var rsaPub = ecdsaPub is null ? parsedCsr.PublicKey.GetRSAPublicKey() : null;

        CertificateRequest cleanRequest;
        if (ecdsaPub is not null)
        {
            if (ecdsaPub.KeySize < 256)
            {
                errorCode = "WEAK_KEY";
                errorMessage = "ECDSA key must be at least 256 bits (P-256).";
                return null;
            }
            cleanRequest = new CertificateRequest(subject, ecdsaPub, HashAlgorithmName.SHA256);
        }
        else if (rsaPub is not null)
        {
            if (rsaPub.KeySize < 2048)
            {
                errorCode = "WEAK_KEY";
                errorMessage = "RSA key must be at least 2048 bits.";
                return null;
            }
            cleanRequest = new CertificateRequest(subject, rsaPub, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        }
        else
        {
            errorCode = "UNSUPPORTED_KEY";
            errorMessage = "CSR must use an ECDSA (>= P-256) or RSA (>= 2048-bit) public key.";
            return null;
        }

        // Strictly force CA=false, DigitalSignature, EKU=clientAuth.
        cleanRequest.CertificateExtensions.Add(new X509BasicConstraintsExtension(
            certificateAuthority: false,
            hasPathLengthConstraint: false,
            pathLengthConstraint: 0,
            critical: true));
        cleanRequest.CertificateExtensions.Add(new X509KeyUsageExtension(
            X509KeyUsageFlags.DigitalSignature,
            critical: true));
        cleanRequest.CertificateExtensions.Add(new X509EnhancedKeyUsageExtension(
            new OidCollection { ClientAuthEkuOid },
            critical: true));
        cleanRequest.CertificateExtensions.Add(new X509SubjectKeyIdentifierExtension(
            cleanRequest.PublicKey,
            critical: false));

        var boundedDays = Math.Clamp(validityDays, 1, MaxClientValidityDays);
        var serial = RandomNumberGenerator.GetBytes(16);
        serial[0] &= 0x7F; // Ensure positive ASN.1 integer.
        var notBefore = now.AddMinutes(-5);
        var notAfter = now.AddDays(boundedDays);

        return cleanRequest.Create(caCertificate, notBefore, notAfter, serial);
    }

    private (X509Certificate2 Ca, X509Certificate2 Server) EnsureHostCertificates()
    {
        if (File.Exists(caPfxPath) && File.Exists(serverPfxPath))
        {
            SecureFileAcl.RestrictFileToCurrentUser(caPfxPath);
            SecureFileAcl.RestrictFileToCurrentUser(serverPfxPath);
            var flags = OperatingSystem.IsWindows()
                ? X509KeyStorageFlags.UserKeySet | X509KeyStorageFlags.Exportable
                : X509KeyStorageFlags.Exportable;
            var loadedCa = X509CertificateLoader.LoadPkcs12FromFile(caPfxPath, password: null, flags);
            var loadedServer = X509CertificateLoader.LoadPkcs12FromFile(serverPfxPath, password: null, flags);
            return (loadedCa, loadedServer);
        }

        var now = timeProvider.GetUtcNow();
        byte[]? caPfxBytes = null;
        byte[]? serverPfxBytes = null;
        try
        {
            // 1. Generate self-signed ECDSA P-256 Host Root CA.
            using var caKey = ECDsa.Create(ECCurve.NamedCurves.nistP256);
            var caReq = new CertificateRequest(
                new X500DistinguishedName("CN=Varia SSIS Remote Host CA, O=Varia SQL Manager"),
                caKey,
                HashAlgorithmName.SHA256);
            caReq.CertificateExtensions.Add(new X509BasicConstraintsExtension(
                certificateAuthority: true,
                hasPathLengthConstraint: true,
                pathLengthConstraint: 0,
                critical: true));
            caReq.CertificateExtensions.Add(new X509KeyUsageExtension(
                X509KeyUsageFlags.KeyCertSign | X509KeyUsageFlags.CrlSign,
                critical: true));
            caReq.CertificateExtensions.Add(new X509SubjectKeyIdentifierExtension(caReq.PublicKey, critical: false));

            using var rawCa = caReq.CreateSelfSigned(now.AddMinutes(-5), now.AddYears(5));
            caPfxBytes = rawCa.Export(X509ContentType.Pkcs12);
            SecureFileAcl.WriteRestrictedBytes(caPfxPath, caPfxBytes);
            SecureFileAcl.WriteRestrictedText(caCertPemPath, rawCa.ExportCertificatePem());

            // 2. Generate ECDSA P-256 TLS Server Certificate signed by the Host CA.
            using var serverKey = ECDsa.Create(ECCurve.NamedCurves.nistP256);
            var serverReq = new CertificateRequest(
                new X500DistinguishedName("CN=Varia SSIS Remote Host"),
                serverKey,
                HashAlgorithmName.SHA256);
            serverReq.CertificateExtensions.Add(new X509BasicConstraintsExtension(false, false, 0, critical: true));
            serverReq.CertificateExtensions.Add(new X509KeyUsageExtension(X509KeyUsageFlags.DigitalSignature, critical: true));
            serverReq.CertificateExtensions.Add(new X509EnhancedKeyUsageExtension(
                new OidCollection { ServerAuthEkuOid },
                critical: true));
            var sanBuilder = new SubjectAlternativeNameBuilder();
            sanBuilder.AddDnsName("localhost");
            sanBuilder.AddIpAddress(IPAddress.Loopback);
            sanBuilder.AddIpAddress(IPAddress.IPv6Loopback);
            if (!IPAddress.IsLoopback(bindAddress) && !bindAddress.Equals(IPAddress.Any) && !bindAddress.Equals(IPAddress.IPv6Any))
            {
                sanBuilder.AddIpAddress(bindAddress);
            }
            try
            {
                var machine = Environment.MachineName;
                if (!string.IsNullOrWhiteSpace(machine) && Uri.CheckHostName(machine) == UriHostNameType.Dns)
                    sanBuilder.AddDnsName(machine);
            }
            catch { }
            serverReq.CertificateExtensions.Add(sanBuilder.Build());

            var serial = RandomNumberGenerator.GetBytes(16);
            serial[0] &= 0x7F;
            using var serverPublic = serverReq.Create(rawCa, now.AddMinutes(-5), now.AddYears(2), serial);
            using var serverWithKey = serverPublic.CopyWithPrivateKey(serverKey);
            serverPfxBytes = serverWithKey.Export(X509ContentType.Pkcs12);
            SecureFileAcl.WriteRestrictedBytes(serverPfxPath, serverPfxBytes);
            SecureFileAcl.WriteRestrictedText(serverCertPemPath, serverWithKey.ExportCertificatePem());

            var loadFlags = OperatingSystem.IsWindows()
                ? X509KeyStorageFlags.UserKeySet | X509KeyStorageFlags.Exportable
                : X509KeyStorageFlags.Exportable;

            var persistentCa = X509CertificateLoader.LoadPkcs12(caPfxBytes, password: null, loadFlags);
            var persistentServer = X509CertificateLoader.LoadPkcs12(serverPfxBytes, password: null, loadFlags);
            return (persistentCa, persistentServer);
        }
        finally
        {
            if (caPfxBytes is not null) CryptographicOperations.ZeroMemory(caPfxBytes);
            if (serverPfxBytes is not null) CryptographicOperations.ZeroMemory(serverPfxBytes);
        }
    }

    private bool IsActivePairingArmedLocked()
    {
        if (activePairing is null || activePairing.Consumed || activePairing.LockedOut)
            return false;
        return timeProvider.GetUtcNow() < activePairing.ExpiresAtUtc;
    }

    private void ReloadStateFromDiskIfChanged(bool force)
    {
        var currentClientsStamp = GetFileStamp(clientsPath);
        if (force || clientsStoreCorrupt || currentClientsStamp != clientsFileStamp)
        {
            if (File.Exists(clientsPath))
            {
                if (TryReadJsonWithRetry<List<PairedClientRecord>>(clientsPath, out var list) && list is not null)
                {
                    pairedClients = list.ToDictionary(r => NormalizeThumbprint(r.ThumbprintSha256), r => r, StringComparer.OrdinalIgnoreCase);
                    clientsStoreCorrupt = false;
                    clientsFileStamp = currentClientsStamp;
                }
                else
                {
                    // C1: Fail closed! Never advance stamp or wipe state on transient I/O or corrupt store.
                    clientsStoreCorrupt = true;
                }
            }
            else
            {
                pairedClients = new Dictionary<string, PairedClientRecord>(StringComparer.OrdinalIgnoreCase);
                clientsStoreCorrupt = false;
                clientsFileStamp = currentClientsStamp;
            }
        }

        var currentRevokedStamp = GetFileStamp(revokedPath);
        if (force || revocationStoreCorrupt || currentRevokedStamp != revokedFileStamp)
        {
            if (File.Exists(revokedPath))
            {
                if (TryReadJsonWithRetry<List<string>>(revokedPath, out var list) && list is not null)
                {
                    revokedThumbprints = new HashSet<string>(list.Select(NormalizeThumbprint), StringComparer.OrdinalIgnoreCase);
                    revocationStoreCorrupt = false;
                    revokedFileStamp = currentRevokedStamp;
                }
                else
                {
                    // C1: Fail closed! Never clear revokedThumbprints or advance stamp on read/parse error.
                    revocationStoreCorrupt = true;
                }
            }
            else
            {
                revokedThumbprints = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                revocationStoreCorrupt = false;
                revokedFileStamp = currentRevokedStamp;
            }
        }

        var currentPairingStamp = GetFileStamp(pairingStatePath);
        if (force || currentPairingStamp != pairingFileStamp)
        {
            if (File.Exists(pairingStatePath))
            {
                if (TryReadJsonWithRetry<PersistedPairingState>(pairingStatePath, out var state))
                {
                    activePairing = state;
                    pairingFileStamp = currentPairingStamp;
                }
                else
                {
                    // Fail closed: disarm pairing on unreadable pairing file without advancing stamp.
                    activePairing = null;
                }
            }
            else
            {
                activePairing = null;
                pairingFileStamp = currentPairingStamp;
            }
        }
    }

    private static bool TryReadJsonWithRetry<T>(string path, out T? value)
    {
        for (var attempt = 0; attempt < 3; attempt++)
        {
            try
            {
                var text = File.ReadAllText(path);
                value = JsonSerializer.Deserialize<T>(text, JsonOptions);
                return value is not null;
            }
            catch (IOException) when (attempt < 2)
            {
                Thread.Sleep(10);
            }
            catch
            {
                value = default;
                return false;
            }
        }
        value = default;
        return false;
    }

    private void SaveClientsLocked()
    {
        var json = JsonSerializer.Serialize(pairedClients.Values.OrderBy(c => c.IssuedAtUtc).ToList(), JsonOptions) + "\n";
        SecureFileAcl.WriteRestrictedText(clientsPath, json);
        clientsFileStamp = GetFileStamp(clientsPath);
    }

    private void SaveRevokedLocked()
    {
        var json = JsonSerializer.Serialize(revokedThumbprints.Order(StringComparer.OrdinalIgnoreCase).ToList(), JsonOptions) + "\n";
        SecureFileAcl.WriteRestrictedText(revokedPath, json);
        revokedFileStamp = GetFileStamp(revokedPath);
    }

    private void SavePairingStateLocked()
    {
        if (activePairing is null) return;
        var json = JsonSerializer.Serialize(activePairing, JsonOptions) + "\n";
        SecureFileAcl.WriteRestrictedText(pairingStatePath, json);
        pairingFileStamp = GetFileStamp(pairingStatePath);
    }

    private static long GetFileStamp(string path)
    {
        if (!File.Exists(path)) return 0;
        var info = new FileInfo(path);
        return HashCode.Combine(info.LastWriteTimeUtc.Ticks, info.Length);
    }

    public static string GetSha256Thumbprint(X509Certificate2 cert) =>
        cert.GetCertHashString(HashAlgorithmName.SHA256).ToLowerInvariant();

    public static string NormalizeThumbprint(string raw) =>
        (raw ?? string.Empty).Replace(":", string.Empty, StringComparison.Ordinal)
            .Replace(" ", string.Empty, StringComparison.Ordinal)
            .Trim()
            .ToLowerInvariant();

    private static string ComputeTokenHashHex(string token)
    {
        var bytes = Encoding.UTF8.GetBytes(token);
        var hash = SHA256.HashData(bytes);
        CryptographicOperations.ZeroMemory(bytes);
        return Convert.ToHexString(hash).ToLowerInvariant();
    }

    private static string Base64UrlEncode(byte[] bytes) =>
        Convert.ToBase64String(bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_');

    private static string SanitizeLabel(string? label)
    {
        var trimmed = (label ?? string.Empty).Trim();
        if (trimmed.Length == 0) return "desktop";
        var sb = new StringBuilder(Math.Min(48, trimmed.Length));
        foreach (var ch in trimmed)
        {
            if (char.IsLetterOrDigit(ch) || ch == '-' || ch == '_' || ch == '.')
                sb.Append(ch);
            if (sb.Length >= 48) break;
        }
        return sb.Length > 0 ? sb.ToString() : "desktop";
    }

    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        caCertificate.Dispose();
        serverCertificate.Dispose();
    }

    private sealed class PersistedPairingState
    {
        public string TokenSha256Hex { get; set; } = string.Empty;
        public DateTimeOffset CreatedAtUtc { get; set; }
        public DateTimeOffset ExpiresAtUtc { get; set; }
        public int FailedAttempts { get; set; }
        public bool Consumed { get; set; }
        public bool LockedOut { get; set; }
    }
}
