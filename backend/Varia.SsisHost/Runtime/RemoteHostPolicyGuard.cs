using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Net.Sockets;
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
/// Enforces TOCTOU-free single-DNS SSRF blocking (unwrapping IPv4-mapped IPv6, blocking link-local
/// 169.254.0.0/16, fe80::/10, fd00:ec2::254, ULA/private/loopback unless permitted) and canonical
/// AllowedRoots path containment with Win32 GetFinalPathNameByHandleW symlink/junction resolution.
/// </summary>
internal static class RemoteHostPolicyGuard
{
    private static readonly IPAddress AwsIpv6Metadata = IPAddress.Parse("fd00:ec2::254");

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
            var normalized = UnwrapIpv4Mapped(raw);
            if (!IsAddressAllowed(normalized, policy, out var reason))
            {
                return new TargetResolutionResult(false, null, "SSRF_BLOCKED", reason);
            }
            selected ??= normalized;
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
        var ip = UnwrapIpv4Mapped(address);

        if (IsHostnameBlocked(ip.ToString(), policy.BlockedTargetHosts))
        {
            denialReason = $"Target IP '{ip}' is blocked by remote host policy.";
            return false;
        }

        if (ip.AddressFamily == AddressFamily.InterNetwork)
        {
            var bytes = ip.GetAddressBytes();
            var b0 = bytes[0];
            var b1 = bytes[1];

            // Unconditionally block link-local / cloud metadata (169.254.0.0/16), unspecified (0.0.0.0/8),
            // multicast (224.0.0.0/4), and broadcast (255.255.255.255).
            if (b0 == 169 && b1 == 254)
            {
                denialReason = $"Target IP '{ip}' is in link-local/metadata range 169.254.0.0/16 (blocked by SSRF policy).";
                return false;
            }
            if (b0 == 0 || b0 >= 224)
            {
                denialReason = $"Target IP '{ip}' is in a reserved/unspecified/multicast range (blocked by SSRF policy).";
                return false;
            }

            if (!policy.AllowPrivateTargets)
            {
                // Loopback 127.0.0.0/8
                if (b0 == 127)
                {
                    denialReason = $"Target IP '{ip}' is loopback (blocked unless allowPrivateTargetHosts=true).";
                    return false;
                }
                // RFC1918: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16; CGNAT: 100.64.0.0/10
                if (b0 == 10
                    || (b0 == 172 && b1 >= 16 && b1 <= 31)
                    || (b0 == 192 && b1 == 168)
                    || (b0 == 100 && b1 >= 64 && b1 <= 127))
                {
                    denialReason = $"Target IP '{ip}' is private/internal (blocked unless allowPrivateTargetHosts=true).";
                    return false;
                }
            }

            return true;
        }

        if (ip.AddressFamily == AddressFamily.InterNetworkV6)
        {
            var bytes = ip.GetAddressBytes();

            // Unconditionally block IPv6 link-local (fe80::/10), AWS IPv6 metadata (fd00:ec2::254),
            // unspecified (::), and multicast (ff00::/8).
            if (ip.Equals(AwsIpv6Metadata))
            {
                denialReason = "Target IP 'fd00:ec2::254' is AWS IPv6 metadata (blocked by SSRF policy).";
                return false;
            }
            if (bytes[0] == 0xFE && (bytes[1] & 0xC0) == 0x80)
            {
                denialReason = $"Target IP '{ip}' is in IPv6 link-local range fe80::/10 (blocked by SSRF policy).";
                return false;
            }
            if (ip.Equals(IPAddress.IPv6None) || bytes[0] == 0xFF)
            {
                denialReason = $"Target IP '{ip}' is unspecified or multicast IPv6 (blocked by SSRF policy).";
                return false;
            }

            if (!policy.AllowPrivateTargets)
            {
                if (IPAddress.IsLoopback(ip))
                {
                    denialReason = $"Target IP '{ip}' is IPv6 loopback (blocked unless allowPrivateTargetHosts=true).";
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
            denialReason = $"Path is invalid: {ex.Message}";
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
            var nodes = doc.SelectNodes("//*[@*[local-name()='CreationName']]");
            if (nodes is not null)
            {
                foreach (XmlNode node in nodes)
                {
                    var creationName = GetAttributeLocal(node, "CreationName");
                    if (!string.IsNullOrEmpty(creationName)
                        && creationName!.IndexOf("ExecuteProcessTask", StringComparison.OrdinalIgnoreCase) >= 0)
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
                    var isFileLike = creationName == "FILE"
                        || creationName == "FLATFILE"
                        || creationName == "MULTIFILE"
                        || creationName == "EXCEL"
                        || creationName.StartsWith("FILE:", StringComparison.Ordinal)
                        || creationName.StartsWith("FLATFILE:", StringComparison.Ordinal)
                        || creationName.StartsWith("EXCEL:", StringComparison.Ordinal);
                    if (!isFileLike) continue;

                    var objectDataCm = cm.SelectSingleNode(".//*[local-name()='ObjectData']/*[local-name()='ConnectionManager']");
                    var rawConnStr = GetAttributeLocal(objectDataCm, "ConnectionString")
                        ?? GetAttributeLocal(cm, "ConnectionString");
                    if (string.IsNullOrWhiteSpace(rawConnStr)) continue;

                    var candidatePath = creationName.StartsWith("EXCEL", StringComparison.Ordinal)
                        ? ExtractConnectionStringKey(rawConnStr!, "Data Source")
                        : rawConnStr!.Trim();

                    if (string.IsNullOrWhiteSpace(candidatePath)) continue;

                    if (!TryValidateContainedPath(candidatePath!, policy.AllowedRoots, out _, out var reason))
                    {
                        throw new RequestException(
                            "POLICY_PATH_DENIED",
                            $"Package connection path denied by remote host allowedRoots policy: {reason}");
                    }
                }
            }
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
            || path.StartsWith(@"\/", StringComparison.Ordinal)
            || path.StartsWith(@"/\", StringComparison.Ordinal);
    }

    public static string CanonicalizeRealPath(string path)
    {
        var full = Path.GetFullPath(path);
        var pending = new Stack<string>();
        var cursor = full;

        while (!string.IsNullOrEmpty(cursor) && !File.Exists(cursor) && !Directory.Exists(cursor))
        {
            var parent = Path.GetDirectoryName(cursor);
            if (string.IsNullOrEmpty(parent) || string.Equals(parent, cursor, StringComparison.OrdinalIgnoreCase))
                break;
            pending.Push(Path.GetFileName(cursor));
            cursor = parent;
        }

        var resolvedExisting = TryResolveFinalWin32Path(cursor) ?? cursor;
        var combined = resolvedExisting;
        while (pending.Count > 0)
            combined = Path.Combine(combined, pending.Pop());

        return TrimTrailingSeparator(Path.GetFullPath(combined));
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

    private static string? ExtractConnectionStringKey(string connStr, string keyName)
    {
        var parts = connStr.Split(';');
        foreach (var part in parts)
        {
            var eq = part.IndexOf('=');
            if (eq <= 0) continue;
            var k = part.Substring(0, eq).Trim();
            if (string.Equals(k, keyName, StringComparison.OrdinalIgnoreCase))
            {
                return part.Substring(eq + 1).Trim().Trim('"', '\'');
            }
        }
        return null;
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

    private const uint FileShareReadWriteDelete = 0x00000007;
    private const uint OpenExisting = 3;
    private const uint FileFlagBackupSemantics = 0x02000000;
    private const uint VolumeNameDos = 0x0;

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
