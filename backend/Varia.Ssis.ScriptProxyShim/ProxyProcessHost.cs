using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace Varia.Ssis.ScriptProxyShim
{
    public sealed class ProxyStartOptions
    {
        /// <summary>Executable to launch for framework-dependent workers (defaults to <c>dotnet</c>).</summary>
        public string HostExecutable { get; set; } = "dotnet";

        /// <summary>Full path to the Tier B worker <c>.dll</c> or self-contained <c>.exe</c> (or explicit arguments when <see cref="CustomArguments"/> is set).</summary>
        public string? WorkerAssemblyPath { get; set; }

        /// <summary>When true (or when <see cref="WorkerAssemblyPath"/> ends with <c>.exe</c>), launches the self-contained worker executable directly with <c>--varia-proxy</c> instead of <c>dotnet &lt;dll&gt;</c>.</summary>
        public bool IsSelfContained { get; set; }

        /// <summary>Optional custom arguments (for test harnesses). Pipe name is NEVER placed in CLI arguments.</summary>
        public string? CustomArguments { get; set; }

        /// <summary>Optional working directory.</summary>
        public string? WorkingDirectory { get; set; }

        /// <summary>Bounded connect timeout in milliseconds (default 15,000 ms).</summary>
        public int ConnectTimeoutMs { get; set; } = 15_000;

        /// <summary>When true, passes <c>--wait-for-debugger</c> so the worker reports its PID and waits for debugger attach.</summary>
        public bool WaitForDebugger { get; set; }

        /// <summary>Optional callback invoked when the worker announces its PID for debugger attachment.</summary>
        public Action<int, string>? OnDebuggerWait { get; set; }
    }

    public sealed class ProxyStartupException : Exception
    {
        public ProxyStartupException(string code, string message, int? exitCode = null, string? stderr = null)
            : base(message)
        {
            Code = code;
            ExitCode = exitCode;
            Stderr = stderr ?? string.Empty;
        }

        public string Code { get; }
        public int? ExitCode { get; }
        public string Stderr { get; }
    }

    /// <summary>
    /// Launches and supervises the out-of-process Tier B modern <c>.NET</c> script proxy child process from <c>net472</c>:
    /// <list type="bullet">
    /// <item>Opens a default-deny CurrentUser-only <see cref="SecuredProxyPipeServer"/> with a CSPRNG pipe name.</item>
    /// <item>Passes the pipe name and parent PID exclusively via environment variables (NEVER CLI args).</item>
    /// <item>Assigns the child process to a <see cref="WindowsJobObject"/> (<c>JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE</c>).</item>
    /// <item>Races <c>WaitForConnectionAsync</c> against BOTH a bounded connect timeout AND child process exit so missing .NET runtimes or startup crashes fail fast instead of hanging SQL Agent.</item>
    /// </list>
    /// </summary>
    public sealed class ProxyProcessHost : IDisposable
    {
        public const string PipeNameEnvVar = "VARIA_SSIS_PROXY_PIPE";
        public const string ParentPidEnvVar = "VARIA_SSIS_PROXY_PARENT_PID";
        public const string DirectProxyArg = "--varia-proxy";
        public const string WaitForDebuggerArg = "--wait-for-debugger";

        private readonly SecuredProxyPipeServer _pipe;
        private readonly WindowsJobObject _job;
        private readonly Process _process;
        private readonly StringBuilder _stderr;
        private readonly object _stderrGate;
        private bool _disposed;

        private ProxyProcessHost(
            SecuredProxyPipeServer pipe,
            WindowsJobObject job,
            Process process,
            StringBuilder stderrBuffer,
            object stderrGate)
        {
            _pipe = pipe;
            _job = job;
            _process = process;
            _stderr = stderrBuffer;
            _stderrGate = stderrGate;
        }

        public int ChildPid => _process.Id;
        public string PipeName => _pipe.PipeName;
        public Stream PipeStream => _pipe.Stream;
        public bool HasExited => _process.HasExited;

        public string CapturedStderr
        {
            get
            {
                lock (_stderrGate)
                {
                    return _stderr.ToString();
                }
            }
        }

        /// <summary>
        /// Resolves the process <c>FileName</c> and <c>Arguments</c> for launching the Tier B proxy worker.
        /// Self-contained <c>.exe</c> workers launch directly (<c>FileName = workerExePath</c>,
        /// <c>Arguments = "--varia-proxy"</c>) with zero host <c>.NET</c> runtime dependency;
        /// framework-dependent <c>.dll</c> workers launch via <c>dotnet &lt;dll&gt;</c>.
        /// </summary>
        public static (string FileName, string Arguments) BuildLaunchCommand(ProxyStartOptions options)
        {
            if (options == null) throw new ArgumentNullException(nameof(options));
            if (string.IsNullOrWhiteSpace(options.CustomArguments) && string.IsNullOrWhiteSpace(options.WorkerAssemblyPath))
            {
                throw new ArgumentException("Either WorkerAssemblyPath or CustomArguments must be specified.", nameof(options));
            }

            string fileName;
            string args;
            if (!string.IsNullOrWhiteSpace(options.CustomArguments))
            {
                fileName = options.HostExecutable;
                args = options.CustomArguments!;
            }
            else
            {
                var workerPath = options.WorkerAssemblyPath!.Trim();
                var launchDirectExe = options.IsSelfContained
                    || workerPath.EndsWith(".exe", StringComparison.OrdinalIgnoreCase);
                if (launchDirectExe)
                {
                    fileName = workerPath;
                    args = DirectProxyArg;
                }
                else
                {
                    fileName = options.HostExecutable;
                    args = QuoteArg(workerPath);
                }
            }

            if (options.WaitForDebugger && args.IndexOf(WaitForDebuggerArg, StringComparison.OrdinalIgnoreCase) < 0)
            {
                args = string.IsNullOrEmpty(args) ? WaitForDebuggerArg : args + " " + WaitForDebuggerArg;
            }

            return (fileName, args);
        }

        /// <summary>
        /// Spawns the Tier B proxy worker, assigns it to a <see cref="WindowsJobObject"/>, and waits for its
        /// Named Pipe connection racing against both <see cref="ProxyStartOptions.ConnectTimeoutMs"/> and child exit.
        /// </summary>
        public static ProxyProcessHost StartAndConnect(ProxyStartOptions options, CancellationToken cancellationToken = default)
        {
            if (options == null) throw new ArgumentNullException(nameof(options));
            var (launchFileName, args) = BuildLaunchCommand(options);

            var pipe = SecuredProxyPipeServer.Create();
            WindowsJobObject? job = null;
            Process? process = null;
            var stderrBuffer = new StringBuilder();
            var stderrGate = new object();
            var exitTcs = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);

            try
            {
                job = new WindowsJobObject();

                // Invariant: NEVER pass the CSPRNG pipe name in command-line arguments.
                if (args.IndexOf(pipe.PipeName, StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    throw new InvalidOperationException("Security violation: pipe name must never appear in CLI arguments.");
                }

                var psi = new ProcessStartInfo
                {
                    FileName = launchFileName,
                    Arguments = args,
                    WorkingDirectory = string.IsNullOrWhiteSpace(options.WorkingDirectory)
                        ? (string.IsNullOrWhiteSpace(options.WorkerAssemblyPath) ? Environment.CurrentDirectory : Path.GetDirectoryName(options.WorkerAssemblyPath!) ?? Environment.CurrentDirectory)
                        : options.WorkingDirectory!,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardInput = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                };

                // Pass CSPRNG pipe name & parent PID strictly via child environment variables.
                psi.EnvironmentVariables[PipeNameEnvVar] = pipe.PipeName;
                psi.EnvironmentVariables[ParentPidEnvVar] = Process.GetCurrentProcess().Id.ToString();
                psi.EnvironmentVariables["DOTNET_CLI_TELEMETRY_OPTOUT"] = "1";
                psi.EnvironmentVariables["DOTNET_NOLOGO"] = "1";

                process = new Process
                {
                    StartInfo = psi,
                    EnableRaisingEvents = true,
                };

                process.Exited += (_, __) =>
                {
                    try { exitTcs.TrySetResult(process.ExitCode); }
                    catch (InvalidOperationException) { exitTcs.TrySetResult(-1); }
                };

                process.ErrorDataReceived += (_, ev) =>
                {
                    if (ev.Data == null) return;
                    lock (stderrGate)
                    {
                        if (stderrBuffer.Length < 16_384)
                        {
                            if (stderrBuffer.Length > 0) stderrBuffer.Append('\n');
                            stderrBuffer.Append(ev.Data);
                        }
                    }
                    if (options.WaitForDebugger
                        && options.OnDebuggerWait != null
                        && ev.Data.IndexOf("\"debuggerWait\"", StringComparison.Ordinal) >= 0)
                    {
                        options.OnDebuggerWait(process.Id, ev.Data);
                    }
                };
                // Drain stdout asynchronously so a chatty child cannot deadlock on full pipe buffer.
                process.OutputDataReceived += (_, __) => { };

                try
                {
                    if (!process.Start())
                    {
                        throw new ProxyStartupException("PROXY_SPAWN_FAILED", $"Failed to start Tier B proxy host '{launchFileName}'.");
                    }
                }
                catch (Exception ex) when (!(ex is ProxyStartupException))
                {
                    throw new ProxyStartupException(
                        "PROXY_SPAWN_FAILED",
                        $"Could not start Tier B proxy host '{launchFileName}': {ex.Message}");
                }

                job.AssignProcess(process);
                process.BeginErrorReadLine();
                process.BeginOutputReadLine();

                if (process.HasExited)
                {
                    exitTcs.TrySetResult(process.ExitCode);
                }

                // Race WaitForConnectionAsync against BOTH bounded connect timeout AND child process exit.
                var connectTimeoutMs = Math.Max(50, options.ConnectTimeoutMs);
                using (var connectCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken))
                {
                    var connectTask = pipe.Stream.WaitForConnectionAsync(connectCts.Token);
                    var timeoutTask = Task.Delay(connectTimeoutMs, connectCts.Token);
                    var winner = Task.WhenAny(connectTask, exitTcs.Task, timeoutTask).GetAwaiter().GetResult();

                    if (winner == connectTask)
                    {
                        connectTask.GetAwaiter().GetResult();
                    }
                    else if (winner == exitTcs.Task)
                    {
                        _ = connectTask.ContinueWith(t => { _ = t.Exception; }, TaskContinuationOptions.OnlyOnFaulted);
                        connectCts.Cancel();
                        var exitCode = exitTcs.Task.GetAwaiter().GetResult();
                        // Give async stderr reader a brief moment to flush final lines if child just exited.
                        try { process.WaitForExit(100); } catch { }
                        string errText;
                        lock (stderrGate) { errText = stderrBuffer.ToString(); }
                        throw new ProxyStartupException(
                            "PROXY_EXITED_BEFORE_CONNECT",
                            $"Tier B script proxy exited with code {exitCode} before connecting to the Named Pipe."
                            + (string.IsNullOrWhiteSpace(errText) ? string.Empty : " Stderr: " + errText),
                            exitCode,
                            errText);
                    }
                    else
                    {
                        _ = connectTask.ContinueWith(t => { _ = t.Exception; }, TaskContinuationOptions.OnlyOnFaulted);
                        connectCts.Cancel();
                        string errText;
                        lock (stderrGate) { errText = stderrBuffer.ToString(); }
                        throw new ProxyStartupException(
                            "PROXY_CONNECT_TIMEOUT",
                            $"Tier B script proxy (PID {process.Id}) did not connect within {connectTimeoutMs} ms."
                            + (string.IsNullOrWhiteSpace(errText) ? string.Empty : " Stderr: " + errText),
                            null,
                            errText);
                    }
                }

                return new ProxyProcessHost(pipe, job, process, stderrBuffer, stderrGate);
            }
            catch
            {
                try { pipe.Dispose(); } catch { }
                try { job?.Dispose(); } catch { }
                try
                {
                    if (process != null && !process.HasExited)
                    {
                        process.Kill();
                    }
                }
                catch { }
                try { process?.Dispose(); } catch { }
                throw;
            }
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;

            try { _pipe.Dispose(); } catch { }
            // Disposing the Job Object immediately terminates the child process tree (KILL_ON_JOB_CLOSE).
            try { _job.Dispose(); } catch { }
            try
            {
                if (!_process.HasExited)
                {
                    _process.Kill();
                }
            }
            catch { }
            try { _process.Dispose(); } catch { }
        }

        private static string QuoteArg(string arg)
        {
            if (arg.IndexOf(' ') >= 0 || arg.IndexOf('\t') >= 0)
            {
                return "\"" + arg.Replace("\"", "\\\"") + "\"";
            }
            return arg;
        }
    }
}
