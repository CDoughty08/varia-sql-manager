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
        await CheckPathGuardDefenseInDepthAsync(check, json);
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
            "ssisStudio.setSecret"
        ];
        using var service = new SqlService();
        foreach (var method in methods)
        {
            check(SqlService.MethodNames.Contains(method), $"MethodNames contains {method}");
            check(service.LaneOf(method) == RequestLane.SsisStudio, $"{method} routes to SsisStudio lane");
        }
        check(SqlService.SensitiveMethods.Contains("ssisStudio.unlockProject"), "unlockProject is Sensitive");
        check(SqlService.SensitiveMethods.Contains("ssisStudio.setSecret"), "setSecret is Sensitive");
        check(!SqlService.SensitiveMethods.Contains("ssisStudio.openProject"), "openProject is not Sensitive");
        check(!SqlService.SensitiveMethods.Contains("ssisStudio.createProject"), "createProject is not Sensitive");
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
            check(File.Exists(Path.Combine(tempDir, ".gitignore")), "createProject writes .gitignore in Clean-Git mode");
            check(createResult.Project.Packages.Count == 1, "createProject scaffolds initial package");
            check(createResult.Project.VariaLayouts.Count == 1, "createProject scaffolds .varia layout sidecar");

            // 2. Open the solution back via openSolution + openProject
            var openSolArgs = JsonSerializer.SerializeToElement(new SsisStudioOpenSolutionArgs(tempDir, createResult.SolutionPath!), json);
            var openSol = (SsisStudioOpenSolutionResult)(await dispatcher.DispatchAsync("ssisStudio.openSolution", openSolArgs, json, CancellationToken.None));
            check(openSol.Name == "SuiteAlpha", "openSolution returns solution name");
            check(openSol.Projects.Count == 1 && openSol.Projects[0].Name == "WarehouseEtl", "openSolution lists created project");

            var openProjArgs = JsonSerializer.SerializeToElement(new SsisStudioOpenProjectArgs(
                RootPath: tempDir, ProjectPath: createResult.ProjectPath, ProjectKey: openSol.Projects[0].ProjectGuid, SolutionSessionId: openSol.SolutionSessionId), json);
            var openedProj = (SsisStudioProjectResult)(await dispatcher.DispatchAsync("ssisStudio.openProject", openProjArgs, json, CancellationToken.None));
            check(!openedProj.Locked && openedProj.Packages.Count == 1, "openProject loads package metadata");

            // 3. Unload + Load project
            var unloadArgs = JsonSerializer.SerializeToElement(new SsisStudioUnloadProjectArgs(openSol.SolutionSessionId, openedProj.ProjectKey), json);
            var unloaded = (SsisStudioUnloadProjectResult)(await dispatcher.DispatchAsync("ssisStudio.unloadProject", unloadArgs, json, CancellationToken.None));
            check(unloaded.Unloaded, "unloadProject returns unloaded: true");

            var loadArgs = JsonSerializer.SerializeToElement(new SsisStudioLoadProjectArgs(
                openSol.SolutionSessionId, tempDir, createResult.ProjectPath, openedProj.ProjectKey), json);
            var reloaded = (SsisStudioProjectResult)(await dispatcher.DispatchAsync("ssisStudio.loadProject", loadArgs, json, CancellationToken.None));
            check(reloaded.Name == "WarehouseEtl" && reloaded.Packages.Count == 1, "loadProject reloads project");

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
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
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
}
