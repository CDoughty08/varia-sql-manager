using System.Text.RegularExpressions;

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
/// </summary>
public static partial class DataFlowLineageEngine
{
    [GeneratedRegex(@"\[([^\]]+)\]")]
    private static partial Regex BracketColumnInExpressionRegex();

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

                        var upstreamType = upCol is not null
                            ? DataFlowComponentCatalog.FormatDataType(upCol.DataType, upCol.Length, upCol.Precision, upCol.Scale)
                            : DataFlowComponentCatalog.FormatDataType(inCol.DataType, inCol.Length, inCol.Precision, inCol.Scale);
                        var targetTypeCol = extCol ?? inCol;
                        var (effDt, effLen, effPrec, effScale, _) = ResolveEffectiveType(targetTypeCol, upCol);
                        var currentType = DataFlowComponentCatalog.FormatDataType(effDt, effLen, effPrec, effScale);
                        var typeChanged = !string.IsNullOrWhiteSpace(upstreamType) && !upstreamType.Equals(currentType, StringComparison.OrdinalIgnoreCase);

                        // Detect narrowing truncation warning (e.g. wstr(200) -> wstr(50))
                        if (upCol is not null && targetTypeCol.Length is > 0 && upCol.Length is > 0 && targetTypeCol.Length.Value < upCol.Length.Value)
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
                        if (!string.IsNullOrWhiteSpace(srcPropRaw))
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

                        // Lookup enriched column -> link from Lookup join key inputs
                        if (compMeta.Kind == "Lookup" && !output.IsErrorOut)
                        {
                            var copyRef = DataFlowComponentCatalog.GetElementPropertyValue(outCol.UnknownElements, "CopyFromReferenceColumn");
                            var joinKeys = comp.Inputs
                                .SelectMany(i => i.InputColumns)
                                .Where(ic => !string.IsNullOrWhiteSpace(ic.LineageId)
                                    && !string.IsNullOrWhiteSpace(DataFlowComponentCatalog.GetElementPropertyValue(ic.UnknownElements, "JoinToReferenceColumn")))
                                .Select(ic => ic.LineageId!.Trim())
                                .Distinct(StringComparer.OrdinalIgnoreCase)
                                .ToList();
                            if (joinKeys.Count == 0)
                            {
                                joinKeys = comp.Inputs
                                    .SelectMany(i => i.InputColumns)
                                    .Where(ic => !string.IsNullOrWhiteSpace(ic.LineageId))
                                    .Select(ic => ic.LineageId!.Trim())
                                    .Distinct(StringComparer.OrdinalIgnoreCase)
                                    .ToList();
                            }
                            foreach (var jk in joinKeys)
                            {
                                derivationLinks.Add(new DerivationLink(
                                    jk,
                                    outLid,
                                    compMeta.Key,
                                    "transform",
                                    null,
                                    string.IsNullOrWhiteSpace(copyRef) ? "Lookup enrichment" : $"Lookup -> {copyRef.Trim()}"));
                            }
                        }

                        // Script Component output column -> link from read inputColumns when transform
                        if (compMeta.Kind == "ScriptComponent" && compMeta.Role == DataFlowComponentRole.Transform && !output.IsErrorOut)
                        {
                            var scriptInputs = comp.Inputs
                                .SelectMany(i => i.InputColumns)
                                .Where(ic => !string.IsNullOrWhiteSpace(ic.LineageId))
                                .Select(ic => ic.LineageId!.Trim())
                                .Distinct(StringComparer.OrdinalIgnoreCase)
                                .ToList();
                            foreach (var si in scriptInputs)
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
            // 7. Index derivation graph (upstream & downstream edges between lineageIds) and precompute full traces for every lineageId!
            var upstreamDerivations = new Dictionary<string, List<DerivationLink>>(StringComparer.OrdinalIgnoreCase);
            var downstreamDerivations = new Dictionary<string, List<DerivationLink>>(StringComparer.OrdinalIgnoreCase);
            foreach (var link in derivationLinks)
            {
                if (!upstreamDerivations.TryGetValue(link.ToLineageId, out var uList))
                    upstreamDerivations[link.ToLineageId] = uList = [];
                uList.Add(link);

                if (!downstreamDerivations.TryGetValue(link.FromLineageId, out var dList))
                    downstreamDerivations[link.FromLineageId] = dList = [];
                dList.Add(link);
            }

            // Collect all known lineageIds (including broken ones referenced on inputColumns so clicking them shows diagnostics!).
            var allLineageIds = new HashSet<string>(lineageNodes.Keys, StringComparer.OrdinalIgnoreCase);
            foreach (var cols in componentColumns.Values)
            {
                foreach (var col in cols) allLineageIds.Add(col.LineageId);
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

            foreach (var lid in allLineageIds)
            {
                traces[lid] = BuildTrace(
                    lid,
                    lineageNodes,
                    componentsByKey,
                    compOrder,
                    pathById,
                    carriedSetByPathId,
                    pathsBySourceComp,
                    pathsByTargetComp,
                    upstreamDerivations,
                    downstreamDerivations,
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

    private static DataFlowColumnTrace BuildTrace(
        string selectedLineageId,
        Dictionary<string, LineageNode> lineageNodes,
        Dictionary<string, ComponentMetadata> componentsByKey,
        Dictionary<string, int> compOrder,
        Dictionary<string, DataFlowResolvedPath> pathById,
        Dictionary<string, HashSet<string>> carriedSetByPathId,
        Dictionary<string, List<DataFlowResolvedPath>> pathsBySourceComp,
        Dictionary<string, List<DataFlowResolvedPath>> pathsByTargetComp,
        Dictionary<string, List<DerivationLink>> upstreamDerivations,
        Dictionary<string, List<DerivationLink>> downstreamDerivations,
        Dictionary<string, List<(string LineageId, DataFlowLineageHop Hop)>> componentInputHops,
        Dictionary<string, List<DataFlowDiagnostic>>? diagsByLineageId,
        Dictionary<string, List<DataFlowDiagnostic>>? diagsByPathId)
    {
        var upstreamLineageIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var downstreamLineageIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var allRelatedLineageIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { selectedLineageId };

        // Walk derivation edges upstream (BFS with visited set so cycles terminate safely).
        var upQueue = new Queue<string>();
        upQueue.Enqueue(selectedLineageId);
        while (upQueue.Count > 0)
        {
            var cur = upQueue.Dequeue();
            if (upstreamDerivations.TryGetValue(cur, out var links))
            {
                foreach (var link in links)
                {
                    if (upstreamLineageIds.Add(link.FromLineageId))
                    {
                        allRelatedLineageIds.Add(link.FromLineageId);
                        upQueue.Enqueue(link.FromLineageId);
                    }
                }
            }
        }

        // Walk derivation edges downstream (BFS with visited set).
        var downQueue = new Queue<string>();
        downQueue.Enqueue(selectedLineageId);
        while (downQueue.Count > 0)
        {
            var cur = downQueue.Dequeue();
            if (downstreamDerivations.TryGetValue(cur, out var links))
            {
                foreach (var link in links)
                {
                    if (downstreamLineageIds.Add(link.ToLineageId))
                    {
                        allRelatedLineageIds.Add(link.ToLineageId);
                        downQueue.Enqueue(link.ToLineageId);
                    }
                }
            }
        }

        // Collect all highlighted paths & components for the related lineage IDs!
        // Specifically:
        // - For every upstream lineageId, highlight paths carrying it up to the component that consumed/derived from it.
        // - For selectedLineageId & downstream lineageIds, highlight all paths carrying them forward.
        var highlightedPathIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var errorBranchPathIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var upstreamCompIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var downstreamCompIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var highlightedCompIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        var selectedNode = lineageNodes.GetValueOrDefault(selectedLineageId);
        if (selectedNode is not null)
        {
            highlightedCompIds.Add(selectedNode.OriginComponentId);
        }

        // Trace path hops carrying any upstream lineageId backward from derivation targets to origins.
        void TraceCarrierBackward(string targetCompId, string carrierLid)
        {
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
                    highlightedPathIds.Add(p.Id);
                    if (p.IsErrorOutput) errorBranchPathIds.Add(p.Id);
                    if (selectedNode is null || !p.SourceComponentId.Equals(selectedNode.OriginComponentId, StringComparison.OrdinalIgnoreCase))
                    {
                        upstreamCompIds.Add(p.SourceComponentId);
                    }
                    highlightedCompIds.Add(p.SourceComponentId);
                    highlightedCompIds.Add(p.TargetComponentId);
                    if (visitedComps.Add(p.SourceComponentId))
                    {
                        queue.Enqueue(p.SourceComponentId);
                    }
                }
            }
        }

        // Trace path hops carrying selected or downstream lineageIds forward from their origin components.
        void TraceCarrierForward(string originCompId, string carrierLid, bool isSelected)
        {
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
                    highlightedPathIds.Add(p.Id);
                    if (p.IsErrorOutput) errorBranchPathIds.Add(p.Id);
                    downstreamCompIds.Add(p.TargetComponentId);
                    highlightedCompIds.Add(p.SourceComponentId);
                    highlightedCompIds.Add(p.TargetComponentId);
                    if (visitedComps.Add(p.TargetComponentId))
                    {
                        queue.Enqueue(p.TargetComponentId);
                    }
                }
            }
            if (!isSelected) downstreamCompIds.Add(originCompId);
            highlightedCompIds.Add(originCompId);
        }

        // Walk backward for every upstream derivation link.
        foreach (var lid in allRelatedLineageIds)
        {
            if (upstreamDerivations.TryGetValue(lid, out var links))
            {
                foreach (var link in links)
                {
                    if (lid.Equals(selectedLineageId, StringComparison.OrdinalIgnoreCase) || upstreamLineageIds.Contains(lid))
                    {
                        if (selectedNode is null || !link.ComponentId.Equals(selectedNode.OriginComponentId, StringComparison.OrdinalIgnoreCase))
                        {
                            upstreamCompIds.Add(link.ComponentId);
                        }
                        highlightedCompIds.Add(link.ComponentId);
                        TraceCarrierBackward(link.ComponentId, link.FromLineageId);
                    }
                }
            }
        }

        // Walk forward for selected & downstream lineage IDs.
        if (selectedNode is not null)
        {
            TraceCarrierForward(selectedNode.OriginComponentId, selectedLineageId, isSelected: true);
        }
        foreach (var downLid in downstreamLineageIds)
        {
            if (lineageNodes.TryGetValue(downLid, out var downNode))
            {
                TraceCarrierForward(downNode.OriginComponentId, downLid, isSelected: false);
            }
        }

        // Build ordered, deduplicated hops list.
        var hops = new List<DataFlowLineageHop>();
        var hopSeen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var hopCompIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        void AddHop(DataFlowLineageHop hop)
        {
            var dedupKey = $"{hop.ComponentId}|{hop.LineageId}|{hop.HopKind}|{hop.ColumnName}|{hop.IsErrorBranch}";
            if (hopSeen.Add(dedupKey))
            {
                hops.Add(hop);
                hopCompIds.Add(hop.ComponentId);
            }
        }

        // 1. Upstream origin hops
        foreach (var upLid in upstreamLineageIds)
        {
            if (!lineageNodes.TryGetValue(upLid, out var upNode)) continue;
            if (!componentsByKey.TryGetValue(upNode.OriginComponentId, out var upComp)) continue;
            AddHop(new DataFlowLineageHop(
                ComponentId: upComp.Key,
                ComponentName: upComp.Component.Name,
                ComponentRole: upComp.Role,
                ComponentKind: upComp.Kind,
                HopKind: upNode.IsErrorColumn ? "errorBranch" : (upComp.Role == DataFlowComponentRole.Source ? "origin" : "transform"),
                Direction: "upstream",
                LineageId: upLid,
                ColumnName: upNode.Name,
                PreviousColumnName: null,
                DataType: DataFlowComponentCatalog.FormatDataType(upNode.DataType, upNode.Length, upNode.Precision, upNode.Scale),
                PreviousDataType: null,
                Expression: upNode.Expression,
                IsErrorBranch: upNode.IsErrorColumn,
                ExternalColumnName: upNode.ExternalColumnName,
                Note: upNode.Note));
        }

        // 2. Selected column origin / transform hop
        if (selectedNode is not null && componentsByKey.TryGetValue(selectedNode.OriginComponentId, out var selComp))
        {
            var firstUp = upstreamDerivations.GetValueOrDefault(selectedLineageId)?.FirstOrDefault();
            var prevNode = firstUp is not null ? lineageNodes.GetValueOrDefault(firstUp.FromLineageId) : null;
            var selType = DataFlowComponentCatalog.FormatDataType(selectedNode.DataType, selectedNode.Length, selectedNode.Precision, selectedNode.Scale);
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
        foreach (var downLid in downstreamLineageIds)
        {
            if (!lineageNodes.TryGetValue(downLid, out var downNode)) continue;
            if (!componentsByKey.TryGetValue(downNode.OriginComponentId, out var downComp)) continue;
            var firstUp = upstreamDerivations.GetValueOrDefault(downLid)?.FirstOrDefault(l => allRelatedLineageIds.Contains(l.FromLineageId));
            var prevNode = firstUp is not null ? lineageNodes.GetValueOrDefault(firstUp.FromLineageId) : null;
            var downType = DataFlowComponentCatalog.FormatDataType(downNode.DataType, downNode.Length, downNode.Precision, downNode.Scale);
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
        foreach (var lid in new[] { selectedLineageId }.Concat(downstreamLineageIds))
        {
            if (!componentInputHops.TryGetValue(lid, out var recorded)) continue;
            foreach (var (_, hop) in recorded)
            {
                highlightedCompIds.Add(hop.ComponentId);
                if (selectedNode is null || !hop.ComponentId.Equals(selectedNode.OriginComponentId, StringComparison.OrdinalIgnoreCase))
                {
                    downstreamCompIds.Add(hop.ComponentId);
                }
                AddHop(hop);
            }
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
        hops = hops
            .Select((h, idx) => (Hop: h, Order: compOrder.GetValueOrDefault(h.ComponentId, int.MaxValue), Err: h.IsErrorBranch ? 1 : 0, Idx: idx))
            .OrderBy(x => x.Order)
            .ThenBy(x => x.Err)
            .ThenBy(x => x.Idx)
            .Select(x => x.Hop)
            .ToList();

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
        var displayType = selectedNode is not null
            ? DataFlowComponentCatalog.FormatDataType(selectedNode.DataType, selectedNode.Length, selectedNode.Precision, selectedNode.Scale)
            : "unknown";

        return new DataFlowColumnTrace(
            LineageId: selectedLineageId,
            ColumnName: displayColName,
            FormattedType: displayType,
            OriginComponentId: selectedNode?.OriginComponentId ?? string.Empty,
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
        var hasTargetType = !string.IsNullOrWhiteSpace(target.DataType);
        var hasUpstreamType = upstream is not null && !string.IsNullOrWhiteSpace(upstream.DataType);
        if (hasTargetType && hasUpstreamType
            && !target.DataType!.Trim().Equals(upstream!.DataType!.Trim(), StringComparison.OrdinalIgnoreCase))
        {
            // Type changed: never leak incompatible upstream dimensions (e.g. wstr(100) Length onto i4).
            return (target.DataType, target.Length, target.Precision, target.Scale, target.CodePage);
        }

        return (
            target.DataType ?? upstream?.DataType,
            target.Length ?? upstream?.Length,
            target.Precision ?? upstream?.Precision,
            target.Scale ?? upstream?.Scale,
            target.CodePage ?? upstream?.CodePage);
    }

    private static (string? DataType, int? Length, int? Precision, int? Scale, int? CodePage) ResolveEffectiveType(
        DtsxPipelineColumn target,
        LineageNode? upstream)
    {
        var hasTargetType = !string.IsNullOrWhiteSpace(target.DataType);
        var hasUpstreamType = upstream is not null && !string.IsNullOrWhiteSpace(upstream.DataType);
        if (hasTargetType && hasUpstreamType
            && !target.DataType!.Trim().Equals(upstream!.DataType!.Trim(), StringComparison.OrdinalIgnoreCase))
        {
            return (target.DataType, target.Length, target.Precision, target.Scale, target.CodePage);
        }

        return (
            target.DataType ?? upstream?.DataType,
            target.Length ?? upstream?.Length,
            target.Precision ?? upstream?.Precision,
            target.Scale ?? upstream?.Scale,
            target.CodePage ?? upstream?.CodePage);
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

        // 2. Match [ColumnName] references in FriendlyExpression (ignoring @[User::Var] / @[$Project::Param] variables)
        foreach (Match match in BracketColumnInExpressionRegex().Matches(expression))
        {
            if (match.Index > 0 && expression[match.Index - 1] == '@') continue;
            var colRef = match.Groups[1].Value.Trim();
            if (string.IsNullOrWhiteSpace(colRef)) continue;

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
