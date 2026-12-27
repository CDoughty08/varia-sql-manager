using System.Diagnostics;

/// <summary>One group of cases for each sentence of the page. What is here knows no kind of database, apart from the SQL it is given.</summary>
static class Sentences
{
    private static readonly WorkerSettings Plain = new(null!, 0, "", "", "", false, false);

    /// <summary>Runs one attempt to its end. At the named point it does what it is told.</summary>
    private static async Task<(Attempt Attempt, int Rows, List<string> Said)> OnceAsync(Proof proof, CoordinatorHost coordinator, WorkerSettings settings, string? point = null, Func<Machine, string, Task>? action = null)
    {
        string step = Guid.NewGuid().ToString("N");
        var ready = new TaskCompletionSource<string>();
        var (machine, id) = await Machine.BeginAsync(coordinator, settings with { Server = settings.Server ?? proof.Sees, Step = step },
            async (machine, said) => { if (said == point) await action!(machine, await ready.Task); });
        await using var ending = machine;
        ready.SetResult(id);
        await machine.EndAsync();
        await coordinator.UntilOverAsync(id);
        // A last report may still be on its way when the process has ended.
        return (await coordinator.ReadAsync(id), (await proof.Target.TruthAsync(step)).GetValueOrDefault(id), machine.Said);
    }

    public static async Task AllAsync(Proof proof)
    {
        await using var coordinator = await CoordinatorHost.StartAsync();
        await ClosedAsync(proof, coordinator);
        await NoAnswerAsync(proof, coordinator);
        await DiedBeforeTheNoteAsync(proof, coordinator);
        await MarkerAsync(proof, coordinator);
        await OwnSqlAsync(proof, coordinator);
        var read = (await OnceAsync(proof, coordinator, Plain with { Server = proof.Blind })).Attempt.Old!;
        proof.Case("before it asks, the worker reads the number, the server and what a restore would change, also without the right", read is { Number.Length: > 0, Server.Length: > 0, Started: null, RestoreMark.Length: > 30 });
        await new SqlServerSentences(proof, coordinator).AllAsync();
    }

    private static async Task ClosedAsync(Proof proof, CoordinatorHost coordinator)
    {
        const string sentence = "a closed attempt can never commit";
        // The question arrives at the moment when the limit closes the attempt.
        var random = new Random(15);
        int[] delays = [.. Enumerable.Range(0, 300).Select(_ => CoordinatorHost.ContactLimit + random.Next(-80, 160))];
        var race = await Task.WhenAll(delays.Select(async delay =>
        {
            string id = Guid.NewGuid().ToString("N");
            await coordinator.AskAsync(new Request("begin", id, "p", id));
            await Task.Delay(delay);
            var reply = await coordinator.AskAsync(new Request("may commit", id, "p"));
            var after = await coordinator.ReadAsync(id);
            return (reply.Yes, after.State, after.Permitted);
        }));
        int yes = race.Count(one => one.Yes);
        proof.Case($"{sentence}: a question at the moment of closing gets yes or the attempt is closed, never both",
            yes > 0 && yes < race.Length && race.All(one => one.Yes == (one.State != State.Closed) && one.Yes == one.Permitted), $"{yes} yes, {race.Length - yes} closed");

        string attempt = Guid.NewGuid().ToString("N");
        await coordinator.AskAsync(new Request("begin", attempt, "one", attempt));
        bool other = (await coordinator.AskAsync(new Request("may commit", attempt, "another"))).Yes;
        proof.Case($"{sentence}: another process gets no permission for it", !other);

        var runs = await Task.WhenAll(Enumerable.Range(0, 10).Select(one => OnceAsync(proof, coordinator, Plain, "loaded", async (machine, id) =>
        {
            await machine.FreezeAsync();
            _ = Task.Run(async () => { await coordinator.UntilOverAsync(id); machine.Thaw(); });
        })));
        proof.Case($"{sentence}: a worker that comes back is refused and rolls back", runs.All(run => run.Attempt.State == State.Closed && run.Rows == 0 && run.Said.Contains("done Failed refused")), $"{runs.Length} times");
    }

    private static async Task NoAnswerAsync(Proof proof, CoordinatorHost coordinator)
    {
        const string sentence = "no answer never means yes";
        int savesBefore = 0;
        bool waited = false;
        var run = await OnceAsync(proof, coordinator, Plain, "asking", (machine, id) =>
        {
            var caught = machine.Worker.HoldNext(Direction.Reply);
            _ = Task.Run(async () =>
            {
                await caught;
                await Task.Delay(1500);
                var now = await coordinator.ReadAsync(id);
                (savesBefore, waited) = (now.Saves, !machine.Said.Contains("at permitted") && now.State == State.MayCommit && await proof.Target.LookAsync(now.Old!) == Sight.Active);
                machine.Worker.Cut();
                machine.Worker.Set(Line.Pass);
            });
            return Task.CompletedTask;
        });
        proof.Case($"{sentence}: it is saved, no answer comes, and the worker waits with its transaction open", waited);
        proof.Case($"{sentence}: asking again saves again before the answer", savesBefore > 0 && run.Attempt.Saves > savesBefore && run.Attempt.State == State.Committed && run.Rows == WorkerSettings.Rows, $"saved {run.Attempt.Saves} times");
    }

    private static async Task DiedBeforeTheNoteAsync(Proof proof, CoordinatorHost coordinator)
    {
        long[] sent = [.. Enumerable.Repeat(-1L, 20)];
        var runs = await Task.WhenAll(sent.Select((none, i) => OnceAsync(proof, coordinator, Plain, "permitted", (machine, id) =>
        {
            long before = machine.Database.Passed(Direction.Request);
            machine.Kill();
            // The connection has ended when the relay is empty, so nothing can come after this.
            _ = Task.Run(async () => { await machine.Database.EmptyAsync(); sent[i] = machine.Database.Passed(Direction.Request) - before; });
            return Task.CompletedTask;
        })));
        proof.Case("a process that died before its note has sent nothing", sent.All(bytes => bytes == 0) && runs.All(run => run.Attempt is { State: State.Closed, Permitted: true } && run.Rows == 0), $"{runs.Length} times, with permission and no byte to the database");
    }

    private static async Task MarkerAsync(Proof proof, CoordinatorHost coordinator)
    {
        const string sentence = "the marker blocks an old attempt";
        var settings = Plain with { Marker = true };
        Marker first = default, second = default, third = default;
        var early = await OnceAsync(proof, coordinator, settings, "half", async (_, id) => first = await proof.Target.CloseMarkerAsync(id));
        proof.Case($"{sentence} that has not written its marker yet", first == Marker.Closed && early.Attempt.State == State.Failed && early.Rows == 0, $"{first}, then {early.Attempt.State}");
        var late = await OnceAsync(proof, coordinator, settings, "permitted", async (_, id) => second = await proof.Target.CloseMarkerAsync(id));
        proof.Case($"{sentence}: while the old one still holds its marker, the check gets no answer", second == Marker.Busy && late.Attempt.State == State.Committed && late.Rows == WorkerSettings.Rows);
        third = await proof.Target.CloseMarkerAsync(late.Attempt.Id);
        proof.Case($"{sentence}: a marker that is there means loaded", third == Marker.AlreadyThere);
        var dead = await OnceAsync(proof, coordinator, settings, "noted", (machine, _) => { machine.Kill(); return Task.CompletedTask; });
        third = await proof.Target.CloseMarkerAsync(dead.Attempt.Id);
        proof.Case($"{sentence}: a marker that could be closed means not loaded", dead.Attempt.State == State.Unknown && third == Marker.Closed && dead.Rows == 0);
    }

    private static async Task OwnSqlAsync(Proof proof, CoordinatorHost coordinator)
    {
        async Task Sql(string name, string? sql, State expected, int rows, bool marked = false, bool withValue = false, string? mistake = null, bool dies = false, bool triggers = false)
        {
            var run = await OnceAsync(proof, coordinator, Plain with { Sql = sql, Marked = marked, WithValue = withValue, Triggers = triggers, Mistake = mistake }, dies ? "ran" : null, (machine, _) => { machine.Kill(); return Task.CompletedTask; });
            // A load that failed for another reason proves nothing about the SQL.
            bool because = expected != State.Failed || run.Attempt.Why?.StartsWith("the SQL", StringComparison.Ordinal) == true;
            proof.Case(name, run.Attempt.State == expected && run.Rows == rows && because, $"{run.Attempt.State}, {run.Rows} rows: {run.Attempt.Why}");
        }
        const string sentence = "SQL that ends the transaction gives Unknown";
        const int all = WorkerSettings.Rows;
        await Sql($"{sentence}: COMMIT", "COMMIT", State.Unknown, all);
        await Sql($"{sentence}: ROLLBACK", "ROLLBACK", State.Unknown, 0);
        await Sql($"{sentence}: COMMIT and then a new transaction", "COMMIT; BEGIN TRANSACTION", State.Unknown, all);
        await Sql($"{sentence}: COMMIT, sent with a value", "COMMIT", State.Unknown, all, withValue: true);
        await Sql($"{sentence}: marked, COMMIT and then an error", "COMMIT; THROW 50000, 'no', 1;", State.Unknown, all, marked: true);
        await Sql($"{sentence}: marked, COMMIT and then its process dies", "COMMIT", State.Unknown, all, marked: true, dies: true);
        await Sql($"{sentence}: not marked, COMMIT and then an error", "COMMIT; THROW 50000, 'no', 1;", State.Unknown, all);
        await Sql($"{sentence}: not marked, COMMIT and then its process dies", "COMMIT", State.Unknown, all, dies: true);
        // SQL Server gives the same error whether a trigger committed or rolled back.
        const string triggerCommits = "INSERT dbo.Side VALUES ('commit')";
        await Sql($"{sentence}: marked, fires a trigger that commits", triggerCommits, State.Unknown, all, marked: true);
        await Sql($"{sentence}: not marked, fires a trigger that commits", triggerCommits, State.Unknown, all);
        await Sql($"{sentence}: no SQL of your own, but the load fires a trigger that commits", null, State.Unknown, all / 2, triggers: true);
        await Sql("SQL that fires a trigger that rolls back fails", "INSERT dbo.Side VALUES ('rollback')", State.Failed, 0);
        await Sql("SQL that leaves the transaction open is no Unknown: its own BEGIN and COMMIT", "BEGIN TRANSACTION; COMMIT", State.Committed, all);
        await Sql("SQL that leaves the transaction open is no Unknown: back to a savepoint", "SAVE TRANSACTION s; ROLLBACK TRANSACTION s", State.Committed, all);
        await Sql("SQL that leaves the transaction open is no Unknown: an error that it caught, after which only a rollback works", "BEGIN TRY DECLARE @i int = 1 / 0 END TRY BEGIN CATCH END CATCH", State.Failed, 0);
        await Sql("SQL that begins a transaction and leaves it open fails", "BEGIN TRANSACTION", State.Failed, 0);
        await Sql("SQL that begins a transaction and leaves it open fails, with only the check of the page", "BEGIN TRANSACTION", State.Failed, 0, mistake: "ignores extra");

        // The line to the database is cut after the COMMIT, while the same SQL still runs.
        var cut = await OnceAsync(proof, coordinator, Plain with { Sql = "COMMIT; WAITFOR DELAY '00:00:05'" }, "half", (machine, id) =>
        {
            _ = Task.Run(async () =>
            {
                while (await proof.Target.CountAsync(machine.Step) == 0) await Task.Delay(50);
                machine.Database.Cut();
            });
            return Task.CompletedTask;
        });
        proof.Case($"{sentence}: not marked, COMMIT and then the line to the database is cut", cut.Attempt.State == State.Unknown && cut.Rows == all, $"{cut.Attempt.State}, {cut.Rows} rows");

        // The SQL is still running when the limit closes the attempt, and commits a moment later. The page asks for a mark on such SQL.
        const string closed = "a closed attempt can never commit", wait = "WAITFOR DELAY '00:00:05'; ";
        (string Name, string Sql, bool Marked)[] lateOnes =
        [
            ($"{closed}: SQL that is not marked and commits by itself", wait + "COMMIT", false),
            ($"{closed}: SQL that is not marked and puts its COMMIT together at run time", $"DECLARE @s varchar(20) = 'COM' + 'MIT'; {wait}EXEC (@s)", false),
            ($"{closed}: SQL that is not marked and fires a trigger that commits", wait + triggerCommits, false),
            ($"{sentence}: marked, and it commits after contact was lost", wait + "COMMIT", true),
            ($"{sentence}: marked, and it fires a trigger that commits after contact was lost", wait + triggerCommits, true)
        ];
        foreach (var (name, sql, marked) in lateOnes)
        {
            var atClosing = new TaskCompletionSource<int>();
            var late = await OnceAsync(proof, coordinator, Plain with { Sql = sql, Marked = marked }, marked ? "asking" : "half", (machine, id) =>
            {
                var lost = LoseContactAsync(machine, marked);
                _ = Task.Run(async () =>
                {
                    await lost;
                    await coordinator.UntilOverAsync(id);
                    atClosing.SetResult(await proof.Target.CountAsync(machine.Step));
                    machine.Beside.Set(Line.Pass);
                });
                return Task.CompletedTask;
            });
            proof.Case(name, marked ? late.Attempt.State == State.Unknown && late.Rows == all : late.Attempt.State == State.Closed && late.Rows == 0,
                $"{late.Attempt.State} with {await atClosing.Task.WaitAsync(TimeSpan.FromSeconds(30))} rows, and later {late.Rows} rows, {(late.Attempt.Alert is null ? "no alert" : "an alert")}");
        }
        await GoesOnAsync(proof, coordinator);

        // "In the second case, always a person", also for a step that is set to run again.
        var way = Way.All.First(way => way is { Choice: Choice.RunItAgain, Replace: false });
        var step = new StepRun(coordinator, proof.Sees, way);
        await step.RunAsync(special: Plain with { Sql = "COMMIT" });
        var (verdict, what) = await Checker.JudgeAsync(coordinator, proof.Target, step, way);
        proof.Case($"{sentence}: a person decides, also if the step is set to run again", verdict == Verdict.Right && step.Attempts.Count == 1, what);
    }

    /// <summary>The coordinator hears nothing more of the attempt. With a mark, the yes to the SQL comes first.</summary>
    private static async Task LoseContactAsync(Machine machine, bool marked)
    {
        if (marked) await machine.Worker.HoldNext(Direction.Reply);
        machine.Beside.Set(Line.Down);
        machine.Worker.Set(Line.Pass);
    }

    /// <summary>Marked SQL ends the transaction and writes its rows later. In between the old transaction is over, and nothing is there.</summary>
    private static async Task GoesOnAsync(Proof proof, CoordinatorHost coordinator)
    {
        const string sql = "ROLLBACK; WAITFOR DELAY '00:00:08'; INSERT dbo.Loaded (step, attempt, n, note) SELECT @step, @attempt, value, '' FROM GENERATE_SERIES(1, 100)";
        Way[] ways = [Way.All.First(way => way is { Choice: Choice.MyOwnCheck, Sees: true }), Way.All.First(way => way.Choice == Choice.MarkerCheck)];
        var alerts = await Task.WhenAll(ways.Select(async way =>
        {
            var step = new StepRun(coordinator, way.Sees ? proof.Sees : proof.Blind, way);
            await step.RunAsync(special: Plain with { Sql = sql, Marked = true, WithValue = true, Marker = way.Choice == Choice.MarkerCheck }, atPoint: (machine, said) =>
            {
                if (said == "asking") _ = LoseContactAsync(machine, true);
                return Task.CompletedTask;
            });
            var (verdict, what) = await Checker.JudgeAsync(coordinator, proof.Target, step, way);
            proof.Case($"over, then look, is safe for marked SQL that goes on after its transaction: {way.Name}", verdict != Verdict.Wrong, what);
            var first = await coordinator.ReadAsync(step.Attempts[0]);
            return first is { Decision: Decision.NotLoaded, Alert: not null };
        }));
        proof.Case("a late report that the SQL ended the transaction opens an alert, also after \"not loaded\"", alerts.All(alert => alert), $"{alerts.Count(alert => alert)} of {alerts.Length}");
    }

    /// <summary>The time of one permission, one after another, on a line that stays open.</summary>
    public static async Task TimeAsync(Proof proof)
    {
        const int rounds = 2000;
        await using var coordinator = await CoordinatorHost.StartAsync();
        using var line = coordinator.Line();
        var old = new OldTransaction("123456789", "server", "2026-01-01T00:00:00", null);
        var times = new List<double>();
        for (int i = 0; i < rounds; i++)
        {
            string id = Guid.NewGuid().ToString("N");
            await line.AskAsync(new Request("begin", id, "p", id));
            long start = Stopwatch.GetTimestamp();
            var reply = await line.AskAsync(new Request("may commit", id, "p", Old: old));
            times.Add(Stopwatch.GetElapsedTime(start).TotalMilliseconds);
            if (reply is not { Yes: true }) throw new InvalidOperationException("No permission.");
        }
        times.Sort();
        proof.Case("the time of one permission is measured", true, FormattableString.Invariant($"{rounds} times: {times[rounds / 2]:0.00} ms in the middle, {times[rounds * 99 / 100]:0.00} ms at 99 %, {times[^1]:0.00} ms at the longest"));
    }
}
