using System.Globalization;
using Varia.Ssis.Core;

namespace Varia.Ssis.Engine.Tasks;

/// <summary>
/// Executes <c>Microsoft.FileSystemTask</c>: Copy/Move/Delete/Rename File, Copy/Move/Delete/Create Directory,
/// DeleteDirectoryContent and SetAttributes with strict path validation, self-nesting/symlink loop guards, cross-volume move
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
        var overwrite = TaskXmlHelper.ParseBool(
            TaskXmlHelper.GetOverride(context.PropertyOverrides, "OverwriteDestinationFile")
            ?? TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, fsEl, "OverwriteDestination", "TaskOverwriteDestFile"));
        var isSourceVar = TaskXmlHelper.ParseBool(TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, fsEl, "IsSourcePathVariable", "TaskIsSourceVariable"));
        var isDestVar = TaskXmlHelper.ParseBool(TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, fsEl, "IsDestinationPathVariable", "TaskIsDestinationVariable"));
        var rawSource = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, fsEl, "Source", "TaskSourcePath");
        var rawDest = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, fsEl, "Destination", "TaskDestinationPath");

        var sourcePath = ResolvePath(context, rawSource, isSourceVar);
        string ResolveDestination(bool allowRoot = false) => ValidatePath(context, ResolvePath(context, rawDest, isDestVar), "Destination", allowRoot);

        switch (NormalizeOperation(operation))
        {
            case "copyfile":
            {
                var src = ValidatePath(context, sourcePath, "Source");
                var dst = ResolveDestination(allowRoot: true);
                var finalDst = Directory.Exists(dst)
                    ? ValidatePath(context, Path.Combine(dst, Path.GetFileName(src)), "Destination")
                    : ValidatePath(context, dst, "Destination");
                EnsureParentDirectory(finalDst);
                File.Copy(src, finalDst, overwrite);
                break;
            }

            case "movefile":
            {
                var src = ValidatePath(context, sourcePath, "Source");
                var dst = ResolveDestination(allowRoot: true);
                var finalDst = Directory.Exists(dst)
                    ? ValidatePath(context, Path.Combine(dst, Path.GetFileName(src)), "Destination")
                    : ValidatePath(context, dst, "Destination");
                EnsureParentDirectory(finalDst);
                File.Move(src, finalDst, overwrite);
                break;
            }

            case "renamefile":
            {
                var src = ValidatePath(context, sourcePath, "Source");
                var dst = ResolveDestination();
                EnsureParentDirectory(dst);
                File.Move(src, dst, overwrite);
                break;
            }

            case "deletefile":
            {
                var src = ValidatePath(context, sourcePath, "Source");
                if (File.Exists(src))
                {
                    File.Delete(src);
                }
                break;
            }

            case "createdirectory":
            {
                var src = ValidatePath(context, sourcePath, "Source");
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
                var src = ValidatePath(context, sourcePath, "Source");
                if (Directory.Exists(src))
                {
                    Directory.Delete(src, recursive: true);
                }
                break;
            }

            case "deletedirectorycontent":
            {
                var src = ValidatePath(context, sourcePath, "Source", allowRoot: true);
                if (Directory.Exists(src))
                {
                    foreach (var file in Directory.GetFiles(src))
                    {
                        cancellationToken.ThrowIfCancellationRequested();
                        var safeFile = ValidatePath(context, file, "DeleteDirectoryContent file");
                        File.Delete(safeFile);
                    }
                    foreach (var dir in Directory.GetDirectories(src))
                    {
                        cancellationToken.ThrowIfCancellationRequested();
                        var dirInfo = new DirectoryInfo(dir);
                        if ((dirInfo.Attributes & FileAttributes.ReparsePoint) != 0 || dirInfo.LinkTarget is not null)
                        {
                            throw new SsisEngineException(
                                SsisEngineErrorCodes.PathSecurityError,
                                $"Refusing to delete symlink or reparse-point directory '{dir}'.");
                        }
                        var safeDir = ValidatePath(context, dir, "DeleteDirectoryContent directory");
                        Directory.Delete(safeDir, recursive: true);
                    }
                }
                break;
            }

            case "copydirectory":
            {
                var src = ValidatePath(context, sourcePath, "Source", allowRoot: true);
                var dst = ResolveDestination(allowRoot: true);
                ValidateNotSelfOrNested(src, dst);
                CopyDirectoryRecursive(context, src, dst, overwrite, cancellationToken);
                break;
            }

            case "movedirectory":
            {
                var src = ValidatePath(context, sourcePath, "Source");
                var dst = ResolveDestination();
                if (!Directory.Exists(src))
                {
                    return Task.FromResult(SsisTaskExecutionOutcome.Failure($"Source directory '{src}' does not exist."));
                }
                ValidateNotSelfOrNested(src, dst);
                MoveDirectorySafe(context, src, dst, overwrite, cancellationToken);
                break;
            }

            case "setattributes":
            {
                var src = ValidatePath(context, sourcePath, "Source");
                var raw = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, fsEl, "Attributes", "TaskFileAttributes");
                if (!TryParseAttributes(raw, out var attributes))
                {
                    return Task.FromResult(SsisTaskExecutionOutcome.Failure(
                        $"File System Task '{context.Executable.ObjectName}' has unsupported attributes '{raw}'."));
                }
                File.SetAttributes(src, attributes);
                break;
            }

            default:
                return Task.FromResult(SsisTaskExecutionOutcome.Failure(
                    $"File System Task '{context.Executable.ObjectName}' has unsupported operation '{operation}'."));
        }

        return Task.FromResult(SsisTaskExecutionOutcome.Success());
    }

    /// <summary>The package holds the operation's name, an expression can also give its number.</summary>
    private static string NormalizeOperation(string operation)
    {
        var name = operation.Trim();
        string[] byNumber = ["CopyFile", "MoveFile", "DeleteFile", "RenameFile", "SetAttributes", "CreateDirectory", "CopyDirectory", "MoveDirectory", "DeleteDirectory", "DeleteDirectoryContent"];
        return (int.TryParse(name, NumberStyles.None, CultureInfo.InvariantCulture, out var number) && number < byNumber.Length ? byNumber[number] : name).ToLowerInvariant();
    }

    /// <summary>Reads a comma-separated set of names, or the number an expression gives, which are SSIS's own flags and not .NET's.</summary>
    private static bool TryParseAttributes(string? raw, out FileAttributes attributes)
    {
        var flags = 0;
        (string Name, FileAttributes Attribute)[] known = [("Archive", FileAttributes.Archive), ("Hidden", FileAttributes.Hidden), ("ReadOnly", FileAttributes.ReadOnly), ("System", FileAttributes.System)];
        attributes = FileAttributes.Normal;
        if (int.TryParse(raw, NumberStyles.None, CultureInfo.InvariantCulture, out var number))
        {
            if (number >= 1 << known.Length) return false;
            flags = number;
        }
        else
        {
            foreach (var name in (raw ?? string.Empty).Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
            {
                if (name.Equals("Normal", StringComparison.OrdinalIgnoreCase)) continue;
                var index = Array.FindIndex(known, item => item.Name.Equals(name, StringComparison.OrdinalIgnoreCase));
                if (index < 0) return false;
                flags |= 1 << index;
            }
        }
        if (flags == 0) return true;
        attributes = 0;
        for (var i = 0; i < known.Length; i++)
        {
            if ((flags & (1 << i)) != 0) attributes |= known[i].Attribute;
        }
        return true;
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

    private static string ValidatePath(SsisTaskExecutionContext context, string? rawPath, string role, bool allowRoot = false) =>
        context.RuntimeState.ResolveSafeEnginePath(rawPath, $"File System Task {role}", allowRoot);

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

    private static void MoveDirectorySafe(SsisTaskExecutionContext context, string src, string dst, bool overwrite, CancellationToken cancellationToken)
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
                CopyDirectoryRecursive(context, src, dst, overwrite: true, cancellationToken);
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
            CopyDirectoryRecursive(context, src, stageDir, overwrite: true, cancellationToken);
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

    private static void CopyDirectoryRecursive(SsisTaskExecutionContext context, string sourceDir, string destDir, bool overwrite, CancellationToken cancellationToken)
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
            var safeSrcFile = ValidatePath(context, file, "CopyDirectory source file");
            var targetFile = ValidatePath(context, Path.Combine(destDir, Path.GetFileName(safeSrcFile)), "CopyDirectory destination file");
            File.Copy(safeSrcFile, targetFile, overwrite);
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
            var safeSubDir = ValidatePath(context, subDir, "CopyDirectory source subdirectory");
            var targetSubDir = ValidatePath(context, Path.Combine(destDir, Path.GetFileName(safeSubDir)), "CopyDirectory destination subdirectory");
            CopyDirectoryRecursive(context, safeSubDir, targetSubDir, overwrite, cancellationToken);
        }
    }
}
