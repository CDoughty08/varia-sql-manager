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

        // First try in-memory hash aggregation; if estimated state exceeds memBudget,
        // spill raw input batches into hash-partitioned AES-256-GCM spill files and aggregate per partition!
        const int PartitionCount = 8;
        EncryptedSpillPartition[]? spillPartitions = null;
        PipelineBatch[]? spillBuffers = null;

        var groups = new Dictionary<GroupKey, AggAccumulator[]>();
        var retainedBatchesForSpill = new List<PipelineBatch>();
        long estimatedMem = 0;
        var spilled = false;

        try
        {
            await foreach (var inBatch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
            {
                cancellationToken.ThrowIfCancellationRequested();
                if (inBatch.RowCount == 0) continue;

                if (spilled)
                {
                    PartitionBatchToSpill(inBatch, groupSpecs, ignoreCaseFlags, spillPartitions!, spillBuffers!, input.Schema);
                    continue;
                }

                if (groupSpecs.Count > 0)
                {
                    retainedBatchesForSpill.Add(inBatch);
                    estimatedMem += Math.Max(64, inBatch.EstimatedBytes);

                    if (estimatedMem >= memBudget)
                    {
                        spilled = true;
                        groups.Clear();
                        spillPartitions = new EncryptedSpillPartition[PartitionCount];
                        spillBuffers = new PipelineBatch[PartitionCount];
                        for (var p = 0; p < PartitionCount; p++)
                        {
                            spillPartitions[p] = context.SpillStore.CreatePartition(input.Schema);
                            spillBuffers[p] = new PipelineBatch(input.Schema, Math.Min(batchCap, 512));
                        }

                        foreach (var retained in retainedBatchesForSpill)
                        {
                            PartitionBatchToSpill(retained, groupSpecs, ignoreCaseFlags, spillPartitions, spillBuffers, input.Schema);
                        }
                        retainedBatchesForSpill.Clear();
                        continue;
                    }
                }

                AccumulateBatch(inBatch, groupSpecs, measureSpecs, ignoreCaseFlags, groups, context.Component.Name);
            }

            if (!spilled)
            {
                return await EmitGroupsAsync(groups, groupSpecs, measureSpecs, outSchema, batchCap, primaryOut, context.Component.Name, cancellationToken).ConfigureAwait(false);
            }

            // Flush partial partition spill buffers
            for (var p = 0; p < PartitionCount; p++)
            {
                if (spillBuffers![p].RowCount > 0)
                {
                    spillPartitions![p].WriteBatch(spillBuffers[p]);
                    spillBuffers[p] = new PipelineBatch(input.Schema, 1);
                }
            }

            // Aggregate each encrypted hash partition independently with bounded memory!
            long totalEmitted = 0;
            var outBatch = new PipelineBatch(outSchema, batchCap);
            for (var p = 0; p < PartitionCount; p++)
            {
                var partGroups = new Dictionary<GroupKey, AggAccumulator[]>();
                foreach (var pBatch in spillPartitions![p].ReadAllBatches())
                {
                    cancellationToken.ThrowIfCancellationRequested();
                    AccumulateBatch(pBatch, groupSpecs, measureSpecs, ignoreCaseFlags, partGroups, context.Component.Name);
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

            outBatch.EndOfRowset = true;
            await primaryOut.WriteBatchAsync(outBatch, cancellationToken).ConfigureAwait(false);
            return totalEmitted;
        }
        finally
        {
            if (spillPartitions is not null)
            {
                foreach (var part in spillPartitions)
                {
                    try { part?.Dispose(); } catch { }
                }
            }
        }
    }

    private static void PartitionBatchToSpill(
        PipelineBatch batch,
        IReadOnlyList<AggColumnSpec> groupSpecs,
        bool[] ignoreCaseFlags,
        EncryptedSpillPartition[] partitions,
        PipelineBatch[] buffers,
        PipelineSchema schema)
    {
        var partCount = partitions.Length;
        for (var r = 0; r < batch.RowCount; r++)
        {
            var key = ExtractGroupKey(batch, r, groupSpecs, ignoreCaseFlags);
            var p = (key.GetHashCode() & 0x7FFFFFFF) % partCount;
            buffers[p].AppendRowCopy(batch, r);
            if (buffers[p].IsFull)
            {
                partitions[p].WriteBatch(buffers[p]);
                buffers[p] = new PipelineBatch(schema, buffers[p].Capacity);
            }
        }
    }

    private static void AccumulateBatch(
        PipelineBatch batch,
        IReadOnlyList<AggColumnSpec> groupSpecs,
        IReadOnlyList<AggColumnSpec> measureSpecs,
        bool[] ignoreCaseFlags,
        Dictionary<GroupKey, AggAccumulator[]> groups,
        string componentName)
    {
        for (var r = 0; r < batch.RowCount; r++)
        {
            var key = ExtractGroupKey(batch, r, groupSpecs, ignoreCaseFlags);
            if (!groups.TryGetValue(key, out var accs))
            {
                accs = new AggAccumulator[measureSpecs.Count];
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
                        acc.DistinctSet!.Add(val);
                        break;

                    case AggregateKind.Sum:
                    case AggregateKind.Average:
                        acc.Count++;
                        acc.HasNumeric = true;
                        if (acc.UseDouble || val is float or double)
                        {
                            acc.UseDouble = true;
                            acc.DoubleSum += Convert.ToDouble(val, CultureInfo.InvariantCulture);
                        }
                        else
                        {
                            try
                            {
                                var sd = val is SqlDecimal existingSd
                                    ? existingSd
                                    : new SqlDecimal(Convert.ToDecimal(val, CultureInfo.InvariantCulture));
                                acc.DecimalSum += sd;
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
                    AggregateKind.CountDistinct => (long)(acc.DistinctSet?.Count ?? 0),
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
