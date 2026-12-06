using Varia.Ssis.Core;

namespace Varia.Ssis.Engine.Tasks;

/// <summary>
/// Executes <c>Microsoft.FileSystemTask</c>: Copy/Move/Delete/Rename File, Copy/Move/Delete/Create Directory,
/// and DeleteDirectoryContent with strict path validation, self-nesting/symlink loop guards, cross-volume move
/// fallback, and cancellation checks.
/// </summary>
public sealed class FileSystemTaskRunner : ISsisTaskRunner
{
    public bool CanHandle(DtsxExecutable executable) =>
        TaskXmlHelper.MatchesCreationName(
            executable,
            "Microsoft.FileSystemTask",
            "Microsoft.SqlServer.Dts.Tasks.FileSystemTask.FileSystemTask");

    public Task<SsisTaskExecutionOutcome> ExecuteAsync(SsisTaskExecutionContext context, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();

        var fsEl = context.Executable.RawObjectData?.Descendants()
            .FirstOrDefault(e => e.Name.LocalName.Equals("FileSystemData", StringComparison.OrdinalIgnoreCase));
        if (fsEl is null)
        {
            return Task.FromResult(SsisTaskExecutionOutcome.Failure(
                $"File System Task '{context.Executable.ObjectName}' is missing <FileSystemData>."));
        }

        var operation = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, fsEl, "Operation", "TaskOperationType") ?? "CopyFile";
        var overwrite = TaskXmlHelper.ParseBool(TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, fsEl, "OverwriteDestination", "TaskOverwriteDestFile"));
        var isSourceVar = TaskXmlHelper.ParseBool(TaskXmlHelper.GetAttr(fsEl, "TaskIsSourceVariable"));
        var isDestVar = TaskXmlHelper.ParseBool(TaskXmlHelper.GetAttr(fsEl, "TaskIsDestinationVariable"));
        var rawSource = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, fsEl, "Source", "TaskSourcePath");
        var rawDest = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, fsEl, "Destination", "TaskDestinationPath");

        var sourcePath = ResolvePath(context, rawSource, isSourceVar);
        string ResolveDestination() => ValidatePath(ResolvePath(context, rawDest, isDestVar), "Destination");

        switch (operation.Trim().ToLowerInvariant())
        {
            case "copyfile":
            {
                var src = ValidatePath(sourcePath, "Source");
                var dst = ResolveDestination();
                var finalDst = Directory.Exists(dst) ? Path.Combine(dst, Path.GetFileName(src)) : dst;
                EnsureParentDirectory(finalDst);
                File.Copy(src, finalDst, overwrite);
                break;
            }

            case "movefile":
            {
                var src = ValidatePath(sourcePath, "Source");
                var dst = ResolveDestination();
                var finalDst = Directory.Exists(dst) ? Path.Combine(dst, Path.GetFileName(src)) : dst;
                EnsureParentDirectory(finalDst);
                File.Move(src, finalDst, overwrite);
                break;
            }

            case "renamefile":
            {
                var src = ValidatePath(sourcePath, "Source");
                var dst = ResolveDestination();
                EnsureParentDirectory(dst);
                File.Move(src, dst, overwrite);
                break;
            }

            case "deletefile":
            {
                var src = ValidatePath(sourcePath, "Source");
                if (File.Exists(src))
                {
                    File.Delete(src);
                }
                break;
            }

            case "createdirectory":
            {
                var src = ValidatePath(sourcePath, "Source");
                if (!Directory.Exists(src))
                {
                    Directory.CreateDirectory(src);
                }
                else if (!overwrite)
                {
                    return Task.FromResult(SsisTaskExecutionOutcome.Failure(
                        $"Directory '{src}' already exists and OverwriteDestination is false."));
                }
                break;
            }

            case "deletedirectory":
            {
                var src = ValidatePath(sourcePath, "Source");
                if (Directory.Exists(src))
                {
                    Directory.Delete(src, recursive: true);
                }
                break;
            }

            case "deletedirectorycontent":
            {
                var src = ValidatePath(sourcePath, "Source");
                if (Directory.Exists(src))
                {
                    foreach (var file in Directory.GetFiles(src))
                    {
                        cancellationToken.ThrowIfCancellationRequested();
                        File.Delete(file);
                    }
                    foreach (var dir in Directory.GetDirectories(src))
                    {
                        cancellationToken.ThrowIfCancellationRequested();
                        Directory.Delete(dir, recursive: true);
                    }
                }
                break;
            }

            case "copydirectory":
            {
                var src = ValidatePath(sourcePath, "Source");
                var dst = ResolveDestination();
                ValidateNotSelfOrNested(src, dst);
                CopyDirectoryRecursive(src, dst, overwrite, cancellationToken);
                break;
            }

            case "movedirectory":
            {
                var src = ValidatePath(sourcePath, "Source");
                var dst = ResolveDestination();
                if (!Directory.Exists(src))
                {
                    return Task.FromResult(SsisTaskExecutionOutcome.Failure($"Source directory '{src}' does not exist."));
                }
                ValidateNotSelfOrNested(src, dst);
                MoveDirectorySafe(src, dst, overwrite, cancellationToken);
                break;
            }

            default:
                return Task.FromResult(SsisTaskExecutionOutcome.Failure(
                    $"File System Task '{context.Executable.ObjectName}' has unsupported operation '{operation}'."));
        }

        return Task.FromResult(SsisTaskExecutionOutcome.Success());
    }

    private static string? ResolvePath(SsisTaskExecutionContext context, string? raw, bool isVariable)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        if (isVariable)
        {
            var val = context.RuntimeState.GetVariableValue(context.Scope, raw);
            return val?.ToString();
        }

        var connDef = context.RuntimeState.Connections.FindDefinition(raw);
        if (connDef is not null)
        {
            var resolved = context.RuntimeState.Connections.ResolveDocument(
                connDef,
                expr => context.RuntimeState.EvaluateStringExpression(expr, context.Scope));
            return resolved.ConnectionString;
        }

        return raw;
    }

    private static string ValidatePath(string? rawPath, string role)
    {
        if (string.IsNullOrWhiteSpace(rawPath))
        {
            throw new SsisEngineException(SsisEngineErrorCodes.PathSecurityError, $"File System Task {role} path is empty.");
        }
        if (rawPath.Contains('\0'))
        {
            throw new SsisEngineException(SsisEngineErrorCodes.PathSecurityError, $"File System Task {role} path contains invalid NUL character.");
        }
        return Path.GetFullPath(rawPath.Trim());
    }

    private static void ValidateNotSelfOrNested(string src, string dst)
    {
        var comparison = OperatingSystem.IsWindows() || OperatingSystem.IsMacOS()
            ? StringComparison.OrdinalIgnoreCase
            : StringComparison.Ordinal;
        var normSrc = Path.TrimEndingDirectorySeparator(src);
        var normDst = Path.TrimEndingDirectorySeparator(dst);

        if (string.Equals(normSrc, normDst, comparison)
            || normDst.StartsWith(normSrc + Path.DirectorySeparatorChar, comparison))
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.PathSecurityError,
                $"Destination directory '{dst}' cannot be the same as or nested inside source directory '{src}'.");
        }
    }

    private static void EnsureParentDirectory(string path)
    {
        var parent = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(parent) && !Directory.Exists(parent))
        {
            Directory.CreateDirectory(parent);
        }
    }

    private static void MoveDirectorySafe(string src, string dst, bool overwrite, CancellationToken cancellationToken)
    {
        if (Directory.Exists(dst) && !overwrite)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.TaskFailed,
                $"Destination directory '{dst}' already exists and OverwriteDestination is false.");
        }

        EnsureParentDirectory(dst);

        if (!Directory.Exists(dst))
        {
            try
            {
                Directory.Move(src, dst);
                return;
            }
            catch (IOException)
            {
                // Cross-volume move fallback: copy safely, then delete source only after full copy succeeds.
                CopyDirectoryRecursive(src, dst, overwrite: true, cancellationToken);
                Directory.Delete(src, recursive: true);
                return;
            }
        }

        // Destination exists and overwrite == true: copy into a sibling staging dir first so dst is never
        // destroyed if reading/copying src fails or crosses volumes.
        var parentDir = Path.GetDirectoryName(Path.TrimEndingDirectorySeparator(dst)) ?? Path.GetTempPath();
        var stageDir = Path.Combine(parentDir, ".varia-move-" + Guid.NewGuid().ToString("N"));
        try
        {
            CopyDirectoryRecursive(src, stageDir, overwrite: true, cancellationToken);
            Directory.Delete(dst, recursive: true);
            Directory.Move(stageDir, dst);
            Directory.Delete(src, recursive: true);
        }
        catch
        {
            try { if (Directory.Exists(stageDir)) Directory.Delete(stageDir, recursive: true); } catch { }
            throw;
        }
    }

    private static void CopyDirectoryRecursive(string sourceDir, string destDir, bool overwrite, CancellationToken cancellationToken)
    {
        var srcInfo = new DirectoryInfo(sourceDir);
        if (!srcInfo.Exists)
        {
            throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"Source directory '{sourceDir}' does not exist.");
        }
        if ((srcInfo.Attributes & FileAttributes.ReparsePoint) != 0 || srcInfo.LinkTarget is not null)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.PathSecurityError,
                $"Refusing to recursively traverse symlink or reparse-point directory '{sourceDir}'.");
        }

        Directory.CreateDirectory(destDir);
        foreach (var file in Directory.GetFiles(sourceDir))
        {
            cancellationToken.ThrowIfCancellationRequested();
            var targetFile = Path.Combine(destDir, Path.GetFileName(file));
            File.Copy(file, targetFile, overwrite);
        }

        foreach (var subDir in Directory.GetDirectories(sourceDir))
        {
            cancellationToken.ThrowIfCancellationRequested();
            var subInfo = new DirectoryInfo(subDir);
            if ((subInfo.Attributes & FileAttributes.ReparsePoint) != 0 || subInfo.LinkTarget is not null)
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.PathSecurityError,
                    $"Refusing to recursively traverse symlink or reparse-point subdirectory '{subDir}'.");
            }
            var targetSubDir = Path.Combine(destDir, Path.GetFileName(subDir));
            CopyDirectoryRecursive(subDir, targetSubDir, overwrite, cancellationToken);
        }
    }
}
