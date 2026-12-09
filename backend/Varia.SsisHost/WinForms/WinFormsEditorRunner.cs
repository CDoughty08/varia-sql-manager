using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using System.Xml;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;

namespace Varia.SsisHost.WinForms;

internal sealed class WinFormsOpenRequest
{
    public WinFormsOpenRequest(
        string sessionId,
        string targetKind,
        string targetBand,
        string packageXml,
        string? taskId,
        string? taskRefId,
        string? taskName,
        string? componentId,
        string? componentName,
        string? packagePassword = null)
    {
        SessionId = sessionId;
        TargetKind = targetKind;
        TargetBand = targetBand;
        PackageXml = packageXml;
        TaskId = taskId;
        TaskRefId = taskRefId;
        TaskName = taskName;
        ComponentId = componentId;
        ComponentName = componentName;
        PackagePassword = packagePassword;
    }

    public string SessionId { get; }
    public string TargetKind { get; }
    public string TargetBand { get; }
    public string PackageXml { get; }
    public string? TaskId { get; }
    public string? TaskRefId { get; }
    public string? TaskName { get; }
    public string? ComponentId { get; }
    public string? ComponentName { get; }
    public string? PackagePassword { get; }
}

internal sealed class WinFormsOpenOutcome
{
    public WinFormsOpenOutcome(
        bool changed,
        bool cancelled,
        string dialogResult,
        string? updatedXml,
        IReadOnlyList<string> warnings,
        IReadOnlyList<string> errors)
    {
        Changed = changed;
        Cancelled = cancelled;
        DialogResult = dialogResult;
        UpdatedXml = updatedXml;
        Warnings = warnings;
        Errors = errors;
    }

    public bool Changed { get; }
    public bool Cancelled { get; }
    public string DialogResult { get; }
    public string? UpdatedXml { get; }
    public IReadOnlyList<string> Warnings { get; }
    public IReadOnlyList<string> Errors { get; }
}

/// <summary>
/// Loads an SSIS package strictly in memory (Application.LoadFromXml), resolves the target TaskHost or Data Flow
/// component UI via reflection (zero compile-time Microsoft.SqlServer.* refs), builds a dynamic TypeBuilder
/// IServiceProvider, runs IDtsTaskUI / IDtsComponentUI on Varia.SsisHost's [STAThread] StaDispatcher while
/// tracking its native HWND for background bringToFront, and serializes modified XML back in memory on OK.
/// </summary>
internal sealed class WinFormsEditorRunner
{
    private const string ManagedDtsRuntimeNamespace = "Microsoft.SqlServer.Dts.Runtime";
    private const string DesignAssemblySimpleName = "Microsoft.SqlServer.Dts.Design";
    private const string PipelineWrapAssemblySimpleName = "Microsoft.SqlServer.DTSPipelineWrap";

    private readonly RuntimeAssemblyLoader runtimeLoader;
    private readonly DynamicAdapterEmitter adapterEmitter;
    private readonly StaDispatcher staDispatcher;
    private readonly WinFormsModalTracker modalTracker;
    private readonly IWin32WindowFocus windowFocus;
    private readonly RemoteHostPolicyOptions? remotePolicy;

    public WinFormsEditorRunner(
        RuntimeAssemblyLoader runtimeLoader,
        DynamicAdapterEmitter adapterEmitter,
        StaDispatcher staDispatcher,
        WinFormsModalTracker modalTracker,
        IWin32WindowFocus windowFocus,
        RemoteHostPolicyOptions? remotePolicy = null)
    {
        this.runtimeLoader = runtimeLoader ?? throw new ArgumentNullException(nameof(runtimeLoader));
        this.adapterEmitter = adapterEmitter ?? throw new ArgumentNullException(nameof(adapterEmitter));
        this.staDispatcher = staDispatcher ?? throw new ArgumentNullException(nameof(staDispatcher));
        this.modalTracker = modalTracker ?? throw new ArgumentNullException(nameof(modalTracker));
        this.windowFocus = windowFocus ?? throw new ArgumentNullException(nameof(windowFocus));
        this.remotePolicy = remotePolicy;
    }

    public async Task<WinFormsOpenOutcome> RunAsync(WinFormsOpenRequest request, CancellationToken cancellationToken)
    {
        if (request is null) throw new ArgumentNullException(nameof(request));
        cancellationToken.ThrowIfCancellationRequested();

        if (!modalTracker.TryBeginSession(request.SessionId))
            throw new RequestException("BUSY", "Another native Windows SSIS editor dialog is already open.");

        try
        {
            Assembly managedDts;
            try
            {
                managedDts = runtimeLoader.LoadBand(request.TargetBand);
            }
            catch (FileNotFoundException ex)
            {
                throw new RequestException("HOST_UNAVAILABLE", ex.Message);
            }
            catch (BadImageFormatException ex)
            {
                throw new RequestException("HOST_UNAVAILABLE", ex.Message);
            }

            // Best-effort companion loads of Microsoft.SqlServer.Dts.Design and DTSPipelineWrap for the matching band (15.0/16.0/17.0).
            var designAssembly = TryLoadCompanionAssembly(DesignAssemblySimpleName, request.TargetBand);
            var pipelineWrapAssembly = TryLoadCompanionAssembly(PipelineWrapAssemblySimpleName, request.TargetBand);

            using var cancelReg = cancellationToken.Register(() => modalTracker.RequestCloseActive(windowFocus));

            return await staDispatcher.InvokeAsync(
                () =>
                {
                    try
                    {
                        return RunOnStaThread(request, managedDts, designAssembly, pipelineWrapAssembly, cancellationToken);
                    }
                    catch (TargetInvocationException tie) when (tie.InnerException is not null)
                    {
                        if (tie.InnerException is RequestException || tie.InnerException is OperationCanceledException)
                            throw tie.InnerException;
                        if (tie.InnerException is FileNotFoundException fnf && IsMissingSsdtDesignAssembly(fnf.Message))
                            throw new RequestException("HOST_UNAVAILABLE", FormatMissingSsdtAssemblyMessage(fnf.Message));
                        var secrets = string.IsNullOrEmpty(request.PackagePassword) ? null : new[] { request.PackagePassword! };
                        var formatted = Handlers.DtsLoadErrorFormatter.TryFormatDpapiFailure(tie.InnerException, Array.Empty<string>(), secrets);
                        if (formatted is not null)
                            throw new RequestException("SSIS_UNSUPPORTED_PROTECTION_LEVEL", formatted);
                        throw new RequestException("BACKEND_ERROR", $"Native SSIS editor failed ({tie.InnerException.GetType().Name}).");
                    }
                    catch (Exception ex) when (ex is not RequestException && ex is not OperationCanceledException)
                    {
                        var secrets = string.IsNullOrEmpty(request.PackagePassword) ? null : new[] { request.PackagePassword! };
                        var formatted = Handlers.DtsLoadErrorFormatter.TryFormatDpapiFailure(ex, Array.Empty<string>(), secrets);
                        if (formatted is not null)
                            throw new RequestException("SSIS_UNSUPPORTED_PROTECTION_LEVEL", formatted);
                        throw;
                    }
                },
                cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            modalTracker.EndSession(request.SessionId);
        }
    }

    private WinFormsOpenOutcome RunOnStaThread(
        WinFormsOpenRequest request,
        Assembly managedDts,
        Assembly? designAssembly,
        Assembly? pipelineWrapAssembly,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();

        var appType = managedDts.GetType(ManagedDtsRuntimeNamespace + ".Application", throwOnError: false);
        if (appType is null)
            throw new RequestException("HOST_UNAVAILABLE", "Loaded ManagedDTS assembly does not expose Microsoft.SqlServer.Dts.Runtime.Application.");

        var app = Activator.CreateInstance(appType)
            ?? throw new RequestException("BACKEND_ERROR", "Could not instantiate ManagedDTS Application.");

        var eventWarnings = new List<string>();
        var eventErrors = new List<string>();
        var eventsProxy = CreateDtsEventsProxy(managedDts, eventWarnings, eventErrors);

        object package;
        try
        {
            package = LoadPackageFromXmlInMemory(managedDts, app, request.PackageXml, request.PackagePassword, eventsProxy);
        }
        catch (Exception ex) when (ex is not RequestException && ex is not OperationCanceledException)
        {
            var inner = ex is TargetInvocationException tie && tie.InnerException is not null ? tie.InnerException : ex;
            var secrets = string.IsNullOrEmpty(request.PackagePassword) ? null : new[] { request.PackagePassword! };
            var dpapi = Handlers.DtsLoadErrorFormatter.TryFormatDpapiFailure(inner, eventErrors, secrets);
            if (dpapi is not null)
                throw new RequestException("SSIS_UNSUPPORTED_PROTECTION_LEVEL", dpapi);
            throw;
        }
        using var packageLifetime = package as IDisposable;
        // P0-06: Enforce remote-host AllowedRoots and AllowExecuteProcess on decrypted package BEFORE UI instantiation.
        var effectivePolicy = remotePolicy ?? RemoteHostPolicyOptions.FromEnvironment();
        RemoteHostPolicyGuard.ValidateLoadedManagedDtsPackage(package, effectivePolicy);
        var serviceProvider = new DtsDesignServiceProvider(adapterEmitter, package);

        bool accepted;
        string dialogResultName;

        if (string.Equals(request.TargetKind, "component", StringComparison.Ordinal))
        {
            var dataFlowHost = FindExecutable(package, request.TaskId, request.TaskRefId, request.TaskName)
                ?? throw new RequestException("NOT_FOUND", "Target Data Flow task was not found in the SSIS package.");
            var component = FindPipelineComponent(dataFlowHost, request.ComponentId, request.ComponentName, pipelineWrapAssembly)
                ?? throw new RequestException("NOT_FOUND", "Target Data Flow component was not found in the SSIS package.");

            var registeredUiTypes = CollectRegisteredUiTypeNames(app, "PipelineComponentInfos");
            var uiTypeName = ResolveComponentUiTypeName(app, component, pipelineWrapAssembly);
            if (string.IsNullOrWhiteSpace(uiTypeName))
                throw new RequestException("NOT_FOUND", "This Data Flow component does not declare a native WinForms IDtsComponentUI editor.");

            var uiInstance = InstantiateUi(uiTypeName!, "component", managedDts, designAssembly, registeredUiTypes);
            (accepted, dialogResultName) = RunComponentUiOnSta(request.SessionId, uiInstance, component, package, serviceProvider, cancellationToken);
        }
        else
        {
            var taskHost = FindExecutable(package, request.TaskId, request.TaskRefId, request.TaskName)
                ?? throw new RequestException("NOT_FOUND", "Target task was not found in the SSIS package.");

            var registeredUiTypes = CollectRegisteredUiTypeNames(app, "TaskInfos");
            var uiTypeName = ResolveTaskUiTypeName(app, taskHost);
            if (string.IsNullOrWhiteSpace(uiTypeName))
                throw new RequestException("NOT_FOUND", "This task does not declare a native WinForms IDtsTaskUI editor.");

            var uiInstance = InstantiateUi(uiTypeName!, "task", managedDts, designAssembly, registeredUiTypes);
            (accepted, dialogResultName) = RunTaskUiOnSta(request.SessionId, uiInstance, taskHost, serviceProvider, cancellationToken);
        }

        var allWarnings = new List<string>(eventWarnings);
        allWarnings.AddRange(serviceProvider.Warnings);
        var allErrors = new List<string>(eventErrors);
        allErrors.AddRange(serviceProvider.Errors);

        if (!accepted)
        {
            return new WinFormsOpenOutcome(
                changed: false,
                cancelled: true,
                dialogResult: dialogResultName,
                updatedXml: null,
                warnings: allWarnings,
                errors: allErrors);
        }

        string updatedXml;
        try
        {
            updatedXml = SavePackageToXmlInMemory(app, package, eventsProxy);
        }
        catch (Exception ex) when (ex is not RequestException && ex is not OperationCanceledException)
        {
            var inner = ex is TargetInvocationException tie && tie.InnerException is not null ? tie.InnerException : ex;
            var secrets = string.IsNullOrEmpty(request.PackagePassword) ? null : new[] { request.PackagePassword! };
            var dpapi = Handlers.DtsLoadErrorFormatter.TryFormatDpapiFailure(inner, eventErrors, secrets);
            if (dpapi is not null)
                throw new RequestException("SSIS_UNSUPPORTED_PROTECTION_LEVEL", dpapi);
            throw;
        }
        return new WinFormsOpenOutcome(
            changed: true,
            cancelled: false,
            dialogResult: dialogResultName,
            updatedXml: updatedXml,
            warnings: allWarnings,
            errors: allErrors);
    }

    private (bool Accepted, string DialogResultName) RunTaskUiOnSta(
        string sessionId,
        object uiInstance,
        object taskHost,
        IServiceProvider serviceProvider,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        InvokeInitialize(uiInstance, taskHost, serviceProvider);

        var getView = FindGetViewMethod(uiInstance.GetType())
            ?? throw new RequestException("BACKEND_ERROR", "Task UI does not implement IDtsTaskUI.GetView().");

        var view = getView.Invoke(uiInstance, null);
        if (view is null)
            return (false, "None");

        Form? ownedWrapper = null;
        Form dialogForm;
        if (view is Form directForm)
        {
            dialogForm = directForm;
        }
        else if (view is Control control)
        {
            ownedWrapper = new Form
            {
                Text = ReadStringProperty(taskHost, "Name") ?? "SSIS Task Editor",
                StartPosition = FormStartPosition.CenterScreen,
                Width = Math.Max(480, control.Width + 24),
                Height = Math.Max(360, control.Height + 64)
            };
            control.Dock = DockStyle.Fill;
            ownedWrapper.Controls.Add(control);
            dialogForm = ownedWrapper;
        }
        else
        {
            throw new RequestException("BACKEND_ERROR", $"IDtsTaskUI.GetView() returned unsupported type '{view.GetType().Name}'.");
        }

        EventHandler onHandleCreated = (_, _) =>
        {
            if (dialogForm.IsHandleCreated)
            {
                modalTracker.UpdateHandle(sessionId, dialogForm.Handle);
                if (cancellationToken.IsCancellationRequested)
                    windowFocus.RequestClose(dialogForm.Handle);
            }
        };
        EventHandler onShown = (_, _) =>
        {
            if (dialogForm.IsHandleCreated)
                modalTracker.UpdateHandle(sessionId, dialogForm.Handle);
            if (cancellationToken.IsCancellationRequested)
            {
                dialogForm.DialogResult = DialogResult.Cancel;
                dialogForm.Close();
            }
        };

        dialogForm.HandleCreated += onHandleCreated;
        dialogForm.Shown += onShown;
        // H-47: Marshal Form.Close() onto the STA dialog directly on cancel (in addition to WM_CLOSE via windowFocus)
        // so ShowDialog() always exits cleanly before StaDispatcher.InvokeAsync returns and releases modalTracker.
        using var closeFormReg = cancellationToken.Register(() =>
        {
            try
            {
                if (!dialogForm.IsDisposed && dialogForm.IsHandleCreated)
                {
                    dialogForm.BeginInvoke((Action)(() =>
                    {
                        if (!dialogForm.IsDisposed)
                        {
                            dialogForm.DialogResult = DialogResult.Cancel;
                            dialogForm.Close();
                        }
                    }));
                }
            }
            catch { }
        });
        try
        {
            if (dialogForm.IsHandleCreated)
                modalTracker.UpdateHandle(sessionId, dialogForm.Handle);

            cancellationToken.ThrowIfCancellationRequested();
            var result = dialogForm.ShowDialog();
            if (cancellationToken.IsCancellationRequested)
                throw new OperationCanceledException(cancellationToken);
            return (result == DialogResult.OK, result.ToString());
        }
        finally
        {
            dialogForm.HandleCreated -= onHandleCreated;
            dialogForm.Shown -= onShown;
            modalTracker.UpdateHandle(sessionId, IntPtr.Zero);
            try { dialogForm.Dispose(); } catch { }
            if (ownedWrapper is not null && !ReferenceEquals(ownedWrapper, dialogForm))
            {
                try { ownedWrapper.Dispose(); } catch { }
            }
        }
    }

    private (bool Accepted, string DialogResultName) RunComponentUiOnSta(
        string sessionId,
        object uiInstance,
        object componentMetaData,
        object package,
        IServiceProvider serviceProvider,
        CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        InvokeInitialize(uiInstance, componentMetaData, serviceProvider);

        var editMethod = FindEditMethod(uiInstance.GetType())
            ?? throw new RequestException("BACKEND_ERROR", "Component UI does not implement IDtsComponentUI.Edit(...).");

        using var ownerHost = new Form
        {
            ShowInTaskbar = false,
            FormBorderStyle = FormBorderStyle.None,
            StartPosition = FormStartPosition.Manual,
            Width = 1,
            Height = 1,
            Left = -32000,
            Top = -32000
        };
        _ = ownerHost.Handle;

        // Track whichever modal WinForms dialog the 3rd-party IDtsComponentUI.Edit opens so Bring to Front / Cancel can reach it.
        using var handleWatcher = new System.Windows.Forms.Timer { Interval = 50 };
        handleWatcher.Tick += (_, _) =>
        {
            for (var i = Application.OpenForms.Count - 1; i >= 0; i--)
            {
                var open = Application.OpenForms[i];
                if (open is not null && !ReferenceEquals(open, ownerHost) && !open.IsDisposed && open.IsHandleCreated)
                {
                    modalTracker.UpdateHandle(sessionId, open.Handle);
                    if (cancellationToken.IsCancellationRequested)
                    {
                        windowFocus.RequestClose(open.Handle);
                        try
                        {
                            open.DialogResult = DialogResult.Cancel;
                            open.Close();
                        }
                        catch { }
                    }
                    return;
                }
            }
        };
        handleWatcher.Start();

        try
        {
            cancellationToken.ThrowIfCancellationRequested();
            var variables = ReadProperty(package, "Variables");
            var connections = ReadProperty(package, "Connections");
            var editParams = editMethod.GetParameters();
            object?[] invokeArgs;
            if (editParams.Length == 3)
                invokeArgs = new[] { (object?)ownerHost, variables, connections };
            else if (editParams.Length == 1)
                invokeArgs = new object?[] { ownerHost };
            else
                invokeArgs = Array.Empty<object?>();

            var edited = editMethod.Invoke(uiInstance, invokeArgs);
            var accepted = edited is true;
            return (accepted, accepted ? "OK" : "Cancel");
        }
        finally
        {
            handleWatcher.Stop();
            modalTracker.UpdateHandle(sessionId, IntPtr.Zero);
        }
    }

    private static MethodInfo? FindInitializeMethod(Type uiType)
    {
        foreach (var candidate in uiType.GetMethods(BindingFlags.Public | BindingFlags.Instance))
        {
            if (!string.Equals(candidate.Name, "Initialize", StringComparison.Ordinal)) continue;
            var p = candidate.GetParameters();
            if (p.Length == 2 && p[1].ParameterType.IsAssignableFrom(typeof(IServiceProvider)))
                return candidate;
        }
        foreach (var iface in uiType.GetInterfaces())
        {
            if (!string.Equals(iface.Name, "IDtsTaskUI", StringComparison.Ordinal)
                && !string.Equals(iface.Name, "IDtsComponentUI", StringComparison.Ordinal))
                continue;
            foreach (var candidate in iface.GetMethods(BindingFlags.Public | BindingFlags.Instance))
            {
                if (!string.Equals(candidate.Name, "Initialize", StringComparison.Ordinal)) continue;
                var p = candidate.GetParameters();
                if (p.Length == 2 && p[1].ParameterType.IsAssignableFrom(typeof(IServiceProvider)))
                    return candidate;
            }
        }
        return null;
    }

    private static MethodInfo? FindGetViewMethod(Type uiType)
    {
        var direct = uiType.GetMethod("GetView", BindingFlags.Public | BindingFlags.Instance, null, Type.EmptyTypes, null);
        if (direct is not null) return direct;
        foreach (var iface in uiType.GetInterfaces())
        {
            if (!string.Equals(iface.Name, "IDtsTaskUI", StringComparison.Ordinal)) continue;
            var ifaceMethod = iface.GetMethod("GetView", BindingFlags.Public | BindingFlags.Instance, null, Type.EmptyTypes, null);
            if (ifaceMethod is not null) return ifaceMethod;
        }
        return null;
    }

    private static void InvokeInitialize(object uiInstance, object target, IServiceProvider serviceProvider)
    {
        var initMethod = FindInitializeMethod(uiInstance.GetType())
            ?? throw new RequestException("BACKEND_ERROR", $"UI type '{uiInstance.GetType().Name}' does not expose Initialize(target, IServiceProvider).");

        initMethod.Invoke(uiInstance, new[] { target, (object)serviceProvider });
    }

    private static MethodInfo? FindEditMethod(Type uiType)
    {
        MethodInfo? fallback = null;
        foreach (var candidate in uiType.GetMethods(BindingFlags.Public | BindingFlags.Instance))
        {
            if (!string.Equals(candidate.Name, "Edit", StringComparison.Ordinal)) continue;
            var p = candidate.GetParameters();
            if (p.Length == 3) return candidate;
            if (p.Length == 1 || p.Length == 0) fallback = candidate;
        }
        foreach (var iface in uiType.GetInterfaces())
        {
            if (!string.Equals(iface.Name, "IDtsComponentUI", StringComparison.Ordinal)) continue;
            foreach (var candidate in iface.GetMethods(BindingFlags.Public | BindingFlags.Instance))
            {
                if (!string.Equals(candidate.Name, "Edit", StringComparison.Ordinal)) continue;
                var p = candidate.GetParameters();
                if (p.Length == 3) return candidate;
                if (p.Length == 1 || p.Length == 0) fallback = candidate;
            }
        }
        return fallback;
    }

    private object? CreateDtsEventsProxy(Assembly managedDts, List<string> warnings, List<string> errors)
    {
        var eventsInterface = managedDts.GetType(ManagedDtsRuntimeNamespace + ".IDTSEvents", throwOnError: false);
        if (eventsInterface is null || !eventsInterface.IsInterface)
            return null;

        return adapterEmitter.CreateProxy(eventsInterface, new EventsBridge(warnings, errors));
    }

    private static object LoadPackageFromXmlInMemory(Assembly managedDts, object app, string packageXml, string? packagePassword, object? eventsProxy)
    {
        var pkg = ManagedDtsPackageLoader.TryLoadFromXml(managedDts, app, packageXml, packagePassword, eventsProxy);
        if (pkg is not null) return pkg;
        throw new RequestException("BACKEND_ERROR", "ManagedDTS could not load package XML in memory.");
    }

    private static string SavePackageToXmlInMemory(object app, object package, object? eventsProxy)
    {
        // Try Application.SaveToXml(ref string xml, Package pkg, IDTSEvents events) first (standard ManagedDTS signature).
        foreach (var candidate in app.GetType().GetMethods(BindingFlags.Public | BindingFlags.Instance))
        {
            if (!string.Equals(candidate.Name, "SaveToXml", StringComparison.Ordinal)) continue;
            var p = candidate.GetParameters();
            if (p.Length == 3 && p[0].ParameterType == typeof(string).MakeByRefType())
            {
                var args = new object?[] { string.Empty, package, eventsProxy };
                candidate.Invoke(app, args);
                if (args[0] is string xml && !string.IsNullOrWhiteSpace(xml))
                    return xml;
            }
            else if (p.Length == 2 && p[0].ParameterType.IsInstanceOfType(package) && candidate.ReturnType == typeof(string))
            {
                var res = candidate.Invoke(app, new[] { package, eventsProxy });
                if (res is string xml && !string.IsNullOrWhiteSpace(xml))
                    return xml;
            }
            else if (p.Length == 1 && p[0].ParameterType.IsInstanceOfType(package) && candidate.ReturnType == typeof(string))
            {
                var res = candidate.Invoke(app, new[] { package });
                if (res is string xml && !string.IsNullOrWhiteSpace(xml))
                    return xml;
            }
        }

        // Fallback: Package.SaveToXML(ref XmlDocument doc, ...) or Package.SaveToXML(ref string xml, ...).
        foreach (var candidate in package.GetType().GetMethods(BindingFlags.Public | BindingFlags.Instance))
        {
            if (!string.Equals(candidate.Name, "SaveToXML", StringComparison.OrdinalIgnoreCase)) continue;
            var p = candidate.GetParameters();
            if (p.Length >= 1 && p[0].ParameterType == typeof(XmlDocument).MakeByRefType())
            {
                var doc = new XmlDocument();
                var args = new object?[p.Length];
                args[0] = doc;
                for (var i = 1; i < p.Length; i++)
                {
                    if (eventsProxy is not null && p[i].ParameterType.IsInstanceOfType(eventsProxy))
                        args[i] = eventsProxy;
                }
                candidate.Invoke(package, args);
                var resultDoc = (args[0] as XmlDocument) ?? doc;
                if (!string.IsNullOrWhiteSpace(resultDoc.OuterXml))
                    return resultDoc.OuterXml;
            }
            else if (p.Length >= 1 && p[0].ParameterType == typeof(string).MakeByRefType())
            {
                var args = new object?[p.Length];
                args[0] = string.Empty;
                for (var i = 1; i < p.Length; i++)
                {
                    if (eventsProxy is not null && p[i].ParameterType.IsInstanceOfType(eventsProxy))
                        args[i] = eventsProxy;
                }
                candidate.Invoke(package, args);
                if (args[0] is string xml && !string.IsNullOrWhiteSpace(xml))
                    return xml;
            }
        }

        throw new RequestException("BACKEND_ERROR", "ManagedDTS could not serialize the modified package back to XML in memory.");
    }

    private static object? FindExecutable(object container, string? targetId, string? targetRefId, string? targetName)
    {
        // Strict priority passes across the entire tree so duplicate task names across containers/event handlers
        // can NEVER match a task with a different DTSID or RefId!
        var normalizedTargetId = NormalizeGuid(targetId);
        if (!string.IsNullOrEmpty(normalizedTargetId))
        {
            var byId = SearchExecutables(container, exec =>
                string.Equals(NormalizeGuid(ReadStringProperty(exec, "ID") ?? ReadStringProperty(exec, "DtsId")), normalizedTargetId, StringComparison.OrdinalIgnoreCase),
                depth: 0);
            if (byId is not null) return byId;
        }

        if (!string.IsNullOrEmpty(targetRefId))
        {
            var byRef = SearchExecutables(container, exec =>
                string.Equals(ReadStringProperty(exec, "RefId") ?? ReadStringProperty(exec, "PackagePath"), targetRefId, StringComparison.OrdinalIgnoreCase),
                depth: 0);
            if (byRef is not null) return byRef;
        }

        // Only fall back to Name when neither ID nor RefId was supplied.
        if (string.IsNullOrEmpty(normalizedTargetId) && string.IsNullOrEmpty(targetRefId) && !string.IsNullOrEmpty(targetName))
        {
            return SearchExecutables(container, exec =>
                string.Equals(ReadStringProperty(exec, "Name") ?? ReadStringProperty(exec, "ObjectName"), targetName, StringComparison.OrdinalIgnoreCase),
                depth: 0);
        }

        return null;
    }

    private static object? SearchExecutables(object container, Func<object, bool> predicate, int depth)
    {
        if (depth > 32) return null;

        if (ReadProperty(container, "Executables") is IEnumerable executables)
        {
            foreach (var exec in executables)
            {
                if (exec is null) continue;
                if (predicate(exec))
                    return exec;

                var nested = SearchExecutables(exec, predicate, depth + 1);
                if (nested is not null) return nested;
            }
        }

        if (ReadProperty(container, "EventHandlers") is IEnumerable handlers)
        {
            foreach (var handler in handlers)
            {
                if (handler is null) continue;
                var inHandler = SearchExecutables(handler, predicate, depth + 1);
                if (inHandler is not null) return inHandler;
            }
        }

        return null;
    }

    private static object? FindPipelineComponent(object dataFlowHost, string? componentId, string? componentName, Assembly? pipelineWrapAssembly)
    {
        var inner = ReadProperty(dataFlowHost, "InnerObject") ?? dataFlowHost;
        var mainPipeIf = pipelineWrapAssembly?.GetType("Microsoft.SqlServer.Dts.Pipeline.Wrapper.MainPipe", throwOnError: false);
        var compMetaIf = pipelineWrapAssembly?.GetType("Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSComponentMetaData100", throwOnError: false);
        var components = ReadComOrClrProperty(inner, "ComponentMetaDataCollection", mainPipeIf) as IEnumerable;
        if (components is null) return null;

        var list = new List<object>();
        foreach (var comp in components)
        {
            if (comp is not null) list.Add(comp);
        }

        // Strict priority: if componentId was specified, match ONLY by ID / IdentificationString (never silently fall back to Name).
        if (!string.IsNullOrEmpty(componentId))
        {
            for (var i = 0; i < list.Count; i++)
            {
                var comp = list[i];
                var idVal = ReadComOrClrProperty(comp, "ID", compMetaIf)?.ToString();
                var identVal = ReadComOrClrProperty(comp, "IdentificationString", compMetaIf) as string;
                if (string.Equals(idVal, componentId, StringComparison.OrdinalIgnoreCase)
                    || string.Equals(identVal, componentId, StringComparison.OrdinalIgnoreCase))
                    return comp;
            }
            return null;
        }

        if (!string.IsNullOrEmpty(componentName))
        {
            for (var i = 0; i < list.Count; i++)
            {
                var comp = list[i];
                var name = ReadComOrClrProperty(comp, "Name", compMetaIf) as string;
                if (string.Equals(name, componentName, StringComparison.OrdinalIgnoreCase))
                    return comp;
            }
        }
        return null;
    }

    private static HashSet<string> CollectRegisteredUiTypeNames(object app, string collectionPropertyName)
    {
        var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (ReadProperty(app, collectionPropertyName) is not IEnumerable infos)
            return set;
        foreach (var info in infos)
        {
            if (info is null) continue;
            var ui = ReadStringProperty(info, "UITypeName");
            if (!string.IsNullOrWhiteSpace(ui))
            {
                var trimmed = ui!.Trim();
                set.Add(trimmed);
                var normalized = NormalizeTypeAndAssembly(trimmed);
                if (!string.IsNullOrEmpty(normalized))
                    set.Add(normalized!);
            }
        }
        return set;
    }

    private static string? ResolveTaskUiTypeName(object app, object taskHost)
    {
        // H-45: Prefer registered TaskInfos catalog over untrusted .dtsx UITypeName attributes!
        var creationName = ReadStringProperty(taskHost, "CreationName");
        if (!string.IsNullOrWhiteSpace(creationName) && ReadProperty(app, "TaskInfos") is IEnumerable taskInfos)
        {
            foreach (var info in taskInfos)
            {
                if (info is null) continue;
                var infoCreation = ReadStringProperty(info, "CreationName");
                var infoName = ReadStringProperty(info, "Name") ?? ReadStringProperty(info, "TaskName");
                if (string.Equals(infoCreation, creationName, StringComparison.OrdinalIgnoreCase)
                    || string.Equals(infoName, creationName, StringComparison.OrdinalIgnoreCase))
                {
                    var ui = ReadStringProperty(info, "UITypeName");
                    if (!string.IsNullOrWhiteSpace(ui)) return ui;
                }
            }
        }

        var direct = ReadStringProperty(taskHost, "UITypeName");
        if (!string.IsNullOrWhiteSpace(direct)) return direct;

        var inner = ReadProperty(taskHost, "InnerObject");
        if (inner is not null)
        {
            var innerUi = ReadStringProperty(inner, "UITypeName");
            if (!string.IsNullOrWhiteSpace(innerUi)) return innerUi;

            foreach (var attr in inner.GetType().GetCustomAttributes(inherit: true))
            {
                var attrUi = ReadStringProperty(attr, "UITypeName");
                if (!string.IsNullOrWhiteSpace(attrUi)) return attrUi;
            }
        }
        return null;
    }

    private static string? ResolveComponentUiTypeName(object app, object componentMetaData, Assembly? pipelineWrapAssembly = null)
    {
        var compMetaIf = pipelineWrapAssembly?.GetType("Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSComponentMetaData100", throwOnError: false);
        var customPropIf = pipelineWrapAssembly?.GetType("Microsoft.SqlServer.Dts.Pipeline.Wrapper.IDTSCustomProperty100", throwOnError: false);

        // H-45: Prefer registered PipelineComponentInfos catalog over untrusted .dtsx UITypeName attributes!
        var classId = ReadComOrClrProperty(componentMetaData, "ComponentClassID", compMetaIf) as string;
        var userComponentType = ReadCustomPropertyString(componentMetaData, "UserComponentTypeName", compMetaIf, customPropIf);
        if ((!string.IsNullOrWhiteSpace(classId) || !string.IsNullOrWhiteSpace(userComponentType))
            && ReadProperty(app, "PipelineComponentInfos") is IEnumerable infos)
        {
            foreach (var info in infos)
            {
                if (info is null) continue;
                var infoCreation = ReadStringProperty(info, "CreationName");
                if ((!string.IsNullOrWhiteSpace(userComponentType) && string.Equals(infoCreation, userComponentType, StringComparison.OrdinalIgnoreCase))
                    || (!string.IsNullOrWhiteSpace(classId) && string.Equals(infoCreation, classId, StringComparison.OrdinalIgnoreCase)))
                {
                    var ui = ReadStringProperty(info, "UITypeName");
                    if (!string.IsNullOrWhiteSpace(ui)) return ui;
                }
            }
        }

        var direct = ReadComOrClrProperty(componentMetaData, "UITypeName", compMetaIf) as string;
        if (!string.IsNullOrWhiteSpace(direct)) return direct;
        return null;
    }

    private static string? ReadCustomPropertyString(object componentMetaData, string propertyName, Type? compMetaIf, Type? customPropIf)
    {
        if (ReadComOrClrProperty(componentMetaData, "CustomPropertyCollection", compMetaIf) is not IEnumerable props)
            return null;
        foreach (var prop in props)
        {
            if (prop is null) continue;
            var name = ReadComOrClrProperty(prop, "Name", customPropIf) as string;
            if (string.Equals(name, propertyName, StringComparison.OrdinalIgnoreCase))
                return ReadComOrClrProperty(prop, "Value", customPropIf) as string;
        }
        return null;
    }

    internal static bool IsAllowedUiTypeName(
        string? uiTypeName,
        IReadOnlyCollection<string>? registeredUiTypes,
        Assembly? managedDts,
        Assembly? designAssembly)
    {
        if (string.IsNullOrWhiteSpace(uiTypeName)) return false;
        var trimmed = uiTypeName!.Trim();
        if (trimmed.Length > 512) return false;
        // Reject path characters, generic-argument smuggling, array/pointer types, or control chars.
        for (var i = 0; i < trimmed.Length; i++)
        {
            var ch = trimmed[i];
            if (char.IsControl(ch) || ch == '\\' || ch == '/' || ch == ':' || ch == '[' || ch == ']' || ch == '*' || ch == '&')
                return false;
        }

        // 1. Registered in ManagedDTS TaskInfos / PipelineComponentInfos (supports installed 3rd-party extensions).
        if (registeredUiTypes is not null && registeredUiTypes.Count > 0)
        {
            var normalized = NormalizeTypeAndAssembly(trimmed);
            foreach (var registered in registeredUiTypes)
            {
                if (string.Equals(registered, trimmed, StringComparison.OrdinalIgnoreCase)
                    || (!string.IsNullOrEmpty(normalized) && string.Equals(registered, normalized, StringComparison.OrdinalIgnoreCase)))
                {
                    return true;
                }
            }
        }

        var parts = trimmed.Split(',');
        var simpleTypeName = parts[0].Trim();
        var assemblySimpleName = parts.Length >= 2 ? parts[1].Trim() : string.Empty;

        // 2. Allowlisted first-party Microsoft SSIS UI assemblies (MUST carry Microsoft SQL Server PublicKeyToken!).
        if (IsAllowlistedSsisUiAssembly(parts))
            return true;

        // 3. Type defined directly inside the loaded ManagedDTS / Design assembly (also supports offline mock assemblies).
        if (managedDts is not null)
        {
            if ((string.IsNullOrEmpty(assemblySimpleName)
                    || string.Equals(assemblySimpleName, managedDts.GetName().Name, StringComparison.OrdinalIgnoreCase))
                && managedDts.GetType(simpleTypeName, throwOnError: false) is not null)
            {
                return true;
            }
        }
        if (designAssembly is not null)
        {
            if ((string.IsNullOrEmpty(assemblySimpleName)
                    || string.Equals(assemblySimpleName, designAssembly.GetName().Name, StringComparison.OrdinalIgnoreCase))
                && designAssembly.GetType(simpleTypeName, throwOnError: false) is not null)
            {
                return true;
            }
        }

        return false;
    }

    private static bool IsAllowlistedSsisUiAssembly(string[] typeNameParts)
    {
        if (typeNameParts is null || typeNameParts.Length < 3) return false;
        var assemblySimpleName = typeNameParts[1].Trim();
        if (string.IsNullOrWhiteSpace(assemblySimpleName)) return false;
        var matchesPrefix = assemblySimpleName.StartsWith("Microsoft.SqlServer.", StringComparison.OrdinalIgnoreCase)
            || assemblySimpleName.StartsWith("Microsoft.DataTransformationServices.", StringComparison.OrdinalIgnoreCase);
        if (!matchesPrefix) return false;

        for (var i = 2; i < typeNameParts.Length; i++)
        {
            var seg = typeNameParts[i].Trim();
            var eq = seg.IndexOf('=');
            if (eq <= 0) continue;
            var key = seg.Substring(0, eq).Trim();
            var val = seg.Substring(eq + 1).Trim();
            if (string.Equals(key, "PublicKeyToken", StringComparison.OrdinalIgnoreCase)
                && string.Equals(val, WindowsManagedDtsLocator.PublicKeyToken, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        return false;
    }

    private static string? NormalizeTypeAndAssembly(string qualifiedTypeName)
    {
        var parts = qualifiedTypeName.Split(',');
        if (parts.Length < 2) return qualifiedTypeName.Trim();
        var typePart = parts[0].Trim();
        var asmPart = parts[1].Trim();
        return typePart.Length > 0 && asmPart.Length > 0 ? typePart + ", " + asmPart : null;
    }

    private static object InstantiateUi(
        string uiTypeName,
        string targetKind,
        Assembly managedDts,
        Assembly? designAssembly,
        IReadOnlyCollection<string>? registeredUiTypes = null)
    {
        // H-45: Validate UITypeName against registered TaskInfos/PipelineComponentInfos or allowlisted SSIS assemblies
        // BEFORE calling Type.GetType so crafted .dtsx UITypeName attributes cannot load arbitrary .NET assemblies!
        if (!IsAllowedUiTypeName(uiTypeName, registeredUiTypes, managedDts, designAssembly))
        {
            throw new RequestException(
                "POLICY_UI_TYPE_DENIED",
                $"WinForms UI type '{uiTypeName}' is not registered in SSIS TaskInfos/PipelineComponentInfos or an allowlisted SSIS assembly.");
        }

        Type? uiType = null;
        Exception? loadError = null;
        try
        {
            uiType = Type.GetType(uiTypeName, throwOnError: true);
        }
        catch (Exception ex)
        {
            loadError = ex;
        }

        if (uiType is null)
        {
            var simpleTypeName = uiTypeName.Split(',')[0].Trim();
            uiType = managedDts.GetType(simpleTypeName, throwOnError: false)
                ?? designAssembly?.GetType(simpleTypeName, throwOnError: false);
        }
        if (uiType is null)
        {
            var missingDesignNote = loadError is not null && loadError.Message.IndexOf("Microsoft.DataTransformationServices.Design", StringComparison.OrdinalIgnoreCase) >= 0
                ? " This component UI requires Microsoft.DataTransformationServices.Design (installed with Visual Studio SSIS / SSDT)."
                : string.Empty;
            throw new RequestException("HOST_UNAVAILABLE", $"Could not load native WinForms editor UI type '{uiTypeName}'.{missingDesignNote}");
        }

        // Validate the SSIS UI contract strictly BEFORE invoking any constructor so a crafted UITypeName
        // in a .dtsx cannot execute arbitrary .NET type constructors.
        ValidateUiContract(uiType, targetKind);

        var instance = Activator.CreateInstance(uiType);
        if (instance is null)
            throw new RequestException("BACKEND_ERROR", $"Could not instantiate native WinForms editor UI type '{uiType.FullName}'.");
        return instance;
    }

    private static void ValidateUiContract(Type uiType, string targetKind)
    {
        if (!uiType.IsClass || uiType.IsAbstract || uiType.IsGenericTypeDefinition || uiType.GetConstructor(Type.EmptyTypes) is null)
            throw new RequestException("INVALID_PARAMS", $"UI type '{uiType.FullName}' is not an instantiable SSIS WinForms editor.");

        if (FindInitializeMethod(uiType) is null)
            throw new RequestException("INVALID_PARAMS", $"UI type '{uiType.FullName}' does not implement SSIS Initialize(target, IServiceProvider).");

        if (string.Equals(targetKind, "component", StringComparison.Ordinal))
        {
            if (FindEditMethod(uiType) is null)
                throw new RequestException("INVALID_PARAMS", $"UI type '{uiType.FullName}' does not implement IDtsComponentUI.Edit(...).");
        }
        else
        {
            var getView = FindGetViewMethod(uiType);
            if (getView is null || (!typeof(Control).IsAssignableFrom(getView.ReturnType) && getView.ReturnType != typeof(object)))
                throw new RequestException("INVALID_PARAMS", $"UI type '{uiType.FullName}' does not implement IDtsTaskUI.GetView().");
        }
    }

    private static Assembly? TryLoadCompanionAssembly(string simpleName, string band) =>
        DtsPipelineComReflector.TryLoadCompanionAssembly(simpleName, band);

    private static bool IsMissingSsdtDesignAssembly(string message) =>
        message.IndexOf("Microsoft.DataTransformationServices.Design", StringComparison.OrdinalIgnoreCase) >= 0
        || message.IndexOf("Microsoft.SqlServer.IntegrationServices.Graph", StringComparison.OrdinalIgnoreCase) >= 0
        || message.IndexOf("Microsoft.DataTransformationServices.Controls", StringComparison.OrdinalIgnoreCase) >= 0;

    private static string FormatMissingSsdtAssemblyMessage(string message)
    {
        var missingName = "Visual Studio SSIS / SSDT design-time assemblies";
        if (message.IndexOf("Microsoft.DataTransformationServices.Design", StringComparison.OrdinalIgnoreCase) >= 0)
            missingName = "Microsoft.DataTransformationServices.Design";
        else if (message.IndexOf("Microsoft.SqlServer.IntegrationServices.Graph", StringComparison.OrdinalIgnoreCase) >= 0)
            missingName = "Microsoft.SqlServer.IntegrationServices.Graph";
        else if (message.IndexOf("Microsoft.DataTransformationServices.Controls", StringComparison.OrdinalIgnoreCase) >= 0)
            missingName = "Microsoft.DataTransformationServices.Controls";
        return $"This native SSIS editor requires {missingName} (installed with Visual Studio SSIS / SSDT), which is not installed on this machine. Use Varia's built-in Property Grid to edit properties directly.";
    }

    private static object? ReadComOrClrProperty(object target, string propertyName, Type? comInterfaceHint) =>
        DtsPipelineComReflector.ReadProperty(target, propertyName, comInterfaceHint);

    private static string? NormalizeGuid(string? value)
    {
        if (string.IsNullOrWhiteSpace(value)) return null;
        return value!.Trim().Trim('{', '}');
    }

    private static object? ReadProperty(object target, string propertyName) =>
        target.GetType().GetProperty(propertyName, BindingFlags.Public | BindingFlags.Instance)?.GetValue(target);

    private static string? ReadStringProperty(object target, string propertyName) =>
        ReadProperty(target, propertyName) as string;

    private sealed class EventsBridge : IDynamicMethodBridge
    {
        private readonly List<string> warnings;
        private readonly List<string> errors;

        public EventsBridge(List<string> warnings, List<string> errors)
        {
            this.warnings = warnings;
            this.errors = errors;
        }

        public object? Invoke(string methodName, object?[] args)
        {
            if (string.Equals(methodName, "OnError", StringComparison.Ordinal))
            {
                var desc = ExtractDescription(args);
                if (!string.IsNullOrWhiteSpace(desc) && errors.Count < 128) errors.Add(desc!);
                return true;
            }
            if (string.Equals(methodName, "OnWarning", StringComparison.Ordinal))
            {
                var desc = ExtractDescription(args);
                if (!string.IsNullOrWhiteSpace(desc) && warnings.Count < 128) warnings.Add(desc!);
                return null;
            }
            if (string.Equals(methodName, "OnQueryCancel", StringComparison.Ordinal))
                return false;
            return null;
        }

        private static string? ExtractDescription(object?[] args)
        {
            for (var i = args.Length - 1; i >= 0; i--)
            {
                if (args[i] is string s && !string.IsNullOrWhiteSpace(s)) return s.Trim();
            }
            return null;
        }
    }
}
