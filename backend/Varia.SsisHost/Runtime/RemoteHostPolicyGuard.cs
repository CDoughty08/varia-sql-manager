using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Xml;
using Microsoft.Win32.SafeHandles;
using Varia.SsisHost.Protocol;

namespace Varia.SsisHost.Runtime;

internal sealed class RemoteHostPolicyOptions
{
    public static readonly RemoteHostPolicyOptions Disabled = new(
        remoteHostPolicyActive: false,
        allowedRoots: Array.Empty<string>(),
        allowPrivateTargets: true,
        allowExecuteProcess: true,
        blockedTargetHosts: Array.Empty<string>());

    public RemoteHostPolicyOptions(
        bool remoteHostPolicyActive,
        IReadOnlyList<string> allowedRoots,
        bool allowPrivateTargets = false,
        bool allowExecuteProcess = true,
        IReadOnlyList<string>? blockedTargetHosts = null)
    {
        RemoteHostPolicyActive = remoteHostPolicyActive;
        var canonicalRoots = new List<string>(allowedRoots.Count);
        foreach (var root in allowedRoots)
        {
            if (string.IsNullOrWhiteSpace(root)) continue;
            canonicalRoots.Add(RemoteHostPolicyGuard.CanonicalizeRealPath(root.Trim()));
        }
        AllowedRoots = canonicalRoots;
        AllowPrivateTargets = allowPrivateTargets;
        AllowExecuteProcess = allowExecuteProcess;

        var blocked = new List<string>();
        if (blockedTargetHosts is not null)
        {
            foreach (var h in blockedTargetHosts)
            {
                var trimmed = (h ?? string.Empty).Trim().ToLowerInvariant();
                if (trimmed.Length > 0) blocked.Add(trimmed);
            }
        }
        BlockedTargetHosts = blocked;
    }

    public bool RemoteHostPolicyActive { get; }
    public IReadOnlyList<string> AllowedRoots { get; }
    public bool AllowPrivateTargets { get; }
    public bool AllowExecuteProcess { get; }
    public IReadOnlyList<string> BlockedTargetHosts { get; }

    public static RemoteHostPolicyOptions FromEnvironment()
    {
        var activeRaw = Environment.GetEnvironmentVariable("VARIA_SSIS_REMOTE_HOST_POLICY");
        var active = string.Equals(activeRaw, "1", StringComparison.Ordinal)
            || string.Equals(activeRaw, "true", StringComparison.OrdinalIgnoreCase);
        if (!active) return Disabled;

        var rootsRaw = Environment.GetEnvironmentVariable("VARIA_SSIS_ALLOWED_ROOTS") ?? string.Empty;
        var roots = new List<string>();
        foreach (var part in rootsRaw.Split(new[] { Path.PathSeparator }, StringSplitOptions.RemoveEmptyEntries))
        {
            var trimmed = part.Trim();
            if (trimmed.Length > 0) roots.Add(trimmed);
        }

        var allowPrivRaw = Environment.GetEnvironmentVariable("VARIA_SSIS_ALLOW_PRIVATE_TARGETS");
        var allowPrivate = string.Equals(allowPrivRaw, "1", StringComparison.Ordinal)
            || string.Equals(allowPrivRaw, "true", StringComparison.OrdinalIgnoreCase);

        var allowExecProcRaw = Environment.GetEnvironmentVariable("VARIA_SSIS_ALLOW_EXECUTE_PROCESS");
        var allowExecProc = !string.Equals(allowExecProcRaw, "0", StringComparison.Ordinal)
            && !string.Equals(allowExecProcRaw, "false", StringComparison.OrdinalIgnoreCase);

        var blockedRaw = Environment.GetEnvironmentVariable("VARIA_SSIS_BLOCKED_TARGET_HOSTS") ?? string.Empty;
        var blocked = new List<string>();
        foreach (var part in blockedRaw.Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries))
        {
            var trimmed = part.Trim().ToLowerInvariant();
            if (trimmed.Length > 0) blocked.Add(trimmed);
        }

        return new RemoteHostPolicyOptions(
            remoteHostPolicyActive: true,
            allowedRoots: roots,
            allowPrivateTargets: allowPrivate,
            allowExecuteProcess: allowExecProc,
            blockedTargetHosts: blocked);
    }
}

internal sealed class TargetResolutionResult
{
    public TargetResolutionResult(bool allowed, IPAddress? resolvedAddress, string? errorCode, string? errorMessage)
    {
        Allowed = allowed;
        ResolvedAddress = resolvedAddress;
        ErrorCode = errorCode;
        ErrorMessage = errorMessage;
    }

    public bool Allowed { get; }
    public IPAddress? ResolvedAddress { get; }
    public string? ErrorCode { get; }
    public string? ErrorMessage { get; }
}

/// <summary>
/// Enforces TOCTOU-free single-DNS SSRF blocking (rejecting IPv6 zone IDs, unwrapping IPv4-mapped/NAT64/
/// SIIT/IPv4-compatible IPv6, blocking link-local 169.254.0.0/16, fe80::/10, fd00:ec2::254, ULA/private/
/// loopback unless permitted) and canonical AllowedRoots path containment with Win32
/// GetFinalPathNameByHandleW + GetFileAttributesW dangling-reparse-point fail-closed enforcement.
/// </summary>
internal static class RemoteHostPolicyGuard
{
    private static readonly byte[] AwsIpv6MetadataBytes = IPAddress.Parse("fd00:ec2::254").GetAddressBytes();

    public static async Task<TargetResolutionResult> ResolveAndValidateTargetAsync(
        string host,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver,
        CancellationToken token)
    {
        var trimmed = (host ?? string.Empty).Trim();
        if (trimmed.Length == 0)
            return new TargetResolutionResult(false, null, "INVALID_CONNECTION", "Target host is empty.");

        // Strip optional IPv6 brackets.
        if (trimmed.StartsWith("[", StringComparison.Ordinal) && trimmed.EndsWith("]", StringComparison.Ordinal) && trimmed.Length > 2)
            trimmed = trimmed.Substring(1, trimmed.Length - 2);

        // C4: Reject any IPv6 zone/scope ID notation (e.g. fd00:ec2::254%1, ::1%1, fe80::1%eth0) unconditionally.
        if (trimmed.IndexOf('%') >= 0)
            return new TargetResolutionResult(false, null, "SSRF_BLOCKED", "IPv6 zone/scope identifiers are forbidden by remote host SSRF policy.");

        if (IsHostnameBlocked(trimmed, policy.BlockedTargetHosts))
            return new TargetResolutionResult(false, null, "SSRF_BLOCKED", $"Target host '{trimmed}' is blocked by remote host policy.");

        IPAddress[] addresses;
        if (IPAddress.TryParse(trimmed, out var literal))
        {
            addresses = new[] { literal };
        }
        else
        {
            token.ThrowIfCancellationRequested();
            try
            {
                addresses = dnsResolver is not null
                    ? await dnsResolver(trimmed).ConfigureAwait(false)
                    : await Dns.GetHostAddressesAsync(trimmed).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                return new TargetResolutionResult(false, null, "DNS_FAILED", $"DNS resolution failed for '{trimmed}': {ex.Message}");
            }
        }

        if (addresses is null || addresses.Length == 0)
            return new TargetResolutionResult(false, null, "DNS_FAILED", $"DNS resolution returned no addresses for '{trimmed}'.");

        IPAddress? selected = null;
        for (var i = 0; i < addresses.Length; i++)
        {
            var raw = addresses[i];
            if (!IsAddressAllowed(raw, policy, out var reason))
            {
                return new TargetResolutionResult(false, null, "SSRF_BLOCKED", reason);
            }
            selected ??= UnwrapIpv4Mapped(raw);
        }

        return new TargetResolutionResult(true, selected, null, null);
    }

    public static IPAddress UnwrapIpv4Mapped(IPAddress address)
    {
        if (address.AddressFamily == AddressFamily.InterNetworkV6 && address.IsIPv4MappedToIPv6)
            return address.MapToIPv4();
        return address;
    }

    public static bool IsAddressAllowed(IPAddress address, RemoteHostPolicyOptions policy, out string? denialReason)
    {
        denialReason = null;

        // C4: Reject IPv6 addresses carrying a non-zero ScopeId (zone ID) BEFORE any address comparisons!
        if (address.AddressFamily == AddressFamily.InterNetworkV6 && address.ScopeId != 0)
        {
            denialReason = "IPv6 addresses with zone/scope IDs are forbidden by SSRF policy.";
            return false;
        }

        var ip = UnwrapIpv4Mapped(address);

        if (IsHostnameBlocked(ip.ToString(), policy.BlockedTargetHosts))
        {
            denialReason = $"Target IP '{ip}' is blocked by remote host policy.";
            return false;
        }

        if (ip.AddressFamily == AddressFamily.InterNetwork)
        {
            return IsIpv4Allowed(ip.GetAddressBytes(), ip.ToString(), policy, out denialReason);
        }

        if (ip.AddressFamily == AddressFamily.InterNetworkV6)
        {
            var bytes = ip.GetAddressBytes();

            // C4: Compare raw 16-byte spans (immune to ScopeId quirks).
            if (BytesEqual(bytes, AwsIpv6MetadataBytes))
            {
                denialReason = "Target IP 'fd00:ec2::254' is AWS IPv6 metadata (blocked by SSRF policy).";
                return false;
            }

            // Unspecified IPv6 :: (all 16 bytes zero)
            var isUnspecified = true;
            for (var i = 0; i < 16; i++)
            {
                if (bytes[i] != 0) { isUnspecified = false; break; }
            }
            if (isUnspecified)
            {
                denialReason = "Target IP '::' is unspecified IPv6 (blocked by SSRF policy).";
                return false;
            }

            // Link-local fe80::/10 and multicast ff00::/8
            if (bytes[0] == 0xFE && (bytes[1] & 0xC0) == 0x80)
            {
                denialReason = $"Target IP '{ip}' is in IPv6 link-local range fe80::/10 (blocked by SSRF policy).";
                return false;
            }
            if (bytes[0] == 0xFF)
            {
                denialReason = $"Target IP '{ip}' is multicast IPv6 (blocked by SSRF policy).";
                return false;
            }

            // C4: Unwrap & validate embedded IPv4 in NAT64 (64:ff9b::/96 & 64:ff9b:1::/48),
            // SIIT (::ffff:0:0:0/96), and deprecated IPv4-compatible (::/96, excluding ::1).
            if (TryExtractEmbeddedIpv4(bytes, out var embeddedIpv4))
            {
                var embeddedIp = new IPAddress(embeddedIpv4);
                if (!IsIpv4Allowed(embeddedIpv4, embeddedIp.ToString(), policy, out var embeddedReason))
                {
                    denialReason = $"IPv6 address '{ip}' embeds blocked IPv4 address: {embeddedReason}";
                    return false;
                }
            }
            // Local-use NAT64 prefix 64:ff9b:1::/48 is private translation space.
            if (bytes[0] == 0x00 && bytes[1] == 0x64 && bytes[2] == 0xFF && bytes[3] == 0x9B && bytes[4] == 0x00 && bytes[5] == 0x01)
            {
                if (!policy.AllowPrivateTargets)
                {
                    denialReason = $"Target IP '{ip}' is in local-use NAT64 range 64:ff9b:1::/48 (blocked by SSRF policy).";
                    return false;
                }
            }

            if (!policy.AllowPrivateTargets)
            {
                // IPv6 loopback ::1 (raw byte comparison)
                var isLoopback = true;
                for (var i = 0; i < 15; i++)
                {
                    if (bytes[i] != 0) { isLoopback = false; break; }
                }
                if (isLoopback && bytes[15] == 1)
                {
                    denialReason = "Target IP '::1' is IPv6 loopback (blocked unless allowPrivateTargetHosts=true).";
                    return false;
                }

                // Unique Local Addresses fc00::/7
                if ((bytes[0] & 0xFE) == 0xFC)
                {
                    denialReason = $"Target IP '{ip}' is IPv6 ULA fc00::/7 (blocked unless allowPrivateTargetHosts=true).";
                    return false;
                }
            }

            return true;
        }

        denialReason = $"Unsupported address family '{ip.AddressFamily}'.";
        return false;
    }

    private static bool IsIpv4Allowed(byte[] bytes, string label, RemoteHostPolicyOptions policy, out string? denialReason)
    {
        denialReason = null;
        var b0 = bytes[0];
        var b1 = bytes[1];

        // Unconditionally block link-local / cloud metadata (169.254.0.0/16), unspecified (0.0.0.0/8),
        // multicast (224.0.0.0/4), and broadcast (255.255.255.255).
        if (b0 == 169 && b1 == 254)
        {
            denialReason = $"Target IP '{label}' is in link-local/metadata range 169.254.0.0/16 (blocked by SSRF policy).";
            return false;
        }
        if (b0 == 0 || b0 >= 224)
        {
            denialReason = $"Target IP '{label}' is in a reserved/unspecified/multicast range (blocked by SSRF policy).";
            return false;
        }

        if (!policy.AllowPrivateTargets)
        {
            if (b0 == 127)
            {
                denialReason = $"Target IP '{label}' is loopback (blocked unless allowPrivateTargetHosts=true).";
                return false;
            }
            if (b0 == 10
                || (b0 == 172 && b1 >= 16 && b1 <= 31)
                || (b0 == 192 && b1 == 168)
                || (b0 == 100 && b1 >= 64 && b1 <= 127))
            {
                denialReason = $"Target IP '{label}' is private/internal (blocked unless allowPrivateTargetHosts=true).";
                return false;
            }
        }

        return true;
    }

    private static bool TryExtractEmbeddedIpv4(byte[] ipv6Bytes, out byte[] ipv4Bytes)
    {
        ipv4Bytes = Array.Empty<byte>();
        if (ipv6Bytes.Length != 16) return false;

        // Well-known NAT64 prefix 64:ff9b::/96 (00 64 ff 9b 00 00 00 00 00 00 00 00)
        var isNat64WellKnown = ipv6Bytes[0] == 0x00 && ipv6Bytes[1] == 0x64
            && ipv6Bytes[2] == 0xFF && ipv6Bytes[3] == 0x9B
            && AllZero(ipv6Bytes, 4, 8);

        // SIIT IPv4-translated ::ffff:0:0:0/96 (00..00 ff ff 00 00)
        var isSiit = AllZero(ipv6Bytes, 0, 8)
            && ipv6Bytes[8] == 0xFF && ipv6Bytes[9] == 0xFF
            && ipv6Bytes[10] == 0x00 && ipv6Bytes[11] == 0x00;

        // IPv4-mapped ::ffff:0:0/96 (handled by UnwrapIpv4Mapped, kept here as defense-in-depth)
        var isMapped = AllZero(ipv6Bytes, 0, 10)
            && ipv6Bytes[10] == 0xFF && ipv6Bytes[11] == 0xFF;

        // Deprecated IPv4-compatible ::/96 (first 12 bytes zero, last 4 bytes neither 0.0.0.0 nor 0.0.0.1)
        var isCompat = AllZero(ipv6Bytes, 0, 12)
            && !(ipv6Bytes[12] == 0 && ipv6Bytes[13] == 0 && ipv6Bytes[14] == 0 && (ipv6Bytes[15] == 0 || ipv6Bytes[15] == 1));

        if (!isNat64WellKnown && !isSiit && !isMapped && !isCompat)
            return false;

        ipv4Bytes = new[] { ipv6Bytes[12], ipv6Bytes[13], ipv6Bytes[14], ipv6Bytes[15] };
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

    private static bool BytesEqual(byte[] a, byte[] b)
    {
        if (a.Length != b.Length) return false;
        for (var i = 0; i < a.Length; i++)
        {
            if (a[i] != b[i]) return false;
        }
        return true;
    }

    private static bool IsHostnameBlocked(string host, IReadOnlyList<string> blockedHosts)
    {
        if (blockedHosts.Count == 0) return false;
        var lower = host.ToLowerInvariant();
        for (var i = 0; i < blockedHosts.Count; i++)
        {
            var entry = blockedHosts[i];
            if (string.Equals(lower, entry, StringComparison.OrdinalIgnoreCase)
                || lower.EndsWith("." + entry, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    /// <summary>
    /// Extracts the network hostname from a SQL Server / OLE DB / ADO.NET Data Source value
    /// (stripping tcp:/np:/lpc: prefixes, ,port suffixes, and \instance suffixes).
    /// Returns false with isNamedPipeOrLocal=true for local/shared-memory/named-pipe endpoints.
    /// </summary>
    public static bool TryExtractSqlOrNetworkHost(string rawDataSource, out string host, out bool isLocalTransport)
    {
        host = string.Empty;
        isLocalTransport = false;
        var value = (rawDataSource ?? string.Empty).Trim().Trim('"', '\'');
        if (value.Length == 0) return false;

        if (value.StartsWith("lpc:", StringComparison.OrdinalIgnoreCase)
            || value.StartsWith("np:", StringComparison.OrdinalIgnoreCase)
            || value.StartsWith(@"\\", StringComparison.Ordinal))
        {
            isLocalTransport = true;
            if (value.StartsWith("np:", StringComparison.OrdinalIgnoreCase))
                value = value.Substring(3);
            if (value.StartsWith(@"\\", StringComparison.Ordinal))
            {
                var rest = value.Substring(2);
                var slash = rest.IndexOf('\\');
                host = slash > 0 ? rest.Substring(0, slash) : rest;
                return host.Length > 0;
            }
            if (value.StartsWith("lpc:", StringComparison.OrdinalIgnoreCase))
            {
                host = value.Substring(4);
                return host.Length > 0;
            }
            return false;
        }

        if (value.StartsWith("tcp:", StringComparison.OrdinalIgnoreCase))
            value = value.Substring(4);

        // Strip trailing ,port (SQL Server syntax)
        var comma = value.IndexOf(',');
        if (comma > 0) value = value.Substring(0, comma);

        // Strip trailing \instance (SQL Server named instance syntax)
        var backslash = value.IndexOf('\\');
        if (backslash > 0) value = value.Substring(0, backslash);

        value = value.Trim();
        if (value == "." || value == "(local)" || value.StartsWith("(localdb)", StringComparison.OrdinalIgnoreCase))
        {
            isLocalTransport = true;
            host = "127.0.0.1";
            return true;
        }

        // Strip optional :port for non-IPv6 host:port
        if (value.StartsWith("[", StringComparison.Ordinal))
        {
            var close = value.IndexOf(']');
            if (close > 1) value = value.Substring(1, close - 1);
        }
        else
        {
            var firstColon = value.IndexOf(':');
            var lastColon = value.LastIndexOf(':');
            if (firstColon > 0 && firstColon == lastColon)
                value = value.Substring(0, firstColon);
        }

        host = value.Trim();
        return host.Length > 0;
    }

    public const int MaxArchiveEntries = 512;
    public const long MaxSingleArchiveEntryBytes = 64L * 1024 * 1024;
    public const long MaxCumulativeArchiveBytes = 128L * 1024 * 1024;

    public static bool IsFileBackedOleDbProvider(string creationName, string connectionString)
    {
        var upperCn = (creationName ?? string.Empty).Trim().ToUpperInvariant();
        if (upperCn == "EXCEL" || upperCn.StartsWith("EXCEL:", StringComparison.Ordinal))
            return true;

        var providers = ExtractAllConnectionStringValues(connectionString, "Provider");
        for (var i = 0; i < providers.Count; i++)
        {
            var provider = providers[i];
            if (provider.IndexOf("ACE.OLEDB", StringComparison.OrdinalIgnoreCase) >= 0
                || provider.IndexOf("Jet.OLEDB", StringComparison.OrdinalIgnoreCase) >= 0
                || provider.IndexOf("VFPOLEDB", StringComparison.OrdinalIgnoreCase) >= 0
                || provider.IndexOf("SQLite", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                return true;
            }
        }

        if (ExtractAllConnectionStringValues(connectionString, "DBQ", "File Name", "FileName", "AttachDbFilename").Count > 0)
            return true;

        return false;
    }

    public static bool IsUncPath(string path)
    {
        if (string.IsNullOrEmpty(path) || path.Length < 2) return false;
        if (HasForbiddenDevicePathOrAds(path)) return false;
        return path.StartsWith(@"\\", StringComparison.Ordinal) || path.StartsWith("//", StringComparison.Ordinal);
    }

    /// <summary>
    /// H2: Validates a filesystem path under remote-host policy with a PRE-GetFileAttributesW UNC guard
    /// (preventing outbound SMB TCP/445 &amp; NTLMv2 relay before any Win32 API touches the path) AND a
    /// POST-canonicalization UNC guard (catching local symlinks/junctions targeting a UNC share).
    /// </summary>
    public static bool TryValidatePolicyFilePath(
        string candidatePath,
        RemoteHostPolicyOptions policy,
        out string resolvedPath,
        out string? errorCode,
        out string? errorMessage)
    {
        resolvedPath = string.Empty;
        errorCode = null;
        errorMessage = null;

        var trimmed = (candidatePath ?? string.Empty).Trim();
        if (trimmed.Length == 0)
        {
            errorCode = "INVALID_CONNECTION";
            errorMessage = "Path is empty.";
            return false;
        }

        if (HasForbiddenDevicePathOrAds(trimmed))
        {
            errorCode = "POLICY_PATH_DENIED";
            errorMessage = "NT device paths, alternate data streams, or control characters are forbidden.";
            return false;
        }

        // H2: Check UNC BEFORE calling CanonicalizeRealPath / GetFileAttributesW!
        if (IsUncPath(trimmed))
        {
            if (!policy.AllowPrivateTargets)
            {
                errorCode = "SSRF_BLOCKED";
                errorMessage = "UNC network paths are blocked unless allowPrivateTargetHosts=true.";
                return false;
            }
            // Even when AllowPrivateTargets=true, if AllowedRoots has no UNC roots, deny BEFORE GetFileAttributesW!
            if (policy.AllowedRoots.Count > 0)
            {
                var hasUncRoot = false;
                for (var i = 0; i < policy.AllowedRoots.Count; i++)
                {
                    if (policy.AllowedRoots[i].StartsWith(@"\\", StringComparison.Ordinal))
                    {
                        hasUncRoot = true;
                        break;
                    }
                }
                if (!hasUncRoot)
                {
                    errorCode = "POLICY_PATH_DENIED";
                    errorMessage = "UNC path is outside configured allowedRoots.";
                    return false;
                }
            }
        }

        if (!TryValidateContainedPath(trimmed, policy.AllowedRoots, out resolvedPath, out var reason))
        {
            errorCode = "POLICY_PATH_DENIED";
            errorMessage = reason ?? "Target path is outside configured allowedRoots.";
            return false;
        }

        // H2: Also check POST-canonicalization path in case a local symlink/junction resolved to a UNC share!
        if (IsUncPath(resolvedPath) && !policy.AllowPrivateTargets)
        {
            errorCode = "SSRF_BLOCKED";
            errorMessage = "Resolved UNC network path is blocked unless allowPrivateTargetHosts=true.";
            return false;
        }

        return true;
    }

    public static bool TryValidateContainedPath(
        string candidatePath,
        IReadOnlyList<string> canonicalAllowedRoots,
        out string resolvedPath,
        out string? denialReason)
    {
        resolvedPath = string.Empty;
        denialReason = null;

        var trimmed = (candidatePath ?? string.Empty).Trim();
        if (trimmed.Length == 0)
        {
            denialReason = "Path is empty.";
            return false;
        }

        if (HasForbiddenDevicePathOrAds(trimmed))
        {
            denialReason = "NT device paths, alternate data streams, or control characters are forbidden.";
            return false;
        }

        try
        {
            resolvedPath = CanonicalizeRealPath(trimmed);
        }
        catch (Exception ex)
        {
            denialReason = $"Path could not be safely canonicalized: {ex.Message}";
            return false;
        }

        if (canonicalAllowedRoots.Count == 0)
            return true;

        for (var i = 0; i < canonicalAllowedRoots.Count; i++)
        {
            if (IsWithinRoot(resolvedPath, canonicalAllowedRoots[i]))
                return true;
        }

        denialReason = "Target path is outside configured allowedRoots.";
        return false;
    }

    public static void ValidatePackageXmlForPolicy(string packageXml, RemoteHostPolicyOptions policy)
    {
        if (!policy.RemoteHostPolicyActive) return;
        if (policy.AllowedRoots.Count == 0 && policy.AllowExecuteProcess) return;
        if (string.IsNullOrWhiteSpace(packageXml)) return;

        var settings = new XmlReaderSettings
        {
            DtdProcessing = DtdProcessing.Prohibit,
            XmlResolver = null,
            IgnoreComments = true,
            IgnoreWhitespace = true
        };

        using var sr = new StringReader(packageXml);
        using var reader = XmlReader.Create(sr, settings);
        var doc = new XmlDocument { XmlResolver = null };
        doc.Load(reader);

        if (!policy.AllowExecuteProcess)
        {
            var nodes = doc.SelectNodes("//*[@*[local-name()='CreationName' or local-name()='ExecutableType']]");
            if (nodes is not null)
            {
                foreach (XmlNode node in nodes)
                {
                    var creationName = GetAttributeLocal(node, "CreationName");
                    var execType = GetAttributeLocal(node, "ExecutableType");
                    if (IsExecuteProcessTypeName(creationName) || IsExecuteProcessTypeName(execType))
                    {
                        throw new RequestException(
                            "POLICY_TASK_DENIED",
                            "Execute Process Task is disabled by remote host policy (allowExecuteProcess=false).");
                    }
                }
            }
        }

        if (policy.AllowedRoots.Count > 0)
        {
            var cmNodes = doc.SelectNodes("//*[local-name()='ConnectionManager']");
            if (cmNodes is not null)
            {
                foreach (XmlNode cm in cmNodes)
                {
                    var creationName = (GetAttributeLocal(cm, "CreationName") ?? string.Empty).Trim().ToUpperInvariant();
                    var objectDataCm = cm.SelectSingleNode(".//*[local-name()='ObjectData']/*[local-name()='ConnectionManager']");
                    var rawConnStr = GetAttributeLocal(objectDataCm, "ConnectionString")
                        ?? GetAttributeLocal(cm, "ConnectionString");

                    if (!string.IsNullOrWhiteSpace(rawConnStr))
                    {
                        ValidateConnectionManagerForPolicy(creationName, rawConnStr!, policy);
                    }

                    // H3 + P0-06: Inspect PropertyExpression values targeting ConnectionString on file-like managers.
                    // Fail closed on un-evaluable/dynamic expressions when AllowedRoots is active.
                    var isFileLike = IsFileLikeConnectionManager(creationName, rawConnStr);
                    var propExprs = cm.SelectNodes(".//*[local-name()='PropertyExpression']");
                    if (propExprs is not null)
                    {
                        foreach (XmlNode expr in propExprs)
                        {
                            var propName = GetAttributeLocal(expr, "Name");
                            if (!string.Equals(propName, "ConnectionString", StringComparison.OrdinalIgnoreCase)) continue;
                            var exprText = expr.InnerText;
                            if (string.IsNullOrWhiteSpace(exprText)) continue;
                            var literal = TryExtractSimpleStringLiteral(exprText);
                            if (!string.IsNullOrWhiteSpace(literal))
                            {
                                ValidateConnectionManagerForPolicy(creationName, literal!, policy);
                            }
                            else if (isFileLike)
                            {
                                throw new RequestException(
                                    "POLICY_PATH_DENIED",
                                    "Dynamic or un-evaluable ConnectionString expressions on file-backed connection managers are blocked when remote host allowedRoots policy is active.");
                            }
                        }
                    }
                }
            }

            // H3 + P0-06: Inspect FileSystemData literal source/destination paths AND FileSystemTask PropertyExpressions.
            var fsNodes = doc.SelectNodes("//*[local-name()='FileSystemData']");
            if (fsNodes is not null)
            {
                foreach (XmlNode fs in fsNodes)
                {
                    foreach (var attrName in new[] { "TaskSourcePath", "TaskDestinationPath" })
                    {
                        var val = GetAttributeLocal(fs, attrName);
                        if (string.IsNullOrWhiteSpace(val)) continue;
                        // Skip GUIDs / ConnectionManager names / Variable references; enforce literal filesystem paths.
                        if (LooksLikeFileSystemPath(val!))
                        {
                            if (!TryValidatePolicyFilePath(val!, policy, out _, out var errCode, out var reason))
                            {
                                throw new RequestException(
                                    errCode ?? "POLICY_PATH_DENIED",
                                    $"File System Task path denied by remote host allowedRoots policy: {reason}");
                            }
                        }
                    }
                }
            }

            // P0-06: Inspect PropertyExpression elements on FileSystemTask executables for dynamic/external path expressions.
            var execNodes = doc.SelectNodes("//*[local-name()='Executable']");
            if (execNodes is not null)
            {
                foreach (XmlNode exec in execNodes)
                {
                    var creationName = GetAttributeLocal(exec, "CreationName");
                    var execType = GetAttributeLocal(exec, "ExecutableType");
                    var hasFsData = exec.SelectSingleNode("./*[local-name()='ObjectData']/*[local-name()='FileSystemData']") is not null;
                    if (!hasFsData && !IsFileSystemTaskTypeName(creationName) && !IsFileSystemTaskTypeName(execType))
                        continue;

                    var propExprs = exec.SelectNodes("./*[local-name()='PropertyExpression']");
                    if (propExprs is null) continue;
                    foreach (XmlNode expr in propExprs)
                    {
                        var propName = GetAttributeLocal(expr, "Name");
                        if (!IsFileSystemPathPropertyName(propName)) continue;
                        var exprText = expr.InnerText;
                        if (string.IsNullOrWhiteSpace(exprText)) continue;
                        var literal = TryExtractSimpleStringLiteral(exprText);
                        if (!string.IsNullOrWhiteSpace(literal))
                        {
                            if (LooksLikeFileSystemPath(literal!)
                                && !TryValidatePolicyFilePath(literal!, policy, out _, out var errCode, out var reason))
                            {
                                throw new RequestException(
                                    errCode ?? "POLICY_PATH_DENIED",
                                    $"File System Task '{propName}' expression path denied by remote host allowedRoots policy: {reason}");
                            }
                        }
                        else
                        {
                            throw new RequestException(
                                "POLICY_PATH_DENIED",
                                $"Dynamic or un-evaluable File System Task '{propName}' expression is blocked when remote host allowedRoots policy is active.");
                        }
                    }
                }
            }
        }
    }

    /// <summary>
    /// H3 + M2: Validates ALL .dtsx and .conmgr entries inside an .ispac archive with bounded per-entry (64 MiB)
    /// and cumulative (128 MiB) decompression limits to prevent zip-bomb OOM on sibling packages.
    /// </summary>
    public static void ValidateProjectArchiveForPolicy(
        byte[] archiveBytes,
        int archiveLength,
        RemoteHostPolicyOptions policy,
        long maxEntryBytes = MaxSingleArchiveEntryBytes,
        long maxCumulativeBytes = MaxCumulativeArchiveBytes)
    {
        if (!policy.RemoteHostPolicyActive) return;
        if (policy.AllowedRoots.Count == 0 && policy.AllowExecuteProcess) return;
        using var ms = new MemoryStream(archiveBytes, 0, archiveLength, writable: false);
        using var zip = new ZipArchive(ms, ZipArchiveMode.Read, leaveOpen: true);

        if (zip.Entries.Count > MaxArchiveEntries)
            throw new RequestException("TOO_LARGE", $"Staged .ispac archive exceeds maximum of {MaxArchiveEntries} entries.");

        long cumulativeBytes = 0;
        foreach (var entry in zip.Entries)
        {
            var isDtsx = entry.FullName.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase);
            var isConmgr = entry.FullName.EndsWith(".conmgr", StringComparison.OrdinalIgnoreCase);
            if (!isDtsx && !isConmgr) continue;

            if (entry.Length > maxEntryBytes)
                throw new RequestException("TOO_LARGE", $"Archive entry '{entry.Name}' exceeds the {maxEntryBytes / (1024 * 1024)} MiB in-memory limit.");

            var remaining = maxCumulativeBytes - cumulativeBytes;
            if (remaining <= 0 || entry.Length > remaining)
                throw new RequestException("TOO_LARGE", $"Staged .ispac archive exceeds cumulative uncompressed limit ({maxCumulativeBytes / (1024 * 1024)} MiB).");

            var entryCap = Math.Min(maxEntryBytes, remaining);
            var xml = ReadBoundedEntryUtf8(entry, entryCap, out var bytesRead);
            cumulativeBytes += bytesRead;
            ValidatePackageXmlForPolicy(xml, policy);
        }
    }

    private static string ReadBoundedEntryUtf8(ZipArchiveEntry entry, long maxBytes, out long bytesRead)
    {
        using var stream = entry.Open();
        using var ms = new MemoryStream();
        var buf = new byte[16 * 1024];
        bytesRead = 0;
        while (true)
        {
            var n = stream.Read(buf, 0, buf.Length);
            if (n == 0) break;
            bytesRead += n;
            if (bytesRead > maxBytes)
            {
                throw new RequestException("TOO_LARGE", $"Archive entry '{entry.Name}' decompressed past the bounded policy limit ({maxBytes} bytes).");
            }
            ms.Write(buf, 0, n);
        }
        var text = Encoding.UTF8.GetString(ms.GetBuffer(), 0, (int)ms.Length);
        return text.Length > 0 && text[0] == '\uFEFF' ? text.Substring(1) : text;
    }

    /// <summary>
    /// H3: Post-decrypt / post-load ManagedDTS runtime package inspection — inspects decrypted ConnectionManagers
    /// and Executables BEFORE Execute(), Validate(), or ReinitializeMetaData() so EncryptAllWithPassword /
    /// EncryptSensitiveWithPassword packages cannot bypass AllowedRoots or AllowExecuteProcess!
    /// </summary>
    public static void ValidateLoadedManagedDtsPackage(object? loadedPackage, RemoteHostPolicyOptions policy)
    {
        if (loadedPackage is null || !policy.RemoteHostPolicyActive) return;
        if (policy.AllowedRoots.Count == 0 && policy.AllowExecuteProcess) return;

        if (policy.AllowedRoots.Count > 0)
        {
            var connections = TryGetProperty(loadedPackage, "Connections") as IEnumerable;
            if (connections is not null)
            {
                foreach (var cm in connections)
                {
                    if (cm is null) continue;
                    var creationName = TryGetProperty(cm, "CreationName")?.ToString() ?? string.Empty;
                    var connStr = TryGetProperty(cm, "ConnectionString")?.ToString();
                    if (!string.IsNullOrWhiteSpace(connStr))
                        ValidateConnectionManagerForPolicy(creationName, connStr!, policy);

                    var connExpr = TryGetDtsExpression(cm, "ConnectionString");
                    if (!string.IsNullOrWhiteSpace(connExpr))
                    {
                        var literal = TryExtractSimpleStringLiteral(connExpr);
                        if (!string.IsNullOrWhiteSpace(literal))
                        {
                            ValidateConnectionManagerForPolicy(creationName, literal!, policy);
                        }
                        else if (IsFileLikeConnectionManager(creationName, connStr))
                        {
                            throw new RequestException(
                                "POLICY_PATH_DENIED",
                                "Dynamic or un-evaluable ConnectionString expressions on file-backed connection managers are blocked when remote host allowedRoots policy is active.");
                        }
                    }
                }
            }
        }

        if (!policy.AllowExecuteProcess || policy.AllowedRoots.Count > 0)
        {
            CheckExecutablesRecursive(loadedPackage, policy, depth: 0);
        }
    }

    private static void CheckExecutablesRecursive(object container, RemoteHostPolicyOptions policy, int depth)
    {
        if (depth > 32)
        {
            throw new RequestException(
                "POLICY_TASK_DENIED",
                "Package container/event-handler nesting depth exceeded the remote host security policy limit (32).");
        }

        var executables = TryGetProperty(container, "Executables") as IEnumerable;
        if (executables is not null)
        {
            foreach (var exec in executables)
            {
                if (exec is null) continue;
                var creationName = TryGetProperty(exec, "CreationName")?.ToString();
                var innerObj = TryGetProperty(exec, "InnerObject");
                var innerTypeName = innerObj?.GetType().FullName;
                var execTypeName = exec.GetType().FullName;

                if (!policy.AllowExecuteProcess
                    && (IsExecuteProcessTypeName(creationName)
                        || IsExecuteProcessTypeName(innerTypeName)
                        || IsExecuteProcessTypeName(execTypeName)))
                {
                    throw new RequestException(
                        "POLICY_TASK_DENIED",
                        "Execute Process Task is disabled by remote host policy (allowExecuteProcess=false).");
                }

                if (policy.AllowedRoots.Count > 0
                    && (IsFileSystemTaskTypeName(creationName)
                        || IsFileSystemTaskTypeName(innerTypeName)
                        || IsFileSystemTaskTypeName(execTypeName)))
                {
                    ValidateManagedFileSystemTaskForPolicy(exec, innerObj, policy);
                }

                CheckExecutablesRecursive(exec, policy, depth + 1);
            }
        }

        // P0-06: Also recurse into EventHandlers (OnError, OnPreExecute, OnPostExecute, etc.) so tasks
        // placed inside package/container event handlers cannot bypass ExecuteProcess or AllowedRoots policy.
        var eventHandlers = TryGetProperty(container, "EventHandlers") as IEnumerable;
        if (eventHandlers is not null)
        {
            foreach (var eh in eventHandlers)
            {
                if (eh is null) continue;
                CheckExecutablesRecursive(eh, policy, depth + 1);
            }
        }
    }

    private static void ValidateManagedFileSystemTaskForPolicy(object exec, object? innerObj, RemoteHostPolicyOptions policy)
    {
        var targets = innerObj is not null ? new[] { innerObj, exec } : new[] { exec };
        var pathProps = new[] { "Source", "Destination", "TaskSourcePath", "TaskDestinationPath" };

        for (var t = 0; t < targets.Length; t++)
        {
            var target = targets[t];
            for (var i = 0; i < pathProps.Length; i++)
            {
                var propName = pathProps[i];
                var val = TryGetProperty(target, propName)?.ToString();
                if (!string.IsNullOrWhiteSpace(val) && LooksLikeFileSystemPath(val!))
                {
                    if (!TryValidatePolicyFilePath(val!, policy, out _, out var errCode, out var reason))
                    {
                        throw new RequestException(
                            errCode ?? "POLICY_PATH_DENIED",
                            $"Decrypted File System Task '{propName}' path denied by remote host allowedRoots policy: {reason}");
                    }
                }
            }
        }

        for (var i = 0; i < pathProps.Length; i++)
        {
            var propName = pathProps[i];
            var expr = TryGetDtsExpression(exec, propName);
            if (string.IsNullOrWhiteSpace(expr)) continue;
            var literal = TryExtractSimpleStringLiteral(expr);
            if (!string.IsNullOrWhiteSpace(literal))
            {
                if (LooksLikeFileSystemPath(literal!)
                    && !TryValidatePolicyFilePath(literal!, policy, out _, out var errCode, out var reason))
                {
                    throw new RequestException(
                        errCode ?? "POLICY_PATH_DENIED",
                        $"Decrypted File System Task '{propName}' expression path denied by remote host allowedRoots policy: {reason}");
                }
            }
            else
            {
                throw new RequestException(
                    "POLICY_PATH_DENIED",
                    $"Dynamic or un-evaluable File System Task '{propName}' expression is blocked when remote host allowedRoots policy is active.");
            }
        }
    }

    private static bool IsFileLikeConnectionManager(string creationName, string? rawConnStr)
    {
        var upper = (creationName ?? string.Empty).Trim().ToUpperInvariant();
        if (upper == "FILE" || upper == "FLATFILE" || upper == "MULTIFILE" || upper == "EXCEL"
            || upper.StartsWith("FILE:", StringComparison.Ordinal)
            || upper.StartsWith("FLATFILE:", StringComparison.Ordinal)
            || upper.StartsWith("MULTIFILE:", StringComparison.Ordinal)
            || upper.StartsWith("EXCEL:", StringComparison.Ordinal))
        {
            return true;
        }
        return !string.IsNullOrWhiteSpace(rawConnStr) && IsFileBackedOleDbProvider(upper, rawConnStr!);
    }

    private static bool IsFileSystemTaskTypeName(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return false;
        return value!.IndexOf("FileSystemTask", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    private static bool IsFileSystemPathPropertyName(string? propName)
    {
        if (string.IsNullOrWhiteSpace(propName)) return false;
        return string.Equals(propName, "Source", StringComparison.OrdinalIgnoreCase)
            || string.Equals(propName, "Destination", StringComparison.OrdinalIgnoreCase)
            || string.Equals(propName, "TaskSourcePath", StringComparison.OrdinalIgnoreCase)
            || string.Equals(propName, "TaskDestinationPath", StringComparison.OrdinalIgnoreCase);
    }

    private static string? TryGetDtsExpression(object target, string propertyName)
    {
        try
        {
            var method = target.GetType().GetMethod("GetExpression", BindingFlags.Public | BindingFlags.Instance, null, new[] { typeof(string) }, null);
            return method?.Invoke(target, new object[] { propertyName }) as string;
        }
        catch
        {
            return null;
        }
    }

    private static void ValidateConnectionManagerForPolicy(string creationName, string rawConnStr, RemoteHostPolicyOptions policy)
    {
        if (policy.AllowedRoots.Count == 0 && policy.AllowPrivateTargets) return;

        var upper = (creationName ?? string.Empty).Trim().ToUpperInvariant();
        if (upper == "MULTIFILE" || upper.StartsWith("MULTIFILE:", StringComparison.Ordinal))
        {
            foreach (var part in rawConnStr.Split(new[] { '|' }, StringSplitOptions.RemoveEmptyEntries))
            {
                var seg = part.Trim();
                if (seg.Length == 0) continue;
                if (!TryValidatePolicyFilePath(seg, policy, out _, out var errCode, out var reason))
                    throw new RequestException(errCode ?? "POLICY_PATH_DENIED", $"MULTIFILE connection path denied by remote host policy: {reason}");
            }
            return;
        }

        if (upper == "FILE" || upper == "FLATFILE"
            || upper.StartsWith("FILE:", StringComparison.Ordinal)
            || upper.StartsWith("FLATFILE:", StringComparison.Ordinal))
        {
            if (!TryValidatePolicyFilePath(rawConnStr, policy, out _, out var errCode, out var reason))
                throw new RequestException(errCode ?? "POLICY_PATH_DENIED", $"Package connection path denied by remote host policy: {reason}");
            return;
        }

        if (IsFileBackedOleDbProvider(upper, rawConnStr))
        {
            // H1: Validate EVERY occurrence of Data Source / DBQ / File Name / FileName / AttachDbFilename!
            var filePaths = ExtractAllConnectionStringValues(rawConnStr, "Data Source", "DBQ", "File Name", "FileName", "AttachDbFilename");
            for (var i = 0; i < filePaths.Count; i++)
            {
                if (!TryValidatePolicyFilePath(filePaths[i], policy, out _, out var errCode, out var reason))
                    throw new RequestException(errCode ?? "POLICY_PATH_DENIED", $"File-backed OLE DB/Excel connection path denied by remote host policy: {reason}");
            }
        }
    }

    private static bool IsExecuteProcessTypeName(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return false;
        return value!.IndexOf("ExecuteProcess", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    private static bool LooksLikeFileSystemPath(string value)
    {
        var trimmed = value.Trim();
        if (trimmed.Length < 3) return false;
        if (trimmed.StartsWith(@"\\", StringComparison.Ordinal) || trimmed.StartsWith("//", StringComparison.Ordinal))
            return true;
        if (char.IsLetter(trimmed[0]) && trimmed[1] == ':' && (trimmed[2] == '\\' || trimmed[2] == '/'))
            return true;
        return false;
    }

    private static string? TryExtractSimpleStringLiteral(string? expr)
    {
        if (string.IsNullOrWhiteSpace(expr)) return null;
        var t = expr!.Trim();
        if (t.Length >= 2 && t[0] == '"' && t[t.Length - 1] == '"')
        {
            var inner = t.Substring(1, t.Length - 2);
            if (inner.IndexOf('"') < 0)
                return inner.Replace(@"\\", @"\");
        }
        return null;
    }

    private static object? TryGetProperty(object target, string name)
    {
        try
        {
            return target.GetType().GetProperty(name, BindingFlags.Public | BindingFlags.Instance)?.GetValue(target);
        }
        catch
        {
            return null;
        }
    }

    public static bool HasForbiddenDevicePathOrAds(string path)
    {
        for (var i = 0; i < path.Length; i++)
        {
            var ch = path[i];
            if (ch == '\0' || char.IsControl(ch)) return true;
            if (ch == ':' && !(i == 1 && char.IsLetter(path[0]))) return true;
        }
        return path.StartsWith(@"\\?\", StringComparison.Ordinal)
            || path.StartsWith(@"\\.\", StringComparison.Ordinal)
            || path.StartsWith(@"\??\", StringComparison.Ordinal)
            || path.StartsWith("/??/", StringComparison.Ordinal)
            || path.StartsWith("//?/", StringComparison.Ordinal)
            || path.StartsWith("//./", StringComparison.Ordinal)
            || path.StartsWith(@"\/", StringComparison.Ordinal)
            || path.StartsWith(@"/\", StringComparison.Ordinal);
    }

    /// <summary>
    /// H4: Segment-by-segment canonicalization using Win32 GetFileAttributesW (detects dangling symlinks
    /// and reparse points without following!) + GetFinalPathNameByHandleW, failing CLOSED if any existing
    /// or reparse-point segment cannot be resolved.
    /// </summary>
    public static string CanonicalizeRealPath(string path)
    {
        var full = Path.GetFullPath(path);
        var segments = new Stack<string>();
        var cursor = TrimTrailingSeparator(full);

        while (true)
        {
            var parent = Path.GetDirectoryName(cursor);
            if (string.IsNullOrEmpty(parent) || string.Equals(parent, cursor, StringComparison.OrdinalIgnoreCase))
                break;
            segments.Push(Path.GetFileName(cursor));
            cursor = TrimTrailingSeparator(parent);
        }

        var rebuilt = cursor;
        if (rebuilt.Length == 2 && rebuilt[1] == ':')
            rebuilt += Path.DirectorySeparatorChar;

        while (segments.Count > 0)
        {
            rebuilt = Path.Combine(rebuilt, segments.Pop());
            var attrs = GetFileAttributesW(rebuilt);
            if (attrs == InvalidFileAttributes)
            {
                var err = Marshal.GetLastWin32Error();
                if (err == ErrorFileNotFound || err == ErrorPathNotFound)
                {
                    // Truly non-existent path segment; append remaining suffix.
                    while (segments.Count > 0)
                        rebuilt = Path.Combine(rebuilt, segments.Pop());
                    break;
                }
                // Fail closed on access denied or broken reparse-point error!
                throw new UnauthorizedAccessException($"Cannot verify path segment '{rebuilt}' (Win32 error {err}).");
            }

            if ((attrs & FileAttributeReparsePoint) != 0)
            {
                var resolved = TryResolveFinalWin32Path(rebuilt);
                if (string.IsNullOrEmpty(resolved))
                {
                    // H4: Dangling symlink/junction or unresolvable reparse point MUST fail closed!
                    throw new UnauthorizedAccessException($"Unresolvable or dangling reparse point at '{rebuilt}'.");
                }
                rebuilt = Path.GetFullPath(resolved!);
            }
        }

        return TrimTrailingSeparator(Path.GetFullPath(rebuilt));
    }

    private static bool IsWithinRoot(string canonicalPath, string canonicalRoot)
    {
        if (string.Equals(canonicalPath, canonicalRoot, StringComparison.OrdinalIgnoreCase))
            return true;
        var prefix = canonicalRoot.EndsWith(Path.DirectorySeparatorChar.ToString(), StringComparison.Ordinal)
            ? canonicalRoot
            : canonicalRoot + Path.DirectorySeparatorChar;
        return canonicalPath.StartsWith(prefix, StringComparison.OrdinalIgnoreCase);
    }

    private static string TrimTrailingSeparator(string path)
    {
        var trimmed = path.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        if (trimmed.Length == 2 && trimmed[1] == ':')
            return trimmed + Path.DirectorySeparatorChar;
        return trimmed.Length == 0 ? path : trimmed;
    }

    private static string? GetAttributeLocal(XmlNode? node, string localName)
    {
        if (node?.Attributes is null) return null;
        foreach (XmlAttribute attr in node.Attributes)
        {
            if (string.Equals(attr.LocalName, localName, StringComparison.Ordinal))
                return attr.Value;
        }
        return null;
    }

    /// <summary>
    /// H1: Quote-aware extraction of ALL matching key values across duplicate keys and synonyms
    /// so last-wins provider parsers (OLE DB / SqlClient / ManagedDTS) can never bypass validation.
    /// </summary>
    internal static List<string> ExtractAllConnectionStringValues(string connStr, params string[] keyNames)
    {
        var results = new List<string>();
        if (string.IsNullOrEmpty(connStr) || keyNames.Length == 0) return results;

        var segments = SplitQuotedSegments(connStr);
        for (var i = 0; i < segments.Count; i++)
        {
            var trimmed = segments[i].Trim();
            var eq = trimmed.IndexOf('=');
            if (eq <= 0) continue;
            var key = trimmed.Substring(0, eq).Trim();
            for (var k = 0; k < keyNames.Length; k++)
            {
                if (string.Equals(key, keyNames[k], StringComparison.OrdinalIgnoreCase))
                {
                    var val = UnquoteValue(trimmed.Substring(eq + 1));
                    if (!string.IsNullOrWhiteSpace(val))
                        results.Add(val);
                    break;
                }
            }
        }
        return results;
    }

    private static List<string> SplitQuotedSegments(string input)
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

    private static string UnquoteValue(string value)
    {
        var trimmed = value.Trim();
        if (trimmed.Length >= 2 && ((trimmed[0] == '"' && trimmed[trimmed.Length - 1] == '"') || (trimmed[0] == '\'' && trimmed[trimmed.Length - 1] == '\'')))
        {
            var q = trimmed[0];
            return trimmed.Substring(1, trimmed.Length - 2).Replace(new string(q, 2), q.ToString());
        }
        return trimmed;
    }

    private static string? TryResolveFinalWin32Path(string existingPath)
    {
        if (string.IsNullOrEmpty(existingPath)) return null;
        using var handle = CreateFileW(
            existingPath,
            dwDesiredAccess: 0,
            dwShareMode: FileShareReadWriteDelete,
            lpSecurityAttributes: IntPtr.Zero,
            dwCreationDisposition: OpenExisting,
            dwFlagsAndAttributes: FileFlagBackupSemantics,
            hTemplateFile: IntPtr.Zero);
        if (handle.IsInvalid) return null;

        var sb = new StringBuilder(512);
        var len = GetFinalPathNameByHandleW(handle, sb, (uint)sb.Capacity, VolumeNameDos);
        if (len == 0) return null;
        if (len >= sb.Capacity)
        {
            sb.Capacity = (int)len + 2;
            len = GetFinalPathNameByHandleW(handle, sb, (uint)sb.Capacity, VolumeNameDos);
            if (len == 0) return null;
        }

        var result = sb.ToString();
        if (result.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase))
            return @"\\" + result.Substring(8);
        if (result.StartsWith(@"\\?\", StringComparison.Ordinal))
            return result.Substring(4);
        return result;
    }

    private const uint InvalidFileAttributes = 0xFFFFFFFF;
    private const uint FileAttributeReparsePoint = 0x00000400;
    private const int ErrorFileNotFound = 2;
    private const int ErrorPathNotFound = 3;
    private const uint FileShareReadWriteDelete = 0x00000007;
    private const uint OpenExisting = 3;
    private const uint FileFlagBackupSemantics = 0x02000000;
    private const uint VolumeNameDos = 0x0;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFileAttributesW(string lpFileName);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(
        string lpFileName,
        uint dwDesiredAccess,
        uint dwShareMode,
        IntPtr lpSecurityAttributes,
        uint dwCreationDisposition,
        uint dwFlagsAndAttributes,
        IntPtr hTemplateFile);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandleW(
        SafeFileHandle hFile,
        [Out] StringBuilder lpszFilePath,
        uint cchFilePath,
        uint dwFlags);
}
