using System.Runtime.CompilerServices;
using System.Text;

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
