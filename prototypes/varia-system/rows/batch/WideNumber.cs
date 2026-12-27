using System.Diagnostics.CodeAnalysis;
using System.Globalization;

namespace Varia.Proof.Rows;

/// <summary>
/// A decimal number with up to 38 digits, which .NET's decimal cannot hold: 28 digits always fit there, and 29 sometimes.
/// It can be carried, compared and printed. It has no arithmetic. Numbers with the same value are equal, also if one has
/// more zeros at the end, such as 1.5 and 1.50.
/// </summary>
public readonly struct WideNumber : IEquatable<WideNumber>, IComparable<WideNumber>
{
    public const int MostDigits = 38;

    private readonly byte scale;

    /// <param name="units">The digits without the point: 1.50 is 150 with a scale of 2.</param>
    /// <param name="scale">How many of the digits stand after the point.</param>
    public WideNumber(Int128 units, int scale)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(scale);
        ArgumentOutOfRangeException.ThrowIfGreaterThan(scale, MostDigits);
        Int128 above = PowerOfTen(MostDigits);
        if (units >= above || units <= -above) throw new OverflowException($"A number can have at most {MostDigits} digits.");
        Units = units;
        this.scale = (byte)scale;
    }

    public Int128 Units { get; }
    public int Scale => scale;

    internal static Int128 PowerOfTen(int digits) => Powers[digits];

    private static readonly Int128[] Powers = MakePowers();

    private static Int128[] MakePowers()
    {
        var powers = new Int128[MostDigits + 1];
        powers[0] = 1;
        for (int digits = 1; digits < powers.Length; digits++) powers[digits] = powers[digits - 1] * 10;
        return powers;
    }

    /// <summary>The same value with another number of digits after the point, or false if a digit would be lost.</summary>
    public bool TryWithScale(int wanted, out WideNumber number)
    {
        number = default;
        if (wanted is < 0 or > MostDigits) return false;
        if (wanted <= Scale)
        {
            (Int128 units, Int128 lost) = Int128.DivRem(Units, PowerOfTen(Scale - wanted));
            if (lost != 0) return false;
            number = new(units, wanted);
            return true;
        }
        Int128 factor = PowerOfTen(wanted - Scale);
        if (Int128.Abs(Units) > (PowerOfTen(MostDigits) - 1) / factor) return false;
        number = new(Units * factor, wanted);
        return true;
    }

    /// <summary>An ordinary number, so that code can compare with one, as in <c>row.Rate &gt; 0.5m</c>. Nothing is lost.</summary>
    public static implicit operator WideNumber(decimal value)
    {
        Span<int> bits = stackalloc int[4];
        decimal.GetBits(value, bits);
        var digits = new Int128((uint)bits[2], ((ulong)(uint)bits[1] << 32) | (uint)bits[0]);
        return new(value < 0 ? -digits : digits, value.Scale);
    }

    /// <summary>Reads digits with an optional minus and an optional point. The scale is the number of digits after the point.</summary>
    public static bool TryParse([NotNullWhen(true)] string? text, out WideNumber number)
    {
        number = default;
        if (text is null) return false;
        int at = text.StartsWith('-') ? 1 : 0, point = text.IndexOf('.');
        string whole = point < 0 ? text[at..] : text[at..Math.Max(at, point)], part = point < 0 ? "" : text[(point + 1)..];
        if (whole.Length == 0 || point == text.Length - 1 || part.Length > MostDigits || !(whole + part).All(char.IsAsciiDigit)) return false;
        Int128 units = 0;
        foreach (char digit in (whole + part).TrimStart('0'))
        {
            if (units >= PowerOfTen(MostDigits - 1)) return false;
            units = units * 10 + (digit - '0');
        }
        number = new(at == 1 ? -units : units, part.Length);
        return true;
    }

    public static WideNumber Parse(string text) => TryParse(text, out WideNumber number) ? number : throw new FormatException($"This is not a number with at most {MostDigits} digits.");

    public override string ToString()
    {
        string digits = Int128.Abs(Units).ToString(CultureInfo.InvariantCulture).PadLeft(Scale + 1, '0');
        return (Units < 0 ? "-" : "") + (Scale == 0 ? digits : $"{digits[..^Scale]}.{digits[^Scale..]}");
    }

    public int CompareTo(WideNumber other)
    {
        // First the digits before the point, then those after it with 38 places, which always fits.
        (Int128 whole, Int128 part) = Int128.DivRem(Units, PowerOfTen(Scale));
        (Int128 otherWhole, Int128 otherPart) = Int128.DivRem(other.Units, PowerOfTen(other.Scale));
        int compared = whole.CompareTo(otherWhole);
        return compared != 0 ? compared : (part * PowerOfTen(MostDigits - Scale)).CompareTo(otherPart * PowerOfTen(MostDigits - other.Scale));
    }

    public bool Equals(WideNumber other) => CompareTo(other) == 0;
    public override bool Equals(object? other) => other is WideNumber number && Equals(number);
    public override int GetHashCode()
    {
        (Int128 whole, Int128 part) = Int128.DivRem(Units, PowerOfTen(Scale));
        return HashCode.Combine(whole, part * PowerOfTen(MostDigits - Scale));
    }

    public static bool operator ==(WideNumber left, WideNumber right) => left.Equals(right);
    public static bool operator !=(WideNumber left, WideNumber right) => !left.Equals(right);
    public static bool operator <(WideNumber left, WideNumber right) => left.CompareTo(right) < 0;
    public static bool operator >(WideNumber left, WideNumber right) => left.CompareTo(right) > 0;
    public static bool operator <=(WideNumber left, WideNumber right) => left.CompareTo(right) <= 0;
    public static bool operator >=(WideNumber left, WideNumber right) => left.CompareTo(right) >= 0;
}
