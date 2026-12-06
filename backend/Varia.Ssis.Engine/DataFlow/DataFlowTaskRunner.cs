using Varia.Ssis.Core;
using Varia.Ssis.Engine.Tasks;

namespace Varia.Ssis.Engine.DataFlow;

/// <summary>
/// Control Flow task runner for <c>Microsoft.Pipeline</c> (Data Flow Task), wiring the
/// vectorized columnar <see cref="PipelineExecutor"/> into <see cref="ControlFlow.SsisEngineExecutor"/>
/// with <c>DelayValidation</c>, cancellation, variable write-back, live path row counts, and
/// native in-process Live Data Viewers.
/// </summary>
public sealed class DataFlowTaskRunner : ISsisTaskRunner
{
    public bool CanHandle(DtsxExecutable executable) =>
        executable.DataFlow is not null
        || TaskXmlHelper.MatchesCreationName(executable, "Microsoft.Pipeline", "SSIS.Pipeline", "DTS.Pipeline");

    public async Task<SsisTaskExecutionOutcome> ExecuteAsync(SsisTaskExecutionContext context, CancellationToken cancellationToken)
    {
        var pipeline = context.Executable.DataFlow;
        if (pipeline is null)
        {
            return SsisTaskExecutionOutcome.Success(rowsProcessed: 0);
        }

        // Honor DelayValidation: when DelayValidation=false (default), validate all component types upfront.
        var delayValidation = ReadDelayValidation(context);
        if (!delayValidation)
        {
            foreach (var comp in pipeline.Components)
            {
                PipelineExecutor.ResolveOperator(comp);
            }
        }

        var executor = new PipelineExecutor();
        var rows = await executor.ExecuteAsync(pipeline, context, cancellationToken).ConfigureAwait(false);
        return SsisTaskExecutionOutcome.Success(rowsProcessed: rows);
    }

    private static bool ReadDelayValidation(SsisTaskExecutionContext context)
    {
        if (context.PropertyOverrides.TryGetValue("DelayValidation", out var ov) && !ov.IsNull)
        {
            return TaskXmlHelper.ParseBool(ov.FormatDisplay(), false);
        }
        foreach (var pair in context.Executable.UnknownAttributes)
        {
            if (pair.Key.LocalName.Equals("DelayValidation", StringComparison.OrdinalIgnoreCase))
            {
                return TaskXmlHelper.ParseBool(pair.Value, false);
            }
        }
        return false;
    }
}
