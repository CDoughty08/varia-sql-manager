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

        // Avoid emitting UTF-8 BOM unless explicitly Unicode UTF-16 so byte-level Windows-1252/UTF-8 parity is exact.
        var encoding = spec.CodePage == 65001 ? new UTF8Encoding(encoderShouldEmitUTF8Identifier: false) : spec.Encoding;

        long totalRows = 0;
        await using var fs = new FileStream(filePath, fileMode, FileAccess.Write, FileShare.Read);
        await using var writer = new StreamWriter(fs, encoding);

        if (writeHeader)
        {
            if (!string.IsNullOrEmpty(headerText))
            {
                await writer.WriteAsync(headerText).ConfigureAwait(false);
                await writer.WriteAsync(spec.RowDelimiter).ConfigureAwait(false);
            }

            if (spec.ColumnNamesInFirstDataRow)
            {
                var headerLine = FormatHeaderLine(spec, mappings);
                await writer.WriteAsync(headerLine).ConfigureAwait(false);
                await writer.WriteAsync(spec.RowDelimiter).ConfigureAwait(false);
            }
        }

        await foreach (var batch in input.Reader.ReadAllAsync(cancellationToken).ConfigureAwait(false))
        {
            cancellationToken.ThrowIfCancellationRequested();
            for (var r = 0; r < batch.RowCount; r++)
            {
                var line = FormatDataRow(spec, batch, r, mappings);
                await writer.WriteAsync(line).ConfigureAwait(false);
                if (spec.Format != FlatFileFormatKind.FixedWidth || !string.IsNullOrEmpty(spec.RowDelimiter))
                {
                    await writer.WriteAsync(spec.RowDelimiter).ConfigureAwait(false);
                }
                totalRows++;
            }
        }

        await writer.FlushAsync(cancellationToken).ConfigureAwait(false);
        return totalRows;
    }

    private static string FormatHeaderLine(
        FlatFileFormatSpec spec,
        IReadOnlyList<(string SourceColumn, string DestinationColumn, int InputOrdinal)> mappings)
    {
        var sb = new StringBuilder();
        for (var i = 0; i < mappings.Count; i++)
        {
            var colSpec = i < spec.Columns.Count ? spec.Columns[i] : null;
            var colName = colSpec is not null ? colSpec.Name : mappings[i].DestinationColumn;
            var isLast = i == mappings.Count - 1;
            if (spec.Format == FlatFileFormatKind.Delimited)
            {
                if (i > 0)
                {
                    var prevDelim = (i - 1 < spec.Columns.Count && !string.IsNullOrEmpty(spec.Columns[i - 1].ColumnDelimiter))
                        ? spec.Columns[i - 1].ColumnDelimiter
                        : spec.ColumnDelimiter;
                    sb.Append(prevDelim);
                }
                var effectiveDelim = (!isLast && colSpec is not null && !string.IsNullOrEmpty(colSpec.ColumnDelimiter))
                    ? colSpec.ColumnDelimiter
                    : spec.ColumnDelimiter;
                var qualify = colSpec?.TextQualified ?? !string.IsNullOrEmpty(spec.TextQualifier);
                sb.Append(ApplyQualifier(colName, qualify ? spec.TextQualifier : string.Empty, forceQualify: false, effectiveDelim, spec.RowDelimiter));
            }
            else if (spec.Format == FlatFileFormatKind.FixedWidth || (spec.Format == FlatFileFormatKind.RaggedRight && i < mappings.Count - 1))
            {
                var width = i < spec.Columns.Count && spec.Columns[i].MaximumWidth > 0 ? spec.Columns[i].MaximumWidth : Math.Max(colName.Length, 10);
                sb.Append(PadOrTrimFixed(colName, width));
            }
            else
            {
                sb.Append(colName);
            }
        }
        return sb.ToString();
    }

    private static string FormatDataRow(
        FlatFileFormatSpec spec,
        PipelineBatch batch,
        int row,
        IReadOnlyList<(string SourceColumn, string DestinationColumn, int InputOrdinal)> mappings)
    {
        var sb = new StringBuilder();
        for (var i = 0; i < mappings.Count; i++)
        {
            var ord = mappings[i].InputOrdinal;
            var formatted = (ord < 0 || ord >= batch.Columns.Length || batch.Columns[ord].IsNull(row))
                ? string.Empty
                : FormatCellForFlatFile(batch.Columns[ord].GetValueAsObject(row));

            var colSpec = i < spec.Columns.Count ? spec.Columns[i] : null;
            var isLast = i == mappings.Count - 1;

            if (spec.Format == FlatFileFormatKind.Delimited)
            {
                if (i > 0)
                {
                    var prevDelim = (i - 1 < spec.Columns.Count && !string.IsNullOrEmpty(spec.Columns[i - 1].ColumnDelimiter))
                        ? spec.Columns[i - 1].ColumnDelimiter
                        : spec.ColumnDelimiter;
                    sb.Append(prevDelim);
                }

                var effectiveDelim = (!isLast && colSpec is not null && !string.IsNullOrEmpty(colSpec.ColumnDelimiter))
                    ? colSpec.ColumnDelimiter
                    : spec.ColumnDelimiter;
                var qualify = colSpec?.TextQualified ?? !string.IsNullOrEmpty(spec.TextQualifier);
                sb.Append(ApplyQualifier(formatted, qualify ? spec.TextQualifier : string.Empty, forceQualify: false, effectiveDelim, spec.RowDelimiter));
            }
            else if (spec.Format == FlatFileFormatKind.FixedWidth || (spec.Format == FlatFileFormatKind.RaggedRight && !isLast))
            {
                var width = colSpec is not null && colSpec.MaximumWidth > 0 ? colSpec.MaximumWidth : Math.Max(formatted.Length, 1);
                sb.Append(PadOrTrimFixed(formatted, width));
            }
            else
            {
                sb.Append(formatted);
            }
        }
        return sb.ToString();
    }

    private static string ApplyQualifier(string value, string qualifier, bool forceQualify, string colDelim, string rowDelim)
    {
        if (string.IsNullOrEmpty(qualifier)) return value;
        var needsQuote = forceQualify
            || value.Contains(qualifier, StringComparison.Ordinal)
            || (!string.IsNullOrEmpty(colDelim) && value.Contains(colDelim, StringComparison.Ordinal))
            || value.Contains('\r')
            || value.Contains('\n')
            || (!string.IsNullOrEmpty(rowDelim) && value.Contains(rowDelim, StringComparison.Ordinal));
        if (!needsQuote) return value;
        return qualifier + value.Replace(qualifier, qualifier + qualifier, StringComparison.Ordinal) + qualifier;
    }

    private static string PadOrTrimFixed(string value, int width)
    {
        if (value.Length == width) return value;
        if (value.Length > width) return value[..width];
        return value.PadRight(width, ' ');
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
