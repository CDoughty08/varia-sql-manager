using System.Diagnostics;
using Microsoft.Data.SqlClient;

/// <summary>What the page says about SQL Server alone.</summary>
sealed class SqlServerSentences(Proof proof, CoordinatorHost coordinator)
{
    private readonly SqlServerTarget _admin = (SqlServerTarget)proof.Target;

    public async Task AllAsync()
    {
        await RightsAsync();
        await OverMeansVisibleAsync();
        await EarlyLookWithLocksAsync();
        await RestartAsync();
    }

    /// <summary>A new login with one right on the server or in the database, or with none.</summary>
    public async Task<SqlServerTarget> LoginAsync(string name, string grant)
    {
        await _admin.ScalarAsync($"IF SUSER_ID('{name}') IS NOT NULL DROP LOGIN {name}; CREATE LOGIN {name} WITH PASSWORD = '{proof.Sees.Password}'; DROP USER IF EXISTS {name}; CREATE USER {name};");
        if (grant.StartsWith("VIEW SERVER", StringComparison.Ordinal))
        {
            await using var master = await _admin.OpenAsync(database: "master");
            await SqlServerTarget.ScalarAsync(master, null, $"GRANT {grant} TO {name}");
        }
        else if (grant != "") await _admin.ScalarAsync($"GRANT {grant} TO {name}");
        return new SqlServerTarget(proof.Sees with { User = name });
    }

    private async Task RightsAsync()
    {
        (string Grant, bool Sees)[] rights = [("VIEW SERVER PERFORMANCE STATE", true), ("VIEW SERVER STATE", true), ("VIEW SERVER SECURITY STATE", false), ("VIEW DATABASE STATE", false), ("", false)];
        foreach (var (grant, sees) in rights)
        {
            var target = await LoginAsync("rights_" + Array.IndexOf(rights, (grant, sees)), grant);
            await using var load = await proof.Target.BeginAsync("rights", "rights");
            await load.AddRowsAsync(0, 1);
            var old = (await load.LookInsideAsync()).Old;
            var during = await target.LookAsync(old);
            await load.CommitAsync();
            var after = await target.LookAsync(old);
            proof.Case(sees ? $"SQL Server shows an active transaction to a login with {grant}" : $"without the right the result is cannot tell: {(grant == "" ? "a login with nothing" : "only " + grant)}",
                (during, after) == (sees ? (Sight.Active, Sight.Over) : (Sight.CannotSee, Sight.CannotSee)), $"{during}, then {after}");
        }
    }

    /// <summary>"Over, then look" is only safe if the rows can be seen as soon as the transaction is no longer in the view.</summary>
    private async Task OverMeansVisibleAsync()
    {
        const int rounds = 500;
        int missing = 0, waited = 0;
        var starts = new HashSet<string?>();
        await using var reader = await _admin.OpenAsync();
        for (int i = 0; i < rounds; i++)
        {
            string step = Guid.NewGuid().ToString("N");
            await using var load = await _admin.BeginAsync(step, step);
            await load.AddRowsAsync(0, 10);
            var old = (await load.LookInsideAsync()).Old;
            starts.Add(old.Started);
            await using var command = new SqlCommand("""
                DECLARE @turns int = 0;
                WHILE EXISTS (SELECT * FROM sys.dm_tran_active_transactions WHERE transaction_id = @number) SET @turns += 1;
                SELECT @turns, count(*) FROM dbo.Loaded WHERE step = @step;
                """, reader);
            command.Parameters.AddWithValue("@number", long.Parse(old.Number));
            command.Parameters.AddWithValue("@step", step);
            var looking = Task.Run(async () => { await using var row = await command.ExecuteReaderAsync(); await row.ReadAsync(); return (row.GetInt32(0), row.GetInt32(1)); });
            await Task.Delay(2);
            await load.CommitAsync();
            var (turns, rows) = await looking;
            if (turns > 0) waited++;
            if (rows != 10) missing++;
        }
        proof.Case("once the transaction is over, its rows can be seen at once", missing == 0 && waited > rounds / 2, $"{missing} of {rounds} missing, {waited} looks began before the commit");
        proof.Case("the start of the server reads the same each time", starts.Count == 1 && !starts.Contains(null), $"{rounds} times");
    }

    /// <summary>The database of the proof reads row versions. With locks, an early look waits for the old transaction by itself.</summary>
    private async Task EarlyLookWithLocksAsync()
    {
        string step = Guid.NewGuid().ToString("N");
        await using var load = await _admin.BeginAsync(step, step);
        await load.AddRowsAsync(0, WorkerSettings.Rows);
        int versions = await _admin.CountAsync(step);
        int noLock = (int)(await _admin.ScalarAsync("SELECT count(*) FROM dbo.Loaded WITH (NOLOCK) WHERE step = @step", ("@step", step)))!;
        string locks;
        try { locks = $"{await _admin.ScalarAsync("SET LOCK_TIMEOUT 300; SELECT count(*) FROM dbo.Loaded WITH (READCOMMITTEDLOCK, FORCESEEK) WHERE step = @step", ("@step", step))} rows"; }
        catch (SqlException error) when (error.Number == 1222) { locks = "waits"; }
        proof.Case("a look that comes too early finds nothing with row versions, and waits with locks", versions == 0 && locks == "waits", $"{versions} rows, {locks}");
        proof.Case("a look with NOLOCK sees rows that are not committed", noLock == WorkerSettings.Rows, $"{noLock} rows");
    }

    /// <summary>Waits until the server has gone away and come back. Then reads its start at once, and how long the time of tempdb is older.</summary>
    private async Task<(string Start, string Tempdb)> ReadStartsAsync()
    {
        string? first = null;
        int stale = 0, reads = 0;
        var clock = new Stopwatch();
        for (bool gone = false; first is null || clock.ElapsedMilliseconds < 5000; await Task.Delay(10))
        {
            try
            {
                await using var master = await _admin.OpenAsync(database: "master");
                if (!gone) continue;
                await using var command = new SqlCommand($"SELECT {SqlServerTarget.Start}, (SELECT IIF(t.create_date < i.sqlserver_start_time, 1, 0) FROM sys.databases t CROSS JOIN sys.dm_os_sys_info i WHERE t.name = 'tempdb')", master);
                await using var row = await command.ExecuteReaderAsync();
                await row.ReadAsync();
                if (first is null) clock.Start();
                first ??= row.GetString(0);
                reads++;
                stale += row.GetInt32(1);
            }
            catch (SqlException) { gone = true; }
        }
        return (first, $"tempdb showed a time before the start of the server in {stale} of {reads} reads in the first 5 seconds of logins");
    }

    private async Task RestartAsync()
    {
        // The server ends as if its power had gone, once before the commit arrives and once after it, with the reply still on its way.
        foreach (bool committed in new[] { false, true })
        {
            string name = committed ? "after the commit" : "before the commit";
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
            var starting = ReadStartsAsync();
            await proof.RestartAsync();
            var (startAtOnce, tempdb) = await starting;
            var after = await sees.LookAsync(state.Old!);
            var connectionAfter = await sees.LookAsync(state.Old! with { UntilGone = true });
            int rows = await _admin.CountAsync(step);
            long next = Convert.ToInt64(await _admin.ScalarAsync("SELECT CURRENT_TRANSACTION_ID()"));
            machine.Database.Cut();
            machine.Database.Set(Line.Pass);
            machine.Thaw();
            await machine.EndAsync();
            proof.Case($"after a restart the old transaction cannot be seen: {name}", state.State == State.Unknown && before == (committed ? Sight.Over : Sight.Active) && after == Sight.CannotSee && connectionAfter == Sight.CannotSee && rows == (committed ? WorkerSettings.Rows : 0), $"{before}, then {after}, {rows} rows");
            string start = (string)(await _admin.ScalarAsync($"SELECT {SqlServerTarget.Start}"))!;
            proof.Case($"the first login after a restart reads the new start of the server: {name}", startAtOnce == start && start != state.Old!.Started);
            proof.Say(tempdb);
            if (!committed) proof.Case("after a restart a number can be given again", next < long.Parse(state.Old!.Number), $"the old one was {state.Old.Number}, a new one is {next}");
        }
    }
}
