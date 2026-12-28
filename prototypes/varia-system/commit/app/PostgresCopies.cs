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
        const string switches = "SQL of your own switches the waiting off";
        // Warned: the server confirms it, and only a warning tells that the copy may not have it.
        (string Name, string? Sql, bool Looks, int Timeout, string? Ends, bool Confirmed, bool Warned)[] ways =
        [
            ("a commit that waits for its copy is not confirmed", null, true, 30, null, false, false),
            ($"{switches}, and Rune sets it back before the commit", local, true, 30, null, false, false),
            ($"left out: {switches}, and the commit is confirmed without the copy", local, false, 30, null, true, false),
            ("a commit that waits for its copy is not confirmed if an administrator ends its connection", null, true, 30, "pg_terminate_backend", false, false),
            ("a limit: an administrator cancels a commit that waits for its copy, and it is confirmed with a warning", null, true, 30, "pg_cancel_backend", true, true),
            ("a limit: the driver's own time runs out for a commit that waits for its copy, and it is confirmed with a warning", null, true, 2, null, true, true)
        ];
        var loads = new List<(int Way, string Step, ILoad Load, Task<(Outcome Outcome, string? Why)> Commit)>();
        for (int way = 0; way < ways.Length; way++)
            for (int i = 0; i < Loads; i++)
            {
                var (_, sql, looks, timeout, ends, _, _) = ways[way];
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
            int confirmed = 0, warned = 0, there = 0;
            string? said = null;
            for (int i = 0; i < loads.Count; i++)
            {
                if (loads[i].Way != way) continue;
                // Only what was said while the main server lived.
                if (early[i] && ended[i].Outcome == Outcome.Committed) confirmed++;
                if (ended[i] is { Outcome: Outcome.Committed, Why: { } why }) { warned++; said = why; }
                if (await admin.CountAsync(loads[i].Step) > 0) there++;
            }
            proof.Case(ways[way].Name, confirmed == (ways[way].Confirmed ? Loads : 0) && warned == (ways[way].Warned ? Loads : 0) && there == 0, $"{confirmed} of {Loads} confirmed, {warned} with a warning, {there} on the copy{(said is null ? "" : $"; {said}")}");
        }
        foreach (var one in loads) await one.Load.DisposeAsync();
        await pair.OldMainComesBackAsync();
    }
}
