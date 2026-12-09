namespace Varia.Ssis.Engine.DataFlow.Transforms;

/// <summary>
/// SSIS Copy Column transform: duplicates specified input columns into newly added output columns.
/// </summary>
public sealed class CopyColumnOperator : IPipelineOperator
{
    public async Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken)
    {
        var input = context.GetPrimaryInput();
        var primaryOut = context.GetPrimaryOutput();
        if (input is null) return 0;
        if (primaryOut is null)
        {
            await context.DrainAllInputsAsync(cancellationToken).ConfigureAwait(false);
            return 0;
        }

        var outSchema = primaryOut.Schema;
        var colMap = PipelineBatch.BuildColumnMap(input.Schema, outSchema);

        // Bind Copy Column output columns via CopyColumnId property -> source input lineage ID.
        var primaryOutDef = context.Component.Outputs.FirstOrDefault(o => !o.IsErrorOut);
        if (primaryOutDef is not null)
        {
            foreach (var oc in primaryOutDef.OutputColumns)
            {
                var copyFrom = PipelineOperatorContext.GetColumnProperty(oc, "CopyColumnId");
                if (string.IsNullOrWhiteSpace(copyFrom)) continue;
                var normalized = DataConversionOperator.UnwrapLineageSyntax(copyFrom);
                if (input.Schema.TryResolveOrdinal(normalized, normalized, out var srcOrd)
                    && outSchema.TryResolveOrdinal(oc.LineageId, oc.Name, out var dstOrd))
                {
                    colMap[dstOrd] = srcOrd;
                }
            }
        }

        long totalRows = 0;
        await foreach (var inBatch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (inBatch.RowCount == 0 && !inBatch.EndOfRowset) continue;

            var rowCount = inBatch.RowCount;
            var outCols = new PipelineColumnBuffer[outSchema.Count];
            for (var c = 0; c < outSchema.Count; c++)
            {
                var srcOrd = colMap[c];
                if (srcOrd >= 0 && srcOrd < inBatch.Columns.Length && inBatch.Columns[srcOrd].Column.DataType.Equals(outSchema[c].DataType))
                {
                    outCols[c] = inBatch.Columns[srcOrd].ShareAs(outSchema[c]);
                }
                else
                {
                    var buf = new PipelineColumnBuffer(outSchema[c], Math.Max(1, rowCount));
                    if (srcOrd >= 0 && srcOrd < inBatch.Columns.Length && rowCount > 0)
                    {
                        buf.CopyRangeFrom(0, inBatch.Columns[srcOrd], 0, rowCount);
                    }
                    outCols[c] = buf;
                }
            }
            var outBatch = new PipelineBatch(outSchema, outCols, Math.Max(1, rowCount), rowCount, 0);
            outBatch.RecomputeEstimatedBytes();
            outBatch.EndOfRowset = inBatch.EndOfRowset;
            totalRows += rowCount;
            await primaryOut.WriteBatchAsync(outBatch, cancellationToken).ConfigureAwait(false);
        }

        return totalRows;
    }
}
