namespace Varia.Ssis.Engine.DataFlow.Transforms;

/// <summary>
/// SSIS Data Conversion transform: casts referenced source columns into new typed output columns
/// with full codepage-byte <c>DT_STR</c>, 38-digit <c>DT_NUMERIC</c>/<c>SqlDecimal</c>, and
/// per-column <c>errorRowDisposition</c> / <c>truncationRowDisposition</c> handling.
/// </summary>
public sealed class DataConversionOperator : IPipelineOperator
{
    private sealed record ConversionSpec(
        int SourceInputOrdinal,
        int TargetOutputOrdinal,
        PipelineColumnDef TargetColumn);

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

        var errorOut = context.GetErrorOutput();
        var outSchema = primaryOut.Schema;
        var errSchema = errorOut?.Schema ?? input.Schema.WithErrorOutputColumns();
        var baseMap = PipelineBatch.BuildColumnMap(input.Schema, outSchema);
        var errMap = errorOut is not null ? PipelineBatch.BuildColumnMap(input.Schema, errSchema) : null;

        var specs = BuildConversionSpecs(context, input.Schema, outSchema);
        var batchCap = context.ComputeBatchCapacity(outSchema);
        var errBatch = errorOut is not null ? new PipelineBatch(errSchema, Math.Min(batchCap, 2_048)) : null;
        var hasRedirectableDisposition = errorOut is not null && specs.Any(s =>
            s.TargetColumn.ErrorRowDisposition == PipelineErrorDisposition.RedirectRow
            || s.TargetColumn.TruncationRowDisposition == PipelineErrorDisposition.RedirectRow);
        var specTargetSet = new bool[outSchema.Count];
        for (var i = 0; i < specs.Count; i++) specTargetSet[specs[i].TargetOutputOrdinal] = true;
        var convertedVals = hasRedirectableDisposition ? new object?[specs.Count] : null;
        long totalRows = 0;

        await foreach (var inBatch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (inBatch.RowCount == 0 && !inBatch.EndOfRowset) continue;

            if (!hasRedirectableDisposition)
            {
                // Zero-copy columnar fast path: share all unmodified upstream columns and populate only converted columns.
                var rowCount = inBatch.RowCount;
                var outCols = new PipelineColumnBuffer[outSchema.Count];
                for (var c = 0; c < outSchema.Count; c++)
                {
                    var srcOrd = baseMap[c];
                    if (!specTargetSet[c] && srcOrd >= 0 && srcOrd < inBatch.Columns.Length
                        && inBatch.Columns[srcOrd].Column.DataType.Equals(outSchema[c].DataType))
                    {
                        outCols[c] = inBatch.Columns[srcOrd].ShareAs(outSchema[c]);
                    }
                    else
                    {
                        var buf = new PipelineColumnBuffer(outSchema[c], Math.Max(1, rowCount));
                        if (!specTargetSet[c] && srcOrd >= 0 && srcOrd < inBatch.Columns.Length && rowCount > 0)
                        {
                            buf.CopyRangeFrom(0, inBatch.Columns[srcOrd], 0, rowCount);
                        }
                        outCols[c] = buf;
                    }
                }

                for (var i = 0; i < specs.Count; i++)
                {
                    var spec = specs[i];
                    var srcCol = inBatch.Columns[spec.SourceInputOrdinal];
                    var dstCol = outCols[spec.TargetOutputOrdinal];
                    ConvertColumnFast(srcCol, dstCol, rowCount, spec.TargetColumn, context.Component.Name);
                }

                var outBatch = new PipelineBatch(outSchema, outCols, Math.Max(1, rowCount), rowCount, 0);
                outBatch.RecomputeEstimatedBytes();
                outBatch.EndOfRowset = inBatch.EndOfRowset;
                totalRows += rowCount;
                if (outBatch.RowCount > 0 || outBatch.EndOfRowset)
                {
                    await primaryOut.WriteBatchAsync(outBatch, cancellationToken).ConfigureAwait(false);
                }
                continue;
            }

            var outBatchSlow = new PipelineBatch(outSchema, Math.Max(1, inBatch.RowCount));
            for (var r = 0; r < inBatch.RowCount; r++)
            {
                var redirected = false;
                var errCode = 0;
                var errCol = 0;

                for (var i = 0; i < specs.Count; i++)
                {
                    var spec = specs[i];
                    var raw = inBatch.Columns[spec.SourceInputOrdinal].GetValueAsObject(r);
                    var conv = PipelineTypeConverter.ConvertValue(raw, spec.TargetColumn.DataType);

                    if (!conv.Succeeded)
                    {
                        var decision = ErrorDispositionEngine.Evaluate(
                            spec.TargetColumn.ErrorRowDisposition,
                            isTruncation: false,
                            conv.ErrorCode,
                            spec.TargetColumn.NumericLineageId,
                            context.Component.Name,
                            conv.ErrorMessage ?? $"Data Conversion failed on column '{spec.TargetColumn.Name}'.",
                            hasErrorOutput: errorOut is not null);
                        if (decision.Action == ErrorRowAction.RedirectToError)
                        {
                            redirected = true;
                            errCode = decision.ErrorCode;
                            errCol = decision.ErrorColumn;
                            break;
                        }
                        convertedVals![i] = null;
                    }
                    else if (conv.Truncated)
                    {
                        var decision = ErrorDispositionEngine.Evaluate(
                            spec.TargetColumn.TruncationRowDisposition,
                            isTruncation: true,
                            ErrorDispositionEngine.TruncationErrorCode,
                            spec.TargetColumn.NumericLineageId,
                            context.Component.Name,
                            $"Data Conversion truncated column '{spec.TargetColumn.Name}' to {spec.TargetColumn.DataType.ToSsisString()}.",
                            hasErrorOutput: errorOut is not null);
                        if (decision.Action == ErrorRowAction.RedirectToError)
                        {
                            redirected = true;
                            errCode = decision.ErrorCode;
                            errCol = decision.ErrorColumn;
                            break;
                        }
                        convertedVals![i] = conv.Value;
                    }
                    else
                    {
                        convertedVals![i] = conv.Value;
                    }
                }

                if (redirected && errorOut is not null && errBatch is not null && errMap is not null)
                {
                    ErrorDispositionEngine.AppendErrorRow(errBatch, inBatch, r, errMap, errCode, errCol);
                    if (errBatch.IsFull)
                    {
                        await errorOut.WriteBatchAsync(errBatch, cancellationToken).ConfigureAwait(false);
                        errBatch = new PipelineBatch(errSchema, Math.Min(batchCap, 2_048));
                    }
                    continue;
                }

                var dstRow = outBatchSlow.AppendRowCopy(inBatch, r, baseMap);
                for (var i = 0; i < specs.Count; i++)
                {
                    outBatchSlow.SetCellValueAndUpdateEstimate(specs[i].TargetOutputOrdinal, dstRow, convertedVals![i]);
                }
                totalRows++;
            }

            outBatchSlow.EndOfRowset = inBatch.EndOfRowset;
            if (outBatchSlow.RowCount > 0 || outBatchSlow.EndOfRowset)
            {
                await primaryOut.WriteBatchAsync(outBatchSlow, cancellationToken).ConfigureAwait(false);
            }
        }

        if (errorOut is not null && errBatch is not null && errBatch.RowCount > 0)
        {
            errBatch.EndOfRowset = true;
            await errorOut.WriteBatchAsync(errBatch, cancellationToken).ConfigureAwait(false);
        }

        return totalRows;
    }

    private static void ConvertColumnFast(
        PipelineColumnBuffer srcCol,
        PipelineColumnBuffer dstCol,
        int rowCount,
        PipelineColumnDef targetCol,
        string componentName)
    {
        if (rowCount == 0) return;

        var srcKind = srcCol.Column.DataType.Kind;
        var dstKind = targetCol.DataType.Kind;

        // Zero-boxing typed column fast paths for common conversions
        if (srcKind == Varia.Ssis.Core.Expressions.SsisDataTypeKind.I4 && dstKind == Varia.Ssis.Core.Expressions.SsisDataTypeKind.I8)
        {
            var srcArr = srcCol.I4Array!;
            for (var r = 0; r < rowCount; r++)
            {
                if (srcCol.IsNull(r)) dstCol.SetNull(r);
                else dstCol.SetInt64(r, srcArr[r]);
            }
            return;
        }
        if (srcKind == Varia.Ssis.Core.Expressions.SsisDataTypeKind.I4 && dstKind == Varia.Ssis.Core.Expressions.SsisDataTypeKind.R8)
        {
            var srcArr = srcCol.I4Array!;
            for (var r = 0; r < rowCount; r++)
            {
                if (srcCol.IsNull(r)) dstCol.SetNull(r);
                else dstCol.SetDouble(r, srcArr[r]);
            }
            return;
        }
        if (srcKind is Varia.Ssis.Core.Expressions.SsisDataTypeKind.Cy or Varia.Ssis.Core.Expressions.SsisDataTypeKind.Decimal or Varia.Ssis.Core.Expressions.SsisDataTypeKind.Numeric
            && dstKind == Varia.Ssis.Core.Expressions.SsisDataTypeKind.R8)
        {
            var srcArr = srcCol.DecimalArray!;
            for (var r = 0; r < rowCount; r++)
            {
                if (srcCol.IsNull(r)) dstCol.SetNull(r);
                else dstCol.SetDouble(r, srcArr[r].ToDouble());
            }
            return;
        }
        if (srcKind is Varia.Ssis.Core.Expressions.SsisDataTypeKind.Str or Varia.Ssis.Core.Expressions.SsisDataTypeKind.Wstr or Varia.Ssis.Core.Expressions.SsisDataTypeKind.Text or Varia.Ssis.Core.Expressions.SsisDataTypeKind.NText
            && dstKind == Varia.Ssis.Core.Expressions.SsisDataTypeKind.Wstr)
        {
            var srcArr = srcCol.StringArray!;
            var maxChars = targetCol.DataType.Length ?? 4000;
            for (var r = 0; r < rowCount; r++)
            {
                if (srcCol.IsNull(r)) { dstCol.SetNull(r); continue; }
                var s = srcArr[r] ?? string.Empty;
                if (maxChars > 0 && s.Length > maxChars)
                {
                    ErrorDispositionEngine.Evaluate(
                        targetCol.TruncationRowDisposition,
                        isTruncation: true,
                        ErrorDispositionEngine.TruncationErrorCode,
                        targetCol.NumericLineageId,
                        componentName,
                        $"Data Conversion truncated column '{targetCol.Name}' to {targetCol.DataType.ToSsisString()}.",
                        hasErrorOutput: false);
                    dstCol.SetString(r, s[..maxChars]);
                }
                else
                {
                    dstCol.SetString(r, s);
                }
            }
            return;
        }

        // General path (no per-row array allocations)
        for (var r = 0; r < rowCount; r++)
        {
            if (srcCol.IsNull(r)) { dstCol.SetNull(r); continue; }
            var raw = srcCol.GetValueAsObject(r);
            var conv = PipelineTypeConverter.ConvertValue(raw, targetCol.DataType);
            if (!conv.Succeeded)
            {
                ErrorDispositionEngine.Evaluate(
                    targetCol.ErrorRowDisposition,
                    isTruncation: false,
                    conv.ErrorCode,
                    targetCol.NumericLineageId,
                    componentName,
                    conv.ErrorMessage ?? $"Data Conversion failed on column '{targetCol.Name}'.",
                    hasErrorOutput: false);
                dstCol.SetNull(r);
            }
            else if (conv.Truncated)
            {
                ErrorDispositionEngine.Evaluate(
                    targetCol.TruncationRowDisposition,
                    isTruncation: true,
                    ErrorDispositionEngine.TruncationErrorCode,
                    targetCol.NumericLineageId,
                    componentName,
                    $"Data Conversion truncated column '{targetCol.Name}' to {targetCol.DataType.ToSsisString()}.",
                    hasErrorOutput: false);
                dstCol.SetValueDirect(r, conv.Value);
            }
            else
            {
                dstCol.SetValueDirect(r, conv.Value);
            }
        }
    }

    private static List<ConversionSpec> BuildConversionSpecs(PipelineOperatorContext context, PipelineSchema inputSchema, PipelineSchema outSchema)
    {
        var specs = new List<ConversionSpec>();
        var primaryOutput = context.Component.Outputs.FirstOrDefault(o => !o.IsErrorOut);
        if (primaryOutput is null) return specs;

        foreach (var oc in primaryOutput.OutputColumns)
        {
            var srcRef = PipelineOperatorContext.GetColumnProperty(oc, "SourceInputColumnLineageID");
            if (string.IsNullOrWhiteSpace(srcRef)) continue;

            var normalizedSrc = UnwrapLineageSyntax(srcRef);
            if (!inputSchema.TryResolveOrdinal(normalizedSrc, normalizedSrc, out var srcOrd)) continue;
            if (!outSchema.TryResolveOrdinal(oc.LineageId, oc.Name, out var dstOrd)) continue;

            specs.Add(new ConversionSpec(srcOrd, dstOrd, outSchema[dstOrd]));
        }
        return specs;
    }

    internal static string UnwrapLineageSyntax(string raw)
    {
        var t = raw.Trim();
        if (t.StartsWith("#{", StringComparison.Ordinal) && t.EndsWith('}')) return t[2..^1].Trim();
        if (t.StartsWith('#')) return t[1..].Trim();
        return t;
    }
}
