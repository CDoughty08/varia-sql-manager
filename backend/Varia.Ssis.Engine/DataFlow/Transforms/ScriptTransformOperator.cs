using System.Globalization;
using System.Reflection;
using System.Runtime.CompilerServices;
using Varia.Ssis.ScriptSdk;

namespace Varia.Ssis.Engine.DataFlow.Transforms;

/// <summary>
/// Executes a Tier B <c>.NET</c> <see cref="VariaTransformComponent{TRow}"/> in-process inside a collectible
/// <see cref="Tasks.TierBScriptLoadContext"/>, lazily projecting columnar <see cref="PipelineBatch"/>es
/// to <see cref="SsisRow"/> ONLY at the Script Component boundary. Supports both synchronous in-place mutation
/// (with <see cref="SsisRow.DirectRow(int)"/> multi-output routing and <see cref="SsisRow.DirectRowToError(int, int, int)"/>)
/// and asynchronous row emission via <see cref="VariaOutputBuffer{TRow}.AddRow"/>.
/// </summary>
public sealed class ScriptTransformOperator : IPipelineOperator
{
    private sealed record OutputTargetInfo(int NumericId, PipelineChannel Channel, PipelineSchema Schema);

    public async Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken)
    {
        var input = context.GetPrimaryInput();
        if (input is null) return 0;

        var primaryOut = context.GetPrimaryOutput();
        var errorOut = context.GetErrorOutput();
        if (primaryOut is null && errorOut is null)
        {
            await context.DrainAllInputsAsync(cancellationToken).ConfigureAwait(false);
            return 0;
        }

        var nonErrorTargets = BuildOutputTargets(context);
        var effectivePrimary = primaryOut ?? (nonErrorTargets.Count > 0 ? nonErrorTargets[0].Channel : null);
        if (effectivePrimary is null)
        {
            await context.DrainAllInputsAsync(cancellationToken).ConfigureAwait(false);
            return 0;
        }

        var errorOutputNumericId = TryParseOutputNumericId(context.Outputs.FirstOrDefault(o => o.Output.IsErrorOut)?.Output);

        string? tempDir = null;
        SsisVariableBag? variableBag = null;
        BufferedSsisEventSink? eventSink = null;

        try
        {
            var resolved = ScriptComponentHostHelper.ResolveAssemblyAndBindings(context);
            var assemblyPath = resolved.AssemblyPath;
            tempDir = resolved.TempDir;
            variableBag = ScriptComponentHostHelper.BuildVariableBag(context, resolved.ReadOnlyVars, resolved.ReadWriteVars);
            eventSink = new BufferedSsisEventSink();
            var connections = context.TaskContext.RuntimeState.Connections.BuildScriptDescriptors(
                expr => context.TaskContext.RuntimeState.EvaluateStringExpression(expr, context.TaskContext.Scope));

            var primaryOutDef = context.Component.Outputs.FirstOrDefault(o => !o.IsErrorOut);
            var isSynchronous = primaryOutDef is not null
                && !string.IsNullOrWhiteSpace(primaryOutDef.SynchronousInputId)
                && !primaryOutDef.SynchronousInputId.Equals("0", StringComparison.Ordinal);

            var outSchema = effectivePrimary.Schema;
            var errSchema = errorOut?.Schema ?? outSchema.WithErrorOutputColumns();
            var inScriptSchema = isSynchronous ? outSchema.ToScriptColumnSchemas() : input.Schema.ToScriptColumnSchemas();
            var outScriptSchema = outSchema.ToScriptColumnSchemas();

            var compCtx = new SsisComponentContext(
                context.Component.Name,
                variableBag,
                eventSink,
                inputColumns: inScriptSchema,
                outputColumns: outScriptSchema,
                connections: connections,
                batchSize: context.ComputeBatchCapacity(outSchema),
                cancellationToken: cancellationToken);

            var incomingBatches = new List<PipelineBatch>();
            await foreach (var b in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
            {
                if (b.RowCount > 0) incomingBatches.Add(b);
            }

            var (rowsOut, batchesByOutputIndex, errBatches) = ExecuteInCollectibleAlc(
                assemblyPath,
                context.Component.Name,
                isSynchronous,
                nonErrorTargets,
                errorOut is not null,
                errorOutputNumericId,
                errSchema,
                inScriptSchema,
                outScriptSchema,
                incomingBatches,
                compCtx);

            ScriptComponentHostHelper.FlushEventsAndSyncVariables(context, eventSink, variableBag, succeeded: true);

            // Flush all connected outputs (primary, secondary directed outputs, and error output) concurrently
            // so diamond topologies downstream never deadlock on bounded channel backpressure.
            var flushTasks = new List<Task>(nonErrorTargets.Count + (errorOut is not null ? 1 : 0));
            for (var tIdx = 0; tIdx < nonErrorTargets.Count; tIdx++)
            {
                var target = nonErrorTargets[tIdx];
                var batches = batchesByOutputIndex[tIdx];
                flushTasks.Add(FlushChannelBatchesAsync(target.Channel, target.Schema, batches, emitEmptyEos: true, cancellationToken));
            }
            if (errorOut is not null && errBatches.Count > 0)
            {
                flushTasks.Add(FlushChannelBatchesAsync(errorOut, errSchema, errBatches, emitEmptyEos: false, cancellationToken));
            }

            await Task.WhenAll(flushTasks).ConfigureAwait(false);
            return rowsOut;
        }
        catch
        {
            if (eventSink is not null && variableBag is not null)
            {
                ScriptComponentHostHelper.FlushEventsAndSyncVariables(context, eventSink, variableBag, succeeded: false);
            }
            throw;
        }
        finally
        {
            ScriptComponentHostHelper.CleanupTempDir(tempDir);
        }
    }

    private static async Task FlushChannelBatchesAsync(
        PipelineChannel channel,
        PipelineSchema schema,
        List<PipelineBatch> batches,
        bool emitEmptyEos,
        CancellationToken cancellationToken)
    {
        if (batches.Count == 0)
        {
            if (emitEmptyEos)
            {
                await channel.WriteBatchAsync(new PipelineBatch(schema, 1) { EndOfRowset = true }, cancellationToken).ConfigureAwait(false);
            }
            return;
        }

        for (var i = 0; i < batches.Count; i++)
        {
            if (i == batches.Count - 1) batches[i].EndOfRowset = true;
            await channel.WriteBatchAsync(batches[i], cancellationToken).ConfigureAwait(false);
        }
    }

    private static List<OutputTargetInfo> BuildOutputTargets(PipelineOperatorContext context)
    {
        var list = new List<OutputTargetInfo>();
        var idx = 0;
        foreach (var co in context.Outputs)
        {
            if (co.Output.IsErrorOut) continue;
            var parsed = TryParseOutputNumericId(co.Output);
            var numericId = parsed ?? (idx + 1);
            list.Add(new OutputTargetInfo(numericId, co.Channel, co.Channel.Schema));
            idx++;
        }
        return list;
    }

    private static int? TryParseOutputNumericId(Core.DtsxComponentOutput? output)
    {
        if (output is null) return null;
        if (!string.IsNullOrWhiteSpace(output.Id)
            && int.TryParse(output.Id.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var id)
            && id > 0)
        {
            return id;
        }
        if (output.ExclusionGroup > 0)
        {
            return output.ExclusionGroup;
        }
        return null;
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static (long RowsOut, List<PipelineBatch>[] BatchesByOutput, List<PipelineBatch> ErrBatches) ExecuteInCollectibleAlc(
        string assemblyPath,
        string componentName,
        bool isSynchronous,
        IReadOnlyList<OutputTargetInfo> nonErrorTargets,
        bool hasErrorOutput,
        int? errorOutputNumericId,
        PipelineSchema errSchema,
        IReadOnlyList<SsisColumnSchema> inScriptSchema,
        IReadOnlyList<SsisColumnSchema> outScriptSchema,
        IReadOnlyList<PipelineBatch> incomingBatches,
        SsisComponentContext compCtx)
    {
        var (compType, rowType, alc, weakRef) = ScriptComponentHostHelper.LoadComponentType(
            assemblyPath,
            componentName,
            typeof(VariaTransformComponent<>));

        try
        {
            var invokeMethod = typeof(ScriptTransformOperator)
                .GetMethod(nameof(RunTypedTransform), BindingFlags.NonPublic | BindingFlags.Static)!
                .MakeGenericMethod(rowType);
            return ((long, List<PipelineBatch>[], List<PipelineBatch>))invokeMethod.Invoke(
                null,
                [compType, componentName, isSynchronous, nonErrorTargets, hasErrorOutput, errorOutputNumericId, errSchema, inScriptSchema, outScriptSchema, incomingBatches, compCtx])!;
        }
        catch (TargetInvocationException tie) when (tie.InnerException is not null)
        {
            System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(tie.InnerException).Throw();
            throw;
        }
        finally
        {
            alc.Unload();
            ScriptComponentHostHelper.OnAlcUnloadedForTest?.Invoke(componentName, weakRef);
        }
    }

    private static (long RowsOut, List<PipelineBatch>[] BatchesByOutput, List<PipelineBatch> ErrBatches) RunTypedTransform<TRow>(
        Type componentType,
        string componentName,
        bool isSynchronous,
        IReadOnlyList<OutputTargetInfo> nonErrorTargets,
        bool hasErrorOutput,
        int? errorOutputNumericId,
        PipelineSchema errSchema,
        IReadOnlyList<SsisColumnSchema> inScriptSchema,
        IReadOnlyList<SsisColumnSchema> outScriptSchema,
        IReadOnlyList<PipelineBatch> incomingBatches,
        SsisComponentContext compCtx) where TRow : SsisRow, new()
    {
        if (Activator.CreateInstance(componentType) is not VariaTransformComponent<TRow> instance)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.ScriptLoadError,
                $"Failed to instantiate Tier B VariaTransformComponent '{componentType.FullName}'.");
        }

        var batchesByOutput = new List<PipelineBatch>[nonErrorTargets.Count];
        var targetIndexById = new Dictionary<int, int>();
        for (var i = 0; i < nonErrorTargets.Count; i++)
        {
            batchesByOutput[i] = [];
            targetIndexById.TryAdd(nonErrorTargets[i].NumericId, i);
            targetIndexById.TryAdd(i + 1, i);
        }
        var primarySchema = nonErrorTargets[0].Schema;

        var errBatches = new List<PipelineBatch>();
        long totalOut = 0;

        var asyncBuffer = new VariaOutputBuffer<TRow>(
            outScriptSchema,
            outputId: 0,
            maxRowsPerBatch: compCtx.BatchSize,
            flushBatch: rows =>
            {
                if (rows.Count == 0) return;
                batchesByOutput[0].Add(PipelineBatch.FromScriptRows(primarySchema, rows));
                totalOut += rows.Count;
            });

        instance.PreExecute(compCtx);

        for (var i = 0; i < incomingBatches.Count; i++)
        {
            compCtx.CancellationToken.ThrowIfCancellationRequested();
            var inRows = incomingBatches[i].ProjectToScriptRows<TRow>(inScriptSchema);
            instance.ProcessBatch(inRows, isSynchronous ? null : asyncBuffer, compCtx);

            if (isSynchronous)
            {
                var routedBuckets = new List<TRow>?[nonErrorTargets.Count];
                var badRows = new List<TRow>();

                for (var r = 0; r < inRows.Count; r++)
                {
                    var row = inRows[r];
                    var isErrorRow = row.DirectedOutputId < 0
                        || row.ErrorCode != 0
                        || (errorOutputNumericId.HasValue && row.DirectedOutputId == errorOutputNumericId.Value);

                    if (isErrorRow)
                    {
                        if (!hasErrorOutput)
                        {
                            throw new SsisEngineException(
                                SsisEngineErrorCodes.DataFlowFailed,
                                $"Script Transform '{componentName}' directed row to error output (ErrorCode={row.ErrorCode}, ErrorColumn={row.ErrorColumn}) but no error output is connected.");
                        }
                        badRows.Add(row);
                        continue;
                    }

                    int targetIdx;
                    if (row.DirectedOutputId == 0)
                    {
                        targetIdx = 0;
                    }
                    else if (!targetIndexById.TryGetValue(row.DirectedOutputId, out targetIdx))
                    {
                        throw new SsisEngineException(
                            SsisEngineErrorCodes.DataFlowFailed,
                            $"Script Transform '{componentName}' directed row to unknown output ID {row.DirectedOutputId}.");
                    }

                    routedBuckets[targetIdx] ??= new List<TRow>();
                    routedBuckets[targetIdx]!.Add(row);
                }

                for (var tIdx = 0; tIdx < nonErrorTargets.Count; tIdx++)
                {
                    var bucket = routedBuckets[tIdx];
                    if (bucket is not null && bucket.Count > 0)
                    {
                        batchesByOutput[tIdx].Add(PipelineBatch.FromScriptRows(nonErrorTargets[tIdx].Schema, bucket));
                        totalOut += bucket.Count;
                    }
                }

                if (badRows.Count > 0)
                {
                    var eb = PipelineBatch.FromScriptRows(errSchema, badRows);
                    if (errSchema.TryGetOrdinalByName("ErrorCode", out var ecIdx))
                    {
                        for (var r = 0; r < badRows.Count; r++) eb.Columns[ecIdx].SetInt32(r, badRows[r].ErrorCode);
                    }
                    if (errSchema.TryGetOrdinalByName("ErrorColumn", out var colIdx))
                    {
                        for (var r = 0; r < badRows.Count; r++) eb.Columns[colIdx].SetInt32(r, badRows[r].ErrorColumn);
                    }
                    errBatches.Add(eb);
                }
            }
        }

        if (!isSynchronous)
        {
            asyncBuffer.SetEndOfRowset();
            if (asyncBuffer.Count > 0)
            {
                batchesByOutput[0].Add(PipelineBatch.FromScriptRows(primarySchema, asyncBuffer.Rows));
                totalOut += asyncBuffer.Count;
            }
        }

        instance.PostExecute(compCtx);
        return (totalOut, batchesByOutput, errBatches);
    }
}
