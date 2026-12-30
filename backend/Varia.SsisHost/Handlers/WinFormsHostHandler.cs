using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;
using Varia.SsisHost.WinForms;

namespace Varia.SsisHost.Handlers;

/// <summary>
/// Opens a native Windows WinForms IDtsTaskUI or IDtsComponentUI editor strictly in memory on Varia.SsisHost's
/// [STAThread] StaDispatcher. Both request and response frames are marked sensitive so package XML wire buffers
/// are zeroed immediately on both sides.
/// </summary>
internal sealed class WinFormsOpenHandler : ISsisHostHandler
{
    public const string MethodName = "ssisHost.winforms.open";
    public const int MaxInlineXmlBytes = 2 * 1024 * 1024;
    public const int MaxIdChars = 260;
    public const int MaxRefIdChars = 4096;
    public const int MaxSessionIdChars = 64;

    private readonly StageStore stageStore;
    private readonly RuntimeAssemblyLoader runtimeLoader;
    private readonly DynamicAdapterEmitter adapterEmitter;
    private readonly Func<StaDispatcher?> staProvider;
    private readonly WinFormsModalTracker modalTracker;
    private readonly IWin32WindowFocus windowFocus;
    private readonly RemoteWinFormsSessionRegistry? streamRegistry;
    private readonly IInteractiveDesktopProbe? desktopProbe;
    private readonly IRemoteWinFormsWindowCapture? windowCapture;
    private readonly IRemoteWinFormsInputInjector? inputInjector;
    private readonly RemoteHostPolicyOptions? remotePolicy;

    public WinFormsOpenHandler(
        StageStore stageStore,
        RuntimeAssemblyLoader runtimeLoader,
        DynamicAdapterEmitter adapterEmitter,
        Func<StaDispatcher?> staProvider,
        WinFormsModalTracker modalTracker,
        IWin32WindowFocus windowFocus,
        RemoteWinFormsSessionRegistry? streamRegistry = null,
        IInteractiveDesktopProbe? desktopProbe = null,
        IRemoteWinFormsWindowCapture? windowCapture = null,
        IRemoteWinFormsInputInjector? inputInjector = null,
        RemoteHostPolicyOptions? remotePolicy = null)
    {
        this.stageStore = stageStore ?? throw new ArgumentNullException(nameof(stageStore));
        this.runtimeLoader = runtimeLoader ?? throw new ArgumentNullException(nameof(runtimeLoader));
        this.adapterEmitter = adapterEmitter ?? throw new ArgumentNullException(nameof(adapterEmitter));
        this.staProvider = staProvider ?? throw new ArgumentNullException(nameof(staProvider));
        this.modalTracker = modalTracker ?? throw new ArgumentNullException(nameof(modalTracker));
        this.windowFocus = windowFocus ?? throw new ArgumentNullException(nameof(windowFocus));
        this.streamRegistry = streamRegistry;
        this.desktopProbe = desktopProbe;
        this.windowCapture = windowCapture;
        this.inputInjector = inputInjector;
        this.remotePolicy = remotePolicy;
    }

    public string Method => MethodName;
    public bool IsSensitiveRequest => true;
    public bool IsSensitiveResponse => true;

    public async Task<object> HandleAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context)
    {
        // P1-55: Peek stageId up front so ANY early validation/policy/availability failure aborts and zeroes the stage.
        var earlyStageId = parameters.TryGetValue("stageId", out var earlyStageObj) && earlyStageObj is string earlyStageStr
            ? earlyStageStr.Trim()
            : null;
        var stageAborted = false;

        try
        {
            ParamValidation.EnsureOnlyKeys(
                parameters,
                "sessionId",
                "packageId",
                "targetKind",
                "targetBand",
                "stageId",
                "packageXmlBase64",
                "packagePassword",
                "taskId",
                "taskRefId",
                "taskName",
                "componentId",
                "componentName",
                "stream",
                "viewportWidth",
                "viewportHeight",
                "clientDpiScale",
                "allowUserKey",
                "ownerBounds");

            context.Token.ThrowIfCancellationRequested();

            var sessionId = ParamValidation.OptionalString(parameters, "sessionId", 1, MaxSessionIdChars) ?? Guid.NewGuid().ToString("D");
            var packageId = ParamValidation.OptionalString(parameters, "packageId", 1, MaxIdChars);
            var targetKind = ParamValidation.RequireString(parameters, "targetKind", 4, 16);
            if (targetKind != "task" && targetKind != "component")
                throw new RequestException("INVALID_PARAMS", "Parameter 'targetKind' must be 'task' or 'component'.");

            var targetBand = ParamValidation.OptionalString(parameters, "targetBand", 3, 16)
            ?? WindowsManagedDtsLocator.TryGetConfiguredDefaultBand()
            ?? throw new RequestException("INVALID_PARAMS", "Parameter 'targetBand' is required.");
            if (targetBand != "15.0" && targetBand != "16.0" && targetBand != "17.0")
                throw new RequestException("INVALID_PARAMS", "Parameter 'targetBand' must be '15.0', '16.0', or '17.0'.");

            var stageId = ParamValidation.OptionalString(parameters, "stageId", 1, 64)?.Trim();
            var packageXmlBase64 = ParamValidation.OptionalString(parameters, "packageXmlBase64", 1, ((MaxInlineXmlBytes + 2) / 3) * 4 + 4);
            var packagePassword = ParamValidation.OptionalString(parameters, "packagePassword", 0, 1024);
            if ((stageId is null) == (packageXmlBase64 is null))
                throw new RequestException("INVALID_PARAMS", "Provide exactly one of 'stageId' or 'packageXmlBase64'.");

            var taskId = ParamValidation.OptionalString(parameters, "taskId", 1, MaxIdChars);
            var taskRefId = ParamValidation.OptionalString(parameters, "taskRefId", 1, MaxRefIdChars);
            var taskName = ParamValidation.OptionalString(parameters, "taskName", 1, MaxIdChars);
            if (taskId is null && taskRefId is null && taskName is null)
                throw new RequestException("INVALID_PARAMS", "At least one of 'taskId', 'taskRefId', or 'taskName' is required.");

            var componentId = ParamValidation.OptionalString(parameters, "componentId", 1, MaxIdChars);
            var componentName = ParamValidation.OptionalString(parameters, "componentName", 1, MaxIdChars);
            if (targetKind == "component" && componentId is null && componentName is null)
                throw new RequestException("INVALID_PARAMS", "Component targets require 'componentId' or 'componentName'.");

            var enableStream = false;
            if (parameters.TryGetValue("stream", out var streamRaw) && streamRaw is not null)
            {
                if (streamRaw is not bool sb)
                    throw new RequestException("INVALID_PARAMS", "Parameter 'stream' must be a boolean.");
                enableStream = sb;
            }

            var clientDpiScale = 1.0;
            if (parameters.TryGetValue("clientDpiScale", out var dpiRaw) && dpiRaw is not null)
            {
                if (dpiRaw is double d) clientDpiScale = d;
                else if (dpiRaw is long l) clientDpiScale = l;
                else if (dpiRaw is int i) clientDpiScale = i;
                else throw new RequestException("INVALID_PARAMS", "Parameter 'clientDpiScale' must be a number.");
                if (double.IsNaN(clientDpiScale) || double.IsInfinity(clientDpiScale) || clientDpiScale < 0.25 || clientDpiScale > 4.0)
                    throw new RequestException("INVALID_PARAMS", "Parameter 'clientDpiScale' must be between 0.25 and 4.0.");
            }

            if (parameters.TryGetValue("viewportWidth", out var vwRaw) && vwRaw is not null)
                _ = ParamValidation.RequireInt64(parameters, "viewportWidth", 320, 3840);
            if (parameters.TryGetValue("viewportHeight", out var vhRaw) && vhRaw is not null)
                _ = ParamValidation.RequireInt64(parameters, "viewportHeight", 240, 2160);

            WinFormsOwnerBounds? ownerBounds = null;
            if (parameters.TryGetValue("ownerBounds", out var obRaw) && obRaw is not null)
            {
                if (obRaw is not IReadOnlyDictionary<string, object?> obMap)
                    throw new RequestException("INVALID_PARAMS", "Parameter 'ownerBounds' must be an object.");
                ParamValidation.EnsureOnlyKeys(obMap, "x", "y", "width", "height");
                var bx = checked((int)ParamValidation.RequireInt64(obMap, "x", -32768, 32768));
                var by = checked((int)ParamValidation.RequireInt64(obMap, "y", -32768, 32768));
                var bw = checked((int)ParamValidation.RequireInt64(obMap, "width", 1, 16384));
                var bh = checked((int)ParamValidation.RequireInt64(obMap, "height", 1, 16384));
                ownerBounds = new WinFormsOwnerBounds(bx, by, bw, bh);
            }

            var requestedAllowUserKey = MetadataRefreshHandler.ParseOptionalAllowUserKey(parameters);
            var effectivePolicy = remotePolicy ?? RemoteHostPolicyOptions.FromEnvironment();

            // H1: Fail closed BEFORE loading package XML or instantiating WinForms whenever streaming,
            // running under Varia.SsisRemoteHost policy (even with stream:false), or running in Session 0!
            var underRemotePolicy = effectivePolicy.RemoteHostPolicyActive
                || RemoteHostPolicyOptions.IsRemotePolicyEnvActive();
            if (enableStream || underRemotePolicy || (desktopProbe ?? WindowsInteractiveDesktopProbe.Instance).Probe().IsSession0)
            {
                RemoteWinFormsStreamSession.EnsureInteractiveDesktopOrThrow(desktopProbe);
            }

            var sta = staProvider();
            if (sta is null || !sta.IsReady)
                throw new RequestException("HOST_UNAVAILABLE", "The Windows SSIS editor host is not ready.");

            string packageXml;
            try
            {
                if (stageId is not null)
                {
                    using var stream = stageStore.OpenCommittedReadOnly(stageId);
                    using var reader = new StreamReader(stream, Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
                    packageXml = reader.ReadToEnd();
                }
                else
                {
                    var raw = ParamValidation.DecodeBoundedBase64(packageXmlBase64!, MaxInlineXmlBytes, "packageXmlBase64");
                    try
                    {
                        packageXml = Encoding.UTF8.GetString(raw);
                    }
                    finally
                    {
                        SecureBuffer.Zero(raw);
                    }
                }
            }
            finally
            {
                // Immediately zero and release staged package XML buffers once loaded into memory.
                if (stageId is not null)
                {
                    stageStore.Abort(stageId);
                    stageAborted = true;
                }
            }

            if (string.IsNullOrWhiteSpace(packageXml))
                throw new RequestException("INVALID_PARAMS", "Package XML payload must not be empty.");

            // P0-06 + P1-55: Fail closed on remote UserKey or locked password packages and enforce remote host policy
            // BEFORE instantiating WinForms editors or starting a remote streaming session.
            // Local Windows WinForms requests may explicitly forward UserKey (DPAPI) packages to ManagedDTS on the same user account.
            var allowLocalUserKey = MetadataRefreshHandler.ResolveAllowLocalUserKey(requestedAllowUserKey && !enableStream, effectivePolicy);
            MetadataRefreshHandler.ValidatePackageEncryptionFailClosed(packageXml, packagePassword, allowLocalUserKey, "opening the Windows SSIS editor");
            RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(packageXml, effectivePolicy, allowEncryptedForPostLoadValidation: true);

            var runner = new WinFormsEditorRunner(runtimeLoader, adapterEmitter, sta, modalTracker, windowFocus, effectivePolicy);
            RemoteWinFormsStreamSession? streamSession = null;
            if (enableStream)
            {
                // H4: Check modalTracker and atomically claim streamRegistry BEFORE starting capture so a concurrent
                // winforms.open can never hijack or clear an active Session A!
                if (modalTracker.IsActive)
                    throw new RequestException("BUSY", "Another Windows SSIS editor is already open.");

                var candidate = new RemoteWinFormsStreamSession(
                    sessionId,
                    modalTracker,
                    context,
                    clientDpiScale,
                    desktopProbe,
                    windowCapture,
                    inputInjector);
                if (streamRegistry is not null && !streamRegistry.TryRegister(candidate))
                {
                    candidate.Dispose();
                    throw new RequestException("BUSY", "Another remote Windows SSIS editor is already open.");
                }
                streamSession = candidate;
                streamSession.Start();
            }

            Action<string> notifyWindowReady = sid =>
            {
                // M5: Queue non-droppable event onto the ThreadPool so the STA WinForms UI thread never blocks on
                // outbound pipe backpressure / Monitor.Wait while emitting winforms.windowReady.
                System.Threading.ThreadPool.QueueUserWorkItem(_ =>
                {
                    try
                    {
                        context.SendEvent(
                            new Dictionary<string, object?>(StringComparer.Ordinal)
                            {
                                ["type"] = "winforms.windowReady",
                                ["sessionId"] = sid
                            },
                            droppable: false,
                            sensitive: true);
                    }
                    catch
                    {
                    }
                });
            };

            WinFormsOpenOutcome outcome;
            try
            {
                outcome = await runner.RunAsync(
                    new WinFormsOpenRequest(
                        sessionId,
                        targetKind,
                        targetBand,
                        packageXml,
                        taskId,
                        taskRefId,
                        taskName,
                        componentId,
                        componentName,
                        packagePassword,
                        ownerBounds,
                        notifyWindowReady,
                        packageId,
                        enableStream),
                    context.Token).ConfigureAwait(false);
            }
            finally
            {
                if (streamSession is not null)
                {
                    streamRegistry?.Unregister(sessionId);
                    streamSession.Dispose();
                    context.SendEvent(
                        new Dictionary<string, object?>(StringComparer.Ordinal)
                        {
                            ["type"] = "winforms.sessionClosed",
                            ["sessionId"] = sessionId
                        },
                        droppable: false,
                        sensitive: true);
                }
            }

            var result = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["changed"] = outcome.Changed,
                ["cancelled"] = outcome.Cancelled,
                ["dialogResult"] = outcome.DialogResult,
                ["wasForegroundAtClose"] = outcome.WasForegroundAtClose
            };
            if (outcome.UpdatedXml is not null)
                result["updatedXml"] = outcome.UpdatedXml;
            if (outcome.Warnings.Count > 0)
            {
                var warningList = new List<object?>(outcome.Warnings.Count);
                for (var i = 0; i < outcome.Warnings.Count; i++) warningList.Add(outcome.Warnings[i]);
                result["warnings"] = warningList;
            }
            if (outcome.Errors.Count > 0)
            {
                var errorList = new List<object?>(outcome.Errors.Count);
                for (var i = 0; i < outcome.Errors.Count; i++) errorList.Add(outcome.Errors[i]);
                result["errors"] = errorList;
            }
            return result;
        }
        finally
        {
            if (!stageAborted && !string.IsNullOrEmpty(earlyStageId))
                stageStore.Abort(earlyStageId!);
        }
    }
}

/// <summary>
/// Brings the currently open native WinForms modal dialog to the foreground via Win32 SetForegroundWindow on a
/// background MTA thread so it stays 100% responsive even while the STA pump is blocked in Form.ShowDialog().
/// </summary>
internal sealed class WinFormsBringToFrontHandler : ISsisHostHandler
{
    public const string MethodName = "ssisHost.winforms.bringToFront";

    private readonly WinFormsModalTracker modalTracker;
    private readonly IWin32WindowFocus windowFocus;

    public WinFormsBringToFrontHandler(WinFormsModalTracker modalTracker, IWin32WindowFocus windowFocus)
    {
        this.modalTracker = modalTracker ?? throw new ArgumentNullException(nameof(modalTracker));
        this.windowFocus = windowFocus ?? throw new ArgumentNullException(nameof(windowFocus));
    }

    public string Method => MethodName;
    public bool IsSensitiveRequest => false;
    public bool IsSensitiveResponse => false;

    public Task<object> HandleAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context)
    {
        ParamValidation.EnsureOnlyKeys(parameters, "sessionId");
        context.Token.ThrowIfCancellationRequested();

        var sessionId = ParamValidation.OptionalString(parameters, "sessionId", 1, WinFormsOpenHandler.MaxSessionIdChars);
        var outcome = modalTracker.TryBringToFront(windowFocus, sessionId);

        var result = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["focused"] = outcome.Focused,
            ["active"] = outcome.Active,
            ["hasWindow"] = outcome.HasWindow
        };
        return Task.FromResult<object>(result);
    }
}
