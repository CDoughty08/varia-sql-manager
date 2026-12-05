using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Reflection;
using Varia.SsisHost.Runtime;

namespace Varia.SsisHost.WinForms;

/// <summary>
/// Dynamically constructs an IServiceProvider backed by Reflection.Emit TypeBuilder proxies for runtime-loaded
/// SSIS design-time services (IDtsConnectionService, IDtsVariableService, IErrorCollectionService,
/// IDtsClipboardService, plus safe no-op stubs for common SSDT GetService probes) with zero compile-time
/// Microsoft.SqlServer.* references.
/// </summary>
internal sealed class DtsDesignServiceProvider : IServiceProvider
{
    private static readonly HashSet<string> SafeNoOpProbeInterfaces = new(StringComparer.Ordinal)
    {
        "IDtsHelpService",
        "IDtsEnvironmentService",
        "IDtsDesignerService",
        "IDtsUIService",
        "IDtsInfoEvents",
        "IHelpService"
    };

    private readonly DynamicAdapterEmitter emitter;
    private readonly object package;
    private readonly ConcurrentDictionary<Type, object> proxyInstances = new();
    private readonly List<string> errors = new();
    private readonly List<string> warnings = new();
    private readonly List<string> probedServiceNames = new();
    private readonly object diagGate = new();

    public DtsDesignServiceProvider(DynamicAdapterEmitter emitter, object package)
    {
        this.emitter = emitter ?? throw new ArgumentNullException(nameof(emitter));
        this.package = package ?? throw new ArgumentNullException(nameof(package));
    }

    public IReadOnlyList<string> Errors
    {
        get { lock (diagGate) return errors.ToArray(); }
    }

    public IReadOnlyList<string> Warnings
    {
        get { lock (diagGate) return warnings.ToArray(); }
    }

    public IReadOnlyList<string> ProbedServiceNames
    {
        get { lock (diagGate) return probedServiceNames.ToArray(); }
    }

    public object? GetService(Type serviceType)
    {
        if (serviceType is null) return null;

        lock (diagGate)
        {
            if (probedServiceNames.Count < 256)
                probedServiceNames.Add(serviceType.FullName ?? serviceType.Name);
        }

        if (serviceType == typeof(IServiceProvider))
            return this;

        if (!serviceType.IsInterface)
            return null;

        var name = serviceType.Name;
        if (string.Equals(name, "IDtsConnectionService", StringComparison.Ordinal)
            || string.Equals(name, "IDtsConnectionBaseService", StringComparison.Ordinal))
            return proxyInstances.GetOrAdd(serviceType, t => emitter.CreateProxy(t, new ConnectionServiceBridge(package)));

        if (string.Equals(name, "IDtsVariableService", StringComparison.Ordinal))
            return proxyInstances.GetOrAdd(serviceType, t => emitter.CreateProxy(t, new VariableServiceBridge(package)));

        if (string.Equals(name, "IErrorCollectionService", StringComparison.Ordinal))
            return proxyInstances.GetOrAdd(serviceType, t => emitter.CreateProxy(t, new ErrorCollectionServiceBridge(this)));

        if (string.Equals(name, "IDtsClipboardService", StringComparison.Ordinal))
            return proxyInstances.GetOrAdd(serviceType, t => emitter.CreateProxy(t, new ClipboardServiceBridge()));

        if (SafeNoOpProbeInterfaces.Contains(name))
            return proxyInstances.GetOrAdd(serviceType, t => emitter.CreateProxy(t, new NoOpServiceBridge()));

        // Standard .NET IServiceProvider contract: return null for unrecognized Visual Studio shell services (EnvDTE, IVs*, etc.).
        return null;
    }

    internal void RecordError(string message)
    {
        if (string.IsNullOrWhiteSpace(message)) return;
        lock (diagGate)
        {
            if (errors.Count < 128) errors.Add(message.Trim());
        }
    }

    internal void RecordWarning(string message)
    {
        if (string.IsNullOrWhiteSpace(message)) return;
        lock (diagGate)
        {
            if (warnings.Count < 128) warnings.Add(message.Trim());
        }
    }

    internal void ClearDiagnostics()
    {
        lock (diagGate)
        {
            errors.Clear();
            warnings.Clear();
        }
    }

    private sealed class ConnectionServiceBridge : IDynamicMethodBridge
    {
        private readonly object package;

        public ConnectionServiceBridge(object package)
        {
            this.package = package;
        }

        public object? Invoke(string methodName, object?[] args)
        {
            var connections = ReadProperty(package, "Connections");
            switch (methodName)
            {
                case "GetConnections":
                    return connections;
                case "GetConnectionsOfType":
                {
                    var list = new ArrayList();
                    var requestedType = args.Length > 0 ? args[0] as string : null;
                    if (connections is IEnumerable enumerable)
                    {
                        foreach (var conn in enumerable)
                        {
                            if (conn is null) continue;
                            if (string.IsNullOrWhiteSpace(requestedType))
                            {
                                list.Add(conn);
                                continue;
                            }
                            var creation = ReadProperty(conn, "CreationName") as string;
                            var connType = ReadProperty(conn, "ConnectionType") as string;
                            if (string.Equals(creation, requestedType, StringComparison.OrdinalIgnoreCase)
                                || string.Equals(connType, requestedType, StringComparison.OrdinalIgnoreCase)
                                || (creation is not null && creation.IndexOf(requestedType!, StringComparison.OrdinalIgnoreCase) >= 0))
                            {
                                list.Add(conn);
                            }
                        }
                    }
                    return list;
                }
                case "get_IsDesignerOnline":
                    return true;
                case "CreateConnection":
                {
                    var list = new ArrayList();
                    if (connections is not null && args.Length > 0 && args[0] is string creationName && !string.IsNullOrWhiteSpace(creationName))
                    {
                        var addMethod = connections.GetType().GetMethod("Add", BindingFlags.Public | BindingFlags.Instance, null, new[] { typeof(string) }, null);
                        if (addMethod is not null)
                        {
                            var created = addMethod.Invoke(connections, new object?[] { creationName });
                            if (created is not null) list.Add(created);
                        }
                    }
                    return list;
                }
                default:
                    return null;
            }
        }
    }

    private sealed class VariableServiceBridge : IDynamicMethodBridge
    {
        private readonly object package;

        public VariableServiceBridge(object package)
        {
            this.package = package;
        }

        public object? Invoke(string methodName, object?[] args)
        {
            switch (methodName)
            {
                case "GetVariables":
                    return ReadProperty(package, "Variables");
                case "PromptAndCreateVariable":
                {
                    // Non-VS host: return null (equivalent to user cancelling the New Variable dialog) unless a caller supplies a name.
                    if (args.Length >= 3 && args[1] is object container && args[2] is string varName && !string.IsNullOrWhiteSpace(varName))
                    {
                        var vars = ReadProperty(container, "Variables") ?? ReadProperty(package, "Variables");
                        var add = vars?.GetType().GetMethod("Add", BindingFlags.Public | BindingFlags.Instance, null, new[] { typeof(string), typeof(bool), typeof(string), typeof(object) }, null);
                        if (add is not null)
                            return add.Invoke(vars, new object?[] { varName, false, "User", string.Empty });
                    }
                    return null;
                }
                default:
                    return null;
            }
        }
    }

    private sealed class ErrorCollectionServiceBridge : IDynamicMethodBridge
    {
        private readonly DtsDesignServiceProvider owner;

        public ErrorCollectionServiceBridge(DtsDesignServiceProvider owner)
        {
            this.owner = owner;
        }

        public object? Invoke(string methodName, object?[] args)
        {
            switch (methodName)
            {
                case "AddError":
                case "AddErrorMessage":
                    owner.RecordError(FormatDiagnostic(args));
                    return null;
                case "AddWarning":
                case "AddWarningMessage":
                    owner.RecordWarning(FormatDiagnostic(args));
                    return null;
                case "ClearErrors":
                case "Clear":
                    owner.ClearDiagnostics();
                    return null;
                case "GetErrors":
                case "GetErrorMessages":
                {
                    var list = new ArrayList();
                    foreach (var err in owner.Errors) list.Add(err);
                    return list;
                }
                case "GetWarnings":
                case "GetWarningMessages":
                {
                    var list = new ArrayList();
                    foreach (var warn in owner.Warnings) list.Add(warn);
                    return list;
                }
                case "GetErrorMessage":
                    return string.Join(Environment.NewLine, owner.Errors);
                case "HasErrors":
                    return owner.Errors.Count > 0;
                case "get_ErrorCount":
                    return owner.Errors.Count;
                default:
                    return null;
            }
        }

        private static string FormatDiagnostic(object?[] args)
        {
            for (var i = 0; i < args.Length; i++)
            {
                if (args[i] is string text && !string.IsNullOrWhiteSpace(text))
                    return text;
                if (args[i] is Exception ex && !string.IsNullOrWhiteSpace(ex.Message))
                    return ex.Message;
            }
            return string.Empty;
        }
    }

    private sealed class ClipboardServiceBridge : IDynamicMethodBridge
    {
        public object? Invoke(string methodName, object?[] args)
        {
            if (string.Equals(methodName, "get_IsPasteActive", StringComparison.Ordinal))
                return false;
            return null;
        }
    }

    private sealed class NoOpServiceBridge : IDynamicMethodBridge
    {
        public object? Invoke(string methodName, object?[] args) => null;
    }

    private static object? ReadProperty(object target, string propertyName)
    {
        var prop = target.GetType().GetProperty(propertyName, BindingFlags.Public | BindingFlags.Instance);
        return prop?.GetValue(target);
    }
}
