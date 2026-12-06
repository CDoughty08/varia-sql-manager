namespace Varia.Ssis.Engine.DataFlow.Transforms;

/// <summary>
/// SSIS Row Count transform: passes all batches through unchanged and writes the final
/// accumulated row count to the configured SSIS <c>VariableName</c> upon completion.
/// </summary>
public sealed class RowCountOperator : IPipelineOperator
{
    public async Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken)
    {
        var input = context.GetPrimaryInput();
        if (input is null) return 0;

        var primaryOut = context.GetPrimaryOutput();
        var variableName = context.GetProperty("VariableName");
        long totalRows = 0;

        await foreach (var batch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
        {
            cancellationToken.ThrowIfCancellationRequested();
            totalRows += batch.RowCount;

            if (primaryOut is not null)
            {
                await primaryOut.WriteBatchAsync(batch, cancellationToken).ConfigureAwait(false);
            }
        }

        if (!string.IsNullOrWhiteSpace(variableName))
        {
            context.TaskContext.RuntimeState.SetVariableValue(context.TaskContext.Scope, variableName.Trim(), totalRows);
        }

        return totalRows;
    }
}
