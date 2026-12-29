/// <summary>Failovers of SQL Server after which a confirmed load is gone and little or nothing reveals it.</summary>
static class SqlServerCopies
{
    private const string Log = "last_log_backup_lsn", Fork = "recovery_fork_guid";

    /// <summary>The copy dies or stops, the main server goes on alone, as it does by default, and confirms a load. Then the main server dies, and the copy takes over. It was
    /// complete when it last heard something, so a synchronous one does not know that it is behind.</summary>
    public static async Task AwayAsync(Proof proof, SqlServerPair pair)
    {
        // By turns killed and stopped.
        const int rounds = 4;
        pair.Watch = null;
        var ends = new List<(Side Side, bool Early, bool Gone, string[] Changed)>();
        // After the next failover the server that had the load is the main one again.
        List<(Side Side, string Step, OldTransaction Old)> before = [];
        var back = new List<(Side Side, bool Gone, string[] Changed)>();
        for (int i = 0; i < rounds; i++)
        {
            await pair.LinkAsync();
            await pair.GoOnAloneAsync(pair.Sides[0]);
            await Task.WhenAll(pair.Sides.Select(pair.BeforeTheKillAsync));
            var loads = new List<(Side Side, string Early, string Late, OldTransaction Old)>();
            foreach (var side in pair.Sides)
            {
                var (early, _) = await LoadAsync(new SqlServerTarget(side.Sees));
                await Pair.UntilAsync("the copy has the first load", async () => await new SqlServerTarget(pair.Direct(pair.Copy, side)).CountAsync(early) == WorkerSettings.Rows);
                loads.Add((side, early, "", null!));
            }
            bool killed = i % 2 == 0;
            await (killed ? pair.Copy.KillAsync() : pair.Copy.PauseAsync());
            for (int j = 0; j < loads.Count; j++)
            {
                await pair.MissesCopyAsync(loads[j].Side);
                var (late, old) = await LoadAsync(new SqlServerTarget(loads[j].Side.Sees));
                loads[j] = loads[j] with { Late = late, Old = old };
            }
            await pair.Main.KillAsync();
            await (killed ? pair.Copy.StartAsync() : pair.Copy.GoOnAsync());
            await pair.TakeOverAsync();
            foreach (var (side, early, late, old) in loads)
            {
                var sees = new SqlServerTarget(side.Sees);
                ends.Add((side, await sees.CountAsync(early) == WorkerSettings.Rows, await sees.CountAsync(late) == 0, await sees.WhatChangedAsync(old)));
            }
            foreach (var (side, step, old) in before)
            {
                var sees = new SqlServerTarget(side.Sees);
                back.Add((side, await sees.CountAsync(step) == 0, await sees.WhatChangedAsync(old)));
            }
            before = [.. loads.Select(one => (one.Side, one.Late, one.Old))];
            await pair.OldMainComesBackAsync();
        }
        foreach (var side in pair.Sides)
        {
            var some = ends.Where(one => one.Side == side).ToList();
            int gone = some.Count(one => one.Early && one.Gone), same = some.Count(one => !one.Changed.Contains(Fork));
            string detail = $"{gone} of {rounds} are gone, {same} with the same {Fork}; changed: {string.Join("; ", some.Select(one => Tell(one.Changed)))}";
            if (side.Behind) proof.Case($"an asynchronous copy was away and takes over: a confirmed load is gone, and the {Fork} is new", gone == rounds && same == 0, detail);
            else proof.Case($"a limit: a synchronous copy was away, the main server went on alone, and the copy takes over: a confirmed load is gone, and the {Fork} is the same", gone == rounds && same == rounds && some.All(one => one.Changed is ["server"]), detail);
            var later = back.Where(one => one.Side == side).ToList();
            gone = later.Count(one => one.Gone);
            int unseen = later.Count(one => one.Changed.Length == 0);
            detail = $"{gone} of {later.Count} are gone, nothing reveals {unseen}; changed: {string.Join("; ", later.Select(one => Tell(one.Changed)))}";
            if (side.Behind) proof.Case($"after the next failover the {Fork} still reveals the load that the asynchronous copy did not have", gone == later.Count && later.All(one => one.Changed.Contains(Fork)), detail);
            else proof.Case("a limit: after the next failover the first server answers again, and nothing reveals the load that the synchronous copy did not have", gone == rounds - 1 && unseen == rounds - 1, detail);
        }
    }

    private static string Tell(string[] changed) => changed.Length == 0 ? "nothing" : string.Join(" and ", changed);

    /// <summary>An administrator ends the connection of a commit that waits for its copy, which has stopped. One target waits for the copy without an end, the other
    /// goes on alone after a while.</summary>
    public static async Task EndedAsync(Proof proof, SqlServerPair pair, CoordinatorHost coordinator)
    {
        const int count = 5;
        pair.Watch = null;
        await pair.LinkAsync();
        var (waits, alone) = (pair.Sides[0], pair.Sides[1]);
        await pair.GoOnAloneAsync(alone);
        await Task.WhenAll(pair.Sides.Select(pair.BeforeTheKillAsync));
        bool dead = false;
        TaskCompletionSource there = new(TaskCreationOptions.RunContinuationsAsynchronously), go = new(TaskCreationOptions.RunContinuationsAsynchronously);
        Way person = Way.All[0];
        var loads = pair.Sides.SelectMany(side => Enumerable.Range(0, count).Select(_ =>
        {
            var noted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var run = new StepRun(coordinator, side.Sees, person) { UntilThere = () => dead ? there.Task : Task.CompletedTask };
            var running = Task.Run(() => run.RunAsync(atPoint: (_, said) => { if (said != "noted") return Task.CompletedTask; noted.TrySetResult(); return go.Task; }));
            return (Side: side, Run: run, Noted: noted.Task, Running: running);
        })).ToList();
        await Task.WhenAll(loads.Select(one => one.Noted)).WaitAsync(TimeSpan.FromSeconds(60));
        await pair.Copy.PauseAsync();
        go.SetResult();
        // The administrator is not in a database of the group, because that may soon refuse everybody.
        var admin = new SqlServerTarget(pair.Direct(pair.Main, waits) with { Database = "master" });
        await Task.WhenAll(loads.Select(async one =>
        {
            int session = int.Parse((await coordinator.ReadAsync(one.Run.Attempts[0])).Old!.Connection!.Split(' ')[0]);
            await Pair.UntilAsync("the commit waits for the copy", async () => await admin.ScalarAsync("SELECT count(*) FROM sys.dm_exec_requests WHERE session_id = @session AND wait_type = 'HADR_SYNC_COMMIT'", ("@session", session)) is 1, 20);
            await admin.ScalarAsync($"KILL {session}");
        }));
        async Task<int> SettledAsync(Side side)
        {
            int settled = 0;
            foreach (var one in loads.Where(one => one.Side == side)) if (await coordinator.ReadAsync(one.Run.Attempts[0]) is { State: State.Unknown, Decision: Decision.Loaded }) settled++;
            return settled;
        }
        await Pair.UntilAsync("the main server goes on alone, and Rune settles the loads", async () => await SettledAsync(alone) == count, 40);
        int waiting = count - await SettledAsync(waits);
        dead = true;
        await pair.Main.KillAsync();
        // It dies too, because it would still find in its memory what had been sent to it while it had stopped. Now and then it reads some of that
        // before it is dead, and then it has those loads. So the loads are judged by what the copy has, and not all of them need to be gone.
        await pair.Copy.KillAsync();
        await pair.Copy.StartAsync();
        await pair.TakeOverAsync();
        there.SetResult();
        await Task.WhenAll(loads.Select(one => one.Running)).WaitAsync(TimeSpan.FromSeconds(120));
        async Task<(Verdict Verdict, string What)[]> JudgeAsync(Side side) => await Task.WhenAll(loads.Where(one => one.Side == side).Select(one => Checker.JudgeAsync(coordinator, side.Target, one.Run, person)));
        static int Of(IEnumerable<(Verdict Verdict, string What)> some, Verdict verdict) => some.Count(one => one.Verdict == verdict);
        var asked = await JudgeAsync(waits);
        proof.Case("the connection of a commit that waits for its copy is ended, and the copy takes over without it: Rune does not settle it before, and a person is asked", waiting == count && Of(asked, Verdict.Unknown) > 0 && Of(asked, Verdict.Unknown) + Of(asked, Verdict.Right) == count, $"{waiting} of {count} were not settled before the failover, and {Of(asked, Verdict.Unknown)} wait for a person after it. The copy had {Of(asked, Verdict.Right)} all the same, and these are loaded once");
        var lost = await JudgeAsync(alone);
        proof.Case("a limit: the same with REQUIRED_SYNCHRONIZED_SECONDARIES_TO_COMMIT = 0: the main server goes on alone, Rune settles the load as loaded, and it is lost without a word", Of(lost, Verdict.Wrong) > 0 && lost.All(one => one is { Verdict: Verdict.Right } || one is { Verdict: Verdict.Wrong } && one.What.Contains("counts as loaded and has no rows")), $"{Of(lost, Verdict.Wrong)} of {count}. The copy had {Of(lost, Verdict.Right)} all the same");
        await pair.OldMainComesBackAsync();
    }

    /// <summary>A is the main server, and B takes over. A load is confirmed on B. B dies before A has heard of it, and A is the main server again. B becomes its
    /// copy, once anew and once in its old group. Then A dies, and B takes over again. No copy was behind.</summary>
    public static async Task SameMarkerAsync(Proof proof, SqlServerPair pair)
    {
        // In the last round, B also backs up its log before the load.
        const int rounds = 5;
        pair.BothComplete();
        var (anew, goesOn) = (pair.Sides[0], pair.Sides[1]);
        var ends = new List<(Side Side, bool BackedUp, bool There, bool Gone, string[] Changed, bool SameDate, bool SameStart, string[] Later)>();
        int refused = 0;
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
            bool inGroup = await pair.CopyAgainAsync(anew, goesOn);
            if (!inGroup) refused++;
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
                // Without its old group there was nothing to try.
                if (side == anew || inGroup) ends.Add((side, i == rounds, there, gone, changed, sameDate, sameStart, later));
            }
            await pair.OldMainComesBackAsync();
        }
        foreach (var (side, name) in new[] { (anew, "it became a copy anew"), (goesOn, "it became a copy in its old group") })
        {
            var some = ends.Where(one => one.Side == side && !one.BackedUp).ToList();
            int tried = some.Count, gone = some.Count(one => one.There && one.Gone), same = some.Count(one => one.Changed.Length == 0), dates = some.Count(one => one.SameDate);
            bool enough = side == anew ? tried == rounds : tried >= 3;
            // Now and then the old main server comes back with a new guid. Then its copy has that too, and it reveals the load.
            proof.Case($"a limit: a server took over, {name}, and takes over again: a confirmed load is gone, and the server and its marks of a restore can be the same", enough && gone == tried && same > 0 && some.All(one => one.Changed is [] or [Fork]), $"{gone} of {tried} are gone, {same} with the same name, {Fork} and {Log}{(side == anew || refused == 0 ? "" : $". SQL Server did not let the server back into its group {refused} times, and these are not counted")}");
            proof.Case($"the date of the database {(side == anew ? "reveals that" : "does not reveal it if")} {name}", enough && dates == (side == anew ? 0 : tried), $"create_date is the same {dates} of {tried} times, and the start of the server {some.Count(one => one.SameStart)} times");
        }
        var backed = ends.Where(one => one.BackedUp).ToList();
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
