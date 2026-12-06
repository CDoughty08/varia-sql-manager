using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using Varia.SsisHost.Execution;
using Varia.SsisHost.Handlers;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;
using Varia.SsisHost.WinForms;

namespace Varia.SsisHost;

/// <summary>Modular method dispatcher and SensitiveMethods registry for Varia.SsisHost.</summary>
internal sealed class SsisHostDispatcher : ISsisHostDispatcher
{
    /// <summary>Methods whose request frames carry sensitive material and must be zeroed immediately after decoding (mirrored by ssisHostSensitiveMethods in src/shared/ssis-host/methods.ts).</summary>
    public static readonly HashSet<string> SensitiveMethods = new(StringComparer.Ordinal)
    {
        "ssisHost.stage.chunk",
        "ssisHost.dpapi.protect",
        "ssisHost.dpapi.unprotect",
        "ssisHost.connection.test",
        "ssisHost.winforms.open",
        "ssisHost.winforms.input",
        "ssisHost.winforms.clipboard",
        "ssisHost.metadata.refresh",
        "ssisHost.exec.run",
        "ssisHost.exec.validate",
        "ssisHost.extensions.inspect",
        "ssisHost.extensions.applyAndValidate"
    };

    private readonly Dictionary<string, ISsisHostHandler> handlers = new(StringComparer.Ordinal);
    private readonly List<string> methodNames = new();
    private readonly List<IDisposable> ownedDisposables = new();

    public SsisHostDispatcher(IManagedDtsLocator? locator = null, StaDispatcher? staDispatcher = null, IWin32WindowFocus? windowFocus = null)
    {
        var dtsLocator = locator ?? new WindowsManagedDtsLocator();
        StageStore = new StageStore();
        ownedDisposables.Add(StageStore);
        RuntimeLoader = new RuntimeAssemblyLoader(dtsLocator);
        AdapterEmitter = new DynamicAdapterEmitter();
        StaDispatcher = staDispatcher;
        ModalTracker = new WinFormsModalTracker();
        StreamSessions = new RemoteWinFormsSessionRegistry();
        WindowFocus = windowFocus ?? new Win32WindowFocus();
        ExecutionRegistry = new ExecutionRegistry();
        ownedDisposables.Add(ExecutionRegistry);

        Register(new ProbeHandler(dtsLocator, staReady: () => staDispatcher?.IsReady ?? false));
        Register(new StageBeginHandler(StageStore));
        Register(new StageChunkHandler(StageStore));
        Register(new StageCommitHandler(StageStore));
        Register(new StageAbortHandler(StageStore));
        Register(new DpapiProtectHandler());
        Register(new DpapiUnprotectHandler());
        Register(new ConnectionTestHandler(RuntimeLoader));
        Register(new WinFormsOpenHandler(StageStore, RuntimeLoader, AdapterEmitter, () => StaDispatcher, ModalTracker, WindowFocus, StreamSessions));
        Register(new WinFormsBringToFrontHandler(ModalTracker, WindowFocus));
        Register(new WinFormsInputHandler(StreamSessions));
        Register(new WinFormsClipboardHandler(StreamSessions, () => StaDispatcher));
        Register(new WinFormsResizeHandler(StreamSessions));
        Register(new MetadataRefreshHandler(StageStore, RuntimeLoader));
        Register(new ExecutionRunHandler(StageStore, RuntimeLoader, AdapterEmitter, ExecutionRegistry));
        Register(new ExecutionResumeHandler(ExecutionRegistry));
        Register(new ExecutionStopHandler(ExecutionRegistry));
        Register(new ExecutionViewerControlHandler());
        Register(new ValidateHandler(StageStore, RuntimeLoader, AdapterEmitter));
        Register(new ExtensionDiscoveryHandler(dtsLocator, RuntimeLoader));
        Register(new ExtensionInspectHandler(StageStore, RuntimeLoader));
        Register(new ExtensionApplyHandler(StageStore, RuntimeLoader));
    }

    public StageStore StageStore { get; }
    public RuntimeAssemblyLoader RuntimeLoader { get; }
    public DynamicAdapterEmitter AdapterEmitter { get; }
    public StaDispatcher? StaDispatcher { get; }
    public WinFormsModalTracker ModalTracker { get; }
    public RemoteWinFormsSessionRegistry StreamSessions { get; }
    public IWin32WindowFocus WindowFocus { get; }
    public ExecutionRegistry ExecutionRegistry { get; }

    public IReadOnlyList<string> Methods => methodNames;

    public void Register(ISsisHostHandler handler)
    {
        if (handler is null) throw new ArgumentNullException(nameof(handler));
        if (handlers.ContainsKey(handler.Method))
            throw new InvalidOperationException($"Duplicate SSIS host handler registration: '{handler.Method}'.");
        handlers[handler.Method] = handler;
        methodNames.Add(handler.Method);
    }

    public bool IsSensitiveRequest(string method) =>
        SensitiveMethods.Contains(method) || (handlers.TryGetValue(method, out var handler) && handler.IsSensitiveRequest);

    public bool IsSensitiveResponse(string method) =>
        handlers.TryGetValue(method, out var handler) && handler.IsSensitiveResponse;

    public Task<object> DispatchAsync(string method, IReadOnlyDictionary<string, object?> parameters, RequestContext context)
    {
        if (!handlers.TryGetValue(method, out var handler))
            throw new RequestException("METHOD_NOT_FOUND", $"Unsupported SSIS host method '{method}'.");
        return handler.HandleAsync(parameters, context);
    }

    public void CancelAll()
    {
        ModalTracker.RequestCloseActive(WindowFocus);
        DataViewerSessionRegistry.UnblockAll();
        ExecutionRegistry.CancelAll();
    }

    public void Dispose()
    {
        for (var i = ownedDisposables.Count - 1; i >= 0; i--)
        {
            try { ownedDisposables[i].Dispose(); } catch { }
        }
        ownedDisposables.Clear();
    }
}
