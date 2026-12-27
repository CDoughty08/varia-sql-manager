using System.Globalization;
using Varia.Proof.Rows;

namespace Varia.Proof.QuickChange;

/// <summary>One made-up order line. The stand-in for the table of the source, and what the test works out its expected rows from.</summary>
public sealed record OrderLine(long OrderLineId, long Quantity, decimal UnitPrice, decimal Discount, string? ShipCountry, DateTime OrderedAt, long Version, string Note)
{
    public const long LastVersion = 1000, NowVersion = 11000;

    /// <summary>The changed lines, the newest first, as "Version &gt; low AND Version &lt;= high ORDER BY Version DESC" would give them.</summary>
    public static IEnumerable<OrderLine> Changed(long low, long high)
    {
        for (long version = Math.Min(high, NowVersion); version > low; version--)
        {
            long at = version - LastVersion;
            yield return new(500_000 + at, at % 10 == 3 ? 0 : 1 + at % 13, at % 500 + 0.25m, at % 5 * 0.05m, (at % 4) switch { 0 => null, 1 => "SE", 2 => "DK", _ => "DE" },
                new DateTime(2026, 12, 1).AddMinutes(at), version, $"line {at}");
        }
    }

    /// <summary>A value as the stand-ins for the target and the file write it.</summary>
    public static string Text(object? value) => value switch
    {
        null => "",
        DateTime time => time.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture),
        _ => Convert.ToString(value, CultureInfo.InvariantCulture)!
    };

    public static IEnumerable<Batch> Batches(IEnumerable<OrderLine> lines, int size) => lines.Chunk(size).Select(some => new Batch(LoadOrders.Source,
        new Column<long>(Type(0), [.. some.Select(line => line.OrderLineId)]), new Column<long>(Type(1), [.. some.Select(line => line.Quantity)]),
        new Column<decimal>(Type(2), [.. some.Select(line => line.UnitPrice)]), new Column<decimal>(Type(3), [.. some.Select(line => line.Discount)]),
        new Column<string>(Type(4), [.. some.Select(line => line.ShipCountry!)], [.. some.Select(line => line.ShipCountry is null)]),
        new Column<DateTime>(Type(5), [.. some.Select(line => line.OrderedAt)]), new Column<long>(Type(6), [.. some.Select(line => line.Version)]), new Column<string>(Type(7), [.. some.Select(line => line.Note)])));

    private static ColumnType Type(int column) => LoadOrders.Source.Columns[column].Type;
}
