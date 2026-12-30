using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.Diagnostics;
using Varia.Ssis.Core.Expressions;
using Varia.Ssis.Core.Plugins;
using Varia.Ssis.Core.Portability;
using Varia.Ssis.Engine;
using Varia.Ssis.Engine.ControlFlow;
using Varia.Ssis.Engine.Telemetry;

namespace Varia.Ssis.Runner;

/// <summary>
/// Standalone zero-Electron headless CLI runner (<c>varia-ssis-run run &lt;path&gt;</c>).
/// Supports <c>.dtsx</c> packages and <c>.ispac</c> project archives, parameter/variable/env-var overrides,
/// <c>--password-stdin</c> (strictly redacted from all output), <c>--json</c>/<c>--json-events</c>,
/// <c>--timeout</c>, <c>--allowed-root</c>, and <c>--validate-only</c>.
///
/// Exit codes:
/// <list type="bullet">
///   <item><description><c>0</c> = succeeded</description></item>
///   <item><description><c>1</c> = package runtime failure / CLI invocation error</description></item>
///   <item><description><c>2</c> = portability or validation blocker (DPAPI UserKey, Windows-only component, missing password)</description></item>
///   <item><description><c>130</c> = cancelled (SIGINT / timeout)</description></item>
/// </list>
/// </summary>
public static class CliModeRunner
{
    public const int ExitSuccess = 0;
    public const int ExitFailure = 1;
    public const int ExitBlocker = 2;
    public const int ExitCancelled = 130;

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    private sealed class ParsedCliArgs
    {
        public string? Command { get; set; }
        public string? TargetPath { get; set; }
        public string? PackageEntry { get; set; }
        public Dictionary<string, object?> ParamOverrides { get; } = new(StringComparer.OrdinalIgnoreCase);
        public Dictionary<string, object?> VarOverrides { get; } = new(StringComparer.OrdinalIgnoreCase);
        public List<string> AllowedRoots { get; } = [];
        public List<string> Secrets { get; } = [];
        public bool PasswordStdin { get; set; }
        public bool JsonOutput { get; set; }
        public bool ValidateOnly { get; set; }
        public int? TimeoutSeconds { get; set; }
        public bool ShowHelp { get; set; }
        public bool ShowVersion { get; set; }
    }

    public static async Task<int> RunAsync(
        string[] args,
        TextWriter stdout,
        TextWriter stderr,
        TextReader stdin,
        CancellationToken cancellationToken = default,
        Func<string, string?>? getEnvironmentVariable = null)
    {
        var envLookup = getEnvironmentVariable ?? Environment.GetEnvironmentVariable;

        ParsedCliArgs parsed;
        try
        {
            parsed = ParseArgs(args, envLookup);
        }
        catch (ArgumentException ex)
        {
            await stderr.WriteLineAsync($"Error: {ex.Message}").ConfigureAwait(false);
            await PrintUsageAsync(stderr).ConfigureAwait(false);
            return ExitFailure;
        }

        if (parsed.ShowVersion)
        {
            await stdout.WriteLineAsync("varia-ssis-run 1.0.0").ConfigureAwait(false);
            return ExitSuccess;
        }

        if (parsed.ShowHelp || string.IsNullOrEmpty(parsed.Command))
        {
            await PrintUsageAsync(stdout).ConfigureAwait(false);
            return parsed.ShowHelp ? ExitSuccess : ExitFailure;
        }

        if (!string.Equals(parsed.Command, "run", StringComparison.OrdinalIgnoreCase))
        {
            await stderr.WriteLineAsync($"Error: Unknown command '{parsed.Command}'. Expected 'run'.").ConfigureAwait(false);
            await PrintUsageAsync(stderr).ConfigureAwait(false);
            return ExitFailure;
        }

        if (string.IsNullOrWhiteSpace(parsed.TargetPath))
        {
            await stderr.WriteLineAsync("Error: Missing path to .dtsx package or .ispac project archive.").ConfigureAwait(false);
            return ExitFailure;
        }

        SsisCodePages.EnsureRegistered();

        var fullPath = Path.GetFullPath(parsed.TargetPath);
        if (!File.Exists(fullPath))
        {
            await WriteErrorResultAsync(stdout, stderr, parsed.JsonOutput, ExitFailure, "NOT_FOUND", $"File not found: {fullPath}", parsed.Secrets).ConfigureAwait(false);
            return ExitFailure;
        }

        // Enforce upfront file-size cap before loading into memory (M5).
        var fileLen = new FileInfo(fullPath).Length;
        if (fileLen > RpcModeHandler.MaxStagePayloadBytes)
        {
            await WriteErrorResultAsync(
                stdout,
                stderr,
                parsed.JsonOutput,
                ExitFailure,
                RunnerErrorCodes.TooLarge,
                $"Input file exceeds the {RpcModeHandler.MaxStagePayloadBytes / (1024 * 1024)} MiB maximum size limit.",
                parsed.Secrets).ConfigureAwait(false);
            return ExitFailure;
        }

        // Construct timeout/cancellation link BEFORE reading --password-stdin so --timeout bounds stalled stdin (M5).
        using var timeoutCts = parsed.TimeoutSeconds.HasValue
            ? new CancellationTokenSource(TimeSpan.FromSeconds(parsed.TimeoutSeconds.Value))
            : new CancellationTokenSource();
        using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, timeoutCts.Token);

        string? password = null;
        if (parsed.PasswordStdin)
        {
            try
            {
                password = await stdin.ReadLineAsync(linkedCts.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                await WriteErrorResultAsync(stdout, stderr, parsed.JsonOutput, ExitCancelled, RunnerErrorCodes.Cancelled, "Execution canceled while reading password from stdin.", parsed.Secrets).ConfigureAwait(false);
                return ExitCancelled;
            }
            if (!string.IsNullOrEmpty(password))
            {
                parsed.Secrets.Add(password);
            }
        }

        var isIspac = fullPath.EndsWith(".ispac", StringComparison.OrdinalIgnoreCase);
        byte[]? ispacBytes = null;

        try
        {
            DtsxPackage package;
            ProjectParamsDocument? projectParams = null;
            IReadOnlyList<ConnectionManagerDocument>? projectConns = null;
            IReadOnlyDictionary<string, DtsxPackage>? projectPackages = null;

            if (isIspac)
            {
                ispacBytes = await File.ReadAllBytesAsync(fullPath, linkedCts.Token).ConfigureAwait(false);
                try
                {
                    RunnerSubsetMutator.ValidateIspacEncryptionFailClosed(ispacBytes, parsed.PackageEntry, password);
                }
                catch (RunnerRequestException rex) when (rex.Code is RunnerErrorCodes.UnsupportedProtectionLevel or RunnerErrorCodes.PasswordRequired)
                {
                    await WriteErrorResultAsync(stdout, stderr, parsed.JsonOutput, ExitBlocker, rex.Code, rex.Message, parsed.Secrets).ConfigureAwait(false);
                    return ExitBlocker;
                }

                using var ms = new MemoryStream(ispacBytes, writable: false);
                var decrypted = SsisEngineExecutor.DecryptOrReadIspac(ms, password);

                projectParams = !string.IsNullOrEmpty(decrypted.ProjectParamsXml)
                    ? ProjectParamsSerializer.Parse(decrypted.ProjectParamsXml, SsisXmlLimits.LargePackage)
                    : null;

                var conns = new List<ConnectionManagerDocument>();
                foreach (var (_, conmgrXml) in decrypted.ConnectionManagers)
                {
                    conns.Add(ConnectionManagerSerializer.Parse(conmgrXml, SsisXmlLimits.LargePackage));
                }
                projectConns = conns;

                var pkgMap = new Dictionary<string, DtsxPackage>(StringComparer.OrdinalIgnoreCase);
                foreach (var (entryName, pkgXml) in decrypted.Packages)
                {
                    pkgMap[entryName] = DtsxSerializer.Parse(pkgXml, SsisXmlLimits.LargePackage);
                }
                projectPackages = pkgMap;

                var requestedEntry = parsed.PackageEntry;
                if (string.IsNullOrWhiteSpace(requestedEntry))
                {
                    if (pkgMap.Count == 1)
                    {
                        package = pkgMap.Values.First();
                    }
                    else
                    {
                        await WriteErrorResultAsync(
                            stdout,
                            stderr,
                            parsed.JsonOutput,
                            ExitFailure,
                            RunnerErrorCodes.InvalidParams,
                            $"The .ispac archive contains {pkgMap.Count} packages; specify --package <entry>.",
                            parsed.Secrets).ConfigureAwait(false);
                        return ExitFailure;
                    }
                }
                else
                {
                    if (!pkgMap.TryGetValue(requestedEntry, out var found))
                    {
                        found = pkgMap.FirstOrDefault(p =>
                            string.Equals(Path.GetFileName(p.Key), Path.GetFileName(requestedEntry), StringComparison.OrdinalIgnoreCase)).Value;
                    }
                    if (found is null)
                    {
                        await WriteErrorResultAsync(
                            stdout,
                            stderr,
                            parsed.JsonOutput,
                            ExitFailure,
                            RunnerErrorCodes.NotFound,
                            $"Package entry '{requestedEntry}' was not found inside '{Path.GetFileName(fullPath)}'.",
                            parsed.Secrets).ConfigureAwait(false);
                        return ExitFailure;
                    }
                    package = found;
                }
            }
            else
            {
                var xml = await File.ReadAllTextAsync(fullPath, linkedCts.Token).ConfigureAwait(false);
                if (xml.Length > 0 && xml[0] == '\uFEFF') xml = xml[1..];
                var mayBeEncrypted = xml.Contains("EncryptedData", StringComparison.OrdinalIgnoreCase)
                    || xml.Contains("Salt", StringComparison.OrdinalIgnoreCase);
                if (mayBeEncrypted)
                {
                    try
                    {
                        RunnerSubsetMutator.ValidatePackageEncryptionFailClosed(xml, password);
                    }
                    catch (RunnerRequestException rex) when (rex.Code is RunnerErrorCodes.UnsupportedProtectionLevel or RunnerErrorCodes.PasswordRequired)
                    {
                        await WriteErrorResultAsync(stdout, stderr, parsed.JsonOutput, ExitBlocker, rex.Code, rex.Message, parsed.Secrets).ConfigureAwait(false);
                        return ExitBlocker;
                    }
                }

                var decryptedXml = mayBeEncrypted ? RpcModeHandler.DecryptPackageXmlIfNeeded(xml, password) : xml;
                package = DtsxSerializer.Parse(decryptedXml, SsisXmlLimits.LargePackage);
                if (!mayBeEncrypted && package.ProtectionLevel != SsisProtectionLevel.DontSaveSensitive)
                {
                    // Re-verify via authoritative DOM inspector (handles omitted ProtectionLevel and SQL-2008 <DTS:Property> elements cleanly).
                    try
                    {
                        RunnerSubsetMutator.ValidatePackageEncryptionFailClosed(xml, password);
                    }
                    catch (RunnerRequestException rex) when (rex.Code is RunnerErrorCodes.UnsupportedProtectionLevel or RunnerErrorCodes.PasswordRequired)
                    {
                        await WriteErrorResultAsync(stdout, stderr, parsed.JsonOutput, ExitBlocker, rex.Code, rex.Message, parsed.Secrets).ConfigureAwait(false);
                        return ExitBlocker;
                    }
                }
            }

            var pluginStore = new PluginBundleStore();
            var pkgDir = Path.GetDirectoryName(fullPath);
            var installedPlugins = pluginStore.ListInstalledPlugins(pkgDir);

            // Always run offline portability analysis upfront so Windows-only/DPAPI/missing-dependency blockers exit cleanly with code 2.
            var report = SsisPortabilityAnalyzer.Analyze(package, new SsisPortabilityContext(
                PackagePath: fullPath,
                ProjectDirectory: pkgDir,
                ProjectConnectionManagers: projectConns,
                InstalledPlugins: installedPlugins));
            var verdict = SsisPortabilityAnalyzer.EvaluateForTarget(report, RpcModeHandler.BuildLocalCrossPlatformCapabilities());

            if (verdict.Blockers.Count > 0)
            {
                await WriteBlockerReportAsync(stdout, stderr, parsed.JsonOutput, package.ObjectName, verdict, parsed.Secrets).ConfigureAwait(false);
                return ExitBlocker;
            }

            if (parsed.ValidateOnly)
            {
                var lint = SsisPackageLinter.Lint(package, new SsisLintContext(
                    PackageFullPath: fullPath,
                    ProjectDirectory: Path.GetDirectoryName(fullPath),
                    ProjectConnectionManagers: projectConns));
                var lintErrors = lint.Diagnostics.Where(d => string.Equals(d.Severity, "error", StringComparison.OrdinalIgnoreCase)).ToList();
                var exitCode = lintErrors.Count > 0 ? ExitBlocker : ExitSuccess;

                if (parsed.JsonOutput)
                {
                    var obj = new
                    {
                        type = "validation",
                        ok = exitCode == ExitSuccess,
                        exitCode,
                        package = package.ObjectName,
                        warnings = verdict.Warnings.Count + lint.Diagnostics.Count(d => string.Equals(d.Severity, "warning", StringComparison.OrdinalIgnoreCase)),
                        errors = lintErrors.Count,
                        message = exitCode == ExitSuccess
                            ? $"Validation succeeded for '{package.ObjectName}'."
                            : $"Validation failed for '{package.ObjectName}' with {lintErrors.Count} {(lintErrors.Count == 1 ? "error" : "errors")}.",
                    };
                    await stdout.WriteLineAsync(JsonSerializer.Serialize(obj, JsonOptions)).ConfigureAwait(false);
                }
                else
                {
                    await stdout.WriteLineAsync(exitCode == ExitSuccess
                        ? $"Validation passed: {package.ObjectName} (cross-platform ready)"
                        : $"Validation failed: {package.ObjectName} ({lintErrors.Count} {(lintErrors.Count == 1 ? "error" : "errors")})").ConfigureAwait(false);
                }
                return exitCode;
            }

            var sink = new CliTelemetrySink(stdout, parsed.JsonOutput, parsed.Secrets);
            var allowedRoots = parsed.AllowedRoots.Count > 0
                ? parsed.AllowedRoots.Select(Path.GetFullPath).ToList()
                : null;

            var options = new SsisExecutionOptions
            {
                PackagePassword = password,
                BaseDirectory = pkgDir,
                AllowedFileRoots = allowedRoots,
                ProjectParameters = projectParams,
                ProjectConnections = projectConns,
                ProjectPackages = projectPackages,
                ParameterOverrides = parsed.ParamOverrides.Count > 0 ? parsed.ParamOverrides : null,
                VariableOverrides = parsed.VarOverrides.Count > 0 ? parsed.VarOverrides : null,
                TelemetrySink = sink,
                WorkspaceTrusted = true,
                WorkspaceRoot = pkgDir,
                PluginStore = pluginStore,
                RequireWorkspacePluginPin = true,
            };

            var executor = new SsisEngineExecutor();
            var result = await executor.ExecutePackageAsync(package, options, linkedCts.Token).ConfigureAwait(false);

            var finalExit = result.Status switch
            {
                SsisExecutionStatus.Succeeded => ExitSuccess,
                SsisExecutionStatus.Cancelled => ExitCancelled,
                _ => ExitFailure,
            };

            var scrubbedMessage = RunnerSecretScrubber.Scrub(result.Message, parsed.Secrets);
            var scrubbedVars = new Dictionary<string, object?>(StringComparer.OrdinalIgnoreCase);
            foreach (var (k, v) in result.FinalVariables)
            {
                scrubbedVars[k] = v is string s ? RunnerSecretScrubber.Scrub(s, parsed.Secrets) : v;
            }

            if (parsed.JsonOutput)
            {
                var summary = new
                {
                    type = "summary",
                    ok = result.Succeeded,
                    status = result.Status.ToString().ToLowerInvariant(),
                    exitCode = finalExit,
                    package = package.ObjectName,
                    elapsedMs = result.ElapsedMs,
                    errorCount = result.ErrorCount,
                    warningCount = result.WarningCount,
                    message = scrubbedMessage,
                    variables = scrubbedVars,
                };
                await stdout.WriteLineAsync(JsonSerializer.Serialize(summary, JsonOptions)).ConfigureAwait(false);
            }
            else
            {
                await stdout.WriteLineAsync($"[{result.Status}] {package.ObjectName} ({result.ElapsedMs} ms, errors={result.ErrorCount}, warnings={result.WarningCount}): {scrubbedMessage}").ConfigureAwait(false);
            }

            return finalExit;
        }
        catch (OperationCanceledException)
        {
            await WriteErrorResultAsync(
                stdout,
                stderr,
                parsed.JsonOutput,
                ExitCancelled,
                RunnerErrorCodes.Cancelled,
                timeoutCts.IsCancellationRequested && !cancellationToken.IsCancellationRequested
                    ? $"Execution timed out after {parsed.TimeoutSeconds}s and was canceled."
                    : "Execution was canceled.",
                parsed.Secrets).ConfigureAwait(false);
            return ExitCancelled;
        }
        catch (SsisCoreException ex) when (ex.Code is SsisCryptoErrorCodes.InvalidPassword or SsisCryptoErrorCodes.UnsupportedProtectionLevel or SsisCryptoErrorCodes.InvalidEncryptedPayload)
        {
            await WriteErrorResultAsync(stdout, stderr, parsed.JsonOutput, ExitBlocker, ex.Code, ex.Message, parsed.Secrets).ConfigureAwait(false);
            return ExitBlocker;
        }
        catch (Exception ex)
        {
            await WriteErrorResultAsync(stdout, stderr, parsed.JsonOutput, ExitFailure, RunnerErrorCodes.BackendError, ex.Message, parsed.Secrets).ConfigureAwait(false);
            return ExitFailure;
        }
        finally
        {
            RunnerSecureBuffer.Zero(ispacBytes);
        }
    }

    private static ParsedCliArgs ParseArgs(string[] args, Func<string, string?> envLookup)
    {
        var parsed = new ParsedCliArgs();
        for (var i = 0; i < args.Length; i++)
        {
            var arg = args[i];
            if (arg is "--help" or "-h")
            {
                parsed.ShowHelp = true;
                continue;
            }
            if (arg == "--version")
            {
                parsed.ShowVersion = true;
                continue;
            }
            if (arg is "--json" or "--json-events")
            {
                parsed.JsonOutput = true;
                continue;
            }
            if (arg == "--password-stdin")
            {
                parsed.PasswordStdin = true;
                continue;
            }
            if (arg == "--validate-only")
            {
                parsed.ValidateOnly = true;
                continue;
            }
            if (arg == "--package")
            {
                parsed.PackageEntry = RequireFlagValue(args, ref i, "--package");
                continue;
            }
            if (arg == "--param")
            {
                var spec = RequireFlagValue(args, ref i, "--param");
                var (k, v) = SplitKeyValue(spec, "--param");
                parsed.ParamOverrides[k] = v;
                RegisterPotentialSecrets(parsed.Secrets, k, v);
                continue;
            }
            if (arg == "--var")
            {
                var spec = RequireFlagValue(args, ref i, "--var");
                var (k, v) = SplitKeyValue(spec, "--var");
                parsed.VarOverrides[k] = v;
                RegisterPotentialSecrets(parsed.Secrets, k, v);
                continue;
            }
            if (arg == "--env-var")
            {
                var spec = RequireFlagValue(args, ref i, "--env-var");
                var eq = spec.IndexOf('=');
                if (eq == 0)
                    throw new ArgumentException("--env-var requires a non-empty target name before '='.");
                if (eq > 0)
                {
                    // Syntax: --env-var Name=ENV_NAME (maps env var value to param/var without exposing secret in argv)
                    var targetName = spec[..eq].Trim();
                    var envName = spec[(eq + 1)..].Trim();
                    if (string.IsNullOrEmpty(targetName) || string.IsNullOrEmpty(envName))
                        throw new ArgumentException("--env-var Name=ENV_NAME requires both non-empty target and environment variable names.");
                    var envVal = envLookup(envName);
                    if (envVal is null)
                        throw new ArgumentException($"Environment variable '{envName}' referenced by --env-var is not set.");
                    if (envVal.Length >= 3) parsed.Secrets.Add(envVal);
                    RegisterPotentialSecrets(parsed.Secrets, targetName, envVal);
                    if (targetName.StartsWith("User::", StringComparison.OrdinalIgnoreCase))
                        parsed.VarOverrides[targetName] = envVal;
                    else
                        parsed.ParamOverrides[targetName] = envVal;
                }
                else
                {
                    // Syntax: --env-var ENV_NAME (uses ENV_NAME as parameter name and reads its value from environment)
                    var envName = spec.Trim();
                    if (string.IsNullOrEmpty(envName))
                        throw new ArgumentException("--env-var requires a non-empty environment variable name.");
                    var envVal = envLookup(envName);
                    if (envVal is null)
                        throw new ArgumentException($"Environment variable '{envName}' referenced by --env-var is not set.");
                    if (envVal.Length >= 3) parsed.Secrets.Add(envVal);
                    RegisterPotentialSecrets(parsed.Secrets, envName, envVal);
                    parsed.ParamOverrides[envName] = envVal;
                }
                continue;
            }
            if (arg == "--timeout")
            {
                var raw = RequireFlagValue(args, ref i, "--timeout");
                if (!int.TryParse(raw, out var sec) || sec <= 0 || sec > 86_400)
                    throw new ArgumentException("--timeout must be a positive integer number of seconds (1..86400).");
                parsed.TimeoutSeconds = sec;
                continue;
            }
            if (arg == "--allowed-root")
            {
                parsed.AllowedRoots.Add(RequireFlagValue(args, ref i, "--allowed-root"));
                continue;
            }
            if (arg.StartsWith('-'))
            {
                throw new ArgumentException($"Unknown option '{arg}'.");
            }
            if (parsed.Command is null)
            {
                parsed.Command = arg;
            }
            else if (parsed.TargetPath is null)
            {
                parsed.TargetPath = arg;
            }
            else
            {
                throw new ArgumentException($"Unexpected positional argument '{arg}'.");
            }
        }
        return parsed;
    }

    private static void RegisterPotentialSecrets(List<string> secrets, string name, string value)
    {
        if (string.IsNullOrEmpty(value)) return;
        if (value.Length >= 3 && RunnerSecretScrubber.IsSensitiveVariableOrParamName(name)
            && !secrets.Contains(value, StringComparer.Ordinal))
        {
            secrets.Add(value);
        }
        foreach (var extracted in RunnerSecretScrubber.ExtractConnectionSecrets(value))
        {
            if (!secrets.Contains(extracted, StringComparer.Ordinal))
            {
                secrets.Add(extracted);
            }
        }
    }

    private static string RequireFlagValue(string[] args, ref int index, string flag)
    {
        if (index + 1 >= args.Length)
            throw new ArgumentException($"Option '{flag}' requires a value.");
        return args[++index];
    }

    private static (string Key, string Value) SplitKeyValue(string spec, string flag)
    {
        var eq = spec.IndexOf('=');
        if (eq <= 0)
            throw new ArgumentException($"Option '{flag}' expects Name=Value format.");
        var key = spec[..eq].Trim();
        var value = spec[(eq + 1)..];
        if (key.Length == 0)
            throw new ArgumentException($"Option '{flag}' requires a non-empty name before '='.");
        return (key, value);
    }

    private static async Task WriteBlockerReportAsync(
        TextWriter stdout,
        TextWriter stderr,
        bool json,
        string packageName,
        SsisTargetPortabilityVerdict verdict,
        IReadOnlyList<string> secrets)
    {
        if (json)
        {
            var payload = new
            {
                type = "blocker",
                ok = false,
                exitCode = ExitBlocker,
                package = packageName,
                summary = RunnerSecretScrubber.Scrub(verdict.Summary, secrets),
                blockers = verdict.Blockers.Select(b => new
                {
                    code = b.RuleCode,
                    node = b.NodeName,
                    title = RunnerSecretScrubber.Scrub(b.Title, secrets),
                    message = RunnerSecretScrubber.Scrub(b.Message, secrets),
                }).ToList(),
            };
            await stdout.WriteLineAsync(JsonSerializer.Serialize(payload, JsonOptions)).ConfigureAwait(false);
        }
        else
        {
            await stderr.WriteLineAsync($"Portability/Validation blockers prevent running '{packageName}' on local .NET:").ConfigureAwait(false);
            foreach (var b in verdict.Blockers)
            {
                await stderr.WriteLineAsync($"  [{b.RuleCode}] {b.NodeName}: {RunnerSecretScrubber.Scrub(b.Message, secrets)}").ConfigureAwait(false);
            }
        }
    }

    private static async Task WriteErrorResultAsync(
        TextWriter stdout,
        TextWriter stderr,
        bool json,
        int exitCode,
        string code,
        string message,
        IReadOnlyList<string> secrets)
    {
        var safe = RunnerSecretScrubber.Scrub(message, secrets);
        if (json)
        {
            var payload = new
            {
                type = "error",
                ok = false,
                exitCode,
                code,
                message = safe,
            };
            await stdout.WriteLineAsync(JsonSerializer.Serialize(payload, JsonOptions)).ConfigureAwait(false);
        }
        else
        {
            await stderr.WriteLineAsync($"[{code}] {safe}").ConfigureAwait(false);
        }
    }

    private static Task PrintUsageAsync(TextWriter writer) => writer.WriteLineAsync(
        """
        Usage:
          varia-ssis-run --rpc
          varia-ssis-run run <package.dtsx|project.ispac> [options]

        Options:
          --package <entry>       Package entry name inside a .ispac archive
          --param <Name=Value>    Override a package or project parameter (repeatable)
          --var <User::Name=Val>  Override a User:: variable (repeatable)
          --env-var <Name=ENV>    Bind a parameter/variable from an environment variable (redacted)
          --password-stdin        Read package/project unlock password from stdin (redacted)
          --json                  Emit NDJSON events and summary
          --timeout <seconds>     Cancel execution after timeout seconds (exit 130)
          --allowed-root <dir>    Allow file/script access under directory (repeatable)
          --validate-only         Run cross-platform portability & validation without executing
          --version               Print runner version
          -h, --help              Show this help
        """);

    private sealed class CliTelemetrySink(TextWriter stdout, bool json, IReadOnlyList<string> secrets) : ISsisExecutionTelemetrySink
    {
        private readonly object _writeGate = new();

        public void OnEvent(ExecutionEventEntry entry)
        {
            var safeSource = RunnerSecretScrubber.Scrub(entry.Source, secrets);
            var safeMessage = RunnerSecretScrubber.Scrub(entry.Message, secrets);
            lock (_writeGate)
            {
                if (json)
                {
                    var line = JsonSerializer.Serialize(new
                    {
                        type = "event",
                        seq = entry.Seq,
                        timestamp = entry.Timestamp,
                        level = entry.Level,
                        source = safeSource,
                        message = safeMessage,
                    }, JsonOptions);
                    stdout.WriteLine(line);
                }
                else
                {
                    stdout.WriteLine($"[{entry.Level}] {safeSource}: {safeMessage}");
                }
            }
        }

        public void OnNodeState(ExecutionNodeStateUpdate update) { }
        public void OnPerfSpan(ExecutionPerfSpan span) { }
    }
}
