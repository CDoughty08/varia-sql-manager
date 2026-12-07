using System.Reflection;
using System.Runtime.CompilerServices;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Plugins;
using Varia.Ssis.Core.Scripts;
using Varia.Ssis.Engine.Tasks;
using Varia.Ssis.ScriptSdk;

namespace Varia.Ssis.Engine.DataFlow;

/// <summary>
/// Shared helper for loading and unloading Tier B <c>.NET</c> Data Flow Script Components
/// (<see cref="VariaSourceComponent{TRow}"/>, <see cref="VariaTransformComponent{TRow}"/>,
/// <see cref="VariaDestinationComponent{TRow}"/>) in-process via collectible
/// <see cref="TierBScriptLoadContext"/> while preserving <see cref="System.Runtime.Loader.AssemblyLoadContext.Default"/>
/// type identity for <c>Varia.Ssis.ScriptSdk</c>.
/// </summary>
internal static class ScriptComponentHostHelper
{
    /// <summary>Optional test hook notified whenever a Script Component collectible ALC is created and unloaded.</summary>
    internal static Action<string, WeakReference>? OnAlcUnloadedForTest;

    public static (string AssemblyPath, string? TempDir, List<string> ReadOnlyVars, List<string> ReadWriteVars)
        ResolveAssemblyAndBindings(PipelineOperatorContext context)
    {
        var comp = context.Component;
        // P1-37: Enforce WorkspaceTrusted fail-closed before loading or staging any Tier B .NET Script Component.
        if (!context.TaskContext.RuntimeState.Options.WorkspaceTrusted)
        {
            throw new SsisEngineException(
                PluginErrorCodes.UntrustedWorkspace,
                $"Tier B .NET Script Component '{comp.Name}' cannot execute in an untrusted workspace. Trust the workspace first.");
        }

        var readOnlyVars = new List<string>();
        var readWriteVars = new List<string>();

        var roProp = context.GetProperty(ScriptComponentCodec.ReadOnlyVariablesPropertyName);
        var rwProp = context.GetProperty(ScriptComponentCodec.ReadWriteVariablesPropertyName);
        readOnlyVars.AddRange(ParseCsv(roProp));
        readWriteVars.AddRange(ParseCsv(rwProp));

        // 1. Explicit resolver hook on SsisExecutionOptions
        var hookPath = context.TaskContext.RuntimeState.Options.TierBScriptComponentAssemblyResolver?.Invoke(comp);
        if (!string.IsNullOrWhiteSpace(hookPath))
        {
            return (hookPath, null, readOnlyVars, readWriteVars);
        }

        // 2. Explicit TierBAssemblyPath component property
        var explicitPath = context.GetProperty("TierBAssemblyPath");
        if (!string.IsNullOrWhiteSpace(explicitPath))
        {
            var resolvedPath = PipelineOperatorContext.ValidateAndResolveEnginePath(
                explicitPath,
                context.TaskContext.RuntimeState.Options.BaseDirectory,
                context.TaskContext.RuntimeState.Options.AllowedFileRoots,
                label: $"Tier B script component '{comp.Name}'");
            return (resolvedPath, null, readOnlyVars, readWriteVars);
        }

        // 3. Embedded BinaryCode array via ScriptComponentCodec
        if (ScriptComponentCodec.IsScriptComponent(comp))
        {
            var project = ScriptComponentCodec.Read(comp);
            if (readOnlyVars.Count == 0) readOnlyVars.AddRange(project.ReadOnlyVariables);
            if (readWriteVars.Count == 0) readWriteVars.AddRange(project.ReadWriteVariables);

            if (project.BinaryItems.Count > 0)
            {
                SsisScriptBinaryItem? entryDll = null;
                string? entrySafeName = null;
                foreach (var item in project.BinaryItems)
                {
                    var safeName = TierBScriptTaskRunner.SanitizeBinaryItemFileName(item.Name);
                    if (safeName.EndsWith(".dll", StringComparison.OrdinalIgnoreCase)
                        && !safeName.Equals("Varia.Ssis.ScriptSdk.dll", StringComparison.OrdinalIgnoreCase))
                    {
                        entryDll = item;
                        entrySafeName = safeName;
                        break;
                    }
                }

                if (entryDll is not null && entrySafeName is not null)
                {
                    var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-sc-" + Guid.NewGuid().ToString("N"));
                    try
                    {
                        EncryptedSpillStore.CreateOwnerOnlyDirectory(tempDir);

                        foreach (var item in project.BinaryItems)
                        {
                            var safeName = TierBScriptTaskRunner.SanitizeBinaryItemFileName(item.Name);
                            if (safeName.Equals("Varia.Ssis.ScriptSdk.dll", StringComparison.OrdinalIgnoreCase))
                            {
                                continue;
                            }
                            string staged;
                            try
                            {
                                staged = SsisPathGuard.ResolveContainedPath(tempDir, safeName);
                            }
                            catch (SsisCoreException ex)
                            {
                                throw new SsisEngineException(
                                    SsisEngineErrorCodes.PathSecurityError,
                                    $"Script component binary '{safeName}' violates staging containment: {ex.Message}",
                                    ex);
                            }
                            File.WriteAllBytes(staged, item.Bytes);
                        }

                        string entryPath;
                        try
                        {
                            entryPath = SsisPathGuard.ResolveContainedPath(tempDir, entrySafeName);
                        }
                        catch (SsisCoreException ex)
                        {
                            throw new SsisEngineException(
                                SsisEngineErrorCodes.PathSecurityError,
                                $"Script component entry binary '{entrySafeName}' violates staging containment: {ex.Message}",
                                ex);
                        }
                        return (entryPath, tempDir, readOnlyVars, readWriteVars);
                    }
                    catch
                    {
                        CleanupTempDir(tempDir);
                        throw;
                    }
                }
            }
        }

        throw new SsisEngineException(
            SsisEngineErrorCodes.ScriptLoadError,
            $"Script Component '{comp.Name}' has no compiled Tier B .NET assembly configured.");
    }

    public static SsisVariableBag BuildVariableBag(
        PipelineOperatorContext context,
        IReadOnlyList<string> readOnlyVariables,
        IReadOnlyList<string> readWriteVariables)
    {
        var initialValues = new Dictionary<string, object?>(StringComparer.OrdinalIgnoreCase);
        var readOnlyNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        void BindVar(string rawName, bool isReadOnly)
        {
            if (string.IsNullOrWhiteSpace(rawName)) return;
            var trimmed = rawName.Trim();
            if (context.TaskContext.RuntimeState.TryGetVariableValue(context.TaskContext.Scope, trimmed, out var val))
            {
                initialValues[trimmed] = val;
                if (isReadOnly) readOnlyNames.Add(trimmed);
            }
        }

        foreach (var v in readOnlyVariables) BindVar(v, isReadOnly: true);
        foreach (var v in readWriteVariables) BindVar(v, isReadOnly: false);

        if (readOnlyVariables.Count == 0 && readWriteVariables.Count == 0)
        {
            foreach (var v in context.TaskContext.Scope.GetAllVisibleVariables())
            {
                if (v.Namespace.Equals("User", StringComparison.OrdinalIgnoreCase))
                {
                    initialValues[v.QualifiedName] = context.TaskContext.RuntimeState.GetVariableValue(context.TaskContext.Scope, v.QualifiedName);
                    if (v.ReadOnly) readOnlyNames.Add(v.QualifiedName);
                }
            }
        }

        return new SsisVariableBag(initialValues, readOnlyNames);
    }

    public static void FlushEventsAndSyncVariables(
        PipelineOperatorContext context,
        BufferedSsisEventSink eventSink,
        SsisVariableBag variableBag,
        bool succeeded)
    {
        foreach (var ev in eventSink.DrainEvents())
        {
            context.TaskContext.RuntimeState.Telemetry.EmitLog(
                ev.Severity,
                string.IsNullOrWhiteSpace(ev.SubComponent) ? context.Component.Name : ev.SubComponent,
                ev.Description,
                ev.Code);
        }

        if (succeeded)
        {
            foreach (var (varName, newValue) in variableBag.ModifiedValues)
            {
                if (context.TaskContext.Scope.TryResolve(varName, out _))
                {
                    context.TaskContext.RuntimeState.SetVariableValue(context.TaskContext.Scope, varName, newValue);
                }
            }
        }
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    public static (Type ComponentType, Type RowType, TierBScriptLoadContext Alc, WeakReference WeakRef)
        LoadComponentType(string assemblyPath, string componentName, Type openGenericBaseType)
    {
        var fullPath = Path.GetFullPath(assemblyPath);
        if (!File.Exists(fullPath))
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.ScriptLoadError,
                $"Compiled Tier B script component assembly '{fullPath}' was not found.");
        }

        var alc = new TierBScriptLoadContext($"TierB-DF-{componentName}-{Guid.NewGuid():N}", fullPath);
        var weakRef = new WeakReference(alc, trackResurrection: true);
        try
        {
            var assembly = alc.LoadFromAssemblyPath(fullPath);
            Type[] types;
            try { types = assembly.GetTypes(); }
            catch (ReflectionTypeLoadException ex) { types = ex.Types.Where(t => t is not null).Cast<Type>().ToArray(); }

            foreach (var t in types)
            {
                if (!t.IsClass || t.IsAbstract) continue;
                var rowType = FindClosedGenericRowType(t, openGenericBaseType);
                if (rowType is not null)
                {
                    return (t, rowType, alc, weakRef);
                }
            }

            throw new SsisEngineException(
                SsisEngineErrorCodes.ScriptLoadError,
                $"No concrete {openGenericBaseType.Name} subclass was found in Tier B assembly '{Path.GetFileName(fullPath)}'.");
        }
        catch
        {
            alc.Unload();
            OnAlcUnloadedForTest?.Invoke(componentName, weakRef);
            throw;
        }
    }

    private static Type? FindClosedGenericRowType(Type candidate, Type openGenericBaseType)
    {
        for (var cur = candidate.BaseType; cur is not null; cur = cur.BaseType)
        {
            if (cur.IsGenericType && cur.GetGenericTypeDefinition() == openGenericBaseType)
            {
                return cur.GetGenericArguments()[0];
            }
        }
        return null;
    }

    public static void CleanupTempDir(string? tempDir)
    {
        if (string.IsNullOrEmpty(tempDir)) return;
        try
        {
            if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true);
        }
        catch { }
    }

    private static IEnumerable<string> ParseCsv(string? csv) =>
        string.IsNullOrWhiteSpace(csv)
            ? []
            : csv.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
}
