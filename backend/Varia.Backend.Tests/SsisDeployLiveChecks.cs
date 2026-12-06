using System.Text;
using System.Text.Json;
using Varia.Backend.Ssis;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Packaging;

namespace Varia.Backend.Tests;

/// <summary>
/// Live checks for PR 5A against the fake <c>SSISDB</c> catalog (<c>VARIA_TEST_SQL_SCRATCH=1</c>):
/// verifies Error 27123 (<c>WINDOWS_AUTH_REQUIRED</c>) refusal on SQL Auth (both preflight and fake
/// stored procedures), streaming <c>catalog.deploy_project</c> via <c>FileStream</c> (<c>ssisStudio.deployProject</c>),
/// Pre-Deploy Diff against deployed revisions (<c>ssisStudio.diffDeploy</c>), and streaming
/// <c>catalog.get_project</c> via <c>CommandBehavior.SequentialAccess</c> (<c>ssisStudio.importProject</c>).
/// </summary>
internal static class SsisDeployLiveChecks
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
            Console.WriteLine("SSIS deploy live checks skipped. Set VARIA_TEST_SQL_SCRATCH=1 to run against the fake SSISDB catalog.");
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

        var tempRoot = Path.Combine(Path.GetTempPath(), $"varia-pr5a-live-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempRoot);
        var options = service.Ssis.Options;
        var sqlAuth = ((ISsisHost)service).Authentication(info.Id) == "sql";

        try
        {
            options.CatalogDatabase = db;
            options.IgnoreLinuxHost = true;

            // Scaffold a local SSIS project and build its .ispac into bin/
            var projDir = Path.Combine(tempRoot, "LiveDeployProj");
            Directory.CreateDirectory(projDir);
            var pkg = new DtsxPackage { ObjectName = "Main.dtsx", DtsId = "{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}" };
            pkg.ObjectName = "Main";
            File.WriteAllText(Path.Combine(projDir, "Main.dtsx"), DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit), new UTF8Encoding(false));
            var prms = new ProjectParamsDocument();
            prms.Parameters.Add(new SsisProjectParameter { Name = "BatchSize", Id = "{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}", DataType = 3, Value = "5000" });
            File.WriteAllText(Path.Combine(projDir, "Project.params"), ProjectParamsSerializer.Write(prms), new UTF8Encoding(false));
            var project = new SsisProject
            {
                Name = "LiveDeployProj",
                ProjectGuid = "{CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCCCC}",
                Packages = { new SsisProjectPackageEntry { Name = "Main.dtsx", RelativePath = "Main.dtsx", DtsId = pkg.DtsId, EntryPoint = true } },
            };
            var dtprojPath = Path.Combine(projDir, "LiveDeployProj.dtproj");
            File.WriteAllText(dtprojPath, SsisProjectSerializer.Write(project), new UTF8Encoding(false));

            var built = (SsisStudioBuildIspacResult)await service.DispatchAsync("ssisStudio.buildIspac", JsonSerializer.SerializeToElement(
                new SsisStudioBuildIspacArgs(tempRoot, dtprojPath, Trusted: true, Configuration: "Release"), json), json);
            check(built.IspacPath is not null && File.Exists(built.IspacPath),
                "live check builds deterministic .ispac into bin/");

            // 1. Verify Error 27123 refusal on SQL Auth (preflight + fake catalog procedures)
            if (sqlAuth)
            {
                var preflightRefused = (SsisStudioDeployProjectResult)await service.DispatchAsync("ssisStudio.deployProject", JsonSerializer.SerializeToElement(
                    new SsisStudioDeployProjectArgs(info.Id, tempRoot, built.IspacPath!, "Finance", "LiveDeployProj", Trusted: true, CreateFolderIfMissing: true), json), json);
                check(!preflightRefused.Ok && preflightRefused.ErrorCode == "WINDOWS_AUTH_REQUIRED",
                    "live deployProject refuses SQL Auth preflight with WINDOWS_AUTH_REQUIRED (Error 27123)");

                var importPreflightRefused = false;
                try
                {
                    await service.DispatchAsync("ssisStudio.importProject", JsonSerializer.SerializeToElement(
                        new SsisStudioImportProjectArgs("ssisdb", Path.Combine(tempRoot, "imp-refused"), ConnectionId: info.Id, FolderName: "Finance", ProjectName: "LiveDeployProj"), json), json);
                }
                catch (RequestException ex) when (ex.Code == "WINDOWS_AUTH_REQUIRED")
                {
                    importPreflightRefused = true;
                }
                check(importPreflightRefused, "live importProject refuses SQL Auth preflight with WINDOWS_AUTH_REQUIRED (Error 27123)");

                // Bypass client preflight to prove the fake catalog's deploy_project & get_project themselves raise 27123!
                options.IgnoreSqlAuthentication = true;
                var procRefused = (SsisStudioDeployProjectResult)await service.DispatchAsync("ssisStudio.deployProject", JsonSerializer.SerializeToElement(
                    new SsisStudioDeployProjectArgs(info.Id, tempRoot, built.IspacPath!, "Finance", "LiveDeployProj", Trusted: true, CreateFolderIfMissing: true), json), json);
                check(!procRefused.Ok && procRefused.ErrorCode == "WINDOWS_AUTH_REQUIRED",
                    "fake SSISDB catalog.deploy_project raises SQL Error 27123 for SQL Server Authentication");

                // Switch fake catalog's SQL-auth gate off so we can test the full streaming deploy/diff/import pipeline on CI!
                await Exec("UPDATE [catalog].[varia_fake_settings] SET [refuse_sql_auth] = 0;");
            }
            else if (await scratch.CreateLoginAsync())
            {
                var login = scratch.Login!;
                var quoted = "[" + login.Replace("]", "]]") + "]";
                var lit = "N'" + login.Replace("'", "''") + "'";
                await Exec($"CREATE USER {quoted} FOR LOGIN {quoted};\nGRANT EXECUTE, SELECT ON SCHEMA::[catalog] TO {quoted};");
                var codes = await Exec($"EXECUTE AS LOGIN = {lit};\nDECLARE @cf int = 0, @dp int = 0, @gp int = 0;\n"
                    + "BEGIN TRY DECLARE @fid bigint; EXEC [catalog].[create_folder] @folder_name = N'F', @folder_id = @fid OUTPUT; END TRY BEGIN CATCH SET @cf = ERROR_NUMBER(); END CATCH\n"
                    + "BEGIN TRY DECLARE @oid bigint; EXEC [catalog].[deploy_project] @folder_name = N'F', @project_name = N'P', @project_stream = 0x01, @operation_id = @oid OUTPUT; END TRY BEGIN CATCH SET @dp = ERROR_NUMBER(); END CATCH\n"
                    + "BEGIN TRY EXEC [catalog].[get_project] @folder_name = N'F', @project_name = N'P'; END TRY BEGIN CATCH SET @gp = ERROR_NUMBER(); END CATCH\n"
                    + "REVERT;\nSELECT @cf, @dp, @gp;");
                check(codes.Sets[0][0] is ["27123", "27123", "27123"],
                    "fake SSISDB create_folder, deploy_project, and get_project refuse SQL Server login with Error 27123");
            }

            // 2. Pre-Deploy Diff against empty catalog reports IsNewProject = true
            var diffNew = (SsisStudioDiffDeployResult)await service.DispatchAsync("ssisStudio.diffDeploy", JsonSerializer.SerializeToElement(
                new SsisStudioDiffDeployArgs(info.Id, ListCatalogOnly: false, RootPath: tempRoot, ProjectPath: dtprojPath, IspacPath: built.IspacPath, FolderName: "Finance", ProjectName: "LiveDeployProj"), json), json);
            check(diffNew.CatalogAvailable && diffNew.Diff is { IsNewProject: true, AddedCount: >= 2 },
                "live diffDeploy reports IsNewProject before first deployment");

            // 3. Streaming deployProject creates folder and deploys .ispac
            var deployed1 = (SsisStudioDeployProjectResult)await service.DispatchAsync("ssisStudio.deployProject", JsonSerializer.SerializeToElement(
                new SsisStudioDeployProjectArgs(info.Id, tempRoot, built.IspacPath!, "Finance", "LiveDeployProj", Trusted: true, CreateFolderIfMissing: true), json), json);
            check(deployed1.Ok && deployed1.FolderCreated && deployed1.OperationId is > 0 && deployed1.IspacSizeBytes == built.SizeBytes,
                "live deployProject streams .ispac via FileStream, creates folder, and returns OperationId");

            // 4. Modify local parameter and run Pre-Deploy Diff against live deployed revision
            prms.Parameters.Add(new SsisProjectParameter { Name = "Region", Id = "{DDDDDDDD-DDDD-DDDD-DDDD-DDDDDDDDDDDD}", DataType = 18, Value = "US-East" });
            File.WriteAllText(Path.Combine(projDir, "Project.params"), ProjectParamsSerializer.Write(prms), new UTF8Encoding(false));
            var built2 = (SsisStudioBuildIspacResult)await service.DispatchAsync("ssisStudio.buildIspac", JsonSerializer.SerializeToElement(
                new SsisStudioBuildIspacArgs(tempRoot, dtprojPath, Trusted: true, Configuration: "Release"), json), json);
            var diffUpdated = (SsisStudioDiffDeployResult)await service.DispatchAsync("ssisStudio.diffDeploy", JsonSerializer.SerializeToElement(
                new SsisStudioDiffDeployArgs(info.Id, ListCatalogOnly: false, RootPath: tempRoot, ProjectPath: dtprojPath, IspacPath: built2.IspacPath, FolderName: "Finance", ProjectName: "LiveDeployProj"), json), json);
            check(diffUpdated.Diff is { IsNewProject: false, RemoteRevisionLsn: 1 }
                && diffUpdated.Diff.Items.Any(i => i.Category == "parameter" && i.Name == "$Project::Region" && i.Change == "added"),
                "live diffDeploy streams catalog.get_project and diffs against Revision LSN 1");

            // 5. Deploy revision 2 and stream importProject via SequentialAccess
            var deployed2 = (SsisStudioDeployProjectResult)await service.DispatchAsync("ssisStudio.deployProject", JsonSerializer.SerializeToElement(
                new SsisStudioDeployProjectArgs(info.Id, tempRoot, built2.IspacPath!, "Finance", "LiveDeployProj", Trusted: true, CreateFolderIfMissing: false), json), json);
            check(deployed2.Ok && !deployed2.FolderCreated && deployed2.OperationId is > 0,
                "live deployProject deploys revision 2 cleanly into existing folder");

            var importDest = Path.Combine(tempRoot, "ImportedFromSsisdb");
            var imported = (SsisStudioImportProjectResult)await service.DispatchAsync("ssisStudio.importProject", JsonSerializer.SerializeToElement(
                new SsisStudioImportProjectArgs("ssisdb", importDest, ConnectionId: info.Id, FolderName: "Finance", ProjectName: "LiveDeployProj", CleanGitMode: true, ExtractScripts: true, CreateSolution: true), json), json);
            check(imported.Ok
                && imported.SolutionPath is not null && File.Exists(imported.SolutionPath)
                && File.Exists(imported.ProjectFilePath)
                && imported.ImportedPackages.Contains("Main.dtsx")
                && imported.ProjectParameterCount == 2,
                "live importProject streams catalog.get_project via SequentialAccess and scaffolds Clean-Git workspace");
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
