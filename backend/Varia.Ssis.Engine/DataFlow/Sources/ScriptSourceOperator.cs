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
        if (primaryOut is null) return 0;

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

            var outSchema = primaryOut.Schema;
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

            var (rowsEmitted, batches) = ExecuteInCollectibleAlc(assemblyPath, context.Component.Name, outSchema, outScriptSchema, compCtx);

            ScriptComponentHostHelper.FlushEventsAndSyncVariables(context, eventSink, variableBag, succeeded: true);

            if (batches.Count == 0)
            {
                await primaryOut.WriteBatchAsync(new PipelineBatch(outSchema, 1) { EndOfRowset = true }, cancellationToken).ConfigureAwait(false);
            }
            else
            {
                for (var i = 0; i < batches.Count; i++)
                {
                    if (i == batches.Count - 1) batches[i].EndOfRowset = true;
                    await primaryOut.WriteBatchAsync(batches[i], cancellationToken).ConfigureAwait(false);
                }
            }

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
    private static (long RowsEmitted, List<PipelineBatch> Batches) ExecuteInCollectibleAlc(
        string assemblyPath,
        string componentName,
        PipelineSchema outSchema,
        IReadOnlyList<SsisColumnSchema> outScriptSchema,
        SsisComponentContext compCtx)
    {
        var (compType, rowType, alc, weakRef) = ScriptComponentHostHelper.LoadComponentType(
            assemblyPath,
            componentName,
            typeof(VariaSourceComponent<>));

        try
        {
            var invokeMethod = typeof(ScriptSourceOperator)
                .GetMethod(nameof(RunTypedSource), BindingFlags.NonPublic | BindingFlags.Static)!
                .MakeGenericMethod(rowType);
            return ((long, List<PipelineBatch>))invokeMethod.Invoke(null, [compType, outSchema, outScriptSchema, compCtx])!;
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

    private static (long RowsEmitted, List<PipelineBatch> Batches) RunTypedSource<TRow>(
        Type componentType,
        PipelineSchema outSchema,
        IReadOnlyList<SsisColumnSchema> outScriptSchema,
        SsisComponentContext compCtx) where TRow : SsisRow, new()
    {
        if (Activator.CreateInstance(componentType) is not VariaSourceComponent<TRow> instance)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.ScriptLoadError,
                $"Failed to instantiate Tier B VariaSourceComponent '{componentType.FullName}'.");
        }

        var batches = new List<PipelineBatch>();
        long total = 0;

        var buffer = new VariaOutputBuffer<TRow>(
            outScriptSchema,
            outputId: 0,
            maxRowsPerBatch: compCtx.BatchSize,
            flushBatch: rows =>
            {
                if (rows.Count == 0) return;
                batches.Add(PipelineBatch.FromScriptRows(outSchema, rows));
                total += rows.Count;
            });

        instance.PreExecute(compCtx);
        instance.CreateNewOutputRows(buffer, compCtx);
        buffer.SetEndOfRowset();
        if (buffer.Count > 0)
        {
            batches.Add(PipelineBatch.FromScriptRows(outSchema, buffer.Rows));
            total += buffer.Count;
        }
        instance.PostExecute(compCtx);

        return (total, batches);
    }
}
