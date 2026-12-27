namespace Varia.Proof.Rows;

public enum ColumnKind { Bit, BigInt, Decimal, DateTime2, DateTimeOffset, Text, Binary }

/// <summary>
/// The type of a column, as the source declares it. It never comes from the values, so a column with only nulls has one too.
/// </summary>
public sealed record ColumnType
{
    /// <summary>.NET's decimal holds every number with this many digits. Above it, a column holds <see cref="WideNumber"/>.</summary>
    public const int DigitsOfDecimal = 28;

    private ColumnType(ColumnKind kind, int precision = 0, int scale = 0, int? length = null)
    {
        (Kind, Precision, Scale, Length) = (kind, precision, scale, length);
        if (kind == ColumnKind.Decimal && precision <= DigitsOfDecimal) tooLarge = (decimal)WideNumber.PowerOfTen(precision - scale);
    }

    /// <summary>The first number with too many digits before the point. Only for a column that holds .NET's decimal.</summary>
    private readonly decimal tooLarge;

    public ColumnKind Kind { get; }
    /// <summary>All digits of a decimal.</summary>
    public int Precision { get; }
    /// <summary>The digits after the point of a decimal, or of the seconds of a time.</summary>
    public int Scale { get; }
    /// <summary>The most characters of a text or bytes of a binary. Null means no limit.</summary>
    public int? Length { get; }

    public static ColumnType Bit { get; } = new(ColumnKind.Bit);
    public static ColumnType BigInt { get; } = new(ColumnKind.BigInt);
    public static ColumnType Decimal(int precision, int scale) =>
        precision is < 1 or > WideNumber.MostDigits || scale < 0 || scale > precision ? throw new ArgumentOutOfRangeException(nameof(precision), $"There is no decimal({precision},{scale}).") : new(ColumnKind.Decimal, precision, scale);
    public static ColumnType DateTime2(int scale) => new(ColumnKind.DateTime2, scale: SecondsScale(scale));
    public static ColumnType DateTimeOffset(int scale) => new(ColumnKind.DateTimeOffset, scale: SecondsScale(scale));
    public static ColumnType Text(int? length = null) => new(ColumnKind.Text, length: length);
    public static ColumnType Binary(int? length = null) => new(ColumnKind.Binary, length: length);

    private static int SecondsScale(int scale) => scale is >= 0 and <= 7 ? scale : throw new ArgumentOutOfRangeException(nameof(scale));

    /// <summary>What a value of this column is in C#.</summary>
    public Type NetType => Kind switch
    {
        ColumnKind.Bit => typeof(bool),
        ColumnKind.BigInt => typeof(long),
        ColumnKind.Decimal => Precision <= DigitsOfDecimal ? typeof(decimal) : typeof(WideNumber),
        ColumnKind.DateTime2 => typeof(DateTime),
        ColumnKind.DateTimeOffset => typeof(DateTimeOffset),
        ColumnKind.Text => typeof(string),
        // Not byte[], because a step could change the bytes of a batch that others still read.
        ColumnKind.Binary => typeof(ReadOnlyMemory<byte>),
        _ => throw new InvalidOperationException()
    };

    public override string ToString() => Kind switch
    {
        ColumnKind.Bit => "bit",
        ColumnKind.BigInt => "bigint",
        ColumnKind.Decimal => $"decimal({Precision},{Scale})",
        ColumnKind.DateTime2 => $"datetime2({Scale})",
        ColumnKind.DateTimeOffset => $"datetimeoffset({Scale})",
        ColumnKind.Text => $"nvarchar({Length?.ToString() ?? "max"})",
        _ => $"varbinary({Length?.ToString() ?? "max"})"
    };

    /// <summary>
    /// The value as this type keeps it. A value that would lose something is an <see cref="ArgumentException"/>, never rounded
    /// or cut.
    /// </summary>
    public T Fit<T>(T value)
    {
        // The compiler of .NET keeps only the line for T, so nothing is boxed for numbers and times.
        if (typeof(T) == typeof(decimal))
        {
            decimal number = (decimal)(object)value!;
            if (number.Scale > Scale && decimal.Round(number, Scale) != number) throw Unfit($"has more than {Scale} digits after the point");
            if (Math.Abs(number) >= tooLarge) throw Unfit("is too large");
        }
        else if (typeof(T) == typeof(WideNumber))
        {
            var number = (WideNumber)(object)value!;
            if (number.Scale != Scale)
            {
                if (!number.TryWithScale(Scale, out WideNumber scaled)) throw Unfit($"is too large or has more than {Scale} digits after the point");
                number = scaled;
                value = (T)(object)scaled;
            }
            if (Int128.Abs(number.Units) >= WideNumber.PowerOfTen(Precision)) throw Unfit("is too large");
        }
        else if (typeof(T) == typeof(DateTime))
        {
            var time = (DateTime)(object)value!;
            if (Lost(time.Ticks)) throw Unfit($"has more than {Scale} digits after the second");
            // A datetime2 has no time zone, so "local" or "UTC" would be a promise that the next step cannot check.
            if (time.Kind != DateTimeKind.Unspecified) value = (T)(object)DateTime.SpecifyKind(time, DateTimeKind.Unspecified);
        }
        else if (typeof(T) == typeof(DateTimeOffset))
        {
            if (Lost(((DateTimeOffset)(object)value!).Ticks)) throw Unfit($"has more than {Scale} digits after the second");
        }
        else if (Length is { } length)
        {
            if (value is string text && text.Length > length) throw Unfit($"has {text.Length} characters");
            if (value is ReadOnlyMemory<byte> bytes && bytes.Length > length) throw Unfit($"has {bytes.Length} bytes");
        }
        return value;
    }

    private bool Lost(long ticks) => Scale < 7 && ticks % (long)WideNumber.PowerOfTen(7 - Scale) != 0;

    // Without the value, because this text ends in logs.
    private ArgumentException Unfit(string why) => new($"The value {why}, so it does not fit into {this}.");
}
