using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net.Sockets;

/// <summary>Where a load is when its main server is killed. ConfirmedEarly: before the copy fell behind. ConfirmedLate: after that. Racing: its commit is let go
/// a few ms around the kill. WaitsForCopy: the main server has the commit and waits for its copy, which has stopped. ReplyLate: the reply is on
/// its way and arrives after the copy has taken over. Stalled: the same, but the worker's machine has stopped, so its attempt is Unknown by then.</summary>
enum Moment { ConfirmedEarly, ConfirmedLate, HalfLoaded, Loaded, SqlRunning, Noted, CommitOnItsWay, Racing, WaitsForCopy, CommitDone, ReplyLate, Stalled }

/// <summary>The main server is killed while commits are on their way, and its copy takes over. The loads, the workers, the coordinator and the checker are
/// those of the other parts.</summary>
sealed class Failover(Proof proof, Pair pair, CoordinatorHost coordinator)
{
    private const int Racers = 6;

    /// <summary>One load of one failover. Moved: what the login of the step finds changed on the copy.</summary>
    private sealed record Result(int Round, Side Side, Moment Moment, Way Way, StepRun Run, Attempt First, Verdict Verdict, string What, int OnOldMain, int OnCopy, string[] Moved, Sight Sight, string Story);

    private sealed class Load(Moment moment, Way way, StepRun run)
    {
        public Moment Moment => moment;
        public Way Way => way;
        public StepRun Run => run;
        public Machine? Machine;
        public Task Running = Task.CompletedTask;
        /// <summary>It is at its moment, and stays there until somebody lets it go.</summary>
        public readonly TaskCompletionSource Ready = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    private readonly ConcurrentBag<Result> _results = [];
    private readonly List<double> _away = [];
    private int _turn;
    /// <summary>How long the last server took to die, in ms.</summary>
    private double _dying = 100;

    public static async Task AllAsync(Proof proof, Box a, Box b, int rounds)
    {
        var pair = Pair.Of(a, b);
        await pair.SetUpAsync();
        proof.Say(await pair.Sides[0].Target.VersionAsync());
        await using var coordinator = await CoordinatorHost.StartAsync();
        var failover = new Failover(proof, pair, coordinator);
        for (int round = 0; round < rounds; round++) await failover.RoundAsync(round);
        failover.Judge();
    }

    private static WorkerSettings Settings(Moment moment, Way way, Side side) => new(null!, 0, "", "", "", way.Replace, way.Choice == Choice.MarkerCheck,
        // Marked, so permission comes before it. Its later attempts run it to its end.
        Sql: moment != Moment.SqlRunning ? null : side.Target is PostgresTarget ? "SELECT pg_sleep(3)" : "WAITFOR DELAY '00:00:03'", Marked: moment == Moment.SqlRunning ? true : null);

    private async Task RoundAsync(int round)
    {
        var clock = Stopwatch.StartNew();
        await pair.LinkAsync();
        proof.Say($"failover {round + 1}: linked after {clock.ElapsedMilliseconds} ms");
        var killed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var there = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        // In every other failover the copy stops for a moment, so that commits wait for it when the main server dies.
        bool copyStops = round % 2 == 1;

        Load Begin(Side side, Moment moment)
        {
            var way = Way.All[Interlocked.Increment(ref _turn) % Way.All.Length];
            var run = new StepRun(coordinator, way.Sees ? side.Sees : side.Blind, way) { UntilThere = () => there.Task };
            var load = new Load(moment, way, run);
            load.Running = Task.Run(() => run.RunAsync(special: Settings(moment, way, side), atPoint: (machine, said) => AtPointAsync(load, machine, said, killed.Task)));
            return load;
        }

        async Task<List<Load>> BeginAsync(Side side)
        {
            async Task<Load[]> ConfirmAsync(Moment moment)
            {
                Load[] loads = [Begin(side, moment), Begin(side, moment)];
                await Task.WhenAll(loads.Select(load => load.Running));
                return loads;
            }
            var loads = new List<Load>(await ConfirmAsync(Moment.ConfirmedEarly));
            if (side.Behind)
            {
                var copy = ITarget.Of(pair.Direct(pair.Copy, side));
                foreach (var load in loads)
                    for (var waited = Stopwatch.StartNew(); await copy.CountAsync(load.Run.Step) < WorkerSettings.Rows; await Task.Delay(20))
                        if (waited.Elapsed.TotalSeconds > 60) throw new TimeoutException("The copy did not get the first loads.");
                await pair.FallBehindAsync(side);
            }
            loads.AddRange(await ConfirmAsync(Moment.ConfirmedLate));
            Moment[] held = [Moment.HalfLoaded, Moment.Loaded, Moment.SqlRunning, Moment.Noted, Moment.CommitOnItsWay, Moment.CommitDone, Moment.ReplyLate, Moment.Stalled, Moment.Stalled, .. Enumerable.Repeat(copyStops && !side.Behind ? Moment.WaitsForCopy : Moment.Racing, Racers)];
            var waiting = held.Select(moment => Begin(side, moment)).ToList();
            await Task.WhenAll(waiting.Select(load => load.Ready.Task.WaitAsync(TimeSpan.FromSeconds(60))));
            return [.. loads, .. waiting];
        }
        var bySide = await Task.WhenAll(pair.Sides.Select(BeginAsync));
        var all = bySide.SelectMany(loads => loads).ToList();

        if (copyStops)
        {
            await pair.Copy.PauseAsync();
            foreach (var load in all.Where(load => load.Moment == Moment.WaitsForCopy)) load.Machine!.Database.Set(Line.Pass);
            await Task.Delay(300);
        }
        // The command needs a moment until the server is dead. So the commits are let go one after another around the time that it took before.
        using var probe = new TcpClient();
        await probe.ConnectAsync(pair.Direct(pair.Main, pair.Sides[0]).Host, pair.Direct(pair.Main, pair.Sides[0]).Port);
        var away = Stopwatch.StartNew();
        var dying = Task.Run(async () =>
        {
            try { while (await probe.GetStream().ReadAsync(new byte[256]) > 0) { } } catch (IOException) { }
            return away.Elapsed.TotalMilliseconds;
        });
        var racing = Task.WhenAll(all.Where(load => load.Moment == Moment.Racing).OrderBy(load => load.Way.Name).Select(async (load, i) => { await Task.Delay(Math.Max(0, (int)_dying + (i - Racers / 2) * 8)); load.Machine!.Database.Set(Line.Pass); }));
        await pair.Main.KillAsync();
        await racing;
        _dying = await dying;
        // What was on its way to the dead server is lost, and so is what it had just answered.
        foreach (var load in all.Where(load => load.Moment is Moment.CommitOnItsWay or Moment.CommitDone)) { load.Machine!.Database.Cut(); load.Machine.Database.Set(Line.Pass); }
        killed.SetResult();
        if (copyStops) await pair.Copy.GoOnAsync();
        await pair.TakeOverAsync();
        lock (_away) _away.Add(away.Elapsed.TotalSeconds);
        there.SetResult();
        foreach (var load in all.Where(load => load.Moment == Moment.ReplyLate)) load.Machine!.Database.Set(Line.Pass);
        // Early for one of them and late for the other, so that the old worker comes back before and after somebody decided.
        var thawing = Task.WhenAll(all.Where(load => load.Moment == Moment.Stalled).Select(async (load, i) => { await coordinator.UntilOverAsync(load.Run.Attempts[0]); await Task.Delay(i % 2 == 0 ? 0 : 4000); load.Machine!.Database.Set(Line.Pass); load.Machine.Thaw(); }));
        await Task.WhenAll([thawing, .. all.Select(load => load.Running)]);
        long done = clock.ElapsedMilliseconds;

        var old = await pair.OldMainComesBackAsync();
        for (int i = 0; i < pair.Sides.Length; i++)
            foreach (var load in bySide[i]) _results.Add(await JudgeAsync(round, pair.Sides[i], load, old[i]));
        proof.Say($"failover {round + 1}: the copy took over {_away[^1]:0.0} s after the kill, which took {_dying:0} ms, the loads ended after {done} ms, all after {clock.ElapsedMilliseconds} ms");
    }

    private static Task AtPointAsync(Load load, Machine machine, string said, Task killed)
    {
        load.Machine = machine;
        async Task HoldAsync(Direction way, bool freeze = false)
        {
            var caught = machine.Database.HoldNext(way);
            _ = Task.Run(async () => { await caught; if (freeze) await machine.FreezeAsync(); load.Ready.SetResult(); });
            await Task.CompletedTask;
        }
        Task StayAsync() { load.Ready.TrySetResult(); return killed; }
        switch (load.Moment, said)
        {
            case (Moment.HalfLoaded, "half") or (Moment.Loaded, "loaded") or (Moment.Noted, "noted") or (Moment.SqlRunning, "ran"): return StayAsync();
            case (Moment.SqlRunning, "asking"):
                _ = Task.Run(async () => { while (!machine.Said.Contains("sending")) await Task.Delay(10); load.Ready.TrySetResult(); });
                return Task.CompletedTask;
            case (Moment.CommitOnItsWay or Moment.Racing or Moment.WaitsForCopy, "noted"): return HoldAsync(Direction.Request);
            case (Moment.CommitDone or Moment.ReplyLate, "noted"): return HoldAsync(Direction.Reply);
            case (Moment.Stalled, "noted"): return HoldAsync(Direction.Reply, freeze: true);
            default: return Task.CompletedTask;
        }
    }

    private async Task<Result> JudgeAsync(int round, Side side, Load load, Dictionary<string, int> oldMain)
    {
        var (verdict, what) = await Checker.JudgeAsync(coordinator, side.Target, load.Run, load.Way, oldMain);
        var first = await coordinator.ReadAsync(load.Run.Attempts[0]);
        int onCopy = (await side.Target.TruthAsync(load.Run.Step)).GetValueOrDefault(first.Id);
        // As the login of the step sees it.
        var step = ITarget.Of(load.Way.Sees ? side.Sees : side.Blind);
        var (moved, sight) = first.Old is null ? ([], Sight.CannotSee) : (await step.WhatChangedAsync(first.Old), await step.LookAsync(first.Old));
        lock (load.Run.Story) return new Result(round, side, load.Moment, load.Way, load.Run, first, verdict, what, oldMain.GetValueOrDefault(first.Id), onCopy, moved, sight, string.Join(" | ", load.Run.Story));
    }

    private void Judge()
    {
        foreach (var side in pair.Sides)
        {
            var those = _results.Where(result => result.Side == side).ToList();
            foreach (var group in those.GroupBy(result => result.Moment).OrderBy(group => group.Key))
                proof.Say($"{side.Name}, {group.Key}: {group.Count()} loads; first {Count(group, one => one.Run.FirstState)}; {Count(group, one => one.Verdict)}; on the old main server {group.Count(one => one.OnOldMain > 0)}, on the copy {group.Count(one => one.OnCopy > 0)}; changed {Count(group, one => one.Moved.Length == 0 ? "nothing" : string.Join("+", one.Moved))}; {Count(group, one => one.Sight)}");
            foreach (var one in those.Where(one => one.Verdict == Verdict.Wrong).Take(10)) proof.Say($"{side.Name}, {one.Moment}, {one.Way.Name}: {one.What}. {one.Story}");
        }
        proof.Case("draft", true);
    }

    private static string Count<T>(IEnumerable<Result> some, Func<Result, T> what) where T : notnull => string.Join(", ", some.GroupBy(what).OrderByDescending(group => group.Count()).Select(group => $"{group.Count()} {group.Key}"));
}
