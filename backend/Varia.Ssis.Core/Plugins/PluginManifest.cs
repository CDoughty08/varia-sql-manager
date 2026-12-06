using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace Varia.Ssis.Core.Plugins;

public static class PluginErrorCodes
{
    public const string InvalidManifest = "SSIS_PLUGIN_INVALID_MANIFEST";
    public const string ArchiveViolation = "SSIS_PLUGIN_ARCHIVE_VIOLATION";
    public const string DigestMismatch = "SSIS_PLUGIN_DIGEST_MISMATCH";
    public const string SignatureInvalid = "SSIS_PLUGIN_SIGNATURE_INVALID";
    public const string UntrustedWorkspace = "SSIS_UNTRUSTED_WORKSPACE";
    public const string InvalidTool = "SSIS_PLUGIN_TOOL_INVALID";
    public const string NotFound = "SSIS_PLUGIN_NOT_FOUND";
    public const string UnsupportedOs = "SSIS_PLUGIN_UNSUPPORTED_OS";
}

/// <summary>
/// Declarative external CLI tool requirement inside <c>varia-plugin.json</c>.
/// Probed strictly when Workspace Trust is granted, using safe <c>ProcessStartInfo</c> with
/// <c>UseShellExecute = false</c> and <c>ArgumentList</c>.
/// </summary>
public sealed record PluginExternalToolSpec(
    string Name,
    string Command,
    IReadOnlyList<string>? ProbeArgs = null,
    string? MinVersion = null);

/// <summary>
/// Optional declarative UI metadata inside <c>varia-plugin.json</c> (icon, category, Monaco language hints).
/// Purely declarative JSON — never executes code.
/// </summary>
public sealed record PluginUiHints(
    string? Category = null,
    string? Icon = null,
    string? MonacoLanguage = null,
    IReadOnlyDictionary<string, string>? Properties = null);

/// <summary>
/// Optional Ed25519 publisher signature block inside <c>varia-plugin.json</c>.
/// </summary>
public sealed record PluginSignatureMetadata(
    string Algorithm,
    string PublicKeyBase64,
    string SignatureBase64,
    string? Publisher = null);

/// <summary>
/// Declarative <c>varia-plugin.json</c> manifest embedded in a cross-platform <c>.varia-ssis-pkg.zip</c> plugin bundle.
/// </summary>
public sealed record PluginManifest(
    string Id,
    string Version,
    string DisplayName,
    string? Description,
    IReadOnlyList<string> CreationNames,
    string EntryAssembly,
    IReadOnlyDictionary<string, string> Sha256,
    IReadOnlyList<string> SupportedOs,
    IReadOnlyList<PluginExternalToolSpec>? ExternalTools = null,
    PluginUiHints? UiHints = null,
    PluginSignatureMetadata? Signature = null,
    int SchemaVersion = 1);

/// <summary>
/// Pinned digest entry stored in workspace <c>.varia/plugins.lock.json</c>.
/// </summary>
public sealed record PluginLockEntry(
    string Id,
    string Version,
    string BundleSha256,
    string EntryAssemblySha256,
    IReadOnlyDictionary<string, string> FileDigests,
    string? PublisherPublicKeyBase64 = null,
    string? PinnedAtUtc = null);

public sealed record PluginLockFile(
    int SchemaVersion,
    IReadOnlyList<PluginLockEntry> Plugins);

/// <summary>
/// Verification and portability summary for an installed plugin bundle.
/// </summary>
public sealed record InstalledPluginInfo(
    PluginManifest Manifest,
    string InstallDirectory,
    string EntryAssemblyPath,
    string BundleSha256,
    string EntryAssemblySha256,
    string IntegrityStatus,
    string PinStatus,
    string SignatureStatus,
    bool IsSupportedOnCurrentOs,
    Portability.IlPortabilityScanResult IlScan,
    IReadOnlyList<ExternalToolProbeResult>? ExternalToolProbes = null,
    string? VerificationError = null)
{
    public bool IsVerifiedForExecution =>
        string.Equals(IntegrityStatus, "verified", StringComparison.Ordinal)
        && !string.Equals(PinStatus, "tampered", StringComparison.Ordinal)
        && !string.Equals(SignatureStatus, "invalid", StringComparison.Ordinal)
        && IsSupportedOnCurrentOs
        && IlScan.IsCrossPlatformCompatible;
}

public static partial class PluginManifestValidator
{
    public const int MaxManifestBytes = 1 * 1024 * 1024;
    public const int MaxCreationNames = 128;
    public const int MaxFiles = 512;
    public const int MaxExternalTools = 32;
    public const int MaxProbeArgs = 16;
    public const int MaxUiHintProps = 64;

    private static readonly HashSet<string> AllowedOsTokens = new(StringComparer.OrdinalIgnoreCase)
    {
        "win32",
        "linux",
        "darwin",
        "any",
    };

    private static readonly HashSet<string> WindowsReservedNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "CON", "PRN", "AUX", "NUL",
        "COM0", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
        "LPT0", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    };

    [GeneratedRegex(@"^[a-z0-9][a-z0-9._-]{0,63}$", RegexOptions.CultureInvariant)]
    private static partial Regex SlugRegex();

    [GeneratedRegex(@"^[0-9a-f]{64}$", RegexOptions.CultureInvariant)]
    private static partial Regex Sha256HexRegex();

    [GeneratedRegex(@"^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$", RegexOptions.CultureInvariant)]
    private static partial Regex CommandBasenameRegex();

    public static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
        WriteIndented = true,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    public static bool IsValidSlug(string? value)
    {
        if (string.IsNullOrEmpty(value)) return false;
        if (!SlugRegex().IsMatch(value)) return false;
        if (value.Contains("..", StringComparison.Ordinal)) return false;
        if (value.EndsWith('.')) return false;
        var baseName = value.Split('.')[0];
        if (WindowsReservedNames.Contains(baseName)) return false;
        return true;
    }

    public static void ValidateSlug(string? value, string fieldName)
    {
        if (!IsValidSlug(value))
        {
            throw new SsisCoreException(
                PluginErrorCodes.InvalidManifest,
                $"Plugin {fieldName} '{value}' must match ^[a-z0-9][a-z0-9._-]{{0,63}}$ without '..', trailing '.', or reserved device names.");
        }
    }

    public static bool IsValidSha256Hex(string? value) =>
        !string.IsNullOrEmpty(value) && Sha256HexRegex().IsMatch(value);

    private static readonly HashSet<string> DisallowedCommandExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".bat", ".cmd", ".ps1", ".vbs", ".js", ".wsf", ".com", ".jse", ".vbe", ".msc", ".hta", ".scr", ".pif",
    };

    private static bool ContainsControlChars(string? value) =>
        value is not null && value.Any(char.IsControl);

    private static void RejectControlChars(string? value, string fieldName)
    {
        if (ContainsControlChars(value))
        {
            throw new SsisCoreException(
                PluginErrorCodes.InvalidManifest,
                $"Plugin {fieldName} must not contain control characters.");
        }
    }

    public static bool IsValidCommandBasename(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return false;
        if (!CommandBasenameRegex().IsMatch(value)) return false;
        if (value.Contains("..", StringComparison.Ordinal)) return false;
        if (value.EndsWith('.')) return false;
        var ext = Path.GetExtension(value);
        if (!string.IsNullOrEmpty(ext) && DisallowedCommandExtensions.Contains(ext)) return false;
        return true;
    }

    public static string NormalizeRelativeBundlePath(string? rawPath, string fieldName)
    {
        if (string.IsNullOrWhiteSpace(rawPath) || rawPath.Length > 512)
        {
            throw new SsisCoreException(
                PluginErrorCodes.ArchiveViolation,
                $"Plugin {fieldName} is empty or exceeds the 512-character limit.");
        }
        if (rawPath.Contains('\0') || rawPath.Contains(':'))
        {
            throw new SsisCoreException(
                PluginErrorCodes.ArchiveViolation,
                $"Plugin {fieldName} '{rawPath}' contains forbidden NUL or ':' characters (drive/ADS).");
        }
        foreach (var ch in rawPath)
        {
            if (char.IsControl(ch))
            {
                throw new SsisCoreException(
                    PluginErrorCodes.ArchiveViolation,
                    $"Plugin {fieldName} contains control characters.");
            }
        }
        if (rawPath.StartsWith('/') || rawPath.StartsWith('\\'))
        {
            throw new SsisCoreException(
                PluginErrorCodes.ArchiveViolation,
                $"Plugin {fieldName} '{rawPath}' must be a relative path (no leading separator).");
        }

        var normalized = rawPath.Replace('\\', '/');
        var segments = normalized.Split('/');
        if (segments.Length == 0 || segments.Length > 16)
        {
            throw new SsisCoreException(
                PluginErrorCodes.ArchiveViolation,
                $"Plugin {fieldName} '{rawPath}' exceeds maximum directory depth.");
        }

        var cleaned = new List<string>(segments.Length);
        foreach (var seg in segments)
        {
            if (string.IsNullOrEmpty(seg) || seg is "." or "..")
            {
                throw new SsisCoreException(
                    PluginErrorCodes.ArchiveViolation,
                    $"Plugin {fieldName} '{rawPath}' contains invalid traversal or empty path segment.");
            }
            if (seg.EndsWith('.') || seg.EndsWith(' ') || char.IsWhiteSpace(seg[0]))
            {
                throw new SsisCoreException(
                    PluginErrorCodes.ArchiveViolation,
                    $"Plugin {fieldName} '{rawPath}' contains a segment with invalid leading/trailing whitespace or dot.");
            }
            var baseName = seg.Split('.')[0];
            if (WindowsReservedNames.Contains(baseName))
            {
                throw new SsisCoreException(
                    PluginErrorCodes.ArchiveViolation,
                    $"Plugin {fieldName} '{rawPath}' uses Windows reserved device name '{baseName}'.");
            }
            if (seg.Equals(".git", StringComparison.OrdinalIgnoreCase))
            {
                throw new SsisCoreException(
                    PluginErrorCodes.ArchiveViolation,
                    $"Plugin {fieldName} '{rawPath}' must not contain '.git' segments.");
            }
            cleaned.Add(seg);
        }

        return string.Join('/', cleaned);
    }

    public static PluginManifest ParseAndValidate(ReadOnlySpan<byte> utf8Json)
    {
        if (utf8Json.IsEmpty || utf8Json.Length > MaxManifestBytes)
        {
            throw new SsisCoreException(
                PluginErrorCodes.InvalidManifest,
                $"varia-plugin.json must be between 1 byte and {MaxManifestBytes / 1024} KiB.");
        }

        PluginManifest? parsed;
        try
        {
            parsed = JsonSerializer.Deserialize<PluginManifest>(utf8Json, JsonOptions);
        }
        catch (JsonException ex)
        {
            throw new SsisCoreException(
                PluginErrorCodes.InvalidManifest,
                $"Failed to parse varia-plugin.json: {ex.Message}",
                ex);
        }

        if (parsed is null)
        {
            throw new SsisCoreException(PluginErrorCodes.InvalidManifest, "varia-plugin.json deserialized to null.");
        }

        return ValidateAndNormalize(parsed);
    }

    public static PluginManifest ValidateAndNormalize(PluginManifest manifest)
    {
        ArgumentNullException.ThrowIfNull(manifest);

        if (manifest.SchemaVersion != 1)
        {
            throw new SsisCoreException(
                PluginErrorCodes.InvalidManifest,
                $"Unsupported plugin manifest schemaVersion '{manifest.SchemaVersion}'; expected 1.");
        }

        ValidateSlug(manifest.Id, "id");
        ValidateSlug(manifest.Version, "version");

        if (string.IsNullOrWhiteSpace(manifest.DisplayName) || manifest.DisplayName.Length > 128)
        {
            throw new SsisCoreException(
                PluginErrorCodes.InvalidManifest,
                "Plugin displayName is required and must be at most 128 characters.");
        }
        RejectControlChars(manifest.DisplayName, "displayName");

        if (manifest.Description is not null && manifest.Description.Length > 1024)
        {
            throw new SsisCoreException(
                PluginErrorCodes.InvalidManifest,
                "Plugin description must be at most 1024 characters.");
        }
        RejectControlChars(manifest.Description, "description");

        if (manifest.CreationNames is null || manifest.CreationNames.Count == 0 || manifest.CreationNames.Count > MaxCreationNames)
        {
            throw new SsisCoreException(
                PluginErrorCodes.InvalidManifest,
                $"Plugin creationNames must contain between 1 and {MaxCreationNames} entries.");
        }

        var normalizedCreationNames = new List<string>(manifest.CreationNames.Count);
        var seenCreation = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var rawName in manifest.CreationNames)
        {
            RejectControlChars(rawName, "creationNames");
            var trimmed = rawName?.Trim() ?? string.Empty;
            if (trimmed.Length == 0 || trimmed.Length > 256)
            {
                throw new SsisCoreException(
                    PluginErrorCodes.InvalidManifest,
                    "Each plugin creationName must be 1..256 non-whitespace characters.");
            }
            if (seenCreation.Add(trimmed))
            {
                normalizedCreationNames.Add(trimmed);
            }
        }

        var entryAssembly = NormalizeRelativeBundlePath(manifest.EntryAssembly, "entryAssembly");
        if (!entryAssembly.EndsWith(".dll", StringComparison.OrdinalIgnoreCase))
        {
            throw new SsisCoreException(
                PluginErrorCodes.InvalidManifest,
                $"Plugin entryAssembly '{entryAssembly}' must end with .dll.");
        }

        if (manifest.Sha256 is null || manifest.Sha256.Count == 0 || manifest.Sha256.Count > MaxFiles)
        {
            throw new SsisCoreException(
                PluginErrorCodes.InvalidManifest,
                $"Plugin sha256 map must contain between 1 and {MaxFiles} file digests.");
        }

        var normalizedSha = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (rawFile, rawDigest) in manifest.Sha256)
        {
            var normPath = NormalizeRelativeBundlePath(rawFile, "sha256 path");
            if (normPath.Equals("varia-plugin.json", StringComparison.OrdinalIgnoreCase))
            {
                throw new SsisCoreException(
                    PluginErrorCodes.InvalidManifest,
                    "varia-plugin.json must not list itself in sha256 digests.");
            }
            var lowerDigest = rawDigest?.Trim().ToLowerInvariant() ?? string.Empty;
            if (!IsValidSha256Hex(lowerDigest))
            {
                throw new SsisCoreException(
                    PluginErrorCodes.InvalidManifest,
                    $"Plugin sha256 digest for '{normPath}' must be a 64-character hex string.");
            }
            if (!normalizedSha.TryAdd(normPath, lowerDigest))
            {
                throw new SsisCoreException(
                    PluginErrorCodes.InvalidManifest,
                    $"Duplicate sha256 entry '{normPath}' in varia-plugin.json.");
            }
        }

        if (!normalizedSha.ContainsKey(entryAssembly))
        {
            throw new SsisCoreException(
                PluginErrorCodes.InvalidManifest,
                $"Plugin entryAssembly '{entryAssembly}' must have a matching sha256 entry in varia-plugin.json.");
        }

        if (manifest.SupportedOs is null || manifest.SupportedOs.Count == 0 || manifest.SupportedOs.Count > 8)
        {
            throw new SsisCoreException(
                PluginErrorCodes.InvalidManifest,
                "Plugin supportedOs must list at least one supported OS ('win32', 'linux', 'darwin', or 'any').");
        }

        var normalizedOs = new List<string>(manifest.SupportedOs.Count);
        var seenOs = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var os in manifest.SupportedOs)
        {
            var tok = os?.Trim().ToLowerInvariant() ?? string.Empty;
            if (!AllowedOsTokens.Contains(tok))
            {
                throw new SsisCoreException(
                    PluginErrorCodes.InvalidManifest,
                    $"Unsupported plugin supportedOs token '{os}'. Expected win32, linux, darwin, or any.");
            }
            if (seenOs.Add(tok))
            {
                normalizedOs.Add(tok);
            }
        }

        List<PluginExternalToolSpec>? normalizedTools = null;
        if (manifest.ExternalTools is { Count: > 0 })
        {
            if (manifest.ExternalTools.Count > MaxExternalTools)
            {
                throw new SsisCoreException(
                    PluginErrorCodes.InvalidManifest,
                    $"Plugin externalTools exceeds maximum of {MaxExternalTools} entries.");
            }
            normalizedTools = new List<PluginExternalToolSpec>(manifest.ExternalTools.Count);
            var seenTools = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var tool in manifest.ExternalTools)
            {
                if (tool is null)
                {
                    throw new SsisCoreException(PluginErrorCodes.InvalidManifest, "Plugin externalTools entry must not be null.");
                }
                RejectControlChars(tool.Name, "externalTools.name");
                var toolName = tool.Name?.Trim() ?? string.Empty;
                if (toolName.Length == 0 || toolName.Length > 64)
                {
                    throw new SsisCoreException(PluginErrorCodes.InvalidTool, "External tool name must be 1..64 characters.");
                }
                if (!seenTools.Add(toolName))
                {
                    throw new SsisCoreException(PluginErrorCodes.InvalidManifest, $"Duplicate external tool '{toolName}'.");
                }
                var cmd = tool.Command?.Trim() ?? string.Empty;
                if (!IsValidCommandBasename(cmd))
                {
                    throw new SsisCoreException(
                        PluginErrorCodes.InvalidTool,
                        $"External tool command '{cmd}' must be a bare executable name without path separators or shell metacharacters.");
                }
                List<string>? cleanArgs = null;
                if (tool.ProbeArgs is { Count: > 0 })
                {
                    if (tool.ProbeArgs.Count > MaxProbeArgs)
                    {
                        throw new SsisCoreException(PluginErrorCodes.InvalidTool, $"External tool '{toolName}' exceeds {MaxProbeArgs} probeArgs.");
                    }
                    cleanArgs = new List<string>(tool.ProbeArgs.Count);
                    foreach (var arg in tool.ProbeArgs)
                    {
                        if (arg is null || arg.Length > 256 || arg.Any(char.IsControl))
                        {
                            throw new SsisCoreException(PluginErrorCodes.InvalidTool, $"External tool '{toolName}' contains invalid probe argument.");
                        }
                        cleanArgs.Add(arg);
                    }
                }
                string? minVer = null;
                if (!string.IsNullOrWhiteSpace(tool.MinVersion))
                {
                    minVer = tool.MinVersion.Trim();
                    if (minVer.Length > 64 || !ExternalToolProber.TryParseVersionTuple(minVer, out _))
                    {
                        throw new SsisCoreException(PluginErrorCodes.InvalidTool, $"External tool '{toolName}' has invalid minVersion '{minVer}'.");
                    }
                }
                normalizedTools.Add(new PluginExternalToolSpec(toolName, cmd, cleanArgs, minVer));
            }
        }

        PluginUiHints? normalizedHints = null;
        if (manifest.UiHints is not null)
        {
            var h = manifest.UiHints;
            if (h.Category is { Length: > 64 } || h.Icon is { Length: > 64 } || h.MonacoLanguage is { Length: > 64 })
            {
                throw new SsisCoreException(PluginErrorCodes.InvalidManifest, "Plugin uiHints fields exceed 64 characters.");
            }
            RejectControlChars(h.Category, "uiHints.category");
            RejectControlChars(h.Icon, "uiHints.icon");
            RejectControlChars(h.MonacoLanguage, "uiHints.monacoLanguage");
            Dictionary<string, string>? props = null;
            if (h.Properties is not null)
            {
                if (h.Properties.Count > MaxUiHintProps)
                {
                    throw new SsisCoreException(PluginErrorCodes.InvalidManifest, $"Plugin uiHints.properties exceeds {MaxUiHintProps} entries.");
                }
                props = new Dictionary<string, string>(StringComparer.Ordinal);
                foreach (var (k, v) in h.Properties)
                {
                    if (string.IsNullOrWhiteSpace(k) || k.Length > 128 || v is null || v.Length > 512
                        || ContainsControlChars(k) || ContainsControlChars(v))
                    {
                        throw new SsisCoreException(PluginErrorCodes.InvalidManifest, "Plugin uiHints.properties contains invalid key or value.");
                    }
                    props[k.Trim()] = v;
                }
            }
            normalizedHints = new PluginUiHints(h.Category?.Trim(), h.Icon?.Trim(), h.MonacoLanguage?.Trim(), props);
        }

        PluginSignatureMetadata? normalizedSig = null;
        if (manifest.Signature is not null)
        {
            var sig = manifest.Signature;
            if (!string.Equals(sig.Algorithm?.Trim(), "ed25519", StringComparison.OrdinalIgnoreCase))
            {
                throw new SsisCoreException(
                    PluginErrorCodes.SignatureInvalid,
                    $"Unsupported plugin signature algorithm '{sig.Algorithm}'; expected 'ed25519'.");
            }
            if (string.IsNullOrWhiteSpace(sig.PublicKeyBase64) || sig.PublicKeyBase64.Length > 256
                || string.IsNullOrWhiteSpace(sig.SignatureBase64) || sig.SignatureBase64.Length > 256)
            {
                throw new SsisCoreException(
                    PluginErrorCodes.SignatureInvalid,
                    "Plugin signature publicKeyBase64 and signatureBase64 are required.");
            }
            if (sig.Publisher is { Length: > 128 })
            {
                throw new SsisCoreException(PluginErrorCodes.InvalidManifest, "Plugin signature publisher exceeds 128 characters.");
            }
            RejectControlChars(sig.Publisher, "signature.publisher");
            normalizedSig = new PluginSignatureMetadata(
                Algorithm: "ed25519",
                PublicKeyBase64: sig.PublicKeyBase64.Trim(),
                SignatureBase64: sig.SignatureBase64.Trim(),
                Publisher: sig.Publisher?.Trim());
        }

        return new PluginManifest(
            Id: manifest.Id,
            Version: manifest.Version,
            DisplayName: manifest.DisplayName.Trim(),
            Description: manifest.Description?.Trim(),
            CreationNames: normalizedCreationNames,
            EntryAssembly: entryAssembly,
            Sha256: normalizedSha,
            SupportedOs: normalizedOs,
            ExternalTools: normalizedTools,
            UiHints: normalizedHints,
            Signature: normalizedSig,
            SchemaVersion: 1);
    }

    public static string CurrentOsToken()
    {
        if (OperatingSystem.IsWindows()) return "win32";
        if (OperatingSystem.IsMacOS()) return "darwin";
        return "linux";
    }

    public static bool SupportsOs(PluginManifest manifest, string? osToken = null)
    {
        var current = string.IsNullOrWhiteSpace(osToken) ? CurrentOsToken() : osToken.Trim().ToLowerInvariant();
        foreach (var os in manifest.SupportedOs)
        {
            if (os.Equals("any", StringComparison.OrdinalIgnoreCase)
                || os.Equals(current, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }
}
