using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using Varia.SsisHost.Execution;
using Varia.SsisHost.Handlers;
using Varia.SsisHost.Protocol;
using Varia.SsisHost.Runtime;

namespace Varia.SsisHost.Tests;

/// <summary>
/// Offline checks for PR 7F coalesce-safe local run span instrumentation:
/// - Sub-50 ms coalesced tasks preserve both startedAtMs &amp; endedAtMs on terminal NodeStatusItems
/// - Fast ForLoop/ForEachLoop iterations aggregate accurately in BuildOutcome nodeStats
/// - maxSpans = 2,000 cap sets spansTruncated while keeping nodeStats executionCount exact
/// - rowsPerSec calculation (including multi-hop non-double-counting and zero-duration safety)
/// </summary>
internal static class ExecutionPerfSpanChecks
{
    private class FakeExecutable
    {
        public string ID { get; set; } = string.Empty;
        public string RefId { get; set; } = string.Empty;
        public string Name { get; set; } = string.Empty;
        public string CreationName { get; set; } = "Microsoft.ExecuteSQLTask";
        public FakeExecutable? Parent { get; set; }
    }

    /// <summary>The bridge knows a package by its type name.</summary>
    private sealed class Package : FakeExecutable
    {
        public Package() => CreationName = string.Empty;
    }

    private enum FinalResult { Success, Failure, Completion, Canceled, Cancelled }
    private sealed class CompletedExecutable : FakeExecutable
    {
        public FinalResult ExecutionResult { get; set; }
    }

    public static void Run(Action<bool, string> check)
    {
        CheckSub50MsCoalescedTerminalTimestamps(check);
        CheckProgressRowCounts(check);
        CheckFinalExecutionResult(check);
        CheckLoopIterationAggregation(check);
        CheckPassNeverEndsAfterTheNextStarts(check);
        CheckChildPackageBelongsToItsCaller(check);
        CheckNodeIsNeverItsOwnAncestor(check);
        CheckMaxSpansCapAndTruncation(check);
        CheckRowsPerSecAndMultiHopAccounting(check);
        CheckParentRefIdResolutionUnclosedFlushAndRetryStatus(check);
        CheckFailureIsOneError(check);
        CheckExecutionHandlerBuildOutcomeSpans(check);
    }

    private static void CheckProgressRowCounts(Action<bool, string> check)
    {
        var emitted = new List<Dictionary<string, object?>>();
        using var batcher = new ExecutionEventBatcher("progress",
            (payload, _) => { if (payload is Dictionary<string, object?> dict) emitted.Add(dict); }, flushIntervalMs: 0);
        var bridge = new DtsEventsBridge(batcher, () => false);
        // Execute Process on SSIS 17 reports low = 0, high = 1 even for a process that only exits.
        var process = new FakeExecutable { Name = "Process", CreationName = "Microsoft.SqlServer.Dts.Tasks.ExecuteProcess.ExecuteProcess" };
        var flow = new FakeExecutable { Name = "Flow", CreationName = "SSIS.Pipeline.9" };
        bridge.Invoke("OnProgress", new object?[] { process, "Running", 0, 0, 1, "", true });
        bridge.Invoke("OnProgress", new object?[] { flow, "Copying", 25, 7, 1, "Source", true });
        batcher.FlushFinal();
        var logs = emitted.Where(e => (string?)e["type"] == "execution.log")
            .SelectMany(e => ((System.Collections.IEnumerable)e["entries"]!).Cast<Dictionary<string, object?>>()).ToList();
        check(logs.Count == 2 && (string?)logs[0]["message"] == "Running (0%)" && !logs[0].ContainsKey("rows"),
            "Execute Process keeps progress text without a synthetic 4,294,967,296-row count");
        check(logs.Count == 2 && logs[1].TryGetValue("rows", out var rows) && (long?)rows == 4_294_967_303L,
            "Data Flow progress retains both halves of a positive row count");
    }

    private static void CheckFinalExecutionResult(Action<bool, string> check)
    {
        void Run(string kind, FinalResult result, bool error, bool cancelled, string expected)
        {
            var emitted = new List<Dictionary<string, object?>>();
            using var batcher = new ExecutionEventBatcher("final-result",
                (payload, _) => { if (payload is Dictionary<string, object?> dict) emitted.Add(dict); }, flushIntervalMs: 0);
            var bridge = new DtsEventsBridge(batcher, () => cancelled);
            var task = new CompletedExecutable { ID = "{12345678-0000-0000-0000-000000000000}", Name = "Forced", CreationName = kind, ExecutionResult = result };
            bridge.Invoke("OnPreExecute", new object?[] { task, true });
            if (error) bridge.Invoke("OnError", new object?[] { task, 1, "", "Work failed", "", 0, "" });
            bridge.Invoke("OnPostExecute", new object?[] { task, true });
            batcher.FlushFinal();
            var node = emitted.Single(e => (string?)e["type"] == "execution.nodeStatus");
            var update = ((List<object?>)node["updates"]!).Cast<Dictionary<string, object?>>().Single();
            var perf = bridge.GetPerformanceOutcome();
            check((string?)update["status"] == expected && perf.Spans.Single().Status == expected && perf.NodeStats.Single().Status == expected,
                $"{kind} final {result} yields {expected} for live status, span and stats (error={error}, cancelled={cancelled})");
        }

        // SSIS can finish a forced failure without raising OnError or OnTaskFailed.
        Run("STOCK:SEQUENCE", FinalResult.Failure, false, false, "failed");
        Run("Microsoft.ExecuteSQLTask", FinalResult.Failure, false, false, "failed");
        Run("Microsoft.ExecuteSQLTask", FinalResult.Success, true, false, "succeeded");
        Run("Microsoft.ExecuteSQLTask", FinalResult.Completion, true, false, "failed");
        Run("Microsoft.ExecuteSQLTask", FinalResult.Canceled, false, false, "cancelled");
        Run("Microsoft.ExecuteSQLTask", FinalResult.Cancelled, false, false, "cancelled");
        Run("Microsoft.ExecuteSQLTask", FinalResult.Failure, false, true, "cancelled");
    }

    private static void CheckSub50MsCoalescedTerminalTimestamps(Action<bool, string> check)
    {
        var emitted = new List<Dictionary<string, object?>>();
        // Disable timer flush (flushIntervalMs: 0) to guarantee running -> succeeded coalesce into a single batch!
        using var batcher = new ExecutionEventBatcher(
            "run-coalesce",
            (payload, _) =>
            {
                if (payload is Dictionary<string, object?> dict) emitted.Add(dict);
            },
            flushIntervalMs: 0);

        var runStartTicks = Stopwatch.GetTimestamp() - (long)(Stopwatch.Frequency * 0.025); // 25ms before task starts
        var bridge = new DtsEventsBridge(batcher, () => false, runStartTicks: runStartTicks);

        var fastTask = new FakeExecutable
        {
            ID = "{11111111-1111-1111-1111-111111111111}",
            RefId = @"Package\Seq_Main\SQL_Fast",
            Name = "SQL_Fast",
            CreationName = "Microsoft.ExecuteSQLTask"
        };

        // Simulate sub-50 ms task starting and completing BEFORE any batch flush occurs.
        bridge.Invoke("OnPreExecute", new object?[] { fastTask, true });
        bridge.Invoke("OnPostExecute", new object?[] { fastTask, true });
        batcher.FlushFinal();

        var nodeEvents = emitted.Where(e => (string?)e["type"] == "execution.nodeStatus").ToList();
        check(nodeEvents.Count == 1, "Sub-50ms running -> succeeded coalesced into a single nodeStatus event");

        var updates = nodeEvents[0]["updates"] as List<object?>;
        check(updates is not null && updates.Count == 1, "Single coalesced update emitted for fast task");

        var update = updates![0] as Dictionary<string, object?>;
        check(update is not null, "Coalesced update is a dictionary");
        check((string?)update!["status"] == "succeeded", "Coalesced terminal status is succeeded");
        check(update.ContainsKey("startedAtMs") && update["startedAtMs"] is long, "Terminal status carries startedAtMs even when running was coalesced");
        check(update.ContainsKey("endedAtMs") && update["endedAtMs"] is long, "Terminal status carries endedAtMs");
        var started = (long)update["startedAtMs"]!;
        var ended = (long)update["endedAtMs"]!;
        check(started >= 15 && ended >= started, $"Coalesced timestamps are monotonic and non-zero offset (started={started}ms, ended={ended}ms)");

        var perf = bridge.GetPerformanceOutcome();
        check(perf.Spans.Count == 1, "Completed span recorded for sub-50ms task");
        check(perf.Spans[0].StartedAtMs == started && perf.Spans[0].EndedAtMs == ended, "Span start/end matches terminal status timestamps");
        check(perf.Spans[0].ParentNodeId == @"Package\Seq_Main", "ParentNodeId derived from RefId hierarchy");
        check(perf.Spans[0].Kind == "ExecuteSql", "Kind inferred as ExecuteSql");
    }

    private static void CheckLoopIterationAggregation(Action<bool, string> check)
    {
        using var batcher = new ExecutionEventBatcher("run-loop", (_, _) => { }, flushIntervalMs: 0);
        var bridge = new DtsEventsBridge(batcher, () => false, runStartTicks: Stopwatch.GetTimestamp());

        var loopContainer = new FakeExecutable
        {
            ID = "{22222222-2222-2222-2222-222222222222}",
            RefId = @"Package\FEL_Partitions",
            Name = "FEL_Partitions",
            CreationName = "STOCK:FOREACHLOOP"
        };
        var loopChild = new FakeExecutable
        {
            ID = "{33333333-3333-3333-3333-333333333333}",
            RefId = @"Package\FEL_Partitions\DFT_LoadPartition",
            Name = "DFT_LoadPartition",
            CreationName = "Microsoft.Pipeline",
            Parent = loopContainer
        };

        bridge.Invoke("OnPreExecute", new object?[] { loopContainer, true });
        for (var i = 0; i < 12; i++)
        {
            bridge.Invoke("OnPreExecute", new object?[] { loopChild, true });
            bridge.Invoke("OnPostExecute", new object?[] { loopChild, true });
        }
        bridge.Invoke("OnPostExecute", new object?[] { loopContainer, true });

        var perf = bridge.GetPerformanceOutcome();
        check(!perf.SpansTruncated, "13 spans not truncated");
        check(perf.TotalSpanCount == 13, $"TotalSpanCount is 13 (got {perf.TotalSpanCount})");
        check(perf.Spans.Count == 13, $"Spans list preserves all 12 loop iterations + container (got {perf.Spans.Count})");

        var childStat = perf.NodeStats.FirstOrDefault(s => s.NodeId == loopChild.ID);
        check(childStat is not null, "Aggregated nodeStat exists for loop child");
        check(childStat!.ExecutionCount == 12, $"Loop child executionCount is 12 (got {childStat.ExecutionCount})");
        check(childStat.ParentNodeId == loopContainer.ID, "Loop child parentNodeId links to ForEachLoop container ID");
        check(childStat.MinStartMs <= childStat.MaxEndMs, "Aggregated minStartMs <= maxEndMs");
        check(childStat.Kind == "DataFlow", "Loop child kind inferred as DataFlow");

        var containerStat = perf.NodeStats.FirstOrDefault(s => s.NodeId == loopContainer.ID);
        check(containerStat is not null && containerStat.Kind == "ForEachLoop" && containerStat.ExecutionCount == 1, "ForEachLoop container aggregated cleanly");
    }

    private static void CheckPassNeverEndsAfterTheNextStarts(Action<bool, string> check)
    {
        using var batcher = new ExecutionEventBatcher("run-rounding", (_, _) => { }, flushIntervalMs: 0);
        var bridge = new DtsEventsBridge(batcher, () => false, runStartTicks: Stopwatch.GetTimestamp());
        var task = new FakeExecutable { ID = "{66666666-6666-6666-6666-666666666666}", RefId = @"Package\Loop\Step", Name = "Step" };
        // Passes of a fraction of a millisecond land on every rounding of start, end and duration.
        for (var i = 0; i < 400; i++)
        {
            var until = Stopwatch.GetTimestamp() + Stopwatch.Frequency * (3 + i % 7) / 10_000;
            bridge.Invoke("OnPreExecute", new object?[] { task, true });
            while (Stopwatch.GetTimestamp() < until) { }
            bridge.Invoke("OnPostExecute", new object?[] { task, true });
        }

        var spans = bridge.GetPerformanceOutcome().Spans;
        check(spans.Count == 400 && spans.All(s => s.DurationMs == s.EndedAtMs - s.StartedAtMs),
            "A pass's duration is its rounded end minus its rounded start");
        check(Enumerable.Range(1, spans.Count - 1).All(i => spans[i - 1].EndedAtMs <= spans[i].StartedAtMs),
            "A pass never ends after the next pass of the same task starts");
    }

    private static void CheckChildPackageBelongsToItsCaller(Action<bool, string> check)
    {
        var emitted = new List<Dictionary<string, object?>>();
        using var batcher = new ExecutionEventBatcher("run-child", (payload, _) => emitted.Add((Dictionary<string, object?>)payload), flushIntervalMs: 0);
        var bridge = new DtsEventsBridge(batcher, () => false, runStartTicks: Stopwatch.GetTimestamp());
        FakeExecutable Call(string id, FakeExecutable parent) =>
            new() { ID = id, RefId = @"\Package\" + id, Name = id, CreationName = "Microsoft.ExecutePackageTask", Parent = parent };
        void Fire(string method, FakeExecutable exec) => bridge.Invoke(method, new object?[] { exec, true });

        var caller = new Package { ID = "{P}", RefId = @"\Package", Name = "Caller" };
        var child = new Package { ID = "{C}", RefId = @"\Package", Name = "Child" };
        var step = new FakeExecutable { ID = "{STEP}", RefId = @"\Package\Step", Name = "Step", Parent = child };
        var first = Call("{ONE}", caller);
        var second = Call("{TWO}", caller);
        Fire("OnPreExecute", caller);
        foreach (var call in new[] { first, second })
        {
            foreach (var exec in new[] { call, child, step }) Fire("OnPreExecute", exec);
            foreach (var exec in new[] { step, child, call }) Fire("OnPostExecute", exec);
        }
        Fire("OnPostExecute", caller);
        batcher.FlushFinal();

        var spans = bridge.GetPerformanceOutcome().Spans;
        check(spans.Where(s => s.NodeId == "{C}").Select(s => s.ParentNodeId).SequenceEqual(new[] { "{ONE}", "{TWO}" })
            && spans.Single(s => s.NodeId == "{P}").ParentNodeId is null,
            "A child package belongs to the Execute Package Task that runs it, and the package of the run to none");
        var updates = emitted.Where(e => (string?)e["type"] == "execution.nodeStatus").SelectMany(e => (List<object?>)e["updates"]!)
            .Cast<Dictionary<string, object?>>().GroupBy(u => (string)u["executableId"]!).ToDictionary(g => g.Key, g => g.Last());
        check((string?)updates["{STEP}"]["parentNodeId"] == "{C}" && (string?)updates["{C}"]["parentNodeId"] == "{TWO}" && (string?)updates["{C}"]["kind"] == "Package"
            && !updates["{P}"].ContainsKey("parentNodeId"),
            "Status updates name the node that each executable runs in");
        check((string?)updates["{ONE}"]["kind"] == "ExecutePackage", "A task that runs a package has its own kind");
    }

    private static void CheckNodeIsNeverItsOwnAncestor(Action<bool, string> check)
    {
        // Runs the packages as nested calls: each entry starts inside the one before it, and all end in reverse.
        static Dictionary<string, string?> ParentsAfter(params FakeExecutable[][] chains)
        {
            using var batcher = new ExecutionEventBatcher("run-recursion", (_, _) => { }, flushIntervalMs: 0);
            var bridge = new DtsEventsBridge(batcher, () => false, runStartTicks: Stopwatch.GetTimestamp());
            foreach (var chain in chains)
            {
                foreach (var exec in chain) bridge.Invoke("OnPreExecute", new object?[] { exec, true });
                foreach (var exec in chain.Reverse()) bridge.Invoke("OnPostExecute", new object?[] { exec, true });
            }
            return bridge.GetPerformanceOutcome().NodeStats.ToDictionary(s => s.NodeId, s => s.ParentNodeId);
        }
        static Package Pack(string id) => new() { ID = id, RefId = @"\Package", Name = id };
        static FakeExecutable Node(string id, FakeExecutable parent, string creationName) =>
            new() { ID = id, RefId = parent.RefId + @"\" + id, Name = id, CreationName = creationName, Parent = parent };
        const string call = "Microsoft.ExecutePackageTask";

        var run = Pack("{P}");
        var callSelf = Node("{CALL}", run, call);
        var self = ParentsAfter(new[] { run, callSelf, run, callSelf, run });
        check(self["{P}"] is null && self["{CALL}"] == "{P}", "A package that calls itself stays the package of the run");

        var child = Pack("{C}");
        var callChild = Node("{CHILD}", run, call);
        var callAgain = Node("{AGAIN}", child, call);
        var inner = ParentsAfter(new[] { run, callChild, child, callAgain, child });
        check(inner["{P}"] is null && inner["{CHILD}"] == "{P}" && inner["{C}"] == "{CHILD}" && inner["{AGAIN}"] == "{C}",
            "A child package that calls itself stays under the task that first called it");

        // The copy has its own id but kept those of its loop and its task, which calls a third package.
        var loop = Node("{LOOP}", run, "STOCK:FORLOOP");
        var copy = Pack("{COPY}");
        var copiedLoop = Node("{LOOP}", copy, "STOCK:FORLOOP");
        var last = Pack("{LAST}");
        var copied = ParentsAfter(new[] { run, loop, Node("{STEP}", loop, call), copy, copiedLoop, Node("{STEP}", copiedLoop, call), last });
        check(copied["{P}"] is null && copied["{LOOP}"] == "{P}" && copied["{STEP}"] == "{LOOP}" && copied["{COPY}"] == "{STEP}" && copied["{LAST}"] == "{STEP}",
            "The tasks of a copied package that kept their ids stay where the caller has them");
    }

    private static void CheckMaxSpansCapAndTruncation(Action<bool, string> check)
    {
        using var batcher = new ExecutionEventBatcher("run-cap", (_, _) => { }, flushIntervalMs: 0);
        var bridge = new DtsEventsBridge(batcher, () => false, runStartTicks: Stopwatch.GetTimestamp());
        check(DtsEventsBridge.MaxSpans == 2_000, "MaxSpans constant is 2,000");

        var task = new FakeExecutable
        {
            ID = "{44444444-4444-4444-4444-444444444444}",
            RefId = @"Package\FL_Fast\SQL_Step",
            Name = "SQL_Step"
        };

        const int totalIterations = 2_050;
        for (var i = 0; i < totalIterations; i++)
        {
            bridge.Invoke("OnPreExecute", new object?[] { task, true });
            bridge.Invoke("OnPostExecute", new object?[] { task, true });
        }

        var perf = bridge.GetPerformanceOutcome();
        check(perf.SpansTruncated, "Exceeding 2,000 spans sets spansTruncated=true");
        check(perf.Spans.Count == 2_000, $"Bounded spans list caps strictly at 2,000 (got {perf.Spans.Count})");
        check(perf.TotalSpanCount == totalIterations, $"TotalSpanCount reports full {totalIterations} (got {perf.TotalSpanCount})");
        var stat = perf.NodeStats.First(s => s.NodeId == task.ID);
        check(stat.ExecutionCount == totalIterations, $"Node aggregate executionCount remains exact ({stat.ExecutionCount}) despite span truncation");
    }

    private static void CheckRowsPerSecAndMultiHopAccounting(Action<bool, string> check)
    {
        check(DtsEventsBridge.ComputeRowsPerSec(50_000, 1_000) == 50_000.0, "50,000 rows in 1,000ms = 50,000 rows/sec");
        check(DtsEventsBridge.ComputeRowsPerSec(25_000, 500) == 50_000.0, "25,000 rows in 500ms = 50,000 rows/sec");
        check(DtsEventsBridge.ComputeRowsPerSec(10_000, 0) is null, "Zero duration returns null rowsPerSec (no division by zero)");
        check(DtsEventsBridge.ComputeRowsPerSec(0, 500) is null, "Zero rows returns null rowsPerSec");
        check(DtsEventsBridge.ComputeRowsPerSec(null, 500) is null, "Null rows returns null rowsPerSec");

        using var batcher = new ExecutionEventBatcher("run-rows", (_, _) => { }, flushIntervalMs: 0);
        var bridge = new DtsEventsBridge(batcher, () => false, runStartTicks: Stopwatch.GetTimestamp());
        var dft = new FakeExecutable
        {
            ID = "{55555555-5555-5555-5555-555555555555}",
            RefId = @"Package\DFT_Orders",
            Name = "DFT_Orders",
            CreationName = "Microsoft.Pipeline"
        };

        bridge.Invoke("OnPreExecute", new object?[] { dft, true });
        // Multi-hop pipeline: Hop 1 sends 2 buffers (40k + 60k = 100k), Hop 2 sends 100k.
        // Task rowsProcessed should be max path rows (100k), NOT double-counted (200k).
        bridge.Invoke("OnCustomEvent", new object?[]
        {
            dft, "OnPipelineRowsSent", "", new object?[] { "p1", "Src->Xform", "s1", "OLE_SRC", "d1", "DER_Clean", 40_000L }, "Pipeline", true
        });
        bridge.Invoke("OnCustomEvent", new object?[]
        {
            dft, "OnPipelineRowsSent", "", new object?[] { "p1", "Src->Xform", "s1", "OLE_SRC", "d1", "DER_Clean", 60_000L }, "Pipeline", true
        });
        bridge.Invoke("OnCustomEvent", new object?[]
        {
            dft, "OnPipelineRowsSent", "", new object?[] { "p2", "Xform->Dst", "d1", "DER_Clean", "d2", "OLE_DST", 100_000L }, "Pipeline", true
        });
        bridge.Invoke("OnPostExecute", new object?[] { dft, true });

        var perf = bridge.GetPerformanceOutcome();
        var stat = perf.NodeStats.First(s => s.NodeId == dft.ID);
        check(stat.RowsProcessed == 100_000L, $"Multi-hop Data Flow task rowsProcessed avoids double-counting (got {stat.RowsProcessed})");
        check(perf.Spans[0].RowsProcessed == 100_000L, "Span carries exact rowsProcessed");
    }

    private static void CheckParentRefIdResolutionUnclosedFlushAndRetryStatus(Action<bool, string> check)
    {
        // 1. Child with null Parent object derives parentRefId ("Package\Seq_Parallel") which must resolve
        //    to parent's canonical GUID NodeId in both Spans and NodeStats.
        using var batcher = new ExecutionEventBatcher("run-resolve", (_, _) => { }, flushIntervalMs: 0);
        var bridge = new DtsEventsBridge(batcher, () => false, runStartTicks: Stopwatch.GetTimestamp());
        var seq = new FakeExecutable
        {
            ID = "{66666666-6666-6666-6666-666666666666}",
            RefId = @"Package\Seq_Parallel",
            Name = "Seq_Parallel",
            CreationName = "STOCK:SEQUENCE"
        };
        var childWithoutParentObj = new FakeExecutable
        {
            ID = "{77777777-7777-7777-7777-777777777777}",
            RefId = @"Package\Seq_Parallel\SQL_Child",
            Name = "SQL_Child",
            Parent = null
        };
        var unclosedCancelled = new FakeExecutable
        {
            ID = "{88888888-8888-8888-8888-888888888888}",
            RefId = @"Package\Seq_Parallel\SQL_Aborted",
            Name = "SQL_Aborted",
            Parent = null
        };
        var unclosedFailed = new FakeExecutable
        {
            ID = "{99999999-9999-9999-9999-999999999999}",
            RefId = @"Package\Seq_Parallel\SQL_FailedNoPost",
            Name = "SQL_FailedNoPost",
            Parent = null
        };

        bridge.Invoke("OnPreExecute", new object?[] { seq, true });

        // Iteration 1 fails, Iteration 2 succeeds -> OnPreExecute must clear failedNodes so iter 2 is 'succeeded'
        bridge.Invoke("OnPreExecute", new object?[] { childWithoutParentObj, true });
        bridge.Invoke("OnTaskFailed", new object?[] { childWithoutParentObj });
        bridge.Invoke("OnPostExecute", new object?[] { childWithoutParentObj, true });

        bridge.Invoke("OnPreExecute", new object?[] { childWithoutParentObj, true });
        bridge.Invoke("OnPostExecute", new object?[] { childWithoutParentObj, true });

        // Start two tasks that never receive OnPostExecute (one cancelled/aborted, one failed)
        bridge.Invoke("OnPreExecute", new object?[] { unclosedCancelled, true });
        bridge.Invoke("OnPreExecute", new object?[] { unclosedFailed, true });
        bridge.Invoke("OnTaskFailed", new object?[] { unclosedFailed });

        bridge.Invoke("OnPostExecute", new object?[] { seq, true });

        var perf = bridge.GetPerformanceOutcome();
        var childSpans = perf.Spans.Where(s => s.NodeId == childWithoutParentObj.ID).ToList();
        check(childSpans.Count == 2, $"Retry child recorded 2 spans (got {childSpans.Count})");
        check(childSpans[0].Status == "failed" && childSpans[1].Status == "succeeded",
            $"Subsequent succeeding iteration clears prior failedNodes flag (got {childSpans[0].Status}, {childSpans[1].Status})");
        check(childSpans.All(s => s.ParentNodeId == seq.ID),
            $"Child span parentRefId resolved to canonical parent GUID {seq.ID} (got {childSpans[0].ParentNodeId})");

        var childStat = perf.NodeStats.First(s => s.NodeId == childWithoutParentObj.ID);
        check(childStat.ParentNodeId == seq.ID,
            $"Child nodeStat parentRefId resolved to canonical parent GUID {seq.ID} (got {childStat.ParentNodeId})");

        var abortedSpan = perf.Spans.FirstOrDefault(s => s.NodeId == unclosedCancelled.ID);
        check(abortedSpan is not null && abortedSpan.Status == "cancelled" && abortedSpan.ParentNodeId == seq.ID,
            $"Unclosed active span flushed as cancelled with resolved parent GUID (got {abortedSpan?.Status}, parent={abortedSpan?.ParentNodeId})");

        var failedNoPostSpan = perf.Spans.FirstOrDefault(s => s.NodeId == unclosedFailed.ID);
        check(failedNoPostSpan is not null && failedNoPostSpan.Status == "failed",
            $"Unclosed failed span without OnPostExecute flushed as failed (got {failedNoPostSpan?.Status})");
    }

    /// <summary>Varia's own lines about a failed task are errors only when SSIS gave no error of its own for it.</summary>
    private static void CheckFailureIsOneError(Action<bool, string> check)
    {
        var emitted = new List<Dictionary<string, object?>>();
        using var batcher = new ExecutionEventBatcher(
            "run-errors",
            (payload, _) => { if (payload is Dictionary<string, object?> dict) emitted.Add(dict); },
            flushIntervalMs: 0);
        var bridge = new DtsEventsBridge(batcher, () => false);
        FakeExecutable Task(string digit, string container) => new()
        {
            ID = "{" + new string(digit[0], 8) + "-0000-0000-0000-000000000000}",
            RefId = $@"Package\{container}\Load",
            Name = "Load",
        };
        List<(string Level, string Message)> Run(FakeExecutable task, bool error, bool taskFailed)
        {
            emitted.Clear();
            bridge.Invoke("OnPreExecute", new object?[] { task, true });
            if (error) bridge.Invoke("OnError", new object?[] { task, -1073647612, "", "Division by zero.", "", 0, "" });
            if (taskFailed) bridge.Invoke("OnTaskFailed", new object?[] { task });
            bridge.Invoke("OnPostExecute", new object?[] { task, true });
            batcher.Flush(essential: true);
            return emitted
                .Where(e => (string?)e["type"] == "execution.log")
                .SelectMany(e => ((System.Collections.IEnumerable)e["entries"]!).Cast<Dictionary<string, object?>>())
                .Select(e => ((string)e["level"]!, (string)e["message"]!))
                .ToList();
        }
        string Errors(List<(string Level, string Message)> log) => string.Join("; ", log.Where(e => e.Level == "error").Select(e => e.Message));

        var first = Task("a", "One");
        var both = Run(first, error: true, taskFailed: true);
        check(Errors(both) == "Division by zero." && both.Any(e => e.Message == "Task 'Load' failed.") && both.Any(e => e.Message.StartsWith("Finished 'Load' (failed", StringComparison.Ordinal)),
            "A task that SSIS reported an error for has no further error of Varia's own: " + Errors(both));
        check(Errors(Run(first, error: true, taskFailed: false)) == "Division by zero.", "Nor has one that only ends as failed");
        // The next pass, and a task of the same name, start afresh.
        check(Errors(Run(first, error: false, taskFailed: true)) == "Task 'Load' failed.", "A failure that SSIS gives no error for stays one error");
        Run(first, error: true, taskFailed: false);
        check(Errors(Run(Task("b", "Two"), error: false, taskFailed: true)) == "Task 'Load' failed.", "An error of a task of the same name does not hide it");
        var perf = bridge.GetPerformanceOutcome();
        check(perf.Spans.Count == 5 && perf.Spans.All(s => s.Status == "failed") && bridge.ErrorCount == 3, "Every one of these runs is still a failed one");
    }

    private static void CheckExecutionHandlerBuildOutcomeSpans(Action<bool, string> check)
    {
        // Verify ExecutionRunHandler always includes spans, nodeStats, spansTruncated, totalSpanCount in BuildOutcome
        // (even on early unsupported return) so wire responses stay schema-consistent.
        var emptyLocator = new MissingDtsLocator();
        using var stageStore = new StageStore();
        var handler = new ExecutionRunHandler(
            stageStore,
            new RuntimeAssemblyLoader(emptyLocator),
            new DynamicAdapterEmitter("Varia.SsisHost.Tests.PerfAdapters"),
            new ExecutionRegistry());

        using var ctx = new RequestContext(1, ExecutionRunHandler.MethodName, 5000);
        var xmlB64 = Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes("<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"0\" />"));
        var res = handler.HandleAsync(new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["trusted"] = true,
            ["runId"] = "perf-outcome-check",
            ["scope"] = "package",
            ["packageXmlBase64"] = xmlB64,
            ["targetBand"] = "16.0"
        }, ctx).GetAwaiter().GetResult() as Dictionary<string, object?>;

        check(res is not null, "ExecutionRunHandler returned outcome map");
        check(res!["spans"] is List<object?>, "BuildOutcome includes spans list");
        check(res["nodeStats"] is List<object?>, "BuildOutcome includes nodeStats list");
        check(res["spansTruncated"] is bool b && !b, "BuildOutcome includes spansTruncated=false");
        check(res["totalSpanCount"] is long tc && tc == 0L, "BuildOutcome includes totalSpanCount=0");
    }

    private sealed class MissingDtsLocator : IManagedDtsLocator
    {
        public IReadOnlyList<ManagedDtsBandInfo> ProbeBands() => Array.Empty<ManagedDtsBandInfo>();
        public System.Reflection.Assembly LoadBand(string targetBand) => throw new System.IO.FileNotFoundException("Not installed");
    }
}
