using System.Collections;
using System.Collections.Concurrent;
using System.Data;
using System.Globalization;
using System.IO.Compression;
using System.Text;
using System.Xml.Linq;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.Expressions;
using Varia.Ssis.Engine.Connections;
using Varia.Ssis.Engine.DataFlow;
using Varia.Ssis.Engine.Plugins;
using Varia.Ssis.Engine.Tasks;
using Varia.Ssis.Engine.Telemetry;

namespace Varia.Ssis.Engine.ControlFlow;

/// <summary>
/// Cross-platform .NET Control Flow execution engine supporting full DAG precedence constraints,
/// Sequence / ForLoop / ForEachLoop (File, Item, Variable, ADO DataTable/DataSet) containers,
/// scoped variables, parameter overrides, dynamic Property Expressions, Event Handlers with
/// <c>System::Propagate</c> bubbling, built-in Control Flow tasks, and in-process Tier B scripts.
/// </summary>
public sealed class SsisEngineExecutor
{
    private readonly int _recursionDepth;

    public SsisEngineExecutor()
        : this(0)
    {
    }

    internal SsisEngineExecutor(int recursionDepth)
    {
        _recursionDepth = recursionDepth;
    }

    public Task<SsisExecutionResult> ExecutePackageXmlAsync(
        string packageXml,
        SsisExecutionOptions? options = null,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(packageXml);
        var effectiveOptions = options ?? new SsisExecutionOptions();
        var effectiveXml = PreparePackageXml(packageXml, effectiveOptions.PackagePassword);
        var package = DtsxSerializer.Parse(effectiveXml, SsisXmlLimits.LargePackage);
        return ExecutePackageAsync(package, effectiveOptions, cancellationToken);
    }

    public async Task<SsisExecutionResult> ExecuteIspacAsync(
        Stream ispacStream,
        string packageEntryName,
        SsisExecutionOptions? options = null,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(ispacStream);
        ArgumentException.ThrowIfNullOrWhiteSpace(packageEntryName);

        var effectiveOptions = options ?? new SsisExecutionOptions();
        var decrypted = DecryptOrReadIspac(ispacStream, effectiveOptions.PackagePassword);

        var projectParams = !string.IsNullOrEmpty(decrypted.ProjectParamsXml)
            ? ProjectParamsSerializer.Parse(decrypted.ProjectParamsXml, SsisXmlLimits.LargePackage)
            : effectiveOptions.ProjectParameters;

        var projectConns = new List<ConnectionManagerDocument>();
        foreach (var (_, conmgrXml) in decrypted.ConnectionManagers)
        {
            projectConns.Add(ConnectionManagerSerializer.Parse(conmgrXml, SsisXmlLimits.LargePackage));
        }
        if (effectiveOptions.ProjectConnections is not null)
        {
            projectConns.AddRange(effectiveOptions.ProjectConnections);
        }

        var projectPackages = new Dictionary<string, DtsxPackage>(StringComparer.OrdinalIgnoreCase);
        foreach (var (entryName, pkgXml) in decrypted.Packages)
        {
            projectPackages[entryName] = DtsxSerializer.Parse(pkgXml, SsisXmlLimits.LargePackage);
        }

        if (!projectPackages.TryGetValue(packageEntryName, out var entryPackage))
        {
            var matched = projectPackages.FirstOrDefault(p =>
                string.Equals(Path.GetFileName(p.Key), Path.GetFileName(packageEntryName), StringComparison.OrdinalIgnoreCase));
            entryPackage = matched.Value ?? throw new SsisEngineException(
                SsisEngineErrorCodes.InvalidPackage,
                $"Package entry '{packageEntryName}' was not found inside the .ispac archive.");
        }

        var mergedOptions = new SsisExecutionOptions
        {
            RunId = effectiveOptions.RunId,
            PackagePassword = effectiveOptions.PackagePassword,
            BaseDirectory = effectiveOptions.BaseDirectory,
            AllowedFileRoots = effectiveOptions.AllowedFileRoots,
            ProjectParameters = projectParams,
            ProjectConnections = projectConns,
            ProjectPackages = projectPackages,
            ParameterOverrides = effectiveOptions.ParameterOverrides,
            VariableOverrides = effectiveOptions.VariableOverrides,
            TelemetrySink = effectiveOptions.TelemetrySink,
            UtcNowProvider = effectiveOptions.UtcNowProvider,
            MaxConcurrentExecutablesOverride = effectiveOptions.MaxConcurrentExecutablesOverride,
            MaxRecursionDepth = effectiveOptions.MaxRecursionDepth,
            ScriptStopGracePeriod = effectiveOptions.ScriptStopGracePeriod,
            TierBScriptAssemblyResolver = effectiveOptions.TierBScriptAssemblyResolver,
            TierBScriptComponentAssemblyResolver = effectiveOptions.TierBScriptComponentAssemblyResolver,
            DbConnectionFactoryOverride = effectiveOptions.DbConnectionFactoryOverride,
            SqlBulkCopyOverride = effectiveOptions.SqlBulkCopyOverride,
            SendMailTransportOverride = effectiveOptions.SendMailTransportOverride,
            FtpTransportOverride = effectiveOptions.FtpTransportOverride,
            CustomTaskRunners = effectiveOptions.CustomTaskRunners,
            DataViewerSpecs = effectiveOptions.DataViewerSpecs,
            DataViewerController = effectiveOptions.DataViewerController,
            DataViewerSensitiveBufferZeroHook = effectiveOptions.DataViewerSensitiveBufferZeroHook,
            ScriptComponentUnloadHook = effectiveOptions.ScriptComponentUnloadHook,
            SpillDiskQuotaBytes = effectiveOptions.SpillDiskQuotaBytes,
            SpillMemoryBudgetBytes = effectiveOptions.SpillMemoryBudgetBytes,
            WorkspaceTrusted = effectiveOptions.WorkspaceTrusted,
            WorkspaceRoot = effectiveOptions.WorkspaceRoot,
            PluginStore = effectiveOptions.PluginStore,
            RequireWorkspacePluginPin = effectiveOptions.RequireWorkspacePluginPin,
            TrustedPluginPublisherKeys = effectiveOptions.TrustedPluginPublisherKeys,
            DtsFacadeShimDirectory = effectiveOptions.DtsFacadeShimDirectory,
            TierAScriptAssemblyResolver = effectiveOptions.TierAScriptAssemblyResolver,
            HybridRemoteProxy = effectiveOptions.HybridRemoteProxy,
        };

        return await ExecutePackageAsync(entryPackage, mergedOptions, cancellationToken).ConfigureAwait(false);
    }

    public async Task<SsisExecutionResult> ExecutePackageAsync(
        DtsxPackage package,
        SsisExecutionOptions? options = null,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(package);
        SsisCodePages.EnsureRegistered();

        if (package.ProtectionLevel is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.UnsupportedProtectionLevel,
                $"ProtectionLevel '{package.ProtectionLevel}' (DPAPI UserKey) is unsupported. Re-save the package with EncryptSensitiveWithPassword or DontSaveSensitive.");
        }

        var effectiveOptions = options ?? new SsisExecutionOptions();
        var secrets = new List<string>();
        if (!string.IsNullOrEmpty(effectiveOptions.PackagePassword))
        {
            secrets.Add(effectiveOptions.PackagePassword);
        }

        var telemetry = new SsisExecutionTelemetryCollector(
            effectiveOptions.TelemetrySink,
            secrets,
            effectiveOptions.CallingTaskNodeId,
            string.IsNullOrWhiteSpace(package.DtsId) ? package.ObjectName : package.DtsId);
        var connections = new SsisEngineConnectionManager(package.ConnectionManagers, effectiveOptions.ProjectConnections);
        var instanceGuid = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}";
        var runners = BuildTaskRunners(effectiveOptions);

        await using var state = new SsisExecutionRuntimeState(package, effectiveOptions, telemetry, connections, instanceGuid);

        var pkgNodeId = ResolveNodeId(package.DtsId, package.RefId, package.ObjectName);
        var hybridActive = effectiveOptions.HybridRemoteProxy is not null;
        var localOrigin = hybridActive ? HybridTaskProxyExecutor.LocalHostOrigin : null;
        var startedAtMs = telemetry.ElapsedMs;
        telemetry.RecordNodeState(package.DtsId, package.RefId, package.ObjectName, "running", startedAtMs: startedAtMs, hostOrigin: localOrigin, nodeId: pkgNodeId, kind: "Package");
        telemetry.EmitLog(
            "information",
            package.ObjectName,
            hybridActive
                ? $"Starting package '{package.ObjectName}' in Hybrid Split mode (Local .NET + {HybridTaskProxyExecutor.FormatRemoteHostOrigin(effectiveOptions.HybridRemoteProxy!.RemoteHostLabel)})."
                : $"Starting package '{package.ObjectName}' on Varia.Ssis.Engine.",
            hostOrigin: localOrigin);

        var rootFrame = new AncestorFrame(
            NodeId: pkgNodeId,
            DtsId: package.DtsId,
            ObjectName: package.ObjectName,
            EventHandlers: package.EventHandlers,
            Scope: state.RootScope);
        var ancestors = new List<AncestorFrame> { rootFrame };

        SsisExecutionStatus status;
        string finalMessage;

        try
        {
            cancellationToken.ThrowIfCancellationRequested();

            // Evaluate package-level property expressions dynamically before execution.
            var pkgPropOverrides = state.EvaluatePropertyExpressions(package.PropertyExpressions, state.RootScope);
            EnsureTransactionOptionSupported(pkgPropOverrides, package.UnknownAttributes, $"Package '{package.ObjectName}'");
            var pkgMaxErrors = ReadMaxErrorCount(pkgPropOverrides, package.UnknownAttributes, defaultValue: 1);
            var maxConcurrent = effectiveOptions.MaxConcurrentExecutablesOverride
                ?? ReadIntProperty(pkgPropOverrides, package.UnknownAttributes, "MaxConcurrentExecutables", package.MaxConcurrentExecutables ?? -1);

            await FireEventHandlersAsync("OnPreExecute", package.ObjectName, package.DtsId, 0, string.Empty, ancestors, state, runners, cancellationToken).ConfigureAwait(false);

            var bodyOutcome = await ExecuteDagAsync(
                containerName: package.ObjectName,
                containerNodeId: pkgNodeId,
                executables: package.Executables,
                constraints: package.PrecedenceConstraints,
                scope: state.RootScope,
                ancestors: ancestors,
                maxConcurrentExecutables: maxConcurrent,
                maximumErrorCount: pkgMaxErrors,
                state: state,
                runners: runners,
                cancellationToken: cancellationToken).ConfigureAwait(false);

            await FireEventHandlersAsync("OnPostExecute", package.ObjectName, package.DtsId, 0, string.Empty, ancestors, state, runners, cancellationToken).ConfigureAwait(false);

            if (cancellationToken.IsCancellationRequested || bodyOutcome.Status == SsisExecutionStatus.Cancelled)
            {
                status = SsisExecutionStatus.Cancelled;
                finalMessage = $"Package '{package.ObjectName}' was canceled.";
            }
            else if (bodyOutcome.Status == SsisExecutionStatus.Failed || state.IsPackageMarkedFailed)
            {
                status = SsisExecutionStatus.Failed;
                finalMessage = bodyOutcome.ErrorMessage ?? (telemetry.ErrorCount > 0
                    ? $"Package '{package.ObjectName}' failed with {telemetry.ErrorCount} {(telemetry.ErrorCount == 1 ? "error" : "errors")}."
                    : $"Package '{package.ObjectName}' failed.");
            }
            else
            {
                status = SsisExecutionStatus.Succeeded;
                finalMessage = $"Package '{package.ObjectName}' completed successfully.";
            }
        }
        catch (OperationCanceledException)
        {
            status = SsisExecutionStatus.Cancelled;
            finalMessage = $"Package '{package.ObjectName}' was canceled.";
            telemetry.EmitLog("warning", package.ObjectName, finalMessage);
        }
        catch (Exception ex)
        {
            status = SsisExecutionStatus.Failed;
            finalMessage = ex.Message;
            state.IncrementPackageErrors();
            telemetry.EmitLog("error", package.ObjectName, ex.Message);
            await TryFireErrorHandlersSafeAsync(package.ObjectName, package.DtsId, -1, ex.Message, ancestors, state, runners).ConfigureAwait(false);
        }

        var endedAtMs = telemetry.ElapsedMs;
        var statusWire = StatusToWire(status);
        telemetry.RecordNodeState(
            package.DtsId,
            package.RefId,
            package.ObjectName,
            statusWire,
            durationMs: Math.Max(0, endedAtMs - startedAtMs),
            startedAtMs: startedAtMs,
            endedAtMs: endedAtMs,
            hostOrigin: localOrigin,
            nodeId: pkgNodeId,
            kind: "Package");
        telemetry.RecordSpan(
            nodeId: pkgNodeId,
            parentNodeId: null,
            executableId: package.DtsId,
            executableName: package.ObjectName,
            executablePath: package.RefId,
            kind: "Package",
            status: statusWire,
            startedAtMs: startedAtMs,
            endedAtMs: endedAtMs,
            hostOrigin: localOrigin);
        if (status == SsisExecutionStatus.Failed && telemetry.ErrorCount > 0)
        {
            var errCount = telemetry.ErrorCount;
            telemetry.EmitLog(
                "information",
                package.ObjectName,
                $"Package '{package.ObjectName}' failed with {errCount} {(errCount == 1 ? "error" : "errors")}.",
                hostOrigin: localOrigin);
        }
        else
        {
            telemetry.EmitLog(
                status == SsisExecutionStatus.Failed ? "error" : status == SsisExecutionStatus.Cancelled ? "warning" : "information",
                package.ObjectName,
                finalMessage,
                hostOrigin: localOrigin);
        }

        return new SsisExecutionResult(
            Succeeded: status == SsisExecutionStatus.Succeeded,
            Status: status,
            ElapsedMs: Math.Max(0, endedAtMs - startedAtMs),
            ErrorCount: telemetry.ErrorCount,
            WarningCount: telemetry.WarningCount,
            Message: finalMessage,
            Perf: telemetry.BuildPerfOutcome(),
            Events: telemetry.GetEventsSnapshot(),
            NodeStates: telemetry.GetCoalescedNodeStatesSnapshot(),
            FinalVariables: state.SnapshotNonSensitiveUserVariables(),
            PathRowCounts: telemetry.GetPathRowCountsSnapshot());
    }

    internal async Task<ContainerOutcome> ExecuteDagAsync(
        string containerName,
        string containerNodeId,
        IReadOnlyList<DtsxExecutable> executables,
        IReadOnlyList<DtsxPrecedenceConstraint> constraints,
        SsisVariableScope scope,
        IReadOnlyList<AncestorFrame> ancestors,
        int maxConcurrentExecutables,
        int maximumErrorCount,
        SsisExecutionRuntimeState state,
        IReadOnlyList<ISsisTaskRunner> runners,
        CancellationToken cancellationToken)
    {
        if (executables.Count == 0)
        {
            return new ContainerOutcome(SsisExecutionStatus.Succeeded, 0, null);
        }

        // Index executables by multiple possible precedence-constraint reference keys (RefId, DtsId, ObjectName).
        var indexByKey = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < executables.Count; i++)
        {
            var e = executables[i];
            RegisterLookupKey(indexByKey, e.RefId, i);
            RegisterLookupKey(indexByKey, e.DtsId, i);
            RegisterLookupKey(indexByKey, e.DtsId.Trim('{', '}'), i);
            RegisterLookupKey(indexByKey, e.ObjectName, i);
        }

        var incoming = new List<DtsxPrecedenceConstraint>[executables.Count];
        var incomingSourceIdx = new List<int>[executables.Count];
        for (var i = 0; i < executables.Count; i++)
        {
            incoming[i] = [];
            incomingSourceIdx[i] = [];
        }

        foreach (var c in constraints)
        {
            if (c.Disabled) continue;
            if (!TryResolveExecutableIndex(indexByKey, c.From, out var fromIdx)
                || !TryResolveExecutableIndex(indexByKey, c.To, out var toIdx))
            {
                continue;
            }
            incoming[toIdx].Add(c);
            incomingSourceIdx[toIdx].Add(fromIdx);
        }

        var effectiveParallelism = maxConcurrentExecutables switch
        {
            <= 0 => Math.Max(2, Environment.ProcessorCount + 2),
            _ => maxConcurrentExecutables,
        };

        var nodeOutcomes = new ConcurrentDictionary<int, ExecutableOutcome>();
        var edgeEvalCache = new bool?[executables.Count][];
        for (var i = 0; i < executables.Count; i++)
        {
            edgeEvalCache[i] = new bool?[incoming[i].Count];
        }
        var started = new bool[executables.Count];
        var containerErrors = 0;
        var failParentTriggered = false;
        string? firstError = null;

        using var concurrencyGate = new SemaphoreSlim(effectiveParallelism, effectiveParallelism);
        var runningTasks = new Dictionary<int, Task<ExecutableOutcome>>();

        try
        {
            while (true)
            {
                if (cancellationToken.IsCancellationRequested)
                {
                    return new ContainerOutcome(SsisExecutionStatus.Cancelled, containerErrors, "Execution canceled.");
                }

                // Evaluate readiness (and cache any newly completed incoming edges) across ALL unstarted nodes
                // before launching any newly ready tasks so downstream siblings cannot race to mutate variables
                // before outgoing edges from just-completed executables are evaluated.
                var launchedAny = false;
                List<int>? readyToLaunch = null;
                for (var i = 0; i < executables.Count; i++)
                {
                    if (started[i]) continue;

                    var readiness = EvaluateIncomingReadiness(i, incoming[i], incomingSourceIdx[i], edgeEvalCache[i], nodeOutcomes, scope, state);
                    if (readiness == NodeReadiness.Waiting)
                    {
                        continue;
                    }

                    started[i] = true;
                    if (readiness == NodeReadiness.Unsatisfied)
                    {
                        var skippedExec = executables[i];
                        nodeOutcomes[i] = new ExecutableOutcome(SsisExecutionStatus.Succeeded, Skipped: true, Disabled: false, FailParentOnFailure: false, FailPackageOnFailure: false, ErrorMessage: null);
                        state.Telemetry.RecordNodeState(skippedExec.DtsId, skippedExec.RefId, skippedExec.ObjectName, "skipped", nodeId: ResolveNodeId(skippedExec.DtsId, skippedExec.RefId, skippedExec.ObjectName), parentNodeId: containerNodeId, kind: ClassifyExecutableKind(skippedExec));
                        launchedAny = true;
                        continue;
                    }

                    readyToLaunch ??= [];
                    readyToLaunch.Add(i);
                }

                if (readyToLaunch is not null)
                {
                    foreach (var execIndex in readyToLaunch)
                    {
                        var exec = executables[execIndex];
                        launchedAny = true;
                        runningTasks[execIndex] = RunWithSemaphoreAsync(
                            concurrencyGate,
                            () => ExecuteNodeAsync(exec, containerNodeId, scope, ancestors, state, runners, cancellationToken),
                            cancellationToken);
                    }
                }

                if (runningTasks.Count == 0)
                {
                    if (!launchedAny)
                    {
                        // Detect precedence constraint cycles: any remaining unstarted nodes cannot be scheduled.
                        var remaining = 0;
                        for (var i = 0; i < executables.Count; i++)
                        {
                            if (!started[i])
                            {
                                remaining++;
                                var blockedExec = executables[i];
                                state.Telemetry.RecordNodeState(blockedExec.DtsId, blockedExec.RefId, blockedExec.ObjectName, "failed", nodeId: ResolveNodeId(blockedExec.DtsId, blockedExec.RefId, blockedExec.ObjectName), parentNodeId: containerNodeId, kind: ClassifyExecutableKind(blockedExec));
                            }
                        }
                        if (remaining > 0)
                        {
                            throw new SsisEngineException(
                                SsisEngineErrorCodes.InvalidPackage,
                                $"Precedence constraint cycle detected in container '{containerName}' ({remaining} executable(s) could not be scheduled).");
                        }
                        break;
                    }
                    continue;
                }

                var completedTask = await Task.WhenAny(runningTasks.Values).ConfigureAwait(false);
                var completedIdx = -1;
                foreach (var pair in runningTasks)
                {
                    if (ReferenceEquals(pair.Value, completedTask))
                    {
                        completedIdx = pair.Key;
                        break;
                    }
                }
                if (completedIdx >= 0)
                {
                    runningTasks.Remove(completedIdx);
                }

                var outcome = await completedTask.ConfigureAwait(false);
                if (completedIdx >= 0)
                {
                    nodeOutcomes[completedIdx] = outcome;
                    if (outcome.Status == SsisExecutionStatus.Failed)
                    {
                        containerErrors++;
                        firstError ??= outcome.ErrorMessage;
                        if (outcome.FailParentOnFailure)
                        {
                            failParentTriggered = true;
                        }
                        if (outcome.FailPackageOnFailure)
                        {
                            state.MarkPackageFailed();
                        }
                    }
                }
            }
        }
        finally
        {
            if (runningTasks.Count > 0)
            {
                try { await Task.WhenAll(runningTasks.Values).ConfigureAwait(false); } catch { }
            }
        }

        if (cancellationToken.IsCancellationRequested)
        {
            return new ContainerOutcome(SsisExecutionStatus.Cancelled, containerErrors, "Execution canceled.");
        }

        // SSIS MaximumErrorCount rule: 0 means unlimited errors allowed; otherwise failing when containerErrors >= maximumErrorCount.
        var exceededErrors = containerErrors > 0 && (maximumErrorCount > 0 && containerErrors >= maximumErrorCount);
        var finalStatus = (failParentTriggered || exceededErrors)
            ? SsisExecutionStatus.Failed
            : SsisExecutionStatus.Succeeded;
        return new ContainerOutcome(finalStatus, containerErrors, firstError, FailParentTriggered: failParentTriggered);
    }

    private async Task<ExecutableOutcome> ExecuteNodeAsync(
        DtsxExecutable exec,
        string parentNodeId,
        SsisVariableScope parentScope,
        IReadOnlyList<AncestorFrame> parentAncestors,
        SsisExecutionRuntimeState state,
        IReadOnlyList<ISsisTaskRunner> runners,
        CancellationToken cancellationToken)
    {
        var nodeId = ResolveNodeId(exec.DtsId, exec.RefId, exec.ObjectName);
        var kind = ClassifyExecutableKind(exec);

        var disableExpressions = exec.PropertyExpressions
            .Where(p => p.Name.Equals("Disable", StringComparison.OrdinalIgnoreCase)
                || p.Name.Equals("Disabled", StringComparison.OrdinalIgnoreCase))
            .ToList();

        if (exec.Disabled && disableExpressions.Count == 0)
        {
            state.Telemetry.RecordNodeState(exec.DtsId, exec.RefId, exec.ObjectName, "skipped", nodeId: nodeId, parentNodeId: parentNodeId, kind: kind);
            // In SSIS, a Disabled executable returns Success without running, satisfying downstream Success/Completion constraints.
            return new ExecutableOutcome(SsisExecutionStatus.Succeeded, Skipped: false, Disabled: true, FailParentOnFailure: false, FailPackageOnFailure: false, ErrorMessage: null);
        }

        // Define System::TaskName / System::TaskID on nodeScope BEFORE evaluating property expressions
        // so PropertyExpressions referencing @[System::TaskName] or @[System::TaskID] see this executable's values.
        var nodeScope = state.CreateChildScope(exec.ObjectName, parentScope, exec.Variables);
        nodeScope.Define(new SsisRuntimeVariable
        {
            Namespace = "System",
            Name = "TaskName",
            DataType = SsisDataType.Wstr(260),
            Value = exec.ObjectName,
            ReadOnly = true,
        });
        nodeScope.Define(new SsisRuntimeVariable
        {
            Namespace = "System",
            Name = "TaskID",
            DataType = SsisDataType.Wstr(64),
            Value = exec.DtsId,
            ReadOnly = true,
        });

        Dictionary<string, SsisValue> propOverrides;
        try
        {
            if (disableExpressions.Count > 0)
            {
                var disableOverrides = state.EvaluatePropertyExpressions(disableExpressions, nodeScope);
                bool dynamicDisabled;
                if (TryReadBoolPropertyOverride(disableOverrides, "Disable", out var dynDisable))
                {
                    dynamicDisabled = dynDisable;
                }
                else if (TryReadBoolPropertyOverride(disableOverrides, "Disabled", out var dynDisabled))
                {
                    dynamicDisabled = dynDisabled;
                }
                else
                {
                    dynamicDisabled = exec.Disabled
                        || ReadBoolProperty(null, exec.UnknownAttributes, "Disable", defaultValue: false)
                        || ReadBoolProperty(null, exec.UnknownAttributes, "Disabled", defaultValue: false);
                }

                if (dynamicDisabled)
                {
                    state.Telemetry.RecordNodeState(exec.DtsId, exec.RefId, exec.ObjectName, "skipped", nodeId: nodeId, parentNodeId: parentNodeId, kind: kind);
                    return new ExecutableOutcome(SsisExecutionStatus.Succeeded, Skipped: false, Disabled: true, FailParentOnFailure: false, FailPackageOnFailure: false, ErrorMessage: null);
                }

                var remainingExpressions = exec.PropertyExpressions
                    .Where(p => !p.Name.Equals("Disable", StringComparison.OrdinalIgnoreCase)
                        && !p.Name.Equals("Disabled", StringComparison.OrdinalIgnoreCase))
                    .ToList();
                propOverrides = remainingExpressions.Count > 0
                    ? state.EvaluatePropertyExpressions(remainingExpressions, nodeScope)
                    : new Dictionary<string, SsisValue>(StringComparer.OrdinalIgnoreCase);
                foreach (var (k, v) in disableOverrides)
                {
                    propOverrides[k] = v;
                }
            }
            else
            {
                propOverrides = state.EvaluatePropertyExpressions(exec.PropertyExpressions, nodeScope);
            }
        }
        catch (Exception ex)
        {
            var failParentFallback = ReadBoolProperty(null, exec.UnknownAttributes, "FailParentOnFailure", defaultValue: false);
            var failPkgFallback = ReadBoolProperty(null, exec.UnknownAttributes, "FailPackageOnFailure", defaultValue: false);
            state.IncrementPackageErrors();
            state.Telemetry.EmitLog("error", exec.ObjectName, ex.Message);
            state.Telemetry.RecordNodeState(exec.DtsId, exec.RefId, exec.ObjectName, "failed", nodeId: nodeId, parentNodeId: parentNodeId, kind: kind);
            return new ExecutableOutcome(SsisExecutionStatus.Failed, Skipped: false, Disabled: false, FailParentOnFailure: failParentFallback, FailPackageOnFailure: failPkgFallback, ErrorMessage: ex.Message);
        }

        var failParentOnFailure = ReadBoolProperty(propOverrides, exec.UnknownAttributes, "FailParentOnFailure", defaultValue: false);
        var failPackageOnFailure = ReadBoolProperty(propOverrides, exec.UnknownAttributes, "FailPackageOnFailure", defaultValue: false);

        if (disableExpressions.Count == 0
            && (ReadBoolProperty(propOverrides, exec.UnknownAttributes, "Disable", defaultValue: false)
                || ReadBoolProperty(propOverrides, exec.UnknownAttributes, "Disabled", defaultValue: false)))
        {
            state.Telemetry.RecordNodeState(exec.DtsId, exec.RefId, exec.ObjectName, "skipped", nodeId: nodeId, parentNodeId: parentNodeId, kind: kind);
            return new ExecutableOutcome(SsisExecutionStatus.Succeeded, Skipped: false, Disabled: true, FailParentOnFailure: false, FailPackageOnFailure: false, ErrorMessage: null);
        }

        var startedAtMs = state.Telemetry.ElapsedMs;
        var isContainer = IsSequenceContainer(exec) || IsForLoopContainer(exec) || IsForEachLoopContainer(exec);
        var hybridProxy = state.Options.HybridRemoteProxy;
        var willProxyRemotely = !isContainer && hybridProxy is not null && hybridProxy.ShouldProxyLeaf(exec, state);
        string? nodeHostOrigin = willProxyRemotely
            ? HybridTaskProxyExecutor.FormatRemoteHostOrigin(hybridProxy!.RemoteHostLabel)
            : hybridProxy is not null
                ? HybridTaskProxyExecutor.LocalHostOrigin
                : null;
        state.Telemetry.RecordNodeState(exec.DtsId, exec.RefId, exec.ObjectName, "running", startedAtMs: startedAtMs, hostOrigin: nodeHostOrigin, nodeId: nodeId, parentNodeId: parentNodeId, kind: kind);
        // A proxied leaf's log comes back from the Windows host, with its own start and finish lines.
        if (!willProxyRemotely)
        {
            state.Telemetry.EmitLog("info", exec.ObjectName, $"Started '{exec.ObjectName}'.", hostOrigin: nodeHostOrigin);
        }

        var childAncestors = new List<AncestorFrame>(parentAncestors.Count + 1);
        childAncestors.AddRange(parentAncestors);
        childAncestors.Add(new AncestorFrame(nodeId, exec.DtsId, exec.ObjectName, exec.EventHandlers, nodeScope));

        SsisExecutionStatus status;
        string? errorMessage = null;
        long? rowsProcessed = null;
        var preExecuteFired = false;
        var failedUnsupportedTransaction = false;

        try
        {
            cancellationToken.ThrowIfCancellationRequested();

            if (IsTransactionOptionRequired(propOverrides, exec.UnknownAttributes))
            {
                failedUnsupportedTransaction = true;
                throw new SsisEngineException(
                    SsisEngineErrorCodes.UnsupportedTask,
                    $"Executable '{exec.ObjectName}' sets TransactionOption=Required (MSDTC), which is not supported by cross-platform Varia.Ssis.Engine. Execute on a Windows SSIS host or set TransactionOption to Supported/NotSupported.");
            }

            await FireEventHandlersAsync("OnPreExecute", exec.ObjectName, exec.DtsId, 0, string.Empty, childAncestors, state, runners, cancellationToken).ConfigureAwait(false);
            preExecuteFired = true;

            var maxErrors = ReadMaxErrorCount(propOverrides, exec.UnknownAttributes, defaultValue: 1);
            var maxConcurrent = ReadIntProperty(propOverrides, exec.UnknownAttributes, "MaxConcurrentExecutables", defaultValue: -1);

            if (IsSequenceContainer(exec))
            {
                var outcome = await ExecuteDagAsync(
                    exec.ObjectName,
                    nodeId,
                    exec.Executables,
                    exec.PrecedenceConstraints,
                    nodeScope,
                    childAncestors,
                    maxConcurrent,
                    maxErrors,
                    state,
                    runners,
                    cancellationToken).ConfigureAwait(false);
                status = outcome.Status;
                errorMessage = outcome.ErrorMessage;
            }
            else if (IsForLoopContainer(exec))
            {
                var outcome = await ExecuteForLoopAsync(
                    exec,
                    nodeId,
                    propOverrides,
                    nodeScope,
                    childAncestors,
                    maxConcurrent,
                    maxErrors,
                    state,
                    runners,
                    cancellationToken).ConfigureAwait(false);
                status = outcome.Status;
                errorMessage = outcome.ErrorMessage;
            }
            else if (IsForEachLoopContainer(exec))
            {
                var outcome = await ExecuteForEachLoopAsync(
                    exec,
                    nodeId,
                    propOverrides,
                    nodeScope,
                    childAncestors,
                    maxConcurrent,
                    maxErrors,
                    state,
                    runners,
                    cancellationToken).ConfigureAwait(false);
                status = outcome.Status;
                errorMessage = outcome.ErrorMessage;
            }
            else if (willProxyRemotely && hybridProxy is not null)
            {
                var iterIndex = state.NextHybridLeafIteration(nodeId);
                var hybridOutcome = await HybridTaskProxyExecutor.ExecuteLeafAsync(
                    exec,
                    nodeId,
                    parentNodeId,
                    iterIndex,
                    nodeScope,
                    state,
                    hybridProxy,
                    cancellationToken).ConfigureAwait(false);
                nodeHostOrigin = hybridOutcome.HostOrigin;
                if (hybridOutcome.Cancelled)
                {
                    status = SsisExecutionStatus.Cancelled;
                    errorMessage = hybridOutcome.Outcome.ErrorMessage;
                }
                else
                {
                    status = hybridOutcome.Outcome.Succeeded ? SsisExecutionStatus.Succeeded : SsisExecutionStatus.Failed;
                    errorMessage = hybridOutcome.Outcome.ErrorMessage;
                    rowsProcessed = hybridOutcome.Outcome.RowsProcessed;
                    if (!hybridOutcome.Outcome.Succeeded)
                    {
                        state.IncrementPackageErrors();
                        var errText = errorMessage ?? $"Remote leaf task '{exec.ObjectName}' failed.";
                        state.Telemetry.EmitLog("error", exec.ObjectName, errText, hybridOutcome.Outcome.ErrorCode, hostOrigin: nodeHostOrigin);
                        await FireEventHandlersAsync("OnError", exec.ObjectName, exec.DtsId, hybridOutcome.Outcome.ErrorCode ?? -1, errText, childAncestors, state, runners, cancellationToken).ConfigureAwait(false);
                    }
                }
            }
            else
            {
                var runner = runners.FirstOrDefault(r => r.CanHandle(exec));
                if (runner is null)
                {
                    throw new SsisEngineException(
                        SsisEngineErrorCodes.UnsupportedTask,
                        $"Control Flow task '{exec.ObjectName}' ({exec.CreationName}) is not supported by Varia.Ssis.Engine.");
                }

                var taskCtx = new SsisTaskExecutionContext(
                    Executable: exec,
                    NodeId: nodeId,
                    Scope: nodeScope,
                    PropertyOverrides: propOverrides,
                    RuntimeState: state,
                    RecursionDepth: _recursionDepth,
                    OnWarningAsync: (code, msg) => FireEventHandlersAsync("OnWarning", exec.ObjectName, exec.DtsId, code, msg, childAncestors, state, runners, cancellationToken),
                    OnProgressAsync: (percent, msg) => FireEventHandlersAsync("OnProgress", exec.ObjectName, exec.DtsId, percent, msg, childAncestors, state, runners, cancellationToken));

                var taskOutcome = await runner.ExecuteAsync(taskCtx, cancellationToken).ConfigureAwait(false);
                status = taskOutcome.Succeeded ? SsisExecutionStatus.Succeeded : SsisExecutionStatus.Failed;
                errorMessage = taskOutcome.ErrorMessage;
                rowsProcessed = taskOutcome.RowsProcessed;

                if (!taskOutcome.Succeeded)
                {
                    state.IncrementPackageErrors();
                    var errText = errorMessage ?? $"Task '{exec.ObjectName}' failed.";
                    if (taskOutcome.ErrorLogged)
                        state.Telemetry.EmitLog("info", exec.ObjectName, $"'{exec.ObjectName}' failed: the package it runs failed.", hostOrigin: nodeHostOrigin);
                    else
                        state.Telemetry.EmitLog("error", exec.ObjectName, errText, taskOutcome.ErrorCode, hostOrigin: nodeHostOrigin);
                    await FireEventHandlersAsync("OnError", exec.ObjectName, exec.DtsId, taskOutcome.ErrorCode ?? -1, errText, childAncestors, state, runners, cancellationToken).ConfigureAwait(false);
                }
            }
        }
        catch (OperationCanceledException)
        {
            status = SsisExecutionStatus.Cancelled;
            errorMessage = $"Executable '{exec.ObjectName}' was canceled.";
        }
        catch (Exception ex)
        {
            status = SsisExecutionStatus.Failed;
            errorMessage = ex.Message;
            state.IncrementPackageErrors();
            state.Telemetry.EmitLog("error", exec.ObjectName, ex.Message, hostOrigin: nodeHostOrigin);
            await TryFireErrorHandlersSafeAsync(exec.ObjectName, exec.DtsId, -1, ex.Message, childAncestors, state, runners).ConfigureAwait(false);
        }
        finally
        {
            if (preExecuteFired && !cancellationToken.IsCancellationRequested)
            {
                try
                {
                    await FireEventHandlersAsync("OnPostExecute", exec.ObjectName, exec.DtsId, 0, string.Empty, childAncestors, state, runners, cancellationToken).ConfigureAwait(false);
                }
                catch (Exception ex)
                {
                    state.Telemetry.EmitLog("error", exec.ObjectName, $"OnPostExecute event handler failed: {ex.Message}");
                }
            }
        }

        // Honor ForceExecutionResult post-catch (-1=None, 0=Success, 1=Failure, 2=Completion),
        // without overriding cancellation or fail-closed TransactionOption=Required errors.
        if (status != SsisExecutionStatus.Cancelled && !failedUnsupportedTransaction)
        {
            var forceResult = ReadForceExecutionResult(propOverrides, exec.UnknownAttributes);
            if (forceResult == 0)
            {
                status = SsisExecutionStatus.Succeeded;
                errorMessage = null;
            }
            else if (forceResult == 1 && status != SsisExecutionStatus.Failed)
            {
                // Not the error of a child that the container tolerated, which is in the log already.
                status = SsisExecutionStatus.Failed;
                errorMessage = $"Executable '{exec.ObjectName}' forced to Failure via ForceExecutionResult.";
                state.Telemetry.EmitLog("error", exec.ObjectName, errorMessage, hostOrigin: nodeHostOrigin);
            }
        }

        var endedAtMs = state.Telemetry.ElapsedMs;
        var statusWire = StatusToWire(status);
        state.Telemetry.RecordNodeState(
            exec.DtsId,
            exec.RefId,
            exec.ObjectName,
            statusWire,
            durationMs: Math.Max(0, endedAtMs - startedAtMs),
            startedAtMs: startedAtMs,
            endedAtMs: endedAtMs,
            hostOrigin: nodeHostOrigin,
            nodeId: nodeId,
            parentNodeId: parentNodeId,
            kind: kind);
        state.Telemetry.RecordSpan(
            nodeId: nodeId,
            parentNodeId: parentNodeId,
            executableId: exec.DtsId,
            executableName: exec.ObjectName,
            executablePath: exec.RefId,
            kind: kind,
            status: statusWire,
            startedAtMs: startedAtMs,
            endedAtMs: endedAtMs,
            rowsProcessed: rowsProcessed,
            hostOrigin: nodeHostOrigin);
        if (!willProxyRemotely)
        {
            // Not an error line even when it failed: the failure is already logged, and error lines are what the run counts.
            var outcomeText = status == SsisExecutionStatus.Cancelled ? "canceled" : statusWire;
            state.Telemetry.EmitLog(
                "info",
                exec.ObjectName,
                $"Finished '{exec.ObjectName}' ({outcomeText}, {Math.Max(0, endedAtMs - startedAtMs)} ms).",
                hostOrigin: nodeHostOrigin);
        }

        return new ExecutableOutcome(status, Skipped: false, Disabled: false, FailParentOnFailure: failParentOnFailure, FailPackageOnFailure: failPackageOnFailure, ErrorMessage: errorMessage);
    }

    private async Task<ContainerOutcome> ExecuteForLoopAsync(
        DtsxExecutable exec,
        string nodeId,
        IReadOnlyDictionary<string, SsisValue> propOverrides,
        SsisVariableScope scope,
        IReadOnlyList<AncestorFrame> ancestors,
        int maxConcurrent,
        int maxErrors,
        SsisExecutionRuntimeState state,
        IReadOnlyList<ISsisTaskRunner> runners,
        CancellationToken cancellationToken)
    {
        var initExpr = ReadStringProperty(propOverrides, exec.UnknownAttributes, "InitExpression");
        var evalExpr = ReadStringProperty(propOverrides, exec.UnknownAttributes, "EvalExpression");
        var assignExpr = ReadStringProperty(propOverrides, exec.UnknownAttributes, "AssignExpression");

        if (string.IsNullOrWhiteSpace(evalExpr))
        {
            throw new SsisEngineException(SsisEngineErrorCodes.ExpressionError, $"For Loop Container '{exec.ObjectName}' is missing EvalExpression.");
        }

        if (!string.IsNullOrWhiteSpace(initExpr))
        {
            var initRes = state.EvaluateExpression(initExpr, scope, allowAssignment: true);
            if (!initRes.Valid)
            {
                var err = initRes.Diagnostics.FirstOrDefault(d => d.Severity == SsisExpressionDiagnosticSeverity.Error)?.Message ?? "Invalid InitExpression.";
                throw new SsisEngineException(SsisEngineErrorCodes.ExpressionError, $"For Loop '{exec.ObjectName}' InitExpression error: {err}");
            }
        }

        var totalErrors = 0;
        string? firstError = null;
        var iteration = 0;
        const int maxSafetyIterations = 100_000;

        while (true)
        {
            cancellationToken.ThrowIfCancellationRequested();

            var evalRes = state.EvaluateExpression(evalExpr, scope, allowAssignment: false);
            if (!evalRes.Valid || evalRes.Value is null)
            {
                var err = evalRes.Diagnostics.FirstOrDefault(d => d.Severity == SsisExpressionDiagnosticSeverity.Error)?.Message ?? "Invalid EvalExpression.";
                throw new SsisEngineException(SsisEngineErrorCodes.ExpressionError, $"For Loop '{exec.ObjectName}' EvalExpression error: {err}");
            }

            if (!evalRes.Value.Value.DataType.IsBoolean)
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.ExpressionError,
                    $"For Loop '{exec.ObjectName}' EvalExpression must evaluate to DT_BOOL (got {evalRes.Value.Value.DataType.ToSsisString()}).");
            }
            var shouldContinue = evalRes.Value.Value.RawValue is bool b && b;
            if (!shouldContinue)
            {
                break;
            }

            if (++iteration > maxSafetyIterations)
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.TaskFailed,
                    $"For Loop '{exec.ObjectName}' exceeded maximum safety iteration limit ({maxSafetyIterations}).");
            }

            var remainingMaxErrors = maxErrors > 0 ? Math.Max(1, maxErrors - totalErrors) : 0;
            var iterOutcome = await ExecuteDagAsync(
                exec.ObjectName,
                nodeId,
                exec.Executables,
                exec.PrecedenceConstraints,
                scope,
                ancestors,
                maxConcurrent,
                remainingMaxErrors,
                state,
                runners,
                cancellationToken).ConfigureAwait(false);

            if (iterOutcome.Status == SsisExecutionStatus.Cancelled)
            {
                return new ContainerOutcome(SsisExecutionStatus.Cancelled, totalErrors, iterOutcome.ErrorMessage);
            }
            var iterErrors = iterOutcome.ErrorCount > 0
                ? iterOutcome.ErrorCount
                : (iterOutcome.Status == SsisExecutionStatus.Failed ? 1 : 0);
            if (iterErrors > 0 || iterOutcome.FailParentTriggered)
            {
                totalErrors += iterErrors;
                firstError ??= iterOutcome.ErrorMessage;
                if (iterOutcome.FailParentTriggered || (maxErrors > 0 && totalErrors >= maxErrors))
                {
                    return new ContainerOutcome(
                        SsisExecutionStatus.Failed,
                        totalErrors,
                        firstError,
                        FailParentTriggered: iterOutcome.FailParentTriggered);
                }
            }

            if (!string.IsNullOrWhiteSpace(assignExpr))
            {
                var assignRes = state.EvaluateExpression(assignExpr, scope, allowAssignment: true);
                if (!assignRes.Valid)
                {
                    var err = assignRes.Diagnostics.FirstOrDefault(d => d.Severity == SsisExpressionDiagnosticSeverity.Error)?.Message ?? "Invalid AssignExpression.";
                    throw new SsisEngineException(SsisEngineErrorCodes.ExpressionError, $"For Loop '{exec.ObjectName}' AssignExpression error: {err}");
                }
            }
        }

        var failed = totalErrors > 0 && maxErrors > 0 && totalErrors >= maxErrors;
        return new ContainerOutcome(failed ? SsisExecutionStatus.Failed : SsisExecutionStatus.Succeeded, totalErrors, firstError);
    }

    private async Task<ContainerOutcome> ExecuteForEachLoopAsync(
        DtsxExecutable exec,
        string nodeId,
        IReadOnlyDictionary<string, SsisValue> propOverrides,
        SsisVariableScope scope,
        IReadOnlyList<AncestorFrame> ancestors,
        int maxConcurrent,
        int maxErrors,
        SsisExecutionRuntimeState state,
        IReadOnlyList<ISsisTaskRunner> runners,
        CancellationToken cancellationToken)
    {
        var enumeratorEl = exec.UnknownElements.FirstOrDefault(e => e.Name.LocalName.Equals("ForEachEnumerator", StringComparison.OrdinalIgnoreCase))
            ?? throw new SsisEngineException(SsisEngineErrorCodes.InvalidPackage, $"ForEach Loop '{exec.ObjectName}' is missing <DTS:ForEachEnumerator>.");

        var mappings = ParseForEachVariableMappings(exec);
        var items = EnumerateForEachItems(exec, enumeratorEl, scope, state);

        var totalErrors = 0;
        string? firstError = null;

        foreach (var rowValues in items)
        {
            cancellationToken.ThrowIfCancellationRequested();

            foreach (var (valueIndex, variableName) in mappings)
            {
                if (valueIndex >= 0 && valueIndex < rowValues.Length)
                {
                    state.SetVariableValue(scope, variableName, rowValues[valueIndex]);
                }
            }

            var remainingMaxErrors = maxErrors > 0 ? Math.Max(1, maxErrors - totalErrors) : 0;
            var iterOutcome = await ExecuteDagAsync(
                exec.ObjectName,
                nodeId,
                exec.Executables,
                exec.PrecedenceConstraints,
                scope,
                ancestors,
                maxConcurrent,
                remainingMaxErrors,
                state,
                runners,
                cancellationToken).ConfigureAwait(false);

            if (iterOutcome.Status == SsisExecutionStatus.Cancelled)
            {
                return new ContainerOutcome(SsisExecutionStatus.Cancelled, totalErrors, iterOutcome.ErrorMessage);
            }
            var iterErrors = iterOutcome.ErrorCount > 0
                ? iterOutcome.ErrorCount
                : (iterOutcome.Status == SsisExecutionStatus.Failed ? 1 : 0);
            if (iterErrors > 0 || iterOutcome.FailParentTriggered)
            {
                totalErrors += iterErrors;
                firstError ??= iterOutcome.ErrorMessage;
                if (iterOutcome.FailParentTriggered || (maxErrors > 0 && totalErrors >= maxErrors))
                {
                    return new ContainerOutcome(
                        SsisExecutionStatus.Failed,
                        totalErrors,
                        firstError,
                        FailParentTriggered: iterOutcome.FailParentTriggered);
                }
            }
        }

        var failed = totalErrors > 0 && maxErrors > 0 && totalErrors >= maxErrors;
        return new ContainerOutcome(failed ? SsisExecutionStatus.Failed : SsisExecutionStatus.Succeeded, totalErrors, firstError);
    }

    private static List<object?[]> EnumerateForEachItems(
        DtsxExecutable exec,
        XElement enumeratorEl,
        SsisVariableScope scope,
        SsisExecutionRuntimeState state)
    {
        var creationName = enumeratorEl.Attribute(SsisNamespaces.Dts + "CreationName")?.Value
            ?? enumeratorEl.Attribute("CreationName")?.Value
            ?? string.Empty;

        // Evaluate property expressions attached directly to <DTS:ForEachEnumerator>.
        var enumPropOverrides = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var pe in enumeratorEl.Elements().Where(e => e.Name.LocalName == "PropertyExpression"))
        {
            var propName = pe.Attribute(SsisNamespaces.Dts + "Name")?.Value ?? pe.Attribute("Name")?.Value;
            if (!string.IsNullOrWhiteSpace(propName) && !string.IsNullOrWhiteSpace(pe.Value))
            {
                var evaluated = state.EvaluateStringExpression(pe.Value, scope);
                if (evaluated is not null) enumPropOverrides[propName] = evaluated;
            }
        }

        var objectData = enumeratorEl.Elements().FirstOrDefault(e => e.Name.LocalName == "ObjectData");

        if (creationName.Contains("ForEachFileEnumerator", StringComparison.OrdinalIgnoreCase)
            || creationName.Contains("Foreach File", StringComparison.OrdinalIgnoreCase))
        {
            return EnumerateFiles(exec, objectData, enumPropOverrides, state);
        }

        if (creationName.Contains("ForEachItemEnumerator", StringComparison.OrdinalIgnoreCase)
            || creationName.Contains("Foreach Item", StringComparison.OrdinalIgnoreCase))
        {
            return EnumerateStaticItems(objectData);
        }

        if (creationName.Contains("ForEachFromVarEnumerator", StringComparison.OrdinalIgnoreCase)
            || creationName.Contains("From Variable", StringComparison.OrdinalIgnoreCase))
        {
            return EnumerateFromVariable(exec, objectData, enumPropOverrides, scope, state);
        }

        if (creationName.Contains("ForEachADOEnumerator", StringComparison.OrdinalIgnoreCase)
            || creationName.Contains("ADO", StringComparison.OrdinalIgnoreCase))
        {
            return EnumerateAdoObject(exec, objectData, enumPropOverrides, scope, state);
        }

        throw new SsisEngineException(
            SsisEngineErrorCodes.UnsupportedTask,
            $"ForEach Loop '{exec.ObjectName}' uses unsupported enumerator '{creationName}'.");
    }

    private static List<object?[]> EnumerateFiles(
        DtsxExecutable exec,
        XElement? objectData,
        Dictionary<string, string> enumPropOverrides,
        SsisExecutionRuntimeState state)
    {
        var configEl = objectData?.Descendants().FirstOrDefault(e => e.Name.LocalName == "ForEachFileEnumeratorProperties")
            ?? objectData;

        var props = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (configEl is not null)
        {
            foreach (var p in configEl.Elements().Where(e => e.Name.LocalName == "FEFEProperty"))
            {
                foreach (var attr in p.Attributes())
                {
                    props[attr.Name.LocalName] = attr.Value;
                }
            }
            foreach (var attr in configEl.Attributes())
            {
                props[attr.Name.LocalName] = attr.Value;
            }
        }
        foreach (var pair in enumPropOverrides)
        {
            props[pair.Key] = pair.Value;
        }

        var rawDirectory = props.TryGetValue("Folder", out var folderVal) ? folderVal
            : props.TryGetValue("Directory", out var dirVal) ? dirVal : string.Empty;
        var fileSpec = props.TryGetValue("FileSpec", out var specVal) && !string.IsNullOrWhiteSpace(specVal) ? specVal.Trim() : "*.*";
        ValidateForEachFileSpec(fileSpec, exec.ObjectName);
        // SSIS property expressions address FileNameRetrieval, while the persisted attribute ends in Type.
        var retrieval = enumPropOverrides.GetValueOrDefault("FileNameRetrieval")
            ?? enumPropOverrides.GetValueOrDefault("FileNameRetrievalFormat")
            ?? props.GetValueOrDefault("FileNameRetrievalType")
            ?? props.GetValueOrDefault("FileNameRetrievalFormat");
        var format = int.TryParse(retrieval, out var f) ? f : 0;
        var recurse = props.TryGetValue("Recurse", out var recVal) && (recVal == "1" || recVal == "-1" || recVal.Equals("true", StringComparison.OrdinalIgnoreCase));

        if (string.IsNullOrWhiteSpace(rawDirectory))
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.TaskFailed,
                $"ForEach File Enumerator on '{exec.ObjectName}': directory is empty.");
        }

        var directory = state.ResolveSafeEnginePath(
            rawDirectory,
            $"ForEach File Enumerator '{exec.ObjectName}'",
            allowRoot: true);

        if (!Directory.Exists(directory))
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.TaskFailed,
                $"ForEach File Enumerator on '{exec.ObjectName}': directory '{directory}' does not exist.");
        }

        // M-39: Skip reparse points during recursion so Directory enumeration never traverses junctions/symlinks (e.g. to UNC shares).
        var enumOptions = new EnumerationOptions
        {
            RecurseSubdirectories = recurse,
            AttributesToSkip = FileAttributes.ReparsePoint,
            IgnoreInaccessible = false,
        };
        var files = Directory.GetFiles(directory, fileSpec, enumOptions);
        Array.Sort(files, StringComparer.OrdinalIgnoreCase);

        var rows = new List<object?[]>(files.Length);
        foreach (var file in files)
        {
            // Enforce both configured engine root containment AND strict containment within the enumerated directory.
            var safeFile = state.ResolveSafeEnginePath(file, $"ForEach File Enumerator '{exec.ObjectName}' file");
            try
            {
                safeFile = SsisPathGuard.ResolveContainedPath(directory, safeFile, allowRoot: false);
            }
            catch (SsisCoreException ex)
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.PathSecurityError,
                    $"ForEach File Enumerator '{exec.ObjectName}' file escapes configured directory: {ex.Message}",
                    ex);
            }
            var projected = format switch
            {
                1 => Path.GetFileName(safeFile),
                2 => Path.GetFileNameWithoutExtension(safeFile),
                _ => safeFile,
            };
            rows.Add([projected]);
        }
        return rows;
    }

    private static void ValidateForEachFileSpec(string fileSpec, string execName)
    {
        for (var i = 0; i < fileSpec.Length; i++)
        {
            var ch = fileSpec[i];
            if (char.IsControl(ch) || ch is '/' or '\\' or ':')
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.PathSecurityError,
                    $"ForEach File Enumerator '{execName}': FileSpec '{fileSpec}' contains illegal path separator or drive/control character.");
            }
        }
        if (fileSpec.Contains("..", StringComparison.Ordinal))
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.PathSecurityError,
                $"ForEach File Enumerator '{execName}': FileSpec '{fileSpec}' cannot contain parent directory traversal ('..').");
        }
    }

    private static List<object?[]> EnumerateStaticItems(XElement? objectData)
    {
        var rows = new List<object?[]>();
        if (objectData is null) return rows;

        foreach (var itemEl in objectData.Descendants().Where(e => e.Name.LocalName == "FEIEItem"))
        {
            var vals = itemEl.Elements().Where(e => e.Name.LocalName == "FEIEItemValue").ToList();
            var row = new object?[vals.Count];
            for (var i = 0; i < vals.Count; i++)
            {
                var rawVal = vals[i].Attribute("Value")?.Value ?? string.Empty;
                var typeAttr = vals[i].Attribute("Type")?.Value;
                if (int.TryParse(typeAttr, NumberStyles.Integer, CultureInfo.InvariantCulture, out var vt))
                {
                    var dt = SsisDataType.FromDtsxVariableTypeCode(vt);
                    row[i] = SsisValue.TryParseDesignValue(rawVal, dt, out var parsed) ? parsed.RawValue : rawVal;
                }
                else
                {
                    row[i] = rawVal;
                }
            }
            rows.Add(row);
        }
        return rows;
    }

    private static List<object?[]> EnumerateFromVariable(
        DtsxExecutable exec,
        XElement? objectData,
        Dictionary<string, string> enumPropOverrides,
        SsisVariableScope scope,
        SsisExecutionRuntimeState state)
    {
        var varName = enumPropOverrides.TryGetValue("VariableName", out var ov) ? ov : null;
        if (string.IsNullOrWhiteSpace(varName) && objectData is not null)
        {
            var el = objectData.Descendants().FirstOrDefault(e => e.Attribute("VariableName") is not null);
            varName = el?.Attribute("VariableName")?.Value;
        }
        if (string.IsNullOrWhiteSpace(varName))
        {
            throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"ForEach From Variable Enumerator on '{exec.ObjectName}' is missing VariableName.");
        }

        var raw = state.GetVariableValue(scope, varName);
        var rows = new List<object?[]>();
        if (raw is null) return rows;

        if (raw is string strVal)
        {
            rows.Add([strVal]);
            return rows;
        }
        if (raw is IEnumerable enumerable)
        {
            foreach (var item in enumerable)
            {
                rows.Add([item]);
            }
            return rows;
        }

        rows.Add([raw]);
        return rows;
    }

    private static List<object?[]> EnumerateAdoObject(
        DtsxExecutable exec,
        XElement? objectData,
        Dictionary<string, string> enumPropOverrides,
        SsisVariableScope scope,
        SsisExecutionRuntimeState state)
    {
        var varName = enumPropOverrides.TryGetValue("DataObjectVariable", out var ov) ? ov : null;
        var mode = enumPropOverrides.GetValueOrDefault("Type");

        if (objectData is not null)
        {
            var adoEl = objectData.Descendants().FirstOrDefault(e => e.Name.LocalName == "FEEADO")
                ?? objectData.Descendants().FirstOrDefault(e => e.Attribute("VarName") is not null);
            if (adoEl is not null)
            {
                varName ??= adoEl.Attribute("VarName")?.Value;
                mode ??= adoEl.Attribute("EnumType")?.Value;
            }
        }

        if (string.IsNullOrWhiteSpace(varName))
        {
            throw new SsisEngineException(SsisEngineErrorCodes.TaskFailed, $"ForEach ADO Enumerator on '{exec.ObjectName}' is missing VarName.");
        }

        var raw = state.GetVariableValue(scope, varName);
        var rows = new List<object?[]>();
        if (raw is null) return rows;

        if (raw is DataTable table)
        {
            foreach (DataRow dr in table.Rows)
            {
                rows.Add(ExtractDataRowValues(dr));
            }
            return rows;
        }

        if (raw is DataSet ds)
        {
            // Type expressions use the native enum ordinal. Older Varia packages used longer XML names.
            mode ??= "EnumerateRowsInFirstTable";
            if (mode == "0" || mode.Equals("EnumerateTables", StringComparison.OrdinalIgnoreCase)
                || (mode.Contains("AllTables", StringComparison.OrdinalIgnoreCase) && !mode.Contains("Rows", StringComparison.OrdinalIgnoreCase)))
            {
                foreach (DataTable t in ds.Tables)
                {
                    rows.Add([t]);
                }
                return rows;
            }

            if (mode == "1" || mode.Equals("EnumerateAllRows", StringComparison.OrdinalIgnoreCase)
                || mode.Contains("RowsInAllTables", StringComparison.OrdinalIgnoreCase))
            {
                foreach (DataTable t in ds.Tables)
                {
                    foreach (DataRow dr in t.Rows)
                    {
                        rows.Add(ExtractDataRowValues(dr));
                    }
                }
                return rows;
            }

            if (ds.Tables.Count > 0)
            {
                foreach (DataRow dr in ds.Tables[0].Rows)
                {
                    rows.Add(ExtractDataRowValues(dr));
                }
            }
            return rows;
        }

        throw new SsisEngineException(
            SsisEngineErrorCodes.TaskFailed,
            $"ForEach ADO Enumerator variable '{varName}' must contain a DataTable or DataSet (got '{raw.GetType().Name}').");
    }

    private static object?[] ExtractDataRowValues(DataRow row)
    {
        var arr = new object?[row.ItemArray.Length];
        for (var i = 0; i < arr.Length; i++)
        {
            arr[i] = row.ItemArray[i] == DBNull.Value ? null : row.ItemArray[i];
        }
        return arr;
    }

    private static List<(int ValueIndex, string VariableName)> ParseForEachVariableMappings(DtsxExecutable exec)
    {
        var result = new List<(int, string)>();
        var container = exec.UnknownElements.FirstOrDefault(e => e.Name.LocalName == "ForEachVariableMappings");
        if (container is null) return result;

        foreach (var mapping in container.Elements().Where(e => e.Name.LocalName == "ForEachVariableMapping"))
        {
            var varName = mapping.Attribute(SsisNamespaces.Dts + "VariableName")?.Value
                ?? mapping.Attribute("VariableName")?.Value;
            var idxRaw = mapping.Attribute(SsisNamespaces.Dts + "ValueIndex")?.Value
                ?? mapping.Attribute("ValueIndex")?.Value;
            if (!string.IsNullOrWhiteSpace(varName)
                && int.TryParse(idxRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var idx))
            {
                result.Add((idx, varName));
            }
        }
        return result;
    }

    private async Task FireEventHandlersAsync(
        string eventName,
        string sourceName,
        string sourceId,
        int errorCode,
        string errorDescription,
        IReadOnlyList<AncestorFrame> ancestors,
        SsisExecutionRuntimeState state,
        IReadOnlyList<ISsisTaskRunner> runners,
        CancellationToken cancellationToken)
    {
        if (state.Package.DisableEventHandlers)
        {
            return;
        }

        // Bubble from innermost executable up to Package until System::Propagate is false.
        for (var i = ancestors.Count - 1; i >= 0; i--)
        {
            var frame = ancestors[i];
            var handler = frame.EventHandlers.FirstOrDefault(h =>
                !h.Disabled && h.EventName.Equals(eventName, StringComparison.OrdinalIgnoreCase));
            if (handler is null)
            {
                continue;
            }

            var handlerScope = state.CreateChildScope($"{frame.ObjectName}.{eventName}", frame.Scope, handler.Variables);

            // Seed System::Propagate if the handler didn't explicitly define its own System::Propagate override.
            if (!handlerScope.TryGetLocal("System::Propagate", out _))
            {
                handlerScope.Define(new SsisRuntimeVariable
                {
                    Namespace = "System",
                    Name = "Propagate",
                    DataType = SsisDataType.Bool,
                    Value = true,
                    ReadOnly = false,
                });
            }

            handlerScope.Define(new SsisRuntimeVariable
            {
                Namespace = "System",
                Name = "SourceName",
                DataType = SsisDataType.Wstr(260),
                Value = sourceName,
                ReadOnly = true,
            });
            handlerScope.Define(new SsisRuntimeVariable
            {
                Namespace = "System",
                Name = "SourceID",
                DataType = SsisDataType.Wstr(64),
                Value = sourceId,
                ReadOnly = true,
            });
            handlerScope.Define(new SsisRuntimeVariable
            {
                Namespace = "System",
                Name = "ErrorCode",
                DataType = SsisDataType.I4,
                Value = errorCode,
                ReadOnly = true,
            });
            handlerScope.Define(new SsisRuntimeVariable
            {
                Namespace = "System",
                Name = "ErrorDescription",
                DataType = SsisDataType.Wstr(1024),
                Value = errorDescription,
                ReadOnly = true,
            });

            // No node is recorded for the handler itself, so in a child package its tasks belong to that package: under a node
            // that is not there they would look like the caller's.
            var handlerNodeId = state.Telemetry.IsChildPackage
                ? ResolveNodeId(state.Package.DtsId, state.Package.RefId, state.Package.ObjectName)
                : ResolveNodeId(handler.DtsId, handler.RefId, $"{frame.ObjectName}:{eventName}");
            if (handler.Executables.Count > 0)
            {
                // Execute handler body without re-entering the same event handler recursively.
                var handlerAncestors = ancestors.Take(i).ToList();
                await ExecuteDagAsync(
                    containerName: $"{frame.ObjectName}.{eventName}",
                    containerNodeId: handlerNodeId,
                    executables: handler.Executables,
                    constraints: handler.PrecedenceConstraints,
                    scope: handlerScope,
                    ancestors: handlerAncestors,
                    maxConcurrentExecutables: 1,
                    maximumErrorCount: 1,
                    state: state,
                    runners: runners,
                    cancellationToken: cancellationToken).ConfigureAwait(false);
            }

            // Check System::Propagate after handler execution (evaluating EvaluateAsExpression if configured):
            // false stops bubbling to parent containers!
            if (handlerScope.TryGetLocal("System::Propagate", out _)
                && state.TryGetVariableValue(handlerScope, "System::Propagate", out var propVal)
                && propVal is bool shouldPropagate
                && !shouldPropagate)
            {
                break;
            }
        }
    }

    private async Task TryFireErrorHandlersSafeAsync(
        string sourceName,
        string sourceId,
        int errorCode,
        string errorDescription,
        IReadOnlyList<AncestorFrame> ancestors,
        SsisExecutionRuntimeState state,
        IReadOnlyList<ISsisTaskRunner> runners)
    {
        try
        {
            await FireEventHandlersAsync("OnError", sourceName, sourceId, errorCode, errorDescription, ancestors, state, runners, CancellationToken.None).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            state.Telemetry.EmitLog("error", sourceName, $"OnError event handler failed: {ex.Message}");
        }
    }

    private static NodeReadiness EvaluateIncomingReadiness(
        int nodeIndex,
        List<DtsxPrecedenceConstraint> incomingConstraints,
        List<int> sourceIndices,
        bool?[] edgeEvalCache,
        ConcurrentDictionary<int, ExecutableOutcome> outcomes,
        SsisVariableScope scope,
        SsisExecutionRuntimeState state)
    {
        if (incomingConstraints.Count == 0)
        {
            return NodeReadiness.Ready;
        }

        // SSIS mixed AND/OR precedence semantics:
        //   (hasAndGroup && allAndSatisfied) || (hasOrGroup && anyOrSatisfied)
        var hasAndGroup = false;
        var hasOrGroup = false;
        var andFailed = false;
        var andWaiting = false;
        var orSatisfied = false;
        var orWaiting = false;

        for (var i = 0; i < incomingConstraints.Count; i++)
        {
            var c = incomingConstraints[i];
            // SSIS omits LogicalAnd for OR constraints. Only an explicit True joins the AND group.
            var isAnd = c.LogicalAnd == true;
            if (isAnd) hasAndGroup = true;
            else hasOrGroup = true;

            var srcIdx = sourceIndices[i];
            bool satisfied;
            if (edgeEvalCache[i].HasValue)
            {
                satisfied = edgeEvalCache[i]!.Value;
            }
            else
            {
                if (!outcomes.TryGetValue(srcIdx, out var srcOutcome))
                {
                    if (isAnd) andWaiting = true;
                    else orWaiting = true;
                    continue;
                }

                satisfied = !srcOutcome.Skipped && EvaluateConstraint(c, srcOutcome, scope, state);
                edgeEvalCache[i] = satisfied;
            }
            if (isAnd)
            {
                if (!satisfied)
                {
                    andFailed = true;
                }
            }
            else if (satisfied)
            {
                orSatisfied = true;
            }
        }

        var andState = !hasAndGroup
            ? NodeReadiness.Unsatisfied
            : andFailed
                ? NodeReadiness.Unsatisfied
                : andWaiting
                    ? NodeReadiness.Waiting
                    : NodeReadiness.Ready;

        var orState = !hasOrGroup
            ? NodeReadiness.Unsatisfied
            : orSatisfied
                ? NodeReadiness.Ready
                : orWaiting
                    ? NodeReadiness.Waiting
                    : NodeReadiness.Unsatisfied;

        if ((hasAndGroup && andState == NodeReadiness.Ready) || (hasOrGroup && orState == NodeReadiness.Ready))
        {
            return NodeReadiness.Ready;
        }
        if ((hasAndGroup && andState == NodeReadiness.Waiting) || (hasOrGroup && orState == NodeReadiness.Waiting))
        {
            return NodeReadiness.Waiting;
        }
        return NodeReadiness.Unsatisfied;
    }

    private static bool EvaluateConstraint(
        DtsxPrecedenceConstraint constraint,
        ExecutableOutcome sourceOutcome,
        SsisVariableScope scope,
        SsisExecutionRuntimeState state)
    {
        // DTSExecResult constraint Value: 0 = Success (default), 1 = Failure, 2 = Completion.
        var constraintValue = constraint.Value ?? 0;
        var constraintMet = constraintValue switch
        {
            0 => sourceOutcome.Status == SsisExecutionStatus.Succeeded,
            1 => sourceOutcome.Status == SsisExecutionStatus.Failed,
            2 => sourceOutcome.Status is SsisExecutionStatus.Succeeded or SsisExecutionStatus.Failed,
            _ => sourceOutcome.Status == SsisExecutionStatus.Succeeded,
        };

        // DTSPrecedenceEvalOp: 1 = Expression, 2 = Constraint (default), 3 = ExpressionAndConstraint, 4 = ExpressionOrConstraint.
        var evalOp = constraint.EvalOp ?? (string.IsNullOrWhiteSpace(constraint.Expression) ? 2 : 3);

        if (evalOp == 2)
        {
            return constraintMet;
        }

        var exprMet = false;
        if (!string.IsNullOrWhiteSpace(constraint.Expression))
        {
            var eval = state.EvaluateExpression(constraint.Expression, scope, allowAssignment: false);
            if (!eval.Valid || eval.Value is null)
            {
                var err = eval.Diagnostics.FirstOrDefault(d => d.Severity == SsisExpressionDiagnosticSeverity.Error)?.Message
                    ?? "Precedence constraint expression failed.";
                throw new SsisEngineException(SsisEngineErrorCodes.ExpressionError, $"Precedence constraint '{constraint.ObjectName}' expression error: {err}");
            }
            if (!eval.Value.Value.DataType.IsBoolean)
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.ExpressionError,
                    $"Precedence constraint '{constraint.ObjectName}' expression must evaluate to DT_BOOL (got {eval.Value.Value.DataType.ToSsisString()}).");
            }
            exprMet = eval.Value.Value.RawValue is bool b && b;
        }

        return evalOp switch
        {
            1 => exprMet,
            3 => constraintMet && exprMet,
            4 => constraintMet || exprMet,
            _ => constraintMet,
        };
    }

    internal static string PreparePackageXml(string xml, string? password)
    {
        var doc = SsisXml.Parse(xml, SsisXmlLimits.LargePackage);
        var root = doc.Root ?? throw new SsisEngineException(SsisEngineErrorCodes.InvalidPackage, "Package XML is empty.");

        if (root.Name.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase))
        {
            if (string.IsNullOrEmpty(password))
            {
                throw new SsisEngineException(SsisEngineErrorCodes.UnsupportedProtectionLevel, "Package is password-encrypted; supply PackagePassword to execute.");
            }
            return SsisPasswordCryptoProvider.LargePackageInstance.DecryptPackageXml(xml, password);
        }

        var protAttr = root.Attribute(SsisNamespaces.Dts + "ProtectionLevel")?.Value;
        if (SsisEnumParsing.TryParseProtectionLevel(protAttr, out var prot))
        {
            if (prot is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.UnsupportedProtectionLevel,
                    $"ProtectionLevel '{prot}' (DPAPI UserKey) is unsupported. Re-save as EncryptSensitiveWithPassword or DontSaveSensitive.");
            }
            if (prot is SsisProtectionLevel.EncryptSensitiveWithPassword or SsisProtectionLevel.EncryptAllWithPassword
                && !string.IsNullOrEmpty(password))
            {
                return SsisPasswordCryptoProvider.LargePackageInstance.DecryptPackageXml(xml, password);
            }
        }

        return xml;
    }

    /// <summary>
    /// Decrypts a password-protected <c>.ispac</c> archive or reads an unencrypted (<c>DontSaveSensitive</c> /
    /// <c>ServerStorage</c>) <c>.ispac</c> archive when <paramref name="password"/> is null or empty.
    /// Fails closed if <paramref name="password"/> is empty and any archive entry contains
    /// <c>&lt;EncryptedData&gt;</c>, <c>SSIS:Salt</c>, <c>SSIS:IV</c>, or DPAPI UserKey protection markers.
    /// </summary>
    public static SsisDecryptedIspac DecryptOrReadIspac(Stream ispacStream, string? password)
    {
        ArgumentNullException.ThrowIfNull(ispacStream);
        if (!string.IsNullOrEmpty(password))
        {
            return SsisPasswordCryptoProvider.LargePackageInstance.DecryptIspac(ispacStream, password);
        }

        const int maxEntries = 512;
        const long maxEntryBytes = 64L * 1024 * 1024;
        const long maxTotalBytes = 128L * 1024 * 1024;

        try
        {
            using var archive = new ZipArchive(ispacStream, ZipArchiveMode.Read, leaveOpen: true);
            if (archive.Entries.Count > maxEntries)
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, $"SSIS .ispac archive exceeds the maximum allowed entry count ({maxEntries}).");
            }

            string? manifestXml = null;
            string? projectParamsXml = null;
            var conmgrs = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            var packages = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            long totalReadAcrossArchive = 0;

            foreach (var entry in archive.Entries)
            {
                var rawNormalized = entry.FullName.Replace('\\', '/');
                if (rawNormalized.EndsWith('/')) continue;

                var name = ValidateAndNormalizeUnencryptedIspacEntryName(entry.FullName);
                if (name.Equals("[Content_Types].xml", StringComparison.OrdinalIgnoreCase)
                    || name.StartsWith("_rels/", StringComparison.OrdinalIgnoreCase)
                    || name.StartsWith("docProps/", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }

                var isManifest = name.Equals("@Project.manifest", StringComparison.OrdinalIgnoreCase);
                var isParams = name.Equals("Project.params", StringComparison.OrdinalIgnoreCase);
                var isConmgr = name.EndsWith(".conmgr", StringComparison.OrdinalIgnoreCase);
                var isPackage = name.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase);
                if (!isManifest && !isParams && !isConmgr && !isPackage)
                {
                    continue;
                }

                var content = ReadBoundedIspacEntryText(entry, maxEntryBytes, maxTotalBytes, ref totalReadAcrossArchive);
                EnsureUnencryptedIspacEntryFailClosed(content, name, maxEntryBytes);

                if (isManifest)
                {
                    if (manifestXml is not null)
                        throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "SSIS .ispac archive contains duplicate @Project.manifest entries.");
                    manifestXml = content;
                }
                else if (isParams)
                {
                    if (projectParamsXml is not null)
                        throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "SSIS .ispac archive contains duplicate Project.params entries.");
                    projectParamsXml = content;
                }
                else if (isConmgr)
                {
                    if (!conmgrs.TryAdd(name, content))
                        throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "SSIS .ispac archive contains duplicate connection manager entries.");
                }
                else if (isPackage)
                {
                    if (!packages.TryAdd(name, content))
                        throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "SSIS .ispac archive contains duplicate package entries.");
                }
            }

            if (manifestXml is null)
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "SSIS .ispac archive is missing @Project.manifest.");
            }

            return new SsisDecryptedIspac(manifestXml, projectParamsXml, conmgrs, packages);
        }
        catch (InvalidDataException)
        {
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "SSIS .ispac archive is not a valid ZIP package.");
        }
    }

    private static string ValidateAndNormalizeUnencryptedIspacEntryName(string rawName)
    {
        if (string.IsNullOrWhiteSpace(rawName) || rawName.Length > 260)
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "SSIS .ispac archive contains an invalid entry name.");

        var normalized = rawName.Replace('\\', '/');
        if (normalized.Contains('\0') || normalized.StartsWith('/') || normalized.Contains(':'))
            throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "SSIS .ispac archive contains an unsafe entry path.");

        var segments = normalized.Split('/');
        foreach (var seg in segments)
        {
            if (seg == "..")
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "SSIS .ispac archive contains a path traversal segment.");
        }

        return normalized;
    }

    private static string ReadBoundedIspacEntryText(
        ZipArchiveEntry entry,
        long maxEntryBytes,
        long maxTotalBytes,
        ref long totalRead)
    {
        using var stream = entry.Open();
        using var ms = new MemoryStream();
        var buf = new byte[16 * 1024];
        long entryRead = 0;
        int n;
        while ((n = stream.Read(buf, 0, buf.Length)) > 0)
        {
            entryRead += n;
            totalRead += n;
            if (entryRead > maxEntryBytes || totalRead > maxTotalBytes)
            {
                throw new SsisCoreException(SsisErrorCodes.InvalidFormat, "SSIS .ispac archive exceeds the maximum uncompressed size limit.");
            }
            ms.Write(buf, 0, n);
        }

        var text = Encoding.UTF8.GetString(ms.GetBuffer(), 0, (int)ms.Length);
        if (text.Length > 0 && text[0] == '\uFEFF') text = text[1..];
        return text;
    }

    private static void EnsureUnencryptedIspacEntryFailClosed(string xml, string entryName, long maxEntryBytes)
    {
        if (string.IsNullOrWhiteSpace(xml)) return;

        var doc = SsisXml.Parse(xml, new SsisXmlLimits(MaxCharacters: maxEntryBytes));
        var root = doc.Root;
        if (root is null) return;

        var protAttr = root.Attributes().FirstOrDefault(a =>
            a.Name.LocalName.Equals("ProtectionLevel", StringComparison.OrdinalIgnoreCase))?.Value;
        if (SsisEnumParsing.TryParseProtectionLevel(protAttr, out var prot)
            && prot is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.UnsupportedProtectionLevel,
                $"SSIS .ispac entry '{entryName}' uses ProtectionLevel '{prot}' (DPAPI UserKey), which is unsupported.");
        }

        foreach (var el in doc.Descendants())
        {
            if (el.Name.LocalName.Equals("Property", StringComparison.OrdinalIgnoreCase))
            {
                var propName = el.Attributes().FirstOrDefault(a =>
                    a.Name.LocalName.Equals("Name", StringComparison.OrdinalIgnoreCase))?.Value;
                if (string.Equals(propName, "ProtectionLevel", StringComparison.OrdinalIgnoreCase)
                    && SsisEnumParsing.TryParseProtectionLevel(el.Value.Trim(), out var elemProt)
                    && elemProt is SsisProtectionLevel.EncryptSensitiveWithUserKey or SsisProtectionLevel.EncryptAllWithUserKey)
                {
                    throw new SsisEngineException(
                        SsisEngineErrorCodes.UnsupportedProtectionLevel,
                        $"SSIS .ispac entry '{entryName}' uses ProtectionLevel '{elemProt}' (DPAPI UserKey), which is unsupported.");
                }
            }

            var hasSalt = el.Attributes().Any(a => a.Name.LocalName.Equals("Salt", StringComparison.OrdinalIgnoreCase) && !string.IsNullOrEmpty(a.Value));
            var hasIv = el.Attributes().Any(a => a.Name.LocalName.Equals("IV", StringComparison.OrdinalIgnoreCase) && !string.IsNullOrEmpty(a.Value));

            if (el.Name.LocalName.Equals("EncryptedData", StringComparison.OrdinalIgnoreCase))
            {
                if (!hasSalt && !hasIv && prot is not (SsisProtectionLevel.EncryptSensitiveWithPassword or SsisProtectionLevel.EncryptAllWithPassword))
                {
                    throw new SsisEngineException(
                        SsisEngineErrorCodes.UnsupportedProtectionLevel,
                        $"SSIS .ispac entry '{entryName}' contains DPAPI UserKey encrypted elements, which are unsupported.");
                }
                throw new SsisEngineException(
                    SsisEngineErrorCodes.UnsupportedProtectionLevel,
                    $"SSIS .ispac entry '{entryName}' is encrypted and requires a password.");
            }

            if (hasSalt || hasIv)
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.UnsupportedProtectionLevel,
                    $"SSIS .ispac entry '{entryName}' contains encrypted metadata (Salt/IV) and requires a password.");
            }
        }
    }

    private static List<ISsisTaskRunner> BuildTaskRunners(SsisExecutionOptions options)
    {
        var list = new List<ISsisTaskRunner>();
        if (options.CustomTaskRunners is not null)
        {
            list.AddRange(options.CustomTaskRunners);
        }
        list.Add(new DataFlowTaskRunner());
        list.Add(new ExecuteSqlTaskRunner());
        list.Add(new ExpressionTaskRunner());
        list.Add(new FileSystemTaskRunner());
        list.Add(new ExecuteProcessTaskRunner());
        list.Add(new ExecutePackageTaskRunner());
        list.Add(new SendMailTaskRunner());
        list.Add(new FtpTaskRunner());
        list.Add(new TierBScriptTaskRunner());
        if (options.PluginStore is not null)
        {
            list.Add(new ManagedDtsFacadeTaskRunner(options.PluginStore));
        }
        return list;
    }

    private static async Task<ExecutableOutcome> RunWithSemaphoreAsync(
        SemaphoreSlim gate,
        Func<Task<ExecutableOutcome>> work,
        CancellationToken ct)
    {
        await gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            return await work().ConfigureAwait(false);
        }
        finally
        {
            gate.Release();
        }
    }

    private static void RegisterLookupKey(Dictionary<string, int> map, string? key, int index)
    {
        if (!string.IsNullOrWhiteSpace(key))
        {
            map.TryAdd(key.Trim(), index);
        }
    }

    private static bool TryResolveExecutableIndex(Dictionary<string, int> map, string? rawRef, out int index)
    {
        index = -1;
        if (string.IsNullOrWhiteSpace(rawRef)) return false;
        var trimmed = rawRef.Trim();
        if (map.TryGetValue(trimmed, out index)) return true;
        if (map.TryGetValue(trimmed.Trim('{', '}'), out index)) return true;

        // Handle relative suffix matches like "Package\TaskA" vs "TaskA".
        var lastSlash = trimmed.LastIndexOf('\\');
        if (lastSlash >= 0 && lastSlash + 1 < trimmed.Length && map.TryGetValue(trimmed[(lastSlash + 1)..], out index))
        {
            return true;
        }
        return false;
    }

    private static bool IsSequenceContainer(DtsxExecutable exec) =>
        MatchesType(exec, "STOCK:SEQUENCE") || MatchesType(exec, "Microsoft.Sequence");

    private static bool IsForLoopContainer(DtsxExecutable exec) =>
        MatchesType(exec, "STOCK:FORLOOP") || MatchesType(exec, "Microsoft.ForLoop");

    private static bool IsForEachLoopContainer(DtsxExecutable exec) =>
        MatchesType(exec, "STOCK:FOREACHLOOP") || MatchesType(exec, "Microsoft.ForEachLoop");

    private static bool MatchesType(DtsxExecutable exec, string expected) =>
        string.Equals(exec.CreationName, expected, StringComparison.OrdinalIgnoreCase)
        || string.Equals(exec.ExecutableType, expected, StringComparison.OrdinalIgnoreCase);

    private static string ClassifyExecutableKind(DtsxExecutable exec)
    {
        if (IsSequenceContainer(exec)) return "Sequence";
        if (IsForLoopContainer(exec)) return "ForLoop";
        if (IsForEachLoopContainer(exec)) return "ForEachLoop";
        if (exec.DataFlow is not null || MatchesType(exec, "Microsoft.Pipeline")) return "DataFlow";
        if (ExecutePackageTaskRunner.IsExecutePackageTask(exec)) return "ExecutePackage";
        return "Task";
    }

    private static string ResolveNodeId(string? dtsId, string? refId, string objectName) =>
        !string.IsNullOrWhiteSpace(refId) ? refId.Trim()
        : !string.IsNullOrWhiteSpace(dtsId) ? dtsId.Trim()
        : objectName;

    private static string StatusToWire(SsisExecutionStatus status) => status switch
    {
        SsisExecutionStatus.Succeeded => "succeeded",
        SsisExecutionStatus.Cancelled => "cancelled",
        _ => "failed",
    };

    private static int ReadMaxErrorCount(
        IReadOnlyDictionary<string, SsisValue>? overrides,
        IReadOnlyDictionary<XName, string> unknownAttrs,
        int defaultValue)
    {
        if (overrides is not null)
        {
            if (overrides.TryGetValue("MaximumErrorCount", out var ov) && !ov.IsNull
                && TryConvertNonNegativeInt(ov.RawValue, out var parsedOv))
            {
                return parsedOv;
            }
            if (overrides.TryGetValue("MaxErrorCount", out var ovAlias) && !ovAlias.IsNull
                && TryConvertNonNegativeInt(ovAlias.RawValue, out var parsedAlias))
            {
                return parsedAlias;
            }
        }
        if (TryGetUnknownAttribute(unknownAttrs, "MaxErrorCount", out var rawMax)
            && int.TryParse(rawMax, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsedMax)
            && parsedMax >= 0)
        {
            return parsedMax;
        }
        if (TryGetUnknownAttribute(unknownAttrs, "MaximumErrorCount", out var rawMaximum)
            && int.TryParse(rawMaximum, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsedMaximum)
            && parsedMaximum >= 0)
        {
            return parsedMaximum;
        }
        return defaultValue;
    }

    private static bool TryConvertNonNegativeInt(object? rawValue, out int value)
    {
        value = 0;
        if (rawValue is null) return false;
        try
        {
            var converted = Convert.ToInt32(rawValue, CultureInfo.InvariantCulture);
            if (converted < 0) return false;
            value = converted;
            return true;
        }
        catch
        {
            return false;
        }
    }

    private static int ReadIntProperty(
        IReadOnlyDictionary<string, SsisValue>? propOverrides,
        IReadOnlyDictionary<XName, string> unknownAttrs,
        string name,
        int defaultValue)
    {
        if (propOverrides is not null && propOverrides.TryGetValue(name, out var sv) && !sv.IsNull)
        {
            try { return Convert.ToInt32(sv.RawValue, CultureInfo.InvariantCulture); } catch { }
        }
        if (TryGetUnknownAttribute(unknownAttrs, name, out var raw)
            && int.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed))
        {
            return parsed;
        }
        return defaultValue;
    }

    private static bool TryReadBoolPropertyOverride(
        IReadOnlyDictionary<string, SsisValue>? propOverrides,
        string name,
        out bool value)
    {
        if (propOverrides is not null && propOverrides.TryGetValue(name, out var sv) && !sv.IsNull)
        {
            if (sv.RawValue is bool b)
            {
                value = b;
                return true;
            }
            var s = sv.FormatDisplay();
            if (bool.TryParse(s, out var pb))
            {
                value = pb;
                return true;
            }
            if (s is "1" or "-1")
            {
                value = true;
                return true;
            }
            if (s == "0")
            {
                value = false;
                return true;
            }
        }
        value = false;
        return false;
    }

    private static bool ReadBoolProperty(
        IReadOnlyDictionary<string, SsisValue>? propOverrides,
        IReadOnlyDictionary<XName, string> unknownAttrs,
        string name,
        bool defaultValue)
    {
        if (TryReadBoolPropertyOverride(propOverrides, name, out var overrideVal))
        {
            return overrideVal;
        }
        if (TryGetUnknownAttribute(unknownAttrs, name, out var raw))
        {
            if (bool.TryParse(raw, out var pb)) return pb;
            if (raw == "1" || raw == "-1") return true;
            if (raw == "0") return false;
        }
        return defaultValue;
    }

    private static void EnsureTransactionOptionSupported(
        IReadOnlyDictionary<string, SsisValue>? propOverrides,
        IReadOnlyDictionary<XName, string> unknownAttrs,
        string targetLabel)
    {
        if (IsTransactionOptionRequired(propOverrides, unknownAttrs))
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.UnsupportedTask,
                $"{targetLabel} sets TransactionOption=Required (MSDTC), which is not supported by cross-platform Varia.Ssis.Engine. Execute on a Windows SSIS host or set TransactionOption to Supported/NotSupported.");
        }
    }

    private static bool IsTransactionOptionRequired(
        IReadOnlyDictionary<string, SsisValue>? propOverrides,
        IReadOnlyDictionary<XName, string> unknownAttrs)
    {
        var raw = ReadStringProperty(propOverrides, unknownAttrs, "TransactionOption");
        if (string.IsNullOrWhiteSpace(raw)) return false;
        var trimmed = raw.Trim();
        // SSIS DTSTransactionOption: 0 = NotSupported, 1 = Supported, 2 = Required.
        return trimmed.Equals("Required", StringComparison.OrdinalIgnoreCase)
            || string.Equals(trimmed, "2", StringComparison.Ordinal);
    }

    private static int ReadForceExecutionResult(
        IReadOnlyDictionary<string, SsisValue>? propOverrides,
        IReadOnlyDictionary<XName, string> unknownAttrs)
    {
        var raw = ReadStringProperty(propOverrides, unknownAttrs, "ForceExecutionResult");
        if (string.IsNullOrWhiteSpace(raw)) return -1;
        var trimmed = raw.Trim();
        if (int.TryParse(trimmed, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed))
        {
            return parsed;
        }
        return trimmed.ToUpperInvariant() switch
        {
            "SUCCESS" => 0,
            "FAILURE" => 1,
            "COMPLETION" => 2,
            _ => -1,
        };
    }

    private static string? ReadStringProperty(
        IReadOnlyDictionary<string, SsisValue>? propOverrides,
        IReadOnlyDictionary<XName, string> unknownAttrs,
        string name)
    {
        if (propOverrides is not null && propOverrides.TryGetValue(name, out var sv) && !sv.IsNull)
        {
            return sv.FormatDisplay();
        }
        return TryGetUnknownAttribute(unknownAttrs, name, out var raw) ? raw : null;
    }

    private static bool TryGetUnknownAttribute(IReadOnlyDictionary<XName, string> attrs, string localName, out string value)
    {
        foreach (var pair in attrs)
        {
            if (pair.Key.LocalName.Equals(localName, StringComparison.OrdinalIgnoreCase))
            {
                value = pair.Value;
                return true;
            }
        }
        value = string.Empty;
        return false;
    }

    internal sealed record AncestorFrame(
        string NodeId,
        string DtsId,
        string ObjectName,
        IReadOnlyList<DtsxEventHandler> EventHandlers,
        SsisVariableScope Scope);

    internal sealed record ContainerOutcome(
        SsisExecutionStatus Status,
        int ErrorCount,
        string? ErrorMessage,
        bool FailParentTriggered = false);

    private sealed record ExecutableOutcome(
        SsisExecutionStatus Status,
        bool Skipped,
        bool Disabled,
        bool FailParentOnFailure,
        bool FailPackageOnFailure,
        string? ErrorMessage);

    private enum NodeReadiness
    {
        Waiting,
        Ready,
        Unsatisfied,
    }
}
