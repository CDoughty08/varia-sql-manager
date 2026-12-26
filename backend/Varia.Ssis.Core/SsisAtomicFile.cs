using System.Text;

namespace Varia.Ssis.Core;

/// <summary>
/// Shared atomic file replacement and UTF-8/binary write helpers with bounded Windows transient retry
/// on <see cref="UnauthorizedAccessException"/> and sharing/lock <see cref="IOException"/> contention.
/// </summary>
public static class SsisAtomicFile
{
    internal const int MaxReplaceAttempts = 8;

    private const int Win32AccessDenied = 5;
    private const int Win32SharingViolation = 32;
    private const int Win32LockViolation = 33;
    private const int Win32UnableToRemoveReplaced = 1175;
    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false);

    private static bool IsTransientWindowsMoveError(Exception error, string targetPath)
    {
        if (error is UnauthorizedAccessException)
        {
            return !IsReadOnlyTarget(targetPath);
        }

        if (error is IOException io)
        {
            var code = io.HResult & 0xFFFF;
            return code is Win32AccessDenied or Win32SharingViolation or Win32LockViolation or Win32UnableToRemoveReplaced;
        }

        return false;
    }

    private static bool IsReadOnlyTarget(string targetPath)
    {
        try
        {
            if (!File.Exists(targetPath)) return false;
            var attrs = File.GetAttributes(targetPath);
            return (attrs & (FileAttributes.ReadOnly | FileAttributes.Directory)) != 0;
        }
        catch
        {
            return false;
        }
    }

    /// <summary>
    /// Moves <paramref name="sourcePath"/> over <paramref name="targetPath"/> atomically, retrying transient
    /// Windows AV/indexer/handle contention with bounded exponential backoff.
    /// </summary>
    public static void ReplaceFile(string sourcePath, string targetPath) =>
        ReplaceFileCore(
            sourcePath,
            targetPath,
            OperatingSystem.IsWindows(),
            static (src, dst) => File.Move(src, dst, overwrite: true),
            Thread.Sleep);

    /// <summary>
    /// Moves <paramref name="sourcePath"/> to <paramref name="targetPath"/> without overwriting an existing destination,
    /// retrying transient Windows handle contention with bounded backoff.
    /// </summary>
    public static void MoveWithRetry(string sourcePath, string targetPath) =>
        ReplaceFileCore(
            sourcePath,
            targetPath,
            OperatingSystem.IsWindows(),
            static (src, dst) => File.Move(src, dst, overwrite: false),
            Thread.Sleep);

    internal static T RetryTransientWindows<T>(
        string targetPath,
        bool retryTransient,
        Func<T> action,
        Action<int> sleep)
    {
        for (var attempt = 0; ; attempt++)
        {
            try
            {
                return action();
            }
            catch (Exception error) when (
                retryTransient
                && attempt + 1 < MaxReplaceAttempts
                && IsTransientWindowsMoveError(error, targetPath))
            {
                var delayMs = Math.Min(25 * (1 << attempt), 500);
                sleep(delayMs);
            }
        }
    }

    internal static void ReplaceFileCore(
        string sourcePath,
        string targetPath,
        bool retryTransient,
        Action<string, string> move,
        Action<int> sleep) =>
        RetryTransientWindows<int>(targetPath, retryTransient, () => { move(sourcePath, targetPath); return 0; }, sleep);

    /// <summary>
    /// Opens a read-only <see cref="FileStream"/> with <see cref="FileShare.ReadWrite"/> | <see cref="FileShare.Delete"/>
    /// and retries transient Windows sharing/access contention.
    /// </summary>
    public static FileStream OpenReadShared(
        string targetPath,
        int bufferSize = 65536,
        FileOptions options = FileOptions.None) =>
        RetryTransientWindows(
            targetPath,
            OperatingSystem.IsWindows(),
            () => new FileStream(
                targetPath,
                FileMode.Open,
                FileAccess.Read,
                FileShare.ReadWrite | FileShare.Delete,
                bufferSize,
                options),
            Thread.Sleep);

    /// <summary>
    /// Reads UTF-8 text using <see cref="FileShare.ReadWrite"/> | <see cref="FileShare.Delete"/> and retries
    /// transient Windows sharing/access contention.
    /// </summary>
    public static string ReadAllTextShared(string targetPath)
    {
        using var stream = OpenReadShared(targetPath, 4096);
        using var reader = new StreamReader(stream, Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
        return reader.ReadToEnd();
    }

    /// <summary>
    /// Writes <paramref name="content"/> as UTF-8 without BOM to a sibling temp file and replaces <paramref name="targetPath"/>.
    /// </summary>
    public static void WriteUtf8Atomic(string targetPath, string content, bool createDirectory = false)
    {
        if (createDirectory)
        {
            var dir = Path.GetDirectoryName(targetPath);
            if (!string.IsNullOrEmpty(dir))
            {
                Directory.CreateDirectory(dir);
            }
        }

        var tracked = SsisFileRevisions.Tracks(targetPath);
        var replaced = tracked ? SsisFileRevisions.HashFile(targetPath) : null;
        var tempPath = CreateTempSiblingPath(targetPath);
        try
        {
            File.WriteAllText(tempPath, content, Utf8NoBom);
            ReplaceFile(tempPath, targetPath);
            if (tracked) SsisFileRevisions.RecordWrite(targetPath, replaced, SsisFileRevisions.HashText(content));
        }
        finally
        {
            TryDeleteTempFile(tempPath);
        }
    }

    /// <summary>
    /// Enforces containment within <paramref name="containmentRoot"/> and atomically writes UTF-8 without BOM to <paramref name="targetPath"/>.
    /// </summary>
    public static void WriteUtf8ContainedAtomic(
        string containmentRoot,
        string targetPath,
        string content,
        bool createDirectory = true)
    {
        var safeTarget = SsisPathGuard.ResolveContainedPath(containmentRoot, targetPath);
        if (createDirectory)
        {
            var dir = Path.GetDirectoryName(safeTarget);
            if (!string.IsNullOrEmpty(dir))
            {
                var safeDir = SsisPathGuard.ResolveContainedPath(containmentRoot, dir, allowRoot: true);
                Directory.CreateDirectory(safeDir);
            }
        }

        WriteUtf8Atomic(safeTarget, content);
    }

    /// <summary>
    /// Writes <paramref name="bytes"/> to a sibling temp file and replaces <paramref name="targetPath"/> atomically.
    /// </summary>
    public static void WriteBytesAtomic(string targetPath, byte[] bytes)
    {
        var tempPath = CreateTempSiblingPath(targetPath);
        try
        {
            File.WriteAllBytes(tempPath, bytes);
            ReplaceFile(tempPath, targetPath);
        }
        finally
        {
            TryDeleteTempFile(tempPath);
        }
    }

    private static string CreateTempSiblingPath(string targetPath)
    {
        var dir = Path.GetDirectoryName(targetPath);
        if (string.IsNullOrEmpty(dir))
        {
            throw new SsisCoreException(SsisErrorCodes.PathViolation, "Target file directory could not be resolved.");
        }

        return Path.Combine(dir, $".{Path.GetFileName(targetPath)}.{Guid.NewGuid():N}.tmp");
    }

    private static void TryDeleteTempFile(string tempPath)
    {
        if (!File.Exists(tempPath)) return;
        try
        {
            File.Delete(tempPath);
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }
}
