using System.Diagnostics;
using Varia.Ssis.Core;

namespace Varia.Ssis.Engine.Tasks;

/// <summary>
/// Executes <c>Microsoft.ExecuteProcess</c> with stdout/stderr variable capture, <c>SuccessValue</c> verification,
/// timeout enforcement, and full child process-tree termination (<see cref="Process.Kill(bool)"/>) on cancel or timeout.
/// </summary>
public sealed class ExecuteProcessTaskRunner : ISsisTaskRunner
{
    public bool CanHandle(DtsxExecutable executable) =>
        TaskXmlHelper.MatchesCreationName(
            executable,
            "Microsoft.ExecuteProcess",
            "Microsoft.SqlServer.Dts.Tasks.ExecuteProcess.ExecuteProcess");

    public async Task<SsisTaskExecutionOutcome> ExecuteAsync(SsisTaskExecutionContext context, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();

        if (!context.RuntimeState.Options.WorkspaceTrusted)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.UntrustedWorkspace,
                $"Refusing to execute Execute Process Task '{context.Executable.ObjectName}' in Restricted (Untrusted) Mode. Trust this workspace first.");
        }

        var procEl = context.Executable.RawObjectData?.Descendants()
            .FirstOrDefault(e => e.Name.LocalName.Equals("ExecuteProcessData", StringComparison.OrdinalIgnoreCase));
        if (procEl is null)
        {
            return SsisTaskExecutionOutcome.Failure(
                $"Execute Process Task '{context.Executable.ObjectName}' is missing <ExecuteProcessData>.");
        }

        var executable = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, procEl, "Executable");
        if (string.IsNullOrWhiteSpace(executable))
        {
            return SsisTaskExecutionOutcome.Failure(
                $"Execute Process Task '{context.Executable.ObjectName}' has no Executable configured.");
        }

        var validatedExecutable = ValidateExecutablePath(executable, context);

        var arguments = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, procEl, "Arguments") ?? string.Empty;
        var workingDir = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, procEl, "WorkingDirectory");
        string? validatedWorkingDir = null;
        if (!string.IsNullOrWhiteSpace(workingDir))
        {
            validatedWorkingDir = context.RuntimeState.ResolveSafeEnginePath(
                workingDir,
                $"Execute Process Task '{context.Executable.ObjectName}' WorkingDirectory",
                allowRoot: true);
        }

        var successValue = TaskXmlHelper.ParseInt(TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, procEl, "SuccessValue"), 0);
        var failOnReturnCode = TaskXmlHelper.ParseBool(
            TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, procEl, "FailTaskIfReturnCodeIsNotSuccessValue"),
            defaultValue: true);
        var timeoutSeconds = TaskXmlHelper.ParseInt(TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, procEl, "TimeOut"), 0);
        var stdInVar = TaskXmlHelper.GetAttr(procEl, "StandardInputVariable");
        var stdOutVar = TaskXmlHelper.GetAttr(procEl, "StandardOutputVariable");
        var stdErrVar = TaskXmlHelper.GetAttr(procEl, "StandardErrorVariable");

        var psi = new ProcessStartInfo
        {
            FileName = validatedExecutable,
            Arguments = arguments,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            RedirectStandardInput = !string.IsNullOrWhiteSpace(stdInVar),
        };
        if (!string.IsNullOrWhiteSpace(validatedWorkingDir))
        {
            psi.WorkingDirectory = validatedWorkingDir;
        }

        using var process = new Process { StartInfo = psi };
        try
        {
            if (!process.Start())
            {
                return SsisTaskExecutionOutcome.Failure($"Failed to start process '{executable}'.");
            }
        }
        catch (Exception ex)
        {
            return SsisTaskExecutionOutcome.Failure($"Failed to start process '{executable}': {ex.Message}");
        }

        using var timeoutCts = timeoutSeconds > 0
            ? CancellationTokenSource.CreateLinkedTokenSource(cancellationToken)
            : null;
        if (timeoutCts is not null)
        {
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(timeoutSeconds));
        }
        var effectiveToken = timeoutCts?.Token ?? cancellationToken;

        // Register immediate entire-process-tree kill on cancellation or timeout so child processes never leak!
        using var killRegistration = effectiveToken.Register(() => TryKillProcessTree(process));

        // Start draining stdout and stderr BEFORE writing stdin to eliminate pipe buffer deadlocks.
        var stdOutTask = process.StandardOutput.ReadToEndAsync(effectiveToken);
        var stdErrTask = process.StandardError.ReadToEndAsync(effectiveToken);

        try
        {
            if (psi.RedirectStandardInput && !string.IsNullOrWhiteSpace(stdInVar))
            {
                var inputVal = context.RuntimeState.GetVariableValue(context.Scope, stdInVar)?.ToString() ?? string.Empty;
                try
                {
                    await process.StandardInput.WriteAsync(inputVal.AsMemory(), effectiveToken).ConfigureAwait(false);
                    await process.StandardInput.FlushAsync(effectiveToken).ConfigureAwait(false);
                }
                catch (IOException)
                {
                    // Child process may close stdin or exit before reading the entire input buffer.
                }
                finally
                {
                    try { process.StandardInput.Close(); } catch { }
                }
            }

            await process.WaitForExitAsync(effectiveToken).ConfigureAwait(false);

            var stdOut = await stdOutTask.ConfigureAwait(false);
            var stdErr = await stdErrTask.ConfigureAwait(false);

            if (!string.IsNullOrWhiteSpace(stdOutVar))
            {
                context.RuntimeState.SetVariableValue(context.Scope, stdOutVar, stdOut);
            }
            if (!string.IsNullOrWhiteSpace(stdErrVar))
            {
                context.RuntimeState.SetVariableValue(context.Scope, stdErrVar, stdErr);
            }

            if (failOnReturnCode && process.ExitCode != successValue)
            {
                return SsisTaskExecutionOutcome.Failure(
                    $"Process '{executable}' exited with code {process.ExitCode} (expected {successValue}).",
                    errorCode: process.ExitCode);
            }

            return SsisTaskExecutionOutcome.Success();
        }
        catch (OperationCanceledException)
        {
            TryKillProcessTree(process);
            // Observe stdout/stderr tasks after killing the process tree so no unobserved task faults occur.
            try { await Task.WhenAll(stdOutTask, stdErrTask).WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false); } catch { }
            if (cancellationToken.IsCancellationRequested)
            {
                throw;
            }
            return SsisTaskExecutionOutcome.Failure(
                $"Process '{executable}' exceeded TimeOut ({timeoutSeconds}s) and was terminated.");
        }
    }

    private static string ValidateExecutablePath(string rawExecutable, SsisTaskExecutionContext context)
    {
        var trimmed = rawExecutable.Trim();
        var label = $"Execute Process Task '{context.Executable.ObjectName}' Executable";

        for (var i = 0; i < trimmed.Length; i++)
        {
            if (char.IsControl(trimmed[i]))
            {
                throw new SsisEngineException(SsisEngineErrorCodes.PathSecurityError, $"{label} contains illegal control characters.");
            }
        }

        if (trimmed.StartsWith("\\\\", StringComparison.Ordinal)
            || trimmed.StartsWith("//", StringComparison.Ordinal)
            || trimmed.StartsWith("\\/", StringComparison.Ordinal)
            || trimmed.StartsWith("/\\", StringComparison.Ordinal)
            || trimmed.StartsWith("\\??\\", StringComparison.Ordinal)
            || trimmed.StartsWith("/??/", StringComparison.Ordinal))
        {
            throw new SsisEngineException(SsisEngineErrorCodes.PathSecurityError, $"{label} UNC or device path '{trimmed}' is not permitted.");
        }

        var colonScanStart = 0;
        if (trimmed.Length >= 2 && char.IsAsciiLetter(trimmed[0]) && trimmed[1] == ':')
        {
            if (trimmed.Length < 3 || (trimmed[2] != '\\' && trimmed[2] != '/'))
            {
                throw new SsisEngineException(SsisEngineErrorCodes.PathSecurityError, $"{label} drive-relative path '{trimmed}' is not permitted.");
            }
            colonScanStart = 3;
        }
        if (trimmed.IndexOf(':', colonScanStart) >= 0)
        {
            throw new SsisEngineException(SsisEngineErrorCodes.PathSecurityError, $"{label} path '{trimmed}' contains an illegal ':' (NTFS alternate data stream).");
        }

        var hasDirSep = trimmed.Contains('/') || trimmed.Contains('\\');
        var isRelativePath = !Path.IsPathRooted(trimmed) && (hasDirSep || trimmed.StartsWith('.'));
        if (isRelativePath)
        {
            return context.RuntimeState.ResolveSafeEnginePath(trimmed, label, allowRoot: false);
        }

        var hasExplicitAllowedRoots = context.RuntimeState.Options.AllowedFileRoots is { Count: > 0 };
        var hasAllowedRoots = !string.IsNullOrWhiteSpace(context.RuntimeState.Options.BaseDirectory)
            || hasExplicitAllowedRoots;
        if (Path.IsPathRooted(trimmed) && hasAllowedRoots)
        {
            return context.RuntimeState.ResolveSafeEnginePath(trimmed, label, allowRoot: false);
        }

        // C-14: When explicit AllowedFileRoots are configured, fail closed on bare PATH executable names
        // (e.g. "cmd.exe", "powershell.exe") unless the executable resolves inside AllowedFileRoots.
        if (!Path.IsPathRooted(trimmed) && hasExplicitAllowedRoots)
        {
            var resolved = context.RuntimeState.ResolveSafeEnginePath(trimmed, label, allowRoot: false);
            if (!File.Exists(resolved))
            {
                throw new SsisEngineException(SsisEngineErrorCodes.PathSecurityError,
                    $"{label} cannot use a bare executable name from PATH. Supply the full path to the executable inside an allowed folder.");
            }
            return resolved;
        }

        return trimmed;
    }

    private static void TryKillProcessTree(Process process)
    {
        try
        {
            if (!process.HasExited)
            {
                process.Kill(entireProcessTree: true);
            }
        }
        catch
        {
            // Process may have exited concurrently.
        }
    }
}
