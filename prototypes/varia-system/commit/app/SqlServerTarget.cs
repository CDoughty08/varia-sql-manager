using System.Data;
using System.Diagnostics;
using System.Security.Cryptography;
using Microsoft.Data.SqlClient;

sealed class SqlServerTarget(Server server) : ITarget
{
    public string ConnectionString(string application = "varia-proof", string? database = null) => new SqlConnectionStringBuilder
    {
        // Without a port and a user it is a server on this computer, for the measurement.
        DataSource = server.Port == 0 ? server.Host : $"{server.Host},{server.Port}", IntegratedSecurity = server.User == "", UserID = server.User, Password = server.Password, InitialCatalog = database ?? server.Database, ApplicationName = application,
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

    public string? WhyMarked(string sql) => PlainSql.Read(sql).Why;

    public bool HidesWhatItDid(string sql) => PlainSql.Read(sql).Hides;

    /// <summary>A row that is written into a temporary table inside the transaction is there afterwards only if the transaction was committed.</summary>
    private const string EndTable = "#varia_end";

    public async Task<ILoad> BeginAsync(string step, string attempt, bool knowsItsEnd = true)
    {
        var connection = await OpenAsync(step);
        await ScalarAsync(connection, null, $"SET XACT_ABORT ON; {(knowsItsEnd ? $"CREATE TABLE {EndTable} (committed bit NOT NULL)" : "")}");
        var transaction = (SqlTransaction)await connection.BeginTransactionAsync();
        // Together with what is sent anyway, so it costs no message of its own.
        string number = Convert.ToString(await ScalarAsync(connection, transaction, $"{(knowsItsEnd ? $"INSERT {EndTable} VALUES (1); " : "")}SELECT CURRENT_TRANSACTION_ID()"))!;
        return new Load(connection, transaction, step, attempt, number);
    }

    // The start needs the same right as the look, so a login without it reads nothing. When tempdb was made would be there for every
    // login, but a server that has just started still shows the time of the start before.
    private const string Name = "CONVERT(nvarchar(128), SERVERPROPERTY('ServerName'))";
    public const string Start = "(SELECT CONVERT(nvarchar(30), sqlserver_start_time, 126) FROM sys.dm_os_sys_info)";

    // Every login may read this about itself. About others it needs the same right as the look, and without it they are just not listed.
    public const string Session = "CONCAT(session_id, ' ', CONVERT(nvarchar(30), login_time, 126))";

    public async Task<Sight> LookAsync(OldTransaction old)
    {
        await using var connection = await OpenAsync();
        // Server, start and transaction are read in one statement, so that no restart fits in between.
        await using var command = new SqlCommand($"SELECT {Name}, {Start}, (SELECT count(*) FROM sys.dm_tran_active_transactions WHERE transaction_id = @number), (SELECT count(*) FROM sys.dm_exec_sessions WHERE {Session} = @connection)", connection);
        command.Parameters.AddWithValue("@number", long.Parse(old.Number));
        command.Parameters.AddWithValue("@connection", old.UntilGone ? old.Connection : "");
        try
        {
            await using var row = await command.ExecuteReaderAsync();
            await row.ReadAsync();
            if (row.GetString(0) != old.Server || row.GetString(1) != old.Started) return Sight.CannotSee;
            return row.GetInt32(2) + row.GetInt32(3) == 0 ? Sight.Over : Sight.Active;
        }
        catch (SqlException error) when (error.Number is 300 or 297) { return Sight.CannotSee; }
    }

    public async Task<Sight> LookAtNumberAsync(string number) => (int)(await ScalarAsync("SELECT count(*) FROM sys.dm_tran_active_transactions WHERE transaction_id = @number", ("@number", long.Parse(number))))! == 0 ? Sight.Over : Sight.Active;

    /// <summary>What a restore changes. Every login can read it.</summary>
    public const string RestoreMark = "(SELECT CONCAT(recovery_fork_guid, ' ', last_log_backup_lsn) FROM sys.database_recovery_status WHERE database_id = DB_ID())";

    public async Task<string[]> WhatChangedAsync(OldTransaction old)
    {
        string[] now = ((string)(await ScalarAsync($"SELECT CONCAT({Name}, '|', {RestoreMark})"))!).Split('|');
        string[] before = (old.RestoreMark ?? " ").Split(' '), after = now[1].Split(' ');
        List<string> changed = [];
        if (now[0] != old.Server) changed.Add("server");
        if (before[0] != after[0] || after[0] == "") changed.Add("recovery_fork_guid");
        // An empty one is left out, as the page says. Without it, only the guid can tell.
        if (before[1] != "" && after[1] != "" && decimal.Parse(after[1], System.Globalization.CultureInfo.InvariantCulture) < decimal.Parse(before[1], System.Globalization.CultureInfo.InvariantCulture)) changed.Add("last_log_backup_lsn");
        return [.. changed];
    }

    /// <summary>While SQL Server waits for the copy, the rows of a commit that was ended cannot be read, so nothing is settled. If it goes on without the copy, it promises none.</summary>
    public Task<bool> CopyHasItAsync() => Task.FromResult(true);

    public async Task<int> CountAsync(string step) => (int)(await ScalarAsync("SELECT (SELECT count(*) FROM dbo.Loaded WHERE step = @step) + (SELECT count(*) FROM dbo.Triggered WHERE step = @step)", ("@step", step)))!;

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

    public const string LoadedTable = """
        CREATE TABLE dbo.Loaded (id bigint IDENTITY PRIMARY KEY, step nvarchar(40) NOT NULL, attempt nvarchar(40) NOT NULL, n int NOT NULL, note nvarchar(200) NOT NULL, INDEX byStep (step) WITH (ALLOW_PAGE_LOCKS = OFF));
        ALTER INDEX ALL ON dbo.Loaded SET (ALLOW_PAGE_LOCKS = OFF);

        """;

    public async Task<(Server Sees, Server Blind)> SetUpAsync(string namesEnd = "")
    {
        string sees = "sees" + namesEnd, blind = "blind" + namesEnd;
        string password = "Aa1!" + Convert.ToHexString(RandomNumberGenerator.GetBytes(16));
        await using var connection = await OpenAsync(database: "master");
        // With READ_COMMITTED_SNAPSHOT a look does not wait for the old transaction, so one that comes too early finds nothing.
        await ScalarAsync(connection, null, $"""
            IF DB_ID('{server.Database}') IS NOT NULL BEGIN ALTER DATABASE [{server.Database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [{server.Database}] END;
            CREATE DATABASE [{server.Database}];
            ALTER DATABASE [{server.Database}] SET READ_COMMITTED_SNAPSHOT ON;
            IF SUSER_ID('{sees}') IS NOT NULL DROP LOGIN {sees};
            IF SUSER_ID('{blind}') IS NOT NULL DROP LOGIN {blind};
            CREATE LOGIN {sees} WITH PASSWORD = '{password}';
            CREATE LOGIN {blind} WITH PASSWORD = '{password}';
            GRANT VIEW SERVER PERFORMANCE STATE TO {sees};
            """);
        await connection.ChangeDatabaseAsync(server.Database);
        // Many loads run side by side here, and a bulk copy locks whole pages. Then a stalled load would hold up the others too.
        await ScalarAsync(connection, null, LoadedTable + $"""
            CREATE TABLE dbo.Marker (attempt nvarchar(40) PRIMARY KEY, what varchar(10) NOT NULL);
            CREATE TABLE dbo.Side (does varchar(10) NOT NULL);
            CREATE TABLE dbo.Triggered (step nvarchar(40) NOT NULL, attempt nvarchar(40) NOT NULL, n int NOT NULL, note nvarchar(200) NOT NULL, PRIMARY KEY (step, attempt, n) WITH (ALLOW_PAGE_LOCKS = OFF));
            CREATE TABLE dbo.Quiet (id int NOT NULL);
            CREATE TABLE dbo.Parent (id int PRIMARY KEY);
            CREATE TABLE dbo.Child (id int NOT NULL REFERENCES dbo.Parent ON DELETE CASCADE);
            CREATE SYNONYM dbo.SideByAnotherName FOR dbo.Side;
            CREATE SYNONYM dbo.Elsewhere FOR anotherServer.db.dbo.t;
            CREATE USER {sees}; CREATE USER {blind};
            GRANT SELECT, INSERT, UPDATE, DELETE, EXECUTE ON SCHEMA::dbo TO {sees}; GRANT SELECT, INSERT, UPDATE, DELETE, EXECUTE ON SCHEMA::dbo TO {blind};
            """);
        // Triggers of the target's owner that end the transaction. Dbo.Triggered is a table of its own, because a bulk copy that fires no
        // triggers needs the right to alter the table as soon as it has one.
        await ScalarAsync(connection, null, "CREATE TRIGGER dbo.SideEnds ON dbo.Side AFTER INSERT AS IF EXISTS (SELECT * FROM inserted WHERE does = 'commit') COMMIT ELSE ROLLBACK");
        await ScalarAsync(connection, null, """
            CREATE TRIGGER dbo.TriggeredDoes ON dbo.Triggered AFTER INSERT AS
            BEGIN
              DECLARE @does nvarchar(200) = (SELECT TOP (1) note FROM inserted);
              IF @does LIKE 'commit%' COMMIT;
              IF @does = 'commit, error' BEGIN; THROW 50000, 'no', 1; END;
              IF @does = 'commit, wait' WAITFOR DELAY '00:00:04';
              IF @does = 'commit, begin' BEGIN TRANSACTION;
              IF @does LIKE 'rollback%'
              BEGIN
                DECLARE @step nvarchar(40), @attempt nvarchar(40);
                SELECT TOP (1) @step = step, @attempt = attempt FROM inserted;
                ROLLBACK;
                IF @does = 'rollback, write' INSERT dbo.Loaded (step, attempt, n, note) VALUES (@step, @attempt, 1, '');
              END
            END
            """);
        string[] more =
        [
            "CREATE TRIGGER dbo.ChildCommits ON dbo.Child AFTER DELETE AS COMMIT", "CREATE TRIGGER dbo.QuietCommits ON dbo.Quiet AFTER INSERT AS COMMIT", "DISABLE TRIGGER dbo.QuietCommits ON dbo.Quiet",
            "CREATE FUNCTION dbo.SideFunction() RETURNS TABLE AS RETURN (SELECT does FROM dbo.Side)",
            // It answers only tables with this name, and SELECT ... INTO makes one.
            "CREATE TRIGGER MadeCommits ON DATABASE FOR CREATE_TABLE AS IF EVENTDATA().value('(/EVENT_INSTANCE/ObjectName)[1]', 'sysname') LIKE 'Made%' COMMIT",
            "CREATE SCHEMA work", "CREATE TABLE work.Quiet (id int NOT NULL)", "CREATE TRIGGER work.OtherCommits ON work.Quiet AFTER DELETE AS COMMIT", $"GRANT CREATE TABLE TO {sees}; GRANT ALTER ON SCHEMA::work TO {sees}",
            "CREATE SEQUENCE dbo.Numbers", "CREATE VIEW dbo.SideView AS SELECT does FROM dbo.Side", "CREATE PROCEDURE dbo.Commits AS COMMIT", "CREATE PROCEDURE dbo.Works AS SELECT 1 AS one", "CREATE PROCEDURE dbo.Fails AS THROW 50000, 'no', 1"
        ];
        foreach (string sql in more) await ScalarAsync(connection, null, sql);
        return (server with { User = sees, Password = password }, server with { User = blind, Password = password });
    }

    public async Task<Dictionary<string, int>> TruthAsync(string? step)
    {
        await using var connection = await OpenAsync();
        var waited = Stopwatch.StartNew();
        while (step is not null && (int)(await ScalarAsync(connection, null, "SELECT count(*) FROM sys.dm_exec_sessions WHERE program_name = @step", ("@step", step)))! > 0)
        {
            if (waited.Elapsed.TotalSeconds > 60) throw new TimeoutException("A connection of the step is still there after a minute.");
            await Task.Delay(20);
        }
        var rows = new Dictionary<string, int>();
        await using var command = new SqlCommand("SELECT attempt, count(*) FROM (SELECT step, attempt FROM dbo.Loaded UNION ALL SELECT step, attempt FROM dbo.Triggered) AS both WHERE step = @step OR @step IS NULL GROUP BY attempt", connection);
        command.Parameters.Add("@step", SqlDbType.NVarChar, 40).Value = step ?? (object)DBNull.Value;
        await using var reader = await command.ExecuteReaderAsync();
        while (await reader.ReadAsync()) rows[reader.GetString(0)] = reader.GetInt32(1);
        return rows;
    }

    private sealed class Load(SqlConnection connection, SqlTransaction transaction, string step, string attempt, string number) : ILoad
    {
        // The driver lets go of its transaction when the SQL has ended it.
        private SqlTransaction? Current => transaction.Connection is null ? null : transaction;

        /// <summary>The rows of another attempt are locked, so it waits for that one in any case.</summary>
        public Task ClearAsync(bool alone) => ScalarAsync(connection, transaction, "DELETE dbo.Loaded FROM dbo.Loaded WITH (FORCESEEK) WHERE step = @step", ("@step", step));

        public async Task AddRowsAsync(int from, int count, string? trigger = null, bool badRow = false)
        {
            using var rows = new DataTable();
            foreach (var (name, type) in new[] { ("step", typeof(string)), ("attempt", typeof(string)), ("n", typeof(int)), ("note", typeof(string)) }) rows.Columns.Add(name, type);
            for (int n = from; n < from + count; n++) rows.Rows.Add(step, attempt, badRow ? 0 : n, trigger ?? new string('x', 100));
            using var copy = new SqlBulkCopy(connection, SqlBulkCopyOptions.CheckConstraints | (trigger is null ? 0 : SqlBulkCopyOptions.FireTriggers), transaction) { DestinationTableName = Into(trigger) };
            foreach (DataColumn column in rows.Columns) copy.ColumnMappings.Add(column.ColumnName, column.ColumnName);
            await copy.WriteToServerAsync(rows);
        }

        private static string Into(string? trigger) => trigger is null ? "dbo.Loaded" : "dbo.Triggered";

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

        public async Task<bool?> WasCommittedAsync()
        {
            // During a bulk copy the driver does not notice that a trigger ended the transaction, and every later command gets error 3971. Its own
            // rollback gets that error too, but afterwards the driver has let go of the transaction. If the line was cut, it can end in a
            // NullReferenceException inside the driver.
            try { if (Current is not null) await transaction.RollbackAsync(); }
            catch (Exception error) when (error is SqlException or InvalidOperationException or NullReferenceException) { }
            try { return (int)(await ScalarAsync(connection, Current, $"SELECT count(*) FROM {EndTable}"))! > 0; }
            // If the trigger then began a new transaction, the driver cannot get into it: error 3989. The server lives, and something went on.
            catch (SqlException error) when (error.Number > 0 && error.Class < 20 && connection.State == ConnectionState.Open) { return true; }
            catch (Exception error) when (error is SqlException or InvalidOperationException) { return null; }
        }

        public async Task<string?> WhyAskFirstAsync(string? trigger, bool replaces, string? sql)
        {
            var read = sql is null ? new PlainSql(null, [Into(trigger)], true, !replaces) : PlainSql.Read(sql);
            if (!read.Writes) return null;
            if (read.CannotTell is not null) return read.CannotTell;
            foreach (string name in read.Tables)
                if (await ScalarAsync(connection, transaction, WhyTable, ("@name", name), ("@onlyAdds", read.OnlyAdds)) is string why) return $"{name} {why}";
            return null;
        }

        // It says no only for a table of this database that it can see. A login that may change a table sees the triggers on it, but it may not
        // see every table that refers to it. Only the property says that there is one, so any of them may cascade.
        private const string WhyTable = """
            DECLARE @id int = OBJECT_ID(@name), @full nvarchar(1035) = @name;
            SELECT @full = base_object_name FROM sys.synonyms WHERE object_id = @id;
            SET @id = IIF(PARSENAME(@full, 4) IS NULL AND ISNULL(PARSENAME(@full, 3), DB_NAME()) = DB_NAME(), OBJECT_ID(@full), NULL);
            SELECT CASE
              WHEN @id IS NULL THEN 'cannot be seen here'
              WHEN NOT EXISTS (SELECT * FROM sys.tables WHERE object_id = @id) THEN 'is not a table'
              WHEN EXISTS (SELECT * FROM sys.triggers WHERE parent_id = @id AND is_disabled = 0) THEN 'has a trigger'
              WHEN @onlyAdds = 0 AND OBJECTPROPERTY(@id, 'TableHasForeignRef') = 1 THEN 'may cascade' END
            """;

        public async Task<Inside> LookInsideAsync()
        {
            await using var command = new SqlCommand($"""
                DECLARE @start nvarchar(30);
                IF HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW SERVER PERFORMANCE STATE') = 1 SET @start = {Start};
                SELECT CONVERT(varchar(20), CURRENT_TRANSACTION_ID()), @@TRANCOUNT, {Name}, @start,
                  {RestoreMark},
                  (SELECT {Session} FROM sys.dm_exec_sessions WHERE session_id = @@SPID)
                """, connection, Current);
            await using var row = await command.ExecuteReaderAsync();
            await row.ReadAsync();
            // A transaction begun after a COMMIT is not the one of the load, so the count alone would not show it.
            int depth = row.GetInt32(1);
            return new Inside(new OldTransaction(number, row.GetString(2), row.IsDBNull(3) ? null : row.GetString(3), row.IsDBNull(4) ? null : row.GetString(4), row.GetString(5)), depth > 0 && row.GetString(0) == number, Math.Max(0, depth - 1));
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
