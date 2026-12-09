using System.Globalization;
using System.Text;

namespace Varia.Ssis.Engine.DataFlow.Destinations;

/// <summary>
/// Cross-platform Flat File Destination operator supporting codepage-aware encoding (Windows-1252, UTF-8,
/// Shift-JIS, etc. failing closed on unknown code pages), delimited / fixed-width / ragged-right formats,
/// text qualifiers with doubled-quote escaping, custom header text, column-name header row, and overwrite/append modes.
/// </summary>
public sealed class FlatFileDestinationOperator : IPipelineOperator
{
    public async Task<long> ExecuteAsync(PipelineOperatorContext context, CancellationToken cancellationToken)
    {
        var input = context.GetPrimaryInput();
        if (input is null) return 0;

        var resolvedConn = context.ResolveComponentConnection("FlatFileConnection");
        var filePath = context.ResolveFilePath(resolvedConn);
        var spec = FlatFileFormatParser.Parse(resolvedConn, input.Schema);

        var overwrite = context.GetBoolProperty("Overwrite", true);
        var headerText = context.GetProperty("Header");
        var escapeQualifier = context.GetBoolProperty("EscapeQualifier", true);

        var dir = Path.GetDirectoryName(filePath);
        if (!string.IsNullOrEmpty(dir) && !Directory.Exists(dir))
        {
            Directory.CreateDirectory(dir);
        }

        // Resolve column order from component input columns -> FlatFileColumns or input schema.
        var inputDef = context.Component.Inputs.FirstOrDefault();
        var mappings = OleDbDestinationOperator.BuildExplicitColumnMappings(inputDef, input.Schema);

        var fileMode = overwrite ? FileMode.Create : FileMode.Append;
        var writeHeader = overwrite || !File.Exists(filePath) || new FileInfo(filePath).Length == 0;

        // Preserve UTF-16LE when Unicode=True even if CodePage is 65001; only strip UTF-8 BOM for non-Unicode CP 65001.
        var encoding = !spec.Unicode && spec.CodePage == 65001
            ? new UTF8Encoding(encoderShouldEmitUTF8Identifier: false)
            : spec.Encoding;

        long totalRows = 0;
        await using var fs = new FileStream(filePath, fileMode, FileAccess.Write, FileShare.Read, bufferSize: 65_536, useAsync: true);
        await using var writer = new StreamWriter(fs, encoding, bufferSize: 65_536);

        var rowBuf = new StringBuilder(16_384);
        const int FlushCharThreshold = 16_384;

        if (writeHeader)
        {
            if (!string.IsNullOrEmpty(headerText))
            {
                rowBuf.Append(headerText);
                rowBuf.Append(spec.HeaderRowDelimiter);
            }

            if (spec.ColumnNamesInFirstDataRow)
            {
                AppendHeaderLine(rowBuf, spec, mappings, escapeQualifier);
                if (spec.Format != FlatFileFormatKind.FixedWidth)
                {
                    rowBuf.Append(spec.RowDelimiter);
                }
                else
                {
                    rowBuf.Append(spec.HeaderRowDelimiter);
                }
            }

            if (rowBuf.Length > 0)
            {
                await writer.WriteAsync(rowBuf, cancellationToken).ConfigureAwait(false);
                rowBuf.Clear();
            }
        }

        // Precompute per-column delimiter, qualifier, and fixed-width settings once outside the row loop.
        var colCount = mappings.Count;
        var colPrevDelim = new string[colCount];
        var colQualify = new bool[colCount];
        var colWidth = new int[colCount];
        var colOrdinals = new int[colCount];
        var hasQualifier = !string.IsNullOrEmpty(spec.TextQualifier);
        for (var i = 0; i < colCount; i++)
        {
            colOrdinals[i] = mappings[i].InputOrdinal;
            var colSpec = i < spec.Columns.Count ? spec.Columns[i] : null;
            if (i > 0)
            {
                colPrevDelim[i] = (i - 1 < spec.Columns.Count && !string.IsNullOrEmpty(spec.Columns[i - 1].ColumnDelimiter))
                    ? spec.Columns[i - 1].ColumnDelimiter
                    : spec.ColumnDelimiter;
            }
            else
            {
                colPrevDelim[i] = string.Empty;
            }
            colQualify[i] = hasQualifier && (colSpec?.TextQualified ?? true);
            colWidth[i] = colSpec is not null && colSpec.MaximumWidth > 0 ? colSpec.MaximumWidth : 0;
        }

        var emitRowDelimiter = spec.Format != FlatFileFormatKind.FixedWidth && !string.IsNullOrEmpty(spec.RowDelimiter);

        await foreach (var batch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
        {
            cancellationToken.ThrowIfCancellationRequested();
            for (var r = 0; r < batch.RowCount; r++)
            {
                AppendDataRow(
                    rowBuf,
                    spec,
                    batch,
                    r,
                    colOrdinals,
                    colPrevDelim,
                    colQualify,
                    colWidth,
                    escapeQualifier);
                if (emitRowDelimiter)
                {
                    rowBuf.Append(spec.RowDelimiter);
                }
                totalRows++;

                if (rowBuf.Length >= FlushCharThreshold)
                {
                    await writer.WriteAsync(rowBuf, cancellationToken).ConfigureAwait(false);
                    rowBuf.Clear();
                }
            }
        }

        if (rowBuf.Length > 0)
        {
            await writer.WriteAsync(rowBuf, cancellationToken).ConfigureAwait(false);
            rowBuf.Clear();
        }

        await writer.FlushAsync(cancellationToken).ConfigureAwait(false);
        return totalRows;
    }

    private static void AppendHeaderLine(
        StringBuilder sb,
        FlatFileFormatSpec spec,
        IReadOnlyList<(string SourceColumn, string DestinationColumn, int InputOrdinal)> mappings,
        bool escapeQualifier)
    {
        for (var i = 0; i < mappings.Count; i++)
        {
            var colSpec = i < spec.Columns.Count ? spec.Columns[i] : null;
            var colName = colSpec is not null ? colSpec.Name : mappings[i].DestinationColumn;
            if (spec.Format == FlatFileFormatKind.Delimited)
            {
                if (i > 0)
                {
                    var prevDelim = (i - 1 < spec.Columns.Count && !string.IsNullOrEmpty(spec.Columns[i - 1].ColumnDelimiter))
                        ? spec.Columns[i - 1].ColumnDelimiter
                        : spec.ColumnDelimiter;
                    sb.Append(prevDelim);
                }
                var qualify = colSpec?.TextQualified ?? !string.IsNullOrEmpty(spec.TextQualifier);
                AppendQualified(sb, colName, qualify ? spec.TextQualifier : string.Empty, escapeQualifier);
            }
            else if (spec.Format == FlatFileFormatKind.FixedWidth || (spec.Format == FlatFileFormatKind.RaggedRight && i < mappings.Count - 1))
            {
                var width = i < spec.Columns.Count && spec.Columns[i].MaximumWidth > 0 ? spec.Columns[i].MaximumWidth : Math.Max(colName.Length, 10);
                AppendFixedWidth(sb, colName, width);
            }
            else
            {
                sb.Append(colName);
            }
        }
    }

    private static void AppendDataRow(
        StringBuilder sb,
        FlatFileFormatSpec spec,
        PipelineBatch batch,
        int row,
        int[] colOrdinals,
        string[] colPrevDelim,
        bool[] colQualify,
        int[] colWidth,
        bool escapeQualifier)
    {
        var count = colOrdinals.Length;
        for (var i = 0; i < count; i++)
        {
            var ord = colOrdinals[i];
            var isNull = ord < 0 || ord >= batch.Columns.Length || batch.Columns[ord].IsNull(row);
            var isLast = i == count - 1;

            if (spec.Format == FlatFileFormatKind.Delimited)
            {
                if (i > 0)
                {
                    sb.Append(colPrevDelim[i]);
                }

                if (colQualify[i])
                {
                    sb.Append(spec.TextQualifier);
                    if (!isNull)
                    {
                        AppendFormattedCell(sb, batch.Columns[ord], row, escapeQualifier ? spec.TextQualifier : null);
                    }
                    sb.Append(spec.TextQualifier);
                }
                else if (!isNull)
                {
                    AppendFormattedCell(sb, batch.Columns[ord], row, escapeQualifierToken: null);
                }
            }
            else if (spec.Format == FlatFileFormatKind.FixedWidth || (spec.Format == FlatFileFormatKind.RaggedRight && !isLast))
            {
                var startLen = sb.Length;
                if (!isNull)
                {
                    AppendFormattedCell(sb, batch.Columns[ord], row, escapeQualifierToken: null);
                }
                var written = sb.Length - startLen;
                var width = colWidth[i] > 0 ? colWidth[i] : Math.Max(written, 1);
                if (written > width)
                {
                    sb.Length = startLen + width;
                }
                else if (written < width)
                {
                    sb.Append(' ', width - written);
                }
            }
            else if (!isNull)
            {
                AppendFormattedCell(sb, batch.Columns[ord], row, escapeQualifierToken: null);
            }
        }
    }

    private static void AppendQualified(StringBuilder sb, string value, string qualifier, bool escapeQualifier)
    {
        if (string.IsNullOrEmpty(qualifier))
        {
            sb.Append(value);
            return;
        }
        sb.Append(qualifier);
        if (escapeQualifier && value.Contains(qualifier, StringComparison.Ordinal))
        {
            AppendEscaped(sb, value, qualifier);
        }
        else
        {
            sb.Append(value);
        }
        sb.Append(qualifier);
    }

    private static void AppendEscaped(StringBuilder sb, string value, string qualifier)
    {
        var start = 0;
        while (start < value.Length)
        {
            var idx = value.IndexOf(qualifier, start, StringComparison.Ordinal);
            if (idx < 0)
            {
                sb.Append(value, start, value.Length - start);
                break;
            }
            if (idx > start)
            {
                sb.Append(value, start, idx - start);
            }
            sb.Append(qualifier);
            sb.Append(qualifier);
            start = idx + qualifier.Length;
        }
    }

    private static void AppendFixedWidth(StringBuilder sb, string value, int width)
    {
        if (value.Length >= width)
        {
            sb.Append(value, 0, width);
            return;
        }
        sb.Append(value);
        sb.Append(' ', width - value.Length);
    }

    private static void AppendFormattedCell(StringBuilder sb, PipelineColumnBuffer col, int row, string? escapeQualifierToken)
    {
        var needsNonQuoteEscape = !string.IsNullOrEmpty(escapeQualifierToken)
            && escapeQualifierToken != "\""
            && escapeQualifierToken != "'";

        void AppendSpan(ReadOnlySpan<char> formatted)
        {
            if (needsNonQuoteEscape && formatted.Contains(escapeQualifierToken.AsSpan(), StringComparison.Ordinal))
            {
                AppendEscaped(sb, formatted.ToString(), escapeQualifierToken!);
            }
            else
            {
                sb.Append(formatted);
            }
        }

        Span<char> scratch = stackalloc char[64];
        switch (col.Column.DataType.Kind)
        {
            case Core.Expressions.SsisDataTypeKind.Str:
            case Core.Expressions.SsisDataTypeKind.Wstr:
            case Core.Expressions.SsisDataTypeKind.Text:
            case Core.Expressions.SsisDataTypeKind.NText:
            {
                var s = col.GetString(row);
                if (string.IsNullOrEmpty(s)) return;
                if (!string.IsNullOrEmpty(escapeQualifierToken) && s.Contains(escapeQualifierToken, StringComparison.Ordinal))
                {
                    AppendEscaped(sb, s, escapeQualifierToken);
                }
                else
                {
                    sb.Append(s);
                }
                return;
            }
            case Core.Expressions.SsisDataTypeKind.Bool:
                AppendSpan((col.GetBool(row) ? "True" : "False").AsSpan());
                return;
            case Core.Expressions.SsisDataTypeKind.I1:
                if (col.GetSByte(row).TryFormat(scratch, out var n1, default, CultureInfo.InvariantCulture)) AppendSpan(scratch[..n1]);
                return;
            case Core.Expressions.SsisDataTypeKind.I2:
                if (col.GetInt16(row).TryFormat(scratch, out var n2, default, CultureInfo.InvariantCulture)) AppendSpan(scratch[..n2]);
                return;
            case Core.Expressions.SsisDataTypeKind.I4:
                if (col.GetInt32(row).TryFormat(scratch, out var n4, default, CultureInfo.InvariantCulture)) AppendSpan(scratch[..n4]);
                return;
            case Core.Expressions.SsisDataTypeKind.I8:
                if (col.GetInt64(row).TryFormat(scratch, out var n8, default, CultureInfo.InvariantCulture)) AppendSpan(scratch[..n8]);
                return;
            case Core.Expressions.SsisDataTypeKind.UI1:
                if (col.GetByte(row).TryFormat(scratch, out var nu1, default, CultureInfo.InvariantCulture)) AppendSpan(scratch[..nu1]);
                return;
            case Core.Expressions.SsisDataTypeKind.UI2:
                if (col.GetUInt16(row).TryFormat(scratch, out var nu2, default, CultureInfo.InvariantCulture)) AppendSpan(scratch[..nu2]);
                return;
            case Core.Expressions.SsisDataTypeKind.UI4:
                if (col.GetUInt32(row).TryFormat(scratch, out var nu4, default, CultureInfo.InvariantCulture)) AppendSpan(scratch[..nu4]);
                return;
            case Core.Expressions.SsisDataTypeKind.UI8:
                if (col.GetUInt64(row).TryFormat(scratch, out var nu8, default, CultureInfo.InvariantCulture)) AppendSpan(scratch[..nu8]);
                return;
            case Core.Expressions.SsisDataTypeKind.R4:
                if (col.GetSingle(row).TryFormat(scratch, out var nr4, default, CultureInfo.InvariantCulture)) AppendSpan(scratch[..nr4]);
                return;
            case Core.Expressions.SsisDataTypeKind.R8:
                if (col.GetDouble(row).TryFormat(scratch, out var nr8, default, CultureInfo.InvariantCulture)) AppendSpan(scratch[..nr8]);
                return;
            case Core.Expressions.SsisDataTypeKind.Numeric:
            case Core.Expressions.SsisDataTypeKind.Decimal:
            case Core.Expressions.SsisDataTypeKind.Cy:
            {
                var sd = col.GetSqlDecimal(row);
                if (sd.IsNull) return;
                if (sd.Precision <= 28)
                {
                    if (sd.Value.TryFormat(scratch, out var ndec, default, CultureInfo.InvariantCulture)) AppendSpan(scratch[..ndec]);
                }
                else
                {
                    AppendSpan(sd.ToString().AsSpan());
                }
                return;
            }
            case Core.Expressions.SsisDataTypeKind.Date:
            case Core.Expressions.SsisDataTypeKind.DbDate:
            case Core.Expressions.SsisDataTypeKind.DbTimestamp:
            case Core.Expressions.SsisDataTypeKind.DbTimestamp2:
            case Core.Expressions.SsisDataTypeKind.FileTime:
            {
                var dt = col.GetDateTime(row);
                var fmt = dt.Ticks % TimeSpan.TicksPerSecond == 0 ? "yyyy-MM-dd HH:mm:ss" : "yyyy-MM-dd HH:mm:ss.fffffff";
                if (dt.TryFormat(scratch, out var ndt, fmt, CultureInfo.InvariantCulture)) AppendSpan(scratch[..ndt]);
                return;
            }
            case Core.Expressions.SsisDataTypeKind.DbTimestampOffset:
            {
                var dto = col.GetDateTimeOffset(row);
                if (dto.TryFormat(scratch, out var ndto, "yyyy-MM-dd HH:mm:ss.fffffff zzz", CultureInfo.InvariantCulture)) AppendSpan(scratch[..ndto]);
                return;
            }
            case Core.Expressions.SsisDataTypeKind.DbTime:
            case Core.Expressions.SsisDataTypeKind.DbTime2:
            {
                var ts = col.GetTimeSpan(row);
                if (ts.TryFormat(scratch, out var nts, "c", CultureInfo.InvariantCulture)) AppendSpan(scratch[..nts]);
                return;
            }
            case Core.Expressions.SsisDataTypeKind.Guid:
            {
                var g = col.GetGuid(row);
                if (g.TryFormat(scratch, out var ng, "B"))
                {
                    for (var j = 0; j < ng; j++) scratch[j] = char.ToUpperInvariant(scratch[j]);
                    AppendSpan(scratch[..ng]);
                }
                return;
            }
            case Core.Expressions.SsisDataTypeKind.Bytes:
            case Core.Expressions.SsisDataTypeKind.Image:
            {
                var ba = col.GetBytes(row);
                if (ba is { Length: > 0 }) AppendSpan(Convert.ToHexString(ba).AsSpan());
                return;
            }
            default:
            {
                var text = FormatCellForFlatFile(col.GetValueAsObject(row));
                if (!string.IsNullOrEmpty(escapeQualifierToken) && text.Contains(escapeQualifierToken, StringComparison.Ordinal))
                {
                    AppendEscaped(sb, text, escapeQualifierToken);
                }
                else
                {
                    sb.Append(text);
                }
                return;
            }
        }
    }

    private static string FormatCellForFlatFile(object? value) => value switch
    {
        null => string.Empty,
        string s => s,
        bool b => b ? "True" : "False",
        DateTime dt => dt.Ticks % TimeSpan.TicksPerSecond == 0
            ? dt.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture)
            : dt.ToString("yyyy-MM-dd HH:mm:ss.fffffff", CultureInfo.InvariantCulture),
        DateTimeOffset dto => dto.ToString("yyyy-MM-dd HH:mm:ss.fffffff zzz", CultureInfo.InvariantCulture),
        TimeSpan ts => ts.ToString("c", CultureInfo.InvariantCulture),
        Guid g => g.ToString("B").ToUpperInvariant(),
        byte[] ba => Convert.ToHexString(ba),
        IFormattable fmt => fmt.ToString(null, CultureInfo.InvariantCulture),
        _ => value.ToString() ?? string.Empty,
    };
}
