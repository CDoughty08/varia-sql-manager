namespace Samples;

/// <summary>An extension that another one builds on.</summary>
public static class Prices
{
    public static int Of(string product, int count)
    {
        int single = product.Length * 100;
        int total = single * count;
        return total; // stop: in the extension below
    }
}
