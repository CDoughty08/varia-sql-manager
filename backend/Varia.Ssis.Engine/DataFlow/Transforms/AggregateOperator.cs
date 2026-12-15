using System.Data.SqlTypes;
using System.Globalization;
using System.Runtime.InteropServices;
using Varia.Ssis.Core.Expressions;

namespace Varia.Ssis.Engine.DataFlow.Transforms;

/// <summary>
/// SSIS Aggregate transform with bounded in-memory hash table and AES-256-GCM encrypted hash-partitioned
/// temp-disk spill via <see cref="EncryptedSpillStore"/>. Supports <c>GroupBy</c>, <c>Count</c>,
/// <c>CountAll</c>, <c>CountDistinct</c>, <c>Sum</c>, <c>Average</c>, <c>Minimum</c>, and <c>Maximum</c>.
/// </summary>
public sealed class AggregateOperator : IPipelineOperator
{
    private enum AggregateKind
    {
        GroupBy = 0,
        Count = 1,
        CountAll = 2,
        CountDistinct = 3,
        Sum = 4,
        Average = 5,
        Minimum = 6,
        Maximum = 7,
    }

    private sealed record AggColumnSpec(
        int OutputOrdinal,
        int InputOrdinal,
        AggregateKind Kind,
        SsisDataType OutputType,
        bool IgnoreCase);

    private sealed class GroupKey : IEquatable<GroupKey>
    {
        public readonly object?[] Values;
        private readonly bool[] _ignoreCase;
        private readonly int _hash;

        public GroupKey(object?[] values, bool[] ignoreCase)
        {
            Values = values;
            _ignoreCase = ignoreCase;
            var hc = new HashCode();
            for (var i = 0; i < values.Length; i++)
            {
                hc.Add(PipelineValueComparer.GetCanonicalHashCode(values[i], ignoreCase[i]));
            }
            _hash = hc.ToHashCode();
        }

        public bool Equals(GroupKey? other)
        {
            if (other is null || other.Values.Length != Values.Length) return false;
            for (var i = 0; i < Values.Length; i++)
            {
                var a = Values[i];
                var b = other.Values[i];
                if (a is null && b is null) continue;
                if (a is null || b is null) return false;
                if (PipelineValueComparer.CompareNonNullValues(a, b, _ignoreCase[i]) != 0) return false;
            }
            return true;
        }

        public override bool Equals(object? obj) => obj is GroupKey gk && Equals(gk);
        public override int GetHashCode() => _hash;

        // Hash order spreads adjacent keys over the merge passes. Break collisions by the
        // grouping comparison so two distinct groups always have a boundary between them.
        public int Compare(GroupKey other)
        {
            var order = _hash.CompareTo(other._hash);
            for (var i = 0; order == 0 && i < Values.Length; i++)
            {
                var a = Values[i];
                var b = other.Values[i];
                order = a is null ? b is null ? 0 : -1 : b is null ? 1
                    : PipelineValueComparer.CompareNonNullValues(a, b, _ignoreCase[i]);
            }
            return order;
        }
    }

    private sealed class AggAccumulator
    {
        public long Count;
        public bool HasNumeric;
        public SqlDecimal DecimalSum = new(0);
        public double DoubleSum;
        public bool UseDouble;
        public object? Min;
        public object? Max;
        public HashSet<object>? DistinctSet;
    }

    // A skewed partition may still exceed the budget. Keep one complete range of groups at
    // a time. Only an overflow builds the heap and replays the existing encrypted partition,
    // without charging a second copy to the run's cumulative spill quota.
    private sealed class MergeWindow(long budget)
    {
        private GroupKey? first, excluded;
        private long bytes;
        private PriorityQueue<GroupKey, GroupKey>? largest;
        private HashSet<object>? payloads;

        public bool Includes(GroupKey key) =>
            (first is null || key.Compare(first) >= 0) && (excluded is null || key.Compare(excluded) < 0);

        public void Account(Dictionary<GroupKey, AggAccumulator[]> groups, GroupKey key, bool created, long delta)
        {
            bytes += delta;
            if (created)
            {
                bytes += GroupBytes(key, groups[key].Length);
                largest?.Enqueue(key, key);
            }
            if (bytes <= budget || groups.Count <= 1) return;
            if (largest is null)
            {
                largest = new(groups.Count, Comparer<GroupKey>.Create((a, b) => b.Compare(a)));
                foreach (var group in groups.Keys) largest.Enqueue(group, group);
            }
            // An indivisible group may itself exceed the budget. Always finish at least
            // the lowest key, so each replay advances even with a single huge value.
            while (bytes > budget && groups.Count > 1)
            {
                excluded = largest.Dequeue();
                var removed = groups[excluded];
                groups.Remove(excluded);
                bytes -= GroupBytes(excluded, removed.Length) + RetainedExtrema(removed, ref payloads);
                foreach (var acc in removed)
                {
                    if (acc.DistinctSet is { } set)
                        foreach (var value in set) bytes -= 32 + EstimateObjectBytes(value);
                }
            }
        }

        public bool Advance()
        {
            if (excluded is null) return false;
            first = excluded;
            excluded = null;
            largest = null;
            bytes = 0;
            return true;
        }
    }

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
        var specs = BuildAggSpecs(context, input.Schema, outSchema);
        var groupSpecs = specs.Where(s => s.Kind == AggregateKind.GroupBy).ToList();
        var measureSpecs = specs.Where(s => s.Kind != AggregateKind.GroupBy).ToList();
        var ignoreCaseFlags = groupSpecs.Select(g => g.IgnoreCase).ToArray();

        var memBudget = Math.Max(4096L, context.SpillMemoryBudgetBytes);
        var batchCap = context.ComputeBatchCapacity(outSchema);

        // P3 Fast Path: Single-key GroupBy (DT_I4 / DT_I8 / DT_STR / DT_WSTR) with no CountDistinct
        // uses dense typed columnar accumulators with ZERO per-row boxing or GroupKey allocations,
        // and spills seamlessly into encrypted hash partitions if group state exceeds memBudget.
        if (CanUseSingleKeyFastPath(groupSpecs, measureSpecs, input.Schema, outSchema))
        {
            return await ExecuteSingleKeyFastPathAsync(
                context, input, primaryOut, outSchema, groupSpecs, measureSpecs, ignoreCaseFlags, batchCap, memBudget, cancellationToken).ConfigureAwait(false);
        }

        // P2-24: Track actual hash-table state bytes (never retaining raw input batches in RAM!).
        // When group cardinality fits in memBudget (e.g., 10 groups across 100k+ rows), ZERO bytes spill to disk.
        // When hash-table state exceeds memBudget, flush partial aggregate state (and per-measure CountDistinct
        // key/value pairs) into AES-256-GCM hash-partitioned spill files and merge per partition at completion.
        const int PartitionCount = 8;
        PipelineSchema? partialStateSchema = null;
        int[]? measureStateBaseCol = null;
        EncryptedSpillPartition[]? partialStatePartitions = null;
        PipelineBatch[]? partialStateBuffers = null;

        // Per-CountDistinct-measure spill partitions keyed by (GroupKey..., DistinctVal).
        var distinctMeasureIndices = new List<int>();
        for (var m = 0; m < measureSpecs.Count; m++)
        {
            if (measureSpecs[m].Kind == AggregateKind.CountDistinct)
            {
                distinctMeasureIndices.Add(m);
            }
        }
        PipelineSchema[]? distinctSchemas = null;
        EncryptedSpillPartition[][]? distinctPartitions = null;
        PipelineBatch[][]? distinctBuffers = null;

        var groups = new Dictionary<GroupKey, AggAccumulator[]>();
        long estimatedStateBytes = 0;
        long retainedExtrema = 0;
        var hasSpilledState = false;
        static bool IsExtreme(AggColumnSpec spec) => spec.Kind is AggregateKind.Minimum or AggregateKind.Maximum;
        var variableExtrema = measureSpecs.Any(spec => IsExtreme(spec)
            && spec.InputOrdinal >= 0 && spec.InputOrdinal < input.Schema.Count
            && input.Schema[spec.InputOrdinal].DataType.Kind is SsisDataTypeKind.Str or SsisDataTypeKind.Wstr
                or SsisDataTypeKind.Text or SsisDataTypeKind.NText or SsisDataTypeKind.Image or SsisDataTypeKind.Bytes);
        // New partial sums could overflow or round differently before a cancelling value is
        // merged. Preserve the original accumulation boundaries for SUM and AVG.
        var splitOnExtrema = variableExtrema && groupSpecs.Count > 0
            && !measureSpecs.Any(spec => spec.Kind is AggregateKind.Sum or AggregateKind.Average);
        // For the same input and equality rules the group key or distinct set already
        // holds the first occurrence of each extremum. Spill replay decodes separate
        // objects, so this exemption applies only to the original input.
        bool[]? accounted = null;
        if (splitOnExtrema)
        {
            var held = specs.Where(s => s.Kind is AggregateKind.GroupBy or AggregateKind.CountDistinct)
                .Select(s => (s.InputOrdinal, s.IgnoreCase)).ToHashSet();
            accounted = measureSpecs.Select(s => IsExtreme(s) && held.Contains((s.InputOrdinal, s.IgnoreCase))).ToArray();
        }
        var bufferLimit = variableExtrema ? Math.Min(memBudget, 1024 * 1024) : long.MaxValue;

        void FlushStagedRows()
        {
            for (var p = 0; p < PartitionCount; p++)
            {
                Flush(partialStatePartitions![p], partialStateBuffers![p]);
                if (distinctPartitions is null) continue;
                for (var d = 0; d < distinctMeasureIndices.Count; d++)
                    Flush(distinctPartitions[d][p], distinctBuffers![d][p]);
            }
        }

        try
        {
            await foreach (var inBatch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (inBatch.RowCount == 0) continue;

                for (var row = 0; row < inBatch.RowCount;)
                {
                    var stopAt = splitOnExtrema ? memBudget - estimatedStateBytes : long.MaxValue;
                    estimatedStateBytes += AccumulateBatch(inBatch, groupSpecs, measureSpecs, ignoreCaseFlags, groups,
                        context.Component.Name, ref row, ref retainedExtrema, stopAt, accounted);
                    // One key and its extrema are indivisible. Repeatedly spilling them cannot
                    // reduce the required memory. A growing distinct set still has its own charge.
                    if (groups.Count == 1 && distinctMeasureIndices.Count == 0 && (splitOnExtrema || groupSpecs.Count == 0)) continue;
                    var payload = splitOnExtrema && groups.Count > 1 ? retainedExtrema : 0;
                    if (estimatedStateBytes + payload < memBudget) continue;
                    cancellationToken.ThrowIfCancellationRequested();
                    if (!hasSpilledState)
                    {
                        hasSpilledState = true;
                        (partialStateSchema, measureStateBaseCol) = BuildPartialStateSchema(groupSpecs, measureSpecs, input.Schema, outSchema);
                        partialStatePartitions = new EncryptedSpillPartition[PartitionCount];
                        partialStateBuffers = new PipelineBatch[PartitionCount];
                        var spillCap = Math.Min(batchCap, 512);
                        for (var p = 0; p < PartitionCount; p++)
                        {
                            partialStatePartitions[p] = context.SpillStore.CreatePartition(partialStateSchema);
                            partialStateBuffers[p] = new PipelineBatch(partialStateSchema, spillCap);
                        }

                        if (distinctMeasureIndices.Count > 0)
                        {
                            distinctSchemas = new PipelineSchema[distinctMeasureIndices.Count];
                            distinctPartitions = new EncryptedSpillPartition[distinctMeasureIndices.Count][];
                            distinctBuffers = new PipelineBatch[distinctMeasureIndices.Count][];
                            for (var d = 0; d < distinctMeasureIndices.Count; d++)
                            {
                                var mSpec = measureSpecs[distinctMeasureIndices[d]];
                                var dSchema = BuildDistinctSpillSchema(groupSpecs, mSpec, input.Schema, outSchema);
                                distinctSchemas[d] = dSchema;
                                distinctPartitions[d] = new EncryptedSpillPartition[PartitionCount];
                                distinctBuffers[d] = new PipelineBatch[PartitionCount];
                                for (var p = 0; p < PartitionCount; p++)
                                {
                                    distinctPartitions[d][p] = context.SpillStore.CreatePartition(dSchema);
                                    distinctBuffers[d][p] = new PipelineBatch(dSchema, spillCap);
                                }
                            }
                        }
                    }

                    SpillPartialGroupsToPartitions(
                        groups,
                        groupSpecs,
                        measureSpecs,
                        measureStateBaseCol!,
                        partialStateSchema!,
                        partialStatePartitions!,
                        partialStateBuffers!,
                        distinctMeasureIndices,
                        distinctSchemas,
                        distinctPartitions,
                        distinctBuffers,
                        bufferLimit);
                    // Buffers reference the very same extrema as the groups. Release both
                    // before starting another budget's worth of variable-width input.
                    if (variableExtrema) FlushStagedRows();
                    groups.Clear();
                    estimatedStateBytes = 0;
                    retainedExtrema = 0;
                }
            }

            if (!hasSpilledState)
            {
                return await EmitGroupsAsync(groups, groupSpecs, measureSpecs, outSchema, batchCap, primaryOut, context.Component.Name, cancellationToken).ConfigureAwait(false);
            }

            // Spill any remaining in-memory partial groups before merging partitions.
            if (groups.Count > 0)
            {
                SpillPartialGroupsToPartitions(
                    groups,
                    groupSpecs,
                    measureSpecs,
                    measureStateBaseCol!,
                    partialStateSchema!,
                    partialStatePartitions!,
                    partialStateBuffers!,
                    distinctMeasureIndices,
                    distinctSchemas,
                    distinctPartitions,
                    distinctBuffers,
                    bufferLimit);
                groups.Clear();
            }

            FlushStagedRows();

            // Merge each encrypted hash partition independently with bounded memory!
            long totalEmitted = 0;
            var outBatch = new PipelineBatch(outSchema, batchCap);
            if (groupSpecs.Count == 0)
            {
                // H-43: Global aggregate with spilled CountDistinct — merge non-distinct partial state from partition 0,
                // then count each hash-partitioned CountDistinct measure one partition at a time so RAM stays bounded!
                var globalGroups = new Dictionary<GroupKey, AggAccumulator[]>();
                if (partialStateSchema!.Count > 0)
                {
                    foreach (var pBatch in partialStatePartitions![0].ReadAllBatches())
                    {
                        cancellationToken.ThrowIfCancellationRequested();
                        MergePartialStateBatch(
                            pBatch,
                            groupSpecs,
                            measureSpecs,
                            measureStateBaseCol!,
                            ignoreCaseFlags,
                            globalGroups,
                            context.Component.Name);
                    }
                }

                var globalKey = new GroupKey([], ignoreCaseFlags);
                var globalAccs = GetOrCreateAccumulators(globalGroups, globalKey, measureSpecs, out _);
                var sawAnyDistinct = false;
                if (distinctPartitions is not null)
                {
                    for (var d = 0; d < distinctMeasureIndices.Count; d++)
                    {
                        var mIdx = distinctMeasureIndices[d];
                        var mSpec = measureSpecs[mIdx];
                        long totalDistinct = 0;
                        for (var p = 0; p < PartitionCount; p++)
                        {
                            var partSet = new HashSet<object>(new PipelineValueEqualityComparer(mSpec.IgnoreCase));
                            foreach (var dBatch in distinctPartitions[d][p].ReadAllBatches())
                            {
                                cancellationToken.ThrowIfCancellationRequested();
                                var valCol = dBatch.Columns[0];
                                for (var r = 0; r < dBatch.RowCount; r++)
                                {
                                    if (!valCol.IsNull(r))
                                    {
                                        partSet.Add(valCol.GetValueAsObject(r)!);
                                        sawAnyDistinct = true;
                                    }
                                }
                            }
                            totalDistinct += partSet.Count;
                        }
                        globalAccs[mIdx].DistinctSet = null;
                        globalAccs[mIdx].Count = totalDistinct;
                    }
                }

                if (globalGroups.Count > 0 || sawAnyDistinct)
                {
                    WriteGroupRow(outBatch, globalKey, globalAccs, groupSpecs, measureSpecs, context.Component.Name);
                    totalEmitted = 1;
                }
            }
            else
            {
                for (var p = 0; p < PartitionCount; p++)
                {
                    var window = variableExtrema ? new MergeWindow(memBudget) : null;
                    var partGroups = new Dictionary<GroupKey, AggAccumulator[]>();
                    do
                    {
                        partGroups.Clear();
                        foreach (var pBatch in partialStatePartitions![p].ReadAllBatches())
                        {
                            cancellationToken.ThrowIfCancellationRequested();
                            MergePartialStateBatch(pBatch, groupSpecs, measureSpecs, measureStateBaseCol!,
                                ignoreCaseFlags, partGroups, context.Component.Name, window);
                        }
                        if (distinctPartitions is not null)
                        {
                            for (var d = 0; d < distinctMeasureIndices.Count; d++)
                            {
                                var mIdx = distinctMeasureIndices[d];
                                foreach (var dBatch in distinctPartitions[d][p].ReadAllBatches())
                                {
                                    cancellationToken.ThrowIfCancellationRequested();
                                    MergeDistinctSpillBatch(dBatch, groupSpecs, measureSpecs, mIdx, ignoreCaseFlags, partGroups, window);
                                }
                            }
                        }

                        foreach (var (key, accs) in partGroups)
                        {
                            cancellationToken.ThrowIfCancellationRequested();
                            WriteGroupRow(outBatch, key, accs, groupSpecs, measureSpecs, context.Component.Name);
                            totalEmitted++;
                            if (outBatch.IsFull || outBatch.EstimatedBytes >= bufferLimit)
                            {
                                await primaryOut.WriteBatchAsync(outBatch, cancellationToken).ConfigureAwait(false);
                                outBatch = new PipelineBatch(outSchema, batchCap);
                            }
                        }
                    } while (window?.Advance() == true);
                }
            }

            outBatch.EndOfRowset = true;
            await primaryOut.WriteBatchAsync(outBatch, cancellationToken).ConfigureAwait(false);
            return totalEmitted;
        }
        finally
        {
            if (partialStatePartitions is not null)
            {
                foreach (var part in partialStatePartitions)
                {
                    try { part?.Dispose(); } catch { }
                }
            }
            if (distinctPartitions is not null)
            {
                for (var d = 0; d < distinctPartitions.Length; d++)
                {
                    if (distinctPartitions[d] is null) continue;
                    foreach (var part in distinctPartitions[d])
                    {
                        try { part?.Dispose(); } catch { }
                    }
                }
            }
        }
    }

    private static (PipelineSchema Schema, int[] MeasureBaseCol) BuildPartialStateSchema(
        IReadOnlyList<AggColumnSpec> groupSpecs,
        IReadOnlyList<AggColumnSpec> measureSpecs,
        PipelineSchema inputSchema,
        PipelineSchema outSchema)
    {
        var cols = new List<PipelineColumnDef>();
        var idx = 0;
        for (var g = 0; g < groupSpecs.Count; g++)
        {
            var gSpec = groupSpecs[g];
            var dt = gSpec.InputOrdinal >= 0 && gSpec.InputOrdinal < inputSchema.Count
                ? inputSchema[gSpec.InputOrdinal].DataType
                : outSchema[gSpec.OutputOrdinal].DataType;
            cols.Add(new PipelineColumnDef(idx, $"__gk_{g}", $"__gk_{g}", idx + 1, dt));
            idx++;
        }

        var baseCols = new int[measureSpecs.Count];
        for (var m = 0; m < measureSpecs.Count; m++)
        {
            baseCols[m] = idx;
            var spec = measureSpecs[m];
            switch (spec.Kind)
            {
                case AggregateKind.Count:
                case AggregateKind.CountAll:
                    cols.Add(new PipelineColumnDef(idx, $"__m{m}_cnt", $"__m{m}_cnt", idx + 1, SsisDataType.I8));
                    idx++;
                    break;
                case AggregateKind.Sum:
                case AggregateKind.Average:
                    // [cnt (I8), hasNumeric (Bool), useDouble (Bool), decSum (Numeric 38,10 / or input scale), dblSum (R8)]
                    cols.Add(new PipelineColumnDef(idx, $"__m{m}_cnt", $"__m{m}_cnt", idx + 1, SsisDataType.I8)); idx++;
                    cols.Add(new PipelineColumnDef(idx, $"__m{m}_has", $"__m{m}_has", idx + 1, SsisDataType.Bool)); idx++;
                    cols.Add(new PipelineColumnDef(idx, $"__m{m}_dblFlag", $"__m{m}_dblFlag", idx + 1, SsisDataType.Bool)); idx++;
                    cols.Add(new PipelineColumnDef(idx, $"__m{m}_dec", $"__m{m}_dec", idx + 1, new SsisDataType(SsisDataTypeKind.Numeric, Precision: 38, Scale: 10))); idx++;
                    cols.Add(new PipelineColumnDef(idx, $"__m{m}_dbl", $"__m{m}_dbl", idx + 1, SsisDataType.R8)); idx++;
                    break;
                case AggregateKind.Minimum:
                case AggregateKind.Maximum:
                {
                    var dt = spec.InputOrdinal >= 0 && spec.InputOrdinal < inputSchema.Count
                        ? inputSchema[spec.InputOrdinal].DataType
                        : spec.OutputType;
                    cols.Add(new PipelineColumnDef(idx, $"__m{m}_ext", $"__m{m}_ext", idx + 1, dt));
                    idx++;
                    break;
                }
                case AggregateKind.CountDistinct:
                    // Distinct values are spilled to dedicated per-measure distinctPartitions; no inline column needed.
                    baseCols[m] = -1;
                    break;
            }
        }

        return (new PipelineSchema(cols), baseCols);
    }

    private static PipelineSchema BuildDistinctSpillSchema(
        IReadOnlyList<AggColumnSpec> groupSpecs,
        AggColumnSpec distinctSpec,
        PipelineSchema inputSchema,
        PipelineSchema outSchema)
    {
        var cols = new List<PipelineColumnDef>(groupSpecs.Count + 1);
        for (var g = 0; g < groupSpecs.Count; g++)
        {
            var gSpec = groupSpecs[g];
            var dt = gSpec.InputOrdinal >= 0 && gSpec.InputOrdinal < inputSchema.Count
                ? inputSchema[gSpec.InputOrdinal].DataType
                : outSchema[gSpec.OutputOrdinal].DataType;
            cols.Add(new PipelineColumnDef(g, $"__dgk_{g}", $"__dgk_{g}", g + 1, dt));
        }
        var valDt = distinctSpec.InputOrdinal >= 0 && distinctSpec.InputOrdinal < inputSchema.Count
            ? inputSchema[distinctSpec.InputOrdinal].DataType
            : distinctSpec.OutputType;
        cols.Add(new PipelineColumnDef(groupSpecs.Count, "__dval", "__dval", groupSpecs.Count + 1, valDt));
        return new PipelineSchema(cols);
    }

    private static void Flush(EncryptedSpillPartition partition, PipelineBatch batch)
    {
        if (batch.RowCount == 0) return;
        partition.WriteBatch(batch);
        batch.ResetForReuse();
    }

    private static void SpillPartialGroupsToPartitions(
        Dictionary<GroupKey, AggAccumulator[]> groups,
        IReadOnlyList<AggColumnSpec> groupSpecs,
        IReadOnlyList<AggColumnSpec> measureSpecs,
        int[] measureBaseCols,
        PipelineSchema partialStateSchema,
        EncryptedSpillPartition[] partitions,
        PipelineBatch[] buffers,
        IReadOnlyList<int> distinctMeasureIndices,
        PipelineSchema[]? distinctSchemas,
        EncryptedSpillPartition[][]? distinctPartitions,
        PipelineBatch[][]? distinctBuffers,
        long bufferLimit = long.MaxValue)
    {
        var partCount = partitions.Length;
        foreach (var (key, accs) in groups)
        {
            var p = groupSpecs.Count == 0 ? 0 : (key.GetHashCode() & 0x7FFFFFFF) % partCount;
            if (partialStateSchema.Count > 0)
            {
                var buf = buffers[p];
                var row = buf.AllocateRow();

                for (var g = 0; g < groupSpecs.Count; g++)
                {
                    buf.Columns[g].SetValueDirect(row, key.Values[g]);
                }

                for (var m = 0; m < measureSpecs.Count; m++)
                {
                    var spec = measureSpecs[m];
                    var acc = accs[m];
                    var c = measureBaseCols[m];
                    switch (spec.Kind)
                    {
                        case AggregateKind.Count:
                        case AggregateKind.CountAll:
                            buf.Columns[c].SetInt64(row, acc.Count);
                            break;
                        case AggregateKind.Sum:
                        case AggregateKind.Average:
                            buf.Columns[c].SetInt64(row, acc.Count);
                            buf.Columns[c + 1].SetBool(row, acc.HasNumeric);
                            buf.Columns[c + 2].SetBool(row, acc.UseDouble);
                            buf.Columns[c + 3].SetSqlDecimal(row, acc.DecimalSum);
                            buf.Columns[c + 4].SetDouble(row, acc.DoubleSum);
                            break;
                        case AggregateKind.Minimum:
                            buf.Columns[c].SetValueDirect(row, acc.Min);
                            break;
                        case AggregateKind.Maximum:
                            buf.Columns[c].SetValueDirect(row, acc.Max);
                            break;
                    }
                }
                buf.CommitRowEstimatedBytes(row);
                if (buf.IsFull || buf.EstimatedBytes >= bufferLimit) Flush(partitions[p], buf);
            }

            if (distinctPartitions is not null && distinctBuffers is not null && distinctSchemas is not null)
            {
                for (var d = 0; d < distinctMeasureIndices.Count; d++)
                {
                    var mIdx = distinctMeasureIndices[d];
                    var mSpec = measureSpecs[mIdx];
                    var set = accs[mIdx].DistinctSet;
                    if (set is null || set.Count == 0) continue;

                    foreach (var dv in set)
                    {
                        var dp = groupSpecs.Count == 0
                            ? (PipelineValueComparer.GetCanonicalHashCode(dv, mSpec.IgnoreCase) & 0x7FFFFFFF) % partCount
                            : p;
                        var dBuf = distinctBuffers[d][dp];
                        var dRow = dBuf.AllocateRow();
                        for (var g = 0; g < groupSpecs.Count; g++)
                        {
                            dBuf.Columns[g].SetValueDirect(dRow, key.Values[g]);
                        }
                        dBuf.Columns[groupSpecs.Count].SetValueDirect(dRow, dv);
                        dBuf.CommitRowEstimatedBytes(dRow);
                        if (dBuf.IsFull || dBuf.EstimatedBytes >= bufferLimit) Flush(distinctPartitions[d][dp], dBuf);
                    }
                }
            }
        }
    }

    private static void MergePartialStateBatch(
        PipelineBatch batch,
        IReadOnlyList<AggColumnSpec> groupSpecs,
        IReadOnlyList<AggColumnSpec> measureSpecs,
        int[] measureBaseCols,
        bool[] ignoreCaseFlags,
        Dictionary<GroupKey, AggAccumulator[]> groups,
        string componentName,
        MergeWindow? window = null)
    {
        HashSet<object>? payloads = null;
        for (var r = 0; r < batch.RowCount; r++)
        {
            var vals = new object?[groupSpecs.Count];
            for (var g = 0; g < groupSpecs.Count; g++)
            {
                vals[g] = batch.Columns[g].IsNull(r) ? null : batch.Columns[g].GetValueAsObject(r);
            }
            var key = new GroupKey(vals, ignoreCaseFlags);
            if (window is not null && !window.Includes(key)) continue;
            var accs = GetOrCreateAccumulators(groups, key, measureSpecs, out var created);
            var before = window is null || created ? 0 : RetainedExtrema(accs, ref payloads);

            for (var m = 0; m < measureSpecs.Count; m++)
            {
                var spec = measureSpecs[m];
                var acc = accs[m];
                var c = measureBaseCols[m];
                switch (spec.Kind)
                {
                    case AggregateKind.Count:
                    case AggregateKind.CountAll:
                        acc.Count += batch.Columns[c].GetInt64(r);
                        break;
                    case AggregateKind.Sum:
                    case AggregateKind.Average:
                    {
                        var pCount = batch.Columns[c].GetInt64(r);
                        var pHasNumeric = batch.Columns[c + 1].GetBool(r);
                        var pUseDouble = batch.Columns[c + 2].GetBool(r);
                        var pDec = batch.Columns[c + 3].GetSqlDecimal(r);
                        var pDbl = batch.Columns[c + 4].GetDouble(r);
                        acc.Count += pCount;
                        if (pHasNumeric)
                        {
                            var wasHasNumeric = acc.HasNumeric;
                            acc.HasNumeric = true;
                            if (acc.UseDouble || pUseDouble)
                            {
                                if (!acc.UseDouble)
                                {
                                    acc.DoubleSum = wasHasNumeric ? acc.DecimalSum.ToDouble() : 0.0;
                                    acc.UseDouble = true;
                                }
                                acc.DoubleSum += pUseDouble ? pDbl : pDec.ToDouble();
                            }
                            else if (!wasHasNumeric)
                            {
                                // Preserve exact SqlDecimal(38, s) precision & scale without adding SqlDecimal(10, 0) zero.
                                acc.DecimalSum = pDec;
                            }
                            else
                            {
                                try
                                {
                                    acc.DecimalSum += pDec;
                                }
                                catch (Exception ex) when (ex is OverflowException or SqlTypeException)
                                {
                                    throw new SsisEngineException(
                                        SsisEngineErrorCodes.DataFlowFailed,
                                        $"Aggregate '{componentName}' arithmetic overflow while merging partial state: {ex.Message}",
                                        ex);
                                }
                            }
                        }
                        break;
                    }
                    case AggregateKind.Minimum or AggregateKind.Maximum:
                        if (!batch.Columns[c].IsNull(r))
                            UpdateExtreme(acc, spec, batch.Columns[c].GetValueAsObject(r)!);
                        break;
                }
            }
            window?.Account(groups, key, created, RetainedExtrema(accs, ref payloads) - before);
        }
    }

    private static void MergeDistinctSpillBatch(
        PipelineBatch batch,
        IReadOnlyList<AggColumnSpec> groupSpecs,
        IReadOnlyList<AggColumnSpec> measureSpecs,
        int measureIndex,
        bool[] ignoreCaseFlags,
        Dictionary<GroupKey, AggAccumulator[]> groups,
        MergeWindow? window)
    {
        var valCol = batch.Columns[groupSpecs.Count];
        for (var r = 0; r < batch.RowCount; r++)
        {
            if (valCol.IsNull(r)) continue;
            var vals = new object?[groupSpecs.Count];
            for (var g = 0; g < groupSpecs.Count; g++)
            {
                vals[g] = batch.Columns[g].IsNull(r) ? null : batch.Columns[g].GetValueAsObject(r);
            }
            var key = new GroupKey(vals, ignoreCaseFlags);
            if (window is not null && !window.Includes(key)) continue;
            var accs = GetOrCreateAccumulators(groups, key, measureSpecs, out _);
            var value = valCol.GetValueAsObject(r)!;
            if (accs[measureIndex].DistinctSet!.Add(value))
                window?.Account(groups, key, false, 32 + EstimateObjectBytes(value));
        }
    }

    private static AggAccumulator[] GetOrCreateAccumulators(
        Dictionary<GroupKey, AggAccumulator[]> groups,
        GroupKey key,
        IReadOnlyList<AggColumnSpec> measureSpecs,
        out bool created)
    {
        if (groups.TryGetValue(key, out var existing))
        {
            created = false;
            return existing;
        }
        var accs = new AggAccumulator[measureSpecs.Count];
        for (var m = 0; m < measureSpecs.Count; m++)
        {
            accs[m] = new AggAccumulator
            {
                UseDouble = measureSpecs[m].OutputType.IsFloatingPoint,
                DistinctSet = measureSpecs[m].Kind == AggregateKind.CountDistinct
                    ? new HashSet<object>(new PipelineValueEqualityComparer(measureSpecs[m].IgnoreCase))
                    : null,
            };
        }
        groups[key] = accs;
        created = true;
        return accs;
    }

    private static long EstimateObjectBytes(object? v) => v switch
    {
        null => 8,
        string s => 24 + (long)s.Length * 2,
        byte[] b => 24 + b.Length,
        _ => 24,
    };

    // MIN and MAX over one column can retain the very same object. Count each payload
    // once per group, including when an update leaves just one accumulator holding it.
    // The common single measure and MIN/MAX pair need no set.
    private static long RetainedExtrema(AggAccumulator[] accs, ref HashSet<object>? seen, bool[]? accounted = null)
    {
        object? first = null;
        long total = 0;
        for (var i = 0; i < accs.Length; i++)
        {
            if (accounted?[i] == true) continue;
            var value = accs[i].Min ?? accs[i].Max;
            if (value is not (string or byte[]) || ReferenceEquals(first, value)) continue;
            if (first is null) first = value;
            else if (accs.Length > 2 && !(seen ??= new(ReferenceEqualityComparer.Instance)).Add(value)) continue;
            total += EstimateObjectBytes(value);
        }
        seen?.Clear();
        return total;
    }

    private static long GroupBytes(GroupKey key, int measureCount)
    {
        var bytes = 128 + measureCount * 64L;
        foreach (var value in key.Values) bytes += EstimateObjectBytes(value);
        return bytes;
    }

    private static void UpdateExtreme(AggAccumulator acc, AggColumnSpec spec, object value)
    {
        var minimum = spec.Kind == AggregateKind.Minimum;
        ref var current = ref (minimum ? ref acc.Min : ref acc.Max);
        if (current is not null)
        {
            var order = PipelineValueComparer.CompareNonNullValues(value, current, spec.IgnoreCase);
            if (minimum ? order >= 0 : order <= 0) return;
        }
        current = value;
    }

    private static long AccumulateBatch(
        PipelineBatch batch,
        IReadOnlyList<AggColumnSpec> groupSpecs,
        IReadOnlyList<AggColumnSpec> measureSpecs,
        bool[] ignoreCaseFlags,
        Dictionary<GroupKey, AggAccumulator[]> groups,
        string componentName,
        ref int nextRow,
        ref long retainedExtrema,
        long stopAt = long.MaxValue,
        bool[]? accounted = null)
    {
        long addedStateBytes = 0;
        HashSet<object>? payloads = null;
        while (nextRow < batch.RowCount)
        {
            var r = nextRow++;
            var key = ExtractGroupKey(batch, r, groupSpecs, ignoreCaseFlags);
            var accs = GetOrCreateAccumulators(groups, key, measureSpecs, out var created);
            if (created) addedStateBytes += GroupBytes(key, measureSpecs.Count);
            var before = stopAt == long.MaxValue || created ? 0 : RetainedExtrema(accs, ref payloads, accounted);

            for (var m = 0; m < measureSpecs.Count; m++)
            {
                var spec = measureSpecs[m];
                var acc = accs[m];

                if (spec.Kind == AggregateKind.CountAll)
                {
                    acc.Count++;
                    continue;
                }

                if (spec.InputOrdinal < 0 || spec.InputOrdinal >= batch.Columns.Length || batch.Columns[spec.InputOrdinal].IsNull(r))
                {
                    continue;
                }

                var val = batch.Columns[spec.InputOrdinal].GetValueAsObject(r)!;
                switch (spec.Kind)
                {
                    case AggregateKind.Count:
                        acc.Count++;
                        break;

                    case AggregateKind.CountDistinct:
                        if (acc.DistinctSet!.Add(val))
                        {
                            addedStateBytes += 32 + EstimateObjectBytes(val);
                        }
                        break;

                    case AggregateKind.Sum:
                    case AggregateKind.Average:
                    {
                        var wasHasNumeric = acc.HasNumeric;
                        acc.Count++;
                        acc.HasNumeric = true;
                        if (acc.UseDouble || val is float or double)
                        {
                            if (!acc.UseDouble)
                            {
                                acc.DoubleSum = wasHasNumeric ? acc.DecimalSum.ToDouble() : 0.0;
                                acc.UseDouble = true;
                            }
                            acc.DoubleSum += Convert.ToDouble(val, CultureInfo.InvariantCulture);
                        }
                        else
                        {
                            try
                            {
                                var sd = val is SqlDecimal existingSd
                                    ? existingSd
                                    : new SqlDecimal(Convert.ToDecimal(val, CultureInfo.InvariantCulture));
                                if (!wasHasNumeric)
                                {
                                    // Preserve exact SqlDecimal(38, s) precision & scale without adding SqlDecimal(10, 0) zero.
                                    acc.DecimalSum = sd;
                                }
                                else
                                {
                                    acc.DecimalSum += sd;
                                }
                            }
                            catch (Exception ex) when (ex is OverflowException or SqlTypeException)
                            {
                                throw new SsisEngineException(
                                    SsisEngineErrorCodes.DataFlowFailed,
                                    $"Aggregate '{componentName}' arithmetic overflow while accumulating column ordinal {spec.InputOrdinal}: {ex.Message}",
                                    ex);
                            }
                        }
                        break;
                    }

                    case AggregateKind.Minimum or AggregateKind.Maximum:
                        UpdateExtreme(acc, spec, val);
                        break;
                }
            }
            if (stopAt != long.MaxValue)
            {
                retainedExtrema += RetainedExtrema(accs, ref payloads, accounted) - before;
                if (groups.Count > 1 && addedStateBytes + retainedExtrema >= stopAt) break;
            }
        }
        return addedStateBytes;
    }

    private static GroupKey ExtractGroupKey(
        PipelineBatch batch,
        int row,
        IReadOnlyList<AggColumnSpec> groupSpecs,
        bool[] ignoreCaseFlags)
    {
        var vals = new object?[groupSpecs.Count];
        for (var i = 0; i < groupSpecs.Count; i++)
        {
            var ord = groupSpecs[i].InputOrdinal;
            vals[i] = ord >= 0 && ord < batch.Columns.Length && !batch.Columns[ord].IsNull(row)
                ? batch.Columns[ord].GetValueAsObject(row)
                : null;
        }
        return new GroupKey(vals, ignoreCaseFlags);
    }

    private static async Task<long> EmitGroupsAsync(
        Dictionary<GroupKey, AggAccumulator[]> groups,
        IReadOnlyList<AggColumnSpec> groupSpecs,
        IReadOnlyList<AggColumnSpec> measureSpecs,
        PipelineSchema outSchema,
        int batchCap,
        PipelineChannel output,
        string componentName,
        CancellationToken cancellationToken)
    {
        var outBatch = new PipelineBatch(outSchema, batchCap);
        long emitted = 0;

        foreach (var (key, accs) in groups)
        {
            cancellationToken.ThrowIfCancellationRequested();
            WriteGroupRow(outBatch, key, accs, groupSpecs, measureSpecs, componentName);
            emitted++;
            if (outBatch.IsFull)
            {
                await output.WriteBatchAsync(outBatch, cancellationToken).ConfigureAwait(false);
                outBatch = new PipelineBatch(outSchema, batchCap);
            }
        }

        outBatch.EndOfRowset = true;
        await output.WriteBatchAsync(outBatch, cancellationToken).ConfigureAwait(false);
        return emitted;
    }

    private static void WriteGroupRow(
        PipelineBatch outBatch,
        GroupKey key,
        AggAccumulator[] accs,
        IReadOnlyList<AggColumnSpec> groupSpecs,
        IReadOnlyList<AggColumnSpec> measureSpecs,
        string componentName)
    {
        var row = outBatch.AllocateRow();

        for (var g = 0; g < groupSpecs.Count; g++)
        {
            outBatch.Columns[groupSpecs[g].OutputOrdinal].SetValueDirect(row, key.Values[g]);
        }

        for (var m = 0; m < measureSpecs.Count; m++)
        {
            var spec = measureSpecs[m];
            var acc = accs[m];
            object? result;
            try
            {
                result = spec.Kind switch
                {
                    AggregateKind.Count or AggregateKind.CountAll => acc.Count,
                    AggregateKind.CountDistinct => acc.DistinctSet is not null ? (long)acc.DistinctSet.Count : acc.Count,
                    AggregateKind.Sum => !acc.HasNumeric
                        ? null
                        : acc.UseDouble ? acc.DoubleSum : acc.DecimalSum,
                    AggregateKind.Average => acc.Count == 0
                        ? null
                        : acc.UseDouble ? acc.DoubleSum / acc.Count : acc.DecimalSum / new SqlDecimal(acc.Count),
                    AggregateKind.Minimum => acc.Min,
                    AggregateKind.Maximum => acc.Max,
                    _ => null,
                };
            }
            catch (Exception ex) when (ex is OverflowException or SqlTypeException)
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.DataFlowFailed,
                    $"Aggregate '{componentName}' arithmetic overflow computing '{outBatch.Schema[spec.OutputOrdinal].Name}': {ex.Message}",
                    ex);
            }

            var conv = PipelineTypeConverter.ConvertValue(result, spec.OutputType);
            if (!conv.Succeeded)
            {
                throw new SsisEngineException(
                    SsisEngineErrorCodes.DataFlowFailed,
                    $"Aggregate '{componentName}' failed converting result for column '{outBatch.Schema[spec.OutputOrdinal].Name}' to {spec.OutputType}: {conv.ErrorMessage ?? "conversion failed"}");
            }
            outBatch.Columns[spec.OutputOrdinal].SetValueDirect(row, conv.Value);
        }

        outBatch.CommitRowEstimatedBytes(row);
    }

    private static List<AggColumnSpec> BuildAggSpecs(PipelineOperatorContext context, PipelineSchema inputSchema, PipelineSchema outSchema)
    {
        var specs = new List<AggColumnSpec>();
        var primaryOutDef = context.Component.Outputs.FirstOrDefault(o => !o.IsErrorOut);
        if (primaryOutDef is null) return specs;

        foreach (var oc in primaryOutDef.OutputColumns)
        {
            if (!outSchema.TryResolveOrdinal(oc.LineageId, oc.Name, out var outOrd)) continue;
            var aggTypeRaw = PipelineOperatorContext.GetColumnProperty(oc, "AggregationType") ?? "0";
            var aggKind = ParseAggKind(aggTypeRaw);
            var srcRef = PipelineOperatorContext.GetColumnProperty(oc, "AggregationColumnId");
            var flagsStr = PipelineOperatorContext.GetColumnProperty(oc, "AggregationComparisonFlags");
            int.TryParse(flagsStr, NumberStyles.Integer, CultureInfo.InvariantCulture, out var flags);

            var inOrd = -1;
            if (!string.IsNullOrWhiteSpace(srcRef))
            {
                var normalized = DataConversionOperator.UnwrapLineageSyntax(srcRef);
                inputSchema.TryResolveOrdinal(normalized, normalized, out inOrd);
            }
            if (inOrd < 0 && aggKind != AggregateKind.CountAll)
            {
                inputSchema.TryGetOrdinalByName(oc.Name, out inOrd);
            }

            specs.Add(new AggColumnSpec(outOrd, inOrd, aggKind, outSchema[outOrd].DataType, IgnoreCase: (flags & 1) != 0));
        }

        return specs;
    }

    private static AggregateKind ParseAggKind(string raw) => raw.Trim().ToUpperInvariant() switch
    {
        "0" or "GROUPBY" => AggregateKind.GroupBy,
        "1" or "COUNT" => AggregateKind.Count,
        "2" or "COUNTALL" => AggregateKind.CountAll,
        "3" or "COUNTDISTINCT" => AggregateKind.CountDistinct,
        "4" or "SUM" => AggregateKind.Sum,
        "5" or "AVERAGE" or "AVG" => AggregateKind.Average,
        "6" or "MINIMUM" or "MIN" => AggregateKind.Minimum,
        "7" or "MAXIMUM" or "MAX" => AggregateKind.Maximum,
        _ => AggregateKind.GroupBy,
    };

    private static bool CanUseSingleKeyFastPath(
        List<AggColumnSpec> groupSpecs,
        List<AggColumnSpec> measureSpecs,
        PipelineSchema inputSchema,
        PipelineSchema outSchema)
    {
        if (groupSpecs.Count != 1) return false;
        var g = groupSpecs[0];
        if (g.InputOrdinal < 0 || g.InputOrdinal >= inputSchema.Count) return false;
        if (g.OutputOrdinal < 0 || g.OutputOrdinal >= outSchema.Count) return false;
        var gInType = inputSchema[g.InputOrdinal].DataType;
        if (!outSchema[g.OutputOrdinal].DataType.Equals(gInType)) return false;
        var gk = gInType.Kind;
        if (gk is not (SsisDataTypeKind.I4 or SsisDataTypeKind.I8 or SsisDataTypeKind.Str or SsisDataTypeKind.Wstr))
            return false;

        for (var m = 0; m < measureSpecs.Count; m++)
        {
            var ms = measureSpecs[m];
            if (ms.Kind == AggregateKind.CountDistinct) return false;
            if (ms.Kind == AggregateKind.CountAll) continue;
            if (ms.InputOrdinal < 0 || ms.InputOrdinal >= inputSchema.Count) return false;
            var mk = inputSchema[ms.InputOrdinal].DataType.Kind;
            if (ms.Kind is AggregateKind.Sum or AggregateKind.Average or AggregateKind.Minimum or AggregateKind.Maximum)
            {
                if (mk is not (SsisDataTypeKind.I4 or SsisDataTypeKind.I8 or SsisDataTypeKind.R8 or SsisDataTypeKind.R4
                    or SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric))
                    return false;
            }
        }
        return true;
    }

    private sealed class FastMeasureState
    {
        public readonly AggColumnSpec Spec;
        public readonly SsisDataTypeKind InKind;
        public readonly bool UseDouble;
        public bool UseDecimal;
        public long[] Counts = [];
        public long[] IntSums = [];
        public double[] DoubleSums = [];
        public SqlDecimal[] DecSums = [];
        public long[] IntMinMax = [];
        public double[] DoubleMinMax = [];
        public SqlDecimal[] DecMinMax = [];

        public FastMeasureState(AggColumnSpec spec, SsisDataTypeKind inKind)
        {
            Spec = spec;
            InKind = inKind;
            UseDouble = spec.Kind is AggregateKind.Sum or AggregateKind.Average
                && (spec.OutputType.IsFloatingPoint || inKind is SsisDataTypeKind.R4 or SsisDataTypeKind.R8);
            UseDecimal = spec.Kind is AggregateKind.Sum or AggregateKind.Average
                && !UseDouble
                && inKind is not (SsisDataTypeKind.I4 or SsisDataTypeKind.I8);
        }

        public void EnsureCapacity(int needed)
        {
            if (Counts.Length >= needed) return;
            var newCap = Math.Max(needed, Math.Max(256, Counts.Length * 2));
            Array.Resize(ref Counts, newCap);
            switch (Spec.Kind)
            {
                case AggregateKind.Sum or AggregateKind.Average:
                    if (UseDouble) Array.Resize(ref DoubleSums, newCap);
                    else if (UseDecimal) Array.Resize(ref DecSums, newCap);
                    else Array.Resize(ref IntSums, newCap);
                    break;
                case AggregateKind.Minimum or AggregateKind.Maximum:
                    if (InKind is SsisDataTypeKind.I4 or SsisDataTypeKind.I8) Array.Resize(ref IntMinMax, newCap);
                    else if (InKind is SsisDataTypeKind.R4 or SsisDataTypeKind.R8) Array.Resize(ref DoubleMinMax, newCap);
                    else Array.Resize(ref DecMinMax, newCap);
                    break;
            }
        }

        public void PromoteIntSumsToDecimal(int activeGroups)
        {
            if (UseDecimal) return;
            DecSums = new SqlDecimal[Counts.Length];
            for (var k = 0; k < activeGroups; k++)
            {
                if (Counts[k] > 0)
                {
                    DecSums[k] = new SqlDecimal(IntSums[k]);
                }
            }
            IntSums = [];
            UseDecimal = true;
        }
    }

    private static object? ConvertOrThrow(object? value, SsisDataType targetType, string componentName, string colName)
    {
        var conv = PipelineTypeConverter.ConvertValue(value, targetType);
        if (!conv.Succeeded)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.DataFlowFailed,
                $"Aggregate '{componentName}' failed converting result for column '{colName}' to {targetType}: {conv.ErrorMessage ?? "conversion failed"}");
        }
        return conv.Value;
    }

    private static async Task<long> ExecuteSingleKeyFastPathAsync(
        PipelineOperatorContext context,
        PipelineChannel input,
        PipelineChannel primaryOut,
        PipelineSchema outSchema,
        List<AggColumnSpec> groupSpecs,
        List<AggColumnSpec> measureSpecs,
        bool[] ignoreCaseFlags,
        int batchCap,
        long memBudget,
        CancellationToken cancellationToken)
    {
        var groupSpec = groupSpecs[0];
        var keyOrd = groupSpec.InputOrdinal;
        var keyKind = input.Schema[keyOrd].DataType.Kind;
        var strCmp = groupSpec.IgnoreCase ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal;
        var componentName = context.Component.Name;

        Dictionary<int, int>? i4Map = keyKind == SsisDataTypeKind.I4 ? new Dictionary<int, int>(1024) : null;
        Dictionary<long, int>? i8Map = keyKind == SsisDataTypeKind.I8 ? new Dictionary<long, int>(1024) : null;
        Dictionary<string, int>? strMap = keyKind is SsisDataTypeKind.Str or SsisDataTypeKind.Wstr ? new Dictionary<string, int>(1024, strCmp) : null;

        var keyCap = 256;
        var i4Keys = keyKind == SsisDataTypeKind.I4 ? new int[keyCap] : null;
        var i8Keys = keyKind == SsisDataTypeKind.I8 ? new long[keyCap] : null;
        var strKeys = keyKind is SsisDataTypeKind.Str or SsisDataTypeKind.Wstr ? new string?[keyCap] : null;
        var keyIsNull = new bool[keyCap];
        var nullGroupSlot = -1;
        var groupCount = 0;

        var mCount = measureSpecs.Count;
        var states = new FastMeasureState[mCount];
        for (var m = 0; m < mCount; m++)
        {
            var ms = measureSpecs[m];
            var mk = ms.InputOrdinal >= 0 ? input.Schema[ms.InputOrdinal].DataType.Kind : SsisDataTypeKind.I8;
            states[m] = new FastMeasureState(ms, mk);
            states[m].EnsureCapacity(keyCap);
        }

        void EnsureGroupCap(int needed)
        {
            if (needed <= keyIsNull.Length) return;
            var nc = Math.Max(needed, keyIsNull.Length * 2);
            Array.Resize(ref keyIsNull, nc);
            if (i4Keys is not null) Array.Resize(ref i4Keys, nc);
            if (i8Keys is not null) Array.Resize(ref i8Keys, nc);
            if (strKeys is not null) Array.Resize(ref strKeys, nc);
            for (var m = 0; m < mCount; m++) states[m].EnsureCapacity(nc);
        }

        var bytesPerGroupSlot = 64L + mCount * 32L;
        long estimatedStateBytes = 0;
        var rowSlots = new int[10_000];
        var exceededBudget = false;

        while (!exceededBudget && await input.Reader.WaitToReadAsync(cancellationToken).ConfigureAwait(false))
        {
            while (!exceededBudget && input.Reader.TryRead(out var inBatch))
            {
                cancellationToken.ThrowIfCancellationRequested();
                var rowCount = inBatch.RowCount;
                if (rowCount == 0) continue;
                if (rowSlots.Length < rowCount) rowSlots = new int[rowCount];

                var keyCol = inBatch.Columns[keyOrd];

                // Pass 1: Resolve dense group slot per row with zero allocations.
                if (i4Map is not null)
                {
                    var arr = keyCol.I4Array!;
                    for (var r = 0; r < rowCount; r++)
                    {
                        if (keyCol.IsNull(r))
                        {
                            if (nullGroupSlot < 0)
                            {
                                nullGroupSlot = groupCount++;
                                EnsureGroupCap(groupCount);
                                keyIsNull[nullGroupSlot] = true;
                                estimatedStateBytes += bytesPerGroupSlot;
                            }
                            rowSlots[r] = nullGroupSlot;
                        }
                        else
                        {
                            var k = arr[r];
                            ref var slot = ref CollectionsMarshal.GetValueRefOrAddDefault(i4Map, k, out var exists);
                            if (!exists)
                            {
                                slot = groupCount++;
                                EnsureGroupCap(groupCount);
                                i4Keys![slot] = k;
                                estimatedStateBytes += bytesPerGroupSlot;
                            }
                            rowSlots[r] = slot;
                        }
                    }
                }
                else if (i8Map is not null)
                {
                    var arr = keyCol.I8Array!;
                    for (var r = 0; r < rowCount; r++)
                    {
                        if (keyCol.IsNull(r))
                        {
                            if (nullGroupSlot < 0)
                            {
                                nullGroupSlot = groupCount++;
                                EnsureGroupCap(groupCount);
                                keyIsNull[nullGroupSlot] = true;
                                estimatedStateBytes += bytesPerGroupSlot;
                            }
                            rowSlots[r] = nullGroupSlot;
                        }
                        else
                        {
                            var k = arr[r];
                            ref var slot = ref CollectionsMarshal.GetValueRefOrAddDefault(i8Map, k, out var exists);
                            if (!exists)
                            {
                                slot = groupCount++;
                                EnsureGroupCap(groupCount);
                                i8Keys![slot] = k;
                                estimatedStateBytes += bytesPerGroupSlot;
                            }
                            rowSlots[r] = slot;
                        }
                    }
                }
                else
                {
                    var arr = keyCol.StringArray!;
                    for (var r = 0; r < rowCount; r++)
                    {
                        if (keyCol.IsNull(r))
                        {
                            if (nullGroupSlot < 0)
                            {
                                nullGroupSlot = groupCount++;
                                EnsureGroupCap(groupCount);
                                keyIsNull[nullGroupSlot] = true;
                                estimatedStateBytes += bytesPerGroupSlot;
                            }
                            rowSlots[r] = nullGroupSlot;
                        }
                        else
                        {
                            var k = arr[r] ?? string.Empty;
                            ref var slot = ref CollectionsMarshal.GetValueRefOrAddDefault(strMap!, k, out var exists);
                            if (!exists)
                            {
                                slot = groupCount++;
                                EnsureGroupCap(groupCount);
                                strKeys![slot] = k;
                                estimatedStateBytes += bytesPerGroupSlot + 24L + (long)k.Length * 2;
                            }
                            rowSlots[r] = slot;
                        }
                    }
                }

                // Pass 2: Columnar measure accumulation across rowSlots (tight typed loops, zero boxing!).
                for (var m = 0; m < mCount; m++)
                {
                    var st = states[m];
                    var counts = st.Counts;
                    var kind = st.Spec.Kind;
                    if (kind == AggregateKind.CountAll)
                    {
                        for (var r = 0; r < rowCount; r++) counts[rowSlots[r]]++;
                        continue;
                    }

                    var mCol = inBatch.Columns[st.Spec.InputOrdinal];
                    if (kind == AggregateKind.Count)
                    {
                        for (var r = 0; r < rowCount; r++)
                        {
                            if (!mCol.IsNull(r)) counts[rowSlots[r]]++;
                        }
                        continue;
                    }

                    var mk = st.InKind;
                    if (kind is AggregateKind.Sum or AggregateKind.Average)
                    {
                        if (st.UseDouble)
                        {
                            var sums = st.DoubleSums;
                            if (mk == SsisDataTypeKind.R8)
                            {
                                var src = mCol.R8Array!;
                                for (var r = 0; r < rowCount; r++)
                                {
                                    if (mCol.IsNull(r)) continue;
                                    var s = rowSlots[r];
                                    counts[s]++;
                                    sums[s] += src[r];
                                }
                            }
                            else if (mk == SsisDataTypeKind.R4)
                            {
                                var src = mCol.R4Array!;
                                for (var r = 0; r < rowCount; r++)
                                {
                                    if (mCol.IsNull(r)) continue;
                                    var s = rowSlots[r];
                                    counts[s]++;
                                    sums[s] += src[r];
                                }
                            }
                            else if (mk == SsisDataTypeKind.I4)
                            {
                                var src = mCol.I4Array!;
                                for (var r = 0; r < rowCount; r++)
                                {
                                    if (mCol.IsNull(r)) continue;
                                    var s = rowSlots[r];
                                    counts[s]++;
                                    sums[s] += src[r];
                                }
                            }
                            else if (mk == SsisDataTypeKind.I8)
                            {
                                var src = mCol.I8Array!;
                                for (var r = 0; r < rowCount; r++)
                                {
                                    if (mCol.IsNull(r)) continue;
                                    var s = rowSlots[r];
                                    counts[s]++;
                                    sums[s] += src[r];
                                }
                            }
                            else
                            {
                                var src = mCol.DecimalArray!;
                                for (var r = 0; r < rowCount; r++)
                                {
                                    if (mCol.IsNull(r)) continue;
                                    var s = rowSlots[r];
                                    counts[s]++;
                                    sums[s] += src[r].ToDouble();
                                }
                            }
                        }
                        else if (mk == SsisDataTypeKind.I4 && !st.UseDecimal)
                        {
                            var src = mCol.I4Array!;
                            var sums = st.IntSums;
                            for (var r = 0; r < rowCount; r++)
                            {
                                if (mCol.IsNull(r)) continue;
                                var s = rowSlots[r];
                                var v = src[r];
                                try
                                {
                                    checked { sums[s] += v; }
                                    counts[s]++;
                                }
                                catch (OverflowException)
                                {
                                    st.PromoteIntSumsToDecimal(groupCount);
                                    AccumulateIntAsDecimalTail(mCol, rowSlots, r, rowCount, counts, st.DecSums, isI8: false, componentName, st.Spec.InputOrdinal);
                                    break;
                                }
                            }
                        }
                        else if (mk == SsisDataTypeKind.I8 && !st.UseDecimal)
                        {
                            var src = mCol.I8Array!;
                            var sums = st.IntSums;
                            for (var r = 0; r < rowCount; r++)
                            {
                                if (mCol.IsNull(r)) continue;
                                var s = rowSlots[r];
                                var v = src[r];
                                try
                                {
                                    checked { sums[s] += v; }
                                    counts[s]++;
                                }
                                catch (OverflowException)
                                {
                                    st.PromoteIntSumsToDecimal(groupCount);
                                    AccumulateIntAsDecimalTail(mCol, rowSlots, r, rowCount, counts, st.DecSums, isI8: true, componentName, st.Spec.InputOrdinal);
                                    break;
                                }
                            }
                        }
                        else if (mk is SsisDataTypeKind.I4 or SsisDataTypeKind.I8)
                        {
                            AccumulateIntAsDecimalTail(mCol, rowSlots, 0, rowCount, counts, st.DecSums, isI8: mk == SsisDataTypeKind.I8, componentName, st.Spec.InputOrdinal);
                        }
                        else
                        {
                            var src = mCol.DecimalArray!;
                            var sums = st.DecSums;
                            try
                            {
                                for (var r = 0; r < rowCount; r++)
                                {
                                    if (mCol.IsNull(r)) continue;
                                    var s = rowSlots[r];
                                    var cPrev = counts[s]++;
                                    sums[s] = cPrev == 0 ? src[r] : sums[s] + src[r];
                                }
                            }
                            catch (Exception ex) when (ex is OverflowException or SqlTypeException)
                            {
                                throw new SsisEngineException(
                                    SsisEngineErrorCodes.DataFlowFailed,
                                    $"Aggregate '{componentName}' arithmetic overflow while accumulating column ordinal {st.Spec.InputOrdinal}: {ex.Message}",
                                    ex);
                            }
                        }
                    }
                    else if (kind == AggregateKind.Minimum)
                    {
                        if (mk == SsisDataTypeKind.I4)
                        {
                            var src = mCol.I4Array!;
                            var mm = st.IntMinMax;
                            for (var r = 0; r < rowCount; r++)
                            {
                                if (mCol.IsNull(r)) continue;
                                var s = rowSlots[r];
                                var v = src[r];
                                if (counts[s]++ == 0 || v < mm[s]) mm[s] = v;
                            }
                        }
                        else if (mk == SsisDataTypeKind.I8)
                        {
                            var src = mCol.I8Array!;
                            var mm = st.IntMinMax;
                            for (var r = 0; r < rowCount; r++)
                            {
                                if (mCol.IsNull(r)) continue;
                                var s = rowSlots[r];
                                var v = src[r];
                                if (counts[s]++ == 0 || v < mm[s]) mm[s] = v;
                            }
                        }
                        else if (mk is SsisDataTypeKind.R8 or SsisDataTypeKind.R4)
                        {
                            var r8Arr = mCol.R8Array;
                            var r4Arr = mCol.R4Array;
                            var mm = st.DoubleMinMax;
                            for (var r = 0; r < rowCount; r++)
                            {
                                if (mCol.IsNull(r)) continue;
                                var s = rowSlots[r];
                                var v = r8Arr is not null ? r8Arr[r] : r4Arr![r];
                                if (counts[s]++ == 0 || v.CompareTo(mm[s]) < 0) mm[s] = v;
                            }
                        }
                        else
                        {
                            var src = mCol.DecimalArray!;
                            var mm = st.DecMinMax;
                            for (var r = 0; r < rowCount; r++)
                            {
                                if (mCol.IsNull(r)) continue;
                                var s = rowSlots[r];
                                var v = src[r];
                                if (counts[s]++ == 0 || v.CompareTo(mm[s]) < 0) mm[s] = v;
                            }
                        }
                    }
                    else if (kind == AggregateKind.Maximum)
                    {
                        if (mk == SsisDataTypeKind.I4)
                        {
                            var src = mCol.I4Array!;
                            var mm = st.IntMinMax;
                            for (var r = 0; r < rowCount; r++)
                            {
                                if (mCol.IsNull(r)) continue;
                                var s = rowSlots[r];
                                var v = src[r];
                                if (counts[s]++ == 0 || v > mm[s]) mm[s] = v;
                            }
                        }
                        else if (mk == SsisDataTypeKind.I8)
                        {
                            var src = mCol.I8Array!;
                            var mm = st.IntMinMax;
                            for (var r = 0; r < rowCount; r++)
                            {
                                if (mCol.IsNull(r)) continue;
                                var s = rowSlots[r];
                                var v = src[r];
                                if (counts[s]++ == 0 || v > mm[s]) mm[s] = v;
                            }
                        }
                        else if (mk is SsisDataTypeKind.R8 or SsisDataTypeKind.R4)
                        {
                            var r8Arr = mCol.R8Array;
                            var r4Arr = mCol.R4Array;
                            var mm = st.DoubleMinMax;
                            for (var r = 0; r < rowCount; r++)
                            {
                                if (mCol.IsNull(r)) continue;
                                var s = rowSlots[r];
                                var v = r8Arr is not null ? r8Arr[r] : r4Arr![r];
                                if (counts[s]++ == 0 || v.CompareTo(mm[s]) > 0) mm[s] = v;
                            }
                        }
                        else
                        {
                            var src = mCol.DecimalArray!;
                            var mm = st.DecMinMax;
                            for (var r = 0; r < rowCount; r++)
                            {
                                if (mCol.IsNull(r)) continue;
                                var s = rowSlots[r];
                                var v = src[r];
                                if (counts[s]++ == 0 || v.CompareTo(mm[s]) > 0) mm[s] = v;
                            }
                        }
                    }
                }

                if (estimatedStateBytes >= memBudget)
                {
                    exceededBudget = true;
                    break;
                }
            }
        }

        if (exceededBudget)
        {
            // Seamless spill transition: flush fast-path dense state into encrypted hash partitions synchronously,
            // clear every fast-path reference so GC can reclaim them immediately, then complete the remaining stream
            // via bounded partitioned spill-merge without retaining 2x peak RAM.
            const int PartitionCount = 8;
            var (partialStateSchema, measureStateBaseCol) = BuildPartialStateSchema(groupSpecs, measureSpecs, input.Schema, outSchema);
            var spillCap = Math.Min(batchCap, 512);
            var partialStatePartitions = new EncryptedSpillPartition[PartitionCount];
            var partialStateBuffers = new PipelineBatch[PartitionCount];
            try
            {
                for (var p = 0; p < PartitionCount; p++)
                {
                    partialStatePartitions[p] = context.SpillStore.CreatePartition(partialStateSchema);
                    partialStateBuffers[p] = new PipelineBatch(partialStateSchema, spillCap);
                }

                SpillFastGroupsToPartitions(
                    groupCount,
                    keyIsNull,
                    i4Keys,
                    i8Keys,
                    strKeys,
                    states,
                    measureSpecs,
                    measureStateBaseCol,
                    partialStateSchema,
                    partialStatePartitions,
                    partialStateBuffers,
                    spillCap,
                    ignoreCaseFlags[0]);
            }
            catch
            {
                foreach (var part in partialStatePartitions)
                {
                    try { part?.Dispose(); } catch { }
                }
                throw;
            }

            // Release all fast-path dictionaries and columnar arrays before awaiting steps 2 & 3.
            i4Map = null;
            i8Map = null;
            strMap = null;
            rowSlots = null!;
            keyIsNull = null!;
            i4Keys = null;
            i8Keys = null;
            strKeys = null;
            states = null!;

            return await FinishSpilledSingleKeyAsync(
                context,
                input,
                primaryOut,
                outSchema,
                groupSpecs,
                measureSpecs,
                ignoreCaseFlags,
                batchCap,
                memBudget,
                partialStateSchema,
                measureStateBaseCol,
                partialStatePartitions,
                partialStateBuffers,
                cancellationToken).ConfigureAwait(false);
        }

        // Emit output batches directly from dense group slots
        long emitted = 0;
        var outBatch = new PipelineBatch(outSchema, Math.Min(batchCap, Math.Max(1, groupCount)));
        for (var g = 0; g < groupCount; g++)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var dst = outBatch.AllocateRow();
            if (keyIsNull[g])
            {
                outBatch.Columns[groupSpec.OutputOrdinal].SetNull(dst);
            }
            else if (i4Keys is not null)
            {
                outBatch.Columns[groupSpec.OutputOrdinal].SetInt32(dst, i4Keys[g]);
            }
            else if (i8Keys is not null)
            {
                outBatch.Columns[groupSpec.OutputOrdinal].SetInt64(dst, i8Keys[g]);
            }
            else
            {
                outBatch.Columns[groupSpec.OutputOrdinal].SetString(dst, strKeys![g]);
            }

            for (var m = 0; m < mCount; m++)
            {
                var st = states[m];
                var dstCol = outBatch.Columns[st.Spec.OutputOrdinal];
                var colName = outSchema[st.Spec.OutputOrdinal].Name;
                var cnt = st.Counts[g];
                try
                {
                    switch (st.Spec.Kind)
                    {
                        case AggregateKind.CountAll or AggregateKind.Count:
                            if (st.Spec.OutputType.Kind == SsisDataTypeKind.UI8) dstCol.SetUInt64(dst, checked((ulong)cnt));
                            else if (st.Spec.OutputType.Kind == SsisDataTypeKind.UI4) dstCol.SetUInt32(dst, checked((uint)cnt));
                            else if (st.Spec.OutputType.Kind == SsisDataTypeKind.I8) dstCol.SetInt64(dst, cnt);
                            else if (st.Spec.OutputType.Kind == SsisDataTypeKind.I4) dstCol.SetInt32(dst, checked((int)cnt));
                            else dstCol.SetValueDirect(dst, ConvertOrThrow(cnt, st.Spec.OutputType, componentName, colName));
                            break;

                        case AggregateKind.Sum:
                            if (cnt == 0) { dstCol.SetNull(dst); break; }
                            if (st.UseDouble)
                            {
                                var dv = st.DoubleSums[g];
                                if (st.Spec.OutputType.Kind == SsisDataTypeKind.R8 && double.IsFinite(dv)) dstCol.SetDouble(dst, dv);
                                else dstCol.SetValueDirect(dst, ConvertOrThrow(dv, st.Spec.OutputType, componentName, colName));
                            }
                            else if (st.UseDecimal)
                            {
                                var sd = st.DecSums[g];
                                if (st.Spec.OutputType.IsDecimalLike)
                                {
                                    dstCol.SetSqlDecimal(dst, ConvertSqlDecimalToTarget(sd, st.Spec.OutputType));
                                }
                                else dstCol.SetValueDirect(dst, ConvertOrThrow(sd, st.Spec.OutputType, componentName, colName));
                            }
                            else
                            {
                                if (st.Spec.OutputType.Kind == SsisDataTypeKind.I8) dstCol.SetInt64(dst, st.IntSums[g]);
                                else if (st.Spec.OutputType.Kind == SsisDataTypeKind.I4) dstCol.SetInt32(dst, checked((int)st.IntSums[g]));
                                else dstCol.SetValueDirect(dst, ConvertOrThrow(st.IntSums[g], st.Spec.OutputType, componentName, colName));
                            }
                            break;

                        case AggregateKind.Average:
                            if (cnt == 0) { dstCol.SetNull(dst); break; }
                            if (st.UseDouble)
                                dstCol.SetValueDirect(dst, ConvertOrThrow(st.DoubleSums[g] / cnt, st.Spec.OutputType, componentName, colName));
                            else if (st.UseDecimal)
                                dstCol.SetValueDirect(dst, ConvertOrThrow(st.DecSums[g] / new SqlDecimal(cnt), st.Spec.OutputType, componentName, colName));
                            else
                                dstCol.SetValueDirect(dst, ConvertOrThrow(new SqlDecimal(st.IntSums[g]) / new SqlDecimal(cnt), st.Spec.OutputType, componentName, colName));
                            break;

                        case AggregateKind.Minimum or AggregateKind.Maximum:
                            if (cnt == 0) { dstCol.SetNull(dst); break; }
                            if (st.InKind == SsisDataTypeKind.I4 && st.Spec.OutputType.Kind == SsisDataTypeKind.I4) dstCol.SetInt32(dst, checked((int)st.IntMinMax[g]));
                            else if (st.InKind == SsisDataTypeKind.I8 && st.Spec.OutputType.Kind == SsisDataTypeKind.I8) dstCol.SetInt64(dst, st.IntMinMax[g]);
                            else if (st.InKind is SsisDataTypeKind.R4 or SsisDataTypeKind.R8 && st.Spec.OutputType.Kind == SsisDataTypeKind.R8 && double.IsFinite(st.DoubleMinMax[g])) dstCol.SetDouble(dst, st.DoubleMinMax[g]);
                            else if (st.InKind is SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric && st.Spec.OutputType.IsDecimalLike)
                                dstCol.SetSqlDecimal(dst, ConvertSqlDecimalToTarget(st.DecMinMax[g], st.Spec.OutputType));
                            else if (st.InKind is SsisDataTypeKind.I4 or SsisDataTypeKind.I8) dstCol.SetValueDirect(dst, ConvertOrThrow(st.IntMinMax[g], st.Spec.OutputType, componentName, colName));
                            else if (st.InKind is SsisDataTypeKind.R4 or SsisDataTypeKind.R8) dstCol.SetValueDirect(dst, ConvertOrThrow(st.InKind == SsisDataTypeKind.R4 ? (object)(float)st.DoubleMinMax[g] : st.DoubleMinMax[g], st.Spec.OutputType, componentName, colName));
                            else dstCol.SetValueDirect(dst, ConvertOrThrow(st.DecMinMax[g], st.Spec.OutputType, componentName, colName));
                            break;
                    }
                }
                catch (Exception ex) when (ex is OverflowException or SqlTypeException)
                {
                    throw new SsisEngineException(
                        SsisEngineErrorCodes.DataFlowFailed,
                        $"Aggregate '{componentName}' arithmetic overflow computing '{colName}': {ex.Message}",
                        ex);
                }
            }

            emitted++;
            if (outBatch.IsFull)
            {
                outBatch.RecomputeEstimatedBytes();
                var isLast = g + 1 == groupCount;
                if (isLast) outBatch.EndOfRowset = true;
                await primaryOut.WriteBatchAsync(outBatch, cancellationToken).ConfigureAwait(false);
                if (isLast) return emitted;
                outBatch = new PipelineBatch(outSchema, Math.Min(batchCap, groupCount - g - 1));
            }
        }

        outBatch.RecomputeEstimatedBytes();
        outBatch.EndOfRowset = true;
        await primaryOut.WriteBatchAsync(outBatch, cancellationToken).ConfigureAwait(false);
        return emitted;
    }

    private static SqlDecimal ConvertSqlDecimalToTarget(SqlDecimal sd, SsisDataType targetType)
    {
        var p = (byte)Math.Clamp(
            targetType.Kind == SsisDataTypeKind.Cy ? 19
            : targetType.Kind == SsisDataTypeKind.Decimal ? 29
            : (targetType.Precision ?? 38),
            1, 38);
        var sc = (byte)Math.Clamp(
            targetType.Kind == SsisDataTypeKind.Cy ? 4
            : (targetType.Scale ?? sd.Scale),
            0, p);
        return sd.Precision != p || sd.Scale != sc ? SqlDecimal.ConvertToPrecScale(sd, p, sc) : sd;
    }

    private static void AccumulateIntAsDecimalTail(
        PipelineColumnBuffer mCol,
        int[] rowSlots,
        int startRow,
        int rowCount,
        long[] counts,
        SqlDecimal[] decSums,
        bool isI8,
        string componentName,
        int inputOrdinal)
    {
        var i8Arr = isI8 ? mCol.I8Array! : null;
        var i4Arr = isI8 ? null : mCol.I4Array!;
        try
        {
            for (var r = startRow; r < rowCount; r++)
            {
                if (mCol.IsNull(r)) continue;
                var s = rowSlots[r];
                var sd = new SqlDecimal(isI8 ? i8Arr![r] : i4Arr![r]);
                var cPrev = counts[s]++;
                decSums[s] = cPrev == 0 ? sd : decSums[s] + sd;
            }
        }
        catch (Exception ex) when (ex is OverflowException or SqlTypeException)
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.DataFlowFailed,
                $"Aggregate '{componentName}' arithmetic overflow while accumulating column ordinal {inputOrdinal}: {ex.Message}",
                ex);
        }
    }

    private static void SpillFastGroupsToPartitions(
        int groupCount,
        bool[] keyIsNull,
        int[]? i4Keys,
        long[]? i8Keys,
        string?[]? strKeys,
        FastMeasureState[] states,
        List<AggColumnSpec> measureSpecs,
        int[] measureStateBaseCol,
        PipelineSchema partialStateSchema,
        EncryptedSpillPartition[] partialStatePartitions,
        PipelineBatch[] partialStateBuffers,
        int spillCap,
        bool ignoreCase)
    {
        var partCount = partialStatePartitions.Length;
        for (var g = 0; g < groupCount; g++)
        {
            object? keyVal = keyIsNull[g]
                ? null
                : i4Keys is not null ? i4Keys[g]
                : i8Keys is not null ? i8Keys[g]
                : strKeys![g];

            var hc = new HashCode();
            hc.Add(PipelineValueComparer.GetCanonicalHashCode(keyVal, ignoreCase));
            var p = (hc.ToHashCode() & 0x7FFFFFFF) % partCount;

            var buf = partialStateBuffers[p];
            var row = buf.AllocateRow();
            buf.Columns[0].SetValueDirect(row, keyVal);

            for (var m = 0; m < measureSpecs.Count; m++)
            {
                var spec = measureSpecs[m];
                var st = states[m];
                var c = measureStateBaseCol[m];
                var cnt = st.Counts[g];
                switch (spec.Kind)
                {
                    case AggregateKind.Count:
                    case AggregateKind.CountAll:
                        buf.Columns[c].SetInt64(row, cnt);
                        break;
                    case AggregateKind.Sum:
                    case AggregateKind.Average:
                        buf.Columns[c].SetInt64(row, cnt);
                        buf.Columns[c + 1].SetBool(row, cnt > 0);
                        buf.Columns[c + 2].SetBool(row, st.UseDouble);
                        buf.Columns[c + 3].SetSqlDecimal(row, cnt == 0 || st.UseDouble ? new SqlDecimal(0) : (st.UseDecimal ? st.DecSums[g] : new SqlDecimal(st.IntSums[g])));
                        buf.Columns[c + 4].SetDouble(row, cnt > 0 && st.UseDouble ? st.DoubleSums[g] : 0.0);
                        break;
                    case AggregateKind.Minimum:
                    case AggregateKind.Maximum:
                        if (cnt == 0) buf.Columns[c].SetNull(row);
                        else if (st.InKind == SsisDataTypeKind.I4) buf.Columns[c].SetInt32(row, (int)st.IntMinMax[g]);
                        else if (st.InKind == SsisDataTypeKind.I8) buf.Columns[c].SetInt64(row, st.IntMinMax[g]);
                        else if (st.InKind == SsisDataTypeKind.R4) buf.Columns[c].SetSingle(row, (float)st.DoubleMinMax[g]);
                        else if (st.InKind == SsisDataTypeKind.R8) buf.Columns[c].SetDouble(row, st.DoubleMinMax[g]);
                        else buf.Columns[c].SetSqlDecimal(row, st.DecMinMax[g]);
                        break;
                }
            }

            buf.CommitRowEstimatedBytes(row);
            if (buf.IsFull)
            {
                partialStatePartitions[p].WriteBatch(buf);
                partialStateBuffers[p] = new PipelineBatch(partialStateSchema, spillCap);
            }
        }
    }

    private static async Task<long> FinishSpilledSingleKeyAsync(
        PipelineOperatorContext context,
        PipelineChannel input,
        PipelineChannel primaryOut,
        PipelineSchema outSchema,
        List<AggColumnSpec> groupSpecs,
        List<AggColumnSpec> measureSpecs,
        bool[] ignoreCaseFlags,
        int batchCap,
        long memBudget,
        PipelineSchema partialStateSchema,
        int[] measureStateBaseCol,
        EncryptedSpillPartition[] partialStatePartitions,
        PipelineBatch[] partialStateBuffers,
        CancellationToken cancellationToken)
    {
        var partCount = partialStatePartitions.Length;

        try
        {
            // 2. Drain remaining input batches into bounded hash table, spilling whenever memBudget is reached.
            var groups = new Dictionary<GroupKey, AggAccumulator[]>();
            long estimatedStateBytes = 0;
            var emptyDistinct = Array.Empty<int>();

            await foreach (var inBatch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (inBatch.RowCount == 0) continue;

                var row = 0;
                long retainedExtrema = 0;
                estimatedStateBytes += AccumulateBatch(inBatch, groupSpecs, measureSpecs, ignoreCaseFlags, groups, context.Component.Name, ref row, ref retainedExtrema);
                if (estimatedStateBytes >= memBudget)
                {
                    SpillPartialGroupsToPartitions(
                        groups, groupSpecs, measureSpecs, measureStateBaseCol,
                        partialStateSchema, partialStatePartitions, partialStateBuffers,
                        emptyDistinct, null, null, null);
                    groups.Clear();
                    estimatedStateBytes = 0;
                }
            }

            if (groups.Count > 0)
            {
                SpillPartialGroupsToPartitions(
                    groups, groupSpecs, measureSpecs, measureStateBaseCol,
                    partialStateSchema, partialStatePartitions, partialStateBuffers,
                    emptyDistinct, null, null, null);
                groups.Clear();
            }

            for (var p = 0; p < partCount; p++)
            {
                if (partialStateBuffers[p].RowCount > 0)
                {
                    partialStatePartitions[p].WriteBatch(partialStateBuffers[p]);
                    partialStateBuffers[p] = new PipelineBatch(partialStateSchema, 1);
                }
            }

            // 3. Merge each encrypted hash partition independently with bounded memory.
            long totalEmitted = 0;
            var outBatch = new PipelineBatch(outSchema, batchCap);
            for (var p = 0; p < partCount; p++)
            {
                var partGroups = new Dictionary<GroupKey, AggAccumulator[]>();
                foreach (var pBatch in partialStatePartitions[p].ReadAllBatches())
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    MergePartialStateBatch(
                        pBatch, groupSpecs, measureSpecs, measureStateBaseCol,
                        ignoreCaseFlags, partGroups, context.Component.Name);
                }

                foreach (var (key, accs) in partGroups)
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    WriteGroupRow(outBatch, key, accs, groupSpecs, measureSpecs, context.Component.Name);
                    totalEmitted++;
                    if (outBatch.IsFull)
                    {
                        await primaryOut.WriteBatchAsync(outBatch, cancellationToken).ConfigureAwait(false);
                        outBatch = new PipelineBatch(outSchema, batchCap);
                    }
                }
            }

            outBatch.EndOfRowset = true;
            await primaryOut.WriteBatchAsync(outBatch, cancellationToken).ConfigureAwait(false);
            return totalEmitted;
        }
        finally
        {
            foreach (var part in partialStatePartitions)
            {
                try { part?.Dispose(); } catch { }
            }
        }
    }
}
