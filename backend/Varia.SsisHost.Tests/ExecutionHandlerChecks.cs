using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Reflection.Emit;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Xml;
using Varia.SsisHost.Execution;
using Varia.SsisHost.Handlers;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;

namespace Varia.SsisHost.Tests;

internal static class ExecutionHandlerChecks
{
    private const string SamplePackageXml = @"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts""
  DTS:ExecutableType=""Microsoft.Package""
  DTS:ObjectName=""DailyWarehouseLoad""
  DTS:DTSID=""{11111111-1111-1111-1111-111111111111}""
  DTS:refId=""Package""
  DTS:ProtectionLevel=""0"">
  <DTS:Variables>
    <DTS:Variable DTS:Namespace=""User"" DTS:ObjectName=""BatchDate"" DTS:DTSID=""{AAAA0001-0000-0000-0000-000000000001}"">
      <DTS:VariableValue DTS:DataType=""8"">2026-12-05</DTS:VariableValue>
    </DTS:Variable>
    <DTS:Variable DTS:Namespace=""User"" DTS:ObjectName=""StagingRowCount"" DTS:DTSID=""{AAAA0002-0000-0000-0000-000000000002}"">
      <DTS:VariableValue DTS:DataType=""3"">0</DTS:VariableValue>
    </DTS:Variable>
  </DTS:Variables>
  <DTS:PackageParameters>
    <DTS:PackageParameter DTS:ObjectName=""TargetEnv"" DTS:DataType=""8"">
      <DTS:Property DTS:Name=""ParameterValue"">Staging</DTS:Property>
    </DTS:PackageParameter>
  </DTS:PackageParameters>
  <DTS:ConnectionManagers>
    <DTS:ConnectionManager DTS:ObjectName=""Stage_SQL"" DTS:DTSID=""{CCCC0001-0000-0000-0000-000000000001}"">
      <DTS:ObjectData>
        <DTS:ConnectionManager DTS:ConnectionString=""Data Source=localhost;Initial Catalog=RetailStage;Integrated Security=SSPI;"" />
      </DTS:ObjectData>
    </DTS:ConnectionManager>
  </DTS:ConnectionManagers>
  <DTS:Executables>
    <DTS:Executable DTS:ExecutableType=""Microsoft.ExecuteSQLTask"" DTS:ObjectName=""Truncate Stage"" DTS:DTSID=""{22222222-2222-2222-2222-222222222221}"" DTS:refId=""Package\Truncate Stage"" />
    <DTS:Executable DTS:ExecutableType=""STOCK:SEQUENCE"" DTS:ObjectName=""ETL Sequence"" DTS:DTSID=""{22222222-2222-2222-2222-222222222222}"" DTS:refId=""Package\ETL Sequence"">
      <DTS:Executables>
        <DTS:Executable DTS:ExecutableType=""Microsoft.Pipeline"" DTS:ObjectName=""Load FactSales"" DTS:DTSID=""{22222222-2222-2222-2222-222222222223}"" DTS:refId=""Package\ETL Sequence\Load FactSales"" />
        <DTS:Executable DTS:ExecutableType=""Microsoft.ExecuteSQLTask"" DTS:ObjectName=""Rebuild Indexes"" DTS:DTSID=""{22222222-2222-2222-2222-222222222224}"" DTS:refId=""Package\ETL Sequence\Rebuild Indexes"" />
      </DTS:Executables>
    </DTS:Executable>
    <DTS:Executable DTS:ExecutableType=""Microsoft.ScriptTask"" DTS:ObjectName=""Archive Batch"" DTS:DTSID=""{22222222-2222-2222-2222-222222222225}"" DTS:refId=""Package\Archive Batch"" />
  </DTS:Executables>
</DTS:Executable>";

    public static void Run(Action<bool, string> check, Action<Action, string> checkThrows)
    {
        CheckDispatcherRegistration(check);
        CheckSubsetMutationPreservesVariablesConnectionsAndAncestors(check, checkThrows);
        CheckSingleContainerAndFullExecutionWithEvents(check);
        CheckSkippedControlFlowNodes(check);
        CheckPauseAtStartGateAndPids(check);
        CheckCancelStopsPausedAndRunningExecution(check);
        CheckBoundedEventQueueUnderBurst(check);
        CheckTrustEncryptionAndStageStoreZeroPlaintextTempFiles(check, checkThrows);
        CheckEventsBridgeOnErrorCumulativeRowsAndRunningScriptProxyPid(check);
        CheckRuntimeSubsetReenablesDisabledAncestorsAndUsesReferenceEquality(check);
        CheckProjectOpenUsesReadAccessMode(check);
        CheckVariableAndParameterOverridesAndSensitiveExclusion(check, checkThrows);
        CheckOptionalLiveWindowsSsisExecution(check);
    }

    private static void CheckDispatcherRegistration(Action<bool, string> check)
    {
        using var dispatcher = new SsisHostDispatcher(new MockExecDtsLocator(null));
        check(dispatcher.Methods.Contains(ExecutionRunHandler.MethodName), "Dispatcher registers ssisHost.exec.run");
        check(dispatcher.Methods.Contains(ExecutionResumeHandler.MethodName), "Dispatcher registers ssisHost.exec.resume");
        check(dispatcher.Methods.Contains(ExecutionStopHandler.MethodName), "Dispatcher registers ssisHost.exec.stop");
        check(dispatcher.IsSensitiveRequest(ExecutionRunHandler.MethodName), "ssisHost.exec.run is marked SensitiveRequest");
        check(SsisHostDispatcher.SensitiveMethods.Contains(ExecutionRunHandler.MethodName), "SensitiveMethods contains ssisHost.exec.run");
        check(!dispatcher.IsSensitiveResponse(ExecutionRunHandler.MethodName), "ssisHost.exec.run is not SensitiveResponse");
        check(!dispatcher.IsSensitiveRequest(ExecutionResumeHandler.MethodName), "ssisHost.exec.resume is not SensitiveRequest");
        check(!dispatcher.IsSensitiveRequest(ExecutionStopHandler.MethodName), "ssisHost.exec.stop is not SensitiveRequest");
    }

    private static void CheckSubsetMutationPreservesVariablesConnectionsAndAncestors(
        Action<bool, string> check,
        Action<Action, string> checkThrows)
    {
        // Select ONLY the nested child "Load FactSales" inside "ETL Sequence".
        var mutated = SubsetPackageMutator.MutateForSubset(
            SamplePackageXml,
            new[] { "{22222222-2222-2222-2222-222222222223}" });

        check(mutated.SelectedExecutableIds.Count == 1, "Subset mutation matched 1 selected executable");
        check(mutated.SkippedExecutableIds.Count == 3, $"Subset mutation disabled 3 unselected siblings (got {mutated.SkippedExecutableIds.Count})");

        var doc = new XmlDocument { XmlResolver = null };
        doc.LoadXml(mutated.EffectiveXml);
        var nsmgr = new XmlNamespaceManager(doc.NameTable);
        nsmgr.AddNamespace("DTS", "www.microsoft.com/SqlServer/Dts");

        // Variables, PackageParameters, and ConnectionManagers MUST all be preserved untouched!
        check(doc.SelectNodes("//DTS:Variable", nsmgr)?.Count == 2, "Subset mutation preserves all package variables");
        check(doc.SelectNodes("//DTS:PackageParameter", nsmgr)?.Count == 1, "Subset mutation preserves package parameters");
        check(doc.SelectNodes("//DTS:ConnectionManager[@DTS:ObjectName='Stage_SQL']", nsmgr)?.Count == 1, "Subset mutation preserves connection managers");

        // Ancestor container ("ETL Sequence") and selected child ("Load FactSales") MUST stay enabled!
        var seq = (XmlElement?)doc.SelectSingleNode("//DTS:Executable[@DTS:ObjectName='ETL Sequence']", nsmgr);
        var load = (XmlElement?)doc.SelectSingleNode("//DTS:Executable[@DTS:ObjectName='Load FactSales']", nsmgr);
        var trunc = (XmlElement?)doc.SelectSingleNode("//DTS:Executable[@DTS:ObjectName='Truncate Stage']", nsmgr);
        var rebuild = (XmlElement?)doc.SelectSingleNode("//DTS:Executable[@DTS:ObjectName='Rebuild Indexes']", nsmgr);
        var archive = (XmlElement?)doc.SelectSingleNode("//DTS:Executable[@DTS:ObjectName='Archive Batch']", nsmgr);

        check(seq is not null && seq.GetAttribute("Disabled", "www.microsoft.com/SqlServer/Dts") != "True", "Ancestor container 'ETL Sequence' remains enabled");
        check(load is not null && load.GetAttribute("Disabled", "www.microsoft.com/SqlServer/Dts") != "True", "Selected task 'Load FactSales' remains enabled");
        check(trunc?.GetAttribute("Disabled", "www.microsoft.com/SqlServer/Dts") == "True", "Unselected sibling 'Truncate Stage' is disabled in memory");
        check(rebuild?.GetAttribute("Disabled", "www.microsoft.com/SqlServer/Dts") == "True", "Unselected sibling 'Rebuild Indexes' is disabled in memory");
        check(archive?.GetAttribute("Disabled", "www.microsoft.com/SqlServer/Dts") == "True", "Unselected sibling 'Archive Batch' is disabled in memory");

        // Selecting a container keeps all its descendants enabled.
        var containerSubset = SubsetPackageMutator.MutateForSubset(SamplePackageXml, new[] { "ETL Sequence" });
        check(containerSubset.SkippedExecutableIds.Count == 2, "Selecting container keeps its descendants enabled and skips 2 outer siblings");

        // Selecting an unknown ID fails cleanly with NOT_FOUND.
        checkThrows(() => SubsetPackageMutator.MutateForSubset(SamplePackageXml, new[] { "{99999999-9999-9999-9999-999999999999}" }), "Unknown subset executable throws NOT_FOUND");
    }

    private static void CheckSingleContainerAndFullExecutionWithEvents(Action<bool, string> check)
    {
        var mockDts = typeof(MockManagedDtsNamespaceMarker).Assembly;
        // Build a synthetic ManagedDTS assembly using Reflection.Emit with real Microsoft.SqlServer.Dts.Runtime.* names!
        var syntheticDts = SyntheticManagedDtsBuilder.BuildAssembly();
        var loader = new RuntimeAssemblyLoader(new MockExecDtsLocator(syntheticDts));
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.ExecAdapters");
        using var store = new StageStore();
        using var registry = new ExecutionRegistry();
        var runHandler = new ExecutionRunHandler(store, loader, emitter, registry);

        // 1. Full package execution with live IDTSEvents + Data Flow OnPipelineRowsSent row counts.
        var events = new ConcurrentQueue<Dictionary<string, object?>>();
        using (var ctx = new RequestContext(1, ExecutionRunHandler.MethodName, 10_000, sendEvent: (_, val, _) =>
        {
            if (val is Dictionary<string, object?> map) events.Enqueue(map);
        }))
        {
            var res = (Dictionary<string, object?>)runHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["trusted"] = true,
                ["runId"] = "run-full-1",
                ["kind"] = "package",
                ["scope"] = "package",
                ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(SamplePackageXml)),
                ["targetBand"] = "16.0"
            }, ctx).GetAwaiter().GetResult();

            check((bool?)res["ok"] == true && (string?)res["status"] == "succeeded", "Full package execution succeeded via TypeBuilder IDTSEvents proxy");
            check((long?)res["warningCount"] >= 1, "Captured OnWarning event from mock ManagedDTS");
            check(events.Any(e => (string?)e["type"] == "execution.started"), "Emitted execution.started event");
            check(events.Any(e => (string?)e["type"] == "execution.nodeStatus"), "Emitted execution.nodeStatus events");
            check(events.Any(e => (string?)e["type"] == "execution.rowCounts"), "Emitted execution.rowCounts from OnPipelineRowsSent");
            check(events.Any(e => (string?)e["type"] == "execution.log"), "Emitted execution.log entries");
        }

        // 2. Single container execution ("ETL Sequence").
        var containerEvents = new ConcurrentQueue<Dictionary<string, object?>>();
        using (var ctx = new RequestContext(2, ExecutionRunHandler.MethodName, 10_000, sendEvent: (_, val, _) =>
        {
            if (val is Dictionary<string, object?> map) containerEvents.Enqueue(map);
        }))
        {
            var res = (Dictionary<string, object?>)runHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["trusted"] = true,
                ["runId"] = "run-container-1",
                ["scope"] = "container",
                ["targetExecutableId"] = "{22222222-2222-2222-2222-222222222222}",
                ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(SamplePackageXml.Replace(
                    "DTS:ObjectName=\"Rebuild Indexes\"", "DTS:ObjectName=\"Rebuild Indexes\" DTS:Disabled=\"True\""))),
                ["targetBand"] = "16.0"
            }, ctx).GetAwaiter().GetResult();

            check((bool?)res["ok"] == true && (string?)res["status"] == "succeeded", "Single container execution succeeded");
            var executedContainer = containerEvents.Any(e =>
                (string?)e["type"] == "execution.log"
                && e["entries"] is List<object?> list
                && list.OfType<Dictionary<string, object?>>().Any(l => ((string?)l["message"] ?? "").Contains("ETL Sequence")));
            check(executedContainer, "Single container execution ran target container 'ETL Sequence'");
            var skipped = SkippedIds(containerEvents);
            check(skipped.SequenceEqual(new[] { "{22222222-2222-2222-2222-222222222224}" }),
                "ManagedDTS run reports the disabled child as skipped without touching out-of-scope siblings");
        }

        _ = mockDts;
    }

    private static List<string?> SkippedIds(IEnumerable<Dictionary<string, object?>> events) =>
        events.Where(e => (string?)e["type"] == "execution.nodeStatus")
            .SelectMany(e => ((List<object?>)e["updates"]!).OfType<Dictionary<string, object?>>())
            .Where(u => (string?)u["status"] == "skipped")
            .Select(u => (string?)u["executableId"]).ToList();

    private static void CheckSkippedControlFlowNodes(Action<bool, string> check)
    {
        var emitted = new List<Dictionary<string, object?>>();
        using var batcher = new ExecutionEventBatcher("run-unvisited", (payload, _) =>
        {
            if (payload is Dictionary<string, object?> update) emitted.Add(update);
        }, flushIntervalMs: 0);
        var nested = new MockComEqualExecutable { ID = "seq", Name = "Sequence" };
        nested.Executables.Add(new MockComEqualExecutable { ID = "ran", Name = "Task" });
        nested.Executables.Add(new MockComEqualExecutable { ID = "untaken", Name = "Task" });
        nested.Executables.Add(new MockComEqualExecutable { ID = "subset", Name = "Other" });
        var package = new MockComEqualExecutable { Executables = { nested } };
        batcher.EnqueueNodeStatus("subset", "subset", null, "skipped");
        batcher.ReportSkippedExecutables(package);
        batcher.Flush(essential: true);
        check(SkippedIds(emitted).SequenceEqual(new[] { "subset" }),
            "Missing execution callbacks do not mark every task skipped");
        batcher.EnqueueNodeStatus("seq", null, "Sequence", "running");
        batcher.EnqueueNodeStatus("ran", null, "Task", "failed");
        batcher.Flush(essential: true);
        batcher.ReportSkippedExecutables(package);
        batcher.FlushFinal();
        check(SkippedIds(emitted).SequenceEqual(new[] { "subset", "untaken" }),
            "Only untaken branches are added after a flush, even with a failed same-name task and explicit subset skips");
    }

    private static void CheckPauseAtStartGateAndPids(Action<bool, string> check)
    {
        var syntheticDts = SyntheticManagedDtsBuilder.BuildAssembly();
        var loader = new RuntimeAssemblyLoader(new MockExecDtsLocator(syntheticDts));
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.PauseAdapters");
        using var store = new StageStore();
        using var registry = new ExecutionRegistry();
        const int simulatedProxyPid = 43210;
        var runHandler = new ExecutionRunHandler(store, loader, emitter, registry, scriptProxyPidProbe: () => simulatedProxyPid);
        var resumeHandler = new ExecutionResumeHandler(registry);

        var pausedSeen = new ManualResetEventSlim(false);
        Dictionary<string, object?>? pausedEvent = null;
        var resumedSeen = new ManualResetEventSlim(false);

        using var ctx = new RequestContext(10, ExecutionRunHandler.MethodName, 0, sendEvent: (_, val, _) =>
        {
            if (val is not Dictionary<string, object?> map) return;
            var type = (string?)map["type"];
            if (type == "execution.paused")
            {
                pausedEvent = map;
                pausedSeen.Set();
            }
            else if (type == "execution.resumed")
            {
                resumedSeen.Set();
            }
        });

        var runTask = runHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["trusted"] = true,
            ["runId"] = "run-pause-1",
            ["scope"] = "package",
            ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(SamplePackageXml)),
            ["targetBand"] = "16.0",
            ["pauseAtStart"] = true
        }, ctx);

        check(pausedSeen.Wait(TimeSpan.FromSeconds(5)), "Pause-at-Start emitted execution.paused event");
        check(!runTask.IsCompleted, "Execution remains blocked at Pause-at-Start gate until resume");
        check(pausedEvent is not null && (long?)pausedEvent["ssisHostPid"] == System.Diagnostics.Process.GetCurrentProcess().Id, "Paused event surfaced Varia.SsisHost PID");
        check(pausedEvent is not null && (long?)pausedEvent["scriptProxyPid"] == simulatedProxyPid, "Paused event surfaced .NET Script Proxy PID");

        using (var resumeCtx = new RequestContext(11, ExecutionResumeHandler.MethodName, 5000))
        {
            var resumeRes = (Dictionary<string, object?>)resumeHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["runId"] = "run-pause-1"
            }, resumeCtx).GetAwaiter().GetResult();
            check((bool?)resumeRes["resumed"] == true && (bool?)resumeRes["found"] == true, "ssisHost.exec.resume released paused run");
        }

        check(resumedSeen.Wait(TimeSpan.FromSeconds(5)), "Execution emitted execution.resumed event");
        var finalRes = (Dictionary<string, object?>)runTask.GetAwaiter().GetResult();
        check((bool?)finalRes["ok"] == true && (string?)finalRes["status"] == "succeeded", "Execution completed cleanly after resume");
        check((long?)finalRes["scriptProxyPid"] == simulatedProxyPid, "Final outcome preserved scriptProxyPid");
    }

    private static void CheckCancelStopsPausedAndRunningExecution(Action<bool, string> check)
    {
        var syntheticDts = SyntheticManagedDtsBuilder.BuildAssembly();
        var loader = new RuntimeAssemblyLoader(new MockExecDtsLocator(syntheticDts));
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.CancelAdapters");
        using var store = new StageStore();
        using var registry = new ExecutionRegistry();
        var runHandler = new ExecutionRunHandler(store, loader, emitter, registry);
        var stopHandler = new ExecutionStopHandler(registry);

        // 1. CANCEL frame cancels a paused execution cleanly before running any task.
        var pausedSeen = new ManualResetEventSlim(false);
        using (var ctx = new RequestContext(20, ExecutionRunHandler.MethodName, 0, sendEvent: (_, val, _) =>
        {
            if (val is Dictionary<string, object?> map && (string?)map["type"] == "execution.paused")
                pausedSeen.Set();
        }))
        {
            var runTask = runHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["trusted"] = true,
                ["runId"] = "run-cancel-paused",
                ["scope"] = "package",
                ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(SamplePackageXml)),
                ["targetBand"] = "16.0",
                ["pauseAtStart"] = true
            }, ctx);

            check(pausedSeen.Wait(TimeSpan.FromSeconds(5)), "Paused execution reached gate before CANCEL");
            ctx.Cancel(CancelReason.User);
            check(runTask.Wait(TimeSpan.FromSeconds(5)), "CANCEL frame unblocked paused execution promptly");
            var res = (Dictionary<string, object?>)runTask.GetAwaiter().GetResult();
            check((string?)res["status"] == "cancelled" && (bool?)res["ok"] == false, "Cancelled paused execution returned status='cancelled'");
        }

        // 2. ssisHost.exec.stop cancels a running execution via OnQueryCancel() == true.
        var startedRunning = new ManualResetEventSlim(false);
        var slowXml = SamplePackageXml.Replace("DailyWarehouseLoad", "SlowLoopPackage");
        using (var ctx = new RequestContext(21, ExecutionRunHandler.MethodName, 0, sendEvent: (_, val, _) =>
        {
            if (val is Dictionary<string, object?> map && (string?)map["type"] == "execution.nodeStatus")
                startedRunning.Set();
        }))
        {
            var runTask = runHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["trusted"] = true,
                ["runId"] = "run-cancel-active",
                ["scope"] = "package",
                ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(slowXml)),
                ["targetBand"] = "16.0"
            }, ctx);

            check(startedRunning.Wait(TimeSpan.FromSeconds(5)), "Slow running execution entered OnPreExecute");
            using (var stopCtx = new RequestContext(22, ExecutionStopHandler.MethodName, 5000))
            {
                var stopRes = (Dictionary<string, object?>)stopHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["runId"] = "run-cancel-active"
                }, stopCtx).GetAwaiter().GetResult();
                check((bool?)stopRes["stopped"] == true, "ssisHost.exec.stop signalled cancellation");
            }

            check(runTask.Wait(TimeSpan.FromSeconds(5)), "Running execution exited cleanly after OnQueryCancel() == true");
            var res = (Dictionary<string, object?>)runTask.GetAwaiter().GetResult();
            check((string?)res["status"] == "cancelled", $"Stopped running execution returned status='cancelled' (got '{res["status"]}')");
        }
    }

    private static void CheckBoundedEventQueueUnderBurst(Action<bool, string> check)
    {
        var emitted = new List<Dictionary<string, object?>>();
        // Disable timer so we can burst 1,500 items synchronously into a max-64 queue and verify bounded behavior.
        using var batcher = new ExecutionEventBatcher(
            "run-burst",
            (payload, _) =>
            {
                if (payload is Dictionary<string, object?> map)
                {
                    lock (emitted) emitted.Add(map);
                }
            },
            secretsToScrub: new[] { "UltraSecretPwd99!" },
            maxQueueItems: 64,
            maxBatchLogs: 32,
            flushIntervalMs: 0);

        for (var i = 1; i <= 500; i++)
        {
            batcher.EnqueueRowCount("path-1", "Source -> Dest", "OLE DB Source", "OLE DB Dest", i * 1000L, active: i < 500);
        }
        for (var i = 0; i < 300; i++)
        {
            // Fill past queue bound without flushing automatically (use flushIntervalMs=0 and enqueue faster than drain; Note: EnqueueLog auto-flushes at maxBatchLogs=32).
            batcher.EnqueueLog("info", "Pipeline", $"Burst message {i} Password=UltraSecretPwd99!");
        }
        batcher.EnqueueLog("error", "Pipeline", "Critical error with UltraSecretPwd99!");
        batcher.EnqueueNodeStatus("node-1", "Package\\Task1", "Task1", "succeeded", 42);
        batcher.FlushFinal();

        // Also explicitly verify bounded queue overflow when emit blocks or maxBatchLogs > maxQueueItems:
        var overflowEmitted = new List<Dictionary<string, object?>>();
        using (var smallBatcher = new ExecutionEventBatcher(
            "run-overflow",
            (p, _) => { if (p is Dictionary<string, object?> m) overflowEmitted.Add(m); },
            maxQueueItems: 16,
            maxBatchLogs: 64,
            flushIntervalMs: 0))
        {
            for (var i = 0; i < 100; i++) smallBatcher.EnqueueLog("info", "Src", $"msg {i}");
            smallBatcher.EnqueueLog("error", "Src", "Must keep error");
            smallBatcher.FlushFinal();
            check(smallBatcher.DroppedCount >= 80, $"Bounded queue dropped burst info messages (dropped={smallBatcher.DroppedCount})");
            var hasError = overflowEmitted.Any(e =>
                (string?)e["type"] == "execution.log"
                && e["entries"] is List<object?> entries
                && entries.OfType<Dictionary<string, object?>>().Any(l => (string?)l["level"] == "error"));
            check(hasError, "High-priority error event preserved under queue overflow");
        }

        var rowEvents = emitted.Where(e => (string?)e["type"] == "execution.rowCounts").ToList();
        check(rowEvents.Count == 1, $"500 rapid row-count updates coalesced into 1 IPC event (got {rowEvents.Count})");
        var lastRowUpdate = ((List<object?>)rowEvents[0]["updates"]!)[0] as Dictionary<string, object?>;
        check((long?)lastRowUpdate?["rows"] == 500_000L, "Coalesced row-count retained exact final value 500,000");

        var leakedSecret = emitted.Any(e =>
            (string?)e["type"] == "execution.log"
            && e["entries"] is List<object?> entries
            && entries.OfType<Dictionary<string, object?>>().Any(l => ((string?)l["message"] ?? "").Contains("UltraSecretPwd99!")));
        check(!leakedSecret, "ExecutionEventBatcher scrubbed secrets from all streamed log events");
    }

    private static void CheckTrustEncryptionAndStageStoreZeroPlaintextTempFiles(
        Action<bool, string> check,
        Action<Action, string> checkThrows)
    {
        var syntheticDts = SyntheticManagedDtsBuilder.BuildAssembly();
        var loader = new RuntimeAssemblyLoader(new MockExecDtsLocator(syntheticDts));
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.SecurityAdapters");
        using var store = new StageStore();
        using var registry = new ExecutionRegistry();
        var runHandler = new ExecutionRunHandler(store, loader, emitter, registry);

        // 1. Untrusted workspace refused with SSIS_UNTRUSTED_WORKSPACE.
        using (var ctx = new RequestContext(30, ExecutionRunHandler.MethodName, 5000))
        {
            try
            {
                runHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["trusted"] = false,
                    ["runId"] = "run-untrusted",
                    ["scope"] = "package",
                    ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(SamplePackageXml))
                }, ctx).GetAwaiter().GetResult();
                check(false, "Untrusted workspace should be refused");
            }
            catch (RequestException ex)
            {
                check(ex.Code == "SSIS_UNTRUSTED_WORKSPACE", $"Untrusted execution returned {ex.Code}");
            }
        }

        // 2. UserKey (ProtectionLevel=1) fails closed.
        var userKeyXml = SamplePackageXml.Replace("DTS:ProtectionLevel=\"0\"", "DTS:ProtectionLevel=\"1\"");
        using (var ctx = new RequestContext(31, ExecutionRunHandler.MethodName, 5000))
        {
            try
            {
                runHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["trusted"] = true,
                    ["runId"] = "run-userkey",
                    ["scope"] = "package",
                    ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(userKeyXml))
                }, ctx).GetAwaiter().GetResult();
                check(false, "UserKey package should fail closed");
            }
            catch (RequestException ex)
            {
                check(ex.Code == "SSIS_UNSUPPORTED_PROTECTION_LEVEL", $"UserKey package returned {ex.Code}");
            }
        }

        // 3. StageStore chunked snapshot execution zeroes buffers & creates zero temp .dtsx files.
        var bytes = Encoding.UTF8.GetBytes(SamplePackageXml);
        var stageId = store.Begin("package", bytes.Length, 1, "16.0");
        store.AddChunk(stageId, 0, (byte[])bytes.Clone());
        store.Commit(stageId, null);
        var assembledRef = store.PeekAssembledForTest(stageId)!;
        check(assembledRef.Any(b => b != 0), "Staged snapshot buffer is populated before execution");

        var tempDtsxBefore = Directory.GetFiles(Path.GetTempPath(), "*.dtsx").Length;
        using (var ctx = new RequestContext(32, ExecutionRunHandler.MethodName, 10_000))
        {
            var res = (Dictionary<string, object?>)runHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["trusted"] = true,
                ["runId"] = "run-staged-1",
                ["scope"] = "package",
                ["stageId"] = stageId,
                ["targetBand"] = "16.0"
            }, ctx).GetAwaiter().GetResult();
            check((bool?)res["ok"] == true, "StageStore in-memory execution succeeded");
        }
        var tempDtsxAfter = Directory.GetFiles(Path.GetTempPath(), "*.dtsx").Length;
        check(assembledRef.All(b => b == 0), "StageStore snapshot buffer was zeroed immediately after execution");
        check(store.Count == 0 && store.ReservedBytes == 0, "StageStore entry aborted & memory released after execution");
        check(tempDtsxAfter == tempDtsxBefore, "Zero plaintext .dtsx temp files were created during execution");

        _ = checkThrows;
    }

    private static void CheckEventsBridgeOnErrorCumulativeRowsAndRunningScriptProxyPid(Action<bool, string> check)
    {
        // 1. OnError must return isCancelled() (false when running so MaximumErrorCount / FailPackageOnFailure / OnError handlers work; true only when stopped).
        var emitted = new List<Dictionary<string, object?>>();
        var cancelled = false;
        using (var batcher = new ExecutionEventBatcher("run-onerror-1", (payload, _) => { if (payload is Dictionary<string, object?> d) emitted.Add(d); }))
        {
            var bridge = new DtsEventsBridge(batcher, isCancelled: () => cancelled);
            var firstReturn = bridge.Invoke("OnError", new object?[] { "TaskA", 500, "TaskA", "Recoverable warning-level error", "", 0, "" });
            check(firstReturn is bool b1 && !b1, "IDTSEvents.OnError returns false when not cancelled (preserves MaximumErrorCount / OnError handlers)");

            cancelled = true;
            var secondReturn = bridge.Invoke("OnError", new object?[] { "TaskA", 501, "TaskA", "Cancelled error", "", 0, "" });
            check(secondReturn is bool b2 && b2, "IDTSEvents.OnError returns true only when execution is cancelled");
            check(bridge.ErrorCount == 2, "DtsEventsBridge counts both OnError invocations");
        }

        // 2. Multi-buffer OnPipelineRowsSent accumulates per-buffer rowsSent into a cumulative total (15 * 10,000 = 150,000).
        var rowEvents = new List<Dictionary<string, object?>>();
        using (var batcher = new ExecutionEventBatcher("run-multibuf-1", (payload, _) => { if (payload is Dictionary<string, object?> d) rowEvents.Add(d); }))
        {
            var bridge = new DtsEventsBridge(batcher, isCancelled: () => false);
            for (var i = 0; i < 15; i++)
            {
                var customArgs = new object[] { "path-lookup", "Source -> Lookup", "src-1", "OLE DB Source", "dst-1", "Lookup", 10_000 };
                bridge.Invoke("OnCustomEvent", new object?[] { "Load FactSales", "OnPipelineRowsSent", "Buffer sent", customArgs, "Load FactSales", true });
            }
            batcher.FlushFinal();
        }
        var maxAccumulated = rowEvents
            .Where(e => (string?)e["type"] == "execution.rowCounts")
            .SelectMany(e => (List<object?>)e["updates"]!)
            .Cast<Dictionary<string, object?>>()
            .Select(u => Convert.ToInt64(u["rows"]))
            .DefaultIfEmpty(0L)
            .Max();
        check(maxAccumulated == 150_000L, $"Multi-buffer OnPipelineRowsSent accumulated 15 x 10,000 = 150,000 rows (got {maxAccumulated})");

        // 3. Running (non-paused) VariaScriptProxyDebuggerWait event must emit execution.scriptProxy and NEVER emit execution.paused.
        var asm = SyntheticManagedDtsBuilder.BuildAssembly();
        var loader = new RuntimeAssemblyLoader(new MockExecDtsLocator(asm));
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.ExecScriptProxyRunning");
        using var store = new StageStore();
        using var registry = new ExecutionRegistry();
        var runHandler = new ExecutionRunHandler(store, loader, emitter, registry);

        var scriptProxyXml = @"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts""
  DTS:ExecutableType=""Microsoft.Package""
  DTS:ObjectName=""ScriptProxyRunningPackage""
  DTS:DTSID=""{99990001-0000-0000-0000-000000000001}""
  DTS:refId=""Package""
  DTS:ProtectionLevel=""0"">
  <DTS:Executables>
    <DTS:Executable DTS:ExecutableType=""Microsoft.ScriptTask"" DTS:ObjectName=""EmitScriptProxyPid"" DTS:DTSID=""{99990002-0000-0000-0000-000000000002}"" DTS:refId=""Package\EmitScriptProxyPid"" />
  </DTS:Executables>
</DTS:Executable>";

        var capturedRunningEvents = new ConcurrentQueue<Dictionary<string, object?>>();
        using var ctx = new RequestContext(
            41,
            ExecutionRunHandler.MethodName,
            10_000,
            sendEvent: (_, payload, _) => { if (payload is Dictionary<string, object?> d) capturedRunningEvents.Enqueue(d); });

        var res = (Dictionary<string, object?>)runHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["trusted"] = true,
            ["runId"] = "run-script-proxy-running",
            ["scope"] = "package",
            ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(scriptProxyXml)),
            ["targetBand"] = "16.0",
            ["pauseAtStart"] = false
        }, ctx).GetAwaiter().GetResult();

        check((bool?)res["ok"] == true, "Running execution with Script Proxy PID completed cleanly");
        check(Convert.ToInt32(res["scriptProxyPid"]) == 88412, "Final outcome surfaces runtime Script Proxy PID");
        check(!capturedRunningEvents.Any(e => (string?)e["type"] == "execution.paused"), "Running Script Proxy PID NEVER emits execution.paused");
        check(capturedRunningEvents.Any(e => (string?)e["type"] == "execution.scriptProxy" && Convert.ToInt32(e["scriptProxyPid"]) == 88412),
            "Running Script Proxy PID emits non-pausing execution.scriptProxy event");
    }

    private sealed class MockComEqualExecutable
    {
        public string ID { get; set; } = string.Empty;
        public string RefId { get; set; } = string.Empty;
        public string Name { get; set; } = string.Empty;
        public bool Disable { get; set; }
        public List<object> Executables { get; } = new();

        // Simulate COM wrappers whose value-equality collapses distinct instances.
        public override bool Equals(object? obj) => obj is MockComEqualExecutable;
        public override int GetHashCode() => 42;
    }

    private static void CheckRuntimeSubsetReenablesDisabledAncestorsAndUsesReferenceEquality(Action<bool, string> check)
    {
        var selectedChild = new MockComEqualExecutable { ID = "{A1}", RefId = @"Package\Seq\ChildA", Name = "ChildA", Disable = true };
        var siblingChild = new MockComEqualExecutable { ID = "{A2}", RefId = @"Package\Seq\ChildB", Name = "ChildB", Disable = false };
        var disabledParent = new MockComEqualExecutable { ID = "{P1}", RefId = @"Package\Seq", Name = "Seq", Disable = true };
        disabledParent.Executables.Add(selectedChild);
        disabledParent.Executables.Add(siblingChild);
        var rootOther = new MockComEqualExecutable { ID = "{R2}", RefId = @"Package\Other", Name = "Other", Disable = false };
        var rootPkg = new MockComEqualExecutable { ID = "{PKG}", RefId = "Package", Name = "Pkg", Disable = false };
        rootPkg.Executables.Add(disabledParent);
        rootPkg.Executables.Add(rootOther);

        var (selected, skipped) = SubsetPackageMutator.ApplyToRuntimePackage(rootPkg, new[] { "{A1}" });
        check(selected.Count == 1 && selected[0] == "{A1}", "ApplyToRuntimePackage selected ChildA under COM-equal wrappers");
        check(!disabledParent.Disable, "ApplyToRuntimePackage re-enables disabled ancestor container of selected task");
        check(!selectedChild.Disable, "ApplyToRuntimePackage re-enables selected task");
        check(siblingChild.Disable, "ApplyToRuntimePackage disables unselected sibling inside kept container");
        check(rootOther.Disable, "ApplyToRuntimePackage disables unselected root sibling");
        check(skipped.Contains("{A2}") && skipped.Contains("{R2}"), "ApplyToRuntimePackage reports both skipped siblings");

        // Selecting a container MUST preserve explicitly disabled child tasks inside it (matching MutateForSubset).
        var enabledChild = new MockComEqualExecutable { ID = "{C1}", RefId = @"Package\Box\Enabled", Name = "Enabled", Disable = false };
        var disabledChild = new MockComEqualExecutable { ID = "{C2}", RefId = @"Package\Box\Disabled", Name = "Disabled", Disable = true };
        var boxContainer = new MockComEqualExecutable { ID = "{BOX}", RefId = @"Package\Box", Name = "Box", Disable = true };
        boxContainer.Executables.Add(enabledChild);
        boxContainer.Executables.Add(disabledChild);
        var pkg2 = new MockComEqualExecutable { ID = "{PKG2}", RefId = "Package", Name = "Pkg2", Disable = false };
        pkg2.Executables.Add(boxContainer);

        SubsetPackageMutator.ApplyToRuntimePackage(pkg2, new[] { "{BOX}" });
        check(!boxContainer.Disable, "Selecting container re-enables the selected container itself");
        check(!enabledChild.Disable, "Enabled child inside selected container stays enabled");
        check(disabledChild.Disable, "Explicitly disabled child inside selected container stays disabled");
    }

    private static void CheckProjectOpenUsesReadAccessMode(Action<bool, string> check)
    {
        var mockAsm = SyntheticManagedDtsBuilder.BuildAssembly();
        var loader = new RuntimeAssemblyLoader(new MockExecDtsLocator(mockAsm));
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.ProjectOpenAdapters");
        using var store = new StageStore();
        using var registry = new ExecutionRegistry();
        var runHandler = new ExecutionRunHandler(store, loader, emitter, registry);

        using var zipMs = new MemoryStream();
        using (var zip = new System.IO.Compression.ZipArchive(zipMs, System.IO.Compression.ZipArchiveMode.Create, leaveOpen: true))
        {
            var manifestEntry = zip.CreateEntry("@Project.manifest");
            using (var sw = new StreamWriter(manifestEntry.Open(), new UTF8Encoding(false)))
                sw.Write("<SSIS:Project xmlns:SSIS=\"www.microsoft.com/SqlServer/SSIS\" SSIS:ProtectionLevel=\"0\"><SSIS:Properties><SSIS:Property SSIS:Name=\"Name\">DemoProj</SSIS:Property></SSIS:Properties></SSIS:Project>");
            var pkgEntry = zip.CreateEntry("DailyWarehouseLoad.dtsx");
            using (var sw = new StreamWriter(pkgEntry.Open(), new UTF8Encoding(false)))
                sw.Write(SamplePackageXml);
        }
        var bytes = zipMs.ToArray();
        var stageId = store.Begin("project", bytes.Length, 1, "16.0");
        store.AddChunk(stageId, 0, bytes);
        store.Commit(stageId, null);

        using var ctx = new RequestContext(77, ExecutionRunHandler.MethodName, 30_000);
        var res = (Dictionary<string, object?>)runHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["trusted"] = true,
            ["runId"] = "project-accessmode-read",
            ["kind"] = "project",
            ["scope"] = "package",
            ["stageId"] = stageId,
            ["packageEntryName"] = "DailyWarehouseLoad.dtsx",
            ["targetBand"] = "16.0"
        }, ctx).GetAwaiter().GetResult();

        check((bool?)res["ok"] == true && (string?)res["status"] == "succeeded",
            $"ExecutionRunHandler opens staged project MemoryStream with AccessMode.Read (0) (status={res["status"]}, msg={res["message"]})");
    }

    private static void CheckVariableAndParameterOverridesAndSensitiveExclusion(
        Action<bool, string> check,
        Action<Action, string> checkThrows)
    {
        var syntheticDts = SyntheticManagedDtsBuilder.BuildAssembly();
        var loader = new RuntimeAssemblyLoader(new MockExecDtsLocator(syntheticDts));
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.VarSyncAdapters");
        using var store = new StageStore();
        using var registry = new ExecutionRegistry();
        var runHandler = new ExecutionRunHandler(store, loader, emitter, registry);

        check(!runHandler.IsSensitiveResponse, "ExecutionRunHandler keeps IsSensitiveResponse => false");

        // 1. Disallow overriding System::* variables and disallow $Project::/$Package:: inside variableOverrides.
        using (var ctx = new RequestContext(80, ExecutionRunHandler.MethodName, 5000))
        {
            try
            {
                runHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["trusted"] = true,
                    ["runId"] = "run-sys-override",
                    ["scope"] = "package",
                    ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(SamplePackageXml)),
                    ["variableOverrides"] = new Dictionary<string, object?>(StringComparer.Ordinal)
                    {
                        ["System::PackageName"] = new Dictionary<string, object?>(StringComparer.Ordinal)
                        {
                            ["dataType"] = "String",
                            ["value"] = "Spoofed"
                        }
                    }
                }, ctx).GetAwaiter().GetResult();
                check(false, "System:: override must be rejected");
            }
            catch (RequestException ex)
            {
                check(ex.Code == "INVALID_PARAMS", $"System:: variable override rejected with {ex.Code}");
            }

            try
            {
                runHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["trusted"] = true,
                    ["runId"] = "run-oversize-override",
                    ["scope"] = "package",
                    ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(SamplePackageXml)),
                    ["variableOverrides"] = new Dictionary<string, object?>(StringComparer.Ordinal)
                    {
                        ["User::BatchDate"] = new Dictionary<string, object?>(StringComparer.Ordinal)
                        {
                            ["dataType"] = "String",
                            ["value"] = new string('X', ExecutionRunHandler.MaxOverrideValueChars + 1)
                        }
                    }
                }, ctx).GetAwaiter().GetResult();
                check(false, "Oversized variable override value must be rejected");
            }
            catch (RequestException ex)
            {
                check(ex.Code == "TOO_LARGE", $"Oversized variable override rejected with {ex.Code}");
            }

            var tooMany = new Dictionary<string, object?>(StringComparer.Ordinal);
            for (var i = 0; i <= ExecutionRunHandler.MaxVariableOverrides; i++)
            {
                tooMany[$"User::V{i}"] = new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["dataType"] = "Int32",
                    ["value"] = (long)i
                };
            }
            try
            {
                runHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["trusted"] = true,
                    ["runId"] = "run-toomany-overrides",
                    ["scope"] = "package",
                    ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(SamplePackageXml)),
                    ["variableOverrides"] = tooMany
                }, ctx).GetAwaiter().GetResult();
                check(false, "Excessive variable override count must be rejected");
            }
            catch (RequestException ex)
            {
                check(ex.Code == "INVALID_PARAMS", $"Excessive variableOverrides count rejected with {ex.Code}");
            }
        }

        // 2. Round-trip variableOverrides + parameterOverrides + post-run ReadWrite variableMutations
        //    with UNCONDITIONAL exclusion of Sensitive=true, sensitive names, System::*, ReadOnly, Expression, and Object variables.
        var hybridXml = @"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts""
  DTS:ExecutableType=""Microsoft.Package""
  DTS:ObjectName=""HybridVarSyncPackage""
  DTS:DTSID=""{77770001-0000-0000-0000-000000000001}""
  DTS:refId=""Package""
  DTS:ProtectionLevel=""0"">
  <DTS:Variables>
    <DTS:Variable DTS:Namespace=""User"" DTS:ObjectName=""BatchDate"" DTS:DTSID=""{77771001-0000-0000-0000-000000000001}"">
      <DTS:VariableValue DTS:DataType=""8"">2026-01-01</DTS:VariableValue>
    </DTS:Variable>
    <DTS:Variable DTS:Namespace=""User"" DTS:ObjectName=""StagingRowCount"" DTS:DTSID=""{77771002-0000-0000-0000-000000000002}"">
      <DTS:VariableValue DTS:DataType=""3"">0</DTS:VariableValue>
    </DTS:Variable>
    <DTS:Variable DTS:Namespace=""User"" DTS:ObjectName=""SecretFlagged"" DTS:Sensitive=""True"" DTS:DTSID=""{77771003-0000-0000-0000-000000000003}"">
      <DTS:VariableValue DTS:DataType=""8"">FlaggedSecretVal!</DTS:VariableValue>
    </DTS:Variable>
    <DTS:Variable DTS:Namespace=""User"" DTS:ObjectName=""DbPassword"" DTS:DTSID=""{77771004-0000-0000-0000-000000000004}"">
      <DTS:VariableValue DTS:DataType=""8"">NamedPasswordVal!</DTS:VariableValue>
    </DTS:Variable>
    <DTS:Variable DTS:Namespace=""User"" DTS:ObjectName=""ApiToken"" DTS:DTSID=""{77771005-0000-0000-0000-000000000005}"">
      <DTS:VariableValue DTS:DataType=""8"">BearerTok123!</DTS:VariableValue>
    </DTS:Variable>
    <DTS:Variable DTS:Namespace=""User"" DTS:ObjectName=""MasterKey"" DTS:DTSID=""{77771006-0000-0000-0000-000000000006}"">
      <DTS:VariableValue DTS:DataType=""8"">KeyVal999!</DTS:VariableValue>
    </DTS:Variable>
    <DTS:Variable DTS:Namespace=""User"" DTS:ObjectName=""TargetConnectionString"" DTS:DTSID=""{77771007-0000-0000-0000-000000000007}"">
      <DTS:VariableValue DTS:DataType=""8"">Server=sql;Password=InlineSecret!;</DTS:VariableValue>
    </DTS:Variable>
    <DTS:Variable DTS:Namespace=""User"" DTS:ObjectName=""ReadOnlyNote"" DTS:ReadOnly=""True"" DTS:DTSID=""{77771008-0000-0000-0000-000000000008}"">
      <DTS:VariableValue DTS:DataType=""8"">Immutable</DTS:VariableValue>
    </DTS:Variable>
    <DTS:Variable DTS:Namespace=""User"" DTS:ObjectName=""ComputedExpr"" DTS:EvaluateAsExpression=""True"" DTS:DTSID=""{77771009-0000-0000-0000-000000000009}"">
      <DTS:VariableValue DTS:DataType=""8"">Computed</DTS:VariableValue>
    </DTS:Variable>
    <DTS:Variable DTS:Namespace=""User"" DTS:ObjectName=""RowsetObj"" DTS:DTSID=""{77771010-0000-0000-0000-000000000010}"">
      <DTS:VariableValue DTS:DataType=""13"" />
    </DTS:Variable>
    <DTS:Variable DTS:Namespace=""User"" DTS:ObjectName=""UnchangedParallelVar"" DTS:DTSID=""{77771011-0000-0000-0000-000000000011}"">
      <DTS:VariableValue DTS:DataType=""3"">77</DTS:VariableValue>
    </DTS:Variable>
    <DTS:Variable DTS:Namespace=""User"" DTS:ObjectName=""PrimaryKey"" DTS:DTSID=""{77771012-0000-0000-0000-000000000012}"">
      <DTS:VariableValue DTS:DataType=""3"">10</DTS:VariableValue>
    </DTS:Variable>
    <DTS:Variable DTS:Namespace=""User"" DTS:ObjectName=""InlineBearerNote"" DTS:DTSID=""{77771013-0000-0000-0000-000000000013}"">
      <DTS:VariableValue DTS:DataType=""8"">clean</DTS:VariableValue>
    </DTS:Variable>
    <DTS:Variable DTS:Namespace=""User"" DTS:ObjectName=""InlineUrlCredNote"" DTS:DTSID=""{77771014-0000-0000-0000-000000000014}"">
      <DTS:VariableValue DTS:DataType=""8"">clean</DTS:VariableValue>
    </DTS:Variable>
    <DTS:Variable DTS:Namespace=""User"" DTS:ObjectName=""NullIntGuard"" DTS:DTSID=""{77771015-0000-0000-0000-000000000015}"">
      <DTS:VariableValue DTS:DataType=""3"">5</DTS:VariableValue>
    </DTS:Variable>
  </DTS:Variables>
  <DTS:PackageParameters>
    <DTS:PackageParameter DTS:ObjectName=""TargetEnv"" DTS:DataType=""8"">
      <DTS:Property DTS:Name=""ParameterValue"">Dev</DTS:Property>
    </DTS:PackageParameter>
  </DTS:PackageParameters>
  <DTS:Executables>
    <DTS:Executable DTS:ExecutableType=""STOCK:SEQUENCE"" DTS:ObjectName=""OuterSeq"" DTS:DTSID=""{77772000-0000-0000-0000-000000000000}"" DTS:refId=""Package\OuterSeq"">
      <DTS:Variables>
        <DTS:Variable DTS:Namespace=""User"" DTS:ObjectName=""ContainerScopedItem"" DTS:DTSID=""{77771099-0000-0000-0000-000000000099}"">
          <DTS:VariableValue DTS:DataType=""8"">init</DTS:VariableValue>
        </DTS:Variable>
      </DTS:Variables>
      <DTS:Executables>
        <DTS:Executable DTS:ExecutableType=""Microsoft.ExecuteSQLTask"" DTS:ObjectName=""MutateHybridVars"" DTS:DTSID=""{77772001-0000-0000-0000-000000000001}"" DTS:refId=""Package\OuterSeq\MutateHybridVars"" />
      </DTS:Executables>
    </DTS:Executable>
  </DTS:Executables>
</DTS:Executable>";

        using (var ctx = new RequestContext(81, ExecutionRunHandler.MethodName, 10_000))
        {
            var res = (Dictionary<string, object?>)runHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["trusted"] = true,
                ["runId"] = "run-var-sync-1",
                ["scope"] = "container",
                ["targetExecutableId"] = "{77772001-0000-0000-0000-000000000001}",
                ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(hybridXml)),
                ["targetBand"] = "16.0",
                ["variableOverrides"] = new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["@[User::BatchDate]"] = new Dictionary<string, object?>(StringComparer.Ordinal) { ["dataType"] = "String", ["value"] = "2026-12-06" },
                    ["User::StagingRowCount"] = new Dictionary<string, object?>(StringComparer.Ordinal) { ["dataType"] = "Int32", ["value"] = 100L },
                    ["@[User::ContainerScopedItem]"] = new Dictionary<string, object?>(StringComparer.Ordinal) { ["dataType"] = "String", ["value"] = "EMEA" },
                    ["User::NullIntGuard"] = new Dictionary<string, object?>(StringComparer.Ordinal) { ["dataType"] = "Int32", ["value"] = null }
                },
                ["parameterOverrides"] = new Dictionary<string, object?>(StringComparer.Ordinal)
                {
                    ["$Package::TargetEnv"] = new Dictionary<string, object?>(StringComparer.Ordinal) { ["dataType"] = "String", ["value"] = "Production" }
                }
            }, ctx).GetAwaiter().GetResult();

            check((bool?)res["ok"] == true, "Hybrid leaf run with normalized/container-scoped variableOverrides, null Int32 guard & parameterOverrides succeeded");
            var mutations = res.TryGetValue("variableMutations", out var mutObj) ? mutObj as Dictionary<string, object?> : null;
            check(mutations is not null, "variableMutations map returned on exec.run outcome");

            var batchEntry = mutations!.TryGetValue("User::BatchDate", out var be) ? be as Dictionary<string, object?> : null;
            var countEntry = mutations.TryGetValue("User::StagingRowCount", out var ce) ? ce as Dictionary<string, object?> : null;
            var scopedEntry = mutations.TryGetValue("User::ContainerScopedItem", out var se) ? se as Dictionary<string, object?> : null;
            var pkEntry = mutations.TryGetValue("User::PrimaryKey", out var pke) ? pke as Dictionary<string, object?> : null;
            check((string?)batchEntry?["value"] == "2026-12-06@Production",
                $"MutateHybridVars saw normalized @[User::BatchDate] + TargetEnv parameter (got '{batchEntry?["value"]}')");
            check(countEntry?["value"] is long cnt && cnt == 142L,
                $"MutateHybridVars incremented overridden StagingRowCount 100 -> 142 (got '{countEntry?["value"]}')");
            check((string?)scopedEntry?["value"] == "EMEA:done",
                $"H2: Container-scoped User::ContainerScopedItem overridden & returned (got '{scopedEntry?["value"]}')");
            check(pkEntry?["value"] is long pk && pk == 11L,
                $"M2: Non-secret ETL warehouse variable User::PrimaryKey allowed through mutation return (got '{pkEntry?["value"]}')");
            check(!mutations.ContainsKey("User::UnchangedParallelVar"),
                "H1: Unchanged User::UnchangedParallelVar excluded from variableMutations (pre/post diff prevents parallel clobber)");
            check(!mutations.ContainsKey("User::NullIntGuard"),
                "M3: Null override on Int32 value-type variable preserved default without throwing or falsely mutating");

            // Unconditional exclusion checks:
            check(!mutations.ContainsKey("User::SecretFlagged"), "Sensitive=true variable unconditionally excluded");
            check(!mutations.ContainsKey("User::DbPassword"), "Password-named variable unconditionally excluded");
            check(!mutations.ContainsKey("User::ApiToken"), "Token-named variable unconditionally excluded");
            check(!mutations.ContainsKey("User::MasterKey"), "MasterKey-named variable unconditionally excluded");
            check(!mutations.ContainsKey("User::TargetConnectionString"), "ConnectionString-named variable unconditionally excluded");
            check(!mutations.ContainsKey("User::InlineBearerNote"), "M2: Inline Bearer token value unconditionally excluded");
            check(!mutations.ContainsKey("User::InlineUrlCredNote"), "M2: Inline URL credential value unconditionally excluded");
            check(!mutations.ContainsKey("User::ReadOnlyNote"), "ReadOnly variable excluded");
            check(!mutations.ContainsKey("User::ComputedExpr"), "EvaluateAsExpression variable excluded");
            check(!mutations.ContainsKey("User::RowsetObj"), "Non-scalar Object variable excluded");
            check(!mutations.Keys.Any(k => k.StartsWith("System::", StringComparison.OrdinalIgnoreCase)), "System:: variables excluded");
        }

        _ = checkThrows;
    }

    private static void CheckOptionalLiveWindowsSsisExecution(Action<bool, string> check)
    {
        if (!string.Equals(Environment.GetEnvironmentVariable("VARIA_TEST_SSIS_LIVE"), "1", StringComparison.Ordinal))
            return;

        var locator = new WindowsManagedDtsLocator();
        var installed = locator.ProbeBands().LastOrDefault(b => b.Installed);
        check(installed is not null, "VARIA_TEST_SSIS_LIVE=1 requires at least one installed ManagedDTS band (15.0/16.0/17.0)");
        if (installed is null) return;

        var loader = new RuntimeAssemblyLoader(locator);
        var emitter = new DynamicAdapterEmitter("Varia.SsisHost.Tests.LiveSsisAdapters");
        using var store = new StageStore();
        using var registry = new ExecutionRegistry();
        var runHandler = new ExecutionRunHandler(store, loader, emitter, registry);

        var minimalValidDtsx = @"<?xml version=""1.0""?>
<DTS:Executable xmlns:DTS=""www.microsoft.com/SqlServer/Dts""
  DTS:ExecutableType=""Microsoft.Package""
  DTS:ObjectName=""VariaLiveSmokePkg""
  DTS:DTSID=""{A1B2C3D4-E5F6-4789-9012-3456789ABCDE}""
  DTS:CreationName=""Microsoft.Package""
  DTS:PackageFormatVersion=""8""
  DTS:ProtectionLevel=""0"">
  <DTS:Executables />
</DTS:Executable>";

        using var ctx = new RequestContext(99, ExecutionRunHandler.MethodName, 30_000);
        var res = (Dictionary<string, object?>)runHandler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["trusted"] = true,
            ["runId"] = "live-ssis-smoke",
            ["scope"] = "package",
            ["packageXmlBase64"] = Convert.ToBase64String(Encoding.UTF8.GetBytes(minimalValidDtsx)),
            ["targetBand"] = installed.Band
        }, ctx).GetAwaiter().GetResult();

        check((bool?)res["ok"] == true && (string?)res["status"] == "succeeded", $"Live Windows SSIS execution succeeded on band {installed.Band}");
    }

    private sealed class MockManagedDtsNamespaceMarker { }

    /// <summary>The in-memory mock runtime, for checks elsewhere that run a package.</summary>
    internal static IManagedDtsLocator MockLocator() => new MockExecDtsLocator(SyntheticManagedDtsBuilder.BuildAssembly());

    private sealed class MockExecDtsLocator : IManagedDtsLocator
    {
        private readonly Assembly? assembly;
        public MockExecDtsLocator(Assembly? assembly) => this.assembly = assembly;

        public IReadOnlyList<ManagedDtsBandInfo> ProbeBands() => new[]
        {
            new ManagedDtsBandInfo("15.0", "2019", "15.0.0.0", false, null, null),
            new ManagedDtsBandInfo("16.0", "2022", "16.0.0.0", assembly is not null, "16.0.0.0", "mock"),
            new ManagedDtsBandInfo("17.0", "2025", "17.0.0.0", false, null, null)
        };

        public Assembly LoadBand(string band)
        {
            if (assembly is null) throw new FileNotFoundException("Mock ManagedDTS not installed.");
            return assembly;
        }
    }
}

/// <summary>
/// Emits a pure-in-memory mock ManagedDTS assembly (Microsoft.SqlServer.Dts.Runtime.IDTSEvents, Application, Package, Executable)
/// via Reflection.Emit so ExecutionHandlerTests run cleanly on CI with ZERO SQL Server / SSIS assemblies installed.
/// </summary>
internal static class SyntheticManagedDtsBuilder
{
    private static Assembly? cached;
    private static readonly object gate = new();

    public static Assembly BuildAssembly()
    {
        lock (gate)
        {
            if (cached is not null) return cached;

            var asmName = new AssemblyName("Varia.SsisHost.Tests.SyntheticManagedDts");
            var asmBuilder = AssemblyBuilder.DefineDynamicAssembly(asmName, AssemblyBuilderAccess.Run);
            var mod = asmBuilder.DefineDynamicModule("Varia.SsisHost.Tests.SyntheticManagedDts.dll");

            // interface Microsoft.SqlServer.Dts.Runtime.IDTSEvents
            var eventsIface = mod.DefineType(
                "Microsoft.SqlServer.Dts.Runtime.IDTSEvents",
                TypeAttributes.Public | TypeAttributes.Interface | TypeAttributes.Abstract);

            eventsIface.DefineMethod("OnPreExecute", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, typeof(void), new[] { typeof(object), typeof(bool).MakeByRefType() });
            eventsIface.DefineMethod("OnPostExecute", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, typeof(void), new[] { typeof(object), typeof(bool).MakeByRefType() });
            eventsIface.DefineMethod("OnWarning", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, typeof(void), new[] { typeof(object), typeof(int), typeof(string), typeof(string), typeof(string), typeof(int), typeof(string) });
            eventsIface.DefineMethod("OnInformation", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, typeof(void), new[] { typeof(string), typeof(int), typeof(string), typeof(string), typeof(string), typeof(int), typeof(string), typeof(bool).MakeByRefType() });
            eventsIface.DefineMethod("OnCustomEvent", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, typeof(void), new[] { typeof(object), typeof(string), typeof(string), typeof(object[]).MakeByRefType(), typeof(string), typeof(bool).MakeByRefType() });
            eventsIface.DefineMethod("OnQueryCancel", MethodAttributes.Public | MethodAttributes.Abstract | MethodAttributes.Virtual, typeof(bool), Type.EmptyTypes);
            var eventsType = eventsIface.CreateType()!;

            // Helper runtime delegate class lives in this test assembly and is called by the emitted Package/Executable!
            var runtimeHelper = typeof(SyntheticDtsRuntimeCore);

            // class Microsoft.SqlServer.Dts.Runtime.MockExecutable
            var execBuilder = mod.DefineType(
                "Microsoft.SqlServer.Dts.Runtime.Package",
                TypeAttributes.Public | TypeAttributes.Class);
            var idField = execBuilder.DefineField("_id", typeof(string), FieldAttributes.Private);
            var refIdField = execBuilder.DefineField("_refId", typeof(string), FieldAttributes.Private);
            var nameField = execBuilder.DefineField("_name", typeof(string), FieldAttributes.Private);
            var disabledField = execBuilder.DefineField("_disabled", typeof(bool), FieldAttributes.Private);
            var childrenField = execBuilder.DefineField("_children", typeof(List<object>), FieldAttributes.Private);
            var slowField = execBuilder.DefineField("_slow", typeof(bool), FieldAttributes.Private);
            var varsField = execBuilder.DefineField("_variables", typeof(List<SyntheticVariable>), FieldAttributes.Private);
            var paramsField = execBuilder.DefineField("_parameters", typeof(List<SyntheticParameter>), FieldAttributes.Private);

            var execCtor = execBuilder.DefineConstructor(
                MethodAttributes.Public,
                CallingConventions.Standard,
                new[] { typeof(string), typeof(string), typeof(string), typeof(bool), typeof(List<object>), typeof(bool), typeof(List<SyntheticVariable>), typeof(List<SyntheticParameter>) });
            var cIl = execCtor.GetILGenerator();
            cIl.Emit(OpCodes.Ldarg_0);
            cIl.Emit(OpCodes.Call, typeof(object).GetConstructor(Type.EmptyTypes)!);
            cIl.Emit(OpCodes.Ldarg_0); cIl.Emit(OpCodes.Ldarg_1); cIl.Emit(OpCodes.Stfld, idField);
            cIl.Emit(OpCodes.Ldarg_0); cIl.Emit(OpCodes.Ldarg_2); cIl.Emit(OpCodes.Stfld, refIdField);
            cIl.Emit(OpCodes.Ldarg_0); cIl.Emit(OpCodes.Ldarg_3); cIl.Emit(OpCodes.Stfld, nameField);
            cIl.Emit(OpCodes.Ldarg_0); cIl.Emit(OpCodes.Ldarg_S, (byte)4); cIl.Emit(OpCodes.Stfld, disabledField);
            cIl.Emit(OpCodes.Ldarg_0); cIl.Emit(OpCodes.Ldarg_S, (byte)5); cIl.Emit(OpCodes.Stfld, childrenField);
            cIl.Emit(OpCodes.Ldarg_0); cIl.Emit(OpCodes.Ldarg_S, (byte)6); cIl.Emit(OpCodes.Stfld, slowField);
            cIl.Emit(OpCodes.Ldarg_0); cIl.Emit(OpCodes.Ldarg_S, (byte)7); cIl.Emit(OpCodes.Stfld, varsField);
            cIl.Emit(OpCodes.Ldarg_0); cIl.Emit(OpCodes.Ldarg_S, (byte)8); cIl.Emit(OpCodes.Stfld, paramsField);
            cIl.Emit(OpCodes.Ret);

            EmitGetter(execBuilder, "ID", typeof(string), idField);
            EmitGetter(execBuilder, "RefId", typeof(string), refIdField);
            EmitGetter(execBuilder, "Name", typeof(string), nameField);
            EmitGetter(execBuilder, "Disable", typeof(bool), disabledField);
            EmitGetter(execBuilder, "Executables", typeof(List<object>), childrenField);
            EmitGetter(execBuilder, "Slow", typeof(bool), slowField);
            EmitGetter(execBuilder, "Variables", typeof(List<SyntheticVariable>), varsField);
            EmitGetter(execBuilder, "Parameters", typeof(List<SyntheticParameter>), paramsField);

            // public string Execute(object connections, object variables, IDTSEvents events, object logging, object tx)
            var execMethod = execBuilder.DefineMethod(
                "Execute",
                MethodAttributes.Public,
                typeof(string),
                new[] { typeof(object), typeof(object), eventsType, typeof(object), typeof(object) });
            var eIl = execMethod.GetILGenerator();
            eIl.Emit(OpCodes.Ldarg_0);
            eIl.Emit(OpCodes.Ldarg_2);
            eIl.Emit(OpCodes.Ldarg_3);
            eIl.Emit(OpCodes.Call, runtimeHelper.GetMethod(nameof(SyntheticDtsRuntimeCore.ExecuteNode))!);
            eIl.Emit(OpCodes.Ret);

            var packageType = execBuilder.CreateType()!;

            // class Microsoft.SqlServer.Dts.Runtime.Application
            var appBuilder = mod.DefineType(
                "Microsoft.SqlServer.Dts.Runtime.Application",
                TypeAttributes.Public | TypeAttributes.Class);
            var loadMethod = appBuilder.DefineMethod(
                "LoadFromXml",
                MethodAttributes.Public,
                packageType,
                new[] { typeof(string), eventsType });
            var lIl = loadMethod.GetILGenerator();
            lIl.Emit(OpCodes.Ldtoken, packageType);
            lIl.Emit(OpCodes.Call, typeof(Type).GetMethod(nameof(Type.GetTypeFromHandle))!);
            lIl.Emit(OpCodes.Ldarg_1);
            lIl.Emit(OpCodes.Call, runtimeHelper.GetMethod(nameof(SyntheticDtsRuntimeCore.LoadPackageFromXml))!);
            lIl.Emit(OpCodes.Castclass, packageType);
            lIl.Emit(OpCodes.Ret);
            appBuilder.CreateType();

            // enum Microsoft.SqlServer.Dts.Runtime.ProjectAccessMode { Read = 0, ReadWrite = 1 }
            // + class Microsoft.SqlServer.Dts.Runtime.Project with BOTH OpenProject(Stream) [throws on non-writable!]
            //   and OpenProject(Stream, ProjectAccessMode, string, IDTSEvents) [requires AccessMode.Read == 0 on read-only stream!]
            var accessModeEnum = mod.DefineEnum(
                "Microsoft.SqlServer.Dts.Runtime.ProjectAccessMode",
                TypeAttributes.Public,
                typeof(int));
            accessModeEnum.DefineLiteral("Read", 0);
            accessModeEnum.DefineLiteral("ReadWrite", 1);
            var accessModeType = accessModeEnum.CreateType()!;

            var projBuilder = mod.DefineType(
                "Microsoft.SqlServer.Dts.Runtime.Project",
                TypeAttributes.Public | TypeAttributes.Class);

            var pkgItemType = typeof(SyntheticPackageItem);
            var fItems = projBuilder.DefineField("_items", typeof(List<SyntheticPackageItem>), FieldAttributes.Private);
            var projCtor = projBuilder.DefineConstructor(MethodAttributes.Public, CallingConventions.Standard, new[] { typeof(List<SyntheticPackageItem>) });
            var pcIl = projCtor.GetILGenerator();
            pcIl.Emit(OpCodes.Ldarg_0);
            pcIl.Emit(OpCodes.Call, typeof(object).GetConstructor(Type.EmptyTypes)!);
            pcIl.Emit(OpCodes.Ldarg_0);
            pcIl.Emit(OpCodes.Ldarg_1);
            pcIl.Emit(OpCodes.Stfld, fItems);
            pcIl.Emit(OpCodes.Ret);
            EmitGetter(projBuilder, "PackageItems", typeof(List<SyntheticPackageItem>), fItems);

            // 1-arg OpenProject(Stream): mirrors real ManagedDTS defaulting to ReadWrite (fails on non-writable MemoryStream)
            var open1 = projBuilder.DefineMethod(
                "OpenProject",
                MethodAttributes.Public | MethodAttributes.Static,
                projBuilder,
                new[] { typeof(Stream) });
            var o1Il = open1.GetILGenerator();
            o1Il.Emit(OpCodes.Ldtoken, projBuilder);
            o1Il.Emit(OpCodes.Call, typeof(Type).GetMethod(nameof(Type.GetTypeFromHandle))!);
            o1Il.Emit(OpCodes.Ldtoken, packageType);
            o1Il.Emit(OpCodes.Call, typeof(Type).GetMethod(nameof(Type.GetTypeFromHandle))!);
            o1Il.Emit(OpCodes.Ldarg_0);
            o1Il.Emit(OpCodes.Ldc_I4_1); // ReadWrite
            o1Il.Emit(OpCodes.Call, runtimeHelper.GetMethod(nameof(SyntheticDtsRuntimeCore.OpenProjectFromStream))!);
            o1Il.Emit(OpCodes.Castclass, projBuilder);
            o1Il.Emit(OpCodes.Ret);

            // 4-arg OpenProject(Stream, AccessMode, string, IDTSEvents): accepts AccessMode.Read (0) on read-only MemoryStream
            var open4 = projBuilder.DefineMethod(
                "OpenProject",
                MethodAttributes.Public | MethodAttributes.Static,
                projBuilder,
                new[] { typeof(Stream), accessModeType, typeof(string), eventsType });
            var o4Il = open4.GetILGenerator();
            o4Il.Emit(OpCodes.Ldtoken, projBuilder);
            o4Il.Emit(OpCodes.Call, typeof(Type).GetMethod(nameof(Type.GetTypeFromHandle))!);
            o4Il.Emit(OpCodes.Ldtoken, packageType);
            o4Il.Emit(OpCodes.Call, typeof(Type).GetMethod(nameof(Type.GetTypeFromHandle))!);
            o4Il.Emit(OpCodes.Ldarg_0);
            o4Il.Emit(OpCodes.Ldarg_1);
            o4Il.Emit(OpCodes.Call, runtimeHelper.GetMethod(nameof(SyntheticDtsRuntimeCore.OpenProjectFromStream))!);
            o4Il.Emit(OpCodes.Castclass, projBuilder);
            o4Il.Emit(OpCodes.Ret);
            projBuilder.CreateType();

            DataViewerTapChecks.SyntheticPipelineHostBuilder.DefineTypes(mod);
            cached = asmBuilder;
            return cached;
        }
    }

    private static void EmitGetter(TypeBuilder tb, string name, Type propType, FieldBuilder field)
    {
        var prop = tb.DefineProperty(name, PropertyAttributes.None, propType, null);
        var getter = tb.DefineMethod("get_" + name, MethodAttributes.Public | MethodAttributes.SpecialName | MethodAttributes.HideBySig, propType, Type.EmptyTypes);
        var il = getter.GetILGenerator();
        il.Emit(OpCodes.Ldarg_0);
        il.Emit(OpCodes.Ldfld, field);
        il.Emit(OpCodes.Ret);
        prop.SetGetMethod(getter);
    }
}

public sealed class SyntheticVariable
{
    public string Namespace { get; set; } = "User";
    public string Name { get; set; } = string.Empty;
    public TypeCode DataType { get; set; } = TypeCode.String;
    public object? Value { get; set; }
    public bool Sensitive { get; set; }
    public bool ReadOnly { get; set; }
    public bool EvaluateAsExpression { get; set; }
    public bool SystemVariable => string.Equals(Namespace, "System", StringComparison.OrdinalIgnoreCase);
}

public sealed class SyntheticParameter
{
    public string Name { get; set; } = string.Empty;
    public TypeCode DataType { get; set; } = TypeCode.String;
    public object? Value { get; set; }
    public bool Sensitive { get; set; }
}

public sealed class SyntheticPackageItem
{
    public SyntheticPackageItem(string streamName, object package)
    {
        StreamName = streamName;
        Name = streamName;
        Package = package;
    }

    public string StreamName { get; }
    public string Name { get; }
    public object Package { get; }
}

public static class SyntheticDtsRuntimeCore
{
    public static object OpenProjectFromStream(Type projectType, Type packageType, Stream stream, int accessMode)
    {
        if (accessMode != 0 && !stream.CanWrite)
            throw new IOException("Cannot open package because FileMode or FileAccess value is not valid for the stream.");
        var items = new List<SyntheticPackageItem>();
        using (var archive = new System.IO.Compression.ZipArchive(stream, System.IO.Compression.ZipArchiveMode.Read, leaveOpen: true))
        {
            foreach (var entry in archive.Entries)
            {
                if (!entry.FullName.EndsWith(".dtsx", StringComparison.OrdinalIgnoreCase)) continue;
                using var reader = new StreamReader(entry.Open(), Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
                var xml = reader.ReadToEnd();
                var pkg = LoadPackageFromXml(packageType, xml);
                items.Add(new SyntheticPackageItem(entry.FullName, pkg));
            }
        }
        return Activator.CreateInstance(projectType, items)!;
    }

    public static object LoadPackageFromXml(Type packageType, string xml)
    {
        var doc = new XmlDocument { XmlResolver = null };
        doc.LoadXml(xml);
        var root = doc.DocumentElement!;
        var isSlow = string.Equals(GetAttr(root, "ObjectName"), "SlowLoopPackage", StringComparison.OrdinalIgnoreCase);
        return BuildNode(packageType, root, isSlow);
    }

    private static object BuildNode(Type packageType, XmlElement elem, bool isSlow, List<SyntheticParameter>? rootParameters = null)
    {
        var id = GetAttr(elem, "DTSID") ?? Guid.NewGuid().ToString("B");
        var refId = GetAttr(elem, "refId") ?? string.Empty;
        var name = GetAttr(elem, "ObjectName") ?? "Executable";
        var disabled = string.Equals(GetAttr(elem, "Disabled"), "True", StringComparison.OrdinalIgnoreCase);
        var children = new List<object>();
        var variables = new List<SyntheticVariable>();
        var parameters = rootParameters ?? new List<SyntheticParameter>();

        if (rootParameters is null)
        {
            variables.Add(new SyntheticVariable { Namespace = "System", Name = "PackageName", DataType = TypeCode.String, Value = name, ReadOnly = true });
        }

        foreach (XmlNode child in elem.ChildNodes)
        {
            if (child is not XmlElement ce) continue;
            if (ce.LocalName == "Variables")
            {
                foreach (XmlNode vNode in ce.ChildNodes)
                {
                    if (vNode is not XmlElement ve || ve.LocalName != "Variable") continue;
                    var ns = GetAttr(ve, "Namespace") ?? "User";
                    var vName = GetAttr(ve, "ObjectName") ?? string.Empty;
                    var sensitive = string.Equals(GetAttr(ve, "Sensitive"), "True", StringComparison.OrdinalIgnoreCase)
                        || string.Equals(GetAttr(ve, "Sensitive"), "1", StringComparison.Ordinal);
                    var readOnly = string.Equals(GetAttr(ve, "ReadOnly"), "True", StringComparison.OrdinalIgnoreCase);
                    var evalExpr = string.Equals(GetAttr(ve, "EvaluateAsExpression"), "True", StringComparison.OrdinalIgnoreCase);
                    TypeCode tc = TypeCode.String;
                    object? val = string.Empty;
                    foreach (XmlNode vvNode in ve.ChildNodes)
                    {
                        if (vvNode is XmlElement vve && vve.LocalName == "VariableValue")
                        {
                            var dtCode = GetAttr(vve, "DataType") ?? "8";
                            (tc, val) = dtCode switch
                            {
                                "3" => (TypeCode.Int32, int.TryParse(vve.InnerText, out var i32) ? (object)i32 : 0),
                                "20" => (TypeCode.Int64, long.TryParse(vve.InnerText, out var i64) ? (object)i64 : 0L),
                                "11" => (TypeCode.Boolean, string.Equals(vve.InnerText, "True", StringComparison.OrdinalIgnoreCase) || vve.InnerText == "-1"),
                                "13" => (TypeCode.Object, new object()),
                                _ => (TypeCode.String, vve.InnerText ?? string.Empty)
                            };
                        }
                    }
                    variables.Add(new SyntheticVariable
                    {
                        Namespace = ns,
                        Name = vName,
                        DataType = tc,
                        Value = val,
                        Sensitive = sensitive,
                        ReadOnly = readOnly,
                        EvaluateAsExpression = evalExpr
                    });
                }
            }
            else if (ce.LocalName == "PackageParameters")
            {
                foreach (XmlNode pNode in ce.ChildNodes)
                {
                    if (pNode is not XmlElement pe || pe.LocalName != "PackageParameter") continue;
                    var pName = GetAttr(pe, "ObjectName") ?? string.Empty;
                    string pVal = string.Empty;
                    foreach (XmlNode propNode in pe.ChildNodes)
                    {
                        if (propNode is XmlElement pr && pr.LocalName == "Property" && GetAttr(pr, "Name") == "ParameterValue")
                            pVal = pr.InnerText ?? string.Empty;
                    }
                    parameters.Add(new SyntheticParameter { Name = pName, DataType = TypeCode.String, Value = pVal });
                }
            }
            else if (ce.LocalName == "Executables")
            {
                foreach (XmlNode grand in ce.ChildNodes)
                {
                    if (grand is XmlElement ge && ge.LocalName == "Executable")
                        children.Add(BuildNode(packageType, ge, isSlow, parameters));
                }
            }
        }
        if (rootParameters is not null && variables.Count > 0)
            LastLoadedContainerVariables = variables;

        return Activator.CreateInstance(packageType, id, refId, name, disabled, children, isSlow, variables, parameters)!;
    }

    private static List<SyntheticVariable>? LastLoadedContainerVariables;

    public static string ExecuteNode(object node, object? variables, object? events)
    {
        var t = node.GetType();
        var disabled = (bool)(t.GetProperty("Disable")?.GetValue(node) ?? false);
        if (disabled) return "Success";

        var name = t.GetProperty("Name")?.GetValue(node)?.ToString() ?? "Node";
        var isSlow = (bool)(t.GetProperty("Slow")?.GetValue(node) ?? false);

        if (name == "MutateHybridVars" && variables is List<SyntheticVariable> varList)
        {
            var envVal = (t.GetProperty("Parameters")?.GetValue(node) as List<SyntheticParameter>)
                ?.FirstOrDefault(p => string.Equals(p.Name, "TargetEnv", StringComparison.OrdinalIgnoreCase))?.Value?.ToString() ?? "";
            var batchVar = varList.FirstOrDefault(v => string.Equals(v.Name, "BatchDate", StringComparison.OrdinalIgnoreCase));
            if (batchVar is not null)
                batchVar.Value = $"{batchVar.Value}@{envVal}";
            var countVar = varList.FirstOrDefault(v => string.Equals(v.Name, "StagingRowCount", StringComparison.OrdinalIgnoreCase));
            if (countVar is not null)
                countVar.Value = Convert.ToInt32(countVar.Value ?? 0) + 42;
            var pkVar = varList.FirstOrDefault(v => string.Equals(v.Name, "PrimaryKey", StringComparison.OrdinalIgnoreCase));
            if (pkVar is not null)
                pkVar.Value = Convert.ToInt32(pkVar.Value ?? 0) + 1;
            var bearerVar = varList.FirstOrDefault(v => string.Equals(v.Name, "InlineBearerNote", StringComparison.OrdinalIgnoreCase));
            if (bearerVar is not null)
                bearerVar.Value = "Authorization: Bearer supersecret_jwt_token_12345";
            var urlVar = varList.FirstOrDefault(v => string.Equals(v.Name, "InlineUrlCredNote", StringComparison.OrdinalIgnoreCase));
            if (urlVar is not null)
                urlVar.Value = "https://etl_user:SuperSecretPass!@api.internal/v1";
            var scopedVar = LastLoadedContainerVariables?.FirstOrDefault(v => string.Equals(v.Name, "ContainerScopedItem", StringComparison.OrdinalIgnoreCase));
            if (scopedVar is not null)
                scopedVar.Value = $"{scopedVar.Value}:done";
        }

        if (events is not null)
        {
            var et = events.GetType().GetInterfaces().FirstOrDefault(i => i.Name == "IDTSEvents") ?? events.GetType();
            var preArgs = new object?[] { node, true };
            et.GetMethod("OnPreExecute")?.Invoke(events, preArgs);

            if (isSlow)
            {
                var queryCancel = et.GetMethod("OnQueryCancel");
                for (var i = 0; i < 200; i++)
                {
                    if (queryCancel?.Invoke(events, null) is bool cancelled && cancelled)
                    {
                        var postCancelArgs = new object?[] { node, true };
                        et.GetMethod("OnPostExecute")?.Invoke(events, postCancelArgs);
                        return "Canceled";
                    }
                    Thread.Sleep(25);
                }
            }

            if (name == "Load FactSales")
            {
                et.GetMethod("OnWarning")?.Invoke(events, new object?[] { node, 1001, name, "36 unmatched rows diverted.", "", 0, "" });
                var customArgs = new object?[] { node, "OnPipelineRowsSent", "Rows sent", new object[] { "path-1", "Source -> Dest", "src", "OLE DB Source", "dst", "OLE DB Destination", 142800 }, name, true };
                et.GetMethod("OnCustomEvent")?.Invoke(events, customArgs);
            }
            if (name == "EmitScriptProxyPid")
            {
                var proxyArgs = new object?[] { node, "VariaScriptProxyDebuggerWait", "Script proxy active", new object[] { 88412 }, name, true };
                et.GetMethod("OnCustomEvent")?.Invoke(events, proxyArgs);
            }
        }

        if (t.GetProperty("Executables")?.GetValue(node) is List<object> children)
        {
            foreach (var child in children)
            {
                var childOutcome = ExecuteNode(child, variables, events);
                if (childOutcome == "Canceled") return "Canceled";
            }
        }

        if (events is not null)
        {
            var et = events.GetType().GetInterfaces().FirstOrDefault(i => i.Name == "IDTSEvents") ?? events.GetType();
            var postArgs = new object?[] { node, true };
            et.GetMethod("OnPostExecute")?.Invoke(events, postArgs);
        }

        return "Success";
    }

    private static string? GetAttr(XmlElement elem, string name)
    {
        var v = elem.GetAttribute(name, "www.microsoft.com/SqlServer/Dts");
        if (!string.IsNullOrEmpty(v)) return v;
        v = elem.GetAttribute("DTS:" + name);
        return string.IsNullOrEmpty(v) ? null : v;
    }
}
