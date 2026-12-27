using System.Diagnostics;
using System.Globalization;

namespace Varia.Proof.DebugNodes;

/// <summary>Times each Function in one process, and prints one line for each: name, way, nanoseconds of each round.</summary>
public static class Measure
{
    private const int WarmUp = 8, Rounds = 15;

    public static void Print()
    {
        using var stop = new CancellationTokenSource();
#if STOPS
        var debugger = new NodeDebugger(new(), stop, _ => { }, _ => { });
        var run = new Run(stop.Token) { At = new At(debugger) };
        All("not used", run);
        // Somebody watches, but no pause is on a node that these runs reach.
        var elsewhere = new FunctionMap("elsewhere", new Node("node", "Node"));
        debugger.SetPause(elsewhere, 0, new Pause(null));
        All("a pause elsewhere", run);
        debugger.SetPause(PriceLine.Map, 3, new Pause(values => (decimal)values[1]! < 0));
        debugger.SetPause(AddUp.Map, 2, new Pause(values => (long)values[1]! < 0));
        All("a condition that is false", run, withConditions: true);
#else
        All("without", new Run(stop.Token));
#endif
    }

    private static void All(string way, Run run, bool withConditions = false)
    {
        OrderLine[] lines = [.. Examples.Lines(1000)];
        Time("add-up", way, 1_000_000, 1, () => AddUp.Call(1_000_000, run));
        Time("price-line", way, lines.Length, 20, () =>
        {
            var rows = new RowOutput { KeepRows = false };
            var priced = new Sum();
            foreach (OrderLine line in lines) PriceLine.OnRow(line, rows, priced, run);
            return priced.Total;
        });
        if (withConditions) return;
        Time("count-parts", way, 1, 20_000, () => CountParts.Call(Examples.Box, run));
        // A Function with waits. The answers are there at once, so only its own code counts. Not update-servers, whose loop
        // hands work to other threads: that varies more than all its stop points cost.
        Server server = Examples.Servers(1)[0];
        var package = new Package("mail", "", "1.4");
        var world = new World(TimeSpan.Zero) { KeepLog = false };
        Time("install-package", way, 1, 5000, () => { InstallPackage.CallAsync(server, package, world, run).GetAwaiter().GetResult(); return 0; });
    }

    private static void Time(string name, string way, int units, int repeats, Func<long> work)
    {
        var times = new List<double>();
        for (int round = 0; round < WarmUp + Rounds; round++)
        {
            long begin = Stopwatch.GetTimestamp();
            for (int i = 0; i < repeats; i++) GC.KeepAlive(work());
            if (round >= WarmUp) times.Add(Stopwatch.GetElapsedTime(begin).TotalNanoseconds / repeats / units);
            // .NET replaces the first version of hot code in the background, some time after it became hot.
            else Thread.Sleep(120);
        }
        Console.WriteLine($"{name}|{way}|{string.Join(' ', times.Select(time => time.ToString("0.0000", CultureInfo.InvariantCulture)))}");
    }
}
