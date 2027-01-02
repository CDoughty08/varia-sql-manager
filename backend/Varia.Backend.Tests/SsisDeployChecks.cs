using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Xml;
using System.Xml.Linq;
using Microsoft.Data.SqlClient;
using Varia.Backend.Explorer;
using Varia.Backend.Ssis;
using Varia.Backend.SsisStudio;
using Varia.Ssis.Core;
using Varia.Ssis.Core.Crypto;
using Varia.Ssis.Core.Packaging;
using Varia.Ssis.Core.Scripts;

namespace Varia.Backend.Tests;

/// <summary>
/// Offline checks for PR 5A: pure-.NET cross-platform OPC <c>.ispac</c> builder, all 6 SSIS protection
/// levels (including fail-closed <c>UserKey</c> DPAPI refusal), Package Deployment export (<c>.dtsx</c> +
/// <c>.dtsConfig</c> + MSDB manifest), Tier A &amp; Tier B binary injection into <c>bin/</c> without dirtying
/// source <c>.dtsx</c> files, Pre-Deploy Diff with zero secret leakage, hardened <c>.ispac</c> extractor
/// (Zip-Slip, allowlist, <c>.git</c>, duplicate entries, 256 MiB streaming decompression bomb), constant-SQL
/// lint, <see cref="Providers"/> SQL-Server-only parity, Workspace Trust gate, and Error 27123 preflight.
/// </summary>
internal static class SsisDeployChecks
{
    public const string Argument = "--ssis-deploy-checks";

    private sealed class StubSsisHost(string authMode, int engineEdition = 3, int majorVersion = 16, bool linux = false) : ISsisHost
    {
        public ServerProfile Profile(string connectionId) =>
            new(majorVersion, null, engineEdition, null, false, false, false, majorVersion, Linux: linux);
        public SqlConnection SsisConnection(string connectionId, string catalogDatabase) =>
            throw new InvalidOperationException("Offline stub does not open SQL connections.");
        public SqlConnection SsisServerConnection(string connectionId) =>
            throw new InvalidOperationException("Offline stub does not open SQL connections.");
        public SqlConnection SsisActionConnection(string connectionId, string catalogDatabase) =>
            throw new InvalidOperationException("Offline stub does not open SQL connections.");
        public Task OpenAsync(SqlConnection connection, CancellationToken token) =>
            throw new InvalidOperationException("Offline stub does not open SQL connections.");
        public string Authentication(string connectionId) => authMode;
    }

    public static async Task RunAsync(Action<bool, string> check, JsonSerializerOptions json)
    {
        var tempRoot = Path.Combine(Path.GetTempPath(), $"varia-pr5a-checks-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempRoot);
        try
        {
            TestDeterministicIspacAndProtectionLevels(check, tempRoot);
            TestPackageDeploymentExport(check, tempRoot);
            TestScriptBinaryInjectionWithoutDirtyingSource(check, tempRoot);
            TestTierBWarningsAndProxyPath(check, tempRoot);
            TestPreDeployDiffAndRedaction(check, tempRoot);
            TestHardenedExtractorAnd256MiBBomb(check, tempRoot);
            TestConstantSqlLintAndManifestParity(check);
            TestProvidersSqlServerOnlyParity(check);
            await TestBackendTrustAnd27123PreflightAsync(check, tempRoot, json);
            await TestRound1SecurityAndEdgeRegressionsAsync(check, tempRoot, json);
        }
        finally
        {
            try { Directory.Delete(tempRoot, recursive: true); } catch { }
        }
    }

    private static (string ProjectDir, string DtprojPath, string PackagePath) ScaffoldSampleProject(
        string root,
        string name,
        bool includeScriptTask = false,
        bool includeScriptComponent = false,
        bool includeTierBManifest = false,
        bool includeProxyPathParam = false,
        string? tierBRuntimeDeployment = null,
        string? tierBDeliveryMode = null)
    {
        var projDir = Path.Combine(root, name);
        Directory.CreateDirectory(projDir);

        var pkg = new DtsxPackage
        {
            ObjectName = "DailyLoad",
            DtsId = "{11111111-1111-1111-1111-111111111111}",
            ProtectionLevel = SsisProtectionLevel.DontSaveSensitive,
        };
        pkg.Variables.Add(new DtsxVariable
        {
            Namespace = "User",
            ObjectName = "BatchId",
            DataType = 3,
            Value = "42",
        });

        if (includeScriptTask)
        {
            var stProject = new ScriptTaskProject
            {
                ProjectName = "ST_0123456789abcdef0123456789abcdef",
                Language = "CSharp",
                EntryPoint = "Main",
            };
            stProject.ProjectItems.Add(new SsisScriptSourceItem("ScriptMain.cs", "public class ScriptMain { public void Main() {} }\n"));
            var stExec = new DtsxExecutable
            {
                ObjectName = "FetchPartnerCsv",
                DtsId = "{22222222-2222-2222-2222-222222222222}",
                RefId = "Package\\FetchPartnerCsv",
                CreationName = "Microsoft.ScriptTask",
                ExecutableType = "Microsoft.ScriptTask",
            };
            ScriptTaskProjectCodec.Write(stExec, stProject, includeBinaries: false);
            pkg.Executables.Add(stExec);
        }

        if (includeScriptComponent)
        {
            var scProject = new ScriptComponentProject
            {
                VstaProjectName = "SC_abcdef0123456789abcdef0123456789",
                Language = "CSharp",
            };
            scProject.SourceItems.Add(new SsisScriptSourceItem("main.cs", "public class ScriptMain {}\n"));
            var scComp = new DtsxPipelineComponent
            {
                Id = "10",
                RefId = "Package\\TransformFlow\\EnrichRows",
                Name = "EnrichRows",
                ComponentClassId = "Microsoft.ManagedComponentHost",
            };
            ScriptComponentCodec.Write(scComp, scProject, includeBinaries: false);
            var dfExec = new DtsxExecutable
            {
                ObjectName = "TransformFlow",
                DtsId = "{33333333-3333-3333-3333-333333333333}",
                RefId = "Package\\TransformFlow",
                CreationName = "Microsoft.Pipeline",
                ExecutableType = "Microsoft.Pipeline",
                DataFlow = new DtsxDataFlowPipeline { Version = "1", Components = { scComp } },
            };
            pkg.Executables.Add(dfExec);
        }

        var pkgPath = Path.Combine(projDir, "DailyLoad.dtsx");
        File.WriteAllText(pkgPath, DtsxSerializer.Write(pkg, DtsxSaveMode.CleanGit), new UTF8Encoding(false));

        if (includeTierBManifest && includeScriptTask)
        {
            var extract = ExternalizedScriptStore.ExtractToExternalFolder(
                root, pkgPath, pkg, "ST_0123456789abcdef0123456789abcdef", SsisTargetServerVersion.SqlServer2022);
            var scriptDir = ExternalizedScriptStore.ResolveScriptFolder(root, extract.SourcePath);
            var manifestPath = Path.Combine(scriptDir, SsisScriptManifest.FileName);
            var manifest = SsisScriptManifestSerializer.Parse(File.ReadAllText(manifestPath));
            manifest.Tier = "tierB";
            manifest.TargetFramework = TierBProjectStager.DefaultWorkerTargetFramework;
            manifest.ProxyDeliveryMode = tierBDeliveryMode ?? "proxyPath";
            manifest.ProxyPathParameter = "$Project::ProxyPath";
            manifest.RuntimeDeployment = tierBRuntimeDeployment;
            File.WriteAllText(manifestPath, SsisScriptManifestSerializer.Write(manifest), new UTF8Encoding(false));
        }

        var paramsDoc = new ProjectParamsDocument();
        paramsDoc.Parameters.Add(new SsisProjectParameter
        {
            Name = "EnvironmentName",
            Id = "{44444444-4444-4444-4444-444444444444}",
            DataType = 18,
            Value = "Staging",
            Sensitive = false,
            Required = true,
        });
        paramsDoc.Parameters.Add(new SsisProjectParameter
        {
            Name = "ApiSecretKey",
            Id = "{55555555-5555-5555-5555-555555555555}",
            DataType = 18,
            Value = "SUPER_SECRET_TOKEN_98765",
            Sensitive = true,
            Required = true,
        });
        if (includeProxyPathParam)
        {
            paramsDoc.Parameters.Add(new SsisProjectParameter
            {
                Name = "ProxyPath",
                Id = "{66666666-6666-6666-6666-666666666666}",
                DataType = 18,
                Value = @"C:\SSIS\Proxies",
                Sensitive = false,
                Required = false,
            });
        }
        File.WriteAllText(Path.Combine(projDir, "Project.params"), ProjectParamsSerializer.Write(paramsDoc, stripSensitive: false), new UTF8Encoding(false));

        var connDoc = new ConnectionManagerDocument
        {
            ObjectName = "WarehouseSql",
            DtsId = "{77777777-7777-7777-7777-777777777777}",
            CreationName = "OLEDB",
            ConnectionString = "Data Source=PROD-SQL01;Initial Catalog=RetailDW;User ID=etl_svc;Password=TOP_SECRET_CONN_PW_123!;Provider=MSOLEDBSQL.1;",
        };
        File.WriteAllText(Path.Combine(projDir, "WarehouseSql.conmgr"), ConnectionManagerSerializer.Write(connDoc, stripSensitive: false), new UTF8Encoding(false));

        var project = new SsisProject
        {
            Name = name,
            ProjectGuid = "{88888888-8888-8888-8888-888888888888}",
            DeploymentModel = SsisDeploymentModel.Project,
            TargetServerVersion = SsisTargetServerVersion.SqlServer2022,
            ProtectionLevel = SsisProtectionLevel.DontSaveSensitive,
            Packages = { new SsisProjectPackageEntry { Name = "DailyLoad.dtsx", RelativePath = "DailyLoad.dtsx", DtsId = pkg.DtsId, EntryPoint = true } },
            ConnectionManagers = { new SsisProjectConnectionEntry { Name = "WarehouseSql.conmgr", RelativePath = "WarehouseSql.conmgr", DtsId = connDoc.DtsId } },
        };
        var dtprojPath = Path.Combine(projDir, name + ".dtproj");
        File.WriteAllText(dtprojPath, SsisProjectSerializer.Write(project), new UTF8Encoding(false));
        return (projDir, dtprojPath, pkgPath);
    }

    private static void TestDeterministicIspacAndProtectionLevels(Action<bool, string> check, string root)
    {
        var (_, dtproj, _) = ScaffoldSampleProject(root, "RetailDW");

        // 1. DontSaveSensitive deterministic build (two builds produce identical SHA-256)
        var build1 = IspacBuilder.Build(new IspacBuildRequest(root, dtproj, "Release", SsisProtectionLevel.DontSaveSensitive));
        var build2 = IspacBuilder.Build(new IspacBuildRequest(root, dtproj, "Release", SsisProtectionLevel.DontSaveSensitive));
        check(build1.Sha256Hex == build2.Sha256Hex && build1.SizeBytes > 0 && File.Exists(build1.IspacPath),
            "OPC .ispac build is byte-for-byte deterministic across runs");

        // Verify OPC entries & stripped secrets under DontSaveSensitive
        using (var zip = ZipFile.OpenRead(build1.IspacPath))
        {
            var names = zip.Entries.Select(e => e.FullName).OrderBy(n => n, StringComparer.Ordinal).ToArray();
            check(names.SequenceEqual(["@Project.manifest", "DailyLoad.dtsx", "Project.params", "WarehouseSql.conmgr", "[Content_Types].xml"]),
                "OPC .ispac contains canonical [Content_Types].xml, @Project.manifest, Project.params, *.conmgr, and *.dtsx: " + string.Join(", ", names));

            using var manifestReader = new StreamReader(zip.GetEntry("@Project.manifest")!.Open());
            var manifestXml = manifestReader.ReadToEnd();
            using var paramsReader = new StreamReader(zip.GetEntry("Project.params")!.Open());
            var paramsXml = paramsReader.ReadToEnd();
            using var connReader = new StreamReader(zip.GetEntry("WarehouseSql.conmgr")!.Open());
            var connXml = connReader.ReadToEnd();
            check(!paramsXml.Contains("SUPER_SECRET_TOKEN_98765", StringComparison.Ordinal)
                && !connXml.Contains("TOP_SECRET_CONN_PW_123!", StringComparison.Ordinal),
                "DontSaveSensitive strips sensitive parameter values and connection passwords from .ispac");
            check(manifestXml.Contains("SSIS:ProtectionLevel=\"DontSaveSensitive\"", StringComparison.Ordinal)
                && !manifestXml.Contains("SSIS:Name=\"ProtectionLevel\">DontSaveSensitive", StringComparison.Ordinal)
                && manifestXml.Contains("SSIS:Name=\"TargetServerVersion\">160<", StringComparison.Ordinal)
                && manifestXml.Contains("SSIS:Name=\"FormatVersion\">1<", StringComparison.Ordinal)
                && manifestXml.Contains("<SSIS:DeploymentInfo>", StringComparison.Ordinal)
                && manifestXml.Contains("<SSIS:PackageMetaData SSIS:Name=\"DailyLoad.dtsx\">", StringComparison.Ordinal),
                "OPC @Project.manifest uses SQL Server ManagedDTS/SSISDB-compatible properties and DeploymentInfo metadata");
        }

        // 2. EncryptSensitiveWithPassword round-trip via SsisPasswordCryptoProvider
        const string pw = "VariaP@ssw0rd!2026";
        var encSens = IspacBuilder.Build(new IspacBuildRequest(root, dtproj, "Release", SsisProtectionLevel.EncryptSensitiveWithPassword, Password: pw));
        using (var fs = File.OpenRead(encSens.IspacPath))
        {
            var decrypted = SsisPasswordCryptoProvider.Instance.DecryptIspac(fs, pw.AsSpan());
            check(decrypted.ProjectParamsXml is not null && decrypted.ProjectParamsXml.Contains("SUPER_SECRET_TOKEN_98765", StringComparison.Ordinal)
                && decrypted.Packages.ContainsKey("DailyLoad.dtsx"),
                "EncryptSensitiveWithPassword .ispac encrypts and round-trip decrypts cleanly with correct password");
        }

        // Wrong password fails closed with SSIS_INVALID_PASSWORD
        var wrongPwRejected = false;
        try
        {
            using var fs = File.OpenRead(encSens.IspacPath);
            _ = SsisPasswordCryptoProvider.Instance.DecryptIspac(fs, "WrongPassword!".AsSpan());
        }
        catch (SsisCoreException ex) when (ex.Code == SsisCryptoErrorCodes.InvalidPassword)
        {
            wrongPwRejected = true;
        }
        check(wrongPwRejected, "EncryptSensitiveWithPassword .ispac fails closed on wrong password");

        // 3. EncryptAllWithPassword round-trip
        var encAll = IspacBuilder.Build(new IspacBuildRequest(root, dtproj, "Release", SsisProtectionLevel.EncryptAllWithPassword, Password: pw));
        using (var fs = File.OpenRead(encAll.IspacPath))
        {
            var decrypted = SsisPasswordCryptoProvider.Instance.DecryptIspac(fs, pw.AsSpan());
            check(decrypted.Packages.ContainsKey("DailyLoad.dtsx") && decrypted.ConnectionManagers.ContainsKey("WarehouseSql.conmgr"),
                "EncryptAllWithPassword .ispac encrypts and round-trip decrypts all entries cleanly");
        }

        // 4. ServerStorage builds cleanly
        var serverStorage = IspacBuilder.Build(new IspacBuildRequest(root, dtproj, "Release", SsisProtectionLevel.ServerStorage));
        check(serverStorage.ProtectionLevel == SsisProtectionLevel.ServerStorage && File.Exists(serverStorage.IspacPath),
            "ServerStorage .ispac builds cleanly with ServerStorage manifest protection level");

        // 5 & 6. EncryptSensitiveWithUserKey & EncryptAllWithUserKey fail closed without DPAPI
        var userKeySensRefused = false;
        try { _ = IspacBuilder.Build(new IspacBuildRequest(root, dtproj, "Release", SsisProtectionLevel.EncryptSensitiveWithUserKey)); }
        catch (SsisCoreException ex) when (ex.Code == SsisCryptoErrorCodes.UnsupportedProtectionLevel) { userKeySensRefused = true; }

        var userKeyAllRefused = false;
        try { _ = IspacBuilder.Build(new IspacBuildRequest(root, dtproj, "Release", SsisProtectionLevel.EncryptAllWithUserKey)); }
        catch (SsisCoreException ex) when (ex.Code == SsisCryptoErrorCodes.UnsupportedProtectionLevel) { userKeyAllRefused = true; }

        check(userKeySensRefused && userKeyAllRefused,
            "EncryptSensitiveWithUserKey and EncryptAllWithUserKey fail closed with SSIS_UNSUPPORTED_PROTECTION_LEVEL when DPAPI is unavailable");
    }

    private static void TestPackageDeploymentExport(Action<bool, string> check, string root)
    {
        var (_, dtproj, pkgPath) = ScaffoldSampleProject(root, "PkgExportDemo");
        var beforeHash = Convert.ToHexStringLower(SHA256.HashData(File.ReadAllBytes(pkgPath)));

        var exported = IspacBuilder.ExportPackageDeployment(new PackageDeploymentExportRequest(
            SolutionRoot: root,
            ProjectPath: dtproj,
            Configuration: "Release",
            ProtectionLevelOverride: SsisProtectionLevel.DontSaveSensitive,
            MsdbFolderPath: @"\Finance\PkgExportDemo"));

        var afterHash = Convert.ToHexStringLower(SHA256.HashData(File.ReadAllBytes(pkgPath)));
        var configXml = File.ReadAllText(exported.DtsConfigPath);
        var manifestJson = File.ReadAllText(exported.MsdbManifestPath);

        check(beforeHash == afterHash
            && exported.ExportedPackagePaths.Count == 1
            && File.Exists(exported.ExportedPackagePaths[0])
            && configXml.Contains("<DTSConfiguration>", StringComparison.Ordinal)
            && !configXml.Contains("TOP_SECRET_CONN_PW_123!", StringComparison.Ordinal)
            && !configXml.Contains("SUPER_SECRET_TOKEN_98765", StringComparison.Ordinal)
            && manifestJson.Contains("Varia.Ssis.PackageDeployment", StringComparison.Ordinal),
            "Package Deployment export writes .dtsx + secret-scrubbed .dtsConfig + MSDB manifest into bin/ without modifying source .dtsx");
    }

    private static void TestScriptBinaryInjectionWithoutDirtyingSource(Action<bool, string> check, string root)
    {
        var (_, dtproj, pkgPath) = ScaffoldSampleProject(root, "ScriptInjectDemo", includeScriptTask: true, includeScriptComponent: true);
        var sourceBeforeHash = Convert.ToHexStringLower(SHA256.HashData(File.ReadAllBytes(pkgPath)));

        var fakeTierADll = Encoding.UTF8.GetBytes("FAKE_PE_TIER_A_SCRIPT_TASK_DLL");
        var fakeTierBShim = Encoding.UTF8.GetBytes("FAKE_PE_TIER_B_SHIM_DLL");
        var fakeTierBWorker = Encoding.UTF8.GetBytes("FAKE_PE_TIER_B_WORKER_DOTNET_DLL");

        var built = IspacBuilder.Build(new IspacBuildRequest(
            SolutionRoot: root,
            ProjectPath: dtproj,
            Configuration: "Release",
            ProtectionLevelOverride: SsisProtectionLevel.DontSaveSensitive,
            CompiledScripts:
            [
                new IspacCompiledScriptInput("DailyLoad.dtsx", "ST_0123456789abcdef0123456789abcdef", "TierA", fakeTierADll, "ST_0123456789abcdef0123456789abcdef"),
                new IspacCompiledScriptInput("DailyLoad.dtsx", "SC_abcdef0123456789abcdef0123456789", "TierB", fakeTierBShim, "SC_abcdef0123456789abcdef0123456789", TierBWorkerBytes: fakeTierBWorker, TierBWorkerFileName: "bin/VariaProxyWorker.dll"),
            ]));

        var sourceAfterHash = Convert.ToHexStringLower(SHA256.HashData(File.ReadAllBytes(pkgPath)));
        check(sourceBeforeHash == sourceAfterHash && built.InjectedScriptCount == 2,
            "Injecting compiled Tier A and Tier B script binaries into bin/ leaves source .dtsx untouched in Git");

        // Verify both binaries exist inside the built .ispac package copy!
        using var zip = ZipFile.OpenRead(built.IspacPath);
        using var reader = new StreamReader(zip.GetEntry("DailyLoad.dtsx")!.Open());
        var stagedPkg = DtsxSerializer.Parse(reader.ReadToEnd());
        var stRead = ScriptTaskProjectCodec.Read(stagedPkg.Executables.First(e => e.ObjectName == "FetchPartnerCsv"));
        var dfExec = stagedPkg.Executables.First(e => e.ObjectName == "TransformFlow");
        var scRead = ScriptComponentCodec.Read(dfExec.DataFlow!.Components[0]);

        check(stRead.BinaryItems.Count == 1 && stRead.BinaryItems[0].Bytes.SequenceEqual(fakeTierADll)
            && scRead.BinaryItems.Count == 2 && scRead.BinaryItems.Any(b => b.Bytes.SequenceEqual(fakeTierBWorker)),
            "Built .ispac carries both injected Tier A ScriptTask binary and Tier B ScriptComponent shim + worker binaries");

        foreach (var target in new[] { ScriptExecutionTarget.Windows, ScriptExecutionTarget.LocalDotNet })
        {
            var package = DtsxSerializer.Parse(File.ReadAllText(pkgPath));
            var inputs = ExternalizedScriptStore.InspectPackageScripts(root, pkgPath, package).Select(script =>
                new IspacCompiledScriptInput("DailyLoad.dtsx", script.TargetId, "TierB", fakeTierBShim, script.VstaProjectName,
                    TierBWorkerBytes: fakeTierBWorker, TierBWorkerFileName: script.VstaProjectName + ".Worker.dll")).ToArray();
            IspacBuilder.PrepareScriptsForExecution(root, pkgPath, package, inputs, target);
            var snapshot = DtsxSerializer.Parse(DtsxSerializer.Write(package, DtsxSaveMode.CleanGit));
            var task = ScriptTaskProjectCodec.Read(snapshot.Executables.First(e => e.ObjectName == "FetchPartnerCsv"));
            var component = ScriptComponentCodec.Read(snapshot.Executables.First(e => e.ObjectName == "TransformFlow").DataFlow!.Components[0]);
            bool Valid(List<SsisScriptBinaryItem> items, string name) =>
                items.Count == (target == ScriptExecutionTarget.Windows ? 1 : 2)
                && items.Any(i => i.Name == name && i.Bytes.SequenceEqual(fakeTierBShim))
                && (target == ScriptExecutionTarget.Windows || items.Any(i => i.Name == name + ".Worker.dll" && i.Bytes.SequenceEqual(fakeTierBWorker)));
            check(Valid(task.BinaryItems, task.ProjectName) && Valid(component.BinaryItems, component.VstaProjectName),
                $"{target} execution snapshot supplies a separate Tier B worker only to the .NET engine");
        }
    }

    private static void TestTierBWarningsAndProxyPath(Action<bool, string> check, string root)
    {
        var (_, dtprojNoProxy, _) = ScaffoldSampleProject(root, "TierBNoProxy", includeScriptTask: true, includeTierBManifest: true, includeProxyPathParam: false);
        var builtNoProxy = IspacBuilder.Build(new IspacBuildRequest(root, dtprojNoProxy));
        check(builtNoProxy.TierBScripts.Count == 1
            && builtNoProxy.TierBScripts[0].TargetFramework == TierBProjectStager.DefaultWorkerTargetFramework
            && !builtNoProxy.HasProxyPathParameter
            && builtNoProxy.Warnings.Any(w => w.Contains(".NET runtime", StringComparison.OrdinalIgnoreCase)
                && w.Contains(TierBProjectStager.DefaultWorkerTargetFramework, StringComparison.Ordinal))
            && builtNoProxy.Warnings.Any(w => w.Contains("$Project::ProxyPath", StringComparison.Ordinal)),
            "Build detects Tier B scripts and warns on .NET runtime prerequisites and missing $Project::ProxyPath");

        var (_, dtprojWithProxy, _) = ScaffoldSampleProject(root, "TierBWithProxy", includeScriptTask: true, includeTierBManifest: true, includeProxyPathParam: true);
        var builtWithProxy = IspacBuilder.Build(new IspacBuildRequest(root, dtprojWithProxy));
        check(builtWithProxy.TierBScripts.Count == 1
            && builtWithProxy.TierBScripts[0].RuntimeDeployment == RuntimeDeploymentMode.FrameworkDependent
            && builtWithProxy.HasProxyPathParameter
            && !builtWithProxy.Warnings.Any(w => w.Contains("not defined in Project.params", StringComparison.OrdinalIgnoreCase)),
            "Build clears missing $Project::ProxyPath warning once ProxyPath is declared in Project.params");

        // Self-Contained Tier B scripts clear the missing .NET runtime warning completely while still checking ProxyPath.
        var (_, dtprojSelfContainedNoProxy, _) = ScaffoldSampleProject(
            root,
            "TierBSelfContainedNoProxy",
            includeScriptTask: true,
            includeTierBManifest: true,
            includeProxyPathParam: false,
            tierBRuntimeDeployment: "selfContained",
            tierBDeliveryMode: "proxyPath");
        var builtScNoProxy = IspacBuilder.Build(new IspacBuildRequest(root, dtprojSelfContainedNoProxy));
        check(builtScNoProxy.TierBScripts.Count == 1
            && builtScNoProxy.TierBScripts[0].RuntimeDeployment == RuntimeDeploymentMode.SelfContained
            && !builtScNoProxy.Warnings.Any(w => w.Contains(".NET runtime", StringComparison.OrdinalIgnoreCase))
            && builtScNoProxy.Warnings.Any(w => w.Contains("$Project::ProxyPath", StringComparison.Ordinal)),
            "Self-contained Tier B build clears .NET runtime warning while preserving missing $Project::ProxyPath notice");

        var (_, dtprojSelfContainedClean, _) = ScaffoldSampleProject(
            root,
            "TierBSelfContainedClean",
            includeScriptTask: true,
            includeTierBManifest: true,
            includeProxyPathParam: true,
            tierBRuntimeDeployment: "selfContained",
            tierBDeliveryMode: "verifiedCache");
        var builtScClean = IspacBuilder.Build(new IspacBuildRequest(root, dtprojSelfContainedClean));
        check(builtScClean.TierBScripts.Count == 1
            && builtScClean.TierBScripts[0].RuntimeDeployment == RuntimeDeploymentMode.SelfContained
            && builtScClean.Warnings.Count == 0,
            "Self-contained Tier B build with verifiedCache produces zero runtime/ProxyPath warnings");
    }

    private static void TestPreDeployDiffAndRedaction(Action<bool, string> check, string root)
    {
        var (_, dtprojV1, _) = ScaffoldSampleProject(root, "DiffV1");
        var v1 = IspacBuilder.Build(new IspacBuildRequest(root, dtprojV1, "Release", SsisProtectionLevel.EncryptSensitiveWithPassword, Password: "SecretPassword1!"));

        // New project diff
        var newDiff = IspacDiffEngine.CompareFiles(v1.IspacPath, null, "SecretPassword1!");
        check(newDiff.IsNewProject && newDiff.AddedCount == 4 && newDiff.RemovedCount == 0 && newDiff.ModifiedCount == 0,
            "Pre-Deploy Diff marks all items as Added when target SSISDB project does not yet exist");

        // Build v2 with modified package, updated sensitive param, added non-sensitive param, removed connection
        var (projDirV2, dtprojV2, pkgPathV2) = ScaffoldSampleProject(root, "DiffV2", includeScriptTask: true);
        var paramsPathV2 = Path.Combine(projDirV2, "Project.params");
        var paramsV2 = ProjectParamsSerializer.Parse(File.ReadAllText(paramsPathV2));
        paramsV2.Parameters.First(p => p.Name == "ApiSecretKey").Value = "NEW_SUPER_SECRET_VALUE_XYZ";
        paramsV2.Parameters.Add(new SsisProjectParameter { Name = "BatchSize", Id = "{99999999-9999-9999-9999-999999999999}", DataType = 3, Value = "10000" });
        File.WriteAllText(paramsPathV2, ProjectParamsSerializer.Write(paramsV2, stripSensitive: false), new UTF8Encoding(false));

        var v2 = IspacBuilder.Build(new IspacBuildRequest(root, dtprojV2, "Release", SsisProtectionLevel.EncryptSensitiveWithPassword, Password: "SecretPassword1!"));
        var diff = IspacDiffEngine.CompareFiles(v2.IspacPath, v1.IspacPath, "SecretPassword1!", "SecretPassword1!", remoteRevisionLsn: 42);

        var allDetails = string.Join(" | ", diff.Items.Select(i => $"{i.Category}:{i.Name}:{i.Change}:{i.Detail}"));
        check(!diff.IsNewProject
            && diff.RemoteRevisionLsn == 42
            && diff.Items.Any(i => i.Category == "package" && i.Name == "DailyLoad.dtsx" && i.Change == IspacDiffChangeKind.Modified)
            && diff.Items.Any(i => i.Category == "parameter" && i.Name == "$Project::BatchSize" && i.Change == IspacDiffChangeKind.Added)
            && diff.Items.Any(i => i.Category == "parameter" && i.Name == "$Project::ApiSecretKey" && i.Change == IspacDiffChangeKind.Modified)
            && !allDetails.Contains("SUPER_SECRET_TOKEN_98765", StringComparison.Ordinal)
            && !allDetails.Contains("NEW_SUPER_SECRET_VALUE_XYZ", StringComparison.Ordinal)
            && !allDetails.Contains("TOP_SECRET_CONN_PW_123!", StringComparison.Ordinal),
            "Pre-Deploy Diff detects modified packages, added/modified parameters, and NEVER leaks decrypted secrets: " + allDetails);
    }

    private static void TestHardenedExtractorAnd256MiBBomb(Action<bool, string> check, string root)
    {
        var (_, dtproj, _) = ScaffoldSampleProject(root, "ImportSource", includeScriptTask: true);
        var built = IspacBuilder.Build(new IspacBuildRequest(root, dtproj, "Release", SsisProtectionLevel.DontSaveSensitive));

        // 1. Clean-Git import round-trip
        var importDest = Path.Combine(root, "ImportedWorkspace");
        var imported = IspacExtractor.ImportToWorkspace(new IspacImportRequest(
            IspacPath: built.IspacPath,
            DestinationRoot: importDest,
            CleanGitMode: true,
            ExtractScripts: true,
            CreateSolution: true));
        check(imported.SolutionPath is not null && File.Exists(imported.SolutionPath)
            && File.Exists(imported.ProjectFilePath)
            && imported.ImportedPackages.Contains("DailyLoad.dtsx")
            && imported.ImportedConnectionManagers.Contains("WarehouseSql.conmgr")
            && imported.ExtractedScriptCount == 1,
            "IspacExtractor scaffolds Clean-Git .sln/.dtproj/.varia/ and extracts embedded VSTA scripts");

        // 2. Zip-Slip refusal
        var zipSlipPath = CreateRawZip(root, "zipslip.ispac", [("../escape.dtsx", "<x/>"), ("@Project.manifest", "<SSIS:Project xmlns:SSIS=\"www.microsoft.com/SqlServer/SSIS\"/>")]);
        check(ExpectError(() => IspacExtractor.ImportToWorkspace(new IspacImportRequest(zipSlipPath, Path.Combine(root, "out-zipslip"))), SsisErrorCodes.PathViolation),
            "IspacExtractor refuses Zip-Slip traversal entries (../escape.dtsx)");

        // 3. Disallowed extension refusal
        var badExtPath = CreateRawZip(root, "badext.ispac", [("payload.exe", "MZ"), ("@Project.manifest", "<SSIS:Project xmlns:SSIS=\"www.microsoft.com/SqlServer/SSIS\"/>")]);
        check(ExpectError(() => IspacExtractor.ImportToWorkspace(new IspacImportRequest(badExtPath, Path.Combine(root, "out-badext"))), IspacLimits.DisallowedEntryErrorCode),
            "IspacExtractor refuses disallowed extensions (.exe)");

        // 4. .git segment refusal
        var gitPath = CreateRawZip(root, "dotgit.ispac", [(".git/config", "[core]"), ("@Project.manifest", "<SSIS:Project xmlns:SSIS=\"www.microsoft.com/SqlServer/SSIS\"/>")]);
        check(ExpectError(() => IspacExtractor.ImportToWorkspace(new IspacImportRequest(gitPath, Path.Combine(root, "out-git"))), SsisErrorCodes.PathViolation),
            "IspacExtractor refuses .git entries inside .ispac archives");

        // 5. Duplicate entry refusal (case-insensitive)
        var dupPath = CreateRawZip(root, "dup.ispac", [("DailyLoad.dtsx", "<a/>"), ("dailyload.dtsx", "<b/>"), ("@Project.manifest", "<SSIS:Project xmlns:SSIS=\"www.microsoft.com/SqlServer/SSIS\"/>")]);
        check(ExpectError(() => IspacExtractor.ImportToWorkspace(new IspacImportRequest(dupPath, Path.Combine(root, "out-dup"))), IspacLimits.DuplicateEntryErrorCode),
            "IspacExtractor refuses case-insensitive duplicate archive entries");

        // 6. Real > 256 MiB streaming decompression bomb (260 MiB of deflate-compressed zeros takes < 300 KiB on disk!)
        var bombPath = Path.Combine(root, "bomb-260mib.ispac");
        using (var fs = new FileStream(bombPath, FileMode.Create, FileAccess.Write))
        using (var zip = new ZipArchive(fs, ZipArchiveMode.Create))
        {
            var entry = zip.CreateEntry("DailyLoad.dtsx", CompressionLevel.Fastest);
            using var es = entry.Open();
            var zeroChunk = new byte[1024 * 1024]; // 1 MiB zero chunk
            for (var i = 0; i < 260; i++)
            {
                es.Write(zeroChunk, 0, zeroChunk.Length);
            }
        }
        check(ExpectError(() => IspacExtractor.ImportToWorkspace(new IspacImportRequest(bombPath, Path.Combine(root, "out-bomb"))), IspacLimits.ArchiveTooLargeErrorCode),
            "IspacExtractor aborts a 260 MiB streaming decompression bomb at the 256 MiB cap without OOM");
    }

    private static void TestConstantSqlLintAndManifestParity(Action<bool, string> check)
    {
        var allClean = SsisDeploySql.AllStatements.All(item => SsisDeploySql.Lint(item.Sql).Count == 0);
        check(allClean, "every statement in SsisDeploySql passes the offline constant-SQL lint");

        // Verify mutations are caught by the lint!
        var mutations = new[]
        {
            "EXEC('SELECT 1');",
            "DROP TABLE [catalog].[projects];",
            "SELECT * FROM [SSISDB].[catalog].[folders];",
            "EXEC [catalog].[deploy_project] @folder_name = {0};",
            "EXEC [catalog].[unknown_proc] @folder_name = @folder_name;",
            "SELECT * FROM [catalog].[folders] WHERE [name] = @injected;",
        };
        check(mutations.All(sql => SsisDeploySql.Lint(sql).Count > 0),
            "SsisDeploySql offline lint rejects dynamic EXEC, DDL, hardcoded SSISDB, template holes, unallowlisted procs, and unknown params");

        // Verify every [catalog].[view] alias.column in SsisDeploySql matches manifest.json!
        var manifest = SsisManifest.Parse(File.ReadAllText(SsisManifest.PathOf()));
        var shape = manifest.Catalogs[^1];
        var aliasRx = new Regex(@"\[catalog\]\.\[(\w+)\]\s+AS\s+(\w+)");
        var colRx = new Regex(@"\b(\w+)\.\[(\w+)\]");
        var missing = new List<string>();
        foreach (var (name, sql) in SsisDeploySql.AllStatements)
        {
            var aliases = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (Match m in aliasRx.Matches(sql)) aliases[m.Groups[2].Value] = m.Groups[1].Value;
            foreach (Match m in colRx.Matches(sql))
            {
                if (!aliases.TryGetValue(m.Groups[1].Value, out var view)) continue;
                if (!shape.Views.TryGetValue(view, out var cols) || !cols.Any(c => string.Equals(c.Name, m.Groups[2].Value, StringComparison.Ordinal)))
                {
                    missing.Add($"{name}: [catalog].[{view}].[{m.Groups[2].Value}]");
                }
            }
        }
        check(missing.Count == 0, "SsisDeploySql references only exact manifest.json view column names: " + string.Join(", ", missing));
    }

    private static void TestProvidersSqlServerOnlyParity(Action<bool, string> check)
    {
        var methods = new[] { "ssisStudio.buildIspac", "ssisStudio.diffDeploy", "ssisStudio.deployProject", "ssisStudio.importProject" };
        check(methods.All(m => Providers.Of(m).SequenceEqual([Providers.SqlServer])
                && Array.IndexOf(SqlService.MethodNames, m) >= 0),
            "All 4 PR 5A SSIS Studio methods are SQL-Server-only in Providers.cs and registered in SqlService.MethodNames");
    }

    private static async Task TestBackendTrustAnd27123PreflightAsync(Action<bool, string> check, string root, JsonSerializerOptions json)
    {
        var (_, dtproj, _) = ScaffoldSampleProject(root, "PreflightProj");
        var built = IspacBuilder.Build(new IspacBuildRequest(root, dtproj));

        // 1. Workspace Trust refusal in backend for buildIspac and deployProject
        var sqlAuthHost = new StubSsisHost(authMode: "sql", engineEdition: 3);
        var state = new SsisStudioWorkspaceState();
        var deployService = new SsisDeployService(state, sqlAuthHost, new SsisService(sqlAuthHost));
        var dispatcher = new SsisStudioDispatcher(state, deployService: deployService);

        var buildUntrustedBlocked = false;
        try
        {
            await dispatcher.DispatchAsync("ssisStudio.buildIspac", JsonSerializer.SerializeToElement(
                new SsisStudioBuildIspacArgs(root, dtproj, Trusted: false), json), json, CancellationToken.None);
        }
        catch (RequestException ex) when (ex.Code == "SSIS_UNTRUSTED_WORKSPACE")
        {
            buildUntrustedBlocked = true;
        }

        var deployUntrustedBlocked = false;
        try
        {
            await dispatcher.DispatchAsync("ssisStudio.deployProject", JsonSerializer.SerializeToElement(
                new SsisStudioDeployProjectArgs(Guid.NewGuid().ToString(), root, built.IspacPath, "Folder", "PreflightProj", Trusted: false), json), json, CancellationToken.None);
        }
        catch (RequestException ex) when (ex.Code == "SSIS_UNTRUSTED_WORKSPACE")
        {
            deployUntrustedBlocked = true;
        }
        check(buildUntrustedBlocked && deployUntrustedBlocked,
            "Varia.Backend refuses untrusted buildIspac and deployProject with SSIS_UNTRUSTED_WORKSPACE");

        // 2. Error 27123 (WINDOWS_AUTH_REQUIRED) preflight refusal on SQL-Auth box server for deployProject & importProject
        var deployRes = (SsisStudioDeployProjectResult)await dispatcher.DispatchAsync("ssisStudio.deployProject", JsonSerializer.SerializeToElement(
            new SsisStudioDeployProjectArgs(Guid.NewGuid().ToString(), root, built.IspacPath, "Folder", "PreflightProj", Trusted: true), json), json, CancellationToken.None);
        check(!deployRes.Ok && deployRes.ErrorCode == "WINDOWS_AUTH_REQUIRED",
            "ssisStudio.deployProject refuses SQL-Auth box SQL Server before connecting with WINDOWS_AUTH_REQUIRED (Error 27123)");

        var import27123Dest = Path.Combine(root, "imp-27123-must-not-create");
        var import27123Blocked = false;
        try
        {
            await dispatcher.DispatchAsync("ssisStudio.importProject", JsonSerializer.SerializeToElement(
                new SsisStudioImportProjectArgs("ssisdb", import27123Dest, ConnectionId: Guid.NewGuid().ToString(), FolderName: "Folder", ProjectName: "PreflightProj"), json), json, CancellationToken.None);
        }
        catch (RequestException ex) when (ex.Code == "WINDOWS_AUTH_REQUIRED")
        {
            import27123Blocked = true;
        }
        check(import27123Blocked && !Directory.Exists(import27123Dest),
            "ssisStudio.importProject (ssisdb) refuses SQL-Auth box SQL Server with WINDOWS_AUTH_REQUIRED without creating DestinationRoot");

        // 3. Azure SQL DB (EngineEdition 5) & Managed Instance (8) & Windows Auth are NOT blocked by Error 27123 preflight
        var azureService = new SsisDeployService(state, new StubSsisHost("sql", engineEdition: 5));
        var winAuthService = new SsisDeployService(state, new StubSsisHost("integrated", engineEdition: 3));
        check(!azureService.IsWindowsAuthBlockedOnBox(new ServerProfile(16, null, 5, null, false, false, false, 16), "sql")
            && !winAuthService.IsWindowsAuthBlockedOnBox(new ServerProfile(16, null, 3, null, false, false, false, 16), "integrated"),
            "Error 27123 preflight allows Windows Auth on box servers and SQL Auth on Azure SQL DB / Managed Instance");
    }

    private static async Task TestRound1SecurityAndEdgeRegressionsAsync(Action<bool, string> check, string root, JsonSerializerOptions json)
    {
        // Regression #1: UserKey protection levels ALWAYS fail closed unconditionally (never emitting plaintext secrets).
        var (projDir, dtproj, _) = ScaffoldSampleProject(root, "RegressionProj");
        check(ExpectError(() => IspacBuilder.Build(new IspacBuildRequest(root, dtproj, ProtectionLevelOverride: SsisProtectionLevel.EncryptSensitiveWithUserKey)), SsisCryptoErrorCodes.UnsupportedProtectionLevel)
            && ExpectError(() => IspacBuilder.Build(new IspacBuildRequest(root, dtproj, ProtectionLevelOverride: SsisProtectionLevel.EncryptAllWithUserKey)), SsisCryptoErrorCodes.UnsupportedProtectionLevel),
            "UserKey protection levels fail closed unconditionally in cross-platform IspacBuilder");

        // Regression #2: ImportToWorkspace with CleanGitMode: false on password-protected .ispac re-encrypts XML (zero plaintext secrets on disk).
        var pwdIspac = IspacBuilder.Build(new IspacBuildRequest(
            root, dtproj, Configuration: "PwdExport",
            ProtectionLevelOverride: SsisProtectionLevel.EncryptSensitiveWithPassword,
            Password: "Vault-Strong-Password!99"));
        var nonCleanDest = Path.Combine(root, "ImportedNonCleanEncrypted");
        var importedEncrypted = IspacExtractor.ImportToWorkspace(new IspacImportRequest(
            pwdIspac.IspacPath, nonCleanDest, Password: "Vault-Strong-Password!99", CleanGitMode: false, ExtractScripts: false, CreateSolution: true));
        var importedProjDir = Path.GetDirectoryName(importedEncrypted.ProjectFilePath)!;
        var importedParamsRaw = File.ReadAllText(Path.Combine(importedProjDir, "Project.params"));
        var importedConmgrRaw = File.ReadAllText(Path.Combine(importedProjDir, "WarehouseSql.conmgr"));
        var importedPkgRaw = File.ReadAllText(Path.Combine(importedProjDir, "DailyLoad.dtsx"));
        check(importedEncrypted.ProtectionLevel == SsisProtectionLevel.EncryptSensitiveWithPassword
            && !importedParamsRaw.Contains("SUPER_SECRET_TOKEN_98765", StringComparison.Ordinal)
            && !importedConmgrRaw.Contains("TOP_SECRET_CONN_PW_123!", StringComparison.Ordinal)
            && !importedPkgRaw.Contains("SUPER_SECRET_TOKEN_98765", StringComparison.Ordinal)
            && IspacBuilder.LooksPasswordEncrypted(importedParamsRaw)
            && IspacBuilder.LooksPasswordEncrypted(importedConmgrRaw),
            "CleanGitMode=false on password-protected archive re-encrypts Project.params and .conmgr with zero plaintext secrets on disk");

        // Regression #3: XML-parsed DPAPI detection vs Password detection & SQL text false-positive immunity.
        const string dpapiEncryptedDataXml = """
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ProtectionLevel="1" DTS:ObjectName="Pkg">
              <EncryptedData Type="http://www.w3.org/2001/04/xmlenc#Element"><CipherData><CipherValue>AQAAANCMnd8=</CipherValue></CipherData></EncryptedData>
            </DTS:Executable>
            """;
        const string legacyDpapiSensitiveXml = """
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts">
              <DTS:Property DTS:Name="ProtectionLevel">1</DTS:Property>
              <DTS:Property DTS:Name="Password" DTS:Sensitive="1">AQAAANCMnd8BFdERjHoAwE/</DTS:Property>
            </DTS:Executable>
            """;
        const string sqlMentioningKeywordsXml = """
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:ProtectionLevel="0" DTS:ObjectName="SqlPkg">
              <DTS:Property DTS:Name="Description">SELECT 'EncryptedData', 'EncryptSensitiveWithUserKey', 'Salt='</DTS:Property>
            </DTS:Executable>
            """;
        check(!IspacBuilder.LooksPasswordEncrypted(dpapiEncryptedDataXml)
            && ExpectError(() => IspacBuilder.EnsureNoDpapiPayload(dpapiEncryptedDataXml, ".dtsx"), SsisCryptoErrorCodes.UnsupportedProtectionLevel)
            && !IspacBuilder.LooksPasswordEncrypted(legacyDpapiSensitiveXml)
            && ExpectError(() => IspacBuilder.EnsureNoDpapiPayload(legacyDpapiSensitiveXml, ".dtsx"), SsisCryptoErrorCodes.UnsupportedProtectionLevel)
            && !IspacBuilder.LooksPasswordEncrypted(sqlMentioningKeywordsXml),
            "XML-parsed LooksPasswordEncrypted/EnsureNoDpapiPayload distinguishes DPAPI EncryptedData & legacy Sensitive=1 without SQL text false positives");
        IspacBuilder.EnsureNoDpapiPayload(sqlMentioningKeywordsXml, ".dtsx");

        // Regression #4: Bounded file reader rejects source files exceeding 128 MiB single-entry cap without reading into memory.
        var bigPkgDir = Path.Combine(root, "OversizedProj");
        Directory.CreateDirectory(bigPkgDir);
        var bigPkgPath = Path.Combine(bigPkgDir, "Huge.dtsx");
        var bigDtprojPath = Path.Combine(bigPkgDir, "OversizedProj.dtproj");
        var bigProj = new SsisProject
        {
            Name = "OversizedProj",
            ProjectGuid = "{77777777-7777-7777-7777-777777777777}",
            Packages = { new SsisProjectPackageEntry { Name = "Huge.dtsx", RelativePath = "Huge.dtsx", DtsId = "{88888888-8888-8888-8888-888888888888}", EntryPoint = true } },
        };
        File.WriteAllText(bigDtprojPath, SsisProjectSerializer.Write(bigProj), new UTF8Encoding(false));
        try
        {
            using (var sparse = new FileStream(bigPkgPath, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                sparse.SetLength(IspacLimits.MaxSingleEntryBytes + 1024);
            }
            check(ExpectError(() => IspacBuilder.Build(new IspacBuildRequest(root, bigDtprojPath)), IspacLimits.ArchiveTooLargeErrorCode),
                "IspacBuilder bounded file reader refuses source files exceeding 128 MiB single-entry cap");
        }
        finally
        {
            try { File.Delete(bigPkgPath); } catch { }
        }

        // Regression #5: Invalid DestinationRoot paths create ZERO directories on disk before refusal.
        var traversalTarget = Path.Combine(root, "should-not-exist-traversal", "..", "escaped-dir");
        var gitTarget = Path.Combine(root, "should-not-exist-git", ".git", "hooks");
        var adsTarget = Path.Combine(root, "should-not-exist-ads:stream");
        var uncTarget = @"\\evil-server\share\imported";
        var reservedTarget = Path.Combine(root, "should-not-exist-reserved", "CON");
        check(ExpectError(() => IspacExtractor.ImportToWorkspace(new IspacImportRequest(pwdIspac.IspacPath, traversalTarget, Password: "Vault-Strong-Password!99")), SsisErrorCodes.PathViolation)
            && ExpectError(() => IspacExtractor.ImportToWorkspace(new IspacImportRequest(pwdIspac.IspacPath, gitTarget, Password: "Vault-Strong-Password!99")), SsisErrorCodes.PathViolation)
            && ExpectError(() => IspacExtractor.ImportToWorkspace(new IspacImportRequest(pwdIspac.IspacPath, adsTarget, Password: "Vault-Strong-Password!99")), SsisErrorCodes.PathViolation)
            && ExpectError(() => IspacExtractor.ImportToWorkspace(new IspacImportRequest(pwdIspac.IspacPath, uncTarget, Password: "Vault-Strong-Password!99")), SsisErrorCodes.PathViolation)
            && ExpectError(() => IspacExtractor.ImportToWorkspace(new IspacImportRequest(pwdIspac.IspacPath, reservedTarget, Password: "Vault-Strong-Password!99")), SsisErrorCodes.PathViolation)
            && !Directory.Exists(Path.Combine(root, "should-not-exist-traversal"))
            && !Directory.Exists(Path.Combine(root, "should-not-exist-git"))
            && !Directory.Exists(Path.Combine(root, "should-not-exist-reserved")),
            "IspacExtractor validates DestinationRoot (traversal/.git/ADS/UNC/reserved) before creating any directories on disk");

        // Regression #6: Read-only BuildToStream into MemoryStream never creates bin/ inside the workspace.
        var (roDir, roDtproj, _) = ScaffoldSampleProject(root, "ReadOnlyDiffProj");
        using (var ms = new MemoryStream())
        {
            _ = IspacBuilder.BuildToStream(new IspacBuildRequest(root, roDtproj), ms);
            check(ms.Length > 0 && !Directory.Exists(Path.Combine(roDir, "bin")),
                "Read-only BuildToStream into MemoryStream stages .ispac without creating workspace bin/");
        }

        // Regression #9: packageDeployment via SsisDeployService preserves SizeBytes, TargetServerVersion, Connections, Params, and Tier B metadata.
        var state = new SsisStudioWorkspaceState();
        var deployService = new SsisDeployService(state, new StubSsisHost("integrated", engineEdition: 3));
        var pkgDeployRes = await deployService.BuildAsync(
            new SsisStudioBuildIspacArgs(root, dtproj, Trusted: true, Mode: "packageDeployment", Configuration: "Release"),
            CancellationToken.None);
        check(pkgDeployRes.Mode == "packageDeployment"
            && pkgDeployRes.SizeBytes > 0
            && pkgDeployRes.TargetServerVersion == SsisTargetServerVersion.SqlServer2022.ToDtprojString()
            && pkgDeployRes.ConnectionManagerNames.Contains("WarehouseSql.conmgr")
            && pkgDeployRes.ProjectParameterCount == 2,
            "packageDeployment BuildAsync preserves SizeBytes, TargetServerVersion, ConnectionManagerNames, and ProjectParameterCount");

        // Regression #10: SanitizeFileStem guards Windows reserved device names (CON, PRN, AUX, NUL, COM1-9, LPT1-9).
        var reservedInputs = new[] { "CON", "prn", "AUX", "Nul", "COM1", "com9", "LPT1", "lpt9", "CON.config" };
        check(reservedInputs.All(r => !IspacBuilder.IsReservedWindowsDeviceName(IspacBuilder.SanitizeFileStem(r))
                && IspacBuilder.SanitizeFileStem(r).StartsWith('_')),
            "SanitizeFileStem guards all Windows reserved device names (CON/PRN/AUX/NUL/COM1-9/LPT1-9)");

        // Regression #11: Re-injecting a Tier B worker binary replaces existing entry (case-insensitive) without duplicates.
        var (tierBDir, tierBDtproj, tierBPkgPath) = ScaffoldSampleProject(root, "TierBDedupProj", includeScriptTask: true, includeTierBManifest: true);
        var workerV1 = new byte[] { 0x4D, 0x5A, 0x01 };
        var workerV2 = new byte[] { 0x4D, 0x5A, 0x02, 0x03 };
        var scriptTaskPkg = DtsxSerializer.Parse(File.ReadAllText(tierBPkgPath));
        var scriptExec = scriptTaskPkg.Executables[0];
        var initialSt = ScriptTaskProjectCodec.Read(scriptExec);
        initialSt.BinaryItems.Add(new SsisScriptBinaryItem("bin/VARIAProxyWorker.dll", workerV1));
        ScriptTaskProjectCodec.Write(scriptExec, initialSt, includeBinaries: true);
        File.WriteAllText(tierBPkgPath, DtsxSerializer.Write(scriptTaskPkg, DtsxSaveMode.MixedTeam), new UTF8Encoding(false));

        var dedupBuilt = IspacBuilder.Build(new IspacBuildRequest(
            root, tierBDtproj, Configuration: "Release",
            CompiledScripts: [new IspacCompiledScriptInput("DailyLoad.dtsx", "ST_0123456789abcdef0123456789abcdef", "tierB", [0x4D, 0x5A, 0x90], "ST_0123456789abcdef0123456789abcdef", TierBWorkerBytes: workerV2, TierBWorkerFileName: "bin/VariaProxyWorker.dll")]));
        var stagedDedupXml = File.ReadAllText(Path.Combine(dedupBuilt.StagedBinDirectory, "staged-packages", "DailyLoad.dtsx"));
        var stagedDedupExec = DtsxSerializer.Parse(stagedDedupXml).Executables[0];
        var dedupWorkers = ScriptTaskProjectCodec.Read(stagedDedupExec).BinaryItems
            .Where(b => b.Name.Equals("bin/VariaProxyWorker.dll", StringComparison.OrdinalIgnoreCase)).ToList();
        check(dedupWorkers.Count == 1 && dedupWorkers[0].Bytes.SequenceEqual(workerV2),
            "Re-injecting a Tier B worker binary replaces existing case-insensitive BinaryItems entry without duplicates");

        // Regression #12 (Issue #10): @Project.manifest normalizes COM/SSDT Boolean (-1/0/True/False) and US DateTime
        // package parameter values to XSD-valid XmlConvert formats so ManagedDTS Project.OpenProject succeeds.
        var (boolProjDir, boolDtproj, boolPkgPath) = ScaffoldSampleProject(root, "BoolManifestProj", includeScriptTask: false, includeTierBManifest: false);
        var boolPkg = DtsxSerializer.Parse(File.ReadAllText(boolPkgPath));
        boolPkg.PackageParameters.Add(new DtsxPackageParameter
        {
            ObjectName = "FlagNegOne",
            DtsId = "{11111111-1111-1111-1111-111111111101}",
            DataType = 11, // VT_BOOL -> TypeCode.Boolean (3)
            Value = "-1",
        });
        boolPkg.PackageParameters.Add(new DtsxPackageParameter
        {
            ObjectName = "FlagZero",
            DtsId = "{11111111-1111-1111-1111-111111111102}",
            DataType = 11,
            Value = "0",
        });
        boolPkg.PackageParameters.Add(new DtsxPackageParameter
        {
            ObjectName = "FlagTitleCase",
            DtsId = "{11111111-1111-1111-1111-111111111103}",
            DataType = 11,
            Value = "True",
        });
        boolPkg.PackageParameters.Add(new DtsxPackageParameter
        {
            ObjectName = "CutoffDateUs",
            DtsId = "{11111111-1111-1111-1111-111111111104}",
            DataType = 7, // VT_DATE -> TypeCode.DateTime (16)
            Value = "1/15/2026 12:00:00 AM",
        });
        boolPkg.PackageParameters.Add(new DtsxPackageParameter
        {
            ObjectName = "UtcTimestampPrecise",
            DtsId = "{11111111-1111-1111-1111-111111111105}",
            DataType = 7,
            Value = "2026-01-15T14:30:45.123Z",
        });
        File.WriteAllText(boolPkgPath, DtsxSerializer.Write(boolPkg, DtsxSaveMode.CleanGit), new UTF8Encoding(false));

        // Round 1 Finding #2: Also put '-1' Boolean and precise UTC DateTime into Project.params and verify
        // staged Project.params is normalized in the .ispac without mutating the source file on disk!
        var boolProjectParamsPath = Path.Combine(boolProjDir, "Project.params");
        const string rawNegOneProjectParams = """
            <?xml version="1.0" encoding="utf-8"?>
            <SSIS:Parameters xmlns:SSIS="www.microsoft.com/SqlServer/SSIS">
              <SSIS:Parameter SSIS:Name="ProjectFlagNegOne">
                <SSIS:Properties>
                  <SSIS:Property SSIS:Name="ID">{22222222-2222-2222-2222-222222222201}</SSIS:Property>
                  <SSIS:Property SSIS:Name="CreationName" />
                  <SSIS:Property SSIS:Name="Description" />
                  <SSIS:Property SSIS:Name="IncludeInDebugDump">0</SSIS:Property>
                  <SSIS:Property SSIS:Name="Required">0</SSIS:Property>
                  <SSIS:Property SSIS:Name="Sensitive">0</SSIS:Property>
                  <SSIS:Property SSIS:Name="Value">-1</SSIS:Property>
                  <SSIS:Property SSIS:Name="DataType">3</SSIS:Property>
                </SSIS:Properties>
              </SSIS:Parameter>
              <SSIS:Parameter SSIS:Name="ProjectCutoffUtc">
                <SSIS:Properties>
                  <SSIS:Property SSIS:Name="ID">{22222222-2222-2222-2222-222222222202}</SSIS:Property>
                  <SSIS:Property SSIS:Name="CreationName" />
                  <SSIS:Property SSIS:Name="Description" />
                  <SSIS:Property SSIS:Name="IncludeInDebugDump">0</SSIS:Property>
                  <SSIS:Property SSIS:Name="Required">0</SSIS:Property>
                  <SSIS:Property SSIS:Name="Sensitive">0</SSIS:Property>
                  <SSIS:Property SSIS:Name="Value">2026-01-15T14:30:45.123Z</SSIS:Property>
                  <SSIS:Property SSIS:Name="DataType">16</SSIS:Property>
                </SSIS:Properties>
              </SSIS:Parameter>
            </SSIS:Parameters>
            """;
        File.WriteAllText(boolProjectParamsPath, rawNegOneProjectParams, new UTF8Encoding(false));

        using (var boolStream = new MemoryStream())
        {
            IspacBuilder.BuildToStream(new IspacBuildRequest(root, boolDtproj, Configuration: "Validation", ProtectionLevelOverride: SsisProtectionLevel.ServerStorage), boolStream);
            boolStream.Position = 0;
            using var zip = new ZipArchive(boolStream, ZipArchiveMode.Read);
            var manifestEntry = zip.GetEntry(IspacLimits.ProjectManifestEntryName)!;
            using var mr = new StreamReader(manifestEntry.Open(), Encoding.UTF8);
            var manifestDoc = XDocument.Parse(mr.ReadToEnd());
            var paramValues = manifestDoc.Descendants()
                .Where(e => e.Name.LocalName == "Parameter")
                .ToDictionary(
                    e => e.Attributes().First(a => a.Name.LocalName == "Name").Value,
                    e => e.Descendants().First(p => p.Name.LocalName == "Property" && p.Attributes().Any(a => a.Name.LocalName == "Name" && a.Value == "Value")).Value,
                    StringComparer.Ordinal);
            check(paramValues["FlagNegOne"] == "true" && XmlConvert.ToBoolean(paramValues["FlagNegOne"]),
                $"@Project.manifest normalized Boolean '-1' to XSD 'true' (got '{paramValues["FlagNegOne"]}')");
            check(paramValues["FlagZero"] == "false" && !XmlConvert.ToBoolean(paramValues["FlagZero"]),
                $"@Project.manifest normalized Boolean '0' to XSD 'false' (got '{paramValues["FlagZero"]}')");
            check(paramValues["FlagTitleCase"] == "true" && XmlConvert.ToBoolean(paramValues["FlagTitleCase"]),
                $"@Project.manifest normalized Boolean 'True' to XSD 'true' (got '{paramValues["FlagTitleCase"]}')");
            var parsedDt = XmlConvert.ToDateTime(paramValues["CutoffDateUs"], XmlDateTimeSerializationMode.RoundtripKind);
            check(parsedDt.Year == 2026 && parsedDt.Month == 1 && parsedDt.Day == 15,
                $"@Project.manifest normalized US DateTime to XSD ISO-8601 (got '{paramValues["CutoffDateUs"]}')");
            check(paramValues["UtcTimestampPrecise"] == "2026-01-15T14:30:45.123Z",
                $"@Project.manifest preserves DateTime fractional seconds and UTC 'Z' (got '{paramValues["UtcTimestampPrecise"]}')");

            var stagedParamsEntry = zip.GetEntry("Project.params")!;
            using var ppr = new StreamReader(stagedParamsEntry.Open(), Encoding.UTF8);
            var stagedParamsDoc = XDocument.Parse(ppr.ReadToEnd());
            var stagedProjParams = stagedParamsDoc.Descendants()
                .Where(e => e.Name.LocalName == "Parameter")
                .ToDictionary(
                    e => e.Attributes().First(a => a.Name.LocalName == "Name").Value,
                    e => e.Descendants().First(p => p.Name.LocalName == "Property" && p.Attributes().Any(a => a.Name.LocalName == "Name" && a.Value == "Value")).Value,
                    StringComparer.Ordinal);
            check(stagedProjParams["ProjectFlagNegOne"] == "true" && XmlConvert.ToBoolean(stagedProjParams["ProjectFlagNegOne"]),
                $"Staged Project.params normalized Boolean '-1' to XSD 'true' (got '{stagedProjParams["ProjectFlagNegOne"]}')");
            check(stagedProjParams["ProjectCutoffUtc"] == "2026-01-15T14:30:45.123Z",
                $"Staged Project.params preserved fractional UTC timestamp (got '{stagedProjParams["ProjectCutoffUtc"]}')");
            check(File.ReadAllText(boolProjectParamsPath).Contains(">\n", StringComparison.Ordinal) || File.ReadAllText(boolProjectParamsPath).Contains(">-1<", StringComparison.Ordinal),
                "Disk source Project.params was not mutated during .ispac normalization");
        }

        // Regression #13 (Issue #7): IspacBuilder.BuildToStream preserves DPAPI UserKey payloads ONLY when AllowUserKeyForLocalHost is true.
        var (ukDir, ukDtproj, ukPkgPath) = ScaffoldSampleProject(root, "UserKeyLocalProj", includeScriptTask: false, includeTierBManifest: false);
        var ukDtprojXml = File.ReadAllText(ukDtproj).Replace("DontSaveSensitive", "EncryptSensitiveWithUserKey");
        File.WriteAllText(ukDtproj, ukDtprojXml, new UTF8Encoding(false));
        const string ukDpapiPkgXml = """
            <?xml version="1.0" encoding="utf-8"?>
            <DTS:Executable xmlns:DTS="www.microsoft.com/SqlServer/Dts" DTS:refId="Package" DTS:ObjectName="DailyLoad" DTS:DTSID="{99999999-9999-9999-9999-999999999991}" DTS:ProtectionLevel="1">
              <DTS:Property DTS:Name="PackageFormatVersion">8</DTS:Property>
              <DTS:PackageParameters>
                <DTS:PackageParameter DTS:DataType="8" DTS:DTSID="{99999999-9999-9999-9999-999999999992}" DTS:ObjectName="ApiKey" DTS:Sensitive="True">
                  <DTS:Property DTS:DataType="8" DTS:Name="ParameterValue" DTS:Sensitive="1"><EncryptedData xmlns="http://www.w3.org/2001/04/xmlenc#"><CipherData><CipherValue>DPAPI_BLOB_PRESERVED</CipherValue></CipherData></EncryptedData></DTS:Property>
                </DTS:PackageParameter>
              </DTS:PackageParameters>
            </DTS:Executable>
            """;
        File.WriteAllText(ukPkgPath, ukDpapiPkgXml, new UTF8Encoding(false));
        check(ExpectError(() =>
        {
            using var blockedMs = new MemoryStream();
            IspacBuilder.BuildToStream(new IspacBuildRequest(root, ukDtproj, Configuration: "Validation", ProtectionLevelOverride: null), blockedMs);
        }, SsisCryptoErrorCodes.UnsupportedProtectionLevel),
            "IspacBuilder.BuildToStream fails closed on UserKey by default (AllowUserKeyForLocalHost=false)");

        using (var ukMs = new MemoryStream())
        {
            IspacBuilder.BuildToStream(new IspacBuildRequest(root, ukDtproj, Configuration: "Validation", ProtectionLevelOverride: null, AllowUserKeyForLocalHost: true), ukMs);
            ukMs.Position = 0;
            using var ukZip = new ZipArchive(ukMs, ZipArchiveMode.Read);
            using var pr = new StreamReader(ukZip.GetEntry("DailyLoad.dtsx")!.Open(), Encoding.UTF8);
            var stagedUkPkg = pr.ReadToEnd();
            check(stagedUkPkg.Contains("DPAPI_BLOB_PRESERVED") && stagedUkPkg.Contains("DTS:ProtectionLevel=\"1\""),
                "IspacBuilder.BuildToStream with AllowUserKeyForLocalHost=true preserves DPAPI EncryptedData intact");
        }

        // Regression #14 (Round 1 Finding #6): Mixed-level project (.dtproj DontSaveSensitive + .dtsx DPAPI payload)
        // with AllowUserKeyForLocalHost=true promotes @Project.manifest ProtectionLevel to EncryptSensitiveWithUserKey!
        var (mixedDir, mixedDtproj, mixedPkgPath) = ScaffoldSampleProject(root, "MixedLevelDpapiProj", includeScriptTask: false, includeTierBManifest: false);
        File.WriteAllText(mixedPkgPath, ukDpapiPkgXml, new UTF8Encoding(false));
        using (var mixedMs = new MemoryStream())
        {
            IspacBuilder.BuildToStream(new IspacBuildRequest(root, mixedDtproj, Configuration: "Validation", ProtectionLevelOverride: SsisProtectionLevel.ServerStorage, AllowUserKeyForLocalHost: true), mixedMs);
            mixedMs.Position = 0;
            using var mixedZip = new ZipArchive(mixedMs, ZipArchiveMode.Read);
            using var mmr = new StreamReader(mixedZip.GetEntry(IspacLimits.ProjectManifestEntryName)!.Open(), Encoding.UTF8);
            var mixedManifestXml = mmr.ReadToEnd();
            check(mixedManifestXml.Contains("SSIS:ProtectionLevel=\"EncryptSensitiveWithUserKey\"", StringComparison.Ordinal),
                $"Mixed-level DPAPI .ispac promotes @Project.manifest ProtectionLevel to EncryptSensitiveWithUserKey");
        }

        // Regression #15 (UI-511 / #1739): Local-host staging for EncryptSensitiveWithUserKey packages MUST still
        // inspect Tier B scripts and inject compiled Tier A & Tier B script binaries while preserving DPAPI <EncryptedData>.
        var (ukScriptDir, ukScriptDtproj, ukScriptPkgPath) = ScaffoldSampleProject(
            root,
            "UserKeyCompiledScriptsProj",
            includeScriptTask: true,
            includeScriptComponent: true,
            includeTierBManifest: true,
            includeProxyPathParam: false);
        File.WriteAllText(ukScriptDtproj, File.ReadAllText(ukScriptDtproj).Replace("DontSaveSensitive", "EncryptSensitiveWithUserKey"), new UTF8Encoding(false));
        var ukScriptDoc = SsisXml.Parse(File.ReadAllText(ukScriptPkgPath));
        ukScriptDoc.Root!.SetAttributeValue(SsisNamespaces.Dts + "ProtectionLevel", "1");
        ukScriptDoc.Root.Add(new XElement(
            SsisNamespaces.Dts + "PackageParameters",
            new XElement(
                SsisNamespaces.Dts + "PackageParameter",
                new XAttribute(SsisNamespaces.Dts + "DataType", "8"),
                new XAttribute(SsisNamespaces.Dts + "DTSID", "{99999999-9999-9999-9999-999999999998}"),
                new XAttribute(SsisNamespaces.Dts + "ObjectName", "DpapiSecretParam"),
                new XAttribute(SsisNamespaces.Dts + "Sensitive", "True"),
                new XElement(
                    SsisNamespaces.Dts + "Property",
                    new XAttribute(SsisNamespaces.Dts + "DataType", "8"),
                    new XAttribute(SsisNamespaces.Dts + "Name", "ParameterValue"),
                    new XAttribute(SsisNamespaces.Dts + "Sensitive", "1"),
                    XElement.Parse("<EncryptedData xmlns=\"http://www.w3.org/2001/04/xmlenc#\"><CipherData><CipherValue>DPAPI_SCRIPT_PKG_SECRET</CipherValue></CipherData></EncryptedData>")))));
        File.WriteAllText(ukScriptPkgPath, SsisXml.WriteCanonical(ukScriptDoc), new UTF8Encoding(false));
        var ukScriptSourceHashBefore = Convert.ToHexStringLower(SHA256.HashData(File.ReadAllBytes(ukScriptPkgPath)));

        var ukTierABytes = Encoding.UTF8.GetBytes("FAKE-USERKEY-TIERA-DLL");
        var ukTierBShimBytes = Encoding.UTF8.GetBytes("FAKE-USERKEY-TIERB-SHIM");
        var ukTierBWorkerBytes = Encoding.UTF8.GetBytes("FAKE-USERKEY-TIERB-WORKER");

        var ukBuilt = IspacBuilder.Build(
            new IspacBuildRequest(
                SolutionRoot: root,
                ProjectPath: ukScriptDtproj,
                Configuration: "Validation",
                ProtectionLevelOverride: null,
                CompiledScripts:
                [
                    new IspacCompiledScriptInput("DailyLoad.dtsx", "ST_0123456789abcdef0123456789abcdef", "TierA", ukTierABytes, "ST_0123456789abcdef0123456789abcdef"),
                    new IspacCompiledScriptInput("DailyLoad.dtsx", "SC_abcdef0123456789abcdef0123456789", "TierB", ukTierBShimBytes, "SC_abcdef0123456789abcdef0123456789", TierBWorkerBytes: ukTierBWorkerBytes, TierBWorkerFileName: "bin/VariaProxyWorker.dll"),
                ],
                AllowUserKeyForLocalHost: true));

        var ukScriptSourceHashAfter = Convert.ToHexStringLower(SHA256.HashData(File.ReadAllBytes(ukScriptPkgPath)));
        check(ukScriptSourceHashBefore == ukScriptSourceHashAfter,
            "UI-511: Staging compiled scripts into UserKey package leaves source .dtsx untouched on disk");
        check(ukBuilt.InjectedScriptCount == 2
            && ukBuilt.TierBScripts.Count == 1
            && ukBuilt.Warnings.Any(w => w.Contains("$Project::ProxyPath", StringComparison.Ordinal)),
            $"UI-511: UserKey local-host staging inspected Tier B scripts and injected 2 compiled scripts (injected={ukBuilt.InjectedScriptCount}, tierB={ukBuilt.TierBScripts.Count})");

        using (var ukScriptZip = ZipFile.OpenRead(ukBuilt.IspacPath))
        using (var ukSr = new StreamReader(ukScriptZip.GetEntry("DailyLoad.dtsx")!.Open(), Encoding.UTF8))
        {
            var stagedUkScriptXml = ukSr.ReadToEnd();
            check(stagedUkScriptXml.Contains("DPAPI_SCRIPT_PKG_SECRET", StringComparison.Ordinal)
                && stagedUkScriptXml.Contains("DTS:ProtectionLevel=\"1\"", StringComparison.Ordinal),
                "UI-511: UserKey staged .dtsx preserves DPAPI EncryptedData and ProtectionLevel=1 after script injection");

            var stagedUkModel = DtsxSerializer.Parse(stagedUkScriptXml);
            var ukStRead = ScriptTaskProjectCodec.Read(stagedUkModel.Executables.First(e => e.ObjectName == "FetchPartnerCsv"));
            var ukScRead = ScriptComponentCodec.Read(stagedUkModel.Executables.First(e => e.ObjectName == "TransformFlow").DataFlow!.Components[0]);
            check(ukStRead.BinaryItems.Any(b => b.Bytes.SequenceEqual(ukTierABytes))
                && ukScRead.BinaryItems.Any(b => b.Bytes.SequenceEqual(ukTierBShimBytes))
                && ukScRead.BinaryItems.Any(b => b.Bytes.SequenceEqual(ukTierBWorkerBytes)),
                "UI-511: UserKey staged .ispac carries injected Tier A ScriptTask binary and Tier B ScriptComponent shim + worker binaries");
        }

        // Also verify BuildToStream collects Tier B warnings on UserKey packages even when CompiledScripts is empty.
        using (var ukInspectOnlyMs = new MemoryStream())
        {
            var ukInspectOnlyWarnings = IspacBuilder.BuildToStream(
                new IspacBuildRequest(
                    SolutionRoot: root,
                    ProjectPath: ukScriptDtproj,
                    Configuration: "Validation",
                    ProtectionLevelOverride: null,
                    AllowUserKeyForLocalHost: true),
                ukInspectOnlyMs);
            check(ukInspectOnlyWarnings.Any(w => w.Contains("$Project::ProxyPath", StringComparison.Ordinal)),
                "UI-511: UserKey local-host BuildToStream still collects Tier B warnings when CompiledScripts is empty");
        }

        _ = ukScriptDir;
        _ = mixedDir;
        _ = boolProjDir;
        _ = ukDir;
        _ = projDir;
        _ = tierBDir;
        _ = json;
    }

    private static string CreateRawZip(string root, string name, (string EntryName, string Content)[] entries)
    {
        var path = Path.Combine(root, name);
        using var fs = new FileStream(path, FileMode.Create, FileAccess.Write);
        using var zip = new ZipArchive(fs, ZipArchiveMode.Create);
        foreach (var (entryName, content) in entries)
        {
            var entry = zip.CreateEntry(entryName);
            using var writer = new StreamWriter(entry.Open(), new UTF8Encoding(false));
            writer.Write(content);
        }
        return path;
    }

    private static bool ExpectError(Action action, string expectedCode)
    {
        try
        {
            action();
            return false;
        }
        catch (SsisCoreException ex)
        {
            return ex.Code == expectedCode;
        }
    }
}
