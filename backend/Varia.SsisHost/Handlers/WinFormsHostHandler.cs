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
    public const int MaxRefIdChars = 1024;
    public const int MaxSessionIdChars = 64;

    private readonly StageStore stageStore;
    private readonly RuntimeAssemblyLoader runtimeLoader;
    private readonly DynamicAdapterEmitter adapterEmitter;
    private readonly Func<StaDispatcher?> staProvider;
    private readonly WinFormsModalTracker modalTracker;
    private readonly IWin32WindowFocus windowFocus;

    public WinFormsOpenHandler(
        StageStore stageStore,
        RuntimeAssemblyLoader runtimeLoader,
        DynamicAdapterEmitter adapterEmitter,
        Func<StaDispatcher?> staProvider,
        WinFormsModalTracker modalTracker,
        IWin32WindowFocus windowFocus)
    {
        this.stageStore = stageStore ?? throw new ArgumentNullException(nameof(stageStore));
        this.runtimeLoader = runtimeLoader ?? throw new ArgumentNullException(nameof(runtimeLoader));
        this.adapterEmitter = adapterEmitter ?? throw new ArgumentNullException(nameof(adapterEmitter));
        this.staProvider = staProvider ?? throw new ArgumentNullException(nameof(staProvider));
        this.modalTracker = modalTracker ?? throw new ArgumentNullException(nameof(modalTracker));
        this.windowFocus = windowFocus ?? throw new ArgumentNullException(nameof(windowFocus));
    }

    public string Method => MethodName;
    public bool IsSensitiveRequest => true;
    public bool IsSensitiveResponse => true;

    public async Task<object> HandleAsync(IReadOnlyDictionary<string, object?> parameters, RequestContext context)
    {
        ParamValidation.EnsureOnlyKeys(
            parameters,
            "sessionId",
            "targetKind",
            "targetBand",
            "stageId",
            "packageXmlBase64",
            "taskId",
            "taskRefId",
            "taskName",
            "componentId",
            "componentName");

        context.Token.ThrowIfCancellationRequested();

        var sessionId = ParamValidation.OptionalString(parameters, "sessionId", 1, MaxSessionIdChars) ?? Guid.NewGuid().ToString("D");
        var targetKind = ParamValidation.RequireString(parameters, "targetKind", 4, 16);
        if (targetKind != "task" && targetKind != "component")
            throw new RequestException("INVALID_PARAMS", "Parameter 'targetKind' must be 'task' or 'component'.");

        var targetBand = ParamValidation.RequireString(parameters, "targetBand", 3, 16);
        if (targetBand != "15.0" && targetBand != "16.0" && targetBand != "17.0")
            throw new RequestException("INVALID_PARAMS", "Parameter 'targetBand' must be '15.0', '16.0', or '17.0'.");

        var stageId = ParamValidation.OptionalString(parameters, "stageId", 1, 64);
        var packageXmlBase64 = ParamValidation.OptionalString(parameters, "packageXmlBase64", 1, ((MaxInlineXmlBytes + 2) / 3) * 4 + 4);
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

        var sta = staProvider();
        if (sta is null || !sta.IsReady)
            throw new RequestException("HOST_UNAVAILABLE", "The Windows STA WinForms dispatcher is not ready.");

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
                stageStore.Abort(stageId);
        }

        if (string.IsNullOrWhiteSpace(packageXml))
            throw new RequestException("INVALID_PARAMS", "Package XML payload must not be empty.");

        var runner = new WinFormsEditorRunner(runtimeLoader, adapterEmitter, sta, modalTracker, windowFocus);
        var outcome = await runner.RunAsync(
            new WinFormsOpenRequest(
                sessionId,
                targetKind,
                targetBand,
                packageXml,
                taskId,
                taskRefId,
                taskName,
                componentId,
                componentName),
            context.Token).ConfigureAwait(false);

        var result = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["changed"] = outcome.Changed,
            ["cancelled"] = outcome.Cancelled,
            ["dialogResult"] = outcome.DialogResult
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
