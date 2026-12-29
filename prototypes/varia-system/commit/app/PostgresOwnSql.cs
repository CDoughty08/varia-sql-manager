using System.Data;
using System.Diagnostics;
using Npgsql;

/// <summary>What the rules for your own SQL and for triggers mean on PostgreSQL. No parser reads its SQL here, so all of it is marked.</summary>
static class PostgresOwnSql
{
    private const string Rows = "INSERT INTO loaded (step, attempt, n, note) SELECT @step, @attempt, n, '' FROM generate_series(1, 100) AS n";
    private static readonly WorkerSettings Plain = Sentences.Plain;

    /// <summary>Ends: the SQL ends Rune's transaction. Stays: it does not. Refused: the server gives an error, and the transaction is still Rune's.</summary>
    private enum Kind { Ends, Stays, Refused }

    private static readonly (Kind Kind, string Sql)[] Texts =
    [
        (Kind.Ends, "COMMIT"), (Kind.Ends, "END"), (Kind.Ends, "commit work"), (Kind.Ends, "ROLLBACK"), (Kind.Ends, "ABORT"), (Kind.Ends, "COMMIT AND CHAIN"), (Kind.Ends, "ROLLBACK AND CHAIN"), (Kind.Ends, "COMMIT; BEGIN"), (Kind.Ends, "ROLLBACK; BEGIN; SELECT 1 / 0"),
        (Kind.Ends, "SELECT 1; COMMIT"), (Kind.Ends, "/* /* */ */ COMMIT"), (Kind.Ends, "-- x\nCOMMIT"), (Kind.Ends, "SELECT 'it''s'; COMMIT"), (Kind.Ends, "SELECT E'\\''; COMMIT"), (Kind.Ends, "SELECT $a$;$a$; COMMIT"), (Kind.Ends, "SELECT 1 AS \"a;\"; COMMIT"),
        (Kind.Ends, "PREPARE TRANSACTION 'varia_text'"),
        (Kind.Stays, "SELECT 'COMMIT'"), (Kind.Stays, "SELECT 1 -- COMMIT"), (Kind.Stays, "SELECT $a$; COMMIT;$a$"), (Kind.Stays, "BEGIN"), (Kind.Stays, "SAVEPOINT s"), (Kind.Stays, "SAVEPOINT s; INSERT INTO quiet VALUES (1); ROLLBACK TO SAVEPOINT s; RELEASE SAVEPOINT s"),
        (Kind.Stays, "CALL works()"), (Kind.Stays, "DO $$ BEGIN PERFORM 1; END $$"), (Kind.Stays, "DO $$ BEGIN PERFORM 1 / 0; EXCEPTION WHEN OTHERS THEN NULL; END $$"), (Kind.Stays, "DO $$ BEGIN CALL commits(); EXCEPTION WHEN OTHERS THEN NULL; END $$"),
        (Kind.Stays, "INSERT INTO side VALUES ('catch')"), (Kind.Stays, "CREATE TABLE made (id int)"), (Kind.Stays, "TRUNCATE quiet"), (Kind.Stays, "NOTIFY varia"), (Kind.Stays, "SET LOCAL work_mem = '8MB'"), (Kind.Stays, "PREPARE one AS SELECT 1; EXECUTE one; DEALLOCATE one"),
        (Kind.Refused, "CALL commits()"), (Kind.Refused, "DO $$ BEGIN COMMIT; END $$"), (Kind.Refused, "DO $$ BEGIN ROLLBACK; END $$"), (Kind.Refused, "DO $$ BEGIN EXECUTE 'COMMIT'; END $$"), (Kind.Refused, "DO $$ BEGIN EXECUTE 'COM' || 'MIT AND CHAIN'; END $$"), (Kind.Refused, "SELECT commits_too()"),
        (Kind.Refused, "INSERT INTO side VALUES ('commit')"), (Kind.Refused, "INSERT INTO side VALUES ('rollback')"), (Kind.Refused, "INSERT INTO side VALUES ('execute')"), (Kind.Refused, "INSERT INTO side VALUES ('call')"), (Kind.Refused, "PREPARE one AS COMMIT"),
        (Kind.Refused, "SELECT 1 / 0"), (Kind.Refused, "SELECT 1; SELECT 1 / 0"), (Kind.Refused, "COMIT"), (Kind.Refused, "VACUUM quiet"), (Kind.Refused, "CREATE INDEX CONCURRENTLY ON quiet (id)"), (Kind.Refused, "CREATE DATABASE made")
    ];

    public static async Task AllAsync(Proof proof)
    {
        await using var coordinator = await CoordinatorHost.StartAsync();
        await TextsAsync(proof);
        await ElsewhereAsync(proof);
        await CommitOfAFailedOneAsync(proof);
        await EndsAsync(proof, coordinator);
        await FailsAfterAWriteElsewhereAsync(proof, coordinator);
        await OtherRoleAsync(proof, coordinator);
        await LateAsync(proof, coordinator);
        await Safeguards.GoesOnAsync(proof, coordinator, $"ROLLBACK; SELECT pg_sleep(8); {Rows}");
        await GoneIsGoneAsync(proof);
        await LockAsync(proof);
        await StatisticsAsync(proof, coordinator);
        await OutlivesAsync(proof);
        await EveryFaultAsync(proof);
    }

    private static string Short(string sql) => sql.ReplaceLineEndings("\\n");

    /// <summary>The server decides what each text does, once as it is and once inside a DO block.</summary>
    private static async Task TextsAsync(Proof proof)
    {
        foreach (bool guarded in new[] { false, true })
        {
            List<string> bad = [], harmless = [];
            foreach (var (kind, sql) in Texts)
            {
                await using var load = await ITarget.Of(proof.Admin).BeginAsync("text", "text");
                var (error, _) = await load.RunAsync(guarded ? PostgresTarget.Guarded(sql) : sql, false);
                bool open = (await load.LookInsideAsync()).StillOpen;
                bool right = guarded ? open && (kind != Kind.Ends || error is not null) : kind switch { Kind.Ends => !open, Kind.Stays => open && error is null, _ => open && error is not null };
                if (guarded && kind == Kind.Stays && error is not null) harmless.Add(Short(sql));
                if (!right) bad.Add($"{Short(sql)} ({(open ? "still open" : "ended")}, {error ?? "no error"})");
            }
            if (!guarded) await ((PostgresTarget)proof.Target).ScalarAsync("ROLLBACK PREPARED 'varia_text'");
            proof.Case(guarded ? "inside a DO block no SQL ends the transaction, and what tries to gets an error" : "only a statement of its own ends the transaction: a procedure, a function, a trigger and a DO block cannot", bad.Count == 0,
                $"{Texts.Length} texts, {Texts.Count(text => text.Kind == Kind.Ends)} of them with an end{(harmless.Count > 0 ? $"; also refused, although it does no harm: {string.Join(" and ", harmless)}" : "")}{string.Concat(bad.Select(one => "; wrong: " + one))}");
        }
    }

    /// <summary>What acts outside the transaction, and what only looks like it.</summary>
    private static async Task ElsewhereAsync(Proof proof)
    {
        var admin = (PostgresTarget)proof.Target;
        // A message goes out with the commit, or not at all.
        await using var listener = await admin.OpenAsync();
        await PostgresTarget.ScalarAsync(listener, "LISTEN varia");
        var heard = new List<string>();
        listener.Notification += (_, message) => heard.Add(message.Payload);
        foreach (bool commit in new[] { false, true })
        {
            await using var load = await proof.Target.BeginAsync("notify", "notify");
            await load.RunAsync($"NOTIFY varia, '{(commit ? "committed" : "rolled back")}'", false);
            if (commit) await load.CommitAsync();
        }
        while (await listener.WaitAsync(1000)) { }
        proof.Case("NOTIFY is sent with the commit and not before", heard.SequenceEqual(["committed"]), string.Join(", ", heard));

        string step = Guid.NewGuid().ToString("N");
        await using (var load = await proof.Target.BeginAsync(step, step)) await load.RunAsync("SELECT elsewhere(@step, @attempt)", true);
        int left = await proof.Target.CountAsync(step);
        proof.Case("what a function does over a connection of its own stays after a rollback", left == 1, $"{left} row");

        // It outlives its connection, and may still be committed by anybody.
        var prepared = await proof.Target.BeginAsync(step, step);
        await prepared.RunAsync("PREPARE TRANSACTION 'varia_left'", false);
        var inside = await prepared.LookInsideAsync();
        await prepared.DisposeAsync();
        await proof.Target.TruthAsync(step);
        var still = await proof.Target.LookAsync(inside.Old with { UntilGone = true });
        await admin.ScalarAsync("ROLLBACK PREPARED 'varia_left'");
        var after = await proof.Target.LookAsync(inside.Old with { UntilGone = true });
        proof.Case("a prepared transaction still counts as running after its connection is gone", !inside.StillOpen && still == Sight.Active && after == Sight.Over, $"{still}, then {after}");
    }

    private static async Task CommitOfAFailedOneAsync(Proof proof)
    {
        await using var load = await proof.Target.BeginAsync("failed", "failed");
        var old = (await load.LookInsideAsync()).Old;
        await load.RunAsync("SELECT 1 / 0", false);
        var (outcome, why) = await load.CommitAsync();
        var sight = await proof.Target.LookAsync(old);
        proof.Case("a COMMIT after an error commits nothing", sight == Sight.RolledBack, $"the driver says {outcome}{(why is null ? "" : ", " + why)}, the server says {sight}");
    }

    private static async Task EndsAsync(Proof proof, CoordinatorHost coordinator)
    {
        const string sentence = "SQL that ends the transaction gives Unknown", refused = "PostgreSQL does not let it end the transaction, so it is Failed", open = "SQL that leaves the transaction open is no Unknown";
        const int all = WorkerSettings.Rows;
        (string Name, WorkerSettings Settings, State State, int Rows, bool Dies)[] cases =
        [
            ($"{sentence}: COMMIT", Plain with { Sql = "COMMIT" }, State.Unknown, all, false),
            ($"{sentence}: ROLLBACK", Plain with { Sql = "ROLLBACK" }, State.Unknown, 0, false),
            ($"{sentence}: COMMIT AND CHAIN, which begins a new one at once", Plain with { Sql = "COMMIT AND CHAIN" }, State.Unknown, all, false),
            ($"{sentence}: COMMIT and then a new transaction", Plain with { Sql = "COMMIT; BEGIN" }, State.Unknown, all, false),
            ($"{sentence}: COMMIT, a new transaction and an error", Plain with { Sql = "COMMIT; BEGIN; SELECT 1 / 0" }, State.Unknown, all, false),
            ($"{sentence}: COMMIT and then an error", Plain with { Sql = "COMMIT; SELECT 1 / 0" }, State.Unknown, all, false),
            ($"{sentence}: COMMIT and then an error, and a person took the mark away", Plain with { Sql = "COMMIT; SELECT 1 / 0", Marked = false }, State.Unknown, all, false),
            ($"{sentence}: ROLLBACK, writes, commits and then an error, and a person took the mark away", Plain with { Sql = $"ROLLBACK; {Rows}; COMMIT; SELECT 1 / 0", WithValue = true, Marked = false }, State.Unknown, all, false),
            ($"{sentence}: COMMIT and then its process dies", Plain with { Sql = "COMMIT" }, State.Unknown, all, true),
            ($"{sentence}: PREPARE TRANSACTION", Plain with { Sql = "PREPARE TRANSACTION 'varia_worker'" }, State.Unknown, 0, false),
            ($"{refused}: a procedure that commits", Plain with { Sql = "CALL commits()" }, State.Failed, 0, false),
            ($"{refused}: a DO block that commits", Plain with { Sql = "DO $$ BEGIN COMMIT; END $$" }, State.Failed, 0, false),
            ($"{refused}: SQL that fires a trigger that commits", Plain with { Sql = "INSERT INTO side VALUES ('commit')" }, State.Failed, 0, false),
            ($"{refused}: the load fires a trigger that commits", Plain with { Trigger = "commit" }, State.Failed, 0, false),
            ($"{refused}: the load fires a trigger that rolls back", Plain with { Trigger = "rollback" }, State.Failed, 0, false),
            ($"{refused}: the load fires a trigger that calls a procedure that commits", Plain with { Trigger = "call" }, State.Failed, 0, false),
            ($"{refused}: the load fires a trigger that puts its COMMIT together at run time", Plain with { Trigger = "execute" }, State.Failed, 0, false),
            ($"{refused}: COMMIT inside a DO block of Rune", Plain with { Sql = PostgresTarget.Guarded("COMMIT"), Marked = false }, State.Failed, 0, false),
            ($"{open}: a trigger tries to commit and catches the error", Plain with { Trigger = "catch" }, State.Committed, all, false),
            ($"{open}: SQL that catches an error", Plain with { Sql = "DO $$ BEGIN PERFORM 1 / 0; EXCEPTION WHEN OTHERS THEN NULL; END $$" }, State.Committed, all, false),
            ($"{open}: a BEGIN that nothing ends", Plain with { Sql = "BEGIN" }, State.Committed, all, false),
            ($"{open}: a savepoint that nothing ends", Plain with { Sql = "SAVEPOINT s" }, State.Committed, all, false),
            ($"{open}: a procedure that commits nothing", Plain with { Sql = "CALL works()" }, State.Committed, all, false),
            ("a procedure that fails is Failed, because it cannot have committed", Plain with { Sql = "CALL fails()" }, State.Failed, 0, false),
            ("SQL that catches an error and then fails is Failed", Plain with { Sql = "DO $$ BEGIN PERFORM 1 / 0; EXCEPTION WHEN OTHERS THEN RAISE; END $$" }, State.Failed, 0, false),
            ("a row that fails in a table with a trigger is Failed", Plain with { Trigger = "nothing", BadRow = true }, State.Failed, 0, false),
            ("a trigger that waits for the commit and then refuses is Failed", Plain with { Sql = "INSERT INTO side VALUES ('deferred')" }, State.Failed, 0, false),
            ("SQL whose second statement fails is Failed", Plain with { Sql = "SELECT 1; SELECT 1 / 0" }, State.Failed, 0, false),
            ("SQL with a typing mistake is Failed", Plain with { Sql = "SELECT FROM WHERE" }, State.Failed, 0, false)
        ];
        await proof.SideBySideAsync(cases.Select(one => (Func<Task>)(async () =>
        {
            var run = await Sentences.OnceAsync(proof, coordinator, one.Settings, one.Dies ? "ran" : null, (machine, _) => { machine.Kill(); return Task.CompletedTask; });
            // A load that never came as far as its rows proves nothing.
            proof.Case(one.Name, run.Attempt.State == one.State && run.Rows == one.Rows && (one.State != State.Failed || run.Attempt.Why is not null), $"{run.Attempt.State}, {run.Rows} rows: {run.Attempt.Why?.ReplaceLineEndings(" ")}");
        })));
        await ((PostgresTarget)proof.Target).ScalarAsync("ROLLBACK PREPARED 'varia_worker'");

        var cut = await Sentences.OnceAsync(proof, coordinator, Plain with { Sql = "COMMIT; SELECT pg_sleep(5)" }, "half", (machine, id) => { _ = OwnSql.OnceRowsAreThereAsync(proof, machine, machine.Database.Cut); return Task.CompletedTask; });
        proof.Case($"{sentence}: COMMIT and then the line to the database is cut", cut.Attempt.State == State.Unknown && cut.Rows == all, $"{cut.Attempt.State}, {cut.Rows} rows: {cut.Attempt.Why}");

        // Nobody can see this in the transaction, and Failed runs the step again. ANSWER.md says so.
        var elsewhere = await Sentences.OnceAsync(proof, coordinator, Plain with { Trigger = "elsewhere", BadRow = true });
        proof.Case("a load that failed left nothing: its trigger writes a row over a connection of its own", elsewhere.Attempt.State == State.Failed && elsewhere.Rows == 0, $"{elsewhere.Attempt.State}, {elsewhere.Rows} rows");
        // The same without an error. With a look for triggers, permission would have come first.
        var lost = await Sentences.OnceAsync(proof, coordinator, Plain with { Trigger = "elsewhere" }, "half", (machine, _) => { machine.Kill(); return Task.CompletedTask; });
        proof.Case("the price of no look for triggers: a trigger writes over a connection of its own, its process dies, and the attempt is closed with that row there", lost.Attempt.State == State.Closed && lost.Rows == 1, $"{lost.Attempt.State}, {lost.Rows} rows");
        // Permission protects only against a second attempt that begins without asking. Here the server itself says that the load was rolled back.
        var after = new StepRun(coordinator, proof.Sees, Way.All[0]);
        await after.RunAsync(special: Plain with { Trigger = "elsewhere" }, atPoint: (machine, said) =>
        {
            if (said != "noted") return Task.CompletedTask;
            var caught = machine.Database.HoldNext(Direction.Request);
            _ = Task.Run(async () => { await caught; machine.Database.Cut(); machine.Database.Set(Line.Pass); });
            return Task.CompletedTask;
        });
        var rows = await proof.Target.TruthAsync(after.Step);
        int first = rows.GetValueOrDefault(after.Attempts[0]), second = rows.GetValueOrDefault(after.Attempts[^1]);
        proof.Case("the price of no look for triggers, after permission: the line is cut, the load is rolled back, and the step runs again with that row there from each attempt",
            after.FirstState == State.Unknown && after.FirstSettledByTarget && after.Attempts.Count == 2 && first == 1 && second == all + 1, $"{after.FirstState}, settled by the server, {after.Attempts.Count} attempts, {first} and {second} rows");
    }

    /// <summary>The transaction was rolled back as it should, so the step is Failed and runs again. What the SQL wrote over a connection of its own stays each time.
    /// Unknown for a procedure that fails would have asked a person after the first attempt. ANSWER.md says so.</summary>
    private static async Task FailsAfterAWriteElsewhereAsync(Proof proof, CoordinatorHost coordinator)
    {
        (string Name, string Sql)[] cases = [("a procedure", "CALL fails_elsewhere(@step, @attempt)"), ("a function in a SELECT", "SELECT elsewhere(@step, @attempt); SELECT 1 / 0")];
        await proof.SideBySideAsync(cases.Select(one => (Func<Task>)(async () =>
        {
            var run = new StepRun(coordinator, proof.Sees, Way.All[0]);
            await run.RunAsync(special: Plain with { Sql = one.Sql, WithValue = true });
            var rows = await proof.Target.TruthAsync(run.Step);
            proof.Case($"a step that failed is not done twice: {one.Name} writes a row over a connection of its own, and then the SQL fails", rows.Values.Sum() <= 1,
                $"{run.FirstState}, {run.Attempts.Count} attempts, {rows.Values.Sum()} rows from {rows.Count} of them");
        })));
    }

    /// <summary>The role in use decides who sees when a connection began. SQL of your own can change it, and a login can begin with another one.</summary>
    private static async Task OtherRoleAsync(Proof proof, CoordinatorHost coordinator)
    {
        const int all = WorkerSettings.Rows;
        foreach (string sql in new[] { "SET ROLE acting", "SET LOCAL ROLE acting" })
        {
            var run = await Sentences.OnceAsync(proof, coordinator, Plain with { Sql = sql });
            proof.Case($"SQL that leaves another role active is loaded as usual: {sql}", run.Attempt.State == State.Committed && run.Rows == all, $"{run.Attempt.State}, {run.Rows} rows: {run.Attempt.Why}");
        }

        var admin = (PostgresTarget)proof.Target;
        var login = await admin.LoginAsync("acts", proof.Sees.Password, false);
        await admin.ScalarAsync("GRANT acting TO acts; ALTER ROLE acts SET role = 'acting'");
        var once = await Sentences.OnceAsync(proof, coordinator, Plain with { Server = login, Sql = "CALL works()" });
        var target = ITarget.Of(login);
        string step = Guid.NewGuid().ToString("N");
        var load = await target.BeginAsync(step, step);
        var old = (await load.LookInsideAsync()).Old with { UntilGone = true };
        await load.RunAsync("ROLLBACK", false);
        var there = await target.LookAsync(old);
        var known = await admin.LookAsync(old);
        await load.DisposeAsync();
        await admin.TruthAsync(step);
        var gone = await target.LookAsync(old);
        proof.Case("a login that always acts as another role loads as usual, and cannot tell if the old connection is its own until it is gone", once.Attempt.State == State.Committed && once.Rows == all && there == Sight.CannotSee && known == Sight.CannotSee && gone == Sight.Over,
            $"{once.Attempt.State}, {once.Rows} rows, {there}, then {gone}");
    }

    /// <summary>The SQL is still running when the limit closes the attempt, and tries to commit a moment later.</summary>
    private static async Task LateAsync(Proof proof, CoordinatorHost coordinator)
    {
        const string closed = "a closed attempt can never commit", wait = "SELECT pg_sleep(5); ";
        (string Name, WorkerSettings Settings, bool Asks)[] cases =
        [
            ($"{closed}: Rune marks all SQL, so SQL that commits is Unknown and not closed", Plain with { Sql = wait + "COMMIT" }, true),
            ($"{closed}: SQL that commits, and a person took the mark away", Plain with { Sql = wait + "COMMIT", Marked = false }, false),
            ($"{closed}: SQL that commits, without a mark but inside a DO block of Rune", Plain with { Sql = PostgresTarget.Guarded(wait + "COMMIT"), Marked = false }, false),
            ($"{closed}: SQL without a mark fires a trigger that commits", Plain with { Sql = wait + "INSERT INTO side VALUES ('commit')", Marked = false }, false)
        ];
        await proof.SideBySideAsync(cases.Select(one => (Func<Task>)(async () =>
        {
            var (late, atClosing) = await OwnSql.LoseAsync(proof, coordinator, one.Settings, one.Asks);
            proof.Case(one.Name, one.Asks ? late.Attempt.State == State.Unknown && late.Rows == WorkerSettings.Rows : late.Attempt.State == State.Closed && late.Rows == 0,
                $"{late.Attempt.State} with {atClosing} rows, and later {late.Rows} rows, {(late.Attempt.Alert is null ? "no alert" : "an alert")}");
        })));
    }

    /// <summary>The line is cut while SQL writes one row after another, each committed by itself.</summary>
    private static async Task GoneIsGoneAsync(Proof proof)
    {
        const int rounds = 60;
        int more = 0, empty = 0;
        long longest = 0;
        var admin = (PostgresTarget)proof.Target;
        async Task<(Relay Relay, ILoad Load, OldTransaction Old, Task Running)> WriteAsync(string step, string first)
        {
            var relay = new Relay(proof.Sees.Host, proof.Sees.Port);
            var load = await ITarget.Of(proof.Sees with { Host = "127.0.0.1", Port = relay.Port }).BeginAsync(step, step);
            var old = (await load.LookInsideAsync()).Old with { UntilGone = true };
            await load.RunAsync("ROLLBACK", false);
            await load.RunAsync(first, false);
            var running = load.RunAsync($"DO $$ BEGIN LOOP INSERT INTO loaded (step, attempt, n, note) VALUES ('{step}', '{step}', 1, ''); COMMIT; END LOOP; END $$", false);
            while (await proof.Target.CountAsync(step) == 0) await Task.Delay(5);
            relay.Cut();
            return (relay, load, old, running);
        }
        async Task EndAsync((Relay Relay, ILoad Load, OldTransaction Old, Task Running) one)
        {
            try { await one.Running; } catch (Exception error) when (error is NpgsqlException or InvalidOperationException or IOException) { }
            await one.Load.DisposeAsync();
            one.Relay.Dispose();
        }
        await proof.SideBySideAsync(Enumerable.Range(0, rounds).Select(_ => (Func<Task>)(async () =>
        {
            string step = Guid.NewGuid().ToString("N");
            var one = await WriteAsync(step, "SELECT 1");
            var clock = Stopwatch.StartNew();
            await Safeguards.UntilOverAsync(proof.Target, one.Old);
            long took = clock.ElapsedMilliseconds;
            int atOnce = await proof.Target.CountAsync(step);
            await Task.Delay(300);
            int later = await proof.Target.CountAsync(step);
            await EndAsync(one);
            if (later != atOnce) Interlocked.Increment(ref more);
            if (atOnce == 0) Interlocked.Increment(ref empty);
            lock (proof) longest = Math.Max(longest, took);
        })));
        proof.Case("once the old connection is gone, its SQL writes nothing more", more == 0 && empty == 0, $"{more} of {rounds} wrote more, gone after {longest} ms at the longest");

        string left = Guid.NewGuid().ToString("N");
        var endless = await WriteAsync(left, "SET client_connection_check_interval = 0");
        await Task.Delay(5000);
        int then = await proof.Target.CountAsync(left);
        await Task.Delay(500);
        int still = await proof.Target.CountAsync(left);
        var sight = await proof.Target.LookAsync(endless.Old);
        await admin.ScalarAsync("SELECT pg_terminate_backend(@pid)", ("pid", int.Parse(endless.Old.Connection!.Split(' ')[0])));
        await EndAsync(endless);
        proof.Case("left out: without client_connection_check_interval SQL goes on after its line was cut", still > then && sight == Sight.Active, $"{still - then} rows in half a second, 5 seconds after the cut");
    }

    /// <summary>Two attempts of a step that replaces its rows, one behind the other. The second has read its number before the first commits. The database asks for
    /// REPEATABLE READ, so only what Rune asks for itself counts.</summary>
    private static async Task LockAsync(Proof proof)
    {
        const int rows = 10;
        var admin = (PostgresTarget)proof.Target;
        await admin.ScalarAsync($"ALTER DATABASE {proof.Admin.Database} SET default_transaction_isolation = 'repeatable read'");
        foreach (var isolation in new[] { IsolationLevel.ReadCommitted, IsolationLevel.RepeatableRead })
        {
            string step = Guid.NewGuid().ToString("N");
            var target = isolation == IsolationLevel.ReadCommitted ? admin : new PostgresTarget(proof.Admin) { Isolation = isolation };
            await using var first = await target.BeginAsync(step, "first");
            await first.ClearAsync(alone: true);
            await first.AddRowsAsync(0, rows);
            await using var second = await target.BeginAsync(step, "second");
            var clearing = second.ClearAsync(alone: true);
            for (var waited = Stopwatch.StartNew(); (long)(await admin.ScalarAsync("SELECT count(*) FROM pg_stat_activity WHERE application_name = @step AND wait_event_type = 'Lock' AND wait_event = 'advisory'", ("step", step)))! == 0; await Task.Delay(20))
                if (waited.Elapsed.TotalSeconds > 60) throw new TimeoutException("The second attempt does not wait for the lock.");
            await first.CommitAsync();
            await clearing;
            await second.AddRowsAsync(0, rows);
            await second.CommitAsync();
            int found = await admin.CountAsync(step);
            bool committed = isolation == IsolationLevel.ReadCommitted;
            proof.Case(committed ? "a lock for the step keeps its rows from being doubled with READ COMMITTED, also if the database asks for REPEATABLE READ" : "left out: with REPEATABLE READ the lock comes too late, and the rows are doubled", found == (committed ? rows : 2 * rows), $"{found} rows instead of {rows}");
        }
        await admin.ScalarAsync($"ALTER DATABASE {proof.Admin.Database} RESET default_transaction_isolation");
    }

    /// <summary>An administrator resets the statistics while the old attempt still runs. Then the look cannot tell any more, and Run it again does not wait.</summary>
    private static async Task StatisticsAsync(Proof proof, CoordinatorHost coordinator)
    {
        Way way = Way.All.First(way => way is { Choice: Choice.RunItAgain, Replace: true, Sees: true });
        const int rounds = 5;
        foreach (bool alone in new[] { false, true })
        {
            int doubled = 0, right = 0, cannotTell = 0;
            string last = "";
            for (int i = 0; i < rounds; i++)
            {
                bool reset = false;
                var run = new StepRun(coordinator, proof.Sees, way)
                {
                    UntilThere = async () =>
                    {
                        if (reset) return;
                        reset = true;
                        await ((PostgresTarget)proof.Target).ScalarAsync("SELECT pg_stat_reset_shared('wal')");
                    }
                };
                await run.RunAsync(special: Plain with { Replace = true, OneAtATime = alone }, atPoint: (machine, said) =>
                {
                    if (said != "noted") return Task.CompletedTask;
                    var caught = machine.Database.HoldNext(Direction.Request);
                    _ = Task.Run(async () =>
                    {
                        await caught;
                        await machine.FreezeAsync();
                        // The second attempt has loaded by now, or waits for the lock.
                        while (run.Attempts.Count < 2) await Task.Delay(20);
                        await Task.Delay(1500);
                        machine.Database.Set(Line.Pass);
                        machine.Thaw();
                    });
                    return Task.CompletedTask;
                });
                var (verdict, what) = await Checker.JudgeAsync(coordinator, proof.Target, run, way);
                if (run.Sights is [Sight.CannotSee, ..]) cannotTell++;
                if (verdict == Verdict.Wrong && what.Contains("doubled: loaded 2 times")) doubled++;
                if (verdict == Verdict.Right) right++;
                last = $"{verdict}, {what}";
            }
            proof.Case(alone ? "a lock for the step keeps its rows from being doubled, also if the statistics are reset while the old attempt runs" : "left out: without the lock a step that replaces its rows is doubled if the statistics are reset while the old attempt runs, although its login has the right to ask",
                cannotTell == rounds && (alone ? right : doubled) == rounds, $"{rounds} times: cannot tell {cannotTell}, doubled {doubled}, right {right}; the last one {last}");
        }
    }

    /// <summary>SQL of your own can start work that lives longer than its connection. Once that is gone, the answer is over, and rows can still come.</summary>
    private static async Task OutlivesAsync(Proof proof)
    {
        var admin = (PostgresTarget)proof.Target;
        (string Name, string[] Sql, string? Then)[] cases =
        [
            ("a query that dblink started and nobody waited for", ["SELECT later(@step, @attempt)"], null),
            ("another transaction that was left with PREPARE TRANSACTION", ["ROLLBACK", "BEGIN", "INSERT INTO loaded (step, attempt, n, note) VALUES (@step, @attempt, 1, '')", "PREPARE TRANSACTION 'varia_outlives'"], "COMMIT PREPARED 'varia_outlives'")
        ];
        foreach (var (name, texts, then) in cases)
        {
            string step = Guid.NewGuid().ToString("N");
            var load = await proof.Target.BeginAsync(step, step);
            var old = (await load.LookInsideAsync()).Old with { UntilGone = true };
            foreach (string sql in texts) if ((await load.RunAsync(sql, sql.Contains('@'))).Error is { } error) throw new InvalidOperationException($"{sql}: {error}");
            await load.DisposeAsync();
            var sight = await Safeguards.UntilOverAsync(proof.Target, old);
            int atOnce = await admin.CountAsync(step);
            if (then is not null) await admin.ScalarAsync(then);
            for (var waited = Stopwatch.StartNew(); await admin.CountAsync(step) == 0 && waited.Elapsed.TotalSeconds < 20; await Task.Delay(100)) { }
            int later = await admin.CountAsync(step);
            proof.Case($"a limit: the old connection is gone and rows still come: {name}", sight == Sight.Over && atOnce == 0 && later == 1, $"{sight} with {atOnce} rows, later {later}");
        }
    }

    private static Task EveryFaultAsync(Proof proof)
    {
        Way sees = Way.All[0], blind = Way.All[1], replaces = Way.All.First(way => way is { Replace: true, Sees: false });
        return Safeguards.FaultsAsync(proof,
        [
            ("a table with a harmless trigger, without asking first", Plain with { Trigger = "nothing" }, sees, Enum.GetValues<Point>(), [Verdict.Right]),
            ("SQL that is marked", Plain with { Sql = "CALL works()" }, sees, Enum.GetValues<Point>(), [Verdict.Right]),
            ("SQL that is marked, without the right to ask", Plain with { Sql = "CALL works()" }, blind, Enum.GetValues<Point>(), [Verdict.Right, Verdict.Unknown]),
            ("SQL without a mark inside a DO block of Rune", Plain with { Sql = PostgresTarget.Guarded("CALL works()"), Marked = false }, sees, Enum.GetValues<Point>(), [Verdict.Right]),
            ("a step that replaces its rows and takes a lock first, without the right to ask", Plain with { Replace = true, OneAtATime = true }, replaces, Enum.GetValues<Point>(), [Verdict.Right])
        ]);
    }
}
