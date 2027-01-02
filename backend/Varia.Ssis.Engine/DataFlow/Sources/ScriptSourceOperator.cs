using System.Reflection;
using System.Runtime.CompilerServices;
using Varia.Ssis.ScriptSdk;

namespace Varia.Ssis.Engine.DataFlow.Sources;

/// <summary>
/// Executes a Tier B <c>.NET</c> <see cref="VariaSourceComponent{TRow}"/> in-process inside a collectible
/// <see cref="Tasks.TierBScriptLoadContext"/>, delegating <c>Varia.Ssis.ScriptSdk</c> to
/// <see cref="System.Runtime.Loader.AssemblyLoadContext.Default"/> and projecting emitted
/// <see cref="VariaOutputBuffer{TRow}"/> rows lazily into columnar <see cref="PipelineBatch"/>es.
/// </summary>
public sealed class ScriptSourceOperator : IPipelineOperator
{
    public async Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken)
    {
        var primaryOut = context.GetPrimaryOutput();

        string? tempDir = null;
        var eventSink = new BufferedSsisEventSink();
        SsisVariableBag? variableBag = null;
        try
        {
            var (assemblyPath, stagedDir, roVars, rwVars) = ScriptComponentHostHelper.ResolveAssemblyAndBindings(context);
            tempDir = stagedDir;
            variableBag = ScriptComponentHostHelper.BuildVariableBag(context, roVars, rwVars);
            var connections = context.TaskContext.RuntimeState.Connections.BuildScriptDescriptors(
                expr => context.TaskContext.RuntimeState.EvaluateStringExpression(expr, context.TaskContext.Scope));

            var outSchema = primaryOut?.Schema ?? context.GetOutputSchema(
                context.Component.Outputs.FirstOrDefault(o => !o.IsErrorOut)
                ?? throw new SsisEngineException(SsisEngineErrorCodes.DataFlowFailed,
                    $"Script Source '{context.Component.Name}' has no output definition."));
            var outScriptSchema = outSchema.ToScriptColumnSchemas();
            var batchSize = context.ComputeBatchCapacity(outSchema);
            var compCtx = new SsisComponentContext(
                context.Component.Name,
                variableBag,
                eventSink,
                inputColumns: [],
                outputColumns: outScriptSchema,
                connections: connections,
                batchSize: batchSize,
                cancellationToken: cancellationToken);

            // P1-37: Stream emitted batches incrementally directly into primaryOut instead of buffering
            // the entire output dataset in RAM, while keeping collectible ALC execution isolated in a
            // synchronous [MethodImpl(MethodImplOptions.NoInlining)] frame so WeakReference unload is deterministic.
            void EmitBatch(PipelineBatch batch)
            {
                primaryOut!.WriteBatchAsync(batch, cancellationToken).AsTask().GetAwaiter().GetResult();
            }

            cancellationToken.ThrowIfCancellationRequested();
            var rowsEmitted = await Task.Run(
                () => ExecuteInCollectibleAlc(assemblyPath, context.Component.Name, outSchema, outScriptSchema, compCtx, primaryOut is null ? null : EmitBatch, context.TaskContext.RuntimeState.Options.ScriptComponentUnloadHook),
                CancellationToken.None).ConfigureAwait(false);

            ScriptComponentHostHelper.FlushEventsAndSyncVariables(context, eventSink, variableBag, succeeded: true);
            if (primaryOut is null) return 0;
            await primaryOut.WriteBatchAsync(new PipelineBatch(outSchema, 1) { EndOfRowset = true }, cancellationToken).ConfigureAwait(false);
            return rowsEmitted;
        }
        catch
        {
            if (variableBag is not null)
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

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static long ExecuteInCollectibleAlc(
        string assemblyPath,
        string componentName,
        PipelineSchema outSchema,
        IReadOnlyList<SsisColumnSchema> outScriptSchema,
        SsisComponentContext compCtx,
        Action<PipelineBatch>? emitBatch,
        Action<string, WeakReference>? unloadHook)
    {
        var (compType, rowType, alc, weakRef) = ScriptComponentHostHelper.LoadComponentType(
            assemblyPath,
            componentName,
            typeof(VariaSourceComponent<>),
            unloadHook);

        try
        {
            var invokeMethod = typeof(ScriptSourceOperator)
                .GetMethod(nameof(RunTypedSource), BindingFlags.NonPublic | BindingFlags.Static)!
                .MakeGenericMethod(rowType);
            return (long)invokeMethod.Invoke(null, [compType, outSchema, outScriptSchema, compCtx, emitBatch])!;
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

    private static long RunTypedSource<TRow>(
        Type componentType,
        PipelineSchema outSchema,
        IReadOnlyList<SsisColumnSchema> outScriptSchema,
        SsisComponentContext compCtx,
        Action<PipelineBatch>? emitBatch) where TRow : SsisRow, new()
    {
        if (Activator.CreateInstance(componentType) is not VariaSourceComponent<TRow> instance)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.ScriptLoadError,
                $"Failed to instantiate Tier B VariaSourceComponent '{componentType.FullName}'.");
        }

        long total = 0;

        var buffer = new VariaOutputBuffer<TRow>(
            outScriptSchema,
            outputId: 0,
            maxRowsPerBatch: compCtx.BatchSize,
            flushBatch: rows =>
            {
                if (rows.Count == 0) return;
                compCtx.CancellationToken.ThrowIfCancellationRequested();
                emitBatch?.Invoke(PipelineBatch.FromScriptRows(outSchema, rows));
                total += rows.Count;
            });

        instance.PreExecute(compCtx);
        var primaryFailed = false;
        try
        {
            instance.CreateNewOutputRows(buffer, compCtx);
            buffer.SetEndOfRowset();
            if (buffer.Count > 0)
            {
                compCtx.CancellationToken.ThrowIfCancellationRequested();
                emitBatch?.Invoke(PipelineBatch.FromScriptRows(outSchema, buffer.Rows));
                total += buffer.Count;
            }
        }
        catch
        {
            primaryFailed = true;
            throw;
        }
        finally
        {
            if (primaryFailed)
            {
                try { instance.PostExecute(compCtx); } catch { }
            }
            else
            {
                instance.PostExecute(compCtx);
            }
        }

        return total;
    }
}
