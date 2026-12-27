// Written by Rune from the Function price-line. Read only: change the drawing instead.
namespace Varia.Proof.FunctionEditor;

public static class PriceLine
{
    public sealed record Line(int Quantity, decimal UnitPrice, string DiscountCodes, decimal TaxRate);
    public sealed record Row(Line Line, decimal NetAmount);

    public static void OnRow(Line line, IOutput<Row> rows, Sum priced, CancellationToken stop)
    {
        decimal running = line.Quantity * line.UnitPrice;

        IEnumerable<Discount> discounts = Discounts.For(line.DiscountCodes);
        foreach (Discount discount in discounts)
        {
            stop.ThrowIfCancellationRequested();
            if (discount.IsValid)
            {
                running = running * (1 - discount.Rate);
            } // if
        } // discount

        decimal net = TaxRules.Net(running, line.TaxRate);
        rows.Send(new(line, NetAmount: Sql.Decimal(net, 19, 2)));
        priced.Add(1);
    }
}
