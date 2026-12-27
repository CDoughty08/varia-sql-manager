namespace Varia.Proof.DebugNodes;

/// <summary>function count-parts, which calls itself for each box in a box.</summary>
public static class CountParts
{
#if STOPS
    private const int CountNode = 0, EachPart = 1, IfBox = 2, CallNode = 3, AddOne = 4, ReturnNode = 5;
    public static readonly FunctionMap Map = new("count-parts",
        new("count", "Variable count", Var.Of<Box>("box")),
        new("each-part", "For each part", Var.Of<Box>("box"), Var.Changes<int>("count")),
        new("if-box", "If the part has parts", Var.Of<Box>("box"), Var.Changes<int>("count"), Var.Of<Box>("part")),
        new("call", "Call count-parts", Var.Of<Box>("box"), Var.Changes<int>("count"), Var.Of<Box>("part")) { IsCall = true },
        new("add-one", "Add 1 to count", Var.Of<Box>("box"), Var.Changes<int>("count"), Var.Of<Box>("part")),
        new("return", "Return", Var.Of<Box>("box"), Var.Changes<int>("count")));
#endif

    public static int Call(Box box, Run run)
    {
#if STOPS
        At at = run.At.Enter(Map);
        if (at.Stops(CountNode)) { at.Show("box", box); at.Pause(run.Stop); }
#endif
        int count = 0;
#if STOPS
        if (at.Stops(EachPart)) { at.Show("box", box); at.Show("count", count); at.Pause(run.Stop); at.Take("count", ref count); }
#endif
        foreach (Box part in box.Parts)
        {
            run.Stop.ThrowIfCancellationRequested();
#if STOPS
            if (at.Stops(IfBox)) { at.Show("box", box); at.Show("count", count); at.Show("part", part); at.Pause(run.Stop); at.Take("count", ref count); }
#endif
            if (part.Parts.Count > 0)
            {
#if STOPS
                if (at.Stops(CallNode)) { at.Show("box", box); at.Show("count", count); at.Show("part", part); at.Pause(run.Stop); at.Take("count", ref count); }
                count += Call(part, run with { At = at.Calls(CallNode) });
#else
                count += Call(part, run);
#endif
            }
            else
            {
#if STOPS
                if (at.Stops(AddOne)) { at.Show("box", box); at.Show("count", count); at.Show("part", part); at.Pause(run.Stop); at.Take("count", ref count); }
#endif
                count += 1;
            } // if
        } // part
#if STOPS
        if (at.Stops(ReturnNode)) { at.Show("box", box); at.Show("count", count); at.Pause(run.Stop); at.Take("count", ref count); }
#endif
        return count;
    }
}

/// <summary>function add-up, a loop that does almost nothing. It is the worst case for the cost of a stop point.</summary>
public static class AddUp
{
#if STOPS
    private const int TotalNode = 0, ForTurn = 1, SetTotal = 2, ReturnNode = 3;
    public static readonly FunctionMap Map = new("add-up",
        new("total", "Variable total", Var.Of<int>("turns")),
        new("for-turn", "For turn", Var.Of<int>("turns"), Var.Changes<long>("total")),
        new("set-total", "Set total", Var.Of<int>("turns"), Var.Changes<long>("total"), Var.Of<int>("turn")),
        new("return", "Return", Var.Of<int>("turns"), Var.Changes<long>("total")));
#endif

    public static long Call(int turns, Run run)
    {
#if STOPS
        At at = run.At.Enter(Map);
        if (at.Stops(TotalNode)) { at.Show("turns", turns); at.Pause(run.Stop); }
#endif
        long total = 0;
#if STOPS
        if (at.Stops(ForTurn)) { at.Show("turns", turns); at.Show("total", total); at.Pause(run.Stop); at.Take("total", ref total); }
#endif
        for (int turn = 0; turn < turns; turn++)
        {
            run.Stop.ThrowIfCancellationRequested();
#if STOPS
            if (at.Stops(SetTotal)) { at.Show("turns", turns); at.Show("total", total); at.Show("turn", turn); at.Pause(run.Stop); at.Take("total", ref total); }
#endif
            total = (total ^ turn) + 3;
        } // turn
#if STOPS
        if (at.Stops(ReturnNode)) { at.Show("turns", turns); at.Show("total", total); at.Pause(run.Stop); at.Take("total", ref total); }
#endif
        return total;
    }
}
