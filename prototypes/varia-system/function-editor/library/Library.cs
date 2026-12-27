namespace Varia.Proof.FunctionEditor;

// What a project would have beside its Functions. All of it is made up. library.ts tells the editor about it.

public sealed record Discount(string Code, decimal Rate, bool IsValid);

public static class Discounts
{
    /// <summary>The discounts of some codes with spaces in between. A code that stands twice counts twice.</summary>
    public static IEnumerable<Discount> For(string codes)
    {
        foreach (string code in codes.Split(' ', StringSplitOptions.RemoveEmptyEntries))
            yield return code switch
            {
                "VOLUME10" => new(code, 0.10m, true),
                "XMAS20" => new(code, 0.20m, true),
                "SUMMER50" => new(code, 0.50m, false),
                _ => new(code, 0m, false)
            };
    }
}

public static class TaxRules
{
    /// <summary>Takes the tax out of an amount. The rate is in percent.</summary>
    public static decimal Net(decimal gross, decimal rate) => gross / (1 + rate / 100);
}

// What Rune would bring.

/// <summary>Where the rows go that a Function sends.</summary>
public interface IOutput<T> { void Send(T row); }

/// <summary>A result that is added up over all rows.</summary>
public sealed class Sum
{
    public long Total { get; private set; }
    public void Add(long value) => Total += value;
}

public static class Sql
{
    /// <summary>Makes a value fit decimal(precision, scale) as SQL Server does: a half is rounded away from zero, and too many digits are an error.</summary>
    public static decimal Decimal(decimal value, int precision, int scale)
    {
        decimal rounded = Math.Round(value, scale, MidpointRounding.AwayFromZero), limit = 1;
        for (int digit = scale; digit < precision; digit++) limit *= 10;
        return Math.Abs(rounded) < limit ? rounded : throw new OverflowException($"{value} does not fit decimal({precision},{scale}).");
    }
}
