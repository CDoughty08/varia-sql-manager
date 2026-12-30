using System.Collections.Concurrent;
using System.Data;
using System.Data.SqlTypes;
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
                if (action.ExpectedExecution is { } expected)
                {
                    WellFormedName(expected.Folder, "expectedExecution.folder");
                    WellFormedName(expected.Project, "expectedExecution.project");
                    if (string.IsNullOrEmpty(expected.Package) || expected.Package.Length > catalog.Limit("packageName")
                        || expected.Package.Contains('\0') || !SsisCreate.WellFormed(expected.Package)) throw Invalid("expectedExecution.package.");
                }
                RejectUnexpectedFields(action, "Stop Operation", operationId: true);
                break;
            case "addReference":
                Name(action.Folder, "folder");
                Name(action.Project, "project");
                Name(action.EnvironmentFolder, "environmentFolder");
                Name(action.Environment, "environment");
                if (action.Type is not ("R" or "A")) throw Invalid("type.");
                // A relative reference is to an environment in the project's own folder; the catalog looks for it there.
                if (action.Type == "R" && !string.Equals(action.EnvironmentFolder, action.Folder, StringComparison.Ordinal)) throw Invalid("A relative reference is to an environment in the project's own folder.");
                RejectUnexpectedFields(action, "Add Reference", folder: true, project: true, type: true, environmentFolder: true, environment: true);
                break;
            case "removeReference":
                Name(action.Folder, "folder");
                Name(action.Project, "project");
                if (action.ReferenceId is not (>= 1 and <= MaxSafeInteger)) throw Invalid("referenceId.");
                RejectUnexpectedFields(action, "Remove Reference", folder: true, project: true, referenceId: true);
                break;
            case "createCatalog":
                // The password's length and characters only: SQL Server's own policy decides the rest, and nothing echoes it. A lone
                // surrogate would reach the server as U+FFFD (the wire encodes UTF-8), so the key's password would not be the one typed.
                if (action.Password is not { Length: > 0 } password || password.Length > catalog.Limit("catalogPassword") || password.Contains('\0') || !SsisCreate.WellFormed(password))
                    throw Invalid("password.");
                if (action.EnableClr is null || action.StartupProcedure is null) throw Invalid("Create Catalog needs enableClr and startupProcedure.");
                RejectUnexpectedFields(action, "Create Catalog", password: true, enableClr: true, startupProcedure: true);
                break;
            case "configureCatalog":
                ValidateProperties(action);
                // Configure Catalog changes what Catalog Properties showed, so it always compares the describe's revision first.
                if (args.Revision is null) throw Invalid("Configure Catalog needs the catalog describe's revision.");
                break;
            case "executePackage":
                ValidateExecutePackage(action);
                break;
            case "createFolder":
                Name(action.Folder, "folder");
                RejectUnexpectedFields(action, "Create Folder", folder: true);
                break;
            case "createEnvironment":
                Name(action.Folder, "folder");
                Name(action.Environment, "environment");
                OptionalDescription(action.Description);
                RejectUnexpectedFields(action, "Create Environment", folder: true, environment: true, description: true);
                break;
            case "deleteEnvironment":
                Name(action.Folder, "folder");
                Name(action.Environment, "environment");
                RejectUnexpectedFields(action, "Delete Environment", folder: true, environment: true);
                break;
            case "createEnvironmentVariable":
                Name(action.Folder, "folder");
                Name(action.Environment, "environment");
                WellFormedName(action.VariableName, "variableName");
                if (string.IsNullOrEmpty(action.DataType) || !ValidEnvironmentVariableDataTypes.Contains(action.DataType)) throw Invalid("dataType.");
                if (action.Sensitive is null) throw Invalid("sensitive.");
                BoundedValue(action.Value, "value");
                OptionalDescription(action.Description);
                RejectUnexpectedFields(action, "Create Environment Variable", folder: true, environment: true, variableName: true, dataType: true, sensitive: true, value: true, description: true);
                ConvertVariant(action.DataType, action.Value!, action.VariableName);
                break;
            case "setEnvironmentVariableValue":
                Name(action.Folder, "folder");
                Name(action.Environment, "environment");
                WellFormedName(action.VariableName, "variableName");
                if (string.IsNullOrEmpty(action.DataType) || !ValidEnvironmentVariableDataTypes.Contains(action.DataType)) throw Invalid("dataType.");
                BoundedValue(action.Value, "value");
                RejectUnexpectedFields(action, "Set Environment Variable Value", folder: true, environment: true, variableName: true, dataType: true, value: true, sensitive: true);
                ConvertVariant(action.DataType, action.Value!, action.VariableName);
                break;
            case "setEnvironmentVariableProperty":
                Name(action.Folder, "folder");
                Name(action.Environment, "environment");
                WellFormedName(action.VariableName, "variableName");
                if (action.PropertyName is not "Description") throw Invalid("propertyName.");
                if (action.PropertyValue is null || action.PropertyValue.Length > catalog.Limit("description") || action.PropertyValue.Contains('\0') || !SsisCreate.WellFormed(action.PropertyValue))
                    throw Invalid("propertyValue.");
                RejectUnexpectedFields(action, "Set Environment Variable Property", folder: true, environment: true, variableName: true, propertyName: true, propertyValue: true);
                break;
            case "setEnvironmentVariableProtection":
                Name(action.Folder, "folder");
                Name(action.Environment, "environment");
                WellFormedName(action.VariableName, "variableName");
                if (action.Sensitive is null) throw Invalid("sensitive.");
                RejectUnexpectedFields(action, "Set Environment Variable Protection", folder: true, environment: true, variableName: true, sensitive: true);
                break;
            case "deleteEnvironmentVariable":
                Name(action.Folder, "folder");
                Name(action.Environment, "environment");
                WellFormedName(action.VariableName, "variableName");
                RejectUnexpectedFields(action, "Delete Environment Variable", folder: true, environment: true, variableName: true);
                break;
            case "cloneEnvironment":
                ValidateCloneEnvironment(action);
                break;
            case "setObjectParameterValue":
                ValidateSetObjectParameterValue(action);
                break;
            case "clearObjectParameterValue":
                ValidateClearObjectParameterValue(action);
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
        RejectUnexpectedFields(action, "Configure Catalog", properties: true);
        var writable = catalog.CatalogProperties.Count(property => property.Writable);
        if (action.Properties is not { Count: > 0 } properties || properties.Count > writable) throw Invalid("properties.");
        if (properties.Select(item => item?.Name).Distinct(StringComparer.Ordinal).Count() != properties.Count) throw Invalid("each property may be named once.");
        foreach (var item in properties)
        {
            if (item?.Name is not { } name || catalog.CatalogProperty(name) is not { Writable: true } property) throw Invalid("property " + (item?.Name is { Length: <= 64 } shown ? shown : "") + " cannot be set.");
            if (item.Value is null || !property.Accepts(item.Value, catalog.LoggingLevels)) throw Invalid("the value of " + property.Name + ".");
        }
    }

    private static void RejectUnexpectedFields(SsisActionDto action, string verbName,
        bool operationId = false, bool password = false, bool enableClr = false, bool startupProcedure = false,
        bool folder = false, bool project = false, bool type = false, bool environmentFolder = false, bool environment = false,
        bool referenceId = false, bool properties = false, bool package = false, bool executeFlags = false,
        bool description = false, bool variableName = false, bool dataType = false, bool sensitive = false,
        bool value = false, bool propertyName = false, bool propertyValue = false, bool targetFolder = false,
        bool targetEnvironment = false, bool variables = false, bool objectType = false, bool parameterName = false,
        bool valueType = false)
    {
        var unexpected =
            (!operationId && (action.OperationId is not null || action.ExpectedExecution is not null))
            || (!password && action.Password is not null)
            || (!enableClr && action.EnableClr is not null)
            || (!startupProcedure && action.StartupProcedure is not null)
            || (!folder && action.Folder is not null)
            || (!project && action.Project is not null)
            || (!type && action.Type is not null)
            || (!environmentFolder && action.EnvironmentFolder is not null)
            || (!environment && action.Environment is not null)
            || (!referenceId && action.ReferenceId is not null)
            || (!properties && action.Properties is not null)
            || (!package && action.Package is not null)
            || (!executeFlags && HasExecuteOnlyFields(action))
            || (!description && action.Description is not null)
            || (!variableName && action.VariableName is not null)
            || (!dataType && action.DataType is not null)
            || (!sensitive && action.Sensitive is not null)
            || (!value && action.Value is not null)
            || (!propertyName && action.PropertyName is not null)
            || (!propertyValue && action.PropertyValue is not null)
            || (!targetFolder && action.TargetFolder is not null)
            || (!targetEnvironment && action.TargetEnvironment is not null)
            || (!variables && action.Variables is not null)
            || (!objectType && action.ObjectType is not null)
            || (!parameterName && action.ParameterName is not null)
            || (!valueType && action.ValueType is not null);
        if (unexpected) throw Invalid(verbName + " takes no other verb's fields.");
    }

    /// <summary>A folder, project or environment name: sysname, no NUL (SQL Server would read it cut there).</summary>
    private void Name(string? value, string member)
    {
        if (value is not { Length: > 0 } || value.Length > catalog.Limit("name") || value.Contains('\0')) throw Invalid(member + ".");
    }

    private void WellFormedName(string? value, string member)
    {
        Name(value, member);
        if (!SsisCreate.WellFormed(value!)) throw Invalid(member + ".");
    }

    private void OptionalDescription(string? description)
    {
        if (description is not null && (description.Length > catalog.Limit("description") || description.Contains('\0') || !SsisCreate.WellFormed(description)))
            throw Invalid("description.");
    }

    private void BoundedValue(string? value, string member)
    {
        if (value is null || value.Length > catalog.Limit("value") || value.Contains('\0') || !SsisCreate.WellFormed(value))
            throw Invalid(member + ".");
    }

    private void ValidateCloneEnvironment(SsisActionDto action)
    {
        RejectUnexpectedFields(action, "Clone Environment", targetFolder: true, targetEnvironment: true, description: true, variables: true);
        Name(action.TargetFolder, "targetFolder");
        Name(action.TargetEnvironment, "targetEnvironment");
        OptionalDescription(action.Description);
        if (action.Variables is null || action.Variables.Count > catalog.Limit("cloneVariables")) throw Invalid("variables.");
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var v in action.Variables)
        {
            if (v is null) throw Invalid("variables.");
            WellFormedName(v.Name, "variable name");
            if (string.IsNullOrEmpty(v.DataType) || !ValidEnvironmentVariableDataTypes.Contains(v.DataType)) throw Invalid("variable dataType.");
            BoundedValue(v.Value, "variable value");
            OptionalDescription(v.Description);
            if (!seen.Add(v.Name)) throw Invalid("duplicate variable.");
            ConvertVariant(v.DataType, v.Value, v.Name);
        }
    }

    private void ValidateSetObjectParameterValue(SsisActionDto action)
    {
        RejectUnexpectedFields(action, "Set Parameter Value", objectType: true, folder: true, project: true, package: true, parameterName: true, dataType: true, valueType: true, value: true, sensitive: true);
        if (action.ObjectType is not (20 or 30)) throw Invalid("objectType.");
        Name(action.Folder, "folder");
        Name(action.Project, "project");
        if (action.ObjectType == 30)
        {
            if (string.IsNullOrEmpty(action.Package) || action.Package.Length > catalog.Limit("packageName") || action.Package.Contains('\0')) throw Invalid("package.");
        }
        else if (action.Package is not null) throw Invalid("package.");
        WellFormedName(action.ParameterName, "parameterName");
        if (string.IsNullOrEmpty(action.DataType) || !ValidDataTypes.Contains(action.DataType)) throw Invalid("dataType.");
        if (action.ValueType is not ("V" or "R")) throw Invalid("valueType.");
        BoundedValue(action.Value, "value");
        if (action.ValueType == "R")
        {
            if (action.Value!.Length == 0 || action.Value.Length > catalog.Limit("name")) throw Invalid("referenced variable name.");
        }
        else
        {
            ConvertVariant(action.DataType, action.Value!, action.ParameterName);
        }
    }

    private void ValidateClearObjectParameterValue(SsisActionDto action)
    {
        RejectUnexpectedFields(action, "Clear Parameter Value", objectType: true, folder: true, project: true, package: true, parameterName: true);
        if (action.ObjectType is not (20 or 30)) throw Invalid("objectType.");
        Name(action.Folder, "folder");
        Name(action.Project, "project");
        if (action.ObjectType == 30)
        {
            if (string.IsNullOrEmpty(action.Package) || action.Package.Length > catalog.Limit("packageName") || action.Package.Contains('\0')) throw Invalid("package.");
        }
        else if (action.Package is not null) throw Invalid("package.");
        WellFormedName(action.ParameterName, "parameterName");
    }

    public async Task<SsisExecuteResult> ExecuteAsync(SsisExecuteArgs args, CancellationToken token)
    {
        var watch = Stopwatch.StartNew();
        var progress = new JobProgress();
        if (args.Action?.Verb != "executePackage") return await ExecuteCoreAsync(args, progress, watch, token);

        // Classify the whole request, including a refused preflight and the race between Stop and the job's reply.
        SsisExecuteResult result;
        try { result = await ExecuteCoreAsync(args, progress, watch, token); }
        // Validation and registration or gate refusals precede all steps. A duplicate request may already be running,
        // so never translate DUPLICATE_REQUEST into an editable refusal. The dispatch flag still wins below.
        catch (RequestException error) when (error.Code is "INVALID_PARAMS" or "BUSY")
        {
            result = new([], watch.ElapsedMilliseconds, Error(error.Code, error.Message));
        }
        catch (RequestException error) when (error.Code == "NOT_CONNECTED" && !progress.Dispatched)
        {
            // Resolving the profile, authentication or write connection lost its handle before SQL could run.
            result = new([], watch.ElapsedMilliseconds, Error("CONNECTION_LOST", "The connection closed before Start. Reconnect to the server."));
        }
        catch (Exception error) when (error is OperationCanceledException or RequestException { Code: "CANCELLED" })
        {
            // The job may still be running after a disconnect or the Stop grace. Its flags are not a final answer yet.
            return UnconfirmedStart(new([], watch.ElapsedMilliseconds, Error("CANCELLED", "The request was canceled.")), progress.ExecutionId);
        }
        catch (Exception) when (progress.ExecutionId.HasValue)
        {
            // Even a failure disposing the connection must retain a known id without exposing exception details.
            result = new([], watch.ElapsedMilliseconds, Error("BACKEND_ERROR", "The execution request failed."));
        }
        return FinalizeExecutePackageResult(result, progress);
    }

    private async Task<SsisExecuteResult> ExecuteCoreAsync(SsisExecuteArgs args, JobProgress progress, Stopwatch watch, CancellationToken token)
    {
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
            if (args.Action.Verb == "executePackage" && args.Action.RunInScaleOut == true && served.Band < 14)
                return Failed(Error("NOT_SUPPORTED", "Scale Out execution requires SQL Server 2017 or later."));
        }
        // A box server's SSISDB refuses a SQL Server login (27123) before it changes anything (S0); Azure SQL Database (5) and
        // Managed Instance (8) host the catalog of an Azure-SSIS integration runtime instead.
        if (spec.WindowsAuthOnBox && server.EngineEdition is not (5 or 8) && host.Authentication(args.ConnectionId) == "sql" && !Options.IgnoreSqlAuthentication)
            return Failed(Error("WINDOWS_AUTH_REQUIRED", SsisErrors.WindowsAuthRequired));
        using var source = CancellationTokenSource.CreateLinkedTokenSource(token);
        var entry = running.Register(args.RequestId, args.ConnectionId, source);
        try
        {
            // A request cancelled before it ran (a CANCEL frame read right after its REQUEST) takes no gate.
            if (token.IsCancellationRequested)
            {
                if (args.Action.Verb == "executePackage") return Failed(Error("CANCELLED", "The request was canceled before creating the execution."));
                token.ThrowIfCancellationRequested();
            }
            var jobSource = CancellationTokenSource.CreateLinkedTokenSource(source.Token);
            var job = Task.Run(() => JobAsync(args, spec, jobSource, progress), CancellationToken.None);
            _ = job.ContinueWith(done => _ = done.Exception, CancellationToken.None, TaskContinuationOptions.OnlyOnFaulted, TaskScheduler.Default);
            committedJobs.Track(job, progress);
            return await AwaitJobOutcomeAsync(job, progress, () => entry.Forgotten, source.Token, token, watch);
        }
        finally { running.Unregister(args.RequestId, entry); }
    }

    internal async Task<SsisExecuteResult> AwaitJobOutcomeAsync(
        Task<SsisExecuteResult> job,
        JobProgress progress,
        Func<bool> isForgotten,
        CancellationToken sourceToken,
        CancellationToken requestToken,
        Stopwatch watch)
    {
        try { return (await job.WaitAsync(sourceToken)) with { ElapsedMs = watch.ElapsedMilliseconds }; }
        // A disconnect or shutdown ends the job's statement too; a committed job (Create Catalog from its restore on)
        // ALWAYS runs AfterStopAsync even when Stop and disconnect/CancelAll race (both Forgotten and token cancelled).
        catch (OperationCanceledException) when (progress.Committed)
        {
            return (await AfterStopAsync(job, progress, requestToken.IsCancellationRequested ? requestToken : sourceToken)) with { ElapsedMs = watch.ElapsedMilliseconds };
        }
        catch (OperationCanceledException) when (isForgotten() && !requestToken.IsCancellationRequested) { throw new RequestException("CANCELLED", "The operation was canceled."); }
        catch (OperationCanceledException) when (requestToken.IsCancellationRequested)
        {
            return (await AfterStopAsync(job, progress, requestToken)) with { ElapsedMs = watch.ElapsedMilliseconds };
        }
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

        // Execute Package. Only the id can be read before the job has settled (on a disconnected or timed-out Stop).
        private long created;
        public long? ExecutionId => Volatile.Read(ref created) is > 0 and var id ? id : null;
        public bool Dispatched { get; private set; }
        public bool Acknowledged { get; private set; }
        public bool Settled { get; private set; }
        public (int Number, string Code)? Refusal { get; private set; }

        public void Created(long id)
        {
            if (id is < 1 or > MaxSafeInteger) throw new InvalidOperationException("Invalid catalog execution ID.");
            Volatile.Write(ref created, id);
        }

        public async Task StartAsync(Func<Task<int?>> send, CancellationToken token, Func<ConnectionState>? state = null)
        {
            if (ExecutionId is null || Dispatched) throw new InvalidOperationException("Invalid execution start.");
            token.ThrowIfCancellationRequested();
            Dispatched = true;
            int? result;
            try
            {
                result = await send();
                Settled = state?.Invoke() == ConnectionState.Open;
            }
            catch (SqlException error)
            {
                // SqlClient can acknowledge an attention with only number 0, class 11 errors. This settles
                // the call, never the start outcome. Don't mix client errors with a server refusal.
                var errors = error.Errors.Cast<SqlError>().ToArray();
                var cancelled = token.IsCancellationRequested && errors.All(item => item.Number == 0 && item.Class == 11);
                Settled = state?.Invoke() == ConnectionState.Open && error.InnerException is null && errors.Length > 0
                    && (cancelled || errors.All(item => item.Number > 0 && item.Class < 20
                        && SsisErrors.CodeOf(item.Number, item.Class, false) is not ("CONNECTION_LOST" or "TIMEOUT")));
                if (Settled && !token.IsCancellationRequested && errors.FirstOrDefault(item => item.Class > 10) is { } refused)
                    Refusal = (refused.Number, SsisErrors.CodeOf(refused.Number, refused.Class, false));
                throw;
            }
            catch (OperationCanceledException) when (token.IsCancellationRequested)
            {
                // A job whose grace period expired bypasses finalization, even if the command returns later.
                Settled = state?.Invoke() == ConnectionState.Open;
                throw;
            }
            if (result != 0) throw new InvalidOperationException("Start did not return success.");
            Acknowledged = true;
        }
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
                    // A cancelled start can leave prepare's transaction open. Dispose this unpooled connection
                    // before returning the steps so rollback precedes any StartSettled reply and Created check.
                    // Create Catalog runs in master, where SSMS runs it: its catalog does not exist yet.
                    await using var lease = ConnectionFailures.Lease(host.SsisActionConnection(args.ConnectionId, spec.Server ? "master" : name));
                    var connection = lease.Connection;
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
                            "stopOperation" => await StopOperationAsync(connection, args.Action, spec, token),
                            "createCatalog" => await CreateCatalogAsync(connection, args.ConnectionId, args.Action, spec, progress, token),
                            "configureCatalog" => await ConfigureCatalogAsync(connection, args.Action.Properties!, args.Revision!, spec, token),
                            "addReference" or "removeReference" => await ReferenceAsync(connection, args.Action, spec, token),
                            "executePackage" => await ExecutePackageAsync(connection, args.Action, spec, progress, token),
                            "createFolder" => await CreateFolderAsync(connection, args.Action, spec, token),
                            "createEnvironment" => await CreateEnvironmentAsync(connection, args.Action, spec, token),
                            "deleteEnvironment" => await DeleteEnvironmentAsync(connection, args.Action, spec, token),
                            "createEnvironmentVariable" => await CreateEnvironmentVariableAsync(connection, args.Action, spec, token),
                            "setEnvironmentVariableValue" => await SetEnvironmentVariableValueAsync(connection, args.Action, spec, token),
                            "setEnvironmentVariableProperty" => await SetEnvironmentVariablePropertyAsync(connection, args.Action, spec, token),
                            "setEnvironmentVariableProtection" => await SetEnvironmentVariableProtectionAsync(connection, args.Action, spec, token),
                            "deleteEnvironmentVariable" => await DeleteEnvironmentVariableAsync(connection, args.Action, spec, token),
                            "cloneEnvironment" => await CloneEnvironmentAsync(connection, args.Action, spec, token),
                            "setObjectParameterValue" => await SetObjectParameterValueAsync(connection, args.Action, spec, token),
                            "clearObjectParameterValue" => await ClearObjectParameterValueAsync(connection, args.Action, spec, token),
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
        "executePackage" => "execute the package",
        "createFolder" => "create the folder",
        "createEnvironment" => "create the environment",
        "deleteEnvironment" => "delete the environment",
        "createEnvironmentVariable" => "create the environment variable",
        "setEnvironmentVariableValue" => "set the environment variable value",
        "setEnvironmentVariableProperty" => "update the environment variable property",
        "setEnvironmentVariableProtection" => "update the environment variable sensitivity",
        "deleteEnvironmentVariable" => "delete the environment variable",
        "cloneEnvironment" => "clone the environment",
        "setObjectParameterValue" => "set the parameter value",
        "clearObjectParameterValue" => "clear the parameter value",
        _ => action.Verb
    };

    private static readonly HashSet<string> ValidDataTypes = new(StringComparer.Ordinal)
    {
        "Boolean", "Byte", "SByte", "Int16", "Int32", "Int64", "UInt32", "UInt64", "Single", "Double", "Decimal", "DateTime", "String"
    };

    // SSISDB catalog.create_environment_variable does not support SByte (12 types only).
    private static readonly HashSet<string> ValidEnvironmentVariableDataTypes = new(StringComparer.Ordinal)
    {
        "Boolean", "Byte", "Int16", "Int32", "Int64", "UInt32", "UInt64", "Single", "Double", "Decimal", "DateTime", "String"
    };

    private static bool HasExecuteOnlyFields(SsisActionDto action) =>
        action.Use32bit is not null
        || action.RunInScaleOut is not null || action.UseAnyWorker is not null || action.RetryCount is not null || action.LoggingLevel is not null
        || action.CustomizedLoggingLevel is not null || action.DumpOnError is not null || action.DumpOnEvent is not null || action.DumpEventCode is not null
        || action.Parameters is not null || action.PropertyOverrides is not null;

    private void ValidateExecutePackage(SsisActionDto action)
    {
        RejectUnexpectedFields(action, "Execute Package", folder: true, project: true, package: true, referenceId: true, executeFlags: true);
        Name(action.Folder, "folder");
        Name(action.Project, "project");
        if (string.IsNullOrEmpty(action.Package) || action.Package.Length > catalog.Limit("packageName") || action.Package.Contains('\0')) throw Invalid("package.");
        if (action.Use32bit is null) throw Invalid("use32bit.");
        if (action.RunInScaleOut == true && action.UseAnyWorker == false) throw Invalid("useAnyWorker must be true when no specific Scale Out workers are assigned.");
        if (action.ReferenceId is { } refId && (refId < 1 || refId > MaxSafeInteger)) throw Invalid("referenceId.");
        if (action.RetryCount is { } retry && (retry < 0 || retry > 100)) throw Invalid("retryCount.");
        if (action.LoggingLevel is { } level)
        {
            if (!catalog.LoggingLevels.ContainsKey(level)) throw Invalid("loggingLevel.");
            if (level == 100 && (string.IsNullOrEmpty(action.CustomizedLoggingLevel) || action.CustomizedLoggingLevel.Length > catalog.Limit("name") || action.CustomizedLoggingLevel.Contains('\0')))
                throw Invalid("customizedLoggingLevel.");
            if (level != 100 && action.CustomizedLoggingLevel is not null) throw Invalid("customizedLoggingLevel.");
        }
        else if (action.CustomizedLoggingLevel is not null) throw Invalid("customizedLoggingLevel.");
        if (action.DumpEventCode is { } code && (code.Length == 0 || code.Length > 256 || code.Contains('\0') || !SsisCreate.WellFormed(code)))
            throw Invalid("dumpEventCode.");
        if (action.Parameters is null || action.Parameters.Count > catalog.Limit("executeParameters")) throw Invalid("parameters.");
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var param in action.Parameters)
        {
            if (param is null || param.ObjectType is not (20 or 30)) throw Invalid("parameter objectType.");
            if (string.IsNullOrEmpty(param.Name) || param.Name.Length > catalog.Limit("name") || param.Name.Contains('\0') || !SsisCreate.WellFormed(param.Name)) throw Invalid("parameter name.");
            if (string.IsNullOrEmpty(param.DataType) || !ValidDataTypes.Contains(param.DataType)) throw Invalid("parameter dataType.");
            if (param.Value is null || param.Value.Length > catalog.Limit("value") || param.Value.Contains('\0') || !SsisCreate.WellFormed(param.Value)) throw Invalid("parameter value.");
            if (!seen.Add(param.ObjectType.ToString(CultureInfo.InvariantCulture) + ":" + param.Name)) throw Invalid("duplicate parameter.");
            ConvertVariant(param.DataType, param.Value, param.Name);
        }
        if (action.PropertyOverrides is null || action.PropertyOverrides.Count > catalog.Limit("executePropertyOverrides")) throw Invalid("propertyOverrides.");
        foreach (var ov in action.PropertyOverrides)
        {
            if (ov is null || string.IsNullOrEmpty(ov.Path) || ov.Path.Length > catalog.Limit("propertyPath") || ov.Path.Contains('\0') || !SsisCreate.WellFormed(ov.Path)) throw Invalid("propertyOverride path.");
            if (ov.Value is null || ov.Value.Length > catalog.Limit("value") || ov.Value.Contains('\0') || !SsisCreate.WellFormed(ov.Value)) throw Invalid("propertyOverride value.");
        }
    }

    private static RequestException BadVariant(string dataType, string? name) =>
        Invalid(string.IsNullOrEmpty(name) ? $"Invalid {dataType} parameter value." : $"Invalid {dataType} value for parameter \"{name}\".");

    internal static object ConvertVariant(string dataType, string value, string? name = null)
    {
        return dataType switch
        {
            "Boolean" => bool.TryParse(value.Trim(), out var b) ? b : value.Trim() is "1" or "-1" ? true : value.Trim() == "0" ? false : throw BadVariant("Boolean", name),
            "Byte" => byte.TryParse(value.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var u8) ? u8 : throw BadVariant("Byte", name),
            "SByte" => sbyte.TryParse(value.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var i8) ? (short)i8 : throw BadVariant("SByte", name),
            "Int16" => short.TryParse(value.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var i16) ? i16 : throw BadVariant("Int16", name),
            "Int32" => int.TryParse(value.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var i32) ? i32 : throw BadVariant("Int32", name),
            "Int64" => long.TryParse(value.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var i64) ? i64 : throw BadVariant("Int64", name),
            "UInt32" => uint.TryParse(value.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var u32) ? (long)u32 : throw BadVariant("UInt32", name),
            // SSISDB [internal].[data_type_mapping] accepts only integer sql_variant types (up to bigint) for UInt64; decimal fails with 27147.
            "UInt64" => ulong.TryParse(value.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var u64) && u64 <= long.MaxValue
                ? (long)u64
                : throw BadVariant("UInt64 (must be 0 to 9223372036854775807 for SSISDB)", name),
            "Single" => float.TryParse(value.Trim(), NumberStyles.Float | NumberStyles.AllowThousands, CultureInfo.InvariantCulture, out var f32) && float.IsFinite(f32) ? f32 : throw BadVariant("Single", name),
            "Double" => double.TryParse(value.Trim(), NumberStyles.Float | NumberStyles.AllowThousands, CultureInfo.InvariantCulture, out var f64) && double.IsFinite(f64) ? f64 : throw BadVariant("Double", name),
            "Decimal" => decimal.TryParse(value.Trim(), NumberStyles.Number, CultureInfo.InvariantCulture, out var dec) ? dec : throw BadVariant("Decimal", name),
            "DateTime" => DateTime.TryParse(value.Trim(), CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out var dt)
                && dt >= SqlDateTime.MinValue.Value && dt <= SqlDateTime.MaxValue.Value
                ? dt
                : throw BadVariant("DateTime", name),
            "String" => value,
            _ => throw BadVariant(dataType, name)
        };
    }

    private async Task<SsisExecuteResult> ExecutePackageAsync(SqlConnection connection, SsisActionDto action, SsisActionSpec spec, JobProgress progress, CancellationToken token)
    {
        // Convert all user parameters up front before creating an execution so malformed types never leave a dangling Created row.
        var convertedParams = new List<(short ObjectType, string Name, object Value)>(action.Parameters!.Count + 5);
        foreach (var p in action.Parameters) convertedParams.Add(((short)p.ObjectType, p.Name, ConvertVariant(p.DataType, p.Value, p.Name)));
        if (action.LoggingLevel is { } level)
        {
            convertedParams.Add((50, "LOGGING_LEVEL", (short)level));
            if (level == 100 && action.CustomizedLoggingLevel is { } customLevel)
                convertedParams.Add((50, "CUSTOMIZED_LOGGING_LEVEL", customLevel));
        }
        if (action.DumpOnError == true) convertedParams.Add((50, "DUMP_ON_ERROR", true));
        if (action.DumpOnEvent == true)
        {
            convertedParams.Add((50, "DUMP_ON_EVENT", true));
            if (!string.IsNullOrEmpty(action.DumpEventCode)) convertedParams.Add((50, "DUMP_EVENT_CODE", action.DumpEventCode));
        }

        using (var preflight = CancellationTokenSource.CreateLinkedTokenSource(token))
        {
            preflight.CancelAfter(Options.PreflightBudget);
            try
            {
                await using var check = connection.CreateCommand();
                check.CommandText = SsisSql.PackageExecutePreflight;
                check.CommandTimeout = 0;
                check.Parameters.Add(new SqlParameter("@folder_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.Folder });
                check.Parameters.Add(new SqlParameter("@project_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.Project });
                check.Parameters.Add(new SqlParameter("@package_name", SqlDbType.NVarChar, catalog.Limit("packageName")) { Value = action.Package });
                check.Parameters.Add(new SqlParameter("@reference_id", SqlDbType.BigInt) { Value = (object?)action.ReferenceId ?? DBNull.Value });
                await using var reader = await check.ExecuteReaderAsync(preflight.Token);
                if (!await reader.ReadAsync(preflight.Token))
                    return new([], 0, Error("NOT_FOUND", "The package no longer exists or this login may not read it. Refresh Object Explorer."));
                if (!reader.GetBoolean(2))
                    return new([], 0, Error("NOT_FOUND", "The selected environment reference no longer exists on this project."));
            }
            catch (Exception error) when (error is OperationCanceledException or SqlException && preflight.IsCancellationRequested && !token.IsCancellationRequested)
            {
                return new([], 0, Error("TIMEOUT", "Checking the package took longer than " + (int)Options.PreflightBudget.TotalSeconds + " seconds. Try again."));
            }
        }
        if (Options.BeforeWrite is { } hook) await hook(token);

        var templates = SsisSql.WriteTemplates(spec.Verb);
        long executionId = 0;
        var plan = new List<(string Title, Func<Task> Run)>
        {
            (spec.Steps[0], async () =>
            {
                await using var cmd = connection.CreateCommand();
                var scaleOut = action.RunInScaleOut == true;
                cmd.CommandText = scaleOut ? templates[1] : templates[0];
                cmd.CommandTimeout = 0;
                cmd.Parameters.Add(new SqlParameter("@folder_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.Folder });
                cmd.Parameters.Add(new SqlParameter("@project_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.Project });
                cmd.Parameters.Add(new SqlParameter("@package_name", SqlDbType.NVarChar, catalog.Limit("packageName")) { Value = action.Package });
                cmd.Parameters.Add(new SqlParameter("@reference_id", SqlDbType.BigInt) { Value = (object?)action.ReferenceId ?? DBNull.Value });
                cmd.Parameters.Add(new SqlParameter("@use32bitruntime", SqlDbType.Bit) { Value = action.Use32bit!.Value });
                if (scaleOut)
                {
                    cmd.Parameters.Add(new SqlParameter("@runinscaleout", SqlDbType.Bit) { Value = true });
                    cmd.Parameters.Add(new SqlParameter("@useanyworker", SqlDbType.Bit) { Value = action.UseAnyWorker ?? true });
                }
                var outId = new SqlParameter("@execution_id", SqlDbType.BigInt) { Direction = ParameterDirection.Output };
                cmd.Parameters.Add(outId);
                await cmd.ExecuteNonQueryAsync(token);
                executionId = Convert.ToInt64(outId.Value, CultureInfo.InvariantCulture);
                progress.Created(executionId);
            })
        };

        if (convertedParams.Count > 0)
        {
            plan.Add((spec.Steps[1], async () =>
            {
                foreach (var (objType, name, val) in convertedParams)
                {
                    token.ThrowIfCancellationRequested();
                    await using var cmd = connection.CreateCommand();
                    cmd.CommandText = templates[2];
                    cmd.CommandTimeout = 0;
                    cmd.Parameters.Add(new SqlParameter("@execution_id", SqlDbType.BigInt) { Value = executionId });
                    cmd.Parameters.Add(new SqlParameter("@object_type", SqlDbType.SmallInt) { Value = objType });
                    cmd.Parameters.Add(new SqlParameter("@parameter_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = name });
                    cmd.Parameters.Add(new SqlParameter("@parameter_value", SqlDbType.Variant) { Value = val });
                    await cmd.ExecuteNonQueryAsync(token);
                }
            }));
        }

        if (action.PropertyOverrides!.Count > 0)
        {
            plan.Add((spec.Steps[2], async () =>
            {
                foreach (var ov in action.PropertyOverrides)
                {
                    token.ThrowIfCancellationRequested();
                    await using var cmd = connection.CreateCommand();
                    cmd.CommandText = templates[3];
                    cmd.CommandTimeout = 0;
                    cmd.Parameters.Add(new SqlParameter("@execution_id", SqlDbType.BigInt) { Value = executionId });
                    cmd.Parameters.Add(new SqlParameter("@property_path", SqlDbType.NVarChar, catalog.Limit("propertyPath")) { Value = ov.Path });
                    cmd.Parameters.Add(new SqlParameter("@property_value", SqlDbType.NVarChar, -1) { Value = ov.Value });
                    cmd.Parameters.Add(new SqlParameter("@sensitive", SqlDbType.Bit) { Value = ov.Sensitive });
                    await cmd.ExecuteNonQueryAsync(token);
                }
            }));
        }

        plan.Add((spec.Steps[3], async () =>
        {
            await using var cmd = connection.CreateCommand();
            var hasRetry = action.RunInScaleOut == true && action.RetryCount is > 0;
            cmd.CommandText = hasRetry ? templates[5] : templates[4];
            cmd.CommandTimeout = 0;
            cmd.Parameters.Add(new SqlParameter("@execution_id", SqlDbType.BigInt) { Value = executionId });
            if (hasRetry) cmd.Parameters.Add(new SqlParameter("@retry_count", SqlDbType.Int) { Value = action.RetryCount!.Value });
            var outcome = cmd.Parameters.Add("@start_result", SqlDbType.Int);
            outcome.Direction = ParameterDirection.Output;
            await progress.StartAsync(async () =>
            {
                await cmd.ExecuteNonQueryAsync(token);
                return outcome.Value as int?;
            }, token, () => connection.State);
        }));

        return await RunStepsAsync(connection, plan, _ => Task.FromResult<SsisError?>(null), "execute the package", "", token);
    }

    internal const string StoppedCreateNote = " If Create the execution already ran, its Created execution remains in the catalog.";

    internal SsisExecuteResult FinalizeExecutePackageResult(SsisExecuteResult result, JobProgress progress)
    {
        var id = progress.ExecutionId;
        if (progress.Acknowledged && id.HasValue && result.Error is null)
            return result with { ExecutionId = id, StartDisposition = SsisStartDisposition.Started };
        var refused = progress.Refusal.HasValue && result.Steps.LastOrDefault()?.Status == "failed";
        if (result.Error is null || (progress.Dispatched && !refused))
            return UnconfirmedStart(result, id) with { StartSettled = progress.Settled && !progress.Acknowledged && id.HasValue && result.Steps.Count > 0 ? true : null };

        var error = result.Error;
        if (id is long created)
        {
            var note = "Execution " + created.ToString(CultureInfo.InvariantCulture) + " was created in the catalog but was not started. ";
            // SQL conversion and truncation failures can quote a parameter or property value in both copies of the error.
            if (result.Steps.FirstOrDefault(step => step.Status == "failed") is { } failure)
            {
                var message = progress.Refusal is { } reason ? StartRefusal(reason.Number, reason.Code)
                    : "Could not complete the step \"" + failure.Title + "\". Check the package settings and supplied values.";
                error = Error(progress.Refusal?.Code ?? error.Code, message + Completed(result.Steps.ToList(), "the failure"));
                result = result with { Steps = [.. result.Steps.Select(step => step with { Message = step.Status == "failed" ? message : null, Detail = null })] };
            }
            error = Error(error.Code, note + error.Message);
        }
        else if (error.Code == "CANCELLED" && result.Steps.Count > 0)
            error = Error(error.Code, error.Message + StoppedCreateNote);
        return result with { ExecutionId = id, StartDisposition = SsisStartDisposition.NotStarted, Error = error };
    }

    // Catalog validation messages can include supplied values. Preserve the error number and actionable
    // reason without copying SQL text, parameter names or values into either copy of a step failure.
    private static string StartRefusal(int number, string code) =>
        "SQL Server refused catalog.start_execution (Msg " + number.ToString(CultureInfo.InvariantCulture) + "). " + (code switch
        {
            "PERMISSION_DENIED" => "Check your permission to start the execution.",
            "WINDOWS_AUTH_REQUIRED" => SsisErrors.WindowsAuthRequired,
            "BLOCKED" => "Another session held a lock on the catalog.",
            "NO_DB_ACCESS" or "DATABASE_UNAVAILABLE" => "Check access to the catalog database.",
            _ => "Check the execution state, environment and required parameter values."
        });

    private SsisExecuteResult UnconfirmedStart(SsisExecuteResult result, long? id)
    {
        // A cancelled SQL call can still have started the package. Never repeat the generic cancellation or retry advice.
        var subject = id is long created ? "execution " + created.ToString(CultureInfo.InvariantCulture) : "the package";
        var error = Error(result.Error?.Code ?? "BACKEND_ERROR", "Could not confirm whether " + subject + " started. Check Operations before starting another run.");
        return result with
        {
            ExecutionId = id, StartDisposition = SsisStartDisposition.Unknown, Error = error with { Retryable = false },
            Steps = [.. result.Steps.Select(step => step with { Message = null, Detail = null })]
        };
    }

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

    /// <summary>Check identity and status together, both before Stop and on a refusal from the catalog.</summary>
    private async Task<(int? Status, SsisError? Refusal)> OperationAsync(SqlConnection connection, SsisActionDto action, CancellationToken token)
    {
        var operationId = action.OperationId!.Value;
        await using var command = connection.CreateCommand();
        command.CommandText = action.ExpectedExecution is null ? SsisSql.OperationPreflight : SsisSql.StopExecutionPreflight;
        command.CommandTimeout = 0;
        command.Parameters.Add(new SqlParameter("@operation_id", SqlDbType.BigInt) { Value = operationId });
        await using var reader = await command.ExecuteReaderAsync(token);
        if (!await reader.ReadAsync(token)) return (null, Unstoppable(operationId, null));
        var type = Convert.ToInt32(reader.GetValue(0), CultureInfo.InvariantCulture);
        var status = Convert.ToInt32(reader.GetValue(1), CultureInfo.InvariantCulture);
        var executionChanged = action.ExpectedExecution is { } expected && (reader.IsDBNull(2) || reader.IsDBNull(3) || reader.IsDBNull(4)
            || !MatchesExecution(expected, type, reader.GetString(2), reader.GetString(3), reader.GetString(4)));
        return (status, Unstoppable(operationId, (type, status), executionChanged));
    }

    internal static bool MatchesExecution(SsisExpectedExecution expected, int type, string folder, string project, string package) =>
        type == 200 && expected.Folder == folder && expected.Project == project && expected.Package == package;

    /// <summary>Why an operation cannot be stopped as it stands, or null when the catalog should be asked. A created execution
    /// that nobody started (a failed start, a script, another tool) never runs, so there is nothing to stop and no retry helps;
    /// pending ones are left to the catalog, which says whether it can stop them (it refuses with 27124 today).</summary>
    internal SsisError? Unstoppable(long operationId, (int Type, int Status)? row, bool executionChanged = false)
    {
        var subject = Subject(operationId);
        if (row is not { } found) return Error("NOT_FOUND", subject + " does not exist, or you may not read it (the catalog's retention cleanup may have removed it).");
        if (executionChanged) return Error("NOT_FOUND", subject + " is no longer the execution you selected. Refresh and select it again.");
        if (!catalog.StoppableOperationTypes.Contains(found.Type))
            return Error("NOT_SUPPORTED", subject + " cannot be stopped: its type is " + catalog.OperationTypes.GetValueOrDefault(found.Type, "unknown") + " (" + found.Type + "), and only executions and validations can be stopped.");
        if (catalog.FinalStatuses.Contains(found.Status)) return Error("ALREADY_FINAL", subject + " has already ended (" + Label(found.Status) + ").");
        if (found.Status == 8) return Error("ALREADY_FINAL", subject + " is already stopping.");
        if (found.Status == 1) return Error("NOT_STARTED", subject + " was created but has not been started, so there is nothing to stop.");
        if (found.Status is not (2 or 5)) return Error("NOT_SUPPORTED", subject + " has an unrecognized status. Refresh and check the operation.");
        return null;
    }

    /// <summary>What Stop leaves behind at Stop Operation's step: catalog.stop_operation records its own Stop operation (202,
    /// Running) before its transaction, and a cancelled statement never reaches the procedure's error path, so SQL Server rolls
    /// back the stop but that row stays Running until the catalog's startup procedure ends it (SSMS never cancels it).</summary>
    internal const string StoppedStopNote = " SQL Server rolled back the stop, but the SSIS Catalog may list the Stop operation it had recorded as Running until SQL Server restarts.";

    private string Label(int status) => catalog.OperationStatuses.GetValueOrDefault(status, "status " + status);

    private async Task<SsisExecuteResult> StopOperationAsync(SqlConnection connection, SsisActionDto action, SsisActionSpec spec, CancellationToken token)
    {
        var operationId = action.OperationId!.Value;
        using (var preflight = CancellationTokenSource.CreateLinkedTokenSource(token))
        {
            preflight.CancelAfter(Options.PreflightBudget);
            (int? Status, SsisError? Refusal) row;
            try { row = await OperationAsync(connection, action, preflight.Token); }
            catch (Exception error) when (error is OperationCanceledException or SqlException && preflight.IsCancellationRequested && !token.IsCancellationRequested)
            {
                return new([], 0, Error("TIMEOUT", "Checking " + Subject(operationId).ToLowerInvariant() + " took longer than " + (int)Options.PreflightBudget.TotalSeconds + " seconds. Try again."));
            }
            if (row.Refusal is { } refused) return new([], 0, refused);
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
            (int? Status, SsisError? Refusal) now;
            try
            {
                if (Options.BeforeReread is { } hook) await hook(token);
                now = await OperationAsync(connection, action, token);
            }
            // The catalog's refusal stands when the second look fails (a lock, a lost connection, Stop): the step still failed.
            catch (Exception failure) when (failure is SqlException or OperationCanceledException) { return null; }
            return now.Refusal ?? (now.Status == 5
                ? Error("NOT_RUNNING", Subject(operationId) + " has not started running yet (" + Label(5) + "); stop it once it runs.")
                : null);
        }, "stop " + Subject(operationId).ToLowerInvariant(), StoppedStopNote, token);
    }

    /// <summary>Runs the steps in order, one statement each: the first failure stops the rest, which are 'skipped'; Stop cancels
    /// the running statement, and earlier steps stay 'done'. <paramref name="explain"/> may turn a catalog error into a clearer
    /// value (null keeps the one mapped when the step failed). <paramref name="stopped"/> says what a cancelled step may leave.</summary>
    internal async Task<SsisExecuteResult> RunStepsAsync(SqlConnection? connection, List<(string Title, Func<Task> Run)> plan, Func<SqlException, Task<SsisError?>> explain,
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
                failure = Error("CANCELLED", "The action was stopped at \"" + title + "\"; SQL Server canceled that statement." + stopped + Completed(steps, "Stop"));
            }
            catch (SqlTypeException sqlType)
            {
                var value = Error("SQL_ERROR", sqlType.Message);
                steps.Add(new("failed", title, value.Message));
                var done = Completed(steps, "the failure");
                failure = done.Length == 0 ? value : Error(value.Code, value.Message + done);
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
            catch (Exception exception) when (!token.IsCancellationRequested || exception is not OperationCanceledException)
            {
                var value = Error("BACKEND_ERROR", "An unexpected error occurred while trying to " + doing + ".");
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
    internal const string CatalogConflict = "The catalog's properties changed since they were read (another session changed them). Refresh to read them again; your changes are kept.";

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

    // --- Folders, Environments, Variables, Clone, and Parameter Bindings ----------------------------------------------------

    internal SsisError? CatalogWriteError(SsisActionDto action, int number, string? activeVariableName = null)
    {
        var folder = action.TargetFolder ?? action.Folder ?? "";
        var environment = action.TargetEnvironment ?? action.Environment ?? "";
        var variable = activeVariableName ?? action.VariableName ?? "";
        var parameter = action.ParameterName ?? "";
        return number switch
        {
            27190 => Error("ALREADY_EXISTS", "Folder " + ScriptingErrors.Display(folder) + " already exists."),
            27157 or 27177 => Error("ALREADY_EXISTS", "Environment " + ScriptingErrors.Display(environment) + " already exists in folder " + ScriptingErrors.Display(folder) + "."),
            27173 => Error("ALREADY_EXISTS", "Variable " + ScriptingErrors.Display(variable) + " already exists in environment " + ScriptingErrors.Display(environment) + "."),
            27104 => Error("NOT_FOUND", "Folder " + ScriptingErrors.Display(folder) + " does not exist, or you do not have permission to change it."),
            27182 => Error("NOT_FOUND", "Environment " + ScriptingErrors.Display(environment) + " does not exist in folder " + ScriptingErrors.Display(folder) + ", or you do not have permission to change it."),
            27183 => Error("NOT_FOUND", "Variable " + ScriptingErrors.Display(variable) + " does not exist in environment " + ScriptingErrors.Display(environment) + "."),
            27176 => Error("NOT_FOUND", "Parameter " + ScriptingErrors.Display(parameter) + " does not exist in project " + ScriptingErrors.Display(action.Project ?? "") + ", or you do not have permission to change it."),
            27109 or 27194 => Error("NOT_FOUND", "Project " + ScriptingErrors.Display(action.Project ?? "") + " does not exist in folder " + ScriptingErrors.Display(folder) + ", or you do not have Modify permission on it."),
            _ => null
        };
    }

    private async Task<SsisExecuteResult> CreateFolderAsync(SqlConnection connection, SsisActionDto action, SsisActionSpec spec, CancellationToken token)
    {
        if (Options.BeforeWrite is { } hook) await hook(token);
        var template = SsisSql.WriteTemplates(spec.Verb)[0];
        return await RunStepsAsync(connection, [(spec.Steps[0], async () =>
        {
            await using var cmd = connection.CreateCommand();
            cmd.CommandText = template;
            cmd.CommandTimeout = 0;
            cmd.Parameters.Add(new SqlParameter("@folder_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.Folder });
            await cmd.ExecuteNonQueryAsync(token);
        })], error => Task.FromResult(CatalogWriteError(action, error.Number)), Doing(action), "", token);
    }

    private async Task<SsisExecuteResult> CreateEnvironmentAsync(SqlConnection connection, SsisActionDto action, SsisActionSpec spec, CancellationToken token)
    {
        if (Options.BeforeWrite is { } hook) await hook(token);
        var template = SsisSql.WriteTemplates(spec.Verb)[0];
        return await RunStepsAsync(connection, [(spec.Steps[0], async () =>
        {
            await using var cmd = connection.CreateCommand();
            cmd.CommandText = template;
            cmd.CommandTimeout = 0;
            cmd.Parameters.Add(new SqlParameter("@folder_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.Folder });
            cmd.Parameters.Add(new SqlParameter("@environment_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.Environment });
            cmd.Parameters.Add(new SqlParameter("@environment_description", SqlDbType.NVarChar, catalog.Limit("description")) { Value = (object?)action.Description ?? DBNull.Value });
            await cmd.ExecuteNonQueryAsync(token);
        })], error => Task.FromResult(CatalogWriteError(action, error.Number)), Doing(action), "", token);
    }

    private async Task<SsisExecuteResult> DeleteEnvironmentAsync(SqlConnection connection, SsisActionDto action, SsisActionSpec spec, CancellationToken token)
    {
        if (Options.BeforeWrite is { } hook) await hook(token);
        var template = SsisSql.WriteTemplates(spec.Verb)[0];
        return await RunStepsAsync(connection, [(spec.Steps[0], async () =>
        {
            await using var cmd = connection.CreateCommand();
            cmd.CommandText = template;
            cmd.CommandTimeout = 0;
            cmd.Parameters.Add(new SqlParameter("@folder_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.Folder });
            cmd.Parameters.Add(new SqlParameter("@environment_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.Environment });
            await cmd.ExecuteNonQueryAsync(token);
        })], error => Task.FromResult(CatalogWriteError(action, error.Number)), Doing(action), "", token);
    }

    private async Task<SsisExecuteResult> CreateEnvironmentVariableAsync(SqlConnection connection, SsisActionDto action, SsisActionSpec spec, CancellationToken token)
    {
        var typedValue = ConvertVariant(action.DataType!, action.Value!, action.VariableName);
        if (Options.BeforeWrite is { } hook) await hook(token);
        var template = SsisSql.WriteTemplates(spec.Verb)[0];
        return await RunStepsAsync(connection, [(spec.Steps[0], async () =>
        {
            await using var cmd = connection.CreateCommand();
            cmd.CommandText = template;
            cmd.CommandTimeout = 0;
            cmd.Parameters.Add(new SqlParameter("@folder_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.Folder });
            cmd.Parameters.Add(new SqlParameter("@environment_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.Environment });
            cmd.Parameters.Add(new SqlParameter("@variable_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.VariableName });
            cmd.Parameters.Add(new SqlParameter("@data_type", SqlDbType.NVarChar, 128) { Value = action.DataType });
            cmd.Parameters.Add(new SqlParameter("@sensitive", SqlDbType.Bit) { Value = action.Sensitive!.Value });
            cmd.Parameters.Add(new SqlParameter("@value", SqlDbType.Variant) { Value = typedValue });
            cmd.Parameters.Add(new SqlParameter("@description", SqlDbType.NVarChar, catalog.Limit("description")) { Value = (object?)action.Description ?? DBNull.Value });
            await cmd.ExecuteNonQueryAsync(token);
        })], error => Task.FromResult(CatalogWriteError(action, error.Number)), Doing(action), "", token);
    }

    private async Task<SsisExecuteResult> SetEnvironmentVariableValueAsync(SqlConnection connection, SsisActionDto action, SsisActionSpec spec, CancellationToken token)
    {
        var typedValue = ConvertVariant(action.DataType!, action.Value!, action.VariableName);
        if (Options.BeforeWrite is { } hook) await hook(token);
        var template = SsisSql.WriteTemplates(spec.Verb)[0];
        return await RunStepsAsync(connection, [(spec.Steps[0], async () =>
        {
            await using var cmd = connection.CreateCommand();
            cmd.CommandText = template;
            cmd.CommandTimeout = 0;
            cmd.Parameters.Add(new SqlParameter("@folder_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.Folder });
            cmd.Parameters.Add(new SqlParameter("@environment_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.Environment });
            cmd.Parameters.Add(new SqlParameter("@variable_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.VariableName });
            cmd.Parameters.Add(new SqlParameter("@value", SqlDbType.Variant) { Value = typedValue });
            await cmd.ExecuteNonQueryAsync(token);
        })], error => Task.FromResult(CatalogWriteError(action, error.Number)), Doing(action), "", token);
    }

    private async Task<SsisExecuteResult> SetEnvironmentVariablePropertyAsync(SqlConnection connection, SsisActionDto action, SsisActionSpec spec, CancellationToken token)
    {
        if (Options.BeforeWrite is { } hook) await hook(token);
        var template = SsisSql.WriteTemplates(spec.Verb)[0];
        return await RunStepsAsync(connection, [(spec.Steps[0], async () =>
        {
            await using var cmd = connection.CreateCommand();
            cmd.CommandText = template;
            cmd.CommandTimeout = 0;
            cmd.Parameters.Add(new SqlParameter("@folder_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.Folder });
            cmd.Parameters.Add(new SqlParameter("@environment_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.Environment });
            cmd.Parameters.Add(new SqlParameter("@variable_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.VariableName });
            cmd.Parameters.Add(new SqlParameter("@property_name", SqlDbType.NVarChar, 128) { Value = action.PropertyName });
            cmd.Parameters.Add(new SqlParameter("@property_value", SqlDbType.NVarChar, catalog.Limit("description")) { Value = action.PropertyValue });
            await cmd.ExecuteNonQueryAsync(token);
        })], error => Task.FromResult(CatalogWriteError(action, error.Number)), Doing(action), "", token);
    }

    private async Task<SsisExecuteResult> SetEnvironmentVariableProtectionAsync(SqlConnection connection, SsisActionDto action, SsisActionSpec spec, CancellationToken token)
    {
        if (Options.BeforeWrite is { } hook) await hook(token);
        var template = SsisSql.WriteTemplates(spec.Verb)[0];
        return await RunStepsAsync(connection, [(spec.Steps[0], async () =>
        {
            await using var cmd = connection.CreateCommand();
            cmd.CommandText = template;
            cmd.CommandTimeout = 0;
            cmd.Parameters.Add(new SqlParameter("@folder_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.Folder });
            cmd.Parameters.Add(new SqlParameter("@environment_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.Environment });
            cmd.Parameters.Add(new SqlParameter("@variable_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.VariableName });
            cmd.Parameters.Add(new SqlParameter("@sensitive", SqlDbType.Bit) { Value = action.Sensitive!.Value });
            await cmd.ExecuteNonQueryAsync(token);
        })], error => Task.FromResult(CatalogWriteError(action, error.Number)), Doing(action), "", token);
    }

    private async Task<SsisExecuteResult> DeleteEnvironmentVariableAsync(SqlConnection connection, SsisActionDto action, SsisActionSpec spec, CancellationToken token)
    {
        if (Options.BeforeWrite is { } hook) await hook(token);
        var template = SsisSql.WriteTemplates(spec.Verb)[0];
        return await RunStepsAsync(connection, [(spec.Steps[0], async () =>
        {
            await using var cmd = connection.CreateCommand();
            cmd.CommandText = template;
            cmd.CommandTimeout = 0;
            cmd.Parameters.Add(new SqlParameter("@folder_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.Folder });
            cmd.Parameters.Add(new SqlParameter("@environment_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.Environment });
            cmd.Parameters.Add(new SqlParameter("@variable_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.VariableName });
            await cmd.ExecuteNonQueryAsync(token);
        })], error => Task.FromResult(CatalogWriteError(action, error.Number)), Doing(action), "", token);
    }

    private async Task<SsisExecuteResult> CloneEnvironmentAsync(SqlConnection connection, SsisActionDto action, SsisActionSpec spec, CancellationToken token)
    {
        // Convert all variables up front so invalid types fail before creating the target environment.
        var converted = new List<(SsisCloneVariableDto Variable, object TypedValue)>(action.Variables!.Count);
        foreach (var v in action.Variables) converted.Add((v, ConvertVariant(v.DataType, v.Value, v.Name)));
        if (Options.BeforeWrite is { } hook) await hook(token);
        var templates = SsisSql.WriteTemplates(spec.Verb);
        string? currentVariable = null;
        var plan = new List<(string Title, Func<Task> Run)>
        {
            ("Create environment " + ScriptingErrors.Display(action.TargetEnvironment!), async () =>
            {
                currentVariable = null;
                await using var cmd = connection.CreateCommand();
                cmd.CommandText = templates[0];
                cmd.CommandTimeout = 0;
                cmd.Parameters.Add(new SqlParameter("@folder_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.TargetFolder });
                cmd.Parameters.Add(new SqlParameter("@environment_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.TargetEnvironment });
                cmd.Parameters.Add(new SqlParameter("@environment_description", SqlDbType.NVarChar, catalog.Limit("description")) { Value = (object?)action.Description ?? DBNull.Value });
                await cmd.ExecuteNonQueryAsync(token);
            })
        };
        foreach (var (variable, typedValue) in converted)
        {
            var capturedVar = variable;
            var capturedVal = typedValue;
            plan.Add(("Create variable " + ScriptingErrors.Display(capturedVar.Name), async () =>
            {
                currentVariable = capturedVar.Name;
                await using var cmd = connection.CreateCommand();
                cmd.CommandText = templates[1];
                cmd.CommandTimeout = 0;
                cmd.Parameters.Add(new SqlParameter("@folder_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.TargetFolder });
                cmd.Parameters.Add(new SqlParameter("@environment_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.TargetEnvironment });
                cmd.Parameters.Add(new SqlParameter("@variable_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = capturedVar.Name });
                cmd.Parameters.Add(new SqlParameter("@data_type", SqlDbType.NVarChar, 128) { Value = capturedVar.DataType });
                cmd.Parameters.Add(new SqlParameter("@sensitive", SqlDbType.Bit) { Value = capturedVar.Sensitive });
                cmd.Parameters.Add(new SqlParameter("@value", SqlDbType.Variant) { Value = capturedVal });
                cmd.Parameters.Add(new SqlParameter("@description", SqlDbType.NVarChar, catalog.Limit("description")) { Value = (object?)capturedVar.Description ?? DBNull.Value });
                await cmd.ExecuteNonQueryAsync(token);
            }));
        }
        return await RunStepsAsync(connection, plan, error => Task.FromResult(CatalogWriteError(action, error.Number, currentVariable)), Doing(action),
            " Steps completed before Stop stay in the catalog (SSISDB has no outer transaction across environment steps).", token);
    }

    private async Task<SsisExecuteResult> SetObjectParameterValueAsync(SqlConnection connection, SsisActionDto action, SsisActionSpec spec, CancellationToken token)
    {
        object paramValue = action.ValueType == "R"
            ? action.Value!
            : ConvertVariant(action.DataType!, action.Value!, action.ParameterName);
        if (Options.BeforeWrite is { } hook) await hook(token);
        var template = SsisSql.WriteTemplates(spec.Verb)[0];
        return await RunStepsAsync(connection, [(spec.Steps[0], async () =>
        {
            await using var cmd = connection.CreateCommand();
            cmd.CommandText = template;
            cmd.CommandTimeout = 0;
            cmd.Parameters.Add(new SqlParameter("@object_type", SqlDbType.SmallInt) { Value = (short)action.ObjectType!.Value });
            cmd.Parameters.Add(new SqlParameter("@folder_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.Folder });
            cmd.Parameters.Add(new SqlParameter("@project_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.Project });
            cmd.Parameters.Add(new SqlParameter("@parameter_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.ParameterName });
            cmd.Parameters.Add(new SqlParameter("@parameter_value", SqlDbType.Variant) { Value = paramValue });
            cmd.Parameters.Add(new SqlParameter("@object_name", SqlDbType.NVarChar, catalog.Limit("packageName")) { Value = action.ObjectType == 30 ? action.Package : DBNull.Value });
            cmd.Parameters.Add(new SqlParameter("@value_type", SqlDbType.Char, 1) { Value = action.ValueType });
            await cmd.ExecuteNonQueryAsync(token);
        })], error => Task.FromResult(CatalogWriteError(action, error.Number)), Doing(action), "", token);
    }

    private async Task<SsisExecuteResult> ClearObjectParameterValueAsync(SqlConnection connection, SsisActionDto action, SsisActionSpec spec, CancellationToken token)
    {
        if (Options.BeforeWrite is { } hook) await hook(token);
        var template = SsisSql.WriteTemplates(spec.Verb)[0];
        return await RunStepsAsync(connection, [(spec.Steps[0], async () =>
        {
            await using var cmd = connection.CreateCommand();
            cmd.CommandText = template;
            cmd.CommandTimeout = 0;
            cmd.Parameters.Add(new SqlParameter("@object_type", SqlDbType.SmallInt) { Value = (short)action.ObjectType!.Value });
            cmd.Parameters.Add(new SqlParameter("@folder_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.Folder });
            cmd.Parameters.Add(new SqlParameter("@project_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.Project });
            cmd.Parameters.Add(new SqlParameter("@parameter_name", SqlDbType.NVarChar, catalog.Limit("name")) { Value = action.ParameterName });
            cmd.Parameters.Add(new SqlParameter("@object_name", SqlDbType.NVarChar, catalog.Limit("packageName")) { Value = action.ObjectType == 30 ? action.Package : DBNull.Value });
            await cmd.ExecuteNonQueryAsync(token);
        })], error => Task.FromResult(CatalogWriteError(action, error.Number)), Doing(action), "", token);
    }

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
            var clrOutcome = await RunEnableClrAsync(titles[0], decided.Steps.Skip(1), steps,
                () => RunAsync(connection, SsisCreateSql.EnableClr, [], token),
                sql => Mapped(sql, "master", "the server", "enable CLR integration"), token);
            if (clrOutcome is not null) return clrOutcome;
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
                await DatabaseSwitch.UseAsync(connection, name, token);
                try { await RunAsync(connection, SsisCreateSql.MasterKey, [SsisCreate.Name("@password", action.Password)], token); }
                finally { if (connection.State == ConnectionState.Open) await DatabaseSwitch.UseAsync(connection, "master", CancellationToken.None); }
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
                await DatabaseSwitch.UseAsync(connection, name, token);
                try { await RunAsync(connection, SsisCreateSql.CleanupUser, [], token); }
                finally { if (connection.State == ConnectionState.Open) await DatabaseSwitch.UseAsync(connection, "master", CancellationToken.None); }
                await RunAsync(connection, SsisCreateSql.CleanupGrant, [], token);
                await RunAsync(connection, SsisCreateSql.MaintenanceJob, [], token);
            }
        };
        var plan = decided.Steps.Where(title => title != titles[0]).Select(title => (Title: title, Run: runners[title])).ToList();
        return await RunCreateStepsAsync(connection, name, facts.Version, decided.EnableClr, steps, plan, created, Mapped, token);
    }

    internal async Task<SsisExecuteResult?> RunEnableClrAsync(string title, IEnumerable<string> remainingTitles, List<ActionStepDto> steps, Func<Task> run, Func<SqlException, SsisError> mapped, CancellationToken token)
    {
        try
        {
            token.ThrowIfCancellationRequested();
            await run();
            steps.Add(new("done", title));
            return null;
        }
        catch (Exception exception) when (token.IsCancellationRequested && exception is SqlException or OperationCanceledException)
        {
            steps.Add(new("cancelled", title));
            return new(steps, 0, Error("CANCELLED", "Create Catalog was stopped at \"" + title + "\"; SQL Server canceled that statement, so CLR integration may or may not be enabled. Nothing else changed."));
        }
        catch (SqlException sql)
        {
            var value = mapped(sql);
            steps.Add(new("failed", title, value.Message));
            return new([.. steps, .. remainingTitles.Select(next => new ActionStepDto("skipped", next))], 0, value);
        }
        catch (Exception exception) when (!token.IsCancellationRequested || exception is not OperationCanceledException)
        {
            var value = Error("BACKEND_ERROR", "An unexpected error occurred while trying to enable CLR integration.");
            steps.Add(new("failed", title, value.Message));
            return new([.. steps, .. remainingTitles.Select(next => new ActionStepDto("skipped", next))], 0, value);
        }
    }

    internal async Task<SsisExecuteResult> RunCreateStepsAsync(SqlConnection connection, string name, string version, bool clrEnabled, List<ActionStepDto> steps,
        List<(string Title, Func<Task> Run)> plan, CreatedObjects created, Func<SqlException, string, string, string, SsisError> mapped, CancellationToken token)
    {
        var clr = clrEnabled ? " CLR integration stays enabled." : "";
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
                var (failure, left) = await RemoveAsync(connection, name, created, restoring, version);
                steps.Add(SsisCreate.CleanupStep(catalog, failure));
                var cancelled = restoring ? "; SQL Server canceled the restore, which had not ended " + (int)Options.RestoreStop.TotalSeconds + " seconds after Stop."
                    : exception is SqlException ? "; SQL Server canceled that statement." : ".";
                return new(steps, 0, Error("CANCELLED", "Create Catalog was stopped at \"" + title + "\"" + cancelled + SsisCreate.Outcome(catalog, name, left, failure, clrEnabled)));
            }
            catch (SqlException sql)
            {
                var exists = sql.Number == 27135;
                var value = exists ? Error("CATALOG_EXISTS", "There already exists a catalog (" + name + "), and only one catalog is supported on a server.")
                    : mapped(sql, name, "the SSIS Catalog", "create the SSIS Catalog");
                steps.Add(new("failed", title, value.Message));
                steps.AddRange(plan.Skip(index + 1).Select(item => new ActionStepDto("skipped", item.Title)));
                // A refused restore made nothing; a failed one may have left the database restoring, which only this restore made.
                if (exists) return new(steps, 0, value);
                var (failure, left) = await RemoveAsync(connection, name, created, restoring: !created.Recovered, version);
                steps.Add(SsisCreate.CleanupStep(catalog, failure));
                return new(steps, 0, Error(value.Code, value.Message + SsisCreate.Outcome(catalog, name, left, failure, clrEnabled)));
            }
            catch (Exception exception) when (!token.IsCancellationRequested || exception is not OperationCanceledException)
            {
                var value = Error("BACKEND_ERROR", "An unexpected error occurred while trying to create the SSIS Catalog.");
                steps.Add(new("failed", title, value.Message));
                steps.AddRange(plan.Skip(index + 1).Select(item => new ActionStepDto("skipped", item.Title)));
                if (!created.Restored)
                    return new(steps, 0, Error(value.Code, value.Message + (steps.Any(step => step.Status == "done") ? clr : "")));
                var (failure, left) = await RemoveAsync(connection, name, created, restoring: !created.Recovered, version);
                steps.Add(SsisCreate.CleanupStep(catalog, failure));
                return new(steps, 0, Error(value.Code, value.Message + SsisCreate.Outcome(catalog, name, left, failure, clrEnabled)));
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
            catch (Exception) { failures.Add("an unexpected error occurred"); return false; }
        }
        await Try(SsisCreateSql.CleanupPrologue, []);
        try { if (connection.Database != "master") await DatabaseSwitch.UseAsync(connection, "master", CancellationToken.None); }
        catch (SqlException error) { return (error.Message, [.. plan.Select(item => item.Command)]); }
        catch (Exception) { return ("an unexpected error occurred", [.. plan.Select(item => item.Command)]); }
        foreach (var (command, parameters) in plan) if (!await Try(command, parameters)) left.Add(command);
        if (restoring && created.Restored && !left.Contains(SsisCreateSql.DropDatabase))
        {
            try
            {
                await using var read = Command(connection, SsisCreateSql.CatalogState, [SsisCreate.Name("@catalog", name)]);
                if (await read.ExecuteScalarAsync(CancellationToken.None) is not (null or DBNull))
                {
                    failures.Add("the " + name + " database is online: its restore ended as SQL Server canceled it, or another session made it");
                    left.Add(SsisCreateSql.DropDatabase);
                }
            }
            catch (SqlException error) { failures.Add(error.Message); left.Add(SsisCreateSql.DropDatabase); }
            catch (Exception) { failures.Add("an unexpected error occurred"); left.Add(SsisCreateSql.DropDatabase); }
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

    private const int MaxCompletedSummarySteps = 5;

    private static string Completed(List<ActionStepDto> steps, string before)
    {
        var done = steps.Where(step => step.Status == "done").Select(step => step.Title).ToList();
        if (done.Count == 0) return "";
        if (done.Count <= MaxCompletedSummarySteps) return " Completed before " + before + ": " + string.Join(", ", done) + ".";
        return " Completed " + done.Count.ToString(CultureInfo.InvariantCulture) + " steps before " + before + " ("
            + string.Join(", ", done.Take(MaxCompletedSummarySteps)) + ", +" + (done.Count - MaxCompletedSummarySteps).ToString(CultureInfo.InvariantCulture) + " more).";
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
