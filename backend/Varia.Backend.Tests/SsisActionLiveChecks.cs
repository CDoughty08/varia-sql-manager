using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using Varia.Backend.Ssis;

namespace Varia.Backend.Tests;

/// <summary>Live checks of PR S-A, ssis.execute's Stop Operation, against the fake SSIS catalog (VARIA_TEST_SQL_SCRATCH=1), which
/// the backend reaches through its internal SsisOptions.CatalogDatabase: a running execution stops (Stopping, with the catalog's
/// own stop operation), a second stop and an ended operation answer ALREADY_FINAL without asking the catalog, a missing one
/// NOT_FOUND, another type NOT_SUPPORTED, a created one NOT_RUNNING after the catalog refuses it, an operation that ends between
/// the preflight and the stop ALREADY_FINAL; the write runs on its own unpooled " - Integration Services Actions" session at
/// READ COMMITTED without a lock timeout, and Stop ends it waiting on a lock with the step cancelled and nothing changed; the
/// preflight answers TIMEOUT within its budget and BLOCKED after its 10 s lock timeout; a SQL Server login is refused before
/// anything runs (and by the catalog's 27123 past the seam), one without EXECUTE gets PERMISSION_DENIED; and a missing catalog
/// answers CATALOG_MISSING. On CI's SQL Server authentication the internal SsisOptions.IgnoreSqlAuthentication lets the rest
/// run. Nothing here claims real SSIS behaviour: no package runs.</summary>
internal static class SsisActionLiveChecks
{
    private static string Literal(string value) => "N'" + value.Replace("'", "''", StringComparison.Ordinal) + "'";
    private static string Bracket(string name) => "[" + name.Replace("]", "]]", StringComparison.Ordinal) + "]";
    private static string Dump(object? value) => JsonSerializer.Serialize(value, new JsonSerializerOptions(JsonSerializerDefaults.Web));
    private const string Folder = "VariaActions] '--";

    public static async Task RunAsync(Action<bool, string> check, SqlService service, ConnectionInfo info, Func<string, ConnectOptions> live, JsonSerializerOptions json,
        ScratchDatabase scratch, string db, Func<string, string, string?, Task<SqlRun>> sql, Func<string, Task<object>> close)
    {
        async Task<SqlRun> Exec(string text, string? session = null)
        {
            var result = await sql(text, db, session);
            if (result.Status != "completed") throw new InvalidOperationException("SSIS action fixture step failed: " + result.Error);
            return result;
        }
        var options = service.Ssis.Options;
        var sqlAuth = ((ISsisHost)service).Authentication(info.Id) == "sql";
        try
        {
            options.CatalogDatabase = db;
            options.IgnoreLinuxHost = true;
            // Locking READ COMMITTED, so the preflight waits on a writer's row (the describe checks leave it so; this makes it certain).
            service.ClearPoolsFor(info.Id, db);
            var rcsi = await sql("ALTER DATABASE " + Bracket(db) + " SET READ_COMMITTED_SNAPSHOT OFF WITH ROLLBACK IMMEDIATE;", "master", null);
            if (rcsi.Status != "completed") throw new InvalidOperationException("RCSI could not be turned off on the fake catalog: " + rcsi.Error);
            await Exec("EXEC [catalog].[varia_fake_seed] " + Literal(Folder) + ", N'Project', N'Package.dtsx';");
            if (sqlAuth)
            {
                // This run's own login is a SQL Server login: refused before anything runs, then the seam lets the rest reach the fake.
                var refused = await StopAsync(service, info.Id, 1);
                check(refused is { Steps: [], Error: { Code: "WINDOWS_AUTH_REQUIRED", Retryable: false } }, "a SQL Server login's Stop Operation on a box server is refused before it connects: " + Dump(refused));
                options.IgnoreSqlAuthentication = true;
            }
            await StopsAsync(check, service, info, db, Exec, sql, close);
            await LaunchAsync(check, service, info, Exec);
            await ReferencesAsync(check, service, info, Exec);
            await CatalogWritesAsync(check, service, info, Exec);
            await LockedAsync(check, service, info, db, Exec, sql, close);
            await SsisConfigureLiveChecks.RunAsync(check, service, info, db, (text, session) => Exec(text, session));
            await LoginsAsync(check, service, live, json, scratch, db, sqlAuth, Exec);
            await MissingAsync(check, service, info, db);
            var left = await Exec("SELECT COUNT(*) FROM sys.dm_exec_sessions AS s WHERE s.program_name LIKE N'% - Integration Services Actions' AND s.database_id = DB_ID(" + Literal(db) + ");");
            check(left.Scalar == "0", "no Integration Services Actions session is left in the catalog's database: each write's connection closes with it (" + left.Scalar + ")");
        }
        finally
        {
            options.CatalogDatabase = SsisCatalog.Current.CatalogDatabase;
            options.IgnoreLinuxHost = false;
            options.IgnoreSqlAuthentication = false;
            options.BeforeWrite = null;
            options.PreflightBudget = new SsisOptions().PreflightBudget;
            service.Ssis.Forget(info.Id);
            service.ClearPoolsFor(info.Id, db);
        }
    }

    private static Task<SsisExecuteResult> StopAsync(SqlService service, string connectionId, long operationId, CancellationToken token = default, string? requestId = null) =>
        service.SsisActions.ExecuteAsync(new(connectionId, requestId ?? Guid.NewGuid().ToString(), new SsisActionDto("stopOperation", operationId)), token);

    private static Task<SsisExecuteResult> ReferenceAsync(SqlService service, string connectionId, SsisActionDto action) =>
        service.SsisActions.ExecuteAsync(new(connectionId, Guid.NewGuid().ToString(), action), CancellationToken.None);

    /// <summary>Add Reference and Remove Reference against the fake's stubs, which mirror the real procedures' checks and errors.</summary>
    private static async Task ReferencesAsync(Action<bool, string> check, SqlService service, ConnectionInfo info, Func<string, string?, Task<SqlRun>> exec)
    {
        const string environment = "Dev] '--";
        await exec("INSERT [catalog].[environments] ([name], [folder_id], [description], [created_by_sid], [created_by_name], [created_time]) SELECT " + Literal(environment)
            + ", f.[folder_id], NULL, SUSER_SID(), SUSER_SNAME(), SYSDATETIMEOFFSET() FROM [catalog].[folders] AS f WHERE f.[name] = " + Literal(Folder) + ";", null);
        SsisActionDto Add(string type, string name = environment) => new("addReference", Folder: Folder, Project: "Project", Type: type, EnvironmentFolder: Folder, Environment: name);
        var relative = await ReferenceAsync(service, info.Id, Add("R"));
        var absolute = await ReferenceAsync(service, info.Id, Add("A"));
        var rows = (await exec("SELECT STRING_AGG(CONCAT(r.[reference_type], ':', ISNULL(r.[environment_folder_name], N'(null)'), ':', r.[environment_name]), N'|') WITHIN GROUP (ORDER BY r.[reference_id])"
            + " FROM [catalog].[environment_references] AS r WHERE r.[environment_name] = " + Literal(environment) + ";", null)).Scalar;
        check(relative is { Error: null, Steps: [{ Status: "done", Title: "Add the environment reference" }] } && absolute is { Error: null } && rows == "R:(null):" + environment + "|A:" + Folder + ":" + environment,
            "Add Reference adds a relative reference with no folder (the catalog looks in the project's own) and an absolute one naming it: " + Dump(relative) + Dump(absolute) + " " + rows);
        var twice = await ReferenceAsync(service, info.Id, Add("R"));
        var missing = await ReferenceAsync(service, info.Id, Add("A", "Missing"));
        check(twice is { Steps: [], Error: { Code: "ALREADY_REFERENCED", Retryable: false } } && missing is { Steps: [], Error: { Code: "NOT_FOUND", Retryable: false } },
            "Add Reference refuses a reference the project holds (ALREADY_REFERENCED) and an environment that does not exist (NOT_FOUND) from its preflight: " + Dump(twice) + Dump(missing));
        var id = long.Parse((await exec("SELECT MIN([reference_id]) FROM [catalog].[environment_references] WHERE [environment_name] = " + Literal(environment) + ";", null)).Scalar!, CultureInfo.InvariantCulture);
        SsisActionDto Remove(long referenceId) => new("removeReference", Folder: Folder, Project: "Project", ReferenceId: referenceId);
        var removed = await ReferenceAsync(service, info.Id, Remove(id));
        var gone = await ReferenceAsync(service, info.Id, Remove(id));
        var left = (await exec("SELECT COUNT(*) FROM [catalog].[environment_references] WHERE [environment_name] = " + Literal(environment) + ";", null)).Scalar;
        check(removed is { Error: null, Steps: [{ Status: "done", Title: "Remove the environment reference" }] } && gone is { Steps: [], Error: { Code: "NOT_FOUND" } } && left == "1",
            "Remove Reference removes the reference, and a second Remove answers NOT_FOUND: " + Dump(removed) + Dump(gone) + " " + left);
        await exec("DELETE FROM [catalog].[environment_references] WHERE [environment_name] = " + Literal(environment) + "; DELETE FROM [catalog].[environments] WHERE [name] = " + Literal(environment) + ";", null);
    }

    /// <summary>Folder/Environment/Variable/Clone/Parameter Binding writes against the fake catalog stubs, exercising real SSISDB error numbers
    /// (27157 duplicate environment, 27173 duplicate variable, 27183 missing variable, 27104 missing folder, 27176 missing parameter).</summary>
    private static async Task CatalogWritesAsync(Action<bool, string> check, SqlService service, ConnectionInfo info, Func<string, string?, Task<SqlRun>> exec)
    {
        const string env = "CatalogWriteEnv";
        const string cloneEnv = "CatalogWriteClone";
        Task<SsisExecuteResult> Run(SsisActionDto action) => service.SsisActions.ExecuteAsync(new(info.Id, Guid.NewGuid().ToString(), action), CancellationToken.None);

        // 1. Create environment, then duplicate environment -> ALREADY_EXISTS (27157).
        var created = await Run(new("createEnvironment", Folder: Folder, Environment: env, Description: "Initial"));
        var dupEnv = await Run(new("createEnvironment", Folder: Folder, Environment: env));
        check(created is { Error: null, Steps: [{ Status: "done" }] }
            && dupEnv is { Error: { Code: "ALREADY_EXISTS", Retryable: false } }
            && dupEnv.Error.Message.Contains(env, StringComparison.Ordinal)
            && dupEnv.Error.Message.Contains(Folder, StringComparison.Ordinal),
            "createEnvironment succeeds and a duplicate raises 27157 -> ALREADY_EXISTS naming environment and folder: " + Dump(dupEnv));

        // 2. Create environment in a missing folder -> NOT_FOUND (27104).
        var missingFolder = await Run(new("createEnvironment", Folder: "NoSuchFolder_QOL21", Environment: env));
        check(missingFolder is { Error: { Code: "NOT_FOUND", Retryable: false } }
            && missingFolder.Error.Message.Contains("Folder", StringComparison.Ordinal)
            && missingFolder.Error.Message.Contains("NoSuchFolder_QOL21", StringComparison.Ordinal),
            "createEnvironment in missing folder raises 27104 -> NOT_FOUND worded as a folder: " + Dump(missingFolder));

        // 3. Create environment variable, then duplicate variable -> ALREADY_EXISTS (27173).
        var createdVar = await Run(new("createEnvironmentVariable", Folder: Folder, Environment: env, VariableName: "Port", DataType: "Int32", Sensitive: false, Value: "1433", Description: "SQL port"));
        var dupVar = await Run(new("createEnvironmentVariable", Folder: Folder, Environment: env, VariableName: "Port", DataType: "Int32", Sensitive: false, Value: "1434"));
        check(createdVar is { Error: null, Steps: [{ Status: "done" }] }
            && dupVar is { Error: { Code: "ALREADY_EXISTS", Retryable: false } }
            && dupVar.Error.Message.Contains("Port", StringComparison.Ordinal)
            && dupVar.Error.Message.Contains(env, StringComparison.Ordinal),
            "createEnvironmentVariable succeeds and a duplicate raises 27173 -> ALREADY_EXISTS naming variable and environment: " + Dump(dupVar));

        // 4. Delete variable twice -> second raises 27183 -> NOT_FOUND worded as a variable (not a folder).
        var deletedVar = await Run(new("deleteEnvironmentVariable", Folder: Folder, Environment: env, VariableName: "Port"));
        var missingVar = await Run(new("deleteEnvironmentVariable", Folder: Folder, Environment: env, VariableName: "Port"));
        check(deletedVar is { Error: null, Steps: [{ Status: "done" }] }
            && missingVar is { Error: { Code: "NOT_FOUND", Retryable: false } }
            && missingVar.Error.Message.Contains("Variable", StringComparison.Ordinal)
            && missingVar.Error.Message.Contains("Port", StringComparison.Ordinal)
            && !missingVar.Error.Message.Contains("Folder", StringComparison.Ordinal),
            "deleteEnvironmentVariable on missing variable raises 27183 -> NOT_FOUND worded as a variable: " + Dump(missingVar));

        // 5. Set/clear missing parameter -> raises 27176 -> NOT_FOUND worded as a parameter.
        var missingParam = await Run(new("setObjectParameterValue", ObjectType: 20, Folder: Folder, Project: "Project", ParameterName: "MissingParam", DataType: "String", ValueType: "V", Value: "x"));
        check(missingParam is { Error: { Code: "NOT_FOUND", Retryable: false } }
            && missingParam.Error.Message.Contains("Parameter", StringComparison.Ordinal)
            && missingParam.Error.Message.Contains("MissingParam", StringComparison.Ordinal)
            && !missingParam.Error.Message.Contains("Variable", StringComparison.Ordinal),
            "setObjectParameterValue on missing parameter raises 27176 -> NOT_FOUND worded as a parameter: " + Dump(missingParam));

        // 6. Clone environment + cleanup via deleteEnvironment.
        var cloned = await Run(new("cloneEnvironment", TargetFolder: Folder, TargetEnvironment: cloneEnv, Description: "Cloned", Variables: [new("V1", "Int32", false, "42"), new("Secret1", "String", true, "top-secret")]));
        var cleanedClone = await Run(new("deleteEnvironment", Folder: Folder, Environment: cloneEnv));
        var cleanedOrig = await Run(new("deleteEnvironment", Folder: Folder, Environment: env));
        check(cloned is { Error: null } && cloned.Steps.Count == 3 && cloned.Steps.All(s => s.Status == "done")
            && cleanedClone is { Error: null } && cleanedOrig is { Error: null },
            "cloneEnvironment creates target environment + variables step by step and deleteEnvironment cleans up: " + Dump(cloned));
        _ = exec;
    }

    private static async Task LaunchAsync(Action<bool, string> check, SqlService service, ConnectionInfo info, Func<string, string?, Task<SqlRun>> exec)
    {
        Task<SsisExecuteResult> Run(string package) => service.SsisActions.ExecuteAsync(new(info.Id, Guid.NewGuid().ToString(),
            new("executePackage", Folder: Folder, Project: "Project", Package: package, Use32bit: false, Parameters: [], PropertyOverrides: [])), CancellationToken.None);
        var refused = await Run("Missing.dtsx");
        var started = await Run("Package.dtsx");
        check(refused is { StartDisposition: SsisStartDisposition.NotStarted, Error.Code: "NOT_FOUND", ExecutionId: null, Steps: [] }
            && started is { StartDisposition: SsisStartDisposition.Started, Error: null, Steps.Count: 2 }
            && started.ExecutionId is long id && await StatusAsync(exec, id) == "2 2",
            "Execute Package returns a preflight refusal or the exact id acknowledged by start_execution without overrides: " + Dump(started));
    }

    private static async Task<long> ExecutionAsync(Func<string, string?, Task<SqlRun>> exec, bool start)
    {
        var id = long.Parse((await exec("DECLARE @id bigint; EXEC [catalog].[create_execution] @folder_name = " + Literal(Folder) + ", @project_name = N'Project', @package_name = N'Package.dtsx', "
            + "@execution_id = @id OUTPUT; SELECT @id;", null)).Scalar!, CultureInfo.InvariantCulture);
        if (start) await exec("EXEC [catalog].[start_execution] @execution_id = " + id + ";", null);
        return id;
    }

    private static async Task<string?> StatusAsync(Func<string, string?, Task<SqlRun>> exec, long id) =>
        (await exec("SELECT CONCAT(o.status, ' ', e.status) FROM [catalog].[operations] AS o JOIN [catalog].[executions] AS e ON e.execution_id = o.operation_id WHERE o.operation_id = " + id + ";", null)).Scalar;

    /// <summary>The catalog's own stop operations (202), with one status or in all.</summary>
    private static async Task<long> StopOperationsAsync(Func<string, string?, Task<SqlRun>> exec, string? status) =>
        long.Parse((await exec("SELECT COUNT(*) FROM [catalog].[operations] WHERE operation_type = 202" + (status is null ? "" : " AND status = " + status) + ";", null)).Scalar!, CultureInfo.InvariantCulture);

    /// <summary>The statement Stop Operation's preflight waits in: OperationPreflight's SELECT, after its SET LOCK_TIMEOUT.</summary>
    private static string PreflightSelect => SsisSql.OperationPreflight[(SsisSql.OperationPreflight.IndexOf('\n', StringComparison.Ordinal) + 1)..].TrimEnd(';');

    /// <summary>The write's server session once its preflight waits on the holder's lock, or null if it is never seen so (30 s).
    /// Being blocked is not enough: the step after the preflight waits on the holder too, and a session ended there has already
    /// passed the preflight. Only the preflight's own SELECT, at its lock timeout, waiting for a shared lock the holder's session
    /// holds, with most of that timeout left, is still in the preflight when the KILL lands.</summary>
    private static async Task<string?> BlockedSessionAsync(SqlService service, string requestId, Task request, Func<string, string?, Task<SqlRun>> exec, string holder)
    {
        var lockTimeout = SsisCatalog.Current.Limit("preflightLockTimeoutMs");
        var watch = Stopwatch.StartNew();
        while (watch.ElapsedMilliseconds < 30_000 && !request.IsCompleted)
        {
            if (service.SsisActions.SessionOf(requestId) is { } session
                && (await exec("SELECT r.blocking_session_id, r.lock_timeout, r.wait_type, r.wait_time, SUBSTRING(t.text, r.statement_start_offset / 2 + 1, "
                    + "(CASE r.statement_end_offset WHEN -1 THEN DATALENGTH(t.text) ELSE r.statement_end_offset END - r.statement_start_offset) / 2 + 1) "
                    + "FROM sys.dm_exec_requests AS r CROSS APPLY sys.dm_exec_sql_text(r.sql_handle) AS t WHERE r.session_id = " + session + ";", null)).Sets[0].FirstOrDefault() is
                    [var blocker, var timeout, "LCK_M_S", var waited, var statement]
                && blocker == holder && timeout == lockTimeout.ToString(CultureInfo.InvariantCulture)
                && long.Parse(waited!, CultureInfo.InvariantCulture) < lockTimeout / 2
                && statement?.TrimEnd(';', ' ', '\r', '\n') == PreflightSelect)
                return session.ToString(CultureInfo.InvariantCulture);
            await Task.Delay(50);
        }
        return null;
    }

    private static async Task StopsAsync(Action<bool, string> check, SqlService service, ConnectionInfo info, string db, Func<string, string?, Task<SqlRun>> exec,
        Func<string, string, string?, Task<SqlRun>> sql, Func<string, Task<object>> close)
    {
        // A running execution stops: the catalog records its own stop operation (202, Succeeded), and the execution is Stopping
        // until the package ends.
        var running = await ExecutionAsync(exec, start: true);
        Task<SsisExecuteResult> GuardedStop(string package) => service.SsisActions.ExecuteAsync(new(info.Id, Guid.NewGuid().ToString(),
            new SsisActionDto("stopOperation", running, ExpectedExecution: new(Folder, "Project", package))), CancellationToken.None);
        var mismatched = await GuardedStop("package.dtsx");
        check(mismatched is { Steps: [], Error.Code: "NOT_FOUND" }
            && mismatched.Error.Message.Contains("no longer the execution you selected", StringComparison.Ordinal)
            && await StatusAsync(exec, running) == "2 2",
            "a different package name cannot stop this execution, even on a case-insensitive server");
        var stopped = await GuardedStop("Package.dtsx");
        var stop = (await exec("SELECT TOP (1) CONCAT(operation_id, ' ', status, ' ', object_id) FROM [catalog].[operations] WHERE operation_type = 202 ORDER BY operation_id DESC;", null)).Scalar!.Split(' ');
        check(stopped is { Error: null, Steps: [{ Status: "done", Title: "Stop the operation" }] } && await StatusAsync(exec, running) == "8 8" && stop[1] == "7" && stop[2].Length > 0,
            "Stop Operation stops a running execution: one step done, the execution Stopping (8), and the catalog's own stop operation Succeeded: " + Dump(stopped));

        // A second stop, and a stop of an ended operation, are answered from the preflight: the catalog records no failed stop.
        var failed = await StopOperationsAsync(exec, "4");
        var again = await StopAsync(service, info.Id, running);
        await exec("EXEC [catalog].[varia_fake_finish] " + running + ", 3;", null);
        var ended = await StopAsync(service, info.Id, running);
        check(again is { Steps: [], Error: { Code: "ALREADY_FINAL", Retryable: false } } && again.Error.Message == "Operation " + running + " is already stopping."
            && ended is { Steps: [], Error: { Code: "ALREADY_FINAL" } } && ended.Error.Message == "Operation " + running + " has already ended (Canceled)." && await StopOperationsAsync(exec, "4") == failed,
            "a second Stop Operation, and one on an ended execution, answer ALREADY_FINAL from the preflight, so the catalog records no failed stop: " + Dump(again) + Dump(ended));

        // An operation that does not exist, and one that is not an execution or validation (the stop operation itself).
        var missing = await StopAsync(service, info.Id, long.Parse(stop[0], CultureInfo.InvariantCulture) + 1_000_000);
        var other = await StopAsync(service, info.Id, long.Parse(stop[0], CultureInfo.InvariantCulture));
        check(missing is { Steps: [], Error: { Code: "NOT_FOUND", Retryable: false } } && other is { Steps: [], Error: { Code: "NOT_SUPPORTED" } } && other.Error.Message.Contains("Stop operation (202)", StringComparison.Ordinal),
            "Stop Operation on an operation that does not exist answers NOT_FOUND, and on one that is not an execution or validation NOT_SUPPORTED: " + Dump(missing) + Dump(other));

        // A created execution nobody started never runs: the preflight answers NOT_STARTED, which no retry helps, without asking the
        // catalog, which would record a failed stop for every attempt.
        var created = await ExecutionAsync(exec, start: false);
        var early = await StopAsync(service, info.Id, created);
        var twice = await StopAsync(service, info.Id, created);
        check(early is { Steps: [], Error: { Code: "NOT_STARTED", Retryable: false } } && early.Error.Message == "Operation " + created + " was created but has not been started, so there is nothing to stop."
            && twice is { Steps: [], Error.Code: "NOT_STARTED" } && await StopOperationsAsync(exec, "4") == failed && await StatusAsync(exec, created) == "1 1",
            "Stop Operation on a created execution nobody started answers NOT_STARTED (not retryable) from the preflight, and the catalog records no failed stop: " + Dump(early));

        // An execution that ends between the preflight and the stop: the catalog refuses (27124), and a second look says it ended.
        var racing = await ExecutionAsync(exec, start: true);
        var options = service.Ssis.Options;
        options.BeforeWrite = async _ => await exec("EXEC [catalog].[varia_fake_finish] " + racing + ", 7;", null);
        SsisExecuteResult raced;
        try { raced = await StopAsync(service, info.Id, racing); }
        finally { options.BeforeWrite = null; }
        check(raced is { Steps: [{ Status: "failed" }], Error: { Code: "ALREADY_FINAL" } } && raced.Error.Message == "Operation " + racing + " has already ended (Succeeded)." && await StatusAsync(exec, racing) == "7 7",
            "an execution that ends between the preflight and the stop answers ALREADY_FINAL after the catalog refuses: " + Dump(raced));

        // The same refusal, when the second look fails (here its connection is lost): the catalog's refusal stands, and the step
        // stays failed rather than the outcome being called unknown.
        var unread = await ExecutionAsync(exec, start: true);
        var requestId = Guid.NewGuid().ToString();
        options.BeforeWrite = async _ => await exec("EXEC [catalog].[varia_fake_finish] " + unread + ", 7;", null);
        options.BeforeReread = async _ => await exec("KILL " + service.SsisActions.SessionOf(requestId) + ";", null);
        SsisExecuteResult refusedUnread;
        try { refusedUnread = await StopAsync(service, info.Id, unread, requestId: requestId); }
        finally
        {
            options.BeforeWrite = null;
            options.BeforeReread = null;
        }
        check(refusedUnread is { Steps: [{ Status: "failed" }], Error: { Code: "SQL_ERROR" } } && refusedUnread.Error.Message.StartsWith("Msg 27124: ", StringComparison.Ordinal)
            && refusedUnread.Steps[0].Message == refusedUnread.Error.Message && await StatusAsync(exec, unread) == "7 7",
            "when the second look after the catalog's refusal fails, the reply keeps the refusal and the step failed: " + Dump(refusedUnread));
    }

    /// <summary>The write's own session, waiting on another session's lock: unpooled, named " - Integration Services Actions", in
    /// the catalog's database, READ COMMITTED with no lock timeout; Stop ends it, its step cancelled and nothing changed. The
    /// preflight, behind a lock on the operation's row, answers TIMEOUT within its budget and BLOCKED after its lock timeout.</summary>
    private static async Task LockedAsync(Action<bool, string> check, SqlService service, ConnectionInfo info, string db, Func<string, string?, Task<SqlRun>> exec,
        Func<string, string, string?, Task<SqlRun>> sql, Func<string, Task<object>> close)
    {
        var options = service.Ssis.Options;
        var target = await ExecutionAsync(exec, start: true);
        // A writer's uncommitted change to the row, rolled back after `run` (which gets the holder's server session). Not an XLOCK
        // taken by a SELECT: a READ COMMITTED reader skips the row lock on a page whose last change is older than the database's
        // oldest active transaction, so whether that lock held the preflight depended on what else began in the database.
        async Task<T> Holding<T>(string table, string key, Func<string, Task<T>> run)
        {
            var holder = Guid.NewGuid().ToString();
            var held = (await exec("BEGIN TRANSACTION; UPDATE [catalog].[" + table + "] SET [stopped_by_name] = N'Varia lock holder' WHERE " + key + " = " + target + ";\n"
                + "SELECT CONCAT(@@ROWCOUNT, ' ', @@SPID);", holder)).Scalar!.Split(' ');
            if (held[0] != "1") throw new InvalidOperationException("The lock holder changed " + held[0] + " rows of " + table + ".");
            try { return await run(held[1]); }
            finally
            {
                await sql("IF @@TRANCOUNT > 0 ROLLBACK;", db, holder);
                await close(holder);
            }
        }

        // Even with RCSI off the verifier must wait on an uncommitted change. A dirty overview would return the holder's name.
        var budget = options.Budget;
        try
        {
            options.Budget = TimeSpan.FromMilliseconds(750);
            var verification = await Holding("executions", "execution_id", _ =>
                service.Ssis.ExecutionAsync(new(info.Id, Guid.NewGuid().ToString(), target, VerifyStart: true), CancellationToken.None));
            check(verification is { Error.Code: "TIMEOUT" or "BLOCKED", Verification: null, Model: null },
                "an uncommitted execution update cannot confirm a start: " + Dump(verification));
        }
        finally { options.Budget = budget; }

        // The stop's UPDATE of the execution waits on the held row, without a lock timeout, until Stop. The catalog has already
        // committed its own Stop operation (202, Running) by then, and a cancelled statement never reaches the procedure's error
        // path: that row stays Running, and the reply says so.
        var running = await StopOperationsAsync(exec, "2");
        var watch = Stopwatch.StartNew();
        var (stopped, facts, stoppedMs) = await Holding("executions", "execution_id", async _ =>
        {
            using var stop = new CancellationTokenSource();
            var requestId = Guid.NewGuid().ToString();
            var request = StopAsync(service, info.Id, target, stop.Token, requestId);
            string?[]? row = null;
            while (row is null && watch.ElapsedMilliseconds < 30_000 && !request.IsCompleted)
            {
                if (service.SsisActions.SessionOf(requestId) is { } session)
                {
                    var found = await exec("SELECT r.lock_timeout, r.transaction_isolation_level, s.program_name, CASE WHEN s.database_id = DB_ID(" + Literal(db) + ") THEN 1 ELSE 0 END, r.wait_type "
                        + "FROM sys.dm_exec_requests AS r JOIN sys.dm_exec_sessions AS s ON s.session_id = r.session_id WHERE r.session_id = " + session + " AND r.blocking_session_id <> 0;", null);
                    row = found.Sets[0].FirstOrDefault();
                }
                if (row is null) await Task.Delay(50);
            }
            var stopping = Stopwatch.StartNew();
            stop.Cancel();
            var result = await request;
            return (result, row, stoppedMs: stopping.ElapsedMilliseconds);
        });
        // The cancelled statement's transaction ends with its connection, which closes with the request.
        var settled = Stopwatch.StartNew();
        string? status;
        while ((status = await StatusAsync(exec, target)) != "2 2" && settled.ElapsedMilliseconds < 10_000) await Task.Delay(100);
        check(facts is [var timeout, "2", var program, "1", _] && timeout == "-1" && program?.EndsWith(" - Integration Services Actions", StringComparison.Ordinal) == true,
            "a write runs on its own session in the catalog's database, named \" - Integration Services Actions\", at READ COMMITTED, and waits for a lock without a lock timeout, as SSMS does: "
            + (facts is null ? "never seen blocked" : string.Join(", ", facts)));
        // An answer at all proves Stop ended it within the grace: past it, the request throws instead of answering.
        var orphans = await StopOperationsAsync(exec, "2") - running;
        check(stopped is { Steps: [{ Status: "cancelled", Title: "Stop the operation" }], Error: { Code: "CANCELLED", Retryable: true } }
            && stopped.Error.Message == "The action was stopped at \"Stop the operation\"; SQL Server cancelled that statement." + SsisActionService.StoppedStopNote
            && status == "2 2" && service.SsisActions.RunningCount == 0 && orphans == 1,
            "Stop ends a write waiting on a lock within its grace, with its step cancelled, the operation left as it was, and the catalog's own Stop operation left Running, "
            + "which the reply says (" + stoppedMs + " ms, status " + status + ", " + orphans + " left Running): " + Dump(stopped));

        // The preflight reads the operation's row behind a writer: within a 1 s budget it answers TIMEOUT; with its own 25 s, the
        // 10 s lock timeout answers BLOCKED; and a connection lost while it waits says nothing changed. None reaches the catalog.
        async Task<long?> ReadMsTicksAsync() =>
            long.TryParse((await exec("SELECT ms_ticks FROM sys.dm_os_sys_info;", null)).Scalar, NumberStyles.Integer, CultureInfo.InvariantCulture, out var value) ? value : null;
        var stops = await StopOperationsAsync(exec, null);
        options.PreflightBudget = TimeSpan.FromSeconds(1);
        SsisExecuteResult timedOut, blocked, lost;
        long blockedMs;
        long? blockedServerMs;
        string? killed;
        try
        {
            (timedOut, blocked, blockedMs, blockedServerMs, lost, killed) = await Holding("operations", "operation_id", async holder =>
            {
                var first = await StopAsync(service, info.Id, target);
                options.PreflightBudget = new SsisOptions().PreflightBudget;
                // Sample SQL Server's own ms_ticks around the 10 s lock timeout: on contended Linux containers SQLPAL's
                // ms_ticks can jump forward relative to the host wall clock, so the lock timeout can expire at 10 s on
                // SQL Server's clock while fewer than 9 s passed on the host Stopwatch.
                var beforeTicks = await ReadMsTicksAsync();
                var waited = Stopwatch.StartNew();
                var second = await StopAsync(service, info.Id, target);
                var secondMs = waited.ElapsedMilliseconds;
                var afterTicks = await ReadMsTicksAsync();
                var serverMs = beforeTicks is { } t1 && afterTicks is { } t2 ? t2 - t1 : (long?)null;
                // This run's own write session, ended while its preflight waits. One never seen there is stopped instead, so that a
                // write waiting on the holder answers (and fails the check) rather than waiting for it.
                using var stop = new CancellationTokenSource();
                var requestId = Guid.NewGuid().ToString();
                var request = StopAsync(service, info.Id, target, stop.Token, requestId);
                var session = await BlockedSessionAsync(service, requestId, request, exec, holder);
                if (session is not null) await exec("KILL " + session + ";", null);
                else stop.Cancel();
                return (first, second, secondMs, serverMs, await request, session);
            });
        }
        finally { options.PreflightBudget = new SsisOptions().PreflightBudget; }
        check(timedOut is { Steps: [], Error: { Code: "TIMEOUT", Retryable: true } } && timedOut.Error.Message == "Checking operation " + target + " took longer than 1 seconds. Try again."
            && blocked is { Steps: [], Error: { Code: "BLOCKED", Retryable: true } } && (blockedMs >= 9_000 || blockedServerMs >= 9_000)
            && killed is not null && lost is { Steps: [], Error: { Code: "CONNECTION_LOST", Retryable: true } }
            && lost.Error.Message == "The connection to the server was lost before Varia could stop operation " + target + ", so nothing changed. Try again."
            && await StopOperationsAsync(exec, null) == stops,
            "a preflight behind a writer's lock answers TIMEOUT past its budget, BLOCKED after its 10 s lock timeout, and CONNECTION_LOST saying nothing changed when its connection is lost, "
            + "before the catalog is asked (" + blockedMs + " ms wall, " + (blockedServerMs?.ToString(CultureInfo.InvariantCulture) ?? "?") + " ms server, session " + (killed ?? "never seen waiting in the preflight") + "): " + Dump(timedOut) + Dump(blocked) + Dump(lost));
        await exec("EXEC [catalog].[varia_fake_finish] " + target + ", 3;", null);
    }

    /// <summary>The scratch SQL Server login: refused before it connects on a box server; past the seam, the fake catalog refuses it
    /// with 27123 as the real one does (WINDOWS_AUTH_REQUIRED), and a login without EXECUTE gets PERMISSION_DENIED naming the action.</summary>
    private static async Task LoginsAsync(Action<bool, string> check, SqlService service, Func<string, ConnectOptions> live, JsonSerializerOptions json, ScratchDatabase scratch, string db,
        bool sqlAuth, Func<string, string?, Task<SqlRun>> exec)
    {
        if (scratch.Login is null && !await scratch.CreateLoginAsync())
        {
            Console.WriteLine("The SSIS write checks for a SQL Server login are skipped: this server accepts Windows logins only.");
            return;
        }
        var login = scratch.Login!;
        await exec("IF NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE name = " + Literal(login) + ") CREATE USER " + Bracket(login) + " FOR LOGIN " + Bracket(login) + ";\n"
            + "GRANT SELECT ON SCHEMA::[catalog] TO " + Bracket(login) + "; REVOKE EXECUTE ON SCHEMA::[catalog] FROM " + Bracket(login) + ";", null);
        var target = await ExecutionAsync(exec, start: true);
        var reader = (ConnectionInfo)await service.DispatchAsync("connections.connect", JsonSerializer.SerializeToElement(live("master") with
        {
            Authentication = "sql", Username = login, Password = scratch.Password
        }, json), json);
        var options = service.Ssis.Options;
        try
        {
            options.IgnoreSqlAuthentication = false;
            var refused = await StopAsync(service, reader.Id, target);
            options.IgnoreSqlAuthentication = true;
            var denied = await StopAsync(service, reader.Id, target);
            check(refused is { Steps: [], Error.Code: "WINDOWS_AUTH_REQUIRED" } && refused.Error.Message == SsisErrors.WindowsAuthRequired
                && denied is { Steps: [{ Status: "failed" }], Error: { Code: "PERMISSION_DENIED", Retryable: false } } && denied.Error.Message.StartsWith("You do not have permission to stop operation " + target + " (", StringComparison.Ordinal)
                && await StatusAsync(exec, target) == "2 2",
                "a SQL Server login is refused before it connects; past the seam, one without EXECUTE on the catalog's procedures gets PERMISSION_DENIED naming the action, and nothing stops: "
                + Dump(refused) + Dump(denied));
            // The fake refuses SQL Server logins (27123) unless this run itself signed in that way (then the fake's refusal is off).
            if (!sqlAuth)
            {
                await exec("GRANT EXECUTE ON SCHEMA::[catalog] TO " + Bracket(login) + ";", null);
                var catalogRefused = await StopAsync(service, reader.Id, target);
                check(catalogRefused is { Steps: [{ Status: "failed" }], Error: { Code: "WINDOWS_AUTH_REQUIRED", Retryable: false } } && catalogRefused.Error.Message == SsisErrors.WindowsAuthRequired
                    && await StatusAsync(exec, target) == "2 2",
                    "the catalog's own refusal of a SQL Server login (27123) answers WINDOWS_AUTH_REQUIRED, and nothing stops: " + Dump(catalogRefused));
            }
        }
        finally
        {
            options.IgnoreSqlAuthentication = sqlAuth;
            await service.DispatchAsync("connections.disconnect", JsonSerializer.SerializeToElement(new ConnectionArgs(reader.Id), json), json);
            await exec("REVOKE EXECUTE ON SCHEMA::[catalog] FROM " + Bracket(login) + "; EXEC [catalog].[varia_fake_finish] " + target + ", 3;", null);
        }
    }

    private static async Task MissingAsync(Action<bool, string> check, SqlService service, ConnectionInfo info, string db)
    {
        var options = service.Ssis.Options;
        options.CatalogDatabase = db + "_gone";
        try
        {
            var gone = await StopAsync(service, info.Id, 1);
            check(gone is { Steps: [], Error: { Code: "CATALOG_MISSING", Retryable: false } } && gone.Error.Message.Contains(db + "_gone", StringComparison.Ordinal),
                "a write to a catalog whose database does not exist answers CATALOG_MISSING: " + Dump(gone));
        }
        finally { options.CatalogDatabase = db; }
    }
}
