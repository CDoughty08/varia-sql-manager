using System.Globalization;
using Varia.Ssis.Core;
using Varia.Ssis.Core.DataFlow;
using Varia.Ssis.Core.Expressions;
using Varia.Ssis.Core.Scripts;
using Varia.Ssis.Engine.DataFlow.Destinations;
using Varia.Ssis.Engine.DataFlow.Sources;
using Varia.Ssis.Engine.DataFlow.Transforms;
using Varia.Ssis.Engine.Tasks;

namespace Varia.Ssis.Engine.DataFlow;

/// <summary>
/// Vectorized columnar SSIS Data Flow pipeline executor:
/// builds a topological DAG of component operators linked by bounded <see cref="PipelineChannel"/>s,
/// attaches native in-process <see cref="DataViewerChannelTap"/>s with zero XML/COM splicing,
/// provisions an ephemeral AES-256-GCM <see cref="EncryptedSpillStore"/> per run, and executes
/// all pipeline stages concurrently with fail-fast cancellation and guaranteed cleanup.
/// </summary>
public sealed class PipelineExecutor
{
    private const long MinAdaptiveSpillMemoryBudgetBytes = 64L * 1024 * 1024;  // 64 MiB floor
    // Keep default RAM budget strictly <= half of SpillDiskQuota.DefaultMaxBytes (256 MiB) so first spill run fits cleanly.
    private const long MaxAdaptiveSpillMemoryBudgetBytes = 128L * 1024 * 1024; // 128 MiB cap

    public static long ComputeDefaultSpillMemoryBudgetBytes()
    {
        var totalAvailable = GC.GetGCMemoryInfo().TotalAvailableMemoryBytes;
        if (totalAvailable <= 0) return MinAdaptiveSpillMemoryBudgetBytes;
        return Math.Clamp(totalAvailable / 8, MinAdaptiveSpillMemoryBudgetBytes, MaxAdaptiveSpillMemoryBudgetBytes);
    }

    private sealed class ComponentNode
    {
        public required int Index { get; init; }
        public required DtsxPipelineComponent Component { get; init; }
        public required string Key { get; init; }
        public required string Kind { get; init; }
        public required DataFlowComponentRole Role { get; init; }
        public required IPipelineOperator Operator { get; init; }
        public List<ConnectedInput> ConnectedInputs { get; } = [];
        public List<ConnectedOutput> ConnectedOutputs { get; } = [];
        public Dictionary<string, PipelineSchema> OutputSchemas { get; } = new(StringComparer.OrdinalIgnoreCase);
    }

    public async Task<long> ExecuteAsync(
        DtsxDataFlowPipeline pipeline,
        SsisTaskExecutionContext taskContext,
        CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(pipeline);
        ArgumentNullException.ThrowIfNull(taskContext);
        Varia.Ssis.Core.Expressions.SsisCodePages.EnsureRegistered();

        if (pipeline.Components.Count == 0)
        {
            return 0;
        }

        var options = taskContext.RuntimeState.Options;
        var telemetry = taskContext.RuntimeState.Telemetry;
        var runId = options.RunId ?? taskContext.RuntimeState.ExecutionInstanceGuid;

        // 1. Resolve component operators and endpoint indices
        var nodes = new List<ComponentNode>(pipeline.Components.Count);
        var outputOwners = new Dictionary<string, (ComponentNode Node, DtsxComponentOutput Output)>(StringComparer.OrdinalIgnoreCase);
        var inputOwners = new Dictionary<string, (ComponentNode Node, DtsxComponentInput Input)>(StringComparer.OrdinalIgnoreCase);

        for (var i = 0; i < pipeline.Components.Count; i++)
        {
            var comp = pipeline.Components[i];
            var (kind, role, op) = ResolveOperator(comp);
            var key = !string.IsNullOrWhiteSpace(comp.RefId) ? comp.RefId
                : !string.IsNullOrWhiteSpace(comp.Id) ? comp.Id
                : comp.Name;

            var node = new ComponentNode
            {
                Index = i,
                Component = comp,
                Key = key,
                Kind = kind,
                Role = role,
                Operator = op,
            };
            nodes.Add(node);

            foreach (var output in comp.Outputs)
            {
                RegisterEndpoint(outputOwners, output.RefId, (node, output));
                RegisterEndpoint(outputOwners, output.Id, (node, output));
                RegisterEndpoint(outputOwners, $"{key}.{output.Name}", (node, output));
            }
            foreach (var input in comp.Inputs)
            {
                RegisterEndpoint(inputOwners, input.RefId, (node, input));
                RegisterEndpoint(inputOwners, input.Id, (node, input));
                RegisterEndpoint(inputOwners, $"{key}.{input.Name}", (node, input));
            }
        }

        // 2. Resolve paths and verify DAG acyclicity via Kahn's topological sort
        var resolvedPaths = new List<(DtsxPipelinePath Path, ComponentNode SrcNode, DtsxComponentOutput SrcOut, ComponentNode DstNode, DtsxComponentInput DstIn)>();
        var inDegree = new int[nodes.Count];
        var outgoingEdges = new List<int>[nodes.Count];
        var incomingEdges = new List<int>[nodes.Count];
        for (var i = 0; i < nodes.Count; i++)
        {
            outgoingEdges[i] = [];
            incomingEdges[i] = [];
        }

        foreach (var path in pipeline.Paths)
        {
            if (string.IsNullOrWhiteSpace(path.StartId) || string.IsNullOrWhiteSpace(path.EndId)) continue;
            if (!outputOwners.TryGetValue(path.StartId.Trim(), out var src)) continue;
            if (!inputOwners.TryGetValue(path.EndId.Trim(), out var dst)) continue;

            // Tier B exposes one input row at a time. Reject extra paths before any producer can fill an unread channel.
            if (inDegree[dst.Node.Index] > 0 && dst.Node.Operator is ScriptTransformOperator or ScriptDestinationOperator)
                throw new SsisEngineException(SsisEngineErrorCodes.DataFlowFailed,
                    $"Script Component '{dst.Node.Component.Name}' supports only one connected input on Local .NET.");

            resolvedPaths.Add((path, src.Node, src.Output, dst.Node, dst.Input));
            outgoingEdges[src.Node.Index].Add(dst.Node.Index);
            incomingEdges[dst.Node.Index].Add(src.Node.Index);
            inDegree[dst.Node.Index]++;
        }

        var topoOrder = ComputeTopologicalOrder(nodes, inDegree, outgoingEdges);
        var channels = PlanChannels(outgoingEdges, incomingEdges, nodes.Select(node => node.Operator));

        // 3. Propagate effective output schemas in topological order
        var incomingByInput = new Dictionary<DtsxComponentInput, List<(ComponentNode SrcNode, DtsxComponentOutput SrcOut)>>();
        foreach (var edge in resolvedPaths)
        {
            if (!incomingByInput.TryGetValue(edge.DstIn, out var list))
            {
                list = [];
                incomingByInput[edge.DstIn] = list;
            }
            list.Add((edge.SrcNode, edge.SrcOut));
        }

        var nextSyntheticLineageId = ComputeNextSyntheticLineageStart(pipeline);
        foreach (var node in topoOrder)
        {
            ComputeNodeOutputSchemas(node, incomingByInput, ref nextSyntheticLineageId);
        }

        // 4. Provision Data Viewer sessions and spill store
        var ownsViewerController = options.DataViewerController is null;
        var viewerController = options.DataViewerController ?? new NativeDataViewerController();
        var activeViewerSessions = new List<NativeDataViewerSession>();

        using var spillStore = new EncryptedSpillStore(options.SpillDiskQuotaBytes);
        using var pipelineCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);

        try
        {
            var viewerSpecs = options.DataViewerSpecs ?? [];
            var tapsByPathIndex = new Dictionary<int, List<DataViewerChannelTap>>();

            foreach (var spec in viewerSpecs)
            {
                if (!string.IsNullOrWhiteSpace(spec.TaskId)
                    && !MatchesTaskId(spec.TaskId, taskContext.Executable))
                {
                    continue;
                }

                for (var pIdx = 0; pIdx < resolvedPaths.Count; pIdx++)
                {
                    var rp = resolvedPaths[pIdx];
                    if (MatchesPathSpec(spec, rp.Path))
                    {
                        var session = viewerController.GetOrRegister(
                            runId,
                            spec,
                            pipelineCts.Token,
                            env => telemetry.EmitDataViewerEvent(env),
                            sensitiveBufferZeroHook: options.DataViewerSensitiveBufferZeroHook);
                        activeViewerSessions.Add(session);
                        if (!tapsByPathIndex.TryGetValue(pIdx, out var tapList))
                        {
                            tapList = [];
                            tapsByPathIndex[pIdx] = tapList;
                        }
                        tapList.Add(new DataViewerChannelTap(session));
                        break;
                    }
                }
            }

            // 5. Wire bounded PipelineChannels for every resolved path
            for (var pIdx = 0; pIdx < resolvedPaths.Count; pIdx++)
            {
                var (path, srcNode, srcOut, dstNode, dstIn) = resolvedPaths[pIdx];
                var outKey = PipelineOperatorContext.ResolveOutputKey(srcOut);
                var schema = srcNode.OutputSchemas.TryGetValue(outKey, out var s) ? s : PipelineSchema.Empty;
                var pathId = !string.IsNullOrWhiteSpace(path.RefId) ? path.RefId
                    : !string.IsNullOrWhiteSpace(path.Id) ? path.Id
                    : path.Name;

                tapsByPathIndex.TryGetValue(pIdx, out var taps);
                var channel = new PipelineChannel(
                    pathId: pathId,
                    pathName: string.IsNullOrWhiteSpace(path.Name) ? $"{srcNode.Component.Name} -> {dstNode.Component.Name}" : path.Name,
                    sourceComponentName: srcNode.Component.Name,
                    destComponentName: dstNode.Component.Name,
                    schema: schema,
                    telemetry: telemetry,
                    taps: taps,
                    unbounded: channels.NeedsDecoupling(srcNode.Index, dstNode.Index, dstNode.Operator));

                srcNode.ConnectedOutputs.Add(new ConnectedOutput(srcOut, channel));
                dstNode.ConnectedInputs.Add(new ConnectedInput(dstIn, channel));
            }

            // Order each node's ConnectedInputs to match XML declaration order of Component.Inputs
            foreach (var node in nodes)
            {
                if (node.ConnectedInputs.Count > 1)
                {
                    var orderMap = new Dictionary<DtsxComponentInput, int>();
                    for (var i = 0; i < node.Component.Inputs.Count; i++) orderMap[node.Component.Inputs[i]] = i;
                    node.ConnectedInputs.Sort((a, b) =>
                        (orderMap.TryGetValue(a.Input, out var ai) ? ai : int.MaxValue)
                        .CompareTo(orderMap.TryGetValue(b.Input, out var bi) ? bi : int.MaxValue));
                }
            }

            var defaultMaxRows = pipeline.DefaultBufferMaxRows ?? PipelineBatch.DefaultBufferMaxRows;
            var defaultBufSize = pipeline.DefaultBufferSize ?? PipelineBatch.DefaultBufferSize;
            var spillMemBudget = options.SpillMemoryBudgetBytes ?? ComputeDefaultSpillMemoryBudgetBytes();

            // 6. Execute all component operators concurrently
            Exception? firstError = null;
            var errorGate = new object();
            var componentRows = new long[nodes.Count];

            var tasks = new Task[nodes.Count];
            for (var i = 0; i < nodes.Count; i++)
            {
                var node = nodes[i];
                var opCtx = new PipelineOperatorContext
                {
                    Component = node.Component,
                    TaskContext = taskContext,
                    Pipeline = pipeline,
                    SpillStore = spillStore,
                    DefaultBufferMaxRows = defaultMaxRows,
                    DefaultBufferSize = defaultBufSize,
                    SpillMemoryBudgetBytes = spillMemBudget,
                    Inputs = node.ConnectedInputs,
                    Outputs = node.ConnectedOutputs,
                    OutputSchemasByKey = node.OutputSchemas,
                };

                tasks[i] = Task.Run(async () =>
                {
                    var compStart = telemetry.ElapsedMs;
                    var compStatus = "succeeded";
                    long rows = 0;
                    try
                    {
                        rows = await node.Operator.ExecuteAsync(opCtx, pipelineCts.Token).ConfigureAwait(false);
                        componentRows[node.Index] = rows;
                        foreach (var co in node.ConnectedOutputs)
                        {
                            co.Channel.Complete();
                        }
                    }
                    catch (OperationCanceledException oce) when (pipelineCts.IsCancellationRequested)
                    {
                        compStatus = "cancelled";
                        foreach (var s in activeViewerSessions) s.Release();
                        foreach (var co in node.ConnectedOutputs) co.Channel.Complete(oce, cancelled: true);
                        throw;
                    }
                    catch (Exception ex)
                    {
                        compStatus = "failed";
                        // A provider or script can cancel its own operation while the run is still active.
                        // Fail the task and wake sibling producers that have no reader left.
                        var failure = ex is OperationCanceledException
                            ? new SsisEngineException(SsisEngineErrorCodes.DataFlowFailed,
                                $"Data Flow component '{node.Component.Name}' canceled its operation.", ex)
                            : ex;
                        lock (errorGate)
                        {
                            firstError ??= failure;
                        }
                        // Unblock paused Data Viewers and fail-fast downstream/upstream stages cleanly.
                        foreach (var s in activeViewerSessions) s.Release();
                        try { pipelineCts.Cancel(); } catch { }
                        foreach (var co in node.ConnectedOutputs) co.Channel.Complete(failure);
                        throw;
                    }
                    finally
                    {
                        var compEnd = telemetry.ElapsedMs;
                        telemetry.RecordSpan(
                            nodeId: node.Key,
                            parentNodeId: taskContext.NodeId,
                            executableId: node.Component.Id,
                            executableName: node.Component.Name,
                            executablePath: node.Component.RefId,
                            kind: $"Component:{node.Kind}",
                            status: compStatus,
                            startedAtMs: compStart,
                            endedAtMs: compEnd,
                            rowsProcessed: rows);
                    }
                }, CancellationToken.None);
            }

            try
            {
                await Task.WhenAll(tasks).ConfigureAwait(false);
            }
            catch
            {
                if (firstError is not null)
                {
                    System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(firstError).Throw();
                }
                cancellationToken.ThrowIfCancellationRequested();
                throw;
            }
            finally
            {
                foreach (var s in activeViewerSessions) s.ReportRelease();

                // Under the task's own name, so its log group shows what moved along each path, also when it stopped early.
                foreach (var output in nodes.SelectMany(node => node.ConnectedOutputs))
                {
                    var moved = output.Channel.TotalRows;
                    telemetry.EmitLog(
                        "rows",
                        taskContext.Executable.ObjectName,
                        string.Create(
                            CultureInfo.InvariantCulture,
                            $"{output.Channel.SourceComponentName} to {output.Channel.DestComponentName}: {moved:N0} {(moved == 1 ? "row" : "rows")}"),
                        rows: moved,
                        hostOrigin: taskContext.LocalHostOrigin);
                }
            }

            // Return sum of destination rows (or max rows across components if pipeline has no destination).
            long destRows = 0;
            var hasDest = false;
            for (var i = 0; i < nodes.Count; i++)
            {
                if (nodes[i].Role == DataFlowComponentRole.Destination)
                {
                    hasDest = true;
                    destRows += componentRows[i];
                }
            }
            return hasDest ? destRows : (componentRows.Length > 0 ? componentRows.Max() : 0);
        }
        finally
        {
            if (ownsViewerController)
            {
                foreach (var session in activeViewerSessions)
                {
                    try { session.Dispose(); } catch { }
                }
                viewerController.Dispose();
            }
        }
    }

    internal readonly record struct ChannelPlan(bool[] FromFanOut, bool[] ToFanIn, bool[] FromProvider, List<int>[] Incoming)
    {
        public bool NeedsDecoupling(int source, int destination, IPipelineOperator consumer)
        {
            // A shared producer can block on one branch while the merge waits on the other.
            if (FromFanOut[source] && ToFanIn[destination]) return true;
            // Independent producers can wait for capacity when every input is consumed.
            // Preserve the prior behavior for extra paths a single-input operator never reads.
            var inputs = Incoming[destination].Count;
            // Even distinct connection managers can share a single-slot pool. A producer must
            // be able to finish and release its lease while a sibling waits to open its reader.
            if (inputs > 1 && FromProvider[source]) return true;
            return inputs > 1 && consumer is not UnionAllOperator
                && !(inputs == 2 && consumer is (MergeOperator or MergeJoinOperator));
        }
    }

    internal static ChannelPlan PlanChannels(List<int>[] outgoing, List<int>[] incoming, IEnumerable<IPipelineOperator> operators)
    {
        var nodeCount = outgoing.Length;
        var fromFanOut = outgoing.Select(edges => edges.Count > 1).ToArray();
        var toFanIn = new bool[nodeCount];
        var fromProvider = operators.Select(op => op is OleDbSourceOperator or AdoNetSourceOperator or OdbcSourceOperator
            or LookupOperator or OleDbCommandOperator or ScriptSourceOperator or ScriptTransformOperator
            or OleDbDestinationOperator or AdoNetDestinationOperator or OdbcDestinationOperator or ScriptDestinationOperator).ToArray();

        var q = new Queue<int>();
        void Propagate(bool[] reached)
        {
            for (var i = 0; i < nodeCount; i++)
                if (reached[i]) q.Enqueue(i);
            while (q.TryDequeue(out var cur))
            {
                foreach (var next in outgoing[cur])
                {
                    if (reached[next]) continue;
                    reached[next] = true;
                    q.Enqueue(next);
                }
            }
        }
        Propagate(fromFanOut);
        if (fromProvider.Count(holds => holds) > 1) Propagate(fromProvider);
        else Array.Clear(fromProvider);

        for (var i = 0; i < nodeCount; i++)
        {
            if (incoming[i].Count > 1)
            {
                toFanIn[i] = true;
                q.Enqueue(i);
            }
        }
        while (q.Count > 0)
        {
            var cur = q.Dequeue();
            foreach (var prev in incoming[cur])
            {
                if (!toFanIn[prev])
                {
                    toFanIn[prev] = true;
                    q.Enqueue(prev);
                }
            }
        }

        return new(fromFanOut, toFanIn, fromProvider, incoming);
    }

    private static List<ComponentNode> ComputeTopologicalOrder(
        List<ComponentNode> nodes,
        int[] inDegree,
        List<int>[] outgoing)
    {
        var queue = new Queue<int>();
        for (var i = 0; i < nodes.Count; i++)
        {
            if (inDegree[i] == 0) queue.Enqueue(i);
        }

        var order = new List<ComponentNode>(nodes.Count);
        while (queue.Count > 0)
        {
            var cur = queue.Dequeue();
            order.Add(nodes[cur]);
            foreach (var next in outgoing[cur])
            {
                if (--inDegree[next] == 0) queue.Enqueue(next);
            }
        }

        if (order.Count != nodes.Count)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.InvalidPackage,
                "Data Flow pipeline contains a cycle and cannot be executed.");
        }

        return order;
    }

    private static int ComputeNextSyntheticLineageStart(DtsxDataFlowPipeline pipeline)
    {
        var maxNumeric = 4999;
        foreach (var comp in pipeline.Components)
        {
            foreach (var output in comp.Outputs)
            {
                foreach (var col in output.OutputColumns)
                {
                    if (!string.IsNullOrWhiteSpace(col.LineageId)
                        && int.TryParse(col.LineageId.Trim(), out var parsed)
                        && parsed > maxNumeric)
                    {
                        maxNumeric = parsed;
                    }
                }
            }
        }
        return maxNumeric >= int.MaxValue - 10_000 ? 5000 : maxNumeric + 1;
    }

    private static void ComputeNodeOutputSchemas(
        ComponentNode node,
        Dictionary<DtsxComponentInput, List<(ComponentNode SrcNode, DtsxComponentOutput SrcOut)>> incomingByInput,
        ref int nextSyntheticLineageId)
    {
        // Resolve primary input schema (first connected input)
        PipelineSchema? primaryInSchema = null;
        var inputSchemas = new List<PipelineSchema>();
        foreach (var inp in node.Component.Inputs)
        {
            if (incomingByInput.TryGetValue(inp, out var srcs) && srcs.Count > 0)
            {
                var (srcNode, srcOut) = srcs[0];
                var srcKey = PipelineOperatorContext.ResolveOutputKey(srcOut);
                if (srcNode.OutputSchemas.TryGetValue(srcKey, out var s))
                {
                    primaryInSchema ??= s;
                    inputSchemas.Add(s);
                }
            }
        }

        foreach (var output in node.Component.Outputs)
        {
            var outKey = PipelineOperatorContext.ResolveOutputKey(output);
            var isSync = !string.IsNullOrWhiteSpace(output.SynchronousInputId)
                && !output.SynchronousInputId.Equals("0", StringComparison.Ordinal);

            if (output.IsErrorOut)
            {
                if (node.Role == DataFlowComponentRole.Source && output.OutputColumns.Count > 0)
                {
                    var s = PipelineSchema.FromOutputColumns(output.OutputColumns, lineageSeedStart: nextSyntheticLineageId).WithErrorOutputColumns();
                    nextSyntheticLineageId += Math.Max(1, output.OutputColumns.Count);
                    node.OutputSchemas[outKey] = s;
                }
                else if (primaryInSchema is not null)
                {
                    node.OutputSchemas[outKey] = primaryInSchema.WithErrorOutputColumns();
                }
                else if (output.OutputColumns.Count > 0)
                {
                    node.OutputSchemas[outKey] = PipelineSchema.FromOutputColumns(output.OutputColumns, lineageSeedStart: nextSyntheticLineageId).WithErrorOutputColumns();
                    nextSyntheticLineageId += Math.Max(1, output.OutputColumns.Count);
                }
                else
                {
                    node.OutputSchemas[outKey] = PipelineSchema.Empty.WithErrorOutputColumns();
                }
                continue;
            }

            if (node.Role == DataFlowComponentRole.Source)
            {
                node.OutputSchemas[outKey] = PipelineSchema.FromOutputColumns(output.OutputColumns, lineageSeedStart: nextSyntheticLineageId);
                nextSyntheticLineageId += Math.Max(1, output.OutputColumns.Count);
                continue;
            }

            if (isSync && primaryInSchema is not null)
            {
                // Synchronous transform: carries upstream input columns + any added output columns.
                // P2-28: Use monotonic synthetic lineageId seed across nodes so chained synchronous transforms never collide.
                if (output.OutputColumns.Count == 0)
                {
                    node.OutputSchemas[outKey] = primaryInSchema;
                    continue;
                }
                var cols = new List<PipelineColumnDef>(primaryInSchema.Columns);
                var added = PipelineSchema.FromOutputColumns(output.OutputColumns, lineageSeedStart: nextSyntheticLineageId);
                nextSyntheticLineageId += Math.Max(1, output.OutputColumns.Count);
                foreach (var addCol in added.Columns)
                {
                    // Deduplicate by LineageId only so transforms adding a column with the same name
                    // but a distinct LineageId (e.g., Data Conversion / Copy Column / Derived Column) are preserved.
                    if (!primaryInSchema.TryGetOrdinalByLineageId(addCol.LineageId, out _))
                    {
                        cols.Add(addCol with { Index = cols.Count });
                    }
                }
                node.OutputSchemas[outKey] = new PipelineSchema(cols);
                continue;
            }

            // Asynchronous transform (Sort, Aggregate, Union All, Merge, Merge Join, Async Script)
            if (output.OutputColumns.Count > 0)
            {
                var explicitSchema = PipelineSchema.FromOutputColumns(output.OutputColumns, lineageSeedStart: nextSyntheticLineageId);
                nextSyntheticLineageId += Math.Max(1, output.OutputColumns.Count);
                // If Sort has explicit output columns referencing upstream SortColumnId, preserve source lineage link
                // AND propagate NewSortKeyPosition / NewComparisonFlags from input columns onto output schema so
                // downstream Merge and MergeJoin operators observe the sorted order.
                if (node.Kind == "Sort" && primaryInSchema is not null)
                {
                    var sortMetaByLineage = new Dictionary<string, (int Pos, int Flags)>(StringComparer.OrdinalIgnoreCase);
                    var sortMetaByName = new Dictionary<string, (int Pos, int Flags)>(StringComparer.OrdinalIgnoreCase);
                    var primaryIn = node.Component.Inputs.FirstOrDefault();
                    if (primaryIn is not null)
                    {
                        foreach (var ic in primaryIn.InputColumns)
                        {
                            var posStr = PipelineOperatorContext.GetColumnProperty(ic, "NewSortKeyPosition");
                            if (!int.TryParse(posStr, System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out var pos) || pos == 0)
                            {
                                continue;
                            }
                            var flagsStr = PipelineOperatorContext.GetColumnProperty(ic, "NewComparisonFlags");
                            int.TryParse(flagsStr, System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out var flags);
                            var normLin = DataConversionOperator.UnwrapLineageSyntax(ic.LineageId ?? string.Empty);
                            if (!string.IsNullOrWhiteSpace(normLin))
                            {
                                sortMetaByLineage[normLin] = (pos, flags);
                            }
                            var colName = ic.CachedName ?? ic.Name;
                            if (!string.IsNullOrWhiteSpace(colName))
                            {
                                sortMetaByName.TryAdd(colName, (pos, flags));
                            }
                        }
                    }

                    var linked = new List<PipelineColumnDef>(explicitSchema.Count);
                    for (var i = 0; i < explicitSchema.Count; i++)
                    {
                        var oc = output.OutputColumns[i];
                        var srcId = PipelineOperatorContext.GetColumnProperty(oc, "SortColumnId");
                        var col = explicitSchema[i];
                        string? normSrcId = null;
                        if (!string.IsNullOrWhiteSpace(srcId))
                        {
                            normSrcId = DataConversionOperator.UnwrapLineageSyntax(srcId);
                            col = col with { SourceColumnLineageId = normSrcId };
                        }
                        if (col.SortKeyPosition == 0)
                        {
                            if ((normSrcId is not null && sortMetaByLineage.TryGetValue(normSrcId, out var sm))
                                || (!string.IsNullOrWhiteSpace(col.LineageId) && sortMetaByLineage.TryGetValue(DataConversionOperator.UnwrapLineageSyntax(col.LineageId), out sm))
                                || sortMetaByName.TryGetValue(col.Name, out sm))
                            {
                                col = col with { SortKeyPosition = sm.Pos, ComparisonFlags = sm.Flags };
                            }
                        }
                        linked.Add(col);
                    }
                    node.OutputSchemas[outKey] = new PipelineSchema(linked);
                }
                else
                {
                    node.OutputSchemas[outKey] = explicitSchema;
                }
            }
            else if (primaryInSchema is not null)
            {
                if (node.Kind == "Sort")
                {
                    var sortMetaByLineage = new Dictionary<string, (int Pos, int Flags)>(StringComparer.OrdinalIgnoreCase);
                    var sortMetaByName = new Dictionary<string, (int Pos, int Flags)>(StringComparer.OrdinalIgnoreCase);
                    var primaryIn = node.Component.Inputs.FirstOrDefault();
                    if (primaryIn is not null)
                    {
                        foreach (var ic in primaryIn.InputColumns)
                        {
                            var posStr = PipelineOperatorContext.GetColumnProperty(ic, "NewSortKeyPosition");
                            if (!int.TryParse(posStr, System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out var pos) || pos == 0)
                            {
                                continue;
                            }
                            var flagsStr = PipelineOperatorContext.GetColumnProperty(ic, "NewComparisonFlags");
                            int.TryParse(flagsStr, System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out var flags);
                            var normLin = DataConversionOperator.UnwrapLineageSyntax(ic.LineageId ?? string.Empty);
                            if (!string.IsNullOrWhiteSpace(normLin)) sortMetaByLineage[normLin] = (pos, flags);
                            var colName = ic.CachedName ?? ic.Name;
                            if (!string.IsNullOrWhiteSpace(colName)) sortMetaByName.TryAdd(colName, (pos, flags));
                        }
                    }

                    if (sortMetaByLineage.Count > 0 || sortMetaByName.Count > 0)
                    {
                        var sortedCols = new List<PipelineColumnDef>(primaryInSchema.Count);
                        for (var i = 0; i < primaryInSchema.Count; i++)
                        {
                            var col = primaryInSchema[i];
                            if (sortMetaByLineage.TryGetValue(DataConversionOperator.UnwrapLineageSyntax(col.LineageId), out var sm)
                                || sortMetaByName.TryGetValue(col.Name, out sm))
                            {
                                col = col with { SortKeyPosition = sm.Pos, ComparisonFlags = sm.Flags };
                            }
                            else
                            {
                                col = col with { SortKeyPosition = 0, ComparisonFlags = 0 };
                            }
                            sortedCols.Add(col);
                        }
                        node.OutputSchemas[outKey] = new PipelineSchema(sortedCols);
                    }
                    else
                    {
                        node.OutputSchemas[outKey] = primaryInSchema;
                    }
                }
                else
                {
                    node.OutputSchemas[outKey] = primaryInSchema;
                }
            }
            else
            {
                node.OutputSchemas[outKey] = PipelineSchema.Empty;
            }
        }
    }

    internal static (string Kind, DataFlowComponentRole Role, IPipelineOperator Operator) ResolveOperator(DtsxPipelineComponent comp)
    {
        var classId = (comp.ComponentClassId ?? string.Empty).Trim();
        var userType = DataFlowComponentCatalog.GetPropertyValue(comp, "UserComponentTypeName") ?? string.Empty;

        // Explicit checks for components whose ProgID/CLSID may not be in DataFlowComponentCatalog's primary map
        if (classId.Equals("Microsoft.SSISODBCSrc", StringComparison.OrdinalIgnoreCase)
            || classId.Equals("Microsoft.ODBCSource", StringComparison.OrdinalIgnoreCase)
            || classId.Equals("ODBCSource", StringComparison.OrdinalIgnoreCase)
            || userType.Contains("OdbcSource", StringComparison.OrdinalIgnoreCase))
        {
            return ("OdbcSource", DataFlowComponentRole.Source, new OdbcSourceOperator());
        }

        if (classId.Equals("Microsoft.SSISODBCDst", StringComparison.OrdinalIgnoreCase)
            || classId.Equals("Microsoft.ODBCDestination", StringComparison.OrdinalIgnoreCase)
            || classId.Equals("ODBCDestination", StringComparison.OrdinalIgnoreCase)
            || userType.Contains("OdbcDestination", StringComparison.OrdinalIgnoreCase))
        {
            return ("OdbcDestination", DataFlowComponentRole.Destination, new OdbcDestinationOperator());
        }

        if (classId.Equals("Microsoft.CharacterMap", StringComparison.OrdinalIgnoreCase)
            || classId.Equals("{4F885D04-B578-47B7-94A0-DE9C7DA25EE2}", StringComparison.OrdinalIgnoreCase))
        {
            return ("CharacterMap", DataFlowComponentRole.Transform, new CharacterMapOperator());
        }

        if (classId.Equals("Microsoft.Lineage", StringComparison.OrdinalIgnoreCase)
            || classId.Equals("Microsoft.Audit", StringComparison.OrdinalIgnoreCase)
            || classId.Equals("{95E455CE-59C1-43D5-AA1C-BD88424D7F59}", StringComparison.OrdinalIgnoreCase))
        {
            return ("Audit", DataFlowComponentRole.Transform, new AuditOperator());
        }

        if (classId.Equals("Microsoft.OLEDBCommand", StringComparison.OrdinalIgnoreCase)
            || classId.Equals("{93FFEC66-CBC8-4C7F-9C6A-CB1C17A7567D}", StringComparison.OrdinalIgnoreCase))
        {
            return ("OleDbCommand", DataFlowComponentRole.Transform, new OleDbCommandOperator());
        }

        if (classId.Equals("Microsoft.Merge", StringComparison.OrdinalIgnoreCase)
            || classId.Equals("{14D43A4F-D7BD-489D-829E-6DE35750CFE5}", StringComparison.OrdinalIgnoreCase))
        {
            return ("Merge", DataFlowComponentRole.Transform, new MergeOperator());
        }

        if (ScriptComponentCodec.IsScriptComponent(comp)
            || classId.Equals("Microsoft.ScriptComponent", StringComparison.OrdinalIgnoreCase))
        {
            var (_, scriptRole, _) = DataFlowComponentCatalog.Classify(comp);
            return scriptRole switch
            {
                DataFlowComponentRole.Source => ("ScriptComponent", DataFlowComponentRole.Source, new ScriptSourceOperator()),
                DataFlowComponentRole.Destination => ("ScriptComponent", DataFlowComponentRole.Destination, new ScriptDestinationOperator()),
                _ => ("ScriptComponent", DataFlowComponentRole.Transform, new ScriptTransformOperator()),
            };
        }

        var (kind, role, _) = DataFlowComponentCatalog.Classify(comp);
        return kind switch
        {
            "OleDbSource" => (kind, DataFlowComponentRole.Source, new OleDbSourceOperator()),
            "AdoNetSource" => (kind, DataFlowComponentRole.Source, new AdoNetSourceOperator()),
            "FlatFileSource" => (kind, DataFlowComponentRole.Source, new FlatFileSourceOperator()),
            "DerivedColumn" => (kind, DataFlowComponentRole.Transform, new DerivedColumnOperator()),
            "ConditionalSplit" => (kind, DataFlowComponentRole.Transform, new ConditionalSplitOperator()),
            "DataConversion" => (kind, DataFlowComponentRole.Transform, new DataConversionOperator()),
            "CopyColumn" => (kind, DataFlowComponentRole.Transform, new CopyColumnOperator()),
            "RowCount" => (kind, DataFlowComponentRole.Transform, new RowCountOperator()),
            "Multicast" => (kind, DataFlowComponentRole.Transform, new MulticastOperator()),
            "UnionAll" => (kind, DataFlowComponentRole.Transform, new UnionAllOperator()),
            "Sort" => (kind, DataFlowComponentRole.Transform, new SortOperator()),
            "Aggregate" => (kind, DataFlowComponentRole.Transform, new AggregateOperator()),
            "MergeJoin" => (kind, DataFlowComponentRole.Transform, new MergeJoinOperator()),
            "Lookup" => (kind, DataFlowComponentRole.Transform, new LookupOperator()),
            "OleDbDestination" => (kind, DataFlowComponentRole.Destination, new OleDbDestinationOperator()),
            "AdoNetDestination" => (kind, DataFlowComponentRole.Destination, new AdoNetDestinationOperator()),
            "FlatFileDestination" => (kind, DataFlowComponentRole.Destination, new FlatFileDestinationOperator()),
            "ScriptComponent" => role switch
            {
                DataFlowComponentRole.Source => (kind, DataFlowComponentRole.Source, new ScriptSourceOperator()),
                DataFlowComponentRole.Destination => (kind, DataFlowComponentRole.Destination, new ScriptDestinationOperator()),
                _ => (kind, DataFlowComponentRole.Transform, new ScriptTransformOperator()),
            },
            _ => throw new SsisEngineException(
                SsisEngineErrorCodes.UnsupportedComponent,
                $"Data Flow component '{comp.Name}' ({comp.ComponentClassId}) is not supported by Varia.Ssis.Engine."),
        };
    }

    private static void RegisterEndpoint<T>(Dictionary<string, T> map, string? key, T value)
    {
        if (!string.IsNullOrWhiteSpace(key))
        {
            map.TryAdd(key.Trim(), value);
        }
    }

    private static bool MatchesTaskId(string specTaskId, DtsxExecutable exec)
    {
        var want = specTaskId.Trim();
        return string.Equals(want, exec.DtsId, StringComparison.OrdinalIgnoreCase)
            || string.Equals(want, exec.RefId, StringComparison.OrdinalIgnoreCase)
            || string.Equals(want, exec.ObjectName, StringComparison.OrdinalIgnoreCase)
            || string.Equals(want.Trim('{', '}'), exec.DtsId.Trim('{', '}'), StringComparison.OrdinalIgnoreCase);
    }

    private static bool MatchesPathSpec(DataViewerTapSpec spec, DtsxPipelinePath path)
    {
        if (!string.IsNullOrWhiteSpace(spec.PathId))
        {
            var pid = spec.PathId.Trim();
            if (string.Equals(pid, path.Id, StringComparison.OrdinalIgnoreCase)
                || string.Equals(pid, path.RefId, StringComparison.OrdinalIgnoreCase)
                || string.Equals(pid, path.Name, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }
        if (!string.IsNullOrWhiteSpace(spec.StartId) && !string.IsNullOrWhiteSpace(spec.EndId))
        {
            return string.Equals(spec.StartId.Trim(), path.StartId.Trim(), StringComparison.OrdinalIgnoreCase)
                && string.Equals(spec.EndId.Trim(), path.EndId.Trim(), StringComparison.OrdinalIgnoreCase);
        }
        return false;
    }
}
