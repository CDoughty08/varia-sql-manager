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
        if (primaryOut is null)
        {
            await context.DrainAllInputsAsync(cancellationToken).ConfigureAwait(false);
            return 0;
        }

        var outSchema = primaryOut.Schema;
        long totalRows = 0;

        if (context.Inputs.Count > 0)
        {
            // Drain all N inputs concurrently so diamond topologies (e.g., Multicast -> 2 branches -> UnionAll)
            // never deadlock on bounded channel backpressure!
            using var writeGate = new SemaphoreSlim(1, 1);
            using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            var ct = linkedCts.Token;
            var inputTasks = new Task[context.Inputs.Count];

            for (var i = 0; i < context.Inputs.Count; i++)
            {
                var connectedIn = context.Inputs[i];
                var colMap = BuildInputToOutputMap(connectedIn, outSchema);
                inputTasks[i] = Task.Run(async () =>
                {
                    try
                    {
                        long localCount = 0;

                        await foreach (var inBatch in connectedIn.Channel.Reader.ReadAllAsync(ct).ConfigureAwait(false))
                        {
                            ct.ThrowIfCancellationRequested();
                            var rowCount = inBatch.RowCount;
                            if (rowCount == 0) continue;

                            var outCols = new PipelineColumnBuffer[outSchema.Count];
                            for (var c = 0; c < outSchema.Count; c++)
                            {
                                var srcOrd = colMap[c];
                                if (srcOrd >= 0 && srcOrd < inBatch.Columns.Length
                                    && inBatch.Columns[srcOrd].Column.DataType.Equals(outSchema[c].DataType))
                                {
                                    outCols[c] = inBatch.Columns[srcOrd].ShareAs(outSchema[c]);
                                }
                                else
                                {
                                    var buf = new PipelineColumnBuffer(outSchema[c], rowCount);
                                    if (srcOrd >= 0 && srcOrd < inBatch.Columns.Length)
                                    {
                                        buf.CopyRangeFrom(0, inBatch.Columns[srcOrd], 0, rowCount);
                                    }
                                    outCols[c] = buf;
                                }
                            }

                            var projected = new PipelineBatch(outSchema, outCols, rowCount, rowCount, 0);
                            projected.RecomputeEstimatedBytes();
                            localCount += rowCount;

                            await writeGate.WaitAsync(ct).ConfigureAwait(false);
                            try
                            {
                                await primaryOut.WriteBatchAsync(projected, ct).ConfigureAwait(false);
                            }
                            finally
                            {
                                writeGate.Release();
                            }
                        }

                        Interlocked.Add(ref totalRows, localCount);
                    }
                    catch
                    {
                        try { linkedCts.Cancel(); } catch { }
                        throw;
                    }
                }, ct);
            }

            await Task.WhenAll(inputTasks).ConfigureAwait(false);
        }

        var eosBatch = new PipelineBatch(outSchema, 1) { EndOfRowset = true };
        await primaryOut.WriteBatchAsync(eosBatch, cancellationToken).ConfigureAwait(false);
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
