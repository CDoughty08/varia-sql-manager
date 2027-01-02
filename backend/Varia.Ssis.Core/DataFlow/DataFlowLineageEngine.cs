using System.Numerics;

namespace Varia.Ssis.Core.DataFlow;

public enum DataFlowDiagnosticSeverity
{
    Info,
    Warning,
    Error,
}

public sealed record DataFlowDiagnostic(
    string Code,
    DataFlowDiagnosticSeverity Severity,
    string Message,
    string? ComponentId = null,
    string? PathId = null,
    string? LineageId = null,
    string? ColumnName = null);

public sealed record DataFlowResolvedPath(
    string Id,
    string RefId,
    string Name,
    string StartId,
    string EndId,
    string SourceComponentId,
    string SourceOutputId,
    string SourceOutputName,
    string TargetComponentId,
    string TargetInputId,
    string TargetInputName,
    bool IsErrorOutput,
    string? ConditionExpression,
    IReadOnlyList<string> CarriedLineageIds);

public sealed record DataFlowColumnSummary(
    string LineageId,
    string Name,
    string? CachedName,
    string? DataType,
    int? Length,
    int? Precision,
    int? Scale,
    int? CodePage,
    string FormattedType,
    string ComponentId,
    string ComponentName,
    string OriginComponentId,
    string OriginComponentName,
    string? Expression,
    string? UsageType,
    bool IsErrorColumn,
    bool IsRenamed,
    string? OriginalName,
    bool HasBrokenLineage);

public sealed record DataFlowLineageHop(
    string ComponentId,
    string ComponentName,
    DataFlowComponentRole ComponentRole,
    string ComponentKind,
    string HopKind,
    string Direction,
    string LineageId,
    string ColumnName,
    string? PreviousColumnName,
    string DataType,
    string? PreviousDataType,
    string? Expression,
    bool IsErrorBranch,
    string? ExternalColumnName,
    string? Note);

public sealed record DataFlowColumnTrace(
    string LineageId,
    string ColumnName,
    string FormattedType,
    string OriginComponentId,
    string OriginComponentName,
    IReadOnlyList<string> UpstreamComponentIds,
    IReadOnlyList<string> DownstreamComponentIds,
    IReadOnlyList<string> HighlightedComponentIds,
    IReadOnlyList<string> HighlightedPathIds,
    IReadOnlyList<string> ErrorBranchPathIds,
    IReadOnlyList<string> HighlightedLineageIds,
    IReadOnlyList<DataFlowLineageHop> Hops,
    IReadOnlyList<DataFlowDiagnostic> Diagnostics);

public sealed record DataFlowLineageGraph(
    IReadOnlyList<DataFlowResolvedPath> Paths,
    IReadOnlyDictionary<string, IReadOnlyList<DataFlowColumnSummary>> ComponentColumns,
    IReadOnlyDictionary<string, DataFlowColumnTrace> TracesByLineageId,
    IReadOnlyList<DataFlowDiagnostic> Diagnostics,
    bool HasCycles,
    IReadOnlyList<string> CycleComponentIds);

/// <summary>
/// Pure-.NET Column Lineage Graph Engine for SSIS Data Flow pipelines.
/// Resolves full upstream and downstream <c>lineageId</c> chains across Sources, Transforms
/// (Derived Column, Lookup, Conditional Split, Aggregate, Merge Join, Sort, Union All,
/// Data Conversion, Multicast, Row Count, Script Component), and Destinations — tracking
/// column renames/aliases, data type/length changes, Error Output branches, cycle detection,
/// and broken/dangling <c>lineageId</c> diagnostics.
/// Which columns a card shows, in what order, and which a path carries is also worked out by the canvas
/// (src/renderer/src/ssis-studio/canvas/column-flow.ts), so that a save does not change a card's height. Change both
/// together: tests/fixtures/ssis/column-flow.json holds them to the same columns.
/// </summary>
public static class DataFlowLineageEngine
{
    private sealed class LineageNode
    {
        public required string LineageId { get; init; }
        public required string Name { get; set; }
        public string? CachedName { get; set; }
        public string? DataType { get; set; }
        public int? Length { get; set; }
        public int? Precision { get; set; }
        public int? Scale { get; set; }
        public int? CodePage { get; set; }
        public required string OriginComponentId { get; init; }
        public required string OriginComponentName { get; init; }
        public string? OriginOutputId { get; init; }
        public bool IsErrorColumn { get; init; }
        public string? Expression { get; set; }
        public string? ExternalColumnName { get; set; }
        public string? Note { get; set; }
    }

    private sealed record DerivationLink(
        string FromLineageId,
        string ToLineageId,
        string ComponentId,
        string HopKind,
        string? Expression,
        string? Note);

    private sealed class ComponentMetadata
    {
        public required DtsxPipelineComponent Component { get; init; }
        public required string Key { get; init; }
        public required string Kind { get; init; }
        public required DataFlowComponentRole Role { get; init; }
        public required string DisplayLabel { get; init; }
    }

    public static DataFlowLineageGraph Analyze(DtsxDataFlowPipeline pipeline, bool includeTraces = true)
    {
        ArgumentNullException.ThrowIfNull(pipeline);

        var diagnostics = new List<DataFlowDiagnostic>();
        var componentsByKey = new Dictionary<string, ComponentMetadata>(StringComparer.OrdinalIgnoreCase);
        var componentsOrdered = new List<ComponentMetadata>(pipeline.Components.Count);

        // Map every possible output/input Id or RefId -> owning component & endpoint.
        var outputLookup = new Dictionary<string, (ComponentMetadata Comp, DtsxComponentOutput Output, string OutputKey)>(StringComparer.OrdinalIgnoreCase);
        var inputLookup = new Dictionary<string, (ComponentMetadata Comp, DtsxComponentInput Input, string InputKey)>(StringComparer.OrdinalIgnoreCase);

        foreach (var comp in pipeline.Components)
        {
            var key = DataFlowComponentCatalog.ResolveComponentKey(comp);
            var (kind, role, label) = DataFlowComponentCatalog.Classify(comp);
            var meta = new ComponentMetadata
            {
                Component = comp,
                Key = key,
                Kind = kind,
                Role = role,
                DisplayLabel = label,
            };
            componentsByKey.TryAdd(key, meta);
            if (!string.IsNullOrWhiteSpace(comp.Id)) componentsByKey.TryAdd(comp.Id, meta);
            if (!string.IsNullOrWhiteSpace(comp.RefId)) componentsByKey.TryAdd(comp.RefId, meta);
            componentsOrdered.Add(meta);

            foreach (var output in comp.Outputs)
            {
                var outKey = DataFlowComponentCatalog.ResolveOutputKey(output);
                outputLookup.TryAdd(outKey, (meta, output, outKey));
                if (!string.IsNullOrWhiteSpace(output.Id)) outputLookup.TryAdd(output.Id, (meta, output, outKey));
                if (!string.IsNullOrWhiteSpace(output.RefId)) outputLookup.TryAdd(output.RefId, (meta, output, outKey));
            }

            foreach (var input in comp.Inputs)
            {
                var inKey = DataFlowComponentCatalog.ResolveInputKey(input);
                inputLookup.TryAdd(inKey, (meta, input, inKey));
                if (!string.IsNullOrWhiteSpace(input.Id)) inputLookup.TryAdd(input.Id, (meta, input, inKey));
                if (!string.IsNullOrWhiteSpace(input.RefId)) inputLookup.TryAdd(input.RefId, (meta, input, inKey));
            }
        }

        // 1. Resolve paths and detect broken endpoints.
        var rawPaths = new List<(string Id, string RefId, string Name, string StartId, string EndId, ComponentMetadata Source, DtsxComponentOutput Output, string OutputKey, ComponentMetadata Target, DtsxComponentInput Input, string InputKey, bool IsError, string? Condition)>();
        var outgoingByComp = new Dictionary<string, List<int>>(StringComparer.OrdinalIgnoreCase);
        var incomingByComp = new Dictionary<string, List<int>>(StringComparer.OrdinalIgnoreCase);
        var incomingByInputKey = new Dictionary<string, List<int>>(StringComparer.OrdinalIgnoreCase);

        for (var i = 0; i < pipeline.Paths.Count; i++)
        {
            var path = pipeline.Paths[i];
            var pathId = DataFlowComponentCatalog.ResolvePathKey(path, i);
            (ComponentMetadata Comp, DtsxComponentOutput Output, string OutputKey)? start = null;
            if (!string.IsNullOrWhiteSpace(path.StartId) && outputLookup.TryGetValue(path.StartId, out var startVal))
                start = startVal;

            (ComponentMetadata Comp, DtsxComponentInput Input, string InputKey)? end = null;
            if (!string.IsNullOrWhiteSpace(path.EndId) && inputLookup.TryGetValue(path.EndId, out var endVal))
                end = endVal;

            if (start is null || end is null)
            {
                var missing = start is null && end is null
                    ? $"startId '{path.StartId}' and endId '{path.EndId}'"
                    : start is null ? $"startId '{path.StartId}'" : $"endId '{path.EndId}'";
                diagnostics.Add(new DataFlowDiagnostic(
                    Code: "BROKEN_PATH_ENDPOINT",
                    Severity: DataFlowDiagnosticSeverity.Error,
                    Message: $"Path '{(string.IsNullOrWhiteSpace(path.Name) ? pathId : path.Name)}' references unresolved {missing}.",
                    ComponentId: start?.Comp.Key ?? end?.Comp.Key,
                    PathId: pathId));
                continue;
            }

            var resolvedStart = start.Value;
            var resolvedEnd = end.Value;
            var isError = resolvedStart.Output.IsErrorOut;
            var condition = DataFlowComponentCatalog.GetElementPropertyValue(resolvedStart.Output.UnknownElements, "FriendlyExpression")
                ?? DataFlowComponentCatalog.GetElementPropertyValue(resolvedStart.Output.UnknownElements, "Expression");
            var idx = rawPaths.Count;
            rawPaths.Add((pathId, path.RefId, path.Name, path.StartId, path.EndId, resolvedStart.Comp, resolvedStart.Output, resolvedStart.OutputKey, resolvedEnd.Comp, resolvedEnd.Input, resolvedEnd.InputKey, isError, string.IsNullOrWhiteSpace(condition) ? null : condition.Trim()));

            if (!outgoingByComp.TryGetValue(resolvedStart.Comp.Key, out var outList)) outgoingByComp[resolvedStart.Comp.Key] = outList = [];
            outList.Add(idx);

            if (!incomingByComp.TryGetValue(resolvedEnd.Comp.Key, out var inList)) incomingByComp[resolvedEnd.Comp.Key] = inList = [];
            inList.Add(idx);

            if (!incomingByInputKey.TryGetValue(resolvedEnd.InputKey, out var inKeyList)) incomingByInputKey[resolvedEnd.InputKey] = inKeyList = [];
            inKeyList.Add(idx);
        }

        // 2. Cycle detection via 3-color DFS & topological ordering (with safe fallback on cyclic graphs).
        var cycleComponents = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var cyclePaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var color = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase); // 0=white, 1=gray, 2=black
        var stackOrder = new List<string>();
        var topoOrder = new List<string>();

        void DfsCycle(string compKey)
        {
            color[compKey] = 1;
            stackOrder.Add(compKey);
            if (outgoingByComp.TryGetValue(compKey, out var edges))
            {
                foreach (var edgeIdx in edges)
                {
                    var edge = rawPaths[edgeIdx];
                    var nextKey = edge.Target.Key;
                    var nextColor = color.GetValueOrDefault(nextKey, 0);
                    if (nextColor == 1)
                    {
                        cyclePaths.Add(edge.Id);
                        var startPos = stackOrder.FindIndex(k => k.Equals(nextKey, StringComparison.OrdinalIgnoreCase));
                        if (startPos >= 0)
                        {
                            for (var j = startPos; j < stackOrder.Count; j++) cycleComponents.Add(stackOrder[j]);
                        }
                        else
                        {
                            cycleComponents.Add(compKey);
                            cycleComponents.Add(nextKey);
                        }
                    }
                    else if (nextColor == 0)
                    {
                        DfsCycle(nextKey);
                    }
                }
            }
            stackOrder.RemoveAt(stackOrder.Count - 1);
            color[compKey] = 2;
            topoOrder.Add(compKey);
        }

        foreach (var comp in componentsOrdered)
        {
            if (color.GetValueOrDefault(comp.Key, 0) == 0) DfsCycle(comp.Key);
        }
        topoOrder.Reverse();

        if (cycleComponents.Count > 0)
        {
            var names = componentsOrdered
                .Where(c => cycleComponents.Contains(c.Key))
                .Select(c => c.Component.Name)
                .ToList();
            diagnostics.Add(new DataFlowDiagnostic(
                Code: "CYCLE_DETECTED",
                Severity: DataFlowDiagnosticSeverity.Error,
                Message: $"Cycle detected in Data Flow pipeline involving: {string.Join(" -> ", names)}.",
                ComponentId: componentsOrdered.FirstOrDefault(c => cycleComponents.Contains(c.Key))?.Key,
                PathId: cyclePaths.FirstOrDefault()));
        }

        // 3. Register all declared outputColumn lineage nodes globally first (for lookup & diagnostics).
        var lineageNodes = new Dictionary<string, LineageNode>(StringComparer.OrdinalIgnoreCase);
        var outputColumnMeta = new Dictionary<string, (ComponentMetadata Comp, DtsxComponentOutput Output, DtsxPipelineColumn Col)>(StringComparer.OrdinalIgnoreCase);

        foreach (var compMeta in componentsOrdered)
        {
            foreach (var output in compMeta.Component.Outputs)
            {
                var outKey = DataFlowComponentCatalog.ResolveOutputKey(output);
                var extById = IndexExternalColumns(output.ExternalMetadataColumns);
                foreach (var col in output.OutputColumns)
                {
                    if (string.IsNullOrWhiteSpace(col.LineageId))
                    {
                        diagnostics.Add(new DataFlowDiagnostic(
                            Code: "BROKEN_LINEAGE_ID",
                            Severity: DataFlowDiagnosticSeverity.Error,
                            Message: $"Output column '{col.Name}' on '{compMeta.Component.Name}' is missing a lineageId.",
                            ComponentId: compMeta.Key,
                            ColumnName: col.Name));
                        continue;
                    }

                    var lid = col.LineageId.Trim();
                    string? extName = null;
                    if (!string.IsNullOrWhiteSpace(col.ExternalMetadataColumnId))
                    {
                        if (extById.TryGetValue(col.ExternalMetadataColumnId, out var extCol))
                        {
                            extName = extCol.Name;
                        }
                        else
                        {
                            diagnostics.Add(new DataFlowDiagnostic(
                                Code: "MISSING_EXTERNAL_COLUMN",
                                Severity: DataFlowDiagnosticSeverity.Warning,
                                Message: $"Output column '{col.Name}' on '{compMeta.Component.Name}' references missing external metadata column '{col.ExternalMetadataColumnId}'.",
                                ComponentId: compMeta.Key,
                                LineageId: lid,
                                ColumnName: col.Name));
                        }
                    }

                    var expr = DataFlowComponentCatalog.GetElementPropertyValue(col.UnknownElements, "FriendlyExpression")
                        ?? DataFlowComponentCatalog.GetElementPropertyValue(col.UnknownElements, "Expression");
                    var copyFromRef = DataFlowComponentCatalog.GetElementPropertyValue(col.UnknownElements, "CopyFromReferenceColumn");
                    var aggType = DataFlowComponentCatalog.GetElementPropertyValue(col.UnknownElements, "AggregationType");

                    var note = !string.IsNullOrWhiteSpace(copyFromRef)
                        ? $"Lookup reference column: {copyFromRef.Trim()}"
                        : !string.IsNullOrWhiteSpace(aggType)
                            ? $"Aggregate ({FormatAggregateType(aggType.Trim())})"
                            : null;

                    if (!lineageNodes.ContainsKey(lid))
                    {
                        lineageNodes[lid] = new LineageNode
                        {
                            LineageId = lid,
                            Name = string.IsNullOrWhiteSpace(col.Name) ? (col.CachedName ?? lid) : col.Name,
                            CachedName = col.CachedName,
                            DataType = col.DataType,
                            Length = col.Length,
                            Precision = col.Precision,
                            Scale = col.Scale,
                            CodePage = col.CodePage,
                            OriginComponentId = compMeta.Key,
                            OriginComponentName = compMeta.Component.Name,
                            OriginOutputId = outKey,
                            IsErrorColumn = output.IsErrorOut,
                            Expression = string.IsNullOrWhiteSpace(expr) ? null : expr.Trim(),
                            ExternalColumnName = extName,
                            Note = note,
                        };
                    }
                    outputColumnMeta.TryAdd(lid, (compMeta, output, col));
                }
            }
        }

        // 4. Propagate available columns along outputs -> paths -> inputs in topological order.
        //    outputColumnsAvailable[outputKey] = ordered map of lineageId -> current column state at that output.
        var outputColumnsAvailable = new Dictionary<string, Dictionary<string, DtsxPipelineColumn>>(StringComparer.OrdinalIgnoreCase);
        var inputColumnsAvailable = new Dictionary<string, Dictionary<string, DtsxPipelineColumn>>(StringComparer.OrdinalIgnoreCase);
        var componentInputHops = new Dictionary<string, List<(string LineageId, DataFlowLineageHop Hop)>>(StringComparer.OrdinalIgnoreCase);
        var derivationLinks = new List<DerivationLink>();
        var brokenLineageAtComponent = new HashSet<(string CompKey, string LineageId)>();

        void RecordInputHop(string lineageId, DataFlowLineageHop hop)
        {
            if (!componentInputHops.TryGetValue(lineageId, out var list))
                componentInputHops[lineageId] = list = [];
            list.Add((lineageId, hop));
        }

        // Run 2 passes if cycles exist so back-edges don't miss forward definitions, bounded strictly to 2 passes.
        var passes = cycleComponents.Count > 0 ? 2 : 1;
        for (var pass = 0; pass < passes; pass++)
        {
            var isFinalPass = pass == passes - 1;
            foreach (var compKey in topoOrder)
            {
                var compMeta = componentsByKey[compKey];
                var comp = compMeta.Component;

                // Gather all columns arriving at each input from connected upstream outputs.
                var allArrivingOnComp = new Dictionary<string, DtsxPipelineColumn>(StringComparer.OrdinalIgnoreCase);
                foreach (var input in comp.Inputs)
                {
                    var inKey = DataFlowComponentCatalog.ResolveInputKey(input);
                    var arriving = new Dictionary<string, DtsxPipelineColumn>(StringComparer.OrdinalIgnoreCase);
                    var arrivingViaError = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

                    if (incomingByInputKey.TryGetValue(inKey, out var inEdges))
                    {
                        foreach (var edgeIdx in inEdges)
                        {
                            var edge = rawPaths[edgeIdx];
                            if (outputColumnsAvailable.TryGetValue(edge.OutputKey, out var upstreamCols))
                            {
                                foreach (var (lid, upCol) in upstreamCols)
                                {
                                    arriving.TryAdd(lid, upCol);
                                    allArrivingOnComp.TryAdd(lid, upCol);
                                    if (edge.IsError) arrivingViaError.Add(lid);
                                }
                            }
                        }
                    }

                    inputColumnsAvailable[inKey] = arriving;

                    if (!isFinalPass) continue;

                    // Validate declared <inputColumn> entries & collect hops (renames, in-place transforms, destinations, Union All mappings).
                    var extById = IndexExternalColumns(input.ExternalMetadataColumns);
                    foreach (var inCol in input.InputColumns)
                    {
                        var lid = inCol.LineageId?.Trim() ?? string.Empty;
                        var displayName = !string.IsNullOrWhiteSpace(inCol.Name)
                            ? inCol.Name
                            : (!string.IsNullOrWhiteSpace(inCol.CachedName) ? inCol.CachedName : lid);

                        if (string.IsNullOrWhiteSpace(lid))
                        {
                            diagnostics.Add(new DataFlowDiagnostic(
                                Code: "BROKEN_LINEAGE_ID",
                                Severity: DataFlowDiagnosticSeverity.Error,
                                Message: $"Input column '{displayName}' on '{comp.Name}' has no lineageId.",
                                ComponentId: compMeta.Key,
                                ColumnName: displayName));
                            continue;
                        }

                        var foundUpstream = arriving.TryGetValue(lid, out var upCol);
                        if (!foundUpstream)
                        {
                            brokenLineageAtComponent.Add((compMeta.Key, lid));
                            diagnostics.Add(new DataFlowDiagnostic(
                                Code: "BROKEN_LINEAGE_ID",
                                Severity: DataFlowDiagnosticSeverity.Error,
                                Message: $"Input column '{displayName}' on '{comp.Name}' references broken or unreachable lineageId '{lid}'.",
                                ComponentId: compMeta.Key,
                                LineageId: lid,
                                ColumnName: displayName));
                        }

                        // Check external metadata column mapping (e.g. Destinations).
                        DtsxPipelineColumn? extCol = null;
                        if (!string.IsNullOrWhiteSpace(inCol.ExternalMetadataColumnId))
                        {
                            if (!extById.TryGetValue(inCol.ExternalMetadataColumnId, out extCol))
                            {
                                diagnostics.Add(new DataFlowDiagnostic(
                                    Code: "MISSING_EXTERNAL_COLUMN",
                                    Severity: DataFlowDiagnosticSeverity.Warning,
                                    Message: $"Input column '{displayName}' on '{comp.Name}' maps to missing external column '{inCol.ExternalMetadataColumnId}'.",
                                    ComponentId: compMeta.Key,
                                    LineageId: lid,
                                    ColumnName: displayName));
                            }
                        }

                        // Union All inputColumn -> OutputColumnLineageID mapping!
                        var unionTargetLid = DataFlowComponentCatalog.GetElementPropertyValue(inCol.UnknownElements, "OutputColumnLineageID")?.Trim();
                        if (!string.IsNullOrWhiteSpace(unionTargetLid))
                        {
                            unionTargetLid = NormalizeLineagePropertyRef(unionTargetLid);
                            if (lineageNodes.ContainsKey(unionTargetLid))
                            {
                                derivationLinks.Add(new DerivationLink(
                                    FromLineageId: lid,
                                    ToLineageId: unionTargetLid,
                                    ComponentId: compMeta.Key,
                                    HopKind: "transform",
                                    Expression: null,
                                    Note: $"Union All input '{input.Name}'"));
                            }
                            else
                            {
                                diagnostics.Add(new DataFlowDiagnostic(
                                    Code: "DANGLING_PROPERTY_LINEAGE_ID",
                                    Severity: DataFlowDiagnosticSeverity.Error,
                                    Message: $"Input column '{displayName}' on '{comp.Name}' references missing OutputColumnLineageID '{unionTargetLid}'.",
                                    ComponentId: compMeta.Key,
                                    LineageId: lid,
                                    ColumnName: displayName));
                            }
                        }

                        var inRawExpr = DataFlowComponentCatalog.GetElementPropertyValue(inCol.UnknownElements, "Expression");
                        var inFriendlyExpr = DataFlowComponentCatalog.GetElementPropertyValue(inCol.UnknownElements, "FriendlyExpression");
                        var inExpr = inFriendlyExpr ?? inRawExpr;
                        var joinRef = DataFlowComponentCatalog.GetElementPropertyValue(inCol.UnknownElements, "JoinToReferenceColumn");

                        var upstreamName = upCol?.Name ?? upCol?.CachedName ?? inCol.CachedName;
                        var effectiveName = !string.IsNullOrWhiteSpace(inCol.Name) ? inCol.Name : (upstreamName ?? displayName);
                        var isRenamed = !string.IsNullOrWhiteSpace(upstreamName)
                            && !effectiveName.Equals(upstreamName, StringComparison.OrdinalIgnoreCase);

                        var (upDt, upLen, upPrec, upScale, _) = upCol is not null
                            ? DataFlowComponentCatalog.ResolveColumnTypeFacets(upCol)
                            : DataFlowComponentCatalog.ResolveColumnTypeFacets(inCol);
                        var upstreamType = DataFlowComponentCatalog.FormatDataType(upDt, upLen, upPrec, upScale);
                        var targetTypeCol = extCol ?? inCol;
                        var (_, targetLen, _, _, _) = DataFlowComponentCatalog.ResolveColumnTypeFacets(targetTypeCol);
                        var (effDt, effLen, effPrec, effScale, _) = ResolveEffectiveType(targetTypeCol, upCol);
                        var currentType = DataFlowComponentCatalog.FormatDataType(effDt, effLen, effPrec, effScale);
                        var typeChanged = !string.IsNullOrWhiteSpace(upstreamType) && !upstreamType.Equals(currentType, StringComparison.OrdinalIgnoreCase);

                        // Detect narrowing truncation warning (e.g. wstr(200) -> wstr(50)), including DTSX2 cachedLength on <inputColumn> (H-16).
                        if (upCol is not null && targetLen is > 0 && upLen is > 0 && targetLen.Value < upLen.Value)
                        {
                            diagnostics.Add(new DataFlowDiagnostic(
                                Code: "TYPE_NARROWING",
                                Severity: DataFlowDiagnosticSeverity.Warning,
                                Message: $"Column '{effectiveName}' narrows from {upstreamType} to {currentType} at '{comp.Name}'.",
                                ComponentId: compMeta.Key,
                                LineageId: lid,
                                ColumnName: effectiveName));
                        }

                        // Record in-place Derived Column expression dependencies if any (prefer authoritative raw Expression #{...} refs).
                        if (!string.IsNullOrWhiteSpace(inRawExpr) || !string.IsNullOrWhiteSpace(inFriendlyExpr))
                        {
                            foreach (var refLid in ExtractColumnExpressionDependencies(inRawExpr, inFriendlyExpr, arriving, comp, diagnostics, compMeta.Key, effectiveName))
                            {
                                if (!refLid.Equals(lid, StringComparison.OrdinalIgnoreCase))
                                {
                                    derivationLinks.Add(new DerivationLink(refLid, lid, compMeta.Key, "transform", inExpr?.Trim(), "In-place replacement"));
                                }
                            }
                        }

                        var hopKind = compMeta.Role == DataFlowComponentRole.Destination
                            ? "destination"
                            : !string.IsNullOrWhiteSpace(inExpr)
                                ? "transform"
                                : isRenamed
                                    ? "rename"
                                    : typeChanged
                                        ? "typeChange"
                                        : arrivingViaError.Contains(lid)
                                            ? "errorBranch"
                                            : "passthrough";

                        var note = !string.IsNullOrWhiteSpace(joinRef)
                            ? $"Lookup join key -> {joinRef.Trim()}"
                            : extCol is not null && !extCol.Name.Equals(effectiveName, StringComparison.OrdinalIgnoreCase)
                                ? $"Mapped to destination column [{extCol.Name}]"
                                : !string.IsNullOrWhiteSpace(inCol.UsageType) && inCol.UsageType.Equals("readWrite", StringComparison.OrdinalIgnoreCase)
                                    ? "Modified in place (readWrite)"
                                    : null;

                        if (includeTraces)
                        {
                            RecordInputHop(lid, new DataFlowLineageHop(
                                ComponentId: compMeta.Key,
                                ComponentName: comp.Name,
                                ComponentRole: compMeta.Role,
                                ComponentKind: compMeta.Kind,
                                HopKind: hopKind,
                                Direction: "downstream",
                                LineageId: lid,
                                ColumnName: effectiveName,
                                PreviousColumnName: isRenamed ? upstreamName : null,
                                DataType: currentType,
                                PreviousDataType: typeChanged ? upstreamType : null,
                                Expression: string.IsNullOrWhiteSpace(inExpr) ? null : inExpr.Trim(),
                                IsErrorBranch: arrivingViaError.Contains(lid),
                                ExternalColumnName: extCol?.Name,
                                Note: note));
                        }
                    }
                }

                // H-15: Hoist component-level Lookup join keys & Script Component inputs ONCE per component
                // instead of re-enumerating all inputs inside every output column iteration.
                List<string>? hoistedLookupJoinKeys = null;
                List<string>? hoistedScriptInputs = null;
                if (isFinalPass)
                {
                    if (compMeta.Kind == "Lookup")
                    {
                        var joinKeySet = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                        var joinKeyList = new List<string>();
                        foreach (var inp in comp.Inputs)
                        {
                            foreach (var ic in inp.InputColumns)
                            {
                                var icLid = ic.LineageId?.Trim();
                                if (!string.IsNullOrWhiteSpace(icLid)
                                    && !string.IsNullOrWhiteSpace(DataFlowComponentCatalog.GetElementPropertyValue(ic.UnknownElements, "JoinToReferenceColumn"))
                                    && joinKeySet.Add(icLid))
                                {
                                    joinKeyList.Add(icLid);
                                }
                            }
                        }
                        if (joinKeyList.Count == 0)
                        {
                            foreach (var inp in comp.Inputs)
                            {
                                foreach (var ic in inp.InputColumns)
                                {
                                    var icLid = ic.LineageId?.Trim();
                                    if (!string.IsNullOrWhiteSpace(icLid) && joinKeySet.Add(icLid))
                                    {
                                        joinKeyList.Add(icLid);
                                    }
                                }
                            }
                        }
                        hoistedLookupJoinKeys = joinKeyList;
                    }
                    else if (compMeta.Kind == "ScriptComponent" && compMeta.Role == DataFlowComponentRole.Transform)
                    {
                        var scriptInSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                        var scriptInList = new List<string>();
                        foreach (var inp in comp.Inputs)
                        {
                            foreach (var ic in inp.InputColumns)
                            {
                                var icLid = ic.LineageId?.Trim();
                                if (!string.IsNullOrWhiteSpace(icLid) && scriptInSet.Add(icLid))
                                {
                                    scriptInList.Add(icLid);
                                }
                            }
                        }
                        hoistedScriptInputs = scriptInList;
                    }
                }

                // Compute available columns on every output of this component.
                foreach (var output in comp.Outputs)
                {
                    var outKey = DataFlowComponentCatalog.ResolveOutputKey(output);
                    var available = new Dictionary<string, DtsxPipelineColumn>(StringComparer.OrdinalIgnoreCase);

                    // Synchronous pass-through from the matching input.
                    var isSync = !string.IsNullOrWhiteSpace(output.SynchronousInputId)
                        && !output.SynchronousInputId.Trim().Equals("0", StringComparison.Ordinal);
                    DtsxComponentInput? syncInput = null;
                    if (isSync && inputLookup.TryGetValue(output.SynchronousInputId!, out var resolvedIn) && resolvedIn.Comp.Key == compMeta.Key)
                    {
                        syncInput = resolvedIn.Input;
                        if (inputColumnsAvailable.TryGetValue(resolvedIn.InputKey, out var syncCols))
                        {
                            Dictionary<string, DtsxPipelineColumn>? syncInputOverrides = null;
                            if (syncInput.InputColumns.Count > 0)
                            {
                                foreach (var ic in syncInput.InputColumns)
                                {
                                    var icLid = ic.LineageId?.Trim();
                                    if (!string.IsNullOrWhiteSpace(icLid) && !string.IsNullOrWhiteSpace(ic.Name))
                                    {
                                        syncInputOverrides ??= new Dictionary<string, DtsxPipelineColumn>(StringComparer.OrdinalIgnoreCase);
                                        syncInputOverrides.TryAdd(icLid, ic);
                                    }
                                }
                            }

                            foreach (var (lid, col) in syncCols)
                            {
                                if (syncInputOverrides is not null && syncInputOverrides.TryGetValue(lid, out var overridden))
                                {
                                    var (ovDt, ovLen, ovPrec, ovScale, ovCp) = ResolveEffectiveType(overridden, col);
                                    available[lid] = new DtsxPipelineColumn
                                    {
                                        Id = col.Id,
                                        RefId = col.RefId,
                                        Name = overridden.Name,
                                        LineageId = lid,
                                        CachedName = col.Name,
                                        DataType = ovDt,
                                        Length = ovLen,
                                        Precision = ovPrec,
                                        Scale = ovScale,
                                        CodePage = ovCp,
                                    };
                                }
                                else
                                {
                                    available[lid] = col;
                                }
                            }
                        }
                    }

                    // Add declared outputColumns on this output & wire derivation/rename/type-change links on final pass.
                    foreach (var outCol in output.OutputColumns)
                    {
                        if (string.IsNullOrWhiteSpace(outCol.LineageId)) continue;
                        var outLid = outCol.LineageId.Trim();
                        available[outLid] = outCol;

                        if (!isFinalPass) continue;

                        // Explicit lineage reference properties (Data Conversion, Aggregate, Merge Join, Sort, Copy Column, SourceColumn)
                        var srcPropRaw = DataFlowComponentCatalog.GetFirstSourceLineagePropertyValue(outCol.UnknownElements);
                        if (!string.IsNullOrWhiteSpace(srcPropRaw)
                            && !DataFlowComponentCatalog.IsCountAllPlaceholder(compMeta.Kind, outCol, srcPropRaw))
                        {
                            var srcLid = NormalizeLineagePropertyRef(srcPropRaw);
                            if (allArrivingOnComp.TryGetValue(srcLid, out var upCol))
                            {
                                var renamed = !string.IsNullOrWhiteSpace(upCol.Name) && !outCol.Name.Equals(upCol.Name, StringComparison.OrdinalIgnoreCase);
                                var upFmt = DataFlowComponentCatalog.FormatDataType(upCol.DataType, upCol.Length, upCol.Precision, upCol.Scale);
                                var outFmt = DataFlowComponentCatalog.FormatDataType(outCol.DataType, outCol.Length, outCol.Precision, outCol.Scale);
                                var typeChanged = !upFmt.Equals(outFmt, StringComparison.OrdinalIgnoreCase);
                                var hopKind = typeChanged ? "typeChange" : (renamed ? "rename" : "transform");
                                derivationLinks.Add(new DerivationLink(srcLid, outLid, compMeta.Key, hopKind, null, lineageNodes.GetValueOrDefault(outLid)?.Note));

                                if (outCol.Length is > 0 && upCol.Length is > 0 && outCol.Length.Value < upCol.Length.Value)
                                {
                                    diagnostics.Add(new DataFlowDiagnostic(
                                        Code: "TYPE_NARROWING",
                                        Severity: DataFlowDiagnosticSeverity.Warning,
                                        Message: $"Column '{outCol.Name}' narrows from {upFmt} to {outFmt} in '{comp.Name}'.",
                                        ComponentId: compMeta.Key,
                                        LineageId: outLid,
                                        ColumnName: outCol.Name));
                                }
                            }
                            else
                            {
                                brokenLineageAtComponent.Add((compMeta.Key, outLid));
                                diagnostics.Add(new DataFlowDiagnostic(
                                    Code: "DANGLING_PROPERTY_LINEAGE_ID",
                                    Severity: DataFlowDiagnosticSeverity.Error,
                                    Message: $"Output column '{outCol.Name}' on '{comp.Name}' references missing upstream lineageId '{srcLid}'.",
                                    ComponentId: compMeta.Key,
                                    LineageId: outLid,
                                    ColumnName: outCol.Name));
                            }
                        }

                        // Derived Column expression dependencies (prefer authoritative raw Expression #{...} refs before FriendlyExpression).
                        var outRawExpr = DataFlowComponentCatalog.GetElementPropertyValue(outCol.UnknownElements, "Expression");
                        var outFriendlyExpr = DataFlowComponentCatalog.GetElementPropertyValue(outCol.UnknownElements, "FriendlyExpression");
                        var expr = outFriendlyExpr ?? outRawExpr;
                        if (!string.IsNullOrWhiteSpace(outRawExpr) || !string.IsNullOrWhiteSpace(outFriendlyExpr))
                        {
                            var scopeCols = syncInput is not null && inputColumnsAvailable.TryGetValue(DataFlowComponentCatalog.ResolveInputKey(syncInput), out var sc)
                                ? sc
                                : allArrivingOnComp;
                            foreach (var depLid in ExtractColumnExpressionDependencies(outRawExpr, outFriendlyExpr, scopeCols, comp, diagnostics, compMeta.Key, outCol.Name))
                            {
                                if (!depLid.Equals(outLid, StringComparison.OrdinalIgnoreCase))
                                {
                                    derivationLinks.Add(new DerivationLink(depLid, outLid, compMeta.Key, "transform", expr?.Trim(), null));
                                }
                            }
                        }

                        // Lookup enriched column -> link from hoisted Lookup join key inputs (H-15)
                        if (hoistedLookupJoinKeys is { Count: > 0 } && !output.IsErrorOut)
                        {
                            var copyRef = DataFlowComponentCatalog.GetElementPropertyValue(outCol.UnknownElements, "CopyFromReferenceColumn");
                            var note = string.IsNullOrWhiteSpace(copyRef) ? "Lookup enrichment" : $"Lookup -> {copyRef.Trim()}";
                            foreach (var jk in hoistedLookupJoinKeys)
                            {
                                derivationLinks.Add(new DerivationLink(
                                    jk,
                                    outLid,
                                    compMeta.Key,
                                    "transform",
                                    null,
                                    note));
                            }
                        }

                        // Script Component output column -> link from hoisted read inputColumns when transform (H-15)
                        if (hoistedScriptInputs is { Count: > 0 } && !output.IsErrorOut)
                        {
                            foreach (var si in hoistedScriptInputs)
                            {
                                if (!si.Equals(outLid, StringComparison.OrdinalIgnoreCase))
                                {
                                    derivationLinks.Add(new DerivationLink(si, outLid, compMeta.Key, "transform", null, "Computed by Script Component"));
                                }
                            }
                        }
                    }

                    outputColumnsAvailable[outKey] = available;
                }
            }
        }

        // 5. Build resolved paths with carried lineageIds (plus O(1) HashSet lookup for trace BFS).
        var resolvedPaths = new List<DataFlowResolvedPath>(rawPaths.Count);
        var pathById = new Dictionary<string, DataFlowResolvedPath>(rawPaths.Count, StringComparer.OrdinalIgnoreCase);
        var carriedSetByPathId = new Dictionary<string, HashSet<string>>(rawPaths.Count, StringComparer.OrdinalIgnoreCase);
        var pathsBySourceComp = new Dictionary<string, List<DataFlowResolvedPath>>(StringComparer.OrdinalIgnoreCase);
        var pathsByTargetComp = new Dictionary<string, List<DataFlowResolvedPath>>(StringComparer.OrdinalIgnoreCase);

        foreach (var rp in rawPaths)
        {
            List<string> carried;
            HashSet<string> carriedSet;
            if (outputColumnsAvailable.TryGetValue(rp.OutputKey, out var cols))
            {
                carried = new List<string>(cols.Count);
                carriedSet = new HashSet<string>(cols.Count, StringComparer.OrdinalIgnoreCase);
                foreach (var k in cols.Keys)
                {
                    carried.Add(k);
                    carriedSet.Add(k);
                }
            }
            else
            {
                carried = [];
                carriedSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            }
            var resolved = new DataFlowResolvedPath(
                Id: rp.Id,
                RefId: rp.RefId,
                Name: string.IsNullOrWhiteSpace(rp.Name) ? rp.Output.Name : rp.Name,
                StartId: rp.StartId,
                EndId: rp.EndId,
                SourceComponentId: rp.Source.Key,
                SourceOutputId: rp.OutputKey,
                SourceOutputName: rp.Output.Name,
                TargetComponentId: rp.Target.Key,
                TargetInputId: rp.InputKey,
                TargetInputName: rp.Input.Name,
                IsErrorOutput: rp.IsError,
                ConditionExpression: rp.Condition,
                CarriedLineageIds: carried);
            resolvedPaths.Add(resolved);
            pathById[resolved.Id] = resolved;
            carriedSetByPathId[resolved.Id] = carriedSet;

            if (!pathsBySourceComp.TryGetValue(resolved.SourceComponentId, out var sList))
                pathsBySourceComp[resolved.SourceComponentId] = sList = [];
            sList.Add(resolved);

            if (!pathsByTargetComp.TryGetValue(resolved.TargetComponentId, out var tList))
                pathsByTargetComp[resolved.TargetComponentId] = tList = [];
            tList.Add(resolved);
        }

        // 6. Build per-component visible column summaries (what renders as clickable column pills on each card).
        var componentColumns = new Dictionary<string, IReadOnlyList<DataFlowColumnSummary>>(StringComparer.OrdinalIgnoreCase);
        foreach (var compMeta in componentsOrdered)
        {
            var comp = compMeta.Component;
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var list = new List<DataFlowColumnSummary>();

            void AddSummary(DtsxPipelineColumn col, string? usageType, bool isErrorCol)
            {
                var lid = col.LineageId?.Trim();
                if (string.IsNullOrWhiteSpace(lid) || !seen.Add(lid)) return;

                var node = lineageNodes.GetValueOrDefault(lid);
                var name = !string.IsNullOrWhiteSpace(col.Name) ? col.Name : (col.CachedName ?? node?.Name ?? lid);
                var origName = node?.Name;
                var isRenamed = origName is not null && !origName.Equals(name, StringComparison.OrdinalIgnoreCase);
                var (dataType, length, precision, scale, codePage) = ResolveEffectiveType(col, node);
                var expr = DataFlowComponentCatalog.GetElementPropertyValue(col.UnknownElements, "FriendlyExpression")
                    ?? DataFlowComponentCatalog.GetElementPropertyValue(col.UnknownElements, "Expression")
                    ?? node?.Expression;

                list.Add(new DataFlowColumnSummary(
                    LineageId: lid,
                    Name: name,
                    CachedName: col.CachedName ?? node?.CachedName,
                    DataType: dataType,
                    Length: length,
                    Precision: precision,
                    Scale: scale,
                    CodePage: codePage,
                    FormattedType: DataFlowComponentCatalog.FormatDataType(dataType, length, precision, scale),
                    ComponentId: compMeta.Key,
                    ComponentName: comp.Name,
                    OriginComponentId: node?.OriginComponentId ?? compMeta.Key,
                    OriginComponentName: node?.OriginComponentName ?? comp.Name,
                    Expression: string.IsNullOrWhiteSpace(expr) ? null : expr.Trim(),
                    UsageType: usageType,
                    IsErrorColumn: isErrorCol || (node?.IsErrorColumn ?? false),
                    IsRenamed: isRenamed,
                    OriginalName: isRenamed ? origName : null,
                    HasBrokenLineage: brokenLineageAtComponent.Contains((compMeta.Key, lid))));
            }

            // Priority 1: Declared output columns (non-error first, then error)
            foreach (var output in comp.Outputs.OrderBy(o => o.IsErrorOut))
            {
                foreach (var col in output.OutputColumns) AddSummary(col, null, output.IsErrorOut);
            }

            // Priority 2: Declared input columns (for Destinations, Transforms reading inputs)
            foreach (var input in comp.Inputs)
            {
                foreach (var col in input.InputColumns) AddSummary(col, col.UsageType, false);
            }

            // Priority 3: If a synchronous pass-through component (e.g. Conditional Split, Multicast, Row Count) has no declared columns,
            // surface the arriving pass-through columns so users can click any column pill on it!
            if (list.Count == 0)
            {
                foreach (var input in comp.Inputs)
                {
                    var inKey = DataFlowComponentCatalog.ResolveInputKey(input);
                    if (inputColumnsAvailable.TryGetValue(inKey, out var arriving))
                    {
                        foreach (var col in arriving.Values) AddSummary(col, null, false);
                    }
                }
            }

            componentColumns[compMeta.Key] = list;
        }

        var traces = new Dictionary<string, DataFlowColumnTrace>(StringComparer.OrdinalIgnoreCase);
        if (includeTraces)
        {
            // 7. Index derivation graph, precompute bitset reachability & memoized carrier traces (H-15).
            var allLineageIdsSet = new HashSet<string>(lineageNodes.Keys, StringComparer.OrdinalIgnoreCase);
            foreach (var cols in componentColumns.Values)
            {
                foreach (var col in cols) allLineageIdsSet.Add(col.LineageId);
            }
            foreach (var link in derivationLinks)
            {
                allLineageIdsSet.Add(link.FromLineageId);
                allLineageIdsSet.Add(link.ToLineageId);
            }

            var lidCount = allLineageIdsSet.Count;
            var allLids = new string[lidCount];
            var lidToIdx = new Dictionary<string, int>(lidCount, StringComparer.OrdinalIgnoreCase);
            var lidCursor = 0;
            foreach (var lid in allLineageIdsSet)
            {
                allLids[lidCursor] = lid;
                lidToIdx[lid] = lidCursor;
                lidCursor++;
            }

            var upstreamDerivations = new Dictionary<string, List<DerivationLink>>(StringComparer.OrdinalIgnoreCase);
            var directUpByIdx = new List<int>[lidCount];
            var directDownByIdx = new List<int>[lidCount];
            var directBackwardEdgeByIdx = new List<int>[lidCount];
            var uniqueBackwardEdgeIdx = new Dictionary<(string CompId, string FromLid), int>(TupleIgnoreCaseComparer.Instance);
            var uniqueBackwardEdges = new List<(string CompId, string FromLid)>();
            var seenDerivationEdge = new HashSet<(int FromIdx, int ToIdx, string CompId)>(DerivationEdgeKeyComparer.Instance);

            foreach (var link in derivationLinks)
            {
                var fromIdx = lidToIdx[link.FromLineageId];
                var toIdx = lidToIdx[link.ToLineageId];
                if (!seenDerivationEdge.Add((fromIdx, toIdx, link.ComponentId))) continue;

                if (!upstreamDerivations.TryGetValue(link.ToLineageId, out var uList))
                    upstreamDerivations[link.ToLineageId] = uList = [];
                uList.Add(link);

                (directUpByIdx[toIdx] ??= []).Add(fromIdx);
                (directDownByIdx[fromIdx] ??= []).Add(toIdx);

                var edgeKey = (link.ComponentId, link.FromLineageId);
                if (!uniqueBackwardEdgeIdx.TryGetValue(edgeKey, out var bIdx))
                {
                    bIdx = uniqueBackwardEdges.Count;
                    uniqueBackwardEdgeIdx[edgeKey] = bIdx;
                    uniqueBackwardEdges.Add(edgeKey);
                }
                (directBackwardEdgeByIdx[toIdx] ??= []).Add(bIdx);
            }

            // Compute exact transitive upstream & downstream lineage bitsets + backward-carrier edge bitsets via Kahn + fixpoint.
            var lidWords = (lidCount + 63) >> 6;
            var backEdgeCount = uniqueBackwardEdges.Count;
            var backEdgeWords = (backEdgeCount + 63) >> 6;

            var upstreamBits = new ulong[lidCount][];
            var downstreamBits = new ulong[lidCount][];
            var upstreamBackEdgeBits = new ulong[lidCount][];

            if (lidCount > 0)
            {
                // Upstream closure & backward-carrier edge closure: flow from FromIdx -> ToIdx.
                var upInDegree = new int[lidCount];
                for (var i = 0; i < lidCount; i++)
                {
                    var ups = directUpByIdx[i];
                    if (ups is not null) upInDegree[i] = ups.Count;
                }
                var upWork = new Queue<int>();
                var inUpWork = new bool[lidCount];
                for (var i = 0; i < lidCount; i++)
                {
                    if (upInDegree[i] == 0)
                    {
                        upWork.Enqueue(i);
                        inUpWork[i] = true;
                    }
                }
                // Initialize direct bits and process topological order first.
                for (var i = 0; i < lidCount; i++)
                {
                    var ups = directUpByIdx[i];
                    if (ups is { Count: > 0 })
                    {
                        var bits = new ulong[lidWords];
                        foreach (var p in ups) bits[p >> 6] |= 1UL << (p & 63);
                        upstreamBits[i] = bits;
                    }
                    var bEdges = directBackwardEdgeByIdx[i];
                    if (bEdges is { Count: > 0 })
                    {
                        var bBits = new ulong[backEdgeWords];
                        foreach (var b in bEdges) bBits[b >> 6] |= 1UL << (b & 63);
                        upstreamBackEdgeBits[i] = bBits;
                    }
                }

                var processedUp = 0;
                while (upWork.Count > 0)
                {
                    var cur = upWork.Dequeue();
                    inUpWork[cur] = false;
                    processedUp++;
                    var curUpBits = upstreamBits[cur];
                    var curBackBits = upstreamBackEdgeBits[cur];
                    var downs = directDownByIdx[cur];
                    if (downs is null) continue;
                    foreach (var next in downs)
                    {
                        if (curUpBits is not null)
                        {
                            var dst = upstreamBits[next] ??= new ulong[lidWords];
                            OrBits(dst, curUpBits);
                        }
                        if (curBackBits is not null)
                        {
                            var dstB = upstreamBackEdgeBits[next] ??= new ulong[backEdgeWords];
                            OrBits(dstB, curBackBits);
                        }
                        if (--upInDegree[next] == 0)
                        {
                            upWork.Enqueue(next);
                            inUpWork[next] = true;
                        }
                    }
                }

                // Cycle fallback: if any nodes had cyclic dependencies, converge via worklist fixpoint.
                if (processedUp < lidCount)
                {
                    for (var i = 0; i < lidCount; i++)
                    {
                        if (upInDegree[i] > 0 && !inUpWork[i])
                        {
                            upWork.Enqueue(i);
                            inUpWork[i] = true;
                        }
                    }
                    while (upWork.Count > 0)
                    {
                        var cur = upWork.Dequeue();
                        inUpWork[cur] = false;
                        var curUpBits = upstreamBits[cur];
                        var curBackBits = upstreamBackEdgeBits[cur];
                        var downs = directDownByIdx[cur];
                        if (downs is null) continue;
                        foreach (var next in downs)
                        {
                            var changed = false;
                            if (curUpBits is not null)
                            {
                                var dst = upstreamBits[next] ??= new ulong[lidWords];
                                changed |= OrBits(dst, curUpBits);
                            }
                            if (curBackBits is not null)
                            {
                                var dstB = upstreamBackEdgeBits[next] ??= new ulong[backEdgeWords];
                                changed |= OrBits(dstB, curBackBits);
                            }
                            if (changed && !inUpWork[next])
                            {
                                upWork.Enqueue(next);
                                inUpWork[next] = true;
                            }
                        }
                    }
                }

                // Downstream closure: flow from ToIdx -> FromIdx.
                var downInDegree = new int[lidCount];
                for (var i = 0; i < lidCount; i++)
                {
                    var downs = directDownByIdx[i];
                    if (downs is not null)
                    {
                        downInDegree[i] = downs.Count;
                        var bits = new ulong[lidWords];
                        foreach (var c in downs) bits[c >> 6] |= 1UL << (c & 63);
                        downstreamBits[i] = bits;
                    }
                }
                var downWork = new Queue<int>();
                var inDownWork = new bool[lidCount];
                for (var i = 0; i < lidCount; i++)
                {
                    if (downInDegree[i] == 0)
                    {
                        downWork.Enqueue(i);
                        inDownWork[i] = true;
                    }
                }
                var processedDown = 0;
                while (downWork.Count > 0)
                {
                    var cur = downWork.Dequeue();
                    inDownWork[cur] = false;
                    processedDown++;
                    var curDownBits = downstreamBits[cur];
                    var ups = directUpByIdx[cur];
                    if (ups is null) continue;
                    foreach (var prev in ups)
                    {
                        if (curDownBits is not null)
                        {
                            var dst = downstreamBits[prev] ??= new ulong[lidWords];
                            OrBits(dst, curDownBits);
                        }
                        if (--downInDegree[prev] == 0)
                        {
                            downWork.Enqueue(prev);
                            inDownWork[prev] = true;
                        }
                    }
                }
                if (processedDown < lidCount)
                {
                    for (var i = 0; i < lidCount; i++)
                    {
                        if (downInDegree[i] > 0 && !inDownWork[i])
                        {
                            downWork.Enqueue(i);
                            inDownWork[i] = true;
                        }
                    }
                    while (downWork.Count > 0)
                    {
                        var cur = downWork.Dequeue();
                        inDownWork[cur] = false;
                        var curDownBits = downstreamBits[cur];
                        var ups = directUpByIdx[cur];
                        if (ups is null) continue;
                        foreach (var prev in ups)
                        {
                            if (curDownBits is not null)
                            {
                                var dst = downstreamBits[prev] ??= new ulong[lidWords];
                                if (OrBits(dst, curDownBits) && !inDownWork[prev])
                                {
                                    downWork.Enqueue(prev);
                                    inDownWork[prev] = true;
                                }
                            }
                        }
                    }
                }
            }

            // Precompute memoized backward carrier traces ONCE per unique (compId, fromLid) pair (H-15).
            var backwardCarrierByEdgeIdx = new CarrierTraceResult[backEdgeCount];
            for (var b = 0; b < backEdgeCount; b++)
            {
                var (targetCompId, carrierLid) = uniqueBackwardEdges[b];
                backwardCarrierByEdgeIdx[b] = ComputeBackwardCarrier(targetCompId, carrierLid, pathsByTargetComp, carriedSetByPathId);
            }

            // Precompute memoized forward carrier traces & reusable upstream origin hops ONCE per lineageId (H-15).
            var forwardCarrierByIdx = new CarrierTraceResult?[lidCount];
            var upstreamOriginHopByIdx = new DataFlowLineageHop?[lidCount];
            var formattedTypeByIdx = new string[lidCount];
            for (var i = 0; i < lidCount; i++)
            {
                var lid = allLids[i];
                if (lineageNodes.TryGetValue(lid, out var node))
                {
                    var fmt = DataFlowComponentCatalog.FormatDataType(node.DataType, node.Length, node.Precision, node.Scale);
                    formattedTypeByIdx[i] = fmt;
                    forwardCarrierByIdx[i] = ComputeForwardCarrier(node.OriginComponentId, lid, pathsBySourceComp, carriedSetByPathId);
                    if (componentsByKey.TryGetValue(node.OriginComponentId, out var originComp))
                    {
                        upstreamOriginHopByIdx[i] = new DataFlowLineageHop(
                            ComponentId: originComp.Key,
                            ComponentName: originComp.Component.Name,
                            ComponentRole: originComp.Role,
                            ComponentKind: originComp.Kind,
                            HopKind: node.IsErrorColumn ? "errorBranch" : (originComp.Role == DataFlowComponentRole.Source ? "origin" : "transform"),
                            Direction: "upstream",
                            LineageId: lid,
                            ColumnName: node.Name,
                            PreviousColumnName: null,
                            DataType: fmt,
                            PreviousDataType: null,
                            Expression: node.Expression,
                            IsErrorBranch: node.IsErrorColumn,
                            ExternalColumnName: node.ExternalColumnName,
                            Note: node.Note);
                    }
                }
                else
                {
                    formattedTypeByIdx[i] = "unknown";
                }
            }

            var compOrder = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
            for (var i = 0; i < topoOrder.Count; i++)
            {
                compOrder[topoOrder[i]] = i;
            }
            for (var i = 0; i < componentsOrdered.Count; i++)
            {
                compOrder.TryAdd(componentsOrdered[i].Key, topoOrder.Count + i);
            }

            // Pre-index diagnostics by LineageId and PathId so BuildTrace avoids scanning all diagnostics per column.
            Dictionary<string, List<DataFlowDiagnostic>>? diagsByLineageId = null;
            Dictionary<string, List<DataFlowDiagnostic>>? diagsByPathId = null;
            if (diagnostics.Count > 0)
            {
                diagsByLineageId = new Dictionary<string, List<DataFlowDiagnostic>>(StringComparer.OrdinalIgnoreCase);
                diagsByPathId = new Dictionary<string, List<DataFlowDiagnostic>>(StringComparer.OrdinalIgnoreCase);
                foreach (var d in diagnostics)
                {
                    if (d.LineageId is not null)
                    {
                        if (!diagsByLineageId.TryGetValue(d.LineageId, out var list))
                            diagsByLineageId[d.LineageId] = list = [];
                        list.Add(d);
                    }
                    if (d.PathId is not null)
                    {
                        if (!diagsByPathId.TryGetValue(d.PathId, out var list))
                            diagsByPathId[d.PathId] = list = [];
                        list.Add(d);
                    }
                }
            }

            // Only build traces for lineageIds present in lineageNodes or componentColumns (exact match to prior allLineageIds).
            var traceTargets = new HashSet<string>(lineageNodes.Keys, StringComparer.OrdinalIgnoreCase);
            foreach (var cols in componentColumns.Values)
            {
                foreach (var col in cols) traceTargets.Add(col.LineageId);
            }

            foreach (var lid in traceTargets)
            {
                var idx = lidToIdx[lid];
                traces[lid] = BuildTrace(
                    idx,
                    allLids,
                    upstreamBits[idx],
                    downstreamBits[idx],
                    upstreamBackEdgeBits[idx],
                    uniqueBackwardEdges,
                    backwardCarrierByEdgeIdx,
                    forwardCarrierByIdx,
                    upstreamOriginHopByIdx,
                    formattedTypeByIdx,
                    lineageNodes,
                    componentsByKey,
                    compOrder,
                    pathById,
                    carriedSetByPathId,
                    upstreamDerivations,
                    componentInputHops,
                    diagsByLineageId,
                    diagsByPathId);
            }
        }

        return new DataFlowLineageGraph(
            Paths: resolvedPaths,
            ComponentColumns: componentColumns,
            TracesByLineageId: traces,
            Diagnostics: diagnostics,
            HasCycles: cycleComponents.Count > 0,
            CycleComponentIds: componentsOrdered.Where(c => cycleComponents.Contains(c.Key)).Select(c => c.Key).ToList());
    }

    private sealed record CarrierTraceResult(
        string[] PathIds,
        string[] ErrorPathIds,
        string[] ReachedCompIds,
        string[] TouchedCompIds);

    private sealed class TupleIgnoreCaseComparer : IEqualityComparer<(string CompId, string FromLid)>
    {
        public static readonly TupleIgnoreCaseComparer Instance = new();
        public bool Equals((string CompId, string FromLid) x, (string CompId, string FromLid) y) =>
            StringComparer.OrdinalIgnoreCase.Equals(x.CompId, y.CompId)
            && StringComparer.OrdinalIgnoreCase.Equals(x.FromLid, y.FromLid);
        public int GetHashCode((string CompId, string FromLid) obj) =>
            HashCode.Combine(
                StringComparer.OrdinalIgnoreCase.GetHashCode(obj.CompId),
                StringComparer.OrdinalIgnoreCase.GetHashCode(obj.FromLid));
    }

    private sealed class DerivationEdgeKeyComparer : IEqualityComparer<(int FromIdx, int ToIdx, string CompId)>
    {
        public static readonly DerivationEdgeKeyComparer Instance = new();
        public bool Equals((int FromIdx, int ToIdx, string CompId) x, (int FromIdx, int ToIdx, string CompId) y) =>
            x.FromIdx == y.FromIdx && x.ToIdx == y.ToIdx && StringComparer.OrdinalIgnoreCase.Equals(x.CompId, y.CompId);
        public int GetHashCode((int FromIdx, int ToIdx, string CompId) obj) =>
            HashCode.Combine(obj.FromIdx, obj.ToIdx, StringComparer.OrdinalIgnoreCase.GetHashCode(obj.CompId));
    }

    private readonly record struct HopDedupKey(
        string ComponentId,
        string LineageId,
        string HopKind,
        string ColumnName,
        bool IsErrorBranch);

    private sealed class HopDedupKeyComparer : IEqualityComparer<HopDedupKey>
    {
        public static readonly HopDedupKeyComparer Instance = new();
        public bool Equals(HopDedupKey x, HopDedupKey y) =>
            x.IsErrorBranch == y.IsErrorBranch
            && StringComparer.OrdinalIgnoreCase.Equals(x.ComponentId, y.ComponentId)
            && StringComparer.OrdinalIgnoreCase.Equals(x.LineageId, y.LineageId)
            && StringComparer.OrdinalIgnoreCase.Equals(x.HopKind, y.HopKind)
            && StringComparer.OrdinalIgnoreCase.Equals(x.ColumnName, y.ColumnName);
        public int GetHashCode(HopDedupKey obj) =>
            HashCode.Combine(
                StringComparer.OrdinalIgnoreCase.GetHashCode(obj.ComponentId),
                StringComparer.OrdinalIgnoreCase.GetHashCode(obj.LineageId),
                StringComparer.OrdinalIgnoreCase.GetHashCode(obj.HopKind),
                StringComparer.OrdinalIgnoreCase.GetHashCode(obj.ColumnName),
                obj.IsErrorBranch);
    }

    private static bool OrBits(ulong[] dst, ulong[] src)
    {
        var changed = false;
        for (var w = 0; w < dst.Length; w++)
        {
            var before = dst[w];
            var after = before | src[w];
            if (after != before)
            {
                dst[w] = after;
                changed = true;
            }
        }
        return changed;
    }

    private static CarrierTraceResult ComputeBackwardCarrier(
        string targetCompId,
        string carrierLid,
        Dictionary<string, List<DataFlowResolvedPath>> pathsByTargetComp,
        Dictionary<string, HashSet<string>> carriedSetByPathId)
    {
        var pathIds = new List<string>();
        var errorPathIds = new List<string>();
        var reachedComps = new List<string>();
        var touchedComps = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var visitedComps = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { targetCompId };
        var queue = new Queue<string>();
        queue.Enqueue(targetCompId);
        while (queue.Count > 0)
        {
            var compId = queue.Dequeue();
            if (!pathsByTargetComp.TryGetValue(compId, out var inPaths)) continue;
            foreach (var p in inPaths)
            {
                if (!carriedSetByPathId.TryGetValue(p.Id, out var carriedSet) || !carriedSet.Contains(carrierLid)) continue;
                pathIds.Add(p.Id);
                if (p.IsErrorOutput) errorPathIds.Add(p.Id);
                reachedComps.Add(p.SourceComponentId);
                touchedComps.Add(p.SourceComponentId);
                touchedComps.Add(p.TargetComponentId);
                if (visitedComps.Add(p.SourceComponentId))
                {
                    queue.Enqueue(p.SourceComponentId);
                }
            }
        }
        return new CarrierTraceResult(
            pathIds.Count == 0 ? [] : pathIds.ToArray(),
            errorPathIds.Count == 0 ? [] : errorPathIds.ToArray(),
            reachedComps.Count == 0 ? [] : reachedComps.ToArray(),
            touchedComps.Count == 0 ? [] : touchedComps.ToArray());
    }

    private static CarrierTraceResult ComputeForwardCarrier(
        string originCompId,
        string carrierLid,
        Dictionary<string, List<DataFlowResolvedPath>> pathsBySourceComp,
        Dictionary<string, HashSet<string>> carriedSetByPathId)
    {
        var pathIds = new List<string>();
        var errorPathIds = new List<string>();
        var reachedComps = new List<string>();
        var touchedComps = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { originCompId };
        var visitedComps = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { originCompId };
        var queue = new Queue<string>();
        queue.Enqueue(originCompId);
        while (queue.Count > 0)
        {
            var compId = queue.Dequeue();
            if (!pathsBySourceComp.TryGetValue(compId, out var outPaths)) continue;
            foreach (var p in outPaths)
            {
                if (!carriedSetByPathId.TryGetValue(p.Id, out var carriedSet) || !carriedSet.Contains(carrierLid)) continue;
                pathIds.Add(p.Id);
                if (p.IsErrorOutput) errorPathIds.Add(p.Id);
                reachedComps.Add(p.TargetComponentId);
                touchedComps.Add(p.SourceComponentId);
                touchedComps.Add(p.TargetComponentId);
                if (visitedComps.Add(p.TargetComponentId))
                {
                    queue.Enqueue(p.TargetComponentId);
                }
            }
        }
        return new CarrierTraceResult(
            pathIds.Count == 0 ? [] : pathIds.ToArray(),
            errorPathIds.Count == 0 ? [] : errorPathIds.ToArray(),
            reachedComps.Count == 0 ? [] : reachedComps.ToArray(),
            touchedComps.ToArray());
    }

    private static DataFlowColumnTrace BuildTrace(
        int selectedIdx,
        string[] allLids,
        ulong[]? upBits,
        ulong[]? downBits,
        ulong[]? backEdgeBits,
        List<(string CompId, string FromLid)> uniqueBackwardEdges,
        CarrierTraceResult[] backwardCarrierByEdgeIdx,
        CarrierTraceResult?[] forwardCarrierByIdx,
        DataFlowLineageHop?[] upstreamOriginHopByIdx,
        string[] formattedTypeByIdx,
        Dictionary<string, LineageNode> lineageNodes,
        Dictionary<string, ComponentMetadata> componentsByKey,
        Dictionary<string, int> compOrder,
        Dictionary<string, DataFlowResolvedPath> pathById,
        Dictionary<string, HashSet<string>> carriedSetByPathId,
        Dictionary<string, List<DerivationLink>> upstreamDerivations,
        Dictionary<string, List<(string LineageId, DataFlowLineageHop Hop)>> componentInputHops,
        Dictionary<string, List<DataFlowDiagnostic>>? diagsByLineageId,
        Dictionary<string, List<DataFlowDiagnostic>>? diagsByPathId)
    {
        var selectedLineageId = allLids[selectedIdx];
        var upstreamIndices = new List<int>();
        var downstreamIndices = new List<int>();
        var allRelatedLineageIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { selectedLineageId };

        if (upBits is not null)
        {
            for (var w = 0; w < upBits.Length; w++)
            {
                var word = upBits[w];
                while (word != 0)
                {
                    var bit = BitOperations.TrailingZeroCount(word);
                    var idx = (w << 6) + bit;
                    upstreamIndices.Add(idx);
                    allRelatedLineageIds.Add(allLids[idx]);
                    word &= word - 1;
                }
            }
        }

        if (downBits is not null)
        {
            for (var w = 0; w < downBits.Length; w++)
            {
                var word = downBits[w];
                while (word != 0)
                {
                    var bit = BitOperations.TrailingZeroCount(word);
                    var idx = (w << 6) + bit;
                    downstreamIndices.Add(idx);
                    allRelatedLineageIds.Add(allLids[idx]);
                    word &= word - 1;
                }
            }
        }

        var highlightedPathIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var errorBranchPathIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var upstreamCompIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var downstreamCompIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var highlightedCompIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        var selectedNode = lineageNodes.GetValueOrDefault(selectedLineageId);
        var selectedOriginCompId = selectedNode?.OriginComponentId;
        if (selectedOriginCompId is not null)
        {
            highlightedCompIds.Add(selectedOriginCompId);
        }

        // Apply memoized backward carrier traces for every unique upstream (compId, fromLid) edge (H-15).
        if (backEdgeBits is not null)
        {
            for (var w = 0; w < backEdgeBits.Length; w++)
            {
                var word = backEdgeBits[w];
                while (word != 0)
                {
                    var bit = BitOperations.TrailingZeroCount(word);
                    var bIdx = (w << 6) + bit;
                    var linkCompId = uniqueBackwardEdges[bIdx].CompId;
                    if (selectedOriginCompId is null || !linkCompId.Equals(selectedOriginCompId, StringComparison.OrdinalIgnoreCase))
                    {
                        upstreamCompIds.Add(linkCompId);
                    }
                    highlightedCompIds.Add(linkCompId);

                    var carrier = backwardCarrierByEdgeIdx[bIdx];
                    foreach (var pid in carrier.PathIds) highlightedPathIds.Add(pid);
                    foreach (var epid in carrier.ErrorPathIds) errorBranchPathIds.Add(epid);
                    foreach (var srcComp in carrier.ReachedCompIds)
                    {
                        if (selectedOriginCompId is null || !srcComp.Equals(selectedOriginCompId, StringComparison.OrdinalIgnoreCase))
                        {
                            upstreamCompIds.Add(srcComp);
                        }
                    }
                    foreach (var tc in carrier.TouchedCompIds) highlightedCompIds.Add(tc);
                    word &= word - 1;
                }
            }
        }

        // Apply memoized forward carrier traces for selected & downstream lineage IDs (H-15).
        var selForward = forwardCarrierByIdx[selectedIdx];
        if (selForward is not null)
        {
            foreach (var pid in selForward.PathIds) highlightedPathIds.Add(pid);
            foreach (var epid in selForward.ErrorPathIds) errorBranchPathIds.Add(epid);
            foreach (var dstComp in selForward.ReachedCompIds) downstreamCompIds.Add(dstComp);
            foreach (var tc in selForward.TouchedCompIds) highlightedCompIds.Add(tc);
        }
        foreach (var dIdx in downstreamIndices)
        {
            var downForward = forwardCarrierByIdx[dIdx];
            if (downForward is null) continue;
            foreach (var pid in downForward.PathIds) highlightedPathIds.Add(pid);
            foreach (var epid in downForward.ErrorPathIds) errorBranchPathIds.Add(epid);
            foreach (var dstComp in downForward.ReachedCompIds) downstreamCompIds.Add(dstComp);
            foreach (var tc in downForward.TouchedCompIds) highlightedCompIds.Add(tc);
            if (lineageNodes.TryGetValue(allLids[dIdx], out var downNode))
            {
                downstreamCompIds.Add(downNode.OriginComponentId);
            }
        }

        // Build ordered, deduplicated hops list using allocation-free HopDedupKey struct.
        var hops = new List<DataFlowLineageHop>(upstreamIndices.Count + downstreamIndices.Count + 4);
        var hopSeen = new HashSet<HopDedupKey>(HopDedupKeyComparer.Instance);
        var hopCompIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        void AddHop(DataFlowLineageHop hop)
        {
            if (hopSeen.Add(new HopDedupKey(hop.ComponentId, hop.LineageId, hop.HopKind, hop.ColumnName, hop.IsErrorBranch)))
            {
                hops.Add(hop);
                hopCompIds.Add(hop.ComponentId);
            }
        }

        // 1. Upstream origin hops (reuse prebuilt immutable DataFlowLineageHop instances)
        foreach (var uIdx in upstreamIndices)
        {
            var prebuilt = upstreamOriginHopByIdx[uIdx];
            if (prebuilt is not null) AddHop(prebuilt);
        }

        // 2. Selected column origin / transform hop
        if (selectedNode is not null && componentsByKey.TryGetValue(selectedNode.OriginComponentId, out var selComp))
        {
            var firstUp = upstreamDerivations.TryGetValue(selectedLineageId, out var selUps) && selUps.Count > 0 ? selUps[0] : null;
            var prevNode = firstUp is not null ? lineageNodes.GetValueOrDefault(firstUp.FromLineageId) : null;
            var selType = formattedTypeByIdx[selectedIdx];
            var prevType = prevNode is not null
                ? DataFlowComponentCatalog.FormatDataType(prevNode.DataType, prevNode.Length, prevNode.Precision, prevNode.Scale)
                : null;
            var renamed = prevNode is not null && !prevNode.Name.Equals(selectedNode.Name, StringComparison.OrdinalIgnoreCase);
            var typeChanged = prevType is not null && !prevType.Equals(selType, StringComparison.OrdinalIgnoreCase);

            var selExpr = selectedNode.Expression ?? firstUp?.Expression;
            var selHopKind = selectedNode.IsErrorColumn
                ? "errorBranch"
                : firstUp is not null
                    ? (typeChanged ? "typeChange" : (!string.IsNullOrWhiteSpace(selExpr) ? "transform" : (renamed ? "rename" : firstUp.HopKind)))
                    : (selComp.Role == DataFlowComponentRole.Source ? "origin" : "transform");

            AddHop(new DataFlowLineageHop(
                ComponentId: selComp.Key,
                ComponentName: selComp.Component.Name,
                ComponentRole: selComp.Role,
                ComponentKind: selComp.Kind,
                HopKind: selHopKind,
                Direction: "selected",
                LineageId: selectedLineageId,
                ColumnName: selectedNode.Name,
                PreviousColumnName: renamed ? prevNode!.Name : null,
                DataType: selType,
                PreviousDataType: typeChanged ? prevType : null,
                Expression: selectedNode.Expression ?? firstUp?.Expression,
                IsErrorBranch: selectedNode.IsErrorColumn,
                ExternalColumnName: selectedNode.ExternalColumnName,
                Note: selectedNode.Note ?? firstUp?.Note));
        }

        // 3. Downstream derived column hops
        foreach (var dIdx in downstreamIndices)
        {
            var downLid = allLids[dIdx];
            if (!lineageNodes.TryGetValue(downLid, out var downNode)) continue;
            if (!componentsByKey.TryGetValue(downNode.OriginComponentId, out var downComp)) continue;
            DerivationLink? firstUp = null;
            if (upstreamDerivations.TryGetValue(downLid, out var downUps))
            {
                foreach (var l in downUps)
                {
                    if (allRelatedLineageIds.Contains(l.FromLineageId))
                    {
                        firstUp = l;
                        break;
                    }
                }
            }
            var prevNode = firstUp is not null ? lineageNodes.GetValueOrDefault(firstUp.FromLineageId) : null;
            var downType = formattedTypeByIdx[dIdx];
            var prevType = prevNode is not null
                ? DataFlowComponentCatalog.FormatDataType(prevNode.DataType, prevNode.Length, prevNode.Precision, prevNode.Scale)
                : null;
            var renamed = prevNode is not null && !prevNode.Name.Equals(downNode.Name, StringComparison.OrdinalIgnoreCase);
            var typeChanged = prevType is not null && !prevType.Equals(downType, StringComparison.OrdinalIgnoreCase);

            var downExpr = downNode.Expression ?? firstUp?.Expression;
            AddHop(new DataFlowLineageHop(
                ComponentId: downComp.Key,
                ComponentName: downComp.Component.Name,
                ComponentRole: downComp.Role,
                ComponentKind: downComp.Kind,
                HopKind: downNode.IsErrorColumn ? "errorBranch" : (typeChanged ? "typeChange" : (!string.IsNullOrWhiteSpace(downExpr) ? "transform" : (renamed ? "rename" : "transform"))),
                Direction: "downstream",
                LineageId: downLid,
                ColumnName: downNode.Name,
                PreviousColumnName: renamed ? prevNode!.Name : null,
                DataType: downType,
                PreviousDataType: typeChanged ? prevType : null,
                Expression: downNode.Expression ?? firstUp?.Expression,
                IsErrorBranch: downNode.IsErrorColumn,
                ExternalColumnName: downNode.ExternalColumnName,
                Note: downNode.Note ?? firstUp?.Note));
        }

        // 4. Input / pass-through / destination hops recorded on components for selected & downstream lineageIds
        void AddRecordedInputHops(string targetLid)
        {
            if (!componentInputHops.TryGetValue(targetLid, out var recorded)) return;
            foreach (var (_, hop) in recorded)
            {
                highlightedCompIds.Add(hop.ComponentId);
                if (selectedOriginCompId is null || !hop.ComponentId.Equals(selectedOriginCompId, StringComparison.OrdinalIgnoreCase))
                {
                    downstreamCompIds.Add(hop.ComponentId);
                }
                AddHop(hop);
            }
        }
        AddRecordedInputHops(selectedLineageId);
        foreach (var dIdx in downstreamIndices)
        {
            AddRecordedInputHops(allLids[dIdx]);
        }

        // Also include pass-through components reached by highlighted paths that didn't explicitly declare an <inputColumn>
        foreach (var pathId in highlightedPathIds)
        {
            if (!pathById.TryGetValue(pathId, out var path)) continue;
            if (!componentsByKey.TryGetValue(path.TargetComponentId, out var targetComp)) continue;
            if (!hopCompIds.Contains(targetComp.Key) && selectedNode is not null)
            {
                var carriedLid = selectedLineageId;
                if (carriedSetByPathId.TryGetValue(path.Id, out var carriedSet))
                {
                    if (!carriedSet.Contains(selectedLineageId))
                    {
                        foreach (var relLid in allRelatedLineageIds)
                        {
                            if (carriedSet.Contains(relLid))
                            {
                                carriedLid = relLid;
                                break;
                            }
                        }
                    }
                }
                var carriedNode = lineageNodes.GetValueOrDefault(carriedLid) ?? selectedNode;
                AddHop(new DataFlowLineageHop(
                    ComponentId: targetComp.Key,
                    ComponentName: targetComp.Component.Name,
                    ComponentRole: targetComp.Role,
                    ComponentKind: targetComp.Kind,
                    HopKind: path.IsErrorOutput ? "errorBranch" : (targetComp.Role == DataFlowComponentRole.Destination ? "destination" : "passthrough"),
                    Direction: upstreamCompIds.Contains(targetComp.Key) ? "upstream" : "downstream",
                    LineageId: carriedLid,
                    ColumnName: carriedNode.Name,
                    PreviousColumnName: null,
                    DataType: DataFlowComponentCatalog.FormatDataType(carriedNode.DataType, carriedNode.Length, carriedNode.Precision, carriedNode.Scale),
                    PreviousDataType: null,
                    Expression: path.ConditionExpression,
                    IsErrorBranch: path.IsErrorOutput,
                    ExternalColumnName: null,
                    Note: path.IsErrorOutput ? $"Routed via {path.SourceOutputName}" : null));
            }
        }

        // Order hops stably by topological pipeline execution order (Source -> Transforms -> Destination).
        if (hops.Count > 1)
        {
            var keyed = new (DataFlowLineageHop Hop, int Order, int Err, int Idx)[hops.Count];
            for (var i = 0; i < hops.Count; i++)
            {
                var h = hops[i];
                keyed[i] = (h, compOrder.GetValueOrDefault(h.ComponentId, int.MaxValue), h.IsErrorBranch ? 1 : 0, i);
            }
            Array.Sort(keyed, static (a, b) =>
            {
                var c = a.Order.CompareTo(b.Order);
                if (c != 0) return c;
                c = a.Err.CompareTo(b.Err);
                return c != 0 ? c : a.Idx.CompareTo(b.Idx);
            });
            for (var i = 0; i < keyed.Length; i++) hops[i] = keyed[i].Hop;
        }

        List<DataFlowDiagnostic> relevantDiags;
        if (diagsByLineageId is null && diagsByPathId is null)
        {
            relevantDiags = [];
        }
        else
        {
            relevantDiags = [];
            var seenDiag = new HashSet<DataFlowDiagnostic>();
            if (diagsByLineageId is not null)
            {
                foreach (var lid in allRelatedLineageIds)
                {
                    if (diagsByLineageId.TryGetValue(lid, out var list))
                    {
                        foreach (var d in list)
                        {
                            if (seenDiag.Add(d)) relevantDiags.Add(d);
                        }
                    }
                }
            }
            if (diagsByPathId is not null)
            {
                foreach (var pid in highlightedPathIds)
                {
                    if (diagsByPathId.TryGetValue(pid, out var list))
                    {
                        foreach (var d in list)
                        {
                            if (seenDiag.Add(d)) relevantDiags.Add(d);
                        }
                    }
                }
            }
        }

        var displayColName = selectedNode?.Name
            ?? relevantDiags.FirstOrDefault(d => !string.IsNullOrWhiteSpace(d.ColumnName))?.ColumnName
            ?? selectedLineageId;
        var displayType = formattedTypeByIdx[selectedIdx];

        return new DataFlowColumnTrace(
            LineageId: selectedLineageId,
            ColumnName: displayColName,
            FormattedType: displayType,
            OriginComponentId: selectedOriginCompId ?? string.Empty,
            OriginComponentName: selectedNode?.OriginComponentName ?? "(unresolved)",
            UpstreamComponentIds: upstreamCompIds.ToList(),
            DownstreamComponentIds: downstreamCompIds.ToList(),
            HighlightedComponentIds: highlightedCompIds.ToList(),
            HighlightedPathIds: highlightedPathIds.ToList(),
            ErrorBranchPathIds: errorBranchPathIds.ToList(),
            HighlightedLineageIds: allRelatedLineageIds.ToList(),
            Hops: hops,
            Diagnostics: relevantDiags);
    }

    private static (string? DataType, int? Length, int? Precision, int? Scale, int? CodePage) ResolveEffectiveType(
        DtsxPipelineColumn target,
        DtsxPipelineColumn? upstream)
    {
        var (tDt, tLen, tPrec, tScale, tCp) = DataFlowComponentCatalog.ResolveColumnTypeFacets(target);
        var (uDt, uLen, uPrec, uScale, uCp) = upstream is not null
            ? DataFlowComponentCatalog.ResolveColumnTypeFacets(upstream)
            : (null, null, null, null, null);
        var hasTargetType = !string.IsNullOrWhiteSpace(tDt);
        var hasUpstreamType = !string.IsNullOrWhiteSpace(uDt);
        if (hasTargetType && hasUpstreamType
            && !tDt!.Trim().Equals(uDt!.Trim(), StringComparison.OrdinalIgnoreCase))
        {
            // Type changed: never leak incompatible upstream dimensions (e.g. wstr(100) Length onto i4).
            return (tDt, tLen, tPrec, tScale, tCp);
        }

        return (
            tDt ?? uDt,
            tLen ?? uLen,
            tPrec ?? uPrec,
            tScale ?? uScale,
            tCp ?? uCp);
    }

    private static (string? DataType, int? Length, int? Precision, int? Scale, int? CodePage) ResolveEffectiveType(
        DtsxPipelineColumn target,
        LineageNode? upstream)
    {
        var (tDt, tLen, tPrec, tScale, tCp) = DataFlowComponentCatalog.ResolveColumnTypeFacets(target);
        var hasTargetType = !string.IsNullOrWhiteSpace(tDt);
        var hasUpstreamType = upstream is not null && !string.IsNullOrWhiteSpace(upstream.DataType);
        if (hasTargetType && hasUpstreamType
            && !tDt!.Trim().Equals(upstream!.DataType!.Trim(), StringComparison.OrdinalIgnoreCase))
        {
            return (tDt, tLen, tPrec, tScale, tCp);
        }

        return (
            tDt ?? upstream?.DataType,
            tLen ?? upstream?.Length,
            tPrec ?? upstream?.Precision,
            tScale ?? upstream?.Scale,
            tCp ?? upstream?.CodePage);
    }

    private static List<string> ExtractColumnExpressionDependencies(
        string? rawExpression,
        string? friendlyExpression,
        Dictionary<string, DtsxPipelineColumn> availableCols,
        DtsxPipelineComponent component,
        List<DataFlowDiagnostic> diagnostics,
        string componentKey,
        string columnName)
    {
        // Authoritative SSIS lineage references live in raw `Expression` (`#{...}` / `#<id>`), skipping string literals.
        if (!string.IsNullOrWhiteSpace(rawExpression))
        {
            var explicitTokens = DataFlowComponentCatalog.ExtractExpressionLineageIds(rawExpression);
            if (explicitTokens.Count > 0)
            {
                return ExtractExplicitLineageRefs(explicitTokens, availableCols, component, diagnostics, componentKey, columnName);
            }
        }

        // Fall back to bracket `[ColumnName]` matching on `FriendlyExpression` (or `Expression` if no `FriendlyExpression`).
        var fallbackExpr = !string.IsNullOrWhiteSpace(friendlyExpression) ? friendlyExpression : rawExpression;
        if (string.IsNullOrWhiteSpace(fallbackExpr)) return [];
        return ExtractExpressionLineageDependencies(fallbackExpr, availableCols, component, diagnostics, componentKey, columnName);
    }

    private static List<string> ExtractExplicitLineageRefs(
        List<string> explicitTokens,
        Dictionary<string, DtsxPipelineColumn> availableCols,
        DtsxPipelineComponent component,
        List<DataFlowDiagnostic> diagnostics,
        string componentKey,
        string columnName)
    {
        var deps = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var raw in explicitTokens)
        {
            if (string.IsNullOrWhiteSpace(raw)) continue;
            if (availableCols.ContainsKey(raw))
            {
                deps.Add(raw);
            }
            else
            {
                diagnostics.Add(new DataFlowDiagnostic(
                    Code: "DANGLING_PROPERTY_LINEAGE_ID",
                    Severity: DataFlowDiagnosticSeverity.Error,
                    Message: $"Expression on '{columnName}' in '{component.Name}' references missing lineageId '{raw}'.",
                    ComponentId: componentKey,
                    LineageId: raw,
                    ColumnName: columnName));
            }
        }
        return deps.ToList();
    }

    private static List<string> ExtractExpressionLineageDependencies(
        string expression,
        Dictionary<string, DtsxPipelineColumn> availableCols,
        DtsxPipelineComponent component,
        List<DataFlowDiagnostic> diagnostics,
        string componentKey,
        string columnName)
    {
        var deps = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        // 1. Match #{Package\...\Columns[Name]} or #123 lineage references outside string literals
        var explicitTokens = DataFlowComponentCatalog.ExtractExpressionLineageIds(expression);
        if (explicitTokens.Count > 0)
        {
            foreach (var dep in ExtractExplicitLineageRefs(explicitTokens, availableCols, component, diagnostics, componentKey, columnName))
            {
                deps.Add(dep);
            }
            return deps.ToList();
        }

        // 2. Match [ColumnName] references in FriendlyExpression outside string literals (ignoring @[User::Var] variables)
        foreach (var colRef in DataFlowComponentCatalog.ExtractFriendlyExpressionColumnNames(expression))
        {
            // Resolve against arriving columns by Name or CachedName
            foreach (var (lid, col) in availableCols)
            {
                if (col.Name.Equals(colRef, StringComparison.OrdinalIgnoreCase)
                    || string.Equals(col.CachedName, colRef, StringComparison.OrdinalIgnoreCase))
                {
                    deps.Add(lid);
                }
            }
        }

        return deps.ToList();
    }

    private static string NormalizeLineagePropertyRef(string value)
    {
        var trimmed = value.Trim();
        if (trimmed.StartsWith("#{", StringComparison.Ordinal) && trimmed.EndsWith("}", StringComparison.Ordinal) && trimmed.Length > 3)
            return trimmed[2..^1].Trim();
        if (trimmed.StartsWith("#", StringComparison.Ordinal) && trimmed.Length > 1)
            return trimmed[1..].Trim();
        return trimmed;
    }

    private static Dictionary<string, DtsxPipelineColumn> IndexExternalColumns(List<DtsxPipelineColumn> externalCols)
    {
        var map = new Dictionary<string, DtsxPipelineColumn>(StringComparer.OrdinalIgnoreCase);
        foreach (var col in externalCols)
        {
            if (!string.IsNullOrWhiteSpace(col.RefId)) map.TryAdd(col.RefId, col);
            if (!string.IsNullOrWhiteSpace(col.Id)) map.TryAdd(col.Id, col);
        }
        return map;
    }

    private static string FormatAggregateType(string raw) => raw switch
    {
        "0" => "Group By",
        "1" => "Count",
        "2" => "Count All",
        "3" => "Count Distinct",
        "4" => "Sum",
        "5" => "Average",
        "6" => "Minimum",
        "7" => "Maximum",
        _ => raw,
    };
}
