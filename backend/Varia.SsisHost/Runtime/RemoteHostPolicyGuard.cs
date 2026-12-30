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
        blockedTargetHosts: Array.Empty<string>(),
        allowScriptTasks: true,
        allowUnrestrictedFilePaths: true);

    public RemoteHostPolicyOptions(
        bool remoteHostPolicyActive,
        IReadOnlyList<string> allowedRoots,
        bool allowPrivateTargets = false,
        bool allowExecuteProcess = true,
        IReadOnlyList<string>? blockedTargetHosts = null,
        bool allowScriptTasks = false,
        bool allowUnrestrictedFilePaths = false)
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
        AllowScriptTasks = allowScriptTasks;
        AllowUnrestrictedFilePaths = allowUnrestrictedFilePaths;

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
    public bool AllowScriptTasks { get; }
    public bool AllowUnrestrictedFilePaths { get; }
    public bool EnforceFilePaths => RemoteHostPolicyActive && (AllowedRoots.Count > 0 || !AllowUnrestrictedFilePaths);
    public IReadOnlyList<string> BlockedTargetHosts { get; }

    public static bool IsRemotePolicyEnvActive()
    {
        var activeRaw = Environment.GetEnvironmentVariable("VARIA_SSIS_REMOTE_HOST_POLICY");
        return string.Equals(activeRaw, "1", StringComparison.Ordinal)
            || string.Equals(activeRaw, "true", StringComparison.OrdinalIgnoreCase);
    }

    public static RemoteHostPolicyOptions FromEnvironment()
    {
        if (!IsRemotePolicyEnvActive()) return Disabled;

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

        var allowScriptRaw = Environment.GetEnvironmentVariable("VARIA_SSIS_ALLOW_SCRIPT_TASKS");
        var allowScriptTasks = string.Equals(allowScriptRaw, "1", StringComparison.Ordinal)
            || string.Equals(allowScriptRaw, "true", StringComparison.OrdinalIgnoreCase);

        var allowUnrestrictedRaw = Environment.GetEnvironmentVariable("VARIA_SSIS_ALLOW_UNRESTRICTED_FILE_PATHS");
        var allowUnrestrictedFilePaths = string.Equals(allowUnrestrictedRaw, "1", StringComparison.Ordinal)
            || string.Equals(allowUnrestrictedRaw, "true", StringComparison.OrdinalIgnoreCase);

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
            blockedTargetHosts: blocked,
            allowScriptTasks: allowScriptTasks,
            allowUnrestrictedFilePaths: allowUnrestrictedFilePaths);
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
                host = NormalizeLocalHostAlias(slash > 0 ? rest.Substring(0, slash) : rest);
                return host.Length > 0;
            }
            if (value.StartsWith("lpc:", StringComparison.OrdinalIgnoreCase))
            {
                host = NormalizeLocalHostAlias(value.Substring(4));
                return host.Length > 0;
            }
            return false;
        }

        if (value == @"\." || value == ".")
        {
            isLocalTransport = true;
            host = "127.0.0.1";
            return true;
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
        var normalizedLocal = NormalizeLocalHostAlias(value);
        if (normalizedLocal == "127.0.0.1" && !string.Equals(value, "127.0.0.1", StringComparison.Ordinal))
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

    private static string NormalizeLocalHostAlias(string candidate)
    {
        var t = (candidate ?? string.Empty).Trim();
        if (t == "." || t == @"\." || t == @"\\."
            || string.Equals(t, "(local)", StringComparison.OrdinalIgnoreCase)
            || t.StartsWith("(localdb)", StringComparison.OrdinalIgnoreCase))
        {
            return "127.0.0.1";
        }
        return t;
    }

    public const int MaxArchiveEntries = 512;
    public const long MaxSingleArchiveEntryBytes = 64L * 1024 * 1024;
    public const long MaxCumulativeArchiveBytes = 128L * 1024 * 1024;

    internal static bool IsFileOnlyOleDbProvider(string creationName, string connectionString)
    {
        var upperCn = (creationName ?? string.Empty).Trim().ToUpperInvariant();
        if (upperCn == "EXCEL" || upperCn.StartsWith("EXCEL:", StringComparison.Ordinal)
            || upperCn.IndexOf("SQLITE", StringComparison.Ordinal) >= 0)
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

        return false;
    }

    public static bool IsFileBackedOleDbProvider(string creationName, string connectionString)
    {
        if (IsFileOnlyOleDbProvider(creationName, connectionString))
            return true;

        if (ExtractAllConnectionStringValues(connectionString, "DBQ", "File Name", "FileName", "AttachDbFilename").Count > 0)
            return true;

        return false;
    }

    public static bool IsUncPath(string path)
    {
        if (string.IsNullOrEmpty(path) || path.Length < 2) return false;
        if (HasForbiddenDevicePathOrControlChars(path)) return false;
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

        // H2 + C-15: Check UNC and empty-AllowedRoots fail-closed BEFORE calling CanonicalizeRealPath / GetFileAttributesW!
        if (IsUncPath(trimmed))
        {
            if (!policy.AllowPrivateTargets)
            {
                errorCode = "SSRF_BLOCKED";
                errorMessage = "UNC network paths are blocked unless allowPrivateTargetHosts=true.";
                return false;
            }
            if (policy.AllowedRoots.Count == 0 && !policy.AllowUnrestrictedFilePaths)
            {
                errorCode = "POLICY_PATH_DENIED";
                errorMessage = "UNC paths are blocked because allowedRoots is empty and allowUnrestrictedFilePaths is false.";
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

        if (policy.AllowedRoots.Count == 0 && !policy.AllowUnrestrictedFilePaths)
        {
            errorCode = "POLICY_PATH_DENIED";
            errorMessage = "File paths are blocked because allowedRoots is empty and allowUnrestrictedFilePaths is false.";
            return false;
        }

        if (policy.EnforceFilePaths && !IsFullyQualifiedAbsolutePath(trimmed))
        {
            errorCode = "POLICY_PATH_DENIED";
            errorMessage = "Relative, root-relative, or drive-relative file paths are blocked when remote host file policy is active.";
            return false;
        }

        if (!TryValidateContainedPath(trimmed, policy.AllowedRoots, policy.AllowUnrestrictedFilePaths, out resolvedPath, out var reason))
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
        out string? denialReason) =>
        TryValidateContainedPath(candidatePath, canonicalAllowedRoots, allowUnrestrictedWhenEmpty: false, out resolvedPath, out denialReason);

    public static bool TryValidateContainedPath(
        string candidatePath,
        IReadOnlyList<string> canonicalAllowedRoots,
        bool allowUnrestrictedWhenEmpty,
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

        if (canonicalAllowedRoots.Count == 0 && !allowUnrestrictedWhenEmpty)
        {
            denialReason = "File paths are blocked because allowedRoots is empty and allowUnrestrictedFilePaths is false.";
            return false;
        }

        if ((canonicalAllowedRoots.Count > 0 || !allowUnrestrictedWhenEmpty) && !IsFullyQualifiedAbsolutePath(trimmed))
        {
            denialReason = "Relative, root-relative, or drive-relative file paths are blocked when allowedRoots containment is enforced.";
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
            return allowUnrestrictedWhenEmpty;

        for (var i = 0; i < canonicalAllowedRoots.Count; i++)
        {
            if (IsWithinRoot(resolvedPath, canonicalAllowedRoots[i]))
                return true;
        }

        denialReason = "Target path is outside configured allowedRoots.";
        return false;
    }

    public static void ValidatePackageXmlForPolicy(
        string packageXml,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver = null,
        bool allowEncryptedForPostLoadValidation = false,
        IEnumerable<string>? extraKnownConnectionRefs = null,
        HashSet<string>? collectedConnectionRefs = null)
    {
        if (!policy.RemoteHostPolicyActive) return;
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

        // 0. Fail closed on encrypted package roots / sections unless caller guarantees post-load decrypted inspection.
        if (!allowEncryptedForPostLoadValidation && ContainsOpaqueEncryptedPackageContent(doc))
        {
            throw new RequestException(
                "POLICY_TASK_DENIED",
                "Encrypted SSIS package (<EncryptedData>) cannot be statically verified without post-load decrypted policy validation.");
        }

        // 1. Gate ExecuteProcessTask and ScriptTask across all executables (including EventHandlers and legacy <DTS:Property> elements).
        if (!policy.AllowExecuteProcess || !policy.AllowScriptTasks)
        {
            var nodes = doc.SelectNodes("//*[@*[local-name()='CreationName' or local-name()='ExecutableType']]");
            if (nodes is not null)
            {
                foreach (XmlNode node in nodes)
                {
                    var creationName = GetAttributeLocalIgnoreCase(node, "CreationName");
                    var execType = GetAttributeLocalIgnoreCase(node, "ExecutableType");
                    ValidateGatedExecutableTypeNames(creationName, execType, policy);
                }
            }

            // Legacy DTSX 2005/2008 format: <DTS:Property DTS:Name="CreationName|ExecutableType">...</DTS:Property>
            var legacyPropNodes = doc.SelectNodes("//*[local-name()='Property' and @*[local-name()='Name']]");
            if (legacyPropNodes is not null)
            {
                foreach (XmlNode prop in legacyPropNodes)
                {
                    var propName = GetAttributeLocalIgnoreCase(prop, "Name");
                    if (string.Equals(propName, "CreationName", StringComparison.OrdinalIgnoreCase)
                        || string.Equals(propName, "ExecutableType", StringComparison.OrdinalIgnoreCase))
                    {
                        ValidateGatedExecutableTypeNames(prop.InnerText?.Trim(), null, policy);
                    }
                }
            }
        }

        // 2. Gate Script Component in Data Flow pipelines when AllowScriptTasks is false.
        if (!policy.AllowScriptTasks)
        {
            var compNodes = doc.SelectNodes("//*[local-name()='component']");
            if (compNodes is not null)
            {
                foreach (XmlNode comp in compNodes)
                {
                    var classId = GetAttributeLocal(comp, "componentClassID");
                    if (IsScriptComponentTypeName(classId))
                    {
                        throw new RequestException(
                            "POLICY_TASK_DENIED",
                            "Data Flow Script Component is disabled by remote host policy (allowScriptTasks=false).");
                    }
                    var props = comp.SelectNodes(".//*[local-name()='property']");
                    if (props is not null)
                    {
                        foreach (XmlNode p in props)
                        {
                            var pName = GetAttributeLocal(p, "name");
                            if (string.Equals(pName, "UserComponentTypeName", StringComparison.OrdinalIgnoreCase)
                                && IsScriptComponentTypeName(p.InnerText))
                            {
                                throw new RequestException(
                                    "POLICY_TASK_DENIED",
                                    "Data Flow Script Component is disabled by remote host policy (allowScriptTasks=false).");
                            }
                            if (string.Equals(pName, "ScriptLanguage", StringComparison.OrdinalIgnoreCase))
                            {
                                throw new RequestException(
                                    "POLICY_TASK_DENIED",
                                    "Data Flow Script Component is disabled by remote host policy (allowScriptTasks=false).");
                            }
                        }
                    }
                }
            }
        }

        // 3. Enforce target-host/UNC/SSRF and AllowedRoots validation across ALL connection managers whenever RemoteHostPolicyActive is true.
        var knownConnectionRefs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (extraKnownConnectionRefs is not null)
        {
            foreach (var extra in extraKnownConnectionRefs)
            {
                AddKnownConnectionRef(knownConnectionRefs, extra);
            }
        }
        var cmNodes = doc.SelectNodes("//*[local-name()='ConnectionManager']");
        if (cmNodes is not null)
        {
            foreach (XmlNode cm in cmNodes)
            {
                // Skip inner <DTS:ObjectData><DTS:ConnectionManager .../> child elements (inspected via parent).
                if (cm.ParentNode is not null && string.Equals(cm.ParentNode.LocalName, "ObjectData", StringComparison.OrdinalIgnoreCase))
                    continue;

                var objName = GetAttributeOrDtsProperty(cm, "ObjectName");
                var dtsId = GetAttributeOrDtsProperty(cm, "DTSID");
                var refId = GetAttributeOrDtsProperty(cm, "refId");
                AddKnownConnectionRef(knownConnectionRefs, objName);
                AddKnownConnectionRef(knownConnectionRefs, dtsId);
                AddKnownConnectionRef(knownConnectionRefs, refId);
                if (collectedConnectionRefs is not null)
                {
                    AddKnownConnectionRef(collectedConnectionRefs, objName);
                    AddKnownConnectionRef(collectedConnectionRefs, dtsId);
                    AddKnownConnectionRef(collectedConnectionRefs, refId);
                }

                var creationName = (GetAttributeOrDtsProperty(cm, "CreationName") ?? string.Empty).Trim().ToUpperInvariant();
                var objectData = cm.SelectSingleNode("./*[local-name()='ObjectData']");
                var objectDataCm = objectData?.SelectSingleNode("./*[local-name()='ConnectionManager']");
                var rawConnStr = GetAttributeOrDtsProperty(objectDataCm, "ConnectionString")
                    ?? GetAttributeOrDtsProperty(cm, "ConnectionString");

                if (!string.IsNullOrWhiteSpace(rawConnStr))
                {
                    ValidateConnectionManagerForPolicy(creationName, rawConnStr!, policy, dnsResolver);
                }

                // Also inspect dedicated URL/host/proxy attributes on ObjectData and nested HTTP/FTP/SMTP/WMI/OData elements.
                ValidateConnectionManagerObjectDataAttributes(creationName, objectData, objectDataCm, policy, dnsResolver);

                // H3 + P0-06 + C-15: Inspect PropertyExpression values on ConnectionManagers.
                var isFileLike = IsFileLikeConnectionManager(creationName, rawConnStr);
                var propExprs = cm.SelectNodes(".//*[local-name()='PropertyExpression']");
                if (propExprs is not null)
                {
                    foreach (XmlNode expr in propExprs)
                    {
                        var propName = GetAttributeLocalIgnoreCase(expr, "Name");
                        if (!IsConnectionEndpointPropertyName(propName)) continue;
                        var exprText = expr.InnerText;
                        if (string.IsNullOrWhiteSpace(exprText)) continue;
                        var literal = TryExtractSimpleStringLiteral(exprText);
                        if (!string.IsNullOrWhiteSpace(literal))
                        {
                            if (string.Equals(propName, "ConnectionString", StringComparison.OrdinalIgnoreCase))
                                ValidateConnectionManagerForPolicy(creationName, literal!, policy, dnsResolver);
                            else
                                ValidateConnectionEndpointPropertyValue(creationName, propName!, literal!, policy, dnsResolver);
                        }
                        else if (isFileLike && policy.EnforceFilePaths)
                        {
                            throw new RequestException(
                                "POLICY_PATH_DENIED",
                                $"Dynamic or un-evaluable '{propName}' expression on file-backed connection manager is blocked when remote host file policy is active.");
                        }
                        else if (HasNetworkPolicy(policy))
                        {
                            throw new RequestException(
                                "SSRF_BLOCKED",
                                $"Dynamic or un-evaluable '{propName}' expression on connection manager is blocked when remote host SSRF policy is active.");
                        }
                    }
                }
            }
        }

        // 4. Inspect FileSystemTask, ExecutePackageTask, ForEachFileEnumerator, XMLTask, BulkInsertTask,
        //    FtpTask, WebServiceTask, and WmiDataReaderTask/WmiEventWatcherTask in XML.
        ValidateTasksXmlForPolicy(doc, policy, dnsResolver, knownConnectionRefs);
    }

    private static void ValidateTasksXmlForPolicy(
        XmlDocument doc,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver,
        HashSet<string> knownConnectionRefs)
    {
        // FileSystemData literal source/destination paths and variable-sourced flags.
        var fsNodes = doc.SelectNodes("//*[local-name()='FileSystemData']");
        if (fsNodes is not null)
        {
            foreach (XmlNode fs in fsNodes)
            {
                if (IsTruthyFlag(GetChildOrAttrOrDtsProperty(fs, "TaskIsSourceVariable"))
                    || IsTruthyFlag(GetChildOrAttrOrDtsProperty(fs, "TaskIsDestinationVariable"))
                    || IsTruthyFlag(GetChildOrAttrOrDtsProperty(fs, "IsSourcePathVariable"))
                    || IsTruthyFlag(GetChildOrAttrOrDtsProperty(fs, "IsDestinationPathVariable")))
                {
                    DenyVariableSourcedPath("File System Task", policy);
                }
                ValidateTaskLiteralPathAttributes(fs, new[] { "TaskSourcePath", "TaskDestinationPath" }, "File System Task", policy, knownConnectionRefs);
            }
        }

        // ExecutePackageTask (<ExecutePackageTask><PackageName>, <Location>, <UseProjectReference>).
        var execPkgNodes = doc.SelectNodes("//*[local-name()='ExecutePackageTask']");
        if (execPkgNodes is not null)
        {
            foreach (XmlNode ept in execPkgNodes)
            {
                var useProjectRef = string.Equals(GetChildOrAttrValue(ept, "UseProjectReference"), "True", StringComparison.OrdinalIgnoreCase);
                var pkgName = GetChildOrAttrValue(ept, "PackageName");
                var location = GetChildOrAttrValue(ept, "Location");
                ValidateExecutePackageTarget(pkgName, location, useProjectRef, policy);
            }
        }

        // ForEachFileEnumerator (<ForEachEnumerator> + <ForEachFileEnumeratorProperties>/<FEFEProperty>).
        var fefePropNodes = doc.SelectNodes("//*[local-name()='FEFEProperty']");
        if (fefePropNodes is not null)
        {
            foreach (XmlNode fefe in fefePropNodes)
            {
                var folder = GetAttributeLocalIgnoreCase(fefe, "Folder") ?? GetAttributeLocalIgnoreCase(fefe, "Directory");
                var fileSpec = GetAttributeLocalIgnoreCase(fefe, "FileSpec");
                ValidateForEachFileSettings(folder, fileSpec, policy);
            }
        }

        var feeNodes = doc.SelectNodes("//*[local-name()='ForEachEnumerator']");
        if (feeNodes is not null)
        {
            foreach (XmlNode fee in feeNodes)
            {
                var feeCreation = GetAttributeOrDtsProperty(fee, "CreationName");
                var isFileEnum = IsForEachFileEnumeratorTypeName(feeCreation)
                    || fee.SelectSingleNode(".//*[local-name()='ForEachFileEnumeratorProperties' or local-name()='FEFEProperty']") is not null;
                if (!isFileEnum) continue;

                ValidateTaskPropertyExpressions(
                    fee.SelectNodes("./*[local-name()='PropertyExpression']"),
                    new[] { "Directory", "Folder", "FileSpec" },
                    "ForEach File Enumerator",
                    policy,
                    dnsResolver,
                    knownConnectionRefs,
                    requireLiteralFileCheck: true);
            }
        }

        // XMLTask (<XMLTaskData Source="..." Destination="..." SecondOperand="..." DiffGramDestination="..." />).
        var xmlTaskNodes = doc.SelectNodes("//*[local-name()='XMLTaskData']");
        if (xmlTaskNodes is not null)
        {
            foreach (XmlNode xt in xmlTaskNodes)
            {
                if (HasVariableTypeAttribute(xt, "SourceType", "DestinationType", "SecondOperandType", "DiffGramDestinationType"))
                {
                    DenyVariableSourcedPath("XML Task", policy);
                }
                var sourceType = GetChildOrAttrOrDtsProperty(xt, "SourceType");
                var secondType = GetChildOrAttrOrDtsProperty(xt, "SecondOperandType");
                if (!string.Equals(sourceType, "DirectInput", StringComparison.OrdinalIgnoreCase))
                    ValidateTaskLiteralPathAttributes(xt, new[] { "Source" }, "XML Task", policy, knownConnectionRefs);
                ValidateTaskLiteralPathAttributes(xt, new[] { "Destination", "DiffGramDestination" }, "XML Task", policy, knownConnectionRefs);
                if (!string.Equals(secondType, "DirectInput", StringComparison.OrdinalIgnoreCase))
                    ValidateTaskLiteralPathAttributes(xt, new[] { "SecondOperand" }, "XML Task", policy, knownConnectionRefs);
            }
        }

        // BulkInsertTask (<BulkInsertTaskData FormatFile="..." DataFile="..." />).
        var bulkNodes = doc.SelectNodes("//*[local-name()='BulkInsertTaskData']");
        if (bulkNodes is not null)
        {
            foreach (XmlNode bt in bulkNodes)
            {
                ValidateTaskLiteralPathAttributes(bt, new[] { "FormatFile", "DataFile", "SourceFile" }, "Bulk Insert Task", policy, knownConnectionRefs, requireAllNonEmpty: true);
            }
        }

        // FtpTask (<FtpData LocalPath="..." RemotePath="..." IsLocalPathVariable="..." />).
        var ftpNodes = doc.SelectNodes("//*[local-name()='FtpData']");
        if (ftpNodes is not null)
        {
            foreach (XmlNode ftp in ftpNodes)
            {
                if (IsTruthyFlag(GetChildOrAttrOrDtsProperty(ftp, "IsLocalPathVariable")))
                {
                    DenyVariableSourcedPath("FTP Task LocalPath", policy);
                }
                ValidateTaskLiteralPathAttributes(ftp, new[] { "LocalPath" }, "FTP Task", policy, knownConnectionRefs);
                var remotePath = GetAttributeLocalIgnoreCase(ftp, "RemotePath");
                if (!string.IsNullOrWhiteSpace(remotePath) && IsUncPath(remotePath!))
                {
                    ValidateRequiredPolicyFilePath(remotePath!, "FTP Task RemotePath", policy);
                }
            }
        }

        // WebServiceTask (<WSTaskData WSDLFile="..." OutputLocation="..." OutputType="..." />).
        var wsNodes = doc.SelectNodes("//*[local-name()='WSTaskData']");
        if (wsNodes is not null)
        {
            foreach (XmlNode ws in wsNodes)
            {
                var outputType = GetChildOrAttrOrDtsProperty(ws, "OutputType");
                if (string.Equals(outputType, "Variable", StringComparison.OrdinalIgnoreCase))
                {
                    DenyVariableSourcedPath("Web Service Task OutputLocation", policy);
                }
                var wsdlFile = GetChildOrAttrOrDtsProperty(ws, "WSDLFile");
                if (!string.IsNullOrWhiteSpace(wsdlFile))
                {
                    ValidateUrlOrFilePath(wsdlFile!, "Web Service Task WSDLFile", policy, dnsResolver);
                }
                var outputLoc = GetChildOrAttrOrDtsProperty(ws, "OutputLocation");
                if (!string.IsNullOrWhiteSpace(outputLoc))
                {
                    ValidateTaskPathValue(outputLoc!, "Web Service Task OutputLocation", policy, knownConnectionRefs, requireAllNonEmpty: false);
                }
            }
        }

        // WmiDataReaderTask & WmiEventWatcherTask (<WMIDataReaderTaskData> / <WMIEventWatcherTaskData>).
        var wmiNodes = doc.SelectNodes("//*[local-name()='WMIDataReaderTaskData' or local-name()='WMIEventWatcherTaskData']");
        if (wmiNodes is not null)
        {
            foreach (XmlNode wmi in wmiNodes)
            {
                var destType = GetChildOrAttrOrDtsProperty(wmi, "DestinationType");
                var querySrcType = GetChildOrAttrOrDtsProperty(wmi, "WqlQuerySourceType");
                if (string.Equals(destType, "Variable", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(querySrcType, "Variable", StringComparison.OrdinalIgnoreCase))
                {
                    DenyVariableSourcedPath("WMI Task", policy);
                }
                if (!string.Equals(destType, "DirectInput", StringComparison.OrdinalIgnoreCase))
                    ValidateTaskLiteralPathAttributes(wmi, new[] { "Destination" }, "WMI Task", policy, knownConnectionRefs);
                if (!string.Equals(querySrcType, "DirectInput", StringComparison.OrdinalIgnoreCase))
                    ValidateTaskLiteralPathAttributes(wmi, new[] { "WqlQuerySource" }, "WMI Task", policy, knownConnectionRefs);
            }
        }

        // Inspect Executable-level PropertyExpressions for all gated task types.
        var execNodes = doc.SelectNodes("//*[local-name()='Executable']");
        if (execNodes is not null)
        {
            foreach (XmlNode exec in execNodes)
            {
                var creationName = GetAttributeOrDtsProperty(exec, "CreationName");
                var execType = GetAttributeOrDtsProperty(exec, "ExecutableType");
                var exprs = exec.SelectNodes("./*[local-name()='PropertyExpression']");

                var isWmiTask = IsWmiTaskTypeName(creationName)
                    || IsWmiTaskTypeName(execType)
                    || exec.SelectSingleNode("./*[local-name()='ObjectData']/*[local-name()='WMIDataReaderTaskData' or local-name()='WMIEventWatcherTaskData']") is not null;
                if (isWmiTask && !policy.AllowPrivateTargets)
                {
                    // WMI queries local host if no explicit public WMI connection targets a permitted remote host.
                    var wmiData = exec.SelectSingleNode("./*[local-name()='ObjectData']/*[local-name()='WMIDataReaderTaskData' or local-name()='WMIEventWatcherTaskData']");
                    var wmiConnName = GetAttributeLocalIgnoreCase(wmiData, "WmiConnectionName");
                    if (string.IsNullOrWhiteSpace(wmiConnName))
                    {
                        throw new RequestException(
                            "SSRF_BLOCKED",
                            "WMI Data Reader / Event Watcher Task targeting local host is blocked unless allowPrivateTargetHosts=true.");
                    }
                }

                if (exprs is null || exprs.Count == 0) continue;

                var hasFsData = exec.SelectSingleNode("./*[local-name()='ObjectData']/*[local-name()='FileSystemData']") is not null;
                if (hasFsData || IsFileSystemTaskTypeName(creationName) || IsFileSystemTaskTypeName(execType))
                {
                    ValidateTaskPropertyExpressions(exprs, new[] { "Source", "Destination", "TaskSourcePath", "TaskDestinationPath" }, "File System Task", policy, dnsResolver, knownConnectionRefs, requireLiteralFileCheck: false);
                }

                var hasExecPkgData = exec.SelectSingleNode("./*[local-name()='ObjectData']/*[local-name()='ExecutePackageTask']") is not null;
                if (hasExecPkgData || IsExecutePackageTaskTypeName(creationName) || IsExecutePackageTaskTypeName(execType))
                {
                    ValidateTaskPropertyExpressions(exprs, new[] { "PackageName", "Connection", "Location" }, "Execute Package Task", policy, dnsResolver, knownConnectionRefs, requireLiteralFileCheck: false);
                }

                var hasXmlData = exec.SelectSingleNode("./*[local-name()='ObjectData']/*[local-name()='XMLTaskData']") is not null;
                if (hasXmlData || IsXmlTaskTypeName(creationName) || IsXmlTaskTypeName(execType))
                {
                    ValidateTaskPropertyExpressions(exprs, new[] { "Source", "Destination", "SecondOperand", "DiffGramDestination" }, "XML Task", policy, dnsResolver, knownConnectionRefs, requireLiteralFileCheck: false);
                }

                var hasBulkData = exec.SelectSingleNode("./*[local-name()='ObjectData']/*[local-name()='BulkInsertTaskData']") is not null;
                if (hasBulkData || IsBulkInsertTaskTypeName(creationName) || IsBulkInsertTaskTypeName(execType))
                {
                    ValidateTaskPropertyExpressions(exprs, new[] { "FormatFile", "DataFile", "SourceConnectionName" }, "Bulk Insert Task", policy, dnsResolver, knownConnectionRefs, requireLiteralFileCheck: false);
                }

                var hasFtpData = exec.SelectSingleNode("./*[local-name()='ObjectData']/*[local-name()='FtpData']") is not null;
                if (hasFtpData || IsFtpTaskTypeName(creationName) || IsFtpTaskTypeName(execType))
                {
                    ValidateTaskPropertyExpressions(exprs, new[] { "LocalPath", "RemotePath", "ConnectionName" }, "FTP Task", policy, dnsResolver, knownConnectionRefs, requireLiteralFileCheck: false);
                }

                var hasWsData = exec.SelectSingleNode("./*[local-name()='ObjectData']/*[local-name()='WSTaskData']") is not null;
                if (hasWsData || IsWebServiceTaskTypeName(creationName) || IsWebServiceTaskTypeName(execType))
                {
                    ValidateTaskPropertyExpressions(exprs, new[] { "WSDLFile", "OutputLocation", "HttpConnectionName" }, "Web Service Task", policy, dnsResolver, knownConnectionRefs, requireLiteralFileCheck: false);
                }

                if (isWmiTask)
                {
                    ValidateTaskPropertyExpressions(exprs, new[] { "Destination", "WqlQuerySource", "WmiConnectionName" }, "WMI Task", policy, dnsResolver, knownConnectionRefs, requireLiteralFileCheck: false);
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
        long maxCumulativeBytes = MaxCumulativeArchiveBytes,
        Func<string, Task<IPAddress[]>>? dnsResolver = null,
        bool allowEncryptedForPostLoadValidation = false)
    {
        if (!policy.RemoteHostPolicyActive) return;
        using var ms = new MemoryStream(archiveBytes, 0, archiveLength, writable: false);
        using var zip = new ZipArchive(ms, ZipArchiveMode.Read, leaveOpen: true);

        if (zip.Entries.Count > MaxArchiveEntries)
            throw new RequestException("TOO_LARGE", $"Staged .ispac archive exceeds maximum of {MaxArchiveEntries} entries.");

        // Validate project-level .conmgr entries FIRST so their ObjectName/DTSID/refId values
        // are recognized as validated connection references inside sibling .dtsx tasks.
        var conmgrEntries = new List<ZipArchiveEntry>();
        var dtsxEntries = new List<ZipArchiveEntry>();
        foreach (var entry in zip.Entries)
        {
            if (entry.FullName.EndsWith(".conmgr", StringComparison.OrdinalIgnoreCase))
                conmgrEntries.Add(entry);
            else if (entry.FullName.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase))
                dtsxEntries.Add(entry);
        }

        long cumulativeBytes = 0;
        var projectConnectionRefs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        foreach (var entry in conmgrEntries)
        {
            if (entry.Length > maxEntryBytes)
                throw new RequestException("TOO_LARGE", $"Archive entry '{entry.Name}' exceeds the {maxEntryBytes / (1024 * 1024)} MiB in-memory limit.");

            var remaining = maxCumulativeBytes - cumulativeBytes;
            if (remaining <= 0 || entry.Length > remaining)
                throw new RequestException("TOO_LARGE", $"Staged .ispac archive exceeds cumulative uncompressed limit ({maxCumulativeBytes / (1024 * 1024)} MiB).");

            var entryCap = Math.Min(maxEntryBytes, remaining);
            var xml = ReadBoundedEntryUtf8(entry, entryCap, out var bytesRead);
            cumulativeBytes += bytesRead;
            ValidatePackageXmlForPolicy(xml, policy, dnsResolver, allowEncryptedForPostLoadValidation, collectedConnectionRefs: projectConnectionRefs);
        }

        foreach (var entry in dtsxEntries)
        {
            if (entry.Length > maxEntryBytes)
                throw new RequestException("TOO_LARGE", $"Archive entry '{entry.Name}' exceeds the {maxEntryBytes / (1024 * 1024)} MiB in-memory limit.");

            var remaining = maxCumulativeBytes - cumulativeBytes;
            if (remaining <= 0 || entry.Length > remaining)
                throw new RequestException("TOO_LARGE", $"Staged .ispac archive exceeds cumulative uncompressed limit ({maxCumulativeBytes / (1024 * 1024)} MiB).");

            var entryCap = Math.Min(maxEntryBytes, remaining);
            var xml = ReadBoundedEntryUtf8(entry, entryCap, out var bytesRead);
            cumulativeBytes += bytesRead;
            ValidatePackageXmlForPolicy(xml, policy, dnsResolver, allowEncryptedForPostLoadValidation, extraKnownConnectionRefs: projectConnectionRefs);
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
    /// C-15: Post-load / post-decrypt validation for an entire ManagedDTS Project: validates the entry package,
    /// all project-level ConnectionManagerItems, and ALL sibling PackageItems (closing ExecutePackageTask
    /// project-reference bypass via encrypted sibling .dtsx entries).
    /// </summary>
    public static void ValidateLoadedManagedDtsProject(
        object? loadedProject,
        object? entryPackage,
        RemoteHostPolicyOptions policy,
        object? eventsProxy = null,
        Func<string, Task<IPAddress[]>>? dnsResolver = null)
    {
        if (!policy.RemoteHostPolicyActive) return;

        // Validate project-level ConnectionManagerItems FIRST so their Name/ObjectName/ID/DTSID/refId
        // are recognized as validated connection references inside entryPackage and sibling PackageItems.
        var projectConnectionRefs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (loadedProject is not null)
        {
            var projectConns = TryGetProperty(loadedProject, "ConnectionManagerItems") as IEnumerable;
            if (projectConns is not null)
            {
                foreach (var item in projectConns)
                {
                    if (item is null) continue;
                    var cm = TryGetProperty(item, "ConnectionManager") ?? item;
                    AddKnownConnectionRef(projectConnectionRefs, TryGetProperty(item, "Name")?.ToString());
                    AddKnownConnectionRef(projectConnectionRefs, TryGetProperty(item, "StreamName")?.ToString());
                    AddKnownConnectionRef(projectConnectionRefs, TryGetProperty(cm, "Name")?.ToString());
                    AddKnownConnectionRef(projectConnectionRefs, TryGetProperty(cm, "ObjectName")?.ToString());
                    AddKnownConnectionRef(projectConnectionRefs, TryGetProperty(cm, "ID")?.ToString());
                    AddKnownConnectionRef(projectConnectionRefs, TryGetProperty(cm, "DTSID")?.ToString());
                    AddKnownConnectionRef(projectConnectionRefs, TryGetProperty(cm, "refId")?.ToString());
                    ValidateManagedConnectionManager(cm, policy, dnsResolver);
                }
            }
        }

        if (entryPackage is not null)
        {
            ValidateLoadedManagedDtsPackage(entryPackage, policy, dnsResolver, projectConnectionRefs);
        }

        if (loadedProject is null) return;

        var packageItems = TryGetProperty(loadedProject, "PackageItems") as IEnumerable;
        if (packageItems is not null)
        {
            foreach (var item in packageItems)
            {
                if (item is null) continue;
                var itemName = TryGetProperty(item, "StreamName")?.ToString()
                    ?? TryGetProperty(item, "Name")?.ToString()
                    ?? "<unknown>";
                object? siblingPkg;
                try
                {
                    siblingPkg = TryResolveProjectPackageItem(item, eventsProxy);
                }
                catch (RequestException)
                {
                    throw;
                }
                catch (Exception ex)
                {
                    throw new RequestException(
                        "POLICY_TASK_DENIED",
                        $"Sibling project package '{itemName}' could not be loaded for remote host policy validation: {ex.Message}");
                }

                if (siblingPkg is null)
                {
                    throw new RequestException(
                        "POLICY_TASK_DENIED",
                        $"Sibling project package '{itemName}' returned null and could not be validated under remote host policy.");
                }

                if (!ReferenceEquals(siblingPkg, entryPackage))
                {
                    ValidateLoadedManagedDtsPackage(siblingPkg, policy, dnsResolver, projectConnectionRefs);
                }
            }
        }
    }

    private static object? TryResolveProjectPackageItem(object item, object? eventsProxy)
    {
        var itemType = item.GetType();
        if (eventsProxy is not null)
        {
            foreach (var method in itemType.GetMethods(BindingFlags.Public | BindingFlags.Instance))
            {
                if (!string.Equals(method.Name, "LoadPackage", StringComparison.Ordinal)) continue;
                var ps = method.GetParameters();
                if (ps.Length == 1 && ps[0].ParameterType.IsInstanceOfType(eventsProxy))
                {
                    var loaded = method.Invoke(item, new[] { eventsProxy });
                    if (loaded is not null) return loaded;
                }
            }
        }

        var pkgProp = itemType.GetProperty("Package", BindingFlags.Public | BindingFlags.Instance);
        if (pkgProp is not null)
        {
            var pkg = pkgProp.GetValue(item);
            if (pkg is not null) return pkg;
        }

        foreach (var method in itemType.GetMethods(BindingFlags.Public | BindingFlags.Instance))
        {
            if (!string.Equals(method.Name, "LoadPackage", StringComparison.Ordinal)) continue;
            var ps = method.GetParameters();
            if (ps.Length == 0)
            {
                var loaded = method.Invoke(item, Array.Empty<object?>());
                if (loaded is not null) return loaded;
            }
            else if (ps.Length == 1 && !ps[0].ParameterType.IsValueType)
            {
                var loaded = method.Invoke(item, new object?[] { null });
                if (loaded is not null) return loaded;
            }
        }

        return null;
    }

    /// <summary>
    /// H3 + C-15: Post-decrypt / post-load ManagedDTS runtime package inspection — inspects decrypted ConnectionManagers
    /// and Executables (including Data Flow Script Components and EventHandlers) BEFORE Execute(), Validate(), or
    /// ReinitializeMetaData() so encrypted packages cannot bypass SSRF, AllowedRoots, AllowScriptTasks, or task policy!
    /// </summary>
    public static void ValidateLoadedManagedDtsPackage(
        object? loadedPackage,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver = null,
        IEnumerable<string>? extraKnownConnectionRefs = null)
    {
        if (loadedPackage is null || !policy.RemoteHostPolicyActive) return;

        var knownConnectionRefs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (extraKnownConnectionRefs is not null)
        {
            foreach (var extra in extraKnownConnectionRefs)
            {
                AddKnownConnectionRef(knownConnectionRefs, extra);
            }
        }
        var connections = TryGetProperty(loadedPackage, "Connections") as IEnumerable;
        if (connections is not null)
        {
            foreach (var cm in connections)
            {
                if (cm is null) continue;
                AddKnownConnectionRef(knownConnectionRefs, TryGetProperty(cm, "Name")?.ToString());
                AddKnownConnectionRef(knownConnectionRefs, TryGetProperty(cm, "ID")?.ToString());
                ValidateManagedConnectionManager(cm, policy, dnsResolver);
            }
        }

        CheckExecutablesRecursive(loadedPackage, policy, dnsResolver, knownConnectionRefs, depth: 0);
    }

    private static void ValidateManagedConnectionManager(
        object cm,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver)
    {
        var creationName = TryGetProperty(cm, "CreationName")?.ToString() ?? string.Empty;
        var connStr = TryGetProperty(cm, "ConnectionString")?.ToString();
        if (!string.IsNullOrWhiteSpace(connStr))
            ValidateConnectionManagerForPolicy(creationName, connStr!, policy, dnsResolver);

        // Reflect InnerObject (and cm itself) for HTTP ProxyURL/ProxyUrl, ServerURL, FTP/SMTP/WMI host properties
        // that ManagedDTS does not always serialize into ConnectionString!
        var innerObj = TryGetProperty(cm, "InnerObject");
        if (innerObj is not null)
        {
            var innerConnStr = TryGetPropertyIgnoreCase(innerObj, "ConnectionString")?.ToString();
            if (!string.IsNullOrWhiteSpace(innerConnStr)
                && !string.Equals(innerConnStr, connStr, StringComparison.Ordinal))
            {
                ValidateConnectionManagerForPolicy(creationName, innerConnStr!, policy, dnsResolver);
            }
            ValidateManagedConnectionEndpointProperties(creationName, innerObj, policy, dnsResolver);
        }
        ValidateManagedConnectionEndpointProperties(creationName, cm, policy, dnsResolver);

        var isFileLike = IsFileLikeConnectionManager(creationName, connStr);
        foreach (var propName in ConnectionEndpointProperties)
        {
            var connExpr = TryGetDtsExpression(cm, propName);
            if (string.IsNullOrWhiteSpace(connExpr)) continue;
            var literal = TryExtractSimpleStringLiteral(connExpr);
            if (!string.IsNullOrWhiteSpace(literal))
            {
                if (string.Equals(propName, "ConnectionString", StringComparison.OrdinalIgnoreCase))
                    ValidateConnectionManagerForPolicy(creationName, literal!, policy, dnsResolver);
                else
                    ValidateConnectionEndpointPropertyValue(creationName, propName, literal!, policy, dnsResolver);
            }
            else if (isFileLike && policy.EnforceFilePaths)
            {
                throw new RequestException(
                    "POLICY_PATH_DENIED",
                    $"Dynamic or un-evaluable '{propName}' expression on file-backed connection manager is blocked when remote host file policy is active.");
            }
            else if (HasNetworkPolicy(policy))
            {
                throw new RequestException(
                    "SSRF_BLOCKED",
                    $"Dynamic or un-evaluable '{propName}' expression on connection manager is blocked when remote host SSRF policy is active.");
            }
        }
    }

    private static readonly string[] InnerConnectionEndpointProperties =
    {
        "ProxyURL",
        "ProxyUrl",
        "ProxyServer",
        "ServerURL",
        "ServerUrl",
        "URL",
        "Url",
        "ServiceDocumentUrl",
        "ServiceUrl",
        "Endpoint",
        "BaseUrl",
        "ServerName",
        "SmtpServer",
        "Server",
        "DataSource",
        "Host",
        "HostName"
    };

    private static void ValidateManagedConnectionEndpointProperties(
        string creationName,
        object target,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver)
    {
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < InnerConnectionEndpointProperties.Length; i++)
        {
            var propName = InnerConnectionEndpointProperties[i];
            if (!seen.Add(propName)) continue;
            var val = TryGetPropertyIgnoreCase(target, propName)?.ToString();
            if (!string.IsNullOrWhiteSpace(val))
            {
                ValidateConnectionEndpointPropertyValue(creationName, propName, val!, policy, dnsResolver);
            }
        }
    }

    private static void CheckExecutablesRecursive(
        object container,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver,
        HashSet<string> knownConnectionRefs,
        int depth)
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

                if (!policy.AllowScriptTasks
                    && (IsScriptTaskTypeName(creationName)
                        || IsScriptTaskTypeName(innerTypeName)
                        || IsScriptTaskTypeName(execTypeName)))
                {
                    throw new RequestException(
                        "POLICY_TASK_DENIED",
                        "Script Task is disabled by remote host policy (allowScriptTasks=false).");
                }

                // Inspect Data Flow MainPipe components for ScriptComponentHost when AllowScriptTasks is false.
                if (!policy.AllowScriptTasks && innerObj is not null)
                {
                    ValidateManagedPipelineForScriptComponents(innerObj);
                }

                if (IsFileSystemTaskTypeName(creationName)
                    || IsFileSystemTaskTypeName(innerTypeName)
                    || IsFileSystemTaskTypeName(execTypeName))
                {
                    ValidateManagedFileSystemTaskForPolicy(exec, innerObj, policy, knownConnectionRefs);
                }
                else if (IsExecutePackageTaskTypeName(creationName)
                    || IsExecutePackageTaskTypeName(innerTypeName)
                    || IsExecutePackageTaskTypeName(execTypeName))
                {
                    ValidateManagedExecutePackageTaskForPolicy(exec, innerObj, policy, dnsResolver, knownConnectionRefs);
                }
                else if (IsXmlTaskTypeName(creationName)
                    || IsXmlTaskTypeName(innerTypeName)
                    || IsXmlTaskTypeName(execTypeName))
                {
                    ValidateManagedXmlTaskForPolicy(exec, innerObj, policy, dnsResolver, knownConnectionRefs);
                }
                else if (IsBulkInsertTaskTypeName(creationName)
                    || IsBulkInsertTaskTypeName(innerTypeName)
                    || IsBulkInsertTaskTypeName(execTypeName))
                {
                    ValidateManagedTaskProperties(exec, innerObj, new[] { "FormatFile", "DataFile" }, "Bulk Insert Task", policy, dnsResolver, knownConnectionRefs, requireAllNonEmpty: true);
                }
                else if (IsFtpTaskTypeName(creationName)
                    || IsFtpTaskTypeName(innerTypeName)
                    || IsFtpTaskTypeName(execTypeName))
                {
                    ValidateManagedFtpTaskForPolicy(exec, innerObj, policy, dnsResolver, knownConnectionRefs);
                }
                else if (IsWebServiceTaskTypeName(creationName)
                    || IsWebServiceTaskTypeName(innerTypeName)
                    || IsWebServiceTaskTypeName(execTypeName))
                {
                    ValidateManagedWebServiceTaskForPolicy(exec, innerObj, policy, dnsResolver, knownConnectionRefs);
                }
                else if (IsWmiTaskTypeName(creationName)
                    || IsWmiTaskTypeName(innerTypeName)
                    || IsWmiTaskTypeName(execTypeName))
                {
                    ValidateManagedWmiTaskForPolicy(exec, innerObj, policy, dnsResolver, knownConnectionRefs);
                }

                // Inspect ForEachLoop -> ForEachEnumerator for ForEachFileEnumerator!
                var fee = TryGetProperty(exec, "ForEachEnumerator");
                if (fee is not null)
                {
                    ValidateManagedForEachEnumeratorForPolicy(exec, fee, policy, dnsResolver, knownConnectionRefs);
                }

                CheckExecutablesRecursive(exec, policy, dnsResolver, knownConnectionRefs, depth + 1);
            }
        }

        // P0-06: Also recurse into EventHandlers (OnError, OnPreExecute, OnPostExecute, etc.) so tasks
        // placed inside package/container event handlers cannot bypass ExecuteProcess, ScriptTask, or AllowedRoots policy.
        var eventHandlers = TryGetProperty(container, "EventHandlers") as IEnumerable;
        if (eventHandlers is not null)
        {
            foreach (var eh in eventHandlers)
            {
                if (eh is null) continue;
                CheckExecutablesRecursive(eh, policy, dnsResolver, knownConnectionRefs, depth + 1);
            }
        }
    }

    private static void ValidateManagedPipelineForScriptComponents(object innerObj)
    {
        var comps = DtsPipelineComReflector.ReadProperty(innerObj, "ComponentMetaDataCollection") as IEnumerable;
        if (comps is null) return;

        foreach (var comp in comps)
        {
            if (comp is null) continue;
            var classId = DtsPipelineComReflector.ReadProperty(comp, "ComponentClassID")?.ToString();
            if (IsScriptComponentTypeName(classId))
            {
                throw new RequestException(
                    "POLICY_TASK_DENIED",
                    "Data Flow Script Component is disabled by remote host policy (allowScriptTasks=false).");
            }
            var customProps = DtsPipelineComReflector.ReadProperty(comp, "CustomPropertyCollection") as IEnumerable;
            if (customProps is null) continue;
            foreach (var cp in customProps)
            {
                if (cp is null) continue;
                var cpName = DtsPipelineComReflector.ReadProperty(cp, "Name")?.ToString();
                if (string.Equals(cpName, "ScriptLanguage", StringComparison.OrdinalIgnoreCase))
                {
                    throw new RequestException(
                        "POLICY_TASK_DENIED",
                        "Data Flow Script Component is disabled by remote host policy (allowScriptTasks=false).");
                }
                if (string.Equals(cpName, "UserComponentTypeName", StringComparison.OrdinalIgnoreCase))
                {
                    var val = DtsPipelineComReflector.ReadProperty(cp, "Value")?.ToString();
                    if (IsScriptComponentTypeName(val))
                    {
                        throw new RequestException(
                            "POLICY_TASK_DENIED",
                            "Data Flow Script Component is disabled by remote host policy (allowScriptTasks=false).");
                    }
                }
            }
        }
    }

    private static void ValidateManagedFileSystemTaskForPolicy(
        object exec,
        object? innerObj,
        RemoteHostPolicyOptions policy,
        HashSet<string> knownConnectionRefs)
    {
        var targets = innerObj is not null ? new[] { innerObj, exec } : new[] { exec };
        for (var i = 0; i < targets.Length; i++)
        {
            var t = targets[i];
            if (IsTruthyObj(TryGetPropertyIgnoreCase(t, "IsSourcePathVariable"))
                || IsTruthyObj(TryGetPropertyIgnoreCase(t, "IsDestinationPathVariable"))
                || IsTruthyObj(TryGetPropertyIgnoreCase(t, "TaskIsSourceVariable"))
                || IsTruthyObj(TryGetPropertyIgnoreCase(t, "TaskIsDestinationVariable")))
            {
                DenyVariableSourcedPath("File System Task", policy);
            }
        }
        ValidateManagedTaskProperties(exec, innerObj, new[] { "Source", "Destination", "TaskSourcePath", "TaskDestinationPath" }, "File System Task", policy, dnsResolver: null, knownConnectionRefs);
    }

    private static void ValidateManagedXmlTaskForPolicy(
        object exec,
        object? innerObj,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver,
        HashSet<string> knownConnectionRefs)
    {
        var targets = innerObj is not null ? new[] { innerObj, exec } : new[] { exec };
        string? sourceType = null;
        string? secondType = null;
        for (var i = 0; i < targets.Length; i++)
        {
            var t = targets[i];
            var st = TryGetPropertyIgnoreCase(t, "SourceType")?.ToString();
            var dt = TryGetPropertyIgnoreCase(t, "DestinationType")?.ToString();
            var sot = TryGetPropertyIgnoreCase(t, "SecondOperandType")?.ToString();
            var dgt = TryGetPropertyIgnoreCase(t, "DiffGramDestinationType")?.ToString();
            sourceType ??= st;
            secondType ??= sot;
            if (string.Equals(st, "Variable", StringComparison.OrdinalIgnoreCase)
                || string.Equals(dt, "Variable", StringComparison.OrdinalIgnoreCase)
                || string.Equals(sot, "Variable", StringComparison.OrdinalIgnoreCase)
                || string.Equals(dgt, "Variable", StringComparison.OrdinalIgnoreCase))
            {
                DenyVariableSourcedPath("XML Task", policy);
            }
        }

        var pathProps = new List<string> { "Destination", "DiffGramDestination" };
        if (!string.Equals(sourceType, "DirectInput", StringComparison.OrdinalIgnoreCase))
            pathProps.Add("Source");
        if (!string.Equals(secondType, "DirectInput", StringComparison.OrdinalIgnoreCase))
            pathProps.Add("SecondOperand");

        ValidateManagedTaskProperties(exec, innerObj, pathProps.ToArray(), "XML Task", policy, dnsResolver, knownConnectionRefs);
        ValidateManagedPropertyExpressions(exec, new[] { "Source", "Destination", "SecondOperand", "DiffGramDestination" }, "XML Task", policy, dnsResolver, knownConnectionRefs);
    }

    private static void ValidateManagedExecutePackageTaskForPolicy(
        object exec,
        object? innerObj,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver,
        HashSet<string> knownConnectionRefs)
    {
        var target = innerObj ?? exec;
        var useProjectRef = TryGetProperty(target, "UseProjectReference") is true;
        var pkgName = TryGetProperty(target, "PackageName")?.ToString();
        var location = TryGetProperty(target, "Location")?.ToString();
        ValidateExecutePackageTarget(pkgName, location, useProjectRef, policy);
        ValidateManagedPropertyExpressions(exec, new[] { "PackageName", "Connection", "Location" }, "Execute Package Task", policy, dnsResolver, knownConnectionRefs);
    }

    private static void ValidateManagedForEachEnumeratorForPolicy(
        object exec,
        object fee,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver,
        HashSet<string> knownConnectionRefs)
    {
        var feeCreation = TryGetProperty(fee, "CreationName")?.ToString();
        var feeInner = TryGetProperty(fee, "InnerObject");
        var feeInnerType = feeInner?.GetType().FullName;
        if (!IsForEachFileEnumeratorTypeName(feeCreation) && !IsForEachFileEnumeratorTypeName(feeInnerType))
            return;

        var target = feeInner ?? fee;
        var dir = TryGetProperty(target, "Directory")?.ToString() ?? TryGetProperty(target, "Folder")?.ToString();
        var fileSpec = TryGetProperty(target, "FileSpec")?.ToString();
        ValidateForEachFileSettings(dir, fileSpec, policy);
        ValidateManagedPropertyExpressions(fee, new[] { "Directory", "Folder", "FileSpec" }, "ForEach File Enumerator", policy, dnsResolver, knownConnectionRefs);
        ValidateManagedPropertyExpressions(exec, new[] { "Directory", "Folder", "FileSpec" }, "ForEach File Enumerator", policy, dnsResolver, knownConnectionRefs);
    }

    private static void ValidateManagedFtpTaskForPolicy(
        object exec,
        object? innerObj,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver,
        HashSet<string> knownConnectionRefs)
    {
        var target = innerObj ?? exec;
        if (IsTruthyObj(TryGetPropertyIgnoreCase(target, "IsLocalPathVariable"))
            || IsTruthyObj(TryGetPropertyIgnoreCase(exec, "IsLocalPathVariable")))
        {
            DenyVariableSourcedPath("FTP Task LocalPath", policy);
        }
        ValidateManagedTaskProperties(exec, innerObj, new[] { "LocalPath" }, "FTP Task", policy, dnsResolver, knownConnectionRefs);
        var remotePath = TryGetProperty(target, "RemotePath")?.ToString();
        if (!string.IsNullOrWhiteSpace(remotePath) && IsUncPath(remotePath!))
            ValidateRequiredPolicyFilePath(remotePath!, "FTP Task RemotePath", policy);
        ValidateManagedPropertyExpressions(exec, new[] { "RemotePath", "ConnectionName" }, "FTP Task", policy, dnsResolver, knownConnectionRefs);
    }

    private static void ValidateManagedWebServiceTaskForPolicy(
        object exec,
        object? innerObj,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver,
        HashSet<string> knownConnectionRefs)
    {
        var target = innerObj ?? exec;
        var outputType = TryGetPropertyIgnoreCase(target, "OutputType")?.ToString()
            ?? TryGetPropertyIgnoreCase(exec, "OutputType")?.ToString();
        if (string.Equals(outputType, "Variable", StringComparison.OrdinalIgnoreCase))
        {
            DenyVariableSourcedPath("Web Service Task OutputLocation", policy);
        }
        var wsdl = TryGetProperty(target, "WSDLFile")?.ToString();
        if (!string.IsNullOrWhiteSpace(wsdl))
            ValidateUrlOrFilePath(wsdl!, "Web Service Task WSDLFile", policy, dnsResolver);
        var outputLoc = TryGetProperty(target, "OutputLocation")?.ToString();
        if (!string.IsNullOrWhiteSpace(outputLoc))
            ValidateTaskPathValue(outputLoc!, "Web Service Task OutputLocation", policy, knownConnectionRefs, requireAllNonEmpty: false);
        ValidateManagedPropertyExpressions(exec, new[] { "WSDLFile", "OutputLocation", "HttpConnectionName" }, "Web Service Task", policy, dnsResolver, knownConnectionRefs);
    }

    private static void ValidateManagedWmiTaskForPolicy(
        object exec,
        object? innerObj,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver,
        HashSet<string> knownConnectionRefs)
    {
        var target = innerObj ?? exec;
        var wmiConn = TryGetProperty(target, "WmiConnectionName")?.ToString();
        if (string.IsNullOrWhiteSpace(wmiConn) && !policy.AllowPrivateTargets)
        {
            throw new RequestException(
                "SSRF_BLOCKED",
                "WMI Data Reader / Event Watcher Task targeting local host is blocked unless allowPrivateTargetHosts=true.");
        }
        var destType = TryGetPropertyIgnoreCase(target, "DestinationType")?.ToString()
            ?? TryGetPropertyIgnoreCase(exec, "DestinationType")?.ToString();
        var querySrcType = TryGetPropertyIgnoreCase(target, "WqlQuerySourceType")?.ToString()
            ?? TryGetPropertyIgnoreCase(exec, "WqlQuerySourceType")?.ToString();
        if (string.Equals(destType, "Variable", StringComparison.OrdinalIgnoreCase)
            || string.Equals(querySrcType, "Variable", StringComparison.OrdinalIgnoreCase))
        {
            DenyVariableSourcedPath("WMI Task", policy);
        }

        var pathProps = new List<string>();
        if (!string.Equals(destType, "DirectInput", StringComparison.OrdinalIgnoreCase))
            pathProps.Add("Destination");
        if (!string.Equals(querySrcType, "DirectInput", StringComparison.OrdinalIgnoreCase))
            pathProps.Add("WqlQuerySource");
        if (pathProps.Count > 0)
            ValidateManagedTaskProperties(exec, innerObj, pathProps.ToArray(), "WMI Task", policy, dnsResolver, knownConnectionRefs);
        ValidateManagedPropertyExpressions(exec, new[] { "Destination", "WqlQuerySource", "WmiConnectionName" }, "WMI Task", policy, dnsResolver, knownConnectionRefs);
    }

    private static void ValidateManagedTaskProperties(
        object exec,
        object? innerObj,
        string[] pathProps,
        string taskLabel,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver,
        HashSet<string> knownConnectionRefs,
        bool requireAllNonEmpty = false)
    {
        var targets = innerObj is not null ? new[] { innerObj, exec } : new[] { exec };
        for (var t = 0; t < targets.Length; t++)
        {
            var target = targets[t];
            for (var i = 0; i < pathProps.Length; i++)
            {
                var propName = pathProps[i];
                var val = TryGetProperty(target, propName)?.ToString();
                if (!string.IsNullOrWhiteSpace(val))
                {
                    ValidateTaskPathValue(val!, $"Decrypted {taskLabel} '{propName}'", policy, knownConnectionRefs, requireAllNonEmpty);
                }
            }
        }
        ValidateManagedPropertyExpressions(exec, pathProps, taskLabel, policy, dnsResolver, knownConnectionRefs);
    }

    private static void ValidateManagedPropertyExpressions(
        object target,
        string[] propNames,
        string taskLabel,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver,
        HashSet<string> knownConnectionRefs)
    {
        for (var i = 0; i < propNames.Length; i++)
        {
            var propName = propNames[i];
            var expr = TryGetDtsExpression(target, propName);
            if (string.IsNullOrWhiteSpace(expr)) continue;
            ValidateSingleTaskExpression(propName, expr!, taskLabel, policy, dnsResolver, knownConnectionRefs, requireLiteralFileCheck: false);
        }
    }

    private static void ValidateTaskLiteralPathAttributes(
        XmlNode node,
        string[] attrNames,
        string taskLabel,
        RemoteHostPolicyOptions policy,
        HashSet<string> knownConnectionRefs,
        bool requireAllNonEmpty = false)
    {
        for (var i = 0; i < attrNames.Length; i++)
        {
            var val = GetChildOrAttrOrDtsProperty(node, attrNames[i]);
            if (string.IsNullOrWhiteSpace(val)) continue;
            ValidateTaskPathValue(val!, $"{taskLabel} {attrNames[i]}", policy, knownConnectionRefs, requireAllNonEmpty);
        }
    }

    private static void ValidateTaskPathValue(
        string val,
        string label,
        RemoteHostPolicyOptions policy,
        HashSet<string> knownConnectionRefs,
        bool requireAllNonEmpty)
    {
        var trimmed = val.Trim();
        if (trimmed.Length == 0) return;

        if (requireAllNonEmpty || LooksLikeFileSystemPath(trimmed))
        {
            ValidateRequiredPolicyFilePath(trimmed, label, policy);
            return;
        }

        if (policy.EnforceFilePaths && !IsKnownConnectionReference(trimmed, knownConnectionRefs))
        {
            ValidateRequiredPolicyFilePath(trimmed, label, policy);
        }
    }

    private static void ValidateTaskPropertyExpressions(
        XmlNodeList? propExprs,
        string[] propNames,
        string taskLabel,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver,
        HashSet<string> knownConnectionRefs,
        bool requireLiteralFileCheck)
    {
        if (propExprs is null) return;
        foreach (XmlNode expr in propExprs)
        {
            var propName = GetAttributeLocalIgnoreCase(expr, "Name");
            if (string.IsNullOrWhiteSpace(propName)) continue;
            var matched = false;
            for (var i = 0; i < propNames.Length; i++)
            {
                if (string.Equals(propName, propNames[i], StringComparison.OrdinalIgnoreCase))
                {
                    matched = true;
                    break;
                }
            }
            if (!matched) continue;
            var exprText = expr.InnerText;
            if (string.IsNullOrWhiteSpace(exprText)) continue;
            ValidateSingleTaskExpression(propName!, exprText, taskLabel, policy, dnsResolver, knownConnectionRefs, requireLiteralFileCheck);
        }
    }

    private static void ValidateSingleTaskExpression(
        string propName,
        string exprText,
        string taskLabel,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver,
        HashSet<string> knownConnectionRefs,
        bool requireLiteralFileCheck)
    {
        var literal = TryExtractSimpleStringLiteral(exprText);
        if (!string.IsNullOrWhiteSpace(literal))
        {
            if (string.Equals(propName, "FileSpec", StringComparison.OrdinalIgnoreCase))
            {
                ValidateForEachFileSettings(folder: null, fileSpec: literal, policy);
                return;
            }
            if (string.Equals(propName, "WSDLFile", StringComparison.OrdinalIgnoreCase))
            {
                ValidateUrlOrFilePath(literal!, $"{taskLabel} '{propName}' expression", policy, dnsResolver);
                return;
            }
            if (string.Equals(propName, "RemotePath", StringComparison.OrdinalIgnoreCase))
            {
                if (IsUncPath(literal!))
                    ValidateRequiredPolicyFilePath(literal!, $"{taskLabel} '{propName}' expression", policy);
                return;
            }
            if (IsNetworkTaskPropertyName(propName))
            {
                if (LooksLikeNetworkUri(literal!.Trim()))
                    ValidateUrlOrFilePath(literal!, $"{taskLabel} '{propName}' expression", policy, dnsResolver);
                else if (LooksLikeFileSystemPath(literal!))
                    ValidateRequiredPolicyFilePath(literal!, $"{taskLabel} '{propName}' expression", policy);
                return;
            }
            ValidateTaskPathValue(literal!, $"{taskLabel} '{propName}' expression", policy, knownConnectionRefs, requireLiteralFileCheck);
            return;
        }

        // Dynamic / un-evaluable network/SSRF expressions MUST be blocked whenever network/SSRF policy is active,
        // even when AllowUnrestrictedFilePaths=true!
        if (IsNetworkTaskPropertyName(propName) && HasNetworkPolicy(policy))
        {
            throw new RequestException(
                "SSRF_BLOCKED",
                $"Dynamic or un-evaluable {taskLabel} '{propName}' expression is blocked when remote host SSRF policy is active.");
        }

        if (policy.EnforceFilePaths)
        {
            throw new RequestException(
                "POLICY_PATH_DENIED",
                $"Dynamic or un-evaluable {taskLabel} '{propName}' expression is blocked when remote host file policy is active.");
        }

        if (HasNetworkPolicy(policy))
        {
            throw new RequestException(
                "SSRF_BLOCKED",
                $"Dynamic or un-evaluable {taskLabel} '{propName}' expression is blocked when remote host SSRF policy is active.");
        }
    }

    private static bool IsNetworkTaskPropertyName(string propName) =>
        string.Equals(propName, "WSDLFile", StringComparison.OrdinalIgnoreCase)
        || string.Equals(propName, "HttpConnectionName", StringComparison.OrdinalIgnoreCase)
        || string.Equals(propName, "WmiConnectionName", StringComparison.OrdinalIgnoreCase)
        || string.Equals(propName, "RemotePath", StringComparison.OrdinalIgnoreCase)
        || string.Equals(propName, "ConnectionName", StringComparison.OrdinalIgnoreCase)
        || string.Equals(propName, "Connection", StringComparison.OrdinalIgnoreCase)
        || string.Equals(propName, "SourceConnectionName", StringComparison.OrdinalIgnoreCase);

    private static void ValidateExecutePackageTarget(string? packageName, string? location, bool useProjectReference, RemoteHostPolicyOptions policy)
    {
        if (string.IsNullOrWhiteSpace(packageName)) return;
        var trimmed = packageName!.Trim();
        if (useProjectReference)
        {
            // Project references must stay confined to sibling .dtsx entry names (no traversal, drive, or UNC).
            if (LooksLikeFileSystemPath(trimmed) || trimmed.Contains("..") || trimmed.IndexOf('\\') >= 0 || trimmed.IndexOf('/') >= 0 || trimmed.IndexOf(':') >= 0)
            {
                throw new RequestException(
                    "POLICY_PATH_DENIED",
                    $"Execute Package Task project reference '{trimmed}' contains forbidden path traversal or external path characters.");
            }
            return;
        }

        var isFileSystem = string.IsNullOrWhiteSpace(location)
            || location!.IndexOf("File", StringComparison.OrdinalIgnoreCase) >= 0
            || LooksLikeFileSystemPath(trimmed);
        if (isFileSystem)
        {
            ValidateRequiredPolicyFilePath(trimmed, "Execute Package Task PackageName", policy);
        }
    }

    private static void ValidateForEachFileSettings(string? folder, string? fileSpec, RemoteHostPolicyOptions policy)
    {
        if (!string.IsNullOrWhiteSpace(folder))
        {
            ValidateRequiredPolicyFilePath(folder!, "ForEach File Enumerator Directory", policy);
        }
        if (!string.IsNullOrWhiteSpace(fileSpec))
        {
            var spec = fileSpec!.Trim();
            if (spec.Contains("..") || spec.IndexOf('\\') >= 0 || spec.IndexOf('/') >= 0 || spec.IndexOf(':') >= 0 || HasForbiddenDevicePathOrAds(spec))
            {
                throw new RequestException(
                    "POLICY_PATH_DENIED",
                    $"ForEach File Enumerator FileSpec '{spec}' contains forbidden path traversal or rooted segments.");
            }
        }
    }

    private static void ValidateUrlOrFilePath(
        string value,
        string label,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver)
    {
        var trimmed = value.Trim();
        if (trimmed.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
            || trimmed.StartsWith("https://", StringComparison.OrdinalIgnoreCase)
            || trimmed.StartsWith("ftp://", StringComparison.OrdinalIgnoreCase)
            || trimmed.StartsWith("ftps://", StringComparison.OrdinalIgnoreCase)
            || trimmed.StartsWith("sftp://", StringComparison.OrdinalIgnoreCase))
        {
            ValidateUriTargetSync(trimmed, label, policy, dnsResolver);
            return;
        }
        if (trimmed.StartsWith("file://", StringComparison.OrdinalIgnoreCase))
        {
            if (Uri.TryCreate(trimmed, UriKind.Absolute, out var fileUri) && !string.IsNullOrWhiteSpace(fileUri.LocalPath))
            {
                if (fileUri.IsUnc || !string.IsNullOrWhiteSpace(fileUri.DnsSafeHost))
                {
                    if (!string.IsNullOrWhiteSpace(fileUri.DnsSafeHost))
                        ValidateTargetHostSync(fileUri.DnsSafeHost, label, policy, dnsResolver);
                }
                ValidateRequiredPolicyFilePath(fileUri.LocalPath, label, policy);
                return;
            }
            throw new RequestException("POLICY_PATH_DENIED", $"{label} contains an invalid file:// URI.");
        }
        ValidateRequiredPolicyFilePath(trimmed, label, policy);
    }

    private static void ValidateRequiredPolicyFilePath(string path, string label, RemoteHostPolicyOptions policy)
    {
        if (!TryValidatePolicyFilePath(path, policy, out _, out var errCode, out var reason))
        {
            throw new RequestException(
                errCode ?? "POLICY_PATH_DENIED",
                $"{label} path denied by remote host policy: {reason}");
        }
    }

    private static string? GetChildOrAttrValue(XmlNode node, string name)
    {
        var attr = GetAttributeLocal(node, name);
        if (!string.IsNullOrWhiteSpace(attr)) return attr;
        var child = node.SelectSingleNode($"./*[local-name()='{name}']");
        return child?.InnerText?.Trim();
    }

    private static readonly string[] ConnectionEndpointProperties =
    {
        "ConnectionString",
        "ServerName",
        "ServerURL",
        "ServerUrl",
        "SmtpServer",
        "URL",
        "ProxyURL",
        "ProxyUrl",
        "ProxyServer",
        "Service Document Url",
        "DataSource",
        "Server"
    };

    private static bool IsConnectionEndpointPropertyName(string? propName)
    {
        if (string.IsNullOrWhiteSpace(propName)) return false;
        for (var i = 0; i < ConnectionEndpointProperties.Length; i++)
        {
            if (string.Equals(propName, ConnectionEndpointProperties[i], StringComparison.OrdinalIgnoreCase))
                return true;
        }
        return false;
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

    private static bool IsFileSystemTaskTypeName(string? value) =>
        !string.IsNullOrWhiteSpace(value) && value!.IndexOf("FileSystemTask", StringComparison.OrdinalIgnoreCase) >= 0;

    private static bool IsScriptTaskTypeName(string? value) =>
        !string.IsNullOrWhiteSpace(value) && value!.IndexOf("ScriptTask", StringComparison.OrdinalIgnoreCase) >= 0;

    private static bool IsScriptComponentTypeName(string? value) =>
        !string.IsNullOrWhiteSpace(value)
        && (value!.IndexOf("ScriptComponent", StringComparison.OrdinalIgnoreCase) >= 0
            || value.IndexOf("4F885D04-B578-47B7-94A0-DE9C7DA25EE2", StringComparison.OrdinalIgnoreCase) >= 0);

    private static bool IsExecutePackageTaskTypeName(string? value) =>
        !string.IsNullOrWhiteSpace(value) && value!.IndexOf("ExecutePackage", StringComparison.OrdinalIgnoreCase) >= 0;

    private static bool IsForEachFileEnumeratorTypeName(string? value) =>
        !string.IsNullOrWhiteSpace(value) && value!.IndexOf("ForEachFileEnumerator", StringComparison.OrdinalIgnoreCase) >= 0;

    private static bool IsXmlTaskTypeName(string? value) =>
        !string.IsNullOrWhiteSpace(value) && value!.IndexOf("XMLTask", StringComparison.OrdinalIgnoreCase) >= 0;

    private static bool IsBulkInsertTaskTypeName(string? value) =>
        !string.IsNullOrWhiteSpace(value) && value!.IndexOf("BulkInsertTask", StringComparison.OrdinalIgnoreCase) >= 0;

    private static bool IsFtpTaskTypeName(string? value) =>
        !string.IsNullOrWhiteSpace(value) && value!.IndexOf("FtpTask", StringComparison.OrdinalIgnoreCase) >= 0;

    private static bool IsWebServiceTaskTypeName(string? value) =>
        !string.IsNullOrWhiteSpace(value) && value!.IndexOf("WebServiceTask", StringComparison.OrdinalIgnoreCase) >= 0;

    private static bool IsWmiTaskTypeName(string? value) =>
        !string.IsNullOrWhiteSpace(value)
        && (value!.IndexOf("WmiDataReaderTask", StringComparison.OrdinalIgnoreCase) >= 0
            || value.IndexOf("WmiEventWatcherTask", StringComparison.OrdinalIgnoreCase) >= 0);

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

    private static void ValidateConnectionManagerObjectDataAttributes(
        string creationName,
        XmlNode? objectData,
        XmlNode? objectDataCm,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver)
    {
        var nodesToInspect = new List<XmlNode>();
        if (objectDataCm is not null)
        {
            nodesToInspect.Add(objectDataCm);
            CollectConnectionChildNodes(objectDataCm, nodesToInspect);
        }
        if (objectData is not null)
        {
            CollectConnectionChildNodes(objectData, nodesToInspect);
        }

        var endpointAttrs = new[]
        {
            "ServerURL", "URL", "ProxyURL", "ServiceDocumentUrl", "ServiceUrl", "Endpoint", "BaseUrl",
            "ServerName", "SmtpServer", "ProxyServer", "Server", "DataSource", "Host", "HostName"
        };
        var fileAttrs = new[] { "FileDsn", "SaveFile", "FileName" };

        var seenNodes = new HashSet<XmlNode>();
        for (var n = 0; n < nodesToInspect.Count; n++)
        {
            var node = nodesToInspect[n];
            if (!seenNodes.Add(node)) continue;

            // Inspect ConnectionString on nested <HttpConnection>/<FtpConnection>/<SmtpConnection>/<WmiConnection> elements too.
            if (!ReferenceEquals(node, objectDataCm))
            {
                var nestedConnStr = GetAttributeOrDtsProperty(node, "ConnectionString");
                if (!string.IsNullOrWhiteSpace(nestedConnStr))
                {
                    ValidateConnectionManagerForPolicy(creationName, nestedConnStr!, policy, dnsResolver);
                }
            }

            for (var a = 0; a < endpointAttrs.Length; a++)
            {
                var attrName = endpointAttrs[a];
                var val = GetAttributeOrDtsProperty(node, attrName);
                if (!string.IsNullOrWhiteSpace(val))
                {
                    ValidateConnectionEndpointPropertyValue(creationName, attrName, val!, policy, dnsResolver);
                }
            }

            for (var f = 0; f < fileAttrs.Length; f++)
            {
                var attrName = fileAttrs[f];
                var val = GetAttributeOrDtsProperty(node, attrName);
                if (!string.IsNullOrWhiteSpace(val))
                {
                    ValidateRequiredPolicyFilePath(val!, $"{creationName} {attrName}", policy);
                }
            }
        }
    }

    private static void CollectConnectionChildNodes(XmlNode parent, List<XmlNode> output)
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
                CollectConnectionChildNodes(child, output);
            }
        }
    }

    private static void ValidateConnectionEndpointPropertyValue(
        string creationName,
        string propName,
        string value,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver)
    {
        var trimmed = value.Trim();
        if (trimmed.Length == 0) return;

        if (LooksLikeNetworkUri(trimmed))
        {
            ValidateUrlOrFilePath(trimmed, $"{creationName} {propName}", policy, dnsResolver);
            return;
        }

        if (!IsWmiConnectionCreationName(creationName)
            && (IsUncPath(trimmed) || (trimmed.Length >= 2 && char.IsLetter(trimmed[0]) && trimmed[1] == ':')))
        {
            ValidateRequiredPolicyFilePath(trimmed, $"{creationName} {propName}", policy);
            if (trimmed.Length >= 2 && char.IsLetter(trimmed[0]) && trimmed[1] == ':')
                return;
        }

        if (TryExtractSqlOrNetworkHost(trimmed, out var host, out _))
        {
            ValidateTargetHostSync(host, $"{creationName} {propName}", policy, dnsResolver);
            return;
        }

        if (string.Equals(propName, "ServerURL", StringComparison.OrdinalIgnoreCase)
            || string.Equals(propName, "URL", StringComparison.OrdinalIgnoreCase)
            || string.Equals(propName, "ProxyURL", StringComparison.OrdinalIgnoreCase))
        {
            ValidateUrlOrFilePath(trimmed, $"{creationName} {propName}", policy, dnsResolver);
        }
    }

    internal static readonly string[] FileBackedConnectionFilePathKeys =
    {
        "Data Source", "DataSource", "DBQ", "File Name", "FileName",
        "AttachDbFilename", "Initial File Name", "FILEDSN", "SAVEFILE"
    };

    internal static readonly string[] EmbeddedConnectionFilePathKeys =
    {
        "DBQ", "File Name", "FileName", "AttachDbFilename", "Initial File Name", "FILEDSN", "SAVEFILE"
    };

    internal static readonly string[] ConnectionUrlKeys =
    {
        "ServerURL", "URL", "Uri", "Endpoint", "BaseUrl",
        "ServiceUrl", "Service Document Url", "ServiceDocumentUrl", "ProxyURL"
    };

    internal static readonly string[] FileBackedSecondaryHostKeys =
    {
        "Server", "Address", "Addr", "Network Address", "Host", "HostName",
        "ServerName", "SmtpServer", "SqlServerName", "Failover Partner",
        "FailoverPartner", "MirrorServer", "ProxyServer", "ProxyHost"
    };

    internal static readonly string[] ConnectionHostKeys =
    {
        "Data Source", "DataSource", "Server", "Address", "Addr", "Network Address",
        "Host", "HostName", "ServerName", "SmtpServer", "SqlServerName",
        "Failover Partner", "FailoverPartner", "MirrorServer", "ProxyServer", "ProxyHost"
    };

    internal static void ValidateConnectionManagerForPolicy(
        string creationName,
        string rawConnStr,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver = null)
    {
        if (!policy.RemoteHostPolicyActive) return;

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

        var isFileOnlyProvider = IsFileOnlyOleDbProvider(upper, rawConnStr);
        if (isFileOnlyProvider)
        {
            // H1: Validate EVERY occurrence of canonical file-backed connection path keys!
            var filePaths = ExtractAllConnectionStringValues(rawConnStr, FileBackedConnectionFilePathKeys);
            for (var i = 0; i < filePaths.Count; i++)
            {
                if (!TryValidatePolicyFilePath(filePaths[i], policy, out _, out var errCode, out var reason))
                    throw new RequestException(errCode ?? "POLICY_PATH_DENIED", $"File-backed OLE DB/Excel connection path denied by remote host policy: {reason}");
            }
            // Fall through so any mixed URL/host attributes (e.g., Failover Partner / ServerName / ProxyURL) are also checked!
        }

        // C-15: Enforce target-host/UNC/SSRF validation across ALL network connection managers
        // (HTTP, SMTP, FTP, OLEDB, ADO.NET, ODBC, MSOLAP, ODATA, SMOServer, WMI, etc.).
        var trimmed = rawConnStr.Trim();
        var isWmi = IsWmiConnectionCreationName(upper);

        // 1. Validate any embedded file-path attributes in non-file-only connection strings (e.g. AttachDbFilename, DBQ, ODBC FILEDSN/SAVEFILE).
        if (!isFileOnlyProvider)
        {
            var extraFiles = ExtractAllConnectionStringValues(rawConnStr, EmbeddedConnectionFilePathKeys);
            for (var i = 0; i < extraFiles.Count; i++)
            {
                ValidateRequiredPolicyFilePath(extraFiles[i], $"{upper} connection file path", policy);
            }
        }

        // 2. Validate URL attributes or raw URL connection strings (HTTP, ODATA, REST, etc.).
        var urlVals = ExtractAllConnectionStringValues(rawConnStr, ConnectionUrlKeys);
        for (var i = 0; i < urlVals.Count; i++)
        {
            ValidateUrlOrFilePath(urlVals[i], $"{upper} connection URL", policy, dnsResolver);
        }
        if (urlVals.Count == 0 && LooksLikeNetworkUri(trimmed))
        {
            ValidateUrlOrFilePath(trimmed, $"{upper} connection URL", policy, dnsResolver);
            return;
        }

        // 3. Validate host/server attributes across OLEDB, ADO.NET, ODBC, SMTP, FTP, MSOLAP, SMOServer, WMI, etc.
        var hostKeys = isFileOnlyProvider ? FileBackedSecondaryHostKeys : ConnectionHostKeys;
        var hostVals = ExtractAllConnectionStringValues(rawConnStr, hostKeys);
        for (var i = 0; i < hostVals.Count; i++)
        {
            var rawHost = hostVals[i];
            if (LooksLikeNetworkUri(rawHost))
            {
                ValidateUrlOrFilePath(rawHost, $"{upper} connection endpoint", policy, dnsResolver);
                continue;
            }
            if (!isWmi && (HasForbiddenDevicePathOrControlChars(rawHost) || (rawHost.Length >= 2 && char.IsLetter(rawHost[0]) && rawHost[1] == ':')))
            {
                ValidateRequiredPolicyFilePath(rawHost, $"{upper} connection file path", policy);
                continue;
            }
            if (!isWmi && IsUncPath(rawHost) && HasUncShareComponent(rawHost))
            {
                ValidateRequiredPolicyFilePath(rawHost, $"{upper} UNC target", policy);
            }
            if (TryExtractSqlOrNetworkHost(rawHost, out var host, out _))
            {
                ValidateTargetHostSync(host, $"{upper} connection target", policy, dnsResolver);
            }
        }

        // 4. Bare host/endpoint for SMTP/FTP/HTTP/WMI when ConnectionString has no '=' key/value pairs.
        if (hostVals.Count == 0 && urlVals.Count == 0 && trimmed.IndexOf('=') < 0
            && (upper == "SMTP" || upper.StartsWith("SMTP:", StringComparison.Ordinal)
                || upper == "FTP" || upper.StartsWith("FTP:", StringComparison.Ordinal)
                || upper == "HTTP" || upper.StartsWith("HTTP:", StringComparison.Ordinal)
                || upper == "MSOLAP" || upper.StartsWith("MSOLAP:", StringComparison.Ordinal)
                || isWmi))
        {
            if (TryExtractSqlOrNetworkHost(trimmed, out var bareHost, out _))
            {
                ValidateTargetHostSync(bareHost, $"{upper} connection target", policy, dnsResolver);
            }
        }
    }

    private static bool IsWmiConnectionCreationName(string upperCreationName) =>
        upperCreationName == "WMI" || upperCreationName.StartsWith("WMI:", StringComparison.Ordinal);

    internal static bool LooksLikeNetworkUri(string value) =>
        value.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
        || value.StartsWith("https://", StringComparison.OrdinalIgnoreCase)
        || value.StartsWith("ftp://", StringComparison.OrdinalIgnoreCase)
        || value.StartsWith("ftps://", StringComparison.OrdinalIgnoreCase)
        || value.StartsWith("sftp://", StringComparison.OrdinalIgnoreCase)
        || value.StartsWith("file://", StringComparison.OrdinalIgnoreCase);

    internal static bool HasUncShareComponent(string uncPath)
    {
        if (uncPath.Length <= 3) return false;
        var rest = uncPath.Substring(2);
        var sep = rest.IndexOfAny(new[] { '\\', '/' });
        return sep > 0 && sep + 1 < rest.Length;
    }

    private static void ValidateUriTargetSync(
        string rawUrl,
        string label,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver)
    {
        if (!Uri.TryCreate(rawUrl, UriKind.Absolute, out var uri) || string.IsNullOrWhiteSpace(uri.Host))
        {
            throw new RequestException("SSRF_BLOCKED", $"{label} contains an invalid or unparseable URI.");
        }
        ValidateTargetHostSync(uri.Host, label, policy, dnsResolver);
    }

    private static void ValidateTargetHostSync(
        string host,
        string label,
        RemoteHostPolicyOptions policy,
        Func<string, Task<IPAddress[]>>? dnsResolver)
    {
        var result = ResolveAndValidateTargetAsync(host, policy, dnsResolver, CancellationToken.None).GetAwaiter().GetResult();
        if (!result.Allowed)
        {
            throw new RequestException(
                result.ErrorCode ?? "SSRF_BLOCKED",
                $"{label} blocked by remote host policy: {result.ErrorMessage}");
        }
    }

    private static bool IsExecuteProcessTypeName(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return false;
        return value!.IndexOf("ExecuteProcess", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    internal static bool LooksLikeFileSystemPath(string value)
    {
        var trimmed = (value ?? string.Empty).Trim();
        if (trimmed.Length == 0) return false;
        if (HasForbiddenDevicePathOrAds(trimmed)) return true;
        if (trimmed.StartsWith(@"\", StringComparison.Ordinal) || trimmed.StartsWith("/", StringComparison.Ordinal))
            return true;
        if (trimmed.Length >= 2 && char.IsLetter(trimmed[0]) && trimmed[1] == ':')
            return true;
        if (trimmed.IndexOf('\\') >= 0 || trimmed.IndexOf('/') >= 0)
            return true;
        if (trimmed == "." || trimmed == ".." || trimmed.Contains(".."))
            return true;
        return false;
    }

    private static bool IsFullyQualifiedAbsolutePath(string path)
    {
        if (string.IsNullOrEmpty(path) || path.Length < 3) return false;
        if (path.StartsWith(@"\\", StringComparison.Ordinal) || path.StartsWith("//", StringComparison.Ordinal))
            return true;
        return char.IsLetter(path[0]) && path[1] == ':' && (path[2] == '\\' || path[2] == '/');
    }

    private static bool HasNetworkPolicy(RemoteHostPolicyOptions policy) =>
        policy.RemoteHostPolicyActive && (!policy.AllowPrivateTargets || policy.BlockedTargetHosts.Count > 0);

    private static void DenyVariableSourcedPath(string label, RemoteHostPolicyOptions policy)
    {
        if (policy.EnforceFilePaths)
        {
            throw new RequestException(
                "POLICY_PATH_DENIED",
                $"{label} with variable-sourced path is blocked when remote host file policy is active.");
        }
        if (HasNetworkPolicy(policy))
        {
            throw new RequestException(
                "SSRF_BLOCKED",
                $"{label} with variable-sourced path is blocked when remote host SSRF policy is active.");
        }
    }

    private static bool IsTruthyFlag(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return false;
        var v = value!.Trim();
        return string.Equals(v, "True", StringComparison.OrdinalIgnoreCase)
            || string.Equals(v, "1", StringComparison.Ordinal)
            || string.Equals(v, "-1", StringComparison.Ordinal);
    }

    private static bool IsTruthyObj(object? value)
    {
        if (value is null) return false;
        if (value is bool b) return b;
        return IsTruthyFlag(value.ToString());
    }

    private static bool HasVariableTypeAttribute(XmlNode node, params string[] typeAttrNames)
    {
        for (var i = 0; i < typeAttrNames.Length; i++)
        {
            if (string.Equals(GetChildOrAttrOrDtsProperty(node, typeAttrNames[i]), "Variable", StringComparison.OrdinalIgnoreCase))
                return true;
        }
        if (node.Attributes is not null)
        {
            foreach (XmlAttribute attr in node.Attributes)
            {
                if (attr.LocalName.EndsWith("Type", StringComparison.OrdinalIgnoreCase)
                    && string.Equals(attr.Value?.Trim(), "Variable", StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
        }
        return false;
    }

    private static bool ContainsOpaqueEncryptedPackageContent(XmlDocument doc)
    {
        if (doc.DocumentElement is not null
            && string.Equals(doc.DocumentElement.LocalName, "EncryptedData", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        var encNodes = doc.SelectNodes("//*[local-name()='EncryptedData']");
        if (encNodes is not null)
        {
            foreach (XmlNode enc in encNodes)
            {
                var parent = enc.ParentNode;
                if (parent is null) return true;
                var parentLocal = parent.LocalName;
                // Encrypted Executable, ObjectData, or ConnectionManager hides tasks or endpoints from static XML policy inspection.
                if (string.Equals(parentLocal, "Executable", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(parentLocal, "ObjectData", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(parentLocal, "ConnectionManager", StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
        }
        return false;
    }

    private static void ValidateGatedExecutableTypeNames(string? creationName, string? execType, RemoteHostPolicyOptions policy)
    {
        if (!policy.AllowExecuteProcess
            && (IsExecuteProcessTypeName(creationName) || IsExecuteProcessTypeName(execType)))
        {
            throw new RequestException(
                "POLICY_TASK_DENIED",
                "Execute Process Task is disabled by remote host policy (allowExecuteProcess=false).");
        }
        if (!policy.AllowScriptTasks
            && (IsScriptTaskTypeName(creationName) || IsScriptTaskTypeName(execType)))
        {
            throw new RequestException(
                "POLICY_TASK_DENIED",
                "Script Task is disabled by remote host policy (allowScriptTasks=false).");
        }
    }

    private static void AddKnownConnectionRef(HashSet<string> set, string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return;
        set.Add(value!.Trim());
    }

    private static bool IsKnownConnectionReference(string trimmed, HashSet<string> knownConnectionRefs)
    {
        if (knownConnectionRefs.Contains(trimmed))
            return true;
        if (Guid.TryParse(trimmed, out _))
            return true;
        return false;
    }

    private static string? GetAttributeLocalIgnoreCase(XmlNode? node, string localName)
    {
        if (node?.Attributes is null) return null;
        foreach (XmlAttribute attr in node.Attributes)
        {
            if (string.Equals(attr.LocalName, localName, StringComparison.OrdinalIgnoreCase))
                return attr.Value;
        }
        return null;
    }

    private static string? GetAttributeOrDtsProperty(XmlNode? node, string name)
    {
        if (node is null) return null;
        var attr = GetAttributeLocalIgnoreCase(node, name);
        if (!string.IsNullOrWhiteSpace(attr)) return attr;
        foreach (XmlNode child in node.ChildNodes)
        {
            if (!string.Equals(child.LocalName, "Property", StringComparison.OrdinalIgnoreCase))
                continue;
            var propName = GetAttributeLocalIgnoreCase(child, "Name");
            if (string.Equals(propName, name, StringComparison.OrdinalIgnoreCase))
            {
                var text = child.InnerText?.Trim();
                if (!string.IsNullOrWhiteSpace(text))
                    return text;
            }
        }
        return null;
    }

    private static string? GetChildOrAttrOrDtsProperty(XmlNode? node, string name)
    {
        if (node is null) return null;
        var val = GetAttributeOrDtsProperty(node, name);
        if (!string.IsNullOrWhiteSpace(val)) return val;
        foreach (XmlNode child in node.ChildNodes)
        {
            if (string.Equals(child.LocalName, name, StringComparison.OrdinalIgnoreCase))
            {
                var text = child.InnerText?.Trim();
                if (!string.IsNullOrWhiteSpace(text))
                    return text;
            }
        }
        return null;
    }

    private static object? TryGetPropertyIgnoreCase(object target, string name)
    {
        try
        {
            var type = target.GetType();
            var prop = type.GetProperty(name, BindingFlags.Public | BindingFlags.Instance | BindingFlags.IgnoreCase);
            if (prop is not null && prop.GetIndexParameters().Length == 0)
                return prop.GetValue(target);
        }
        catch
        {
        }
        return DtsPipelineComReflector.ReadProperty(target, name);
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

    internal static bool HasForbiddenDevicePathOrControlChars(string value)
    {
        for (var i = 0; i < value.Length; i++)
        {
            var ch = value[i];
            if (ch == '\0' || char.IsControl(ch)) return true;
        }
        return value.StartsWith(@"\\?\", StringComparison.Ordinal)
            || value.StartsWith(@"\\.\", StringComparison.Ordinal)
            || value.StartsWith(@"\??\", StringComparison.Ordinal)
            || value.StartsWith("/??/", StringComparison.Ordinal)
            || value.StartsWith("//?/", StringComparison.Ordinal)
            || value.StartsWith("//./", StringComparison.Ordinal)
            || value.StartsWith(@"\/", StringComparison.Ordinal)
            || value.StartsWith(@"/\", StringComparison.Ordinal);
    }

    public static bool HasForbiddenDevicePathOrAds(string path)
    {
        if (HasForbiddenDevicePathOrControlChars(path)) return true;
        for (var i = 0; i < path.Length; i++)
        {
            if (path[i] == ':' && !(i == 1 && char.IsLetter(path[0]))) return true;
        }
        return false;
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
