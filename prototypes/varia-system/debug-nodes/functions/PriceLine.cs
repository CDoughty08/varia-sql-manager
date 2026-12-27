namespace Varia.Proof.DebugNodes;

/// <summary>function price-line, the first example of platform-functions.md. It waits for nothing, so its stop points block.</summary>
public static class PriceLine
{
#if STOPS
    private const int Running = 0, EachDiscount = 1, IfValid = 2, SetRunning = 3, Net = 4, Send = 5, AddPriced = 6;
    public static readonly FunctionMap Map = new("price-line",
        new("running", "Variable running", Var.Of<OrderLine>("line")),
        new("each-discount", "For each discount", Var.Of<OrderLine>("line"), Var.Changes<decimal>("running")),
        new("if-valid", "If discount.IsValid", Var.Of<OrderLine>("line"), Var.Changes<decimal>("running"), Var.Of<Discount>("discount"), Var.Of<int>("discountTurn")),
        new("set-running", "Set running", Var.Of<OrderLine>("line"), Var.Changes<decimal>("running"), Var.Of<Discount>("discount"), Var.Of<int>("discountTurn")),
        new("net", "TaxRules.Net", Var.Of<OrderLine>("line"), Var.Changes<decimal>("running")),
        new("send", "Send row", Var.Of<OrderLine>("line"), Var.Changes<decimal>("running"), Var.Of<decimal>("net")),
        new("add-priced", "Add 1 to priced", Var.Of<OrderLine>("line"), Var.Changes<decimal>("running"), Var.Of<decimal>("net")));
#endif

    public static void OnRow(OrderLine line, RowOutput rows, Sum priced, Run run)
    {
#if STOPS
        At at = run.At.Enter(Map);
        if (at.Stops(Running)) { at.Show("line", line); at.Pause(run.Stop); }
#endif
        decimal running = line.Quantity * line.UnitPrice;
#if STOPS
        if (at.Stops(EachDiscount)) { at.Show("line", line); at.Show("running", running); at.Pause(run.Stop); at.Take("running", ref running); }
        int discountTurn = 0;
#endif
        foreach (Discount discount in Discounts.For(line.DiscountCodes))
        {
            run.Stop.ThrowIfCancellationRequested();
#if STOPS
            discountTurn++;
            if (at.Stops(IfValid)) { at.Show("line", line); at.Show("running", running); at.Show("discount", discount); at.Show("discountTurn", discountTurn); at.Pause(run.Stop); at.Take("running", ref running); }
#endif
            if (discount.IsValid)
            {
#if STOPS
                if (at.Stops(SetRunning)) { at.Show("line", line); at.Show("running", running); at.Show("discount", discount); at.Show("discountTurn", discountTurn); at.Pause(run.Stop); at.Take("running", ref running); }
#endif
                running = running * (1 - discount.Rate);
            } // if
        } // discount
#if STOPS
        if (at.Stops(Net)) { at.Show("line", line); at.Show("running", running); at.Pause(run.Stop); at.Take("running", ref running); }
#endif
        decimal net = TaxRules.Net(running, line.TaxRate);
#if STOPS
        if (at.Stops(Send)) { at.Show("line", line); at.Show("running", running); at.Show("net", net); at.Pause(run.Stop); at.Take("running", ref running); }
#endif
        rows.Send(line, netAmount: Math.Round(net, 2, MidpointRounding.AwayFromZero));
#if STOPS
        if (at.Stops(AddPriced)) { at.Show("line", line); at.Show("running", running); at.Show("net", net); at.Pause(run.Stop); at.Take("running", ref running); }
#endif
        priced.Add(1);
    }
}
