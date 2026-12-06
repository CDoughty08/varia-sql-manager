using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml.Linq;

namespace Varia.Ssis.Core.DataFlow;

public enum SchemaPropagationSeverity
{
    Safe,
    Warning,
    Breaking,
}

public static class SchemaPropagationChangeKinds
{
    public const string SyncInputColumn = "syncInputColumn";
    public const string SyncOutputColumn = "syncOutputColumn";
    public const string TypeNarrowing = "typeNarrowing";
    public const string UnionAllMismatch = "unionAllMismatch";
    public const string MergeJoinSortWarning = "mergeJoinSortWarning";
    public const string AggregateTypeUpdate = "aggregateTypeUpdate";
    public const string DataConversionCastWarning = "dataConversionCastWarning";
    public const string LookupMismatch = "lookupMismatch";
    public const string ScriptRebuildWarning = "scriptRebuildWarning";
    public const string DerivedExpressionReview = "derivedExpressionReview";
    public const string DestinationMetadataDrift = "destinationMetadataDrift";
    public const string BreakingRemovedColumn = "breakingRemovedColumn";
}

public static class SchemaPropagationTargetCollections
{
    public const string InputColumn = "inputColumn";
    public const string OutputColumn = "outputColumn";
    public const string ExternalMetadataColumn = "externalMetadataColumn";
    public const string None = "none";
}

public sealed record SchemaColumnSnapshot(
    string LineageId,
    string Name,
    string? DataType,
    int? Length,
    int? Precision,
    int? Scale,
    int? CodePage);

public sealed record SchemaPropagationChange(
    string ChangeId,
    int HopOrder,
    string ComponentId,
    string ComponentName,
    string ComponentKind,
    DataFlowComponentRole ComponentRole,
    string ChangeKind,
    SchemaPropagationSeverity Severity,
    bool DefaultSelected,
    bool CanApply,
    string LineageId,
    string ColumnName,
    string TargetCollection,
    string? TargetEndpointId,
    string? TargetEndpointName,
    string? TargetColumnId,
    string? BeforeName,
    string? AfterName,
    string? BeforeType,
    string? AfterType,
    string? ProposedDataType,
    int? ProposedLength,
    int? ProposedPrecision,
    int? ProposedScale,
    int? ProposedCodePage,
    string Summary,
    string? Detail = null);

public sealed record SchemaPropagationPlan(
    string? RefreshedComponentId,
    string? RefreshedComponentName,
    IReadOnlyList<SchemaPropagationChange> Changes,
    int SafeCount,
    int WarningCount,
    int BreakingCount,
    int TotalCount,
    bool HasCycles,
    IReadOnlyList<string> CycleComponentIds,
    IReadOnlyList<string> Warnings);

public sealed record SchemaPropagationApplyResult(
    int AppliedCount,
    int SkippedCount,
    IReadOnlyList<string> AppliedChangeIds,
    IReadOnlyList<string> Warnings);

/// <summary>
/// Pure in-memory downstream schema propagation planner and applier for SSIS Data Flow pipelines.
/// Walks pipelines in topological order with <c>CYCLE_DETECTED</c> protection, handling Pass-Through
/// transforms, Union All, Merge Join, Aggregate/Pivot/Unpivot, Data Conversion, Lookup,
/// Script Component, Derived Column expressions, Destination external metadata drift,
/// type-narrowing warnings, and breaking removed-column flags (never silently deleting).
/// </summary>
public static partial class DataFlowSchemaPropagator
{
    private const int MaxChanges = 2_048;
    private const int MaxChangeIdChars = 256;
    private const int MaxExpressionPreviewChars = 240;

    [GeneratedRegex(@"#\{([^}]+)\}|#(\d+)\b", RegexOptions.NonBacktracking, matchTimeoutMilliseconds: 250)]
    private static partial Regex LineageRefInExpressionRegex();

    [GeneratedRegex(@"\[([^\]]+)\]", RegexOptions.NonBacktracking, matchTimeoutMilliseconds: 250)]
    private static partial Regex BracketColumnInExpressionRegex();

    private sealed record ColumnTypeSpec(
        string? DataType,
        int? Length,
        int? Precision,
        int? Scale,
        int? CodePage)
    {
        public bool HasType => !string.IsNullOrWhiteSpace(DataType);

        public string Formatted => HasType
            ? DataFlowComponentCatalog.FormatDataType(DataType, Length, Precision, Scale)
            : "unknown";

        public bool Matches(ColumnTypeSpec other)
        {
            if (!string.Equals(NormalizeType(DataType), NormalizeType(other.DataType), StringComparison.OrdinalIgnoreCase))
                return false;
            var norm = NormalizeType(DataType);
            if (norm is "wstr" or "str" or "bytes")
            {
                if (Length != other.Length) return false;
                if (norm == "str" && CodePage is not null && other.CodePage is not null && CodePage != other.CodePage)
                    return false;
                return true;
            }
            if (norm is "numeric" or "decimal")
            {
                return Precision == other.Precision && Scale == other.Scale;
            }
            if (norm is "dbtimestamp2" or "dbtime2" or "dbtimestampoffset")
            {
                return Scale == other.Scale;
            }
            return true;
        }
    }

    private sealed class EffectiveColumn
    {
        public required string LineageId { get; init; }
        public required string Name { get; set; }
        public required ColumnTypeSpec Type { get; set; }
        public int SortKeyPosition { get; set; }
        public bool Changed { get; init; }
    }

    private sealed class ComponentNode
    {
        public required DtsxPipelineComponent Component { get; init; }
        public required string Key { get; init; }
        public required string Kind { get; init; }
        public required DataFlowComponentRole Role { get; init; }
    }

    private sealed record ResolvedEdge(
        string PathId,
        ComponentNode Source,
        DtsxComponentOutput Output,
        string OutputKey,
        ComponentNode Target,
        DtsxComponentInput Input,
        string InputKey,
        bool IsError);

    public static SchemaPropagationPlan Plan(
        DtsxDataFlowPipeline pipeline,
        string? refreshedComponentId = null,
        IReadOnlyList<SchemaColumnSnapshot>? previousOutputColumns = null)
    {
        ArgumentNullException.ThrowIfNull(pipeline);

        var warnings = new List<string>();
        var nodesOrdered = new List<ComponentNode>(pipeline.Components.Count);
        var nodesByKey = new Dictionary<string, ComponentNode>(StringComparer.OrdinalIgnoreCase);
        var outputLookup = new Dictionary<string, (ComponentNode Node, DtsxComponentOutput Output, string OutputKey)>(StringComparer.OrdinalIgnoreCase);
        var inputLookup = new Dictionary<string, (ComponentNode Node, DtsxComponentInput Input, string InputKey)>(StringComparer.OrdinalIgnoreCase);

        foreach (var comp in pipeline.Components)
        {
            var key = DataFlowComponentCatalog.ResolveComponentKey(comp);
            var (baseKind, role, _) = DataFlowComponentCatalog.Classify(comp);
            var kind = ResolveSpecializedKind(comp, baseKind);
            var node = new ComponentNode
            {
                Component = comp,
                Key = key,
                Kind = kind,
                Role = role,
            };
            nodesOrdered.Add(node);
            nodesByKey.TryAdd(key, node);
            if (!string.IsNullOrWhiteSpace(comp.Id)) nodesByKey.TryAdd(comp.Id, node);
            if (!string.IsNullOrWhiteSpace(comp.RefId)) nodesByKey.TryAdd(comp.RefId, node);

            foreach (var output in comp.Outputs)
            {
                var outKey = DataFlowComponentCatalog.ResolveOutputKey(output);
                outputLookup.TryAdd(outKey, (node, output, outKey));
                if (!string.IsNullOrWhiteSpace(output.Id)) outputLookup.TryAdd(output.Id, (node, output, outKey));
                if (!string.IsNullOrWhiteSpace(output.RefId)) outputLookup.TryAdd(output.RefId, (node, output, outKey));
            }

            foreach (var input in comp.Inputs)
            {
                var inKey = DataFlowComponentCatalog.ResolveInputKey(input);
                inputLookup.TryAdd(inKey, (node, input, inKey));
                if (!string.IsNullOrWhiteSpace(input.Id)) inputLookup.TryAdd(input.Id, (node, input, inKey));
                if (!string.IsNullOrWhiteSpace(input.RefId)) inputLookup.TryAdd(input.RefId, (node, input, inKey));
            }
        }

        // Resolve target refreshed component (if specified)
        ComponentNode? refreshedNode = null;
        if (!string.IsNullOrWhiteSpace(refreshedComponentId))
        {
            var wanted = refreshedComponentId.Trim();
            if (!nodesByKey.TryGetValue(wanted, out refreshedNode))
            {
                refreshedNode = nodesOrdered.FirstOrDefault(n =>
                    n.Component.Name.Equals(wanted, StringComparison.OrdinalIgnoreCase));
            }
        }

        // Build adjacency lists
        var edges = new List<ResolvedEdge>(pipeline.Paths.Count);
        var outgoingByComp = new Dictionary<string, List<ResolvedEdge>>(StringComparer.OrdinalIgnoreCase);
        var incomingByInputKey = new Dictionary<string, List<ResolvedEdge>>(StringComparer.OrdinalIgnoreCase);

        for (var i = 0; i < pipeline.Paths.Count; i++)
        {
            var path = pipeline.Paths[i];
            if (string.IsNullOrWhiteSpace(path.StartId) || string.IsNullOrWhiteSpace(path.EndId)) continue;
            if (!outputLookup.TryGetValue(path.StartId, out var start)) continue;
            if (!inputLookup.TryGetValue(path.EndId, out var end)) continue;

            var edge = new ResolvedEdge(
                DataFlowComponentCatalog.ResolvePathKey(path, i),
                start.Node,
                start.Output,
                start.OutputKey,
                end.Node,
                end.Input,
                end.InputKey,
                start.Output.IsErrorOut);
            edges.Add(edge);

            if (!outgoingByComp.TryGetValue(start.Node.Key, out var outList))
                outgoingByComp[start.Node.Key] = outList = [];
            outList.Add(edge);

            if (!incomingByInputKey.TryGetValue(end.InputKey, out var inList))
                incomingByInputKey[end.InputKey] = inList = [];
            inList.Add(edge);
        }

        // 1. Cycle detection via 3-color DFS & topological ordering (CYCLE_DETECTED safety)
        var color = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        var stack = new List<string>();
        var cycleComponents = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var topoOrder = new List<string>(nodesOrdered.Count);

        void Dfs(string compKey)
        {
            color[compKey] = 1;
            stack.Add(compKey);
            if (outgoingByComp.TryGetValue(compKey, out var compEdges))
            {
                foreach (var edge in compEdges)
                {
                    var nextKey = edge.Target.Key;
                    var nextColor = color.GetValueOrDefault(nextKey, 0);
                    if (nextColor == 1)
                    {
                        var startIdx = stack.FindIndex(k => k.Equals(nextKey, StringComparison.OrdinalIgnoreCase));
                        if (startIdx >= 0)
                        {
                            for (var j = startIdx; j < stack.Count; j++) cycleComponents.Add(stack[j]);
                        }
                        else
                        {
                            cycleComponents.Add(compKey);
                            cycleComponents.Add(nextKey);
                        }
                    }
                    else if (nextColor == 0)
                    {
                        Dfs(nextKey);
                    }
                }
            }
            stack.RemoveAt(stack.Count - 1);
            color[compKey] = 2;
            topoOrder.Add(compKey);
        }

        foreach (var node in nodesOrdered)
        {
            if (color.GetValueOrDefault(node.Key, 0) == 0) Dfs(node.Key);
        }
        topoOrder.Reverse();

        var hasCycles = cycleComponents.Count > 0;
        var cycleList = nodesOrdered
            .Where(n => cycleComponents.Contains(n.Key))
            .Select(n => n.Key)
            .ToList();

        if (hasCycles)
        {
            var cycleNames = nodesOrdered
                .Where(n => cycleComponents.Contains(n.Key))
                .Select(n => n.Component.Name);
            warnings.Add($"CYCLE_DETECTED: Pipeline contains a cycle involving {string.Join(" -> ", cycleNames)}. Propagation stopped safely on cyclic back-edges.");
        }

        // 2. Determine reachable downstream scope & hop depths from refreshedComponentId (if specified)
        var hopDepthByComp = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        HashSet<string>? downstreamScope = null;
        if (refreshedNode is not null)
        {
            downstreamScope = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var bfs = new Queue<(string Key, int Depth)>();
            bfs.Enqueue((refreshedNode.Key, 0));
            hopDepthByComp[refreshedNode.Key] = 0;

            while (bfs.Count > 0)
            {
                var (curKey, depth) = bfs.Dequeue();
                if (!outgoingByComp.TryGetValue(curKey, out var outEdges)) continue;
                foreach (var edge in outEdges)
                {
                    var nextKey = edge.Target.Key;
                    if (nextKey.Equals(refreshedNode.Key, StringComparison.OrdinalIgnoreCase)) continue;
                    var nextDepth = depth + 1;
                    if (downstreamScope.Add(nextKey))
                    {
                        hopDepthByComp[nextKey] = nextDepth;
                        bfs.Enqueue((nextKey, nextDepth));
                    }
                    else if (nextDepth > hopDepthByComp.GetValueOrDefault(nextKey, 0) && !cycleComponents.Contains(nextKey))
                    {
                        hopDepthByComp[nextKey] = nextDepth;
                    }
                }
            }
        }
        else
        {
            // Whole-pipeline mode: compute hop depth from roots
            foreach (var key in topoOrder)
            {
                var node = nodesByKey[key];
                var depth = node.Role == DataFlowComponentRole.Source ? 0 : 1;
                foreach (var input in node.Component.Inputs)
                {
                    var inKey = DataFlowComponentCatalog.ResolveInputKey(input);
                    if (incomingByInputKey.TryGetValue(inKey, out var inEdges))
                    {
                        foreach (var edge in inEdges)
                        {
                            if (hopDepthByComp.TryGetValue(edge.Source.Key, out var srcDepth))
                            {
                                depth = Math.Max(depth, srcDepth + 1);
                            }
                        }
                    }
                }
                hopDepthByComp[key] = depth;
            }
        }

        // 3. Track explicit previous output column diffs on refreshedComponentId (if supplied)
        var removedColumnsByLineageId = new Dictionary<string, SchemaColumnSnapshot>(StringComparer.OrdinalIgnoreCase);
        var removedColumnsByName = new Dictionary<string, SchemaColumnSnapshot>(StringComparer.OrdinalIgnoreCase);
        var changedLineageIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        if (refreshedNode is not null && previousOutputColumns is { Count: > 0 })
        {
            var currentOutByLid = new Dictionary<string, DtsxPipelineColumn>(StringComparer.OrdinalIgnoreCase);
            foreach (var output in refreshedNode.Component.Outputs)
            {
                if (output.IsErrorOut) continue;
                foreach (var col in output.OutputColumns)
                {
                    if (!string.IsNullOrWhiteSpace(col.LineageId))
                    {
                        currentOutByLid.TryAdd(col.LineageId.Trim(), col);
                    }
                }
            }

            foreach (var prev in previousOutputColumns)
            {
                if (string.IsNullOrWhiteSpace(prev.LineageId)) continue;
                var lid = prev.LineageId.Trim();
                if (!currentOutByLid.TryGetValue(lid, out var cur))
                {
                    removedColumnsByLineageId[lid] = prev;
                    if (!string.IsNullOrWhiteSpace(prev.Name))
                    {
                        removedColumnsByName.TryAdd(prev.Name.Trim(), prev);
                    }
                }
                else
                {
                    var prevType = new ColumnTypeSpec(prev.DataType, prev.Length, prev.Precision, prev.Scale, prev.CodePage);
                    var curType = ReadColumnType(cur);
                    if (!prevType.Matches(curType)
                        || !string.Equals(prev.Name, cur.Name, StringComparison.OrdinalIgnoreCase))
                    {
                        changedLineageIds.Add(lid);
                    }
                }
            }
        }

        // 4. Topological propagation pass: track effective output columns per outputKey
        var effectiveOutputCols = new Dictionary<string, Dictionary<string, EffectiveColumn>>(StringComparer.OrdinalIgnoreCase);
        var changes = new List<SchemaPropagationChange>();
        var emittedChangeIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var truncated = false;

        void AddChange(SchemaPropagationChange change)
        {
            if (changes.Count >= MaxChanges)
            {
                if (!truncated)
                {
                    truncated = true;
                    warnings.Add($"Schema propagation plan truncated at {MaxChanges} changes; additional downstream changes were omitted.");
                }
                return;
            }
            if (emittedChangeIds.Add(change.ChangeId))
            {
                changes.Add(change);
            }
        }

        foreach (var compKey in topoOrder)
        {
            var node = nodesByKey[compKey];
            var comp = node.Component;

            // Stop propagation cleanly on cyclic components if we already detected a cycle involving this component
            var isCycleNode = cycleComponents.Contains(compKey);
            var inScope = downstreamScope is null
                ? node.Role != DataFlowComponentRole.Source
                : downstreamScope.Contains(compKey);
            var hopOrder = Math.Max(1, hopDepthByComp.GetValueOrDefault(compKey, 1));

            // Collect arriving columns per input
            var arrivingByInputKey = new Dictionary<string, Dictionary<string, EffectiveColumn>>(StringComparer.OrdinalIgnoreCase);
            var allArriving = new Dictionary<string, EffectiveColumn>(StringComparer.OrdinalIgnoreCase);
            var inputColIdToLineage = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

            foreach (var input in comp.Inputs)
            {
                var inKey = DataFlowComponentCatalog.ResolveInputKey(input);
                var arriving = new Dictionary<string, EffectiveColumn>(StringComparer.OrdinalIgnoreCase);
                if (incomingByInputKey.TryGetValue(inKey, out var inEdges))
                {
                    foreach (var edge in inEdges)
                    {
                        if (effectiveOutputCols.TryGetValue(edge.OutputKey, out var upCols))
                        {
                            foreach (var (lid, ec) in upCols)
                            {
                                arriving.TryAdd(lid, ec);
                                allArriving.TryAdd(lid, ec);
                            }
                        }
                    }
                }
                arrivingByInputKey[inKey] = arriving;

                foreach (var inCol in input.InputColumns)
                {
                    var lid = inCol.LineageId?.Trim();
                    if (string.IsNullOrWhiteSpace(lid)) continue;
                    if (!string.IsNullOrWhiteSpace(inCol.Id)) inputColIdToLineage.TryAdd(inCol.Id, lid);
                    if (!string.IsNullOrWhiteSpace(inCol.RefId)) inputColIdToLineage.TryAdd(inCol.RefId, lid);
                }
            }

            // Track changes discovered locally on THIS component without mutating shared upstream EffectiveColumn instances
            var compHadInputDriftOrRemoval = false;
            var localChangedLineageIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var compOutputPlannedTypes = new Dictionary<string, EffectiveColumn>(StringComparer.OrdinalIgnoreCase);

            if (inScope && !isCycleNode)
            {
                // A. Evaluate every <inputColumn> for missing/removed lineageId and cached metadata sync
                foreach (var input in comp.Inputs)
                {
                    var inKey = DataFlowComponentCatalog.ResolveInputKey(input);
                    var arriving = arrivingByInputKey[inKey];
                    var extById = IndexColumnsById(input.ExternalMetadataColumns);

                    foreach (var inCol in input.InputColumns)
                    {
                        var lid = inCol.LineageId?.Trim() ?? string.Empty;
                        var colDisplayName = !string.IsNullOrWhiteSpace(inCol.Name)
                            ? inCol.Name
                            : (!string.IsNullOrWhiteSpace(inCol.CachedName) ? inCol.CachedName : lid);
                        var colId = ResolveColumnKey(inCol, lid);

                        if (string.IsNullOrWhiteSpace(lid)) continue;

                        if (!arriving.TryGetValue(lid, out var upCol))
                        {
                            // Check if this input actually has an upstream path (avoid flagging completely disconnected components unless removed from refreshed)
                            var hasIncomingPath = incomingByInputKey.TryGetValue(inKey, out var inEdges) && inEdges.Count > 0;
                            if (hasIncomingPath || removedColumnsByLineageId.ContainsKey(lid))
                            {
                                compHadInputDriftOrRemoval = true;
                                removedColumnsByLineageId.TryGetValue(lid, out var removedSnap);
                                var prevFmt = removedSnap is not null
                                    ? new ColumnTypeSpec(removedSnap.DataType, removedSnap.Length, removedSnap.Precision, removedSnap.Scale, removedSnap.CodePage).Formatted
                                    : ReadInputCachedType(inCol).Formatted;

                                AddChange(new SchemaPropagationChange(
                                    ChangeId: BuildChangeId(compKey, "in", colId, SchemaPropagationChangeKinds.BreakingRemovedColumn),
                                    HopOrder: hopOrder,
                                    ComponentId: compKey,
                                    ComponentName: comp.Name,
                                    ComponentKind: node.Kind,
                                    ComponentRole: node.Role,
                                    ChangeKind: SchemaPropagationChangeKinds.BreakingRemovedColumn,
                                    Severity: SchemaPropagationSeverity.Breaking,
                                    DefaultSelected: false,
                                    CanApply: false,
                                    LineageId: lid,
                                    ColumnName: colDisplayName,
                                    TargetCollection: SchemaPropagationTargetCollections.None,
                                    TargetEndpointId: inKey,
                                    TargetEndpointName: input.Name,
                                    TargetColumnId: colId,
                                    BeforeName: removedSnap?.Name ?? colDisplayName,
                                    AfterName: null,
                                    BeforeType: prevFmt == "unknown" ? null : prevFmt,
                                    AfterType: "removed",
                                    ProposedDataType: null,
                                    ProposedLength: null,
                                    ProposedPrecision: null,
                                    ProposedScale: null,
                                    ProposedCodePage: null,
                                    Summary: $"Input column '{colDisplayName}' references removed lineageId '{lid}'",
                                    Detail: "Breaking removal: this input column will not be silently deleted. Remap or remove it manually in the component editor."));
                            }
                            continue;
                        }

                        var cachedType = ReadInputCachedType(inCol);
                        var cachedName = inCol.CachedName;
                        var typeDiffers = cachedType.HasType
                            ? !cachedType.Matches(upCol.Type)
                            : upCol.Changed;
                        var nameDiffers = !string.IsNullOrWhiteSpace(cachedName)
                            && !cachedName.Equals(upCol.Name, StringComparison.OrdinalIgnoreCase);

                        if (typeDiffers || nameDiffers)
                        {
                            compHadInputDriftOrRemoval = true;
                            localChangedLineageIds.Add(lid);

                            var beforeFmt = cachedType.HasType ? cachedType.Formatted : "uncached";
                            var afterFmt = upCol.Type.Formatted;
                            var isNarrow = cachedType.HasType && upCol.Type.HasType && IsTypeNarrowing(cachedType, upCol.Type);

                            // In-place Derived Column replacement referencing changed column -> opt-in review
                            var inRawExpr = DataFlowComponentCatalog.GetElementPropertyValue(inCol.UnknownElements, "Expression");
                            var inFriendlyExpr = DataFlowComponentCatalog.GetElementPropertyValue(inCol.UnknownElements, "FriendlyExpression");
                            var isReadWriteDerived = node.Kind == "DerivedColumn"
                                && (!string.IsNullOrWhiteSpace(inRawExpr)
                                    || !string.IsNullOrWhiteSpace(inFriendlyExpr)
                                    || string.Equals(inCol.UsageType, "readWrite", StringComparison.OrdinalIgnoreCase));

                            if (isReadWriteDerived)
                            {
                                AddChange(new SchemaPropagationChange(
                                    ChangeId: BuildChangeId(compKey, "in", colId, SchemaPropagationChangeKinds.DerivedExpressionReview),
                                    HopOrder: hopOrder,
                                    ComponentId: compKey,
                                    ComponentName: comp.Name,
                                    ComponentKind: node.Kind,
                                    ComponentRole: node.Role,
                                    ChangeKind: SchemaPropagationChangeKinds.DerivedExpressionReview,
                                    Severity: SchemaPropagationSeverity.Warning,
                                    DefaultSelected: false,
                                    CanApply: true,
                                    LineageId: lid,
                                    ColumnName: colDisplayName,
                                    TargetCollection: SchemaPropagationTargetCollections.InputColumn,
                                    TargetEndpointId: inKey,
                                    TargetEndpointName: input.Name,
                                    TargetColumnId: colId,
                                    BeforeName: cachedName ?? colDisplayName,
                                    AfterName: upCol.Name,
                                    BeforeType: beforeFmt,
                                    AfterType: afterFmt,
                                    ProposedDataType: upCol.Type.DataType,
                                    ProposedLength: upCol.Type.Length,
                                    ProposedPrecision: upCol.Type.Precision,
                                    ProposedScale: upCol.Type.Scale,
                                    ProposedCodePage: upCol.Type.CodePage,
                                    Summary: $"In-place Derived Column '{colDisplayName}' input changed ({beforeFmt} -> {afterFmt})",
                                    Detail: $"Review expression '{TruncatePreview(inFriendlyExpr ?? inRawExpr)}' for compatibility with the updated column type."));
                            }
                            else if (isNarrow && node.Role != DataFlowComponentRole.Destination)
                            {
                                AddChange(new SchemaPropagationChange(
                                    ChangeId: BuildChangeId(compKey, "in", colId, SchemaPropagationChangeKinds.TypeNarrowing),
                                    HopOrder: hopOrder,
                                    ComponentId: compKey,
                                    ComponentName: comp.Name,
                                    ComponentKind: node.Kind,
                                    ComponentRole: node.Role,
                                    ChangeKind: SchemaPropagationChangeKinds.TypeNarrowing,
                                    Severity: SchemaPropagationSeverity.Warning,
                                    DefaultSelected: false,
                                    CanApply: true,
                                    LineageId: lid,
                                    ColumnName: colDisplayName,
                                    TargetCollection: SchemaPropagationTargetCollections.InputColumn,
                                    TargetEndpointId: inKey,
                                    TargetEndpointName: input.Name,
                                    TargetColumnId: colId,
                                    BeforeName: cachedName ?? colDisplayName,
                                    AfterName: upCol.Name,
                                    BeforeType: beforeFmt,
                                    AfterType: afterFmt,
                                    ProposedDataType: upCol.Type.DataType,
                                    ProposedLength: upCol.Type.Length,
                                    ProposedPrecision: upCol.Type.Precision,
                                    ProposedScale: upCol.Type.Scale,
                                    ProposedCodePage: upCol.Type.CodePage,
                                    Summary: $"Type narrowing on '{colDisplayName}' input ({beforeFmt} -> {afterFmt})",
                                    Detail: "Opt-in: upstream column narrowed in width or precision. Verify downstream transforms handle truncation safely."));
                            }
                            else
                            {
                                AddChange(new SchemaPropagationChange(
                                    ChangeId: BuildChangeId(compKey, "in", colId, SchemaPropagationChangeKinds.SyncInputColumn),
                                    HopOrder: hopOrder,
                                    ComponentId: compKey,
                                    ComponentName: comp.Name,
                                    ComponentKind: node.Kind,
                                    ComponentRole: node.Role,
                                    ChangeKind: SchemaPropagationChangeKinds.SyncInputColumn,
                                    Severity: SchemaPropagationSeverity.Safe,
                                    DefaultSelected: true,
                                    CanApply: true,
                                    LineageId: lid,
                                    ColumnName: colDisplayName,
                                    TargetCollection: SchemaPropagationTargetCollections.InputColumn,
                                    TargetEndpointId: inKey,
                                    TargetEndpointName: input.Name,
                                    TargetColumnId: colId,
                                    BeforeName: cachedName ?? colDisplayName,
                                    AfterName: upCol.Name,
                                    BeforeType: beforeFmt,
                                    AfterType: afterFmt,
                                    ProposedDataType: upCol.Type.DataType,
                                    ProposedLength: upCol.Type.Length,
                                    ProposedPrecision: upCol.Type.Precision,
                                    ProposedScale: upCol.Type.Scale,
                                    ProposedCodePage: upCol.Type.CodePage,
                                    Summary: $"Sync input column '{colDisplayName}' cached metadata ({beforeFmt} -> {afterFmt})",
                                    Detail: null));
                            }
                        }

                        // Check in-place Derived Column expression dependencies for removed or changed columns
                        var inExprRaw = DataFlowComponentCatalog.GetElementPropertyValue(inCol.UnknownElements, "Expression");
                        var inExprFriendly = DataFlowComponentCatalog.GetElementPropertyValue(inCol.UnknownElements, "FriendlyExpression");
                        if (!string.IsNullOrWhiteSpace(inExprRaw) || !string.IsNullOrWhiteSpace(inExprFriendly))
                        {
                            CheckExpressionReferences(
                                node,
                                hopOrder,
                                inKey,
                                input.Name,
                                colId,
                                lid,
                                colDisplayName,
                                inExprRaw,
                                inExprFriendly,
                                arriving,
                                removedColumnsByLineageId,
                                removedColumnsByName,
                                changedLineageIds,
                                localChangedLineageIds,
                                AddChange);
                        }

                        // Lookup join-key parity & CopyFromReferenceColumn replace-mode checks
                        if (node.Kind == "Lookup")
                        {
                            var joinRef = DataFlowComponentCatalog.GetElementPropertyValue(inCol.UnknownElements, "JoinToReferenceColumn")?.Trim();
                            if (!string.IsNullOrWhiteSpace(joinRef))
                            {
                                DtsxPipelineColumn? refExtCol = null;
                                if (!string.IsNullOrWhiteSpace(inCol.ExternalMetadataColumnId))
                                    extById.TryGetValue(inCol.ExternalMetadataColumnId, out refExtCol);
                                refExtCol ??= input.ExternalMetadataColumns.FirstOrDefault(e =>
                                    e.Name.Equals(joinRef, StringComparison.OrdinalIgnoreCase));

                                var refType = refExtCol is not null ? ReadColumnType(refExtCol) : cachedType;
                                if ((refType.HasType && !refType.Matches(upCol.Type)) || (typeDiffers && upCol.Type.HasType))
                                {
                                    AddChange(new SchemaPropagationChange(
                                        ChangeId: BuildChangeId(compKey, "lkp-join", colId, SchemaPropagationChangeKinds.LookupMismatch),
                                        HopOrder: hopOrder,
                                        ComponentId: compKey,
                                        ComponentName: comp.Name,
                                        ComponentKind: node.Kind,
                                        ComponentRole: node.Role,
                                        ChangeKind: SchemaPropagationChangeKinds.LookupMismatch,
                                        Severity: SchemaPropagationSeverity.Warning,
                                        DefaultSelected: false,
                                        CanApply: false,
                                        LineageId: lid,
                                        ColumnName: colDisplayName,
                                        TargetCollection: SchemaPropagationTargetCollections.None,
                                        TargetEndpointId: inKey,
                                        TargetEndpointName: input.Name,
                                        TargetColumnId: colId,
                                        BeforeName: colDisplayName,
                                        AfterName: joinRef,
                                        BeforeType: refType.HasType ? refType.Formatted : "unknown",
                                        AfterType: upCol.Type.Formatted,
                                        ProposedDataType: null,
                                        ProposedLength: null,
                                        ProposedPrecision: null,
                                        ProposedScale: null,
                                        ProposedCodePage: null,
                                        Summary: $"Lookup join key '{colDisplayName}' ({upCol.Type.Formatted}) may not match reference column '{joinRef}' ({refType.Formatted})",
                                        Detail: "SSIS Lookup requires exact data type, length, and code page parity between join keys and reference columns."));
                                }
                            }

                            var copyRef = DataFlowComponentCatalog.GetElementPropertyValue(inCol.UnknownElements, "CopyFromReferenceColumn")?.Trim();
                            if (!string.IsNullOrWhiteSpace(copyRef))
                            {
                                var refExt = input.ExternalMetadataColumns.FirstOrDefault(e =>
                                    e.Name.Equals(copyRef, StringComparison.OrdinalIgnoreCase));
                                if (refExt is not null)
                                {
                                    var refType = ReadColumnType(refExt);
                                    if (refType.HasType && upCol.Type.HasType && !refType.Matches(upCol.Type))
                                    {
                                        AddChange(new SchemaPropagationChange(
                                            ChangeId: BuildChangeId(compKey, "lkp-replace", colId, SchemaPropagationChangeKinds.LookupMismatch),
                                            HopOrder: hopOrder,
                                            ComponentId: compKey,
                                            ComponentName: comp.Name,
                                            ComponentKind: node.Kind,
                                            ComponentRole: node.Role,
                                            ChangeKind: SchemaPropagationChangeKinds.LookupMismatch,
                                            Severity: SchemaPropagationSeverity.Warning,
                                            DefaultSelected: false,
                                            CanApply: false,
                                            LineageId: lid,
                                            ColumnName: colDisplayName,
                                            TargetCollection: SchemaPropagationTargetCollections.None,
                                            TargetEndpointId: inKey,
                                            TargetEndpointName: input.Name,
                                            TargetColumnId: colId,
                                            BeforeName: colDisplayName,
                                            AfterName: copyRef,
                                            BeforeType: upCol.Type.Formatted,
                                            AfterType: refType.Formatted,
                                            ProposedDataType: null,
                                            ProposedLength: null,
                                            ProposedPrecision: null,
                                            ProposedScale: null,
                                            ProposedCodePage: null,
                                            Summary: $"Lookup replace column '{colDisplayName}' ({upCol.Type.Formatted}) differs from reference '{copyRef}' ({refType.Formatted})",
                                            Detail: "Replacing an input column with a Lookup reference column requires compatible metadata."));
                                    }
                                }
                            }
                        }

                        // Destination ExternalMetadataColumn drift & truncation check
                        if (node.Role == DataFlowComponentRole.Destination && !string.IsNullOrWhiteSpace(inCol.ExternalMetadataColumnId))
                        {
                            if (extById.TryGetValue(inCol.ExternalMetadataColumnId, out var extCol))
                            {
                                var extType = ReadColumnType(extCol);
                                if (extType.HasType && upCol.Type.HasType && !extType.Matches(upCol.Type))
                                {
                                    var isNarrowIntoDest = IsTypeNarrowing(upCol.Type, extType);
                                    var extId = ResolveColumnKey(extCol, extCol.Name);
                                    AddChange(new SchemaPropagationChange(
                                        ChangeId: BuildChangeId(compKey, "ext", extId, isNarrowIntoDest
                                            ? SchemaPropagationChangeKinds.TypeNarrowing
                                            : SchemaPropagationChangeKinds.DestinationMetadataDrift),
                                        HopOrder: hopOrder,
                                        ComponentId: compKey,
                                        ComponentName: comp.Name,
                                        ComponentKind: node.Kind,
                                        ComponentRole: node.Role,
                                        ChangeKind: isNarrowIntoDest
                                            ? SchemaPropagationChangeKinds.TypeNarrowing
                                            : SchemaPropagationChangeKinds.DestinationMetadataDrift,
                                        Severity: SchemaPropagationSeverity.Warning,
                                        DefaultSelected: false,
                                        CanApply: true,
                                        LineageId: lid,
                                        ColumnName: extCol.Name,
                                        TargetCollection: SchemaPropagationTargetCollections.ExternalMetadataColumn,
                                        TargetEndpointId: inKey,
                                        TargetEndpointName: input.Name,
                                        TargetColumnId: extId,
                                        BeforeName: extCol.Name,
                                        AfterName: extCol.Name,
                                        BeforeType: extType.Formatted,
                                        AfterType: upCol.Type.Formatted,
                                        ProposedDataType: upCol.Type.DataType,
                                        ProposedLength: upCol.Type.Length,
                                        ProposedPrecision: upCol.Type.Precision,
                                        ProposedScale: upCol.Type.Scale,
                                        ProposedCodePage: upCol.Type.CodePage,
                                        Summary: isNarrowIntoDest
                                            ? $"Destination column '{extCol.Name}' ({extType.Formatted}) is narrower than incoming '{upCol.Name}' ({upCol.Type.Formatted})"
                                            : $"Destination external metadata '{extCol.Name}' drifted ({extType.Formatted} vs incoming {upCol.Type.Formatted})",
                                        Detail: isNarrowIntoDest
                                            ? "Potential truncation risk at destination. Opt in to update cached external metadata only if the destination table schema has also been updated."
                                            : "Opt in to align cached destination ExternalMetadataColumn metadata with the incoming schema."));
                                }
                            }
                        }
                    }
                }

                // B. Specialized transform output / cross-input rules
                switch (node.Kind)
                {
                    case "UnionAll":
                        PlanUnionAll(node, hopOrder, arrivingByInputKey, compOutputPlannedTypes, changedLineageIds, AddChange);
                        break;
                    case "MergeJoin":
                        PlanMergeJoin(node, hopOrder, incomingByInputKey, arrivingByInputKey, effectiveOutputCols, compOutputPlannedTypes, changedLineageIds, AddChange);
                        break;
                    case "Sort":
                        PlanSort(node, hopOrder, allArriving, inputColIdToLineage, compOutputPlannedTypes, changedLineageIds, AddChange);
                        break;
                    case "Aggregate":
                    case "Pivot":
                    case "Unpivot":
                        PlanAggregatePivotUnpivot(node, hopOrder, allArriving, inputColIdToLineage, removedColumnsByLineageId, compOutputPlannedTypes, changedLineageIds, AddChange);
                        break;
                    case "DataConversion":
                        PlanDataConversion(node, hopOrder, allArriving, removedColumnsByLineageId, compOutputPlannedTypes, changedLineageIds, localChangedLineageIds, AddChange);
                        break;
                    case "Lookup":
                        PlanLookupOutputs(node, hopOrder, compOutputPlannedTypes, changedLineageIds, AddChange);
                        break;
                    case "ConditionalSplit":
                        PlanConditionalSplit(node, hopOrder, allArriving, removedColumnsByLineageId, removedColumnsByName, changedLineageIds, localChangedLineageIds, AddChange);
                        break;
                    case "DerivedColumn":
                        PlanDerivedColumnOutputs(node, hopOrder, allArriving, removedColumnsByLineageId, removedColumnsByName, changedLineageIds, localChangedLineageIds, AddChange);
                        break;
                    case "ScriptComponent":
                        if (compHadInputDriftOrRemoval)
                        {
                            AddChange(new SchemaPropagationChange(
                                ChangeId: BuildChangeId(compKey, "script", compKey, SchemaPropagationChangeKinds.ScriptRebuildWarning),
                                HopOrder: hopOrder,
                                ComponentId: compKey,
                                ComponentName: comp.Name,
                                ComponentKind: node.Kind,
                                ComponentRole: node.Role,
                                ChangeKind: SchemaPropagationChangeKinds.ScriptRebuildWarning,
                                Severity: SchemaPropagationSeverity.Warning,
                                DefaultSelected: false,
                                CanApply: false,
                                LineageId: string.Empty,
                                ColumnName: comp.Name,
                                TargetCollection: SchemaPropagationTargetCollections.None,
                                TargetEndpointId: null,
                                TargetEndpointName: null,
                                TargetColumnId: null,
                                BeforeName: null,
                                AfterName: null,
                                BeforeType: null,
                                AfterType: null,
                                ProposedDataType: null,
                                ProposedLength: null,
                                ProposedPrecision: null,
                                ProposedScale: null,
                                ProposedCodePage: null,
                                Summary: $"Rebuild Script Component '{comp.Name}' to refresh BufferWrapper.g.cs",
                                Detail: "Input column schema changed. After applying cached metadata updates, open and rebuild the Script Component so generated BufferWrapper.g.cs properties match."));
                        }
                        break;
                    case "CopyColumn":
                        PlanCopyColumn(node, hopOrder, allArriving, removedColumnsByLineageId, compOutputPlannedTypes, changedLineageIds, AddChange);
                        break;
                }
            }

            // C. Compute effective output columns for downstream hops in topological order
            foreach (var output in comp.Outputs)
            {
                var outKey = DataFlowComponentCatalog.ResolveOutputKey(output);
                var avail = new Dictionary<string, EffectiveColumn>(StringComparer.OrdinalIgnoreCase);

                var isSync = !string.IsNullOrWhiteSpace(output.SynchronousInputId)
                    && !output.SynchronousInputId.Trim().Equals("0", StringComparison.Ordinal);
                if (isSync && inputLookup.TryGetValue(output.SynchronousInputId!, out var syncIn) && syncIn.Node.Key == compKey)
                {
                    if (arrivingByInputKey.TryGetValue(syncIn.InputKey, out var syncCols))
                    {
                        foreach (var (lid, ec) in syncCols)
                        {
                            avail[lid] = new EffectiveColumn
                            {
                                LineageId = ec.LineageId,
                                Name = ec.Name,
                                Type = ec.Type,
                                SortKeyPosition = ec.SortKeyPosition,
                                Changed = ec.Changed,
                            };
                        }
                    }
                }

                foreach (var outCol in output.OutputColumns)
                {
                    if (string.IsNullOrWhiteSpace(outCol.LineageId)) continue;
                    var outLid = outCol.LineageId.Trim();
                    if (compOutputPlannedTypes.TryGetValue(outLid, out var plannedEc))
                    {
                        avail[outLid] = plannedEc;
                    }
                    else
                    {
                        avail[outLid] = new EffectiveColumn
                        {
                            LineageId = outLid,
                            Name = string.IsNullOrWhiteSpace(outCol.Name) ? outLid : outCol.Name,
                            Type = ReadColumnType(outCol),
                            SortKeyPosition = ReadSortKeyPosition(outCol),
                            Changed = changedLineageIds.Contains(outLid),
                        };
                    }
                }

                effectiveOutputCols[outKey] = avail;
            }
        }

        var safeCount = changes.Count(c => c.Severity == SchemaPropagationSeverity.Safe);
        var warnCount = changes.Count(c => c.Severity == SchemaPropagationSeverity.Warning);
        var breakCount = changes.Count(c => c.Severity == SchemaPropagationSeverity.Breaking);

        return new SchemaPropagationPlan(
            RefreshedComponentId: refreshedNode?.Key ?? refreshedComponentId,
            RefreshedComponentName: refreshedNode?.Component.Name,
            Changes: changes,
            SafeCount: safeCount,
            WarningCount: warnCount,
            BreakingCount: breakCount,
            TotalCount: changes.Count,
            HasCycles: hasCycles,
            CycleComponentIds: cycleList,
            Warnings: warnings);
    }

    /// <summary>
    /// Applies the user-selected subset of planned changes strictly to the in-memory
    /// <paramref name="pipeline"/> (never writes to disk, never silently deletes breaking columns).
    /// </summary>
    public static SchemaPropagationApplyResult Apply(
        DtsxDataFlowPipeline pipeline,
        SchemaPropagationPlan plan,
        IReadOnlyCollection<string> selectedChangeIds)
    {
        ArgumentNullException.ThrowIfNull(pipeline);
        ArgumentNullException.ThrowIfNull(plan);
        ArgumentNullException.ThrowIfNull(selectedChangeIds);

        var selectedSet = new HashSet<string>(selectedChangeIds, StringComparer.OrdinalIgnoreCase);
        var compByKey = new Dictionary<string, DtsxPipelineComponent>(StringComparer.OrdinalIgnoreCase);
        foreach (var comp in pipeline.Components)
        {
            var key = DataFlowComponentCatalog.ResolveComponentKey(comp);
            compByKey.TryAdd(key, comp);
            if (!string.IsNullOrWhiteSpace(comp.Id)) compByKey.TryAdd(comp.Id, comp);
            if (!string.IsNullOrWhiteSpace(comp.RefId)) compByKey.TryAdd(comp.RefId, comp);
        }

        var appliedIds = new List<string>();
        var warnings = new List<string>();
        var skipped = 0;

        foreach (var change in plan.Changes.OrderBy(c => c.HopOrder))
        {
            if (!selectedSet.Contains(change.ChangeId)) continue;

            // Hard safety invariant: never silently delete breaking removed columns or apply non-applicable advisory warnings.
            if (!change.CanApply
                || change.Severity == SchemaPropagationSeverity.Breaking
                || change.ChangeKind == SchemaPropagationChangeKinds.BreakingRemovedColumn
                || change.TargetCollection == SchemaPropagationTargetCollections.None)
            {
                skipped++;
                warnings.Add($"Skipped non-applicable or breaking change '{change.Summary}'.");
                continue;
            }

            if (!compByKey.TryGetValue(change.ComponentId, out var comp))
            {
                skipped++;
                continue;
            }

            var applied = change.TargetCollection switch
            {
                SchemaPropagationTargetCollections.InputColumn => ApplyToInputColumn(comp, change),
                SchemaPropagationTargetCollections.OutputColumn => ApplyToOutputColumn(comp, change),
                SchemaPropagationTargetCollections.ExternalMetadataColumn => ApplyToExternalMetadataColumn(comp, change),
                _ => false,
            };

            if (applied)
            {
                appliedIds.Add(change.ChangeId);
            }
            else
            {
                skipped++;
            }
        }

        return new SchemaPropagationApplyResult(
            AppliedCount: appliedIds.Count,
            SkippedCount: skipped,
            AppliedChangeIds: appliedIds,
            Warnings: warnings);
    }

    private static bool ApplyToInputColumn(DtsxPipelineComponent comp, SchemaPropagationChange change)
    {
        var input = FindInput(comp, change.TargetEndpointId);
        if (input is null) return false;
        var col = FindColumn(input.InputColumns, change.TargetColumnId, change.LineageId, change.ColumnName);
        if (col is null) return false;

        if (!string.IsNullOrWhiteSpace(change.AfterName))
        {
            col.CachedName = change.AfterName;
        }
        WriteColumnType(col, change.ProposedDataType, change.ProposedLength, change.ProposedPrecision, change.ProposedScale, change.ProposedCodePage, updateCachedAttrs: true);
        return true;
    }

    private static bool ApplyToOutputColumn(DtsxPipelineComponent comp, SchemaPropagationChange change)
    {
        var output = FindOutput(comp, change.TargetEndpointId);
        if (output is null) return false;
        var col = FindColumn(output.OutputColumns, change.TargetColumnId, change.LineageId, change.ColumnName);
        if (col is null) return false;

        WriteColumnType(col, change.ProposedDataType, change.ProposedLength, change.ProposedPrecision, change.ProposedScale, change.ProposedCodePage, updateCachedAttrs: false);
        return true;
    }

    private static bool ApplyToExternalMetadataColumn(DtsxPipelineComponent comp, SchemaPropagationChange change)
    {
        var input = FindInput(comp, change.TargetEndpointId);
        if (input is not null)
        {
            var extCol = FindColumn(input.ExternalMetadataColumns, change.TargetColumnId, null, change.ColumnName);
            if (extCol is not null)
            {
                WriteColumnType(extCol, change.ProposedDataType, change.ProposedLength, change.ProposedPrecision, change.ProposedScale, change.ProposedCodePage, updateCachedAttrs: false);
                return true;
            }
        }

        var output = FindOutput(comp, change.TargetEndpointId);
        if (output is not null)
        {
            var extCol = FindColumn(output.ExternalMetadataColumns, change.TargetColumnId, null, change.ColumnName);
            if (extCol is not null)
            {
                WriteColumnType(extCol, change.ProposedDataType, change.ProposedLength, change.ProposedPrecision, change.ProposedScale, change.ProposedCodePage, updateCachedAttrs: false);
                return true;
            }
        }

        return false;
    }

    private static void PlanUnionAll(
        ComponentNode node,
        int hopOrder,
        Dictionary<string, Dictionary<string, EffectiveColumn>> arrivingByInputKey,
        Dictionary<string, EffectiveColumn> compOutputPlannedTypes,
        HashSet<string> changedLineageIds,
        Action<SchemaPropagationChange> addChange)
    {
        var comp = node.Component;
        var primaryOut = comp.Outputs.FirstOrDefault(o => !o.IsErrorOut);
        if (primaryOut is null) return;
        var outKey = DataFlowComponentCatalog.ResolveOutputKey(primaryOut);

        var contributionsByTargetLid = new Dictionary<string, List<(string InputName, EffectiveColumn Col)>>(StringComparer.OrdinalIgnoreCase);

        foreach (var input in comp.Inputs)
        {
            var inKey = DataFlowComponentCatalog.ResolveInputKey(input);
            var arriving = arrivingByInputKey[inKey];
            foreach (var inCol in input.InputColumns)
            {
                var lid = inCol.LineageId?.Trim();
                if (string.IsNullOrWhiteSpace(lid)) continue;
                var targetRaw = DataFlowComponentCatalog.GetElementPropertyValue(inCol.UnknownElements, "OutputColumnLineageID")?.Trim();
                if (string.IsNullOrWhiteSpace(targetRaw)) continue;
                var targetLid = NormalizeLineagePropertyRef(targetRaw);

                if (arriving.TryGetValue(lid, out var upCol))
                {
                    if (!contributionsByTargetLid.TryGetValue(targetLid, out var list))
                        contributionsByTargetLid[targetLid] = list = [];
                    list.Add((input.Name, upCol));
                }
            }
        }

        foreach (var outCol in primaryOut.OutputColumns)
        {
            var outLid = outCol.LineageId?.Trim();
            if (string.IsNullOrWhiteSpace(outLid)) continue;
            if (!contributionsByTargetLid.TryGetValue(outLid, out var contribs) || contribs.Count == 0) continue;

            var currentOutType = ReadColumnType(outCol);
            var distinctTypes = new List<ColumnTypeSpec>();
            foreach (var (_, col) in contribs)
            {
                if (!col.Type.HasType) continue;
                if (!distinctTypes.Any(t => t.Matches(col.Type)))
                {
                    distinctTypes.Add(col.Type);
                }
            }
            if (distinctTypes.Count == 0) continue;

            var colId = ResolveColumnKey(outCol, outLid);
            if (distinctTypes.Count == 1)
            {
                var agreed = distinctTypes[0];
                if (!currentOutType.Matches(agreed))
                {
                    var isNarrow = currentOutType.HasType && IsTypeNarrowing(currentOutType, agreed);
                    addChange(new SchemaPropagationChange(
                        ChangeId: BuildChangeId(node.Key, "out", colId, isNarrow
                            ? SchemaPropagationChangeKinds.TypeNarrowing
                            : SchemaPropagationChangeKinds.SyncOutputColumn),
                        HopOrder: hopOrder,
                        ComponentId: node.Key,
                        ComponentName: comp.Name,
                        ComponentKind: node.Kind,
                        ComponentRole: node.Role,
                        ChangeKind: isNarrow
                            ? SchemaPropagationChangeKinds.TypeNarrowing
                            : SchemaPropagationChangeKinds.SyncOutputColumn,
                        Severity: isNarrow ? SchemaPropagationSeverity.Warning : SchemaPropagationSeverity.Safe,
                        DefaultSelected: !isNarrow,
                        CanApply: true,
                        LineageId: outLid,
                        ColumnName: outCol.Name,
                        TargetCollection: SchemaPropagationTargetCollections.OutputColumn,
                        TargetEndpointId: outKey,
                        TargetEndpointName: primaryOut.Name,
                        TargetColumnId: colId,
                        BeforeName: outCol.Name,
                        AfterName: outCol.Name,
                        BeforeType: currentOutType.Formatted,
                        AfterType: agreed.Formatted,
                        ProposedDataType: agreed.DataType,
                        ProposedLength: agreed.Length,
                        ProposedPrecision: agreed.Precision,
                        ProposedScale: agreed.Scale,
                        ProposedCodePage: agreed.CodePage,
                        Summary: isNarrow
                            ? $"Union All output '{outCol.Name}' narrows ({currentOutType.Formatted} -> {agreed.Formatted})"
                            : $"Sync Union All output '{outCol.Name}' ({currentOutType.Formatted} -> {agreed.Formatted})",
                        Detail: null));

                    changedLineageIds.Add(outLid);
                    compOutputPlannedTypes[outLid] = new EffectiveColumn
                    {
                        LineageId = outLid,
                        Name = outCol.Name,
                        Type = agreed,
                        SortKeyPosition = ReadSortKeyPosition(outCol),
                        Changed = true,
                    };
                }
            }
            else
            {
                // Cross-input incompatibility!
                var desc = string.Join(", ", contribs.Select(c => $"{c.InputName}: {c.Col.Type.Formatted}"));
                var widened = TryFindCommonWidenedType(distinctTypes);
                var canWiden = widened is not null && !currentOutType.Matches(widened);

                addChange(new SchemaPropagationChange(
                    ChangeId: BuildChangeId(node.Key, "union-mismatch", colId, SchemaPropagationChangeKinds.UnionAllMismatch),
                    HopOrder: hopOrder,
                    ComponentId: node.Key,
                    ComponentName: comp.Name,
                    ComponentKind: node.Kind,
                    ComponentRole: node.Role,
                    ChangeKind: SchemaPropagationChangeKinds.UnionAllMismatch,
                    Severity: SchemaPropagationSeverity.Warning,
                    DefaultSelected: false,
                    CanApply: canWiden,
                    LineageId: outLid,
                    ColumnName: outCol.Name,
                    TargetCollection: canWiden ? SchemaPropagationTargetCollections.OutputColumn : SchemaPropagationTargetCollections.None,
                    TargetEndpointId: outKey,
                    TargetEndpointName: primaryOut.Name,
                    TargetColumnId: colId,
                    BeforeName: outCol.Name,
                    AfterName: outCol.Name,
                    BeforeType: currentOutType.Formatted,
                    AfterType: widened?.Formatted ?? "incompatible",
                    ProposedDataType: widened?.DataType,
                    ProposedLength: widened?.Length,
                    ProposedPrecision: widened?.Precision,
                    ProposedScale: widened?.Scale,
                    ProposedCodePage: widened?.CodePage,
                    Summary: $"Union All output '{outCol.Name}' has mismatched input types ({desc})",
                    Detail: canWiden
                        ? $"Opt in to widen Union All output '{outCol.Name}' to {widened!.Formatted}, or align upstream inputs with Data Conversion."
                        : "Inputs have incompatible data type families. Insert a Data Conversion transform on one branch before Union All."));

                if (widened is not null)
                {
                    changedLineageIds.Add(outLid);
                    compOutputPlannedTypes[outLid] = new EffectiveColumn
                    {
                        LineageId = outLid,
                        Name = outCol.Name,
                        Type = widened,
                        SortKeyPosition = ReadSortKeyPosition(outCol),
                        Changed = true,
                    };
                }
            }
        }
    }

    private static void PlanMergeJoin(
        ComponentNode node,
        int hopOrder,
        Dictionary<string, List<ResolvedEdge>> incomingByInputKey,
        Dictionary<string, Dictionary<string, EffectiveColumn>> arrivingByInputKey,
        Dictionary<string, Dictionary<string, EffectiveColumn>> effectiveOutputCols,
        Dictionary<string, EffectiveColumn> compOutputPlannedTypes,
        HashSet<string> changedLineageIds,
        Action<SchemaPropagationChange> addChange)
    {
        var comp = node.Component;
        var numKeyColsRaw = DataFlowComponentCatalog.GetPropertyValue(comp, "NumKeyColumns");
        var numKeyCols = int.TryParse(numKeyColsRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsedKeys) && parsedKeys > 0
            ? parsedKeys
            : 1;

        var inputSortKeys = new List<(DtsxComponentInput Input, bool IsSorted, List<EffectiveColumn> Keys)>();

        foreach (var input in comp.Inputs)
        {
            var inKey = DataFlowComponentCatalog.ResolveInputKey(input);
            var isSorted = false;
            var keys = new List<EffectiveColumn>();

            if (incomingByInputKey.TryGetValue(inKey, out var inEdges) && inEdges.Count > 0)
            {
                var edge = inEdges[0];
                isSorted = ReadIsSorted(edge.Output);
                if (!isSorted)
                {
                    addChange(new SchemaPropagationChange(
                        ChangeId: BuildChangeId(node.Key, "mj-sorted", inKey, SchemaPropagationChangeKinds.MergeJoinSortWarning),
                        HopOrder: hopOrder,
                        ComponentId: node.Key,
                        ComponentName: comp.Name,
                        ComponentKind: node.Kind,
                        ComponentRole: node.Role,
                        ChangeKind: SchemaPropagationChangeKinds.MergeJoinSortWarning,
                        Severity: SchemaPropagationSeverity.Warning,
                        DefaultSelected: false,
                        CanApply: false,
                        LineageId: string.Empty,
                        ColumnName: input.Name,
                        TargetCollection: SchemaPropagationTargetCollections.None,
                        TargetEndpointId: inKey,
                        TargetEndpointName: input.Name,
                        TargetColumnId: null,
                        BeforeName: edge.Source.Component.Name,
                        AfterName: input.Name,
                        BeforeType: "IsSorted=false",
                        AfterType: "IsSorted=true required",
                        ProposedDataType: null,
                        ProposedLength: null,
                        ProposedPrecision: null,
                        ProposedScale: null,
                        ProposedCodePage: null,
                        Summary: $"Upstream output '{edge.Source.Component.Name}.{edge.Output.Name}' feeding '{input.Name}' is not marked IsSorted=true",
                        Detail: "Merge Join requires both inputs to have IsSorted=true and matching SortKeyPosition columns."));
                }

                if (effectiveOutputCols.TryGetValue(edge.OutputKey, out var upCols))
                {
                    keys = upCols.Values
                        .Where(c => c.SortKeyPosition != 0)
                        .OrderBy(c => Math.Abs(c.SortKeyPosition))
                        .ToList();
                }

                if (isSorted && keys.Count < numKeyCols)
                {
                    addChange(new SchemaPropagationChange(
                        ChangeId: BuildChangeId(node.Key, "mj-keycount", inKey, SchemaPropagationChangeKinds.MergeJoinSortWarning),
                        HopOrder: hopOrder,
                        ComponentId: node.Key,
                        ComponentName: comp.Name,
                        ComponentKind: node.Kind,
                        ComponentRole: node.Role,
                        ChangeKind: SchemaPropagationChangeKinds.MergeJoinSortWarning,
                        Severity: SchemaPropagationSeverity.Warning,
                        DefaultSelected: false,
                        CanApply: false,
                        LineageId: string.Empty,
                        ColumnName: input.Name,
                        TargetCollection: SchemaPropagationTargetCollections.None,
                        TargetEndpointId: inKey,
                        TargetEndpointName: input.Name,
                        TargetColumnId: null,
                        BeforeName: input.Name,
                        AfterName: null,
                        BeforeType: $"{keys.Count} sort key(s)",
                        AfterType: $"{numKeyCols} required",
                        ProposedDataType: null,
                        ProposedLength: null,
                        ProposedPrecision: null,
                        ProposedScale: null,
                        ProposedCodePage: null,
                        Summary: $"Merge Join '{input.Name}' has {keys.Count} SortKeyPosition column(s), but NumKeyColumns is {numKeyCols}",
                        Detail: "Ensure upstream Sort or Source output preserves SortKeyPosition on all join key columns."));
                }
            }

            inputSortKeys.Add((input, isSorted, keys));
        }

        // Compare Left vs Right join-key parity (direction & data type)
        if (inputSortKeys.Count >= 2)
        {
            var left = inputSortKeys[0];
            var right = inputSortKeys[1];
            var pairCount = Math.Min(numKeyCols, Math.Min(left.Keys.Count, right.Keys.Count));
            for (var k = 0; k < pairCount; k++)
            {
                var lk = left.Keys[k];
                var rk = right.Keys[k];

                if (Math.Sign(lk.SortKeyPosition) != Math.Sign(rk.SortKeyPosition))
                {
                    addChange(new SchemaPropagationChange(
                        ChangeId: BuildChangeId(node.Key, $"mj-dir-{k + 1}", lk.LineageId, SchemaPropagationChangeKinds.MergeJoinSortWarning),
                        HopOrder: hopOrder,
                        ComponentId: node.Key,
                        ComponentName: comp.Name,
                        ComponentKind: node.Kind,
                        ComponentRole: node.Role,
                        ChangeKind: SchemaPropagationChangeKinds.MergeJoinSortWarning,
                        Severity: SchemaPropagationSeverity.Warning,
                        DefaultSelected: false,
                        CanApply: false,
                        LineageId: lk.LineageId,
                        ColumnName: $"{lk.Name} / {rk.Name}",
                        TargetCollection: SchemaPropagationTargetCollections.None,
                        TargetEndpointId: null,
                        TargetEndpointName: null,
                        TargetColumnId: null,
                        BeforeName: lk.Name,
                        AfterName: rk.Name,
                        BeforeType: $"SortKeyPosition={lk.SortKeyPosition}",
                        AfterType: $"SortKeyPosition={rk.SortKeyPosition}",
                        ProposedDataType: null,
                        ProposedLength: null,
                        ProposedPrecision: null,
                        ProposedScale: null,
                        ProposedCodePage: null,
                        Summary: $"Merge Join key #{k + 1} sort direction mismatch: Left '{lk.Name}' ({lk.SortKeyPosition}) vs Right '{rk.Name}' ({rk.SortKeyPosition})",
                        Detail: "Both Merge Join inputs must sort join keys in the same ascending/descending order."));
                }

                if (lk.Type.HasType && rk.Type.HasType && !lk.Type.Matches(rk.Type))
                {
                    addChange(new SchemaPropagationChange(
                        ChangeId: BuildChangeId(node.Key, $"mj-key-{k + 1}", lk.LineageId, SchemaPropagationChangeKinds.MergeJoinSortWarning),
                        HopOrder: hopOrder,
                        ComponentId: node.Key,
                        ComponentName: comp.Name,
                        ComponentKind: node.Kind,
                        ComponentRole: node.Role,
                        ChangeKind: SchemaPropagationChangeKinds.MergeJoinSortWarning,
                        Severity: SchemaPropagationSeverity.Warning,
                        DefaultSelected: false,
                        CanApply: false,
                        LineageId: lk.LineageId,
                        ColumnName: $"{lk.Name} = {rk.Name}",
                        TargetCollection: SchemaPropagationTargetCollections.None,
                        TargetEndpointId: null,
                        TargetEndpointName: null,
                        TargetColumnId: null,
                        BeforeName: lk.Name,
                        AfterName: rk.Name,
                        BeforeType: lk.Type.Formatted,
                        AfterType: rk.Type.Formatted,
                        ProposedDataType: null,
                        ProposedLength: null,
                        ProposedPrecision: null,
                        ProposedScale: null,
                        ProposedCodePage: null,
                        Summary: $"Merge Join key #{k + 1} type mismatch: Left '{lk.Name}' ({lk.Type.Formatted}) vs Right '{rk.Name}' ({rk.Type.Formatted})",
                        Detail: "Merge Join requires matching data types, lengths, precisions, and code pages on join keys. Add a Data Conversion transform if needed."));
                }
            }
        }

        // Propagate Merge Join async output columns linked via InputColumnID / SourceInputColumnLineageID / name match
        var primaryOut = comp.Outputs.FirstOrDefault(o => !o.IsErrorOut);
        if (primaryOut is null) return;
        var outKey = DataFlowComponentCatalog.ResolveOutputKey(primaryOut);

        var inputColById = new Dictionary<string, EffectiveColumn>(StringComparer.OrdinalIgnoreCase);
        var arrivingByName = new Dictionary<string, EffectiveColumn>(StringComparer.OrdinalIgnoreCase);
        var allArriving = new Dictionary<string, EffectiveColumn>(StringComparer.OrdinalIgnoreCase);
        foreach (var input in comp.Inputs)
        {
            var inKey = DataFlowComponentCatalog.ResolveInputKey(input);
            var arriving = arrivingByInputKey[inKey];
            foreach (var (lid, ec) in arriving)
            {
                allArriving.TryAdd(lid, ec);
                arrivingByName.TryAdd(ec.Name, ec);
            }
            foreach (var inCol in input.InputColumns)
            {
                var lid = inCol.LineageId?.Trim();
                if (string.IsNullOrWhiteSpace(lid) || !arriving.TryGetValue(lid, out var ec)) continue;
                if (!string.IsNullOrWhiteSpace(inCol.Id)) inputColById.TryAdd(inCol.Id, ec);
                if (!string.IsNullOrWhiteSpace(inCol.RefId)) inputColById.TryAdd(inCol.RefId, ec);
            }
        }

        foreach (var outCol in primaryOut.OutputColumns)
        {
            var outLid = outCol.LineageId?.Trim();
            if (string.IsNullOrWhiteSpace(outLid)) continue;

            EffectiveColumn? srcCol = null;
            var propRef = DataFlowComponentCatalog.GetElementPropertyValue(outCol.UnknownElements, "InputColumnID")
                ?? DataFlowComponentCatalog.GetElementPropertyValue(outCol.UnknownElements, "SourceInputColumnLineageID")
                ?? DataFlowComponentCatalog.GetElementPropertyValue(outCol.UnknownElements, "InputColumnLineageID");
            if (!string.IsNullOrWhiteSpace(propRef))
            {
                var norm = NormalizeLineagePropertyRef(propRef);
                if (!inputColById.TryGetValue(norm, out srcCol))
                    allArriving.TryGetValue(norm, out srcCol);
            }
            srcCol ??= arrivingByName.GetValueOrDefault(outCol.Name);
            if (srcCol is null || !srcCol.Type.HasType) continue;

            var curOutType = ReadColumnType(outCol);
            if (curOutType.Matches(srcCol.Type)) continue;

            var isNarrow = curOutType.HasType && IsTypeNarrowing(curOutType, srcCol.Type);
            var colId = ResolveColumnKey(outCol, outLid);
            addChange(new SchemaPropagationChange(
                ChangeId: BuildChangeId(node.Key, "out", colId, isNarrow
                    ? SchemaPropagationChangeKinds.TypeNarrowing
                    : SchemaPropagationChangeKinds.SyncOutputColumn),
                HopOrder: hopOrder,
                ComponentId: node.Key,
                ComponentName: comp.Name,
                ComponentKind: node.Kind,
                ComponentRole: node.Role,
                ChangeKind: isNarrow
                    ? SchemaPropagationChangeKinds.TypeNarrowing
                    : SchemaPropagationChangeKinds.SyncOutputColumn,
                Severity: isNarrow ? SchemaPropagationSeverity.Warning : SchemaPropagationSeverity.Safe,
                DefaultSelected: !isNarrow,
                CanApply: true,
                LineageId: outLid,
                ColumnName: outCol.Name,
                TargetCollection: SchemaPropagationTargetCollections.OutputColumn,
                TargetEndpointId: outKey,
                TargetEndpointName: primaryOut.Name,
                TargetColumnId: colId,
                BeforeName: outCol.Name,
                AfterName: outCol.Name,
                BeforeType: curOutType.Formatted,
                AfterType: srcCol.Type.Formatted,
                ProposedDataType: srcCol.Type.DataType,
                ProposedLength: srcCol.Type.Length,
                ProposedPrecision: srcCol.Type.Precision,
                ProposedScale: srcCol.Type.Scale,
                ProposedCodePage: srcCol.Type.CodePage,
                Summary: $"Sync Merge Join output '{outCol.Name}' ({curOutType.Formatted} -> {srcCol.Type.Formatted})",
                Detail: null));

            changedLineageIds.Add(outLid);
            compOutputPlannedTypes[outLid] = new EffectiveColumn
            {
                LineageId = outLid,
                Name = outCol.Name,
                Type = srcCol.Type,
                SortKeyPosition = ReadSortKeyPosition(outCol),
                Changed = true,
            };
        }
    }

    private static void PlanSort(
        ComponentNode node,
        int hopOrder,
        Dictionary<string, EffectiveColumn> allArriving,
        Dictionary<string, string> inputColIdToLineage,
        Dictionary<string, EffectiveColumn> compOutputPlannedTypes,
        HashSet<string> changedLineageIds,
        Action<SchemaPropagationChange> addChange)
    {
        var comp = node.Component;
        var primaryOut = comp.Outputs.FirstOrDefault(o => !o.IsErrorOut);
        if (primaryOut is null) return;
        var outKey = DataFlowComponentCatalog.ResolveOutputKey(primaryOut);
        var arrivingByName = allArriving.Values
            .GroupBy(c => c.Name, StringComparer.OrdinalIgnoreCase)
            .ToDictionary(g => g.Key, g => g.First(), StringComparer.OrdinalIgnoreCase);

        foreach (var outCol in primaryOut.OutputColumns)
        {
            var outLid = outCol.LineageId?.Trim();
            if (string.IsNullOrWhiteSpace(outLid)) continue;

            var srcRef = DataFlowComponentCatalog.GetElementPropertyValue(outCol.UnknownElements, "SortColumnId")
                ?? DataFlowComponentCatalog.GetElementPropertyValue(outCol.UnknownElements, "SourceInputColumnLineageID")
                ?? DataFlowComponentCatalog.GetElementPropertyValue(outCol.UnknownElements, "InputColumnLineageID");

            EffectiveColumn? upCol = null;
            if (!string.IsNullOrWhiteSpace(srcRef))
            {
                var norm = NormalizeLineagePropertyRef(srcRef);
                if (!allArriving.TryGetValue(norm, out upCol) && inputColIdToLineage.TryGetValue(norm, out var mappedLid))
                {
                    allArriving.TryGetValue(mappedLid, out upCol);
                }
            }
            upCol ??= arrivingByName.GetValueOrDefault(outCol.Name);
            if (upCol is null || !upCol.Type.HasType) continue;

            var curType = ReadColumnType(outCol);
            if (curType.Matches(upCol.Type)) continue;

            var isNarrow = curType.HasType && IsTypeNarrowing(curType, upCol.Type);
            var colId = ResolveColumnKey(outCol, outLid);
            addChange(new SchemaPropagationChange(
                ChangeId: BuildChangeId(node.Key, "out", colId, isNarrow
                    ? SchemaPropagationChangeKinds.TypeNarrowing
                    : SchemaPropagationChangeKinds.SyncOutputColumn),
                HopOrder: hopOrder,
                ComponentId: node.Key,
                ComponentName: comp.Name,
                ComponentKind: node.Kind,
                ComponentRole: node.Role,
                ChangeKind: isNarrow
                    ? SchemaPropagationChangeKinds.TypeNarrowing
                    : SchemaPropagationChangeKinds.SyncOutputColumn,
                Severity: isNarrow ? SchemaPropagationSeverity.Warning : SchemaPropagationSeverity.Safe,
                DefaultSelected: !isNarrow,
                CanApply: true,
                LineageId: outLid,
                ColumnName: outCol.Name,
                TargetCollection: SchemaPropagationTargetCollections.OutputColumn,
                TargetEndpointId: outKey,
                TargetEndpointName: primaryOut.Name,
                TargetColumnId: colId,
                BeforeName: outCol.Name,
                AfterName: outCol.Name,
                BeforeType: curType.Formatted,
                AfterType: upCol.Type.Formatted,
                ProposedDataType: upCol.Type.DataType,
                ProposedLength: upCol.Type.Length,
                ProposedPrecision: upCol.Type.Precision,
                ProposedScale: upCol.Type.Scale,
                ProposedCodePage: upCol.Type.CodePage,
                Summary: $"Sync Sort output '{outCol.Name}' ({curType.Formatted} -> {upCol.Type.Formatted})",
                Detail: null));

            changedLineageIds.Add(outLid);
            compOutputPlannedTypes[outLid] = new EffectiveColumn
            {
                LineageId = outLid,
                Name = outCol.Name,
                Type = upCol.Type,
                SortKeyPosition = ReadSortKeyPosition(outCol),
                Changed = true,
            };
        }
    }

    private static void PlanAggregatePivotUnpivot(
        ComponentNode node,
        int hopOrder,
        Dictionary<string, EffectiveColumn> allArriving,
        Dictionary<string, string> inputColIdToLineage,
        Dictionary<string, SchemaColumnSnapshot> removedColumnsByLineageId,
        Dictionary<string, EffectiveColumn> compOutputPlannedTypes,
        HashSet<string> changedLineageIds,
        Action<SchemaPropagationChange> addChange)
    {
        var comp = node.Component;

        // Unpivot maps inputColumns -> DestinationColumn (outputColumn lineageId or id)
        var unpivotSourcesByOutput = new Dictionary<string, List<EffectiveColumn>>(StringComparer.OrdinalIgnoreCase);
        if (node.Kind == "Unpivot")
        {
            foreach (var input in comp.Inputs)
            {
                foreach (var inCol in input.InputColumns)
                {
                    var lid = inCol.LineageId?.Trim();
                    if (string.IsNullOrWhiteSpace(lid) || !allArriving.TryGetValue(lid, out var upCol)) continue;
                    var destRaw = DataFlowComponentCatalog.GetElementPropertyValue(inCol.UnknownElements, "DestinationColumn")?.Trim();
                    if (string.IsNullOrWhiteSpace(destRaw)) continue;
                    var destKey = NormalizeLineagePropertyRef(destRaw);
                    if (!unpivotSourcesByOutput.TryGetValue(destKey, out var list))
                        unpivotSourcesByOutput[destKey] = list = [];
                    list.Add(upCol);
                }
            }
        }

        foreach (var output in comp.Outputs)
        {
            if (output.IsErrorOut) continue;
            var outKey = DataFlowComponentCatalog.ResolveOutputKey(output);

            foreach (var outCol in output.OutputColumns)
            {
                var outLid = outCol.LineageId?.Trim();
                if (string.IsNullOrWhiteSpace(outLid)) continue;
                var colId = ResolveColumnKey(outCol, outLid);

                // Resolve SourceColumn / AggregationColumnId / SourceInputColumnLineageID / Unpivot DestinationColumn
                var srcProp = DataFlowComponentCatalog.GetElementPropertyValue(outCol.UnknownElements, "SourceColumn")
                    ?? DataFlowComponentCatalog.GetElementPropertyValue(outCol.UnknownElements, "AggregationColumnId")
                    ?? DataFlowComponentCatalog.GetElementPropertyValue(outCol.UnknownElements, "SourceInputColumnLineageID")
                    ?? DataFlowComponentCatalog.GetElementPropertyValue(outCol.UnknownElements, "InputColumnLineageID");

                EffectiveColumn? upCol = null;
                string? unresolvedRef = null;

                if (!string.IsNullOrWhiteSpace(srcProp))
                {
                    var norm = NormalizeLineagePropertyRef(srcProp);
                    if (!allArriving.TryGetValue(norm, out upCol))
                    {
                        if (inputColIdToLineage.TryGetValue(norm, out var mappedLid))
                        {
                            allArriving.TryGetValue(mappedLid, out upCol);
                        }
                    }
                    if (upCol is null) unresolvedRef = norm;
                }
                else if (node.Kind == "Unpivot")
                {
                    List<EffectiveColumn>? unpivotContribs = null;
                    if (!unpivotSourcesByOutput.TryGetValue(outLid, out unpivotContribs)
                        && !string.IsNullOrWhiteSpace(outCol.Id))
                    {
                        unpivotSourcesByOutput.TryGetValue(outCol.Id, out unpivotContribs);
                    }
                    if (unpivotContribs is { Count: > 0 })
                    {
                        var distinct = new List<ColumnTypeSpec>();
                        foreach (var c in unpivotContribs)
                        {
                            if (c.Type.HasType && !distinct.Any(t => t.Matches(c.Type))) distinct.Add(c.Type);
                        }
                        if (distinct.Count == 1)
                        {
                            upCol = unpivotContribs[0];
                        }
                        else if (distinct.Count > 1)
                        {
                            var widened = TryFindCommonWidenedType(distinct);
                            var curOutType = ReadColumnType(outCol);
                            addChange(new SchemaPropagationChange(
                                ChangeId: BuildChangeId(node.Key, "unpivot", colId, SchemaPropagationChangeKinds.AggregateTypeUpdate),
                                HopOrder: hopOrder,
                                ComponentId: node.Key,
                                ComponentName: comp.Name,
                                ComponentKind: node.Kind,
                                ComponentRole: node.Role,
                                ChangeKind: SchemaPropagationChangeKinds.AggregateTypeUpdate,
                                Severity: SchemaPropagationSeverity.Warning,
                                DefaultSelected: false,
                                CanApply: widened is not null && !curOutType.Matches(widened),
                                LineageId: outLid,
                                ColumnName: outCol.Name,
                                TargetCollection: widened is not null ? SchemaPropagationTargetCollections.OutputColumn : SchemaPropagationTargetCollections.None,
                                TargetEndpointId: outKey,
                                TargetEndpointName: output.Name,
                                TargetColumnId: colId,
                                BeforeName: outCol.Name,
                                AfterName: outCol.Name,
                                BeforeType: curOutType.Formatted,
                                AfterType: widened?.Formatted ?? "incompatible",
                                ProposedDataType: widened?.DataType,
                                ProposedLength: widened?.Length,
                                ProposedPrecision: widened?.Precision,
                                ProposedScale: widened?.Scale,
                                ProposedCodePage: widened?.CodePage,
                                Summary: $"Unpivot output '{outCol.Name}' receives mismatched source column types",
                                Detail: widened is not null
                                    ? $"Opt in to widen Unpivot destination column '{outCol.Name}' to {widened.Formatted}."
                                    : "Source columns mapped to this Unpivot destination have incompatible types."));
                            continue;
                        }
                    }
                }

                if (unresolvedRef is not null)
                {
                    // Skip synthetic CountAll rows whose AggregationColumnId is "0"
                    if (unresolvedRef == "0") continue;
                    removedColumnsByLineageId.TryGetValue(unresolvedRef, out var removedSnap);
                    addChange(new SchemaPropagationChange(
                        ChangeId: BuildChangeId(node.Key, "agg-missing", colId, SchemaPropagationChangeKinds.BreakingRemovedColumn),
                        HopOrder: hopOrder,
                        ComponentId: node.Key,
                        ComponentName: comp.Name,
                        ComponentKind: node.Kind,
                        ComponentRole: node.Role,
                        ChangeKind: SchemaPropagationChangeKinds.BreakingRemovedColumn,
                        Severity: SchemaPropagationSeverity.Breaking,
                        DefaultSelected: false,
                        CanApply: false,
                        LineageId: outLid,
                        ColumnName: outCol.Name,
                        TargetCollection: SchemaPropagationTargetCollections.None,
                        TargetEndpointId: outKey,
                        TargetEndpointName: output.Name,
                        TargetColumnId: colId,
                        BeforeName: removedSnap?.Name ?? outCol.Name,
                        AfterName: null,
                        BeforeType: ReadColumnType(outCol).Formatted,
                        AfterType: "removed",
                        ProposedDataType: null,
                        ProposedLength: null,
                        ProposedPrecision: null,
                        ProposedScale: null,
                        ProposedCodePage: null,
                        Summary: $"{node.Kind} output '{outCol.Name}' references missing source column '{unresolvedRef}'",
                        Detail: "Breaking removal: output column will not be silently deleted. Update or remove it manually."));
                    continue;
                }

                if (upCol is null || !upCol.Type.HasType) continue;

                var currentOutType = ReadColumnType(outCol);
                var aggType = DataFlowComponentCatalog.GetElementPropertyValue(outCol.UnknownElements, "AggregationType")?.Trim();

                // Count / CountAll / CountDistinct produce integer counts regardless of source column type
                if (node.Kind == "Aggregate" && aggType is "1" or "2" or "3")
                {
                    continue;
                }

                // Sum (4) or Average (5) require numeric input
                if (node.Kind == "Aggregate" && aggType is "4" or "5")
                {
                    if (!IsNumericType(upCol.Type.DataType))
                    {
                        addChange(new SchemaPropagationChange(
                            ChangeId: BuildChangeId(node.Key, "agg-nonnum", colId, SchemaPropagationChangeKinds.AggregateTypeUpdate),
                            HopOrder: hopOrder,
                            ComponentId: node.Key,
                            ComponentName: comp.Name,
                            ComponentKind: node.Kind,
                            ComponentRole: node.Role,
                            ChangeKind: SchemaPropagationChangeKinds.AggregateTypeUpdate,
                            Severity: SchemaPropagationSeverity.Warning,
                            DefaultSelected: false,
                            CanApply: false,
                            LineageId: outLid,
                            ColumnName: outCol.Name,
                            TargetCollection: SchemaPropagationTargetCollections.None,
                            TargetEndpointId: outKey,
                            TargetEndpointName: output.Name,
                            TargetColumnId: colId,
                            BeforeName: outCol.Name,
                            AfterName: outCol.Name,
                            BeforeType: currentOutType.Formatted,
                            AfterType: upCol.Type.Formatted,
                            ProposedDataType: null,
                            ProposedLength: null,
                            ProposedPrecision: null,
                            ProposedScale: null,
                            ProposedCodePage: null,
                            Summary: $"Aggregate {(aggType == "4" ? "SUM" : "AVG")} output '{outCol.Name}' cannot operate on non-numeric source type {upCol.Type.Formatted}",
                            Detail: "Change the aggregation operation or convert the input column to a numeric type."));
                        continue;
                    }

                    var promoted = PromoteAggregateNumericType(upCol.Type, aggType == "5");
                    if (!currentOutType.Matches(promoted))
                    {
                        addChange(new SchemaPropagationChange(
                            ChangeId: BuildChangeId(node.Key, "agg-num", colId, SchemaPropagationChangeKinds.AggregateTypeUpdate),
                            HopOrder: hopOrder,
                            ComponentId: node.Key,
                            ComponentName: comp.Name,
                            ComponentKind: node.Kind,
                            ComponentRole: node.Role,
                            ChangeKind: SchemaPropagationChangeKinds.AggregateTypeUpdate,
                            Severity: SchemaPropagationSeverity.Warning,
                            DefaultSelected: false,
                            CanApply: true,
                            LineageId: outLid,
                            ColumnName: outCol.Name,
                            TargetCollection: SchemaPropagationTargetCollections.OutputColumn,
                            TargetEndpointId: outKey,
                            TargetEndpointName: output.Name,
                            TargetColumnId: colId,
                            BeforeName: outCol.Name,
                            AfterName: outCol.Name,
                            BeforeType: currentOutType.Formatted,
                            AfterType: promoted.Formatted,
                            ProposedDataType: promoted.DataType,
                            ProposedLength: promoted.Length,
                            ProposedPrecision: promoted.Precision,
                            ProposedScale: promoted.Scale,
                            ProposedCodePage: promoted.CodePage,
                            Summary: $"Update Aggregate {(aggType == "4" ? "SUM" : "AVG")} output '{outCol.Name}' ({currentOutType.Formatted} -> {promoted.Formatted})",
                            Detail: "Source numeric column changed; opt in to update the aggregated output column metadata."));

                        changedLineageIds.Add(outLid);
                        compOutputPlannedTypes[outLid] = new EffectiveColumn
                        {
                            LineageId = outLid,
                            Name = outCol.Name,
                            Type = promoted,
                            SortKeyPosition = ReadSortKeyPosition(outCol),
                            Changed = true,
                        };
                    }
                    continue;
                }

                // GroupBy (0), Minimum (6), Maximum (7), Pivot, Unpivot: output follows source type
                if (!currentOutType.Matches(upCol.Type))
                {
                    var isNarrow = currentOutType.HasType && IsTypeNarrowing(currentOutType, upCol.Type);
                    var isPivotOrUnpivot = node.Kind is "Pivot" or "Unpivot";
                    var changeKind = isNarrow
                        ? SchemaPropagationChangeKinds.TypeNarrowing
                        : (isPivotOrUnpivot ? SchemaPropagationChangeKinds.AggregateTypeUpdate : SchemaPropagationChangeKinds.SyncOutputColumn);
                    var severity = isNarrow ? SchemaPropagationSeverity.Warning : SchemaPropagationSeverity.Safe;

                    addChange(new SchemaPropagationChange(
                        ChangeId: BuildChangeId(node.Key, "out", colId, changeKind),
                        HopOrder: hopOrder,
                        ComponentId: node.Key,
                        ComponentName: comp.Name,
                        ComponentKind: node.Kind,
                        ComponentRole: node.Role,
                        ChangeKind: changeKind,
                        Severity: severity,
                        DefaultSelected: severity == SchemaPropagationSeverity.Safe,
                        CanApply: true,
                        LineageId: outLid,
                        ColumnName: outCol.Name,
                        TargetCollection: SchemaPropagationTargetCollections.OutputColumn,
                        TargetEndpointId: outKey,
                        TargetEndpointName: output.Name,
                        TargetColumnId: colId,
                        BeforeName: outCol.Name,
                        AfterName: outCol.Name,
                        BeforeType: currentOutType.Formatted,
                        AfterType: upCol.Type.Formatted,
                        ProposedDataType: upCol.Type.DataType,
                        ProposedLength: upCol.Type.Length,
                        ProposedPrecision: upCol.Type.Precision,
                        ProposedScale: upCol.Type.Scale,
                        ProposedCodePage: upCol.Type.CodePage,
                        Summary: $"Sync {node.Kind} output '{outCol.Name}' ({currentOutType.Formatted} -> {upCol.Type.Formatted})",
                        Detail: isNarrow ? "Opt-in: source column narrowed in width or precision." : null));

                    changedLineageIds.Add(outLid);
                    compOutputPlannedTypes[outLid] = new EffectiveColumn
                    {
                        LineageId = outLid,
                        Name = outCol.Name,
                        Type = upCol.Type,
                        SortKeyPosition = ReadSortKeyPosition(outCol),
                        Changed = true,
                    };
                }
            }
        }
    }

    private static void PlanDataConversion(
        ComponentNode node,
        int hopOrder,
        Dictionary<string, EffectiveColumn> allArriving,
        Dictionary<string, SchemaColumnSnapshot> removedColumnsByLineageId,
        Dictionary<string, EffectiveColumn> compOutputPlannedTypes,
        HashSet<string> changedLineageIds,
        HashSet<string> localChangedLineageIds,
        Action<SchemaPropagationChange> addChange)
    {
        var comp = node.Component;
        foreach (var output in comp.Outputs)
        {
            if (output.IsErrorOut) continue;
            var outKey = DataFlowComponentCatalog.ResolveOutputKey(output);

            foreach (var outCol in output.OutputColumns)
            {
                var outLid = outCol.LineageId?.Trim();
                if (string.IsNullOrWhiteSpace(outLid)) continue;
                var srcProp = DataFlowComponentCatalog.GetElementPropertyValue(outCol.UnknownElements, "SourceInputColumnLineageID")
                    ?? DataFlowComponentCatalog.GetElementPropertyValue(outCol.UnknownElements, "InputColumnLineageID");
                if (string.IsNullOrWhiteSpace(srcProp)) continue;

                var srcLid = NormalizeLineagePropertyRef(srcProp);
                var colId = ResolveColumnKey(outCol, outLid);

                if (!allArriving.TryGetValue(srcLid, out var upCol))
                {
                    removedColumnsByLineageId.TryGetValue(srcLid, out var removedSnap);
                    addChange(new SchemaPropagationChange(
                        ChangeId: BuildChangeId(node.Key, "dc-missing", colId, SchemaPropagationChangeKinds.BreakingRemovedColumn),
                        HopOrder: hopOrder,
                        ComponentId: node.Key,
                        ComponentName: comp.Name,
                        ComponentKind: node.Kind,
                        ComponentRole: node.Role,
                        ChangeKind: SchemaPropagationChangeKinds.BreakingRemovedColumn,
                        Severity: SchemaPropagationSeverity.Breaking,
                        DefaultSelected: false,
                        CanApply: false,
                        LineageId: outLid,
                        ColumnName: outCol.Name,
                        TargetCollection: SchemaPropagationTargetCollections.None,
                        TargetEndpointId: outKey,
                        TargetEndpointName: output.Name,
                        TargetColumnId: colId,
                        BeforeName: removedSnap?.Name ?? outCol.Name,
                        AfterName: null,
                        BeforeType: ReadColumnType(outCol).Formatted,
                        AfterType: "removed",
                        ProposedDataType: null,
                        ProposedLength: null,
                        ProposedPrecision: null,
                        ProposedScale: null,
                        ProposedCodePage: null,
                        Summary: $"Data Conversion output '{outCol.Name}' references removed SourceInputColumnLineageID '{srcLid}'",
                        Detail: "Breaking removal: conversion output will not be silently deleted. Remap or remove it manually."));
                    continue;
                }

                // Preserve the user's explicit target conversion type! Flag invalid casts or narrowing.
                var targetType = ReadColumnType(outCol);
                if (!upCol.Type.HasType || !targetType.HasType) continue;

                if (!IsValidSsisCast(upCol.Type.DataType!, targetType.DataType!))
                {
                    addChange(new SchemaPropagationChange(
                        ChangeId: BuildChangeId(node.Key, "dc-invalid", colId, SchemaPropagationChangeKinds.DataConversionCastWarning),
                        HopOrder: hopOrder,
                        ComponentId: node.Key,
                        ComponentName: comp.Name,
                        ComponentKind: node.Kind,
                        ComponentRole: node.Role,
                        ChangeKind: SchemaPropagationChangeKinds.DataConversionCastWarning,
                        Severity: SchemaPropagationSeverity.Warning,
                        DefaultSelected: false,
                        CanApply: false,
                        LineageId: outLid,
                        ColumnName: outCol.Name,
                        TargetCollection: SchemaPropagationTargetCollections.None,
                        TargetEndpointId: outKey,
                        TargetEndpointName: output.Name,
                        TargetColumnId: colId,
                        BeforeName: upCol.Name,
                        AfterName: outCol.Name,
                        BeforeType: upCol.Type.Formatted,
                        AfterType: targetType.Formatted,
                        ProposedDataType: null,
                        ProposedLength: null,
                        ProposedPrecision: null,
                        ProposedScale: null,
                        ProposedCodePage: null,
                        Summary: $"Invalid Data Conversion cast on '{outCol.Name}': {upCol.Type.Formatted} -> {targetType.Formatted}",
                        Detail: "The updated upstream column type cannot be directly cast to the configured target type. Preserving explicit conversion target for manual review."));
                }
                else if ((upCol.Changed || changedLineageIds.Contains(srcLid) || localChangedLineageIds.Contains(srcLid)) && IsTypeNarrowing(upCol.Type, targetType))
                {
                    // Source widened beyond the conversion target (e.g. wstr(50)->wstr(200) into str(50)):
                    // Preserve explicit target family (str) and offer opt-in widening of length if same string/binary family!
                    var proposed = TryWidenConversionTargetPreservingFamily(upCol.Type, targetType);
                    addChange(new SchemaPropagationChange(
                        ChangeId: BuildChangeId(node.Key, "dc-narrow", colId, SchemaPropagationChangeKinds.TypeNarrowing),
                        HopOrder: hopOrder,
                        ComponentId: node.Key,
                        ComponentName: comp.Name,
                        ComponentKind: node.Kind,
                        ComponentRole: node.Role,
                        ChangeKind: SchemaPropagationChangeKinds.TypeNarrowing,
                        Severity: SchemaPropagationSeverity.Warning,
                        DefaultSelected: false,
                        CanApply: proposed is not null,
                        LineageId: outLid,
                        ColumnName: outCol.Name,
                        TargetCollection: proposed is not null ? SchemaPropagationTargetCollections.OutputColumn : SchemaPropagationTargetCollections.None,
                        TargetEndpointId: outKey,
                        TargetEndpointName: output.Name,
                        TargetColumnId: colId,
                        BeforeName: upCol.Name,
                        AfterName: outCol.Name,
                        BeforeType: targetType.Formatted,
                        AfterType: proposed?.Formatted ?? targetType.Formatted,
                        ProposedDataType: proposed?.DataType,
                        ProposedLength: proposed?.Length,
                        ProposedPrecision: proposed?.Precision,
                        ProposedScale: proposed?.Scale,
                        ProposedCodePage: proposed?.CodePage,
                        Summary: $"Data Conversion '{outCol.Name}' ({targetType.Formatted}) truncates updated source '{upCol.Name}' ({upCol.Type.Formatted})",
                        Detail: proposed is not null
                            ? $"Preserving explicit target type {targetType.DataType}. Opt in to widen conversion length to {proposed.Formatted}, or leave unchecked to keep intentional truncation."
                            : "Upstream source widened past the configured conversion target. Review Data Conversion settings."));

                    // Do NOT mutate effective output type for downstream unless user opts in, keeping targetType intact.
                    compOutputPlannedTypes[outLid] = new EffectiveColumn
                    {
                        LineageId = outLid,
                        Name = outCol.Name,
                        Type = targetType,
                        SortKeyPosition = ReadSortKeyPosition(outCol),
                        Changed = false,
                    };
                }
            }
        }
    }

    private static void PlanLookupOutputs(
        ComponentNode node,
        int hopOrder,
        Dictionary<string, EffectiveColumn> compOutputPlannedTypes,
        HashSet<string> changedLineageIds,
        Action<SchemaPropagationChange> addChange)
    {
        var comp = node.Component;
        foreach (var output in comp.Outputs)
        {
            if (output.IsErrorOut) continue;
            var outKey = DataFlowComponentCatalog.ResolveOutputKey(output);
            var extByName = output.ExternalMetadataColumns
                .Where(c => !string.IsNullOrWhiteSpace(c.Name))
                .GroupBy(c => c.Name, StringComparer.OrdinalIgnoreCase)
                .ToDictionary(g => g.Key, g => g.First(), StringComparer.OrdinalIgnoreCase);

            foreach (var outCol in output.OutputColumns)
            {
                var outLid = outCol.LineageId?.Trim();
                if (string.IsNullOrWhiteSpace(outLid)) continue;
                var copyRef = DataFlowComponentCatalog.GetElementPropertyValue(outCol.UnknownElements, "CopyFromReferenceColumn")?.Trim();
                if (string.IsNullOrWhiteSpace(copyRef)) continue;
                if (!extByName.TryGetValue(copyRef, out var extCol)) continue;

                var extType = ReadColumnType(extCol);
                var curType = ReadColumnType(outCol);
                if (!extType.HasType || curType.Matches(extType)) continue;

                var isNarrow = curType.HasType && IsTypeNarrowing(curType, extType);
                var colId = ResolveColumnKey(outCol, outLid);
                addChange(new SchemaPropagationChange(
                    ChangeId: BuildChangeId(node.Key, "lkp-out", colId, isNarrow
                        ? SchemaPropagationChangeKinds.TypeNarrowing
                        : SchemaPropagationChangeKinds.SyncOutputColumn),
                    HopOrder: hopOrder,
                    ComponentId: node.Key,
                    ComponentName: comp.Name,
                    ComponentKind: node.Kind,
                    ComponentRole: node.Role,
                    ChangeKind: isNarrow
                        ? SchemaPropagationChangeKinds.TypeNarrowing
                        : SchemaPropagationChangeKinds.SyncOutputColumn,
                    Severity: isNarrow ? SchemaPropagationSeverity.Warning : SchemaPropagationSeverity.Safe,
                    DefaultSelected: !isNarrow,
                    CanApply: true,
                    LineageId: outLid,
                    ColumnName: outCol.Name,
                    TargetCollection: SchemaPropagationTargetCollections.OutputColumn,
                    TargetEndpointId: outKey,
                    TargetEndpointName: output.Name,
                    TargetColumnId: colId,
                    BeforeName: outCol.Name,
                    AfterName: outCol.Name,
                    BeforeType: curType.Formatted,
                    AfterType: extType.Formatted,
                    ProposedDataType: extType.DataType,
                    ProposedLength: extType.Length,
                    ProposedPrecision: extType.Precision,
                    ProposedScale: extType.Scale,
                    ProposedCodePage: extType.CodePage,
                    Summary: $"Sync Lookup output '{outCol.Name}' from reference '{copyRef}' ({curType.Formatted} -> {extType.Formatted})",
                    Detail: null));

                changedLineageIds.Add(outLid);
                compOutputPlannedTypes[outLid] = new EffectiveColumn
                {
                    LineageId = outLid,
                    Name = outCol.Name,
                    Type = extType,
                    SortKeyPosition = ReadSortKeyPosition(outCol),
                    Changed = true,
                };
            }
        }
    }

    private static void PlanConditionalSplit(
        ComponentNode node,
        int hopOrder,
        Dictionary<string, EffectiveColumn> allArriving,
        Dictionary<string, SchemaColumnSnapshot> removedColumnsByLineageId,
        Dictionary<string, SchemaColumnSnapshot> removedColumnsByName,
        HashSet<string> changedLineageIds,
        HashSet<string> localChangedLineageIds,
        Action<SchemaPropagationChange> addChange)
    {
        var comp = node.Component;
        foreach (var output in comp.Outputs)
        {
            if (output.IsErrorOut) continue;
            var outKey = DataFlowComponentCatalog.ResolveOutputKey(output);
            var rawExpr = DataFlowComponentCatalog.GetElementPropertyValue(output.UnknownElements, "Expression");
            var friendlyExpr = DataFlowComponentCatalog.GetElementPropertyValue(output.UnknownElements, "FriendlyExpression");
            if (string.IsNullOrWhiteSpace(rawExpr) && string.IsNullOrWhiteSpace(friendlyExpr)) continue;

            CheckExpressionReferences(
                node,
                hopOrder,
                outKey,
                output.Name,
                outKey,
                string.Empty,
                output.Name,
                rawExpr,
                friendlyExpr,
                allArriving,
                removedColumnsByLineageId,
                removedColumnsByName,
                changedLineageIds,
                localChangedLineageIds,
                addChange);
        }
    }

    private static void PlanDerivedColumnOutputs(
        ComponentNode node,
        int hopOrder,
        Dictionary<string, EffectiveColumn> allArriving,
        Dictionary<string, SchemaColumnSnapshot> removedColumnsByLineageId,
        Dictionary<string, SchemaColumnSnapshot> removedColumnsByName,
        HashSet<string> changedLineageIds,
        HashSet<string> localChangedLineageIds,
        Action<SchemaPropagationChange> addChange)
    {
        var comp = node.Component;
        foreach (var output in comp.Outputs)
        {
            if (output.IsErrorOut) continue;
            var outKey = DataFlowComponentCatalog.ResolveOutputKey(output);

            foreach (var outCol in output.OutputColumns)
            {
                var outLid = outCol.LineageId?.Trim() ?? string.Empty;
                var colId = ResolveColumnKey(outCol, outLid);
                var rawExpr = DataFlowComponentCatalog.GetElementPropertyValue(outCol.UnknownElements, "Expression");
                var friendlyExpr = DataFlowComponentCatalog.GetElementPropertyValue(outCol.UnknownElements, "FriendlyExpression");
                if (string.IsNullOrWhiteSpace(rawExpr) && string.IsNullOrWhiteSpace(friendlyExpr)) continue;

                CheckExpressionReferences(
                    node,
                    hopOrder,
                    outKey,
                    output.Name,
                    colId,
                    outLid,
                    outCol.Name,
                    rawExpr,
                    friendlyExpr,
                    allArriving,
                    removedColumnsByLineageId,
                    removedColumnsByName,
                    changedLineageIds,
                    localChangedLineageIds,
                    addChange);
            }
        }
    }

    private static void PlanCopyColumn(
        ComponentNode node,
        int hopOrder,
        Dictionary<string, EffectiveColumn> allArriving,
        Dictionary<string, SchemaColumnSnapshot> removedColumnsByLineageId,
        Dictionary<string, EffectiveColumn> compOutputPlannedTypes,
        HashSet<string> changedLineageIds,
        Action<SchemaPropagationChange> addChange)
    {
        var comp = node.Component;
        foreach (var output in comp.Outputs)
        {
            if (output.IsErrorOut) continue;
            var outKey = DataFlowComponentCatalog.ResolveOutputKey(output);
            foreach (var outCol in output.OutputColumns)
            {
                var outLid = outCol.LineageId?.Trim();
                if (string.IsNullOrWhiteSpace(outLid)) continue;
                var srcProp = DataFlowComponentCatalog.GetElementPropertyValue(outCol.UnknownElements, "CopyColumnId")
                    ?? DataFlowComponentCatalog.GetElementPropertyValue(outCol.UnknownElements, "SourceInputColumnLineageID")
                    ?? DataFlowComponentCatalog.GetElementPropertyValue(outCol.UnknownElements, "InputColumnLineageID");
                if (string.IsNullOrWhiteSpace(srcProp)) continue;

                var srcLid = NormalizeLineagePropertyRef(srcProp);
                var colId = ResolveColumnKey(outCol, outLid);
                if (!allArriving.TryGetValue(srcLid, out var upCol))
                {
                    removedColumnsByLineageId.TryGetValue(srcLid, out var removedSnap);
                    addChange(new SchemaPropagationChange(
                        ChangeId: BuildChangeId(node.Key, "copy-missing", colId, SchemaPropagationChangeKinds.BreakingRemovedColumn),
                        HopOrder: hopOrder,
                        ComponentId: node.Key,
                        ComponentName: comp.Name,
                        ComponentKind: node.Kind,
                        ComponentRole: node.Role,
                        ChangeKind: SchemaPropagationChangeKinds.BreakingRemovedColumn,
                        Severity: SchemaPropagationSeverity.Breaking,
                        DefaultSelected: false,
                        CanApply: false,
                        LineageId: outLid,
                        ColumnName: outCol.Name,
                        TargetCollection: SchemaPropagationTargetCollections.None,
                        TargetEndpointId: outKey,
                        TargetEndpointName: output.Name,
                        TargetColumnId: colId,
                        BeforeName: removedSnap?.Name ?? outCol.Name,
                        AfterName: null,
                        BeforeType: ReadColumnType(outCol).Formatted,
                        AfterType: "removed",
                        ProposedDataType: null,
                        ProposedLength: null,
                        ProposedPrecision: null,
                        ProposedScale: null,
                        ProposedCodePage: null,
                        Summary: $"Copy Column output '{outCol.Name}' references removed lineageId '{srcLid}'",
                        Detail: "Breaking removal: copied output column will not be silently deleted."));
                    continue;
                }

                var curType = ReadColumnType(outCol);
                if (!upCol.Type.HasType || curType.Matches(upCol.Type)) continue;
                var isNarrow = curType.HasType && IsTypeNarrowing(curType, upCol.Type);
                addChange(new SchemaPropagationChange(
                    ChangeId: BuildChangeId(node.Key, "out", colId, isNarrow
                        ? SchemaPropagationChangeKinds.TypeNarrowing
                        : SchemaPropagationChangeKinds.SyncOutputColumn),
                    HopOrder: hopOrder,
                    ComponentId: node.Key,
                    ComponentName: comp.Name,
                    ComponentKind: node.Kind,
                    ComponentRole: node.Role,
                    ChangeKind: isNarrow
                        ? SchemaPropagationChangeKinds.TypeNarrowing
                        : SchemaPropagationChangeKinds.SyncOutputColumn,
                    Severity: isNarrow ? SchemaPropagationSeverity.Warning : SchemaPropagationSeverity.Safe,
                    DefaultSelected: !isNarrow,
                    CanApply: true,
                    LineageId: outLid,
                    ColumnName: outCol.Name,
                    TargetCollection: SchemaPropagationTargetCollections.OutputColumn,
                    TargetEndpointId: outKey,
                    TargetEndpointName: output.Name,
                    TargetColumnId: colId,
                    BeforeName: outCol.Name,
                    AfterName: outCol.Name,
                    BeforeType: curType.Formatted,
                    AfterType: upCol.Type.Formatted,
                    ProposedDataType: upCol.Type.DataType,
                    ProposedLength: upCol.Type.Length,
                    ProposedPrecision: upCol.Type.Precision,
                    ProposedScale: upCol.Type.Scale,
                    ProposedCodePage: upCol.Type.CodePage,
                    Summary: $"Sync Copy Column output '{outCol.Name}' ({curType.Formatted} -> {upCol.Type.Formatted})",
                    Detail: null));

                changedLineageIds.Add(outLid);
                compOutputPlannedTypes[outLid] = new EffectiveColumn
                {
                    LineageId = outLid,
                    Name = outCol.Name,
                    Type = upCol.Type,
                    SortKeyPosition = ReadSortKeyPosition(outCol),
                    Changed = true,
                };
            }
        }
    }

    private static void CheckExpressionReferences(
        ComponentNode node,
        int hopOrder,
        string endpointId,
        string endpointName,
        string targetColumnId,
        string targetLineageId,
        string targetName,
        string? rawExpr,
        string? friendlyExpr,
        Dictionary<string, EffectiveColumn> arriving,
        Dictionary<string, SchemaColumnSnapshot> removedByLineageId,
        Dictionary<string, SchemaColumnSnapshot> removedByName,
        HashSet<string> changedLineageIds,
        HashSet<string> localChangedLineageIds,
        Action<SchemaPropagationChange> addChange)
    {
        var displayExpr = TruncatePreview(friendlyExpr ?? rawExpr);
        var checkedAnyRaw = false;

        if (!string.IsNullOrWhiteSpace(rawExpr))
        {
            foreach (Match m in LineageRefInExpressionRegex().Matches(rawExpr))
            {
                checkedAnyRaw = true;
                var refLid = (m.Groups[1].Success ? m.Groups[1].Value : m.Groups[2].Value).Trim();
                if (string.IsNullOrWhiteSpace(refLid)) continue;

                if (!arriving.TryGetValue(refLid, out var upCol))
                {
                    removedByLineageId.TryGetValue(refLid, out var removedSnap);
                    addChange(new SchemaPropagationChange(
                        ChangeId: BuildChangeId(node.Key, "expr-missing", $"{targetColumnId}:{refLid}", SchemaPropagationChangeKinds.BreakingRemovedColumn),
                        HopOrder: hopOrder,
                        ComponentId: node.Key,
                        ComponentName: node.Component.Name,
                        ComponentKind: node.Kind,
                        ComponentRole: node.Role,
                        ChangeKind: SchemaPropagationChangeKinds.BreakingRemovedColumn,
                        Severity: SchemaPropagationSeverity.Breaking,
                        DefaultSelected: false,
                        CanApply: false,
                        LineageId: string.IsNullOrEmpty(targetLineageId) ? refLid : targetLineageId,
                        ColumnName: targetName,
                        TargetCollection: SchemaPropagationTargetCollections.None,
                        TargetEndpointId: endpointId,
                        TargetEndpointName: endpointName,
                        TargetColumnId: targetColumnId,
                        BeforeName: removedSnap?.Name ?? refLid,
                        AfterName: null,
                        BeforeType: null,
                        AfterType: "removed",
                        ProposedDataType: null,
                        ProposedLength: null,
                        ProposedPrecision: null,
                        ProposedScale: null,
                        ProposedCodePage: null,
                        Summary: $"Expression on '{targetName}' references removed column '{removedSnap?.Name ?? refLid}'",
                        Detail: $"Expression: {displayExpr}"));
                }
                else if (upCol.Changed || changedLineageIds.Contains(refLid) || localChangedLineageIds.Contains(refLid))
                {
                    addChange(new SchemaPropagationChange(
                        ChangeId: BuildChangeId(node.Key, "expr-review", $"{targetColumnId}:{refLid}", SchemaPropagationChangeKinds.DerivedExpressionReview),
                        HopOrder: hopOrder,
                        ComponentId: node.Key,
                        ComponentName: node.Component.Name,
                        ComponentKind: node.Kind,
                        ComponentRole: node.Role,
                        ChangeKind: SchemaPropagationChangeKinds.DerivedExpressionReview,
                        Severity: SchemaPropagationSeverity.Warning,
                        DefaultSelected: false,
                        CanApply: false,
                        LineageId: string.IsNullOrEmpty(targetLineageId) ? refLid : targetLineageId,
                        ColumnName: targetName,
                        TargetCollection: SchemaPropagationTargetCollections.None,
                        TargetEndpointId: endpointId,
                        TargetEndpointName: endpointName,
                        TargetColumnId: targetColumnId,
                        BeforeName: upCol.Name,
                        AfterName: targetName,
                        BeforeType: null,
                        AfterType: upCol.Type.Formatted,
                        ProposedDataType: null,
                        ProposedLength: null,
                        ProposedPrecision: null,
                        ProposedScale: null,
                        ProposedCodePage: null,
                        Summary: $"Expression on '{targetName}' references changed column '{upCol.Name}' ({upCol.Type.Formatted})",
                        Detail: $"Review expression '{displayExpr}' and verify computed output type/length."));
                }
            }
        }

        if (!checkedAnyRaw && !string.IsNullOrWhiteSpace(friendlyExpr))
        {
            var arrivingByName = arriving.Values
                .GroupBy(c => c.Name, StringComparer.OrdinalIgnoreCase)
                .ToDictionary(g => g.Key, g => g.First(), StringComparer.OrdinalIgnoreCase);

            foreach (Match m in BracketColumnInExpressionRegex().Matches(friendlyExpr))
            {
                var colRef = m.Groups[1].Value.Trim();
                if (string.IsNullOrWhiteSpace(colRef) || colRef.Contains("::", StringComparison.Ordinal)) continue;

                if (removedByName.TryGetValue(colRef, out var removedSnap) && !arrivingByName.ContainsKey(colRef))
                {
                    addChange(new SchemaPropagationChange(
                        ChangeId: BuildChangeId(node.Key, "expr-missing", $"{targetColumnId}:{colRef}", SchemaPropagationChangeKinds.BreakingRemovedColumn),
                        HopOrder: hopOrder,
                        ComponentId: node.Key,
                        ComponentName: node.Component.Name,
                        ComponentKind: node.Kind,
                        ComponentRole: node.Role,
                        ChangeKind: SchemaPropagationChangeKinds.BreakingRemovedColumn,
                        Severity: SchemaPropagationSeverity.Breaking,
                        DefaultSelected: false,
                        CanApply: false,
                        LineageId: string.IsNullOrEmpty(targetLineageId) ? removedSnap.LineageId : targetLineageId,
                        ColumnName: targetName,
                        TargetCollection: SchemaPropagationTargetCollections.None,
                        TargetEndpointId: endpointId,
                        TargetEndpointName: endpointName,
                        TargetColumnId: targetColumnId,
                        BeforeName: removedSnap.Name,
                        AfterName: null,
                        BeforeType: null,
                        AfterType: "removed",
                        ProposedDataType: null,
                        ProposedLength: null,
                        ProposedPrecision: null,
                        ProposedScale: null,
                        ProposedCodePage: null,
                        Summary: $"Expression on '{targetName}' references removed column '[{colRef}]'",
                        Detail: $"Expression: {displayExpr}"));
                }
                else if (arrivingByName.TryGetValue(colRef, out var upCol)
                    && (upCol.Changed || changedLineageIds.Contains(upCol.LineageId) || localChangedLineageIds.Contains(upCol.LineageId)))
                {
                    addChange(new SchemaPropagationChange(
                        ChangeId: BuildChangeId(node.Key, "expr-review", $"{targetColumnId}:{upCol.LineageId}", SchemaPropagationChangeKinds.DerivedExpressionReview),
                        HopOrder: hopOrder,
                        ComponentId: node.Key,
                        ComponentName: node.Component.Name,
                        ComponentKind: node.Kind,
                        ComponentRole: node.Role,
                        ChangeKind: SchemaPropagationChangeKinds.DerivedExpressionReview,
                        Severity: SchemaPropagationSeverity.Warning,
                        DefaultSelected: false,
                        CanApply: false,
                        LineageId: string.IsNullOrEmpty(targetLineageId) ? upCol.LineageId : targetLineageId,
                        ColumnName: targetName,
                        TargetCollection: SchemaPropagationTargetCollections.None,
                        TargetEndpointId: endpointId,
                        TargetEndpointName: endpointName,
                        TargetColumnId: targetColumnId,
                        BeforeName: upCol.Name,
                        AfterName: targetName,
                        BeforeType: null,
                        AfterType: upCol.Type.Formatted,
                        ProposedDataType: null,
                        ProposedLength: null,
                        ProposedPrecision: null,
                        ProposedScale: null,
                        ProposedCodePage: null,
                        Summary: $"Expression on '{targetName}' references changed column '[{upCol.Name}]' ({upCol.Type.Formatted})",
                        Detail: $"Review expression '{displayExpr}' and verify computed output type/length."));
                }
            }
        }
    }

    // =========================================================================
    // Type Compatibility, Narrowing, Widening & XML Attribute Helpers
    // =========================================================================

    private static bool IsTypeNarrowing(ColumnTypeSpec from, ColumnTypeSpec to)
    {
        if (!from.HasType || !to.HasType) return false;
        var f = NormalizeType(from.DataType);
        var t = NormalizeType(to.DataType);

        // String / binary narrowing
        if (f == t && f is "wstr" or "str" or "bytes")
        {
            return from.Length is > 0 && to.Length is > 0 && to.Length.Value < from.Length.Value;
        }
        if (f is "ntext" && t is "wstr" or "str" or "text") return true;
        if (f is "text" && t is "str") return true;
        if (f is "image" && t is "bytes") return true;
        if (f is "wstr" && t is "str") return true; // Unicode -> ANSI loses characters

        // Integer narrowing
        var fIntRank = SignedIntRank(f);
        var tIntRank = SignedIntRank(t);
        if (fIntRank > 0 && tIntRank > 0 && tIntRank < fIntRank) return true;

        var fUintRank = UnsignedIntRank(f);
        var tUintRank = UnsignedIntRank(t);
        if (fUintRank > 0 && tUintRank > 0 && tUintRank < fUintRank) return true;
        if (fIntRank > 0 && tUintRank > 0) return true; // Signed -> Unsigned loses negatives
        if (fUintRank > 0 && tIntRank > 0 && tIntRank <= fUintRank) return true;

        // Floating-point / numeric narrowing
        if (f == "r8" && t == "r4") return true;
        if (f is "r8" or "r4" && (tIntRank > 0 || tUintRank > 0)) return true;
        if (f is "numeric" or "decimal" && t is "numeric" or "decimal")
        {
            if (from.Precision is > 0 && to.Precision is > 0 && to.Precision.Value < from.Precision.Value) return true;
            if (from.Scale is >= 0 && to.Scale is >= 0 && to.Scale.Value < from.Scale.Value) return true;
            return false;
        }
        if (f is "numeric" or "decimal" or "cy" && (tIntRank > 0 || tUintRank > 0)) return true;

        // Date/time narrowing
        if (f is "dbtimestamp" or "dbtimestamp2" or "dbtimestampoffset" && t is "dbdate" or "dbtime" or "dbtime2") return true;
        if (f == "dbtimestamp2" && t == "dbtimestamp2" && from.Scale is >= 0 && to.Scale is >= 0 && to.Scale.Value < from.Scale.Value) return true;
        if (f == "dbtimestampoffset" && t is "dbtimestamp" or "dbtimestamp2") return true;

        return false;
    }

    private static bool IsValidSsisCast(string fromDataType, string toDataType)
    {
        var f = NormalizeType(fromDataType);
        var t = NormalizeType(toDataType);
        if (f == t) return true;
        // Strings can generally be cast to/from most scalar types (runtime-parsed)
        if (t is "wstr" or "str" or "ntext" or "text") return f is not ("image" or "bytes");
        if (f is "wstr" or "str" or "ntext" or "text") return t is not ("image" or "bytes");
        // GUID only converts cleanly with string/bytes/guid
        if (f == "guid" || t == "guid") return (f == "bytes" || t == "bytes");
        // Image/BLOB cannot directly cast to numeric/date/bool
        if (f is "image" or "bytes" || t is "image" or "bytes") return f is "image" or "bytes" && t is "image" or "bytes";
        // Bool cannot directly cast to date/time
        if (f == "bool" && IsDateType(t)) return false;
        if (IsDateType(f) && t == "bool") return false;
        // Numeric <-> numeric is valid; date <-> date is valid
        if ((IsNumericType(f) || f == "bool") && (IsNumericType(t) || t == "bool")) return true;
        if (IsDateType(f) && IsDateType(t)) return true;
        return false;
    }

    private static ColumnTypeSpec? TryWidenConversionTargetPreservingFamily(ColumnTypeSpec source, ColumnTypeSpec target)
    {
        var f = NormalizeType(source.DataType);
        var t = NormalizeType(target.DataType);
        if (f is "wstr" or "str" && t is "wstr" or "str" && source.Length is > 0 && target.Length is > 0 && source.Length > target.Length)
        {
            return target with { Length = source.Length };
        }
        if (f == "bytes" && t == "bytes" && source.Length is > 0 && target.Length is > 0 && source.Length > target.Length)
        {
            return target with { Length = source.Length };
        }
        if (f is "numeric" or "decimal" && t is "numeric" or "decimal")
        {
            var prec = Math.Max(source.Precision ?? 18, target.Precision ?? 18);
            var scale = Math.Max(source.Scale ?? 0, target.Scale ?? 0);
            if (prec != target.Precision || scale != target.Scale)
                return target with { Precision = prec, Scale = scale };
        }
        return null;
    }

    private static ColumnTypeSpec? TryFindCommonWidenedType(IReadOnlyList<ColumnTypeSpec> types)
    {
        if (types.Count == 0) return null;
        var normList = types.Select(t => NormalizeType(t.DataType)).ToList();

        // All Unicode or ANSI strings -> widen to max length (wstr wins over str)
        if (normList.All(n => n is "wstr" or "str" or "ntext" or "text"))
        {
            var hasUnicode = normList.Any(n => n is "wstr" or "ntext");
            if (normList.Any(n => n is "ntext" or "text"))
                return new ColumnTypeSpec(hasUnicode ? "nText" : "text", null, null, null, hasUnicode ? null : 1252);
            var maxLen = types.Max(t => t.Length ?? 50);
            var cp = hasUnicode ? (int?)null : types.FirstOrDefault(t => t.CodePage is not null)?.CodePage ?? 1252;
            return new ColumnTypeSpec(hasUnicode ? "wstr" : "str", maxLen, null, null, cp);
        }

        // All binary
        if (normList.All(n => n is "bytes" or "image"))
        {
            if (normList.Any(n => n == "image")) return new ColumnTypeSpec("image", null, null, null, null);
            return new ColumnTypeSpec("bytes", types.Max(t => t.Length ?? 50), null, null, null);
        }

        // All signed integers
        if (normList.All(n => SignedIntRank(n) > 0))
        {
            var maxRank = normList.Max(SignedIntRank);
            var dt = maxRank switch { 4 => "i8", 3 => "i4", 2 => "i2", _ => "i1" };
            return new ColumnTypeSpec(dt, null, null, null, null);
        }

        // All numeric/decimal
        if (normList.All(n => n is "numeric" or "decimal"))
        {
            var maxScale = types.Max(t => t.Scale ?? 0);
            var maxIntDigits = types.Max(t => Math.Max(1, (t.Precision ?? 18) - (t.Scale ?? 0)));
            var prec = Math.Min(38, maxIntDigits + maxScale);
            return new ColumnTypeSpec("numeric", null, prec, maxScale, null);
        }

        // All float
        if (normList.All(n => n is "r4" or "r8"))
        {
            return new ColumnTypeSpec("r8", null, null, null, null);
        }

        // All dates/timestamps
        if (normList.All(IsDateType))
        {
            if (normList.Any(n => n == "dbtimestampoffset"))
                return new ColumnTypeSpec("dbTimeStampOffset", null, null, types.Max(t => t.Scale ?? 7), null);
            if (normList.Any(n => n == "dbtimestamp2"))
                return new ColumnTypeSpec("dbTimeStamp2", null, null, types.Max(t => t.Scale ?? 7), null);
            return new ColumnTypeSpec("dbTimeStamp", null, null, null, null);
        }

        return null;
    }

    private static ColumnTypeSpec PromoteAggregateNumericType(ColumnTypeSpec src, bool isAverage)
    {
        var n = NormalizeType(src.DataType);
        if (isAverage)
        {
            return n is "numeric" or "decimal"
                ? new ColumnTypeSpec("numeric", null, Math.Min(38, Math.Max(src.Precision ?? 18, 18)), Math.Max(src.Scale ?? 2, 2), null)
                : new ColumnTypeSpec("r8", null, null, null, null);
        }
        return n switch
        {
            "i1" or "i2" or "i4" or "i8" => new ColumnTypeSpec("i8", null, null, null, null),
            "ui1" or "ui2" or "ui4" or "ui8" => new ColumnTypeSpec("ui8", null, null, null, null),
            "r4" or "r8" => new ColumnTypeSpec("r8", null, null, null, null),
            "cy" => new ColumnTypeSpec("cy", null, null, null, null),
            "numeric" or "decimal" => new ColumnTypeSpec("numeric", null, Math.Min(38, Math.Max(src.Precision ?? 18, 18)), src.Scale ?? 0, null),
            _ => src,
        };
    }

    private static bool IsNumericType(string? dataType)
    {
        var n = NormalizeType(dataType);
        return SignedIntRank(n) > 0 || UnsignedIntRank(n) > 0 || n is "r4" or "r8" or "numeric" or "decimal" or "cy";
    }

    private static bool IsDateType(string? dataType) =>
        NormalizeType(dataType) is "dbdate" or "dbtime" or "dbtime2" or "dbtimestamp" or "dbtimestamp2" or "dbtimestampoffset" or "date";

    private static int SignedIntRank(string normalized) => normalized switch
    {
        "i1" => 1,
        "i2" => 2,
        "i4" => 3,
        "i8" => 4,
        _ => 0,
    };

    private static int UnsignedIntRank(string normalized) => normalized switch
    {
        "ui1" => 1,
        "ui2" => 2,
        "ui4" => 3,
        "ui8" => 4,
        _ => 0,
    };

    private static string NormalizeType(string? dataType)
    {
        if (string.IsNullOrWhiteSpace(dataType)) return string.Empty;
        var t = dataType.Trim();
        if (t.StartsWith("DT_", StringComparison.OrdinalIgnoreCase)) t = t[3..];
        return t.ToLowerInvariant();
    }

    private static string ResolveSpecializedKind(DtsxPipelineComponent comp, string baseKind)
    {
        if (baseKind != "Other") return baseKind;
        var cls = (comp.ComponentClassId ?? string.Empty).Trim();
        var userType = DataFlowComponentCatalog.GetPropertyValue(comp, "UserComponentTypeName") ?? string.Empty;
        var combined = $"{cls} {userType}";
        if (combined.Contains("UnPivot", StringComparison.OrdinalIgnoreCase)
            || cls.Equals("{A315A61C-D920-4161-9B18-D397631D945C}", StringComparison.OrdinalIgnoreCase))
        {
            return "Unpivot";
        }
        if (combined.Contains("Pivot", StringComparison.OrdinalIgnoreCase)
            || cls.Equals("{71760542-5028-43C1-8D28-235232853F65}", StringComparison.OrdinalIgnoreCase))
        {
            return "Pivot";
        }
        return baseKind;
    }

    private static ColumnTypeSpec ReadColumnType(DtsxPipelineColumn col) =>
        new(col.DataType, col.Length, col.Precision, col.Scale, col.CodePage);

    private static ColumnTypeSpec ReadInputCachedType(DtsxPipelineColumn col)
    {
        var dt = !string.IsNullOrWhiteSpace(col.DataType) ? col.DataType : TryGetUnknownAttr(col.UnknownAttributes, "cachedDataType");
        var len = col.Length ?? TryParseInt(TryGetUnknownAttr(col.UnknownAttributes, "cachedLength"));
        var prec = col.Precision ?? TryParseInt(TryGetUnknownAttr(col.UnknownAttributes, "cachedPrecision"));
        var scale = col.Scale ?? TryParseInt(TryGetUnknownAttr(col.UnknownAttributes, "cachedScale"));
        var cp = col.CodePage ?? TryParseInt(TryGetUnknownAttr(col.UnknownAttributes, "cachedCodePage"));
        return new ColumnTypeSpec(dt, len, prec, scale, cp);
    }

    private static void WriteColumnType(
        DtsxPipelineColumn col,
        string? dataType,
        int? length,
        int? precision,
        int? scale,
        int? codePage,
        bool updateCachedAttrs)
    {
        if (!string.IsNullOrWhiteSpace(dataType))
        {
            col.DataType = dataType;
            col.Length = length;
            col.Precision = precision;
            col.Scale = scale;
            col.CodePage = codePage;
        }
        else
        {
            if (length is not null) col.Length = length;
            if (precision is not null) col.Precision = precision;
            if (scale is not null) col.Scale = scale;
            if (codePage is not null) col.CodePage = codePage;
        }

        if (updateCachedAttrs && HasAnyCachedTypeAttr(col.UnknownAttributes))
        {
            SetOrRemoveUnknownAttr(col.UnknownAttributes, "cachedDataType", col.DataType);
            SetOrRemoveUnknownAttr(col.UnknownAttributes, "cachedLength", col.Length?.ToString(CultureInfo.InvariantCulture));
            SetOrRemoveUnknownAttr(col.UnknownAttributes, "cachedPrecision", col.Precision?.ToString(CultureInfo.InvariantCulture));
            SetOrRemoveUnknownAttr(col.UnknownAttributes, "cachedScale", col.Scale?.ToString(CultureInfo.InvariantCulture));
            SetOrRemoveUnknownAttr(col.UnknownAttributes, "cachedCodePage", col.CodePage?.ToString(CultureInfo.InvariantCulture));
        }
    }

    private static bool HasAnyCachedTypeAttr(Dictionary<XName, string> attrs) =>
        attrs.Keys.Any(k =>
            k.LocalName.Equals("cachedDataType", StringComparison.OrdinalIgnoreCase)
            || k.LocalName.Equals("cachedLength", StringComparison.OrdinalIgnoreCase)
            || k.LocalName.Equals("cachedPrecision", StringComparison.OrdinalIgnoreCase)
            || k.LocalName.Equals("cachedScale", StringComparison.OrdinalIgnoreCase)
            || k.LocalName.Equals("cachedCodePage", StringComparison.OrdinalIgnoreCase));

    private static void SetOrRemoveUnknownAttr(Dictionary<XName, string> attrs, string attrName, string? value)
    {
        var existingKey = attrs.Keys.FirstOrDefault(k => k.LocalName.Equals(attrName, StringComparison.OrdinalIgnoreCase));
        if (string.IsNullOrWhiteSpace(value))
        {
            if (existingKey is not null) attrs.Remove(existingKey);
        }
        else
        {
            attrs[existingKey ?? XName.Get(attrName)] = value;
        }
    }

    private static bool ReadIsSorted(DtsxComponentOutput output)
    {
        var val = TryGetUnknownAttr(output.UnknownAttributes, "isSorted");
        return string.Equals(val, "true", StringComparison.OrdinalIgnoreCase) || val == "1";
    }

    private static int ReadSortKeyPosition(DtsxPipelineColumn col)
    {
        var raw = TryGetUnknownAttr(col.UnknownAttributes, "sortKeyPosition")
            ?? TryGetUnknownAttr(col.UnknownAttributes, "newSortKeyPosition")
            ?? DataFlowComponentCatalog.GetElementPropertyValue(col.UnknownElements, "NewSortKeyPosition");
        return TryParseInt(raw) ?? 0;
    }

    private static string? TryGetUnknownAttr(Dictionary<XName, string> attrs, string localName)
    {
        foreach (var (k, v) in attrs)
        {
            if (k.LocalName.Equals(localName, StringComparison.OrdinalIgnoreCase)) return v;
        }
        return null;
    }

    private static int? TryParseInt(string? raw) =>
        int.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out var v) ? v : null;

    private static string NormalizeLineagePropertyRef(string raw)
    {
        var trimmed = raw.Trim();
        if (trimmed.StartsWith("#{", StringComparison.Ordinal) && trimmed.EndsWith('}'))
            return trimmed[2..^1].Trim();
        if (trimmed.StartsWith('#'))
            return trimmed[1..].Trim();
        return trimmed;
    }

    private static string ResolveColumnKey(DtsxPipelineColumn col, string fallback) =>
        !string.IsNullOrWhiteSpace(col.RefId)
            ? col.RefId
            : (!string.IsNullOrWhiteSpace(col.Id) ? col.Id : fallback);

    private static string BuildChangeId(string compKey, string scope, string targetKey, string changeKind)
    {
        var raw = $"{changeKind}:{compKey}:{scope}:{targetKey}";
        if (raw.Length <= MaxChangeIdChars) return raw;
        var hash = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(raw))).ToLowerInvariant();
        var prefixLen = Math.Min(raw.Length, MaxChangeIdChars - hash.Length - 1);
        return $"{raw[..prefixLen]}#{hash}";
    }

    private static string TruncatePreview(string? text)
    {
        if (string.IsNullOrWhiteSpace(text)) return string.Empty;
        var trimmed = text.Trim();
        if (trimmed.Length <= MaxExpressionPreviewChars) return trimmed;
        return string.Concat(trimmed.AsSpan(0, MaxExpressionPreviewChars - 3), "...");
    }

    private static Dictionary<string, DtsxPipelineColumn> IndexColumnsById(List<DtsxPipelineColumn> cols)
    {
        var map = new Dictionary<string, DtsxPipelineColumn>(StringComparer.OrdinalIgnoreCase);
        foreach (var c in cols)
        {
            if (!string.IsNullOrWhiteSpace(c.RefId)) map.TryAdd(c.RefId, c);
            if (!string.IsNullOrWhiteSpace(c.Id)) map.TryAdd(c.Id, c);
            if (!string.IsNullOrWhiteSpace(c.Name)) map.TryAdd(c.Name, c);
        }
        return map;
    }

    private static DtsxComponentInput? FindInput(DtsxPipelineComponent comp, string? endpointId)
    {
        if (string.IsNullOrWhiteSpace(endpointId)) return comp.Inputs.FirstOrDefault();
        return comp.Inputs.FirstOrDefault(i =>
            DataFlowComponentCatalog.ResolveInputKey(i).Equals(endpointId, StringComparison.OrdinalIgnoreCase)
            || (!string.IsNullOrWhiteSpace(i.Id) && i.Id.Equals(endpointId, StringComparison.OrdinalIgnoreCase))
            || (!string.IsNullOrWhiteSpace(i.RefId) && i.RefId.Equals(endpointId, StringComparison.OrdinalIgnoreCase)));
    }

    private static DtsxComponentOutput? FindOutput(DtsxPipelineComponent comp, string? endpointId)
    {
        if (string.IsNullOrWhiteSpace(endpointId)) return comp.Outputs.FirstOrDefault(o => !o.IsErrorOut);
        return comp.Outputs.FirstOrDefault(o =>
            DataFlowComponentCatalog.ResolveOutputKey(o).Equals(endpointId, StringComparison.OrdinalIgnoreCase)
            || (!string.IsNullOrWhiteSpace(o.Id) && o.Id.Equals(endpointId, StringComparison.OrdinalIgnoreCase))
            || (!string.IsNullOrWhiteSpace(o.RefId) && o.RefId.Equals(endpointId, StringComparison.OrdinalIgnoreCase)));
    }

    private static DtsxPipelineColumn? FindColumn(
        List<DtsxPipelineColumn> cols,
        string? targetColumnId,
        string? lineageId,
        string columnName)
    {
        if (!string.IsNullOrWhiteSpace(targetColumnId))
        {
            var byId = cols.FirstOrDefault(c =>
                (!string.IsNullOrWhiteSpace(c.RefId) && c.RefId.Equals(targetColumnId, StringComparison.OrdinalIgnoreCase))
                || (!string.IsNullOrWhiteSpace(c.Id) && c.Id.Equals(targetColumnId, StringComparison.OrdinalIgnoreCase)));
            if (byId is not null) return byId;
        }
        if (!string.IsNullOrWhiteSpace(lineageId))
        {
            var byLid = cols.FirstOrDefault(c =>
                !string.IsNullOrWhiteSpace(c.LineageId) && c.LineageId.Trim().Equals(lineageId.Trim(), StringComparison.OrdinalIgnoreCase));
            if (byLid is not null) return byLid;
        }
        return cols.FirstOrDefault(c =>
            c.Name.Equals(columnName, StringComparison.OrdinalIgnoreCase)
            || (!string.IsNullOrWhiteSpace(c.CachedName) && c.CachedName.Equals(columnName, StringComparison.OrdinalIgnoreCase)));
    }
}
