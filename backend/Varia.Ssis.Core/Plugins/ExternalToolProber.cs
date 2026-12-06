using System.Diagnostics;
using System.Text;
using System.Text.RegularExpressions;

namespace Varia.Ssis.Core.Plugins;

public sealed record ExternalToolProbeResult(
    string Name,
    string Command,
    bool Available,
    string Status,
    string? DetectedVersion = null,
    string? MinVersion = null,
    bool? MeetsMinVersion = null,
    int? ExitCode = null,
    string? OutputSnippet = null,
    string? Error = null);

public sealed record ExternalToolProcessOutcome(
    bool Launched,
    int ExitCode,
    string Stdout,
    string Stderr,
    bool TimedOut = false,
    string? LaunchError = null);

/// <summary>
/// Workspace-Trust-gated external CLI tool prober for plugin <c>externalTools</c> declarations.
/// NEVER executes shell interpolation (<c>UseShellExecute = false</c>, <c>ArgumentList</c> only),
/// validates bare command basenames, enforces bounded timeouts with full process-tree kill,
/// and refuses execution whenever <c>workspaceTrusted</c> is false.
/// </summary>
public static partial class ExternalToolProber
{
    public const int DefaultTimeoutMs = 5_000;
    public const int MaxTimeoutMs = 15_000;
    public const int MaxCapturedOutputChars = 16_384;
    public const int MaxOutputSnippetChars = 240;

    [GeneratedRegex(@"\b(\d+\.\d+(?:\.\d+){0,2})\b", RegexOptions.CultureInvariant)]
    private static partial Regex VersionTupleRegex();

    public delegate Task<ExternalToolProcessOutcome> ProcessProbeDelegate(
        string command,
        IReadOnlyList<string> args,
        int timeoutMs,
        CancellationToken cancellationToken);

    public static async Task<ExternalToolProbeResult> ProbeAsync(
        PluginExternalToolSpec spec,
        bool workspaceTrusted,
        int timeoutMs = DefaultTimeoutMs,
        CancellationToken cancellationToken = default,
        ProcessProbeDelegate? processRunner = null)
    {
        ArgumentNullException.ThrowIfNull(spec);

        var name = string.IsNullOrWhiteSpace(spec.Name) ? spec.Command : spec.Name.Trim();
        var command = spec.Command?.Trim() ?? string.Empty;

        if (!PluginManifestValidator.IsValidCommandBasename(command))
        {
            return new ExternalToolProbeResult(
                Name: name,
                Command: command,
                Available: false,
                Status: "invalidCommand",
                MinVersion: spec.MinVersion,
                Error: $"Command '{command}' is not a valid bare executable name.");
        }

        if (!workspaceTrusted)
        {
            return new ExternalToolProbeResult(
                Name: name,
                Command: command,
                Available: false,
                Status: "blockedUntrusted",
                MinVersion: spec.MinVersion,
                Error: "External tool probes are blocked in Restricted (Untrusted) Mode.");
        }

        var args = spec.ProbeArgs ?? ["--version"];
        if (args.Count > PluginManifestValidator.MaxProbeArgs)
        {
            return new ExternalToolProbeResult(
                Name: name,
                Command: command,
                Available: false,
                Status: "invalidCommand",
                MinVersion: spec.MinVersion,
                Error: $"Probe argument list exceeds {PluginManifestValidator.MaxProbeArgs} arguments.");
        }
        foreach (var a in args)
        {
            if (a is null || a.Length > 256 || a.Any(char.IsControl))
            {
                return new ExternalToolProbeResult(
                    Name: name,
                    Command: command,
                    Available: false,
                    Status: "invalidCommand",
                    MinVersion: spec.MinVersion,
                    Error: "Probe argument contains null, control characters, or exceeds 256 characters.");
            }
        }

        var clampedTimeout = Math.Clamp(timeoutMs, 250, MaxTimeoutMs);
        var runner = processRunner ?? RunSafeProcessAsync;
        var outcome = await runner(command, args, clampedTimeout, cancellationToken).ConfigureAwait(false);

        if (outcome.TimedOut)
        {
            return new ExternalToolProbeResult(
                Name: name,
                Command: command,
                Available: false,
                Status: "timeout",
                MinVersion: spec.MinVersion,
                Error: $"Probing '{command}' timed out after {clampedTimeout} ms.");
        }

        if (!outcome.Launched)
        {
            return new ExternalToolProbeResult(
                Name: name,
                Command: command,
                Available: false,
                Status: "missing",
                MinVersion: spec.MinVersion,
                Error: outcome.LaunchError ?? $"Executable '{command}' was not found on PATH.");
        }

        var stdoutVersion = ExtractVersionString(outcome.Stdout);
        var stderrVersion = stdoutVersion is null ? ExtractVersionString(outcome.Stderr) : null;
        var detectedVersion = stdoutVersion ?? stderrVersion;
        var snippetSource = !string.IsNullOrWhiteSpace(outcome.Stdout)
            ? (stdoutVersion is null && stderrVersion is not null ? outcome.Stderr : outcome.Stdout)
            : outcome.Stderr;
        var snippet = FormatSnippet(snippetSource);

        if (outcome.ExitCode != 0)
        {
            return new ExternalToolProbeResult(
                Name: name,
                Command: command,
                Available: false,
                Status: "failed",
                MinVersion: spec.MinVersion,
                ExitCode: outcome.ExitCode,
                OutputSnippet: snippet,
                Error: $"Executable '{command}' exited with code {outcome.ExitCode}.");
        }

        bool? meetsMin = null;
        if (!string.IsNullOrWhiteSpace(spec.MinVersion))
        {
            if (detectedVersion is not null
                && TryParseVersionTuple(detectedVersion, out var actualTuple)
                && TryParseVersionTuple(spec.MinVersion, out var minTuple))
            {
                meetsMin = CompareVersionTuples(actualTuple, minTuple) >= 0;
            }
            else
            {
                meetsMin = false;
            }
        }

        if (meetsMin == false)
        {
            return new ExternalToolProbeResult(
                Name: name,
                Command: command,
                Available: false,
                Status: "versionTooOld",
                DetectedVersion: detectedVersion,
                MinVersion: spec.MinVersion,
                MeetsMinVersion: false,
                ExitCode: outcome.ExitCode,
                OutputSnippet: snippet,
                Error: detectedVersion is null
                    ? $"Could not determine version of '{command}' (minimum required: {spec.MinVersion})."
                    : $"Detected '{command}' version {detectedVersion} is below minimum required {spec.MinVersion}.");
        }

        return new ExternalToolProbeResult(
            Name: name,
            Command: command,
            Available: true,
            Status: "available",
            DetectedVersion: detectedVersion,
            MinVersion: spec.MinVersion,
            MeetsMinVersion: meetsMin,
            ExitCode: outcome.ExitCode,
            OutputSnippet: snippet);
    }

    public static async Task<IReadOnlyList<ExternalToolProbeResult>> ProbeAllAsync(
        IEnumerable<PluginExternalToolSpec> specs,
        bool workspaceTrusted,
        int timeoutMs = DefaultTimeoutMs,
        CancellationToken cancellationToken = default,
        ProcessProbeDelegate? processRunner = null)
    {
        ArgumentNullException.ThrowIfNull(specs);
        var results = new List<ExternalToolProbeResult>();
        foreach (var spec in specs)
        {
            cancellationToken.ThrowIfCancellationRequested();
            results.Add(await ProbeAsync(spec, workspaceTrusted, timeoutMs, cancellationToken, processRunner).ConfigureAwait(false));
        }
        return results;
    }

    public static string? ExtractVersionString(string? text)
    {
        if (string.IsNullOrWhiteSpace(text)) return null;
        var match = VersionTupleRegex().Match(text);
        return match.Success ? match.Groups[1].Value : null;
    }

    public static bool TryParseVersionTuple(string? text, out (int Major, int Minor, int Patch, int Revision) tuple)
    {
        tuple = default;
        if (string.IsNullOrWhiteSpace(text)) return false;
        var parts = text.Trim().Split('.');
        if (parts.Length < 1 || parts.Length > 4) return false;
        Span<int> nums = stackalloc int[4];
        for (var i = 0; i < parts.Length; i++)
        {
            if (!int.TryParse(parts[i], System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var val))
            {
                return false;
            }
            nums[i] = val;
        }
        tuple = (nums[0], nums[1], nums[2], nums[3]);
        return true;
    }

    public static int CompareVersionTuples(
        (int Major, int Minor, int Patch, int Revision) left,
        (int Major, int Minor, int Patch, int Revision) right)
    {
        var c = left.Major.CompareTo(right.Major);
        if (c != 0) return c;
        c = left.Minor.CompareTo(right.Minor);
        if (c != 0) return c;
        c = left.Patch.CompareTo(right.Patch);
        if (c != 0) return c;
        return left.Revision.CompareTo(right.Revision);
    }

    private static string? FormatSnippet(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        var firstLine = raw.Replace("\r\n", "\n").Split('\n', StringSplitOptions.RemoveEmptyEntries).FirstOrDefault()?.Trim();
        if (string.IsNullOrEmpty(firstLine)) return null;
        return firstLine.Length <= MaxOutputSnippetChars ? firstLine : firstLine[..MaxOutputSnippetChars];
    }

    private static string? ResolveExecutableOnPath(string command)
    {
        var pathEnv = Environment.GetEnvironmentVariable("PATH");
        if (string.IsNullOrWhiteSpace(pathEnv)) return null;

        var dirs = pathEnv.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        foreach (var rawDir in dirs)
        {
            var dir = rawDir.Trim('"');
            if (string.IsNullOrWhiteSpace(dir) || dir is "." or "./" or ".\\")
            {
                continue;
            }
            if (!Path.IsPathRooted(dir) || !Directory.Exists(dir))
            {
                continue;
            }

            if (OperatingSystem.IsWindows())
            {
                var candidates = command.EndsWith(".exe", StringComparison.OrdinalIgnoreCase)
                    ? new[] { command }
                    : new[] { command + ".exe" };
                foreach (var candidateName in candidates)
                {
                    var full = Path.Combine(dir, candidateName);
                    if (File.Exists(full))
                    {
                        return full;
                    }
                }
            }
            else
            {
                var full = Path.Combine(dir, command);
                if (File.Exists(full))
                {
                    return full;
                }
            }
        }

        return null;
    }

    private static async Task<ExternalToolProcessOutcome> RunSafeProcessAsync(
        string command,
        IReadOnlyList<string> args,
        int timeoutMs,
        CancellationToken cancellationToken)
    {
        var resolvedPath = ResolveExecutableOnPath(command);
        if (resolvedPath is null)
        {
            return new ExternalToolProcessOutcome(false, -1, string.Empty, string.Empty, LaunchError: $"Executable '{command}' was not found on PATH.");
        }

        var neutralWorkDir = OperatingSystem.IsWindows()
            ? (Directory.Exists(Environment.SystemDirectory) ? Environment.SystemDirectory : Path.GetTempPath())
            : "/";

        var psi = new ProcessStartInfo
        {
            FileName = resolvedPath,
            WorkingDirectory = neutralWorkDir,
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            RedirectStandardInput = false,
            CreateNoWindow = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8,
        };
        foreach (var arg in args)
        {
            psi.ArgumentList.Add(arg);
        }

        Process? proc = null;
        try
        {
            proc = Process.Start(psi);
            if (proc is null)
            {
                return new ExternalToolProcessOutcome(false, -1, string.Empty, string.Empty, LaunchError: $"Failed to start '{command}'.");
            }

            using var timeoutCts = new CancellationTokenSource(timeoutMs);
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, timeoutCts.Token);

            var stdoutTask = ReadBoundedAsync(proc.StandardOutput, MaxCapturedOutputChars, linked.Token);
            var stderrTask = ReadBoundedAsync(proc.StandardError, MaxCapturedOutputChars, linked.Token);

            try
            {
                await proc.WaitForExitAsync(linked.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (timeoutCts.IsCancellationRequested && !cancellationToken.IsCancellationRequested)
            {
                TryKillTree(proc);
                await SafeAwaitStreamAsync(stdoutTask).ConfigureAwait(false);
                await SafeAwaitStreamAsync(stderrTask).ConfigureAwait(false);
                return new ExternalToolProcessOutcome(true, -1, string.Empty, string.Empty, TimedOut: true);
            }
            catch (OperationCanceledException)
            {
                TryKillTree(proc);
                await SafeAwaitStreamAsync(stdoutTask).ConfigureAwait(false);
                await SafeAwaitStreamAsync(stderrTask).ConfigureAwait(false);
                throw;
            }

            var stdout = await SafeAwaitStreamAsync(stdoutTask).ConfigureAwait(false);
            var stderr = await SafeAwaitStreamAsync(stderrTask).ConfigureAwait(false);
            return new ExternalToolProcessOutcome(true, proc.ExitCode, stdout, stderr);
        }
        catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or FileNotFoundException or InvalidOperationException)
        {
            return new ExternalToolProcessOutcome(false, -1, string.Empty, string.Empty, LaunchError: ex.Message);
        }
        finally
        {
            proc?.Dispose();
        }
    }

    private static async Task<string> ReadBoundedAsync(StreamReader reader, int maxChars, CancellationToken ct)
    {
        var sb = new StringBuilder();
        var buf = new char[1024];
        while (!ct.IsCancellationRequested)
        {
            var read = await reader.ReadAsync(buf.AsMemory(0, buf.Length), ct).ConfigureAwait(false);
            if (read <= 0) break;
            if (sb.Length < maxChars)
            {
                var toAppend = Math.Min(read, maxChars - sb.Length);
                sb.Append(buf, 0, toAppend);
            }
        }
        return sb.ToString();
    }

    private static async Task<string> SafeAwaitStreamAsync(Task<string> task)
    {
        try
        {
            return await task.ConfigureAwait(false);
        }
        catch
        {
            return string.Empty;
        }
    }

    private static void TryKillTree(Process proc)
    {
        try
        {
            if (!proc.HasExited)
            {
                proc.Kill(entireProcessTree: true);
            }
        }
        catch
        {
            // Process may have exited concurrently.
        }
    }
}
