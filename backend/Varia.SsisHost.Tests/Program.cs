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

internal static class Program
{
    private static int passed;
    private static int failed;

    public static int Main()
    {
        RunSuite("Protocol v2 framing & MessagePack", CheckProtocolAndMsgPack);
        RunSuite("Non-STA Protocol I/O isolated from [STAThread] WinForms pump", CheckNonStaIsolationAndHeartbeat);
        RunSuite("Runtime Assembly.Load + Reflection.Emit.TypeBuilder mock ManagedDTS", CheckRuntimeAssemblyAndTypeBuilder);
        RunSuite("ProbeHandler band detection", CheckProbeHandler);
        RunSuite("StageStore bounded chunked upload & zeroing", CheckStageStore);
        RunSuite("Windows DPAPI UserKey protect/unprotect", CheckDpapiHandlers);
        RunSuite("End-to-end Varia.SsisHost.exe stdio protocol", CheckLiveSidecarProcess);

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
        using var toHostClient = new AnonymousPipeClientStream(PipeDirection.In, toHostServer.GetClientHandleAsString());
        using var toMainServer = new AnonymousPipeServerStream(PipeDirection.In);
        using var toMainClient = new AnonymousPipeClientStream(PipeDirection.Out, toMainServer.GetClientHandleAsString());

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
}
