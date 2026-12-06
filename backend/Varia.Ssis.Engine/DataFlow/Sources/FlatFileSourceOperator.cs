using System.Text;

namespace Varia.Ssis.Engine.DataFlow.Sources;

/// <summary>
/// Cross-platform Flat File Source operator supporting delimited, fixed-width, and ragged-right formats,
/// text qualifiers with doubled-quote escaping, legacy code pages (Windows-1252, UTF-8, Shift-JIS, etc.
/// via <see cref="Varia.Ssis.Core.Expressions.SsisCodePages"/>, failing closed on unknown code pages),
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

        var content = await File.ReadAllTextAsync(filePath, spec.Encoding, cancellationToken).ConfigureAwait(false);
        var records = ParseRecords(content, spec);

        var startIdx = spec.HeaderRowsToSkip + (spec.ColumnNamesInFirstDataRow ? 1 : 0);
        var batchCapacity = context.ComputeBatchCapacity(outSchema);
        var batch = new PipelineBatch(outSchema, batchCapacity);
        PipelineBatch? errorBatch = errorOut is not null ? new PipelineBatch(errSchema, Math.Min(batchCapacity, 2_048)) : null;

        long totalRows = 0;

        for (var rIdx = startIdx; rIdx < records.Count; rIdx++)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var rawFields = records[rIdx];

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
                else if (errorBatch.Columns.Length > 0 && !errorBatch.Schema[0].IsErrorMetaColumn)
                {
                    errorBatch.Columns[0].SetValueDirect(errRow, rawLine);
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

    internal static List<string[]> ParseRecords(string content, FlatFileFormatSpec spec)
    {
        if (string.IsNullOrEmpty(content)) return [];

        return spec.Format switch
        {
            FlatFileFormatKind.FixedWidth => ParseFixedWidth(content, spec),
            FlatFileFormatKind.RaggedRight => ParseRaggedRight(content, spec),
            _ => ParseDelimited(content, spec),
        };
    }

    private static List<string[]> ParseFixedWidth(string content, FlatFileFormatSpec spec)
    {
        var results = new List<string[]>();
        var totalWidth = spec.Columns.Sum(c => Math.Max(0, c.MaximumWidth));
        if (totalWidth <= 0) return results;

        var pos = 0;
        while (pos < content.Length)
        {
            // Support optional line breaks between fixed-width records if present.
            if (content[pos] is '\r' or '\n')
            {
                pos++;
                continue;
            }

            var fields = new string[spec.Columns.Count];
            for (var c = 0; c < spec.Columns.Count; c++)
            {
                var width = Math.Max(0, spec.Columns[c].MaximumWidth);
                var avail = Math.Min(width, content.Length - pos);
                fields[c] = avail > 0 ? content.Substring(pos, avail) : string.Empty;
                pos += avail;
            }
            results.Add(fields);
        }
        return results;
    }

    private static List<string[]> ParseRaggedRight(string content, FlatFileFormatSpec spec)
    {
        var results = new List<string[]>();
        var lines = SplitLines(content, spec.RowDelimiter);
        foreach (var line in lines)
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
            results.Add(fields);
        }
        return results;
    }

    private static List<string[]> ParseDelimited(string content, FlatFileFormatSpec spec)
    {
        var results = new List<string[]>();
        var colDelim = string.IsNullOrEmpty(spec.ColumnDelimiter) ? "," : spec.ColumnDelimiter;
        var rowDelim = string.IsNullOrEmpty(spec.RowDelimiter) ? "\r\n" : spec.RowDelimiter;
        var q = spec.TextQualifier;
        var hasQualifier = !string.IsNullOrEmpty(q);

        var fields = new List<string>();
        var sb = new StringBuilder();
        var inQuotes = false;
        var pos = 0;
        var len = content.Length;

        while (pos < len)
        {
            if (hasQualifier && inQuotes)
            {
                if (MatchesAt(content, pos, q))
                {
                    // Escaped doubled qualifier inside quoted field (e.g. "" -> ")
                    if (MatchesAt(content, pos + q.Length, q))
                    {
                        sb.Append(q);
                        pos += q.Length * 2;
                        continue;
                    }
                    inQuotes = false;
                    pos += q.Length;
                    continue;
                }
                sb.Append(content[pos++]);
                continue;
            }

            if (hasQualifier && sb.Length == 0 && MatchesAt(content, pos, q))
            {
                inQuotes = true;
                pos += q.Length;
                continue;
            }

            if (MatchesAt(content, pos, colDelim))
            {
                fields.Add(sb.ToString());
                sb.Clear();
                pos += colDelim.Length;
                continue;
            }

            if (MatchesRowDelimiter(content, pos, rowDelim, out var rowDelimLen))
            {
                fields.Add(sb.ToString());
                sb.Clear();
                results.Add([.. fields]);
                fields.Clear();
                pos += rowDelimLen;
                continue;
            }

            sb.Append(content[pos++]);
        }

        if (sb.Length > 0 || fields.Count > 0)
        {
            fields.Add(sb.ToString());
            results.Add([.. fields]);
        }

        return results;
    }

    private static List<string> SplitLines(string content, string rowDelim)
    {
        var lines = new List<string>();
        var start = 0;
        var pos = 0;
        while (pos < content.Length)
        {
            if (MatchesRowDelimiter(content, pos, rowDelim, out var delimLen))
            {
                lines.Add(content[start..pos]);
                pos += delimLen;
                start = pos;
            }
            else
            {
                pos++;
            }
        }
        if (start < content.Length)
        {
            lines.Add(content[start..]);
        }
        return lines;
    }

    private static bool MatchesRowDelimiter(string text, int pos, string configuredDelim, out int matchedLength)
    {
        if (MatchesAt(text, pos, configuredDelim))
        {
            matchedLength = configuredDelim.Length;
            return true;
        }
        // Gracefully accept LF on POSIX or CRLF on Windows when configured delimiter is CRLF/LF.
        if (configuredDelim is "\r\n" or "\n")
        {
            if (text[pos] == '\r' && pos + 1 < text.Length && text[pos + 1] == '\n')
            {
                matchedLength = 2;
                return true;
            }
            if (text[pos] == '\n')
            {
                matchedLength = 1;
                return true;
            }
        }
        matchedLength = 0;
        return false;
    }

    private static bool MatchesAt(string text, int pos, string token) =>
        token.Length > 0
        && pos + token.Length <= text.Length
        && text.AsSpan(pos, token.Length).Equals(token.AsSpan(), StringComparison.Ordinal);
}
