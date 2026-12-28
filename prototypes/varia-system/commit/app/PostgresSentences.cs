using System.Diagnostics;
using Npgsql;

/// <summary>What the page says about PostgreSQL alone, on a server that keeps running.</summary>
static class PostgresSentences
{
    public static async Task AllAsync(Proof proof, CoordinatorHost coordinator)
    {
        var read = (await Sentences.OnceAsync(proof, coordinator, Sentences.Plain with { Server = proof.Blind })).Attempt.Old!;
        proof.Case("before it asks, the worker reads the number, the server, its start and its timeline, with an ordinary login", read is { Number.Length: > 0, Server.Length: > 10, Started.Length: > 20, RestoreMark.Length: 8, Connection.Length: > 10 });
        await StatusAsync(proof);
        await ConnectionAsync(proof);
        await OverMeansVisibleAsync(proof);
    }

    private static async Task StatusAsync(Proof proof)
    {
        const string sentence = "PostgreSQL says what became of a transaction";
        var sees = ITarget.Of(proof.Sees);
        async Task<(Sight During, int Early, Sight After, int Rows)> TryAsync(Func<ILoad, Task> end, bool savepoint = true, bool waits = false)
        {
            string step = Guid.NewGuid().ToString("N");
            await using var load = await sees.BeginAsync(step, step, savepoint);
            await load.AddRowsAsync(0, WorkerSettings.Rows);
            var old = (await load.LookInsideAsync()).Old;
            var (during, early) = (await sees.LookAsync(old), await sees.CountAsync(step));
            await end(load);
            return (during, early, waits ? await Safeguards.UntilOverAsync(sees, old) : await sees.LookAsync(old), await sees.CountAsync(step));
        }
        var committed = await TryAsync(load => load.CommitAsync());
        proof.Case($"{sentence}: it is still running, and then committed. A check that looks too early finds nothing", committed == (Sight.Active, 0, Sight.Committed, WorkerSettings.Rows), $"{committed}");
        var gone = await TryAsync(load => load.DisposeAsync().AsTask(), waits: true);
        proof.Case($"{sentence}: its connection ended without a commit", gone == (Sight.Active, 0, Sight.RolledBack, 0), $"{gone}");
        var failed = await TryAsync(load => load.RunAsync("SELECT 1 / 0", false), savepoint: false);
        proof.Case($"{sentence}: an error ends it at once, before anybody sends a ROLLBACK", failed == (Sight.Active, 0, Sight.RolledBack, 0), $"{failed}");
        var kept = await TryAsync(load => load.RunAsync("SELECT 1 / 0", false));
        proof.Case($"{sentence}: with Rune's savepoint an error leaves it running until somebody ends it", kept == (Sight.Active, 0, Sight.Active, 0), $"{kept}");

        // The proof took the right away in its own database only. This one is as PostgreSQL made it, and the login has no right that anybody gave it.
        await using var fresh = await new PostgresTarget(proof.Blind).OpenAsync(database: "postgres");
        string? status = (string?)await PostgresTarget.ScalarAsync(fresh, "SELECT pg_xact_status(pg_current_xact_id())");
        string? values = (string?)await PostgresTarget.ScalarAsync(fresh, $"SELECT concat_ws(' ', {PostgresTarget.SystemIdentifier}, {PostgresTarget.Start}, {PostgresTarget.Crash}, {PostgresTarget.Timeline})");
        proof.Case("a login without any right may ask for the status and read what identifies the server", status == "in progress" && values?.Split(' ').Length == 4, status);
        await using var running = await sees.BeginAsync("right", "right");
        var refused = await ITarget.Of(proof.Blind).LookAsync((await running.LookInsideAsync()).Old);
        proof.Case("if somebody took the right to ask away, the result is cannot tell", refused == Sight.CannotSee, $"{refused}");
    }

    private static async Task ConnectionAsync(Proof proof)
    {
        var admin = (PostgresTarget)proof.Target;
        var other = ITarget.Of(await admin.LoginAsync("other", proof.Sees.Password, true));
        var sees = ITarget.Of(proof.Sees);
        var load = await sees.BeginAsync("connection", "connection");
        var old = (await load.LookInsideAsync()).Old with { UntilGone = true };
        await load.CommitAsync();
        var (own, transactionOnly, stranger) = (await sees.LookAsync(old), await sees.LookAsync(old with { UntilGone = false }), await other.LookAsync(old));
        // As if the same number had been given to another process since.
        var again = await sees.LookAsync(old with { Connection = $"{old.Connection!.Split(' ')[0]} 1.5" });
        await load.DisposeAsync();
        var (gone, goneForStranger) = (await Safeguards.UntilOverAsync(sees, old), await other.LookAsync(old));
        proof.Case("the login of the step sees its old connection without any right", (own, transactionOnly, gone) == (Sight.Active, Sight.Committed, Sight.Over), $"{own} after the commit, then {gone}");
        proof.Case("another login sees that a process with this number is there, but not if it is the old one", (stranger, goneForStranger) == (Sight.CannotSee, Sight.Over), $"{stranger}, then {goneForStranger}");
        proof.Case("a process number that is given again is not taken for the old connection", again == Sight.Over, $"{again}");
    }

    /// <summary>A yes is only safe if the rows can be seen as soon as the database says it.</summary>
    private static async Task OverMeansVisibleAsync(Proof proof)
    {
        const int rounds = 500;
        int missing = 0, waited = 0;
        var admin = (PostgresTarget)proof.Target;
        await using var reader = await admin.OpenAsync();
        for (int i = 0; i < rounds; i++)
        {
            string step = Guid.NewGuid().ToString("N");
            await using var load = await admin.BeginAsync(step, step);
            await load.AddRowsAsync(0, 10);
            string number = (await load.LookInsideAsync()).Old.Number;
            var looking = Task.Run(async () =>
            {
                int turns = 0;
                while ((string)(await PostgresTarget.ScalarAsync(reader, "SELECT pg_xact_status(@number::xid8)", ("number", number)))! != "committed") turns++;
                return (turns, await PostgresTarget.ScalarAsync(reader, "SELECT count(*) FROM loaded WHERE step = @step", ("step", step)));
            });
            await Task.Delay(2);
            await load.CommitAsync();
            var (turns, rows) = await looking;
            if (turns > 0) waited++;
            if (rows is not 10L) missing++;
        }
        proof.Case("once the database says committed, the rows can be seen at once", missing == 0 && waited > rounds / 2, $"{missing} of {rounds} missing, {waited} looks began before the commit");
    }
}
