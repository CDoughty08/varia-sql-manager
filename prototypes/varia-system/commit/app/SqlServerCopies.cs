/// <summary>Failovers of SQL Server after which the marks of a restore are the same although a confirmed load is gone.</summary>
static class SqlServerCopies
{
    private const string Log = "last_log_backup_lsn", Fork = "recovery_fork_guid";

    /// <summary>A is the main server, and B takes over. A load is confirmed on B. B dies before A has heard of it, and A is the main server again. B becomes its
    /// copy, once anew and once in its old group. Then A dies, and B takes over again. No copy was behind.</summary>
    public static async Task SameMarkerAsync(Proof proof, SqlServerPair pair)
    {
        // In the last round, B also backs up its log before the load.
        const int rounds = 5;
        pair.BothComplete();
        var (anew, goesOn) = (pair.Sides[0], pair.Sides[1]);
        var ends = new List<(Side Side, bool BackedUp, bool There, bool Gone, string[] Changed, bool SameDate, bool SameStart, string[] Later)>();
        for (int i = 0; i <= rounds; i++)
        {
            await pair.LinkAsync();
            await Task.WhenAll(pair.Sides.Select(pair.BeforeTheKillAsync));
            await pair.Main.KillAsync();
            await pair.TakeOverAsync();
            var confirmed = new List<(Side Side, string Step, OldTransaction Old, string Date, bool There)>();
            foreach (var side in pair.Sides)
            {
                if (i == rounds) await BackUpLogAsync(side);
                var sees = new SqlServerTarget(side.Sees);
                var (step, old) = await LoadAsync(sees);
                confirmed.Add((side, step, old, await DateAsync(sees), await sees.CountAsync(step) == WorkerSettings.Rows));
            }
            await pair.OldMainTakesOverAsync(anew, goesOn);
            // It is used, so its log goes on.
            foreach (var side in pair.Sides) await LoadAsync(new SqlServerTarget(side.Sees));
            await pair.CopyAgainAsync(anew, goesOn);
            await Task.WhenAll(pair.Sides.Select(pair.BeforeTheKillAsync));
            await pair.Main.KillAsync();
            await pair.TakeOverAsync();
            foreach (var (side, step, old, date, there) in confirmed)
            {
                var sees = new SqlServerTarget(side.Sees);
                bool gone = await sees.CountAsync(step) == 0;
                string[] changed = await sees.WhatChangedAsync(old), later = changed;
                bool sameDate = await DateAsync(sees) == date, sameStart = (string)(await sees.ScalarAsync($"SELECT {SqlServerTarget.Start}"))! == old.Started;
                if (i == rounds)
                {
                    // The next backups of the log, as every few minutes elsewhere.
                    for (int j = 0; j < 20 && later.Contains(Log); j++) { await LoadAsync(sees); await BackUpLogAsync(side); later = await sees.WhatChangedAsync(old); }
                }
                ends.Add((side, i == rounds, there, gone, changed, sameDate, sameStart, later));
            }
            await pair.OldMainComesBackAsync();
        }
        foreach (var (side, name) in new[] { (anew, "it became a copy anew"), (goesOn, "it became a copy in its old group") })
        {
            var some = ends.Where(one => one.Side == side && !one.BackedUp).ToList();
            int gone = some.Count(one => one.There && one.Gone), same = some.Count(one => one.Changed.Length == 0), dates = some.Count(one => one.SameDate);
            // Now and then the old main server comes back with a new guid. Then its copy has that too, and it reveals the load.
            proof.Case($"a limit: a server took over, {name}, and takes over again: a confirmed load is gone, and the server and its marks of a restore can be the same", gone == rounds && same > 0 && some.All(one => one.Changed is [] or [Fork]), $"{gone} of {rounds} are gone, {same} with the same name, {Fork} and {Log}");
            proof.Case($"the date of the database {(side == anew ? "reveals that" : "does not reveal it if")} {name}", dates == (side == anew ? 0 : rounds), $"create_date is the same {dates} of {rounds} times, and the start of the server {some.Count(one => one.SameStart)} times");
        }
        var backed = ends.Where(one => one.BackedUp).ToList();
        string Tell(string[] changed) => changed.Length == 0 ? "nothing" : string.Join(" and ", changed);
        proof.Case("a lower last_log_backup_lsn reveals such a load only until the log has been backed up again", backed.All(one => one is { There: true, Gone: true } && one.Changed.Contains(Log) && !one.Later.Contains(Log)) && backed.Any(one => one.Later.Length == 0), string.Join("; ", backed.Select(one => $"first {Tell(one.Changed)}, later {Tell(one.Later)}")));
    }

    private static async Task<(string Step, OldTransaction Old)> LoadAsync(SqlServerTarget target)
    {
        string step = Guid.NewGuid().ToString("N");
        await using var load = await target.BeginAsync(step, step);
        await load.AddRowsAsync(0, WorkerSettings.Rows);
        var old = (await load.LookInsideAsync()).Old;
        var (outcome, why) = await load.CommitAsync();
        return outcome == Outcome.Committed ? (step, old) : throw new InvalidOperationException($"The load was not confirmed: {why}");
    }

    private static Task BackUpLogAsync(Side side) => new SqlServerTarget(side.Admin).ScalarAsync($"BACKUP LOG [{side.Database}] TO DISK = 'NUL'");

    /// <summary>When this server got the database. Every login that may use it can read that.</summary>
    private static async Task<string> DateAsync(SqlServerTarget target) => (string)(await target.ScalarAsync("SELECT CONVERT(varchar(23), create_date, 126) FROM sys.databases WHERE database_id = DB_ID()"))!;
}
