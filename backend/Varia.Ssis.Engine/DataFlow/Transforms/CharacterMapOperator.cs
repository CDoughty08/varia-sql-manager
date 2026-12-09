using System.Globalization;
using System.Text;

namespace Varia.Ssis.Engine.DataFlow.Transforms;

/// <summary>
/// SSIS Character Map transform: applies string mapping operations (Lowercase, Uppercase, ByteReversal,
/// Hiragana/Katakana/HalfWidth/FullWidth/LinguisticCasing) either in-place or to new output columns
/// with full error/truncation disposition handling.
/// </summary>
public sealed class CharacterMapOperator : IPipelineOperator
{
    private const int FlagLowercase = 0x00000100;
    private const int FlagUppercase = 0x00000200;
    private const int FlagByteReversal = 0x00000400;
    private const int FlagLinguisticCasing = 0x01000000;
    private const int FlagHalfWidth = 0x00400000;
    private const int FlagFullWidth = 0x00800000;
    private const int FlagHiragana = 0x00100000;
    private const int FlagKatakana = 0x00200000;

    private sealed record CharMapSpec(
        int SourceInputOrdinal,
        int TargetOutputOrdinal,
        int MappingFlags,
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

        var specs = BuildSpecs(context, input.Schema, outSchema);
        var batchCap = context.ComputeBatchCapacity(outSchema);
        var errBatch = errorOut is not null ? new PipelineBatch(errSchema, Math.Min(batchCap, 2_048)) : null;
        var hasRedirectable = errorOut is not null && specs.Any(s =>
            s.TargetColumn.ErrorRowDisposition == PipelineErrorDisposition.RedirectRow
            || s.TargetColumn.TruncationRowDisposition == PipelineErrorDisposition.RedirectRow);
        var specTargetSet = new bool[outSchema.Count];
        for (var i = 0; i < specs.Count; i++) specTargetSet[specs[i].TargetOutputOrdinal] = true;
        var mappedVals = hasRedirectable ? new object?[specs.Count] : null;
        long totalRows = 0;

        await foreach (var inBatch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (inBatch.RowCount == 0 && !inBatch.EndOfRowset) continue;

            if (!hasRedirectable)
            {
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
                    var srcStrings = srcCol.StringArray;
                    var isStr = spec.TargetColumn.DataType.Kind == Varia.Ssis.Core.Expressions.SsisDataTypeKind.Str;
                    var isWstr = spec.TargetColumn.DataType.Kind == Varia.Ssis.Core.Expressions.SsisDataTypeKind.Wstr;
                    Encoding? enc = null;
                    var maxLen = spec.TargetColumn.DataType.Length ?? (isWstr ? 4000 : 8000);

                    for (var r = 0; r < rowCount; r++)
                    {
                        if (srcCol.IsNull(r)) { dstCol.SetNull(r); continue; }
                        var raw = srcStrings is not null ? (srcStrings[r] ?? string.Empty) : (srcCol.GetValueAsObject(r)?.ToString() ?? string.Empty);
                        var mapped = ApplyMapping(raw, spec.MappingFlags);

                        if (isStr)
                        {
                            enc ??= PipelineTypeConverter.ResolveEncodingFailClosed(spec.TargetColumn.DataType.CodePage ?? 1252);
                            var (res, _, _, truncated) = Varia.Ssis.Core.Expressions.SsisCodePages.TruncateToCodePageBytes(mapped, enc, maxLen);
                            if (truncated)
                            {
                                ErrorDispositionEngine.Evaluate(
                                    spec.TargetColumn.TruncationRowDisposition,
                                    isTruncation: true,
                                    ErrorDispositionEngine.TruncationErrorCode,
                                    spec.TargetColumn.NumericLineageId,
                                    context.Component.Name,
                                    $"Character Map truncated column '{spec.TargetColumn.Name}'.",
                                    hasErrorOutput: false);
                            }
                            dstCol.SetString(r, res);
                        }
                        else if (isWstr)
                        {
                            if (maxLen > 0 && mapped.Length > maxLen)
                            {
                                ErrorDispositionEngine.Evaluate(
                                    spec.TargetColumn.TruncationRowDisposition,
                                    isTruncation: true,
                                    ErrorDispositionEngine.TruncationErrorCode,
                                    spec.TargetColumn.NumericLineageId,
                                    context.Component.Name,
                                    $"Character Map truncated column '{spec.TargetColumn.Name}'.",
                                    hasErrorOutput: false);
                                dstCol.SetString(r, mapped[..maxLen]);
                            }
                            else
                            {
                                dstCol.SetString(r, mapped);
                            }
                        }
                        else
                        {
                            var conv = PipelineTypeConverter.ConvertValue(mapped, spec.TargetColumn.DataType);
                            if (!conv.Succeeded)
                            {
                                ErrorDispositionEngine.Evaluate(spec.TargetColumn.ErrorRowDisposition, false, conv.ErrorCode, spec.TargetColumn.NumericLineageId, context.Component.Name, conv.ErrorMessage ?? "Character Map failed.", false);
                                dstCol.SetNull(r);
                            }
                            else
                            {
                                if (conv.Truncated) ErrorDispositionEngine.Evaluate(spec.TargetColumn.TruncationRowDisposition, true, ErrorDispositionEngine.TruncationErrorCode, spec.TargetColumn.NumericLineageId, context.Component.Name, $"Character Map truncated column '{spec.TargetColumn.Name}'.", false);
                                dstCol.SetValueDirect(r, conv.Value);
                            }
                        }
                    }
                }

                var outBatchFast = new PipelineBatch(outSchema, outCols, Math.Max(1, rowCount), rowCount, 0);
                outBatchFast.RecomputeEstimatedBytes();
                outBatchFast.EndOfRowset = inBatch.EndOfRowset;
                totalRows += rowCount;
                await primaryOut.WriteBatchAsync(outBatchFast, cancellationToken).ConfigureAwait(false);
                continue;
            }

            var outBatch = new PipelineBatch(outSchema, Math.Max(1, inBatch.RowCount));
            for (var r = 0; r < inBatch.RowCount; r++)
            {
                var redirected = false;
                var errCode = 0;
                var errCol = 0;

                for (var i = 0; i < specs.Count; i++)
                {
                    var spec = specs[i];
                    if (inBatch.Columns[spec.SourceInputOrdinal].IsNull(r))
                    {
                        mappedVals![i] = null;
                        continue;
                    }

                    var raw = inBatch.Columns[spec.SourceInputOrdinal].GetValueAsObject(r)?.ToString() ?? string.Empty;
                    var mapped = ApplyMapping(raw, spec.MappingFlags);
                    var conv = PipelineTypeConverter.ConvertValue(mapped, spec.TargetColumn.DataType);

                    if (!conv.Succeeded)
                    {
                        var decision = ErrorDispositionEngine.Evaluate(
                            spec.TargetColumn.ErrorRowDisposition,
                            isTruncation: false,
                            conv.ErrorCode,
                            spec.TargetColumn.NumericLineageId,
                            context.Component.Name,
                            conv.ErrorMessage ?? "Character Map failed.",
                            hasErrorOutput: errorOut is not null);
                        if (decision.Action == ErrorRowAction.RedirectToError)
                        {
                            redirected = true;
                            errCode = decision.ErrorCode;
                            errCol = decision.ErrorColumn;
                            break;
                        }
                        mappedVals![i] = null;
                    }
                    else if (conv.Truncated)
                    {
                        var decision = ErrorDispositionEngine.Evaluate(
                            spec.TargetColumn.TruncationRowDisposition,
                            isTruncation: true,
                            ErrorDispositionEngine.TruncationErrorCode,
                            spec.TargetColumn.NumericLineageId,
                            context.Component.Name,
                            $"Character Map truncated column '{spec.TargetColumn.Name}'.",
                            hasErrorOutput: errorOut is not null);
                        if (decision.Action == ErrorRowAction.RedirectToError)
                        {
                            redirected = true;
                            errCode = decision.ErrorCode;
                            errCol = decision.ErrorColumn;
                            break;
                        }
                        mappedVals![i] = conv.Value;
                    }
                    else
                    {
                        mappedVals![i] = conv.Value;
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
                    outBatch.SetCellValueAndUpdateEstimate(specs[i].TargetOutputOrdinal, dstRow, mappedVals![i]);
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

    internal static string ApplyMapping(string input, int flags)
    {
        var result = input;
        var culture = (flags & FlagLinguisticCasing) != 0 ? CultureInfo.CurrentCulture : CultureInfo.InvariantCulture;

        if ((flags & FlagLowercase) != 0)
        {
            result = result.ToLower(culture);
        }
        if ((flags & FlagUppercase) != 0)
        {
            result = result.ToUpper(culture);
        }
        if ((flags & FlagHiragana) != 0)
        {
            result = ConvertKatakanaHiragana(result, toHiragana: true);
        }
        if ((flags & FlagKatakana) != 0)
        {
            result = ConvertKatakanaHiragana(result, toHiragana: false);
        }
        if ((flags & FlagHalfWidth) != 0)
        {
            result = ConvertWidth(result, toHalfWidth: true);
        }
        if ((flags & FlagFullWidth) != 0)
        {
            result = ConvertWidth(result, toHalfWidth: false);
        }
        if ((flags & FlagByteReversal) != 0)
        {
            var chars = result.ToCharArray();
            for (var i = 0; i < chars.Length; i++)
            {
                var c = (ushort)chars[i];
                chars[i] = (char)(((c & 0xFF) << 8) | ((c >> 8) & 0xFF));
            }
            result = new string(chars);
        }
        return result;
    }

    private static string ConvertKatakanaHiragana(string s, bool toHiragana)
    {
        var sb = new StringBuilder(s.Length);
        foreach (var c in s)
        {
            if (toHiragana && c >= '\u30A1' && c <= '\u30F6') sb.Append((char)(c - 0x60));
            else if (!toHiragana && c >= '\u3041' && c <= '\u3096') sb.Append((char)(c + 0x60));
            else sb.Append(c);
        }
        return sb.ToString();
    }

    private static string ConvertWidth(string s, bool toHalfWidth)
    {
        var sb = new StringBuilder(s.Length);
        foreach (var c in s)
        {
            if (toHalfWidth)
            {
                if (c == '\u3000') sb.Append(' ');
                else if (c >= '\uFF01' && c <= '\uFF5E') sb.Append((char)(c - 0xFEE0));
                else sb.Append(c);
            }
            else
            {
                if (c == ' ') sb.Append('\u3000');
                else if (c >= '!' && c <= '~') sb.Append((char)(c + 0xFEE0));
                else sb.Append(c);
            }
        }
        return sb.ToString();
    }

    private static List<CharMapSpec> BuildSpecs(PipelineOperatorContext context, PipelineSchema inputSchema, PipelineSchema outSchema)
    {
        var specs = new List<CharMapSpec>();

        // 1. In-place mappings on input columns
        var primaryIn = context.Component.Inputs.FirstOrDefault();
        if (primaryIn is not null)
        {
            foreach (var ic in primaryIn.InputColumns)
            {
                var flags = ParseFlags(
                    PipelineOperatorContext.GetColumnProperty(ic, "MapFlags")
                    ?? PipelineOperatorContext.GetColumnProperty(ic, "MappingFlags"));
                if (flags == 0) continue;
                if (inputSchema.TryResolveOrdinal(ic.LineageId, ic.CachedName ?? ic.Name, out var srcOrd)
                    && outSchema.TryResolveOrdinal(ic.LineageId, ic.CachedName ?? ic.Name, out var dstOrd))
                {
                    var targetCol = outSchema[dstOrd];
                    var errDispRaw = PipelineSchema.GetUnknownAttr(ic, "errorRowDisposition");
                    var truncDispRaw = PipelineSchema.GetUnknownAttr(ic, "truncationRowDisposition");
                    if (!string.IsNullOrWhiteSpace(errDispRaw))
                    {
                        targetCol = targetCol with
                        {
                            ErrorRowDisposition = PipelineTypeConverter.ParseDisposition(errDispRaw, targetCol.ErrorRowDisposition),
                        };
                    }
                    if (!string.IsNullOrWhiteSpace(truncDispRaw))
                    {
                        targetCol = targetCol with
                        {
                            TruncationRowDisposition = PipelineTypeConverter.ParseDisposition(truncDispRaw, targetCol.TruncationRowDisposition),
                        };
                    }
                    specs.Add(new CharMapSpec(srcOrd, dstOrd, flags, targetCol));
                }
            }
        }

        // 2. New output column mappings
        var primaryOut = context.Component.Outputs.FirstOrDefault(o => !o.IsErrorOut);
        if (primaryOut is not null)
        {
            foreach (var oc in primaryOut.OutputColumns)
            {
                var flags = ParseFlags(
                    PipelineOperatorContext.GetColumnProperty(oc, "MapFlags")
                    ?? PipelineOperatorContext.GetColumnProperty(oc, "MappingFlags"));
                var srcRef = PipelineOperatorContext.GetColumnProperty(oc, "InputColumnLineageID");
                if (flags == 0 || string.IsNullOrWhiteSpace(srcRef)) continue;
                var normalized = DataConversionOperator.UnwrapLineageSyntax(srcRef);
                if (inputSchema.TryResolveOrdinal(normalized, normalized, out var srcOrd)
                    && outSchema.TryResolveOrdinal(oc.LineageId, oc.Name, out var dstOrd))
                {
                    specs.Add(new CharMapSpec(srcOrd, dstOrd, flags, outSchema[dstOrd]));
                }
            }
        }

        return specs;
    }

    private static int ParseFlags(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return 0;
        var trimmed = raw.Trim();
        if (int.TryParse(trimmed, NumberStyles.Integer, CultureInfo.InvariantCulture, out var num)) return num;
        var flags = 0;
        foreach (var tok in trimmed.Split(['|', ','], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            switch (tok.ToUpperInvariant())
            {
                case "LOWERCASE": flags |= FlagLowercase; break;
                case "UPPERCASE": flags |= FlagUppercase; break;
                case "BYTEREVERSAL": flags |= FlagByteReversal; break;
                case "HIRAGANA": flags |= FlagHiragana; break;
                case "KATAKANA": flags |= FlagKatakana; break;
                case "HALFWIDTH": flags |= FlagHalfWidth; break;
                case "FULLWIDTH": flags |= FlagFullWidth; break;
                case "LINGUISTICCASING": flags |= FlagLinguisticCasing; break;
            }
        }
        return flags;
    }
}
