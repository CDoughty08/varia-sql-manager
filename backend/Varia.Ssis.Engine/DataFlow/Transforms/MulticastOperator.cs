namespace Varia.Ssis.Engine.DataFlow.Transforms;

/// <summary>
/// SSIS Multicast transform: broadcasts every incoming columnar <see cref="PipelineBatch"/>
/// to all connected downstream outputs via zero-copy shared batch views.
/// </summary>
public sealed class MulticastOperator : IPipelineOperator
{
    public async Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken)
    {
        var input = context.GetPrimaryInput();
        if (input is null) return 0;

        var outputs = context.Outputs.Where(o => !o.Output.IsErrorOut).Select(o => o.Channel).ToList();
        long totalRows = 0;

        await foreach (var batch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
        {
            cancellationToken.ThrowIfCancellationRequested();
            totalRows += batch.RowCount;

            if (outputs.Count == 1)
            {
                await outputs[0].WriteBatchAsync(batch, cancellationToken).ConfigureAwait(false);
            }
            else if (outputs.Count > 1)
            {
                // Broadcast zero-copy shared views so each branch has an independent EndOfRowset flag and shared-buffer marker.
                var tasks = new Task[outputs.Count];
                for (var i = 0; i < outputs.Count; i++)
                {
                    tasks[i] = outputs[i].WriteBatchAsync(batch.ShareView(), cancellationToken).AsTask();
                }
                await Task.WhenAll(tasks).ConfigureAwait(false);
            }
        }

        return totalRows;
    }
}
