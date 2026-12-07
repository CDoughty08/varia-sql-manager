using System.Data.SqlTypes;
using Varia.Ssis.ScriptSdk;

namespace Varia.Ssis.Engine.DataFlow;

/// <summary>
/// Vectorized columnar row batch flowing over bounded <see cref="System.Threading.Channels.Channel{T}"/>
/// channels between SSIS Data Flow components. Sized by <c>DefaultBufferMaxRows</c> (default 10,000)
/// capped by <c>DefaultBufferSize</c> (default 10 MiB). Projects lazily to <see cref="SsisRow"/> ONLY
/// at Tier B Script Component boundaries.
/// </summary>
public sealed class PipelineBatch
{
    public const int DefaultBufferMaxRows = 10_000;
    public const int DefaultBufferSize = 10 * 1024 * 1024; // 10 MiB

    public PipelineBatch(PipelineSchema schema, int capacity)
    {
        Schema = schema ?? throw new ArgumentNullException(nameof(schema));
        if (capacity < 1) throw new ArgumentOutOfRangeException(nameof(capacity));
        Capacity = capacity;
        Columns = new PipelineColumnBuffer[schema.Count];
        for (var i = 0; i < schema.Count; i++)
        {
            Columns[i] = new PipelineColumnBuffer(schema[i], capacity);
        }
    }

    public PipelineSchema Schema { get; }
    public PipelineColumnBuffer[] Columns { get; }
    public int Capacity { get; }
    public int RowCount { get; private set; }
    public long EstimatedBytes { get; private set; }
    public bool EndOfRowset { get; set; }

    public bool IsFull => RowCount >= Capacity;

    public static int ComputeBatchCapacity(
        PipelineSchema schema,
        int? defaultBufferMaxRows = null,
        int? defaultBufferSize = null)
    {
        var maxRows = Math.Clamp(defaultBufferMaxRows ?? DefaultBufferMaxRows, 1, 100_000);
        var maxBytes = Math.Clamp(defaultBufferSize ?? DefaultBufferSize, 64 * 1024, 128 * 1024 * 1024);
        var rowWidth = Math.Max(16, schema.EstimatedRowWidthBytes);
        var rowsByMemory = Math.Max(1, maxBytes / rowWidth);
        return Math.Clamp(Math.Min(maxRows, rowsByMemory), 1, maxRows);
    }

    public int AllocateRow()
    {
        if (RowCount >= Capacity)
        {
            throw new InvalidOperationException($"PipelineBatch capacity ({Capacity}) exceeded.");
        }
        return RowCount++;
    }

    public void CommitRowEstimatedBytes(int rowIndex)
    {
        long bytes = 16;
        for (var c = 0; c < Columns.Length; c++)
        {
            bytes += Columns[c].EstimateCellBytes(rowIndex);
        }
        EstimatedBytes += bytes;
    }

    public void SetCellValueAndUpdateEstimate(int columnOrdinal, int rowIndex, object? value)
    {
        var col = Columns[columnOrdinal];
        var before = col.EstimateCellBytes(rowIndex);
        col.SetValueDirect(rowIndex, value);
        var after = col.EstimateCellBytes(rowIndex);
        var delta = after - before;
        if (delta != 0)
        {
            var updated = EstimatedBytes + delta;
            EstimatedBytes = updated < 0 ? 0 : updated;
        }
    }

    public void SetRowCount(int rowCount)
    {
        if ((uint)rowCount > (uint)Capacity) throw new ArgumentOutOfRangeException(nameof(rowCount));
        RowCount = rowCount;
    }

    /// <summary>Overwrites an existing scratch row in-place with zero heap allocations.</summary>
    public void OverwriteRowCopy(int dstRow, PipelineBatch source, int srcRow)
    {
        var count = Math.Min(Columns.Length, source.Columns.Length);
        for (var c = 0; c < count; c++)
        {
            Columns[c].CopyCellFrom(dstRow, source.Columns[c], srcRow);
        }
        if (RowCount <= dstRow)
        {
            RowCount = dstRow + 1;
        }
    }

    /// <summary>Zero-boxing row copy from <paramref name="source"/> matching columns by ordinal or lineage/name map.</summary>
    public int AppendRowCopy(PipelineBatch source, int srcRow, int[]? sourceToDestColMap = null)
    {
        var dstRow = AllocateRow();
        if (sourceToDestColMap is null)
        {
            var count = Math.Min(Columns.Length, source.Columns.Length);
            for (var c = 0; c < count; c++)
            {
                Columns[c].CopyCellFrom(dstRow, source.Columns[c], srcRow);
            }
        }
        else
        {
            for (var dstCol = 0; dstCol < sourceToDestColMap.Length; dstCol++)
            {
                var srcCol = sourceToDestColMap[dstCol];
                if (srcCol >= 0 && srcCol < source.Columns.Length)
                {
                    Columns[dstCol].CopyCellFrom(dstRow, source.Columns[srcCol], srcRow);
                }
                else
                {
                    Columns[dstCol].SetNull(dstRow);
                }
            }
        }
        CommitRowEstimatedBytes(dstRow);
        return dstRow;
    }

    /// <summary>Builds a column index map from <paramref name="sourceSchema"/> into <paramref name="targetSchema"/>.</summary>
    public static int[] BuildColumnMap(PipelineSchema sourceSchema, PipelineSchema targetSchema)
    {
        var map = new int[targetSchema.Count];
        for (var i = 0; i < targetSchema.Count; i++)
        {
            var col = targetSchema[i];
            if (sourceSchema.TryResolveOrdinal(col.SourceColumnLineageId ?? col.LineageId, col.Name, out var srcIdx))
            {
                map[i] = srcIdx;
            }
            else
            {
                map[i] = -1;
            }
        }
        return map;
    }

    /// <summary>Clones the populated rows of this batch into a new independent columnar batch (used by Multicast).</summary>
    public PipelineBatch CloneShallow()
    {
        var copy = new PipelineBatch(Schema, Math.Max(1, RowCount));
        for (var r = 0; r < RowCount; r++)
        {
            copy.AppendRowCopy(this, r);
        }
        copy.EndOfRowset = EndOfRowset;
        return copy;
    }

    /// <summary>
    /// Lazily projects this columnar batch to <see cref="SsisRow"/> instances ONLY at Tier B Script Component boundaries.
    /// </summary>
    public List<TRow> ProjectToScriptRows<TRow>(IReadOnlyList<SsisColumnSchema> scriptSchema) where TRow : SsisRow, new()
    {
        var nameMap = new Dictionary<string, int>(scriptSchema.Count, StringComparer.OrdinalIgnoreCase);
        var srcMap = new int[scriptSchema.Count];
        for (var c = 0; c < scriptSchema.Count; c++)
        {
            nameMap[scriptSchema[c].Name] = c;
            srcMap[c] = Schema.TryGetOrdinalByName(scriptSchema[c].Name, out var idx) ? idx : -1;
        }

        var rows = new List<TRow>(RowCount);
        for (var r = 0; r < RowCount; r++)
        {
            var row = new TRow();
            row.Bind(scriptSchema, nameMap);
            for (var c = 0; c < scriptSchema.Count; c++)
            {
                var srcIdx = srcMap[c];
                if (srcIdx >= 0 && !Columns[srcIdx].IsNull(r))
                {
                    var val = Columns[srcIdx].GetValueAsObject(r);
                    // Project SqlDecimal to decimal for ScriptSdk consumers when in range.
                    if (val is SqlDecimal sd)
                    {
                        try { val = (decimal)sd; } catch (OverflowException) { val = sd.ToString(); }
                    }
                    row[c] = val;
                }
            }
            rows.Add(row);
        }
        return rows;
    }

    /// <summary>Materializes rows emitted by a Tier B Script Component back into a typed columnar <see cref="PipelineBatch"/>.</summary>
    public static PipelineBatch FromScriptRows<TRow>(PipelineSchema targetSchema, IReadOnlyList<TRow> scriptRows) where TRow : SsisRow
    {
        var batch = new PipelineBatch(targetSchema, Math.Max(1, scriptRows.Count));
        if (scriptRows.Count == 0) return batch;

        var firstRow = scriptRows[0];
        var colOrdinals = new int[targetSchema.Count];
        for (var c = 0; c < targetSchema.Count; c++)
        {
            colOrdinals[c] = -1;
            for (var sc = 0; sc < firstRow.Schema.Count; sc++)
            {
                if (firstRow.Schema[sc].Name.Equals(targetSchema[c].Name, StringComparison.OrdinalIgnoreCase))
                {
                    colOrdinals[c] = sc;
                    break;
                }
            }
        }

        for (var r = 0; r < scriptRows.Count; r++)
        {
            var srcRow = scriptRows[r];
            var dstRow = batch.AllocateRow();
            for (var c = 0; c < targetSchema.Count; c++)
            {
                var sc = colOrdinals[c];
                if (sc < 0 || srcRow.IsNull(sc))
                {
                    batch.Columns[c].SetNull(dstRow);
                }
                else
                {
                    var conv = PipelineTypeConverter.ConvertValue(srcRow[sc], targetSchema[c].DataType);
                    if (conv.Succeeded)
                    {
                        batch.Columns[c].SetValueDirect(dstRow, conv.Value);
                    }
                    else
                    {
                        throw new SsisEngineException(
                            SsisEngineErrorCodes.DataFlowFailed,
                            $"Script output column '{targetSchema[c].Name}': {conv.ErrorMessage}");
                    }
                }
            }
            batch.CommitRowEstimatedBytes(dstRow);
        }

        return batch;
    }

    public void ClearSensitive()
    {
        for (var c = 0; c < Columns.Length; c++)
        {
            Columns[c].ClearSensitive(RowCount);
        }
    }
}
