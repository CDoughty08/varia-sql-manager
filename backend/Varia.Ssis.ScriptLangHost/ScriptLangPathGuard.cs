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
    /// control characters, non-DLL files, missing files, symlinks/reparse points on the leaf file or
    /// any ancestor directory, and non-allowlisted names.
    /// </summary>
    public static string ValidateAllowlistedReferencePath(
        string? rawPath,
        IReadOnlySet<string> allowedAssemblyFileNames)
    {
        var fullPath = ValidateRawAbsoluteReferencePath(rawPath);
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

        EnsureNoReparsePointsOnFileAndAncestors(fullPath, fileName);
        return fullPath;
    }

    /// <summary>
    /// Validates an absolute local reference or SDK artifact path (DLL, XML doc, or .nupkg),
    /// rejecting UNC/device/ADS syntax and symlinks/reparse points on the file or any ancestor directory.
    /// </summary>
    public static string ValidateSafeReferenceFilePath(string? rawPath)
    {
        var fullPath = ValidateRawAbsoluteReferencePath(rawPath);
        EnsureNoReparsePointsOnFileAndAncestors(fullPath, Path.GetFileName(fullPath));
        return fullPath;
    }

    /// <summary>
    /// Validates an absolute local reference directory path, rejecting UNC/device/ADS syntax and
    /// symlinks/reparse points on the directory itself or any ancestor directory. Returns <c>null</c>
    /// when the directory does not exist (and no ancestor is a reparse point).
    /// </summary>
    public static string? ValidateSafeReferenceDirectoryIfExists(string? rawDirPath)
    {
        var fullDir = ValidateRawAbsoluteReferencePath(rawDirPath);
        var trimmed = TrimTrailingDirectorySeparators(fullDir);
        EnsureNoReparsePointsInPathSegments(trimmed, checkLeafAsDirectory: true, out var leafExists);
        return leafExists ? trimmed : null;
    }

    private static string ValidateRawAbsoluteReferencePath(string? rawPath)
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

        return Path.GetFullPath(rawPath);
    }

    /// <summary>
    /// Validates a candidate reference file path (syntax, ancestor reparse points, and leaf reparse points)
    /// BEFORE checking existence, so a leaf symlink/reparse point is never followed by <c>File.Exists</c>.
    /// Returns <see langword="false"/> if the file does not exist; throws <see cref="ScriptLangException"/>
    /// (<see cref="ScriptLangErrorCodes.ReferenceForbidden"/>) if the path or any ancestor/leaf is unsafe.
    /// </summary>
    public static bool TryValidateExistingSafeReferenceFilePath(string rawPath, out string? safeFullPath)
    {
        safeFullPath = null;
        var fullPath = ValidateRawAbsoluteReferencePath(rawPath);
        EnsureNoReparsePointsInPathSegments(fullPath, checkLeafAsDirectory: false, out _);

        var info = new FileInfo(fullPath);
        if (IsReparsePointOrLink(info, fullPath, isDirectory: false))
        {
            throw new ScriptLangException(ScriptLangErrorCodes.ReferenceForbidden, "Symlink or reparse-point metadata references are forbidden.");
        }

        if (!info.Exists)
        {
            return false;
        }

        safeFullPath = fullPath;
        return true;
    }

    private static void EnsureNoReparsePointsOnFileAndAncestors(string fullPath, string displayFileName)
    {
        // Walk ancestors top-down BEFORE touching the leaf file so an ancestor junction/symlink
        // pointing to a UNC share or external location is never traversed by File.Exists.
        EnsureNoReparsePointsInPathSegments(fullPath, checkLeafAsDirectory: false, out _);

        var info = new FileInfo(fullPath);
        if (IsReparsePointOrLink(info, fullPath, isDirectory: false))
        {
            throw new ScriptLangException(ScriptLangErrorCodes.ReferenceForbidden, "Symlink or reparse-point metadata references are forbidden.");
        }

        if (!info.Exists)
        {
            throw new ScriptLangException(ScriptLangErrorCodes.NotFound, $"Allowlisted metadata reference '{displayFileName}' was not found.");
        }
    }

    private static void EnsureNoReparsePointsInPathSegments(string fullPath, bool checkLeafAsDirectory, out bool leafExists)
    {
        leafExists = false;
        var root = Path.GetPathRoot(fullPath);
        if (string.IsNullOrEmpty(root))
        {
            throw new ScriptLangException(ScriptLangErrorCodes.ReferenceForbidden, "Metadata reference path must be rooted.");
        }

        var remainder = fullPath.Length > root.Length ? fullPath[root.Length..] : string.Empty;
        var segments = remainder.Split([Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar], StringSplitOptions.RemoveEmptyEntries);
        var dirSegmentCount = checkLeafAsDirectory ? segments.Length : Math.Max(0, segments.Length - 1);

        var current = root;
        for (var i = 0; i < dirSegmentCount; i++)
        {
            current = Path.Combine(current, segments[i]);
            var dirInfo = new DirectoryInfo(current);
            if (IsReparsePointOrLink(dirInfo, current, isDirectory: true))
            {
                if (IsMacOsSipRootAlias(current, dirInfo.LinkTarget))
                {
                    continue;
                }
                throw new ScriptLangException(
                    ScriptLangErrorCodes.ReferenceForbidden,
                    "Symlink or reparse-point ancestor directories are forbidden for metadata references.");
            }
            if (!dirInfo.Exists)
            {
                return;
            }
        }

        if (checkLeafAsDirectory)
        {
            leafExists = Directory.Exists(fullPath);
        }
    }

    private static bool IsReparsePointOrLink(FileSystemInfo info, string path, bool isDirectory)
    {
        try
        {
            if (info.LinkTarget is not null)
            {
                return true;
            }
        }
        catch (IOException)
        {
            // Fall through to attribute inspection.
        }
        catch (UnauthorizedAccessException)
        {
            throw new ScriptLangException(
                ScriptLangErrorCodes.ReferenceForbidden,
                isDirectory
                    ? "Unable to verify ancestor directory safety for metadata reference."
                    : "Unable to verify file safety for metadata reference.");
        }

        try
        {
            var attrs = File.GetAttributes(path);
            return (attrs & FileAttributes.ReparsePoint) != 0;
        }
        catch (FileNotFoundException)
        {
            return false;
        }
        catch (DirectoryNotFoundException)
        {
            return false;
        }
        catch (UnauthorizedAccessException)
        {
            throw new ScriptLangException(
                ScriptLangErrorCodes.ReferenceForbidden,
                isDirectory
                    ? "Unable to verify ancestor directory safety for metadata reference."
                    : "Unable to verify file safety for metadata reference.");
        }
        catch (IOException)
        {
            // Fail closed on any I/O error while inspecting attributes (e.g., broken/unreadable reparse point).
            throw new ScriptLangException(
                ScriptLangErrorCodes.ReferenceForbidden,
                isDirectory
                    ? "Unable to verify ancestor directory safety for metadata reference."
                    : "Unable to verify file safety for metadata reference.");
        }
    }

    private static bool IsMacOsSipRootAlias(string fullPath, string? linkTarget)
    {
        if (!OperatingSystem.IsMacOS() || string.IsNullOrEmpty(linkTarget))
        {
            return false;
        }
        return (fullPath == "/var" && linkTarget == "private/var")
            || (fullPath == "/tmp" && linkTarget == "private/tmp")
            || (fullPath == "/etc" && linkTarget == "private/etc");
    }

    private static string TrimTrailingDirectorySeparators(string fullPath)
    {
        var root = Path.GetPathRoot(fullPath);
        if (string.IsNullOrEmpty(root) || fullPath.Length <= root.Length)
        {
            return fullPath;
        }
        return fullPath.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
    }
}
