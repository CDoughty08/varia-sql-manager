using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace Varia.Ssis.Core;

/// <summary>
/// Enforces canonical workspace-root containment for SSIS solution, project, package, and sidecar files.
/// Refuses traversal (<c>..</c>), UNC shares, NT/Win32 device paths, NTFS Alternate Data Streams,
/// Windows reserved device names, <c>.git</c> segments, and symlinks/reparse points that escape root or dangle.
/// </summary>
public static partial class SsisPathGuard
{
    public const int MaxPathLength = 4096;
    private const int MaxSymlinkHops = 32;

    private static readonly HashSet<string> WindowsReservedNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "CON", "PRN", "AUX", "NUL",
        "COM0", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
        "COM\u00B9", "COM\u00B2", "COM\u00B3",
        "LPT0", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
        "LPT\u00B9", "LPT\u00B2", "LPT\u00B3",
    };

    private static StringComparison PathComparison =>
        OperatingSystem.IsWindows() || OperatingSystem.IsMacOS()
            ? StringComparison.OrdinalIgnoreCase
            : StringComparison.Ordinal;

    /// <summary>
    /// Validates and canonicalizes an existing workspace root directory.
    /// </summary>
    public static string CanonicalizeRoot(string rootPath)
    {
        ValidateRawPathSyntax(rootPath, isRoot: true);

        if (!Path.IsPathFullyQualified(rootPath))
        {
            throw Refused("Workspace root path must be fully qualified.");
        }

        // Refuse '..' traversal segments inside the root path itself.
        var rootPrefixLen = GetRootPrefixLength(rootPath);
        if (rootPath[rootPrefixLen..].Split(['\\', '/'], StringSplitOptions.RemoveEmptyEntries).Contains(".."))
        {
            throw Refused("Workspace root path must not contain parent directory traversal ('..').");
        }

        if (HasUnsafeLinkChain(rootPath))
        {
            throw Refused("Workspace root traverses an unsafe link target.");
        }

        if (!Directory.Exists(rootPath))
        {
            throw Refused("Workspace root directory does not exist.");
        }

        var canonical = ResolveCanonicalExistingPath(rootPath)
            ?? throw Refused("Workspace root could not be canonicalized to a local directory.");

        ValidateRawPathSyntax(canonical, isRoot: true);
        if (!Directory.Exists(canonical))
        {
            throw Refused("Workspace root does not resolve to a directory.");
        }

        return TrimTrailingSeparator(canonical);
    }

    /// <summary>
    /// Validates an arbitrary local regular file path (such as a user-picked plugin archive) before any I/O:
    /// refuses UNC shares, NT/Win32 device paths, drive-relative paths, ADS, parent traversal (<c>..</c>),
    /// symlink/junction ancestor segments, and non-regular files (directories, devices, reparse points).
    /// </summary>
    public static string ValidateLocalRegularFilePath(string filePath)
    {
        ValidateRawPathSyntax(filePath, isRoot: true);

        if (!Path.IsPathFullyQualified(filePath))
        {
            throw Refused("File path must be fully qualified.");
        }

        var rootPrefixLen = GetRootPrefixLength(filePath);
        var rawSegments = filePath[rootPrefixLen..].Split(['\\', '/'], StringSplitOptions.RemoveEmptyEntries);
        foreach (var seg in rawSegments)
        {
            if (seg == "..")
            {
                throw Refused("File path must not contain parent directory traversal ('..').");
            }
            var trimmedEnd = seg.TrimEnd('.', ' ');
            var dotIdx = trimmedEnd.IndexOf('.');
            var stem = dotIdx >= 0 ? trimmedEnd[..dotIdx] : trimmedEnd;
            if (WindowsReservedNames.Contains(stem))
            {
                throw Refused($"Windows reserved device name '{stem}' is prohibited.");
            }
        }

        if (HasUnsafeLinkChain(filePath))
        {
            throw Refused("File path traverses an unsafe symbolic link or reparse point.");
        }

        var fullPath = Path.GetFullPath(filePath);
        ValidateRawPathSyntax(fullPath, isRoot: true);

        // Reject symlink/junction ancestors (allowing macOS's standard OS root symlinks /var -> private/var, /tmp -> private/tmp).
        var root = Path.GetPathRoot(fullPath)
            ?? throw Refused("File path root could not be resolved.");
        var parts = fullPath[root.Length..].Split(
            OperatingSystem.IsWindows() ? ['\\', '/'] : ['/'],
            StringSplitOptions.RemoveEmptyEntries);
        var current = root;
        for (var i = 0; i < parts.Length; i++)
        {
            current = Path.Combine(current, parts[i]);
            var entry = InspectPathEntry(current);
            var isLeaf = i == parts.Length - 1;
            if (!entry.Exists)
            {
                if (entry.IsReparseOrLink)
                {
                    throw Refused("File path contains a dangling symbolic link or reparse point.");
                }
                if (isLeaf)
                {
                    throw new FileNotFoundException("File not found.", fullPath);
                }
                throw new DirectoryNotFoundException($"Directory not found for path '{fullPath}'.");
            }

            var isBenignMacOsRootLink = !isLeaf
                && i == 0
                && OperatingSystem.IsMacOS()
                && entry.LinkTarget is { } macTarget
                && (string.Equals(parts[0], "var", StringComparison.Ordinal) && macTarget.TrimStart('/').Equals("private/var", StringComparison.Ordinal)
                    || string.Equals(parts[0], "tmp", StringComparison.Ordinal) && macTarget.TrimStart('/').Equals("private/tmp", StringComparison.Ordinal));

            if (!isBenignMacOsRootLink)
            {
                if (isLeaf && entry.IsReparseOrLink)
                {
                    throw Refused("Target file must be a regular local file (not a symbolic link or reparse point).");
                }
                if (!isLeaf && entry.LinkTarget is not null)
                {
                    throw Refused("Ancestor directory must not be a symbolic link or junction.");
                }
            }
        }

        var attrs = File.GetAttributes(fullPath);
        if ((attrs & (FileAttributes.Directory | FileAttributes.ReparsePoint | FileAttributes.Device)) != 0)
        {
            throw Refused("Target file must be a regular local file.");
        }

        var canonical = ResolveCanonicalExistingPath(fullPath)
            ?? throw Refused("File path could not be canonicalized to a local file.");
        ValidateRawPathSyntax(canonical, isRoot: true);
        return canonical;
    }

    /// <summary>
    /// Resolves <paramref name="candidatePath"/> (relative or absolute) and verifies it stays strictly contained
    /// inside <paramref name="rootPath"/> after resolving symlinks, junctions, and reparse points.
    /// </summary>
    public static string ResolveContainedPath(string rootPath, string candidatePath, bool allowRoot = false)
    {
        var canonicalRoot = CanonicalizeRoot(rootPath);
        return ResolveContainedUnderCanonicalRoot(canonicalRoot, candidatePath, allowRoot, canonicalizeRegularSegments: true);
    }

    /// <summary>
    /// Resolves <paramref name="candidatePath"/> under an ALREADY-canonicalized <paramref name="canonicalRoot"/>
    /// (returned by <see cref="CanonicalizeRoot"/>), avoiding redundant ancestor walks from the filesystem root.
    /// When <paramref name="canonicalizeRegularSegments"/> is false, non-symlink, non-8.3 regular path segments
    /// skip per-file <c>GetFinalPathNameByHandleW</c>/<c>realpath</c> calls while still enforcing full symlink,
    /// reparse-point, UNC, device-path, ADS, traversal, and containment checks.
    /// </summary>
    public static string ResolveContainedFromCanonicalRoot(
        string canonicalRoot,
        string candidatePath,
        bool allowRoot = false,
        bool canonicalizeRegularSegments = true)
    {
        ValidateRawPathSyntax(canonicalRoot, isRoot: true);
        if (!Path.IsPathFullyQualified(canonicalRoot))
        {
            throw Refused("Workspace root path must be fully qualified.");
        }
        return ResolveContainedUnderCanonicalRoot(
            TrimTrailingSeparator(canonicalRoot),
            candidatePath,
            allowRoot,
            canonicalizeRegularSegments);
    }

    public static bool TryResolveContainedFromCanonicalRoot(
        string canonicalRoot,
        string candidatePath,
        out string resolvedPath,
        out string? errorCode,
        bool allowRoot = false,
        bool canonicalizeRegularSegments = true)
    {
        try
        {
            resolvedPath = ResolveContainedFromCanonicalRoot(canonicalRoot, candidatePath, allowRoot, canonicalizeRegularSegments);
            errorCode = null;
            return true;
        }
        catch (SsisCoreException error)
        {
            resolvedPath = string.Empty;
            errorCode = error.Code;
            return false;
        }
    }

    public static bool TryResolveContainedPath(
        string rootPath,
        string candidatePath,
        out string resolvedPath,
        out string? errorCode,
        bool allowRoot = false)
    {
        try
        {
            resolvedPath = ResolveContainedPath(rootPath, candidatePath, allowRoot);
            errorCode = null;
            return true;
        }
        catch (SsisCoreException error)
        {
            resolvedPath = string.Empty;
            errorCode = error.Code;
            return false;
        }
    }

    /// <summary>
    /// Normalizes a relative SSIS path (e.g., from a <c>.sln</c> or <c>.dtproj</c>) to forward slashes while rejecting
    /// rooted paths, traversal, ADS, reserved device names, and <c>.git</c> segments.
    /// </summary>
    public static string NormalizeRelativeSsisPath(string relativePath)
    {
        ValidateRawPathSyntax(relativePath, isRoot: false);

        if (IsRootedSyntax(relativePath))
        {
            throw Refused("SSIS relative path must not be rooted.");
        }

        var segments = SplitAndValidateRelativeSegments(relativePath);
        if (segments.Count == 0)
        {
            throw Refused("SSIS relative path must not be empty.");
        }

        return string.Join('/', segments);
    }

    internal static string ResolveContainedUnderCanonicalRoot(
        string canonicalRoot,
        string candidatePath,
        bool allowRoot,
        bool canonicalizeRegularSegments = true)
    {
        ValidateRawPathSyntax(candidatePath, isRoot: false);

        List<string> relativeSegments;
        if (IsRootedSyntax(candidatePath))
        {
            relativeSegments = ExtractRelativeSegmentsFromAbsolute(canonicalRoot, candidatePath);
        }
        else
        {
            relativeSegments = SplitAndValidateRelativeSegments(candidatePath);
        }

        if (relativeSegments.Count == 0)
        {
            if (allowRoot)
            {
                return canonicalRoot;
            }
            throw Refused("Target path resolves to the workspace root directory itself.");
        }

        var resolved = WalkAndValidateLinks(canonicalRoot, relativeSegments, canonicalizeRegularSegments);
        if (!IsContained(canonicalRoot, resolved, allowRoot))
        {
            throw Refused("Resolved path escapes the workspace root.");
        }

        return resolved;
    }

    private static List<string> ExtractRelativeSegmentsFromAbsolute(string canonicalRoot, string candidatePath)
    {
        if (!Path.IsPathFullyQualified(candidatePath))
        {
            throw Refused("Absolute path is not fully qualified.");
        }

        // Split raw path WITHOUT calling Path.GetFullPath first, so '..' traversal is refused before lexical collapse
        // and trailing dots/spaces inside canonicalRoot are preserved for ValidateSegment.
        var rawRootLen = GetRootPrefixLength(candidatePath);
        var rawRoot = candidatePath[..rawRootLen];
        var rawParts = candidatePath[rawRootLen..]
            .Split(['\\', '/'], StringSplitOptions.RemoveEmptyEntries);

        var cleanedRawParts = new List<string>(rawParts.Length);
        foreach (var part in rawParts)
        {
            if (part == "..")
            {
                throw Refused("Parent directory traversal ('..') is prohibited.");
            }
            if (part == ".")
            {
                continue;
            }
            cleanedRawParts.Add(part);
        }

        // Case 1: canonicalRoot is itself the filesystem root (e.g. "/" or "C:\").
        var normalizedRawRoot = TrimTrailingSeparator(Path.GetFullPath(rawRoot));
        if (string.Equals(normalizedRawRoot, canonicalRoot, PathComparison))
        {
            foreach (var segment in cleanedRawParts)
            {
                ValidateSegment(segment);
            }
            return cleanedRawParts;
        }

        // Case 2: Walk ancestor prefixes of the raw absolute path to locate canonicalRoot (either directly or after
        // resolving benign ancestor symlinks/short names such as macOS /var -> /private/var). Full workspace
        // ValidateSegment rules apply strictly to the segments INSIDE canonicalRoot, never to benign ancestors above it.
        var prefix = normalizedRawRoot;
        for (var i = 0; i < cleanedRawParts.Count; i++)
        {
            prefix = Path.Combine(prefix, cleanedRawParts[i]);

            var directMatch = string.Equals(TrimTrailingSeparator(prefix), canonicalRoot, PathComparison);
            var canonicalMatch = false;
            if (!directMatch)
            {
                if (HasUnsafeLinkChain(prefix))
                {
                    throw Refused("Candidate path traverses an unsafe link target.");
                }
                canonicalMatch = ResolveCanonicalExistingPath(prefix) is { } canonicalPrefix
                    && string.Equals(TrimTrailingSeparator(canonicalPrefix), canonicalRoot, PathComparison);
            }

            if (directMatch || canonicalMatch)
            {
                var remaining = cleanedRawParts.GetRange(i + 1, cleanedRawParts.Count - (i + 1));
                foreach (var segment in remaining)
                {
                    ValidateSegment(segment);
                }
                return remaining;
            }
        }

        throw Refused("Candidate path is outside the workspace root.");
    }

    private static string WalkAndValidateLinks(string canonicalRoot, List<string> initialSegments, bool canonicalizeRegularSegments = true)
    {
        var pending = new Queue<string>(initialSegments);
        var current = canonicalRoot;
        var hops = 0;

        while (pending.Count > 0)
        {
            var segment = pending.Dequeue();
            ValidateSegment(segment);
            var next = Path.Combine(current, segment);

            var entryState = InspectPathEntry(next);
            if (entryState.IsReparseOrLink)
            {
                if (++hops > MaxSymlinkHops)
                {
                    throw Refused("Path exceeds maximum symbolic link resolution depth.");
                }

                if (entryState.LinkTarget is { } rawTarget && IsUnsafeLinkTarget(rawTarget))
                {
                    throw Refused("Symbolic link target points to a forbidden device or network path.");
                }

                if (HasUnsafeLinkChain(next))
                {
                    throw Refused("Symbolic link chain points to a forbidden device or network path.");
                }

                var canonicalTarget = ResolveCanonicalExistingPath(next)
                    ?? throw Refused("Dangling or unreadable symbolic link is prohibited.");

                ValidateRawPathSyntax(canonicalTarget, isRoot: false);
                canonicalTarget = TrimTrailingSeparator(canonicalTarget);

                if (!IsContained(canonicalRoot, canonicalTarget, allowRoot: true))
                {
                    throw Refused("Symbolic link or reparse point escapes the workspace root.");
                }

                // Re-validate every segment relative to canonicalRoot after following the link.
                if (!string.Equals(canonicalTarget, canonicalRoot, PathComparison))
                {
                    var targetTail = canonicalTarget[canonicalRoot.Length..].TrimStart('\\', '/');
                    _ = SplitAndValidateRelativeSegments(targetTail);
                }

                current = canonicalTarget;
            }
            else if (entryState.Exists)
            {
                if (!canonicalizeRegularSegments && (!OperatingSystem.IsWindows() || !segment.Contains('~')))
                {
                    if (!IsContained(canonicalRoot, next, allowRoot: true))
                    {
                        throw Refused("Path resolves outside the workspace root.");
                    }
                    current = next;
                }
                else
                {
                    // Verify canonical spelling of existing segment still stays contained (guards against OS-level aliasing).
                    var canonicalStep = ResolveCanonicalExistingPath(next);
                    if (canonicalStep is not null)
                    {
                        canonicalStep = TrimTrailingSeparator(canonicalStep);
                        if (!IsContained(canonicalRoot, canonicalStep, allowRoot: true))
                        {
                            throw Refused("Path resolves outside the workspace root.");
                        }
                        current = canonicalStep;
                    }
                    else
                    {
                        current = next;
                    }
                }
            }
            else
            {
                // Non-existent path (e.g., new file or directory to be created): validate remaining segments lexically.
                current = next;
                while (pending.Count > 0)
                {
                    var rem = pending.Dequeue();
                    ValidateSegment(rem);
                    current = Path.Combine(current, rem);
                }
            }
        }

        return current;
    }

    private static void ValidateRawPathSyntax(string? path, bool isRoot)
    {
        if (string.IsNullOrWhiteSpace(path))
        {
            throw Refused("Path must not be empty.");
        }

        if (path.Length > MaxPathLength)
        {
            throw Refused($"Path exceeds maximum length of {MaxPathLength} characters.");
        }

        foreach (var ch in path)
        {
            if (ch == '\0' || ch < 0x20 || ch == 0x7F)
            {
                throw Refused("Path contains forbidden control characters.");
            }
        }

        // Refuse UNC shares and Win32/NT device prefixes on ALL platforms before any OS call.
        if (path.StartsWith(@"\\", StringComparison.Ordinal)
            || path.StartsWith("//", StringComparison.Ordinal)
            || path.StartsWith(@"\??\", StringComparison.Ordinal)
            || path.StartsWith("/??/", StringComparison.Ordinal)
            || path.StartsWith(@"\/", StringComparison.Ordinal)
            || path.StartsWith(@"/\", StringComparison.Ordinal))
        {
            throw Refused("UNC shares and NT/Win32 device paths are prohibited.");
        }

        // Refuse Windows drive-relative paths such as "C:foo.dtsx" (colon without following separator).
        if (path.Length >= 2 && char.IsAsciiLetter(path[0]) && path[1] == ':')
        {
            if (path.Length == 2 || path[2] is not ('\\' or '/'))
            {
                throw Refused("Drive-relative paths are prohibited.");
            }
            if (!isRoot && !OperatingSystem.IsWindows())
            {
                throw Refused("Windows drive-qualified paths are prohibited on this platform.");
            }
        }

        // Check for colons anywhere past an optional single drive prefix (refuses NTFS Alternate Data Streams).
        var colonSearchStart = (path.Length >= 3 && char.IsAsciiLetter(path[0]) && path[1] == ':' && path[2] is '\\' or '/') ? 3 : 0;
        if (path.IndexOf(':', colonSearchStart) >= 0)
        {
            throw Refused("Colons and NTFS Alternate Data Streams are prohibited.");
        }
    }

    private static bool IsRootedSyntax(string path)
    {
        if (path.Length == 0)
        {
            return false;
        }
        if (path[0] is '/' or '\\')
        {
            return true;
        }
        return path.Length >= 3 && char.IsAsciiLetter(path[0]) && path[1] == ':' && path[2] is '\\' or '/';
    }

    private static int GetRootPrefixLength(string path)
    {
        if (path.Length >= 3 && char.IsAsciiLetter(path[0]) && path[1] == ':' && path[2] is '\\' or '/')
        {
            return 3;
        }
        if (path.Length >= 1 && path[0] is '/' or '\\')
        {
            return 1;
        }
        return 0;
    }

    private static List<string> SplitAndValidateRelativeSegments(string relative)
    {
        var result = new List<string>();
        var rawParts = relative.Split(['\\', '/'], StringSplitOptions.RemoveEmptyEntries);
        foreach (var part in rawParts)
        {
            if (part == ".")
            {
                continue;
            }
            ValidateSegment(part);
            result.Add(part);
        }
        return result;
    }

    private static void ValidateSegment(string segment)
    {
        if (segment.Length == 0)
        {
            throw Refused("Path contains an empty segment.");
        }

        if (segment == "..")
        {
            throw Refused("Parent directory traversal ('..') is prohibited.");
        }

        if (segment.Contains(':', StringComparison.Ordinal))
        {
            throw Refused("Colons and NTFS Alternate Data Streams are prohibited.");
        }

        if (segment.IndexOfAny(['*', '?', '"', '<', '>', '|']) >= 0)
        {
            throw Refused("Path contains forbidden wildcard or shell characters.");
        }

        // Windows silently strips trailing dots and spaces, which can smuggle reserved names or bypass extensions.
        if (segment.EndsWith('.') || segment.EndsWith(' '))
        {
            throw Refused("Path segments ending with a dot or space are prohibited.");
        }

        if (segment.Equals(".git", StringComparison.OrdinalIgnoreCase))
        {
            throw Refused("Access to '.git' directories is prohibited.");
        }

        // Windows reserved device names apply regardless of extension (e.g. "CON.dtsx", "nul.txt", "COM1.xml").
        var dot = segment.IndexOf('.');
        var stem = (dot >= 0 ? segment[..dot] : segment).TrimEnd(' ', '.');
        if (WindowsReservedNames.Contains(stem))
        {
            throw Refused($"Windows reserved device name '{stem}' is prohibited.");
        }
    }

    private static bool IsContained(string canonicalRoot, string candidate, bool allowRoot)
    {
        var normalizedRoot = TrimTrailingSeparator(canonicalRoot);
        var normalizedCandidate = TrimTrailingSeparator(candidate);

        if (string.Equals(normalizedCandidate, normalizedRoot, PathComparison))
        {
            return allowRoot;
        }

        var prefix = normalizedRoot.EndsWith(Path.DirectorySeparatorChar)
            ? normalizedRoot
            : normalizedRoot + Path.DirectorySeparatorChar;
        return normalizedCandidate.StartsWith(prefix, PathComparison);
    }

    private static string TrimTrailingSeparator(string path)
    {
        var root = Path.GetPathRoot(path);
        if (root is not null && string.Equals(path, root, PathComparison))
        {
            return path;
        }
        return path.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
    }

    private static bool IsUnsafeLinkTarget(string target)
    {
        if (string.IsNullOrWhiteSpace(target) || target.Contains('\0'))
        {
            return true;
        }

        if (target.StartsWith(@"\\", StringComparison.Ordinal)
            || target.StartsWith("//", StringComparison.Ordinal)
            || target.StartsWith(@"\??\", StringComparison.Ordinal)
            || target.StartsWith("/??/", StringComparison.Ordinal))
        {
            return true;
        }

        // Refuse NTFS Alternate Data Streams inside link targets before resolving.
        var colonStart = (target.Length >= 3 && char.IsAsciiLetter(target[0]) && target[1] == ':' && target[2] is '\\' or '/') ? 3 : 0;
        if (target.IndexOf(':', colonStart) >= 0)
        {
            return true;
        }

        if (OperatingSystem.IsWindows() && !Path.IsPathRooted(target))
        {
            var first = target.Split(['\\', '/'], 2)[0];
            if (first.Equals("GLOBALROOT", StringComparison.OrdinalIgnoreCase)
                || first.Equals("Global", StringComparison.OrdinalIgnoreCase)
                || first.Equals("UNC", StringComparison.OrdinalIgnoreCase)
                || first.StartsWith("Volume{", StringComparison.OrdinalIgnoreCase)
                || first is "?" or "??"
                || first.Contains(':'))
            {
                return true;
            }
        }

        return false;
    }

    private static bool HasUnsafeLinkChain(string path)
    {
        var hops = 0;
        var pending = path;
        while (true)
        {
            if (IsUnsafeLinkTarget(pending))
            {
                return true;
            }

            string full;
            try
            {
                full = Path.GetFullPath(pending);
            }
            catch (Exception error) when (error is ArgumentException or NotSupportedException or PathTooLongException)
            {
                return true;
            }

            var root = Path.GetPathRoot(full);
            if (string.IsNullOrEmpty(root))
            {
                return true;
            }

            var parts = full[root.Length..].Split(
                OperatingSystem.IsWindows() ? ['\\', '/'] : ['/'],
                StringSplitOptions.RemoveEmptyEntries);
            var current = root;
            string? next = null;

            for (var i = 0; i < parts.Length && next is null; i++)
            {
                current = Path.Combine(current, parts[i]);
                var entry = InspectPathEntry(current);
                if (entry.LinkTarget is not { } target)
                {
                    continue;
                }

                if (++hops > MaxSymlinkHops || IsUnsafeLinkTarget(target))
                {
                    return true;
                }

                var parent = Path.GetDirectoryName(current);
                var resolved = Path.IsPathRooted(target)
                    ? target
                    : (parent is not null ? Path.Combine(parent, target) : target);
                next = Path.Combine([resolved, .. parts[(i + 1)..]]);
            }

            if (next is null)
            {
                return false;
            }
            pending = next;
        }
    }

    private readonly record struct PathEntryState(bool Exists, bool IsReparseOrLink, string? LinkTarget);

    private static PathEntryState InspectPathEntry(string path)
    {
        try
        {
            var attrs = File.GetAttributes(path);
            if ((attrs & FileAttributes.ReparsePoint) == 0)
            {
                return new(true, false, null);
            }

            if ((attrs & FileAttributes.Directory) != 0)
            {
                var dirLink = new DirectoryInfo(path).LinkTarget;
                return new(true, true, dirLink);
            }

            var fileLink = new FileInfo(path).LinkTarget;
            return new(true, true, fileLink);
        }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException)
        {
            // Check for dangling symlink whose target is gone.
            try
            {
                var target = File.ResolveLinkTarget(path, returnFinalTarget: false);
                if (target is not null)
                {
                    return new(false, true, target.FullName);
                }
            }
            catch (Exception linkError) when (linkError is FileNotFoundException or DirectoryNotFoundException)
            {
                return new(false, false, null);
            }
            catch (Exception linkError) when (linkError is IOException or UnauthorizedAccessException)
            {
                return new(false, true, null);
            }

            return new(false, false, null);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or NotSupportedException or ArgumentException)
        {
            throw Refused("Path could not be inspected safely.");
        }
    }

    private static string? ResolveCanonicalExistingPath(string path)
    {
        if (OperatingSystem.IsWindows())
        {
            return NativePath.CanonicalWindows(path);
        }
        return NativePath.RealUnix(path);
    }

    private static SsisCoreException Refused(string message) => new(SsisErrorCodes.PathViolation, message);

    private static class NativePath
    {
        private const uint FileReadAttributes = 0x80;
        private const uint ShareAll = 7;
        private const uint OpenExisting = 3;
        private const uint BackupSemantics = 0x02000000;

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, [Out] char[] path, uint length, uint flags);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);

        [DllImport("libc", EntryPoint = "realpath", SetLastError = true)]
        private static extern IntPtr RealPath([MarshalAs(UnmanagedType.LPUTF8Str)] string path, IntPtr resolved);

        [DllImport("libc", EntryPoint = "free")]
        private static extern void Free(IntPtr pointer);

        public static string? CanonicalWindows(string path)
        {
            using var handle = CreateFileW(path, FileReadAttributes, ShareAll, IntPtr.Zero, OpenExisting, BackupSemantics, IntPtr.Zero);
            if (handle.IsInvalid)
            {
                return null;
            }

            var buffer = new char[1024];
            var length = GetFinalPathNameByHandleW(handle, buffer, (uint)buffer.Length, 0);
            if (length > buffer.Length)
            {
                buffer = new char[length];
                length = GetFinalPathNameByHandleW(handle, buffer, (uint)buffer.Length, 0);
            }
            if (length == 0 || length > buffer.Length)
            {
                return null;
            }

            var resolved = new string(buffer, 0, (int)length);
            if (resolved.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase))
            {
                return null;
            }
            return resolved.StartsWith(@"\\?\", StringComparison.Ordinal) ? resolved[4..] : null;
        }

        public static string? RealUnix(string path)
        {
            var pointer = RealPath(path, IntPtr.Zero);
            if (pointer == IntPtr.Zero)
            {
                return null;
            }
            try
            {
                return Marshal.PtrToStringUTF8(pointer);
            }
            finally
            {
                Free(pointer);
            }
        }
    }
}
