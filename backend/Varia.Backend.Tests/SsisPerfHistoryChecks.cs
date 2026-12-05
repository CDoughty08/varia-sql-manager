using System.Text.Json;
using Varia.Backend;
using Varia.Backend.Ssis;
using Varia.Backend.SsisStudio;
using Varia.Ssis.Core;

namespace Varia.Backend.Tests;

/// <summary>
/// Offline checks for PR 7F Execution Performance Heat Map &amp; Parallel Container Gantt Timeline:
/// - Critical-path calculation (sequential, parallel branches, diamond, nested containers, loop iterations)
/// - Peak parallelism sweep-line
/// - SSISDB path / name / GUID (DTSID) / parent-disambiguated node matching
/// - Baseline regression delta calculation &amp; zero-division / missing-baseline edge cases
/// - SsisPerfHistoryService direct delegation to SsisService.PackageRunsAsync &amp; ExecutionAsync
/// </summary>
static class SsisPerfHistoryChecks
{
    public const string Argument = "--ssis-perf-history";

    public static async Task RunAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        CheckCriticalPathCalculations(check);
        CheckPeakParallelism(check);
        CheckBaselineDeltaAndHeatTiers(check);
        CheckNodeMatchingAndDataFlowMapping(check);
        await CheckServiceDelegationAndValidationAsync(check, json).ConfigureAwait(false);
    }

    private static void CheckCriticalPathCalculations(Action<bool, string> check)
    {
        // 1. Sequential chain: A (0..100) -> B (100..300) -> C (300..420)
        var seq = SsisPerfAnalyzer.ComputeCriticalPath(
        [
            new("s1", "A", null, 0, 100, 100, false),
            new("s2", "B", null, 100, 300, 200, false),
            new("s3", "C", null, 300, 420, 120, false),
        ]);
        check(seq.CriticalPathMs == 420, $"Sequential critical path is 420ms (got {seq.CriticalPathMs})");
        check(seq.CriticalNodeIds.SetEquals(["A", "B", "C"]), "All 3 sequential nodes are on critical path");

        // 2. Parallel diamond: Init (0..50) -> Fast (50..120) || Slow (50..280) -> Finalize (280..330)
        var diamond = SsisPerfAnalyzer.ComputeCriticalPath(
        [
            new("init", "Init", null, 0, 50, 50, false),
            new("fast", "Fast", null, 50, 120, 70, false),
            new("slow", "Slow", null, 50, 280, 230, false),
            new("end", "Finalize", null, 280, 330, 50, false),
        ]);
        check(diamond.CriticalPathMs == 330, $"Diamond critical path is 330ms (got {diamond.CriticalPathMs})");
        check(diamond.CriticalNodeIds.Contains("Init") && diamond.CriticalNodeIds.Contains("Slow") && diamond.CriticalNodeIds.Contains("Finalize"), "Init -> Slow -> Finalize are critical");
        check(!diamond.CriticalNodeIds.Contains("Fast"), "Fast parallel branch is NOT on critical path");

        // 3. Nested parallel containers: SeqFast (0..120) || SeqSlow (0..500) -> inside SeqSlow: ChildFast (10..80) || ChildSlow (10..490)
        var nested = SsisPerfAnalyzer.ComputeCriticalPath(
        [
            new("sf", "SeqFast", null, 0, 120, 120, true),
            new("sfc", "SeqFastChild", "SeqFast", 5, 115, 110, false),
            new("ss", "SeqSlow", null, 0, 500, 500, true),
            new("cf", "ChildFast", "SeqSlow", 10, 80, 70, false),
            new("cs", "ChildSlow", "SeqSlow", 10, 490, 480, false),
        ]);
        check(nested.CriticalPathMs == 500, $"Nested container critical path is 500ms (got {nested.CriticalPathMs})");
        check(nested.CriticalNodeIds.Contains("SeqSlow") && nested.CriticalNodeIds.Contains("ChildSlow"), "Critical container and its blocking child are both marked critical");
        check(!nested.CriticalNodeIds.Contains("SeqFast") && !nested.CriticalNodeIds.Contains("SeqFastChild") && !nested.CriticalNodeIds.Contains("ChildFast"), "Non-blocking sibling container and children are NOT critical");

        // 4. Loop iterations inside a ForEachLoop container
        var loop = SsisPerfAnalyzer.ComputeCriticalPath(
        [
            new("fel", "FEL_Regions", null, 0, 450, 450, true),
            new("it1", "DFT_Region", "FEL_Regions", 10, 100, 90, false),
            new("it2", "DFT_Region", "FEL_Regions", 110, 220, 110, false),
            new("it3", "DFT_Region", "FEL_Regions", 230, 440, 210, false),
        ]);
        check(loop.CriticalSpanIds.SetEquals(["fel", "it1", "it2", "it3"]), "All sequential loop iterations inside critical ForEachLoop are marked critical");

        // 5. Root Package wrapper span delegates CriticalPathMs to its child blocking chain (never inflated to 100% Package wall time)
        var pkgWrapped = SsisPerfAnalyzer.ComputeCriticalPath(
        [
            new("pkg", "PkgRoot", null, 0, 1000, 1000, IsContainer: true, IsPackageRoot: true),
            new("init", "Init", "PkgRoot", 0, 100, 100, false),
            new("fast", "Fast", "PkgRoot", 100, 200, 100, false),
            new("slow", "Slow", "PkgRoot", 100, 600, 500, false),
            new("end", "Finalize", "PkgRoot", 800, 900, 100, false),
        ]);
        check(pkgWrapped.CriticalPathMs == 700, $"Root Package wrapper delegates critical path to child chain 700ms, not 1000ms wall (got {pkgWrapped.CriticalPathMs})");
        check(pkgWrapped.CriticalNodeIds.Contains("Init") && pkgWrapped.CriticalNodeIds.Contains("Slow") && pkgWrapped.CriticalNodeIds.Contains("Finalize"), "Child blocking chain inside Package marked critical");
        check(!pkgWrapped.CriticalNodeIds.Contains("Fast"), "Fast branch inside Package is NOT critical");

        // 6. Empty input
        var empty = SsisPerfAnalyzer.ComputeCriticalPath([]);
        check(empty.CriticalPathMs == 0 && empty.CriticalSpanIds.Count == 0, "Empty span list yields 0ms critical path");
    }

    private static void CheckPeakParallelism(Action<bool, string> check)
    {
        // Back-to-back sequential tasks at identical boundary timestamp [0,100], [100,200] => parallelism 1
        var seqPeak = SsisPerfAnalyzer.ComputePeakParallelism(
        [
            new("a", "A", null, 0, 100, 100, false),
            new("b", "B", null, 100, 200, 100, false),
        ]);
        check(seqPeak == 1, $"Back-to-back tasks have peak parallelism 1 (got {seqPeak})");

        // 3 overlapping leaf tasks inside a parent container => container excluded, leaf peak = 3
        var parPeak = SsisPerfAnalyzer.ComputePeakParallelism(
        [
            new("c", "Seq", null, 0, 500, 500, true),
            new("t1", "T1", "Seq", 10, 200, 190, false),
            new("t2", "T2", "Seq", 50, 300, 250, false),
            new("t3", "T3", "Seq", 100, 180, 80, false),
        ]);
        check(parPeak == 3, $"3 overlapping leaf tasks inside container yield peak parallelism 3 (got {parPeak})");

        check(SsisPerfAnalyzer.ComputePeakParallelism([]) == 0, "Empty spans yield peak parallelism 0");
    }

    private static void CheckBaselineDeltaAndHeatTiers(Action<bool, string> check)
    {
        // Regression (+42% vs avg)
        var reg = SsisPerfAnalyzer.ComputeBaselineDelta(1420, 1000);
        check(reg.DeltaMs == 420 && reg.DeltaPercent == 42.0 && reg.RegressionSeverity == "regression", "+42% classified as regression");

        // Slower (+15% vs avg)
        var slower = SsisPerfAnalyzer.ComputeBaselineDelta(1150, 1000);
        check(slower.DeltaPercent == 15.0 && slower.RegressionSeverity == "slower", "+15% classified as slower");

        // Normal (+4% vs avg)
        var normal = SsisPerfAnalyzer.ComputeBaselineDelta(1040, 1000);
        check(normal.DeltaPercent == 4.0 && normal.RegressionSeverity == "normal", "+4% classified as normal");

        // Faster (-25% vs avg)
        var faster = SsisPerfAnalyzer.ComputeBaselineDelta(750, 1000);
        check(faster.DeltaPercent == -25.0 && faster.RegressionSeverity == "faster", "-25% classified as faster");

        // Zero-division & missing baseline edge cases
        var zeroBase = SsisPerfAnalyzer.ComputeBaselineDelta(500, 0);
        check(zeroBase.DeltaPercent is null && zeroBase.DeltaMs is null && zeroBase.RegressionSeverity == "none", "Zero baseline safely returns null deltaPercent without division by zero");

        var missingBase = SsisPerfAnalyzer.ComputeBaselineDelta(500, null);
        check(missingBase.DeltaPercent is null && missingBase.BaselineDurationMs is null && missingBase.RegressionSeverity == "none", "Missing baseline safely returns none");

        // Heat tiers
        var (coolI, coolT) = SsisPerfAnalyzer.ComputeHeat(100, 1000, "succeeded", false);
        check(coolI == 0.1 && coolT == "cool", "10% share is cool");
        var (_, warmT) = SsisPerfAnalyzer.ComputeHeat(300, 1000, "succeeded", false);
        check(warmT == "warm", "30% share is warm");
        var (_, hotT) = SsisPerfAnalyzer.ComputeHeat(550, 1000, "succeeded", false);
        check(hotT == "hot", "55% share is hot");
        var (_, critT) = SsisPerfAnalyzer.ComputeHeat(850, 1000, "succeeded", true);
        check(critT == "critical", "85% share is critical");
        var (_, failedT) = SsisPerfAnalyzer.ComputeHeat(50, 1000, "failed", false);
        check(failedT == "critical", "Failed task escalates to critical heat tier");
        var (zeroI, zeroT) = SsisPerfAnalyzer.ComputeHeat(0, 0, "succeeded", false);
        check(zeroI == 0.0 && zeroT == "cool", "Zero maxDurationMs stays safe");
    }

    private static void CheckNodeMatchingAndDataFlowMapping(Action<bool, string> check)
    {
        var nodes = new List<SsisPerfIndexedNode>
        {
            new("{00000000-0000-0000-0000-000000000001}", "{00000000-0000-0000-0000-000000000001}", "Package", "OrdersLoad", "Package", null, null, true, "controlFlow", null),
            new("{11111111-1111-1111-1111-111111111111}", "{11111111-1111-1111-1111-111111111111}", @"Package\Seq_Staging", "Seq_Staging", "Sequence", null, "OrdersLoad", true, "controlFlow", null),
            new("{22222222-2222-2222-2222-222222222222}", "{22222222-2222-2222-2222-222222222222}", @"Package\Seq_Staging\DFT_Orders", "DFT_Orders", "DataFlow", "{11111111-1111-1111-1111-111111111111}", "Seq_Staging", false, "controlFlow", null),
            new("{33333333-3333-3333-3333-333333333333}", "{33333333-3333-3333-3333-333333333333}", @"Package\Seq_A\SQL_Cleanup", "SQL_Cleanup", "ExecuteSql", "seqA", "Seq_A", false, "controlFlow", null),
            new("{44444444-4444-4444-4444-444444444444}", "{44444444-4444-4444-4444-444444444444}", @"Package\Seq_B\SQL_Cleanup", "SQL_Cleanup", "ExecuteSql", "seqB", "Seq_B", false, "controlFlow", null),
            new(@"Package\Seq_Staging\DFT_Orders\OLE_SRC_Orders", null, @"Package\Seq_Staging\DFT_Orders\OLE_SRC_Orders", "OLE_SRC_Orders", "DataFlowComponent", "{22222222-2222-2222-2222-222222222222}", "DFT_Orders", false, "dataFlow", "{22222222-2222-2222-2222-222222222222}"),
            new(@"Package\Seq_Staging\DFT_Orders\OLE_DST_Warehouse", null, @"Package\Seq_Staging\DFT_Orders\OLE_DST_Warehouse", "OLE_DST_Warehouse", "DataFlowComponent", "{22222222-2222-2222-2222-222222222222}", "DFT_Orders", false, "dataFlow", "{22222222-2222-2222-2222-222222222222}"),
        };

        // Exact RefId match (with leading backslash from SSISDB)
        var byPath = SsisPerfAnalyzer.MatchTaskToNode(@"\Package\Seq_Staging\DFT_Orders", "DFT_Orders", nodes);
        check(byPath?.NodeId == "{22222222-2222-2222-2222-222222222222}", "Exact RefId matches with leading backslash stripped");

        // Root-stripped suffix match when SSISDB uses package name instead of 'Package'
        var bySuffix = SsisPerfAnalyzer.MatchTaskToNode(@"\OrdersLoad\Seq_Staging\DFT_Orders", "OtherName", nodes);
        check(bySuffix?.NodeId == "{22222222-2222-2222-2222-222222222222}", "Root-stripped suffix matches when package root name differs");

        // GUID (DTSID) match
        var byGuid = SsisPerfAnalyzer.MatchTaskToNode("22222222-2222-2222-2222-222222222222", "", nodes);
        check(byGuid?.NodeId == "{22222222-2222-2222-2222-222222222222}", "GUID token matches DTSID ignoring braces/case");

        // Parent-disambiguated duplicate ObjectName match
        var byParent = SsisPerfAnalyzer.MatchTaskToNode(@"\CustomRoot\Seq_B\SQL_Cleanup", "SQL_Cleanup", nodes);
        check(byParent?.NodeId == "{44444444-4444-4444-4444-444444444444}", "Duplicate ObjectName disambiguated by parent container name");

        // Full AnalyzeExecution with tasks + usualDurations baselines + execution_data_statistics
        var overview = new SsisExecutionOverviewDto(
            Id: 1042,
            Folder: "ETL",
            Project: "SalesDW",
            Package: "OrdersLoad.dtsx",
            EnvironmentFolder: "ETL",
            Environment: "Prod",
            ExecutedAs: "CORP\\svc_ssis",
            Caller: "CORP\\svc_ssis",
            Use32bit: false,
            Status: 7,
            Created: "2026-12-05T10:00:00.000Z",
            Started: "2026-12-05T10:00:00.000Z",
            Ended: "2026-12-05T10:00:04.000Z",
            StoppedBy: null,
            Server: "SQLPROD01",
            Machine: "SQLPROD01",
            Now: "2026-12-05T10:05:00.000Z");

        var model = new SsisExecutionModel(
            Overview: overview,
            Counts: [],
            Types: null,
            Source: null,
            Messages: [],
            Truncated: false,
            Tasks:
            [
                new(@"\Package\Seq_Staging", "Seq_Staging", "2026-12-05T10:00:00.000Z", "2026-12-05T10:00:04.000Z", 4000, 1, false, 3000),
                new(@"\Package\Seq_Staging\DFT_Orders", "DFT_Orders", "2026-12-05T10:00:00.100Z", "2026-12-05T10:00:03.600Z", 3500, 1, false, 2465),
                new(@"\Package\UnmatchedLegacyTask", "LegacyTask", "2026-12-05T10:00:00.100Z", "2026-12-05T10:00:00.600Z", 500, 1, false, null),
            ],
            TasksTruncated: false,
            Parameters: [],
            Runs: [],
            Newer: null,
            FirstError: null,
            DataFlows:
            [
                new("DFT_Orders", "Source -> Warehouse", "OLE_SRC_Orders", "OLE_DST_Warehouse", 175_000, 18),
            ]);

        var analyzed = SsisPerfAnalyzer.AnalyzeExecution(model, nodes);
        check(analyzed.CatalogAvailable && analyzed.ExecutionId == 1042, "AnalyzeExecution populates execution header");
        check(analyzed.MatchedNodeCount == 2 && analyzed.UnmatchedNodeCount == 1, $"Matched 2 nodes and preserved 1 unmatched (got {analyzed.MatchedNodeCount}/{analyzed.UnmatchedNodeCount})");
        check(analyzed.TotalRowsProcessed == 175_000, $"TotalRowsProcessed is 175,000 (got {analyzed.TotalRowsProcessed})");
        var dftMetric = analyzed.NodeMetrics.FirstOrDefault(m => m.MatchedNodeId == "{22222222-2222-2222-2222-222222222222}");
        check(dftMetric is not null, "DFT_Orders metric matched to open package node");
        check(dftMetric!.RowsProcessed == 175_000 && dftMetric.RowsPerSec == 50_000.0, $"DFT_Orders rowsPerSec is 50,000 (got {dftMetric.RowsPerSec})");
        check(dftMetric.RegressionSeverity == "regression" && dftMetric.DeltaPercent is > 40.0 and < 44.0, $"DFT_Orders shows ~+42% regression vs usual baseline (got {dftMetric.DeltaPercent}%)");
        check(dftMetric.IsCriticalPath, "DFT_Orders is on critical path");
        var compMetric = analyzed.NodeMetrics.FirstOrDefault(m => m.Surface == "dataFlow" && m.ExecutableName == "OLE_SRC_Orders");
        check(compMetric is not null && compMetric.RowsProcessed == 175_000 && compMetric.DataFlowTaskId == "{22222222-2222-2222-2222-222222222222}", "Data Flow component metric mapped from execution_data_statistics");

        // Multi-iteration SSISDB task rows matching the same NodeId must emit individual spans AND aggregate into ONE unique NodeMetric
        var multiIterModel = new SsisExecutionModel(
            Overview: overview,
            Counts: [],
            Types: null,
            Source: null,
            Messages: [],
            Truncated: false,
            Tasks:
            [
                new(@"\Package", "OrdersLoad", "2026-12-05T10:00:00.000Z", "2026-12-05T10:00:04.000Z", 4000, 1, false, null),
                new(@"\Package\Seq_Staging", "Seq_Staging", "2026-12-05T10:00:00.100Z", "2026-12-05T10:00:02.100Z", 2000, 1, false, null),
                new(@"\Package\Seq_Staging\DFT_Orders", "DFT_Orders", "2026-12-05T10:00:00.200Z", "2026-12-05T10:00:00.700Z", 500, 1, false, 1000),
                new(@"\Package\Seq_Staging\DFT_Orders", "DFT_Orders", "2026-12-05T10:00:00.800Z", "2026-12-05T10:00:01.400Z", 600, 1, true, 1000),
                new(@"\Package\Seq_Staging\DFT_Orders", "DFT_Orders", "2026-12-05T10:00:01.500Z", "2026-12-05T10:00:01.900Z", 400, 1, false, 1000),
            ],
            TasksTruncated: false,
            Parameters: [],
            Runs: [],
            Newer: null,
            FirstError: null,
            DataFlows: []);
        var multiAnalyzed = SsisPerfAnalyzer.AnalyzeExecution(multiIterModel, nodes);
        var dftMetrics = multiAnalyzed.NodeMetrics.Where(m => m.NodeId == "{22222222-2222-2222-2222-222222222222}").ToList();
        var dftSpans = multiAnalyzed.Spans.Where(s => s.NodeId == "{22222222-2222-2222-2222-222222222222}").ToList();
        check(dftSpans.Count == 3, $"Multi-iteration SSISDB task emits all 3 per-iteration spans (got {dftSpans.Count})");
        check(dftMetrics.Count == 1, $"Multi-iteration SSISDB task aggregates into exactly 1 unique NodeMetric (got {dftMetrics.Count})");
        check(dftMetrics[0].TotalDurationMs == 1500 && dftMetrics[0].ExecutionCount == 3, $"Aggregated NodeMetric sums duration=1500ms & count=3 (got {dftMetrics[0].TotalDurationMs}ms, {dftMetrics[0].ExecutionCount})");
        check(dftMetrics[0].MinStartMs == 200 && dftMetrics[0].MaxEndMs == 1900, $"Aggregated NodeMetric spans minStart=200..maxEnd=1900 (got {dftMetrics[0].MinStartMs}..{dftMetrics[0].MaxEndMs})");
        check(dftMetrics[0].Status == "failed", $"Aggregated NodeMetric escalates status to failed when any iteration failed (got {dftMetrics[0].Status})");
        check(dftMetrics[0].DeltaPercent == 50.0 && dftMetrics[0].RegressionSeverity == "regression", $"Aggregated baseline delta computed on summed 1500ms vs 1000ms = +50% (got {dftMetrics[0].DeltaPercent}%)");
        check(multiAnalyzed.CriticalPathMs == 2000, $"Root Package wrapper does not inflate CriticalPathMs to 4000ms wall (got {multiAnalyzed.CriticalPathMs})");
    }

    private static async Task CheckServiceDelegationAndValidationAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-perf-checks-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            var pkgPath = Path.Combine(tempDir, "OrdersLoad.dtsx");
            File.WriteAllText(pkgPath, """
                <?xml version="1.0"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts"
                  DTS:refId="Package"
                  DTS:CreationName="Microsoft.Package"
                  DTS:DTSID="{AAAA0000-0000-0000-0000-000000000001}"
                  DTS:ObjectName="OrdersLoad">
                  <DTS:Executables>
                    <DTS:Executable
                      DTS:refId="Package\SQL_Init"
                      DTS:CreationName="Microsoft.ExecuteSQLTask"
                      DTS:DTSID="{AAAA0000-0000-0000-0000-000000000002}"
                      DTS:ObjectName="SQL_Init" />
                  </DTS:Executables>
                </DTS:Executable>
                """);

            var connId = Guid.NewGuid().ToString("D");
            SsisPackageRunsArgs? capturedListArgs = null;
            SsisExecutionArgs? capturedLoadArgs = null;

            using var state = new SsisStudioWorkspaceState();
            var perfService = new SsisPerfHistoryService(
                state,
                packageRunsAsync: (args, _) =>
                {
                    capturedListArgs = args;
                    return Task.FromResult(new SsisPackageRunsResult(
                        new SsisPackageRunsModel(
                            args.Folder,
                            args.Project,
                            args.Package,
                            [new SsisPackageRunDto(5001, 7, "2026-12-05T10:00:00Z", "2026-12-05T10:00:01Z", "2026-12-05T10:00:06Z", "sa", 0, 1)],
                            Truncated: false,
                            Now: "2026-12-05T10:05:00Z"),
                        ElapsedMs: 12));
                },
                executionAsync: (args, _) =>
                {
                    capturedLoadArgs = args;
                    var ov = new SsisExecutionOverviewDto(args.ExecutionId, "ETL", "SalesDW", "OrdersLoad.dtsx", null, null, "sa", "sa", false, 7, "2026-12-05T10:00:00Z", "2026-12-05T10:00:00Z", "2026-12-05T10:00:02Z", null, "SRV", "SRV", "2026-12-05T10:05:00Z");
                    var model = new SsisExecutionModel(
                        ov, [], null, null, [], false,
                        [new SsisExecutionTaskDto(@"\Package\SQL_Init", "SQL_Init", "2026-12-05T10:00:00Z", "2026-12-05T10:00:02Z", 2000, 1, false, 1500)],
                        false, [], [], null);
                    return Task.FromResult(new SsisExecutionResult(model, ElapsedMs: 18));
                });

            using var dispatcher = new SsisStudioDispatcher(state, perfHistoryService: perfService);

            // 1. Dispatch ssisStudio.perf.listRuns -> delegates directly to SsisService.PackageRunsAsync
            var listJson = JsonSerializer.SerializeToElement(new SsisStudioPerfListRunsArgs(connId, "ETL", "SalesDW", "OrdersLoad.dtsx"), json);
            var listRes = (SsisStudioPerfListRunsResult)await dispatcher.DispatchAsync("ssisStudio.perf.listRuns", listJson, json, CancellationToken.None).ConfigureAwait(false);
            check(capturedListArgs is not null && capturedListArgs.Folder == "ETL" && capturedListArgs.Package == "OrdersLoad.dtsx", "listRuns delegated directly to PackageRunsAsync");
            check(listRes.CatalogAvailable && listRes.Runs.Count == 1 && listRes.Runs[0].DurationMs == 5000 && listRes.Runs[0].StatusLabel == "Succeeded", "listRuns returned formatted run summary with durationMs");

            // 2. Dispatch ssisStudio.perf.loadRun -> delegates directly to SsisService.ExecutionAsync & matches local .dtsx
            var loadJson = JsonSerializer.SerializeToElement(new SsisStudioPerfLoadRunArgs(connId, 5001, tempDir, pkgPath), json);
            var loadRes = (SsisStudioPerfLoadRunResult)await dispatcher.DispatchAsync("ssisStudio.perf.loadRun", loadJson, json, CancellationToken.None).ConfigureAwait(false);
            check(capturedLoadArgs is not null && capturedLoadArgs.ExecutionId == 5001, "loadRun delegated directly to ExecutionAsync");
            check(loadRes.CatalogAvailable && loadRes.MatchedNodeCount == 1 && loadRes.NodeMetrics[0].MatchedNodeId == "{AAAA0000-0000-0000-0000-000000000002}", "loadRun matched SSISDB task onto local .dtsx node");
            check(loadRes.NodeMetrics[0].DeltaPercent == 33.3 && loadRes.NodeMetrics[0].RegressionSeverity == "regression", "loadRun computed +33.3% baseline regression delta");

            // 3. Invalid connectionId / out-of-range executionId rejected cleanly
            var badConnThrew = false;
            try
            {
                await perfService.ListRunsAsync(new SsisStudioPerfListRunsArgs("not-a-guid", "ETL", "SalesDW", "OrdersLoad.dtsx"), CancellationToken.None).ConfigureAwait(false);
            }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
            {
                badConnThrew = true;
            }
            check(badConnThrew, "Invalid connectionId rejected with INVALID_PARAMS");

            var badExecThrew = false;
            try
            {
                await perfService.LoadRunAsync(new SsisStudioPerfLoadRunArgs(connId, 0, tempDir, pkgPath), CancellationToken.None).ConfigureAwait(false);
            }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
            {
                badExecThrew = true;
            }
            check(badExecThrew, "Zero executionId rejected with INVALID_PARAMS");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }
}
