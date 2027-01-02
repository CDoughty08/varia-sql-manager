using System.Text.Json;
using Varia.Backend.Protocol;
using Varia.Backend.SsisStudio;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.DataFlow;

namespace Varia.Backend.Tests;

internal static class SsisStudioChecks
{
    public const string Argument = "--ssis-studio-checks";

    private sealed class MockPasswordCrypto(string expectedPassword) : ISsisPasswordCrypto
    {
        public bool IsImplemented => true;

        public string DecryptPackageXml(string encryptedPackageXml, ReadOnlySpan<char> password)
        {
            if (!password.SequenceEqual(expectedPassword.AsSpan()))
                throw new SsisCoreException(SsisErrorCodes.InvalidPassword, "Invalid SSIS project password.");
            return encryptedPackageXml;
        }

        public string EncryptPackageXml(string packageXml, ReadOnlySpan<char> password, SsisProtectionLevel protectionLevel, SsisCipherAlgorithm algorithm = SsisCipherAlgorithm.Aes256Cbc)
            => packageXml;

        public string DecryptSensitiveValue(string encryptedValue, ReadOnlySpan<char> password, string? saltBase64 = null, string? ivBase64 = null)
        {
            if (!password.SequenceEqual(expectedPassword.AsSpan()))
                throw new SsisCoreException(SsisErrorCodes.InvalidPassword, "Invalid SSIS project password.");
            return System.Text.Encoding.UTF8.GetString(Convert.FromBase64String(encryptedValue));
        }

        public SsisEncryptedValue EncryptSensitiveValue(ReadOnlySpan<char> plaintext, ReadOnlySpan<char> password, SsisCipherAlgorithm algorithm = SsisCipherAlgorithm.Aes256Cbc)
            => new(Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes(plaintext.ToString())), "salt", "iv", algorithm);
    }

    public static async Task RunAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        CheckLanesAndSensitivity(check);
        check(PackageGraphMapper.ClassifyExecutableKind("Microsoft.ExecuteProcess", "Microsoft.ExecuteProcess") == "ExecuteProcess"
            && PackageGraphMapper.ClassifyExecutableKind("", "Microsoft.ExecuteProcess") == "ExecuteProcess"
            && PackageGraphMapper.ClassifyExecutableKind("STOCK:ExecuteProcessTask", null) == "ExecuteProcess"
            && PackageGraphMapper.ClassifyExecutableKind("Microsoft.SqlServer.Dts.Tasks.ExecuteProcess.ExecuteProcess, Microsoft.SqlServer.ExecProcTask, Version=17.0.0.0", null) == "ExecuteProcess"
            && PackageGraphMapper.ClassifyExecutableKind("Microsoft.ExecuteProcessCustom", null) == "Other",
            "SSIS 17 saved names and legacy Execute Process forms map to Execute Process without matching unrelated tasks");
        await CheckCreateOpenLoadUnloadCloseAsync(check, json);
        await CheckUnlockAndSecretsScrubbingAsync(check, json);
        await CheckRealGoldenEncryptedProjectsAsync(check, json);
        await CheckPathGuardDefenseInDepthAsync(check, json);
        await CheckConnectionsAndTestServiceAsync(check, json);
        await CheckConnectionReferencesAsync(check, json);
        await CheckConstraintJoinsAsync(check, json);
        await CheckPackageGraphAndCleanGitSeparationAsync(check, json);
        await CheckNetworkConnectionsAsync(check, json);
        await CheckOutsideChangesAsync(check, json);
        await CheckWinFormsPackageXmlHandlersAsync(check, json);
        await CheckNativeEditorXmlRoundTripAsync(check, json);
        await CheckSortingAndPackageCrudAsync(check, json);
    }

    private static void CheckLanesAndSensitivity(Action<bool, string> check)
    {
        string[] methods =
        [
            "ssisStudio.openSolution",
            "ssisStudio.openProject",
            "ssisStudio.createProject",
            "ssisStudio.closeSolution",
            "ssisStudio.loadProject",
            "ssisStudio.unloadProject",
            "ssisStudio.unlockProject",
            "ssisStudio.openStandalonePackage",
            "ssisStudio.setSecret",
            "ssisStudio.listConnections",
            "ssisStudio.saveConnection",
            "ssisStudio.deleteConnection",
            "ssisStudio.moveConnectionScope",
            "ssisStudio.testConnection",
            "ssisStudio.loadPackageGraph",
            "ssisStudio.savePackageGraph",
            "ssisStudio.savePackageLayout",
            "ssisStudio.readPackageXml",
            "ssisStudio.applyPackageXml"
        ];
        using var service = new SqlService();
        foreach (var method in methods)
        {
            check(SqlService.MethodNames.Contains(method), $"MethodNames contains {method}");
            check(service.LaneOf(method) == RequestLane.SsisStudio, $"{method} routes to SsisStudio lane");
            check(Providers.Of(method).SequenceEqual([Providers.SqlServer]), $"{method} is SQL-Server-only in Providers.cs");
        }
        check(SqlService.SensitiveMethods.Contains("ssisStudio.createProject"), "createProject is Sensitive");
        check(SqlService.SensitiveMethods.Contains("ssisStudio.unlockProject"), "unlockProject is Sensitive");
        check(SqlService.SensitiveMethods.Contains("ssisStudio.setSecret"), "setSecret is Sensitive");
        check(!SqlService.SensitiveMethods.Contains("ssisStudio.openProject"), "openProject is not Sensitive");
        check(!SqlService.SensitiveMethods.Contains("ssisStudio.loadProject"), "loadProject is not Sensitive");
        check(!SqlService.SensitiveMethods.Contains("ssisStudio.loadPackageGraph"), "loadPackageGraph is not Sensitive");
        check(!SqlService.SensitiveMethods.Contains("ssisStudio.savePackageGraph"), "savePackageGraph is not Sensitive");
        check(!SqlService.SensitiveMethods.Contains("ssisStudio.savePackageLayout"), "savePackageLayout is not Sensitive");
        check(!SqlService.SensitiveMethods.Contains("ssisStudio.readPackageXml"), "readPackageXml is not Sensitive");
        check(SqlService.SensitiveMethods.Contains("ssisStudio.applyPackageXml"), "applyPackageXml is Sensitive");
    }

    private static async Task CheckCreateOpenLoadUnloadCloseAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-studio-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            using var dispatcher = new SsisStudioDispatcher();

            // 1. Create a new Clean-Git solution & project
            var createArgs = JsonSerializer.SerializeToElement(new SsisStudioCreateProjectArgs(
                RootPath: tempDir,
                SolutionPath: null,
                SolutionName: "SuiteAlpha",
                ProjectName: "WarehouseEtl",
                DeploymentModel: "Project",
                TargetServerVersion: "SQLServer2022",
                ProtectionLevel: "DontSaveSensitive",
                CleanGitMode: true
            ), json);

            var createResult = (SsisStudioCreateProjectResult)(await dispatcher.DispatchAsync("ssisStudio.createProject", createArgs, json, CancellationToken.None));
            check(!string.IsNullOrEmpty(createResult.SolutionSessionId), "createProject returns session id");
            check(createResult.SolutionPath is not null && File.Exists(createResult.SolutionPath), "createProject writes .sln");
            check(File.Exists(createResult.ProjectPath), "createProject writes .dtproj");
            check(File.Exists(Path.Combine(tempDir, "SuiteAlpha", ".gitignore")), "createProject writes .gitignore inside solution folder (baseDir)");
            check(!File.Exists(Path.Combine(tempDir, ".gitignore")), "createProject does not pollute parent root with .gitignore");
            check(createResult.Project.Packages.Count == 1, "createProject scaffolds initial package");
            check(createResult.Project.VariaLayouts.Count == 1, "createProject scaffolds .varia layout sidecar");

            // Add a second project reusing the existing SolutionSessionId (no orphaned session).
            var addArgs = JsonSerializer.SerializeToElement(new SsisStudioCreateProjectArgs(
                RootPath: tempDir,
                SolutionPath: createResult.SolutionPath,
                SolutionName: null,
                ProjectName: "FinanceEtl",
                DeploymentModel: "Project",
                TargetServerVersion: "SQLServer2022",
                ProtectionLevel: "DontSaveSensitive",
                CleanGitMode: true,
                SolutionSessionId: createResult.SolutionSessionId
            ), json);
            var addResult = (SsisStudioCreateProjectResult)(await dispatcher.DispatchAsync("ssisStudio.createProject", addArgs, json, CancellationToken.None));
            check(addResult.SolutionSessionId == createResult.SolutionSessionId, "addToSolution reuses existing SolutionSessionId");

            // Subfolder package + subfolder .varia sidecar discovery.
            var projDir = Path.GetDirectoryName(createResult.ProjectPath)!;
            var subDir = Path.Combine(projDir, "Sub");
            var subVariaDir = Path.Combine(subDir, ".varia");
            Directory.CreateDirectory(subVariaDir);
            File.WriteAllText(Path.Combine(subDir, "Child.dtsx"), File.ReadAllText(Path.Combine(projDir, "Package.dtsx")));
            File.WriteAllText(Path.Combine(subVariaDir, "Child.dtsx.varia.json"), "{\"schemaVersion\":1,\"packageName\":\"Child\"}\n");
            var editedProj = SsisProjectSerializer.LoadFile(tempDir, createResult.ProjectPath);
            editedProj.Packages.Add(new SsisProjectPackageEntry { Name = "Sub/Child.dtsx", RelativePath = "Sub/Child.dtsx", EntryPoint = false });
            File.WriteAllText(createResult.ProjectPath, SsisProjectSerializer.Write(editedProj));
            var subOpenArgs = JsonSerializer.SerializeToElement(new SsisStudioOpenProjectArgs(
                RootPath: tempDir, ProjectPath: createResult.ProjectPath, ProjectKey: createResult.ProjectGuid, SolutionSessionId: createResult.SolutionSessionId), json);
            var subOpened = (SsisStudioProjectResult)(await dispatcher.DispatchAsync("ssisStudio.openProject", subOpenArgs, json, CancellationToken.None));
            check(subOpened.Packages.Any(p => p.RelativePath == "Sub/Child.dtsx" && p.HasLayoutSidecar), "subfolder package detects subfolder .varia sidecar");
            check(subOpened.VariaLayouts.Any(l => l.RelativePath == "Sub/.varia/Child.dtsx.varia.json"), "ScanVariaLayouts discovers subfolder .varia layouts");

            // HasEncryptedXml ignores comments/CDATA containing '<EncryptedData'
            var commentDoc = SsisXml.Parse("<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><!-- <EncryptedData /> --></DTS:Executable>");
            check(!SsisProjectInspector.HasEncryptedXml(commentDoc), "HasEncryptedXml is not fooled by XML comments");

            // 2. Open the solution back via openSolution + openProject
            var openSolArgs = JsonSerializer.SerializeToElement(new SsisStudioOpenSolutionArgs(tempDir, createResult.SolutionPath!), json);
            var openSol = (SsisStudioOpenSolutionResult)(await dispatcher.DispatchAsync("ssisStudio.openSolution", openSolArgs, json, CancellationToken.None));
            check(openSol.Name == "SuiteAlpha", "openSolution returns solution name");
            check(openSol.Projects.Count == 2 && openSol.Projects[0].Name == "FinanceEtl" && openSol.Projects[1].Name == "WarehouseEtl", "openSolution lists created projects");

            var warehouseProj = openSol.Projects.Single(p => p.Name == "WarehouseEtl");
            var openProjArgs = JsonSerializer.SerializeToElement(new SsisStudioOpenProjectArgs(
                RootPath: tempDir, ProjectPath: createResult.ProjectPath, ProjectKey: warehouseProj.ProjectGuid, SolutionSessionId: openSol.SolutionSessionId), json);
            var openedProj = (SsisStudioProjectResult)(await dispatcher.DispatchAsync("ssisStudio.openProject", openProjArgs, json, CancellationToken.None));
            check(!openedProj.Locked && openedProj.Packages.Count == 2, "openProject loads package metadata");

            // 3. Unload + Load project
            var unloadArgs = JsonSerializer.SerializeToElement(new SsisStudioUnloadProjectArgs(openSol.SolutionSessionId, openedProj.ProjectKey), json);
            var unloaded = (SsisStudioUnloadProjectResult)(await dispatcher.DispatchAsync("ssisStudio.unloadProject", unloadArgs, json, CancellationToken.None));
            check(unloaded.Unloaded, "unloadProject returns unloaded: true");

            var loadArgs = JsonSerializer.SerializeToElement(new SsisStudioLoadProjectArgs(
                openSol.SolutionSessionId, tempDir, createResult.ProjectPath, openedProj.ProjectKey), json);
            var reloaded = (SsisStudioProjectResult)(await dispatcher.DispatchAsync("ssisStudio.loadProject", loadArgs, json, CancellationToken.None));
            check(reloaded.Name == "WarehouseEtl" && reloaded.Packages.Count == 2, "loadProject reloads project");

            // 4. Open standalone .dtsx
            var dtsxPath = Path.Combine(Path.GetDirectoryName(createResult.ProjectPath)!, "Package.dtsx");
            var standaloneArgs = JsonSerializer.SerializeToElement(new SsisStudioOpenStandaloneArgs(tempDir, dtsxPath), json);
            var standalone = (SsisStudioStandaloneResult)(await dispatcher.DispatchAsync("ssisStudio.openStandalonePackage", standaloneArgs, json, CancellationToken.None));
            check(standalone.Package.Name == "Package.dtsx" && !standalone.Locked, "openStandalonePackage reads standalone dtsx");

            // 5. Close solution
            var closeArgs = JsonSerializer.SerializeToElement(new SsisStudioCloseSolutionArgs(openSol.SolutionSessionId), json);
            var closed = (SsisStudioCloseSolutionResult)(await dispatcher.DispatchAsync("ssisStudio.closeSolution", closeArgs, json, CancellationToken.None));
            check(closed.Closed, "closeSolution returns closed: true");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private static async Task CheckUnlockAndSecretsScrubbingAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-studio-crypto-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            const string correctPassword = "Correct!Password#42";
            var crypto = new MockPasswordCrypto(correctPassword);
            var state = new SsisStudioWorkspaceState(crypto);
            using var dispatcher = new SsisStudioDispatcher(state);

            var projDir = Path.Combine(tempDir, "SecureProj");
            Directory.CreateDirectory(projDir);
            var dtprojPath = Path.Combine(projDir, "SecureProj.dtproj");
            var paramsPath = Path.Combine(projDir, "Project.params");
            var encryptedPayload = crypto.EncryptSensitiveValue("TopSecretValue".AsSpan(), correctPassword.AsSpan()).CiphertextBase64;

            File.WriteAllText(dtprojPath, """
                <?xml version="1.0" encoding="utf-8"?>
                <Project xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
                  <DeploymentModel>Project</DeploymentModel>
                  <Configurations>
                    <Configuration>
                      <Name>Development</Name>
                      <Options>
                        <TargetServerVersion>SQLServer2022</TargetServerVersion>
                        <ProtectionLevel>EncryptSensitiveWithPassword</ProtectionLevel>
                      </Options>
                    </Configuration>
                  </Configurations>
                  <DeploymentModelSpecificContent>
                    <Manifest>
                      <SSIS:Project xmlns:SSIS="www.microsoft.com/SqlServer/SSIS" SSIS:ProtectionLevel="EncryptSensitiveWithPassword">
                        <SSIS:Properties>
                          <SSIS:Property SSIS:Name="Name">SecureProj</SSIS:Property>
                        </SSIS:Properties>
                      </SSIS:Project>
                    </Manifest>
                  </DeploymentModelSpecificContent>
                </Project>
                """);
            File.WriteAllText(paramsPath, $$"""
                <?xml version="1.0" encoding="utf-8"?>
                <SSIS:Parameters xmlns:SSIS="www.microsoft.com/SqlServer/SSIS">
                  <SSIS:Parameter SSIS:Name="ApiSecret">
                    <SSIS:Properties>
                      <SSIS:Property SSIS:Name="ID">{11111111-1111-1111-1111-111111111111}</SSIS:Property>
                      <SSIS:Property SSIS:Name="DataType">18</SSIS:Property>
                      <SSIS:Property SSIS:Name="Sensitive">1</SSIS:Property>
                      <SSIS:Property SSIS:Name="Value" SSIS:Salt="salt" SSIS:IV="iv" SSIS:Encrypted="1">{{encryptedPayload}}</SSIS:Property>
                    </SSIS:Properties>
                  </SSIS:Parameter>
                </SSIS:Parameters>
                """);

            const string projectKey = "AAAAAAAA-1111-2222-3333-BBBBBBBBBBBB";
            var openArgs = JsonSerializer.SerializeToElement(new SsisStudioOpenProjectArgs(RootPath: tempDir, ProjectPath: dtprojPath, ProjectKey: projectKey, SolutionSessionId: null), json);
            var opened = (SsisStudioProjectResult)(await dispatcher.DispatchAsync("ssisStudio.openProject", openArgs, json, CancellationToken.None));
            check(opened.RequiresPassword && opened.Locked, "password-protected project opens in locked state without password");

            // Wrong password fails with SSIS_INVALID_PASSWORD
            var wrongCode = "";
            try
            {
                var wrongArgs = JsonSerializer.SerializeToElement(new SsisStudioUnlockProjectArgs(opened.SolutionSessionId, tempDir, dtprojPath, projectKey, "WrongPass"), json);
                await dispatcher.DispatchAsync("ssisStudio.unlockProject", wrongArgs, json, CancellationToken.None);
            }
            catch (RequestException ex)
            {
                wrongCode = ex.Code;
            }
            check(wrongCode == SsisErrorCodes.InvalidPassword, $"wrong password returns SSIS_INVALID_PASSWORD (got '{wrongCode}')");
            check(!state.TryGetProjectPassword(opened.SolutionSessionId, projectKey, out _), "failed unlock does not store password");

            // Correct password unlocks project and caches password in memory
            var unlockArgs = JsonSerializer.SerializeToElement(new SsisStudioUnlockProjectArgs(opened.SolutionSessionId, tempDir, dtprojPath, projectKey, correctPassword), json);
            var unlocked = (SsisStudioProjectResult)(await dispatcher.DispatchAsync("ssisStudio.unlockProject", unlockArgs, json, CancellationToken.None));
            check(!unlocked.Locked && unlocked.ProjectParamCount == 1 && unlocked.SensitiveParamCount == 1, "correct password unlocks project");
            check(state.TryGetProjectPassword(opened.SolutionSessionId, projectKey, out var cached) && cached == correctPassword, "successful unlock retains password in memory");

            // Write-only setSecret stores secret slot without echoing value
            var setSecretArgs = JsonSerializer.SerializeToElement(new SsisStudioSetSecretArgs(
                opened.SolutionSessionId, projectKey, "projectParam", "Project.params", "ApiSecret", "NewTopSecret!"), json);
            var secretResult = (SsisStudioSetSecretResult)(await dispatcher.DispatchAsync("ssisStudio.setSecret", setSecretArgs, json, CancellationToken.None));
            check(secretResult == new SsisStudioSetSecretResult(true), "setSecret returns stored: true");
            check(!JsonSerializer.Serialize(secretResult, json).Contains("NewTopSecret!", StringComparison.Ordinal), "setSecret response never echoes secret");
            check(state.TryGetSecret(opened.SolutionSessionId, projectKey, "projectParam", "Project.params", "ApiSecret", out var slotVal) && slotVal == "NewTopSecret!", "setSecret stores slot in memory");

            // Unload scrubs both password and secret slots
            var unloadArgs = JsonSerializer.SerializeToElement(new SsisStudioUnloadProjectArgs(opened.SolutionSessionId, projectKey), json);
            await dispatcher.DispatchAsync("ssisStudio.unloadProject", unloadArgs, json, CancellationToken.None);
            check(!state.TryGetProjectPassword(opened.SolutionSessionId, projectKey, out _), "unloadProject scrubs cached password");
            check(!state.TryGetSecret(opened.SolutionSessionId, projectKey, "projectParam", "Project.params", "ApiSecret", out _), "unloadProject scrubs secret slots");

            // Password-protected project with ZERO verifiable encrypted payloads/PasswordVerifier MUST refuse arbitrary password!
            var emptySecDir = Path.Combine(tempDir, "UnverifiedEncrypted");
            Directory.CreateDirectory(emptySecDir);
            var emptyDtproj = Path.Combine(emptySecDir, "UnverifiedEncrypted.dtproj");
            File.WriteAllText(emptyDtproj, """
                <?xml version="1.0" encoding="utf-8"?>
                <Project xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
                  <DeploymentModel>Project</DeploymentModel>
                  <Configurations><Configuration><Name>Development</Name><Options><TargetServerVersion>SQLServer2022</TargetServerVersion><ProtectionLevel>EncryptAllWithPassword</ProtectionLevel></Options></Configuration></Configurations>
                  <DeploymentModelSpecificContent><Manifest><SSIS:Project xmlns:SSIS="www.microsoft.com/SqlServer/SSIS" SSIS:ProtectionLevel="EncryptAllWithPassword"><SSIS:Properties><SSIS:Property SSIS:Name="Name">UnverifiedEncrypted</SSIS:Property></SSIS:Properties></SSIS:Project></Manifest></DeploymentModelSpecificContent>
                </Project>
                """);
            var emptyCode = "";
            try
            {
                var emptyUnlockArgs = JsonSerializer.SerializeToElement(new SsisStudioUnlockProjectArgs(opened.SolutionSessionId, tempDir, emptyDtproj, "unverified-key", "AnyWrongPassword"), json);
                await dispatcher.DispatchAsync("ssisStudio.unlockProject", emptyUnlockArgs, json, CancellationToken.None);
            }
            catch (RequestException ex)
            {
                emptyCode = ex.Code;
            }
            check(emptyCode == SsisErrorCodes.InvalidEncryptedPayload, $"unverified encrypted project refuses arbitrary password (got '{emptyCode}')");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private static string FixtureRoot()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
        {
            var candidate = Path.Combine(dir.FullName, "tests", "fixtures", "ssis");
            if (Directory.Exists(candidate)) return candidate;
        }
        throw new DirectoryNotFoundException("Could not locate tests/fixtures/ssis.");
    }

    private static async Task CheckRealGoldenEncryptedProjectsAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var fixtureRoot = Path.Combine(FixtureRoot(), "encrypted");
        using var dispatcher = new SsisStudioDispatcher();
        var temp3des = Path.Combine(Path.GetTempPath(), "varia-ssis-3des-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(temp3des);
        try
        {
            string[] goldenProjects = ["project-all-aes256", "project-sensitive-aes256", "project-all-3des", "project-sensitive-3des"];
            foreach (var name in goldenProjects)
            {
                var srcDir = Path.Combine(fixtureRoot, name);
                var projDir = srcDir;
                if (name.EndsWith("-3des", StringComparison.Ordinal))
                {
                    // 3DES fixtures target SQLServer2016 in SSDT; copy with SQLServer2019 header while preserving exact 3DES ciphertexts.
                    projDir = Path.Combine(temp3des, name);
                    Directory.CreateDirectory(projDir);
                    foreach (var file in Directory.EnumerateFiles(srcDir))
                    {
                        var dest = Path.Combine(projDir, Path.GetFileName(file));
                        if (file.EndsWith(".dtproj", StringComparison.OrdinalIgnoreCase))
                            File.WriteAllText(dest, File.ReadAllText(file).Replace("SQLServer2016", "SQLServer2019", StringComparison.Ordinal));
                        else
                            File.Copy(file, dest);
                    }
                }
                var dtprojPath = Path.Combine(projDir, name + ".dtproj");
                var openArgs = JsonSerializer.SerializeToElement(new SsisStudioOpenProjectArgs(projDir, dtprojPath, name, null), json);
                var opened = (SsisStudioProjectResult)(await dispatcher.DispatchAsync("ssisStudio.openProject", openArgs, json, CancellationToken.None));
                check(opened.RequiresPassword && opened.Locked, $"golden {name} opens locked");

                var wrongCode = "";
                try
                {
                    var badUnlock = JsonSerializer.SerializeToElement(new SsisStudioUnlockProjectArgs(opened.SolutionSessionId, projDir, dtprojPath, name, "WrongPass!999"), json);
                    await dispatcher.DispatchAsync("ssisStudio.unlockProject", badUnlock, json, CancellationToken.None);
                }
                catch (RequestException ex)
                {
                    wrongCode = ex.Code;
                }
                check(wrongCode == SsisErrorCodes.InvalidPassword, $"golden {name} rejects wrong password (got '{wrongCode}')");

                var okUnlock = JsonSerializer.SerializeToElement(new SsisStudioUnlockProjectArgs(opened.SolutionSessionId, projDir, dtprojPath, name, "FixturePass!2026"), json);
                var unlocked = (SsisStudioProjectResult)(await dispatcher.DispatchAsync("ssisStudio.unlockProject", okUnlock, json, CancellationToken.None));
                check(!unlocked.Locked && unlocked.Packages.Count == 1 && unlocked.ConnectionManagers.Count == 1 && unlocked.HasProjectParams,
                    $"golden {name} unlocks cleanly with real PR 1B-2 crypto");
                check(!JsonSerializer.Serialize(unlocked, json).Contains("FixturePass!2026", StringComparison.Ordinal),
                    $"golden {name} response never leaks password");

                // Reloading with cached password in session uses state.PasswordCrypto cleanly
                var reloadArgs = JsonSerializer.SerializeToElement(new SsisStudioLoadProjectArgs(opened.SolutionSessionId, projDir, dtprojPath, name), json);
                var reloaded = (SsisStudioProjectResult)(await dispatcher.DispatchAsync("ssisStudio.loadProject", reloadArgs, json, CancellationToken.None));
                check(!reloaded.Locked && reloaded.Packages.Count == 1, $"golden {name} loadProject uses cached password via PasswordCrypto");

                var closeArgs = JsonSerializer.SerializeToElement(new SsisStudioCloseSolutionArgs(opened.SolutionSessionId), json);
                await dispatcher.DispatchAsync("ssisStudio.closeSolution", closeArgs, json, CancellationToken.None);
            }

            // Creating a new password-protected project encrypts with real PR 1B-2 crypto & verifies password on unlock.
            var createEncArgs = JsonSerializer.SerializeToElement(new SsisStudioCreateProjectArgs(
                RootPath: temp3des,
                ProjectName: "NewEncryptedProj",
                DeploymentModel: "Project",
                TargetServerVersion: "SQLServer2022",
                ProtectionLevel: "EncryptSensitiveWithPassword",
                CleanGitMode: true,
                SolutionName: "EncSuite",
                Password: "CreatedSecret#2026"
            ), json);
            var createdEnc = (SsisStudioCreateProjectResult)(await dispatcher.DispatchAsync("ssisStudio.createProject", createEncArgs, json, CancellationToken.None));
            check(!createdEnc.Project.Locked && createdEnc.Project.RequiresPassword, "createProject with password encrypts & unlocks new project");
            var closeEnc = JsonSerializer.SerializeToElement(new SsisStudioCloseSolutionArgs(createdEnc.SolutionSessionId), json);
            await dispatcher.DispatchAsync("ssisStudio.closeSolution", closeEnc, json, CancellationToken.None);
            var reopenEnc = (SsisStudioProjectResult)(await dispatcher.DispatchAsync("ssisStudio.openProject",
                JsonSerializer.SerializeToElement(new SsisStudioOpenProjectArgs(temp3des, createdEnc.ProjectPath, createdEnc.ProjectGuid), json),
                json, CancellationToken.None));
            check(reopenEnc.Locked, "reopened encrypted project starts locked after closeSolution");
            var badReopenCode = "";
            try
            {
                await dispatcher.DispatchAsync("ssisStudio.unlockProject",
                    JsonSerializer.SerializeToElement(new SsisStudioUnlockProjectArgs(reopenEnc.SolutionSessionId, temp3des, createdEnc.ProjectPath, createdEnc.ProjectGuid, "WrongCreatedPass"), json),
                    json, CancellationToken.None);
            }
            catch (RequestException ex) { badReopenCode = ex.Code; }
            check(badReopenCode == SsisErrorCodes.InvalidPassword, $"reopened encrypted project rejects wrong password (got '{badReopenCode}')");
            var goodReopen = (SsisStudioProjectResult)(await dispatcher.DispatchAsync("ssisStudio.unlockProject",
                JsonSerializer.SerializeToElement(new SsisStudioUnlockProjectArgs(reopenEnc.SolutionSessionId, temp3des, createdEnc.ProjectPath, createdEnc.ProjectGuid, "CreatedSecret#2026"), json),
                json, CancellationToken.None));
            check(!goodReopen.Locked && goodReopen.Packages.Count == 1, "reopened encrypted project unlocks with original password");
        }
        finally
        {
            try { Directory.Delete(temp3des, recursive: true); } catch { }
        }
    }

    private static async Task CheckNetworkConnectionsAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var root = Directory.CreateTempSubdirectory("varia-ssis-network-");
        try
        {
            using var dispatcher = new SsisStudioDispatcher();
            async Task<T> Send<T>(string method, object args) =>
                (T)await dispatcher.DispatchAsync(method, JsonSerializer.SerializeToElement(args, json), json, CancellationToken.None);
            var project = await Send<SsisStudioCreateProjectResult>("ssisStudio.createProject", new SsisStudioCreateProjectArgs(
                root.FullName, "Network", "Project", "SQLServer2022", "DontSaveSensitive", CleanGitMode: true, SolutionName: "Network"));
            var folder = Path.GetDirectoryName(project.ProjectPath)!;
            var list = new SsisStudioListConnectionsArgs(project.SolutionSessionId, root.FullName, project.ProjectPath, project.ProjectGuid);
            var dts = SsisNamespaces.Dts;
            foreach (var scope in new[] { "package", "project" })
            {
                var mail = "Mail" + scope;
                var web = "Web" + scope;
                string PathOf(string name) => Path.Combine(folder, scope == "package" ? "Package.dtsx" : name + ".conmgr");
                SsisStudioSaveConnectionArgs Draft(string name, string kind, string value, SsisStudioConnectionDetailDto? previous = null) =>
                    new(list.SolutionSessionId, list.RootPath, list.ProjectPath, list.ProjectKey, scope, name, kind, false, false, value, [],
                        PackageRelativePath: scope == "package" ? "Package.dtsx" : null,
                        OriginalDtsId: previous?.DtsId, OriginalRelativePath: previous?.RelativePath, BaseSha256: previous?.FileSha256);
                async Task<SsisStudioConnectionDetailDto> Reload(string name) =>
                    (await Send<SsisStudioListConnectionsResult>("ssisStudio.listConnections", list)).Connections.Single(c => c.Name == name);
                System.Xml.Linq.XElement Payload(string name) =>
                    SsisXml.Parse(File.ReadAllText(PathOf(name))).Descendants(dts + "ConnectionManager")
                        .Single(cm => cm.Attribute(dts + "ObjectName")?.Value == name).Element(dts + "ObjectData")!;

                // Shapes captured from an SSIS 17 package with SMTP and HTTP connection managers.
                const string original = "SmtpServer=smtp.example.invalid;UseWindowsAuthentication=True;EnableSsl=True;Timeout=25;";
                await Send<SsisStudioSaveConnectionResult>("ssisStudio.saveConnection", Draft(mail, "SMTP", original));
                var smtp = Payload(mail).Elements().Single();
                check(smtp.Name == "SmtpConnectionManager" && smtp.Attribute("ConnectionString")?.Value == original,
                    $"{scope} SMTP uses the unqualified native payload and connection string");
                smtp.SetAttributeValue("ConnectByProxy", "False");
                File.WriteAllText(PathOf(mail), SsisXml.WriteCanonical(smtp.Document!));
                var currentMail = await Reload(mail);
                check(currentMail.SanitizedConnectionString == original, $"{scope} native SMTP server and options reopen in the editor");
                var changed = original.Replace("smtp.example", "relay.example", StringComparison.Ordinal);
                await Send<SsisStudioSaveConnectionResult>("ssisStudio.saveConnection", Draft(mail, "SMTP", changed, currentMail));
                var edited = Payload(mail).Element("SmtpConnectionManager");
                check(edited is not null && edited.Attribute("ConnectionString")?.Value == changed && edited.Attribute("ConnectByProxy")?.Value == "False",
                    $"{scope} editing native SMTP changes the host without losing proxy or timeout settings");

                check(ConnectionStringSanitizer.StripSensitiveKeys(" https://user:fixture@example.invalid/ ").Length == 0
                    && ConnectionStringSanitizer.StripSensitiveKeys(" https://example.invalid/?sig=fixture ").Length == 0,
                    "HTTP connection details with whitespace still redact credentials and signed URLs");
                const string url = "https://example.invalid/orders;;batch?item=1&part=2";
                await Send<SsisStudioSaveConnectionResult>("ssisStudio.saveConnection",
                    Draft(web, "HTTP", url) with { HttpServerUserName = "fixtureUser" });
                var inner = Payload(web).Element(dts + "ConnectionManager")!;
                var http = inner.Element(dts + "HttpConnection");
                check(inner.Attribute(dts + "ConnectionString")?.Value == url && http is not null && http.Attribute(dts + "ServerURL")?.Value == url
                    && http.Attribute(dts + "ServerUserName")?.Value == "fixtureUser"
                    && http.Attribute(dts + "UseServerCredentials")?.Value == "True",
                    $"{scope} HTTP stores the URL and user name separately for SSIS");
                http!.SetAttributeValue(dts + "TimeOut", "29");
                File.WriteAllText(PathOf(web), SsisXml.WriteCanonical(inner.Document!));
                var currentWeb = await Reload(web);
                check(currentWeb.SanitizedConnectionString == url && currentWeb.HttpServerUserName == "fixtureUser",
                    $"{scope} HTTP reopens with the same URL and user name");
                const string nextUrl = "https://example.invalid/new";
                await Send<SsisStudioSaveConnectionResult>("ssisStudio.saveConnection", Draft(web, "HTTP", nextUrl, currentWeb));
                var again = Payload(web).Element(dts + "ConnectionManager")!.Element(dts + "HttpConnection")!;
                check(again.Attribute(dts + "ServerURL")?.Value == nextUrl && again.Attribute(dts + "TimeOut")?.Value == "29"
                    && again.Attribute(dts + "ServerUserName")?.Value == "fixtureUser", $"{scope} HTTP preserves fields omitted by Properties");
                await Send<SsisStudioSaveConnectionResult>("ssisStudio.saveConnection",
                    Draft(web, "HTTP", nextUrl, await Reload(web)) with { HttpServerUserName = "" });
                check(string.IsNullOrEmpty((await Reload(web)).HttpServerUserName), $"{scope} HTTP can clear the user name");

                var before = File.ReadAllBytes(PathOf(web));
                foreach (var bad in new[] { ("HTTP", "ServerURL=https://example.invalid/;"), ("HTTP", "https://example.invalid/?token=fixture"), ("SMTP", original) })
                {
                    string? code = null;
                    try { await Send<object>("ssisStudio.saveConnection", Draft(web, bad.Item1, bad.Item2, await Reload(web))); }
                    catch (RequestException ex) { code = ex.Code; }
                    check(code == "INVALID_PARAMS" && File.ReadAllBytes(PathOf(web)).SequenceEqual(before),
                        $"{scope} rejects invalid URLs and incompatible connection types without a write");
                }
            }
        }
        finally { root.Delete(true); }
    }

    private static async Task CheckPathGuardDefenseInDepthAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-studio-guard-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            using var dispatcher = new SsisStudioDispatcher();
            string[] badPaths =
            [
                Path.Combine(tempDir, "..", "escape.dtproj"),
                @"\\evil-server\share\proj.dtproj",
                Path.Combine(tempDir, "proj.dtproj:ads"),
                Path.Combine(tempDir, ".git", "config"),
                Path.Combine(tempDir, "CON.dtproj")
            ];
            foreach (var bad in badPaths)
            {
                var code = "";
                try
                {
                    var args = JsonSerializer.SerializeToElement(new SsisStudioOpenProjectArgs(RootPath: tempDir, ProjectPath: bad, ProjectKey: "k1", SolutionSessionId: null), json);
                    await dispatcher.DispatchAsync("ssisStudio.openProject", args, json, CancellationToken.None);
                }
                catch (RequestException ex)
                {
                    code = ex.Code;
                }
                check(code == SsisErrorCodes.PathViolation, $"backend SsisPathGuard refuses {bad} (got '{code}')");
            }
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private static async Task CheckConnectionsAndTestServiceAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        // 1. Providers.cs parity: SqlService.DispatchAsync refuses a BigQuery connectionId on ssisStudio.testConnection.
        using (var sqlService = new SqlService())
        {
            sqlService.ConnectionProvider = id => id == "bq-conn-1" ? Providers.BigQuery : Providers.SqlServer;
            var bqTestArgs = JsonSerializer.SerializeToElement(new SsisStudioTestConnectionArgs(
                SolutionSessionId: "s1",
                RootPath: Path.GetTempPath(),
                ProjectPath: Path.Combine(Path.GetTempPath(), "p.dtproj"),
                ProjectKey: "k1",
                Trusted: true,
                Scope: "project",
                ConnectionId: "bq-conn-1"
            ), json);
            var providerCode = "";
            try
            {
                await sqlService.DispatchAsync("ssisStudio.testConnection", bqTestArgs, json);
            }
            catch (RequestException ex) { providerCode = ex.Code; }
            check(providerCode == "UNSUPPORTED_PROVIDER", $"SqlService refuses BigQuery connectionId on ssisStudio.testConnection (got '{providerCode}')");
        }

        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-pr2c-test-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            var probeCalls = 0;
            string? capturedConnStr = null;
            var shouldFailProbe = false;
            var state = new SsisStudioWorkspaceState();
            var testService = new SsisConnectionTestService(
                state,
                sqlProbe: (connStr, _, _) =>
                {
                    probeCalls++;
                    capturedConnStr = connStr;
                    if (shouldFailProbe)
                        throw new InvalidOperationException($"Login failed for {connStr}; Password=SuperSecretSql!99; Pwd=HiddenAlso");
                    return Task.FromResult(new SqlConnectionProbeResult("16.00.4175", "sql-prod.local", "FinanceDW"));
                });
            using var dispatcher = new SsisStudioDispatcher(state, connectionTestService: testService);

            // Create a project for connection manager CRUD & test checks.
            var created = (SsisStudioCreateProjectResult)(await dispatcher.DispatchAsync(
                "ssisStudio.createProject",
                JsonSerializer.SerializeToElement(new SsisStudioCreateProjectArgs(
                    RootPath: tempDir,
                    SolutionPath: null,
                    SolutionName: "ConnSuite",
                    ProjectName: "WarehouseEtl",
                    DeploymentModel: "Project",
                    TargetServerVersion: "SQLServer2022",
                    ProtectionLevel: "DontSaveSensitive",
                    CleanGitMode: true
                ), json),
                json,
                CancellationToken.None));

            var sessionId = created.SolutionSessionId;
            var projectKey = created.ProjectGuid;
            var projectPath = created.ProjectPath;
            var projectDir = Path.GetDirectoryName(projectPath)!;

            // 2. Stage write-only password via ssisStudio.setSecret and save Project OLE DB connection manager.
            var draftOwner = "proj:draft-dw";
            await dispatcher.DispatchAsync(
                "ssisStudio.setSecret",
                JsonSerializer.SerializeToElement(new SsisStudioSetSecretArgs(
                    sessionId, projectKey, "connectionPassword", draftOwner, "Password", "SuperSecretSql!99"), json),
                json, CancellationToken.None);

            var savedProj = (SsisStudioSaveConnectionResult)(await dispatcher.DispatchAsync(
                "ssisStudio.saveConnection",
                JsonSerializer.SerializeToElement(new SsisStudioSaveConnectionArgs(
                    SolutionSessionId: sessionId,
                    RootPath: tempDir,
                    ProjectPath: projectPath,
                    ProjectKey: projectKey,
                    Scope: "project",
                    Name: "DW_Prod",
                    CreationName: "OLEDB",
                    DelayValidation: true,
                    RetainSameConnection: true,
                    ConnectionString: "Data Source=sql-prod.local;Initial Catalog=FinanceDW;Provider=MSOLEDBSQL.1;User ID=svc_etl;Password=LeakedFromRenderer;",
                    PropertyExpressions: [new SsisStudioPropertyExpressionDto("ConnectionString", "@[$Project::DwConn]")],
                    Description: "Enterprise data warehouse",
                    SecretSlotOwnerId: draftOwner
                ), json),
                json, CancellationToken.None));

            check(savedProj.Connection.Scope == "project", "saveConnection creates project-scoped .conmgr");
            check(savedProj.Connection.HasPassword, "saveConnection reports HasPassword=true");
            check(!savedProj.Connection.SanitizedConnectionString.Contains("SuperSecretSql!99", StringComparison.Ordinal), "saveConnection response never leaks secret slot password");
            check(!savedProj.Connection.SanitizedConnectionString.Contains("LeakedFromRenderer", StringComparison.Ordinal), "saveConnection strips any accidental password in input string");
            check(savedProj.Connection.PropertyExpressions.Count == 1, "saveConnection persists property expressions");

            var conmgrOnDisk = File.ReadAllText(Path.Combine(projectDir, "DW_Prod.conmgr"));
            check(!conmgrOnDisk.Contains("SuperSecretSql!99", StringComparison.Ordinal), "DontSaveSensitive .conmgr never writes plaintext password to disk");

            // 3. listConnections returns scrubbed string & HasPassword=true without raw password.
            var listed = (SsisStudioListConnectionsResult)(await dispatcher.DispatchAsync(
                "ssisStudio.listConnections",
                JsonSerializer.SerializeToElement(new SsisStudioListConnectionsArgs(sessionId, tempDir, projectPath, projectKey), json),
                json, CancellationToken.None));
            check(listed.Connections.Count == 1 && listed.Connections[0].HasPassword, "listConnections reports saved project connection with HasPassword");
            check(!listed.Connections[0].SanitizedConnectionString.Contains("SuperSecretSql!99", StringComparison.Ordinal), "listConnections never returns raw password");

            // 4. Workspace Trust enforcement in backend: Trusted=false MUST throw WORKSPACE_UNTRUSTED before touching sqlProbe.
            var untrustedCode = "";
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.testConnection",
                    JsonSerializer.SerializeToElement(new SsisStudioTestConnectionArgs(
                        SolutionSessionId: sessionId,
                        RootPath: tempDir,
                        ProjectPath: projectPath,
                        ProjectKey: projectKey,
                        Trusted: false,
                        Scope: "project",
                        DtsId: savedProj.Connection.DtsId,
                        RelativePath: savedProj.Connection.RelativePath
                    ), json),
                    json, CancellationToken.None);
            }
            catch (RequestException ex) { untrustedCode = ex.Code; }
            check(untrustedCode == "SSIS_UNTRUSTED_WORKSPACE", $"backend testConnection refuses untrusted workspace (got '{untrustedCode}')");
            check(probeCalls == 0, "untrusted testConnection never invokes SqlClient probe");

            // 5. Trusted SQL Server testConnection injects backend secret slot & strips OLE DB Provider for SqlClient.
            var okTest = (SsisStudioTestConnectionResult)(await dispatcher.DispatchAsync(
                "ssisStudio.testConnection",
                JsonSerializer.SerializeToElement(new SsisStudioTestConnectionArgs(
                    SolutionSessionId: sessionId,
                    RootPath: tempDir,
                    ProjectPath: projectPath,
                    ProjectKey: projectKey,
                    Trusted: true,
                    Scope: "project",
                    DtsId: savedProj.Connection.DtsId,
                    RelativePath: savedProj.Connection.RelativePath
                ), json),
                json, CancellationToken.None));
            check(okTest.Ok && okTest.Status == "succeeded" && okTest.Engine == "sqlclient", "trusted SQL Server testConnection succeeds via sqlclient");
            check(probeCalls == 1 && capturedConnStr is not null && capturedConnStr.Contains("SuperSecretSql!99", StringComparison.Ordinal) && !capturedConnStr.Contains("Provider=", StringComparison.OrdinalIgnoreCase),
                "SqlClient probe receives backend-held password and strips OLE DB Provider keyword");

            // 6. Credential scrubbing on SQL failure diagnostics.
            shouldFailProbe = true;
            var failTest = (SsisStudioTestConnectionResult)(await dispatcher.DispatchAsync(
                "ssisStudio.testConnection",
                JsonSerializer.SerializeToElement(new SsisStudioTestConnectionArgs(
                    SolutionSessionId: sessionId,
                    RootPath: tempDir,
                    ProjectPath: projectPath,
                    ProjectKey: projectKey,
                    Trusted: true,
                    Scope: "project",
                    DtsId: savedProj.Connection.DtsId,
                    RelativePath: savedProj.Connection.RelativePath
                ), json),
                json, CancellationToken.None));
            check(!failTest.Ok && failTest.Status == "failed", "failed SQL test returns structured failure");
            check(!(failTest.Details ?? string.Empty).Contains("SuperSecretSql!99", StringComparison.Ordinal)
                && !(failTest.Details ?? string.Empty).Contains("HiddenAlso", StringComparison.Ordinal)
                && (failTest.Details ?? string.Empty).Contains("[REDACTED]", StringComparison.Ordinal),
                "SQL test error details scrub all passwords and tokens");
            shouldFailProbe = false;

            // 7. Non-SQL provider (Flat File / Excel / non-SQL OLE DB) signals requires_host with ZERO plaintext secrets.
            var hostTest = (SsisStudioTestConnectionResult)(await dispatcher.DispatchAsync(
                "ssisStudio.testConnection",
                JsonSerializer.SerializeToElement(new SsisStudioTestConnectionArgs(
                    SolutionSessionId: sessionId,
                    RootPath: tempDir,
                    ProjectPath: projectPath,
                    ProjectKey: projectKey,
                    Trusted: true,
                    Scope: "project",
                    Draft: new SsisStudioTestConnectionDraftDto("OLEDB", "Provider=OraOLEDB.Oracle;Data Source=ORCL;Password=NeverReturnMe;")
                ), json),
                json, CancellationToken.None));
            check(!hostTest.Ok && hostTest.Status == "requires_host" && hostTest.Engine == "ssishost", "non-SQL OLE DB provider delegates via requires_host");
            check(!(hostTest.HostSanitizedConnectionString ?? string.Empty).Contains("NeverReturnMe", StringComparison.Ordinal), "requires_host payload never carries plaintext password");

            // 8. Demote Project -> Package (.dtsx) and Promote back Package -> Project (.conmgr) preserving secret slot.
            var demoted = (SsisStudioSaveConnectionResult)(await dispatcher.DispatchAsync(
                "ssisStudio.moveConnectionScope",
                JsonSerializer.SerializeToElement(new SsisStudioMoveConnectionScopeArgs(
                    SolutionSessionId: sessionId,
                    RootPath: tempDir,
                    ProjectPath: projectPath,
                    ProjectKey: projectKey,
                    SourceScope: "project",
                    TargetScope: "package",
                    TargetPackageRelativePath: "Package.dtsx",
                    DtsId: savedProj.Connection.DtsId,
                    RelativePath: savedProj.Connection.RelativePath
                ), json),
                json, CancellationToken.None));
            check(demoted.Connection.Scope == "package" && demoted.Connection.HasPassword, "demote Project->Package preserves HasPassword");
            check(!File.Exists(Path.Combine(projectDir, "DW_Prod.conmgr")), "demote removes old .conmgr file");
            var demotedPkgXml = File.ReadAllText(Path.Combine(projectDir, "Package.dtsx"));
            check(!demotedPkgXml.Contains("SuperSecretSql!99", StringComparison.Ordinal), "demote into DontSaveSensitive .dtsx never writes plaintext password to disk");

            var promoted = (SsisStudioSaveConnectionResult)(await dispatcher.DispatchAsync(
                "ssisStudio.moveConnectionScope",
                JsonSerializer.SerializeToElement(new SsisStudioMoveConnectionScopeArgs(
                    SolutionSessionId: sessionId,
                    RootPath: tempDir,
                    ProjectPath: projectPath,
                    ProjectKey: projectKey,
                    SourceScope: "package",
                    TargetScope: "project",
                    SourcePackageRelativePath: "Package.dtsx",
                    DtsId: demoted.Connection.DtsId
                ), json),
                json, CancellationToken.None));
            check(promoted.Connection.Scope == "project" && promoted.Connection.HasPassword, "promote Package->Project preserves HasPassword");
            check(File.Exists(Path.Combine(projectDir, "DW_Prod.conmgr")), "promote writes .conmgr file");
            var promotedConmgrXml = File.ReadAllText(Path.Combine(projectDir, "DW_Prod.conmgr"));
            check(!promotedConmgrXml.Contains("SuperSecretSql!99", StringComparison.Ordinal), "promote into DontSaveSensitive .conmgr never writes plaintext password to disk");

            // 8b. Direct package-scoped save with staged password never writes plaintext password to DontSaveSensitive .dtsx.
            var pkgDraftOwner = "pkg:draft-stage";
            await dispatcher.DispatchAsync(
                "ssisStudio.setSecret",
                JsonSerializer.SerializeToElement(new SsisStudioSetSecretArgs(
                    sessionId, projectKey, "connectionPassword", pkgDraftOwner, "Password", "PkgOnlySecret!77"), json),
                json, CancellationToken.None);
            var savedPkgConn = (SsisStudioSaveConnectionResult)(await dispatcher.DispatchAsync(
                "ssisStudio.saveConnection",
                JsonSerializer.SerializeToElement(new SsisStudioSaveConnectionArgs(
                    SolutionSessionId: sessionId,
                    RootPath: tempDir,
                    ProjectPath: projectPath,
                    ProjectKey: projectKey,
                    Scope: "package",
                    PackageRelativePath: "Package.dtsx",
                    Name: "PkgSqlConn",
                    CreationName: "OLEDB",
                    DelayValidation: false,
                    RetainSameConnection: false,
                    ConnectionString: "Data Source=sql-stage.local;Initial Catalog=StageDb;Provider=MSOLEDBSQL.1;User ID=etl;",
                    PropertyExpressions: [],
                    SecretSlotOwnerId: pkgDraftOwner
                ), json),
                json, CancellationToken.None));
            check(savedPkgConn.Connection.HasPassword, "package saveConnection reports HasPassword=true");
            var pkgSavedXml = File.ReadAllText(Path.Combine(projectDir, "Package.dtsx"));
            check(!pkgSavedXml.Contains("PkgOnlySecret!77", StringComparison.Ordinal), "package saveConnection never writes plaintext password into DontSaveSensitive .dtsx");
            check(state.HasSecret(sessionId, projectKey, "connectionPassword", savedPkgConn.Connection.SecretSlotOwnerId, "Password"),
                "HasSecret confirms staged package password without allocating plaintext string");

            // 9. Delete connection removes .conmgr and scrubs secret slot.
            var deleted = (SsisStudioDeleteConnectionResult)(await dispatcher.DispatchAsync(
                "ssisStudio.deleteConnection",
                JsonSerializer.SerializeToElement(new SsisStudioDeleteConnectionArgs(
                    SolutionSessionId: sessionId,
                    RootPath: tempDir,
                    ProjectPath: projectPath,
                    ProjectKey: projectKey,
                    Scope: "project",
                    DtsId: promoted.Connection.DtsId,
                    RelativePath: promoted.Connection.RelativePath
                ), json),
                json, CancellationToken.None));
            check(deleted.Deleted && !File.Exists(Path.Combine(projectDir, "DW_Prod.conmgr")), "deleteConnection removes .conmgr");
            check(!state.TryGetSecret(sessionId, projectKey, "connectionPassword", promoted.Connection.SecretSlotOwnerId, "Password", out _),
                "deleteConnection scrubs secret slot from backend memory");

            // 10. Delete .conmgr whose .dtproj entry has empty DtsId still scrubs secret slot via .conmgr DtsId.
            var noDtprojGuidOwner = "proj:draft-noguid";
            await dispatcher.DispatchAsync(
                "ssisStudio.setSecret",
                JsonSerializer.SerializeToElement(new SsisStudioSetSecretArgs(
                    sessionId, projectKey, "connectionPassword", noDtprojGuidOwner, "Password", "ScrubMeViaConmgrDtsId!"), json),
                json, CancellationToken.None);
            var savedNoGuid = (SsisStudioSaveConnectionResult)(await dispatcher.DispatchAsync(
                "ssisStudio.saveConnection",
                JsonSerializer.SerializeToElement(new SsisStudioSaveConnectionArgs(
                    SolutionSessionId: sessionId,
                    RootPath: tempDir,
                    ProjectPath: projectPath,
                    ProjectKey: projectKey,
                    Scope: "project",
                    Name: "LegacyConn",
                    CreationName: "OLEDB",
                    DelayValidation: false,
                    RetainSameConnection: false,
                    ConnectionString: "Data Source=sql-legacy.local;Initial Catalog=LegacyDb;Provider=MSOLEDBSQL.1;User ID=etl;",
                    PropertyExpressions: [],
                    SecretSlotOwnerId: noDtprojGuidOwner
                ), json),
                json, CancellationToken.None));
            // Strip DtsId attribute from .dtproj entry to simulate legacy .dtproj files.
            var dtprojRaw = File.ReadAllText(projectPath).Replace(savedNoGuid.Connection.DtsId, string.Empty, StringComparison.OrdinalIgnoreCase);
            File.WriteAllText(projectPath, dtprojRaw);
            check(state.HasSecret(sessionId, projectKey, "connectionPassword", savedNoGuid.Connection.SecretSlotOwnerId, "Password"),
                "legacy .conmgr secret slot exists prior to delete");
            await dispatcher.DispatchAsync(
                "ssisStudio.deleteConnection",
                JsonSerializer.SerializeToElement(new SsisStudioDeleteConnectionArgs(
                    SolutionSessionId: sessionId,
                    RootPath: tempDir,
                    ProjectPath: projectPath,
                    ProjectKey: projectKey,
                    Scope: "project",
                    RelativePath: savedNoGuid.Connection.RelativePath
                ), json),
                json, CancellationToken.None);
            check(!state.HasSecret(sessionId, projectKey, "connectionPassword", savedNoGuid.Connection.SecretSlotOwnerId, "Password"),
                "deleteConnection reads .conmgr DtsId and scrubs secret slot even when .dtproj omits DtsId");

            // 11. UserKey protection level fails closed with SSIS_UNSUPPORTED_PROTECTION_LEVEL without overwriting disk XML.
            var userKeyDtproj = File.ReadAllText(projectPath).Replace("DontSaveSensitive", "EncryptSensitiveWithUserKey", StringComparison.Ordinal);
            File.WriteAllText(projectPath, userKeyDtproj);
            var userKeyCode = "";
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.saveConnection",
                    JsonSerializer.SerializeToElement(new SsisStudioSaveConnectionArgs(
                        SolutionSessionId: sessionId,
                        RootPath: tempDir,
                        ProjectPath: projectPath,
                        ProjectKey: projectKey,
                        Scope: "project",
                        Name: "BlockedUserKey",
                        CreationName: "OLEDB",
                        DelayValidation: false,
                        RetainSameConnection: false,
                        ConnectionString: "Data Source=sql-prod.local;Initial Catalog=DW;",
                        PropertyExpressions: []
                    ), json),
                    json, CancellationToken.None);
            }
            catch (RequestException ex) { userKeyCode = ex.Code; }
            check(userKeyCode == "SSIS_UNSUPPORTED_PROTECTION_LEVEL", $"UserKey project save fails closed (got '{userKeyCode}')");
            check(!File.Exists(Path.Combine(projectDir, "BlockedUserKey.conmgr")), "UserKey refusal does not write unencrypted .conmgr");

            // 12. Restore DontSaveSensitive and verify User Password / ProxyPassword & 2-char password scrubbing + non-SQL disk-only HostRequiresSessionPassword.
            File.WriteAllText(projectPath, File.ReadAllText(projectPath).Replace("EncryptSensitiveWithUserKey", "DontSaveSensitive", StringComparison.Ordinal));
            var scrubbedShort = SsisConnectionSecretHelper.ScrubDiagnostics(
                "Auth failed: User Password=SecretUser1; ProxyPassword=ProxySec2; short token 'ab' rejected",
                "User Password=SecretUser1;ProxyPassword=ProxySec2;",
                "ab");
            check(!scrubbedShort.Contains("SecretUser1", StringComparison.Ordinal)
                && !scrubbedShort.Contains("ProxySec2", StringComparison.Ordinal)
                && !scrubbedShort.Contains("'ab'", StringComparison.Ordinal),
                "ScrubDiagnostics redacts User Password, ProxyPassword, and delimited 2-char secrets");

            // Write a non-SQL .conmgr with an embedded password on disk (not staged in session memory) and verify HostRequiresSessionPassword=true.
            var oracleSaved = (SsisStudioSaveConnectionResult)(await dispatcher.DispatchAsync(
                "ssisStudio.saveConnection",
                JsonSerializer.SerializeToElement(new SsisStudioSaveConnectionArgs(
                    SolutionSessionId: sessionId,
                    RootPath: tempDir,
                    ProjectPath: projectPath,
                    ProjectKey: projectKey,
                    Scope: "project",
                    Name: "OracleDiskSecret",
                    CreationName: "OLEDB",
                    DelayValidation: false,
                    RetainSameConnection: false,
                    ConnectionString: "Provider=OraOLEDB.Oracle;Data Source=ORCL;User ID=ora_etl;",
                    PropertyExpressions: []
                ), json),
                json, CancellationToken.None));
            var oracleConmgrPath = Path.Combine(projectDir, "OracleDiskSecret.conmgr");
            File.WriteAllText(oracleConmgrPath, File.ReadAllText(oracleConmgrPath).Replace("User ID=ora_etl;", "User ID=ora_etl;Password=DiskOnlyOracle!;", StringComparison.Ordinal));
            var oracleHostTest = (SsisStudioTestConnectionResult)(await dispatcher.DispatchAsync(
                "ssisStudio.testConnection",
                JsonSerializer.SerializeToElement(new SsisStudioTestConnectionArgs(
                    SolutionSessionId: sessionId,
                    RootPath: tempDir,
                    ProjectPath: projectPath,
                    ProjectKey: projectKey,
                    Trusted: true,
                    Scope: "project",
                    DtsId: oracleSaved.Connection.DtsId,
                    RelativePath: oracleSaved.Connection.RelativePath
                ), json),
                json, CancellationToken.None));
            check(oracleHostTest.Status == "requires_host" && oracleHostTest.HostRequiresSessionPassword == true,
                "non-SQL disk-only password sets HostRequiresSessionPassword=true");
            check(!(oracleHostTest.HostSanitizedConnectionString ?? string.Empty).Contains("DiskOnlyOracle!", StringComparison.Ordinal),
                "non-SQL disk-only password is never returned over backend stdout");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    /// <summary>Exercise the actual save handlers, then resolve each Data Flow binding from the files on disk.</summary>
    private static async Task CheckConnectionReferencesAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var root = Directory.CreateTempSubdirectory("varia-ssis-rebind-");
        try
        {
            const string managerId = "{60000000-0000-0000-0000-000000000011}";
            const string localId = "{60000000-0000-0000-0000-000000000022}";
            const string save = "ssisStudio.saveConnection", move = "ssisStudio.moveConnectionScope";
            string FileAt(string file) => Path.Combine(root.FullName, file);
            var projectPath = FileAt("Sales.dtproj");
            var packagePath = FileAt("Sales.dtsx");
            var otherPath = FileAt("Other.dtsx");
            var project = new SsisProject { Name = "Sales" };
            foreach (var file in new[] { "Sales.dtsx", "Other.dtsx", "Unused.dtsx" })
                project.Packages.Add(new SsisProjectPackageEntry { Name = file, RelativePath = file });
            File.WriteAllText(projectPath, SsisProjectSerializer.Write(project));
            File.WriteAllText(FileAt("Unused.dtsx"), DtsxSerializer.Write(new DtsxPackage { ObjectName = "Unused" }) + "\n\n");
            var unused = File.ReadAllBytes(FileAt("Unused.dtsx"));

            static ConnectionManagerDocument Manager(string name, string id) => new()
            {
                ObjectName = name, CreationName = "OLEDB", DtsId = id, RefId = $"Package.ConnectionManagers[{name}]",
                ConnectionString = "Provider=MSOLEDBSQL.1;Data Source=example;"
            };
            static DtsxExecutable Flow(string name, string id, string? path) => new()
            {
                ObjectName = name, RefId = @"Package\" + name, CreationName = "Microsoft.Pipeline",
                DataFlow = new DtsxDataFlowPipeline
                {
                    Components =
                    {
                        new DtsxPipelineComponent
                        {
                            Name = "Source", ComponentClassId = "Microsoft.OLEDBSource",
                            Connections = { new DtsxComponentConnection { Name = "OleDbConnection", ConnectionManagerId = id, ConnectionManagerRefId = path } }
                        }
                    }
                }
            };

            var shop = Manager("Shop", managerId);
            var package = new DtsxPackage
            {
                ObjectName = "Sales", ConnectionManagers = { shop },
                Executables =
                {
                    Flow("Top", shop.RefId, shop.RefId),
                    new DtsxExecutable
                    {
                        ObjectName = "Container", CreationName = "STOCK:SEQUENCE",
                        Executables = { Flow("Nested", shop.RefId, null) },
                        EventHandlers = { new DtsxEventHandler { EventName = "OnError", Executables = { Flow("Nested handler", managerId, shop.RefId) } } }
                    }
                },
                EventHandlers = { new DtsxEventHandler { EventName = "OnWarning", Executables = { Flow("Package handler", shop.RefId, shop.RefId) } } }
            };
            File.WriteAllText(packagePath, DtsxSerializer.Write(package));
            File.WriteAllText(otherPath, DtsxSerializer.Write(new DtsxPackage { ObjectName = "Other" }));

            var state = new SsisStudioWorkspaceState();
            using var dispatcher = new SsisStudioDispatcher(state);
            async Task Send(string method, object args) =>
                _ = await dispatcher.DispatchAsync(method, JsonSerializer.SerializeToElement(args, args.GetType(), json), json, CancellationToken.None);
            async Task<string> Refused(string method, object args, string code)
            {
                var original = Directory.GetFiles(root.FullName).ToDictionary(p => p, File.ReadAllBytes);
                try { await Send(method, args); }
                catch (RequestException ex) when (ex.Code == code)
                {
                    check(Directory.GetFiles(root.FullName).Length == original.Count && original.All(p => File.ReadAllBytes(p.Key).SequenceEqual(p.Value)),
                        $"{method} leaves every file intact on {code}");
                    return ex.Message;
                }
                throw new InvalidOperationException($"{method} should have stopped with {code}.");
            }

            // Check the actual serialized attributes against the managers in the saved package and project.
            void Resolves(string file, string expected, bool projectScope, int count, int local = 0)
            {
                var path = FileAt(file);
                var saved = DtsxSerializer.Parse(File.ReadAllText(path));
                var manifest = SsisProjectSerializer.Parse(File.ReadAllText(projectPath));
                var manager = projectScope
                    ? ConnectionManagerSerializer.Parse(File.ReadAllText(FileAt(manifest.ConnectionManagers.Single().RelativePath)))
                    : saved.ConnectionManagers.Single(c => c.DtsId == managerId);
                var reference = (projectScope ? "Project" : "Package") + $".ConnectionManagers[{expected}]";
                var id = projectScope ? managerId + ":external" : reference;
                var bindings = SsisXml.LoadFile(root.FullName, path).Descendants().Where(e => e.Name.LocalName == "connection").ToArray();
                var savedBindings = DataFlowPipelineEditor.AllExecutables(saved)
                    .SelectMany(t => t.DataFlow?.Components ?? [])
                    .SelectMany(c => c.Connections).ToArray();
                check(savedBindings.Count(b => SsisMetadataRefreshService.MatchesConnectionRef(manager, b)) == count,
                    $"Refresh Metadata resolves {count} persisted connections in {file} to {reference}");
                check(manager.DtsId == managerId && manager.ObjectName == expected && manager.RefId == reference
                    && bindings.Length == count + local
                    && bindings.Count(e => (string?)e.Attribute("connectionManagerID") == id && (string?)e.Attribute("connectionManagerRefId") == reference) == count
                    && saved.ConnectionManagers.All(c => c.DtsId != managerId) == projectScope
                    && manifest.ConnectionManagers.Count == (projectScope ? 1 : 0),
                    $"{file} resolves all {count} saved Data Flow connections to {reference}, including event handlers");
                if (local != 0)
                {
                    var preserved = saved.ConnectionManagers.Single(c => c.DtsId == localId);
                    check(preserved.ObjectName == "Renamed" && bindings.Count(e =>
                        (string?)e.Attribute("connectionManagerID") == preserved.RefId
                        && (string?)e.Attribute("connectionManagerRefId") == preserved.RefId) == local,
                        "same-named package connections survive a project rename");
                }
            }

            var before = SsisFileRevisions.HashFile(packagePath)!;
            var rename = new SsisStudioSaveConnectionArgs("s", root.FullName, projectPath, "p", "package", "Renamed", "OLEDB",
                false, false, shop.ConnectionString!, [], PackageRelativePath: "Sales.dtsx", OriginalDtsId: managerId);
            await Send(save, rename);
            Resolves("Sales.dtsx", "Renamed", false, 4);
            var checkedFiles = (SsisStudioCheckPackageFilesResult)await dispatcher.DispatchAsync("ssisStudio.checkPackageFiles",
                JsonSerializer.SerializeToElement(new SsisStudioCheckPackageFilesArgs([new(root.FullName, packagePath, [before])]), json),
                json, CancellationToken.None);
            check(checkedFiles.Files.Single().State == "changed",
                "an older Data Flow editor cannot silently save obsolete connection references over a rename");

            var promote = new SsisStudioMoveConnectionScopeArgs("s", root.FullName, projectPath, "p", "package", "project",
                SourcePackageRelativePath: "Sales.dtsx", DtsId: managerId);
            var packageSlot = SsisConnectionSecretHelper.SecretSlotOwnerId("package", managerId, "Sales.dtsx");
            var projectSlot = SsisConnectionSecretHelper.SecretSlotOwnerId("project", managerId);
            bool HasPassword(string slot) => state.HasSecret("s", "p", "connectionPassword", slot, "Password");
            state.SetSecret("s", "p", "connectionPassword", packageSlot, "Password", "synthetic");
            File.WriteAllText(FileAt("Renamed.conmgr"), "<malformed>");
            await Refused(move, promote, SsisErrorCodes.InvalidXml);
            check(HasPassword(packageSlot) && !HasPassword(projectSlot), "failed promotion retains the package password slot");
            File.Delete(FileAt("Renamed.conmgr"));
            await Send(move, promote);
            check(!HasPassword(packageSlot) && HasPassword(projectSlot), "successful promotion transfers the package password slot");
            Resolves("Sales.dtsx", "Renamed", true, 4);

            var localManager = Manager("Renamed", localId);
            localManager.ConnectionString += "User ID=test;Password=synthetic;";
            var sibling = new DtsxPackage
            {
                ObjectName = "Other", ConnectionManagers = { localManager },
                Executables = { Flow("Local", localManager.RefId, localManager.RefId) },
                EventHandlers = { new DtsxEventHandler { EventName = "OnError",
                    Executables = { Flow("Remote", managerId + ":external", "Project.ConnectionManagers[Renamed]") } } }
            };
            File.WriteAllText(otherPath, DtsxSerializer.Write(sibling, stripSensitive: false));
            var projectRename = rename with { Scope = "project", PackageRelativePath = null, OriginalRelativePath = "Renamed.conmgr", Name = "Warehouse" };
            var warning = await Refused(save, projectRename, "SSIS_PASSWORD_REMOVAL");
            check(warning.Contains("Other.dtsx", StringComparison.Ordinal) && !warning.Contains("synthetic", StringComparison.Ordinal),
                "a project rename warns about a package password before touching any file, without disclosing it");
            await Send(save, projectRename with { ConfirmedPasswordRemoval = warning });
            Resolves("Sales.dtsx", "Warehouse", true, 4);
            Resolves("Other.dtsx", "Warehouse", true, 1, local: 1);
            check(!File.Exists(FileAt("Renamed.conmgr")) && File.ReadAllBytes(FileAt("Unused.dtsx")).SequenceEqual(unused),
                "project rename removes the old manager and leaves an unreferenced package byte-for-byte intact");

            await Send(save, projectRename with { OriginalRelativePath = "Warehouse.conmgr", Name = "WAREHOUSE" });
            Resolves("Sales.dtsx", "WAREHOUSE", true, 4);
            check(Directory.GetFiles(root.FullName, "*.conmgr").Length == 1,
                "a case-only rename leaves exactly one project manager file on case-sensitive systems");
            var demote = new SsisStudioMoveConnectionScopeArgs("s", root.FullName, projectPath, "p", "project", "package",
                TargetPackageRelativePath: "Sales.dtsx", RelativePath: "WAREHOUSE.conmgr", DtsId: managerId);
            check((await Refused(move, demote, "INVALID_PARAMS")).Contains("Other.dtsx", StringComparison.Ordinal),
                "a reference in a sibling package event handler blocks demotion");
            sibling.EventHandlers.Clear();
            sibling.Executables.Add(new DtsxExecutable
            {
                ObjectName = "Query", CreationName = "Microsoft.ExecuteSQLTask",
                RawObjectData = System.Xml.Linq.XElement.Parse($"""
                    <DTS:ObjectData xmlns:DTS="www.microsoft.com/SqlServer/Dts">
                      <SQLTask:SqlTaskData xmlns:SQLTask="www.microsoft.com/sqlserver/dts/tasks/sqltask" SQLTask:Connection="{managerId}" />
                    </DTS:ObjectData>
                    """)
            });
            File.WriteAllText(otherPath, DtsxSerializer.Write(sibling));
            check((await Refused(move, demote, "INVALID_PARAMS")).Contains("Other.dtsx", StringComparison.Ordinal),
                "a sibling Execute SQL task also blocks demotion");
            sibling.Executables.RemoveAt(1);
            File.WriteAllText(otherPath, DtsxSerializer.Write(sibling));
            await Send(move, demote);
            Resolves("Sales.dtsx", "WAREHOUSE", false, 4);
            check(!File.Exists(FileAt("WAREHOUSE.conmgr")) && HasPassword(packageSlot) && !HasPassword(projectSlot),
                "successful demotion removes the former project manager and restores the package password slot");

            await Send(save, rename with { ProjectPath = packagePath, IsStandalone = true, Name = "Standalone" });
            Resolves("Sales.dtsx", "Standalone", false, 4);
        }
        finally { root.Delete(recursive: true); }
    }

    /// <summary>Every save of a package refuses to replace another program's change.</summary>
    private static async Task CheckOutsideChangesAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-outside-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            using var dispatcher = new SsisStudioDispatcher();
            var pkgPath = Path.Combine(tempDir, "Sales.dtsx");
            const string dtsx = """
                <?xml version="1.0" encoding="utf-8"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:CreationName="Microsoft.Package" DTS:DTSID="{10000000-0000-0000-0000-000000000011}" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="Sales" DTS:ProtectionLevel="0">
                  <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
                  <DTS:ConnectionManagers>
                    <DTS:ConnectionManager DTS:refId="Package.ConnectionManagers[Files]" DTS:CreationName="FILE" DTS:DTSID="{50000000-0000-0000-0000-000000000011}" DTS:ObjectName="Files">
                      <DTS:ObjectData><DTS:ConnectionManager DTS:ConnectionString="data" /></DTS:ObjectData>
                    </DTS:ConnectionManager>
                  </DTS:ConnectionManagers>
                  <DTS:Executables>
                    <DTS:Executable DTS:refId="Package\Load" DTS:CreationName="Microsoft.Pipeline" DTS:DTSID="{20000000-0000-0000-0000-000000000011}" DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="Load">
                      <DTS:ObjectData><pipeline version="1" /></DTS:ObjectData>
                    </DTS:Executable>
                  </DTS:Executables>
                </DTS:Executable>
                """;
            File.WriteAllText(pkgPath, dtsx, new System.Text.UTF8Encoding(false));

            async Task<T> Send<T>(string method, object args) =>
                (T)await dispatcher.DispatchAsync(method, JsonSerializer.SerializeToElement(args, args.GetType(), json), json, CancellationToken.None);
            async Task<string> Refusal(string method, object args, string? file = null)
            {
                file ??= pkgPath;
                var before = File.ReadAllBytes(file);
                try { await Send<object>(method, args); return "saved"; }
                catch (RequestException error) { return File.ReadAllBytes(file).SequenceEqual(before) ? error.Code : "changed the file"; }
            }

            var graph = await Send<SsisStudioLoadPackageGraphResult>("ssisStudio.loadPackageGraph", new SsisStudioLoadPackageGraphArgs(tempDir, pkgPath));
            var variables = await Send<SsisStudioPackageVariablesResult>("ssisStudio.getPackageVariables", new { solutionSessionId = "s", rootPath = tempDir, packagePath = pkgPath });
            var opened = graph.FileSha256;
            var native = await Send<SsisStudioReadPackageXmlResult>("ssisStudio.readPackageXml", new SsisStudioReadPackageXmlArgs(tempDir, pkgPath));
            check(opened is { Length: 64 } && variables.FileSha256 == opened && native.FileSha256 == opened, "loads of a package return the version they read");

            object Graph(string? version) => new SsisStudioSavePackageGraphArgs(tempDir, pkgPath, graph.Executables, graph.PrecedenceConstraints, graph.EventHandlers, BaseSha256: version);
            object Variables(string? version) => new { solutionSessionId = "s", rootPath = tempDir, packagePath = pkgPath, variables = Array.Empty<object>(), baseSha256 = version };
            object Properties(string? version) => new { rootPath = tempDir, packagePath = pkgPath, packageProperties = graph.PackageProperties, baseSha256 = version };
            object DataFlow(string? version) => new { rootPath = tempDir, packagePath = pkgPath, taskId = "{20000000-0000-0000-0000-000000000011}", components = Array.Empty<object>(), paths = Array.Empty<object>(), baseSha256 = version };
            object Connection(string? version) => new
            {
                solutionSessionId = "s", rootPath = tempDir, projectPath = pkgPath, projectKey = "k", isStandalone = true, scope = "package", packageRelativePath = "Sales.dtsx",
                originalDtsId = "{50000000-0000-0000-0000-000000000011}", name = "Files", creationName = "FILE", delayValidation = false, retainSameConnection = false,
                connectionString = "data", propertyExpressions = Array.Empty<object>(), baseSha256 = version
            };
            object NativeEditor(string? version) => new SsisStudioApplyPackageXmlArgs(tempDir, pkgPath, PackageXml: native.PackageXml, CleanGitMode: native.CleanGitMode, BaseSha256: version);
            var saves = new (string Method, Func<string?, object> Args)[]
            {
                ("ssisStudio.savePackageGraph", Graph), ("ssisStudio.savePackageVariables", Variables), ("ssisStudio.savePackageProperties", Properties),
                ("ssisStudio.saveDataFlow", DataFlow), ("ssisStudio.saveConnection", Connection), ("ssisStudio.applyPackageXml", NativeEditor)
            };

            var saved = await Send<SsisStudioSavePackageGraphResult>("ssisStudio.savePackageGraph", Graph(opened));
            check(saved.FileSha256 == SsisFileRevisions.HashFile(pkgPath), "a save returns the version it wrote");
            var own = new List<string>();
            foreach (var (method, args) in saves) own.Add(await Refusal(method, args(opened)));
            check(own.TrueForAll(result => result == "saved"), $"editors still on an earlier version save over Varia's own writes without a conflict (got {string.Join(", ", own)})");

            var nativeSave = await Send<SsisStudioApplyPackageXmlResult>("ssisStudio.applyPackageXml", NativeEditor(opened));
            check(nativeSave.FileSha256 == SsisFileRevisions.HashFile(pkgPath), "a native editor's save returns the version it wrote");

            var latest = SsisFileRevisions.HashFile(pkgPath)!;
            async Task<SsisStudioPackageFileStateDto> State(params string[] known) =>
                (await Send<SsisStudioCheckPackageFilesResult>("ssisStudio.checkPackageFiles", new SsisStudioCheckPackageFilesArgs([new(tempDir, pkgPath, [.. known])]))).Files[0];
            check((await State(opened!, latest)).State == "unchanged", "Varia's own saves are not an outside change");
            var busyPath = Path.Combine(tempDir, "Busy.dtsx");
            var versions = Enumerable.Range(0, 1000).Select(save => SsisFileRevisions.HashText($"save {save}")).ToArray();
            for (var save = 1; save < versions.Length; save++) SsisFileRevisions.RecordWrite(busyPath, versions[save - 1], versions[save]);
            check(SsisFileRevisions.IsOwnRevision(busyPath, versions[0], versions[^1]), "an editor that has not saved since the package was opened is still only behind Varia's own saves after a long session");

            File.WriteAllText(pkgPath, File.ReadAllText(pkgPath).Replace("ObjectName=\"Files\"", "ObjectName=\"Files edited outside\"", StringComparison.Ordinal), new System.Text.UTF8Encoding(false));
            var outside = await State(latest);
            check(outside.State == "changed" && outside.FileSha256 == SsisFileRevisions.HashFile(pkgPath), "an outside change is reported with the version on disk");
            foreach (var (method, args) in saves)
            {
                var result = await Refusal(method, args(latest));
                check(result == "SSIS_FILE_CHANGED", $"{method} refuses to replace an outside change and writes nothing (got {result})");
            }
            check(await Refusal("ssisStudio.savePackageGraph", Graph(outside.FileSha256)) == "saved", "a save based on the version the user was asked about replaces it");
            check((await State(outside.FileSha256!)).State == "unchanged" && (await State(latest)).State == "changed",
                "after an overwrite the replaced version counts as known, and the one before the outside change does not");
            check(await Refusal("ssisStudio.savePackageGraph", Graph(null)) == "saved", "a save that names no version is not checked");

            // A file that cannot be read says so for itself; the others keep their answers.
            var heldPath = Path.Combine(tempDir, "Held.dtsx");
            File.WriteAllText(heldPath, dtsx, new System.Text.UTF8Encoding(false));
            Directory.CreateDirectory(Path.Combine(tempDir, "Folder.dtsx"));
            using (File.Open(heldPath, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
            {
                var mixed = await Send<SsisStudioCheckPackageFilesResult>("ssisStudio.checkPackageFiles", new SsisStudioCheckPackageFilesArgs(
                    [new(tempDir, heldPath, [latest]), new(tempDir, "Folder.dtsx", [latest]), new(tempDir, "../Elsewhere.dtsx", [latest]), new(tempDir, pkgPath, [latest])]));
                var states = mixed.Files.ConvertAll(file => file.State);
                // Only Windows keeps other readers out of an open file.
                check((!OperatingSystem.IsWindows() || states[0] == "unreadable") && states[1] == "unreadable" && states[2] == "unreadable" && states[3] == "changed",
                    $"files that cannot be read do not hide a change to another one (got {string.Join(", ", states)})");
            }

            File.Delete(pkgPath);
            check((await State(latest)).State == "missing", "a deleted package is reported as missing");

            // Connection managers of a project: one in its own .conmgr file, one inside a package.
            var project = await Send<SsisStudioCreateProjectResult>("ssisStudio.createProject", new SsisStudioCreateProjectArgs(
                tempDir, "Outside", "Project", "SQLServer2022", "DontSaveSensitive", CleanGitMode: true, SolutionName: "Outside"));
            foreach (var (scope, file) in new[] { ("project", "Warehouse.conmgr"), ("package", "Package.dtsx") })
            {
                var path = Path.Combine(Path.GetDirectoryName(project.ProjectPath)!, file);
                SsisStudioSaveConnectionArgs InProject(string connection, SsisStudioConnectionDetailDto? edited = null, string? version = null) => new(
                    project.SolutionSessionId, tempDir, project.ProjectPath, project.ProjectGuid, scope, "Warehouse", "FILE", false, false, connection, [],
                    PackageRelativePath: scope == "package" ? file : null, OriginalDtsId: edited?.DtsId, OriginalRelativePath: edited?.RelativePath, BaseSha256: version);
                var added = (await Send<SsisStudioSaveConnectionResult>("ssisStudio.saveConnection", InProject("first"))).Connection;
                check(added.FileSha256 == SsisFileRevisions.HashFile(path), $"a {scope} connection manager carries the version of {file}");
                File.AppendAllText(path, "<!-- outside -->");
                var refused = await Refusal("ssisStudio.saveConnection", InProject("second", added, added.FileSha256), path);
                check(refused == "SSIS_FILE_CHANGED", $"a {scope} connection manager does not replace an outside change to {file} (got {refused})");
                check(await Refusal("ssisStudio.saveConnection", InProject("second", added, SsisFileRevisions.HashFile(path)), path) == "saved", $"a {scope} connection manager replaces the version of {file} the user was asked about");
            }
        }
        finally { try { Directory.Delete(tempDir, true); } catch { } }
    }

    private static async Task CheckConstraintJoinsAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        // Saved by SSIS 17 Application.SaveToXml. Both waits for Left and Right, Either needs only one.
        var root = Directory.CreateTempSubdirectory("varia-ssis-joins-");
        try
        {
            var path = Path.Combine(root.FullName, "Precedence.dtsx");
            File.Copy(Path.Combine(FixtureRoot(), "Precedence.dtsx"), path);
            using var dispatcher = new SsisStudioDispatcher();
            async Task<T> Send<T>(string method, object args) =>
                (T)await dispatcher.DispatchAsync(method, JsonSerializer.SerializeToElement(args, json), json, CancellationToken.None);
            Task<SsisStudioLoadPackageGraphResult> Load() =>
                Send<SsisStudioLoadPackageGraphResult>("ssisStudio.loadPackageGraph", new SsisStudioLoadPackageGraphArgs(root.FullName, path));
            Task<SsisStudioSavePackageGraphResult> Save(SsisStudioLoadPackageGraphResult graph) =>
                Send<SsisStudioSavePackageGraphResult>("ssisStudio.savePackageGraph", new SsisStudioSavePackageGraphArgs(
                    root.FullName, path, graph.Executables, graph.PrecedenceConstraints, graph.EventHandlers, BaseSha256: graph.FileSha256));

            var graph = await Load();
            var expected = DtsxSerializer.Parse(File.ReadAllText(path));
            const string description = "Changed description";
            expected.Executables.Single(e => e.ObjectName == "Left").Description = description;
            graph = graph with { Executables = graph.Executables.Select(e => e.ObjectName == "Left" ? e with { Description = description } : e).ToList() };
            await Save(graph);
            check(File.ReadAllText(path) == DtsxSerializer.Write(expected, DtsxSaveMode.MixedTeam),
                "saving a description alone preserves the SSIS 17 package's AND and OR constraints in canonical XML");
            check(graph.PrecedenceConstraints.Count == 4 && graph.PrecedenceConstraints.All(c => c.LogicalAnd == (c.ToRefId == @"Package\Both")),
                "the canvas reads explicit True as AND and missing LogicalAnd as OR");

            graph = await Load();
            await Save(graph with { PrecedenceConstraints = graph.PrecedenceConstraints.Select(c => c with { LogicalAnd = !c.LogicalAnd }).ToList() });
            var constraints = DtsxSerializer.Parse(File.ReadAllText(path)).PrecedenceConstraints;
            check(constraints.Count == 4 && constraints.All(c => c.To == @"Package\Either" ? c.LogicalAnd == true : c.LogicalAnd is null),
                "changing the joins writes explicit True for AND and omits LogicalAnd for OR");

            // Interleave the two targets as in the SSIS 17 file and invert only their second lines.
            var mixed = DtsxSerializer.Parse(File.ReadAllText(path));
            foreach (var pc in mixed.PrecedenceConstraints.Where(c => c.From == @"Package\Right"))
                pc.LogicalAnd = pc.To == @"Package\Both" ? true : null;
            File.WriteAllText(path, DtsxSerializer.Write(mixed));
            var opened = await Load();
            check(opened.PrecedenceConstraints.Count == 4 && opened.PrecedenceConstraints.All(c => c.LogicalAnd == (c.ToRefId == @"Package\Either")),
                "The canvas uses the first incoming line of each destination even when later lines disagree");
            await Save(opened);
            var saved = DtsxSerializer.Parse(File.ReadAllText(path));
            check(saved.PrecedenceConstraints.Count == 4
                && saved.PrecedenceConstraints.All(c => c.To == @"Package\Either" ? c.LogicalAnd == true : c.LogicalAnd is null),
                "Graph save writes a consistent join at each destination without changing its effective condition");
        }
        finally { root.Delete(recursive: true); }
    }

    private static async Task CheckPackageGraphAndCleanGitSeparationAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-graph-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            using var dispatcher = new SsisStudioDispatcher();
            var pkgPath = Path.Combine(tempDir, "LoadWarehouse.dtsx");

            // Seed a realistic .dtsx package with a 3rd-party unknown <DTS:ObjectData> payload,
            // nested Sequence + Foreach containers, Success/Failure/Completion/fx/OR constraints, and an OnError Event Handler.
            const string initialDtsx = """
                <?xml version="1.0" encoding="utf-8"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:CreationName="Microsoft.Package" DTS:DTSID="{10000000-0000-0000-0000-000000000001}" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="LoadWarehouse" DTS:ProtectionLevel="0">
                  <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
                  <DTS:Executables>
                    <DTS:Executable DTS:refId="Package\Extract Sequence" DTS:CreationName="STOCK:SEQUENCE" DTS:DTSID="{20000000-0000-0000-0000-000000000001}" DTS:ExecutableType="STOCK:SEQUENCE" DTS:ObjectName="Extract Sequence">
                      <DTS:Executables>
                        <DTS:Executable DTS:refId="Package\Extract Sequence\Custom SQL Task" DTS:CreationName="Microsoft.ExecuteSQLTask" DTS:DTSID="{20000000-0000-0000-0000-000000000002}" DTS:ExecutableType="Microsoft.ExecuteSQLTask" DTS:ObjectName="Custom SQL Task">
                          <DTS:ObjectData>
                            <SQLTask:SqlTaskData xmlns:SQLTask="www.microsoft.com/sqlserver/dts/tasks/sqltask" SQLTask:SqlStatementSource="EXEC dbo.usp_TruncateStaging;" />
                          </DTS:ObjectData>
                        </DTS:Executable>
                      </DTS:Executables>
                    </DTS:Executable>
                    <DTS:Executable DTS:refId="Package\Load Fact Sales" DTS:CreationName="Microsoft.Pipeline" DTS:DTSID="{20000000-0000-0000-0000-000000000003}" DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="Load Fact Sales">
                      <DTS:ObjectData>
                        <pipeline version="1" />
                      </DTS:ObjectData>
                    </DTS:Executable>
                  </DTS:Executables>
                  <DTS:PrecedenceConstraints>
                    <DTS:PrecedenceConstraint DTS:refId="Package.PrecedenceConstraints[Constraint]" DTS:DTSID="{30000000-0000-0000-0000-000000000001}" DTS:EvalOp="3" DTS:Expression="@[User::RowCount] &gt; 0" DTS:From="Package\Extract Sequence" DTS:LogicalAnd="False" DTS:ObjectName="Constraint" DTS:To="Package\Load Fact Sales" DTS:Value="2" />
                  </DTS:PrecedenceConstraints>
                  <DTS:EventHandlers>
                    <DTS:EventHandler DTS:refId="Package.EventHandlers[OnError]" DTS:CreationName="Microsoft.EventHandler" DTS:DTSID="{40000000-0000-0000-0000-000000000001}" DTS:EventName="OnError">
                      <DTS:Executables>
                        <DTS:Executable DTS:refId="Package.EventHandlers[OnError]\Log Error" DTS:CreationName="Microsoft.ExecuteSQLTask" DTS:DTSID="{40000000-0000-0000-0000-000000000002}" DTS:ExecutableType="Microsoft.ExecuteSQLTask" DTS:ObjectName="Log Error" />
                      </DTS:Executables>
                    </DTS:EventHandler>
                  </DTS:EventHandlers>
                </DTS:Executable>
                """;
            File.WriteAllText(pkgPath, initialDtsx, new System.Text.UTF8Encoding(false));
            var originalBytes = File.ReadAllBytes(pkgPath);

            // 1. Load package graph
            var loadArgs = JsonSerializer.SerializeToElement(new SsisStudioLoadPackageGraphArgs(tempDir, pkgPath), json);
            var loaded = (SsisStudioLoadPackageGraphResult)(await dispatcher.DispatchAsync("ssisStudio.loadPackageGraph", loadArgs, json, CancellationToken.None));
            check(loaded.PackageName == "LoadWarehouse", "loadPackageGraph returns package name");
            check(loaded.Executables.Count == 2 && loaded.Executables[0].IsContainer && loaded.Executables[0].Executables.Count == 1,
                "loadPackageGraph loads nested containers and child tasks");
            check(loaded.PrecedenceConstraints.Count == 1
                && loaded.PrecedenceConstraints[0].Value == "Completion"
                && loaded.PrecedenceConstraints[0].EvalOp == "ExpressionAndConstraint"
                && !loaded.PrecedenceConstraints[0].LogicalAnd,
                "loadPackageGraph maps Completion + ExpressionAndConstraint + LogicalAnd=false");
            check(loaded.EventHandlers.Count == 1 && loaded.EventHandlers[0].EventName == "OnError" && loaded.EventHandlers[0].Executables.Count == 1,
                "loadPackageGraph loads OnError event handler and its tasks");

            // 2. Clean-Git Layout-only save: writes strictly to .varia/LoadWarehouse.dtsx.varia.json without touching .dtsx!
            var updatedLayout = new SsisStudioLayoutSidecarDto(
                SchemaVersion: 1,
                PackageName: "LoadWarehouse",
                SeededFromDesignTime: false,
                ControlFlow: new SsisStudioCanvasLayoutDto(
                    Nodes: new Dictionary<string, SsisStudioNodeGeometryDto>
                    {
                        ["Package\\Extract Sequence"] = new(120, 80, 320, 180, Collapsed: true),
                        ["Package\\Load Fact Sales"] = new(160, 340, 228, 64, Collapsed: false),
                    },
                    Annotations: [],
                    Viewport: new SsisStudioViewportDto(40, 20, 0.9)),
                DataFlows: new(),
                EventHandlers: new());

            var layoutArgs = JsonSerializer.SerializeToElement(new SsisStudioSavePackageLayoutArgs(tempDir, pkgPath, updatedLayout), json);
            var layoutResult = (SsisStudioSavePackageLayoutResult)(await dispatcher.DispatchAsync("ssisStudio.savePackageLayout", layoutArgs, json, CancellationToken.None));
            check(layoutResult.Saved, "savePackageLayout returns saved: true");

            var sidecarPath = Path.Combine(tempDir, ".varia", "LoadWarehouse.dtsx.varia.json");
            check(File.Exists(sidecarPath), "savePackageLayout creates .varia/<Package>.dtsx.varia.json");
            check(File.ReadAllBytes(pkgPath).SequenceEqual(originalBytes), "Clean Git: savePackageLayout leaves .dtsx byte-for-byte untouched");

            // Reload confirms collapsed container & viewport persisted in sidecar
            var reloadedAfterLayout = (SsisStudioLoadPackageGraphResult)(await dispatcher.DispatchAsync("ssisStudio.loadPackageGraph", loadArgs, json, CancellationToken.None));
            check(reloadedAfterLayout.Layout.ControlFlow.Nodes["Package\\Extract Sequence"].Collapsed == true,
                "loadPackageGraph reads collapsed container state from .varia.json");
            check(reloadedAfterLayout.Layout.ControlFlow.Viewport?.Zoom == 0.9,
                "loadPackageGraph reads saved viewport zoom from .varia.json");

            // 3. Logical graph save: add a new task + rename + preserve unknown <SQLTask:SqlTaskData> lossless!
            var newTask = new SsisStudioExecutableDto(
                Id: "{20000000-0000-0000-0000-000000000099}",
                RefId: "Package\\Send Summary Email",
                DtsId: "{20000000-0000-0000-0000-000000000099}",
                ObjectName: "Send Summary Email",
                CreationName: "Microsoft.SendMailTask",
                ExecutableType: "Microsoft.SendMailTask",
                Kind: "SendMail",
                IsContainer: false,
                Description: "Notify ETL team",
                Disabled: false,
                DelayValidation: false,
                HasDataFlow: false,
                DataFlowComponentCount: 0,
                PropertyExpressions: [],
                Executables: [],
                PrecedenceConstraints: [],
                EventHandlers: []);

            var updatedExecs = new List<SsisStudioExecutableDto>(reloadedAfterLayout.Executables) { newTask };
            var saveGraphArgs = JsonSerializer.SerializeToElement(new SsisStudioSavePackageGraphArgs(
                RootPath: tempDir,
                PackagePath: pkgPath,
                Executables: updatedExecs,
                PrecedenceConstraints: reloadedAfterLayout.PrecedenceConstraints,
                EventHandlers: reloadedAfterLayout.EventHandlers,
                Layout: updatedLayout,
                CleanGitMode: true), json);

            var saveGraphRes = (SsisStudioSavePackageGraphResult)(await dispatcher.DispatchAsync("ssisStudio.savePackageGraph", saveGraphArgs, json, CancellationToken.None));
            check(saveGraphRes.Saved && saveGraphRes.LayoutSaved && saveGraphRes.ExecutableCount == 3,
                "savePackageGraph persists new executable and returns count");

            var savedXml = File.ReadAllText(pkgPath);
            check(DtsxSerializer.Parse(savedXml).PrecedenceConstraints is [{ LogicalAnd: false }],
                "a Clean Git save keeps an existing explicit False on an unchanged OR constraint");
            check(savedXml.Contains("usp_TruncateStaging", StringComparison.Ordinal),
                "savePackageGraph losslessly preserves existing <DTS:ObjectData> SQLTask payload");
            check(savedXml.Contains("Send Summary Email", StringComparison.Ordinal),
                "savePackageGraph writes newly added executable to canonical .dtsx");
            check(savedXml.Contains("OnError", StringComparison.Ordinal),
                "savePackageGraph preserves EventHandlers");

            // 4. Path guard refuses escaping path on graph endpoints
            var escapeCode = "";
            try
            {
                var badArgs = JsonSerializer.SerializeToElement(new SsisStudioLoadPackageGraphArgs(tempDir, Path.Combine(tempDir, "..", "evil.dtsx")), json);
                await dispatcher.DispatchAsync("ssisStudio.loadPackageGraph", badArgs, json, CancellationToken.None);
            }
            catch (RequestException ex) { escapeCode = ex.Code; }
            check(escapeCode == SsisErrorCodes.PathViolation, $"loadPackageGraph refuses path traversal (got '{escapeCode}')");

            // 5. Fail-closed encryption on save/load:
            // (a) EncryptSensitiveWithPassword (2) loads + saves encrypted round-trip when unlocked, and fails closed without password!
            var pwd2PkgPath = Path.Combine(tempDir, "ProtectedSensPwd.dtsx");
            File.WriteAllText(pwd2PkgPath, """
                <?xml version="1.0"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:ObjectName="ProtectedSensPwd" DTS:ProtectionLevel="2">
                  <DTS:Executables>
                    <DTS:Executable DTS:refId="Package\SecretTask" DTS:CreationName="Microsoft.ExecuteSQLTask" DTS:DTSID="{30000000-0000-0000-0000-000000000001}" DTS:ObjectName="SecretTask">
                      <DTS:ObjectData>
                        <EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#"><CipherData><CipherValue>dGVzdA==</CipherValue></CipherData></EncryptedData>
                      </DTS:ObjectData>
                    </DTS:Executable>
                  </DTS:Executables>
                </DTS:Executable>
                """);
            using var mockCryptoState = new SsisStudioWorkspaceState(new MockPasswordCrypto("s3cr3t!"));
            using var mockDispatcher = new SsisStudioDispatcher(mockCryptoState);
            mockCryptoState.SetProjectPassword("sess-1", "proj-1", "s3cr3t!");
            var loadPwd2Args = JsonSerializer.SerializeToElement(new SsisStudioLoadPackageGraphArgs(
                RootPath: tempDir,
                PackagePath: pwd2PkgPath,
                SolutionSessionId: "sess-1",
                ProjectKey: "proj-1"), json);
            var loadedPwd2 = (SsisStudioLoadPackageGraphResult)(await mockDispatcher.DispatchAsync("ssisStudio.loadPackageGraph", loadPwd2Args, json, CancellationToken.None));
            check(loadedPwd2.ProtectionLevel == "EncryptSensitiveWithPassword" && loadedPwd2.Executables.Count == 1,
                "loadPackageGraph decrypts & loads EncryptSensitiveWithPassword (2) when unlocked");
            var savePwd2Args = JsonSerializer.SerializeToElement(new SsisStudioSavePackageGraphArgs(
                RootPath: tempDir,
                PackagePath: pwd2PkgPath,
                Executables: loadedPwd2.Executables,
                PrecedenceConstraints: loadedPwd2.PrecedenceConstraints,
                EventHandlers: loadedPwd2.EventHandlers,
                SolutionSessionId: "sess-1",
                ProjectKey: "proj-1"), json);
            var savedPwd2 = (SsisStudioSavePackageGraphResult)(await mockDispatcher.DispatchAsync("ssisStudio.savePackageGraph", savePwd2Args, json, CancellationToken.None));
            check(savedPwd2.Saved && savedPwd2.ExecutableCount == 1,
                "savePackageGraph saves EncryptSensitiveWithPassword (2) round-trip when unlocked");

            var pwdPkgPath = Path.Combine(tempDir, "Protected.dtsx");
            File.WriteAllText(pwdPkgPath, """
                <?xml version="1.0"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:ObjectName="Protected" DTS:ProtectionLevel="3">
                  <DTS:Executables />
                </DTS:Executable>
                """);
            var pwdSaveCode = "";
            try
            {
                var pwdSaveArgs = JsonSerializer.SerializeToElement(new SsisStudioSavePackageGraphArgs(
                    RootPath: tempDir,
                    PackagePath: pwdPkgPath,
                    Executables: [],
                    PrecedenceConstraints: [],
                    EventHandlers: []), json);
                await dispatcher.DispatchAsync("ssisStudio.savePackageGraph", pwdSaveArgs, json, CancellationToken.None);
            }
            catch (RequestException ex) { pwdSaveCode = ex.Code; }
            check(pwdSaveCode == SsisErrorCodes.InvalidPassword, $"savePackageGraph fails closed for password-protected package without password (got '{pwdSaveCode}')");

            // (b) EncryptAllWithUserKey (4) fails closed with UnsupportedProtectionLevel on BOTH load and save
            var userKey4PkgPath = Path.Combine(tempDir, "UserKeyAll.dtsx");
            File.WriteAllText(userKey4PkgPath, """
                <?xml version="1.0"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:ObjectName="UserKeyAll" DTS:ProtectionLevel="4">
                  <EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#"><CipherData><CipherValue>dGVzdA==</CipherValue></CipherData></EncryptedData>
                </DTS:Executable>
                """);
            var uk4LoadCode = "";
            try
            {
                var uk4LoadArgs = JsonSerializer.SerializeToElement(new SsisStudioLoadPackageGraphArgs(tempDir, userKey4PkgPath), json);
                await dispatcher.DispatchAsync("ssisStudio.loadPackageGraph", uk4LoadArgs, json, CancellationToken.None);
            }
            catch (RequestException ex) { uk4LoadCode = ex.Code; }
            check(uk4LoadCode == SsisCryptoErrorCodes.UnsupportedProtectionLevel, $"loadPackageGraph fails closed for EncryptAllWithUserKey (4) (got '{uk4LoadCode}')");

            var userKey4PlainPath = Path.Combine(tempDir, "UserKeyAllPlain.dtsx");
            File.WriteAllText(userKey4PlainPath, """
                <?xml version="1.0"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:ObjectName="UserKeyAllPlain" DTS:ProtectionLevel="4">
                  <DTS:Executables />
                </DTS:Executable>
                """);
            var uk4SaveCode = "";
            try
            {
                var uk4SaveArgs = JsonSerializer.SerializeToElement(new SsisStudioSavePackageGraphArgs(
                    RootPath: tempDir,
                    PackagePath: userKey4PlainPath,
                    Executables: [],
                    PrecedenceConstraints: [],
                    EventHandlers: []), json);
                await dispatcher.DispatchAsync("ssisStudio.savePackageGraph", uk4SaveArgs, json, CancellationToken.None);
            }
            catch (RequestException ex) { uk4SaveCode = ex.Code; }
            check(uk4SaveCode == SsisCryptoErrorCodes.UnsupportedProtectionLevel, $"savePackageGraph fails closed for EncryptAllWithUserKey (4) (got '{uk4SaveCode}')");

            // 6. Duplicate DtsId / self-nesting rejected cleanly with INVALID_PARAMS
            var dupTarget = reloadedAfterLayout.Executables[0];
            var cyclicContainer = dupTarget with { Executables = [dupTarget] };
            var dupCode = "";
            try
            {
                var dupArgs = JsonSerializer.SerializeToElement(new SsisStudioSavePackageGraphArgs(
                    RootPath: tempDir,
                    PackagePath: pkgPath,
                    Executables: [cyclicContainer],
                    PrecedenceConstraints: [],
                    EventHandlers: []), json);
                await dispatcher.DispatchAsync("ssisStudio.savePackageGraph", dupArgs, json, CancellationToken.None);
            }
            catch (RequestException ex) { dupCode = ex.Code; }
            check(dupCode == "INVALID_PARAMS", $"savePackageGraph rejects duplicate/cyclic executable DtsId (got '{dupCode}')");

            // 7. Mixed-Team preservation: omitting cleanGitMode preserves existing <DTS:DesignTimeProperties>
            var mixedPkgPath = Path.Combine(tempDir, "MixedTeam.dtsx");
            File.WriteAllText(mixedPkgPath, """
                <?xml version="1.0"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:ObjectName="MixedTeam" DTS:ProtectionLevel="0">
                  <DTS:Executables />
                  <DTS:DesignTimeProperties><![CDATA[<LayoutInfo>KEEP_ME</LayoutInfo>]]></DTS:DesignTimeProperties>
                </DTS:Executable>
                """);
            var mixedSaveArgs = JsonSerializer.SerializeToElement(new SsisStudioSavePackageGraphArgs(
                RootPath: tempDir,
                PackagePath: mixedPkgPath,
                Executables: [],
                PrecedenceConstraints: [],
                EventHandlers: []), json);
            await dispatcher.DispatchAsync("ssisStudio.savePackageGraph", mixedSaveArgs, json, CancellationToken.None);
            check(File.ReadAllText(mixedPkgPath).Contains("KEEP_ME", StringComparison.Ordinal),
                "savePackageGraph preserves <DTS:DesignTimeProperties> when cleanGitMode is omitted");

            // 8. Sidecar unknown-section & dataFlows preservation across savePackageLayout
            var preservedSidecarPath = VariaLayoutSerializer.GetSidecarContainedPath(tempDir, mixedPkgPath);
            Directory.CreateDirectory(Path.GetDirectoryName(preservedSidecarPath)!);
            File.WriteAllText(preservedSidecarPath, """
                {
                  "schemaVersion": 1,
                  "packageName": "MixedTeam",
                  "seededFromDesignTime": false,
                  "controlFlow": { "nodes": {}, "annotations": [] },
                  "dataFlows": { "Package\\DF1": { "nodes": { "Src": { "x": 10, "y": 20, "width": 180, "height": 50 } }, "annotations": [] } },
                  "eventHandlers": {},
                  "scripts": { "ScriptTask1": { "sourcePath": "scripts/MixedTeam/ScriptTask1/" } }
                }
                """);
            var preserveLayoutArgs = JsonSerializer.SerializeToElement(new SsisStudioSavePackageLayoutArgs(
                RootPath: tempDir,
                PackagePath: mixedPkgPath,
                Layout: new SsisStudioLayoutSidecarDto(
                    SchemaVersion: 1,
                    PackageName: "MixedTeam",
                    SeededFromDesignTime: false,
                    ControlFlow: new SsisStudioCanvasLayoutDto(
                        Nodes: new Dictionary<string, SsisStudioNodeGeometryDto>(),
                        Annotations: [],
                        Viewport: new SsisStudioViewportDto(12, 34, 1.0)),
                    DataFlows: new Dictionary<string, SsisStudioCanvasLayoutDto>(),
                    EventHandlers: new Dictionary<string, SsisStudioCanvasLayoutDto>())), json);
            await dispatcher.DispatchAsync("ssisStudio.savePackageLayout", preserveLayoutArgs, json, CancellationToken.None);
            var preservedJson = File.ReadAllText(preservedSidecarPath);
            check(preservedJson.Contains("\"scripts\"", StringComparison.Ordinal) && preservedJson.Contains("scripts/MixedTeam/ScriptTask1/", StringComparison.Ordinal),
                "savePackageLayout preserves unknown top-level sidecar sections (e.g. PR 4A-1 scripts)");
            check(preservedJson.Contains("Package\\\\DF1", StringComparison.Ordinal),
                "savePackageLayout preserves existing dataFlows sidecar section when incoming dataFlows is empty");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private static async Task CheckWinFormsPackageXmlHandlersAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-winforms-xml-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            using var dispatcher = new SsisStudioDispatcher();

            // 1. Clean Git Mode canonical save (strips <DTS:DesignTimeProperties> returned by WinForms).
            var cleanPkg = new DtsxPackage
            {
                ObjectName = "WinFormsClean",
                DtsId = "{AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA}",
                RefId = "Package",
                ProtectionLevel = SsisProtectionLevel.DontSaveSensitive
            };
            var cleanPath = Path.Combine(tempDir, "WinFormsClean.dtsx");
            File.WriteAllText(cleanPath, DtsxSerializer.Write(cleanPkg, DtsxSaveMode.CleanGit));

            var readRes = (SsisStudioReadPackageXmlResult)await dispatcher.DispatchAsync(
                "ssisStudio.readPackageXml",
                JsonSerializer.SerializeToElement(new SsisStudioReadPackageXmlArgs(tempDir, cleanPath), json),
                json,
                CancellationToken.None);
            check(readRes.PackageName == "WinFormsClean" && readRes.CleanGitMode && readRes.PackageXml.Contains("WinFormsClean"), "readPackageXml returns canonical XML & CleanGitMode=true");

            // Simulate WinForms dialog adding an Execute SQL Task AND injecting noisy <DTS:DesignTimeProperties>.
            var modifiedXml = readRes.PackageXml.Replace(
                "</DTS:Executable>",
                """
                  <DTS:Executables>
                    <DTS:Executable DTS:refId="Package\ExecSqlFromWinForms" DTS:CreationName="Microsoft.ExecuteSQLTask" DTS:DTSID="{BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB}" DTS:ExecutableType="Microsoft.ExecuteSQLTask" DTS:ObjectName="ExecSqlFromWinForms" />
                  </DTS:Executables>
                  <DTS:DesignTimeProperties><![CDATA[<LayoutInfo />]]></DTS:DesignTimeProperties>
                </DTS:Executable>
                """);

            // Test gzip+base64 transport path as well.
            byte[] gzBytes;
            using (var ms = new MemoryStream())
            {
                using (var gz = new System.IO.Compression.GZipStream(ms, System.IO.Compression.CompressionLevel.Fastest, leaveOpen: true))
                {
                    var utf8 = System.Text.Encoding.UTF8.GetBytes(modifiedXml);
                    gz.Write(utf8, 0, utf8.Length);
                }
                gzBytes = ms.ToArray();
            }

            var applyRes = (SsisStudioApplyPackageXmlResult)await dispatcher.DispatchAsync(
                "ssisStudio.applyPackageXml",
                JsonSerializer.SerializeToElement(new SsisStudioApplyPackageXmlArgs(
                    tempDir,
                    cleanPath,
                    PackageXmlGzipBase64: Convert.ToBase64String(gzBytes),
                    CleanGitMode: true), json),
                json,
                CancellationToken.None);
            check(applyRes.Saved && applyRes.ExecutableCount == 1, "applyPackageXml saves WinForms changes via gzip transport");
            var savedDisk = File.ReadAllText(cleanPath);
            check(savedDisk.Contains("ExecSqlFromWinForms"), "applyPackageXml persisted WinForms task changes");
            check(!savedDisk.Contains("DesignTimeProperties"), "applyPackageXml stripped DesignTimeProperties in Clean Git Mode");

            // 2. Fail closed on UserKey (DPAPI) encrypted packages (both read and apply must refuse!).
            var userKeyPkg = new DtsxPackage
            {
                ObjectName = "UserKeyPkg",
                DtsId = "{CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCCCC}",
                RefId = "Package",
                ProtectionLevel = SsisProtectionLevel.EncryptSensitiveWithUserKey
            };
            var userKeyPath = Path.Combine(tempDir, "UserKeyPkg.dtsx");
            File.WriteAllText(userKeyPath, DtsxSerializer.Write(userKeyPkg, DtsxSaveMode.CleanGit));

            string? userKeyReadErr = null;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.readPackageXml",
                    JsonSerializer.SerializeToElement(new SsisStudioReadPackageXmlArgs(tempDir, userKeyPath), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex) { userKeyReadErr = ex.Code; }
            check(userKeyReadErr == SsisCryptoErrorCodes.UnsupportedProtectionLevel, $"readPackageXml fails closed on UserKey ({userKeyReadErr})");

            string? userKeyApplyErr = null;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.applyPackageXml",
                    JsonSerializer.SerializeToElement(new SsisStudioApplyPackageXmlArgs(tempDir, userKeyPath, PackageXml: readRes.PackageXml), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex) { userKeyApplyErr = ex.Code; }
            check(userKeyApplyErr == SsisCryptoErrorCodes.UnsupportedProtectionLevel, $"applyPackageXml fails closed on UserKey ({userKeyApplyErr})");

            // 2b (Issue #7C): Local Windows WinForms forwarding (AllowUserKeyForLocalHost=true) reads & saves UserKey DPAPI
            // packages preserving <EncryptedData> intact, while still refusing any downgrade to DontSaveSensitive!
            const string userKeyWithDpapiXml = """
                <?xml version="1.0" encoding="utf-8"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:ObjectName="UserKeyDpapi" DTS:DTSID="{CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCC01}" DTS:ProtectionLevel="1">
                  <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
                  <DTS:PackageParameters>
                    <DTS:PackageParameter DTS:DataType="8" DTS:DTSID="{CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCC02}" DTS:ObjectName="Secret" DTS:Sensitive="True">
                      <DTS:Property DTS:DataType="8" DTS:Name="ParameterValue" DTS:Sensitive="1"><EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#"><CipherData><CipherValue>DPAPI_ORIG_PAYLOAD</CipherValue></CipherData></EncryptedData></DTS:Property>
                    </DTS:PackageParameter>
                  </DTS:PackageParameters>
                </DTS:Executable>
                """;
            var userKeyDpapiPath = Path.Combine(tempDir, "UserKeyDpapi.dtsx");
            File.WriteAllText(userKeyDpapiPath, userKeyWithDpapiXml);

            var localUkRead = (SsisStudioReadPackageXmlResult)await dispatcher.DispatchAsync(
                "ssisStudio.readPackageXml",
                JsonSerializer.SerializeToElement(new SsisStudioReadPackageXmlArgs(tempDir, userKeyDpapiPath, AllowUserKeyForLocalHost: true), json),
                json,
                CancellationToken.None);
            check(localUkRead.ProtectionLevel == "EncryptSensitiveWithUserKey" && localUkRead.PackageXml.Contains("DPAPI_ORIG_PAYLOAD"),
                "readPackageXml with AllowUserKeyForLocalHost=true preserves UserKey DPAPI payload");

            var updatedUkXml = userKeyWithDpapiXml.Replace("DPAPI_ORIG_PAYLOAD", "DPAPI_REENCRYPTED_PAYLOAD");
            var localUkApply = (SsisStudioApplyPackageXmlResult)await dispatcher.DispatchAsync(
                "ssisStudio.applyPackageXml",
                JsonSerializer.SerializeToElement(new SsisStudioApplyPackageXmlArgs(tempDir, userKeyDpapiPath, PackageXml: updatedUkXml, AllowUserKeyForLocalHost: true), json),
                json,
                CancellationToken.None);
            var diskUkXml = File.ReadAllText(userKeyDpapiPath);
            check(localUkApply.Saved && localUkApply.ProtectionLevel == "EncryptSensitiveWithUserKey" && diskUkXml.Contains("DPAPI_REENCRYPTED_PAYLOAD"),
                "applyPackageXml with AllowUserKeyForLocalHost=true saves DPAPI payload intact");

            string? downgradeErr = null;
            try
            {
                var downgradedXml = updatedUkXml.Replace("DTS:ProtectionLevel=\"1\"", "DTS:ProtectionLevel=\"0\"");
                await dispatcher.DispatchAsync(
                    "ssisStudio.applyPackageXml",
                    JsonSerializer.SerializeToElement(new SsisStudioApplyPackageXmlArgs(tempDir, userKeyDpapiPath, PackageXml: downgradedXml, AllowUserKeyForLocalHost: true), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex) { downgradeErr = ex.Code; }
            check(downgradeErr == SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                $"applyPackageXml refuses downgrading UserKey package to DontSaveSensitive ({downgradeErr})");

            // 2c (Round 1 Finding #1): Omitted DTS:ProtectionLevel on <DTS:Executable> defaults to EncryptSensitiveWithUserKey,
            // and Format 2/6 <DTS:Property DTS:Name="ProtectionLevel">0</DTS:Property> downgrade is refused.
            const string omittedPlXml = """
                <?xml version="1.0" encoding="utf-8"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:ObjectName="ImplicitUserKey" DTS:DTSID="{CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCC10}">
                  <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
                </DTS:Executable>
                """;
            var omittedPlPath = Path.Combine(tempDir, "ImplicitUserKey.dtsx");
            File.WriteAllText(omittedPlPath, omittedPlXml);

            string? omittedBlockedErr = null;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.readPackageXml",
                    JsonSerializer.SerializeToElement(new SsisStudioReadPackageXmlArgs(tempDir, omittedPlPath), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex) { omittedBlockedErr = ex.Code; }
            check(omittedBlockedErr == SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                $"readPackageXml treats omitted DTS:ProtectionLevel as EncryptSensitiveWithUserKey and fails closed without AllowUserKeyForLocalHost ({omittedBlockedErr})");

            var omittedLocalRead = (SsisStudioReadPackageXmlResult)await dispatcher.DispatchAsync(
                "ssisStudio.readPackageXml",
                JsonSerializer.SerializeToElement(new SsisStudioReadPackageXmlArgs(tempDir, omittedPlPath, AllowUserKeyForLocalHost: true), json),
                json,
                CancellationToken.None);
            check(omittedLocalRead.ProtectionLevel == "EncryptSensitiveWithUserKey",
                "readPackageXml with AllowUserKeyForLocalHost=true allows omitted-ProtectionLevel UserKey package");

            string? format2DowngradeErr = null;
            try
            {
                const string format2DowngradeXml = """
                    <?xml version="1.0" encoding="utf-8"?>
                    <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:ObjectName="ImplicitUserKey" DTS:DTSID="{CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCC10}">
                      <DTS:Property DTS:Name="PackageFormatVersion">6</DTS:Property>
                      <DTS:Property DTS:Name="ProtectionLevel">0</DTS:Property>
                    </DTS:Executable>
                    """;
                await dispatcher.DispatchAsync(
                    "ssisStudio.applyPackageXml",
                    JsonSerializer.SerializeToElement(new SsisStudioApplyPackageXmlArgs(tempDir, omittedPlPath, PackageXml: format2DowngradeXml, AllowUserKeyForLocalHost: true), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex) { format2DowngradeErr = ex.Code; }
            check(format2DowngradeErr == SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                $"applyPackageXml refuses Format 2/6 ProtectionLevel=0 downgrade on UserKey package ({format2DowngradeErr})");

            // 2d: Tier 2B RDS RemoteApp forwarding (AllowUserKeyForRemoteApp=true) preserves DPAPI payloads for
            //     EncryptSensitiveWithUserKey (1), EncryptAllWithUserKey (4), and omitted ProtectionLevel while enforcing no-downgrade!
            var rdsRead1 = (SsisStudioReadPackageXmlResult)await dispatcher.DispatchAsync(
                "ssisStudio.readPackageXml",
                JsonSerializer.SerializeToElement(new SsisStudioReadPackageXmlArgs(tempDir, userKeyDpapiPath, AllowUserKeyForRemoteApp: true), json),
                json,
                CancellationToken.None);
            check(rdsRead1.ProtectionLevel == "EncryptSensitiveWithUserKey" && rdsRead1.PackageXml.Contains("DPAPI_REENCRYPTED_PAYLOAD"),
                "readPackageXml with AllowUserKeyForRemoteApp=true preserves UserKey DPAPI payload");

            var rdsUpdated1 = rdsRead1.PackageXml.Replace("DPAPI_REENCRYPTED_PAYLOAD", "DPAPI_RDS_ROUNDTRIP_PAYLOAD");
            var rdsApply1 = (SsisStudioApplyPackageXmlResult)await dispatcher.DispatchAsync(
                "ssisStudio.applyPackageXml",
                JsonSerializer.SerializeToElement(new SsisStudioApplyPackageXmlArgs(tempDir, userKeyDpapiPath, PackageXml: rdsUpdated1, AllowUserKeyForRemoteApp: true), json),
                json,
                CancellationToken.None);
            check(rdsApply1.Saved && rdsApply1.ProtectionLevel == "EncryptSensitiveWithUserKey" && File.ReadAllText(userKeyDpapiPath).Contains("DPAPI_RDS_ROUNDTRIP_PAYLOAD"),
                "applyPackageXml with AllowUserKeyForRemoteApp=true saves DPAPI payload intact");

            string? rdsDowngradeErr = null;
            try
            {
                var rdsDowngraded = rdsUpdated1.Replace("DTS:ProtectionLevel=\"1\"", "DTS:ProtectionLevel=\"0\"");
                await dispatcher.DispatchAsync(
                    "ssisStudio.applyPackageXml",
                    JsonSerializer.SerializeToElement(new SsisStudioApplyPackageXmlArgs(tempDir, userKeyDpapiPath, PackageXml: rdsDowngraded, AllowUserKeyForRemoteApp: true), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex) { rdsDowngradeErr = ex.Code; }
            check(rdsDowngradeErr == SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                $"applyPackageXml with AllowUserKeyForRemoteApp=true still refuses downgrade to DontSaveSensitive ({rdsDowngradeErr})");

            const string userKeyAllDpapiXml = """
                <?xml version="1.0" encoding="utf-8"?>
                <EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#"><CipherData><CipherValue>DPAPI_ALL_ORIG</CipherValue></CipherData></EncryptedData>
                """;
            var userKeyAllPath = Path.Combine(tempDir, "UserKeyAll.dtsx");
            File.WriteAllText(userKeyAllPath, userKeyAllDpapiXml);
            var rdsRead4 = (SsisStudioReadPackageXmlResult)await dispatcher.DispatchAsync(
                "ssisStudio.readPackageXml",
                JsonSerializer.SerializeToElement(new SsisStudioReadPackageXmlArgs(tempDir, userKeyAllPath, AllowUserKeyForRemoteApp: true), json),
                json,
                CancellationToken.None);
            check(rdsRead4.ProtectionLevel == "EncryptAllWithUserKey" && rdsRead4.PackageXml.Contains("DPAPI_ALL_ORIG"),
                "readPackageXml with AllowUserKeyForRemoteApp=true preserves EncryptAllWithUserKey root DPAPI payload");

            var rdsApply4 = (SsisStudioApplyPackageXmlResult)await dispatcher.DispatchAsync(
                "ssisStudio.applyPackageXml",
                JsonSerializer.SerializeToElement(new SsisStudioApplyPackageXmlArgs(tempDir, userKeyAllPath, PackageXml: userKeyAllDpapiXml.Replace("DPAPI_ALL_ORIG", "DPAPI_ALL_RDS_SAVED"), AllowUserKeyForRemoteApp: true), json),
                json,
                CancellationToken.None);
            check(rdsApply4.Saved && rdsApply4.ProtectionLevel == "EncryptAllWithUserKey" && File.ReadAllText(userKeyAllPath).Contains("DPAPI_ALL_RDS_SAVED"),
                "applyPackageXml with AllowUserKeyForRemoteApp=true preserves EncryptAllWithUserKey root DPAPI payload on save");

            string? rdsDowngradeAllErr = null;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.applyPackageXml",
                    JsonSerializer.SerializeToElement(new SsisStudioApplyPackageXmlArgs(tempDir, userKeyAllPath, PackageXml: "<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:ProtectionLevel=\"0\" />", AllowUserKeyForRemoteApp: true), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex) { rdsDowngradeAllErr = ex.Code; }
            check(rdsDowngradeAllErr == SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                $"applyPackageXml with AllowUserKeyForRemoteApp=true refuses downgrading EncryptAllWithUserKey ({rdsDowngradeAllErr})");

            // Format 2/6 <DTS:Property DTS:Name="ProtectionLevel">0</DTS:Property> downgrade refusal with AllowUserKeyForRemoteApp=true!
            string? rdsFormat2DowngradeErr = null;
            try
            {
                const string format2DowngradedXml = """
                    <?xml version="1.0" encoding="utf-8"?>
                    <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="UserKeyDpapiPkg">
                      <DTS:Property DTS:Name="ProtectionLevel">0</DTS:Property>
                    </DTS:Executable>
                    """;
                await dispatcher.DispatchAsync(
                    "ssisStudio.applyPackageXml",
                    JsonSerializer.SerializeToElement(new SsisStudioApplyPackageXmlArgs(tempDir, userKeyDpapiPath, PackageXml: format2DowngradedXml, AllowUserKeyForRemoteApp: true), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex) { rdsFormat2DowngradeErr = ex.Code; }
            check(rdsFormat2DowngradeErr == SsisCryptoErrorCodes.UnsupportedProtectionLevel,
                $"applyPackageXml with AllowUserKeyForRemoteApp=true refuses Format 2/6 ProtectionLevel=0 downgrade ({rdsFormat2DowngradeErr})");

            // Omitted-default ProtectionLevel read & save round-trip with AllowUserKeyForRemoteApp=true!
            const string omittedProtRdsXml = """
                <?xml version="1.0" encoding="utf-8"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="OmittedDefaultRdsPkg">
                  <DTS:Property DTS:Name="SecretConn" DTS:Sensitive="1">
                    <EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#"><CipherData><CipherValue>DPAPI_OMITTED_ORIG</CipherValue></CipherData></EncryptedData>
                  </DTS:Property>
                </DTS:Executable>
                """;
            var omittedProtRdsPath = Path.Combine(tempDir, "OmittedDefaultRdsPkg.dtsx");
            File.WriteAllText(omittedProtRdsPath, omittedProtRdsXml);
            var rdsReadOmitted = (SsisStudioReadPackageXmlResult)await dispatcher.DispatchAsync(
                "ssisStudio.readPackageXml",
                JsonSerializer.SerializeToElement(new SsisStudioReadPackageXmlArgs(tempDir, omittedProtRdsPath, AllowUserKeyForRemoteApp: true), json),
                json,
                CancellationToken.None);
            check(rdsReadOmitted.ProtectionLevel == "EncryptSensitiveWithUserKey" && rdsReadOmitted.PackageXml.Contains("DPAPI_OMITTED_ORIG"),
                "readPackageXml with AllowUserKeyForRemoteApp=true preserves omitted-default UserKey DPAPI payload");

            var rdsApplyOmitted = (SsisStudioApplyPackageXmlResult)await dispatcher.DispatchAsync(
                "ssisStudio.applyPackageXml",
                JsonSerializer.SerializeToElement(new SsisStudioApplyPackageXmlArgs(tempDir, omittedProtRdsPath, PackageXml: rdsReadOmitted.PackageXml.Replace("DPAPI_OMITTED_ORIG", "DPAPI_OMITTED_SAVED"), AllowUserKeyForRemoteApp: true), json),
                json,
                CancellationToken.None);
            check(rdsApplyOmitted.Saved && rdsApplyOmitted.ProtectionLevel == "EncryptSensitiveWithUserKey" && File.ReadAllText(omittedProtRdsPath).Contains("DPAPI_OMITTED_SAVED"),
                "applyPackageXml with AllowUserKeyForRemoteApp=true saves omitted-default UserKey DPAPI payload intact");

            // 3. Fail closed on locked password-protected package, and prevent downgrade when unlocked!
            var pwdPkg = new DtsxPackage
            {
                ObjectName = "PwdPkg",
                DtsId = "{DDDDDDDD-DDDD-DDDD-DDDD-DDDDDDDDDDDD}",
                RefId = "Package",
                ProtectionLevel = SsisProtectionLevel.EncryptAllWithPassword
            };
            var pwdPlain = DtsxSerializer.Write(pwdPkg, DtsxSaveMode.CleanGit);
            var pwdEncrypted = SsisPasswordCrypto.Default.EncryptPackageXml(pwdPlain, "VariaWinForms!23".AsSpan(), SsisProtectionLevel.EncryptAllWithPassword);
            var pwdPath = Path.Combine(tempDir, "PwdPkg.dtsx");
            File.WriteAllText(pwdPath, pwdEncrypted);

            string? lockedReadErr = null;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.readPackageXml",
                    JsonSerializer.SerializeToElement(new SsisStudioReadPackageXmlArgs(tempDir, pwdPath), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex) { lockedReadErr = ex.Code; }
            check(lockedReadErr == SsisErrorCodes.InvalidPassword, $"readPackageXml fails closed on locked password package ({lockedReadErr})");

            // Unlock session and verify read decrypts + apply re-encrypts even if incoming XML had DontSaveSensitive!
            var sessionId = dispatcher.State.CreateOrGetSession();
            dispatcher.State.SetProjectPassword(sessionId, "proj-pwd", "VariaWinForms!23");

            var unlockedRead = (SsisStudioReadPackageXmlResult)await dispatcher.DispatchAsync(
                "ssisStudio.readPackageXml",
                JsonSerializer.SerializeToElement(new SsisStudioReadPackageXmlArgs(tempDir, pwdPath, sessionId, "proj-pwd"), json),
                json,
                CancellationToken.None);
            check(unlockedRead.PackageName == "PwdPkg", "Unlocked password-protected package read decrypts in memory");

            var downgradedAttempt = unlockedRead.PackageXml.Replace("DTS:ProtectionLevel=\"3\"", "DTS:ProtectionLevel=\"0\"");
            var reEncrypted = (SsisStudioApplyPackageXmlResult)await dispatcher.DispatchAsync(
                "ssisStudio.applyPackageXml",
                JsonSerializer.SerializeToElement(new SsisStudioApplyPackageXmlArgs(tempDir, pwdPath, sessionId, "proj-pwd", PackageXml: downgradedAttempt), json),
                json,
                CancellationToken.None);
            check(reEncrypted.Saved && reEncrypted.ProtectionLevel == "EncryptAllWithPassword", "applyPackageXml refuses silent encryption downgrade and preserves EncryptAllWithPassword");
            var diskPwdXml = File.ReadAllText(pwdPath);
            check(diskPwdXml.Contains("EncryptedData", StringComparison.Ordinal), "Saved password-protected package remains encrypted on disk");

            // 4. Sensitive response wire-frame zeroing for ssisStudio.readPackageXml on Varia.Backend.
            using var sql = new SqlService();
            check(sql.SensitiveResponse("ssisStudio.readPackageXml"), "SqlService marks ssisStudio.readPackageXml as SensitiveResponse");
            check(!sql.SensitiveResponse("ssisStudio.loadPackageGraph"), "Non-sensitive ssisStudio reads are not marked SensitiveResponse");
            using var sink = new MemoryStream();
            var outbound = new Varia.Backend.Protocol.Outbound(sink, () => { });
            outbound.Start();
            var secretFrame = System.Text.Encoding.UTF8.GetBytes("DECRYPTED_SSIS_SECRET_XML_PAYLOAD");
            check(outbound.Control(secretFrame, droppable: false, sensitive: true), "Outbound queues sensitive response frame");
            outbound.Complete(TimeSpan.FromSeconds(5));
            check(secretFrame.All(b => b == 0), "Outbound zeroes sensitive response frame bytes after writing");
            check(System.Text.Encoding.UTF8.GetString(sink.ToArray()) == "DECRYPTED_SSIS_SECRET_XML_PAYLOAD", "Outbound wrote full payload before zeroing buffer");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private static async Task CheckNativeEditorXmlRoundTripAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "varia-ssis-editors-rt-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            using var dispatcher = new SsisStudioDispatcher();
            var pkgPath = Path.Combine(tempDir, "EditorsRoundTrip.dtsx");

            const string initialDtsx = """
                <?xml version="1.0" encoding="utf-8"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:CreationName="Microsoft.Package" DTS:DTSID="{A0000000-0000-0000-0000-000000000001}" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="EditorsRoundTrip" DTS:ProtectionLevel="0">
                  <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
                  <DTS:Executables>
                    <DTS:Executable DTS:refId="Package\Truncate Staging" DTS:CreationName="Microsoft.ExecuteSQLTask" DTS:DTSID="{A0000000-0000-0000-0000-000000000002}" DTS:ExecutableType="Microsoft.ExecuteSQLTask" DTS:ObjectName="Truncate Staging" DTS:MaxErrorCount="2">
                      <DTS:ObjectData>
                        <SQLTask:SqlTaskData xmlns:SQLTask="www.microsoft.com/sqlserver/dts/tasks/sqltask" SQLTask:Connection="{CONN-1}" SQLTask:SqlStatementSource="TRUNCATE TABLE stg.Sales;" SQLTask:TimeOut="30" SQLTask:VendorFlag="keep" />
                      </DTS:ObjectData>
                    </DTS:Executable>
                    <DTS:Executable DTS:refId="Package\Protected Task" DTS:CreationName="Microsoft.CustomVendorTask" DTS:DTSID="{A0000000-0000-0000-0000-000000000003}" DTS:ExecutableType="Microsoft.CustomVendorTask" DTS:ObjectName="Protected Task">
                      <DTS:ObjectData>
                        <VendorData><DTS:Password DTS:Sensitive="1">DO_NOT_LEAK</DTS:Password></VendorData>
                      </DTS:ObjectData>
                    </DTS:Executable>
                    <DTS:Executable DTS:refId="Package\ForEach Inbound" DTS:CreationName="STOCK:FOREACHLOOP" DTS:DTSID="{A0000000-0000-0000-0000-000000000004}" DTS:ExecutableType="STOCK:FOREACHLOOP" DTS:ObjectName="ForEach Inbound">
                      <DTS:ForEachEnumerator DTS:CreationName="Microsoft.ForEachFileEnumerator" DTS:DTSID="{A0000000-0000-0000-0000-000000000005}" DTS:ObjectName="{ENUM-1}">
                        <DTS:ObjectData>
                          <ForEachFileEnumeratorProperties>
                            <FEFEProperty Folder="C:\Inbound" Name="Folder" Value="C:\Inbound" />
                            <FEFEProperty FileSpec="*.csv" Name="FileSpec" Value="*.csv" />
                          </ForEachFileEnumeratorProperties>
                        </DTS:ObjectData>
                      </DTS:ForEachEnumerator>
                      <DTS:ForEachVariableMappings>
                        <DTS:ForEachVariableMapping DTS:CreationName="" DTS:DTSID="{A0000000-0000-0000-0000-000000000006}" DTS:ObjectName="Map0" DTS:ValueIndex="0" DTS:VariableName="User::FilePath" />
                      </DTS:ForEachVariableMappings>
                      <DTS:CustomUntouchedElement tag="preserve" />
                    </DTS:Executable>
                    <DTS:Executable DTS:refId="Package\Load Sales DFT" DTS:CreationName="Microsoft.Pipeline" DTS:DTSID="{A0000000-0000-0000-0000-000000000007}" DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="Load Sales DFT">
                      <DTS:ObjectData>
                        <pipeline version="1">
                          <components>
                            <component refId="Package\Load Sales DFT\Calc Margin" id="Package\Load Sales DFT\Calc Margin" componentClassID="Microsoft.DerivedColumn" name="Calc Margin">
                              <properties>
                                <property name="SecretToken" state="encrypted">ENCRYPTED_BLOB</property>
                                <property name="CustomFlag" dataType="System.String">initial</property>
                              </properties>
                              <inputs>
                                <input refId="Package\Load Sales DFT\Calc Margin.Inputs[Derived Column Input]" id="Package\Load Sales DFT\Calc Margin.Inputs[Derived Column Input]" name="Derived Column Input" />
                              </inputs>
                              <outputs>
                                <output refId="Package\Load Sales DFT\Calc Margin.Outputs[Derived Column Output]" id="Package\Load Sales DFT\Calc Margin.Outputs[Derived Column Output]" name="Derived Column Output" synchronousInputId="Package\Load Sales DFT\Calc Margin.Inputs[Derived Column Input]" />
                                <output refId="Package\Load Sales DFT\Calc Margin.Outputs[Derived Column Error Output]" id="Package\Load Sales DFT\Calc Margin.Outputs[Derived Column Error Output]" name="Derived Column Error Output" isErrorOut="true" />
                              </outputs>
                            </component>
                          </components>
                        </pipeline>
                      </DTS:ObjectData>
                    </DTS:Executable>
                  </DTS:Executables>
                </DTS:Executable>
                """;

            File.WriteAllText(pkgPath, initialDtsx);

            // 1. Load Control Flow graph and verify ExecuteSQL ObjectDataXml, ForEachXml, and Protected Task secret withholding
            var loaded = (SsisStudioLoadPackageGraphResult)await dispatcher.DispatchAsync(
                "ssisStudio.loadPackageGraph",
                JsonSerializer.SerializeToElement(new SsisStudioLoadPackageGraphArgs(tempDir, pkgPath), json),
                json,
                CancellationToken.None);

            var sqlExec = loaded.Executables.Single(e => e.ObjectName == "Truncate Staging");
            check(sqlExec.ObjectDataXml is not null && sqlExec.ObjectDataXml.Contains("TRUNCATE TABLE stg.Sales;", StringComparison.Ordinal),
                "loadPackageGraph exports Execute SQL ObjectDataXml");
            check(sqlExec.Attributes is not null && sqlExec.Attributes.TryGetValue("DTS:MaxErrorCount", out var mec) && mec == "2",
                "loadPackageGraph exports non-sensitive executable attributes");

            var protExec = loaded.Executables.Single(e => e.ObjectName == "Protected Task");
            check(protExec.ObjectDataXml is null && protExec.HasProtectedObjectData == true,
                "loadPackageGraph withholds sensitive ObjectDataXml and flags HasProtectedObjectData");

            var feExec = loaded.Executables.Single(e => e.ObjectName == "ForEach Inbound");
            check(feExec.ForEachXml is not null && feExec.ForEachXml.Contains("ForEachFileEnumerator", StringComparison.Ordinal) && feExec.ForEachXml.Contains("User::FilePath", StringComparison.Ordinal),
                "loadPackageGraph exports ForEachXml enumerator and mappings");

            // 1b. Verify loadDataFlow masks encrypted component properties BEFORE DontSaveSensitive save strips them
            var dfInitial = (SsisStudioLoadDataFlowResult)await dispatcher.DispatchAsync(
                "ssisStudio.loadDataFlow",
                JsonSerializer.SerializeToElement(new SsisStudioLoadDataFlowArgs(tempDir, pkgPath, "Package\\Load Sales DFT"), json),
                json,
                CancellationToken.None);
            var initialSecret = dfInitial.Components.Single(c => c.Name == "Calc Margin").Properties?.Single(p => p.Name == "SecretToken");
            check(initialSecret is not null && initialSecret.IsSensitive == true && initialSecret.Value is null,
                "loadDataFlow masks encrypted component properties and never sends ciphertext/secrets to renderer");

            // 2. Mutate Execute SQL ObjectDataXml + ForEachXml + attributes, save, and verify lossless round-trip on disk
            var updatedSql = sqlExec with
            {
                ObjectDataXml = "<DTS:ObjectData xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><SQLTask:SqlTaskData xmlns:SQLTask=\"www.microsoft.com/sqlserver/dts/tasks/sqltask\" SQLTask:Connection=\"{CONN-2}\" SQLTask:SqlStatementSource=\"EXEC stg.usp_Reset;\" SQLTask:TimeOut=\"60\" SQLTask:VendorFlag=\"keep\" /></DTS:ObjectData>",
                Attributes = new Dictionary<string, string> { ["DTS:MaxErrorCount"] = "5" },
            };
            var updatedFe = feExec with
            {
                ForEachXml = "<DTS:ForEachConfig xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\"><DTS:ForEachEnumerator DTS:CreationName=\"Microsoft.ForEachFileEnumerator\"><DTS:ObjectData><ForEachFileEnumeratorProperties><FEFEProperty Folder=\"C:\\Updated\" Name=\"Folder\" Value=\"C:\\Updated\" /><FEFEProperty FileSpec=\"*.tsv\" Name=\"FileSpec\" Value=\"*.tsv\" /></ForEachFileEnumeratorProperties></DTS:ObjectData></DTS:ForEachEnumerator><DTS:ForEachVariableMappings><DTS:ForEachVariableMapping DTS:CreationName=\"\" DTS:ObjectName=\"Map0\" DTS:ValueIndex=\"0\" DTS:VariableName=\"User::NextFile\" /></DTS:ForEachVariableMappings></DTS:ForEachConfig>",
            };
            var nextExecs = loaded.Executables.Select(e => e.Id == sqlExec.Id ? updatedSql : e.Id == feExec.Id ? updatedFe : e).ToList();

            await dispatcher.DispatchAsync(
                "ssisStudio.savePackageGraph",
                JsonSerializer.SerializeToElement(new SsisStudioSavePackageGraphArgs(tempDir, pkgPath, nextExecs, loaded.PrecedenceConstraints, loaded.EventHandlers, loaded.Layout, CleanGitMode: true), json),
                json,
                CancellationToken.None);

            var savedDiskXml = File.ReadAllText(pkgPath);
            check(savedDiskXml.Contains("EXEC stg.usp_Reset;", StringComparison.Ordinal) && savedDiskXml.Contains("VendorFlag=\"keep\"", StringComparison.Ordinal),
                "savePackageGraph persists Execute SQL edits and preserves unknown SQLTask attributes");
            check(savedDiskXml.Contains("DTS:MaxErrorCount=\"5\"", StringComparison.Ordinal),
                "savePackageGraph persists edited executable attributes");
            check(savedDiskXml.Contains("User::NextFile", StringComparison.Ordinal) && savedDiskXml.Contains("CustomUntouchedElement", StringComparison.Ordinal),
                "savePackageGraph persists ForEachXml while preserving unrelated unknown elements");

            // 3. Load Data Flow after save, save Derived Column edit, and verify XML round-trip
            var dfLoaded = (SsisStudioLoadDataFlowResult)await dispatcher.DispatchAsync(
                "ssisStudio.loadDataFlow",
                JsonSerializer.SerializeToElement(new SsisStudioLoadDataFlowArgs(tempDir, pkgPath, "Package\\Load Sales DFT"), json),
                json,
                CancellationToken.None);

            var dcComp = dfLoaded.Components.Single(c => c.Name == "Calc Margin");

            var dcEdit = new SsisStudioDataFlowComponentEditDto(
                Id: dcComp.Id,
                Name: dcComp.Name,
                ComponentClassId: dcComp.ComponentClassId,
                RefId: dcComp.RefId,
                Description: "Updated margin transform",
                Properties:
                [
                    new SsisStudioDataFlowPropertyDto("SecretToken", "TAMPER_ATTEMPT", IsSensitive: true),
                    new SsisStudioDataFlowPropertyDto("CustomFlag", "updated", "System.String"),
                ],
                OutputDetails:
                [
                    new SsisStudioDataFlowOutputDetailDto(
                        Id: "Package\\Load Sales DFT\\Calc Margin.Outputs[Derived Column Output]",
                        Name: "Derived Column Output",
                        IsErrorOut: false,
                        SynchronousInputId: "Package\\Load Sales DFT\\Calc Margin.Inputs[Derived Column Input]",
                        OutputColumns:
                        [
                            new SsisStudioDataFlowColumnDetailDto(
                                Name: "NetMargin",
                                DataType: "numeric",
                                Precision: 18,
                                Scale: 2,
                                ErrorRowDisposition: "RedirectRow",
                                TruncationRowDisposition: "FailComponent",
                                Properties:
                                [
                                    new SsisStudioDataFlowPropertyDto("Expression", "[Gross] - [Cost]", "System.String"),
                                    new SsisStudioDataFlowPropertyDto("FriendlyExpression", "[Gross] - [Cost]", "System.String"),
                                ]),
                        ]),
                ]);

            var dfSaved = (SsisStudioSaveDataFlowResult)await dispatcher.DispatchAsync(
                "ssisStudio.saveDataFlow",
                JsonSerializer.SerializeToElement(new SsisStudioSaveDataFlowArgs(tempDir, pkgPath, "Package\\Load Sales DFT", [dcEdit], [], CleanGitMode: true), json),
                json,
                CancellationToken.None);

            check(dfSaved.Saved, "saveDataFlow succeeds for detailed component edits");
            var dfDiskXml = File.ReadAllText(pkgPath);
            check(dfDiskXml.Contains("NetMargin", StringComparison.Ordinal) && dfDiskXml.Contains("[Gross] - [Cost]", StringComparison.Ordinal),
                "saveDataFlow writes Derived Column outputColumn & nested Expression properties to .dtsx");
            check(dfDiskXml.Contains("errorRowDisposition=\"RedirectRow\"", StringComparison.Ordinal),
                "saveDataFlow preserves errorRowDisposition on outputColumn");
            check(dfDiskXml.Contains("Derived Column Error Output", StringComparison.Ordinal),
                "saveDataFlow preserves existing error output when omitted from incoming outputDetails");
            check(!dfDiskXml.Contains("TAMPER_ATTEMPT", StringComparison.Ordinal),
                "saveDataFlow refuses to overwrite sensitive component properties from renderer");
            check(dfDiskXml.Contains("updated", StringComparison.Ordinal),
                "saveDataFlow updates editable non-sensitive component properties");

            // 4. Regression checks for Round-1 findings (#1, #3, #4, #11):
            // 4a. Nested sensitive column property cannot be overwritten even when client sends IsSensitive=false
            var nestedPkgPath = Path.Combine(tempDir, "NestedSensitiveAndFacets.dtsx");
            File.WriteAllText(nestedPkgPath, """
                <?xml version="1.0" encoding="utf-8"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:CreationName="Microsoft.Package" DTS:DTSID="{33333333-3333-3333-3333-333333333331}" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="NestedCheck" DTS:ProtectionLevel="2">
                  <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
                  <DTS:Executables>
                    <DTS:Executable DTS:refId="Package\DFT" DTS:CreationName="Microsoft.Pipeline" DTS:DTSID="{33333333-3333-3333-3333-333333333332}" DTS:ExecutableType="Microsoft.Pipeline" DTS:ObjectName="DFT">
                      <DTS:ObjectData>
                        <pipeline version="1">
                          <components>
                            <component refId="Package\DFT\DC" id="Package\DFT\DC" componentClassID="Microsoft.DerivedColumn" name="DC">
                              <outputs>
                                <output refId="Package\DFT\DC.Outputs[Out]" id="Package\DFT\DC.Outputs[Out]" name="Out">
                                  <outputColumns>
                                    <outputColumn refId="Package\DFT\DC.Outputs[Out].Columns[ColA]" id="col-a" name="ColA" lineageId="lid-a" dataType="wstr" length="50" errorRowDisposition="RedirectRow">
                                      <properties>
                                        <property name="SecretColProp" state="encrypted" Sensitive="1" Salt="abc">CIPHER_NESTED_SECRET</property>
                                        <property name="Expression" dataType="System.String">"hi"</property>
                                      </properties>
                                    </outputColumn>
                                  </outputColumns>
                                </output>
                              </outputs>
                            </component>
                          </components>
                        </pipeline>
                      </DTS:ObjectData>
                    </DTS:Executable>
                  </DTS:Executables>
                </DTS:Executable>
                """);

            // Load and save facet change (wstr(50) -> i4 -> numeric(18,2)) + nested sensitive tamper attempt (IsSensitive=false!)
            var nestedDoc = DtsxSerializer.Parse(File.ReadAllText(nestedPkgPath));
            var nestedTask = nestedDoc.Executables.Single();
            DataFlowPipelineEditor.MergePipelineEdits(
                nestedTask,
                [
                    new DataFlowComponentEdit(
                        Id: "Package\\DFT\\DC",
                        RefId: "Package\\DFT\\DC",
                        Name: "DC",
                        ComponentClassId: "Microsoft.DerivedColumn",
                        Description: null,
                        OutputColumns: null,
                        Properties: null,
                        Connections: null,
                        InputDetails: null,
                        OutputDetails:
                        [
                            new DataFlowOutputDetailEdit(
                                Id: "Package\\DFT\\DC.Outputs[Out]",
                                Name: "Out",
                                IsErrorOut: false,
                                RefId: "Package\\DFT\\DC.Outputs[Out]",
                                SynchronousInputId: null,
                                ExclusionGroup: null,
                                Properties: null,
                                OutputColumns:
                                [
                                    new DataFlowColumnDetailEdit(
                                        Name: "ColA",
                                        Id: "col-a",
                                        RefId: "Package\\DFT\\DC.Outputs[Out].Columns[ColA]",
                                        LineageId: "lid-a",
                                        CachedName: null,
                                        DataType: "i4",
                                        Length: null,
                                        Precision: null,
                                        Scale: null,
                                        CodePage: null,
                                        ExternalMetadataColumnId: null,
                                        UsageType: null,
                                        ErrorRowDisposition: "",
                                        TruncationRowDisposition: null,
                                        Properties:
                                        [
                                            new DataFlowPropertyEdit("SecretColProp", "OVERWRITE_BYPASS", null, null, IsSensitive: false, IsReadOnly: false),
                                            new DataFlowPropertyEdit("Expression", "42", "System.String", null, IsSensitive: false, IsReadOnly: false),
                                        ]),
                                ],
                                ExternalMetadataColumns: null),
                        ]),
                ],
                []);

            var mergedNestedXml = DtsxSerializer.Write(nestedDoc, DtsxSaveMode.CleanGit);
            check(mergedNestedXml.Contains("CIPHER_NESTED_SECRET", StringComparison.Ordinal)
                && !mergedNestedXml.Contains("OVERWRITE_BYPASS", StringComparison.Ordinal),
                "MergeNestedPropertiesElement refuses to overwrite encrypted/sensitive nested property even when client DTO sets IsSensitive=false");
            check(mergedNestedXml.Contains("dataType=\"i4\"", StringComparison.Ordinal)
                && !mergedNestedXml.Contains("length=\"50\"", StringComparison.Ordinal)
                && !mergedNestedXml.Contains("errorRowDisposition=\"RedirectRow\"", StringComparison.Ordinal),
                "MergeColumnList clears stale length facet on DataType change (wstr -> i4) and removes cleared errorRowDisposition");

            // Now switch i4 -> numeric(18, 2) and confirm precision/scale written with no stale length
            DataFlowPipelineEditor.MergePipelineEdits(
                nestedTask,
                [
                    new DataFlowComponentEdit(
                        Id: "Package\\DFT\\DC",
                        RefId: "Package\\DFT\\DC",
                        Name: "DC",
                        ComponentClassId: "Microsoft.DerivedColumn",
                        Description: null,
                        OutputColumns: null,
                        Properties: null,
                        Connections: null,
                        InputDetails: null,
                        OutputDetails:
                        [
                            new DataFlowOutputDetailEdit(
                                Id: "Package\\DFT\\DC.Outputs[Out]",
                                Name: "Out",
                                IsErrorOut: false,
                                RefId: "Package\\DFT\\DC.Outputs[Out]",
                                SynchronousInputId: null,
                                ExclusionGroup: null,
                                Properties: null,
                                OutputColumns:
                                [
                                    new DataFlowColumnDetailEdit(
                                        Name: "ColA",
                                        Id: "col-a",
                                        RefId: "Package\\DFT\\DC.Outputs[Out].Columns[ColA]",
                                        LineageId: "lid-a",
                                        CachedName: null,
                                        DataType: "numeric",
                                        Length: null,
                                        Precision: 18,
                                        Scale: 2,
                                        CodePage: null,
                                        ExternalMetadataColumnId: null,
                                        UsageType: null,
                                        ErrorRowDisposition: "FailComponent",
                                        TruncationRowDisposition: null,
                                        Properties: null),
                                ],
                                ExternalMetadataColumns: null),
                        ]),
                ],
                []);
            var mergedNumericXml = DtsxSerializer.Write(nestedDoc, DtsxSaveMode.CleanGit);
            check(mergedNumericXml.Contains("dataType=\"numeric\"", StringComparison.Ordinal)
                && mergedNumericXml.Contains("precision=\"18\"", StringComparison.Ordinal)
                && mergedNumericXml.Contains("scale=\"2\"", StringComparison.Ordinal)
                && !mergedNumericXml.Contains("length=", StringComparison.Ordinal),
                "MergeColumnList switches i4 -> numeric(18,2) cleanly with no stale length");

            // 4b. Duplicate known executable attrs in dto.Attributes must NOT crash DtsxSerializer.Write
            var dupAttrExec = sqlExec with
            {
                Attributes = new Dictionary<string, string>(StringComparer.Ordinal)
                {
                    ["DTS:ObjectName"] = "CollideName",
                    ["DTS:DTSID"] = "{00000000-0000-0000-0000-000000000000}",
                    ["DTS:Disabled"] = "True",
                    ["DTS:MaxErrorCount"] = "7",
                }
            };
            var execsWithDupAttr = loaded.Executables.Select(e => e.Id == sqlExec.Id ? dupAttrExec : e).ToList();
            await dispatcher.DispatchAsync(
                "ssisStudio.savePackageGraph",
                JsonSerializer.SerializeToElement(new SsisStudioSavePackageGraphArgs(tempDir, pkgPath, execsWithDupAttr, [], [], CleanGitMode: true), json),
                json,
                CancellationToken.None);
            check(File.ReadAllText(pkgPath).Contains("DTS:MaxErrorCount=\"7\"", StringComparison.Ordinal),
                "savePackageGraph ignores known executable attributes in dto.Attributes without crashing on duplicate attributes");

            // 4c. Malformed XML in ObjectDataXml/ForEachXml and invalid attribute key throw RequestException(INVALID_PARAMS)
            var badXmlThrew = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.savePackageGraph",
                    JsonSerializer.SerializeToElement(new SsisStudioSavePackageGraphArgs(
                        tempDir, pkgPath, [sqlExec with { ObjectDataXml = "<DTS:ObjectData><unclosed>" }], [], [], CleanGitMode: true), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
            {
                badXmlThrew = true;
            }
            check(badXmlThrew, "savePackageGraph translates malformed objectDataXml into RequestException(INVALID_PARAMS)");

            var badAttrThrew = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.savePackageGraph",
                    JsonSerializer.SerializeToElement(new SsisStudioSavePackageGraphArgs(
                        tempDir, pkgPath, [sqlExec with { Attributes = new Dictionary<string, string> { ["bad attr!"] = "1" } }], [], [], CleanGitMode: true), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
            {
                badAttrThrew = true;
            }
            check(badAttrThrew, "savePackageGraph translates invalid XML attribute key into RequestException(INVALID_PARAMS)");

            // 4d. Oversized RawObjectData (> 524 KiB) is flagged as HasProtectedObjectData and cannot be clobbered on save
            var bigPkgPath = Path.Combine(tempDir, "OversizedObjectData.dtsx");
            var bigPayload = new string('X', SsisGraphLimits.MaxObjectDataXmlChars + 1024);
            File.WriteAllText(bigPkgPath, $$"""
                <?xml version="1.0" encoding="utf-8"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:CreationName="Microsoft.Package" DTS:DTSID="{44444444-4444-4444-4444-444444444441}" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="BigPkg" DTS:ProtectionLevel="0">
                  <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
                  <DTS:Executables>
                    <DTS:Executable DTS:refId="Package\BigTask" DTS:CreationName="Microsoft.ExecuteSQLTask" DTS:DTSID="{44444444-4444-4444-4444-444444444442}" DTS:ExecutableType="Microsoft.ExecuteSQLTask" DTS:ObjectName="BigTask">
                      <DTS:ObjectData><CustomBig>{{bigPayload}}</CustomBig></DTS:ObjectData>
                    </DTS:Executable>
                  </DTS:Executables>
                </DTS:Executable>
                """);
            var bigLoaded = (SsisStudioLoadPackageGraphResult)await dispatcher.DispatchAsync(
                "ssisStudio.loadPackageGraph",
                JsonSerializer.SerializeToElement(new SsisStudioLoadPackageGraphArgs(tempDir, bigPkgPath), json),
                json,
                CancellationToken.None);
            var bigExec = bigLoaded.Executables.Single();
            check(bigExec.ObjectDataXml is null && bigExec.HasProtectedObjectData == true,
                "loadPackageGraph marks >524 KiB RawObjectData as HasProtectedObjectData=true");
            await dispatcher.DispatchAsync(
                "ssisStudio.savePackageGraph",
                JsonSerializer.SerializeToElement(new SsisStudioSavePackageGraphArgs(
                    tempDir, bigPkgPath,
                    [bigExec with { ObjectDataXml = "<DTS:ObjectData xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" />", HasProtectedObjectData = false }],
                    [], [], CleanGitMode: true), json),
                json,
                CancellationToken.None);
            check(File.ReadAllText(bigPkgPath).Contains(bigPayload, StringComparison.Ordinal),
                "savePackageGraph refuses to clobber >524 KiB RawObjectData even if client attempts overwrite");

            // 4e. Backend DTO bounds check rejects oversized column.dataType
            var oversizedTypeThrew = false;
            try
            {
                var badColEdit = dcEdit with
                {
                    OutputDetails =
                    [
                        new SsisStudioDataFlowOutputDetailDto(
                            Id: "Package\\Load Sales DFT\\Calc Margin.Outputs[Derived Column Output]",
                            Name: "Derived Column Output",
                            IsErrorOut: false,
                            OutputColumns: [new SsisStudioDataFlowColumnDetailDto(Name: "ColX", DataType: new string('a', SsisDataFlowLimits.MaxNameChars + 10))])
                    ]
                };
                await dispatcher.DispatchAsync(
                    "ssisStudio.saveDataFlow",
                    JsonSerializer.SerializeToElement(new SsisStudioSaveDataFlowArgs(tempDir, pkgPath, "Package\\Load Sales DFT", [badColEdit], [], CleanGitMode: true), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
            {
                oversizedTypeThrew = true;
            }
            check(oversizedTypeThrew, "saveDataFlow enforces RequireBounded on column.dataType");

            // 4f. 3rd-party assembly-qualified CreationName / ComponentClassId > 260 chars (up to 512) round-trips cleanly; > 512 rejected
            var longTaskCreation = "Vendor.VeryLongNamespace.SubNamespace.IntegrationServices.Tasks." + new string('A', 220) + ", Vendor.LongAssembly, Version=17.1.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35";
            check(longTaskCreation.Length > 260 && longTaskCreation.Length <= 512, "test 3rd-party task creationName is in 261..512 range");
            var longTaskDto = sqlExec with
            {
                Id = "Package\\LongVendorTask",
                DtsId = "{55555555-5555-5555-5555-555555555551}",
                RefId = "Package\\LongVendorTask",
                ObjectName = "LongVendorTask",
                CreationName = longTaskCreation,
                ExecutableType = longTaskCreation,
                Kind = "Other",
                Description = "3rd-party task with >260 char assembly-qualified name",
                ObjectDataXml = null,
                HasProtectedObjectData = false,
                Attributes = null,
                ForEachXml = null,
            };
            await dispatcher.DispatchAsync(
                "ssisStudio.savePackageGraph",
                JsonSerializer.SerializeToElement(new SsisStudioSavePackageGraphArgs(tempDir, pkgPath, [.. loaded.Executables, longTaskDto], loaded.PrecedenceConstraints, loaded.EventHandlers, loaded.Layout, CleanGitMode: true), json),
                json,
                CancellationToken.None);
            var reloadedLongTask = (SsisStudioLoadPackageGraphResult)await dispatcher.DispatchAsync(
                "ssisStudio.loadPackageGraph",
                JsonSerializer.SerializeToElement(new SsisStudioLoadPackageGraphArgs(tempDir, pkgPath), json),
                json,
                CancellationToken.None);
            check(reloadedLongTask.Executables.Any(e => e.ObjectName == "LongVendorTask" && e.CreationName == longTaskCreation),
                "savePackageGraph accepts and round-trips >260-char (<=512) 3rd-party CreationName");

            var longCompClass = "Vendor.VeryLongNamespace.SubNamespace.IntegrationServices.Components." + new string('B', 220) + ", Vendor.LongCompAsm, Version=17.1.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35";
            check(longCompClass.Length > 260 && longCompClass.Length <= 512, "test 3rd-party componentClassId is in 261..512 range");
            var longCompEdit = new SsisStudioDataFlowComponentEditDto(
                Id: "Package\\Load Sales DFT\\LongVendorSource",
                Name: "LongVendorSource",
                ComponentClassId: longCompClass,
                RefId: "Package\\Load Sales DFT\\LongVendorSource",
                Description: "3rd-party managed source");
            var longDfSaved = (SsisStudioSaveDataFlowResult)await dispatcher.DispatchAsync(
                "ssisStudio.saveDataFlow",
                JsonSerializer.SerializeToElement(new SsisStudioSaveDataFlowArgs(tempDir, pkgPath, "Package\\Load Sales DFT", [dcEdit, longCompEdit], [], CleanGitMode: true), json),
                json,
                CancellationToken.None);
            check(longDfSaved.Saved, "saveDataFlow accepts >260-char (<=512) 3rd-party ComponentClassId");
            var longDfXml = File.ReadAllText(pkgPath);
            check(longDfXml.Contains("Microsoft.ManagedComponentHost", StringComparison.Ordinal) && longDfXml.Contains(longCompClass, StringComparison.Ordinal),
                "saveDataFlow wraps >260-char assembly-qualified 3rd-party component into Microsoft.ManagedComponentHost + UserComponentTypeName");

            var tooLongClassThrew = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.saveDataFlow",
                    JsonSerializer.SerializeToElement(new SsisStudioSaveDataFlowArgs(tempDir, pkgPath, "Package\\Load Sales DFT",
                        [longCompEdit with { ComponentClassId = new string('Z', 513) }], [], CleanGitMode: true), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
            {
                tooLongClassThrew = true;
            }
            check(tooLongClassThrew, "saveDataFlow still rejects ComponentClassId exceeding 512 chars");
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private static async Task CheckSortingAndPackageCrudAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), $"varia-ssis-ux-{Guid.NewGuid():N}");
        var externalDir = Path.Combine(Path.GetTempPath(), $"varia-ssis-ext-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        Directory.CreateDirectory(externalDir);
        try
        {
            using var dispatcher = new SsisStudioDispatcher();

            // Create two projects in reverse alphabetical order in one solution to verify #6 DTO sorting without changing .sln order.
            var createdZ = (SsisStudioCreateProjectResult)await dispatcher.DispatchAsync(
                "ssisStudio.createProject",
                JsonSerializer.SerializeToElement(new SsisStudioCreateProjectArgs(
                    RootPath: tempDir,
                    ProjectName: "ZetaProj",
                    DeploymentModel: "Project",
                    TargetServerVersion: "SQLServer2022",
                    ProtectionLevel: "DontSaveSensitive",
                    CleanGitMode: true,
                    SolutionName: "SortSolution"), json),
                json,
                CancellationToken.None);

            var slnPath = createdZ.SolutionPath!;
            var slnRoot = Path.GetDirectoryName(slnPath)!;
            var sessionId = createdZ.SolutionSessionId;

            var createdA = (SsisStudioCreateProjectResult)await dispatcher.DispatchAsync(
                "ssisStudio.createProject",
                JsonSerializer.SerializeToElement(new SsisStudioCreateProjectArgs(
                    RootPath: slnRoot,
                    ProjectName: "AlphaProj",
                    DeploymentModel: "Project",
                    TargetServerVersion: "SQLServer2022",
                    ProtectionLevel: "DontSaveSensitive",
                    CleanGitMode: true,
                    SolutionPath: slnPath,
                    SolutionSessionId: sessionId), json),
                json,
                CancellationToken.None);

            // Verify .sln file write order still has ZetaProj before AlphaProj (zero noisy diffs), while openSolution DTO sorts alphabetically.
            var slnText = File.ReadAllText(slnPath);
            check(slnText.IndexOf("ZetaProj", StringComparison.Ordinal) < slnText.IndexOf("AlphaProj", StringComparison.Ordinal),
                "#6: .sln preserves original project write order on disk");

            var openedSln = (SsisStudioOpenSolutionResult)await dispatcher.DispatchAsync(
                "ssisStudio.openSolution",
                JsonSerializer.SerializeToElement(new SsisStudioOpenSolutionArgs(slnRoot, slnPath), json),
                json,
                CancellationToken.None);
            check(openedSln.Projects.Select(p => p.Name).SequenceEqual(["AlphaProj", "ZetaProj"]),
                "#6: openSolution returns projects sorted case-insensitively");

            // #9: Create, Duplicate, Rename, SetEntryPoint, AddExisting, Delete packages on AlphaProj
            var projPath = createdA.ProjectPath;
            var projKey = createdA.ProjectGuid;

            var createdPkg = (SsisStudioPackageMutationResult)await dispatcher.DispatchAsync(
                "ssisStudio.createPackage",
                JsonSerializer.SerializeToElement(new SsisStudioCreatePackageArgs(
                    openedSln.SolutionSessionId, slnRoot, projPath, projKey, "BetaLoad", CleanGitMode: true), json),
                json,
                CancellationToken.None);
            check(createdPkg.Name == "BetaLoad.dtsx" && File.Exists(Path.Combine(Path.GetDirectoryName(projPath)!, "BetaLoad.dtsx")),
                "#9: createPackage writes BetaLoad.dtsx and registers in .dtproj");
            check(File.Exists(Path.Combine(Path.GetDirectoryName(projPath)!, ".varia", "BetaLoad.dtsx.varia.json")),
                "#9: createPackage creates .varia sidecar in CleanGit mode");

            var dupPkg = (SsisStudioPackageMutationResult)await dispatcher.DispatchAsync(
                "ssisStudio.duplicatePackage",
                JsonSerializer.SerializeToElement(new SsisStudioDuplicatePackageArgs(
                    openedSln.SolutionSessionId, slnRoot, projPath, projKey, "BetaLoad.dtsx"), json),
                json,
                CancellationToken.None);
            check(dupPkg.Name == "BetaLoad_Copy.dtsx" && dupPkg.DtsId != createdPkg.DtsId,
                "#9: duplicatePackage creates unique copy with fresh DTSID");

            var renamedPkg = (SsisStudioPackageMutationResult)await dispatcher.DispatchAsync(
                "ssisStudio.renamePackage",
                JsonSerializer.SerializeToElement(new SsisStudioRenamePackageArgs(
                    openedSln.SolutionSessionId, slnRoot, projPath, projKey, "BetaLoad_Copy.dtsx", "AlphaExtract"), json),
                json,
                CancellationToken.None);
            check(renamedPkg.Name == "AlphaExtract.dtsx"
                  && File.Exists(Path.Combine(Path.GetDirectoryName(projPath)!, "AlphaExtract.dtsx"))
                  && !File.Exists(Path.Combine(Path.GetDirectoryName(projPath)!, "BetaLoad_Copy.dtsx"))
                  && File.Exists(Path.Combine(Path.GetDirectoryName(projPath)!, ".varia", "AlphaExtract.dtsx.varia.json")),
                "#9: renamePackage moves .dtsx and .varia sidecar and updates .dtproj");

            var entryRes = (SsisStudioSetEntryPointResult)await dispatcher.DispatchAsync(
                "ssisStudio.setEntryPointPackage",
                JsonSerializer.SerializeToElement(new SsisStudioSetEntryPointPackageArgs(
                    openedSln.SolutionSessionId, slnRoot, projPath, projKey, "AlphaExtract.dtsx"), json),
                json,
                CancellationToken.None);
            check(entryRes.Updated, "#9: setEntryPointPackage updates entry point");

            // External .dtsx copy into project via addExistingPackage
            var extDtsxPath = Path.Combine(externalDir, "GammaExternal.dtsx");
            File.WriteAllText(extDtsxPath, DtsxSerializer.Write(new DtsxPackage
            {
                ObjectName = "GammaExternal",
                DtsId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}",
                PackageFormatVersion = 8,
            }, DtsxSaveMode.CleanGit));

            var addedExt = (SsisStudioPackageMutationResult)await dispatcher.DispatchAsync(
                "ssisStudio.addExistingPackage",
                JsonSerializer.SerializeToElement(new SsisStudioAddExistingPackageArgs(
                    openedSln.SolutionSessionId, slnRoot, projPath, projKey, extDtsxPath), json),
                json,
                CancellationToken.None);
            check(addedExt.Name == "GammaExternal.dtsx"
                  && File.Exists(Path.Combine(Path.GetDirectoryName(projPath)!, "GammaExternal.dtsx")),
                "#9: addExistingPackage copies external .dtsx into project and registers in .dtproj");

            // Verify #6 sorted packages in openProject DTO: AlphaExtract.dtsx, BetaLoad.dtsx, GammaExternal.dtsx, Package.dtsx
            var reopened = (SsisStudioProjectResult)await dispatcher.DispatchAsync(
                "ssisStudio.openProject",
                JsonSerializer.SerializeToElement(new SsisStudioOpenProjectArgs(
                    slnRoot, projPath, projKey, openedSln.SolutionSessionId), json),
                json,
                CancellationToken.None);
            check(reopened.Packages.Select(p => p.Name).SequenceEqual(["AlphaExtract.dtsx", "BetaLoad.dtsx", "GammaExternal.dtsx", "Package.dtsx"]),
                "#6: openProject returns packages sorted lexicographically");
            check(reopened.Packages.Single(p => p.Name == "AlphaExtract.dtsx").EntryPoint
                  && !reopened.Packages.Single(p => p.Name == "Package.dtsx").EntryPoint,
                "#9: entry point moved cleanly to AlphaExtract.dtsx");

            // Delete AlphaExtract.dtsx and verify entry point fallback + sidecar cleanup
            var delRes = (SsisStudioDeletePackageResult)await dispatcher.DispatchAsync(
                "ssisStudio.deletePackage",
                JsonSerializer.SerializeToElement(new SsisStudioDeletePackageArgs(
                    openedSln.SolutionSessionId, slnRoot, projPath, projKey, "AlphaExtract.dtsx"), json),
                json,
                CancellationToken.None);
            check(delRes.Deleted
                  && !File.Exists(Path.Combine(Path.GetDirectoryName(projPath)!, "AlphaExtract.dtsx"))
                  && !File.Exists(Path.Combine(Path.GetDirectoryName(projPath)!, ".varia", "AlphaExtract.dtsx.varia.json")),
                "#9: deletePackage removes .dtsx, .varia sidecar, and .dtproj entry");

            // Traversal rejection check
            var traversalRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.createPackage",
                    JsonSerializer.SerializeToElement(new SsisStudioCreatePackageArgs(
                        openedSln.SolutionSessionId, slnRoot, projPath, projKey, "../EscapePkg"), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code is "INVALID_PARAMS" or "SSIS_PATH_VIOLATION")
            {
                traversalRejected = true;
            }
            check(traversalRejected, "#9: createPackage rejects path traversal names");

            // Superscript Windows reserved device names (COM¹ / LPT²) rejected
            var superscriptRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.createPackage",
                    JsonSerializer.SerializeToElement(new SsisStudioCreatePackageArgs(
                        openedSln.SolutionSessionId, slnRoot, projPath, projKey, "COM\u00B9"), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == "INVALID_PARAMS")
            {
                superscriptRejected = true;
            }
            check(superscriptRejected, "#9: createPackage rejects superscript Windows reserved device names (COM¹)");

            // Duplicate flat filename conflict across subfolders
            var subDir = Path.Combine(Path.GetDirectoryName(projPath)!, "SubFolder");
            Directory.CreateDirectory(subDir);
            var subPkgPath = Path.Combine(subDir, "FlatConflict.dtsx");
            File.WriteAllText(subPkgPath, DtsxSerializer.Write(new DtsxPackage
            {
                ObjectName = "FlatConflict",
                DtsId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}",
                PackageFormatVersion = 8,
            }, DtsxSaveMode.CleanGit));
            _ = (SsisStudioPackageMutationResult)await dispatcher.DispatchAsync(
                "ssisStudio.addExistingPackage",
                JsonSerializer.SerializeToElement(new SsisStudioAddExistingPackageArgs(
                    openedSln.SolutionSessionId, slnRoot, projPath, projKey, subPkgPath), json),
                json,
                CancellationToken.None);
            var flatDupRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.createPackage",
                    JsonSerializer.SerializeToElement(new SsisStudioCreatePackageArgs(
                        openedSln.SolutionSessionId, slnRoot, projPath, projKey, "FlatConflict"), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == "ALREADY_EXISTS")
            {
                flatDupRejected = true;
            }
            check(flatDupRejected, "#9: createPackage rejects flat filename collision with subfolder package");

            // addExistingPackage rejects .git, ADS, NT device prefixes, and symlinked parents
            var gitDir = Path.Combine(externalDir, ".git");
            Directory.CreateDirectory(gitDir);
            var gitDtsx = Path.Combine(gitDir, "Hidden.dtsx");
            File.WriteAllText(gitDtsx, File.ReadAllText(extDtsxPath));
            var gitRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.addExistingPackage",
                    JsonSerializer.SerializeToElement(new SsisStudioAddExistingPackageArgs(
                        openedSln.SolutionSessionId, slnRoot, projPath, projKey, gitDtsx), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == "SSIS_PATH_VIOLATION")
            {
                gitRejected = true;
            }
            check(gitRejected, "#9: addExistingPackage rejects .git paths");

            var adsRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.addExistingPackage",
                    JsonSerializer.SerializeToElement(new SsisStudioAddExistingPackageArgs(
                        openedSln.SolutionSessionId, slnRoot, projPath, projKey, extDtsxPath + ":stream.dtsx"), json),
                    json,
                    CancellationToken.None);
            }
            catch (Exception ex) when ((ex is RequestException req && req.Code is "SSIS_PATH_VIOLATION" or "INVALID_PARAMS")
                || (ex is SsisCoreException core && core.Code == SsisErrorCodes.PathViolation))
            {
                adsRejected = true;
            }
            check(adsRejected, "#9: addExistingPackage rejects NTFS ADS paths");

            var deviceRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.addExistingPackage",
                    JsonSerializer.SerializeToElement(new SsisStudioAddExistingPackageArgs(
                        openedSln.SolutionSessionId, slnRoot, projPath, projKey, @"\\?\" + extDtsxPath), json),
                    json,
                    CancellationToken.None);
            }
            catch (Exception ex) when ((ex is RequestException req && req.Code == "SSIS_PATH_VIOLATION")
                || (ex is SsisCoreException core && core.Code == SsisErrorCodes.PathViolation))
            {
                deviceRejected = true;
            }
            check(deviceRejected, "#9: addExistingPackage rejects NT device prefix paths");

            // Symlinked parent directory check (skip only when OS denies symlink privilege)
            var symlinkParent = Path.Combine(tempDir, "link-parent");
            var createdSymlink = false;
            try
            {
                Directory.CreateSymbolicLink(symlinkParent, externalDir);
                createdSymlink = true;
            }
            catch (UnauthorizedAccessException) { }
            catch (IOException) { }
            if (createdSymlink)
            {
                var symlinkRejected = false;
                try
                {
                    await dispatcher.DispatchAsync(
                        "ssisStudio.addExistingPackage",
                        JsonSerializer.SerializeToElement(new SsisStudioAddExistingPackageArgs(
                            openedSln.SolutionSessionId, slnRoot, projPath, projKey, Path.Combine(symlinkParent, "GammaExternal.dtsx")), json),
                        json,
                        CancellationToken.None);
                }
                catch (Exception ex) when ((ex is RequestException req && req.Code == "SSIS_PATH_VIOLATION")
                    || (ex is SsisCoreException core && core.Code == SsisErrorCodes.PathViolation))
                {
                    symlinkRejected = true;
                }
                check(symlinkRejected, "#9: addExistingPackage rejects symlinked parent directory");
            }

            // EncryptAllWithPassword project CRUD round-trip (locked rejection + unlocked create/rename/duplicate)
            const string encAllPassword = "AllSecret!42";
            var encAllRoot = Path.Combine(tempDir, "enc-all");
            Directory.CreateDirectory(encAllRoot);
            var createdEncAll = (SsisStudioCreateProjectResult)await dispatcher.DispatchAsync(
                "ssisStudio.createProject",
                JsonSerializer.SerializeToElement(new SsisStudioCreateProjectArgs(
                    RootPath: encAllRoot,
                    ProjectName: "EncAllProj",
                    DeploymentModel: "Project",
                    TargetServerVersion: "SQLServer2022",
                    ProtectionLevel: "EncryptAllWithPassword",
                    CleanGitMode: true,
                    Password: encAllPassword), json),
                json,
                CancellationToken.None);
            var encAllDir = Path.GetDirectoryName(createdEncAll.ProjectPath)!;

            var lockedSession = ((SsisStudioProjectResult)await dispatcher.DispatchAsync(
                "ssisStudio.openProject",
                JsonSerializer.SerializeToElement(new SsisStudioOpenProjectArgs(
                    encAllRoot, createdEncAll.ProjectPath, createdEncAll.ProjectGuid), json),
                json,
                CancellationToken.None)).SolutionSessionId;

            var encAllLockedRejected = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.createPackage",
                    JsonSerializer.SerializeToElement(new SsisStudioCreatePackageArgs(
                        lockedSession, encAllRoot, createdEncAll.ProjectPath, createdEncAll.ProjectGuid, "ShouldFail"), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == "SSIS_LOCKED_PROJECT")
            {
                encAllLockedRejected = true;
            }
            check(encAllLockedRejected, "#9: EncryptAllWithPassword project rejects createPackage while locked");

            _ = (SsisStudioProjectResult)await dispatcher.DispatchAsync(
                "ssisStudio.unlockProject",
                JsonSerializer.SerializeToElement(new SsisStudioUnlockProjectArgs(
                    lockedSession, encAllRoot, createdEncAll.ProjectPath, createdEncAll.ProjectGuid, encAllPassword), json),
                json,
                CancellationToken.None);

            var encAllCreated = (SsisStudioPackageMutationResult)await dispatcher.DispatchAsync(
                "ssisStudio.createPackage",
                JsonSerializer.SerializeToElement(new SsisStudioCreatePackageArgs(
                    lockedSession, encAllRoot, createdEncAll.ProjectPath, createdEncAll.ProjectGuid, "EncAllLoad", CleanGitMode: true), json),
                json,
                CancellationToken.None);
            var encAllRenamed = (SsisStudioPackageMutationResult)await dispatcher.DispatchAsync(
                "ssisStudio.renamePackage",
                JsonSerializer.SerializeToElement(new SsisStudioRenamePackageArgs(
                    lockedSession, encAllRoot, createdEncAll.ProjectPath, createdEncAll.ProjectGuid, encAllCreated.RelativePath, "EncAllRenamed"), json),
                json,
                CancellationToken.None);
            var encAllDup = (SsisStudioPackageMutationResult)await dispatcher.DispatchAsync(
                "ssisStudio.duplicatePackage",
                JsonSerializer.SerializeToElement(new SsisStudioDuplicatePackageArgs(
                    lockedSession, encAllRoot, createdEncAll.ProjectPath, createdEncAll.ProjectGuid, encAllRenamed.RelativePath), json),
                json,
                CancellationToken.None);
            var decryptedRenamedXml = SsisPasswordCryptoProvider.Instance.DecryptPackageXml(
                File.ReadAllText(Path.Combine(encAllDir, encAllRenamed.RelativePath)), encAllPassword.AsSpan());
            var decryptedDupXml = SsisPasswordCryptoProvider.Instance.DecryptPackageXml(
                File.ReadAllText(Path.Combine(encAllDir, encAllDup.RelativePath)), encAllPassword.AsSpan());
            check(DtsxSerializer.Parse(decryptedRenamedXml).ObjectName == "EncAllRenamed"
                  && DtsxSerializer.Parse(decryptedDupXml).ObjectName == "EncAllRenamed_Copy",
                "#9: EncryptAllWithPassword create/rename/duplicate round-trips cleanly without corruption");

            // Format 8 inline Salt+IV encrypted package rename & duplicate without double-encryption
            const string sensPassword = "SensSecret!99";
            var sensRoot = Path.Combine(tempDir, "enc-sens");
            Directory.CreateDirectory(sensRoot);
            var createdSens = (SsisStudioCreateProjectResult)await dispatcher.DispatchAsync(
                "ssisStudio.createProject",
                JsonSerializer.SerializeToElement(new SsisStudioCreateProjectArgs(
                    RootPath: sensRoot,
                    ProjectName: "SensInlineProj",
                    DeploymentModel: "Project",
                    TargetServerVersion: "SQLServer2022",
                    ProtectionLevel: "EncryptSensitiveWithPassword",
                    CleanGitMode: true,
                    Password: sensPassword), json),
                json,
                CancellationToken.None);
            var sensDir = Path.GetDirectoryName(createdSens.ProjectPath)!;
            var sensPkg = new DtsxPackage
            {
                ObjectName = "InlineSecretPkg",
                DtsId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}",
                ProtectionLevel = SsisProtectionLevel.EncryptSensitiveWithPassword,
                PackageFormatVersion = 8,
            };
            sensPkg.PackageParameters.Add(new DtsxPackageParameter
            {
                ObjectName = "ApiSecret",
                DtsId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}",
                DataType = 8,
                Sensitive = true,
                Value = "TOP_SECRET_INLINE_VALUE",
            });
            var sensPlainXml = DtsxSerializer.Write(sensPkg, DtsxSaveMode.CleanGit);
            var sensEncryptedXml = SsisPasswordCryptoProvider.Instance.EncryptPackageXml(
                sensPlainXml, sensPassword.AsSpan(), SsisProtectionLevel.EncryptSensitiveWithPassword);
            check(sensEncryptedXml.Contains("Salt=\"", StringComparison.Ordinal) && !sensEncryptedXml.Contains("Encrypted=\"1\"", StringComparison.Ordinal),
                "#9: EncryptSensitiveWithPassword emits Format 8 inline Salt+IV ciphertext");
            var sensPkgPath = Path.Combine(sensDir, "InlineSecretPkg.dtsx");
            File.WriteAllText(sensPkgPath, sensEncryptedXml);
            _ = (SsisStudioPackageMutationResult)await dispatcher.DispatchAsync(
                "ssisStudio.addExistingPackage",
                JsonSerializer.SerializeToElement(new SsisStudioAddExistingPackageArgs(
                    createdSens.SolutionSessionId, sensRoot, createdSens.ProjectPath, createdSens.ProjectGuid, sensPkgPath), json),
                json,
                CancellationToken.None);
            var sensRenamed = (SsisStudioPackageMutationResult)await dispatcher.DispatchAsync(
                "ssisStudio.renamePackage",
                JsonSerializer.SerializeToElement(new SsisStudioRenamePackageArgs(
                    createdSens.SolutionSessionId, sensRoot, createdSens.ProjectPath, createdSens.ProjectGuid, "InlineSecretPkg.dtsx", "InlineRenamed"), json),
                json,
                CancellationToken.None);
            var sensDecrypted = SsisPasswordCryptoProvider.Instance.DecryptPackageXml(
                File.ReadAllText(Path.Combine(sensDir, sensRenamed.RelativePath)), sensPassword.AsSpan());
            var sensParsed = DtsxSerializer.Parse(sensDecrypted);
            check(sensParsed.ObjectName == "InlineRenamed"
                  && sensParsed.PackageParameters.Single(p => p.ObjectName == "ApiSecret").Value == "TOP_SECRET_INLINE_VALUE",
                "#9: Format 8 inline Salt+IV package rename decrypts and re-encrypts cleanly without double-encryption");

            // DPAPI UserKey fail-closed with SSIS_UNSUPPORTED_PROTECTION_LEVEL (not SSIS_LOCKED_PROJECT)
            var dpapiPkgPath = Path.Combine(Path.GetDirectoryName(projPath)!, "DpapiPkg.dtsx");
            File.WriteAllText(dpapiPkgPath,
                """
                <?xml version="1.0"?>
                <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ExecutableType="Microsoft.Package" DTS:ObjectName="DpapiPkg" DTS:ProtectionLevel="1">
                  <DTS:Property DTS:Name="SensitiveProp" DTS:Sensitive="1"><EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#"><CipherData><CipherValue>AAAA</CipherValue></CipherData></EncryptedData></DTS:Property>
                </DTS:Executable>
                """);
            var projModelForDpapi = SsisProjectSerializer.LoadFile(slnRoot, projPath);
            projModelForDpapi.Packages.Add(new SsisProjectPackageEntry { Name = "DpapiPkg.dtsx", RelativePath = "DpapiPkg.dtsx", EntryPoint = false });
            File.WriteAllText(projPath, SsisProjectSerializer.Write(projModelForDpapi));
            var dpapiFailedClosed = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.renamePackage",
                    JsonSerializer.SerializeToElement(new SsisStudioRenamePackageArgs(
                        openedSln.SolutionSessionId, slnRoot, projPath, projKey, "DpapiPkg.dtsx", "DpapiRenamed"), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == SsisCryptoErrorCodes.UnsupportedProtectionLevel)
            {
                dpapiFailedClosed = true;
            }
            check(dpapiFailedClosed, "#9: DPAPI UserKey .dtsx fails closed with SSIS_UNSUPPORTED_PROTECTION_LEVEL");

            var dpapiProjRoot = Path.Combine(tempDir, "dpapi-proj");
            Directory.CreateDirectory(dpapiProjRoot);
            var dpapiDtproj = Path.Combine(dpapiProjRoot, "UserKeyProj.dtproj");
            File.WriteAllText(dpapiDtproj, SsisProjectSerializer.Write(new SsisProject
            {
                Name = "UserKeyProj",
                ProjectGuid = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}",
                ProtectionLevel = SsisProtectionLevel.EncryptSensitiveWithUserKey,
            }));
            var dpapiProjFailedClosed = false;
            try
            {
                await dispatcher.DispatchAsync(
                    "ssisStudio.createPackage",
                    JsonSerializer.SerializeToElement(new SsisStudioCreatePackageArgs(
                        openedSln.SolutionSessionId, dpapiProjRoot, dpapiDtproj, "dpapi-key", "ShouldFail"), json),
                    json,
                    CancellationToken.None);
            }
            catch (RequestException ex) when (ex.Code == SsisCryptoErrorCodes.UnsupportedProtectionLevel)
            {
                dpapiProjFailedClosed = true;
            }
            check(dpapiProjFailedClosed, "#9: DPAPI UserKey .dtproj fails closed with SSIS_UNSUPPORTED_PROTECTION_LEVEL");

            // Duplicating a 120-char package twice slices prefix BEFORE appending _Copy/_Copy2
            var maxLenBase = new string('A', 120);
            var maxLenCreated = (SsisStudioPackageMutationResult)await dispatcher.DispatchAsync(
                "ssisStudio.createPackage",
                JsonSerializer.SerializeToElement(new SsisStudioCreatePackageArgs(
                    openedSln.SolutionSessionId, slnRoot, projPath, projKey, maxLenBase, CleanGitMode: true), json),
                json,
                CancellationToken.None);
            var maxLenDup1 = (SsisStudioPackageMutationResult)await dispatcher.DispatchAsync(
                "ssisStudio.duplicatePackage",
                JsonSerializer.SerializeToElement(new SsisStudioDuplicatePackageArgs(
                    openedSln.SolutionSessionId, slnRoot, projPath, projKey, maxLenCreated.RelativePath), json),
                json,
                CancellationToken.None);
            var maxLenDup2 = (SsisStudioPackageMutationResult)await dispatcher.DispatchAsync(
                "ssisStudio.duplicatePackage",
                JsonSerializer.SerializeToElement(new SsisStudioDuplicatePackageArgs(
                    openedSln.SolutionSessionId, slnRoot, projPath, projKey, maxLenCreated.RelativePath), json),
                json,
                CancellationToken.None);
            check(maxLenDup1.Name.EndsWith("_Copy.dtsx", StringComparison.Ordinal)
                  && maxLenDup2.Name.EndsWith("_Copy2.dtsx", StringComparison.Ordinal)
                  && Path.GetFileNameWithoutExtension(maxLenDup1.Name).Length == 120
                  && Path.GetFileNameWithoutExtension(maxLenDup2.Name).Length == 120
                  && maxLenDup1.Name != maxLenDup2.Name,
                "#9: duplicatePackage handles 120-char package names across multiple copies without truncation collision");

            // Large-package simulation over the real Protocol v2 MessagePack wire:
            // > 2,500 XML lines (> 550 KB), 20 nested container levels (deep JSON/XML), > 1,024-byte refId layout/annotation keys,
            // > 260-byte XML attribute keys/values, and a Data Flow inside the deepest container with long lineage refIds.
            await CheckLargePackageWireRoundTrip(dispatcher, tempDir, check);
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
            try { Directory.Delete(externalDir, recursive: true); } catch { }
        }
    }

    private static async Task CheckLargePackageWireRoundTrip(
        SsisStudioDispatcher dispatcher,
        string tempDir,
        Action<bool, string> check)
    {
        var wireJson = new JsonSerializerOptions(JsonSerializerDefaults.Web)
        {
            DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull,
            UnmappedMemberHandling = System.Text.Json.Serialization.JsonUnmappedMemberHandling.Disallow,
            MaxDepth = JsonBridge.MaxDepth,
        };

        var largeRoot = Path.Combine(tempDir, "large-pkg-sim");
        Directory.CreateDirectory(largeRoot);
        var largePath = Path.Combine(largeRoot, "EnterpriseMegaEtl.dtsx");

        const int nestDepth = 20;
        var longAttrKey = "CustomLongProperty_" + new string('X', 260);
        var longAttrVal = "PropertyValue_" + new string('V', 360);

        // Build 20 nested Sequence containers, each with sibling Execute SQL tasks & padding variables/expressions
        // so the resulting .dtsx exceeds 2,500 lines and 550 KB while producing > 1,024-byte refId layout & annotation parentId keys.
        var xml = new System.Text.StringBuilder(700_000);
        var layoutNodes = new System.Text.StringBuilder(64_000);
        xml.AppendLine("<?xml version=\"1.0\"?>");
        xml.AppendLine("<DTS:Executable xmlns:DTS=\"www.microsoft.com/SqlServer/Dts\" DTS:refId=\"Package\" DTS:CreationName=\"Microsoft.Package\" DTS:DTSID=\"{11111111-1111-1111-1111-111111111111}\" DTS:ExecutableType=\"Microsoft.Package\" DTS:ObjectName=\"EnterpriseMegaEtl\" DTS:ProtectionLevel=\"0\">");
        xml.AppendLine("  <DTS:Variables>");
        for (var v = 0; v < 200; v++)
        {
            xml.AppendLine($"    <DTS:Variable DTS:CreationName=\"\" DTS:DTSID=\"{{{Guid.NewGuid().ToString("D").ToUpperInvariant()}}}\" DTS:Namespace=\"User\" DTS:ObjectName=\"LargePackageVar_{v:D3}\">");
            xml.AppendLine($"      <DTS:VariableValue DTS:DataType=\"8\">DefaultPayloadValue_{v:D3}_{new string('P', 120)}</DTS:VariableValue>");
            xml.AppendLine("    </DTS:Variable>");
        }
        xml.AppendLine("  </DTS:Variables>");

        var currentRefId = "Package";
        string deepestDataFlowId = "";
        string deepestDataFlowRefId = "";
        string deepestLineageRefId = "";
        for (var level = 1; level <= nestDepth; level++)
        {
            var seqName = $"SequenceContainer_Level{level:D2}_WarehouseStagingPipeline";
            currentRefId = $"{currentRefId}\\{seqName}";
            var seqId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}";
            xml.AppendLine("  <DTS:Executables>");
            xml.AppendLine($"    <DTS:Executable DTS:refId=\"{currentRefId}\" DTS:CreationName=\"STOCK:SEQUENCE\" DTS:DTSID=\"{seqId}\" DTS:ExecutableType=\"STOCK:SEQUENCE\" DTS:ObjectName=\"{seqName}\" {longAttrKey}=\"{longAttrVal}\">");
            xml.AppendLine($"      <DTS:PropertyExpression DTS:Name=\"Description\">\"Level {level} \" + @[User::LargePackageVar_000]</DTS:PropertyExpression>");
            layoutNodes.AppendLine($"        <ContainerLayout HeaderHeight=\"43\" IsExpanded=\"True\" PanelSize=\"240,120\" Size=\"240,163\" Id=\"{currentRefId}\" TopLeft=\"{level * 20},{level * 15}\" />");

            // Add 12 sibling tasks at each level (240 tasks total) with multi-line SQL payloads -> > 2,500 lines & > 550 KB.
            for (var t = 0; t < 12; t++)
            {
                var taskName = $"ExecuteSql_L{level:D2}_Step{t:D2}";
                var taskRefId = $"{currentRefId}\\{taskName}";
                var taskId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}";
                layoutNodes.AppendLine($"        <NodeLayout Size=\"180,42\" Id=\"{taskRefId}\" TopLeft=\"{t * 200},{level * 60}\" />");
                xml.AppendLine("      <DTS:Executables>");
                xml.AppendLine($"        <DTS:Executable DTS:refId=\"{taskRefId}\" DTS:CreationName=\"Microsoft.ExecuteSQLTask\" DTS:DTSID=\"{taskId}\" DTS:ExecutableType=\"Microsoft.ExecuteSQLTask\" DTS:ObjectName=\"{taskName}\" {longAttrKey}=\"{longAttrVal}\">");
                xml.AppendLine("          <DTS:ObjectData>");
                xml.AppendLine($"            <SQLTask:SqlTaskData xmlns:SQLTask=\"www.microsoft.com/sqlserver/dts/tasks/sqltask\" SQLTask:SqlStatementSource=\"SELECT {level} AS LevelNum, {t} AS StepNum, '{new string('Q', 1200)}' AS PaddingPayload\" />");
                xml.AppendLine("          </DTS:ObjectData>");
                xml.AppendLine("        </DTS:Executable>");
                xml.AppendLine("      </DTS:Executables>");
            }

            if (level == nestDepth)
            {
                deepestDataFlowId = "{" + Guid.NewGuid().ToString("D").ToUpperInvariant() + "}";
                deepestDataFlowRefId = $"{currentRefId}\\DataFlow_DeepestStage_LoadFactSales";
                deepestLineageRefId = $"{deepestDataFlowRefId}\\OLE DB Source.Outputs[OLE DB Source Output].Columns[CustomerAccountIdentifier]";
                layoutNodes.AppendLine($"        <NodeLayout Size=\"200,42\" Id=\"{deepestDataFlowRefId}\" TopLeft=\"100,100\" />");
                xml.AppendLine("      <DTS:Executables>");
                xml.AppendLine($"        <DTS:Executable DTS:refId=\"{deepestDataFlowRefId}\" DTS:CreationName=\"Microsoft.Pipeline\" DTS:DTSID=\"{deepestDataFlowId}\" DTS:ExecutableType=\"Microsoft.Pipeline\" DTS:ObjectName=\"DataFlow_DeepestStage_LoadFactSales\">");
                xml.AppendLine("          <DTS:ObjectData>");
                xml.AppendLine("            <pipeline version=\"1\">");
                xml.AppendLine("              <components>");
                xml.AppendLine($"                <component refId=\"{deepestDataFlowRefId}\\OLE DB Source\" componentClassID=\"Microsoft.OLEDBSource\" name=\"OLE DB Source\">");
                xml.AppendLine("                  <outputs>");
                xml.AppendLine($"                    <output refId=\"{deepestDataFlowRefId}\\OLE DB Source.Outputs[OLE DB Source Output]\" name=\"OLE DB Source Output\">");
                xml.AppendLine("                      <outputColumns>");
                xml.AppendLine($"                        <outputColumn refId=\"{deepestLineageRefId}\" dataType=\"wstr\" length=\"128\" lineageId=\"{deepestLineageRefId}\" name=\"CustomerAccountIdentifier\" />");
                xml.AppendLine("                      </outputColumns>");
                xml.AppendLine("                    </output>");
                xml.AppendLine("                  </outputs>");
                xml.AppendLine("                </component>");
                xml.AppendLine("              </components>");
                xml.AppendLine("            </pipeline>");
                xml.AppendLine("          </DTS:ObjectData>");
                xml.AppendLine("        </DTS:Executable>");
                xml.AppendLine("      </DTS:Executables>");
            }
        }
        for (var level = 1; level <= nestDepth; level++)
        {
            xml.AppendLine("    </DTS:Executable>");
            xml.AppendLine("  </DTS:Executables>");
        }
        xml.AppendLine("  <DTS:DesignTimeProperties><![CDATA[<?xml version=\"1.0\"?>");
        xml.AppendLine("<Objects Version=\"8\">");
        xml.AppendLine("  <Package>");
        xml.AppendLine("    <LayoutInfo>");
        xml.AppendLine("      <GraphLayout xmlns=\"clr-namespace:Microsoft.SqlServer.IntegrationServices.Designer.Model.Serialization;assembly=Microsoft.SqlServer.IntegrationServices.Graph\">");
        xml.Append(layoutNodes);
        xml.AppendLine($"        <AnnotationLayout Text=\"Deep container note\" ParentId=\"{currentRefId}\" Size=\"200,48\" Id=\"ann-deep-01\" TopLeft=\"12,12\" />");
        xml.AppendLine("      </GraphLayout>");
        xml.AppendLine("    </LayoutInfo>");
        xml.AppendLine("  </Package>");
        xml.AppendLine($"  <TaskHost design-time-name=\"{deepestDataFlowRefId}\">");
        xml.AppendLine("    <LayoutInfo>");
        xml.AppendLine("      <GraphLayout xmlns=\"clr-namespace:Microsoft.SqlServer.IntegrationServices.Designer.Model.Serialization;assembly=Microsoft.SqlServer.IntegrationServices.Graph\">");
        xml.AppendLine($"        <NodeLayout Size=\"160,42\" Id=\"{deepestDataFlowRefId}\\OLE DB Source\" TopLeft=\"40,40\" />");
        xml.AppendLine("      </GraphLayout>");
        xml.AppendLine("    </LayoutInfo>");
        xml.AppendLine("  </TaskHost>");
        xml.AppendLine("</Objects>]]></DTS:DesignTimeProperties>");
        xml.AppendLine("</DTS:Executable>");

        var dtsxText = xml.ToString();
        var lineCount = dtsxText.Split('\n').Length;
        File.WriteAllText(largePath, dtsxText);
        check(lineCount >= 2_500 && dtsxText.Length >= 550_000 && currentRefId.Length > 1024 && deepestDataFlowRefId.Length > 1024 && longAttrKey.Length > 250,
            $"large-package simulation fixture is realistic ({lineCount} lines, {dtsxText.Length} chars, deepest refId={deepestDataFlowRefId.Length} chars, attrKey={longAttrKey.Length} chars)");

        // 1. Load package graph and encode/decode across real Protocol v2 MessagePack framing (JsonBridge.EncodeFrame + ParseControl).
        var loadedGraph = (SsisStudioLoadPackageGraphResult)await dispatcher.DispatchAsync(
            "ssisStudio.loadPackageGraph",
            JsonSerializer.SerializeToElement(new SsisStudioLoadPackageGraphArgs(largeRoot, largePath), wireJson),
            wireJson,
            CancellationToken.None);
        var graphFrame = JsonBridge.EncodeFrame(FrameKind.Response, 1001, 0, loadedGraph, wireJson, ProtocolLimits.ResponseBody, out var graphBodyLen, wrapperKey: "result");
        var graphWireOk = graphFrame is not null && graphBodyLen > 0;
        var decodedGraph = graphWireOk ? JsonBridge.ParseControl(graphFrame!.AsSpan(FrameHeader.Size)).GetProperty("result") : default;
        check(graphWireOk
              && decodedGraph.GetProperty("packageName").GetString() == "EnterpriseMegaEtl"
              && decodedGraph.GetProperty("layout").GetProperty("controlFlow").GetProperty("nodes").TryGetProperty(deepestDataFlowRefId, out _)
              && decodedGraph.GetProperty("layout").GetProperty("dataFlows").TryGetProperty(deepestDataFlowRefId, out _),
            "large deeply nested SSIS package (20 levels, >500-byte refId keys, >250-byte XML attributes) loads and round-trips through Protocol v2 JsonBridge without hitting depth/key limits");

        // 2. Load deepest Data Flow (with >500-byte lineageId map key in tracesByLineageId) over real Protocol v2 wire.
        var loadedDf = (SsisStudioLoadDataFlowResult)await dispatcher.DispatchAsync(
            "ssisStudio.loadDataFlow",
            JsonSerializer.SerializeToElement(new SsisStudioLoadDataFlowArgs(largeRoot, largePath, deepestDataFlowId), wireJson),
            wireJson,
            CancellationToken.None);
        var dfFrame = JsonBridge.EncodeFrame(FrameKind.Response, 1002, 0, loadedDf, wireJson, ProtocolLimits.ResponseBody, out _, wrapperKey: "result");
        var decodedDf = dfFrame is not null ? JsonBridge.ParseControl(dfFrame.AsSpan(FrameHeader.Size)).GetProperty("result") : default;
        check(dfFrame is not null
              && decodedDf.GetProperty("tracesByLineageId").TryGetProperty(deepestLineageRefId, out _),
            "Data Flow inside 20-level nested container with >500-byte lineage refId keys round-trips through Protocol v2 JsonBridge");

        // 3. Round-trip savePackageGraph over real Protocol v2 request encoding (JsonBridge.Encode + ParseControl + DispatchAsync).
        var saveArgs = new SsisStudioSavePackageGraphArgs(
            RootPath: largeRoot,
            PackagePath: largePath,
            Executables: loadedGraph.Executables,
            PrecedenceConstraints: loadedGraph.PrecedenceConstraints,
            EventHandlers: loadedGraph.EventHandlers,
            Layout: loadedGraph.Layout,
            CleanGitMode: true);
        var saveBytes = JsonBridge.Encode(saveArgs, wireJson);
        var saveParams = JsonBridge.ParseControl(saveBytes);
        var saved = (SsisStudioSavePackageGraphResult)await dispatcher.DispatchAsync(
            "ssisStudio.savePackageGraph",
            saveParams,
            wireJson,
            CancellationToken.None);
        var reloadedAfterSave = (SsisStudioLoadPackageGraphResult)await dispatcher.DispatchAsync(
            "ssisStudio.loadPackageGraph",
            JsonSerializer.SerializeToElement(new SsisStudioLoadPackageGraphArgs(largeRoot, largePath), wireJson),
            wireJson,
            CancellationToken.None);
        static int CountAllExecutables(IReadOnlyList<SsisStudioExecutableDto> list)
        {
            var total = 0;
            foreach (var e in list) total += 1 + CountAllExecutables(e.Executables);
            return total;
        }
        var totalSavedExecs = CountAllExecutables(reloadedAfterSave.Executables);
        check(saved.Saved && saved.LayoutSaved && saved.ExecutableCount == 1 && totalSavedExecs == nestDepth * 13 + 1
              && reloadedAfterSave.Layout.ControlFlow.Annotations.Any(a => a.ParentId == currentRefId),
            $"large deeply nested SSIS package (incl. >1024-char annotation parentId) saves and reloads cleanly through Protocol v2 wire ({totalSavedExecs} total executables across {nestDepth} levels, {saveBytes.Length} wire bytes)");
    }
}
