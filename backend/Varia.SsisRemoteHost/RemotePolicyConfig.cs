using System.Net;
using System.Runtime.Versioning;
using System.Security.Principal;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Varia.SsisRemoteHost;

public sealed class PolicyValidationException : Exception
{
    public PolicyValidationException(string message) : base(message) { }
}

/// <summary>
/// Declarative JSON policy governing Varia.SsisRemoteHost network binding, execution quotas,
/// filesystem containment (AllowedRoots), and remote host capabilities.
/// </summary>
public sealed class RemotePolicyConfig
{
    public const int DefaultPort = 47921;
    public const int DefaultMaxConcurrentRuns = 2;
    public const int MaxAllowedConcurrentRuns = 16;
    public const int MaxAllowedConcurrentSessions = 32;
    public const long DefaultMaxStagedPayloadBytes = 64L * 1024 * 1024;
    public const long MaxAllowedStagedPayloadBytes = 64L * 1024 * 1024;
    public const int DefaultMaxRunDurationSeconds = 1800;
    public const int MaxAllowedRunDurationSeconds = 86400;
    public const int DefaultIdleTimeoutSeconds = 300;
    public const int MaxAllowedIdleTimeoutSeconds = 86400;

    public const string ModeUserSession = "userSession";
    public const string ModeWindowsService = "windowsService";

    public static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web)
    {
        WriteIndented = true,
        ReadCommentHandling = JsonCommentHandling.Skip,
        AllowTrailingCommas = true
    };

    public string BindAddress { get; set; } = "127.0.0.1";
    public int Port { get; set; } = DefaultPort;
    public string Mode { get; set; } = ModeUserSession;
    public List<string> AllowedRoots { get; set; } = [];
    // Accepts plan alias "allowedFileRoots" in JSON configs and merges into AllowedRoots during validation.
    public List<string>? AllowedFileRoots { get; set; }
    // C-15 (Option A): Empty AllowedRoots fails closed unless explicitly opted out via allowUnrestrictedFilePaths=true.
    public bool AllowUnrestrictedFilePaths { get; set; }
    public int MaxConcurrentRuns { get; set; } = DefaultMaxConcurrentRuns;
    public int? MaxConcurrentSessions { get; set; }
    public long MaxStagedPayloadBytes { get; set; } = DefaultMaxStagedPayloadBytes;
    public int MaxRunDurationSeconds { get; set; } = DefaultMaxRunDurationSeconds;
    public int IdleTimeoutSeconds { get; set; } = DefaultIdleTimeoutSeconds;
    public bool Allow32BitRuntime { get; set; }
    public bool AllowRemoteWinForms { get; set; }
    public bool AllowLanBind { get; set; }
    public bool AllowExecuteProcess { get; set; }
    // C-15: Gate SSIS Script Task and Script Component execution (default false).
    public bool AllowScriptTasks { get; set; }
    public bool AllowPrivateTargetHosts { get; set; }
    public List<string> BlockedTargetHosts { get; set; } = [];
    public string? MappedUserSid { get; set; }
    public Dictionary<string, string>? ClientUserSidMap { get; set; }
    public string? RemoteAppAlias { get; set; }
    public string? RdpHost { get; set; }
    public int RdpPort { get; set; } = 3389;
    public string? SsisHostExecutablePath { get; set; }
    public string? DataDirectory { get; set; }

    public static RemotePolicyConfig LoadFromFile(string path)
    {
        if (string.IsNullOrWhiteSpace(path))
            throw new PolicyValidationException("Policy config path is required.");
        if (!File.Exists(path))
            throw new PolicyValidationException($"Policy config file not found: {path}");
        var text = File.ReadAllText(path);
        return LoadFromJson(text);
    }

    public static RemotePolicyConfig LoadFromJson(string json)
    {
        if (string.IsNullOrWhiteSpace(json))
            throw new PolicyValidationException("Policy JSON cannot be empty.");
        try
        {
            return JsonSerializer.Deserialize<RemotePolicyConfig>(json, JsonOptions)
                ?? throw new PolicyValidationException("Policy JSON deserialized to null.");
        }
        catch (JsonException ex)
        {
            throw new PolicyValidationException($"Invalid policy JSON: {ex.Message}");
        }
    }

    public ValidatedRemotePolicy Validate()
    {
        var rawBind = (BindAddress ?? string.Empty).Trim();
        if (rawBind.Length == 0)
            throw new PolicyValidationException("bindAddress cannot be empty.");

        IPAddress bindIp;
        if (string.Equals(rawBind, "localhost", StringComparison.OrdinalIgnoreCase))
        {
            bindIp = IPAddress.Loopback;
        }
        else if (!IPAddress.TryParse(rawBind, out bindIp!))
        {
            throw new PolicyValidationException($"bindAddress '{rawBind}' is not a valid IP address.");
        }

        if (!IPAddress.IsLoopback(bindIp) && !AllowLanBind)
        {
            throw new PolicyValidationException(
                $"bindAddress '{bindIp}' is non-loopback; set allowLanBind=true explicitly in policy config to bind a LAN interface.");
        }

        if (Port < 0 || Port > 65535)
            throw new PolicyValidationException($"port must be between 0 and 65535 (got {Port}).");

        string normalizedMode;
        if (string.Equals(Mode, ModeUserSession, StringComparison.OrdinalIgnoreCase))
            normalizedMode = ModeUserSession;
        else if (string.Equals(Mode, ModeWindowsService, StringComparison.OrdinalIgnoreCase))
            normalizedMode = ModeWindowsService;
        else
            throw new PolicyValidationException($"mode must be '{ModeUserSession}' or '{ModeWindowsService}' (got '{Mode}').");

        if (MaxConcurrentRuns < 1 || MaxConcurrentRuns > MaxAllowedConcurrentRuns)
            throw new PolicyValidationException($"maxConcurrentRuns must be between 1 and {MaxAllowedConcurrentRuns} (got {MaxConcurrentRuns}).");

        var effectiveMaxSessions = MaxConcurrentSessions ?? Math.Clamp(MaxConcurrentRuns * 2, 4, MaxAllowedConcurrentSessions);
        if (effectiveMaxSessions < 1 || effectiveMaxSessions > MaxAllowedConcurrentSessions)
            throw new PolicyValidationException($"maxConcurrentSessions must be between 1 and {MaxAllowedConcurrentSessions} (got {effectiveMaxSessions}).");

        if (MaxStagedPayloadBytes < 1024 || MaxStagedPayloadBytes > MaxAllowedStagedPayloadBytes)
            throw new PolicyValidationException($"maxStagedPayloadBytes must be between 1024 and {MaxAllowedStagedPayloadBytes} (got {MaxStagedPayloadBytes}).");

        if (MaxRunDurationSeconds < 1 || MaxRunDurationSeconds > MaxAllowedRunDurationSeconds)
            throw new PolicyValidationException($"maxRunDurationSeconds must be between 1 and {MaxAllowedRunDurationSeconds} (got {MaxRunDurationSeconds}).");

        if (IdleTimeoutSeconds < 1 || IdleTimeoutSeconds > MaxAllowedIdleTimeoutSeconds)
            throw new PolicyValidationException($"idleTimeoutSeconds must be between 1 and {MaxAllowedIdleTimeoutSeconds} (got {IdleTimeoutSeconds}).");

        var combinedRoots = new List<string>();
        if (AllowedRoots is not null) combinedRoots.AddRange(AllowedRoots);
        if (AllowedFileRoots is not null) combinedRoots.AddRange(AllowedFileRoots);

        var canonicalRoots = new List<string>(combinedRoots.Count);
        var seenRoots = new HashSet<string>(OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal);
        foreach (var rawRoot in combinedRoots)
        {
            var trimmed = (rawRoot ?? string.Empty).Trim();
            if (trimmed.Length == 0)
                throw new PolicyValidationException("allowedRoots cannot contain empty entries.");
            if (HasForbiddenPathPrefixOrChars(trimmed))
                throw new PolicyValidationException($"allowedRoots entry '{trimmed}' uses a forbidden device path or control character.");
            var canonical = CanonicalizeRealPath(trimmed);
            if (seenRoots.Add(canonical))
                canonicalRoots.Add(canonical);
        }

        var blockedHosts = new List<string>();
        var seenBlocked = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (BlockedTargetHosts is not null)
        {
            foreach (var rawHost in BlockedTargetHosts)
            {
                var trimmed = (rawHost ?? string.Empty).Trim().ToLowerInvariant();
                if (trimmed.Length == 0) continue;
                if (trimmed.Any(c => char.IsControl(c) || char.IsWhiteSpace(c)))
                    throw new PolicyValidationException($"blockedTargetHosts entry '{trimmed}' contains invalid characters.");
                if (seenBlocked.Add(trimmed))
                    blockedHosts.Add(trimmed);
            }
        }

        var mappedSid = string.IsNullOrWhiteSpace(MappedUserSid) ? null : MappedUserSid.Trim();
        if (mappedSid is not null && !IsValidMappedWindowsUserSid(mappedSid))
            throw new PolicyValidationException($"mappedUserSid '{mappedSid}' must be a specific Windows user SID (S-1-5-21-...) and never Everyone, Authenticated Users, or SYSTEM.");

        var normalizedSidMap = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (ClientUserSidMap is not null)
        {
            foreach (var kv in ClientUserSidMap)
            {
                var thumb = PairingService.NormalizeThumbprint(kv.Key);
                var sid = (kv.Value ?? string.Empty).Trim();
                if (thumb.Length != 64)
                    throw new PolicyValidationException($"clientUserSidMap key '{kv.Key}' must be a 64-character SHA-256 client certificate thumbprint.");
                if (!IsValidMappedWindowsUserSid(sid))
                    throw new PolicyValidationException($"clientUserSidMap value '{sid}' must be a specific Windows user SID (S-1-5-21-...).");
                normalizedSidMap[thumb] = sid;
            }
        }

        var remoteAppAlias = string.IsNullOrWhiteSpace(RemoteAppAlias) ? "VariaSsisHost" : RemoteAppAlias.Trim();
        if (remoteAppAlias.Length > 128 || remoteAppAlias.Any(c => char.IsControl(c) || char.IsWhiteSpace(c) || c == '"' || c == '\'' || c == '|'))
            throw new PolicyValidationException($"remoteAppAlias '{remoteAppAlias}' contains forbidden characters.");

        var rdpHost = string.IsNullOrWhiteSpace(RdpHost) ? null : RdpHost.Trim();
        if (rdpHost is not null && (rdpHost.Length > 255 || rdpHost.Any(c => char.IsControl(c) || char.IsWhiteSpace(c))))
            throw new PolicyValidationException($"rdpHost '{rdpHost}' contains forbidden characters.");

        if (RdpPort < 1 || RdpPort > 65535)
            throw new PolicyValidationException($"rdpPort must be between 1 and 65535 (got {RdpPort}).");

        var dataDir = string.IsNullOrWhiteSpace(DataDirectory)
            ? GetDefaultDataDirectory()
            : Path.GetFullPath(DataDirectory.Trim());

        var ssisHostPath = string.IsNullOrWhiteSpace(SsisHostExecutablePath)
            ? ResolveDefaultSsisHostPath()
            : Path.GetFullPath(SsisHostExecutablePath.Trim());

        return new ValidatedRemotePolicy(
            bindIp,
            Port,
            normalizedMode,
            canonicalRoots,
            AllowUnrestrictedFilePaths,
            MaxConcurrentRuns,
            effectiveMaxSessions,
            MaxStagedPayloadBytes,
            MaxRunDurationSeconds,
            IdleTimeoutSeconds,
            Allow32BitRuntime,
            AllowRemoteWinForms,
            AllowLanBind,
            AllowExecuteProcess,
            AllowScriptTasks,
            AllowPrivateTargetHosts,
            blockedHosts,
            mappedSid,
            normalizedSidMap,
            remoteAppAlias,
            rdpHost,
            RdpPort,
            ssisHostPath,
            dataDir);
    }

    public static string GetDefaultDataDirectory()
    {
        if (OperatingSystem.IsWindows())
        {
            var localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (!string.IsNullOrWhiteSpace(localAppData))
                return Path.Combine(localAppData, "Varia", "RemoteHost");
        }
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        return Path.Combine(string.IsNullOrWhiteSpace(home) ? Path.GetTempPath() : home, ".varia", "remote-host");
    }

    public static string ResolveDefaultSsisHostPath()
    {
        var baseDir = AppContext.BaseDirectory;
        var bundled = Path.Combine(baseDir, "ssis-host", "Varia.SsisHost.exe");
        if (File.Exists(bundled)) return bundled;
        var sibling = Path.Combine(baseDir, "Varia.SsisHost.exe");
        if (File.Exists(sibling)) return sibling;
        return bundled;
    }

    internal static bool HasForbiddenPathPrefixOrChars(string path)
    {
        if (string.IsNullOrWhiteSpace(path)) return true;
        foreach (var ch in path)
        {
            if (ch == '\0' || char.IsControl(ch)) return true;
        }
        if (path.StartsWith(@"\\?\", StringComparison.Ordinal)
            || path.StartsWith(@"\\.\", StringComparison.Ordinal)
            || path.StartsWith(@"\??\", StringComparison.Ordinal)
            || path.StartsWith("/??/", StringComparison.Ordinal)
            || path.StartsWith("//?/", StringComparison.Ordinal)
            || path.StartsWith("//./", StringComparison.Ordinal)
            || path.StartsWith(@"\/", StringComparison.Ordinal)
            || path.StartsWith(@"/\", StringComparison.Ordinal))
        {
            return true;
        }
        // Reject NTFS Alternate Data Streams (any ':' other than Windows drive letter at index 1).
        if (OperatingSystem.IsWindows())
        {
            for (var i = 0; i < path.Length; i++)
            {
                if (path[i] == ':' && !(i == 1 && char.IsLetter(path[0])))
                    return true;
            }
        }
        return false;
    }

    /// <summary>
    /// Canonicalizes a path and resolves any symlink / junction reparse points along existing path segments
    /// so escapes out of AllowedRoots via symlinks or junctions are deterministically detected.
    /// </summary>
    public static string CanonicalizeRealPath(string path)
    {
        var full = Path.GetFullPath(path);
        var resolved = ResolveAllSymlinks(full);
        return TrimTrailingDirectorySeparator(resolved);
    }

    private static string ResolveAllSymlinks(string fullPath)
    {
        // Walk from root down segment-by-segment so dangling symlinks/junctions are detected and
        // never silently skipped by File.Exists/Directory.Exists returning false.
        var segments = new Stack<string>();
        var cursor = TrimTrailingDirectorySeparator(fullPath);
        while (true)
        {
            var parent = Path.GetDirectoryName(cursor);
            if (string.IsNullOrEmpty(parent) || string.Equals(parent, cursor, StringComparison.Ordinal))
                break;
            segments.Push(Path.GetFileName(cursor));
            cursor = TrimTrailingDirectorySeparator(parent);
        }

        var rebuilt = cursor;
        if (OperatingSystem.IsWindows() && rebuilt.Length == 2 && rebuilt[1] == ':')
            rebuilt += Path.DirectorySeparatorChar;

        while (segments.Count > 0)
        {
            var nextSeg = segments.Pop();
            rebuilt = Path.Combine(rebuilt, nextSeg);

            var attrs = TryGetAttributesNoFollow(rebuilt);
            if (attrs is null)
            {
                // Segment does not exist as file, dir, or reparse point; remaining suffix is non-existent.
                while (segments.Count > 0)
                    rebuilt = Path.Combine(rebuilt, segments.Pop());
                break;
            }

            if ((attrs.Value & FileAttributes.ReparsePoint) != 0)
            {
                var info = (attrs.Value & FileAttributes.Directory) != 0
                    ? (FileSystemInfo)new DirectoryInfo(rebuilt)
                    : new FileInfo(rebuilt);
                FileSystemInfo? resolved = null;
                try
                {
                    resolved = info.ResolveLinkTarget(returnFinalTarget: true);
                }
                catch (Exception ex)
                {
                    throw new UnauthorizedAccessException($"Failed to resolve reparse point '{rebuilt}': {ex.Message}", ex);
                }

                if (resolved is not null)
                {
                    rebuilt = Path.GetFullPath(resolved.FullName);
                }
                else if (!string.IsNullOrWhiteSpace(info.LinkTarget))
                {
                    // Dangling symlink: resolve relative LinkTarget against its parent directory so
                    // containment check evaluates the true escape target instead of failing open!
                    var parentDir = Path.GetDirectoryName(rebuilt) ?? string.Empty;
                    rebuilt = Path.IsPathRooted(info.LinkTarget)
                        ? Path.GetFullPath(info.LinkTarget)
                        : Path.GetFullPath(Path.Combine(parentDir, info.LinkTarget));
                }
                else
                {
                    throw new UnauthorizedAccessException($"Unresolvable reparse point at '{rebuilt}'.");
                }
            }
        }
        return Path.GetFullPath(rebuilt);
    }

    private static FileAttributes? TryGetAttributesNoFollow(string path)
    {
        try
        {
            return File.GetAttributes(path);
        }
        catch (FileNotFoundException)
        {
            return null;
        }
        catch (DirectoryNotFoundException)
        {
            return null;
        }
        catch (UnauthorizedAccessException)
        {
            throw;
        }
        catch (IOException)
        {
            // Distinguish missing leaf from broken/inaccessible reparse point via LinkTarget probe.
            var fi = new FileInfo(path);
            if (!string.IsNullOrEmpty(fi.LinkTarget)) return FileAttributes.ReparsePoint;
            var di = new DirectoryInfo(path);
            if (!string.IsNullOrEmpty(di.LinkTarget)) return FileAttributes.ReparsePoint | FileAttributes.Directory;
            return null;
        }
    }

    internal static string TrimTrailingDirectorySeparator(string path)
    {
        if (string.IsNullOrEmpty(path)) return path;
        var root = Path.GetPathRoot(path);
        var trimmed = path.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        if (string.IsNullOrEmpty(trimmed))
            return root ?? path;
        if (OperatingSystem.IsWindows() && trimmed.Length == 2 && trimmed[1] == ':')
            return trimmed + Path.DirectorySeparatorChar;
        return trimmed;
    }

    /// <summary>
    /// Validates a specific Windows user account SID (S-1-5-21-&lt;domain-subauths&gt;-&lt;rid&gt;),
    /// strictly rejecting Everyone (S-1-1-0), Authenticated Users (S-1-5-11), SYSTEM (S-1-5-18),
    /// LocalService/NetworkService, and Builtin group SIDs.
    /// </summary>
    public static bool IsValidMappedWindowsUserSid(string? sid)
    {
        if (string.IsNullOrWhiteSpace(sid)) return false;
        var trimmed = sid.Trim();
        if (trimmed.Length > 128) return false;
        if (!trimmed.StartsWith("S-1-5-21-", StringComparison.OrdinalIgnoreCase)) return false;
        var parts = trimmed.Split('-');
        // S-1-5-21-<sub1>-<sub2>-<sub3>-<rid> => at least 8 parts (S, 1, 5, 21, d1, d2, d3, rid)
        if (parts.Length < 8 || parts.Length > 16) return false;
        for (var i = 4; i < parts.Length; i++)
        {
            if (parts[i].Length == 0 || !uint.TryParse(parts[i], out _))
                return false;
        }
        return true;
    }

    /// <summary>
    /// Refuses startup when running under NT AUTHORITY\SYSTEM (LocalSystem SID).
    /// </summary>
    public static void EnsureNotRunningAsLocalSystem(Func<bool>? isLocalSystemProbe = null)
    {
        var isSystem = isLocalSystemProbe is not null
            ? isLocalSystemProbe()
            : (OperatingSystem.IsWindows() && IsCurrentWindowsProcessLocalSystem());
        if (isSystem)
        {
            throw new InvalidOperationException(
                "Varia.SsisRemoteHost hard-refuses to run as NT AUTHORITY\\SYSTEM. " +
                "Use User-Session mode or configure a dedicated low-privilege service account / gMSA.");
        }
    }

    [SupportedOSPlatform("windows")]
    private static bool IsCurrentWindowsProcessLocalSystem()
    {
        using var identity = WindowsIdentity.GetCurrent();
        return identity.User?.IsWellKnown(WellKnownSidType.LocalSystemSid) == true;
    }
}

public sealed class ValidatedRemotePolicy
{
    private static readonly StringComparison PathComparison =
        OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;

    public ValidatedRemotePolicy(
        IPAddress bindAddress,
        int port,
        string mode,
        IReadOnlyList<string> allowedRoots,
        bool allowUnrestrictedFilePaths,
        int maxConcurrentRuns,
        int maxConcurrentSessions,
        long maxStagedPayloadBytes,
        int maxRunDurationSeconds,
        int idleTimeoutSeconds,
        bool allow32BitRuntime,
        bool allowRemoteWinForms,
        bool allowLanBind,
        bool allowExecuteProcess,
        bool allowScriptTasks,
        bool allowPrivateTargetHosts,
        IReadOnlyList<string> blockedTargetHosts,
        string? mappedUserSid,
        IReadOnlyDictionary<string, string> clientUserSidMap,
        string remoteAppAlias,
        string? rdpHost,
        int rdpPort,
        string ssisHostExecutablePath,
        string dataDirectory)
    {
        BindAddress = bindAddress;
        Port = port;
        Mode = mode;
        AllowedRoots = allowedRoots;
        AllowUnrestrictedFilePaths = allowUnrestrictedFilePaths;
        MaxConcurrentRuns = maxConcurrentRuns;
        MaxConcurrentSessions = maxConcurrentSessions;
        MaxStagedPayloadBytes = maxStagedPayloadBytes;
        MaxRunDurationSeconds = maxRunDurationSeconds;
        IdleTimeoutSeconds = idleTimeoutSeconds;
        Allow32BitRuntime = allow32BitRuntime;
        AllowRemoteWinForms = allowRemoteWinForms;
        AllowLanBind = allowLanBind;
        AllowExecuteProcess = allowExecuteProcess;
        AllowScriptTasks = allowScriptTasks;
        AllowPrivateTargetHosts = allowPrivateTargetHosts;
        BlockedTargetHosts = blockedTargetHosts;
        MappedUserSid = mappedUserSid;
        ClientUserSidMap = clientUserSidMap;
        RemoteAppAlias = remoteAppAlias;
        RdpHost = rdpHost;
        RdpPort = rdpPort;
        SsisHostExecutablePath = ssisHostExecutablePath;
        DataDirectory = dataDirectory;
    }

    public IPAddress BindAddress { get; }
    public int Port { get; }
    public string Mode { get; }
    public IReadOnlyList<string> AllowedRoots { get; }
    public bool AllowUnrestrictedFilePaths { get; }
    public int MaxConcurrentRuns { get; }
    public int MaxConcurrentSessions { get; }
    public long MaxStagedPayloadBytes { get; }
    public int MaxRunDurationSeconds { get; }
    public int IdleTimeoutSeconds { get; }
    public bool Allow32BitRuntime { get; }
    public bool AllowRemoteWinForms { get; }
    public bool AllowLanBind { get; }
    public bool AllowExecuteProcess { get; }
    public bool AllowScriptTasks { get; }
    public bool AllowPrivateTargetHosts { get; }
    public IReadOnlyList<string> BlockedTargetHosts { get; }
    public string? MappedUserSid { get; }
    public IReadOnlyDictionary<string, string> ClientUserSidMap { get; }
    public string RemoteAppAlias { get; }
    public string? RdpHost { get; }
    public int RdpPort { get; }
    public string SsisHostExecutablePath { get; }
    public string DataDirectory { get; }

    public string? ResolveMappedUserSid(string clientThumbprint)
    {
        if (!string.IsNullOrWhiteSpace(clientThumbprint))
        {
            var normalized = PairingService.NormalizeThumbprint(clientThumbprint);
            if (ClientUserSidMap.TryGetValue(normalized, out var perClient)
                && RemotePolicyConfig.IsValidMappedWindowsUserSid(perClient))
            {
                return perClient;
            }
        }
        return RemotePolicyConfig.IsValidMappedWindowsUserSid(MappedUserSid) ? MappedUserSid : null;
    }

    public IReadOnlyList<string> GetAllMappedUserSids()
    {
        var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (RemotePolicyConfig.IsValidMappedWindowsUserSid(MappedUserSid))
            set.Add(MappedUserSid!);
        foreach (var sid in ClientUserSidMap.Values)
        {
            if (RemotePolicyConfig.IsValidMappedWindowsUserSid(sid))
                set.Add(sid);
        }
        return [.. set];
    }

    public bool TryValidateContainedPath(string candidatePath, out string canonicalPath, out string? denialReason)
    {
        canonicalPath = string.Empty;
        denialReason = null;

        var trimmed = (candidatePath ?? string.Empty).Trim();
        if (trimmed.Length == 0)
        {
            denialReason = "Path cannot be empty.";
            return false;
        }

        if (RemotePolicyConfig.HasForbiddenPathPrefixOrChars(trimmed))
        {
            denialReason = "Forbidden device path, alternate data stream, or control character.";
            return false;
        }

        // C-15: Pre-canonicalization UNC check to prevent outbound SMB/NTLMv2 probes when private targets are blocked
        // or when AllowedRoots is empty without explicit AllowUnrestrictedFilePaths opt-in.
        var isRawUnc = trimmed.StartsWith(@"\\", StringComparison.Ordinal) || trimmed.StartsWith("//", StringComparison.Ordinal);
        if (isRawUnc)
        {
            if (!AllowPrivateTargetHosts)
            {
                denialReason = "UNC network paths are blocked unless allowPrivateTargetHosts=true.";
                return false;
            }
            if (AllowedRoots.Count == 0 && !AllowUnrestrictedFilePaths)
            {
                denialReason = "File and UNC paths are blocked because allowedRoots is empty and allowUnrestrictedFilePaths is false.";
                return false;
            }
        }

        if (AllowedRoots.Count == 0 && !AllowUnrestrictedFilePaths)
        {
            denialReason = "File paths are blocked because allowedRoots is empty and allowUnrestrictedFilePaths is false.";
            return false;
        }

        var enforcePaths = AllowedRoots.Count > 0 || !AllowUnrestrictedFilePaths;
        if (enforcePaths && !IsFullyQualifiedAbsolutePath(trimmed))
        {
            denialReason = "Relative, root-relative, or drive-relative file paths are blocked when allowedRoots containment is enforced.";
            return false;
        }

        try
        {
            canonicalPath = RemotePolicyConfig.CanonicalizeRealPath(trimmed);
        }
        catch (Exception ex)
        {
            denialReason = $"Path could not be canonicalized: {ex.Message}";
            return false;
        }

        if ((canonicalPath.StartsWith(@"\\", StringComparison.Ordinal) || canonicalPath.StartsWith("//", StringComparison.Ordinal))
            && !AllowPrivateTargetHosts)
        {
            denialReason = "Resolved UNC network path is blocked unless allowPrivateTargetHosts=true.";
            return false;
        }

        if (AllowedRoots.Count == 0)
            return AllowUnrestrictedFilePaths;

        foreach (var root in AllowedRoots)
        {
            if (IsPathWithinRoot(canonicalPath, root))
                return true;
        }

        denialReason = "Path is outside configured allowedRoots.";
        return false;
    }

    public bool IsPathAllowed(string candidatePath) =>
        TryValidateContainedPath(candidatePath, out _, out _);

    public static bool IsPathWithinRoot(string canonicalPath, string canonicalRoot)
    {
        if (string.Equals(canonicalPath, canonicalRoot, PathComparison))
            return true;

        var prefix = canonicalRoot.EndsWith(Path.DirectorySeparatorChar)
            ? canonicalRoot
            : canonicalRoot + Path.DirectorySeparatorChar;
        return canonicalPath.StartsWith(prefix, PathComparison);
    }

    internal static bool IsFullyQualifiedAbsolutePath(string path)
    {
        if (string.IsNullOrEmpty(path)) return false;
        if (OperatingSystem.IsWindows())
        {
            if (path.Length < 3) return false;
            if (path.StartsWith(@"\\", StringComparison.Ordinal) || path.StartsWith("//", StringComparison.Ordinal))
                return true;
            return char.IsLetter(path[0]) && path[1] == ':' && (path[2] == '\\' || path[2] == '/');
        }
        return path[0] == '/';
    }

    /// <summary>
    /// Validates a relative path used for confined ephemeral file sync (rejects traversal,
    /// drive letters, UNC prefixes, NTFS ADS, control chars, and rooted paths).
    /// </summary>
    public static bool ValidateConfinedRelativePath(string relativePath, out string normalized, out string? error)
    {
        normalized = string.Empty;
        error = null;

        if (string.IsNullOrWhiteSpace(relativePath))
        {
            error = "Relative path cannot be empty.";
            return false;
        }

        foreach (var ch in relativePath)
        {
            if (ch == '\0' || char.IsControl(ch))
            {
                error = "Relative path contains control characters.";
                return false;
            }
            if (ch == ':')
            {
                error = "Drive letters and NTFS alternate data streams are forbidden in relative staging paths.";
                return false;
            }
        }

        if (relativePath.StartsWith('/') || relativePath.StartsWith('\\') || Path.IsPathRooted(relativePath))
        {
            error = "Absolute or UNC paths are forbidden in relative staging paths.";
            return false;
        }

        var parts = relativePath.Split(['/', '\\'], StringSplitOptions.None);
        var clean = new List<string>(parts.Length);
        foreach (var part in parts)
        {
            if (part.Length == 0 || part == "." || part == "..")
            {
                error = "Path traversal or empty segments are forbidden in relative staging paths.";
                return false;
            }
            clean.Add(part);
        }

        normalized = string.Join('/', clean);
        return true;
    }

    /// <summary>
    /// Builds trusted environment variables passed to child Varia.SsisHost.exe processes.
    /// </summary>
    public IReadOnlyDictionary<string, string> BuildChildPolicyEnvironment()
    {
        var env = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["VARIA_SSIS_REMOTE_HOST_POLICY"] = "1",
            ["VARIA_SSIS_ALLOW_PRIVATE_TARGETS"] = AllowPrivateTargetHosts ? "1" : "0",
            ["VARIA_SSIS_ALLOW_EXECUTE_PROCESS"] = AllowExecuteProcess ? "1" : "0",
            ["VARIA_SSIS_ALLOW_SCRIPT_TASKS"] = AllowScriptTasks ? "1" : "0",
            ["VARIA_SSIS_ALLOW_UNRESTRICTED_FILE_PATHS"] = AllowUnrestrictedFilePaths ? "1" : "0",
            ["VARIA_SSIS_MAX_STAGED_BYTES"] = MaxStagedPayloadBytes.ToString(System.Globalization.CultureInfo.InvariantCulture)
        };
        if (AllowedRoots.Count > 0)
            env["VARIA_SSIS_ALLOWED_ROOTS"] = string.Join(Path.PathSeparator, AllowedRoots);
        if (BlockedTargetHosts.Count > 0)
            env["VARIA_SSIS_BLOCKED_TARGET_HOSTS"] = string.Join(',', BlockedTargetHosts);
        return env;
    }
}
