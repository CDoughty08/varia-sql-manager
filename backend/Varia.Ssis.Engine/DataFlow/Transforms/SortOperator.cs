using System.Globalization;

namespace Varia.Ssis.Engine.DataFlow.Transforms;

/// <summary>
/// SSIS Sort transform with bounded in-memory sorting and AES-256-GCM encrypted external k-way merge spill
/// via <see cref="EncryptedSpillStore"/>. Supports multi-key ascending/descending sort order
/// (<c>NewSortKeyPosition</c>), case-insensitive flags (<c>NewComparisonFlags</c>), and <c>EliminateDuplicates</c>.
/// </summary>
public sealed class SortOperator : IPipelineOperator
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
        var inToOutMap = PipelineBatch.BuildColumnMap(input.Schema, outSchema);
        var eliminateDuplicates = context.GetBoolProperty("EliminateDuplicates", false);
        var sortKeys = ResolveSortKeys(context, outSchema);

        var memBudget = Math.Max(4096L, context.SpillMemoryBudgetBytes);
        var batchCap = context.ComputeBatchCapacity(outSchema);

        var inMemBatches = new List<PipelineBatch>();
        long bufferedBytes = 0;
        var spilledRuns = new List<EncryptedSpillPartition>();

        try
        {
            await foreach (var inBatch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (inBatch.RowCount == 0) continue;

                var projected = ProjectBatch(inBatch, outSchema, inToOutMap);
                inMemBatches.Add(projected);
                bufferedBytes += Math.Max(1, projected.EstimatedBytes);

                if (bufferedBytes >= memBudget)
                {
                    var run = SpillSortedRun(inMemBatches, outSchema, sortKeys, batchCap, context.SpillStore);
                    spilledRuns.Add(run);
                    inMemBatches.Clear();
                    bufferedBytes = 0;
                }
            }

            // Fast path: everything fit in memory (zero disk spill!)
            if (spilledRuns.Count == 0)
            {
                return await EmitSortedInMemoryAsync(
                    inMemBatches,
                    outSchema,
                    sortKeys,
                    eliminateDuplicates,
                    batchCap,
                    primaryOut,
                    cancellationToken).ConfigureAwait(false);
            }

            // Spill remaining buffered rows as final sorted run, then perform k-way external merge.
            if (inMemBatches.Count > 0)
            {
                spilledRuns.Add(SpillSortedRun(inMemBatches, outSchema, sortKeys, batchCap, context.SpillStore));
                inMemBatches.Clear();
            }

            return await MergeSpilledRunsAsync(
                spilledRuns,
                outSchema,
                sortKeys,
                eliminateDuplicates,
                batchCap,
                primaryOut,
                cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            foreach (var run in spilledRuns)
            {
                try { run.Dispose(); } catch { }
            }
        }
    }

    private static PipelineBatch ProjectBatch(PipelineBatch src, PipelineSchema outSchema, int[] inToOutMap)
    {
        var dst = new PipelineBatch(outSchema, Math.Max(1, src.RowCount));
        for (var r = 0; r < src.RowCount; r++)
        {
            dst.AppendRowCopy(src, r, inToOutMap);
        }
        return dst;
    }

    private static List<(int BatchIdx, int RowIdx)> SortRowIndices(
        IReadOnlyList<PipelineBatch> batches,
        IReadOnlyList<SortKeySpec> sortKeys)
    {
        var total = 0;
        for (var i = 0; i < batches.Count; i++) total += batches[i].RowCount;
        var indices = new List<(int BatchIdx, int RowIdx)>(total);
        for (var b = 0; b < batches.Count; b++)
        {
            for (var r = 0; r < batches[b].RowCount; r++)
            {
                indices.Add((b, r));
            }
        }

        if (sortKeys.Count > 0 && indices.Count > 1)
        {
            indices.Sort((a, b) =>
            {
                var cmp = PipelineValueComparer.CompareRowsByKeys(batches[a.BatchIdx], a.RowIdx, batches[b.BatchIdx], b.RowIdx, sortKeys);
                if (cmp != 0) return cmp;
                var bCmp = a.BatchIdx.CompareTo(b.BatchIdx);
                return bCmp != 0 ? bCmp : a.RowIdx.CompareTo(b.RowIdx);
            });
        }
        return indices;
    }

    private static EncryptedSpillPartition SpillSortedRun(
        IReadOnlyList<PipelineBatch> batches,
        PipelineSchema schema,
        IReadOnlyList<SortKeySpec> sortKeys,
        int batchCap,
        EncryptedSpillStore spillStore)
    {
        var sorted = SortRowIndices(batches, sortKeys);
        var partition = spillStore.CreatePartition(schema);
        var chunk = new PipelineBatch(schema, Math.Min(batchCap, Math.Max(1, sorted.Count)));

        for (var i = 0; i < sorted.Count; i++)
        {
            var (bIdx, rIdx) = sorted[i];
            chunk.AppendRowCopy(batches[bIdx], rIdx);
            if (chunk.IsFull)
            {
                partition.WriteBatch(chunk);
                chunk = new PipelineBatch(schema, Math.Min(batchCap, Math.Max(1, sorted.Count - i - 1)));
            }
        }
        if (chunk.RowCount > 0)
        {
            partition.WriteBatch(chunk);
        }
        return partition;
    }

    private static async Task<long> EmitSortedInMemoryAsync(
        IReadOnlyList<PipelineBatch> batches,
        PipelineSchema schema,
        IReadOnlyList<SortKeySpec> sortKeys,
        bool eliminateDuplicates,
        int batchCap,
        PipelineChannel output,
        CancellationToken cancellationToken)
    {
        var sorted = SortRowIndices(batches, sortKeys);
        var outBatch = new PipelineBatch(schema, batchCap);
        long emitted = 0;

        PipelineBatch? prevBatch = null;
        int prevRow = -1;

        for (var i = 0; i < sorted.Count; i++)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var (bIdx, rIdx) = sorted[i];
            var curBatch = batches[bIdx];

            if (eliminateDuplicates && prevBatch is not null && sortKeys.Count > 0
                && PipelineValueComparer.CompareRowsByKeys(prevBatch, prevRow, curBatch, rIdx, sortKeys) == 0)
            {
                continue;
            }

            outBatch.AppendRowCopy(curBatch, rIdx);
            emitted++;
            prevBatch = curBatch;
            prevRow = rIdx;

            if (outBatch.IsFull)
            {
                await output.WriteBatchAsync(outBatch, cancellationToken).ConfigureAwait(false);
                outBatch = new PipelineBatch(schema, batchCap);
            }
        }

        outBatch.EndOfRowset = true;
        await output.WriteBatchAsync(outBatch, cancellationToken).ConfigureAwait(false);
        return emitted;
    }

    private sealed class RunCursor : IDisposable
    {
        private readonly IEnumerator<PipelineBatch> _enumerator;
        public PipelineBatch? CurrentBatch { get; private set; }
        public int RowIndex { get; private set; } = -1;

        public RunCursor(EncryptedSpillPartition partition)
        {
            _enumerator = partition.ReadAllBatches().GetEnumerator();
        }

        public bool MoveNext()
        {
            while (true)
            {
                if (CurrentBatch is not null && RowIndex + 1 < CurrentBatch.RowCount)
                {
                    RowIndex++;
                    return true;
                }
                if (!_enumerator.MoveNext())
                {
                    CurrentBatch = null;
                    RowIndex = -1;
                    return false;
                }
                CurrentBatch = _enumerator.Current;
                RowIndex = -1;
            }
        }

        public void Dispose() => _enumerator.Dispose();
    }

    private static async Task<long> MergeSpilledRunsAsync(
        IReadOnlyList<EncryptedSpillPartition> runs,
        PipelineSchema schema,
        IReadOnlyList<SortKeySpec> sortKeys,
        bool eliminateDuplicates,
        int batchCap,
        PipelineChannel output,
        CancellationToken cancellationToken)
    {
        var cursors = new List<RunCursor>(runs.Count);
        try
        {
            var pq = new PriorityQueue<int, int>(Comparer<int>.Create((a, b) =>
            {
                var ca = cursors[a];
                var cb = cursors[b];
                var cmp = PipelineValueComparer.CompareRowsByKeys(ca.CurrentBatch!, ca.RowIndex, cb.CurrentBatch!, cb.RowIndex, sortKeys);
                return cmp != 0 ? cmp : a.CompareTo(b);
            }));

            for (var i = 0; i < runs.Count; i++)
            {
                var c = new RunCursor(runs[i]);
                cursors.Add(c);
                if (c.MoveNext())
                {
                    pq.Enqueue(i, i);
                }
            }

            var outBatch = new PipelineBatch(schema, batchCap);
            long emitted = 0;
            // P2-24: Reuse a single 1-row scratch buffer across the merge instead of allocating a PipelineBatch per unique row.
            var lastKeptHolder = eliminateDuplicates ? new PipelineBatch(schema, 1) : null;
            var hasLastKept = false;

            while (pq.Count > 0)
            {
                cancellationToken.ThrowIfCancellationRequested();
                var runIdx = pq.Dequeue();
                var cur = cursors[runIdx];
                var curBatch = cur.CurrentBatch!;
                var curRow = cur.RowIndex;

                var isDup = eliminateDuplicates
                    && hasLastKept
                    && sortKeys.Count > 0
                    && PipelineValueComparer.CompareRowsByKeys(lastKeptHolder!, 0, curBatch, curRow, sortKeys) == 0;

                if (!isDup)
                {
                    outBatch.AppendRowCopy(curBatch, curRow);
                    emitted++;
                    if (eliminateDuplicates)
                    {
                        lastKeptHolder!.OverwriteRowCopy(0, curBatch, curRow);
                        hasLastKept = true;
                    }
                    if (outBatch.IsFull)
                    {
                        await output.WriteBatchAsync(outBatch, cancellationToken).ConfigureAwait(false);
                        outBatch = new PipelineBatch(schema, batchCap);
                    }
                }

                if (cur.MoveNext())
                {
                    pq.Enqueue(runIdx, runIdx);
                }
            }

            outBatch.EndOfRowset = true;
            await output.WriteBatchAsync(outBatch, cancellationToken).ConfigureAwait(false);
            return emitted;
        }
        finally
        {
            foreach (var c in cursors) c.Dispose();
        }
    }

    internal static List<SortKeySpec> ResolveSortKeys(PipelineOperatorContext context, PipelineSchema outSchema)
    {
        var raw = new List<(int AbsPos, SortKeySpec Spec)>();

        // 1. Check NewSortKeyPosition property on input columns (standard SSIS Sort XML)
        var primaryIn = context.Component.Inputs.FirstOrDefault();
        if (primaryIn is not null)
        {
            foreach (var ic in primaryIn.InputColumns)
            {
                var posStr = PipelineOperatorContext.GetColumnProperty(ic, "NewSortKeyPosition");
                if (!int.TryParse(posStr, NumberStyles.Integer, CultureInfo.InvariantCulture, out var pos) || pos == 0)
                {
                    continue;
                }
                var flagsStr = PipelineOperatorContext.GetColumnProperty(ic, "NewComparisonFlags");
                int.TryParse(flagsStr, NumberStyles.Integer, CultureInfo.InvariantCulture, out var flags);

                var normalizedLineage = DataConversionOperator.UnwrapLineageSyntax(ic.LineageId ?? string.Empty);
                var outOrd = -1;
                if (!string.IsNullOrWhiteSpace(normalizedLineage))
                {
                    for (var i = 0; i < outSchema.Count; i++)
                    {
                        if (string.Equals(outSchema[i].SourceColumnLineageId, normalizedLineage, StringComparison.OrdinalIgnoreCase))
                        {
                            outOrd = i;
                            break;
                        }
                    }
                }
                if (outOrd < 0 && !outSchema.TryResolveOrdinal(ic.LineageId, ic.CachedName ?? ic.Name, out outOrd))
                {
                    continue;
                }
                raw.Add((Math.Abs(pos), new SortKeySpec(outOrd, Descending: pos < 0, IgnoreCase: (flags & 1) != 0)));
            }
        }

        // 2. Fallback to sortKeyPosition attribute on output columns
        if (raw.Count == 0)
        {
            for (var i = 0; i < outSchema.Count; i++)
            {
                var col = outSchema[i];
                if (col.SortKeyPosition != 0)
                {
                    raw.Add((Math.Abs(col.SortKeyPosition), new SortKeySpec(i, Descending: col.SortKeyPosition < 0, IgnoreCase: (col.ComparisonFlags & 1) != 0)));
                }
            }
        }

        return raw.OrderBy(r => r.AbsPos).Select(r => r.Spec).ToList();
    }
}
