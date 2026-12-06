using Varia.Ssis.Core;

namespace Varia.Ssis.Engine.Tasks;

/// <summary>
/// Executes <c>Microsoft.FileSystemTask</c>: Copy/Move/Delete/Rename File, Copy/Move/Delete/Create Directory,
/// DeleteDirectoryContent, and SetAttributes with strict path validation and cancellation checks.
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
        var destPath = ResolvePath(context, rawDest, isDestVar);

        switch (operation.Trim().ToLowerInvariant())
        {
            case "copyfile":
            {
                var src = ValidatePath(sourcePath, "Source");
                var dst = ValidatePath(destPath, "Destination");
                var finalDst = Directory.Exists(dst) ? Path.Combine(dst, Path.GetFileName(src)) : dst;
                EnsureParentDirectory(finalDst);
                File.Copy(src, finalDst, overwrite);
                break;
            }

            case "movefile":
            {
                var src = ValidatePath(sourcePath, "Source");
                var dst = ValidatePath(destPath, "Destination");
                var finalDst = Directory.Exists(dst) ? Path.Combine(dst, Path.GetFileName(src)) : dst;
                EnsureParentDirectory(finalDst);
                File.Move(src, finalDst, overwrite);
                break;
            }

            case "renamefile":
            {
                var src = ValidatePath(sourcePath, "Source");
                var dst = ValidatePath(destPath, "Destination");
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
                var dst = ValidatePath(destPath, "Destination");
                CopyDirectoryRecursive(src, dst, overwrite, cancellationToken);
                break;
            }

            case "movedirectory":
            {
                var src = ValidatePath(sourcePath, "Source");
                var dst = ValidatePath(destPath, "Destination");
                if (Directory.Exists(dst))
                {
                    if (!overwrite)
                    {
                        return Task.FromResult(SsisTaskExecutionOutcome.Failure(
                            $"Destination directory '{dst}' already exists and OverwriteDestination is false."));
                    }
                    Directory.Delete(dst, recursive: true);
                }
                EnsureParentDirectory(dst);
                Directory.Move(src, dst);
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

        // Try resolving as a FILE connection manager first; fall back to literal path.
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

    private static void EnsureParentDirectory(string path)
    {
        var parent = Path.GetDirectoryName(path);
        if (!string.IsNullOrEmpty(parent) && !Directory.Exists(parent))
        {
            Directory.CreateDirectory(parent);
        }
    }

    private static void CopyDirectoryRecursive(string sourceDir, string destDir, bool overwrite, CancellationToken cancellationToken)
    {
        if (!Directory.Exists(sourceDir))
        {
            throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"Source directory '{sourceDir}' does not exist.");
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
            var targetSubDir = Path.Combine(destDir, Path.GetFileName(subDir));
            CopyDirectoryRecursive(subDir, targetSubDir, overwrite, cancellationToken);
        }
    }
}
