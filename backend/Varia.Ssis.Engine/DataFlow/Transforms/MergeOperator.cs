namespace Varia.Ssis.Engine.DataFlow.Transforms;

/// <summary>
/// SSIS Merge transform: merges two pre-sorted input streams into one sorted output stream
/// preserving the input sort key order.
/// </summary>
public sealed class MergeOperator : IPipelineOperator
{
    public async Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken)
    {
        var primaryOut = context.GetPrimaryOutput();
        if (primaryOut is null || context.Inputs.Count == 0)
        {
            await context.DrainAllInputsAsync(cancellationToken).ConfigureAwait(false);
            return 0;
        }

        var outSchema = primaryOut.Schema;
        var batchCap = context.ComputeBatchCapacity(outSchema);

        if (context.Inputs.Count == 1)
        {
            var singleMap = PipelineBatch.BuildColumnMap(context.Inputs[0].Channel.Schema, outSchema);
            long singleRows = 0;
            var sawEos = false;
            await foreach (var b in context.Inputs[0].Channel.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (b.RowCount == 0 && !b.EndOfRowset) continue;
                var outB = new PipelineBatch(outSchema, Math.Max(1, b.RowCount));
                for (var r = 0; r < b.RowCount; r++) { outB.AppendRowCopy(b, r, singleMap); singleRows++; }
                outB.EndOfRowset = b.EndOfRowset;
                if (b.EndOfRowset) sawEos = true;
                await primaryOut.WriteBatchAsync(outB, cancellationToken).ConfigureAwait(false);
            }
            if (!sawEos)
            {
                await primaryOut.WriteBatchAsync(new PipelineBatch(outSchema, 1) { EndOfRowset = true }, cancellationToken).ConfigureAwait(false);
            }
            return singleRows;
        }

        var leftIn = context.Inputs[0];
        var rightIn = context.Inputs[1];
        var leftMap = PipelineBatch.BuildColumnMap(leftIn.Channel.Schema, outSchema);
        var rightMap = PipelineBatch.BuildColumnMap(rightIn.Channel.Schema, outSchema);

        var leftKeys = ExtractSortKeys(leftIn.Channel.Schema);
        var rightKeys = ExtractSortKeys(rightIn.Channel.Schema);
        var keyCount = Math.Min(leftKeys.Count, rightKeys.Count);

        var leftCursor = new ChannelRowCursor(leftIn.Channel);
        var rightCursor = new ChannelRowCursor(rightIn.Channel);

        var hasLeft = await leftCursor.MoveNextAsync(cancellationToken).ConfigureAwait(false);
        var hasRight = await rightCursor.MoveNextAsync(cancellationToken).ConfigureAwait(false);

        var outBatch = new PipelineBatch(outSchema, batchCap);
        long total = 0;

        while (hasLeft || hasRight)
        {
            cancellationToken.ThrowIfCancellationRequested();
            bool takeLeft;
            if (!hasRight) takeLeft = true;
            else if (!hasLeft) takeLeft = false;
            else
            {
                var cmp = CompareCursors(leftCursor, leftKeys, rightCursor, rightKeys, keyCount);
                takeLeft = cmp <= 0;
            }

            if (takeLeft)
            {
                outBatch.AppendRowCopy(leftCursor.Batch!, leftCursor.Row, leftMap);
                hasLeft = await leftCursor.MoveNextAsync(cancellationToken).ConfigureAwait(false);
            }
            else
            {
                outBatch.AppendRowCopy(rightCursor.Batch!, rightCursor.Row, rightMap);
                hasRight = await rightCursor.MoveNextAsync(cancellationToken).ConfigureAwait(false);
            }

            total++;
            if (outBatch.IsFull)
            {
                await primaryOut.WriteBatchAsync(outBatch, cancellationToken).ConfigureAwait(false);
                outBatch = new PipelineBatch(outSchema, batchCap);
            }
        }

        outBatch.EndOfRowset = true;
        await primaryOut.WriteBatchAsync(outBatch, cancellationToken).ConfigureAwait(false);
        return total;
    }

    internal static List<SortKeySpec> ExtractSortKeys(PipelineSchema schema)
    {
        var list = new List<(long AbsPos, SortKeySpec Spec)>();
        for (var i = 0; i < schema.Count; i++)
        {
            var col = schema[i];
            if (col.SortKeyPosition != 0)
            {
                list.Add((Math.Abs((long)col.SortKeyPosition), new SortKeySpec(i, Descending: col.SortKeyPosition < 0, IgnoreCase: (col.ComparisonFlags & 1) != 0)));
            }
        }
        return list.OrderBy(x => x.AbsPos).Select(x => x.Spec).ToList();
    }

    internal static int CompareCursors(
        ChannelRowCursor left,
        IReadOnlyList<SortKeySpec> leftKeys,
        ChannelRowCursor right,
        IReadOnlyList<SortKeySpec> rightKeys,
        int keyCount)
    {
        for (var k = 0; k < keyCount; k++)
        {
            var lk = leftKeys[k];
            var rk = rightKeys[k];
            var cmp = PipelineValueComparer.CompareCells(
                left.Batch!.Columns[lk.ColumnIndex], left.Row,
                right.Batch!.Columns[rk.ColumnIndex], right.Row,
                lk.IgnoreCase || rk.IgnoreCase);
            if (cmp != 0) return lk.Descending ? -cmp : cmp;
        }
        return 0;
    }

    internal sealed class ChannelRowCursor
    {
        private readonly PipelineChannel _channel;
        public PipelineBatch? Batch { get; private set; }
        public int Row { get; private set; } = -1;

        public ChannelRowCursor(PipelineChannel channel) => _channel = channel;

        public ValueTask<bool> MoveNextAsync(CancellationToken ct)
        {
            if (Batch is not null && Row + 1 < Batch.RowCount)
            {
                Row++;
                return new ValueTask<bool>(true);
            }
            return MoveNextSlowAsync(ct);
        }

        private async ValueTask<bool> MoveNextSlowAsync(CancellationToken ct)
        {
            Batch = null;
            Row = -1;
            while (true)
            {
                if (!await _channel.Reader.WaitToReadAsync(ct).ConfigureAwait(false))
                {
                    return false;
                }
                if (!_channel.Reader.TryRead(out var next) || next.RowCount == 0)
                {
                    continue;
                }
                Batch = next;
                Row = 0;
                return true;
            }
        }
    }
}
