/// <summary>One target on both servers of a pair. Behind: its copy stops receiving before the failover. Address: where the workers and everybody else connect.
/// It leads to the main server, and to the copy once that has taken over, as a listener or a moved name would.</summary>
sealed record Side(string Name, bool Behind, Relay Address, Server Admin, Server Sees, Server Blind)
{
    public string Database => Admin.Database;
    public ITarget Target => ITarget.Of(Admin);
}

/// <summary>Two linked servers of one kind. After a failover the two change their parts, so each is killed by turns. One of the two targets has a copy
/// that is always complete, because each commit waits for it. The other has one that is behind.</summary>
abstract class Pair(Box a, Box b)
{
    public static readonly string[] Names = ["complete", "behind"];
    public Box Main { get; private set; } = a;
    public Box Copy { get; private set; } = b;
    public Side[] Sides { get; protected set; } = [];

    /// <summary>Makes both targets on the first server, and everything that a link needs.</summary>
    protected abstract Task<Side[]> MakeAsync();
    /// <summary>Copies both targets from the main server and waits until nothing is missing.</summary>
    public abstract Task LinkAsync();
    /// <summary>The copy receives nothing more. The main server goes on.</summary>
    public abstract Task FallBehindAsync(Side side);
    /// <summary>The last moment when both servers can be asked.</summary>
    public virtual Task BeforeTheKillAsync(Side side) => Task.CompletedTask;
    /// <summary>The copy becomes the main server, by hand, without asking the old one.</summary>
    protected abstract Task PromoteAsync(Side side);
    /// <summary>After the container has been started again: makes the target readable that the old main server still has.</summary>
    protected abstract Task OpenOldAsync(Side side);
    /// <summary>Removes what the old main server has, so that it can become the copy.</summary>
    protected abstract Task ForgetOldAsync();
    /// <summary>The target on one of the two servers, past the address.</summary>
    public abstract Server Direct(Box box, Side side);

    public static Pair Of(Box a, Box b) => a.Postgres ? new PostgresPair(a, b) : new SqlServerPair(a, b);

    public async Task SetUpAsync() => Sides = await MakeAsync();

    /// <summary>The same server as seen through an address of its own.</summary>
    protected static Side Through(string name, Server direct, Server sees, Server blind)
    {
        var address = new Relay(direct.Host, direct.Port);
        Server There(Server server) => server with { Host = "127.0.0.1", Port = address.Port };
        return new Side(name, name == Names[1], address, There(direct), There(sees), There(blind));
    }

    /// <summary>The copies take over, and the addresses lead to them.</summary>
    public async Task TakeOverAsync()
    {
        await Task.WhenAll(Sides.Select(async side =>
        {
            await PromoteAsync(side);
            side.Address.TargetPort = Direct(Copy, side).Port;
        }));
    }

    /// <summary>What the old main server still has, for each target. Afterwards it is ready to become the copy.</summary>
    public async Task<Dictionary<string, int>[]> OldMainComesBackAsync()
    {
        await Main.StartAsync();
        var rows = await Task.WhenAll(Sides.Select(async side =>
        {
            await OpenOldAsync(side);
            return await ITarget.Of(Direct(Main, side)).TruthAsync(null);
        }));
        await ForgetOldAsync();
        (Main, Copy) = (Copy, Main);
        return rows;
    }

    /// <summary>Only SQL Server has something that such a backup changes.</summary>
    public virtual Task BackUpLogAsync(Side side) => Task.CompletedTask;

    public static async Task UntilAsync(string what, Func<Task<bool>> there, int seconds = 90)
    {
        Exception? last = null;
        for (var waited = System.Diagnostics.Stopwatch.StartNew(); ; await Task.Delay(100))
        {
            try { if (await there()) return; }
            catch (Exception error) when (error is System.Data.Common.DbException or InvalidOperationException) { last = error; }
            if (waited.Elapsed.TotalSeconds > seconds) throw new TimeoutException($"Not after {seconds} seconds: {what}. {last?.Message}");
        }
    }
}
