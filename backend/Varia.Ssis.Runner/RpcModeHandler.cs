using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.Diagnostics;
using Varia.Ssis.Core.Plugins;
using Varia.Ssis.Core.Portability;
using Varia.Ssis.Engine;
using Varia.Ssis.Engine.ControlFlow;
using Varia.Ssis.Engine.DataFlow;
using Varia.Ssis.Engine.Telemetry;

namespace Varia.Ssis.Runner;

/// <summary>
/// Per-request context passed into <see cref="RpcModeHandler"/> carrying cancellation and live
/// Protocol v2 <c>EVENT</c> emission (with optional sensitive wire-zeroing for Data Viewer batches).
/// </summary>
public sealed class RpcRequestContext(
    CancellationToken token,
    Func<object, bool, bool, bool> sendEvent)
{
    public CancellationToken Token { get; } = token;

    public bool SendEvent(object payload, bool droppable = false, bool sensitive = false) =>
        sendEvent(payload, droppable, sensitive);
}

/// <summary>
/// Cross-platform <c>--rpc</c> method dispatcher for <c>Varia.Ssis.Runner</c>, implementing the
/// shared Protocol v2 <c>ssisHost.*</c> execution, staging, validation, live Data Viewer, and
/// connection-test contract backed by <c>Varia.Ssis.Engine</c> and <see cref="SsisPortabilityAnalyzer"/>.
/// </summary>
public sealed class RpcModeHandler : IDisposable
{
    public const int MaxInlineXmlBytes = 2 * 1024 * 1024;
    public const int MaxStagePayloadBytes = 64 * 1024 * 1024;
    public const int MaxIdChars = 4096;
    public const int MaxPasswordChars = 1024;
    public const int MaxSelectedExecutables = 512;
    public const int MaxValidationDiagnostics = 2_000;

    private static readonly int MaxInlineBase64Chars = ((MaxInlineXmlBytes + 2) / 3) * 4 + 4;

    public static readonly string[] SupportedMethods =
    [
        "ssisHost.probe",
        "ssisHost.stage.begin",
        "ssisHost.stage.chunk",
        "ssisHost.stage.commit",
        "ssisHost.stage.abort",
        "ssisHost.exec.run",
        "ssisHost.exec.resume",
        "ssisHost.exec.stop",
        "ssisHost.exec.viewerControl",
        "ssisHost.exec.hybridLeafComplete",
        "ssisHost.exec.validate",
        "ssisHost.connection.test",
    ];

    public static readonly IReadOnlySet<string> SensitiveRequestMethods = new HashSet<string>(StringComparer.Ordinal)
    {
        "ssisHost.stage.chunk",
        "ssisHost.exec.run",
        "ssisHost.exec.hybridLeafComplete",
        "ssisHost.exec.validate",
        "ssisHost.connection.test",
    };

    private readonly RunnerStageStore _stageStore = new();
    private readonly RunnerExecutionRegistry _executions = new();
    private readonly SsisEngineExecutor _executor = new();

    public string[] Methods => SupportedMethods;

    public static string CurrentArchToken() => RuntimeInformation.ProcessArchitecture switch
    {
        Architecture.Arm64 => "arm64",
        Architecture.X86 => "x86",
        _ => "x64",
    };

    public static string CurrentOsToken()
    {
        if (OperatingSystem.IsWindows()) return "win32";
        if (OperatingSystem.IsMacOS()) return "darwin";
        return "linux";
    }

    public static SsisExecutionTargetCapabilities BuildLocalCrossPlatformCapabilities()
    {
        var os = CurrentOsToken();
        return new SsisExecutionTargetCapabilities(
            TargetId: "local-cp",
            Kind: "localCrossPlatform",
            Os: os,
            Arch: CurrentArchToken(),
            InstalledProviders: ["Microsoft.Data.SqlClient", "FlatFile", "ODBC"],
            SupportsWindowsAuth: OperatingSystem.IsWindows(),
            SupportsMsdtc: false,
            SupportsUnixOdbc: !OperatingSystem.IsWindows(),
            LatencyMs: 0);
    }

    public Task<object> DispatchAsync(string method, JsonElement parameters, RpcRequestContext context)
    {
        if (parameters.ValueKind != JsonValueKind.Object)
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Request parameters must be an object.");

        return method switch
        {
            "ssisHost.probe" => HandleProbeAsync(parameters, context),
            "ssisHost.stage.begin" => HandleStageBeginAsync(parameters, context),
            "ssisHost.stage.chunk" => HandleStageChunkAsync(parameters, context),
            "ssisHost.stage.commit" => HandleStageCommitAsync(parameters, context),
            "ssisHost.stage.abort" => HandleStageAbortAsync(parameters, context),
            "ssisHost.exec.run" => HandleExecRunAsync(parameters, context),
            "ssisHost.exec.resume" => HandleExecResumeAsync(parameters, context),
            "ssisHost.exec.stop" => HandleExecStopAsync(parameters, context),
            "ssisHost.exec.viewerControl" => HandleExecViewerControlAsync(parameters, context),
            "ssisHost.exec.hybridLeafComplete" => HandleExecHybridLeafCompleteAsync(parameters, context),
            "ssisHost.exec.validate" => HandleExecValidateAsync(parameters, context),
            "ssisHost.connection.test" => HandleConnectionTestAsync(parameters, context),
            _ => throw new RunnerRequestException(RunnerErrorCodes.MethodNotFound, $"Method '{method}' is not supported by Varia.Ssis.Runner."),
        };
    }

    public void CancelAllExecutions() => _executions.CancelAll();

    public void Dispose()
    {
        _executions.Dispose();
        _stageStore.Dispose();
    }

    private static Task<object> HandleProbeAsync(JsonElement parameters, RpcRequestContext context)
    {
        EnsureOnlyKeys(parameters);
        context.Token.ThrowIfCancellationRequested();

        var bands = new List<object?>
        {
            new Dictionary<string, object?>(StringComparer.Ordinal) { ["band"] = "15.0", ["sqlVersion"] = "2019", ["installed"] = true },
            new Dictionary<string, object?>(StringComparer.Ordinal) { ["band"] = "16.0", ["sqlVersion"] = "2022", ["installed"] = true },
            new Dictionary<string, object?>(StringComparer.Ordinal) { ["band"] = "17.0", ["sqlVersion"] = "2025", ["installed"] = true },
        };

        var result = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["supported"] = true,
            ["arch"] = CurrentArchToken(),
            ["runtime"] = RuntimeInformation.FrameworkDescription,
            ["dpapiAvailable"] = false,
            ["staReady"] = false,
            ["bands"] = bands,
        };
        return Task.FromResult<object>(result);
    }

    private Task<object> HandleStageBeginAsync(JsonElement parameters, RpcRequestContext context)
    {
        EnsureOnlyKeys(parameters, "kind", "totalBytes", "expectedChunks", "targetBand");
        context.Token.ThrowIfCancellationRequested();

        var kind = RequireString(parameters, "kind", 1, 32);
        var totalBytes = RequireInt64(parameters, "totalBytes", 1, 9_007_199_254_740_991L);
        var expectedChunks = (int)RequireInt64(parameters, "expectedChunks", 1, RunnerStageStore.MaxChunksPerStage);
        var targetBand = OptionalString(parameters, "targetBand", 1, 16);

        var stageId = _stageStore.Begin(kind, totalBytes, expectedChunks, targetBand);
        return Task.FromResult<object>(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["stageId"] = stageId,
            ["maxChunkBytes"] = RunnerStageStore.MaxChunkBytes,
            ["maxTotalBytes"] = RunnerStageStore.MaxTotalBytes,
        });
    }

    private Task<object> HandleStageChunkAsync(JsonElement parameters, RpcRequestContext context)
    {
        EnsureOnlyKeys(parameters, "stageId", "index", "dataBase64");
        context.Token.ThrowIfCancellationRequested();

        var stageId = RequireString(parameters, "stageId", 1, 64);
        var index = (int)RequireInt64(parameters, "index", 0, RunnerStageStore.MaxChunksPerStage - 1);
        var dataBase64 = RequireString(parameters, "dataBase64", 1, 4 * 1024 * 1024);
        var bytes = DecodeBoundedBase64(dataBase64, RunnerStageStore.MaxChunkBytes, "dataBase64", requireNonEmpty: true);

        var (receivedChunks, receivedBytes) = _stageStore.AddChunk(stageId, index, bytes);
        return Task.FromResult<object>(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["stageId"] = stageId,
            ["index"] = index,
            ["receivedChunks"] = receivedChunks,
            ["receivedBytes"] = receivedBytes,
        });
    }

    private Task<object> HandleStageCommitAsync(JsonElement parameters, RpcRequestContext context)
    {
        EnsureOnlyKeys(parameters, "stageId", "sha256");
        context.Token.ThrowIfCancellationRequested();

        var stageId = RequireString(parameters, "stageId", 1, 64);
        var sha256 = OptionalString(parameters, "sha256", 64, 64);

        var (bytes, actualHex) = _stageStore.Commit(stageId, sha256);
        return Task.FromResult<object>(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["stageId"] = stageId,
            ["committed"] = true,
            ["bytes"] = bytes,
            ["sha256"] = actualHex,
        });
    }

    private Task<object> HandleStageAbortAsync(JsonElement parameters, RpcRequestContext context)
    {
        EnsureOnlyKeys(parameters, "stageId");
        context.Token.ThrowIfCancellationRequested();

        var stageId = RequireString(parameters, "stageId", 1, 64);
        var aborted = _stageStore.Abort(stageId);
        return Task.FromResult<object>(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["stageId"] = stageId,
            ["aborted"] = aborted,
        });
    }

    private async Task<object> HandleExecRunAsync(JsonElement parameters, RpcRequestContext context)
    {
        // Peek stageId early so any pre-try validation/trust/Busy rejection still frees caller's staged buffer (M3).
        string? earlyStageId = null;
        if (parameters.TryGetProperty("stageId", out var rawEarlyStage) && rawEarlyStage.ValueKind == JsonValueKind.String)
        {
            earlyStageId = rawEarlyStage.GetString()?.Trim();
        }

        string runId;
        string kind;
        string scope;
        string? stageId;
        string? packageXmlBase64;
        string? packageEntryName;
        string? packagePassword;
        string targetBand;
        string? targetExecutableId;
        IReadOnlyList<string> selectedExecutableIds;
        IReadOnlyList<DataViewerTapSpec> dataViewers;
        bool pauseAtStart;
        bool hasStage;
        bool trusted;
        string? workspaceRoot;
        string? canonicalWorkspaceRoot = null;
        bool requireWorkspacePluginPin;
        Dictionary<string, object?>? variableOverrides;
        Dictionary<string, object?>? parameterOverrides;
        (string RemoteHostLabel, HashSet<string> RemoteTargetNodeIds)? hybridMode;
        RunnerExecutionSession session;

        try
        {
            EnsureOnlyKeys(
                parameters,
                "trusted",
                "runId",
                "kind",
                "scope",
                "stageId",
                "packageXmlBase64",
                "packageEntryName",
                "packagePassword",
                "targetBand",
                "targetExecutableId",
                "selectedExecutableIds",
                "pauseAtStart",
                "dataViewers",
                "workspaceRoot",
                "requireWorkspacePluginPin",
                "variableOverrides",
                "parameterOverrides",
                "hybridMode");
            context.Token.ThrowIfCancellationRequested();

            // Defense-in-depth Workspace Trust gate (fail closed).
            if (!TryGetBool(parameters, "trusted", out trusted) || !trusted)
            {
                throw new RunnerRequestException(
                    RunnerErrorCodes.UntrustedWorkspace,
                    "Local .NET SSIS execution is blocked in Restricted (Untrusted) Mode. Trust this workspace folder first.");
            }

            runId = OptionalString(parameters, "runId", 1, 64)?.Trim() ?? Guid.NewGuid().ToString("D");
            kind = OptionalString(parameters, "kind", 1, 16) ?? "package";
            if (kind is not ("package" or "project"))
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Parameter 'kind' must be 'package' or 'project'.");

            scope = OptionalString(parameters, "scope", 1, 16) ?? "package";
            if (scope is not ("package" or "container" or "subset"))
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Parameter 'scope' must be 'package', 'container', or 'subset'.");

            stageId = OptionalString(parameters, "stageId", 1, 64)?.Trim();
            packageXmlBase64 = OptionalString(parameters, "packageXmlBase64", 1, MaxInlineBase64Chars);
            packageEntryName = OptionalString(parameters, "packageEntryName", 1, MaxIdChars)?.Trim();
            packagePassword = OptionalString(parameters, "packagePassword", 0, MaxPasswordChars);
            targetBand = OptionalString(parameters, "targetBand", 3, 16) ?? "16.0";
            if (targetBand is not ("15.0" or "16.0" or "17.0"))
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Parameter 'targetBand' must be 15.0, 16.0, or 17.0.");

            targetExecutableId = OptionalString(parameters, "targetExecutableId", 1, MaxIdChars)?.Trim();
            selectedExecutableIds = ParseStringList(parameters, "selectedExecutableIds", MaxSelectedExecutables, MaxIdChars);
            dataViewers = ParseDataViewers(parameters);
            pauseAtStart = OptionalBool(parameters, "pauseAtStart", defaultValue: false);
            workspaceRoot = OptionalString(parameters, "workspaceRoot", 1, 2048)?.Trim();
            if (!string.IsNullOrWhiteSpace(workspaceRoot))
            {
                try
                {
                    canonicalWorkspaceRoot = SsisPathGuard.CanonicalizeRoot(workspaceRoot);
                }
                catch (SsisCoreException ex)
                {
                    throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Invalid workspaceRoot: {ex.Message}", ex);
                }
            }
            requireWorkspacePluginPin = OptionalBool(parameters, "requireWorkspacePluginPin", defaultValue: true);
            variableOverrides = ParseRunnerOverrides(parameters, "variableOverrides", allowParameterPrefixes: false);
            parameterOverrides = ParseRunnerOverrides(parameters, "parameterOverrides", allowParameterPrefixes: true);
            hybridMode = ParseHybridMode(parameters);

            if (scope == "container" && string.IsNullOrEmpty(targetExecutableId))
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Single-container execution requires 'targetExecutableId'.");
            if (scope == "subset" && selectedExecutableIds.Count == 0)
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Partial subset execution requires at least one entry in 'selectedExecutableIds'.");
            if (kind == "project" && string.IsNullOrEmpty(packageEntryName))
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Project stream execution requires 'packageEntryName'.");

            hasStage = !string.IsNullOrEmpty(stageId);
            var hasInline = !string.IsNullOrEmpty(packageXmlBase64);
            if (hasStage == hasInline)
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Exactly one of 'stageId' or 'packageXmlBase64' must be provided.");

            session = _executions.Register(runId, context.Token);
        }
        catch
        {
            if (!string.IsNullOrEmpty(earlyStageId)) _stageStore.Abort(earlyStageId);
            throw;
        }

        var sw = Stopwatch.StartNew();
        var hostPid = Environment.ProcessId;
        byte[]? ownedBytes = null;
        IReadOnlyList<string> skippedIds = [];
        var secretsList = new List<string>();
        if (!string.IsNullOrEmpty(packagePassword)) secretsList.Add(packagePassword!);
        CollectSensitiveRunnerOverrideSecrets(variableOverrides, secretsList);
        CollectSensitiveRunnerOverrideSecrets(parameterOverrides, secretsList);
        var secrets = secretsList.Count == 0 ? Array.Empty<string>() : secretsList.ToArray();

        using var batcher = new RunnerEventBatcher(
            runId,
            (payload, droppable, sensitive) => { _ = context.SendEvent(payload, droppable, sensitive); },
            secretsToScrub: secrets);

        try
        {
            ownedBytes = hasStage
                ? _stageStore.TakeCommittedBytes(stageId!, MaxStagePayloadBytes)
                : DecodeBoundedBase64(packageXmlBase64!, MaxInlineXmlBytes, "packageXmlBase64", requireNonEmpty: true);

            DtsxPackage packageToRun;
            ProjectParamsDocument? projectParams = null;
            IReadOnlyList<ConnectionManagerDocument>? projectConns = null;
            IReadOnlyDictionary<string, DtsxPackage>? projectPackages = null;

            if (kind == "package")
            {
                var packageXml = Encoding.UTF8.GetString(ownedBytes);
                if (packageXml.Length > 0 && packageXml[0] == '\uFEFF')
                    packageXml = packageXml[1..];

                RunnerSubsetMutator.ValidatePackageEncryptionFailClosed(packageXml, packagePassword);

                // Decrypt BEFORE subset/container mutation so ProtectionLevel=3 (EncryptAllWithPassword)
                // root <EncryptedData> is unwrapped into <DTS:Executable> first (H2).
                var decryptedXml = DecryptPackageXmlIfNeeded(packageXml, packagePassword);
                var effectiveXml = decryptedXml;
                if (scope == "container")
                {
                    var mutated = RunnerSubsetMutator.MutateForSubset(decryptedXml, [targetExecutableId!]);
                    effectiveXml = mutated.EffectiveXml;
                    skippedIds = mutated.SkippedExecutableIds;
                }
                else if (scope == "subset")
                {
                    var mutated = RunnerSubsetMutator.MutateForSubset(decryptedXml, selectedExecutableIds);
                    effectiveXml = mutated.EffectiveXml;
                    skippedIds = mutated.SkippedExecutableIds;
                }

                packageToRun = DtsxSerializer.Parse(effectiveXml, SsisXmlLimits.LargePackage);
            }
            else
            {
                RunnerSubsetMutator.ValidateIspacEncryptionFailClosed(ownedBytes, packageEntryName, packagePassword);
                using var ms = new MemoryStream(ownedBytes, writable: false);
                var decrypted = SsisEngineExecutor.DecryptOrReadIspac(ms, packagePassword);

                projectParams = !string.IsNullOrEmpty(decrypted.ProjectParamsXml)
                    ? ProjectParamsSerializer.Parse(decrypted.ProjectParamsXml, SsisXmlLimits.LargePackage)
                    : null;
                var connsList = new List<ConnectionManagerDocument>();
                foreach (var (_, conmgrXml) in decrypted.ConnectionManagers)
                {
                    connsList.Add(ConnectionManagerSerializer.Parse(conmgrXml, SsisXmlLimits.LargePackage));
                }
                projectConns = connsList;

                var pkgMap = new Dictionary<string, DtsxPackage>(StringComparer.OrdinalIgnoreCase);
                foreach (var (entryName, pkgXml) in decrypted.Packages)
                {
                    pkgMap[entryName] = DtsxSerializer.Parse(pkgXml, SsisXmlLimits.LargePackage);
                }
                projectPackages = pkgMap;

                if (!pkgMap.TryGetValue(packageEntryName!, out var entryPkg))
                {
                    var matched = pkgMap.FirstOrDefault(p =>
                        string.Equals(Path.GetFileName(p.Key), Path.GetFileName(packageEntryName!), StringComparison.OrdinalIgnoreCase));
                    entryPkg = matched.Value ?? throw new RunnerRequestException(
                        RunnerErrorCodes.NotFound,
                        $"Package entry '{packageEntryName}' was not found inside the .ispac archive.");
                }

                if (scope == "container")
                {
                    (_, skippedIds) = RunnerSubsetMutator.ApplySubsetToModel(entryPkg, [targetExecutableId!]);
                }
                else if (scope == "subset")
                {
                    (_, skippedIds) = RunnerSubsetMutator.ApplySubsetToModel(entryPkg, selectedExecutableIds);
                }

                packageToRun = entryPkg;
            }

            // Emit execution.started so the UI immediately binds the live run and PID.
            var startedPayload = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["type"] = "execution.started",
                ["runId"] = runId,
                ["scope"] = scope,
                ["targetBand"] = targetBand,
                ["ssisHostPid"] = (long)hostPid,
            };
            if (skippedIds.Count > 0)
            {
                startedPayload["skippedExecutableIds"] = skippedIds.Cast<object?>().ToList();
            }
            context.SendEvent(startedPayload, droppable: false);

            if (pauseAtStart)
            {
                session.EnterPause();
                context.SendEvent(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["type"] = "execution.paused",
                    ["runId"] = runId,
                    ["ssisHostPid"] = (long)hostPid,
                    ["targetBand"] = targetBand,
                    ["scope"] = scope,
                    ["message"] = $"Paused at start — attach debugger to Varia.Ssis.Runner (PID {hostPid}).",
                }, droppable: false);

                var resumed = await session.WaitForResumeAsync().ConfigureAwait(false);
                if (!resumed || session.Token.IsCancellationRequested)
                {
                    batcher.FlushFinal();
                    return BuildExecRunOutcome(
                        ok: false,
                        status: "cancelled",
                        elapsedMs: sw.ElapsedMilliseconds,
                        hostPid: hostPid,
                        errorCount: 0,
                        warningCount: 0,
                        droppedEvents: batcher.DroppedCount,
                        skippedIds: skippedIds,
                        message: "Execution was canceled while paused at start.",
                        code: RunnerErrorCodes.Cancelled,
                        perf: ExecutionPerfOutcome.Empty);
                }

                context.SendEvent(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["type"] = "execution.resumed",
                    ["runId"] = runId,
                    ["ssisHostPid"] = (long)hostPid,
                }, droppable: false);
            }

            IHybridRemoteTaskProxy? hybridProxy = hybridMode is { } hm
                ? new RunnerHybridTaskProxy(hm.RemoteHostLabel, hm.RemoteTargetNodeIds, runId, session, context)
                : null;

            var execOptions = new SsisExecutionOptions
            {
                RunId = runId,
                PackagePassword = packagePassword,
                BaseDirectory = canonicalWorkspaceRoot,
                AllowedFileRoots = canonicalWorkspaceRoot is not null ? [canonicalWorkspaceRoot] : null,
                ProjectParameters = projectParams,
                ProjectConnections = projectConns,
                ProjectPackages = projectPackages,
                VariableOverrides = variableOverrides,
                ParameterOverrides = parameterOverrides,
                TelemetrySink = batcher,
                DataViewerSpecs = dataViewers.Count > 0 ? dataViewers : null,
                DataViewerController = dataViewers.Count > 0 ? session.DataViewerController : null,
                WorkspaceTrusted = trusted,
                WorkspaceRoot = canonicalWorkspaceRoot,
                PluginStore = new PluginBundleStore(),
                RequireWorkspacePluginPin = requireWorkspacePluginPin,
                HybridRemoteProxy = hybridProxy,
            };

            var outcome = await _executor.ExecutePackageAsync(packageToRun, execOptions, session.Token).ConfigureAwait(false);
            batcher.FlushFinal();

            var statusWire = outcome.Status switch
            {
                SsisExecutionStatus.Succeeded => "succeeded",
                SsisExecutionStatus.Cancelled => "cancelled",
                _ => "failed",
            };

            return BuildExecRunOutcome(
                ok: outcome.Succeeded,
                status: statusWire,
                elapsedMs: Math.Max(outcome.ElapsedMs, sw.ElapsedMilliseconds),
                hostPid: hostPid,
                errorCount: outcome.ErrorCount,
                warningCount: outcome.WarningCount,
                droppedEvents: batcher.DroppedCount,
                skippedIds: skippedIds,
                message: RunnerSecretScrubber.Scrub(outcome.Message, secrets),
                code: outcome.Status == SsisExecutionStatus.Cancelled ? RunnerErrorCodes.Cancelled : null,
                perf: outcome.Perf);
        }
        catch (RunnerRequestException)
        {
            throw;
        }
        catch (SsisEngineException ex)
        {
            batcher.FlushFinal();
            return BuildExecRunOutcome(
                ok: false,
                status: "failed",
                elapsedMs: sw.ElapsedMilliseconds,
                hostPid: hostPid,
                errorCount: 1,
                warningCount: 0,
                droppedEvents: batcher.DroppedCount,
                skippedIds: skippedIds,
                message: RunnerSecretScrubber.Scrub(ex.Message, secrets),
                code: ex.Code,
                perf: ExecutionPerfOutcome.Empty);
        }
        catch (SsisCoreException ex)
        {
            batcher.FlushFinal();
            return BuildExecRunOutcome(
                ok: false,
                status: "failed",
                elapsedMs: sw.ElapsedMilliseconds,
                hostPid: hostPid,
                errorCount: 1,
                warningCount: 0,
                droppedEvents: batcher.DroppedCount,
                skippedIds: skippedIds,
                message: RunnerSecretScrubber.Scrub(ex.Message, secrets),
                code: ex.Code,
                perf: ExecutionPerfOutcome.Empty);
        }
        finally
        {
            _executions.Unregister(runId);
            RunnerSecureBuffer.Zero(ownedBytes);
            if (hasStage) _stageStore.Abort(stageId!);
        }
    }

    private Task<object> HandleExecResumeAsync(JsonElement parameters, RpcRequestContext context)
    {
        EnsureOnlyKeys(parameters, "runId");
        context.Token.ThrowIfCancellationRequested();
        var runId = RequireString(parameters, "runId", 1, 64).Trim();
        var (resumed, found) = _executions.Resume(runId);
        return Task.FromResult<object>(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["runId"] = runId,
            ["resumed"] = resumed,
            ["found"] = found,
        });
    }

    private Task<object> HandleExecStopAsync(JsonElement parameters, RpcRequestContext context)
    {
        EnsureOnlyKeys(parameters, "runId");
        context.Token.ThrowIfCancellationRequested();
        var runId = RequireString(parameters, "runId", 1, 64).Trim();
        var (stopped, found) = _executions.Stop(runId);
        return Task.FromResult<object>(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["runId"] = runId,
            ["stopped"] = stopped,
            ["found"] = found,
        });
    }

    private Task<object> HandleExecViewerControlAsync(JsonElement parameters, RpcRequestContext context)
    {
        EnsureOnlyKeys(parameters, "runId", "viewerId", "action");
        context.Token.ThrowIfCancellationRequested();

        var runId = RequireString(parameters, "runId", 1, 64).Trim();
        var viewerId = RequireString(parameters, "viewerId", 1, 64).Trim();
        var action = RequireString(parameters, "action", 1, 32).Trim();
        if (action is not ("pause" or "resume" or "stepBuffer" or "detach"))
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Parameter 'action' must be 'pause', 'resume', 'stepBuffer', or 'detach'.");

        var (applied, found, state) = _executions.ControlViewer(runId, viewerId, action);
        return Task.FromResult<object>(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["runId"] = runId,
            ["viewerId"] = viewerId,
            ["action"] = action,
            ["applied"] = applied,
            ["found"] = found,
            ["state"] = state,
        });
    }

    private Task<object> HandleExecHybridLeafCompleteAsync(JsonElement parameters, RpcRequestContext context)
    {
        EnsureOnlyKeys(
            parameters,
            "runId",
            "proxyCallId",
            "ok",
            "cancelled",
            "hostOrigin",
            "durationMs",
            "errorMessage",
            "errorCode",
            "rowsProcessed",
            "variableMutations");
        context.Token.ThrowIfCancellationRequested();

        var runId = RequireString(parameters, "runId", 1, 64).Trim();
        var proxyCallId = RequireString(parameters, "proxyCallId", 1, 64).Trim();
        if (!TryGetBool(parameters, "ok", out var ok))
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Parameter 'ok' must be a boolean.");
        var cancelled = OptionalBool(parameters, "cancelled", defaultValue: false);
        var hostOrigin = OptionalString(parameters, "hostOrigin", 1, 160)?.Trim() ?? "Remote: Windows Host";
        var durationMs = OptionalInt64(parameters, "durationMs", 0, long.MaxValue) ?? 0;
        var errorMessage = OptionalString(parameters, "errorMessage", 0, 4096);
        var errorCode = (int?)OptionalInt64(parameters, "errorCode", int.MinValue, int.MaxValue);
        var rowsProcessed = OptionalInt64(parameters, "rowsProcessed", 0, long.MaxValue);
        var mutations = ParseHybridVariableMutations(parameters);

        var result = new HybridRemoteTaskResult(
            Succeeded: ok && !cancelled,
            Cancelled: cancelled,
            HostOrigin: hostOrigin,
            DurationMs: durationMs,
            ErrorMessage: errorMessage,
            ErrorCode: errorCode,
            RowsProcessed: rowsProcessed,
            VariableMutations: mutations);

        var (completed, found) = _executions.CompleteHybridLeaf(runId, proxyCallId, result);
        return Task.FromResult<object>(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["runId"] = runId,
            ["proxyCallId"] = proxyCallId,
            ["completed"] = completed,
            ["found"] = found,
        });
    }

    private static void CollectSensitiveRunnerOverrideSecrets(
        IReadOnlyDictionary<string, object?>? overrides,
        List<string> secrets)
    {
        if (overrides is null) return;
        foreach (var (key, val) in overrides)
        {
            if (val is string s && s.Length >= 3
                && (HybridTaskProxyExecutor.IsSensitiveVariableName(key) || HybridTaskProxyExecutor.HasSensitiveInlineValue(s)))
            {
                secrets.Add(s);
            }
        }
    }

    private static Dictionary<string, object?>? ParseRunnerOverrides(JsonElement parameters, string key, bool allowParameterPrefixes)
    {
        if (!parameters.TryGetProperty(key, out var raw) || raw.ValueKind == JsonValueKind.Null) return null;
        if (raw.ValueKind != JsonValueKind.Object)
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Parameter '{key}' must be an object.");

        var dict = new Dictionary<string, object?>(StringComparer.OrdinalIgnoreCase);
        foreach (var prop in raw.EnumerateObject())
        {
            if (dict.Count >= HybridTaskProxyExecutor.MaxSnapshotVariables)
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Parameter '{key}' exceeds maximum entry count.");
            var rawName = prop.Name.Trim();
            if (rawName.Length == 0 || rawName.Length > HybridTaskProxyExecutor.MaxOverrideNameChars)
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Invalid override name in '{key}'.");

            // C2: Parse with SsisVariableScope.ParseVariableName BEFORE checking namespace so @[System::...] cannot bypass!
            var (ns, localName) = SsisVariableScope.ParseVariableName(rawName);
            if (string.IsNullOrWhiteSpace(localName))
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Invalid override name '{rawName}' in '{key}'.");
            if (string.Equals(ns, "System", StringComparison.OrdinalIgnoreCase))
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Overriding System:: variable '{rawName}' is not permitted.");
            if (!allowParameterPrefixes
                && (string.Equals(ns, "$Project", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(ns, "$Package", StringComparison.OrdinalIgnoreCase)))
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Parameter '{rawName}' must be supplied in 'parameterOverrides'.");

            if (prop.Value.ValueKind != JsonValueKind.Object)
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Override '{rawName}' must be an object.");
            EnsureOnlyKeys(prop.Value, "dataType", "value");
            _ = RequireString(prop.Value, "dataType", 1, 64);
            object? val = null;
            if (prop.Value.TryGetProperty("value", out var vEl) && vEl.ValueKind != JsonValueKind.Null)
            {
                val = ExtractScalarJsonValue(vEl, rawName);
            }
            var normalizedKey = string.IsNullOrEmpty(ns) ? localName : $"{ns}::{localName}";
            dict[normalizedKey] = val;
        }
        return dict.Count > 0 ? dict : null;
    }

    private static Dictionary<string, HybridVariableValue>? ParseHybridVariableMutations(JsonElement parameters)
    {
        if (!parameters.TryGetProperty("variableMutations", out var raw) || raw.ValueKind == JsonValueKind.Null) return null;
        if (raw.ValueKind != JsonValueKind.Object)
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Parameter 'variableMutations' must be an object.");
        var dict = new Dictionary<string, HybridVariableValue>(StringComparer.OrdinalIgnoreCase);
        foreach (var prop in raw.EnumerateObject())
        {
            if (dict.Count >= HybridTaskProxyExecutor.MaxSnapshotVariables)
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Parameter 'variableMutations' exceeds maximum of {HybridTaskProxyExecutor.MaxSnapshotVariables} entries.");
            var rawName = prop.Name.Trim();
            if (rawName.Length == 0 || rawName.Length > HybridTaskProxyExecutor.MaxOverrideNameChars)
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Invalid variable name in 'variableMutations'.");
            if (prop.Value.ValueKind != JsonValueKind.Object)
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Variable mutation '{rawName}' must be an object.");
            EnsureOnlyKeys(prop.Value, "dataType", "value");
            var dt = RequireString(prop.Value, "dataType", 1, 64);
            object? val = null;
            if (prop.Value.TryGetProperty("value", out var vEl) && vEl.ValueKind != JsonValueKind.Null)
            {
                val = ExtractScalarJsonValue(vEl, rawName);
            }
            dict[rawName] = new HybridVariableValue(dt, val);
        }
        return dict.Count > 0 ? dict : null;
    }

    private static object? ExtractScalarJsonValue(JsonElement vEl, string name) => vEl.ValueKind switch
    {
        JsonValueKind.String => vEl.GetString() is { Length: <= HybridTaskProxyExecutor.MaxOverrideValueChars } s
            ? s
            : throw new RunnerRequestException(RunnerErrorCodes.TooLarge, $"Value for '{name}' exceeds maximum string length."),
        JsonValueKind.True => true,
        JsonValueKind.False => false,
        JsonValueKind.Number => vEl.TryGetInt64(out var i64) ? i64 : vEl.GetDouble(),
        JsonValueKind.Null => null,
        _ => throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Value for '{name}' must be a scalar."),
    };

    private static (string RemoteHostLabel, HashSet<string> RemoteTargetNodeIds)? ParseHybridMode(JsonElement parameters)
    {
        if (!parameters.TryGetProperty("hybridMode", out var raw) || raw.ValueKind == JsonValueKind.Null) return null;
        if (raw.ValueKind != JsonValueKind.Object)
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Parameter 'hybridMode' must be an object.");
        EnsureOnlyKeys(raw, "remoteHostLabel", "remoteTargetNodeIds");
        var label = RequireString(raw, "remoteHostLabel", 1, 128).Trim();
        var ids = ParseStringList(raw, "remoteTargetNodeIds", MaxSelectedExecutables, MaxIdChars);
        var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var id in ids)
        {
            var trimmed = id.Trim();
            if (trimmed.Length == 0) continue;
            set.Add(trimmed);
            set.Add(trimmed.Trim('{', '}'));
        }
        return (label, set);
    }

    private sealed class RunnerHybridTaskProxy(
        string remoteHostLabel,
        HashSet<string> remoteTargetNodeIds,
        string runId,
        RunnerExecutionSession session,
        RpcRequestContext context) : IHybridRemoteTaskProxy
    {
        public string RemoteHostLabel => remoteHostLabel;

        public bool ShouldProxyLeaf(DtsxExecutable executable, SsisExecutionRuntimeState state)
        {
            if (HybridTaskProxyExecutor.IsContainerExecutable(executable)) return false;
            return MatchesTarget(executable.DtsId)
                || MatchesTarget(executable.RefId)
                || MatchesTarget(executable.ObjectName);
        }

        private bool MatchesTarget(string? candidate)
        {
            if (string.IsNullOrWhiteSpace(candidate)) return false;
            var trimmed = candidate.Trim();
            return remoteTargetNodeIds.Contains(trimmed) || remoteTargetNodeIds.Contains(trimmed.Trim('{', '}'));
        }

        public const int MaxHybridLeafRequestPayloadBytes = 2 * 1024 * 1024;

        public async Task<HybridRemoteTaskResult> ExecuteLeafAsync(
            HybridRemoteTaskRequest request,
            CancellationToken cancellationToken)
        {
            // C1: Enforce strict total serialized byte ceiling (<= 2 MiB) before emitting so EssentialEventBody (4 MiB)
            // can never silently drop execution.hybridLeafRequest and deadlock the runner.
            var totalBytes = 512
                + Encoding.UTF8.GetByteCount(request.ExecutableId)
                + Encoding.UTF8.GetByteCount(request.ExecutableRefId)
                + Encoding.UTF8.GetByteCount(request.ExecutableName)
                + Encoding.UTF8.GetByteCount(request.CreationName);

            var varMap = new Dictionary<string, object?>(StringComparer.Ordinal);
            foreach (var (k, v) in request.VariableOverrides)
            {
                totalBytes += EstimateOverrideWireBytes(k, v);
                if (totalBytes > MaxHybridLeafRequestPayloadBytes)
                {
                    throw new SsisEngineException(
                        SsisEngineErrorCodes.InvalidPackage,
                        $"Hybrid leaf variable/parameter snapshot for '{request.ExecutableName}' exceeded the {MaxHybridLeafRequestPayloadBytes / (1024 * 1024)} MiB wire ceiling; run the full package on the remote Windows host instead.");
                }
                var entry = new Dictionary<string, object?>(StringComparer.Ordinal) { ["dataType"] = v.DataType };
                if (v.Value is not null) entry["value"] = v.Value;
                varMap[k] = entry;
            }
            var paramMap = new Dictionary<string, object?>(StringComparer.Ordinal);
            foreach (var (k, v) in request.ParameterOverrides)
            {
                totalBytes += EstimateOverrideWireBytes(k, v);
                if (totalBytes > MaxHybridLeafRequestPayloadBytes)
                {
                    throw new SsisEngineException(
                        SsisEngineErrorCodes.InvalidPackage,
                        $"Hybrid leaf variable/parameter snapshot for '{request.ExecutableName}' exceeded the {MaxHybridLeafRequestPayloadBytes / (1024 * 1024)} MiB wire ceiling; run the full package on the remote Windows host instead.");
                }
                var entry = new Dictionary<string, object?>(StringComparer.Ordinal) { ["dataType"] = v.DataType };
                if (v.Value is not null) entry["value"] = v.Value;
                paramMap[k] = entry;
            }

            var proxyCallId = Guid.NewGuid().ToString("N");
            var waitTask = session.AwaitHybridLeafAsync(proxyCallId, cancellationToken);

            var payload = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["type"] = "execution.hybridLeafRequest",
                ["runId"] = runId,
                ["proxyCallId"] = proxyCallId,
                ["executableId"] = request.ExecutableId,
                ["executableRefId"] = request.ExecutableRefId,
                ["executableName"] = request.ExecutableName,
                ["creationName"] = request.CreationName,
                ["iterationIndex"] = (long)request.IterationIndex,
                ["variableOverrides"] = varMap,
                ["parameterOverrides"] = paramMap,
            };
            if (!string.IsNullOrEmpty(request.ParentNodeId)) payload["parentNodeId"] = request.ParentNodeId;

            // Emit as non-droppable, wire-zeroed sensitive EVENT frame to Electron Main's HybridExecutionCoordinator.
            if (!context.SendEvent(payload, droppable: false, sensitive: true))
            {
                session.CancelHybridLeaf(proxyCallId);
                throw new SsisEngineException(
                    SsisEngineErrorCodes.InvalidPackage,
                    $"Failed to emit hybrid leaf dispatch event for '{request.ExecutableName}' (frame exceeded transport ceiling or host closed).");
            }
            return await waitTask.ConfigureAwait(false);
        }

        private static int EstimateOverrideWireBytes(string key, HybridVariableValue val)
        {
            var bytes = 48 + Encoding.UTF8.GetByteCount(key) + Encoding.UTF8.GetByteCount(val.DataType);
            if (val.Value is string s) bytes += Encoding.UTF8.GetByteCount(s);
            else if (val.Value is not null) bytes += 16;
            return bytes;
        }
    }

    private Task<object> HandleExecValidateAsync(JsonElement parameters, RpcRequestContext context)
    {
        string? earlyStageId = null;
        if (parameters.TryGetProperty("stageId", out var rawEarlyStage) && rawEarlyStage.ValueKind == JsonValueKind.String)
        {
            earlyStageId = rawEarlyStage.GetString()?.Trim();
        }

        string kind;
        string? stageId;
        string? packageXmlBase64;
        string? packageEntryName;
        string? packagePassword;
        bool hasStage;

        try
        {
            EnsureOnlyKeys(
                parameters,
                "trusted",
                "kind",
                "stageId",
                "packageXmlBase64",
                "packageEntryName",
                "packagePassword",
                "targetBand",
                "timeoutSeconds");
            context.Token.ThrowIfCancellationRequested();

            if (!TryGetBool(parameters, "trusted", out var trusted) || !trusted)
            {
                throw new RunnerRequestException(
                    RunnerErrorCodes.UntrustedWorkspace,
                    "Local .NET SSIS validation is blocked in Restricted (Untrusted) Mode. Trust this workspace folder first.");
            }

            kind = OptionalString(parameters, "kind", 1, 16) ?? "package";
            if (kind is not ("package" or "project"))
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Parameter 'kind' must be 'package' or 'project'.");

            stageId = OptionalString(parameters, "stageId", 1, 64)?.Trim();
            packageXmlBase64 = OptionalString(parameters, "packageXmlBase64", 1, MaxInlineBase64Chars);
            packageEntryName = OptionalString(parameters, "packageEntryName", 1, MaxIdChars)?.Trim();
            packagePassword = OptionalString(parameters, "packagePassword", 0, MaxPasswordChars);
            var targetBand = OptionalString(parameters, "targetBand", 3, 16);
            if (targetBand is not null && targetBand is not ("15.0" or "16.0" or "17.0"))
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Parameter 'targetBand' must be 15.0, 16.0, or 17.0.");
            _ = OptionalInt64(parameters, "timeoutSeconds", 1, 300);

            if (kind == "project" && string.IsNullOrEmpty(packageEntryName))
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Project validation requires 'packageEntryName'.");

            hasStage = !string.IsNullOrEmpty(stageId);
            var hasInline = !string.IsNullOrEmpty(packageXmlBase64);
            if (hasStage == hasInline)
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Exactly one of 'stageId' or 'packageXmlBase64' must be provided.");
        }
        catch
        {
            if (!string.IsNullOrEmpty(earlyStageId)) _stageStore.Abort(earlyStageId);
            throw;
        }

        var sw = Stopwatch.StartNew();
        var secrets = string.IsNullOrEmpty(packagePassword) ? Array.Empty<string>() : [packagePassword!];
        byte[]? ownedBytes = null;

        try
        {
            ownedBytes = hasStage
                ? _stageStore.TakeCommittedBytes(stageId!, MaxStagePayloadBytes)
                : DecodeBoundedBase64(packageXmlBase64!, MaxInlineXmlBytes, "packageXmlBase64", requireNonEmpty: true);

            DtsxPackage pkg;
            IReadOnlyList<ConnectionManagerDocument>? projectConns = null;

            if (kind == "package")
            {
                var xml = Encoding.UTF8.GetString(ownedBytes);
                if (xml.Length > 0 && xml[0] == '\uFEFF') xml = xml[1..];
                RunnerSubsetMutator.ValidatePackageEncryptionFailClosed(xml, packagePassword);
                var decryptedXml = DecryptPackageXmlIfNeeded(xml, packagePassword);
                pkg = DtsxSerializer.Parse(decryptedXml, SsisXmlLimits.LargePackage);
            }
            else
            {
                RunnerSubsetMutator.ValidateIspacEncryptionFailClosed(ownedBytes, packageEntryName, packagePassword);
                using var ms = new MemoryStream(ownedBytes, writable: false);
                var decrypted = SsisEngineExecutor.DecryptOrReadIspac(ms, packagePassword);

                var conns = new List<ConnectionManagerDocument>();
                foreach (var (_, conmgrXml) in decrypted.ConnectionManagers)
                {
                    conns.Add(ConnectionManagerSerializer.Parse(conmgrXml, SsisXmlLimits.LargePackage));
                }
                projectConns = conns;

                string? matchedXml = null;
                foreach (var (entryName, pkgXml) in decrypted.Packages)
                {
                    if (string.Equals(entryName, packageEntryName, StringComparison.OrdinalIgnoreCase)
                        || string.Equals(Path.GetFileName(entryName), Path.GetFileName(packageEntryName!), StringComparison.OrdinalIgnoreCase))
                    {
                        matchedXml = pkgXml;
                        break;
                    }
                }
                if (matchedXml is null)
                {
                    throw new RunnerRequestException(
                        RunnerErrorCodes.NotFound,
                        $"Package entry '{packageEntryName}' was not found inside the .ispac archive.");
                }
                pkg = DtsxSerializer.Parse(matchedXml, SsisXmlLimits.LargePackage);
            }

            var report = SsisPortabilityAnalyzer.Analyze(pkg, new SsisPortabilityContext(ProjectConnectionManagers: projectConns));
            var verdict = SsisPortabilityAnalyzer.EvaluateForTarget(report, BuildLocalCrossPlatformCapabilities());
            var lint = SsisPackageLinter.Lint(pkg, new SsisLintContext(ProjectConnectionManagers: projectConns));

            var diagnostics = new List<object?>();
            var errorCount = 0;
            var warningCount = 0;
            var infoCount = 0;
            var truncated = false;

            void AddDiag(string code, string severity, string message, string? nodeId, string? objectName, string? surface, string? parentTaskId)
            {
                if (severity == "error") errorCount++;
                else if (severity == "warning") warningCount++;
                else infoCount++;

                if (diagnostics.Count >= MaxValidationDiagnostics)
                {
                    truncated = true;
                    return;
                }

                var entry = new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["code"] = Clip(code, 64),
                    ["severity"] = severity,
                    ["source"] = "validate",
                    ["message"] = Clip(RunnerSecretScrubber.Scrub(message, secrets), 4096),
                };
                if (!string.IsNullOrWhiteSpace(nodeId)) entry["nodeId"] = Clip(nodeId, 4096);
                if (!string.IsNullOrWhiteSpace(objectName)) entry["objectName"] = Clip(objectName, 260);
                if (DiagnosticSurface(surface) is { } place) entry["surface"] = place;
                if (!string.IsNullOrWhiteSpace(parentTaskId)) entry["parentTaskId"] = Clip(parentTaskId, 4096);
                diagnostics.Add(entry);
            }

            foreach (var b in verdict.Blockers)
            {
                AddDiag(b.RuleCode, "error", b.Message, b.NodeId, b.NodeName, b.Surface, b.DataFlowTaskId);
            }
            foreach (var w in verdict.Warnings)
            {
                AddDiag(w.RuleCode, "warning", w.Message, w.NodeId, w.NodeName, w.Surface, w.DataFlowTaskId);
            }
            foreach (var info in verdict.InfoNotes)
            {
                AddDiag(info.RuleCode, "info", info.Message, info.NodeId, info.NodeName, info.Surface, info.DataFlowTaskId);
            }
            foreach (var ld in lint.Diagnostics)
            {
                var sev = string.Equals(ld.Severity, "error", StringComparison.OrdinalIgnoreCase)
                    ? "error"
                    : string.Equals(ld.Severity, "warning", StringComparison.OrdinalIgnoreCase)
                        ? "warning"
                        : "info";
                AddDiag(ld.Code, sev, ld.Message, ld.NodeId, ld.ObjectName, ld.Surface, ld.ParentTaskId);
            }

            var ok = errorCount == 0;
            var summaryMessage = ok
                ? $"Local .NET validation succeeded for '{pkg.ObjectName}' ({warningCount} {(warningCount == 1 ? "warning" : "warnings")}, {infoCount} info)."
                : $"Local .NET validation failed for '{pkg.ObjectName}' with {errorCount} {(errorCount == 1 ? "error" : "errors")} and {warningCount} {(warningCount == 1 ? "warning" : "warnings")}.";

            return Task.FromResult<object>(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["ok"] = ok,
                ["status"] = ok ? "succeeded" : "failed",
                ["mode"] = kind,
                ["elapsedMs"] = sw.ElapsedMilliseconds,
                ["errorCount"] = (long)errorCount,
                ["warningCount"] = (long)warningCount,
                ["infoCount"] = (long)infoCount,
                ["truncated"] = truncated,
                ["diagnostics"] = diagnostics,
                ["message"] = summaryMessage,
            });
        }
        catch (RunnerRequestException)
        {
            throw;
        }
        catch (SsisCoreException ex)
        {
            var mappedCode = ex.Code switch
            {
                SsisCryptoErrorCodes.UnsupportedProtectionLevel => RunnerErrorCodes.UnsupportedProtectionLevel,
                SsisCryptoErrorCodes.InvalidPassword => RunnerErrorCodes.InvalidPassword,
                SsisCryptoErrorCodes.InvalidEncryptedPayload => RunnerErrorCodes.InvalidParams,
                _ => string.IsNullOrWhiteSpace(ex.Code) ? RunnerErrorCodes.InvalidParams : ex.Code,
            };
            throw new RunnerRequestException(mappedCode, RunnerSecretScrubber.Scrub(ex.Message, secrets), ex);
        }
        finally
        {
            RunnerSecureBuffer.Zero(ownedBytes);
            if (hasStage) _stageStore.Abort(stageId!);
        }
    }

    /// <summary>The Problems panel's name for where a finding is; the portability rules call a connection manager "connection".</summary>
    private static string? DiagnosticSurface(string? surface) => surface switch
    {
        "connection" => "connections",
        "controlFlow" or "dataFlow" or "eventHandlers" or "connections" or "variables" or "package" => surface,
        _ => null,
    };

    private static async Task<object> HandleConnectionTestAsync(JsonElement parameters, RpcRequestContext context)
    {
        EnsureOnlyKeys(parameters, "creationName", "connectionString", "timeoutSeconds", "targetBand", "workspaceRoot");
        context.Token.ThrowIfCancellationRequested();

        var creationName = RequireString(parameters, "creationName", 1, RunnerConnectionTester.MaxCreationNameChars).Trim();
        var connectionString = RequireString(parameters, "connectionString", 0, RunnerConnectionTester.MaxConnectionStringChars);
        var timeoutSeconds = (int)(OptionalInt64(parameters, "timeoutSeconds", RunnerConnectionTester.MinTimeoutSeconds, RunnerConnectionTester.MaxTimeoutSeconds)
            ?? RunnerConnectionTester.DefaultTimeoutSeconds);
        var targetBand = OptionalString(parameters, "targetBand", 3, 16);
        if (targetBand is not null && targetBand is not ("15.0" or "16.0" or "17.0"))
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Parameter 'targetBand' must be 15.0, 16.0, or 17.0.");
        var workspaceRoot = OptionalString(parameters, "workspaceRoot", 1, RunnerConnectionTester.MaxPathChars);

        var outcome = await RunnerConnectionTester.TestAsync(
            creationName,
            connectionString,
            timeoutSeconds,
            workspaceRoot,
            context.Token).ConfigureAwait(false);

        var result = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["ok"] = outcome.Ok,
            ["status"] = outcome.Status,
            ["elapsedMs"] = outcome.ElapsedMs,
            ["message"] = outcome.Message,
        };
        if (!string.IsNullOrEmpty(outcome.Details)) result["details"] = outcome.Details;
        if (!string.IsNullOrEmpty(outcome.Code)) result["code"] = outcome.Code;
        return result;
    }

    public static string DecryptPackageXmlIfNeeded(string packageXml, string? packagePassword)
    {
        if (string.IsNullOrEmpty(packagePassword))
        {
            return packageXml;
        }
        var hasEncryptedData = packageXml.Contains("EncryptedData", StringComparison.Ordinal);
        var hasInlineSaltIv = packageXml.Contains("Salt=", StringComparison.OrdinalIgnoreCase)
            && packageXml.Contains("IV=", StringComparison.OrdinalIgnoreCase);
        if (!hasEncryptedData && !hasInlineSaltIv)
        {
            return packageXml;
        }
        return SsisPasswordCryptoProvider.LargePackageInstance.DecryptPackageXml(packageXml, packagePassword);
    }

    private static Dictionary<string, object?> BuildExecRunOutcome(
        bool ok,
        string status,
        long elapsedMs,
        int hostPid,
        int errorCount,
        int warningCount,
        long droppedEvents,
        IReadOnlyList<string> skippedIds,
        string message,
        string? code,
        ExecutionPerfOutcome perf)
    {
        var skipped = new List<object?>(skippedIds.Count);
        for (var i = 0; i < skippedIds.Count; i++) skipped.Add(skippedIds[i]);

        var wireSpans = new List<object?>(perf.Spans.Count);
        for (var i = 0; i < perf.Spans.Count; i++) wireSpans.Add(perf.Spans[i].ToWire());

        var wireNodeStats = new List<object?>(perf.NodeStats.Count);
        for (var i = 0; i < perf.NodeStats.Count; i++) wireNodeStats.Add(perf.NodeStats[i].ToWire());

        var dict = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["ok"] = ok,
            ["status"] = status,
            ["elapsedMs"] = Math.Max(0L, elapsedMs),
            ["ssisHostPid"] = (long)hostPid,
            ["errorCount"] = (long)errorCount,
            ["warningCount"] = (long)warningCount,
            ["droppedEvents"] = droppedEvents,
            ["skippedExecutableIds"] = skipped,
            ["message"] = Clip(message, 4096),
            ["spans"] = wireSpans,
            ["nodeStats"] = wireNodeStats,
            ["spansTruncated"] = perf.SpansTruncated,
            ["totalSpanCount"] = perf.TotalSpanCount,
        };
        if (!string.IsNullOrEmpty(code)) dict["code"] = code;
        return dict;
    }

    private static IReadOnlyList<DataViewerTapSpec> ParseDataViewers(JsonElement parameters)
    {
        if (!parameters.TryGetProperty("dataViewers", out var raw) || raw.ValueKind == JsonValueKind.Null)
            return [];
        if (raw.ValueKind != JsonValueKind.Array)
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Parameter 'dataViewers' must be an array.");

        var count = raw.GetArrayLength();
        if (count > NativeDataViewerSession.MaxViewersPerRun)
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"At most {NativeDataViewerSession.MaxViewersPerRun} Data Viewers may be attached per run.");

        var specs = new List<DataViewerTapSpec>(count);
        var seenIds = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in raw.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object)
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, "Each entry in 'dataViewers' must be an object.");

            EnsureOnlyKeys(item, "viewerId", "taskId", "pathId", "pathName", "startId", "endId", "startPaused");
            var viewerId = RequireString(item, "viewerId", 1, 64).Trim();
            if (!seenIds.Add(viewerId))
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Duplicate Data Viewer id '{viewerId}'.");
            var taskId = RequireString(item, "taskId", 1, MaxIdChars).Trim();
            var pathId = RequireString(item, "pathId", 1, MaxIdChars).Trim();
            var pathName = OptionalString(item, "pathName", 1, 260)?.Trim() ?? pathId;
            var startId = OptionalString(item, "startId", 1, MaxIdChars)?.Trim();
            var endId = OptionalString(item, "endId", 1, MaxIdChars)?.Trim();
            var startPaused = OptionalBool(item, "startPaused", defaultValue: false);
            specs.Add(new DataViewerTapSpec(viewerId, taskId, pathId, pathName, startId, endId, startPaused));
        }
        return specs;
    }

    private static IReadOnlyList<string> ParseStringList(JsonElement parameters, string key, int maxItems, int maxChars)
    {
        if (!parameters.TryGetProperty(key, out var raw) || raw.ValueKind == JsonValueKind.Null)
            return [];
        if (raw.ValueKind != JsonValueKind.Array)
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Parameter '{key}' must be an array.");
        if (raw.GetArrayLength() > maxItems)
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Parameter '{key}' exceeds maximum length {maxItems}.");
        var list = new List<string>(raw.GetArrayLength());
        foreach (var item in raw.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.String)
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Parameter '{key}' entries must be strings.");
            var val = item.GetString() ?? string.Empty;
            if (val.Length == 0 || val.Length > maxChars)
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Parameter '{key}' entry length is out of range.");
            list.Add(val);
        }
        return list;
    }

    private static void EnsureOnlyKeys(JsonElement obj, params string[] allowed)
    {
        foreach (var prop in obj.EnumerateObject())
        {
            var found = false;
            for (var i = 0; i < allowed.Length; i++)
            {
                if (string.Equals(prop.Name, allowed[i], StringComparison.Ordinal))
                {
                    found = true;
                    break;
                }
            }
            if (!found)
                throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Unexpected parameter '{prop.Name}'.");
        }
    }

    private static string RequireString(JsonElement obj, string key, int minLen, int maxLen)
    {
        if (!obj.TryGetProperty(key, out var val) || val.ValueKind != JsonValueKind.String)
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Parameter '{key}' must be a string.");
        var str = val.GetString() ?? string.Empty;
        if (str.Length < minLen || str.Length > maxLen)
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Parameter '{key}' length must be between {minLen} and {maxLen}.");
        return str;
    }

    private static string? OptionalString(JsonElement obj, string key, int minLen, int maxLen)
    {
        if (!obj.TryGetProperty(key, out var val) || val.ValueKind == JsonValueKind.Null) return null;
        if (val.ValueKind != JsonValueKind.String)
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Parameter '{key}' must be a string.");
        var str = val.GetString() ?? string.Empty;
        if (str.Length < minLen || str.Length > maxLen)
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Parameter '{key}' length must be between {minLen} and {maxLen}.");
        return str;
    }

    private static long RequireInt64(JsonElement obj, string key, long min, long max)
    {
        if (!obj.TryGetProperty(key, out var val) || val.ValueKind != JsonValueKind.Number || !val.TryGetInt64(out var num))
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Parameter '{key}' must be an integer.");
        if (num < min || num > max)
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Parameter '{key}' is out of range.");
        return num;
    }

    private static long? OptionalInt64(JsonElement obj, string key, long min, long max)
    {
        if (!obj.TryGetProperty(key, out var val) || val.ValueKind == JsonValueKind.Null) return null;
        if (val.ValueKind != JsonValueKind.Number || !val.TryGetInt64(out var num))
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Parameter '{key}' must be an integer.");
        if (num < min || num > max)
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Parameter '{key}' is out of range.");
        return num;
    }

    private static bool TryGetBool(JsonElement obj, string key, out bool value)
    {
        if (obj.TryGetProperty(key, out var raw) && raw.ValueKind is JsonValueKind.True or JsonValueKind.False)
        {
            value = raw.GetBoolean();
            return true;
        }
        value = false;
        return false;
    }

    private static bool OptionalBool(JsonElement obj, string key, bool defaultValue)
    {
        if (!obj.TryGetProperty(key, out var raw) || raw.ValueKind == JsonValueKind.Null) return defaultValue;
        if (raw.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Parameter '{key}' must be a boolean.");
        return raw.GetBoolean();
    }

    private static byte[] DecodeBoundedBase64(string base64, int maxBytes, string key, bool requireNonEmpty)
    {
        var maxChars = ((maxBytes + 2) / 3) * 4 + 4;
        if (base64.Length > maxChars)
            throw new RunnerRequestException(RunnerErrorCodes.TooLarge, $"Parameter '{key}' exceeds the {maxBytes} byte limit.");
        byte[] bytes;
        try { bytes = Convert.FromBase64String(base64); }
        catch (FormatException) { throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Parameter '{key}' is not valid base64."); }

        if (requireNonEmpty && bytes.Length == 0)
        {
            RunnerSecureBuffer.Zero(bytes);
            throw new RunnerRequestException(RunnerErrorCodes.InvalidParams, $"Parameter '{key}' must not be empty.");
        }
        if (bytes.Length > maxBytes)
        {
            RunnerSecureBuffer.Zero(bytes);
            throw new RunnerRequestException(RunnerErrorCodes.TooLarge, $"Parameter '{key}' exceeds the {maxBytes} byte limit.");
        }
        return bytes;
    }

    private static string Clip(string text, int maxChars) =>
        string.IsNullOrEmpty(text) ? string.Empty : (text.Length <= maxChars ? text : text[..maxChars]);
}
