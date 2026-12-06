using System.Reflection;
using System.Runtime.CompilerServices;
using Varia.Ssis.ScriptSdk;

namespace Varia.Ssis.Engine.DataFlow.Destinations;

/// <summary>
/// Executes a Tier B <c>.NET</c> <see cref="VariaDestinationComponent{TRow}"/> in-process inside a collectible
/// <see cref="Tasks.TierBScriptLoadContext"/>, lazily projecting incoming columnar <see cref="PipelineBatch"/>es
/// to <see cref="SsisRow"/> only at the Script Component boundary and unloading cleanly.
/// </summary>
public sealed class ScriptDestinationOperator : IPipelineOperator
{
    public async Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken)
    {
        var input = context.GetPrimaryInput();
        if (input is null) return 0;

        string? tempDir = null;
        var eventSink = new BufferedSsisEventSink();
        SsisVariableBag? variableBag = null;
        try
        {
            var batches = new List<PipelineBatch>();
            await foreach (var batch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
            {
                if (batch.RowCount > 0) batches.Add(batch);
            }

            var (assemblyPath, stagedDir, roVars, rwVars) = ScriptComponentHostHelper.ResolveAssemblyAndBindings(context);
            tempDir = stagedDir;
            variableBag = ScriptComponentHostHelper.BuildVariableBag(context, roVars, rwVars);
            var connections = context.TaskContext.RuntimeState.Connections.BuildScriptDescriptors(
                expr => context.TaskContext.RuntimeState.EvaluateStringExpression(expr, context.TaskContext.Scope));

            var inputScriptSchema = input.Schema.ToScriptColumnSchemas();
            var compCtx = new SsisComponentContext(
                context.Component.Name,
                variableBag,
                eventSink,
                inputColumns: inputScriptSchema,
                outputColumns: [],
                connections: connections,
                batchSize: context.ComputeBatchCapacity(input.Schema),
                cancellationToken: cancellationToken);

            var consumed = ExecuteInCollectibleAlc(assemblyPath, context.Component.Name, inputScriptSchema, batches, compCtx);
            ScriptComponentHostHelper.FlushEventsAndSyncVariables(context, eventSink, variableBag, succeeded: true);
            return consumed;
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
        IReadOnlyList<SsisColumnSchema> inputScriptSchema,
        IReadOnlyList<PipelineBatch> batches,
        SsisComponentContext compCtx)
    {
        var (compType, rowType, alc, weakRef) = ScriptComponentHostHelper.LoadComponentType(
            assemblyPath,
            componentName,
            typeof(VariaDestinationComponent<>));

        try
        {
            var invokeMethod = typeof(ScriptDestinationOperator)
                .GetMethod(nameof(RunTypedDestination), BindingFlags.NonPublic | BindingFlags.Static)!
                .MakeGenericMethod(rowType);
            return (long)invokeMethod.Invoke(null, [compType, inputScriptSchema, batches, compCtx])!;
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

    private static long RunTypedDestination<TRow>(
        Type componentType,
        IReadOnlyList<SsisColumnSchema> inputScriptSchema,
        IReadOnlyList<PipelineBatch> batches,
        SsisComponentContext compCtx) where TRow : SsisRow, new()
    {
        if (Activator.CreateInstance(componentType) is not VariaDestinationComponent<TRow> instance)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.ScriptLoadError,
                $"Failed to instantiate Tier B VariaDestinationComponent '{componentType.FullName}'.");
        }

        long total = 0;
        instance.PreExecute(compCtx);
        for (var i = 0; i < batches.Count; i++)
        {
            compCtx.CancellationToken.ThrowIfCancellationRequested();
            var rows = batches[i].ProjectToScriptRows<TRow>(inputScriptSchema);
            instance.ProcessBatch(rows, compCtx);
            total += rows.Count;
        }
        instance.PostExecute(compCtx);
        return total;
    }
}
