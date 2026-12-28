using System.Data;
using System.Diagnostics;
using System.Security.Cryptography;
using Npgsql;
using NpgsqlTypes;

/// <summary>PostgreSQL can say how an old transaction ended, so its look can answer Committed or RolledBack.</summary>
sealed class PostgresTarget(Server server) : ITarget
{
    /// <summary>With a stricter one, the first statement fixes what the whole transaction can see, and the lock of ClearAsync comes too late. Only a test changes it.</summary>
    public IsolationLevel Isolation { get; init; } = IsolationLevel.ReadCommitted;

    /// <summary>How long the driver waits for an answer, in seconds.</summary>
    public int Timeout { get; init; } = 30;

    public async Task<NpgsqlConnection> OpenAsync(string application = "varia-proof", string? database = null)
    {
        var builder = new NpgsqlDataSourceBuilder(new NpgsqlConnectionStringBuilder
        {
            Host = server.Host, Port = server.Port, Username = server.User, Password = server.Password, Database = database ?? server.Database, ApplicationName = application,
            // No old connection may be used again.
            Pooling = false, Enlist = false, SslMode = SslMode.Disable, GssEncryptionMode = GssEncryptionMode.Disable, Timeout = 15, CommandTimeout = Timeout
        }.ConnectionString);
        // Every load is a new process, which would read the list of types first.
        builder.ConfigureTypeLoading(types => types.EnableTypeLoading(false));
        var connection = builder.Build().CreateConnection();
        try { await connection.OpenAsync(); } catch { await connection.DisposeAsync(); throw; }
        return connection;
    }

    public async Task<object?> ScalarAsync(string sql, params (string Name, object Value)[] values)
    {
        await using var connection = await OpenAsync();
        return await ScalarAsync(connection, sql, values);
    }

    public static async Task<object?> ScalarAsync(NpgsqlConnection connection, string sql, params (string Name, object Value)[] values)
    {
        await using var command = new NpgsqlCommand(sql, connection);
        foreach (var (name, value) in values) command.Parameters.AddWithValue(name, value);
        return await command.ExecuteScalarAsync();
    }

    public int Port => server.Port;

    public async Task<string> VersionAsync() => $"PostgreSQL {await ScalarAsync("SHOW server_version")}";

    public string? WhyMarked(string sql) => "nothing here can read the SQL of PostgreSQL";

    /// <summary>Nothing hides how Rune's transaction ended. A procedure cannot end that of its caller, SQL that catches an error stays inside it, and the
    /// savepoint tells after an error if it is still the same one. What a procedure wrote over a connection of its own is not seen. ANSWER.md names this price.</summary>
    public bool HidesWhatItDid(string sql) => false;

    /// <summary>The same SQL inside a DO block. There the server itself refuses everything that would end the transaction. The marks around the texts
    /// are random, so no SQL can close them.</summary>
    public static string Guarded(string sql)
    {
        string mark = Convert.ToHexString(RandomNumberGenerator.GetBytes(8));
        return $"DO $do{mark}$ BEGIN EXECUTE $sql{mark}${sql}$sql{mark}$; END $do{mark}$";
    }

    // What tells one server from another. Seconds since 1970, because the text of a time depends on the settings of the login.
    public const string SystemIdentifier = "(SELECT system_identifier::text FROM pg_control_system())";
    public const string Start = "extract(epoch FROM pg_postmaster_start_time())::text";
    // When one process of the server crashes, the server starts all of them again and keeps the time of its start. But it throws its statistics away.
    public const string Crash = "coalesce((SELECT extract(epoch FROM stats_reset)::text FROM pg_stat_wal), 'none')";
    public const string Timeline = "left(pg_walfile_name(pg_current_wal_insert_lsn()), 8)";
    private const string Started = $"({Start} || ' ' || {Crash})";

    // A login can be set to act as another role from its first moment. Then even this does not show when its connection began.
    private const string Own = $"(SELECT pid || ' ' || coalesce(extract(epoch FROM backend_start)::text, '{NotShown}') FROM pg_stat_activity WHERE pid = pg_backend_pid())";
    private const string NotShown = "?";

    private const string WaitForTheDisk = "SELECT set_config('synchronous_commit', 'on', false) WHERE current_setting('synchronous_commit') = 'off'";

    public async Task<ILoad> BeginAsync(string step, string attempt, bool knowsItsEnd = true)
    {
        var connection = await OpenAsync(step);
        // Without the first, SQL that runs goes on for as long as it takes after its line was cut. Without the second, a commit can be confirmed before it is on the disk.
        await ScalarAsync(connection, $"SET client_connection_check_interval = '1s'; {WaitForTheDisk}");
        var transaction = await connection.BeginTransactionAsync(Isolation);
        string savepoint = "varia_" + Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(8));
        // Which connection this is has to be read before SQL of your own. That can switch to another role, which does not see when the connection began.
        string[] own = ((string)(await ScalarAsync(connection, $"SELECT pg_current_xact_id()::text || '/' || {Own} || '/' || current_setting('synchronous_commit'){(knowsItsEnd ? $"; SAVEPOINT {savepoint}" : "")}"))!).Split('/');
        return new Load(connection, transaction, step, attempt, own[0], own[1], own[2], savepoint);
    }

    public async Task<Sight> LookAsync(OldTransaction old)
    {
        await using var connection = await OpenAsync();
        // One statement, so that no restart fits in between. A server that is not the same one is never asked about the number.
        await using var command = new NpgsqlCommand($"""
            SELECT same, CASE WHEN same THEN pg_xact_status(@number::xid8) END, there, begun
            FROM (SELECT {SystemIdentifier} = @server AND {Started} = @started AS same) AS this
            LEFT JOIN (SELECT true AS there, extract(epoch FROM backend_start)::text AS begun FROM pg_stat_activity WHERE pid = @pid) AS process ON true
            """, connection);
        string[] process = old.Connection!.Split(' ');
        command.Parameters.AddWithValue("number", old.Number);
        command.Parameters.AddWithValue("server", old.Server);
        command.Parameters.AddWithValue("started", old.Started ?? "");
        command.Parameters.AddWithValue("pid", int.Parse(process[0]));
        try
        {
            await using var row = await command.ExecuteReaderAsync();
            await row.ReadAsync();
            // No status although it is the same server: the number is too old.
            if (!row.GetBoolean(0) || row.IsDBNull(1)) return Sight.CannotSee;
            string status = row.GetString(1);
            if (status == "in progress") return Sight.Active;
            if (!old.UntilGone) return status == "committed" ? Sight.Committed : Sight.RolledBack;
            // Everybody sees the number of a process, but only its own login and a few others see when it began.
            if (row.IsDBNull(2)) return Sight.Over;
            if (row.IsDBNull(3) || process[1] == NotShown) return Sight.CannotSee;
            return row.GetString(3) == process[1] ? Sight.Active : Sight.Over;
        }
        // Not allowed to ask, or a number that this server has not given to anyone yet.
        catch (PostgresException error) when (error.SqlState is PostgresErrorCodes.InsufficientPrivilege or PostgresErrorCodes.InvalidParameterValue) { return Sight.CannotSee; }
    }

    public async Task<Sight> LookAtNumberAsync(string number)
    {
        try { return (string?)await ScalarAsync("SELECT pg_xact_status(@number::xid8)", ("number", number)) switch { "in progress" => Sight.Active, "committed" => Sight.Committed, null => Sight.CannotSee, _ => Sight.RolledBack }; }
        catch (PostgresException error) when (error.SqlState is PostgresErrorCodes.InsufficientPrivilege or PostgresErrorCodes.InvalidParameterValue) { return Sight.CannotSee; }
    }

    public async Task<string[]> WhatChangedAsync(OldTransaction old)
    {
        string[] now = ((string)(await ScalarAsync($"SELECT {SystemIdentifier} || '|' || {Timeline} || '|' || {Started}"))!).Split('|');
        // Old files that were put back have the same identifier and the same timeline. Only the start tells, and it changes with every restart too.
        return [.. new[] { now[0] != old.Server ? "system identifier" : "", now[1] != old.RestoreMark ? "timeline" : "", now[2] != old.Started ? "start" : "" }.Where(one => one != "")];
    }

    /// <summary>A copy receives the log in order. So once it has a new small commit, it has every commit before it. The message is only in the log, and
    /// nothing reads it. If the time runs out, the driver cancels the waiting, and the server warns. It has to wait in the same way as the commit of a load, which
    /// waits also if the database has "off".</summary>
    public async Task<bool> CopyHasItAsync()
    {
        await using var connection = await new PostgresTarget(server) { Timeout = 1 }.OpenAsync();
        await ScalarAsync(connection, WaitForTheDisk);
        if (await ScalarAsync(connection, "SELECT current_setting('synchronous_standby_names') = '' OR current_setting('synchronous_commit') = 'local'") is true) return true;
        bool warned = false;
        connection.Notice += (_, said) => warned |= said.Notice.InvariantSeverity == "WARNING";
        await using var transaction = await connection.BeginTransactionAsync();
        await ScalarAsync(connection, "SELECT pg_logical_emit_message(true, 'varia', '')::text");
        await transaction.CommitAsync();
        return !warned;
    }

    public async Task<int> CountAsync(string step) => Convert.ToInt32(await ScalarAsync("SELECT (SELECT count(*) FROM loaded WHERE step = @step) + (SELECT count(*) FROM triggered WHERE step = @step)", ("step", step)));

    public async Task<Marker> CloseMarkerAsync(string attempt)
    {
        await using var connection = await OpenAsync();
        await ScalarAsync(connection, "SET lock_timeout = 500");
        try
        {
            await ScalarAsync(connection, "INSERT INTO marker (attempt, what) VALUES (@attempt, 'closed')", ("attempt", attempt));
            return Marker.Closed;
        }
        catch (PostgresException error) when (error.SqlState == PostgresErrorCodes.UniqueViolation) { return Marker.AlreadyThere; }
        catch (PostgresException error) when (error.SqlState == PostgresErrorCodes.LockNotAvailable) { return Marker.Busy; }
    }

    /// <summary>A new login that may use the tables of the proof. AsksStatus: it may also ask how a transaction ended.</summary>
    public async Task<Server> LoginAsync(string name, string password, bool asksStatus)
    {
        await ScalarAsync($"""
            DO $$ BEGIN IF EXISTS (SELECT FROM pg_roles WHERE rolname = '{name}') THEN DROP OWNED BY {name}; DROP ROLE {name}; END IF; END $$;
            CREATE ROLE {name} LOGIN PASSWORD '{password}';
            GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public TO {name};
            GRANT CREATE ON SCHEMA public TO {name};
            {(asksStatus ? $"GRANT EXECUTE ON FUNCTION pg_xact_status(xid8) TO {name}" : "")}
            """);
        return server with { User = name, Password = password };
    }

    public async Task<(Server Sees, Server Blind)> SetUpAsync(string namesEnd = "")
    {
        await using (var connection = await OpenAsync(database: "postgres"))
        {
            await ScalarAsync(connection, $"DROP DATABASE IF EXISTS {server.Database} WITH (FORCE)");
            await ScalarAsync(connection, $"CREATE DATABASE {server.Database}");
        }
        // Every login may ask how a transaction ended. Only so that the proof also has a login that cannot, the right is taken away here.
        await ScalarAsync("""
            REVOKE EXECUTE ON FUNCTION pg_xact_status(xid8) FROM PUBLIC;
            CREATE EXTENSION dblink;
            CREATE TABLE loaded (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, step text NOT NULL, attempt text NOT NULL, n int NOT NULL, note text NOT NULL);
            CREATE INDEX ON loaded (step);
            CREATE TABLE triggered (step text NOT NULL, attempt text NOT NULL, n int NOT NULL, note text NOT NULL, PRIMARY KEY (step, attempt, n));
            CREATE TABLE side (note text NOT NULL, step text NOT NULL DEFAULT '', attempt text NOT NULL DEFAULT '', n int NOT NULL DEFAULT 0);
            CREATE TABLE marker (attempt text PRIMARY KEY, what text NOT NULL);
            CREATE TABLE quiet (id int NOT NULL);
            CREATE UNLOGGED TABLE unlogged (id int NOT NULL);
            """);
        await ScalarAsync("CREATE PROCEDURE commits() LANGUAGE plpgsql AS $$ BEGIN COMMIT; END $$");
        await ScalarAsync("CREATE PROCEDURE works() LANGUAGE plpgsql AS $$ BEGIN PERFORM 1; END $$");
        await ScalarAsync("CREATE PROCEDURE fails() LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no'; END $$");
        await ScalarAsync("CREATE FUNCTION commits_too() RETURNS int LANGUAGE plpgsql AS $$ BEGIN COMMIT; RETURN 1; END $$");
        // A connection of its own, back into the same database, with the rights of its owner. What it writes has nothing to do with the transaction of its caller.
        await ScalarAsync($"""
            CREATE FUNCTION elsewhere(step text, attempt text) RETURNS text LANGUAGE sql SECURITY DEFINER AS $$
              SELECT dblink_exec('host=/var/run/postgresql user=postgres dbname={server.Database}', format('INSERT INTO loaded (step, attempt, n, note) VALUES (%L, %L, 1, '''')', step, attempt)) $$
            """);
        // The same, without waiting for its end.
        await ScalarAsync($"""
            CREATE FUNCTION later(step text, attempt text) RETURNS int LANGUAGE sql SECURITY DEFINER AS $$
              SELECT dblink_connect('later', 'host=/var/run/postgresql user=postgres dbname={server.Database}');
              SELECT dblink_send_query('later', format('SELECT pg_sleep(3); INSERT INTO loaded (step, attempt, n, note) VALUES (%L, %L, 1, '''')', step, attempt)) $$
            """);
        await ScalarAsync("CREATE PROCEDURE fails_elsewhere(step text, attempt text) LANGUAGE plpgsql AS $$ BEGIN PERFORM elsewhere(step, attempt); RAISE EXCEPTION 'no'; END $$");
        await ScalarAsync("""
            CREATE FUNCTION does() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
              IF NEW.note = 'commit' THEN COMMIT;
              ELSIF NEW.note = 'rollback' THEN ROLLBACK;
              ELSIF NEW.note = 'execute' THEN EXECUTE 'COMMIT';
              ELSIF NEW.note = 'call' THEN CALL commits();
              ELSIF NEW.note = 'catch' THEN BEGIN CALL commits(); EXCEPTION WHEN OTHERS THEN NULL; END;
              ELSIF NEW.note = 'elsewhere' AND NEW.n = 0 THEN PERFORM elsewhere(NEW.step, NEW.attempt);
              END IF;
              RETURN NEW;
            END $$;
            CREATE TRIGGER does BEFORE INSERT ON triggered FOR EACH ROW EXECUTE FUNCTION does();
            CREATE TRIGGER does AFTER INSERT ON side FOR EACH ROW EXECUTE FUNCTION does();
            CREATE FUNCTION refuses() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'too late'; END $$;
            CREATE CONSTRAINT TRIGGER refuses AFTER INSERT ON side DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.note = 'deferred') EXECUTE FUNCTION refuses();
            """);
        string password = Convert.ToHexString(RandomNumberGenerator.GetBytes(16));
        var logins = (await LoginAsync("sees", password, true), await LoginAsync("blind", password, false));
        await ScalarAsync("""
            DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'acting') THEN CREATE ROLE acting; END IF; END $$;
            GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA public TO acting;
            GRANT EXECUTE ON FUNCTION pg_xact_status(xid8) TO acting;
            GRANT acting TO sees;
            """);
        return logins;
    }

    public async Task<Dictionary<string, int>> TruthAsync(string? step)
    {
        await using var connection = await OpenAsync();
        var waited = Stopwatch.StartNew();
        while (step is not null && (long)(await ScalarAsync(connection, "SELECT count(*) FROM pg_stat_activity WHERE application_name = @step", ("step", step)))! > 0)
        {
            if (waited.Elapsed.TotalSeconds > 60) throw new TimeoutException("A connection of the step is still there after a minute.");
            await Task.Delay(20);
        }
        var rows = new Dictionary<string, int>();
        await using var command = new NpgsqlCommand("SELECT attempt, count(*)::int FROM (SELECT step, attempt FROM loaded UNION ALL SELECT step, attempt FROM triggered) AS every WHERE step = @step OR @step IS NULL GROUP BY attempt", connection);
        command.Parameters.Add(new NpgsqlParameter("step", NpgsqlDbType.Text) { Value = step ?? (object)DBNull.Value });
        await using var reader = await command.ExecuteReaderAsync();
        while (await reader.ReadAsync()) rows[reader.GetString(0)] = reader.GetInt32(1);
        return rows;
    }

    private sealed class Load(NpgsqlConnection connection, NpgsqlTransaction transaction, string step, string attempt, string number, string own, string waits, string savepoint) : ILoad
    {
        /// <summary>A delete does not see the rows of another attempt that has not committed yet, and does not wait for it. The lock goes away with the
        /// transaction, and is a statement of its own, so that the delete sees what the other one committed.</summary>
        public async Task ClearAsync(bool alone)
        {
            if (alone) await ScalarAsync(connection, "SELECT pg_advisory_xact_lock(hashtextextended(@step, 0))", ("step", step));
            await ScalarAsync(connection, "DELETE FROM loaded WHERE step = @step", ("step", step));
        }

        public async Task AddRowsAsync(int from, int count, string? trigger = null, bool badRow = false)
        {
            await using var copy = await connection.BeginBinaryImportAsync($"COPY {(trigger is null ? "loaded" : "triggered")} (step, attempt, n, note) FROM STDIN (FORMAT BINARY)");
            for (int n = from; n < from + count; n++)
            {
                await copy.StartRowAsync();
                await copy.WriteAsync(step, NpgsqlDbType.Text);
                await copy.WriteAsync(attempt, NpgsqlDbType.Text);
                await copy.WriteAsync(badRow ? 0 : n, NpgsqlDbType.Integer);
                await copy.WriteAsync(trigger ?? new string('x', 100), NpgsqlDbType.Text);
            }
            await copy.CompleteAsync();
        }

        public Task MarkAsync() => ScalarAsync(connection, "INSERT INTO marker (attempt, what) VALUES (@attempt, 'loaded')", ("attempt", attempt));

        public async Task<(string? Error, bool EndedIt)> RunAsync(string sql, bool withValue)
        {
            try
            {
                await ScalarAsync(connection, sql, withValue ? [("step", step), ("attempt", attempt)] : []);
                return (null, false);
            }
            catch (PostgresException error) when (Lives(error)) { return ($"error {error.SqlState}", false); }
        }

        /// <summary>A trigger cannot end the transaction, so there is nothing to look for.</summary>
        public Task<string?> WhyAskFirstAsync(string? trigger, bool replaces, string? sql) => Task.FromResult<string?>(null);

        /// <summary>After an error the way back to Rune's savepoint is open only inside Rune's own transaction. If it is closed, the SQL had ended that one, and nobody
        /// knows what it did afterwards.</summary>
        public async Task<bool?> WasCommittedAsync()
        {
            try
            {
                bool open = (await LookInsideAsync()).StillOpen;
                if (open) await transaction.RollbackAsync();
                return !open;
            }
            catch (PostgresException error) when (Lives(error)) { return true; }
            catch (Exception error) when (error is NpgsqlException or InvalidOperationException or IOException) { return null; }
        }

        public async Task<Inside> LookInsideAsync()
        {
            try { return await ReadInsideAsync(); }
            catch (PostgresException error) when (error.SqlState == PostgresErrorCodes.InFailedSqlTransaction) { }
            try { await ScalarAsync(connection, $"ROLLBACK TO SAVEPOINT {savepoint}"); }
            catch (PostgresException error) when (Lives(error)) { await ScalarAsync(connection, "ROLLBACK"); }
            return await ReadInsideAsync() with { Failed = true };
        }

        private async Task<Inside> ReadInsideAsync()
        {
            // SQL of your own may have changed the setting, also to one that waits for this server and not for its copy. So it becomes what it was at the beginning. This is the last statement before the commit, and it comes before permission, so that no
            // request stands between the note and the commit.
            await using var command = new NpgsqlCommand($"SELECT set_config('synchronous_commit', '{waits}', false); SELECT coalesce(pg_current_xact_id_if_assigned()::text, ''), {SystemIdentifier}, {Started}, {Timeline}", connection);
            await using var row = await command.ExecuteReaderAsync();
            await row.NextResultAsync();
            await row.ReadAsync();
            // There is no transaction inside a transaction: a second BEGIN is only a warning.
            return new Inside(new OldTransaction(number, row.GetString(1), row.GetString(2), row.GetString(3), own), row.GetString(0) == number, 0);
        }

        /// <summary>An ERROR ends the transaction and not the connection. FATAL and PANIC end the connection, and can come after a commit.</summary>
        private static bool Lives(PostgresException error) => error.InvariantSeverity == "ERROR";

        private string? _notLikeAsked;

        public async Task<(Outcome, string?)> CommitAsync()
        {
            // If something ends the waiting for the copy, the commit succeeds all the same, and only a warning tells.
            connection.Notice += (_, said) => { if (said.Notice.InvariantSeverity == "WARNING") _notLikeAsked = $"warning {said.Notice.SqlState}: {said.Notice.MessageText}, {said.Notice.Detail}"; };
            try
            {
                await transaction.CommitAsync();
                return (Outcome.Committed, _notLikeAsked);
            }
            catch (PostgresException error) when (Lives(error)) { return (Outcome.Failed, $"error {error.SqlState}"); }
            catch (PostgresException error) { return (Outcome.NoAnswer, $"error {error.SqlState}, {error.InvariantSeverity}"); }
            catch (Exception error) when (error is NpgsqlException or InvalidOperationException or IOException or TimeoutException) { return (Outcome.NoAnswer, error.GetType().Name); }
        }

        // Closing the connection rolls back what was not committed.
        public ValueTask DisposeAsync() => connection.DisposeAsync();
    }
}
