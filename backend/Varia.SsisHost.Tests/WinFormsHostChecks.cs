using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Reflection;
using System.Reflection.Emit;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Varia.SsisHost;
using Varia.SsisHost.Handlers;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;
using Varia.SsisHost.WinForms;

namespace Varia.SsisHost.Tests;

public static class WinFormsHostChecks
{
    public static void Run(Action<bool, string> check)
    {
        using var sta = new StaDispatcher();
        CheckServiceProviderTypeBuilderProxies(check);
        CheckTaskUiOkAndCancelInMemoryViaStageStore(check, sta);
        CheckComponentUiEditOkAndCancel(check, sta);
        CheckNonStaPingAndBringToFrontDuringBlockingDialog(check, sta);
        CheckBringToFrontSafeWithoutHwndAndValidation(check, sta);
        CheckFocusClampingThreadDiscoveryAndLoadDiagnostics(check, sta);
        CheckStrictMatchingUiValidationDisposalAndCaps(check, sta);
        CheckMultiPackageConcurrentStaAndFocusContracts(check, sta);
    }

    private static void CheckServiceProviderTypeBuilderProxies(Action<bool, string> check)
    {
        // Dynamically emit mock SSIS design-time interfaces (zero compile-time Microsoft.SqlServer.* references).
        var asm = BuildMockDesignInterfacesAssembly();
        var connSvcType = asm.GetType("Microsoft.SqlServer.Dts.Runtime.Design.IDtsConnectionService", throwOnError: true)!;
        var varSvcType = asm.GetType("Microsoft.SqlServer.Dts.Runtime.Design.IDtsVariableService", throwOnError: true)!;
        var errSvcType = asm.GetType("Microsoft.SqlServer.Dts.Design.IErrorCollectionService", throwOnError: true)!;
        var clipSvcType = asm.GetType("Microsoft.SqlServer.Dts.Runtime.Design.IDtsClipboardService", throwOnError: true)!;
        var helpSvcType = asm.GetType("Microsoft.SqlServer.Dts.Design.IDtsHelpService", throwOnError: true)!;
        var unknownVsType = asm.GetType("EnvDTE.DTE", throwOnError: true)!;

        var pkg = new MockPackage("<DTS:Executable />");
        pkg.Connections.Add("OLEDB");
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.WinFormsServices");
        var provider = new DtsDesignServiceProvider(emitter, pkg);

        // IDtsConnectionService
        var connSvc = provider.GetService(connSvcType);
        check(connSvc is not null && connSvcType.IsInstanceOfType(connSvc), "IDtsConnectionService proxy emitted via TypeBuilder");
        var getConnections = connSvcType.GetMethod("GetConnections")!;
        var conns = getConnections.Invoke(connSvc, null);
        check(ReferenceEquals(conns, pkg.Connections), "IDtsConnectionService.GetConnections returns package Connections");
        var createConnection = connSvcType.GetMethod("CreateConnection")!;
        var createdList = createConnection.Invoke(connSvc, new object?[] { "FLATFILE" }) as ArrayList;
        check(createdList is not null && createdList.Count == 1 && pkg.Connections.Items.Count == 2, "IDtsConnectionService.CreateConnection adds connection to package");

        // IDtsVariableService
        var varSvc = provider.GetService(varSvcType);
        check(varSvc is not null && varSvcType.IsInstanceOfType(varSvc), "IDtsVariableService proxy emitted via TypeBuilder");
        var vars = varSvcType.GetMethod("GetVariables")!.Invoke(varSvc, null);
        check(ReferenceEquals(vars, pkg.Variables), "IDtsVariableService.GetVariables returns package Variables");
        var prompted = varSvcType.GetMethod("PromptAndCreateVariable")!.Invoke(varSvc, new object?[] { null, pkg });
        check(prompted is null, "IDtsVariableService.PromptAndCreateVariable returns null cleanly when non-interactive");

        // IErrorCollectionService
        var errSvc = provider.GetService(errSvcType);
        check(errSvc is not null && errSvcType.IsInstanceOfType(errSvc), "IErrorCollectionService proxy emitted via TypeBuilder");
        errSvcType.GetMethod("AddError")!.Invoke(errSvc, new object?[] { "Missing SQL statement" });
        errSvcType.GetMethod("AddWarning")!.Invoke(errSvc, new object?[] { "Connection offline" });
        check(provider.Errors.Count == 1 && provider.Errors[0] == "Missing SQL statement", "IErrorCollectionService records errors");
        check(provider.Warnings.Count == 1 && provider.Warnings[0] == "Connection offline", "IErrorCollectionService records warnings");
        var msg = (string?)errSvcType.GetMethod("GetErrorMessage")!.Invoke(errSvc, null);
        check(msg == "Missing SQL statement", "IErrorCollectionService.GetErrorMessage returns recorded error");
        errSvcType.GetMethod("ClearErrors")!.Invoke(errSvc, null);
        check(provider.Errors.Count == 0, "IErrorCollectionService.ClearErrors clears diagnostics");

        // IDtsClipboardService
        var clipSvc = provider.GetService(clipSvcType);
        check(clipSvc is not null && clipSvcType.IsInstanceOfType(clipSvc), "IDtsClipboardService proxy emitted via TypeBuilder");
        var isPaste = (bool)clipSvcType.GetProperty("IsPasteActive")!.GetValue(clipSvc)!;
        check(!isPaste, "IDtsClipboardService.IsPasteActive returns false");

        // Safe SSDT probe stub (IDtsHelpService) + unknown VS service (EnvDTE.DTE)
        var helpSvc = provider.GetService(helpSvcType);
        check(helpSvc is not null && helpSvcType.IsInstanceOfType(helpSvc), "Safe SSDT probe interface receives no-op TypeBuilder proxy");
        helpSvcType.GetMethod("ShowHelp")!.Invoke(helpSvc, new object?[] { "ssis.task" });
        check(provider.GetService(unknownVsType) is null, "Unknown Visual Studio EnvDTE service returns null cleanly");
        check(ReferenceEquals(provider.GetService(typeof(IServiceProvider)), provider), "IServiceProvider returns self");
    }

    private static void CheckTaskUiOkAndCancelInMemoryViaStageStore(Action<bool, string> check, StaDispatcher sta)
    {
        var mockAsm = BuildMockManagedDtsRuntimeAssembly();
        var locator = new SingleAssemblyLocator(mockAsm);
        var spyFocus = new SpyWin32WindowFocus();
        using var dispatcher = new SsisHostDispatcher(locator, sta, spyFocus);

        var originalXml = "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ObjectName=\"PkgWinForms\" DTS:ProtectionLevel=\"0\"><Task id=\"{11111111-1111-1111-1111-111111111111}\" sql=\"SELECT 1\" /></DTS:Executable>";

        // 1) DialogResult.OK loaded via StageStore -> returns updated XML AND zeroes StageStore buffer!
        MockUiControlBoard.NextMode = MockUiMode.AutoOk;
        MockUiControlBoard.NextUpdatedSql = "SELECT 42 AS UpdatedFromWinForms";
        MockUiControlBoard.LastApartmentState = ApartmentState.Unknown;

        var xmlBytes = Encoding.UTF8.GetBytes(originalXml);
        var stageId = dispatcher.StageStore.Begin("package", xmlBytes.Length, 1, "16.0");
        dispatcher.StageStore.AddChunk(stageId, 0, xmlBytes);
        dispatcher.StageStore.Commit(stageId, null);
        var stagedBufRef = dispatcher.StageStore.PeekAssembledForTest(stageId)!;
        check(stagedBufRef.Any(b => b != 0), "Staged package XML buffer is non-zero before WinForms open");

        using var okCtx = new RequestContext(1, WinFormsOpenHandler.MethodName, 0);
        var okResult = dispatcher.DispatchAsync(
            WinFormsOpenHandler.MethodName,
            new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["sessionId"] = "sess-ok-1",
                ["targetKind"] = "task",
                ["targetBand"] = "16.0",
                ["stageId"] = stageId,
                ["taskId"] = "{11111111-1111-1111-1111-111111111111}",
                ["taskName"] = "Execute SQL Task"
            },
            okCtx).GetAwaiter().GetResult() as Dictionary<string, object?>;

        check(okResult is not null, "WinForms open OK returned result map");
        check((bool?)okResult!["changed"] == true, "DialogResult.OK sets changed=true");
        check((bool?)okResult["cancelled"] == false, "DialogResult.OK sets cancelled=false");
        check((string?)okResult["dialogResult"] == "OK", "DialogResult.OK reports dialogResult='OK'");
        var updatedXml = (string?)okResult["updatedXml"];
        check(updatedXml is not null && updatedXml.Contains("SELECT 42 AS UpdatedFromWinForms"), "DialogResult.OK returns updated package XML in memory");
        check(MockUiControlBoard.LastApartmentState == ApartmentState.STA, "IDtsTaskUI executed strictly on [STAThread] StaDispatcher");
        check(MockUiControlBoard.LastServiceProviderChecked, "IDtsTaskUI received functional IServiceProvider with TypeBuilder proxies");
        check(stagedBufRef.All(b => b == 0), "StageStore buffer was zeroed immediately after loading package XML into memory");
        check(dispatcher.StageStore.Count == 0, "StageStore entry was released after consumption");

        // 2) DialogResult.Cancel -> leaves package XML untouched (changed=false, no updatedXml)
        MockUiControlBoard.NextMode = MockUiMode.AutoCancel;
        MockUiControlBoard.NextUpdatedSql = "SHOULD_NEVER_BE_SAVED";

        using var cancelCtx = new RequestContext(2, WinFormsOpenHandler.MethodName, 0);
        var cancelResult = dispatcher.DispatchAsync(
            WinFormsOpenHandler.MethodName,
            new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["sessionId"] = "sess-cancel-1",
                ["targetKind"] = "task",
                ["targetBand"] = "16.0",
                ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(originalXml)),
                ["taskId"] = "{11111111-1111-1111-1111-111111111111}"
            },
            cancelCtx).GetAwaiter().GetResult() as Dictionary<string, object?>;

        check(cancelResult is not null, "WinForms open Cancel returned result map");
        check((bool?)cancelResult!["changed"] == false, "DialogResult.Cancel sets changed=false");
        check((bool?)cancelResult["cancelled"] == true, "DialogResult.Cancel sets cancelled=true");
        check((string?)cancelResult["dialogResult"] == "Cancel", "DialogResult.Cancel reports dialogResult='Cancel'");
        check(!cancelResult.ContainsKey("updatedXml"), "DialogResult.Cancel omits updatedXml so package stays untouched");
    }

    private static void CheckComponentUiEditOkAndCancel(Action<bool, string> check, StaDispatcher sta)
    {
        var mockAsm = BuildMockManagedDtsRuntimeAssembly();
        var locator = new SingleAssemblyLocator(mockAsm);
        var spyFocus = new SpyWin32WindowFocus();
        using var dispatcher = new SsisHostDispatcher(locator, sta, spyFocus);

        var originalXml = "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ObjectName=\"PkgDataFlow\" DTS:ProtectionLevel=\"0\"><DataFlow id=\"{22222222-2222-2222-2222-222222222222}\" comp=\"OLE DB Source\" /></DTS:Executable>";

        // Component Edit == true -> changed=true + updatedXml
        MockUiControlBoard.NextComponentEditResult = true;
        MockUiControlBoard.LastApartmentState = ApartmentState.Unknown;
        using var okCtx = new RequestContext(10, WinFormsOpenHandler.MethodName, 0);
        var okResult = dispatcher.DispatchAsync(
            WinFormsOpenHandler.MethodName,
            new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["sessionId"] = "sess-comp-ok",
                ["targetKind"] = "component",
                ["targetBand"] = "16.0",
                ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(originalXml)),
                ["taskId"] = "{22222222-2222-2222-2222-222222222222}",
                ["componentId"] = "101",
                ["componentName"] = "OLE DB Source"
            },
            okCtx).GetAwaiter().GetResult() as Dictionary<string, object?>;

        check((bool?)okResult!["changed"] == true && (bool?)okResult["cancelled"] == false, "IDtsComponentUI Edit==true sets changed=true");
        check(((string?)okResult["updatedXml"])?.Contains("ComponentEdited=\"true\"") == true, "IDtsComponentUI Edit==true returns modified XML");
        check(MockUiControlBoard.LastApartmentState == ApartmentState.STA, "IDtsComponentUI ran strictly on STA thread");

        // Component Edit == false -> changed=false + no updatedXml
        MockUiControlBoard.NextComponentEditResult = false;
        using var cancelCtx = new RequestContext(11, WinFormsOpenHandler.MethodName, 0);
        var cancelResult = dispatcher.DispatchAsync(
            WinFormsOpenHandler.MethodName,
            new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["sessionId"] = "sess-comp-cancel",
                ["targetKind"] = "component",
                ["targetBand"] = "16.0",
                ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(originalXml)),
                ["taskId"] = "{22222222-2222-2222-2222-222222222222}",
                ["componentId"] = "101"
            },
            cancelCtx).GetAwaiter().GetResult() as Dictionary<string, object?>;

        check((bool?)cancelResult!["changed"] == false && (bool?)cancelResult["cancelled"] == true, "IDtsComponentUI Edit==false sets changed=false");
        check(!cancelResult.ContainsKey("updatedXml"), "IDtsComponentUI Edit==false omits updatedXml");
    }

    private static void CheckNonStaPingAndBringToFrontDuringBlockingDialog(Action<bool, string> check, StaDispatcher sta)
    {
        var mockAsm = BuildMockManagedDtsRuntimeAssembly();
        var locator = new SingleAssemblyLocator(mockAsm);
        var spyFocus = new SpyWin32WindowFocus();

        using var toHostServer = new AnonymousPipeServerStream(PipeDirection.Out);
        using var toHostClient = new AnonymousPipeClientStream(PipeDirection.In, toHostServer.GetClientHandleAsString());
        using var toMainServer = new AnonymousPipeServerStream(PipeDirection.In);
        using var toMainClient = new AnonymousPipeClientStream(PipeDirection.Out, toMainServer.GetClientHandleAsString());

        var recordedExit = -1;
        var host = new ProtocolHost(
            toHostClient,
            toMainClient,
            () => new SsisHostDispatcher(locator, sta, spyFocus),
            new HostOptions { Exit = code => recordedExit = code, Diagnostic = _ => { } });

        var hostTask = Task.Run(() => host.Run());
        var mainReader = new FrameReader(toMainServer, FrameDirection.ToMain, ProtocolLimits.ResponseBody);

        // Handshake
        var helloBody = MsgPackWriter.EncodeControl(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["versions"] = new List<object?> { 2L, 2L },
            ["generation"] = 1L,
            ["maxFrameBytes"] = (long)ProtocolLimits.ResponseBody,
            ["app"] = "winforms-test"
        });
        WriteFrame(toHostServer, FrameKind.Hello, 0, 0, helloBody);
        var helloReply = mainReader.Read();
        check(helloReply.HasValue && helloReply.Value.Header.Kind == FrameKind.Hello, "HELLO succeeded for WinForms blocking-dialog test");
        var helloMap = MsgPackReader.DecodeControl(helloReply!.Value.Body) as Dictionary<string, object?>;
        var methods = (helloMap?["methods"] as List<object?>)?.OfType<string>().ToHashSet(StringComparer.Ordinal) ?? new HashSet<string>();
        check(methods.Contains(WinFormsOpenHandler.MethodName) && methods.Contains(WinFormsBringToFrontHandler.MethodName), "HELLO announces ssisHost.winforms.open and ssisHost.winforms.bringToFront");

        // Launch a blocking modal Form.ShowDialog() on STA!
        MockUiControlBoard.NextMode = MockUiMode.BlockUntilSignaled;
        MockUiControlBoard.DialogShown.Reset();
        MockUiControlBoard.ReleaseDialog.Reset();
        MockUiControlBoard.CapturedDialogHandle = IntPtr.Zero;

        var openReq = MsgPackWriter.EncodeControl(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["method"] = WinFormsOpenHandler.MethodName,
            ["params"] = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["sessionId"] = "sess-blocking-1",
                ["targetKind"] = "task",
                ["targetBand"] = "16.0",
                ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes("<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"0\" />")),
                ["taskId"] = "{11111111-1111-1111-1111-111111111111}"
            }
        });
        WriteFrame(toHostServer, FrameKind.Request, 1, 0, openReq);

        check(MockUiControlBoard.DialogShown.Wait(TimeSpan.FromSeconds(5)), "Blocking WinForms Form.ShowDialog() entered modal pump on STA");
        check(MockUiControlBoard.CapturedDialogHandle != IntPtr.Zero, "Blocking WinForms dialog created a real native HWND");

        // Drain the non-droppable winforms.windowReady event emitted when the real dialog HWND appeared.
        var readyFrame = mainReader.Read();
        check(readyFrame.HasValue && readyFrame.Value.Header.Kind == FrameKind.Event && readyFrame.Value.Header.Id == 1, "Blocking WinForms open emitted winforms.windowReady EVENT");
        var readyMap = MsgPackReader.DecodeControl(readyFrame!.Value.Body) as Dictionary<string, object?>;
        check((string?)readyMap?["type"] == "winforms.windowReady" && (string?)readyMap?["sessionId"] == "sess-blocking-1", "winforms.windowReady event carries matching sessionId");

        // 1) PING/PONG stays 100% responsive while STA is blocked in Form.ShowDialog()!
        var sw = Stopwatch.StartNew();
        WriteFrame(toHostServer, FrameKind.Ping, 0, 777, Array.Empty<byte>());
        var pong = mainReader.Read();
        sw.Stop();
        check(pong.HasValue && pong.Value.Header.Kind == FrameKind.Pong && pong.Value.Header.Arg == 777, "PONG answered while WinForms modal dialog blocks STA");
        check(sw.ElapsedMilliseconds < 2000, $"PONG remained fast ({sw.ElapsedMilliseconds} ms) during blocking WinForms modal");

        // 2) ssisHost.winforms.bringToFront stays 100% responsive on MTA and targets the exact modal HWND!
        var btfReq = MsgPackWriter.EncodeControl(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["method"] = WinFormsBringToFrontHandler.MethodName,
            ["params"] = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["sessionId"] = "sess-blocking-1"
            }
        });
        WriteFrame(toHostServer, FrameKind.Request, 2, 5000, btfReq);
        var btfReply = mainReader.Read();
        check(btfReply.HasValue && btfReply.Value.Header.Kind == FrameKind.Response && btfReply.Value.Header.Id == 2, "bringToFront responded immediately while STA is blocked");
        var btfMap = (MsgPackReader.DecodeControl(btfReply!.Value.Body) as Dictionary<string, object?>)?["result"] as Dictionary<string, object?>;
        check((bool?)btfMap?["focused"] == true && (bool?)btfMap?["active"] == true && (bool?)btfMap?["hasWindow"] == true, "bringToFront reported focused=true, active=true, hasWindow=true");
        check(spyFocus.LastBroughtToFront == MockUiControlBoard.CapturedDialogHandle, "bringToFront invoked SetForegroundWindow on the exact modal Form HWND");

        // 3) Concurrent ssisHost.winforms.open returns BUSY cleanly instead of deadlocking.
        WriteFrame(toHostServer, FrameKind.Request, 3, 5000, openReq);
        var busyReply = mainReader.Read();
        check(busyReply.HasValue && busyReply.Value.Header.Kind == FrameKind.Response && busyReply.Value.Header.Id == 3, "Concurrent WinForms open answered immediately");
        var busyErr = (MsgPackReader.DecodeControl(busyReply!.Value.Body) as Dictionary<string, object?>)?["error"] as Dictionary<string, object?>;
        check((string?)busyErr?["code"] == "BUSY", "Concurrent WinForms open rejected cleanly with BUSY");

        // Release the modal dialog and verify clean completion.
        MockUiControlBoard.ReleaseDialog.Set();
        var openReply = mainReader.Read();
        check(openReply.HasValue && openReply.Value.Header.Kind == FrameKind.Response && openReply.Value.Header.Id == 1, "Blocking WinForms open completed cleanly after dialog closed");

        toHostServer.Dispose();
        check(hostTask.Wait(TimeSpan.FromSeconds(5)) && recordedExit == 0, "ProtocolHost shut down cleanly with exit code 0");
    }

    private static void CheckBringToFrontSafeWithoutHwndAndValidation(Action<bool, string> check, StaDispatcher sta)
    {
        var tracker = new WinFormsModalTracker();
        var focus = new Win32WindowFocus();
        var btf = new WinFormsBringToFrontHandler(tracker, focus);
        using var ctx = new RequestContext(1, WinFormsBringToFrontHandler.MethodName, 5000);

        // No active session -> safe no-op
        var noSession = btf.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal), ctx).GetAwaiter().GetResult() as Dictionary<string, object?>;
        check((bool?)noSession!["focused"] == false && (bool?)noSession["active"] == false && (bool?)noSession["hasWindow"] == false, "bringToFront is safe no-op when no modal session is active");

        // Active session with IntPtr.Zero -> safe no-op
        check(tracker.TryBeginSession("sess-no-hwnd"), "Started tracked session without HWND");
        var noHwnd = btf.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal) { ["sessionId"] = "sess-no-hwnd" }, ctx).GetAwaiter().GetResult() as Dictionary<string, object?>;
        check((bool?)noHwnd!["focused"] == false && (bool?)noHwnd["active"] == true && (bool?)noHwnd["hasWindow"] == false, "bringToFront is safe no-op when HWND is IntPtr.Zero");
        tracker.EndSession("sess-no-hwnd");

        // Sensitive framing invariants
        using var dispatcher = new SsisHostDispatcher(new SingleAssemblyLocator(typeof(WinFormsHostChecks).Assembly), sta);
        check(SsisHostDispatcher.SensitiveMethods.Contains(WinFormsOpenHandler.MethodName), "ssisHost.winforms.open is in SsisHostDispatcher.SensitiveMethods");
        check(dispatcher.IsSensitiveRequest(WinFormsOpenHandler.MethodName), "ssisHost.winforms.open marks request sensitive");
        check(dispatcher.IsSensitiveResponse(WinFormsOpenHandler.MethodName), "ssisHost.winforms.open marks response sensitive");
        check(!dispatcher.IsSensitiveRequest(WinFormsBringToFrontHandler.MethodName), "ssisHost.winforms.bringToFront is non-sensitive");

        // Validation checks
        void ExpectInvalid(Dictionary<string, object?> p, string label)
        {
            using var reqCtx = new RequestContext(99, WinFormsOpenHandler.MethodName, 5000);
            try
            {
                dispatcher.DispatchAsync(WinFormsOpenHandler.MethodName, p, reqCtx).GetAwaiter().GetResult();
                check(false, "Expected INVALID_PARAMS for " + label);
            }
            catch (RequestException ex)
            {
                check(ex.Code == "INVALID_PARAMS", $"Rejected {label} with {ex.Code}");
            }
        }

        ExpectInvalid(new Dictionary<string, object?> { ["targetKind"] = "task", ["targetBand"] = "16.0", ["taskId"] = "x" }, "missing stageId and packageXmlBase64");
        ExpectInvalid(new Dictionary<string, object?> { ["targetKind"] = "task", ["targetBand"] = "16.0", ["taskId"] = "x", ["stageId"] = "s1", ["packageXmlBase64"] = "QQ==" }, "providing both stageId and packageXmlBase64");
        ExpectInvalid(new Dictionary<string, object?> { ["targetKind"] = "bad", ["targetBand"] = "16.0", ["taskId"] = "x", ["packageXmlBase64"] = "QQ==" }, "invalid targetKind");
        ExpectInvalid(new Dictionary<string, object?> { ["targetKind"] = "task", ["targetBand"] = "14.0", ["taskId"] = "x", ["packageXmlBase64"] = "QQ==" }, "unsupported targetBand");
        ExpectInvalid(new Dictionary<string, object?> { ["targetKind"] = "component", ["targetBand"] = "16.0", ["taskId"] = "x", ["packageXmlBase64"] = "QQ==" }, "component target missing componentId/componentName");
        ExpectInvalid(new Dictionary<string, object?> { ["targetKind"] = "task", ["targetBand"] = "16.0", ["taskId"] = "x", ["packageXmlBase64"] = "QQ==", ["ownerBounds"] = new Dictionary<string, object?> { ["x"] = 0L, ["y"] = 0L, ["width"] = 0L, ["height"] = 600L } }, "ownerBounds width < 1");
    }

    private static void CheckFocusClampingThreadDiscoveryAndLoadDiagnostics(Action<bool, string> check, StaDispatcher sta)
    {
        // 1. Off-screen window position clamping brings (-32000, -32000) and off-monitor windows back inside monitor work area.
        var (cx1, cy1, changed1) = Win32WindowFocus.ComputeClampedWindowPosition(-32000, -32000, 640, 480, 0, 0, 1920, 1040);
        check(changed1 && cx1 >= 0 && cx1 + 640 <= 1920 && cy1 >= 0 && cy1 + 480 <= 1040,
            "ComputeClampedWindowPosition recenters (-32000, -32000) off-screen dialog inside monitor work area");

        var (cx2, cy2, changed2) = Win32WindowFocus.ComputeClampedWindowPosition(2500, -100, 640, 480, 0, 0, 1920, 1040);
        check(changed2 && cx2 >= 0 && cx2 + 640 <= 1920 && cy2 >= 0 && cy2 + 480 <= 1040,
            "ComputeClampedWindowPosition clamps far-right/above-top dialogs back onto monitor work area");

        var (cx3, cy3, changed3) = Win32WindowFocus.ComputeClampedWindowPosition(300, 200, 640, 480, 0, 0, 1920, 1040);
        check(!changed3 && cx3 == 300 && cy3 == 200,
            "ComputeClampedWindowPosition leaves already-visible dialogs untouched");

        // 2. Data Flow owner anchor is always on-screen (never -32000, -32000).
        var anchor = WinFormsEditorRunner.ComputeVisibleAnchorPoint(new WinFormsOwnerBounds(100, 100, 1000, 700));
        check(anchor.X > -10000 && anchor.Y > -10000,
            "ComputeVisibleAnchorPoint places invisible ownerHost on-screen over owner bounds");

        // 3. WinFormsModalTracker falls back to EnumThreadWindows (FindVisibleThreadWindow) when CurrentHandle is IntPtr.Zero
        //    and respects excludedOwnerHwnd.
        var tracker = new WinFormsModalTracker();
        var spy = new SpyWin32WindowFocus { FallbackThreadWindow = new IntPtr(0x12345) };
        var excludedOwner = new IntPtr(0x99999);
        check(sta.NativeThreadId != 0, "StaDispatcher exposes non-zero Win32 NativeThreadId");
        check(tracker.TryBeginSession("sess-thread-fallback", sta.NativeThreadId), "Started session with STA NativeThreadId");
        tracker.SetExcludedOwnerHandle("sess-thread-fallback", excludedOwner);
        var btf = tracker.TryBringToFront(spy, "sess-thread-fallback");
        check(
            btf.Focused && btf.Active && btf.HasWindow
            && spy.LastDiscoveredThreadId == sta.NativeThreadId
            && spy.LastExcludedOwnerHwnd == excludedOwner
            && spy.LastBroughtToFront == new IntPtr(0x12345),
            "WinFormsModalTracker falls back to FindVisibleThreadWindow on STA thread and skips excludedOwnerHwnd");
        tracker.EndSession("sess-thread-fallback");

        // 4. Safe load-error formatting surfaces missing assembly simple name without leaking directory paths, data files, or secrets.
        var fnfDetail = WinFormsEditorRunner.FormatSafeAssemblyLoadDetail(
            new FileNotFoundException("Missing", @"C:\Users\SecretUser\Private\Microsoft.SqlServer.SQLTaskUI.dll"),
            "17.0");
        check(
            fnfDetail.IndexOf("Microsoft.SqlServer.SQLTaskUI", StringComparison.Ordinal) >= 0
            && fnfDetail.IndexOf("SecretUser", StringComparison.Ordinal) < 0,
            "FormatSafeAssemblyLoadDetail surfaces missing assembly name without leaking user paths");

        var csvDetail = WinFormsEditorRunner.FormatSafeAssemblyLoadDetail(
            new FileNotFoundException("Missing", @"C:\Finance\Payroll_Secret_2026.csv"),
            "17.0",
            "MyTopSecretPwd");
        var secretDetail = WinFormsEditorRunner.FormatSafeAssemblyLoadDetail(
            new FileNotFoundException("Missing", "MyTopSecretPwd.dll"),
            "17.0",
            "MyTopSecretPwd");
        check(
            csvDetail.IndexOf("Payroll_Secret", StringComparison.Ordinal) < 0
            && secretDetail.IndexOf("MyTopSecretPwd", StringComparison.Ordinal) < 0,
            "FormatSafeAssemblyLoadDetail suppresses non-assembly data filenames (.csv) and scrubs package passwords");

        var bifeDetail = WinFormsEditorRunner.FormatSafeAssemblyLoadDetail(
            new BadImageFormatException("32-bit", "LegacyX86UI, Version=1.0.0.0"),
            "17.0");
        check(
            bifeDetail.IndexOf("64-bit", StringComparison.Ordinal) >= 0
            && bifeDetail.IndexOf("LegacyX86UI", StringComparison.Ordinal) >= 0,
            "FormatSafeAssemblyLoadDetail reports 64-bit requirement on BadImageFormatException");

        // 5. Strict initial dialog placement & transient Win32 class filtering.
        var (strictX, strictY) = WinFormsEditorRunner.ComputeStrictCenteredDialogPosition(-100, -40, 200, 200, 640, 480, 0, 0, 1920, 1040);
        check(strictX == 0 && strictY == 0,
            "ComputeStrictCenteredDialogPosition strictly clamps edge-clipped initial dialogs inside monitor work area");
        check(
            Win32WindowFocus.IsTransientSystemWindowClass("tooltips_class32")
            && Win32WindowFocus.IsTransientSystemWindowClass("ComboLBox")
            && Win32WindowFocus.IsTransientSystemWindowClass("IME")
            && !Win32WindowFocus.IsTransientSystemWindowClass("#32770"),
            "Win32WindowFocus filters transient tooltip/IME/combo classes while allowing real #32770 dialogs");

        // 6. VsShellThemeShim initializes null s_uiShell + DesignerTheme.Light, returns E_NOTIMPL for unhandled methods,
        //    and DtsDesignServiceProvider.AttachTemporarySite attaches ISite and restores Site=null on dispose.
        var shimEmitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.ThemeShim");
        FakeHighContrastSupport.Reset();
        VsShellThemeShim.EnsureInitializedForType(shimEmitter, typeof(FakeHighContrastSupport));
        uint outColor = 0;
        var hrColor = FakeHighContrastSupport.s_uiShell!.GetVSSysColorEx(-202, out outColor);
        var hrOther = FakeHighContrastSupport.s_uiShell!.UnhandledComMethod();
        check(
            FakeHighContrastSupport.s_uiShell is not null
            && FakeHighContrastSupport.s_designerTheme == FakeHighContrastSupport.DesignerTheme.Light
            && hrColor == 0
            && hrOther == unchecked((int)0x80004001),
            "VsShellThemeShim shims s_uiShell, sets DesignerTheme.Light, serves GetVSSysColorEx, and returns E_NOTIMPL on unhandled methods");

        var sitedTarget = new FakeSitedComponent();
        var sp = new DtsDesignServiceProvider(shimEmitter, new MockPackage("<DTS:Executable />"));
        using (DtsDesignServiceProvider.AttachTemporarySite(sitedTarget, sp))
        {
            check(sitedTarget.Site is not null && ReferenceEquals(sitedTarget.Site.GetService(typeof(IServiceProvider)), sp),
                "DtsDesignServiceProvider.AttachTemporarySite exposes IServiceProvider through ISite");
        }
        check(sitedTarget.Site is null, "DtsDesignServiceProvider.AttachTemporarySite restores Site to null on dispose");
    }

    public interface IFakeVsUiShell
    {
        int GetVSSysColorEx(int dwSysColIndex, out uint pdwRGBval);
        int UnhandledComMethod();
    }

    private static class FakeHighContrastSupport
    {
        public enum DesignerTheme { Dark = 0, Light = 1, Default = 2 }
        public static IFakeVsUiShell? s_uiShell;
        public static DesignerTheme s_designerTheme;
        public static void Reset() { s_uiShell = null; s_designerTheme = DesignerTheme.Dark; }
    }

    private sealed class FakeSitedComponent : System.ComponentModel.IComponent
    {
        public System.ComponentModel.ISite? Site { get; set; }
        public event EventHandler? Disposed { add { } remove { } }
        public void Dispose() { }
    }

    private static void CheckStrictMatchingUiValidationDisposalAndCaps(Action<bool, string> check, StaDispatcher sta)
    {
        var mockAsm = BuildMockManagedDtsRuntimeAssembly();
        var locator = new SingleAssemblyLocator(mockAsm);
        var spyFocus = new SpyWin32WindowFocus();
        using var dispatcher = new SsisHostDispatcher(locator, sta, spyFocus);
        var xmlB64 = Convert.ToBase64String(Encoding.UTF8.GetBytes("<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ObjectName=\"StrictTest\" DTS:ProtectionLevel=\"0\" />"));

        // 1. Strict priority matching: duplicate task names with distinct IDs must open the requested ID, not first name match.
        MockUiControlBoard.NextMode = MockUiMode.AutoOk;
        MockUiControlBoard.LastEditedTaskId = null;
        using (var ctx = new RequestContext(201, WinFormsOpenHandler.MethodName, 0))
        {
            var res = dispatcher.DispatchAsync(
                WinFormsOpenHandler.MethodName,
                new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["sessionId"] = "sess-strict-task-id",
                    ["targetKind"] = "task",
                    ["targetBand"] = "16.0",
                    ["packageXmlBase64"] = xmlB64,
                    ["taskId"] = "{33333333-3333-3333-3333-333333333333}",
                    ["taskName"] = "Execute SQL Task"
                },
                ctx).GetAwaiter().GetResult() as Dictionary<string, object?>;
            check((bool?)res?["changed"] == true, "Duplicate-name task opened cleanly by exact ID");
            check(MockUiControlBoard.LastEditedTaskId == "{33333333-3333-3333-3333-333333333333}", "Exact taskId takes strict priority over earlier colliding taskName");
            check(MockRuntimeFacade.LastLoadedPackage?.Disposed == true, "Package implementing IDisposable is disposed after OK");
        }

        // Unknown taskId with colliding taskName must fail NOT_FOUND (never silently fall back to Name).
        using (var ctx = new RequestContext(202, WinFormsOpenHandler.MethodName, 0))
        {
            string? errCode = null;
            try
            {
                dispatcher.DispatchAsync(
                    WinFormsOpenHandler.MethodName,
                    new Dictionary<string, object?>(StringComparer.Ordinal)
                    {
                        ["sessionId"] = "sess-missing-task-id",
                        ["targetKind"] = "task",
                        ["targetBand"] = "16.0",
                        ["packageXmlBase64"] = xmlB64,
                        ["taskId"] = "{99999999-9999-9999-9999-999999999999}",
                        ["taskName"] = "Execute SQL Task"
                    },
                    ctx).GetAwaiter().GetResult();
            }
            catch (RequestException ex) { errCode = ex.Code; }
            check(errCode == "NOT_FOUND", $"Unknown taskId with colliding taskName fails NOT_FOUND (got '{errCode}')");
            check(MockRuntimeFacade.LastLoadedPackage?.Disposed == true, "Package implementing IDisposable is disposed on NOT_FOUND");
        }

        // Duplicate component names: exact componentId takes strict priority, unknown componentId fails NOT_FOUND.
        MockUiControlBoard.NextComponentEditResult = true;
        MockUiControlBoard.LastEditedComponentId = 0;
        using (var ctx = new RequestContext(203, WinFormsOpenHandler.MethodName, 0))
        {
            dispatcher.DispatchAsync(
                WinFormsOpenHandler.MethodName,
                new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["sessionId"] = "sess-strict-comp-id",
                    ["targetKind"] = "component",
                    ["targetBand"] = "16.0",
                    ["packageXmlBase64"] = xmlB64,
                    ["taskId"] = "{22222222-2222-2222-2222-222222222222}",
                    ["componentId"] = "202",
                    ["componentName"] = "OLE DB Source"
                },
                ctx).GetAwaiter().GetResult();
            check(MockUiControlBoard.LastEditedComponentId == 202, "Exact componentId takes strict priority over earlier colliding componentName");
        }

        using (var ctx = new RequestContext(204, WinFormsOpenHandler.MethodName, 0))
        {
            string? errCode = null;
            try
            {
                dispatcher.DispatchAsync(
                    WinFormsOpenHandler.MethodName,
                    new Dictionary<string, object?>(StringComparer.Ordinal)
                    {
                        ["sessionId"] = "sess-missing-comp-id",
                        ["targetKind"] = "component",
                        ["targetBand"] = "16.0",
                        ["packageXmlBase64"] = xmlB64,
                        ["taskId"] = "{22222222-2222-2222-2222-222222222222}",
                        ["componentId"] = "999",
                        ["componentName"] = "OLE DB Source"
                    },
                    ctx).GetAwaiter().GetResult();
            }
            catch (RequestException ex) { errCode = ex.Code; }
            check(errCode == "NOT_FOUND", $"Unknown componentId with colliding componentName fails NOT_FOUND (got '{errCode}')");
        }

        // 2. Crafted non-UI UITypeName must be rejected BEFORE Activator.CreateInstance invokes its constructor!
        TrapNonUiType.ConstructorInvoked = false;
        using (var ctx = new RequestContext(205, WinFormsOpenHandler.MethodName, 0))
        {
            string? errCode = null;
            try
            {
                dispatcher.DispatchAsync(
                    WinFormsOpenHandler.MethodName,
                    new Dictionary<string, object?>(StringComparer.Ordinal)
                    {
                        ["sessionId"] = "sess-trap-ui",
                        ["targetKind"] = "task",
                        ["targetBand"] = "16.0",
                        ["packageXmlBase64"] = xmlB64,
                        ["taskId"] = "{44444444-4444-4444-4444-444444444444}"
                    },
                    ctx).GetAwaiter().GetResult();
            }
            catch (RequestException ex) { errCode = ex.Code; }
            check(errCode == "POLICY_UI_TYPE_DENIED", $"Unregistered non-UI UITypeName rejected before Type.GetType with POLICY_UI_TYPE_DENIED (got '{errCode}')");
            check(!TrapNonUiType.ConstructorInvoked, "Non-UI UITypeName rejected BEFORE Activator.CreateInstance runs constructor");
            check(MockRuntimeFacade.LastLoadedPackage?.Disposed == true, "Package disposed after INVALID_PARAMS rejection");
        }

        // 3. Pre-cancelled RequestContext cancels cleanly before modal ShowDialog hangs.
        MockUiControlBoard.NextMode = MockUiMode.BlockUntilSignaled;
        using (var ctx = new RequestContext(206, WinFormsOpenHandler.MethodName, 0))
        {
            ctx.Cancel(CancelReason.User, offThread: false);
            var cancelledCleanly = false;
            try
            {
                dispatcher.DispatchAsync(
                    WinFormsOpenHandler.MethodName,
                    new Dictionary<string, object?>(StringComparer.Ordinal)
                    {
                        ["sessionId"] = "sess-precancel",
                        ["targetKind"] = "task",
                        ["targetBand"] = "16.0",
                        ["packageXmlBase64"] = xmlB64,
                        ["taskId"] = "{11111111-1111-1111-1111-111111111111}"
                    },
                    ctx).GetAwaiter().GetResult();
            }
            catch (OperationCanceledException) { cancelledCleanly = true; }
            check(cancelledCleanly, "Pre-cancelled WinForms request cancels cleanly without entering blocking ShowDialog");
            check(MockRuntimeFacade.LastLoadedPackage?.Disposed == true, "Package disposed after pre-cancellation");
        }

        // 4. DtsDesignServiceProvider.ProbedServiceNames is bounded at 256 entries.
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.CapCheck");
        var provider = new DtsDesignServiceProvider(emitter, new MockPackage("<DTS:Executable />"));
        var probeAsm = BuildManyProbeInterfacesAssembly(300);
        foreach (var type in probeAsm.GetTypes())
            provider.GetService(type);
        check(provider.ProbedServiceNames.Count == 256, $"ProbedServiceNames capped at 256 (got {provider.ProbedServiceNames.Count})");

        // 5. WinFormsEditorRunner surfaces IDTSEvents.OnError DPAPI 0x8009000B failure clearly and scrubs secrets!
        const string runnerSecret = "RunnerSecret!1";
        MockRuntimeFacade.SimulateDpapiEventError = $"Failed to decrypt protected XML node with 0x8009000B Key not valid for use in specified state. Secret={runnerSecret}";
        try
        {
            var runner = new WinFormsEditorRunner(
                new RuntimeAssemblyLoader(locator),
                new DynamicAdapterEmitter("Varia.SsisHost.Tests.DpapiRunner"),
                sta,
                new WinFormsModalTracker(),
                spyFocus);
            RequestException? dpapiEx = null;
            try
            {
                runner.RunAsync(
                    new WinFormsOpenRequest(
                        sessionId: "sess-dpapi-event-err",
                        targetKind: "task",
                        targetBand: "16.0",
                        packageXml: "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"1\" />",
                        taskId: "{11111111-1111-1111-1111-111111111111}",
                        taskRefId: null,
                        taskName: "Execute SQL Task",
                        componentId: null,
                        componentName: null,
                        packagePassword: runnerSecret),
                    CancellationToken.None).GetAwaiter().GetResult();
            }
            catch (RequestException ex) { dpapiEx = ex; }
            check(dpapiEx is not null
                && dpapiEx.Code == "SSIS_UNSUPPORTED_PROTECTION_LEVEL"
                && dpapiEx.Message.Contains("UserKey (DPAPI)")
                && dpapiEx.Message.Contains("0x8009000B")
                && !dpapiEx.Message.Contains(runnerSecret),
                $"WinFormsEditorRunner formats IDTSEvents.OnError DPAPI failure clearly and scrubs secrets (code={dpapiEx?.Code}, msg='{dpapiEx?.Message}')");
        }
        finally
        {
            MockRuntimeFacade.SimulateDpapiEventError = null;
        }

        // 6. WinFormsEditorRunner ALSO formats IDTSEvents.OnError DPAPI 0x8009000B failure during SaveToXML and scrubs secrets!
        const string saveSecret = "SaveSecret!2";
        MockUiControlBoard.NextMode = MockUiMode.AutoOk;
        MockRuntimeFacade.SimulateSaveDpapiEventError = $"Failed to encrypt protected XML node with 0x8009000B Key not valid for use in specified state. Secret={saveSecret}";
        try
        {
            var runner = new WinFormsEditorRunner(
                new RuntimeAssemblyLoader(locator),
                new DynamicAdapterEmitter("Varia.SsisHost.Tests.DpapiSaveRunner"),
                sta,
                new WinFormsModalTracker(),
                spyFocus);
            RequestException? saveDpapiEx = null;
            try
            {
                runner.RunAsync(
                    new WinFormsOpenRequest(
                        sessionId: "sess-dpapi-save-err",
                        targetKind: "task",
                        targetBand: "16.0",
                        packageXml: "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"1\" />",
                        taskId: "{11111111-1111-1111-1111-111111111111}",
                        taskRefId: null,
                        taskName: "Execute SQL Task",
                        componentId: null,
                        componentName: null,
                        packagePassword: saveSecret),
                    CancellationToken.None).GetAwaiter().GetResult();
            }
            catch (RequestException ex) { saveDpapiEx = ex; }
            check(saveDpapiEx is not null
                && saveDpapiEx.Code == "SSIS_UNSUPPORTED_PROTECTION_LEVEL"
                && saveDpapiEx.Message.Contains("UserKey (DPAPI)")
                && saveDpapiEx.Message.Contains("0x8009000B")
                && !saveDpapiEx.Message.Contains(saveSecret),
                $"WinFormsEditorRunner formats SaveToXML IDTSEvents.OnError DPAPI failure clearly and scrubs secrets (code={saveDpapiEx?.Code}, msg='{saveDpapiEx?.Message}')");
        }
        finally
        {
            MockRuntimeFacade.SimulateSaveDpapiEventError = null;
        }
    }

    private static void CheckMultiPackageConcurrentStaAndFocusContracts(Action<bool, string> check, StaDispatcher sta)
    {
        // 1. Varia.SsisHost.Program.TryParseAllowForegroundArgs validates positive uint PIDs cleanly.
        check(!Varia.SsisHost.Program.TryParseAllowForegroundArgs(Array.Empty<string>(), out _, out _), "TryParseAllowForegroundArgs ignores empty args");
        check(!Varia.SsisHost.Program.TryParseAllowForegroundArgs(new[] { "--remote-winforms-session", "abc" }, out _, out _), "TryParseAllowForegroundArgs ignores unrelated flags");
        check(Varia.SsisHost.Program.TryParseAllowForegroundArgs(new[] { "--allow-foreground", "4242" }, out var parsedPid, out var errOk) && parsedPid == 4242 && errOk is null,
            "TryParseAllowForegroundArgs parses valid positive PID");
        check(Varia.SsisHost.Program.TryParseAllowForegroundArgs(new[] { "--allow-foreground", "0" }, out _, out var errZero) && errZero is not null,
            "TryParseAllowForegroundArgs rejects PID 0");
        check(Varia.SsisHost.Program.TryParseAllowForegroundArgs(new[] { "--allow-foreground", "not-a-pid" }, out _, out var errNaN) && errNaN is not null,
            "TryParseAllowForegroundArgs rejects non-numeric PID");

        // 2. WinFormsModalTracker Option C: allows distinct packages concurrently, blocks same package and caps at MaxConcurrentSessions.
        var tracker = new WinFormsModalTracker();
        var spy = new SpyWin32WindowFocus();
        check(tracker.TryBeginSession("s-pkg1", 101, "pkg-1", isStream: false) == WinFormsSessionBeginResult.Started, "Tracker starts pkg-1 session");
        check(tracker.TryBeginSession("s-pkg1-dup", 102, "pkg-1", isStream: false) == WinFormsSessionBeginResult.PackageBusy, "Tracker blocks second concurrent session on same pkg-1");
        check(tracker.TryBeginSession("s-pkg1", 103, "pkg-2", isStream: false) == WinFormsSessionBeginResult.DuplicateSession, "Tracker blocks duplicate sessionId");
        check(tracker.TryBeginSession("s-pkg2", 104, "pkg-2", isStream: false) == WinFormsSessionBeginResult.Started, "Tracker allows concurrent session on distinct pkg-2");
        check(tracker.ActiveCount == 2, $"Tracker tracks both concurrent sessions (got {tracker.ActiveCount})");

        var hwnd1 = new IntPtr(0x1111);
        var hwnd2 = new IntPtr(0x2222);
        tracker.UpdateHandle("s-pkg1", hwnd1);
        tracker.UpdateHandle("s-pkg2", hwnd2);

        var btf1 = tracker.TryBringToFront(spy, "s-pkg1");
        check(btf1.Focused && spy.LastBroughtToFront == hwnd1, "TryBringToFront targets exact s-pkg1 HWND");
        var btf2 = tracker.TryBringToFront(spy, "s-pkg2");
        check(btf2.Focused && spy.LastBroughtToFront == hwnd2, "TryBringToFront targets exact s-pkg2 HWND");

        // Per-session close targets ONLY s-pkg1, leaving s-pkg2 untouched.
        tracker.RequestCloseSession(spy, "s-pkg1");
        check(spy.LastCloseRequested == hwnd1, "RequestCloseSession closes only targeted session HWND");
        tracker.EndSession("s-pkg1");
        check(tracker.ActiveCount == 1 && tracker.GetHandleForSession("s-pkg2") == hwnd2, "Ending s-pkg1 leaves s-pkg2 active");
        tracker.EndSession("s-pkg2");
        check(!tracker.IsActive, "Tracker returns to inactive after all sessions end");

        // Untagged (null packageKey) sessions fail closed to HostBusy whenever another session is active.
        check(tracker.TryBeginSession("untagged-1", 150, null, isStream: false) == WinFormsSessionBeginResult.Started, "Tracker starts single untagged session");
        check(tracker.TryBeginSession("untagged-2", 151, null, isStream: false) == WinFormsSessionBeginResult.HostBusy, "Tracker blocks second untagged session with HostBusy");
        check(tracker.TryBeginSession("tagged-after-untagged", 152, "pkg-z", isStream: false) == WinFormsSessionBeginResult.HostBusy, "Tracker blocks tagged session while untagged session is active");
        tracker.EndSession("untagged-1");
        check(tracker.TryBeginSession("tagged-first", 153, "pkg-z", isStream: false) == WinFormsSessionBeginResult.Started, "Tracker starts tagged session");
        check(tracker.TryBeginSession("untagged-after-tagged", 154, null, isStream: false) == WinFormsSessionBeginResult.HostBusy, "Tracker blocks untagged session while tagged session is active");
        tracker.EndSession("tagged-first");

        // Bounded cap check (MaxConcurrentSessions)
        for (var i = 0; i < WinFormsModalTracker.MaxConcurrentSessions; i++)
            check(tracker.TryBeginSession($"cap-{i}", 200u + (uint)i, $"pkg-cap-{i}", isStream: false) == WinFormsSessionBeginResult.Started, $"Tracker starts session {i} within cap");
        check(tracker.TryBeginSession("cap-overflow", 999u, "pkg-cap-overflow", isStream: false) == WinFormsSessionBeginResult.HostBusy,
            "Tracker rejects session beyond MaxConcurrentSessions with HostBusy");
        for (var i = 0; i < WinFormsModalTracker.MaxConcurrentSessions; i++)
            tracker.EndSession($"cap-{i}");

        // 3. Concurrent two-package WinForms open runs on two distinct STA threads, blocks same package with BUSY,
        //    and per-session cancellation closes only session A while session B remains open!
        var mockAsm = BuildMockManagedDtsRuntimeAssembly();
        var locator = new SingleAssemblyLocator(mockAsm);
        var multiSpy = new SpyWin32WindowFocus();
        using var dispatcher = new SsisHostDispatcher(locator, sta, multiSpy);
        var xmlB64 = Convert.ToBase64String(Encoding.UTF8.GetBytes("<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"0\" />"));

        MockUiControlBoard.NextMode = MockUiMode.BlockUntilSignaled;
        MockUiControlBoard.ReleaseDialog.Reset();
        var readyA = new ManualResetEventSlim(false);
        var readyB = new ManualResetEventSlim(false);
        var threadIdA = 0;
        var threadIdB = 0;
        MockUiControlBoard.OnDialogShownHook = tid =>
        {
            if (Interlocked.CompareExchange(ref threadIdA, tid, 0) == 0) readyA.Set();
            else if (Interlocked.CompareExchange(ref threadIdB, tid, 0) == 0) readyB.Set();
        };

        try
        {
            using var ctxA = new RequestContext(301, WinFormsOpenHandler.MethodName, 0);
            using var ctxB = new RequestContext(302, WinFormsOpenHandler.MethodName, 0);

            var taskA = dispatcher.DispatchAsync(
                WinFormsOpenHandler.MethodName,
                new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["sessionId"] = "sess-multi-a",
                    ["packageId"] = "pkg-multi-a",
                    ["targetKind"] = "task",
                    ["targetBand"] = "16.0",
                    ["packageXmlBase64"] = xmlB64,
                    ["taskId"] = "{11111111-1111-1111-1111-111111111111}"
                },
                ctxA);

            check(readyA.Wait(TimeSpan.FromSeconds(5)), "Package A blocking dialog started on STA thread A");

            // Same-package second open must fail immediately with BUSY!
            using (var ctxSamePkg = new RequestContext(303, WinFormsOpenHandler.MethodName, 0))
            {
                string? samePkgCode = null;
                try
                {
                    dispatcher.DispatchAsync(
                        WinFormsOpenHandler.MethodName,
                        new Dictionary<string, object?>(StringComparer.Ordinal)
                        {
                            ["sessionId"] = "sess-multi-a-second",
                            ["packageId"] = "pkg-multi-a",
                            ["targetKind"] = "task",
                            ["targetBand"] = "16.0",
                            ["packageXmlBase64"] = xmlB64,
                            ["taskId"] = "{11111111-1111-1111-1111-111111111111}"
                        },
                        ctxSamePkg).GetAwaiter().GetResult();
                }
                catch (RequestException ex) { samePkgCode = ex.Code; }
                check(samePkgCode == "BUSY", $"Second concurrent WinForms open on same package fails BUSY (got '{samePkgCode}')");
            }

            // Different package opens concurrently on a dedicated STA thread!
            var taskB = dispatcher.DispatchAsync(
                WinFormsOpenHandler.MethodName,
                new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["sessionId"] = "sess-multi-b",
                    ["packageId"] = "pkg-multi-b",
                    ["targetKind"] = "task",
                    ["targetBand"] = "16.0",
                    ["packageXmlBase64"] = xmlB64,
                    ["taskId"] = "{11111111-1111-1111-1111-111111111111}"
                },
                ctxB);

            check(readyB.Wait(TimeSpan.FromSeconds(5)), "Package B blocking dialog started concurrently on dedicated STA thread B");
            check(threadIdA != 0 && threadIdB != 0 && threadIdA != threadIdB,
                $"Concurrent packages run on distinct STA threads (A={threadIdA}, B={threadIdB})");
            check(dispatcher.ModalTracker.ActiveCount == 2, "ModalTracker reports 2 concurrent active package sessions");

            // Cancel ONLY session A -> taskA cancels cleanly while taskB stays running!
            ctxA.Cancel(CancelReason.User, offThread: true);
            var aCancelled = false;
            try
            {
                check(Task.WhenAny(taskA, Task.Delay(5000)).GetAwaiter().GetResult() == taskA, "Cancelled session A finished promptly");
                taskA.GetAwaiter().GetResult();
            }
            catch (OperationCanceledException) { aCancelled = true; }
            check(aCancelled, "Cancelling session A throws OperationCanceledException cleanly");
            check(!taskB.IsCompleted && dispatcher.ModalTracker.ActiveCount == 1, "Session B remains open after cancelling session A");

            // Release session B cleanly.
            MockUiControlBoard.ReleaseDialog.Set();
            check(Task.WhenAny(taskB, Task.Delay(5000)).GetAwaiter().GetResult() == taskB, "Session B completed cleanly after release");
            _ = taskB.GetAwaiter().GetResult();
            check(dispatcher.ModalTracker.ActiveCount == 0, "ModalTracker empty after both concurrent sessions end");
        }
        finally
        {
            MockUiControlBoard.OnDialogShownHook = null;
            MockUiControlBoard.ReleaseDialog.Set();
            readyA.Dispose();
            readyB.Dispose();
        }

        // 4. wasForegroundAtClose reflects IWin32WindowFocus.IsForegroundWindow accurately (true vs false).
        MockUiControlBoard.NextMode = MockUiMode.AutoCancel;
        multiSpy.ForegroundReturnValue = true;
        using (var fgCtx = new RequestContext(310, WinFormsOpenHandler.MethodName, 0))
        {
            var fgRes = dispatcher.DispatchAsync(
                WinFormsOpenHandler.MethodName,
                new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["sessionId"] = "sess-fg-true",
                    ["packageId"] = "pkg-fg",
                    ["targetKind"] = "task",
                    ["targetBand"] = "16.0",
                    ["packageXmlBase64"] = xmlB64,
                    ["taskId"] = "{11111111-1111-1111-1111-111111111111}"
                },
                fgCtx).GetAwaiter().GetResult() as Dictionary<string, object?>;
            check((bool?)fgRes?["wasForegroundAtClose"] == true, "wasForegroundAtClose=true when WinForms dialog was foreground at close");
        }

        multiSpy.ForegroundReturnValue = false;
        using (var bgCtx = new RequestContext(311, WinFormsOpenHandler.MethodName, 0))
        {
            var bgRes = dispatcher.DispatchAsync(
                WinFormsOpenHandler.MethodName,
                new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["sessionId"] = "sess-fg-false",
                    ["packageId"] = "pkg-fg",
                    ["targetKind"] = "task",
                    ["targetBand"] = "16.0",
                    ["packageXmlBase64"] = xmlB64,
                    ["taskId"] = "{11111111-1111-1111-1111-111111111111}"
                },
                bgCtx).GetAwaiter().GetResult() as Dictionary<string, object?>;
            check((bool?)bgRes?["wasForegroundAtClose"] == false, "wasForegroundAtClose=false when another app was foreground at close");
        }
    }

    private static Assembly BuildManyProbeInterfacesAssembly(int count)
    {
        var name = new AssemblyName("MockProbeCap_" + Guid.NewGuid().ToString("N"));
        var ab = AssemblyBuilder.DefineDynamicAssembly(name, AssemblyBuilderAccess.Run);
        var mb = ab.DefineDynamicModule(name.Name + ".dll");
        for (var i = 0; i < count; i++)
        {
            var t = mb.DefineType($"EnvDTE.ProbeService{i}", TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract);
            t.CreateType();
        }
        return ab;
    }

    private static void WriteFrame(Stream stream, FrameKind kind, uint id, uint arg, byte[] body)
    {
        var frame = Frames.Encode(kind, id, arg, body);
        stream.Write(frame, 0, frame.Length);
        stream.Flush();
    }

    private sealed class SpyWin32WindowFocus : IWin32WindowFocus
    {
        public IntPtr LastBroughtToFront { get; private set; }
        public IntPtr LastCloseRequested { get; private set; }
        public IntPtr FallbackThreadWindow { get; set; }
        public uint LastDiscoveredThreadId { get; private set; }
        public IntPtr LastExcludedOwnerHwnd { get; private set; }
        public bool ForegroundReturnValue { get; set; } = true;

        public bool IsValidWindow(IntPtr hwnd) => hwnd != IntPtr.Zero;

        public bool IsForegroundWindow(IntPtr hwnd) => hwnd != IntPtr.Zero && ForegroundReturnValue;

        public bool BringToFront(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return false;
            LastBroughtToFront = hwnd;
            return true;
        }

        public void RequestClose(IntPtr hwnd)
        {
            LastCloseRequested = hwnd;
        }

        public IntPtr FindVisibleThreadWindow(uint nativeThreadId, IntPtr excludeHwnd)
        {
            LastDiscoveredThreadId = nativeThreadId;
            LastExcludedOwnerHwnd = excludeHwnd;
            return FallbackThreadWindow != IntPtr.Zero && FallbackThreadWindow != excludeHwnd
                ? FallbackThreadWindow
                : IntPtr.Zero;
        }

        public IntPtr ResolveActivePopup(IntPtr hwnd) => hwnd;
    }

    private sealed class SingleAssemblyLocator : IManagedDtsLocator
    {
        private readonly Assembly assembly;
        public SingleAssemblyLocator(Assembly assembly) => this.assembly = assembly;

        public IReadOnlyList<ManagedDtsBandInfo> ProbeBands() => new[]
        {
            new ManagedDtsBandInfo("15.0", "2019", "15.0.0.0", false),
            new ManagedDtsBandInfo("16.0", "2022", "16.0.0.0", true, "16.0.0.0", "memory://mock"),
            new ManagedDtsBandInfo("17.0", "2025", "17.0.0.0", false)
        };

        public Assembly LoadBand(string band) => band == "16.0" ? assembly : throw new FileNotFoundException($"Band {band} not installed.");
    }

    private static Assembly BuildMockDesignInterfacesAssembly()
    {
        var name = new AssemblyName("MockSsisDesignInterfaces_" + Guid.NewGuid().ToString("N"));
        var ab = AssemblyBuilder.DefineDynamicAssembly(name, AssemblyBuilderAccess.Run);
        var mb = ab.DefineDynamicModule(name.Name + ".dll");

        var connSvc = mb.DefineType("Microsoft.SqlServer.Dts.Runtime.Design.IDtsConnectionService", TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract);
        connSvc.DefineMethod("GetConnections", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, typeof(object), Type.EmptyTypes);
        connSvc.DefineMethod("CreateConnection", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, typeof(ArrayList), new[] { typeof(string) });
        connSvc.CreateType();

        var varSvc = mb.DefineType("Microsoft.SqlServer.Dts.Runtime.Design.IDtsVariableService", TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract);
        varSvc.DefineMethod("GetVariables", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, typeof(object), Type.EmptyTypes);
        varSvc.DefineMethod("PromptAndCreateVariable", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, typeof(object), new[] { typeof(IWin32Window), typeof(object) });
        varSvc.CreateType();

        var errSvc = mb.DefineType("Microsoft.SqlServer.Dts.Design.IErrorCollectionService", TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract);
        errSvc.DefineMethod("AddError", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, typeof(void), new[] { typeof(string) });
        errSvc.DefineMethod("AddWarning", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, typeof(void), new[] { typeof(string) });
        errSvc.DefineMethod("ClearErrors", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, typeof(void), Type.EmptyTypes);
        errSvc.DefineMethod("GetErrorMessage", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, typeof(string), Type.EmptyTypes);
        errSvc.CreateType();

        var clipSvc = mb.DefineType("Microsoft.SqlServer.Dts.Runtime.Design.IDtsClipboardService", TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract);
        var getPaste = clipSvc.DefineMethod("get_IsPasteActive", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual | MethodAttributes.SpecialName, typeof(bool), Type.EmptyTypes);
        var pasteProp = clipSvc.DefineProperty("IsPasteActive", PropertyAttributes.None, typeof(bool), Type.EmptyTypes);
        pasteProp.SetGetMethod(getPaste);
        clipSvc.CreateType();

        var helpSvc = mb.DefineType("Microsoft.SqlServer.Dts.Design.IDtsHelpService", TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract);
        helpSvc.DefineMethod("ShowHelp", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, typeof(void), new[] { typeof(string) });
        helpSvc.CreateType();

        var dte = mb.DefineType("EnvDTE.DTE", TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract);
        dte.CreateType();

        return ab;
    }

    private static Assembly BuildMockManagedDtsRuntimeAssembly()
    {
        var name = new AssemblyName("MockManagedDtsRuntime_" + Guid.NewGuid().ToString("N"));
        var ab = AssemblyBuilder.DefineDynamicAssembly(name, AssemblyBuilderAccess.Run);
        var mb = ab.DefineDynamicModule(name.Name + ".dll");

        // Emit Microsoft.SqlServer.Dts.Runtime.IDTSEvents
        var eventsIf = mb.DefineType("Microsoft.SqlServer.Dts.Runtime.IDTSEvents", TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract);
        eventsIf.DefineMethod("OnWarning", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, typeof(void), new[] { typeof(string), typeof(int), typeof(string), typeof(string) });
        eventsIf.DefineMethod("OnError", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, typeof(bool), new[] { typeof(string), typeof(int), typeof(string), typeof(string) });
        var eventsType = eventsIf.CreateType()!;

        // Emit Microsoft.SqlServer.Dts.Runtime.Application forwarding to MockRuntimeFacade
        var appBuilder = mb.DefineType("Microsoft.SqlServer.Dts.Runtime.Application", TypeAttributes.Public | TypeAttributes.Class, typeof(object));
        appBuilder.DefineDefaultConstructor(MethodAttributes.Public);

        var loadMethod = appBuilder.DefineMethod("LoadFromXml", MethodAttributes.Public, typeof(MockPackage), new[] { typeof(string), eventsType });
        var loadIl = loadMethod.GetILGenerator();
        loadIl.Emit(OpCodes.Ldarg_1);
        loadIl.Emit(OpCodes.Ldarg_2);
        loadIl.Emit(OpCodes.Call, typeof(MockRuntimeFacade).GetMethod(nameof(MockRuntimeFacade.LoadFromXml))!);
        loadIl.Emit(OpCodes.Ret);

        var saveMethod = appBuilder.DefineMethod("SaveToXml", MethodAttributes.Public, typeof(void), new[] { typeof(string).MakeByRefType(), typeof(MockPackage), eventsType });
        var saveIl = saveMethod.GetILGenerator();
        saveIl.Emit(OpCodes.Ldarg_1);
        saveIl.Emit(OpCodes.Ldarg_2);
        saveIl.Emit(OpCodes.Ldarg_3);
        saveIl.Emit(OpCodes.Call, typeof(MockRuntimeFacade).GetMethod(nameof(MockRuntimeFacade.SaveToXml))!);
        saveIl.Emit(OpCodes.Ret);

        var getTaskInfos = appBuilder.DefineMethod("get_TaskInfos", MethodAttributes.Public | MethodAttributes.SpecialName, typeof(IReadOnlyList<MockCatalogInfo>), Type.EmptyTypes);
        var tiIl = getTaskInfos.GetILGenerator();
        tiIl.Emit(OpCodes.Call, typeof(MockRuntimeFacade).GetMethod(nameof(MockRuntimeFacade.GetTaskInfos))!);
        tiIl.Emit(OpCodes.Ret);
        var tiProp = appBuilder.DefineProperty("TaskInfos", PropertyAttributes.None, typeof(IReadOnlyList<MockCatalogInfo>), Type.EmptyTypes);
        tiProp.SetGetMethod(getTaskInfos);

        var getCompInfos = appBuilder.DefineMethod("get_PipelineComponentInfos", MethodAttributes.Public | MethodAttributes.SpecialName, typeof(IReadOnlyList<MockCatalogInfo>), Type.EmptyTypes);
        var ciIl = getCompInfos.GetILGenerator();
        ciIl.Emit(OpCodes.Call, typeof(MockRuntimeFacade).GetMethod(nameof(MockRuntimeFacade.GetPipelineComponentInfos))!);
        ciIl.Emit(OpCodes.Ret);
        var ciProp = appBuilder.DefineProperty("PipelineComponentInfos", PropertyAttributes.None, typeof(IReadOnlyList<MockCatalogInfo>), Type.EmptyTypes);
        ciProp.SetGetMethod(getCompInfos);

        appBuilder.CreateType();
        return ab;
    }

    public enum MockUiMode { AutoOk, AutoCancel, BlockUntilSignaled }

    public static class MockUiControlBoard
    {
        public static MockUiMode NextMode = MockUiMode.AutoOk;
        public static string NextUpdatedSql = "SELECT 2";
        public static bool NextComponentEditResult = true;
        public static ApartmentState LastApartmentState = ApartmentState.Unknown;
        public static bool LastServiceProviderChecked;
        public static string? LastEditedTaskId;
        public static int LastEditedComponentId;
        public static IntPtr CapturedDialogHandle = IntPtr.Zero;
        public static Action<int>? OnDialogShownHook;
        public static readonly ManualResetEventSlim DialogShown = new(false);
        public static readonly ManualResetEventSlim ReleaseDialog = new(false);
    }

    public sealed class MockCatalogInfo
    {
        public MockCatalogInfo(string creationName, string uiTypeName)
        {
            CreationName = creationName;
            UITypeName = uiTypeName;
        }

        public string CreationName { get; }
        public string UITypeName { get; }
    }

    public static class MockRuntimeFacade
    {
        public static MockPackage? LastLoadedPackage { get; private set; }
        public static string? SimulateDpapiEventError { get; set; }
        public static string? SimulateSaveDpapiEventError { get; set; }

        public static IReadOnlyList<MockCatalogInfo> GetTaskInfos() => new[]
        {
            new MockCatalogInfo("Mock.SqlTask", typeof(MockTaskUi).AssemblyQualifiedName!)
        };

        public static IReadOnlyList<MockCatalogInfo> GetPipelineComponentInfos() => new[]
        {
            new MockCatalogInfo("Mock.OleDbSource", typeof(MockComponentUi).AssemblyQualifiedName!)
        };

        public static MockPackage LoadFromXml(string xml, object? events)
        {
            if (SimulateDpapiEventError is not null)
            {
                var onError = events?.GetType().GetInterfaces()
                    .FirstOrDefault(i => i.Name == "IDTSEvents")?
                    .GetMethod("OnError");
                onError?.Invoke(events, new object?[] { "Package", unchecked((int)0x8009000B), SimulateDpapiEventError, string.Empty });
                throw new InvalidOperationException("Generic ManagedDTS load failure.");
            }
            var pkg = new MockPackage(xml);
            LastLoadedPackage = pkg;
            return pkg;
        }

        public static void SaveToXml(ref string xml, MockPackage package, object? events)
        {
            if (SimulateSaveDpapiEventError is not null)
            {
                var onError = events?.GetType().GetInterfaces()
                    .FirstOrDefault(i => i.Name == "IDTSEvents")?
                    .GetMethod("OnError");
                onError?.Invoke(events, new object?[] { "Package", unchecked((int)0x8009000B), SimulateSaveDpapiEventError, string.Empty });
                throw new InvalidOperationException("Generic ManagedDTS save failure.");
            }
            xml = package.Serialize();
        }
    }

    public sealed class TrapNonUiType
    {
        public static bool ConstructorInvoked;
        public TrapNonUiType()
        {
            ConstructorInvoked = true;
        }
    }

    public sealed class MockConnections
    {
        public List<string> Items { get; } = new();
        public object Add(string creationName)
        {
            Items.Add(creationName);
            return creationName;
        }
    }

    public sealed class MockVariables
    {
        public List<string> Names { get; } = new();
    }

    public sealed class MockPackage : IDisposable
    {
        public MockPackage(string rawXml)
        {
            RawXml = rawXml;
            SqlTask = new MockTaskHost(this, "{11111111-1111-1111-1111-111111111111}", "Package\\Execute SQL Task", "Execute SQL Task", typeof(MockTaskUi).AssemblyQualifiedName!);
            DataFlowTask = new MockTaskHost(this, "{22222222-2222-2222-2222-222222222222}", "Package\\Data Flow Task", "Data Flow Task", string.Empty)
            {
                InnerObject = new MockMainPipe(this)
            };
            DuplicateNamedSqlTask = new MockTaskHost(this, "{33333333-3333-3333-3333-333333333333}", "Package\\Sequence\\Execute SQL Task", "Execute SQL Task", typeof(MockTaskUi).AssemblyQualifiedName!);
            TrapUiTask = new MockTaskHost(this, "{44444444-4444-4444-4444-444444444444}", "Package\\Trap Task", "Trap Task", typeof(TrapNonUiType).AssemblyQualifiedName!);
            Executables = new List<object> { SqlTask, DataFlowTask, DuplicateNamedSqlTask, TrapUiTask };
            EventHandlers = new List<object>();
        }

        public string RawXml { get; set; }
        public bool Disposed { get; private set; }
        public MockConnections Connections { get; } = new();
        public MockVariables Variables { get; } = new();
        public List<object> Executables { get; }
        public List<object> EventHandlers { get; }
        public MockTaskHost SqlTask { get; }
        public MockTaskHost DataFlowTask { get; }
        public MockTaskHost DuplicateNamedSqlTask { get; }
        public MockTaskHost TrapUiTask { get; }

        public string Serialize() => RawXml;
        public void Dispose() => Disposed = true;
    }

    public sealed class MockTaskHost
    {
        public MockTaskHost(MockPackage owner, string id, string refId, string name, string uiTypeName)
        {
            Owner = owner;
            ID = id;
            RefId = refId;
            Name = name;
            UITypeName = uiTypeName;
        }

        public MockPackage Owner { get; }
        public string ID { get; }
        public string RefId { get; }
        public string Name { get; }
        public string UITypeName { get; }
        public object? InnerObject { get; set; }
        public List<object> Executables { get; } = new();
    }

    public sealed class MockMainPipe
    {
        public MockMainPipe(MockPackage owner)
        {
            ComponentMetaDataCollection = new List<object>
            {
                new MockComponentMetaData(owner, 101, "OLE DB Source", typeof(MockComponentUi).AssemblyQualifiedName!),
                new MockComponentMetaData(owner, 202, "OLE DB Source", typeof(MockComponentUi).AssemblyQualifiedName!)
            };
        }

        public List<object> ComponentMetaDataCollection { get; }
    }

    public sealed class MockComponentMetaData
    {
        public MockComponentMetaData(MockPackage owner, int id, string name, string uiTypeName)
        {
            Owner = owner;
            ID = id;
            Name = name;
            UITypeName = uiTypeName;
        }

        public MockPackage Owner { get; }
        public int ID { get; }
        public string Name { get; }
        public string UITypeName { get; }
    }

    public sealed class MockTaskUi
    {
        private MockTaskHost? taskHost;
        private IServiceProvider? serviceProvider;

        public void Initialize(object taskHostObj, IServiceProvider sp)
        {
            MockUiControlBoard.LastApartmentState = Thread.CurrentThread.GetApartmentState();
            taskHost = (MockTaskHost)taskHostObj;
            MockUiControlBoard.LastEditedTaskId = taskHost.ID;
            serviceProvider = sp;
            MockUiControlBoard.LastServiceProviderChecked = ReferenceEquals(sp.GetService(typeof(IServiceProvider)), sp);
        }

        public ContainerControl GetView()
        {
            var form = new Form
            {
                Text = "Mock SSIS Task Editor",
                ShowInTaskbar = false,
                StartPosition = FormStartPosition.Manual,
                Left = -32000,
                Top = -32000,
                Width = 220,
                Height = 120
            };

            form.Shown += (_, _) =>
            {
                MockUiControlBoard.LastApartmentState = Thread.CurrentThread.GetApartmentState();
                MockUiControlBoard.CapturedDialogHandle = form.Handle;
                if (MockUiControlBoard.NextMode == MockUiMode.AutoOk)
                {
                    if (taskHost is not null)
                        taskHost.Owner.RawXml = $"<DTS:Executable><Task sql=\"{MockUiControlBoard.NextUpdatedSql}\" /></DTS:Executable>";
                    form.DialogResult = DialogResult.OK;
                    form.Close();
                }
                else if (MockUiControlBoard.NextMode == MockUiMode.AutoCancel)
                {
                    if (taskHost is not null)
                        taskHost.Owner.RawXml = "<DTS:Executable><Task sql=\"MUTATED_ON_CANCEL\" /></DTS:Executable>";
                    form.DialogResult = DialogResult.Cancel;
                    form.Close();
                }
                else
                {
                    MockUiControlBoard.DialogShown.Set();
                    MockUiControlBoard.OnDialogShownHook?.Invoke(Thread.CurrentThread.ManagedThreadId);
                    var closePoll = new System.Windows.Forms.Timer { Interval = 15 };
                    closePoll.Tick += (_, _) =>
                    {
                        if (MockUiControlBoard.ReleaseDialog.IsSet)
                        {
                            closePoll.Stop();
                            closePoll.Dispose();
                            form.DialogResult = DialogResult.Cancel;
                            form.Close();
                        }
                    };
                    form.FormClosed += (_, _) =>
                    {
                        closePoll.Stop();
                        closePoll.Dispose();
                    };
                    closePoll.Start();
                }
            };
            return form;
        }
    }

    public sealed class MockComponentUi
    {
        private MockComponentMetaData? component;

        public void Initialize(object componentObj, IServiceProvider sp)
        {
            MockUiControlBoard.LastApartmentState = Thread.CurrentThread.GetApartmentState();
            component = (MockComponentMetaData)componentObj;
            MockUiControlBoard.LastEditedComponentId = component.ID;
        }

        public bool Edit(IWin32Window parentWindow, object? variables, object? connections)
        {
            MockUiControlBoard.LastApartmentState = Thread.CurrentThread.GetApartmentState();
            if (MockUiControlBoard.NextComponentEditResult && component is not null)
            {
                component.Owner.RawXml = "<DTS:Executable><DataFlow ComponentEdited=\"true\" /></DTS:Executable>";
                return true;
            }
            return false;
        }
    }
}
