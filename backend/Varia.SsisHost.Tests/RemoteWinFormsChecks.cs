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
                ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes("<DTS:Executable />")),
                ["taskName"] = "CustomTask",
                ["stream"] = true
            }, ctx).GetAwaiter().GetResult();
        }
        catch (RequestException ex) { openErr = ex; }
        check(openErr is not null && openErr.Code == "WINFORMS_DESKTOP_UNAVAILABLE", "WinFormsOpenHandler(stream:true) rejects Session 0 fail-closed");
        check(emittedEvents.Count == 0, "Session 0 refusal emits ZERO frames (zero black frames)");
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
        // Left monitor at virtual origin (-1920, -120) with 150% DPI (144) and client scale 1.0:
        var mapped = RemoteWinFormsCoordinateMapper.MapToWindow(
            canvasX: 100.0,
            canvasY: 50.0,
            windowOriginX: -1920,
            windowOriginY: -120,
            windowWidth: 900,
            windowHeight: 600,
            hostDpi: 144,
            clientDpiScale: 1.0);

        check(mapped.ClientX == 150 && mapped.ClientY == 75, $"150% DPI scales (100,50) -> ({mapped.ClientX},{mapped.ClientY})");
        check(mapped.ScreenX == -1770 && mapped.ScreenY == -45, $"Negative multi-monitor coords preserved ({mapped.ScreenX},{mapped.ScreenY})");

        // Client Retina 2.0x talking to 96 DPI (1.0x) host -> ratio 0.5:
        var retina = RemoteWinFormsCoordinateMapper.MapToWindow(
            canvasX: 200.0,
            canvasY: 100.0,
            windowOriginX: -1000,
            windowOriginY: -200,
            windowWidth: 800,
            windowHeight: 600,
            hostDpi: 96,
            clientDpiScale: 2.0);
        check(retina.ClientX == 100 && retina.ClientY == 50, $"Retina 2x -> 1x maps (200,100) -> ({retina.ClientX},{retina.ClientY})");
        check(retina.ScreenX == -900 && retina.ScreenY == -150, $"Retina negative virtual origin maps to ({retina.ScreenX},{retina.ScreenY})");

        // Win32 MAKELPARAM preserves signed 16-bit negative screen coordinates.
        var packed = RemoteWinFormsCoordinateMapper.PackLParam(-1770, -45).ToInt64();
        var unpackedX = (short)(packed & 0xFFFF);
        var unpackedY = (short)((packed >> 16) & 0xFFFF);
        check(unpackedX == -1770 && unpackedY == -45, $"PackLParam preserves signed negative coords ({unpackedX},{unpackedY})");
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
        var events = new List<(object Value, bool Sensitive)>();
        using var openCtx = new RequestContext(1, "ssisHost.winforms.open", 0, null, (_, val, _, sens) => events.Add((val, sens)));
        using var session = new RemoteWinFormsStreamSession(
            "sess-live",
            tracker,
            openCtx,
            clientDpiScale: 1.0,
            desktopProbe: new FakeDesktopProbe(new InteractiveDesktopStatus(true, 2, false, false, "Default", null)),
            windowCapture: new FakeWindowCapture(),
            inputInjector: fakeInjector,
            captureIntervalMs: 20);
        dispatcher.StreamSessions.Register(session);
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
        // CLI arg parsing: valid opaque token vs invalid injection/short tokens.
        check(!HostProgram.TryParseRemoteWinFormsArgs(Array.Empty<string>(), out _, out _, out _), "No args runs normal stdio ProtocolHost");
        check(HostProgram.TryParseRemoteWinFormsArgs(new[] { "--remote-winforms-session", "abcdefghijklmnop123456" }, out var sid, out _, out var err) && err is null && sid == "abcdefghijklmnop123456", "Valid opaque sessionId parsed");
        check(HostProgram.TryParseRemoteWinFormsArgs(new[] { "--remote-winforms-session", "bad;token\r\n" }, out _, out _, out var badErr) && badErr is not null, "Malformed sessionId rejected");
        check(HostProgram.TryParseRemoteWinFormsArgs(new[] { "--remote-winforms-session", "abcdefghijklmnop123456", "--pipe", "../bad" }, out _, out _, out var badPipeErr) && badPipeErr is not null, "Traversal pipe name rejected");

        // End-to-end duplex pipe handoff (OK round-trip with mutated XML + Cancel round-trip).
        var okPipeName = "varia-test-rwf-ok-" + Guid.NewGuid().ToString("N");
        var okOutcome = RunMockPipeServerAndClient(okPipeName, "session_valid_token_0001", accept: true);
        check(okOutcome.ExitCode == 0 && okOutcome.Changed && !okOutcome.Cancelled && okOutcome.UpdatedXml == "<DTS:Executable><!-- edited-remoteapp --></DTS:Executable>", "Tier 2B Named Pipe OK round-trip returned mutated XML");

        var cancelPipeName = "varia-test-rwf-cancel-" + Guid.NewGuid().ToString("N");
        var cancelOutcome = RunMockPipeServerAndClient(cancelPipeName, "session_valid_token_0002", accept: false);
        check(cancelOutcome.ExitCode == 0 && !cancelOutcome.Changed && cancelOutcome.Cancelled && cancelOutcome.UpdatedXml is null, "Tier 2B Named Pipe Cancel round-trip returned cancelled=true");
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
                ["packageXml"] = "<DTS:Executable></DTS:Executable>",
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
        public bool BringToFront(IntPtr hwnd) => hwnd != IntPtr.Zero;
        public void RequestClose(IntPtr hwnd) { }
    }

    private sealed class EmptyDtsLocator : IManagedDtsLocator
    {
        public IReadOnlyList<ManagedDtsBandInfo> ProbeBands() => Array.Empty<ManagedDtsBandInfo>();
        public System.Reflection.Assembly LoadBand(string band) => throw new FileNotFoundException($"No ManagedDTS band {band}.");
    }
}
