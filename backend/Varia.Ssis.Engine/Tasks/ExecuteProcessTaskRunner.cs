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

        var arguments = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, procEl, "Arguments") ?? string.Empty;
        var workingDir = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, procEl, "WorkingDirectory");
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
            FileName = executable,
            Arguments = arguments,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            RedirectStandardInput = !string.IsNullOrWhiteSpace(stdInVar),
        };
        if (!string.IsNullOrWhiteSpace(workingDir))
        {
            psi.WorkingDirectory = workingDir;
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
