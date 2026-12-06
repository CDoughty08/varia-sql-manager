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
        long totalRows = 0;

        await foreach (var inBatch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (inBatch.RowCount == 0 && !inBatch.EndOfRowset) continue;

            var outBatch = new PipelineBatch(outSchema, Math.Max(1, inBatch.RowCount));
            for (var r = 0; r < inBatch.RowCount; r++)
            {
                var redirected = false;
                var errCode = 0;
                var errCol = 0;
                var convertedVals = new object?[specs.Count];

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
                        convertedVals[i] = null;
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
                        convertedVals[i] = conv.Value;
                    }
                    else
                    {
                        convertedVals[i] = conv.Value;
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

                var dstRow = outBatch.AppendRowCopy(inBatch, r, baseMap);
                for (var i = 0; i < specs.Count; i++)
                {
                    outBatch.SetCellValueAndUpdateEstimate(specs[i].TargetOutputOrdinal, dstRow, convertedVals[i]);
                }
                totalRows++;
            }

            outBatch.EndOfRowset = inBatch.EndOfRowset;
            if (outBatch.RowCount > 0 || outBatch.EndOfRowset)
            {
                await primaryOut.WriteBatchAsync(outBatch, cancellationToken).ConfigureAwait(false);
            }
        }

        if (errorOut is not null && errBatch is not null && errBatch.RowCount > 0)
        {
            errBatch.EndOfRowset = true;
            await errorOut.WriteBatchAsync(errBatch, cancellationToken).ConfigureAwait(false);
        }

        return totalRows;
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
