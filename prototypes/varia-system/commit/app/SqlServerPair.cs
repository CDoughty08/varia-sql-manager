using System.Collections.Concurrent;
using System.Diagnostics;
using Microsoft.Data.SqlClient;

/// <summary>Availability groups without a cluster manager, moved by hand with a forced failover. One group for each target.</summary>
sealed class SqlServerPair(Box a, Box b) : Pair(a, b)
{
    private readonly Dictionary<Box, string> _names = [];

    public override Server Direct(Box box, Side side) => box.Server(1433, side.Database);
    private static SqlServerTarget Master(Box box) => new(box.Server(1433, "master"));

    protected override async Task<Side[]> MakeAsync()
    {
        // Both use the same certificate for the line between them.
        string password = Main.Password;
        await Master(Main).ScalarAsync($"CREATE MASTER KEY ENCRYPTION BY PASSWORD = '{password}'; CREATE CERTIFICATE link WITH SUBJECT = 'link'");
        async Task<string> HexAsync(string what) => "0x" + Convert.ToHexString((byte[])(await Master(Main).ScalarAsync($"SELECT {what}"))!);
        string certificate = await HexAsync("CERTENCODED(CERT_ID('link'))"), key = await HexAsync($"CERTPRIVATEKEY(CERT_ID('link'), '{password}')");
        await Master(Copy).ScalarAsync($"CREATE MASTER KEY ENCRYPTION BY PASSWORD = '{password}'; CREATE CERTIFICATE link FROM BINARY = {certificate} WITH PRIVATE KEY (BINARY = {key}, DECRYPTION BY PASSWORD = '{password}')");
        foreach (var box in new[] { Main, Copy })
        {
            await Master(box).ScalarAsync("CREATE ENDPOINT link STATE = STARTED AS TCP (LISTENER_PORT = 5022) FOR DATABASE_MIRRORING (ROLE = ALL, AUTHENTICATION = CERTIFICATE link, ENCRYPTION = REQUIRED ALGORITHM AES)");
            _names[box] = (string)(await Master(box).ScalarAsync("SELECT CONVERT(nvarchar(128), SERVERPROPERTY('ServerName'))"))!;
        }

        var sides = new List<Side>();
        foreach (string name in Names)
        {
            var direct = Main.Server(1433, $"varia_{name}");
            var (sees, blind) = await new SqlServerTarget(direct).SetUpAsync($"_{name}");
            // The users of a copied database find their logins by this number.
            foreach (var login in new[] { sees, blind })
            {
                string sid = "0x" + Convert.ToHexString((byte[])(await Master(Main).ScalarAsync($"SELECT SUSER_SID('{login.User}')"))!);
                await Master(Copy).ScalarAsync($"CREATE LOGIN {login.User} WITH PASSWORD = '{login.Password}', SID = {sid}");
            }
            await Master(Copy).ScalarAsync($"GRANT VIEW SERVER PERFORMANCE STATE TO {sees.User}");
            await Master(Main).ScalarAsync($"ALTER DATABASE [{direct.Database}] SET RECOVERY FULL");
            sides.Add(Through(name, direct, sees, blind));
        }
        // So that the copy still has the numbers of the first round before it.
        await Master(Main).ScalarAsync("SET NOCOUNT ON; DECLARE @i int = 0, @id bigint; WHILE @i < 100000 BEGIN BEGIN TRANSACTION; SET @id = CURRENT_TRANSACTION_ID(); COMMIT; SET @i += 1 END");
        return [.. sides];
    }

    public override async Task LinkAsync()
    {
        foreach (var side in Sides) await Master(Main).ScalarAsync($"BACKUP DATABASE [{side.Database}] TO DISK = 'NUL'");
        for (int i = 1; !(await JoinAsync() && await FillAsync()); i++)
        {
            if (i == 6) throw new TimeoutException("The copy does not join.");
            // Now and then the two servers are connected and the copy waits all the same, and goes on waiting. A new start helps.
            Console.WriteLine($"  {Main.Name}: the copy did not join, try {i}");
            await Copy.KillAsync();
            await Copy.StartAsync();
            foreach (var box in new[] { Copy, Main })
                foreach (var side in Sides)
                    await UntilAsync("the group is gone", async () => { await Master(box).ScalarAsync($"IF EXISTS (SELECT * FROM sys.availability_groups WHERE name = '{side.Database}') DROP AVAILABILITY GROUP [{side.Database}]"); return true; });
            // What it had received so far is of no use for the next try.
            foreach (var side in Sides) await UntilAsync("the half copy is gone", async () => { await Master(Copy).ScalarAsync($"IF DB_ID('{side.Database}') IS NOT NULL DROP DATABASE [{side.Database}]"); return true; });
        }
    }

    private async Task<bool> FillAsync()
    {
        try { await Task.WhenAll(Sides.Select(FillAsync)); return true; }
        catch (TimeoutException error) { Console.WriteLine($"  {Main.Name}: {error.Message}"); return false; }
    }

    private static string Mode(Side side) => side.Behind ? "ASYNCHRONOUS_COMMIT" : "SYNCHRONOUS_COMMIT";

    private async Task<bool> JoinAsync()
    {
        // A server that has just started takes connections before it is ready for this.
        foreach (var box in new[] { Main, Copy }) await UntilAsync("the server is ready for groups", async () => await Master(box).ScalarAsync("SELECT CONVERT(int, SERVERPROPERTY('HadrManagerStatus'))") is 1);
        try
        {
            foreach (var side in Sides)
            {
                string Replica(Box box) => $"N'{_names[box]}' WITH (ENDPOINT_URL = 'tcp://{box.Name}:5022', AVAILABILITY_MODE = {Mode(side)}, FAILOVER_MODE = MANUAL, SEEDING_MODE = AUTOMATIC, SESSION_TIMEOUT = 5, SECONDARY_ROLE (ALLOW_CONNECTIONS = ALL))";
                await Master(Main).ScalarAsync($"CREATE AVAILABILITY GROUP [{side.Database}] WITH (CLUSTER_TYPE = NONE) FOR REPLICA ON {Replica(Main)}, {Replica(Copy)}");
                await Master(Copy).ScalarAsync($"ALTER AVAILABILITY GROUP [{side.Database}] JOIN WITH (CLUSTER_TYPE = NONE)").WaitAsync(TimeSpan.FromSeconds(20));
                await Master(Copy).ScalarAsync($"ALTER AVAILABILITY GROUP [{side.Database}] GRANT CREATE ANY DATABASE");
            }
            return true;
        }
        catch (Exception error) when (error is SqlException or InvalidOperationException or TimeoutException) { Console.WriteLine($"  {Main.Name}: {error.Message}"); return false; }
    }

    private async Task FillAsync(Side side)
    {
        string database = side.Database;
        // Only now, because a copy that may not make a database yet gives up, and nothing tries again by itself.
        await Master(Main).ScalarAsync($"ALTER AVAILABILITY GROUP [{database}] ADD DATABASE [{database}]");
        var waited = Stopwatch.StartNew();
        await UntilAsync($"{database} is copied", async () =>
        {
            if (waited.Elapsed.TotalSeconds > 25)
            {
                waited.Restart();
                // The help must not depend on what can be read about it.
                try { Console.WriteLine($"  {Main.Name}: {database} is not copied yet: {await SeedingAsync(Main, database)} | {await SeedingAsync(Copy, database)}"); }
                catch (SqlException error) { Console.WriteLine($"  {Main.Name}: {database} is not copied yet: {error.Message}"); }
                await Master(Main).ScalarAsync($"ALTER AVAILABILITY GROUP [{database}] MODIFY REPLICA ON N'{_names[Copy]}' WITH (SEEDING_MODE = AUTOMATIC)");
            }
            return (int)(await Master(Main).ScalarAsync("SELECT count(*) FROM sys.dm_hadr_database_replica_states WHERE database_id = DB_ID(@database) AND is_local = 0 AND synchronization_state_desc = @state",
                ("@database", database), ("@state", side.Behind ? "SYNCHRONIZING" : "SYNCHRONIZED")))! == 1;
        });
        // Without this the main server confirms commits alone after a while, if the copy does not answer.
        if (!side.Behind) await Master(Main).ScalarAsync($"ALTER AVAILABILITY GROUP [{database}] SET (REQUIRED_SYNCHRONIZED_SECONDARIES_TO_COMMIT = 1)");
        await UntilAsync($"the copy of {database} can be read", async () => { await new SqlServerTarget(Direct(Copy, side)).CountAsync(""); return true; });
    }

    // The texts of these views have another collation than those of the server.
    private static async Task<string> SeedingAsync(Box box, string database) => $"{await Master(box).ScalarAsync($"""
        SELECT CONCAT((SELECT STRING_AGG(CONVERT(nvarchar(max), CONCAT(s.start_time, ' ', s.current_state COLLATE DATABASE_DEFAULT, ' ', s.failure_state_desc COLLATE DATABASE_DEFAULT, ' ', s.error_code, ' tried ', s.number_of_attempts)), '; ') FROM sys.dm_hadr_automatic_seeding AS s JOIN sys.availability_groups AS g ON g.group_id = s.ag_id WHERE g.name = '{database}'),
          ' / replicas: ', (SELECT STRING_AGG(CONVERT(nvarchar(max), CONCAT(role_desc COLLATE DATABASE_DEFAULT, ' ', connected_state_desc COLLATE DATABASE_DEFAULT, ' ', last_connect_error_number)), '; ') FROM sys.dm_hadr_availability_replica_states AS r JOIN sys.availability_groups AS g ON g.group_id = r.group_id WHERE g.name = '{database}'),
          ' / database: ', (SELECT CONCAT(state_desc COLLATE DATABASE_DEFAULT, ' ', CONVERT(nvarchar(20), DATABASEPROPERTYEX(name, 'Updateability'))) FROM sys.databases WHERE name = '{database}'),
          ' / states: ', (SELECT STRING_AGG(CONVERT(nvarchar(max), CONCAT(is_local, ' ', synchronization_state_desc COLLATE DATABASE_DEFAULT, ' ', suspend_reason_desc COLLATE DATABASE_DEFAULT)), '; ') FROM sys.dm_hadr_database_replica_states WHERE database_id = DB_ID('{database}')))
        """)}";

    public override Task FallBehindAsync(Side side) => Master(Main).ScalarAsync($"ALTER DATABASE [{side.Database}] SET HADR SUSPEND");

    /// <summary>Hears the marks of restores around each failover: of the main server and the copy before it, of the copy after it, and of the old main server when it is back.</summary>
    public Action<Side, SqlServerMarks.Mark, SqlServerMarks.Mark, SqlServerMarks.Mark, SqlServerMarks.Mark>? Watch { get; set; }
    private readonly ConcurrentDictionary<Side, (SqlServerMarks.Mark Main, SqlServerMarks.Mark Copy, SqlServerMarks.Mark After)> _marks = [];

    public override async Task BeforeTheKillAsync(Side side) => _marks[side] = (await ReadMarkAsync(Main, side), await ReadMarkAsync(Copy, side), null!);

    protected override async Task PromoteAsync(Side side)
    {
        await UntilAsync($"{side.Database} takes over", async () => { await Master(Copy).ScalarAsync($"ALTER AVAILABILITY GROUP [{side.Database}] FORCE_FAILOVER_ALLOW_DATA_LOSS"); return true; });
        // Now there is no copy that could confirm.
        if (!side.Behind) await Master(Copy).ScalarAsync($"ALTER AVAILABILITY GROUP [{side.Database}] SET (REQUIRED_SYNCHRONIZED_SECONDARIES_TO_COMMIT = 0)");
        await UntilAsync($"{side.Database} can be written", async () => (string)(await new SqlServerTarget(Direct(Copy, side)).ScalarAsync("SELECT CONVERT(varchar(20), DATABASEPROPERTYEX(DB_NAME(), 'Updateability'))"))! == "READ_WRITE");
        _marks[side] = _marks[side] with { After = await ReadMarkAsync(Copy, side) };
    }

    protected override async Task OpenOldAsync(Side side)
    {
        await UntilAsync($"the old {side.Database} lets go of its group", async () => { await Master(Main).ScalarAsync($"IF EXISTS (SELECT * FROM sys.availability_groups WHERE name = '{side.Database}') DROP AVAILABILITY GROUP [{side.Database}]"); return true; });
        var waited = Stopwatch.StartNew();
        await UntilAsync($"the old {side.Database} can be read", async () =>
        {
            if (waited.Elapsed.TotalSeconds > 30)
            {
                waited.Restart();
                // Now and then the server goes on refusing every query because the group has changed. What it has on its disk stays the same.
                Console.WriteLine($"  {Main.Name}: the old {side.Database} cannot be read yet, a new start");
                await Main.KillAsync();
                await Main.StartAsync();
            }
            await Master(Main).ScalarAsync($"IF (SELECT state FROM sys.databases WHERE name = '{side.Database}') = 1 RESTORE DATABASE [{side.Database}] WITH RECOVERY");
            await new SqlServerTarget(Direct(Main, side)).CountAsync("");
            return true;
        }, 180);
        Watch?.Invoke(side, _marks[side].Main, _marks[side].Copy, _marks[side].After, await ReadMarkAsync(Main, side));
    }

    protected override async Task ForgetOldAsync()
    {
        foreach (var side in Sides)
        {
            await Master(Main).ScalarAsync($"ALTER DATABASE [{side.Database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [{side.Database}]");
            await Master(Copy).ScalarAsync($"DROP AVAILABILITY GROUP [{side.Database}]");
        }
    }

    private async Task<SqlServerMarks.Mark> ReadMarkAsync(Box box, Side side)
    {
        await using var connection = await new SqlServerTarget(Direct(box, side)).OpenAsync();
        await using var command = new SqlCommand("SELECT CONVERT(nvarchar(128), SERVERPROPERTY('ServerName')), CONCAT(recovery_fork_guid, ''), CONCAT(last_log_backup_lsn, ''), CONCAT(first_recovery_fork_guid, ''), CONCAT(fork_point_lsn, '') FROM sys.database_recovery_status WHERE database_id = DB_ID()", connection);
        await using var row = await command.ExecuteReaderAsync();
        await row.ReadAsync();
        return new SqlServerMarks.Mark(row.GetString(0), row.GetString(1), row.GetString(2), row.GetString(3), row.GetString(4));
    }

    public override Task BackUpLogAsync(Side side) => Master(Main).ScalarAsync($"BACKUP LOG [{side.Database}] TO DISK = 'NUL'");
}
