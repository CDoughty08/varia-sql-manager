namespace Varia.Ssis.Engine.DataFlow.Transforms;

/// <summary>
/// SSIS Merge Join transform: performs streaming sorted <c>Inner</c> (2), <c>LeftOuter</c> (1),
/// and <c>FullOuter</c> (0) joins over two sorted inputs, supporting <c>NumKeyColumns</c>,
/// <c>TreatNullsAsEqual</c>, and duplicate join keys on both sides (full cartesian group emit).
/// </summary>
public sealed class MergeJoinOperator : IPipelineOperator
{
    private const int JoinFullOuter = 0;
    private const int JoinLeftOuter = 1;
    private const int JoinInner = 2;

    private sealed record OutputColBinding(int OutputOrdinal, bool FromRight, int SourceOrdinal);

    public async Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken)
    {
        var primaryOut = context.GetPrimaryOutput();
        if (primaryOut is null || context.Inputs.Count < 2)
        {
            await context.DrainAllInputsAsync(cancellationToken).ConfigureAwait(false);
            return 0;
        }

        var leftIn = context.Inputs[0];
        var rightIn = context.Inputs[1];
        var outSchema = primaryOut.Schema;
        var batchCap = context.ComputeBatchCapacity(outSchema);

        var joinType = ParseJoinType(context.GetProperty("JoinType"));
        var treatNullsAsEqual = context.GetBoolProperty("TreatNullsAsEqual", true);
        var leftKeys = MergeOperator.ExtractSortKeys(leftIn.Channel.Schema);
        var rightKeys = MergeOperator.ExtractSortKeys(rightIn.Channel.Schema);

        var numKeys = context.GetIntProperty("NumKeyColumns", Math.Min(leftKeys.Count, rightKeys.Count));
        if (numKeys <= 0) numKeys = Math.Min(leftKeys.Count, rightKeys.Count);
        if (numKeys == 0 && leftIn.Channel.Schema.Count > 0 && rightIn.Channel.Schema.Count > 0)
        {
            leftKeys = [new SortKeySpec(0, false, false)];
            rightKeys = [new SortKeySpec(0, false, false)];
            numKeys = 1;
        }
        numKeys = Math.Min(numKeys, Math.Min(leftKeys.Count, rightKeys.Count));
        var leftKeySlice = leftKeys.Take(numKeys).ToList();
        var rightKeySlice = rightKeys.Take(numKeys).ToList();

        var bindings = BuildOutputBindings(context, leftIn.Channel.Schema, rightIn.Channel.Schema, outSchema);

        var leftCursor = new MergeOperator.ChannelRowCursor(leftIn.Channel);
        var rightCursor = new MergeOperator.ChannelRowCursor(rightIn.Channel);

        var hasLeft = await leftCursor.MoveNextAsync(cancellationToken).ConfigureAwait(false);
        var hasRight = await rightCursor.MoveNextAsync(cancellationToken).ConfigureAwait(false);

        var outBatch = new PipelineBatch(outSchema, batchCap);
        long emitted = 0;

        async ValueTask EmitCombinedAsync(PipelineBatch? lb, int lr, PipelineBatch? rb, int rr)
        {
            var dst = outBatch.AllocateRow();
            for (var i = 0; i < bindings.Count; i++)
            {
                var b = bindings[i];
                if (!b.FromRight)
                {
                    if (lb is not null && b.SourceOrdinal >= 0)
                        outBatch.Columns[b.OutputOrdinal].CopyCellFrom(dst, lb.Columns[b.SourceOrdinal], lr);
                    else
                        outBatch.Columns[b.OutputOrdinal].SetNull(dst);
                }
                else
                {
                    if (rb is not null && b.SourceOrdinal >= 0)
                        outBatch.Columns[b.OutputOrdinal].CopyCellFrom(dst, rb.Columns[b.SourceOrdinal], rr);
                    else
                        outBatch.Columns[b.OutputOrdinal].SetNull(dst);
                }
            }
            outBatch.CommitRowEstimatedBytes(dst);
            emitted++;

            if (outBatch.IsFull)
            {
                await primaryOut.WriteBatchAsync(outBatch, cancellationToken).ConfigureAwait(false);
                outBatch = new PipelineBatch(outSchema, batchCap);
            }
        }

        while (hasLeft && hasRight)
        {
            cancellationToken.ThrowIfCancellationRequested();

            var leftHasNull = !treatNullsAsEqual && HasNullKey(leftCursor.Batch!, leftCursor.Row, leftKeySlice, numKeys);
            var rightHasNull = !treatNullsAsEqual && HasNullKey(rightCursor.Batch!, rightCursor.Row, rightKeySlice, numKeys);

            var cmp = MergeOperator.CompareCursors(leftCursor, leftKeySlice, rightCursor, rightKeySlice, numKeys);
            if (leftHasNull || rightHasNull)
            {
                // Preserve sorted order even on multi-key partial NULLs (e.g., (1, NULL) vs (0, 5)) while never joining NULL keys.
                if (cmp <= 0)
                {
                    if (joinType is JoinLeftOuter or JoinFullOuter)
                    {
                        await EmitCombinedAsync(leftCursor.Batch, leftCursor.Row, null, -1).ConfigureAwait(false);
                    }
                    hasLeft = await leftCursor.MoveNextAsync(cancellationToken).ConfigureAwait(false);
                }
                else
                {
                    if (joinType == JoinFullOuter)
                    {
                        await EmitCombinedAsync(null, -1, rightCursor.Batch, rightCursor.Row).ConfigureAwait(false);
                    }
                    hasRight = await rightCursor.MoveNextAsync(cancellationToken).ConfigureAwait(false);
                }
                continue;
            }

            if (cmp < 0)
            {
                if (joinType is JoinLeftOuter or JoinFullOuter)
                {
                    await EmitCombinedAsync(leftCursor.Batch, leftCursor.Row, null, -1).ConfigureAwait(false);
                }
                hasLeft = await leftCursor.MoveNextAsync(cancellationToken).ConfigureAwait(false);
            }
            else if (cmp > 0)
            {
                if (joinType == JoinFullOuter)
                {
                    await EmitCombinedAsync(null, -1, rightCursor.Batch, rightCursor.Row).ConfigureAwait(false);
                }
                hasRight = await rightCursor.MoveNextAsync(cancellationToken).ConfigureAwait(false);
            }
            else
            {
                // Equal key group: collect all consecutive matching rows from left and right to emit full M x N matches.
                var leftGroup = new PipelineBatch(leftIn.Channel.Schema, 16);
                var anchorLeft = new PipelineBatch(leftIn.Channel.Schema, 1);
                anchorLeft.AppendRowCopy(leftCursor.Batch!, leftCursor.Row);

                var leftRows = new List<PipelineBatch>();
                while (hasLeft && PipelineValueComparer.CompareRowsByKeys(anchorLeft, 0, leftCursor.Batch!, leftCursor.Row, leftKeySlice) == 0)
                {
                    if (leftGroup.IsFull)
                    {
                        leftRows.Add(leftGroup);
                        leftGroup = new PipelineBatch(leftIn.Channel.Schema, 64);
                    }
                    leftGroup.AppendRowCopy(leftCursor.Batch!, leftCursor.Row);
                    hasLeft = await leftCursor.MoveNextAsync(cancellationToken).ConfigureAwait(false);
                }
                if (leftGroup.RowCount > 0) leftRows.Add(leftGroup);

                var rightGroup = new PipelineBatch(rightIn.Channel.Schema, 16);
                var anchorRight = new PipelineBatch(rightIn.Channel.Schema, 1);
                anchorRight.AppendRowCopy(rightCursor.Batch!, rightCursor.Row);

                var rightRows = new List<PipelineBatch>();
                while (hasRight && PipelineValueComparer.CompareRowsByKeys(anchorRight, 0, rightCursor.Batch!, rightCursor.Row, rightKeySlice) == 0)
                {
                    if (rightGroup.IsFull)
                    {
                        rightRows.Add(rightGroup);
                        rightGroup = new PipelineBatch(rightIn.Channel.Schema, 64);
                    }
                    rightGroup.AppendRowCopy(rightCursor.Batch!, rightCursor.Row);
                    hasRight = await rightCursor.MoveNextAsync(cancellationToken).ConfigureAwait(false);
                }
                if (rightGroup.RowCount > 0) rightRows.Add(rightGroup);

                foreach (var lb in leftRows)
                {
                    for (var lr = 0; lr < lb.RowCount; lr++)
                    {
                        foreach (var rb in rightRows)
                        {
                            for (var rr = 0; rr < rb.RowCount; rr++)
                            {
                                await EmitCombinedAsync(lb, lr, rb, rr).ConfigureAwait(false);
                            }
                        }
                    }
                }
            }
        }

        while (hasLeft)
        {
            if (joinType is JoinLeftOuter or JoinFullOuter)
            {
                await EmitCombinedAsync(leftCursor.Batch, leftCursor.Row, null, -1).ConfigureAwait(false);
            }
            hasLeft = await leftCursor.MoveNextAsync(cancellationToken).ConfigureAwait(false);
        }

        while (hasRight)
        {
            if (joinType == JoinFullOuter)
            {
                await EmitCombinedAsync(null, -1, rightCursor.Batch, rightCursor.Row).ConfigureAwait(false);
            }
            hasRight = await rightCursor.MoveNextAsync(cancellationToken).ConfigureAwait(false);
        }

        outBatch.EndOfRowset = true;
        await primaryOut.WriteBatchAsync(outBatch, cancellationToken).ConfigureAwait(false);
        return emitted;
    }

    private static bool HasNullKey(PipelineBatch batch, int row, IReadOnlyList<SortKeySpec> keys, int numKeys)
    {
        for (var k = 0; k < numKeys; k++)
        {
            if (batch.Columns[keys[k].ColumnIndex].IsNull(row)) return true;
        }
        return false;
    }

    private static int ParseJoinType(string? raw) => (raw ?? "2").Trim().ToUpperInvariant() switch
    {
        "0" or "FULL" or "FULLOUTER" => JoinFullOuter,
        "1" or "LEFT" or "LEFTOUTER" => JoinLeftOuter,
        _ => JoinInner,
    };

    private static List<OutputColBinding> BuildOutputBindings(
        PipelineOperatorContext context,
        PipelineSchema leftSchema,
        PipelineSchema rightSchema,
        PipelineSchema outSchema)
    {
        var bindings = new List<OutputColBinding>(outSchema.Count);
        var primaryOutDef = context.Component.Outputs.FirstOrDefault(o => !o.IsErrorOut);

        for (var i = 0; i < outSchema.Count; i++)
        {
            var col = outSchema[i];
            var oc = primaryOutDef?.OutputColumns.ElementAtOrDefault(i);
            var inputColId = oc is not null ? PipelineOperatorContext.GetColumnProperty(oc, "InputColumnID") : null;
            var resolved = false;

            if (!string.IsNullOrWhiteSpace(inputColId))
            {
                // Match against input column RefId/Id on left or right input definition
                var norm = DataConversionOperator.UnwrapLineageSyntax(inputColId);
                for (var side = 0; side < 2 && side < context.Component.Inputs.Count; side++)
                {
                    var match = context.Component.Inputs[side].InputColumns.FirstOrDefault(ic =>
                        ic.RefId.Equals(norm, StringComparison.OrdinalIgnoreCase)
                        || ic.Id.Equals(norm, StringComparison.OrdinalIgnoreCase)
                        || (ic.LineageId?.Equals(norm, StringComparison.OrdinalIgnoreCase) ?? false));
                    if (match is not null)
                    {
                        var sideSchema = side == 0 ? leftSchema : rightSchema;
                        if (sideSchema.TryResolveOrdinal(match.LineageId, match.CachedName ?? match.Name, out var sOrd))
                        {
                            bindings.Add(new OutputColBinding(i, FromRight: side == 1, sOrd));
                            resolved = true;
                            break;
                        }
                    }
                }
            }

            if (!resolved)
            {
                if (leftSchema.TryResolveOrdinal(col.LineageId, col.Name, out var lOrd))
                {
                    bindings.Add(new OutputColBinding(i, FromRight: false, lOrd));
                }
                else if (rightSchema.TryResolveOrdinal(col.LineageId, col.Name, out var rOrd))
                {
                    bindings.Add(new OutputColBinding(i, FromRight: true, rOrd));
                }
                else
                {
                    bindings.Add(new OutputColBinding(i, FromRight: false, -1));
                }
            }
        }

        return bindings;
    }
}
