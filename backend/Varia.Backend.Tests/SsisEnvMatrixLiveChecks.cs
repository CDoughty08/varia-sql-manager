using System.Text;
using System.Text.Json;
using Varia.Backend.Ssis;
using Varia.Ssis.Core;

namespace Varia.Backend.Tests;

/// <summary>
/// Live checks for PR 7D against the fake <c>SSISDB</c> catalog (<c>VARIA_TEST_SQL_SCRATCH=1</c>):
/// verifies Error <c>27123</c> (<c>WINDOWS_AUTH_REQUIRED</c>) refusal on SQL Auth (both preflight and all 4 fake
/// catalog procedures), unconditional <c>CASE WHEN sensitive = 1 THEN NULL</c> redaction on both
/// <c>catalog.object_parameters</c> and <c>catalog.environment_variables</c>, live <c>ssisStudio.envMatrix.load</c>
/// &amp; <c>ssisStudio.envMatrix.applySync</c>, and real SQL execution of T-SQL emitted by
/// <c>ssisStudio.envMatrix.generateSyncScript</c>.
/// </summary>
internal static class SsisEnvMatrixLiveChecks
{
    public static async Task RunAsync(
        Action<bool, string> check,
        SqlService service,
        ConnectionInfo info,
        Func<string, ConnectOptions> live,
        JsonSerializerOptions json)
    {
        _ = live;
        if (Environment.GetEnvironmentVariable("VARIA_TEST_SQL_SCRATCH") != "1")
        {
            Console.WriteLine("SSIS env matrix live checks skipped. Set VARIA_TEST_SQL_SCRATCH=1 to run against the fake SSISDB catalog.");
            return;
        }

        async Task<SqlRun> Sql(string text, string database = "master", string? session = null)
        {
            var id = session ?? Guid.NewGuid().ToString();
            try
            {
                var result = (QueryResult)await service.DispatchAsync("query.execute", JsonSerializer.SerializeToElement(
                    new QueryArgs(info.Id, id, database, text, Guid.NewGuid().ToString(), 100_000, 300, StopOnError: true), json), json);
                return new(result.Status, result.Error?.Message, [.. result.ResultSets.Select(set => LiveResultChecks.RowsOf(service.Results, set))]);
            }
            finally { if (session is null) await service.DispatchAsync("query.session.close", JsonSerializer.SerializeToElement(new SessionArgs(id), json), json); }
        }

        Task<SqlRun> Run(string text, string database) => Sql(text, database);
        var folder = SsisManifest.Folder();
        var manifest = SsisManifest.Parse(File.ReadAllText(SsisManifest.PathOf()));
        var expected = manifest.Catalogs[^1];
        await using var scratch = ScratchDatabase.Bare(Run);
        var db = await scratch.CreateSsisAsync(expected.Database.Collation);

        async Task<SqlRun> Exec(string text)
        {
            var r = await Sql(text, db);
            if (r.Status != "completed")
                throw new InvalidOperationException("Fake catalog step failed: " + r.Error);
            return r;
        }

        await Exec(File.ReadAllText(Path.Combine(folder, "schema.sql")));
        await Exec(File.ReadAllText(Path.Combine(folder, "procedures.sql")));

        var tempRoot = Path.Combine(Path.GetTempPath(), $"varia-pr7d-live-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempRoot);
        var options = service.Ssis.Options;
        var sqlAuth = ((ISsisHost)service).Authentication(info.Id) == "sql";

        try
        {
            options.CatalogDatabase = db;
            options.IgnoreLinuxHost = true;

            // Scaffold a local SSIS project with Project.params (including sensitive + required params)
            var projDir = Path.Combine(tempRoot, "MatrixProj");
            Directory.CreateDirectory(projDir);
            var pkg = new DtsxPackage { ObjectName = "Main", DtsId = "{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}" };
            pkg.PackageParameters.Add(new DtsxPackageParameter
            {
                ObjectName = "PkgTimeout",
                DtsId = "{11111111-1111-1111-1111-111111111111}",
                DataType = 3, // Int32
                Value = "60",
                Required = false,
            });
            File.WriteAllText(Path.Combine(projDir, "Main.dtsx"), DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit), new UTF8Encoding(false));

            var prms = new ProjectParamsDocument();
            prms.Parameters.Add(new SsisProjectParameter { Name = "BatchSize", Id = "{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}", DataType = 9, Value = "1000" });
            prms.Parameters.Add(new SsisProjectParameter { Name = "TaxRate", Id = "{CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCCCC}", DataType = 15, Value = "0.0825" });
            prms.Parameters.Add(new SsisProjectParameter { Name = "ApiSecret", Id = "{DDDDDDDD-DDDD-DDDD-DDDD-DDDDDDDDDDDD}", DataType = 18, Sensitive = true, Required = true, Value = "LOCAL_SECRET_NEVER_EXPOSE" });
            File.WriteAllText(Path.Combine(projDir, "Project.params"), ProjectParamsSerializer.Write(prms), new UTF8Encoding(false));

            var project = new SsisProject
            {
                Name = "MatrixProj",
                ProjectGuid = "{EEEEEEEE-EEEE-EEEE-EEEE-EEEEEEEEEEEE}",
                Packages = { new SsisProjectPackageEntry { Name = "Main.dtsx", RelativePath = "Main.dtsx", DtsId = pkg.DtsId, EntryPoint = true } },
            };
            var dtprojPath = Path.Combine(projDir, "MatrixProj.dtproj");
            File.WriteAllText(dtprojPath, SsisProjectSerializer.Write(project), new UTF8Encoding(false));

            // Seed folder + project + object_parameters (including a raw non-null sensitive value to verify CASE WHEN sensitive=1 THEN NULL!)
            await Exec("EXEC [catalog].[varia_fake_seed] @folder_name = N'Finance', @project_name = N'MatrixProj', @package_name = N'Main.dtsx';");
            await Exec(
                "DECLARE @pid bigint = (SELECT [project_id] FROM [catalog].[projects] WHERE [name] = N'MatrixProj');\n"
                + "INSERT [catalog].[object_parameters] ([project_id], [object_type], [object_name], [parameter_name], [data_type], [required], [sensitive], [design_default_value], [default_value], [value_type], [value_set], [referenced_variable_name], [validation_status])\n"
                + "VALUES\n"
                + "(@pid, 20, N'MatrixProj', N'BatchSize', N'Int32', 0, 0, CAST(CAST(1000 AS int) AS sql_variant), NULL, 'V', 0, NULL, 'N'),\n"
                + "(@pid, 20, N'MatrixProj', N'TaxRate', N'Decimal', 0, 0, CAST(CAST(0.0825 AS decimal(5, 4)) AS sql_variant), NULL, 'V', 0, NULL, 'N'),\n"
                + "(@pid, 20, N'MatrixProj', N'ApiSecret', N'String', 1, 1, CAST(CAST(N'SENSITIVE_PARAM_SHOULD_BE_NULL' AS nvarchar(4000)) AS sql_variant), CAST(CAST(N'SENSITIVE_PARAM_OVERRIDE_SHOULD_BE_NULL' AS nvarchar(4000)) AS sql_variant), 'R', 1, N'ApiSecret', 'N'),\n"
                + "(@pid, 30, N'Main.dtsx', N'PkgTimeout', N'Int32', 0, 0, CAST(CAST(60 AS int) AS sql_variant), NULL, 'V', 0, NULL, 'N');");

            // 1. Verify Error 27123 refusal on SQL Auth (client preflight + all 4 fake catalog procs)
            if (sqlAuth)
            {
                var preflight = (SsisStudioEnvApplySyncResult)await service.DispatchAsync("ssisStudio.envMatrix.applySync", JsonSerializer.SerializeToElement(
                    new SsisStudioEnvApplySyncArgs(info.Id, Trusted: true, [new SsisStudioEnvSyncOperationDto("createEnvironment", "Finance", EnvironmentName: "Dev")]), json), json);
                check(!preflight.Ok && preflight.ErrorCode == "WINDOWS_AUTH_REQUIRED",
                    "live envMatrix.applySync refuses SQL Auth preflight with WINDOWS_AUTH_REQUIRED (Error 27123)");

                options.IgnoreSqlAuthentication = true;
                var procRefused = (SsisStudioEnvApplySyncResult)await service.DispatchAsync("ssisStudio.envMatrix.applySync", JsonSerializer.SerializeToElement(
                    new SsisStudioEnvApplySyncArgs(info.Id, Trusted: true, [new SsisStudioEnvSyncOperationDto("createEnvironment", "Finance", EnvironmentName: "Dev")]), json), json);
                check(!procRefused.Ok && procRefused.ErrorCode == "WINDOWS_AUTH_REQUIRED",
                    "fake SSISDB catalog.create_environment raises SQL Error 27123 for SQL Server Authentication");

                var allFourCodes = await Exec(
                    "DECLARE @c1 int = 0, @c2 int = 0, @c3 int = 0, @c4 int = 0, @v sql_variant = CAST(N'x' AS nvarchar(4000));\n"
                    + "BEGIN TRY EXEC [catalog].[create_environment] @folder_name = N'Finance', @environment_name = N'Dev'; END TRY BEGIN CATCH SET @c1 = ERROR_NUMBER(); END CATCH\n"
                    + "BEGIN TRY EXEC [catalog].[create_environment_variable] @folder_name = N'Finance', @environment_name = N'Dev', @variable_name = N'V', @data_type = N'String', @sensitive = 0, @value = @v; END TRY BEGIN CATCH SET @c2 = ERROR_NUMBER(); END CATCH\n"
                    + "BEGIN TRY EXEC [catalog].[set_environment_variable_value] @folder_name = N'Finance', @environment_name = N'Dev', @variable_name = N'V', @value = @v; END TRY BEGIN CATCH SET @c3 = ERROR_NUMBER(); END CATCH\n"
                    + "BEGIN TRY EXEC [catalog].[set_object_parameter_value] @object_type = 20, @folder_name = N'Finance', @project_name = N'MatrixProj', @parameter_name = N'BatchSize', @parameter_value = @v, @object_name = NULL, @value_type = 'V'; END TRY BEGIN CATCH SET @c4 = ERROR_NUMBER(); END CATCH\n"
                    + "SELECT @c1, @c2, @c3, @c4;");
                check(allFourCodes.Sets[0][0] is ["27123", "27123", "27123", "27123"],
                    "all 4 fake SSISDB env procedures raise Error 27123 for SQL Server Authentication");

                await Exec("UPDATE [catalog].[varia_fake_settings] SET [refuse_sql_auth] = 0;");
            }
            else if (await scratch.CreateLoginAsync())
            {
                var login = scratch.Login!;
                var quoted = "[" + login.Replace("]", "]]") + "]";
                var lit = "N'" + login.Replace("'", "''") + "'";
                await Exec($"CREATE USER {quoted} FOR LOGIN {quoted};\nGRANT EXECUTE, SELECT ON SCHEMA::[catalog] TO {quoted};");
                var codes = await Exec($"EXECUTE AS LOGIN = {lit};\n"
                    + "DECLARE @c1 int = 0, @c2 int = 0, @c3 int = 0, @c4 int = 0, @v sql_variant = CAST(N'x' AS nvarchar(4000));\n"
                    + "BEGIN TRY EXEC [catalog].[create_environment] @folder_name = N'Finance', @environment_name = N'Dev'; END TRY BEGIN CATCH SET @c1 = ERROR_NUMBER(); END CATCH\n"
                    + "BEGIN TRY EXEC [catalog].[create_environment_variable] @folder_name = N'Finance', @environment_name = N'Dev', @variable_name = N'V', @data_type = N'String', @sensitive = 0, @value = @v; END TRY BEGIN CATCH SET @c2 = ERROR_NUMBER(); END CATCH\n"
                    + "BEGIN TRY EXEC [catalog].[set_environment_variable_value] @folder_name = N'Finance', @environment_name = N'Dev', @variable_name = N'V', @value = @v; END TRY BEGIN CATCH SET @c3 = ERROR_NUMBER(); END CATCH\n"
                    + "BEGIN TRY EXEC [catalog].[set_object_parameter_value] @object_type = 20, @folder_name = N'Finance', @project_name = N'MatrixProj', @parameter_name = N'BatchSize', @parameter_value = @v, @object_name = NULL, @value_type = 'V'; END TRY BEGIN CATCH SET @c4 = ERROR_NUMBER(); END CATCH\n"
                    + "REVERT;\nSELECT @c1, @c2, @c3, @c4;");
                check(codes.Sets[0][0] is ["27123", "27123", "27123", "27123"],
                    "all 4 fake SSISDB env procedures refuse SQL Server login with Error 27123");
            }

            // 2. Apply sync creating Dev + Prod environments, typed variables, and parameter bindings
            var applyRes = (SsisStudioEnvApplySyncResult)await service.DispatchAsync("ssisStudio.envMatrix.applySync", JsonSerializer.SerializeToElement(
                new SsisStudioEnvApplySyncArgs(info.Id, Trusted: true,
                [
                    new SsisStudioEnvSyncOperationDto("createEnvironment", "Finance", EnvironmentName: "Dev", EnvironmentDescription: "Dev environment"),
                    new SsisStudioEnvSyncOperationDto("createEnvironment", "Finance", EnvironmentName: "Prod", EnvironmentDescription: "Prod environment"),
                    new SsisStudioEnvSyncOperationDto("createVariable", "Finance", EnvironmentName: "Dev", VariableName: "BatchSize", DataType: "Int32", Value: "1000"),
                    new SsisStudioEnvSyncOperationDto("createVariable", "Finance", EnvironmentName: "Prod", VariableName: "BatchSize", DataType: "Int32", Value: "50000"),
                    new SsisStudioEnvSyncOperationDto("createVariable", "Finance", EnvironmentName: "Prod", VariableName: "TaxRate", DataType: "Decimal", Value: "12345678901234567890.12345678"),
                    new SsisStudioEnvSyncOperationDto("createVariable", "Finance", EnvironmentName: "Dev", VariableName: "ApiSecret", DataType: "String", Sensitive: true, Value: "WRITE_ONLY_DEV_SECRET"),
                    new SsisStudioEnvSyncOperationDto("createVariable", "Finance", EnvironmentName: "Prod", VariableName: "OrphanVar", DataType: "String", Value: "legacy"),
                    new SsisStudioEnvSyncOperationDto("bindParameterToEnvVar", "Finance", ProjectName: "MatrixProj", ObjectType: 20, ParameterName: "BatchSize", ReferencedVariableName: "BatchSize"),
                    new SsisStudioEnvSyncOperationDto("bindParameterToEnvVar", "Finance", ProjectName: "MatrixProj", ObjectType: 20, ParameterName: "TaxRate", ReferencedVariableName: "TaxRate"),
                ]), json), json);
            check(applyRes.Ok && applyRes.AppliedCount == 9,
                "live envMatrix.applySync creates environments, typed variables (incl. wide Decimal & sensitive), and parameter bindings");

            // Directly stuff a plaintext value into the sensitive environment_variables row to prove CASE WHEN v.sensitive = 1 THEN NULL!
            await Exec("UPDATE [catalog].[environment_variables] SET [value] = CAST(N'SENSITIVE_VAR_SHOULD_BE_NULL' AS nvarchar(4000)) WHERE [name] = N'ApiSecret';");

            // 3. Load matrix via ssisStudio.envMatrix.load and verify statuses + zero secret leakage
            var loaded = (SsisStudioEnvMatrixLoadResult)await service.DispatchAsync("ssisStudio.envMatrix.load", JsonSerializer.SerializeToElement(
                new SsisStudioEnvMatrixLoadArgs(
                    ConnectionId: info.Id,
                    SolutionSessionId: Guid.NewGuid().ToString("D"),
                    RootPath: tempRoot,
                    ProjectPath: dtprojPath,
                    ProjectKey: "matrixproj",
                    FolderName: "Finance",
                    ProjectName: "MatrixProj",
                    SelectedEnvironments: [new("Finance", "Dev"), new("Finance", "Prod")],
                    IncludePackageParameters: true), json), json);

            var loadedJson = JsonSerializer.Serialize(loaded, json);
            check(loaded.CatalogAvailable && loaded.ProjectDeployed && loaded.Columns.Count == 2,
                "live envMatrix.load reads catalog folders, environments, object_parameters, and environment_variables");
            check(!loadedJson.Contains("SENSITIVE_PARAM_SHOULD_BE_NULL", StringComparison.Ordinal)
                && !loadedJson.Contains("SENSITIVE_PARAM_OVERRIDE_SHOULD_BE_NULL", StringComparison.Ordinal)
                && !loadedJson.Contains("SENSITIVE_VAR_SHOULD_BE_NULL", StringComparison.Ordinal)
                && !loadedJson.Contains("WRITE_ONLY_DEV_SECRET", StringComparison.Ordinal)
                && !loadedJson.Contains("LOCAL_SECRET_NEVER_EXPOSE", StringComparison.Ordinal),
                "live envMatrix.load CASE WHEN sensitive=1 THEN NULL never leaks sensitive values from object_parameters or environment_variables");

            var batchRow = loaded.Rows.Single(r => r.ObjectType == 20 && r.ParameterName == "BatchSize");
            var apiRow = loaded.Rows.Single(r => r.ObjectType == 20 && r.ParameterName == "ApiSecret");
            var orphan = loaded.Rows.Single(r => r.RowKind == "orphanEnvVariable" && r.ParameterName == "OrphanVar");
            check(batchRow.Cells[0].Status == "Matched"
                && batchRow.Cells[1].Status == "OverrideActive" && batchRow.Cells[1].DisplayValue == "50000"
                && apiRow.Cells[0].Status == "OverrideActive" && apiRow.Cells[0].DisplayValue == "[Sensitive]"
                && apiRow.Cells[1].Status == "MissingRequired"
                && orphan.Cells[1].Status == "OrphanEnvVariable",
                "live envMatrix.load computes Matched, OverrideActive, MissingRequired, and OrphanEnvVariable accurately");

            // A deployed sensitive parameter masks its plain variable, matched without case; the query says so, so the row limit does not matter.
            await Exec("UPDATE op SET [sensitive] = 1, [referenced_variable_name] = N'BATCHSIZE' FROM [catalog].[object_parameters] AS op WHERE op.[parameter_name] = N'PkgTimeout';");
            var masked = (SsisStudioEnvMatrixLoadResult)await service.DispatchAsync("ssisStudio.envMatrix.load", JsonSerializer.SerializeToElement(
                new SsisStudioEnvMatrixLoadArgs(info.Id, Guid.NewGuid().ToString("D"), tempRoot, dtprojPath, "matrixproj", "Finance", "MatrixProj",
                    [new("Finance", "Prod")], IncludePackageParameters: false), json), json);
            var maskedBatch = masked.Rows.Single(r => r.ObjectType == 20 && r.ParameterName == "BatchSize").Cells[0];
            check(maskedBatch is { DisplayValue: "[Sensitive]", ValueMasked: true } && !JsonSerializer.Serialize(masked, json).Contains("50000", StringComparison.Ordinal)
                && masked.Rows.Single(r => r.ParameterName == "OrphanVar").Cells[0] is { DisplayValue: "legacy", ValueMasked: false },
                "live envMatrix.load withholds a plain variable that a deployed sensitive parameter uses, and only that one");

            // 4. Generate T-SQL script and execute it directly against SQL Server to prove real T-SQL validity (zero Msg 156 / Error 206)!
            var scriptRes = (SsisStudioEnvSyncScriptResult)await service.DispatchAsync("ssisStudio.envMatrix.generateSyncScript", JsonSerializer.SerializeToElement(
                new SsisStudioEnvSyncScriptArgs(
                    Operations:
                    [
                        new SsisStudioEnvSyncOperationDto("createEnvironment", "Finance", EnvironmentName: "QA", EnvironmentDescription: "QA Env"),
                        new SsisStudioEnvSyncOperationDto("createVariable", "Finance", EnvironmentName: "QA", VariableName: "BatchSize", DataType: "Int32", Value: "2500"),
                        new SsisStudioEnvSyncOperationDto("setVariableValue", "Finance", EnvironmentName: "QA", VariableName: "BatchSize", DataType: "Int32", Value: "3000"),
                        new SsisStudioEnvSyncOperationDto("createVariable", "Finance", EnvironmentName: "QA", VariableName: "Rate", DataType: "Decimal", Value: "12345678901234567890.12345678"),
                        new SsisStudioEnvSyncOperationDto("createVariable", "Finance", EnvironmentName: "QA", VariableName: "When", DataType: "DateTime", Value: "2026-12-05T15:00:00.0000000"),
                    ],
                    CatalogDatabase: db), json), json);
            await Exec(scriptRes.Script);
            var qaVal = await Exec("SELECT CONVERT(nvarchar(64), v.[value]) FROM [catalog].[environment_variables] AS v JOIN [catalog].[environments] AS e ON e.[environment_id] = v.[environment_id] WHERE e.[name] = N'QA' AND v.[name] = N'BatchSize';");
            check(qaVal.Sets[0][0] is ["3000"],
                "generated T-SQL executes cleanly against SQL Server with zero Msg 156 / Error 206 errors");
        }
        finally
        {
            options.CatalogDatabase = SsisCatalog.Current.CatalogDatabase;
            options.IgnoreLinuxHost = false;
            options.IgnoreSqlAuthentication = false;
            service.Ssis.Forget(info.Id);
            service.ClearPoolsFor(info.Id, db);
            try { Directory.Delete(tempRoot, recursive: true); } catch { }
        }
    }
}
