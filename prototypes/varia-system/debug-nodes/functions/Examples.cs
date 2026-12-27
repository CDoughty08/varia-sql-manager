using System.Globalization;

namespace Varia.Proof.DebugNodes;

/// <summary>The made-up data, and how each example starts.</summary>
public static class Examples
{
    public static readonly OrderLine Line = new(41, 3, 249.0000m, "VOLUME10 XMAS20 OLD5", 25.00m);
    public static readonly OrderLine Plain = new(42, 2, 10.5000m, "", 0m);

    public static IEnumerable<OrderLine> Lines(int count)
    {
        string[] codes = ["", "VOLUME10", "OLD5 XMAS20", "XMAS20 XMAS20", "VOLUME10 OLD5 XMAS20"];
        for (int id = 1; id <= count; id++) yield return new(id, 1 + id * 7 % 13, 0.0137m * (id * 7919 % 100_003), codes[id % codes.Length], id % 3 * 12.5m);
    }

    /// <summary>Eight servers. Each has one package that is up to date, one that is old, and some a new one.</summary>
    public static Server[] Servers(int count) => [.. Enumerable.Range(1, count).Select(number => new Server($"web-{number:00}",
        [new("cache", "3.1", "3.1"), new("shop", "2.0", "2.1"), .. number % 2 == 0 ? new Package[] { new("mail", "", "1.4") } : []]))];

    /// <summary>A box with 5 things in 3 levels.</summary>
    public static readonly Box Box = new("outer", [new("cup", []), new("middle", [new("spoon", []), new("inner", [new("ring", []), new("coin", [])])]), new("plate", [])]);

    public static async Task<string> RunAsync(string name, World world, int atOnce, TimeSpan limit, Run run)
    {
        var priced = new Sum();
        var rows = new RowOutput();
        switch (name)
        {
            case "price-line":
                foreach (OrderLine line in new[] { Line, Plain }) PriceLine.OnRow(line, rows, priced, run);
                return $"{string.Join("; ", rows.Rows)}; priced {priced.Total}";
            case "price-lines":
                foreach (OrderLine line in Lines(500)) PriceLine.OnRow(line, rows, priced, run);
                return $"{string.Join("; ", rows.Rows)}; priced {priced.Total}";
            case "count-parts": return CountParts.Call(Box, run).ToString(CultureInfo.InvariantCulture);
            case "add-up": return AddUp.Call(1000, run).ToString(CultureInfo.InvariantCulture);
            // Long enough to be watched while it runs, and it ends only with a Stop.
            case "add-up-for-ever":
                while (true) AddUp.Call(int.MaxValue, run);
            case "update-one": return $"updated {await UpdateServers.CallAsync(Servers(2)[1..], 1, limit, world, run)}";
            case "update-servers": return $"updated {await UpdateServers.CallAsync(Servers(8), atOnce, limit, world, run)}";
            case "talk":
                // Says more than a client that does not read leaves room for.
                foreach (Server server in Enumerable.Repeat(Servers(1)[0], 50_000)) await world.InstallAsync(server, "shop", "2.1", run.Stop);
                return "said 50000 lines";
            case "install-at-once":
                // With answers that are all there already, a Function with waits runs to its end in the call.
                int thread = Environment.CurrentManagedThreadId;
                Task call = InstallPackage.CallAsync(Servers(1)[0], new("mail", "", "1.4"), world, run);
                bool atEnd = call.IsCompletedSuccessfully;
                await call;
                return $"over when the call came back: {atEnd}, on the same thread: {thread == Environment.CurrentManagedThreadId}";
            default: throw new ArgumentException($"There is no example {name}.");
        }
    }
}
