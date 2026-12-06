using System.Reflection;
using System.Runtime.CompilerServices;
using Varia.Ssis.ScriptSdk;

namespace Varia.Ssis.Engine.DataFlow.Transforms;

/// <summary>
/// Executes a Tier B <c>.NET</c> <see cref="VariaTransformComponent{TRow}"/> in-process inside a collectible
/// <see cref="Tasks.TierBScriptLoadContext"/>, lazily projecting columnar <see cref="PipelineBatch"/>es
/// to <see cref="SsisRow"/> ONLY at the Script Component boundary. Supports both synchronous in-place mutation
/// (with <see cref="SsisRow.DirectRow(int)"/> and <see cref="SsisRow.DirectRowToError(int, int, int)"/>)
/// and asynchronous row emission via <see cref="VariaOutputBuffer{TRow}.AddRow"/>.
/// </summary>
public sealed class ScriptTransformOperator : IPipelineOperator
{
    public async Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken)
    {
        var input = context.GetPrimaryInput();
        var primaryOut = context.GetPrimaryOutput();
        if (input is null || primaryOut is null) return 0;

        var errorOut = context.GetErrorOutput();
        var (assemblyPath, tempDir, roVars, rwVars) = ScriptComponentHostHelper.ResolveAssemblyAndBindings(context);
        var variableBag = ScriptComponentHostHelper.BuildVariableBag(context, roVars, rwVars);
        var eventSink = new BufferedSsisEventSink();
        var connections = context.TaskContext.RuntimeState.Connections.BuildScriptDescriptors(
            expr => context.TaskContext.RuntimeState.EvaluateStringExpression(expr, context.TaskContext.Scope));

        var primaryOutDef = context.Component.Outputs.FirstOrDefault(o => !o.IsErrorOut);
        var isSynchronous = primaryOutDef is not null
            && !string.IsNullOrWhiteSpace(primaryOutDef.SynchronousInputId)
            && !primaryOutDef.SynchronousInputId.Equals("0", StringComparison.Ordinal);

        var outSchema = primaryOut.Schema;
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

        try
        {
            var (rowsOut, outBatches, errBatches) = ExecuteInCollectibleAlc(
                assemblyPath,
                context.Component.Name,
                isSynchronous,
                outSchema,
                errSchema,
                inScriptSchema,
                outScriptSchema,
                incomingBatches,
                compCtx);

            ScriptComponentHostHelper.FlushEventsAndSyncVariables(context, eventSink, variableBag, succeeded: true);

            if (outBatches.Count == 0)
            {
                await primaryOut.WriteBatchAsync(new PipelineBatch(outSchema, 1) { EndOfRowset = true }, cancellationToken).ConfigureAwait(false);
            }
            else
            {
                for (var i = 0; i < outBatches.Count; i++)
                {
                    if (i == outBatches.Count - 1) outBatches[i].EndOfRowset = true;
                    await primaryOut.WriteBatchAsync(outBatches[i], cancellationToken).ConfigureAwait(false);
                }
            }

            if (errorOut is not null && errBatches.Count > 0)
            {
                for (var i = 0; i < errBatches.Count; i++)
                {
                    if (i == errBatches.Count - 1) errBatches[i].EndOfRowset = true;
                    await errorOut.WriteBatchAsync(errBatches[i], cancellationToken).ConfigureAwait(false);
                }
            }

            return rowsOut;
        }
        catch
        {
            ScriptComponentHostHelper.FlushEventsAndSyncVariables(context, eventSink, variableBag, succeeded: false);
            throw;
        }
        finally
        {
            ScriptComponentHostHelper.CleanupTempDir(tempDir);
        }
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static (long RowsOut, List<PipelineBatch> OutBatches, List<PipelineBatch> ErrBatches) ExecuteInCollectibleAlc(
        string assemblyPath,
        string componentName,
        bool isSynchronous,
        PipelineSchema outSchema,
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
            return ((long, List<PipelineBatch>, List<PipelineBatch>))invokeMethod.Invoke(
                null,
                [compType, isSynchronous, outSchema, errSchema, inScriptSchema, outScriptSchema, incomingBatches, compCtx])!;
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

    private static (long RowsOut, List<PipelineBatch> OutBatches, List<PipelineBatch> ErrBatches) RunTypedTransform<TRow>(
        Type componentType,
        bool isSynchronous,
        PipelineSchema outSchema,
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

        var outBatches = new List<PipelineBatch>();
        var errBatches = new List<PipelineBatch>();
        long totalOut = 0;

        var asyncBuffer = new VariaOutputBuffer<TRow>(
            outScriptSchema,
            outputId: 0,
            maxRowsPerBatch: compCtx.BatchSize,
            flushBatch: rows =>
            {
                if (rows.Count == 0) return;
                outBatches.Add(PipelineBatch.FromScriptRows(outSchema, rows));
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
                var okRows = new List<TRow>(inRows.Count);
                var badRows = new List<TRow>();
                for (var r = 0; r < inRows.Count; r++)
                {
                    if (inRows[r].DirectedOutputId < 0)
                    {
                        badRows.Add(inRows[r]);
                    }
                    else
                    {
                        okRows.Add(inRows[r]);
                    }
                }
                if (okRows.Count > 0)
                {
                    outBatches.Add(PipelineBatch.FromScriptRows(outSchema, okRows));
                    totalOut += okRows.Count;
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
                outBatches.Add(PipelineBatch.FromScriptRows(outSchema, asyncBuffer.Rows));
                totalOut += asyncBuffer.Count;
            }
        }

        instance.PostExecute(compCtx);
        return (totalOut, outBatches, errBatches);
    }
}
