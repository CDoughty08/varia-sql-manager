using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.Loader;
using System.Security.Cryptography;
using System.Xml;
using System.Xml.Linq;
using Microsoft.SqlServer.Dts.Runtime;
using Microsoft.SqlServer.Dts.Tasks.ScriptTask;
using DtsConnections = Microsoft.SqlServer.Dts.Runtime.Connections;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Plugins;
using Varia.Ssis.Core.Portability;
using Varia.Ssis.Engine.ControlFlow;
using Varia.Ssis.Engine.Tasks;

namespace Varia.Ssis.Engine.Plugins;

/// <summary>
/// Collectible <see cref="AssemblyLoadContext"/> that loads the 6 Microsoft SSIS <c>[TypeForwardedTo]</c>
/// shim DLLs strictly from the private <c>dts-facade/</c> subfolder while delegating
/// <c>Varia.Ssis.Engine.DtsFacade</c> back to <see cref="AssemblyLoadContext.Default"/>.
/// This preserves exact host-side <c>is Microsoft.SqlServer.Dts.Runtime.Task</c> and
/// <c>is VSTARTScriptObjectModelBase</c> type identity with zero <see cref="InvalidCastException"/>.
/// </summary>
internal sealed class PluginAlc : AssemblyLoadContext
{
    private static readonly string FacadeAssemblyName =
        typeof(Microsoft.SqlServer.Dts.Runtime.Task).Assembly.GetName().Name ?? "Varia.Ssis.Engine.DtsFacade";

    public static readonly IReadOnlyDictionary<string, string> CanonicalShimFileNames =
        new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            ["Microsoft.SqlServer.ManagedDTS"] = "Microsoft.SqlServer.ManagedDTS.dll",
            ["Microsoft.SqlServer.PipelineHost"] = "Microsoft.SqlServer.PipelineHost.dll",
            ["Microsoft.SqlServer.DTSPipelineWrap"] = "Microsoft.SqlServer.DTSPipelineWrap.dll",
            ["Microsoft.SqlServer.DTSRuntimeWrap"] = "Microsoft.SqlServer.DTSRuntimeWrap.dll",
            ["Microsoft.SqlServer.ScriptTask"] = "Microsoft.SqlServer.ScriptTask.dll",
            ["Microsoft.SqlServer.TxScript"] = "Microsoft.SqlServer.TxScript.dll",
        };

    public static readonly IReadOnlySet<string> ShimAssemblyNames =
        new HashSet<string>(CanonicalShimFileNames.Keys, StringComparer.OrdinalIgnoreCase);

    private readonly AssemblyDependencyResolver _resolver;
    private readonly string _facadeShimDirectory;
    private readonly string _pluginDirectory;

    public PluginAlc(string name, string pluginAssemblyPath, string facadeShimDirectory)
        : base(name, isCollectible: true)
    {
        _resolver = new AssemblyDependencyResolver(pluginAssemblyPath);
        _facadeShimDirectory = Path.GetFullPath(facadeShimDirectory);
        var rawDir = Path.GetDirectoryName(Path.GetFullPath(pluginAssemblyPath)) ?? string.Empty;
        _pluginDirectory = string.IsNullOrWhiteSpace(rawDir) ? string.Empty : SsisPathGuard.CanonicalizeRoot(rawDir);
    }

    protected override Assembly? Load(AssemblyName assemblyName)
    {
        var simpleName = assemblyName.Name;
        if (string.IsNullOrWhiteSpace(simpleName))
        {
            return null;
        }

        // CRITICAL: Always delegate Varia.Ssis.Engine.DtsFacade to AssemblyLoadContext.Default so all
        // forwarded Microsoft.SqlServer.Dts.* types share exact identity with the host engine.
        if (simpleName.Equals(FacadeAssemblyName, StringComparison.OrdinalIgnoreCase))
        {
            return null;
        }

        // Load the 6 Microsoft-named [TypeForwardedTo] shims strictly from our private dts-facade/ subfolder
        // using canonical file casing so case-sensitive Linux filesystems always resolve cleanly.
        if (CanonicalShimFileNames.TryGetValue(simpleName, out var canonicalShimFile))
        {
            var shimPath = Path.Combine(_facadeShimDirectory, canonicalShimFile);
            if (!File.Exists(shimPath))
            {
                throw new FileNotFoundException(
                    $"Required DtsFacade TypeForwardedTo shim '{canonicalShimFile}' was not found in '{_facadeShimDirectory}'.",
                    shimPath);
            }
            return LoadFromAssemblyPath(shimPath);
        }

        // Resolve non-facade companion dependencies strictly inside _pluginDirectory, verifying
        // containment, zero symlinks/reparse points, and upfront static PEReader IL portability.
        var resolved = _resolver.ResolveAssemblyToPath(assemblyName);
        if (resolved is not null)
        {
            var resolvedSimple = Path.GetFileNameWithoutExtension(resolved);
            if (!resolvedSimple.Equals(FacadeAssemblyName, StringComparison.OrdinalIgnoreCase)
                && !CanonicalShimFileNames.ContainsKey(resolvedSimple))
            {
                return LoadVerifiedCompanionAssembly(resolved);
            }
        }

        if (!string.IsNullOrEmpty(_pluginDirectory)
            && !simpleName.Contains('/') && !simpleName.Contains('\\') && !simpleName.Contains("..", StringComparison.Ordinal))
        {
            var localCandidate = Path.Combine(_pluginDirectory, simpleName + ".dll");
            if (File.Exists(localCandidate))
            {
                return LoadVerifiedCompanionAssembly(localCandidate);
            }
        }

        // Delegate BCL / runtime assemblies (mscorlib, System.*, netstandard) to AssemblyLoadContext.Default.
        return null;
    }

    private Assembly LoadVerifiedCompanionAssembly(string candidatePath)
    {
        if (string.IsNullOrEmpty(_pluginDirectory))
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.PathSecurityError,
                $"Companion plugin assembly '{Path.GetFileName(candidatePath)}' cannot be loaded without a plugin root directory.");
        }

        var fullCandidate = Path.GetFullPath(candidatePath);
        var rel = Path.GetRelativePath(_pluginDirectory, fullCandidate);
        if (Path.IsPathRooted(rel) || rel == ".." || rel.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal)
            || rel.StartsWith(".." + Path.AltDirectorySeparatorChar, StringComparison.Ordinal))
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.PathSecurityError,
                $"Companion plugin assembly '{Path.GetFileName(fullCandidate)}' escapes the plugin directory.");
        }

        // Enforce containment & zero symlinks/reparse points on every path segment under _pluginDirectory.
        var containedPath = SsisPathGuard.ResolveContainedPath(_pluginDirectory, rel.Replace('\\', '/'));
        EnsureNoReparsePointChain(_pluginDirectory, containedPath);

        // Single-read bytes -> static PEReader scan -> LoadFromStream (zero TOCTOU).
        var bytes = File.ReadAllBytes(containedPath);
        var scan = IlPortabilityScanner.ScanBytes(bytes, Path.GetFileName(containedPath));
        if (!scan.IsCrossPlatformCompatible)
        {
            var reason = scan.Findings.FirstOrDefault(f => f.Severity == "blocker")?.Message
                ?? "Failed static PEReader cross-platform IL scan.";
            throw new SsisEngineException(
                SsisEngineErrorCodes.UnsupportedTask,
                $"Companion plugin assembly '{scan.AssemblyName}' rejected by static PEReader portability classifier: {reason}");
        }

        using var ms = new MemoryStream(bytes, writable: false);
        return LoadFromStream(ms);
    }

    private static void EnsureNoReparsePointChain(string rootDir, string targetPath)
    {
        var current = Path.GetFullPath(targetPath);
        var normalizedRoot = Path.GetFullPath(rootDir).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        var cmp = OperatingSystem.IsWindows() || OperatingSystem.IsMacOS() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        while (!string.IsNullOrEmpty(current))
        {
            try
            {
                var attrs = File.GetAttributes(current);
                if ((attrs & FileAttributes.ReparsePoint) != 0 || new FileInfo(current).LinkTarget is not null)
                {
                    throw new SsisEngineException(
                        SsisEngineErrorCodes.PathSecurityError,
                        $"Refusing to load companion assembly through symlink or reparse point '{Path.GetFileName(current)}'.");
                }
            }
            catch (Exception ex) when (ex is FileNotFoundException or DirectoryNotFoundException)
            {
                // Non-existent path segment; handled by File.ReadAllBytes.
            }

            if (current.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar).Equals(normalizedRoot, cmp))
            {
                break;
            }
            current = Path.GetDirectoryName(current);
        }
    }

    protected override IntPtr LoadUnmanagedDll(string unmanagedDllName)
    {
        // Pure-IL facade plugins are forbidden from loading arbitrary native DLLs.
        return IntPtr.Zero;
    }
}

public sealed record DtsFacadeExecutionResult(
    SsisTaskExecutionOutcome Outcome,
    IlPortabilityScanResult IlScan,
    WeakReference LoadContextWeakRef);

/// <summary>
/// Clean-room host for executing pure-IL <c>net472</c> custom Control Flow <c>Task</c> assemblies and
/// pure-IL Tier A <c>net472</c> Script Task assemblies (<c>Microsoft.SqlServer.ScriptTask.dll</c>)
/// inside an isolated collectible <see cref="PluginAlc"/>.
/// <para>
/// Enforces Workspace Trust, optional SHA-256 pin verification, and upfront <see cref="IlPortabilityScanner"/>
/// (<c>PEReader</c>) classification BEFORE loading any assembly into memory.
/// </para>
/// </summary>
public static class ManagedDtsFacadeHost
{
    public static readonly string[] RequiredShimFileNames =
    [
        "Microsoft.SqlServer.ManagedDTS.dll",
        "Microsoft.SqlServer.PipelineHost.dll",
        "Microsoft.SqlServer.DTSPipelineWrap.dll",
        "Microsoft.SqlServer.DTSRuntimeWrap.dll",
        "Microsoft.SqlServer.ScriptTask.dll",
        "Microsoft.SqlServer.TxScript.dll",
    ];

    public static string LocateFacadeShimDirectory(string? explicitOverride = null)
    {
        if (!string.IsNullOrWhiteSpace(explicitOverride))
        {
            var full = Path.GetFullPath(explicitOverride);
            if (HasAllRequiredShims(full)) return full;
            throw new SsisEngineException(
                SsisEngineErrorCodes.ScriptLoadError,
                $"Configured DtsFacade shim directory '{full}' does not contain all 6 required TypeForwardedTo shims.");
        }

        var candidates = new List<string>
        {
            Path.Combine(AppContext.BaseDirectory, "dts-facade"),
        };
        var asmDir = Path.GetDirectoryName(typeof(ManagedDtsFacadeHost).Assembly.Location);
        if (!string.IsNullOrWhiteSpace(asmDir))
        {
            candidates.Add(Path.Combine(asmDir, "dts-facade"));
        }

        foreach (var candidate in candidates.Distinct(StringComparer.OrdinalIgnoreCase))
        {
            if (HasAllRequiredShims(candidate))
            {
                return candidate;
            }
        }

        throw new SsisEngineException(
            SsisEngineErrorCodes.ScriptLoadError,
            $"Could not locate the private dts-facade/ shim directory containing all 6 TypeForwardedTo shims (searched: {string.Join(", ", candidates)}).");
    }

    public static bool HasAllRequiredShims(string directory)
    {
        if (!Directory.Exists(directory)) return false;
        foreach (var file in RequiredShimFileNames)
        {
            if (!File.Exists(Path.Combine(directory, file)))
            {
                return false;
            }
        }
        return true;
    }

    /// <summary>
    /// Executes an installed, verified plugin bundle task via <see cref="PluginBundleStore.VerifyForExecution"/>.
    /// </summary>
    public static Task<DtsFacadeExecutionResult> ExecutePluginTaskAsync(
        PluginBundleStore store,
        string pluginId,
        string pluginVersion,
        SsisTaskExecutionContext context,
        CancellationToken cancellationToken = default,
        string? targetTypeName = null)
    {
        ArgumentNullException.ThrowIfNull(store);
        ArgumentNullException.ThrowIfNull(context);

        var opts = context.RuntimeState.Options;
        var verified = store.VerifyForExecution(
            id: pluginId,
            version: pluginVersion,
            workspaceTrusted: opts.WorkspaceTrusted,
            workspaceRoot: opts.WorkspaceRoot,
            requireWorkspacePin: opts.RequireWorkspacePluginPin,
            trustedPublisherPublicKeysBase64: opts.TrustedPluginPublisherKeys);

        return ExecuteCustomTaskAssemblyAsync(
            assemblyPath: verified.EntryAssemblyPath,
            context: context,
            workspaceTrusted: opts.WorkspaceTrusted,
            expectedSha256: verified.EntryAssemblySha256,
            facadeShimDirectory: opts.DtsFacadeShimDirectory,
            targetTypeName: targetTypeName,
            cancellationToken: cancellationToken);
    }

    /// <summary>
    /// Executes a pure-IL <c>net472</c> custom Control Flow <see cref="Microsoft.SqlServer.Dts.Runtime.Task"/>
    /// assembly inside an isolated collectible <see cref="PluginAlc"/>.
    /// </summary>
    public static async Task<DtsFacadeExecutionResult> ExecuteCustomTaskAssemblyAsync(
        string assemblyPath,
        SsisTaskExecutionContext context,
        bool workspaceTrusted,
        string? expectedSha256 = null,
        string? facadeShimDirectory = null,
        string? targetTypeName = null,
        CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(assemblyPath);
        ArgumentNullException.ThrowIfNull(context);

        var (fullPath, assemblyBytes, shimDir, scan) = ValidateAssemblyPreLoad(
            assemblyPath,
            workspaceTrusted,
            expectedSha256,
            facadeShimDirectory,
            context);

        var (variables, modifiedNames) = BuildDtsVariables(context, readOnlyVars: [], readWriteVars: [], includeAllUserVars: true);
        var (connections, leasedConnections) = BuildDtsConnections(context, cancellationToken);
        var events = new FacadeEventsBridge(context.Executable.ObjectName, cancellationToken);
        var logging = new FacadeLoggingBridge(events);
        var dispenser = new VariableDispenser(variables);

        try
        {
            var (outcome, completed, weakRef) = await InvokeCustomTaskInCollectibleAlcAsync(
                fullPath,
                assemblyBytes,
                shimDir,
                context.Executable.ObjectName,
                targetTypeName,
                context.Executable.RawObjectData,
                connections,
                dispenser,
                events,
                logging,
                context.RuntimeState.Options.ScriptStopGracePeriod,
                cancellationToken).ConfigureAwait(false);

            if (completed)
            {
                FlushEventsAndVariables(context, events, variables, modifiedNames, outcome.Succeeded);
            }

            return new DtsFacadeExecutionResult(outcome, scan, weakRef);
        }
        finally
        {
            await DisposeLeasedConnectionsAsync(leasedConnections).ConfigureAwait(false);
        }
    }

    /// <summary>
    /// Executes a pure-IL Tier A <c>net472</c> Script Task assembly (referencing
    /// <c>Microsoft.SqlServer.ScriptTask.dll</c> / <see cref="VSTARTScriptObjectModelBase"/>)
    /// inside an isolated collectible <see cref="PluginAlc"/>.
    /// </summary>
    public static async Task<DtsFacadeExecutionResult> ExecuteTierAScriptAssemblyAsync(
        string assemblyPath,
        SsisTaskExecutionContext context,
        IReadOnlyList<string> readOnlyVariables,
        IReadOnlyList<string> readWriteVariables,
        bool workspaceTrusted,
        string? expectedSha256 = null,
        string? facadeShimDirectory = null,
        CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(assemblyPath);
        ArgumentNullException.ThrowIfNull(context);

        var (fullPath, assemblyBytes, shimDir, scan) = ValidateAssemblyPreLoad(
            assemblyPath,
            workspaceTrusted,
            expectedSha256,
            facadeShimDirectory,
            context);

        var includeAll = readOnlyVariables.Count == 0 && readWriteVariables.Count == 0;
        var (variables, modifiedNames) = BuildDtsVariables(context, readOnlyVariables, readWriteVariables, includeAll);
        var (connections, leasedConnections) = BuildDtsConnections(context, cancellationToken);
        var events = new FacadeEventsBridge(context.Executable.ObjectName, cancellationToken);
        var logging = new FacadeLoggingBridge(events);
        var scriptModel = new ScriptObjectModel(variables, connections, events, logging);

        try
        {
            var (outcome, completed, weakRef) = await InvokeTierAScriptInCollectibleAlcAsync(
                fullPath,
                assemblyBytes,
                shimDir,
                context.Executable.ObjectName,
                scriptModel,
                context.RuntimeState.Options.ScriptStopGracePeriod,
                cancellationToken).ConfigureAwait(false);

            if (completed)
            {
                FlushEventsAndVariables(context, events, variables, modifiedNames, outcome.Succeeded);
            }

            return new DtsFacadeExecutionResult(outcome, scan, weakRef);
        }
        finally
        {
            await DisposeLeasedConnectionsAsync(leasedConnections).ConfigureAwait(false);
        }
    }

    private static (string FullPath, byte[] AssemblyBytes, string ShimDir, IlPortabilityScanResult Scan) ValidateAssemblyPreLoad(
        string assemblyPath,
        bool workspaceTrusted,
        string? expectedSha256,
        string? facadeShimDirectory,
        SsisTaskExecutionContext context)
    {
        if (!workspaceTrusted)
        {
            throw new SsisEngineException(
                PluginErrorCodes.UntrustedWorkspace,
                $"Refusing to load assembly '{Path.GetFileName(assemblyPath)}' via ManagedDtsFacadeHost in Restricted (Untrusted) Mode.");
        }

        var fullPath = Path.GetFullPath(assemblyPath);
        if (!File.Exists(fullPath))
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.ScriptLoadError,
                $"Assembly '{fullPath}' was not found.");
        }

        var attrs = File.GetAttributes(fullPath);
        if ((attrs & (FileAttributes.Directory | FileAttributes.ReparsePoint | FileAttributes.Device)) != 0
            || new FileInfo(fullPath).LinkTarget is not null)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.PathSecurityError,
                $"Assembly '{fullPath}' must be a regular local file (symlinks/reparse points are forbidden).");
        }

        // Single-read assembly bytes so SHA-256 verification, PEReader scan, and ALC LoadFromStream
        // operate on the exact same in-memory byte buffer (eliminates disk TOCTOU).
        var assemblyBytes = File.ReadAllBytes(fullPath);

        if (!string.IsNullOrWhiteSpace(expectedSha256))
        {
            var actualHex = Convert.ToHexString(SHA256.HashData(assemblyBytes)).ToLowerInvariant();
            var expectedBytes = System.Text.Encoding.ASCII.GetBytes(expectedSha256.Trim().ToLowerInvariant());
            var actualBytes = System.Text.Encoding.ASCII.GetBytes(actualHex);
            if (expectedBytes.Length != actualBytes.Length || !CryptographicOperations.FixedTimeEquals(expectedBytes, actualBytes))
            {
                throw new SsisEngineException(
                    PluginErrorCodes.DigestMismatch,
                    $"SHA-256 pin mismatch for '{Path.GetFileName(fullPath)}': expected {expectedSha256[..Math.Min(12, expectedSha256.Length)]}…, got {actualHex[..12]}….");
            }
        }

        // Run zero-execution static PEReader portability scan BEFORE loading into PluginAlc.
        var scan = IlPortabilityScanner.ScanBytes(assemblyBytes, Path.GetFileName(fullPath));
        if (!scan.IsCrossPlatformCompatible)
        {
            var reason = scan.Findings.FirstOrDefault(f => f.Severity == "blocker")?.Message
                ?? "Failed static PEReader cross-platform IL scan.";
            throw new SsisEngineException(
                SsisEngineErrorCodes.UnsupportedTask,
                $"Assembly '{scan.AssemblyName}' rejected by static PEReader portability classifier: {reason}");
        }

        if (scan.HasDynamicReflectionWarnings)
        {
            foreach (var w in scan.Findings.Where(f => string.Equals(f.Kind, "dynamicReflection", StringComparison.Ordinal)))
            {
                context.RuntimeState.Telemetry.EmitLog("warning", context.Executable.ObjectName, w.Message);
            }
        }

        var shimDir = LocateFacadeShimDirectory(facadeShimDirectory);
        return (fullPath, assemblyBytes, shimDir, scan);
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static async Task<(SsisTaskExecutionOutcome Outcome, bool Completed, WeakReference AlcWeakRef)> InvokeCustomTaskInCollectibleAlcAsync(
        string fullPath,
        byte[] assemblyBytes,
        string shimDir,
        string taskName,
        string? targetTypeName,
        XElement? rawObjectData,
        DtsConnections connections,
        VariableDispenser dispenser,
        FacadeEventsBridge events,
        FacadeLoggingBridge logging,
        TimeSpan stopGracePeriod,
        CancellationToken cancellationToken)
    {
        var alc = new PluginAlc($"DtsFacade-Task-{taskName}-{Guid.NewGuid():N}", fullPath, shimDir);
        var weakRef = new WeakReference(alc, trackResurrection: true);
        try
        {
            Assembly assembly;
            using (var ms = new MemoryStream(assemblyBytes, writable: false))
            {
                assembly = alc.LoadFromStream(ms);
            }
            var taskType = FindCustomTaskType(assembly, targetTypeName)
                ?? throw new SsisEngineException(
                    SsisEngineErrorCodes.ScriptLoadError,
                    $"No concrete Microsoft.SqlServer.Dts.Runtime.Task subclass was found in '{Path.GetFileName(fullPath)}'.");

            if (Activator.CreateInstance(taskType) is not Microsoft.SqlServer.Dts.Runtime.Task dtsTask)
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.ScriptLoadError,
                    $"Type '{taskType.FullName}' did not match AssemblyLoadContext.Default Microsoft.SqlServer.Dts.Runtime.Task identity.");
            }

            if (dtsTask is IDTSComponentPersist persist && rawObjectData is not null)
            {
                var xmlDoc = new XmlDocument { XmlResolver = null };
                using var reader = rawObjectData.CreateReader();
                xmlDoc.Load(reader);
                if (xmlDoc.DocumentElement is not null)
                {
                    persist.LoadFromXML(xmlDoc.DocumentElement, events);
                }
            }

            var runTask = System.Threading.Tasks.Task.Run(() =>
            {
                dtsTask.InitializeTask(connections, dispenser, events, logging, null, null, null);
                var validation = dtsTask.Validate(connections, dispenser, events, logging);
                if (validation is DTSExecResult.Failure or DTSExecResult.Canceled)
                {
                    return validation;
                }
                return dtsTask.Execute(connections, dispenser, events, logging, null);
            }, CancellationToken.None);

            var (finished, execResult) = await AwaitWithStopGraceAsync(runTask, stopGracePeriod, cancellationToken).ConfigureAwait(false);
            if (!finished)
            {
                return (
                    SsisTaskExecutionOutcome.Failure($"DtsFacade task '{taskName}' did not stop within grace period after cancellation."),
                    Completed: false,
                    weakRef);
            }

            return execResult is DTSExecResult.Success or DTSExecResult.Completion
                ? (SsisTaskExecutionOutcome.Success(), Completed: true, weakRef)
                : (SsisTaskExecutionOutcome.Failure($"DtsFacade task '{taskName}' returned DTSExecResult.{execResult}."), Completed: true, weakRef);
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
            var inner = ex is TargetInvocationException tie && tie.InnerException is not null ? tie.InnerException : ex;
            return (
                SsisTaskExecutionOutcome.Failure($"DtsFacade task '{taskName}' threw {inner.GetType().Name}: {inner.Message}"),
                Completed: true,
                weakRef);
        }
        finally
        {
            alc.Unload();
        }
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static async Task<(SsisTaskExecutionOutcome Outcome, bool Completed, WeakReference AlcWeakRef)> InvokeTierAScriptInCollectibleAlcAsync(
        string fullPath,
        byte[] assemblyBytes,
        string shimDir,
        string taskName,
        ScriptObjectModel scriptModel,
        TimeSpan stopGracePeriod,
        CancellationToken cancellationToken)
    {
        var alc = new PluginAlc($"DtsFacade-TierA-{taskName}-{Guid.NewGuid():N}", fullPath, shimDir);
        var weakRef = new WeakReference(alc, trackResurrection: true);
        try
        {
            Assembly assembly;
            using (var ms = new MemoryStream(assemblyBytes, writable: false))
            {
                assembly = alc.LoadFromStream(ms);
            }
            var scriptType = FindTierAScriptType(assembly)
                ?? throw new SsisEngineException(
                    SsisEngineErrorCodes.ScriptLoadError,
                    $"No concrete VSTARTScriptObjectModelBase entry point was found in '{Path.GetFileName(fullPath)}'.");

            if (Activator.CreateInstance(scriptType) is not VSTARTScriptObjectModelBase scriptInstance)
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.ScriptLoadError,
                    $"Type '{scriptType.FullName}' did not match AssemblyLoadContext.Default VSTARTScriptObjectModelBase identity.");
            }

            var mainMethod = scriptType.GetMethod(
                "Main",
                BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.Instance,
                binder: null,
                types: Type.EmptyTypes,
                modifiers: null)
                ?? throw new SsisEngineException(
                    SsisEngineErrorCodes.ScriptLoadError,
                    $"Tier A Script Task type '{scriptType.FullName}' has no parameterless Main() method.");

            scriptInstance.Dts = scriptModel;

            var runTask = System.Threading.Tasks.Task.Run(() =>
            {
                mainMethod.Invoke(scriptInstance, null);
                return (DTSExecResult)scriptModel.TaskResult;
            }, CancellationToken.None);

            var (finished, execResult) = await AwaitWithStopGraceAsync(runTask, stopGracePeriod, cancellationToken).ConfigureAwait(false);
            if (!finished)
            {
                return (
                    SsisTaskExecutionOutcome.Failure($"Tier A Script Task '{taskName}' did not stop within grace period after cancellation."),
                    Completed: false,
                    weakRef);
            }

            return execResult is DTSExecResult.Success or DTSExecResult.Completion
                ? (SsisTaskExecutionOutcome.Success(), Completed: true, weakRef)
                : (SsisTaskExecutionOutcome.Failure($"Tier A Script Task '{taskName}' set Dts.TaskResult = {execResult}."), Completed: true, weakRef);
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
            var inner = ex is TargetInvocationException tie && tie.InnerException is not null ? tie.InnerException : ex;
            return (
                SsisTaskExecutionOutcome.Failure($"Tier A Script Task '{taskName}' threw {inner.GetType().Name}: {inner.Message}"),
                Completed: true,
                weakRef);
        }
        finally
        {
            alc.Unload();
        }
    }

    private static async Task<(bool Finished, DTSExecResult Result)> AwaitWithStopGraceAsync(
        Task<DTSExecResult> runTask,
        TimeSpan stopGracePeriod,
        CancellationToken cancellationToken)
    {
        if (cancellationToken.CanBeCanceled)
        {
            var cancelTcs = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            using var reg = cancellationToken.Register(() => cancelTcs.TrySetResult(true));
            var completed = await System.Threading.Tasks.Task.WhenAny(runTask, cancelTcs.Task).ConfigureAwait(false);
            if (ReferenceEquals(completed, cancelTcs.Task))
            {
                var grace = stopGracePeriod > TimeSpan.Zero ? stopGracePeriod : TimeSpan.FromMilliseconds(250);
                var graceDone = await System.Threading.Tasks.Task.WhenAny(runTask, System.Threading.Tasks.Task.Delay(grace)).ConfigureAwait(false);
                if (!ReferenceEquals(graceDone, runTask))
                {
                    return (false, DTSExecResult.Canceled);
                }
            }
        }
        return (true, await runTask.ConfigureAwait(false));
    }

    private static Type? FindCustomTaskType(Assembly assembly, string? targetTypeName)
    {
        var types = SafeGetTypes(assembly)
            .Where(t => t.IsClass && !t.IsAbstract && typeof(Microsoft.SqlServer.Dts.Runtime.Task).IsAssignableFrom(t))
            .ToList();
        if (types.Count == 0) return null;

        if (!string.IsNullOrWhiteSpace(targetTypeName))
        {
            var shortName = targetTypeName.Split(',')[0].Trim();
            var exact = types.FirstOrDefault(t =>
                string.Equals(t.FullName, shortName, StringComparison.OrdinalIgnoreCase)
                || string.Equals(t.Name, shortName, StringComparison.OrdinalIgnoreCase));
            if (exact is not null) return exact;
        }

        return types.FirstOrDefault(t => t.GetCustomAttribute<DtsTaskAttribute>() is not null) ?? types[0];
    }

    private static Type? FindTierAScriptType(Assembly assembly)
    {
        var types = SafeGetTypes(assembly)
            .Where(t => t.IsClass && !t.IsAbstract && typeof(VSTARTScriptObjectModelBase).IsAssignableFrom(t))
            .ToList();
        if (types.Count == 0) return null;

        return types.FirstOrDefault(t => t.GetCustomAttribute<SSISScriptTaskEntryPointAttribute>() is not null)
            ?? types.FirstOrDefault(t => t.Name.Equals("ScriptMain", StringComparison.OrdinalIgnoreCase))
            ?? types[0];
    }

    private static Type[] SafeGetTypes(Assembly assembly)
    {
        try
        {
            return assembly.GetTypes();
        }
        catch (ReflectionTypeLoadException ex)
        {
            return ex.Types.Where(t => t is not null).Cast<Type>().ToArray();
        }
    }

    private static (Variables Variables, HashSet<string> ModifiedNames) BuildDtsVariables(
        SsisTaskExecutionContext context,
        IReadOnlyList<string> readOnlyVars,
        IReadOnlyList<string> readWriteVars,
        bool includeAllUserVars)
    {
        var vars = new Variables();
        var modified = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        void Bind(string rawName, bool isReadOnly)
        {
            if (string.IsNullOrWhiteSpace(rawName)) return;
            var trimmed = rawName.Trim();
            if (!context.RuntimeState.TryGetVariableValue(context.Scope, trimmed, out var val)) return;
            var (ns, name) = SplitQualifiedName(trimmed);
            vars.Add(new Variable(
                name: name,
                @namespace: ns,
                value: val,
                readOnly: isReadOnly,
                onChanged: v => modified.Add(v.QualifiedName)));
        }

        foreach (var v in readOnlyVars) Bind(v, isReadOnly: true);
        foreach (var v in readWriteVars) Bind(v, isReadOnly: false);

        if (includeAllUserVars)
        {
            foreach (var v in context.Scope.GetAllVisibleVariables())
            {
                if (v.Namespace.Equals("User", StringComparison.OrdinalIgnoreCase)
                    || v.Namespace.Equals("System", StringComparison.OrdinalIgnoreCase))
                {
                    var isRo = v.ReadOnly || v.Namespace.Equals("System", StringComparison.OrdinalIgnoreCase);
                    vars.Add(new Variable(
                        name: v.Name,
                        @namespace: v.Namespace,
                        value: context.RuntimeState.GetVariableValue(context.Scope, v.QualifiedName),
                        readOnly: isRo,
                        onChanged: changed => modified.Add(changed.QualifiedName)));
                }
            }
        }

        return (vars, modified);
    }

    private static (DtsConnections Connections, System.Collections.Concurrent.ConcurrentDictionary<System.Data.Common.DbConnection, byte> LeasedConnections)
        BuildDtsConnections(SsisTaskExecutionContext context, CancellationToken cancellationToken)
    {
        var list = new DtsConnections();
        var leased = new System.Collections.Concurrent.ConcurrentDictionary<System.Data.Common.DbConnection, byte>();

        foreach (var def in context.RuntimeState.Connections.Definitions)
        {
            Connections.ResolvedSsisConnection? resolved = null;
            string connStr;
            try
            {
                resolved = context.RuntimeState.Connections.ResolveDocument(
                    def,
                    expr => context.RuntimeState.EvaluateStringExpression(expr, context.Scope));
                connStr = resolved.ConnectionString;
                if (resolved.TranslationWarnings is { Count: > 0 })
                {
                    foreach (var warning in resolved.TranslationWarnings)
                    {
                        context.RuntimeState.Telemetry.EmitLog(
                            "warning",
                            context.Executable.ObjectName,
                            $"Connection '{resolved.Name}': {warning}");
                    }
                }
            }
            catch (SsisEngineException)
            {
                connStr = def.ConnectionString ?? string.Empty;
            }

            var capturedResolved = resolved;
            Func<object?, object?>? acquireHandler = null;
            Action<object?>? releaseHandler = null;

            if (capturedResolved is not null
                && capturedResolved.Kind is Connections.SsisEngineConnectionKind.SqlServer or Connections.SsisEngineConnectionKind.Odbc)
            {
                acquireHandler = _ =>
                {
                    var factoryOverride = context.RuntimeState.Options.DbConnectionFactoryOverride;
                    if (factoryOverride is not null)
                    {
                        var overridden = factoryOverride(capturedResolved, cancellationToken).GetAwaiter().GetResult();
                        if (overridden.State != System.Data.ConnectionState.Open)
                        {
                            overridden.Open();
                        }
                        leased.TryAdd(overridden, 0);
                        return overridden;
                    }

                    var (dbConn, isRetained) = context.RuntimeState.Connections
                        .AcquireDbConnectionAsync(capturedResolved, cancellationToken)
                        .GetAwaiter()
                        .GetResult();
                    if (!isRetained)
                    {
                        leased.TryAdd(dbConn, 0);
                    }
                    return dbConn;
                };

                releaseHandler = obj =>
                {
                    if (obj is System.Data.Common.DbConnection dbConn && leased.TryRemove(dbConn, out _))
                    {
                        try { dbConn.Dispose(); } catch { }
                    }
                };
            }

            var cm = new ConnectionManager(
                id: string.IsNullOrWhiteSpace(def.DtsId) ? def.ObjectName : def.DtsId,
                name: def.ObjectName,
                creationName: def.CreationName,
                connectionString: connStr,
                acquireHandler: acquireHandler,
                releaseHandler: releaseHandler)
            {
                RetainSameConnection = capturedResolved?.RetainSameConnection ?? def.RetainSameConnection,
            };
            list.Add(cm);
        }

        return (list, leased);
    }

    private static async System.Threading.Tasks.Task DisposeLeasedConnectionsAsync(
        System.Collections.Concurrent.ConcurrentDictionary<System.Data.Common.DbConnection, byte> leased)
    {
        foreach (var dbConn in leased.Keys)
        {
            if (leased.TryRemove(dbConn, out _))
            {
                try { await dbConn.DisposeAsync().ConfigureAwait(false); } catch { }
            }
        }
    }

    private static void FlushEventsAndVariables(
        SsisTaskExecutionContext context,
        FacadeEventsBridge events,
        Variables variables,
        HashSet<string> modifiedNames,
        bool succeeded)
    {
        foreach (var (severity, subComponent, message, code) in events.Drain())
        {
            context.RuntimeState.Telemetry.EmitLog(
                severity,
                string.IsNullOrWhiteSpace(subComponent) ? context.Executable.ObjectName : subComponent,
                message,
                code);
        }

        if (succeeded)
        {
            foreach (var qualified in modifiedNames)
            {
                if (variables.Contains(qualified) && context.Scope.TryResolve(qualified, out _))
                {
                    context.RuntimeState.SetVariableValue(context.Scope, qualified, variables[qualified].Value);
                }
            }
        }
    }

    private static (string Namespace, string Name) SplitQualifiedName(string qualified)
    {
        var sep = qualified.IndexOf("::", StringComparison.Ordinal);
        return sep > 0
            ? (qualified[..sep].Trim(), qualified[(sep + 2)..].Trim())
            : ("User", qualified.Trim());
    }

    private sealed class FacadeEventsBridge(string defaultSource, CancellationToken ct) : IDTSComponentEvents
    {
        private readonly Lock _gate = new();
        private readonly List<(string Severity, string SubComponent, string Message, int? Code)> _events = [];

        public void FireError(string source, int errorCode, string? subComponent, string description, string? helpFile, int helpContext, string? idofInterfaceWithError)
        {
            lock (_gate) _events.Add(("error", subComponent ?? source ?? defaultSource, description, errorCode));
        }

        public void FireWarning(int warningCode, string? subComponent, string description, string? helpFile, int helpContext)
        {
            lock (_gate) _events.Add(("warning", subComponent ?? defaultSource, description, warningCode));
        }

        public void FireInformation(int informationCode, string? subComponent, string description, string? helpFile, int helpContext, ref bool fireAgain)
        {
            fireAgain = true;
            lock (_gate) _events.Add(("information", subComponent ?? defaultSource, description, informationCode));
        }

        public void FireProgress(string progressDescription, int percentComplete, int progressCountLow, int progressCountHigh, string? subComponent, ref bool fireAgain)
        {
            fireAgain = true;
            lock (_gate) _events.Add(("information", subComponent ?? defaultSource, $"{progressDescription} ({percentComplete}%)", null));
        }

        public void FireCustomEvent(string eventName, string eventText, ref object[]? arguments, string? subComponent, ref bool fireAgain)
        {
            fireAgain = true;
            lock (_gate) _events.Add(("information", subComponent ?? defaultSource, $"[{eventName}] {eventText}", null));
        }

        public bool FireQueryCancel() => ct.IsCancellationRequested;

        public IReadOnlyList<(string Severity, string SubComponent, string Message, int? Code)> Drain()
        {
            lock (_gate)
            {
                var snapshot = _events.ToArray();
                _events.Clear();
                return snapshot;
            }
        }
    }

    private sealed class FacadeLoggingBridge(FacadeEventsBridge events) : IDTSLogging
    {
        public bool Enabled => true;

        public void Log(string eventName, string computerName, string operatorName, string sourceName, string sourceGuid, string executionGuid, string messageText, DateTime startTime, DateTime endTime, int dataCode, ref byte[]? dataBytes)
        {
            var fireAgain = true;
            events.FireInformation(dataCode, sourceName, $"[{eventName}] {messageText}", null, 0, ref fireAgain);
        }
    }
}

/// <summary>
/// <see cref="ISsisTaskRunner"/> routing custom Control Flow tasks backed by verified installed
/// <c>.varia-ssis-pkg.zip</c> bundles through <see cref="ManagedDtsFacadeHost"/>.
/// </summary>
public sealed class ManagedDtsFacadeTaskRunner(PluginBundleStore? pluginStore) : ISsisTaskRunner
{
    public bool CanHandle(DtsxExecutable executable)
    {
        if (pluginStore is null || string.IsNullOrWhiteSpace(executable.CreationName))
        {
            return false;
        }
        return pluginStore.FindPluginForCreationName(executable.CreationName) is not null;
    }

    public async Task<SsisTaskExecutionOutcome> ExecuteAsync(SsisTaskExecutionContext context, CancellationToken cancellationToken)
    {
        if (pluginStore is null)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.UnsupportedTask,
                $"No PluginBundleStore configured for custom task '{context.Executable.ObjectName}'.");
        }

        var opts = context.RuntimeState.Options;
        var matched = pluginStore.FindPluginForCreationName(
            context.Executable.CreationName,
            opts.WorkspaceRoot,
            opts.TrustedPluginPublisherKeys)
            ?? throw new SsisEngineException(
                SsisEngineErrorCodes.UnsupportedTask,
                $"No installed plugin matched CreationName '{context.Executable.CreationName}'.");

        var result = await ManagedDtsFacadeHost.ExecutePluginTaskAsync(
            pluginStore,
            matched.Manifest.Id,
            matched.Manifest.Version,
            context,
            cancellationToken,
            targetTypeName: context.Executable.CreationName).ConfigureAwait(false);

        return result.Outcome;
    }
}
