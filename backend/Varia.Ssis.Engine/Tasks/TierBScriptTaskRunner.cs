using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.Loader;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Plugins;
using Varia.Ssis.Core.Portability;
using Varia.Ssis.Core.Scripts;
using Varia.Ssis.Engine.Plugins;
using Varia.Ssis.ScriptSdk;

namespace Varia.Ssis.Engine.Tasks;

/// <summary>
/// Collectible <see cref="AssemblyLoadContext"/> for executing compiled Tier B <c>.NET</c>
/// <see cref="VariaScriptTask"/> assemblies in-process while preserving <see cref="AssemblyLoadContext.Default"/>
/// type identity for <c>Varia.Ssis.ScriptSdk</c> (NEVER loading a duplicate copy of <c>Varia.Ssis.ScriptSdk</c>).
/// </summary>
internal sealed class TierBScriptLoadContext : AssemblyLoadContext
{
    private static readonly string ScriptSdkAssemblyName = typeof(VariaScriptTask).Assembly.GetName().Name ?? "Varia.Ssis.ScriptSdk";

    private readonly AssemblyDependencyResolver _resolver;

    public TierBScriptLoadContext(string name, string pluginAssemblyPath)
        : base(name, isCollectible: true)
    {
        _resolver = new AssemblyDependencyResolver(pluginAssemblyPath);
    }

    protected override Assembly? Load(AssemblyName assemblyName)
    {
        // CRITICAL: Always delegate Varia.Ssis.ScriptSdk to AssemblyLoadContext.Default so VariaScriptTask,
        // SsisTaskContext, SsisVariableBag, and ScriptTaskResult maintain exact runtime type identity!
        if (string.Equals(assemblyName.Name, ScriptSdkAssemblyName, StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }

        var assemblyPath = _resolver.ResolveAssemblyToPath(assemblyName);
        if (assemblyPath is not null)
        {
            return LoadFromAssemblyPath(assemblyPath);
        }

        return null;
    }

    protected override IntPtr LoadUnmanagedDll(string unmanagedDllName)
    {
        var libraryPath = _resolver.ResolveUnmanagedDllToPath(unmanagedDllName);
        return libraryPath is not null ? LoadUnmanagedDllFromPath(libraryPath) : IntPtr.Zero;
    }
}

public sealed record TierBScriptUnloadResult(
    SsisTaskExecutionOutcome Outcome,
    WeakReference LoadContextWeakRef);

/// <summary>
/// Executes compiled Tier B <c>.NET</c> <see cref="VariaScriptTask"/> assemblies in-process via a collectible
/// <see cref="TierBScriptLoadContext"/>, marshaling <see cref="SsisVariableBag"/>, <see cref="BufferedSsisEventSink"/>,
/// and <see cref="SsisConnectionDescriptor"/>s, syncing <see cref="SsisVariableBag.ModifiedValues"/> back to runtime
/// SSIS variables on completion, enforcing stop-grace cancellation, and unloading the ALC cleanly.
/// </summary>
public sealed class TierBScriptTaskRunner : ISsisTaskRunner
{
    public bool CanHandle(DtsxExecutable executable) =>
        ScriptTaskProjectCodec.IsScriptTask(executable);

    public async Task<SsisTaskExecutionOutcome> ExecuteAsync(SsisTaskExecutionContext context, CancellationToken cancellationToken)
    {
        if (!context.RuntimeState.Options.WorkspaceTrusted)
        {
            throw new SsisEngineException(
                PluginErrorCodes.UntrustedWorkspace,
                $"Refusing to execute Script Task '{context.Executable.ObjectName}' in Restricted (Untrusted) Mode. Trust this workspace first.");
        }

        var (assemblyPath, tempDir, readOnlyVars, readWriteVars, isTierA) = ResolveAssemblyAndBindings(context);
        try
        {
            if (isTierA)
            {
                var facadeResult = await ManagedDtsFacadeHost.ExecuteTierAScriptAssemblyAsync(
                    assemblyPath: assemblyPath,
                    context: context,
                    readOnlyVariables: readOnlyVars,
                    readWriteVariables: readWriteVars,
                    workspaceTrusted: context.RuntimeState.Options.WorkspaceTrusted,
                    facadeShimDirectory: context.RuntimeState.Options.DtsFacadeShimDirectory,
                    cancellationToken: cancellationToken).ConfigureAwait(false);
                return facadeResult.Outcome;
            }

            var result = await ExecuteAssemblyWithUnloadTrackingAsync(
                assemblyPath,
                context,
                readOnlyVars,
                readWriteVars,
                cancellationToken).ConfigureAwait(false);
            return result.Outcome;
        }
        finally
        {
            if (tempDir is not null)
            {
                TryDeleteTempDirectory(tempDir);
            }
        }
    }

    /// <summary>
    /// Executes a compiled Tier B <see cref="VariaScriptTask"/> assembly in a collectible ALC and returns a
    /// <see cref="WeakReference"/> to the unloaded ALC so tests can deterministically verify GC unload collection.
    /// </summary>
    public static async Task<TierBScriptUnloadResult> ExecuteAssemblyWithUnloadTrackingAsync(
        string assemblyPath,
        SsisTaskExecutionContext context,
        IReadOnlyList<string> readOnlyVariables,
        IReadOnlyList<string> readWriteVariables,
        CancellationToken cancellationToken)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(assemblyPath);
        if (!context.RuntimeState.Options.WorkspaceTrusted)
        {
            throw new SsisEngineException(
                PluginErrorCodes.UntrustedWorkspace,
                $"Refusing to execute Tier B script assembly '{Path.GetFileName(assemblyPath)}' in Restricted (Untrusted) Mode. Trust this workspace first.");
        }
        if (!File.Exists(assemblyPath))
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.ScriptLoadError,
                $"Compiled Tier B script assembly '{assemblyPath}' was not found.");
        }

        var initialValues = new Dictionary<string, object?>(StringComparer.OrdinalIgnoreCase);
        var readOnlyNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        void BindVar(string rawName, bool isReadOnly)
        {
            if (string.IsNullOrWhiteSpace(rawName)) return;
            var trimmed = rawName.Trim();
            if (context.RuntimeState.TryGetVariableValue(context.Scope, trimmed, out var val))
            {
                initialValues[trimmed] = val;
                if (isReadOnly) readOnlyNames.Add(trimmed);
            }
        }

        foreach (var v in readOnlyVariables) BindVar(v, isReadOnly: true);
        foreach (var v in readWriteVariables) BindVar(v, isReadOnly: false);

        if (readOnlyVariables.Count == 0 && readWriteVariables.Count == 0)
        {
            foreach (var v in context.Scope.GetAllVisibleVariables())
            {
                if (v.Namespace.Equals("User", StringComparison.OrdinalIgnoreCase))
                {
                    initialValues[v.QualifiedName] = context.RuntimeState.GetVariableValue(context.Scope, v.QualifiedName);
                    if (v.ReadOnly) readOnlyNames.Add(v.QualifiedName);
                }
            }
        }

        var variableBag = new SsisVariableBag(initialValues, readOnlyNames);
        var eventSink = new BufferedSsisEventSink();
        var connections = context.RuntimeState.Connections.BuildScriptDescriptors(
            expr => context.RuntimeState.EvaluateStringExpression(expr, context.Scope));

        var (outcome, scriptCompleted, alcWeakRef) = await InvokeInCollectibleContextAsync(
            assemblyPath,
            context.Executable.ObjectName,
            variableBag,
            eventSink,
            connections,
            context.RuntimeState.Options.ScriptStopGracePeriod,
            cancellationToken).ConfigureAwait(false);

        // Only read eventSink / ModifiedValues when the script thread actually completed;
        // if stop-grace expired while the script is still running, never race on non-thread-safe bags.
        if (scriptCompleted)
        {
            foreach (var ev in eventSink.DrainEvents())
            {
                context.RuntimeState.Telemetry.EmitLog(
                    ev.Severity,
                    string.IsNullOrWhiteSpace(ev.SubComponent) ? context.Executable.ObjectName : ev.SubComponent,
                    ev.Description,
                    ev.Code);
            }

            if (outcome.Succeeded)
            {
                foreach (var (varName, newValue) in variableBag.ModifiedValues)
                {
                    if (context.Scope.TryResolve(varName, out _))
                    {
                        context.RuntimeState.SetVariableValue(context.Scope, varName, newValue);
                    }
                }
            }
        }

        return new TierBScriptUnloadResult(outcome, alcWeakRef);
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static async Task<(SsisTaskExecutionOutcome Outcome, bool ScriptCompleted, WeakReference AlcWeakRef)> InvokeInCollectibleContextAsync(
        string assemblyPath,
        string taskName,
        SsisVariableBag variableBag,
        BufferedSsisEventSink eventSink,
        IReadOnlyDictionary<string, SsisConnectionDescriptor> connections,
        TimeSpan stopGracePeriod,
        CancellationToken cancellationToken)
    {
        var fullPath = Path.GetFullPath(assemblyPath);
        var alc = new TierBScriptLoadContext($"TierB-{taskName}-{Guid.NewGuid():N}", fullPath);
        var alcWeakRef = new WeakReference(alc, trackResurrection: true);

        try
        {
            var assembly = alc.LoadFromAssemblyPath(fullPath);
            var taskType = FindScriptTaskType(assembly)
                ?? throw new SsisEngineException(
                    SsisEngineErrorCodes.ScriptLoadError,
                    $"No concrete VariaScriptTask subclass was found in Tier B assembly '{Path.GetFileName(fullPath)}'.");

            // Walk the full inheritance chain to confirm VariaScriptTask comes from AssemblyLoadContext.Default
            // (supporting multi-level inheritance like MyTask : MyBaseTask : VariaScriptTask).
            if (!InheritsDefaultSdkVariaScriptTask(taskType))
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.ScriptLoadError,
                    "Tier B script loaded a duplicate copy of Varia.Ssis.ScriptSdk instead of delegating to AssemblyLoadContext.Default.");
            }

            if (Activator.CreateInstance(taskType) is not VariaScriptTask scriptTask)
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.ScriptLoadError,
                    $"Failed to instantiate Tier B VariaScriptTask '{taskType.FullName}'.");
            }

            var taskContext = new SsisTaskContext(taskName, variableBag, eventSink, connections, cancellationToken);
            var executionTask = Task.Run(() => scriptTask.ExecuteAsync(taskContext), CancellationToken.None);

            if (cancellationToken.CanBeCanceled)
            {
                var cancelTcs = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                using var reg = cancellationToken.Register(() => cancelTcs.TrySetResult(true));
                var completed = await Task.WhenAny(executionTask, cancelTcs.Task).ConfigureAwait(false);
                if (ReferenceEquals(completed, cancelTcs.Task))
                {
                    var grace = stopGracePeriod > TimeSpan.Zero ? stopGracePeriod : TimeSpan.FromMilliseconds(250);
                    var graceCompleted = await Task.WhenAny(executionTask, Task.Delay(grace)).ConfigureAwait(false);
                    if (!ReferenceEquals(graceCompleted, executionTask))
                    {
                        _ = executionTask.ContinueWith(
                            static t => _ = t.Exception,
                            CancellationToken.None,
                            TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously,
                            TaskScheduler.Default);
                        return (
                            SsisTaskExecutionOutcome.Failure(
                                $"Tier B Script Task '{taskName}' did not stop within grace period ({grace.TotalMilliseconds:0} ms) after cancellation."),
                            ScriptCompleted: false,
                            alcWeakRef);
                    }
                }
            }

            var scriptResult = await executionTask.ConfigureAwait(false);
            return scriptResult == ScriptTaskResult.Success
                ? (SsisTaskExecutionOutcome.Success(), ScriptCompleted: true, alcWeakRef)
                : (SsisTaskExecutionOutcome.Failure($"Tier B Script Task '{taskName}' returned ScriptTaskResult.Failure."), ScriptCompleted: true, alcWeakRef);
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (SsisEngineException)
        {
            throw;
        }
        catch (Exception ex)
        {
            return (SsisTaskExecutionOutcome.Failure($"Tier B Script Task '{taskName}' threw {ex.GetType().Name}: {ex.Message}"), ScriptCompleted: true, alcWeakRef);
        }
        finally
        {
            alc.Unload();
        }
    }

    private static bool InheritsDefaultSdkVariaScriptTask(Type type)
    {
        for (var cur = type.BaseType; cur is not null; cur = cur.BaseType)
        {
            if (cur == typeof(VariaScriptTask))
            {
                return true;
            }
        }
        return false;
    }

    private static Type? FindScriptTaskType(Assembly assembly)
    {
        Type[] types;
        try
        {
            types = assembly.GetTypes();
        }
        catch (ReflectionTypeLoadException ex)
        {
            types = ex.Types.Where(t => t is not null).Cast<Type>().ToArray();
        }

        return types.FirstOrDefault(t =>
            t.IsClass
            && !t.IsAbstract
            && typeof(VariaScriptTask).IsAssignableFrom(t));
    }

    private static (string AssemblyPath, string? TempDir, List<string> ReadOnlyVars, List<string> ReadWriteVars, bool IsTierA) ResolveAssemblyAndBindings(
        SsisTaskExecutionContext context)
    {
        var readOnlyVars = new List<string>();
        var readWriteVars = new List<string>();

        ScriptTaskProject? scriptProject = null;
        if (context.Executable.RawObjectData?.Elements().Any(e => e.Name.LocalName == "ScriptProject") == true)
        {
            try
            {
                scriptProject = ScriptTaskProjectCodec.Read(context.Executable);
                readOnlyVars.AddRange(scriptProject.ReadOnlyVariables);
                readWriteVars.AddRange(scriptProject.ReadWriteVariables);
            }
            catch
            {
                var spEl = context.Executable.RawObjectData.Elements().FirstOrDefault(e => e.Name.LocalName == "ScriptProject");
                readOnlyVars.AddRange(ParseCsv(spEl?.Attribute("ReadOnlyVariables")?.Value));
                readWriteVars.AddRange(ParseCsv(spEl?.Attribute("ReadWriteVariables")?.Value));
            }
        }

        // 1. Explicit Tier B resolver hook on SsisExecutionOptions (used by hosts & tests).
        var resolvedByHook = context.RuntimeState.Options.TierBScriptAssemblyResolver?.Invoke(context.Executable);
        if (!string.IsNullOrWhiteSpace(resolvedByHook))
        {
            return (resolvedByHook, null, readOnlyVars, readWriteVars, false);
        }

        // 1b. Explicit Tier A pure-IL resolver hook on SsisExecutionOptions (routed through ManagedDtsFacadeHost).
        var resolvedTierAByHook = context.RuntimeState.Options.TierAScriptAssemblyResolver?.Invoke(context.Executable);
        if (!string.IsNullOrWhiteSpace(resolvedTierAByHook))
        {
            return (resolvedTierAByHook, null, readOnlyVars, readWriteVars, true);
        }

        // 2. Explicit TierBAssemblyPath attribute on <ScriptProject> or <DTS:ObjectData> or PropertyOverrides.
        var spElement = context.Executable.RawObjectData?.Elements().FirstOrDefault(e => e.Name.LocalName == "ScriptProject");
        var explicitPath = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, spElement, "TierBAssemblyPath")
            ?? TaskXmlHelper.GetAttr(context.Executable.RawObjectData, "TierBAssemblyPath");
        if (!string.IsNullOrWhiteSpace(explicitPath))
        {
            var resolvedPath = context.RuntimeState.ResolveSafeEnginePath(
                explicitPath,
                $"Tier B script task '{context.Executable.ObjectName}'");
            return (resolvedPath, null, readOnlyVars, readWriteVars, false);
        }

        // 3. Embedded <BinaryItem> inside <ScriptProject> (auto-detects Tier A net472 ScriptTask vs Tier B .NET via zero-execution PEReader).
        if (scriptProject is not null && scriptProject.BinaryItems.Count > 0)
        {
            // SSIS names the embedded assembly after the VSTA project. In a Tier B package
            // that key is the Windows proxy, so the .NET worker takes precedence.
            var binaries = HybridScriptWorker.LocalItems(context.RuntimeState.Options, scriptProject.ProjectName, scriptProject.BinaryItems);
            SsisScriptBinaryItem? Named(string suffix) => binaries.FirstOrDefault(item =>
                item.Bytes.Length > 0 && SanitizeBinaryItemFileName(item.Name).Equals(scriptProject.ProjectName + suffix, StringComparison.OrdinalIgnoreCase));
            var dllBinary = Named(".Worker.dll");
            if (dllBinary is null && Named(".Worker.exe") is not null)
                throw new SsisEngineException(SsisEngineErrorCodes.ScriptLoadError,
                    $"Script Task '{context.Executable.ObjectName}' needs a framework-dependent worker for Local .NET. Run the self-contained worker on Windows.");
            dllBinary ??= Named(".dll") ?? Named("");
            // Older packages can have a separately named entry point.
            dllBinary ??= binaries.FirstOrDefault(item =>
            {
                var name = SanitizeBinaryItemFileName(item.Name);
                return name.EndsWith(".dll", StringComparison.OrdinalIgnoreCase)
                    && !name.Equals("Varia.Ssis.ScriptSdk.dll", StringComparison.OrdinalIgnoreCase)
                    && !ManagedDtsFacadeHost.RequiredShimFileNames.Contains(name, StringComparer.OrdinalIgnoreCase);
            });
            var dllSafeFileName = dllBinary is null ? null
                : dllBinary.Name.EndsWith(".dll", StringComparison.OrdinalIgnoreCase)
                    ? SanitizeBinaryItemFileName(dllBinary.Name) : $"VariaScriptEntry-{Guid.NewGuid():N}.dll";

            if (dllBinary is not null && dllSafeFileName is not null)
            {
                var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-script-" + Guid.NewGuid().ToString("N"));
                try
                {
                    DataFlow.EncryptedSpillStore.CreateOwnerOnlyDirectory(tempDir);

                    foreach (var item in binaries)
                    {
                        var safeName = ReferenceEquals(item, dllBinary) ? dllSafeFileName : SanitizeBinaryItemFileName(item.Name);
                        // Never stage a duplicate copy of Varia.Ssis.ScriptSdk.dll or Microsoft DtsFacade shims next to the worker DLL.
                        if (safeName.Equals("Varia.Ssis.ScriptSdk.dll", StringComparison.OrdinalIgnoreCase)
                            || ManagedDtsFacadeHost.RequiredShimFileNames.Contains(safeName, StringComparer.OrdinalIgnoreCase))
                        {
                            continue;
                        }
                        var stagedPath = ResolveContainedStageFile(tempDir, safeName);
                        // Flattened binary paths must not replace another staged assembly.
                        using var output = new FileStream(stagedPath, FileMode.CreateNew, FileAccess.Write, FileShare.None);
                        output.Write(item.Bytes);
                    }

                    var scan = IlPortabilityScanner.ScanBytes(dllBinary.Bytes, dllSafeFileName);
                    var isTierA = scan.ReferencedDtsTypes.Any(t =>
                        t.StartsWith("Microsoft.SqlServer.Dts.Tasks.ScriptTask.", StringComparison.Ordinal));

                    return (ResolveContainedStageFile(tempDir, dllSafeFileName), tempDir, readOnlyVars, readWriteVars, isTierA);
                }
                catch
                {
                    TryDeleteTempDirectory(tempDir);
                    throw;
                }
            }
        }

        throw new SsisEngineException(
            SsisEngineErrorCodes.ScriptLoadError,
            $"Script Task '{context.Executable.ObjectName}' has no compiled Tier B or pure-IL Tier A assembly configured.");
    }

    private static string ResolveContainedStageFile(string tempDir, string safeFileName)
    {
        try
        {
            return SsisPathGuard.ResolveContainedPath(tempDir, safeFileName);
        }
        catch (SsisCoreException ex)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.PathSecurityError,
                $"Embedded script BinaryItem '{safeFileName}' violates staging directory containment: {ex.Message}",
                ex);
        }
    }

    public static string SanitizeBinaryItemFileName(string rawName)
    {
        if (string.IsNullOrWhiteSpace(rawName) || rawName.Contains('\0') || rawName.Contains(':'))
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.PathSecurityError,
                "Embedded script BinaryItem name is empty or contains invalid characters (NUL or ':').");
        }

        var normalized = rawName.Replace('\\', '/');
        var segments = normalized.Split('/', StringSplitOptions.RemoveEmptyEntries);
        foreach (var seg in segments)
        {
            if (seg == "." || seg == "..")
            {
                throw new SsisEngineException(SsisEngineErrorCodes.PathSecurityError, $"Embedded script BinaryItem name '{rawName}' contains invalid path traversal.");
            }
        }

        var fileName = segments.Length > 0 ? segments[^1] : string.Empty;
        if (string.IsNullOrWhiteSpace(fileName)
            || fileName is "." or ".."
            || fileName.Contains(':')
            || Path.IsPathRooted(fileName)
            || fileName.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0
            || fileName.EndsWith('.')
            || char.IsWhiteSpace(fileName[0])
            || char.IsWhiteSpace(fileName[^1]))
        {
            throw new SsisEngineException(SsisEngineErrorCodes.PathSecurityError, $"Embedded script BinaryItem name '{rawName}' is invalid.");
        }
        return fileName;
    }

    private static IEnumerable<string> ParseCsv(string? csv) =>
        string.IsNullOrWhiteSpace(csv)
            ? []
            : csv.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);

    private static void TryDeleteTempDirectory(string dir)
    {
        try
        {
            if (Directory.Exists(dir))
            {
                Directory.Delete(dir, recursive: true);
            }
        }
        catch
        {
            // On Windows, a freshly unloaded collectible ALC may release the file handle after GC.
        }
    }
}
