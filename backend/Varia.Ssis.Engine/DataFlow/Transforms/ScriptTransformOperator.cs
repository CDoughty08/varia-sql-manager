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
    private sealed record OutputTargetInfo(int NumericId, PipelineChannel? Channel, PipelineSchema Schema);

    public async Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken)
    {
        var input = context.GetPrimaryInput() ?? throw new SsisEngineException(
            SsisEngineErrorCodes.DataFlowFailed, $"Script Transform '{context.Component.Name}' needs a connected input.");
        var errorOut = context.GetErrorOutput();
        var nonErrorTargets = BuildOutputTargets(context);
        if (nonErrorTargets.Count == 0)
            throw new SsisEngineException(SsisEngineErrorCodes.DataFlowFailed,
                $"Script Transform '{context.Component.Name}' has no output definition.");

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

            var outSchema = nonErrorTargets[0].Schema;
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

            // P1-37: Stream input and output batches incrementally through the collectible ALC instead of
            // materializing entire input + output datasets in RAM, while keeping ALC frame synchronous for GC unload.
            PipelineBatch? ReadNextBatch()
            {
                while (true)
                {
                    while (input.Reader.TryRead(out var ready))
                    {
                        if (ready.RowCount > 0) return ready;
                    }
                    if (!input.Reader.WaitToReadAsync(cancellationToken).AsTask().GetAwaiter().GetResult())
                    {
                        return null;
                    }
                }
            }

            void EmitOutputBatch(int targetIdx, PipelineBatch batch)
            {
                nonErrorTargets[targetIdx].Channel!.WriteBatchAsync(batch, cancellationToken).AsTask().GetAwaiter().GetResult();
            }

            var errorWritten = false;
            void EmitErrorBatch(PipelineBatch batch)
            {
                errorWritten = true;
                errorOut!.WriteBatchAsync(batch, cancellationToken).AsTask().GetAwaiter().GetResult();
            }

            cancellationToken.ThrowIfCancellationRequested();
            var rowsOut = await Task.Run(
                () => ExecuteInCollectibleAlc(
                    assemblyPath,
                    context.Component.Name,
                    isSynchronous,
                    nonErrorTargets,
                    errorOut is not null,
                    errorOutputNumericId,
                    errSchema,
                    inScriptSchema,
                    outScriptSchema,
                    ReadNextBatch,
                    EmitOutputBatch,
                    EmitErrorBatch,
                    compCtx,
                    context.TaskContext.RuntimeState.Options.ScriptComponentUnloadHook),
                CancellationToken.None).ConfigureAwait(false);

            ScriptComponentHostHelper.FlushEventsAndSyncVariables(context, eventSink, variableBag, succeeded: true);

            // Emit final EndOfRowset marker on every connected non-error output (and error output if rows were routed).
            var eosTasks = new List<Task>(nonErrorTargets.Count + (errorOut is not null && errorWritten ? 1 : 0));
            for (var tIdx = 0; tIdx < nonErrorTargets.Count; tIdx++)
            {
                var target = nonErrorTargets[tIdx];
                if (target.Channel is null) continue;
                eosTasks.Add(target.Channel.WriteBatchAsync(new PipelineBatch(target.Schema, 1) { EndOfRowset = true }, cancellationToken).AsTask());
            }
            if (errorOut is not null && errorWritten)
            {
                eosTasks.Add(errorOut.WriteBatchAsync(new PipelineBatch(errSchema, 1) { EndOfRowset = true }, cancellationToken).AsTask());
            }

            await Task.WhenAll(eosTasks).ConfigureAwait(false);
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

    private static List<OutputTargetInfo> BuildOutputTargets(PipelineOperatorContext context)
    {
        var nonErrorOutputs = new List<(Core.DtsxComponentOutput Output, PipelineChannel? Channel, int? ExplicitId)>();
        var usedIds = new HashSet<int>();
        void Add(Core.DtsxComponentOutput output, PipelineChannel? channel)
        {
            if (output.IsErrorOut) return;
            var parsed = TryParseOutputNumericId(output);
            if (parsed.HasValue) usedIds.Add(parsed.Value);
            nonErrorOutputs.Add((output, channel, parsed));
        }
        foreach (var co in context.Outputs) Add(co.Output, co.Channel);
        // A terminal script still owns its declared columns and can perform work in every
        // callback. Keep routing (including errors) but never create an unread channel.
        if (nonErrorOutputs.Count == 0)
            foreach (var output in context.Component.Outputs) Add(output, null);

        var list = new List<OutputTargetInfo>(nonErrorOutputs.Count);
        var nextFallbackId = 1;
        foreach (var (output, channel, explicitId) in nonErrorOutputs)
        {
            int numericId;
            if (explicitId.HasValue)
            {
                numericId = explicitId.Value;
            }
            else
            {
                while (usedIds.Contains(nextFallbackId))
                {
                    nextFallbackId++;
                }
                numericId = nextFallbackId++;
                usedIds.Add(numericId);
            }
            list.Add(new OutputTargetInfo(numericId, channel, channel?.Schema ?? context.GetOutputSchema(output)));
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
    private static long ExecuteInCollectibleAlc(
        string assemblyPath,
        string componentName,
        bool isSynchronous,
        IReadOnlyList<OutputTargetInfo> nonErrorTargets,
        bool hasErrorOutput,
        int? errorOutputNumericId,
        PipelineSchema errSchema,
        IReadOnlyList<SsisColumnSchema> inScriptSchema,
        IReadOnlyList<SsisColumnSchema> outScriptSchema,
        Func<PipelineBatch?> readNextBatch,
        Action<int, PipelineBatch> emitOutputBatch,
        Action<PipelineBatch> emitErrorBatch,
        SsisComponentContext compCtx,
        Action<string, WeakReference>? unloadHook)
    {
        var (compType, rowType, alc, weakRef) = ScriptComponentHostHelper.LoadComponentType(
            assemblyPath,
            componentName,
            typeof(VariaTransformComponent<>),
            unloadHook);

        try
        {
            var invokeMethod = typeof(ScriptTransformOperator)
                .GetMethod(nameof(RunTypedTransform), BindingFlags.NonPublic | BindingFlags.Static)!
                .MakeGenericMethod(rowType);
            return (long)invokeMethod.Invoke(
                null,
                [compType, componentName, isSynchronous, nonErrorTargets, hasErrorOutput, errorOutputNumericId, errSchema, inScriptSchema, outScriptSchema, readNextBatch, emitOutputBatch, emitErrorBatch, compCtx])!;
        }
        catch (TargetInvocationException tie) when (tie.InnerException is not null)
        {
            System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(tie.InnerException).Throw();
            throw;
        }
        finally
        {
            alc.Unload();
            unloadHook?.Invoke(componentName, weakRef);
        }
    }

    private static long RunTypedTransform<TRow>(
        Type componentType,
        string componentName,
        bool isSynchronous,
        IReadOnlyList<OutputTargetInfo> nonErrorTargets,
        bool hasErrorOutput,
        int? errorOutputNumericId,
        PipelineSchema errSchema,
        IReadOnlyList<SsisColumnSchema> inScriptSchema,
        IReadOnlyList<SsisColumnSchema> outScriptSchema,
        Func<PipelineBatch?> readNextBatch,
        Action<int, PipelineBatch> emitOutputBatch,
        Action<PipelineBatch> emitErrorBatch,
        SsisComponentContext compCtx) where TRow : SsisRow, new()
    {
        if (Activator.CreateInstance(componentType) is not VariaTransformComponent<TRow> instance)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.ScriptLoadError,
                $"Failed to instantiate Tier B VariaTransformComponent '{componentType.FullName}'.");
        }

        // M-41: Register real NumericIds in pass 1 before adding 1-based fallback indices in pass 2
        // so an output's fallback index can never shadow another output's real NumericId.
        var targetIndexById = new Dictionary<int, int>();
        for (var i = 0; i < nonErrorTargets.Count; i++)
        {
            targetIndexById.TryAdd(nonErrorTargets[i].NumericId, i);
        }
        for (var i = 0; i < nonErrorTargets.Count; i++)
        {
            targetIndexById.TryAdd(i + 1, i);
        }
        long totalOut = 0;

        void RouteAndEmitRows(IReadOnlyList<TRow> rows)
        {
            if (rows.Count == 0) return;
            var routedBuckets = new List<TRow>?[nonErrorTargets.Count];
            var badRows = new List<TRow>();

            for (var r = 0; r < rows.Count; r++)
            {
                var row = rows[r];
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

                if (nonErrorTargets[targetIdx].Channel is null) continue;
                routedBuckets[targetIdx] ??= new List<TRow>();
                routedBuckets[targetIdx]!.Add(row);
            }

            for (var tIdx = 0; tIdx < nonErrorTargets.Count; tIdx++)
            {
                var bucket = routedBuckets[tIdx];
                if (bucket is not null && bucket.Count > 0)
                {
                    emitOutputBatch(tIdx, PipelineBatch.FromScriptRows(nonErrorTargets[tIdx].Schema, bucket));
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
                emitErrorBatch(eb);
            }
        }

        var asyncBuffer = new VariaOutputBuffer<TRow>(
            outScriptSchema,
            outputId: nonErrorTargets[0].NumericId,
            maxRowsPerBatch: compCtx.BatchSize,
            flushBatch: rows =>
            {
                if (rows.Count == 0) return;
                compCtx.CancellationToken.ThrowIfCancellationRequested();
                RouteAndEmitRows(rows);
            });

        instance.PreExecute(compCtx);
        var primaryFailed = false;
        try
        {
            PipelineBatch? inBatch;
            while ((inBatch = readNextBatch()) is not null)
            {
                compCtx.CancellationToken.ThrowIfCancellationRequested();
                var inRows = inBatch.ProjectToScriptRows<TRow>(inScriptSchema);
                instance.ProcessBatch(inRows, isSynchronous ? null : asyncBuffer, compCtx);

                if (isSynchronous)
                {
                    RouteAndEmitRows(inRows);
                }
            }

            if (!isSynchronous)
            {
                asyncBuffer.SetEndOfRowset();
                if (asyncBuffer.Count > 0)
                {
                    compCtx.CancellationToken.ThrowIfCancellationRequested();
                    RouteAndEmitRows(asyncBuffer.Rows);
                }
            }
        }
        catch
        {
            primaryFailed = true;
            throw;
        }
        finally
        {
            try
            {
                instance.PostExecute(compCtx);
            }
            catch when (primaryFailed)
            {
                // Preserve the original ProcessBatch exception while still giving PostExecute a cleanup pass.
            }
        }

        return totalOut;
    }
}
