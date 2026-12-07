using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using Varia.Ssis.Engine.Connections;

namespace Varia.Ssis.Engine.DataFlow;

public enum FlatFileFormatKind
{
    Delimited = 0,
    FixedWidth = 1,
    RaggedRight = 2,
}

public sealed record FlatFileColumnSpec(
    string Name,
    string ColumnDelimiter,
    int MaximumWidth,
    bool TextQualified,
    bool IsFixedWidth);

public sealed record FlatFileFormatSpec(
    FlatFileFormatKind Format,
    Encoding Encoding,
    int CodePage,
    string TextQualifier,
    string RowDelimiter,
    string ColumnDelimiter,
    int HeaderRowsToSkip,
    bool ColumnNamesInFirstDataRow,
    IReadOnlyList<FlatFileColumnSpec> Columns,
    bool Unicode = false,
    string HeaderRowDelimiter = "\r\n");

/// <summary>
/// Parses SSIS <c>FLATFILE</c> connection manager XML metadata (format, code page, text qualifier,
/// header/row/column delimiters, fixed-width lengths) and decodes SSIS XML escape sequences
/// (<c>_x000D__x000A_</c>, <c>{CR}{LF}</c>, <c>{t}</c>, etc.).
/// </summary>
public static partial class FlatFileFormatParser
{
    [GeneratedRegex(@"_x([0-9A-Fa-f]{4})_")]
    private static partial Regex XmlHexEscapeRegex();

    public static FlatFileFormatSpec Parse(ResolvedSsisConnection resolved, PipelineSchema fallbackSchema)
    {
        var inner = resolved.RawObjectData?.Elements().FirstOrDefault(e =>
            e.Name.LocalName.Equals("ConnectionManager", StringComparison.OrdinalIgnoreCase));

        var formatRaw = GetAttr(inner, "Format") ?? "Delimited";
        var format = formatRaw.Trim().ToUpperInvariant() switch
        {
            "FIXEDWIDTH" => FlatFileFormatKind.FixedWidth,
            "RAGGEDRIGHT" => FlatFileFormatKind.RaggedRight,
            _ => FlatFileFormatKind.Delimited,
        };

        var unicode = ParseBool(GetAttr(inner, "Unicode"), false);
        var codePage = ParseInt(GetAttr(inner, "CodePage"), unicode ? 1200 : 1252);
        var encoding = unicode ? Encoding.Unicode : PipelineTypeConverter.ResolveEncodingFailClosed(codePage);

        var textQualifierRaw = GetAttr(inner, "TextQualifier") ?? string.Empty;
        var textQualifier = textQualifierRaw.Equals("<none>", StringComparison.OrdinalIgnoreCase)
            ? string.Empty
            : DecodeDelimiter(textQualifierRaw);

        var headerRowDelimiter = DecodeDelimiter(GetAttr(inner, "HeaderRowDelimiter") ?? "\r\n");
        var headerRowsToSkip = Math.Max(0, ParseInt(GetAttr(inner, "HeaderRowsToSkip"), 0));
        var colNamesInFirstRow = ParseBool(GetAttr(inner, "ColumnNamesInFirstDataRow"), false);

        var columns = new List<FlatFileColumnSpec>();
        var colsContainer = inner?.Elements().FirstOrDefault(e =>
            e.Name.LocalName.Equals("FlatFileColumns", StringComparison.OrdinalIgnoreCase));
        if (colsContainer is not null)
        {
            foreach (var colEl in colsContainer.Elements().Where(e =>
                e.Name.LocalName.Equals("FlatFileColumn", StringComparison.OrdinalIgnoreCase)))
            {
                var name = GetAttr(colEl, "ObjectName") ?? $"Column{columns.Count}";
                var colType = GetAttr(colEl, "ColumnType") ?? "Delimited";
                var delim = DecodeDelimiter(GetAttr(colEl, "ColumnDelimiter") ?? ",");
                var width = ParseInt(GetAttr(colEl, "MaximumWidth"), 0);
                if (width <= 0) width = ParseInt(GetAttr(colEl, "ColumnWidth"), 0);
                var qualified = ParseBool(GetAttr(colEl, "TextQualified"), !string.IsNullOrEmpty(textQualifier));
                columns.Add(new FlatFileColumnSpec(
                    Name: name,
                    ColumnDelimiter: delim,
                    MaximumWidth: width,
                    TextQualified: qualified,
                    IsFixedWidth: colType.Equals("FixedWidth", StringComparison.OrdinalIgnoreCase)));
            }
        }

        var defaultColDelim = ",";
        var rowDelim = headerRowDelimiter;
        if (columns.Count > 0)
        {
            if (columns.Count > 1 && !string.IsNullOrEmpty(columns[0].ColumnDelimiter))
            {
                defaultColDelim = columns[0].ColumnDelimiter;
            }
            var lastDelim = columns[^1].ColumnDelimiter;
            if (!string.IsNullOrEmpty(lastDelim))
            {
                rowDelim = lastDelim;
            }
        }
        else
        {
            // Synthesize column specs from fallback schema.
            for (var i = 0; i < fallbackSchema.Count; i++)
            {
                var isLast = i == fallbackSchema.Count - 1;
                columns.Add(new FlatFileColumnSpec(
                    Name: fallbackSchema[i].Name,
                    ColumnDelimiter: isLast ? rowDelim : defaultColDelim,
                    MaximumWidth: fallbackSchema[i].DataType.Length ?? 50,
                    TextQualified: !string.IsNullOrEmpty(textQualifier),
                    IsFixedWidth: format == FlatFileFormatKind.FixedWidth || (format == FlatFileFormatKind.RaggedRight && !isLast)));
            }
        }

        return new FlatFileFormatSpec(
            Format: format,
            Encoding: encoding,
            CodePage: codePage,
            TextQualifier: textQualifier,
            RowDelimiter: format == FlatFileFormatKind.FixedWidth ? string.Empty : (string.IsNullOrEmpty(rowDelim) ? "\r\n" : rowDelim),
            ColumnDelimiter: string.IsNullOrEmpty(defaultColDelim) ? "," : defaultColDelim,
            HeaderRowsToSkip: headerRowsToSkip,
            ColumnNamesInFirstDataRow: colNamesInFirstRow,
            Columns: columns,
            Unicode: unicode,
            HeaderRowDelimiter: string.IsNullOrEmpty(headerRowDelimiter) ? "\r\n" : headerRowDelimiter);
    }

    public static string DecodeDelimiter(string raw)
    {
        if (string.IsNullOrEmpty(raw)) return string.Empty;

        var decoded = XmlHexEscapeRegex().Replace(raw, match =>
        {
            var code = int.Parse(match.Groups[1].Value, NumberStyles.HexNumber, CultureInfo.InvariantCulture);
            return ((char)code).ToString();
        });

        decoded = decoded
            .Replace("{CR}{LF}", "\r\n", StringComparison.OrdinalIgnoreCase)
            .Replace("{CR}", "\r", StringComparison.OrdinalIgnoreCase)
            .Replace("{LF}", "\n", StringComparison.OrdinalIgnoreCase)
            .Replace("{t}", "\t", StringComparison.OrdinalIgnoreCase)
            .Replace("{; }", ";", StringComparison.OrdinalIgnoreCase)
            .Replace("{;}", ";", StringComparison.OrdinalIgnoreCase)
            .Replace("{,}", ",", StringComparison.OrdinalIgnoreCase)
            .Replace("{|}", "|", StringComparison.OrdinalIgnoreCase);

        return decoded;
    }

    private static string? GetAttr(XElement? el, string localName)
    {
        if (el is null) return null;
        foreach (var attr in el.Attributes())
        {
            if (attr.Name.LocalName.Equals(localName, StringComparison.OrdinalIgnoreCase))
            {
                return attr.Value;
            }
        }
        return null;
    }

    private static bool ParseBool(string? raw, bool defaultValue)
    {
        if (string.IsNullOrWhiteSpace(raw)) return defaultValue;
        if (bool.TryParse(raw.Trim(), out var b)) return b;
        if (raw.Trim() is "1" or "-1") return true;
        if (raw.Trim() == "0") return false;
        return defaultValue;
    }

    private static int ParseInt(string? raw, int defaultValue) =>
        int.TryParse(raw?.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var parsed)
            ? parsed
            : defaultValue;
}
