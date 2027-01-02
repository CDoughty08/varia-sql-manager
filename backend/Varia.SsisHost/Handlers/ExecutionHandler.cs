using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Varia.SsisHost.Execution;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;

namespace Varia.SsisHost.Handlers;

/// <summary>
/// Runs an SSIS package, single container, or Ctrl+Click partial subset strictly in memory via runtime-loaded
/// ManagedDTS reflection and a dynamically emitted Reflection.Emit IDTSEvents proxy (zero compile-time
/// Microsoft.SqlServer.* references; zero plaintext temp files).
/// Supports Pause-at-Start gating (surfacing both Varia.SsisHost PID and optional Tier B .NET Script Proxy PID),
/// bounded event batching, and responsive CANCEL / stop.
/// </summary>
internal sealed class ExecutionRunHandler : ISsisHostHandler
{
    public const string MethodName = "ssisHost.exec.run";
    public const int MaxInlineXmlBytes = 2 * 1024 * 1024;
    public const int MaxStagePayloadBytes = 64 * 1024 * 1024;
    public const int MaxIdChars = 4096;
    public const int MaxPasswordChars = 1024;
    public const int MaxSelectedExecutables = 512;
    public const int MaxVariableOverrides = 256;
    public const int MaxParameterOverrides = 256;
    public const int MaxOverrideNameChars = 128;
    public const int MaxOverrideDataTypeChars = 64;
    public const int MaxOverrideValueChars = 65_536;
    public const int MaxReturnedVariableMutations = 256;

    private static readonly Regex SensitiveVariableNameRegex = new(
        @"(?i)(password|passwd|(?<![a-z])pwd(?![a-z])|secret|token|connection\s*string|connstr|credential|bearer|(?:api|access|private|secret|master|account|shared[_-]?access|encryption|signing|auth|client|subscription)[_-]?key)",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    private static readonly Regex SensitiveInlineValueRegex = new(
        @"(?i)(?:(?:^|;)\s*(?:Password|Pwd|ApiKey|Api\s*Key|AccountKey|SharedAccessKey|SharedAccessSignature|PrivateKey|Private\s*Key|ClientSecret|Client\s*Secret|Access\s*Token)\s*=|\bBearer\s+\S{8,}|[a-z][a-z0-9+.-]*://[^\s/@:]+:[^\s/@]+@)",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    private sealed class VariableOverrideSpec
    {
        public VariableOverrideSpec(string dataType, object? value)
        {
            DataType = dataType;
            Value = value;
        }

        public string DataType { get; }
        public object? Value { get; }
    }

    private static readonly int MaxInlineBase64Chars = ((MaxInlineXmlBytes + 2) / 3) * 4 + 4;

    private readonly StageStore stageStore;
    private readonly RuntimeAssemblyLoader runtimeLoader;
    private readonly DynamicAdapterEmitter adapterEmitter;
    private readonly ExecutionRegistry registry;
    private readonly Func<int?>? scriptProxyPidProbe;
    private readonly RemoteHostPolicyOptions? remotePolicy;

    public ExecutionRunHandler(
        StageStore stageStore,
        RuntimeAssemblyLoader runtimeLoader,
        DynamicAdapterEmitter adapterEmitter,
        ExecutionRegistry registry,
        Func<int?>? scriptProxyPidProbe = null,
        RemoteHostPolicyOptions? remotePolicy = null)
    {
        this.stageStore = stageStore ?? throw new ArgumentNullException(nameof(stageStore));
        this.runtimeLoader = runtimeLoader ?? throw new ArgumentNullException(nameof(runtimeLoader));
        this.adapterEmitter = adapterEmitter ?? throw new ArgumentNullException(nameof(adapterEmitter));
        this.registry = registry ?? throw new ArgumentNullException(nameof(registry));
        this.scriptProxyPidProbe = scriptProxyPidProbe;
        this.remotePolicy = remotePolicy;
    }

    public string Method => MethodName;
    public bool IsSensitiveRequest => true;
    public bool IsSensitiveResponse => false;

    public async Task<object> HandleAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context)
    {
        // P1-55: Peek stageId up front so ANY early validation/trust/BUSY error aborts and zeroes the stage.
        var earlyStageId = parameters.TryGetValue("stageId", out var earlyStageObj) && earlyStageObj is string earlyStageStr
            ? earlyStageStr.Trim()
            : null;
        var stageAborted = false;
        try
        {
            return await HandleCoreAsync(parameters, context, () => stageAborted = true).ConfigureAwait(false);
        }
        finally
        {
            if (!stageAborted && !string.IsNullOrEmpty(earlyStageId))
                stageStore.Abort(earlyStageId!);
        }
    }

    private async Task<object> HandleCoreAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context, Action markStageAborted)
    {
        ParamValidation.EnsureOnlyKeys(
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
            "variableOverrides",
            "parameterOverrides",
            "allowUserKey");
        context.Token.ThrowIfCancellationRequested();

        // Defense-in-depth Workspace Trust check inside Varia.SsisHost.
        if (!parameters.TryGetValue("trusted", out var trustedObj) || trustedObj is not bool trusted || !trusted)
        {
            throw new RequestException(
                "SSIS_UNTRUSTED_WORKSPACE",
                "Local SSIS execution is blocked in Restricted (Untrusted) Mode. Trust this workspace folder first.");
        }

        var runId = ParamValidation.OptionalString(parameters, "runId", 1, 64)?.Trim() ?? Guid.NewGuid().ToString("D");
        var kind = ParamValidation.OptionalString(parameters, "kind", 1, 16) ?? "package";
        if (kind != "package" && kind != "project")
            throw new RequestException("INVALID_PARAMS", "Parameter 'kind' must be 'package' or 'project'.");

        var scope = ParamValidation.OptionalString(parameters, "scope", 1, 16) ?? "package";
        if (scope != "package" && scope != "container" && scope != "subset")
            throw new RequestException("INVALID_PARAMS", "Parameter 'scope' must be 'package', 'container', or 'subset'.");

        var stageId = ParamValidation.OptionalString(parameters, "stageId", 1, 64)?.Trim();
        var packageXmlBase64 = ParamValidation.OptionalString(parameters, "packageXmlBase64", 1, MaxInlineBase64Chars);
        var packageEntryName = ParamValidation.OptionalString(parameters, "packageEntryName", 1, MaxIdChars)?.Trim();
        var packagePassword = ParamValidation.OptionalString(parameters, "packagePassword", 0, MaxPasswordChars);
        var targetBand = ParamValidation.OptionalString(parameters, "targetBand", 3, 16) ?? WindowsManagedDtsLocator.ResolveDefaultBand();
        if (targetBand != "15.0" && targetBand != "16.0" && targetBand != "17.0")
            throw new RequestException("INVALID_PARAMS", "Parameter 'targetBand' must be 15.0, 16.0, or 17.0.");
        var requestedAllowUserKey = MetadataRefreshHandler.ParseOptionalAllowUserKey(parameters);

        var targetExecutableId = ParamValidation.OptionalString(parameters, "targetExecutableId", 1, MaxIdChars)?.Trim();
        var selectedExecutableIds = ParseStringList(parameters, "selectedExecutableIds", MaxSelectedExecutables, MaxIdChars);
        var dataViewers = ParseDataViewers(parameters);
        var variableOverrides = ParseOverrides(parameters, "variableOverrides", MaxVariableOverrides, allowParameterPrefixes: false);
        var parameterOverrides = ParseOverrides(parameters, "parameterOverrides", MaxParameterOverrides, allowParameterPrefixes: true);
        var pauseAtStart = parameters.TryGetValue("pauseAtStart", out var pauseObj) && pauseObj is bool p && p;

        if (parameters.TryGetValue("pauseAtStart", out var rawPause) && rawPause is not null && rawPause is not bool)
            throw new RequestException("INVALID_PARAMS", "Parameter 'pauseAtStart' must be a boolean.");

        if (scope == "container" && string.IsNullOrEmpty(targetExecutableId))
            throw new RequestException("INVALID_PARAMS", "Single-container execution requires 'targetExecutableId'.");
        if (scope == "subset" && selectedExecutableIds.Count == 0)
            throw new RequestException("INVALID_PARAMS", "Partial subset execution requires at least one entry in 'selectedExecutableIds'.");
        if (kind == "project" && string.IsNullOrEmpty(packageEntryName))
            throw new RequestException("INVALID_PARAMS", "Project stream execution requires 'packageEntryName'.");

        var hasStage = !string.IsNullOrEmpty(stageId);
        var hasInline = !string.IsNullOrEmpty(packageXmlBase64);
        if (hasStage == hasInline)
            throw new RequestException("INVALID_PARAMS", "Exactly one of 'stageId' or 'packageXmlBase64' must be provided.");

        var sw = Stopwatch.StartNew();
        var hostPid = Process.GetCurrentProcess().Id;
        var session = registry.Register(runId, context.Token);
        using var cancelUnblockReg = session.Token.Register(() => DataViewerSessionRegistry.UnblockRun(runId));
        byte[]? ownedBytes = null;
        byte[]? patchedBytes = null;
        string? effectiveXml = null;
        IReadOnlyList<string> skippedIds = Array.Empty<string>();
        IReadOnlyList<InjectedTapRecord> injectedTaps = Array.Empty<InjectedTapRecord>();
        var secretList = new List<string>();
        if (!string.IsNullOrEmpty(packagePassword)) secretList.Add(packagePassword!);
        CollectSensitiveOverrideSecrets(variableOverrides, secretList);
        CollectSensitiveOverrideSecrets(parameterOverrides, secretList);
        var secrets = secretList.Count == 0 ? Array.Empty<string>() : secretList.ToArray();

        using var batcher = new ExecutionEventBatcher(
            runId,
            (payload, droppable) => context.SendEvent(payload, droppable),
            secretsToScrub: secrets);

        try
        {
            // 1. Read payload strictly in memory (zero plaintext temp files).
            int ownedLength;
            if (hasStage)
            {
                using var stream = stageStore.OpenCommittedReadOnly(stageId!);
                if (stream.Length > MaxStagePayloadBytes)
                    throw new RequestException("TOO_LARGE", $"Staged SSIS payload exceeds the {MaxStagePayloadBytes / (1024 * 1024)} MiB in-memory limit.");
                ownedBytes = new byte[(int)stream.Length];
                var read = 0;
                while (read < ownedBytes.Length)
                {
                    var n = stream.Read(ownedBytes, read, ownedBytes.Length - read);
                    if (n == 0) break;
                    read += n;
                }
                ownedLength = read;
            }
            else
            {
                ownedBytes = ParamValidation.DecodeBoundedBase64(packageXmlBase64!, MaxInlineXmlBytes, "packageXmlBase64");
                ownedLength = ownedBytes.Length;
            }

            var effectivePolicy = remotePolicy ?? RemoteHostPolicyOptions.FromEnvironment();
            var allowLocalUserKey = MetadataRefreshHandler.ResolveAllowLocalUserKey(requestedAllowUserKey, effectivePolicy);

            var deferEncryptedSubsetMutation = false;
            if (kind == "package")
            {
                var packageXml = Encoding.UTF8.GetString(ownedBytes, 0, ownedLength);
                if (packageXml.Length > 0 && packageXml[0] == '\uFEFF')
                    packageXml = packageXml.Substring(1);

                // Fail closed on UserKey (when not explicitly forwarded to local Windows DPAPI) or locked password-protected packages.
                MetadataRefreshHandler.ValidatePackageEncryptionFailClosed(
                    packageXml,
                    packagePassword,
                    allowLocalUserKey: allowLocalUserKey,
                    operationLabel: "executing package");

                // Enforce remote-host AllowedRoots and ExecuteProcessTask policy before loading ManagedDTS.
                RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(packageXml, effectivePolicy, allowEncryptedForPostLoadValidation: true);

                if (scope == "subset")
                {
                    if (IsEncryptAllPackageXml(packageXml))
                    {
                        // P1-55: EncryptAllWithPassword wraps the entire package in <EncryptedData>;
                        // defer subset mutation until after ManagedDTS loads and decrypts in memory.
                        deferEncryptedSubsetMutation = true;
                        effectiveXml = packageXml;
                    }
                    else
                    {
                        var mutated = SubsetPackageMutator.MutateForSubset(packageXml, selectedExecutableIds);
                        effectiveXml = mutated.EffectiveXml;
                        skippedIds = mutated.SkippedExecutableIds;
                    }
                }
                else
                {
                    effectiveXml = packageXml;
                }
            }
            else
            {
                // Defense-in-depth: reuse fail-closed DPAPI UserKey (1/4) validation on .ispac entries.
                ValidateHandler.ValidateProjectArchiveEncryptionFailClosed(
                    ownedBytes,
                    ownedLength,
                    packageEntryName!,
                    packagePassword,
                    allowLocalUserKey: allowLocalUserKey,
                    operationLabel: "executing package");

                if (effectivePolicy.RemoteHostPolicyActive)
                {
                    RemoteHostPolicyGuard.ValidateProjectArchiveForPolicy(ownedBytes, ownedLength, effectivePolicy, allowEncryptedForPostLoadValidation: true);
                }
            }

            // 2. Load ManagedDTS runtime assembly for targetBand (zero compile-time Microsoft.SqlServer.* refs).
            Assembly managedDts;
            try
            {
                managedDts = runtimeLoader.LoadBand(targetBand);
            }
            catch (FileNotFoundException)
            {
                return BuildOutcome(
                    ok: false,
                    status: "unsupported",
                    elapsedMs: sw.ElapsedMilliseconds,
                    hostPid: hostPid,
                    scriptProxyPid: null,
                    errorCount: 0,
                    warningCount: 0,
                    droppedEvents: 0,
                    skippedIds: skippedIds,
                    message: $"SQL Server Integration Services runtime (ManagedDTS {targetBand}) is not installed on this machine.",
                    code: "SSIS_RUNTIME_MISSING");
            }
            catch (BadImageFormatException ex)
            {
                return BuildOutcome(
                    ok: false,
                    status: "unsupported",
                    elapsedMs: sw.ElapsedMilliseconds,
                    hostPid: hostPid,
                    scriptProxyPid: null,
                    errorCount: 0,
                    warningCount: 0,
                    droppedEvents: 0,
                    skippedIds: skippedIds,
                    message: "ManagedDTS assembly architecture mismatch: " + ex.Message,
                    code: "SSIS_RUNTIME_MISSING");
            }

            // 2a. P1-55: Decrypt EncryptAllWithPassword standalone packages in memory BEFORE SubsetPackageMutator
            //     so subset execution can inspect and mutate the decrypted executable tree.
            if (deferEncryptedSubsetMutation && kind == "package")
            {
                if (string.IsNullOrEmpty(packagePassword))
                    throw new RequestException("PACKAGE_LOCKED", "Package password is required to run a partial subset of an EncryptAllWithPassword package.");

                var decryptedXml = TryDecryptEncryptAllInMemory(managedDts, effectiveXml!, packagePassword!);
                if (string.IsNullOrWhiteSpace(decryptedXml))
                    throw new RequestException("PACKAGE_DECRYPT_FAILED", "Could not decrypt EncryptAllWithPassword package in memory for subset execution.");

                RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(decryptedXml!, effectivePolicy);
                var mutated = SubsetPackageMutator.MutateForSubset(decryptedXml!, selectedExecutableIds);
                effectiveXml = mutated.EffectiveXml;
                skippedIds = mutated.SkippedExecutableIds;
            }

            var paths = DataViewerTapInjector.ReadPipelinePaths(effectiveXml, ownedBytes, ownedLength, packageEntryName);
            IReadOnlyList<DataViewerSession> viewerSessions = Array.Empty<DataViewerSession>();

            // 2b. If live Data Viewers are attached, emit dynamic PipelineComponent tap, register sessions,
            //     and splice tap XML strictly in memory BEFORE LoadFromXml / Project.OpenProject.
            var effectiveBytes = ownedBytes;
            var effectiveLength = ownedLength;
            if (dataViewers.Count > 0)
            {
                var tapBinding = DataViewerTapRuntime.EnsureTapComponentType(managedDts, targetBand);
                viewerSessions = DataViewerSessionRegistry.RegisterRun(
                    runId,
                    dataViewers,
                    session.Token,
                    (payload, droppable, sensitive) => context.SendEvent(payload, droppable, sensitive));

                Func<string, string?>? decryptEncryptAll = !string.IsNullOrEmpty(packagePassword)
                    ? rawXml => TryDecryptEncryptAllInMemory(managedDts, rawXml, packagePassword!)
                    : null;

                if (kind == "package")
                {
                    var tapResult = DataViewerTapInjector.InjectIntoPackageXml(
                        effectiveXml!,
                        dataViewers,
                        tapBinding.UserComponentTypeName,
                        decryptEncryptAll);
                    effectiveXml = tapResult.PatchedXml;
                    injectedTaps = tapResult.Taps;
                }
                else
                {
                    var (patched, tapResult) = DataViewerTapInjector.InjectIntoProjectArchive(
                        ownedBytes,
                        ownedLength,
                        packageEntryName!,
                        dataViewers,
                        tapBinding.UserComponentTypeName,
                        decryptEncryptAll);
                    patchedBytes = patched;
                    effectiveBytes = patched;
                    effectiveLength = patched.Length;
                    injectedTaps = tapResult.Taps;
                }
            }

            // 3. Emit execution.started event (and skipped node statuses for subset runs).
            var startedSkipped = new List<object?>(skippedIds.Count);
            foreach (var skipped in skippedIds)
            {
                startedSkipped.Add(skipped);
                batcher.EnqueueNodeStatus(skipped, skipped, null, "skipped");
            }
            context.SendEvent(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["type"] = "execution.started",
                ["runId"] = runId,
                ["scope"] = scope,
                ["targetBand"] = targetBand,
                ["ssisHostPid"] = (long)hostPid,
                ["skippedExecutableIds"] = startedSkipped
            }, droppable: false);
            batcher.Flush(essential: true);

            // 4. Pause at Start gate (if requested): wait cleanly on ManualResetEventSlim / TaskCompletionSource
            //    before running the first task, surfacing both Varia.SsisHost PID and optional Tier B Script Proxy PID.
            if (pauseAtStart)
            {
                session.EnterPause();
                var probedProxyPid = scriptProxyPidProbe?.Invoke();
                if (probedProxyPid.HasValue && probedProxyPid.Value > 0)
                    session.TrySetScriptProxyPid(probedProxyPid.Value);

                EmitPausedEvent(context, runId, hostPid, session.ScriptProxyPid, targetBand, scope);
                batcher.EnqueueLog(
                    "info",
                    "Varia.SsisHost",
                    session.ScriptProxyPid.HasValue
                        ? $"Paused at start — Varia.SsisHost PID {hostPid}, .NET Script Proxy PID {session.ScriptProxyPid.Value}. Attach debugger and click Resume."
                        : $"Paused at start — Varia.SsisHost PID {hostPid}. Attach debugger and click Resume.");
                batcher.Flush(essential: true);

                var resumed = await session.WaitForResumeAsync().ConfigureAwait(false);
                if (!resumed || session.IsCancelled)
                {
                    batcher.EnqueueLog("warning", "Varia.SsisHost", "Execution canceled while paused at start.");
                    batcher.FlushFinal();
                    return BuildOutcome(
                        ok: false,
                        status: "cancelled",
                        elapsedMs: sw.ElapsedMilliseconds,
                        hostPid: hostPid,
                        scriptProxyPid: session.ScriptProxyPid,
                        errorCount: 0,
                        warningCount: 0,
                        droppedEvents: batcher.DroppedCount,
                        skippedIds: skippedIds,
                        message: "Local SSIS execution was canceled while paused at start.");
                }

                context.SendEvent(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["type"] = "execution.resumed",
                    ["runId"] = runId,
                    ["ssisHostPid"] = (long)hostPid
                }, droppable: false);
                batcher.EnqueueLog("info", "Varia.SsisHost", "Resumed execution.");
                batcher.Flush(essential: true);
            }

            // 5. Execute strictly in memory on a worker thread with dynamically emitted IDTSEvents proxy.
            var runStartTicks = Stopwatch.GetTimestamp();
            var bridge = new DtsEventsBridge(
                batcher,
                isCancelled: () => session.IsCancelled,
                onScriptProxyPid: pid =>
                {
                    if (session.TrySetScriptProxyPid(pid))
                    {
                        if (session.IsPaused)
                        {
                            EmitPausedEvent(context, runId, hostPid, pid, targetBand, scope);
                        }
                        else
                        {
                            // Execution is already running (not paused); surface the child PID without flipping state to paused.
                            context.SendEvent(new Dictionary<string, object?>(StringComparer.Ordinal)
                            {
                                ["type"] = "execution.scriptProxy",
                                ["runId"] = runId,
                                ["ssisHostPid"] = (long)hostPid,
                                ["scriptProxyPid"] = (long)pid
                            }, droppable: false);
                            batcher.EnqueueLog("info", "Varia.SsisHost", $".NET Script Proxy child active (PID {pid}).");
                        }
                    }
                },
                runStartTicks: runStartTicks,
                paths: paths);

            if (injectedTaps.Count > 0)
            {
                bridge.RegisterTapPathAliases(injectedTaps);
                foreach (var tap in injectedTaps)
                {
                    foreach (var viewer in viewerSessions)
                        if (viewer.ViewerId == tap.ViewerId)
                            viewer.CompletedPathRows = total => bridge.ReportCompletedTap(tap, total);
                }
            }

            var errorCapture = new ErrorCapturingEventsBridge(bridge);
            var eventsInterface = managedDts.GetType("Microsoft.SqlServer.Dts.Runtime.IDTSEvents", throwOnError: false, ignoreCase: false)
                ?? managedDts.GetType("MockDts.IDTSEvents", throwOnError: false, ignoreCase: false);
            var eventsProxy = eventsInterface is not null && eventsInterface.IsInterface
                ? adapterEmitter.CreateProxy(eventsInterface, errorCapture)
                : null;

            var execResult = await Task.Run(() => ExecuteInMemory(
                managedDts,
                kind,
                scope,
                effectiveXml,
                effectiveBytes,
                effectiveLength,
                packageEntryName,
                packagePassword,
                targetExecutableId,
                selectedExecutableIds,
                variableOverrides,
                parameterOverrides,
                eventsProxy,
                errorCapture,
                secrets,
                session,
                batcher,
                effectivePolicy,
                ref skippedIds)).ConfigureAwait(false);

            batcher.FlushFinal();
            DataViewerSessionRegistry.ReportReleases(runId);

            var finalStatus = session.IsCancelled
                ? "cancelled"
                : execResult.Status;

            return BuildOutcome(
                ok: finalStatus == "succeeded",
                status: finalStatus,
                elapsedMs: sw.ElapsedMilliseconds,
                hostPid: hostPid,
                scriptProxyPid: session.ScriptProxyPid,
                errorCount: bridge.ErrorCount,
                warningCount: bridge.WarningCount,
                droppedEvents: batcher.DroppedCount,
                skippedIds: skippedIds,
                message: ConnectionTestHandler.ScrubDiagnostics(execResult.Message, secrets),
                code: execResult.Code,
                perf: bridge.GetPerformanceOutcome(),
                variableMutations: execResult.VariableMutations);
        }
        finally
        {
            DataViewerSessionRegistry.UnregisterRun(runId);
            if (patchedBytes is not null) SecureBuffer.Zero(patchedBytes);
            if (ownedBytes is not null) SecureBuffer.Zero(ownedBytes);
            if (hasStage)
            {
                stageStore.Abort(stageId!);
                markStageAborted();
            }
            registry.Unregister(runId);
        }
    }

    private static bool IsEncryptAllPackageXml(string xml)
    {
        if (string.IsNullOrWhiteSpace(xml)) return false;
        var trimmed = xml.TrimStart();
        if (trimmed.StartsWith("<?xml", StringComparison.Ordinal))
        {
            var declEnd = trimmed.IndexOf("?>", StringComparison.Ordinal);
            if (declEnd >= 0) trimmed = trimmed.Substring(declEnd + 2).TrimStart();
        }
        return trimmed.StartsWith("<EncryptedData", StringComparison.OrdinalIgnoreCase);
    }

    private sealed class ErrorCapturingEventsBridge : IDynamicMethodBridge
    {
        private const int MaxCapturedErrors = 16;
        private readonly IDynamicMethodBridge inner;
        private readonly object gate = new();
        private readonly List<string> errors = new();

        public ErrorCapturingEventsBridge(IDynamicMethodBridge inner)
        {
            this.inner = inner;
        }

        public IReadOnlyList<string> Snapshot()
        {
            lock (gate)
            {
                return errors.Count == 0 ? Array.Empty<string>() : errors.ToArray();
            }
        }

        public object? Invoke(string methodName, object?[] args)
        {
            if (string.Equals(methodName, "OnError", StringComparison.Ordinal))
            {
                var description = args.Length >= 4
                    ? args[3]?.ToString()
                    : args.Length == 3
                        ? args[2]?.ToString()
                        : args.Length >= 2
                            ? args[1]?.ToString()
                            : null;
                if (!string.IsNullOrWhiteSpace(description))
                {
                    lock (gate)
                    {
                        if (errors.Count < MaxCapturedErrors)
                            errors.Add(description!);
                    }
                }
            }
            return inner.Invoke(methodName, args);
        }
    }

    private (string Status, string Message, string? Code, Dictionary<string, object?>? VariableMutations) ExecuteInMemory(
        Assembly managedDts,
        string kind,
        string scope,
        string? effectiveXml,
        byte[] rawBytes,
        int rawLength,
        string? packageEntryName,
        string? packagePassword,
        string? targetExecutableId,
        IReadOnlyList<string> selectedExecutableIds,
        IReadOnlyDictionary<string, VariableOverrideSpec> variableOverrides,
        IReadOnlyDictionary<string, VariableOverrideSpec> parameterOverrides,
        object? eventsProxy,
        ErrorCapturingEventsBridge errorCapture,
        IReadOnlyList<string> secrets,
        ExecutionSession session,
        ExecutionEventBatcher batcher,
        RemoteHostPolicyOptions effectivePolicy,
        ref IReadOnlyList<string> skippedIds)
    {
        object? loadedProject = null;
        object? loadedPackage = null;

        try
        {
            if (kind == "project")
            {
                ManagedDtsPackageLoader.WarmExtensionRegistries(managedDts);
                loadedProject = OpenProjectInMemory(managedDts, rawBytes, rawLength, packagePassword, eventsProxy);
                if (loadedProject is null)
                    return ("failed", "Project.OpenProject(MemoryStream) returned null.", "SSIS_RUNTIME_ERROR", null);
                loadedPackage = ResolvePackageFromProject(loadedProject, packageEntryName!, eventsProxy);
                if (loadedPackage is null)
                    return ("failed", $"Package '{packageEntryName}' was not found inside the staged project stream.", "NOT_FOUND", null);
                if (scope == "subset")
                {
                    var (_, runtimeSkipped) = SubsetPackageMutator.ApplyToRuntimePackage(loadedPackage, selectedExecutableIds);
                    skippedIds = runtimeSkipped;
                    foreach (var s in runtimeSkipped)
                        batcher.EnqueueNodeStatus(s, s, null, "skipped");
                }
            }
            else
            {
                var appType = runtimeLoader.ResolveRequiredType(managedDts, "Microsoft.SqlServer.Dts.Runtime.Application");
                var app = Activator.CreateInstance(appType);
                if (app is null)
                    return ("failed", "Could not instantiate ManagedDTS Application.", "SSIS_RUNTIME_ERROR", null);
                loadedPackage = ManagedDtsPackageLoader.TryLoadFromXml(managedDts, app, effectiveXml!, packagePassword, eventsProxy);
                if (loadedPackage is null)
                    return ("failed", "ManagedDTS could not load package XML in memory.", "SSIS_RUNTIME_ERROR", null);
            }

            // H3 + C-15: Post-load / post-decrypt runtime package & sibling project inspection (catches encrypted packages and sibling .dtsx!).
            if (loadedProject is not null)
                RemoteHostPolicyGuard.ValidateLoadedManagedDtsProject(loadedProject, loadedPackage, effectivePolicy, eventsProxy);
            else
                RemoteHostPolicyGuard.ValidateLoadedManagedDtsPackage(loadedPackage, effectivePolicy);

            if (session.IsCancelled)
                return ("cancelled", "Local SSIS execution was canceled before start.", null, null);

            object targetExecutable = loadedPackage;
            IReadOnlyList<object> scopeChain = new[] { loadedPackage };
            if (scope == "container")
            {
                var foundChain = FindExecutableChainRecursive(loadedPackage, targetExecutableId!);
                if (foundChain is null || foundChain.Count == 0)
                    return ("failed", $"Executable '{targetExecutableId}' was not found in the loaded package.", "NOT_FOUND", null);
                scopeChain = foundChain;
                targetExecutable = foundChain[foundChain.Count - 1];
            }

            if (parameterOverrides.Count > 0)
                ApplyParameterOverrides(loadedProject, loadedPackage, parameterOverrides);
            if (variableOverrides.Count > 0)
                ApplyVariableOverrides(scopeChain, variableOverrides);

            var preRunSnapshot = SnapshotNonSensitiveScalarVariables(scopeChain);

            var dtsResult = InvokeExecute(targetExecutable, loadedPackage, eventsProxy);
            if (session.IsCancelled)
                return ("cancelled", "Local SSIS execution was canceled.", null, null);

            var variableMutations = CaptureChangedNonSensitiveVariableMutations(scopeChain, preRunSnapshot);
            var outcome = InterpretDtsExecResult(dtsResult);
            if (eventsProxy is not null && outcome != "cancelled")
            {
                // ManagedDTS emits no event for a disabled task or an untaken branch.
                // Best-effort display information must never change the runtime outcome.
                try { batcher.ReportSkippedExecutables(targetExecutable); }
                catch (Exception) { }
            }
            return outcome switch
            {
                "succeeded" => ("succeeded", "Local SSIS execution succeeded.", null, variableMutations),
                "cancelled" => ("cancelled", "Local SSIS execution was canceled.", null, null),
                _ => ("failed", "Local SSIS execution failed. Review errors in Build & Execution Output.", "EXECUTION_FAILED", variableMutations)
            };
        }
        catch (TargetInvocationException tie)
        {
            var inner = tie.InnerException ?? tie;
            if (inner is OperationCanceledException || session.IsCancelled)
                return ("cancelled", "Local SSIS execution was canceled.", null, null);
            return ("failed", DtsLoadErrorFormatter.FormatLoadFailureSummary(inner, errorCapture.Snapshot(), secrets), "EXECUTION_FAILED", null);
        }
        catch (RequestException)
        {
            throw;
        }
        catch (OperationCanceledException)
        {
            return ("cancelled", "Local SSIS execution was canceled.", null, null);
        }
        catch (Exception ex)
        {
            return ("failed", DtsLoadErrorFormatter.FormatLoadFailureSummary(ex, errorCapture.Snapshot(), secrets), "EXECUTION_FAILED", null);
        }
        finally
        {
            if (loadedPackage is IDisposable pkgDisp) { try { pkgDisp.Dispose(); } catch { } }
            if (loadedProject is IDisposable projDisp) { try { projDisp.Dispose(); } catch { } }
        }
    }

    private static object? OpenProjectInMemory(Assembly managedDts, byte[] rawBytes, int rawLength, string? password, object? eventsProxy = null)
    {
        var projType = managedDts.GetType("Microsoft.SqlServer.Dts.Runtime.Project", throwOnError: false, ignoreCase: false);
        if (projType is null)
            throw new RequestException("SSIS_RUNTIME_ERROR", "Microsoft.SqlServer.Dts.Runtime.Project type was not found.");

        // ManagedDTS Project.OpenProject(Stream) defaults to AccessMode.ReadWrite, which throws IOException on a
        // non-writable MemoryStream. Prefer the AccessMode overload with AccessMode.Read (0) whenever available,
        // and fall back cleanly to shorter overloads (including test mocks).
        MethodInfo? accessModeOverload = null;
        MethodInfo? fallbackOverload = null;
        foreach (var method in projType.GetMethods(BindingFlags.Public | BindingFlags.Static))
        {
            if (method.Name != "OpenProject") continue;
            var ps = method.GetParameters();
            if (ps.Length == 0 || !typeof(Stream).IsAssignableFrom(ps[0].ParameterType)) continue;

            if (ps.Length >= 2 && ps[1].ParameterType.IsEnum)
            {
                if (accessModeOverload is null || ps.Length > accessModeOverload.GetParameters().Length)
                    accessModeOverload = method;
            }
            else if (fallbackOverload is null || ps.Length < fallbackOverload.GetParameters().Length)
            {
                fallbackOverload = method;
            }
        }

        var best = accessModeOverload ?? fallbackOverload;
        if (best is null)
            throw new RequestException("SSIS_RUNTIME_ERROR", "Project.OpenProject(Stream, ...) was not found on runtime assembly.");

        var stream = new MemoryStream(rawBytes, 0, rawLength, writable: false);
        try
        {
            var parameters = best.GetParameters();
            var args = new object?[parameters.Length];
            args[0] = stream;
            for (var i = 1; i < parameters.Length; i++)
            {
                var pt = parameters[i].ParameterType;
                if (pt.IsEnum)
                {
                    // Project.AccessMode.Read is 0 (ReadWrite is 1). Resolve case-insensitively by name first, defaulting to 0.
                    string? readEnumName = null;
                    foreach (var enumName in Enum.GetNames(pt))
                    {
                        if (string.Equals(enumName, "Read", StringComparison.OrdinalIgnoreCase))
                        {
                            readEnumName = enumName;
                            break;
                        }
                    }
                    args[i] = readEnumName is not null
                        ? Enum.Parse(pt, readEnumName, ignoreCase: false)
                        : Enum.ToObject(pt, 0);
                }
                else if (pt == typeof(string))
                {
                    args[i] = password;
                }
                else if (eventsProxy is not null && pt.IsInstanceOfType(eventsProxy))
                {
                    args[i] = eventsProxy;
                }
                else
                {
                    args[i] = null;
                }
            }

            return best.Invoke(null, args);
        }
        catch
        {
            stream.Dispose();
            throw;
        }
    }

    private static object? ResolvePackageFromProject(object project, string packageEntryName, object? eventsProxy)
    {
        var items = project.GetType().GetProperty("PackageItems")?.GetValue(project) as IEnumerable;
        if (items is null) return null;
        foreach (var item in items)
        {
            if (item is null) continue;
            var itemType = item.GetType();
            var streamName = itemType.GetProperty("StreamName")?.GetValue(item)?.ToString();
            var name = itemType.GetProperty("Name")?.GetValue(item)?.ToString();
            if (string.Equals(streamName, packageEntryName, StringComparison.OrdinalIgnoreCase)
                || string.Equals(name, packageEntryName, StringComparison.OrdinalIgnoreCase))
            {
                if (eventsProxy is not null)
                {
                    foreach (var method in itemType.GetMethods(BindingFlags.Public | BindingFlags.Instance))
                    {
                        if (!string.Equals(method.Name, "LoadPackage", StringComparison.Ordinal)) continue;
                        var ps = method.GetParameters();
                        if (ps.Length == 1 && ps[0].ParameterType.IsInstanceOfType(eventsProxy))
                        {
                            var loaded = method.Invoke(item, new[] { eventsProxy });
                            if (loaded is not null) return loaded;
                        }
                    }
                }

                return itemType.GetProperty("Package")?.GetValue(item);
            }
        }
        return null;
    }

    private static object? InvokeExecute(object targetExecutable, object rootPackage, object? eventsProxy)
    {
        var type = targetExecutable.GetType();
        var connections = rootPackage.GetType().GetProperty("Connections")?.GetValue(rootPackage);
        var variables = rootPackage.GetType().GetProperty("Variables")?.GetValue(rootPackage);

        // Prefer standard ManagedDTS 5-parameter Executable.Execute(Connections, Variables, IDTSEvents, IDTSLogging, object transaction)
        foreach (var method in type.GetMethods(BindingFlags.Public | BindingFlags.Instance))
        {
            if (method.Name != "Execute") continue;
            var ps = method.GetParameters();
            if (ps.Length == 5)
            {
                return method.Invoke(targetExecutable, new[] { connections, variables, eventsProxy, null, null });
            }
        }
        // Fallback: Execute(IDTSEvents)
        foreach (var method in type.GetMethods(BindingFlags.Public | BindingFlags.Instance))
        {
            if (method.Name != "Execute") continue;
            var ps = method.GetParameters();
            if (ps.Length == 1 && (eventsProxy is null || ps[0].ParameterType.IsInstanceOfType(eventsProxy)))
            {
                return method.Invoke(targetExecutable, new[] { eventsProxy });
            }
        }
        // Fallback: Execute()
        var zeroArg = type.GetMethod("Execute", Type.EmptyTypes);
        if (zeroArg is not null)
            return zeroArg.Invoke(targetExecutable, null);

        throw new MissingMethodException(type.FullName, "Execute");
    }

    private static string InterpretDtsExecResult(object? result)
    {
        if (result is null) return "succeeded";
        var text = result.ToString() ?? string.Empty;
        if (string.Equals(text, "Success", StringComparison.OrdinalIgnoreCase)
            || string.Equals(text, "Completion", StringComparison.OrdinalIgnoreCase)
            || string.Equals(text, "0", StringComparison.Ordinal))
            return "succeeded";
        if (string.Equals(text, "Canceled", StringComparison.OrdinalIgnoreCase)
            || string.Equals(text, "Cancelled", StringComparison.OrdinalIgnoreCase)
            || string.Equals(text, "3", StringComparison.Ordinal))
            return "cancelled";
        return "failed";
    }

    private static IReadOnlyList<object>? FindExecutableChainRecursive(object container, string targetId)
    {
        var chains = new List<List<object>>();
        CollectExecutableChains(container, new List<object> { container }, chains, 0);

        foreach (var chain in chains)
        {
            var item = chain[chain.Count - 1];
            if (MatchesId(item.GetType().GetProperty("ID")?.GetValue(item)?.ToString(), targetId))
                return chain;
        }
        foreach (var chain in chains)
        {
            var item = chain[chain.Count - 1];
            var t = item.GetType();
            var refId = t.GetProperty("RefId")?.GetValue(item)?.ToString()
                ?? t.GetProperty("PackagePath")?.GetValue(item)?.ToString();
            if (MatchesId(refId, targetId))
                return chain;
        }
        foreach (var chain in chains)
        {
            var item = chain[chain.Count - 1];
            if (MatchesId(item.GetType().GetProperty("Name")?.GetValue(item)?.ToString(), targetId))
                return chain;
        }
        return null;
    }

    private static void CollectExecutableChains(object container, List<object> currentPath, List<List<object>> results, int depth)
    {
        if (depth > 32) return;
        var execs = container.GetType().GetProperty("Executables")?.GetValue(container) as IEnumerable;
        if (execs is null) return;
        foreach (var child in execs)
        {
            if (child is null) continue;
            var nextPath = new List<object>(currentPath.Count + 1);
            nextPath.AddRange(currentPath);
            nextPath.Add(child);
            results.Add(nextPath);
            CollectExecutableChains(child, nextPath, results, depth + 1);
        }
    }

    private static object? FindExecutableRecursive(object container, string targetId)
    {
        var chain = FindExecutableChainRecursive(container, targetId);
        return chain is not null && chain.Count > 0 ? chain[chain.Count - 1] : null;
    }

    private static bool MatchesId(string? candidate, string target)
    {
        if (string.IsNullOrWhiteSpace(candidate)) return false;
        var a = candidate!.Trim();
        var b = target.Trim();
        if (string.Equals(a, b, StringComparison.OrdinalIgnoreCase)) return true;
        var ac = a.Trim('{', '}');
        var bc = b.Trim('{', '}');
        return ac.Length >= 32 && string.Equals(ac, bc, StringComparison.OrdinalIgnoreCase);
    }

    private static IReadOnlyList<string> ParseStringList(
        IReadOnlyDictionary<string, object?> parameters,
        string key,
        int maxItems,
        int maxItemChars)
    {
        if (!parameters.TryGetValue(key, out var raw) || raw is null)
            return Array.Empty<string>();
        if (raw is not IList list)
            throw new RequestException("INVALID_PARAMS", $"Parameter '{key}' must be an array of strings.");
        if (list.Count > maxItems)
            throw new RequestException("INVALID_PARAMS", $"Parameter '{key}' exceeds the maximum of {maxItems} items.");

        var result = new List<string>(list.Count);
        for (var i = 0; i < list.Count; i++)
        {
            if (list[i] is not string item || item.Length == 0 || item.Length > maxItemChars)
                throw new RequestException("INVALID_PARAMS", $"Every item in '{key}' must be a non-empty string.");
            result.Add(item);
        }
        return result;
    }

    private static IReadOnlyList<DataViewerTapSpec> ParseDataViewers(IReadOnlyDictionary<string, object?> parameters)
    {
        if (!parameters.TryGetValue("dataViewers", out var raw) || raw is null)
            return Array.Empty<DataViewerTapSpec>();
        if (raw is not IList list)
            throw new RequestException("INVALID_PARAMS", "Parameter 'dataViewers' must be an array.");
        if (list.Count > DataViewerSession.MaxViewersPerRun)
            throw new RequestException("INVALID_PARAMS", $"At most {DataViewerSession.MaxViewersPerRun} Data Viewers may be attached per run.");

        var specs = new List<DataViewerTapSpec>(list.Count);
        var seenViewerIds = new HashSet<string>(StringComparer.Ordinal);
        for (var i = 0; i < list.Count; i++)
        {
            if (list[i] is not IReadOnlyDictionary<string, object?> map)
                throw new RequestException("INVALID_PARAMS", "Each entry in 'dataViewers' must be an object.");

            ParamValidation.EnsureOnlyKeys(map, "viewerId", "taskId", "pathId", "pathName", "startId", "endId", "startPaused");
            var viewerId = ParamValidation.RequireString(map, "viewerId", 1, 64).Trim();
            if (!seenViewerIds.Add(viewerId))
                throw new RequestException("INVALID_PARAMS", $"Duplicate Data Viewer id '{viewerId}'.");
            var taskId = ParamValidation.RequireString(map, "taskId", 1, MaxIdChars).Trim();
            var pathId = ParamValidation.RequireString(map, "pathId", 1, MaxIdChars).Trim();
            var pathName = ParamValidation.OptionalString(map, "pathName", 1, 260)?.Trim() ?? pathId;
            var startId = ParamValidation.OptionalString(map, "startId", 1, MaxIdChars)?.Trim();
            var endId = ParamValidation.OptionalString(map, "endId", 1, MaxIdChars)?.Trim();
            var startPaused = false;
            if (map.TryGetValue("startPaused", out var pausedObj) && pausedObj is not null)
            {
                if (pausedObj is not bool pb)
                    throw new RequestException("INVALID_PARAMS", "Parameter 'dataViewers[].startPaused' must be a boolean.");
                startPaused = pb;
            }
            specs.Add(new DataViewerTapSpec(viewerId, taskId, pathId, pathName, startId, endId, startPaused));
        }

        return specs;
    }

    private string? TryDecryptEncryptAllInMemory(Assembly managedDts, string encryptedXml, string packagePassword)
    {
        object? pkg = null;
        try
        {
            var appType = runtimeLoader.ResolveRequiredType(managedDts, "Microsoft.SqlServer.Dts.Runtime.Application");
            var app = Activator.CreateInstance(appType);
            if (app is null) return null;
            using var appDisposable = app as IDisposable;

            pkg = ManagedDtsPackageLoader.TryLoadFromXml(managedDts, app, encryptedXml, packagePassword, eventsProxy: null);
            if (pkg is null) return null;

            var pkgType = pkg.GetType();
            var protProp = pkgType.GetProperty("ProtectionLevel", BindingFlags.Public | BindingFlags.Instance);
            if (protProp is not null && protProp.CanWrite && protProp.PropertyType.IsEnum)
            {
                // Switch in-memory copy from EncryptAllWithPassword (3) to EncryptSensitiveWithPassword (2)
                // so <pipeline> XML is readable for tap splicing while sensitive properties stay encrypted.
                var encSens = Enum.Parse(protProp.PropertyType, "EncryptSensitiveWithPassword", ignoreCase: true);
                protProp.SetValue(pkg, encSens);
            }

            foreach (var m in pkgType.GetMethods(BindingFlags.Public | BindingFlags.Instance))
            {
                if (!string.Equals(m.Name, "SaveToXML", StringComparison.OrdinalIgnoreCase)) continue;
                var ps = m.GetParameters();
                if (ps.Length == 2 && ps[0].ParameterType == typeof(string).MakeByRefType())
                {
                    var args = new object?[] { null, null };
                    m.Invoke(pkg, args);
                    return args[0] as string;
                }
            }
            return null;
        }
        catch
        {
            return null;
        }
        finally
        {
            if (pkg is IDisposable disp) { try { disp.Dispose(); } catch { } }
        }
    }

    private static void EmitPausedEvent(
        RequestContext context,
        string runId,
        int hostPid,
        int? scriptProxyPid,
        string targetBand,
        string scope)
    {
        var ev = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["type"] = "execution.paused",
            ["runId"] = runId,
            ["ssisHostPid"] = (long)hostPid,
            ["targetBand"] = targetBand,
            ["scope"] = scope,
            ["message"] = scriptProxyPid.HasValue
                ? $"Paused at start — attach debugger to Varia.SsisHost (PID {hostPid}) or .NET Script Proxy (PID {scriptProxyPid.Value})."
                : $"Paused at start — attach debugger to Varia.SsisHost (PID {hostPid})."
        };
        if (scriptProxyPid.HasValue) ev["scriptProxyPid"] = (long)scriptProxyPid.Value;
        context.SendEvent(ev, droppable: false);
    }

    private static Dictionary<string, object?> BuildOutcome(
        bool ok,
        string status,
        long elapsedMs,
        int hostPid,
        int? scriptProxyPid,
        int errorCount,
        int warningCount,
        long droppedEvents,
        IReadOnlyList<string> skippedIds,
        string message,
        string? code = null,
        ExecutionPerfOutcome? perf = null,
        Dictionary<string, object?>? variableMutations = null)
    {
        var skipped = new List<object?>(skippedIds.Count);
        for (var i = 0; i < skippedIds.Count; i++) skipped.Add(skippedIds[i]);

        var effectivePerf = perf ?? ExecutionPerfOutcome.Empty;
        var wireSpans = new List<object?>(effectivePerf.Spans.Count);
        for (var i = 0; i < effectivePerf.Spans.Count; i++)
            wireSpans.Add(effectivePerf.Spans[i].ToWire());

        var wireNodeStats = new List<object?>(effectivePerf.NodeStats.Count);
        for (var i = 0; i < effectivePerf.NodeStats.Count; i++)
            wireNodeStats.Add(effectivePerf.NodeStats[i].ToWire());

        var dict = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["ok"] = ok,
            ["status"] = status,
            ["elapsedMs"] = elapsedMs,
            ["ssisHostPid"] = (long)hostPid,
            ["errorCount"] = (long)errorCount,
            ["warningCount"] = (long)warningCount,
            ["droppedEvents"] = droppedEvents,
            ["skippedExecutableIds"] = skipped,
            ["message"] = message,
            ["spans"] = wireSpans,
            ["nodeStats"] = wireNodeStats,
            ["spansTruncated"] = effectivePerf.SpansTruncated,
            ["totalSpanCount"] = effectivePerf.TotalSpanCount
        };
        if (scriptProxyPid.HasValue) dict["scriptProxyPid"] = (long)scriptProxyPid.Value;
        if (!string.IsNullOrEmpty(code)) dict["code"] = code;
        if (variableMutations is not null && variableMutations.Count > 0)
            dict["variableMutations"] = variableMutations;
        return dict;
    }

    internal static bool IsSensitiveVariableName(string? name) =>
        !string.IsNullOrWhiteSpace(name) && SensitiveVariableNameRegex.IsMatch(name!);

    private static IReadOnlyDictionary<string, VariableOverrideSpec> ParseOverrides(
        IReadOnlyDictionary<string, object?> parameters,
        string key,
        int maxCount,
        bool allowParameterPrefixes)
    {
        if (!parameters.TryGetValue(key, out var raw) || raw is null)
            return new Dictionary<string, VariableOverrideSpec>(StringComparer.OrdinalIgnoreCase);
        if (raw is not IReadOnlyDictionary<string, object?> map)
            throw new RequestException("INVALID_PARAMS", $"Parameter '{key}' must be an object.");
        if (map.Count > maxCount)
            throw new RequestException("INVALID_PARAMS", $"Parameter '{key}' exceeds the maximum of {maxCount} entries.");

        var result = new Dictionary<string, VariableOverrideSpec>(map.Count, StringComparer.OrdinalIgnoreCase);
        foreach (var kv in map)
        {
            var rawName = kv.Key?.Trim() ?? string.Empty;
            if (rawName.Length == 0 || rawName.Length > MaxOverrideNameChars)
                throw new RequestException("INVALID_PARAMS", $"Override name in '{key}' must be between 1 and {MaxOverrideNameChars} characters.");

            var (ns, localName) = SplitQualifiedName(rawName);
            if (localName.Length == 0)
                throw new RequestException("INVALID_PARAMS", $"Override name '{rawName}' in '{key}' is invalid.");
            if (string.Equals(ns, "System", StringComparison.OrdinalIgnoreCase))
                throw new RequestException("INVALID_PARAMS", $"Overriding System:: variable '{rawName}' is not permitted.");
            if (!allowParameterPrefixes
                && (string.Equals(ns, "$Project", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(ns, "$Package", StringComparison.OrdinalIgnoreCase)))
            {
                throw new RequestException("INVALID_PARAMS", $"Parameter '{rawName}' must be supplied in 'parameterOverrides', not 'variableOverrides'.");
            }

            if (kv.Value is not IReadOnlyDictionary<string, object?> entryMap)
                throw new RequestException("INVALID_PARAMS", $"Override '{rawName}' in '{key}' must be an object with 'dataType' and optional 'value'.");

            ParamValidation.EnsureOnlyKeys(entryMap, "dataType", "value");
            var dataType = ParamValidation.RequireString(entryMap, "dataType", 1, MaxOverrideDataTypeChars).Trim();
            object? value = null;
            if (entryMap.TryGetValue("value", out var rawVal) && rawVal is not null)
            {
                if (rawVal is string strVal)
                {
                    if (strVal.Length > MaxOverrideValueChars)
                        throw new RequestException("TOO_LARGE", $"Override '{rawName}' exceeds the {MaxOverrideValueChars}-character string limit.");
                    value = strVal;
                }
                else if (rawVal is bool or long or int or double)
                {
                    if (rawVal is double d && (double.IsNaN(d) || double.IsInfinity(d)))
                        throw new RequestException("INVALID_PARAMS", $"Override '{rawName}' contains a non-finite floating-point value.");
                    value = rawVal;
                }
                else
                {
                    throw new RequestException("INVALID_PARAMS", $"Override '{rawName}' value must be a scalar (string, number, boolean, or null).");
                }
            }

            var normalizedKey = string.IsNullOrEmpty(ns) ? localName : $"{ns}::{localName}";
            result[normalizedKey] = new VariableOverrideSpec(dataType, value);
        }

        return result;
    }

    private static void CollectSensitiveOverrideSecrets(
        IReadOnlyDictionary<string, VariableOverrideSpec> overrides,
        List<string> secrets)
    {
        foreach (var kv in overrides)
        {
            if (kv.Value.Value is string s && s.Length >= 3
                && (IsSensitiveVariableName(kv.Key) || SensitiveInlineValueRegex.IsMatch(s)))
            {
                secrets.Add(s);
            }
        }
    }

    private static (string Namespace, string Name) SplitQualifiedName(string raw)
    {
        var trimmed = raw.Trim();
        if (trimmed.StartsWith("@[", StringComparison.Ordinal) && trimmed.EndsWith("]", StringComparison.Ordinal) && trimmed.Length > 3)
            trimmed = trimmed.Substring(2, trimmed.Length - 3).Trim();
        else if (trimmed.StartsWith("@", StringComparison.Ordinal) && trimmed.Length > 1)
            trimmed = trimmed.Substring(1).Trim();
        var sep = trimmed.IndexOf("::", StringComparison.Ordinal);
        if (sep >= 0)
            return (trimmed.Substring(0, sep).Trim(), trimmed.Substring(sep + 2).Trim());
        return (string.Empty, trimmed);
    }

    private static void ApplyParameterOverrides(
        object? loadedProject,
        object loadedPackage,
        IReadOnlyDictionary<string, VariableOverrideSpec> overrides)
    {
        foreach (var kv in overrides)
        {
            var (ns, name) = SplitQualifiedName(kv.Key);
            if (string.Equals(ns, "$Project", StringComparison.OrdinalIgnoreCase))
            {
                if (loadedProject is not null)
                    TrySetParameterInContainer(loadedProject, name, kv.Value);
            }
            else if (string.Equals(ns, "$Package", StringComparison.OrdinalIgnoreCase))
            {
                TrySetParameterInContainer(loadedPackage, name, kv.Value);
            }
            else
            {
                if (!TrySetParameterInContainer(loadedPackage, name, kv.Value) && loadedProject is not null)
                    TrySetParameterInContainer(loadedProject, name, kv.Value);
            }
        }
    }

    private static bool TrySetParameterInContainer(object container, string name, VariableOverrideSpec spec)
    {
        var paramsObj = container.GetType().GetProperty("Parameters", BindingFlags.Public | BindingFlags.Instance)?.GetValue(container);
        if (paramsObj is not IEnumerable enumerable) return false;
        foreach (var item in enumerable)
        {
            if (item is null) continue;
            var itemType = item.GetType();
            var paramName = itemType.GetProperty("Name", BindingFlags.Public | BindingFlags.Instance)?.GetValue(item)?.ToString();
            if (!string.Equals(paramName, name, StringComparison.OrdinalIgnoreCase)) continue;
            var valueProp = itemType.GetProperty("Value", BindingFlags.Public | BindingFlags.Instance);
            if (valueProp is null || !valueProp.CanWrite) return false;
            var targetTypeCode = ReadTypeCode(itemType, item);
            var existingVal = valueProp.GetValue(item);
            if (spec.Value is null && IsNonNullableValueTarget(targetTypeCode, existingVal?.GetType()))
                return true;
            var converted = ConvertOverrideValue(spec.DataType, spec.Value, targetTypeCode, existingVal?.GetType());
            valueProp.SetValue(item, converted);
            return true;
        }
        return false;
    }

    private static void ApplyVariableOverrides(
        IReadOnlyList<object> scopeChain,
        IReadOnlyDictionary<string, VariableOverrideSpec> overrides)
    {
        // Apply from innermost scope (target executable / parent container) outward to loadedPackage
        // so inner container-scoped variables shadow package-scoped variables of the same name.
        var appliedKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        for (var i = scopeChain.Count - 1; i >= 0; i--)
        {
            var container = scopeChain[i];
            if (container is null) continue;
            var varsObj = container.GetType().GetProperty("Variables", BindingFlags.Public | BindingFlags.Instance)?.GetValue(container);
            if (varsObj is not IEnumerable enumerable) continue;

            foreach (var variable in enumerable)
            {
                if (variable is null) continue;
                var vType = variable.GetType();
                var ns = vType.GetProperty("Namespace", BindingFlags.Public | BindingFlags.Instance)?.GetValue(variable)?.ToString() ?? string.Empty;
                var name = vType.GetProperty("Name", BindingFlags.Public | BindingFlags.Instance)?.GetValue(variable)?.ToString() ?? string.Empty;
                if (string.IsNullOrEmpty(name)) continue;

                // Never override System:: variables, read-only variables, or expression-evaluated variables.
                var isSystem = string.Equals(ns, "System", StringComparison.OrdinalIgnoreCase)
                    || ReadBoolProperty(vType, variable, "SystemVariable");
                if (isSystem) continue;
                if (ReadBoolProperty(vType, variable, "ReadOnly")) continue;
                if (ReadBoolProperty(vType, variable, "EvaluateAsExpression")) continue;

                var qualified = string.IsNullOrEmpty(ns) ? name : $"{ns}::{name}";
                if (appliedKeys.Contains(qualified)) continue;

                VariableOverrideSpec? spec = null;
                if (!overrides.TryGetValue(qualified, out spec)
                    && (string.IsNullOrEmpty(ns) || string.Equals(ns, "User", StringComparison.OrdinalIgnoreCase)))
                {
                    overrides.TryGetValue(name, out spec);
                }
                if (spec is null) continue;

                var valueProp = vType.GetProperty("Value", BindingFlags.Public | BindingFlags.Instance);
                if (valueProp is null || !valueProp.CanWrite) continue;

                var targetTypeCode = ReadTypeCode(vType, variable);
                var existingVal = valueProp.GetValue(variable);
                appliedKeys.Add(qualified);
                if (spec.Value is null && IsNonNullableValueTarget(targetTypeCode, existingVal?.GetType()))
                    continue;

                var converted = ConvertOverrideValue(spec.DataType, spec.Value, targetTypeCode, existingVal?.GetType());
                valueProp.SetValue(variable, converted);
            }
        }
    }

    private sealed class SerializedVariableState
    {
        public SerializedVariableState(string dataType, object? wireVal)
        {
            DataType = dataType;
            WireVal = wireVal;
        }

        public string DataType { get; }
        public object? WireVal { get; }
    }

    /// <summary>
    /// Snapshots all non-sensitive ReadWrite User::* scalar variables along the ancestor container chain
    /// (innermost scope shadows outer scopes) immediately before InvokeExecute so post-run return can
    /// emit ONLY changed variables without clobbering concurrent parallel branches.
    /// </summary>
    private static Dictionary<string, SerializedVariableState> SnapshotNonSensitiveScalarVariables(IReadOnlyList<object> scopeChain)
    {
        var snapshot = new Dictionary<string, SerializedVariableState>(StringComparer.OrdinalIgnoreCase);

        for (var i = scopeChain.Count - 1; i >= 0; i--)
        {
            var container = scopeChain[i];
            if (container is null) continue;
            var varsObj = container.GetType().GetProperty("Variables", BindingFlags.Public | BindingFlags.Instance)?.GetValue(container);
            if (varsObj is not IEnumerable enumerable) continue;

            foreach (var variable in enumerable)
            {
                if (variable is null) continue;

                var vType = variable.GetType();
                var ns = vType.GetProperty("Namespace", BindingFlags.Public | BindingFlags.Instance)?.GetValue(variable)?.ToString() ?? string.Empty;
                var name = vType.GetProperty("Name", BindingFlags.Public | BindingFlags.Instance)?.GetValue(variable)?.ToString() ?? string.Empty;
                if (string.IsNullOrEmpty(name)) continue;

                if (!string.Equals(ns, "User", StringComparison.OrdinalIgnoreCase)) continue;
                if (ReadBoolProperty(vType, variable, "SystemVariable")) continue;
                if (ReadBoolProperty(vType, variable, "ReadOnly")) continue;
                if (ReadBoolProperty(vType, variable, "EvaluateAsExpression")) continue;

                if (ReadBoolProperty(vType, variable, "Sensitive")) continue;
                if (IsSensitiveVariableName(name)) continue;

                var qualified = $"User::{name}";
                if (qualified.Length > MaxOverrideNameChars) continue;
                if (snapshot.ContainsKey(qualified)) continue; // Innermost scope wins

                var rawVal = vType.GetProperty("Value", BindingFlags.Public | BindingFlags.Instance)?.GetValue(variable);
                if (!TrySerializeScalarVariable(rawVal, ReadTypeCode(vType, variable), out var dataType, out var wireVal))
                    continue;

                snapshot[qualified] = new SerializedVariableState(dataType, wireVal);
            }
        }

        return snapshot;
    }

    /// <summary>
    /// Captures ONLY post-run non-sensitive ReadWrite User::* scalar variables whose serialized value or type
    /// actually changed relative to <paramref name="preRunSnapshot"/>.
    /// UNCONDITIONALLY excludes sensitive variables (v.Sensitive == true OR sensitive name patterns OR inline
    /// credential values) so ssisHost.exec.run keeps IsSensitiveResponse => false safely.
    /// </summary>
    private static Dictionary<string, object?>? CaptureChangedNonSensitiveVariableMutations(
        IReadOnlyList<object> scopeChain,
        IReadOnlyDictionary<string, SerializedVariableState> preRunSnapshot)
    {
        var postRun = SnapshotNonSensitiveScalarVariables(scopeChain);
        var mutations = new Dictionary<string, object?>(StringComparer.Ordinal);

        foreach (var kv in postRun)
        {
            if (mutations.Count >= MaxReturnedVariableMutations) break;
            if (preRunSnapshot.TryGetValue(kv.Key, out var before) && AreSerializedValuesEqual(before, kv.Value))
                continue;

            var entry = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["dataType"] = kv.Value.DataType
            };
            if (kv.Value.WireVal is not null) entry["value"] = kv.Value.WireVal;
            mutations[kv.Key] = entry;
        }

        return mutations.Count > 0 ? mutations : null;
    }

    private static bool AreSerializedValuesEqual(SerializedVariableState a, SerializedVariableState b)
    {
        if (!string.Equals(a.DataType, b.DataType, StringComparison.OrdinalIgnoreCase)) return false;
        if (a.WireVal is null && b.WireVal is null) return true;
        if (a.WireVal is null || b.WireVal is null) return false;
        if (a.WireVal is string sa && b.WireVal is string sb)
            return string.Equals(sa, sb, StringComparison.Ordinal);
        return Equals(a.WireVal, b.WireVal);
    }

    private static bool IsNonNullableValueTarget(TypeCode? targetTypeCode, Type? existingClrType)
    {
        if (existingClrType is not null && existingClrType.IsValueType && Nullable.GetUnderlyingType(existingClrType) is null)
            return true;
        if (targetTypeCode.HasValue && targetTypeCode.Value is not (TypeCode.Empty or TypeCode.Object or TypeCode.String or TypeCode.DBNull))
            return true;
        return false;
    }

    private static bool TrySerializeScalarVariable(object? rawVal, TypeCode? declaredTypeCode, out string dataType, out object? wireVal)
    {
        dataType = string.Empty;
        wireVal = null;

        if (declaredTypeCode == TypeCode.Object)
            return false;

        if (rawVal is null || rawVal == DBNull.Value)
        {
            if (!declaredTypeCode.HasValue || declaredTypeCode.Value == TypeCode.Empty || declaredTypeCode.Value == TypeCode.Object)
                return false;
            dataType = declaredTypeCode.Value.ToString();
            wireVal = null;
            return true;
        }

        switch (rawVal)
        {
            case bool b:
                dataType = "Boolean";
                wireVal = b;
                return true;
            case sbyte sb:
                dataType = "SByte";
                wireVal = (long)sb;
                return true;
            case byte by:
                dataType = "Byte";
                wireVal = (long)by;
                return true;
            case short s16:
                dataType = "Int16";
                wireVal = (long)s16;
                return true;
            case ushort u16:
                dataType = "UInt16";
                wireVal = (long)u16;
                return true;
            case int i32:
                dataType = "Int32";
                wireVal = (long)i32;
                return true;
            case uint u32:
                dataType = "UInt32";
                wireVal = (long)u32;
                return true;
            case long i64:
                dataType = "Int64";
                wireVal = i64;
                return true;
            case ulong u64 when u64 <= long.MaxValue:
                dataType = "UInt64";
                wireVal = (long)u64;
                return true;
            case float f when !float.IsNaN(f) && !float.IsInfinity(f):
                dataType = "Single";
                wireVal = (double)f;
                return true;
            case double d when !double.IsNaN(d) && !double.IsInfinity(d):
                dataType = "Double";
                wireVal = d;
                return true;
            case decimal dec:
                dataType = "Decimal";
                wireVal = dec.ToString(CultureInfo.InvariantCulture);
                return true;
            case DateTime dt:
                dataType = "DateTime";
                wireVal = dt.ToString("O", CultureInfo.InvariantCulture);
                return true;
            case Guid g:
                dataType = "Guid";
                wireVal = g.ToString("D");
                return true;
            case char ch:
                dataType = "Char";
                wireVal = ch.ToString();
                return true;
            case string str:
                if (str.Length > MaxOverrideValueChars) return false;
                if (SensitiveInlineValueRegex.IsMatch(str)) return false;
                dataType = "String";
                wireVal = str;
                return true;
            default:
                // Non-scalar (Object, DataTable, DataSet, COM wrapper): never serialize.
                return false;
        }
    }

    private static bool ReadBoolProperty(Type type, object instance, string propertyName)
    {
        var prop = type.GetProperty(propertyName, BindingFlags.Public | BindingFlags.Instance);
        if (prop is null || !prop.CanRead) return false;
        var val = prop.GetValue(instance);
        return val is bool b && b;
    }

    private static TypeCode? ReadTypeCode(Type type, object instance)
    {
        var prop = type.GetProperty("DataType", BindingFlags.Public | BindingFlags.Instance);
        if (prop is null || !prop.CanRead) return null;
        var val = prop.GetValue(instance);
        if (val is TypeCode tc) return tc;
        if (val is Enum e && Enum.TryParse<TypeCode>(e.ToString(), ignoreCase: true, out var parsed)) return parsed;
        if (val is int i && Enum.IsDefined(typeof(TypeCode), i)) return (TypeCode)i;
        return null;
    }

    private static object? ConvertOverrideValue(string dataType, object? rawVal, TypeCode? targetTypeCode, Type? existingClrType)
    {
        if (rawVal is null) return null;

        var normalized = dataType.Trim().ToUpperInvariant();
        if (targetTypeCode.HasValue && targetTypeCode.Value != TypeCode.Empty && targetTypeCode.Value != TypeCode.Object)
        {
            normalized = targetTypeCode.Value.ToString().ToUpperInvariant();
        }

        try
        {
            switch (normalized)
            {
                case "BOOLEAN":
                case "BOOL":
                case "DT_BOOL":
                    if (rawVal is bool b) return b;
                    if (rawVal is string bs)
                    {
                        var bt = bs.Trim();
                        if (bt == "1" || bt == "-1") return true;
                        if (bt == "0") return false;
                    }
                    return Convert.ToBoolean(rawVal, CultureInfo.InvariantCulture);
                case "SBYTE":
                case "DT_I1":
                    return Convert.ToSByte(rawVal, CultureInfo.InvariantCulture);
                case "BYTE":
                case "DT_UI1":
                    return Convert.ToByte(rawVal, CultureInfo.InvariantCulture);
                case "INT16":
                case "SHORT":
                case "DT_I2":
                    return Convert.ToInt16(rawVal, CultureInfo.InvariantCulture);
                case "UINT16":
                case "DT_UI2":
                    return Convert.ToUInt16(rawVal, CultureInfo.InvariantCulture);
                case "INT32":
                case "INT":
                case "DT_I4":
                    return Convert.ToInt32(rawVal, CultureInfo.InvariantCulture);
                case "UINT32":
                case "DT_UI4":
                    return Convert.ToUInt32(rawVal, CultureInfo.InvariantCulture);
                case "INT64":
                case "LONG":
                case "DT_I8":
                    return Convert.ToInt64(rawVal, CultureInfo.InvariantCulture);
                case "UINT64":
                case "DT_UI8":
                    return Convert.ToUInt64(rawVal, CultureInfo.InvariantCulture);
                case "SINGLE":
                case "FLOAT":
                case "DT_R4":
                    return Convert.ToSingle(rawVal, CultureInfo.InvariantCulture);
                case "DOUBLE":
                case "DT_R8":
                    return Convert.ToDouble(rawVal, CultureInfo.InvariantCulture);
                case "DECIMAL":
                case "DT_DECIMAL":
                case "DT_NUMERIC":
                case "DT_CY":
                    return Convert.ToDecimal(rawVal, CultureInfo.InvariantCulture);
                case "DATETIME":
                case "DT_DATE":
                case "DT_DBTIMESTAMP":
                    return rawVal is string ds
                        ? DateTime.Parse(ds, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind)
                        : Convert.ToDateTime(rawVal, CultureInfo.InvariantCulture);
                case "GUID":
                case "DT_GUID":
                    if (rawVal is Guid g) return g;
                    if (rawVal is string gs) return Guid.Parse(gs);
                    throw new FormatException("GUID override must be a string.");
                case "CHAR":
                    var chStr = Convert.ToString(rawVal, CultureInfo.InvariantCulture);
                    return string.IsNullOrEmpty(chStr) ? '\0' : chStr![0];
                case "STRING":
                case "DT_WSTR":
                case "DT_STR":
                case "DT_TEXT":
                case "DT_NTEXT":
                    return Convert.ToString(rawVal, CultureInfo.InvariantCulture) ?? string.Empty;
                default:
                    if (existingClrType is not null && existingClrType != typeof(object))
                        return Convert.ChangeType(rawVal, existingClrType, CultureInfo.InvariantCulture);
                    return rawVal;
            }
        }
        catch (Exception ex)
        {
            throw new RequestException("INVALID_PARAMS", $"Could not convert override value to '{dataType}': {ex.Message}");
        }
    }
}

/// <summary>Releases a Pause-at-Start gate for an active local SSIS execution.</summary>
internal sealed class ExecutionResumeHandler : ISsisHostHandler
{
    public const string MethodName = "ssisHost.exec.resume";

    private readonly ExecutionRegistry registry;

    public ExecutionResumeHandler(ExecutionRegistry registry)
    {
        this.registry = registry ?? throw new ArgumentNullException(nameof(registry));
    }

    public string Method => MethodName;
    public bool IsSensitiveRequest => false;
    public bool IsSensitiveResponse => false;

    public Task<object> HandleAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context)
    {
        ParamValidation.EnsureOnlyKeys(parameters, "runId");
        context.Token.ThrowIfCancellationRequested();
        var runId = ParamValidation.RequireString(parameters, "runId", 1, 64).Trim();
        var (resumed, found) = registry.Resume(runId);

        return Task.FromResult<object>(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["runId"] = runId,
            ["resumed"] = resumed,
            ["found"] = found
        });
    }
}

/// <summary>Cancels an active or paused local SSIS execution cleanly (triggers OnQueryCancel and unblocks pause gate).</summary>
internal sealed class ExecutionStopHandler : ISsisHostHandler
{
    public const string MethodName = "ssisHost.exec.stop";

    private readonly ExecutionRegistry registry;

    public ExecutionStopHandler(ExecutionRegistry registry)
    {
        this.registry = registry ?? throw new ArgumentNullException(nameof(registry));
    }

    public string Method => MethodName;
    public bool IsSensitiveRequest => false;
    public bool IsSensitiveResponse => false;

    public Task<object> HandleAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context)
    {
        ParamValidation.EnsureOnlyKeys(parameters, "runId");
        context.Token.ThrowIfCancellationRequested();
        var runId = ParamValidation.RequireString(parameters, "runId", 1, 64).Trim();
        DataViewerSessionRegistry.UnblockRun(runId);
        var (stopped, found) = registry.Stop(runId);

        return Task.FromResult<object>(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["runId"] = runId,
            ["stopped"] = stopped,
            ["found"] = found
        });
    }
}

/// <summary>Controls an attached live Data Viewer session (pause | resume | stepBuffer | detach) without deadlocking.</summary>
internal sealed class ExecutionViewerControlHandler : ISsisHostHandler
{
    public const string MethodName = "ssisHost.exec.viewerControl";

    public string Method => MethodName;
    public bool IsSensitiveRequest => false;
    public bool IsSensitiveResponse => false;

    public Task<object> HandleAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context)
    {
        ParamValidation.EnsureOnlyKeys(parameters, "runId", "viewerId", "action");
        context.Token.ThrowIfCancellationRequested();

        var runId = ParamValidation.RequireString(parameters, "runId", 1, 64).Trim();
        var viewerId = ParamValidation.RequireString(parameters, "viewerId", 1, 64).Trim();
        var action = ParamValidation.RequireString(parameters, "action", 1, 32).Trim();
        if (action != "pause" && action != "resume" && action != "stepBuffer" && action != "detach")
            throw new RequestException("INVALID_PARAMS", "Parameter 'action' must be 'pause', 'resume', 'stepBuffer', or 'detach'.");

        var (applied, found, state) = DataViewerSessionRegistry.Control(runId, viewerId, action);
        return Task.FromResult<object>(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["runId"] = runId,
            ["viewerId"] = viewerId,
            ["action"] = action,
            ["applied"] = applied,
            ["found"] = found,
            ["state"] = state
        });
    }
}
