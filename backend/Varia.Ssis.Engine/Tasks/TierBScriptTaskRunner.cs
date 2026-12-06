using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.Loader;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Scripts;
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
/// SSIS variables, enforcing stop-grace cancellation, and unloading the ALC cleanly.
/// </summary>
public sealed class TierBScriptTaskRunner : ISsisTaskRunner
{
    public bool CanHandle(DtsxExecutable executable) =>
        ScriptTaskProjectCodec.IsScriptTask(executable);

    public async Task<SsisTaskExecutionOutcome> ExecuteAsync(SsisTaskExecutionContext context, CancellationToken cancellationToken)
    {
        var (assemblyPath, tempDir, readOnlyVars, readWriteVars) = ResolveAssemblyAndBindings(context);
        try
        {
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
        if (!File.Exists(assemblyPath))
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.ScriptLoadError,
                $"Compiled Tier B script assembly '{assemblyPath}' was not found.");
        }

        // Build marshaled variable bag, connections, and buffered event sink on the host side.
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

        // If neither ReadOnlyVariables nor ReadWriteVariables was declared, expose visible non-system scope variables.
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

        var (outcome, alcWeakRef) = await InvokeInCollectibleContextAsync(
            assemblyPath,
            context.Executable.ObjectName,
            variableBag,
            eventSink,
            connections,
            context.RuntimeState.Options.ScriptStopGracePeriod,
            cancellationToken).ConfigureAwait(false);

        // Drain script events into engine telemetry.
        foreach (var ev in eventSink.DrainEvents())
        {
            context.RuntimeState.Telemetry.EmitLog(
                ev.Severity,
                string.IsNullOrWhiteSpace(ev.SubComponent) ? context.Executable.ObjectName : ev.SubComponent,
                ev.Description,
                ev.Code);
        }

        // Synchronize ModifiedValues back into runtime SSIS variables when script did not crash before completing.
        foreach (var (varName, newValue) in variableBag.ModifiedValues)
        {
            if (context.Scope.TryResolve(varName, out _))
            {
                context.RuntimeState.SetVariableValue(context.Scope, varName, newValue);
            }
        }

        return new TierBScriptUnloadResult(outcome, alcWeakRef);
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static async Task<(SsisTaskExecutionOutcome Outcome, WeakReference AlcWeakRef)> InvokeInCollectibleContextAsync(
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

            // Confirm Varia.Ssis.ScriptSdk identity matches AssemblyLoadContext.Default!
            if (taskType.BaseType?.Assembly != typeof(VariaScriptTask).Assembly)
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

            // Enforce cooperative cancellation + stop-grace timeout if a script ignores CancellationToken!
            Task completed;
            if (cancellationToken.CanBeCanceled)
            {
                var cancelTcs = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                using var reg = cancellationToken.Register(() => cancelTcs.TrySetResult(true));
                completed = await Task.WhenAny(executionTask, cancelTcs.Task).ConfigureAwait(false);
                if (ReferenceEquals(completed, cancelTcs.Task))
                {
                    var grace = stopGracePeriod > TimeSpan.Zero ? stopGracePeriod : TimeSpan.FromMilliseconds(250);
                    var graceCompleted = await Task.WhenAny(executionTask, Task.Delay(grace)).ConfigureAwait(false);
                    if (!ReferenceEquals(graceCompleted, executionTask))
                    {
                        return (SsisTaskExecutionOutcome.Failure(
                            $"Tier B Script Task '{taskName}' did not stop within grace period ({grace.TotalMilliseconds:0} ms) after cancellation."),
                            alcWeakRef);
                    }
                }
            }

            var scriptResult = await executionTask.ConfigureAwait(false);
            return scriptResult == ScriptTaskResult.Success
                ? (SsisTaskExecutionOutcome.Success(), alcWeakRef)
                : (SsisTaskExecutionOutcome.Failure($"Tier B Script Task '{taskName}' returned ScriptTaskResult.Failure."), alcWeakRef);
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
            return (SsisTaskExecutionOutcome.Failure($"Tier B Script Task '{taskName}' threw {ex.GetType().Name}: {ex.Message}"), alcWeakRef);
        }
        finally
        {
            alc.Unload();
        }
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

    private static (string AssemblyPath, string? TempDir, List<string> ReadOnlyVars, List<string> ReadWriteVars) ResolveAssemblyAndBindings(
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
                // Fall back to direct attribute inspection if lightweight custom ScriptProject XML is used.
                var spEl = context.Executable.RawObjectData.Elements().FirstOrDefault(e => e.Name.LocalName == "ScriptProject");
                readOnlyVars.AddRange(ParseCsv(spEl?.Attribute("ReadOnlyVariables")?.Value));
                readWriteVars.AddRange(ParseCsv(spEl?.Attribute("ReadWriteVariables")?.Value));
            }
        }

        // 1. Explicit resolver hook on SsisExecutionOptions (used by hosts & tests).
        var resolvedByHook = context.RuntimeState.Options.TierBScriptAssemblyResolver?.Invoke(context.Executable);
        if (!string.IsNullOrWhiteSpace(resolvedByHook))
        {
            return (resolvedByHook, null, readOnlyVars, readWriteVars);
        }

        // 2. Explicit TierBAssemblyPath attribute on <ScriptProject> or <DTS:ObjectData> or PropertyOverrides.
        var spElement = context.Executable.RawObjectData?.Elements().FirstOrDefault(e => e.Name.LocalName == "ScriptProject");
        var explicitPath = TaskXmlHelper.GetOverrideOrAttr(context.PropertyOverrides, spElement, "TierBAssemblyPath")
            ?? TaskXmlHelper.GetAttr(context.Executable.RawObjectData, "TierBAssemblyPath");
        if (!string.IsNullOrWhiteSpace(explicitPath))
        {
            var path = Path.IsPathRooted(explicitPath) || string.IsNullOrWhiteSpace(context.RuntimeState.Options.BaseDirectory)
                ? explicitPath
                : Path.Combine(context.RuntimeState.Options.BaseDirectory, explicitPath);
            return (path, null, readOnlyVars, readWriteVars);
        }

        // 3. Embedded Tier B <BinaryItem> inside <ScriptProject> (e.g. "Worker.dll" or "<ProjectName>.dll").
        if (scriptProject is not null && scriptProject.BinaryItems.Count > 0)
        {
            var dllBinary = scriptProject.BinaryItems.FirstOrDefault(b =>
                b.Name.EndsWith(".dll", StringComparison.OrdinalIgnoreCase)
                && !b.Name.Equals("Varia.Ssis.ScriptSdk.dll", StringComparison.OrdinalIgnoreCase));
            if (dllBinary is not null)
            {
                var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-tierb-" + Guid.NewGuid().ToString("N"));
                Directory.CreateDirectory(tempDir);
                foreach (var item in scriptProject.BinaryItems)
                {
                    var fileName = Path.GetFileName(item.Name);
                    if (string.IsNullOrWhiteSpace(fileName)) continue;
                    File.WriteAllBytes(Path.Combine(tempDir, fileName), item.Bytes);
                }
                return (Path.Combine(tempDir, Path.GetFileName(dllBinary.Name)), tempDir, readOnlyVars, readWriteVars);
            }
        }

        throw new SsisEngineException(
            SsisEngineErrorCodes.ScriptLoadError,
            $"Script Task '{context.Executable.ObjectName}' has no compiled Tier B .NET assembly configured.");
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
