using System.Diagnostics;
using System.Text.Json;
using Microsoft.Data.SqlClient;
using Varia.Backend.Explorer;
using Varia.Backend.Protocol;
using Varia.Backend.Ssis;

namespace Varia.Backend.Tests;

/// <summary>Offline checks of PR S-A, ssis.execute: the catalogue's verbs, the write templates and their lint (which catches
/// what it exists for), request validation and dispatch, Stop Operation's refusals, and the action service's refusals before
/// it connects, its own connection, gates, Stop and disconnect, with a fake host that never reaches a server.</summary>
internal static class SsisActionChecks
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull,
        UnmappedMemberHandling = System.Text.Json.Serialization.JsonUnmappedMemberHandling.Disallow
    };
    private const long MaxSafeInteger = 9_007_199_254_740_991;

    public static async Task RunAsync(Action<bool, string> check)
    {
        Catalog(check);
        Lint(check);
        await ValidationAsync(check);
        Refusals(check);
        await ReferencesAsync(check);
        await RefusedFirstAsync(check);
        await GatesAsync(check);
        ExecutePackageOffline(check);
        await LaunchEvidenceAsync(check);
        await EnvironmentAndBindingsOfflineAsync(check);
        await StepHardeningAsync(check);
    }

    private static SsisExecuteArgs Stop(long? operationId = 42, string? connectionId = null, string? revision = null) =>
        new(connectionId ?? Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), new SsisActionDto("stopOperation", operationId), revision);

    private static void Catalog(Action<bool, string> check)
    {
        var catalog = SsisCatalog.Current;
        var stop = catalog.Action("stopOperation");
        var exec = catalog.Action("executePackage");
        check(catalog.Actions.Select(action => action.Verb).SequenceEqual([
                "stopOperation", "configureCatalog", "createCatalog", "addReference", "removeReference", "executePackage",
                "createFolder", "createEnvironment", "deleteEnvironment", "createEnvironmentVariable",
                "setEnvironmentVariableValue", "setEnvironmentVariableProperty", "setEnvironmentVariableProtection", "deleteEnvironmentVariable",
                "cloneEnvironment", "setObjectParameterValue", "clearObjectParameterValue"
            ]) && stop is { Title: "Stop Operation", Revision: false, WindowsAuthOnBox: true, Server: false }
            && stop.Steps.SequenceEqual(["Stop the operation"]) && stop.Procedures.SequenceEqual(["stop_operation"]) && catalog.Action("startExecution") is null
            && exec is { Title: "Execute Package", Revision: false, WindowsAuthOnBox: true, Server: false }
            && exec.Procedures.SequenceEqual(["create_execution", "set_execution_parameter_value", "set_execution_property_override_value", "start_execution"])
            && !catalog.Retryable("ALREADY_EXISTS"),
            "the embedded catalogue's ssis.execute verbs: Stop Operation, Configure Catalog, Create Catalog, Add/Remove Reference, Execute Package, and Environment/Folder/Variable/Clone/Parameter Binding actions");
        check(catalog.StoppableOperationTypes.Order().SequenceEqual([200, 300, 301]) && catalog.FinalStatuses.Order().SequenceEqual([3, 4, 6, 7, 9]) && catalog.OpenStatuses.Order().SequenceEqual([1, 2, 5, 8])
            && !catalog.Retryable("WINDOWS_AUTH_REQUIRED") && !catalog.Retryable("ALREADY_FINAL") && !catalog.Retryable("NOT_STARTED") && catalog.Retryable("NOT_RUNNING") && catalog.Retryable("CANCELLED"),
            "Stop Operation applies to executions and validations; the catalogue's open and final statuses and the write error codes come from the catalogue");
        check(catalog.Limit("writePerConnection") == 1 && catalog.Limit("writeTotal") == 2 && catalog.Limit("registeredWrites") == 64 && catalog.Limit("preflightLockTimeoutMs") == 10_000
            && catalog.Limit("preflightMs") == 25_000 && catalog.Limit("stopGraceMs") == 10_000 && new SsisOptions() is { WritePerConnection: 1, WriteTotal: 2, MaxRegisteredWrites: 64 } options
            && options.PreflightBudget == TimeSpan.FromSeconds(25) && options.StopGrace == TimeSpan.FromSeconds(10) && !options.IgnoreSqlAuthentication && options.BeforeWrite is null,
            "the write path's bounds are the catalogue's (D-ssis 10): 1 write per connection, 2 in all, 64 registered, a 10 s preflight lock timeout within 25 s, 10 s of grace after Stop");
    }

    private static void Lint(Action<bool, string> check)
    {
        var problems = SsisCatalog.Current.Actions.Where(spec => !spec.Server).SelectMany(spec => SsisSql.WriteTemplates(spec.Verb).SelectMany(text => SsisSql.LintWrite(text, spec.Procedures).Select(problem => spec.Verb + ": " + problem))).ToList();
        var templates = SsisCatalog.Current.Actions.Where(spec => !spec.Server).ToDictionary(spec => spec.Verb, spec => SsisSql.WriteTemplates(spec.Verb).Count);
        check(problems.Count == 0 && templates.All(pair => pair.Value == (pair.Key == "configureCatalog" ? 1 : pair.Key == "executePackage" ? 6 : SsisCatalog.Current.Action(pair.Key)!.Steps.Count)),
            "every verb's write templates pass the write lint: " + string.Join("; ", problems));
        check(SsisSql.All(SsisCatalog.Current.Views).Any(item => item.Id == "operationPreflight" && item.Text == SsisSql.OperationPreflight && SsisSql.Lint(item.Text, item.List).Count == 0)
            && SsisSql.All(SsisCatalog.Current.Views).Any(item => item.Id == "stopExecutionPreflight" && item.Text == SsisSql.StopExecutionPreflight && SsisSql.Lint(item.Text, item.List).Count == 0)
            && SsisSql.OperationPreflight.StartsWith("SET LOCK_TIMEOUT 10000;\n", StringComparison.Ordinal) && SsisSql.WriteTemplates("stopOperation")[0].StartsWith("SET LOCK_TIMEOUT -1;\n", StringComparison.Ordinal)
            && SsisSql.ActionPrologue.Contains("READ COMMITTED;", StringComparison.Ordinal) && SsisSql.ActionPrologue.Contains("LOCK_TIMEOUT -1", StringComparison.Ordinal)
            && !SsisSql.ActionPrologue.Contains("XACT_ABORT", StringComparison.Ordinal),
            "the preflight is a read that passes the read lint with LOCK_TIMEOUT 10000; the write waits for locks (-1) at READ COMMITTED, and leaves XACT_ABORT to the catalog's procedures, as SSMS does");
        string[] Problems(string text) => [.. SsisSql.LintWrite(text, ["stop_operation"])];
        var caught = new (string Text, string Expected)[]
        {
            ("EXEC [catalog].[start_execution] @execution_id = @id;", "calls catalog.start_execution, which its verb does not allow"),
            ("EXEC @start_result = @procedure;", "runs dynamic SQL"),
            ("EXEC @start_result = [catalog].[start_execution] @execution_id = @id;", "calls catalog.start_execution, which its verb does not allow"),
            ("EXEC [dbo].[stop_operation] @operation_id = @operation_id;", "calls [dbo].[stop_operation], which is not a catalog procedure"),
            ("EXEC catalog.stop_operation @operation_id = @operation_id;", "calls catalog.stop_operation, which is not a catalog procedure"),
            ("EXEC sp_executesql @stmt;", "runs dynamic SQL"),
            ("EXEC (@stmt);", "runs dynamic SQL"),
            ("EXECUTE @procedure;", "runs dynamic SQL"),
            ("EXEC [catalog].[stop_operation] @operation_id = @operation_id; UPDATE [catalog].[operations] SET status = 3;", "writes on its own: UPDATE"),
            ("EXEC [catalog].[stop_operation] @operation_id = @operation_id; SELECT 1.UPDATE [catalog].[operations] SET status = 3;", "glues a word to the number 1.UPDATE"),
            ("EXEC [catalog].[stop_operation] @operation_id = @operation_id; DROP TABLE [catalog].[operations];", "writes on its own: DROP"),
            ("EXEC [catalog].[stop_operation] @operation_id = N'1';", "has the literal N'1'"),
            ("EXEC [catalog].[stop_operation] @operation_id = @operation_id; -- SYNCHRONIZED", "names SYNCHRONIZED"),
            ("SELECT OBJECT_ID(N'x'); EXEC [catalog].[stop_operation] @operation_id = @operation_id;", "uses OBJECT_ID("),
            ("SELECT 1;", "calls no catalog procedure")
        };
        var missed = caught.Where(item => !Problems(item.Text).Contains(item.Expected)).Select(item => item.Expected + " in " + item.Text + " (" + string.Join("; ", Problems(item.Text)) + ")").ToList();
        check(missed.Count == 0, "the write lint rejects other procedures, unbracketed or non-catalog names, dynamic SQL, DML and DDL of its own, literals, SYNCHRONIZED, metadata built-ins and a template that calls nothing: "
            + string.Join("; ", missed));
    }

    private static async Task ValidationAsync(Action<bool, string> check)
    {
        using var reads = new SsisService(new SsisChecks.FakeHost());
        using var service = new SsisActionService(new SsisChecks.FakeHost(), reads);
        string Code(SsisExecuteArgs args)
        {
            try { service.Validate(args); return "ok"; }
            catch (RequestException error) { return error.Code; }
        }
        var revision = new string('a', 64);
        var cases = new (SsisExecuteArgs Args, string Expected)[]
        {
            (Stop(), "ok"), (Stop(1), "ok"), (Stop(MaxSafeInteger), "ok"),
            (Stop() with { Action = new("stopOperation", 42, ExpectedExecution: new("F", "P", "Daily.dtsx")) }, "ok"),
            (Stop() with { Action = new("stopOperation", 42, ExpectedExecution: new("", "P", "Daily.dtsx")) }, "INVALID_PARAMS"),
            (Stop() with { Action = new("stopOperation", 42, ExpectedExecution: new("F", "P\0", "Daily.dtsx")) }, "INVALID_PARAMS"),
            (Stop() with { Action = new("stopOperation", 42, ExpectedExecution: new("F", "P", new string('p', 261))) }, "INVALID_PARAMS"),
            (Stop() with { Action = new("createFolder", Folder: "F", ExpectedExecution: new("F", "P", "Daily.dtsx")) }, "INVALID_PARAMS"),
            (Stop(0), "INVALID_PARAMS"), (Stop(-1), "INVALID_PARAMS"), (Stop(MaxSafeInteger + 1), "INVALID_PARAMS"), (Stop(null), "INVALID_PARAMS"),
            (Stop() with { Action = new("startExecution", 42) }, "INVALID_PARAMS"), (Stop() with { Action = null! }, "INVALID_PARAMS"), (Stop() with { Action = new(null!, 42) }, "INVALID_PARAMS"),
            (Stop(revision: revision), "INVALID_PARAMS"), (Stop(revision: "x"), "INVALID_PARAMS"),
            (Stop() with { ConnectionId = "x" }, "INVALID_PARAMS"), (Stop() with { RequestId = "y" }, "INVALID_PARAMS")
        };
        var wrong = cases.Where(item => Code(item.Args) != item.Expected).Select(item => JsonSerializer.Serialize(item.Args, Json) + " " + Code(item.Args)).ToList();
        check(wrong.Count == 0, "ssis.execute accepts Stop Operation with an id from 1 to 2^53 - 1, and refuses other ids, unknown verbs, a revision Stop Operation does not take, and bad ids: " + string.Join("; ", wrong));

        using var sql = new SqlService();
        async Task<string> Dispatch(string body)
        {
            try { await sql.DispatchAsync("ssis.execute", JsonDocument.Parse(body).RootElement, Json); return "ok"; }
            catch (RequestException error) { return error.Code; }
            catch (JsonException) { return "JSON"; }
        }
        var ids = "\"connectionId\":\"" + Guid.NewGuid() + "\",\"requestId\":\"" + Guid.NewGuid() + "\"";
        var codes = new[]
        {
            await Dispatch("{" + ids + ",\"action\":{\"verb\":\"stopOperation\",\"operationId\":42}}"),
            await Dispatch("{" + ids + ",\"action\":{\"verb\":\"stopOperation\",\"operationId\":0}}"),
            await Dispatch("{" + ids + ",\"action\":{\"verb\":\"stopOperation\",\"operationId\":42,\"synchronized\":true}}"),
            await Dispatch("{" + ids + ",\"action\":{\"verb\":\"stopOperation\",\"operationId\":42},\"extra\":1}")
        };
        check(sql.LaneOf("ssis.execute") == RequestLane.Ssis && sql.Methods.Contains("ssis.execute") && SqlService.MethodNames.Contains("ssis.execute") && sql.AnswersStop("ssis.execute")
            && sql.AnswersStop("actions.execute") && !sql.AnswersStop("ssis.describe") && !sql.AnswersStop("explorer.children")
            && sql.Sensitive("ssis.execute") && sql.Sensitive("connections.connect") && !sql.Sensitive("ssis.describe") && !sql.Sensitive("query.execute")
            && codes.SequenceEqual(["NOT_CONNECTED", "INVALID_PARAMS", "JSON", "JSON"]),
            "ssis.execute runs on the ssis lane, answers Stop itself, is zeroed as sensitive, rejects unknown members, and checks its action before the connection: " + string.Join(", ", codes));
    }

    private static void Refusals(Action<bool, string> check)
    {
        using var reads = new SsisService(new SsisChecks.FakeHost());
        using var service = new SsisActionService(new SsisChecks.FakeHost(), reads);
        var cases = new ((int Type, int Status)? Row, string? Code, string Text)[]
        {
            (null, "NOT_FOUND", "Operation 42 does not exist, or you may not read it"),
            ((101, 2), "NOT_SUPPORTED", "its type is Deploy project (101)"), ((1000, 2), "NOT_SUPPORTED", "Configure catalog (1000)"), ((999, 2), "NOT_SUPPORTED", "unknown (999)"),
            ((200, 7), "ALREADY_FINAL", "has already ended (Succeeded)"), ((300, 4), "ALREADY_FINAL", "(Failed)"), ((200, 3), "ALREADY_FINAL", "(Canceled)"), ((301, 6), "ALREADY_FINAL", "(Ended unexpectedly)"),
            ((200, 9), "ALREADY_FINAL", "(Completed)"), ((200, 8), "ALREADY_FINAL", "is already stopping"),
            ((200, 1), "NOT_STARTED", "Operation 42 was created but has not been started, so there is nothing to stop."),
            ((200, 99), "NOT_SUPPORTED", "unrecognized status"),
            ((200, 2), null, ""), ((300, 2), null, ""), ((301, 2), null, ""), ((200, 5), null, "")
        };
        var wrong = cases.Where(item => service.Unstoppable(42, item.Row) is var error && (error?.Code != item.Code || error is not null && !error.Message.Contains(item.Text, StringComparison.Ordinal)))
            .Select(item => item.Row + " " + JsonSerializer.Serialize(service.Unstoppable(42, item.Row), Json)).ToList();
        check(wrong.Count == 0, "Stop Operation's preflight refuses an operation it cannot see, one that is not an execution or validation, one that has ended or is stopping, "
            + "and a created one nobody started (NOT_STARTED, which no retry helps), and leaves running and pending ones to the catalog: " + string.Join("; ", wrong));

        check(service.Unstoppable(42, (200, 2), executionChanged: true) is
            { Code: "NOT_FOUND", Message: "Operation 42 is no longer the execution you selected. Refresh and select it again." },
            "a readable row at the wrong path identifies a changed execution without disclosing its new path");
        var expected = new SsisExpectedExecution("F", "P", "Daily.dtsx");
        check(SsisActionService.MatchesExecution(expected, 200, "F", "P", "Daily.dtsx")
            && !SsisActionService.MatchesExecution(expected, 301, "F", "P", "Daily.dtsx")
            && !SsisActionService.MatchesExecution(expected, 200, "f", "P", "Daily.dtsx")
            && !SsisActionService.MatchesExecution(expected, 200, "F", "p", "Daily.dtsx")
            && !SsisActionService.MatchesExecution(expected, 200, "F", "P", "daily.dtsx"),
            "a guarded Stop binds to an execution with the exact catalog path, independent of SQL collation");

        // A connection lost before the step is sent changed nothing; once the step runs, its outcome is unknown.
        var lost = ConnectionFailureChecks.Sql(10054, 0, 20, "sql.contoso.com", "A transport-level error has occurred.");
        var before = SsisErrors.FromSql(SsisCatalog.Current, lost, null, "SSISDB", "the SSIS Catalog", "stop operation 42", sent: false);
        var during = SsisErrors.FromSql(SsisCatalog.Current, lost, null, "SSISDB", "the SSIS Catalog", "stop operation 42");
        check(before is { Code: "CONNECTION_LOST", Retryable: true } && before.Message == "The connection to the server was lost before Varia could stop operation 42, so nothing changed. Try again."
            && during is { Code: "CONNECTION_LOST" } && during.Message.Contains("whether it did stop operation 42 is not known", StringComparison.Ordinal),
            "a write's lost connection says nothing changed before its step was sent, and that the outcome is unknown after: " + before.Message + " | " + during.Message);
    }

    private static SsisExecuteArgs Add(string type = "A", string? folder = "Finance", string? project = "Loads", string? environmentFolder = "Shared", string? environment = "Prod") =>
        new(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), new SsisActionDto("addReference", Folder: folder, Project: project, Type: type, EnvironmentFolder: environmentFolder, Environment: environment));
    private static SsisExecuteArgs Remove(long? referenceId = 7, string? folder = "Finance", string? project = "Loads") =>
        new(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), new SsisActionDto("removeReference", Folder: folder, Project: project, ReferenceId: referenceId));

    /// <summary>Project Properties' References (Add and Remove Reference): what each verb takes, its preflight's refusals, the catalog's
    /// own refusals in the page's words, and the templates, which pass a relative reference's folder as NULL as the catalog requires.</summary>
    private static async Task ReferencesAsync(Action<bool, string> check)
    {
        var catalog = SsisCatalog.Current;
        check(catalog.Action("addReference") is { Title: "Add Reference", Revision: false, WindowsAuthOnBox: true, Server: false } add && add.Procedures.SequenceEqual(["create_environment_reference"])
            && catalog.Action("removeReference") is { Title: "Remove Reference", Revision: false, WindowsAuthOnBox: true, Server: false } remove && remove.Procedures.SequenceEqual(["delete_environment_reference"])
            && !catalog.Retryable("ALREADY_REFERENCED"),
            "Add and Remove Reference are catalog verbs of one step each, calling only their procedure, refused to a SQL Server login on a box server");
        using var reads = new SsisService(new SsisChecks.FakeHost());
        using var service = new SsisActionService(new SsisChecks.FakeHost(), reads);
        string Code(SsisExecuteArgs args)
        {
            try { service.Validate(args); return "ok"; }
            catch (RequestException error) { return error.Code; }
        }
        var name = new string('n', 128);
        var cases = new (SsisExecuteArgs Args, string Expected)[]
        {
            (Add(), "ok"), (Add("R", environmentFolder: "Finance"), "ok"), (Add(folder: name, project: name, environmentFolder: name, environment: name), "ok"),
            (Add("R"), "INVALID_PARAMS"), (Add("X"), "INVALID_PARAMS"), (Add(folder: null), "INVALID_PARAMS"), (Add(project: ""), "INVALID_PARAMS"), (Add(environment: name + "n"), "INVALID_PARAMS"),
            (Add(environmentFolder: null), "INVALID_PARAMS"), (Add(environment: "a\0b"), "INVALID_PARAMS"),
            (Add() with { Action = Add().Action with { ReferenceId = 7 } }, "INVALID_PARAMS"), (Add() with { Action = Add().Action with { OperationId = 7 } }, "INVALID_PARAMS"),
            (Add() with { Revision = new string('a', 64) }, "INVALID_PARAMS"),
            (Remove(), "ok"), (Remove(MaxSafeInteger), "ok"), (Remove(0), "INVALID_PARAMS"), (Remove(null), "INVALID_PARAMS"), (Remove(folder: null), "INVALID_PARAMS"),
            (Remove() with { Action = Remove().Action with { Environment = "Prod" } }, "INVALID_PARAMS"), (Remove() with { Action = Remove().Action with { Type = "R" } }, "INVALID_PARAMS"),
            (Stop() with { Action = Stop().Action with { Folder = "Finance" } }, "INVALID_PARAMS")
        };
        var wrong = cases.Where(item => Code(item.Args) != item.Expected).Select(item => JsonSerializer.Serialize(item.Args, Json) + " " + Code(item.Args)).ToList();
        check(wrong.Count == 0, "Add Reference takes a folder, project, type and environment (a relative one in the project's own folder), Remove Reference a folder, project and id; "
            + "names are sysname without NUL, and neither takes another verb's members or a revision: " + string.Join("; ", wrong));

        var refusals = new (SsisActionDto Action, SsisActionService.ReferenceFacts? Facts, string? Code, string Text)[]
        {
            (Add().Action, null, "NOT_FOUND", "Project Loads in folder Finance does not exist"),
            (Add().Action, new(3, false, false), "NOT_FOUND", "Environment Prod does not exist in folder Shared"),
            (Add().Action, new(3, true, true), "ALREADY_REFERENCED", "already references Shared\\Prod"),
            (Add("R", environmentFolder: "Finance").Action, new(3, true, true), "ALREADY_REFERENCED", "already references .\\Prod"),
            (Add().Action, new(3, true, false), null, ""),
            (Remove().Action, null, "NOT_FOUND", "Project Loads in folder Finance"),
            (Remove().Action, new(3, false, false), "NOT_FOUND", "The reference no longer exists"),
            (Remove().Action, new(3, false, true), null, "")
        };
        var refused = refusals.Where(item => service.ReferenceRefusal(item.Action, item.Facts) is var error && (error?.Code != item.Code || error is not null && !error.Message.Contains(item.Text, StringComparison.Ordinal)))
            .Select(item => item.Action.Verb + " " + JsonSerializer.Serialize(service.ReferenceRefusal(item.Action, item.Facts), Json)).ToList();
        check(refused.Count == 0, "the reference preflight refuses a project or environment it cannot see, a reference the project already holds, and one another session removed: " + string.Join("; ", refused));
        var mapped = new (int Number, SsisActionDto Action, string? Code)[]
        {
            (27204, Add().Action, "ALREADY_REFERENCED"), (27182, Add().Action, "NOT_FOUND"), (27114, Remove().Action, "NOT_FOUND"), (27109, Add().Action, "NOT_FOUND"),
            (27194, Remove().Action, "PERMISSION_DENIED"), (27123, Add().Action, null), (50000, Remove().Action, null)
        };
        var unmapped = mapped.Where(item => service.ReferenceError(item.Action, item.Number)?.Code != item.Code).Select(item => item.Number + " " + service.ReferenceError(item.Action, item.Number)?.Code).ToList();
        check(unmapped.Count == 0, "the catalog's refusals after the preflight read as what happened: already referenced, gone meanwhile, or no Modify permission (27123 keeps its mapping): " + string.Join("; ", unmapped));
        check(SsisSql.All(catalog.Views).Any(item => item.Id == "referencePreflight" && item.Text == SsisSql.ReferencePreflight && SsisSql.Lint(item.Text, item.List).Count == 0)
            && SsisSql.ReferencePreflight.StartsWith("SET LOCK_TIMEOUT 10000;\n", StringComparison.Ordinal)
            && SsisSql.WriteTemplates("addReference")[0].Contains("@environment_folder_name = @environment_folder_name", StringComparison.Ordinal)
            && SsisSql.WriteTemplates("addReference")[0].Contains("@reference_id = @reference_id OUTPUT", StringComparison.Ordinal)
            && SsisSql.WriteTemplates("removeReference")[0] == "SET LOCK_TIMEOUT -1;\nEXEC [catalog].[delete_environment_reference] @reference_id = @reference_id;"
            && SsisActionService.ReferenceName("R", "Finance", "Prod") == ".\\Prod" && SsisActionService.ReferenceName("A", "Shared", "Prod") == "Shared\\Prod",
            "the reference preflight passes the read lint at LOCK_TIMEOUT 10000, and the templates call their procedure with values as parameters");

        using var sql = new SqlService();
        async Task<string> Dispatch(string body)
        {
            try { await sql.DispatchAsync("ssis.execute", JsonDocument.Parse(body).RootElement, Json); return "ok"; }
            catch (RequestException error) { return error.Code; }
            catch (JsonException) { return "JSON"; }
        }
        var ids = "\"connectionId\":\"" + Guid.NewGuid() + "\",\"requestId\":\"" + Guid.NewGuid() + "\"";
        var codes = new[]
        {
            await Dispatch("{" + ids + ",\"action\":{\"verb\":\"addReference\",\"folder\":\"Finance\",\"project\":\"Loads\",\"type\":\"A\",\"environmentFolder\":\"Shared\",\"environment\":\"Prod\"}}"),
            await Dispatch("{" + ids + ",\"action\":{\"verb\":\"removeReference\",\"folder\":\"Finance\",\"project\":\"Loads\",\"referenceId\":7}}"),
            await Dispatch("{" + ids + ",\"action\":{\"verb\":\"removeReference\",\"folder\":\"Finance\",\"project\":\"Loads\",\"referenceId\":0}}")
        };
        check(codes.SequenceEqual(["NOT_CONNECTED", "NOT_CONNECTED", "INVALID_PARAMS"]), "ssis.execute reads Add and Remove Reference's members from main's request and checks them before the connection: " + string.Join(", ", codes));
    }

    /// <summary>What the server cannot do is answered at once, with no connection: no catalog before 2016 or on Linux, and SQL
    /// Server authentication on a box server, which SSISDB refuses (27123).</summary>
    private static async Task RefusedFirstAsync(Action<bool, string> check)
    {
        async Task<(SsisExecuteResult Result, SsisChecks.FakeHost Host)> Run(SsisChecks.FakeHost host, SsisOptions? options = null)
        {
            using var reads = new SsisService(host, options);
            using var service = new SsisActionService(host, reads);
            return (await service.ExecuteAsync(Stop(), CancellationToken.None), host);
        }
        var old = await Run(new SsisChecks.FakeHost(12));
        var linux = await Run(new SsisChecks.FakeHost(17, linux: true));
        var sqlLogin = await Run(new SsisChecks.FakeHost(auth: "sql"));
        check(old.Result is { Steps: [], Error: { Code: "NOT_SUPPORTED", Retryable: false } } && linux.Result.Error?.Message == "The SSIS Catalog isn't supported on SQL Server on Linux."
            && sqlLogin.Result.Error is { Code: "WINDOWS_AUTH_REQUIRED", Retryable: false } refusal && refusal.Message == SsisErrors.WindowsAuthRequired
            && old.Host.ActionConnections + linux.Host.ActionConnections + sqlLogin.Host.ActionConnections == 0 && sqlLogin.Result.Steps.Count == 0,
            "a write is refused before it connects on a server older than 2016, on Linux, and for a SQL Server login on a box server: " + JsonSerializer.Serialize(sqlLogin.Result, Json));
        // Azure SQL Database (5) and Managed Instance (8) host an integration runtime's catalog, which the box rule does not cover;
        // Windows and Microsoft Entra sign-ins pass; the checks' seams lift the Linux and SQL Server authentication rules for the fake catalog.
        var azure = await Run(new SsisChecks.FakeHost(auth: "sql", edition: 5));
        var managed = await Run(new SsisChecks.FakeHost(auth: "sql", edition: 8));
        var entra = await Run(new SsisChecks.FakeHost(auth: "entra"));
        var ignored = await Run(new SsisChecks.FakeHost(17, linux: true, auth: "sql"), new SsisOptions { IgnoreLinuxHost = true, IgnoreSqlAuthentication = true });
        check(new[] { azure, managed, entra, ignored }.All(item => item.Result.Error is { Code: "AUTH_KERBEROS" } && item.Host.ActionConnections == 1 && item.Host.ActionCatalog == "SSISDB"),
            "a SQL Server login on Azure SQL Database or Managed Instance, a Microsoft Entra sign-in, and the checks' seams reach the write's own connection in the catalog's database");
    }

    private static async Task GatesAsync(Action<bool, string> check)
    {
        var host = new SsisChecks.FakeHost { Hold = new SemaphoreSlim(0) };
        using var reads = new SsisService(host, new SsisOptions { GateWait = TimeSpan.FromMilliseconds(300) });
        using var service = new SsisActionService(host, reads);
        // Each wait gets its own generous deadline: it returns once its condition holds, and a starved CI runner stalls for seconds.
        async Task Until(Func<bool> done) { var deadline = Environment.TickCount64 + 15_000; while (!done() && Environment.TickCount64 < deadline) await Task.Delay(10); }
        async Task<string> Code(Task<SsisExecuteResult> request)
        {
            try { return (await request).Error?.Code ?? "ok"; }
            catch (RequestException error) { return error.Code; }
        }
        // One write per connection and two in all: a second on the same connection, or a third anywhere, waits, then answers BUSY.
        var first = Guid.NewGuid().ToString();
        var held = service.ExecuteAsync(Stop(connectionId: first), CancellationToken.None);
        await Until(() => host.Opens == 1);
        var same = await Code(service.ExecuteAsync(Stop(connectionId: first), CancellationToken.None));
        var busyLaunch = await service.ExecuteAsync(Package(first), CancellationToken.None);
        check(busyLaunch is { StartDisposition: SsisStartDisposition.NotStarted, Error.Code: "BUSY", Steps: [] },
            "a gate refusal before launching a package leaves its draft editable");
        var second = service.ExecuteAsync(Stop(), CancellationToken.None);
        await Until(() => host.Opens == 2);
        var third = await Code(service.ExecuteAsync(Stop(), CancellationToken.None));
        host.Hold.Release(2);
        var answers = await Task.WhenAll(held, second);
        await Until(() => service.ActiveJobs == 0);
        check(same == "BUSY" && third == "BUSY" && host.Opens == 2 && host.ActionConnections == 2 && reads.RunningCount == 0
            && answers.All(answer => answer is { Steps: [], Error: { Code: "AUTH_KERBEROS", Retryable: true } }) && service.RunningCount == 0 && service.ActiveJobs == 0,
            "SSIS writes take one gate per connection and two in all, on their own connections, never the read service's; a sign-in failure is a value, and every gate comes back");

        // Cancelled before it runs: no gate, no connection.
        using (var cancelled = new CancellationTokenSource())
        {
            cancelled.Cancel();
            var before = host.ActionConnections;
            try { await service.ExecuteAsync(Stop(), cancelled.Token); check(false, "a cancelled write runs"); }
            catch (OperationCanceledException) { check(host.ActionConnections == before && service.RunningCount == 0, "a write cancelled before it runs takes no gate and opens nothing"); }
        }
        // Stop while the write waits (here, to sign in): no step started, so the reply says nothing changed.
        using (var stop = new CancellationTokenSource())
        {
            var opens = host.Opens;
            var stopping = service.ExecuteAsync(Stop(), stop.Token);
            await Until(() => host.Opens == opens + 1);
            stop.Cancel();
            var stopped = await stopping;
            check(stopped is { Steps: [], Error: { Code: "CANCELLED", Retryable: true } } && stopped.Error.Message == "The action was stopped before it changed anything." && service.RunningCount == 0,
                "Stop on a write that has not reached its first step answers CANCELLED, saying nothing changed: " + JsonSerializer.Serialize(stopped, Json));
        }
        // A disconnect cancels the connection's writes.
        var connection = Guid.NewGuid().ToString();
        var opened = host.Opens;
        var waiting = service.ExecuteAsync(Stop(connectionId: connection), CancellationToken.None);
        await Until(() => host.Opens == opened + 1);
        service.Forget(connection);
        try { await waiting; check(false, "a disconnected write answers"); }
        catch (RequestException error) { check(error.Code == "CANCELLED" && service.RunningCount == 0, "a disconnect cancels the connection's writes"); }
        await Until(() => service.ActiveJobs == 0);
        check(service.ActiveJobs == 0 && service.SessionOf(Guid.NewGuid().ToString()) is null, "every write's job ends, and no session is left registered");
    }

    private static SsisExecuteArgs Package(string? connection = null) =>
        new(connection ?? Guid.NewGuid().ToString(), Guid.NewGuid().ToString(),
            new("executePackage", Folder: "F", Project: "P", Package: "Pkg.dtsx", Use32bit: false, Parameters: [], PropertyOverrides: []));

    private static async Task LaunchEvidenceAsync(Action<bool, string> check)
    {
        var host = new SsisChecks.FakeHost();
        using var reads = new SsisService(host);
        using var service = new SsisActionService(host, reads);
        var package = Package();
        var disconnected = new SsisChecks.FakeHost(connected: false);
        using var lostReads = new SsisService(disconnected);
        using var lostService = new SsisActionService(disconnected, lostReads);
        check(await lostService.ExecuteAsync(package, CancellationToken.None) is { StartDisposition: SsisStartDisposition.NotStarted, Error.Code: "CONNECTION_LOST" }
            && disconnected.ActionConnections == 0, "an unknown connection handle before dispatch is an editable refusal");
        var invalid = await service.ExecuteAsync(package with
        {
            Action = package.Action with { Parameters = [new(30, "Count", "Int32", "not-a-number", true)] }
        }, CancellationToken.None);
        var cancelled = await service.ExecuteAsync(package, new CancellationToken(true));
        check(invalid is { StartDisposition: SsisStartDisposition.NotStarted, Error.Code: "INVALID_PARAMS" }
            && !invalid.Error.Message.Contains("not-a-number", StringComparison.Ordinal)
            && cancelled is { StartDisposition: SsisStartDisposition.NotStarted, Error.Code: "CANCELLED", Steps: [] }
            && host.ActionConnections == 0, "invalid values and early cancellation cannot reach create_execution");
        var refused = await service.ExecuteAsync(package, CancellationToken.None);
        check(refused is { StartDisposition: SsisStartDisposition.NotStarted, Error.Code: "AUTH_KERBEROS" }
            && JsonSerializer.Serialize(refused, Json).Contains("\"startDisposition\":\"notStarted\"", StringComparison.Ordinal),
            "sign-in failures are typed preflight refusals");

        async Task<SsisExecuteResult> Launch(Func<Task<int?>> send, CancellationToken token, bool overrides = false,
            System.Data.ConnectionState state = System.Data.ConnectionState.Open)
        {
            var progress = new SsisActionService.JobProgress();
            var steps = new List<(string, Func<Task>)> { ("Create", () => { progress.Created(77); return Task.CompletedTask; }) };
            if (overrides) steps.Add(("Parameters", () => Task.CompletedTask));
            steps.Add(("Start", () => progress.StartAsync(send, token, () => state)));
            var raw = await service.RunStepsAsync(null, steps, _ => Task.FromResult<SsisError?>(null), "execute the package", "", token);
            return service.FinalizeExecutePackageResult(raw, progress);
        }
        var started = await Launch(() => Task.FromResult<int?>(0), CancellationToken.None);
        check(started is { ExecutionId: 77, StartDisposition: SsisStartDisposition.Started, Error: null, Steps.Count: 2 }
            && JsonSerializer.Serialize(started, Json).Contains("\"startDisposition\":\"started\"", StringComparison.Ordinal),
            "zero overrides need only Create and a confirmed Start");
        using var stop = new CancellationTokenSource();
        var during = await Launch(() => { stop.Cancel(); throw ConnectionFailureChecks.SqlMany([(0, 11), (0, 11)]); }, stop.Token);
        check(during is { StartDisposition: SsisStartDisposition.Unknown, StartSettled: true, Error.Code: "CANCELLED",
                Steps: [{ Status: "done" }, { Status: "cancelled" }] },
            "SqlClient's cancellation on the open start connection allows a committed Created check without assuming refusal");
        using var mixedStop = new CancellationTokenSource();
        var mixed = await Launch(() => { mixedStop.Cancel(); throw ConnectionFailureChecks.SqlMany([(0, 11), (0, 10)]); }, mixedStop.Token);
        using var brokenStop = new CancellationTokenSource();
        var dropped = await Launch(() => { brokenStop.Cancel(); throw ConnectionFailureChecks.SqlMany([(0, 11)]); }, brokenStop.Token,
            state: System.Data.ConnectionState.Broken);
        var unsolicited = await Launch(() => throw ConnectionFailureChecks.SqlMany([(0, 11), (0, 11)]), CancellationToken.None);
        var unfinished = new SsisActionService.JobProgress();
        unfinished.Created(77);
        using var disposed = new CancellationTokenSource();
        try
        {
            await unfinished.StartAsync(() => { disposed.Cancel(); throw new OperationCanceledException(disposed.Token); },
                disposed.Token, () => System.Data.ConnectionState.Open);
        }
        catch (OperationCanceledException) when (disposed.IsCancellationRequested) { }
        check(unfinished.Settled && service.FinalizeExecutePackageResult(new([], 0), unfinished) is
            { StartDisposition: SsisStartDisposition.Unknown, StartSettled: null },
            "a cancelled Start without the job's steps (for example when disposal fails) cannot release Created");
        var failed = await Launch(() => throw new InvalidOperationException("secret"), CancellationToken.None, overrides: true);
        var rejected = await Launch(() => Task.FromResult<int?>(1), CancellationToken.None);
        var noReturn = await Launch(() => Task.FromResult<int?>(null), CancellationToken.None);
        SqlException Refused(int number = 229, byte level = 14) =>
            ConnectionFailureChecks.Sql(number, 1, level, "server", "denied for secret-value", "catalog.start_execution");
        var denied = await Launch(() => throw ConnectionFailureChecks.SqlMany([(229, 14), (5701, 0)]), CancellationToken.None);
        check(denied is { ExecutionId: 77, StartDisposition: SsisStartDisposition.NotStarted, Error.Code: "PERMISSION_DENIED",
                Steps: [{ Status: "done" }, { Status: "failed" }] }
            && denied.Error.Message.Contains("Msg 229", StringComparison.Ordinal)
            && denied.Steps[^1].Message?.Contains("permission", StringComparison.Ordinal) == true
            && !JsonSerializer.Serialize(denied, Json).Contains("secret-value", StringComparison.Ordinal),
            "a nonfatal refusal with an informational message keeps the failed step and the substantive SQL number and code");
        var sensitive = await Launch(() => throw Refused(), CancellationToken.None);
        check(sensitive.Error?.Code == "PERMISSION_DENIED" && !JsonSerializer.Serialize(sensitive, Json).Contains("secret-value", StringComparison.Ordinal),
            "a Start refusal never includes the server's submitted parameter value");
        var broken = await Launch(() => throw Refused(), CancellationToken.None, state: System.Data.ConnectionState.Broken);
        var timeout = await Launch(() => throw Refused(-2), CancellationToken.None);
        var transport = await Launch(() => throw Refused(10054), CancellationToken.None);
        var fatal = await Launch(() => throw Refused(50000, 20), CancellationToken.None);
        check(new[] { broken, timeout, transport, fatal, mixed, dropped, unsolicited }.All(item => item is
                { StartDisposition: SsisStartDisposition.Unknown, StartSettled: null, Steps: [_, { Message: null }] })
            && rejected.StartSettled == true && failed.StartSettled is null,
            "a completed command can be checked against Created, but transport loss and timeouts never prove settlement");
        using var cancelAtServer = new CancellationTokenSource();
        var raced = await Launch(() => { cancelAtServer.Cancel(); throw Refused(); }, cancelAtServer.Token);
        check(raced is { StartDisposition: SsisStartDisposition.Unknown, Error.Code: "CANCELLED" },
            "a server error racing cancellation cannot unlock a launch");
        check(new[] { during, failed, rejected, noReturn }.All(result =>
                result is { ExecutionId: 77, StartDisposition: SsisStartDisposition.Unknown, Error.Retryable: false }
                && !result.Error.Message.Contains("was not started", StringComparison.Ordinal)
                && !result.Error.Message.Contains("canceled that statement", StringComparison.Ordinal)
                && !JsonSerializer.Serialize(result, Json).Contains("secret", StringComparison.Ordinal))
            && during.Error?.Code == "CANCELLED"
            && JsonSerializer.Serialize(during, Json).Contains("\"startDisposition\":\"unknown\"", StringComparison.Ordinal),
            "cancellation, exception or missing success after dispatch keeps the id and never invites a retry");
        using var race = new CancellationTokenSource();
        var won = await Launch(() => { race.Cancel(); return Task.FromResult<int?>(0); }, race.Token);
        check(won is { StartDisposition: SsisStartDisposition.Started, ExecutionId: 77, Error: null },
            "acknowledgement wins a racing cancellation");
        var progress = new SsisActionService.JobProgress();
        foreach (var bad in new long[] { -1, 0, MaxSafeInteger + 1 })
        {
            try { progress.Created(bad); check(false, "unsafe execution id accepted"); }
            catch (InvalidOperationException) { check(progress.ExecutionId is null, "cannot dispatch an unsafe execution id"); }
        }
        var noEvidence = service.FinalizeExecutePackageResult(new([], 0), progress);
        progress.Created(101);
        var onlyCreated = service.FinalizeExecutePackageResult(new([], 0), progress);
        var leaked = service.FinalizeExecutePackageResult(new([new("done", "Create"), new("failed", "Set parameter values", "secret-value"),
            new("skipped", "Start")], 0, new("SQL_ERROR", "Invalid conversion of secret-value", true)), progress);
        check(leaked is { StartDisposition: SsisStartDisposition.NotStarted, Error.Code: "SQL_ERROR", ExecutionId: 101 }
            && !JsonSerializer.Serialize(leaked, Json).Contains("secret-value", StringComparison.Ordinal),
            "a refused parameter or property override never echoes SQL conversion values");
        var clipped = service.FinalizeExecutePackageResult(new([], 0, new("SQL_ERROR", new string('x', 2048), true)), progress);
        check(clipped.Error is { Message.Length: 2048 } && clipped.Error.Message.StartsWith("Execution 101 was created in the catalog but was not started.", StringComparison.Ordinal),
            "a long SQL error cannot crowd out the created execution id");
        await progress.StartAsync(() => Task.FromResult<int?>(0), CancellationToken.None);
        var conflict = service.FinalizeExecutePackageResult(new([new("failed", "Start", "Retry when it finishes.")], 0, new("CONNECTION_LOST", "lost", true)), progress);
        check(noEvidence.StartDisposition == SsisStartDisposition.Unknown && onlyCreated.StartDisposition == SsisStartDisposition.Unknown
            && conflict is { StartDisposition: SsisStartDisposition.Unknown, ExecutionId: 101, Error.Retryable: false, Steps: [{ Message: null }] },
            "missing dispatch evidence and conflicting results never prove Start");
    }

    private static void ExecutePackageOffline(Action<bool, string> check)
    {
        var catalog = SsisCatalog.Current;
        // All 3 new SSIS live SQL builders pass LiveSql.Lint.
        var liveProblems = new List<string>();
        foreach (var prologue in new[] { Varia.Backend.Live.LiveSql.UncommittedPrologue, Varia.Backend.Live.LiveSql.CommittedPrologue })
        {
            liveProblems.AddRange(Varia.Backend.Live.LiveSql.Lint(prologue + Varia.Backend.Live.LiveSql.ExecutionLive(catalog)).Select(p => "execLive: " + p));
            liveProblems.AddRange(Varia.Backend.Live.LiveSql.Lint(prologue + Varia.Backend.Live.LiveSql.SsisExplorerStatus()).Select(p => "ssisExplorer: " + p));
            liveProblems.AddRange(Varia.Backend.Live.LiveSql.Lint(prologue + Varia.Backend.Live.LiveSql.SsisWatchedRuns(catalog)).Select(p => "ssisWatched: " + p));
        }
        check(liveProblems.Count == 0, "ExecutionLive, SsisExplorerStatus and SsisWatchedRuns pass LiveSql.Lint: " + string.Join("; ", liveProblems.Take(5)));

        // ConvertVariant handles all 13 SSIS parameter data types and rejects malformed inputs cleanly.
        check(SsisActionService.ConvertVariant("Boolean", "true") is true
            && SsisActionService.ConvertVariant("Boolean", "0") is false
            && SsisActionService.ConvertVariant("Byte", "255") is (byte)255
            && SsisActionService.ConvertVariant("SByte", "-12") is (short)-12
            && SsisActionService.ConvertVariant("Int16", "-32000") is (short)-32000
            && SsisActionService.ConvertVariant("Int32", "42") is 42
            && SsisActionService.ConvertVariant("Int64", "9000000000") is 9000000000L
            && SsisActionService.ConvertVariant("UInt32", "100") is 100L
            && SsisActionService.ConvertVariant("UInt64", "1000") is 1000L
            && SsisActionService.ConvertVariant("Single", "1.5") is 1.5f
            && SsisActionService.ConvertVariant("Double", "3.14") is 3.14d
            && SsisActionService.ConvertVariant("Decimal", "12.34") is 12.34m
            && SsisActionService.ConvertVariant("DateTime", "2026-05-01T12:00:00") is DateTime
            && SsisActionService.ConvertVariant("String", "hello") is "hello",
            "ConvertVariant converts all 13 SSIS parameter data types cleanly");
        // The editors mark a value before it is sent by the same cases (tests/ssis-values.test.ts).
        using (var cases = JsonDocument.Parse(File.ReadAllText(Fixtures.Path("tests/fixtures/ssis-values.json"))))
        {
            static bool Converts(string type, string value)
            {
                try { SsisActionService.ConvertVariant(type, value); return true; }
                catch (RequestException error) when (error.Code == "INVALID_PARAMS") { return false; }
            }
            var differences = new List<string>();
            foreach (var type in cases.RootElement.GetProperty("types").EnumerateObject())
                foreach (var (list, taken) in new[] { ("accept", true), ("refuse", false), ("backendOnly", false) })
                    differences.AddRange(type.Value.GetProperty(list).EnumerateArray().Select(value => value.GetString()!)
                        .Where(value => Converts(type.Name, value) != taken).Select(value => $"{type.Name} {list} '{value}'"));
            check(differences.Count == 0, "ConvertVariant agrees with tests/fixtures/ssis-values.json: " + string.Join("; ", differences));
        }
        var badInt = false;
        try { SsisActionService.ConvertVariant("Int32", "not-a-number"); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { badInt = true; }
        var badUInt64 = false;
        try { SsisActionService.ConvertVariant("UInt64", "18446744073709551615", "BigId"); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS" && ex.Message.Contains("BigId", StringComparison.Ordinal)) { badUInt64 = true; }
        var badDate = false;
        try { SsisActionService.ConvertVariant("DateTime", "0001-01-01T00:00:00", "StartDate"); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS" && ex.Message.Contains("StartDate", StringComparison.Ordinal)) { badDate = true; }
        check(badInt && badUInt64 && badDate, "ConvertVariant refuses invalid numeric, UInt64 > Int64.MaxValue (unsupported by SSISDB sql_variant), and out-of-range SqlDateTime values with INVALID_PARAMS");

        // Validate rejects invalid parameter values & Scale Out with useAnyWorker=false BEFORE connecting; Scale Out on SQL 2016 (band 13) returns NOT_SUPPORTED before connecting.
        var host13 = new SsisChecks.FakeHost(13);
        using (var reads = new SsisService(host13))
        using (var actions = new SsisActionService(host13, reads))
        {
            var badParamRejected = false;
            try
            {
                actions.Validate(new SsisExecuteArgs(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(),
                    new SsisActionDto("executePackage", Folder: "F", Project: "P", Package: "Pkg.dtsx", Use32bit: false,
                        Parameters: [new(30, "Count", "Int32", "nope")], PropertyOverrides: [])));
            }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS" && ex.Message.Contains("Count", StringComparison.Ordinal)) { badParamRejected = true; }
            check(badParamRejected, "SsisActionService.Validate rejects invalid executePackage parameter values before connecting");

            var badScaleOutWorkers = false;
            try
            {
                actions.Validate(new SsisExecuteArgs(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(),
                    new SsisActionDto("executePackage", Folder: "F", Project: "P", Package: "Pkg.dtsx", Use32bit: false, RunInScaleOut: true, UseAnyWorker: false,
                        Parameters: [], PropertyOverrides: [])));
            }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { badScaleOutWorkers = true; }
            check(badScaleOutWorkers, "SsisActionService.Validate refuses Scale Out with useAnyWorker=false when no specific workers are assigned");

            var scaleOut2016 = actions.ExecuteAsync(new SsisExecuteArgs(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(),
                new SsisActionDto("executePackage", Folder: "F", Project: "P", Package: "Pkg.dtsx", Use32bit: false, RunInScaleOut: true,
                    Parameters: [], PropertyOverrides: [])), CancellationToken.None).GetAwaiter().GetResult();
            check(scaleOut2016.Error?.Code == "NOT_SUPPORTED", "Scale Out execution is refused with NOT_SUPPORTED on SQL Server 2016 before connecting");

            var nulCases = new[]
            {
                new SsisActionDto("executePackage", Folder: "F\0", Project: "P", Package: "Pkg.dtsx", Use32bit: false, Parameters: [], PropertyOverrides: []),
                new SsisActionDto("executePackage", Folder: "F", Project: "P\0", Package: "Pkg.dtsx", Use32bit: false, Parameters: [], PropertyOverrides: []),
                new SsisActionDto("executePackage", Folder: "F", Project: "P", Package: "Pkg\0.dtsx", Use32bit: false, Parameters: [], PropertyOverrides: []),
                new SsisActionDto("executePackage", Folder: "F", Project: "P", Package: "Pkg.dtsx", Use32bit: false, LoggingLevel: 100, CustomizedLoggingLevel: "C\0", Parameters: [], PropertyOverrides: []),
                new SsisActionDto("executePackage", Folder: "F", Project: "P", Package: "Pkg.dtsx", Use32bit: false, Parameters: [new SsisExecuteParameterDto(30, "N\0", "String", "v", false)], PropertyOverrides: []),
                new SsisActionDto("executePackage", Folder: "F", Project: "P", Package: "Pkg.dtsx", Use32bit: false, Parameters: [new SsisExecuteParameterDto(30, "N", "String", "v\0", false)], PropertyOverrides: []),
                new SsisActionDto("executePackage", Folder: "F", Project: "P", Package: "Pkg.dtsx", Use32bit: false, Parameters: [], PropertyOverrides: [new SsisPropertyOverrideDto("\\P\0", "v", false)]),
                new SsisActionDto("executePackage", Folder: "F", Project: "P", Package: "Pkg.dtsx", Use32bit: false, Parameters: [], PropertyOverrides: [new SsisPropertyOverrideDto("\\P", "v\0", false)])
            };
            check(nulCases.All(dto =>
            {
                try { actions.Validate(new SsisExecuteArgs(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), dto)); return false; }
                catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { return true; }
            }), "SsisActionService.Validate rejects NUL characters in executePackage names, parameters, and property overrides");
        }

        // DataFlowKey and TaskKey are deterministic, bounded <= 512 chars, and disambiguate identical tuples/paths within one tick.
        var flowSeen1 = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        var flowSeen2 = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        var k1 = Varia.Backend.Live.SsisExecutionReader.DataFlowKey("DFT", "P1", "Src", "Dst", flowSeen1);
        var k1Again = Varia.Backend.Live.SsisExecutionReader.DataFlowKey("DFT", "P1", "Src", "Dst", flowSeen2);
        var k1Dup = Varia.Backend.Live.SsisExecutionReader.DataFlowKey("DFT", "P1", "Src", "Dst", flowSeen1);
        var longKey = Varia.Backend.Live.SsisExecutionReader.DataFlowKey(new string('A', 200), new string('B', 200), "Src", "Dst", flowSeen1);
        var taskSeen = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        var tk1 = Varia.Backend.Live.SsisExecutionReader.TaskKey("\\Package\\Load", 512, taskSeen);
        var tk2 = Varia.Backend.Live.SsisExecutionReader.TaskKey("\\Package\\Load", 512, taskSeen);
        var tkLong1 = Varia.Backend.Live.SsisExecutionReader.TaskKey(new string('X', 600), 512, taskSeen);
        var tkLong2 = Varia.Backend.Live.SsisExecutionReader.TaskKey(new string('X', 600), 512, taskSeen);
        check(k1 == k1Again && k1 != k1Dup && longKey.Length <= 512
            && tk1 == "\\Package\\Load" && tk2 == "\\Package\\Load #2" && tkLong1 != tkLong2 && tkLong1.Length <= 512 && tkLong2.Length <= 512,
            "SsisExecutionReader.DataFlowKey and TaskKey are deterministic, disambiguate duplicates, and stay within keyCharacters");

        // ParsePercent extracts 0-100 progress values from SSIS OnProgress messages.
        check(Varia.Backend.Live.SsisExecutionReader.ParsePercent("Progress: 64 percent complete") == 64
            && Varia.Backend.Live.SsisExecutionReader.ParsePercent("Loading rows: 100%") == 100
            && Varia.Backend.Live.SsisExecutionReader.ParsePercent("Completed 0% of work") == 0
            && Varia.Backend.Live.SsisExecutionReader.ParsePercent("No percentage here") is null,
            "SsisExecutionReader.ParsePercent extracts valid percentages and ignores unrelated text");

        // SsisExecutionMessageWindow keeps newest-first ordering, does NOT abandon incomplete rows when a higher ID settles before 2 * settle.Ms, and advances settled watermark.
        var win = new Varia.Backend.Live.SsisExecutionMessageWindow(catalog, new Varia.Backend.Live.LiveSettleJson(2, 5000), 100);
        var ts = new DateTimeOffset(2026, 5, 1, 0, 0, 1, TimeSpan.Zero);
        win.Merge([
            new(10, ts, 70, 60, null, "Pkg.dtsx", null, "\\Package", null, "msg10"),
            new(12, ts.AddSeconds(1), 120, 60, "src", "Pkg.dtsx", "OnError", "\\Package", null, "msg12")
        ], 1000, more: false);
        var table1 = win.ToTable();
        check(win.Count == 2 && table1.Rows[0].Cells[7].Value is 12L && table1.Rows[1].Cells[7].Value is 10L && win.IncompleteIds().SequenceEqual([10L]),
            "SsisExecutionMessageWindow orders newest-first and tracks incomplete event_name IS NULL rows for re-read");
        // After 1 settle window (5000ms), id 12 settles to 12, but incomplete id 10 MUST remain tracked until 2 * settle.Ms (10000ms)!
        win.Merge([], 3500, more: false);
        win.Merge([], 6500, more: false);
        check(win.SettledId >= 12 && win.IncompleteIds().SequenceEqual([10L]),
            "SsisExecutionMessageWindow keeps incomplete row 10 in IncompleteIds even after higher id 12 settles");
        // Out-of-order commit of id 11 arrives + id 10 completes its event_name.
        win.Merge([
            new(10, ts, 70, 60, "src", "Pkg.dtsx", "OnInformation", "\\Package", null, "msg10"),
            new(11, ts, 110, 60, "src", "Pkg.dtsx", "OnWarning", "\\Package", null, "msg11")
        ], 7000, more: false);
        win.Merge([], 8000, more: false);
        var table2 = win.ToTable();
        check(win.Count == 3 && table2.Rows.Select(r => (long)r.Cells[7].Value!).SequenceEqual([12L, 11L, 10L]) && win.IncompleteIds().Length == 0 && win.SettledId >= 12,
            "SsisExecutionMessageWindow merges out-of-order commits, fills completed event names and advances settled watermark after settle window");

        // Sample Execute Package T-SQL script (using DECLARE variables) parses cleanly under TSql180Parser.
        var tsqlParser = new Microsoft.SqlServer.TransactSql.ScriptDom.TSql180Parser(initialQuotedIdentifiers: true);
        using var scriptReader = new StringReader(
            "DECLARE @execution_id bigint;\n"
            + "EXEC [SSISDB].[catalog].[create_execution] @folder_name = N'F', @project_name = N'P', @package_name = N'Pkg.dtsx', @reference_id = NULL, @use32bitruntime = 0, @execution_id = @execution_id OUTPUT;\n"
            + "SELECT @execution_id AS [execution_id];\n"
            + "DECLARE @var0 int = 2500;\n"
            + "EXEC [SSISDB].[catalog].[set_execution_parameter_value] @execution_id, @object_type = 30, @parameter_name = N'BatchSize', @parameter_value = @var0;\n"
            + "DECLARE @logging_level smallint = 1;\n"
            + "EXEC [SSISDB].[catalog].[set_execution_parameter_value] @execution_id, @object_type = 50, @parameter_name = N'LOGGING_LEVEL', @parameter_value = @logging_level;\n"
            + "EXEC [SSISDB].[catalog].[start_execution] @execution_id;");
        tsqlParser.Parse(scriptReader, out var parseErrors);
        check(parseErrors.Count == 0, "Execute Package T-SQL pattern parses cleanly with TSql180Parser: " + string.Join("; ", parseErrors.Select(e => e.Message)));

        // Unquoted <sensitive value> placeholder must fail to parse under TSql180Parser so an unedited script never runs.
        using var sensitiveScriptReader = new StringReader(
            "/* Varia leaves sensitive values out of scripts. Replace <sensitive value> with the value before running this script. */\n"
            + "DECLARE @execution_id bigint;\n"
            + "EXEC [SSISDB].[catalog].[set_execution_parameter_value] @execution_id, @object_type = 30, @parameter_name = N'ApiKey', @parameter_value = <sensitive value>;\n"
            + "EXEC [SSISDB].[catalog].[start_execution] @execution_id;");
        tsqlParser.Parse(sensitiveScriptReader, out var sensitiveParseErrors);
        check(sensitiveParseErrors.Count > 0, "Execute Package T-SQL with unquoted <sensitive value> fails to parse under TSql180Parser");

        // Sensitive fields are redacted in PrintMembers (never leaked in ToString/logs).
        var secretParam = new SsisExecuteParameterDto(30, "ApiKey", "String", "super-secret-token", true);
        var secretProp = new SsisPropertyOverrideDto("\\Package.Variables[Secret]", "top-secret", true);
        var execAction = new SsisActionDto("executePackage", Folder: "F", Project: "P", Package: "Pkg.dtsx", Parameters: [secretParam], PropertyOverrides: [secretProp]);
        check(!secretParam.ToString().Contains("super-secret-token", StringComparison.Ordinal)
            && !secretProp.ToString().Contains("top-secret", StringComparison.Ordinal)
            && !execAction.ToString().Contains("super-secret-token", StringComparison.Ordinal)
            && !execAction.ToString().Contains("top-secret", StringComparison.Ordinal),
            "sensitive executePackage parameter and property override values are redacted in ToString");
    }

    /// <summary>Offline checks for QOL-21: folder/environment/variable CRUD, Clone Environment, Parameter Bindings,
    /// zero-literal WriteTemplates, exact CLR sql_variant typing, secret redaction, and Azure-SSIS IR EngineEdition 5/8 guard.</summary>
    private static async Task EnvironmentAndBindingsOfflineAsync(Action<bool, string> check)
    {
        var catalog = SsisCatalog.Current;
        var newVerbs = new[]
        {
            "createFolder", "createEnvironment", "deleteEnvironment", "createEnvironmentVariable",
            "setEnvironmentVariableValue", "setEnvironmentVariableProperty", "setEnvironmentVariableProtection", "deleteEnvironmentVariable",
            "cloneEnvironment", "setObjectParameterValue", "clearObjectParameterValue"
        };
        var expectedProcedures = new[]
        {
            "create_folder", "create_environment", "delete_environment", "create_environment_variable",
            "set_environment_variable_value", "set_environment_variable_property", "set_environment_variable_protection", "delete_environment_variable",
            "set_object_parameter_value", "clear_object_parameter_value"
        };
        var actualProcedures = newVerbs.SelectMany(v => catalog.Action(v)!.Procedures).Distinct(StringComparer.Ordinal).Order().ToList();
        check(expectedProcedures.Order().SequenceEqual(actualProcedures),
            "QOL-21 allowlists all 10 SSISDB.catalog stored procedures (including set_environment_variable_protection) and no others: " + string.Join(", ", actualProcedures));

        // Zero string literals in every new WriteTemplate (verified by SsisSql.LintWrite + explicit quote check).
        var lintErrors = new List<string>();
        foreach (var verb in newVerbs)
        {
            var spec = catalog.Action(verb)!;
            foreach (var template in SsisSql.WriteTemplates(verb))
            {
                lintErrors.AddRange(SsisSql.LintWrite(template, spec.Procedures).Select(p => verb + ": " + p));
                if (template.Contains('\'')) lintErrors.Add(verb + ": contains single quote");
                if (!template.StartsWith("SET LOCK_TIMEOUT -1;\n", StringComparison.Ordinal)) lintErrors.Add(verb + ": missing SET LOCK_TIMEOUT -1");
            }
        }
        check(lintErrors.Count == 0, "all 10 new SsisSql.WriteTemplates pass SsisSql.LintWrite with zero string literals: " + string.Join("; ", lintErrors));

        // Exact CLR types produced by ConvertVariant for all 13 SSISDB data types (prevents Error 27156) + secret-safe error message.
        var clrChecks = new (string DataType, string Raw, Type ExpectedType)[]
        {
            ("Boolean", "true", typeof(bool)),
            ("Boolean", "-1", typeof(bool)),
            ("Byte", "42", typeof(byte)),
            ("SByte", "-5", typeof(short)),
            ("Int16", "1234", typeof(short)),
            ("Int32", "123456", typeof(int)),
            ("Int64", "9000000000", typeof(long)),
            ("UInt32", "4000000000", typeof(long)),
            ("UInt64", "9223372036854775807", typeof(long)),
            ("Single", "2.5", typeof(float)),
            ("Double", "3.14159", typeof(double)),
            ("Decimal", "99.95", typeof(decimal)),
            ("DateTime", "2026-06-15T08:30:00", typeof(DateTime)),
            ("String", "hello", typeof(string))
        };
        var badClr = clrChecks.Where(item => SsisActionService.ConvertVariant(item.DataType, item.Raw).GetType() != item.ExpectedType).ToList();
        var unknownTypeRejected = false;
        try { SsisActionService.ConvertVariant("Object", "x", "Param"); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { unknownTypeRejected = true; }
        var secretNotEchoed = false;
        try { SsisActionService.ConvertVariant("Int32", "TopSecretPassword123!", "SecretPort"); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS" && !ex.Message.Contains("TopSecretPassword123!", StringComparison.Ordinal)) { secretNotEchoed = true; }
        check(badClr.Count == 0 && unknownTypeRejected && secretNotEchoed,
            "ConvertVariant yields exact CLR sql_variant types for all 13 SSISDB types, rejects unknown types, and never echoes sensitive values in errors");

        // Validation for all 10 new verbs (valid cases, invalid cases, cross-verb field rejection).
        using var reads = new SsisService(new SsisChecks.FakeHost());
        using var service = new SsisActionService(new SsisChecks.FakeHost(), reads);
        static SsisExecuteArgs Wrap(SsisActionDto action) => new(Guid.NewGuid().ToString(), Guid.NewGuid().ToString(), action);
        string ValidateCode(SsisActionDto action)
        {
            try { service.Validate(Wrap(action)); return "ok"; }
            catch (RequestException error) { return error.Code; }
        }
        var validationCases = new (SsisActionDto Action, string Expected)[]
        {
            (new("createFolder", Folder: "Finance"), "ok"),
            (new("createFolder", Folder: ""), "INVALID_PARAMS"),
            (new("createFolder", Folder: "Finance", Environment: "Prod"), "INVALID_PARAMS"),
            (new("createEnvironment", Folder: "Finance", Environment: "Prod", Description: "Production"), "ok"),
            (new("createEnvironment", Folder: "Finance", Environment: ""), "INVALID_PARAMS"),
            (new("deleteEnvironment", Folder: "Finance", Environment: "Prod"), "ok"),
            (new("createEnvironmentVariable", Folder: "Finance", Environment: "Prod", VariableName: "Port", DataType: "Int32", Sensitive: false, Value: "1433", Description: "SQL port"), "ok"),
            (new("createEnvironmentVariable", Folder: "Finance", Environment: "Prod", VariableName: "Port", DataType: "SByte", Sensitive: false, Value: "-5"), "INVALID_PARAMS"),
            (new("createEnvironmentVariable", Folder: "Finance", Environment: "Prod", VariableName: "Port", DataType: "Int32", Sensitive: false, Value: "not-an-int"), "INVALID_PARAMS"),
            (new("createEnvironmentVariable", Folder: "Finance", Environment: "Prod", VariableName: "ApiKey", DataType: "String", Sensitive: true, Value: "super-secret"), "ok"),
            (new("setEnvironmentVariableValue", Folder: "Finance", Environment: "Prod", VariableName: "ApiKey", DataType: "String", Value: "rotated-secret", Sensitive: true), "ok"),
            (new("setEnvironmentVariableValue", Folder: "Finance", Environment: "Prod", VariableName: "Small", DataType: "SByte", Value: "1"), "INVALID_PARAMS"),
            (new("setEnvironmentVariableValue", Folder: "Finance", Environment: "Prod", VariableName: "Count", DataType: "Int32", Value: "bad"), "INVALID_PARAMS"),
            (new("setEnvironmentVariableProperty", Folder: "Finance", Environment: "Prod", VariableName: "ApiKey", PropertyName: "Description", PropertyValue: "Updated"), "ok"),
            (new("setEnvironmentVariableProperty", Folder: "Finance", Environment: "Prod", VariableName: "ApiKey", PropertyName: "Sensitive", PropertyValue: "True"), "INVALID_PARAMS"),
            (new("setEnvironmentVariableProperty", Folder: "Finance", Environment: "Prod", VariableName: "ApiKey", PropertyName: "Name", PropertyValue: "Other"), "INVALID_PARAMS"),
            (new("setEnvironmentVariableProtection", Folder: "Finance", Environment: "Prod", VariableName: "ApiKey", Sensitive: true), "ok"),
            (new("setEnvironmentVariableProtection", Folder: "Finance", Environment: "Prod", VariableName: "ApiKey", Sensitive: false), "ok"),
            (new("setEnvironmentVariableProtection", Folder: "Finance", Environment: "Prod", VariableName: "ApiKey"), "INVALID_PARAMS"),
            (new("deleteEnvironmentVariable", Folder: "Finance", Environment: "Prod", VariableName: "ApiKey"), "ok"),
            (new("cloneEnvironment", TargetFolder: "Finance", TargetEnvironment: "Staging", Description: "Copy", Variables: [new("Port", "Int32", false, "1433"), new("ApiKey", "String", true, "secret-clone")]), "ok"),
            (new("cloneEnvironment", TargetFolder: "Finance", TargetEnvironment: "Staging", Variables: [new("BadType", "SByte", false, "1")]), "INVALID_PARAMS"),
            (new("cloneEnvironment", TargetFolder: "Finance", TargetEnvironment: "Staging", Variables: [new("Port", "Int32", false, "1433"), new("port", "Int32", false, "1434")]), "INVALID_PARAMS"),
            (new("cloneEnvironment", TargetFolder: "Finance", TargetEnvironment: "Staging", Variables: [new("Port", "Int32", false, "nope")]), "INVALID_PARAMS"),
            (new("setObjectParameterValue", ObjectType: 20, Folder: "Finance", Project: "Loads", ParameterName: "SignedByte", DataType: "SByte", ValueType: "V", Value: "-5"), "ok"),
            (new("setObjectParameterValue", ObjectType: 20, Folder: "Finance", Project: "Loads", ParameterName: "Server", DataType: "String", ValueType: "V", Value: "sql01"), "ok"),
            (new("setObjectParameterValue", ObjectType: 20, Folder: "Finance", Project: "Loads", ParameterName: "Port", DataType: "Int32", ValueType: "R", Value: "PortVariable"), "ok"),
            (new("setObjectParameterValue", ObjectType: 30, Folder: "Finance", Project: "Loads", Package: "Daily.dtsx", ParameterName: "BatchSize", DataType: "Int32", ValueType: "V", Value: "500"), "ok"),
            (new("setObjectParameterValue", ObjectType: 30, Folder: "Finance", Project: "Loads", ParameterName: "BatchSize", DataType: "Int32", ValueType: "V", Value: "500"), "INVALID_PARAMS"),
            (new("setObjectParameterValue", ObjectType: 20, Folder: "Finance", Project: "Loads", Package: "Daily.dtsx", ParameterName: "Server", DataType: "String", ValueType: "V", Value: "sql01"), "INVALID_PARAMS"),
            (new("setObjectParameterValue", ObjectType: 20, Folder: "Finance", Project: "Loads", ParameterName: "Port", DataType: "Int32", ValueType: "V", Value: "bad-int"), "INVALID_PARAMS"),
            (new("clearObjectParameterValue", ObjectType: 20, Folder: "Finance", Project: "Loads", ParameterName: "Server"), "ok"),
            (new("clearObjectParameterValue", ObjectType: 30, Folder: "Finance", Project: "Loads", Package: "Daily.dtsx", ParameterName: "BatchSize"), "ok"),
            (new("clearObjectParameterValue", ObjectType: 30, Folder: "Finance", Project: "Loads", ParameterName: "BatchSize"), "INVALID_PARAMS"),
            (new("stopOperation", OperationId: 1, VariableName: "Leak"), "INVALID_PARAMS")
        };
        var badValidations = validationCases.Where(item => ValidateCode(item.Action) != item.Expected).Select(item => item.Action.Verb + " got " + ValidateCode(item.Action)).ToList();
        check(badValidations.Count == 0, "SsisActionService.Validate accepts valid environment/clone/binding verbs and rejects malformed or cross-verb fields: " + string.Join("; ", badValidations));

        // Sensitive fields are redacted in SsisActionDto and SsisCloneVariableDto PrintMembers.
        var cloneVar = new SsisCloneVariableDto("ApiKey", "String", true, "never-leak-clone-secret");
        var setValAction = new SsisActionDto("setEnvironmentVariableValue", Folder: "Finance", Environment: "Prod", VariableName: "ApiKey", DataType: "String", Value: "never-leak-var-secret", Sensitive: true);
        var setPropAction = new SsisActionDto("setEnvironmentVariableProperty", Folder: "Finance", Environment: "Prod", VariableName: "ApiKey", PropertyName: "Description", PropertyValue: "never-leak-prop-val");
        check(!cloneVar.ToString().Contains("never-leak-clone-secret", StringComparison.Ordinal)
            && !setValAction.ToString().Contains("never-leak-var-secret", StringComparison.Ordinal)
            && !setPropAction.ToString().Contains("never-leak-prop-val", StringComparison.Ordinal),
            "SsisActionDto and SsisCloneVariableDto redact Value and PropertyValue in ToString");

        // Azure-SSIS IR Guard preservation: box server SQL logins get WINDOWS_AUTH_REQUIRED before connecting,
        // while Azure SQL Database (EngineEdition == 5) and Azure SQL Managed Instance (EngineEdition == 8) pass preflight!
        var sampleActions = new SsisActionDto[]
        {
            new("createEnvironmentVariable", Folder: "Finance", Environment: "Prod", VariableName: "V1", DataType: "String", Sensitive: true, Value: "secret"),
            new("cloneEnvironment", TargetFolder: "Finance", TargetEnvironment: "ProdCopy", Variables: [new("V1", "Int32", false, "1")]),
            new("setObjectParameterValue", ObjectType: 20, Folder: "Finance", Project: "Loads", ParameterName: "P1", DataType: "String", ValueType: "R", Value: "V1")
        };
        foreach (var act in sampleActions)
        {
            var boxHost = new SsisChecks.FakeHost(auth: "sql", edition: 3);
            using var boxReads = new SsisService(boxHost);
            using var boxActions = new SsisActionService(boxHost, boxReads);
            var boxResult = await boxActions.ExecuteAsync(Wrap(act), CancellationToken.None);

            var azureDbHost = new SsisChecks.FakeHost(auth: "sql", edition: 5);
            using var azureDbReads = new SsisService(azureDbHost);
            using var azureDbActions = new SsisActionService(azureDbHost, azureDbReads);
            var azureDbResult = await azureDbActions.ExecuteAsync(Wrap(act), CancellationToken.None);

            var azureMiHost = new SsisChecks.FakeHost(auth: "sql", edition: 8);
            using var azureMiReads = new SsisService(azureMiHost);
            using var azureMiActions = new SsisActionService(azureMiHost, azureMiReads);
            var azureMiResult = await azureMiActions.ExecuteAsync(Wrap(act), CancellationToken.None);

            check(boxResult.Error?.Code == "WINDOWS_AUTH_REQUIRED" && boxHost.ActionConnections == 0
                && azureDbResult.Error?.Code == "AUTH_KERBEROS" && azureDbHost.ActionConnections == 1
                && azureMiResult.Error?.Code == "AUTH_KERBEROS" && azureMiHost.ActionConnections == 1,
                "Azure-SSIS IR guard blocks box SQL logins before connecting and allows EngineEdition 5 & 8 for " + act.Verb);
        }

        // CatalogWriteError maps real SSISDB error numbers (per sys.messages 1033) cleanly including clone target/variable names, drops wrong numbers (27166, 27181, 27184), and preserves 27123 for WINDOWS_AUTH_REQUIRED.
        var cloneDupVarErr = service.CatalogWriteError(new("cloneEnvironment", TargetFolder: "TargetF", TargetEnvironment: "TargetE"), 27173, activeVariableName: "ApiKey");
        var cloneMissingEnvErr = service.CatalogWriteError(new("cloneEnvironment", TargetFolder: "TargetF", TargetEnvironment: "TargetE"), 27182);
        var missingFolderErr = service.CatalogWriteError(new("createEnvironment", Folder: "MissingF", Environment: "E"), 27104);
        var missingVarErr = service.CatalogWriteError(new("deleteEnvironmentVariable", Folder: "F", Environment: "E", VariableName: "GoneVar"), 27183);
        var missingParamErr = service.CatalogWriteError(new("setObjectParameterValue", Folder: "F", Project: "Proj", ParameterName: "BatchSize"), 27176);
        var missingProjErr = service.CatalogWriteError(new("setObjectParameterValue", Folder: "F", Project: "Proj"), 27194);
        check(service.CatalogWriteError(new("createFolder", Folder: "F"), 27190)?.Code == "ALREADY_EXISTS"
            && service.CatalogWriteError(new("createEnvironment", Folder: "F", Environment: "E"), 27157) is { Code: "ALREADY_EXISTS" } dupEnv1 && dupEnv1.Message.Contains("E", StringComparison.Ordinal)
            && service.CatalogWriteError(new("createEnvironment", Folder: "F", Environment: "E"), 27177) is { Code: "ALREADY_EXISTS" }
            && service.CatalogWriteError(new("createEnvironmentVariable", Folder: "F", Environment: "E", VariableName: "V"), 27173)?.Code == "ALREADY_EXISTS"
            && cloneDupVarErr is { Code: "ALREADY_EXISTS" } && cloneDupVarErr.Message.Contains("ApiKey", StringComparison.Ordinal) && cloneDupVarErr.Message.Contains("TargetE", StringComparison.Ordinal)
            && cloneMissingEnvErr is { Code: "NOT_FOUND" } && cloneMissingEnvErr.Message.Contains("TargetE", StringComparison.Ordinal) && cloneMissingEnvErr.Message.Contains("TargetF", StringComparison.Ordinal)
            && missingFolderErr is { Code: "NOT_FOUND" } && missingFolderErr.Message.Contains("Folder", StringComparison.Ordinal) && missingFolderErr.Message.Contains("MissingF", StringComparison.Ordinal)
            && service.CatalogWriteError(new("deleteEnvironment", Folder: "F", Environment: "E"), 27182)?.Code == "NOT_FOUND"
            && missingVarErr is { Code: "NOT_FOUND" } && missingVarErr.Message.Contains("Variable", StringComparison.Ordinal) && missingVarErr.Message.Contains("GoneVar", StringComparison.Ordinal)
            && missingParamErr is { Code: "NOT_FOUND" } && missingParamErr.Message.Contains("Parameter", StringComparison.Ordinal) && missingParamErr.Message.Contains("BatchSize", StringComparison.Ordinal) && !missingParamErr.Message.Contains("Variable", StringComparison.Ordinal)
            && service.CatalogWriteError(new("setObjectParameterValue", Folder: "F", Project: "Proj"), 27109)?.Code == "NOT_FOUND"
            && missingProjErr is { Code: "NOT_FOUND" } && missingProjErr.Message.Contains("Project", StringComparison.Ordinal) && missingProjErr.Message.Contains("Proj", StringComparison.Ordinal)
            && service.CatalogWriteError(new("createEnvironment", Folder: "F", Environment: "E"), 27181) is null
            && service.CatalogWriteError(new("createEnvironmentVariable", Folder: "F", Environment: "E", VariableName: "V"), 27166) is null
            && service.CatalogWriteError(new("createEnvironment", Folder: "F", Environment: "E"), 27184) is null
            && service.CatalogWriteError(new("createFolder", Folder: "F"), 27123) is null,
            "CatalogWriteError maps real SSISDB error numbers (27190, 27157/27177, 27173, 27104, 27182, 27183, 27176 as parameter, 27109/27194 as project), drops wrong 27166/27181/27184, and preserves 27123");

        // Completed() caps long step summaries on a late 512-step clone failure while preserving every entry in steps[].
        var longPlan = Enumerable.Range(0, 512)
            .Select(i => (Title: "Create variable " + new string('v', 80) + "_" + i, Run: (Func<Task>)(() => i == 511 ? throw new InvalidOperationException("late-fail") : Task.CompletedTask)))
            .ToList();
        var longResult = await service.RunStepsAsync(null, longPlan, _ => Task.FromResult<SsisError?>(null), "clone the environment", "", CancellationToken.None);
        check(longResult.Steps.Count == 512
            && longResult.Steps.Count(s => s.Status == "done") == 511
            && longResult.Steps[511].Status == "failed"
            && longResult.Error is { Code: "BACKEND_ERROR" }
            && longResult.Error.Message.Contains("Completed 511 steps before the failure", StringComparison.Ordinal)
            && longResult.Error.Message.Contains("+506 more", StringComparison.Ordinal)
            && longResult.Error.Message.Length < 1024,
            "RunStepsAsync Completed() caps the summary error message for large multi-step failures while keeping all 512 steps in steps[]: len=" + longResult.Error?.Message.Length);
    }

    /// <summary>Offline checks for Execute Package created-execution outcome reporting and unexpected-exception hardening
    /// in RunStepsAsync, RunEnableClrAsync, and RunCreateStepsAsync.</summary>
    private static async Task StepHardeningAsync(Action<bool, string> check)
    {
        var host = new SsisChecks.FakeHost();
        using var reads = new SsisService(host);
        using var service = new SsisActionService(host, reads);

        // 1. RunStepsAsync catches unexpected non-SqlException, records failed/skipped steps, never leaks exception message, and preserves cancellation.
        var progress = new SsisActionService.JobProgress();
        var unexpectedPlan = new List<(string Title, Func<Task> Run)>
        {
            ("Create the execution", () => { progress.Created(42); return Task.CompletedTask; }),
            ("Set parameter values", () => throw new InvalidOperationException("secret-internal-detail")),
            ("Start the execution", () => Task.CompletedTask)
        };
        var unexpectedRaw = await service.RunStepsAsync(null, unexpectedPlan, _ => Task.FromResult<SsisError?>(null), "execute the package", "", CancellationToken.None);
        var unexpected = service.FinalizeExecutePackageResult(unexpectedRaw, progress);
        check(unexpected.ExecutionId == 42 && unexpected.StartDisposition == SsisStartDisposition.NotStarted
            && unexpected.Steps.Select(s => s.Status).SequenceEqual(["done", "failed", "skipped"])
            && unexpected.Error is { Code: "BACKEND_ERROR" }
            && unexpected.Error.Message.Contains("Completed before the failure: Create the execution.", StringComparison.Ordinal)
            && unexpected.Error.Message.Contains("Execution 42 was created in the catalog but was not started.", StringComparison.Ordinal)
            && !unexpected.Error.Message.Contains(SsisActionService.StoppedCreateNote, StringComparison.Ordinal)
            && !unexpected.Error.Message.Contains("secret-internal-detail", StringComparison.Ordinal)
            && unexpected.Steps[1].Message is { } stepMsg && !stepMsg.Contains("secret-internal-detail", StringComparison.Ordinal),
            "RunStepsAsync catches unexpected exceptions with neutral BACKEND_ERROR, skips remaining steps, and FinalizeExecutePackageResult names the created execution ID: "
            + JsonSerializer.Serialize(unexpected, Json));

        // 2. FinalizeExecutePackageResult: generic note only when cancelled with executionId == 0; none on failure with executionId == 0; specific ID on cancel with executionId > 0.
        using (var cts = new CancellationTokenSource())
        {
            var cancelBeforeCreate = service.FinalizeExecutePackageResult(await service.RunStepsAsync(null,
            [
                ("Create the execution", () => { cts.Cancel(); throw new OperationCanceledException(cts.Token); }),
                ("Start the execution", () => Task.CompletedTask)
            ], _ => Task.FromResult<SsisError?>(null), "execute the package", "", cts.Token), new());
            check(cancelBeforeCreate.ExecutionId is null && cancelBeforeCreate.StartDisposition == SsisStartDisposition.NotStarted
                && cancelBeforeCreate.Steps.Select(s => s.Status).SequenceEqual(["cancelled", "skipped"])
                && cancelBeforeCreate.Error is { Code: "CANCELLED" }
                && cancelBeforeCreate.Error.Message.Contains(SsisActionService.StoppedCreateNote, StringComparison.Ordinal),
                "Execute Package cancelled before executionId is known keeps the generic Created execution note: " + cancelBeforeCreate.Error?.Message);
        }
        using (var cts = new CancellationTokenSource())
        {
            var launch = new SsisActionService.JobProgress();
            var cancelAfterCreate = service.FinalizeExecutePackageResult(await service.RunStepsAsync(null,
            [
                ("Create the execution", () => { launch.Created(77); return Task.CompletedTask; }),
                ("Start the execution", () => { cts.Cancel(); return launch.StartAsync(() => Task.FromResult<int?>(0), cts.Token); })
            ], _ => Task.FromResult<SsisError?>(null), "execute the package", "", cts.Token), launch);
            check(cancelAfterCreate.ExecutionId == 77 && cancelAfterCreate.StartDisposition == SsisStartDisposition.NotStarted
                && cancelAfterCreate.Steps.Select(s => s.Status).SequenceEqual(["done", "cancelled"])
                && cancelAfterCreate.Error is { Code: "CANCELLED" }
                && cancelAfterCreate.Error.Message.Contains("Execution 77 was created in the catalog but was not started.", StringComparison.Ordinal)
                && !cancelAfterCreate.Error.Message.Contains(SsisActionService.StoppedCreateNote, StringComparison.Ordinal),
                "Execute Package cancelled after create_execution reports the specific execution ID instead of the generic note: " + cancelAfterCreate.Error?.Message);
        }
        var failedBeforeCreate = service.FinalizeExecutePackageResult(await service.RunStepsAsync(null,
        [
            ("Create the execution", () => throw new InvalidOperationException("boom")),
            ("Start the execution", () => Task.CompletedTask)
        ], _ => Task.FromResult<SsisError?>(null), "execute the package", "", CancellationToken.None), new());
        check(failedBeforeCreate.ExecutionId is null
            && failedBeforeCreate.Error is { Code: "BACKEND_ERROR" }
            && !failedBeforeCreate.Error.Message.Contains("was created in the catalog", StringComparison.Ordinal)
            && !failedBeforeCreate.Error.Message.Contains(SsisActionService.StoppedCreateNote, StringComparison.Ordinal),
            "Execute Package failing before create_execution omits any created-execution note");

        // 3. RunEnableClrAsync catches unexpected exceptions with neutral BACKEND_ERROR and skips remaining steps; preserves cancellation.
        var titles = SsisCatalog.Current.Action("createCatalog")!.Steps;
        var clrSteps = new List<ActionStepDto>();
        var clrFailed = await service.RunEnableClrAsync(titles[0], titles.Skip(1), clrSteps,
            () => throw new InvalidOperationException("clr-secret-detail"),
            _ => SsisErrors.Create(SsisCatalog.Current, "SQL_ERROR", "sql"), CancellationToken.None);
        check(clrFailed is { Error.Code: "BACKEND_ERROR" }
            && clrFailed.Steps.Select(s => s.Status).SequenceEqual(["failed", "skipped", "skipped", "skipped", "skipped"])
            && !clrFailed.Error.Message.Contains("clr-secret-detail", StringComparison.Ordinal),
            "RunEnableClrAsync catches unexpected exceptions with neutral BACKEND_ERROR and marks remaining steps skipped");

        // 4. RunCreateStepsAsync catches unexpected exceptions: invokes RemoveAsync + CleanupStep + Outcome when Restored, and skips RemoveAsync when not Restored.
        await using var closed = new SqlConnection();
        var afterRestoreCreated = new CreatedObjects();
        var afterRestoreSteps = new List<ActionStepDto> { new("done", titles[0]) };
        var afterRestore = await service.RunCreateStepsAsync(closed, "SSISDB", "17.0.1000.7", clrEnabled: true, afterRestoreSteps,
        [
            (titles[1], () => { afterRestoreCreated.Restored = true; afterRestoreCreated.Recovered = true; return Task.CompletedTask; }),
            (titles[2], () => throw new InvalidOperationException("master-key-secret")),
            (titles[3], () => Task.CompletedTask)
        ], afterRestoreCreated, (_, _, _, _) => SsisErrors.Create(SsisCatalog.Current, "SQL_ERROR", "sql"), CancellationToken.None);
        check(afterRestore.Error is { Code: "BACKEND_ERROR" }
            && afterRestore.Steps.Select(s => s.Status).SequenceEqual(["done", "done", "failed", "skipped", "failed"])
            && afterRestore.Steps[^1] is { Title: "Remove the incomplete catalog", Compensates: true }
            && afterRestore.Error.Message.Contains("SSISDB", StringComparison.Ordinal)
            && afterRestore.Error.Message.Contains("CLR integration stays enabled.", StringComparison.Ordinal)
            && !afterRestore.Error.Message.Contains("master-key-secret", StringComparison.Ordinal),
            "RunCreateStepsAsync invokes RemoveAsync and appends cleanup step/outcome on unexpected exception after restore: " + afterRestore.Error?.Message);

        var beforeRestoreCreated = new CreatedObjects();
        var beforeRestoreSteps = new List<ActionStepDto> { new("done", titles[0]) };
        var beforeRestore = await service.RunCreateStepsAsync(closed, "SSISDB", "17.0.1000.7", clrEnabled: true, beforeRestoreSteps,
        [
            (titles[1], () => throw new InvalidOperationException("pre-restore-secret")),
            (titles[2], () => Task.CompletedTask)
        ], beforeRestoreCreated, (_, _, _, _) => SsisErrors.Create(SsisCatalog.Current, "SQL_ERROR", "sql"), CancellationToken.None);
        check(beforeRestore.Error is { Code: "BACKEND_ERROR" }
            && beforeRestore.Steps.Select(s => s.Status).SequenceEqual(["done", "failed", "skipped"])
            && !beforeRestore.Steps.Any(s => s.Compensates == true)
            && beforeRestore.Error.Message.Contains("CLR integration stays enabled.", StringComparison.Ordinal)
            && !beforeRestore.Error.Message.Contains("pre-restore-secret", StringComparison.Ordinal),
            "RunCreateStepsAsync omits cleanup step when unexpected exception occurs before restore starts");

        using (var cts = new CancellationTokenSource())
        {
            var cancelCreated = new CreatedObjects();
            var cancelSteps = new List<ActionStepDto>();
            var cancelledCreate = await service.RunCreateStepsAsync(closed, "SSISDB", "17.0.1000.7", clrEnabled: false, cancelSteps,
            [
                (titles[1], () => { cancelCreated.Restored = true; cancelCreated.Recovered = true; return Task.CompletedTask; }),
                (titles[2], () => { cts.Cancel(); throw new OperationCanceledException(cts.Token); }),
                (titles[3], () => Task.CompletedTask)
            ], cancelCreated, (_, _, _, _) => SsisErrors.Create(SsisCatalog.Current, "SQL_ERROR", "sql"), cts.Token);
            check(cancelledCreate.Error is { Code: "CANCELLED" }
                && cancelledCreate.Steps.Select(s => s.Status).SequenceEqual(["done", "cancelled", "skipped", "failed"])
                && cancelledCreate.Steps[^1] is { Title: "Remove the incomplete catalog", Compensates: true },
                "RunCreateStepsAsync preserves OperationCanceledException cancellation and cleanup semantics");
        }
    }
}
