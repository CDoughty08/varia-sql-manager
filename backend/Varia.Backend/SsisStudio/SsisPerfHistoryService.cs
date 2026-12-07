using System.Globalization;
using System.Text.Json;
using Varia.Backend.Ssis;
using Varia.Ssis.Core;

namespace Varia.Backend.SsisStudio;

internal static class SsisPerfLimits
{
    public const int MaxSpans = 2_000;
    public const int MaxNodeMetrics = 2_000;
    public const int MaxDataFlowPaths = 2_000;
    public const int MaxFolderNameChars = 128;
    public const int MaxProjectNameChars = 128;
    public const int MaxPackageNameChars = 260;
    public const long MaxExecutionId = 9_007_199_254_740_991L;
    public const long PrecedenceToleranceMs = 5L;
}

internal sealed record SsisPerfIndexedNode(
    string NodeId,
    string? DtsId,
    string? RefId,
    string ObjectName,
    string Kind,
    string? ParentNodeId,
    string? ParentName,
    bool IsContainer,
    string Surface,
    string? DataFlowTaskId);

internal sealed record SsisPerfRawSpan(
    string SpanId,
    string NodeId,
    string? ParentNodeId,
    long StartedAtMs,
    long EndedAtMs,
    long DurationMs,
    bool IsContainer,
    bool IsPackageRoot = false,
    long Runs = 1);

internal sealed record SsisPerfBaselineDelta(
    long? BaselineDurationMs,
    long? DeltaMs,
    double? DeltaPercent,
    string RegressionSeverity);

internal sealed record SsisPerfCriticalPathResult(
    long CriticalPathMs,
    HashSet<string> CriticalSpanIds,
    HashSet<string> CriticalNodeIds);

/// <summary>
/// Pure deterministic analyzer for SSIS execution spans:
/// path/name/GUID-to-node matching, hierarchical critical-path calculation across sequential and
/// parallel sibling containers, peak parallelism sweep-line, baseline regression deltas, and heat tiers.
/// </summary>
internal static class SsisPerfAnalyzer
{
    public static string NormalizePath(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return string.Empty;
        var s = raw.Trim().Replace('/', '\\');
        while (s.StartsWith('\\')) s = s[1..];
        while (s.EndsWith('\\')) s = s[..^1];
        return s;
    }

    public static string NormalizeGuidToken(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return string.Empty;
        var trimmed = raw.Trim().Trim('{', '}');
        return Guid.TryParse(trimmed, out var g) ? g.ToString("D") : string.Empty;
    }

    public static string? ParentPathOf(string? rawPath)
    {
        var norm = NormalizePath(rawPath);
        if (norm.Length == 0) return null;
        var idx = norm.LastIndexOf('\\');
        return idx > 0 ? norm[..idx] : null;
    }

    public static string LeafSegmentOf(string? rawPath)
    {
        var norm = NormalizePath(rawPath);
        if (norm.Length == 0) return string.Empty;
        var idx = norm.LastIndexOf('\\');
        return idx >= 0 && idx + 1 < norm.Length ? norm[(idx + 1)..] : norm;
    }

    private static string StripRootSegment(string normalizedPath)
    {
        var idx = normalizedPath.IndexOf('\\');
        return idx >= 0 && idx + 1 < normalizedPath.Length ? normalizedPath[(idx + 1)..] : string.Empty;
    }

    public static IReadOnlyList<SsisPerfIndexedNode> BuildPackageNodeIndex(DtsxPackage package)
    {
        var list = new List<SsisPerfIndexedNode>();
        var pkgNodeId = !string.IsNullOrWhiteSpace(package.DtsId)
            ? package.DtsId
            : (!string.IsNullOrWhiteSpace(package.RefId) ? package.RefId : (package.ObjectName ?? "Package"));
        var pkgRef = string.IsNullOrWhiteSpace(package.RefId) ? "Package" : package.RefId;
        var pkgName = string.IsNullOrWhiteSpace(package.ObjectName) ? "Package" : package.ObjectName;

        list.Add(new SsisPerfIndexedNode(
            NodeId: pkgNodeId,
            DtsId: package.DtsId,
            RefId: pkgRef,
            ObjectName: pkgName,
            Kind: "Package",
            ParentNodeId: null,
            ParentName: null,
            IsContainer: true,
            Surface: "controlFlow",
            DataFlowTaskId: null));

        WalkExecutables(package.Executables, parentNodeId: null, parentName: pkgName, list, depth: 0);
        return list;
    }

    private static void WalkExecutables(
        List<DtsxExecutable> executables,
        string? parentNodeId,
        string? parentName,
        List<SsisPerfIndexedNode> output,
        int depth)
    {
        if (depth > SsisGraphLimits.MaxNestingDepth) return;
        foreach (var exec in executables)
        {
            if (output.Count >= SsisPerfLimits.MaxNodeMetrics) return;
            var nodeId = !string.IsNullOrWhiteSpace(exec.DtsId)
                ? exec.DtsId
                : (!string.IsNullOrWhiteSpace(exec.RefId) ? exec.RefId : exec.ObjectName);
            if (string.IsNullOrWhiteSpace(nodeId)) continue;

            var kind = PackageGraphMapper.ClassifyExecutableKind(exec.CreationName ?? string.Empty, exec.ExecutableType);
            var isContainer = PackageGraphMapper.IsContainerKind(kind);

            output.Add(new SsisPerfIndexedNode(
                NodeId: nodeId,
                DtsId: exec.DtsId,
                RefId: exec.RefId,
                ObjectName: exec.ObjectName ?? nodeId,
                Kind: kind,
                ParentNodeId: parentNodeId,
                ParentName: parentName,
                IsContainer: isContainer,
                Surface: "controlFlow",
                DataFlowTaskId: null));

            if (kind == "DataFlow" && exec.DataFlow is not null)
            {
                IndexDataFlowComponents(exec.DataFlow, nodeId, exec.ObjectName ?? nodeId, output);
            }

            if (exec.Executables.Count > 0)
            {
                WalkExecutables(exec.Executables, nodeId, exec.ObjectName ?? nodeId, output, depth + 1);
            }
        }
    }

    private static void IndexDataFlowComponents(
        DtsxDataFlowPipeline pipeline,
        string taskNodeId,
        string taskName,
        List<SsisPerfIndexedNode> output)
    {
        foreach (var comp in pipeline.Components)
        {
            if (output.Count >= SsisPerfLimits.MaxNodeMetrics) return;
            var compId = !string.IsNullOrWhiteSpace(comp.RefId)
                ? comp.RefId
                : (!string.IsNullOrWhiteSpace(comp.Id) ? comp.Id : comp.Name);
            if (string.IsNullOrWhiteSpace(compId)) continue;

            output.Add(new SsisPerfIndexedNode(
                NodeId: compId,
                DtsId: null,
                RefId: string.IsNullOrWhiteSpace(comp.RefId) ? compId : comp.RefId,
                ObjectName: string.IsNullOrWhiteSpace(comp.Name) ? compId : comp.Name,
                Kind: "DataFlowComponent",
                ParentNodeId: taskNodeId,
                ParentName: taskName,
                IsContainer: false,
                Surface: "dataFlow",
                DataFlowTaskId: taskNodeId));
        }
    }

    /// <summary>
    /// Pre-indexed O(1) lookup tables over a package's control-flow and data-flow nodes so large executions
    /// match tasks, data flows, and components without O(T*N) linear scans or per-call list allocations.
    /// </summary>
    internal sealed class SsisPerfNodeLookup
    {
        private readonly Dictionary<string, SsisPerfIndexedNode> controlByGuid = new(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, SsisPerfIndexedNode> controlByNormRef = new(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, SsisPerfIndexedNode> controlByRelRef = new(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, List<SsisPerfIndexedNode>> controlByName = new(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, Dictionary<string, SsisPerfIndexedNode>> dfCompByTaskAndName = new(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, Dictionary<string, SsisPerfIndexedNode>> dfCompByTaskAndLeaf = new(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, SsisPerfIndexedNode> dfCompGlobalByName = new(StringComparer.OrdinalIgnoreCase);
        private readonly Dictionary<string, SsisPerfIndexedNode> dfCompGlobalByLeaf = new(StringComparer.OrdinalIgnoreCase);
        private readonly SsisPerfIndexedNode? packageRoot;
        private readonly int controlCount;

        public SsisPerfNodeLookup(IReadOnlyList<SsisPerfIndexedNode> nodes)
        {
            for (var i = 0; i < nodes.Count; i++)
            {
                var n = nodes[i];
                if (n.Surface == "controlFlow")
                {
                    controlCount++;
                    if (packageRoot is null && n.Kind == "Package")
                        packageRoot = n;

                    var guid = NormalizeGuidToken(n.DtsId ?? n.NodeId);
                    if (guid.Length > 0)
                        controlByGuid.TryAdd(guid, n);

                    var normRef = NormalizePath(n.RefId);
                    if (normRef.Length > 0)
                    {
                        controlByNormRef.TryAdd(normRef, n);
                        var relRef = StripRootSegment(normRef);
                        if (relRef.Length > 0)
                            controlByRelRef.TryAdd(relRef, n);
                    }

                    if (!string.IsNullOrWhiteSpace(n.ObjectName))
                    {
                        if (!controlByName.TryGetValue(n.ObjectName, out var list))
                        {
                            list = [];
                            controlByName[n.ObjectName] = list;
                        }
                        list.Add(n);
                    }
                }
                else if (n.Surface == "dataFlow")
                {
                    var nameKey = n.ObjectName?.Trim();
                    var leafKey = LeafSegmentOf(n.RefId);
                    if (!string.IsNullOrEmpty(nameKey))
                        dfCompGlobalByName.TryAdd(nameKey, n);
                    if (!string.IsNullOrEmpty(leafKey))
                        dfCompGlobalByLeaf.TryAdd(leafKey, n);

                    if (!string.IsNullOrWhiteSpace(n.DataFlowTaskId))
                    {
                        var tid = n.DataFlowTaskId;
                        if (!dfCompByTaskAndName.TryGetValue(tid, out var byName))
                        {
                            byName = new Dictionary<string, SsisPerfIndexedNode>(StringComparer.OrdinalIgnoreCase);
                            dfCompByTaskAndName[tid] = byName;
                        }
                        if (!string.IsNullOrEmpty(nameKey))
                            byName.TryAdd(nameKey, n);

                        if (!dfCompByTaskAndLeaf.TryGetValue(tid, out var byLeaf))
                        {
                            byLeaf = new Dictionary<string, SsisPerfIndexedNode>(StringComparer.OrdinalIgnoreCase);
                            dfCompByTaskAndLeaf[tid] = byLeaf;
                        }
                        if (!string.IsNullOrEmpty(leafKey))
                            byLeaf.TryAdd(leafKey, n);
                    }
                }
            }
        }

        public SsisPerfIndexedNode? MatchTask(string? executionPath, string? executableName)
        {
            if (controlCount == 0) return null;

            // 1. GUID / DTSID match
            var pathGuid = NormalizeGuidToken(executionPath);
            if (pathGuid.Length > 0 && controlByGuid.TryGetValue(pathGuid, out var byPathGuid))
                return byPathGuid;
            var nameGuid = NormalizeGuidToken(executableName);
            if (nameGuid.Length > 0 && controlByGuid.TryGetValue(nameGuid, out var byNameGuid))
                return byNameGuid;

            // 2. Exact normalized RefId / execution_path match
            var normPath = NormalizePath(executionPath);
            if (normPath.Length > 0)
            {
                if (controlByNormRef.TryGetValue(normPath, out var byRef))
                    return byRef;

                // 3. Root-stripped relative path match (e.g. \SalesLoad\Seq\DFT vs Package\Seq\DFT)
                var relPath = StripRootSegment(normPath);
                if (relPath.Length > 0)
                {
                    if (controlByRelRef.TryGetValue(relPath, out var byRel))
                        return byRel;
                }
                else if (packageRoot is not null
                    && (normPath.Equals("Package", StringComparison.OrdinalIgnoreCase)
                        || normPath.Equals(packageRoot.ObjectName, StringComparison.OrdinalIgnoreCase)))
                {
                    return packageRoot;
                }
            }

            // 4. Exact ObjectName match (disambiguated by parent segment when multiple nodes share a name)
            var targetName = !string.IsNullOrWhiteSpace(executableName) ? executableName.Trim() : LeafSegmentOf(normPath);
            if (string.IsNullOrEmpty(targetName)) return null;

            if (!controlByName.TryGetValue(targetName, out var byName) || byName.Count == 0)
                return null;
            if (byName.Count == 1) return byName[0];

            var parentSeg = LeafSegmentOf(ParentPathOf(normPath));
            if (parentSeg.Length > 0)
            {
                for (var i = 0; i < byName.Count; i++)
                {
                    var cand = byName[i];
                    if (!string.IsNullOrWhiteSpace(cand.ParentName)
                        && cand.ParentName.Equals(parentSeg, StringComparison.OrdinalIgnoreCase))
                    {
                        return cand;
                    }
                }
            }

            return byName[0];
        }

        /// <summary>
        /// Resolves a Data Flow task from <c>execution_data_statistics</c> (which carries only <c>task_name</c>
        /// and component names, without <c>execution_path</c>). Disambiguates duplicate-named Data Flow tasks
        /// by preferring DataFlow-kind nodes whose indexed components match the path's source/destination components.
        /// </summary>
        public SsisPerfIndexedNode? MatchDataFlowTask(
            string? taskName,
            string? sourceComponent,
            string? destinationComponent,
            HashSet<string>? executedNodeIds = null)
        {
            if (controlCount == 0 || string.IsNullOrWhiteSpace(taskName)) return null;
            var trimmed = taskName.Trim();

            var guid = NormalizeGuidToken(trimmed);
            if (guid.Length > 0 && controlByGuid.TryGetValue(guid, out var byGuid))
                return byGuid;

            if (!controlByName.TryGetValue(trimmed, out var candidates) || candidates.Count == 0)
                return MatchTask(null, trimmed);

            if (candidates.Count == 1)
                return candidates[0];

            SsisPerfIndexedNode? best = null;
            var bestScore = int.MinValue;
            for (var i = 0; i < candidates.Count; i++)
            {
                var cand = candidates[i];
                var score = 0;
                if (string.Equals(cand.Kind, "DataFlow", StringComparison.OrdinalIgnoreCase))
                    score += 8;
                if (!string.IsNullOrWhiteSpace(sourceComponent)
                    && MatchComponent(cand.NodeId, sourceComponent) is not null)
                    score += 4;
                if (!string.IsNullOrWhiteSpace(destinationComponent)
                    && MatchComponent(cand.NodeId, destinationComponent) is not null)
                    score += 4;
                if (executedNodeIds is not null && executedNodeIds.Contains(cand.NodeId))
                    score += 1;

                if (score > bestScore)
                {
                    bestScore = score;
                    best = cand;
                }
            }

            return best ?? candidates[0];
        }

        public SsisPerfIndexedNode? MatchComponent(string? taskNodeId, string? componentName)
        {
            if (string.IsNullOrWhiteSpace(componentName)) return null;
            var target = componentName.Trim();

            if (taskNodeId is not null)
            {
                if (dfCompByTaskAndName.TryGetValue(taskNodeId, out var byName)
                    && byName.TryGetValue(target, out var exact))
                    return exact;
                if (dfCompByTaskAndLeaf.TryGetValue(taskNodeId, out var byLeaf)
                    && byLeaf.TryGetValue(target, out var byLeafHit))
                    return byLeafHit;
                return null;
            }

            if (dfCompGlobalByName.TryGetValue(target, out var globalExact))
                return globalExact;
            if (dfCompGlobalByLeaf.TryGetValue(target, out var globalLeaf))
                return globalLeaf;
            return null;
        }
    }

    /// <summary>
    /// Matches an SSISDB executable_statistics row (execution_path + executable_name) onto an open package
    /// node using priority order: GUID (DTSID) -> exact RefId -> root-stripped suffix path -> parent-disambiguated name.
    /// </summary>
    public static SsisPerfIndexedNode? MatchTaskToNode(
        string? executionPath,
        string? executableName,
        IReadOnlyList<SsisPerfIndexedNode> nodes) =>
        new SsisPerfNodeLookup(nodes).MatchTask(executionPath, executableName);

    public static SsisPerfIndexedNode? MatchDataFlowComponent(
        string? taskNodeId,
        string? componentName,
        IReadOnlyList<SsisPerfIndexedNode> nodes) =>
        new SsisPerfNodeLookup(nodes).MatchComponent(taskNodeId, componentName);

    /// <summary>
    /// Computes the critical path (longest blocking chain) across sequential and parallel sibling spans,
    /// recursing into any critical container's child spans so nested bottlenecks are highlighted cleanly.
    /// </summary>
    public static SsisPerfCriticalPathResult ComputeCriticalPath(IReadOnlyList<SsisPerfRawSpan> spans)
    {
        var criticalSpans = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var criticalNodes = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (spans.Count == 0) return new SsisPerfCriticalPathResult(0L, criticalSpans, criticalNodes);

        var knownNodeIds = new HashSet<string>(spans.Select(s => s.NodeId), StringComparer.OrdinalIgnoreCase);
        var childrenByParent = new Dictionary<string, List<SsisPerfRawSpan>>(StringComparer.OrdinalIgnoreCase);
        var rootSpans = new List<SsisPerfRawSpan>();

        foreach (var span in spans)
        {
            var hasKnownParent = !string.IsNullOrWhiteSpace(span.ParentNodeId)
                && !string.Equals(span.ParentNodeId, span.NodeId, StringComparison.OrdinalIgnoreCase)
                && knownNodeIds.Contains(span.ParentNodeId!);
            if (hasKnownParent)
            {
                if (!childrenByParent.TryGetValue(span.ParentNodeId!, out var list))
                {
                    list = [];
                    childrenByParent[span.ParentNodeId!] = list;
                }
                list.Add(span);
            }
            else
            {
                rootSpans.Add(span);
            }
        }

        var topMs = MarkCriticalChainRecursive(rootSpans, childrenByParent, criticalSpans, criticalNodes, depth: 0);
        return new SsisPerfCriticalPathResult(topMs, criticalSpans, criticalNodes);
    }

    private static long MarkCriticalChainRecursive(
        List<SsisPerfRawSpan> siblings,
        Dictionary<string, List<SsisPerfRawSpan>> childrenByParent,
        HashSet<string> criticalSpans,
        HashSet<string> criticalNodes,
        int depth)
    {
        if (siblings.Count == 0 || depth > SsisGraphLimits.MaxNestingDepth + 2) return 0L;

        var ordered = siblings
            .OrderBy(s => s.StartedAtMs)
            .ThenBy(s => s.EndedAtMs)
            .ThenBy(s => s.SpanId, StringComparer.Ordinal)
            .ToList();

        var n = ordered.Count;
        var weights = new long[n];
        var dp = new long[n];
        var prev = new int[n];

        for (var i = 0; i < n; i++)
        {
            var s = ordered[i];
            var wall = Math.Max(0L, s.EndedAtMs - s.StartedAtMs);
            // For aggregated multi-iteration loop rows (Runs > 1), use cumulative execution DurationMs
            // (including 0ms for sub-millisecond looped tasks) rather than wall = MAX(end) - MIN(start)
            // so idle gaps between iterations never inflate critical path.
            weights[i] = s.Runs > 1 ? Math.Max(0L, s.DurationMs) : Math.Max(s.DurationMs, wall);
            dp[i] = weights[i];
            prev[i] = -1;
        }

        for (var j = 0; j < n; j++)
        {
            var bestPrev = -1;
            var bestVal = 0L;
            var cur = ordered[j];
            for (var i = 0; i < j; i++)
            {
                var pred = ordered[i];
                // For sibling tasks aggregated across the same loop (both Runs > 1), compare against
                // pred's first-iteration end estimate so sequential loop tasks still chain cleanly.
                var effectivePredEnd = pred.Runs > 1 && cur.Runs > 1
                    ? EffectiveFirstIterationEndMs(pred)
                    : pred.EndedAtMs;
                if (effectivePredEnd <= cur.StartedAtMs + SsisPerfLimits.PrecedenceToleranceMs)
                {
                    if (dp[i] > bestVal)
                    {
                        bestVal = dp[i];
                        bestPrev = i;
                    }
                }
            }
            if (bestPrev >= 0)
            {
                dp[j] = bestVal + weights[j];
                prev[j] = bestPrev;
            }
        }

        var bestEnd = 0;
        for (var i = 1; i < n; i++)
        {
            if (dp[i] > dp[bestEnd]) bestEnd = i;
        }

        var chain = new List<SsisPerfRawSpan>();
        for (var cursor = bestEnd; cursor >= 0; cursor = prev[cursor])
        {
            chain.Add(ordered[cursor]);
        }

        var visitedParents = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        long? packageRootChildTotalMs = null;
        var allPackageRootsWithChildren = depth == 0 && chain.Count > 0;
        long delegatedSum = 0L;
        foreach (var item in chain)
        {
            criticalSpans.Add(item.SpanId);
            criticalNodes.Add(item.NodeId);
            var isPkgWrapper = item.IsPackageRoot
                || (depth == 0 && string.Equals(item.NodeId, "Package", StringComparison.OrdinalIgnoreCase));
            if (visitedParents.Add(item.NodeId) && childrenByParent.TryGetValue(item.NodeId, out var childList) && childList.Count > 0)
            {
                var childMs = MarkCriticalChainRecursive(childList, childrenByParent, criticalSpans, criticalNodes, depth + 1);
                if (isPkgWrapper)
                {
                    delegatedSum += childMs;
                }
                else
                {
                    allPackageRootsWithChildren = false;
                }
            }
            else
            {
                allPackageRootsWithChildren = false;
            }
        }

        if (allPackageRootsWithChildren)
        {
            packageRootChildTotalMs = delegatedSum;
        }

        return packageRootChildTotalMs ?? dp[bestEnd];
    }

    private static long EffectiveFirstIterationEndMs(SsisPerfRawSpan s)
    {
        var wall = Math.Max(0L, s.EndedAtMs - s.StartedAtMs);
        if (s.Runs > 1 && wall > s.DurationMs)
        {
            if (s.DurationMs <= 0)
            {
                return s.StartedAtMs;
            }
            var avgIterMs = Math.Max(1L, (long)Math.Ceiling(s.DurationMs / (double)s.Runs));
            return Math.Min(s.EndedAtMs, s.StartedAtMs + avgIterMs);
        }
        return s.EndedAtMs;
    }

    /// <summary>Computes peak concurrent task parallelism across leaf (non-container) spans via sweep-line.</summary>
    public static int ComputePeakParallelism(IReadOnlyList<SsisPerfRawSpan> spans)
    {
        if (spans.Count == 0) return 0;

        var parentIds = new HashSet<string>(
            spans.Where(s => !string.IsNullOrWhiteSpace(s.ParentNodeId)).Select(s => s.ParentNodeId!),
            StringComparer.OrdinalIgnoreCase);
        var leafSpans = spans.Where(s => !s.IsContainer && !parentIds.Contains(s.NodeId)).ToList();
        if (leafSpans.Count == 0) leafSpans = spans.ToList();

        var events = new List<(long Time, int Delta)>(leafSpans.Count * 2);
        foreach (var s in leafSpans)
        {
            var effectiveEnd = EffectiveFirstIterationEndMs(s);
            if (effectiveEnd <= s.StartedAtMs) continue;
            events.Add((s.StartedAtMs, +1));
            events.Add((effectiveEnd, -1));
        }

        if (events.Count == 0) return leafSpans.Count > 0 ? 1 : 0;

        // Sort ends (-1) before starts (+1) at identical timestamps so back-to-back sequential tasks yield parallelism 1.
        events.Sort((a, b) =>
        {
            var cmp = a.Time.CompareTo(b.Time);
            return cmp != 0 ? cmp : a.Delta.CompareTo(b.Delta);
        });

        var current = 0;
        var peak = 0;
        foreach (var (_, delta) in events)
        {
            current += delta;
            if (current > peak) peak = current;
        }
        return Math.Max(1, peak);
    }

    public static SsisPerfBaselineDelta ComputeBaselineDelta(long durationMs, long? baselineDurationMs)
    {
        if (!baselineDurationMs.HasValue || baselineDurationMs.Value <= 0)
        {
            return new SsisPerfBaselineDelta(baselineDurationMs, null, null, "none");
        }
        var deltaMs = durationMs - baselineDurationMs.Value;
        var deltaPercent = Math.Round((deltaMs / (double)baselineDurationMs.Value) * 100.0, 1);
        var severity = deltaPercent >= 25.0
            ? "regression"
            : deltaPercent >= 10.0
                ? "slower"
                : deltaPercent <= -15.0
                    ? "faster"
                    : "normal";
        return new SsisPerfBaselineDelta(baselineDurationMs.Value, deltaMs, deltaPercent, severity);
    }

    public static (double Intensity, string Tier) ComputeHeat(long durationMs, long maxDurationMs, string status, bool isCriticalPath)
    {
        var intensity = maxDurationMs > 0
            ? Math.Clamp(Math.Round(durationMs / (double)maxDurationMs, 4), 0.0, 1.0)
            : 0.0;
        var tier = string.Equals(status, "failed", StringComparison.OrdinalIgnoreCase)
            || intensity >= 0.75
            || (isCriticalPath && intensity >= 0.6)
            ? "critical"
            : intensity >= 0.45
                ? "hot"
                : intensity >= 0.20
                    ? "warm"
                    : "cool";
        return (intensity, tier);
    }

    public static double? ComputeRowsPerSec(long? rowsProcessed, long durationMs)
    {
        if (!rowsProcessed.HasValue || rowsProcessed.Value <= 0 || durationMs <= 0) return null;
        return Math.Round(rowsProcessed.Value * 1000.0 / durationMs, 2);
    }

    public static string StatusLabelFor(int status) => status switch
    {
        1 => "Created",
        2 => "Running",
        3 => "Canceled",
        4 => "Failed",
        5 => "Pending",
        6 => "Ended Unexpectedly",
        7 => "Succeeded",
        8 => "Stopping",
        9 => "Completed",
        _ => $"Status {status}",
    };

    public static long? TryDurationMs(string? startedIso, string? endedIso)
    {
        if (!TryParseTimestamp(startedIso, out var s) || !TryParseTimestamp(endedIso, out var e))
            return null;
        return Math.Max(0L, (long)Math.Round((e - s).TotalMilliseconds));
    }

    internal static bool TryParseTimestamp(string? iso, out DateTimeOffset dto)
    {
        if (string.IsNullOrWhiteSpace(iso))
        {
            dto = default;
            return false;
        }
        return DateTimeOffset.TryParse(iso, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out dto);
    }

    /// <summary>
    /// Converts an SSISDB <see cref="SsisExecutionModel"/> into matched Control Flow &amp; Data Flow
    /// heat-map metrics and hierarchical Gantt timeline spans.
    /// </summary>
    public static SsisStudioPerfLoadRunResult AnalyzeExecution(
        SsisExecutionModel model,
        IReadOnlyList<SsisPerfIndexedNode> packageNodes,
        IReadOnlyList<string>? extraWarnings = null)
    {
        var warnings = extraWarnings is null ? new List<string>() : new List<string>(extraWarnings);
        var overview = model.Overview;

        // Establish run origin timestamp (overview.Started -> earliest task Started -> UTC now).
        DateTimeOffset? runOrigin = null;
        if (TryParseTimestamp(overview.Started, out var overviewStart))
        {
            runOrigin = overviewStart;
        }
        foreach (var t in model.Tasks)
        {
            if (TryParseTimestamp(t.Started, out var ts))
            {
                if (!runOrigin.HasValue || ts < runOrigin.Value) runOrigin = ts;
            }
        }

        // 1. Pre-index package nodes once in O(N), then match tasks in O(1) per task.
        var nodeLookup = new SsisPerfNodeLookup(packageNodes);
        var matchedNodeByPath = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var executedNodeIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var taskInfo = new List<(
            SsisExecutionTaskDto Task,
            SsisPerfIndexedNode? Matched,
            string NodeId,
            string NormPath,
            long StartedAtMs,
            long EndedAtMs,
            long DurationMs,
            string Status,
            bool IsContainer)>(model.Tasks.Count);

        var matchedCount = 0;
        var unmatchedCount = 0;
        var packageNodeIds = new HashSet<string>(packageNodes.Select(n => n.NodeId), StringComparer.OrdinalIgnoreCase);

        foreach (var task in model.Tasks)
        {
            if (taskInfo.Count >= SsisPerfLimits.MaxSpans) break;

            var normPath = NormalizePath(task.Path);
            var matched = nodeLookup.MatchTask(task.Path, task.Name);
            var nodeId = matched?.NodeId
                ?? (normPath.Length > 0 ? $"ssisdb:{normPath}" : $"ssisdb:{task.Name}");
            if (matched is not null) matchedCount++;
            else unmatchedCount++;

            executedNodeIds.Add(nodeId);
            if (normPath.Length > 0)
                matchedNodeByPath.TryAdd(normPath, nodeId);

            long startMs = 0L;
            if (runOrigin.HasValue && TryParseTimestamp(task.Started, out var tStart))
            {
                startMs = Math.Max(0L, (long)Math.Round((tStart - runOrigin.Value).TotalMilliseconds));
            }

            long durationMs;
            long endMs;
            if (task.DurationMs.HasValue && task.DurationMs.Value >= 0)
            {
                durationMs = task.DurationMs.Value;
                if (runOrigin.HasValue && TryParseTimestamp(task.Ended, out var tEnd))
                {
                    endMs = Math.Max(startMs + durationMs, (long)Math.Round((tEnd - runOrigin.Value).TotalMilliseconds));
                }
                else
                {
                    endMs = startMs + durationMs;
                }
            }
            else if (runOrigin.HasValue && TryParseTimestamp(task.Ended, out var tEnd2))
            {
                endMs = Math.Max(startMs, (long)Math.Round((tEnd2 - runOrigin.Value).TotalMilliseconds));
                durationMs = Math.Max(0L, endMs - startMs);
            }
            else
            {
                durationMs = 0L;
                endMs = startMs;
            }

            var status = task.Failed
                ? "failed"
                : task.Running == true
                    ? "running"
                    : overview.Status == 3
                        ? "cancelled"
                        : "succeeded";
            var isContainer = matched?.IsContainer ?? false;

            taskInfo.Add((task, matched, nodeId, normPath, startMs, endMs, durationMs, status, isContainer));
        }

        // Determine parentNodeId for each task (prefer matched node's ParentNodeId, else parent execution_path).
        var parentByIndex = new string?[taskInfo.Count];
        var containerNodeIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        for (var i = 0; i < taskInfo.Count; i++)
        {
            var item = taskInfo[i];
            string? parentId = item.Matched?.ParentNodeId;
            if (string.IsNullOrEmpty(parentId) && item.NormPath.Length > 0)
            {
                var pPath = ParentPathOf(item.NormPath);
                if (!string.IsNullOrEmpty(pPath) && matchedNodeByPath.TryGetValue(pPath!, out var resolvedParent))
                {
                    parentId = resolvedParent;
                }
            }
            if (string.Equals(parentId, item.NodeId, StringComparison.OrdinalIgnoreCase))
                parentId = null;
            parentByIndex[i] = parentId;
            if (!string.IsNullOrEmpty(parentId))
                containerNodeIds.Add(parentId!);
        }

        // 2. Map Data Flow statistics (execution_data_statistics) onto Data Flow tasks and components.
        var dataFlowPaths = new List<SsisStudioPerfDataFlowPathDto>();
        var rowsByTaskNodeId = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);
        var rowsByCompNodeId = new Dictionary<string, (SsisPerfIndexedNode Node, long Rows, string TaskNodeId)>(StringComparer.OrdinalIgnoreCase);
        long totalRowsProcessed = 0;

        if (model.DataFlows is { Count: > 0 })
        {
            var taskPathMax = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);
            foreach (var df in model.DataFlows)
            {
                if (dataFlowPaths.Count >= SsisPerfLimits.MaxDataFlowPaths) break;
                var matchedTask = nodeLookup.MatchDataFlowTask(df.Task, df.SourceComponent, df.DestinationComponent, executedNodeIds);
                var matchedTaskId = matchedTask?.NodeId;
                var rows = Math.Max(0L, df.RowsSent);

                dataFlowPaths.Add(new SsisStudioPerfDataFlowPathDto(
                    TaskName: df.Task,
                    MatchedTaskId: matchedTaskId,
                    PathName: df.Path,
                    SourceComponent: df.SourceComponent,
                    DestinationComponent: df.DestinationComponent,
                    RowsSent: rows,
                    Buffers: Math.Max(0L, df.Buffers)));

                var taskKey = matchedTaskId ?? df.Task;
                if (!string.IsNullOrWhiteSpace(taskKey))
                {
                    if (!taskPathMax.TryGetValue(taskKey, out var curMax) || rows > curMax)
                        taskPathMax[taskKey] = rows;
                }

                if (matchedTaskId is not null)
                {
                    AccumulateComponentRows(matchedTaskId, df.SourceComponent, rows, nodeLookup, rowsByCompNodeId);
                    AccumulateComponentRows(matchedTaskId, df.DestinationComponent, rows, nodeLookup, rowsByCompNodeId);
                }
            }

            foreach (var (taskKey, maxRows) in taskPathMax)
            {
                rowsByTaskNodeId[taskKey] = maxRows;
                totalRowsProcessed = checked(totalRowsProcessed + maxRows);
            }
        }

        // 3. Build raw spans for critical-path and parallelism calculation.
        var rawSpans = new List<SsisPerfRawSpan>(taskInfo.Count);
        for (var i = 0; i < taskInfo.Count; i++)
        {
            var item = taskInfo[i];
            var isPkgRoot = string.Equals(item.Matched?.Kind, "Package", StringComparison.OrdinalIgnoreCase)
                || (parentByIndex[i] is null
                    && item.NormPath.Length > 0
                    && !item.NormPath.Contains('\\')
                    && containerNodeIds.Contains(item.NodeId));
            var isContainer = item.IsContainer || containerNodeIds.Contains(item.NodeId) || isPkgRoot;
            rawSpans.Add(new SsisPerfRawSpan(
                SpanId: $"ssisdb-{overview.Id}-{i}",
                NodeId: item.NodeId,
                ParentNodeId: parentByIndex[i],
                StartedAtMs: item.StartedAtMs,
                EndedAtMs: item.EndedAtMs,
                DurationMs: item.DurationMs,
                IsContainer: isContainer,
                IsPackageRoot: isPkgRoot,
                Runs: Math.Max(1L, item.Task.Runs)));
        }

        var critical = ComputeCriticalPath(rawSpans);
        var peakParallelism = ComputePeakParallelism(rawSpans);

        var overviewDurationMs = TryDurationMs(overview.Started, overview.Ended);
        var maxEndMs = rawSpans.Count > 0 ? rawSpans.Max(s => s.EndedAtMs) : 0L;
        var totalDurationMs = Math.Max(overviewDurationMs ?? 0L, maxEndMs);

        // 4. Emit per-iteration spans and aggregate per unique NodeId for nodeMetrics (so multi-iteration
        //    SSISDB loop rows combine cleanly into one aggregated node metric instead of emitting duplicate NodeIds).
        var spansOut = new List<SsisStudioPerfSpanDto>(taskInfo.Count);
        var aggByNodeId = new Dictionary<string, AggregatedPerfNode>(StringComparer.OrdinalIgnoreCase);
        var aggOrder = new List<AggregatedPerfNode>(taskInfo.Count);

        for (var i = 0; i < taskInfo.Count; i++)
        {
            var item = taskInfo[i];
            var raw = rawSpans[i];
            var parentId = parentByIndex[i];
            var isCritSpan = critical.CriticalSpanIds.Contains(raw.SpanId);
            var isCritNode = critical.CriticalNodeIds.Contains(item.NodeId);
            var baseline = ComputeBaselineDelta(item.DurationMs, item.Task.UsualMs);
            var rows = rowsByTaskNodeId.TryGetValue(item.NodeId, out var rById)
                ? (long?)rById
                : rowsByTaskNodeId.TryGetValue(item.Task.Name, out var rByName)
                    ? (long?)rByName
                    : null;
            var rps = ComputeRowsPerSec(rows, item.DurationMs);
            var kind = item.Matched?.Kind ?? (raw.IsPackageRoot ? "Package" : containerNodeIds.Contains(item.NodeId) ? "Sequence" : "Task");
            var execCount = (int)Math.Clamp(item.Task.Runs <= 0 ? 1 : item.Task.Runs, 1, int.MaxValue);
            var execName = item.Matched?.ObjectName ?? (string.IsNullOrWhiteSpace(item.Task.Name) ? LeafSegmentOf(item.NormPath) : item.Task.Name);
            var execPath = item.NormPath.Length > 0 ? item.NormPath : null;

            spansOut.Add(new SsisStudioPerfSpanDto(
                SpanId: raw.SpanId,
                NodeId: item.NodeId,
                ParentNodeId: parentId,
                MatchedNodeId: item.Matched?.NodeId,
                Surface: "controlFlow",
                DataFlowTaskId: null,
                ExecutableName: execName,
                ExecutablePath: execPath,
                Kind: kind,
                Status: item.Status,
                StartedAtMs: item.StartedAtMs,
                EndedAtMs: item.EndedAtMs,
                DurationMs: item.DurationMs,
                ExecutionCount: execCount,
                IsCriticalPath: isCritSpan,
                BaselineDurationMs: baseline.BaselineDurationMs,
                DeltaMs: baseline.DeltaMs,
                DeltaPercent: baseline.DeltaPercent,
                RegressionSeverity: baseline.RegressionSeverity,
                RowsProcessed: rows,
                RowsPerSec: rps));

            if (!aggByNodeId.TryGetValue(item.NodeId, out var agg))
            {
                agg = new AggregatedPerfNode(
                    NodeId: item.NodeId,
                    MatchedNodeId: item.Matched?.NodeId,
                    ParentNodeId: parentId,
                    ExecutableName: execName,
                    ExecutablePath: execPath,
                    Kind: kind,
                    Status: item.Status,
                    MinStartMs: item.StartedAtMs,
                    MaxEndMs: item.EndedAtMs,
                    TotalDurationMs: item.DurationMs,
                    ExecutionCount: execCount,
                    IsCriticalPath: isCritNode,
                    BaselineDurationMs: item.Task.UsualMs,
                    RowsProcessed: rows);
                aggByNodeId[item.NodeId] = agg;
                aggOrder.Add(agg);
            }
            else
            {
                if (string.IsNullOrEmpty(agg.ParentNodeId) && !string.IsNullOrEmpty(parentId))
                    agg.ParentNodeId = parentId;
                agg.MinStartMs = Math.Min(agg.MinStartMs, item.StartedAtMs);
                agg.MaxEndMs = Math.Max(agg.MaxEndMs, item.EndedAtMs);
                agg.TotalDurationMs = checked(agg.TotalDurationMs + item.DurationMs);
                agg.ExecutionCount = (int)Math.Min(int.MaxValue, (long)agg.ExecutionCount + execCount);
                agg.Status = MergeNodeStatus(agg.Status, item.Status);
                agg.IsCriticalPath |= isCritNode;
                if (agg.BaselineDurationMs is null && item.Task.UsualMs is not null)
                    agg.BaselineDurationMs = item.Task.UsualMs;
                if (agg.RowsProcessed is null && rows is not null)
                    agg.RowsProcessed = rows;
            }
        }

        // Compute normalization denominator across aggregated non-Package nodes so the slowest node reaches 1.0 intensity.
        var aggLeafDurations = aggOrder
            .Where(a => !string.Equals(a.Kind, "Package", StringComparison.OrdinalIgnoreCase))
            .Select(a => a.TotalDurationMs)
            .ToList();
        var maxNodeDurationMs = aggLeafDurations.Count > 0
            ? Math.Max(1L, aggLeafDurations.Max())
            : Math.Max(1L, totalDurationMs);

        var metricsOut = new List<SsisStudioPerfNodeMetricDto>(aggOrder.Count + rowsByCompNodeId.Count);
        var taskDurationByNodeId = new Dictionary<string, (long MinStart, long MaxEnd, long Duration, string Status, bool IsCritical)>(StringComparer.OrdinalIgnoreCase);

        foreach (var agg in aggOrder)
        {
            if (metricsOut.Count >= SsisPerfLimits.MaxNodeMetrics) break;
            var aggBaseline = ComputeBaselineDelta(agg.TotalDurationMs, agg.BaselineDurationMs);
            var aggRps = ComputeRowsPerSec(agg.RowsProcessed, agg.TotalDurationMs);
            var (intensity, tier) = ComputeHeat(agg.TotalDurationMs, maxNodeDurationMs, agg.Status, agg.IsCriticalPath);
            var share = totalDurationMs > 0 ? Math.Clamp(Math.Round(agg.TotalDurationMs / (double)totalDurationMs, 4), 0.0, 1.0) : 0.0;

            metricsOut.Add(new SsisStudioPerfNodeMetricDto(
                NodeId: agg.NodeId,
                MatchedNodeId: agg.MatchedNodeId,
                ParentNodeId: agg.ParentNodeId,
                Surface: "controlFlow",
                DataFlowTaskId: null,
                ExecutableName: agg.ExecutableName,
                ExecutablePath: agg.ExecutablePath,
                Kind: agg.Kind,
                Status: agg.Status,
                MinStartMs: agg.MinStartMs,
                MaxEndMs: agg.MaxEndMs,
                TotalDurationMs: agg.TotalDurationMs,
                ExecutionCount: agg.ExecutionCount,
                HeatIntensity: intensity,
                HeatTier: tier,
                DurationShare: share,
                IsCriticalPath: agg.IsCriticalPath,
                BaselineDurationMs: aggBaseline.BaselineDurationMs,
                DeltaMs: aggBaseline.DeltaMs,
                DeltaPercent: aggBaseline.DeltaPercent,
                RegressionSeverity: aggBaseline.RegressionSeverity,
                RowsProcessed: agg.RowsProcessed,
                RowsPerSec: aggRps));

            taskDurationByNodeId[agg.NodeId] = (agg.MinStartMs, agg.MaxEndMs, agg.TotalDurationMs, agg.Status, agg.IsCriticalPath);
        }

        matchedCount = aggOrder.Count(a => a.MatchedNodeId is not null);
        unmatchedCount = aggOrder.Count(a => a.MatchedNodeId is null);

        // Add Data Flow component metrics derived from execution_data_statistics.
        if (rowsByCompNodeId.Count > 0)
        {
            var maxCompRows = Math.Max(1L, rowsByCompNodeId.Values.Max(v => v.Rows));
            foreach (var (_, (compNode, rows, taskNodeId)) in rowsByCompNodeId)
            {
                if (metricsOut.Count >= SsisPerfLimits.MaxNodeMetrics) break;
                taskDurationByNodeId.TryGetValue(taskNodeId, out var taskTiming);
                var dur = taskTiming.Duration;
                var rps = ComputeRowsPerSec(rows, dur);
                var (intensity, tier) = ComputeHeat(rows, maxCompRows, taskTiming.Status ?? "succeeded", taskTiming.IsCritical);
                var share = totalRowsProcessed > 0 ? Math.Clamp(Math.Round(rows / (double)totalRowsProcessed, 4), 0.0, 1.0) : 0.0;

                metricsOut.Add(new SsisStudioPerfNodeMetricDto(
                    NodeId: compNode.NodeId,
                    MatchedNodeId: compNode.NodeId,
                    ParentNodeId: taskNodeId,
                    Surface: "dataFlow",
                    DataFlowTaskId: taskNodeId,
                    ExecutableName: compNode.ObjectName,
                    ExecutablePath: compNode.RefId,
                    Kind: "DataFlowComponent",
                    Status: string.IsNullOrEmpty(taskTiming.Status) ? "succeeded" : taskTiming.Status,
                    MinStartMs: taskTiming.MinStart,
                    MaxEndMs: taskTiming.MaxEnd,
                    TotalDurationMs: dur,
                    ExecutionCount: 1,
                    HeatIntensity: intensity,
                    HeatTier: tier,
                    DurationShare: share,
                    IsCriticalPath: taskTiming.IsCritical,
                    BaselineDurationMs: null,
                    DeltaMs: null,
                    DeltaPercent: null,
                    RegressionSeverity: "none",
                    RowsProcessed: rows,
                    RowsPerSec: rps));
            }
        }

        if (model.TasksTruncated || model.Tasks.Count > SsisPerfLimits.MaxSpans)
        {
            warnings.Add($"Execution task telemetry exceeded the {SsisPerfLimits.MaxSpans:N0}-span display limit and was truncated.");
        }
        if (unmatchedCount > 0 && packageNodeIds.Count > 0)
        {
            warnings.Add($"{unmatchedCount} historical SSISDB executable{(unmatchedCount == 1 ? "" : "s")} did not match a node in the current local package graph and appear in the timeline only.");
        }

        return new SsisStudioPerfLoadRunResult(
            CatalogAvailable: true,
            Error: null,
            ErrorCode: null,
            ExecutionId: overview.Id,
            Folder: overview.Folder,
            Project: overview.Project,
            Package: overview.Package,
            Status: overview.Status,
            StatusLabel: StatusLabelFor(overview.Status),
            Started: overview.Started,
            Ended: overview.Ended,
            TotalDurationMs: totalDurationMs,
            CriticalPathMs: critical.CriticalPathMs,
            PeakParallelism: peakParallelism,
            TotalRowsProcessed: totalRowsProcessed,
            SpansTruncated: model.TasksTruncated || model.Tasks.Count > SsisPerfLimits.MaxSpans,
            MatchedNodeCount: matchedCount,
            UnmatchedNodeCount: unmatchedCount,
            Warnings: warnings,
            Spans: spansOut,
            NodeMetrics: metricsOut,
            DataFlowPaths: dataFlowPaths);
    }

    private static string MergeNodeStatus(string current, string next)
    {
        static int Rank(string status) => status.ToLowerInvariant() switch
        {
            "failed" => 4,
            "cancelled" => 3,
            "running" => 2,
            "succeeded" => 1,
            _ => 0,
        };
        return Rank(next) > Rank(current) ? next : current;
    }

    private sealed class AggregatedPerfNode(
        string NodeId,
        string? MatchedNodeId,
        string? ParentNodeId,
        string ExecutableName,
        string? ExecutablePath,
        string Kind,
        string Status,
        long MinStartMs,
        long MaxEndMs,
        long TotalDurationMs,
        int ExecutionCount,
        bool IsCriticalPath,
        long? BaselineDurationMs,
        long? RowsProcessed)
    {
        public string NodeId { get; } = NodeId;
        public string? MatchedNodeId { get; } = MatchedNodeId;
        public string? ParentNodeId { get; set; } = ParentNodeId;
        public string ExecutableName { get; } = ExecutableName;
        public string? ExecutablePath { get; } = ExecutablePath;
        public string Kind { get; } = Kind;
        public string Status { get; set; } = Status;
        public long MinStartMs { get; set; } = MinStartMs;
        public long MaxEndMs { get; set; } = MaxEndMs;
        public long TotalDurationMs { get; set; } = TotalDurationMs;
        public int ExecutionCount { get; set; } = ExecutionCount;
        public bool IsCriticalPath { get; set; } = IsCriticalPath;
        public long? BaselineDurationMs { get; set; } = BaselineDurationMs;
        public long? RowsProcessed { get; set; } = RowsProcessed;
    }

    private static void AccumulateComponentRows(
        string taskNodeId,
        string? componentName,
        long rows,
        SsisPerfNodeLookup nodeLookup,
        Dictionary<string, (SsisPerfIndexedNode Node, long Rows, string TaskNodeId)> map)
    {
        if (string.IsNullOrWhiteSpace(componentName)) return;
        var comp = nodeLookup.MatchComponent(taskNodeId, componentName);
        if (comp is null) return;
        if (map.TryGetValue(comp.NodeId, out var existing))
        {
            map[comp.NodeId] = (comp, Math.Max(existing.Rows, rows), taskNodeId);
        }
        else
        {
            map[comp.NodeId] = (comp, rows, taskNodeId);
        }
    }
}

/// <summary>
/// Historical <c>SSISDB</c> execution telemetry import service (PR 7F).
/// Delegates directly to <see cref="SsisService.PackageRunsAsync"/> and <see cref="SsisService.ExecutionAsync"/>
/// without duplicating any <c>SSISDB</c> SQL queries or readers.
/// </summary>
internal sealed class SsisPerfHistoryService
{
    private readonly SsisStudioWorkspaceState state;
    private readonly Func<SsisPackageRunsArgs, CancellationToken, Task<SsisPackageRunsResult>> packageRunsAsync;
    private readonly Func<SsisExecutionArgs, CancellationToken, Task<SsisExecutionResult>> executionAsync;

    public SsisPerfHistoryService(SsisStudioWorkspaceState state, SsisService? ssisService = null)
        : this(
            state,
            ssisService is not null
                ? ssisService.PackageRunsAsync
                : (_, _) => Task.FromResult(new SsisPackageRunsResult(null, 0, new SsisError("NOT_SUPPORTED", "SSIS Catalog service is not available.", Retryable: false))),
            ssisService is not null
                ? ssisService.ExecutionAsync
                : (_, _) => Task.FromResult(new SsisExecutionResult(null, 0, new SsisError("NOT_SUPPORTED", "SSIS Catalog service is not available.", Retryable: false))))
    {
    }

    internal SsisPerfHistoryService(
        SsisStudioWorkspaceState state,
        Func<SsisPackageRunsArgs, CancellationToken, Task<SsisPackageRunsResult>> packageRunsAsync,
        Func<SsisExecutionArgs, CancellationToken, Task<SsisExecutionResult>> executionAsync)
    {
        this.state = state ?? throw new ArgumentNullException(nameof(state));
        this.packageRunsAsync = packageRunsAsync ?? throw new ArgumentNullException(nameof(packageRunsAsync));
        this.executionAsync = executionAsync ?? throw new ArgumentNullException(nameof(executionAsync));
    }

    public async Task<SsisStudioPerfListRunsResult> ListRunsAsync(SsisStudioPerfListRunsArgs args, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        SsisStudioLimits.RequireBounded(args.ConnectionId, "connectionId", SsisStudioLimits.MaxNameChars);
        if (!Guid.TryParse(args.ConnectionId, out _))
            throw new RequestException("INVALID_PARAMS", "Invalid connectionId.");
        SsisStudioLimits.RequireBounded(args.FolderName, "folderName", SsisPerfLimits.MaxFolderNameChars);
        SsisStudioLimits.RequireBounded(args.ProjectName, "projectName", SsisPerfLimits.MaxProjectNameChars);
        SsisStudioLimits.RequireBounded(args.PackageName, "packageName", SsisPerfLimits.MaxPackageNameChars);

        var requestId = ResolveRequestId(args.RequestId);
        var folder = args.FolderName.Trim();
        var project = args.ProjectName.Trim();
        var package = args.PackageName.Trim();

        var result = await packageRunsAsync(
            new SsisPackageRunsArgs(args.ConnectionId, requestId, folder, project, package),
            token).ConfigureAwait(false);

        if (result.Error is not null || result.Model is null)
        {
            return new SsisStudioPerfListRunsResult(
                CatalogAvailable: false,
                Error: result.Error?.Message ?? "Could not query SSISDB package runs.",
                ErrorCode: result.Error?.Code ?? "CATALOG_ERROR",
                Folder: folder,
                Project: project,
                Package: package,
                Runs: [],
                Truncated: false,
                AsOf: DateTimeOffset.UtcNow.ToString("O"));
        }

        var runs = result.Model.Runs
            .Select(r => new SsisStudioPerfRunSummaryDto(
                ExecutionId: r.Id,
                Status: r.Status,
                StatusLabel: SsisPerfAnalyzer.StatusLabelFor(r.Status),
                Created: r.Created,
                Started: r.Started,
                Ended: r.Ended,
                DurationMs: SsisPerfAnalyzer.TryDurationMs(r.Started, r.Ended),
                Caller: r.Caller,
                Errors: r.Errors ?? 0L,
                Warnings: r.Warnings ?? 0L))
            .ToList();

        return new SsisStudioPerfListRunsResult(
            CatalogAvailable: true,
            Error: null,
            ErrorCode: null,
            Folder: result.Model.Folder,
            Project: result.Model.Project,
            Package: result.Model.Package,
            Runs: runs,
            Truncated: result.Model.Truncated,
            AsOf: result.Model.Now);
    }

    public async Task<SsisStudioPerfLoadRunResult> LoadRunAsync(SsisStudioPerfLoadRunArgs args, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        SsisStudioLimits.RequireBounded(args.ConnectionId, "connectionId", SsisStudioLimits.MaxNameChars);
        if (!Guid.TryParse(args.ConnectionId, out _))
            throw new RequestException("INVALID_PARAMS", "Invalid connectionId.");
        if (args.ExecutionId < 1 || args.ExecutionId > SsisPerfLimits.MaxExecutionId)
            throw new RequestException("INVALID_PARAMS", "Invalid executionId.");
        SsisStudioLimits.RequireBounded(args.RootPath, "rootPath", SsisStudioLimits.MaxPathChars);
        SsisStudioLimits.RequireBounded(args.PackagePath, "packagePath", SsisStudioLimits.MaxPathChars);
        if (args.SolutionSessionId is not null)
            SsisStudioLimits.RequireBounded(args.SolutionSessionId, "solutionSessionId", SsisStudioLimits.MaxNameChars, allowEmpty: true);
        if (args.ProjectKey is not null)
            SsisStudioLimits.RequireBounded(args.ProjectKey, "projectKey", SsisStudioLimits.MaxNameChars, allowEmpty: true);

        var canonicalRoot = SsisPathGuard.CanonicalizeRoot(args.RootPath);
        var resolvedPkg = SsisPathGuard.ResolveContainedPath(canonicalRoot, args.PackagePath);
        if (!File.Exists(resolvedPkg))
            throw new RequestException("NOT_FOUND", "The open SSIS package could not be found.");

        var requestId = ResolveRequestId(args.RequestId);
        var execResult = await executionAsync(
            new SsisExecutionArgs(args.ConnectionId, requestId, args.ExecutionId, Types: null, Source: null),
            token).ConfigureAwait(false);

        if (execResult.Error is not null || execResult.Model is null)
        {
            return new SsisStudioPerfLoadRunResult(
                CatalogAvailable: false,
                Error: execResult.Error?.Message ?? $"Could not load SSISDB execution #{args.ExecutionId}.",
                ErrorCode: execResult.Error?.Code ?? "CATALOG_ERROR",
                ExecutionId: args.ExecutionId,
                Folder: string.Empty,
                Project: string.Empty,
                Package: string.Empty,
                Status: 0,
                StatusLabel: "Unavailable",
                Started: null,
                Ended: null,
                TotalDurationMs: 0,
                CriticalPathMs: 0,
                PeakParallelism: 0,
                TotalRowsProcessed: 0,
                SpansTruncated: false,
                MatchedNodeCount: 0,
                UnmatchedNodeCount: 0,
                Warnings: [],
                Spans: [],
                NodeMetrics: [],
                DataFlowPaths: []);
        }

        IReadOnlyList<SsisPerfIndexedNode> packageNodes = Array.Empty<SsisPerfIndexedNode>();
        var warnings = new List<string>();
        try
        {
            var (pkg, _) = PackageGraphMapper.LoadPackageForEditing(
                state,
                canonicalRoot,
                resolvedPkg,
                args.SolutionSessionId,
                args.ProjectKey);
            packageNodes = SsisPerfAnalyzer.BuildPackageNodeIndex(pkg);
        }
        catch (Exception ex) when (ex is RequestException or SsisCoreException or IOException)
        {
            warnings.Add($"Could not match nodes against the local package graph ({ex.Message}); showing SSISDB timeline rows only.");
        }

        return SsisPerfAnalyzer.AnalyzeExecution(execResult.Model, packageNodes, warnings);
    }

    private static string ResolveRequestId(string? raw)
    {
        if (!string.IsNullOrWhiteSpace(raw))
        {
            SsisStudioLimits.RequireBounded(raw, "requestId", SsisStudioLimits.MaxNameChars);
            if (!Guid.TryParse(raw, out var parsed))
                throw new RequestException("INVALID_PARAMS", "Invalid requestId.");
            return parsed.ToString("D");
        }
        return Guid.NewGuid().ToString("D");
    }
}

internal sealed class ListPerfRunsHandler(SsisPerfHistoryService service) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.perf.listRuns";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        var args = JsonSerializer.Deserialize<SsisStudioPerfListRunsArgs>(parameters, json)
            ?? throw new RequestException("INVALID_PARAMS", "Missing SSISDB perf listRuns parameters.");
        return await service.ListRunsAsync(args, token).ConfigureAwait(false);
    }
}

internal sealed class LoadPerfRunHandler(SsisPerfHistoryService service) : ISsisStudioHandler
{
    public string MethodName => "ssisStudio.perf.loadRun";

    public async Task<object> HandleAsync(JsonElement parameters, JsonSerializerOptions json, CancellationToken token)
    {
        var args = JsonSerializer.Deserialize<SsisStudioPerfLoadRunArgs>(parameters, json)
            ?? throw new RequestException("INVALID_PARAMS", "Missing SSISDB perf loadRun parameters.");
        return await service.LoadRunAsync(args, token).ConfigureAwait(false);
    }
}
