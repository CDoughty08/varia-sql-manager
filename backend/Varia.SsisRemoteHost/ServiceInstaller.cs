using System.Diagnostics;
using System.Runtime.Versioning;

namespace Varia.SsisRemoteHost;

public sealed record ProcessCommandSpec(string FileName, IReadOnlyList<string> Arguments);

public sealed record ServiceInstallOutcome(bool Succeeded, int ExitCode, string Output, string Error);

/// <summary>
/// Opt-in Windows Service (sc.exe) and User-Session (schtasks.exe) installation helpers.
/// Never auto-installed or auto-started; hard-refuses NT AUTHORITY\SYSTEM.
/// </summary>
public static class ServiceInstaller
{
    public const string DefaultServiceName = "VariaSsisRemoteHost";
    public const string DefaultDisplayName = "Varia SSIS Remote Execution Host";
    public const string DefaultUserTaskName = "VariaSsisRemoteHostUserSession";

    private static readonly HashSet<string> ForbiddenSystemAccounts = new(StringComparer.OrdinalIgnoreCase)
    {
        "LocalSystem",
        @"NT AUTHORITY\SYSTEM",
        @"NT AUTHORITY\LocalSystem",
        "SYSTEM",
        @".\SYSTEM",
        @".\LocalSystem",
        "S-1-5-18"
    };

    public static void ValidateServiceAccount(string? account)
    {
        if (string.IsNullOrWhiteSpace(account))
            throw new ArgumentException(
                "Windows Service mode requires an explicit non-SYSTEM account (--account DOMAIN\\user or gMSA DOMAIN\\svc$). " +
                "NT AUTHORITY\\SYSTEM is strictly forbidden.",
                nameof(account));

        var trimmed = account.Trim();
        if (trimmed.Any(c => char.IsControl(c) || c == '"' || c == '\''))
            throw new ArgumentException("Service account name contains invalid characters.", nameof(account));

        if (ForbiddenSystemAccounts.Contains(trimmed))
            throw new InvalidOperationException(
                "Varia.SsisRemoteHost refuses to install as NT AUTHORITY\\SYSTEM (LocalSystem). " +
                "Specify a dedicated low-privilege Windows user account or gMSA.");
    }

    public static void ValidateName(string name, string paramName)
    {
        if (string.IsNullOrWhiteSpace(name) || name.Length > 64)
            throw new ArgumentException($"{paramName} must be 1–64 characters.", paramName);
        foreach (var ch in name)
        {
            if (!char.IsLetterOrDigit(ch) && ch != '-' && ch != '_')
                throw new ArgumentException($"{paramName} may contain only letters, digits, '-', and '_'.", paramName);
        }
    }

    public static ProcessCommandSpec BuildInstallWindowsServiceCommand(
        string executablePath,
        string? policyPath,
        string account,
        string serviceName = DefaultServiceName)
    {
        ValidateName(serviceName, nameof(serviceName));
        ValidateServiceAccount(account);
        ValidatePathArgument(executablePath, nameof(executablePath));
        if (!string.IsNullOrWhiteSpace(policyPath))
            ValidatePathArgument(policyPath, nameof(policyPath));

        var binPath = string.IsNullOrWhiteSpace(policyPath)
            ? $"\"{executablePath}\" --serve --windows-service"
            : $"\"{executablePath}\" --serve --windows-service --policy \"{policyPath}\"";

        // sc.exe requires each `key=` token and its value to be separate argv entries.
        var args = new List<string>
        {
            "create",
            serviceName,
            "binPath=", binPath,
            "DisplayName=", DefaultDisplayName,
            "start=", "demand",
            "obj=", account.Trim()
        };

        return new ProcessCommandSpec("sc.exe", args);
    }

    public static ProcessCommandSpec BuildUninstallWindowsServiceCommand(string serviceName = DefaultServiceName)
    {
        ValidateName(serviceName, nameof(serviceName));
        return new ProcessCommandSpec("sc.exe", ["delete", serviceName]);
    }

    public static ProcessCommandSpec BuildInstallUserSessionCommand(
        string executablePath,
        string? policyPath,
        string taskName = DefaultUserTaskName)
    {
        ValidateName(taskName, nameof(taskName));
        ValidatePathArgument(executablePath, nameof(executablePath));
        if (!string.IsNullOrWhiteSpace(policyPath))
            ValidatePathArgument(policyPath, nameof(policyPath));

        var tr = string.IsNullOrWhiteSpace(policyPath)
            ? $"\"{executablePath}\" --serve"
            : $"\"{executablePath}\" --serve --policy \"{policyPath}\"";

        return new ProcessCommandSpec("schtasks.exe", [
            "/Create",
            "/F",
            "/SC", "ONLOGON",
            "/RL", "LIMITED",
            "/TN", taskName,
            "/TR", tr
        ]);
    }

    public static ProcessCommandSpec BuildUninstallUserSessionCommand(string taskName = DefaultUserTaskName)
    {
        ValidateName(taskName, nameof(taskName));
        return new ProcessCommandSpec("schtasks.exe", ["/Delete", "/F", "/TN", taskName]);
    }

    public static ServiceInstallOutcome Execute(
        ProcessCommandSpec spec,
        Func<ProcessCommandSpec, ServiceInstallOutcome>? runner = null)
    {
        if (runner is not null)
            return runner(spec);

        if (!OperatingSystem.IsWindows())
        {
            return new ServiceInstallOutcome(
                false,
                1,
                string.Empty,
                "Windows Service and Task Scheduler registration are only supported on Windows.");
        }

        return ExecuteOnWindows(spec);
    }

    [SupportedOSPlatform("windows")]
    private static ServiceInstallOutcome ExecuteOnWindows(ProcessCommandSpec spec)
    {
        using var proc = new Process
        {
            StartInfo = new ProcessStartInfo
            {
                FileName = spec.FileName,
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true
            }
        };
        foreach (var arg in spec.Arguments)
            proc.StartInfo.ArgumentList.Add(arg);

        proc.Start();
        var stdoutTask = proc.StandardOutput.ReadToEndAsync();
        var stderrTask = proc.StandardError.ReadToEndAsync();
        if (!proc.WaitForExit(30_000))
        {
            try { proc.Kill(entireProcessTree: true); } catch { }
            return new ServiceInstallOutcome(false, -1, string.Empty, $"{spec.FileName} timed out after 30s.");
        }
        var stdout = stdoutTask.GetAwaiter().GetResult();
        var stderr = stderrTask.GetAwaiter().GetResult();
        return new ServiceInstallOutcome(proc.ExitCode == 0, proc.ExitCode, stdout.Trim(), stderr.Trim());
    }

    private static void ValidatePathArgument(string path, string paramName)
    {
        if (string.IsNullOrWhiteSpace(path))
            throw new ArgumentException($"{paramName} cannot be empty.", paramName);
        if (path.EndsWith('\\'))
            throw new ArgumentException($"{paramName} must not end with a trailing backslash.", paramName);
        if (path.Any(c => char.IsControl(c) || c == '"'))
            throw new ArgumentException($"{paramName} contains forbidden characters.", paramName);
    }
}
