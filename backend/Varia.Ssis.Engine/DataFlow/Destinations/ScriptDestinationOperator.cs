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
        var input = context.GetPrimaryInput() ?? throw new SsisEngineException(
            SsisEngineErrorCodes.DataFlowFailed, $"Script Destination '{context.Component.Name}' needs a connected input.");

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

            // P1-37: Stream incoming batches one at a time through the collectible ALC instead of buffering all rows in RAM.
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

            cancellationToken.ThrowIfCancellationRequested();
            var consumed = await Task.Run(
                () => ExecuteInCollectibleAlc(assemblyPath, context.Component.Name, inputScriptSchema, ReadNextBatch, compCtx, context.TaskContext.RuntimeState.Options.ScriptComponentUnloadHook),
                CancellationToken.None).ConfigureAwait(false);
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
        Func<PipelineBatch?> readNextBatch,
        SsisComponentContext compCtx,
        Action<string, WeakReference>? unloadHook)
    {
        var (compType, rowType, alc, weakRef) = ScriptComponentHostHelper.LoadComponentType(
            assemblyPath,
            componentName,
            typeof(VariaDestinationComponent<>),
            unloadHook);

        try
        {
            var invokeMethod = typeof(ScriptDestinationOperator)
                .GetMethod(nameof(RunTypedDestination), BindingFlags.NonPublic | BindingFlags.Static)!
                .MakeGenericMethod(rowType);
            return (long)invokeMethod.Invoke(null, [compType, inputScriptSchema, readNextBatch, compCtx])!;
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

    private static long RunTypedDestination<TRow>(
        Type componentType,
        IReadOnlyList<SsisColumnSchema> inputScriptSchema,
        Func<PipelineBatch?> readNextBatch,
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
        var primaryFailed = false;
        try
        {
            PipelineBatch? batch;
            while ((batch = readNextBatch()) is not null)
            {
                compCtx.CancellationToken.ThrowIfCancellationRequested();
                var rows = batch.ProjectToScriptRows<TRow>(inputScriptSchema);
                instance.ProcessBatch(rows, compCtx);
                total += rows.Count;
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
