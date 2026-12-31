using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Reflection;
using System.Reflection.Emit;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Varia.SsisHost;
using Varia.SsisHost.Handlers;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;

namespace Varia.SsisHost.Tests;

public static class Program
{
    private static int passed;
    private static int failed;

    public static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] is "--stdio-probe" or "--stdio-no-error") return StandardHandleChecks.RunProbe(args[0] == "--stdio-no-error");
        if (args.Length == 1 && args[0] == "--stdio-child") return StandardHandleChecks.RunChild();
        if (args.Length == 1 && args[0] == "--stdio-only")
        {
            StandardHandleChecks.Run(Check);
            CheckLiveSidecarProcess();
            return 0;
        }
        RunSuite("Protocol v2 framing & MessagePack", CheckProtocolAndMsgPack);
        RunSuite("Non-STA Protocol I/O isolated from [STAThread] WinForms pump", CheckNonStaIsolationAndHeartbeat);
        RunSuite("Runtime Assembly.Load + Reflection.Emit.TypeBuilder mock ManagedDTS", CheckRuntimeAssemblyAndTypeBuilder);
        RunSuite("ManagedDTS SDK identity & x64 architecture verification", CheckManagedDtsIdentityVerification);
        RunSuite("SsisAssemblyResolver (x64 DTS subfolders, PKT match, x86 rejection, symlink containment, band redirect)", () => SsisAssemblyResolverChecks.Run(Check));
        RunSuite("ProbeHandler band detection", CheckProbeHandler);
        RunSuite("StageStore bounded chunked upload & zeroing", CheckStageStore);
        RunSuite("Windows DPAPI UserKey protect/unprotect", CheckDpapiHandlers);
        RunSuite("ConnectionTestHandler (Flat File, credential scrubbing, sensitivity, validation)", CheckConnectionTestHandler);
        RunSuite("ConnectionTestHandler & ExecutionHandler remote-host policy (TOCTOU-free DNS-SSRF, IPv4-mapped, AllowedRoots & junction escape)", () => ConnectionTestChecks.Run(Check));
        RunSuite("WinFormsHostHandler (IDtsTaskUI/IDtsComponentUI, TypeBuilder IServiceProvider, STA/MTA isolation, bringToFront)", () => WinFormsHostChecks.Run(Check));
        RunSuite("RemoteWinFormsChecks (Tier 2A Session 0/locked refusal, <=192 KiB PNG/JPEG tiles, negative multi-monitor/DPI, sensitive flags, Tier 2B pipe round-trip)", () => RemoteWinFormsChecks.Run(Check));
        RunSuite("MetadataRefreshHandler (in-memory Reflection ReinitializeMetaData, StageStore, Trust & Encryption)", CheckMetadataRefreshHandler);
        RunSuite("ExecutionHandler (in-memory subset disable, single container, Pause-at-Start PIDs, CANCEL, bounded burst queue)", () => ExecutionHandlerChecks.Run(Check, (act, desc) => CheckThrows<Exception>(act, desc)));
        RunSuite("ExecutionPerfSpan (sub-50ms coalesced timestamps, loop aggregation, 2,000-span cap, rowsPerSec, BuildOutcome)", () => ExecutionPerfSpanChecks.Run(Check));
        RunSuite("DataViewerTap (XML/.ispac splice, IsSorted, dynamic PipelineComponent, FindColumnByLineageID, <100ms backpressure, 192 KiB sensitive wire chunks)", () => DataViewerTapChecks.Run(Check, (act, desc) => CheckThrows<Exception>(act, desc)));
        RunSuite("ValidateHandler (package & project OpenProject(Read), UserKey fail-closed, Trust gate, non-droppable collector, cancel)", () => ValidateHandlerChecks.Run(Check));
        RunSuite("ExtensionDiscoveryHandler (TaskInfos, PipelineComponentInfos, ConnectionInfos, filtering, bounds, ManagedDTS Package.LoadFromXML)", () => ExtensionDiscoveryChecks.Run(Check));
        RunSuite("ExtensionInspectHandler (Tier 1 CLR/XML reflection, Ace.CodeEditor Monaco detection, secret redaction, applyAndValidate, UserKey fail-closed)", () => ExtensionInspectChecks.Run(Check));
        RunSuite("ProtocolHost edge cases (uint deadline, HELLO/PING headers, Fatal zeroing)", CheckProtocolHostEdgeCases);
        RunSuite("End-to-end Varia.SsisHost.exe stdio protocol", CheckLiveSidecarProcess);
        RunSuite("Private SSIS host protocol handles", () => StandardHandleChecks.Run(Check));
        RunSuite("Tier B net472 ScriptProxyShim PipeSecurity ACL, Job Object, timeout/exit race & DACL cache", () => SsisScriptProxyWindowsChecks.Run(Check, (act, desc) => CheckThrows<Exception>(act, desc)));
        RunSuite("Cross-project SSIS script reuse matrix host checks (offline contract + opt-in VARIA_TEST_SSIS_MATRIX=1)", () => SsisScriptMatrixHostChecks.Run(Check));
        RunSuite("SSIS Host audit security, lifecycle & perf regression checks (P0-06, P0-07, P1-23, P1-38, P1-55, P2-25)", () => SsisHostAuditSecurityChecks.Run(Check));
        RunSuite("Wave 6 Host audit checks (C-13, C-15, H-45, H-46, H-47, M-12, M-43, M-45)", () => Wave6HostAuditChecks.Run(Check));

        Console.WriteLine($"Varia.SsisHost.Tests: {passed} passed, {failed} failed.");
        return failed == 0 ? 0 : 1;
    }

    private static void RunSuite(string name, Action body)
    {
        var sw = Stopwatch.StartNew();
        try
        {
            body();
            Console.WriteLine($"  PASS {name} ({sw.ElapsedMilliseconds} ms)");
        }
        catch (Exception error)
        {
            failed++;
            Console.Error.WriteLine($"  FAIL {name}: {error}");
        }
    }

    private static void Check(bool condition, string description)
    {
        if (condition) { passed++; return; }
        failed++;
        throw new InvalidOperationException("Check failed: " + description);
    }

    private static void CheckThrows<TException>(Action action, string description) where TException : Exception
    {
        try
        {
            action();
        }
        catch (TException)
        {
            passed++;
            return;
        }
        failed++;
        throw new InvalidOperationException("Expected " + typeof(TException).Name + " for: " + description);
    }

    private static void CheckProtocolAndMsgPack()
    {
        // Canonical MessagePack encoding & round-trip.
        var payload = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["str"] = "hello-varia",
            ["int"] = 42L,
            ["neg"] = -123456L,
            ["flt"] = 3.25,
            ["bool"] = true,
            ["arr"] = new List<object?> { 1L, "two", false, null },
            ["omitted"] = null
        };
        var encoded = MsgPackWriter.EncodeControl(payload);
        var decoded = MsgPackReader.DecodeControl(encoded) as Dictionary<string, object?>;
        Check(decoded is not null, "Decoded map is non-null");
        Check(!decoded!.ContainsKey("omitted"), "Null map members are omitted on encode");
        Check((string?)decoded["str"] == "hello-varia", "String round-trip");
        Check((long?)decoded["int"] == 42L, "Positive integer round-trip");
        Check((long?)decoded["neg"] == -123456L, "Negative integer round-trip");
        Check((double?)decoded["flt"] == 3.25, "Float64 round-trip");
        Check((bool?)decoded["bool"] == true, "Boolean round-trip");

        // Reject forbidden keys (__proto__, constructor, prototype), duplicate keys, binary in control body, invalid UTF-8, and trailing bytes.
        var protoKey = new byte[] { 0x81, 0xa9, (byte)'_', (byte)'_', (byte)'p', (byte)'r', (byte)'o', (byte)'t', (byte)'o', (byte)'_', (byte)'_', 0x01 };
        CheckThrows<ProtocolException>(() => MsgPackReader.DecodeControl(protoKey), "Reject __proto__ key");

        var dupKey = new byte[] { 0x82, 0xa1, (byte)'a', 0x01, 0xa1, (byte)'a', 0x02 };
        CheckThrows<ProtocolException>(() => MsgPackReader.DecodeControl(dupKey), "Reject duplicate key");

        var binVal = new byte[] { 0xc4, 0x01, 0xff };
        CheckThrows<ProtocolException>(() => MsgPackReader.DecodeControl(binVal), "Reject bin in control body");

        var badUtf8 = new byte[] { 0xa2, 0xc3, 0x28 };
        CheckThrows<ProtocolException>(() => MsgPackReader.DecodeControl(badUtf8), "Reject invalid UTF-8");

        var trailing = new byte[] { 0x01, 0x02 };
        CheckThrows<ProtocolException>(() => MsgPackReader.DecodeControl(trailing), "Reject trailing bytes");

        // FrameReader drains oversized request bodies cleanly and keeps stream synchronized.
        using var ms = new MemoryStream();
        var oversizeHeader = new byte[FrameHeader.Size];
        new FrameHeader(FrameKind.Request, 128, 7, 1000).Write(oversizeHeader, 0);
        ms.Write(oversizeHeader, 0, oversizeHeader.Length);
        ms.Write(new byte[128], 0, 128);
        var ping = Frames.Encode(FrameKind.Ping, 0, 99, Array.Empty<byte>());
        ms.Write(ping, 0, ping.Length);
        ms.Position = 0;

        var reader = new FrameReader(ms, FrameDirection.ToHost, maxBody: 64);
        var first = reader.Read();
        Check(first.HasValue && first.Value.Oversize && first.Value.Header.Id == 7, "Oversize frame flagged and drained");
        var second = reader.Read();
        Check(second.HasValue && !second.Value.Oversize && second.Value.Header.Kind == FrameKind.Ping && second.Value.Header.Arg == 99, "Stream stays in sync after oversize drain");
    }

    private static void CheckNonStaIsolationAndHeartbeat()
    {
        using var sta = new StaDispatcher();
        var staApartment = sta.InvokeAsync(() => Thread.CurrentThread.GetApartmentState()).GetAwaiter().GetResult();
        Check(staApartment == ApartmentState.STA, "StaDispatcher executes on STA thread");

        using var toHostServer = new AnonymousPipeServerStream(PipeDirection.Out);
        using var toHostClient = new AnonymousPipeClientStream(PipeDirection.In, toHostServer.ClientSafePipeHandle);
        using var toMainServer = new AnonymousPipeServerStream(PipeDirection.In);
        using var toMainClient = new AnonymousPipeClientStream(PipeDirection.Out, toMainServer.ClientSafePipeHandle);

        var recordedExit = -1;
        var host = new ProtocolHost(
            toHostClient,
            toMainClient,
            () => new SsisHostDispatcher(new MockDtsLocator(), sta),
            new HostOptions { Exit = code => recordedExit = code, Diagnostic = _ => { } });

        var hostTask = Task.Run(() => host.Run());
        var mainReader = new FrameReader(toMainServer, FrameDirection.ToMain, ProtocolLimits.ResponseBody);

        // Send HELLO.
        var helloBody = MsgPackWriter.EncodeControl(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["versions"] = new List<object?> { 2L, 2L },
            ["generation"] = 1L,
            ["maxFrameBytes"] = (long)ProtocolLimits.ResponseBody,
            ["app"] = "test"
        });
        WriteFrame(toHostServer, FrameKind.Hello, 0, 0, helloBody);
        var helloReply = mainReader.Read();
        Check(helloReply.HasValue && helloReply.Value.Header.Kind == FrameKind.Hello, "Received HELLO reply");
        var helloMap = MsgPackReader.DecodeControl(helloReply!.Value.Body) as Dictionary<string, object?>;
        Check(helloMap is not null && (long?)helloMap["version"] == 2L && (string?)helloMap["arch"] == "x64", "HELLO reports v2 and x64");

        // Block the STA thread completely (simulating a modal WinForms IDtsTaskUI dialog) and verify PING/PONG + non-STA RPCs stay responsive!
        using var staEntered = new ManualResetEventSlim(false);
        using var releaseSta = new ManualResetEventSlim(false);
        var blockedStaTask = sta.InvokeAsync(() =>
        {
            staEntered.Set();
            releaseSta.Wait(TimeSpan.FromSeconds(5));
            return 1;
        });
        Check(staEntered.Wait(TimeSpan.FromSeconds(5)), "STA thread entered simulated modal block");

        var sw = Stopwatch.StartNew();
        WriteFrame(toHostServer, FrameKind.Ping, 0, 12345, Array.Empty<byte>());
        var pong = mainReader.Read();
        sw.Stop();
        Check(pong.HasValue && pong.Value.Header.Kind == FrameKind.Pong && pong.Value.Header.Arg == 12345, "PONG answered with matching nonce while STA is blocked");
        Check(sw.ElapsedMilliseconds < 2000, $"PONG stayed fast ({sw.ElapsedMilliseconds} ms) while STA was blocked");

        // Also send a non-STA probe request while STA is blocked.
        var probeReq = MsgPackWriter.EncodeControl(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["method"] = ProbeHandler.MethodName,
            ["params"] = new Dictionary<string, object?>(StringComparer.Ordinal)
        });
        WriteFrame(toHostServer, FrameKind.Request, 1, 5000, probeReq);
        var probeReply = mainReader.Read();
        Check(probeReply.HasValue && probeReply.Value.Header.Kind == FrameKind.Response && probeReply.Value.Header.Id == 1, "ssisHost.probe answered while STA is blocked");

        // Verify a caller cancelled while the STA pump is blocked wakes immediately instead of hanging behind the modal block.
        using (var cts = new CancellationTokenSource())
        {
            var pendingSta = sta.InvokeAsync(() => 99, cts.Token);
            cts.Cancel();
            Check(Task.WhenAny(pendingSta, Task.Delay(2000)).GetAwaiter().GetResult() == pendingSta && pendingSta.IsCanceled, "Cancelled StaDispatcher.InvokeAsync wakes immediately while STA is blocked");
        }

        releaseSta.Set();
        Check(blockedStaTask.GetAwaiter().GetResult() == 1, "STA task unblocked cleanly");

        // Close stdin to trigger graceful exit 0.
        toHostServer.Dispose();
        Check(hostTask.Wait(TimeSpan.FromSeconds(5)), "ProtocolHost exited cleanly on stdin EOF");
        Check(recordedExit == 0, "Exit code 0 on clean EOF");
    }

    private static void CheckRuntimeAssemblyAndTypeBuilder()
    {
        // Build a synthetic mock ManagedDTS assembly in memory with:
        // - interface MockDts.IBaseEvents { bool OnError(string source, int code, string description); }
        // - interface MockDts.IDTSEvents : MockDts.IBaseEvents { void OnInformation(string source, string description, ref bool fireAgain); }
        // - class MockDts.Application { public int ExecuteXml(string xml, MockDts.IDTSEvents events); }
        var mockAssembly = BuildMockManagedDtsAssembly();
        var locator = new MockDtsLocator(mockAssembly);
        var loader = new RuntimeAssemblyLoader(locator);
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.DynamicAdapters");

        var loaded = loader.LoadBand("16.0");
        Check(loaded == mockAssembly, "RuntimeAssemblyLoader loaded mock 16.0 band");
        var eventsInterface = loader.ResolveRequiredType(loaded, "MockDts.IDTSEvents");
        var appType = loader.ResolveRequiredType(loaded, "MockDts.Application");
        var appInstance = loader.CreateInstance(loaded, "MockDts.Application");

        var captured = new List<(string Method, object?[] Args)>();
        var bridge = new DelegateBridge((method, args) =>
        {
            captured.Add((method, (object?[])args.Clone()));
            if (method == "OnInformation" && args.Length == 3)
            {
                // Flip ref bool fireAgain from true -> false to verify ByRef write-back!
                args[2] = false;
                return null;
            }
            if (method == "OnError") return true;
            return null;
        });

        var proxy = emitter.CreateProxy(eventsInterface, bridge);
        Check(eventsInterface.IsInstanceOfType(proxy), "Emitted TypeBuilder proxy implements runtime-loaded IDTSEvents interface");

        var invoker = loader.GetMethodInvoker(appType, "ExecuteXml", typeof(string), eventsInterface);
        var outcome = (int)invoker(appInstance, new object?[] { "<DTS:Executable />", proxy })!;
        Check(outcome == 42, "Mock Application.ExecuteXml saw ref bool fireAgain mutated to false (returned 42)");
        Check(captured.Count == 2, "Proxy captured both OnInformation and inherited OnError");
        Check(captured[0].Method == "OnInformation" && (string?)captured[0].Args[0] == "Task1" && (bool?)captured[0].Args[2] == true, "OnInformation received incoming ref bool=true");
        Check(captured[1].Method == "OnError" && (int?)captured[1].Args[1] == 500, "Inherited IBaseEvents.OnError forwarded properly");
    }

    private static void CheckManagedDtsIdentityVerification()
    {
        var token = new byte[] { 0x89, 0x84, 0x5d, 0xcd, 0x80, 0x80, 0xcc, 0x91 };
        AssemblyName Make(string name, Version version, ProcessorArchitecture arch, byte[]? pkt)
        {
            var an = new AssemblyName(name) { Version = version, ProcessorArchitecture = arch };
            if (pkt is not null) an.SetPublicKeyToken(pkt);
            return an;
        }

        Check(WindowsManagedDtsLocator.IsVerifiedManagedDtsIdentity(Make("Microsoft.SqlServer.ManagedDTS", new Version(16, 0, 0, 0), ProcessorArchitecture.MSIL, token), 16), "Accepts matching MSIL ManagedDTS 16.0");
        Check(WindowsManagedDtsLocator.IsVerifiedManagedDtsIdentity(Make("Microsoft.SqlServer.ManagedDTS", new Version(17, 0, 1, 0), ProcessorArchitecture.Amd64, token), 17), "Accepts matching Amd64 ManagedDTS 17.0");
        Check(!WindowsManagedDtsLocator.IsVerifiedManagedDtsIdentity(Make("Microsoft.SqlServer.ManagedDTS", new Version(16, 0, 0, 0), ProcessorArchitecture.X86, token), 16), "Rejects X86 assembly in x64 host");
        Check(!WindowsManagedDtsLocator.IsVerifiedManagedDtsIdentity(Make("Microsoft.SqlServer.ManagedDTS", new Version(15, 0, 0, 0), ProcessorArchitecture.MSIL, token), 16), "Rejects wrong major version");
        Check(!WindowsManagedDtsLocator.IsVerifiedManagedDtsIdentity(Make("Fake.ManagedDTS", new Version(16, 0, 0, 0), ProcessorArchitecture.MSIL, token), 16), "Rejects wrong assembly simple name");
        Check(!WindowsManagedDtsLocator.IsVerifiedManagedDtsIdentity(Make("Microsoft.SqlServer.ManagedDTS", new Version(16, 0, 0, 0), ProcessorArchitecture.MSIL, new byte[] { 1, 2, 3, 4, 5, 6, 7, 8 }), 16), "Rejects wrong PublicKeyToken");
        Check(!WindowsManagedDtsLocator.IsVerifiedManagedDtsIdentity(Make("Microsoft.SqlServer.ManagedDTS", new Version(16, 0, 0, 0), ProcessorArchitecture.MSIL, null), 16), "Rejects unsigned assembly");

        // ProbeBands must ignore unverified SDK files, and LoadBand must throw BadImageFormatException instead of loading them.
        var badLocator = new WindowsManagedDtsLocator(
            tryLoadByFullName: _ => null,
            findSdkFile: folder => folder == "160" ? @"C:\fake\160\Microsoft.SqlServer.ManagedDTS.dll" : null,
            readAssemblyName: _ => Make("Microsoft.SqlServer.ManagedDTS", new Version(16, 0, 0, 0), ProcessorArchitecture.X86, token));
        var probed = badLocator.ProbeBands();
        Check(probed.All(b => !b.Installed), "ProbeBands refuses unverified X86 SDK file");
        CheckThrows<BadImageFormatException>(() => badLocator.LoadBand("16.0"), "LoadBand throws BadImageFormatException on unverified X86 SDK file");
    }

    private static void CheckProtocolHostEdgeCases()
    {
        // High #3: uint deadlineMs > int.MaxValue must not throw ArgumentOutOfRangeException or overflow uint.
        using (var largeCtx = new RequestContext(1, ProbeHandler.MethodName, uint.MaxValue))
        {
            Check(largeCtx.DeadlineMs == uint.MaxValue, "RequestContext accepts uint.MaxValue deadline without crashing");
        }

        // Low #9: oversized totalBytes & base64 report TOO_LARGE, empty/whitespace base64 reports INVALID_PARAMS.
        using (var store = new StageStore())
        {
            var begin = new StageBeginHandler(store);
            var chunk = new StageChunkHandler(store);
            var dpapiProtect = new DpapiProtectHandler();
            var dpapiUnprotect = new DpapiUnprotectHandler();
            using var ctx = new RequestContext(1, StageBeginHandler.MethodName, 5000);

            try { begin.HandleAsync(new Dictionary<string, object?> { ["kind"] = "package", ["totalBytes"] = StageStore.MaxTotalBytes + 1, ["expectedChunks"] = 1L }, ctx).GetAwaiter().GetResult(); Check(false, "Expected TOO_LARGE for totalBytes > 256 MiB"); }
            catch (RequestException ex) { Check(ex.Code == "TOO_LARGE", $"Oversized totalBytes returned {ex.Code} (expected TOO_LARGE)"); }

            var stageId = store.Begin("package", 16, 1, null);
            try { chunk.HandleAsync(new Dictionary<string, object?> { ["stageId"] = stageId, ["index"] = 0L, ["dataBase64"] = "   " }, ctx).GetAwaiter().GetResult(); Check(false, "Expected INVALID_PARAMS for whitespace chunk base64"); }
            catch (RequestException ex) { Check(ex.Code == "INVALID_PARAMS", $"Whitespace stage chunk returned {ex.Code} (expected INVALID_PARAMS)"); }

            try { chunk.HandleAsync(new Dictionary<string, object?> { ["stageId"] = stageId, ["index"] = 0L, ["dataBase64"] = new string('A', ((StageStore.MaxChunkBytes + 2) / 3) * 4 + 16) }, ctx).GetAwaiter().GetResult(); Check(false, "Expected TOO_LARGE for oversized chunk base64"); }
            catch (RequestException ex) { Check(ex.Code == "TOO_LARGE", $"Oversized stage chunk base64 returned {ex.Code} (expected TOO_LARGE)"); }

            try { dpapiProtect.HandleAsync(new Dictionary<string, object?> { ["dataBase64"] = "   " }, ctx).GetAwaiter().GetResult(); Check(false, "Expected INVALID_PARAMS for whitespace DPAPI protect"); }
            catch (RequestException ex) { Check(ex.Code == "INVALID_PARAMS", $"Whitespace DPAPI protect returned {ex.Code} (expected INVALID_PARAMS)"); }

            try { dpapiProtect.HandleAsync(new Dictionary<string, object?> { ["dataBase64"] = new string('A', ((DpapiProtectHandler.MaxPlaintextBytes + 2) / 3) * 4 + 16) }, ctx).GetAwaiter().GetResult(); Check(false, "Expected TOO_LARGE for oversized DPAPI protect"); }
            catch (RequestException ex) { Check(ex.Code == "TOO_LARGE", $"Oversized DPAPI protect returned {ex.Code} (expected TOO_LARGE)"); }

            try { dpapiUnprotect.HandleAsync(new Dictionary<string, object?> { ["protectedBase64"] = "   " }, ctx).GetAwaiter().GetResult(); Check(false, "Expected INVALID_PARAMS for whitespace DPAPI unprotect"); }
            catch (RequestException ex) { Check(ex.Code == "INVALID_PARAMS", $"Whitespace DPAPI unprotect returned {ex.Code} (expected INVALID_PARAMS)"); }
        }

        // Low #9: HELLO with non-zero id/arg fails with GOAWAY PROTOCOL_ERROR.
        {
            using var toHostS = new AnonymousPipeServerStream(PipeDirection.Out);
            using var toHostC = new AnonymousPipeClientStream(PipeDirection.In, toHostS.ClientSafePipeHandle);
            using var toMainS = new AnonymousPipeServerStream(PipeDirection.In);
            using var toMainC = new AnonymousPipeClientStream(PipeDirection.Out, toMainS.ClientSafePipeHandle);
            var exit = -1;
            var host = new ProtocolHost(toHostC, toMainC, () => new SsisHostDispatcher(new MockDtsLocator()), new HostOptions { Exit = code => exit = code, Diagnostic = _ => { } });
            var runTask = Task.Run(() => host.Run());
            WriteFrame(toHostS, FrameKind.Hello, 1, 0, MsgPackWriter.EncodeControl(new Dictionary<string, object?> { ["versions"] = new List<object?> { 2L, 2L }, ["generation"] = 1L }));
            var frame = new FrameReader(toMainS, FrameDirection.ToMain, ProtocolLimits.ResponseBody).Read();
            Check(frame.HasValue && frame.Value.Header.Kind == FrameKind.GoAway, "Non-zero HELLO id triggers GOAWAY");
            Check(runTask.Wait(TimeSpan.FromSeconds(5)) && exit == ProtocolHost.ExitProtocolError, "Non-zero HELLO id exits 64");
        }

        // High #3 + Medium #7 + Low #9: uint.MaxValue deadline succeeds, and Fatal (PING with id != 0) disposes StageStore and zeroes buffers.
        {
            using var toHostS = new AnonymousPipeServerStream(PipeDirection.Out);
            using var toHostC = new AnonymousPipeClientStream(PipeDirection.In, toHostS.ClientSafePipeHandle);
            using var toMainS = new AnonymousPipeServerStream(PipeDirection.In);
            using var toMainC = new AnonymousPipeClientStream(PipeDirection.Out, toMainS.ClientSafePipeHandle);
            SsisHostDispatcher? createdDispatcher = null;
            var exit = -1;
            var host = new ProtocolHost(toHostC, toMainC, () => createdDispatcher = new SsisHostDispatcher(new MockDtsLocator()), new HostOptions { Exit = code => exit = code, Diagnostic = _ => { } });
            var runTask = Task.Run(() => host.Run());
            var reader = new FrameReader(toMainS, FrameDirection.ToMain, ProtocolLimits.ResponseBody);

            WriteFrame(toHostS, FrameKind.Hello, 0, 0, MsgPackWriter.EncodeControl(new Dictionary<string, object?> { ["versions"] = new List<object?> { 2L, 2L }, ["generation"] = 1L }));
            Check(reader.Read()?.Header.Kind == FrameKind.Hello, "HELLO succeeded for edge-case host");

            // Send REQUEST with uint.MaxValue deadline.
            WriteFrame(toHostS, FrameKind.Request, 1, uint.MaxValue, MsgPackWriter.EncodeControl(new Dictionary<string, object?> { ["method"] = ProbeHandler.MethodName, ["params"] = new Dictionary<string, object?>() }));
            var probeResp = reader.Read();
            Check(probeResp.HasValue && probeResp.Value.Header.Kind == FrameKind.Response && probeResp.Value.Header.Id == 1, "REQUEST with uint.MaxValue deadline succeeded without crashing reader thread");

            // Stage sensitive bytes, then trigger Fatal via PING with non-zero id and assert StageStore buffer is zeroed!
            var stageId = createdDispatcher!.StageStore.Begin("package", 8, 1, null);
            createdDispatcher.StageStore.AddChunk(stageId, 0, new byte[] { 11, 22, 33, 44, 55, 66, 77, 88 });
            createdDispatcher.StageStore.Commit(stageId, null);
            var assembled = createdDispatcher.StageStore.PeekAssembledForTest(stageId)!;
            Check(assembled.Any(b => b != 0), "Staged buffer is non-zero before Fatal");

            WriteFrame(toHostS, FrameKind.Ping, 99, 0, Array.Empty<byte>());
            var goAway = reader.Read();
            Check(goAway.HasValue && goAway.Value.Header.Kind == FrameKind.GoAway, "PING with non-zero id triggers GOAWAY");
            Check(runTask.Wait(TimeSpan.FromSeconds(5)) && exit == ProtocolHost.ExitProtocolError, "PING with non-zero id exits 64");
            Check(assembled.All(b => b == 0), "Fatal protocol error disposed StageStore and zeroed sensitive buffers");
        }
    }

    private static void CheckProbeHandler()
    {
        var handler = new ProbeHandler(new MockDtsLocator(BuildMockManagedDtsAssembly()), staReady: () => true, probeDpapi: () => true);
        using var ctx = new RequestContext(1, ProbeHandler.MethodName, 5000);
        var result = handler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal), ctx).GetAwaiter().GetResult() as Dictionary<string, object?>;
        Check(result is not null, "Probe returned dictionary");
        Check((bool?)result!["supported"] == true, "Probe supported=true");
        Check((string?)result["arch"] == "x64", "Probe arch=x64");
        Check((bool?)result["dpapiAvailable"] == true, "Probe dpapiAvailable=true");
        Check((bool?)result["staReady"] == true, "Probe staReady=true");
        var bands = result["bands"] as List<object?>;
        Check(bands is not null && bands.Count == 3, "Probe returned all 3 SQL Server bands (15.0/16.0/17.0)");
        var band16 = bands![1] as Dictionary<string, object?>;
        Check((string?)band16!["band"] == "16.0" && (bool?)band16["installed"] == true, "Mock 16.0 band detected as installed");

        // Unknown parameter must be rejected.
        CheckThrows<RequestException>(
            () => handler.HandleAsync(new Dictionary<string, object?> { ["unexpected"] = 1 }, ctx).GetAwaiter().GetResult(),
            "Probe rejects unknown parameter");
    }

    private static void CheckStageStore()
    {
        Check(StageStore.MaxChunkBytes == 2 * 1024 * 1024, "StageStore chunk limit is 2 MiB");
        Check(StageStore.MaxTotalBytes == 256L * 1024 * 1024, "StageStore total cap is 256 MiB");

        // Multi-chunk upload, SHA-256 verification, and zeroing on Dispose.
        var part0 = Encoding.UTF8.GetBytes("<DTS:Executable>");
        var part1 = Encoding.UTF8.GetBytes("<Secret>SuperSecretPassword!</Secret></DTS:Executable>");
        var full = part0.Concat(part1).ToArray();
        string expectedHash;
        using (var sha = SHA256.Create())
            expectedHash = BitConverter.ToString(sha.ComputeHash(full)).Replace("-", string.Empty).ToLowerInvariant();

        byte[]? leakedRef;
        using (var store = new StageStore(maxTotalBytes: 1024))
        {
            var stageId = store.Begin("package", full.Length, 2, "16.0");
            store.AddChunk(stageId, 0, (byte[])part0.Clone());
            store.AddChunk(stageId, 1, (byte[])part1.Clone());
            var (bytes, actualHash) = store.Commit(stageId, expectedHash);
            Check(bytes == full.Length && actualHash == expectedHash, "Stage commit verified byte length and SHA-256");

            using (var stream = store.OpenCommittedReadOnly(stageId))
            {
                var readBack = new byte[full.Length];
                var read = stream.Read(readBack, 0, readBack.Length);
                Check(read == full.Length && readBack.SequenceEqual(full), "Committed MemoryStream matches uploaded chunks");
            }

            // Enforce total cap across concurrent stages.
            CheckThrows<RequestException>(() => store.Begin("project", 1024, 1, null), "Global total cap rejects overflow across concurrent stages");

            leakedRef = store.PeekAssembledForTest(stageId);
            Check(leakedRef is not null && leakedRef.Any(b => b != 0), "Assembled buffer contains non-zero data before dispose");
        }
        Check(leakedRef!.All(b => b == 0), "Assembled buffer is completely zeroed on StageStore.Dispose()");

        // SHA-256 mismatch rejects and frees budget.
        using (var store = new StageStore(maxTotalBytes: 1024))
        {
            var stageId = store.Begin("package", 4, 1, null);
            store.AddChunk(stageId, 0, new byte[] { 1, 2, 3, 4 });
            CheckThrows<RequestException>(() => store.Commit(stageId, new string('0', 64)), "SHA-256 mismatch rejected");
            Check(store.ReservedBytes == 0 && store.Count == 0, "Failed commit releases budget and removes stage");
        }

        // Abort zeroes and frees budget.
        using (var store = new StageStore(maxTotalBytes: 1024))
        {
            var stageId = store.Begin("package", 4, 1, null);
            var chunk = new byte[] { 9, 8, 7, 6 };
            store.AddChunk(stageId, 0, chunk);
            Check(store.Abort(stageId), "Abort returns true for active stage");
            Check(chunk.All(b => b == 0), "Abort zeroes uploaded chunk buffer");
            Check(store.ReservedBytes == 0, "Abort releases reserved bytes");
        }

        // Oversized chunk rejected (> 2 MiB).
        using (var store = new StageStore())
        {
            var stageId = store.Begin("package", StageStore.MaxChunkBytes + 1, 2, null);
            var tooBig = new byte[StageStore.MaxChunkBytes + 1];
            CheckThrows<RequestException>(() => store.AddChunk(stageId, 0, tooBig), "Chunk > 2 MiB rejected");
        }
    }

    private static void CheckDpapiHandlers()
    {
        var protect = new DpapiProtectHandler();
        var unprotect = new DpapiUnprotectHandler();
        Check(protect.IsSensitiveRequest && unprotect.IsSensitiveRequest && unprotect.IsSensitiveResponse, "DPAPI handlers are marked sensitive");
        Check(SsisHostDispatcher.SensitiveMethods.Contains(DpapiProtectHandler.MethodName), "SensitiveMethods includes ssisHost.dpapi.protect");
        Check(SsisHostDispatcher.SensitiveMethods.Contains(DpapiUnprotectHandler.MethodName), "SensitiveMethods includes ssisHost.dpapi.unprotect");
        Check(SsisHostDispatcher.SensitiveMethods.Contains(StageChunkHandler.MethodName), "SensitiveMethods includes ssisHost.stage.chunk");

        var secretText = "Varia-SSIS-UserKey-Secret-2026!";
        var secretB64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(secretText));
        var entropyB64 = Convert.ToBase64String(Encoding.UTF8.GetBytes("varia-entropy"));

        using var ctx = new RequestContext(1, DpapiProtectHandler.MethodName, 5000);
        var protectedMap = protect.HandleAsync(new Dictionary<string, object?>
        {
            ["dataBase64"] = secretB64,
            ["entropyBase64"] = entropyB64
        }, ctx).GetAwaiter().GetResult() as Dictionary<string, object?>;
        var cipherB64 = (string?)protectedMap!["protectedBase64"];
        Check(!string.IsNullOrEmpty(cipherB64) && cipherB64 != secretB64, "DPAPI protected ciphertext differs from plaintext");

        var unprotectedMap = unprotect.HandleAsync(new Dictionary<string, object?>
        {
            ["protectedBase64"] = cipherB64,
            ["entropyBase64"] = entropyB64
        }, ctx).GetAwaiter().GetResult() as Dictionary<string, object?>;
        var roundTripB64 = (string?)unprotectedMap!["dataBase64"];
        Check(roundTripB64 == secretB64, "DPAPI round-trip matches original secret");

        // Wrong entropy fails with DPAPI_ERROR.
        CheckThrows<RequestException>(() => unprotect.HandleAsync(new Dictionary<string, object?>
        {
            ["protectedBase64"] = cipherB64,
            ["entropyBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes("wrong-entropy"))
        }, ctx).GetAwaiter().GetResult(), "Wrong entropy fails with DPAPI_ERROR");

        // Corrupted ciphertext fails with DPAPI_ERROR.
        CheckThrows<RequestException>(() => unprotect.HandleAsync(new Dictionary<string, object?>
        {
            ["protectedBase64"] = Convert.ToBase64String(new byte[] { 1, 2, 3, 4, 5 })
        }, ctx).GetAwaiter().GetResult(), "Corrupt ciphertext fails with DPAPI_ERROR");
    }

    private static void CheckLiveSidecarProcess()
    {
        var exe = Path.Combine(AppContext.BaseDirectory, "Varia.SsisHost.exe");
        Check(File.Exists(exe), $"Varia.SsisHost.exe exists beside test runner ({exe})");

        using var proc = new Process
        {
            StartInfo = new ProcessStartInfo
            {
                FileName = exe,
                UseShellExecute = false,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true
            }
        };
        var priorEncoding = Console.InputEncoding;
        try
        {
            // .NET Framework 4.8 Process.StandardInput uses Console.InputEncoding and emits a UTF-8 BOM if enabled.
            Console.InputEncoding = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);
            Check(proc.Start(), "Started Varia.SsisHost.exe");
        }
        finally
        {
            Console.InputEncoding = priorEncoding;
        }
        var stdin = proc.StandardInput.BaseStream;
        var stdout = proc.StandardOutput.BaseStream;
        var reader = new FrameReader(stdout, FrameDirection.ToMain, ProtocolLimits.ResponseBody);

        // HELLO
        WriteFrame(stdin, FrameKind.Hello, 0, 0, MsgPackWriter.EncodeControl(new Dictionary<string, object?>
        {
            ["versions"] = new List<object?> { 2L, 2L },
            ["generation"] = 1L,
            ["maxFrameBytes"] = (long)ProtocolLimits.ResponseBody,
            ["app"] = "live-test"
        }));
        var hello = reader.Read();
        Check(hello.HasValue && hello.Value.Header.Kind == FrameKind.Hello, "Live Varia.SsisHost.exe answered HELLO");

        // PING -> PONG
        WriteFrame(stdin, FrameKind.Ping, 0, 777, Array.Empty<byte>());
        var pong = reader.Read();
        Check(pong.HasValue && pong.Value.Header.Kind == FrameKind.Pong && pong.Value.Header.Arg == 777, "Live Varia.SsisHost.exe answered PONG");

        // ssisHost.probe
        WriteFrame(stdin, FrameKind.Request, 1, 10000, MsgPackWriter.EncodeControl(new Dictionary<string, object?>
        {
            ["method"] = "ssisHost.probe",
            ["params"] = new Dictionary<string, object?>()
        }));
        var probeFrame = reader.Read();
        Check(probeFrame.HasValue && probeFrame.Value.Header.Kind == FrameKind.Response && probeFrame.Value.Header.Id == 1, "Live Varia.SsisHost.exe answered ssisHost.probe");
        var probeResp = MsgPackReader.DecodeControl(probeFrame!.Value.Body) as Dictionary<string, object?>;
        var probeResult = probeResp?["result"] as Dictionary<string, object?>;
        Check((bool?)probeResult?["supported"] == true && (bool?)probeResult?["staReady"] == true && (string?)probeResult?["arch"] == "x64", "Live probe returned supported/staReady/x64");

        // ssisHost.dpapi.protect + unprotect over stdio
        var secretB64 = Convert.ToBase64String(Encoding.UTF8.GetBytes("live-dpapi-secret"));
        WriteFrame(stdin, FrameKind.Request, 2, 10000, MsgPackWriter.EncodeControl(new Dictionary<string, object?>
        {
            ["method"] = "ssisHost.dpapi.protect",
            ["params"] = new Dictionary<string, object?> { ["dataBase64"] = secretB64 }
        }));
        var protectFrame = reader.Read();
        Check(protectFrame.HasValue && protectFrame.Value.Header.Kind == FrameKind.Response && protectFrame.Value.Header.Id == 2, "Live ssisHost.dpapi.protect responded");
        var protectedB64 = (string?)((MsgPackReader.DecodeControl(protectFrame!.Value.Body) as Dictionary<string, object?>)?["result"] as Dictionary<string, object?>)?["protectedBase64"];
        Check(!string.IsNullOrEmpty(protectedB64), "Live ssisHost.dpapi.protect returned ciphertext");

        WriteFrame(stdin, FrameKind.Request, 3, 10000, MsgPackWriter.EncodeControl(new Dictionary<string, object?>
        {
            ["method"] = "ssisHost.dpapi.unprotect",
            ["params"] = new Dictionary<string, object?> { ["protectedBase64"] = protectedB64 }
        }));
        var unprotectFrame = reader.Read();
        Check(unprotectFrame.HasValue && unprotectFrame.Value.Header.Kind == FrameKind.Response && unprotectFrame.Value.Header.Id == 3, "Live ssisHost.dpapi.unprotect responded");
        var plainB64 = (string?)((MsgPackReader.DecodeControl(unprotectFrame!.Value.Body) as Dictionary<string, object?>)?["result"] as Dictionary<string, object?>)?["dataBase64"];
        Check(plainB64 == secretB64, "Live DPAPI round-trip matched original secret");

        // Clean shutdown on stdin EOF.
        stdin.Close();
        Check(proc.WaitForExit(5000), "Live Varia.SsisHost.exe exited within 5 s of stdin EOF");
        Check(proc.ExitCode == 0, $"Live Varia.SsisHost.exe exit code was 0 (got {proc.ExitCode})");
    }

    private static void CheckConnectionTestHandler()
    {
        using var dispatcher = new SsisHostDispatcher(new MockDtsLocator());
        Check(dispatcher.Methods.Contains("ssisHost.connection.test"), "SsisHostDispatcher registers ssisHost.connection.test");
        Check(dispatcher.IsSensitiveRequest("ssisHost.connection.test"), "ssisHost.connection.test is SensitiveRequest");
        Check(!dispatcher.IsSensitiveResponse("ssisHost.connection.test"), "ssisHost.connection.test is not SensitiveResponse");

        // 1. Real Flat File connection test (existing file vs missing file vs NT device path refusal).
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssishost-conn-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            var csvPath = Path.Combine(tempDir, "orders.csv");
            File.WriteAllText(csvPath, "Id,Amount\n1,42.50\n");

            using var ctx1 = new RequestContext(1, "ssisHost.connection.test", 5000);
            var okResult = (Dictionary<string, object?>)dispatcher.DispatchAsync(
                "ssisHost.connection.test",
                new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["creationName"] = "FLATFILE",
                    ["connectionString"] = csvPath,
                    ["timeoutSeconds"] = 5L,
                    ["workspaceRoot"] = tempDir
                },
                ctx1).GetAwaiter().GetResult();
            Check(okResult["ok"] is true, "Existing flat file connection succeeds");
            Check((string?)okResult["status"] == "succeeded", "Existing flat file status is succeeded");

            using var ctx2 = new RequestContext(2, "ssisHost.connection.test", 5000);
            var missingResult = (Dictionary<string, object?>)dispatcher.DispatchAsync(
                "ssisHost.connection.test",
                new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["creationName"] = "FLATFILE",
                    ["connectionString"] = Path.Combine(tempDir, "does-not-exist.csv")
                },
                ctx2).GetAwaiter().GetResult();
            Check(missingResult["ok"] is false, "Missing flat file fails");
            Check((string?)missingResult["code"] == "FILE_NOT_FOUND", "Missing flat file returns FILE_NOT_FOUND");

            using var ctx3 = new RequestContext(3, "ssisHost.connection.test", 5000);
            var deviceResult = (Dictionary<string, object?>)dispatcher.DispatchAsync(
                "ssisHost.connection.test",
                new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["creationName"] = "FILE",
                    ["connectionString"] = @"\\.\PhysicalDrive0"
                },
                ctx3).GetAwaiter().GetResult();
            Check(deviceResult["ok"] is false, "NT device path refused");
            Check((string?)deviceResult["code"] == "PATH_VIOLATION", "NT device path returns PATH_VIOLATION");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }

        // 2. Credential scrubbing from error messages and details.
        var leakyHandler = new ConnectionTestHandler(
            executor: (req, _) => Task.FromResult(new HostConnectionTestOutcome(
                Ok: false,
                Status: "failed",
                ElapsedMs: 12,
                Message: $"Login failed for Provider=OraOLEDB;Password=TopSecret99!;Pwd=AlsoHidden123; raw=TopSecret99!",
                Details: "Failed with Access Token=BearerTok_XYZ99 and ClientSecret=\"QuotedSec!\" and AlsoHidden123",
                Code: "CONNECTION_FAILED")));
        using var ctx4 = new RequestContext(4, "ssisHost.connection.test", 5000);
        var scrubbed = (Dictionary<string, object?>)leakyHandler.HandleAsync(
            new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["creationName"] = "OLEDB",
                ["connectionString"] = "Provider=OraOLEDB.Oracle;Data Source=ORCL;User ID=etl;Password=TopSecret99!;Pwd=AlsoHidden123;ClientSecret=\"QuotedSec!\""
            },
            ctx4).GetAwaiter().GetResult();
        var msg = (string?)scrubbed["message"] ?? string.Empty;
        var details = (string?)scrubbed["details"] ?? string.Empty;
        Check(!msg.Contains("TopSecret99!") && !msg.Contains("AlsoHidden123"), "Message scrubs passwords");
        Check(!details.Contains("BearerTok_XYZ99") && !details.Contains("QuotedSec!") && !details.Contains("AlsoHidden123"), "Details scrubs tokens and secrets");
        Check(msg.Contains("[REDACTED]") && details.Contains("[REDACTED]"), "Redacted marker present");

        // 3. Strict parameter validation (unknown keys, invalid targetBand, out-of-range timeout).
        using var ctx5 = new RequestContext(5, "ssisHost.connection.test", 5000);
        CheckThrows<RequestException>(() =>
            dispatcher.DispatchAsync(
                "ssisHost.connection.test",
                new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["creationName"] = "FLATFILE",
                    ["connectionString"] = "a.csv",
                    ["extra"] = "nope"
                },
                ctx5).GetAwaiter().GetResult(),
            "Reject unknown key");
        using var ctx6 = new RequestContext(6, "ssisHost.connection.test", 5000);
        CheckThrows<RequestException>(() =>
            dispatcher.DispatchAsync(
                "ssisHost.connection.test",
                new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["creationName"] = "FLATFILE",
                    ["connectionString"] = "a.csv",
                    ["timeoutSeconds"] = 999L
                },
                ctx6).GetAwaiter().GetResult(),
            "Reject timeout > 60");

        // 4. NT device path variants (\??\, /??/, \/, /\) refused.
        foreach (var badDevice in new[] { @"\??\C:\Windows\win.ini", "/??/C:/Windows/win.ini", @"\/server\share", @"/\server/share" })
        {
            using var devCtx = new RequestContext(7, "ssisHost.connection.test", 5000);
            var devRes = (Dictionary<string, object?>)dispatcher.DispatchAsync(
                "ssisHost.connection.test",
                new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["creationName"] = "FILE",
                    ["connectionString"] = badDevice
                },
                devCtx).GetAwaiter().GetResult();
            Check(devRes["ok"] is false && (string?)devRes["code"] == "PATH_VIOLATION", $"NT device prefix rejected: {badDevice}");
        }

        // 5. IPv6 SMTP literal parsing ([::1]:587, [::1], ::1, smtp.local:2525).
        var p1 = ConnectionTestHandler.ParseSmtpHostPort("[::1]:587", 25);
        Check(p1.Host == "::1" && p1.Port == 587, "ParseSmtpHostPort parses [::1]:587");
        var p2 = ConnectionTestHandler.ParseSmtpHostPort("[::1]", 587);
        Check(p2.Host == "::1" && p2.Port == 587, "ParseSmtpHostPort parses [::1]");
        var p3 = ConnectionTestHandler.ParseSmtpHostPort("::1", 25);
        Check(p3.Host == "::1" && p3.Port == 25, "ParseSmtpHostPort parses bare IPv6 ::1");
        var p4 = ConnectionTestHandler.ParseSmtpHostPort("smtp.contoso.local:2525", 25);
        Check(p4.Host == "smtp.contoso.local" && p4.Port == 2525, "ParseSmtpHostPort parses host:port");

        // 6. TargetInvocationException unwrapping and bounded timeout cancellation for sync COM/ManagedDTS providers.
        var tieOutcome = ConnectionTestHandler.RunBoundedSyncProviderTestAsync(
            () => throw new System.Reflection.TargetInvocationException(new InvalidOperationException("Real provider auth failure")),
            Stopwatch.StartNew(),
            CancellationToken.None,
            "CUSTOM_DTS").GetAwaiter().GetResult();
        Check(!tieOutcome.Ok && (tieOutcome.Details ?? string.Empty).Contains("Real provider auth failure"),
            "RunBoundedSyncProviderTestAsync unwraps TargetInvocationException inner message");

        using var shortCts = new CancellationTokenSource(50);
        CheckThrows<OperationCanceledException>(() =>
            ConnectionTestHandler.RunBoundedSyncProviderTestAsync(
                () =>
                {
                    Thread.Sleep(5000);
                    return new HostConnectionTestOutcome(true, "succeeded", 5000, "Late");
                },
                Stopwatch.StartNew(),
                shortCts.Token,
                "HUNG_DTS").GetAwaiter().GetResult(),
            "RunBoundedSyncProviderTestAsync cancels hung sync provider on timeout");

        // 7. User Password, ProxyPassword, and short 2-char secret scrubbing.
        var shortSecrets = ConnectionTestHandler.ExtractSecretValues("User Password=UsrSec1!;ProxyPassword=PrxSec2!;Password=xy;");
        var scrubbedShort = ConnectionTestHandler.ScrubDiagnostics(
            "User Password=UsrSec1!; ProxyPassword=PrxSec2!; literal 'xy' failed",
            shortSecrets);
        Check(!scrubbedShort.Contains("UsrSec1!") && !scrubbedShort.Contains("PrxSec2!") && !scrubbedShort.Contains("'xy'"),
            "SsisHost ScrubDiagnostics redacts User Password, ProxyPassword, and delimited 2-char secrets");
    }

    private static void WriteFrame(Stream stream, FrameKind kind, uint id, uint arg, byte[] body)
    {
        var frame = Frames.Encode(kind, id, arg, body);
        stream.Write(frame, 0, frame.Length);
        stream.Flush();
    }

    private sealed class DelegateBridge : IDynamicMethodBridge
    {
        private readonly Func<string, object?[], object?> handler;
        public DelegateBridge(Func<string, object?[], object?> handler) => this.handler = handler;
        public object? Invoke(string methodName, object?[] args) => handler(methodName, args);
    }

    private sealed class MockDtsLocator : IManagedDtsLocator
    {
        private readonly Assembly? band16;
        public MockDtsLocator(Assembly? band16 = null) => this.band16 = band16;

        public IReadOnlyList<ManagedDtsBandInfo> ProbeBands() => new[]
        {
            new ManagedDtsBandInfo("15.0", "2019", "15.0.0.0", installed: false),
            new ManagedDtsBandInfo("16.0", "2022", "16.0.0.0", installed: band16 is not null, loadedVersion: band16 is not null ? "16.0.0.0" : null),
            new ManagedDtsBandInfo("17.0", "2025", "17.0.0.0", installed: false)
        };

        public Assembly LoadBand(string band)
        {
            if (band == "16.0" && band16 is not null) return band16;
            throw new FileNotFoundException($"Mock band {band} not installed.");
        }
    }

    private static Assembly BuildMockManagedDtsAssembly()
    {
        var asmName = new AssemblyName("MockManagedDts");
        var asmBuilder = AssemblyBuilder.DefineDynamicAssembly(asmName, AssemblyBuilderAccess.Run);
        var modBuilder = asmBuilder.DefineDynamicModule("MockManagedDts.dll");

        // interface MockDts.IBaseEvents { bool OnError(string source, int code, string description); }
        var baseEvents = modBuilder.DefineType("MockDts.IBaseEvents", TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract);
        var onError = baseEvents.DefineMethod("OnError", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, typeof(bool), new[] { typeof(string), typeof(int), typeof(string) });
        var baseEventsType = baseEvents.CreateType()!;

        // interface MockDts.IDTSEvents : MockDts.IBaseEvents { void OnInformation(string source, string description, ref bool fireAgain); }
        var dtsEvents = modBuilder.DefineType("MockDts.IDTSEvents", TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract, null, new[] { baseEventsType });
        var onInfo = dtsEvents.DefineMethod("OnInformation", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, typeof(void), new[] { typeof(string), typeof(string), typeof(bool).MakeByRefType() });
        var dtsEventsType = dtsEvents.CreateType()!;

        // class MockDts.Application { public int ExecuteXml(string xml, IDTSEvents events) { bool fireAgain = true; events.OnInformation("Task1", xml, ref fireAgain); bool errHandled = events.OnError("Task1", 500, "boom"); return (!fireAgain && errHandled) ? 42 : -1; } }
        var appType = modBuilder.DefineType("MockDts.Application", TypeAttributes.Public | TypeAttributes.Class);
        var exec = appType.DefineMethod("ExecuteXml", MethodAttributes.Public, typeof(int), new[] { typeof(string), dtsEventsType });
        var il = exec.GetILGenerator();
        var fireAgain = il.DeclareLocal(typeof(bool));
        var errHandled = il.DeclareLocal(typeof(bool));
        var failLabel = il.DefineLabel();

        il.Emit(OpCodes.Ldc_I4_1);
        il.Emit(OpCodes.Stloc, fireAgain);

        il.Emit(OpCodes.Ldarg_2);
        il.Emit(OpCodes.Ldstr, "Task1");
        il.Emit(OpCodes.Ldarg_1);
        il.Emit(OpCodes.Ldloca, fireAgain);
        il.Emit(OpCodes.Callvirt, onInfo);

        il.Emit(OpCodes.Ldarg_2);
        il.Emit(OpCodes.Ldstr, "Task1");
        il.Emit(OpCodes.Ldc_I4, 500);
        il.Emit(OpCodes.Ldstr, "boom");
        il.Emit(OpCodes.Callvirt, onError);
        il.Emit(OpCodes.Stloc, errHandled);

        il.Emit(OpCodes.Ldloc, fireAgain);
        il.Emit(OpCodes.Brtrue_S, failLabel);
        il.Emit(OpCodes.Ldloc, errHandled);
        il.Emit(OpCodes.Brfalse_S, failLabel);
        il.Emit(OpCodes.Ldc_I4, 42);
        il.Emit(OpCodes.Ret);

        il.MarkLabel(failLabel);
        il.Emit(OpCodes.Ldc_I4_M1);
        il.Emit(OpCodes.Ret);

        appType.CreateType();
        return asmBuilder;
    }

    private static void CheckMetadataRefreshHandler()
    {
        var mockDtsAsm = BuildMockMetadataDtsAssembly();
        using var dispatcher = new SsisHostDispatcher(new MockDtsLocator(mockDtsAsm));

        Check(dispatcher.Methods.Contains("ssisHost.metadata.refresh"), "SsisHostDispatcher registers ssisHost.metadata.refresh");
        Check(dispatcher.IsSensitiveRequest("ssisHost.metadata.refresh"), "ssisHost.metadata.refresh is SensitiveRequest");
        Check(!dispatcher.IsSensitiveResponse("ssisHost.metadata.refresh"), "ssisHost.metadata.refresh is not SensitiveResponse");

        var plainPkgXml = "<?xml version=\"1.0\"?><DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"0\" DTS:ObjectName=\"Sample\" />";
        var plainPkgB64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(plainPkgXml));

        // 1. Untrusted workspace MUST fail closed with SSIS_UNTRUSTED_WORKSPACE
        using (var ctx = new RequestContext(1, MetadataRefreshHandler.MethodName, 5000))
        {
            try
            {
                dispatcher.DispatchAsync(
                    MetadataRefreshHandler.MethodName,
                    new Dictionary<string, object?>(StringComparer.Ordinal)
                    {
                        ["trusted"] = false,
                        ["taskId"] = "Package\\DFT Load",
                        ["componentId"] = "OLE DB Source",
                        ["packageXmlBase64"] = plainPkgB64
                    },
                    ctx).GetAwaiter().GetResult();
                Check(false, "Untrusted metadata refresh must throw");
            }
            catch (RequestException ex)
            {
                Check(ex.Code == "SSIS_UNTRUSTED_WORKSPACE", $"Untrusted metadata refresh refused with {ex.Code}");
            }
        }

        // 2. Fail-closed on UserKey (ProtectionLevel=1) encrypted package
        var userKeyXml = "<?xml version=\"1.0\"?><DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"1\"><EncryptedData xmlns=\"http://www.w3.org/2001/04/xmlenc#\"><CipherData><CipherValue>AAAA</CipherValue></CipherData></EncryptedData></DTS:Executable>";
        using (var ctx = new RequestContext(2, MetadataRefreshHandler.MethodName, 5000))
        {
            try
            {
                dispatcher.DispatchAsync(
                    MetadataRefreshHandler.MethodName,
                    new Dictionary<string, object?>(StringComparer.Ordinal)
                    {
                        ["trusted"] = true,
                        ["taskId"] = "Package\\DFT Load",
                        ["componentId"] = "OLE DB Source",
                        ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(userKeyXml))
                    },
                    ctx).GetAwaiter().GetResult();
                Check(false, "UserKey encrypted package must fail closed");
            }
            catch (RequestException ex)
            {
                Check(ex.Code == "SSIS_UNSUPPORTED_PROTECTION_LEVEL", $"UserKey package failed closed with {ex.Code}");
            }
        }

        // 3. Fail-closed on locked password-encrypted package (ProtectionLevel=3, no password)
        var pwdXml = "<?xml version=\"1.0\"?><DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"3\"><EncryptedData xmlns=\"http://www.w3.org/2001/04/xmlenc#\" Salt=\"c2FsdA==\" IV=\"aXY=\"><CipherData><CipherValue>AAAA</CipherValue></CipherData></EncryptedData></DTS:Executable>";
        using (var ctx = new RequestContext(3, MetadataRefreshHandler.MethodName, 5000))
        {
            try
            {
                dispatcher.DispatchAsync(
                    MetadataRefreshHandler.MethodName,
                    new Dictionary<string, object?>(StringComparer.Ordinal)
                    {
                        ["trusted"] = true,
                        ["taskId"] = "Package\\DFT Load",
                        ["componentId"] = "OLE DB Source",
                        ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(pwdXml))
                    },
                    ctx).GetAwaiter().GetResult();
                Check(false, "Locked password package must fail closed");
            }
            catch (RequestException ex)
            {
                Check(ex.Code == "INVALID_PASSWORD", $"Locked password package failed closed with {ex.Code}");
            }
        }

        // 4. Inline base64 in-memory LoadFromXml + Instantiate/AcquireConnections/ReinitializeMetaData/ReleaseConnections
        MockMetadataRuntime.Reset();
        using (var ctx = new RequestContext(4, MetadataRefreshHandler.MethodName, 5000))
        {
            var res = (Dictionary<string, object?>)dispatcher.DispatchAsync(
                MetadataRefreshHandler.MethodName,
                new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["trusted"] = true,
                    ["taskId"] = "Package\\DFT Load",
                    ["componentId"] = "OLE DB Source",
                    ["packageXmlBase64"] = plainPkgB64,
                    ["targetBand"] = "16.0"
                },
                ctx).GetAwaiter().GetResult();

            Check(res["ok"] is true && (string?)res["status"] == "succeeded", $"Inline metadata refresh succeeded via mock ManagedDTS (got status={res["status"]}, msg={res["message"]})");
            Check(MockMetadataRuntime.AcquireCalled && MockMetadataRuntime.ReinitCalled && MockMetadataRuntime.ReleaseCalled,
                "Mock ManagedDTS component ran AcquireConnections -> ReinitializeMetaData -> ReleaseConnections");
            Check(MockMetadataRuntime.DisposedCalled, "Mock Package.Dispose() called in finally");
            var cols = res["columns"] as List<object?>;
            Check(cols is not null && cols.Count == 2, $"Expected 2 refreshed columns, got {cols?.Count}");
            var firstCol = cols![0] as Dictionary<string, object?>;
            var secondCol = cols[1] as Dictionary<string, object?>;
            Check((string?)firstCol!["name"] == "OrderId" && (string?)firstCol["dataType"] == "i4", "First column normalized DT_I4 -> i4");
            Check((string?)secondCol!["name"] == "CustomerName" && (string?)secondCol["dataType"] == "wstr" && (long?)secondCol["length"] == 120L,
                "Second column normalized DT_WSTR(120) -> wstr(120)");
        }

        // 5. Committed StageStore snapshot transfer + automatic Abort & buffer zeroing in finally!
        MockMetadataRuntime.Reset();
        var xmlBytes = Encoding.UTF8.GetBytes(plainPkgXml);
        var stageId = dispatcher.StageStore.Begin("package", xmlBytes.Length, 1, "16.0");
        dispatcher.StageStore.AddChunk(stageId, 0, (byte[])xmlBytes.Clone());
        dispatcher.StageStore.Commit(stageId, null);
        var stagedBuf = dispatcher.StageStore.PeekAssembledForTest(stageId)!;
        Check(stagedBuf.Any(b => b != 0), "Staged XML buffer non-zero before metadata refresh");

        using (var ctx = new RequestContext(5, MetadataRefreshHandler.MethodName, 5000))
        {
            var res = (Dictionary<string, object?>)dispatcher.DispatchAsync(
                MetadataRefreshHandler.MethodName,
                new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["trusted"] = true,
                    ["taskId"] = "Package\\DFT Load",
                    ["componentId"] = "OLE DB Source",
                    ["stageId"] = stageId,
                    ["targetBand"] = "16.0"
                },
                ctx).GetAwaiter().GetResult();

            Check(res["ok"] is true, "StageStore metadata refresh succeeded");
            Check(dispatcher.StageStore.Count == 0 && dispatcher.StageStore.ReservedBytes == 0, "StageStore aborted & freed stage after refresh");
            Check(stagedBuf.All(b => b == 0), "Staged XML buffer zeroed in finally after refresh");
        }

        // 6. Missing local SSIS runtime returns SSIS_RUNTIME_MISSING cleanly (so Main falls back to SQL/FlatFile!)
        using (var noRuntimeDispatcher = new SsisHostDispatcher(new MockDtsLocator(band16: null)))
        using (var ctx = new RequestContext(6, MetadataRefreshHandler.MethodName, 5000))
        {
            var res = (Dictionary<string, object?>)noRuntimeDispatcher.DispatchAsync(
                MetadataRefreshHandler.MethodName,
                new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["trusted"] = true,
                    ["taskId"] = "Package\\DFT Load",
                    ["componentId"] = "OLE DB Source",
                    ["packageXmlBase64"] = plainPkgB64,
                    ["targetBand"] = "16.0"
                },
                ctx).GetAwaiter().GetResult();

            Check(res["ok"] is false && (string?)res["status"] == "unsupported" && (string?)res["code"] == "SSIS_RUNTIME_MISSING",
                "Missing ManagedDTS runtime reports unsupported + SSIS_RUNTIME_MISSING cleanly");
        }

        // 7. Regression (Round-1 High #1): Fail closed on UserKey (ProtectionLevel=1) even WITHOUT EncryptedData/Salt,
        //    on legacy <DTS:Property DTS:Name="ProtectionLevel">1</DTS:Property> element, and on ProtectionLevel=2 without password.
        var dpapiSensitiveXml = "<?xml version=\"1.0\"?><DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"1\"><DTS:Property DTS:Name=\"Conn\" DTS:Sensitive=\"1\">AQAAANCM...</DTS:Property></DTS:Executable>";
        using (var ctx = new RequestContext(7, MetadataRefreshHandler.MethodName, 5000))
        {
            try
            {
                dispatcher.DispatchAsync(
                    MetadataRefreshHandler.MethodName,
                    new Dictionary<string, object?>(StringComparer.Ordinal)
                    {
                        ["trusted"] = true,
                        ["taskId"] = "Package\\DFT Load",
                        ["componentId"] = "OLE DB Source",
                        ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(dpapiSensitiveXml))
                    },
                    ctx).GetAwaiter().GetResult();
                Check(false, "UserKey DPAPI DTS:Sensitive package without Salt must fail closed");
            }
            catch (RequestException ex)
            {
                Check(ex.Code == "SSIS_UNSUPPORTED_PROTECTION_LEVEL", $"UserKey DPAPI package without Salt failed closed with {ex.Code}");
            }
        }

        var legacyElementUserKeyXml = "<?xml version=\"1.0\"?><DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:Property DTS:Name=\"ProtectionLevel\">1</DTS:Property></DTS:Executable>";
        using (var ctx = new RequestContext(8, MetadataRefreshHandler.MethodName, 5000))
        {
            try
            {
                dispatcher.DispatchAsync(
                    MetadataRefreshHandler.MethodName,
                    new Dictionary<string, object?>(StringComparer.Ordinal)
                    {
                        ["trusted"] = true,
                        ["taskId"] = "Package\\DFT Load",
                        ["componentId"] = "OLE DB Source",
                        ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(legacyElementUserKeyXml))
                    },
                    ctx).GetAwaiter().GetResult();
                Check(false, "Legacy child ProtectionLevel=1 element must fail closed");
            }
            catch (RequestException ex)
            {
                Check(ex.Code == "SSIS_UNSUPPORTED_PROTECTION_LEVEL", $"Legacy child ProtectionLevel=1 failed closed with {ex.Code}");
            }
        }

        var pwdNoEncryptedDataXml = "<?xml version=\"1.0\"?><DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"2\"><DTS:Property DTS:Name=\"Secret\" DTS:Sensitive=\"1\">CIPHER</DTS:Property></DTS:Executable>";
        using (var ctx = new RequestContext(9, MetadataRefreshHandler.MethodName, 5000))
        {
            try
            {
                dispatcher.DispatchAsync(
                    MetadataRefreshHandler.MethodName,
                    new Dictionary<string, object?>(StringComparer.Ordinal)
                    {
                        ["trusted"] = true,
                        ["taskId"] = "Package\\DFT Load",
                        ["componentId"] = "OLE DB Source",
                        ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(pwdNoEncryptedDataXml))
                    },
                    ctx).GetAwaiter().GetResult();
                Check(false, "ProtectionLevel=2 without EncryptedData and no password must fail closed");
            }
            catch (RequestException ex)
            {
                Check(ex.Code == "INVALID_PASSWORD", $"ProtectionLevel=2 without password failed closed with {ex.Code}");
            }
        }

        // 8. Regression (Round-1 High #4): Strict ID -> RefId -> Name priority with colliding names + EventHandlers traversal.
        MockMetadataRuntime.Reset();
        using (var ctx = new RequestContext(10, MetadataRefreshHandler.MethodName, 5000))
        {
            var res = (Dictionary<string, object?>)dispatcher.DispatchAsync(
                MetadataRefreshHandler.MethodName,
                new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["trusted"] = true,
                    ["taskId"] = "{TASK-2}",
                    ["componentId"] = "2",
                    ["packageXmlBase64"] = plainPkgB64,
                    ["targetBand"] = "16.0"
                },
                ctx).GetAwaiter().GetResult();
            Check(res["ok"] is true, "Exact ID match on colliding task/component name succeeded");
            Check(MockMetadataRuntime.LastReinitComponentId == 2,
                $"Exact ID match hit component 2 instead of colliding component 1 (got {MockMetadataRuntime.LastReinitComponentId})");
        }

        MockMetadataRuntime.Reset();
        using (var ctx = new RequestContext(11, MetadataRefreshHandler.MethodName, 5000))
        {
            var res = (Dictionary<string, object?>)dispatcher.DispatchAsync(
                MetadataRefreshHandler.MethodName,
                new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["trusted"] = true,
                    ["taskId"] = "{TASK-EH}",
                    ["componentId"] = "3",
                    ["packageXmlBase64"] = plainPkgB64,
                    ["targetBand"] = "16.0"
                },
                ctx).GetAwaiter().GetResult();
            Check(res["ok"] is true && MockMetadataRuntime.LastReinitComponentId == 3,
                $"EventHandlers traversal found exact Data Flow task {{TASK-EH}} component 3 (got {MockMetadataRuntime.LastReinitComponentId})");
        }
    }

    public static class MockMetadataRuntime
    {
        public static bool AcquireCalled;
        public static bool ReinitCalled;
        public static bool ReleaseCalled;
        public static bool DisposedCalled;
        public static int LastReinitComponentId;

        public static void Reset()
        {
            AcquireCalled = false;
            ReinitCalled = false;
            ReleaseCalled = false;
            DisposedCalled = false;
            LastReinitComponentId = 0;
        }

        public static object LoadFromXml(string xml) => new MockDtsPackage();
    }

    public sealed class MockDtsPackage : IDisposable
    {
        public object[] Executables { get; } = new object[]
        {
            new MockDtsTaskHost("{TASK-1}", "DFT Load", "Package\\DFT Load", new MockComponentMetaData(1, "OLE DB Source", "Package\\DFT Load\\OLE DB Source")),
            new MockDtsTaskHost("{TASK-2}", "DFT Load", "Package\\Seq\\DFT Load",
                new MockComponentMetaData(1, "OLE DB Source", "Package\\Seq\\DFT Load\\OLE DB Source"),
                new MockComponentMetaData(2, "OLE DB Source", "Package\\Seq\\DFT Load\\OLE DB Source 2"))
        };
        public object[] EventHandlers { get; } = new object[]
        {
            new MockDtsEventHandler(new MockDtsTaskHost("{TASK-EH}", "DFT Load", "Package.EventHandlers[OnError]\\DFT Load",
                new MockComponentMetaData(3, "OLE DB Source", "Package.EventHandlers[OnError]\\DFT Load\\OLE DB Source")))
        };
        public void Dispose() => MockMetadataRuntime.DisposedCalled = true;
    }

    public sealed class MockDtsEventHandler
    {
        public MockDtsEventHandler(params object[] executables) => Executables = executables;
        public object[] Executables { get; }
    }

    public sealed class MockDtsTaskHost
    {
        public MockDtsTaskHost(string id, string name, string refId, params MockComponentMetaData[] components)
        {
            ID = id;
            Name = name;
            RefId = refId;
            InnerObject = new MockMainPipe(components);
        }
        public string ID { get; }
        public string Name { get; }
        public string RefId { get; }
        public object InnerObject { get; }
    }

    public sealed class MockMainPipe
    {
        public MockMainPipe(MockComponentMetaData[] components) => ComponentMetaDataCollection = components;
        public object[] ComponentMetaDataCollection { get; }
    }

    public sealed class MockComponentMetaData
    {
        public MockComponentMetaData(int id, string name, string identificationString)
        {
            ID = id;
            Name = name;
            IdentificationString = identificationString;
        }
        public int ID { get; }
        public string Name { get; }
        public string IdentificationString { get; }
        public object[] InputCollection { get; } = Array.Empty<object>();
        public object[] OutputCollection { get; private set; } = Array.Empty<object>();

        public object Instantiate() => new MockManagedComponentInstance(this);

        internal void PopulateRefreshedColumns()
        {
            MockMetadataRuntime.LastReinitComponentId = ID;
            OutputCollection = new object[]
            {
                new MockOutput("OLE DB Source Output", isErrorOut: false, new object[]
                {
                    new MockOutputColumn("OrderId", "10", "DT_I4", 0, 0, 0, 0),
                    new MockOutputColumn("CustomerName", "11", "DT_WSTR", 120, 0, 0, 0)
                }),
                new MockOutput("OLE DB Source Error Output", isErrorOut: true, new object[]
                {
                    new MockOutputColumn("ErrorCode", "99", "DT_I4", 0, 0, 0, 0)
                })
            };
        }
    }

    public sealed class MockManagedComponentInstance
    {
        private readonly MockComponentMetaData owner;
        public MockManagedComponentInstance(MockComponentMetaData owner) => this.owner = owner;
        public void AcquireConnections(object? tx) => MockMetadataRuntime.AcquireCalled = true;
        public void ReinitializeMetaData()
        {
            MockMetadataRuntime.ReinitCalled = true;
            owner.PopulateRefreshedColumns();
        }
        public void ReleaseConnections() => MockMetadataRuntime.ReleaseCalled = true;
    }

    public sealed class MockOutput
    {
        public MockOutput(string name, bool isErrorOut, object[] cols)
        {
            Name = name;
            IsErrorOut = isErrorOut;
            OutputColumnCollection = cols;
        }
        public string Name { get; }
        public bool IsErrorOut { get; }
        public object[] OutputColumnCollection { get; }
    }

    public sealed class MockOutputColumn
    {
        public MockOutputColumn(string name, string lineageId, string dataType, int length, int precision, int scale, int codePage)
        {
            Name = name;
            LineageID = lineageId;
            DataType = dataType;
            Length = length;
            Precision = precision;
            Scale = scale;
            CodePage = codePage;
        }
        public string Name { get; }
        public string LineageID { get; }
        public string DataType { get; }
        public int Length { get; }
        public int Precision { get; }
        public int Scale { get; }
        public int CodePage { get; }
    }

    private static Assembly BuildMockMetadataDtsAssembly()
    {
        var asmName = new AssemblyName("MockMetadataManagedDts");
        var asmBuilder = AssemblyBuilder.DefineDynamicAssembly(asmName, AssemblyBuilderAccess.Run);
        var modBuilder = asmBuilder.DefineDynamicModule("MockMetadataManagedDts.dll");

        var appType = modBuilder.DefineType("Microsoft.SqlServer.Dts.Runtime.Application", TypeAttributes.Public | TypeAttributes.Class);
        var loadMethod = appType.DefineMethod("LoadFromXml", MethodAttributes.Public, typeof(object), new[] { typeof(string), typeof(object) });
        var il = loadMethod.GetILGenerator();
        il.Emit(OpCodes.Ldarg_1);
        il.Emit(OpCodes.Call, typeof(MockMetadataRuntime).GetMethod(nameof(MockMetadataRuntime.LoadFromXml))!);
        il.Emit(OpCodes.Ret);

        appType.CreateType();
        return asmBuilder;
    }
}
