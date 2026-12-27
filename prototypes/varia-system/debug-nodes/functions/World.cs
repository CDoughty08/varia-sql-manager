namespace Varia.Proof.DebugNodes;

// What a project would have beside its Functions: types and C# methods. All of it is made up.

public sealed record OrderLine(int Id, int Quantity, decimal UnitPrice, string DiscountCodes, decimal TaxRate);
public sealed record Discount(string Code, decimal Rate, bool IsValid);
public sealed record Package(string Name, string Has, string Wanted)
{
    public bool IsOutdated => Has != Wanted;
}
public sealed record Server(string Id, IReadOnlyList<Package> Packages);
public sealed record Box(string Name, IReadOnlyList<Box> Parts);

public static class Discounts
{
    /// <summary>A code that stands twice is taken off twice. That is the mistake one would look for with stop points.</summary>
    public static IEnumerable<Discount> For(string codes)
    {
        foreach (string code in codes.Split(' ', StringSplitOptions.RemoveEmptyEntries))
            yield return code switch
            {
                "VOLUME10" => new(code, 0.10m, true),
                "XMAS20" => new(code, 0.20m, true),
                _ => new(code, 0.05m, false)
            };
    }
}

public static class TaxRules
{
    public static decimal Net(decimal gross, decimal rate) => gross / (1 + rate / 100);
}

/// <summary>A result with <c>combine=sum</c>. Items that run at the same time may add to it.</summary>
public sealed class Sum
{
    private long total;
    public long Total => Interlocked.Read(ref total);
    public void Add(long value) => Interlocked.Add(ref total, value);
}

/// <summary>Where the rows of price-line go.</summary>
public sealed class RowOutput
{
    public List<string> Rows { get; } = [];
    public decimal Total { get; private set; }
    public bool KeepRows { get; init; } = true;

    public void Send(OrderLine line, decimal netAmount)
    {
        Total += netAmount;
        if (KeepRows) Rows.Add(FormattableString.Invariant($"{line.Id}: {netAmount:0.00}"));
    }
}

/// <summary>A load balancer and hosts that only write down what was done to them.</summary>
public sealed class World(TimeSpan wait)
{
    private readonly List<string> log = [];
    private readonly HashSet<string> outOfRotation = [];

    public Action<string>? Logged { get; init; }
    /// <summary>False to measure without the text of the log.</summary>
    public bool KeepLog { get; init; } = true;
    public int MostAtOnce { get; private set; }
    public string[] Log { get { lock (log) return [.. log]; } }
    public string[] OutOfRotation { get { lock (log) return [.. outOfRotation.Order()]; } }

    /// <summary>The server is out at once, and the answer takes a while. So a Stop during the wait leaves something to clean up.</summary>
    public Task RemoveAsync(Server server, CancellationToken stop)
    {
        Write($"{server.Id} out", () => { outOfRotation.Add(server.Id); MostAtOnce = Math.Max(MostAtOnce, outOfRotation.Count); });
        return WaitAsync(server, stop);
    }

    public async Task AddAsync(Server server, CancellationToken stop)
    {
        await WaitAsync(server, stop);
        Write($"{server.Id} back", () => outOfRotation.Remove(server.Id));
    }

    public async Task CopyAsync(Server server, string package, string version, CancellationToken stop)
    {
        await WaitAsync(server, stop);
        Write($"{server.Id} copied {package} {version}");
    }

    public Task InstallAsync(Server server, string package, string version, CancellationToken stop)
    {
        Write($"{server.Id} installed {package} {version}");
        return WaitAsync(server, stop);
    }

    // Without a wait the call is over at once, as with an answer that is already there.
    private Task WaitAsync(Server server, CancellationToken stop) =>
        wait == TimeSpan.Zero ? stop.IsCancellationRequested ? Task.FromCanceled(stop) : Task.CompletedTask : Task.Delay(wait * (1 + server.Id[^1] % 3), stop);

    private void Write(string text, Action? change = null)
    {
        // Within the lock, so that the client gets the lines in the order of the log.
        lock (log) { change?.Invoke(); if (KeepLog) log.Add(text); Logged?.Invoke(text); }
    }
}
