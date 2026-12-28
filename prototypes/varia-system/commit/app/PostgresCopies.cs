using System.Diagnostics;
using Npgsql;

/// <summary>A commit of PostgreSQL that waits for its copy: what can end the waiting, and what is then there after a failover.</summary>
static class PostgresCopies
{
    private const int Loads = 5;

    /// <summary>The copy receives nothing more, so every commit of the first target waits. Then the main server is killed.</summary>
    public static async Task WaitingAsync(Proof proof, PostgresPair pair)
    {
        await pair.LinkAsync();
        var side = pair.Sides[0];
        await pair.FallBehindAsync(side);
        var admin = (PostgresTarget)side.Target;
        const string local = "SET synchronous_commit = local";
        (string Name, string? Sql, bool Looks, int Timeout, string? Ends)[] ways =
        [
            ("nothing ends the waiting", null, true, 30, null),
            ("SQL of your own switches the waiting off, and Rune does not set it back", local, false, 30, null),
            ("SQL of your own switches the waiting off, and Rune sets it back before the commit", local, true, 30, null),
            ("an administrator cancels the request", null, true, 30, "pg_cancel_backend"),
            ("an administrator ends the connection", null, true, 30, "pg_terminate_backend"),
            ("the driver's own time runs out", null, true, 2, null)
        ];
        var loads = new List<(int Way, string Step, ILoad Load, Task<(Outcome Outcome, string? Why)> Commit)>();
        for (int way = 0; way < ways.Length; way++)
            for (int i = 0; i < Loads; i++)
            {
                var (_, sql, looks, timeout, ends) = ways[way];
                string step = Guid.NewGuid().ToString("N");
                var load = await new PostgresTarget(side.Sees) { Timeout = timeout }.BeginAsync(step, step);
                await load.AddRowsAsync(0, WorkerSettings.Rows);
                if (sql is not null) await load.RunAsync(sql, false);
                var old = (await load.LookInsideAsync()).Old;
                // As if Rune had looked before the SQL and not after it.
                if (!looks) await load.RunAsync(sql!, false);
                var commit = Task.Run(load.CommitAsync);
                if (ends is not null)
                {
                    int process = int.Parse(old.Connection!.Split(' ')[0]);
                    await Pair.UntilAsync("the commit waits for the copy", async () => await admin.ScalarAsync("SELECT count(*) FROM pg_stat_activity WHERE pid = @process AND wait_event = 'SyncRep'", ("process", process)) is 1L);
                    await admin.ScalarAsync($"SELECT {ends}(@process)", ("process", process));
                }
                loads.Add((way, step, load, commit));
            }
        await Task.Delay(TimeSpan.FromSeconds(6));
        var early = loads.Select(one => one.Commit.IsCompleted).ToList();
        await pair.Main.KillAsync();
        var ended = await Task.WhenAll(loads.Select(one => one.Commit.WaitAsync(TimeSpan.FromSeconds(60))));
        await pair.TakeOverAsync();
        for (int way = 0; way < ways.Length; way++)
        {
            int confirmed = 0, before = 0, there = 0;
            for (int i = 0; i < loads.Count; i++)
            {
                if (loads[i].Way != way) continue;
                if (ended[i].Outcome == Outcome.Committed) confirmed++;
                if (early[i]) before++;
                if (await admin.CountAsync(loads[i].Step) > 0) there++;
            }
            string detail = $"{confirmed} of {Loads} confirmed, {before} ended before the kill, {there} on the copy";
            proof.Say($"a commit waits for its copy, {ways[way].Name}: {detail}, such as {ended[loads.FindIndex(one => one.Way == way)]}");
        }
        foreach (var one in loads) await one.Load.DisposeAsync();
        await pair.OldMainComesBackAsync();
    }
}
