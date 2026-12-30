using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Net;
using System.Reflection;
using System.Reflection.Emit;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Varia.SsisHost.Execution;
using Varia.SsisHost.Handlers;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;
using Varia.SsisHost.WinForms;

namespace Varia.SsisHost.Tests;

/// <summary>
/// Regression checks for PR 2 SSIS Studio audit findings in Varia.SsisHost:
/// P0-06, P0-07, P1-23, P1-38, P1-55, and P2-25.
/// </summary>
public static class SsisHostAuditSecurityChecks
{
    public static void Run(Action<bool, string> check)
    {
        CheckP006PolicyGuardEventHandlersExpressionsAndHandlers(check);
        CheckP007FailoverPartnerSsrfBlocking(check);
        CheckP123ExecutionEventBatcherConcurrencyChunkingAndLoops(check);
        CheckP138DataViewerCompiledDelegatesAndO1CappedRowCount(check);
        CheckP155StageStoreCleanupEncryptAllAndComDisposal(check);
        CheckP225TileEncoderOversizedDropRecovery(check);
    }

    private static void CheckP006PolicyGuardEventHandlersExpressionsAndHandlers(Action<bool, string> check)
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), "varia-p006-root-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempRoot);
        try
        {
            var policy = new RemoteHostPolicyOptions(
                remoteHostPolicyActive: true,
                allowedRoots: new[] { tempRoot },
                allowPrivateTargets: false,
                allowExecuteProcess: false);

            // 1. ValidateLoadedManagedDtsPackage recurses into container.EventHandlers (ExecuteProcessTask inside OnError).
            var execProcInEventHandler = new FakeManagedPackage
            {
                EventHandlers = new object[]
                {
                    new FakeEventHandler
                    {
                        Executables = new object[]
                        {
                            new FakeExecutable { CreationName = "Microsoft.ExecuteProcessTask" }
                        }
                    }
                }
            };
            check(ThrowsRequestCode(() => RemoteHostPolicyGuard.ValidateLoadedManagedDtsPackage(execProcInEventHandler, policy), "POLICY_TASK_DENIED"),
                "P0-06: ValidateLoadedManagedDtsPackage blocks ExecuteProcessTask inside container.EventHandlers");

            // 2. ValidateLoadedManagedDtsPackage validates decrypted FileSystemTask paths inside EventHandlers!
            var fsOutsideRoot = new FakeManagedPackage
            {
                EventHandlers = new object[]
                {
                    new FakeEventHandler
                    {
                        Executables = new object[]
                        {
                            new FakeExecutable
                            {
                                CreationName = "Microsoft.FileSystemTask",
                                InnerObject = new FakeFileSystemInner { Source = @"C:\Windows\System32\drivers\etc\hosts" }
                            }
                        }
                    }
                }
            };
            check(ThrowsRequestCode(() => RemoteHostPolicyGuard.ValidateLoadedManagedDtsPackage(fsOutsideRoot, policy), "POLICY_PATH_DENIED"),
                "P0-06: ValidateLoadedManagedDtsPackage blocks decrypted FileSystemTask path outside AllowedRoots inside EventHandlers");

            // 2b. ValidateLoadedManagedDtsPackage fails closed when container nesting exceeds depth 32 (depth-34 bypass guard).
            object nested = new FakeExecutable { CreationName = "Microsoft.ExecuteProcessTask" };
            for (var d = 0; d < 34; d++)
            {
                nested = new FakeExecutable
                {
                    CreationName = "STOCK:SEQUENCE",
                    Executables = new[] { nested }
                };
            }
            var deepPkg = new FakeManagedPackage { Executables = new[] { nested } };
            check(ThrowsRequestCode(() => RemoteHostPolicyGuard.ValidateLoadedManagedDtsPackage(deepPkg, policy), "POLICY_TASK_DENIED"),
                "P0-06: ValidateLoadedManagedDtsPackage fails closed when nesting depth exceeds 32");

            // 3. ValidatePackageXmlForPolicy fails closed on dynamic/un-evaluable ConnectionString expression on FILE manager.
            var dynamicFileConnXml = """
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ObjectName="DynConnPkg">
                  <DTS:ConnectionManagers>
                    <DTS:ConnectionManager DTS:CreationName="FLATFILE" DTS:ObjectName="DynCsv">
                      <DTS:PropertyExpression DTS:Name="ConnectionString">@[User::Dir] + "\\secret.csv"</DTS:PropertyExpression>
                      <DTS:ObjectData>
                        <DTS:ConnectionManager DTS:ConnectionString="" />
                      </DTS:ObjectData>
                    </DTS:ConnectionManager>
                  </DTS:ConnectionManagers>
                </DTS:Executable>
                """;
            check(ThrowsRequestCode(() => RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(dynamicFileConnXml, policy), "POLICY_PATH_DENIED"),
                "P0-06: ValidatePackageXmlForPolicy fails closed on dynamic ConnectionString PropertyExpression for file-backed manager");

            // 4. ValidatePackageXmlForPolicy fails closed on dynamic FileSystemTask Source PropertyExpression.
            var dynamicFsTaskXml = """
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ObjectName="DynFsPkg">
                  <DTS:Executables>
                    <DTS:Executable DTS:CreationName="Microsoft.FileSystemTask" DTS:ObjectName="CopySecret">
                      <DTS:PropertyExpression DTS:Name="Source">@[User::ExternalPath]</DTS:PropertyExpression>
                      <DTS:ObjectData>
                        <FileSystemData TaskOperationType="CopyFile" />
                      </DTS:ObjectData>
                    </DTS:Executable>
                  </DTS:Executables>
                </DTS:Executable>
                """;
            check(ThrowsRequestCode(() => RemoteHostPolicyGuard.ValidatePackageXmlForPolicy(dynamicFsTaskXml, policy), "POLICY_PATH_DENIED"),
                "P0-06: ValidatePackageXmlForPolicy fails closed on dynamic FileSystemTask Source PropertyExpression");

            // 5. WinFormsOpenHandler enforces RemoteHostPolicyGuard BEFORE launching WinForms.
            var execProcXml = """
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ObjectName="ExecProcPkg" DTS:ProtectionLevel="0">
                  <DTS:Executables>
                    <DTS:Executable DTS:CreationName="Microsoft.ExecuteProcessTask" DTS:ObjectName="RunCmd" DTS:DTSID="{11111111-1111-1111-1111-111111111111}" />
                  </DTS:Executables>
                </DTS:Executable>
                """;
            using (var sta = new StaDispatcher())
            using (var store = new StageStore())
            {
                var loader = new RuntimeAssemblyLoader(new EmptyDtsLocator());
                var emitter = new DynamicAdapterEmitter();
                var tracker = new WinFormsModalTracker();
                var winFormsHandler = new WinFormsOpenHandler(
                    store,
                    loader,
                    emitter,
                    () => sta,
                    tracker,
                    new NoopWindowFocus(),
                    desktopProbe: new AlwaysInteractiveDesktopProbe(),
                    remotePolicy: policy);
                using var ctx = new RequestContext(1, WinFormsOpenHandler.MethodName, 5000);
                check(ThrowsRequestCode(() => winFormsHandler.HandleAsync(
                    new Dictionary<string, object?>(StringComparer.Ordinal)
                    {
                        ["targetKind"] = "task",
                        ["targetBand"] = "16.0",
                        ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(execProcXml)),
                        ["taskName"] = "RunCmd"
                    },
                    ctx).GetAwaiter().GetResult(), "POLICY_TASK_DENIED"),
                    "P0-06: WinFormsOpenHandler enforces RemoteHostPolicyGuard (blocks ExecuteProcessTask)");
            }

            // 6. ExtensionInspectHandler & ExtensionApplyHandler enforce RemoteHostPolicyGuard.
            using (var store = new StageStore())
            {
                var inspect = new ExtensionInspectHandler(store, runtimeLoader: null, remotePolicy: policy);
                var apply = new ExtensionApplyHandler(store, runtimeLoader: null, remotePolicy: policy);
                using var ctx = new RequestContext(2, ExtensionInspectHandler.MethodName, 5000);
                var base64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(execProcXml));

                check(ThrowsRequestCode(() => inspect.HandleAsync(
                    new Dictionary<string, object?>(StringComparer.Ordinal)
                    {
                        ["trusted"] = true,
                        ["targetKind"] = "task",
                        ["packageXmlBase64"] = base64,
                        ["taskName"] = "RunCmd"
                    },
                    ctx).GetAwaiter().GetResult(), "POLICY_TASK_DENIED"),
                    "P0-06: ExtensionInspectHandler enforces RemoteHostPolicyGuard");

                check(ThrowsRequestCode(() => apply.HandleAsync(
                    new Dictionary<string, object?>(StringComparer.Ordinal)
                    {
                        ["trusted"] = true,
                        ["targetKind"] = "task",
                        ["packageXmlBase64"] = base64,
                        ["taskName"] = "RunCmd",
                        ["updates"] = new List<object?>()
                    },
                    ctx).GetAwaiter().GetResult(), "POLICY_TASK_DENIED"),
                    "P0-06: ExtensionApplyHandler enforces RemoteHostPolicyGuard");
            }
        }
        finally
        {
            try { Directory.Delete(tempRoot, recursive: true); } catch { }
        }
    }

    private static void CheckP007FailoverPartnerSsrfBlocking(Action<bool, string> check)
    {
        var policy = new RemoteHostPolicyOptions(
            remoteHostPolicyActive: true,
            allowedRoots: Array.Empty<string>(),
            allowPrivateTargets: false,
            allowExecuteProcess: true);

        Task<IPAddress[]> FakeDns(string host) => Task.FromResult(
            host.Equals("db.public.example", StringComparison.OrdinalIgnoreCase)
                ? new[] { IPAddress.Parse("93.184.216.34") }
                : new[] { IPAddress.Parse("169.254.169.254") });

        var handler = new ConnectionTestHandler(
            runtimeLoader: null,
            remotePolicy: policy,
            dnsResolver: FakeDns);

        using var ctx = new RequestContext(10, ConnectionTestHandler.MethodName, 5000);

        // 1. OLE DB with Failover Partner pointing at cloud metadata IP -> SSRF_BLOCKED
        var oleDbRes = (Dictionary<string, object?>)handler.HandleAsync(
            new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["creationName"] = "OLEDB",
                ["connectionString"] = "Provider=MSOLEDBSQL;Data Source=db.public.example;Failover Partner=169.254.169.254;Initial Catalog=App;"
            },
            ctx).GetAwaiter().GetResult();
        check(oleDbRes["ok"] is false && (string?)oleDbRes["code"] == "SSRF_BLOCKED",
            $"P0-07: OLE DB Failover Partner metadata IP blocked with SSRF_BLOCKED (got {oleDbRes["code"]})");

        // 2. OLE DB with FailoverPartner (no space) pointing at loopback -> SSRF_BLOCKED
        var oleDbRes2 = (Dictionary<string, object?>)handler.HandleAsync(
            new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["creationName"] = "OLEDB",
                ["connectionString"] = "Provider=MSOLEDBSQL;Data Source=db.public.example;FailoverPartner=127.0.0.1;Initial Catalog=App;"
            },
            ctx).GetAwaiter().GetResult();
        check(oleDbRes2["ok"] is false && (string?)oleDbRes2["code"] == "SSRF_BLOCKED",
            $"P0-07: OLE DB FailoverPartner loopback blocked with SSRF_BLOCKED (got {oleDbRes2["code"]})");

        // 3. ADO.NET / Custom provider with Failover Partner pointing at private RFC1918 -> SSRF_BLOCKED
        var customRes = (Dictionary<string, object?>)handler.HandleAsync(
            new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["creationName"] = "ADO.NET:System.Data.SqlClient.SqlConnection",
                ["connectionString"] = "Server=db.public.example;Failover Partner=10.0.0.5;Database=App;"
            },
            ctx).GetAwaiter().GetResult();
        check(customRes["ok"] is false && (string?)customRes["code"] == "SSRF_BLOCKED",
            $"P0-07: Custom/ADO.NET Failover Partner private IP blocked with SSRF_BLOCKED (got {customRes["code"]})");
    }

    private static void CheckP123ExecutionEventBatcherConcurrencyChunkingAndLoops(Action<bool, string> check)
    {
        // 1. Chunking: 600 statuses + 600 row counts split into <= MaxUpdatesPerEvent (512) per event.
        var emitted = new List<Dictionary<string, object?>>();
        using (var batcher = new ExecutionEventBatcher("run-p123", (val, _) =>
        {
            if (val is Dictionary<string, object?> map) emitted.Add(map);
        }, flushIntervalMs: 0))
        {
            for (var i = 0; i < 600; i++)
            {
                batcher.EnqueueNodeStatus($"node-{i}", null, $"Task {i}", "succeeded");
                batcher.EnqueueRowCount($"path-{i}", null, "Src", "Dst", i + 1, active: false);
            }
            batcher.FlushFinal();
        }

        var statusEvents = emitted.Where(e => (string?)e["type"] == "execution.nodeStatus").ToList();
        var rowEvents = emitted.Where(e => (string?)e["type"] == "execution.rowCounts").ToList();
        check(statusEvents.Count == 2 && statusEvents.All(e => ((List<object?>)e["updates"]!).Count <= ExecutionEventBatcher.MaxUpdatesPerEvent),
            $"P1-23: ExecutionEventBatcher chunks 600 nodeStatus updates into 2 bounded events (<= 512 each)");
        check(rowEvents.Count == 2 && rowEvents.All(e => ((List<object?>)e["updates"]!).Count <= ExecutionEventBatcher.MaxUpdatesPerEvent),
            $"P1-23: ExecutionEventBatcher chunks 600 rowCount updates into 2 bounded events (<= 512 each)");

        // 2. Loop row-count reset: iteration 2 with fewer rows (12) is NOT clamped to iteration 1's 500!
        var loopEvents = new List<Dictionary<string, object?>>();
        using (var batcher = new ExecutionEventBatcher("run-p123-loop", (val, _) =>
        {
            if (val is Dictionary<string, object?> map) loopEvents.Add(map);
        }, flushIntervalMs: 0))
        {
            batcher.EnqueueRowCount("path-loop", "Src -> Dst", "Src", "Dst", 500, active: false);
            batcher.EnqueueRowCount("path-loop", "Src -> Dst", "Src", "Dst", 12, active: true);
            batcher.FlushFinal();
        }
        var lastRowUpdate = (Dictionary<string, object?>)((List<object?>)loopEvents.Single()["updates"]!)[0]!;
        check((long?)lastRowUpdate["rows"] == 12L, $"P1-23: Loop row-count update preserves latest count 12 without Math.Max clamping (got {lastRowUpdate["rows"]})");

        // 2b. UI-016: Coalesced loop transitions emit earliest overwritten terminal closure first, and completed status does not leak StartedAtMs.
        var closureEvents = new List<Dictionary<string, object?>>();
        using (var batcher = new ExecutionEventBatcher("run-ui016-host", (val, _) =>
        {
            if (val is Dictionary<string, object?> map) closureEvents.Add(map);
        }, flushIntervalMs: 0))
        {
            batcher.EnqueueNodeStatus("{A}", null, "Task A", "succeeded", durationMs: 15, startedAtMs: 45, endedAtMs: 60);
            batcher.EnqueueNodeStatus("{A}", null, "Task A", "running", startedAtMs: 90);
            batcher.Flush(essential: true);
            batcher.EnqueueNodeStatus("{B}", null, "Task B", "succeeded", durationMs: 20, startedAtMs: 100, endedAtMs: 120);
            batcher.EnqueueNodeStatus("{B}", null, "Task B", "failed");
            batcher.EnqueueNodeStatus("{C}", null, "Task C", "succeeded", durationMs: 10, startedAtMs: 130, endedAtMs: 140);
            batcher.EnqueueNodeStatus("{C}", null, "Task C", "skipped");
            batcher.FlushFinal();
        }
        var hostStatusUpdates = closureEvents
            .Where(e => (string?)e["type"] == "execution.nodeStatus")
            .SelectMany(e => ((List<object?>)e["updates"]!).Cast<Dictionary<string, object?>>())
            .ToList();
        var hostA = hostStatusUpdates.Where(u => (string?)u["executableId"] == "{A}").ToList();
        var hostB = hostStatusUpdates.Where(u => (string?)u["executableId"] == "{B}").ToList();
        var hostC = hostStatusUpdates.Where(u => (string?)u["executableId"] == "{C}").ToList();
        check(hostA.Count == 2
            && (string?)hostA[0]["status"] == "succeeded"
            && (long?)hostA[0]["endedAtMs"] == 60L
            && (string?)hostA[1]["status"] == "running"
            && (long?)hostA[1]["startedAtMs"] == 90L,
            "UI-016: ExecutionEventBatcher emits earliest overwritten terminal closure before coalesced running status");
        check(hostB.Count == 2
            && (string?)hostB[0]["status"] == "succeeded"
            && (long?)hostB[0]["endedAtMs"] == 120L
            && (string?)hostB[1]["status"] == "failed"
            && !hostB[1].ContainsKey("startedAtMs"),
            "UI-016: ExecutionEventBatcher preserves terminal closure before timestamp-less failed status without inheriting StartedAtMs");
        check(hostC.Count == 2
            && (string?)hostC[0]["status"] == "succeeded"
            && (long?)hostC[0]["endedAtMs"] == 140L
            && (string?)hostC[1]["status"] == "skipped",
            "UI-016: ExecutionEventBatcher preserves terminal closure before skipped status");

        var hostEdgeEvents = new List<Dictionary<string, object?>>();
        using (var batcher = new ExecutionEventBatcher("run-ui016-host-edges", (val, _) =>
        {
            if (val is Dictionary<string, object?> map) hostEdgeEvents.Add(map);
        }, flushIntervalMs: 0))
        {
            batcher.EnqueueNodeStatus("{SAME}", null, "SameInv", "failed", durationMs: 13, startedAtMs: 45, endedAtMs: 58);
            batcher.EnqueueNodeStatus("{SAME}", null, "SameInv", "failed", durationMs: 15, startedAtMs: 45, endedAtMs: 60);
            batcher.EnqueueNodeStatus("{TWO}", null, "TwoIters", "succeeded", durationMs: 15, startedAtMs: 45, endedAtMs: 60);
            batcher.EnqueueNodeStatus("{TWO}", null, "TwoIters", "succeeded", durationMs: 10, startedAtMs: 90, endedAtMs: 100);
            batcher.Flush(essential: true);
            for (var i = 0; i < 300; i++)
            {
                batcher.EnqueueNodeStatus($"chunk-{i}", null, $"C{i}", "succeeded", durationMs: 5, startedAtMs: 10, endedAtMs: 15);
                batcher.EnqueueNodeStatus($"chunk-{i}", null, $"C{i}", "running", startedAtMs: 20);
            }
            batcher.FlushFinal();
        }
        var hostEdgeBatches = hostEdgeEvents.Where(e => (string?)e["type"] == "execution.nodeStatus").ToList();
        var hostFirstUpdates = ((List<object?>)hostEdgeBatches[0]["updates"]!).Cast<Dictionary<string, object?>>().ToList();
        var hostSame = hostFirstUpdates.Where(u => (string?)u["executableId"] == "{SAME}").ToList();
        var hostTwo = hostFirstUpdates.Where(u => (string?)u["executableId"] == "{TWO}").ToList();
        check(hostSame.Count == 1 && (long?)hostSame[0]["endedAtMs"] == 60L,
            "UI-016: ExecutionEventBatcher coalesces same-invocation terminal updates into 1 update");
        check(hostTwo.Count == 2 && (long?)hostTwo[0]["endedAtMs"] == 60L && (long?)hostTwo[1]["startedAtMs"] == 90L,
            "UI-016: ExecutionEventBatcher preserves earlier terminal when overwritten by a later iteration terminal");
        var hostChunkBatches = hostEdgeBatches.Skip(1).ToList();
        var hostChunkFlat = hostChunkBatches.SelectMany(b => ((List<object?>)b["updates"]!).Cast<Dictionary<string, object?>>()).ToList();
        var hostChunkOrderOk = hostChunkFlat.Count == 600
            && Enumerable.Range(0, 300).All(i =>
                (string?)hostChunkFlat[i * 2]["executableId"] == (string?)hostChunkFlat[i * 2 + 1]["executableId"]
                && (string?)hostChunkFlat[i * 2]["status"] == "succeeded"
                && (string?)hostChunkFlat[i * 2 + 1]["status"] == "running");
        check(hostChunkBatches.Count == 2 && hostChunkBatches.All(b => ((List<object?>)b["updates"]!).Count <= ExecutionEventBatcher.MaxUpdatesPerEvent) && hostChunkOrderOk,
            "UI-016: ExecutionEventBatcher chunks 600 closure+running updates into <= 512 per event preserving closure-before-running order");

        // 3. Timer callback exception safety + serialized emitGate on FlushFinal.
        var throwCount = 0;
        using var emitFired = new ManualResetEventSlim(false);
        using (var throwingBatcher = new ExecutionEventBatcher("run-p123-timer", (_, _) =>
        {
            Interlocked.Increment(ref throwCount);
            emitFired.Set();
            throw new InvalidOperationException("simulated emit fault");
        }, flushIntervalMs: 10))
        {
            throwingBatcher.EnqueueNodeStatus("n1", null, "Task 1", "running");
            check(emitFired.Wait(TimeSpan.FromSeconds(5)), "P1-23: Timer callback fired promptly without Thread.Sleep");
        }
        check(throwCount >= 1, "P1-23: Timer callback wrapped in try/catch does not crash process when emit throws");
    }

    private static void CheckP138DataViewerCompiledDelegatesAndO1CappedRowCount(Action<bool, string> check)
    {
        var mockAsm = BuildMinimalPipelineHostAssembly();
        ResolveEventHandler resolver = (_, args) =>
            args.Name is not null && args.Name.StartsWith("Microsoft.SqlServer.PipelineHost", StringComparison.OrdinalIgnoreCase)
                ? mockAsm
                : null;
        AppDomain.CurrentDomain.AssemblyResolve += resolver;
        try
        {
            var binding = DataViewerTapRuntime.EnsureTapComponentType(mockAsm, "16.0");
            using var cts = new CancellationTokenSource();
            var spec = new DataViewerTapSpec("dv-p138", "DFT_1", "Path_1", "Src -> Dst");
            var events = new List<Dictionary<string, object?>>();
            DataViewerSessionRegistry.RegisterRun("run-p138", new[] { spec }, cts.Token, (val, _, _) =>
            {
                if (val is Dictionary<string, object?> map) events.Add(map);
            }, maxTotalHostTapBytes: 64);

            try
            {
                var inst = Activator.CreateInstance(binding.ComponentType)!;
                var meta = new P138MockMeta("dv-p138", 11, new[] { new P138MockCol("Val", 101, "DT_WSTR") });
                var bm = new P138MockBufferManager(11, 101, 0);
                binding.ComponentType.GetProperty("ComponentMetaData")!.SetValue(inst, meta);
                binding.ComponentType.GetProperty("BufferManager")!.SetValue(inst, bm);
                binding.ComponentType.GetMethod("PreExecute")!.Invoke(inst, null);

                // Buffer 1 trips 1024-byte cap.
                var buf1 = new P138CountedBuffer(new object?[][] { new object?[] { new string('X', 2048) } }, endOfRowset: false);
                DataViewerTapRuntime.OnProcessInput(inst, 1, buf1);

                // Buffer 2 runs while IsSamplingCapped==true: MUST read RowCount in O(1) with ZERO NextRow calls!
                var buf2 = new P138CountedBuffer(Enumerable.Range(0, 10_000).Select(i => new object?[] { $"r{i}" }).ToArray(), endOfRowset: true);
                DataViewerTapRuntime.OnProcessInput(inst, 1, buf2);

                check(buf2.NextRowCallCount == 0 && buf2.RowCountReadCount >= 1,
                    $"P1-38: Capped OnProcessInput uses O(1) RowCount delegate (NextRow={buf2.NextRowCallCount}, RowCountReads={buf2.RowCountReadCount})");
                var finalBatch = events.LastOrDefault(e => (string?)e["type"] == "execution.viewerBatch");
                check(finalBatch is not null && (long?)finalBatch["totalRowsSeen"] == 10_001L && (bool?)finalBatch["endOfRowset"] == true,
                    $"P1-38: Capped O(1) RowCount preserves exact totalRowsSeen=10001 (got {finalBatch?["totalRowsSeen"]})");
            }
            finally
            {
                DataViewerSessionRegistry.UnregisterRun("run-p138");
            }
        }
        finally
        {
            AppDomain.CurrentDomain.AssemblyResolve -= resolver;
        }
    }

    private static void CheckP155StageStoreCleanupEncryptAllAndComDisposal(Action<bool, string> check)
    {
        // 1. ALL 6 stageId-accepting handlers abort and zero staged buffers even when early validation/trust fails!
        string StageValidPayload(StageStore store, out byte[] bufRef)
        {
            var bytes = Encoding.UTF8.GetBytes("<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" />");
            var id = store.Begin("package", bytes.Length, 1, "16.0");
            store.AddChunk(id, 0, bytes);
            store.Commit(id, null);
            bufRef = store.PeekAssembledForTest(id)!;
            return id;
        }

        using (var store = new StageStore())
        using (var registry = new ExecutionRegistry())
        using (var sta = new StaDispatcher())
        {
            var loader = new RuntimeAssemblyLoader(new EmptyDtsLocator());
            var emitter = new DynamicAdapterEmitter();
            using var ctx = new RequestContext(1, "test", 5000);

            // (a) ExecutionRunHandler early trust failure
            var s1 = StageValidPayload(store, out var b1);
            var execHandler = new ExecutionRunHandler(store, loader, emitter, registry);
            check(ThrowsRequestCode(() => execHandler.HandleAsync(new Dictionary<string, object?> { ["trusted"] = false, ["stageId"] = s1 }, ctx).GetAwaiter().GetResult(), "SSIS_UNTRUSTED_WORKSPACE"),
                "P1-55: ExecutionRunHandler rejects untrusted workspace");
            check(store.Count == 0 && b1.All(b => b == 0), "P1-55: ExecutionRunHandler aborts & zeroes stageId on early trust failure");

            // (b) ValidateHandler early trust failure
            var s2 = StageValidPayload(store, out var b2);
            var valHandler = new ValidateHandler(store, loader, emitter);
            check(ThrowsRequestCode(() => valHandler.HandleAsync(new Dictionary<string, object?> { ["trusted"] = false, ["stageId"] = s2 }, ctx).GetAwaiter().GetResult(), "SSIS_UNTRUSTED_WORKSPACE"),
                "P1-55: ValidateHandler rejects untrusted workspace");
            check(store.Count == 0 && b2.All(b => b == 0), "P1-55: ValidateHandler aborts & zeroes stageId on early trust failure");

            // (c) MetadataRefreshHandler early trust failure
            var s3 = StageValidPayload(store, out var b3);
            var metaHandler = new MetadataRefreshHandler(store, loader);
            check(ThrowsRequestCode(() => metaHandler.HandleAsync(new Dictionary<string, object?> { ["trusted"] = false, ["stageId"] = s3, ["taskId"] = "T1" }, ctx).GetAwaiter().GetResult(), "SSIS_UNTRUSTED_WORKSPACE"),
                "P1-55: MetadataRefreshHandler rejects untrusted workspace");
            check(store.Count == 0 && b3.All(b => b == 0), "P1-55: MetadataRefreshHandler aborts & zeroes stageId on early trust failure");

            // (d) WinFormsOpenHandler early invalid-params failure
            var s4 = StageValidPayload(store, out var b4);
            var wfHandler = new WinFormsOpenHandler(store, loader, emitter, () => sta, new WinFormsModalTracker(), new NoopWindowFocus());
            check(ThrowsRequestCode(() => wfHandler.HandleAsync(new Dictionary<string, object?> { ["targetKind"] = "invalid", ["targetBand"] = "16.0", ["stageId"] = s4 }, ctx).GetAwaiter().GetResult(), "INVALID_PARAMS"),
                "P1-55: WinFormsOpenHandler rejects invalid targetKind");
            check(store.Count == 0 && b4.All(b => b == 0), "P1-55: WinFormsOpenHandler aborts & zeroes stageId on early param failure");

            // (e) ExtensionInspectHandler early trust failure
            var s5 = StageValidPayload(store, out var b5);
            var extInspect = new ExtensionInspectHandler(store, loader);
            check(ThrowsRequestCode(() => extInspect.HandleAsync(new Dictionary<string, object?> { ["trusted"] = false, ["targetKind"] = "task", ["stageId"] = s5, ["taskName"] = "T1" }, ctx).GetAwaiter().GetResult(), "SSIS_UNTRUSTED_WORKSPACE"),
                "P1-55: ExtensionInspectHandler rejects untrusted workspace");
            check(store.Count == 0 && b5.All(b => b == 0), "P1-55: ExtensionInspectHandler aborts & zeroes stageId on early trust failure");

            // (f) ExtensionApplyHandler early trust failure
            var s6 = StageValidPayload(store, out var b6);
            var extApply = new ExtensionApplyHandler(store, loader);
            check(ThrowsRequestCode(() => extApply.HandleAsync(new Dictionary<string, object?> { ["trusted"] = false, ["targetKind"] = "task", ["stageId"] = s6, ["taskName"] = "T1", ["updates"] = new List<object?>() }, ctx).GetAwaiter().GetResult(), "SSIS_UNTRUSTED_WORKSPACE"),
                "P1-55: ExtensionApplyHandler rejects untrusted workspace");
            check(store.Count == 0 && b6.All(b => b == 0), "P1-55: ExtensionApplyHandler aborts & zeroes stageId on early trust failure");
        }

        // 2. ExtensionReflectionCore: EncryptAllWithPassword root <EncryptedData> invokes ManagedDTS BEFORE XML lookup AND disposes Package!
        var encryptAllXml = "<EncryptedData xmlns=\"http://www.w3.org/2001/04/xmlenc#\"><CipherData><CipherValue>abc</CipherValue></CipherData></EncryptedData>";
        check(ThrowsRequestCode(() => ExtensionReflectionCore.Inspect(
            runtimeLoader: null,
            packageXml: encryptAllXml,
            packagePassword: "pw",
            targetBand: "16.0",
            targetKind: "task",
            taskId: null,
            taskRefId: null,
            taskName: "SecretTask",
            componentId: null,
            componentName: null), "SSIS_RUNTIME_MISSING"),
            "P1-55: ExtensionReflectionCore.Inspect returns SSIS_RUNTIME_MISSING (not NOT_FOUND) on EncryptAllWithPassword when ManagedDTS unavailable");

        // Test ManagedDTS path with disposable mock Package for Inspect + Apply on EncryptAllWithPassword!
        var mockDtsAsm = BuildDisposableMockManagedDtsAssembly(out var disposeCounterProp);
        var mockLoader = new RuntimeAssemblyLoader(new SingleMockLocator(mockDtsAsm));
        var beforeInspectDisposals = (int)disposeCounterProp.GetValue(null)!;
        var inspected = ExtensionReflectionCore.Inspect(
            runtimeLoader: mockLoader,
            packageXml: encryptAllXml,
            packagePassword: "secret-password",
            targetBand: "16.0",
            targetKind: "task",
            taskId: null,
            taskRefId: null,
            taskName: "SecretTask",
            componentId: null,
            componentName: null);
        var afterInspectDisposals = (int)disposeCounterProp.GetValue(null)!;
        check(inspected["ok"] is true && (string?)inspected["reflectionMode"] == "managedDts",
            "P1-55: ExtensionReflectionCore.Inspect decrypts EncryptAllWithPassword via ManagedDTS before XML lookup");
        check(afterInspectDisposals == beforeInspectDisposals + 1,
            $"P1-55: ExtensionReflectionCore.Inspect disposes ManagedDTS Package COM wrapper (disposals {beforeInspectDisposals} -> {afterInspectDisposals})");

        var applied = ExtensionReflectionCore.ApplyAndValidate(
            runtimeLoader: mockLoader,
            packageXml: encryptAllXml,
            packagePassword: "secret-password",
            targetBand: "16.0",
            targetKind: "task",
            taskId: null,
            taskRefId: null,
            taskName: "SecretTask",
            componentId: null,
            componentName: null,
            updates: new[] { new ExtensionPropertyUpdate("QueryText", "SELECT 2", isSensitive: false) });
        var afterApplyDisposals = (int)disposeCounterProp.GetValue(null)!;
        check(applied["ok"] is true && applied["changed"] is true,
            "P1-55: ExtensionReflectionCore.ApplyAndValidate updates EncryptAllWithPassword package via ManagedDTS");
        check(afterApplyDisposals == afterInspectDisposals + 1,
            $"P1-55: ExtensionReflectionCore.ApplyAndValidate disposes ManagedDTS Package COM wrapper (disposals {afterInspectDisposals} -> {afterApplyDisposals})");

        // 2b. P0-06: ExtensionReflectionCore.ApplyAndValidate re-validates RemoteHostPolicyGuard AFTER applying updates and BEFORE Validate()!
        var allowedTempRoot = Path.Combine(Path.GetTempPath(), "varia-p006-apply-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(allowedTempRoot);
        try
        {
            MockFileSystemTaskHost.InitialSourcePath = Path.Combine(allowedTempRoot, "safe.txt");
            MockFileSystemTaskHost.ValidateCalls = 0;
            var applyPolicy = new RemoteHostPolicyOptions(
                remoteHostPolicyActive: true,
                allowedRoots: new[] { allowedTempRoot },
                allowPrivateTargets: false,
                allowExecuteProcess: false);

            var blockedPostUpdate = ThrowsRequestCode(() => ExtensionReflectionCore.ApplyAndValidate(
                runtimeLoader: mockLoader,
                packageXml: encryptAllXml,
                packagePassword: "secret-password",
                targetBand: "16.0",
                targetKind: "task",
                taskId: null,
                taskRefId: null,
                taskName: "SafeFsTask",
                componentId: null,
                componentName: null,
                updates: new[] { new ExtensionPropertyUpdate("Source", @"C:\Windows\System32\drivers\etc\hosts", isSensitive: false) },
                remotePolicy: applyPolicy), "POLICY_PATH_DENIED");
            check(blockedPostUpdate && MockFileSystemTaskHost.ValidateCalls == 0,
                $"P0-06: ExtensionReflectionCore.ApplyAndValidate blocks out-of-root FileSystemTask update BEFORE Validate() runs (ValidateCalls={MockFileSystemTaskHost.ValidateCalls})");
        }
        finally
        {
            MockFileSystemTaskHost.InitialSourcePath = string.Empty;
            try { Directory.Delete(allowedTempRoot, recursive: true); } catch { }
        }

        // 3. WinFormsOpenRequest carries PackagePassword!
        var wfReq = new WinFormsOpenRequest("s1", "task", "16.0", "<DTS:Executable />", "t1", null, null, null, null, "unlock-pw");
        check(wfReq.PackagePassword == "unlock-pw", "P1-55: WinFormsOpenRequest preserves packagePassword for ManagedDtsPackageLoader");
    }

    private static void CheckP225TileEncoderOversizedDropRecovery(Action<bool, string> check)
    {
        var encoder = new RemoteWinFormsTileEncoder();
        long seq = 0;

        // First establish a baseline frame (all white 128x128).
        using var bmp1 = new Bitmap(128, 128, System.Drawing.Imaging.PixelFormat.Format32bppArgb);
        using (var g = Graphics.FromImage(bmp1)) g.Clear(Color.White);
        var ev1 = encoder.EncodeFrameEvents(bmp1, "sess-drop", ref seq, 96, 0, 0, forceFullFrame: true, tileSize: 64);
        check(ev1.Count >= 1, "P2-25: Initial frame encoded cleanly");

        // Now paint high-entropy noise in top-left quadrant and encode with tight maxEventBytes so the tile MUST be dropped!
        using var bmp2 = new Bitmap(128, 128, System.Drawing.Imaging.PixelFormat.Format32bppArgb);
        using (var g = Graphics.FromImage(bmp2)) g.Clear(Color.White);
        var rng = new Random(99);
        for (var y = 0; y < 64; y++)
            for (var x = 0; x < 64; x++)
                bmp2.SetPixel(x, y, Color.FromArgb(255, rng.Next(256), rng.Next(256), rng.Next(256)));

        // Tight budget (600 bytes) forces even the 32x32 fallback noise tile to be dropped while RestoreRectPixels preserves bmp1's baseline.
        var evDropped = encoder.EncodeFrameEvents(bmp2, "sess-drop", ref seq, 96, 0, 0, forceFullFrame: false, tileSize: 64, maxEventBytes: 600);
        check(evDropped.Count == 0,
            $"P2-25: Tight maxEventBytes drops oversized noise tile instead of emitting oversized frame (events={evDropped.Count})");

        // Re-encoding the IDENTICAL bmp2 with normal budget MUST still emit the previously dropped quadrant as dirty!
        var evRecovered = encoder.EncodeFrameEvents(bmp2, "sess-drop", ref seq, 96, 0, 0, forceFullFrame: false, tileSize: 64);
        check(evRecovered.Count >= 1,
            $"P2-25: RestoreRectPixels preserves previousPixels on dropped tile so identical next frame recovers the dirty quadrant (events={evRecovered.Count})");

        // Encoding the identical bmp2 a third time (now transmitted) emits 0 dirty tiles.
        var evClean = encoder.EncodeFrameEvents(bmp2, "sess-drop", ref seq, 96, 0, 0, forceFullFrame: false, tileSize: 64);
        check(evClean.Count == 0, "P2-25: Reused int[] pixel buffers detect zero changes once recovered tile has been transmitted");
    }

    private static bool ThrowsRequestCode(Action act, string expectedCode)
    {
        try
        {
            act();
            return false;
        }
        catch (RequestException ex)
        {
            return string.Equals(ex.Code, expectedCode, StringComparison.Ordinal);
        }
    }

    private sealed class FakeManagedPackage
    {
        public object[] Executables { get; set; } = Array.Empty<object>();
        public object[] EventHandlers { get; set; } = Array.Empty<object>();
        public object[] Connections { get; set; } = Array.Empty<object>();
    }

    private sealed class FakeEventHandler
    {
        public object[] Executables { get; set; } = Array.Empty<object>();
        public object[] EventHandlers { get; set; } = Array.Empty<object>();
    }

    private sealed class FakeExecutable
    {
        public string? CreationName { get; set; }
        public object? InnerObject { get; set; }
        public object[] Executables { get; set; } = Array.Empty<object>();
        public object[] EventHandlers { get; set; } = Array.Empty<object>();
    }

    private sealed class FakeFileSystemInner
    {
        public string? Source { get; set; }
        public string? Destination { get; set; }
    }

    private sealed class EmptyDtsLocator : IManagedDtsLocator
    {
        public IReadOnlyList<ManagedDtsBandInfo> ProbeBands() => Array.Empty<ManagedDtsBandInfo>();
        public Assembly LoadBand(string band) => throw new FileNotFoundException("Not installed");
    }

    private sealed class SingleMockLocator : IManagedDtsLocator
    {
        private readonly Assembly asm;
        public SingleMockLocator(Assembly asm) => this.asm = asm;
        public IReadOnlyList<ManagedDtsBandInfo> ProbeBands() => new[] { new ManagedDtsBandInfo("16.0", "SQL Server 2022", "16.0.0.0", true, "mock") };
        public Assembly LoadBand(string band) => asm;
    }

    private sealed class NoopWindowFocus : IWin32WindowFocus
    {
        public bool IsValidWindow(IntPtr hwnd) => false;
        public bool IsForegroundWindow(IntPtr hwnd) => false;
        public bool BringToFront(IntPtr hwnd) => false;
        public void RequestClose(IntPtr hwnd) { }
        public IntPtr FindVisibleThreadWindow(uint nativeThreadId, IntPtr excludeHwnd) => IntPtr.Zero;
        public IntPtr ResolveActivePopup(IntPtr hwnd) => hwnd;
    }

    private sealed class AlwaysInteractiveDesktopProbe : IInteractiveDesktopProbe
    {
        public InteractiveDesktopStatus Probe() => new(true, 1, false, false, "Default", null);
    }

    private sealed class P138MockCol
    {
        public P138MockCol(string name, int lineageId, string dataType)
        {
            Name = name;
            LineageID = lineageId;
            DataType = dataType;
        }
        public string Name { get; }
        public int LineageID { get; }
        public string DataType { get; }
    }

    private sealed class P138MockInput
    {
        public P138MockInput(int buffer, P138MockCol[] cols)
        {
            Buffer = buffer;
            VirtualInput = new P138MockVirtualInput(cols);
        }
        public int Buffer { get; }
        public P138MockVirtualInput VirtualInput { get; }
        public P138MockVirtualInput GetVirtualInput() => VirtualInput;
    }

    private sealed class P138MockVirtualInput
    {
        public P138MockVirtualInput(P138MockCol[] cols) => VirtualInputColumnCollection = cols;
        public P138MockCol[] VirtualInputColumnCollection { get; }
    }

    private sealed class P138MockCustomProp
    {
        public P138MockCustomProp(string name, object value) { Name = name; Value = value; }
        public string Name { get; }
        public object Value { get; }
    }

    private sealed class P138MockMeta
    {
        public P138MockMeta(string viewerId, int bufferId, P138MockCol[] cols)
        {
            CustomPropertyCollection = new[] { new P138MockCustomProp("TapViewerId", viewerId) };
            InputCollection = new[] { new P138MockInput(bufferId, cols) };
        }
        public P138MockCustomProp[] CustomPropertyCollection { get; }
        public P138MockInput[] InputCollection { get; }
    }

    private sealed class P138MockBufferManager
    {
        private readonly int expectedBuffer;
        private readonly int expectedLineage;
        private readonly int colIdx;
        public P138MockBufferManager(int expectedBuffer, int expectedLineage, int colIdx)
        {
            this.expectedBuffer = expectedBuffer;
            this.expectedLineage = expectedLineage;
            this.colIdx = colIdx;
        }
        public int FindColumnByLineageID(int bufferId, int lineageId) =>
            bufferId == expectedBuffer && lineageId == expectedLineage ? colIdx : -1;
    }

    public sealed class P138CountedBuffer
    {
        private readonly object?[][] rows;
        private int cursor = -1;
        public P138CountedBuffer(object?[][] rows, bool endOfRowset)
        {
            this.rows = rows;
            EndOfRowset = endOfRowset;
        }
        public int NextRowCallCount { get; private set; }
        public int RowCountReadCount { get; private set; }
        public bool EndOfRowset { get; }
        public int RowCount
        {
            get
            {
                RowCountReadCount++;
                return rows.Length;
            }
        }
        public bool NextRow()
        {
            NextRowCallCount++;
            cursor++;
            return cursor < rows.Length;
        }
        public bool IsNull(int colIndex) => rows[cursor][colIndex] is null;
        public object? this[int colIndex] => rows[cursor][colIndex];
    }

    private static Assembly BuildMinimalPipelineHostAssembly()
    {
        var ab = AssemblyBuilder.DefineDynamicAssembly(new AssemblyName("Microsoft.SqlServer.PipelineHost.P138Test"), AssemblyBuilderAccess.Run);
        var mb = ab.DefineDynamicModule("Main");

        var ctEnum = mb.DefineEnum("Microsoft.SqlServer.Dts.Pipeline.ComponentType", TypeAttributes.Public, typeof(int));
        ctEnum.DefineLiteral("Transform", 1);
        var ctEnumType = ctEnum.CreateType()!;

        var attrBuilder = mb.DefineType("Microsoft.SqlServer.Dts.Pipeline.DtsPipelineComponentAttribute", TypeAttributes.Public | TypeAttributes.Class, typeof(Attribute));
        var dnField = attrBuilder.DefineField("_dn", typeof(string), FieldAttributes.Private);
        var ctField = attrBuilder.DefineField("_ct", ctEnumType, FieldAttributes.Private);
        DefineAutoProp(attrBuilder, "DisplayName", typeof(string), dnField);
        DefineAutoProp(attrBuilder, "ComponentType", ctEnumType, ctField);
        attrBuilder.CreateType();

        var pb = mb.DefineType("Microsoft.SqlServer.Dts.Pipeline.PipelineBuffer", TypeAttributes.Public | TypeAttributes.Class);
        var pbType = pb.CreateType()!;

        var comp = mb.DefineType("Microsoft.SqlServer.Dts.Pipeline.PipelineComponent", TypeAttributes.Public | TypeAttributes.Class);
        var mdField = comp.DefineField("_md", typeof(object), FieldAttributes.Private);
        var bmField = comp.DefineField("_bm", typeof(object), FieldAttributes.Private);
        DefineAutoProp(comp, "ComponentMetaData", typeof(object), mdField);
        DefineAutoProp(comp, "BufferManager", typeof(object), bmField);
        DefineEmptyVirtual(comp, "PreExecute", Type.EmptyTypes);
        DefineEmptyVirtual(comp, "ProcessInput", new[] { typeof(int), pbType });
        DefineEmptyVirtual(comp, "PostExecute", Type.EmptyTypes);
        comp.CreateType();

        return ab;
    }

    public sealed class MockInnerTask
    {
        public string QueryText { get; set; } = "SELECT 1";
    }

    public sealed class MockFileSystemInner
    {
        public string Source { get; set; } = string.Empty;
        public string Destination { get; set; } = string.Empty;
    }

    public sealed class MockFileSystemTaskHost
    {
        public static string InitialSourcePath { get; set; } = string.Empty;
        public static int ValidateCalls;

        public MockFileSystemTaskHost()
        {
            InnerObject = new MockFileSystemInner { Source = InitialSourcePath };
        }

        public string Name => "SafeFsTask";
        public string ID => "{BBBB2222-2222-2222-2222-222222222222}";
        public string RefId => "Package\\SafeFsTask";
        public string CreationName => "Microsoft.FileSystemTask";
        public object InnerObject { get; }
        public int Validate(object? connections, object? variables, object? events, object? log)
        {
            Interlocked.Increment(ref ValidateCalls);
            return 0;
        }
    }

    public sealed class MockTaskHost
    {
        public string Name => "SecretTask";
        public string ID => "{AAAA1111-1111-1111-1111-111111111111}";
        public string RefId => "Package\\SecretTask";
        public string CreationName => "Mock.SecretTask";
        public object InnerObject { get; } = new MockInnerTask();
        public int Validate(object? connections, object? variables, object? events, object? log) => 0;
    }

    private static Assembly BuildDisposableMockManagedDtsAssembly(out PropertyInfo disposeCountProp)
    {
        var ab = AssemblyBuilder.DefineDynamicAssembly(new AssemblyName("MockManagedDts.P155Test"), AssemblyBuilderAccess.Run);
        var mb = ab.DefineDynamicModule("Main");

        var eventsIf = mb.DefineType("Microsoft.SqlServer.Dts.Runtime.IDTSEvents", TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract);
        var eventsIfType = eventsIf.CreateType()!;

        var appTb = mb.DefineType("Microsoft.SqlServer.Dts.Runtime.Application", TypeAttributes.Public | TypeAttributes.Class);
        appTb.CreateType();

        var pkgTb = mb.DefineType("Microsoft.SqlServer.Dts.Runtime.Package", TypeAttributes.Public | TypeAttributes.Class, typeof(object), new[] { typeof(IDisposable) });
        var disposeField = pkgTb.DefineField("DisposeCount", typeof(int), FieldAttributes.Public | FieldAttributes.Static);
        var disposeProp = pkgTb.DefineProperty("DisposeCountValue", PropertyAttributes.None, typeof(int), null);
        var disposeGet = pkgTb.DefineMethod("get_DisposeCountValue", MethodAttributes.Public | MethodAttributes.Static, typeof(int), Type.EmptyTypes);
        var dgil = disposeGet.GetILGenerator();
        dgil.Emit(OpCodes.Ldsfld, disposeField);
        dgil.Emit(OpCodes.Ret);
        disposeProp.SetGetMethod(disposeGet);

        var pwField = pkgTb.DefineField("_pw", typeof(string), FieldAttributes.Private);
        DefineAutoProp(pkgTb, "PackagePassword", typeof(string), pwField);

        var execsField = pkgTb.DefineField("_execs", typeof(object[]), FieldAttributes.Private);
        var execsProp = pkgTb.DefineProperty("Executables", PropertyAttributes.None, typeof(object[]), null);
        var execsGet = pkgTb.DefineMethod("get_Executables", MethodAttributes.Public, typeof(object[]), Type.EmptyTypes);
        var egil = execsGet.GetILGenerator();
        egil.Emit(OpCodes.Ldarg_0);
        egil.Emit(OpCodes.Ldfld, execsField);
        egil.Emit(OpCodes.Ret);
        execsProp.SetGetMethod(execsGet);

        var ctor = pkgTb.DefineConstructor(MethodAttributes.Public, CallingConventions.Standard, Type.EmptyTypes);
        var cil = ctor.GetILGenerator();
        cil.Emit(OpCodes.Ldarg_0);
        cil.Emit(OpCodes.Call, typeof(object).GetConstructor(Type.EmptyTypes)!);
        cil.Emit(OpCodes.Ldarg_0);
        cil.Emit(OpCodes.Ldc_I4_2);
        cil.Emit(OpCodes.Newarr, typeof(object));
        cil.Emit(OpCodes.Dup);
        cil.Emit(OpCodes.Ldc_I4_0);
        cil.Emit(OpCodes.Newobj, typeof(MockTaskHost).GetConstructor(Type.EmptyTypes)!);
        cil.Emit(OpCodes.Stelem_Ref);
        cil.Emit(OpCodes.Dup);
        cil.Emit(OpCodes.Ldc_I4_1);
        cil.Emit(OpCodes.Newobj, typeof(MockFileSystemTaskHost).GetConstructor(Type.EmptyTypes)!);
        cil.Emit(OpCodes.Stelem_Ref);
        cil.Emit(OpCodes.Stfld, execsField);
        cil.Emit(OpCodes.Ret);

        var loadM = pkgTb.DefineMethod("LoadFromXML", MethodAttributes.Public, typeof(void), new[] { typeof(string), eventsIfType });
        loadM.GetILGenerator().Emit(OpCodes.Ret);

        var saveM = pkgTb.DefineMethod("SaveToXML", MethodAttributes.Public, typeof(void), new[] { typeof(string).MakeByRefType(), eventsIfType });
        var sil = saveM.GetILGenerator();
        sil.Emit(OpCodes.Ldarg_1);
        sil.Emit(OpCodes.Ldstr, "<EncryptedData>saved</EncryptedData>");
        sil.Emit(OpCodes.Stind_Ref);
        sil.Emit(OpCodes.Ret);

        var dispM = pkgTb.DefineMethod("Dispose", MethodAttributes.Public | MethodAttributes.Virtual, typeof(void), Type.EmptyTypes);
        var dil = dispM.GetILGenerator();
        dil.Emit(OpCodes.Ldsfld, disposeField);
        dil.Emit(OpCodes.Ldc_I4_1);
        dil.Emit(OpCodes.Add);
        dil.Emit(OpCodes.Stsfld, disposeField);
        dil.Emit(OpCodes.Ret);

        var pkgType = pkgTb.CreateType()!;
        disposeCountProp = pkgType.GetProperty("DisposeCountValue", BindingFlags.Public | BindingFlags.Static)!;
        return ab;
    }

    private static void DefineAutoProp(TypeBuilder tb, string name, Type type, FieldBuilder field)
    {
        var prop = tb.DefineProperty(name, PropertyAttributes.None, type, null);
        var getM = tb.DefineMethod("get_" + name, MethodAttributes.Public, type, Type.EmptyTypes);
        var gil = getM.GetILGenerator();
        gil.Emit(OpCodes.Ldarg_0);
        gil.Emit(OpCodes.Ldfld, field);
        gil.Emit(OpCodes.Ret);
        prop.SetGetMethod(getM);

        var setM = tb.DefineMethod("set_" + name, MethodAttributes.Public, typeof(void), new[] { type });
        var sil = setM.GetILGenerator();
        sil.Emit(OpCodes.Ldarg_0);
        sil.Emit(OpCodes.Ldarg_1);
        sil.Emit(OpCodes.Stfld, field);
        sil.Emit(OpCodes.Ret);
        prop.SetSetMethod(setM);
    }

    private static void DefineEmptyVirtual(TypeBuilder tb, string name, Type[] paramTypes)
    {
        var m = tb.DefineMethod(name, MethodAttributes.Public | MethodAttributes.Virtual | MethodAttributes.NewSlot | MethodAttributes.HideBySig, typeof(void), paramTypes);
        m.GetILGenerator().Emit(OpCodes.Ret);
    }
}
