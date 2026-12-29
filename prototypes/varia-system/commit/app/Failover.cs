using System.Diagnostics;
using System.Net.Sockets;

/// <summary>Where a load is when its main server is killed. ConfirmedEarly: before the copy fell behind. ConfirmedLate: after that. Racing: its commit is let go
/// a few ms around the kill. WaitsForCopy: the main server has the commit and waits for its copy, which has stopped. ReplyLate: the reply is on
/// its way and arrives after the copy has taken over. Stalled: the same, but the worker's machine has stopped, so its attempt is Unknown by then.</summary>
enum Moment { ConfirmedEarly, ConfirmedLate, HalfLoaded, Loaded, SqlRunning, Noted, CommitOnItsWay, Racing, WaitsForCopy, CommitDone, ReplyLate, Stalled }

/// <summary>The main server is killed while commits are on their way, and its copy takes over. The loads, the workers, the coordinator and the checker are
/// those of the other parts.</summary>
sealed class Failover(Proof proof, Pair pair)
{
    private const int Racers = 6;

    /// <summary>A load to begin. Without a way, they take turns.</summary>
    private sealed record Plan(Moment Moment, Way? Way = null, string? Mistake = null);

    /// <summary>One load of one failover. OnOldMain, OnCopy: the rows of its first attempt. Changed: what the login of the step finds changed on the copy.
    /// Sight: what it is told there about the old transaction.</summary>
    private sealed record Result(int Round, Side Side, Moment Moment, Way Way, StepRun Run, Attempt First, Verdict Verdict, string What, int OnOldMain, int OnCopy, string[] Changed, Sight Sight, string Story)
    {
        /// <summary>The commit had been sent, or was let go, and no answer came before the server was dead.</summary>
        public bool CutOff => First.Old is not null && Run.FirstState == State.Unknown && Moment is not (Moment.SqlRunning or Moment.Noted);
    }

    private sealed class Load(Plan plan, Way way, StepRun run, CoordinatorHost coordinator)
    {
        public Plan Plan => plan;
        public Moment Moment => plan.Moment;
        public Way Way => way;
        public StepRun Run => run;
        public CoordinatorHost Coordinator => coordinator;
        public Machine? Machine;
        public Task Running = Task.CompletedTask;
        /// <summary>It is at its moment, and stays there until somebody lets it go.</summary>
        public readonly TaskCompletionSource Ready = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    private readonly List<double> _away = [];
    private CoordinatorHost _coordinator = null!, _hasty = null!;
    private int _turn, _round;
    /// <summary>How long the last server took to die, in ms.</summary>
    private double _dying = 100;

    public static async Task AllAsync(Proof proof, Box a, Box b, int rounds)
    {
        var pair = Pair.Of(a, b);
        await pair.SetUpAsync();
        proof.Say(await pair.Sides[0].Target.VersionAsync());
        await using var coordinator = await CoordinatorHost.StartAsync();
        await using var hasty = await CoordinatorHost.StartAsync(LateMistake);
        var failover = new Failover(proof, pair) { _coordinator = coordinator, _hasty = hasty };
        // As in the combinations: a server that has just started is slow at first, and a load would lose contact before its moment.
        await Task.WhenAll(pair.Sides.SelectMany(side => Enumerable.Range(0, 12).Select(_ => new StepRun(coordinator, side.Sees, Way.All[0]).RunAsync())));
        await failover.EachMomentAsync(rounds);
        await failover.MistakesAsync();
        await failover.BetweenAsync();
        if (pair is SqlServerPair servers)
        {
            await SqlServerCopies.AwayAsync(proof, servers);
            await SqlServerCopies.SameMarkerAsync(proof, servers);
            await SqlServerCopies.EndedAsync(proof, servers, coordinator);
        }
        if (pair is not PostgresPair postgres) return;
        await PostgresCopies.WaitingAsync(proof, postgres);
        await PostgresCopies.EndedAsync(proof, postgres, coordinator);
        await PostgresCopies.SameTimelineAsync(proof, postgres);
    }

    private const string LateMistake = StepRun.CountsLate, NumberMistake = StepRun.TrustsNumber;

    private static WorkerSettings Settings(Moment moment, Way way, Side side) => new(null!, 0, "", "", "", way.Replace, way.Choice == Choice.MarkerCheck,
        // Marked, so permission comes before it. Its later attempts run it to its end.
        Sql: moment != Moment.SqlRunning ? null : side.Target is PostgresTarget ? "SELECT pg_sleep(3)" : "WAITFOR DELAY '00:00:03'", Marked: moment == Moment.SqlRunning ? true : null);

    /// <summary>One failover of both targets. CopyStops: the copy stops for a moment before the kill, so that commits wait for it. BeforeAnybodyLooks: what happens
    /// on the copy once it has taken over, before a worker or a look comes.</summary>
    private async Task<List<Result>> FailOverAsync(Func<Side, Plan[]> plans, bool copyStops, Func<Side, IEnumerable<Load>, Task>? beforeAnybodyLooks = null)
    {
        int round = _round++;
        var clock = Stopwatch.StartNew();
        await pair.LinkAsync();
        long linked = clock.ElapsedMilliseconds;
        var killed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var there = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        Load Begin(Side side, Plan plan)
        {
            var way = plan.Way ?? Way.All[Interlocked.Increment(ref _turn) % Way.All.Length];
            var coordinator = plan.Mistake == LateMistake ? _hasty : _coordinator;
            var run = new StepRun(coordinator, way.Sees ? side.Sees : side.Blind, way, plan.Mistake) { UntilThere = () => there.Task };
            var load = new Load(plan, way, run, coordinator);
            load.Running = Task.Run(() => run.RunAsync(special: Settings(plan.Moment, way, side), atPoint: (machine, said) => AtPointAsync(load, machine, said, killed.Task)));
            return load;
        }

        async Task<List<Load>> BeginAsync(Side side)
        {
            async Task<List<Load>> ConfirmAsync(Moment moment)
            {
                var some = plans(side).Where(plan => plan.Moment == moment).Select(plan => Begin(side, plan)).ToList();
                await Task.WhenAll(some.Select(load => load.Running));
                return some;
            }
            await pair.BackUpLogAsync(side);
            var loads = await ConfirmAsync(Moment.ConfirmedEarly);
            if (side.Behind)
            {
                var copy = ITarget.Of(pair.Direct(pair.Copy, side));
                foreach (var load in loads) await Pair.UntilAsync("the copy has the first loads", async () => await copy.CountAsync(load.Run.Step) >= WorkerSettings.Rows);
                await pair.FallBehindAsync(side);
                // The copy does not hear of this one. Loads that begin now read a number that is higher than the one there.
                if (round % 2 == 1) await pair.BackUpLogAsync(side);
            }
            loads.AddRange(await ConfirmAsync(Moment.ConfirmedLate));
            loads.AddRange(await WaitAsync(side, plan => plan.Moment is > Moment.ConfirmedLate and not Moment.ReplyLate));
            return loads;
        }
        async Task<List<Load>> WaitAsync(Side side, Func<Plan, bool> which)
        {
            var some = plans(side).Where(which).Select(plan => Begin(side, plan)).ToList();
            await Task.WhenAll(some.Select(load => ReadyAsync($"{side.Name}, {load.Moment}", load.Run, load.Ready.Task, load.Running)));
            return some;
        }
        var bySide = await Task.WhenAll(pair.Sides.Select(BeginAsync));
        // Last, because the driver of SQL Server waits 15 seconds for the reply. If another load needed longer to come to its moment, it would give up.
        await Task.WhenAll(pair.Sides.Select(async (side, i) => bySide[i].AddRange(await WaitAsync(side, plan => plan.Moment == Moment.ReplyLate))));
        var all = bySide.SelectMany(loads => loads).ToList();
        IEnumerable<Load> At(params Moment[] moments) => all.Where(load => moments.Contains(load.Moment));

        await Task.WhenAll(pair.Sides.Select(pair.BeforeTheKillAsync));
        if (copyStops)
        {
            await pair.Copy.PauseAsync();
            foreach (var load in At(Moment.WaitsForCopy)) load.Machine!.Database.Set(Line.Pass);
            await Task.Delay(300);
        }
        // The command needs a moment until the server is dead. So the commits are let go one after another around the time that it took before.
        using var probe = new TcpClient();
        var main = pair.Direct(pair.Main, pair.Sides[0]);
        await probe.ConnectAsync(main.Host, main.Port);
        var away = Stopwatch.StartNew();
        var dying = Task.Run(async () =>
        {
            try { while (await probe.GetStream().ReadAsync(new byte[256]) > 0) { } } catch (IOException) { }
            return away.Elapsed.TotalMilliseconds;
        });
        var racing = Task.WhenAll(bySide.SelectMany(loads => loads.Where(load => load.Moment == Moment.Racing).Select(async (load, i) => { await Task.Delay(Math.Max(0, (int)_dying + (i - Racers + 1) * 12)); load.Machine!.Database.Set(Line.Pass); })));
        await pair.Main.KillAsync();
        await racing;
        _dying = await dying;
        // What was on its way to the dead server is lost, and so is what it had just answered.
        foreach (var load in At(Moment.CommitOnItsWay, Moment.CommitDone)) { load.Machine!.Database.Cut(); load.Machine.Database.Set(Line.Pass); }
        killed.SetResult();
        if (copyStops) await pair.Copy.GoOnAsync();
        await pair.TakeOverAsync();
        _away.Add(away.Elapsed.TotalSeconds);
        if (beforeAnybodyLooks is not null) await Task.WhenAll(pair.Sides.Select((side, i) => beforeAnybodyLooks(side, bySide[i])));
        there.SetResult();
        foreach (var load in At(Moment.ReplyLate)) load.Machine!.Database.Set(Line.Pass);
        // Early for one of them and late for the next, so that the old worker comes back before and after somebody decided.
        var thawing = Task.WhenAll(At(Moment.Stalled).Select(async (load, i) =>
        {
            await load.Coordinator.UntilOverAsync(load.Run.Attempts[0]);
            await Task.Delay(i % 2 == 0 ? 0 : 4000);
            load.Machine!.Database.Set(Line.Pass);
            load.Machine.Thaw();
        }));
        await Task.WhenAll([thawing, .. all.Select(load => load.Running)]);

        var old = await pair.OldMainComesBackAsync();
        var results = new List<Result>();
        for (int i = 0; i < pair.Sides.Length; i++)
            foreach (var load in bySide[i]) results.Add(await JudgeAsync(round, pair.Sides[i], load, old[i]));
        proof.Say(FormattableString.Invariant($"failover {round + 1}: linked in {linked / 1000.0:0.0} s, dead after {_dying:0} ms, the copy had taken over after {_away[^1]:0.0} s, all in {clock.Elapsed.TotalSeconds:0} s"));
        return results;
    }

    /// <summary>A load that does not come to its moment says why. If it lost contact before that, its next attempt waits for a failover that does not come.</summary>
    private static async Task ReadyAsync(string name, StepRun run, Task ready, Task running)
    {
        var first = await Task.WhenAny(ready, running, Task.Delay(TimeSpan.FromSeconds(90)));
        if (first == ready) return;
        string story;
        lock (run.Story) story = string.Join(" | ", run.Story);
        throw new InvalidOperationException($"{name} {(first == running ? "ended too early" : "did not come to its moment in 90 seconds")}: {story}", running.Exception);
    }

    private static Task AtPointAsync(Load load, Machine machine, string said, Task killed)
    {
        load.Machine = machine;
        Task HoldAsync(Direction way, bool freeze = false)
        {
            var caught = machine.Database.HoldNext(way);
            _ = Task.Run(async () => { await caught; if (freeze) await machine.FreezeAsync(); load.Ready.SetResult(); });
            return Task.CompletedTask;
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

    private static async Task<Result> JudgeAsync(int round, Side side, Load load, Dictionary<string, int> oldMain)
    {
        var (verdict, what) = await Checker.JudgeAsync(load.Coordinator, side.Target, load.Run, load.Way, oldMain);
        var first = await load.Coordinator.ReadAsync(load.Run.Attempts[0]);
        int onCopy = (await side.Target.TruthAsync(load.Run.Step)).GetValueOrDefault(first.Id);
        // As the login of the step sees it.
        var step = ITarget.Of(load.Way.Sees ? side.Sees : side.Blind);
        var (changed, sight) = first.Old is null ? ([], Sight.CannotSee) : (await step.WhatChangedAsync(first.Old), await step.LookAsync(first.Old));
        lock (load.Run.Story) return new Result(round, side, load.Moment, load.Way, load.Run, first, verdict, what, oldMain.GetValueOrDefault(first.Id), onCopy, changed, sight, string.Join(" | ", load.Run.Story));
    }

    private static State[] Expected(Moment moment) => moment switch
    {
        Moment.ConfirmedEarly or Moment.ConfirmedLate or Moment.ReplyLate => [State.Committed],
        // Without permission nothing was sent that lasts.
        Moment.HalfLoaded or Moment.Loaded => [State.Failed],
        Moment.Racing => [State.Committed, State.Unknown],
        _ => [State.Unknown]
    };

    private async Task EachMomentAsync(int rounds)
    {
        Moment[] always = [Moment.ConfirmedEarly, Moment.ConfirmedEarly, Moment.ConfirmedLate, Moment.ConfirmedLate, Moment.HalfLoaded, Moment.Loaded, Moment.SqlRunning, Moment.Noted, Moment.CommitOnItsWay, Moment.CommitDone, Moment.ReplyLate, Moment.Stalled, Moment.Stalled];
        var results = new List<Result>();
        var numbers = new Dictionary<Side, Reused>();
        var marks = new SqlServerMarks(proof);
        // Two failovers later the first server is the main one again.
        int back = 0, backChanged = 0;
        var before = new List<Result>();
        foreach (var side in pair.Sides) numbers[side] = new Reused();
        for (int i = 0; i < rounds; i++)
        {
            // In every other failover the copy stops for a moment, so that commits wait for it when the main server dies.
            bool stops = i % 2 == 1;
            if (pair is SqlServerPair servers) marks.Watch(servers);
            var some = await FailOverAsync(side => [.. always.Concat(Enumerable.Repeat(stops && !side.Behind ? Moment.WaitsForCopy : Moment.Racing, Racers)).Select(moment => new Plan(moment))], stops);
            results.AddRange(some);
            foreach (var side in pair.Sides) await ReuseAsync(side, [.. some.Where(one => one.Side == side && one.First.Old is not null)], numbers[side]);
            foreach (var one in before.Where(one => one.Side.Behind && one.Run.FirstState == State.Committed && one.OnCopy == 0))
            {
                back++;
                string[] changed = await one.Side.Target.WhatChangedAsync(one.First.Old!);
                if (changed.Contains(Mark(one.Side)) && !changed.Contains("server")) backChanged++;
            }
            before = some;
        }
        foreach (var side in pair.Sides) Judge(side, rounds, [.. results.Where(result => result.Side == side)], numbers[side]);
        proof.Case("behind: after a second failover the first server answers again, and a load that is missing is still revealed", back > 0 && backChanged == back, $"{backChanged} of {back}");
        _away.Sort();
        proof.Say(FormattableString.Invariant($"from the kill until the copy could be used: {_away[_away.Count / 2]:0.0} s in the middle, {_away[^1]:0.0} s at the longest"));
        if (pair is SqlServerPair) marks.Judge(rounds);
    }

    /// <summary>What tells that a copy took over, on each kind of database.</summary>
    private static string Mark(Side side) => side.Target is PostgresTarget ? "timeline" : "recovery_fork_guid";

    private void Judge(Side side, int rounds, List<Result> those, Reused numbers)
    {
        void All(string name, IEnumerable<Result> among, Func<Result, bool> good)
        {
            var some = among.ToList();
            var bad = some.Where(result => !good(result)).ToList();
            foreach (var one in bad.Take(10)) proof.Say($"failover {one.Round + 1}, {side.Name}, {one.Moment}, {one.Way.Name}: {one.Run.FirstState}, {one.Verdict}, {one.What}, on the old main server {one.OnOldMain}, on the copy {one.OnCopy}. {one.Story}");
            proof.Case($"{side.Name}: {name}", some.Count > 0 && bad.Count == 0, $"{some.Count - bad.Count} of {some.Count}");
        }
        foreach (var group in those.GroupBy(result => result.Moment).OrderBy(group => group.Key))
            proof.Say($"{side.Name}, {group.Key}: {group.Count()} loads; first attempt {Count(group, one => one.Run.FirstState)}; {Count(group, one => one.Verdict)}; its rows were on the old main server {group.Count(one => one.OnOldMain > 0)} times, on the copy {group.Count(one => one.OnCopy > 0)} times");
        proof.Say($"{side.Name}: {those.Count} loads: {Count(those, one => one.Verdict)}; first attempt {Count(those, one => one.Run.FirstState)}");

        proof.Case($"{side.Name}: the main server was killed and its copy took over", those.Select(one => one.Round).Distinct().Count() == rounds, $"{rounds} times");
        All("every worker came to its own end", those, one => one.Run.AllEnded);
        All("the first attempt ends in the state that the page says", those, one => Expected(one.Moment).Contains(one.Run.FirstState));
        All("the old transaction counts as one that Rune cannot see", those.Where(one => one.First.Old is not null), one => one.Sight == Sight.CannotSee && one.Run.Sights.All(sight => sight == Sight.CannotSee));
        All("no load whose reply was cut off is doubled or lost without the state Unknown", those.Where(one => one.Run.FirstState == State.Unknown), one => one.Verdict is Verdict.Right or Verdict.Unknown or Verdict.DoubledByRunItAgain);
        All("the checker finds nothing wrong", those, one => one.Verdict != Verdict.Wrong);

        var cut = those.Where(one => one.CutOff).ToList();
        int there = cut.Count(one => one.OnOldMain > 0);
        proof.Case($"{side.Name}: commits were cut off between sending and answering, before and after the server had them", there > 0 && there < cut.Count && cut.Select(one => one.Round).Distinct().Count() == rounds,
            $"{cut.Count} in {cut.Select(one => one.Round).Distinct().Count()} failovers: the old main server had committed {there}, of which the copy had {cut.Count(one => one.OnCopy > 0)}. Of {those.Count(one => one.Moment == Moment.Racing)} that raced with the kill, {those.Count(one => one.Moment == Moment.Racing && one.Run.FirstState == State.Committed)} were confirmed before it and {those.Count(one => one.Moment == Moment.Racing && one.CutOff && one.OnOldMain > 0)} committed without an answer");

        // The old main server had confirmed all of these. The word of the late ones came after the copy had taken over.
        var late = those.Where(one => one.Moment == Moment.ReplyLate).ToList();
        var confirmed = those.Where(one => one.Run.FirstState == State.Committed && one.Moment != Moment.ReplyLate).ToList();
        var missing = confirmed.Where(one => one.OnCopy == 0).ToList();
        // Reported just before the kill, and Rune looked at the target only after it.
        var asked = missing.Where(one => one.First.Moved).ToList();
        All("a result that comes after the copy has taken over does not count, and a person looks", late, one => one.First is { Moved: true, Alert: not null } && one.Verdict == (side.Behind ? Verdict.Unknown : Verdict.Right));
        if (side.Behind)
        {
            All("loads that were confirmed before the copy fell behind are there", confirmed.Where(one => one.Moment == Moment.ConfirmedEarly), one => one.OnCopy == WorkerSettings.Rows);
            proof.Case("behind: loads that were confirmed before the failover are missing on the copy, and Rune calls them committed unless it looked again after it", missing.Count > asked.Count && missing.All(one => one.Verdict == (one.First.Moved ? Verdict.Unknown : Verdict.MissingAfterFailover)),
                $"{missing.Count} of {confirmed.Count} confirmed ones, in {missing.Select(one => one.Round).Distinct().Count()} failovers. A person is asked about {asked.Count} of them, whose word came in the last moment. {late.Count(one => one.OnCopy == 0)} of {late.Count} whose word came after the failover are missing too");
            string mark = Mark(side);
            All($"the {mark} alone reveals each load that is missing", missing.Concat(late), one => one.Changed.Contains(mark));
        }
        else All("every load that was confirmed is on the copy", confirmed.Concat(late), one => one.OnCopy == WorkerSettings.Rows);
        proof.Say($"{side.Name}, what the login of the step finds changed: {Count(those.Where(one => one.First.Old is not null), one => one.Changed.Length == 0 ? "nothing" : string.Join(" and ", one.Changed))}");

        bool postgres = side.Target is PostgresTarget;
        proof.Case(postgres ? $"{side.Name}: the copy gives the old numbers to other transactions, and Rune does not trust them" : $"{side.Name}: the copy gives the number of an old transaction to another one that runs, and Rune does not take it for the old one",
            numbers.Asked > 0 && numbers.CannotSee == numbers.Asked && (numbers.Wrong > 0 || postgres && !side.Behind),
            postgres ? $"{numbers.Asked} numbers: the number alone gave {numbers.Wrong} wrong answers, with the server it was cannot tell {numbers.CannotSee} times" : $"{numbers.Wrong} numbers were given again: alone each looks as if it still ran, and with the server it was cannot tell {numbers.CannotSee} of {numbers.Asked} times");
    }

    private sealed class Reused { public int Asked, Wrong, CannotSee; }

    /// <summary>Lets the copy give the old numbers again, and asks about them with and without the server.</summary>
    private static async Task ReuseAsync(Side side, List<Result> old, Reused count)
    {
        if (side.Target is PostgresTarget postgres)
        {
            await PostgresServers.GiveAsync(postgres, old.Max(one => ulong.Parse(one.First.Old!.Number)));
            foreach (var one in old)
            {
                count.Asked++;
                bool loaded = one.OnCopy > 0;
                if (await postgres.LookAtNumberAsync(one.First.Old!.Number) != (loaded ? Sight.Committed : Sight.RolledBack)) count.Wrong++;
                if (await postgres.LookAsync(one.First.Old) == Sight.CannotSee) count.CannotSee++;
            }
            return;
        }
        var target = (SqlServerTarget)side.Target;
        await using var connection = await target.OpenAsync();
        // It goes on until one of the old numbers is its own, and stays in that transaction.
        object? found = await SqlServerTarget.ScalarAsync(connection, null, $"""
            SET NOCOUNT ON; DECLARE @old TABLE (id bigint PRIMARY KEY); INSERT @old VALUES {string.Join(", ", old.Select(one => $"({one.First.Old!.Number})"))};
            DECLARE @id bigint = 0, @last bigint = (SELECT max(id) FROM @old);
            WHILE @id < @last BEGIN BEGIN TRANSACTION; SET @id = CURRENT_TRANSACTION_ID(); IF EXISTS (SELECT * FROM @old WHERE id = @id) BREAK; COMMIT END;
            SELECT IIF(@@TRANCOUNT = 1, @id, NULL);
            """);
        if (found is not long number) return;
        var again = old.First(one => one.First.Old!.Number == number.ToString()).First.Old!;
        count.Asked++;
        if (await target.LookAtNumberAsync(again.Number) == Sight.Active) count.Wrong++;
        if (await target.LookAsync(again) == Sight.CannotSee) count.CannotSee++;
        await SqlServerTarget.ScalarAsync(connection, null, "COMMIT");
    }

    /// <summary>Rules broken on purpose, in failovers of their own. If the checker finds nothing then, it proves nothing.</summary>
    private async Task MistakesAsync()
    {
        const int rounds = 2;
        Way person = Way.All[0];
        bool postgres = pair is PostgresPair;
        var results = new List<Result>();
        for (int i = 0; i < rounds; i++)
        {
            Plan[] late = [.. new[] { Moment.Stalled, Moment.ReplyLate }.SelectMany(moment => Enumerable.Repeat(new Plan(moment, person, LateMistake), 6))];
            Plan[] number = postgres ? [.. new[] { Moment.CommitOnItsWay, Moment.CommitDone }.SelectMany(moment => Enumerable.Repeat(new Plan(moment, person, NumberMistake), 4))] : [];
            results.AddRange(await FailOverAsync(side => side.Behind ? [.. late, .. number] : [], false, async (side, loads) =>
            {
                if (side.Target is not PostgresTarget target || !side.Behind) return;
                // The copy has given all the old numbers to others before anybody asks.
                ulong last = 0;
                foreach (var load in loads) last = Math.Max(last, ulong.Parse((await load.Coordinator.ReadAsync(load.Run.Attempts[0])).Old!.Number));
                await PostgresServers.GiveAsync(target, last);
            }));
        }
        var hasty = results.Where(one => one.Moment == Moment.Stalled).ToList();
        int silent = hasty.Count(one => one.Verdict == Verdict.MissingAfterFailover);
        proof.Case("left out: a result that comes late from the old server settles an Unknown, and the load is missing without a word", silent > 0, $"{silent} of {hasty.Count}, the others were decided before the word came: {Count(hasty, one => one.Verdict)}");
        var running = results.Where(one => one.Moment == Moment.ReplyLate).ToList();
        silent = running.Count(one => one.Verdict == Verdict.MissingAfterFailover);
        proof.Case("left out: a result that comes late from the old server counts because its attempt still runs, and the load is missing without a word", silent == running.Count, $"{silent} of {running.Count}");
        if (!postgres) return;
        var trusting = results.Where(one => one.Moment is Moment.CommitOnItsWay or Moment.CommitDone).ToList();
        int caught = trusting.Count(one => one is { Verdict: Verdict.Wrong } && one.What.Contains("counts as loaded and has no rows"));
        proof.Case("mistake: a look that trusts the number without the server", caught == trusting.Count, $"caught in {caught} of {trusting.Count}, such as: {trusting[0].What}");
    }

    /// <summary>The copy takes over, and the word of the old server arrives, just between the two things that Rune reads about an Unknown.</summary>
    private async Task BetweenAsync()
    {
        const int loads = 3;
        await pair.LinkAsync();
        var side = pair.Sides[1];
        await pair.FallBehindAsync(side);
        await Task.WhenAll(pair.Sides.Select(pair.BeforeTheKillAsync));
        bool dead = false;
        var there = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        (StepRun Run, Task Running) Begin(string? mistake, List<Task> all)
        {
            Machine? old = null;
            StepRun run = null!;
            var reached = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            async Task BetweenThemAsync()
            {
                if (!reached.TrySetResult()) return;
                await there.Task;
                old!.Database.Set(Line.Pass);
                old.Thaw();
                await Pair.UntilAsync("the word of the old server has arrived", async () => (await _coordinator.ReadAsync(run.Attempts[0])).Reported == nameof(Outcome.Committed));
            }
            Task StallAsync(Machine machine, string said)
            {
                if (said != "noted") return Task.CompletedTask;
                old = machine;
                var caught = machine.Database.HoldNext(Direction.Reply);
                _ = Task.Run(async () => { await caught; await machine.FreezeAsync(); });
                return Task.CompletedTask;
            }
            run = new StepRun(_coordinator, side.Sees, Way.All[0], mistake) { UntilThere = () => dead ? there.Task : Task.CompletedTask, Between = BetweenThemAsync };
            var running = Task.Run(() => run.RunAsync(atPoint: StallAsync));
            all.Add(ReadyAsync($"{side.Name}, stalled until Rune looks", run, reached.Task, running));
            return (run, running);
        }
        var ready = new List<Task>();
        var some = new[] { null, StepRun.LooksFirst }.SelectMany(mistake => Enumerable.Range(0, loads).Select(_ => (Mistake: mistake, Load: Begin(mistake, ready)))).ToList();
        await Task.WhenAll(ready);
        dead = true;
        await pair.Main.KillAsync();
        await pair.TakeOverAsync();
        there.SetResult();
        await Task.WhenAll(some.Select(one => one.Load.Running));
        var old = (await pair.OldMainComesBackAsync())[1];
        async Task<List<(Verdict Verdict, string What)>> JudgeAsync(string? mistake)
        {
            var judged = new List<(Verdict, string)>();
            foreach (var one in some.Where(one => one.Mistake == mistake)) judged.Add(await Checker.JudgeAsync(_coordinator, side.Target, one.Load.Run, Way.All[0], old));
            return judged;
        }
        var right = await JudgeAsync(null);
        proof.Case("the copy takes over and the word of the old server arrives while Rune looks at an Unknown: a person is asked", right.All(one => one.Verdict == Verdict.Unknown), $"{right.Count(one => one.Verdict == Verdict.Unknown)} of {loads}");
        var hasty = await JudgeAsync(StepRun.LooksFirst);
        proof.Case("left out: Rune looks at the target before it reads the word, and the load is lost without a word", hasty.All(one => one is { Verdict: Verdict.Wrong } && one.What.Contains("counts as loaded and has no rows")), $"{hasty.Count(one => one.Verdict == Verdict.Wrong)} of {loads}, such as: {hasty[0].What}");
    }

    private static string Count<T>(IEnumerable<Result> some, Func<Result, T> what) where T : notnull => string.Join(", ", some.GroupBy(what).OrderByDescending(group => group.Count()).Select(group => $"{group.Count()} {group.Key}"));
}
