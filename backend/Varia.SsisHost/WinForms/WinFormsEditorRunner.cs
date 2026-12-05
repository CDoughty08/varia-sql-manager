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
        string? componentName)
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

    private readonly RuntimeAssemblyLoader runtimeLoader;
    private readonly DynamicAdapterEmitter adapterEmitter;
    private readonly StaDispatcher staDispatcher;
    private readonly WinFormsModalTracker modalTracker;
    private readonly IWin32WindowFocus windowFocus;

    public WinFormsEditorRunner(
        RuntimeAssemblyLoader runtimeLoader,
        DynamicAdapterEmitter adapterEmitter,
        StaDispatcher staDispatcher,
        WinFormsModalTracker modalTracker,
        IWin32WindowFocus windowFocus)
    {
        this.runtimeLoader = runtimeLoader ?? throw new ArgumentNullException(nameof(runtimeLoader));
        this.adapterEmitter = adapterEmitter ?? throw new ArgumentNullException(nameof(adapterEmitter));
        this.staDispatcher = staDispatcher ?? throw new ArgumentNullException(nameof(staDispatcher));
        this.modalTracker = modalTracker ?? throw new ArgumentNullException(nameof(modalTracker));
        this.windowFocus = windowFocus ?? throw new ArgumentNullException(nameof(windowFocus));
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

            // Best-effort companion load of Microsoft.SqlServer.Dts.Design for the matching band (15.0/16.0/17.0).
            var designAssembly = TryLoadDesignAssembly(request.TargetBand);

            using var cancelReg = cancellationToken.Register(() => modalTracker.RequestCloseActive(windowFocus));

            return await staDispatcher.InvokeAsync(
                () =>
                {
                    try
                    {
                        return RunOnStaThread(request, managedDts, designAssembly, cancellationToken);
                    }
                    catch (TargetInvocationException tie) when (tie.InnerException is not null)
                    {
                        if (tie.InnerException is RequestException || tie.InnerException is OperationCanceledException)
                            throw tie.InnerException;
                        throw new RequestException("BACKEND_ERROR", $"Native SSIS editor failed ({tie.InnerException.GetType().Name}).");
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

        var package = LoadPackageFromXmlInMemory(app, request.PackageXml, eventsProxy);
        using var packageLifetime = package as IDisposable;
        var serviceProvider = new DtsDesignServiceProvider(adapterEmitter, package);

        bool accepted;
        string dialogResultName;

        if (string.Equals(request.TargetKind, "component", StringComparison.Ordinal))
        {
            var dataFlowHost = FindExecutable(package, request.TaskId, request.TaskRefId, request.TaskName)
                ?? throw new RequestException("NOT_FOUND", "Target Data Flow task was not found in the SSIS package.");
            var component = FindPipelineComponent(dataFlowHost, request.ComponentId, request.ComponentName)
                ?? throw new RequestException("NOT_FOUND", "Target Data Flow component was not found in the SSIS package.");

            var uiTypeName = ResolveComponentUiTypeName(app, component);
            if (string.IsNullOrWhiteSpace(uiTypeName))
                throw new RequestException("NOT_FOUND", "This Data Flow component does not declare a native WinForms IDtsComponentUI editor.");

            var uiInstance = InstantiateUi(uiTypeName!, "component", managedDts, designAssembly);
            (accepted, dialogResultName) = RunComponentUiOnSta(request.SessionId, uiInstance, component, package, serviceProvider, cancellationToken);
        }
        else
        {
            var taskHost = FindExecutable(package, request.TaskId, request.TaskRefId, request.TaskName)
                ?? throw new RequestException("NOT_FOUND", "Target task was not found in the SSIS package.");

            var uiTypeName = ResolveTaskUiTypeName(app, taskHost);
            if (string.IsNullOrWhiteSpace(uiTypeName))
                throw new RequestException("NOT_FOUND", "This task does not declare a native WinForms IDtsTaskUI editor.");

            var uiInstance = InstantiateUi(uiTypeName!, "task", managedDts, designAssembly);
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

        var updatedXml = SavePackageToXmlInMemory(app, package, eventsProxy);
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

        var getView = uiInstance.GetType().GetMethod("GetView", BindingFlags.Public | BindingFlags.Instance, null, Type.EmptyTypes, null)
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
        try
        {
            if (dialogForm.IsHandleCreated)
                modalTracker.UpdateHandle(sessionId, dialogForm.Handle);

            cancellationToken.ThrowIfCancellationRequested();
            var result = dialogForm.ShowDialog();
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
                        windowFocus.RequestClose(open.Handle);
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
        return fallback;
    }

    private object? CreateDtsEventsProxy(Assembly managedDts, List<string> warnings, List<string> errors)
    {
        var eventsInterface = managedDts.GetType(ManagedDtsRuntimeNamespace + ".IDTSEvents", throwOnError: false);
        if (eventsInterface is null || !eventsInterface.IsInterface)
            return null;

        return adapterEmitter.CreateProxy(eventsInterface, new EventsBridge(warnings, errors));
    }

    private static object LoadPackageFromXmlInMemory(object app, string packageXml, object? eventsProxy)
    {
        var appType = app.GetType();
        foreach (var candidate in appType.GetMethods(BindingFlags.Public | BindingFlags.Instance))
        {
            if (!string.Equals(candidate.Name, "LoadFromXml", StringComparison.Ordinal)) continue;
            var p = candidate.GetParameters();
            if (p.Length == 2 && p[0].ParameterType == typeof(string))
            {
                var pkg = candidate.Invoke(app, new[] { (object)packageXml, eventsProxy });
                if (pkg is not null) return pkg;
            }
            else if (p.Length == 1 && p[0].ParameterType == typeof(string))
            {
                var pkg = candidate.Invoke(app, new object?[] { packageXml });
                if (pkg is not null) return pkg;
            }
        }
        throw new RequestException("BACKEND_ERROR", "ManagedDTS Application.LoadFromXml could not load package XML in memory.");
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

    private static object? FindPipelineComponent(object dataFlowHost, string? componentId, string? componentName)
    {
        var inner = ReadProperty(dataFlowHost, "InnerObject") ?? dataFlowHost;
        var components = ReadProperty(inner, "ComponentMetaDataCollection") as IEnumerable;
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
                var idVal = ReadProperty(comp, "ID")?.ToString();
                var identVal = ReadStringProperty(comp, "IdentificationString");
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
                var name = ReadStringProperty(comp, "Name");
                if (string.Equals(name, componentName, StringComparison.OrdinalIgnoreCase))
                    return comp;
            }
        }
        return null;
    }

    private static string? ResolveTaskUiTypeName(object app, object taskHost)
    {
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

        var creationName = ReadStringProperty(taskHost, "CreationName");
        if (!string.IsNullOrWhiteSpace(creationName) && ReadProperty(app, "TaskInfos") is IEnumerable taskInfos)
        {
            foreach (var info in taskInfos)
            {
                if (info is null) continue;
                var infoCreation = ReadStringProperty(info, "CreationName");
                var infoName = ReadStringProperty(info, "TaskName");
                if (string.Equals(infoCreation, creationName, StringComparison.OrdinalIgnoreCase)
                    || string.Equals(infoName, creationName, StringComparison.OrdinalIgnoreCase))
                {
                    var ui = ReadStringProperty(info, "UITypeName");
                    if (!string.IsNullOrWhiteSpace(ui)) return ui;
                }
            }
        }
        return null;
    }

    private static string? ResolveComponentUiTypeName(object app, object componentMetaData)
    {
        var direct = ReadStringProperty(componentMetaData, "UITypeName");
        if (!string.IsNullOrWhiteSpace(direct)) return direct;

        var classId = ReadStringProperty(componentMetaData, "ComponentClassID");
        if (!string.IsNullOrWhiteSpace(classId) && ReadProperty(app, "PipelineComponentInfos") is IEnumerable infos)
        {
            foreach (var info in infos)
            {
                if (info is null) continue;
                var infoCreation = ReadStringProperty(info, "CreationName");
                if (string.Equals(infoCreation, classId, StringComparison.OrdinalIgnoreCase))
                {
                    var ui = ReadStringProperty(info, "UITypeName");
                    if (!string.IsNullOrWhiteSpace(ui)) return ui;
                }
            }
        }
        return null;
    }

    private static object InstantiateUi(string uiTypeName, string targetKind, Assembly managedDts, Assembly? designAssembly)
    {
        var uiType = Type.GetType(uiTypeName, throwOnError: false);
        if (uiType is null)
        {
            var simpleTypeName = uiTypeName.Split(',')[0].Trim();
            uiType = managedDts.GetType(simpleTypeName, throwOnError: false)
                ?? designAssembly?.GetType(simpleTypeName, throwOnError: false);
            if (uiType is null)
            {
                foreach (var loaded in AppDomain.CurrentDomain.GetAssemblies())
                {
                    uiType = loaded.GetType(simpleTypeName, throwOnError: false);
                    if (uiType is not null) break;
                }
            }
        }
        if (uiType is null)
            throw new RequestException("HOST_UNAVAILABLE", $"Could not load native WinForms editor UI type '{uiTypeName}'.");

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
            var getView = uiType.GetMethod("GetView", BindingFlags.Public | BindingFlags.Instance, null, Type.EmptyTypes, null);
            if (getView is null || (!typeof(Control).IsAssignableFrom(getView.ReturnType) && getView.ReturnType != typeof(object)))
                throw new RequestException("INVALID_PARAMS", $"UI type '{uiType.FullName}' does not implement IDtsTaskUI.GetView().");
        }
    }

    private static Assembly? TryLoadDesignAssembly(string band)
    {
        foreach (var entry in WindowsManagedDtsLocator.SupportedBands)
        {
            if (!string.Equals(entry.Band, band, StringComparison.Ordinal)) continue;
            var strongName = $"{DesignAssemblySimpleName}, Version={entry.AssemblyVersion}, Culture=neutral, PublicKeyToken={WindowsManagedDtsLocator.PublicKeyToken}";
            try { return Assembly.Load(new AssemblyName(strongName)); }
            catch (Exception ex) when (ex is FileNotFoundException || ex is FileLoadException || ex is BadImageFormatException)
            {
                return null;
            }
        }
        return null;
    }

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
