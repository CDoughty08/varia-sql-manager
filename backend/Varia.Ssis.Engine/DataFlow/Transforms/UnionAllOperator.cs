namespace Varia.Ssis.Engine.DataFlow.Transforms;

/// <summary>
/// SSIS Union All transform: combines N input streams into a single unified output schema,
/// aligning columns by explicit <c>OutputColumnLineageID</c> mappings (or name fallback) and
/// NULL-filling unmapped columns.
/// </summary>
public sealed class UnionAllOperator : IPipelineOperator
{
    public async Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken)
    {
        var primaryOut = context.GetPrimaryOutput();
        if (primaryOut is null) return 0;

        var outSchema = primaryOut.Schema;
        var batchCap = context.ComputeBatchCapacity(outSchema);
        var outBatch = new PipelineBatch(outSchema, batchCap);
        long totalRows = 0;

        foreach (var connectedIn in context.Inputs)
        {
            var colMap = BuildInputToOutputMap(connectedIn, outSchema);

            await foreach (var inBatch in connectedIn.Channel.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
            {
                cancellationToken.ThrowIfCancellationRequested();
                for (var r = 0; r < inBatch.RowCount; r++)
                {
                    outBatch.AppendRowCopy(inBatch, r, colMap);
                    totalRows++;
                    if (outBatch.IsFull)
                    {
                        await primaryOut.WriteBatchAsync(outBatch, cancellationToken).ConfigureAwait(false);
                        outBatch = new PipelineBatch(outSchema, batchCap);
                    }
                }
            }
        }

        outBatch.EndOfRowset = true;
        await primaryOut.WriteBatchAsync(outBatch, cancellationToken).ConfigureAwait(false);
        return totalRows;
    }

    private static int[] BuildInputToOutputMap(ConnectedInput connectedIn, PipelineSchema outSchema)
    {
        var map = new int[outSchema.Count];
        Array.Fill(map, -1);

        var inSchema = connectedIn.Channel.Schema;
        var hasExplicitMappings = false;

        foreach (var ic in connectedIn.Input.InputColumns)
        {
            var targetLineage = PipelineOperatorContext.GetColumnProperty(ic, "OutputColumnLineageID");
            if (string.IsNullOrWhiteSpace(targetLineage)) continue;
            var normalized = DataConversionOperator.UnwrapLineageSyntax(targetLineage);
            if (outSchema.TryResolveOrdinal(normalized, normalized, out var dstOrd)
                && inSchema.TryResolveOrdinal(ic.LineageId, ic.CachedName ?? ic.Name, out var srcOrd))
            {
                map[dstOrd] = srcOrd;
                hasExplicitMappings = true;
            }
        }

        if (!hasExplicitMappings)
        {
            for (var dstOrd = 0; dstOrd < outSchema.Count; dstOrd++)
            {
                if (inSchema.TryResolveOrdinal(outSchema[dstOrd].LineageId, outSchema[dstOrd].Name, out var srcOrd))
                {
                    map[dstOrd] = srcOrd;
                }
            }
        }

        return map;
    }
}
