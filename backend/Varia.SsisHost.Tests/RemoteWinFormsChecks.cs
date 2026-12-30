using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Varia.SsisHost.Handlers;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;
using Varia.SsisHost.WinForms;
using HostProgram = Varia.SsisHost.Program;

namespace Varia.SsisHost.Tests;

internal static class RemoteWinFormsChecks
{
    public static void Run(Action<bool, string> check)
    {
        CheckSession0AndLockedDesktopFailClosed(check);
        CheckTileEncoderBudgetAndJpegFallback(check);
        CheckNegativeMultiMonitorAndDpiCoordinateMapping(check);
        CheckSensitiveFlagsAndOffStaHandlers(check);
        CheckRemoteAppCliParsingAndPipeRoundTrip(check);
        CheckTier2BRemoteAppUserKeyBoundaryAndDpapiErrors(check);
    }

    private static void CheckSession0AndLockedDesktopFailClosed(Action<bool, string> check)
    {
        // 1. Session 0 Windows Service -> fail closed with WINFORMS_DESKTOP_UNAVAILABLE (zero black frames).
        var s0Probe = new FakeDesktopProbe(new InteractiveDesktopStatus(
            available: false,
            sessionId: 0,
            isSession0: true,
            isLocked: false,
            desktopName: null,
            reason: "Session 0 cannot stream interactive WinForms."));
        RequestException? s0Err = null;
        try { RemoteWinFormsStreamSession.EnsureInteractiveDesktopOrThrow(s0Probe); }
        catch (RequestException ex) { s0Err = ex; }
        check(s0Err is not null && s0Err.Code == "WINFORMS_DESKTOP_UNAVAILABLE", "Session 0 fails closed with WINFORMS_DESKTOP_UNAVAILABLE");

        // 2. Locked interactive desktop (Winlogon) -> fail closed with WINFORMS_DESKTOP_UNAVAILABLE.
        var lockedProbe = new FakeDesktopProbe(new InteractiveDesktopStatus(
            available: false,
            sessionId: 2,
            isSession0: false,
            isLocked: true,
            desktopName: "Winlogon",
            reason: "Host desktop is locked."));
        RequestException? lockedErr = null;
        try { RemoteWinFormsStreamSession.EnsureInteractiveDesktopOrThrow(lockedProbe); }
        catch (RequestException ex) { lockedErr = ex; }
        check(lockedErr is not null && lockedErr.Code == "WINFORMS_DESKTOP_UNAVAILABLE", "Locked desktop fails closed with WINFORMS_DESKTOP_UNAVAILABLE");

        // 3. WinFormsOpenHandler with stream=true refuses Session 0 BEFORE touching ManagedDTS or opening WinForms!
        using var stageStore = new StageStore();
        using var sta = new StaDispatcher();
        var loader = new RuntimeAssemblyLoader(new EmptyDtsLocator());
        var emitter = new DynamicAdapterEmitter();
        var tracker = new WinFormsModalTracker();
        var focus = new FakeFocus();
        var registry = new RemoteWinFormsSessionRegistry();
        var handler = new WinFormsOpenHandler(stageStore, loader, emitter, () => sta, tracker, focus, registry, s0Probe);

        var emittedEvents = new List<object>();
        using var ctx = new RequestContext(10, WinFormsOpenHandler.MethodName, 5000, null, (_, val, _, _) => emittedEvents.Add(val));
        RequestException? openErr = null;
        try
        {
            handler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["sessionId"] = "sess-s0",
                ["targetKind"] = "task",
                ["targetBand"] = "16.0",
                ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes("<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" />")),
                ["taskName"] = "CustomTask",
                ["stream"] = true
            }, ctx).GetAwaiter().GetResult();
        }
        catch (RequestException ex) { openErr = ex; }
        check(openErr is not null && openErr.Code == "WINFORMS_DESKTOP_UNAVAILABLE", "WinFormsOpenHandler(stream:true) rejects Session 0 fail-closed");
        check(emittedEvents.Count == 0, "Session 0 refusal emits ZERO frames (zero black frames)");

        // H1: WinFormsOpenHandler with stream=false MUST ALSO refuse Session 0 unconditionally!
        RequestException? s0NonStreamErr = null;
        try
        {
            handler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["sessionId"] = "sess-s0-nostream",
                ["targetKind"] = "task",
                ["targetBand"] = "16.0",
                ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes("<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" />")),
                ["taskName"] = "CustomTask",
                ["stream"] = false
            }, ctx).GetAwaiter().GetResult();
        }
        catch (RequestException ex) { s0NonStreamErr = ex; }
        check(s0NonStreamErr is not null && s0NonStreamErr.Code == "WINFORMS_DESKTOP_UNAVAILABLE", "H1: WinFormsOpenHandler(stream:false) rejects Session 0 unconditionally");

        // L1: Mid-session desktop lock stops capture loop within <= 2 ticks and emits winforms.desktopLocked!
        var probeCalls = 0;
        var togglingProbe = new FuncDesktopProbe(() =>
        {
            probeCalls++;
            return probeCalls <= 1
                ? new InteractiveDesktopStatus(true, 2, false, false, "Default", null)
                : new InteractiveDesktopStatus(false, 2, false, true, "Winlogon", "Workstation locked mid-session.");
        });
        var lockTracker = new WinFormsModalTracker();
        lockTracker.TryBeginSession("sess-lock-mid");
        lockTracker.UpdateHandle("sess-lock-mid", new IntPtr(0x5678));
        var lockEvents = new System.Collections.Concurrent.ConcurrentQueue<Dictionary<string, object?>>();
        using var lockCtx = new RequestContext(11, WinFormsOpenHandler.MethodName, 0, null, (_, val, _, _) =>
        {
            if (val is Dictionary<string, object?> d) lockEvents.Enqueue(d);
        });
        using (var lockSession = new RemoteWinFormsStreamSession(
            "sess-lock-mid",
            lockTracker,
            lockCtx,
            clientDpiScale: 1.0,
            desktopProbe: togglingProbe,
            windowCapture: new FakeWindowCapture(),
            inputInjector: new FakeInputInjector(),
            captureIntervalMs: 10))
        {
            lockSession.Start();
            var deadline = DateTime.UtcNow.AddSeconds(2);
            while (!lockEvents.Any(e => (string?)e["type"] == "winforms.desktopLocked") && DateTime.UtcNow < deadline)
                Thread.Sleep(10);
        }
        lockTracker.EndSession("sess-lock-mid");
        var framesBeforeLock = lockEvents.Count(e => (string?)e["type"] == "winforms.frame");
        check(lockEvents.Any(e => (string?)e["type"] == "winforms.desktopLocked"), "L1: Mid-session lock emits winforms.desktopLocked");
        check(framesBeforeLock <= 2, $"L1: Mid-session lock terminates within <= 2 ticks (framesBeforeLock={framesBeforeLock})");
    }

    private static void CheckTileEncoderBudgetAndJpegFallback(Action<bool, string> check)
    {
        var encoder = new RemoteWinFormsTileEncoder();
        long seq = 0;

        // 1. Clean UI bitmap (800x600 solid + crisp controls) -> encodes as PNG tiles strictly <= 192 KiB.
        using (var uiBmp = new Bitmap(800, 600, PixelFormat.Format32bppArgb))
        {
            using (var g = Graphics.FromImage(uiBmp))
            {
                g.Clear(Color.FromArgb(255, 32, 34, 38));
                using var panelBrush = new SolidBrush(Color.FromArgb(255, 48, 52, 60));
                g.FillRectangle(panelBrush, 20, 20, 760, 560);
                using var accentPen = new Pen(Color.FromArgb(255, 110, 128, 245), 2f);
                g.DrawRectangle(accentPen, 40, 40, 240, 32);
            }

            var fullEvents = encoder.EncodeFrameEvents(uiBmp, "sess-1", ref seq, dpi: 144, virtualOriginX: -1920, virtualOriginY: -120);
            check(fullEvents.Count >= 1, $"Clean UI bitmap emitted {fullEvents.Count} frame event(s)");
            foreach (var ev in fullEvents)
            {
                var wireSize = RemoteWinFormsTileEncoder.MeasureMsgPackSize(ev);
                check(wireSize <= RemoteWinFormsTileEncoder.MaxEventBodyBytes, $"Frame EventBody {wireSize} <= 192 KiB");
                var tiles = (List<object?>)ev["tiles"]!;
                check(tiles.Count > 0, "Frame event carries tiles");
                foreach (var tileObj in tiles)
                {
                    var tile = (Dictionary<string, object?>)tileObj!;
                    check((string?)tile["format"] == "png", "Crisp UI tile encoded as PNG");
                }
            }

            // 2. Identical second frame -> ZERO dirty tiles!
            var noChange = encoder.EncodeFrameEvents(uiBmp, "sess-1", ref seq, dpi: 144, virtualOriginX: -1920, virtualOriginY: -120);
            check(noChange.Count == 0, "Identical second frame emits zero dirty tiles");

            // 3. Mutate one small region -> only dirty tile(s) emitted!
            using (var g = Graphics.FromImage(uiBmp))
            using (var dotBrush = new SolidBrush(Color.OrangeRed))
                g.FillRectangle(dotBrush, 10, 10, 24, 24);
            var dirtyEvents = encoder.EncodeFrameEvents(uiBmp, "sess-1", ref seq, dpi: 144, virtualOriginX: -1920, virtualOriginY: -120);
            check(dirtyEvents.Count == 1, "Single small dirty region emits 1 frame event");
            var dirtyTiles = (List<object?>)dirtyEvents[0]["tiles"]!;
            check(dirtyTiles.Count == 1 && (bool?)dirtyEvents[0]["fullFrame"] == false, "Only the single modified tile was encoded as incremental update");
        }

        // 4. Dense high-entropy photographic noise bitmap -> triggers JPEG fallback / subdivision and STILL obeys <= 192 KiB!
        encoder.Reset();
        using (var noisy = new Bitmap(640, 480, PixelFormat.Format32bppArgb))
        {
            var rng = new Random(1337);
            var pixels = new byte[640 * 480 * 4];
            rng.NextBytes(pixels);
            for (var i = 3; i < pixels.Length; i += 4) pixels[i] = 255;
            var data = noisy.LockBits(new Rectangle(0, 0, 640, 480), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
            try { System.Runtime.InteropServices.Marshal.Copy(pixels, 0, data.Scan0, pixels.Length); }
            finally { noisy.UnlockBits(data); }

            // Tight cap (48 KiB) forces JPEG fallback and/or quadrant subdivision deterministically.
            var denseEvents = encoder.EncodeFrameEvents(noisy, "sess-dense", ref seq, dpi: 96, virtualOriginX: 0, virtualOriginY: 0, forceFullFrame: true, tileSize: 256, maxEventBytes: 48 * 1024);
            check(denseEvents.Count >= 2, $"Dense noise frame split cleanly into {denseEvents.Count} bounded events");
            var sawJpeg = false;
            foreach (var ev in denseEvents)
            {
                var wireSize = RemoteWinFormsTileEncoder.MeasureMsgPackSize(ev);
                check(wireSize <= 48 * 1024 && wireSize <= RemoteWinFormsTileEncoder.MaxEventBodyBytes, $"Dense noise EventBody {wireSize} strictly within budget");
                foreach (var tileObj in (List<object?>)ev["tiles"]!)
                {
                    var tile = (Dictionary<string, object?>)tileObj!;
                    if ((string?)tile["format"] == "jpeg") sawJpeg = true;
                }
            }
            check(sawJpeg, "Dense noise sub-region fell back to GDI+ JPEG to stay within frame budget");
        }
    }

    private static void CheckNegativeMultiMonitorAndDpiCoordinateMapping(Action<bool, string> check)
    {
        // H2: Captured frames are in host physical pixels and RemoteWinFormsModal maps pointer clicks directly
        // into [0..session.width, 0..session.height]; MapToWindow MUST NOT double-scale by hostScale / clientDpiScale!
        var mapped = RemoteWinFormsCoordinateMapper.MapToWindow(
            canvasX: 150.0,
            canvasY: 75.0,
            windowOriginX: -1920,
            windowOriginY: -120,
            windowWidth: 900,
            windowHeight: 600,
            hostDpi: 144,
            clientDpiScale: 1.0);

        check(mapped.ClientX == 150 && mapped.ClientY == 75, $"H2: 150% DPI host + 1.0x Linux client maps 1:1 without overshoot ({mapped.ClientX},{mapped.ClientY})");
        check(mapped.ScreenX == -1770 && mapped.ScreenY == -45, $"Negative multi-monitor coords preserved ({mapped.ScreenX},{mapped.ScreenY})");
        check(Math.Abs(mapped.EffectiveScale - 1.5) < 0.001, $"Host DPI scale metadata reported accurately ({mapped.EffectiveScale})");

        // Retina 2.0x macOS client talking to 96 DPI (1.0x) Windows host MUST still hit exact (200,100) without halving!
        var retina = RemoteWinFormsCoordinateMapper.MapToWindow(
            canvasX: 200.0,
            canvasY: 100.0,
            windowOriginX: -1000,
            windowOriginY: -200,
            windowWidth: 800,
            windowHeight: 600,
            hostDpi: 96,
            clientDpiScale: 2.0);
        check(retina.ClientX == 200 && retina.ClientY == 100, $"H2: Retina 2.0x client -> 96 DPI host maps exact 1:1 ({retina.ClientX},{retina.ClientY})");
        check(retina.ScreenX == -800 && retina.ScreenY == -100, $"Retina negative virtual origin maps to ({retina.ScreenX},{retina.ScreenY})");

        // Win32 MAKELPARAM preserves signed 16-bit negative screen coordinates.
        var packed = RemoteWinFormsCoordinateMapper.PackLParam(-1770, -45).ToInt64();
        var unpackedX = (short)(packed & 0xFFFF);
        var unpackedY = (short)((packed >> 16) & 0xFFFF);
        check(unpackedX == -1770 && unpackedY == -45, $"PackLParam preserves signed negative coords ({unpackedX},{unpackedY})");

        // M3: Ctrl+V/C/X/A translate to Win32 edit messages; same-thread owned popups accepted by IsChildOrSameThreadPopup.
        var paste = Win32RemoteWinFormsInputInjector.TryResolveCtrlEditShortcut(0x56);
        var copy = Win32RemoteWinFormsInputInjector.TryResolveCtrlEditShortcut(0x43);
        var cut = Win32RemoteWinFormsInputInjector.TryResolveCtrlEditShortcut(0x58);
        var selectAll = Win32RemoteWinFormsInputInjector.TryResolveCtrlEditShortcut(0x41);
        check(paste.HasValue && paste.Value.Message == 0x0302, "M3: Ctrl+V maps to WM_PASTE");
        check(copy.HasValue && copy.Value.Message == 0x0301, "M3: Ctrl+C maps to WM_COPY");
        check(cut.HasValue && cut.Value.Message == 0x0300, "M3: Ctrl+X maps to WM_CUT");
        check(selectAll.HasValue && selectAll.Value.Message == 0x00B1 && selectAll.Value.LParam == new IntPtr(-1), "M3: Ctrl+A maps to EM_SETSEL(0,-1)");

        var root = new IntPtr(0x1000);
        var popup = new IntPtr(0x2000);
        var otherThread = new IntPtr(0x3000);
        check(Win32RemoteWinFormsInputInjector.IsChildOrSameThreadPopup(root, popup, _ => IntPtr.Zero, _ => (42u, 900u)), "M3: Same-thread owned popup accepted");
        check(!Win32RemoteWinFormsInputInjector.IsChildOrSameThreadPopup(root, otherThread, _ => IntPtr.Zero, h => h == root ? (42u, 900u) : (99u, 900u)), "M3: Foreign-thread window rejected");
    }

    private static void CheckSensitiveFlagsAndOffStaHandlers(Action<bool, string> check)
    {
        using var sta = new StaDispatcher();
        using var dispatcher = new SsisHostDispatcher(new EmptyDtsLocator(), sta, new FakeFocus());

        check(SsisHostDispatcher.SensitiveMethods.Contains("ssisHost.winforms.open"), "SensitiveMethods contains winforms.open");
        check(SsisHostDispatcher.SensitiveMethods.Contains("ssisHost.winforms.input"), "SensitiveMethods contains winforms.input");
        check(SsisHostDispatcher.SensitiveMethods.Contains("ssisHost.winforms.clipboard"), "SensitiveMethods contains winforms.clipboard");
        check(!SsisHostDispatcher.SensitiveMethods.Contains("ssisHost.winforms.resize"), "SensitiveMethods does NOT mark winforms.resize sensitive");

        check(dispatcher.IsSensitiveRequest("ssisHost.winforms.input") && !dispatcher.IsSensitiveResponse("ssisHost.winforms.input"), "winforms.input: sensitive req, non-sensitive resp");
        check(dispatcher.IsSensitiveRequest("ssisHost.winforms.clipboard") && dispatcher.IsSensitiveResponse("ssisHost.winforms.clipboard"), "winforms.clipboard: sensitive req AND resp");
        check(!dispatcher.IsSensitiveRequest("ssisHost.winforms.resize") && !dispatcher.IsSensitiveResponse("ssisHost.winforms.resize"), "winforms.resize: non-sensitive req & resp");

        // Register an active RemoteWinFormsStreamSession with fake injector and exercise off-STA handlers!
        var tracker = dispatcher.ModalTracker;
        check(tracker.TryBeginSession("sess-live"), "Began modal tracker session");
        tracker.UpdateHandle("sess-live", new IntPtr(0x1234));

        var fakeInjector = new FakeInputInjector();
        var events = new System.Collections.Concurrent.ConcurrentQueue<(object Value, bool Sensitive)>();
        using var openCtx = new RequestContext(1, "ssisHost.winforms.open", 0, null, (_, val, _, sens) => events.Enqueue((val, sens)));
        using var session = new RemoteWinFormsStreamSession(
            "sess-live",
            tracker,
            openCtx,
            clientDpiScale: 1.0,
            desktopProbe: new FakeDesktopProbe(new InteractiveDesktopStatus(true, 2, false, false, "Default", null)),
            windowCapture: new FakeWindowCapture(),
            inputInjector: fakeInjector,
            captureIntervalMs: 20);
        check(dispatcher.StreamSessions.TryRegister(session), "H4: First stream session claims registry atomically");
        using var competingSession = new RemoteWinFormsStreamSession(
            "sess-competing",
            tracker,
            openCtx,
            clientDpiScale: 1.0,
            desktopProbe: new FakeDesktopProbe(new InteractiveDesktopStatus(true, 2, false, false, "Default", null)),
            windowCapture: new FakeWindowCapture(),
            inputInjector: fakeInjector,
            captureIntervalMs: 20);
        check(!dispatcher.StreamSessions.TryRegister(competingSession), "H4: Concurrent TryRegister fails closed without overwriting active session");
        check(ReferenceEquals(dispatcher.StreamSessions.TryGet("sess-live"), session), "H4: Active Session A remains intact after concurrent BUSY attempt");
        check(tracker.GetHandleForSession("sess-competing") == IntPtr.Zero, "H4: Foreign session cannot read Session A HWND");
        session.Start();

        // Wait briefly for at least sessionReady + 1 frame event (both MUST be marked sensitive: true!).
        var deadline = DateTime.UtcNow.AddSeconds(3);
        while (events.Count < 2 && DateTime.UtcNow < deadline) Thread.Sleep(15);
        check(events.Count >= 2, $"Stream session emitted sessionReady + frame events (count={events.Count})");
        check(events.All(e => e.Sensitive), "Every emitted Tier 2A stream event carries sensitive=true");

        using var reqCtx = new RequestContext(2, "ssisHost.winforms.input", 5000);
        var inputRes = (Dictionary<string, object?>)dispatcher.DispatchAsync("ssisHost.winforms.input", new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["sessionId"] = "sess-live",
            ["kind"] = "mouseDown",
            ["x"] = 40.0,
            ["y"] = 20.0,
            ["button"] = "left"
        }, reqCtx).GetAwaiter().GetResult();
        check((bool?)inputRes["accepted"] == true && (bool?)inputRes["active"] == true, "Off-STA winforms.input accepted");
        check(fakeInjector.InputCount == 1 && fakeInjector.LastPoint.ScreenX < 0, $"Input injector received negative multi-monitor screenX ({fakeInjector.LastPoint.ScreenX})");

        var clipSet = (Dictionary<string, object?>)dispatcher.DispatchAsync("ssisHost.winforms.clipboard", new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["sessionId"] = "sess-live",
            ["action"] = "set",
            ["text"] = "SELECT TOP 10 * FROM dbo.Orders"
        }, reqCtx).GetAwaiter().GetResult();
        check((bool?)clipSet["ok"] == true, "Off-STA winforms.clipboard set succeeded");

        var clipGet = (Dictionary<string, object?>)dispatcher.DispatchAsync("ssisHost.winforms.clipboard", new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["sessionId"] = "sess-live",
            ["action"] = "get"
        }, reqCtx).GetAwaiter().GetResult();
        check((bool?)clipGet["ok"] == true && (string?)clipGet["text"] == "SELECT TOP 10 * FROM dbo.Orders", "Off-STA winforms.clipboard get round-tripped text");

        var resizeRes = (Dictionary<string, object?>)dispatcher.DispatchAsync("ssisHost.winforms.resize", new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["sessionId"] = "sess-live",
            ["width"] = 1024L,
            ["height"] = 768L
        }, reqCtx).GetAwaiter().GetResult();
        check((bool?)resizeRes["resized"] == true && (long?)resizeRes["width"] == 1024L && (long?)resizeRes["height"] == 768L, "Off-STA winforms.resize succeeded");
        check(fakeInjector.LastResizeW == 1024 && fakeInjector.LastResizeH == 768, "Injector applied resize dimensions");

        dispatcher.StreamSessions.Unregister("sess-live");
        tracker.EndSession("sess-live");
    }

    private static void CheckRemoteAppCliParsingAndPipeRoundTrip(Action<bool, string> check)
    {
        // CLI arg parsing: valid opaque token vs invalid injection/short tokens & H5 --pipe production guard.
        check(!HostProgram.TryParseRemoteWinFormsArgs(Array.Empty<string>(), out _, out _, out _), "No args runs normal stdio ProtocolHost");
        check(HostProgram.TryParseRemoteWinFormsArgs(new[] { "--remote-winforms-session", "abcdefghijklmnop123456" }, out var sid, out _, out var err) && err is null && sid == "abcdefghijklmnop123456", "Valid opaque sessionId parsed");
        check(HostProgram.TryParseRemoteWinFormsArgs(new[] { "--remote-winforms-session", "bad;token\r\n" }, out _, out _, out var badErr) && badErr is not null, "Malformed sessionId rejected");
        check(HostProgram.TryParseRemoteWinFormsArgs(new[] { "--remote-winforms-session", "abcdefghijklmnop123456", "--pipe", "../bad" }, out _, out _, out var badPipeErr, allowCustomPipeOverride: true) && badPipeErr is not null, "Traversal pipe name rejected");
        check(HostProgram.TryParseRemoteWinFormsArgs(new[] { "--remote-winforms-session", "abcdefghijklmnop123456", "--pipe", "custom-evil-pipe" }, out _, out _, out var prodPipeErr, allowCustomPipeOverride: false) && prodPipeErr is not null, "H5: Arbitrary --pipe override rejected when test opt-in is disabled");
        check(HostProgram.MaxPipePayloadBytes == 16 * 1024 * 1024 + 256 * 1024, "M6: Named Pipe payload cap matches 16 MiB XML + 256 KiB MsgPack headroom");
        check(!HostProgram.IsTrustedPipeServerSid("S-1-5-19", "S-1-5-21-1-2-3-1001", null), "H5: Unpinned LocalService pipe server SID rejected");
        check(HostProgram.IsTrustedPipeServerSid("S-1-5-19", "S-1-5-21-1-2-3-1001", null, installedServiceAccountSid: "S-1-5-19"), "H5: Explicitly installed LocalService pipe server SID trusted");
        check(!HostProgram.IsTrustedPipeServerSid("S-1-5-80-12345", "S-1-5-21-1-2-3-1001", null), "H5: Wildcard NT SERVICE virtual SID rejected");
        check(HostProgram.IsTrustedPipeServerSid("S-1-5-80-12345", "S-1-5-21-1-2-3-1001", null, expectedVirtualServiceSid: "S-1-5-80-12345"), "H5: Exact pinned NT SERVICE virtual SID trusted");
        check(!HostProgram.IsTrustedPipeServerSid("S-1-5-21-1-2-3-9999", "S-1-5-21-1-2-3-1001", null), "H5: Arbitrary other RDS user pipe server SID rejected");

        // End-to-end duplex pipe handoff (OK round-trip with mutated XML + Cancel round-trip).
        var okPipeName = "varia-test-rwf-ok-" + Guid.NewGuid().ToString("N");
        var okOutcome = RunMockPipeServerAndClient(okPipeName, "session_valid_token_0001", accept: true);
        check(okOutcome.ExitCode == 0 && okOutcome.Changed && !okOutcome.Cancelled && okOutcome.UpdatedXml == "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"0\"><!-- edited-remoteapp --></DTS:Executable>", "Tier 2B Named Pipe OK round-trip returned mutated XML");

        var cancelPipeName = "varia-test-rwf-cancel-" + Guid.NewGuid().ToString("N");
        var cancelOutcome = RunMockPipeServerAndClient(cancelPipeName, "session_valid_token_0002", accept: false);
        check(cancelOutcome.ExitCode == 0 && !cancelOutcome.Changed && cancelOutcome.Cancelled && cancelOutcome.UpdatedXml is null, "Tier 2B Named Pipe Cancel round-trip returned cancelled=true");
    }

    private static void CheckTier2BRemoteAppUserKeyBoundaryAndDpapiErrors(Action<bool, string> check)
    {
        // 1. Helper gating invariants: ResolveAllowLocalUserKey stays strictly fail-closed under RemoteHostPolicyActive,
        //    while ResolveAllowRemoteAppUserKey grants ONLY when both isRemoteAppPipeSession AND requestedAllowUserKey are true!
        var remotePolicy = new RemoteHostPolicyOptions(
            remoteHostPolicyActive: true,
            allowedRoots: Array.Empty<string>(),
            allowExecuteProcess: false);
        check(!MetadataRefreshHandler.ResolveAllowLocalUserKey(true, remotePolicy),
            "ResolveAllowLocalUserKey remains fail-closed under RemoteHostPolicyActive");
        check(!MetadataRefreshHandler.ResolveAllowRemoteAppUserKey(isRemoteAppPipeSession: false, requestedAllowUserKey: true),
            "ResolveAllowRemoteAppUserKey refuses non-RemoteApp callers");
        check(!MetadataRefreshHandler.ResolveAllowRemoteAppUserKey(isRemoteAppPipeSession: true, requestedAllowUserKey: false),
            "ResolveAllowRemoteAppUserKey refuses omitted/false allowUserKey");
        check(MetadataRefreshHandler.ResolveAllowRemoteAppUserKey(isRemoteAppPipeSession: true, requestedAllowUserKey: true),
            "ResolveAllowRemoteAppUserKey grants explicit Tier 2B RemoteApp UserKey opt-in");

        // 2. WinFormsOpenHandler MUST STILL reject UserKey under Tier 2A (stream:true) AND under RemoteHostPolicyActive
        //    even when allowUserKey=true is supplied!
        const string userKeyProt1Xml = "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"1\" DTS:ObjectName=\"UkRemoteTest\"></DTS:Executable>";
        const string userKeyProt4Xml = "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"4\" DTS:ObjectName=\"UkAllRemoteTest\"></DTS:Executable>";
        var interactiveProbe = new FakeDesktopProbe(new InteractiveDesktopStatus(true, 2, false, false, "Default", null));
        using (var stageStore = new StageStore())
        using (var sta = new StaDispatcher())
        {
            var loader = new RuntimeAssemblyLoader(new EmptyDtsLocator());
            var emitter = new DynamicAdapterEmitter();
            var tracker = new WinFormsModalTracker();
            var focus = new FakeFocus();
            var registry = new RemoteWinFormsSessionRegistry();

            // Tier 2A (stream:true) on non-remote local host still refuses UserKey!
            var tier2AHandler = new WinFormsOpenHandler(stageStore, loader, emitter, () => sta, tracker, focus, registry, interactiveProbe);
            using var ctx2A = new RequestContext(71, WinFormsOpenHandler.MethodName, 5000);
            string? tier2AErr = null;
            try
            {
                tier2AHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["sessionId"] = "sess-2a-uk",
                    ["targetKind"] = "task",
                    ["targetBand"] = "16.0",
                    ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(userKeyProt1Xml)),
                    ["taskName"] = "CustomTask",
                    ["stream"] = true,
                    ["allowUserKey"] = true
                }, ctx2A).GetAwaiter().GetResult();
            }
            catch (RequestException ex) { tier2AErr = ex.Code; }
            check(tier2AErr == "SSIS_UNSUPPORTED_PROTECTION_LEVEL",
                $"WinFormsOpenHandler Tier 2A (stream:true) rejects UserKey even with allowUserKey=true (got '{tier2AErr}')");

            // Generic RemoteHostPolicyActive (stream:false) ALSO refuses UserKey!
            var remoteWinFormsHandler = new WinFormsOpenHandler(stageStore, loader, emitter, () => sta, tracker, focus, registry, interactiveProbe, remotePolicy: remotePolicy);
            using var ctxRemote = new RequestContext(72, WinFormsOpenHandler.MethodName, 5000);
            string? remoteErr = null;
            try
            {
                remoteWinFormsHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["sessionId"] = "sess-remote-uk",
                    ["targetKind"] = "task",
                    ["targetBand"] = "16.0",
                    ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(userKeyProt1Xml)),
                    ["taskName"] = "CustomTask",
                    ["stream"] = false,
                    ["allowUserKey"] = true
                }, ctxRemote).GetAwaiter().GetResult();
            }
            catch (RequestException ex) { remoteErr = ex.Code; }
            check(remoteErr == "SSIS_UNSUPPORTED_PROTECTION_LEVEL",
                $"WinFormsOpenHandler under RemoteHostPolicyActive rejects UserKey even with allowUserKey=true (got '{remoteErr}')");
        }

        // 3. Tier 2B --remote-winforms-session Named Pipe handoff:
        //    a) Refuses UserKey when allowUserKey is false/omitted!
        var deniedReply = RunMockPipeWithJob(
            "varia-test-rwf-uk-deny-" + Guid.NewGuid().ToString("N"),
            "session_uk_deny_000001",
            userKeyProt1Xml,
            allowUserKey: false,
            packagePassword: null,
            (req, _) => Task.FromResult(new WinFormsOpenOutcome(true, false, "OK", req.PackageXml, Array.Empty<string>(), Array.Empty<string>())));
        check(deniedReply.ExitCode == 1
            && deniedReply.Reply.TryGetValue("ok", out var dOk) && dOk is false
            && deniedReply.Reply.TryGetValue("code", out var dCode) && (string?)dCode == "SSIS_UNSUPPORTED_PROTECTION_LEVEL",
            $"Tier 2B pipe handoff rejects UserKey when allowUserKey=false (exit={deniedReply.ExitCode}, code={ReadMapValue(deniedReply.Reply, "code")})");

        //    b) Allows ProtectionLevel=1 AND ProtectionLevel=4 when allowUserKey=true!
        var allow1Reply = RunMockPipeWithJob(
            "varia-test-rwf-uk-ok1-" + Guid.NewGuid().ToString("N"),
            "session_uk_allow1_0001",
            userKeyProt1Xml,
            allowUserKey: true,
            packagePassword: null,
            (req, _) => Task.FromResult(new WinFormsOpenOutcome(
                changed: true,
                cancelled: false,
                dialogResult: "OK",
                updatedXml: req.PackageXml.Replace("</DTS:Executable>", "<!-- uk1-rds-ok --></DTS:Executable>"),
                warnings: Array.Empty<string>(),
                errors: Array.Empty<string>())));
        check(allow1Reply.ExitCode == 0
            && allow1Reply.Reply.TryGetValue("changed", out var a1Ch) && a1Ch is true
            && ((string?)ReadMapValue(allow1Reply.Reply, "updatedXml"))?.Contains("uk1-rds-ok") == true,
            "Tier 2B pipe handoff allows ProtectionLevel=1 UserKey when allowUserKey=true");

        var allow4Reply = RunMockPipeWithJob(
            "varia-test-rwf-uk-ok4-" + Guid.NewGuid().ToString("N"),
            "session_uk_allow4_0001",
            userKeyProt4Xml,
            allowUserKey: true,
            packagePassword: null,
            (req, _) => Task.FromResult(new WinFormsOpenOutcome(
                changed: true,
                cancelled: false,
                dialogResult: "OK",
                updatedXml: req.PackageXml.Replace("</DTS:Executable>", "<!-- uk4-rds-ok --></DTS:Executable>"),
                warnings: Array.Empty<string>(),
                errors: Array.Empty<string>())));
        check(allow4Reply.ExitCode == 0
            && allow4Reply.Reply.TryGetValue("changed", out var a4Ch) && a4Ch is true
            && ((string?)ReadMapValue(allow4Reply.Reply, "updatedXml"))?.Contains("uk4-rds-ok") == true,
            "Tier 2B pipe handoff allows ProtectionLevel=4 UserKey when allowUserKey=true");

        //    c) DPAPI decryption mismatch (0x8009000B) inside RDS session returns SSIS_UNSUPPORTED_PROTECTION_LEVEL
        //       with a clear, secret-scrubbed message back over the Named Pipe!
        const string secretPwd = "RdsPipeSecret!987";
        var dpapiFailReply = RunMockPipeWithJob(
            "varia-test-rwf-uk-dpapi-" + Guid.NewGuid().ToString("N"),
            "session_uk_dpapi_00001",
            userKeyProt1Xml,
            allowUserKey: true,
            packagePassword: secretPwd,
            (_, _) => throw new InvalidOperationException($"Failed to decrypt protected XML node with 0x8009000B Key not valid for use in specified state. Pwd={secretPwd}"));
        var dpapiMsg = ReadMapValue(dpapiFailReply.Reply, "message") as string ?? string.Empty;
        check(dpapiFailReply.ExitCode == 1
            && (string?)ReadMapValue(dpapiFailReply.Reply, "code") == "SSIS_UNSUPPORTED_PROTECTION_LEVEL"
            && dpapiMsg.Contains("UserKey (DPAPI)")
            && dpapiMsg.Contains("0x8009000B")
            && !dpapiMsg.Contains(secretPwd),
            $"Tier 2B pipe handoff formats DPAPI 0x8009000B mismatch clearly and scrubs secrets (code={ReadMapValue(dpapiFailReply.Reply, "code")}, msg='{dpapiMsg}')");

        // 4. Round 2 adversarial regressions:
        //    a) Compact Format 2/6 <DTS:Property DTS:Name="ProtectionLevel">0</DTS:Property><EncryptedData> without whitespace
        //    b) Crafted ProtectionLevel="2" + saltless DPAPI <EncryptedData>
        //    c) Omitted default ProtectionLevel on <DTS:Executable> (Tier 2B allowUserKey=false vs true, Tier 2A, MetadataRefresh, Validate)
        //    d) VARIA_SSIS_REMOTE_HOST_POLICY="true" fail-closed parity with RemoteHostPolicyOptions.FromEnvironment()
        //    e) DtsLoadErrorFormatter prioritizes message HRESULT (0x8009000B) over wrapper exception ErrorCode/HResult (0xC0016016)
        const string compactFormat2DpapiXml = "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Property DTS:Name=\"ProtectionLevel\">0</DTS:Property><EncryptedData xmlns=\"http://www.w3.org/2001/04/xmlenc#\"><CipherData><CipherValue>DPAPI_COMPACT</CipherValue></CipherData></EncryptedData></DTS:Executable>";
        const string craftedProt2SaltlessXml = "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"2\"><EncryptedData xmlns=\"http://www.w3.org/2001/04/xmlenc#\"><CipherData><CipherValue>DPAPI_CRAFTED</CipherValue></CipherData></EncryptedData></DTS:Executable>";
        const string omittedProtDefaultXml = "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ObjectName=\"OmittedDefaultPkg\"></DTS:Executable>";
        const string dupPropUserKeyXml = "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Property DTS:Name=\"ProtectionLevel\">0</DTS:Property><DTS:Property DTS:Name=\"ProtectionLevel\">1</DTS:Property></DTS:Executable>";
        const string mixedAttrPropUserKeyXml = "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"0\"><DTS:Property DTS:Name=\"ProtectionLevel\">1</DTS:Property></DTS:Executable>";

        foreach (var (label, xml) in new[]
        {
            ("compact Format 2/6 DPAPI", compactFormat2DpapiXml),
            ("crafted ProtectionLevel=2 + saltless DPAPI", craftedProt2SaltlessXml),
            ("omitted-default ProtectionLevel", omittedProtDefaultXml),
            ("duplicate Format 2/6 ProtectionLevel (0 then 1)", dupPropUserKeyXml),
            ("mixed root ProtectionLevel=0 + child Property 1", mixedAttrPropUserKeyXml)
        })
        {
            string? metaErr = null;
            try
            {
                MetadataRefreshHandler.ValidatePackageEncryptionFailClosed(xml, packagePassword: "pwd", allowLocalUserKey: false, operationLabel: "test");
            }
            catch (RequestException ex) { metaErr = ex.Code; }
            check(metaErr == "SSIS_UNSUPPORTED_PROTECTION_LEVEL",
                $"MetadataRefreshHandler.ValidatePackageEncryptionFailClosed rejects {label} fail-closed (got '{metaErr}')");

            using var valStore = new StageStore();
            var valHandler = new ValidateHandler(valStore, new RuntimeAssemblyLoader(new EmptyDtsLocator()), new DynamicAdapterEmitter());
            using var valCtx = new RequestContext(73, ValidateHandler.MethodName, 5000);
            string? valErr = null;
            try
            {
                valHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["trusted"] = true,
                    ["kind"] = "package",
                    ["targetBand"] = "16.0",
                    ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(xml)),
                    ["packagePassword"] = "pwd"
                }, valCtx).GetAwaiter().GetResult();
            }
            catch (RequestException ex) { valErr = ex.Code; }
            check(valErr == "SSIS_UNSUPPORTED_PROTECTION_LEVEL",
                $"ValidateHandler (package) rejects {label} fail-closed (got '{valErr}')");

            // Also verify ValidateHandler.ValidateXmlEntryNoUserKeyFailClosed on project .ispac entries!
            byte[] ispacBytes;
            using (var ms = new System.IO.MemoryStream())
            {
                using (var zip = new System.IO.Compression.ZipArchive(ms, System.IO.Compression.ZipArchiveMode.Create, leaveOpen: true))
                {
                    var entry = zip.CreateEntry("Package.dtsx");
                    using var es = entry.Open();
                    var bytes = Encoding.UTF8.GetBytes(xml);
                    es.Write(bytes, 0, bytes.Length);
                }
                ispacBytes = ms.ToArray();
            }
            var projStageId = valStore.Begin("project", ispacBytes.Length, 1, "16.0");
            valStore.AddChunk(projStageId, 0, ispacBytes);
            valStore.Commit(projStageId, null);
            using var valProjCtx = new RequestContext(74, ValidateHandler.MethodName, 5000);
            string? valProjErr = null;
            try
            {
                valHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["trusted"] = true,
                    ["kind"] = "project",
                    ["targetBand"] = "16.0",
                    ["stageId"] = projStageId,
                    ["packageEntryName"] = "Package.dtsx",
                    ["packagePassword"] = "pwd"
                }, valProjCtx).GetAwaiter().GetResult();
            }
            catch (RequestException ex) { valProjErr = ex.Code; }
            check(valProjErr == "SSIS_UNSUPPORTED_PROTECTION_LEVEL",
                $"ValidateHandler (.ispac project) rejects {label} fail-closed (got '{valProjErr}')");
        }

        // Omitted-default ProtectionLevel rejected on Tier 2A (stream:true) AND Tier 2B (allowUserKey:false), allowed on Tier 2B (allowUserKey:true).
        using (var stageStore = new StageStore())
        using (var sta = new StaDispatcher())
        {
            var tier2AHandler = new WinFormsOpenHandler(
                stageStore,
                new RuntimeAssemblyLoader(new EmptyDtsLocator()),
                new DynamicAdapterEmitter(),
                () => sta,
                new WinFormsModalTracker(),
                new FakeFocus(),
                new RemoteWinFormsSessionRegistry(),
                interactiveProbe);
            using var ctx2AOmit = new RequestContext(74, WinFormsOpenHandler.MethodName, 5000);
            string? omit2AErr = null;
            try
            {
                tier2AHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["sessionId"] = "sess-2a-omit",
                    ["targetKind"] = "task",
                    ["targetBand"] = "16.0",
                    ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(omittedProtDefaultXml)),
                    ["taskName"] = "CustomTask",
                    ["stream"] = true,
                    ["allowUserKey"] = true
                }, ctx2AOmit).GetAwaiter().GetResult();
            }
            catch (RequestException ex) { omit2AErr = ex.Code; }
            check(omit2AErr == "SSIS_UNSUPPORTED_PROTECTION_LEVEL",
                $"WinFormsOpenHandler Tier 2A rejects omitted-default ProtectionLevel fail-closed (got '{omit2AErr}')");
        }

        var omitDenyReply = RunMockPipeWithJob(
            "varia-test-rwf-omit-deny-" + Guid.NewGuid().ToString("N"),
            "session_omit_deny_0001",
            omittedProtDefaultXml,
            allowUserKey: false,
            packagePassword: null,
            (req, _) => Task.FromResult(new WinFormsOpenOutcome(true, false, "OK", req.PackageXml, Array.Empty<string>(), Array.Empty<string>())));
        check(omitDenyReply.ExitCode == 1 && (string?)ReadMapValue(omitDenyReply.Reply, "code") == "SSIS_UNSUPPORTED_PROTECTION_LEVEL",
            $"Tier 2B pipe handoff rejects omitted-default ProtectionLevel when allowUserKey=false (code={ReadMapValue(omitDenyReply.Reply, "code")})");

        var omitAllowReply = RunMockPipeWithJob(
            "varia-test-rwf-omit-ok-" + Guid.NewGuid().ToString("N"),
            "session_omit_allow_001",
            omittedProtDefaultXml,
            allowUserKey: true,
            packagePassword: null,
            (req, _) => Task.FromResult(new WinFormsOpenOutcome(
                changed: true,
                cancelled: false,
                dialogResult: "OK",
                updatedXml: req.PackageXml.Replace("</DTS:Executable>", "<!-- omit-rds-ok --></DTS:Executable>"),
                warnings: Array.Empty<string>(),
                errors: Array.Empty<string>())));
        check(omitAllowReply.ExitCode == 0
            && omitAllowReply.Reply.TryGetValue("changed", out var oCh) && oCh is true
            && ((string?)ReadMapValue(omitAllowReply.Reply, "updatedXml"))?.Contains("omit-rds-ok") == true,
            "Tier 2B pipe handoff allows omitted-default ProtectionLevel when allowUserKey=true");

        // VARIA_SSIS_REMOTE_HOST_POLICY="true" fail-closed parity:
        var prevRemoteEnv = Environment.GetEnvironmentVariable("VARIA_SSIS_REMOTE_HOST_POLICY");
        try
        {
            Environment.SetEnvironmentVariable("VARIA_SSIS_REMOTE_HOST_POLICY", "true");
            check(RemoteHostPolicyOptions.IsRemotePolicyEnvActive(), "IsRemotePolicyEnvActive treats 'true' as active");
            check(!MetadataRefreshHandler.ResolveAllowLocalUserKey(true, null),
                "ResolveAllowLocalUserKey fails closed when VARIA_SSIS_REMOTE_HOST_POLICY='true'");
        }
        finally
        {
            Environment.SetEnvironmentVariable("VARIA_SSIS_REMOTE_HOST_POLICY", prevRemoteEnv);
        }

        // Wrapper exception HResult (0xC0016016) must NOT mask 0x8009000B inside message:
        var wrappedDpapiEx = new FakeHResultException(
            "Failed to decrypt protected XML node with error 0x8009000B \"Key not valid for use in specified state.\"",
            unchecked((int)0xC0016016));
        var formattedWrapped = DtsLoadErrorFormatter.TryFormatDpapiFailure(wrappedDpapiEx);
        check(formattedWrapped is not null && formattedWrapped.Contains("0x8009000B") && !formattedWrapped.Contains("0xC0016016"),
            $"DtsLoadErrorFormatter prioritizes message HRESULT 0x8009000B over wrapper exception HResult 0xC0016016 (got '{formattedWrapped}')");
    }

    private sealed class FakeHResultException : Exception
    {
        public FakeHResultException(string message, int hr) : base(message)
        {
            HResult = hr;
        }
    }

    private static object? ReadMapValue(Dictionary<string, object?> map, string key) =>
        map.TryGetValue(key, out var val) ? val : null;

    private static (int ExitCode, Dictionary<string, object?> Reply) RunMockPipeWithJob(
        string pipeName,
        string sessionId,
        string packageXml,
        bool allowUserKey,
        string? packagePassword,
        Func<WinFormsOpenRequest, CancellationToken, Task<WinFormsOpenOutcome>> customRunner)
    {
        using var server = new NamedPipeServerStream(pipeName, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
        var serverTask = Task.Run(async () =>
        {
            await server.WaitForConnectionAsync().ConfigureAwait(false);
            var claim = await HostProgram.ReadLengthPrefixedAsync(server, 64 * 1024, CancellationToken.None).ConfigureAwait(false);
            var claimMap = (Dictionary<string, object?>)MsgPackReader.DecodeControl(claim!)!;
            if ((string?)claimMap["sessionId"] != sessionId)
                throw new InvalidOperationException("Unexpected sessionId on pipe.");

            var payload = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["ok"] = true,
                ["sessionId"] = sessionId,
                ["targetKind"] = "task",
                ["targetBand"] = "16.0",
                ["packageXml"] = packageXml,
                ["taskName"] = "CustomTask",
                ["allowUserKey"] = allowUserKey
            };
            if (!string.IsNullOrEmpty(packagePassword))
                payload["packagePassword"] = packagePassword;

            var job = HostProgram.EncodePipeMap(payload, sensitive: true);
            await HostProgram.WriteLengthPrefixedAsync(server, job, CancellationToken.None).ConfigureAwait(false);

            var replyBytes = await HostProgram.ReadLengthPrefixedAsync(server, 16 * 1024 * 1024, CancellationToken.None).ConfigureAwait(false);
            return (Dictionary<string, object?>)MsgPackReader.DecodeControl(replyBytes!)!;
        });

        var exitCode = HostProgram.RunRemoteWinFormsSession(sessionId, pipeName, customRunner);
        var reply = serverTask.GetAwaiter().GetResult();
        return (exitCode, reply);
    }

    private static (int ExitCode, bool Changed, bool Cancelled, string? UpdatedXml) RunMockPipeServerAndClient(string pipeName, string sessionId, bool accept)
    {
        using var server = new NamedPipeServerStream(pipeName, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
        var serverTask = Task.Run(async () =>
        {
            await server.WaitForConnectionAsync().ConfigureAwait(false);
            var claim = await HostProgram.ReadLengthPrefixedAsync(server, 64 * 1024, CancellationToken.None).ConfigureAwait(false);
            var claimMap = (Dictionary<string, object?>)MsgPackReader.DecodeControl(claim!)!;
            if ((string?)claimMap["sessionId"] != sessionId)
                throw new InvalidOperationException("Unexpected sessionId on pipe.");

            var job = HostProgram.EncodePipeMap(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["ok"] = true,
                ["sessionId"] = sessionId,
                ["targetKind"] = "task",
                ["targetBand"] = "16.0",
                ["packageXml"] = "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"0\"></DTS:Executable>",
                ["taskName"] = "CustomTask"
            }, sensitive: true);
            await HostProgram.WriteLengthPrefixedAsync(server, job, CancellationToken.None).ConfigureAwait(false);

            var replyBytes = await HostProgram.ReadLengthPrefixedAsync(server, 16 * 1024 * 1024, CancellationToken.None).ConfigureAwait(false);
            return (Dictionary<string, object?>)MsgPackReader.DecodeControl(replyBytes!)!;
        });

        var exitCode = HostProgram.RunRemoteWinFormsSession(sessionId, pipeName, (req, _) =>
        {
            if (accept)
            {
                return Task.FromResult(new WinFormsOpenOutcome(
                    changed: true,
                    cancelled: false,
                    dialogResult: "OK",
                    updatedXml: req.PackageXml.Replace("</DTS:Executable>", "<!-- edited-remoteapp --></DTS:Executable>"),
                    warnings: Array.Empty<string>(),
                    errors: Array.Empty<string>()));
            }
            return Task.FromResult(new WinFormsOpenOutcome(
                changed: false,
                cancelled: true,
                dialogResult: "Cancel",
                updatedXml: null,
                warnings: Array.Empty<string>(),
                errors: Array.Empty<string>()));
        });

        var reply = serverTask.GetAwaiter().GetResult();
        return (
            exitCode,
            reply.TryGetValue("changed", out var c) && c is true,
            reply.TryGetValue("cancelled", out var cn) && cn is true,
            reply.TryGetValue("updatedXml", out var ux) ? ux as string : null);
    }

    private sealed class FakeDesktopProbe : IInteractiveDesktopProbe
    {
        private readonly InteractiveDesktopStatus status;
        public FakeDesktopProbe(InteractiveDesktopStatus status) => this.status = status;
        public InteractiveDesktopStatus Probe() => status;
    }

    private sealed class FuncDesktopProbe : IInteractiveDesktopProbe
    {
        private readonly Func<InteractiveDesktopStatus> fn;
        public FuncDesktopProbe(Func<InteractiveDesktopStatus> fn) => this.fn = fn;
        public InteractiveDesktopStatus Probe() => fn();
    }

    private sealed class FakeWindowCapture : IRemoteWinFormsWindowCapture
    {
        public CapturedWindowFrame? CaptureWindowAndPopups(IntPtr mainHwnd)
        {
            var bmp = new Bitmap(320, 240, PixelFormat.Format32bppArgb);
            using var g = Graphics.FromImage(bmp);
            g.Clear(Color.SlateGray);
            return new CapturedWindowFrame(bmp, virtualOriginX: -1920, virtualOriginY: -100, dpi: 144);
        }
    }

    private sealed class FakeInputInjector : IRemoteWinFormsInputInjector
    {
        private string clipboard = string.Empty;
        public int InputCount { get; private set; }
        public MappedWindowPoint LastPoint { get; private set; }
        public int LastResizeW { get; private set; }
        public int LastResizeH { get; private set; }

        public bool InjectInput(IntPtr hwnd, RemoteWinFormsInputCommand command, MappedWindowPoint point)
        {
            InputCount++;
            LastPoint = point;
            return true;
        }

        public bool ResizeWindow(IntPtr hwnd, int width, int height)
        {
            LastResizeW = width;
            LastResizeH = height;
            return true;
        }

        public string? ReadClipboardText(StaDispatcher? sta) => clipboard;

        public bool WriteClipboardText(StaDispatcher? sta, string text)
        {
            clipboard = text;
            return true;
        }
    }

    private sealed class FakeFocus : IWin32WindowFocus
    {
        public bool IsValidWindow(IntPtr hwnd) => hwnd != IntPtr.Zero;
        public bool IsForegroundWindow(IntPtr hwnd) => hwnd != IntPtr.Zero;
        public bool BringToFront(IntPtr hwnd) => hwnd != IntPtr.Zero;
        public void RequestClose(IntPtr hwnd) { }
        public IntPtr FindVisibleThreadWindow(uint nativeThreadId, IntPtr excludeHwnd) => IntPtr.Zero;
        public IntPtr ResolveActivePopup(IntPtr hwnd) => hwnd;
    }

    private sealed class EmptyDtsLocator : IManagedDtsLocator
    {
        public IReadOnlyList<ManagedDtsBandInfo> ProbeBands() => Array.Empty<ManagedDtsBandInfo>();
        public System.Reflection.Assembly LoadBand(string band) => throw new FileNotFoundException($"No ManagedDTS band {band}.");
    }
}
