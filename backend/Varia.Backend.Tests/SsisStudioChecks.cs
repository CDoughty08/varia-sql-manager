using System.Text.Json;
using Varia.Backend.Protocol;
using Varia.Backend.SsisStudio;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;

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
        await CheckCreateOpenLoadUnloadCloseAsync(check, json);
        await CheckUnlockAndSecretsScrubbingAsync(check, json);
        await CheckRealGoldenEncryptedProjectsAsync(check, json);
        await CheckPathGuardDefenseInDepthAsync(check, json);
        await CheckConnectionsAndTestServiceAsync(check, json);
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
            "ssisStudio.testConnection"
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
            check(openSol.Projects.Count == 2 && openSol.Projects[0].Name == "WarehouseEtl" && openSol.Projects[1].Name == "FinanceEtl", "openSolution lists created projects");

            var openProjArgs = JsonSerializer.SerializeToElement(new SsisStudioOpenProjectArgs(
                RootPath: tempDir, ProjectPath: createResult.ProjectPath, ProjectKey: openSol.Projects[0].ProjectGuid, SolutionSessionId: openSol.SolutionSessionId), json);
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

    private static async Task CheckRealGoldenEncryptedProjectsAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var dir = AppContext.BaseDirectory;
        string? fixtureRoot = null;
        while (dir is not null)
        {
            var candidate = Path.Combine(dir, "tests", "fixtures", "ssis", "encrypted");
            if (Directory.Exists(candidate)) { fixtureRoot = candidate; break; }
            dir = Directory.GetParent(dir)?.FullName;
        }
        if (fixtureRoot is null)
        {
            check(false, "could not locate tests/fixtures/ssis/encrypted");
            return;
        }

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
}
