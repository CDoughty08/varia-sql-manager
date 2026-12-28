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
        // This lets go every commit that still waits, so it comes after what was counted.
        var emptied = await EmptiedAsync(side);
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
        int silent = emptied.Count(one => one.Said is { Outcome: Outcome.Committed, Why: null }), kept = 0;
        foreach (var (step, _) in emptied) if (await admin.CountAsync(step) > 0) kept++;
        proof.Case("a limit: an administrator empties synchronous_standby_names while a commit waits for its copy, and it is confirmed without a warning", silent == Loads && kept == 0, $"{silent} of {Loads} confirmed without a warning, {kept} on the copy");
        foreach (var one in loads) await one.Load.DisposeAsync();
        await pair.OldMainComesBackAsync();
    }

    /// <summary>What an administrator does when a copy is gone for longer: the server no longer waits for one.</summary>
    private static async Task<List<(string Step, (Outcome Outcome, string? Why) Said)>> EmptiedAsync(Side side)
    {
        var admin = (PostgresTarget)side.Target;
        var some = new List<(string Step, ILoad Load, Task<(Outcome Outcome, string? Why)> Commit)>();
        for (int i = 0; i < Loads; i++)
        {
            string step = Guid.NewGuid().ToString("N");
            var load = await new PostgresTarget(side.Sees).BeginAsync(step, step);
            await load.AddRowsAsync(0, WorkerSettings.Rows);
            await load.LookInsideAsync();
            some.Add((step, load, Task.Run(load.CommitAsync)));
            await Pair.UntilAsync("the commit waits for the copy", async () => await admin.ScalarAsync("SELECT count(*) FROM pg_stat_activity WHERE application_name = @step AND wait_event = 'SyncRep'", ("step", step)) is 1L);
        }
        await admin.ScalarAsync("ALTER SYSTEM SET synchronous_standby_names = ''");
        await admin.ScalarAsync("SELECT pg_reload_conf()");
        var said = new List<(string, (Outcome, string?))>();
        foreach (var (step, load, commit) in some)
        {
            said.Add((step, await commit.WaitAsync(TimeSpan.FromSeconds(20))));
            await load.DisposeAsync();
        }
        return said;
    }

    /// <summary>An administrator ends the connection of a commit that waits for its copy. The load is Unknown, and the server says "committed" although the
    /// copy does not have it. Every second time the line to the server is cut first.</summary>
    public static async Task EndedAsync(Proof proof, PostgresPair pair, CoordinatorHost coordinator)
    {
        await pair.LinkAsync();
        var side = pair.Sides[0];
        var admin = (PostgresTarget)side.Target;
        bool dead = false;
        var there = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Way person = Way.All[0], check = Way.All[7];

        async Task<List<(StepRun Run, Way Way, Task Running)>> EndAsync(Way way, string? mistake = null)
        {
            var some = new List<(StepRun Run, Way Way, Task Running)>();
            var ended = new List<Task>();
            for (int i = 0; i < Loads; i++)
            {
                bool cut = i % 2 == 1;
                var run = new StepRun(coordinator, way.Sees ? side.Sees : side.Blind, way, mistake) { UntilThere = () => dead ? there.Task : Task.CompletedTask };
                var done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                ended.Add(done.Task);
                async Task StrikeAsync(Machine machine)
                {
                    try
                    {
                        int process = int.Parse((await coordinator.ReadAsync(run.Attempts[0])).Old!.Connection!.Split(' ')[0]);
                        await Pair.UntilAsync("the commit waits for the copy", async () => await admin.ScalarAsync("SELECT count(*) FROM pg_stat_activity WHERE pid = @process AND wait_event = 'SyncRep'", ("process", process)) is 1L);
                        if (cut) { machine.Database.Cut(); await coordinator.UntilOverAsync(run.Attempts[0]); }
                        await admin.ScalarAsync("SELECT pg_terminate_backend(@process)", ("process", process));
                        done.SetResult();
                    }
                    catch (Exception error) { done.SetException(error); }
                }
                some.Add((run, way, Task.Run(() => run.RunAsync(atPoint: (machine, said) => { if (said == "noted") _ = Task.Run(() => StrikeAsync(machine)); return Task.CompletedTask; }))));
            }
            await Task.WhenAll(ended).WaitAsync(TimeSpan.FromSeconds(90));
            return some;
        }
        // How many are not settled. Without the right to ask, Rune may look before the connection is ended. Then it finds no rows, and a person is asked at once.
        async Task<int> OpenAsync(IEnumerable<(StepRun Run, Way Way, Task Running)> some)
        {
            int open = 0;
            foreach (var one in some) if (await coordinator.ReadAsync(one.Run.Attempts[0]) is { State: State.Unknown, Decision: Decision.None }) open++;
            return open;
        }
        async Task<(Verdict Verdict, string What)[]> JudgeAsync(IEnumerable<(StepRun Run, Way Way, Task Running)> some)
        {
            await Task.WhenAll(some.Select(one => one.Running)).WaitAsync(TimeSpan.FromSeconds(120));
            return await Task.WhenAll(some.Select(one => Checker.JudgeAsync(coordinator, admin, one.Run, one.Way)));
        }

        await pair.FallBehindAsync(side);
        var caughtUp = await EndAsync(person);
        await Task.Delay(TimeSpan.FromSeconds(3));
        int waited = await OpenAsync(caughtUp);
        await pair.CatchUpAsync(side);
        var right = await JudgeAsync(caughtUp);
        int settled = caughtUp.Count(one => one.Run is { FirstState: State.Unknown, FirstSettledByTarget: true });
        proof.Case("the connection of a commit that waits for its copy is ended: Rune settles it once the copy has it, without a person", waited == Loads && settled == Loads && right.All(one => one.Verdict == Verdict.Right), $"{waited} of {Loads} waited for the copy, then {settled} settled by the server, {right.Count(one => one.Verdict == Verdict.Right)} right");

        await pair.FallBehindAsync(side);
        var asks = await EndAsync(person);
        var checks = await EndAsync(check);
        var forgets = await EndAsync(person, StepRun.ForgetsCopy);
        // A load turns "off" into "on" for itself, so its commit waits all the same. This change must not wait for the copy.
        await admin.ScalarAsync($"SET synchronous_commit = local; ALTER DATABASE {side.Database} SET synchronous_commit = off");
        var off = await EndAsync(person);
        await Task.Delay(TimeSpan.FromSeconds(3));
        int offOpen = await OpenAsync(off);
        int asksOpen = await OpenAsync(asks), checksOpen = await OpenAsync(checks), forgetsOpen = await OpenAsync(forgets);
        dead = true;
        await pair.Main.KillAsync();
        await pair.TakeOverAsync();
        there.SetResult();
        foreach (var (name, some, open) in new[] { ("by a login that may ask", asks, asksOpen), ("by a check of your own without that right", checks, checksOpen), ("by a login that may ask, in a database with synchronous_commit = off", off, offOpen) })
        {
            var judged = await JudgeAsync(some);
            proof.Case($"the connection of a commit that waits for its copy is ended, and the copy takes over without it: a person is asked although the rows were seen {name}", open == Loads && judged.All(one => one.Verdict == Verdict.Unknown), $"{open} of {Loads} were not settled before the failover, and {judged.Count(one => one.Verdict == Verdict.Unknown)} wait for a person after it");
        }
        var lost = await JudgeAsync(forgets);
        proof.Case("left out: the connection of a commit that waits for its copy is ended, Rune believes the server, and the load is lost without a word", forgetsOpen == 0 && lost.All(one => one is { Verdict: Verdict.Wrong } && one.What.Contains("counts as loaded and has no rows")), $"{lost.Count(one => one.Verdict == Verdict.Wrong)} of {Loads}, such as: {lost[0].What}");
        await pair.OldMainComesBackAsync();
    }

    /// <summary>A server that takes over counts on from the last timeline that it knows. One that never heard of the last failover takes the same number again.</summary>
    public static async Task SameTimelineAsync(Proof proof, PostgresPair pair)
    {
        const int rounds = 3;
        int loads = 0, there = 0, gone = 0, sameTimeline = 0, otherStart = 0, otherStatistics = 0, restarted = 0;
        for (int i = 0; i < rounds; i++)
        {
            await pair.LinkAsync();
            await pair.Main.KillAsync();
            await pair.TakeOverAsync();
            var confirmed = new List<(Side Side, string Step, OldTransaction Old)>();
            foreach (var side in pair.Sides)
            {
                string step = Guid.NewGuid().ToString("N");
                var sees = new PostgresTarget(side.Sees);
                await using (var load = await sees.BeginAsync(step, step))
                {
                    await load.AddRowsAsync(0, WorkerSettings.Rows);
                    var old = (await load.LookInsideAsync()).Old;
                    if ((await load.CommitAsync()).Outcome == Outcome.Committed) confirmed.Add((side, step, old));
                }
                if (await sees.CountAsync(step) == WorkerSettings.Rows) there++;
                loads++;
            }
            foreach (var (side, _, old) in confirmed)
            {
                await pair.RestartCopyAsync(side);
                var sees = new PostgresTarget(side.Sees);
                if ((await sees.WhatChangedAsync(old)).SequenceEqual(["start"]) && await StatisticsAsync(sees) == Statistics(old)) restarted++;
            }
            await pair.OldMainTakesOverAsync();
            foreach (var (side, step, old) in confirmed)
            {
                var sees = new PostgresTarget(side.Sees);
                if (await sees.CountAsync(step) == 0) gone++;
                string[] changed = await sees.WhatChangedAsync(old);
                if (!changed.Contains("timeline") && !changed.Contains("system identifier")) sameTimeline++;
                if (changed.Contains("start")) otherStart++;
                if (await StatisticsAsync(sees) != Statistics(old)) otherStatistics++;
            }
        }
        proof.Case("an ordinary restart changes the start of the server and keeps the beginning of its statistics", restarted == loads, $"{restarted} of {loads}");
        proof.Case("a limit: the old main server never heard of the copy that took over, and takes over again: a confirmed load is gone and the timeline is the same", there == loads && gone == loads && sameTimeline == loads, $"{there} of {loads} were there before, {gone} are gone, {sameTimeline} with the same timeline and system identifier");
        proof.Case("the beginning of the statistics reveals a load that is gone although the timeline is the same", otherStatistics == loads && otherStart == loads, $"{otherStatistics} of {loads}, and the start {otherStart}");
    }

    // OldTransaction has the start and the beginning of the statistics in one text.
    private static string Statistics(OldTransaction old) => old.Started!.Split(' ')[1];
    private static async Task<string> StatisticsAsync(PostgresTarget target) => (string)(await target.ScalarAsync($"SELECT {PostgresTarget.Crash}"))!;
}
