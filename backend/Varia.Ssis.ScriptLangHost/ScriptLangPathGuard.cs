using System.Text.RegularExpressions;

namespace Varia.Ssis.ScriptLangHost;

/// <summary>
/// Self-contained path containment and identifier validator for <c>Varia.Ssis.ScriptLangHost</c>
/// (zero ProjectReference to <c>Varia.Ssis.Core</c>). Refuses traversal, UNC shares, NT device paths,
/// NTFS Alternate Data Streams, Windows reserved device names, and <c>.git</c> segments.
/// </summary>
public static partial class ScriptLangPathGuard
{
    private static readonly HashSet<string> WindowsReservedNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "CON", "PRN", "AUX", "NUL",
        "COM0", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
        "COM\u00B9", "COM\u00B2", "COM\u00B3",
        "LPT0", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
        "LPT\u00B9", "LPT\u00B2", "LPT\u00B3",
    };

    [GeneratedRegex(@"^[A-Za-z_][A-Za-z0-9_.-]{0,127}$", RegexOptions.CultureInvariant)]
    private static partial Regex SafeIdentifierRegex();

    public static string ValidateProjectId(string? rawId)
    {
        if (string.IsNullOrWhiteSpace(rawId) || rawId.Length > ScriptLangLimits.MaxProjectIdChars || !SafeIdentifierRegex().IsMatch(rawId))
        {
            throw new ScriptLangException(
                ScriptLangErrorCodes.InvalidParams,
                "ProjectId must be a safe identifier (1-128 characters).");
        }
        return rawId;
    }

    public static string ValidateProjectName(string? rawName)
    {
        if (string.IsNullOrWhiteSpace(rawName) || rawName.Length > ScriptLangLimits.MaxProjectNameChars || !SafeIdentifierRegex().IsMatch(rawName))
        {
            throw new ScriptLangException(
                ScriptLangErrorCodes.InvalidParams,
                "ProjectName must be a safe identifier (1-128 characters).");
        }
        return rawName;
    }

    /// <summary>
    /// Normalizes a relative script or shared-library file path to forward-slash form while rejecting
    /// rooted paths, <c>..</c> traversal, UNC/device prefixes, ADS colons, reserved Windows device names,
    /// control characters, and <c>.git</c> segments.
    /// </summary>
    public static string NormalizeRelativePath(string? rawPath)
    {
        if (string.IsNullOrWhiteSpace(rawPath))
        {
            throw new ScriptLangException(ScriptLangErrorCodes.PathViolation, "Relative path is required.");
        }
        if (rawPath.Length > ScriptLangLimits.MaxRelativePathChars)
        {
            throw new ScriptLangException(ScriptLangErrorCodes.PathViolation, $"Relative path exceeds {ScriptLangLimits.MaxRelativePathChars} characters.");
        }
        foreach (var ch in rawPath)
        {
            if (ch == '\0' || char.IsControl(ch))
            {
                throw new ScriptLangException(ScriptLangErrorCodes.PathViolation, "Relative path contains control characters.");
            }
        }
        if (rawPath.StartsWith(@"\\", StringComparison.Ordinal)
            || rawPath.StartsWith("//", StringComparison.Ordinal)
            || rawPath.StartsWith('/')
            || rawPath.StartsWith('\\')
            || rawPath.Contains(':', StringComparison.Ordinal))
        {
            throw new ScriptLangException(ScriptLangErrorCodes.PathViolation, "Absolute, UNC, device, or alternate-data-stream paths are forbidden.");
        }

        var replaced = rawPath.Replace('\\', '/');
        var rawSegments = replaced.Split('/', StringSplitOptions.None);
        var normalized = new List<string>(rawSegments.Length);
        foreach (var segment in rawSegments)
        {
            if (segment.Length == 0 || segment == "." || segment == "..")
            {
                throw new ScriptLangException(ScriptLangErrorCodes.PathViolation, "Relative path contains empty or traversal segments.");
            }
            if (segment.Equals(".git", StringComparison.OrdinalIgnoreCase))
            {
                throw new ScriptLangException(ScriptLangErrorCodes.PathViolation, "Access to .git directories is forbidden.");
            }
            if (segment.EndsWith('.') || segment.EndsWith(' '))
            {
                throw new ScriptLangException(ScriptLangErrorCodes.PathViolation, "Path segment ends with a trailing dot or space.");
            }
            var dotIndex = segment.IndexOf('.');
            var stem = dotIndex >= 0 ? segment[..dotIndex] : segment;
            if (WindowsReservedNames.Contains(stem))
            {
                throw new ScriptLangException(ScriptLangErrorCodes.PathViolation, $"Path segment '{segment}' is a reserved Windows device name.");
            }
            normalized.Add(segment);
        }

        return string.Join('/', normalized);
    }

    /// <summary>
    /// Validates an absolute local metadata reference path before loading it as a Roslyn
    /// <see cref="Microsoft.CodeAnalysis.MetadataReference"/>. Rejects UNC, NT device paths, ADS,
    /// control characters, non-DLL files, missing files, symlinks/reparse points, and non-allowlisted names.
    /// </summary>
    public static string ValidateAllowlistedReferencePath(
        string? rawPath,
        IReadOnlySet<string> allowedAssemblyFileNames)
    {
        if (string.IsNullOrWhiteSpace(rawPath) || rawPath.Length > 2048)
        {
            throw new ScriptLangException(ScriptLangErrorCodes.ReferenceForbidden, "Metadata reference path is empty or too long.");
        }
        foreach (var ch in rawPath)
        {
            if (ch == '\0' || char.IsControl(ch))
            {
                throw new ScriptLangException(ScriptLangErrorCodes.ReferenceForbidden, "Metadata reference path contains control characters.");
            }
        }
        if (rawPath.StartsWith(@"\\", StringComparison.Ordinal)
            || rawPath.StartsWith("//", StringComparison.Ordinal)
            || rawPath.StartsWith(@"\/", StringComparison.Ordinal)
            || rawPath.StartsWith(@"/\", StringComparison.Ordinal)
            || rawPath.StartsWith(@"\??\", StringComparison.Ordinal)
            || rawPath.StartsWith("/??/", StringComparison.Ordinal)
            || rawPath.StartsWith(@"\\?\", StringComparison.Ordinal)
            || rawPath.StartsWith(@"\\.\", StringComparison.Ordinal))
        {
            throw new ScriptLangException(ScriptLangErrorCodes.ReferenceForbidden, "UNC and NT device paths are forbidden for metadata references.");
        }
        if (!Path.IsPathFullyQualified(rawPath))
        {
            throw new ScriptLangException(ScriptLangErrorCodes.ReferenceForbidden, "Metadata reference path must be fully qualified.");
        }

        // Refuse NTFS Alternate Data Streams (any colon beyond Windows drive letter at index 1).
        var colonStart = rawPath.Length >= 2 && char.IsAsciiLetter(rawPath[0]) && rawPath[1] == ':' ? 2 : 0;
        if (rawPath.IndexOf(':', colonStart) >= 0)
        {
            throw new ScriptLangException(ScriptLangErrorCodes.ReferenceForbidden, "Alternate data streams are forbidden for metadata references.");
        }

        var fullPath = Path.GetFullPath(rawPath);
        if (!fullPath.EndsWith(".dll", StringComparison.OrdinalIgnoreCase))
        {
            throw new ScriptLangException(ScriptLangErrorCodes.ReferenceForbidden, "Only .dll metadata reference assemblies are allowed.");
        }

        var fileName = Path.GetFileName(fullPath);
        if (!allowedAssemblyFileNames.Contains(fileName))
        {
            throw new ScriptLangException(
                ScriptLangErrorCodes.ReferenceForbidden,
                $"Metadata reference '{fileName}' is not on the allowlist.");
        }

        if (!File.Exists(fullPath))
        {
            throw new ScriptLangException(ScriptLangErrorCodes.NotFound, $"Allowlisted metadata reference '{fileName}' was not found.");
        }

        var info = new FileInfo(fullPath);
        if ((info.Attributes & FileAttributes.ReparsePoint) != 0 || info.LinkTarget is not null)
        {
            throw new ScriptLangException(ScriptLangErrorCodes.ReferenceForbidden, "Symlink or reparse-point metadata references are forbidden.");
        }

        return fullPath;
    }
}
