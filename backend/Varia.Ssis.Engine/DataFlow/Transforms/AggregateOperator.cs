using System.Data.SqlTypes;
using System.Globalization;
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
        var hasSpilledState = false;

        try
        {
            await foreach (var inBatch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (inBatch.RowCount == 0) continue;

                estimatedStateBytes += AccumulateBatch(inBatch, groupSpecs, measureSpecs, ignoreCaseFlags, groups, context.Component.Name);

                if ((groupSpecs.Count > 0 || distinctMeasureIndices.Count > 0) && estimatedStateBytes >= memBudget)
                {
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
                        distinctBuffers);
                    groups.Clear();
                    estimatedStateBytes = 0;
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
                    distinctBuffers);
                groups.Clear();
            }

            // Flush all buffered partial spill batches to their encrypted partitions.
            for (var p = 0; p < PartitionCount; p++)
            {
                if (partialStateBuffers![p].RowCount > 0)
                {
                    partialStatePartitions![p].WriteBatch(partialStateBuffers[p]);
                    partialStateBuffers[p] = new PipelineBatch(partialStateSchema!, 1);
                }
            }
            if (distinctBuffers is not null && distinctPartitions is not null)
            {
                for (var d = 0; d < distinctMeasureIndices.Count; d++)
                {
                    for (var p = 0; p < PartitionCount; p++)
                    {
                        if (distinctBuffers[d][p].RowCount > 0)
                        {
                            distinctPartitions[d][p].WriteBatch(distinctBuffers[d][p]);
                            distinctBuffers[d][p] = new PipelineBatch(distinctSchemas![d], 1);
                        }
                    }
                }
            }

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
                    var partGroups = new Dictionary<GroupKey, AggAccumulator[]>();
                    foreach (var pBatch in partialStatePartitions![p].ReadAllBatches())
                    {
                        cancellationToken.ThrowIfCancellationRequested();
                        MergePartialStateBatch(
                            pBatch,
                            groupSpecs,
                            measureSpecs,
                            measureStateBaseCol!,
                            ignoreCaseFlags,
                            partGroups,
                            context.Component.Name);
                    }

                    if (distinctPartitions is not null)
                    {
                        for (var d = 0; d < distinctMeasureIndices.Count; d++)
                        {
                            var mIdx = distinctMeasureIndices[d];
                            foreach (var dBatch in distinctPartitions[d][p].ReadAllBatches())
                            {
                                cancellationToken.ThrowIfCancellationRequested();
                                MergeDistinctSpillBatch(dBatch, groupSpecs, measureSpecs, mIdx, ignoreCaseFlags, partGroups);
                            }
                        }
                    }

                    foreach (var (key, accs) in partGroups)
                    {
                        WriteGroupRow(outBatch, key, accs, groupSpecs, measureSpecs, context.Component.Name);
                        totalEmitted++;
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
        PipelineBatch[][]? distinctBuffers)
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
                if (buf.IsFull)
                {
                    partitions[p].WriteBatch(buf);
                    buffers[p] = new PipelineBatch(partialStateSchema, buf.Capacity);
                }
            }

            if (distinctPartitions is not null && distinctBuffers is not null && distinctSchemas is not null)
            {
                for (var d = 0; d < distinctMeasureIndices.Count; d++)
                {
                    var mIdx = distinctMeasureIndices[d];
                    var mSpec = measureSpecs[mIdx];
                    var set = accs[mIdx].DistinctSet;
                    if (set is null || set.Count == 0) continue;

                    var dSchema = distinctSchemas[d];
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
                        if (dBuf.IsFull)
                        {
                            distinctPartitions[d][dp].WriteBatch(dBuf);
                            distinctBuffers[d][dp] = new PipelineBatch(dSchema, dBuf.Capacity);
                        }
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
        string componentName)
    {
        for (var r = 0; r < batch.RowCount; r++)
        {
            var vals = new object?[groupSpecs.Count];
            for (var g = 0; g < groupSpecs.Count; g++)
            {
                vals[g] = batch.Columns[g].IsNull(r) ? null : batch.Columns[g].GetValueAsObject(r);
            }
            var key = new GroupKey(vals, ignoreCaseFlags);
            var accs = GetOrCreateAccumulators(groups, key, measureSpecs, out _);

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
                    case AggregateKind.Minimum:
                    {
                        if (!batch.Columns[c].IsNull(r))
                        {
                            var v = batch.Columns[c].GetValueAsObject(r)!;
                            if (acc.Min is null || PipelineValueComparer.CompareNonNullValues(v, acc.Min, spec.IgnoreCase) < 0)
                            {
                                acc.Min = v;
                            }
                        }
                        break;
                    }
                    case AggregateKind.Maximum:
                    {
                        if (!batch.Columns[c].IsNull(r))
                        {
                            var v = batch.Columns[c].GetValueAsObject(r)!;
                            if (acc.Max is null || PipelineValueComparer.CompareNonNullValues(v, acc.Max, spec.IgnoreCase) > 0)
                            {
                                acc.Max = v;
                            }
                        }
                        break;
                    }
                }
            }
        }
    }

    private static void MergeDistinctSpillBatch(
        PipelineBatch batch,
        IReadOnlyList<AggColumnSpec> groupSpecs,
        IReadOnlyList<AggColumnSpec> measureSpecs,
        int measureIndex,
        bool[] ignoreCaseFlags,
        Dictionary<GroupKey, AggAccumulator[]> groups)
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
            var accs = GetOrCreateAccumulators(groups, key, measureSpecs, out _);
            accs[measureIndex].DistinctSet!.Add(valCol.GetValueAsObject(r)!);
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

    private static long AccumulateBatch(
        PipelineBatch batch,
        IReadOnlyList<AggColumnSpec> groupSpecs,
        IReadOnlyList<AggColumnSpec> measureSpecs,
        bool[] ignoreCaseFlags,
        Dictionary<GroupKey, AggAccumulator[]> groups,
        string componentName)
    {
        long addedStateBytes = 0;
        for (var r = 0; r < batch.RowCount; r++)
        {
            var key = ExtractGroupKey(batch, r, groupSpecs, ignoreCaseFlags);
            var accs = GetOrCreateAccumulators(groups, key, measureSpecs, out var created);
            if (created)
            {
                addedStateBytes += 128 + (measureSpecs.Count * 64L);
                for (var g = 0; g < key.Values.Length; g++)
                {
                    addedStateBytes += EstimateObjectBytes(key.Values[g]);
                }
            }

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

                    case AggregateKind.Minimum:
                        if (acc.Min is null || PipelineValueComparer.CompareNonNullValues(val, acc.Min, spec.IgnoreCase) < 0)
                        {
                            acc.Min = val;
                        }
                        break;

                    case AggregateKind.Maximum:
                        if (acc.Max is null || PipelineValueComparer.CompareNonNullValues(val, acc.Max, spec.IgnoreCase) > 0)
                        {
                            acc.Max = val;
                        }
                        break;
                }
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
}
