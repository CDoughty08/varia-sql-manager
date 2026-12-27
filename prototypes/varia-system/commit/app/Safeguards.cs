using System.Diagnostics;
using Microsoft.Data.SqlClient;

/// <summary>The rules for what Rune does not see: SQL that goes on after its transaction, and triggers. Each is also left out once, to show that the
/// test would see it.</summary>
static class Safeguards
{
    private static readonly WorkerSettings Plain = Sentences.Plain;

    public static async Task AllAsync(Proof proof)
    {
        await using var coordinator = await CoordinatorHost.StartAsync();
        await GoesOnAsync(proof, coordinator, "ROLLBACK; WAITFOR DELAY '00:00:08'; " + OwnSql.Rows);
        await ConnectionAsync(proof);
        await GoneIsGoneAsync(proof);
        await TriggersAsync(proof, coordinator);
        await LostInTheMiddleAsync(proof, coordinator);
        await LookFirstAsync(proof);
        await EveryFaultAsync(proof);
    }

    /// <summary>Marked SQL ends the transaction and writes its rows later. In between the old transaction is over, and nothing is there.</summary>
    public static async Task GoesOnAsync(Proof proof, CoordinatorHost coordinator, string sql)
    {
        Way own = Way.All.First(way => way is { Choice: Choice.MyOwnCheck, Sees: true }), ownBlind = Way.All.First(way => way is { Choice: Choice.MyOwnCheck, Sees: false }), markerBlind = Way.All.First(way => way.Choice == Choice.MarkerCheck);
        var marker = new Way("my own check with a marker, with the right", Choice.MarkerCheck, true);
        // Loaded once and settled by the look, or left for a person. Without the rule, doubled.
        (Way Way, bool Holds, Verdict Verdict, bool Dies)[] cases =
        [
            (own, false, Verdict.Wrong, false), (markerBlind, false, Verdict.Wrong, false),
            (own, true, Verdict.Right, false), (own, true, Verdict.Right, true), (ownBlind, true, Verdict.Unknown, false), (marker, true, Verdict.Unknown, false), (markerBlind, true, Verdict.Unknown, false)
        ];
        int alerts = 0;
        await proof.SideBySideAsync(cases.Select(one => (Func<Task>)(async () =>
        {
            var step = new StepRun(coordinator, one.Way.Sees ? proof.Sees : proof.Blind, one.Way);
            await step.RunAsync(special: Sentences.Plain with { Sql = sql, WithValue = true, Marker = one.Way.Choice == Choice.MarkerCheck, Without = one.Holds ? null : Rule.Connection }, atPoint: (machine, said) =>
            {
                if (said != "asking") return Task.CompletedTask;
                if (one.Dies) _ = Task.Run(async () => { while (!machine.Said.Contains("sending")) await Task.Delay(20); await Task.Delay(1000); machine.Kill(); });
                else _ = Sentences.LoseContactAsync(machine, true);
                return Task.CompletedTask;
            });
            var (verdict, what) = await Checker.JudgeAsync(coordinator, proof.Target, step, one.Way);
            string name = $"{(one.Holds ? "marked SQL that goes on after its transaction is not doubled" : "left out: a check that waits only for the transaction doubles marked SQL that goes on")}: {one.Way.Name}{(one.Dies ? ", its process dies" : "")}";
            proof.Case(name, verdict == one.Verdict && (one.Holds || what.Contains("doubled")), $"{verdict}, {what}, {step.Attempts.Count} attempts");
            if (!one.Holds && await coordinator.ReadAsync(step.Attempts[0]) is { Decision: Decision.NotLoaded, Alert: not null }) Interlocked.Increment(ref alerts);
        })));
        proof.Case("a late report that the SQL ended the transaction opens an alert, also after \"not loaded\"", alerts == 2, $"{alerts} of 2");
    }

    /// <summary>What a login can see of the old connection, and that a number which is given again fools nobody.</summary>
    private static async Task ConnectionAsync(Proof proof)
    {
        var logins = new SqlServerSentences(proof, null!);
        (string Grant, bool Sees)[] rights = [("VIEW SERVER PERFORMANCE STATE", true), ("VIEW SERVER STATE", true), ("VIEW SERVER SECURITY STATE", false), ("VIEW DATABASE STATE", false), ("", false)];
        foreach (var (grant, sees) in rights)
        {
            var target = await logins.LoginAsync("connection_" + Array.IndexOf(rights, (grant, sees)), grant);
            var load = await proof.Target.BeginAsync("connection", "connection");
            var old = (await load.LookInsideAsync()).Old with { UntilGone = true };
            await load.CommitAsync();
            var (idle, transactionOnly) = (await target.LookAsync(old), await target.LookAsync(old with { UntilGone = false }));
            await load.DisposeAsync();
            var gone = await UntilOverAsync(target, old);
            proof.Case($"the old connection {(sees ? "can be seen" : "cannot be seen")}: {(grant == "" ? "a login with nothing" : grant)}",
                (idle, transactionOnly, gone) == (sees ? (Sight.Active, Sight.Over, Sight.Over) : (Sight.CannotSee, Sight.CannotSee, Sight.CannotSee)), $"{idle} after the commit, then {gone}");
        }

        const string listed = $"SELECT count(*) FROM sys.dm_exec_sessions WHERE {SqlServerTarget.Session} = @connection", me = $"SELECT {SqlServerTarget.Session} FROM sys.dm_exec_sessions WHERE session_id = @@SPID";
        var blind = new SqlServerTarget(proof.Blind);
        await using (SqlConnection one = await blind.OpenAsync(), two = await blind.OpenAsync())
        {
            string connection = (string)(await SqlServerTarget.ScalarAsync(one, null, me))!;
            int own = (int)(await SqlServerTarget.ScalarAsync(one, null, listed, ("@connection", connection)))!, other = (int)(await SqlServerTarget.ScalarAsync(two, null, listed, ("@connection", connection)))!;
            proof.Case("without the right a connection of the same login is not listed, and there is no error", own == 1 && other == 0, $"{own} for itself, {other} for another one");
        }

        // The number of a session is given again soon. Then the time of its login tells the two apart.
        var admin = (SqlServerTarget)proof.Target;
        var first = await proof.Target.BeginAsync("again", "again");
        var before = (await first.LookInsideAsync()).Old with { UntilGone = true };
        await first.CommitAsync();
        await first.DisposeAsync();
        await UntilOverAsync(proof.Target, before);
        string number = before.Connection!.Split(' ')[0];
        var open = new List<SqlConnection>();
        string? same = null;
        while (same is null && open.Count < 100)
        {
            open.Add(await admin.OpenAsync());
            string connection = (string)(await SqlServerTarget.ScalarAsync(open[^1], null, me))!;
            if (connection.Split(' ')[0] == number) same = connection;
        }
        var sight = await proof.Target.LookAsync(before);
        proof.Case("a session number that is given again is not taken for the old connection", same is not null && same != before.Connection && sight == Sight.Over, $"given again after {open.Count} logins, {sight}");
        foreach (var connection in open) await connection.DisposeAsync();
    }

    public static async Task<Sight> UntilOverAsync(ITarget target, OldTransaction old)
    {
        var waited = Stopwatch.StartNew();
        while (true)
        {
            var sight = await target.LookAsync(old);
            if (sight != Sight.Active) return sight;
            if (waited.Elapsed.TotalSeconds > 60) throw new TimeoutException("The old connection is still there after a minute.");
            await Task.Delay(5);
        }
    }

    /// <summary>The line is cut while SQL writes one row after another, each committed by itself. Once the connection is no longer listed, no more may come.</summary>
    private static async Task GoneIsGoneAsync(Proof proof)
    {
        const int rounds = 60;
        int more = 0, empty = 0;
        long longest = 0;
        await proof.SideBySideAsync(Enumerable.Range(0, rounds).Select(round => (Func<Task>)(async () =>
        {
            string step = Guid.NewGuid().ToString("N");
            using var relay = new Relay(proof.Sees.Host, proof.Sees.Port);
            var load = await ITarget.Of(proof.Sees with { Host = "127.0.0.1", Port = relay.Port }).BeginAsync(step, step);
            var old = (await load.LookInsideAsync()).Old with { UntilGone = true };
            // Half of them send nothing back while they run, so the server has to notice the end of the line by itself.
            var running = load.RunAsync($"ROLLBACK; SET NOCOUNT {(round % 2 == 0 ? "ON" : "OFF")}; WHILE 1 = 1 INSERT dbo.Loaded (step, attempt, n, note) VALUES (@step, @attempt, 1, '')", true);
            while (await proof.Target.CountAsync(step) == 0) await Task.Delay(5);
            relay.Cut();
            var clock = Stopwatch.StartNew();
            await UntilOverAsync(proof.Target, old);
            long took = clock.ElapsedMilliseconds;
            int atOnce = await proof.Target.CountAsync(step);
            await Task.Delay(300);
            int later = await proof.Target.CountAsync(step);
            try { await running; } catch (Exception error) when (error is SqlException or InvalidOperationException) { }
            await load.DisposeAsync();
            if (later != atOnce) Interlocked.Increment(ref more);
            if (atOnce == 0) Interlocked.Increment(ref empty);
            lock (proof) longest = Math.Max(longest, took);
        })));
        proof.Case("once the old connection is gone, its SQL writes nothing more", more == 0 && empty == 0, $"{more} of {rounds} wrote more, gone after {longest} ms at the longest");
    }

    /// <summary>A trigger that ended the transaction, while the worker and its line are fine.</summary>
    private static async Task TriggersAsync(Proof proof, CoordinatorHost coordinator)
    {
        const string sentence = "a transaction that Rune did not end";
        const int all = WorkerSettings.Rows, half = all / 2;
        // Without the look, so that no permission helps and only the row in the temporary table is left.
        var noLook = Plain with { Without = Rule.Look };
        (string Name, WorkerSettings Settings, State State, int Rows)[] cases =
        [
            ("the load, a trigger commits", noLook with { Trigger = "commit" }, State.Unknown, half),
            ("the load, a trigger commits and then fails with an error of its own", noLook with { Trigger = "commit, error" }, State.Unknown, half),
            ("the load, a trigger commits and begins a new one", noLook with { Trigger = "commit, begin" }, State.Unknown, half),
            ("the load, a trigger rolls back", noLook with { Trigger = "rollback" }, State.Failed, 0),
            ("the load, a trigger rolls back, with permission before the first row", Plain with { Trigger = "rollback" }, State.Failed, 0),
            ("the load, a trigger commits, with permission before the first row", Plain with { Trigger = "commit" }, State.Unknown, half),
            // Nobody can tell this one from a trigger that only refuses a row. ANSWER.md says so.
            ("the load, a trigger rolls back and then writes a row of the load", Plain with { Trigger = "rollback, write" }, State.Unknown, 1),
            ("the load, a trigger does no harm", noLook with { Trigger = "nothing" }, State.Committed, all),
            ("the load, a trigger does no harm, and a row fails", noLook with { Trigger = "nothing", BadRow = true }, State.Failed, 0),
            ("the load, a trigger does no harm, and a row fails, with permission before the first row", Plain with { Trigger = "nothing", BadRow = true }, State.Failed, 0),
            ("plain SQL, a trigger commits", noLook with { Sql = OwnSql.Commits }, State.Unknown, all),
            ("plain SQL, a trigger behind a view commits", noLook with { Sql = "INSERT dbo.SideView VALUES ('commit')" }, State.Unknown, all),
            ("plain SQL, a trigger behind a function commits", noLook with { Sql = "INSERT dbo.SideFunction() VALUES ('commit')" }, State.Unknown, all),
            ("plain SQL, a trigger of the database commits", noLook with { Sql = "SELECT 1 AS a INTO work.Made3" }, State.Unknown, all),
            ("plain SQL, a trigger behind a cascade commits", noLook with { Sql = "INSERT dbo.Parent VALUES (1); INSERT dbo.Child VALUES (1); DELETE dbo.Parent WHERE id = 1" }, State.Unknown, all),
            ("plain SQL, a trigger rolls back", noLook with { Sql = "INSERT dbo.Side VALUES ('rollback')" }, State.Failed, 0),
            ("SQL that catches the error of a trigger that rolled back, writes and then fails", Plain with { Sql = $"{OwnSql.Caught}; {OwnSql.Rows}; THROW 50000, 'no', 1;", WithValue = true }, State.Unknown, all),
            ("plain SQL that fails without a trigger", noLook with { Sql = "SELECT 1 / 0" }, State.Failed, 0),
            ("marked SQL that rolls back, writes and then fails stays Unknown", Plain with { Sql = "ROLLBACK; INSERT dbo.Loaded (step, attempt, n, note) VALUES (@step, @attempt, 1, ''); THROW 50000, 'no', 1;", WithValue = true }, State.Unknown, 1)
        ];
        await proof.SideBySideAsync(cases.Select(one => (Func<Task>)(async () =>
        {
            var run = await Sentences.OnceAsync(proof, coordinator, one.Settings);
            proof.Case($"{sentence}: {one.Name}", run.Attempt.State == one.State && run.Rows == one.Rows && (one.State != State.Unknown || run.Attempt.Reported == nameof(Outcome.Ended)), $"{run.Attempt.State}, reported {run.Attempt.Reported}, {run.Rows} rows: {run.Attempt.Why?.ReplaceLineEndings(" ")}");
        })));
        var failed = await Sentences.OnceAsync(proof, coordinator, Plain with { Sql = OwnSql.Commits, Without = Rule.End });
        proof.Case("left out: without the row an error counts as Failed although a trigger had committed", failed.Attempt.State == State.Failed && failed.Rows == all, $"{failed.Attempt.State}, {failed.Rows} rows");
        var hidden = await Sentences.OnceAsync(proof, coordinator, Plain with { Sql = $"{OwnSql.Caught}; {OwnSql.Rows}; THROW 50000, 'no', 1;", WithValue = true, Marked = false, Without = Rule.Hides });
        proof.Case("left out: the row alone calls SQL that caught an error Failed", hidden.Attempt.State == State.Failed && hidden.Rows == all, $"{hidden.Attempt.State}, {hidden.Rows} rows");
    }

    /// <summary>The trigger has committed and still runs, so the worker has heard nothing, when the worker, its line or its contact is lost.</summary>
    private static async Task LostInTheMiddleAsync(Proof proof, CoordinatorHost coordinator)
    {
        const string trigger = "commit, wait";
        (string Name, WorkerSettings Settings, bool Cut, State State, int Rows)[] cases =
        [
            ("left out: without the look for triggers an attempt is closed with its rows there", Plain with { Trigger = trigger, Without = Rule.Look }, false, State.Closed, WorkerSettings.Rows / 2),
            ("permission before the first row: a trigger commits, and its process dies", Plain with { Trigger = trigger }, false, State.Unknown, WorkerSettings.Rows / 2),
            ("permission before the first row: a trigger commits, and the line to the database is cut", Plain with { Trigger = trigger }, true, State.Unknown, WorkerSettings.Rows / 2)
        ];
        await proof.SideBySideAsync(cases.Select(one => (Func<Task>)(async () =>
        {
            var run = await Sentences.OnceAsync(proof, coordinator, one.Settings, "open", (machine, id) => { _ = OwnSql.OnceRowsAreThereAsync(proof, machine, one.Cut ? machine.Database.Cut : machine.Kill); return Task.CompletedTask; });
            proof.Case(one.Name, run.Attempt.State == one.State && run.Rows == one.Rows, $"{run.Attempt.State}, {run.Rows} rows: {run.Attempt.Why}");
        })));
        var (late, _) = await OwnSql.LoseAsync(proof, coordinator, Plain with { Trigger = trigger }, asks: true);
        proof.Case("permission before the first row: a trigger commits, and contact is lost", late.Attempt.State == State.Unknown && late.Rows == WorkerSettings.Rows / 2, $"{late.Attempt.State}, {late.Rows} rows");
        (late, _) = await OwnSql.LoseAsync(proof, coordinator, Plain with { Sql = "WAITFOR DELAY '00:00:05'; " + OwnSql.Commits }, asks: true);
        proof.Case("permission before plain SQL: a trigger commits after contact was lost", late.Attempt.State == State.Unknown && late.Rows == WorkerSettings.Rows, $"{late.Attempt.State}, {late.Rows} rows");
        await LostQuestionAsync(proof, coordinator);
        var none = await Sentences.OnceAsync(proof, coordinator, Plain, "half", (machine, _) => { machine.Kill(); return Task.CompletedTask; });
        proof.Case("permission before the first row: a table without a trigger is closed", none.Attempt.State == State.Closed && none.Rows == 0, $"{none.Attempt.State}, {none.Rows} rows");
        var harmless = await Sentences.OnceAsync(proof, coordinator, Plain with { Trigger = "nothing" }, "half", (machine, _) => { machine.Kill(); return Task.CompletedTask; });
        proof.Case("the price of the look: a table with a harmless trigger is Unknown", harmless.Attempt.State == State.Unknown && harmless.Rows == 0, $"{harmless.Attempt.State}, {harmless.Rows} rows");
    }

    /// <summary>The worker got the error, and its line is cut before it can ask how the transaction ended.</summary>
    private static async Task LostQuestionAsync(Proof proof, CoordinatorHost coordinator)
    {
        const string name = "a trigger commits, and the line is cut between the error and the question how it ended";
        const int all = WorkerSettings.Rows;
        var sql = Plain with { Sql = "WAITFOR DELAY '00:00:02'; " + OwnSql.Commits };
        // It holds the next request after the one that gets the error.
        Task CutTheQuestion(Machine machine, bool rows)
        {
            long before = machine.Database.Passed(Direction.Request);
            _ = Task.Run(async () =>
            {
                while (rows ? await proof.Target.CountAsync(machine.Step) == 0 : machine.Database.Passed(Direction.Request) == before) await Task.Delay(20);
                await machine.Database.HoldNext(Direction.Request);
                machine.Database.Cut();
                machine.Database.Set(Line.Pass);
            });
            return Task.CompletedTask;
        }
        var plain = await Sentences.OnceAsync(proof, coordinator, sql, "asking", (machine, _) => CutTheQuestion(machine, false));
        proof.Case($"plain SQL: {name}", plain.Attempt is { State: State.Unknown, Reported: nameof(Outcome.NoAnswer), Why: "the SQL got error 3609" } && plain.Rows == all, $"{plain.Attempt.State}, reported {plain.Attempt.Reported}, {plain.Rows} rows: {plain.Attempt.Why}");
        var load = await Sentences.OnceAsync(proof, coordinator, Plain with { Trigger = "commit, wait" }, "asking", (machine, _) => CutTheQuestion(machine, true));
        proof.Case($"the load: {name}", load.Attempt is { State: State.Unknown, Reported: nameof(Outcome.NoAnswer) } && load.Attempt.Why?.Contains("ended in the trigger") == true && load.Rows == all / 2, $"{load.Attempt.State}, reported {load.Attempt.Reported}, {load.Rows} rows: {load.Attempt.Why?.ReplaceLineEndings(" ")}");

        var way = Way.All.First(way => way is { Choice: Choice.MyOwnCheck, Sees: true });
        foreach (string? mistake in new[] { null, "calls a lost question failed" })
        {
            var step = new StepRun(coordinator, proof.Sees, way, mistake);
            await step.RunAsync(special: sql, atPoint: (machine, said) => said == "asking" ? CutTheQuestion(machine, false) : Task.CompletedTask);
            var (verdict, what) = await Checker.JudgeAsync(coordinator, proof.Target, step, way);
            if (mistake is null) proof.Case($"a whole step is not doubled: {name}", verdict == Verdict.Right && step.Attempts.Count == 1, $"{verdict}, {what}, {step.Attempts.Count} attempts");
            else proof.Case("mistake: a question that got no answer counts as not committed, and the step is doubled", verdict == Verdict.Wrong && what.Contains("doubled"), $"{verdict}, {what}, {step.Attempts.Count} attempts");
        }
    }

    /// <summary>What the look finds, and what it only knows that it cannot see.</summary>
    private static async Task LookFirstAsync(Proof proof)
    {
        var admin = (SqlServerTarget)proof.Target;
        var narrow = await new SqlServerSentences(proof, null!).LoginAsync("narrow", "");
        await admin.ScalarAsync("GRANT INSERT, DELETE ON dbo.Parent TO narrow; GRANT INSERT ON dbo.Triggered TO narrow; GRANT INSERT ON dbo.Side TO narrow; DENY VIEW DEFINITION ON dbo.Side TO narrow; GRANT INSERT ON dbo.SideByAnotherName TO narrow");
        // It may see every table except the one that the delete cascades to.
        var denied = await new SqlServerSentences(proof, null!).LoginAsync("denied", "VIEW DEFINITION");
        await admin.ScalarAsync("GRANT DELETE ON dbo.Parent TO denied; DENY VIEW DEFINITION ON dbo.Child TO denied");
        const string trigger = "has a trigger", unseen = "cannot be seen here", cascade = "may cascade", function = "through a function";
        (ITarget Login, string Sql, string? Why)[] cases =
        [
            (ITarget.Of(proof.Sees), "INSERT dbo.Side VALUES ('x')", trigger), (ITarget.Of(proof.Sees), "INSERT side VALUES ('x')", trigger), (ITarget.Of(proof.Sees), "MERGE dbo.Side AS s USING (VALUES (1)) AS v (a) ON 1 = 0 WHEN MATCHED THEN DELETE;", trigger),
            (ITarget.Of(proof.Sees), "UPDATE s SET does = 'x' FROM dbo.Side AS s", trigger), (ITarget.Of(proof.Sees), "WITH s AS (SELECT * FROM dbo.Side) DELETE s", trigger), (ITarget.Of(proof.Sees), "INSERT dbo.SideByAnotherName VALUES ('x')", trigger),
            (ITarget.Of(proof.Sees), "INSERT dbo.SideView VALUES ('x')", "is not a table"), (ITarget.Of(proof.Sees), "SELECT 1 AS a INTO dbo.New", "makes a table"), (ITarget.Of(proof.Sees), "SELECT 1 AS a INTO #new", null),
            // Through a function, also under another name. Only one that is read does no harm.
            (ITarget.Of(proof.Sees), "INSERT dbo.SideFunction() VALUES ('x')", function), (ITarget.Of(proof.Sees), "INSERT SideFunction() VALUES ('x')", function), (ITarget.Of(proof.Sees), "UPDATE dbo.SideFunction() SET does = 'x'", function), (ITarget.Of(proof.Sees), "DELETE dbo.SideFunction()", function),
            (ITarget.Of(proof.Sees), "MERGE dbo.SideFunction() AS s USING (VALUES (1)) AS v (a) ON 1 = 0 WHEN NOT MATCHED THEN INSERT VALUES ('x');", function), (ITarget.Of(proof.Sees), "UPDATE f SET does = 'x' FROM dbo.SideFunction() AS f", function), (ITarget.Of(proof.Sees), "DELETE SideFunction FROM dbo.SideFunction()", function),
            (ITarget.Of(proof.Sees), "WITH f AS (SELECT * FROM dbo.SideFunction()) INSERT f VALUES ('x')", function), (ITarget.Of(proof.Sees), "WITH f AS (SELECT * FROM dbo.SideFunction()) MERGE f USING (VALUES (1)) AS v (a) ON 1 = 0 WHEN NOT MATCHED THEN INSERT VALUES ('x');", function), (ITarget.Of(proof.Sees), "DELETE f FROM (SELECT * FROM dbo.SideFunction()) AS f", function),
            (ITarget.Of(proof.Sees), "INSERT dbo.Quiet SELECT 1 FROM dbo.SideFunction()", null), (ITarget.Of(proof.Sees), "SELECT * FROM dbo.SideFunction()", null),
            (ITarget.Of(proof.Sees), "INSERT dbo.Quiet OUTPUT 'x' INTO dbo.Side VALUES (1)", trigger), (ITarget.Of(proof.Sees), "DELETE q OUTPUT 'x' INTO dbo.Side FROM dbo.Quiet AS q", trigger),
            // Only read, so it does not matter what it is.
            (ITarget.Of(proof.Sees), "INSERT dbo.Quiet SELECT 1 FROM dbo.Side", null), (ITarget.Of(proof.Sees), "INSERT Quiet SELECT 1 FROM dbo.SideView", null), (ITarget.Of(proof.Sees), "INSERT dbo.Quiet SELECT database_id FROM master.sys.databases", null),
            (ITarget.Of(proof.Sees), "UPDATE q SET id = 1 FROM dbo.Quiet AS q JOIN dbo.Side AS s ON 1 = 1", null), (ITarget.Of(proof.Sees), "DELETE dbo.Quiet WHERE EXISTS (SELECT * FROM dbo.SideView)", null),
            (ITarget.Of(proof.Sees), "MERGE dbo.Quiet AS q USING dbo.Side AS s ON 1 = 0 WHEN NOT MATCHED THEN INSERT VALUES (1);", null), (ITarget.Of(proof.Sees), "WITH s AS (SELECT * FROM dbo.Side) INSERT dbo.Quiet SELECT 1 FROM s", null),
            // Written to, however it is called.
            (ITarget.Of(proof.Sees), "INSERT dbo.Quiet VALUES (1); INSERT dbo.Side SELECT 'x' FROM dbo.Quiet", trigger), (ITarget.Of(proof.Sees), "UPDATE s SET does = 'x' FROM dbo.Quiet AS q JOIN dbo.Side AS s ON 1 = 1", trigger), (ITarget.Of(proof.Sees), "DELETE Side FROM dbo.Quiet CROSS JOIN dbo.Side", trigger),
            (ITarget.Of(proof.Sees), "DELETE Quiet FROM work.Quiet", trigger), (ITarget.Of(proof.Sees), "DELETE Quiet FROM dbo.Side AS Quiet", trigger), (ITarget.Of(proof.Sees), "UPDATE S SET does = 'x' FROM dbo.Side AS s", unseen),
            (ITarget.Of(proof.Sees), "DELETE d FROM (SELECT * FROM dbo.Side) AS d", trigger), (ITarget.Of(proof.Sees), "WITH s AS (SELECT * FROM dbo.Side), t AS (SELECT * FROM s) UPDATE t SET does = 'x'", trigger), (ITarget.Of(proof.Sees), "WITH S AS (SELECT * FROM dbo.Side) DELETE s", trigger),
            (ITarget.Of(proof.Sees), "INSERT dbo.Elsewhere VALUES (1)", unseen), (ITarget.Of(proof.Sees), "INSERT master.dbo.t VALUES (1)", unseen),
            (ITarget.Of(proof.Sees), "DELETE dbo.Parent", cascade), (ITarget.Of(proof.Sees), "INSERT dbo.Parent VALUES (2)", null), (ITarget.Of(proof.Sees), "INSERT dbo.Quiet VALUES (1)", null), (ITarget.Of(proof.Sees), "INSERT varia_proof_commit.dbo.Quiet VALUES (1)", null),
            (ITarget.Of(proof.Sees), "UPDATE q SET id = 1 FROM dbo.Quiet AS q", null), (ITarget.Of(proof.Sees), "INSERT #t VALUES (1)", null), (ITarget.Of(proof.Sees), "DECLARE @t table (a int); INSERT @t VALUES (1)", null), (ITarget.Of(proof.Sees), "SELECT * FROM dbo.Side", null),
            (narrow, "INSERT dbo.Triggered (n) VALUES (1)", trigger), (narrow, "INSERT dbo.Side VALUES ('x')", unseen), (narrow, "INSERT dbo.SideByAnotherName VALUES ('x')", unseen), (narrow, "DELETE dbo.Parent", cascade), (narrow, "INSERT dbo.Parent VALUES (2)", null),
            (denied, "DELETE dbo.Parent", cascade),
            // A short name that is also the name of a table that this login may not see.
            (narrow, "INSERT Side SELECT 'x' FROM dbo.Parent AS Side", unseen), (narrow, "MERGE Side AS s USING dbo.Parent AS Side ON 1 = 0 WHEN NOT MATCHED THEN INSERT VALUES ('x');", unseen),
            (narrow, "UPDATE Side SET does = 'x' WHERE EXISTS (SELECT * FROM dbo.Triggered AS Side)", unseen), (narrow, "WITH a AS (SELECT * FROM Side), Side AS (SELECT 1 AS x) DELETE a", unseen), (narrow, "INSERT Side VALUES ('x'); WITH Side AS (SELECT 1 AS x) SELECT * FROM Side", unseen),
            // And one that is only a short name.
            (ITarget.Of(proof.Sees), "WITH q AS (SELECT * FROM dbo.Quiet), r AS (SELECT * FROM q) DELETE r", null), (ITarget.Of(proof.Sees), "DELETE q FROM (dbo.Quiet AS p JOIN dbo.Quiet AS q ON p.id = q.id)", null)
        ];
        var bad = new List<string>();
        foreach (var (login, sql, why) in cases)
        {
            await using var load = await login.BeginAsync("look", "look");
            string? found = await load.WhyAskFirstAsync(null, false, sql);
            if (why is null ? found is not null : found?.EndsWith(why, StringComparison.Ordinal) != true) bad.Add($"{(login == narrow ? "narrow: " : login == denied ? "denied: " : "")}{sql} gave {found ?? "nothing"}");
            if (why is not null) continue;
            // The server has to agree that nothing ends the transaction.
            await load.RunAsync(sql, false);
            if (await load.WasCommittedAsync() != false) bad.Add($"{sql} was committed");
        }
        proof.Case("the look finds a trigger, or says that it cannot see", bad.Count == 0, $"{cases.Length - bad.Count} of {cases.Length}{string.Concat(bad.Select(one => "; " + one))}");
        int behindView = (int)(await admin.ScalarAsync("SELECT count(*) FROM sys.triggers WHERE parent_id = OBJECT_ID('dbo.SideView')"))!;
        await using var connection = await narrow.OpenAsync();
        int keys = (int)(await SqlServerTarget.ScalarAsync(connection, null, "SELECT count(*) FROM sys.foreign_keys WHERE referenced_object_id = OBJECT_ID('dbo.Parent')"))!;
        proof.Case("a view does not list the trigger of its table, and a login may not see a cascade", behindView == 0 && keys == 0, $"{behindView} triggers on the view, {keys} foreign keys seen");
    }

    /// <summary>Every fault at every point on loads that ask for permission first. The matrix of the combinations has the others.</summary>
    private static async Task EveryFaultAsync(Proof proof)
    {
        Way sees = Way.All[0], blind = Way.All[1];
        Point[] beforeTheRows = [Point.Open, Point.RequestOnItsWay, Point.YesOnItsWay];
        // Once a trigger has committed, the load is Unknown and only a person can go on. Such a load reaches no later point.
        (string Name, WorkerSettings Settings, Way Way, Point[] Points, Verdict[] Good)[] groups =
        [
            ("a table with a harmless trigger", Plain with { Trigger = "nothing" }, sees, Enum.GetValues<Point>(), [Verdict.Right]),
            ("a table with a harmless trigger, without the right", Plain with { Trigger = "nothing" }, blind, Enum.GetValues<Point>(), [Verdict.Right, Verdict.Unknown]),
            ("a procedure that does no harm", Plain with { Sql = "EXEC dbo.Works" }, sees, Enum.GetValues<Point>(), [Verdict.Right]),
            ("a procedure that does no harm, without the right", Plain with { Sql = "EXEC dbo.Works" }, blind, Enum.GetValues<Point>(), [Verdict.Right, Verdict.Unknown]),
            ("a table with a trigger that commits", Plain with { Trigger = "commit" }, sees, beforeTheRows, [Verdict.Unknown])
        ];
        await FaultsAsync(proof, groups);
    }

    public static async Task FaultsAsync(Proof proof, (string Name, WorkerSettings Settings, Way Way, Point[] Points, Verdict[] Good)[] groups)
    {
        foreach (var (name, settings, way, points, good) in groups)
        {
            var all = from fault in Enum.GetValues<Fault>() from point in points select (fault, point, way);
            var results = await Combinations.RunAsync(proof.Admin, proof.Sees, proof.Blind, all, special: settings);
            var bad = results.Where(result => !good.Contains(result.Verdict) || !result.Struck || !result.AllEnded).ToList();
            foreach (var result in bad.Take(10)) proof.Say($"{result.Fault} at {result.Point}: {result.First} ({result.FirstWhy}), {result.Verdict}, {result.What}. {result.Story}");
            proof.Case($"every fault at every point: {name}", results.Count > 0 && bad.Count == 0,
                $"{results.Count - bad.Count} of {results.Count}: {Combinations.Count(results)}, {results.Count(result => result.First == State.Unknown)} first attempts Unknown{(proof.Target is PostgresTarget ? $", {results.Count(result => result.SettledByTarget)} settled by the database" : "")}");
        }
    }
}
