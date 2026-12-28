using System.Diagnostics;
using Npgsql;

/// <summary>Is the server that answers the one that had the transaction? A number means something only there, and only until it is given again.</summary>
static class PostgresServers
{
    private const int CopyPort = 5433, OtherPort = 5434, PromotedPort = 5435;
    private static readonly string[] Names = ["system identifier", "timeline", "start", "address", "time of the statistics"];

    public static async Task AllAsync(Proof proof)
    {
        await using var coordinator = await CoordinatorHost.StartAsync();
        await OtherServersAsync(proof);
        await OldFilesAsync(proof, coordinator);
        await CrashesAsync(proof);
        await RestartAsync(proof, coordinator);
        await LostAsync(proof);
        await CostAsync(proof);
        await TooOldAsync(proof);
    }

    private static async Task<string[]> ReadAsync(PostgresTarget target) => ((string)(await target.ScalarAsync(
        $"SELECT concat_ws('|', {PostgresTarget.SystemIdentifier}, {PostgresTarget.Timeline}, {PostgresTarget.Start}, host(inet_server_addr()), {PostgresTarget.Crash})"))!).Split('|');

    /// <summary>The values that are the same on both, although the server is another one or has lost what it knew.</summary>
    private static string[] Same(string[] one, string[] two) => [.. Names.Where((_, i) => one[i] == two[i])];

    private static async Task<ulong> NextAsync(NpgsqlConnection connection) => ulong.Parse((string)(await PostgresTarget.ScalarAsync(connection, "SELECT pg_current_xact_id()::text"))!);

    /// <summary>Gives away numbers, all to work that is committed, until this one has been given. Returns the first of them.</summary>
    public static async Task<ulong> GiveAsync(PostgresTarget target, ulong number)
    {
        await using var connection = await target.OpenAsync();
        ulong first = await NextAsync(connection), next = first;
        await PostgresTarget.ScalarAsync(connection, "CREATE UNLOGGED TABLE IF NOT EXISTS given (id int)");
        while (next <= number)
        {
            await PostgresTarget.ScalarAsync(connection, $"DO $$ BEGIN FOR i IN 1..{Math.Min(number - next + 1, 200_000)} LOOP BEGIN INSERT INTO given VALUES (1); EXCEPTION WHEN division_by_zero THEN NULL; END; END LOOP; END $$");
            next = await NextAsync(connection);
        }
        return first;
    }

    /// <summary>What somebody would hear who asks with the number and nothing else.</summary>
    private static async Task<string> NumberAloneAsync(PostgresTarget target, string number)
    {
        try { return await target.ScalarAsync("SELECT pg_xact_status(@number::xid8)", ("number", number)) as string ?? "nothing"; }
        catch (PostgresException error) { return $"error {error.SqlState}"; }
    }

    private static async Task OtherServersAsync(Proof proof)
    {
        const string options = "-c listen_addresses=* -c max_connections=200 -c max_prepared_transactions=8";
        await proof.ShellAsync($"""
            rm -rf /tmp/copy /tmp/other /tmp/promoted
            pg_basebackup --username=postgres --pgdata=/tmp/copy --checkpoint=fast
            cp -a /tmp/copy /tmp/promoted
            touch /tmp/promoted/standby.signal
            printf %s "$POSTGRES_PASSWORD" > /tmp/word
            initdb --username=postgres --pwfile=/tmp/word --auth=scram-sha-256 --pgdata=/tmp/other > /dev/null
            rm /tmp/word
            echo 'host all all all scram-sha-256' >> /tmp/other/pg_hba.conf
            pg_ctl --pgdata=/tmp/copy --log=/tmp/copy.log --options="-p {CopyPort} {options}" --wait start
            pg_ctl --pgdata=/tmp/other --log=/tmp/other.log --options="-p {OtherPort} {options}" --wait start
            pg_ctl --pgdata=/tmp/promoted --log=/tmp/promoted.log --options="-p {PromotedPort} {options}" --wait start
            pg_ctl --pgdata=/tmp/promoted --wait promote
            """);
        var main = (PostgresTarget)proof.Target;
        // It is rolled back in the end, so every yes is one for somebody else's transaction.
        await using var load = await main.BeginAsync("servers", "servers");
        await load.AddRowsAsync(0, WorkerSettings.Rows);
        var old = (await load.LookInsideAsync()).Old;
        var here = await ReadAsync(main);
        (string Name, Server Server, string[] Same)[] others =
        [
            ("another server", proof.Other(OtherPort, "postgres"), ["timeline", "address"]),
            ("a copy", proof.Other(CopyPort), ["system identifier", "timeline", "address"]),
            ("a copy that took over", proof.Other(PromotedPort), ["system identifier", "address"])
        ];
        foreach (var (name, server, expected) in others)
        {
            var target = new PostgresTarget(server);
            await GiveAsync(target, ulong.Parse(old.Number));
            string alone = await NumberAloneAsync(target, old.Number);
            var sight = await target.LookAsync(old);
            var same = Same(here, await ReadAsync(target));
            proof.Case($"{name} is told apart, although it says yes to the number", alone == "committed" && sight == Sight.CannotSee && same.SequenceEqual(expected), $"the number alone: {alone}. With the server: {sight}. The same on both: {string.Join(", ", same)}");
        }
        var promoted = new PostgresTarget(proof.Other(PromotedPort));
        proof.Say($"after a copy took over, the timeline is {(await ReadAsync(promoted))[1]}, and pg_control_checkpoint() says {await promoted.ScalarAsync("SELECT timeline_id FROM pg_control_checkpoint()")}");
        proof.Case("the old transaction still runs on its own server", await main.LookAsync(old) == Sight.Active);

        string never = $"{ulong.Parse(old.Number) + 1_000_000_000}";
        string raw = await NumberAloneAsync(main, never);
        proof.Case("the number of a transaction that never existed gives cannot tell", raw.StartsWith("error", StringComparison.Ordinal) && await main.LookAsync(old with { Number = never }) == Sight.CannotSee, $"PostgreSQL gives {raw}");
    }

    /// <summary>Old files answer under the same address while the word of a worker is still on its way, once with its attempt still running and once Unknown by then.</summary>
    private static async Task OldFilesAsync(Proof proof, CoordinatorHost coordinator)
    {
        const int rounds = 3;
        var main = proof.Sees;
        var copy = new PostgresTarget(proof.Other(CopyPort));
        foreach (var (name, stalls, mistake) in new[] { ("its attempt is Unknown by then", true, (string?)null), ("its attempt still runs", false, null), ("its attempt still runs, and Rune does not look", false, StepRun.CountsLate) })
        {
            var results = new List<(Verdict Verdict, string What, State First)>();
            for (int i = 0; i < rounds; i++)
            {
                using var address = new Relay(main.Host, main.Port);
                var run = new StepRun(coordinator, main with { Host = "127.0.0.1", Port = address.Port }, Way.All[0], mistake);
                await run.RunAsync(atPoint: (machine, said) =>
                {
                    if (said != "noted") return Task.CompletedTask;
                    var caught = machine.Database.HoldNext(Direction.Reply);
                    _ = Task.Run(async () =>
                    {
                        await caught;
                        if (stalls) await machine.FreezeAsync();
                        address.TargetPort = copy.Port;
                        if (stalls) await coordinator.UntilOverAsync(run.Attempts[0]);
                        machine.Database.Set(Line.Pass);
                        if (stalls) machine.Thaw();
                    });
                    return Task.CompletedTask;
                });
                var (verdict, what) = await Checker.JudgeAsync(coordinator, copy, run, Way.All[0]);
                results.Add((verdict, what, run.FirstState));
            }
            proof.Case($"{(mistake is null ? "" : "left out: ")}old files are put back while a result is on its way, and {name}{(mistake is null ? ": a person is asked" : ", so the load is lost without a word")}",
                results.All(one => one.First == (stalls ? State.Unknown : State.Committed) && one.Verdict == (mistake is null ? Verdict.Unknown : Verdict.Wrong)), $"{results.Count(one => one.Verdict == Verdict.Unknown)} of {rounds} wait for a person, such as: {results[0].First}, {results[0].Verdict}, {results[0].What}");
        }
    }

    /// <summary>One process of the server is killed. Then the server throws every connection out and repairs itself, without starting anew.</summary>
    private static async Task CrashAsync(Proof proof, PostgresTarget main, NpgsqlConnection administrator)
    {
        string before = (await ReadAsync(main))[4];
        try { await PostgresTarget.ScalarAsync(administrator, "COPY (SELECT 1) TO PROGRAM 'kill -9 $PPID'"); }
        catch (Exception error) when (error is NpgsqlException or IOException) { }
        for (var waited = Stopwatch.StartNew(); ; await Task.Delay(20))
        {
            try { if ((await ReadAsync(main))[4] != before) return; }
            catch (NpgsqlException) { }
            if (waited.Elapsed.TotalSeconds > 60) throw new TimeoutException("The server did not come back after a minute.");
        }
    }

    private static async Task CrashesAsync(Proof proof)
    {
        var main = (PostgresTarget)proof.Target;
        foreach (var (name, rounds, restart, expected) in new[] { ("one process of the server crashes", 10, false, new[] { "system identifier", "timeline", "start", "address" }), ("the whole server is killed", 5, true, ["system identifier", "timeline", "address"]) })
        {
            foreach (bool safe in new[] { false, true })
            {
                int again = 0, wrong = 0, right = 0, kept = 0, cannotTell = 0, asExpected = 0;
                for (int i = 0; i < rounds; i++)
                {
                    await using var administrator = await main.OpenAsync();
                    await using var connection = await main.OpenAsync();
                    // As a load does it, but nothing is left running on the client that would have to be cleaned up.
                    var here = await ReadAsync(main);
                    string done = "";
                    if (safe)
                    {
                        await PostgresTarget.ScalarAsync(connection, "BEGIN");
                        done = (await NextAsync(connection)).ToString();
                        await PostgresTarget.ScalarAsync(connection, "INSERT INTO quiet VALUES (1); COMMIT");
                    }
                    await PostgresTarget.ScalarAsync(connection, "BEGIN");
                    string number = (string)(await PostgresTarget.ScalarAsync(connection, "SELECT pg_current_xact_id()::text"))!;
                    await PostgresTarget.ScalarAsync(connection, "INSERT INTO quiet VALUES (1)");
                    // This writes the number to the disk before anybody asks for permission.
                    if (safe) await PostgresTarget.ScalarAsync(connection, "SELECT pg_logical_emit_message(false, 'varia', '', true)");
                    var old = new OldTransaction(number, here[0], $"{here[2]} {here[4]}", here[1], "0 0");
                    if (restart) await proof.RestartAsync(); else await CrashAsync(proof, main, administrator);
                    ulong first = await GiveAsync(main, ulong.Parse(number));
                    if (first <= ulong.Parse(number)) again++;
                    string alone = await NumberAloneAsync(main, number);
                    if (alone == "committed") wrong++; else if (alone == "aborted") right++;
                    if (safe && await NumberAloneAsync(main, done) == "committed") kept++;
                    if (await main.LookAsync(old) == Sight.CannotSee) cannotTell++;
                    if (Same(here, await ReadAsync(main)).SequenceEqual(expected)) asExpected++;
                }
                string detail = $"{rounds} times: the number was given again {again} times, the number alone gave {wrong} wrong and {right} right answers{(safe ? $" for one that was still running, and {kept} right ones for one that was committed" : "")}, with the server it was cannot tell {cannotTell} times. The same before and after: {string.Join(", ", expected)}";
                proof.Case(safe ? $"{name}: a number that was written to the disk first is never given again" : $"{name}: the number may be given again, and the answer is cannot tell", cannotTell == rounds && asExpected == rounds && (safe ? again == 0 && right == rounds && kept == rounds : wrong > 0 && wrong == again), detail);
            }
        }
    }

    /// <summary>The server is killed under a real load, once before its commit arrives and once after it, with the reply still on its way.</summary>
    private static async Task RestartAsync(Proof proof, CoordinatorHost coordinator)
    {
        foreach (bool committed in new[] { false, true })
        {
            string step = Guid.NewGuid().ToString("N");
            var struck = new TaskCompletionSource();
            var (machine, attempt) = await Machine.BeginAsync(coordinator, new WorkerSettings(proof.Sees, 0, step, "", "", false, false), (machine, said) =>
            {
                if (said != "noted") return Task.CompletedTask;
                var caught = machine.Database.HoldNext(committed ? Direction.Reply : Direction.Request);
                _ = Task.Run(async () => { await caught; await machine.FreezeAsync(); struck.SetResult(); });
                return Task.CompletedTask;
            });
            await using var ending = machine;
            await struck.Task.WaitAsync(TimeSpan.FromSeconds(30));
            var state = await coordinator.UntilOverAsync(attempt);
            var sees = ITarget.Of(proof.Sees);
            var before = await sees.LookAsync(state.Old!);
            await proof.RestartAsync();
            var (after, connectionAfter) = (await sees.LookAsync(state.Old!), await sees.LookAsync(state.Old! with { UntilGone = true }));
            int rows = await proof.Target.CountAsync(step);
            machine.Database.Cut();
            machine.Database.Set(Line.Pass);
            machine.Thaw();
            await machine.EndAsync();
            proof.Case($"after a restart the answer is cannot tell: {(committed ? "after" : "before")} the commit", state.State == State.Unknown && before == (committed ? Sight.Committed : Sight.Active) && after == Sight.CannotSee && connectionAfter == Sight.CannotSee && rows == (committed ? WorkerSettings.Rows : 0), $"{before}, then {after}, {rows} rows");
        }
    }

    /// <summary>What a crash takes away although the commit was confirmed.</summary>
    private static async Task LostAsync(Proof proof)
    {
        const int rounds = 10;
        var main = (PostgresTarget)proof.Target;
        async Task<int> LostAfterAsync(string table, string setting)
        {
            int lost = 0;
            for (int i = 0; i < rounds; i++)
            {
                await using var administrator = await main.OpenAsync();
                await using var connection = await main.OpenAsync();
                await PostgresTarget.ScalarAsync(connection, $"TRUNCATE {table}");
                await PostgresTarget.ScalarAsync(connection, $"SET synchronous_commit = {setting}");
                await PostgresTarget.ScalarAsync(connection, $"INSERT INTO {table} VALUES (1)");
                await CrashAsync(proof, main, administrator);
                if (await main.ScalarAsync($"SELECT count(*) FROM {table}") is 0L) lost++;
            }
            return lost;
        }
        int off = await LostAfterAsync("quiet", "off"), on = await LostAfterAsync("quiet", "on"), unlogged = await LostAfterAsync("unlogged", "on");
        proof.Case("with synchronous_commit = off a crash takes away what was confirmed, and with on it does not", off > 0 && on == 0, $"lost in {off} of {rounds} crashes with off, in {on} of {rounds} with on");
        proof.Case("an unlogged table is empty after a crash, although the commit was confirmed", unlogged == rounds, $"{unlogged} of {rounds}");

        // Rune's own connection asks for it, whatever the database says.
        await main.ScalarAsync($"ALTER DATABASE {proof.Admin.Database} SET synchronous_commit = off");
        await using (var load = await main.BeginAsync("setting", "setting"))
        {
            var (error, _) = await load.RunAsync("DO $$ BEGIN IF current_setting('synchronous_commit') <> 'on' THEN RAISE EXCEPTION 'off'; END IF; END $$", false);
            string? database = (string?)await main.ScalarAsync("SHOW synchronous_commit");
            proof.Case("a load waits for the disk also if the database is set not to", error is null && database == "off", $"the database says {database}");
        }
        await main.ScalarAsync($"ALTER DATABASE {proof.Admin.Database} RESET synchronous_commit");

        // SQL of your own can switch it off again, also inside a DO block, and the transaction is still Rune's.
        async Task<int> LostAfterOwnSqlAsync(bool looks)
        {
            int lost = 0;
            for (int i = 0; i < rounds; i++)
            {
                string step = Guid.NewGuid().ToString("N");
                await using var administrator = await main.OpenAsync();
                await using var load = await main.BeginAsync(step, step);
                await load.AddRowsAsync(0, 1);
                var (error, _) = await load.RunAsync(PostgresTarget.Guarded("SET synchronous_commit = off"), false);
                if (looks && !(await load.LookInsideAsync()).StillOpen) throw new InvalidOperationException("The transaction is not Rune's any more.");
                var (outcome, _) = await load.CommitAsync();
                if (error is not null || outcome != Outcome.Committed) throw new InvalidOperationException($"The load was not confirmed: {error}, {outcome}.");
                await CrashAsync(proof, main, administrator);
                if (await main.CountAsync(step) == 0) lost++;
            }
            return lost;
        }
        int unset = await LostAfterOwnSqlAsync(false), setAgain = await LostAfterOwnSqlAsync(true);
        proof.Case("left out: SQL of your own switches synchronous_commit off, and a crash takes away a load that was confirmed", unset > 0, $"lost in {unset} of {rounds} crashes");
        proof.Case("SQL of your own switches synchronous_commit off, Rune sets it again before the commit, and no crash takes the load away", setAgain == 0, $"lost in {setAgain} of {rounds} crashes");
    }

    /// <summary>What the extra steps cost. On a shared machine, so only to see that none is large.</summary>
    private static async Task CostAsync(Proof proof)
    {
        const int rounds = 500;
        var main = (PostgresTarget)proof.Target;
        var times = new Dictionary<string, List<double>>();
        async Task TimeAsync(string name, Func<Task> what)
        {
            long start = Stopwatch.GetTimestamp();
            await what();
            if (!times.TryGetValue(name, out var list)) times[name] = list = [];
            list.Add(Stopwatch.GetElapsedTime(start).TotalMilliseconds);
        }
        for (int i = 0; i < rounds; i++)
        {
            foreach (bool knows in i % 2 == 0 ? new[] { true, false } : [false, true])
                await TimeAsync($"a load of {WorkerSettings.Rows} rows {(knows ? "with" : "without")} the savepoint", async () =>
                {
                    await using var load = await main.BeginAsync("cost", "cost", knows);
                    await load.AddRowsAsync(0, WorkerSettings.Rows);
                    await load.CommitAsync();
                });
            await using var one = await main.BeginAsync("cost", "cost");
            await one.AddRowsAsync(0, WorkerSettings.Rows);
            OldTransaction old = null!;
            await TimeAsync("reading what the request carries", async () => old = (await one.LookInsideAsync()).Old);
            await TimeAsync("writing the number to the disk", () => one.RunAsync("SELECT pg_logical_emit_message(false, 'varia', '', true)", false));
            await one.CommitAsync();
            await TimeAsync("asking what became of it, with a new connection", () => main.LookAsync(old));
        }
        foreach (var (name, list) in times)
        {
            list.Sort();
            proof.Say(FormattableString.Invariant($"{name}: {list[list.Count / 2]:0.00} ms in the middle, {list[list.Count * 99 / 100]:0.00} ms at 99 %"));
        }
        proof.Case("the cost of each step is measured", times.Values.All(list => list.Count == rounds), $"{rounds} times each");
    }

    /// <summary>On the other server, because it needs more than a million transactions and a clean-up of every database.</summary>
    private static async Task TooOldAsync(Proof proof)
    {
        // The restarts of the container ended it.
        await proof.ShellAsync($"rm -f /tmp/other/postmaster.pid /var/run/postgresql/.s.PGSQL.{OtherPort}*; pg_ctl --pgdata=/tmp/other --log=/tmp/other.log --options=\"-p {OtherPort} -c listen_addresses=* -c max_connections=200\" --wait start");
        var other = new PostgresTarget(proof.Other(OtherPort, "postgres"));
        await using var connection = await other.OpenAsync();
        string number = (await NextAsync(connection)).ToString();
        var here = await ReadAsync(other);
        var old = new OldTransaction(number, here[0], $"{here[2]} {here[4]}", here[1], "0 0");
        var before = await other.LookAsync(old);
        await GiveAsync(other, ulong.Parse(number) + 2_200_000);
        await PostgresTarget.ScalarAsync(connection, "ALTER DATABASE template0 WITH ALLOW_CONNECTIONS true");
        foreach (string database in new[] { "template0", "template1", "postgres" })
        {
            await using var one = await other.OpenAsync(database: database);
            await PostgresTarget.ScalarAsync(one, "VACUUM FREEZE");
        }
        string alone = await NumberAloneAsync(other, number);
        var after = await other.LookAsync(old);
        proof.Case("a transaction that is too old gives cannot tell", before == Sight.Committed && alone == "nothing" && after == Sight.CannotSee, $"{before}, and after more than two million others {after}");
    }
}
