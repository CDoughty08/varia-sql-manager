using System.Data.SqlTypes;
using System.Globalization;
using System.Runtime.CompilerServices;
using System.Text;
using Varia.Ssis.Core.Expressions;

namespace Varia.Ssis.Engine.DataFlow.Sources;

/// <summary>
/// Cross-platform streaming Flat File Source operator supporting delimited, fixed-width, and ragged-right formats,
/// per-column delimiters &amp; text qualifiers with doubled-quote escaping, legacy code pages (Windows-1252, UTF-8,
/// Shift-JIS, etc. via <see cref="Varia.Ssis.Core.Expressions.SsisCodePages"/>, failing closed on unknown code pages),
/// header row skipping, retain-nulls, and column-level error/truncation redirect.
/// </summary>
public sealed class FlatFileSourceOperator : IPipelineOperator
{
    public async Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken)
    {
        var primaryOut = context.GetPrimaryOutput();
        if (primaryOut is null) return 0;

        var errorOut = context.GetErrorOutput();
        var outSchema = primaryOut.Schema;
        var errSchema = errorOut?.Schema ?? outSchema.WithErrorOutputColumns();
        var retainNulls = context.GetBoolProperty("RetainNulls", false);

        var resolvedConn = context.ResolveComponentConnection("FlatFileConnection");
        var filePath = context.ResolveFilePath(resolvedConn);
        var spec = FlatFileFormatParser.Parse(resolvedConn, outSchema);

        if (!File.Exists(filePath))
        {
            throw new SsisEngineException(
                SsisEngineErrorCodes.DataFlowFailed,
                $"Flat File Source '{context.Component.Name}' input file was not found: '{Path.GetFileName(filePath)}'.");
        }

        var skipColumnHeaderRecord = spec.ColumnNamesInFirstDataRow && spec.Format != FlatFileFormatKind.FixedWidth;
        var batchCapacity = context.ComputeBatchCapacity(outSchema);

        if (CanUseFastDelimitedPath(spec, outSchema, errorOut, out var fastDelim, out var fastQual))
        {
            return await ExecuteDelimitedFastPathAsync(
                filePath, spec, outSchema, primaryOut, retainNulls, skipColumnHeaderRecord,
                batchCapacity, fastDelim, fastQual, context.Component.Name, cancellationToken).ConfigureAwait(false);
        }

        var batch = new PipelineBatch(outSchema, batchCapacity);
        PipelineBatch? errorBatch = errorOut is not null ? new PipelineBatch(errSchema, Math.Min(batchCapacity, 2_048)) : null;

        long totalRows = 0;
        long rIdx = -1;

        await using var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read, bufferSize: 65_536, useAsync: true);
        using var reader = new StreamReader(fs, spec.Encoding, detectEncodingFromByteOrderMarks: true);

        await foreach (var rawFields in StreamRecordsAsync(reader, spec, skipHeaders: true, cancellationToken).ConfigureAwait(false))
        {
            rIdx++;
            if (skipColumnHeaderRecord && rIdx == 0) continue;
            cancellationToken.ThrowIfCancellationRequested();

            var redirected = false;
            var errCode = 0;
            var errColLineage = 0;
            var parsedValues = new object?[outSchema.Count];

            for (var c = 0; c < outSchema.Count; c++)
            {
                var col = outSchema[c];
                var rawText = c < rawFields.Length ? rawFields[c] : string.Empty;

                if (rawText.Length == 0 && (retainNulls || !col.DataType.IsString))
                {
                    parsedValues[c] = null;
                    continue;
                }

                var conv = PipelineTypeConverter.ConvertValue(rawText, col.DataType);
                if (!conv.Succeeded)
                {
                    var decision = ErrorDispositionEngine.Evaluate(
                        col.ErrorRowDisposition,
                        isTruncation: false,
                        ErrorDispositionEngine.FlatFileParseErrorCode,
                        col.NumericLineageId,
                        context.Component.Name,
                        $"Row {rIdx + 1}, column '{col.Name}': {conv.ErrorMessage}",
                        hasErrorOutput: errorOut is not null);
                    if (decision.Action == ErrorRowAction.RedirectToError)
                    {
                        redirected = true;
                        errCode = decision.ErrorCode;
                        errColLineage = decision.ErrorColumn;
                        break;
                    }
                    parsedValues[c] = null;
                }
                else if (conv.Truncated)
                {
                    var decision = ErrorDispositionEngine.Evaluate(
                        col.TruncationRowDisposition,
                        isTruncation: true,
                        ErrorDispositionEngine.TruncationErrorCode,
                        col.NumericLineageId,
                        context.Component.Name,
                        $"Row {rIdx + 1}, column '{col.Name}' truncated to {col.DataType.ToSsisString()}.",
                        hasErrorOutput: errorOut is not null);
                    if (decision.Action == ErrorRowAction.RedirectToError)
                    {
                        redirected = true;
                        errCode = decision.ErrorCode;
                        errColLineage = decision.ErrorColumn;
                        break;
                    }
                    parsedValues[c] = conv.Value;
                }
                else
                {
                    parsedValues[c] = conv.Value;
                }
            }

            if (redirected && errorBatch is not null)
            {
                var errRow = errorBatch.AllocateRow();
                var rawLine = string.Join(spec.ColumnDelimiter, rawFields);
                if (errorBatch.Schema.TryGetOrdinalByName("Flat File Source Error Output Column", out var rawColIdx))
                {
                    errorBatch.Columns[rawColIdx].SetValueDirect(errRow, rawLine);
                }
                else if (errorBatch.Columns.Length > 0
                    && !errorBatch.Schema[0].IsErrorMetaColumn
                    && errorBatch.Schema[0].DataType.IsString)
                {
                    errorBatch.Columns[0].SetValueDirect(errRow, rawLine);
                }
                else
                {
                    // Safe fallback when error output schema mirrors typed non-string columns: convert each field safely without throwing.
                    for (var ec = 0; ec < errorBatch.Schema.Count && ec < rawFields.Length; ec++)
                    {
                        if (errorBatch.Schema[ec].IsErrorMetaColumn) continue;
                        var convField = PipelineTypeConverter.ConvertValue(rawFields[ec], errorBatch.Schema[ec].DataType);
                        errorBatch.Columns[ec].SetValueDirect(errRow, convField.Succeeded ? convField.Value : null);
                    }
                }

                if (errorBatch.Schema.TryGetOrdinalByName("ErrorCode", out var ecIdx))
                    errorBatch.Columns[ecIdx].SetInt32(errRow, errCode);
                if (errorBatch.Schema.TryGetOrdinalByName("ErrorColumn", out var colIdx))
                    errorBatch.Columns[colIdx].SetInt32(errRow, errColLineage);
                errorBatch.CommitRowEstimatedBytes(errRow);

                if (errorBatch.IsFull)
                {
                    await errorOut!.WriteBatchAsync(errorBatch, cancellationToken).ConfigureAwait(false);
                    errorBatch = new PipelineBatch(errSchema, Math.Min(batchCapacity, 2_048));
                }
                continue;
            }

            var dstRow = batch.AllocateRow();
            for (var c = 0; c < outSchema.Count; c++)
            {
                batch.Columns[c].SetValueDirect(dstRow, parsedValues[c]);
            }
            batch.CommitRowEstimatedBytes(dstRow);
            totalRows++;

            if (batch.IsFull)
            {
                await primaryOut.WriteBatchAsync(batch, cancellationToken).ConfigureAwait(false);
                batch = new PipelineBatch(outSchema, batchCapacity);
            }
        }

        if (batch.RowCount > 0)
        {
            batch.EndOfRowset = true;
            await primaryOut.WriteBatchAsync(batch, cancellationToken).ConfigureAwait(false);
        }
        else
        {
            await primaryOut.WriteBatchAsync(new PipelineBatch(outSchema, 1) { EndOfRowset = true }, cancellationToken).ConfigureAwait(false);
        }

        if (errorOut is not null && errorBatch is not null && errorBatch.RowCount > 0)
        {
            errorBatch.EndOfRowset = true;
            await errorOut.WriteBatchAsync(errorBatch, cancellationToken).ConfigureAwait(false);
        }

        return totalRows;
    }

    private static bool CanUseFastDelimitedPath(
        FlatFileFormatSpec spec,
        PipelineSchema outSchema,
        PipelineChannel? errorOut,
        out char colDelim,
        out char qualifier)
    {
        colDelim = ',';
        qualifier = '\0';
        if (spec.Format != FlatFileFormatKind.Delimited) return false;
        if (outSchema.Count == 0 || spec.Columns.Count != outSchema.Count) return false;
        var rd = string.IsNullOrEmpty(spec.RowDelimiter) ? "\r\n" : spec.RowDelimiter;
        if (rd is not ("\r\n" or "\n")) return false;
        if (spec.HeaderRowsToSkip > 0 && spec.HeaderRowDelimiter is not ("\r\n" or "\n")) return false;

        var cd = string.IsNullOrEmpty(spec.ColumnDelimiter) ? "," : spec.ColumnDelimiter;
        if (cd.Length != 1 || cd[0] is '\r' or '\n') return false;
        colDelim = cd[0];

        if (!string.IsNullOrEmpty(spec.TextQualifier))
        {
            if (spec.TextQualifier.Length != 1 || spec.TextQualifier[0] == colDelim || spec.TextQualifier[0] is '\r' or '\n') return false;
            qualifier = spec.TextQualifier[0];
        }

        for (var i = 0; i < spec.Columns.Count; i++)
        {
            var cDelim = spec.Columns[i].ColumnDelimiter;
            if (i < spec.Columns.Count - 1)
            {
                if (!string.IsNullOrEmpty(cDelim) && (cDelim.Length != 1 || cDelim[0] != colDelim)) return false;
            }
            else
            {
                if (!string.IsNullOrEmpty(cDelim) && cDelim is not ("\r\n" or "\n")) return false;
            }
        }

        if (errorOut is not null)
        {
            for (var c = 0; c < outSchema.Count; c++)
            {
                if (outSchema[c].ErrorRowDisposition == PipelineErrorDisposition.RedirectRow
                    || outSchema[c].TruncationRowDisposition == PipelineErrorDisposition.RedirectRow)
                {
                    return false;
                }
            }
        }

        return true;
    }

    private static async Task<long> ExecuteDelimitedFastPathAsync(
        string filePath,
        FlatFileFormatSpec spec,
        PipelineSchema outSchema,
        PipelineChannel primaryOut,
        bool retainNulls,
        bool skipColumnHeaderRecord,
        int batchCapacity,
        char colDelim,
        char qualifier,
        string componentName,
        CancellationToken cancellationToken)
    {
        var colCount = outSchema.Count;
        var colQualified = new bool[colCount];
        var strEncodings = new Encoding?[colCount];
        var targetPrecisions = new byte[colCount];
        var targetScales = new byte[colCount];
        var hasQualifier = qualifier != '\0';

        for (var c = 0; c < colCount; c++)
        {
            colQualified[c] = hasQualifier && (c < spec.Columns.Count ? spec.Columns[c].TextQualified : true);
            var dt = outSchema[c].DataType;
            if (dt.Kind == SsisDataTypeKind.Str)
            {
                strEncodings[c] = PipelineTypeConverter.ResolveEncodingFailClosed(dt.CodePage ?? 1252);
            }
            if (dt.IsDecimalLike)
            {
                var p = (byte)Math.Clamp(dt.Kind == SsisDataTypeKind.Cy ? 19 : dt.Kind == SsisDataTypeKind.Decimal ? 29 : (dt.Precision ?? 18), 1, 38);
                var s = (byte)Math.Clamp(dt.Kind == SsisDataTypeKind.Cy ? 4 : (dt.Scale ?? 0), 0, p);
                targetPrecisions[c] = p;
                targetScales[c] = s;
            }
        }

        using var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read, bufferSize: 131_072, useAsync: false);
        using var reader = new StreamReader(fs, spec.Encoding, detectEncodingFromByteOrderMarks: true, bufferSize: 131_072);

        var buf = new char[131_072];
        var pos = 0;
        var len = 0;
        var eof = false;

        int Ensure(int minChars)
        {
            var avail = len - pos;
            if (avail >= minChars || eof) return avail;
            cancellationToken.ThrowIfCancellationRequested();
            if (avail > 0 && pos > 0)
            {
                Array.Copy(buf, pos, buf, 0, avail);
            }
            pos = 0;
            len = avail;
            while (len < buf.Length)
            {
                cancellationToken.ThrowIfCancellationRequested();
                var n = reader.Read(buf, len, buf.Length - len);
                if (n == 0) { eof = true; break; }
                len += n;
                if (len >= minChars) break;
            }
            return len;
        }

        // Skip raw header lines (HeaderRowsToSkip), splitting strictly on \r\n or \n (matching LookaheadCharScanner).
        for (var h = 0; h < spec.HeaderRowsToSkip; h++)
        {
            while (Ensure(1) > 0)
            {
                var nl = buf.AsSpan(pos, len - pos).IndexOf('\n');
                if (nl >= 0)
                {
                    pos += nl + 1;
                    break;
                }
                pos = len;
            }
        }

        var unescapeSb = new StringBuilder(256);
        var batch = new PipelineBatch(outSchema, batchCapacity);
        var cols = batch.Columns;
        long totalRows = 0;
        long recordIndex = -1;

        while (true)
        {
            if (Ensure(1) == 0) break;
            recordIndex++;
            var skipThisRow = skipColumnHeaderRecord && recordIndex == 0;
            if ((recordIndex & 255) == 0) cancellationToken.ThrowIfCancellationRequested();

            var dstRow = skipThisRow ? -1 : batch.AllocateRow();
            var c = 0;
            var rowEnded = false;

            while (!rowEnded)
            {
                if (Ensure(1) == 0)
                {
                    rowEnded = true;
                    break;
                }

                var isLastCol = c == colCount - 1;
                var allowQual = c < colCount ? colQualified[c] : hasQualifier;
                ReadOnlySpan<char> fieldSpan = default;

                if (allowQual && buf[pos] == qualifier)
                {
                    pos++; // skip opening quote
                    unescapeSb.Clear();
                    var usedSb = false;
                    var start = pos;
                    while (true)
                    {
                        if (pos >= len)
                        {
                            if (pos > start) { unescapeSb.Append(buf, start, pos - start); usedSb = true; }
                            if (Ensure(2) == 0)
                            {
                                fieldSpan = usedSb ? unescapeSb.ToString().AsSpan() : default;
                                break;
                            }
                            start = pos;
                        }
                        var slice = buf.AsSpan(pos, len - pos);
                        var qIdx = slice.IndexOf(qualifier);
                        if (qIdx < 0)
                        {
                            if (len > start) unescapeSb.Append(buf, start, len - start);
                            usedSb = true;
                            pos = len;
                            start = len;
                            continue;
                        }
                        pos += qIdx;
                        // Ensure at least 2 chars to check doubled quote ""
                        if (pos + 1 >= len && !eof)
                        {
                            if (pos > start) { unescapeSb.Append(buf, start, pos - start); usedSb = true; }
                            Ensure(2);
                            start = pos;
                        }
                        if (pos + 1 < len && buf[pos + 1] == qualifier)
                        {
                            if (pos > start) unescapeSb.Append(buf, start, pos - start);
                            unescapeSb.Append(qualifier);
                            usedSb = true;
                            pos += 2;
                            start = pos;
                            continue;
                        }
                        // Closing quote found
                        if (usedSb)
                        {
                            if (pos > start) unescapeSb.Append(buf, start, pos - start);
                            fieldSpan = unescapeSb.ToString().AsSpan();
                        }
                        else
                        {
                            fieldSpan = buf.AsSpan(start, pos - start);
                        }
                        pos++; // skip closing quote
                        break;
                    }

                    // Before refilling buf, detach fieldSpan if it still aliases buf and refill will happen.
                    if (!usedSb && len - pos < 2 && !eof)
                    {
                        unescapeSb.Clear();
                        unescapeSb.Append(fieldSpan);
                        usedSb = true;
                        fieldSpan = unescapeSb.ToString().AsSpan();
                    }

                    // Consume trailing delimiter or \r\n / \n row terminator after closing quote (bare \r stays literal).
                    if (Ensure(2) == 0)
                    {
                        rowEnded = true;
                    }
                    else if (!isLastCol && buf[pos] == colDelim)
                    {
                        pos++;
                    }
                    else if (buf[pos] == '\r' && pos + 1 < len && buf[pos + 1] == '\n')
                    {
                        pos += 2;
                        rowEnded = true;
                    }
                    else if (buf[pos] == '\n')
                    {
                        pos++;
                        rowEnded = true;
                    }
                    else
                    {
                        // Unquoted tail after closing quote until delimiter or \r\n / \n
                        if (!usedSb) { unescapeSb.Clear(); unescapeSb.Append(fieldSpan); }
                        while (Ensure(2) > 0)
                        {
                            var ch = buf[pos];
                            if (!isLastCol && ch == colDelim) { pos++; break; }
                            if (ch == '\r' && pos + 1 < len && buf[pos + 1] == '\n') { pos += 2; rowEnded = true; break; }
                            if (ch == '\n') { pos++; rowEnded = true; break; }
                            unescapeSb.Append(ch);
                            pos++;
                        }
                        fieldSpan = unescapeSb.ToString().AsSpan();
                    }
                }
                else
                {
                    // Unquoted field: SIMD scan for delimiter or \r\n / \n (preserving bare \r as field content)
                    unescapeSb.Clear();
                    var usedSb = false;
                    var start = pos;
                    while (true)
                    {
                        if (pos >= len)
                        {
                            if (pos > start) { unescapeSb.Append(buf, start, pos - start); usedSb = true; }
                            if (Ensure(2) == 0)
                            {
                                fieldSpan = usedSb ? unescapeSb.ToString().AsSpan() : ReadOnlySpan<char>.Empty;
                                rowEnded = true;
                                break;
                            }
                            start = pos;
                        }
                        var slice = buf.AsSpan(pos, len - pos);
                        var hit = isLastCol
                            ? slice.IndexOfAny('\r', '\n')
                            : slice.IndexOfAny(colDelim, '\r', '\n');
                        if (hit < 0)
                        {
                            if (len > start) unescapeSb.Append(buf, start, len - start);
                            usedSb = true;
                            pos = len;
                            start = len;
                            continue;
                        }
                        pos += hit;
                        var term = buf[pos];
                        if (term == '\r')
                        {
                            if (pos + 1 >= len && !eof)
                            {
                                if (pos > start) { unescapeSb.Append(buf, start, pos - start); usedSb = true; }
                                Ensure(2);
                                start = pos;
                            }
                            if (pos + 1 < len && buf[pos + 1] == '\n')
                            {
                                fieldSpan = usedSb
                                    ? (pos > start ? unescapeSb.Append(buf, start, pos - start).ToString().AsSpan() : unescapeSb.ToString().AsSpan())
                                    : buf.AsSpan(start, pos - start);
                                pos += 2;
                                rowEnded = true;
                                break;
                            }
                            // Bare \r not followed by \n is literal field data — keep scanning.
                            pos++;
                            continue;
                        }

                        fieldSpan = usedSb
                            ? (pos > start ? unescapeSb.Append(buf, start, pos - start).ToString().AsSpan() : unescapeSb.ToString().AsSpan())
                            : buf.AsSpan(start, pos - start);
                        pos++;
                        if (term == '\n')
                        {
                            rowEnded = true;
                        }
                        break;
                    }
                }

                if (!skipThisRow && c < colCount)
                {
                    ParseSpanIntoColumn(
                        fieldSpan,
                        outSchema[c],
                        cols[c],
                        dstRow,
                        retainNulls,
                        strEncodings[c],
                        targetPrecisions[c],
                        targetScales[c],
                        recordIndex,
                        componentName);
                }
                c++;
            }

            if (skipThisRow) continue;

            // Fill any missing trailing columns on short rows
            for (; c < colCount; c++)
            {
                var col = outSchema[c];
                if (retainNulls || !col.DataType.IsString) cols[c].SetNull(dstRow);
                else cols[c].SetString(dstRow, string.Empty);
            }

            totalRows++;
            if (batch.IsFull)
            {
                batch.RecomputeEstimatedBytes();
                await primaryOut.WriteBatchAsync(batch, cancellationToken).ConfigureAwait(false);
                batch = new PipelineBatch(outSchema, batchCapacity);
                cols = batch.Columns;
            }
        }

        if (batch.RowCount > 0)
        {
            batch.RecomputeEstimatedBytes();
            batch.EndOfRowset = true;
            await primaryOut.WriteBatchAsync(batch, cancellationToken).ConfigureAwait(false);
        }
        else
        {
            await primaryOut.WriteBatchAsync(new PipelineBatch(outSchema, 1) { EndOfRowset = true }, cancellationToken).ConfigureAwait(false);
        }

        return totalRows;
    }

    private static void ParseSpanIntoColumn(
        ReadOnlySpan<char> span,
        PipelineColumnDef col,
        PipelineColumnBuffer dstCol,
        int row,
        bool retainNulls,
        Encoding? strEncoding,
        byte targetPrecision,
        byte targetScale,
        long recordIndex,
        string componentName)
    {
        if (span.Length == 0 && (retainNulls || !col.DataType.IsString))
        {
            dstCol.SetNull(row);
            return;
        }

        switch (col.DataType.Kind)
        {
            case SsisDataTypeKind.I4:
                if (int.TryParse(span, NumberStyles.Integer, CultureInfo.InvariantCulture, out var i4))
                {
                    dstCol.SetInt32(row, i4);
                    return;
                }
                break;

            case SsisDataTypeKind.I8:
                if (long.TryParse(span, NumberStyles.Integer, CultureInfo.InvariantCulture, out var i8))
                {
                    dstCol.SetInt64(row, i8);
                    return;
                }
                break;

            case SsisDataTypeKind.R8:
                if (double.TryParse(span, NumberStyles.Float | NumberStyles.AllowThousands, CultureInfo.InvariantCulture, out var r8) && double.IsFinite(r8))
                {
                    dstCol.SetDouble(row, r8);
                    return;
                }
                break;

            case SsisDataTypeKind.R4:
                if (float.TryParse(span, NumberStyles.Float | NumberStyles.AllowThousands, CultureInfo.InvariantCulture, out var r4) && float.IsFinite(r4))
                {
                    dstCol.SetSingle(row, r4);
                    return;
                }
                break;

            case SsisDataTypeKind.Cy or SsisDataTypeKind.Decimal or SsisDataTypeKind.Numeric:
            {
                var trimmed = span.Trim();
                if (trimmed.Length <= 27 && decimal.TryParse(trimmed, NumberStyles.Number, CultureInfo.InvariantCulture, out var dec))
                {
                    try
                    {
                        var sd = new SqlDecimal(dec);
                        if (sd.Precision != targetPrecision || sd.Scale != targetScale)
                        {
                            sd = SqlDecimal.ConvertToPrecScale(sd, targetPrecision, targetScale);
                        }
                        dstCol.SetSqlDecimal(row, sd);
                        return;
                    }
                    catch (SqlTypeException) { }
                }
                break;
            }

            case SsisDataTypeKind.Date or SsisDataTypeKind.DbDate or SsisDataTypeKind.DbTimestamp
                or SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.FileTime:
                if (DateTime.TryParse(span, CultureInfo.InvariantCulture, DateTimeStyles.AllowWhiteSpaces, out var dt))
                {
                    if (col.DataType.Kind == SsisDataTypeKind.DbDate) dt = dt.Date;
                    dstCol.SetDateTime(row, dt);
                    return;
                }
                break;

            case SsisDataTypeKind.Str:
            {
                var s = span.Length == 0 ? string.Empty : new string(span);
                var maxBytes = col.DataType.Length ?? 8000;
                var (res, _, _, trunc) = SsisCodePages.TruncateToCodePageBytes(s, strEncoding!, maxBytes);
                if (trunc)
                {
                    ErrorDispositionEngine.Evaluate(col.TruncationRowDisposition, true, ErrorDispositionEngine.TruncationErrorCode, col.NumericLineageId, componentName, $"Row {recordIndex + 1}, column '{col.Name}' truncated to {col.DataType.ToSsisString()}.", false);
                }
                dstCol.SetString(row, res);
                return;
            }

            case SsisDataTypeKind.Wstr:
            {
                var maxChars = col.DataType.Length ?? 4000;
                if (maxChars > 0 && span.Length > maxChars)
                {
                    ErrorDispositionEngine.Evaluate(col.TruncationRowDisposition, true, ErrorDispositionEngine.TruncationErrorCode, col.NumericLineageId, componentName, $"Row {recordIndex + 1}, column '{col.Name}' truncated to {col.DataType.ToSsisString()}.", false);
                    dstCol.SetString(row, new string(span[..maxChars]));
                }
                else
                {
                    dstCol.SetString(row, span.Length == 0 ? string.Empty : new string(span));
                }
                return;
            }
        }

        // General fallback (preserves exact error/truncation semantics and 29-38 digit SqlDecimal strings)
        var rawText = new string(span);
        var conv = PipelineTypeConverter.ConvertValue(rawText, col.DataType);
        if (!conv.Succeeded)
        {
            ErrorDispositionEngine.Evaluate(col.ErrorRowDisposition, false, ErrorDispositionEngine.FlatFileParseErrorCode, col.NumericLineageId, componentName, $"Row {recordIndex + 1}, column '{col.Name}': {conv.ErrorMessage}", false);
            dstCol.SetNull(row);
        }
        else
        {
            if (conv.Truncated)
            {
                ErrorDispositionEngine.Evaluate(col.TruncationRowDisposition, true, ErrorDispositionEngine.TruncationErrorCode, col.NumericLineageId, componentName, $"Row {recordIndex + 1}, column '{col.Name}' truncated to {col.DataType.ToSsisString()}.", false);
            }
            dstCol.SetValueDirect(row, conv.Value);
        }
    }

    internal static List<string[]> ParseRecords(string content, FlatFileFormatSpec spec)
    {
        if (string.IsNullOrEmpty(content)) return [];
        using var sr = new StringReader(content);
        var list = new List<string[]>();
        var asyncEnum = StreamRecordsAsync(sr, spec, skipHeaders: false, CancellationToken.None);
        var enumerator = asyncEnum.GetAsyncEnumerator();
        try
        {
            while (enumerator.MoveNextAsync().AsTask().GetAwaiter().GetResult())
            {
                list.Add(enumerator.Current);
            }
        }
        finally
        {
            enumerator.DisposeAsync().AsTask().GetAwaiter().GetResult();
        }
        return list;
    }

    private static IAsyncEnumerable<string[]> StreamRecordsAsync(TextReader reader, FlatFileFormatSpec spec, bool skipHeaders, CancellationToken ct) =>
        spec.Format switch
        {
            FlatFileFormatKind.FixedWidth => StreamFixedWidthAsync(reader, spec, skipHeaders, ct),
            FlatFileFormatKind.RaggedRight => StreamRaggedRightAsync(reader, spec, skipHeaders, ct),
            _ => StreamDelimitedAsync(reader, spec, skipHeaders, ct),
        };

    private static async Task SkipRawHeaderLinesAsync(LookaheadCharScanner scanner, string headerDelim, int linesToSkip, CancellationToken ct)
    {
        if (linesToSkip <= 0) return;
        var delim = string.IsNullOrEmpty(headerDelim) ? "\r\n" : headerDelim;
        var need = Math.Max(2, delim.Length);
        var skipped = 0;
        while (skipped < linesToSkip)
        {
            ct.ThrowIfCancellationRequested();
            var avail = await scanner.EnsureCharsAsync(need, ct).ConfigureAwait(false);
            if (avail == 0) return;
            if (scanner.MatchesRowDelimiter(delim, out var matchedLen))
            {
                scanner.Advance(matchedLen);
                skipped++;
            }
            else
            {
                scanner.Advance(1);
            }
        }
    }

    private static async IAsyncEnumerable<string[]> StreamFixedWidthAsync(
        TextReader reader,
        FlatFileFormatSpec spec,
        bool skipHeaders,
        [EnumeratorCancellation] CancellationToken ct)
    {
        var totalWidth = spec.Columns.Sum(c => Math.Max(0, c.MaximumWidth));
        if (totalWidth <= 0) yield break;

        var scanner = new LookaheadCharScanner(reader);
        if (skipHeaders)
        {
            var rawHeaderLines = spec.HeaderRowsToSkip + (spec.ColumnNamesInFirstDataRow ? 1 : 0);
            if (rawHeaderLines > 0)
            {
                await SkipRawHeaderLinesAsync(scanner, spec.HeaderRowDelimiter, rawHeaderLines, ct).ConfigureAwait(false);
            }
        }

        while (await scanner.EnsureCharsAsync(1, ct).ConfigureAwait(false) > 0)
        {
            ct.ThrowIfCancellationRequested();
            if (scanner.Peek(0) is '\r' or '\n')
            {
                scanner.Advance(1);
                continue;
            }

            var fields = new string[spec.Columns.Count];
            for (var c = 0; c < spec.Columns.Count; c++)
            {
                var width = Math.Max(0, spec.Columns[c].MaximumWidth);
                var avail = await scanner.EnsureCharsAsync(width, ct).ConfigureAwait(false);
                var take = Math.Min(width, avail);
                fields[c] = take > 0 ? scanner.ReadString(take) : string.Empty;
            }
            yield return fields;
        }
    }

    private static async IAsyncEnumerable<string[]> StreamRaggedRightAsync(
        TextReader reader,
        FlatFileFormatSpec spec,
        bool skipHeaders,
        [EnumeratorCancellation] CancellationToken ct)
    {
        var rowDelim = string.IsNullOrEmpty(spec.RowDelimiter) ? "\r\n" : spec.RowDelimiter;
        var scanner = new LookaheadCharScanner(reader);
        if (skipHeaders && spec.HeaderRowsToSkip > 0)
        {
            await SkipRawHeaderLinesAsync(scanner, spec.HeaderRowDelimiter, spec.HeaderRowsToSkip, ct).ConfigureAwait(false);
        }
        var sb = new StringBuilder();

        while (true)
        {
            ct.ThrowIfCancellationRequested();
            var avail = await scanner.EnsureCharsAsync(Math.Max(2, rowDelim.Length), ct).ConfigureAwait(false);
            if (avail == 0)
            {
                if (sb.Length > 0)
                {
                    yield return SplitRaggedRightLine(sb.ToString(), spec);
                }
                yield break;
            }

            if (scanner.MatchesRowDelimiter(rowDelim, out var delimLen))
            {
                scanner.Advance(delimLen);
                yield return SplitRaggedRightLine(sb.ToString(), spec);
                sb.Clear();
                continue;
            }

            sb.Append(scanner.ReadChar());
        }
    }

    private static string[] SplitRaggedRightLine(string line, FlatFileFormatSpec spec)
    {
        var fields = new string[spec.Columns.Count];
        var pos = 0;
        for (var c = 0; c < spec.Columns.Count; c++)
        {
            var isLast = c == spec.Columns.Count - 1;
            if (isLast)
            {
                fields[c] = pos < line.Length ? line[pos..] : string.Empty;
            }
            else
            {
                var width = Math.Max(0, spec.Columns[c].MaximumWidth);
                var avail = Math.Min(width, Math.Max(0, line.Length - pos));
                fields[c] = avail > 0 ? line.Substring(pos, avail) : string.Empty;
                pos += avail;
            }
        }
        return fields;
    }

    private static async IAsyncEnumerable<string[]> StreamDelimitedAsync(
        TextReader reader,
        FlatFileFormatSpec spec,
        bool skipHeaders,
        [EnumeratorCancellation] CancellationToken ct)
    {
        var defaultColDelim = string.IsNullOrEmpty(spec.ColumnDelimiter) ? "," : spec.ColumnDelimiter;
        var rowDelim = string.IsNullOrEmpty(spec.RowDelimiter) ? "\r\n" : spec.RowDelimiter;
        var q = spec.TextQualifier;
        var hasGlobalQualifier = !string.IsNullOrEmpty(q);

        var maxTokenLen = Math.Max(2, Math.Max(defaultColDelim.Length, Math.Max(rowDelim.Length, q.Length * 2)));
        for (var i = 0; i < spec.Columns.Count; i++)
        {
            if (spec.Columns[i].ColumnDelimiter.Length > maxTokenLen)
            {
                maxTokenLen = spec.Columns[i].ColumnDelimiter.Length;
            }
        }

        var scanner = new LookaheadCharScanner(reader);
        if (skipHeaders && spec.HeaderRowsToSkip > 0)
        {
            await SkipRawHeaderLinesAsync(scanner, spec.HeaderRowDelimiter, spec.HeaderRowsToSkip, ct).ConfigureAwait(false);
        }
        var fields = new List<string>();
        var sb = new StringBuilder();
        var inQuotes = false;
        var fieldStarted = false;

        while (true)
        {
            ct.ThrowIfCancellationRequested();
            var avail = await scanner.EnsureCharsAsync(maxTokenLen, ct).ConfigureAwait(false);
            if (avail == 0)
            {
                break;
            }

            var colIdx = fields.Count;
            var colSpec = colIdx < spec.Columns.Count ? spec.Columns[colIdx] : null;
            var isLastConfiguredCol = spec.Columns.Count > 0 && colIdx == spec.Columns.Count - 1;
            var isPastConfiguredCols = spec.Columns.Count > 0 && colIdx >= spec.Columns.Count;
            var colDelim = (colSpec is not null && !string.IsNullOrEmpty(colSpec.ColumnDelimiter))
                ? colSpec.ColumnDelimiter
                : defaultColDelim;
            var lastColUsesRowDelim = isLastConfiguredCol
                && (string.IsNullOrEmpty(colSpec?.ColumnDelimiter)
                    || IsSameRowDelimiter(colSpec!.ColumnDelimiter, rowDelim));
            var colQualified = hasGlobalQualifier && (colSpec?.TextQualified ?? true);

            if (colQualified && inQuotes)
            {
                if (scanner.MatchesAt(0, q))
                {
                    if (scanner.MatchesAt(q.Length, q))
                    {
                        sb.Append(q);
                        scanner.Advance(q.Length * 2);
                        continue;
                    }
                    inQuotes = false;
                    scanner.Advance(q.Length);
                    continue;
                }
                sb.Append(scanner.ReadChar());
                continue;
            }

            if (colQualified && !fieldStarted && sb.Length == 0 && scanner.MatchesAt(0, q))
            {
                inQuotes = true;
                fieldStarted = true;
                scanner.Advance(q.Length);
                continue;
            }

            if (!isLastConfiguredCol && !isPastConfiguredCols && scanner.MatchesAt(0, colDelim))
            {
                fields.Add(sb.ToString());
                sb.Clear();
                fieldStarted = false;
                scanner.Advance(colDelim.Length);
                continue;
            }

            if (scanner.MatchesRowDelimiter(rowDelim, out var rowDelimLen))
            {
                fields.Add(sb.ToString());
                sb.Clear();
                fieldStarted = false;
                yield return [.. fields];
                fields.Clear();
                scanner.Advance(rowDelimLen);
                continue;
            }

            // P1-54: Only split on column delimiter at the last configured column when its configured delimiter
            // does NOT match the row delimiter (otherwise unquoted commas inside the last column belong to that column).
            if (isLastConfiguredCol && !lastColUsesRowDelim && scanner.MatchesAt(0, colDelim))
            {
                fields.Add(sb.ToString());
                sb.Clear();
                fieldStarted = false;
                scanner.Advance(colDelim.Length);
                continue;
            }

            // If there are extra columns already past the configured spec columns, continue splitting on defaultColDelim.
            if (isPastConfiguredCols && !IsSameRowDelimiter(defaultColDelim, rowDelim) && scanner.MatchesAt(0, defaultColDelim))
            {
                fields.Add(sb.ToString());
                sb.Clear();
                fieldStarted = false;
                scanner.Advance(defaultColDelim.Length);
                continue;
            }

            fieldStarted = true;
            sb.Append(scanner.ReadChar());
        }

        if (sb.Length > 0 || fields.Count > 0 || fieldStarted)
        {
            fields.Add(sb.ToString());
            yield return [.. fields];
        }
    }

    private static bool IsSameRowDelimiter(string candidate, string rowDelim)
    {
        if (string.Equals(candidate, rowDelim, StringComparison.Ordinal)) return true;
        return (candidate is "\r\n" or "\n" or "\r") && (rowDelim is "\r\n" or "\n" or "\r");
    }

    private sealed class LookaheadCharScanner
    {
        private readonly TextReader _reader;
        private char[] _buf = new char[16_384];
        private int _pos;
        private int _end;
        private bool _eof;

        public LookaheadCharScanner(TextReader reader) => _reader = reader;

        public async ValueTask<int> EnsureCharsAsync(int needed, CancellationToken ct)
        {
            var available = _end - _pos;
            if (available >= needed || _eof) return available;

            if (_pos > 0)
            {
                if (available > 0)
                {
                    Buffer.BlockCopy(_buf, _pos * sizeof(char), _buf, 0, available * sizeof(char));
                }
                _pos = 0;
                _end = available;
            }

            if (_buf.Length < needed)
            {
                Array.Resize(ref _buf, Math.Max(_buf.Length * 2, needed + 1024));
            }

            while (_end - _pos < needed && !_eof)
            {
                var read = await _reader.ReadAsync(_buf.AsMemory(_end, _buf.Length - _end), ct).ConfigureAwait(false);
                if (read == 0)
                {
                    _eof = true;
                    break;
                }
                _end += read;
            }

            return _end - _pos;
        }

        public char Peek(int offset) => _buf[_pos + offset];

        public char ReadChar() => _buf[_pos++];

        public string ReadString(int count)
        {
            var s = new string(_buf, _pos, count);
            _pos += count;
            return s;
        }

        public void Advance(int count) => _pos += count;

        public bool MatchesAt(int offset, string token) =>
            token.Length > 0
            && _pos + offset + token.Length <= _end
            && _buf.AsSpan(_pos + offset, token.Length).Equals(token.AsSpan(), StringComparison.Ordinal);

        public bool MatchesRowDelimiter(string configuredDelim, out int matchedLength)
        {
            if (MatchesAt(0, configuredDelim))
            {
                matchedLength = configuredDelim.Length;
                return true;
            }
            if (configuredDelim is "\r\n" or "\n")
            {
                var avail = _end - _pos;
                if (avail >= 2 && _buf[_pos] == '\r' && _buf[_pos + 1] == '\n')
                {
                    matchedLength = 2;
                    return true;
                }
                if (avail >= 1 && _buf[_pos] == '\n')
                {
                    matchedLength = 1;
                    return true;
                }
            }
            matchedLength = 0;
            return false;
        }
    }
}
