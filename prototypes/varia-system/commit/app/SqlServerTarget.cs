using System.Data;
using System.Diagnostics;
using System.Security.Cryptography;
using Microsoft.Data.SqlClient;

sealed class SqlServerTarget(Server server) : ITarget
{
    public string ConnectionString(string application = "varia-proof", string? database = null) => new SqlConnectionStringBuilder
    {
        DataSource = $"{server.Host},{server.Port}", UserID = server.User, Password = server.Password, InitialCatalog = database ?? server.Database, ApplicationName = application,
        // The container has a certificate of its own. Nothing may be repeated by the driver, and no old connection may be used again.
        TrustServerCertificate = true, Encrypt = SqlConnectionEncryptOption.Optional, Pooling = false, ConnectRetryCount = 0, ConnectTimeout = 15
    }.ConnectionString;

    public async Task<SqlConnection> OpenAsync(string application = "varia-proof", string? database = null)
    {
        var connection = new SqlConnection(ConnectionString(application, database));
        try { await connection.OpenAsync(); } catch { await connection.DisposeAsync(); throw; }
        return connection;
    }

    public async Task<object?> ScalarAsync(string sql, params (string Name, object Value)[] values)
    {
        await using var connection = await OpenAsync();
        return await ScalarAsync(connection, null, sql, values);
    }

    public static async Task<object?> ScalarAsync(SqlConnection connection, SqlTransaction? transaction, string sql, params (string Name, object Value)[] values)
    {
        await using var command = new SqlCommand(sql, connection, transaction);
        foreach (var (name, value) in values) command.Parameters.AddWithValue(name, value);
        return await command.ExecuteScalarAsync();
    }

    public async Task<string> VersionAsync() => $"SQL Server {await ScalarAsync("SELECT CONVERT(nvarchar(50), SERVERPROPERTY('ProductVersion'))")}";

    public async Task<ILoad> BeginAsync(string step, string attempt)
    {
        var connection = await OpenAsync(step);
        await ScalarAsync(connection, null, "SET XACT_ABORT ON");
        var transaction = (SqlTransaction)await connection.BeginTransactionAsync();
        return new Load(connection, transaction, step, attempt, Convert.ToString(await ScalarAsync(connection, transaction, "SELECT CURRENT_TRANSACTION_ID()"))!);
    }

    // The start needs the same right as the look, so a login without it reads nothing. When tempdb was made would be there for every
    // login, but a server that has just started still shows the time of the start before.
    private const string Name = "CONVERT(nvarchar(128), SERVERPROPERTY('ServerName'))";
    public const string Start = "(SELECT CONVERT(nvarchar(30), sqlserver_start_time, 126) FROM sys.dm_os_sys_info)";

    public async Task<Sight> LookAsync(OldTransaction old)
    {
        await using var connection = await OpenAsync();
        // Server, start and transaction are read in one statement, so that no restart fits in between.
        await using var command = new SqlCommand($"SELECT {Name}, {Start}, (SELECT count(*) FROM sys.dm_tran_active_transactions WHERE transaction_id = @number)", connection);
        command.Parameters.AddWithValue("@number", long.Parse(old.Number));
        try
        {
            await using var row = await command.ExecuteReaderAsync();
            await row.ReadAsync();
            if (row.GetString(0) != old.Server || row.GetString(1) != old.Started) return Sight.CannotSee;
            return row.GetInt32(2) == 0 ? Sight.Over : Sight.Active;
        }
        catch (SqlException error) when (error.Number is 300 or 297) { return Sight.CannotSee; }
    }

    public async Task<int> CountAsync(string step) => (int)(await ScalarAsync("SELECT count(*) FROM dbo.Loaded WHERE step = @step", ("@step", step)))!;

    public async Task<Marker> CloseMarkerAsync(string attempt)
    {
        try
        {
            await ScalarAsync("SET LOCK_TIMEOUT 500; INSERT dbo.Marker (attempt, what) VALUES (@attempt, 'closed')", ("@attempt", attempt));
            return Marker.Closed;
        }
        catch (SqlException error) when (error.Number == 2627) { return Marker.AlreadyThere; }
        catch (SqlException error) when (error.Number == 1222) { return Marker.Busy; }
    }

    public async Task<(Server Sees, Server Blind)> SetUpAsync()
    {
        string password = "Aa1!" + Convert.ToHexString(RandomNumberGenerator.GetBytes(16));
        await using var connection = await OpenAsync(database: "master");
        // With READ_COMMITTED_SNAPSHOT a look does not wait for the old transaction, so one that comes too early finds nothing.
        await ScalarAsync(connection, null, $"""
            IF DB_ID('{server.Database}') IS NOT NULL BEGIN ALTER DATABASE [{server.Database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [{server.Database}] END;
            CREATE DATABASE [{server.Database}];
            ALTER DATABASE [{server.Database}] SET READ_COMMITTED_SNAPSHOT ON;
            IF SUSER_ID('sees') IS NOT NULL DROP LOGIN sees;
            IF SUSER_ID('blind') IS NOT NULL DROP LOGIN blind;
            CREATE LOGIN sees WITH PASSWORD = '{password}';
            CREATE LOGIN blind WITH PASSWORD = '{password}';
            GRANT VIEW SERVER PERFORMANCE STATE TO sees;
            """);
        await connection.ChangeDatabaseAsync(server.Database);
        // Many loads run side by side here, and a bulk copy locks whole pages. Then a stalled load would hold up the others too.
        await ScalarAsync(connection, null, """
            CREATE TABLE dbo.Loaded (id bigint IDENTITY PRIMARY KEY, step nvarchar(40) NOT NULL, attempt nvarchar(40) NOT NULL, n int NOT NULL, note nvarchar(200) NOT NULL, INDEX byStep (step) WITH (ALLOW_PAGE_LOCKS = OFF));
            ALTER INDEX ALL ON dbo.Loaded SET (ALLOW_PAGE_LOCKS = OFF);
            CREATE TABLE dbo.Marker (attempt nvarchar(40) PRIMARY KEY, what varchar(10) NOT NULL);
            CREATE TABLE dbo.Side (does varchar(10) NOT NULL);
            CREATE TABLE dbo.Triggered (step nvarchar(40) NOT NULL, attempt nvarchar(40) NOT NULL, n int NOT NULL, note nvarchar(200) NOT NULL);
            CREATE USER sees; CREATE USER blind;
            GRANT SELECT, INSERT, DELETE ON SCHEMA::dbo TO sees; GRANT SELECT, INSERT, DELETE ON SCHEMA::dbo TO blind;
            """);
        // Triggers of the target's owner that end the transaction. Dbo.Triggered is a table of its own, because a bulk copy that fires no
        // triggers needs the right to alter the table as soon as it has one.
        await ScalarAsync(connection, null, "CREATE TRIGGER dbo.SideEnds ON dbo.Side AFTER INSERT AS IF EXISTS (SELECT * FROM inserted WHERE does = 'commit') COMMIT ELSE ROLLBACK");
        await ScalarAsync(connection, null, "CREATE TRIGGER dbo.TriggeredCommits ON dbo.Triggered AFTER INSERT AS COMMIT");
        return (server with { User = "sees", Password = password }, server with { User = "blind", Password = password });
    }

    public async Task<Dictionary<string, int>> TruthAsync(string step)
    {
        await using var connection = await OpenAsync();
        var waited = Stopwatch.StartNew();
        while ((int)(await ScalarAsync(connection, null, "SELECT count(*) FROM sys.dm_exec_sessions WHERE program_name = @step", ("@step", step)))! > 0)
        {
            if (waited.Elapsed.TotalSeconds > 60) throw new TimeoutException("A connection of the step is still there after a minute.");
            await Task.Delay(20);
        }
        var rows = new Dictionary<string, int>();
        await using var command = new SqlCommand("SELECT attempt, count(*) FROM (SELECT step, attempt FROM dbo.Loaded UNION ALL SELECT step, attempt FROM dbo.Triggered) AS both WHERE step = @step GROUP BY attempt", connection);
        command.Parameters.AddWithValue("@step", step);
        await using var reader = await command.ExecuteReaderAsync();
        while (await reader.ReadAsync()) rows[reader.GetString(0)] = reader.GetInt32(1);
        return rows;
    }

    private sealed class Load(SqlConnection connection, SqlTransaction transaction, string step, string attempt, string number) : ILoad
    {
        // The driver lets go of its transaction when the SQL has ended it.
        private SqlTransaction? Current => transaction.Connection is null ? null : transaction;

        public Task ClearAsync() => ScalarAsync(connection, transaction, "DELETE dbo.Loaded FROM dbo.Loaded WITH (FORCESEEK) WHERE step = @step", ("@step", step));

        public async Task AddRowsAsync(int from, int count, bool triggers)
        {
            using var rows = new DataTable();
            foreach (var (name, type) in new[] { ("step", typeof(string)), ("attempt", typeof(string)), ("n", typeof(int)), ("note", typeof(string)) }) rows.Columns.Add(name, type);
            for (int n = from; n < from + count; n++) rows.Rows.Add(step, attempt, n, new string('x', 100));
            using var copy = new SqlBulkCopy(connection, SqlBulkCopyOptions.CheckConstraints | (triggers ? SqlBulkCopyOptions.FireTriggers : 0), transaction) { DestinationTableName = triggers ? "dbo.Triggered" : "dbo.Loaded" };
            foreach (DataColumn column in rows.Columns) copy.ColumnMappings.Add(column.ColumnName, column.ColumnName);
            await copy.WriteToServerAsync(rows);
        }

        public Task MarkAsync() => ScalarAsync(connection, transaction, "INSERT dbo.Marker (attempt, what) VALUES (@attempt, 'loaded')", ("@attempt", attempt));

        public async Task<(string? Error, bool EndedIt)> RunAsync(string sql, bool withValue)
        {
            try
            {
                await ScalarAsync(connection, transaction, sql, withValue ? [("@step", step), ("@attempt", attempt)] : []);
                return (null, false);
            }
            // With a value the driver sends sp_executesql, and then the server compares the count before and after: error 266.
            catch (SqlException error) when (error.Class < 20 && error.Number > 0) { return ($"error {error.Number}", error.Errors.Cast<SqlError>().Any(one => one.Number == 266)); }
        }

        public async Task<Inside> LookInsideAsync()
        {
            await using var command = new SqlCommand($"""
                DECLARE @start nvarchar(30);
                IF HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW SERVER PERFORMANCE STATE') = 1 SET @start = {Start};
                SELECT CONVERT(varchar(20), CURRENT_TRANSACTION_ID()), @@TRANCOUNT, {Name}, @start,
                  (SELECT CONCAT(recovery_fork_guid, ' ', last_log_backup_lsn) FROM sys.database_recovery_status WHERE database_id = DB_ID())
                """, connection, Current);
            await using var row = await command.ExecuteReaderAsync();
            await row.ReadAsync();
            // A transaction begun after a COMMIT is not the one of the load, so the count alone would not show it.
            int depth = row.GetInt32(1);
            return new Inside(new OldTransaction(number, row.GetString(2), row.IsDBNull(3) ? null : row.GetString(3), row.IsDBNull(4) ? null : row.GetString(4)), depth > 0 && row.GetString(0) == number, Math.Max(0, depth - 1));
        }

        public async Task<(Outcome, string?)> CommitAsync()
        {
            try
            {
                await transaction.CommitAsync();
                return (Outcome.Committed, null);
            }
            // An error that the server sent has a number, and a class below 20 as long as the connection lives. The driver's own
            // timeout is number -2. 3902 means that there was no transaction left, so nobody knows how it ended.
            catch (SqlException error) when (error.Number is > 0 and not 3902 && error.Class is > 10 and < 20) { return (Outcome.Failed, $"error {error.Number}"); }
            catch (SqlException error) { return (Outcome.NoAnswer, $"error {error.Number}, class {error.Class}"); }
            catch (Exception error) when (error is InvalidOperationException or IOException) { return (Outcome.NoAnswer, error.GetType().Name); }
        }

        // Closing the connection rolls back what was not committed.
        public ValueTask DisposeAsync() => connection.DisposeAsync();
    }
}
