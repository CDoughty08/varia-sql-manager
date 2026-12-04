using System.Collections.Concurrent;
using System.Data;
using System.Diagnostics;
using System.Globalization;
using Microsoft.Data.SqlClient;
using Varia.Backend.Common;
using Varia.Backend.Explorer;
using Varia.Backend.Scripting;

namespace Varia.Backend.Ssis;

/// <summary>ssis.execute (D-ssis 4.4), the SSIS Catalog's writes, as ActionService runs object actions: validate, register,
/// refuse what the server cannot do before connecting (no catalog before 2016 or on Linux, SQL Server authentication on a box
/// server for verbs SSISDB refuses it), take the write gates (1 per connection, 2 in all; BUSY after 30 s), open the action's
/// own unpooled connection in the catalog's database, run the verb's preflight there (READ COMMITTED, LOCK_TIMEOUT 10000,
/// within 25 s), then its steps in order, each one constant template that waits for locks as SSMS does. There is no outer
/// transaction: the catalog's procedures manage their own. Failures are values. The reply never waits on blocked I/O: the
/// request awaits the job with its token, and the job alone owns the connection and its gates until it ends. Stop (the
/// request's own token) is the exception, bounded by StopGrace: its reply waits for SQL Server to end the statement, so it
/// says which steps completed (Create Catalog's past the grace too, within CreateDrain: it gives its restore RestoreStop to end,
/// then removes what it made). A disconnect answers CANCELLED, or, past Create Catalog's restore, as Stop does. Nothing is logged.</summary>
internal sealed class SsisActionService : IDisposable
{
    private readonly ISsisHost host;
    private readonly SsisService reads;
    private readonly SsisCatalog catalog;
    private readonly ExplorerCatalog explorer;
    private readonly RequestRegistry running;
    private readonly ConcurrentDictionary<string, SemaphoreSlim> gates = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, int> sessions = new(StringComparer.Ordinal);
    private readonly SemaphoreSlim total;
    private readonly CommittedJobs committedJobs = new();
    private int activeJobs;

    /// <summary>Shares the read service's options (the catalog's database and the test seams) and its open-failure read.</summary>
    public SsisActionService(ISsisHost host, SsisService reads, ExplorerCatalog? explorer = null)
    {
        this.host = host;
        this.reads = reads;
        catalog = reads.Catalog;
        this.explorer = explorer ?? ExplorerCatalog.Current;
        total = new SemaphoreSlim(Options.WriteTotal);
        running = new RequestRegistry(Options.MaxRegisteredWrites, "Integration Services action");
    }

    public SsisOptions Options => reads.Options;
    /// <summary>Requests registered and not yet answered.</summary>
    public int RunningCount => running.Count;
    /// <summary>Jobs still holding their connection: an answered (stopped) request's job counts until its statement ends.</summary>
    public int ActiveJobs => Volatile.Read(ref activeJobs);
    /// <summary>The server session of a write that is running, once its connection is open: what a "blocked by" read looks up
    /// in sys.dm_exec_requests while it waits (D-ssis 4.4).</summary>
    internal int? SessionOf(string requestId) => sessions.TryGetValue(requestId, out var session) ? session : null;

    private static RequestException Invalid(string detail) => new("INVALID_PARAMS", "Invalid Integration Services action: " + detail);
    private const long MaxSafeInteger = 9_007_199_254_740_991;

    /// <summary>Re-validates ssisExecuteSchema: ids, a verb of the catalogue with exactly its own members, and a revision (64
    /// lowercase hex digits) only for a verb that takes one.</summary>
    public SsisActionSpec Validate(SsisExecuteArgs args)
    {
        if (!Guid.TryParse(args.ConnectionId, out _)) throw Invalid("connectionId.");
        if (!Guid.TryParse(args.RequestId, out _)) throw Invalid("requestId.");
        if (args.Action?.Verb is not { } verb || catalog.Action(verb) is not { } spec) throw Invalid("verb.");
        var action = args.Action;
        switch (verb)
        {
            case "stopOperation":
                if (action.OperationId is not (>= 1 and <= MaxSafeInteger)) throw Invalid("operationId.");
                if (action.Password is not null || action.EnableClr is not null || action.StartupProcedure is not null || HasReferenceMembers(action) || action.Properties is not null) throw Invalid("Stop Operation takes only an operationId.");
                break;
            case "addReference":
                Name(action.Folder, "folder");
                Name(action.Project, "project");
                Name(action.EnvironmentFolder, "environmentFolder");
                Name(action.Environment, "environment");
                if (action.Type is not ("R" or "A")) throw Invalid("type.");
                // A relative reference is to an environment in the project's own folder; the catalog looks for it there.
                if (action.Type == "R" && !string.Equals(action.EnvironmentFolder, action.Folder, StringComparison.Ordinal)) throw Invalid("A relative reference is to an environment in the project's own folder.");
                if (action.ReferenceId is not null || action.Properties is not null || action.OperationId is not null || action.Password is not null || action.EnableClr is not null || action.StartupProcedure is not null)
                    throw Invalid("Add Reference takes a folder, project, type, environmentFolder and environment.");
                break;
            case "removeReference":
                Name(action.Folder, "folder");
                Name(action.Project, "project");
                if (action.ReferenceId is not (>= 1 and <= MaxSafeInteger)) throw Invalid("referenceId.");
                if (action.Properties is not null || action.Type is not null || action.EnvironmentFolder is not null || action.Environment is not null || action.OperationId is not null || action.Password is not null
                    || action.EnableClr is not null || action.StartupProcedure is not null)
                    throw Invalid("Remove Reference takes a folder, project and referenceId.");
                break;
            case "createCatalog":
                // The password's length and characters only: SQL Server's own policy decides the rest, and nothing echoes it. A lone
                // surrogate would reach the server as U+FFFD (the wire encodes UTF-8), so the key's password would not be the one typed.
                if (action.Password is not { Length: > 0 } password || password.Length > catalog.Limit("catalogPassword") || password.Contains('\0') || !SsisCreate.WellFormed(password))
                    throw Invalid("password.");
                if (action.EnableClr is null || action.StartupProcedure is null) throw Invalid("Create Catalog needs enableClr and startupProcedure.");
                if (action.OperationId is not null || HasReferenceMembers(action)) throw Invalid("Create Catalog takes no operationId.");
                if (action.Properties is not null) throw Invalid("Create Catalog takes no properties.");
                break;
            case "configureCatalog":
                ValidateProperties(action);
                // Configure Catalog changes what Catalog Properties showed, so it always compares the describe's revision first.
                if (args.Revision is null) throw Invalid("Configure Catalog needs the catalog describe's revision.");
                break;
            default:
                throw Invalid("verb.");
        }
        if (args.Revision is { } revision && (!spec.Revision || revision.Length != catalog.Limit("revision") || !revision.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f')))
            throw Invalid(spec.Revision ? "revision." : spec.Title + " takes no revision.");
        return spec;
    }

    /// <summary>Configure Catalog's members: only properties, at least one, each a writable catalogue property named once, its value
    /// held to the property's editor (SsisCatalogProperty.Accepts).</summary>
    private void ValidateProperties(SsisActionDto action)
    {
        if (action.OperationId is not null || action.Password is not null || action.EnableClr is not null || action.StartupProcedure is not null || HasReferenceMembers(action)) throw Invalid("Configure Catalog takes only properties.");
        var writable = catalog.CatalogProperties.Count(property => property.Writable);
        if (action.Properties is not { Count: > 0 } properties || properties.Count > writable) throw Invalid("properties.");
        if (properties.Select(item => item?.Name).Distinct(StringComparer.Ordinal).Count() != properties.Count) throw Invalid("each property may be named once.");
        foreach (var item in properties)
        {
            if (item?.Name is not { } name || catalog.CatalogProperty(name) is not { Writable: true } property) throw Invalid("property " + (item?.Name is { Length: <= 64 } shown ? shown : "") + " cannot be set.");
            if (item.Value is null || !property.Accepts(item.Value, catalog.LoggingLevels)) throw Invalid("the value of " + property.Name + ".");
        }
    }

    private static bool HasReferenceMembers(SsisActionDto action) =>
        action.Folder is not null || action.Project is not null || action.Type is not null || action.EnvironmentFolder is not null || action.Environment is not null || action.ReferenceId is not null;

    /// <summary>A folder, project or environment name: sysname, no NUL (SQL Server would read it cut there).</summary>
    private void Name(string? value, string member)
    {
        if (value is not { Length: > 0 } || value.Length > catalog.Limit("name") || value.Contains('\0')) throw Invalid(member + ".");
    }

    public async Task<SsisExecuteResult> ExecuteAsync(SsisExecuteArgs args, CancellationToken token)
    {
        var watch = Stopwatch.StartNew();
        var spec = Validate(args);
        var server = host.Profile(args.ConnectionId);
        var served = server.Explorer(explorer);
        SsisExecuteResult Failed(SsisError error) => new([], watch.ElapsedMilliseconds, error);
        if (spec.Server)
        {
            if (SsisCreate.Unsupported(catalog, served, server.EngineEdition, Options.IgnoreLinuxHost) is { } unsupported) return Failed(unsupported);
        }
        else
        {
            if (served.Band < 13) return Failed(Error("NOT_SUPPORTED", "The SSIS Catalog needs SQL Server 2016 or later."));
            if (served.Linux && !Options.IgnoreLinuxHost) return Failed(Error("NOT_SUPPORTED", "The SSIS Catalog isn't supported on SQL Server on Linux."));
        }
        // A box server's SSISDB refuses a SQL Server login (27123) before it changes anything (S0); Azure SQL Database (5) and
        // Managed Instance (8) host the catalog of an Azure-SSIS integration runtime instead.
        if (spec.WindowsAuthOnBox && server.EngineEdition is not (5 or 8) && host.Authentication(args.ConnectionId) == "sql" && !Options.IgnoreSqlAuthentication)
            return Failed(Error("WINDOWS_AUTH_REQUIRED", SsisErrors.WindowsAuthRequired));
        using var source = CancellationTokenSource.CreateLinkedTokenSource(token);
        var entry = running.Register(args.RequestId, args.ConnectionId, source);
        var progress = new JobProgress();
        try
        {
            // A request cancelled before it ran (a CANCEL frame read right after its REQUEST) takes no gate.
            token.ThrowIfCancellationRequested();
            var jobSource = CancellationTokenSource.CreateLinkedTokenSource(source.Token);
            var job = Task.Run(() => JobAsync(args, spec, jobSource, progress), CancellationToken.None);
            _ = job.ContinueWith(done => _ = done.Exception, CancellationToken.None, TaskContinuationOptions.OnlyOnFaulted, TaskScheduler.Default);
            committedJobs.Track(job, progress);
            try { return (await job.WaitAsync(source.Token)) with { ElapsedMs = watch.ElapsedMilliseconds }; }
            // A disconnect or shutdown ends the job's statement too; one that answers Stop itself still says what it removed, within
            // Stop's bound.
            catch (OperationCanceledException) when (entry.Forgotten && !token.IsCancellationRequested && progress.Committed)
            {
                return (await AfterStopAsync(job, progress, source.Token)) with { ElapsedMs = watch.ElapsedMilliseconds };
            }
            catch (OperationCanceledException) when (entry.Forgotten && !token.IsCancellationRequested) { throw new RequestException("CANCELLED", "The operation was cancelled."); }
            catch (OperationCanceledException) when (token.IsCancellationRequested && !entry.Forgotten)
            {
                return (await AfterStopAsync(job, progress, token)) with { ElapsedMs = watch.ElapsedMilliseconds };
            }
        }
        finally { running.Unregister(args.RequestId, entry); }
    }

    /// <summary>Stop's reply, and a disconnect's or a shutdown's for a committed job. SQL Server has the attention already (the job's
    /// token), and the reply says what completed once the job ends, within StopGrace. A job that answers Stop itself
    /// (<see cref="JobProgress.Committed"/>: Create Catalog from its restore on, which gives the restore RestoreStop to end and then
    /// removes what it created) is waited for past the grace, up to CreateDrain more, so the reply says what it removed and main keeps
    /// the request (and a closing generation's longer grace) until then; past that the reply says the outcome is not known yet, and
    /// the job goes on. Otherwise past the grace the request answers CANCELLED.</summary>
    internal async Task<SsisExecuteResult> AfterStopAsync(Task<SsisExecuteResult> job, JobProgress progress, CancellationToken stop)
    {
        try { return await job.WaitAsync(Options.StopGrace, CancellationToken.None); }
        catch (TimeoutException) when (progress.Committed)
        {
            try { return await job.WaitAsync(Options.CreateDrain, CancellationToken.None); }
            catch (TimeoutException)
            {
                return new([], 0, Error("CANCELLED", "Create Catalog was stopped, but " + (int)(Options.StopGrace + Options.CreateDrain).TotalSeconds
                    + " seconds later it had not finished removing what it created; it goes on on the server. Refresh Integration Services Catalogs later, and delete an "
                    + "incomplete " + CreateName + " database before you try again."));
            }
        }
        catch (TimeoutException) { throw new OperationCanceledException(stop); }
        // Only the gates, the sign-in or the preflight throw on cancellation: no step had started.
        catch (Exception error) when (error is OperationCanceledException or SqlException) { return new([], 0, Error("CANCELLED", "The action was stopped before it changed anything.")); }
    }

    /// <summary>Whether a job answers Stop itself (Create Catalog from the start of its restore, which Stop ends only past
    /// RestoreStop, through the removal of what it created): its Stop reply then waits for it, within CreateDrain.</summary>
    internal sealed class JobProgress
    {
        private int committed;
        public bool Committed => Volatile.Read(ref committed) == 1;
        public void Commit() => Volatile.Write(ref committed, 1);
    }

    /// <summary>The jobs that are running, so a backend that is shutting down can wait for those that must not end half done.</summary>
    internal sealed class CommittedJobs
    {
        private readonly ConcurrentDictionary<Task, JobProgress> jobs = new();

        public void Track(Task job, JobProgress progress)
        {
            jobs[job] = progress;
            _ = job.ContinueWith(done => jobs.TryRemove(done, out _), CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
        }

        /// <summary>Waits up to <paramref name="bound"/> for every committed job (one that is not committed ends on its token at once and
        /// is not waited for); true when none is left.</summary>
        public bool Wait(TimeSpan bound)
        {
            var committed = jobs.Where(pair => pair.Value.Committed).Select(pair => pair.Key).ToArray();
            if (committed.Length == 0) return true;
            try { return Task.WaitAll(committed, bound); }
            catch (AggregateException) { return committed.All(job => job.IsCompleted); }
        }
    }

    /// <summary>For a backend that is shutting down, after <see cref="CancelAll"/>: waits up to Options.CreateDrain for a Create Catalog
    /// past its restore to finish or remove what it created, because ending the process would leave SSISDB half made (restoring, or
    /// without its master key, startup procedure or job). Main gives such a generation a longer grace. True when none is left.</summary>
    public bool DrainCommitted() => committedJobs.Wait(Options.CreateDrain);

    private async Task<SsisExecuteResult> JobAsync(SsisExecuteArgs args, SsisActionSpec spec, CancellationTokenSource jobSource, JobProgress progress)
    {
        Interlocked.Increment(ref activeJobs);
        try
        {
            var token = jobSource.Token;
            SsisExecuteResult Failed(SsisError error) => new([], 0, error);
            var gate = gates.GetOrAdd(args.ConnectionId, _ => new SemaphoreSlim(Options.WritePerConnection));
            if (!await gate.WaitAsync(Options.GateWait, token)) throw Busy();
            try
            {
                if (!await total.WaitAsync(Options.GateWait, token)) throw Busy();
                try
                {
                    var name = Options.CatalogDatabase;
                    // Create Catalog runs in master, where SSMS runs it: its catalog does not exist yet.
                    await using var connection = host.SsisActionConnection(args.ConnectionId, spec.Server ? "master" : name);
                    try { await host.OpenAsync(connection, token); }
                    catch (RequestException error) when (error.Code is "AUTH_KERBEROS" or "AUTH_UNSUPPORTED" or "AUTH_ENTRA" or "AUTH_IDENTITY") { return Failed(Error(error.Code, error.Message)); }
                    // Nothing ran yet, so the outcome is known: the action did not start.
                    catch (SqlException error) when (!token.IsCancellationRequested && SsisErrors.CodeOf(error, null) is "NO_DB_ACCESS" or "DATABASE_UNAVAILABLE")
                    {
                        return Failed(await reads.OpenFailureAsync(args.ConnectionId, name, token));
                    }
                    catch (SqlException error) when (!token.IsCancellationRequested) { return Failed(Error("CONNECTION_LOST", "Could not connect to the server: " + error.Message)); }
                    sessions[args.RequestId] = connection.ServerProcessId;
                    try
                    {
                        await RunAsync(connection, SsisSql.ActionPrologue, token);
                        return args.Action.Verb switch
                        {
                            "stopOperation" => await StopOperationAsync(connection, args.Action.OperationId!.Value, spec, token),
                            "createCatalog" => await CreateCatalogAsync(connection, args.ConnectionId, args.Action, spec, progress, token),
                            "configureCatalog" => await ConfigureCatalogAsync(connection, args.Action.Properties!, args.Revision!, spec, token),
                            "addReference" or "removeReference" => await ReferenceAsync(connection, args.Action, spec, token),
                            _ => throw new InvalidOperationException("Unknown SSIS verb.")
                        };
                    }
                    // RunStepsAsync answers for its steps, so what reaches here ran before the first one: nothing was sent.
                    catch (SqlException error) when (!token.IsCancellationRequested)
                    {
                        return Failed(SsisErrors.FromSql(catalog, error, connection, name, "the SSIS Catalog", Doing(args.Action), sent: false));
                    }
                    finally { sessions.TryRemove(args.RequestId, out _); }
                }
                finally { total.Release(); }
            }
            finally { gate.Release(); }
        }
        finally
        {
            Interlocked.Decrement(ref activeJobs);
            jobSource.Dispose();
        }
    }

    /// <summary>What a write does, for its error messages ("stop operation 42").</summary>
    private static string Doing(SsisActionDto action) => action.Verb switch
    {
        "stopOperation" => "stop " + Subject(action.OperationId!.Value).ToLowerInvariant(),
        "createCatalog" => "create the SSIS Catalog",
        "configureCatalog" => "change the SSIS Catalog's properties",
        "addReference" => "add the environment reference",
        "removeReference" => "remove the environment reference",
        _ => action.Verb
    };

    private static RequestException Busy() => new("BUSY", "Other Integration Services actions are running on this server. Retry after they finish.");
    private SsisError Error(string code, string message) => SsisErrors.Create(catalog, code, message);

    private static async Task RunAsync(SqlConnection connection, string sql, CancellationToken token)
    {
        await using var command = connection.CreateCommand();
        command.CommandText = sql;
        command.CommandTimeout = 0;
        await command.ExecuteNonQueryAsync(token);
    }

    // --- Stop Operation ---------------------------------------------------------------------------------------------------

    private static string Subject(long operationId) => "Operation " + operationId.ToString(CultureInfo.InvariantCulture);

    /// <summary>The operation's type and status in this connection, or null when it does not exist or the login may not read it.</summary>
    private static async Task<(int Type, int Status)?> OperationAsync(SqlConnection connection, long operationId, CancellationToken token)
    {
        await using var command = connection.CreateCommand();
        command.CommandText = SsisSql.OperationPreflight;
        command.CommandTimeout = 0;
        command.Parameters.Add(new SqlParameter("@operation_id", SqlDbType.BigInt) { Value = operationId });
        await using var reader = await command.ExecuteReaderAsync(token);
        if (!await reader.ReadAsync(token)) return null;
        return (Convert.ToInt32(reader.GetValue(0), CultureInfo.InvariantCulture), Convert.ToInt32(reader.GetValue(1), CultureInfo.InvariantCulture));
    }

    /// <summary>Why an operation cannot be stopped as it stands, or null when the catalog should be asked. A created execution
    /// that nobody started (a failed start, a script, another tool) never runs, so there is nothing to stop and no retry helps;
    /// pending ones are left to the catalog, which says whether it can stop them (it refuses with 27124 today).</summary>
    internal SsisError? Unstoppable(long operationId, (int Type, int Status)? row)
    {
        var subject = Subject(operationId);
        if (row is not { } found) return Error("NOT_FOUND", subject + " does not exist, or you may not read it (the catalog's retention cleanup may have removed it).");
        if (!catalog.StoppableOperationTypes.Contains(found.Type))
            return Error("NOT_SUPPORTED", subject + " cannot be stopped: its type is " + catalog.OperationTypes.GetValueOrDefault(found.Type, "unknown") + " (" + found.Type + "), and only executions and validations can be stopped.");
        if (catalog.FinalStatuses.Contains(found.Status)) return Error("ALREADY_FINAL", subject + " has already ended (" + Label(found.Status) + ").");
        if (found.Status == 8) return Error("ALREADY_FINAL", subject + " is already stopping.");
        if (found.Status == 1) return Error("NOT_STARTED", subject + " was created but has not been started, so there is nothing to stop.");
        return null;
    }

    /// <summary>What Stop leaves behind at Stop Operation's step: catalog.stop_operation records its own Stop operation (202,
    /// Running) before its transaction, and a cancelled statement never reaches the procedure's error path, so SQL Server rolls
    /// back the stop but that row stays Running until the catalog's startup procedure ends it (SSMS never cancels it).</summary>
    internal const string StoppedStopNote = " SQL Server rolled back the stop, but the SSIS Catalog may list the Stop operation it had recorded as Running until SQL Server restarts.";

    private string Label(int status) => catalog.OperationStatuses.GetValueOrDefault(status, "status " + status);

    private async Task<SsisExecuteResult> StopOperationAsync(SqlConnection connection, long operationId, SsisActionSpec spec, CancellationToken token)
    {
        using (var preflight = CancellationTokenSource.CreateLinkedTokenSource(token))
        {
            preflight.CancelAfter(Options.PreflightBudget);
            (int Type, int Status)? row;
            try { row = await OperationAsync(connection, operationId, preflight.Token); }
            catch (Exception error) when (error is OperationCanceledException or SqlException && preflight.IsCancellationRequested && !token.IsCancellationRequested)
            {
                return new([], 0, Error("TIMEOUT", "Checking " + Subject(operationId).ToLowerInvariant() + " took longer than " + (int)Options.PreflightBudget.TotalSeconds + " seconds. Try again."));
            }
            if (Unstoppable(operationId, row) is { } refused) return new([], 0, refused);
        }
        if (Options.BeforeWrite is { } hook) await hook(token);
        var template = SsisSql.WriteTemplates(spec.Verb)[0];
        return await RunStepsAsync(connection, [(spec.Steps[0], async () =>
        {
            await using var command = connection.CreateCommand();
            command.CommandText = template;
            command.CommandTimeout = 0;
            command.Parameters.Add(new SqlParameter("@operation_id", SqlDbType.BigInt) { Value = operationId });
            await command.ExecuteNonQueryAsync(token);
        })], async error =>
        {
            if (!SsisErrors.NotStoppable.Contains(error.Number)) return null;
            // The catalog says the operation is not running, or already stopping: read it again to say which, now.
            (int Type, int Status)? now;
            try
            {
                if (Options.BeforeReread is { } hook) await hook(token);
                now = await OperationAsync(connection, operationId, token);
            }
            // The catalog's refusal stands when the second look fails (a lock, a lost connection, Stop): the step still failed.
            catch (Exception failure) when (failure is SqlException or OperationCanceledException) { return null; }
            return Unstoppable(operationId, now) ?? (now is { Status: 5 }
                ? Error("NOT_RUNNING", Subject(operationId) + " has not started running yet (" + Label(5) + "); stop it once it runs.")
                : null);
        }, "stop " + Subject(operationId).ToLowerInvariant(), StoppedStopNote, token);
    }

    /// <summary>Runs the steps in order, one statement each: the first failure stops the rest, which are 'skipped'; Stop cancels
    /// the running statement, and earlier steps stay 'done'. <paramref name="explain"/> may turn a catalog error into a clearer
    /// value (null keeps the one mapped when the step failed). <paramref name="stopped"/> says what a cancelled step may leave.</summary>
    private async Task<SsisExecuteResult> RunStepsAsync(SqlConnection connection, List<(string Title, Func<Task> Run)> plan, Func<SqlException, Task<SsisError?>> explain,
        string doing, string stopped, CancellationToken token)
    {
        var steps = new List<ActionStepDto>();
        SsisError? failure = null;
        foreach (var (title, run) in plan)
        {
            if (failure is not null) { steps.Add(new("skipped", title)); continue; }
            try
            {
                token.ThrowIfCancellationRequested();
                await run();
                steps.Add(new("done", title));
            }
            catch (Exception exception) when (token.IsCancellationRequested && exception is SqlException or OperationCanceledException)
            {
                steps.Add(new("cancelled", title));
                failure = Error("CANCELLED", "The action was stopped at \"" + title + "\"; SQL Server cancelled that statement." + stopped + Completed(steps, "Stop"));
            }
            catch (SqlException sql)
            {
                // Mapped before explain reads again, while the connection's state is still the step's own.
                var mapped = SsisErrors.FromSql(catalog, sql, connection, Options.CatalogDatabase, "the SSIS Catalog", doing);
                var value = await explain(sql) ?? mapped;
                steps.Add(new("failed", title, value.Message));
                var done = Completed(steps, "the failure");
                failure = done.Length == 0 ? value : Error(value.Code, value.Message + done);
            }
        }
        return new(steps, 0, failure);
    }

    // --- Configure Catalog --------------------------------------------------------------------------------------------------

    /// <summary>What the catalog properties are now, in this connection, or null when there are more than one describe holds (no
    /// revision covers them).</summary>
    private async Task<List<SsisPropertyDto>?> CatalogPropertiesAsync(SqlConnection connection, CancellationToken token)
    {
        await using var command = connection.CreateCommand();
        command.CommandText = SsisSql.CatalogPropertiesPreflight;
        command.CommandTimeout = 0;
        var rows = catalog.Limit("rows");
        command.Parameters.Add(new SqlParameter("@take", SqlDbType.Int) { Value = rows + 1 });
        command.Parameters.Add(new SqlParameter("@chars", SqlDbType.Int) { Value = catalog.Limit("value") });
        await using var reader = await command.ExecuteReaderAsync(token);
        var properties = new List<SsisPropertyDto>();
        while (await reader.ReadAsync(token))
        {
            if (properties.Count == rows) return null;
            properties.Add(new(reader.GetString(0), reader.IsDBNull(1) ? "" : SsisService.Bounded(reader.GetString(1))));
        }
        return properties;
    }

    /// <summary>The CONFLICT answer when the properties changed since the document read them.</summary>
    internal const string CatalogConflict = "The catalog's properties changed since they were read (another session or SSMS changed them). Refresh to read them again; your changes are kept.";

    /// <summary>catalog.configure_catalog once per property, in the request's order: the preflight first compares the revision the
    /// document read with the properties now, so nothing another session changed is overwritten. Each call is its own Configure
    /// catalog operation in the catalog; the first refusal skips the rest, and those before it stay done.</summary>
    private async Task<SsisExecuteResult> ConfigureCatalogAsync(SqlConnection connection, List<SsisPropertyDto> properties, string revision, SsisActionSpec spec, CancellationToken token)
    {
        using (var preflight = CancellationTokenSource.CreateLinkedTokenSource(token))
        {
            preflight.CancelAfter(Options.PreflightBudget);
            List<SsisPropertyDto>? now;
            try { now = await CatalogPropertiesAsync(connection, preflight.Token); }
            catch (Exception error) when (error is OperationCanceledException or SqlException && preflight.IsCancellationRequested && !token.IsCancellationRequested)
            {
                return new([], 0, Error("TIMEOUT", "Reading the catalog's properties took longer than " + (int)Options.PreflightBudget.TotalSeconds + " seconds. Try again."));
            }
            if (now is null || !string.Equals(SsisService.CatalogRevision(now), revision, StringComparison.Ordinal)) return new([], 0, Error("CONFLICT", CatalogConflict));
        }
        if (Options.BeforeWrite is { } hook) await hook(token);
        var template = SsisSql.WriteTemplates(spec.Verb)[0];
        var writable = catalog.CatalogProperties.Where(property => property.Writable).Select(property => property.Name).ToList();
        var plan = properties.Select(item => (spec.Steps[writable.IndexOf(item.Name)], (Func<Task>)(async () =>
        {
            await using var command = connection.CreateCommand();
            command.CommandText = template;
            command.CommandTimeout = 0;
            command.Parameters.Add(new SqlParameter("@property_name", SqlDbType.NVarChar, 255) { Value = item.Name });
            command.Parameters.Add(new SqlParameter("@property_value", SqlDbType.NVarChar, 255) { Value = item.Value });
            await command.ExecuteNonQueryAsync(token);
        }))).ToList();
        return await RunStepsAsync(connection, plan, _ => Task.FromResult<SsisError?>(null), "change the SSIS Catalog's properties",
            " Properties set before it keep their new values.", token);
    }

    // --- Add and Remove Reference ----------------------------------------------------------------------------------------------

    /// <summary>What the reference preflight found: the project's id, whether the environment exists, and whether the project already
    /// holds the reference (by id for Remove, or the same type to the same environment for Add). Null when the project does not exist
    /// or the login may not read it.</summary>
    internal sealed record ReferenceFacts(long ProjectId, bool EnvironmentExists, bool Referenced);

    private static async Task<ReferenceFacts?> ReferenceFactsAsync(SqlConnection connection, SsisActionDto action, CancellationToken token)
    {
        await using var command = connection.CreateCommand();
        command.CommandText = SsisSql.ReferencePreflight;
        command.CommandTimeout = 0;
        command.Parameters.Add(new SqlParameter("@folder", SqlDbType.NVarChar, 128) { Value = action.Folder });
        command.Parameters.Add(new SqlParameter("@project", SqlDbType.NVarChar, 128) { Value = action.Project });
        command.Parameters.Add(new SqlParameter("@environment_folder", SqlDbType.NVarChar, 128) { Value = (object?)action.EnvironmentFolder ?? DBNull.Value });
        command.Parameters.Add(new SqlParameter("@environment_name", SqlDbType.NVarChar, 128) { Value = (object?)action.Environment ?? DBNull.Value });
        command.Parameters.Add(new SqlParameter("@reference_type", SqlDbType.Char, 1) { Value = (object?)action.Type ?? DBNull.Value });
        command.Parameters.Add(new SqlParameter("@reference_id", SqlDbType.BigInt) { Value = (object?)action.ReferenceId ?? DBNull.Value });
        await using var reader = await command.ExecuteReaderAsync(token);
        if (!await reader.ReadAsync(token)) return null;
        return new(reader.GetInt64(0), reader.GetBoolean(1), reader.GetBoolean(2));
    }

    /// <summary>The reference as the page names it: ".\Prod" for a relative one, "Shared\Prod" for an absolute one.</summary>
    internal static string ReferenceName(string type, string? folder, string environment) => (type == "R" ? "." : ScriptingErrors.Display(folder ?? "")) + "\\" + ScriptingErrors.Display(environment);

    /// <summary>Why an Add or Remove Reference cannot run as the catalog stands, or null when the catalog should be asked.</summary>
    internal SsisError? ReferenceRefusal(SsisActionDto action, ReferenceFacts? facts)
    {
        var project = "Project " + ScriptingErrors.Display(action.Project ?? "") + " in folder " + ScriptingErrors.Display(action.Folder ?? "");
        if (facts is null) return Error("NOT_FOUND", project + " does not exist, or you may not read it. Refresh Object Explorer.");
        if (action.Verb == "removeReference")
            return facts.Referenced ? null : Error("NOT_FOUND", "The reference no longer exists: another session removed it. The project was read again.");
        var reference = ReferenceName(action.Type!, action.EnvironmentFolder, action.Environment!);
        if (!facts.EnvironmentExists)
            return Error("NOT_FOUND", "Environment " + ScriptingErrors.Display(action.Environment!) + " does not exist in folder " + ScriptingErrors.Display(action.EnvironmentFolder!) + ", or you may not read it.");
        if (facts.Referenced) return Error("ALREADY_REFERENCED", project + " already references " + reference + ".");
        return null;
    }

    private async Task<SsisExecuteResult> ReferenceAsync(SqlConnection connection, SsisActionDto action, SsisActionSpec spec, CancellationToken token)
    {
        using (var preflight = CancellationTokenSource.CreateLinkedTokenSource(token))
        {
            preflight.CancelAfter(Options.PreflightBudget);
            ReferenceFacts? facts;
            try { facts = await ReferenceFactsAsync(connection, action, preflight.Token); }
            catch (Exception error) when (error is OperationCanceledException or SqlException && preflight.IsCancellationRequested && !token.IsCancellationRequested)
            {
                return new([], 0, Error("TIMEOUT", "Checking the project took longer than " + (int)Options.PreflightBudget.TotalSeconds + " seconds. Try again."));
            }
            if (ReferenceRefusal(action, facts) is { } refused) return new([], 0, refused);
        }
        if (Options.BeforeWrite is { } hook) await hook(token);
        var template = SsisSql.WriteTemplates(spec.Verb)[0];
        return await RunStepsAsync(connection, [(spec.Steps[0], async () =>
        {
            await using var command = connection.CreateCommand();
            command.CommandText = template;
            command.CommandTimeout = 0;
            if (action.Verb == "addReference")
            {
                command.Parameters.Add(new SqlParameter("@folder_name", SqlDbType.NVarChar, 128) { Value = action.Folder });
                command.Parameters.Add(new SqlParameter("@project_name", SqlDbType.NVarChar, 128) { Value = action.Project });
                command.Parameters.Add(new SqlParameter("@environment_name", SqlDbType.NVarChar, 128) { Value = action.Environment });
                command.Parameters.Add(new SqlParameter("@reference_type", SqlDbType.Char, 1) { Value = action.Type });
                // The catalog refuses a folder for a relative reference: it looks in the project's own.
                command.Parameters.Add(new SqlParameter("@environment_folder_name", SqlDbType.NVarChar, 128) { Value = action.Type == "A" ? action.EnvironmentFolder : DBNull.Value });
            }
            else command.Parameters.Add(new SqlParameter("@reference_id", SqlDbType.BigInt) { Value = action.ReferenceId });
            await command.ExecuteNonQueryAsync(token);
        })], error => Task.FromResult(ReferenceError(action, error.Number)), Doing(action), "", token);
    }

    /// <summary>The catalog's refusals after the preflight found the project, in the page's words: another session got there first
    /// (27204, 27182, 27114), the project went or the login may not change it (27109, the catalog's "does not exist or you do not
    /// have sufficient permissions"), or the login may not remove the reference (27194).</summary>
    internal SsisError? ReferenceError(SsisActionDto action, int number) => number switch
    {
        27204 => Error("ALREADY_REFERENCED", "The project already references " + ReferenceName(action.Type ?? "A", action.EnvironmentFolder, action.Environment ?? "") + "."),
        27182 => Error("NOT_FOUND", "Environment " + ScriptingErrors.Display(action.Environment ?? "") + " no longer exists in folder " + ScriptingErrors.Display(action.EnvironmentFolder ?? "") + ", or you may not read it."),
        27114 => Error("NOT_FOUND", "The reference no longer exists: another session removed it. The project was read again."),
        27109 => Error("NOT_FOUND", "Project " + ScriptingErrors.Display(action.Project ?? "") + " no longer exists in folder " + ScriptingErrors.Display(action.Folder ?? "")
            + ", or you may not change it (changing its references needs Modify permission on it)."),
        27194 => Error("PERMISSION_DENIED", "You need Modify permission on project " + ScriptingErrors.Display(action.Project ?? "") + " to change its references."),
        _ => null
    };

    // --- Create Catalog -----------------------------------------------------------------------------------------------------

    /// <summary>The catalog's database Create Catalog makes: SSISDB, or the live checks' scratch database in a dry run.</summary>
    private string CreateName => Options.CreateScratch ?? catalog.CatalogDatabase;

    private async Task<SsisExecuteResult> CreateCatalogAsync(SqlConnection connection, string connectionId, SsisActionDto action, SsisActionSpec spec, JobProgress progress, CancellationToken token)
    {
        var name = CreateName;
        var dryRun = Options.CreateScratch is not null;
        var band = host.Profile(connectionId).Explorer(explorer).Band;
        CatalogFacts facts;
        CatalogBackupLayout layout;
        using (var preflight = CancellationTokenSource.CreateLinkedTokenSource(token))
        {
            preflight.CancelAfter(Options.PreflightBudget);
            try
            {
                facts = await SsisCreate.ReadAsync(connection, catalog, name, band, preflight.Token);
                if (SsisCreate.Refusal(catalog, facts, name) is { } refused) return new([], 0, refused);
                var (found, unusable) = await SsisCreate.LayoutAsync(connection, catalog, facts.BackupFile!, preflight.Token);
                if (unusable is not null) return new([], 0, unusable);
                layout = found!;
            }
            catch (Exception error) when (error is OperationCanceledException or SqlException && preflight.IsCancellationRequested && !token.IsCancellationRequested)
            {
                return new([], 0, Error("TIMEOUT", "Checking the server took longer than " + (int)Options.PreflightBudget.TotalSeconds + " seconds. Try again."));
            }
            catch (SqlException error) when (!token.IsCancellationRequested)
            {
                return new([], 0, SsisErrors.FromSql(catalog, error, connection, "master", "the server", "create the SSIS Catalog", sent: false));
            }
        }
        // The agreement is read from the facts, dry run or not: a request that did not agree never gets CLR enabled, and the steps
        // that run come only from the plan.
        var decided = SsisCreate.Plan(catalog, facts, action, dryRun);
        if (decided.Refusal is { } clrRefused) return new([], 0, clrRefused);
        if (Options.BeforeWrite is { } hook) await hook(token);

        var steps = new List<ActionStepDto>();
        var titles = spec.Steps;
        // The pending-configuration guard's own error (a change staged after the preflight), or the server's.
        SsisError Mapped(SqlException sql, string database, string subject, string doing) => SsisCreate.IsPendingGuard(sql.Number, sql.State)
            ? Error("CONFIGURATION_PENDING", sql.Message)
            : SsisErrors.FromSql(catalog, sql, connection, database, subject, doing);
        if (decided.EnableClr)
        {
            try
            {
                token.ThrowIfCancellationRequested();
                await RunAsync(connection, SsisCreateSql.EnableClr, [], token);
                steps.Add(new("done", titles[0]));
            }
            catch (Exception exception) when (token.IsCancellationRequested && exception is SqlException or OperationCanceledException)
            {
                steps.Add(new("cancelled", titles[0]));
                return new(steps, 0, Error("CANCELLED", "Create Catalog was stopped at \"" + titles[0] + "\"; SQL Server cancelled that statement, so CLR integration may or may not be enabled. Nothing else changed."));
            }
            catch (SqlException sql)
            {
                var value = Mapped(sql, "master", "the server", "enable CLR integration");
                steps.Add(new("failed", titles[0], value.Message));
                return new([.. steps, .. decided.Steps.Skip(1).Select(title => new ActionStepDto("skipped", title))], 0, value);
            }
        }
        // From here the job answers Stop itself, and the reply waits for it (AfterStopAsync, within CreateDrain): the restore gets
        // RestoreStop to end whole, because a half-restored catalog is worse than waiting, every later statement takes Stop at once,
        // and then what was created goes.
        progress.Commit();
        var clr = decided.EnableClr ? " CLR integration stays enabled." : "";
        if (token.IsCancellationRequested)
            return new(steps, 0, Error("CANCELLED", "Create Catalog was stopped before its restore." + (steps.Count > 0 ? clr + " Nothing else changed." : " Nothing changed.")));

        var created = new CreatedObjects();
        var runners = new Dictionary<string, Func<Task>>(StringComparer.Ordinal)
        {
            [titles[1]] = async () =>
            {
                created.Restored = true;
                // A Stop, a disconnect or a shutdown lets the restore run on for RestoreStop; one still running then (waiting for a lock
                // on msdb's backup history, say) is cancelled too, and the removal drops the database it left restoring.
                using var ceiling = new CancellationTokenSource();
                using (token.Register(() => ceiling.CancelAfter(Options.RestoreStop)))
                {
                    await RunAsync(connection, SsisCreateSql.Restore,
                    [
                        SsisCreate.Name("@catalog", name), SsisCreate.Path(catalog, "@backup", facts.BackupFile), SsisCreate.Name("@data_name", layout.DataName), SsisCreate.Path(catalog, "@data_file", facts.DataFile),
                        SsisCreate.Name("@second_name", layout.SecondName), SsisCreate.Path(catalog, "@second_file", layout.SecondName is null ? null : Path.ChangeExtension(facts.DataFile, ".ndf")),
                        SsisCreate.Name("@log_name", layout.LogName), SsisCreate.Path(catalog, "@log_file", facts.LogFile)
                    ], ceiling.Token);
                    created.Recovered = true;
                    // ROLLBACK IMMEDIATE waits for no lock in a database nobody else could use yet.
                    await RunAsync(connection, SsisCreateSql.ReadWrite, [SsisCreate.Name("@catalog", name)], ceiling.Token);
                }
            },
            [titles[2]] = async () =>
            {
                await connection.ChangeDatabaseAsync(name, token);
                try { await RunAsync(connection, SsisCreateSql.MasterKey, [SsisCreate.Name("@password", action.Password)], token); }
                finally { if (connection.State == ConnectionState.Open) await connection.ChangeDatabaseAsync("master", CancellationToken.None); }
            },
            [titles[3]] = async () =>
            {
                created.Assembly = true;
                byte[]? hash = null;
                await using (var command = Command(connection, SsisCreateSql.Assembly, [SsisCreate.Path(catalog, "@assembly", facts.AssemblyFile)]))
                await using (var reader = await command.ExecuteReaderAsync(token))
                {
                    if (await reader.ReadAsync(token) && !reader.IsDBNull(0) && !reader.IsDBNull(1) && !reader.GetBoolean(1)) hash = (byte[])reader.GetValue(0);
                    while (await reader.NextResultAsync(token)) { }
                }
                // Known before the add can commit, so a Stop or a lost reply during the add still removes the hash it added.
                if (hash is not null)
                {
                    created.TrustedHash = hash;
                    await RunAsync(connection, SsisCreateSql.AddTrusted, [new SqlParameter("@hash", SqlDbType.VarBinary, 64) { Value = hash }, SsisCreate.Path(catalog, "@assembly", facts.AssemblyFile)], token);
                }
                // An earlier sp_ssis_startup is not this request's: the removal drops only the one it creates.
                await RunAsync(connection, SsisCreateSql.DropStartup, [], token);
                created.Startup = true;
                await RunAsync(connection, SsisCreateSql.CreateStartup, [], token);
                await RunAsync(connection, SsisCreateSql.StartupOn, [SsisCreate.StartupParameter(action)], token);
            },
            [titles[4]] = async () =>
            {
                created.Jobs = true;
                await RunAsync(connection, SsisCreateSql.CleanupLogin, [], token);
                await connection.ChangeDatabaseAsync(name, token);
                try { await RunAsync(connection, SsisCreateSql.CleanupUser, [], token); }
                finally { if (connection.State == ConnectionState.Open) await connection.ChangeDatabaseAsync("master", CancellationToken.None); }
                await RunAsync(connection, SsisCreateSql.CleanupGrant, [], token);
                await RunAsync(connection, SsisCreateSql.MaintenanceJob, [], token);
            }
        };
        var plan = decided.Steps.Where(title => title != titles[0]).Select(title => (Title: title, Run: runners[title])).ToList();
        for (var index = 0; index < plan.Count; index++)
        {
            var (title, run) = plan[index];
            try
            {
                if (Options.BeforeCreateStep is { } before) await before(title);
                token.ThrowIfCancellationRequested();
                await run();
                steps.Add(new("done", title));
            }
            // Stop where SQL Server allows it: before the restore, during it past RestoreStop, or at any statement after it.
            catch (Exception exception) when (token.IsCancellationRequested && exception is SqlException or OperationCanceledException)
            {
                if (!created.Restored) return new(steps, 0, Error("CANCELLED", "Create Catalog was stopped before its restore." + (steps.Count > 0 ? clr + " Nothing else changed." : " Nothing changed.")));
                steps.Add(new("cancelled", title));
                steps.AddRange(plan.Skip(index + 1).Select(item => new ActionStepDto("skipped", item.Title)));
                // A restore cancelled part way leaves its database restoring; one that ended as the cancel arrived, online, which the
                // removal then names rather than drop a database it cannot tell is its own.
                var restoring = !created.Recovered;
                var (failure, left) = await RemoveAsync(connection, name, created, restoring, facts.Version);
                steps.Add(SsisCreate.CleanupStep(catalog, failure));
                var cancelled = restoring ? "; SQL Server cancelled the restore, which had not ended " + (int)Options.RestoreStop.TotalSeconds + " seconds after Stop."
                    : exception is SqlException ? "; SQL Server cancelled that statement." : ".";
                return new(steps, 0, Error("CANCELLED", "Create Catalog was stopped at \"" + title + "\"" + cancelled + SsisCreate.Outcome(catalog, name, left, failure, decided.EnableClr)));
            }
            catch (SqlException sql)
            {
                var exists = sql.Number == 27135;
                var value = exists ? Error("CATALOG_EXISTS", "There already exists a catalog (" + name + "), and only one catalog is supported on a server.")
                    : Mapped(sql, name, "the SSIS Catalog", "create the SSIS Catalog");
                steps.Add(new("failed", title, value.Message));
                steps.AddRange(plan.Skip(index + 1).Select(item => new ActionStepDto("skipped", item.Title)));
                // A refused restore made nothing; a failed one may have left the database restoring, which only this restore made.
                if (exists) return new(steps, 0, value);
                var (failure, left) = await RemoveAsync(connection, name, created, restoring: !created.Recovered, facts.Version);
                steps.Add(SsisCreate.CleanupStep(catalog, failure));
                return new(steps, 0, Error(value.Code, value.Message + SsisCreate.Outcome(catalog, name, left, failure, decided.EnableClr)));
            }
        }
        return new(steps, 0);
    }

    /// <summary>SSMS's DropCatalogInternal after a Stop or a failed step, limited to what this Create Catalog made
    /// (<see cref="SsisCreate.Removal"/>). It cannot be stopped, so its statements wait at most 30 s for a lock (the cleanup
    /// prologue, which also ends a transaction a cancelled step left open). Each part runs even when one before it failed. Returns
    /// what failed and the commands whose objects are left (none when all succeeded); after a restore that may not have ended
    /// (<paramref name="restoring"/>), a database still there is left too.</summary>
    private static async Task<(string? Failure, List<SsisCreateCommand> Left)> RemoveAsync(SqlConnection connection, string name, CreatedObjects created, bool restoring, string version)
    {
        var plan = SsisCreate.Removal(created, name, restoring, version);
        if (connection.State != ConnectionState.Open) return ("the connection to the server was lost", [.. plan.Select(item => item.Command)]);
        var failures = new List<string>();
        var left = new List<SsisCreateCommand>();
        async Task<bool> Try(SsisCreateCommand command, SqlParameter[] parameters)
        {
            try { await RunAsync(connection, command, parameters, CancellationToken.None); return true; }
            catch (SqlException error) { failures.Add(error.Message); return false; }
        }
        await Try(SsisCreateSql.CleanupPrologue, []);
        try { if (connection.Database != "master") await connection.ChangeDatabaseAsync("master", CancellationToken.None); }
        catch (SqlException error) { return (error.Message, [.. plan.Select(item => item.Command)]); }
        foreach (var (command, parameters) in plan) if (!await Try(command, parameters)) left.Add(command);
        if (restoring && created.Restored && !left.Contains(SsisCreateSql.DropDatabase))
        {
            try
            {
                await using var read = Command(connection, SsisCreateSql.CatalogState, [SsisCreate.Name("@catalog", name)]);
                if (await read.ExecuteScalarAsync(CancellationToken.None) is not (null or DBNull))
                {
                    failures.Add("the " + name + " database is online: its restore ended as SQL Server cancelled it, or another session made it");
                    left.Add(SsisCreateSql.DropDatabase);
                }
            }
            catch (SqlException error) { failures.Add(error.Message); left.Add(SsisCreateSql.DropDatabase); }
        }
        return left.Count == 0 ? (null, left) : (string.Join(" ", failures.Distinct()), left);
    }

    private static SqlCommand Command(SqlConnection connection, SsisCreateCommand template, SqlParameter[] parameters)
    {
        var command = connection.CreateCommand();
        command.CommandText = template.Text;
        command.CommandTimeout = 0;
        command.Parameters.AddRange(parameters);
        return command;
    }

    private static async Task RunAsync(SqlConnection connection, SsisCreateCommand template, SqlParameter[] parameters, CancellationToken token)
    {
        await using var command = Command(connection, template, parameters);
        await command.ExecuteNonQueryAsync(token);
    }

    private static string Completed(List<ActionStepDto> steps, string before)
    {
        var done = steps.Where(step => step.Status == "done").Select(step => step.Title).ToList();
        return done.Count == 0 ? "" : " Completed before " + before + ": " + string.Join(", ", done) + ".";
    }

    /// <summary>Cancels a disconnected connection's writes and drops its gate.</summary>
    public void Forget(string connectionId)
    {
        running.Forget(connectionId);
        gates.TryRemove(connectionId, out _);
    }

    public void CancelAll() => running.ForgetAll();

    public void Dispose()
    {
        running.ForgetAll();
        gates.Clear();
    }
}
