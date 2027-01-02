using System.Globalization;

namespace Varia.Ssis.Core.Expressions;

/// <summary>SSIS expression casts differ from diagnostic display and the invariant text used to persist variables.</summary>
internal static class SsisExpressionConversion
{
    private static readonly CultureInfo Invariant = CultureInfo.InvariantCulture;
    private static readonly DateTime AutomationEpoch = new(1899, 12, 30);

    public static string ToText(SsisValue source, CultureInfo culture)
    {
        var scale = source.DataType.Scale ?? 7;
        return source.RawValue switch
        {
            float f => FormatFloat(f, 8),
            double d => FormatFloat(d, 17),
            DateTime dt when source.DataType.Kind == SsisDataTypeKind.Date => AutomationText(dt, culture),
            DateTime dt when source.DataType.Kind == SsisDataTypeKind.FileTime =>
                dt.ToString(dt.Millisecond == 0 ? "yyyyy-MM-dd HH:mm:ss" : "yyyyy-MM-dd HH:mm:ss.fff", Invariant),
            DateTime dt when source.DataType.Kind == SsisDataTypeKind.DbTimestamp =>
                dt.ToString(dt.Ticks % TimeSpan.TicksPerSecond == 0 ? "yyyy-MM-dd HH:mm:ss" : "yyyy-MM-dd HH:mm:ss.fffffff'00'", Invariant),
            DateTime dt when source.DataType.Kind == SsisDataTypeKind.DbTimestamp2 =>
                dt.ToString("yyyy-MM-dd HH:mm:ss" + Fraction(scale), Invariant),
            DateTimeOffset dto => dto.ToString("yyyy-MM-dd HH:mm:ss" + Fraction(scale) + " zzz", Invariant),
            TimeSpan ts when source.DataType.Kind == SsisDataTypeKind.DbTime2 =>
                AutomationEpoch.Add(ts).ToString("HH:mm:ss" + Fraction(scale), Invariant),
            byte[] bytes => Convert.ToHexString(bytes),
            _ => source.FormatDisplay()
        };
    }

    private static string Fraction(int scale) => scale == 0 ? "" : "." + new string('f', Math.Clamp(scale, 0, 7));

    // SSIS prints up to 8 or 17 significant digits, switching to exponent notation
    // when the integer part fills that width or the fractional places exceed it.
    internal static string FormatFloat(double number, int precision)
    {
        if (number == 0) return "0";
        if (!double.IsFinite(number)) throw new OverflowException();
        var sign = number < 0 ? "-" : "";
        var text = Math.Abs(number).ToString("E" + (precision - 1), Invariant);
        var index = text.IndexOf('E');
        var exponent = int.Parse(text.AsSpan(index + 1), Invariant);
        var significand = text[..index].TrimEnd('0').TrimEnd('.');
        var digits = significand.Replace(".", "");
        var point = exponent + 1;
        if (point >= precision || digits.Length - point > precision)
            return sign + significand + "E" + (exponent < 0 ? "" : "+") + exponent.ToString(Invariant);
        if (point <= 0) return sign + "0." + new string('0', -point) + digits;
        return sign + (point < digits.Length ? digits.Insert(point, ".") : digits.PadRight(point, '0'));
    }

    public static DateTime AutomationSeconds(DateTime value, bool display = false)
    {
        // Converting OLE Automation time to a timestamp saturates at the last
        // second of its day. Formatting the DATE directly can carry into tomorrow.
        var whole = value.AddTicks(-(value.Ticks % TimeSpan.TicksPerSecond));
        return value.Millisecond > 500 && (display || whole.TimeOfDay.TotalSeconds < 86399)
            ? whole.AddSeconds(1) : whole;
    }

    private static string AutomationText(DateTime value, CultureInfo culture)
    {
        var date = AutomationSeconds(value, display: true);
        var pattern = date.Date == AutomationEpoch ? "T" : date.TimeOfDay == TimeSpan.Zero ? "d" : "G";
        return date.ToString(pattern, culture).Replace('\u202f', ' ').Replace('\u00a0', ' ');
    }

    // An offset in a string describes the supplied clock, independent of the machine's
    // time zone. Casting an already typed DT_DBTIMESTAMPOFFSET to a timestamp uses UTC.
    public static bool TryParseDate(string text, out DateTime date)
    {
        date = default;
        // TimeOnly can accept ISO date-times via its fast path, silently dropping
        // the date. Package and project defaults can include an ISO 'T' separator.
        if (!(text.Length > 10 && text[10] is 'T' or 't')
            && TimeOnly.TryParse(text, Invariant, DateTimeStyles.AllowWhiteSpaces, out var time))
        {
            date = AutomationEpoch.Add(time.ToTimeSpan());
            return true;
        }
        if (!DateTimeOffset.TryParse(text, Invariant, DateTimeStyles.AllowWhiteSpaces | DateTimeStyles.AssumeUniversal, out var parsed))
            return false;
        date = parsed.DateTime;
        return true;
    }

    public static SsisValue DateCast(SsisValue source, SsisDataType target)
    {
        var precise = target.Kind is SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.DbTimestampOffset;
        var offset = TimeSpan.Zero;
        DateTime date;
        switch (source.RawValue)
        {
            case DateTimeOffset dto when target.Kind == SsisDataTypeKind.DbTimestampOffset:
                date = dto.DateTime;
                offset = dto.Offset;
                break;
            case DateTimeOffset dto:
                date = dto.UtcDateTime;
                break;
            case DateTime dt:
                date = source.DataType.Kind == SsisDataTypeKind.Date && target.Kind != SsisDataTypeKind.Date
                    ? AutomationSeconds(dt) : dt;
                break;
            case string text:
                var raw = text.Trim();
                if (raw.Length > 10 && raw[10] is 'T' or 't') throw new FormatException();
                if (precise)
                {
                    if (raw.Length < 19 || raw[10] != ' ' || raw[13] != ':' || raw[16] != ':'
                        || !DateTimeOffset.TryParse(raw, Invariant, DateTimeStyles.AllowWhiteSpaces | DateTimeStyles.AssumeUniversal, out var timestamp))
                        throw new FormatException();
                    date = timestamp.DateTime;
                    offset = timestamp.Offset;
                }
                else if (!TryParseDate(raw, out date)) throw new FormatException();
                break;
            default:
                if (!source.DataType.IsNumeric || target.Kind != SsisDataTypeKind.Date) throw new FormatException();
                var days = source.RawValue is System.Data.SqlTypes.SqlDecimal sd ? sd.ToDouble() : Convert.ToDouble(source.RawValue, Invariant);
                date = DateTime.FromOADate(days);
                break;
        }

        if (target.Kind == SsisDataTypeKind.DbDate) return new SsisValue(target, date.Date);
        if (precise) CheckScale(date.Ticks, target.Scale ?? 7);
        else if (source.DataType.Kind is SsisDataTypeKind.DbTimestamp2 or SsisDataTypeKind.DbTimestampOffset)
            CheckScale(date.Ticks, 3);
        if (target.Kind == SsisDataTypeKind.DbTimestampOffset)
            return new SsisValue(target, new DateTimeOffset(DateTime.SpecifyKind(date, DateTimeKind.Unspecified), offset));
        if (target.Kind == SsisDataTypeKind.FileTime)
        {
            if (date.Year < 1601) throw new OverflowException();
            date = date.AddTicks(-(date.Ticks % TimeSpan.TicksPerMillisecond));
        }
        return new SsisValue(target, DateTime.SpecifyKind(date, DateTimeKind.Unspecified));
    }

    public static void CheckScale(long ticks, int scale)
    {
        if (ticks % (long)Math.Pow(10, 7 - Math.Clamp(scale, 0, 7)) != 0) throw new FormatException();
    }

    // Windows word sort treats hyphens and apostrophes as tie breakers. ICU uses
    // primary punctuation weights and distinguishes several English expansions.
    public static int Compare(string left, string right, CultureInfo culture)
    {
        var collation = culture.CompareInfo;
        if (culture.TwoLetterISOLanguageName != "en") return collation.Compare(left, right);
        left = Expand(left);
        right = Expand(right);
        var result = collation.Compare(Primary(left), Primary(right));
        if (result != 0) return result;
        for (int l = 0, r = 0; ; l++, r++)
        {
            while (l < left.Length && left[l] is not ('-' or '\'')) l++;
            while (r < right.Length && right[r] is not ('-' or '\'')) r++;
            if (l == left.Length || r == right.Length) return (l < left.Length).CompareTo(r < right.Length);
            if (l != r) return r.CompareTo(l);
            if (left[l] != right[r]) return left[l].CompareTo(right[r]);
        }

        static string Expand(string value) => value.Replace("ß", "ss").Replace("æ", "ae").Replace("Æ", "AE")
            .Replace("œ", "oe").Replace("Œ", "OE");
        string Primary(string value)
        {
            var text = value.Replace("-", "").Replace("'", "");
            if (collation.Compare(".", "_") <= 0 || !text.AsSpan().ContainsAny('.', '_')) return text;
            return string.Create(text.Length, text, static (span, s) =>
            {
                for (var i = 0; i < s.Length; i++) span[i] = s[i] switch { '.' => '_', '_' => '.', _ => s[i] };
            });
        }
    }
}
