using System.Diagnostics.CodeAnalysis;
using System.Globalization;
using System.Linq.Expressions;
using System.Text;
using System.Text.RegularExpressions;
using Panel.Sdk;

namespace Files;

internal sealed record TextFormat(char Separator, char? Quote, char Decimal, char? Thousands, FileEncoding Encoding, int Header, string? OtherLines, bool Adjust)
{
    /// <summary>Every setting that decides how the lines are read. One that is a variable or C# has no value yet, and a guess
    /// would show rows that the run never makes.</summary>
    public static bool TryOf(Draft<ReadTextFile> now, [NotNullWhen(true)] out TextFormat? format, [NotNullWhen(false)] out string? missing)
    {
        string? without = null;
        TValue? Need<TValue>(Expression<Func<ReadTextFile, TValue>> setting)
        {
            if (!now.Known(setting, out var value)) without ??= ((MemberExpression)setting.Body).Member.Name;
            return value;
        }
        var (separator, quote, mark) = (Need(s => s.Separator), Need(s => s.Quote), Need(s => s.DecimalMark));
        var (thousands, encoding, header, count) = (Need(s => s.ThousandsMark), Need(s => s.Encoding), Need(s => s.Header), Need(s => s.WrongCount));
        if (now.Written(s => s.OtherLines) is not null) without ??= nameof(ReadTextFile.OtherLines);
        now.Known(s => s.OtherLines, out var other);
        missing = without;
        format = without is not null ? null : new(
            separator switch { Files.Separator.Comma => ',', Files.Separator.Tab => '\t', Files.Separator.Pipe => '|', _ => ';' },
            quote switch { Files.Quote.Single => '\'', Files.Quote.None => null, _ => '"' },
            mark == DecimalMark.Point ? '.' : ',',
            thousands switch { ThousandsMark.Point => '.', ThousandsMark.Comma => ',', ThousandsMark.Space => ' ', _ => null },
            encoding, header, other, count == WrongCount.Adjust);
        return format is not null;
    }
}

/// <summary>Turns lines into rows, and says for every line that gives none why. The real reader is not written yet.</summary>
internal sealed class TextRows(TextFormat format, FirstLines file)
{
    private readonly record struct Cell(string Text, bool Quoted);
    private readonly Encoding encoding = EncodingOf(format.Encoding);

    public static bool Same(string one, string other) => string.Equals(one, other, StringComparison.OrdinalIgnoreCase);

    /// <summary>The names in the last header line.</summary>
    public IReadOnlyList<string> Names()
    {
        if (file.Lines.Count < format.Header) throw new InvalidOperationException($"The file has only {file.Lines.Count} lines, and {format.Header} are header lines.");
        if (!TryDecode(file.Lines[format.Header - 1], out var line, out var wrong)) throw new InvalidOperationException($"The header cannot be read. {wrong}");
        if (Split([line], out var cells) is { } error) throw new InvalidOperationException($"The header cannot be read. {error}");
        var names = cells.Select(cell => cell.Text.Trim()).ToList();
        if (names.FirstOrDefault(name => names.Count(other => Same(name, other)) > 1) is { } twice) throw new InvalidOperationException($"The header has the name \"{twice}\" twice.");
        return names;
    }

    public Sample Sample(IReadOnlyList<RowColumn> columns)
    {
        var names = format.Header > 0 ? Names() : null;
        if (format.Thousands == format.Decimal) throw new InvalidOperationException("The decimal mark and the thousands mark are the same sign.");
        // Without a list of columns, the values are shown as text under the names that the file has.
        var typed = columns.Count > 0;
        var at = new List<int>();
        if (typed && names is not null)
        {
            at.AddRange(columns.Select(column => Array.FindIndex([.. names], name => Same(name, column.Name))));
            if (at.IndexOf(-1) is >= 0 and var lost) throw new InvalidOperationException($"The header of the file has no column {columns[lost].Name}.");
        }
        else at.AddRange(Enumerable.Range(0, typed ? columns.Count : names?.Count ?? 0));
        foreach (var column in columns) if (!IsKnown(column)) throw new InvalidOperationException($"{column.Name} has the type {column.Type}, which this step does not know, or has no format.");

        var lines = new List<SampleLine>();
        var count = names?.Count ?? (typed ? columns.Count : 0);
        var footer = FooterStart();
        for (var index = 0; index < file.Lines.Count;)
        {
            var number = index + 1;
            var fits = TryDecode(file.Lines[index], out var raw, out var wrong);
            if (index < format.Header) { lines.Add(new(number, raw, Skipped: index == format.Header - 1 ? "header" : "above the header")); index++; continue; }
            // Nobody knows here whether a row follows after the sample.
            if (index >= footer && IsOther(raw)) { lines.Add(new(number, raw, Skipped: file.More ? "not a row, unless rows follow" : "not a row")); index++; continue; }
            if (!fits) { lines.Add(new(number, raw, Error: wrong)); index++; continue; }

            // A row may go on in the next line while a quote is open. After a mistake, reading goes on at the line after the one where the row began.
            var parts = new List<string> { raw };
            var error = Split(parts, out var cells);
            for (var next = index + 1; error == OpenQuote && next < file.Lines.Count && TryDecode(file.Lines[next], out var more, out _); next++)
            {
                parts.Add(more);
                error = Split(parts, out cells);
            }
            if (error == OpenQuote && file.More && index + parts.Count == file.Lines.Count) error = "A quote is still open where the sample ends.";
            if (error is not null) { lines.Add(new(number, raw, Error: error)); index++; continue; }
            index += parts.Count;
            raw = string.Join('\n', parts);
            if (count == 0) { count = cells.Count; at.AddRange(Enumerable.Range(0, count)); }
            if (cells.Count != count && !format.Adjust) { lines.Add(new(number, raw, Error: $"The line has {cells.Count} values, and {count} are expected.")); continue; }

            var values = new List<string?>();
            for (var column = 0; column < at.Count && error is null; column++)
            {
                var cell = at[column] < cells.Count ? cells[at[column]] : default;
                // Nothing between two separators is null, and "" is empty text.
                if (cell.Text is null or "" && !cell.Quoted) { values.Add(null); continue; }
                error = typed ? Convert(columns[column], cell.Text!, out var value) : Take(cell.Text!, out value);
                values.Add(value);
            }
            lines.Add(error is null ? new(number, raw, values) : new(number, raw, Error: error));
        }

        var unlisted = typed && names is not null ? names.Where(name => !columns.Any(column => Same(column.Name, name))).ToList() : [];
        string[] notes = [file.More ? $"Only the first {file.Lines.Count} lines are read here." : "", unlisted.Count > 0 ? $"Not in the list of columns: {string.Join(", ", unlisted)}." : "", typed ? "" : "All values are text until the columns are listed."];
        return new([.. typed ? columns.Select(column => column.Name) : names ?? Enumerable.Range(1, count).Select(place => $"Column {place}")], lines, string.Join(' ', notes.Where(note => note != "")));
    }

    private bool IsOther(string line) => format.OtherLines is { Length: > 0 } other && line.StartsWith(other, StringComparison.Ordinal);

    /// <summary>Where the lines after the last row begin. Such a line in the middle of the file is a row like any other, so it is
    /// never left out without a word. Empty lines at the end change nothing.</summary>
    private int FooterStart()
    {
        var start = file.Lines.Count;
        for (var index = start - 1; index >= format.Header; index--)
        {
            TryDecode(file.Lines[index], out var line, out _);
            if (IsOther(line)) start = index;
            else if (line.Length > 0) break;
        }
        return start;
    }

    private const string OpenQuote = "A quote is opened and never closed.";

    /// <summary>The values of one row, or what is wrong with it.</summary>
    private string? Split(List<string> lines, out List<Cell> cells)
    {
        cells = [];
        var text = string.Join('\n', lines);
        for (var index = 0; ; index++)
        {
            if (format.Quote is { } quote && index < text.Length && text[index] == quote)
            {
                var value = new StringBuilder();
                for (index++; ; index++)
                {
                    if (index >= text.Length) return OpenQuote;
                    if (text[index] != quote) value.Append(text[index]);
                    else if (index + 1 < text.Length && text[index + 1] == quote) { value.Append(quote); index++; }
                    else break;
                }
                index++;
                if (index < text.Length && text[index] != format.Separator) return $"A quote stands inside the text of value {cells.Count + 1}.";
                cells.Add(new(value.ToString(), true));
            }
            else
            {
                var end = text.IndexOf(format.Separator, index);
                cells.Add(new(text[index..(end < 0 ? text.Length : end)], false));
                index = end < 0 ? text.Length : end;
            }
            if (index >= text.Length) return null;
        }
    }

    private static readonly Regex DecimalType = new(@"^decimal\((\d{1,2}),(\d{1,2})\)$", RegexOptions.CultureInvariant);
    private static bool IsKnown(RowColumn column) => column.Type switch
    {
        "text" or "int" or "bigint" => true,
        "date" or "datetime" => !string.IsNullOrWhiteSpace(column.Format),
        _ => DecimalType.Match(column.Type) is { Success: true } match && Digits(match) is var (all, after) && all is >= 1 and <= 38 && after <= all
    };
    private static (int All, int After) Digits(Match match) => (int.Parse(match.Groups[1].Value, CultureInfo.InvariantCulture), int.Parse(match.Groups[2].Value, CultureInfo.InvariantCulture));

    private static string? Take(string text, out string? value) { value = text; return null; }

    private string? Convert(RowColumn column, string text, out string? value)
    {
        value = text;
        string Refuse(string why) => $"{column.Name}: \"{text}\" {why}";
        switch (column.Type)
        {
            case "text": return null;
            case "date":
                if (!DateOnly.TryParseExact(text, column.Format, CultureInfo.InvariantCulture, DateTimeStyles.None, out var date)) return Refuse($"is not a date like {column.Format}.");
                value = date.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
                return null;
            case "datetime":
                if (!DateTime.TryParseExact(text, column.Format, CultureInfo.InvariantCulture, DateTimeStyles.None, out var time)) return Refuse($"is not a time like {column.Format}.");
                value = time.ToString("yyyy-MM-dd HH:mm:ss.FFFFFFF", CultureInfo.InvariantCulture);
                return null;
        }
        var decimals = DecimalType.Match(column.Type);
        // A mark between groups of three digits, only where the setting names one.
        var whole = format.Thousands is { } mark ? $@"(?:\d+|\d{{1,3}}(?:{Regex.Escape(mark.ToString())}\d{{3}})+)" : @"\d+";
        var number = Regex.Match(text, $@"^(-?)({whole})(?:{Regex.Escape(format.Decimal.ToString())}(\d+))?$", RegexOptions.CultureInvariant);
        if (!number.Success || !decimals.Success && number.Groups[3].Success) return Refuse(decimals.Success ? "is not a number." : "is not a whole number.");
        var digits = format.Thousands is { } between ? number.Groups[2].Value.Replace(between.ToString(), "") : number.Groups[2].Value;
        digits = digits.TrimStart('0') is { Length: > 0 } rest ? rest : "0";
        if (decimals.Success)
        {
            var (all, after) = Digits(decimals);
            if (number.Groups[3].Length > after) return Refuse($"has more than {after} decimals.");
            if (digits != "0" && digits.Length > all - after) return Refuse($"does not fit in {column.Type}.");
            value = number.Groups[1].Value + digits + (after > 0 ? "." + number.Groups[3].Value.PadRight(after, '0') : "");
            return null;
        }
        value = number.Groups[1].Value + digits;
        return column.Type == "int" ? int.TryParse(value, CultureInfo.InvariantCulture, out _) ? null : Refuse("does not fit in int.") : long.TryParse(value, CultureInfo.InvariantCulture, out _) ? null : Refuse("does not fit in bigint.");
    }

    private static Encoding EncodingOf(FileEncoding name)
    {
        Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
        return Encoding.GetEncoding(name switch { FileEncoding.Windows1252 => 1252, FileEncoding.CodePage865 => 865, _ => 65001 }, EncoderFallback.ExceptionFallback, DecoderFallback.ExceptionFallback);
    }

    /// <summary>False if some bytes do not fit the encoding. The text then has a mark in their place, to be looked at only.</summary>
    private bool TryDecode(byte[] bytes, out string text, out string wrong)
    {
        wrong = "";
        try { text = encoding.GetString(bytes); return true; }
        catch (DecoderFallbackException error)
        {
            text = Encoding.GetEncoding(encoding.CodePage).GetString(bytes);
            wrong = $"The bytes {string.Join(' ', error.BytesUnknown?.Select(item => item.ToString("X2", CultureInfo.InvariantCulture)) ?? [])} do not fit the encoding.";
            return false;
        }
    }
}
